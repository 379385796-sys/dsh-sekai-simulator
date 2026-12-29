/**
 * 自动调度（Phase 5）纯函数/状态机测试。
 *
 * 这里不碰宿主、不发网络请求：用真实账本 + append-only 批次日志 + 假 runPass，
 * 验证"什么时候排队、什么时候不排、失败怎么办、重启怎么恢复"。
 * 原生宿主证据在 probes/scheduler-driver.mjs，不在这份测试里冒充。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, writeFileSync, readFileSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { makeBoundEvent, authorFactEvent, CARDS } from '../../probes/lib/bound.mjs'
import { readLedger, rebuildKnowledge } from '../store.js'
import { appendPass, readPasses, PASS_FILE } from '../semantic/pass.js'
import { pendingTurns } from '../semantic/scheduler.js'
import { SemanticAutopilot, readQueue, writeQueue, emptyQueue, syncQueueWatermark, windowDigest, windowValidity, QUEUE_FILE } from '../semantic/autopilot.js'
import { runSemanticPass } from '../semantic/runner.js'
import { semanticConfig } from '../semantic/scheduler.js'
import { installAutopilot } from '../index.js'

const CAST = CARDS.map(card => ({ id: card.id, name: card.name }))
const STORY = 's1'
const SESSION = 'session'
const NOW = 1_700_000_000_000

/** 在假时钟下逐步推进定时器并等待异步任务收敛，直到条件成立；不依赖真实墙钟。 */
async function advanceUntil(t, autopilot, predicate, { step = 1, maxTicks = 2000 } = {}) {
  for (let i = 0; i < maxTicks; i += 1) {
    await autopilot.drain()
    if (await predicate()) return true
    t.mock.timers.tick(step)
  }
  await autopilot.drain()
  return Boolean(await predicate())
}

/** 增量造账本：先只有作者事实，再一轮一轮加，模拟真实推进顺序。 */
function makeStory() {
  const dir = mkdtempSync(join(tmpdir(), 'sekai-auto-'))
  const events = [authorFactEvent({ storyId: STORY, proposition: '明天改走东侧路线，通知码是石径九。', secretFrom: ['ye', 'cheng'] })]
  const flush = () => writeFileSync(join(dir, 'ledger.jsonl'), events.map(event => JSON.stringify(event)).join('\n') + '\n', 'utf8')
  flush()
  return {
    dir,
    events,
    flush,
    addTurn(index, overrides = {}) {
      const { event } = makeBoundEvent({
        storyId: STORY, sessionId: SESSION, seq: events.length + 1, turn: index + 1,
        body: overrides.body ?? `许诚把地图摊开，指尖点在东侧：“明天改走东侧路线，通知码是石径九。”叶宁点头。第 ${index + 1} 次。`,
        present: ['许诚', '叶宁'],
        scene: { time: '傍晚', location: '测绘站', sound: '安静' },
      })
      events.push(event)
      flush()
      return event
    },
    retract(event) {
      events.push({ schema: 'sekai-ledger/1', id: `e-9${String(events.length).padStart(5, '0')}`, seq: events.length + 1, storyId: STORY, kind: 'retract', supersedes: event.id, authority: 'author', derivation: 'author-edit', status: 'committed', evidence: {} })
      flush()
    },
  }
}

function fakeHost({ dir, every = 3, runPass = null, idleGraceMs = 0, storyId = STORY, facts = [] }) {
  const calls = []
  return {
    calls,
    host: {
      listStoryIds: () => [storyId],
      storyDir: () => dir,
      readLedger,
      cast: () => CAST,
      knowledgeFacts: () => facts,
      semanticDefaults: () => ({ every }),
      idleGraceMs: () => idleGraceMs,
      storyForSession: id => (id === SESSION ? storyId : null),
      runPass: async args => {
        calls.push(args)
        if (runPass) return runPass(args)
        const fromSeq = args.windowEvents[0].seq
        const toSeq = args.windowEvents.at(-1).seq
        const batchId = `sp-${fromSeq}-${toSeq}-test`
        appendPass(dir, {
          storyId, batchId,
          window: { fromSeq, toSeq, eventIds: args.windowEvents.map(event => event.id) },
          trigger: { kind: args.triggerKind, detail: args.triggerDetail ?? null }, excluded: [],
          prompt: { hash: 'h', chars: 1, protocol: 'sekai-semantic/1' },
          model: { provider: 'fake', model: 'fake', requested: null }, usage: { totalTokens: 1 },
          timing: { startedAt: 1, finishedAt: 2, durationMs: 1 },
          status: 'ran', finish: 'stop', counts: { candidates: 1, accepted: 1, beliefs: 0, undecided: 0, rejected: 0 },
          candidates: [], decisions: { accepted: [], beliefs: [], undecided: [], rejected: [] },
        })
        return { status: 'ran', pass: { batchId, counts: { accepted: 1 } } }
      },
    },
  }
}

// M1：本文件保留 M0 的队列 / 幂等 / 失败预算 / 重启恢复 / idle-settle / author-ask 回归。
// 显式设 batchAgeMs=0（弹性策略退化为"够 every 轮就触发"），使这些用例不受新的
// 180s 年龄等待影响；M1 的 5–8 轮边界与年龄钟由 test/elastic.test.mjs 单独覆盖。
const makeAutopilot = (host, config = {}) => new SemanticAutopilot({ host, config: { every: 3, cooldownBaseMs: 40, maxAttempts: 2, resumeDelayMs: 0, idleGraceMs: 0, batchAgeMs: 0, ...config } })

test('调度：不满窗口不排队，够窗口才排队，且窗口不重复', async () => {
  const story = makeStory()
  const { host, calls } = fakeHost({ dir: story.dir, every: 3 })
  const autopilot = makeAutopilot(host)
  assert.equal(autopilot.noteTurn(STORY, story.addTurn(0)).status, 'not-due')
  assert.equal(autopilot.noteTurn(STORY, story.addTurn(1)).status, 'not-due')
  assert.equal(autopilot.noteTurn(STORY, story.addTurn(2)).status, 'queued')
  await autopilot.drain()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].windowEvents.length, 3)
  assert.equal(calls[0].triggerKind, 'batch-window')
  // 窗口已覆盖：再来一轮但不足下一个窗口，不产生新调用。
  assert.equal(autopilot.noteTurn(STORY, story.addTurn(3)).status, 'not-due')
  await autopilot.drain()
  assert.equal(calls.length, 1)
  assert.equal(readQueue(story.dir).watermarkSeq, 4)
})

test('调度：坏 seal 的 ran 批次不算已覆盖，不能推水位或跳过重跑', async () => {
  const story = makeStory()
  // 伪造一个覆盖 2..4 的 ran 记录：seal 与内容不匹配，deriveKnowledge 不会采信。
  writeFileSync(join(story.dir, PASS_FILE), JSON.stringify({
    version: 'sekai-semantic/1', batchId: 'forged-2-4', status: 'ran',
    window: { fromSeq: 2, toSeq: 4, eventIds: [] }, seal: '0'.repeat(64),
  }) + '\n', 'utf8')
  const { host, calls } = fakeHost({ dir: story.dir, every: 3 })
  const autopilot = makeAutopilot(host)
  assert.equal(autopilot.noteTurn(STORY, story.addTurn(0)).status, 'not-due')
  assert.equal(autopilot.noteTurn(STORY, story.addTurn(1)).status, 'not-due')
  const queued = autopilot.noteTurn(STORY, story.addTurn(2))
  assert.equal(queued.status, 'queued')
  assert.equal(readQueue(story.dir).watermarkSeq, 0)
  await autopilot.drain()
  assert.equal(calls.length, 1)
  assert.equal(readQueue(story.dir).watermarkSeq, 4)
})

test('调度：手动整理后同步既有队列水位，坏批次不推高水位且无队列不创建', () => {
  const story = makeStory()
  assert.equal(syncQueueWatermark(story.dir), null)
  assert.equal(existsSync(join(story.dir, QUEUE_FILE)), false)
  writeQueue(story.dir, emptyQueue(STORY))
  appendPass(story.dir, {
    storyId: STORY, batchId: 'manual-2-4', status: 'ran',
    window: { fromSeq: 2, toSeq: 4 }, trigger: { kind: 'manual', detail: null },
    decisions: { accepted: [], beliefs: [], undecided: [], rejected: [] },
  })
  const synced = syncQueueWatermark(story.dir)
  assert.equal(synced.watermarkSeq, 4)
  appendFileSync(join(story.dir, PASS_FILE), JSON.stringify({
    version: 'sekai-semantic/1', batchId: 'forged-2-9', status: 'ran',
    window: { fromSeq: 2, toSeq: 9, eventIds: [] }, seal: 'f'.repeat(64),
  }) + '\n', 'utf8')
  assert.equal(syncQueueWatermark(story.dir).watermarkSeq, 4)
})

test('调度：运行中重复触发返回 busy，不产生并发批次', async () => {
  const story = makeStory()
  let release
  const gate = new Promise(done => { release = done })
  const { host, calls } = fakeHost({ dir: story.dir, every: 3, runPass: async () => { await gate; return { status: 'ran', pass: { batchId: 'b1', counts: { accepted: 1 } } } } })
  const autopilot = makeAutopilot(host)
  story.addTurn(0); story.addTurn(1)
  assert.equal(autopilot.noteTurn(STORY, story.addTurn(2)).status, 'queued')
  // 模型调用挂起在 gate 上：noteTurn 同步返回时 runPass 已启动但尚未完成。
  assert.equal(calls.length, 1, '后台任务已启动但尚未完成')
  assert.equal(autopilot.snapshot(STORY).inflight, true)
  assert.equal(readQueue(story.dir).jobs.at(-1).status, 'running')
  assert.equal(autopilot.noteTurn(STORY, story.addTurn(3)).status, 'busy')
  assert.equal(calls.length, 1)
  release()
  await autopilot.drain()
})

test('MB-01: 失败不推进水位，同一待整理边界的预算耗尽后放弃，新轮次可重新尝试', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: NOW })
  const story = makeStory()
  const { host, calls } = fakeHost({ dir: story.dir, every: 3 })
  const originalRunPass = host.runPass
  let attempts = 0
  host.runPass = async args => {
    attempts += 1
    if (attempts < 4) return { status: 'failed', reason: 'model-call-failed' }
    return originalRunPass(args)
  }
  const autopilot = makeAutopilot(host, { cooldownBaseMs: 30, maxAttempts: 2 })
  story.addTurn(0); story.addTurn(1)
  autopilot.noteTurn(STORY, story.addTurn(2))
  await autopilot.drain()
  const afterFirst = readQueue(story.dir)
  assert.equal(afterFirst.jobs.at(-1).status, 'failed')
  assert.equal(afterFirst.jobs.at(-1).attempts, 1)
  assert.equal(afterFirst.failureStreak, 1)
  assert.equal(afterFirst.failureFrontierSeq, pendingTurns(readLedger(story.dir).events, readPasses(story.dir)).at(-1).seq)
  assert.equal(afterFirst.watermarkSeq, 0)
  assert.ok(afterFirst.cooldownUntil > 0)
  assert.equal(pendingTurns(readLedger(story.dir).events, readPasses(story.dir)).length, 3)
  // 冷却期内不再产生调用
  assert.equal(autopilot.enqueue(STORY, { kind: 'batch-window', windowOnly: true }).status, 'cooldown')
  t.mock.timers.tick(60)
  // 新轮次在冷却结束后到达：开启新一轮有界预算并复用同一窗口记录。
  const retry = autopilot.noteTurn(STORY, story.addTurn(3))
  assert.equal(retry.status, 'queued')
  await autopilot.drain()
  const afterSecond = readQueue(story.dir)
  const last = afterSecond.jobs.at(-1)
  // 新轮次从 frontier 之后开始，同一窗口记录获得新一轮的 attempts 预算。
  assert.equal(last.attempts, 1)
  assert.equal(last.status, 'failed')
  assert.equal(afterSecond.failureStreak, 1)
  assert.equal(afterSecond.failureFrontierSeq, pendingTurns(readLedger(story.dir).events, readPasses(story.dir)).at(-1).seq)
  assert.equal(attempts, 2)
  assert.equal(afterSecond.watermarkSeq, 0)
  // 同一 pending 边界内再失败一次即耗尽预算，不再自动（或手动）重跑。
  t.mock.timers.tick(60)
  assert.equal(autopilot.enqueue(STORY, { kind: 'batch-window', windowOnly: true }).status, 'queued')
  await autopilot.drain()
  assert.equal(attempts, 3)
  const afterThird = readQueue(story.dir)
  assert.equal(afterThird.jobs.at(-1).status, 'abandoned')
  assert.equal(afterThird.failureStreak, 2)
  t.mock.timers.tick(160)
  assert.equal(autopilot.enqueue(STORY, { kind: 'batch-window', windowOnly: true }).status, 'abandoned')
  assert.equal(attempts, 3)

  // 新轮次越过了失败边界：预算重新开启，下一次尝试可以成功，水位随实际覆盖推进。
  const recovered = autopilot.noteTurn(STORY, story.addTurn(4))
  assert.equal(recovered.status, 'queued')
  await autopilot.drain()
  assert.equal(attempts, 4)
  const afterFourth = readQueue(story.dir)
  assert.equal(afterFourth.jobs.at(-1).status, 'completed')
  assert.equal(afterFourth.failureStreak, 0)
  assert.equal(afterFourth.failureFrontierSeq, null)
  assert.ok(afterFourth.watermarkSeq > 0)
  assert.equal(readPasses(story.dir).at(-1).status, 'ran')
})

test('MB-01: 冷却中到达的新轮次在冷却结束后自动获得重试，不需要外部再次入队', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: NOW })
  const story = makeStory()
  const { host } = fakeHost({ dir: story.dir, every: 3 })
  const originalRunPass = host.runPass
  let attempts = 0
  host.runPass = async args => {
    attempts += 1
    if (attempts === 1) return { status: 'failed', reason: 'model-call-failed' }
    return originalRunPass(args)
  }
  const autopilot = makeAutopilot(host, { cooldownBaseMs: 60, maxAttempts: 1 })
  story.addTurn(0); story.addTurn(1)
  autopilot.noteTurn(STORY, story.addTurn(2))
  await autopilot.drain()
  const failed = readQueue(story.dir)
  assert.equal(failed.jobs.at(-1).status, 'abandoned')
  assert.equal(failed.failureStreak, 1)
  // 冷却期内新轮次只能排队，不能绕过冷却。
  assert.equal(autopilot.noteTurn(STORY, story.addTurn(3)).status, 'cooldown')
  assert.equal(attempts, 1)
  // 冷却精确为 60ms：差 1ms 仍不得重试，到点即由调度钟自动开启新预算。
  t.mock.timers.tick(59)
  await autopilot.drain()
  assert.equal(attempts, 1, '冷却未满不得重试')
  t.mock.timers.tick(1)
  await autopilot.drain()
  // 冷却结束后由调度钟自动开启新预算并成功，而不是停在 abandoned。
  assert.equal(attempts, 2)
  const recovered = readQueue(story.dir)
  assert.equal(recovered.jobs.at(-1).status, 'completed')
  assert.equal(recovered.failureStreak, 0)
  assert.equal(recovered.failureFrontierSeq, null)
  assert.ok(recovered.watermarkSeq > 0)
})

test('MB-02: 非截断失败清除 max-tokens 缩窗自适应状态，且不自动悬挂缩窗重试', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: NOW })
  const story = makeStory()
  const { host } = fakeHost({ dir: story.dir, every: 5 })
  let attempts = 0
  host.runPass = async () => {
    attempts += 1
    if (attempts === 1) return { status: 'failed', reason: 'incomplete-output:max-tokens' }
    return { status: 'failed', reason: 'model-call-failed' }
  }
  const autopilot = makeAutopilot(host, {
    every: 5, maxRounds: 8, batchAgeMs: 180000, idleGraceMs: 120000,
    cooldownBaseMs: 5, maxAttempts: 2,
  })
  for (let i = 0; i < 7; i += 1) assert.equal(autopilot.noteTurn(STORY, story.addTurn(i)).status, 'not-due')
  assert.equal(autopilot.noteTurn(STORY, story.addTurn(7)).status, 'queued')
  await autopilot.drain()
  const truncated = readQueue(story.dir)
  assert.equal(truncated.adaptiveFailures, 1)
  assert.ok(truncated.adaptiveBudget >= 1)
  assert.equal(truncated.adaptiveTurns, 4)
  assert.equal(truncated.failureStreak, 0)
  // 缩窗重试在冷却（5ms）到期后自动发生；第二次是普通失败，必须把缩窗状态全部清掉。
  t.mock.timers.tick(4)
  await autopilot.drain()
  assert.equal(attempts, 1, '冷却未满不得提前重试')
  t.mock.timers.tick(1)
  await autopilot.drain()
  assert.equal(attempts, 2)
  const after = readQueue(story.dir)
  assert.equal(after.adaptiveFailures, 0)
  assert.equal(after.adaptiveBudget, null)
  assert.equal(after.adaptiveTurns, null)
  assert.equal(after.failureStreak, 1)
  assert.equal(after.jobs.at(-1).status, 'failed')
  // 普通失败不挂缩窗重试钟；等待后不应自行再调用。
  t.mock.timers.tick(80)
  await autopilot.drain()
  assert.equal(attempts, 2)
})

test('GPT-01: 自动窗口空洞中的未处理轮次不被水位吞掉，下一次自动窗口继续处理', async () => {
  const story = makeStory()
  const { host, calls } = fakeHost({ dir: story.dir, every: 3 })
  const originalRunPass = host.runPass
  let first = true
  host.runPass = async args => {
    if (!first) return originalRunPass(args)
    first = false
    // 第一窗实际只处理首尾两轮：中间轮次因正文不可验证被显式排除，绝不能算作已处理。
    appendPass(story.dir, {
      storyId: STORY, batchId: 'hole-pass',
      window: { fromSeq: 2, toSeq: 4, eventIds: [turns[0].id, turns[2].id] },
      trigger: { kind: args.triggerKind, detail: args.triggerDetail ?? null },
      excluded: [{ eventId: turns[1].id, seq: 3, reason: 'full-text-unavailable', tier: 'excerpt-only' }],
      prompt: { hash: 'h', chars: 1, protocol: 'sekai-semantic/1' },
      model: { provider: 'fake', model: 'fake', requested: null }, usage: { totalTokens: 1 },
      timing: { startedAt: 1, finishedAt: 2, durationMs: 1 },
      status: 'ran', finish: 'stop', counts: { candidates: 0, accepted: 0, beliefs: 0, undecided: 0, rejected: 0 },
      candidates: [], decisions: { accepted: [], beliefs: [], undecided: [], rejected: [] },
    })
    return { status: 'ran', pass: { batchId: 'hole-pass', counts: { accepted: 0 } } }
  }
  const autopilot = makeAutopilot(host)
  const turns = []
  turns.push(story.addTurn(0))
  assert.notEqual(autopilot.noteTurn(STORY, turns[0]).status, 'queued')
  turns.push(story.addTurn(1))
  assert.notEqual(autopilot.noteTurn(STORY, turns[1]).status, 'queued')
  turns.push(story.addTurn(2))
  assert.equal(autopilot.noteTurn(STORY, turns[2]).status, 'queued')
  await autopilot.drain()
  const afterFirst = readQueue(story.dir)
  assert.equal(afterFirst.watermarkSeq, 4)
  assert.equal(afterFirst.jobs.at(-1).status, 'completed')
  // 旧空洞 + 新轮次凑够 every=3 后，必须优先处理被跳过的旧轮次。
  const next1 = story.addTurn(3)
  assert.notEqual(autopilot.noteTurn(STORY, next1).status, 'queued')
  const next2 = story.addTurn(4)
  assert.equal(autopilot.noteTurn(STORY, next2).status, 'queued')
  await autopilot.drain()
  assert.equal(calls.length, 1, '自定义首轮不经过默认 runPass')
  const second = readPasses(story.dir).at(-1)
  assert.deepEqual(second.window.eventIds, [turns[1].id, next1.id, next2.id])
  assert.equal(second.status, 'ran')
  assert.equal(readQueue(story.dir).watermarkSeq, 6)
})

test('R2: max-tokens 截断后缩小语义窗口，并自动接续尚未整理的尾窗', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: NOW })
  const story = makeStory()
  const { host, calls } = fakeHost({ dir: story.dir, every: 5 })
  const originalRunPass = host.runPass
  const oversized = []
  host.runPass = async args => {
    if (args.windowEvents.length > 4) {
      oversized.push(args)
      return { status: 'failed', reason: 'incomplete-output:max-tokens' }
    }
    return originalRunPass(args)
  }
  const autopilot = makeAutopilot(host, {
    every: 5, maxRounds: 8, batchAgeMs: 180000, idleGraceMs: 120000,
    cooldownBaseMs: 30, maxAttempts: 2,
  })
  for (let i = 0; i < 7; i += 1) assert.equal(autopilot.noteTurn(STORY, story.addTurn(i)).status, 'not-due')
  assert.equal(autopilot.noteTurn(STORY, story.addTurn(7)).status, 'queued')
  await autopilot.drain()
  const failed = readQueue(story.dir)
  assert.equal(oversized.length, 1)
  assert.equal(oversized[0].windowEvents.length, 8)
  assert.equal(failed.jobs.at(-1).status, 'failed')
  assert.equal(failed.adaptiveTurns, 4)
  assert.equal(failed.watermarkSeq, 0)

  // 冷却（30ms）到期后由缩窗重试钟自动启动，不依赖下一轮用户输入或外部再次入队。
  t.mock.timers.tick(29)
  await autopilot.drain()
  assert.equal(oversized.length, 1, '冷却未满不得提前缩窗重试')
  assert.equal(calls.length, 0)
  t.mock.timers.tick(1)
  await autopilot.drain()
  assert.deepEqual(calls.map(args => args.windowEvents.length), [4], '缩窗后的首批只调用一次')
  // 成功后对剩余尾窗挂 0ms 续跑钟；再推进 1ms 完成尾窗。
  t.mock.timers.tick(1)
  await autopilot.drain()
  assert.deepEqual(calls.map(args => args.windowEvents.length), [4, 4])
  // 账本 seq=1 是作者事实，不是待整理的叙事轮次；八个叙事轮次从 seq=2 开始。
  assert.deepEqual(calls.map(args => args.windowEvents.map(event => event.seq)), [[2, 3, 4, 5], [6, 7, 8, 9]])
  assert.equal(oversized.length, 1)
  const after = readQueue(story.dir)
  assert.equal(after.adaptiveTurns, null)
  assert.equal(after.watermarkSeq, 9)
  assert.equal(after.stats.ran, 2)
  assert.equal(after.failureStreak, 0)
  assert.equal(pendingTurns(readLedger(story.dir).events, readPasses(story.dir)).length, 0)
})

test('R2: 连续 max-tokens 逐级缩小窗口，不被普通失败预算提前卡死', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: NOW })
  const story = makeStory()
  const { host, calls } = fakeHost({ dir: story.dir, every: 5 })
  const originalRunPass = host.runPass
  const attempted = []
  host.runPass = async args => {
    attempted.push(args.windowEvents.length)
    if (args.windowEvents.length > 2) return { status: 'failed', reason: 'incomplete-output:max-tokens' }
    return originalRunPass(args)
  }
  const autopilot = makeAutopilot(host, {
    every: 5, maxRounds: 8, batchAgeMs: 180000, idleGraceMs: 120000,
    cooldownBaseMs: 20, maxAttempts: 2,
  })
  for (let i = 0; i < 7; i += 1) assert.equal(autopilot.noteTurn(STORY, story.addTurn(i)).status, 'not-due')
  assert.equal(autopilot.noteTurn(STORY, story.addTurn(7)).status, 'queued')
  await autopilot.drain()
  // 8 轮失败 → 4 轮仍失败 → 2 轮成功后继续以 2 轮为上限接续尾窗。
  const converged = await advanceUntil(t, autopilot, () => attempted.length === 6
    && pendingTurns(readLedger(story.dir).events, readPasses(story.dir)).length === 0)
  assert.ok(converged, '自适应缩窗与尾窗接续应在有界假时钟内完成')
  await autopilot.drain()
  assert.deepEqual(attempted, [8, 4, 2, 2, 2, 2])
  assert.equal(calls.length, 4)
  const after = readQueue(story.dir)
  assert.equal(after.failureStreak, 0)
  assert.equal(after.adaptiveFailures, 0)
  assert.equal(after.adaptiveBudget, null)
  assert.equal(after.adaptiveTurns, null)
  assert.equal(after.watermarkSeq, 9)
  assert.equal(pendingTurns(readLedger(story.dir).events, readPasses(story.dir)).length, 0)
})

test('R2: 每级都截断时缩窗重试有独立有限预算，最终停止而非无限循环', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: NOW })
  const story = makeStory()
  const { host, calls } = fakeHost({ dir: story.dir, every: 5 })
  const attempted = []
  host.runPass = async args => {
    attempted.push(args.windowEvents.length)
    return { status: 'failed', reason: 'incomplete-output:max-tokens' }
  }
  const autopilot = makeAutopilot(host, {
    every: 5, maxRounds: 8, batchAgeMs: 180000, idleGraceMs: 120000,
    cooldownBaseMs: 5, maxAttempts: 2,
  })
  for (let i = 0; i < 7; i += 1) assert.equal(autopilot.noteTurn(STORY, story.addTurn(i)).status, 'not-due')
  assert.equal(autopilot.noteTurn(STORY, story.addTurn(7)).status, 'queued')
  await autopilot.drain()
  const exhausted = await advanceUntil(t, autopilot, () => attempted.length === 5
    && readQueue(story.dir).jobs.at(-1)?.status === 'abandoned')
  assert.ok(exhausted, '截断预算耗尽后应停止重试并进入 abandoned')
  await autopilot.drain()
  // 8→4→2→1，再在 1 轮窗口尝试一次后达到本轮截断预算（ceil(log2 8)+maxAttempts=5）。
  assert.deepEqual(attempted, [8, 4, 2, 1, 1])
  assert.equal(calls.length, 0)
  const queue = readQueue(story.dir)
  assert.equal(queue.jobs.at(-1).status, 'abandoned')
  // 预算耗尽后同时关闭故事级门禁，窗口形状变化也不能绕过同一窗口的 abandoned。
  assert.equal(queue.failureStreak, 2)
  assert.equal(queue.adaptiveFailures, 5)
  assert.equal(queue.adaptiveBudget, 5)
  assert.equal(queue.adaptiveTurns, 1)
  assert.equal(queue.watermarkSeq, 0)
  await autopilot.drain()
  assert.equal(attempted.length, 5)
  // 预算耗尽后假时钟再推进很久也不得出现新的自动尝试。
  t.mock.timers.tick(10_000)
  await autopilot.drain()
  assert.equal(attempted.length, 5)
  assert.equal(autopilot.enqueue(STORY, { kind: 'batch-window', windowOnly: true }).status, 'abandoned')
  // A03：预算终态绑定当前 pending 形状；同一 pending 再触发仍 abandoned，
  // 但新回合/新证据改变形状后只开启一轮新的有界缩窗预算，再次耗尽即停止。
  story.addTurn(8)
  assert.equal(autopilot.enqueue(STORY, { kind: 'batch-window', windowOnly: true }).status, 'queued')
  const stoppedAgain = await advanceUntil(t, autopilot, () => attempted.length === 10
    && readQueue(story.dir).jobs.at(-1)?.status === 'abandoned', { step: 5, maxTicks: 4000 })
  assert.ok(stoppedAgain, '新回合只解锁一轮新的有限预算，再次耗尽后回到 abandoned')
  assert.deepEqual(attempted.slice(5), [8, 4, 2, 1, 1])
  t.mock.timers.tick(10_000)
  await autopilot.drain()
  assert.equal(readQueue(story.dir).jobs.at(-1).status, 'abandoned')
  assert.equal(autopilot.enqueue(STORY, { kind: 'batch-window', windowOnly: true }).status, 'abandoned')
  assert.equal(attempted.length, 10)
})

test('模型返回后窗口被撤回：批次记 stale，不推进水位，也不产生 H', async () => {
  const story = makeStory()
  let finishModel
  const modelReturned = new Promise(done => { finishModel = done })
  const { host, calls } = fakeHost({
    dir: story.dir, every: 3,
    runPass: async args => {
      // 模型已经返回（真实批次要几十秒），此时账本变了：由调度器给的复核函数判定。
      await modelReturned
      const check = await args.revalidate()
      return check.ok ? { status: 'ran', pass: { batchId: 'x', counts: {} } } : { status: 'stale', reason: check.reason, revalidation: check }
    },
  })
  const autopilot = makeAutopilot(host, { every: 3 })
  story.addTurn(0); story.addTurn(1)
  const last = story.addTurn(2)
  assert.equal(autopilot.enqueue(STORY, { kind: 'batch-window' }).status, 'queued')
  // 入队之后、执行之前撤回窗口里的第一轮
  story.retract(story.events[1])
  finishModel()
  await autopilot.drain()
  const queue = readQueue(story.dir)
  assert.equal(queue.jobs.at(-1).status, 'stale')
  assert.equal(queue.watermarkSeq, 0)
  assert.equal(calls.length, 1)
  assert.equal(queue.jobs.at(-1).error, 'event-retracted')
  assert.ok(last)
})

test('撤回后窗口不再包含被撤回的轮次，同一窗口不会反复 stale', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: NOW })
  const story = makeStory()
  let pulled = false
  const { host, calls } = fakeHost({
    dir: story.dir, every: 5,
    runPass: async args => {
      // 批次已经发出，作者此时撤回窗口里的第一轮。
      if (!pulled) { pulled = true; story.retract(story.events[1]) }
      // 让出微任务边界，模拟模型异步返回；撤回已同步发生。
      await Promise.resolve()
      const check = await args.revalidate()
      if (!check.ok) {
        // 真实 runner 也会为 stale 落一条批次记录（保留 prompt 与用量），这里同样写。
        appendPass(story.dir, {
          storyId: STORY, batchId: `sp-${args.windowEvents[0].seq}-${args.windowEvents.at(-1).seq}-stale`,
          window: { fromSeq: args.windowEvents[0].seq, toSeq: args.windowEvents.at(-1).seq, eventIds: args.windowEvents.map(event => event.id) },
          trigger: { kind: args.triggerKind }, excluded: [], prompt: { hash: 'h', chars: 1 }, model: {}, usage: {}, timing: {},
          status: 'stale', error: check.reason, counts: { candidates: 0, accepted: 0 }, candidates: [], decisions: { accepted: [], beliefs: [], undecided: [], rejected: [] },
        })
        return { status: 'stale', reason: check.reason, revalidation: check }
      }
      const from = args.windowEvents[0].seq
      const to = args.windowEvents.at(-1).seq
      const batchId = `sp-${from}-${to}-retry`
      appendPass(story.dir, {
        storyId: STORY, batchId, window: { fromSeq: from, toSeq: to, eventIds: args.windowEvents.map(event => event.id) },
        trigger: { kind: args.triggerKind }, excluded: [], prompt: { hash: 'h', chars: 1 }, model: {}, usage: {}, timing: {},
        status: 'ran', counts: { candidates: 1, accepted: 1 }, candidates: [], decisions: { accepted: [], beliefs: [], undecided: [], rejected: [] },
      })
      return { status: 'ran', pass: { batchId, counts: { accepted: 1 } } }
    },
  })
  const autopilot = makeAutopilot(host, { every: 5, cooldownBaseMs: 40, maxAttempts: 3 })
  for (let index = 0; index < 5; index += 1) story.addTurn(index)
  const first = autopilot.enqueue(STORY, { kind: 'batch-window' })
  assert.equal(first.status, 'queued')
  await autopilot.drain()
  assert.equal(readQueue(story.dir).jobs.at(-1).status, 'stale')
  assert.equal(calls.length, 1)
  // 关键：被撤回的轮次不再算待处理，窗口自然缩小，而不是永远到期。
  const after = readLedger(story.dir)
  assert.equal(pendingTurns(after.events, readPasses(story.dir)).length, 4)
  // 冷却 40ms：未满仍拒绝，到点后新窗口可入队。
  t.mock.timers.tick(39)
  assert.equal(autopilot.enqueue(STORY, { kind: 'idle-settle', windowOnly: true }).status, 'cooldown')
  t.mock.timers.tick(1)
  const second = autopilot.enqueue(STORY, { kind: 'idle-settle', windowOnly: true })
  assert.equal(second.status, 'queued')
  assert.notEqual(second.jobId, first.jobId)
  await autopilot.drain()
  const passes = readPasses(story.dir)
  assert.equal(passes.filter(pass => pass.status === 'stale').length, 1)
  assert.equal(passes.filter(pass => pass.status === 'ran').length, 1)
  assert.equal(calls.length, 2)
})

test('重启恢复：批次已落盘算完成，未落盘算中断且不立即重跑', async () => {
  const story = makeStory()
  const { host } = fakeHost({ dir: story.dir, every: 3 })
  story.addTurn(0); story.addTurn(1)
  const first = makeAutopilot(host)
  first.noteTurn(STORY, story.addTurn(2))
  await first.drain()

  // 情形 A：队列说 running，但批次日志里已经有这次 batchId → 直接完成，不重复调用。
  const queue = readQueue(story.dir)
  const batchId = readPasses(story.dir).at(-1).batchId
  queue.jobs.push({ jobId: 'sq-x', kind: 'batch-window', status: 'running', attempts: 1, batchId, window: { fromSeq: 2, toSeq: 4, eventIds: story.events.slice(1, 4).map(event => event.id) }, createdAt: 1 })
  writeQueue(story.dir, queue)
  const recovered = makeAutopilot(host).recover(STORY)
  assert.equal(recovered.notes[0].action, 'completed')
  assert.equal(readQueue(story.dir).jobs.at(-1).status, 'completed')

  // 情形 B：running 但没有批次 → 记为中断失败，尝试次数保留，进入冷却。
  const before = readQueue(story.dir)
  before.jobs.push({ jobId: 'sq-y', kind: 'batch-window', status: 'running', attempts: 1, window: { fromSeq: 5, toSeq: 7, eventIds: ['e-000005'] }, createdAt: 1 })
  writeQueue(story.dir, before)
  const second = makeAutopilot(host)
  const note = second.recover(STORY)
  assert.equal(note.notes[0].action, 'failed')
  const after = readQueue(story.dir)
  assert.equal(after.jobs.at(-1).status, 'failed')
  assert.equal(after.jobs.at(-1).error, 'interrupted-before-pass-appended')
  assert.ok(after.cooldownUntil > Date.now())
  assert.equal(after.stats.interrupted, 1)
})

test('空闲结算：不满窗口也能处理尾窗，但只在静置后', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: NOW })
  const story = makeStory()
  const { host, calls } = fakeHost({ dir: story.dir, every: 5, idleGraceMs: 30 })
  const autopilot = makeAutopilot(host, { every: 5, idleGraceMs: 30 })
  autopilot.noteTurn(STORY, story.addTurn(0))
  autopilot.noteTurn(STORY, story.addTurn(1))
  assert.equal(autopilot.noteIdle(SESSION).status, 'armed')
  // 静置期精确为 30ms：差 1ms 不得调用，到点才结算尾窗。
  t.mock.timers.tick(29)
  await autopilot.drain()
  assert.equal(calls.length, 0, '静置期未到不应调用模型')
  t.mock.timers.tick(1)
  await autopilot.drain()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].triggerKind, 'idle-settle')
  assert.equal(calls[0].windowEvents.length, 2)
})

test('空闲结算：新一轮到达会撤掉计时器，不会把进行中的故事提前结算', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: NOW })
  const story = makeStory()
  const { host, calls } = fakeHost({ dir: story.dir, every: 5, idleGraceMs: 40 })
  const autopilot = makeAutopilot(host, { every: 5, idleGraceMs: 40 })
  autopilot.noteTurn(STORY, story.addTurn(0))
  autopilot.noteIdle(SESSION)
  autopilot.noteBusy(SESSION)
  t.mock.timers.tick(90)
  await autopilot.drain()
  assert.equal(calls.length, 0)
})

test('窗口指纹：撤回、正文漂移、事件缺失都判失效', () => {
  const story = makeStory()
  story.addTurn(0); story.addTurn(1); story.addTurn(2)
  const window = { fromSeq: 2, toSeq: 4, eventIds: story.events.slice(1).map(event => event.id) }
  const digest = windowDigest(story.events, window.eventIds)
  assert.equal(windowValidity(story.events, { ...window, digest }).ok, true)
  assert.equal(windowValidity(story.events, { ...window, digest: 'deadbeef' }).reason, 'window-digest-drift')
  assert.equal(windowValidity(story.events, { ...window, eventIds: [...window.eventIds, 'e-999999'] }).reason, 'event-missing')
  const drifted = story.events.map(event => (event.id === window.eventIds[0] ? { ...event, evidence: { ...event.evidence, textHash: 'changed' } } : event))
  assert.equal(windowValidity(drifted, { ...window, digest }).reason, 'window-digest-drift')
})

test('队列文件损坏只丢重试预算，不影响账本与待处理窗口', () => {
  const story = makeStory()
  story.addTurn(0); story.addTurn(1)
  writeFileSync(join(story.dir, QUEUE_FILE), '{not-json', 'utf8')
  assert.equal(readQueue(story.dir), null)
  assert.equal(readLedger(story.dir).events.length, 3)
  const { host } = fakeHost({ dir: story.dir, every: 3 })
  assert.equal(makeAutopilot(host).snapshot(STORY).pending, 2)
})

test('提前触发只看作者点名追问：非追问、非当事人都不排队', async () => {
  const story = makeStory()
  story.addTurn(0); story.addTurn(1)
  const { host, calls } = fakeHost({ dir: story.dir, every: 5, facts: [{ id: 'f1', proposition: '明天改走东侧路线，通知码是石径九。', secretFrom: ['ye'] }] })
  const autopilot = makeAutopilot(host, { every: 5 })
  assert.equal(autopilot.noteQuery(SESSION, '第二天照常出发。').status, 'not-ask')
  assert.equal(autopilot.noteQuery(SESSION, '许诚打听路线').status, 'no-unknown-named')
  const queued = autopilot.noteQuery(SESSION, '叶宁追问路线')
  assert.equal(queued.status, 'queued')
  await autopilot.drain()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].triggerKind, 'author-ask')
  // 提前触发只处理积压，不改变"未到周期"的事实：窗口仍是这两轮。
  assert.equal(calls[0].windowEvents.length, 2)
})


test('runner: 冻结窗口 + 复核失败时写 stale，不落任何采纳', async () => {
  const story = makeStory()
  story.addTurn(0); story.addTurn(1); story.addTurn(2)
  const { events } = readLedger(story.dir)
  const windowEvents = events.filter(event => event.kind === 'turn')
  const quote = '明天改走东侧路线，通知码是石径九。'
  const body = windowEvents[0].evidence.quote
  const start = body.indexOf(quote)
  const call = async () => ({
    ok: true, finish: 'stop', model: 'fake', usage: { totalTokens: 10 }, durationMs: 1, raw: '{}',
    text: JSON.stringify({ candidates: [{ cid: 'c1', type: 'H', eventId: windowEvents[0].id, hearerId: 'ye', speakerId: 'xu', start, end: start + quote.length, quote, reception: 'full', basis: 'action-attribution', proposition: quote, confidence: 0.9 }] }),
  })
  const stale = await runSemanticPass({
    storyDir: story.dir, storyId: STORY, events, passes: [], cast: CAST, aliases: ['来客'],
    facts: [], nativeEvents: windowEvents.flatMap(event => []), call,
    config: semanticConfig({ every: 3 }), triggerKind: 'batch-window', windowEvents,
    revalidate: () => ({ ok: false, reason: 'event-retracted' }),
  })
  assert.equal(stale.status, 'stale')
  const passes = readPasses(story.dir)
  assert.equal(passes.at(-1).status, 'stale')
  assert.equal(passes.at(-1).counts.accepted, 0)
  assert.equal(passes.at(-1).error, 'event-retracted')
  // 水位不推进：待处理轮次仍是 3
  assert.equal(pendingTurns(events, passes).length, 3)
})

test('runner: 复核通过时正常采纳，窗口只由冻结清单决定', async () => {
  const story = makeStory()
  story.addTurn(0); story.addTurn(1); story.addTurn(2); story.addTurn(3)
  const { events } = readLedger(story.dir)
  const windowEvents = events.filter(event => event.kind === 'turn').slice(0, 2)
  const quote = '明天改走东侧路线，通知码是石径九。'
  const body = windowEvents[0].evidence.quote
  const start = body.indexOf(quote)
  const call = async () => ({
    ok: true, finish: 'stop', model: 'fake', usage: { totalTokens: 10 }, durationMs: 1, raw: '{}',
    text: JSON.stringify({ candidates: [{ cid: 'c1', type: 'H', eventId: windowEvents[0].id, hearerId: 'ye', speakerId: 'xu', start, end: start + quote.length, quote, reception: 'full', basis: 'action-attribution', proposition: quote, confidence: 0.9 }] }),
  })
  const result = await runSemanticPass({
    storyDir: story.dir, storyId: STORY, events, passes: [], cast: CAST, aliases: ['来客'],
    facts: [], nativeEvents: [], call, config: semanticConfig({ every: 3 }),
    triggerKind: 'idle-settle', windowEvents, revalidate: () => ({ ok: true }),
  })
  assert.equal(result.status, 'ran')
  assert.equal(result.pass.window.fromSeq, windowEvents[0].seq)
  assert.equal(result.pass.window.toSeq, windowEvents[1].seq)
  assert.equal(result.pass.counts.accepted, 1)
  assert.equal(result.pass.trigger.kind, 'idle-settle')
})

test('C07: stopping an in-flight semantic batch discards the late result and stops dispatch', async () => {
  const semanticDir = new URL(process.env.SEKAI_M13_TEST_BASELINE
    ? '../../../sekai-m12-1a-native-chat-20261116/source/semantic/' : '../semantic/', import.meta.url)
  const { SemanticAutopilot: AuditedAutopilot } = await import(new URL('autopilot.js', semanticDir))
  const { runSemanticPass: auditedRun } = await import(new URL('runner.js', semanticDir))
  const story = makeStory()
  story.addTurn(0); story.addTurn(1); story.addTurn(2)
  let started
  const startedPromise = new Promise(resolve => { started = resolve })
  let release
  const response = new Promise(resolve => { release = resolve })
  const { host, calls } = fakeHost({ dir: story.dir, runPass: args => auditedRun({
    storyDir: story.dir, storyId: STORY, events: readLedger(story.dir).events,
    passes: [], cast: CAST, windowEvents: args.windowEvents, triggerKind: args.triggerKind,
    signal: args.signal, call: async request => { started(request.signal); return response },
  }) })
  const autopilot = new AuditedAutopilot({ host, config: { every: 3, batchAgeMs: 0 } })
  autopilot.noteTurn(STORY, story.events.at(-1))
  const signal = await startedPromise
  const inflight = autopilot.inflight.get(STORY)
  autopilot.stop()
  const queueAfterStop = readFileSync(join(story.dir, QUEUE_FILE), 'utf8')
  const paused = readQueue(story.dir)
  assert.equal(paused.jobs[0].status, 'queued')
  assert.equal(paused.jobs[0].attempts, 0)
  assert.equal(paused.failureStreak, 0)
  release({ ok: true, text: '{"candidates":[]}', finish: 'stop' })
  await inflight
  assert.equal(signal?.aborted, true)
  assert.equal(readFileSync(join(story.dir, QUEUE_FILE), 'utf8'), queueAfterStop)
  assert.equal(readPasses(story.dir).length, 0)
  autopilot.pump()
  assert.equal(calls.length, 1)
})

test('R1: startup dispatches a persisted queued job after the resume delay', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const story = makeStory()
  for (let i = 0; i < 3; i++) story.addTurn(i)
  const { host, calls } = fakeHost({ dir: story.dir })
  const original = makeAutopilot(host)
  // Simulate a full dispatch slot when this story was enqueued.
  original.slots = 1
  assert.equal(original.noteTurn(STORY).status, 'queued')
  original.stop()

  const next = makeAutopilot(host, { resumeDelayMs: 10 })
  t.after(() => next.stop())
  next.start()
  t.mock.timers.tick(9)
  assert.equal(calls.length, 0)
  t.mock.timers.tick(1)
  await next.drain()
  assert.equal(calls.length, 1, 'startup must dispatch the queued job without another story event')
  assert.equal(readQueue(story.dir).jobs[0].status, 'completed')
})

test('R1: two controlled stops hand off one job without spending attempts', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  const story = makeStory()
  for (let i = 0; i < 3; i++) story.addTurn(i)
  const ledger = readFileSync(join(story.dir, 'ledger.jsonl'), 'utf8')
  const pending = []
  const providerCalls = []
  const knowledge = []
  const { host } = fakeHost({
    dir: story.dir,
    runPass: args => runSemanticPass({
      ...args, events: readLedger(story.dir).events, passes: readPasses(story.dir), cast: CAST,
      call: request => {
        providerCalls.push(request)
        return new Promise(resolve => pending.push(resolve))
      },
    }),
  })
  host.rebuildKnowledge = () => { knowledge.push(rebuildKnowledge(story.dir, { cards: CARDS })) }
  const quote = '明天改走东侧路线，通知码是石径九。'
  const start = story.events[1].evidence.quote.indexOf(quote)
  const response = {
    ok: true,
    text: JSON.stringify({ candidates: [{
      type: 'H', eventId: story.events[1].id, hearerId: 'ye', speakerId: 'xu', reception: 'full',
      start, end: start + quote.length, quote, basis: 'action-attribution', proposition: quote, confidence: 0.9,
    }] }),
    finish: 'stop',
  }
  let current = makeAutopilot(host)
  t.after(() => current.stop())
  current.noteTurn(STORY)
  const jobId = readQueue(story.dir).jobs[0].jobId
  for (let i = 0; i < 2; i++) {
    const previous = current
    assert.equal(providerCalls.length, i + 1)
    assert.equal(readQueue(story.dir).jobs[0].status, 'running')
    previous.stop()
    assert.equal(providerCalls[i].signal.aborted, true)
    current = makeAutopilot(host)
    current.start()
    t.mock.timers.tick(1)
    assert.equal(providerCalls.length, i + 1, 'successor must wait for the stopped runner to unwind')
    const paused = readQueue(story.dir)
    assert.equal(paused.failureStreak, 0)
    assert.equal(paused.cooldownUntil, 0)
    assert.equal(paused.stats.interrupted, 0)
    assert.equal(paused.jobs[0].status, 'queued')
    assert.equal(paused.jobs[0].attempts, 0)
    pending.shift()(response)
    await previous.drain()
    assert.equal(providerCalls.length, i + 2)
    assert.equal(readPasses(story.dir).length, 0)
  }
  pending.shift()(response)
  await current.drain()
  current.resume()
  assert.equal(current.noteTurn(STORY).status, 'not-due')
  assert.equal(providerCalls.length, 3)
  const finished = readQueue(story.dir)
  assert.equal(finished.jobs.length, 1)
  assert.equal(finished.jobs[0].jobId, jobId)
  assert.equal(finished.jobs[0].status, 'completed')
  assert.equal(finished.jobs[0].attempts, 1)
  assert.equal(finished.failureStreak, 0)
  assert.equal(finished.stats.ran, 1)
  assert.equal(readPasses(story.dir).filter(pass => pass.status === 'ran').length, 1)
  assert.equal(knowledge.length, 1)
  assert.equal(readPasses(story.dir)[0].counts.accepted, 1)
  assert.equal(knowledge[0].perceptions.filter(item => item.via === 'heard').length, 1)
  assert.equal(readFileSync(join(story.dir, 'ledger.jsonl'), 'utf8'), ledger)
})

test('R1: foreign running lease expires once, with real cooldown and retry budget', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  const story = makeStory()
  for (let i = 0; i < 3; i++) story.addTurn(i)
  const { host, calls } = fakeHost({ dir: story.dir, runPass: async () => ({ status: 'failed', reason: 'provider-error' }) })
  const original = makeAutopilot(host)
  original.slots = 1
  original.noteTurn(STORY)
  original.stop()
  const initial = readQueue(story.dir)
  const [job] = initial.jobs
  Object.assign(job, { status: 'running', attempts: 1, leaseUntil: 1050 })
  writeQueue(story.dir, initial)

  const next = makeAutopilot(host)
  t.after(() => next.stop())
  next.start()
  t.mock.timers.tick(49)
  assert.equal(next.noteTurn(STORY).status, 'busy')
  assert.equal(readQueue(story.dir).failureStreak, 0)
  assert.equal(calls.length, 0)
  t.mock.timers.tick(1)
  const interrupted = readQueue(story.dir)
  assert.equal(interrupted.jobs[0].status, 'failed')
  assert.equal(interrupted.jobs[0].attempts, 1)
  assert.equal(interrupted.failureStreak, 1)
  assert.equal(interrupted.stats.interrupted, 1)
  assert.equal(interrupted.cooldownUntil, 1090)
  next.resume()
  assert.equal(next.noteTurn(STORY).status, 'cooldown')
  t.mock.timers.tick(40)
  assert.equal(next.noteTurn(STORY).status, 'queued')
  await next.drain()
  const failed = readQueue(story.dir)
  assert.equal(calls.length, 1)
  assert.equal(failed.jobs[0].status, 'abandoned')
  assert.equal(failed.jobs[0].attempts, 2)
  assert.equal(failed.stats.interrupted, 1)
  assert.equal(failed.stats.failed, 1)
  assert.equal(failed.failureStreak, 2)
  assert.equal(failed.cooldownUntil, 1210)
  t.mock.timers.tick(120)
  assert.equal(next.noteTurn(STORY).status, 'abandoned')
})

test('R1: two disable/re-enable cycles cannot leave the story abandoned after cooldown', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  const story = makeStory()
  for (let i = 0; i < 3; i++) story.addTurn(i)
  const pending = []
  const { host, calls } = fakeHost({
    dir: story.dir,
    runPass: () => new Promise(resolve => pending.push(resolve)),
  })
  let current = makeAutopilot(host)
  t.after(() => current.stop())
  current.noteTurn(STORY)
  for (let i = 0; i < 2; i++) {
    assert.equal(calls.length, i + 1)
    current.stop()
    pending.shift()({ status: 'failed', reason: 'aborted' })
    await current.drain()
    current = makeAutopilot(host)
    current.start()
    t.mock.timers.tick(121)
    current.noteTurn(STORY)
  }
  assert.equal(current.noteTurn(STORY).status, 'busy', 'a third run should be active after two controlled stops')
  assert.equal(calls.length, 3)
  pending.shift()({ status: 'ran', pass: { batchId: 'r1-recovered' } })
  await current.drain()
  assert.equal(readQueue(story.dir).jobs[0].status, 'completed')
})

test('R1: a persisted ran pass with excluded tail closes the orphan without another call', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  const story = makeStory()
  for (let i = 0; i < 3; i++) story.addTurn(i)
  const { host, calls } = fakeHost({ dir: story.dir })
  const original = makeAutopilot(host)
  original.slots = 1
  original.noteTurn(STORY)
  original.stop()
  const queue = readQueue(story.dir)
  const [job] = queue.jobs
  Object.assign(job, { status: 'running', attempts: 1, leaseUntil: 1050 })
  writeQueue(story.dir, queue)
  const [first, second, excluded] = job.window.eventIds
  appendPass(story.dir, {
    storyId: STORY, batchId: 'committed-by-runner', status: 'ran',
    window: { fromSeq: job.window.fromSeq, toSeq: job.window.toSeq - 1, eventIds: [first, second] },
    excluded: [{ eventId: excluded, seq: job.window.toSeq, reason: 'excerpt-only' }],
    trigger: { kind: job.kind },
  })

  const next = makeAutopilot(host)
  t.after(() => next.stop())
  next.start()
  t.mock.timers.tick(51)
  await next.drain()
  const reconciled = readQueue(story.dir)
  assert.equal(reconciled.jobs[0].status, 'completed')
  assert.equal(reconciled.jobs[0].batchId, 'committed-by-runner')
  assert.equal(reconciled.failureStreak, 0)
  assert.equal(reconciled.watermarkSeq, job.window.toSeq - 1)
  assert.equal(calls.length, 0)
  assert.equal(readPasses(story.dir).length, 1)
})

test('R1: the replacement waits for the old slot before dispatching a different story', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const first = makeStory()
  const second = makeStory()
  for (let i = 0; i < 3; i++) {
    first.addTurn(i)
    second.addTurn(i)
  }
  const queuedStory = 's2'
  const calls = []
  let releaseOld
  const firstHost = fakeHost({ dir: first.dir })
  const secondHost = fakeHost({ dir: second.dir, storyId: queuedStory })
  const host = {
    ...firstHost.host,
    listStoryIds: () => [queuedStory, STORY],
    storyDir: id => id === STORY ? first.dir : second.dir,
    runPass: async args => {
      calls.push(args.storyId)
      if (calls.length === 1) return new Promise(resolve => { releaseOld = resolve })
      return (args.storyId === STORY ? firstHost : secondHost).host.runPass(args)
    },
  }
  const original = makeAutopilot(host)
  original.noteTurn(STORY)
  original.noteTurn(queuedStory)
  assert.equal(readQueue(second.dir).jobs[0].status, 'queued')
  original.stop()

  const next = makeAutopilot(host)
  t.after(() => next.stop())
  next.start()
  t.mock.timers.tick(1)
  assert.deepEqual(calls, [STORY])
  releaseOld({ status: 'failed', reason: 'aborted' })
  await original.drain()
  await next.drain()
  assert.deepEqual(calls, [STORY, queuedStory, STORY])
  assert.equal(readPasses(first.dir).length, 1)
  assert.equal(readPasses(second.dir).length, 1)
})

test('R1: dispatch reconciles a pass committed after startup and before resume', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const story = makeStory()
  for (let i = 0; i < 3; i++) story.addTurn(i)
  const { host, calls } = fakeHost({ dir: story.dir })
  const original = makeAutopilot(host)
  original.slots = 1
  original.noteTurn(STORY)
  original.stop()

  const next = makeAutopilot(host, { resumeDelayMs: 10 })
  t.after(() => next.stop())
  next.start()
  const [job] = readQueue(story.dir).jobs
  appendPass(story.dir, {
    storyId: STORY, batchId: 'committed-between-recover-and-dispatch', status: 'ran',
    window: job.window, trigger: { kind: job.kind },
  })
  t.mock.timers.tick(10)
  await next.drain()
  assert.equal(readQueue(story.dir).jobs[0].status, 'completed')
  assert.equal(calls.length, 0)
  assert.equal(readPasses(story.dir).length, 1)
})

test('R2: autopilot subscribes globally to host agent lifecycle and maps idle/busy', () => {
  const listeners = []
  const ctx = {
    on(name, fn, options) { listeners.push({ name, fn, options }); return () => {} },
    logger: { debug() {}, info() {}, warn() {} },
  }
  const service = {
    ctx,
    autopilotHost() { return { listStoryIds: () => [] } },
    storyDir(storyId) { throw new Error(`unexpected storyDir: ${storyId}`) },
  }
  const autopilot = installAutopilot(ctx, service, { enabled: true, resumeDelayMs: 60000 })
  try {
    const idle = []
    const busy = []
    autopilot.noteIdle = sessionId => { idle.push(sessionId) }
    autopilot.noteBusy = sessionId => { busy.push(sessionId) }
    const status = listeners.find(item => item.name === 'agent/status')
    assert.equal(status?.options?.global, true, '非根插件必须收到 agent 作用域派发的状态转换')
    status.fn({ agent: { id: 'session-idle' }, status: 'idle' })
    status.fn({ agent: { id: 'session-busy' }, status: 'running' })
    assert.deepEqual(idle, ['session-idle'])
    assert.deepEqual(busy, ['session-busy'])
  } finally {
    autopilot.stop()
  }
})
