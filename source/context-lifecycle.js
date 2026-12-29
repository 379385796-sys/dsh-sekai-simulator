/** Own-context surface lifecycle. No semantic decisions and no history rewriting. */
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { z } from 'zod'
import { digest } from './evidence.js'

export const CONTEXT_SOURCE = 'roleplay-lab/context'
export const RETIRED_SOURCE = 'roleplay-lab/context-retired'
export const CONTEXT_VERSION = 1
// 帧内顺序即模型读到的顺序：处境（快照来源呈现 + 场景 + 快照注记）→ 状态 → 前置剧情 → 世界常识 → 人物（各自目标）→ 依据（认知/记忆）。
// M8-H：scenePresentation 是「供模型叙事参考的场景呈现」，只在场景快照过期时出现，
// 且必须排在 scene 之前 —— 旧快照以确定性口吻写在帧里，阅读顺序会把它的具体值
// 放在最高优先级（M8-B 诊断），前置历史来源说明可降低这种优先级。
// M9：worldContext 是**世界资料**（作者登记的地点/日期常识），不是当前处境断言，
// 因此排在 scene/state **之后**：先让模型读到作者确认的处境，避免资料以陈述口吻
// 抢先定义当前地点（M8-B/M8-J 反复修的同一类优先级问题）。
// M10-4：prologue 是「故事开始前已发生」的作者原文，排在 state 之后、世界常识之前：
// 当前处境优先，背景其次；它不能排在 scene 之前，否则会被读成此刻正在发生。
// scene 本身是「用于通信来源校验的原始快照」，逐字不动；新增字段不改变
// CONTEXT_VERSION：旧帧仍按同一版本校验并正常退休，帧身份由 textHash/revision 决定。
const fields = ['scenePresentation', 'scene', 'sceneNote', 'stateNote', 'state', 'prologue', 'worldContext', 'materialContext', 'narrativeFacts', 'standing', 'cognition', 'memory', 'inputPermissionNote']
// Stage 2：人物资料进入可退休的当前请求帧，不驻留 system prefix。仅在故事显式
// 开启 stage2 时使用；旧故事仍按上面的 11 字段逐字装配。
export const STAGE2_FIELDS = [
  'scenePresentation', 'scene', 'sceneNote', 'stage2Presence', 'stage2AuthorControl', 'stage2Anchors', 'stage2Channels',
  'stage2FullCards', 'stage2MiniCards', 'stage2BodyCards', 'stateNote', 'state',
  'prologue', 'worldContext', 'materialContext', 'narrativeFacts', 'standing', 'cognition', 'memory',
  'inputPermissionNote',
]
const entrySchema = z.object({ seq: z.number().int().nonnegative(), id: z.string(), hash: z.string(), storyId: z.string(), sessionId: z.string(), revision: z.string() })

export function isOwnedContext(message) {
  const s = message?.source
  return typeof message?.id === 'string' && message?.role === 'user' && s?.kind === CONTEXT_SOURCE && s.version === CONTEXT_VERSION &&
    typeof s.storyId === 'string' && typeof s.sessionId === 'string' && typeof s.revision === 'string' &&
    s.branchId === s.storyId && Number.isInteger(s.ledgerSeq) && s.ledgerSeq >= 0 && s.revisions &&
    Array.isArray(message.content) && message.content.length === 1 && message.content[0]?.type === 'text' &&
    typeof message.content[0].text === 'string' && digest(message.content[0].text) === s.textHash &&
    digest({ sessionId: s.sessionId, revisions: s.revisions, text: message.content[0].text }) === s.revision
}

// No text/history index: normally one live entry. Foreign events reuse the state.
// A fork deliberately inherits the old identity; reconcile retires it before use.
export const contextProjection = {
  key: 'roleplay-lab/context-lifecycle', stateVersion: 1,
  stateSchema: z.object({ active: z.array(entrySchema) }), init: () => ({ active: [] }),
  apply(state, event) {
    let active = state.active
    if (typeof event.surfaceOp === 'object') {
      const { startSeq, endSeq } = event.surfaceOp
      if (active.some(entry => entry.seq >= startSeq && entry.seq <= endSeq)) active = active.filter(entry => entry.seq < startSeq || entry.seq > endSeq)
    }
    if (event.type === 'user/message' && isOwnedContext(event.data)) {
      const m = event.data, s = m.source
      active = [...active, { seq: event.seq, id: m.id, hash: s.textHash, storyId: s.storyId, sessionId: s.sessionId, revision: s.revision }]
    }
    return active === state.active ? state : { active }
  },
}

export function contextTextOf(parts) {
  if (!parts) return ''
  const order = parts.stage2?.enabled === true ? STAGE2_FIELDS : fields
  return order.map(key => parts[key] ?? '').filter(Boolean).join('\n\n')
}

export function contextTextHashOf(parts) {
  return digest(contextTextOf(parts))
}

export function prepareContext(sessionId, parts, position = {}) {
  if (!parts) return null
  const stage2 = parts.stage2?.enabled === true
  const order = stage2 ? STAGE2_FIELDS : fields
  const text = contextTextOf(parts)
  if (!text) return null
  // Scope and source revisions are identities, never authority certifications.
  const revisions = {
    ledger: digest(parts.evidenceInputs.ledger.events),
    configuration: digest({ story: parts.evidenceInputs.story, cards: parts.evidenceInputs.cards }),
    state: {
      version: parts.meta.stateVersion ?? null,
      hash: parts.meta.stateHash ?? null,
      turnsSinceConfirm: parts.meta.stateTurnsSinceConfirm ?? null,
    },
    // M10-4：前置剧情变化必须进 revisions。否则证据包无法单看 revisions 判断是哪一版背景。
    // 只在作者真的填写过（prologueVersion > 0）时加入：没有前置剧情的既有故事，
    // 帧文本与 revision 都保持逐字不变，不因升级而多退休一次旧帧。
    ...((parts.meta.prologueVersion ?? 0) > 0
      ? { prologue: { version: parts.meta.prologueVersion, hash: parts.meta.prologueHash ?? null } }
      : {}),
    scene: { version: parts.evidenceInputs.story.sceneVersion ?? null, hash: parts.meta.sceneHash ?? null },
    // M9：世界资料版本必须进 revisions。否则世界资料变化时 revision 不变，
    // reusableContext() 会复用旧帧，新世界状态永远进不了 Prompt——而新增 parts 字段
    // 却不进 revisions 正是「看起来能工作、实际静默失效」的经典形态。
    // 用 hash（已归一化内容）而不是 version，才能在「重复提交同一份」时不抖动。
    world: {
      version: parts.meta.worldVersion ?? null,
      hash: parts.meta.worldHash ?? null,
      // World content is also derived from the current native author query. The
      // persisted world.json hash alone cannot invalidate a frame when a new query
      // activates a different place or suspends stale temporal conditions. Keep a
      // digest of the actual projection/activation state, never the author text.
      projectionHash: parts.meta.worldProjectionHash ?? null,
      conditionsActive: parts.meta.worldTime?.conditionsActive ?? null,
      activePlaceId: parts.meta.worldActivePlaceId ?? null,
    },
    cards: parts.meta.cardHashes ?? [], rules: { version: parts.meta.rulePackVersion ?? null, hash: parts.meta.ruleHash ?? null, worldAddendumHash: parts.meta.worldAddendumHash ?? null },
    ...(parts.meta.narrativeFactHash ? { narrativeFacts: { hash: parts.meta.narrativeFactHash } } : {}),
    // 四态驻留状态进入帧身份：人物状态/锚点/小卡文本变化即使 scene/state 未变，也必须
    // 让旧帧退休，不能复用旧驻留资料。只纳入摘要，不把整份状态档案复制进证据包。
    ...(stage2 ? { residency: parts.stage2.residency ?? null } : {}),
    materials: parts.meta.worldProjectionHash ? { projectionHash: parts.meta.worldProjectionHash } : null,
    // Retrieval results can change even when ledger/state/scene are unchanged.
    // Only the rendered frame and actual hits define identity. The query hash and
    // excluded-candidate reasons remain diagnostic only: if two queries produce
    // the same useful evidence, reusing the frame is both correct and cheaper.
    memory: parts.meta.memoryProjection
      ? {
          frameHash: parts.meta.memoryProjection.frameHash,
          hits: parts.meta.memoryProjection.hits,
        }
      : null,
  }
  const revision = digest({ sessionId, revisions, text })
  return createUserMessage({ content: [{ type: 'text', text }], source: {
    kind: CONTEXT_SOURCE, version: CONTEXT_VERSION, sessionId: String(sessionId),
    storyId: parts.meta.storyId, branchId: parts.meta.storyId, revision, textHash: digest(text),
    createdTurn: position.turn ?? null, createdStep: position.step ?? null,
    ledgerSeq: parts.evidenceInputs.ledger.lastSeq, revisions,
    frames: order.map(name => ({ name, chars: (parts[name] ?? '').length, hash: digest(parts[name] ?? '') })),
    ...(stage2 ? { stage2: { enabled: true, activeScope: parts.stage2.activeScope ?? [], residency: parts.stage2.residency ?? null, generation: parts.stage2.generation ?? 0, cutoffSeq: parts.stage2.cutoffSeq ?? null } } : {}),
  } })
}

/**
 * A frame this step would write is already the single active frame.
 *
 * Identity, not content alone: the same revision under another session/story is a
 * different lineage (fork seed) and must go through retirement, never reuse.
 */
export function reusableContext(session, state, desired) {
  if (!desired || !state || !Array.isArray(state.active) || state.active.length !== 1) return null
  const entry = state.active[0]
  if (!entry || entry.revision !== desired.source.revision) return null
  if (entry.sessionId !== String(session.id)) return null
  if (entry.storyId !== desired.source.storyId) return null
  return entry
}

/**
 * Re-verify a reused frame immediately before the request. A projected entry is a
 * claim: only the derived message with matching hash/revision proves the surface
 * still carries exactly that frame. Any doubt is reported, never silently reused.
 */
/**
 * Metadata-only churn candidate: the active frame was rendered from the exact same
 * field text this step just derived fresh (`textHash`), while broad source revisions
 * (ledger append, story metadata, turn-age counters) moved on. Callers must still
 * pass expectedTextHash = contextTextHashOf(currentParts) to verifyReusedContext so
 * the retained surface message is proven byte-identical to THIS step's fresh view.
 */
export function reusableContentIdenticalContext(session, state, desired) {
  if (!desired || !state || !Array.isArray(state.active) || state.active.length !== 1) return null
  const entry = state.active[0]
  if (!entry || entry.hash !== desired.source.textHash) return null
  if (entry.sessionId !== String(session.id)) return null
  if (entry.storyId !== desired.source.storyId) return null
  // The retained message keeps its original identity metadata (revision,
  // ledgerSeq, createdTurn/Step). Those fields record when the frame was
  // written; they are not a claim that the surrounding state is still current.
  // Callers must re-prove the surface text against this step's fresh parts via
  // verifyReusedContext and must not reuse a frame already scheduled for
  // retirement (restore or deactivation).
  return entry
}

export function verifyReusedContext(session, state, entry, expectedTextHash) {
  const active = Array.isArray(state?.active) ? state.active : []
  const unique = Boolean(entry) && active.length === 1 && active[0].seq === entry.seq && active[0].revision === entry.revision
  const nodes = new Set(session.surface.nodes)
  const message = unique && nodes.has(entry.seq) ? session.deriveMessages().find(item => item.id === entry.id) : undefined
  const verified = Boolean(unique && message && isOwnedContext(message) &&
    message.source.textHash === entry.hash && (expectedTextHash === undefined || message.source.textHash === expectedTextHash) &&
    message.source.revision === entry.revision &&
    message.source.sessionId === String(session.id) && message.source.storyId === entry.storyId)
  return verified
    ? { verified: true, unresolved: [] }
    : { verified: false, unresolved: [{ seq: entry?.seq ?? null, messageId: entry?.id ?? null, reason: 'reuse-frame-not-verifiable' }] }
}

/** Commit only inside an open step (agent/request), before request admission. */
export function reconcileContext(session, state, desired, position, forceReplace = false, retirementReasons = null) {
  const keep = !forceReplace && state.active.length === 1 && desired && state.active[0].revision === desired.source.revision &&
    state.active[0].sessionId === String(session.id) && state.active[0].storyId === desired.source.storyId
  const retired = []
  // Verify the full plan before any append. No ranges spanning foreign nodes.
  // Messages omit dormant nodes; never zip their positions with surface.nodes.
  const messages = new Map(state.active.length ? session.deriveMessages().map(m => [m.id, m]) : [])
  const nodes = new Set(session.surface.nodes)
  const verified = [], unresolved = []
  for (const entry of state.active) {
    if (!nodes.has(entry.seq)) continue
    const message = messages.get(entry.id)
    if (!isOwnedContext(message) || message.source.textHash !== entry.hash || message.source.revision !== entry.revision) {
      unresolved.push({ seq: entry.seq, messageId: entry.id, reason: 'producer-identity-or-content-mismatch-preserved' })
    } else verified.push(entry)
  }
  if (keep && verified.length === 1) return { message: null, retired: [], unresolved, current: state.active[0], reused: true }
  for (const entry of verified) {
    // Empty developer nodes are documented dormant surface nodes: no wire message,
    // no invented placeholder, no new system instruction, original event retained.
    const event = session.append('developer/message', {
      ...position,
      message: { id: `rp-retired-${session.id}-${entry.seq}`, role: 'developer', content: [], source: {
        kind: RETIRED_SOURCE, version: CONTEXT_VERSION, previousMessageId: entry.id,
        previousRevision: entry.revision,
        reason: retirementReasons?.get?.(entry.seq) ?? (desired ? 'view-superseded' : 'disabled-or-unbound'),
      } },
    }, { surfaceOp: { op: 'replace', startSeq: entry.seq, endSeq: entry.seq }, sourceEventSeqs: [entry.seq] })
    retired.push({ seq: entry.seq, replacementSeq: event.seq, messageId: entry.id, revision: entry.revision })
  }
  return { message: desired, retired, unresolved, current: null, reused: false }
}
