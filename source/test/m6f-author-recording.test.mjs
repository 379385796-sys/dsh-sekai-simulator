/**
 * M6-F · 宿主原生作者消息绑定（纯函数定向测试）。
 *
 * 事件顺序按 M6-E 在 DSH 0.2.2-rc.1 / Cordis 4.1.0 的真实宿主快照复刻：
 *   turn/start → user/message(kind=user) → user/message(runtime-context)
 *   → user/message(roleplay-lab/context) → request/header → assistant/message → turn/end
 * 合成角色、合成故事，零 Provider、零网络。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveAuthorInput, AUTHOR_BINDING_REFUSAL as R, NATIVE_AUTHOR_KIND } from '../author-input-binding.js'
import { buildTurnEvent } from '../store.js'
import { authorInputTrustFor, digest } from '../evidence.js'

const SESSION = 'session-M6F-A'
const userMsg = (seq, kind, text, extra = {}) => ({
  seq, type: 'user/message', surfaceOp: 'append',
  data: { id: `m-${seq}`, role: 'user', source: { kind }, content: [{ type: 'text', text }] },
  ...extra,
})
const turnStart = (seq, turn) => ({ seq, type: 'turn/start', data: { turn } })
const assistant = (seq, turn, text = '雨还在下。') => ({
  seq, type: 'assistant/message', surfaceOp: 'append',
  data: { turn, message: { id: `a-${seq}`, content: text, source: { kind: 'model' } } },
})
const turnEnd = (seq, turn) => ({ seq, type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })

/** 一轮真实宿主快照：作者消息在 turn/start 之后。 */
function roundOne() {
  return [
    turnStart(5, 1),
    { seq: 8, type: 'system/message', surfaceOp: 'append', data: { role: 'system', source: { kind: 'system-prompt' }, content: 'You are…' } },
    userMsg(9, 'user', '我把钥匙放回桌上。'),
    userMsg(10, 'runtime-context', 'Current runtime context. This snapshot supersedes earlier runtime-context snapshots.'),
    userMsg(11, 'roleplay-lab/context', '【场景：story-M6F｜在场 爱丽、爱丽丝】'),
    { seq: 12, type: 'request/header' },
    assistant(16, 1),
    turnEnd(18, 1),
  ]
}
/** 第二轮：旧代码在这里会误取上一轮 seq 10 的 runtime-context。 */
function roundTwo() {
  return [
    ...roundOne(),
    turnStart(21, 2),
    userMsg(25, 'user', '请把乐谱递给我。'),
    userMsg(26, 'roleplay-lab/context', '【场景：story-M6F｜版本 2】'),
    assistant(28, 2, '爱丽丝合上乐谱。'),
    turnEnd(30, 2),
  ]
}
const base = (events, over = {}) => ({
  events, sessionId: SESSION, turn: 1, startSeq: 5, assistantSeq: 16,
  visibleSeqs: [8, 9, 10, 11, 16], ...over,
})
const failClosed = (result, reason) => {
  assert.equal(result.ok, false, `应为 fail-closed，实际 ok=${result.ok}`)
  assert.equal(result.authorText, '')
  assert.equal(result.authorSeq, null)
  if (reason) assert.equal(result.reason, reason)
}

// ── 1. 正常选取与来源白名单 ────────────────────────────────────────────────

test('M6F-01 首轮：选中宿主原生 user，不取 runtime-context / 插件帧 / system-prompt', () => {
  const r = resolveAuthorInput(base(roundOne()))
  assert.equal(r.ok, true)
  assert.equal(r.authorSeq, 9)
  assert.equal(r.authorText, '我把钥匙放回桌上。')
  assert.equal(r.reason, null)
  assert.deepEqual(r.candidates.map(c => c.sourceKind), [NATIVE_AUTHOR_KIND])
})

test('M6F-02 第二轮：选中本轮作者，绝不借用上一轮 runtime-context 快照', () => {
  const events = roundTwo()
  const r = resolveAuthorInput(base(events, {
    turn: 2, startSeq: 21, assistantSeq: 28, visibleSeqs: [8, 9, 10, 11, 16, 25, 26, 28],
  }))
  assert.equal(r.ok, true)
  assert.equal(r.authorSeq, 25)
  assert.equal(r.authorText, '请把乐谱递给我。')
  assert.ok(!r.authorText.includes('runtime context'))
})

test('M6F-03 跨 turn 窗口：窗口内没有本轮作者时 fail-closed，不借历史轮次', () => {
  // 用第二轮窗口，但删掉本轮作者（模拟作者消息缺失）
  const events = roundTwo().filter(event => event.seq !== 25)
  failClosed(resolveAuthorInput(base(events, {
    turn: 2, startSeq: 21, assistantSeq: 28, visibleSeqs: [8, 9, 10, 11, 16, 26, 28],
  })), R.NO_CANDIDATE)
})

test('M6F-04 非原生来源冒充：runtime-context / 插件帧 / model / tool 均不匹配', () => {
  const impersonators = roundOne().map(event =>
    event.seq === 9 ? userMsg(9, 'runtime-context', '伪装成 runtime-context 的作者文本') : event,
  )
  failClosed(resolveAuthorInput(base(impersonators)), R.NO_CANDIDATE)
  const pluginOnly = roundOne().map(event =>
    event.seq === 9 ? userMsg(9, 'roleplay-lab/context', '伪装成插件帧的作者文本') : event,
  )
  failClosed(resolveAuthorInput(base(pluginOnly)), R.NO_CANDIDATE)
})

test('M6F-05 多 step：窗口内多条非作者 user/message 不影响唯一性', () => {
  const events = roundOne().flatMap(event => event.seq === 12
    ? [userMsg(12, 'runtime-context', '第二个 step 的快照'), userMsg(13, 'roleplay-lab/context', '第二个 step 的帧'), event]
    : [event])
  const r = resolveAuthorInput(base(events, { visibleSeqs: [8, 9, 10, 11, 12, 13, 16] }))
  assert.equal(r.ok, true)
  assert.equal(r.authorText, '我把钥匙放回桌上。')
})

// ── 2. fail-closed 分支 ────────────────────────────────────────────────────

test('M6F-06 歧义：窗口内两条宿主原生 user → fail-closed（最近一条规则被禁止）', () => {
  const events = roundOne().flatMap(event => event.seq === 9
    ? [userMsg(9, 'user', '第一条作者消息'), userMsg(9.1, 'user', '第二条作者消息')]
    : [event])
  // 用整数 seq 重排，确保 int() 生效
  const withIntegerSeqs = events.map((event, index) => ({ ...event, seq: index + 1 }))
  const map = Object.fromEntries(events.map((event, index) => [event.seq, index + 1]))
  const r = resolveAuthorInput(base(withIntegerSeqs, {
    startSeq: map[5], assistantSeq: map[16], visibleSeqs: withIntegerSeqs.map(e => e.seq),
  }))
  failClosed(r, R.AMBIGUOUS)
  assert.equal(r.candidates.length, 2)
})

test('M6F-07 缺 turn/start 或窗口倒挂 → fail-closed', () => {
  failClosed(resolveAuthorInput(base(roundOne(), { startSeq: null })), R.NO_TURN_WINDOW)
  failClosed(resolveAuthorInput(base(roundOne(), { assistantSeq: null })), R.NO_TURN_WINDOW)
  failClosed(resolveAuthorInput(base(roundOne(), { startSeq: 16, assistantSeq: 5 })), R.NO_TURN_WINDOW)
})

test('M6F-08 可见 surface 缺失 / 作者不在 surface → fail-closed', () => {
  failClosed(resolveAuthorInput(base(roundOne(), { visibleSeqs: null })), R.NO_VISIBLE_SURFACE)
  failClosed(resolveAuthorInput(base(roundOne(), { visibleSeqs: [] })), R.NO_VISIBLE_SURFACE)
  failClosed(resolveAuthorInput(base(roundOne(), { visibleSeqs: [8, 10, 11, 16] })), R.NOT_VISIBLE)
})

test('M6F-09 surfaceOp 非 append → fail-closed（顺序无宿主证据）', () => {
  const events = roundOne().map(event => event.seq === 9 ? { ...event, surfaceOp: 'removed' } : event)
  failClosed(resolveAuthorInput(base(events)), R.NOT_APPENDED)
})

test('M6F-10 空作者文本 / 无会话 / 无宿主事件 → fail-closed', () => {
  const empty = roundOne().map(event => event.seq === 9 ? userMsg(9, 'user', '   ') : event)
  failClosed(resolveAuthorInput(base(empty)), R.EMPTY_TEXT)
  failClosed(resolveAuthorInput(base(roundOne(), { sessionId: '' })), R.NO_SESSION)
  failClosed(resolveAuthorInput(base([])), R.NO_HOST_EVENTS)
})

test('M6F-11 跨 session：别的会话的插件帧进入快照也不改变作者判定', () => {
  const events = roundOne().flatMap(event => event.seq === 11
    ? [userMsg(11, 'roleplay-lab/context', '别人的帧', { data: { id: 'm-11', role: 'user', source: { kind: 'roleplay-lab/context', sessionId: 'session-OTHER' }, content: [{ type: 'text', text: '别人的帧' }] } }), event]
    : [event])
  const r = resolveAuthorInput(base(events))
  assert.equal(r.ok, true)
  assert.equal(r.authorText, '我把钥匙放回桌上。')
})

// ── 3. 与既有 A2 信任契约的兼容（不建立第二套身份系统） ────────────────────

test('M6F-12 修复后的选取能通过 authorInputTrustFor 的 hash/长度/前缀/可见性核验', () => {
  const nativeEvents = roundOne()
  const authorText = resolveAuthorInput(base(nativeEvents)).authorText
  const event = {
    ...buildTurnEvent({
      storyId: 'story-M6F', sessionId: SESSION, turnSeq: 18, messageSeq: 16,
      assistantText: '雨还在下。', authorText, scene: {}, actors: [], stateVersion: 1, sceneVersion: 1,
    }),
    id: 'e-000001', seq: 1, status: 'committed',
  }
  assert.equal(event.evidence.authorChars, authorText.length)
  assert.equal(event.evidence.authorTextHash, digest(authorText))
  const trust = authorInputTrustFor({
    events: [event], nativeEvents, sessionId: SESSION, visibleSeqs: [8, 9, 10, 11, 16],
  })
  assert.equal(trust.get('e-000001'), true)
})

test('M6F-13 旧错误选取（runtime-context 快照）不能通过 A2 信任核验', () => {
  const nativeEvents = roundOne()
  const snapshot = 'Current runtime context. This snapshot supersedes earlier runtime-context snapshots.'
  const event = {
    ...buildTurnEvent({
      storyId: 'story-M6F', sessionId: SESSION, turnSeq: 30, messageSeq: 28,
      assistantText: '爱丽丝合上乐谱。', authorText: snapshot, scene: {}, actors: [], stateVersion: 1, sceneVersion: 1,
    }),
    id: 'e-000002', seq: 2, status: 'committed',
  }
  const trust = authorInputTrustFor({
    events: [event], nativeEvents, sessionId: SESSION, visibleSeqs: [8, 9, 10, 11, 16],
  })
  assert.equal(trust.get('e-000002'), undefined)
})

test('M6F-14 fail-closed 的失败空文本不授予作者行动权威', () => {
  const nativeEvents = roundOne()
  const event = {
    ...buildTurnEvent({
      storyId: 'story-M6F', sessionId: SESSION, turnSeq: 18, messageSeq: 16,
      assistantText: '雨还在下。', authorText: '', scene: {}, actors: [], stateVersion: 1, sceneVersion: 1,
    }),
    id: 'e-000003', seq: 3, status: 'committed',
  }
  assert.equal(event.authorScope, '')
  assert.equal(event.evidence.authorChars, 0)
  const trust = authorInputTrustFor({
    events: [event], nativeEvents, sessionId: SESSION, visibleSeqs: [8, 9, 10, 11, 16],
  })
  assert.equal(trust.get('e-000003'), undefined)
})
