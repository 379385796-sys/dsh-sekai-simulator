/**
 * Stage 5 Round 1：已修复缺陷的定向回归与跨模块契约验证。
 * 全部使用合成临时目录与假宿主能力，不需要 Provider / 真实 DSH / 正式故事。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'

import { prepareDeletion, executeDeletion, deletionJobs, DELETION_JOBS_UNREADABLE } from '../deletion.js'
import { readJsonl, readLedger, appendEvent, assertLedgerReadable, deriveKnowledge, listProposals, LEDGER_CORRUPT_CODE } from '../store.js'
import { readPasses, readPassLog, appendPass, passRevision, verifyPass, copySemanticCarry, PASS_VERSION, PASS_FILE } from '../semantic/pass.js'
import { readAdmissionPolicy, shouldDropMessageSource, filterRequestMessages, SEKAI_PACKAGE_NAME, DEFAULT_ALLOWED_PACKAGES } from '../plugin-admission.js'
import { readReceipts, readDynamicCards, appendReceipt, MATERIAL_STORE_UNREADABLE } from '../material-tools.js'
import { RoleplayLabService } from '../index.js'

const temp = t => { const d = mkdtempSync(join(tmpdir(), 'sekai-r1-test-')); t.after(() => rmSync(d, { recursive: true, force: true })); return d }

function deletionFixture(t) {
  const root = temp(t)
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  const story = id => {
    const dir = join(dataDir, 'stories', id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'story.json'), JSON.stringify({ id, title: 'Synthetic', deletedAt: 1 }))
    return dir
  }
  const service = { dataDir, listBindings: () => [], listStories: () => [], storyDir: id => join(dataDir, 'stories', id), storyMeta: () => null }
  const input = id => ({ storyId: id, confirmedTitle: 'Synthetic', mode: 'story-and-native', capabilities: { nativeDelete: true, storyDelete: true } })
  return { root, dataDir, story, service, input }
}

test('R1-001 interleaved prepare/execute never loses another story job', async t => {
  const { service, story, input } = deletionFixture(t)
  story('a'); story('b')
  const a = prepareDeletion(service, input('a'))
  let release, entered
  const gate = new Promise(r => { release = r })
  const start = new Promise(r => { entered = r })
  const run = executeDeletion(service, a.id, {
    storyDelete: async resource => { entered(); await gate; rmSync(service.storyDir(resource.id), { recursive: true, force: true }) },
    verify: async () => true,
  })
  await start
  const b = prepareDeletion(service, input('b'))
  release()
  assert.equal((await run).status, 'completed')
  assert.ok(deletionJobs(service).some(job => job.id === b.id), 'B 的确认任务必须保留')
  assert.ok(deletionJobs(service).some(job => job.id === a.id && job.status === 'completed'))
})

test('R1-002 side effect done before failure is reconciled by verified evidence, never by a bare missing path', async t => {
  const { service, story, input } = deletionFixture(t)
  story('x')
  const job = prepareDeletion(service, input('x'))
  const verify = async resource => resource.kind === 'sekai-story' && !existsSync(service.storyDir(resource.id))
  const first = await executeDeletion(service, job.id, {
    storyDelete: async () => { rmSync(service.storyDir('x'), { recursive: true, force: true }); throw new Error('crash after side effect') },
    verify,
  })
  assert.equal(first.status, 'failed-retryable')
  let destructive = 0
  const second = await executeDeletion(service, job.id, { storyDelete: async () => { destructive += 1 }, verify })
  assert.equal(second.status, 'completed')
  assert.equal(destructive, 0, '结果不确定的资源不得重复执行破坏性 handler')
  assert.equal(second.resources[0].reconciled, true)
  assert.equal((await executeDeletion(service, job.id, { storyDelete: async () => { destructive += 1 }, verify })).status, 'completed')
  assert.equal(destructive, 0)

  // 任意不存在的路径不能冒充成功：核验必须明确证明同一资源已删除。
  const other = deletionFixture(t)
  other.story('y')
  const job2 = prepareDeletion(other.service, other.input('y'))
  assert.equal((await executeDeletion(other.service, job2.id, {
    storyDelete: async () => { throw new Error('handler failed') },
    verify: async () => false,
  })).status, 'failed-retryable')
  rmSync(other.service.storyDir('y'), { recursive: true, force: true })
  const refused = await executeDeletion(other.service, job2.id, { storyDelete: async () => {}, verify: async () => false })
  assert.equal(refused.status, 'failed-retryable')
  assert.match(refused.error, /未能证明同一资源已删除/)
})

test('R1-006 corrupted deletion job store is preserved and every entry fails closed', async t => {
  const { service, dataDir, story, input } = deletionFixture(t)
  story('a')
  const file = join(dataDir, 'deletion-jobs.json')
  writeFileSync(file, '{ broken json', 'utf8')
  assert.throws(() => deletionJobs(service), error => error.code === DELETION_JOBS_UNREADABLE)
  assert.throws(() => prepareDeletion(service, input('a')), error => error.code === DELETION_JOBS_UNREADABLE)
  await assert.rejects(() => executeDeletion(service, 'delete-nope', {}), error => error.code === DELETION_JOBS_UNREADABLE)
  assert.equal(readFileSync(file, 'utf8'), '{ broken json')
  writeFileSync(file, JSON.stringify({ schema: 'sekai-deletion-jobs/2', jobs: 'not-an-array' }), 'utf8')
  assert.throws(() => prepareDeletion(service, input('a')), error => error.code === DELETION_JOBS_UNREADABLE)
})

test('R1-003 ledger read errors are classified, not empty history', async t => {
  const root = temp(t)
  const dir = join(root, 'story')
  mkdirSync(join(dir, 'ledger.jsonl'), { recursive: true })
  const raw = readJsonl(join(dir, 'ledger.jsonl'))
  assert.equal(raw.rows.length, 0)
  assert.match(raw.readError, /读取失败/)
  const ledger = readLedger(dir)
  assert.equal(ledger.integrity.ok, false)
  assert.equal(ledger.corrupt.length, 1)
  assert.throws(() => assertLedgerReadable(ledger, '提示装配'), error => error.code === LEDGER_CORRUPT_CODE)
  assert.throws(() => appendEvent(dir, { kind: 'event', facts: [{ proposition: 'p' }] }), error => error.code === LEDGER_CORRUPT_CODE)
  // 合法的首次初始化与坏行仍保持原语义
  const fresh = join(root, 'fresh'); mkdirSync(fresh, { recursive: true })
  assert.equal(readJsonl(join(fresh, 'ledger.jsonl')).readError, null)
  appendEvent(fresh, { kind: 'author', authority: 'author', derivation: 'author-edit', facts: [] })
  assert.equal(readLedger(fresh).events.length, 1)
  // 候选日志读取错误也不得静默以空候选续写
  mkdirSync(join(fresh, 'proposals.jsonl'), { recursive: true })
  assert.throws(() => listProposals(fresh), error => error.code === LEDGER_CORRUPT_CODE)
})

test('R1-004 semantic log accepts legal records only, keeps diagnostics, and recovers a truncated tail', t => {
  const root = temp(t)
  writeFileSync(join(root, PASS_FILE), 'null\n[]\nnot-json\n', 'utf8')
  const { passes, corrupt } = readPassLog(root)
  assert.deepEqual(passes, [])
  assert.equal(corrupt.length, 3)
  assert.equal(readPasses(root).length, 0)
  const good = { version: PASS_VERSION, batchId: 'b1', status: 'ran', window: { fromSeq: 1, toSeq: 1 } }
  appendPass(root, good)
  const first = readPasses(root)
  assert.equal(first.length, 1)
  assert.equal(verifyPass(first[0]).ok, true)
  // 模拟末行被截断后继续追加：新记录不得与坏尾拼接
  writeFileSync(join(root, PASS_FILE), readFileSync(join(root, PASS_FILE), 'utf8').trimEnd(), 'utf8')
  appendPass(root, { version: PASS_VERSION, batchId: 'b2', status: 'ran', window: { fromSeq: 2, toSeq: 2 } })
  const recovered = readPasses(root)
  assert.equal(recovered.length, 2)
  assert.ok(recovered.every(pass => verifyPass(pass).ok))
  const target = join(root, 'branch'); mkdirSync(target, { recursive: true })
  const carried = copySemanticCarry(root, target, 2)
  assert.equal(carried.kept, 2)
})

test('R1-012 full pass revision detects middle-batch removal/reorder', t => {
  const root = temp(t)
  const bodies = [1, 2, 3].map(i => ({ version: PASS_VERSION, batchId: `b${i}`, status: 'ran', window: { fromSeq: i, toSeq: i } }))
  const records = bodies.map(body => appendPass(root, body))
  const all = passRevision(records)
  assert.ok(all)
  assert.equal(passRevision(records.slice(1)), passRevision(records.slice(1)))
  assert.notEqual(passRevision([records[0], records[2]]), all)
  assert.notEqual(passRevision([records[2], records[1], records[0]]), all)
  assert.equal(passRevision([]), null)
  const events = [{ id: 'e-000001', seq: 1, kind: 'turn', authority: 'prose', derivation: 'deterministic', facts: [], knowledgeEffects: [], secretFrom: [], evidence: {} }]
  assert.equal(deriveKnowledge(events, { lastSeq: 1, at: 1, semanticPasses: records, semanticEnabled: true }).rebuiltFrom.semanticRevision, passRevision(records.filter(pass => Number(pass.window.toSeq) <= 1)))
})

test('R1-009/011 stable package identity, explicit empty allow, and fail-closed malformed config', t => {
  const root = temp(t)
  const policy = readAdmissionPolicy(root)
  assert.deepEqual(policy.allowedPackages, [...DEFAULT_ALLOWED_PACKAGES])
  assert.equal(shouldDropMessageSource(policy, { plugin: '@local/unknown' }), true, '@local/ 命名空间不再整体豁免')
  assert.equal(shouldDropMessageSource(policy, { plugin: SEKAI_PACKAGE_NAME }), false)
  assert.equal(shouldDropMessageSource(policy, { plugin: '@deepseek-ai/dsh-llm' }), false)
  assert.equal(shouldDropMessageSource(policy, { plugin: SEKAI_PACKAGE_NAME }), false)
  const explicitDeny = readAdmissionPolicyWith(root, { allow: [SEKAI_PACKAGE_NAME, 'dsh-mnemon'], deny: [SEKAI_PACKAGE_NAME] })
  assert.equal(shouldDropMessageSource(explicitDeny, { plugin: SEKAI_PACKAGE_NAME }), true, '显式 deny 仍优先')
  writeFileSync(join(root, 'plugin-admission.json'), '{"allow":[]}', 'utf8')
  const empty = readAdmissionPolicy(root)
  assert.deepEqual(empty.allowedPackages, [])
  assert.equal(shouldDropMessageSource(empty, { plugin: 'billion-context' }), true)
  writeFileSync(join(root, 'plugin-admission.json'), '{ broken', 'utf8')
  const broken = readAdmissionPolicy(root)
  assert.deepEqual(broken.allowedPackages, [], '损坏配置不得回退到更宽的默认三项')
  assert.ok(broken.errors.length > 0)
  writeFileSync(join(root, 'plugin-admission.json'), '{"allow":"billion-context"}', 'utf8')
  assert.deepEqual(readAdmissionPolicy(root).allowedPackages, [])
})

function readAdmissionPolicyWith(root, config) {
  writeFileSync(join(root, 'plugin-admission.json'), JSON.stringify(config), 'utf8')
  return readAdmissionPolicy(root)
}

test('R1-010 immutable request cannot silently pass a denied message', () => {
  const policy = readAdmissionPolicy('')
  const request = Object.freeze({ messages: Object.freeze([Object.freeze({ source: Object.freeze({ plugin: 'dsh-mnemon' }) })]) })
  assert.throws(() => filterRequestMessages(policy, request), error => error.code === 'E_ADMISSION_IMMUTABLE_REQUEST')
  assert.equal(request.messages.length, 1)
})

test('R1-007 corrupted receipt / dynamic card stores are preserved and never overwritten', t => {
  const root = temp(t)
  const dir = join(root, 'stories', 's')
  mkdirSync(dir, { recursive: true })
  const receipt = join(dir, 'material-receipts.json')
  const cards = join(dir, 'dynamic-cards.json')
  writeFileSync(receipt, '{ broken', 'utf8')
  assert.throws(() => readReceipts(root, 's'), error => error.code === MATERIAL_STORE_UNREADABLE)
  assert.throws(() => appendReceipt(root, 's', { documentId: 'd', sha256: 'h', text: 'x' }), error => error.code === MATERIAL_STORE_UNREADABLE)
  assert.equal(readFileSync(receipt, 'utf8'), '{ broken')
  writeFileSync(receipt, JSON.stringify({ schema: 'sekai-material-receipts/1', receipts: 'oops' }), 'utf8')
  assert.throws(() => readReceipts(root, 's'), error => error.code === MATERIAL_STORE_UNREADABLE)
  writeFileSync(cards, '{ broken', 'utf8')
  assert.throws(() => readDynamicCards(root, 's'), error => error.code === MATERIAL_STORE_UNREADABLE)
  rmSync(cards)
  assert.deepEqual(readDynamicCards(root, 's'), [])
})

async function serviceFixture(t) {
  const root = temp(t)
  const ctx = new Context()
  const service = new RoleplayLabService(ctx, { dataDir: join(root, 'data'), ruleIntegrity: 'production-r3' }, () => ({ active: [] }))
  await service.start()
  service.deployDefaultRules()
  const { story } = await service.createStory({ title: 'R1', mode: 'pure', opening: { continuation: '', rawPrompt: '开始', sections: {}, files: [], settings: {}, attachments: [] } })
  return { service, story }
}

test('R1-008 semantic switch invalidates the derived cognition view and is rebuilt on settings change', async t => {
  const { service, story } = await serviceFixture(t)
  const dir = service.storyDir(story.id)
  appendEvent(dir, { storyId: story.id, kind: 'turn', authority: 'prose', derivation: 'deterministic', summary: '正文', evidence: {} })
  const on = service.updateSemanticSettings(story.id, { enabled: true })
  assert.equal(on.config.enabled, true)
  assert.equal(service.knowledgeView(story.id).rebuiltFrom.semanticEnabled, true)
  assert.ok(service.knowledgeView(story.id).pendingSemantic, '开启时存在未整理窗口')
  const off = service.updateSemanticSettings(story.id, { enabled: false })
  assert.equal(off.config.enabled, false)
  const payload = service.knowledgeView(story.id)
  assert.equal(payload.rebuiltFrom.semanticEnabled, false)
  assert.equal(payload.pendingSemantic, null, '关闭后不得沿用旧 pendingSemantic')
  assert.equal(JSON.parse(readFileSync(join(dir, 'knowledge.json'), 'utf8')).pendingSemantic, null, '后台入口读到的落盘视图也必须一致')
  // 账本、事实与认知事实不因开关变化而改变
  assert.equal(readLedger(dir).events.length, 1)
  assert.equal(service.updateSemanticSettings(story.id, { enabled: true }).config.enabled, true)
  assert.ok(service.knowledgeView(story.id).pendingSemantic)
})

test('R1-008b storyEditPolicy refuses an unreadable ledger instead of treating it as an editable draft', async t => {
  const { service, story } = await serviceFixture(t)
  const dir = service.storyDir(story.id)
  rmSync(join(dir, 'ledger.jsonl'), { force: true })
  mkdirSync(join(dir, 'ledger.jsonl'), { recursive: true })
  const policy = await service.storyEditPolicy(story.id)
  assert.equal(policy.state, 'unverified')
  assert.equal(policy.editable, false)
})
