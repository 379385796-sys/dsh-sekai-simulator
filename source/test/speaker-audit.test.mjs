import assert from 'node:assert/strict'
import { test } from 'node:test'
import { auditSpeakerExposure, knowledgeBoundaryWarnings } from '../speaker-audit.js'

const SECRET = '保险箱密码是 4721'
const cast = [{ id: 'alice', name: '爱丽' }, { id: 'bob', name: '鲍勃' }, { id: 'carol', name: '卡罗尔' }]
const present = ['爱丽', '鲍勃', '卡罗尔']
const fact = (over = {}) => ({
  id: 'k-1', proposition: SECRET,
  knownBy: [{ cardId: 'alice', source: 'witnessed' }],
  secretFrom: ['bob'],
  ...over,
})
const audit = (text, knowledge = { facts: [fact()] }, extra = {}) => auditSpeakerExposure({
  text, knowledge, cast, present, ...extra,
})
const byCode = (result, code) => result.findings.filter(item => item.code === code)
const warnings = result => result.findings.filter(item => item.level === 'warn')

test('A 知情者准确说出秘密：合法，不产生不知情者警告', () => {
  const result = audit('爱丽对鲍勃说：“保险箱密码是 4721。”')
  assert.equal(result.undetermined.length, 0)
  assert.equal(warnings(result).length, 0)
  const entitled = byCode(result, 'knowledge-boundary-entitled-disclosure')
  assert.equal(entitled.length, 1)
  assert.equal(entitled[0].characterId, 'alice')
  assert.deepEqual(entitled[0].permission, { excluded: false, entitled: true })
})

test('B 被作者排除的鲍勃准确说出秘密：越权候选警告', () => {
  const result = audit('鲍勃对爱丽说：“保险箱密码是 4721。”')
  const hits = byCode(result, 'knowledge-boundary-nonknower-speaks')
  assert.equal(hits.length, 1)
  assert.equal(hits[0].level, 'warn')
  assert.equal(hits[0].characterId, 'bob')
  assert.equal(hits[0].factId, 'k-1')
  assert.equal(hits[0].permission.excluded, true)
})

test('C 卡罗尔无获知证据也没有排除记录：待审计警告，而不是断定为世界事实', () => {
  const result = audit('卡罗尔对鲍勃说：“保险箱密码是 4721。”')
  const hits = byCode(result, 'knowledge-boundary-unevidenced-claim')
  assert.equal(hits.length, 1)
  assert.equal(hits[0].level, 'warn')
  assert.equal(hits[0].characterId, 'carol')
  assert.deepEqual(hits[0].permission, { excluded: false, entitled: false })
})

test('D 引语内的不确定措辞不降低被排除者的披露：鲍勃说“我猜的”仍判越权警告', () => {
  const result = audit('鲍勃说：“保险箱密码是 4721 吧，我猜的。”')
  assert.equal(warnings(result).length, 1)
  const hits = byCode(result, 'knowledge-boundary-nonknower-speaks')
  assert.equal(hits.length, 1)
  assert.equal(hits[0].characterId, 'bob')
  assert.equal(hits[0].level, 'warn')
  assert.equal(hits[0].certainty, 'permission-excluded')
  assert.equal(byCode(result, 'knowledge-boundary-hedged-claim').length, 0)
})

test('E 鲍勃声称自己早就知道：无法区分撒谎与越权，标记为待核实主张', () => {
  const result = audit('鲍勃说：“我早就知道保险箱密码是 4721。”')
  const hits = byCode(result, 'knowledge-boundary-nonknower-speaks')
  assert.equal(hits.length, 1)
  assert.equal(hits[0].certainty, 'claims-knowledge-without-record')
  assert.equal(hits[0].level, 'warn')
})

test('F 旁白说明密码：不归属任何 NPC，只进入旁白命中列表', () => {
  const result = audit('旁白：保险箱密码是 4721，写在便条背面。')
  assert.equal(result.findings.length, 0)
  assert.equal(result.undetermined.length, 0)
  assert.ok(result.narration.some(item => item.factId === 'k-1'))
  assert.match(result.narrationText, /4721/)
})

test('G 爱丽告知鲍勃后，鲍勃使用信息：合法（事实已不再受限）', () => {
  const knowledge = {
    facts: [fact({
      knownBy: [{ cardId: 'alice', source: 'witnessed' }, { cardId: 'bob', source: 'told' }],
      secretFrom: [],
    })],
  }
  const result = audit('鲍勃对爱丽说：“保险箱密码是 4721。”', knowledge)
  assert.equal(result.findings.length, 0)
  assert.equal(result.undetermined.length, 0)
  assert.equal(warnings(result).length, 0)
})

test('H 无法归属、未闭合引语与别名重叠：不崩溃、不伪判', () => {
  const noSpeaker = audit('“保险箱密码是 4721。”')
  assert.equal(noSpeaker.findings.length, 0)
  assert.equal(noSpeaker.undetermined.length, 1)
  assert.equal(noSpeaker.undetermined[0].reason, 'speaker-unresolved')
  assert.deepEqual(noSpeaker.undetermined[0].factIds, ['k-1'])

  const unclosed = audit('爱丽说：“保险箱密码是 4721')
  assert.equal(unclosed.findings.length, 0)
  assert.equal(unclosed.undetermined.length, 1)
  assert.equal(unclosed.undetermined[0].reason, 'unclosed-quote')

  const aliased = auditSpeakerExposure({
    text: '爱丽丝对鲍勃说：“保险箱密码是 4721。”',
    knowledge: { facts: [fact()] },
    cast: [...cast, { id: 'alicia', name: '爱丽丝' }],
    present: [...present, '爱丽丝'],
  })
  assert.equal(aliased.findings.length, 0)
  assert.equal(aliased.undetermined.length, 1)
  assert.equal(aliased.undetermined[0].reason, 'speaker-unresolved')
})

test('I 多秘密：只匹配提到的受限事实，不把其他秘密带进证据', () => {
  const knowledge = {
    facts: [
      fact(),
      { id: 'k-2', proposition: '备用钥匙藏在花盆下', knownBy: [], secretFrom: ['carol'] },
    ],
  }
  const result = audit('鲍勃对爱丽说：“保险箱密码是 4721。”', knowledge)
  assert.equal(result.findings.length, 1)
  assert.equal(result.findings[0].factId, 'k-1')
  assert.ok(!JSON.stringify(result.findings).includes('备用钥匙'))
})

test('checkText 契约：旁白关键词仍产生 knowledge-boundary，干净文本不产生', () => {
  const knowledge = {
    facts: [{ id: 'k-9', proposition: '久美子家下周要搬家', watch: ['搬家'], knownBy: [], secretFrom: ['kumiko'] }],
  }
  const dirty = knowledgeBoundaryWarnings({
    text: '久美子低头说，下周要搬家的事已经定了。',
    knowledge,
    cast: [{ id: 'kumiko', name: '久美子' }],
  })
  assert.ok(dirty.warnings.some(warning => warning.code === 'knowledge-boundary' && /不知道/.test(warning.message)))
  const clean = knowledgeBoundaryWarnings({
    text: '雨还在下。',
    knowledge,
    cast: [{ id: 'kumiko', name: '久美子' }],
  })
  assert.equal(clean.warnings.length, 0)
})

test('非实际语境（心想/如果）不按当前披露处理', () => {
  const result = audit('鲍勃心想：“保险箱密码是 4721。”')
  const hits = result.findings.filter(item => item.code === 'knowledge-boundary-nonactual-quote')
  assert.ok(hits.length <= 1)
  assert.equal(warnings(result).length, 0)
})
