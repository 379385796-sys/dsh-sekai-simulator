import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { restoreEvidence, restoreOfficialFork, ledgerPrefixAt } from '../fork-restore.js'
import { NativeForkRegistry } from '../native-fork.js'
import { adoptOfficialAutomatically, installOfficialForkAutomation } from '../official-fork-automation.js'
import { writeSnapshotManifest } from '../snapshot-identity.js'

const host = [
  { seq: 1, type: 'user/message' },
  { seq: 4, type: 'assistant/message' },
  { seq: 5, type: 'turn/end' },
  { seq: 8, type: 'assistant/message' },
]
const ledger = [
  { seq: 1, kind: 'turn', evidence: { messageSeq: 4, turnSeq: 5, atState: { stateVersion: 2, sceneVersion: 3 } } },
  { seq: 2, kind: 'turn', evidence: { messageSeq: 8, turnSeq: 9, atState: { stateVersion: 2, sceneVersion: 3 } } },
]

test('BETA2-F1 atSeq selects a witnessed assistant message and its pre-generation atState', () => {
  const result = restoreEvidence(ledger, host, 5)
  assert.equal(result.cutoffMessageSeq, 4)
  assert.equal(result.atState.stateVersion, 2)
  assert.equal(result.atState.sceneVersion, 3)
  assert.match(result.note, /not a claim about later edits/)
})

test('BETA2-F2 missing host or ledger witness requires confirmation, never a latest-state fallback', () => {
  assert.equal(restoreEvidence(ledger, host, 1).status, 'confirmation-required')
  assert.deepEqual(restoreEvidence([], host, 5).missing, ['ledger-turn-witness'])
})

function officialHarness(t) {
  const root = mkdtempSync(join(tmpdir(), 'sekai-official-fork-')); t.after(() => rmSync(root, { recursive: true, force: true }))
  const dataDir = join(root, 'data'); mkdirSync(dataDir, { recursive: true }); const parentDir = join(dataDir, 'stories', 'story-parent'); const snapshot = join(parentDir, 'snapshots', 'rev-001')
  mkdirSync(snapshot, { recursive: true })
  writeFileSync(join(parentDir, 'story.json'), JSON.stringify({ id: 'story-parent', title: 'Parent', mode: 'formal', cardIds: ['parent-after'], stateVersion: 9, sceneVersion: 9 }))
  writeFileSync(join(parentDir, 'state.md'), 'LATEST STATE MUST NOT LEAK')
  writeFileSync(join(parentDir, 'scene.json'), JSON.stringify({ location: 'latest' }))
  writeFileSync(join(parentDir, 'opening-materials.json'), JSON.stringify({ schema: 2, rawPrompt: 'LATEST OPENING MUST NOT LEAK' }))
  writeFileSync(join(parentDir, 'world.json'), JSON.stringify({ version: 9, marker: 'LATEST WORLD MUST NOT LEAK' }))
  writeFileSync(join(parentDir, 'prologue.md'), 'LATEST PROLOGUE MUST NOT LEAK')
  writeFileSync(join(snapshot, 'story.json'), JSON.stringify({ id: 'story-parent', mode: 'formal', cardIds: ['parent-before'], viewpointCardId: 'parent-before', playerCardId: 'parent-before', stateVersion: 2, sceneVersion: 3 }))
  writeFileSync(join(snapshot, 'state.md'), 'STATE AT CUTOFF')
  writeFileSync(join(snapshot, 'scene.json'), JSON.stringify({ location: 'at cutoff' }))
  writeFileSync(join(snapshot, 'opening-materials.json'), JSON.stringify({ schema: 2, rawPrompt: 'opening' }))
  // 快照身份清单：旧轮次无 atState 摘要，必须由 ledgerSeq < 切点证明它属于切点。
  writeSnapshotManifest(snapshot, { name: 'rev-001', ledgerSeq: 0 })
  const parentEvents = [
    { seq: 0, type: 'session/start' },
    { seq: 1, type: 'user/message' },
    { seq: 2, type: 'turn/start', data: { turn: 1 } },
    { seq: 4, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'before' }] } } },
    { seq: 8, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'after' }] } } },
  ]
  const childEvents = [...parentEvents.slice(0, 5), { seq: 5, type: 'session/end-seed', data: { inherited: true } }]
  const turns = [
    { seq: 1, kind: 'turn', storyId: 'story-parent', turnId: 'before', recordedAt: 10, evidence: { sessionId: 'parent', messageSeq: 4, turnSeq: 5, atState: { stateVersion: 2, sceneVersion: 3 } } },
    { seq: 2, kind: 'turn', storyId: 'story-parent', turnId: 'after', recordedAt: 20, evidence: { sessionId: 'parent', messageSeq: 8, turnSeq: 9, atState: { stateVersion: 9, sceneVersion: 9 } } },
  ]
  writeFileSync(join(parentDir, 'ledger.jsonl'), turns.map(row => JSON.stringify(row)).join('\n') + '\n')
  writeFileSync(join(parentDir, 'proposals.jsonl'), [
    { kind: 'proposal', id: 'p-before', evidence: { sessionId: 'parent', messageSeq: 4 } },
    { kind: 'proposal', id: 'p-after', evidence: { sessionId: 'parent', messageSeq: 8 } },
  ].map(row => JSON.stringify(row)).join('\n') + '\n')
  writeFileSync(join(parentDir, 'material-receipts.json'), JSON.stringify({ receipts: [
    { documentId: 'before', sessionId: 'parent', at: 9, sha256: 'a', evidence: { previousMessageSeq: 4, turnStartSeq: 2, lastSeq: 4 } },
    { documentId: 'after', sessionId: 'parent', at: 21, sha256: 'b' },
    { documentId: 'other-branch', sessionId: 'other', at: 1, sha256: 'c' },
  ] }))
  writeFileSync(join(parentDir, 'dynamic-cards.json'), JSON.stringify({ cards: [{ id: 'card-a', sha256: 'a', raw: 'A' }, { id: 'card-b', sha256: 'b', raw: 'B' }] }))
  const bindings = new Map([['parent', { sessionId: 'parent', storyId: 'story-parent' }]])
  const rebuilt = []
  const locks = []
  let pendingStoryWrite = Promise.resolve()
  let pendingBindingWrite = Promise.resolve()
  const enqueue = (previous, name, work) => {
    const run = previous.catch(() => {}).then(async () => { locks.push(name); return work() })
    return { run, tail: run.then(() => {}, () => {}) }
  }
  const service = {
    dataDir,
    getBinding: id => bindings.get(id) ?? null,
    storyMeta: () => JSON.parse(readFileSync(join(parentDir, 'story.json'), 'utf8')),
    storyDir: id => join(dataDir, 'stories', id),
    writeBinding: async (sessionId, storyId) => { bindings.set(sessionId, { sessionId, storyId }) },
    rebuildStoryKnowledge: async id => { rebuilt.push(id) },
    listStories: () => [],
    listBindings: () => [...bindings.values()],
    withStoryWrite: (id, work) => {
      const queued = enqueue(pendingStoryWrite, `story:${id}`, work)
      pendingStoryWrite = queued.tail
      return queued.run
    },
    withBindingWrite: work => {
      const queued = enqueue(pendingBindingWrite, 'binding', work)
      pendingBindingWrite = queued.tail
      return queued.run
    },
  }
  const registry = new NativeForkRegistry({ dataDir, getBinding: service.getBinding, unbind: async id => bindings.delete(id) })
  service.nativeForks = registry
  const parent = { session: { id: 'parent' }, events: parentEvents }
  const child = { session: { id: 'child', isSeeded: true, parentSession: 'parent', createdAt: 1 }, inheritedEventCount: 5, events: childEvents }
  return { root, dataDir, service, registry, parent, child, bindings, rebuilt, parentDir, locks }
}

test('BETA2-F3 official UI prefix restores snapshot, ledger, materials and binding without parent latest state', async t => {
  const h = officialHarness(t)
  const input = { parentSessionId: 'parent', childSessionId: 'child', atSeq: 4, parent: h.parent, child: h.child }
  const result = await h.registry.adoptOfficial({ ...input, parentStoryId: 'story-parent', inheritedEventCount: 5, preparedAt: 1, verify: async () => {} }, () => restoreOfficialFork(h.service, input))
  assert.equal(result.status, 'restored')
  assert.equal(result.claim.sourceKind, 'official-ui')
  const childDir = h.service.storyDir('story-fork-child')
  assert.equal(readFileSync(join(childDir, 'state.md'), 'utf8'), 'STATE AT CUTOFF')
  assert.equal(JSON.parse(readFileSync(join(childDir, 'scene.json'), 'utf8')).location, 'at cutoff')
  const rows = readFileSync(join(childDir, 'ledger.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  assert.deepEqual(rows.map(row => row.turnId), ['before'])
  assert.equal(readFileSync(join(childDir, 'proposals.jsonl'), 'utf8').includes('p-after'), false)
  const receipts = JSON.parse(readFileSync(join(childDir, 'material-receipts.json'), 'utf8')).receipts
  assert.deepEqual(receipts.map(row => row.documentId), ['before'])
  assert.deepEqual(JSON.parse(readFileSync(join(childDir, 'dynamic-cards.json'), 'utf8')).cards, [])
  assert.deepEqual(JSON.parse(readFileSync(join(childDir, 'story.json'), 'utf8')).cardIds, ['parent-before'])
  assert.equal(h.bindings.get('child').storyId, 'story-fork-child')
  assert.deepEqual(h.rebuilt, ['story-fork-child'])
  assert.match(readFileSync(join(h.parentDir, 'state.md'), 'utf8'), /LATEST STATE/)
  const again = await restoreOfficialFork(h.service, input)
  assert.equal(again.existing, true)
  assert.deepEqual(h.locks.slice(0, 2), ['story:story-parent', 'binding'], 'automatic restore locks the actual parent story before binding writes')
})

test('BETA2-F4 absent snapshot asks for confirmation and never binds before confirmation', async t => {
  const h = officialHarness(t)
  rmSync(join(h.parentDir, 'snapshots'), { recursive: true })
  const input = { parentSessionId: 'parent', childSessionId: 'child', atSeq: 4, parent: h.parent, child: h.child }
  const result = await restoreOfficialFork(h.service, input)
  assert.equal(result.status, 'confirmation-required')
  assert.deepEqual(result.missing, ['state-scene-snapshot'])
  assert.equal(h.bindings.has('child'), false)
  await assert.rejects(() => restoreOfficialFork(h.service, { ...input, confirmMissing: true, stateText: 'AUTHOR CONFIRMED' }), /分别确认历史 State 与 Scene/)
  const restored = await restoreOfficialFork(h.service, { ...input, confirmMissing: true, confirmedStateText: true, sceneConfirmed: true, stateText: 'AUTHOR CONFIRMED', scene: { location: 'confirmed location' } })
  assert.equal(restored.status, 'restored')
  assert.equal(readFileSync(join(h.service.storyDir(restored.storyId), 'state.md'), 'utf8'), 'AUTHOR CONFIRMED')
  const childDir = h.service.storyDir(restored.storyId)
  const { existsSync } = await import('node:fs')
  for (const file of ['world.json', 'prologue.md', 'opening-materials.json']) assert.equal(existsSync(join(childDir, file)), false)
  const childStory = JSON.parse(readFileSync(join(childDir, 'story.json'), 'utf8'))
  assert.deepEqual(childStory.cardIds, [])
  assert.equal(childStory.playerCardId, null)
  assert.equal(childStory.viewpointCardId, null)
  assert.deepEqual(JSON.parse(readFileSync(join(childDir, 'fork-restore.json'), 'utf8')).unavailableHistory.sort(), ['opening-materials.json', 'prologue.md', 'world.json'])
})

test('BETA2-F6 official adoption never claims confirmation and repeat/failed persistence recover', async t => {
  const h = officialHarness(t)
  const input = { parentStoryId: 'story-parent', parentSessionId: 'parent', childSessionId: 'child', inheritedEventCount: 5, atSeq: 4, preparedAt: 1, verify: async () => {} }
  const pending = await h.registry.adoptOfficial(input, async () => ({ status: 'confirmation-required', missing: ['state-scene-snapshot'] }))
  assert.equal(pending.status, 'confirmation-required')
  assert.equal(h.registry.get('child'), null)
  const once = await h.registry.adoptOfficial(input, () => restoreOfficialFork(h.service, { parentSessionId: 'parent', childSessionId: 'child', atSeq: 4, parent: h.parent, child: h.child }))
  const again = await h.registry.adoptOfficial(input, async () => assert.fail('must not restore twice'))
  assert.equal(again.existing, true)
  assert.equal(again.storyId, once.storyId)
})

test('BETA2-F7 adopted and read materials require an actual native boundary', async t => {
  const h = officialHarness(t)
  const file = join(h.parentDir, 'material-receipts.json')
  const payload = JSON.parse(readFileSync(file, 'utf8'))
  payload.receipts = [
    { documentId: 'adopted-before', adopted: true, sessionId: 'parent', sha256: 'a', evidence: { lastSeq: 4 } },
    { documentId: 'adopted-after', adopted: true, sessionId: 'parent', sha256: 'b', evidence: { lastSeq: 7 } },
    { documentId: 'read-during-cutoff-turn', sessionId: 'parent', sha256: 'c', evidence: { previousMessageSeq: 4, turnStartSeq: 2, lastSeq: 6 } },
    { documentId: 'read-after-cutoff', sessionId: 'parent', sha256: 'd', evidence: { previousMessageSeq: 4, turnStartSeq: 6, lastSeq: 7 } },
  ]
  writeFileSync(file, JSON.stringify(payload))
  const result = await restoreOfficialFork(h.service, { parentSessionId: 'parent', childSessionId: 'child', atSeq: 4, parent: h.parent, child: h.child })
  const receipts = JSON.parse(readFileSync(join(h.service.storyDir(result.storyId), 'material-receipts.json'), 'utf8')).receipts
  assert.deepEqual(receipts.map(receipt => receipt.documentId), ['adopted-before'])
})
test('BETA2-F8 host session event automatically restores unique official fork without a button', async t => {
  const h = officialHarness(t)
  h.service.ctx = { get: name => name === 'sessionQuery' ? { readSession: async id => id === 'parent' ? h.parent : h.child } : undefined }
  const listeners = new Map()
  const ctx = { on: (name, callback) => listeners.set(name, callback), logger: { info: () => {}, warn: () => {} } }
  installOfficialForkAutomation(ctx, h.service)
  await listeners.get('session/created')({ id: 'child' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(h.bindings.get('child').storyId, 'story-fork-child')
  assert.equal(h.registry.get('child').sourceKind, 'official-ui')
  const restored = JSON.parse(readFileSync(join(h.service.storyDir('story-fork-child'), 'story.json'), 'utf8'))
  assert.deepEqual(restored.cardIds, ['parent-before'])
})

test('BETA2-F8b carrier-scoped session/created and agent/created dispatch reaches global automation listeners', async t => {
  for (const { event, payload } of [
    { event: 'session/created', payload: { id: 'child' } },
    { event: 'agent/created', payload: { agent: { id: 'child' } } },
  ]) {
    const h = officialHarness(t)
    h.service.ctx = { get: name => name === 'sessionQuery' ? { readSession: async id => id === 'parent' ? h.parent : h.child } : undefined }
    const carrier = { scope: 'host-carrier' }
    const hooks = []
    // Mirror Cordis: this listener belongs to the plugin child scope, while the
    // host dispatches these events with a carrier filter that only admits hooks
    // from its own scope unless they were registered as global.
    const pluginCtx = {
      scope: 'plugin-child',
      on: (name, callback, options = {}) => { hooks.push({ name, callback, options, ctx: pluginCtx }); return () => {} },
      logger: { info: () => {}, warn: () => {} },
    }
    installOfficialForkAutomation(pluginCtx, h.service)
    for (const name of ['session/created', 'agent/created']) {
      const hook = hooks.find(item => item.name === name)
      assert.ok(hook, `${name} listener is registered`)
      assert.equal(hook.options.global, true, `${name} must be a global listener so carrier-scoped dispatch is not filtered out`)
    }
    const matched = hooks.filter(hook => hook.name === event && (hook.options.global === true || hook.ctx.scope === carrier.scope))
    assert.equal(matched.length, 1, `${event} survives the carrier scope filter`)
    await matched[0].callback(payload)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(h.bindings.get('child')?.storyId, 'story-fork-child', `${event} automatically binds the official fork`)
    assert.equal(h.registry.get('child')?.sourceKind, 'official-ui', `${event} automatically claims the official fork`)
  }
})

test('Phase 06 F14 automatic adoption never restores the stale discovery snapshot after verification sees a changed parent', async t => {
  const h = officialHarness(t)
  let parentReads = 0
  const changedParent = { ...h.parent, events: h.parent.events.map(event => event.seq === 4 ? { ...event, data: { message: { content: [{ type: 'text', text: 'CHANGED BEFORE VERIFY' }] } } } : event) }
  h.service.ctx = { get: name => name === 'sessionQuery' ? { readSession: async id => {
    if (id === 'parent') { parentReads += 1; return parentReads === 1 ? h.parent : changedParent }
    return h.child
  } } : undefined }
  await assert.rejects(() => adoptOfficialAutomatically(h.service, 'child'), /精确前缀/)
  assert.equal(parentReads, 2)
  assert.equal(h.bindings.has('child'), false)
  assert.equal(h.registry.get('child'), null)
  assert.equal(existsSync(h.service.storyDir('story-fork-child')), false)
})

test('BETA2-F9 persistence failure leaves retryable unbound directory and no claimed record', async t => {
  const h = officialHarness(t)
  const input = { parentSessionId: 'parent', childSessionId: 'child', atSeq: 4, parent: h.parent, child: h.child }
  const original = h.registry.persist.bind(h.registry)
  h.registry.persist = async () => { throw new Error('synthetic persistence failure') }
  await assert.rejects(() => h.registry.adoptOfficial({ parentStoryId: 'story-parent', parentSessionId: 'parent', childSessionId: 'child', inheritedEventCount: 5, atSeq: 4, preparedAt: 1, verify: async () => {} }, () => restoreOfficialFork(h.service, input)), /persistence failure/)
  assert.equal(h.bindings.has('child'), false)
  assert.equal(h.registry.get('child'), null)
  h.registry.persist = original
  const retried = await h.registry.adoptOfficial({ parentStoryId: 'story-parent', parentSessionId: 'parent', childSessionId: 'child', inheritedEventCount: 5, atSeq: 4, preparedAt: 1, verify: async () => {} }, () => restoreOfficialFork(h.service, input))
  assert.equal(retried.status, 'restored')
})
test('BETA2-F10 snapshot dynamic identities are retained while later dynamic identities cannot leak', async t => {
  const h = officialHarness(t)
  const snapshot = join(h.parentDir, 'snapshots', 'rev-001')
  const before = { documentId: 'dynamic-before', sha256: 'a', adopted: true, evidence: { lastSeq: 4 } }
  const after = { documentId: 'dynamic-after', sha256: 'b', adopted: true, evidence: { lastSeq: 9 } }
  writeFileSync(join(snapshot, 'story.json'), JSON.stringify({ id: 'story-parent', mode: 'pure', cardIds: ['card-a'], stateVersion: 2, sceneVersion: 3 }))
  writeFileSync(join(snapshot, 'material-receipts.json'), JSON.stringify({ receipts: [{ ...before, kind: 'character' }, { documentId: 'body-before', kind: 'body', associatedCharacterId: 'card-a', adopted: true, evidence: { lastSeq: 4 }, text: 'BODY BEFORE' }] }))
  writeFileSync(join(h.parentDir, 'dynamic-cards.json'), JSON.stringify({ cards: [{ id: 'card-a', sha256: 'a', raw: 'A' }, { id: 'card-b', sha256: 'b', raw: 'B' }] }))
  writeFileSync(join(h.parentDir, 'material-receipts.json'), JSON.stringify({ receipts: [{ ...before, kind: 'character' }, after, { documentId: 'body-after', kind: 'body', associatedCharacterId: 'card-a', adopted: true, evidence: { lastSeq: 9 }, text: 'BODY AFTER' }] }))
  writeSnapshotManifest(snapshot, { name: 'rev-001', ledgerSeq: 0 })
  const result = await restoreOfficialFork(h.service, { parentSessionId: 'parent', childSessionId: 'child', atSeq: 4, parent: h.parent, child: h.child })
  const childDir = h.service.storyDir(result.storyId)
  assert.deepEqual(JSON.parse(readFileSync(join(childDir, 'story.json'), 'utf8')).cardIds, ['card-a'])
  const receipts = JSON.parse(readFileSync(join(childDir, 'material-receipts.json'), 'utf8')).receipts
  assert.equal(receipts.some(receipt => receipt.documentId === 'body-after'), false)
  assert.equal(receipts.some(receipt => receipt.documentId === 'body-before'), true)
  assert.deepEqual(JSON.parse(readFileSync(join(childDir, 'dynamic-cards.json'), 'utf8')).cards.map(card => card.id), ['card-a'])
})

test('Phase 06 F13 computed empty dynamic-card scope excludes every unadopted snapshot identity', async t => {
  const h = officialHarness(t)
  const snapshot = join(h.parentDir, 'snapshots', 'rev-001')
  writeFileSync(join(snapshot, 'story.json'), JSON.stringify({
    id: 'story-parent', mode: 'formal', cardIds: ['card-b'], cardId: 'card-b',
    viewpointCardId: 'card-b', playerCardId: 'card-b', stateVersion: 2, sceneVersion: 3,
    assets: { bodyCards: { 'card-b': { documentId: 'body-b' } } },
  }))
  writeFileSync(join(snapshot, 'material-receipts.json'), JSON.stringify({ receipts: [] }))
  writeSnapshotManifest(snapshot, { name: 'rev-001', ledgerSeq: 0 })
  writeFileSync(join(h.parentDir, 'dynamic-cards.json'), JSON.stringify({ cards: [{ id: 'card-b', sha256: 'b', raw: 'B AFTER CUTOFF' }] }))
  const result = await restoreOfficialFork(h.service, { parentSessionId: 'parent', childSessionId: 'child', atSeq: 4, parent: h.parent, child: h.child })
  assert.equal(result.status, 'restored', JSON.stringify(result))
  const story = JSON.parse(readFileSync(join(h.service.storyDir(result.storyId), 'story.json'), 'utf8'))
  assert.deepEqual(story.cardIds, [])
  assert.equal(story.cardId, null)
  assert.equal(story.viewpointCardId, null)
  assert.equal(story.playerCardId, null)
  assert.deepEqual(story.assets.bodyCards, {})
  assert.equal(readFileSync(join(h.service.storyDir(result.storyId), 'story.json'), 'utf8').includes('B AFTER CUTOFF'), false)
})

test('BETA2-F5 ledger prefix excludes later author edits and retractions', () => {
  const rows = [
    { seq: 1, kind: 'author', evidence: {} },
    { seq: 2, kind: 'turn', evidence: { sessionId: 'parent', messageSeq: 4 } },
    { seq: 3, kind: 'author', evidence: {} },
    { seq: 4, kind: 'turn', evidence: { sessionId: 'parent', messageSeq: 8 } },
  ]
  assert.deepEqual(ledgerPrefixAt(rows, 4, 'parent').map(row => row.seq), [1, 2])
})

test('BETA2-F11 fork restores opening materials when the history snapshot omits them (E_RULE_INTEGRITY regression)', async t => {
  const h = officialHarness(t)
  const opening = readFileSync(join(h.parentDir, 'opening-materials.json'))
  const hash = createHash('sha256').update(opening).digest('hex')
  const parentStory = JSON.parse(readFileSync(join(h.parentDir, 'story.json'), 'utf8'))
  writeFileSync(join(h.parentDir, 'story.json'), JSON.stringify({ ...parentStory, openingHash: hash }))
  const snap = join(h.parentDir, 'snapshots', 'rev-001')
  const snapStory = JSON.parse(readFileSync(join(snap, 'story.json'), 'utf8'))
  writeFileSync(join(snap, 'story.json'), JSON.stringify({ ...snapStory, openingHash: hash }))
  rmSync(join(snap, 'opening-materials.json'))
  writeSnapshotManifest(snap, { name: 'rev-001', ledgerSeq: 0 })
  const input = { parentSessionId: 'parent', childSessionId: 'child', atSeq: 4, parent: h.parent, child: h.child }
  const result = await h.registry.adoptOfficial({ ...input, parentStoryId: 'story-parent', inheritedEventCount: 5, preparedAt: 1, verify: async () => {} }, () => restoreOfficialFork(h.service, input))
  assert.equal(result.status, 'restored')
  const childDir = h.service.storyDir('story-fork-child')
  const childOpening = join(childDir, 'opening-materials.json')
  assert.equal(existsSync(childOpening), true)
  assert.equal(createHash('sha256').update(readFileSync(childOpening)).digest('hex'), hash)
  assert.equal(JSON.parse(readFileSync(join(childDir, 'story.json'), 'utf8')).openingHash, hash)
})
test('BETA2-F12 unprovable opening materials are marked missing, never copied from the parent latest', async t => {
  const h = officialHarness(t)
  const opening = readFileSync(join(h.parentDir, 'opening-materials.json'))
  const historicalHash = createHash('sha256').update(opening).digest('hex')
  const parentStory = JSON.parse(readFileSync(join(h.parentDir, 'story.json'), 'utf8'))
  writeFileSync(join(h.parentDir, 'story.json'), JSON.stringify({ ...parentStory, openingHash: historicalHash }))
  const snap = join(h.parentDir, 'snapshots', 'rev-001')
  const snapStory = JSON.parse(readFileSync(join(snap, 'story.json'), 'utf8'))
  writeFileSync(join(snap, 'story.json'), JSON.stringify({ ...snapStory, openingHash: historicalHash }))
  rmSync(join(snap, 'opening-materials.json'))
  // 父故事当前的开局资料已被改写：内容不再等于历史 openingHash，必须拒绝复用。
  writeFileSync(join(h.parentDir, 'opening-materials.json'), JSON.stringify({ schema: 2, rawPrompt: 'EDITED AFTER CUT' }))
  writeSnapshotManifest(snap, { name: 'rev-001', ledgerSeq: 0 })
  const input = { parentSessionId: 'parent', childSessionId: 'child', atSeq: 4, parent: h.parent, child: h.child }
  const result = await h.registry.adoptOfficial({ ...input, parentStoryId: 'story-parent', inheritedEventCount: 5, preparedAt: 1, verify: async () => {} }, () => restoreOfficialFork(h.service, input))
  assert.equal(result.status, 'restored')
  const childDir = h.service.storyDir('story-fork-child')
  assert.equal(existsSync(join(childDir, 'opening-materials.json')), false)
  const childStory = JSON.parse(readFileSync(join(childDir, 'story.json'), 'utf8'))
  assert.equal(childStory.openingHash, undefined)
  const marker = JSON.parse(readFileSync(join(childDir, 'fork-restore.json'), 'utf8'))
  assert.ok(marker.unavailableHistory.includes('opening-materials.json'))
  assert.deepEqual(marker.unavailableHistory.includes('state.md'), false)
  const rows = readFileSync(join(childDir, 'ledger.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  assert.deepEqual(rows.map(row => row.turnId), ['before'])
})
