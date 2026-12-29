import assert from 'node:assert/strict'
import test from 'node:test'
import { apply, ensureAgentAdmission } from '../agent.js'
import { RoleplayLabService } from '../index.js'

/** Minimal Cordis-like preset context. `effect` executes immediately and keeps
 * the returned disposer, mirroring how `apply(ctx)` registers HS-01 cleanup. */
function createHost(label) {
  const handlers = new Map()
  const disposers = []
  const ctx = {
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    on(event, fn) {
      const list = handlers.get(event) ?? []
      list.push(fn)
      handlers.set(event, list)
      return () => {}
    },
    get(name) {
      if (name === 'agentPresets') return { composedPreset: () => 'roleplay-lab' }
      return undefined
    },
    logger: { warn() {}, info() {}, error() {} },
    systemPrompt: { section() {}, context() {} },
    roleplayLab: {
      dataDir: '',
      getBinding: () => undefined,
      getNativeForkBinding: () => undefined,
      formerBindings: new Set(),
      previousBindingStories: new Set(),
      pendingBindings: new Map(),
      noteAgentRestored: () => {},
      startNativeJourney: () => Promise.resolve(),
      promptParts: () => ({ rules: 'R3', protocol: 'P' }),
      applyRestoreGuard: () => ({ ok: true }),
      prepareContextView: () => ({ reuse: null }),
      captureContextAdmission: () => {},
      reconcileContextView: () => {},
      contextLifecycleEnabled: () => true,
      admitRequest: () => ({ decision: 'allow' }),
      observeEvidenceRequest: () => {},
    },
  }
  apply(ctx)
  const emit = (event, payload) => {
    for (const fn of handlers.get(event) ?? []) fn(payload)
  }
  // Cordis runs effect disposers when the plugin fiber is disposed (plugin
  // deactivate/reload). Order is not material for this single effect.
  const disposePlugin = () => {
    for (const dispose of disposers.splice(0).reverse()) dispose()
  }
  return { label, ctx, emit, disposePlugin }
}

/** Agent double whose SEKAIness is visible to every host (preset name), so a
 * stale registry entry would be touched by any live host's tools/change scan. */
function createAgent(host, name) {
  const calls = { getAll: 0, restricted: [] }
  const agent = {
    id: `${host.label}-${name}`,
    session: { id: `session-${host.label}-${name}`, agentPreset: 'roleplay-lab' },
    ctx: {
      on: () => () => {},
      tools: {
        getAll: () => { calls.getAll += 1; return [] },
        restrict: ({ deny }) => { calls.restricted.push(...deny) },
      },
    },
  }
  return { agent, calls }
}

function reset(...entries) {
  for (const entry of entries) {
    entry.calls.getAll = 0
    entry.calls.restricted.length = 0
  }
}

test('HS-01 agent/disposed removes only the disposed agent from admission checks', () => {
  const host = createHost('single')
  const a = createAgent(host, 'a')
  const b = createAgent(host, 'b')
  host.emit('agent/created', { agent: a.agent, source: 'create' })
  host.emit('agent/created', { agent: b.agent, source: 'create' })

  reset(a, b)
  host.emit('tools/change', {})
  assert.equal(a.calls.getAll, 1, 'live agent a is checked on tools/change')
  assert.equal(b.calls.getAll, 1, 'live agent b is checked on tools/change')

  host.emit('agent/disposed', { agent: a.agent })
  reset(a, b)
  host.emit('tools/change', {})
  assert.equal(a.calls.getAll, 0, 'disposed agent must not be used for admission again')
  assert.equal(b.calls.getAll, 1, 'disposing one agent must not drop another live agent')
})

test('HS-01 plugin dispose drops its stale agents so a live preset context does not use them', () => {
  const first = createHost('first')
  const second = createHost('second')
  const a = createAgent(first, 'a')
  const b = createAgent(first, 'b')
  const live = createAgent(second, 'live')
  for (const entry of [a, b]) first.emit('agent/created', { agent: entry.agent, source: 'create' })
  second.emit('agent/created', { agent: live.agent, source: 'create' })

  first.disposePlugin()
  reset(a, b, live)
  // The remaining preset context scans the shared module-level registry. If
  // the disposed plugin left agents there, they would be admitted/restricted
  // by this live context even though their plugin is gone.
  second.emit('tools/change', {})
  assert.equal(a.calls.getAll, 0, 'stale agent a from disposed plugin is not scanned')
  assert.equal(b.calls.getAll, 0, 'stale agent b from disposed plugin is not scanned')
  assert.equal(live.calls.getAll, 1, 'agent of the live preset context is still scanned')
})

test('HS-01 disposing one preset context keeps another live context agents intact', () => {
  const first = createHost('one')
  const second = createHost('two')
  const a = createAgent(first, 'a')
  const b = createAgent(second, 'b')
  first.emit('agent/created', { agent: a.agent, source: 'create' })
  second.emit('agent/created', { agent: b.agent, source: 'create' })

  first.disposePlugin()
  reset(a, b)
  second.emit('tools/change', {})
  assert.equal(a.calls.getAll, 0, 'released agent is no longer scanned')
  assert.equal(b.calls.getAll, 1, 'live agent owned by the other context remains')
})

test('HS-01 an agent shared by two live contexts survives disposal of one owner', () => {
  const first = createHost('shared-first')
  const second = createHost('shared-second')
  const shared = createAgent(first, 'shared')
  // Shared ownership models a plugin reload overlapping with its predecessor:
  // the replacement context re-admits a still-live agent before the old fiber
  // finishes disposal. Both contexts hold it until their own effect disposes.
  ensureAgentAdmission(first.ctx, shared.agent)
  ensureAgentAdmission(second.ctx, shared.agent)

  first.disposePlugin()
  reset(shared)
  second.emit('tools/change', {})
  assert.equal(shared.calls.getAll, 1, 'agent still owned by the live second context stays admitted')

  second.disposePlugin()
  const third = createHost('shared-third')
  reset(shared)
  third.emit('tools/change', {})
  assert.equal(shared.calls.getAll, 0, 'agent is released once its last owner context is disposed')
})

test('HS-01 agent/disposed prunes every owner set so an old owner disposal cannot evict a live agent', () => {
  const first = createHost('prune-first')
  const second = createHost('prune-second')
  const third = createHost('prune-third')
  const shared = createAgent(first, 'shared')
  ensureAgentAdmission(first.ctx, shared.agent)
  ensureAgentAdmission(second.ctx, shared.agent)

  // Disposal is observed by one host while the other may still hold a stale
  // owner entry. Forgetting must clear every owner set.
  first.emit('agent/disposed', { agent: shared.agent })
  // The same agent object is admitted again by a fresh context (e.g. a reload).
  ensureAgentAdmission(third.ctx, shared.agent)

  // Disposing the unrelated old owner must not evict the freshly admitted agent.
  second.disposePlugin()
  reset(shared)
  third.emit('tools/change', {})
  assert.equal(shared.calls.getAll, 1, 'agent re-admitted by third stays admitted after second is disposed')
})

// HS-02 regression: a lock holder that throws must still wait for every
// reentrant write it already let in, otherwise the next queued holder starts
// while the inner write is in flight (A→B→A→B interleaving).
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

for (const kind of ['binding', 'story']) {
  test(`HS-02 ${kind}: a failing outer write drains reentrant inner writes before the next holder`, async () => {
    const lock = kind === 'binding' ? { bindingWrites: Promise.resolve() } : { pendingStoryWrites: new Map() }
    const run = write => kind === 'binding'
      ? RoleplayLabService.prototype.withBindingWrite.call(lock, write)
      : RoleplayLabService.prototype.withStoryWrite.call(lock, 'story-a', write)
    const order = []
    let inner
    await assert.rejects(run(async () => {
      order.push('A-start')
      inner = run(async () => {
        order.push('B-start')
        await delay(40)
        order.push('B-end')
      })
      await delay(10)
      order.push('A-throw')
      throw new Error('A-fail')
    }), /A-fail/)
    await run(async () => {
      order.push('C-start')
      await delay(20)
      order.push('C-end')
    })
    await inner
    const innerEnd = order.indexOf('B-end')
    const nextStart = order.indexOf('C-start')
    assert.ok(innerEnd !== -1 && nextStart !== -1 && innerEnd < nextStart,
      `inner write must finish before the next holder starts: ${order.join(', ')}`)
    assert.ok(order.indexOf('C-end') > nextStart, `next holder must run to completion: ${order.join(', ')}`)
  })
}
