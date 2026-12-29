import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import { RoleplayLabService, registerRoutes } from '../index.js'
import { filterProposals, inspectOfficialFork, restoreOfficialFork } from '../fork-restore.js'
import { NativeForkRegistry } from '../native-fork.js'
import { adoptOfficialAutomatically, discoverOfficialFork } from '../official-fork-automation.js'
import { sessionSendRefusal } from '../session-send-boundary.js'
import { appendProposal, decideProposal, listProposals, readLedger } from '../store.js'
import { forkInheritDigest } from '../snapshot-identity.js'

// ─────────────────────────────────────────────────────────────────────────────
// Phase04 A05：Fork 候选/裁决继承的时间边界 + 不可验证采纳的写前校验。
// 约定：切点前缀账本每行有 recordedAt；reject 只有在 decidedAt 严格早于
// 前缀最后入账时间（且不早于候选 createdAt）时才能证明发生在切点之前。
// accept 只以切点前缀里真实的 sourceProposal 提交事件为证。
// ─────────────────────────────────────────────────────────────────────────────

const CARDS = [{ id: 'linlan', name: '林岚' }]

async function makeService(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-p04-fork-'))
  const ctx = new Context()
  const service = new RoleplayLabService(ctx, { dataDir, ruleIntegrity: 'production-r3' }, () => ({ active: [] }))
  await service.start()
  service.deployDefaultRules()
  t.after(() => { ctx.dispose?.(); rmSync(dataDir, { recursive: true, force: true }) })
  return { service, dataDir, ctx }
}

function freezeClock(t, start = 1_800_000_000_000) {
  const real = Date.now
  const clock = { now: start }
  Date.now = () => clock.now
  t.after(() => { Date.now = real })
  return clock
}

async function makeStory(service) {
  const { story } = await service.createStory({
    title: 'A05 切点测试', mode: 'formal', cardIds: ['linlan'], viewpointCardId: 'linlan', playerCardId: 'linlan',
    opening: { continuation: '', rawPrompt: '开始', sections: {}, files: [], settings: {}, attachments: [] },
  })
  await service.updateState(story.id, '# 状态\n- 底线\n')
  return story.id
}

const proposalRow = (id, overrides = {}) => ({
  schema: 'sekai-proposal/1', kind: 'proposal', id, seq: 1, storyId: 'story-x',
  createdAt: 50, origin: 'manual', summary: 's', rationale: 'r',
  changes: [{ target: 'state', op: 'append', text: `- ${id}` }], evidence: { sessionId: 'parent', messageSeq: 4 }, risk: 'low', baseStateVersion: 1,
  ...overrides,
})

const decisionRow = (id, proposalId, decision, overrides = {}) => ({
  schema: 'sekai-proposal/1', kind: 'decision', id, proposalId, decision, decidedAt: 100, note: `note-${id}`,
  ...overrides,
})

test('A05 filterProposals: pre-cut accept proven only by prefix sourceProposal event', () => {
  const prefix = [
    { seq: 1, kind: 'turn', recordedAt: 100, storyId: 'story-x', evidence: { sessionId: 'parent', messageSeq: 4 } },
    { seq: 2, kind: 'author', recordedAt: 110, storyId: 'story-x', sourceProposal: 'p-a' },
    { seq: 3, kind: 'author', recordedAt: 120, storyId: 'story-x', sourceProposal: 'p-crash' },
    { seq: 4, kind: 'turn', recordedAt: 200, storyId: 'story-x', evidence: { sessionId: 'parent', messageSeq: 8 } },
  ]
  const rows = [
    proposalRow('p-a', { createdAt: 50 }),
    decisionRow('d-a', 'p-a', 'accept', { decidedAt: 110, note: 'pre-cut accept' }),
    // 崩溃恢复：提交事件在切点前缀里，但 decision 行与备注是作者在切点后补写的。
    proposalRow('p-crash', { createdAt: 55 }),
    decisionRow('d-crash', 'p-crash', 'accept', { decidedAt: 250, note: 'post-cut recovery note' }),
    // 旧数据缺少 decidedAt：即使有提交事件也不能证明裁决/备注发生在切点前。
    proposalRow('p-legacy-ok', { createdAt: 56 }),
    decisionRow('d-legacy-ok', 'p-legacy-ok', 'accept', { decidedAt: undefined, note: 'legacy unknown-time accept' }),
    proposalRow('p-future', { createdAt: 50 }),
    decisionRow('d-future', 'p-future', 'accept', { decidedAt: 300, note: 'post-cut accept' }),
  ]
  const kept = filterProposals(rows, prefix, 'parent')
  assert.deepEqual(kept.map(row => row.id ?? row.proposalId), ['p-a', 'p-crash', 'p-legacy-ok', 'p-future', 'd-a'])
  assert.equal(kept.find(row => row.id === 'd-a').note, 'pre-cut accept')
  assert.equal(kept.some(row => row.id === 'd-crash' || row.note === 'post-cut recovery note'), false)
  assert.equal(kept.some(row => row.id === 'd-legacy-ok' || row.note === 'legacy unknown-time accept'), false)
  assert.equal(kept.some(row => row.id === 'd-future' || row.note === 'post-cut accept'), false)
})

test('A05 filterProposals: pre-cut rejection proven by strict time bound, post/ambiguous/unverifiable dropped', () => {
  const prefix = [
    { seq: 1, kind: 'turn', recordedAt: 100, storyId: 'story-x', evidence: { sessionId: 'parent', messageSeq: 4 } },
    { seq: 2, kind: 'turn', recordedAt: 200, storyId: 'story-x', evidence: { sessionId: 'parent', messageSeq: 8 } },
  ]
  const rows = [
    proposalRow('p-pre', { createdAt: 50 }),
    decisionRow('d-pre', 'p-pre', 'reject', { decidedAt: 150, note: 'pre-cut reject' }),
    proposalRow('p-post', { createdAt: 50 }),
    decisionRow('d-post', 'p-post', 'reject', { decidedAt: 250, note: 'post-cut reject' }),
    proposalRow('p-eq', { createdAt: 50 }),
    decisionRow('d-eq', 'p-eq', 'reject', { decidedAt: 200, note: 'ambiguous same-ms reject' }),
    proposalRow('p-oldevent', { createdAt: 50 }),
    decisionRow('d-old', 'p-oldevent', 'reject', { decidedAt: undefined, note: 'missing decidedAt' }),
    proposalRow('p-inverted', { createdAt: 160 }),
    decisionRow('d-inverted', 'p-inverted', 'reject', { decidedAt: 150, note: 'decided before proposal created' }),
    proposalRow('p-after', { evidence: { sessionId: 'parent', messageSeq: 12 } }),
    decisionRow('d-after', 'p-after', 'reject', { decidedAt: 150 }),
    proposalRow('p-other-session', { evidence: { sessionId: 'stranger', messageSeq: 4 } }),
  ]
  const kept = filterProposals(rows, prefix, 'parent')
  assert.deepEqual(kept.map(row => row.id), ['p-pre', 'p-post', 'p-eq', 'p-oldevent', 'p-inverted', 'd-pre'])
  assert.equal(kept.filter(row => row.kind === 'decision').map(row => row.id).join(','), 'd-pre')
  assert.equal(kept.find(row => row.id === 'd-pre').note, 'pre-cut reject')
  for (const id of ['p-post', 'p-eq', 'p-oldevent', 'p-inverted']) {
    assert.equal(kept.some(row => row.id === id && row.kind === 'decision'), false, `${id} future/unproven decision must not be inherited`)
  }
  // 前缀账本没有 recordedAt 时，reject 一律不可证，只保留可证的提案本身。
  const noTimes = filterProposals(rows, prefix.map(({ recordedAt, ...event }) => event), 'parent')
  assert.deepEqual(noTimes.map(row => row.id), ['p-pre', 'p-post', 'p-eq', 'p-oldevent', 'p-inverted'])
  // 无 createdAt 的旧提案行仍可凭 decidedAt 证明 reject 在切点前。
  const legacyRows = [
    { kind: 'proposal', id: 'p-legacy', evidence: { sessionId: 'parent', messageSeq: 4 } },
    { kind: 'decision', id: 'd-legacy', proposalId: 'p-legacy', decision: 'reject', decidedAt: 150, note: 'legacy pre-cut' },
  ]
  const legacyKept = filterProposals(legacyRows, prefix, 'parent')
  assert.deepEqual(legacyKept.map(row => row.id), ['p-legacy', 'd-legacy'])
})

test('A05 filterProposals: unprovable proposals stay pending; post-cut decisions never ride along', () => {
  const prefix = [
    { seq: 1, kind: 'turn', recordedAt: 100, storyId: 'story-x', evidence: { sessionId: 'parent', messageSeq: 4 } },
    { seq: 2, kind: 'turn', recordedAt: 200, storyId: 'story-x', evidence: { sessionId: 'parent', messageSeq: 8 } },
  ]
  const rows = [
    proposalRow('p-unknown', { evidence: { quote: 'auto settled without session' } }),
    decisionRow('d-unknown-post', 'p-unknown', 'accept', { decidedAt: 300, note: 'future accept' }),
    proposalRow('p-unknown-rej', { evidence: {} }),
    decisionRow('d-unknown-pre', 'p-unknown-rej', 'reject', { decidedAt: 150, note: 'proven pre-cut close' }),
    proposalRow('p-unknown-future-rej', { evidence: {} }),
    decisionRow('d-unknown-future', 'p-unknown-future-rej', 'reject', { decidedAt: 400, note: 'future reject' }),
  ]
  const kept = filterProposals(rows, prefix, 'parent')
  assert.deepEqual(kept.map(row => row.id ?? row.proposalId), ['p-unknown', 'p-unknown-rej', 'p-unknown-future-rej', 'd-unknown-pre'])
  const unknown = kept.find(row => row.id === 'p-unknown')
  assert.deepEqual(unknown.forkInheritance, { timing: 'unprovable', reason: 'missing-session-message-sequence', parentSessionId: 'parent' })
  assert.equal(kept.some(row => row.note === 'future accept' || row.note === 'future reject'), false)
  // 未决(unprovable)提案若被错误地写入了切点后 accept，仍不继承裁决；其 marker 保留。
  const carried = filterProposals([{ ...unknown }, decisionRow('d-2', 'p-unknown', 'accept', { decidedAt: 500 })], prefix, 'parent')
  assert.deepEqual(carried.map(row => row.id), ['p-unknown'])
  assert.equal(carried[0].forkInheritance.timing, 'unprovable')
})

test('A05 filterProposals: multi-generation fork keeps pre-cut history and drops each generation future decisions', () => {
  // P 在 recordedAt 200 切给 C1；C1 在 500 切给 C2。
  const pPrefix = [
    { seq: 1, kind: 'turn', recordedAt: 100, storyId: 'story-p', evidence: { sessionId: 'P-sess', messageSeq: 4 } },
    { seq: 2, kind: 'author', recordedAt: 150, storyId: 'story-p', sourceProposal: 'p-p1' },
    { seq: 3, kind: 'turn', recordedAt: 200, storyId: 'story-p', evidence: { sessionId: 'P-sess', messageSeq: 8 } },
  ]
  const pRows = [
    proposalRow('p-p1', { createdAt: 50, storyId: 'story-p', evidence: { sessionId: 'P-sess', messageSeq: 4 } }),
    decisionRow('d-p1', 'p-p1', 'accept', { decidedAt: 150, note: 'P pre-cut accept' }),
    proposalRow('p-p2', { createdAt: 55, storyId: 'story-p', evidence: { sessionId: 'P-sess', messageSeq: 4 } }),
    proposalRow('p-p3', { createdAt: 60, storyId: 'story-p', evidence: { sessionId: 'P-sess', messageSeq: 4 } }),
    decisionRow('d-p3', 'p-p3', 'reject', { decidedAt: 180, note: 'P pre-cut reject' }),
    proposalRow('p-p4', { createdAt: 65, storyId: 'story-p', evidence: { sessionId: 'P-sess', messageSeq: 4 } }),
    decisionRow('d-p4', 'p-p4', 'accept', { decidedAt: 900, note: 'P post-cut accept' }),
    proposalRow('p-late', { createdAt: 70, storyId: 'story-p', evidence: { sessionId: 'P-sess', messageSeq: 12 } }),
  ]
  const c1Rows = filterProposals(pRows, pPrefix, 'P-sess')
  assert.deepEqual(c1Rows.map(row => row.id ?? row.proposalId), ['p-p1', 'p-p2', 'p-p3', 'p-p4', 'd-p1', 'd-p3'])

  // C1 在切点前（450）采纳 p-p2；在切点后（600）采纳 p-p4、拒绝 p-late-2；C1 自己的回合在 500。
  const p2Row = c1Rows.find(row => row.id === 'p-p2')
  const p4Row = c1Rows.find(row => row.id === 'p-p4')
  const c1RowsExtended = [
    ...c1Rows,
    decisionRow('d-p2', 'p-p2', 'accept', { decidedAt: 450, note: 'C1 pre-cut accept' }),
    proposalRow('p-late-2', { createdAt: 60, storyId: 'story-c1', evidence: { sessionId: 'P-sess', messageSeq: 4 } }),
    decisionRow('d-p4', 'p-p4', 'accept', { decidedAt: 600, note: 'C1 post-cut accept' }),
    decisionRow('d-late-2', 'p-late-2', 'reject', { decidedAt: 650, note: 'C1 post-cut reject' }),
  ]
  const c2Prefix = [
    ...pPrefix,
    { seq: 4, kind: 'author', recordedAt: 450, storyId: 'story-c1', sourceProposal: 'p-p2' },
    { seq: 5, kind: 'turn', recordedAt: 500, storyId: 'story-c1', evidence: { sessionId: 'C1-sess', messageSeq: 12 } },
  ]
  const c2Rows = filterProposals(c1RowsExtended, c2Prefix, 'C1-sess')
  const byId = new Map(c2Rows.map(row => [row.id, row]))
  assert.equal(byId.has('d-p1'), true, 'P pre-cut accept inherited')
  assert.equal(byId.get('d-p3').note, 'P pre-cut reject')
  assert.equal(byId.has('d-p2'), true, 'C1 pre-cut accept inherited')
  assert.equal(byId.has('d-p4'), false, 'C1 post-cut accept must not reach C2')
  assert.equal(byId.has('d-late-2'), false, 'C1 post-cut reject must not reach C2')
  assert.equal(byId.has('d-p4') || c2Rows.some(row => row.note === 'C1 post-cut accept'), false)
  assert.equal(p2Row.id, 'p-p2')
  assert.equal(p4Row.id, 'p-p4')
  // p-p4 在 C1 的 pending 提案在 C2 仍是 pending；p-p3 是 C1 切点前已拒绝的候选则保持 rejected。
  assert.equal(c2Rows.some(row => row.kind === 'decision' && row.proposalId === 'p-p3'), true)
  // C2 子故事可以独立裁决 p-p4。
  const c2Own = [...c2Rows, decisionRow('d-c2-p4', 'p-p4', 'accept', { decidedAt: 800, note: 'C2 own accept' })]
  const c3Rows = filterProposals(c2Own, [...c2Prefix, { seq: 6, kind: 'author', recordedAt: 800, storyId: 'story-c2', sourceProposal: 'p-p4' }, { seq: 7, kind: 'turn', recordedAt: 850, storyId: 'story-c2', evidence: { sessionId: 'C2-sess', messageSeq: 15 } }], 'C2-sess')
  assert.equal(c3Rows.some(row => row.id === 'd-c2-p4'), true, 'C2 own pre-cut accept reaches C3')
  assert.equal(c3Rows.some(row => row.id === 'd-p2'), true, 'older pre-cut accept survives multiple generations')
})

test('A05 store decideProposal: unprovable accept rejected before any decision write; reject closes safely', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sekai-p04-store-'))
  const proposal = appendProposal(dir, {
    id: 'p-0001', storyId: 'story-x', summary: '未决候选',
    changes: [{ target: 'state', op: 'append', text: '- 继承变更' }], evidence: {},
  })
  const path = join(dir, 'proposals.jsonl')
  const unprovable = { ...proposal, id: 'p-0002', seq: 2, forkInheritance: { timing: 'unprovable', reason: 'missing-session-message-sequence', parentSessionId: 'parent' } }
  const unknownTiming = { ...proposal, id: 'p-0003', seq: 3, forkInheritance: { timing: 'unknown' } }
  writeFileSync(path, [proposal, unprovable, unknownTiming].map(row => JSON.stringify(row)).join('\n') + '\n', 'utf8')
  const before = readFileSync(path, 'utf8')

  for (const id of ['p-0002', 'p-0003']) {
    assert.throws(() => decideProposal(dir, id, { decision: 'accept', note: '不应写入' }), error => error.code === 'E_FORK_INHERITANCE_UNPROVABLE' && error.detail.proposalId === id)
    assert.equal(readFileSync(path, 'utf8'), before, 'blocked accept must not append any row')
    const row = listProposals(dir).proposals.find(item => item.id === id)
    assert.equal(row.status, 'pending')
    assert.equal(row.note, '')
  }
  // 拒绝是安全出口：只写一条 decision 行，不产生其他副作用。
  decideProposal(dir, 'p-0002', { decision: 'reject', note: '作者关闭未决候选' })
  const after = readFileSync(path, 'utf8')
  const appended = after.slice(before.length).trim().split('\n').map(line => JSON.parse(line))
  assert.equal(appended.length, 1)
  assert.equal(appended[0].kind, 'decision')
  assert.equal(appended[0].proposalId, 'p-0002')
  assert.equal(appended[0].decision, 'reject')
  assert.equal(appended[0].note, '作者关闭未决候选')
  assert.equal(readFileSync(path, 'utf8').startsWith(before), true, 'existing rows must be byte-preserved')
  const row = listProposals(dir).proposals.find(item => item.id === 'p-0002')
  assert.equal(row.status, 'rejected')
  assert.equal(row.note, '作者关闭未决候选')
  // 已关闭的候选不能再被采纳（即使先拒绝后重试 accept）。
  assert.throws(() => decideProposal(dir, 'p-0002', { decision: 'accept' }), /候选已处理/)
  // 普通（非继承）候选的接受/拒绝路径不变。
  decideProposal(dir, 'p-0001', { decision: 'accept', note: '正常采纳' })
  assert.equal(listProposals(dir).proposals.find(item => item.id === 'p-0001').status, 'accepted')
})

/** 故事目录内所有平面文件的字节快照（不含历史快照目录），用于验证失败路径零副作用。 */
function dirSnapshot(dir) {
  const out = {}
  for (const name of readdirSync(dir).sort()) {
    if (name === 'snapshots') continue
    const path = join(dir, name)
    if (statSync(path).isFile()) out[name] = readFileSync(path).toString('base64')
  }
  return out
}

const statusOf = (storyDir, id) => listProposals(storyDir).proposals.find(item => item.id === id)
const authorEvents = storyDir => readLedger(storyDir).events.filter(event => event.kind === 'author')

test('A05 service fork lifecycle: cut-time evidence, unprovable guard, crash recovery, multi-generation independence', async t => {
  const clock = freezeClock(t)
  const { service } = await makeService(t)
  const parentId = await makeStory(service)
  const parentDir = service.storyDir(parentId)

  // 第一轮：候选的合法存在时间锚点（messageSeq 4 在切点前缀中）。
  clock.now += 1000
  service.recordTurn(parentId, { sessionId: 'parent-session', turnSeq: 4, messageSeq: 4, assistantText: '第一轮正文。', authorText: '作者行动一', terminal: 'completed' })
  clock.now += 1000
  const mk = (summary, text, evidence = { sessionId: 'parent-session', messageSeq: 4 }) => service.createProposal(parentId, {
    summary, rationale: summary, changes: [{ target: 'state', op: 'append', text }], evidence,
  })
  const pAccept = mk('切点前采纳', '- 切点前已采纳的事实')
  const pReject = mk('切点前拒绝', '- 切点前拒绝的事实')
  const pPending = mk('待定候选', '- 待定事实')
  const pFutureAccept = mk('切点后采纳', '- 切点后采纳的事实')
  const pFutureReject = mk('切点后拒绝', '- 切点后拒绝的事实')
  const pCrash = mk('崩溃恢复候选', '- 崩溃前已写入的事实')
  const pUnknown = mk('缺归属候选', '- 缺归属事实', { quote: '自动结算，无会话归属' })
  const pUnknownFuture = mk('缺归属未来采纳', '- 缺归属未来事实', {})

  clock.now += 1000
  await service.resolveProposal(parentId, pAccept.id, { decision: 'accept', note: '切点前采纳备注' })
  await service.resolveProposal(parentId, pReject.id, { decision: 'reject', note: '切点前拒绝备注' })
  // 崩溃注入：状态已写、账本事件已入账、来源记录写入失败 → 决策行与 pending 清理尚未发生。
  const realProvenance = service.recordStateProvenance.bind(service)
  let injected = false
  service.recordStateProvenance = (...args) => {
    if (!injected) { injected = true; throw new Error('injected-source-failure') }
    return realProvenance(...args)
  }
  await assert.rejects(() => service.resolveProposal(parentId, pCrash.id, { decision: 'accept', note: '崩溃前确认备注' }), /injected-source-failure/)
  service.recordStateProvenance = realProvenance
  assert.equal(statusOf(parentDir, pCrash.id).status, 'pending', 'crash leaves decision unwritten')
  assert.equal(authorEvents(parentDir).filter(event => event.sourceProposal === pCrash.id).length, 1, 'commit event reached the ledger before the crash')
  assert.equal(service.storyMeta(parentId).pendingProposalAcceptance?.proposalId, pCrash.id, 'crash leaves recovery marker')
  assert.equal(readFileSync(join(parentDir, 'state.md'), 'utf8').split('- 崩溃前已写入的事实').length - 1, 1, 'crash applied state exactly once')

  // 第二轮（切点，messageSeq 8）。
  clock.now += 1000
  service.recordTurn(parentId, { sessionId: 'parent-session', turnSeq: 5, messageSeq: 8, assistantText: '第二轮正文。', authorText: '作者行动二', terminal: 'completed' })
  clock.now += 1000
  await service.snapshotStory(parentId)
  // 切点之后父故事才处理：采纳、拒绝、缺归属采纳。这些未来裁决/备注都不得进入子故事。
  clock.now += 5000
  // 父故事在切点后补完崩溃恢复（写 decision 行与备注），随后继续处理其他候选。
  const parentRecovery = await service.resolveProposal(parentId, pCrash.id, { decision: 'accept', note: '父故事崩溃恢复备注' })
  assert.equal(parentRecovery.alreadyConfirmed, true, 'parent crash recovery reuses the pre-cut commit event')
  assert.equal(statusOf(parentDir, pCrash.id).status, 'accepted')
  assert.equal(statusOf(parentDir, pCrash.id).note, '父故事崩溃恢复备注')
  assert.equal(authorEvents(parentDir).filter(event => event.sourceProposal === pCrash.id).length, 1)
  assert.equal(readFileSync(join(parentDir, 'state.md'), 'utf8').split('- 崩溃前已写入的事实').length - 1, 1, 'parent recovery must not duplicate state')
  await service.resolveProposal(parentId, pFutureAccept.id, { decision: 'accept', note: '父故事切点后采纳备注' })
  await service.resolveProposal(parentId, pFutureReject.id, { decision: 'reject', note: '父故事切点后拒绝备注' })
  await service.resolveProposal(parentId, pUnknownFuture.id, { decision: 'accept', note: '父故事切点后缺归属采纳备注' })
  assert.equal(service.storyMeta(parentId).pendingProposalAcceptance ?? null, null)

  const parentEvents = [
    { seq: 0, type: 'session/start' },
    { seq: 1, type: 'user/message' },
    { seq: 2, type: 'turn/start', data: { turn: 4 } },
    { seq: 3, type: 'step/start', data: { turn: 4 } },
    { seq: 4, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '第一轮正文。' }] } } },
    { seq: 5, type: 'turn/end', data: { turn: 4, reason: { kind: 'completed' } } },
    { seq: 6, type: 'turn/start', data: { turn: 5 } },
    { seq: 7, type: 'step/start', data: { turn: 5 } },
    { seq: 8, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '第二轮正文。' }] } } },
  ]
  const childEvents = [...parentEvents, { seq: 9, type: 'session/end-seed', data: { inherited: true } }]
  const bindings = new Map([['parent-session', { sessionId: 'parent-session', storyId: parentId }]])
  const forkService = Object.create(service)
  forkService.getBinding = id => bindings.get(id) ?? null
  forkService.listBindings = () => [...bindings.values()]
  forkService.writeBinding = async (sessionId, storyId) => {
    const binding = { sessionId, storyId, createdAt: Date.now(), updatedAt: Date.now() }
    bindings.set(sessionId, binding)
    return binding
  }
  const parentHost = { session: { id: 'parent-session' }, events: parentEvents }
  const childHost = { session: { id: 'child-session', isSeeded: true, parentSession: 'parent-session', createdAt: 1 }, inheritedEventCount: 9, events: childEvents }
  const restored = await restoreOfficialFork(forkService, { parentSessionId: 'parent-session', childSessionId: 'child-session', atSeq: 8, parent: parentHost, child: childHost })
  assert.equal(restored.status, 'restored')
  const childId = restored.storyId
  const childDir = service.storyDir(childId)

  // 子故事初态：切点 Snapshot + 切点前缀账本；切点前已采纳/拒绝保留，切点后裁决/备注全部隔离。
  const childState0 = readFileSync(join(childDir, 'state.md'), 'utf8')
  assert.match(childState0, /- 切点前已采纳的事实/)
  assert.match(childState0, /- 崩溃前已写入的事实/, 'pre-cut crashed confirmation state must be inherited exactly once')
  assert.doesNotMatch(childState0, /切点后采纳的事实/)
  assert.doesNotMatch(childState0, /切点后拒绝的事实/)
  assert.doesNotMatch(childState0, /缺归属未来事实/)
  assert.equal(statusOf(childDir, pAccept.id).status, 'accepted')
  assert.equal(statusOf(childDir, pAccept.id).note, '切点前采纳备注')
  assert.equal(statusOf(childDir, pReject.id).status, 'rejected')
  assert.equal(statusOf(childDir, pReject.id).note, '切点前拒绝备注')
  const childProposals0 = listProposals(childDir).proposals
  const byId = id => childProposals0.find(item => item.id === id)
  assert.equal(byId(pPending.id).status, 'pending')
  assert.equal(byId(pPending.id).note, '')
  assert.equal(byId(pFutureAccept.id).status, 'pending')
  assert.equal(byId(pFutureAccept.id).note, '')
  assert.equal(byId(pFutureReject.id).status, 'pending')
  assert.equal(byId(pFutureReject.id).note, '')
  assert.equal(byId(pCrash.id).status, 'pending', 'crash recovery remains pending for the child to finish')
  assert.equal(byId(pCrash.id).note, '', 'post-cut parent recovery note must not leak into the child')
  assert.equal(byId(pUnknown.id).forkInheritance?.timing, 'unprovable')
  assert.equal(byId(pUnknown.id).status, 'pending')
  assert.equal(byId(pUnknownFuture.id).forkInheritance?.timing, 'unprovable')
  assert.equal(byId(pUnknownFuture.id).status, 'pending', 'future unprovable accept dropped')
  assert.equal(byId(pUnknownFuture.id).note, '')
  assert.equal(JSON.stringify(childProposals0).includes('父故事切点后'), false, 'no post-cut parent note may leak into the child')
  assert.equal(JSON.stringify(childProposals0).includes('父故事崩溃恢复备注'), false, 'post-cut recovery note must not leak into the child')
  assert.deepEqual(
    authorEvents(childDir).map(event => event.sourceProposal).sort(),
    [pAccept.id, pCrash.id].sort(),
    'child inherits only pre-cut committed author events',
  )

  // 不可验证采纳：写前校验先于任何写入；子故事目录字节级不变，pending/state/ledger/provenance 均不动。
  const beforeBlocked = dirSnapshot(childDir)
  await assert.rejects(() => service.resolveProposal(childId, pUnknown.id, { decision: 'accept', note: '不应写入' }), error => error.code === 'E_FORK_INHERITANCE_UNPROVABLE')
  await assert.rejects(() => service.resolveProposal(childId, pUnknownFuture.id, { decision: 'accept', note: '不应写入' }), error => error.code === 'E_FORK_INHERITANCE_UNPROVABLE')
  assert.deepEqual(dirSnapshot(childDir), beforeBlocked, 'blocked accept must not write state, ledger, metadata, provenance or decisions')
  assert.equal(authorEvents(childDir).some(event => event.sourceProposal === pUnknown.id || event.sourceProposal === pUnknownFuture.id), false)

  // 安全关闭未决候选：reject 只追加一条 decision 行，不改状态/账本/元数据。
  const beforeSafeClose = dirSnapshot(childDir)
  await service.resolveProposal(childId, pUnknown.id, { decision: 'reject', note: '子故事安全关闭' })
  const afterSafeClose = dirSnapshot(childDir)
  const changedFiles = Object.keys(afterSafeClose).filter(name => afterSafeClose[name] !== beforeSafeClose[name])
  assert.deepEqual(changedFiles, ['proposals.jsonl'], 'safe close may only append the decision row')
  assert.equal(afterSafeClose['state.md'], beforeSafeClose['state.md'])
  assert.equal(afterSafeClose['ledger.jsonl'], beforeSafeClose['ledger.jsonl'])
  assert.equal(afterSafeClose['story.json'], beforeSafeClose['story.json'])
  assert.equal(afterSafeClose['state-provenance.json'], beforeSafeClose['state-provenance.json'])
  assert.equal(statusOf(childDir, pUnknown.id).status, 'rejected')
  assert.equal(statusOf(childDir, pUnknown.id).note, '子故事安全关闭')

  // 子故事独立裁决切点后父故事提案：可以采纳/拒绝，且不读父故事当前状态。
  const beforeChildAccept = dirSnapshot(childDir)
  const childAccept = await service.resolveProposal(childId, pFutureAccept.id, { decision: 'accept', note: '子故事独立采纳' })
  assert.equal(childAccept.alreadyConfirmed, false)
  assert.equal(statusOf(childDir, pFutureAccept.id).status, 'accepted')
  assert.equal(statusOf(childDir, pFutureAccept.id).note, '子故事独立采纳')
  assert.equal(authorEvents(childDir).filter(event => event.sourceProposal === pFutureAccept.id).length, 1)
  assert.equal(readFileSync(join(childDir, 'state.md'), 'utf8').split('- 切点后采纳的事实').length - 1, 1)
  await service.resolveProposal(childId, pFutureReject.id, { decision: 'reject', note: '子故事独立拒绝' })
  assert.equal(statusOf(childDir, pFutureReject.id).status, 'rejected')
  assert.equal(statusOf(childDir, pFutureReject.id).note, '子故事独立拒绝')
  assert.equal(authorEvents(childDir).some(event => event.sourceProposal === pFutureReject.id), false)

  // 崩溃幂等恢复：子故事在「状态+账本已写、无 pending marker、无 decision」上补全采纳；不重复记事件/状态行。
  const crashAccept = await service.resolveProposal(childId, pCrash.id, { decision: 'accept', note: '子故事补全崩溃确认' })
  assert.equal(crashAccept.alreadyConfirmed, true)
  assert.equal(statusOf(childDir, pCrash.id).status, 'accepted')
  assert.equal(statusOf(childDir, pCrash.id).note, '子故事补全崩溃确认')
  assert.equal(authorEvents(childDir).filter(event => event.sourceProposal === pCrash.id).length, 1, 'recovery must not duplicate the commit event')
  assert.equal(readFileSync(join(childDir, 'state.md'), 'utf8').split('- 崩溃前已写入的事实').length - 1, 1, 'recovery must not duplicate the state row')
  assert.equal(service.storyMeta(childId).pendingProposalAcceptance ?? null, null, 'recovery clears any pending marker')
  assert.equal(statusOf(childDir, pUnknownFuture.id).status, 'pending', 'unprovable candidate stays pending')
  void beforeChildAccept

  // 子故事自己的切点：messageSeq 12。
  clock.now += 1000
  service.recordTurn(childId, { sessionId: 'child-session', turnSeq: 6, messageSeq: 12, assistantText: '子故事第一轮正文。', authorText: '作者行动', terminal: 'completed' })
  clock.now += 1000
  await service.snapshotStory(childId)
  clock.now += 5000
  await service.resolveProposal(childId, pPending.id, { decision: 'reject', note: '子故事切点后拒绝备注' })
  assert.equal(statusOf(childDir, pPending.id).status, 'rejected')

  const childHostEvents = [
    ...childEvents,
    { seq: 10, type: 'user/message' },
    { seq: 11, type: 'turn/start', data: { turn: 6 } },
    { seq: 12, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '子故事第一轮正文。' }] } } },
    { seq: 13, type: 'turn/end', data: { turn: 6, reason: { kind: 'completed' } } },
  ]
  // 切点 atSeq=12 的继承前缀到 assistant/message（索引 12）为止，seed 紧随其后。
  const grandEvents = [...childHostEvents.slice(0, 13), { seq: 13, type: 'session/end-seed', data: { inherited: true } }]
  const childParentHost = { session: { id: 'child-session' }, events: childHostEvents }
  const grandHost = { session: { id: 'grand-session', isSeeded: true, parentSession: 'child-session', createdAt: 1 }, inheritedEventCount: 13, events: grandEvents }
  const grandRestored = await restoreOfficialFork(forkService, { parentSessionId: 'child-session', childSessionId: 'grand-session', atSeq: 12, parent: childParentHost, child: grandHost })
  assert.equal(grandRestored.status, 'restored')
  const grandId = grandRestored.storyId
  const grandDir = service.storyDir(grandId)

  const grandProposals = listProposals(grandDir).proposals
  const grandById = id => grandProposals.find(item => item.id === id)
  assert.equal(grandById(pAccept.id).status, 'accepted', 'root pre-cut accept survives to generation 3')
  assert.equal(grandById(pAccept.id).note, '切点前采纳备注')
  assert.equal(grandById(pReject.id).status, 'rejected')
  assert.equal(grandById(pReject.id).note, '切点前拒绝备注')
  assert.equal(grandById(pFutureAccept.id).status, 'accepted', 'child own pre-cut accept reaches grandchild')
  assert.equal(grandById(pFutureAccept.id).note, '子故事独立采纳')
  assert.equal(grandById(pFutureReject.id).status, 'rejected', 'child own pre-cut reject reaches grandchild')
  assert.equal(grandById(pFutureReject.id).note, '子故事独立拒绝')
  assert.equal(grandById(pCrash.id).status, 'accepted', 'crash-recovered acceptance before child cutoff reaches grandchild')
  assert.equal(grandById(pCrash.id).note, '子故事补全崩溃确认')
  assert.equal(grandById(pPending.id).status, 'pending', 'child post-cut reject must not bind the grandchild')
  assert.equal(grandById(pPending.id).note, '')
  assert.equal(grandById(pUnknown.id).status, 'rejected', 'safe close before child cutoff is inherited')
  assert.equal(grandById(pUnknown.id).note, '子故事安全关闭')
  assert.equal(grandById(pUnknownFuture.id).status, 'pending')
  assert.equal(grandById(pUnknownFuture.id).forkInheritance?.timing, 'unprovable')
  assert.equal(JSON.stringify(grandProposals).includes('子故事切点后拒绝备注'), false, 'child post-cut note must not leak into grandchild')

  const grandState0 = readFileSync(join(grandDir, 'state.md'), 'utf8')
  assert.match(grandState0, /- 切点前已采纳的事实/)
  assert.match(grandState0, /- 崩溃前已写入的事实/)
  assert.match(grandState0, /- 切点后采纳的事实/, 'child own pre-cut acceptance is part of the grandchild cut')
  assert.doesNotMatch(grandState0, /待定事实/)
  assert.equal(readFileSync(join(childDir, 'state.md'), 'utf8').includes('待定事实'), false)

  // 孙故事独立采纳子故事切点后才被拒绝的候选；父/子故事文件不受影响。
  const childSnapBeforeGrand = dirSnapshot(childDir)
  const parentSnapBeforeGrand = dirSnapshot(parentDir)
  await service.resolveProposal(grandId, pPending.id, { decision: 'accept', note: '孙故事独立采纳' })
  assert.equal(statusOf(grandDir, pPending.id).status, 'accepted')
  assert.equal(statusOf(grandDir, pPending.id).note, '孙故事独立采纳')
  assert.equal(readFileSync(join(grandDir, 'state.md'), 'utf8').split('- 待定事实').length - 1, 1)
  assert.equal(statusOf(childDir, pPending.id).status, 'rejected', 'child decision stays intact')
  assert.equal(statusOf(parentDir, pPending.id).status, 'pending', 'root pending is never mutated by descendants')
  assert.deepEqual(dirSnapshot(childDir), childSnapBeforeGrand, 'grandchild decision must not touch child files')
  // 孙故事里缺归属候选仍不可采纳，且写前校验零副作用。
  const grandBlocked = dirSnapshot(grandDir)
  await assert.rejects(() => service.resolveProposal(grandId, pUnknownFuture.id, { decision: 'accept', note: '不应写入' }), error => error.code === 'E_FORK_INHERITANCE_UNPROVABLE')
  assert.deepEqual(dirSnapshot(grandDir), grandBlocked)
  await service.resolveProposal(grandId, pUnknownFuture.id, { decision: 'reject', note: '孙故事关闭缺归属' })
  assert.equal(statusOf(grandDir, pUnknownFuture.id).status, 'rejected')
  assert.equal(statusOf(grandDir, pUnknownFuture.id).note, '孙故事关闭缺归属')
  assert.deepEqual(dirSnapshot(parentDir), parentSnapBeforeGrand, 'descendant forks/decisions must not touch root files')
})

// ─────────────────────────────────────────────────────────────────────────────
// B05：官方 Fork 认领/重放/崩溃窗口（binding 已写、registry 未落盘）与发送闸门一致。
// ─────────────────────────────────────────────────────────────────────────────

async function forkRouteFixture(t) {
  const clock = freezeClock(t)
  const { service } = await makeService(t)
  const parentId = await makeStory(service)
  clock.now += 1000
  service.recordTurn(parentId, { sessionId: 'parent-session', turnSeq: 4, messageSeq: 4, assistantText: '第一轮正文。', authorText: '作者行动一', terminal: 'completed' })
  clock.now += 1000
  service.recordTurn(parentId, { sessionId: 'parent-session', turnSeq: 5, messageSeq: 8, assistantText: '第二轮正文。', authorText: '作者行动二', terminal: 'completed' })
  clock.now += 1000
  await service.snapshotStory(parentId)
  service.bindings.set('parent-session', { sessionId: 'parent-session', storyId: parentId, createdAt: 1, updatedAt: 1 })
  await service.persistBindings()
  const parentEvents = [
    { seq: 0, type: 'session/start' },
    { seq: 1, type: 'user/message' },
    { seq: 2, type: 'step/start' },
    { seq: 3, type: 'step/end' },
    { seq: 4, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '第一轮正文。' }] } } },
    { seq: 5, type: 'step/start' },
    { seq: 6, type: 'step/end' },
    { seq: 7, type: 'step/start' },
    { seq: 8, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '第二轮正文。' }] } } },
  ]
  const parentHost = { session: { id: 'parent-session', agentPreset: 'roleplay-lab', createdAt: 1 }, events: parentEvents }
  const makeChildHost = id => ({
    session: { id, agentPreset: 'roleplay-lab', isSeeded: true, parentSession: 'parent-session', createdAt: 1 },
    inheritedEventCount: 9,
    events: [...parentEvents, { seq: 9, type: 'session/end-seed', data: { inherited: true } }],
  })
  const hosts = new Map([['parent-session', parentHost]])
  // 路由与 binding 校验只读取 sessionQuery.readSession；其余真实 File/Registry 路径保持原样。
  service.ctx = { get: name => name === 'sessionQuery' ? { readSession: async id => hosts.get(id) ?? null } : undefined }
  let handler = null
  registerRoutes({ webServer: { register(route) { handler = route.handler; return () => {} } } }, service)
  const call = async (method, path, body) => {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
    req.method = method
    req.url = `/x-rp-lab${path}`
    req.socket = { remoteAddress: '127.0.0.1' }
    const res = {
      statusCode: 0, payload: '',
      writeHead(status) { this.statusCode = status },
      end(chunk) { this.payload = String(chunk ?? '') },
    }
    await handler(req, res)
    return { status: res.statusCode, body: res.payload ? JSON.parse(res.payload) : null }
  }
  const sendable = (id, host) => sessionSendRefusal(service.ctx, service, id, host)
  return { service, parentId, parentHost, parentEvents, makeChildHost, hosts, call, sendable }
}

test('B05 adopt-official route: replay validation, crash-window claim recovery and send-gate agreement', async t => {
  const { service, parentId, parentHost, parentEvents, makeChildHost, hosts, call, sendable } = await forkRouteFixture(t)
  const body = { parentSessionId: 'parent-session', childSessionId: 'child-session', parentStoryId: parentId, atSeq: 8 }
  const childHost = makeChildHost('child-session')
  hosts.set('child-session', childHost)

  // 首次认领：路由返回 restored 必须对应真实 claim，且发送闸门放行。
  const fresh = await call('POST', '/native-fork/adopt-official', body)
  assert.equal(fresh.status, 200)
  assert.equal(fresh.body.status, 'restored')
  assert.equal(service.getNativeForkBinding('child-session')?.status, 'claimed')
  assert.equal(service.getNativeForkBinding('child-session')?.childStoryId, 'story-fork-child-session')
  assert.equal(service.getNativeForkBinding('child-session')?.parentStoryId, parentId)
  assert.equal(await sendable('child-session', childHost), null, 'success response must agree with sessionSendRefusal')
  const childDir = service.storyDir('story-fork-child-session')
  const childSnap = dirSnapshot(childDir)
  const claimKeys = () => service.nativeForks.list().map(record => record.intentId).sort()
  assert.deepEqual(claimKeys(), ['nfo-child-session'])

  // 同请求幂等重放：返回既有成功，不重写子故事、不新增 claim。
  const replay = await call('POST', '/native-fork/adopt-official', body)
  assert.equal(replay.status, 200)
  assert.equal(replay.body.status, 'restored')
  assert.equal(replay.body.existing, true)
  assert.deepEqual(claimKeys(), ['nfo-child-session'])
  assert.deepEqual(dirSnapshot(childDir), childSnap)

  // 已认领重放的错误参数/来源变化：一律 400，不改 claim、binding、story，发送仍按原 claim 判定。
  const wrongParentStory = await call('POST', '/native-fork/adopt-official', { ...body, parentStoryId: 'story-other' })
  assert.equal(wrongParentStory.status, 400)
  const wrongCutoff = await call('POST', '/native-fork/adopt-official', { ...body, atSeq: 4 })
  assert.equal(wrongCutoff.status, 400)
  const wrongParentSession = await call('POST', '/native-fork/adopt-official', { ...body, parentSessionId: 'other-parent' })
  assert.equal(wrongParentSession.status, 400)
  hosts.set('parent-session', {
    ...parentHost,
    events: parentEvents.map((event, index) => index === 3
      ? { ...event, data: { message: { content: [{ type: 'text', text: '被改写的第二轮' }] } } }
      : event),
  })
  const changedPrefix = await call('POST', '/native-fork/adopt-official', body)
  assert.equal(changedPrefix.status, 400, 'claimed child replay must re-prove the host prefix')
  hosts.set('parent-session', parentHost)
  hosts.set('child-session', { ...childHost, session: { ...childHost.session, parentSession: 'other-parent' } })
  const changedParentSession = await call('POST', '/native-fork/adopt-official', body)
  assert.equal(changedParentSession.status, 400, 'claimed child replay must re-prove parentSession')
  hosts.set('child-session', childHost)
  assert.deepEqual(claimKeys(), ['nfo-child-session'])
  assert.equal(service.getNativeForkBinding('child-session')?.childStoryId, 'story-fork-child-session')
  assert.deepEqual(dirSnapshot(childDir), childSnap)
  assert.equal(await sendable('child-session', childHost), null)

  // 崩溃窗口：restore 已写 story/binding/marker，但 registry 未落盘（无 claim）。
  // 真实路径先写入 binding 不写 claim；此时发送闸门必须 fail-closed，路由重试成功后补齐 claim。
  const crashId = 'crash-route-session'
  const crashHost = makeChildHost(crashId)
  hosts.set(crashId, crashHost)
  const direct = await restoreOfficialFork(service, { parentSessionId: 'parent-session', childSessionId: crashId, parentStoryId: parentId, atSeq: 8, parent: parentHost, child: crashHost })
  assert.equal(direct.status, 'restored')
  assert.equal(service.getBinding(crashId)?.storyId, `story-fork-${crashId}`)
  assert.equal(service.getNativeForkBinding(crashId), null, 'registry claim is missing after the simulated crash')
  assert.equal((await sendable(crashId, crashHost))?.code, 'E_SEKAI_FORK_UNCLAIMED')
  const crashDir = service.storyDir(`story-fork-${crashId}`)
  const crashSnap = dirSnapshot(crashDir)

  // 崩溃窗口下的错误重试也不得静默成功或写入 claim。
  const badRetry = await call('POST', '/native-fork/adopt-official', { parentSessionId: 'parent-session', childSessionId: crashId, parentStoryId: parentId, atSeq: 4 })
  assert.equal(badRetry.status, 400)
  assert.equal(service.getNativeForkBinding(crashId), null)
  assert.equal((await sendable(crashId, crashHost))?.code, 'E_SEKAI_FORK_UNCLAIMED')
  assert.deepEqual(dirSnapshot(crashDir), crashSnap)

  // 同一恢复记录 + 当前宿主快照仍可证明时，路由补写 claim 后才返回 restored；不重写子故事。
  const retry = await call('POST', '/native-fork/adopt-official', { parentSessionId: 'parent-session', childSessionId: crashId, parentStoryId: parentId, atSeq: 8 })
  assert.equal(retry.status, 200)
  assert.equal(retry.body.status, 'restored')
  assert.equal(retry.body.existing, true)
  assert.equal(service.getNativeForkBinding(crashId)?.status, 'claimed')
  assert.equal(service.getNativeForkBinding(crashId)?.childStoryId, `story-fork-${crashId}`)
  assert.equal(await sendable(crashId, crashHost), null, 'recovered claim must unblock the send gate')
  assert.deepEqual(dirSnapshot(crashDir), crashSnap, 'recovering a claim must not rewrite the restored story files')
  assert.deepEqual(claimKeys(), ['nfo-child-session', `nfo-${crashId}`])

  // 模拟重启：新 registry 实例从磁盘重新加载后仍能读到恢复出的 claim。
  const restarted = new NativeForkRegistry({ dataDir: service.dataDir, getBinding: id => service.getBinding(id) })
  restarted.reload()
  assert.equal(restarted.get(crashId)?.childStoryId, `story-fork-${crashId}`)
})

test('B05 crash window: binding-only child is discoverable and recovery via automatic claim attempt is idempotent', async t => {
  const { service, parentId, parentHost, makeChildHost, hosts, sendable } = await forkRouteFixture(t)
  const childId = 'crash-auto-session'
  const childHost = makeChildHost(childId)
  hosts.set(childId, childHost)
  const restored = await restoreOfficialFork(service, { parentSessionId: 'parent-session', childSessionId: childId, parentStoryId: parentId, atSeq: 8, parent: parentHost, child: childHost })
  assert.equal(restored.status, 'restored')
  assert.equal(service.getBinding(childId)?.storyId, `story-fork-${childId}`)
  assert.equal(service.getNativeForkBinding(childId), null)
  assert.equal((await sendable(childId, childHost))?.code, 'E_SEKAI_FORK_UNCLAIMED')
  const childDir = service.storyDir(`story-fork-${childId}`)
  const snap = dirSnapshot(childDir)

  // binding 存在但 claim 缺失的崩溃窗口仍可被发现为唯一父候选，供手动提示/恢复使用。
  const discovered = await discoverOfficialFork(service, childId)
  assert.equal(discovered.reason, null)
  assert.equal(discovered.candidates.length, 1)
  assert.equal(discovered.candidates[0].parentSessionId, 'parent-session')
  assert.equal(discovered.candidates[0].parentStoryId, parentId)
  assert.equal(discovered.candidates[0].childSessionId, childId)

  // 下一次认领尝试（会话重新打开时的自动接管）只补 claim，不重写已恢复的故事。
  const auto = await adoptOfficialAutomatically(service, childId)
  assert.equal(auto.status, 'restored')
  assert.equal(auto.existing, true)
  assert.equal(auto.claim?.status, 'claimed')
  assert.equal(service.getNativeForkBinding(childId)?.childStoryId, `story-fork-${childId}`)
  assert.equal(await sendable(childId, childHost), null)
  assert.deepEqual(dirSnapshot(childDir), snap)
  // 再次触发自动/人工路径：已有 claim 时不会重复落盘或重新恢复。
  assert.equal((await adoptOfficialAutomatically(service, childId)).status, 'not-candidate')
  assert.equal(service.nativeForks.list().filter(record => record.childSessionId === childId).length, 1)

  const restarted = new NativeForkRegistry({ dataDir: service.dataDir, getBinding: id => service.getBinding(id) })
  restarted.reload()
  assert.equal(restarted.get(childId)?.childStoryId, `story-fork-${childId}`)
})

test('B05 current-identity fallback: stale cut snapshots auto-adopt only when parent content equals atState digest', async t => {
  const { service, parentId, parentHost, makeChildHost, hosts, sendable } = await forkRouteFixture(t)
  const parentDir = service.storyDir(parentId)
  const atState = readLedger(parentDir).events.filter(event => event.kind === 'turn').at(-1).evidence.atState
  const parentMeta = JSON.parse(readFileSync(join(parentDir, 'story.json'), 'utf8'))
  assert.equal(forkInheritDigest(parentDir, parentMeta), atState.inheritDigest, 'fixture: current parent content identity equals cut atState')

  // 模拟 release4：历史快照全部停留在切点之前的 sceneVersion；切点 atState 无同版本快照，
  // 但当前父故事可继承内容摘要仍与 atState.inheritDigest 一致。
  const snapshotsRoot = join(parentDir, 'snapshots')
  const snapNames = readdirSync(snapshotsRoot).sort()
  assert.ok(snapNames.length > 0)
  const staleSnapshots = {}
  for (const name of snapNames) {
    const storyPath = join(snapshotsRoot, name, 'story.json')
    const snapStory = JSON.parse(readFileSync(storyPath, 'utf8'))
    snapStory.sceneVersion = 0
    writeFileSync(storyPath, JSON.stringify(snapStory, null, 2) + '\n')
    staleSnapshots[name] = readFileSync(storyPath, 'utf8')
  }
  const parentSnapBefore = dirSnapshot(parentDir)

  const childId = 'identity-auto-child'
  const childHost = makeChildHost(childId)
  hosts.set(childId, childHost)
  const inspected = inspectOfficialFork(service, { parentSessionId: 'parent-session', childSessionId: childId, parentStoryId: parentId, atSeq: 8, parent: parentHost, child: childHost })
  assert.equal(inspected.status, 'ready')
  assert.equal(inspected.snapshot, parentDir)
  assert.equal(inspected.snapshotProvenance, 'current-identity')
  assert.equal(inspected.snapshotSelection.mode, 'current-identity')
  const auto = await adoptOfficialAutomatically(service, childId)
  assert.equal(auto.status, 'restored')
  assert.equal(service.getBinding(childId)?.storyId, `story-fork-${childId}`)
  assert.equal(service.getNativeForkBinding(childId)?.status, 'claimed')
  assert.equal(await sendable(childId, childHost), null)
  const childDir = service.storyDir(`story-fork-${childId}`)
  const childMeta = JSON.parse(readFileSync(join(childDir, 'story.json'), 'utf8'))
  assert.equal(childMeta.stateVersion, atState.stateVersion)
  assert.equal(childMeta.sceneVersion, atState.sceneVersion)
  assert.equal(readFileSync(join(childDir, 'state.md'), 'utf8'), readFileSync(join(parentDir, 'state.md'), 'utf8'))
  const marker = JSON.parse(readFileSync(join(childDir, 'fork-restore.json'), 'utf8'))
  assert.equal(marker.snapshotProvenance, 'current-identity')
  assert.equal(marker.snapshot, null)
  assert.equal(marker.stateSemantics, 'pre-generation-atState-verified-current-identity')
  assert.equal(marker.evidence.atState.inheritDigest, atState.inheritDigest)
  assert.deepEqual(dirSnapshot(parentDir), parentSnapBefore, 'current-identity adoption must not touch parent flat files')
  for (const name of snapNames) {
    assert.equal(readFileSync(join(snapshotsRoot, name, 'story.json'), 'utf8'), staleSnapshots[name], 'must not rewrite stale historical snapshots')
  }

})

test('B05 current-identity fallback: parent content changed after cut stays confirmation-required', async t => {
  const { service, parentId, makeChildHost, hosts, sendable } = await forkRouteFixture(t)
  const parentDir = service.storyDir(parentId)
  const atState = readLedger(parentDir).events.filter(event => event.kind === 'turn').at(-1).evidence.atState
  const snapshotsRoot = join(parentDir, 'snapshots')
  for (const name of readdirSync(snapshotsRoot).sort()) {
    const storyPath = join(snapshotsRoot, name, 'story.json')
    const snapStory = JSON.parse(readFileSync(storyPath, 'utf8'))
    snapStory.sceneVersion = 0
    writeFileSync(storyPath, JSON.stringify(snapStory, null, 2) + '\n')
  }
  // 父内容在切点后改变（即使 stateVersion/sceneVersion 不变），摘要不再等于 atState。
  // 必须退回 confirmation-required，不能把父故事最新状态当作切点自动认领。
  writeFileSync(join(parentDir, 'state.md'), readFileSync(join(parentDir, 'state.md'), 'utf8') + '\n- 父故事切点后新写入\n')
  const parentMeta = JSON.parse(readFileSync(join(parentDir, 'story.json'), 'utf8'))
  assert.notEqual(forkInheritDigest(parentDir, parentMeta), atState.inheritDigest)

  const lateId = 'identity-auto-late-child'
  const lateHost = makeChildHost(lateId)
  hosts.set(lateId, lateHost)
  const refused = await adoptOfficialAutomatically(service, lateId)
  assert.equal(refused.status, 'confirmation-required')
  assert.deepEqual(refused.missing, ['state-scene-snapshot'])
  assert.equal(service.getBinding(lateId), null)
  assert.equal(service.getNativeForkBinding(lateId), null)
  assert.equal(existsSync(service.storyDir(`story-fork-${lateId}`)), false)
  assert.equal((await sendable(lateId, lateHost))?.code, 'E_SEKAI_FORK_UNCLAIMED')
})

test('B05 current-identity fallback: missing atState digest still requires confirmation when cut snapshots are stale', async t => {
  const { service, parentId, makeChildHost, hosts, sendable } = await forkRouteFixture(t)
  const parentDir = service.storyDir(parentId)
  const snapshotsRoot = join(parentDir, 'snapshots')
  for (const name of readdirSync(snapshotsRoot).sort()) {
    const storyPath = join(snapshotsRoot, name, 'story.json')
    const snapStory = JSON.parse(readFileSync(storyPath, 'utf8'))
    snapStory.sceneVersion = 0
    writeFileSync(storyPath, JSON.stringify(snapStory, null, 2) + '\n')
  }
  // 不支持摘要的旧轮次 / 缺字段 atState：即使历史快照版本陈旧，也不能走 current-identity。
  const ledgerPath = join(parentDir, 'ledger.jsonl')
  const rows = readFileSync(ledgerPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
  const lastTurn = rows.filter(row => row.kind === 'turn').at(-1)
  delete lastTurn.evidence.atState.inheritDigest
  writeFileSync(ledgerPath, rows.map(row => JSON.stringify(row)).join('\n') + '\n')

  const childId = 'identity-auto-legacy-child'
  const childHost = makeChildHost(childId)
  hosts.set(childId, childHost)
  const refused = await adoptOfficialAutomatically(service, childId)
  assert.equal(refused.status, 'confirmation-required')
  assert.deepEqual(refused.missing, ['state-scene-snapshot'])
  assert.equal(service.getBinding(childId), null)
  assert.equal(service.getNativeForkBinding(childId), null)
  assert.equal(existsSync(service.storyDir(`story-fork-${childId}`)), false)
  assert.equal((await sendable(childId, childHost))?.code, 'E_SEKAI_FORK_UNCLAIMED')
})

test('B05 current-identity fallback: matching historical snapshot path is unchanged', async t => {
  const { service, parentId, makeChildHost, hosts, sendable } = await forkRouteFixture(t)
  const parentDir = service.storyDir(parentId)
  const childId = 'historical-auto-child'
  const childHost = makeChildHost(childId)
  hosts.set(childId, childHost)
  const auto = await adoptOfficialAutomatically(service, childId)
  assert.equal(auto.status, 'restored')
  assert.equal(await sendable(childId, childHost), null)
  const marker = JSON.parse(readFileSync(join(service.storyDir(`story-fork-${childId}`), 'fork-restore.json'), 'utf8'))
  assert.match(marker.snapshot, /^rev-\d+-/)
  assert.equal(Object.hasOwn(marker, 'snapshotProvenance'), false)
  assert.equal(marker.stateSemantics, 'pre-generation-atState')
  assert.ok(readdirSync(join(parentDir, 'snapshots')).includes(marker.snapshot))
})

test('B05 M3-A claim: bind→persist crash residual reconciles only for the same prepared intent and restores send gate', async t => {
  const { service, parentId, makeChildHost, hosts, sendable } = await forkRouteFixture(t)
  const childId = 'm3a-crash-child'
  const prepared = await service.prepareNativeFork({ parentSessionId: 'parent-session', atSeq: 8 })
  const childHost = makeChildHost(childId)
  childHost.session.createdAt = prepared.preparedAt
  hosts.set(childId, childHost)
  const childStoryId = `story-fk-${createHash('sha256').update(childId).digest('hex').slice(0, 12)}`
  const parentSnap = dirSnapshot(service.storyDir(parentId))
  const registry = service.nativeForks
  const originalPersist = registry.persist.bind(registry)
  const originalUnbind = service.unbind.bind(service)
  registry.persist = async () => { throw new Error('SIMULATED_CRASH_DURING_PERSIST') }
  service.unbind = async () => { throw new Error('SIMULATED_CRASH_DURING_UNBIND') }
  try {
    await assert.rejects(
      () => service.claimNativeFork({ intentId: prepared.intentId, childSessionId: childId, atSeq: 8, inheritedEventCount: 9 }),
      error => error?.message === 'SIMULATED_CRASH_DURING_UNBIND',
    )
  } finally {
    registry.persist = originalPersist
    service.unbind = originalUnbind
  }

  // Hard-crash window: binding and deterministic child story exist, registry on disk is still prepared.
  assert.equal(service.getBinding(childId)?.storyId, childStoryId, 'binding was written before the simulated crash')
  assert.equal(service.getNativeForkBinding(childId), null, 'claim record was never persisted')
  assert.equal((await sendable(childId, childHost))?.code, 'E_SEKAI_FORK_UNCLAIMED')
  const childSnap = dirSnapshot(service.storyDir(childStoryId))
  assert.equal(registry.reload().restored, 1)
  assert.equal(registry.list()[0].status, 'prepared')
  assert.equal(service.getNativeForkBinding(childId), null)

  // Wrong cutoff/boundary retries fail closed without side effects; binding/story/parent stay untouched.
  await assert.rejects(
    () => service.claimNativeFork({ intentId: prepared.intentId, childSessionId: childId, atSeq: 4, inheritedEventCount: 9 }),
    error => error?.code === 'E_CUTOFF_MISMATCH',
  )
  await assert.rejects(
    () => service.claimNativeFork({ intentId: prepared.intentId, childSessionId: childId, atSeq: 8, inheritedEventCount: 10 }),
    error => error?.code === 'E_CHILD_ALREADY_BOUND',
  )
  assert.equal(service.getNativeForkBinding(childId), null)
  assert.equal(service.getBinding(childId)?.storyId, childStoryId)
  assert.equal((await sendable(childId, childHost))?.code, 'E_SEKAI_FORK_UNCLAIMED')
  assert.deepEqual(dirSnapshot(service.storyDir(childStoryId)), childSnap)
  assert.deepEqual(dirSnapshot(service.storyDir(parentId)), parentSnap)

  // Another prepared intent cannot reuse this bound child while the original intent is still prepared.
  const other = await service.prepareNativeFork({ parentSessionId: 'parent-session', atSeq: 8 })
  await assert.rejects(
    () => service.claimNativeFork({ intentId: other.intentId, childSessionId: childId, atSeq: 8, inheritedEventCount: 9 }),
    error => error?.code === 'E_CHILD_ALREADY_BOUND',
  )
  assert.equal(service.getNativeForkBinding(childId), null)
  assert.equal(service.getBinding(childId)?.storyId, childStoryId)
  assert.equal((await sendable(childId, childHost))?.code, 'E_SEKAI_FORK_UNCLAIMED')
  assert.deepEqual(dirSnapshot(service.storyDir(childStoryId)), childSnap)
  assert.deepEqual(dirSnapshot(service.storyDir(parentId)), parentSnap)

  // Retry of the same prepared intent with provable host prefix reconciles the claim only.
  const recovered = await service.claimNativeFork({ intentId: prepared.intentId, childSessionId: childId, atSeq: 8, inheritedEventCount: 9 })
  assert.equal(recovered.status, 'claimed')
  assert.equal(recovered.intentId, prepared.intentId)
  assert.equal(recovered.childStoryId, childStoryId)
  assert.equal(service.getNativeForkBinding(childId)?.intentId, prepared.intentId)
  assert.equal(await sendable(childId, childHost), null, 'reconciled claim must unblock the send gate')
  assert.deepEqual(dirSnapshot(service.storyDir(childStoryId)), childSnap, 'reconciliation must not rewrite the child story')
  assert.deepEqual(dirSnapshot(service.storyDir(parentId)), parentSnap, 'reconciliation must not touch the parent story')
  const reloaded = new NativeForkRegistry({ dataDir: service.dataDir, getBinding: id => service.getBinding(id) })
  reloaded.reload()
  assert.equal(reloaded.get(childId)?.status, 'claimed')
  assert.equal(reloaded.get(childId)?.childStoryId, childStoryId)

  // Normal anti-overwrite protection stays: a different prepared intent for the same bound child is refused.
  await assert.rejects(
    () => service.claimNativeFork({ intentId: other.intentId, childSessionId: childId, atSeq: 8, inheritedEventCount: 9 }),
    error => error?.code === 'E_ALREADY_CLAIMED' || error?.code === 'E_CHILD_ALREADY_BOUND',
  )
  assert.equal(service.getNativeForkBinding(childId)?.intentId, prepared.intentId)
  assert.equal(service.getBinding(childId)?.storyId, childStoryId)
  assert.equal(await sendable(childId, childHost), null)
  assert.deepEqual(dirSnapshot(service.storyDir(childStoryId)), childSnap)
  assert.deepEqual(dirSnapshot(service.storyDir(parentId)), parentSnap)
})
