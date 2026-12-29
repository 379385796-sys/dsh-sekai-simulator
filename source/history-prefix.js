/**
 * SEKAI · M3-B2：历史前缀只读解析器（独立模块）。
 * M3-B3 修订：摘录 ↔ 正文的绑定改由宿主交叉复验**重建**（见 verifyAnchor 注释）。
 *
 * 边界（严格遵守）：
 *  - 只调用 readLedger 读父故事账本；**不写任何文件**，不创建/修改子故事。
 *  - 不接线 index.js，不改 native-fork.js；入口原样复用 M3-A 的 assertNoCutoffMapping 闸门。
 *  - 不复制 ledger / scene / state / knowledge / 语义队列 / 批次日志；输出只是内存中的查询结果。
 *  - 不执行历史继承，不重放、不归约「当前有效状态」。
 *
 * 信任模型（如实声明，不夸大）：
 *  communicationHash 是**无密钥哈希**，不是签名/MAC。重算 seal 与各字段一致性只能证明
 *  「账本内自洽」，不能单凭账本认证写入者一定是宿主。SEKAI 的宿主来源保证来自写入路径
 *  （communication 只能由宿主 llm/stream 观察产生的 communicationRequests 注入，HTTP
 *  recordTurn 请求体无法提供 request witness）。若调用方额外提供 sessionEvents（父会话
 *  事件快照），本解析器会交叉复验 turn/end、assistant/message 与 context 消息，达到
 *  'host-cross-checked' 级别；否则为 'ledger-self-consistent'，并在结果里明确标注。
 *  ★ M3-B3：'host-cross-checked' 只是**级别标注**，不是授权。授权闸门见 host-history-prefix.js：
 *    事件必须来自宿主内部读取路径（readHostSessionEvidence），否则不得授权历史继承。
 *
 * 保守口径：N = max(request.ledgerSeq) s.t. 已校验锚点 nativeSeq <= atSeq。
 * 账本 append-only + seq 单调 + 锚点时刻不晚于切点 ⇒ seq<=N 的行必在切点之前入账。
 */
import { excerpt, readLedger } from './store.js'
import { COMMUNICATION_VERSION, communicationHash, communicationText } from './communication.js'
import { assertNoCutoffMapping, NativeForkRefusal, FORK_REFUSAL } from './native-fork.js'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const HISTORY_PREFIX_SCHEMA = 'sekai-history-prefix/1'
export const CONSERVATIVE_RULE = 'N = max(request.ledgerSeq) s.t. verified anchor.nativeSeq <= atSeq'

export const PREFIX_REFUSAL = Object.freeze({
  CUTOFF_MAPPING: FORK_REFUSAL.CUTOFF_MAPPING_UNPROVABLE,
  INVALID_INPUT: 'E_INVALID_INPUT',
  LEDGER_BOUNDARY_INCOMPLETE: 'E_LEDGER_BOUNDARY_INCOMPLETE',
  NO_TRUSTED_ANCHOR: 'E_NO_TRUSTED_ANCHOR',
  ANCHOR_PROVENANCE: 'E_ANCHOR_PROVENANCE_INVALID',
  EVIDENCE_CONFLICT: 'E_EVIDENCE_CONFLICT',
  SOURCE_DRIFT: 'E_SOURCE_DRIFT',
  RETRACT_AMBIGUOUS: 'E_RETRACT_TIMING_AMBIGUOUS',
})

const INDEPENDENT_SESSION_EVENTS = Object.freeze([
  'session/title', 'session/title-llm-request', 'permission/preset', 'sandbox/mode',
  'approval/policy', 'model/selection',
])
/**
 * M3-B3：宿主「一次请求真正被派发」的事件类型。
 * 真实宿主实测：turn 内依次出现 request/header（seq 12 / 27）与 request/context（seq 13）；
 * 二者都不带 turn 字段，因此靠「轮内位置」定位（turn/start 之后、正文之前）。
 */
const REQUEST_DISPATCH_TYPES = Object.freeze(['request/header', 'request/context'])
const messageOf = e => e?.data?.message ?? e?.data
const isNonNegativeInt = v => Number.isInteger(v) && v >= 0
const nonEmptyString = v => typeof v === 'string' && v !== ''
const readJsonFile = path => {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}

/**
 * 沿 story.json 的 nativeForkOf 链收集「祖先故事 id → 写该段历史的会话 id」。
 * 只读、失败即停止；循环引用视为不完整（fail-closed）。祖先 story.json 缺失时
 * 仍保留直接父代映射（它由本故事 story.json 自身证明），但不继续外推。
 */
export function collectForkLineage(storyDir, ownStory) {
  const ancestors = new Map()
  if (!ownStory || typeof ownStory !== 'object' || !nonEmptyString(ownStory.id)) return { ok: true, ancestors }
  const seen = new Set([ownStory.id])
  let current = ownStory
  let dir = storyDir
  for (let depth = 0; depth < 64; depth += 1) {
    const parentStoryId = current?.nativeForkOf
    const parentSessionId = current?.nativeFork?.parentSessionId ?? current?.nativeForkParentSessionId
    if (!nonEmptyString(parentStoryId) || !nonEmptyString(parentSessionId)) break
    if (seen.has(parentStoryId)) return { ok: false, ancestors, reason: 'native-fork-lineage-cycle' }
    seen.add(parentStoryId)
    if (!ancestors.has(parentStoryId)) ancestors.set(parentStoryId, parentSessionId)
    dir = join(dirname(dir), parentStoryId)
    const parentStory = readJsonFile(join(dir, 'story.json'))
    if (!parentStory || parentStory.id !== parentStoryId) break
    current = parentStory
  }
  return { ok: true, ancestors }
}

/**
 * FR-01：为账本里的每一行确定来源命名空间（origin storyId → 来源会话 id）。
 *  - 本故事自身：storyId → 调用方给定的 parentSessionId（当前会话）。
 *  - 继承行：来自 story.json 的 nativeForkOf 链；没有 story.json 的历史夹具时，仅接受
 *    位于本会话行之前的继承前缀，且继承 turn 行的 inheritedFrom 必须与 evidence 自洽。
 * 任何无法证明来源的行都会让边界校验失败（fail-closed）。
 */
function resolveLedgerOrigins({ storyDir, events, declaredStoryId, parentSessionId }) {
  const ownStory = readJsonFile(join(storyDir, 'story.json'))
  const ownStoryId = ownStory && nonEmptyString(ownStory.id) ? ownStory.id : null
  if (nonEmptyString(declaredStoryId) && ownStoryId && declaredStoryId !== ownStoryId) {
    return { ok: false, storyId: declaredStoryId, failures: [{ kind: 'story-id-drift', storyId: declaredStoryId, expected: ownStoryId, note: '调用方声明的 storyId 与 story.json 不一致' }] }
  }
  let storyId = nonEmptyString(declaredStoryId) ? declaredStoryId : ownStoryId
  if (!storyId) {
    const ownerRows = events.filter(e => e.evidence?.sessionId === parentSessionId)
    const ownerStoryIds = [...new Set(ownerRows.map(e => e.storyId).filter(nonEmptyString))]
    storyId = ownerStoryIds.length === 1 ? ownerStoryIds[0] : (events.find(e => nonEmptyString(e.storyId))?.storyId ?? null)
  }
  if (!storyId) return { ok: false, storyId: null, failures: [] }
  const origins = new Map([[storyId, parentSessionId]])
  if (ownStory && ownStory.id === storyId) {
    const lineage = collectForkLineage(storyDir, ownStory)
    if (!lineage.ok) return { ok: false, storyId, failures: [{ kind: lineage.reason ?? 'native-fork-lineage-invalid', storyId }] }
    for (const [ancestorId, ancestorSessionId] of lineage.ancestors) {
      if (ancestorId === storyId) return { ok: false, storyId, failures: [{ kind: 'native-fork-lineage-cycle', storyId: ancestorId }] }
      if (!origins.has(ancestorId)) origins.set(ancestorId, ancestorSessionId)
    }
    return { ok: true, storyId, origins, lineage: 'story-metadata' }
  }
  const firstOwnIndex = events.findIndex(e => (e.storyId === storyId || e.storyId === undefined) && e.evidence?.sessionId === parentSessionId)
  const inferred = new Map()
  const failures = []
  for (let i = 0; i < events.length; i += 1) {
    const e = events[i]
    const rowStory = nonEmptyString(e.storyId) ? e.storyId : storyId
    if (rowStory === storyId) continue
    const inherited = e.inheritedFrom
    const claimsInheritance = inherited && typeof inherited === 'object' && nonEmptyString(inherited.sessionId)
    if (e.kind !== 'turn' && !claimsInheritance) {
      // 非 turn 行没有自身凭据，只能作为「已由继承 turn 行证明的祖先故事」的附属行；
      // 出现在本会话行之后、或来源从未被证明时都按 storyId 漂移拒绝。
      if (firstOwnIndex !== -1 && i > firstOwnIndex) {
        failures.push({ kind: 'story-id-drift', index: i, storyId: rowStory, expected: storyId })
      }
      continue
    }
    if (firstOwnIndex !== -1 && i > firstOwnIndex) {
      failures.push({ kind: 'inherited-row-after-own', index: i, storyId: rowStory })
      continue
    }
    if (e.kind === 'turn') {
      const evidenceSession = e.evidence?.sessionId
      if (!claimsInheritance) {
        failures.push({ kind: 'inherited-origin-unproven', index: i, storyId: rowStory })
        continue
      }
      if (evidenceSession !== inherited.sessionId || inherited.messageSeq !== e.evidence?.messageSeq || inherited.sessionId === parentSessionId) {
        failures.push({ kind: 'inherited-origin-drift', index: i, storyId: rowStory, sessionId: inherited.sessionId })
        continue
      }
      if (inferred.has(rowStory) && inferred.get(rowStory) !== inherited.sessionId) {
        failures.push({ kind: 'inherited-origin-conflict', index: i, storyId: rowStory })
        continue
      }
      inferred.set(rowStory, inherited.sessionId)
    }
  }
  for (let i = 0; i < events.length; i += 1) {
    const rowStory = nonEmptyString(events[i].storyId) ? events[i].storyId : storyId
    if (rowStory !== storyId && !inferred.has(rowStory) && !failures.some(f => f.index === i)) {
      failures.push({ kind: 'story-id-drift', index: i, storyId: rowStory, expected: storyId })
    }
  }
  if (failures.length > 0) return { ok: false, storyId, failures }
  for (const [ancestorId, ancestorSessionId] of inferred) origins.set(ancestorId, ancestorSessionId)
  return { ok: true, storyId, origins, lineage: 'inherited-from' }
}

/** 统一拒绝结构：ok=false 时 prefix 恒为空，消费方不得据此继承任何东西。 */
function refused(code, reason, detail = {}, extra = {}) {
  return {
    schema: HISTORY_PREFIX_SCHEMA,
    ok: false,
    refusal: { code, reason, detail },
    atSeq: extra.atSeq ?? null,
    N: null,
    verification: { level: 'none', hostWitness: 'unverified', trustNote: '解析被拒绝，未产生可查询前缀' },
    anchors: [],
    prefix: emptyPrefix(),
    excluded: [],
    unprovable: [],
    retracts: emptyRetracts(),
    boundary: { conservative: true, rule: CONSERVATIVE_RULE, monotonic: null, openCut: [], afterTurnIndependentEvents: [] },
    completeness: { rows: 0, corrupt: 0, seqContiguous: null, duplicateIds: [], anchorsVerified: 0, anchorsRejected: 0 },
    m3aGate: 'assertNoCutoffMapping',
  }
}
const emptyPrefix = () => ({ events: [], seqs: [], retractsWithinPrefix: [], currentStateApplied: false, note: '' })
const emptyRetracts = () => ({
  provableBeforeCutoff: [], provableAfterCutoff: [], undeterminedTiming: [], undeterminedHittingPrefix: [],
  currentStateApplied: false,
  note: '当前 schema 下 retract 只带 evidence.reason，无 Session 域凭据，故 seq>N 的撤回无法证明「确定在切点之后」。',
  warning: '父故事当前的 activeEvents()（已应用撤回）不等于切点时刻的历史状态；本解析器不归约当前状态。',
})

/**
 * 账本边界完整性：坏行 / seq 缺口 / 重复 id / storyId 漂移都视为边界不完整。
 *
 * FR-01：Fork 恢复的子账本原样保留继承行的来源命名空间（storyId / evidence.sessionId 指向
 * 祖代故事与会话）。传入 origins（storyId → 该来源的会话 id，含本故事自身）时按来源逐一
 * 校验行身份；不传时维持旧行为（所有行必须属于 storyId 自身）。
 */
export function inspectLedgerBoundary(ledger, storyId, origins = null) {
  const failures = []
  const events = ledger.events
  if (ledger.corrupt.length > 0) failures.push({ kind: 'corrupt-rows', count: ledger.corrupt.length, sample: ledger.corrupt[0] })
  const ids = new Set()
  const duplicateIds = []
  for (let i = 0; i < events.length; i += 1) {
    const e = events[i]
    if (!Number.isInteger(e.seq)) failures.push({ kind: 'non-integer-seq', index: i, seq: e.seq })
    else if (e.seq !== i + 1) failures.push({ kind: 'seq-gap-or-reorder', index: i, seq: e.seq, expected: i + 1 })
    if (typeof e.id !== 'string' || e.id === '') failures.push({ kind: 'missing-id', index: i })
    if (ids.has(e.id)) duplicateIds.push(e.id)
    ids.add(e.id)
    if (typeof e.storyId === 'string') {
      if (!origins) {
        if (e.storyId !== storyId) failures.push({ kind: 'story-id-drift', index: i, storyId: e.storyId, expected: storyId })
      } else if (!origins.has(e.storyId)) {
        failures.push({ kind: 'story-id-drift', index: i, storyId: e.storyId, expected: storyId, allowedOrigins: [...origins.keys()] })
      } else {
        const expectedSession = origins.get(e.storyId)
        const evidenceSession = e.evidence?.sessionId
        if (typeof evidenceSession === 'string' && evidenceSession !== expectedSession) {
          failures.push({ kind: 'session-id-drift', index: i, storyId: e.storyId, sessionId: evidenceSession, expected: expectedSession })
        }
        if (e.inheritedFrom !== undefined && e.inheritedFrom !== null) {
          const inherited = e.inheritedFrom
          if (e.storyId === storyId) failures.push({ kind: 'inherited-from-on-own-story', index: i, storyId: e.storyId })
          if (!inherited || typeof inherited !== 'object' || inherited.sessionId !== expectedSession) {
            failures.push({ kind: 'inherited-from-drift', index: i, storyId: e.storyId, got: inherited?.sessionId ?? null, expected: expectedSession })
          } else if (e.evidence && inherited.messageSeq !== e.evidence.messageSeq) {
            failures.push({ kind: 'inherited-from-drift', index: i, storyId: e.storyId, messageSeq: inherited.messageSeq ?? null, expected: e.evidence.messageSeq ?? null })
          }
        }
      }
    }
  }
  if (duplicateIds.length > 0) failures.push({ kind: 'duplicate-id', ids: duplicateIds })
  return {
    ok: failures.length === 0,
    failures,
    rows: events.length,
    lastSeq: events.at(-1)?.seq ?? 0,
    corrupt: ledger.corrupt.length,
    seqContiguous: !failures.some(f => f.kind === 'seq-gap-or-reorder' || f.kind === 'non-integer-seq'),
    duplicateIds,
  }
}

/**
 * 校验单个双域锚点。**真正重算** seal 与 bindCommunication 的 drift 公式，
 * 并逐项比对 completion / quote / 身份 / 水位；不因「字段存在」就采信。
 */
export function verifyAnchor(event, ctx) {
  const failures = []
  const crossFailures = []
  const push = (code, detail = {}) => failures.push({ code, ...detail })
  if (event.kind !== 'turn') push('NOT_A_TURN_EVENT')
  const c = event.evidence?.communication
  const ev = event.evidence ?? {}
  if (!c || typeof c !== 'object') {
    push('NO_COMMUNICATION_WITNESS')
    return { ok: false, failures, crossFailures: [], level: 'none', anchor: null }
  }
  const r = c.request ?? {}

  if (c.version !== COMMUNICATION_VERSION) push('VERSION_MISMATCH', { got: c.version })
  if (c.status !== 'bound') push('NOT_BOUND', { status: c.status ?? null, reason: c.reason ?? null })
  if (c.status === 'bound' && c.reason !== null && c.reason !== undefined) push('BOUND_WITH_REASON', { reason: c.reason })

  // seal 重算：body = communication 去掉 seal 字段；哈希覆盖 status/reason/request/completion/recording。
  if (typeof c.seal !== 'string') push('SEAL_MISSING')
  else {
    const { seal, ...body } = c
    const recomputed = communicationHash(body)
    if (recomputed !== seal) push('SEAL_MISMATCH', { recomputed: recomputed.slice(0, 16), stored: seal.slice(0, 16) })
  }

  if (!c.request || typeof c.request !== 'object') push('REQUEST_MISSING')
  if (!isNonNegativeInt(r.nativeSeq)) push('NATIVE_SEQ_INVALID', { got: r.nativeSeq ?? null })
  if (!isNonNegativeInt(r.ledgerSeq)) push('LEDGER_SEQ_INVALID', { got: r.ledgerSeq ?? null })
  if (isNonNegativeInt(r.ledgerSeq) && event.seq !== r.ledgerSeq + 1) {
    push('WATERMARK_MISMATCH', { eventSeq: event.seq, expected: r.ledgerSeq + 1 })
  }

  // Session / 故事身份
  if (r.storyId !== ctx.storyId) push('STORY_ID_MISMATCH', { got: r.storyId ?? null })
  if (typeof event.storyId === 'string' && event.storyId !== ctx.storyId) push('EVENT_STORY_ID_MISMATCH', { got: event.storyId })
  if (r.sessionId !== ctx.parentSessionId) push('SESSION_ID_MISMATCH', { got: r.sessionId ?? null })
  if (ev.sessionId !== ctx.parentSessionId) push('EVENT_SESSION_ID_MISMATCH', { got: ev.sessionId ?? null })
  if (r.requestMessage?.source?.sessionId !== ctx.parentSessionId) push('CONTEXT_SESSION_ID_MISMATCH')

  // completion ↔ evidence 交叉一致
  const comp = c.completion ?? {}
  if (comp.messageSeq !== ev.messageSeq) push('MESSAGE_SEQ_MISMATCH', { got: comp.messageSeq ?? null, expected: ev.messageSeq ?? null })
  if (comp.turnSeq !== ev.turnSeq) push('TURN_SEQ_MISMATCH', { got: comp.turnSeq ?? null, expected: ev.turnSeq ?? null })
  if (comp.textHash !== ev.textHash) push('TEXT_HASH_MISMATCH')
  // 账本里的 quote 是**摘录**，不是正文全文：正文超过 640 字时按头 480 / 尾 160 截断，
  // 并且做了 \r\n 归一 + 去首尾空白。因此**不能**拿摘录去重算全文哈希——
  // M3-B2 的实现正是这样做的，结果是任何超过 640 字的真实正文都被判成
  // QUOTE_HASH_MISMATCH（真实宿主实测：674 字段落 → 摘录 644 字 → 全量拒绝）。
  // 账本域能验证的是结构与自洽：
  //  - 摘录存在、字数与哈希字段合法；
  //  - 全文哈希与 communication 见证里的 completion.textHash 一致（见 TEXT_HASH_MISMATCH）。
  // 「摘录确实是宿主正文的忠实截取」必须由宿主交叉复验**重建**（见下方 cross-check 段）。
  if (typeof ev.quote === 'string') {
    if (!isNonNegativeInt(ev.textChars)) push('TEXT_CHARS_INVALID', { got: ev.textChars ?? null })
    if (typeof ev.textHash !== 'string' || !/^[0-9a-f]{64}$/i.test(ev.textHash)) push('TEXT_HASH_INVALID', { got: ev.textHash ?? null })
  } else push('QUOTE_MISSING')

  // requestMessage / 场景快照自洽
  const rm = r.requestMessage ?? {}
  if (rm.source?.kind !== 'roleplay-lab/context') push('CONTEXT_KIND_MISMATCH', { got: rm.source?.kind ?? null })
  // FR-01：上下文帧自带的来源命名空间必须与本锚点的来源故事/会话一致（字段存在时才校验）。
  if (rm.source?.storyId !== undefined && rm.source.storyId !== r.storyId) push('CONTEXT_SOURCE_STORY_MISMATCH', { got: rm.source.storyId, expected: r.storyId ?? null })
  if (typeof rm.text === 'string' && rm.source?.textHash !== communicationHash(rm.text)) push('CONTEXT_TEXT_HASH_MISMATCH')
  if (typeof rm.text === 'string' && typeof r.sceneText === 'string' && !rm.text.includes(r.sceneText)) push('SCENE_TEXT_NOT_IN_CONTEXT')
  if (typeof r.sceneText === 'string' && r.sceneHash !== communicationHash(r.sceneText)) push('SCENE_HASH_MISMATCH')

  // 来源一致性：重算 bindCommunication 的 drift 公式，确认 status='bound' 不是自封的。
  const rec = c.recording
  if (!rec || typeof rec !== 'object') push('RECORDING_MISSING')
  else {
    if (rec.sceneVersion !== r.sceneVersion) push('DRIFT_SCENE_VERSION')
    if (rec.stateVersion !== r.stateVersion) push('DRIFT_STATE_VERSION')
    // 缺字段时不得拿 undefined 去算哈希（communicationHash(undefined) 会抛），
    // 按「来源不完整」安全拒绝，而不是让整次解析崩掉。
    if (rec.scene === undefined || rec.scene === null) push('RECORDING_SCENE_MISSING')
    else if (r.scene === undefined || r.scene === null) push('REQUEST_SCENE_MISSING')
    else if (communicationHash(rec.scene) !== communicationHash(r.scene)) push('DRIFT_SCENE')
    if (rec.cards === undefined || rec.cards === null) push('RECORDING_CARDS_MISSING')
    else if (r.cards === undefined || r.cards === null) push('REQUEST_CARDS_MISSING')
    else if (communicationHash(rec.cards) !== communicationHash(r.cards)) push('DRIFT_CARDS')
    if (rec.ledgerSeq !== r.ledgerSeq) push('DRIFT_LEDGER_SEQ')
    if (r.aliases === undefined || r.aliases === null) push('REQUEST_ALIASES_MISSING')
    else if (communicationHash(rec.aliases ?? []) !== communicationHash(r.aliases)) push('DRIFT_ALIASES')
  }

  // 可选：父会话事件快照交叉复验（提高可信级别，防「自洽伪造」）。
  let crossChecked = false
  if (Array.isArray(ctx.sessionEvents)) {
    const ses = ctx.sessionEvents
    if (!ses.some(e => e.seq === r.nativeSeq)) crossFailures.push({ code: 'NATIVE_SEQ_NOT_IN_SESSION', nativeSeq: r.nativeSeq })
    const end = ses.find(e => e.type === 'turn/end' && e.seq === comp.turnSeq)
    if (!end) crossFailures.push({ code: 'TURN_END_NOT_FOUND', turnSeq: comp.turnSeq })
    else if (end.data?.reason?.kind !== 'completed') crossFailures.push({ code: 'TURN_END_NOT_COMPLETED' })
    const assistant = ses.find(e => e.type === 'assistant/message' && e.seq === comp.messageSeq)
    if (!assistant) crossFailures.push({ code: 'ASSISTANT_MESSAGE_NOT_FOUND', messageSeq: comp.messageSeq })
    else {
      const text = communicationText(messageOf(assistant))
      if (communicationHash(text) !== comp.textHash) crossFailures.push({ code: 'ASSISTANT_TEXT_HASH_MISMATCH' })
      // 用宿主正文**重建**账本摘录并逐字比对：这是「摘录 ↔ 正文」的唯一可靠绑定，
      // 比 M3-B2 的「拿摘录重算全文哈希」更强（要求摘录与确定性截取结果逐字相同）。
      const rebuilt = excerpt(text)
      if (rebuilt.quote !== ev.quote) crossFailures.push({ code: 'QUOTE_NOT_FAITHFUL_EXCERPT', rebuiltChars: rebuilt.quote.length, storedChars: typeof ev.quote === 'string' ? ev.quote.length : null })
      if (rebuilt.textChars !== ev.textChars) crossFailures.push({ code: 'TEXT_CHARS_MISMATCH', got: rebuilt.textChars, expected: ev.textChars ?? null })
      if (rebuilt.textHash !== ev.textHash) crossFailures.push({ code: 'TEXT_HASH_NOT_EXCERPT' })
    }
    const contextEv = ses.find(e => e.seq <= r.nativeSeq && messageOf(e)?.id === rm.id)
    if (!contextEv) crossFailures.push({ code: 'CONTEXT_MESSAGE_NOT_FOUND', id: rm.id ?? null })
    else {
      if (communicationText(messageOf(contextEv)) !== rm.text) crossFailures.push({ code: 'CONTEXT_TEXT_MISMATCH' })
      // FR-01：宿主事件快照里上下文帧的来源命名空间是祖先来源的宿主侧证据；
      // 伪造账本把继承行改标成别的 storyId/sessionId 时，这里会与宿主帧对不上。
      const hostSource = messageOf(contextEv)?.source
      if (hostSource?.sessionId !== undefined && hostSource.sessionId !== r.sessionId) {
        crossFailures.push({ code: 'CONTEXT_SOURCE_SESSION_MISMATCH', got: hostSource.sessionId ?? null, expected: r.sessionId ?? null })
      }
      if (hostSource?.storyId !== undefined && hostSource.storyId !== r.storyId) {
        crossFailures.push({ code: 'CONTEXT_SOURCE_STORY_MISMATCH', got: hostSource.storyId ?? null, expected: r.storyId ?? null })
      }
    }
    // ★ M3-B3：把锚点绑回它自己的那一轮。
    // M3-B2 只检查「这些 seq 上有事件」，不检查「这些事件属于同一轮」，也不重算
    // bindCommunication 的轮内不变量。由于 communicationHash 无密钥，伪造账本可以
    // 指向**别的轮次**的正文并重算 seal，M3-B2 的交叉复验会放行。
    for (const failure of crossCheckTurnBinding(ses, r, comp, end, assistant)) {
      crossFailures.push(failure)
    }
    crossChecked = crossFailures.length === 0
  }

  const ok = failures.length === 0 && (!Array.isArray(ctx.sessionEvents) || crossChecked)
  const anchor = {
    eventId: event.id, seq: event.seq, nativeSeq: r.nativeSeq, ledgerSeq: r.ledgerSeq,
    turnSeq: comp.turnSeq ?? null, messageSeq: comp.messageSeq ?? null,
    sealVerified: !failures.some(f => f.code === 'SEAL_MISMATCH' || f.code === 'SEAL_MISSING'),
    driftVerified: !failures.some(f => f.code.startsWith('DRIFT_')),
  }
  return {
    ok, failures, crossFailures, anchor,
    level: Array.isArray(ctx.sessionEvents) ? (crossChecked ? 'host-cross-checked' : 'cross-check-failed') : 'ledger-self-consistent',
  }
}

/**
 * ★ M3-B3：把锚点绑回它自己的那一轮（宿主事件是唯一事实来源）。
 *
 * 为什么必须做（真实宿主 + 定向审查共同暴露）：
 *  M3-B2 的交叉复验只检查「账本声称的 seq 上，宿主日志确实有事件」，
 *  不检查「这些事件属于同一轮」，也不重算 bindCommunication 的轮内不变量。
 *  由于 communicationHash 是无密钥哈希，伪造账本可以把 completion 指向**别的轮次**的
 *  assistant/message 并重算 seal，M3-B2 会给出 'host-cross-checked'。
 *
 * 本函数重算 bindCommunication（communication.js:22-31）的全部轮内不变量，
 * 并额外钉住「请求派发位置」——否则伪造账本可以把 nativeSeq 指到更早的宿主事件，
 * 把保守前缀撑到切点之后（实测：N 由 5 膨胀到 8，前缀里混进了正文在切点之后的轮次）。
 */
export function crossCheckTurnBinding(ses, r, comp, end, assistant) {
  const failures = []
  const turn = Number(r.turn)
  if (!Number.isInteger(turn) || turn <= 0) {
    failures.push({ code: 'TURN_IDENTITY_MISSING', got: r.turn ?? null })
    return failures
  }
  if (end && Number(end.data?.turn) !== turn) {
    failures.push({ code: 'TURN_END_TURN_MISMATCH', got: end.data?.turn ?? null, expected: turn })
  }
  if (assistant && Number(assistant.data?.turn) !== turn) {
    failures.push({ code: 'ASSISTANT_TURN_MISMATCH', got: assistant.data?.turn ?? null, expected: turn })
  }
  const start = ses.filter(e => e.type === 'turn/start' && Number(e.data?.turn) === turn).at(-1)
  if (!start) failures.push({ code: 'TURN_START_NOT_FOUND', turn })

  // 顺序：请求边界 < 正文 < 轮次结束；请求边界必须落在本轮之内。
  if (!(r.nativeSeq < comp.messageSeq)) {
    failures.push({ code: 'REQUEST_NOT_BEFORE_BODY', nativeSeq: r.nativeSeq, messageSeq: comp.messageSeq })
  }
  if (!(comp.messageSeq < comp.turnSeq)) {
    failures.push({ code: 'BODY_NOT_BEFORE_TURN_END', messageSeq: comp.messageSeq, turnSeq: comp.turnSeq })
  }
  if (start && !(start.seq <= r.nativeSeq)) {
    failures.push({ code: 'REQUEST_BEFORE_TURN_START', nativeSeq: r.nativeSeq, turnStartSeq: start.seq })
  }

  // 请求派发位置：nativeSeq 不得早于本轮真正的派发位置（request/header、request/context）。
  // 这是「锚点时刻不晚于切点 ⇒ 前缀行必在切点前入账」这条保守口径能成立的前提：
  // 派发时刻才是「账本水位被观测」的时刻。缺派发事件 ⇒ 无法证明 ⇒ 安全拒绝。
  if (start && assistant) {
    const dispatchSeq = ses
      .filter(e => REQUEST_DISPATCH_TYPES.includes(e.type) && e.seq > start.seq && e.seq < comp.messageSeq)
      .map(e => e.seq)
      .sort((a, b) => a - b)[0]
    if (dispatchSeq === undefined) failures.push({ code: 'REQUEST_DISPATCH_NOT_FOUND', turn })
    else if (dispatchSeq > r.nativeSeq) {
      failures.push({ code: 'REQUEST_BOUNDARY_BEFORE_DISPATCH', nativeSeq: r.nativeSeq, dispatchSeq })
    }
  }

  // 交错复验：与 bindCommunication 的公式完全一致，重跑在宿主快照上。
  const interleaved = ses.some(e => e.seq > r.nativeSeq && e.seq < comp.turnSeq && (
    /compaction|checkpoint/.test(e.type) ||
    (e.seq < comp.messageSeq && ['step/start', 'request/header', 'user/message', 'assistant/message'].includes(e.type)) ||
    (e.seq > comp.messageSeq && e.type === 'assistant/message')))
  if (interleaved) failures.push({ code: 'INTERLEAVED_EVENTS' })

  return failures
}

/** 检查锚点集合是否自洽（nativeSeq 单调时 ledgerSeq 不得递减；同一 nativeSeq 不得多值）。 */
function detectAnchorConflicts(anchors) {
  const conflicts = []
  const byNative = new Map()
  for (const a of anchors) {
    if (!byNative.has(a.nativeSeq)) byNative.set(a.nativeSeq, [])
    byNative.get(a.nativeSeq).push(a.ledgerSeq)
  }
  for (const [nativeSeq, ledgers] of byNative) {
    if (new Set(ledgers).size > 1) conflicts.push({ kind: 'same-native-seq-multiple-ledger-seq', nativeSeq, ledgers })
  }
  const sorted = [...anchors].sort((a, b) => a.nativeSeq - b.nativeSeq)
  for (let i = 1; i < sorted.length; i += 1) {
    if (sorted[i].ledgerSeq < sorted[i - 1].ledgerSeq) {
      conflicts.push({ kind: 'ledger-seq-decreasing', from: sorted[i - 1], to: sorted[i] })
    }
  }
  // ★ M3-B3：账本行序必须与宿主轮次完成序一致。
  // 每个 turn 行都带着宿主 `turn/end` 的序号（evidence.turnSeq），它可以在宿主快照上
  // 复核。账本是 append-only：行序即时间序，因此 turnSeq 必须随 ledgerSeq 严格递增。
  // 这一条能识破「把某一轮的行挪到更靠后的位置以虚增账本水位」的整表改写。
  const byLedger = [...anchors].sort((a, b) => a.ledgerSeq - b.ledgerSeq)
  for (let i = 1; i < byLedger.length; i += 1) {
    const prev = byLedger[i - 1]
    const cur = byLedger[i]
    if (isNonNegativeInt(prev.turnSeq) && isNonNegativeInt(cur.turnSeq) && cur.turnSeq <= prev.turnSeq) {
      conflicts.push({ kind: 'turn-seq-not-increasing', from: { eventId: prev.eventId, ledgerSeq: prev.ledgerSeq, turnSeq: prev.turnSeq }, to: { eventId: cur.eventId, ledgerSeq: cur.ledgerSeq, turnSeq: cur.turnSeq } })
    }
  }
  return conflicts
}

/**
 * 重新检查 retract 语义。
 *  - seq <= N：由双域锚点统一担保「切点前入账」→ PROVABLE_BEFORE_CUTOFF，作为**原始行**留在前缀里。
 *  - seq > N：当前 SEKAI schema 下 retract 只带 evidence.reason，既无 Session 域凭据，
 *    也没有与宿主时间轴同源的时间戳；**不能仅凭字段存在**认定「确定发生在切点之后」，
 *    因此一律归为 UNDETERMINED_TIMING。PROVABLE_AFTER_CUTOFF 保留为未来可扩展分类，当前恒为空。
 * 关键：解析器**不调用 activeEvents()**，不把父故事当前（已撤回）状态当作历史切点状态。
 *      指向前缀内且时间无法确定的撤回会触发整体 fail-closed 拒绝。
 */
function classifyRetracts(events, N, atSeq) {
  const result = emptyRetracts()
  for (const e of events) {
    if (e.kind !== 'retract') continue
    const row = { seq: e.seq, id: e.id, supersedes: e.supersedes ?? null, recordedAt: e.recordedAt ?? null }
    if (e.seq <= N) {
      row.class = 'PROVABLE_BEFORE_CUTOFF'
      row.reason = 'seq<=N，由已校验双域锚点统一担保在切点之前入账；作为原始 append-only 行留在前缀'
      result.provableBeforeCutoff.push(row)
      continue
    }
    // 当前 SEKAI schema：retractEvent 只写 evidence.reason，既没有 Session 域凭据，
    // 也没有与宿主事件时间轴同源的时间戳（recordedAt 是入账时刻，M3-B1 §1 已否定其可比性）。
    // 因此**不能仅凭字段存在**认定某个撤回「确定发生在切点之后」；一律归为时间无法确定。
    // 若未来 schema 增加可校验的 Session 凭据，应在此处加入宿主事件交叉复验后再分类。
    row.class = 'UNDETERMINED_TIMING'
    row.reason = 'seq>N 仅证明晚于锚点时刻；锚点时刻→切点之间也可能入账，且当前 schema 的 retract 无可校验 Session 凭据，无法确定相对切点的时间'
    result.undeterminedTiming.push(row)
  }
  return result
}

/**
 * 只读解析入口。返回结构化结果，不抛错（输入非法/证据问题一律 ok=false + refusal）。
 *
 * @param {object} input
 * @param {string} input.storyDir 父故事目录（只读）
 * @param {number} input.atSeq 显式 Session 域切点（不接受默认切点推断）
 * @param {string} input.parentSessionId 父会话 id
 * @param {string} [input.storyId] 缺省由事件推断
 * @param {Array}  [input.sessionEvents] 可选的父会话事件快照，用于 host-cross-checked 交叉复验
 */
export function resolveHistoryPrefix(input = {}) {
  if (!input || typeof input !== 'object') {
    return refused(PREFIX_REFUSAL.INVALID_INPUT, '输入必须是对象', { got: input === null ? 'null' : typeof input }, { atSeq: null })
  }
  const { storyDir, atSeq, parentSessionId, sessionEvents = null } = input

  // 0) 原样保留并复用 M3-A 拒绝闸门（本模块不修改 native-fork.js）。
  try {
    assertNoCutoffMapping(input)
  } catch (error) {
    if (error instanceof NativeForkRefusal) {
      return refused(PREFIX_REFUSAL.CUTOFF_MAPPING, '检测到切点映射/可变状态继承意图；M3-A 闸门拒绝', error.detail, { atSeq })
    }
    throw error
  }

  // 1) 输入合法性
  if (typeof storyDir !== 'string' || storyDir === '') return refused(PREFIX_REFUSAL.INVALID_INPUT, '缺少 storyDir', {}, { atSeq })
  if (!isNonNegativeInt(atSeq)) return refused(PREFIX_REFUSAL.INVALID_INPUT, 'atSeq 必须是非负整数（显式切点）', { got: atSeq ?? null }, { atSeq })
  if (typeof parentSessionId !== 'string' || parentSessionId === '') return refused(PREFIX_REFUSAL.INVALID_INPUT, '缺少 parentSessionId', {}, { atSeq })

  // 2) 只读账本 + 边界完整性
  let ledger
  try { ledger = readLedger(storyDir) } catch (error) {
    return refused(PREFIX_REFUSAL.LEDGER_BOUNDARY_INCOMPLETE, `账本不可读：${String(error?.message ?? error)}`, {}, { atSeq })
  }
  const events = ledger.events
  const originMap = resolveLedgerOrigins({ storyDir, events, declaredStoryId: input.storyId, parentSessionId })
  const storyId = originMap.storyId
  if (!storyId) return refused(PREFIX_REFUSAL.LEDGER_BOUNDARY_INCOMPLETE, '账本为空或缺少 storyId，无法校验来源一致性', {}, { atSeq })
  if (!originMap.ok) {
    return refused(PREFIX_REFUSAL.LEDGER_BOUNDARY_INCOMPLETE, '账本边界不完整（继承来源无法证明或来源命名空间漂移）', { failures: originMap.failures }, { atSeq })
  }
  const origins = originMap.origins
  const integrity = inspectLedgerBoundary(ledger, storyId, origins)
  if (!integrity.ok) {
    return refused(PREFIX_REFUSAL.LEDGER_BOUNDARY_INCOMPLETE, '账本边界不完整（坏行 / seq 缺口 / 重复 id / storyId 漂移）', { failures: integrity.failures }, { atSeq })
  }

  // 3) 逐条校验锚点：任何带 communication 的 turn 校验失败都视为证据冲突，不静默跳过。
  //    M3-B3：账本内容是外部可写的数据，畸形行不得让整次解析抛异常——必须安全拒绝。
  //    FR-01：每条锚点按其来源故事/会话校验（继承行保留父代命名空间，宿主快照中的上下文帧
  //    来源同样必须是该祖代会话）。本行来源缺失时边界校验已在上面拒绝。
  const ctxFor = e => {
    const originId = nonEmptyString(e.storyId) ? e.storyId : storyId
    const originSession = origins.get(originId)
    return originSession ? { storyId: originId, parentSessionId: originSession, sessionEvents } : null
  }
  const verified = []
  const rejected = []
  for (const e of events) {
    if (!e.evidence?.communication) continue
    const ctx = ctxFor(e)
    if (!ctx) {
      rejected.push({ eventId: e.id, seq: e.seq, failures: [{ code: 'ANCHOR_ORIGIN_UNKNOWN', got: e.storyId ?? null }], crossFailures: [] })
      continue
    }
    let v
    try {
      v = verifyAnchor(e, ctx)
    } catch (error) {
      rejected.push({
        eventId: e.id, seq: e.seq,
        failures: [{ code: 'ANCHOR_VERIFICATION_THREW', message: String(error?.message ?? error) }],
        crossFailures: [],
      })
      continue
    }
    if (v.ok && v.anchor) verified.push({ ...v.anchor, level: v.level })
    else rejected.push({ eventId: e.id, seq: e.seq, failures: v.failures, crossFailures: v.crossFailures })
  }
  if (rejected.length > 0) {
    const drift = rejected.some(r => r.failures.some(f => f.code.startsWith('DRIFT_') || f.code === 'SESSION_ID_MISMATCH' || f.code === 'STORY_ID_MISMATCH'))
    return refused(
      drift ? PREFIX_REFUSAL.SOURCE_DRIFT : PREFIX_REFUSAL.ANCHOR_PROVENANCE,
      '账本中存在未能通过 seal/身份/水位/来源一致性校验的 communication 见证',
      { rejectedAnchors: rejected }, { atSeq },
    )
  }

  // 4) 锚点集合自洽性
  const conflicts = detectAnchorConflicts(verified)
  if (conflicts.length > 0) {
    return refused(PREFIX_REFUSAL.EVIDENCE_CONFLICT, '锚点之间证据冲突（ledgerSeq 递减或同一 nativeSeq 多值）', { conflicts }, { atSeq })
  }

  // 5) 保守口径：只取 nativeSeq <= atSeq 的已校验锚点
  const eligible = verified.filter(a => a.nativeSeq <= atSeq)
  if (eligible.length === 0) {
    return refused(PREFIX_REFUSAL.NO_TRUSTED_ANCHOR, '没有任何 nativeSeq<=atSeq 的可信双域锚点；拒绝猜测前缀', {
      verifiedAnchors: verified.map(a => ({ nativeSeq: a.nativeSeq, ledgerSeq: a.ledgerSeq })), atSeq,
    }, { atSeq })
  }
  const N = Math.max(...eligible.map(a => a.ledgerSeq))
  if (N > integrity.lastSeq) {
    return refused(PREFIX_REFUSAL.LEDGER_BOUNDARY_INCOMPLETE, '锚点 ledgerSeq 超出账本实际行数，边界不完整', { N, lastSeq: integrity.lastSeq }, { atSeq })
  }

  // 6) 分类：可查询前缀（原始行）/ 排除项 / 无法证明项
  const prefixRows = events.filter(e => e.seq <= N)
  const prefixIds = new Set(prefixRows.map(e => e.id))
  const excluded = []
  const unprovable = []
  for (const e of events) {
    if (e.seq <= N) continue
    const a = verified.find(v => v.eventId === e.id)
    if (a && (a.nativeSeq > atSeq || (isNonNegativeInt(a.turnSeq) && a.turnSeq > atSeq))) {
      excluded.push({ seq: e.seq, id: e.id, kind: e.kind, reason: 'EXPLICITLY_AFTER_CUTOFF', note: '宿主见证锚点显示该轮请求/正文晚于切点' })
    } else if (e.kind === 'turn' && !e.evidence?.communication) {
      unprovable.push({ seq: e.seq, id: e.id, kind: e.kind, reason: 'NO_HOST_WITNESS', note: 'turn 事件无 communication 见证（可能 HTTP 手工入账），且位于 N 之后' })
    } else {
      unprovable.push({ seq: e.seq, id: e.id, kind: e.kind, reason: 'UNDETERMINED_VS_CUTOFF', note: 'seq>N 只证明晚于锚点时刻，无法证明相对切点的时间' })
    }
  }

  // 前缀内、缺少宿主见证的 turn 也要如实标注（可查询 ≠ 已认证正文）。
  const prefixWithoutWitness = prefixRows.filter(e => e.kind === 'turn' && !e.evidence?.communication)
    .map(e => ({ seq: e.seq, id: e.id, reason: 'NO_HOST_WITNESS_BUT_WITHIN_PREFIX', note: '由锚点担保在切点前入账，但不是宿主见证的正文' }))

  // 7) retract 语义
  const retracts = classifyRetracts(events, N, atSeq)
  const ambiguousHittingPrefix = retracts.undeterminedTiming.filter(r => r.supersedes && prefixIds.has(r.supersedes))
  if (ambiguousHittingPrefix.length > 0) {
    return refused(PREFIX_REFUSAL.RETRACT_AMBIGUOUS,
      '存在时间无法确定的撤回且指向前缀内事件：不能判断该事实在切点时是否仍有效，拒绝把当前状态当作历史状态',
      { ambiguousRetracts: ambiguousHittingPrefix, retracts: retracts.undeterminedTiming, N, atSeq }, { atSeq })
  }

  // 8) 边界特征：开放切点 / 轮后独立事件
  const openCut = verified
    .filter(a => a.nativeSeq <= atSeq && isNonNegativeInt(a.turnSeq) && a.turnSeq > atSeq)
    .map(a => ({ eventId: a.eventId, nativeSeq: a.nativeSeq, turnSeq: a.turnSeq, note: '请求已发出但正文未完成；保守前缀不纳入该 turn 的账本事件' }))
  const afterTurnIndependentEvents = Array.isArray(sessionEvents)
    ? sessionEvents.filter(e => INDEPENDENT_SESSION_EVENTS.includes(e.type) && e.seq <= atSeq)
      .map(e => ({ seq: e.seq, type: e.type }))
    : []

  const level = Array.isArray(sessionEvents)
    ? (verified.every(a => a.level === 'host-cross-checked') ? 'host-cross-checked' : 'ledger-self-consistent')
    : 'ledger-self-consistent'

  return {
    schema: HISTORY_PREFIX_SCHEMA,
    ok: true,
    refusal: null,
    atSeq,
    N,
    verification: {
      level,
      hostWitness: level === 'host-cross-checked' ? 'cross-checked-with-session-events' : 'not-independently-verified',
      anchorsVerified: verified.length,
      checks: [
        'bound+reason', 'seal-recomputed', 'session-identity', 'ledger-watermark',
        'completion-vs-evidence', 'quote-structure', 'scene-hash', 'recording-drift',
        // 仅在提供宿主事件快照时实际执行（'ledger-self-consistent' 级别不含这些）：
        'host-turn-binding', 'host-request-dispatch-bound', 'host-excerpt-reconstructed',
        'host-context-message-text',
      ],
      trustNote: 'communicationHash 是无密钥哈希：重算 seal 证明账本内自洽，不独立认证写入者；宿主来源由 SEKAI 写入路径保证。★ M3-B3：级别不等于授权，授权闸门见 host-history-prefix.js。',
    },
    anchors: verified,
    prefix: {
      events: prefixRows,
      seqs: prefixRows.map(e => e.seq),
      retractsWithinPrefix: retracts.provableBeforeCutoff,
      currentStateApplied: false,
      note: 'seq<=N 的原始 append-only 行；未调用 activeEvents()、未应用父故事当前撤回状态；仅可安全查询，不代表可完整恢复的故事状态。',
    },
    excluded,
    unprovable: [...unprovable, ...prefixWithoutWitness],
    retracts: {
      ...retracts,
      undeterminedHittingPrefix: ambiguousHittingPrefix,
      note: '当前 schema 下 retract 只带 evidence.reason，无 Session 域凭据，故 seq>N 的撤回一律无法证明「确定在切点之后」。',
    },
    boundary: {
      conservative: true,
      rule: CONSERVATIVE_RULE,
      monotonic: null,
      openCut,
      afterTurnIndependentEvents,
      note: '只接受显式 atSeq；不推断 M2 的 latestCompletedPrefixBoundary 默认切点（C-09）。',
    },
    completeness: {
      rows: integrity.rows, corrupt: integrity.corrupt, seqContiguous: integrity.seqContiguous,
      duplicateIds: integrity.duplicateIds, anchorsVerified: verified.length, anchorsRejected: rejected.length,
    },
    m3aGate: 'assertNoCutoffMapping (unchanged, invoked at entry)',
  }
}

/** 边界扫描：用于验证 N 随 atSeq 单调不减、永不外推。 */
export function scanHistoryPrefixBoundaries(base, atSeqList) {
  return atSeqList.map(a => {
    const r = resolveHistoryPrefix({ ...base, atSeq: a })
    return {
      atSeq: a, ok: r.ok, N: r.N ?? null,
      prefixRows: r.prefix.events.length,
      refusal: r.refusal?.code ?? null,
    }
  })
}
