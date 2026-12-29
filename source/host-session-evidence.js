/**
 * SEKAI · M3-B3：可信宿主 Session 事件读取路径。
 *
 * 为什么需要这个模块（M3-B2 §8 的直接续项）：
 *  M3-B2 的 `resolveHistoryPrefix` 接受调用方提交的 `sessionEvents`；它能证明
 *  「账本内自洽 + 事件快照互相印证」，但**无法证明这份快照真的来自宿主**。
 *  `communicationHash` 是无密钥哈希，不是签名/MAC：蓄意自洽伪造只要重算 seal
 *  就能通过账本内全部校验（M3-B2 §1.1 已实证）。
 *
 * 本模块提供**唯一**的宿主内部读取路径：
 *  - 事件来自 DSH 进程内的 Session 对象（`ctx.agents.get(id).session.snapshotEvents()`），
 *    生产授权使用 SEKAI 服务自身上下文，调用方输入不能替换它；
 *  - 读取时校验 Session 身份（agent.session.id / session.header.id），防止读错会话；
 *  - 读取结果带品牌（brand）与指纹（fingerprint），供下游闸门核对「这份证据
 *    确实经过该读取路径」。本低层读取函数不独立授予历史授权。
 *
 * 本模块**只读**：不写文件、不改会话、不触碰人物认知/长期记忆/调度/Provider/UI。
 */
import { communicationHash } from './communication.js'

export const HOST_EVIDENCE_SCHEMA = 'sekai-host-session-evidence/1'

/** 证据来源标识：DSH 内部 Session API。 */
export const HOST_EVIDENCE_SOURCE = 'dsh-session.snapshotEvents'

/** 品牌常量：闸门只认这个值，用于把「宿主读到的证据」与「调用方提交的事件」区分开。 */
export const HOST_EVIDENCE_BRAND = 'sekai.host-session-evidence'

export const HOST_EVIDENCE_REFUSAL = Object.freeze({
  CONTEXT_UNAVAILABLE: 'E_HOST_CONTEXT_UNAVAILABLE',
  SESSION_NOT_LOADED: 'E_HOST_SESSION_NOT_LOADED',
  SESSION_API_MISSING: 'E_HOST_SESSION_API_MISSING',
  SESSION_IDENTITY_MISMATCH: 'E_HOST_SESSION_IDENTITY_MISMATCH',
  SNAPSHOT_INVALID: 'E_HOST_SNAPSHOT_INVALID',
  REGISTRY_DISAGREEMENT: 'E_HOST_REGISTRY_DISAGREEMENT',
})

/**
 * 模块私有能力标记：外部代码无法伪造（Symbol 不导出）。
 * 授权判定只认「本模块亲手造的证据」，不认任何公开字符串常量。
 */
const EVIDENCE_CAPABILITY = Symbol('sekai.host-session-evidence.capability')

/** 校验一份证据是否确由本模块的宿主内部读取路径产出。 */
export function isHostEvidenceVerified(evidence) {
  return Boolean(evidence && typeof evidence === 'object' && evidence[EVIDENCE_CAPABILITY] === true)
}

export class HostEvidenceError extends Error {
  constructor(code, reason, detail = {}) {
    super(reason)
    this.name = 'HostEvidenceError'
    this.code = code
    this.detail = detail
  }
}

const messageOf = e => e?.data?.message ?? e?.data

/**
 * 事件快照指纹：只取「序号 / 类型 / 消息 id」这类不可伪造的结构性字段。
 * 指纹用于证明「下游使用的正是这一份读到的快照」，不用于证明内容真实性
 * （内容真实性由解析器逐项重算校验）。
 */
export function snapshotFingerprint(events) {
  if (!Array.isArray(events)) return null
  return communicationHash(events.map(event => ({
    seq: event?.seq ?? null,
    type: event?.type ?? null,
    messageId: messageOf(event)?.id ?? null,
  })))
}

/**
 * 从宿主内部读取指定会话的完整事件快照。
 *
 * @param {object} ctx DSH cordis 上下文（宿主进程内）
 * @param {string} sessionId 目标会话 id（= DSH agent id）
 * @returns {{schema:string, brand:string, source:string, sessionId:string, events:Array, eventCount:number, fingerprint:string, readAt:string}}
 */
export function readHostSessionEvidence(ctx, sessionId) {
  if (!ctx || typeof ctx !== 'object') {
    throw new HostEvidenceError(HOST_EVIDENCE_REFUSAL.CONTEXT_UNAVAILABLE, '宿主上下文不可用')
  }
  const id = String(sessionId ?? '')
  if (id === '') {
    throw new HostEvidenceError(HOST_EVIDENCE_REFUSAL.SESSION_NOT_LOADED, '缺少 sessionId')
  }
  // SEKAI's own context uses the existing service lookup API. Cordis forbids
  // property injection for agents on this plugin; no lifecycle dependency is added.
  const agents = (typeof ctx.get === 'function' ? ctx.get('agents') : null) ?? ctx.agents
  if (!agents || typeof agents.get !== 'function') {
    throw new HostEvidenceError(HOST_EVIDENCE_REFUSAL.CONTEXT_UNAVAILABLE, '宿主未提供 agents 注册表')
  }
  const agent = agents.get(id)
  if (!agent || !agent.session) {
    throw new HostEvidenceError(HOST_EVIDENCE_REFUSAL.SESSION_NOT_LOADED, '会话未加载到宿主进程', { sessionId: id })
  }
  const session = agent.session
  if (typeof session.snapshotEvents !== 'function') {
    throw new HostEvidenceError(HOST_EVIDENCE_REFUSAL.SESSION_API_MISSING, '宿主 Session 未提供 snapshotEvents()', { sessionId: id })
  }
  // 身份核对：读到的必须是请求的那个会话。
  const sessionIdInHost = String(session.id ?? '')
  if (sessionIdInHost !== id) {
    throw new HostEvidenceError(
      HOST_EVIDENCE_REFUSAL.SESSION_IDENTITY_MISMATCH,
      '宿主返回的会话身份与请求不一致',
      { requested: id, got: sessionIdInHost },
    )
  }
  const headerId = session.header?.id
  if (typeof headerId === 'string' && headerId !== '' && headerId !== id) {
    throw new HostEvidenceError(
      HOST_EVIDENCE_REFUSAL.SESSION_IDENTITY_MISMATCH,
      '宿主会话 header 身份与请求不一致',
      { requested: id, headerId },
    )
  }
  const events = session.snapshotEvents()
  if (!Array.isArray(events)) {
    throw new HostEvidenceError(HOST_EVIDENCE_REFUSAL.SNAPSHOT_INVALID, '宿主事件快照不是数组', { sessionId: id })
  }
  // 双注册表交叉核对：宿主自己维护的会话注册表（ctx.get('sessions')）必须与
  // agent 注册表解析出的会话是**同一个对象**。只查一个注册表的话，调用方可以
  // 自己拼一个「像会话的东西」塞进来。第二注册表缺失时也必须安全拒绝。
  let registryCrossChecked = false
  const sessionsService = typeof ctx.get === 'function' ? ctx.get('sessions') : null
  if (sessionsService && typeof sessionsService.get === 'function') {
    const viaSessions = sessionsService.get(id)
    if (viaSessions) {
      registryCrossChecked = true
      if (String(viaSessions.id ?? '') !== id) {
        throw new HostEvidenceError(
          HOST_EVIDENCE_REFUSAL.SESSION_IDENTITY_MISMATCH,
          '宿主会话注册表返回的身份与请求不一致',
          { requested: id, got: String(viaSessions.id ?? '') },
        )
      }
      if (viaSessions !== session) {
        throw new HostEvidenceError(
          HOST_EVIDENCE_REFUSAL.REGISTRY_DISAGREEMENT,
          '宿主两个会话注册表解析出不同的会话对象',
          { requested: id },
        )
      }
    }
  }
  if (!registryCrossChecked) {
    throw new HostEvidenceError(HOST_EVIDENCE_REFUSAL.REGISTRY_DISAGREEMENT, '宿主第二会话注册表不可用或未登记该会话', { requested: id })
  }
  return Object.freeze({
    schema: HOST_EVIDENCE_SCHEMA,
    brand: HOST_EVIDENCE_BRAND,
    source: HOST_EVIDENCE_SOURCE,
    sessionId: id,
    events,
    eventCount: events.length,
    fingerprint: snapshotFingerprint(events),
    readAt: new Date().toISOString(),
    registryCrossChecked,
    [EVIDENCE_CAPABILITY]: true,
  })
}
