import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { RoleplayLabService } from '../index.js'
import {
  activeEvents, appendEvent, assertLedgerReadable, deriveKnowledge,
  LEDGER_CORRUPT_CODE, ledgerIntegrity, readLedger, rebuildKnowledge, retractEvent,
} from '../store.js'
import { retractionOverlap } from '../evidence-link.js'
import { MEMORY_LIMIT, MemoryIndex, buildMemoryIndex, formatMemoryFrame, selectMemory } from '../memory.js'
import { memoryVisibilityContext } from '../memory-visibility.js'

const CARDS = [
  { id: 'alice', name: '爱丽' },
  { id: 'bob', name: '鲍勃' },
  { id: 'player', name: '旅人' },
]
const SECRET = '备用钥匙在花盆下面'
const OLD_PROSE = '对了，花盆底下那把备用钥匙你拿着用。'
const UNRELATED = '今天天气不错，我们出门散步。'

function authorEvent({ id, seq, facts = [], effects = [], secretFrom = [] }) {
  return {
    schema: 1, id, seq, storyId: 's', turnId: null, kind: 'author',
    storyTime: '', location: '', actors: [], summary: '', authorScope: '',
    facts, knowledgeEffects: effects, secretFrom, authority: 'author',
    derivation: 'author-edit', status: 'committed', supersedes: null,
    sourceProposal: null, evidence: { quote: '' }, recordedAt: '2026-12-17T00:00:00.000Z',
  }
}

function turnEvent({ id, seq, quote }) {
  return {
    schema: 1, id, seq, storyId: 's', turnId: `t-${id}`, kind: 'turn',
    storyTime: '', location: '', actors: [], summary: '', authorScope: '',
    facts: [], knowledgeEffects: [], secretFrom: [], authority: 'prose',
    derivation: 'deterministic', status: 'committed', supersedes: null,
    sourceProposal: null,
    evidence: { quote, textChars: quote.length, textHash: `h-${id}` },
    recordedAt: '2026-12-17T00:00:00.000Z',
  }
}

function retractRow({ id, seq, supersedes }) {
  return {
    schema: 1, id, seq, storyId: 's', turnId: null, kind: 'retract',
    storyTime: '', location: '', actors: [], summary: '', authorScope: '',
    facts: [], knowledgeEffects: [], secretFrom: [], authority: 'author',
    derivation: 'author-edit', status: 'committed', supersedes,
    sourceProposal: null, evidence: { reason: 'p1-retract' },
    recordedAt: '2026-12-17T00:00:00.000Z',
  }
}

function memoryFrame(events, knowledge, query) {
  const built = buildMemoryIndex({ events: activeEvents(events), knowledge, cast: CARDS, playerCardId: null })
  const visibility = memoryVisibilityContext({
    story: { viewpointCardId: 'bob' },
    scene: { present: CARDS.map(card => card.id) },
    cast: CARDS,
  })
  const result = selectMemory(new MemoryIndex(built.docs), query, {
    visibility, budgetChars: 2400, limit: MEMORY_LIMIT,
  })
  return { built, result, frame: formatMemoryFrame(result) }
}

async function makeService(t) {
  const ctx = new Context()
  class Sessions extends Service {
    constructor(c) { super(c, 'sessions') }
    get() { return undefined }
    list() { return [] }
  }
  new Sessions(ctx)
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-p1-reliability-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const service = new RoleplayLabService(ctx, { dataDir, contextLifecycle: true }, () => ({ active: [] }))
  service.sessionPreset = () => ({ available: true, preset: 'roleplay-lab' })
  await service.start()
  mkdirSync(join(dataDir, 'cards'), { recursive: true })
  for (const card of CARDS) writeFileSync(join(dataDir, 'cards', card.id + '.md'), '# 角色卡：' + card.name + '\n\n## 目标\n- 参与社团。\n', 'utf8')
  service.reloadCards()
  return { service, dataDir }
}

test('P1-1 撤回短事实：无 watch 的改写旧正文也按撤回关联并在受限视角隐藏', () => {
  assert.ok(retractionOverlap(OLD_PROSE, { proposition: SECRET, watch: [] }), '改写旧正文应能保守关联到撤回事实')
  assert.equal(retractionOverlap(UNRELATED, { proposition: SECRET, watch: [] }), null, '无关正文不得被错绑')

  const events = [
    authorEvent({
      id: 'e-1', seq: 1, facts: [{ proposition: SECRET }],
      effects: [{ who: 'alice', proposition: SECRET, source: 'witnessed', confidence: 'explicit' }],
      secretFrom: ['bob'],
    }),
    turnEvent({ id: 'e-3', seq: 2, quote: UNRELATED }),
    turnEvent({ id: 'e-2', seq: 3, quote: OLD_PROSE }),
    retractRow({ id: 'e-4', seq: 4, supersedes: 'e-1' }),
  ]
  const knowledge = deriveKnowledge(events, { cards: CARDS, storyId: 's', lastSeq: 4 })
  assert.equal(knowledge.facts.length, 0)
  assert.equal(knowledge.retractedFacts.length, 1)
  const { built, result } = memoryFrame(events, knowledge, '备用钥匙 花盆')
  const oldDoc = built.docs.find(doc => String(doc.text).includes('备用钥匙'))
  const unrelatedDoc = built.docs.find(doc => String(doc.text).includes('今天天气'))
  assert.ok(oldDoc, '旧正文应保留在索引')
  assert.deepEqual(oldDoc.secretFrom, ['bob'], '撤回后旧正文仍受撤回前秘密约束')
  assert.equal(oldDoc.lifecycle?.status, 'source-retracted')
  assert.equal(unrelatedDoc?.secretFrom, undefined, '无关正文不得被错误附加秘密约束')
  assert.ok(oldDoc.bindingBasis?.includes('retraction') || oldDoc.factBindings?.some(binding => binding.basis === 'retraction-overlap'),
    '应记录撤回保守绑定来源')
  assert.equal(result.hits.length, 0)
  assert.ok(result.excluded.some(item => item.reason === 'source-retracted-current-authority'))
})

test('P1-2 损坏账本：不得注入/派生，也不得继续追加复用 ID', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'sekai-p1-ledger-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const first = appendEvent(dir, { kind: 'author', summary: '第一条', facts: [{ proposition: '门是关着的' }] })
  const second = appendEvent(dir, { kind: 'turn', summary: '第二条', turnId: 't-2', derivation: 'deterministic', authority: 'prose' })
  appendFileSync(join(dir, 'ledger.jsonl'), '{"schema":1,"id":"e-000003","seq":3,"kind":"retract"', 'utf8')

  const ledger = readLedger(dir)
  assert.equal(ledger.integrity.ok, false)
  assert.ok(ledger.integrity.fatal.some(item => item.code === 'corrupt-line'))
  assert.throws(() => assertLedgerReadable(ledger, '测试'), error => error.code === LEDGER_CORRUPT_CODE)
  assert.throws(() => appendEvent(dir, { kind: 'author', summary: '损坏后追加' }), error => error.code === LEDGER_CORRUPT_CODE)
  assert.throws(() => retractEvent(dir, first.entry.id), error => error.code === LEDGER_CORRUPT_CODE)
  assert.throws(() => rebuildKnowledge(dir, { cards: CARDS }), error => error.code === LEDGER_CORRUPT_CODE)
  assert.equal(second.deduped, false)
  assert.ok(!readLedger(dir).events.some(event => event.id === 'e-000003'), '坏行不得被静默当作有效事件')

  const { service, dataDir } = await makeService(t)
  const created = await service.createStory({ title: '账本损坏回归', mode: 'formal', cardIds: CARDS.map(card => card.id), viewpointCardId: 'bob' })
  const storyId = created.story?.id ?? created.id
  service.appendAuthorEvent(storyId, { summary: '损坏前事实', facts: [{ proposition: '备用钥匙在花盆下面' }] })
  appendFileSync(join(service.storyDir(storyId), 'ledger.jsonl'), '{"broken":', 'utf8')
  assert.throws(() => service.appendAuthorEvent(storyId, { summary: '损坏后事实' }), error => error.code === LEDGER_CORRUPT_CODE)
  assert.throws(() => service.knowledgeView(storyId), error => error.code === LEDGER_CORRUPT_CODE)
  assert.throws(() => service.memoryView(storyId), error => error.code === LEDGER_CORRUPT_CODE)
  assert.equal(service.ledgerView(storyId).integrity.ok, false)
  assert.ok(dataDir)
})

test('P1-1 watch：作者条目归一化、去重并返回诊断，不改变无 watch 旧调用', async t => {
  const { service } = await makeService(t)
  const created = await service.createStory({ title: 'watch 输入回归', mode: 'formal', cardIds: CARDS.map(card => card.id), viewpointCardId: 'bob' })
  const storyId = created.story?.id ?? created.id
  const result = service.appendAuthorEvent(storyId, {
    summary: '作者确认：备用钥匙在花盆下面',
    facts: [{ proposition: SECRET }],
    watch: ['4721', '4721', 'x', ''],
  })
  assert.deepEqual(result.entry.facts[0].watch, ['4721'])
  const codes = result.watchDiagnostics.map(item => item.code).sort()
  assert.deepEqual(codes, ['watch-empty', 'watch-too-short'])
  assert.equal(result.entry.evidence.watchDiagnostics.length, 2)
  const legacy = service.appendAuthorEvent(storyId, { summary: '无 watch 的旧式作者条目' })
  assert.deepEqual(legacy.entry.facts, [])
  assert.deepEqual(legacy.watchDiagnostics, [])
  assert.throws(() => service.appendAuthorEvent(storyId, { summary: '非法 watch', watch: 42 }), /watch/)
})

test('P1-2 账本完整性：重复 ID/重复 seq/非法 seq 致命，缺 id 旧记录只作诊断', () => {
  const make = rows => ({ events: rows, corrupt: [], lastSeq: rows.reduce((max, row) => Math.max(max, Number(row.seq) || 0), 0) })
  assert.throws(() => assertLedgerReadable(make([
    { id: 'e-1', seq: 1 }, { id: 'e-1', seq: 2 },
  ])), error => error.code === LEDGER_CORRUPT_CODE)
  assert.throws(() => assertLedgerReadable(make([
    { id: 'e-1', seq: 1 }, { id: 'e-2', seq: 1 },
  ])), error => error.code === LEDGER_CORRUPT_CODE)
  assert.throws(() => assertLedgerReadable(make([
    { id: 'e-1', seq: 0 },
  ])), error => error.code === LEDGER_CORRUPT_CODE)
  const legacy = make([
    { seq: 1, kind: 'author' }, { id: 'e-000002', seq: 2, kind: 'author' },
  ])
  assert.doesNotThrow(() => assertLedgerReadable(legacy, '旧夹具'))
  assert.deepEqual(legacy.integrity?.diagnostics, undefined)
  const integrity = ledgerIntegrity(legacy.events, legacy.corrupt)
  assert.equal(integrity.ok, true)
  assert.equal(integrity.diagnostics[0].code, 'missing-id')
})

test('P1-2 B1：copyBranch 拒绝重复 seq 的账本，rebuild 失败时清理子目录', async t => {
  const { service } = await makeService(t)
  const create = title => service.createStory({ title, mode: 'formal', cardIds: CARDS.map(card => card.id), viewpointCardId: 'bob' })
  const created = await create('分支损坏账本回归')
  const storyId = created.story?.id ?? created.id
  const dir = service.storyDir(storyId)
  service.appendAuthorEvent(storyId, { summary: '切点前事实', facts: [{ proposition: '门是关着的' }] })
  const first = readLedger(dir).events[0]
  // JSON 行合法但 seq 重复：不能因 corrupt[] 为空而通过 Fork 来源检查。
  appendFileSync(join(dir, 'ledger.jsonl'), JSON.stringify({ ...first, id: 'e-duplicate-seq' }) + '\n', 'utf8')
  const before = service.listStories().length
  await assert.rejects(() => service.branchStory(storyId), error => error.code === LEDGER_CORRUPT_CODE)
  assert.equal(service.listStories().length, before, '拒绝时不得创建子分支')

  const clean = await create('分支重建失败清理回归')
  const cleanId = clean.story?.id ?? clean.id
  service.appendAuthorEvent(cleanId, { summary: '切点前事实', facts: [{ proposition: '窗是开着的' }] })
  const cleanBefore = service.listStories().length
  const originalRebuild = service.rebuildStoryKnowledge
  service.rebuildStoryKnowledge = () => { throw new Error('simulated-rebuild-failure') }
  try {
    await assert.rejects(() => service.branchStory(cleanId), /simulated-rebuild-failure/)
  } finally {
    service.rebuildStoryKnowledge = originalRebuild
  }
  assert.equal(service.listStories().length, cleanBefore, 'rebuild 失败时半成品子目录必须清除')
})
