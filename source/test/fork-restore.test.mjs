import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { restoreEvidence, restoreOfficialFork, ledgerPrefixAt } from '../fork-restore.js'
import { NativeForkRegistry } from '../native-fork.js'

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
  const dataDir = join(root, 'data'); const parentDir = join(dataDir, 'stories', 'story-parent'); const snapshot = join(parentDir, 'snapshots', 'rev-001')
  mkdirSync(snapshot, { recursive: true })
  writeFileSync(join(parentDir, 'story.json'), JSON.stringify({ id: 'story-parent', title: 'Parent', mode: 'formal', cardIds: [], stateVersion: 9, sceneVersion: 9 }))
  writeFileSync(join(parentDir, 'state.md'), 'LATEST STATE MUST NOT LEAK')
  writeFileSync(join(parentDir, 'scene.json'), JSON.stringify({ location: 'latest' }))
  writeFileSync(join(parentDir, 'opening-materials.json'), JSON.stringify({ schema: 2, rawPrompt: 'opening' }))
  writeFileSync(join(snapshot, 'story.json'), JSON.stringify({ id: 'story-parent', stateVersion: 2, sceneVersion: 3 }))
  writeFileSync(join(snapshot, 'state.md'), 'STATE AT CUTOFF')
  writeFileSync(join(snapshot, 'scene.json'), JSON.stringify({ location: 'at cutoff' }))
  writeFileSync(join(snapshot, 'opening-materials.json'), JSON.stringify({ schema: 2, rawPrompt: 'opening' }))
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
    { documentId: 'before', sessionId: 'parent', at: 9, sha256: 'a', evidence: { previousMessageSeq: 4 } },
    { documentId: 'after', sessionId: 'parent', at: 21, sha256: 'b' },
    { documentId: 'other-branch', sessionId: 'other', at: 1, sha256: 'c' },
  ] }))
  writeFileSync(join(parentDir, 'dynamic-cards.json'), JSON.stringify({ cards: [{ id: 'card-a', sha256: 'a', raw: 'A' }, { id: 'card-b', sha256: 'b', raw: 'B' }] }))
  const bindings = new Map([['parent', { sessionId: 'parent', storyId: 'story-parent' }]])
  const rebuilt = []
  const service = {
    dataDir,
    getBinding: id => bindings.get(id) ?? null,
    storyMeta: () => JSON.parse(readFileSync(join(parentDir, 'story.json'), 'utf8')),
    storyDir: id => join(dataDir, 'stories', id),
    writeBinding: async (sessionId, storyId) => { bindings.set(sessionId, { sessionId, storyId }) },
    rebuildStoryKnowledge: async id => { rebuilt.push(id) },
    listStories: () => [],
    listBindings: () => [...bindings.values()],
  }
  const registry = new NativeForkRegistry({ dataDir, getBinding: service.getBinding, unbind: async id => bindings.delete(id) })
  service.nativeForks = registry
  const parent = { session: { id: 'parent' }, events: parentEvents }
  const child = { session: { id: 'child', isSeeded: true, parentSession: 'parent', createdAt: 1 }, inheritedEventCount: 5, events: childEvents }
  return { root, dataDir, service, registry, parent, child, bindings, rebuilt, parentDir }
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
  assert.equal(h.bindings.get('child').storyId, 'story-fork-child')
  assert.deepEqual(h.rebuilt, ['story-fork-child'])
  assert.match(readFileSync(join(h.parentDir, 'state.md'), 'utf8'), /LATEST STATE/)
  const again = await restoreOfficialFork(h.service, input)
  assert.equal(again.existing, true)
})

test('BETA2-F4 absent snapshot asks for confirmation and never binds before confirmation', async t => {
  const h = officialHarness(t)
  rmSync(join(h.parentDir, 'snapshots'), { recursive: true })
  const input = { parentSessionId: 'parent', childSessionId: 'child', atSeq: 4, parent: h.parent, child: h.child }
  const result = await restoreOfficialFork(h.service, input)
  assert.equal(result.status, 'confirmation-required')
  assert.deepEqual(result.missing, ['state-scene-snapshot'])
  assert.equal(h.bindings.has('child'), false)
  const restored = await restoreOfficialFork(h.service, { ...input, confirmMissing: true, stateText: 'AUTHOR CONFIRMED' })
  assert.equal(restored.status, 'restored')
  assert.equal(readFileSync(join(h.service.storyDir(restored.storyId), 'state.md'), 'utf8'), 'AUTHOR CONFIRMED')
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
