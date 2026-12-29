/**
 * 一次语义批次的完整流程：
 *   选窗口 → 逐事件解析全文 → 组装提示 → 单次模型调用 → 形状校验 → 权限门禁 → 追加批次日志
 *
 * 任何一步失败都只让这一批"没发生"，不会退化成每轮调用，也不会放宽门禁。
 * 失败记录同样落盘：窗口没被覆盖，下一轮会重新到期。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildBatchRequest, normalizeResponse, extractJson, SEMANTIC_PROTOCOL } from './protocol.js'
import { resolveEventText } from './resolve.js'
import { gateCandidates, verifyBinding } from './gate.js'
import { coverageState, pendingTurns, planBatch, semanticConfig, eventSourceFingerprint, recordedFingerprint } from './scheduler.js'
import { appendPass, batchIdFor, CALL_DIR, hashOf, readPasses, verifyPass } from './pass.js'
import { channelBriefs } from '../stage2/channels.js'
import { PRESENCE_STATUS, presenceNames, resolvePresence } from '../stage2/presence.js'

/** 同一事件 + 同一来源指纹已持久化的尝试次数（旧记录缺少指纹时保守计入）。 */
function priorAttemptCount(passes, eventId, fingerprint) {
  let count = 0
  for (const pass of passes ?? []) {
    if (!verifyPass(pass).ok) continue
    for (const item of Array.isArray(pass.excluded) ? pass.excluded : []) {
      if (item?.eventId !== eventId) continue
      const recorded = recordedFingerprint(item)
      if (recorded === null || recorded === fingerprint) count += 1
    }
  }
  return count
}

const activeIdsOf = (events) => {
  const status = new Map(events.map(event => [event.id, event.status ?? 'committed']))
  for (const event of events) if (event.kind === 'retract') status.set(event.supersedes, 'retracted')
  return new Set(events.filter(event => event.kind !== 'retract' && status.get(event.id) === 'committed').map(event => event.id))
}

function knownLinesFrom(facts = [], cast = [], limit = 24) {
  const lines = []
  const nameOf = id => cast.find(card => card.id === id)?.name ?? id
  for (const fact of facts) {
    const known = (fact.knownBy ?? []).filter(entry => ['witnessed', 'told'].includes(entry.source)).map(entry => `${nameOf(entry.cardId)}已知`)
    const unknown = (fact.secretFrom ?? []).map(id => `${nameOf(id)}不知道`)
    const tags = [...known, ...unknown]
    if (tags.length === 0) continue
    lines.push(`${fact.proposition}（${tags.join('；')}）`)
    if (lines.length >= limit) break
  }
  return lines
}

function presenceInfoOf(event, cast) {
  const scene = event?.evidence?.communication?.request?.scene
  // Stage 2：四态 presence 是唯一在场依据；unlisted/unconfirmed 不能回退到
  // event.actors 推断“在场”，none 才是真的无人。旧请求没有 presence 时保持原逻辑。
  if (scene?.presence && typeof scene.presence === 'object' && !Array.isArray(scene.presence)) {
    const presence = resolvePresence({ scene, confirmed: true, source: scene.presence.source ?? 'legacy' })
    return {
      present: presence.status === PRESENCE_STATUS.LISTED ? presenceNames(presence) : [],
      presenceStatus: presence.status,
    }
  }
  const present = scene?.present
  if (Array.isArray(present) && present.length > 0) return { present, presenceStatus: 'legacy' }
  return {
    present: (event.actors ?? []).map(id => cast.find(card => card.id === id)?.name ?? id),
    presenceStatus: 'legacy',
  }
}

/**
 * @param {object} input
 * @param {(req:{system:string,user:string,maxTokens:number})=>Promise<object>} input.call
 */
export async function runSemanticPass({
  storyDir,
  storyId,
  events,
  passes,
  cast = [],
  aliases = [],
  facts = [],
  channels = [],
  query = '',
  nativeEvents = [],
  call,
  config = semanticConfig(),
  triggerKind = null,
  triggerDetail = null,
  windowOnly = false,
  windowEvents = null,
  revalidate = null,
  now = Date.now(),
  persist = true,
  signal,
}) {
  signal?.throwIfAborted()
  // 自动调度会冻结窗口（windowEvents）；手动/同步路径仍由 planBatch 现算。
  const frozen = Array.isArray(windowEvents) && windowEvents.length > 0
  const plan = frozen
    ? { due: true, kind: triggerKind ?? 'window', reason: triggerDetail ?? 'frozen-window', window: windowEvents, pending: windowEvents.length }
    : planBatch({ events, passes, config, query, facts, cast, allowTriggers: !windowOnly, nativeEvents })
  const forced = triggerKind !== null
  if (!plan.due && !forced) return { status: 'skipped', reason: plan.reason, plan }
  // Explicit manual replay can revisit covered turns, but only while they are active.
  const windowTurns = frozen
    ? windowEvents
    : (triggerKind === 'manual'
      // 手动整理优先偿还最早的可处理欠账；deferred-unverifiable 的轮次不挤占窗口，
      // 只有正常欠账清空后才显式重试它们（单次手动批次仍然有界）。
      // 没有欠账时才允许回放最近已覆盖的活跃轮次。
      ? (() => {
          const limit = config.maxTurnsPerBatch ?? config.every
          const normal = coverageState(events, passes, { nativeEvents })
          if (normal.pending.length > 0) return normal.pending.slice(0, limit)
          const deferredOnly = coverageState(events, passes, { nativeEvents, excludedRetryLimit: Infinity }).pending
          if (deferredOnly.length > 0) return deferredOnly.slice(0, limit)
          return pendingTurns(events, []).slice(-config.every)
        })()
      : plan.window)
  if (!windowTurns || windowTurns.length === 0) return { status: 'skipped', reason: 'empty-window', plan }

  const castMap = new Map(cast.map(card => [card.id, card]))
  const batch = new Map()
  const excluded = []
  // A03：历史尝试以磁盘批次日志为准（真实重试编号/尝试次数必须包含此前已落盘记录）。
  let history = passes ?? []
  try {
    const onDisk = readPasses(storyDir)
    if (onDisk.length >= history.length) history = onDisk
  } catch {}
  for (const event of windowTurns) {
    const resolved = resolveEventText(event, { nativeEvents })
    const binding = verifyBinding(event)
    const fingerprint = eventSourceFingerprint(event, { nativeEvents })
    const turnSeq = event.evidence?.communication?.request?.turn ?? null
    const exclude = (tier, reason) => {
      excluded.push({
        eventId: event.id, seq: event.seq, turnSeq, tier, reason, fingerprint,
        attempt: priorAttemptCount(history, event.id, fingerprint) + 1,
      })
    }
    if (resolved.tier === 'excerpt-only' || !resolved.verified) {
      exclude(resolved.tier, resolved.reason)
      continue
    }
    if (!binding.ok) {
      exclude(resolved.tier, `binding-${binding.reason}`)
      continue
    }
    const presence = presenceInfoOf(event, cast)
    batch.set(event.id, {
      event,
      resolved,
      present: presence.present,
      presenceStatus: presence.presenceStatus,
      turnSeq,
      location: event.location ?? event.evidence?.communication?.request?.scene?.location ?? '',
      time: event.evidence?.communication?.request?.scene?.time ?? '',
    })
  }
  if (batch.size === 0) {
    // A03：全排除窗口也必须持久化一次完整尝试记录（append-only，不推进覆盖，
    // 不占用模型调用 batchId/call 目录）。调度器从该记录统计同指纹尝试次数，
    // 达上限后把事件归为 deferred-unverifiable，让出窗口给后续正常事件。
    const orderedExcluded = [...excluded].sort((a, b) => Number(a.seq) - Number(b.seq))
    const fromSeq = Math.min(...orderedExcluded.map(item => Number(item.seq)))
    const toSeq = Math.max(...orderedExcluded.map(item => Number(item.seq)))
    const trigger = { kind: triggerKind ?? plan.kind, detail: triggerDetail ?? plan.detail ?? plan.reason ?? null }
    // 尝试键区分"同窗口同指纹的第 N 次尝试"：append-only 保留每次记录，且调度器
    // 结算/重启恢复时可以据此判断某条 excluded 记录是否已经结算过，避免把显式
    // 有限重试误判成"崩溃前已落盘"的同一尝试。
    const attemptKey = `excluded-${fromSeq}-${toSeq}-${hashOf(orderedExcluded.map(item => `${item.eventId}:${item.fingerprint}`).join('|')).slice(0, 8)}`
    const priorExcludedAttempts = history.filter(pass => pass?.status === 'excluded' && typeof pass?.attemptId === 'string' && (pass.attemptId === attemptKey || pass.attemptId.startsWith(`${attemptKey}-a`))).length
    const attempt = appendPass(storyDir, {
      storyId,
      batchId: null,
      attemptId: `${attemptKey}-a${priorExcludedAttempts + 1}`,
      window: {
        fromSeq, toSeq, eventIds: [],
        turnSeqs: orderedExcluded.map(item => item.turnSeq),
        attemptedEventIds: orderedExcluded.map(item => item.eventId),
      },
      trigger,
      excluded: orderedExcluded,
      status: 'excluded',
      outcome: 'no-verifiable-full-text',
      attemptedAt: now,
      timing: { startedAt: now, finishedAt: now, durationMs: 0 },
      prompt: null, model: null, usage: null, finish: null,
      counts: { candidates: 0, accepted: 0, beliefs: 0, undecided: 0, rejected: 0 },
      candidates: [],
      decisions: { accepted: [], beliefs: [], undecided: [], rejected: [] },
    })
    return { status: 'excluded', reason: 'no-verifiable-full-text', pass: attempt, plan, excluded: orderedExcluded }
  }

  const ordered = [...batch.values()].sort((a, b) => a.event.seq - b.event.seq)
  const fromSeq = ordered[0].event.seq
  const toSeq = ordered.at(-1).event.seq
  const trigger = { kind: triggerKind ?? plan.kind, detail: triggerDetail ?? plan.detail ?? plan.reason ?? null }
  // A03：同 story/from/to/trigger 的重放/重试使用独立 attempt 后缀，保留历史
  // prompt/response 与 pass 的一一对应，不覆盖此前审计材料。
  const baseBatchId = batchIdFor({ storyId, fromSeq, toSeq, trigger: trigger.kind })
  const priorCalls = history.filter(pass => {
    const id = pass?.batchId
    if (typeof id !== 'string') return false
    if (!(id === baseBatchId || id.startsWith(`${baseBatchId}-a`))) return false
    return (pass.status ?? 'ran') !== 'excluded'
  }).length
  const batchId = batchIdFor({ storyId, fromSeq, toSeq, trigger: trigger.kind, attempt: priorCalls + 1 })
  // A03/A01：channels 归一。原始 state 交门禁做 channel-receipt 复验；提示词只用 briefs。
  const channelState = Array.isArray(channels) ? { channels } : (channels && typeof channels === 'object' ? channels : null)
  const channelRows = Array.isArray(channels) ? channels : (channelState ? channelBriefs(channelState, { limit: 24 }) : [])
  const request = buildBatchRequest({
    storyId,
    batchId,
    trigger,
    window: { fromSeq, toSeq },
    cast,
    aliases,
    knownLines: knownLinesFrom(facts, cast),
    channels: channelRows,
    nowSeq: toSeq,
    events: ordered.map(item => ({
      eventId: item.event.id,
      seq: item.event.seq,
      turnSeq: item.turnSeq,
      present: item.present,
      presenceStatus: item.presenceStatus,
      location: item.location,
      time: item.time,
      tier: item.resolved.tier,
      text: item.resolved.text,
    })),
  })

  const dir = join(storyDir, CALL_DIR, batchId)
  if (persist) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'prompt.json'), JSON.stringify({ protocol: SEMANTIC_PROTOCOL, batchId, system: request.system, user: request.user, meta: request.meta }, null, 2), 'utf8')
    writeFileSync(join(dir, 'batch.json'), JSON.stringify({
      batchId, storyId, trigger, fromSeq, toSeq,
      events: ordered.map(item => ({ eventId: item.event.id, seq: item.event.seq, turnSeq: item.turnSeq, tier: item.resolved.tier, chars: item.resolved.chars, textHash: item.resolved.textHash })),
      excluded,
    }, null, 2), 'utf8')
  }

  const startedAt = Date.now()
  const result = await call({ system: request.system, user: request.user, maxTokens: config.maxTokens ?? 1600, signal })
  signal?.throwIfAborted()
  const finishedAt = Date.now()
  const base = {
    storyId,
    batchId,
    window: { fromSeq, toSeq, eventIds: ordered.map(item => item.event.id), turnSeqs: ordered.map(item => item.turnSeq) },
    trigger,
    excluded,
    prompt: { hash: hashOf(request.user), chars: request.user.length, protocol: SEMANTIC_PROTOCOL },
    model: { provider: result.provider ?? 'http', model: result.model ?? null, requested: config.requestedModel ?? config.model ?? null, reasoning: config.reasoningEffort ?? config.reasoning ?? null },
    usage: result.usage ?? null,
    timing: { startedAt, finishedAt, durationMs: finishedAt - startedAt, modelMs: result.durationMs ?? null },
  }

  if (persist) writeFileSync(join(dir, 'response.json'), JSON.stringify({ status: result.status, finish: result.finish, model: result.model, usage: result.usage, error: result.error, raw: result.raw ?? result.text }, null, 2), 'utf8')

  // max-tokens 的正文可能恰好含有可解析的半个 JSON；它仍不是完整回答，
  // 必须按失败留痕，不能把截断输出里的部分候选当成已整理结果。
  const finishKind = result.finish && typeof result.finish === 'object' ? result.finish.kind : result.finish
  const truncated = finishKind === 'max-tokens'
  // 只有明确的正常结束才是完整输出。缺少 finish 的旧调用桩按兼容处理，
  // 但显式 error/aborted/tool-calls 等非正常终态即使正文可解析也不能提交为 ran。
  const cleanTerminal = finishKind === undefined || finishKind === null || finishKind === '' || finishKind === 'stop' || finishKind === 'completed'
  const terminalFailure = truncated ? 'incomplete-output:max-tokens' : (cleanTerminal ? null : `incomplete-output:${String(finishKind)}`)
  if (!result.ok || terminalFailure) {
    const rawError = String(result.error ?? '')
    const error = truncated
      ? (rawError && !/incomplete-output|max-tokens/.test(rawError) ? `incomplete-output:max-tokens:${rawError}` : (rawError || 'incomplete-output:max-tokens'))
      : (rawError || terminalFailure || 'model-call-failed')
    const failed = appendPass(storyDir, {
      ...base,
      status: 'failed',
      error,
      finish: result.finish ?? null,
      counts: { candidates: 0, accepted: 0, beliefs: 0, undecided: 0, rejected: 0 },
      candidates: [], decisions: { accepted: [], beliefs: [], undecided: [], rejected: [] },
    })
    return { status: 'failed', reason: failed.error, pass: failed, plan, excluded }
  }

  // 模型返回后、写批次前，由调度器复核账本：撤回、漂移、窗口失效一律不落采纳。
  // 复核失败仍会写一条 stale 记录（含 prompt 与用量），保证"花掉的调用"有据可查。
  let revalidation = null
  if (typeof revalidate === 'function') {
    try { revalidation = await revalidate() } catch (error) { revalidation = { ok: false, reason: `revalidate-crashed:${String(error?.message ?? error)}` } }
    signal?.throwIfAborted()
    if (revalidation && revalidation.ok === false) {
      const stale = appendPass(storyDir, {
        ...base,
        status: 'stale',
        error: revalidation.reason,
        revalidation,
        finish: result.finish ?? null,
        counts: { candidates: 0, accepted: 0, beliefs: 0, undecided: 0, rejected: 0 },
        candidates: [], decisions: { accepted: [], beliefs: [], undecided: [], rejected: [] },
      })
      return { status: 'stale', reason: revalidation.reason, pass: stale, plan, excluded, revalidation }
    }
  }

  const parsed = extractJson(result.text)
  if (!parsed.ok) {
    const failed = appendPass(storyDir, {
      ...base,
      status: 'failed',
      error: parsed.reason,
      counts: { candidates: 0, accepted: 0, beliefs: 0, undecided: 0, rejected: 0 },
      candidates: [], decisions: { accepted: [], beliefs: [], undecided: [], rejected: [] },
    })
    return { status: 'failed', reason: parsed.reason, pass: failed, plan, excluded }
  }
  const normalized = normalizeResponse(parsed.value)
  if (!normalized.ok) {
    const failed = appendPass(storyDir, { ...base, status: 'failed', error: normalized.reason, counts: { candidates: 0, accepted: 0, beliefs: 0, undecided: 0, rejected: 0 }, candidates: [], decisions: { accepted: [], beliefs: [], undecided: [], rejected: [] } })
    return { status: 'failed', reason: normalized.reason, pass: failed, plan, excluded }
  }

  const gated = gateCandidates({ candidates: normalized.candidates, batch, cast: castMap, aliases, activeIds: activeIdsOf(events), channels: channelState })
  const pass = appendPass(storyDir, {
    ...base,
    status: 'ran',
    finish: result.finish ?? null,
    shapeProblems: normalized.problems,
    notes: normalized.notes,
    counts: {
      candidates: normalized.candidates.length,
      accepted: gated.accepted.length,
      beliefs: gated.beliefs.length,
      undecided: gated.undecided.length,
      rejected: gated.rejected.length,
    },
    candidates: normalized.candidates,
    decisions: gated,
  })
  return { status: 'ran', pass, plan, excluded, summary: pass.counts }
}
