/**
 * Stage 2 驻留四态（作者 2026-12-16 补充修订）。
 *
 * 物理在场（presence）回答“现在是否在事件现场”；驻留（residency）回答“按什么
 * 等级为该人物准备资料”。二者不能互相替代，也不能按轮数/距离/亲密度/未提及
 * 自动推导。本模块只做纯状态机与证据校验，不调用模型、不读写文件、不触达世界事实。
 */

export const RESIDENCY = Object.freeze({
  PRESENT: 'present',
  ACTIVE_OFFSTAGE: 'active-offstage',
  LONG_TERM_ABSENT: 'long-term-absent',
  UNKNOWN: 'unknown',
})

export const RESIDENCY_VALUES = Object.freeze(Object.values(RESIDENCY))
export const RESIDENCY_SCHEMA_VERSION = 1

const ALLOWED = Object.freeze({
  [RESIDENCY.PRESENT]: new Set([RESIDENCY.ACTIVE_OFFSTAGE, RESIDENCY.LONG_TERM_ABSENT, RESIDENCY.UNKNOWN]),
  [RESIDENCY.ACTIVE_OFFSTAGE]: new Set([RESIDENCY.PRESENT, RESIDENCY.LONG_TERM_ABSENT, RESIDENCY.UNKNOWN]),
  [RESIDENCY.LONG_TERM_ABSENT]: new Set([RESIDENCY.PRESENT, RESIDENCY.ACTIVE_OFFSTAGE, RESIDENCY.UNKNOWN]),
  [RESIDENCY.UNKNOWN]: new Set([RESIDENCY.PRESENT, RESIDENCY.ACTIVE_OFFSTAGE, RESIDENCY.LONG_TERM_ABSENT]),
})

const DECLARERS = new Set(['author', 'story-commit', 'migration'])
const EVIDENCE_KINDS = new Set([
  'author-declaration', 'story-commit', 'scene-confirmation', 'return', 'schedule',
  'leave-with-activity', 'long-term-move', 'return-to-activity', 'conflict',
  'insufficient', 'stale', 'migration',
])

/** 判断一个条目是否能作为转换证据；禁止空证据、关键词猜测或纯计时器。 */
export function validEvidence(evidence) {
  if (!Array.isArray(evidence) || evidence.length === 0) return false
  return evidence.every(entry => {
    if (!entry || typeof entry !== 'object') return false
    if (!EVIDENCE_KINDS.has(entry.kind)) return false
    if (typeof entry.ref === 'string' && entry.ref.trim() !== '') return true
    if (Number.isInteger(entry.sourceSeq) && entry.sourceSeq >= 0) return true
    if (typeof entry.text === 'string' && entry.text.trim() !== '') return true
    return false
  })
}

/** 目标状态允许的证据种类：证据必须支持该转换，不能拿“冲突”证据升级为 present。 */
function evidenceSupports(to, evidence) {
  const kinds = new Set(evidence.map(entry => entry.kind))
  if (to === RESIDENCY.UNKNOWN) {
    return ['conflict', 'insufficient', 'stale', 'migration'].some(kind => kinds.has(kind))
  }
  if (to === RESIDENCY.PRESENT) {
    return ['scene-confirmation', 'return', 'author-declaration', 'story-commit'].some(kind => kinds.has(kind))
  }
  if (to === RESIDENCY.ACTIVE_OFFSTAGE) {
    // `scene-confirmation` 只表示“场景确认其不在现场”；在作者没有给出长期迁居/远行
    // 证据时，默认仍属当前活动范围（不能自动升级成 long-term-absent）。长期离场只能由
    // long-term-move / 作者 / 已提交故事声明。
    return ['author-declaration', 'story-commit', 'schedule', 'leave-with-activity', 'return-to-activity', 'scene-confirmation'].some(kind => kinds.has(kind))
  }
  if (to === RESIDENCY.LONG_TERM_ABSENT) {
    return ['author-declaration', 'story-commit', 'long-term-move'].some(kind => kinds.has(kind))
  }
  return false
}

export function emptyResidencyState() {
  return { schemaVersion: RESIDENCY_SCHEMA_VERSION, characters: {}, transitions: [] }
}

export function normalizeResidencyState(value) {
  const source = value && typeof value === 'object' ? value : {}
  const characters = {}
  if (source.characters && typeof source.characters === 'object') {
    for (const [id, record] of Object.entries(source.characters)) {
      if (!record || typeof record !== 'object' || !RESIDENCY_VALUES.includes(record.status)) continue
      characters[id] = {
        ...record,
        lastKnown: RESIDENCY_VALUES.includes(record.lastKnown) ? record.lastKnown : null,
        evidence: Array.isArray(record.evidence) ? record.evidence : [],
        revision: Number.isInteger(record.revision) ? record.revision : 0,
      }
    }
  }
  return {
    schemaVersion: RESIDENCY_SCHEMA_VERSION,
    characters,
    transitions: Array.isArray(source.transitions) ? source.transitions : [],
  }
}

/** unknown 沿用此前有效驻留；从未有过有效状态时为 unknown。 */
export function effectiveResidency(record) {
  if (!record || !RESIDENCY_VALUES.includes(record.status)) return RESIDENCY.UNKNOWN
  if (record.status !== RESIDENCY.UNKNOWN) return record.status
  return RESIDENCY_VALUES.includes(record.lastKnown) && record.lastKnown !== RESIDENCY.UNKNOWN
    ? record.lastKnown
    : RESIDENCY.UNKNOWN
}

/**
 * 把现场事实与持久驻留状态合成为资料策略。
 * - presence 明确在场：present（现场事实最高优先）。
 * - 否：按持久驻留状态；unknown 沿用 lastKnown。
 * - 不因空名单、未提及、轮数、距离、关系改变。
 */
export function residencyFor({ characterId, characterName = null, presence = null, state = null } = {}) {
  const record = state?.characters?.[characterId] ?? null
  const present = presence?.status === 'listed' && (
    (Array.isArray(presence.cardIds) && presence.cardIds.includes(characterId)) ||
    (Array.isArray(presence.names) && (
      (record?.name && presence.names.includes(record.name)) ||
      (typeof characterName === 'string' && presence.names.includes(characterName))
    ))
  )
  if (present) {
    return {
      status: RESIDENCY.PRESENT,
      effective: RESIDENCY.PRESENT,
      source: 'presence',
      lastKnown: record?.lastKnown ?? RESIDENCY.PRESENT,
      record,
    }
  }
  return {
    status: record?.status ?? RESIDENCY.UNKNOWN,
    effective: effectiveResidency(record),
    source: record ? 'residency' : 'default',
    lastKnown: record?.lastKnown ?? null,
    record,
  }
}

/** 资料装配策略：present→full；active-offstage→runtime-mini；long-term→anchor；unknown→按 lastKnown。 */
export function residencyMaterialPlan({ characterId, presence = null, state = null } = {}) {
  const resolved = residencyFor({ characterId, presence, state })
  if (resolved.effective === RESIDENCY.PRESENT) return { ...resolved, material: 'full' }
  if (resolved.effective === RESIDENCY.ACTIVE_OFFSTAGE) return { ...resolved, material: 'runtime-mini' }
  if (resolved.effective === RESIDENCY.LONG_TERM_ABSENT) return { ...resolved, material: 'anchor-only' }
  return { ...resolved, material: 'anchor-only' }
}

/**
 * 纯转换。任何字段不合法或转换不允许时返回 {ok:false, reason, code}，不写任何状态。
 * 只有作者/已提交故事/迁移可以提供声明；模型猜测与后台推断不得调用本接口。
 */
export function transitionResidency(state, input = {}) {
  const base = normalizeResidencyState(state)
  const { characterId, to, evidence = [], sourceSeq, declaredBy = 'author', reason = '', expectedRevision = null, generation = null, cutoffSeq = null } = input
  if (typeof characterId !== 'string' || characterId.trim() === '') return { ok: false, code: 'character-missing', reason: 'characterId 不能为空' }
  if (!RESIDENCY_VALUES.includes(to)) return { ok: false, code: 'invalid-target', reason: `未知驻留状态：${String(to)}` }
  if (!DECLARERS.has(declaredBy)) return { ok: false, code: 'invalid-declarer', reason: '只有作者/已提交故事/迁移可以声明驻留转换' }
  if (!Number.isInteger(sourceSeq) || sourceSeq < 0) return { ok: false, code: 'source-seq-missing', reason: '状态转换必须带 sourceSeq' }
  if (!validEvidence(evidence)) return { ok: false, code: 'evidence-missing', reason: '状态转换必须有结构化证据（kind + ref/sourceSeq/text）' }
  if (!evidenceSupports(to, evidence)) return { ok: false, code: 'evidence-kind-mismatch', reason: `证据不支持转换到 ${to}` }
  const old = base.characters[characterId] ?? null
  const from = old?.status ?? RESIDENCY.UNKNOWN
  if (expectedRevision !== null && expectedRevision !== undefined && old?.revision !== expectedRevision) {
    return { ok: false, code: 'revision-conflict', reason: '驻留状态 revision 已变化，拒绝覆盖' }
  }
  if (from === to) {
    // 仅 unknown 允许追加“证据仍不足/冲突”的记录；其余同态转换拒绝，避免伪造状态变化。
    if (to !== RESIDENCY.UNKNOWN) return { ok: false, code: 'no-transition', reason: `状态已是 ${to}` }
  } else if (!ALLOWED[from].has(to)) {
    return { ok: false, code: 'transition-not-allowed', reason: `不允许 ${from} → ${to}` }
  }
  const nextRevision = (old?.revision ?? 0) + 1
  const wasEffective = effectiveResidency(old)
  const record = {
    ...(old ?? {}),
    characterId,
    status: to,
    lastKnown: to === RESIDENCY.UNKNOWN
      ? (wasEffective === RESIDENCY.UNKNOWN ? null : wasEffective)
      : to,
    sinceSeq: to === RESIDENCY.UNKNOWN ? (old?.sinceSeq ?? sourceSeq) : sourceSeq,
    asOfSeq: sourceSeq,
    declaredBy,
    reason: String(reason ?? ''),
    evidence: JSON.parse(JSON.stringify(evidence)),
    revision: nextRevision,
    ...(generation !== null ? { generation } : {}),
    ...(cutoffSeq !== null ? { cutoffSeq } : {}),
  }
  const transition = {
    characterId,
    from,
    to,
    seq: sourceSeq,
    declaredBy,
    reason: record.reason,
    evidence: record.evidence,
    revision: nextRevision,
    ...(generation !== null ? { generation } : {}),
    ...(cutoffSeq !== null ? { cutoffSeq } : {}),
  }
  return {
    ok: true,
    state: {
      ...base,
      characters: { ...base.characters, [characterId]: record },
      transitions: [...base.transitions, transition],
    },
    record,
    transition,
  }
}

/** 从故事对象读取驻留状态；兼容旧 activeScope（旧草稿字段）但不自动回写。 */
export function residencyStateOf(story) {
  const raw = story?.stage2?.residency
  return raw ? normalizeResidencyState(raw) : emptyResidencyState()
}

export function residencyRecordOf(story, characterId) {
  return residencyStateOf(story).characters?.[characterId] ?? null
}

function presenceContains(presence, character) {
  if (!presence || presence.status !== 'listed') return false
  return (Array.isArray(presence.cardIds) && presence.cardIds.includes(character.id)) ||
    (Array.isArray(presence.names) && presence.names.includes(character.name))
}

/**
 * 由作者更新场景（scene presence）产生的驻留状态迁移。
 *
 * 只处理有明确场景证据的两种事实：
 * - 新的 confirmed presence 明确列出某人：记录 present（若此前未知/离场）。
 * - 此前在场景中、现在被明确排除（listed 不含或 none）：记录 active-offstage。
 *   这绝不代表长期离场；长期离场仍需作者/故事给出 long-term-move 证据。
 * - unconfirmed / unlisted：不改变任何人的驻留（Unknown 保护）。
 *
 * 不按轮数、距离、关系、未提及或当前活动范围猜测；不生成小卡或状态档案条目。
 * `characters` 为 `{id, name}` 列表；`sceneVersion` 作为证据 sourceSeq。
 */
export function residencyAfterScene(state, { previousPresence = null, nextPresence = null, characters = [], sceneVersion = 0 } = {}) {
  let out = normalizeResidencyState(state)
  const nextKnown = nextPresence && [RESIDENCY.PRESENT, 'listed', 'none'].includes(nextPresence.status)
  if (!nextKnown) return out
  const seq = Number.isInteger(sceneVersion) && sceneVersion >= 0 ? sceneVersion : 0
  const nextStatus = nextPresence.status === 'none' ? 'none' : nextPresence.status
  for (const character of characters) {
    if (!character || typeof character.id !== 'string') continue
    const record = out.characters[character.id] ?? null
    const isPresent = nextStatus === 'listed' && presenceContains(nextPresence, character)
    const wasPresent = presenceContains(previousPresence, character) || record?.status === RESIDENCY.PRESENT
    let to = null
    if (isPresent) {
      if (!record || record.status !== RESIDENCY.PRESENT) to = RESIDENCY.PRESENT
    } else if (wasPresent && (!record || record.status === RESIDENCY.PRESENT)) {
      to = RESIDENCY.ACTIVE_OFFSTAGE
    }
    if (!to) continue
    const result = transitionResidency(out, {
      characterId: character.id,
      to,
      sourceSeq: seq,
      declaredBy: 'author',
      reason: `场景 v${sceneVersion}：${isPresent ? '作者确认在场' : '作者确认离开现场；无长期离场证据，默认仍属当前活动范围'}`,
      evidence: [{ kind: 'scene-confirmation', ref: `scene:${sceneVersion}`, sourceSeq: seq }],
    })
    if (result.ok) out = result.state
  }
  return out
}

export function residencyLabel(status) {
  switch (status) {
    case RESIDENCY.PRESENT: return '在场'
    case RESIDENCY.ACTIVE_OFFSTAGE: return '暂时离场（当前活动范围）'
    case RESIDENCY.LONG_TERM_ABSENT: return '长期离场'
    default: return '驻留状态未知'
  }
}
