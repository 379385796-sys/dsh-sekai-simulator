/**
 * M1 · 5–8 轮弹性语义调度 · 定向测试（确定性，零网络、零真实 Provider 调用）。
 *
 * 覆盖：
 *   - 第 4 / 5 / 6 / 7 / 8 轮边界，含 180000ms 阈值的整数边界
 *   - 快速连续输入（新轮次不得重置批次年龄钟）
 *   - 长时间停顿（idle-settle 与 batch-age 两条钟的交互与去重）
 *   - 重复事件 / 重复批次 / 已覆盖窗口
 *   - 重启恢复（含中断任务、冷却、过期批次、强制轮次）
 *   - 后台任务尚未完成（busy、并发上限、非阻塞）
 *
 * 真实宿主证据与真实 Provider 调用不在本文件里冒充；见实施总结与证据附录。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { makeBoundEvent, authorFactEvent, CARDS } from '../../probes/lib/bound.mjs'
import { readLedger } from '../store.js'
import { appendPass, readPasses } from '../semantic/pass.js'
import { pendingTurns } from '../semantic/scheduler.js'
import { elasticDecision, elasticConfig, batchStartOf, DEFAULT_ELASTIC } from '../semantic/elastic.js'
import { SemanticAutopilot, readQueue, writeQueue, DEFAULT_AUTOPILOT_CONFIG } from '../semantic/autopilot.js'

const CAST = CARDS.map(card => ({ id: card.id, name: card.name }))
const STORY = 's1'
const SESSION = 'session'
const T0 = 1_700_000_000_000

/** 增量造账本；每轮 recordedAt 由调用方给定，便于确定性地控制"批次年龄"。 */
function makeStory() {
  const dir = mkdtempSync(join(tmpdir(), 'sekai-m1-'))
  const events = [authorFactEvent({ storyId: STORY, proposition: '明天改走东侧路线，通知码是石径九。', secretFrom: ['ye', 'cheng'] })]
  const flush = () => writeFileSync(join(dir, 'ledger.jsonl'), events.map(event => JSON.stringify(event)).join('\n') + '\n', 'utf8')
  flush()
  return {
    dir, events, flush,
    addTurn(index, { at = Date.now(), body } = {}) {
      const { event } = makeBoundEvent({
        storyId: STORY, sessionId: SESSION, seq: events.length + 1, turn: index + 1,
        body: body ?? `许诚把地图摊开，指尖点在东侧：“明天改走东侧路线，通知码是石径九。”叶宁点头。第 ${index + 1} 次。`,
        present: ['许诚', '叶宁'],
        scene: { time: '傍晚', location: '测绘站', sound: '安静' },
      })
      const stamped = { ...event, recordedAt: at }
      events.push(stamped)
      flush()
      return stamped
    },
  }
}

function fakeHost({ dir, every = 5, maxRounds = 8, batchAgeMs = 180_000, idleGraceMs = undefined, runPass = null, beforeRun = null, facts = [], storyId = STORY }) {
  const calls = []
  const host = {
    listStoryIds: () => [storyId],
    storyDir: () => dir,
    readLedger,
    cast: () => CAST,
    knowledgeFacts: () => facts,
    semanticDefaults: () => ({ every }),
    maxRounds: () => maxRounds,
    batchAgeMs: () => batchAgeMs,
    idleGraceMs: () => idleGraceMs,
    storyForSession: id => (id === SESSION ? storyId : null),
    runPass: async args => {
      calls.push({ at: Date.now(), ...args })
      if (beforeRun) await beforeRun(args)
      if (runPass) return runPass(args)
      const fromSeq = args.windowEvents[0].seq
      const toSeq = args.windowEvents.at(-1).seq
      const batchId = `sp-${fromSeq}-${toSeq}-m1`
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
    rebuildKnowledge: () => {},
  }
  return { calls, host }
}

const makeAutopilot = (host, config = {}) => new SemanticAutopilot({
  host,
  config: { every: 5, maxRounds: 8, batchAgeMs: 180_000, maxAttempts: 2, cooldownBaseMs: 40, resumeDelayMs: 0, idleGraceMs: 0, ...config },
})

// ── A. 纯判定：整数边界，完全确定性 ─────────────────────────────────────────
test('默认参数：minRounds=5 / maxRounds=8 / batchAgeMs=180000 / idleGraceMs=120000', () => {
  assert.equal(DEFAULT_ELASTIC.minRounds, 5)
  assert.equal(DEFAULT_ELASTIC.maxRounds, 8)
  assert.equal(DEFAULT_ELASTIC.batchAgeMs, 180_000)
  assert.equal(DEFAULT_AUTOPILOT_CONFIG.every, 5)
  assert.equal(DEFAULT_AUTOPILOT_CONFIG.maxRounds, 8)
  assert.equal(DEFAULT_AUTOPILOT_CONFIG.batchAgeMs, 180_000)
  assert.equal(DEFAULT_AUTOPILOT_CONFIG.idleGraceMs, 120_000)
  assert.ok(DEFAULT_AUTOPILOT_CONFIG.idleGraceMs < DEFAULT_AUTOPILOT_CONFIG.batchAgeMs)
})

test('第 4 轮：不足 5 轮不触发周期整理，也不挂任何时间钟', () => {
  const d = elasticDecision({ pendingCount: 4, batchStartedAt: T0, now: T0 + 400_000, config: DEFAULT_ELASTIC })
  assert.equal(d.due, false)
  assert.equal(d.trigger, 'below-min')
  assert.equal(d.deadlineAt, null)
  assert.equal(d.remainingMs, null)
})

test('第 5/6/7 轮：年龄未达 180s 一律等待；恰好 180000ms 才入队', () => {
  for (const n of [5, 6, 7]) {
    const before = elasticDecision({ pendingCount: n, batchStartedAt: T0, now: T0 + 179_999, config: DEFAULT_ELASTIC })
    assert.equal(before.due, false, `pending=${n} @179999ms 不应到期`)
    assert.equal(before.trigger, 'waiting-age')
    assert.equal(before.remainingMs, 1)
    assert.equal(before.deadlineAt, T0 + 180_000)

    const at = elasticDecision({ pendingCount: n, batchStartedAt: T0, now: T0 + 180_000, config: DEFAULT_ELASTIC })
    assert.equal(at.due, true, `pending=${n} @180000ms 应到期`)
    assert.equal(at.trigger, 'age')
    assert.equal(at.kind, 'batch-window')
    assert.equal(at.remainingMs, 0)
  }
})

test('第 8 轮：批次年龄为 0 也强制入队，不等待时间阈值', () => {
  for (const n of [8, 9, 12]) {
    const d = elasticDecision({ pendingCount: n, batchStartedAt: T0, now: T0, config: DEFAULT_ELASTIC })
    assert.equal(d.due, true, `pending=${n} 应强制入队`)
    assert.equal(d.trigger, 'forced')
    assert.equal(d.remainingMs, 0)
  }
})

test('没有批次时间证据时 5–7 轮不基于时间触发（fail-closed），但 8 轮仍强制', () => {
  const wait = elasticDecision({ pendingCount: 6, batchStartedAt: null, now: T0 + 9_999_999, config: DEFAULT_ELASTIC })
  assert.equal(wait.trigger, 'no-age-evidence')
  assert.equal(wait.due, false)
  assert.equal(wait.deadlineAt, null)
  assert.equal(elasticDecision({ pendingCount: 8, batchStartedAt: null, now: T0, config: DEFAULT_ELASTIC }).trigger, 'forced')
})

test('batchAgeMs=0 退化为 M0 固定周期；batchStartOf 优先账本 recordedAt', () => {
  const d = elasticDecision({ pendingCount: 5, batchStartedAt: T0, now: T0, config: elasticConfig({ batchAgeMs: 0 }) })
  assert.equal(d.due, true)
  assert.equal(d.trigger, 'age-disabled')
  const pending = [{ seq: 2, id: 'e1', recordedAt: T0 }, { seq: 3, id: 'e2', recordedAt: T0 + 10 }]
  assert.equal(batchStartOf(pending, { batchStartedAt: 999 }), T0)
  assert.equal(batchStartOf([{ seq: 2, id: 'e1' }], { batchStartedAt: 999 }), 999)
  assert.equal(batchStartOf([], { batchStartedAt: 999 }), null)
})

test('配置收敛：maxRounds 必须大于 minRounds；batchAgeMs 允许 0 并封顶', () => {
  assert.equal(elasticConfig({ minRounds: 9, maxRounds: 3 }).maxRounds, 10)
  assert.equal(elasticConfig({ batchAgeMs: 0 }).batchAgeMs, 0)
  assert.equal(elasticConfig({ batchAgeMs: 99_999_999 }).batchAgeMs, 3_600_000)
})

// ── B. noteTurn 集成：轮次边界、时间起点、批次重置、强制入队 ─────────────────
test('第 4/5/6/7 轮不触发；第 8 轮强制入队且窗口为 8 轮；判定同步不阻塞', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: T0 })
  const story = makeStory()
  let releaseModel
  const modelGate = new Promise(done => { releaseModel = done })
  const { host, calls } = fakeHost({ dir: story.dir, batchAgeMs: 3_600_000, beforeRun: async () => { await modelGate } })
  const autopilot = makeAutopilot(host, { batchAgeMs: 3_600_000 })
  const base = Date.now()
  for (let i = 0; i < 4; i += 1) {
    const r = autopilot.noteTurn(STORY, story.addTurn(i, { at: base + i }))
    assert.equal(r.status, 'not-due', `第 ${i + 1} 轮`)
    assert.equal(r.trigger, 'below-min', `第 ${i + 1} 轮`)
  }
  for (let i = 4; i < 7; i += 1) {
    const r = autopilot.noteTurn(STORY, story.addTurn(i, { at: base + i }))
    assert.equal(r.status, 'not-due', `第 ${i + 1} 轮`)
    assert.equal(r.trigger, 'waiting-age', `第 ${i + 1} 轮`)
    assert.ok(r.waitingMs > 0)
  }
  assert.equal(calls.length, 0)
  const forced = autopilot.noteTurn(STORY, story.addTurn(7, { at: base + 7 }))
  assert.equal(forced.status, 'queued')
  // 模型调用挂起在 gate 上：noteTurn 已同步返回且任务处于 running，结构性证明不阻塞。
  assert.equal(calls.length, 1, '后台任务已启动但尚未完成')
  assert.equal(autopilot.snapshot(STORY).inflight, true, 'noteTurn 必须同步返回，不得等待模型')
  assert.equal(readQueue(story.dir).jobs.at(-1).status, 'running')
  releaseModel()
  await autopilot.drain()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].windowEvents.length, 8)
  const job = readQueue(story.dir).jobs.at(-1)
  assert.equal(job.trigger.policy, 'forced')
  assert.ok(job.reason.startsWith('elastic-force:'))
  autopilot.stop()
})

test('批次重置：成功批次推进 coveredSeq 后，新窗口的时间起点自动前移', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: T0 })
  const story = makeStory()
  const { host, calls } = fakeHost({ dir: story.dir, batchAgeMs: 50 })
  const autopilot = makeAutopilot(host, { batchAgeMs: 50 })
  const firstAt = Date.now() - 200
  for (let i = 0; i < 5; i += 1) story.addTurn(i, { at: firstAt + i })
  assert.equal(autopilot.noteTurn(STORY).status, 'queued')
  assert.equal(readQueue(story.dir).jobs.at(-1).trigger.policy, 'age')
  await autopilot.drain()
  assert.equal(calls.length, 1)
  const secondAt = Date.now()
  story.addTurn(5, { at: secondAt })
  const snap = autopilot.snapshot(STORY)
  assert.equal(snap.pending, 1)
  assert.equal(snap.batchStartedAt, secondAt)
  assert.equal(snap.batchAgeMs, 0, '新窗口的批次年龄应从未整理首轮 recordedAt 起算')
  assert.equal(autopilot.plan(STORY).trigger, 'below-min')
  assert.equal(pendingTurns(readLedger(story.dir).events, readPasses(story.dir)).length, 1)
  autopilot.stop()
})

test('快速连续输入不重置年龄钟：按第 1 轮的起点到期，且只调用一次', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: T0 })
  const story = makeStory()
  const { host, calls } = fakeHost({ dir: story.dir, batchAgeMs: 120 })
  const autopilot = makeAutopilot(host, { batchAgeMs: 120 })
  const t0 = Date.now()
  for (let i = 0; i < 5; i += 1) story.addTurn(i, { at: t0 + i })
  assert.equal(autopilot.noteTurn(STORY).status, 'not-due')
  // 连续两轮（间隔 20ms）：每次都重挂钟，但 deadlineAt 是绝对值，不会被推迟。
  for (let i = 5; i < 7; i += 1) {
    t.mock.timers.tick(20)
    story.addTurn(i, { at: Date.now() })
    const r = autopilot.noteTurn(STORY)
    assert.equal(r.status, 'not-due')
    assert.equal(r.trigger, 'waiting-age')
  }
  assert.equal(calls.length, 0, '等待期内不得调用模型')
  // 假时钟推进到批次起点 + 120ms 的 deadline：恰好到期并只调用一次。
  t.mock.timers.tick(80)
  await autopilot.drain()
  assert.equal(calls.length, 1, '年龄钟到期只产生一次调用')
  assert.equal(calls[0].at - t0, 120, '应从批次起点计时，不得从最后一轮重新计时')
  t.mock.timers.tick(200)
  await autopilot.drain()
  assert.equal(calls.length, 1, '到期后继续等待不得重复调用')
  assert.equal(readQueue(story.dir).jobs.at(-1).trigger.policy, 'age')
  autopilot.stop()
})

test('年龄钟跨期竞态：判定采样未到期、挂钟时已越过 deadline，仍会到期入队不丢钟', async t => {
  // 时钟已越过 deadline（t0+125），但判定快照显式停在 deadline 前 1ms（t0+119）。
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: T0 + 125 })
  const story = makeStory()
  const { host, calls } = fakeHost({ dir: story.dir, batchAgeMs: 120 })
  const autopilot = makeAutopilot(host, { batchAgeMs: 120 })
  const t0 = T0
  for (let i = 0; i < 5; i += 1) story.addTurn(i, { at: t0 + i })
  // 模拟高负载下两次读时钟之间的跳变：判定快照停在 deadline 前 1ms，挂钟时已过期。
  const r = autopilot.settlePlan(STORY, t0 + 119)
  assert.equal(r.status, 'not-due')
  assert.equal(calls.length, 0, '判定未到期时不得提前入队')
  // 挂钟读到 t0+125 已越过 deadline：0ms 重算必须立即到期入队，不能因丢钟而静默等待。
  t.mock.timers.tick(0)
  await autopilot.drain()
  assert.equal(calls.length, 1, '跨期后仍必须触发一次年龄批次，不得丢钟')
  assert.equal(calls[0].at, t0 + 125, '挂钟越过 deadline 后应立即重算入队')
  assert.equal(readQueue(story.dir).jobs.at(-1).trigger.policy, 'age')
  autopilot.stop()
})

// ── C. 与 idle-settle 的关系：两条独立的钟，不重复调用 ──────────────────────
test('长时间停顿：idle-settle 先结算尾窗，年龄钟到期后弃权，全程 1 次调用', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: T0 })
  const story = makeStory()
  const { host, calls } = fakeHost({ dir: story.dir, batchAgeMs: 150, idleGraceMs: 30 })
  const autopilot = makeAutopilot(host, { batchAgeMs: 150, idleGraceMs: 30 })
  const base = Date.now()
  for (let i = 0; i < 5; i += 1) story.addTurn(i, { at: base + i })
  autopilot.noteTurn(STORY)
  assert.equal(autopilot.noteIdle(SESSION).status, 'armed')
  // 静置宽限精确为 30ms：到点先结算尾窗。
  t.mock.timers.tick(30)
  await autopilot.drain()
  assert.equal(calls.length, 1, 'idle-settle 应先结算')
  assert.equal(calls[0].triggerKind, 'idle-settle')
  assert.equal(calls[0].at, base + 30, 'idle-settle 应在宽限到期时触发')
  assert.equal(autopilot.snapshot(STORY).pending, 0)
  // 等到年龄钟本应到期的时刻（t0+150）：pending 已清空，不应再产生第二次调用。
  t.mock.timers.tick(120)
  await autopilot.drain()
  assert.equal(calls.length, 1, '年龄钟到期不得重复调用')
  t.mock.timers.tick(300)
  await autopilot.drain()
  assert.equal(calls.length, 1, '年龄钟到期后继续等待也不得重复调用')
  autopilot.stop()
})

test('新一轮撤掉 idle-settle 计时器，但批次年龄钟继续（两条钟不同 key）', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: T0 })
  const story = makeStory()
  const { host, calls } = fakeHost({ dir: story.dir, batchAgeMs: 90, idleGraceMs: 20 })
  const autopilot = makeAutopilot(host, { batchAgeMs: 90, idleGraceMs: 20 })
  const base = Date.now()
  for (let i = 0; i < 5; i += 1) story.addTurn(i, { at: base + i })
  autopilot.noteTurn(STORY)
  autopilot.noteIdle(SESSION)
  autopilot.noteBusy(SESSION)
  t.mock.timers.tick(45)
  await autopilot.drain()
  assert.equal(calls.length, 0, 'idle-settle 计时器已被撤掉')
  // 再推进 45ms 到 base+90 的年龄 deadline：批次年龄钟不依赖会话活跃度，仍然到期。
  t.mock.timers.tick(45)
  await autopilot.drain()
  assert.equal(calls.length, 1, '年龄钟仍然到期')
  assert.equal(calls[0].at, base + 90, '年龄钟按原 deadline 到期')
  t.mock.timers.tick(200)
  await autopilot.drain()
  assert.equal(calls.length, 1, '到期后继续等待不得重复调用')
  assert.equal(readQueue(story.dir).jobs.at(-1).trigger.policy, 'age')
  autopilot.stop()
})

test('不足 5 轮时 idle-settle / author-ask 仍可用（M0 能力保留，且不属于周期整理）', async () => {
  const story = makeStory()
  const { host, calls } = fakeHost({ dir: story.dir, batchAgeMs: 180_000, idleGraceMs: 20, facts: [{ id: 'f1', proposition: '明天改走东侧路线，通知码是石径九。', secretFrom: ['ye'] }] })
  const autopilot = makeAutopilot(host, { idleGraceMs: 20 })
  const base = Date.now()
  story.addTurn(0, { at: base })
  story.addTurn(1, { at: base + 1 })
  assert.equal(autopilot.noteTurn(STORY).trigger, 'below-min')
  assert.equal(autopilot.noteQuery(SESSION, '叶宁追问路线').status, 'queued')
  await autopilot.drain()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].triggerKind, 'author-ask')
  autopilot.stop()
})

// ── D. 幂等 / 重复事件 / 后台任务未完成 / 非阻塞 ────────────────────────────
test('重复事件与已覆盖窗口：同一窗口只调用一次', async () => {
  const story = makeStory()
  const { host, calls } = fakeHost({ dir: story.dir, batchAgeMs: 3_600_000 })
  const autopilot = makeAutopilot(host, { batchAgeMs: 3_600_000 })
  const base = Date.now()
  for (let i = 0; i < 8; i += 1) story.addTurn(i, { at: base + i })
  const entry = story.events.at(-1)
  assert.equal(autopilot.noteTurn(STORY, entry).status, 'queued')
  await autopilot.drain()
  assert.equal(calls.length, 1)
  // 同一 turn/end 重放：recordTurn 层的 deduped 已挡住；即使直接再 noteTurn 也不能新增调用。
  const again = autopilot.noteTurn(STORY, entry)
  assert.equal(['already-covered', 'not-due', 'busy'].includes(again.status), true)
  await autopilot.drain()
  assert.equal(calls.length, 1)
  assert.equal(readQueue(story.dir).stats.ran, 1)
  autopilot.stop()
})

test('后台任务尚未完成：强制轮次返回 busy，不产生第二个并发批次', async () => {
  const story = makeStory()
  let release
  const gate = new Promise(done => { release = done })
  const { host, calls } = fakeHost({ dir: story.dir, batchAgeMs: 3_600_000, beforeRun: async () => { await gate } })
  const autopilot = makeAutopilot(host, { batchAgeMs: 3_600_000 })
  const base = Date.now()
  for (let i = 0; i < 8; i += 1) story.addTurn(i, { at: base + i })
  assert.equal(autopilot.noteTurn(STORY).status, 'queued')
  // 模型调用挂起在 gate 上：noteTurn 同步返回时任务已启动并处于 running。
  assert.equal(calls.length, 1)
  assert.equal(autopilot.snapshot(STORY).inflight, true)
  assert.equal(readQueue(story.dir).jobs.at(-1).status, 'running')
  // 第 9、10 轮仍满足强制条件，但 ACTIVE 单任务闸必须挡住。
  for (let i = 8; i < 10; i += 1) {
    const r = autopilot.noteTurn(STORY, story.addTurn(i, { at: Date.now() }))
    assert.equal(r.status, 'busy')
  }
  assert.equal(autopilot.enqueue(STORY, { kind: 'batch-window', reason: 'duplicate-check' }).status, 'busy')
  assert.equal(calls.length, 1)
  release()
  await autopilot.drain()
  assert.equal(calls.length, 1, '释放后也不应补跑第二个批次')
  assert.equal(autopilot.snapshot(STORY).metrics.ran, 1)
  autopilot.stop()
})

test('非阻塞：noteTurn 在模型调用挂起时立即返回', async () => {
  const story = makeStory()
  let release
  const gate = new Promise(done => { release = done })
  const { host, calls } = fakeHost({ dir: story.dir, batchAgeMs: 3_600_000, beforeRun: async () => { await gate } })
  const autopilot = makeAutopilot(host, { batchAgeMs: 3_600_000 })
  const base = Date.now()
  for (let i = 0; i < 8; i += 1) story.addTurn(i, { at: base + i })
  const result = autopilot.noteTurn(STORY)
  assert.equal(result.status, 'queued')
  // 模型调用仍挂在 gate 上，但 noteTurn 已同步返回：结构性证明不等待模型。
  assert.equal(calls.length, 1, '后台任务已启动但尚未完成')
  assert.equal(autopilot.snapshot(STORY).inflight, true, 'noteTurn 必须同步返回，不得等待模型')
  assert.equal(readQueue(story.dir).jobs.at(-1).status, 'running')
  release()
  await autopilot.drain()
  autopilot.stop()
})

// ── E. 重启恢复 ────────────────────────────────────────────────────────────
test('重启恢复：5–7 轮且年龄未到 180s 只重挂年龄钟，不立即入队', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: T0 })
  const story = makeStory()
  const { host, calls } = fakeHost({ dir: story.dir, batchAgeMs: 3_600_000 })
  const autopilot = makeAutopilot(host, { batchAgeMs: 3_600_000 })
  const base = Date.now()
  for (let i = 0; i < 6; i += 1) story.addTurn(i, { at: base + i })
  autopilot.noteTurn(STORY)
  assert.equal(calls.length, 0)
  // 模拟进程重启：新建实例并 start()（resumeDelayMs=5）
  const restarted = makeAutopilot(host, { batchAgeMs: 3_600_000, resumeDelayMs: 5 })
  restarted.start()
  t.mock.timers.tick(4)
  await restarted.drain()
  assert.equal(calls.length, 0, '重启延迟未满不得恢复调度')
  t.mock.timers.tick(1)
  await restarted.drain()
  assert.equal(calls.length, 0, '未到期的窗口不得因重启被提前整理')
  assert.equal(restarted.plan(STORY).trigger, 'waiting-age')
  restarted.stop()
  autopilot.stop()
})

test('重启恢复：年龄已过期或达到 8 轮会补一次整理，且只一次', async () => {
  const overdue = makeStory()
  const base = Date.now() - 181_000
  for (let i = 0; i < 6; i += 1) overdue.addTurn(i, { at: base + i })
  const a = fakeHost({ dir: overdue.dir, batchAgeMs: 180_000 })
  const ap = makeAutopilot(a.host)
  ap.resume()
  await ap.drain()
  assert.equal(a.calls.length, 1)
  assert.equal(readQueue(overdue.dir).jobs.at(-1).trigger.policy, 'age')
  ap.stop()

  const forced = makeStory()
  const fresh = Date.now()
  for (let i = 0; i < 8; i += 1) forced.addTurn(i, { at: fresh + i })
  const b = fakeHost({ dir: forced.dir, batchAgeMs: 180_000 })
  const bp = makeAutopilot(b.host)
  bp.resume()
  await bp.drain()
  assert.equal(b.calls.length, 1)
  assert.equal(readQueue(forced.dir).jobs.at(-1).trigger.policy, 'forced')
  bp.stop()
})

test('重启恢复：中断任务计入失败预算并进入冷却，resume 不立即重跑', async () => {
  const story = makeStory()
  const { host, calls } = fakeHost({ dir: story.dir, batchAgeMs: 3_600_000 })
  // 冷却窗口须显著长于用例本身的执行耗时，避免并行满载时 40ms 默认值已过期造成假失败。
  const first = makeAutopilot(host, { batchAgeMs: 3_600_000, cooldownBaseMs: 60_000 })
  const base = Date.now()
  for (let i = 0; i < 8; i += 1) story.addTurn(i, { at: base + i })
  const queue = readQueue(story.dir) ?? { schema: 'sekai-semantic-queue/1', storyId: STORY, jobs: [] }
  queue.jobs.push({ jobId: 'sq-interrupted', kind: 'batch-window', status: 'running', attempts: 1, window: { fromSeq: 2, toSeq: 9, eventIds: [] }, createdAt: base })
  writeQueue(story.dir, queue)
  const recovered = first.recover(STORY)
  assert.equal(recovered.notes[0].action, 'failed')
  assert.ok(readQueue(story.dir).cooldownUntil > Date.now())
  first.resume()
  await first.drain()
  assert.equal(calls.length, 0, '冷却期内 resume 不得产生调用')
  first.stop()
})
