import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { filterProposals, receiptCutoff } from '../fork-restore.js'
import { NativeForkRegistry, FORK_REFUSAL, NativeForkRefusal } from '../native-fork.js'
import { collectForkLineage, inspectLedgerBoundary } from '../history-prefix.js'
import { RoleplayLabService } from '../index.js'
import { decideProposal, listProposals } from '../store.js'

// FR-02：嵌套 Fork 前缀同时含祖先会话（P）与直接父会话（C）的行。
const prefix = [
  { seq: 1, kind: 'turn', storyId: 'story-p', recordedAt: 100, evidence: { sessionId: 'P-sess', messageSeq: 4, turnSeq: 6 } },
  { seq: 2, kind: 'turn', storyId: 'story-c', recordedAt: 200, evidence: { sessionId: 'C-sess', messageSeq: 7, turnSeq: 9 } },
]

test('FR-02 nested fork keeps pending proposals from ancestor and direct-parent sessions', () => {
  const rows = [
    { kind: 'proposal', id: 'p-0001', storyId: 'story-p', createdAt: 50, evidence: { sessionId: 'P-sess', messageSeq: 4 } },
    { kind: 'proposal', id: 'p-0002', storyId: 'story-c', createdAt: 60, evidence: { sessionId: 'C-sess', messageSeq: 7 } },
    { kind: 'proposal', id: 'p-0003', storyId: 'story-c', evidence: { sessionId: 'C-sess', messageSeq: 11 } },
    { kind: 'proposal', id: 'p-0004', storyId: 'story-c', evidence: { quote: 'auto settled without session' } },
    { kind: 'decision', id: 'd-1', proposalId: 'p-0001', decision: 'reject', decidedAt: 70 },
    { kind: 'decision', id: 'd-2', proposalId: 'p-0002', decision: 'reject', decidedAt: 80 },
    { kind: 'decision', id: 'd-3', proposalId: 'p-0003', decision: 'reject', decidedAt: 90 },
    { kind: 'decision', id: 'd-4', proposalId: 'p-0004', decision: 'reject', decidedAt: 95 },
  ]
  const kept = filterProposals(rows, prefix, 'C-sess')
  assert.deepEqual(kept.map(row => row.id ?? row.proposalId), ['p-0001', 'p-0002', 'p-0004', 'd-1', 'd-2', 'd-4'])
  const unprovable = kept.find(row => row.id === 'p-0004')
  assert.deepEqual(unprovable.forkInheritance, { timing: 'unprovable', reason: 'missing-session-message-sequence', parentSessionId: 'C-sess' })
  assert.equal(kept.some(row => row.id === 'p-0003'), false, 'proposal after the nested cutoff must stay dropped')
  // Phase04 A05：缺时序证据的旧裁决不继承；提案本身可证在切点前时保留为 pending。
  const legacyPrefix = prefix.map(({ recordedAt, ...event }) => event)
  const legacyRows = rows.slice(0, 4).map(row => {
    const { createdAt, ...rest } = row
    return createdAt === undefined ? rest : { ...rest, createdAt }
  })
  const legacyKept = filterProposals([
    ...legacyRows,
    { kind: 'decision', id: 'd-1', proposalId: 'p-0001', decision: 'reject' },
    { kind: 'decision', id: 'd-2', proposalId: 'p-0002', decision: 'reject' },
    { kind: 'decision', id: 'd-4', proposalId: 'p-0004', decision: 'reject' },
  ], legacyPrefix, 'C-sess')
  assert.deepEqual(legacyKept.map(row => row.id ?? row.kind), ['p-0001', 'p-0002', 'p-0004'])
  // 缺 decidedAt 的旧决策即使前缀有入账时间也不能继承。
  const noDecisionTime = filterProposals([
    ...rows.slice(0, 2),
    { kind: 'decision', id: 'd-1', proposalId: 'p-0001', decision: 'reject' },
    { kind: 'decision', id: 'd-2', proposalId: 'p-0002', decision: 'reject' },
  ], prefix, 'C-sess')
  assert.deepEqual(noDecisionTime.map(row => row.id ?? row.kind), ['p-0001', 'p-0002'])
  // 已采纳候选（前缀 sourceProposal 引用）即使没有 session 归属也保留。
  const adopted = filterProposals([{ kind: 'proposal', id: 'p-0009', evidence: {} }], [...prefix, { seq: 3, kind: 'author', storyId: 'story-c', sourceProposal: 'p-0009', evidence: { sessionId: 'C-sess', messageSeq: 7 } }], 'C-sess')
  assert.deepEqual(adopted.map(row => row.id), ['p-0009'])
})

test('FR-02 receiptCutoff uses the receipt origin session rows inside a nested prefix', () => {
  // 祖先会话 P 的已采纳回执（lastSeq<=P 切点）与读取回执都保留。
  assert.equal(receiptCutoff({ documentId: 'a', adopted: true, sessionId: 'P-sess', evidence: { lastSeq: 5 } }, prefix, 'C-sess'), true)
  assert.equal(receiptCutoff({ documentId: 'b', adopted: true, sessionId: 'P-sess', evidence: { lastSeq: 9 } }, prefix, 'C-sess'), false)
  assert.equal(receiptCutoff({ documentId: 'c', sessionId: 'P-sess', evidence: { previousMessageSeq: 4, turnStartSeq: 2, lastSeq: 5 } }, prefix, 'C-sess'), true)
  // C 会话的回执按 C 自己的切点行（turnSeq=9）判断。
  assert.equal(receiptCutoff({ documentId: 'd', sessionId: 'C-sess', evidence: { previousMessageSeq: 7, turnStartSeq: 7, lastSeq: 8 } }, prefix, 'C-sess'), true)
  assert.equal(receiptCutoff({ documentId: 'e', sessionId: 'C-sess', evidence: { previousMessageSeq: 7, turnStartSeq: 10, lastSeq: 11 } }, prefix, 'C-sess'), false)
  // 不在前缀中的外来源会话回执一律拒绝。
  assert.equal(receiptCutoff({ documentId: 'f', adopted: false, sessionId: 'X-sess', evidence: { previousMessageSeq: 1, turnStartSeq: 1, lastSeq: 2 } }, prefix, 'C-sess'), false)
})

function registryWithClaim() {
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-fr05-'))
  const registry = new NativeForkRegistry({ dataDir, getBinding: () => null, unbind: async () => {} })
  const record = {
    schema: 'sekai-native-fork/1', intentId: 'nfo-child', status: 'claimed', sourceKind: 'official-ui',
    parentSessionId: 'parent', parentStoryId: 'story-parent', childSessionId: 'child', childStoryId: 'story-fork-child',
    atSeq: 4, inheritedEventCount: 5, seedLength: 5, durableBoundary: 'inheritedEventCount', ledgerBoundaryMapped: false,
  }
  registry.records.set(record.intentId, record)
  registry.byChildSession.set('child', record.intentId)
  return registry
}

test('FR-05 adoptOfficial replay rejects mismatched parentSessionId/parentStoryId/atSeq/inheritedEventCount', async () => {
  const registry = registryWithClaim()
  const good = { parentSessionId: 'parent', parentStoryId: 'story-parent', childSessionId: 'child', atSeq: 4, inheritedEventCount: 5 }
  const replay = await registry.adoptOfficial(good)
  assert.equal(replay.existing, true)
  assert.equal(replay.storyId, 'story-fork-child')
  for (const bad of [
    { ...good, parentSessionId: 'other-parent' },
    { ...good, parentStoryId: 'other-story' },
    { ...good, atSeq: 9 },
    { ...good, atSeq: '4' },
    { ...good, inheritedEventCount: 6 },
  ]) {
    await assert.rejects(() => registry.adoptOfficial(bad), error => {
      assert.ok(error instanceof NativeForkRefusal)
      assert.equal(error.code, FORK_REFUSAL.ADOPT_REPLAY_MISMATCH)
      assert.deepEqual(error.detail.mismatched, [Object.keys(good).find(key => bad[key] !== good[key])])
      return true
    })
  }
})

test('FR-01 collectForkLineage walks nested nativeForkOf chain and reports cycles', () => {
  const root = mkdtempSync(join(tmpdir(), 'sekai-fr01-'))
  const stories = join(root, 'stories')
  for (const [id, story] of [
    ['p', { id: 'p' }],
    ['c', { id: 'c', nativeForkOf: 'p', nativeFork: { parentSessionId: 'P-sess' } }],
    ['g', { id: 'g', nativeForkOf: 'c', nativeFork: { parentSessionId: 'C-sess' } }],
  ]) {
    mkdirSync(join(stories, id), { recursive: true })
    writeFileSync(join(stories, id, 'story.json'), JSON.stringify(story))
  }
  const lineage = collectForkLineage(join(stories, 'g'), JSON.parse(JSON.stringify({ id: 'g', nativeForkOf: 'c', nativeFork: { parentSessionId: 'C-sess' } })))
  assert.equal(lineage.ok, true)
  assert.deepEqual([...lineage.ancestors.entries()], [['c', 'C-sess'], ['p', 'P-sess']])
  const cyc = collectForkLineage(join(stories, 'x'), { id: 'x', nativeForkOf: 'x', nativeFork: { parentSessionId: 'X' } })
  assert.equal(cyc.ok, false)
  assert.equal(cyc.reason, 'native-fork-lineage-cycle')
})

test('FR-01 ledger boundary accepts ancestor rows under their own origin and rejects forged origin', () => {
  const origins = new Map([['g', 'G-sess'], ['c', 'C-sess'], ['p', 'P-sess']])
  const ledger = {
    corrupt: [],
    events: [
      { seq: 1, id: 'p-1', kind: 'turn', storyId: 'p', evidence: { sessionId: 'P-sess', messageSeq: 4 }, inheritedFrom: { sessionId: 'P-sess', messageSeq: 4 } },
      { seq: 2, id: 'c-1', kind: 'turn', storyId: 'c', evidence: { sessionId: 'C-sess', messageSeq: 7 }, inheritedFrom: { sessionId: 'C-sess', messageSeq: 7 } },
      { seq: 3, id: 'g-1', kind: 'turn', storyId: 'g', evidence: { sessionId: 'G-sess', messageSeq: 2 } },
    ],
  }
  assert.equal(inspectLedgerBoundary(ledger, 'g', origins).ok, true)

  const forgedSession = structuredClone(ledger)
  forgedSession.events[0].evidence.sessionId = 'C-sess'
  const wrongSession = inspectLedgerBoundary(forgedSession, 'g', origins)
  assert.equal(wrongSession.ok, false)
  assert.ok(wrongSession.failures.some(f => f.kind === 'session-id-drift' && f.storyId === 'p'))

  const forgedInheritance = structuredClone(ledger)
  forgedInheritance.events[0].inheritedFrom.sessionId = 'C-sess'
  const wrongInheritance = inspectLedgerBoundary(forgedInheritance, 'g', origins)
  assert.equal(wrongInheritance.ok, false)
  assert.ok(wrongInheritance.failures.some(f => f.kind === 'inherited-from-drift' && f.storyId === 'p'))
})

test('FR-04 archiveStory blocks an active M3-A native-fork child even without branchOf', async () => {
  const makeService = (activeStories, effects = []) => ({
    nativeForks: {
      withWrite: operation => operation(),
      list: () => [{ parentStoryId: 'p', childStoryId: 'c' }],
    },
    withStoryWrite: (_storyId, operation) => operation(),
    withBindingWrite: operation => operation(),
    storyMeta: () => ({ title: 'Parent' }),
    storyEditPolicy: async () => ({ state: 'idle' }),
    listStories: () => activeStories,
    cancelJobsForLifecycle: () => { effects.push('cancel'); return [] },
    writeStoryMeta: () => { effects.push('archive') },
  })
  const blocked = makeService([{ id: 'p' }, { id: 'c', nativeForkOf: 'p' }])
  await assert.rejects(
    () => RoleplayLabService.prototype.archiveStory.call(blocked, 'p', 'Parent'),
    /子分支/,
  )
  assert.deepEqual(blocked.archivedStories ?? null, null)

  const effects = []
  const archived = await RoleplayLabService.prototype.archiveStory.call(makeService([{ id: 'p' }], effects), 'p', 'Parent')
  assert.deepEqual(archived, { archived: true, storyId: 'p', cancelledJobs: [] })
  assert.deepEqual(effects, ['cancel', 'archive'])
})

test('Phase03 unprovable inherited proposal stays pending and cannot be adopted', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sekai-fork-unprovable-'))
  const row = {
    schema: 'sekai-store/1', kind: 'proposal', id: 'p-0001', storyId: 'story-fork',
    seq: 1, summary: '继承自切点不可证明时段', changes: [], evidence: {},
    forkInheritance: { timing: 'unprovable', reason: 'missing-session-message-sequence', parentSessionId: 'C-sess' },
    recordedAt: 1,
  }
  writeFileSync(join(dir, 'proposals.jsonl'), JSON.stringify(row) + '\n', 'utf8')
  assert.throws(
    () => decideProposal(dir, 'p-0001', { decision: 'accept' }),
    error => error?.code === 'E_FORK_INHERITANCE_UNPROVABLE',
  )
  assert.equal(listProposals(dir).proposals[0].status, 'pending')
})
