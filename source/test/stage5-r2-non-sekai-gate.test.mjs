import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../agent.js'

// Stage 5 Round 2: admission/story hooks must be inert for ordinary non-SEKAI
// Agents. Standard/chat/writing Agents share the host process and its global
// waterfalls (`llm/stream`, `tools/change`, `internal/dispatch`); without a gate
// a standard session carrying mnemon messages or tools fails with
// E_ADMISSION_IMMUTABLE_REQUEST and loses its plugin content.

const MNEMON_MESSAGE = Object.freeze({
  id: 'm-mnemon',
  role: 'user',
  source: { kind: 'dsh-mnemon', form: 'instructions' },
  content: [{ type: 'text', text: 'mnemon instruction' }],
})

function createHost({ preset, boundSessions = [] } = {}) {
  const handlers = new Map()
  const calls = {
    definitions: 0,
    restrict: [],
    start: [],
    restored: 0,
    capture: 0,
    reconcile: 0,
    admit: 0,
    observe: 0,
  }
  const bound = new Set(boundSessions)
  const ctx = {
    handlers,
    calls,
    on(event, handler) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
    },
    systemPrompt: { section() {}, context() {} },
    get(name) {
      if (name === 'agentPresets') return preset === undefined ? undefined : { composedPreset: () => preset }
      return undefined
    },
    logger: { warn() {}, info() {}, error() {} },
    roleplayLab: {
      dataDir: '',
      getBinding: (id) => (bound.has(id) ? { storyId: 'story-bound' } : undefined),
      getNativeForkBinding: () => undefined,
      formerBindings: new Set(),
      previousBindingStories: new Set(),
      pendingBindings: new Map(),
      noteAgentRestored: () => { calls.restored += 1 },
      startNativeJourney: (session, text) => {
        calls.start.push({ sessionId: session?.id, text })
        return Promise.resolve()
      },
      promptParts: () => ({}),
      applyRestoreGuard: () => ({ ok: true }),
      prepareContextView: () => ({ reuse: null }),
      captureContextAdmission: () => { calls.capture += 1 },
      reconcileContextView: () => { calls.reconcile += 1 },
      contextLifecycleEnabled: () => true,
      admitRequest: () => { calls.admit += 1; return { decision: 'allow' } },
      observeEvidenceRequest: () => { calls.observe += 1 },
    },
  }
  apply(ctx)
  return ctx
}

function handlerOf(ctx, event) {
  const list = ctx.handlers.get(event)
  assert.ok(list?.length, `missing handler for ${event}`)
  return list[0]
}

function makeAgent(ctx, session, presetOverride) {
  const calls = ctx.calls
  const tools = {
    getAll: (agent) => {
      calls.definitions += 1
      return [{ name: 'read' }, { name: 'mnemon_recall' }]
    },
    restrict: (arg) => { calls.restrict.push(arg) },
  }
  const agent = {
    id: 'agent-under-test',
    session,
    ctx: {
      on: () => {},
      tools,
    },
  }
  if (presetOverride !== undefined) agent.session = { ...session, agentPreset: presetOverride }
  return agent
}

test('standard Agent: every admission/story hook is inert and mnemon content passes untouched', async () => {
  const ctx = createHost({ preset: 'standard' })
  const { calls } = ctx
  const session = { id: 's-plain', agentPreset: 'standard', isSeeded: false, inheritedEventCount: 0 }
  const agent = makeAgent(ctx, session)

  handlerOf(ctx, 'agent/created')({ agent, source: 'create' })
  handlerOf(ctx, 'agent/inbox/claimed')({
    agent,
    message: { id: 'm-author', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] },
    turn: { id: 't1' },
  })
  handlerOf(ctx, 'tools/change')()

  const assembly = {
    sections: [{ name: 'user:prompt-inject', text: 'injected' }],
    contexts: [{ name: 'user:prompt-inject', text: 'injected-context' }],
  }
  const assembled = await handlerOf(ctx, 'system-prompt/assemble')({}, { agent }, async () => assembly)
  assert.equal(assembled, assembly, 'prompt assembly must not be filtered for standard Agents')
  assert.deepEqual(assembled.sections, assembly.sections)

  const decision = { kind: 'enter', messages: [MNEMON_MESSAGE] }
  const nextDecision = await handlerOf(ctx, 'agent/pre-step')(
    { agent, turn: 1, step: 1, signal: new AbortController().signal },
    async () => decision,
  )
  assert.equal(nextDecision, decision, 'pre-step must not filter or reject standard Agent messages')
  assert.deepEqual(nextDecision.messages, [MNEMON_MESSAGE])

  handlerOf(ctx, 'session/event')(session, { type: 'user/message', data: { id: 'm-mnemon' } })

  const config = { baseURL: 'http://127.0.0.1:19002', messages: [MNEMON_MESSAGE] }
  const nextConfig = await handlerOf(ctx, 'agent/request')(
    { agent, turn: 1, step: 1, signal: new AbortController().signal },
    async () => config,
  )
  assert.equal(nextConfig, config, 'request config must not be reconciled for standard Agents')

  // A host-frozen request with mnemon messages/tools must reach the provider
  // untouched; the old global llm/stream filter threw E_ADMISSION_IMMUTABLE_REQUEST.
  const frozen = Object.freeze({
    sessionId: 's-plain',
    messages: Object.freeze([MNEMON_MESSAGE]),
    tools: Object.freeze([{ name: 'mnemon_recall' }, { name: 'read' }]),
  })
  const streamResult = await handlerOf(ctx, 'llm/stream')(frozen, async () => 'STANDARD_STREAM_OK')
  assert.equal(streamResult, 'STANDARD_STREAM_OK')

  assert.equal(calls.definitions, 0, 'standard Agent must never enter ensureAgentAdmission')
  assert.deepEqual(calls.restrict, [], 'standard Agent tools must not be restricted')
  assert.deepEqual(calls.start, [], 'standard Agent must not start a story')
  assert.equal(calls.restored, 0)
  assert.equal(calls.capture, 0)
  assert.equal(calls.reconcile, 0)
  assert.equal(calls.admit, 0)
  assert.equal(calls.observe, 0)
})

test('standard Agent without a preset registry is still inert', async () => {
  const ctx = createHost({ preset: undefined })
  const { calls } = ctx
  const session = { id: 's-plain-no-registry', agentPreset: 'standard', isSeeded: false, inheritedEventCount: 0 }
  const agent = makeAgent(ctx, session)

  handlerOf(ctx, 'agent/created')({ agent, source: 'create' })
  handlerOf(ctx, 'agent/inbox/claimed')({
    agent,
    message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] },
    turn: { id: 't1' },
  })
  const decision = { kind: 'enter', messages: [MNEMON_MESSAGE] }
  const out = await handlerOf(ctx, 'agent/pre-step')(
    { agent, turn: 1, step: 1, signal: new AbortController().signal },
    async () => decision,
  )
  assert.equal(out, decision)
  const stream = await handlerOf(ctx, 'llm/stream')(
    Object.freeze({ sessionId: session.id, messages: Object.freeze([MNEMON_MESSAGE]) }),
    async () => 'OK',
  )
  assert.equal(stream, 'OK')
  assert.equal(calls.definitions, 0)
  assert.deepEqual(calls.restrict, [])
  assert.deepEqual(calls.start, [])
})

test('roleplay-lab preset keeps the first unbound message story-start and admission path', async () => {
  const ctx = createHost({ preset: 'roleplay-lab' })
  const { calls } = ctx
  const session = { id: 's-story', agentPreset: 'standard', isSeeded: false, inheritedEventCount: 0 }
  const agent = makeAgent(ctx, session)

  handlerOf(ctx, 'agent/inbox/claimed')({
    agent,
    message: {
      id: 'm-first',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: '开场白' }],
    },
    turn: { id: 't1' },
  })
  await Promise.resolve()

  assert.equal(calls.start.length, 1, 'first unbound story message must still start the native journey')
  assert.equal(calls.start[0].sessionId, 's-story')
  assert.equal(calls.start[0].text, '开场白')
  assert.ok(calls.definitions >= 1, 'roleplay-lab Agent must still apply tool admission')
  assert.ok(calls.restrict.some((item) => item.deny?.includes('mnemon_recall')),
    'late mnemon tool must still be restricted for roleplay-lab Agents')
})

test('bound SEKAI session keeps admission even when preset registry is unavailable', async () => {
  const ctx = createHost({ preset: undefined, boundSessions: ['s-bound'] })
  const { calls } = ctx
  const session = { id: 's-bound', agentPreset: 'standard', isSeeded: false, inheritedEventCount: 0 }
  const agent = makeAgent(ctx, session)

  handlerOf(ctx, 'agent/inbox/claimed')({
    agent,
    message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] },
    turn: { id: 't1' },
  })
  await Promise.resolve()

  assert.equal(calls.start.length, 1)
  assert.ok(calls.definitions >= 1)
})
