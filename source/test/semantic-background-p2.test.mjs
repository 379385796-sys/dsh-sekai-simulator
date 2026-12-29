/**
 * Phase 02 背景整理定向回归：GPT-01 事件级覆盖，以及人工补账的持久债务优先。
 * 只覆盖 scheduler/runner 的公开行为；完整自动调度见 autopilot.test.mjs。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { makeBoundEvent, CARDS } from '../../probes/lib/bound.mjs'
import { appendPass, readPasses } from '../semantic/pass.js'
import { coverageState, coveredSeq, pendingTurns, semanticConfig } from '../semantic/scheduler.js'
import { runSemanticPass } from '../semantic/runner.js'

const P = '明天改走东侧路线，通知码是石径九。'
const longBody = `许诚把地图摊开。${'雨声落在铁皮顶上，屋里的人都没有说话。'.repeat(40)}“${P}”叶宁点头。`
const makeTurn = (seq, body = `许诚把地图摊开，指尖点在东侧：“${P}”叶宁点头。第 ${seq} 次。`) => makeBoundEvent({
  storyId: 's', sessionId: 'session', seq, turn: seq - 1, body,
  present: ['许诚', '叶宁'], scene: { time: '傍晚', location: '测绘站', sound: '安静' },
})

const sealedRan = (storyDir, { window, excluded = [], batchId = 'p2-test' }) => appendPass(storyDir, {
  storyId: 's', batchId, window, trigger: { kind: 'batch-window', detail: null }, excluded,
  status: 'ran', finish: 'stop', decisions: { accepted: [], beliefs: [], undecided: [], rejected: [] },
})

test('GPT-01: 水位不冒充覆盖；空洞轮次按实际事件待整理，不可验证事件有限重试后显式延期', () => {
  const storyDir = mkdtempSync(join(tmpdir(), 'sekai-p2-hole-'))
  const t1 = makeTurn(1).event
  const t2 = makeTurn(2).event
  const t3 = makeTurn(3).event
  const events = [t1, t2, t3]
  const excluded = [{ eventId: t2.id, seq: t2.seq, reason: 'full-text-unavailable', tier: 'excerpt-only' }]
  const holePass = () => sealedRan(storyDir, {
    window: { fromSeq: t1.seq, toSeq: t3.seq, eventIds: [t1.id, t3.id] }, excluded,
  })
  holePass()
  let passes = readPasses(storyDir)
  let coverage = coverageState(events, passes)
  // 首尾都处理过，不能因为 toSeq 已越过中间轮次就把它当已覆盖。
  assert.deepEqual([...coverage.coveredIds].sort(), [t1.id, t3.id].sort())
  assert.deepEqual(coverage.pending.map(event => event.id), [t2.id])
  assert.equal(coverage.coveredSeq, t3.seq, '水位仅作诊断，仍可显示历史最大已处理序号')
  assert.equal(coveredSeq(passes), t3.seq)
  // 人工补账可以优先偿还这一笔实际债务。
  assert.deepEqual(pendingTurns(events, passes, { excludedRetryLimit: Infinity }).map(event => event.id), [t2.id])

  holePass()
  passes = readPasses(storyDir)
  coverage = coverageState(events, passes)
  // 两次真实不可验证尝试后显式延期：不再阻塞后续自动窗口，也不假装已覆盖。
  assert.deepEqual(coverage.pending, [])
  assert.deepEqual(coverage.deferred.map(event => event.id), [t2.id])
  assert.equal(coverage.coveredIds.has(t2.id), false)
  assert.deepEqual(pendingTurns(events, passes), [])

  // 证据恢复后的一次真实处理会正常计入覆盖，延期状态自然消失。
  sealedRan(storyDir, {
    window: { fromSeq: t2.seq, toSeq: t3.seq, eventIds: [t2.id, t3.id] }, batchId: 'p2-repaired',
  })
  coverage = coverageState(events, readPasses(storyDir))
  assert.equal(coverage.coveredIds.has(t2.id), true)
  assert.deepEqual(coverage.deferred, [])
  assert.deepEqual(coverage.pending, [])
})

test('GPT-01: 人工整理优先偿还被旧窗口跳过、如今正文已恢复的持久债务', async () => {
  const storyDir = mkdtempSync(join(tmpdir(), 'sekai-p2-manual-debt-'))
  const good1 = makeTurn(1).event
  const long = makeTurn(2, longBody)
  const good3 = makeTurn(3).event
  sealedRan(storyDir, {
    window: { fromSeq: good1.seq, toSeq: good3.seq, eventIds: [good1.id, good3.id] },
    excluded: [{ eventId: long.event.id, seq: long.event.seq, reason: 'full-text-unavailable', tier: 'excerpt-only' }],
  })
  const requests = []
  const result = await runSemanticPass({
    storyDir, storyId: 's', events: [good1, long.event, good3], passes: readPasses(storyDir),
    cast: CARDS, triggerKind: 'manual', config: semanticConfig({ every: 3 }),
    nativeEvents: long.nativeEvents,
    call: async request => {
      requests.push(request)
      return { ok: true, status: 'host-model', finish: { kind: 'stop' }, text: '{"candidates":[]}' }
    },
  })
  assert.equal(result.status, 'ran')
  // 旧实现会把最近三轮全部重放；正确行为是只补那笔未覆盖债务。
  assert.deepEqual(result.pass.window.eventIds, [long.event.id])
  assert.equal(result.pass.window.fromSeq, long.event.seq)
  assert.equal(result.pass.window.toSeq, long.event.seq)
  assert.equal(requests.length, 1)
  assert.match(requests[0].user, /雨声落在铁皮顶上/)
  assert.doesNotMatch(requests[0].user, /第 1 次|第 3 次/)
})
