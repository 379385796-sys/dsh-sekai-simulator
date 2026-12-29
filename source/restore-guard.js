/**
 * SEKAI · M5-C：冷恢复准入与陈旧上下文帧处理。
 *
 * 只在 SEKAI 可控制的恢复入口（`agent/created`，source=`resume`）登记一次待检，
 * 在恢复后的第一个 `agent/pre-step`、任何模型请求之前完成：
 *
 *  1. 校验会话仍有故事绑定、记录的 preset 仍是当前 SEKAI preset；
 *  2. 校验 surface 上可见的自有帧能通过身份/哈希/修订校验；
 *  3. 只退休「可验证身份 + 可确定 surface 节点」的陈旧帧（含 Fork 继承父帧）；
 *  4. 任何不确定都整体 fail-closed：不退休、不猜测、不清理别人的消息。
 *
 * 边界（不得夸大）：
 *  - 如果 preset 根本没挂载本插件，这里没有任何钩子会运行；DSH 仍可通过其它
 *    入口直接请求。那是宿主/Profile 组合问题，不能靠本模块补救。
 *  - `source.kind` 仍是声明；本模块只证明「结构与身份自洽」，不证明产出者。
 */
import { CONTEXT_SOURCE, CONTEXT_VERSION, RETIRED_SOURCE, isOwnedContext } from './context-lifecycle.js'

export const RESTORE_GUARD_SCHEMA = 'sekai-restore-guard/1'

export const RESTORE_REFUSAL = Object.freeze({
  PRESET_UNVERIFIED: 'E_RESTORE_PRESET_UNVERIFIED',
  PLUGIN_CONTEXT_MISSING: 'E_RESTORE_PLUGIN_CONTEXT_MISSING',
  BINDING_UNAVAILABLE: 'E_RESTORE_BINDING_UNAVAILABLE',
  STORY_UNAVAILABLE: 'E_RESTORE_STORY_UNAVAILABLE',
  ASSEMBLY_UNAVAILABLE: 'E_RESTORE_ASSEMBLY_UNAVAILABLE',
  PROJECTION_CONFLICT: 'E_RESTORE_PROJECTION_CONFLICT',
  FRAME_UNVERIFIABLE: 'E_RESTORE_FRAME_UNVERIFIABLE',
  FRAME_FOREIGN_SESSION: 'E_RESTORE_FRAME_FOREIGN_SESSION',
  FRAME_WRONG_STORY: 'E_RESTORE_FRAME_WRONG_STORY',
  FRAME_RANGE_UNKNOWN: 'E_RESTORE_FRAME_RANGE_UNKNOWN',
  INTERNAL: 'E_RESTORE_INTERNAL',
})

export const RESTORE_LIMITS = Object.freeze([
  '插件未挂载时本守卫不会运行，无法阻止 DSH 从其它入口直接请求',
  'source.kind 是声明，不是经验证的插件身份',
  '只处理可见的 roleplay-lab/context 帧，不清理其它插件的消息',
])

const refusal = (code, reason, detail = {}) => ({ code, reason, detail })

const verdict = (fields) => ({
  schema: RESTORE_GUARD_SCHEMA,
  ok: fields.ok === true,
  refusals: fields.refusals ?? [],
  stale: fields.stale ?? [],
  kept: fields.kept ?? [],
  conflicts: fields.conflicts ?? [],
  limits: RESTORE_LIMITS,
})

/**
 * 恢复信封：绑定、preset、插件上下文与故事可用性。
 * 任一无法确认即拒绝；调用方不得用“插件已经加载”替代 preset 记录。
 */
export function assessRestoreEnvelope({ preset, expectedPreset, pluginMounted, binding, story }) {
  const refusals = []
  if (!binding || typeof binding.storyId !== 'string' || binding.storyId === '') {
    refusals.push(refusal(RESTORE_REFUSAL.BINDING_UNAVAILABLE, '恢复时会话没有可核验的故事绑定', { binding: binding ?? null }))
  }
  if (pluginMounted !== true) {
    refusals.push(refusal(RESTORE_REFUSAL.PLUGIN_CONTEXT_MISSING, '恢复后的 Agent 上下文没有 SEKAI 服务', {}))
  }
  if (typeof preset !== 'string' || preset === '') {
    refusals.push(refusal(RESTORE_REFUSAL.PRESET_UNVERIFIED, '恢复会话没有记录可核验的 preset', { expected: expectedPreset, got: preset ?? null }))
  } else if (preset !== expectedPreset) {
    refusals.push(refusal(RESTORE_REFUSAL.PRESET_UNVERIFIED, '恢复会话记录的 preset 与当前 SEKAI preset 不一致', { expected: expectedPreset, got: preset }))
  }
  if (binding?.storyId && !story) {
    refusals.push(refusal(RESTORE_REFUSAL.STORY_UNAVAILABLE, '恢复会话绑定的故事不存在或不可读', { storyId: binding.storyId }))
  }
  return verdict({ ok: refusals.length === 0, refusals })
}

/**
 * 可见自有帧检查（纯函数，不写事件）。
 *
 * 只有同时满足以下条件的帧才会进入 `stale`：
 *  - `isOwnedContext` 通过（结构 / textHash / revision / 版本 / branchId）；
 *  - 恰好一个 `user/message` 事件、`surfaceOp='append'`、且该 seq 仍在 surface 节点里；
 *  - 身份可解释：本会话本故事，或已登记 Fork 的父会话 + 父故事。
 *
 * 其余情况全部写进 `refusals`，且 `stale` 必须为空——调用方不得部分清理。
 */
export function inspectRestoredFrames({
  session, binding, desired, state, forkBinding, messages, events, surfaceNodes,
}) {
  const sessionId = String(session.id)
  const storyId = typeof binding?.storyId === 'string' ? binding.storyId : ''
  const visible = (messages ?? []).filter(message => message?.source?.kind === CONTEXT_SOURCE)
  const active = Array.isArray(state?.active) ? state.active : []
  const nodes = new Set(surfaceNodes ?? session.surface?.nodes ?? [])
  const refusals = [], stale = [], kept = [], conflicts = []
  const eventsById = new Map()
  for (const event of events ?? []) {
    if (event?.type !== 'user/message' || event.data?.source?.kind !== CONTEXT_SOURCE) continue
    if (typeof event.data?.id !== 'string') continue
    const list = eventsById.get(event.data.id) ?? []
    list.push({ seq: event.seq, surfaceOp: event.surfaceOp })
    eventsById.set(event.data.id, list)
  }
  const activeById = new Map(active.map(entry => [entry.id, entry]))

  for (const message of visible) {
    const source = message?.source ?? {}
    if (!isOwnedContext(message)) {
      refusals.push(refusal(RESTORE_REFUSAL.FRAME_UNVERIFIABLE, '自有上下文帧的身份/哈希/修订不自洽', {
        messageId: typeof message?.id === 'string' ? message.id : null,
      }))
      continue
    }
    const records = eventsById.get(message.id) ?? []
    if (records.length !== 1 || records[0].surfaceOp !== 'append' || !nodes.has(records[0].seq)) {
      refusals.push(refusal(RESTORE_REFUSAL.FRAME_RANGE_UNKNOWN, '无法确定该帧唯一的 surface 节点与退休范围', {
        messageId: message.id, candidates: records.map(record => record.seq),
      }))
      continue
    }
    const entry = {
      seq: records[0].seq, id: message.id, hash: source.textHash,
      revision: source.revision, storyId: source.storyId, sessionId: source.sessionId,
    }
    if (source.sessionId === sessionId) {
      if (source.storyId !== storyId || source.branchId !== storyId) {
        refusals.push(refusal(RESTORE_REFUSAL.FRAME_WRONG_STORY, '自有帧的故事/分支与当前绑定不一致', {
          messageId: message.id, expected: storyId, got: source.storyId ?? null, branchId: source.branchId ?? null,
        }))
        continue
      }
      if (!desired || source.revision !== desired.source.revision) stale.push({ ...entry, reason: 'restore-stale' })
      else kept.push(entry)
      continue
    }
    const parent = Boolean(forkBinding) &&
      source.sessionId === forkBinding.parentSessionId &&
      (forkBinding.parentStoryId === undefined || source.storyId === forkBinding.parentStoryId)
    if (parent) stale.push({ ...entry, reason: 'restore-inherited-parent' })
    else {
      refusals.push(refusal(RESTORE_REFUSAL.FRAME_FOREIGN_SESSION, '上下文帧来自未知 Session（不是已登记的 Fork 父会话）', {
        messageId: message.id, expected: sessionId, got: source.sessionId ?? null,
      }))
    }
  }

  // 同一会话多份自有帧、或同一父会话多份父帧，都是投影冲突：不挑一份“看起来
  // 最新”的留下，整体拒绝。Fork 子会话允许「一份父帧 + 一份子帧」。
  const ownVisible = visible.filter(message => message?.source?.sessionId === sessionId)
  if (ownVisible.length > 1) {
    conflicts.push({ reason: 'multiple-own-frames', count: ownVisible.length, ids: ownVisible.map(message => message.id ?? null) })
  }
  if (forkBinding && typeof forkBinding.parentSessionId === 'string') {
    const parentVisible = visible.filter(message => message?.source?.sessionId === forkBinding.parentSessionId)
    if (parentVisible.length > 1) {
      conflicts.push({ reason: 'multiple-parent-frames', count: parentVisible.length, ids: parentVisible.map(message => message.id ?? null) })
    }
  }

  // 投影与 surface 必须一一对应；任何缺失/多余/身份不一致都是冲突。
  if (visible.length !== active.length) {
    conflicts.push({ reason: 'visible-vs-projection-count', visible: visible.length, active: active.length })
  }
  for (const message of visible) {
    const entry = activeById.get(message.id)
    if (!entry) { conflicts.push({ reason: 'visible-not-in-projection', messageId: message.id }); continue }
    const source = message.source ?? {}
    if (entry.revision !== source.revision || entry.sessionId !== source.sessionId || entry.storyId !== source.storyId) {
      conflicts.push({ reason: 'entry-identity-mismatch', messageId: message.id })
    }
  }
  for (const entry of active) {
    if (!visible.some(message => message.id === entry.id)) {
      conflicts.push({ reason: 'projection-not-visible', messageId: entry.id, seq: entry.seq })
    }
  }
  if (conflicts.length > 0) {
    refusals.push(refusal(RESTORE_REFUSAL.PROJECTION_CONFLICT, '上下文投影与 surface 不一致', { conflicts }))
  }
  if (refusals.length > 0) return verdict({ ok: false, refusals, conflicts })
  return verdict({ ok: true, stale, kept })
}

/** 使用既有 surface replace 契约构造退休事件；原始 user/message 事件不动。 */
export function buildRestoreRetirement({ sessionId, entry, reason, position = {} }) {
  return {
    data: {
      ...position,
      message: {
        id: `rp-retired-${sessionId}-${entry.seq}`,
        role: 'developer',
        content: [],
        source: {
          kind: RETIRED_SOURCE,
          version: CONTEXT_VERSION,
          previousMessageId: entry.id,
          previousRevision: entry.revision,
          reason,
        },
      },
    },
    options: {
      surfaceOp: { op: 'replace', startSeq: entry.seq, endSeq: entry.seq },
      sourceEventSeqs: [entry.seq],
    },
  }
}
