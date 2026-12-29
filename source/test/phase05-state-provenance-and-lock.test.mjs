import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'

import { RoleplayLabService } from '../index.js'
import { applyStateChanges, readLedger, stateDiffHunks, invertStateDiffHunks } from '../store.js'
import { listTarballEntries, tarballEntrySha256 } from '../../scripts/tarball-entry-sha256.mjs'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const CARDS = [{ id: 'linlan', name: '林岚' }]

async function makeService(t) {
  const ctx = new Context()
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-p5-prov-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const service = new RoleplayLabService(ctx, { dataDir, ruleIntegrity: 'production-r3' }, () => ({ active: [] }))
  await service.start()
  service.deployDefaultRules()
  return service
}

async function makeStory(service, initialState = '# 状态\n- 底行：保留\n') {
  const { story } = await service.createStory({
    title: '来源与撤回 P5', mode: 'formal', cardIds: CARDS.map(c => c.id),
    viewpointCardId: 'linlan', playerCardId: 'linlan', stage2: { enabled: true },
    opening: { continuation: '', rawPrompt: '开始', sections: {}, files: [], settings: {}, attachments: [] },
  })
  if (initialState) await service.updateState(story.id, initialState)
  return story.id
}

function provenanceEntries(service, storyId, eventId = null) {
  const p = service.stateProvenancePath(storyId)
  if (!existsSync(p)) return []
  const all = JSON.parse(readFileSync(p, 'utf8')).entries
  return eventId ? all.filter(item => item.eventId === eventId) : all
}

test('P5-PURE: stateDiffHunks / invertStateDiffHunks round-trip exact for append, multi-replace, delete and preserves outside author edits', () => {
  const before = '# 状态\n- A\n- B\n- B\n- C\n尾部保留\n'
  const changes = [
    { target: 'state', op: 'append', text: '- 新追加' },
    { target: 'state', op: 'replace', find: '- B', with: '- BB' },
    { target: 'state', op: 'replace', find: '尾部保留', with: '' },
  ]
  const after = applyStateChanges(before, changes)
  const hunks = stateDiffHunks(before, after)
  assert.ok(hunks.length >= 2, 'non-adjacent changes become separate hunks')
  const undone = invertStateDiffHunks(after, hunks)
  assert.equal(undone.ok, true)
  assert.equal(undone.text, before)

  // Author edits a non-anchor line outside hunks -> only hunks reverted, author's edit kept
  const authorEdited = after.replace('# 状态\n', '# 状态（作者补充）\n')
  const undone2 = invertStateDiffHunks(authorEdited, hunks)
  assert.equal(undone2.ok, true)
  assert.equal(undone2.text, before.replace('# 状态\n', '# 状态（作者补充）\n'))
  // Editing the context anchor line itself conservatively refuses (never guesses location)
  const anchorEdited = invertStateDiffHunks(after.replace('- A\n', '- A 作者改\n'), hunks)
  assert.equal(anchorEdited.ok, false)

  // Author edits inside hunk -> conflict, input never mutated
  const broken = after.replace('- BB', '- 作者改成别的')
  const undone3 = invertStateDiffHunks(broken, hunks)
  assert.equal(undone3.ok, false)
})

test('P5-PURE: pure insertion already reverted is idempotent, but ambiguous or edited anchors still conflict', () => {
  const before = '- A\n- C\n'
  const after = '- A\n- B\n- C\n'
  const hunks = stateDiffHunks(before, after)
  assert.ok(hunks.some(hunk => hunk.beforeText === '' && hunk.afterText === '- B\n'))
  const undone = invertStateDiffHunks(after, hunks)
  assert.equal(undone.text, before)
  // Crash after state cleanup but before provenance mark: retry must succeed, not deadlock.
  assert.deepEqual(invertStateDiffHunks(before, hunks), { ok: true, text: before })
  // If the exact anchor is no longer unique, cleaning cannot be attributed safely.
  assert.equal(invertStateDiffHunks(`${before}- A\n- C\n`, hunks).ok, false)
  // If the inserted content was rewritten by the author, do not guess.
  assert.equal(invertStateDiffHunks('- A\n- B改\n- C\n', hunks).ok, false)
  // Empty original state is the one anchorless pure-insertion case: only an actually empty retry is safe.
  const firstInsert = stateDiffHunks('', '- B\n')
  assert.equal(invertStateDiffHunks('', firstInsert).text, '')
  assert.equal(invertStateDiffHunks('- 作者另写\n', firstInsert).ok, false)
  // At EOF/BOF the surviving anchor also survives if the author rewrites the inserted line;
  // already-reverted detection must additionally require the exact boundary to be restored.
  const eofHunks = stateDiffHunks('- A\n', '- A\n- B\n')
  assert.equal(invertStateDiffHunks('- A\n', eofHunks).ok, true)
  assert.equal(invertStateDiffHunks('- A\n- 作者改写\n', eofHunks).ok, false)
  const bofHunks = stateDiffHunks('- A\n', '- B\n- A\n')
  assert.equal(invertStateDiffHunks('- A\n', bofHunks).ok, true)
  assert.equal(invertStateDiffHunks('- 作者改写\n- A\n', bofHunks).ok, false)
})

test('P5-01: idempotent append already present in state.md records zero provenance and retract never deletes author text', async t => {
  const service = await makeService(t)
  const initial = '# 状态\n- 约定：周六排练\n'
  const storyId = await makeStory(service, initial)
  const p = service.createProposal(storyId, { summary: '重复追加', changes: [{ target: 'state', op: 'append', text: '- 约定：周六排练' }] })
  const res = await service.resolveProposal(storyId, p.id, { decision: 'accept' })
  assert.equal(service.getStory(storyId).state.raw, initial)
  const fact = service.ledgerView(storyId, { limit: 20 }).events.find(e => e.sourceProposal === p.id)
  assert.ok(fact, 'confirmed author event exists')
  assert.equal(provenanceEntries(service, storyId, fact.id).length, 0)
  const r = await service.retractFact(storyId, fact.id)
  assert.equal(r.stateCleanup.status, 'untracked')
  assert.equal(service.getStory(storyId).state.raw, initial, 'author pre-existing identical line is NOT deleted')
})

test('P5-01: skipped replace (find absent, with already present) records no provenance and retract never rewrites existing text', async t => {
  const service = await makeService(t)
  const initial = '# 状态\n- 状态：B\n- 其它\n'
  const storyId = await makeStory(service, initial)
  const p = service.createProposal(storyId, { summary: '幂等替换', changes: [{ target: 'state', op: 'replace', find: '- 状态：A', with: '- 状态：B' }] })
  assert.equal(applyStateChanges(initial, [{ target: 'state', op: 'replace', find: '- 状态：A', with: '- 状态：B' }]), initial)
  await service.resolveProposal(storyId, p.id, { decision: 'accept' })
  const fact = service.ledgerView(storyId, { limit: 20 }).events.find(e => e.sourceProposal === p.id)
  assert.ok(fact)
  const r = await service.retractFact(storyId, fact.id)
  assert.equal(r.stateCleanup.status, 'untracked')
  assert.equal(service.getStory(storyId).state.raw, initial, 'existing - 状态：B is NOT replaced back to A')
})

test('P5-01: multi-occurrence replace inverse restores exact count, preserves later separate identical line, conflicts when edited inside', async t => {
  const service = await makeService(t)
  const initial = '# 状态\n- 灯：暗\n- 灯：暗\n- 尾\n'
  const storyId = await makeStory(service, initial)
  const p = service.createProposal(storyId, { summary: '多处替换', changes: [{ target: 'state', op: 'replace', find: '- 灯：暗', with: '- 灯：亮' }] })
  await service.resolveProposal(storyId, p.id, { decision: 'accept' })
  assert.equal(service.getStory(storyId).state.raw, '# 状态\n- 灯：亮\n- 灯：亮\n- 尾\n')
  const fact = service.ledgerView(storyId, { limit: 20 }).events.find(e => e.sourceProposal === p.id)

  // Author later appends a separate identical-looking line elsewhere
  const edited = '# 状态\n- 灯：亮\n- 灯：亮\n- 尾\n- 灯：亮\n'
  await service.updateState(storyId, edited)
  const r1 = await service.retractFact(storyId, fact.id)
  assert.equal(r1.stateCleanup.status, 'cleaned')
  assert.equal(service.getStory(storyId).state.raw, initial + '- 灯：亮\n', 'only proposal block reverted; separate later line preserved')

  // Second case: author edits inside the replaced block -> conflict, state untouched
  const storyId2 = await makeStory(service, initial)
  const p2 = service.createProposal(storyId2, { summary: '多处替换2', changes: [{ target: 'state', op: 'replace', find: '- 灯：暗', with: '- 灯：亮' }] })
  await service.resolveProposal(storyId2, p2.id, { decision: 'accept' })
  const fact2 = service.ledgerView(storyId2, { limit: 20 }).events.find(e => e.sourceProposal === p2.id)
  const conflictText = '# 状态\n- 灯：亮\n- 灯：亮（作者改）\n- 尾\n'
  await service.updateState(storyId2, conflictText)
  const r2 = await service.retractFact(storyId2, fact2.id)
  assert.equal(r2.stateCleanup.status, 'conflict')
  assert.equal(service.getStory(storyId2).state.raw, conflictText)
})

test('P5-01: author appends duplicate of proposal text or rewrites then restores identical bytes; duplicate retract is ledger-idempotent', async t => {
  const service = await makeService(t)
  const storyId = await makeStory(service)
  const p = service.createProposal(storyId, { summary: '追加行', changes: [{ target: 'state', op: 'append', text: '- 临时行X' }] })
  await service.resolveProposal(storyId, p.id, { decision: 'accept' })
  const fact = service.ledgerView(storyId, { limit: 30 }).events.find(e => e.sourceProposal === p.id)
  // Author appends another identical line elsewhere: proposal's own anchored line is still uniquely located
  const base = service.getStory(storyId).state.raw
  const extraLine = `${base}- 临时行X\n`
  await service.updateState(storyId, extraLine)
  const r0 = await service.retractFact(storyId, fact.id)
  assert.equal(r0.stateCleanup.status, 'cleaned')
  assert.equal(service.getStory(storyId).state.raw, '# 状态\n- 底行：保留\n- 临时行X\n', 'author later line kept, proposal line removed')

  // Ambiguous duplicate of the anchored context block -> conflict, no forced deletion
  const storyIdB = await makeStory(service)
  const pB = service.createProposal(storyIdB, { summary: '追加歧义', changes: [{ target: 'state', op: 'append', text: '- 临时行X' }] })
  await service.resolveProposal(storyIdB, pB.id, { decision: 'accept' })
  const factB = service.ledgerView(storyIdB, { limit: 30 }).events.find(e => e.sourceProposal === pB.id)
  const baseB = service.getStory(storyIdB).state.raw
  const dup = `${baseB}- 底行：保留\n- 临时行X\n`
  await service.updateState(storyIdB, dup)
  const r1 = await service.retractFact(storyIdB, factB.id)
  assert.equal(r1.stateCleanup.status, 'conflict')
  assert.equal(service.getStory(storyIdB).state.raw, dup)
  const retractRows1 = readLedger(service.storyDir(storyIdB)).events.filter(e => e.kind === 'retract')
  assert.equal(retractRows1.length, 1)
  // Repeat retract reuses same retract event id and does not append duplicate ledger rows
  const r2 = await service.retractFact(storyIdB, factB.id)
  assert.equal(r2.entry.id, retractRows1[0].id)
  assert.equal(readLedger(service.storyDir(storyIdB)).events.filter(e => e.kind === 'retract').length, 1)

  // Author removes manual duplicate leaving exact proposal output -> clean revert now succeeds
  await service.updateState(storyIdB, baseB)
  const r3 = await service.retractFact(storyIdB, factB.id)
  assert.equal(r3.stateCleanup.status, 'cleaned')
  assert.equal(service.getStory(storyIdB).state.raw, '# 状态\n- 底行：保留\n')
  const r4 = await service.retractFact(storyIdB, factB.id)
  assert.equal(r4.stateCleanup.status, 'already-reverted')
  assert.equal(readLedger(service.storyDir(storyIdB)).events.filter(e => e.kind === 'retract').length, 1)
})

test('P5-01: legacy provenance entry without hunks is never applied to state.md', async t => {
  const service = await makeService(t)
  const initial = '# 状态\n- 原有内容\n'
  const storyId = await makeStory(service, initial)
  const p = service.createProposal(storyId, { summary: '知识确认', changes: [{ target: 'knowledge', op: 'add', proposition: '巷口有雨' }] })
  await service.resolveProposal(storyId, p.id, { decision: 'accept' })
  const fact = service.ledgerView(storyId, { limit: 30 }).events.find(e => e.sourceProposal === p.id)
  // Forge legacy ops-only provenance pointing at author pre-existing text
  writeFileSync(service.stateProvenancePath(storyId), JSON.stringify({
    schema: 'sekai-state-provenance/1', storyId,
    entries: [{ eventId: fact.id, proposalId: p.id, ops: [{ op: 'append', text: '- 原有内容' }] }],
  }), 'utf8')
  const r = await service.retractFact(storyId, fact.id)
  assert.equal(r.stateCleanup.status, 'conflict')
  assert.equal(service.getStory(storyId).state.raw, initial)
})

test('P5-02: real crash after writeState (before ledger) retries idempotently and provenance cleans exact appended text on retract', async t => {
  const service = await makeService(t)
  const initial = '# 状态\n- 底行：保留\n'
  const storyId = await makeStory(service, initial)
  const p = service.createProposal(storyId, { summary: '外部结果', changes: [{ target: 'state', op: 'append', text: '- 外部结果：岗位已定他人' }] })

  const originalWriteState = service.writeState.bind(service)
  let injected = false
  service.writeState = async (sid, text) => {
    const res = await originalWriteState(sid, text)
    if (!injected) { injected = true; throw new Error('SIMULATED_POWER_LOSS_AFTER_STATE_WRITE') }
    return res
  }
  await assert.rejects(service.resolveProposal(storyId, p.id, { decision: 'accept' }), /状态写入未完成/)
  service.writeState = originalWriteState
  assert.ok(service.getStory(storyId).state.raw.includes('外部结果：岗位已定他人'))
  assert.equal(service.ledgerView(storyId, { limit: 30 }).events.some(e => e.sourceProposal === p.id), false, 'ledger has not been written yet')
  assert.equal(service.getStory(storyId).state.raw && Boolean(service.storyMeta(storyId).pendingProposalAcceptance?.stateHunks?.length), true, 'pending stateHunks persisted before crash')

  const retried = await service.resolveProposal(storyId, p.id, { decision: 'accept' })
  assert.equal(retried.decision, 'accept')
  const fact = service.ledgerView(storyId, { limit: 30 }).events.find(e => e.sourceProposal === p.id)
  assert.equal(provenanceEntries(service, storyId, fact.id).length, 1, 'provenance recorded on retry')
  const undone = await service.retractFact(storyId, fact.id)
  assert.equal(undone.stateCleanup.status, 'cleaned')
  assert.equal(service.getStory(storyId).state.raw, initial, 'no duplicated or leftover newline residue')
})

test('P5-02: retry after writeState crash does not re-apply a replace whose with contains find', async t => {
  const service = await makeService(t)
  const initial = '# 状态\n- HP: 10\n- MP: 5\n'
  const storyId = await makeStory(service, initial)
  const p = service.createProposal(storyId, { summary: '上限更新', changes: [
    { target: 'state', op: 'replace', find: '- HP: 10', with: '- HP: 10/20' },
  ] })
  const originalWriteState = service.writeState.bind(service)
  let injected = false
  service.writeState = async (sid, text) => {
    const res = await originalWriteState(sid, text)
    if (!injected) { injected = true; throw new Error('SIMULATED_POWER_LOSS_AFTER_REPLACE_WRITE') }
    return res
  }
  await assert.rejects(service.resolveProposal(storyId, p.id, { decision: 'accept' }), /状态写入未完成/)
  service.writeState = originalWriteState
  assert.equal(service.getStory(storyId).state.raw, '# 状态\n- HP: 10/20\n- MP: 5\n')
  assert.equal(service.ledgerView(storyId, { limit: 30 }).events.some(e => e.sourceProposal === p.id), false)

  const retried = await service.resolveProposal(storyId, p.id, { decision: 'accept' })
  assert.equal(retried.decision, 'accept')
  assert.equal(service.getStory(storyId).state.raw, '# 状态\n- HP: 10/20\n- MP: 5\n', 'retry must not produce HP: 10/20/20')
  const fact = service.ledgerView(storyId, { limit: 30 }).events.find(e => e.sourceProposal === p.id)
  assert.equal(provenanceEntries(service, storyId, fact.id).length, 1)
  const undone = await service.retractFact(storyId, fact.id)
  assert.equal(undone.stateCleanup.status, 'cleaned')
  assert.equal(service.getStory(storyId).state.raw, initial)
})

test('P5-02: real crash after appendEvent before provenance enters already branch and backfills exact provenance', async t => {
  const service = await makeService(t)
  const initial = '# 状态\n- 底行：保留\n'
  const storyId = await makeStory(service, initial)
  const p = service.createProposal(storyId, { summary: '岗位旁落', changes: [
    { target: 'state', op: 'replace', find: '- 底行：保留', with: '- 底行：保留\n- 岗位：已定他人' },
    { target: 'knowledge', op: 'add', proposition: '岗位已定他人' },
  ] })

  const originalTouchMeta = service.touchStoryMeta.bind(service)
  let injected = false
  service.touchStoryMeta = (sid, patch) => {
    if (!injected && patch && typeof patch.ledgerSeq === 'number') {
      injected = true
      throw new Error('SIMULATED_POWER_LOSS_AFTER_APPEND_EVENT')
    }
    return originalTouchMeta(sid, patch)
  }
  await assert.rejects(service.resolveProposal(storyId, p.id, { decision: 'accept' }), /SIMULATED_POWER_LOSS_AFTER_APPEND_EVENT/)
  service.touchStoryMeta = originalTouchMeta
  assert.equal(injected, true)
  const existingAuthor = service.ledgerView(storyId, { limit: 30 }).events.find(e => e.sourceProposal === p.id)
  assert.ok(existingAuthor, 'ledger author event was written before crash')
  assert.equal(provenanceEntries(service, storyId).length, 0, 'provenance not yet written')

  const retried = await service.resolveProposal(storyId, p.id, { decision: 'accept' })
  assert.equal(retried.alreadyConfirmed, true)
  assert.equal(service.ledgerView(storyId, { limit: 30 }).events.filter(e => e.sourceProposal === p.id).length, 1, 'no duplicate ledger author event')
  const entries = provenanceEntries(service, storyId, existingAuthor.id)
  assert.equal(entries.length, 1, 'already branch backfills provenance using real confirmed event id')
  assert.ok(Array.isArray(entries[0].hunks) && entries[0].hunks.length > 0)

  const undone = await service.retractFact(storyId, existingAuthor.id)
  assert.equal(undone.stateCleanup.status, 'cleaned')
  assert.equal(service.getStory(storyId).state.raw, initial)
  assert.deepEqual((service.knowledgeView(storyId).facts ?? []).map(f => f.proposition).filter(x => x === '岗位已定他人'), [])
})

test('P5-01: repeated resolveProposal after completion does not duplicate provenance; snapshot-reverted state is not double-deleted', async t => {
  const service = await makeService(t)
  const initial = '# 状态\n- 底行：保留\n'
  const storyId = await makeStory(service, initial)
  const p = service.createProposal(storyId, { summary: '单行', changes: [{ target: 'state', op: 'append', text: '- 待撤回项' }] })
  await service.resolveProposal(storyId, p.id, { decision: 'accept' })
  const fact = service.ledgerView(storyId, { limit: 30 }).events.find(e => e.sourceProposal === p.id)
  assert.equal(provenanceEntries(service, storyId).length, 1)
  await assert.rejects(service.resolveProposal(storyId, p.id, { decision: 'accept' }), /候选已处理/)
  assert.equal(provenanceEntries(service, storyId).length, 1)

  // Simulate snapshot restore that rolled back state.md to pre-proposal bytes while provenance sidecar remains
  await service.updateState(storyId, initial)
  const r = await service.retractFact(storyId, fact.id)
  assert.equal(r.stateCleanup.status, 'no-state-change')
  assert.equal(service.getStory(storyId).state.raw, initial)
})

function makeTinyTgz(entryName, content) {
  const body = Buffer.from(content, 'utf8')
  const header = Buffer.alloc(512)
  header.write(entryName, 0, 100, 'utf8')
  header.write('0000644\0', 100, 8, 'ascii')
  header.write('0000000\0', 108, 8, 'ascii')
  header.write('0000000\0', 116, 8, 'ascii')
  header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
  header.write('00000000000\0', 136, 12, 'ascii')
  header.write('        ', 148, 8, 'ascii')
  header[156] = '0'.charCodeAt(0)
  header.write('ustar', 257, 5, 'ascii')
  header.write('00', 263, 2, 'ascii')
  let sum = 0
  for (const b of header) sum += b
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
  const pad = Buffer.alloc((512 - (body.length % 512)) % 512)
  const end = Buffer.alloc(1024)
  return gzipSync(Buffer.concat([header, body, pad, end]))
}

test('P5-LOCK: verify-release checks packageJsonSha256 against tarball package/package.json bytes, not source package.json', t => {
  const dir = mkdtempSync(join(tmpdir(), 'sekai-p5-lock-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  // v1.1.2 legacy 发布锁形状（含 name/build/host，无 sourceCorrespondence）：verify-release 仅对已冻结的
  // v1.1.2 历史锁保留兼容核验；当前候选版本仍要求 build/name/host/sourceCorrespondence 全套字段。
  const packagedPkg = `${JSON.stringify({ name: '@local/dsh-sekai-simulator', version: '1.1.2' }, null, 2)}\n`
  const tgzName = 'local-dsh-sekai-simulator-1.1.2.tgz'
  const tgzBytes = makeTinyTgz('package/package.json', packagedPkg)
  const tgzPath = join(dir, tgzName)
  writeFileSync(tgzPath, tgzBytes)
  assert.equal(listTarballEntries(tgzPath).get('package/package.json').toString('utf8'), packagedPkg)
  assert.equal(tarballEntrySha256(tgzPath), sha(Buffer.from(packagedPkg)))

  const rManifest = JSON.parse(readFileSync(join(repoRoot, 'production-rules', 'manifest.json'), 'utf8'))
  const wManifestRaw = readFileSync(join(repoRoot, 'production-world', 'manifest.json'))
  const wManifest = JSON.parse(wManifestRaw.toString('utf8'))
  const lock = {
    name: '@local/dsh-sekai-simulator', version: '1.1.2',
    build: 'phase06-v1.1.2',
    rulePackId: rManifest.id, rulePackVersion: rManifest.version, rulePackFiles: rManifest.files.map(f => f.path),
    packageJsonSha256: sha(Buffer.from(packagedPkg)),
    sourcePackageJsonSha256: sha(readFileSync(join(repoRoot, 'package.json'))),
    tarball: tgzName, tarballBytes: tgzBytes.length, tarballSha256: sha(tgzBytes),
    ruleManifestSha256: sha(readFileSync(join(repoRoot, 'production-rules', 'manifest.json'))),
    worldAddendum: {
      id: wManifest.id, version: wManifest.version, manifestSha256: sha(wManifestRaw),
      sectionTextSha256: wManifest.sectionTextSha256, sourceFrozenSha256: wManifest.sourceFrozenFile.sha256,
      files: wManifest.files.map(f => ({ id: f.id, path: f.path, sha256: f.sha256 })),
    },
    host: { desktop: '0.4.0-rc.1' },
  }
  writeFileSync(join(dir, 'release-lock-1.1.2.json'), `${JSON.stringify(lock, null, 2)}\n`)
  writeFileSync(join(dir, 'SHA256SUMS.txt'), `${sha(tgzBytes)}  ${tgzName}\n`)

  const verifyScript = join(repoRoot, 'scripts', 'verify-release.mjs')
  const okRun = spawnSync(process.execPath, [verifyScript, '--dir', dir, '--version', '1.1.2'], { encoding: 'utf8' })
  assert.equal(okRun.status, 0, `${okRun.stdout}\n${okRun.stderr}`)

  // Reproduce supervisor failure: lock recorded repo source package.json hash instead of packaged entry hash
  const badLock = { ...lock, packageJsonSha256: sha(readFileSync(join(repoRoot, 'package.json'))) }
  writeFileSync(join(dir, 'release-lock-1.1.2.json'), JSON.stringify(badLock))
  const badRun = spawnSync(process.execPath, [verifyScript, '--dir', dir, '--version', '1.1.2'], { encoding: 'utf8' })
  assert.equal(badRun.status, 1)
  assert.ok(badRun.stderr.includes('tarball 内 package/package.json'))
})

test('P5-PURE-2: CRLF state text and large-input LCS fallback both round-trip and stay safe under conflict', () => {
  // CRLF text
  const b1 = '# 状态\r\n- 甲\r\n- 乙\r\n'
  const a1 = applyStateChanges(b1, [{ target: 'state', op: 'append', text: '- 丙' }])
  const h1 = stateDiffHunks(b1, a1)
  const inv1 = invertStateDiffHunks(a1, h1)
  assert.equal(inv1.ok, true)
  assert.equal(inv1.text, b1, 'CRLF bytes preserved exactly')

  // Large input exceeding 2,000,000 LCS DP cells triggers deterministic single-region fallback
  const many = Array.from({ length: 1600 }, (_, i) => `- 行${i}\n`).join('')
  const before = many + '末行\n'
  const after = applyStateChanges(before, [{ target: 'state', op: 'replace', find: '行1590', with: '行1590-改' }])
  const hf = stateDiffHunks(before, after)
  assert.ok(hf.length >= 1)
  const invf = invertStateDiffHunks(after, hf)
  assert.equal(invf.ok, true)
  assert.equal(invf.text, before)
  // with concurrent author edit in another part, fallback must either locate uniquely or refuse cleanly (never corrupt)
  const edited = '作者新增头行\n' + after
  const invf2 = invertStateDiffHunks(edited, hf)
  if (invf2.ok) assert.ok(invf2.text.startsWith('作者新增头行\n'))
})
