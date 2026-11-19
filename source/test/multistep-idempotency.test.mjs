import { seedBinding } from './fixtures/seed-binding.mjs'
/**
 * M5-B · 多 step 上下文帧幂等：定向测试（确定性、零 Provider、零网络）。
 *
 * 覆盖：
 *  S1 同 revision 连续 step 只写一份帧，且每步准入允许；
 *  S2 revision 变化时先退休旧帧、再引入新帧；
 *  S3 复用前的再次核验失败 → unresolved（准入拒绝）；
 *  S4 复用帧被外部遮蔽 → 不重复写，缺帧保守拒绝；
 *  S5 同一步重复 reconcile（重试）不重复写；
 *  S6 Fork 继承的父帧不被复用，按既有契约替换；
 *  S7 多个活跃帧时不做复用；
 *  S8 M5-A 拒绝矩阵不退化（父帧/重复帧仍拒绝）；
 *  S9 冷恢复后同 revision 仍复用同一身份；
 *  S10 未装配 / 关闭生命周期时行为不变。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { RoleplayLabService } from '../index.js'
import {
  CONTEXT_SOURCE, RETIRED_SOURCE, contextProjection, prepareContext, reusableContext, verifyReusedContext,
} from '../context-lifecycle.js'

const SESSION = 'session-m5b-multi'
const PARENT = 'session-m5b-parent'

const fold = session => session.snapshotEvents().reduce(contextProjection.apply, contextProjection.init())
const framesOf = session => session.deriveMessages().filter(message => message.source?.kind === CONTEXT_SOURCE)

function partsFor(storyId, stateText = '状态一') {
  return {
    scene: '回廊', state: stateText, cognition: '奥琳只知道门后有人。', memory: '',
    meta: { storyId, stateVersion: 1, sceneHash: 'scene-hash', rulePackVersion: 1, ruleHash: 'rule-hash', cardHashes: [] },
    evidenceInputs: {
      ledger: { events: [{ seq: 0, kind: 'turn' }], lastSeq: 0, consistent: true },
      story: { id: storyId, sceneVersion: 1 }, cards: [], consistent: true,
    },
  }
}

function makeService({ contextStateOf } = {}) {
  const ctx = new Context()
  const sessions = new Map()
  class Agents extends Service {
    constructor(c) { super(c, 'agents') }
    get(id) { const session = sessions.get(String(id)); return session ? { session } : undefined }
  }
  class Sessions extends Service {
    constructor(c) { super(c, 'sessions') }
    get(id) { return sessions.get(String(id)) }
  }
  new Agents(ctx); new Sessions(ctx)
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-m5b-'))
  const service = new RoleplayLabService(
    ctx, { dataDir, contextLifecycle: true },
    contextStateOf ?? (session => fold(session)),
  )
  return { ctx, service, sessions }
}

async function fixture() {
  const env = makeService()
  const created = await env.service.createStory({ title: 'M5-B 多 step' })
  const storyId = created.story.id
  await seedBinding(env.service, SESSION, storyId)
  const session = Session.create(SessionId(SESSION))
  env.sessions.set(SESSION, session)
  return { ...env, storyId, session }
}

/** 宿主一步：prepare → reconcile（append 前）→ 追加 decision.messages。 */
function step(service, session, parts, position) {
  const prepared = service.prepareContextView(session, parts, position)
  const outcome = service.reconcileContextView(session, parts, position, prepared)
  if (prepared?.message) session.append('user/message', prepared.message, { surfaceOp: 'append' })
  return { prepared, outcome, diagnostics: service.contextDiagnostics.get(session) }
}

const decide = (service, sessionId = SESSION) => service.admitRequest({ sessionId, messages: service.ctx.get('agents').get(sessionId).session.deriveMessages() })

// ── S1 ──────────────────────────────────────────────────────────────────────

test('S1 同一 revision 连续三个 step 只写一份帧，每步准入允许', async () => {
  const env = await fixture()
  const parts = partsFor(env.storyId)
  const seen = []
  for (let n = 1; n <= 3; n += 1) {
    const ran = step(env.service, env.session, parts, { turn: 1, step: n })
    seen.push({
      appended: Boolean(ran.prepared?.message), reuse: Boolean(ran.prepared?.reuse),
      reused: ran.diagnostics.reused, frames: framesOf(env.session).length,
    })
    const verdict = decide(env.service)
    assert.equal(verdict.decision, 'allow')
    assert.equal(verdict.counts.ownFrames, 1)
    assert.equal(verdict.unresolved.length, 0)
  }
  const contextAppends = env.session.snapshotEvents()
    .filter(event => event.type === 'user/message' && event.data?.source?.kind === CONTEXT_SOURCE)
  assert.equal(contextAppends.length, 1)
  assert.equal(env.session.snapshotEvents().filter(event => event.type === 'developer/message').length, 0)
  assert.deepEqual(seen.map(item => item.appended), [true, false, false])
  assert.deepEqual(seen.map(item => item.reuse), [false, true, true])
  assert.deepEqual(seen.map(item => item.frames), [1, 1, 1])
})

// ── S2 ──────────────────────────────────────────────────────────────────────

test('S2 revision 变化时先退休旧帧再引入新帧，模型请求始终只有一份', async () => {
  const env = await fixture()
  const first = step(env.service, env.session, partsFor(env.storyId, '状态一'), { turn: 1, step: 1 })
  const oldId = first.prepared.message.id
  const oldSeq = env.session.snapshotEvents().find(event => event.data?.id === oldId)?.seq
  const nextParts = partsFor(env.storyId, '状态二')
  const prepared = env.service.prepareContextView(env.session, nextParts, { turn: 2, step: 1 })
  assert.equal(prepared.reuse, null)
  env.service.reconcileContextView(env.session, nextParts, { turn: 2, step: 1 }, prepared)
  const outcome = env.service.contextDiagnostics.get(env.session)
  // 退休发生在 append 之前：此刻 surface 已不含旧帧。
  assert.equal(framesOf(env.session).length, 0)
  assert.equal(outcome.retired.length, 1)
  assert.equal(outcome.retired[0].messageId, oldId)
  assert.equal(outcome.retired[0].seq, oldSeq)
  env.session.append('user/message', prepared.message, { surfaceOp: 'append' })
  const frames = framesOf(env.session)
  assert.equal(frames.length, 1)
  assert.notEqual(frames[0].id, oldId)
  assert.ok(JSON.stringify(env.session.snapshotEvents()).includes('状态一'))
  assert.ok(!JSON.stringify(frames).includes('状态一'))
  assert.equal(decide(env.service).decision, 'allow')
})

// ── S3 ──────────────────────────────────────────────────────────────────────

test('S3 复用核验失败（内容被改写）报告 unresolved，准入拒绝而不是静默复用', async () => {
  const env = await fixture()
  const parts = partsFor(env.storyId)
  step(env.service, env.session, parts, { turn: 1, step: 1 })
  const proxy = {
    id: env.session.id,
    surface: env.session.surface,
    snapshotEvents: () => env.session.snapshotEvents(),
    deriveMessages: () => env.session.deriveMessages().map(message => message.source?.kind === CONTEXT_SOURCE
      ? { ...message, content: [{ type: 'text', text: '被外部改写的帧' }] }
      : message),
    append: (...args) => env.session.append(...args),
  }
  env.sessions.set(SESSION, proxy)
  const prepared = env.service.prepareContextView(proxy, parts, { turn: 1, step: 2 })
  assert.ok(prepared.reuse, '投影里仍有一份 revision 相同的活跃帧')
  env.service.reconcileContextView(proxy, parts, { turn: 1, step: 2 }, prepared)
  const diagnostics = env.service.contextDiagnostics.get(proxy)
  assert.equal(diagnostics.reused, false)
  assert.equal(diagnostics.unresolved.length, 1)
  assert.equal(diagnostics.unresolved[0].reason, 'reuse-frame-not-verifiable')
  const verdict = decide(env.service)
  assert.equal(verdict.decision, 'deny')
  assert.equal(verdict.refusal.code, 'E_ADMISSION_UNRESOLVED_OWN_FRAME')
})

// ── S4 ──────────────────────────────────────────────────────────────────────

test('S4 复用帧在 reconcile 前被外部遮蔽：不重复写，缺帧保守拒绝', async () => {
  const env = await fixture()
  const parts = partsFor(env.storyId)
  step(env.service, env.session, parts, { turn: 1, step: 1 })
  const prepared = env.service.prepareContextView(env.session, parts, { turn: 1, step: 2 })
  assert.ok(prepared.reuse)
  const seq = prepared.reuse.seq
  // 另一个插件在 pre-step 与 agent/request 之间遮蔽了这份帧。
  env.session.append('developer/message', {
    turn: 1, step: 2,
    message: { id: 'foreign-retire', role: 'developer', content: [], source: { kind: 'plugin:foreign/retire' } },
  }, { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] })
  assert.equal(framesOf(env.session).length, 0)
  env.service.reconcileContextView(env.session, parts, { turn: 1, step: 2 }, prepared)
  const diagnostics = env.service.contextDiagnostics.get(env.session)
  assert.equal(diagnostics.reused, false)
  assert.equal(diagnostics.unresolved.length, 1)
  assert.equal(env.session.snapshotEvents().filter(event => event.type === 'user/message' && event.data?.source?.kind === CONTEXT_SOURCE).length, 1)
  const verdict = decide(env.service)
  assert.equal(verdict.decision, 'deny')
  assert.equal(verdict.refusal.code, 'E_ADMISSION_OWN_FRAME_MISSING')
})

// ── S5 ──────────────────────────────────────────────────────────────────────

test('S5 同一步重复 reconcile（请求重试）不产生第二条帧', async () => {
  const env = await fixture()
  const parts = partsFor(env.storyId)
  const prepared = env.service.prepareContextView(env.session, parts, { turn: 1, step: 1 })
  const first = env.service.reconcileContextView(env.session, parts, { turn: 1, step: 1 }, prepared)
  env.session.append('user/message', prepared.message, { surfaceOp: 'append' })
  const second = env.service.reconcileContextView(env.session, parts, { turn: 1, step: 1 }, prepared)
  assert.ok(first)
  assert.equal(second, null)
  assert.equal(framesOf(env.session).length, 1)
  assert.equal(env.service.contextDiagnostics.get(env.session).reused, true)
  assert.equal(decide(env.service).decision, 'allow')
})

// ── S6 ──────────────────────────────────────────────────────────────────────

test('S6 Fork 继承的父帧不被复用：身份不同就必须退休后重建', async () => {
  const env = await fixture()
  const parts = partsFor(env.storyId)
  const parent = Session.create(SessionId(PARENT))
  env.sessions.set(PARENT, parent)
  const parentMessage = prepareContext(PARENT, parts, { turn: 1, step: 1 })
  parent.append('user/message', parentMessage, { surfaceOp: 'append' })
  // 子会话继承父日志（宿主 Fork 的真实形态：同故事、同 revision、不同 sessionId）。
  const child = Session.create(SessionId(SESSION), parent.snapshotEvents())
  env.sessions.set(SESSION, child)
  const prepared = env.service.prepareContextView(child, parts, { turn: 1, step: 1 })
  assert.equal(prepared.reuse, null)
  assert.ok(prepared.message)
  assert.notEqual(prepared.message.id, parentMessage.id)
  env.service.reconcileContextView(child, parts, { turn: 1, step: 1 }, prepared)
  const outcome = env.service.contextDiagnostics.get(child)
  assert.equal(outcome.retired.length, 1)
  assert.equal(outcome.retired[0].messageId, parentMessage.id)
  child.append('user/message', prepared.message, { surfaceOp: 'append' })
  const frames = framesOf(child)
  assert.equal(frames.length, 1)
  assert.equal(frames[0].source.sessionId, SESSION)
  // 父会话不受影响。
  assert.equal(framesOf(parent).length, 1)
  assert.equal(framesOf(parent)[0].id, parentMessage.id)
  assert.equal(decide(env.service, SESSION).decision, 'allow')
})

// ── S7 ──────────────────────────────────────────────────────────────────────

test('S7 多个活跃帧时不做复用，按既有契约收敛为一份', async () => {
  const env = await fixture()
  const parts = partsFor(env.storyId)
  step(env.service, env.session, parts, { turn: 1, step: 1 })
  // 模拟历史遗留：surface 上多出一份同 revision 的帧（不同 id）。
  const duplicate = prepareContext(SESSION, parts, { turn: 1, step: 2 })
  env.session.append('user/message', duplicate, { surfaceOp: 'append' })
  assert.equal(framesOf(env.session).length, 2)
  const prepared = env.service.prepareContextView(env.session, parts, { turn: 1, step: 2 })
  assert.equal(prepared.reuse, null)
  env.service.reconcileContextView(env.session, parts, { turn: 1, step: 2 }, prepared)
  assert.equal(env.service.contextDiagnostics.get(env.session).retired.length, 2)
  env.session.append('user/message', prepared.message, { surfaceOp: 'append' })
  assert.equal(framesOf(env.session).length, 1)
  assert.equal(decide(env.service).decision, 'allow')
})

// ── S8 ──────────────────────────────────────────────────────────────────────

test('S8 复用后注入父帧，M5-A 准入仍拒绝', async () => {
  const env = await fixture()
  const parts = partsFor(env.storyId)
  step(env.service, env.session, parts, { turn: 1, step: 1 })
  step(env.service, env.session, parts, { turn: 1, step: 2 })
  assert.equal(decide(env.service).decision, 'allow')
  const parentFrame = prepareContext(PARENT, parts, { turn: 1, step: 1 })
  env.session.append('user/message', parentFrame, { surfaceOp: 'append' })
  const foreign = decide(env.service)
  assert.equal(foreign.refusal.code, 'E_ADMISSION_FRAME_FOREIGN_SESSION')
})

test('S8b 复用后出现重复帧，M5-A 准入拒绝 MULTIPLE_ACTIVE_FRAMES', async () => {
  const env = await fixture()
  const parts = partsFor(env.storyId)
  step(env.service, env.session, parts, { turn: 1, step: 1 })
  step(env.service, env.session, parts, { turn: 1, step: 2 })
  assert.equal(decide(env.service).decision, 'allow')
  const copy = prepareContext(SESSION, parts, { turn: 1, step: 3 })
  env.session.append('user/message', copy, { surfaceOp: 'append' })
  const multiple = decide(env.service)
  assert.equal(multiple.refusal.code, 'E_ADMISSION_MULTIPLE_ACTIVE_FRAMES')
  assert.equal(multiple.counts.ownFrames, 2)
})

// ── S9 ──────────────────────────────────────────────────────────────────────

test('S9 冷恢复（重放日志）后同 revision 仍复用同一身份', async () => {
  const env = await fixture()
  const parts = partsFor(env.storyId)
  step(env.service, env.session, parts, { turn: 1, step: 1 })
  const firstId = framesOf(env.session)[0].id
  const restored = Session.create(SessionId(SESSION), env.session.snapshotEvents())
  env.sessions.set(SESSION, restored)
  const prepared = env.service.prepareContextView(restored, parts, { turn: 1, step: 2 })
  assert.equal(prepared.reuse?.id, firstId)
  env.service.reconcileContextView(restored, parts, { turn: 1, step: 2 }, prepared)
  assert.equal(framesOf(restored).length, 1)
  assert.equal(framesOf(restored)[0].id, firstId)
  const contextAppends = restored.snapshotEvents()
    .filter(event => event.type === 'user/message' && event.data?.source?.kind === CONTEXT_SOURCE)
  assert.equal(contextAppends.length, 1, '冷恢复后复用不应再写第二份帧')
  assert.equal(decide(env.service).decision, 'allow')
})

// ── S10 ─────────────────────────────────────────────────────────────────────

test('S10 未装配 / 关闭生命周期时不产生帧，也不误退休', async () => {
  const env = await fixture()
  assert.equal(env.service.prepareContextView(env.session, null, { turn: 1, step: 1 }), null)
  env.service.config.contextLifecycle = false
  assert.equal(env.service.prepareContextView(env.session, partsFor(env.storyId), { turn: 1, step: 1 }), null)
  assert.equal(env.session.snapshotEvents().length, 0)
})

test('S11 纯函数边界：reusableContext 只在单帧且身份/修订完全一致时返回条目', () => {
  const session = Session.create(SessionId(SESSION))
  const desired = prepareContext(SESSION, partsFor('story-a'), { turn: 1, step: 1 })
  assert.equal(reusableContext(session, { active: [] }, desired), null)
  const entry = { seq: 3, id: 'frame-1', hash: 'h', storyId: 'story-a', sessionId: SESSION, revision: desired.source.revision }
  assert.equal(reusableContext(session, { active: [entry] }, desired), entry)
  assert.equal(reusableContext(session, { active: [entry, { ...entry, seq: 4, id: 'frame-2' }] }, desired), null)
  assert.equal(reusableContext(session, { active: [{ ...entry, revision: 'other' }] }, desired), null)
  assert.equal(reusableContext(session, { active: [{ ...entry, sessionId: PARENT }] }, desired), null)
  assert.equal(reusableContext(session, { active: [{ ...entry, storyId: 'story-b' }] }, desired), null)
  assert.equal(verifyReusedContext(session, { active: [entry] }, entry).verified, false, '空 surface 不能证明复用')
})

test('S12 退休事件仍保留原始事件，只做 surface 遮蔽', async () => {
  const env = await fixture()
  const first = step(env.service, env.session, partsFor(env.storyId, '旧状态'), { turn: 1, step: 1 })
  const firstId = first.prepared.message.id
  const oldText = '旧状态'
  step(env.service, env.session, partsFor(env.storyId, '新状态'), { turn: 1, step: 2 })
  const raw = JSON.stringify(env.session.snapshotEvents())
  assert.ok(raw.includes(firstId))
  assert.ok(raw.includes(oldText))
  assert.ok(!JSON.stringify(env.session.deriveMessages()).includes(oldText))
  const retired = env.session.snapshotEvents().filter(event => event.data?.message?.source?.kind === RETIRED_SOURCE)
  assert.equal(retired.length, 1)
  assert.equal(retired[0].data.message.source.previousMessageId, firstId)
  assert.deepEqual(retired[0].sourceEventSeqs, [retired[0].surfaceOp.startSeq])
})
