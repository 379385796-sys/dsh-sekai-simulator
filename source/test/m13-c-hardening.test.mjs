import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { Context, Service } from '@deepseek-ai/cordis'
import { LlmRuntime, markAgentLoopRequest } from '@deepseek-ai/dsh-llm'

const source = process.env.SEKAI_M13_TEST_BASELINE
  ? new URL('../../../sekai-m12-1a-native-chat-20261116/source/', import.meta.url)
  : new URL('../', import.meta.url)
const { apply: applyAgent } = await import(new URL('agent.js', source))
const { RoleplayLabService, registerRoutes } = await import(new URL('index.js', source))
const { appendProposal, readLedger } = await import(new URL('store.js', source))
const { sessionSendRefusal } = await import(new URL('session-send-boundary.js', source))

function latch() {
  let release
  const wait = new Promise(resolve => { release = resolve })
  return { wait, release }
}

async function fixture(t) {
  const ctx = new Context()
  const sessions = new Map()
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-m13-c-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  let creates = 0
  class Sessions extends Service {
    constructor() { super(ctx, 'sessions') }
    get(id) { return sessions.get(id) }
  }
  class Agents extends Service {
    constructor() { super(ctx, 'agents') }
    get(id) { const session = sessions.get(id); return session && { session } }
  }
  class Controller extends Service {
    constructor() { super(ctx, 'sessionController') }
    async create({ sessionId, agentPreset }) {
      creates++
      host(sessionId, agentPreset)
      return { sessionId }
    }
  }
  new Sessions()
  new Agents()
  new Controller()
  function host(id, preset = 'roleplay-lab') {
    const events = []
    const session = { id, header: { id, agentPreset: preset }, events,
      snapshotEvents: () => events.slice(), surface: { nodes: new Set() } }
    sessions.set(id, session)
    return session
  }
  const service = new RoleplayLabService(ctx, { dataDir }, () => ({ active: [] }))
  await service.start()
  const story = async () => (await service.createStory({ title: 'M13 isolated case' })).story.id
  return { ctx, service, story, host, dataDir, creates: () => creates }
}

test('C03: awaited author writes merge into the same metadata as a concurrent ledger commit', async t => {
  const { service, story } = await fixture(t)
  const id = await story()
  const entered = latch()
  const release = latch()
  const snapshot = service.snapshotStory.bind(service)
  service.snapshotStory = async key => { entered.release(); await release.wait; return snapshot(key) }
  const scene = service.updateScene(id, { location: '西窗' })
  await entered.wait
  const state = service.updateState(id, '作者保存的状态')
  const prologue = service.updatePrologue(id, '作者确认的背景')
  const aliases = service.updateAuthorControl(id, ['作者'])
  service.recordTurn(id, { sessionId: 'fixture', turnSeq: 7, messageSeq: 6, assistantText: '合成连续正文' })
  release.release()
  await Promise.all([scene, state, prologue, aliases])
  const final = service.getStory(id)
  assert.equal(final.story.ledgerSeq, 1)
  assert.equal(final.story.sceneVersion, 2)
  assert.equal(final.story.stateVersion, 2)
  assert.equal(final.story.prologueVersion, 1)
  assert.deepEqual(final.story.authorControl.aliases, ['作者'])
  assert.equal(final.scene.location, '西窗')
})

test('C04: concurrent accept/reject or double accept can commit exactly one author decision', async t => {
  const { service, story } = await fixture(t)
  const id = await story()
  const dir = service.storyDir(id)
  const changes = suffix => [
    { target: 'state', op: 'append', text: '状态 ' + suffix },
    { target: 'knowledge', op: 'add', proposition: '事实 ' + suffix },
  ]
  const rejected = appendProposal(dir, { changes: changes('reject') })
  const decide = (proposal, decision) => service.resolveProposal(id, proposal.id, { decision })
  const rejectedRace = await Promise.allSettled([decide(rejected, 'reject'), decide(rejected, 'accept')])
  assert.deepEqual(rejectedRace.map(result => result.status), ['fulfilled', 'rejected'])
  assert.equal(readLedger(dir).events.length, 0)

  for (const second of ['reject', 'accept']) {
    const proposal = appendProposal(dir, { changes: changes(second + '-inflight') })
    const held = latch()
    const resume = latch()
    const snapshot = service.snapshotStory.bind(service)
    service.snapshotStory = async key => { held.release(); await resume.wait; return snapshot(key) }
    const first = decide(proposal, 'accept')
    await held.wait
    const other = decide(proposal, second)
    const settled = Promise.allSettled([first, other])
    await new Promise(resolve => setImmediate(resolve))
    resume.release()
    const results = await settled
    assert.deepEqual(results.map(result => result.status), ['fulfilled', 'rejected'])
    assert.equal(readLedger(dir).events.filter(row => row.sourceProposal === proposal.id).length, 1)
    service.snapshotStory = snapshot
  }
  assert.equal(service.knowledgeView(id).facts.some(fact => fact.proposition === '事实 reject'), false)

  const interrupted = appendProposal(dir, { changes: changes('interrupted') })
  const writeState = service.writeState.bind(service)
  service.writeState = async (...args) => { await writeState(...args); throw new Error('simulated write interruption') }
  await assert.rejects(decide(interrupted, 'accept'), /simulated write interruption/)
  await assert.rejects(decide(interrupted, 'reject'), /已经|已开始/)
  service.writeState = writeState
  await decide(interrupted, 'accept')
  assert.equal(readLedger(dir).events.filter(row => row.sourceProposal === interrupted.id).length, 1)
})

test('C06/C08: current preset, unique binding and retry reuse the same reserved Session', async t => {
  const { service, story, host, dataDir, creates } = await fixture(t)
  const a = await story()
  const b = await story()
  const ordinary = host('ordinary')
  ordinary.events.push({ type: 'agent-preset/selected', seq: 1, data: { agentPreset: 'standard' } })
  await assert.rejects(service.bind('ordinary', a), /预设/)
  await assert.rejects(service.bind('nonexistent', a), /不可验证/)
  const persist = service.persistBindings.bind(service)
  service.persistBindings = async (bindings, pending, former) => {
    if (bindings.size > 0) throw new Error('simulated disk failure')
    return persist(bindings, pending, former)
  }
  await assert.rejects(service.ensureStorySession(a), /simulated disk failure/)
  const reserved = service.pendingBindings.get(a)
  assert.equal(creates(), 1)
  assert.equal(service.listBindings().length, 0)
  assert.equal(JSON.parse(readFileSync(join(dataDir, 'bindings.json'), 'utf8')).pending[a], reserved)
  service.reloadBindings()
  service.persistBindings = persist
  const [first, second] = await Promise.all([service.ensureStorySession(a), service.ensureStorySession(a)])
  assert.equal(first.sessionId, reserved)
  assert.deepEqual(first, second)
  assert.equal(creates(), 1)
  host('other')
  await assert.rejects(service.bind('other', a), /已经绑定/)
  await assert.rejects(service.bind(reserved, b), /已经绑定/)
  const c = host('running')
  c.events.push({ type: 'turn/start', seq: 1, data: { turn: 1 } })
  await assert.rejects(service.bind('running', b), /运行/)
  assert.equal(service.getBinding('running'), null)
})

test('C05: Rewind blocks current snapshot branches and survives former bindings and cold reload', async t => {
  const { service, ctx, story, host } = await fixture(t)
  const id = await story()
  const session = host('story-source')
  await service.bind(session.id, id)
  await service.branchStory(id)
  await service.unbind(session.id)
  session.events.push({ type: 'user/message', seq: 10, data: { source: { kind: 'dsh-rewind' } } })
  service.reloadBindings()
  assert.equal(service.getBinding(session.id), null)
  assert.equal((await sessionSendRefusal(ctx, service, session.id))?.code, 'E_SEKAI_STORY_REWOUND')
  await assert.rejects(service.branchStory(id), /已回退/)
  const other = await story()
  const bound = host('currently-bound')
  await service.bind(bound.id, other)
  bound.events.push(...session.events)
  await assert.rejects(service.unbind(bound.id), /已回退/)
  assert.equal(service.getBinding(bound.id).storyId, other)
  assert.equal((await sessionSendRefusal(ctx, service, host('ordinary-clean', 'standard').id)), null)
})

test('C01: host witness and visible final step are mandatory; earlier assistant text is never substituted', async t => {
  const { service, story, host } = await fixture(t)
  const id = await story()
  const h = host('story-session')
  await service.bind(h.id, id)
  const add = (type, data) => {
    const event = { type, seq: h.events.length + 1, data }
    h.events.push(event)
    h.surface.nodes.add(event.seq)
    return event
  }
  const provenance = { provider: 'fixture', model: 'narrative' }
  const message = (turn, step, content) => add('assistant/message', { turn, step, message: { content, source: provenance } })
  const witness = () => service.observeEvidenceRequest(markAgentLoopRequest({ sessionId: h.id, messages: [], ...provenance }))
  const end = (turn, kind = 'completed') => add('turn/end', { turn, reason: { kind } })
  const start = (turn, step = 1) => {
    if (step === 1) add('turn/start', { turn })
    add('step/start', { turn, step })
  }
  start(1)
  message(1, 1, [{ type: 'text', text: 'without witness' }])
  assert.equal(service.recordTurnFromSession(h, end(1)).skipped, 'no-request-witness')
  start(2)
  witness()
  message(2, 1, [{ type: 'text', text: 'intermediate' }, { type: 'tool-call' }])
  add('step/end', { turn: 2, step: 1 })
  start(2, 2)
  witness()
  message(2, 2, [{ type: 'reasoning', thinking: 'not prose' }])
  assert.equal(service.recordTurnFromSession(h, end(2)).skipped, 'no-final-assistant-text')
  for (const [turn, kind] of [[3, 'max-tokens'], [4, 'error'], [5, 'aborted']]) {
    start(turn)
    witness()
    message(turn, 1, [{ type: 'text', text: 'partial' }])
    assert.equal(service.recordTurnFromSession(h, end(turn, kind)).skipped, 'incomplete-turn')
  }
  start(6)
  witness()
  const answer = message(6, 1, [{ type: 'text', text: 'only final answer' }])
  const completed = end(6)
  assert.equal(service.recordTurnFromSession(h, completed).entry.evidence.messageSeq, answer.seq)
  assert.equal(service.recordTurnFromSession(h, completed).deduped, true)
  assert.equal(service.ledgerView(id).total, 1)
})

test('C01: only the host main request can witness the final assistant message', async t => {
  const { service, story, host } = await fixture(t)
  const id = await story()
  const session = host('witness-session')
  const other = host('other-witness-session')
  await service.bind(session.id, id)
  await service.bind(other.id, await story())

  let intercept
  applyAgent({
    roleplayLab: service,
    on(name, handler) { if (name === 'llm/stream') intercept = handler },
    systemPrompt: { section() {}, context() {} },
  })
  // Use the host's actual dispatch method and the actual SEKAI middleware.
  // Admission and the final adapter are stubbed to isolate the witness boundary.
  service.admitRequest = () => ({ decision: 'allow' })
  const runtime = Object.create(LlmRuntime.prototype)
  Object.defineProperty(runtime, 'ctx', { value: {
    waterfall(_runtime, name, request, next) {
      assert.equal(name, 'llm/stream')
      return intercept(request, next)
    },
  } })
  runtime.adapterStream = async function* () { yield { type: 'finish', reason: { kind: 'completed' } } }
  async function request(target, model, main = false) {
    const options = { sessionId: target.id, provider: 'fixture', model, messages: [] }
    const chunks = await Array.fromAsync(runtime.stream(main ? markAgentLoopRequest(options) : options))
    assert.equal(chunks.length, 1)
  }

  const add = (type, data, target = session) => {
    const event = { type, seq: target.events.length + 1, data }
    target.events.push(event)
    target.surface.nodes.add(event.seq)
    return event
  }
  const start = (turn, target = session) => {
    add('turn/start', { turn }, target)
    add('step/start', { turn, step: 1 }, target)
  }
  const answer = (turn, model, step = 1) => add('assistant/message', {
    turn, step, message: { source: { provider: 'fixture', model }, content: [{ type: 'text', text: 'final ' + turn }] },
  })
  const end = turn => service.recordTurnFromSession(session, add('turn/end', { turn, reason: { kind: 'completed' } }))

  start(1)
  await request(session, 'narrative', true)
  const final = answer(1, 'narrative')
  // A host tool can dispatch a second request after the message while the step is open.
  await request(session, 'auxiliary')
  add('step/end', { turn: 1, step: 1 })
  assert.equal(end(1).entry?.evidence.messageSeq, final.seq)

  start(2)
  await request(session, 'auxiliary')
  answer(2, 'auxiliary')
  assert.equal(end(2).skipped, 'no-request-witness')

  start(3)
  start(1, other)
  await request(other, 'narrative', true)
  answer(3, 'narrative')
  assert.equal(end(3).skipped, 'no-request-witness')

  start(4)
  await request(session, 'narrative', true)
  add('step/end', { turn: 4, step: 1 })
  add('step/start', { turn: 4, step: 2 })
  answer(4, 'narrative', 2)
  assert.equal(end(4).skipped, 'no-request-witness')

  start(5)
  await request(session, 'narrative', true)
  await request(session, 'retry', true)
  answer(5, 'narrative')
  assert.equal(end(5).skipped, 'no-request-witness')

  start(6)
  answer(6, 'narrative')
  await request(session, 'narrative', true)
  assert.equal(end(6).skipped, 'no-request-witness')

  start(7)
  await request(session, 'narrative', true)
  await request(session, 'retry', true)
  const retried = answer(7, 'retry')
  assert.equal(end(7).entry?.evidence.messageSeq, retried.seq)
  assert.equal(service.ledgerView(id).total, 2)
})


test('C02: legacy HTTP turn body is no longer a ledger writer', async t => {
  const { service, story } = await fixture(t)
  const id = await story()
  let handler
  registerRoutes({ webServer: { register: spec => { handler = spec.handler } } }, service)
  let status
  const request = {
    method: 'POST', url: '/x-rp-lab/stories/' + id + '/turns', socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ turnSeq: 9, assistantText: 'untrusted input' })) },
  }
  await handler(request, { writeHead: code => { status = code }, end() {} })
  assert.equal(status, 410)
  assert.equal(service.ledgerView(id).total, 0)
})

test('C09: world writes merge sequentially and reject stale expected revisions', async t => {
  const { service, story } = await fixture(t)
  const id = await story()
  const time = { time: { mode: 'dated', date: '2026-11-17', clock: '17:05' } }
  const places = { places: [{ id: 'city', kind: 'city', name: '榆川' }] }
  await Promise.all([service.updateWorld(id, time), service.updateWorld(id, places)])
  const world = service.worldOf(id).world
  assert.equal(world.version, 2)
  assert.equal(world.time.clock, '17:05')
  assert.equal(world.places.length, 1)
  await assert.rejects(service.updateWorld(id, { places: [] }, 1), { code: 'E_WORLD_VERSION_CONFLICT' })
  assert.equal(service.worldOf(id).world.places.length, 1)
})

test('C10: an A→B→A selection cannot apply A’s old save or accept a mismatched payload', () => {
  let client
  runInNewContext(readFileSync(new URL('client.js', source), 'utf8'), {
    window: { __ModuleLoader__: { load: ({ factory }) => { client = factory(() => ({})) } } },
  })
  const firstA = { storyId: 'a' }
  const newA = { storyId: 'a' }
  assert.equal(client.matchesStoryOperation(newA, firstA, 'a', 'a'), false)
  assert.equal(client.matchesStoryOperation(newA, newA, 'a', 'b'), false)
  assert.equal(client.matchesStoryOperation(newA, newA, 'a', 'a'), true)
})
