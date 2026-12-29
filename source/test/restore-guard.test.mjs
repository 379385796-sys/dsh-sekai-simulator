import { seedBinding } from './fixtures/seed-binding.mjs'
/**
 * M5-C · 冷恢复准入与陈旧上下文帧：定向测试（确定性、零 Provider）。
 *
 *  R1  正常恢复：同 revision 帧被保留，不写事件；
 *  R2  陈旧自有帧：在首轮请求前用既有 replace 契约退休，原始事件保留；
 *  R3  不可验证帧：整体拒绝，不退休任何帧（包括同一会话里的合法帧）；
 *  R4  未登记 Fork 的跨 Session 帧：拒绝，不猜测清理；
 *  R5  已登记 Fork 父帧：安全退休，父会话不受影响；
 *  R6  preset 不匹配：恢复入口直接拒绝；
 *  R7  未绑定会话：保持惰性，不阻断；
 *  R8  投影与 surface 不一致：拒绝；
 *  R9  无法确定退休范围：拒绝；
 *  R10 重复恢复：第二次不再写事件；
 *  R11 空视图：退休陈旧帧且不制造新帧；
 *  R12 恢复拒绝与 M5-A 准入衔接；
 *  R13 非 resume 的创建事件不登记。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { createSession } from './fixtures/rc4-session.mjs'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { RoleplayLabService } from '../index.js'
import {
  CONTEXT_SOURCE, RETIRED_SOURCE, contextProjection, prepareContext,
} from '../context-lifecycle.js'
import { RESTORE_REFUSAL } from '../restore-guard.js'

const SESSION = 'session-m5c'
const PARENT = 'session-m5c-parent'

const fold = session => session.snapshotEvents().reduce(contextProjection.apply, contextProjection.init())
const framesOf = session => session.deriveMessages().filter(message => message.source?.kind === CONTEXT_SOURCE)
const retirementsOf = session => session.snapshotEvents().filter(event => event.type === 'developer/message' && event.data?.message?.source?.kind === RETIRED_SOURCE)

let storySeq = 0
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
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-m5c-'))
  const service = new RoleplayLabService(ctx, { dataDir, contextLifecycle: true }, contextStateOf ?? (session => fold(session)))
  service.sessionPreset = () => ({ available: true, preset: 'roleplay-lab' })
  return { ctx, service, sessions }
}

async function fixture({ bind = true } = {}) {
  const env = makeService()
  const created = await env.service.createStory({ title: `M5-C ${++storySeq}` })
  const storyId = created.story.id
  if (bind) await seedBinding(env.service, SESSION, storyId)
  const session = createSession(SESSION)
  env.sessions.set(SESSION, session)
  const agent = { session, ctx: { get: name => (name === 'roleplayLab' ? env.service : undefined) } }
  return { ...env, storyId, session, agent }
}

/** 写入一份当前视图帧（走 M5-B 的真实服务路径）。 */
function writeFrame(service, session, parts, position = { turn: 1, step: 1 }) {
  const prepared = service.prepareContextView(session, parts, position)
  service.reconcileContextView(session, parts, position, prepared)
  session.append('user/message', prepared.message, { surfaceOp: 'append' })
  return prepared.message
}

// ── R1 ──────────────────────────────────────────────────────────────────────

test('R1 正常恢复：同 revision 帧被保留，不写任何事件', async () => {
  const env = await fixture()
  const parts = partsFor(env.storyId)
  writeFrame(env.service, env.session, parts)
  const before = env.session.snapshotEvents().length
  const note = env.service.noteAgentRestored(env.agent, 'resume')
  assert.equal(note.status, 'pending')
  const guard = env.service.applyRestoreGuard(env.agent, parts, { turn: 2, step: 1 })
  assert.equal(guard.ok, true)
  assert.deepEqual(guard.retired, [])
  assert.equal(guard.kept.length, 1)
  assert.equal(env.session.snapshotEvents().length, before)
  const prepared = env.service.prepareContextView(env.session, parts, { turn: 2, step: 1 })
  assert.equal(prepared.message, null)
  assert.ok(prepared.reuse)
  assert.equal(env.session.snapshotEvents().length, before)
  assert.equal(env.service.lastRestore(SESSION).status, 'done')
})

// ── R2 ──────────────────────────────────────────────────────────────────────

test('R2 陈旧自有帧：首轮请求前退休，原始事件仍在', async () => {
  const env = await fixture()
  const oldParts = partsFor(env.storyId, '旧状态')
  const message = writeFrame(env.service, env.session, oldParts)
  env.session.append('turn/start', { turn: 1 })
  env.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  env.service.noteAgentRestored(env.agent, 'resume')
  const guard = env.service.applyRestoreGuard(env.agent, partsFor(env.storyId, '新状态'), { turn: 2, step: 1 })
  assert.equal(guard.ok, true)
  assert.equal(guard.retired.length, 1)
  assert.equal(guard.retired[0].reason, 'restore-stale')
  assert.equal(guard.retired[0].messageId, message.id)
  assert.equal(framesOf(env.session).length, 0)
  const raw = JSON.stringify(env.session.snapshotEvents())
  assert.ok(raw.includes('旧状态'))
  assert.ok(raw.includes(message.id))
  assert.equal(retirementsOf(env.session).length, 1)
  assert.equal(retirementsOf(env.session)[0].data.message.source.reason, 'restore-stale')
  assert.deepEqual(retirementsOf(env.session)[0].sourceEventSeqs, [retirementsOf(env.session)[0].surfaceOp.startSeq])
  // 第一步随后写入新帧；请求只有一份。
  const prepared = env.service.prepareContextView(env.session, partsFor(env.storyId, '新状态'), { turn: 2, step: 1 })
  assert.ok(prepared.message)
  env.service.reconcileContextView(env.session, partsFor(env.storyId, '新状态'), { turn: 2, step: 1 }, prepared)
  env.session.append('user/message', prepared.message, { surfaceOp: 'append' })
  assert.equal(framesOf(env.session).length, 1)
})

test('R2b 恢复后正文相同但帧身份陈旧：不复用旧帧，首轮退休并写入新帧', async () => {
  const env = await fixture()
  const oldParts = partsFor(env.storyId, '状态一')
  const oldMessage = writeFrame(env.service, env.session, oldParts)
  // Same rendered text, new source revision (scene metadata moved on while the
  // frame body stayed byte-identical). This is the common stateTurnsSinceConfirm
  // shape in production.
  const fresh = partsFor(env.storyId, '状态一')
  fresh.evidenceInputs.story.sceneVersion = 2
  assert.equal(prepareContext(env.session.id, oldParts).source.textHash, prepareContext(env.session.id, fresh).source.textHash)
  assert.notEqual(prepareContext(env.session.id, oldParts).source.revision, prepareContext(env.session.id, fresh).source.revision)
  env.service.noteAgentRestored(env.agent, 'resume')
  const position = { turn: 2, step: 1 }
  const guard = env.service.applyRestoreGuard(env.agent, fresh, { ...position, defer: true })
  assert.equal(guard.ok, true)
  assert.equal(guard.deferred, true)
  assert.equal(guard.retirements, 1)
  const prepared = env.service.prepareContextView(env.session, fresh, position)
  assert.equal(prepared.reuse, null, 'a frame scheduled for restore retirement must not be reused by content identity')
  assert.ok(prepared.message)
  env.service.reconcileContextView(env.session, fresh, position, prepared)
  env.session.append('user/message', prepared.message, { surfaceOp: 'append' })
  const last = env.service.lastRestore(SESSION)
  assert.equal(last.status, 'done')
  assert.equal(last.retired.length, 1)
  assert.equal(last.retired[0].messageId, oldMessage.id)
  assert.equal(retirementsOf(env.session).length, 1)
  assert.equal(retirementsOf(env.session)[0].data.message.source.reason, 'restore-stale')
  assert.equal(framesOf(env.session).length, 1)
  assert.equal(framesOf(env.session)[0].id, prepared.message.id)
  assert.notEqual(framesOf(env.session)[0].id, oldMessage.id)
})

// ── R2c ──────────────────────────────────────────────────────────────────────

test('R2c 恢复帧无法核验：未决结果不得把 deferred 误标为 done', async () => {
  const env = await fixture()
  const parts = partsFor(env.storyId)
  writeFrame(env.service, env.session, parts)
  // Simulate a frame whose stored evidence no longer matches what the session
  // exposes once the restore plan has been accepted: reconcileContext can
  // inspect the node but cannot verify the producer identity, so it returns
  // that frame in `unresolved`.
  let tamper = false
  const proxy = {
    id: env.session.id,
    surface: env.session.surface,
    snapshotEvents: () => env.session.snapshotEvents(),
    deriveMessages: () => env.session.deriveMessages().map(message => (
      tamper && message.source?.kind === CONTEXT_SOURCE
        ? { ...message, source: { ...message.source, textHash: 'tampered-restore-frame' } }
        : message
    )),
    append: (...args) => env.session.append(...args),
  }
  env.sessions.set(SESSION, proxy)
  const agent = { session: proxy, ctx: { get: name => (name === 'roleplayLab' ? env.service : undefined) } }
  env.service.noteAgentRestored(agent, 'resume')
  const fresh = partsFor(env.storyId, '状态二')
  const position = { turn: 2, step: 1 }
  const guard = env.service.applyRestoreGuard(agent, fresh, { ...position, defer: true })
  assert.equal(guard.ok, true)
  assert.equal(guard.deferred, true)
  tamper = true
  const prepared = env.service.prepareContextView(proxy, fresh, position)
  assert.ok(prepared.message)
  env.service.reconcileContextView(proxy, fresh, position, prepared)
  const last = env.service.lastRestore(SESSION)
  assert.equal(last.status, 'deferred')
  assert.equal(last.reason, 'restore-checked-unresolved')
  assert.equal(last.unresolved.length, 1)
  assert.equal(last.unresolved[0].messageId, framesOf(env.session)[0].id)
})

// ── R3 ──────────────────────────────────────────────────────────────────────

test('R3 不可验证帧：整体拒绝，不退休合法帧也不清理坏帧', async () => {
  const env = await fixture()
  const parts = partsFor(env.storyId)
  writeFrame(env.service, env.session, parts)
  const bad = createUserMessage({
    content: [{ type: 'text', text: '伪造帧' }],
    source: {
      kind: CONTEXT_SOURCE, version: 1, sessionId: SESSION, storyId: env.storyId, branchId: env.storyId,
      revision: 'forged', textHash: 'forged', ledgerSeq: 0, revisions: {}, frames: [],
    },
  })
  env.session.append('user/message', bad, { surfaceOp: 'append' })
  env.service.noteAgentRestored(env.agent, 'resume')
  const before = env.session.snapshotEvents().length
  const guard = env.service.applyRestoreGuard(env.agent, parts, { turn: 2, step: 1 })
  assert.equal(guard.ok, false)
  assert.equal(guard.code, RESTORE_REFUSAL.FRAME_UNVERIFIABLE)
  assert.equal(env.session.snapshotEvents().length, before, '拒绝时不得写退休事件')
  assert.equal(framesOf(env.session).length, 2)
  const again = env.service.applyRestoreGuard(env.agent, parts, { turn: 2, step: 1 })
  assert.equal(again.ok, false)
  assert.equal(again.code, RESTORE_REFUSAL.FRAME_UNVERIFIABLE)
  assert.equal(env.session.snapshotEvents().length, before)
})

// ── R4 ──────────────────────────────────────────────────────────────────────

test('R4 未登记 Fork 的跨 Session 帧：拒绝而不是猜测清理', async () => {
  const env = await fixture()
  const parts = partsFor(env.storyId)
  writeFrame(env.service, env.session, parts)
  const foreign = prepareContext(PARENT, parts, { turn: 1, step: 1 })
  env.session.append('user/message', foreign, { surfaceOp: 'append' })
  env.service.noteAgentRestored(env.agent, 'resume')
  const guard = env.service.applyRestoreGuard(env.agent, parts, { turn: 2, step: 1 })
  assert.equal(guard.ok, false)
  assert.equal(guard.code, RESTORE_REFUSAL.FRAME_FOREIGN_SESSION)
  assert.equal(retirementsOf(env.session).length, 0)
  assert.equal(framesOf(env.session).length, 2)
})

// ── R5 ──────────────────────────────────────────────────────────────────────

test('R5 已登记 Fork 父帧：安全退休，父会话不受影响', async () => {
  const env = await fixture()
  const parentStory = (await env.service.createStory({ title: 'M5-C 父故事' })).story.id
  const parentSession = createSession(PARENT)
  env.sessions.set(PARENT, parentSession)
  const parentMessage = writeFrame(env.service, parentSession, partsFor(parentStory))
  // 子会话继承父日志，并绑定到自己的故事。
  const childStory = (await env.service.createStory({ title: 'M5-C 子故事' })).story.id
  const child = createSession(SESSION, parentSession.snapshotEvents())
  env.sessions.set(SESSION, child)
  await seedBinding(env.service, SESSION, childStory)
  env.service.getNativeForkBinding = () => ({
    parentSessionId: PARENT, parentStoryId: parentStory, childSessionId: SESSION, childStoryId: childStory, atSeq: 0,
  })
  const agent = { session: child, ctx: { get: name => (name === 'roleplayLab' ? env.service : undefined) } }
  const note = env.service.noteAgentRestored(agent, 'resume')
  assert.equal(note.status, 'pending')
  const guard = env.service.applyRestoreGuard(agent, partsFor(childStory), { turn: 2, step: 1 })
  assert.equal(guard.ok, true)
  assert.equal(guard.retired.length, 1)
  assert.equal(guard.retired[0].reason, 'restore-inherited-parent')
  assert.equal(guard.retired[0].messageId, parentMessage.id)
  assert.equal(framesOf(child).length, 0)
  assert.equal(framesOf(parentSession).length, 1, '父会话的帧不能被影响')
  assert.equal(framesOf(parentSession)[0].id, parentMessage.id)
})

// ── R6 ──────────────────────────────────────────────────────────────────────

test('R6 preset 不匹配：恢复入口拒绝，不写任何帧', async () => {
  const env = await fixture()
  const parts = partsFor(env.storyId)
  writeFrame(env.service, env.session, parts)
  env.service.sessionPreset = () => ({ available: true, preset: 'standard' })
  const note = env.service.noteAgentRestored(env.agent, 'resume')
  assert.equal(note.status, 'refused')
  assert.equal(note.code, RESTORE_REFUSAL.PRESET_UNVERIFIED)
  const before = env.session.snapshotEvents().length
  const guard = env.service.applyRestoreGuard(env.agent, parts, { turn: 2, step: 1 })
  assert.equal(guard.ok, false)
  assert.equal(guard.code, RESTORE_REFUSAL.PRESET_UNVERIFIED)
  assert.equal(env.session.snapshotEvents().length, before)
})

test('R6b preset 记录缺失：同样拒绝', async () => {
  const env = await fixture()
  env.service.sessionPreset = () => ({ available: true, preset: null })
  const note = env.service.noteAgentRestored(env.agent, 'resume')
  assert.equal(note.status, 'refused')
  assert.equal(note.code, RESTORE_REFUSAL.PRESET_UNVERIFIED)
})

// ── R7 ──────────────────────────────────────────────────────────────────────

test('R7 未绑定会话：保持惰性，不阻断', async () => {
  const env = await fixture({ bind: false })
  const note = env.service.noteAgentRestored(env.agent, 'resume')
  assert.equal(note.status, 'inactive')
  const guard = env.service.applyRestoreGuard(env.agent, null, { turn: 1, step: 1 })
  assert.equal(guard.ok, true)
  assert.equal(guard.skipped, true)
  assert.equal(env.session.snapshotEvents().length, 0)
})

// ── R8 ──────────────────────────────────────────────────────────────────────

test('R8 投影与 surface 不一致：拒绝', async () => {
  const env = makeService({ contextStateOf: () => ({ active: [] }) })
  const created = await env.service.createStory({ title: 'M5-C 冲突' })
  const storyId = created.story.id
  await seedBinding(env.service, SESSION, storyId)
  const session = createSession(SESSION)
  env.sessions.set(SESSION, session)
  const parts = partsFor(storyId)
  // 直接写入一帧；投影读者故意返回空，制造冲突。
  const prepared = prepareContext(SESSION, parts, { turn: 1, step: 1 })
  session.append('user/message', prepared, { surfaceOp: 'append' })
  const agent = { session, ctx: { get: name => (name === 'roleplayLab' ? env.service : undefined) } }
  env.service.noteAgentRestored(agent, 'resume')
  const before = session.snapshotEvents().length
  const guard = env.service.applyRestoreGuard(agent, parts, { turn: 2, step: 1 })
  assert.equal(guard.ok, false)
  assert.equal(guard.code, RESTORE_REFUSAL.PROJECTION_CONFLICT)
  assert.equal(session.snapshotEvents().length, before)
})

// ── R9 ──────────────────────────────────────────────────────────────────────

test('R9 无法确定退休范围：拒绝', async () => {
  const env = await fixture()
  const parts = partsFor(env.storyId)
  writeFrame(env.service, env.session, parts)
  const proxy = {
    id: env.session.id,
    surface: env.session.surface,
    deriveMessages: () => env.session.deriveMessages(),
    snapshotEvents: () => env.session.snapshotEvents().map(event => (
      event.type === 'user/message' && event.data?.source?.kind === CONTEXT_SOURCE ? { ...event, surfaceOp: undefined } : event
    )),
    append: (...args) => env.session.append(...args),
  }
  env.sessions.set(SESSION, proxy)
  const agent = { session: proxy, ctx: { get: name => (name === 'roleplayLab' ? env.service : undefined) } }
  env.service.noteAgentRestored(agent, 'resume')
  const before = env.session.snapshotEvents().length
  const guard = env.service.applyRestoreGuard(agent, parts, { turn: 2, step: 1 })
  assert.equal(guard.ok, false)
  assert.equal(guard.code, RESTORE_REFUSAL.FRAME_RANGE_UNKNOWN)
  assert.equal(env.session.snapshotEvents().length, before)
})

// ── R10 ─────────────────────────────────────────────────────────────────────

test('R10 重复恢复：第二次不再写事件', async () => {
  const env = await fixture()
  const parts = partsFor(env.storyId)
  writeFrame(env.service, env.session, partsFor(env.storyId, '旧状态'))
  env.service.noteAgentRestored(env.agent, 'resume')
  const first = env.service.applyRestoreGuard(env.agent, parts, { turn: 2, step: 1 })
  assert.equal(first.retired.length, 1)
  const afterFirst = env.session.snapshotEvents().length
  const second = env.service.applyRestoreGuard(env.agent, parts, { turn: 2, step: 1 })
  assert.equal(second.skipped, true)
  assert.equal(env.session.snapshotEvents().length, afterFirst)
  // 重新登记（另一次冷恢复）后，若仍是同一帧则什么都不写。
  env.service.noteAgentRestored(env.agent, 'resume')
  const third = env.service.applyRestoreGuard(env.agent, parts, { turn: 3, step: 1 })
  assert.equal(third.ok, true)
  assert.equal(third.retired.length, 0)
  assert.equal(env.session.snapshotEvents().length, afterFirst)
})

// ── R11 ─────────────────────────────────────────────────────────────────────

test('R11 空视图：退休陈旧帧且不制造新帧', async () => {
  const env = await fixture()
  writeFrame(env.service, env.session, partsFor(env.storyId, '旧状态'))
  const empty = partsFor(env.storyId, '')
  empty.scene = ''
  empty.state = ''
  empty.cognition = ''
  empty.memory = ''
  assert.equal(prepareContext(SESSION, empty, { turn: 2, step: 1 }), null)
  env.service.noteAgentRestored(env.agent, 'resume')
  const guard = env.service.applyRestoreGuard(env.agent, empty, { turn: 2, step: 1 })
  assert.equal(guard.ok, true)
  assert.equal(guard.retired.length, 1)
  assert.equal(framesOf(env.session).length, 0)
  assert.equal(env.service.prepareContextView(env.session, empty, { turn: 2, step: 1 }), null)
  assert.equal(framesOf(env.session).length, 0)
})

// ── R12 ─────────────────────────────────────────────────────────────────────

test('R12 恢复拒绝与 M5-A 准入衔接：请求边界再次拒绝', async () => {
  const env = await fixture()
  const parts = partsFor(env.storyId)
  writeFrame(env.service, env.session, parts)
  const bad = createUserMessage({
    content: [{ type: 'text', text: '伪造帧' }],
    source: {
      kind: CONTEXT_SOURCE, version: 1, sessionId: SESSION, storyId: env.storyId, branchId: env.storyId,
      revision: 'forged', textHash: 'forged', ledgerSeq: 0, revisions: {}, frames: [],
    },
  })
  env.session.append('user/message', bad, { surfaceOp: 'append' })
  env.service.noteAgentRestored(env.agent, 'resume')
  env.service.applyRestoreGuard(env.agent, parts, { turn: 2, step: 1 })
  const verdict = env.service.admitRequest({ sessionId: SESSION, messages: env.session.deriveMessages() })
  assert.equal(verdict.decision, 'deny')
  assert.equal(verdict.refusal.code, 'E_ADMISSION_RESTORE_REFUSED')
  assert.equal(verdict.refusal.detail.restoreCode, RESTORE_REFUSAL.FRAME_UNVERIFIABLE)
})

// ── R13 ─────────────────────────────────────────────────────────────────────

test('R13 非 resume 的创建事件不登记', async () => {
  const env = await fixture()
  assert.equal(env.service.noteAgentRestored(env.agent, 'startup'), null)
  assert.equal(env.service.lastRestore(SESSION), null)
  assert.equal(env.service.restoreStates.has(env.session), false)
})

// ── R14 / R15 ───────────────────────────────────────────────────────────────

test('R14 同一会话多份自有帧：投影冲突，整体拒绝', async () => {
  const env = await fixture()
  const parts = partsFor(env.storyId)
  const one = prepareContext(SESSION, parts, { turn: 1, step: 1 })
  const two = prepareContext(SESSION, parts, { turn: 1, step: 2 })
  env.session.append('user/message', one, { surfaceOp: 'append' })
  env.session.append('user/message', two, { surfaceOp: 'append' })
  env.service.noteAgentRestored(env.agent, 'resume')
  const before = env.session.snapshotEvents().length
  const guard = env.service.applyRestoreGuard(env.agent, parts, { turn: 2, step: 1 })
  assert.equal(guard.ok, false)
  assert.equal(guard.code, RESTORE_REFUSAL.PROJECTION_CONFLICT)
  assert.equal(env.session.snapshotEvents().length, before)
  assert.equal(framesOf(env.session).length, 2)
})

test('R15 Fork 子会话允许「一份父帧 + 一份子帧」：只退休父帧', async () => {
  const env = await fixture()
  const parentStory = (await env.service.createStory({ title: 'M5-C 父故事 2' })).story.id
  const parentSession = createSession(PARENT)
  env.sessions.set(PARENT, parentSession)
  const parentMessage = writeFrame(env.service, parentSession, partsFor(parentStory))
  const childStory = (await env.service.createStory({ title: 'M5-C 子故事 2' })).story.id
  const child = createSession(SESSION, parentSession.snapshotEvents())
  env.sessions.set(SESSION, child)
  await seedBinding(env.service, SESSION, childStory)
  env.service.getNativeForkBinding = () => ({
    parentSessionId: PARENT, parentStoryId: parentStory, childSessionId: SESSION, childStoryId: childStory, atSeq: 0,
  })
  const childFrame = prepareContext(SESSION, partsFor(childStory), { turn: 1, step: 1 })
  child.append('user/message', childFrame, { surfaceOp: 'append' })
  const agent = { session: child, ctx: { get: name => (name === 'roleplayLab' ? env.service : undefined) } }
  env.service.noteAgentRestored(agent, 'resume')
  const guard = env.service.applyRestoreGuard(agent, partsFor(childStory), { turn: 2, step: 1 })
  assert.equal(guard.ok, true)
  assert.equal(guard.retired.length, 1)
  assert.equal(guard.retired[0].messageId, parentMessage.id)
  assert.equal(guard.kept.length, 1)
  assert.equal(guard.kept[0].id, childFrame.id)
  assert.equal(framesOf(child).length, 1)
  assert.equal(framesOf(child)[0].id, childFrame.id)
  assert.equal(framesOf(parentSession).length, 1)
})
