import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { activeEvents, deriveKnowledge } from '../store.js'
import { MemoryIndex, buildMemoryIndex, formatMemoryFrame, selectMemory, MEMORY_LIMIT } from '../memory.js'
import { classifyMemoryVisibility, memoryVisibilityContext } from '../memory-visibility.js'
import { appendPass } from '../semantic/pass.js'

const A = '北侧仓库的暗门密码是 4721'
const B = '南侧仓库的暗门密码是 6602'
const cards = [
  { id: 'alice', name: '爱丽' },
  { id: 'erlise', name: '爱丽丝' },
  { id: 'bob', name: '鲍勃' },
  { id: 'carol', name: '卡罗尔' },
]

function authorEvent({ id, seq, facts = [], effects = [], secretFrom = [], summary = '' }) {
  return {
    schema: 1, id, seq, storyId: 's', turnId: null, kind: 'author',
    storyTime: '', location: '', actors: [], summary, authorScope: '',
    facts, knowledgeEffects: effects, secretFrom,
    authority: 'author', derivation: 'author-edit', status: 'committed',
    supersedes: null, sourceProposal: null, evidence: { quote: summary },
    recordedAt: '2026-11-09T00:00:00.000Z',
  }
}

function turnEvent({ id, seq, quote }) {
  return {
    schema: 1, id, seq, storyId: 's', turnId: `t-${id}`, kind: 'turn',
    storyTime: '', location: '', actors: [], summary: '', authorScope: '',
    facts: [], knowledgeEffects: [], secretFrom: [],
    authority: 'prose', derivation: 'deterministic', status: 'committed',
    supersedes: null, sourceProposal: null,
    evidence: { quote, textChars: quote.length, textHash: `h-${id}` },
    recordedAt: '2026-11-09T00:00:00.000Z',
  }
}

function retractEvent({ id, seq, supersedes }) {
  return {
    schema: 1, id, seq, storyId: 's', turnId: null, kind: 'retract',
    storyTime: '', location: '', actors: [], summary: '', authorScope: '',
    facts: [], knowledgeEffects: [], secretFrom: [],
    authority: 'author', derivation: 'author-edit', status: 'committed',
    supersedes, sourceProposal: null, evidence: {},
    recordedAt: '2026-11-09T00:00:00.000Z',
  }
}

const factBase = (extra = []) => [
  authorEvent({
    id: 'e-1', seq: 1, facts: [{ proposition: A, watch: ['4721'] }],
    effects: [
      { who: 'alice', proposition: A, source: 'witnessed' },
      { who: 'bob', proposition: A, source: 'witnessed' },
    ],
    secretFrom: ['erlise', 'carol'], summary: '作者设定：北侧暗门。',
  }),
  authorEvent({
    id: 'e-2', seq: 2, facts: [{ proposition: B, watch: ['6602'] }],
    effects: [
      { who: 'erlise', proposition: B, source: 'witnessed' },
      { who: 'bob', proposition: B, source: 'witnessed' },
    ],
    secretFrom: ['carol'], summary: '作者设定：南侧暗门。',
  }),
  ...extra,
]

function heardPass({ dir, eventId, eventSeq, textHash, characterId, speakerId, speakerName, proposition, batchId }) {
  const accepted = [{
    characterId, speakerId, speakerName, proposition,
    start: 0, end: proposition.length, reception: 'full',
    recognizer: 'semantic-subagent/1', sourceTier: 'excerpt',
    textHash, eventId, eventSeq, sceneVersion: 1, batchId,
  }]
  return appendPass(dir, {
    storyId: 's', batchId, status: 'ran', window: { fromSeq: eventSeq, toSeq: eventSeq },
    decisions: { accepted, beliefs: [], undecided: [], rejected: [] }, counts: { accepted: 1 },
  })
}

function viewOf(events, viewpoint, query, { passes = [], cast = cards } = {}) {
  const knowledge = deriveKnowledge(events, { cards: cast, storyId: 's', lastSeq: events.at(-1)?.seq ?? 0, semanticPasses: passes })
  const docs = buildMemoryIndex({ events: activeEvents(events), knowledge, cast }).docs
  const visibility = memoryVisibilityContext({
    story: { viewpointCardId: viewpoint },
    scene: { present: cast.map(card => card.id) },
    cast,
  })
  const result = selectMemory(new MemoryIndex(docs), query, { visibility, budgetChars: 4000, limit: MEMORY_LIMIT })
  return { knowledge, docs, result, frame: formatMemoryFrame(result), visibility }
}

test('reported 多秘密 heard 文档：只知其一的视角不再经并集看到其余秘密', () => {
  const dir = mkdtempSync(join(tmpdir(), 'm6fr-t-b-'))
  const quote = `${A}，${B}。`
  const events = [...factBase(), turnEvent({ id: 'e-5', seq: 5, quote: `鲍勃说：「${quote}」` })]
  const pass = heardPass({
    dir, eventId: 'e-5', eventSeq: 5, textHash: 'h-e-5',
    characterId: 'erlise', speakerId: 'bob', speakerName: '鲍勃',
    proposition: quote, batchId: 'sp-5-5',
  })
  const alice = viewOf(events, 'alice', '暗门密码', { passes: [pass] })
  const heardDoc = alice.docs.find(doc => doc.kind === 'heard')
  assert.ok(heardDoc, '听闻文档应存在')
  assert.equal(heardDoc.visibilityKind, 'reported')
  assert.equal((heardDoc.factBindings ?? []).filter(item => !item.retracted).length, 2)
  const verdict = classifyMemoryVisibility(heardDoc, alice.visibility.audience, cards)
  assert.equal(verdict.verdict, 'redact')
  assert.equal(verdict.reason, 'viewpoint-not-entitled-to-restricted-fact')
  assert.ok(!alice.frame.includes('6602'), '爱丽帧不得含无权获知的 B 原文')

  // 全知者不受影响：鲍勃对两条事实都有获知记录。
  const bob = viewOf(events, 'bob', '暗门密码', { passes: [pass] })
  const bobVerdict = classifyMemoryVisibility(heardDoc, bob.visibility.audience, cards)
  assert.equal(bobVerdict.verdict, 'scope')

  // 被显式排除者不受影响：卡罗尔仍在 A 的 secretFrom 内。
  const carol = viewOf(events, 'carol', '暗门密码', { passes: [pass] })
  const carolVerdict = classifyMemoryVisibility(heardDoc, carol.visibility.audience, cards)
  assert.equal(carolVerdict.verdict, 'redact')
  assert.equal(carolVerdict.reason, 'viewpoint-character-excluded')
})

test('reported 混合 active 与已撤回事实：部分知情视角不再经并集看到撤回原文', () => {
  const dir = mkdtempSync(join(tmpdir(), 'm6fr-t-e-'))
  const quote = `${A}。${B}。`
  const events = [
    ...factBase(),
    turnEvent({ id: 'e-5', seq: 5, quote: `爱丽说：「${quote}」` }),
    retractEvent({ id: 'e-6', seq: 6, supersedes: 'e-2' }),
  ]
  const pass = heardPass({
    dir, eventId: 'e-5', eventSeq: 5, textHash: 'h-e-5',
    characterId: 'bob', speakerId: 'alice', speakerName: '爱丽',
    proposition: quote, batchId: 'sp-5-5',
  })
  const alice = viewOf(events, 'alice', '暗门 密码', { passes: [pass] })
  const heardDoc = alice.docs.find(doc => doc.kind === 'heard')
  const bindings = heardDoc?.factBindings ?? []
  assert.equal(bindings.filter(item => !item.retracted).length, 1)
  assert.equal(bindings.filter(item => item.retracted).length, 1)
  const verdict = classifyMemoryVisibility(heardDoc, alice.visibility.audience, cards)
  assert.equal(verdict.verdict, 'redact', '只知 A 的爱丽不得经听闻并集看到已撤回的 B')
  assert.ok(!alice.frame.includes('6602'))

  // 对 A 与 B 快照均知情者保留听闻记忆（不过度删除）。
  const bob = viewOf(events, 'bob', '暗门 密码', { passes: [pass] })
  const bobVerdict = classifyMemoryVisibility(heardDoc, bob.visibility.audience, cards)
  assert.equal(bobVerdict.verdict, 'scope')
})

test('speaker-audit：归属叙述的不确定措辞只归本引语，不跨引语借用', async () => {
  const { speakerAuditEvidence } = await import('../speaker-audit.js')
  const quoteA = A
  const quoteB = B
  // 不确定措辞放在鲍勃的归属分句（引语之外）；F-04/SE-08 起引语内容本身不再触发降级。
  const text = `鲍勃不确定地说：「${quoteA}。」爱丽随后说：「${quoteB}。」`
  const events = [
    ...factBase(),
    turnEvent({ id: 'e-5', seq: 5, quote: text }),
  ]
  const knowledge = deriveKnowledge(events, { cards, storyId: 's', lastSeq: 5 })
  const audit = speakerAuditEvidence({ text, knowledge, cast: cards, present: cards.map(card => card.name), playerCardId: null })
  events.at(-1).evidence.speakerAudit = audit
  const view = viewOf(events, 'carol', '暗门 密码')
  const doc = view.docs.find(item => item.evidenceId === 'e-5' && item.kind === 'event')
  const bindings = (doc?.factBindings ?? []).filter(item => !item.retracted)
  const bA = bindings.find(item => item.proposition === A)
  const bB = bindings.find(item => item.proposition === B)
  assert.ok(bA, 'A 应有绑定（归属叙述的“不确定”把该绑定标为主观）')
  assert.equal(bA.subjective, true, '归属分句里紧邻引语的“不确定”把该绑定标为主观')
  assert.ok(bB, 'B 应有绑定')
  assert.equal(bB.subjective, false, '归属叙述的“不确定”不得借用：爱丽的直接陈述不得被误标主观')
})

test('speaker-audit：引语内部的“我猜”不把无证据披露降为主观（F-04/SE-08）', async () => {
  const { auditSpeakerExposure } = await import('../speaker-audit.js')
  const knowledge = deriveKnowledge(factBase(), { cards, storyId: 's', lastSeq: 2 })
  const result = auditSpeakerExposure({
    text: '鲍勃说：“保险箱密码是 4721 吧，我猜的。”',
    knowledge: { facts: [{ id: 'k-0001', proposition: '保险箱密码是 4721', secretFrom: ['carol'], knownBy: [], watch: [] }] },
    cast: cards, present: cards.map(card => card.name), playerCardId: null,
  })
  const hit = result.findings.find(item => item.code === 'knowledge-boundary-unevidenced-claim')
  assert.ok(hit, '引语内的“我猜”不得把无获知证据的披露降为主观猜测')
  assert.equal(hit.level, 'warn')
  assert.equal(hit.certainty, 'no-evidence')
  assert.equal(result.findings.some(item => item.code === 'knowledge-boundary-hedged-claim'), false)
})
