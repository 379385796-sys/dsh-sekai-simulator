/**
 * SEKAI · M3-B3：宿主交叉验证闸门（历史前缀的**唯一授权入口**）。
 *
 * M3-B2 交付的是「只读历史前缀解析器」：它接受调用方提交的 `sessionEvents`，
 * 能证明「账本内自洽 + 事件快照互相印证」。但 `communicationHash` 是无密钥哈希，
 * 不是签名/MAC —— 蓄意自洽的伪造账本可以重算 seal 通过账本内全部校验
 * （M3-B2 §1.1 / 技术附录 §4 已实证）。因此：
 *
 *  **解析 ≠ 授权。**
 *  - `resolveHistoryPrefix`（M3-B2）是一个纯校验函数：谁调用、事件从哪来，它不判断。
 *  - 本模块才是闸门：事件**只**从宿主内部读取路径取得；缺可信宿主证据时
 *    一律拒绝，且**不产出任何可继承的前缀**。
 *
 * 本模块**不执行继承、不写子账本、不复制任何可变状态**。它只回答一个问题：
 * 「这个切点的前缀，是否已经被真实宿主事件交叉验证过？」
 *
 * 安全约束（M3-B3，M3-B4-A 收紧宿主根）：
 *  - 授权入口绑定 SEKAI 服务构造器持有的上下文；调用方 ctx 一律拒绝。
 *  - 不信任调用方直接提交的 `sessionEvents` → 显式拒绝（E_UNTRUSTED_SESSION_EVENTS）。
 *  - 不信任调用方提交的 `hostEvidence` → 显式拒绝（E_UNTRUSTED_HOST_EVIDENCE）。
 *  - 缺少可信宿主证据时不得授权历史继承 → E_HOST_EVIDENCE_REQUIRED。
 *  - 保留 M3-A 拒绝闸门（由解析器入口原样调用 assertNoCutoffMapping）。
 */
import { resolveHistoryPrefix } from './history-prefix.js'
import { historyHostContextOf } from './index.js'
import {
  HOST_EVIDENCE_BRAND,
  HOST_EVIDENCE_REFUSAL,
  HOST_EVIDENCE_SCHEMA,
  HOST_EVIDENCE_SOURCE,
  HostEvidenceError,
  isHostEvidenceVerified,
  readHostSessionEvidence,
} from './host-session-evidence.js'

export const HOST_PREFIX_SCHEMA = 'sekai-host-history-prefix/1'

/**
 * 已授权结果的能力登记表。
 * ★ M3-B3（定向审查发现）：用公开字符串常量当「授权凭据」是**可伪造**的——
 *   调用方可以自己拼一个 { ok:true, verification:{level:'host-cross-checked'},
 *   hostEvidence:{brand:'sekai.host-session-evidence', ...}, authorization:{granted:true} }
 *   就骗过闸门。改成模块私有 WeakSet：只有本模块亲手产出的结果对象在表内。
 */
const AUTHORIZED_RESULTS = new WeakSet()

/**
 * 结果 → 原始宿主证据对象 的私有映射。
 * 结果里公开的 `hostEvidence` 摘要只是**展示**用的；真正的凭据是原始证据对象上的
 * 模块私有 Symbol（外部无法读取、无法复制、无法伪造）。
 */
const RESULT_EVIDENCE = new WeakMap()

export const HOST_PREFIX_REFUSAL = Object.freeze({
  INVALID_INPUT: 'E_INVALID_INPUT',
  UNTRUSTED_CONTEXT: 'E_UNTRUSTED_HOST_CONTEXT',
  UNTRUSTED_SESSION_EVENTS: 'E_UNTRUSTED_SESSION_EVENTS',
  UNTRUSTED_HOST_EVIDENCE: 'E_UNTRUSTED_HOST_EVIDENCE',
  HOST_EVIDENCE_REQUIRED: 'E_HOST_EVIDENCE_REQUIRED',
  HOST_SESSION_UNAVAILABLE: 'E_HOST_SESSION_UNAVAILABLE',
  HOST_SESSION_IDENTITY_MISMATCH: 'E_HOST_SESSION_IDENTITY_MISMATCH',
  PARSER_THREW: 'E_PARSER_THREW',
})

const emptyPrefix = () => ({ events: [], seqs: [], retractsWithinPrefix: [], currentStateApplied: false, note: '' })

function hostRefused(code, reason, detail = {}, atSeq = null) {
  return {
    schema: HOST_PREFIX_SCHEMA,
    ok: false,
    refusal: { code, reason, detail },
    atSeq,
    N: null,
    verification: {
      level: 'none',
      hostWitness: 'unverified',
      trustNote: '解析被拒绝，未产生可查询前缀，也未授权任何历史继承。',
    },
    anchors: [],
    prefix: emptyPrefix(),
    excluded: [],
    unprovable: [],
    authorization: { granted: false, gate: 'host-cross-checked', code, reason },
    hostEvidence: null,
    m3aGate: 'assertNoCutoffMapping (unchanged, invoked inside resolveHistoryPrefix)',
  }
}

/**
 * 宿主可信读取 + 交叉验证。生产调用经 SEKAI 服务构造器闭包进入。
 * 单独调用本函数不能提供私有凭据；不宣称隔离同进程恶意代码。
 *
 * @param {object} input
 * @param {object} hostKey SEKAI 服务构造器闭包持有的私有凭据
 * @param {string} input.storyDir 父故事目录（只读）
 * @param {number} input.atSeq 显式 Session 域切点
 * @param {string} input.parentSessionId 父会话 id（同时是宿主读取目标）
 * @param {string} [input.storyId]
 */
export function resolveHistoryPrefixFromHost(input = {}, hostKey) {
  if (!input || typeof input !== 'object') {
    return hostRefused(HOST_PREFIX_REFUSAL.INVALID_INPUT, '输入必须是对象', { got: input === null ? 'null' : typeof input })
  }
  const { storyDir, atSeq, parentSessionId, storyId } = input

  // 1) 调用方提交的会话事件 / 宿主证据一律拒绝：事件只能来自宿主内部读取路径。
  if (input.sessionEvents !== undefined && input.sessionEvents !== null) {
    return hostRefused(
      HOST_PREFIX_REFUSAL.UNTRUSTED_SESSION_EVENTS,
      '调用方提交的 sessionEvents 不可信；历史前缀只能由宿主内部读取路径提供事件',
      { provided: Array.isArray(input.sessionEvents) ? `array(${input.sessionEvents.length})` : typeof input.sessionEvents },
      atSeq ?? null,
    )
  }
  if (input.hostEvidence !== undefined && input.hostEvidence !== null) {
    return hostRefused(
      HOST_PREFIX_REFUSAL.UNTRUSTED_HOST_EVIDENCE,
      '调用方提交的 hostEvidence 不可信；宿主证据必须由本模块现场读取',
      { provided: typeof input.hostEvidence },
      atSeq ?? null,
    )
  }

  const ctx = historyHostContextOf(hostKey)
  if (Object.hasOwn(input, 'ctx') || !ctx) {
    return hostRefused(HOST_PREFIX_REFUSAL.UNTRUSTED_CONTEXT, '历史授权只接受 SEKAI 服务构造时持有的宿主上下文', {}, atSeq ?? null)
  }

  // 2) 宿主内部读取。读取失败即拒绝，不降级为「仅凭账本」。
  let evidence
  try {
    evidence = readHostSessionEvidence(ctx, parentSessionId)
  } catch (error) {
    const code = error instanceof HostEvidenceError && error.code === HOST_EVIDENCE_REFUSAL.SESSION_IDENTITY_MISMATCH
      ? HOST_PREFIX_REFUSAL.HOST_SESSION_IDENTITY_MISMATCH
      : HOST_PREFIX_REFUSAL.HOST_SESSION_UNAVAILABLE
    return hostRefused(
      code,
      `无法从宿主内部读取会话事件：${String(error?.message ?? error)}`,
      { hostErrorCode: error?.code ?? null, hostErrorDetail: error?.detail ?? null },
      atSeq ?? null,
    )
  }

  // 3) 用宿主读到的事件做交叉验证。解析器仍是 M3-B2 的原实现，未改动。
  //    注意：这里把调用方输入整体透传给解析器（除事件与宿主证据外），
  //    这样 M3-A 的 assertNoCutoffMapping 闸门仍然能看到「切点映射 / 可变状态继承」
  //    意图字段并原样拒绝——闸门只有一个落点，不会因为换了入口就失效。
  //    M3-B3：解析器遇到畸形账本行可能抛异常；闸门必须把它变成安全拒绝，不能崩。
  let parsed
  try {
    parsed = resolveHistoryPrefix({
      ...input,
      storyDir,
      atSeq,
      parentSessionId,
      storyId,
      sessionEvents: evidence.events,
    })
  } catch (error) {
    return {
      ...hostRefused(
        HOST_PREFIX_REFUSAL.PARSER_THREW,
        `历史前缀解析器抛出异常，已安全拒绝：${String(error?.message ?? error)}`,
        { parserError: String(error?.message ?? error) },
        atSeq ?? null,
      ),
      hostEvidence: {
        schema: HOST_EVIDENCE_SCHEMA,
        brand: HOST_EVIDENCE_BRAND,
        source: HOST_EVIDENCE_SOURCE,
        sessionId: evidence.sessionId,
        eventCount: evidence.eventCount,
        fingerprint: evidence.fingerprint,
        readAt: evidence.readAt,
        registryCrossChecked: evidence.registryCrossChecked === true,
      },
    }
  }

  const hostEvidence = {
    schema: HOST_EVIDENCE_SCHEMA,
    brand: HOST_EVIDENCE_BRAND,
    source: HOST_EVIDENCE_SOURCE,
    sessionId: evidence.sessionId,
    eventCount: evidence.eventCount,
    fingerprint: evidence.fingerprint,
    readAt: evidence.readAt,
    registryCrossChecked: evidence.registryCrossChecked === true,
  }

  if (!parsed.ok) {
    return {
      ...parsed,
      schema: HOST_PREFIX_SCHEMA,
      refusal: { ...parsed.refusal, hostEvidence },
      authorization: { granted: false, gate: 'host-cross-checked', code: parsed.refusal?.code ?? null, reason: '解析器拒绝，未授权继承' },
      hostEvidence,
    }
  }

  // 4) 可信级别必须真的是 host-cross-checked，否则不得授权历史继承。
  if (parsed.verification?.level !== 'host-cross-checked') {
    return {
      ...hostRefused(
        HOST_PREFIX_REFUSAL.HOST_EVIDENCE_REQUIRED,
        `可信级别为 ${parsed.verification?.level ?? 'unknown'}，未达到 host-cross-checked；缺少可信宿主证据时不得授权历史继承`,
        { level: parsed.verification?.level ?? null, hostWitness: parsed.verification?.hostWitness ?? null },
        atSeq ?? null,
      ),
      prefix: emptyPrefix(),
      N: null,
      anchors: [],
      excluded: [],
      unprovable: [],
      hostEvidence,
    }
  }

  const authorized = {
    ...parsed,
    schema: HOST_PREFIX_SCHEMA,
    verification: {
      ...parsed.verification,
      hostWitness: 'cross-checked-with-host-internal-session-snapshot',
      hostEvidence,
    },
    authorization: {
      granted: true,
      gate: 'host-cross-checked',
      code: null,
      reason: '事件快照来自宿主内部读取路径，且全部锚点通过交叉复验',
      note: '授权仅覆盖「该切点的前缀已被宿主事件交叉验证」这一事实；本模块不执行继承、不写子账本。',
    },
    hostEvidence,
    m3aGate: 'assertNoCutoffMapping (unchanged, invoked inside resolveHistoryPrefix)',
  }
  // 能力登记：只有本模块亲手产出的结果对象才在表内；外部无法伪造或补登。
  AUTHORIZED_RESULTS.add(authorized)
  RESULT_EVIDENCE.set(authorized, evidence)
  return authorized
}

/**
 * 历史继承授权闸门（独立可测）。
 *
 * ★ M3-B3：判据是**模块私有 WeakSet 的能力登记**，不是公开字符串常量。
 *   公开常量（brand / source / granted）可以被任何调用方原样拼出来冒充；
 *   WeakSet 里的对象引用不能。外部拼出来的结果对象一律不予授权。
 *
 * 注意：WeakSet 按**对象身份**判定。跨进程拿到的是宿主自己的响应（宿主已授权），
 * 消费方应信任宿主响应里的 authorization.granted；本函数用于**进程内**复核。
 */
export function authorizeHistoryInheritance(result) {
  const level = result?.verification?.level ?? null
  const summary = result?.hostEvidence ?? null
  if (!result || typeof result !== 'object') {
    return { authorized: false, code: HOST_PREFIX_REFUSAL.INVALID_INPUT, reason: '结果不是对象', level }
  }
  if (!AUTHORIZED_RESULTS.has(result)) {
    return {
      authorized: false,
      code: HOST_PREFIX_REFUSAL.HOST_EVIDENCE_REQUIRED,
      reason: '结果未经宿主闸门授权（能力登记不可伪造）',
      level,
    }
  }
  // 原始证据对象带模块私有 Symbol；公开摘要不算凭据。
  const evidence = RESULT_EVIDENCE.get(result) ?? null
  if (!isHostEvidenceVerified(evidence) || summary?.brand !== HOST_EVIDENCE_BRAND || summary?.source !== HOST_EVIDENCE_SOURCE) {
    return { authorized: false, code: HOST_PREFIX_REFUSAL.HOST_EVIDENCE_REQUIRED, reason: '缺少宿主内部读取的品牌证据', level }
  }
  if (!result.ok) {
    return { authorized: false, code: result?.refusal?.code ?? 'E_UNKNOWN', reason: '前缀解析未通过，无可授权结果', level }
  }
  if (level !== 'host-cross-checked') {
    return { authorized: false, code: HOST_PREFIX_REFUSAL.HOST_EVIDENCE_REQUIRED, reason: `可信级别 ${level} 未达到 host-cross-checked`, level }
  }
  if (result?.authorization?.granted !== true) {
    return { authorized: false, code: HOST_PREFIX_REFUSAL.HOST_EVIDENCE_REQUIRED, reason: '结果未携带宿主闸门授权标记', level }
  }
  return {
    authorized: true,
    code: null,
    reason: '宿主交叉验证通过',
    level,
    sessionId: summary.sessionId,
    fingerprint: summary.fingerprint,
    atSeq: result.atSeq ?? null,
    N: result.N ?? null,
  }
}
