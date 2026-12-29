/**
 * SEKAI · M3-B4-B：原生 Fork 子故事的**只读历史继承视图**。
 *
 * 本轮只做「父子故事之间的只读历史继承视图」，不做完整状态继承。核心原则：
 *
 *  **历史继承视图 ≠ 父账本复制 ≠ 故事状态恢复。**
 *
 * 因此本模块：
 *  - 不写任何文件；不向子账本复制父历史；不把继承内容注入模型上下文；
 *  - 不读取/恢复 state.md、scene.json、knowledge.json、人物认知、长期记忆、
 *    语义队列或历史快照；
 *  - 只回答一个问题：**这个子会话（原生 Fork 产物）能读到父故事哪一段可证明的历史？**
 *
 * 信任链：
 *  1. 父子关系只来自 M3-A 已持久化的 fork 契约（prepare → 宿主原生 fork → claim），
 *     并且**同时**与子故事 `story.json` 的谱系元数据、当前会话↔故事绑定三方交叉核对。
 *     来源不明 / 未登记 / 身份冲突的 fork 一律拒绝。
 *  2. 切点 `atSeq` 取自绑定记录（Session 域），不接受调用方传入；
 *     **不把 atSeq 换算成 ledgerSeq**，也不把 N 反推成宿主位置。
 *  3. 历史前缀只能由 M3-B4-A 收紧后的宿主授权入口产出：本模块调用注入的
 *     `resolveFromHost`（生产实现是 `SEKAI 服务.resolveHistoryPrefixFromHost`），
 *     并用 `authorizeHistoryInheritance` 做**进程内能力复核**。
 *     只有 `ledger-self-consistent`、没有宿主授权的结果一律拒绝。
 *
 * 保守口径（继承自 M3-B2 / M3-B3，未放宽）：
 *  - N = max(request.ledgerSeq) s.t. 已校验锚点 nativeSeq <= atSeq；
 *  - seq<=N 的行由「账本 append-only + 锚点水位」保证在切点之前入账；
 *  - **这不等于每条记录都获得独立宿主证明**。只有带 communication 见证的轮次行
 *    通过宿主事件交叉复验；其余行只享受水位顺序保证。视图逐条标注，不合并口径。
 */

import { authorizeHistoryInheritance } from './host-history-prefix.js'
import { FORK_REFUSAL, FORK_SOURCE_SEKAI } from './native-fork.js'
import { collectForkLineage } from './history-prefix.js'

export const FORK_HISTORY_VIEW_SCHEMA = 'sekai-fork-history-view/1'

/** 视图逐条归属等级：只有这两级，不制造第三级「大概可信」。 */
export const VIEW_ATTRIBUTION = Object.freeze({
  HOST_CROSS_CHECKED: 'host-cross-checked',
  PREFIX_WATERMARK_ONLY: 'prefix-watermark-only',
})

export const VIEW_REFUSAL = Object.freeze({
  INVALID_INPUT: 'E_INVALID_INPUT',
  UNTRUSTED_VIEW_INPUT: 'E_UNTRUSTED_VIEW_INPUT',
  BINDING_NOT_FOUND: 'E_FORK_BINDING_NOT_FOUND',
  BINDING_NOT_CLAIMED: 'E_FORK_BINDING_NOT_CLAIMED',
  UNTRUSTED_SOURCE: FORK_REFUSAL.UNTRUSTED_FORK_SOURCE,
  IDENTITY_CONFLICT: 'E_PARENT_CHILD_IDENTITY_CONFLICT',
  CUTOFF_INVALID: FORK_REFUSAL.INVALID_AT_SEQ,
  CUTOFF_MAPPING: FORK_REFUSAL.CUTOFF_MAPPING_UNPROVABLE,
  CHILD_BINDING_MISMATCH: 'E_CHILD_STORY_BINDING_MISMATCH',
  PARENT_BINDING_MISMATCH: 'E_PARENT_STORY_BINDING_MISMATCH',
  STORY_LINEAGE_MISMATCH: 'E_CHILD_STORY_LINEAGE_MISMATCH',
  PARENT_STORY_MISSING: 'E_PARENT_STORY_MISSING',
  PARENT_HISTORY_REFUSED: 'E_PARENT_HISTORY_REFUSED',
  HISTORY_NOT_AUTHORIZED: 'E_HISTORY_NOT_AUTHORIZED',
  HISTORY_IDENTITY_MISMATCH: 'E_HISTORY_IDENTITY_MISMATCH',
})

/** 只允许调用方提供一个字段；其余一律拒绝，避免「静默忽略」变成误用。 */
const ALLOWED_INPUT_FIELDS = Object.freeze(['childSessionId'])

/** 本轮明确不继承的内容（如实列出，避免把「可读视图」误当成「已恢复状态」）。 */
export const NOT_INHERITED = Object.freeze([
  'ledger-copy: 不向子账本复制父历史行',
  'state.md: 不恢复历史状态文件',
  'scene.json: 不恢复历史场景',
  'world.json.time: 不继承父故事当前日期/时段（子故事时间锚点未确认，需作者确定）',
  'knowledge.json: 不恢复知识库',
  'cognition: 不继承人物认知',
  'long-term-memory: 不继承长期记忆',
  'semantic-queue: 不继承语义队列与批次日志',
  'snapshots: 不继承历史快照',
  'model-context: 不自动注入模型上下文',
])

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const isSafeId = value => typeof value === 'string' && SAFE_ID.test(value) && value.trim() !== ''
const isNonNegativeInt = value => Number.isInteger(value) && value >= 0

const emptyCoverage = () => ({
  conservativePrefix: false,
  recordCount: 0,
  hostCrossCheckedRecords: 0,
  watermarkOnlyRecords: 0,
  everyRecordHostProven: false,
  note: '视图被拒绝，未产生任何可继承记录。',
})

function viewRefused(code, reason, detail = {}, extra = {}) {
  return {
    schema: FORK_HISTORY_VIEW_SCHEMA,
    ok: false,
    refusal: { code, reason, detail },
    identity: extra.identity ?? null,
    cutoff: extra.cutoff ?? null,
    N: null,
    authorization: {
      granted: false,
      gate: 'host-cross-checked',
      level: extra.level ?? 'none',
      code,
      reason,
      note: '未授权：本视图不提供任何可继承历史。',
    },
    coverage: emptyCoverage(),
    records: [],
    recordAttribution: [],
    afterCutoff: [],
    unprovable: [],
    prefixWithoutHostWitness: [],
    retracts: null,
    boundary: null,
    readonly: readonlySummary(),
    notInherited: NOT_INHERITED,
  }
}

function readonlySummary() {
  return {
    viewOnly: true,
    copiedToChildLedger: false,
    injectedToModelContext: false,
    restoredState: false,
    restoredScene: false,
    restoredKnowledge: false,
    inheritedCognition: false,
    inheritedMemory: false,
    inheritedSemanticQueue: false,
    inheritedSnapshots: false,
  }
}

/** 已知身份的局部视图；拒绝时也尽量把「核对到哪一步」如实带出。 */
function identityOf(record, childSessionId) {
  if (!record) return { child: { sessionId: childSessionId, storyId: null }, parent: null, fork: null }
  return {
    intentId: record.intentId ?? null,
    sourceKind: record.sourceKind ?? null,
    parent: { sessionId: record.parentSessionId ?? null, storyId: record.parentStoryId ?? null },
    child: { sessionId: childSessionId, storyId: record.childStoryId ?? null },
    fork: {
      atSeq: record.atSeq ?? null,
      inheritedEventCount: record.inheritedEventCount ?? null,
      seedLength: record.seedLength ?? null,
      durableBoundary: record.durableBoundary ?? null,
      ledgerWatermarkAtFork: record.ledgerWatermarkAtFork ?? null,
      ledgerBoundaryMapped: record.ledgerBoundaryMapped ?? null,
      claimedAt: record.claimedAt ?? null,
    },
  }
}

/**
 * 校验 M3-A 绑定契约 + 子故事谱系 + 当前会话绑定。
 * 不通过即拒绝；不尝试「修补」任何一处不一致。
 */
function inspectBinding(childSessionId, deps) {
  const record = deps.forkBindingOf(childSessionId)
  if (!record || typeof record !== 'object') {
    return { refusal: [VIEW_REFUSAL.BINDING_NOT_FOUND, '该子会话没有已登记的 SEKAI 原生 Fork 绑定', { childSessionId }] }
  }
  if (record.status !== 'claimed') {
    if (record.sourceKind !== FORK_SOURCE_SEKAI) {
      return {
        refusal: [VIEW_REFUSAL.UNTRUSTED_SOURCE, '来源不明或外部发起的 fork 未被 SEKAI 认领，禁止历史继承', {
          childSessionId, status: record.status ?? null, sourceKind: record.sourceKind ?? null,
        }, record],
      }
    }
    return {
      refusal: [VIEW_REFUSAL.BINDING_NOT_CLAIMED, `fork 绑定状态为 ${String(record.status)}，未完成认领`, {
        childSessionId, status: record.status ?? null,
      }, record],
    }
  }
  if (![FORK_SOURCE_SEKAI, 'official-ui'].includes(record.sourceKind) || record.sourceKind === 'official-ui' && record.historicalBoundary !== 'assistant-messageSeq-witness') {
    return {
      refusal: [VIEW_REFUSAL.UNTRUSTED_SOURCE, 'fork 来源或历史见证不受支持', {
        childSessionId, sourceKind: record.sourceKind ?? null,
      }, record],
    }
  }
  if (record.childSessionId !== childSessionId) {
    return {
      refusal: [VIEW_REFUSAL.IDENTITY_CONFLICT, '绑定记录的子会话身份与查询不一致', {
        queried: childSessionId, recorded: record.childSessionId ?? null,
      }, record],
    }
  }
  if (!isSafeId(record.parentSessionId) || record.parentSessionId === childSessionId) {
    return {
      refusal: [VIEW_REFUSAL.IDENTITY_CONFLICT, '父会话身份缺失或与子会话相同', {
        parentSessionId: record.parentSessionId ?? null, childSessionId,
      }, record],
    }
  }
  if (!isSafeId(record.childStoryId) || record.childStoryId === record.parentStoryId) {
    return {
      refusal: [VIEW_REFUSAL.IDENTITY_CONFLICT, '子故事身份缺失或与父故事相同（不是独立故事）', {
        childStoryId: record.childStoryId ?? null, parentStoryId: record.parentStoryId ?? null,
      }, record],
    }
  }
  if (!isNonNegativeInt(record.atSeq)) {
    return {
      refusal: [VIEW_REFUSAL.CUTOFF_INVALID, '绑定记录缺少合法的 Session 域切点 atSeq', {
        atSeq: record.atSeq ?? null,
      }, record],
    }
  }
  // 防御性：M3-A 明确 ledgerBoundaryMapped 恒为 false；为 true 说明有人试图把切点映射成账本切点。
  if (record.ledgerBoundaryMapped === true) {
    return {
      refusal: [VIEW_REFUSAL.CUTOFF_MAPPING, '绑定记录声称已完成 atSeq→ledgerSeq 映射；M3-A 契约禁止该映射', {
        ledgerBoundaryMapped: true,
      }, record],
    }
  }

  // 当前会话↔故事绑定必须仍指向 fork 契约里的那两个故事。
  const childBinding = deps.bindingOf(childSessionId)
  if (childBinding?.storyId !== record.childStoryId) {
    return {
      refusal: [VIEW_REFUSAL.CHILD_BINDING_MISMATCH, '子会话当前绑定的故事与 fork 契约不一致', {
        childSessionId, expected: record.childStoryId ?? null, actual: childBinding?.storyId ?? null,
      }, record],
    }
  }
  const parentBinding = deps.bindingOf(record.parentSessionId)
  if (parentBinding?.storyId !== record.parentStoryId) {
    return {
      refusal: [VIEW_REFUSAL.PARENT_BINDING_MISMATCH, '父会话当前绑定的故事与 fork 契约不一致（父身份已漂移）', {
        parentSessionId: record.parentSessionId, expected: record.parentStoryId ?? null, actual: parentBinding?.storyId ?? null,
      }, record],
    }
  }

  // 子故事自身持久化的谱系必须与注册表记录逐字段一致（两份独立记录互相印证）。
  let childStory
  try {
    childStory = deps.storyMetaOf(record.childStoryId)
  } catch (error) {
    return {
      refusal: [VIEW_REFUSAL.STORY_LINEAGE_MISMATCH, `子故事元数据不可读：${String(error?.message ?? error)}`, {
        childStoryId: record.childStoryId,
      }, record],
    }
  }
  const lineage = childStory?.nativeFork ?? null
  const mismatches = []
  if (!childStory) mismatches.push({ field: 'story.json', expected: record.childStoryId, got: null })
  else {
    if (childStory.id !== record.childStoryId) mismatches.push({ field: 'id', expected: record.childStoryId, got: childStory.id ?? null })
    if (childStory.nativeForkOf !== record.parentStoryId) mismatches.push({ field: 'nativeForkOf', expected: record.parentStoryId, got: childStory.nativeForkOf ?? null })
    if (!lineage) mismatches.push({ field: 'nativeFork', expected: 'object', got: null })
    else {
      for (const [field, expected] of [
        ['intentId', record.intentId],
        ['sourceKind', record.sourceKind],
        ['parentSessionId', record.parentSessionId],
        ['childSessionId', record.childSessionId],
        ['atSeq', record.atSeq],
        ['inheritedEventCount', record.inheritedEventCount],
        ['ledgerBoundaryMapped', false],
      ]) {
        if (lineage[field] !== expected) mismatches.push({ field: `nativeFork.${field}`, expected, got: lineage[field] ?? null })
      }
    }
  }
  if (mismatches.length > 0) {
    return {
      refusal: [VIEW_REFUSAL.STORY_LINEAGE_MISMATCH, '子故事持久化谱系与 fork 契约不一致（无法证明父子关系）', {
        childStoryId: record.childStoryId, mismatches,
      }, record],
    }
  }

  let parentStory
  try {
    parentStory = deps.storyMetaOf(record.parentStoryId)
  } catch (error) {
    parentStory = null
  }
  if (!parentStory) {
    return {
      refusal: [VIEW_REFUSAL.PARENT_STORY_MISSING, '父故事元数据不存在，无法读取其历史', {
        parentStoryId: record.parentStoryId,
      }, record],
    }
  }

  return { record, childStory, parentStory }
}

/**
 * 只读历史继承视图。
 *
 * @param {object} input 只允许 `{ childSessionId }`；切点与父身份一律取自持久化绑定。
 * @param {object} deps
 * @param {(childSessionId:string)=>object|null} deps.forkBindingOf M3-A 绑定记录（只读）
 * @param {(sessionId:string)=>object|null} deps.bindingOf 当前会话↔故事绑定（只读）
 * @param {(storyId:string)=>object|null} deps.storyMetaOf 故事 story.json（只读）
 * @param {(storyId:string)=>string} deps.storyDirOf 父故事目录（只读）
 * @param {(input:object)=>object} deps.resolveFromHost 宿主授权入口（SEKAI 服务闭包持有）
 */
export function resolveForkHistoryView(input = {}, deps = {}) {
  if (!deps || typeof deps !== 'object') deps = {}
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return viewRefused(VIEW_REFUSAL.INVALID_INPUT, '输入必须是对象', { got: input === null ? 'null' : typeof input })
  }
  const extraFields = Object.keys(input).filter(key => !ALLOWED_INPUT_FIELDS.includes(key))
  if (extraFields.length > 0) {
    // 切点、父身份、宿主证据、账本内容都必须由持久化契约与宿主读取路径给出，
    // 调用方自带一律拒绝（不静默忽略，避免被误当成已生效）。
    return viewRefused(VIEW_REFUSAL.UNTRUSTED_VIEW_INPUT, '视图只接受 childSessionId；切点、父身份与宿主证据不得由调用方提供', {
      rejectedFields: extraFields,
      acceptedFields: ALLOWED_INPUT_FIELDS,
    })
  }
  const childSessionId = input.childSessionId
  if (!isSafeId(childSessionId)) {
    return viewRefused(VIEW_REFUSAL.INVALID_INPUT, '缺少合法的 childSessionId', { got: childSessionId ?? null })
  }
  for (const name of ['forkBindingOf', 'bindingOf', 'storyMetaOf', 'storyDirOf', 'resolveFromHost']) {
    if (typeof deps[name] !== 'function') {
      return viewRefused(VIEW_REFUSAL.INVALID_INPUT, `视图依赖未接线：${name}`, { dependency: name })
    }
  }

  const inspected = inspectBinding(childSessionId, deps)
  if (inspected.refusal) {
    const [code, reason, detail, record] = inspected.refusal
    return viewRefused(code, reason, detail, { identity: identityOf(record, childSessionId) })
  }
  const { record, childStory } = inspected
  const identity = identityOf(record, childSessionId)

  // 宿主授权入口：输入完全取自持久化绑定；atSeq 是 Session 域，不做任何换算。
  let storyDir
  try {
    storyDir = deps.storyDirOf(record.parentStoryId)
  } catch (error) {
    return viewRefused(VIEW_REFUSAL.PARENT_STORY_MISSING, `父故事目录不可解析：${String(error?.message ?? error)}`, {
      parentStoryId: record.parentStoryId,
    }, { identity })
  }
  // FR-01：嵌套 Fork 的父账本原样保留更早祖先的来源命名空间（storyId 为祖先故事），
  // 沿子故事持久化的 nativeForkOf 链构造允许的来源集合；链循环/损坏即拒绝。
  const lineage = collectForkLineage(storyDir, childStory)
  if (!lineage.ok) {
    return viewRefused(VIEW_REFUSAL.STORY_LINEAGE_MISMATCH, '子故事 nativeForkOf 链不完整或存在循环，无法确定历史来源集合', {
      childStoryId: record.childStoryId, reason: lineage.reason ?? 'native-fork-lineage-invalid',
    }, { identity })
  }
  const allowedStoryIds = new Set([record.parentStoryId, ...lineage.ancestors.keys()])

  let gate
  try {
    gate = deps.resolveFromHost({
      storyDir,
      atSeq: record.atSeq,
      parentSessionId: record.parentSessionId,
      storyId: record.parentStoryId,
    })
  } catch (error) {
    return viewRefused(VIEW_REFUSAL.PARENT_HISTORY_REFUSED, `宿主授权入口抛出异常，已安全拒绝：${String(error?.message ?? error)}`, {
      parentSessionId: record.parentSessionId, atSeq: record.atSeq,
    }, { identity })
  }

  if (!gate || typeof gate !== 'object' || gate.ok !== true) {
    const gateCode = gate?.refusal?.code ?? null
    return viewRefused(
      VIEW_REFUSAL.PARENT_HISTORY_REFUSED,
      `父故事历史前缀未通过宿主授权（${String(gateCode ?? 'unknown')}）；拒绝降级为直接读取父账本`,
      {
        gateCode,
        gateReason: gate?.refusal?.reason ?? null,
        gateDetail: gate?.refusal?.detail ?? null,
        parentSessionId: record.parentSessionId,
        atSeq: record.atSeq,
      },
      { identity, level: gate?.verification?.level ?? 'none' },
    )
  }

  // 进程内能力复核：只有本进程宿主闸门亲手产出的结果才在 WeakSet 内。
  // 仅有 ledger-self-consistent（或任何自造结果）都到此为止。
  const authorization = authorizeHistoryInheritance(gate)
  if (authorization.authorized !== true) {
    return viewRefused(
      VIEW_REFUSAL.HISTORY_NOT_AUTHORIZED,
      '历史前缀未获得宿主授权（仅账本自洽或结果未经闸门登记），不得进入继承视图',
      {
        gateCode: authorization.code ?? null,
        gateReason: authorization.reason ?? null,
        level: gate?.verification?.level ?? null,
        hostWitness: gate?.verification?.hostWitness ?? null,
      },
      { identity, level: gate?.verification?.level ?? 'none' },
    )
  }

  // 授权结果必须仍然指向同一个父会话 / 同一个切点 / 同一个父故事。
  const identityMismatches = []
  if (gate.atSeq !== record.atSeq) identityMismatches.push({ field: 'atSeq', expected: record.atSeq, got: gate.atSeq ?? null })
  if (gate.hostEvidence?.sessionId !== record.parentSessionId) {
    identityMismatches.push({ field: 'hostEvidence.sessionId', expected: record.parentSessionId, got: gate.hostEvidence?.sessionId ?? null })
  }
  if (!isNonNegativeInt(gate.N)) identityMismatches.push({ field: 'N', expected: 'non-negative integer', got: gate.N ?? null })
  if (!Array.isArray(gate.prefix?.events)) identityMismatches.push({ field: 'prefix.events', expected: 'array', got: typeof gate.prefix?.events })
  const prefixEvents = Array.isArray(gate.prefix?.events) ? gate.prefix.events : []
  if (!identityMismatches.length && prefixEvents.length !== gate.N) {
    identityMismatches.push({ field: 'prefix.events.length', expected: gate.N, got: prefixEvents.length })
  }
  for (const row of prefixEvents) {
    if (!Number.isInteger(row?.seq) || row.seq < 1 || row.seq > gate.N) {
      identityMismatches.push({ field: 'prefix.events.seq', expected: `1..${gate.N}`, got: row?.seq ?? null })
      break
    }
    if (typeof row.storyId === 'string' && !allowedStoryIds.has(row.storyId)) {
      identityMismatches.push({ field: 'prefix.events.storyId', expected: [...allowedStoryIds], got: row.storyId })
      break
    }
  }
  if (identityMismatches.length > 0) {
    return viewRefused(VIEW_REFUSAL.HISTORY_IDENTITY_MISMATCH, '授权结果与 fork 契约的父身份/切点不一致', {
      mismatches: identityMismatches,
    }, { identity, level: gate.verification?.level ?? 'none' })
  }

  // 逐条归属：只有已校验锚点对应的轮次行是 host-cross-checked，其余仅水位顺序保证。
  const verifiedAnchorIds = new Set((gate.anchors ?? []).map(anchor => anchor.eventId))
  const recordAttribution = prefixEvents.map(row => {
    if (verifiedAnchorIds.has(row.id)) {
      return {
        seq: row.seq,
        id: row.id,
        kind: row.kind ?? null,
        attribution: VIEW_ATTRIBUTION.HOST_CROSS_CHECKED,
        basis: 'verified-communication-anchor',
        note: '该轮正文/请求/轮次结束已在宿主会话快照上交叉复验',
      }
    }
    return {
      seq: row.seq,
      id: row.id,
      kind: row.kind ?? null,
      attribution: VIEW_ATTRIBUTION.PREFIX_WATERMARK_ONLY,
      basis: row.kind === 'turn' ? 'no-host-witness-within-prefix' : 'anchor-watermark-ordering',
      note: row.kind === 'turn'
        ? '位于保守前缀内，但该轮没有宿主 communication 见证；只保证入账顺序在切点前'
        : '位于保守前缀内，由已校验锚点的账本水位保证在切点前入账；内容未获独立宿主证明',
    }
  })
  const hostCrossCheckedRecords = recordAttribution.filter(row => row.attribution === VIEW_ATTRIBUTION.HOST_CROSS_CHECKED).length

  const unprovableAll = Array.isArray(gate.unprovable) ? gate.unprovable : []
  const prefixWithoutHostWitness = unprovableAll.filter(row => row.reason === 'NO_HOST_WITNESS_BUT_WITHIN_PREFIX')
  const unprovable = unprovableAll.filter(row => row.reason !== 'NO_HOST_WITNESS_BUT_WITHIN_PREFIX')

  return {
    schema: FORK_HISTORY_VIEW_SCHEMA,
    ok: true,
    refusal: null,
    identity,
    cutoff: {
      sessionSeq: record.atSeq,
      ledgerWatermark: gate.N,
      conservativeRule: gate.boundary?.rule ?? null,
      mapping: 'none',
      note: 'atSeq 属 Session 域（宿主事件序号），N 属账本域（账本行号上界）；两者各自观测，本视图不做换算、不反推宿主位置。',
    },
    N: gate.N,
    authorization: {
      granted: true,
      gate: 'host-cross-checked',
      level: gate.verification?.level ?? null,
      hostWitness: gate.verification?.hostWitness ?? null,
      sessionId: gate.hostEvidence?.sessionId ?? null,
      fingerprint: gate.hostEvidence?.fingerprint ?? null,
      eventCount: gate.hostEvidence?.eventCount ?? null,
      readAt: gate.hostEvidence?.readAt ?? null,
      registryCrossChecked: gate.hostEvidence?.registryCrossChecked === true,
      note: '授权仅覆盖「该切点的保守前缀已被宿主内部事件交叉验证」这一事实；不代表前缀内每条记录都获得独立宿主证明。',
    },
    coverage: {
      conservativePrefix: true,
      recordCount: prefixEvents.length,
      hostCrossCheckedRecords,
      watermarkOnlyRecords: prefixEvents.length - hostCrossCheckedRecords,
      everyRecordHostProven: false,
      note: '保守前缀按 append-only 账本顺序与已校验锚点水位确定：seq<=N 的行保证在切点前入账。其中只有带宿主见证的轮次行获得独立宿主证明；其余行仅由水位顺序保证，不得包装成确定历史事实。',
    },
    // 原始记录：逐字保留，不解释、不改写、不合成角色认知。
    records: prefixEvents,
    recordAttribution,
    afterCutoff: (gate.excluded ?? []).map(row => ({ ...row, classification: 'EXPLICITLY_AFTER_CUTOFF' })),
    unprovable: unprovable.map(row => ({ ...row, classification: row.reason ?? 'UNDETERMINED_VS_CUTOFF' })),
    prefixWithoutHostWitness,
    retracts: gate.retracts ?? null,
    boundary: {
      conservative: gate.boundary?.conservative === true,
      rule: gate.boundary?.rule ?? null,
      openCut: gate.boundary?.openCut ?? [],
      afterTurnIndependentEvents: gate.boundary?.afterTurnIndependentEvents ?? [],
      note: '开放切点与轮后独立事件只作证据边界标注；本视图不补全、不外推。',
    },
    readonly: readonlySummary(),
    notInherited: NOT_INHERITED,
  }
}
