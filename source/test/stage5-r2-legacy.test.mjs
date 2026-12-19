/**
 * Stage 5 Round 2：遗留开放项（第 5 项 1-7）的定向回归与生产链验证。
 * 全部使用合成临时目录与假宿主能力，不需要 Provider / 真实 DSH / 正式故事。
 */
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'

import * as store from '../store.js'
import { readLedger, appendEvent, rebuildKnowledge, readKnowledge, buildTurnEvent, LEDGER_CORRUPT_CODE, KNOWLEDGE_FILE, LEDGER_FILE } from '../store.js'
import { readPasses, readPassLog, appendPass, passRevision, verifyPass, copySemanticCarry, PASS_VERSION, PASS_FILE } from '../semantic/pass.js'
import { coveredSeq } from '../semantic/scheduler.js'
import * as library from '../material-library.js'
import { MaterialLibrary } from '../material-library.js'
import { prepareDeletion, executeDeletion, deletionJobs } from '../deletion.js'
import { deletionHandlers, deletionCapabilities } from '../deletion-adapters.js'
import { RoleplayLabService } from '../index.js'
import { captureCommunicationRequest, bindCommunication, communicationHash } from '../communication.js'

// 旧版（修复前）源码没有这些常量导出；用命名空间回退，使"修复前"运行在行为断言处失败，
// 而不是在模块导入阶段就失败。
const LEDGER_HISTORY_MISSING_CODE = store.LEDGER_HISTORY_MISSING_CODE ?? 'E_LEDGER_HISTORY_MISSING'
const MATERIAL_LIBRARY_CORRUPT_CODE = library.MATERIAL_LIBRARY_CORRUPT_CODE ?? 'E_MATERIAL_LIBRARY_CORRUPT'
// 旧版源码没有历史盘点函数；修复前返回空数组（即缺少闸门），让"不会过度阻断"的断言在修复前也真实执行。
const historyEvidence = dir => (typeof store.ledgerHistoryEvidence === 'function' ? store.ledgerHistoryEvidence(dir) : [])

const temp = t => {
  const d = mkdtempSync(join(tmpdir(), 'sekai-r2-legacy-'))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  return d
}

const OPENING = { continuation: '', rawPrompt: '开始', sections: {}, files: [], settings: {}, attachments: [] }
const FACT_PROPOSITION = '钥匙在钟楼里'
const CARD_NAME = '叶宁'

async function serviceFixture(t) {
  const root = temp(t)
  const ctx = new Context()
  const service = new RoleplayLabService(ctx, { dataDir: join(root, 'data'), ruleIntegrity: 'production-r3' }, () => ({ active: [] }))
  await service.start()
  service.deployDefaultRules()
  const { story } = await service.createStory({ title: 'R2', mode: 'pure', opening: OPENING })
  return { root, service, story }
}

const authorFactEntry = storyId => ({
  storyId,
  kind: 'author',
  authority: 'author',
  derivation: 'author-edit',
  summary: '作者设定：钥匙在钟楼里',
  facts: [{ proposition: FACT_PROPOSITION }],
  knowledgeEffects: [{ who: 'c1', source: 'witnessed', proposition: FACT_PROPOSITION }],
})

const turnEntry = storyId => ({ storyId, kind: 'turn', authority: 'prose', derivation: 'deterministic', summary: '正文', evidence: {} })

/**
 * 构造一条"请求绑定 + 原生完成轮次"证据齐全的 turn 事件，使 verifyBinding 通过；
 * 只有这样的轮次才会进入后台语义批次（目的：验证 runScheduledPass 是否以空知识启动）。
 */
function boundTurn(story, { seq = 2, body = '叶宁说：“钥匙在钟楼里，别让人看见。”' } = {}) {
  const sessionId = 'r2-session'
  const cards = [{ id: 'c1', name: CARD_NAME, sha256: 'x' }]
  const scene = { time: '上午', location: '测绘站', light: '自然光', sound: '安静', present: [CARD_NAME] }
  const sceneText = `【场景：${story.id}｜版本 1】\n时间：上午\n地点：测绘站\n光：自然光\n声：安静\n在场：${CARD_NAME}`
  const storySnapshot = { id: story.id, sceneVersion: 1, stateVersion: 1, authorControl: { aliases: ['来客', '我', '你'] } }
  const state = `【状态：${story.id}｜版本 1】\nNPC可以正常自主交流。`
  const content = `上下文\n${sceneText}\n\n${state}`
  const message = {
    id: 'owned',
    role: 'user',
    source: { kind: 'roleplay-lab/context', version: 1, sessionId, storyId: story.id, textHash: communicationHash(content), frames: [{ name: 'state', chars: state.length, hash: communicationHash(state) }] },
    content: [{ type: 'text', text: content }],
  }
  const parts = { scene: sceneText, meta: { ruleHash: 'synthetic' }, evidenceInputs: { story: storySnapshot, scene, cards, consistent: true } }
  const packet = { scope: { sessionId, turn: 1 }, boundary: { nativeSeq: 3, ledgerSeq: seq - 1 } }
  const request = captureCommunicationRequest({ parts, messages: [message], packet })
  const events = [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'user/message', data: message },
    { seq: 5, type: 'assistant/message', data: { turn: 1, content: [{ type: 'text', text: body }] } },
    { seq: 7, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const input = { sessionId, messageSeq: 5, turnSeq: 7, assistantText: body }
  const recording = { scene, aliases: storySnapshot.authorControl.aliases, sceneVersion: 1, stateVersion: 1, cards, ledgerSeq: seq - 1 }
  const communication = bindCommunication({ request, events, input, recording })
  assert.equal(communication.status, 'bound', '合成请求绑定必须为 bound，否则测试前提不成立')
  const event = buildTurnEvent({ ...input, storyId: story.id, scene, actors: [cards[0].id], stateVersion: 1, sceneVersion: 1, ledgerSeq: seq - 1 })
  event.evidence.communication = communication
  return event
}

function appendBoundTurn(story, dir, options = {}) {
  const { entry } = appendEvent(dir, boundTurn(story, options))
  return entry
}

// ── 第 1 项：历史账本缺失不得被当作全新故事 ──────────────────────────────────

test('R2-L1-a 账本缺失但有历史工件时 append/rebuild 均 fail-closed，且不创建空账本或空认知', t => {
  const root = temp(t)
  const storyId = 'story-history'
  const cases = [
    ['story.json ledgerSeq', 'story.json#ledgerSeq', dir => writeFileSync(join(dir, 'story.json'), JSON.stringify({ id: storyId, title: 'T', ledgerSeq: 3 }))],
    ['story.json lastTurnId', 'story.json#lastTurnId', dir => writeFileSync(join(dir, 'story.json'), JSON.stringify({ id: storyId, title: 'T', lastTurnId: 'turn-1' }))],
    ['knowledge.json rebuiltFrom', 'knowledge.json#rebuiltFrom', dir => writeFileSync(join(dir, 'knowledge.json'), JSON.stringify({ derivationVersion: 6, rebuiltFrom: { ledgerSeq: 2, events: 2, semanticPasses: 0 } }))],
    ['semantic-passes.jsonl', 'semantic-passes.jsonl', dir => writeFileSync(join(dir, 'semantic-passes.jsonl'), JSON.stringify({ version: PASS_VERSION, batchId: 'b1', status: 'ran', window: { fromSeq: 1, toSeq: 1 }, seal: 'x' }) + '\n')],
    ['semantic-calls dir', 'semantic-calls/', dir => { mkdirSync(join(dir, 'semantic-calls', 'batch-1'), { recursive: true }); writeFileSync(join(dir, 'semantic-calls', 'batch-1', 'prompt.json'), '{}') }],
    ['snapshot manifest ledgerSeq', 'snapshots/#ledgerSeq', dir => { mkdirSync(join(dir, 'snapshots', 's1'), { recursive: true }); writeFileSync(join(dir, 'snapshots', 's1', 'snapshot.json'), JSON.stringify({ ledgerSeq: 1 })) }],
  ]
  for (const [label, expectedEvidence, prepare] of cases) {
    const dir = join(root, label.replace(/[^a-z0-9]+/gi, '-'))
    mkdirSync(dir, { recursive: true })
    prepare(dir)
    const knowledgeBefore = existsSync(join(dir, KNOWLEDGE_FILE)) ? readFileSync(join(dir, KNOWLEDGE_FILE), 'utf8') : null
    assert.throws(
      () => appendEvent(dir, turnEntry(storyId)),
      error => error.code === LEDGER_HISTORY_MISSING_CODE && error.detail.evidence.includes(expectedEvidence),
      `appendEvent 必须拒绝：${label}`,
    )
    assert.equal(existsSync(join(dir, LEDGER_FILE)), false, `${label}: 拒绝时不得创建空账本`)
    assert.throws(
      () => rebuildKnowledge(dir),
      error => error.code === LEDGER_HISTORY_MISSING_CODE && error.detail.evidence.includes(expectedEvidence),
      `rebuildKnowledge 必须拒绝：${label}`,
    )
    if (knowledgeBefore === null) assert.equal(existsSync(join(dir, KNOWLEDGE_FILE)), false, `${label}: 拒绝时不得写入空认知`)
    else assert.equal(readFileSync(join(dir, KNOWLEDGE_FILE), 'utf8'), knowledgeBefore, `${label}: 拒绝时不得改写既有认知`)
  }
  // 坏账本仍走损坏码，不被误报成"历史缺失"
  const corruptDir = join(root, 'corrupt-ledger')
  mkdirSync(corruptDir, { recursive: true })
  writeFileSync(join(corruptDir, LEDGER_FILE), '{"seq":1,"kind":"author"\n', 'utf8')
  assert.throws(() => appendEvent(corruptDir, turnEntry(storyId)), error => error.code === LEDGER_CORRUPT_CODE)
})

test('R2-L1-b 候选/人物状态/频道/资料回执/空快照/队列入账前诊断不是账本历史证据', t => {
  const root = temp(t)
  const dir = join(root, 'story-candidate')
  const storyId = 'story-candidate'
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'story.json'), JSON.stringify({ id: storyId, title: 'T', mode: 'pure' }))
  writeFileSync(join(dir, 'proposals.jsonl'), JSON.stringify({ id: 'p1', status: 'rejected', kind: 'fact' }) + '\n')
  writeFileSync(join(dir, 'channels.json'), JSON.stringify({ channels: [{ id: 'c1' }] }))
  writeFileSync(join(dir, 'character-state.json'), JSON.stringify({ c1: { facts: ['x'] } }))
  writeFileSync(join(dir, 'material-receipts.json'), JSON.stringify({ schema: 'sekai-material-receipts/1', receipts: [{ id: 'r1' }] }))
  mkdirSync(join(dir, 'snapshots', 's0'), { recursive: true })
  writeFileSync(join(dir, 'snapshots', 's0', 'snapshot.json'), JSON.stringify({ ledgerSeq: 0 }))
  // 首轮账本提交前 autopilot 的诊断/执行态可能已落盘：author-binding 日志、排队任务、watermark。
  // 它们不是"账本曾经有效提交过事件"的证据，否则合法的新故事首轮会被误判为历史账本丢失。
  writeFileSync(join(dir, 'semantic-queue.json'), JSON.stringify({ schema: 'sekai-semantic-queue/1', watermarkSeq: 3, jobs: [{ jobId: 'j1', kind: 'query', status: 'queued' }] }))
  writeFileSync(join(dir, 'semantic-queue.log.jsonl'), JSON.stringify({ kind: 'author-binding', tag: 'author-binding', storyId, at: 1 }) + '\n')
  assert.deepEqual(historyEvidence(dir), [], '上述工件都不能证明账本曾经有效提交过事件')
  // 空历史重建出的零水位 knowledge.json 同样不构成历史。
  rebuildKnowledge(dir)
  assert.deepEqual(historyEvidence(dir), [], '零水位派生知识不是历史证据')
  const { entry } = appendEvent(dir, turnEntry(storyId))
  assert.equal(entry.seq, 1, '无有效历史证据时允许作为全新故事首次入账（即便账本提交前的队列诊断已存在）')
  assert.equal(readLedger(dir).events.length, 1)
  assert.equal(rebuildKnowledge(dir).rebuiltFrom.events, 1)
})

test('R2-L1-c 空目录与空账本文件仍可正常初始化', t => {
  const root = temp(t)
  const storyId = 'story-fresh'
  const dir = join(root, storyId)
  mkdirSync(dir, { recursive: true })
  assert.deepEqual(historyEvidence(dir), [])
  const { entry } = appendEvent(dir, turnEntry(storyId))
  assert.equal(entry.seq, 1)
  assert.equal(readLedger(dir).events.length, 1)
  assert.equal(rebuildKnowledge(dir).rebuiltFrom.events, 1)
  const emptyDir = join(root, 'story-empty-ledger')
  mkdirSync(emptyDir, { recursive: true })
  writeFileSync(join(emptyDir, LEDGER_FILE), '', 'utf8')
  assert.equal(appendEvent(emptyDir, turnEntry(storyId)).entry.seq, 1, '已创建但无内容的账本仍视为空历史')
})

test('R2-L1-d createStory 重试遇到"历史账本缺失"的故事时必须拒绝覆盖，且不写任何文件', async t => {
  const { service, story } = await serviceFixture(t)
  const dir = service.storyDir(story.id)
  appendEvent(dir, authorFactEntry(story.id))
  service.writeStoryMeta(story.id, { ledgerSeq: 1 })
  rmSync(join(dir, LEDGER_FILE))
  const beforeStory = readFileSync(join(dir, 'story.json'), 'utf8')
  const beforeState = readFileSync(join(dir, 'state.md'), 'utf8')
  await assert.rejects(
    () => service.createStory({ title: '不应覆盖', mode: 'pure', opening: OPENING }, { storyId: story.id, requestId: 'rq-1', fingerprint: 'fp-1', firstMessageHash: 'hash-1' }),
    error => error.code === LEDGER_HISTORY_MISSING_CODE && error.detail.evidence.includes('story.json#ledgerSeq'),
    '已有历史痕迹但账本缺失的目录不得被 createStory 重试当成新故事初始化',
  )
  assert.equal(readFileSync(join(dir, 'story.json'), 'utf8'), beforeStory, 'story.json 不得被重写')
  assert.equal(readFileSync(join(dir, 'state.md'), 'utf8'), beforeState, 'state.md 不得被重写')
  assert.equal(existsSync(join(dir, LEDGER_FILE)), false, '拒绝时不得创建空账本')
  // 无历史痕迹的空目录仍是合法的全新故事初始化路径
  const freshId = 'story-fresh-dir'
  mkdirSync(service.storyDir(freshId), { recursive: true })
  const created = await service.createStory({ title: '全新故事', mode: 'pure', opening: OPENING }, { storyId: freshId, requestId: 'rq-2', fingerprint: 'fp-2', firstMessageHash: 'hash-2' })
  assert.equal(created.story.id, freshId)
  assert.equal(service.storyMeta(freshId).title, '全新故事')
  assert.equal(existsSync(join(service.storyDir(freshId), LEDGER_FILE)), false)
})

// ── 第 2 项：批次正文损坏但 seal 未变时不得复用派生缓存 ──────────────────────

test('R2-L2-a 批次正文损坏而 seal 不变时 passRevision 变化、knowledgeView 重建并带出诊断', async t => {
  const { service, story } = await serviceFixture(t)
  const dir = service.storyDir(story.id)
  appendEvent(dir, authorFactEntry(story.id))
  appendBoundTurn(story, dir, { seq: 2 })
  service.updateSemanticSettings(story.id, { enabled: true })
  appendPass(dir, { batchId: 'batch-a', status: 'ran', window: { fromSeq: 1, toSeq: 1 }, triggerKind: 'window', triggerDetail: 'r2-test', decisions: { accepted: [], rejected: [], diagnostics: [] } })
  appendPass(dir, { batchId: 'batch-b', status: 'ran', window: { fromSeq: 2, toSeq: 2 }, triggerKind: 'window', triggerDetail: 'r2-test', decisions: { accepted: [], rejected: [], diagnostics: [] } })
  const beforeView = service.knowledgeView(story.id)
  assert.equal(beforeView.rebuiltFrom.semanticPasses, 2)
  assert.equal(beforeView.pendingSemantic, null)
  assert.equal(beforeView.rebuiltFrom.semanticRevision, passRevision(readPasses(dir)))
  // 篡改第二条批次正文但保留原 seal：verifyPass 必须识别为损坏
  const lines = readFileSync(join(dir, PASS_FILE), 'utf8').trimEnd().split('\n')
  const tampered = JSON.parse(lines[1])
  assert.equal(verifyPass(tampered).ok, true, '篡改前批次必须有效')
  tampered.decisions = { accepted: [{ forged: true }], rejected: [], diagnostics: [] }
  const check = verifyPass(tampered)
  assert.equal(check.ok, false)
  assert.equal(check.reason, 'seal-mismatch')
  lines[1] = JSON.stringify(tampered)
  writeFileSync(join(dir, PASS_FILE), lines.join('\n') + '\n', 'utf8')
  const passes = readPasses(dir)
  assert.equal(passes.length, 2)
  assert.equal(verifyPass(passes[1]).ok, false)
  assert.notEqual(passRevision(passes), beforeView.rebuiltFrom.semanticRevision, '损坏批次必须改变修订值，缓存才会失效')
  const afterView = service.knowledgeView(story.id)
  assert.notEqual(afterView.rebuiltFrom.semanticRevision, beforeView.rebuiltFrom.semanticRevision, '派生缓存必须重建')
  assert.deepEqual(afterView.pendingSemantic && { fromSeq: afterView.pendingSemantic.fromSeq, toSeq: afterView.pendingSemantic.toSeq }, { fromSeq: 2, toSeq: 2 })
  assert.ok(afterView.diagnostics.some(item => item.reason === 'semantic-pass-unverifiable' && item.batchId === 'batch-b'), '损坏批次必须留下不可核验诊断')
})

// ── 第 3 项：真正被截断的 JSON 批次日志 ─────────────────────────────────────

const passBody = (batchId, fromSeq, toSeq) => ({
  batchId,
  status: 'ran',
  window: { fromSeq, toSeq },
  triggerKind: 'window',
  triggerDetail: 'r2-truncation',
  decisions: { accepted: [], rejected: [], diagnostics: [] },
})

test('R2-L3-a 被截断的 JSON 尾部被隔离；后续追加保留已有字节（含坏尾）且有效记录不丢', t => {
  const root = join(temp(t), 'story')
  const first = appendPass(root, passBody('b1', 1, 1))
  appendPass(root, passBody('b2', 2, 2))
  const full = readFileSync(join(root, PASS_FILE), 'utf8')
  const lines = full.split('\n')
  assert.equal(lines.length, 3)
  const truncated = lines[0] + '\n' + lines[1].slice(0, Math.floor(lines[1].length / 2))
  writeFileSync(join(root, PASS_FILE), truncated, 'utf8')
  const log = readPassLog(root)
  assert.deepEqual(log.passes.map(pass => pass.batchId), ['b1'], '截断的尾部记录不得被解析成有效批次')
  assert.equal(log.corrupt.length, 1)
  assert.equal(log.corrupt[0].line, 2)
  assert.equal(verifyPass(first).ok, true)
  assert.equal(verifyPass(log.passes[0]).ok, true)
  assert.equal(readPasses(root).length, 1)
  // 追加：不覆盖坏尾，先补换行与坏尾隔离，再写新记录
  const third = appendPass(root, passBody('b3', 3, 3))
  const after = readFileSync(join(root, PASS_FILE), 'utf8')
  assert.equal(after.slice(0, truncated.length), truncated, '追加不得改写已有字节（含截断尾部）')
  assert.equal(after[truncated.length], '\n', '追加必须先把坏尾隔离成独立坏行')
  const log2 = readPassLog(root)
  assert.deepEqual(log2.passes.map(pass => pass.batchId), ['b1', 'b3'])
  assert.equal(log2.corrupt.length, 1)
  assert.deepEqual(log2.passes[0], first)
  assert.equal(verifyPass(log2.passes[1]).ok, true)
  assert.equal(verifyPass(third).ok, true)
  appendPass(root, passBody('b4', 4, 4))
  const log3 = readPassLog(root)
  assert.deepEqual(log3.passes.map(pass => pass.batchId), ['b1', 'b3', 'b4'])
  assert.equal(log3.corrupt.length, 1)
  assert.equal(readPasses(root).length, 3)
})

test('R2-L3-b 文件中段截断行被跳过；carry 只复制已校验记录且不复制坏尾', t => {
  const base = temp(t)
  const root = join(base, 'story')
  appendPass(root, passBody('b1', 1, 1))
  appendPass(root, passBody('b2', 2, 2))
  const raw = readFileSync(join(root, PASS_FILE), 'utf8').split('\n')
  const corruptLine = '{"version":"sekai-semantic/1","batchId":"bad","window":'
  writeFileSync(join(root, PASS_FILE), `${raw[0]}\n${corruptLine}\n${raw[1]}\n`, 'utf8')
  const log = readPassLog(root)
  assert.deepEqual(log.passes.map(pass => pass.batchId), ['b1', 'b2'])
  assert.equal(log.corrupt.length, 1)
  assert.equal(log.corrupt[0].line, 2)
  assert.equal(readPasses(root).length, 2)
  const mid = copySemanticCarry(root, join(base, 'carry-mid'), 2)
  assert.equal(mid.kept, 2)
  assert.equal(mid.droppedInvalid, 1, '中段坏行计入 droppedInvalid')
  assert.equal(mid.droppedFuture, 0)
  const copied = readPassLog(join(base, 'carry-mid'))
  assert.deepEqual(copied.passes.map(pass => pass.batchId), ['b1', 'b2'])
  assert.equal(copied.corrupt.length, 0, '分支不得继承坏行')
  assert.ok(copied.passes.every(pass => verifyPass(pass).ok))
  // 尾部截断：只复制前面的有效记录
  const tailRoot = join(base, 'story-tail')
  appendPass(tailRoot, passBody('t1', 1, 1))
  appendPass(tailRoot, passBody('t2', 2, 2))
  appendPass(tailRoot, passBody('t3', 3, 3))
  const tailRaw = readFileSync(join(tailRoot, PASS_FILE), 'utf8')
  writeFileSync(join(tailRoot, PASS_FILE), tailRaw.slice(0, tailRaw.length - 15), 'utf8')
  assert.equal(readPassLog(tailRoot).corrupt.length, 1)
  const tail = copySemanticCarry(tailRoot, join(base, 'carry-tail'), 3)
  assert.equal(tail.kept, 2)
  assert.equal(tail.droppedInvalid, 1)
  assert.equal(tail.droppedFuture, 0)
  const copiedTail = readPassLog(join(base, 'carry-tail'))
  assert.deepEqual(copiedTail.passes.map(pass => pass.batchId), ['t1', 't2'])
  assert.equal(copiedTail.corrupt.length, 0)
  // cutoff 之前有效、之后有效：只保留 cutoff 内，未来记录计入 droppedFuture
  const cut = copySemanticCarry(root, join(base, 'carry-cut'), 1)
  assert.equal(cut.kept, 1)
  assert.equal(cut.droppedInvalid, 1)
  assert.equal(cut.droppedFuture, 1)
})

// ── 第 4 项：删除重试对账使用生产级身份与资源核验 ──────────────────────────

function deletionChainFixture(t, { sessions = [], bindings = [], formerBindings = [] } = {}) {
  const root = temp(t)
  const dataDir = join(root, 'data')
  mkdirSync(join(dataDir, 'stories'), { recursive: true })
  const state = { bindings: bindings.map(binding => ({ ...binding })), sessions: new Set(sessions) }
  const calls = { deleteSession: [], storyDelete: [] }
  const registry = {
    deleteSession: async id => {
      calls.deleteSession.push(id)
      state.sessions.delete(id)
      return { deleted: true }
    },
    sessionKnown: async id => state.sessions.has(id),
  }
  const ctx = { get: name => (name === 'workspaceRegistry' ? registry : undefined) }
  const storyDir = id => join(dataDir, 'stories', id)
  const former = new Map(formerBindings.map(([sessionId, storyId]) => [sessionId, storyId]))
  const service = {
    ctx,
    dataDir,
    listBindings: () => state.bindings.map(binding => ({ ...binding })),
    listStories: () => [],
    storyDir,
    storyMeta: () => null,
    formerBindings: former,
    pendingBindings: new Map(),
    nativeForks: { list: () => [] },
    // 与真实服务一致的清理语义：核验归档身份 → 记录退休身份墓碑 → 清除活跃绑定 → 删目录
    purgeArchivedStoryLocked: async (id, title) => {
      calls.storyDelete.push(id)
      const meta = JSON.parse(readFileSync(join(storyDir(id), 'story.json'), 'utf8'))
      if (meta.title !== title || !meta.deletedAt) throw new Error('故事身份不匹配，拒绝清理。')
      for (const binding of state.bindings.filter(item => item.storyId === id)) former.set(binding.sessionId, id)
      state.bindings = state.bindings.filter(binding => binding.storyId !== id)
      rmSync(storyDir(id), { recursive: true, force: true })
    },
  }
  const createStory = id => {
    mkdirSync(storyDir(id), { recursive: true })
    writeFileSync(join(storyDir(id), 'story.json'), JSON.stringify({ id, title: 'Synthetic', deletedAt: 1 }), 'utf8')
  }
  const input = id => ({ storyId: id, confirmedTitle: 'Synthetic', mode: 'story-and-native', capabilities: deletionCapabilities(ctx) })
  return { root, dataDir, service, ctx, calls, state, former, storyDir, createStory, input }
}

test('R2-L4-a 生产删除链（deletionHandlers.verify + deletion.js）删除并核验原生会话与故事', async t => {
  const f = deletionChainFixture(t, { sessions: ['native-1'], bindings: [{ sessionId: 'native-1', storyId: 'story-a' }] })
  f.createStory('story-a')
  const job = prepareDeletion(f.service, f.input('story-a'))
  assert.equal(job.status, 'prepared')
  assert.deepEqual(job.sessionIds, ['native-1'])
  assert.deepEqual(job.resources.map(resource => resource.kind), ['native-session', 'sekai-story'])
  const handlers = deletionHandlers(f.service)
  const result = await executeDeletion(f.service, job.id, handlers)
  assert.equal(result.status, 'completed')
  assert.deepEqual(f.calls.deleteSession, ['native-1'])
  assert.equal(f.state.sessions.has('native-1'), false)
  assert.deepEqual(f.calls.storyDelete, ['story-a'])
  assert.equal(existsSync(f.storyDir('story-a')), false)
  assert.ok(result.resources.every(resource => resource.done === true && resource.reconciled !== true), '首次执行应走实际删除+核验，不是对账')
  assert.equal(f.former.get('native-1'), 'story-a', '退休身份墓碑被保留且不阻止同一任务的核验')
  assert.deepEqual(deletionJobs(f.service).map(item => item.status), ['completed'])
})

test('R2-L4-b 故事清理副作用后崩溃：重试由生产 verify 以退休身份+绑定+目录核验对账，不重复破坏性操作', async t => {
  const f = deletionChainFixture(t, { sessions: ['native-b'], bindings: [{ sessionId: 'native-b', storyId: 'story-b' }] })
  f.createStory('story-b')
  const job = prepareDeletion(f.service, f.input('story-b'))
  const handlers = deletionHandlers(f.service)
  let destructiveStory = 0
  const crashing = {
    ...handlers,
    storyDelete: async (resource, jobArg) => {
      destructiveStory += 1
      await handlers.storyDelete(resource, jobArg)
      throw new Error('simulated crash after story purge')
    },
  }
  const first = await executeDeletion(f.service, job.id, crashing)
  assert.equal(first.status, 'failed-retryable')
  assert.equal(first.resources.find(resource => resource.kind === 'native-session').done, true)
  assert.equal(first.resources.find(resource => resource.kind === 'sekai-story').failureStage, 'handler')
  assert.equal(existsSync(f.storyDir('story-b')), false)
  assert.equal(f.former.get('native-b'), 'story-b')
  const retry = await executeDeletion(f.service, job.id, handlers)
  assert.equal(retry.status, 'completed')
  const storyResource = retry.resources.find(resource => resource.kind === 'sekai-story')
  assert.equal(storyResource.done, true)
  assert.equal(storyResource.reconciled, true, '仅可经生产 verify 对账补记完成')
  assert.equal(destructiveStory, 1, '对账不得重复执行破坏性故事清理')
  assert.deepEqual(f.calls.deleteSession, ['native-b'])
})

test('R2-L4-c 故事目录不存在不等于已删除：所选原生会话仍存在时生产 verify 拒绝并阻断破坏性操作', async t => {
  const f = deletionChainFixture(t, { sessions: ['native-c'], bindings: [{ sessionId: 'native-c', storyId: 'story-c' }] })
  f.createStory('story-c')
  const job = prepareDeletion(f.service, f.input('story-c'))
  const handlers = deletionHandlers(f.service)
  const first = await executeDeletion(f.service, job.id, { ...handlers, available: async () => false })
  assert.equal(first.status, 'failed-retryable')
  assert.deepEqual(f.calls.deleteSession, [])
  // 目录被外部移除，但所选原生会话仍真实存在
  rmSync(f.storyDir('story-c'), { recursive: true, force: true })
  const retry = await executeDeletion(f.service, job.id, handlers)
  assert.equal(retry.status, 'failed-retryable')
  assert.match(retry.error, /故事身份无法核验/)
  assert.deepEqual(f.calls.deleteSession, [], '未通过资源核验时不得执行任何破坏性操作')
  assert.deepEqual(f.calls.storyDelete, [])
  assert.equal(f.state.sessions.has('native-c'), true)
  assert.equal(f.former.get('native-c'), undefined)
})

test('R2-L4-d 退休身份不在已确认范围时，即使故事目录已消失也拒绝故事对账', async t => {
  const f = deletionChainFixture(t, { formerBindings: [['native-old', 'story-d']] })
  f.createStory('story-d')
  const job = prepareDeletion(f.service, f.input('story-d'))
  assert.deepEqual(job.sessionIds, [])
  const handlers = deletionHandlers(f.service)
  const crashing = {
    ...handlers,
    storyDelete: async (resource, jobArg) => {
      await handlers.storyDelete(resource, jobArg)
      throw new Error('simulated crash after story purge')
    },
  }
  const first = await executeDeletion(f.service, job.id, crashing)
  assert.equal(first.status, 'failed-retryable')
  assert.equal(existsSync(f.storyDir('story-d')), false)
  const retry = await executeDeletion(f.service, job.id, handlers)
  assert.equal(retry.status, 'failed-retryable')
  assert.match(retry.error, /未确认的退休会话身份/)
  assert.deepEqual(f.calls.storyDelete, ['story-d'], '对账失败不得再次执行故事清理')
  assert.deepEqual(f.calls.deleteSession, [])
  assert.equal(deletionJobs(f.service)[0].status, 'failed-retryable')
})

// ── 第 5 项：资料授权索引损坏不得被静默覆盖 ─────────────────────────────────

test('R2-L5-a 授权索引损坏时 authorize/save/读接口全部本地阻断，原始损坏字节保持不变', t => {
  const root = temp(t)
  const dataDir = join(root, 'data')
  const docsDir = join(root, 'docs')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(docsDir, { recursive: true })
  writeFileSync(join(docsDir, 'note.md'), '# 笔记\n钥匙在钟楼里。\n', 'utf8')
  const indexFile = join(dataDir, 'material-library.json')
  const corruptBytes = '{"schema":"sekai-material-library/1","roots":[{"id":"root-x"'
  writeFileSync(indexFile, corruptBytes, 'utf8')
  const lib = new MaterialLibrary(dataDir)
  assert.equal(lib.loadState, 'corrupt', '无法解析的索引必须标记 corrupt，而不是当成空索引')
  assert.ok(lib.loadError)
  const assertCorrupt = action => assert.throws(action, error => error.code === MATERIAL_LIBRARY_CORRUPT_CODE)
  assertCorrupt(() => lib.authorize(docsDir))
  assertCorrupt(() => lib.save())
  assertCorrupt(() => lib.status())
  assertCorrupt(() => lib.search({ query: '钥匙' }))
  assertCorrupt(() => lib.read('doc-unknown'))
  assertCorrupt(() => lib.candidates({ character: 'c1' }))
  assertCorrupt(() => lib.revoke('root-x'))
  assertCorrupt(() => lib.index())
  assertCorrupt(() => lib.associate(['doc-unknown']))
  assert.equal(readFileSync(indexFile, 'utf8'), corruptBytes, '损坏原文必须逐字节保留，不能被空索引覆盖')
  lib.reload()
  assert.equal(lib.loadState, 'corrupt')
  assertCorrupt(() => lib.authorize(docsDir))
  assert.equal(readFileSync(indexFile, 'utf8'), corruptBytes)
})

test('R2-L5-b 索引缺失可正常授权；有效索引可重载；schema 不符按损坏阻断且可人工修复恢复', t => {
  const root = temp(t)
  const dataDir = join(root, 'data')
  const docsDir = join(root, 'docs')
  mkdirSync(docsDir, { recursive: true })
  writeFileSync(join(docsDir, 'a.md'), '# a', 'utf8')
  const lib = new MaterialLibrary(dataDir)
  assert.equal(lib.loadState, 'absent')
  assert.deepEqual(lib.status(), { roots: [], documents: 0 })
  const record = lib.authorize(docsDir)
  assert.equal(record.enabled, true)
  assert.equal(lib.status().roots.length, 1)
  assert.equal(lib.status().documents, 1)
  const stored = JSON.parse(readFileSync(join(dataDir, 'material-library.json'), 'utf8'))
  assert.equal(stored.schema, 'sekai-material-library/1')
  assert.equal(stored.roots[0].path, record.path)
  const reloaded = new MaterialLibrary(dataDir)
  assert.equal(reloaded.loadState, 'ok')
  assert.equal(reloaded.status().documents, 1)
  // schema 不符 → 损坏，不得当成空索引覆盖
  const wrongSchema = JSON.stringify({ schema: 'other/1', roots: [], documents: [] })
  writeFileSync(join(dataDir, 'material-library.json'), wrongSchema, 'utf8')
  const broken = new MaterialLibrary(dataDir)
  assert.equal(broken.loadState, 'corrupt')
  assert.throws(() => broken.authorize(docsDir), error => error.code === MATERIAL_LIBRARY_CORRUPT_CODE)
  assert.equal(readFileSync(join(dataDir, 'material-library.json'), 'utf8'), wrongSchema)
  // 人工修复后 reload 恢复可用
  writeFileSync(join(dataDir, 'material-library.json'), JSON.stringify({ schema: 'sekai-material-library/1', roots: [], documents: [] }), 'utf8')
  broken.reload()
  assert.equal(broken.loadState, 'ok')
  assert.equal(broken.authorize(docsDir).enabled, true)
})

// ── 第 6 项：未通过 verifyPass 的批次不得影响覆盖水位/待整理窗口 ─────────────

test('R2-L6-a 正文被篡改（seal 未变）的批次不得推进 coveredSeq 或吞掉 pendingSemantic', async t => {
  const { service, story } = await serviceFixture(t)
  const dir = service.storyDir(story.id)
  appendEvent(dir, authorFactEntry(story.id))
  appendBoundTurn(story, dir, { seq: 2 })
  service.updateSemanticSettings(story.id, { enabled: true })
  appendPass(dir, { batchId: 'valid-a', status: 'ran', window: { fromSeq: 1, toSeq: 1 }, triggerKind: 'window', triggerDetail: 'r2-test', decisions: { accepted: [], rejected: [], diagnostics: [] } })
  appendPass(dir, { batchId: 'valid-b', status: 'ran', window: { fromSeq: 2, toSeq: 2 }, triggerKind: 'window', triggerDetail: 'r2-test', decisions: { accepted: [], rejected: [], diagnostics: [] } })
  assert.equal(coveredSeq(readPasses(dir)), 2, '有效批次应正常推进水位')
  assert.equal(service.semanticView(story.id).coveredSeq, 2)
  // 篡改 batch-b 正文，保留 seal
  const lines = readFileSync(join(dir, PASS_FILE), 'utf8').trimEnd().split('\n')
  const tampered = JSON.parse(lines[1])
  tampered.decisions = { accepted: [{ forged: true }], rejected: [], diagnostics: [] }
  lines[1] = JSON.stringify(tampered)
  writeFileSync(join(dir, PASS_FILE), lines.join('\n') + '\n', 'utf8')
  const passes = readPasses(dir)
  assert.equal(verifyPass(passes[1]).ok, false)
  assert.equal(coveredSeq(passes), 1, '未通过 verifyPass 的批次不得推进覆盖水位')
  assert.equal(service.semanticView(story.id).coveredSeq, 1, 'semanticView 水位必须与校验结果一致')
  const pending = service.knowledgeView(story.id).pendingSemantic
  assert.ok(pending, '未被有效批次覆盖的轮次仍是待整理窗口')
  assert.equal(pending.fromSeq, 2)
  assert.equal(pending.toSeq, 2)
  assert.deepEqual(service.semanticView(story.id).pending, pending)
})

test('R2-L6-b 无 seal 的伪造 ran 批次不得推进 coveredSeq 或 pendingSemantic', async t => {
  const { service, story } = await serviceFixture(t)
  const dir = service.storyDir(story.id)
  appendEvent(dir, authorFactEntry(story.id))
  appendBoundTurn(story, dir, { seq: 2 })
  service.updateSemanticSettings(story.id, { enabled: true })
  appendPass(dir, { batchId: 'valid-a', status: 'ran', window: { fromSeq: 1, toSeq: 1 }, triggerKind: 'window', triggerDetail: 'r2-test', decisions: { accepted: [], rejected: [], diagnostics: [] } })
  // 直接追加一条从未经 appendPass 盖章的伪造记录
  appendFileSync(join(dir, PASS_FILE), JSON.stringify({ version: PASS_VERSION, batchId: 'forged-raw', status: 'ran', window: { fromSeq: 1, toSeq: 2 }, decisions: { accepted: [], rejected: [], diagnostics: [] } }) + '\n', 'utf8')
  const passes = readPasses(dir)
  assert.equal(passes.length, 2)
  assert.equal(verifyPass(passes[1]).ok, false)
  assert.equal(coveredSeq(passes), 1, '未通过 verifyPass 的伪造批次不得推进覆盖水位')
  assert.equal(service.semanticView(story.id).coveredSeq, 1)
  const pending = service.knowledgeView(story.id).pendingSemantic
  assert.ok(pending, '伪造批次不得吞掉待整理窗口')
  assert.equal(pending.fromSeq, 2)
  assert.equal(pending.toSeq, 2)
})

// ── 第 7 项：派生知识不可读时后台语义任务不得以空知识启动 ───────────────────

function spySemanticCall(captured) {
  return async request => {
    captured.push(request)
    return { ok: false, status: 'spy-stop', error: 'spy-stop', provider: 'spy', model: 'spy' }
  }
}

test('R2-L7-a knowledge.json 缺失或损坏时，runScheduledPass 先重建再到期调用，Prompt 必须带出已有认知', async t => {
  for (const [label, damage] of [
    ['missing', dir => rmSync(join(dir, KNOWLEDGE_FILE))],
    ['corrupt', dir => writeFileSync(join(dir, KNOWLEDGE_FILE), '{ broken', 'utf8')],
  ]) {
    const { service, story } = await serviceFixture(t)
    const dir = service.storyDir(story.id)
    appendEvent(dir, authorFactEntry(story.id))
    const turn = appendBoundTurn(story, dir, { seq: 2 })
    service.updateSemanticSettings(story.id, { enabled: true })
    damage(dir)
    const captured = []
    service.semanticCall = spySemanticCall(captured)
    const result = await service.runScheduledPass({ storyId: story.id, storyDir: dir, windowEvents: [turn], triggerKind: 'window', triggerDetail: 'r2-legacy-' + label })
    assert.equal(result.status, 'failed', `${label}: 批次应到期并进入模型调用（假调用返回失败）`)
    assert.equal(captured.length, 1, `${label}: 必须调用模型一次`)
    assert.ok(captured[0].user.includes('【已有认知摘要】\n- 钥匙在钟楼里（c1已知）'), `${label}: Prompt 必须带出账本可推导的已有认知，不得以空知识启动`)
    const rebuilt = readKnowledge(dir)
    assert.ok(rebuilt && rebuilt.facts.some(fact => fact.proposition === FACT_PROPOSITION), `${label}: 派生缓存必须已重建落盘`)
  }
})

test('R2-L7-b 账本损坏或历史账本缺失时 runScheduledPass fail-closed，不调用模型也不改写证据', async t => {
  // 账本损坏：直接拒绝
  {
    const { service, story } = await serviceFixture(t)
    const dir = service.storyDir(story.id)
    appendEvent(dir, authorFactEntry(story.id))
    const turn = appendBoundTurn(story, dir, { seq: 2 })
    service.updateSemanticSettings(story.id, { enabled: true })
    const corruptLedger = '{"seq":1,"kind":"author"\n'
    writeFileSync(join(dir, LEDGER_FILE), corruptLedger, 'utf8')
    const captured = []
    service.semanticCall = spySemanticCall(captured)
    await assert.rejects(
      () => service.runScheduledPass({ storyId: story.id, storyDir: dir, windowEvents: [turn], triggerKind: 'window' }),
      error => error.code === LEDGER_CORRUPT_CODE,
      '账本损坏必须拒绝后台语义整理',
    )
    assert.equal(captured.length, 0, '账本损坏时不得调用模型')
    assert.equal(readFileSync(join(dir, LEDGER_FILE), 'utf8'), corruptLedger, '拒绝时不得改写损坏账本')
  }
  // 历史账本缺失：有 story.json ledgerSeq 痕迹，必须按历史缺失拒绝
  {
    const { service, story } = await serviceFixture(t)
    const dir = service.storyDir(story.id)
    appendEvent(dir, authorFactEntry(story.id))
    const turn = appendBoundTurn(story, dir, { seq: 2 })
    service.updateSemanticSettings(story.id, { enabled: true })
    service.writeStoryMeta(story.id, { ledgerSeq: 2 })
    rmSync(join(dir, LEDGER_FILE))
    const knowledgeBefore = readFileSync(join(dir, KNOWLEDGE_FILE), 'utf8')
    const captured = []
    service.semanticCall = spySemanticCall(captured)
    await assert.rejects(
      () => service.runScheduledPass({ storyId: story.id, storyDir: dir, windowEvents: [turn], triggerKind: 'window' }),
      error => error.code === LEDGER_HISTORY_MISSING_CODE && error.detail.evidence.includes('story.json#ledgerSeq'),
      '历史账本缺失时不得当成空历史继续后台整理',
    )
    assert.equal(captured.length, 0, '历史账本缺失时必须 fail-closed，不得调用模型')
    assert.equal(readFileSync(join(dir, KNOWLEDGE_FILE), 'utf8'), knowledgeBefore, '拒绝时不得用空历史重写派生缓存')
  }
})
