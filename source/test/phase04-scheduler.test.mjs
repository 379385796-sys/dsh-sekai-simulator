import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeBoundEvent, authorFactEvent, CARDS } from '../../probes/lib/bound.mjs'
import { runSemanticPass } from '../semantic/runner.js'
import { appendPass, CALL_DIR, readPasses, readPassLog } from '../semantic/pass.js'
import { coverageState, pendingTurns, eventSourceFingerprint, EXCLUDED_RETRY_LIMIT } from '../semantic/scheduler.js'
import { SemanticAutopilot, emptyQueue, readQueue } from '../semantic/autopilot.js'
import { readLedger } from '../store.js'

// Phase 04 / A03：全排除窗口持久尝试、deferred 恢复、旧队列/旧 pass 兼容与手动整理边界。
const STORY = 'phase04-scheduler'
const QUOTE = '明天改走东侧路线，通知码是石径九。'

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'sekai-p4-sched-'))
  const events = [authorFactEvent({ storyId: STORY, proposition: QUOTE, secretFrom: ['ye'], seq: 1 })]
  const flush = () => writeFileSync(join(dir, 'ledger.jsonl'), events.map(event => JSON.stringify(event)).join('\n') + '\n', 'utf8')
  flush()
  const originalHash = new Map()
  const addTurn = (index, { corrupt = false } = {}) => {
    const { event } = makeBoundEvent({
      storyId: STORY, sessionId: 'session', seq: events.length + 1, turn: index + 1,
      body: `许诚把地图摊开，指尖点在东侧：“${QUOTE}”叶宁点头。第 ${index + 1} 次。`,
      present: ['许诚', '叶宁'], scene: { time: '傍晚', location: '测绘站', sound: '安静' },
    })
    originalHash.set(event.id, event.evidence.textHash)
    if (corrupt) event.evidence.textHash = 'f'.repeat(64)
    events.push(event)
    flush()
    return event
  }
  const repair = event => {
    event.evidence.textHash = originalHash.get(event.id)
    flush()
  }
  return { dir, events, flush, addTurn, repair }
}

let count = 0
const noCall = async () => { throw new Error('全排除窗口不应调用模型') }
const emptyAnswer = async () => { count += 1; return { ok: true, status: 'host-model', finish: { kind: 'stop' }, text: JSON.stringify({ candidates: [] }) } }

test('A03-1 全排除窗口追加一次完整尝试记录：不推进覆盖、不占模型 batch、历史不可覆盖', async () => {
  const f = fixture()
  const bad1 = f.addTurn(0, { corrupt: true })
  const bad2 = f.addTurn(1, { corrupt: true })
  const now = 1_700_000_000_000
  const first = await runSemanticPass({
    storyDir: f.dir, storyId: STORY, events: f.events, passes: [], cast: CARDS,
    windowEvents: [bad1, bad2], triggerKind: 'manual', triggerDetail: 'p4-all-excluded',
    call: noCall, now,
  })
  assert.equal(first.status, 'excluded')
  assert.equal(first.reason, 'no-verifiable-full-text')
  const log1 = readPassLog(f.dir)
  assert.equal(log1.passes.length, 1)
  const rec = log1.passes[0]
  assert.equal(rec.status, 'excluded')
  assert.equal(rec.outcome, 'no-verifiable-full-text')
  assert.equal(rec.batchId, null, '全排除尝试不占用模型 batchId')
  assert.equal(rec.prompt, null)
  assert.equal(rec.model, null)
  assert.deepEqual(rec.window.eventIds, [], 'eventIds 为空不得被当作区间覆盖')
  assert.deepEqual(rec.window.attemptedEventIds, [bad1.id, bad2.id])
  assert.equal(rec.attemptedAt, now)
  assert.equal(rec.trigger.kind, 'manual')
  assert.equal(rec.trigger.detail, 'p4-all-excluded')
  assert.deepEqual(rec.counts, { candidates: 0, accepted: 0, beliefs: 0, undecided: 0, rejected: 0 })
  assert.equal(rec.excluded.length, 2)
  for (const [i, event] of [bad1, bad2].entries()) {
    const item = rec.excluded[i]
    assert.equal(item.eventId, event.id)
    assert.equal(item.seq, event.seq)
    assert.equal(item.tier, 'excerpt-only')
    assert.equal(item.reason, 'full-text-unavailable')
    assert.match(item.fingerprint, /^[0-9a-f]{64}$/)
    assert.equal(item.fingerprint, eventSourceFingerprint(event, { nativeEvents: [] }))
    assert.equal(item.attempt, 1)
    assert.ok(Number.isInteger(item.turnSeq) && item.turnSeq > 0)
  }
  // 全排除记录不推进覆盖：两轮仍暂时不可用（attempt 1 < 上限），水位保持 0。
  const cov1 = coverageState(f.events, readPasses(f.dir), {})
  assert.equal(cov1.coveredIds.size, 0)
  assert.equal(cov1.coveredSeq, 0)
  assert.equal(cov1.pending.length, 2)
  assert.equal(cov1.states.get(bad1.id), 'temporarily-unavailable')
  assert.equal(cov1.states.get(bad2.id), 'temporarily-unavailable')

  // 第二次全排除是追加而非覆盖：首次记录字节保持不变，attempt 递增为 2。
  const firstBytes = readFileSync(join(f.dir, 'semantic-passes.jsonl'), 'utf8')
  const second = await runSemanticPass({
    storyDir: f.dir, storyId: STORY, events: f.events, passes: readPasses(f.dir), cast: CARDS,
    windowEvents: [bad1, bad2], triggerKind: 'manual', triggerDetail: 'p4-all-excluded',
    call: noCall, now: now + 1,
  })
  assert.equal(second.status, 'excluded')
  const log2 = readPassLog(f.dir)
  assert.equal(log2.passes.length, 2)
  assert.equal(readFileSync(join(f.dir, 'semantic-passes.jsonl'), 'utf8').startsWith(firstBytes), true, 'append-only：历史审计记录不得被覆盖')
  assert.deepEqual(log2.passes[1].excluded.map(item => item.attempt), [2, 2])
  // 尝试键=窗口+指纹+尝试序号：每次尝试独立标识，追加写入不覆盖旧记录。
  assert.match(log2.passes[0].attemptId, /^excluded-2-3-[0-9a-f]{8}-a1$/)
  assert.match(log2.passes[1].attemptId, /^excluded-2-3-[0-9a-f]{8}-a2$/)
  assert.notEqual(log2.passes[1].attemptId, log2.passes[0].attemptId)

  // 同指纹达到 EXCLUDED_RETRY_LIMIT 后归为 deferred-unverifiable，并提供 attempt 编号上限语义。
  assert.equal(EXCLUDED_RETRY_LIMIT, 2)
  const cov2 = coverageState(f.events, readPasses(f.dir), {})
  assert.equal(cov2.pending.length, 0)
  assert.deepEqual(cov2.deferred.map(event => event.id), [bad1.id, bad2.id])
  assert.equal(cov2.states.get(bad1.id), 'deferred-unverifiable')
  assert.equal(cov2.exclusion.get(bad1.id).count, 2)
})

test('A03-2 永久坏项达到重试上限让出窗口，后续正常事件照常整理且不被坏项预算阻塞', async () => {
  const f = fixture()
  const bad1 = f.addTurn(0, { corrupt: true })
  const bad2 = f.addTurn(1, { corrupt: true })
  const good1 = f.addTurn(2)
  const good2 = f.addTurn(3)
  const base = { storyDir: f.dir, storyId: STORY, events: f.events, cast: CARDS, triggerKind: 'manual' }
  for (let attempt = 0; attempt < EXCLUDED_RETRY_LIMIT; attempt += 1) {
    const excluded = await runSemanticPass({ ...base, passes: readPasses(f.dir), windowEvents: [bad1, bad2], call: noCall })
    assert.equal(excluded.status, 'excluded')
  }
  const before = coverageState(f.events, readPasses(f.dir), {})
  assert.deepEqual(before.pending.map(event => event.id), [good1.id, good2.id], 'deferred 坏项不再占据正常待整理窗口')
  assert.deepEqual(before.deferred.map(event => event.id), [bad1.id, bad2.id])

  count = 0
  const result = await runSemanticPass({ ...base, passes: readPasses(f.dir), call: emptyAnswer })
  assert.equal(result.status, 'ran')
  assert.equal(count, 1)
  assert.deepEqual(result.pass.window.eventIds, [good1.id, good2.id])
  assert.equal(result.pass.excluded.length, 0)
  const after = coverageState(f.events, readPasses(f.dir), {})
  assert.equal(after.states.get(good1.id), 'completed')
  assert.equal(after.states.get(good2.id), 'completed')
  assert.equal(after.coveredSeq, good2.seq, '只有正常批次推进覆盖水位')
  assert.deepEqual(after.deferred.map(event => event.id), [bad1.id, bad2.id])

  // 新到达的正常事件仍进入 pending，不被坏项计数挡住。
  const good3 = f.addTurn(4)
  assert.deepEqual(pendingTurns(f.events, readPasses(f.dir), {}).map(event => event.id), [good3.id])
})

test('A03-3 新证据改变来源指纹后，deferred 轮次有限恢复并可完成覆盖', async () => {
  const f = fixture()
  const bad = f.addTurn(0, { corrupt: true })
  const good = f.addTurn(1)
  const base = { storyDir: f.dir, storyId: STORY, events: f.events, cast: CARDS, triggerKind: 'manual' }
  for (let attempt = 0; attempt < EXCLUDED_RETRY_LIMIT; attempt += 1) {
    await runSemanticPass({ ...base, passes: readPasses(f.dir), windowEvents: [bad], call: noCall })
  }
  let cov = coverageState(f.events, readPasses(f.dir), {})
  assert.equal(cov.states.get(bad.id), 'deferred-unverifiable')
  assert.deepEqual(cov.pending.map(event => event.id), [good.id])

  // 迟到原生消息/绑定恢复使来源指纹变化：旧指纹的两次失败不阻塞新证据。
  const oldFingerprint = eventSourceFingerprint(bad, { nativeEvents: [] })
  // 先换成一个新的不可用指纹（来源内容变了但仍缺全文），验证新指纹从 1 重新计数。
  bad.evidence.textHash = 'e'.repeat(64)
  f.flush()
  const newFingerprint = eventSourceFingerprint(bad, { nativeEvents: [] })
  assert.notEqual(newFingerprint, oldFingerprint)
  cov = coverageState(f.events, readPasses(f.dir), {})
  assert.equal(cov.deferred.length, 0)
  assert.ok(cov.pending.some(event => event.id === bad.id))
  assert.equal(cov.states.get(bad.id), 'temporarily-unavailable', '新指纹只重置为暂时不可用，保留一次有界计数的语义')
  assert.equal(cov.exclusion.get(bad.id).effectiveCount, 0)

  // 新指纹下第一次全排除只计 1 次，不会立刻 deferred。
  const retried = await runSemanticPass({ ...base, passes: readPasses(f.dir), windowEvents: [bad], call: noCall })
  assert.equal(retried.status, 'excluded')
  assert.equal(retried.pass.excluded[0].attempt, 1)
  cov = coverageState(f.events, readPasses(f.dir), {})
  assert.equal(cov.states.get(bad.id), 'temporarily-unavailable')
  assert.equal(cov.deferred.length, 0)

  // 证据可用后正常模型批次完成覆盖。
  f.repair(bad)
  count = 0
  const done = await runSemanticPass({ ...base, passes: readPasses(f.dir), windowEvents: [bad], call: emptyAnswer })
  assert.equal(done.status, 'ran')
  assert.equal(count, 1)
  assert.deepEqual(done.pass.window.eventIds, [bad.id])
  cov = coverageState(f.events, readPasses(f.dir), {})
  assert.equal(cov.states.get(bad.id), 'completed')
  assert.equal(cov.deferred.length, 0)
  assert.deepEqual(cov.pending.map(event => event.id), [good.id])
})

test('A03-4 手动整理先偿还正常欠账，不被 deferred 队头阻塞；无欠账时才显式有界重试 deferred', async () => {
  const f = fixture()
  const bad = f.addTurn(0, { corrupt: true })
  const good = f.addTurn(1)
  const base = { storyDir: f.dir, storyId: STORY, events: f.events, cast: CARDS, triggerKind: 'manual' }
  for (let attempt = 0; attempt < EXCLUDED_RETRY_LIMIT; attempt += 1) {
    await runSemanticPass({ ...base, passes: readPasses(f.dir), windowEvents: [bad], call: noCall })
  }
  assert.deepEqual(pendingTurns(f.events, readPasses(f.dir), {}).map(event => event.id), [good.id])

  // 仍有正常欠账时，手动批次只处理 good，不调用模型重试 deferred 的 bad。
  count = 0
  const first = await runSemanticPass({ ...base, passes: readPasses(f.dir), call: emptyAnswer })
  assert.equal(first.status, 'ran')
  assert.equal(count, 1)
  assert.deepEqual(first.pass.window.eventIds, [good.id])

  // 正常欠账清空后，手动整理才显式重试 deferred（单批有界，不因 Infinity 队列头阻塞）。
  const second = await runSemanticPass({ ...base, passes: readPasses(f.dir), call: noCall })
  assert.equal(second.status, 'excluded')
  assert.deepEqual(second.pass.window.attemptedEventIds, [bad.id])
  const cov = coverageState(f.events, readPasses(f.dir), {})
  assert.equal(cov.pending.length, 0)
  assert.deepEqual(cov.deferred.map(event => event.id), [bad.id])
  // 第三晚之后手动再试仍是有界的一次排除，不抛错、不推进覆盖。
  const third = await runSemanticPass({ ...base, passes: readPasses(f.dir), call: noCall })
  assert.equal(third.status, 'excluded')
  assert.equal(third.pass.window.attemptedEventIds.length, 1)
  assert.equal(coverageState(f.events, readPasses(f.dir), {}).coveredIds.size, 1)
})

test('A03-5 旧 pass 真正缺 eventIds 时仅按区间扣除明确排除项；eventIds=[]/null 不得当全量覆盖；旧队列缺字段保持 undefined', () => {
  // 旧原始 pass：window 真正没有 eventIds 字段，区间内有 1 个明确 excluded。
  const legacy = fixture()
  const bad = legacy.addTurn(0, { corrupt: true })
  const good = legacy.addTurn(1)
  appendPass(legacy.dir, {
    storyId: STORY, batchId: 'legacy-raw-1',
    window: { fromSeq: bad.seq, toSeq: good.seq },
    excluded: [{ eventId: bad.id, seq: bad.seq, tier: 'excerpt-only', reason: 'full-text-unavailable', fingerprint: eventSourceFingerprint(bad, { nativeEvents: [] }), attempt: 1 }],
    status: 'ran',
    counts: { candidates: 0, accepted: 0, beliefs: 0, undecided: 0, rejected: 0 },
    candidates: [], decisions: { accepted: [], beliefs: [], undecided: [], rejected: [] },
  })
  const rawLine = readFileSync(join(legacy.dir, 'semantic-passes.jsonl'), 'utf8')
  assert.equal(rawLine.includes('"eventIds"'), false, 'legacy fixture must truly omit eventIds')
  const cov = coverageState(legacy.events, readPasses(legacy.dir), {})
  assert.equal(cov.states.get(good.id), 'completed', '旧 pass 区间是唯一历史完成证据，可覆盖未排除的轮次')
  assert.equal(cov.states.get(bad.id), 'temporarily-unavailable', '旧 pass 明确排除的轮次不得被区间全量覆盖')
  assert.equal(cov.coveredIds.has(bad.id), false)

  for (const eventIds of [[], null]) {
    const f = fixture()
    const t1 = f.addTurn(0)
    const t2 = f.addTurn(1)
    // 显式空列表与 null 是"字段存在但无效/为空"，不能退化为旧版区间覆盖。
    appendPass(f.dir, { storyId: STORY, batchId: `bad-${String(eventIds)}`, window: { fromSeq: t1.seq, toSeq: t2.seq, eventIds }, status: 'ran', excluded: [], counts: { candidates: 0, accepted: 0, beliefs: 0, undecided: 0, rejected: 0 }, candidates: [], decisions: { accepted: [], beliefs: [], undecided: [], rejected: [] } })
    const line = readFileSync(join(f.dir, 'semantic-passes.jsonl'), 'utf8')
    assert.equal(line.includes('"eventIds"'), true)
    const c = coverageState(f.events, readPasses(f.dir), {})
    assert.equal(c.coveredIds.size, 0, `eventIds=${JSON.stringify(eventIds)} 不得当作全量覆盖`)
    assert.equal(c.pending.length, 2)
    assert.equal(c.states.get(t1.id), 'pending')
    assert.equal(c.states.get(t2.id), 'pending')
  }

  // 旧队列 JSON 真正缺少新增四个字段：readQueue 保持 undefined，而不是 spread 成 null。
  const qdir = mkdtempSync(join(tmpdir(), 'sekai-p4-oldq-'))
  const oldQueue = {
    schema: 'sekai-semantic-queue/1', storyId: STORY, revision: 1, watermarkSeq: 0, jobs: [],
    failureStreak: 2, batchStartSeq: 1, batchStartedAt: 0, lastAttemptAt: 0,
    stats: { scheduled: 0, ran: 0, failed: 2, stale: 0, skippedDuplicate: 0, interrupted: 0 }, updatedAt: 0,
  }
  writeFileSync(join(qdir, 'semantic-queue.json'), JSON.stringify(oldQueue), 'utf8')
  const loaded = readQueue(qdir)
  for (const field of ['failureFrontierSeq', 'failureDigest', 'adaptiveFrontierSeq', 'adaptiveDigest']) {
    assert.equal(loaded[field], undefined, `legacy queue field ${field} must stay undefined`)
    assert.equal(Object.prototype.hasOwnProperty.call(oldQueue, field), false)
  }
  assert.equal(loaded.failureStreak, 2)
  // 新队列默认形状显式写 null；两者在乘积更新后可由 JSON 区分。
  const fresh = emptyQueue(STORY)
  for (const field of ['failureFrontierSeq', 'failureDigest', 'adaptiveFrontierSeq', 'adaptiveDigest']) {
    assert.equal(fresh[field], null)
    assert.equal(Object.prototype.hasOwnProperty.call(fresh, field), true)
  }
})

test('A03-6 调度器排除结果不消耗失败预算、不设退避，坏项 deferred 后后续正常事件仍可自动完成', async () => {
  const f = fixture()
  f.addTurn(0, { corrupt: true })
  const bad2 = f.addTurn(1, { corrupt: true })
  const host = {
    listStoryIds: () => [STORY],
    storyDir: () => f.dir,
    readLedger,
    cast: () => CARDS.map(card => ({ id: card.id, name: card.name })),
    knowledgeFacts: () => [],
    semanticDefaults: () => ({ every: 2 }),
    idleGraceMs: () => 0,
    storyForSession: () => STORY,
    runPass: async args => runSemanticPass({
      storyDir: f.dir, storyId: STORY, events: readLedger(f.dir).events, passes: readPasses(f.dir),
      cast: CARDS, windowEvents: args.windowEvents, triggerKind: args.triggerKind,
      triggerDetail: args.triggerDetail,
      call: async () => ({ ok: true, status: 'host-model', finish: { kind: 'stop' }, text: JSON.stringify({ candidates: [] }) }),
      revalidate: args.revalidate,
    }),
  }
  const autopilot = new SemanticAutopilot({
    host,
    config: { every: 2, maxAttempts: 2, cooldownBaseMs: 0, cooldownMaxMs: 0, idleGraceMs: 0, batchAgeMs: 0, resumeDelayMs: 0 },
  })
  const settle = async () => {
    for (let i = 0; i < 12; i += 1) {
      await autopilot.drain()
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    await autopilot.drain()
  }
  try {
    assert.equal(autopilot.noteTurn(STORY, bad2).status, 'queued')
    await settle()
    const cov = coverageState(f.events, readPasses(f.dir), {})
    assert.deepEqual(cov.deferred.map(event => event.id).sort(), f.events.filter(event => event.kind === 'turn').map(event => event.id).sort())
    assert.equal(cov.pending.length, 0)
    let queue = readQueue(f.dir)
    assert.equal(queue.stats.excluded, 2, '两次全排除各记一次队列审计')
    assert.equal(queue.stats.failed ?? 0, 0)
    assert.equal(queue.stats.abandoned ?? 0, 0)
    assert.equal(queue.failureStreak, 0, '永久坏项不得消耗普通失败预算')
    assert.equal(queue.cooldownUntil ?? 0, 0, '排除结果不设失败退避')
    assert.equal(queue.jobs.at(-1).status, 'excluded')

    // 新到的正常事件在坏项已 deferred 后仍自动入队并完成覆盖。
    const good = f.addTurn(2)
    assert.equal(autopilot.enqueue(STORY, { kind: 'batch-window', windowOnly: true }).status, 'queued')
    await settle()
    queue = readQueue(f.dir)
    assert.equal(queue.stats.ran, 1)
    assert.equal(queue.stats.failed ?? 0, 0)
    assert.equal(queue.failureStreak, 0)
    const after = coverageState(f.events, readPasses(f.dir), {})
    assert.equal(after.states.get(good.id), 'completed')
    assert.equal(after.coveredSeq, good.seq)
    assert.equal(after.deferred.length, 2)
  } finally {
    autopilot.stop()
  }
})

test('A03-7 同一窗口重试的 batchId 使用独立 attempt 后缀，不覆盖既有 prompt/response 与历史 pass', async () => {
  const f = fixture()
  const good = f.addTurn(0)
  const base = { storyDir: f.dir, storyId: STORY, events: f.events, cast: CARDS, triggerKind: 'manual', windowEvents: [good] }
  count = 0
  const first = await runSemanticPass({ ...base, passes: [], call: emptyAnswer })
  assert.equal(first.status, 'ran')
  const firstBatch = first.pass.batchId
  const firstPrompt = readFileSync(join(f.dir, CALL_DIR, firstBatch, 'prompt.json'), 'utf8')
  const firstResponse = readFileSync(join(f.dir, CALL_DIR, firstBatch, 'response.json'), 'utf8')
  const firstLog = readFileSync(join(f.dir, 'semantic-passes.jsonl'), 'utf8')

  const second = await runSemanticPass({ ...base, passes: readPasses(f.dir), call: emptyAnswer })
  assert.equal(second.status, 'ran')
  assert.equal(count, 2)
  assert.equal(second.pass.batchId, `${firstBatch}-a2`, '同一 story/from/to/trigger 的第 2 次真实调用使用独立 attempt 后缀')
  assert.equal(readFileSync(join(f.dir, CALL_DIR, firstBatch, 'prompt.json'), 'utf8'), firstPrompt, '重试不得覆盖首次 prompt.json')
  assert.equal(readFileSync(join(f.dir, CALL_DIR, firstBatch, 'response.json'), 'utf8'), firstResponse, '重试不得覆盖首次 response.json')
  assert.equal(readFileSync(join(f.dir, 'semantic-passes.jsonl'), 'utf8').startsWith(firstLog), true, 'pass 只追加不覆盖')
  assert.equal(existsSync(join(f.dir, CALL_DIR, second.pass.batchId, 'prompt.json')), true)
  assert.equal(existsSync(join(f.dir, CALL_DIR, second.pass.batchId, 'response.json')), true)
  assert.equal(readPassLog(f.dir).passes.length, 2)

  const third = await runSemanticPass({ ...base, passes: readPasses(f.dir), call: emptyAnswer })
  assert.equal(third.pass.batchId, `${firstBatch}-a3`)
  assert.equal(readPassLog(f.dir).passes.length, 3)
})

test('A03-8 全排除记录已落盘但队列尚未结算时，恢复只结算一次且不重复调用模型', async () => {
  const f = fixture()
  const bad1 = f.addTurn(0, { corrupt: true })
  const bad2 = f.addTurn(1, { corrupt: true })
  const first = await runSemanticPass({
    storyDir: f.dir, storyId: STORY, events: f.events, passes: [], cast: CARDS,
    windowEvents: [bad1, bad2], triggerKind: 'manual', call: noCall,
  })
  assert.equal(first.status, 'excluded')
  const attemptId = first.pass.attemptId
  let calls = 0
  const host = {
    listStoryIds: () => [STORY],
    storyDir: () => f.dir,
    readLedger,
    cast: () => CARDS.map(card => ({ id: card.id, name: card.name })),
    knowledgeFacts: () => [],
    semanticDefaults: () => ({ every: 2 }),
    idleGraceMs: () => 0,
    storyForSession: () => STORY,
    runPass: async () => { calls += 1; throw new Error('已落盘的排除尝试不得再次调用模型') },
  }
  const autopilot = new SemanticAutopilot({
    host,
    config: { every: 2, maxAttempts: 2, cooldownBaseMs: 0, cooldownMaxMs: 0, idleGraceMs: 0, batchAgeMs: 0, resumeDelayMs: 0 },
  })
  try {
    // 模拟 appendPass 成功后、队列结算前崩溃：队列里只有新任务，没有上次尝试的记账。
    assert.equal(autopilot.enqueue(STORY, { kind: 'batch-window', windowOnly: true }).status, 'queued')
    for (let i = 0; i < 6; i += 1) { await autopilot.drain(); await new Promise(resolve => setTimeout(resolve, 5)) }
    assert.equal(calls, 0, '恢复路径不得重复调用模型')
    let queue = readQueue(f.dir)
    assert.equal(queue.jobs.at(-1).status, 'excluded')
    assert.equal(queue.stats.excluded, 1, '一次落盘只计一次排除审计')
    assert.equal(queue.stats.ran ?? 0, 0)
    assert.deepEqual(queue.jobs.at(-1).excludedAttemptIds, [attemptId])
    assert.equal(readPassLog(f.dir).passes.length, 1, '恢复不追加第二条记录')

    // 再次重启/恢复：已结算的 excluded 尝试不再产生第二次计数或新尝试。
    autopilot.recover(STORY)
    for (let i = 0; i < 6; i += 1) { await autopilot.drain(); await new Promise(resolve => setTimeout(resolve, 5)) }
    queue = readQueue(f.dir)
    assert.equal(calls, 0)
    assert.equal(queue.stats.excluded, 1)
    assert.equal(queue.jobs.at(-1).status, 'excluded')
    assert.equal(readPassLog(f.dir).passes.length, 1)
  } finally {
    autopilot.stop()
  }
})
