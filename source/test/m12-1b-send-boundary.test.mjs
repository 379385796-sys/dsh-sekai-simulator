import test from 'node:test'
import assert from 'node:assert/strict'
import { installSessionSendBoundary, sessionSendRefusal, verifyForkPrefix } from '../session-send-boundary.js'

const presetId = 'roleplay-lab'
const sender = { kind: 'user' }
const prefix = [{ type: 'user/message', seq: 0, data: { source: sender, content: 'parent story' } }]
const parent = { session: { id: 'parent', agentPreset: presetId }, inheritedEventCount: 0, events: prefix }
const child = { session: { id: 'child', agentPreset: presetId, isSeeded: true, createdAt: 10 }, inheritedEventCount: 1, events: [
  ...prefix, { type: 'session/end-seed', seq: 1, data: { inherited: true } },
] }
const record = { status: 'claimed', intentId: 'intent', parentSessionId: 'parent', childSessionId: 'child', preparedAt: 9,
  childStoryId: 'new-story', inheritedEventCount: 1, seedLength: 1, atSeq: 0, durableBoundary: 'inheritedEventCount', hostPrefixVerified: true }
const asHost = session => ({ header: session.session, inheritedEventCount: session.inheritedEventCount, snapshotEvents: () => session.events })
function fixture({ sessions = { parent, child }, binding, claim, cold = false } = {}) {
  const query = { async readSession(id) { return sessions[id] } }
  let middleware
  const ctx = {
    get(name) { return { sessions: { get: id => !cold && sessions[id] ? asHost(sessions[id]) : undefined }, sessionQuery: query }[name] },
    on(name, listener, options) {
      assert.equal(name, 'llm/stream')
      assert.deepEqual(options, { global: true, prepend: true })
      middleware = listener
    },
  }
  const service = { presetId, getBinding: id => id === 'child' ? binding : null,
    getNativeForkBinding: id => id === 'child' ? claim : null,
    storyMeta: () => ({ nativeFork: record }),
  }
  installSessionSendBoundary(ctx, service)
  return { ctx, service, query, middleware }
}
const codes = {
  unclaimed: 'E_SEKAI_FORK_UNCLAIMED', rewind: 'E_SEKAI_STORY_REWOUND', unverified: 'E_SEKAI_SESSION_BOUNDARY_UNVERIFIED',
}

test('unclaimed seeded story calls never reach the adapter, including title and compaction', async () => {
  for (const cold of [false, true]) {
    const { middleware } = fixture({ cold, binding: { storyId: 'new-story' } })
    for (const purpose of [undefined, 'session-title', 'compaction']) {
      const chunks = await Array.fromAsync(middleware({ sessionId: 'child', purpose }, () => assert.fail('reached adapter')))
      assert.equal(chunks.length, 1)
      assert.equal(chunks[0].reason.failure.code, codes.unclaimed)
    }
  }
})

test('ordinary Fork passes, even with a Rewind marker, while a seeded frame with SEKAI provenance is blocked', async () => {
  const ordinary = { ...child, session: { ...child.session, agentPreset: 'standard' } }
  const rewind = { type: 'user/message', seq: 2, data: { source: { kind: 'dsh-rewind' } } }
  const clean = fixture({ sessions: { child: { ...ordinary, events: [...ordinary.events, rewind] } } })
  const sent = await Array.fromAsync(clean.middleware({ sessionId: 'child' }, async function* () { yield 'adapter' }))
  assert.deepEqual(sent, ['adapter'])
  const contaminated = fixture({ sessions: { child: { ...ordinary, events: [
    { type: 'user/message', seq: 0, data: { source: { kind: 'roleplay-lab/context-retired' } } }, ...ordinary.events.slice(1),
  ] } } })
  assert.equal((await sessionSendRefusal(contaminated.ctx, contaminated.service, 'child')).code, codes.unclaimed)
})

test('only the matching persisted claim releases a seeded story after cold restart', async () => {
  for (const claim of [record, { ...record, hostPrefixVerified: undefined }]) {
    const { ctx, service } = fixture({ cold: true, claim, binding: { storyId: 'new-story' } })
    assert.equal(await sessionSendRefusal(ctx, service, 'child'), null)
  }
  for (const claim of [{ ...record, childStoryId: 'other' }, { ...record, seedLength: 2 }, { ...record, intentId: 'forged' }]) {
    const { ctx, service } = fixture({ cold: true, claim, binding: { storyId: 'new-story' } })
    assert.equal((await sessionSendRefusal(ctx, service, 'child')).code, codes.unclaimed)
  }
})

test('known Rewind markers stop story sending, including auxiliary calls and cold restore', async () => {
  for (const cold of [false, true]) {
    const rewound = { ...child, events: [...child.events, { seq: 2, type: 'user/message', data: { source: { kind: 'dsh-rewind' } } }] }
    const { ctx, service } = fixture({ cold, sessions: { parent, child: rewound }, claim: record, binding: { storyId: 'new-story' } })
    assert.equal((await sessionSendRefusal(ctx, service, 'child')).code, codes.rewind)
  }
})

test('claim verification rejects missing host evidence, wrong source, parent mismatch and changed inherited text', async () => {
  const good = fixture()
  await verifyForkPrefix(good.query, presetId, record, 'child', record)
  const altered = { ...child, events: [{ ...prefix[0], data: { ...prefix[0].data, content: 'altered' } }, child.events[1]] }
  for (const sessions of [{ parent }, { parent, child: altered }, { parent, child: { ...child, session: { ...child.session, parentSession: 'other' } } },
    { parent, child: { ...child, inheritedEventCount: 0 } }, { parent, child: { ...child, session: { ...child.session, createdAt: 8 } } }]) {
    await assert.rejects(verifyForkPrefix(fixture({ sessions }).query, presetId, record, 'child', record), { code: 'E_UNTRUSTED_FORK_SOURCE' })
  }
})

test('durable roleplay provenance blocks missing bindings for narration, title and compaction', async () => {
  const old = {
    session: { id: 'child', agentPreset: 'standard' },
    events: [
      { type: 'agent-preset/selected', seq: 0, data: { agentPreset: presetId } },
      { type: 'developer/message', seq: 1, data: { message: { source: { kind: 'roleplay-lab/context-retired' } } } },
      { type: 'agent-preset/selected', seq: 2, data: { agentPreset: 'standard' } },
    ],
  }
  for (const cold of [false, true]) {
    const env = fixture({ cold, sessions: { child: old } })
    for (const [issue, expected] of [
      [null, 'E_SEKAI_BINDING_MISSING'],
      ['corrupt', 'E_SEKAI_BINDINGS_UNAVAILABLE'],
      ['unreadable', 'E_SEKAI_BINDINGS_UNAVAILABLE'],
    ]) {
      env.service.bindingFileIssue = issue
      for (const purpose of [undefined, 'session-title', 'compaction']) {
        const [terminal] = await Array.fromAsync(env.middleware({ sessionId: 'child', purpose }, () => assert.fail('Provider reached')))
        assert.equal(terminal.reason.failure.code, expected)
        if (issue) assert.equal(terminal.reason.failure.detail.problem, issue)
      }
    }
  }
})

test('a corrupt binding file still allows an ordinary unbound session', async () => {
  const env = fixture({ sessions: { child: { session: { id: 'child', agentPreset: 'standard' }, events: [] } } })
  env.service.bindingFileIssue = 'corrupt'
  assert.deepEqual(await Array.fromAsync(env.middleware({ sessionId: 'child' }, async function* () { yield 'adapter' })), ['adapter'])
})

test('a recovered mapping requires matching persisted story and completed-body evidence', async () => {
  const text = 'N4 isolated historical text'
  const { createHash } = await import('node:crypto')
  const events = [
    { type: 'turn/start', seq: 0, data: { turn: 1 } },
    { type: 'user/message', seq: 1, data: { message: { source: { kind: 'roleplay-lab/context', sessionId: 'child', storyId: 'own' } } } },
    { type: 'assistant/message', seq: 2, data: { turn: 1, message: { content: [{ type: 'text', text }] } } },
    { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const env = fixture({ cold: true, sessions: { child: { session: { id: 'child', agentPreset: presetId }, events } }, binding: { storyId: 'own' } })
  const ledger = { events: [], corrupt: [] }
  env.service.storyLedgerForSend = () => ledger
  assert.equal((await sessionSendRefusal(env.ctx, env.service, 'child')).code, 'E_SEKAI_BINDING_HISTORY_MISMATCH')
  assert.deepEqual(ledger.events, [])
  ledger.events.push({ storyId: 'own', kind: 'turn', evidence: {
    sessionId: 'child', turnSeq: 3, messageSeq: 2, textHash: createHash('sha256').update(text).digest('hex'),
  } })
  assert.equal(await sessionSendRefusal(env.ctx, env.service, 'child'), null)
  events[1].data.message.source.storyId = 'wrong-story'
  assert.equal((await sessionSendRefusal(env.ctx, env.service, 'child')).code, codes.unverified)
})
