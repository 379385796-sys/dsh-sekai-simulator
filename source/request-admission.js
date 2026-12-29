/**
 * SEKAI · M5-A：最小请求边界准入。
 *
 * 只回答一个问题：**这一次将要发给模型的请求，是否仍然只带着本会话、本故事、
 * 本步骤那一份可核验的 SEKAI 上下文帧？**
 *
 * 边界（严格遵守）：
 *  - 只在 `llm/stream` 瀑布最前调用；拒绝时直接返回终止 chunk，**不调用 next()**，
 *    因此真实 Provider 调用不会发生，也不会产生正文或故事账本行。
 *  - 作用于启用 context lifecycle 的普通请求；未绑定会话仅在没有 SEKAI 帧时跳过。
 *  - 不修改消息、不清理日志、不写任何文件；只读判定。
 *
 * 诚实声明（不得夸大）：
 *  `source.kind` 是**声明**，不是不可伪造的插件身份。本模块能证明的是：
 *   - 帧的内部一致性（textHash / revision / version / branchId）；
 *   - 帧声明的 sessionId / storyId 与当前绑定一致；
 *   - 同一请求里只有一份这样的帧；
 *   - 与同一步 `reconcileContext` 的 desiredRevision 对齐；
 *   - 投影标记为 unresolved 的帧不会被放行。
 *  它**不能**证明帧一定由宿主或本插件写出：同进程插件若能读到故事资料并重算哈希，
 *  仍可伪造一份“看起来完全合法”的帧。这一点在 verdict.limits 中如实列出，
 *  不通过扩大信任范围来掩盖。
 */
import { CONTEXT_SOURCE, CONTEXT_VERSION, RETIRED_SOURCE, isOwnedContext } from './context-lifecycle.js'

export const REQUEST_ADMISSION_SCHEMA = 'sekai-request-admission/1'

export const ADMISSION_REFUSAL = Object.freeze({
  INVALID_REQUEST: 'E_ADMISSION_INVALID_REQUEST',
  SESSION_UNKNOWN: 'E_ADMISSION_SESSION_UNKNOWN',
  UNBOUND_SESSION_FRAME: 'E_ADMISSION_UNBOUND_SESSION_FRAME',
  DIAGNOSTICS_UNAVAILABLE: 'E_ADMISSION_DIAGNOSTICS_UNAVAILABLE',
  UNKNOWN_SEKAI_NAMESPACE: 'E_ADMISSION_UNKNOWN_SEKAI_NAMESPACE',
  RETIRED_FRAME_VISIBLE: 'E_ADMISSION_RETIRED_FRAME_VISIBLE',
  MULTIPLE_ACTIVE_FRAMES: 'E_ADMISSION_MULTIPLE_ACTIVE_FRAMES',
  FOREIGN_SESSION_FRAME: 'E_ADMISSION_FRAME_FOREIGN_SESSION',
  WRONG_STORY_FRAME: 'E_ADMISSION_FRAME_WRONG_STORY',
  UNVERIFIABLE_OWN_FRAME: 'E_ADMISSION_OWN_FRAME_UNVERIFIABLE',
  UNRESOLVED_OWN_FRAME: 'E_ADMISSION_UNRESOLVED_OWN_FRAME',
  OWN_FRAME_MISSING: 'E_ADMISSION_OWN_FRAME_MISSING',
  STALE_OWN_FRAME: 'E_ADMISSION_OWN_FRAME_STALE',
  DIAGNOSTICS_STORY_MISMATCH: 'E_ADMISSION_DIAGNOSTICS_STORY_MISMATCH',
  RESTORE_REFUSED: 'E_ADMISSION_RESTORE_REFUSED',
  DEACTIVATION_PENDING: 'E_ADMISSION_DEACTIVATION_PENDING',
  INTERNAL: 'E_ADMISSION_INTERNAL',
})

/** 宿主/工具/压缩等正常消息来源；仅用于统计，不作为拒绝依据。 */
const HOST_SOURCE_KINDS = new Set([
  'user', 'runtime-context', 'system-prompt', 'model', 'tool', 'model-selection', 'tool-registry', 'compact-checkpoint',
])

/** 本模块能证明与不能证明的边界，随每个 verdict 一起返回。 */
export const ADMISSION_LIMITS = Object.freeze([
  'source.kind 是声明，不是经验证的插件身份',
  'runtime-context 的产出者无法在进程内认证',
  '没有 SEKAI 命名空间的任意 user/plugin 消息只能报告，不能判定为非授权',
  '同进程插件复制一份合法帧的 session/story/revision/text 后仍可能通过',
])

const isNonEmptyString = value => typeof value === 'string' && value !== ''
const kindOf = message => (message && typeof message.source === 'object' ? message.source.kind : undefined)
const sourceOf = message => (message && typeof message.source === 'object' ? message.source : null)

function refused(code, reason, detail = {}, base = {}) {
  return {
    schema: REQUEST_ADMISSION_SCHEMA,
    ok: false,
    decision: 'deny',
    reason: code,
    sessionId: base.sessionId ?? null,
    storyId: base.storyId ?? null,
    counts: base.counts ?? null,
    frames: base.frames ?? { own: [], retired: [], unknownNamespace: [] },
    unresolved: base.unresolved ?? [],
    unverifiedForeign: base.unverifiedForeign ?? [],
    diagnostics: base.diagnostics ?? 'unavailable',
    warnings: base.warnings ?? [],
    refusal: { code, reason, detail },
    limits: ADMISSION_LIMITS,
  }
}

function allowed(base) {
  return {
    schema: REQUEST_ADMISSION_SCHEMA,
    ok: true,
    decision: base.decision ?? 'allow',
    reason: base.reason ?? 'admitted',
    sessionId: base.sessionId ?? null,
    storyId: base.storyId ?? null,
    counts: base.counts ?? null,
    frames: base.frames ?? { own: [], retired: [], unknownNamespace: [] },
    unresolved: base.unresolved ?? [],
    unverifiedForeign: base.unverifiedForeign ?? [],
    diagnostics: base.diagnostics ?? 'available',
    warnings: base.warnings ?? [],
    refusal: null,
    limits: ADMISSION_LIMITS,
  }
}

const frameBrief = message => {
  const source = sourceOf(message) ?? {}
  return {
    id: typeof message?.id === 'string' ? message.id : null,
    revision: typeof source.revision === 'string' ? source.revision : null,
    sessionId: typeof source.sessionId === 'string' ? source.sessionId : null,
    storyId: typeof source.storyId === 'string' ? source.storyId : null,
    branchId: typeof source.branchId === 'string' ? source.branchId : null,
    version: source.version ?? null,
    owned: isOwnedContext(message),
  }
}

/**
 * 辅助调用是否携带 SEKAI 上下文帧。只认声明来源，不做身份认证；它的用途
 * 是在 pending 会话上避免“purpose 字段一填就放行携带残留帧的 compaction”。
 */
function carriesSekaiContext(messages) {
  if (!Array.isArray(messages)) return false
  return messages.some(message => {
    const kind = kindOf(message)
    return kind === CONTEXT_SOURCE || kind === RETIRED_SOURCE
  })
}

/**
 * 只读准入判定。**不抛异常**：任何内部异常都在服务层转成保守拒绝。
 *
 * @param {object} options `llm/stream` 收到的请求；读取 sessionId / messages / purpose。
 * @param {object} deps
 * @param {boolean} deps.enabled 已绑定且 context lifecycle 开启
 * @param {(sessionId:string)=>({storyId:string}|null)} deps.bindingOf
 * @param {(sessionId:string)=>object|null} deps.diagnosticsOf 同一步 reconcile 的诊断
 * @param {(sessionId:string)=>object|null} deps.deactivationOf 受控停用后尚未完成重检的记录
 */
export function admitRequest(options, deps = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    return refused(ADMISSION_REFUSAL.INVALID_REQUEST, '请求不是对象', { got: options === null ? 'null' : typeof options })
  }
  const sessionId = String(options.sessionId ?? '')
  const messages = options.messages
  // 0) 受控停用/启动重检未完成的会话必须先被拦住。这一步不能排在
  //    auxiliary-call skip 之后：宿主 compaction 等辅助调用会携带完整会话
  //    前缀，purpose 字段不是可信的安全边界。
  const deactivation = typeof deps.deactivationOf === 'function' && sessionId !== ''
    ? deps.deactivationOf(sessionId)
    : null
  if (deactivation) {
    if (options.purpose === undefined) {
      return refused(ADMISSION_REFUSAL.DEACTIVATION_PENDING, '会话在受控停用后尚未完成残留帧重检，拒绝进入推演', {
        deactivationStatus: deactivation.status ?? null,
        revalidationRequired: deactivation.revalidationRequired === true,
        at: deactivation.at ?? null,
      }, { sessionId })
    }
    // 辅助调用只有在携带 SEKAI 上下文帧时才被拒绝；没有会话上下文的
    // 辅助调用（如标题生成）保持原有的 skipped 行为。
    if (carriesSekaiContext(messages)) {
      return refused(ADMISSION_REFUSAL.DEACTIVATION_PENDING, '辅助调用携带了尚未完成重检的会话上下文，拒绝送入模型', {
        deactivationStatus: deactivation.status ?? null,
        revalidationRequired: deactivation.revalidationRequired === true,
        at: deactivation.at ?? null,
        purpose: options.purpose,
        auxiliary: true,
      }, { sessionId })
    }
    return allowed({
      decision: 'skipped', reason: 'auxiliary-call-without-session-context', sessionId,
    })
  }
  if (options.purpose !== undefined) {
    return allowed({ decision: 'skipped', reason: 'auxiliary-call' })
  }
  if (deps.enabled !== true) {
    return allowed({ decision: 'skipped', reason: 'request-admission-disabled-or-unbound' })
  }
  if (sessionId === '') {
    return refused(ADMISSION_REFUSAL.SESSION_UNKNOWN, '请求缺少 sessionId，无法关联会话')
  }
  if (!Array.isArray(messages)) {
    return refused(ADMISSION_REFUSAL.INVALID_REQUEST, '请求 messages 不是数组', { got: typeof messages }, { sessionId })
  }
  const binding = deps.bindingOf(sessionId)
  if (!binding || typeof binding.storyId !== 'string' || binding.storyId === '') {
    const foreignFrame = messages.find(message => {
      const kind = kindOf(message)
      return typeof kind === 'string' && kind.startsWith('roleplay-lab/') &&
        !(kind === RETIRED_SOURCE && Array.isArray(message.content) && message.content.length === 0)
    })
    if (foreignFrame) {
      return refused(ADMISSION_REFUSAL.UNBOUND_SESSION_FRAME, '未绑定会话携带 SEKAI 上下文，拒绝送入模型', {
        frame: frameBrief(foreignFrame),
      }, { sessionId })
    }
    return allowed({ decision: 'skipped', reason: 'unbound-session', sessionId })
  }
  const storyId = binding.storyId

  // 0) 冷恢复检查未通过的会话不得进入推演。pre-step 通常已先拒绝；这里是
  //    请求边界的第二道闸门，防止恢复结论在别处被绕过。
  const restore = typeof deps.restoreOf === 'function' ? deps.restoreOf(sessionId) : null
  if (restore && restore.status === 'refused') {
    return refused(ADMISSION_REFUSAL.RESTORE_REFUSED, '会话恢复检查未通过，拒绝进入推演', {
      restoreCode: restore.code ?? null, restoreReason: restore.reason ?? null,
    }, { sessionId, storyId })
  }

  const own = [], retired = [], unknownNamespace = [], unverifiedForeign = []
  const counts = {
    messages: messages.length, ownFrames: 0, retiredFrames: 0, unknownSekaiNamespace: 0,
    unverifiedForeign: 0, system: 0, user: 0, assistant: 0, tool: 0, developer: 0, runtimeContext: 0,
  }
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index], kind = kindOf(message)
    if (message?.role === 'system') counts.system += 1
    else if (message?.role === 'assistant') counts.assistant += 1
    else if (message?.role === 'tool') counts.tool += 1
    else if (message?.role === 'developer') counts.developer += 1
    else if (message?.role === 'user') counts.user += 1
    if (kind === 'runtime-context') counts.runtimeContext += 1
    if (kind === CONTEXT_SOURCE) own.push(message)
    else if (kind === RETIRED_SOURCE) retired.push(message)
    else if (typeof kind === 'string' && kind.startsWith('roleplay-lab/')) unknownNamespace.push(message)
    else if (!HOST_SOURCE_KINDS.has(kind)) unverifiedForeign.push({ index, id: message?.id ?? null, role: message?.role ?? null, kind: kind ?? null })
  }
  counts.ownFrames = own.length
  counts.retiredFrames = retired.length
  counts.unknownSekaiNamespace = unknownNamespace.length
  counts.unverifiedForeign = unverifiedForeign.length

  let diagnostics = null
  try { diagnostics = deps.diagnosticsOf(sessionId) ?? null } catch { diagnostics = null }
  const requestIds = new Set(messages.map(message => message?.id).filter(id => typeof id === 'string' && id !== ''))
  const unresolved = Array.isArray(diagnostics?.unresolved)
    ? diagnostics.unresolved.filter(entry => entry && typeof entry.messageId === 'string' && requestIds.has(entry.messageId))
      .map(entry => ({ seq: entry.seq ?? null, messageId: entry.messageId, reason: entry.reason ?? null }))
    : []
  const base = {
    sessionId, storyId, counts, diagnostics: diagnostics === null ? 'unavailable' : 'available',
    unresolved,
    frames: { own: own.map(frameBrief), retired: retired.map(frameBrief), unknownNamespace: unknownNamespace.map(frameBrief) },
    unverifiedForeign: unverifiedForeign.slice(0, 8),
    warnings: unverifiedForeign.length > 0 ? ['foreign-messages-unverified'] : [],
  }

  // 1) 明确冒用 SEKAI 命名空间、但不是当前 context 类型。
  if (unknownNamespace.length > 0) {
    return refused(ADMISSION_REFUSAL.UNKNOWN_SEKAI_NAMESPACE, '请求含未知 roleplay-lab 命名空间的上下文消息', {
      kinds: [...new Set(unknownNamespace.map(kindOf))],
    }, base)
  }

  // 2) 已退休帧只能以空 developer 节点存在；出现在请求里即异常。
  if (retired.length > 0) {
    return refused(ADMISSION_REFUSAL.RETIRED_FRAME_VISIBLE, '已退休的上下文帧出现在模型请求中', {
      ids: retired.map(message => message?.id ?? null),
    }, base)
  }

  // 3) 身份不匹配优先于“数量”：父帧残留 / 错故事要给出准确拒绝码。
  for (const message of own) {
    const source = sourceOf(message) ?? {}
    if (isNonEmptyString(source.sessionId) && source.sessionId !== sessionId) {
      return refused(ADMISSION_REFUSAL.FOREIGN_SESSION_FRAME, '请求含其它 Session 的上下文帧（可能是继承后仍活跃的父帧）', {
        expected: sessionId, got: source.sessionId, messageId: message?.id ?? null,
      }, base)
    }
    if (isNonEmptyString(source.storyId) && source.storyId !== storyId) {
      return refused(ADMISSION_REFUSAL.WRONG_STORY_FRAME, '请求含其它故事的上下文帧', {
        expected: storyId, got: source.storyId, messageId: message?.id ?? null,
      }, base)
    }
    if (isNonEmptyString(source.branchId) && source.branchId !== storyId) {
      return refused(ADMISSION_REFUSAL.WRONG_STORY_FRAME, '上下文帧的 branchId 与当前故事不一致', {
        expected: storyId, got: source.branchId, messageId: message?.id ?? null,
      }, base)
    }
  }

  // 4) 同一请求只能有一份活跃上下文帧。本轮只拒绝，不修复多 step 累积。
  if (own.length > 1) {
    return refused(ADMISSION_REFUSAL.MULTIPLE_ACTIVE_FRAMES, '同一请求中存在多份活跃的 SEKAI 上下文帧', {
      count: own.length, ids: own.map(message => message?.id ?? null),
    }, base)
  }

  // 5) 投影标记为 unresolved 的自有帧不得进入请求。
  if (unresolved.length > 0) {
    return refused(ADMISSION_REFUSAL.UNRESOLVED_OWN_FRAME, '同一步 reconcile 标记为 unresolved 的帧仍在请求中', {
      unresolved,
    }, base)
  }

  // 6) 剩下唯一一份帧必须内部自洽，并与本步 desiredRevision 对齐。
  if (own.length === 1) {
    const message = own[0], source = sourceOf(message) ?? {}
    if (source.version !== CONTEXT_VERSION) {
      return refused(ADMISSION_REFUSAL.UNVERIFIABLE_OWN_FRAME, `上下文帧版本不是 ${CONTEXT_VERSION}`, {
        got: source.version ?? null, messageId: message?.id ?? null,
      }, base)
    }
    if (!isOwnedContext(message)) {
      return refused(ADMISSION_REFUSAL.UNVERIFIABLE_OWN_FRAME, '上下文帧的哈希/修订/身份自洽校验失败', {
        messageId: message?.id ?? null,
      }, base)
    }
    if (typeof diagnostics?.desiredRevision === 'string' && diagnostics.desiredRevision !== '' &&
      source.revision !== diagnostics.desiredRevision) {
      return refused(ADMISSION_REFUSAL.STALE_OWN_FRAME, '上下文帧修订与本步 reconcile 的目标修订不一致', {
        expected: diagnostics.desiredRevision, got: source.revision ?? null, messageId: message?.id ?? null,
      }, base)
    }
  } else if (typeof diagnostics?.desiredRevision === 'string' && diagnostics.desiredRevision !== '') {
    // 本步 reconcile 期望一份帧，但请求里没有可识别的自有帧：来源信息已丢失，
    // 不能当作“没有上下文”放行。
    return refused(ADMISSION_REFUSAL.OWN_FRAME_MISSING, '本步 reconcile 期望一份上下文帧，但请求中没有可识别的自有帧', {
      desiredRevision: diagnostics.desiredRevision,
    }, base)
  }

  // 7) 诊断缺失时保守拒绝：没有 reconcile 证据就无法证明“只有本步那一份”。
  if (diagnostics === null) {
    return refused(ADMISSION_REFUSAL.DIAGNOSTICS_UNAVAILABLE, '缺少同一步 reconcile 诊断，无法证明上下文帧归属', {}, base)
  }
  if (diagnostics.enabled === false) {
    return allowed({ decision: 'skipped', reason: 'context-lifecycle-disabled', ...base })
  }
  if (isNonEmptyString(diagnostics.storyId) && diagnostics.storyId !== storyId) {
    return refused(ADMISSION_REFUSAL.DIAGNOSTICS_STORY_MISMATCH, 'reconcile 诊断的故事与当前绑定不一致', {
      expected: storyId, got: diagnostics.storyId,
    }, base)
  }

  return allowed(base)
}

/** 终止 chunk：不调用 next()，adapter 不会被调用；没有正文、没有账本行。 */
export async function* admissionDeniedStream(verdict, publicDetail) {
  const code = verdict?.refusal?.code ?? ADMISSION_REFUSAL.INTERNAL
  const message = verdict?.refusal?.reason ?? 'SEKAI request admission denied'
  yield Object.freeze({
    type: 'finish',
    reason: Object.freeze({ kind: 'error', failure: Object.freeze({ code, message, ...(publicDetail ? { detail: Object.freeze(publicDetail) } : {}) }) }),
  })
}
