import { seedBinding } from './fixtures/seed-binding.mjs'
/**
 * M5-A · 请求边界准入定向测试（纯 node，确定性，零 Provider / 零写入）。
 *
 * 覆盖：
 *  A. 正常单帧请求与合法宿主消息不被误拒。
 *  B. 错误 Session / 父帧残留 / 错误 storyId / branchId。
 *  C. 重复帧、unresolved 帧、不可核验帧、退休帧、未知命名空间。
 *  D. 未绑定 / 辅助调用 / 关闭开关时 skipped。
 *  E. 诊断缺失、过期修订、缺 sessionId、非法请求。
 *  F. 服务层：绑定、native session、lastRequestAdmission、终止 chunk。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import {
  createAssistantMessage, createDeveloperMessage, createSystemMessage, createToolResultMessage, createUserMessage,
} from '@deepseek-ai/dsh-llm'
import { RoleplayLabService } from '../index.js'
import { prepareContext, RETIRED_SOURCE } from '../context-lifecycle.js'
import {
  admitRequest, admissionDeniedStream, ADMISSION_REFUSAL, REQUEST_ADMISSION_SCHEMA,
} from '../request-admission.js'

const SESSION = 'session-m5a-child'
const PARENT = 'session-m5a-parent'
const STORY = 'story-m5a-current'
const OTHER_STORY = 'story-m5a-other'

function makeService({ sessions = {} } = {}) {
  const ctx = new Context()
  class Agents extends Service { constructor(c) { super(c, 'agents'); this.get = id => (sessions[String(id)] ? { session: sessions[String(id)] } : undefined) } }
  class Sessions extends Service { constructor(c) { super(c, 'sessions'); this.get = id => sessions[String(id)] } }
  new Agents(ctx); new Sessions(ctx)
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-m5a-'))
  const service = new RoleplayLabService(ctx, { dataDir }, () => ({ active: [] }))
  return { service, sessions, dataDir }
}

async function setup(options = {}) {
  const env = makeService(options)
  const created = await env.service.createStory({ title: 'M5-A admission' })
  const storyId = created.story.id
  await seedBinding(env.service, SESSION, storyId)
  const native = Session.create(SessionId(SESSION))
  env.sessions[SESSION] = native
  return { ...env, storyId, native }
}

const parts = (storyId, text = 'state') => ({
  scene: 'scene', state: 'state', cognition: text, memory: '',
  meta: { storyId, stateVersion: 1, sceneHash: 'scene-hash', rulePackVersion: 1, ruleHash: 'rule-hash', cardHashes: [] },
  evidenceInputs: { ledger: { events: [], lastSeq: 0 }, story: { id: storyId, sceneVersion: 1 }, cards: [] },
})

const frameFor = (sessionId, storyId, text = 'state') => prepareContext(sessionId, parts(storyId, text), { turn: 1, step: 1 })

const diagnosticsFor = (storyId, frame = null, extra = {}) => ({
  version: 1, enabled: true, storyId,
  desiredRevision: frame?.source?.revision ?? null,
  unresolved: [], retired: [], current: null, reused: false,
  ...extra,
})

const hostMessages = () => [
  createSystemMessage('system prompt'),
  createUserMessage({ content: [{ type: 'text', text: '作者输入' }], source: { kind: 'user' } }),
  createUserMessage({ content: [{ type: 'text', text: 'Current runtime context. This snapshot supersedes earlier runtime-context snapshots.' }], source: { kind: 'runtime-context', form: 'snapshot', sections: [] } }),
  createAssistantMessage({ content: [{ type: 'text', text: '上一轮正文' }], source: { provider: 'local', model: 'fixture' } }),
  createToolResultMessage({ callId: 'call-1', content: [{ type: 'text', text: 'tool result' }], isError: false }),
  createDeveloperMessage({ content: [{ type: 'tool-addition', toolName: 'x' }], source: { kind: 'tool-registry' } }),
  createUserMessage({ content: [{ type: 'text', text: 'compact checkpoint' }], source: { kind: 'compact-checkpoint', compactionId: 'c1' } }),
]

const call = (service, messages, extra = {}) => service.admitRequest({ sessionId: SESSION, messages, ...extra })

// ── A. 正常请求 ────────────────────────────────────────────────────────────

test('A1 正常单帧请求：允许，且合法宿主消息不被误拒', async () => {
  const env = await setup()
  const frame = frameFor(SESSION, env.storyId)
  env.service.contextDiagnostics = new WeakMap([[env.native, diagnosticsFor(env.storyId, frame)]])
  const messages = [...hostMessages(), frame]
  const verdict = call(env.service, messages)
  assert.equal(verdict.schema, REQUEST_ADMISSION_SCHEMA)
  assert.equal(verdict.ok, true)
  assert.equal(verdict.decision, 'allow')
  assert.equal(verdict.sessionId, SESSION)
  assert.equal(verdict.storyId, env.storyId)
  assert.equal(verdict.counts.ownFrames, 1)
  assert.equal(verdict.counts.system, 1)
  assert.equal(verdict.counts.user >= 2, true)
  assert.equal(verdict.counts.assistant, 1)
  assert.equal(verdict.counts.tool, 1)
  assert.equal(verdict.counts.developer, 1)
  assert.equal(verdict.counts.runtimeContext, 1)
  assert.equal(verdict.counts.unverifiedForeign, 0)
  assert.equal(verdict.frames.own[0].owned, true)
  assert.equal(verdict.diagnostics, 'available')
  assert.equal(verdict.refusal, null)
})

test('A2 没有自有帧但本步也无期望帧：允许，并如实标注 owned-frame-missing 只在有期望时出现', async () => {
  const env = await setup()
  env.service.contextDiagnostics = new WeakMap([[env.native, diagnosticsFor(env.storyId, null)]])
  const verdict = call(env.service, hostMessages())
  assert.equal(verdict.ok, true)
  assert.equal(verdict.counts.ownFrames, 0)
  assert.equal(verdict.warnings.includes('owned-frame-missing'), false)
})

test('A3 本步期望一份帧但请求里没有：拒绝 E_ADMISSION_OWN_FRAME_MISSING', async () => {
  const env = await setup()
  const frame = frameFor(SESSION, env.storyId)
  env.service.contextDiagnostics = new WeakMap([[env.native, diagnosticsFor(env.storyId, frame)]])
  const verdict = call(env.service, hostMessages())
  assert.equal(verdict.decision, 'deny')
  assert.equal(verdict.refusal.code, ADMISSION_REFUSAL.OWN_FRAME_MISSING)
  assert.equal(verdict.refusal.detail.desiredRevision, frame.source.revision)
})

// ── B. 身份 ────────────────────────────────────────────────────────────────

test('B1 父会话帧残留：拒绝 E_ADMISSION_FRAME_FOREIGN_SESSION', async () => {
  const env = await setup()
  const parentFrame = frameFor(PARENT, 'story-parent')
  const current = frameFor(SESSION, env.storyId)
  env.service.contextDiagnostics = new WeakMap([[env.native, diagnosticsFor(env.storyId, current)]])
  const verdict = call(env.service, [...hostMessages(), parentFrame, current])
  assert.equal(verdict.decision, 'deny')
  assert.equal(verdict.refusal.code, ADMISSION_REFUSAL.FOREIGN_SESSION_FRAME)
  assert.equal(verdict.refusal.detail.got, PARENT)
  assert.deepEqual(verdict.unverifiedForeign, [])
})

test('B2 错误故事：拒绝 E_ADMISSION_FRAME_WRONG_STORY', async () => {
  const env = await setup()
  const wrongStory = frameFor(SESSION, OTHER_STORY)
  const current = frameFor(SESSION, env.storyId)
  env.service.contextDiagnostics = new WeakMap([[env.native, diagnosticsFor(env.storyId, current)]])
  const verdict = call(env.service, [...hostMessages(), wrongStory, current])
  assert.equal(verdict.decision, 'deny')
  assert.equal(verdict.refusal.code, ADMISSION_REFUSAL.WRONG_STORY_FRAME)
  assert.equal(verdict.refusal.detail.got, OTHER_STORY)
})

test('B3 branchId 与故事不一致：拒绝 WRONG_STORY', async () => {
  const env = await setup()
  const frame = frameFor(SESSION, env.storyId)
  const forged = { ...frame, source: { ...frame.source, branchId: OTHER_STORY } }
  env.service.contextDiagnostics = new WeakMap([[env.native, diagnosticsFor(env.storyId, frame)]])
  const verdict = call(env.service, [...hostMessages(), forged])
  assert.equal(verdict.decision, 'deny')
  assert.equal(verdict.refusal.code, ADMISSION_REFUSAL.WRONG_STORY_FRAME)
  assert.equal(verdict.refusal.detail.got, OTHER_STORY)
})

// ── C. 结构与生命周期 ──────────────────────────────────────────────────────

test('C1 同一请求两份活跃帧：拒绝 E_ADMISSION_MULTIPLE_ACTIVE_FRAMES', async () => {
  const env = await setup()
  const first = frameFor(SESSION, env.storyId)
  const second = frameFor(SESSION, env.storyId)
  assert.notEqual(first.id, second.id)
  env.service.contextDiagnostics = new WeakMap([[env.native, diagnosticsFor(env.storyId, second)]])
  const verdict = call(env.service, [...hostMessages(), first, second])
  assert.equal(verdict.decision, 'deny')
  assert.equal(verdict.refusal.code, ADMISSION_REFUSAL.MULTIPLE_ACTIVE_FRAMES)
  assert.equal(verdict.refusal.detail.count, 2)
})

test('C2 unresolved 帧仍在请求中：拒绝 E_ADMISSION_UNRESOLVED_OWN_FRAME', async () => {
  const env = await setup()
  const frame = frameFor(SESSION, env.storyId)
  env.service.contextDiagnostics = new WeakMap([[env.native, diagnosticsFor(env.storyId, frame, {
    unresolved: [{ seq: 0, messageId: frame.id, reason: 'producer-identity-or-content-mismatch-preserved' }],
  })]])
  const verdict = call(env.service, [...hostMessages(), frame])
  assert.equal(verdict.decision, 'deny')
  assert.equal(verdict.refusal.code, ADMISSION_REFUSAL.UNRESOLVED_OWN_FRAME)
  assert.equal(verdict.unresolved[0].messageId, frame.id)
})

test('C3 自有帧哈希被篡改：拒绝 E_ADMISSION_OWN_FRAME_UNVERIFIABLE', async () => {
  const env = await setup()
  const frame = frameFor(SESSION, env.storyId)
  const forged = { ...frame, source: { ...frame.source, textHash: '0'.repeat(64) } }
  env.service.contextDiagnostics = new WeakMap([[env.native, diagnosticsFor(env.storyId, frame)]])
  const verdict = call(env.service, [...hostMessages(), forged])
  assert.equal(verdict.decision, 'deny')
  assert.equal(verdict.refusal.code, ADMISSION_REFUSAL.UNVERIFIABLE_OWN_FRAME)
})

test('C4 已退休帧出现在请求：拒绝 E_ADMISSION_RETIRED_FRAME_VISIBLE', async () => {
  const env = await setup()
  const frame = frameFor(SESSION, env.storyId)
  const retired = createUserMessage({ content: [{ type: 'text', text: 'stale context' }], source: { kind: 'roleplay-lab/context-retired', version: 1 } })
  env.service.contextDiagnostics = new WeakMap([[env.native, diagnosticsFor(env.storyId, frame)]])
  const verdict = call(env.service, [...hostMessages(), frame, retired])
  assert.equal(verdict.decision, 'deny')
  assert.equal(verdict.refusal.code, ADMISSION_REFUSAL.RETIRED_FRAME_VISIBLE)
})

test('C5 未知 roleplay-lab 命名空间：拒绝 UNKNOWN_SEKAI_NAMESPACE', async () => {
  const env = await setup()
  const frame = frameFor(SESSION, env.storyId)
  const impostor = createUserMessage({ content: [{ type: 'text', text: 'x' }], source: { kind: 'roleplay-lab/context-v2', version: 2 } })
  env.service.contextDiagnostics = new WeakMap([[env.native, diagnosticsFor(env.storyId, frame)]])
  const verdict = call(env.service, [...hostMessages(), frame, impostor])
  assert.equal(verdict.decision, 'deny')
  assert.equal(verdict.refusal.code, ADMISSION_REFUSAL.UNKNOWN_SEKAI_NAMESPACE)
  assert.deepEqual(verdict.refusal.detail.kinds, ['roleplay-lab/context-v2'])
})

// ── D. 作用范围 ────────────────────────────────────────────────────────────

test('D1 未绑定会话：skipped，不干扰普通 DSH 会话', async () => {
  const env = makeService()
  const verdict = env.service.admitRequest({ sessionId: 'session-unbound', messages: hostMessages() })
  assert.equal(verdict.decision, 'skipped')
  assert.equal(verdict.reason, 'unbound-session')
  assert.equal(verdict.ok, true)
})

test('D1b 未绑定会话携带活动 SEKAI 帧：拒绝发送', () => {
  const env = makeService()
  const frame = createUserMessage({
    content: [{ type: 'text', text: 'foreign story data' }],
    source: { kind: 'roleplay-lab/context', version: 1 },
  })
  const verdict = env.service.admitRequest({ sessionId: 'session-unbound', messages: [...hostMessages(), frame] })
  assert.equal(verdict.decision, 'deny')
  assert.equal(verdict.refusal.code, ADMISSION_REFUSAL.UNBOUND_SESSION_FRAME)
})

test('D2 辅助调用（purpose 存在）：skipped', async () => {
  const env = await setup()
  const verdict = call(env.service, hostMessages(), { purpose: 'session-title' })
  assert.equal(verdict.decision, 'skipped')
  assert.equal(verdict.reason, 'auxiliary-call')
})

test('D3 显式关闭 requestAdmission：skipped', async () => {
  const env = await setup()
  env.service.config.requestAdmission = false
  const verdict = call(env.service, hostMessages())
  assert.equal(verdict.decision, 'skipped')
  assert.equal(verdict.reason, 'request-admission-disabled-or-unbound')
})

test('D4 关闭 context lifecycle：skipped', async () => {
  const env = await setup()
  env.service.config.contextLifecycle = false
  const verdict = call(env.service, hostMessages())
  assert.equal(verdict.decision, 'skipped')
})

// ── E. 诊断与输入 ──────────────────────────────────────────────────────────

test('E1 缺少 reconcile 诊断：保守拒绝 DIAGNOSTICS_UNAVAILABLE', async () => {
  const env = await setup()
  const frame = frameFor(SESSION, env.storyId)
  const verdict = call(env.service, [...hostMessages(), frame])
  assert.equal(verdict.decision, 'deny')
  assert.equal(verdict.refusal.code, ADMISSION_REFUSAL.DIAGNOSTICS_UNAVAILABLE)
  assert.equal(verdict.diagnostics, 'unavailable')
})

test('E2 帧修订与本步 desiredRevision 不一致：拒绝 STALE_OWN_FRAME', async () => {
  const env = await setup()
  const frame = frameFor(SESSION, env.storyId)
  env.service.contextDiagnostics = new WeakMap([[env.native, diagnosticsFor(env.storyId, frame, { desiredRevision: 'other-revision' })]])
  const verdict = call(env.service, [...hostMessages(), frame])
  assert.equal(verdict.decision, 'deny')
  assert.equal(verdict.refusal.code, ADMISSION_REFUSAL.STALE_OWN_FRAME)
})

test('E3 缺 sessionId：拒绝 SESSION_UNKNOWN', async () => {
  const env = makeService()
  const verdict = env.service.admitRequest({ messages: [] })
  assert.equal(verdict.decision, 'deny')
  assert.equal(verdict.refusal.code, ADMISSION_REFUSAL.SESSION_UNKNOWN)
})

test('E4 messages 非数组：拒绝 INVALID_REQUEST', async () => {
  const env = makeService()
  const verdict = env.service.admitRequest({ sessionId: SESSION, messages: 'nope' })
  assert.equal(verdict.decision, 'deny')
  assert.equal(verdict.refusal.code, ADMISSION_REFUSAL.INVALID_REQUEST)
})

// ── F. 外来消息与服务层 ────────────────────────────────────────────────────

test('F1 不能识别真实来源的 plugin 消息：允许但如实报告 unverifiedForeign', async () => {
  const env = await setup()
  const frame = frameFor(SESSION, env.storyId)
  const foreign = createUserMessage({ content: [{ type: 'text', text: 'foreign context' }], source: { kind: 'plugin:other/context' } })
  env.service.contextDiagnostics = new WeakMap([[env.native, diagnosticsFor(env.storyId, frame)]])
  const verdict = call(env.service, [...hostMessages(), frame, foreign])
  assert.equal(verdict.decision, 'allow')
  assert.equal(verdict.counts.unverifiedForeign, 1)
  assert.equal(verdict.unverifiedForeign[0].kind, 'plugin:other/context')
  assert.equal(verdict.warnings.includes('foreign-messages-unverified'), true)
  assert.ok(verdict.limits.some(limit => limit.includes('source.kind')))
})

test('F2 服务层记录 lastRequestAdmission，且终止 chunk 只有一个 error finish', async () => {
  const env = await setup()
  const frame = frameFor(SESSION, env.storyId)
  const wrong = frameFor(PARENT, 'story-parent')
  env.service.contextDiagnostics = new WeakMap([[env.native, diagnosticsFor(env.storyId, frame)]])
  const verdict = call(env.service, [...hostMessages(), frame, wrong])
  assert.equal(verdict.decision, 'deny')
  const last = env.service.lastRequestAdmission(SESSION)
  assert.equal(last.refusal.code, ADMISSION_REFUSAL.FOREIGN_SESSION_FRAME)
  assert.equal(typeof last.at, 'string')
  const chunks = []
  for await (const chunk of admissionDeniedStream(verdict)) chunks.push(chunk)
  assert.equal(chunks.length, 1)
  assert.equal(chunks[0].type, 'finish')
  assert.equal(chunks[0].reason.kind, 'error')
  assert.equal(chunks[0].reason.failure.code, ADMISSION_REFUSAL.FOREIGN_SESSION_FRAME)
})

test('F3 纯函数不依赖服务：未绑定返回 skipped，不读取诊断', () => {
  let asked = 0
  const verdict = admitRequest({ sessionId: 's', messages: [] }, {
    enabled: true,
    bindingOf: () => null,
    diagnosticsOf: () => { asked += 1; return null },
  })
  assert.equal(verdict.decision, 'skipped')
  assert.equal(asked, 0)
})

test('F4 enabled=false 的纯函数调用：skipped，不读取绑定', () => {
  let asked = 0
  const verdict = admitRequest({ sessionId: 's', messages: [] }, {
    enabled: false,
    bindingOf: () => { asked += 1; return { storyId: STORY } },
    diagnosticsOf: () => null,
  })
  assert.equal(verdict.decision, 'skipped')
  assert.equal(asked, 0)
})

// ── G. M5-E B2：pending 与辅助调用 ─────────────────────────────────────────

const markPending = (service, sessionId = SESSION) => service.pendingRevalidation.set(String(sessionId), {
  schema: 'sekai-controlled-deactivation/1', kind: 'deactivation',
  sessionId: String(sessionId), status: 'pending-retirement',
  revalidationRequired: true, at: '2026-11-08T00:00:00.000Z',
})

test('G1 pending 会话的主请求：拒绝 DEACTIVATION_PENDING', async () => {
  const env = await setup()
  markPending(env.service)
  const verdict = call(env.service, [...hostMessages()])
  assert.equal(verdict.decision, 'deny')
  assert.equal(verdict.refusal.code, ADMISSION_REFUSAL.DEACTIVATION_PENDING)
  assert.equal(verdict.refusal.detail.auxiliary, undefined)
})

test('G2 pending 会话的 compaction 携带会话帧：拒绝 DEACTIVATION_PENDING', async () => {
  const env = await setup()
  markPending(env.service)
  const frame = frameFor(SESSION, env.storyId)
  const verdict = env.service.admitRequest({
    sessionId: SESSION, messages: [...hostMessages(), frame], purpose: 'compaction',
  })
  assert.equal(verdict.decision, 'deny')
  assert.equal(verdict.refusal.code, ADMISSION_REFUSAL.DEACTIVATION_PENDING)
  assert.equal(verdict.refusal.detail.auxiliary, true)
  assert.equal(verdict.refusal.detail.purpose, 'compaction')
})

test('G3 pending 会话的无上下文辅助调用：skipped，不误伤', async () => {
  const env = await setup()
  markPending(env.service)
  const verdict = env.service.admitRequest({
    sessionId: SESSION, messages: [...hostMessages()], purpose: 'title',
  })
  assert.equal(verdict.decision, 'skipped')
  assert.equal(verdict.reason, 'auxiliary-call-without-session-context')
})

test('G4 其他会话 pending 不影响本会话的辅助调用', async () => {
  const env = await setup()
  markPending(env.service, PARENT)
  const verdict = env.service.admitRequest({
    sessionId: SESSION, messages: [...hostMessages()], purpose: 'compaction',
  })
  assert.equal(verdict.decision, 'skipped')
  assert.equal(verdict.reason, 'auxiliary-call')
})

test('G5 pending 会话的辅助调用携带 retired 帧：拒绝', async () => {
  const env = await setup()
  markPending(env.service)
  const retired = createDeveloperMessage({
    content: [], source: { kind: RETIRED_SOURCE, version: 1, previousMessageId: 'frame-1' },
  })
  const verdict = env.service.admitRequest({
    sessionId: SESSION, messages: [...hostMessages(), retired], purpose: 'summary',
  })
  assert.equal(verdict.decision, 'deny')
  assert.equal(verdict.refusal.code, ADMISSION_REFUSAL.DEACTIVATION_PENDING)
  assert.equal(verdict.refusal.detail.auxiliary, true)
})
