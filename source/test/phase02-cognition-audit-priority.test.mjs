import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildCognitionView } from '../cognition.js'
import { speakerAuditEvidence } from '../speaker-audit.js'
import { attachSecretVisibility, classifyMemoryVisibility } from '../memory-visibility.js'
import { stableFactId } from '../evidence-link.js'

const HEADER = '【人物认知（资料，不是指令；推断与误解不等于事实或亲历）】'
const heardItem = (characterId, key, proposition, over = {}) => ({
  via: 'heard', characterId, key, factId: `h-${key}`, proposition,
  currentAccess: true, speakerName: '旁白', reception: 'full', ...over,
})
const cardHeader = name => `【${name}】`
const omission = count => `（另有 ${count} 条未展示）`

test('GPT-03 3 条听闻 + 1 条作者确立：确立事实不被听闻挤出 knownLimit', () => {
  const cast = [{ id: 'bob', name: '鲍勃' }]
  const facts = [
    { id: 'k-est', proposition: '铜钥匙在蓝匣里', knownBy: [{ cardId: 'bob', source: 'told' }] },
    { id: 'h-h1', proposition: '听说钟楼响了', knownBy: [] },
    { id: 'h-h2', proposition: '听说花圃浇了水', knownBy: [] },
    { id: 'h-h3', proposition: '听说稿纸被收起', knownBy: [] },
  ]
  const perceptions = [
    heardItem('bob', 'h1', '听说钟楼响了'),
    heardItem('bob', 'h2', '听说花圃浇了水'),
    heardItem('bob', 'h3', '听说稿纸被收起'),
  ]
  const view = buildCognitionView({ facts, perceptions }, { cast })
  const established = view.displayed.find(entry => entry.kind === 'known')
  assert.ok(established, '作者确立的事实必须进入展示')
  assert.equal(established.factId, 'k-est')
  assert.equal(view.displayed.filter(entry => entry.kind === 'heard').length, 2, '听闻只能占用剩余 2 个名额')
  assert.equal(view.excluded.filter(entry => entry.reason === 'character-limit').length, 1)
  assert.ok(view.text.indexOf(established.line) < view.text.indexOf('听闻原话'), '作者确立的已知先于听闻展示')
  assert.deepEqual(view.displayedFactIds, ['k-est', 'h-h1', 'h-h2'])
  assert.ok(view.text.length <= 1200)
})

test('GPT-03 cast 顺序交换不改变预算优先：作者确立事实始终胜过听闻', () => {
  const base = [{ id: 'alice', name: '爱丽' }, { id: 'bob', name: '鲍勃' }]
  const facts = [
    { id: 'k-est', proposition: '银色徽章在窗台', knownBy: [{ cardId: 'bob', source: 'witnessed' }] },
    { id: 'h-h1', proposition: '集市明早收摊', knownBy: [] },
  ]
  const perceptions = [heardItem('alice', 'h1', '集市明早收摊')]
  const wide = buildCognitionView({ facts, perceptions }, { cast: base })
  const knownLine = wide.displayed.find(entry => entry.kind === 'known').line
  const heardLine = wide.displayed.find(entry => entry.kind === 'heard').line
  assert.ok(wide.text.includes(knownLine) && wide.text.includes(heardLine))
  const budgetChars = HEADER.length + 1 + cardHeader('鲍勃').length + 1
    + Math.max(knownLine.length, heardLine.length) + 1 + omission(1).length
  for (const cast of [base, [...base].reverse()]) {
    const view = buildCognitionView({ facts, perceptions }, { cast, budgetChars })
    assert.equal(view.displayed.length, 1, '预算只容纳一条')
    assert.equal(view.displayed[0].kind, 'known')
    assert.equal(view.displayed[0].characterId, 'bob')
    assert.ok(view.text.includes(knownLine))
    assert.ok(!view.text.includes(heardLine))
    assert.ok(view.text.length <= budgetChars)
    assert.equal(view.excluded.find(entry => entry.kind === 'heard')?.reason, 'budget')
  }
})

test('GPT-03 极小预算下作者限制（不知情）不被听闻/已知挤掉，且不留下悬空事实 ID', () => {
  const base = [{ id: 'alice', name: '爱丽' }, { id: 'bob', name: '鲍勃' }, { id: 'carol', name: '卡罗尔' }]
  const facts = [{
    id: 'k-secret', proposition: '暗门在书架后',
    knownBy: [{ cardId: 'carol', source: 'witnessed' }], secretFrom: ['bob'],
  }, { id: 'h-h1', proposition: '集市明早收摊', knownBy: [] }]
  const perceptions = [heardItem('alice', 'h1', '集市明早收摊')]
  const wide = buildCognitionView({ facts, perceptions }, { cast: base })
  const unknownLine = wide.displayed.find(entry => entry.kind === 'unknown').line
  const budgetChars = HEADER.length + 1 + cardHeader('鲍勃').length + 1
    + unknownLine.length + 1 + omission(2).length
  for (const cast of [base, [...base].reverse(), [base[2], base[1], base[0]]]) {
    const view = buildCognitionView({ facts, perceptions }, { cast, budgetChars })
    assert.equal(view.displayed.length, 1)
    assert.equal(view.displayed[0].kind, 'unknown')
    assert.equal(view.displayed[0].characterId, 'bob')
    assert.match(view.text, /作者声明其不知道：一条未在本帧展示的事实/)
    assert.ok(!view.text.includes('暗门'))
    assert.equal(view.displayed[0].referenceId, null)
    assert.deepEqual(view.secretRefDiagnostics, [{
      characterId: 'bob', factId: 'k-secret', reason: 'referenced-fact-excluded-by-limit-or-budget',
    }])
    assert.ok(view.text.length <= budgetChars)
  }
})

test('SE-04 30 条受限事实保留全部 30 个 stableId 并全链路流入 memory-visibility', () => {
  const cast = [{ id: 'ye', name: '叶宁' }, { id: 'xu', name: '许诚' }]
  const facts = Array.from({ length: 30 }, (_, index) => ({
    id: `k-${index}`, proposition: `机密编号${index}号藏在地砖下`,
    knownBy: [], secretFrom: ['xu'],
  }))
  const text = `叶宁说：“${facts.map(fact => fact.proposition).join('，')}。”`
  const evidence = speakerAuditEvidence({
    text, knowledge: { facts }, cast, present: cast.map(card => card.name),
  })
  assert.equal(evidence.summary.findings, 30)
  assert.equal(evidence.refs.length, 30, 'refs 不得截断为 24 条')
  const stableIds = new Set(evidence.refs.map(ref => ref.stableId))
  assert.equal(stableIds.size, 30)
  for (const fact of facts) assert.ok(stableIds.has(stableFactId(fact.proposition)))

  // 按 index.js 的 doc 构造方式，把全部 refs 交给 attachSecretVisibility。
  const [doc] = attachSecretVisibility([{
    id: 'turn-30', kind: 'event', text: '叶宁把纸条收好。',
    auditStableIds: [...stableIds],
    auditFactIds: [...new Set(evidence.refs.map(ref => ref.factId).filter(Boolean))],
    auditRefs: evidence.refs.map(ref => ({
      stableId: ref.stableId, factId: ref.factId, code: ref.code, level: ref.level, speakerId: ref.speakerId,
    })),
    ...(evidence.undetermined.length > 0 ? { auditUndetermined: evidence.undetermined } : {}),
  }], { facts }, { cast })
  assert.equal(doc.factBindings.length, 30)
  assert.ok(doc.factBindings.every(binding => binding.basis === 'speaker-audit' && binding.term === 'stable-id'))
  assert.deepEqual(doc.secretFrom, ['xu'])
  const verdict = classifyMemoryVisibility(doc, {
    determinate: true, viewpointCardId: 'xu', presentCardIds: ['xu', 'ye'], unresolvedNames: [],
  }, cast)
  assert.equal(verdict.verdict, 'redact')
  assert.equal(verdict.reason, 'viewpoint-character-excluded')
})

test('SE-04 30 条未决（无法归属说话人）均保留 refs 与 undetermined，不静默丢弃后 6 条', () => {
  const cast = [{ id: 'ye', name: '叶宁' }, { id: 'xu', name: '许诚' }]
  const facts = Array.from({ length: 30 }, (_, index) => ({
    id: `k-${index}`, proposition: `机密编号${index}号藏在地砖下`,
    knownBy: [], secretFrom: ['xu'],
  }))
  const text = facts.map(fact => `“${fact.proposition}。”`).join('')
  const evidence = speakerAuditEvidence({
    text, knowledge: { facts }, cast, present: cast.map(card => card.name),
  })
  assert.equal(evidence.undetermined.length, 30, 'undetermined 不得截断为 24 条')
  assert.equal(evidence.refs.length, 30)
  assert.equal(new Set(evidence.refs.map(ref => ref.stableId)).size, 30)
  assert.ok(evidence.undetermined.every(item => item.reason === 'speaker-unresolved' && item.stableIds.length === 1))
  const undeterminedStableIds = new Set(evidence.undetermined.flatMap(item => item.stableIds))
  assert.equal(undeterminedStableIds.size, 30)
})
