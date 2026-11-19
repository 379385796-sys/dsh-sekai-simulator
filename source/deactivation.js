/**
 * SEKAI · M5-D：受控停用时的自有上下文帧处理。
 *
 * 停用入口是 DSH/Cordis 的插件 fiber Unload（`Entry.update({disabled:true})`
 * 会 `await fiber.dispose()`）。本模块只提供纯判定与记录构造函数，不触碰宿主；
 * 真正的 append 由服务层在 `session.append` 可用时执行。
 *
 * 边界（不得夸大）：
 *  - 只处理 `roleplay-lab/context` 这一种可验证的自有帧，不清理任何其它消息；
 *  - 归属校验沿用 M5-C 的 `inspectRestoredFrames`，身份/范围/投影任一不确定即
 *    整体拒绝，绝不部分退休；
 *  - 只在插件 fiber 因 `entry.disabled=true` 卸载时运行；Profile 关闭、插件被
 *    直接移除、进程崩溃都没有可靠的停用前入口，不能由本模块保证；
 *  - 未绑定但表面仍残留自有帧的会话无法证明归属，只能拒绝并留给重新启用后的
 *    重检，不会猜测性删除。
 */
import { CONTEXT_SOURCE } from './context-lifecycle.js'
import { RESTORE_REFUSAL, inspectRestoredFrames } from './restore-guard.js'

export const DEACTIVATION_SCHEMA = 'sekai-controlled-deactivation/1'

export const DEACTIVATION_STATUS = Object.freeze({
  RETIRED: 'retired',
  PENDING_RETIREMENT: 'pending-retirement',
  NO_FRAMES: 'no-frames',
  UNBOUND: 'unbound',
  TURN_ACTIVE: 'turn-active',
  REFUSED: 'refused',
  PROJECTION_CONFLICT: 'projection-conflict',
  UNBOUND_FRAMES: 'unbound-with-frames',
  SESSION_MISSING: 'session-missing',
  PARTIAL: 'partial',
  ERROR: 'error',
})

export const DEACTIVATION_REFUSAL = Object.freeze({
  TURN_ACTIVE: 'E_DEACTIVATION_TURN_ACTIVE',
  FRAME_UNVERIFIABLE: 'E_DEACTIVATION_FRAME_UNVERIFIABLE',
  PROJECTION_CONFLICT: 'E_DEACTIVATION_PROJECTION_CONFLICT',
  UNBOUND_FRAMES: 'E_DEACTIVATION_UNBOUND_FRAMES',
  BINDING_CHANGED: 'E_DEACTIVATION_BINDING_CHANGED',
  APPEND_FAILED: 'E_DEACTIVATION_APPEND_FAILED',
  SESSION_UNAVAILABLE: 'E_DEACTIVATION_SESSION_UNAVAILABLE',
  INTERNAL: 'E_DEACTIVATION_INTERNAL',
})

export const DEACTIVATION_LIMITS = Object.freeze([
  '只有插件 fiber 以 entry.disabled=true 卸载时才存在可靠停用前入口',
  'Profile 关闭/插件直接移除/进程崩溃没有停用前钩子，残留帧只能留待重新启用后的重检',
  '完整 Profile 未加载 SEKAI 时没有服务、没有钩子、也没有请求闸门',
  '未绑定会话中的自有帧无法证明归属，停用时只拒绝不退休',
])

const visibleOwnFrames = messages => (messages ?? []).filter(message => message?.source?.kind === CONTEXT_SOURCE)

const briefFrame = message => ({
  messageId: typeof message?.id === 'string' ? message.id : null,
  revision: typeof message?.source?.revision === 'string' ? message.source.revision : null,
  sessionId: typeof message?.source?.sessionId === 'string' ? message.source.sessionId : null,
  storyId: typeof message?.source?.storyId === 'string' ? message.source.storyId : null,
  branchId: typeof message?.source?.branchId === 'string' ? message.source.branchId : null,
})

const briefEntry = entry => ({
  seq: entry.seq, messageId: entry.id, revision: entry.revision, reason: entry.reason,
})

/**
 * 与 dsh-session `openTurnClosers` 相同的 turn 边界规则：最后一个 turn/start
 * 之后没有 turn/end，就说明会话里还有未结束的 turn。有开放 turn 时绝不改
 * surface，因为宿主的请求可能正在组装或即将 append 本步的帧。
 */
export function hasOpenTurn(events) {
  let open = null
  for (const event of events ?? []) {
    if (event?.type === 'turn/start') open = event.data?.turn ?? event.turn ?? null
    else if (event?.type === 'turn/end') open = null
  }
  return open
}

/** 最后一个已关闭 turn 的编号；停用退休事件需要一个合法的 turn 元数据。 */
export function lastTurnOf(events) {
  let turn = 0
  for (const event of events ?? []) {
    const value = event?.data?.turn ?? event?.turn
    if (Number.isSafeInteger(value) && value > turn) turn = value
  }
  return turn
}

/**
 * 纯判定：能否在停用前安全地退休该会话的自有帧。
 *
 * 成功时返回 `stale`，由调用方逐条 append（不在这里写事件，便于宿主测试）。
 * 任何不确定性返回 `ok:false`，调用方必须整会话放弃并记录 `revalidationRequired`。
 */
export function planDeactivationFrames({
  sessionId, binding, state, messages, events, surfaceNodes, forkBinding,
}) {
  const visible = visibleOwnFrames(messages)
  if (!binding || typeof binding.storyId !== 'string' || binding.storyId === '') {
    if (visible.length === 0) {
      return { ok: true, status: DEACTIVATION_STATUS.UNBOUND, visible: 0, stale: [], kept: [] }
    }
    return {
      ok: false,
      status: DEACTIVATION_STATUS.UNBOUND_FRAMES,
      visible: visible.length,
      refusal: {
        code: DEACTIVATION_REFUSAL.UNBOUND_FRAMES,
        reason: '会话没有可核验的故事绑定，但 surface 仍有 SEKAI 自有帧；无法证明归属，拒绝退休',
        detail: { frames: visible.map(briefFrame) },
      },
    }
  }
  const inspection = inspectRestoredFrames({
    session: { id: String(sessionId) },
    binding,
    // desired=null 让所有可验证的自有帧（含 Fork 父帧）进入 stale，而不是只
    // 退休“修订变化”的帧。停用语义就是：停用后表面不应再留着这些帧。
    desired: null,
    state,
    forkBinding,
    messages,
    events,
    surfaceNodes,
  })
  if (!inspection.ok) {
    const first = inspection.refusals[0] ?? {
      code: DEACTIVATION_REFUSAL.INTERNAL,
      reason: '帧检查未返回可解释的拒绝',
      detail: {},
    }
    const conflict = inspection.refusals.some(item => item.code === RESTORE_REFUSAL.PROJECTION_CONFLICT)
    return {
      ok: false,
      status: conflict ? DEACTIVATION_STATUS.PROJECTION_CONFLICT : DEACTIVATION_STATUS.REFUSED,
      visible: visible.length,
      refusals: inspection.refusals,
      refusal: first,
    }
  }
  return {
    ok: true,
    status: inspection.stale.length > 0 ? DEACTIVATION_STATUS.RETIRED : DEACTIVATION_STATUS.NO_FRAMES,
    visible: visible.length,
    stale: inspection.stale,
    kept: inspection.kept,
    staleBrief: inspection.stale.map(briefEntry),
    keptBrief: inspection.kept.map(briefEntry),
  }
}

/** 停用退休事件的 reason：区分本会话帧与 Fork 继承父帧，便于事后审计。 */
export function deactivationReason(entry) {
  return entry?.reason === 'restore-inherited-parent' ? 'controlled-disable-inherited-parent' : 'controlled-disable'
}

/** 重新启用后的重检退休 reason。 */
export function revalidationReason(entry) {
  return entry?.reason === 'restore-inherited-parent' ? 'controlled-reenable-inherited-parent' : 'controlled-reenable'
}

export function deactivationRecord({
  trigger, sessionId, storyId = null, preset = null, status, revalidationRequired = true,
  retired = [], kept = [], pendingFrames = [], refusal = null, error = null, openTurn = null, at = null,
}) {
  return {
    schema: DEACTIVATION_SCHEMA,
    kind: 'deactivation',
    at: at ?? new Date().toISOString(),
    trigger: String(trigger ?? 'controlled-disable'),
    sessionId: String(sessionId),
    storyId: typeof storyId === 'string' && storyId !== '' ? storyId : null,
    preset,
    status,
    revalidationRequired: revalidationRequired === true,
    openTurn,
    retired,
    kept,
    pendingFrames,
    refusal,
    error,
  }
}

export function revalidationRecord({
  sessionId, status, retired = [], refusal = null, at = null, trigger = 'controlled-reenable',
}) {
  return {
    schema: DEACTIVATION_SCHEMA,
    kind: 'revalidation',
    at: at ?? new Date().toISOString(),
    sessionId: String(sessionId),
    status,
    trigger: String(trigger ?? 'controlled-reenable'),
    retired,
    refusal,
  }
}
