import test from 'node:test'
import assert from 'node:assert/strict'
import { activeEvents, deriveKnowledge } from '../store.js'
import {
  MEMORY_LIMIT, MemoryIndex, buildMemoryIndex, formatMemoryFrame, selectMemory,
} from '../memory.js'
import { memoryVisibilityContext } from '../memory-visibility.js'
import { auditSpeakerExposure, speakerAuditEvidence } from '../speaker-audit.js'
import { stableFactId } from '../evidence-link.js'

const SECRET = '保险箱密码是 4721'
const KEY = '后备钥匙在花盆下'
const cards = [
  { id: 'alice', name: '爱丽' },
  { id: 'bob', name: '鲍勃' },
  { id: 'carol', name: '卡罗尔' },
  { id: 'player', name: '旅人' },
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

function retractRow({ id, seq, supersedes }) {
  return {
    schema: 1, id, seq, storyId: 's', turnId: null, kind: 'retract',
    storyTime: '', location: '', actors: [], summary: '', authorScope: '',
    facts: [], knowledgeEffects: [], secretFrom: [],
    authority: 'author', derivation: 'author-edit', status: 'committed',
    supersedes, sourceProposal: null, evidence: { reason: 'test-retract' },
    recordedAt: '2026-11-09T00:00:00.000Z',
  }
}

function knowledgeOf(events) {
  return deriveKnowledge(events, { cards, storyId: 's', lastSeq: events.at(-1)?.seq ?? 0 })
}

function indexOf(events, knowledge, { playerCardId = null } = {}) {
  return buildMemoryIndex({ events: activeEvents(events), knowledge, cast: cards, playerCardId })
}

function frameFor(events, knowledge, viewpoint, query = '保险箱密码', options = {}) {
  const built = indexOf(events, knowledge, options)
  const visibility = memoryVisibilityContext({
    story: { viewpointCardId: viewpoint },
    scene: { present: cards.map(card => card.id) },
    cast: cards,
  })
  const result = selectMemory(new MemoryIndex(built.docs), query, {
    visibility, budgetChars: 2400, limit: MEMORY_LIMIT,
  })
  return { built, visibility, result, frame: formatMemoryFrame(result) }
}

function auditOf(text, knowledge) {
  return {
    text,
    knowledge,
    cast: cards,
    present: cards.map(card => card.id),
    aliases: [],
    playerCardId: null,
  }
}

test('A 撤回作者事实：旧对白保留为历史，但不再具有当前事实权威', () => {
  const events = [
    authorEvent({
      id: 'e-1', seq: 1, facts: [{ proposition: SECRET }],
      effects: [{ who: 'alice', proposition: SECRET, source: 'witnessed', confidence: 'explicit' }],
      secretFrom: ['bob'],
    }),
    turnEvent({ id: 'e-2', seq: 2, quote: `爱丽低声说：「${SECRET}，先别告诉别人。」` }),
    retractRow({ id: 'e-3', seq: 3, supersedes: 'e-1' }),
  ]
  const knowledge = knowledgeOf(events)
  assert.deepEqual(knowledge.facts, [])
  assert.equal(knowledge.retractedFacts.length, 1)
  assert.equal(knowledge.retractedFacts[0].stableId, stableFactId(SECRET))
  assert.deepEqual(knowledge.retractedFacts[0].secretFrom, ['bob'])

  const { built, result, frame } = frameFor(events, knowledge, 'alice')
  const doc = built.docs.find(item => String(item.text).includes('4721'))
  assert.ok(doc, '旧对白必须留在索引里，作为历史记录')
  assert.equal(doc.lifecycle?.status, 'source-retracted')
  assert.equal(doc.lifecycle?.stableId, stableFactId(SECRET))
  assert.deepEqual(doc.secretFrom, ['bob'], '撤回后用撤回前的限知快照约束旧正文')
  assert.equal(result.hits.length, 0, '撤回的事实不得再以当前权威注入')
  assert.ok(result.excluded.some(item => item.reason === 'source-retracted-current-authority'))
  assert.ok(!frame.includes('4721'))
})

test('B 已撤回事实不能经 BM25 普通正文召回重新取得权威', () => {
  const events = [
    authorEvent({
      id: 'e-1', seq: 1, facts: [{ proposition: SECRET }],
      effects: [{ who: 'alice', proposition: SECRET, source: 'witnessed' }], secretFrom: ['bob'],
    }),
    turnEvent({ id: 'e-2', seq: 2, quote: `爱丽说：「${SECRET}。」` }),
    retractRow({ id: 'e-3', seq: 3, supersedes: 'e-1' }),
  ]
  const knowledge = knowledgeOf(events)
  const { built, result } = frameFor(events, knowledge, 'alice', '4721 爱丽 保险箱密码')
  assert.ok(built.docs.some(item => String(item.text).includes('4721')), 'BM25 索引仍保留旧正文')
  assert.equal(result.hits.length, 0)
  assert.ok(result.excluded.some(item =>
    item.reason === 'source-retracted-current-authority' && item.id.startsWith('e-2')))
})

test('C NPC 过去说错的信息：历史可追溯，但不升级为世界事实', () => {
  const text = '卡罗尔说：「保险箱密码是 9999。」'
  const events = [turnEvent({ id: 'e-1', seq: 1, quote: text })]
  const knowledge = knowledgeOf(events)
  assert.deepEqual(knowledge.facts, [], '普通对白不能生成世界事实')
  const built = indexOf(events, knowledge)
  assert.ok(built.docs.some(item => String(item.text).includes('9999')), '错误说法仍作为历史正文保留')
  const { result } = frameFor(events, knowledge, 'alice', '保险箱密码 9999')
  assert.ok(!result.hits.some(hit => /作者确认/.test(hit.text)), '不得升级为作者确认的事实')
})

test('D 合法知情者透露秘密：审计为 info，记忆权限按已知者展开', () => {
  const text = `爱丽说：「${SECRET}，你们记一下。」`
  const events = [
    authorEvent({
      id: 'e-1', seq: 1, facts: [{ proposition: SECRET }],
      effects: [{ who: 'alice', proposition: SECRET, source: 'witnessed' }], secretFrom: ['carol'],
    }),
    turnEvent({ id: 'e-2', seq: 2, quote: text }),
    authorEvent({
      id: 'e-3', seq: 3, facts: [],
      effects: [{ who: 'bob', proposition: SECRET, source: 'told' }], secretFrom: [],
    }),
  ]
  const knowledge = knowledgeOf(events)
  const audit = auditSpeakerExposure(auditOf(text, knowledge))
  assert.ok(audit.findings.some(finding =>
    finding.code === 'knowledge-boundary-entitled-disclosure' && finding.level === 'info'))
  assert.equal(audit.findings.filter(finding => finding.level === 'warn').length, 0)
  const { result, frame } = frameFor(events, knowledge, 'bob')
  assert.ok(result.hits.length > 0)
  assert.ok(frame.includes('4721'))
  assert.ok(/限知/.test(frame), '秘密仍受限，知情视角也要带限知契约')
})

test('E 不知情者准确说出秘密：审计告警，记忆按视角隐去且不伪造关联', () => {
  const text = `鲍勃说：「${SECRET}。」`
  const events = [
    authorEvent({
      id: 'e-1', seq: 1, facts: [{ proposition: SECRET }],
      effects: [{ who: 'alice', proposition: SECRET, source: 'witnessed' }], secretFrom: ['bob'],
    }),
    turnEvent({ id: 'e-2', seq: 2, quote: text }),
  ]
  const knowledge = knowledgeOf(events)
  const audit = auditSpeakerExposure(auditOf(text, knowledge))
  assert.ok(audit.findings.some(finding =>
    finding.code === 'knowledge-boundary-nonknower-speaks' && finding.level === 'warn'))
  const evidence = speakerAuditEvidence(auditOf(text, knowledge))
  assert.ok(evidence.refs.some(ref => ref.stableId === stableFactId(SECRET)))

  events[1].evidence.speakerAudit = evidence
  const { built, result, frame } = frameFor(events, knowledge, 'bob')
  const doc = built.docs.find(item => item.evidenceId === 'e-2' && item.kind !== 'author')
  assert.deepEqual(doc.secretFrom, ['bob'])
  assert.equal(doc.factBindings?.find(binding => binding.stableId === stableFactId(SECRET))?.basis, 'speaker-audit')
  assert.equal(result.hits.length, 0)
  assert.ok(result.excluded.some(item => item.reason === 'secret-redacted-for-viewpoint'))
  assert.ok(!frame.includes('4721'))
})

test('F C2 改写句：有 watch 明确关联则继承权限；仅片段命中时记录 undetermined 并 fail-closed', () => {
  const rewrite = '鲍勃说：「这箱子用 4721 就能开。」'
  const watched = [
    authorEvent({
      id: 'e-1', seq: 1, facts: [{ proposition: SECRET, watch: ['4721'] }],
      effects: [{ who: 'alice', proposition: SECRET, source: 'witnessed' }], secretFrom: ['bob'],
    }),
    turnEvent({ id: 'e-2', seq: 2, quote: rewrite }),
  ]
  const watchedKnowledge = knowledgeOf(watched)
  const watchedFrame = frameFor(watched, watchedKnowledge, 'bob', '4721', { playerCardId: 'player' })
  const watchedDoc = watchedFrame.built.docs.find(item => item.evidenceId === 'e-2' && item.kind !== 'author')
  assert.deepEqual(watchedDoc.secretFrom, ['bob'], 'watch 是作者给出的可靠关联')
  assert.equal(watchedDoc.factBindings?.[0]?.basis, 'watch')
  assert.ok(!watchedFrame.frame.includes('4721'))
  const entitledFrame = frameFor(watched, watchedKnowledge, 'alice', '4721', { playerCardId: 'player' })
  assert.ok(entitledFrame.frame.includes('4721'))
  assert.ok(/限知/.test(entitledFrame.frame), '知情视角仍需限知契约')

  const unwatched = [
    authorEvent({
      id: 'e-1', seq: 1, facts: [{ proposition: SECRET }],
      effects: [{ who: 'alice', proposition: SECRET, source: 'witnessed' }], secretFrom: ['bob'],
    }),
    turnEvent({ id: 'e-2', seq: 2, quote: rewrite }),
  ]
  const unwatchedKnowledge = knowledgeOf(unwatched)
  const unwatchedFrame = frameFor(unwatched, unwatchedKnowledge, 'bob', '4721', { playerCardId: 'player' })
  const unwatchedDoc = unwatchedFrame.built.docs.find(item => item.evidenceId === 'e-2' && item.kind !== 'author')
  assert.equal(unwatchedDoc.secretFrom, undefined, '仅数字片段不得伪造事实绑定')
  assert.equal(unwatchedDoc.bindingUndetermined?.[0]?.reason, 'fragment-only-match')
  assert.equal(unwatchedFrame.result.hits.length, 0, '关联未决不得注入共享帧')
  assert.ok(!unwatchedFrame.frame.includes('4721'), '未决秘密正文不得外显')
  assert.ok(unwatchedFrame.result.excluded.some(item =>
    item.id === 'e-2' && item.reason === 'visibility-undetermined' && item.detail === 'binding-undetermined'))
  assert.ok(unwatchedFrame.result.evidence?.undetermined?.some(item =>
    item.reason === 'fragment-only-match' && item.factId === 'k-0001'))
})

test('G 主观猜测：审计保留为 info，记忆保留为主观表述，不升级也不静默删除', () => {
  // Phase03 F-04/SE-08：引语内的“我猜”不再触发主观降级，改由归属叙述（引语外）的“不确定”限定；
  // 本用例继续覆盖“审计保留为 info、记忆保留为主观表述”的既有链路。
  const text = `鲍勃不确定地低声说：「我猜${SECRET}。」`
  const events = [
    authorEvent({
      id: 'e-1', seq: 1, facts: [{ proposition: SECRET }],
      effects: [{ who: 'alice', proposition: SECRET, source: 'witnessed' }], secretFrom: ['bob'],
    }),
    turnEvent({ id: 'e-2', seq: 2, quote: text }),
  ]
  const knowledge = knowledgeOf(events)
  const audit = auditSpeakerExposure(auditOf(text, knowledge))
  const hedged = audit.findings.find(finding => finding.code === 'knowledge-boundary-hedged-claim')
  assert.equal(hedged?.level, 'info')
  assert.equal(knowledge.facts[0].secretFrom.includes('bob'), true)
  assert.equal(knowledge.facts[0].knownBy.some(entry => entry.cardId === 'bob'), false)

  events[1].evidence.speakerAudit = speakerAuditEvidence(auditOf(text, knowledge))
  const { built, frame } = frameFor(events, knowledge, 'bob')
  const doc = built.docs.find(item => item.evidenceId === 'e-2' && item.kind !== 'author')
  assert.equal(doc.visibilityKind, 'subjective')
  assert.ok(frame.includes('4721'), '猜测属于角色自己的主观记忆，不能被悄悄删掉')
  assert.ok(/主观/.test(frame))
  assert.ok(/限知/.test(frame))
})

test('G2 撒谎式主张：只作待核实告警，不生成新的世界事实', () => {
  const text = `鲍勃说：「我早就知道${SECRET}。」`
  const events = [
    authorEvent({
      id: 'e-1', seq: 1, facts: [{ proposition: SECRET }],
      effects: [{ who: 'alice', proposition: SECRET, source: 'witnessed' }], secretFrom: ['bob'],
    }),
    turnEvent({ id: 'e-2', seq: 2, quote: text }),
  ]
  const knowledge = knowledgeOf(events)
  assert.equal(knowledge.facts.length, 1)
  const audit = auditSpeakerExposure(auditOf(text, knowledge))
  const claim = audit.findings.find(finding => finding.code === 'knowledge-boundary-nonknower-speaks')
  assert.equal(claim?.certainty, 'claims-knowledge-without-record')
  assert.deepEqual(knowledge.facts[0].knownBy.map(entry => entry.cardId), ['alice'])
})

test('H 多事实、多撤回、多视角与冷恢复：稳定 ID 不错配', () => {
  const events = [
    authorEvent({
      id: 'e-1', seq: 1,
      facts: [{ proposition: SECRET }, { proposition: KEY, watch: ['花盆'] }],
      effects: [
        { who: 'alice', proposition: SECRET, source: 'witnessed' },
        { who: 'alice', proposition: KEY, source: 'witnessed' },
      ],
      secretFrom: ['bob'],
    }),
    turnEvent({ id: 'e-2', seq: 2, quote: `爱丽说：「${SECRET}。」` }),
    turnEvent({ id: 'e-3', seq: 3, quote: `爱丽说：「${KEY}。」` }),
    retractRow({ id: 'e-4', seq: 4, supersedes: 'e-1' }),
  ]
  const knowledge = knowledgeOf(events)
  assert.equal(knowledge.retractedFacts.length, 2)
  const ids = knowledge.retractedFacts.map(fact => fact.stableId).sort()
  assert.deepEqual(ids, [stableFactId(SECRET), stableFactId(KEY)].sort())

  const { built, result } = frameFor(events, knowledge, 'alice', '4721 花盆 爱丽')
  const secretDoc = built.docs.find(item => String(item.text).includes('4721'))
  const keyDoc = built.docs.find(item => String(item.text).includes('花盆'))
  assert.equal(secretDoc.lifecycle?.stableId, stableFactId(SECRET))
  assert.equal(keyDoc.lifecycle?.stableId, stableFactId(KEY))
  assert.notEqual(secretDoc.lifecycle?.stableId, keyDoc.lifecycle?.stableId)
  assert.equal(result.hits.length, 0)
  assert.ok(result.excluded.some(item => item.id.startsWith('e-2')))
  assert.ok(result.excluded.some(item => item.id.startsWith('e-3')))

  const cold = knowledgeOf(JSON.parse(JSON.stringify(events)))
  const coldBuilt = indexOf(JSON.parse(JSON.stringify(events)), cold)
  const coldSecret = coldBuilt.docs.find(item => String(item.text).includes('4721'))
  assert.equal(coldSecret.lifecycle?.stableId, secretDoc.lifecycle?.stableId)
  assert.equal(cold.retractedFacts.length, 2)
})

test('I 旧账本与旧知识：无审计字段时正常读取，不因新增元数据崩溃', () => {
  const legacyTurn = turnEvent({ id: 'e-1', seq: 1, quote: '爱丽说：「保险箱密码是 4721。」' })
  delete legacyTurn.evidence.speakerAudit
  const events = [
    authorEvent({
      id: 'e-0', seq: 0, facts: [{ proposition: SECRET }],
      effects: [{ who: 'alice', proposition: SECRET, source: 'witnessed' }], secretFrom: ['bob'],
    }),
    legacyTurn,
  ]
  const knowledge = knowledgeOf(events)
  const built = indexOf(events, knowledge)
  assert.ok(built.docs.length > 0)
  assert.ok(built.docs.every(doc => doc.auditStableIds === undefined))
  const visibility = memoryVisibilityContext({
    story: { viewpointCardId: 'alice' }, scene: { present: ['alice', 'bob'] }, cast: cards,
  })
  const result = selectMemory(new MemoryIndex(built.docs), '保险箱密码', { visibility, budgetChars: 900 })
  assert.ok(result.hits.length > 0)

  // 旧调用方直接传 {facts}，没有 retractedFacts / retractionDiagnostics。
  const legacyKnowledge = {
    facts: [{
      id: 'k-0001', proposition: SECRET, truth: 'world', knownBy: [], secretFrom: ['bob'], watch: [],
    }],
  }
  const legacyBuilt = buildMemoryIndex({ events, knowledge: legacyKnowledge, cast: cards })
  assert.ok(legacyBuilt.docs.length > 0)
})