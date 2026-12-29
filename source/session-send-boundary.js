import { createHash } from 'node:crypto'
import { CONTEXT_SOURCE } from './context-lifecycle.js'
import { messageText } from './semantic/resolve.js'
import { isDeepStrictEqual } from 'node:util'
import { admissionDeniedStream } from './request-admission.js'
import { FORK_REFUSAL, NativeForkRefusal } from './native-fork.js'

const UNCLAIMED = { code: 'E_SEKAI_FORK_UNCLAIMED', reason: '此会话是尚未认领的 SEKAI 原生分支，已阻止发送。请在本会话输入区上方的「此会话是尚未认领的原生分支」提示中核对历史切点并确认恢复，完成后再发送。' }
const REWOUND = { code: 'E_SEKAI_STORY_REWOUND', reason: '此故事的原生聊天已执行 Rewind，账本仍保留原轮次。此会话只能查看记录，不能继续推演。' }
const UNVERIFIED = { code: 'E_SEKAI_SESSION_BOUNDARY_UNVERIFIED', reason: '无法核对故事会话的持久边界，已阻止发送。' }

const BINDING_FILE = { code: 'E_SEKAI_BINDINGS_UNAVAILABLE', reason: '故事绑定文件损坏或无法读取，已阻止发送。请恢复绑定文件并重新加载。' }
const BINDING_MISSING = { code: 'E_SEKAI_BINDING_MISSING', reason: '此会话保留 SEKAI 故事身份，但当前缺少故事绑定，已阻止发送。' }
const SETUP_REQUIRED = { code: 'E_SEKAI_SETUP_REQUIRED', reason: '请先打开「故事设定」完成开局并保存，再发送消息；保存后即可在这个会话开始推演。' }
const PENDING_OPENING_ATTACHMENTS = { code: 'E_SEKAI_OPENING_ATTACHMENTS_PENDING', reason: '故事设定里有已保存的图片。直接发送原生消息不会附带它们；请点击「开始推演」发送已保存设定，或在「故事设定」中移除图片后再直接发送。' }
const HISTORY_MISMATCH = { code: 'E_SEKAI_BINDING_HISTORY_MISMATCH', reason: '原生会话已完成的正文与故事账本不一致，已阻止发送。未自动补记历史。' }

function sourceKind(event) {
  return (event?.data?.message ?? event?.data)?.source?.kind
}

export async function verifyForkPrefix(query, presetId, record, childSessionId, boundary) {
  try {
    const [parent, child] = await Promise.all([
      query.readSession(record.parentSessionId),
      query.readSession(childSessionId),
    ])
    const count = boundary.inheritedEventCount
    const marker = child.events[count]
    if (parent.session.id === record.parentSessionId && currentPresetOf(parent) === presetId &&
        child.session.id === childSessionId && child.session.isSeeded === true &&
        currentPresetOf(child) === presetId && child.session.createdAt >= record.preparedAt &&
        (child.session.parentSession === undefined || child.session.parentSession === record.parentSessionId) &&
        count === record.atSeq + 1 && count === child.inheritedEventCount &&
        marker?.seq === count && marker.type === 'session/end-seed' && marker.data.inherited === true &&
        isDeepStrictEqual(parent.events.slice(0, count), child.events.slice(0, count))) return
  } catch {
    // A caller-provided boundary cannot stand in for unavailable host evidence.
  }
  throw new NativeForkRefusal(FORK_REFUSAL.UNTRUSTED_FORK_SOURCE, '宿主无法证明子会话继承了 prepare 中父会话的精确前缀', { childSessionId })
}

export async function sessionRecord(ctx, id) {
  const live = ctx.get('sessions')?.get(id)
  if (live?.header?.id === id) {
    return { session: live.header, inheritedEventCount: live.inheritedEventCount, live }
  }
  const query = ctx.get('sessionQuery')
  return query?.readSession(id)
}

export function currentPresetOf(record, events = record.events ?? record.live.snapshotEvents()) {
  const selected = events.findLast(event => event.type === 'agent-preset/selected')
  return selected ? selected.data.agentPreset : record.session.agentPreset
}

export function rewindMarkerOf(events, session) {
  const legacy = events.findLast(event => event.type === 'user/message' && sourceKind(event) === 'dsh-rewind')
  if (legacy) return legacy
  // DSH 0.4.0-rc.1 Rewind creates a child session with origin:'rewind' and
  // archives its parent instead of appending a dsh-rewind message.
  return session?.origin === 'rewind' ? { seq: null, origin: 'rewind' } : undefined
}

// Compare durable events, including nodes that the host has retired from the wire.
function historyMatchesLedger(events, storyId, sessionId, ledger) {
  if (ledger.corrupt.length) return false
  const recorded = new Map()
  for (const row of ledger.events) {
    if (row.kind !== 'turn' || row.evidence?.sessionId !== sessionId) continue
    if (row.storyId !== storyId || recorded.has(row.evidence.turnSeq)) return false
    recorded.set(row.evidence.turnSeq, row.evidence)
  }

  let assistant = null
  let turn = null
  for (const event of events) {
    if (event.type === 'turn/start') {
      turn = event.data?.turn
      assistant = null
    } else if (event.type === 'assistant/message' && turn === event.data?.turn) {
      assistant = event
    } else if (event.type === 'turn/end' && turn === event.data?.turn) {
      const text = messageText(assistant?.data?.message)
      if (event.data.reason?.kind === 'completed' && !assistant?.data?.interrupted && text.trim()) {
        const evidence = recorded.get(event.seq)
        if (evidence?.messageSeq !== assistant.seq ||
            evidence.textHash !== createHash('sha256').update(text).digest('hex')) return false
        recorded.delete(event.seq)
      }
      turn = null
      assistant = null
    }
  }
  return recorded.size === 0
}

export async function sessionSendRefusal(ctx, service, sessionId, observedSession, checks = {}) {
  if (typeof sessionId !== 'string' || !sessionId) return null
  let host
  try { host = observedSession ?? await sessionRecord(ctx, sessionId) }
  catch { /* The known identity check below handles unavailable host history. */ }
  const binding = service.getBinding(sessionId)
  const claim = service.getNativeForkBinding(sessionId)
  const formerStory = service.formerBindings?.get(sessionId)
  const previousStory = service.previousBindingStories?.get(sessionId)
  const reserved = [...(service.pendingBindings ?? [])].find(([, id]) => id === sessionId)?.[0]
  const known = binding || claim || formerStory || previousStory || reserved
  const bindingUnavailable = service.bindingFileIssue && service.bindingFileIssue !== 'missing'
  const noMapping = bindingUnavailable ? {
    ...BINDING_FILE, publicDetail: { problem: service.bindingFileIssue },
  } : BINDING_MISSING
  if (host?.session?.id !== sessionId) return known ? (bindingUnavailable ? noMapping : UNVERIFIED) : null

  const { session, inheritedEventCount: count, live } = host
  const parentBound = session.parentSession && service.getBinding(session.parentSession)
  const events = host.events ?? live.snapshotEvents()
  const storyPreset = currentPresetOf(host, events) === service.presetId
  if (session.isSeeded && (!Number.isSafeInteger(count) || count < 0)) {
    return storyPreset || parentBound || known ? UNVERIFIED : null
  }
  const priorStoryEvents = events.some(event => sourceKind(event)?.startsWith?.('roleplay-lab/'))
  // A Rewind child of an ordinary host session is not a SEKAI story. Only
  // treat origin:'rewind' as the story Rewind boundary when story ownership or
  // story history is present; otherwise the normal setup flow still applies.
  if (session.origin === 'rewind' && (parentBound || known || priorStoryEvents || claim)) return REWOUND
  // The native Fork copies the exact source prefix but may omit parentSession.
  // Inspect the inherited durable events as well as the preset, including retired SEKAI frames.
  const seededStory = session.isSeeded && count > 0 && (storyPreset || parentBound || claim ||
    events.slice(0, count).some(event => sourceKind(event)?.startsWith?.('roleplay-lab/')))
  if (seededStory) {
    if (!storyPreset || claim?.status !== 'claimed' || claim.childSessionId !== sessionId ||
        claim.childStoryId !== binding?.storyId || claim.inheritedEventCount !== count ||
        claim.seedLength !== count || claim.atSeq + 1 !== count) return UNCLAIMED
    const story = service.storyMeta(binding.storyId)
    if (story?.nativeFork?.intentId !== claim.intentId || story.nativeFork?.childSessionId !== sessionId ||
        story.nativeFork?.parentSessionId !== claim.parentSessionId || story.nativeFork?.durableBoundary !== claim.durableBoundary) return UNCLAIMED
    if (!claim.hostPrefixVerified) {
      try { await verifyForkPrefix(ctx.get('sessionQuery'), service.presetId, claim, sessionId, claim) }
      catch { return UNVERIFIED }
    }
  }
  const firstStoryEvent = events.findIndex(event =>
    sourceKind(event)?.startsWith?.('roleplay-lab/') ||
    (event.type === 'agent-preset/selected' && event.data?.agentPreset === service.presetId))
  // 原生新会话里选择了 SEKAI Agent 时，先引导作者完成「故事设定」并保存开局；
  // 保存会建立故事绑定，随后才能发送。切回其他 Agent 的普通会话不受影响。
  if (!known && !priorStoryEvents && !parentBound && !claim) return storyPreset ? SETUP_REQUIRED : null
  if (rewindMarkerOf(events)) return REWOUND
  if (!binding) return noMapping

  const story = service.storyMeta(binding.storyId)
  if (!story || !storyPreset ||
      [formerStory, previousStory, reserved].some(id => id && id !== binding.storyId) ||
      service.listBindings?.().some(row => row.storyId === binding.storyId && row.sessionId !== sessionId)) return UNVERIFIED
  const start = Math.max(session.isSeeded ? count : 0,
    session.agentPreset === service.presetId ? 0 : firstStoryEvent)
  const ownEvents = events.slice(start)
  const wrongStory = ownEvents.some(event => {
    const source = (event?.data?.message ?? event?.data)?.source
    return source?.kind === CONTEXT_SOURCE && (source.sessionId !== sessionId || source.storyId !== binding.storyId)
  })
  if (wrongStory) return UNVERIFIED
  if (checks.pendingAttachments && !story.journeyLaunch) {
    let materials = null
    try { materials = service.storyMaterials(story) } catch { /* 损坏的引用快照由既有读取路径报告 */ }
    if ((materials?.attachments?.length ?? 0) > 0 && !events.some(event => event.type === 'assistant/message')) {
      return PENDING_OPENING_ATTACHMENTS
    }
  }
  const ledger = service.storyLedgerForSend?.(binding.storyId)
  if (ledger && !historyMatchesLedger(ownEvents, binding.storyId, sessionId, ledger)) return HISTORY_MISMATCH
  return null
}

export function installSessionSendBoundary(ctx, service) {
  // A title provider dispatches under its own Cordis scope. A global listener
  // checks the target Session before the scoped narration admission and all adapters.
  ctx.on('llm/stream', async function* (options, next) {
    let refusal
    try { refusal = await sessionSendRefusal(ctx, service, options.sessionId, undefined, { pendingAttachments: true }) }
    catch { refusal = UNVERIFIED }
    if (refusal) {
      ctx.logger?.info?.('roleplay-lab send refused: %s session=%s purpose=%s', refusal.code, options.sessionId, options.purpose ?? 'narration')
      yield* admissionDeniedStream({ refusal }, refusal.publicDetail)
      return
    }
    yield* next()
  }, { global: true, prepend: true })
}
