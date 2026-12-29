import assert from 'node:assert/strict'
import { test } from 'node:test'
import { auditSpeakerExposure, knowledgeBoundaryWarnings } from '../speaker-audit.js'

// Phase03 F-04 / SE-08：说话人审计的不确定措辞（hedge）只能来自引语之外的归属/限定叙述。
// 引语内的“可能/听说/也许/我猜的”是被引用的话，不能把 restricted/permission.excluded
// 的越权披露降级为 info；同时保留真正的叙述性 hedge 降级与跨引语隔离。

const SECRET = '保险箱密码是 4721'
const cast = [{ id: 'alice', name: '爱丽' }, { id: 'bob', name: '鲍勃' }, { id: 'carol', name: '卡罗尔' }]
const present = cast.map(card => card.name)
const restrictedFact = (over = {}) => ({
  id: 'k-1',
  proposition: SECRET,
  watch: ['保险箱', '密码'],
  knownBy: [{ cardId: 'alice', source: 'witnessed' }],
  secretFrom: ['bob'],
  ...over,
})
const audit = (text, facts = [restrictedFact()]) => auditSpeakerExposure({
  text, knowledge: { facts }, cast, present, playerCardId: null,
})
const byCode = (result, code) => result.findings.filter(item => item.code === code)
const warnings = result => result.findings.filter(item => item.level === 'warn')
const hedgedFindings = result => byCode(result, 'knowledge-boundary-hedged-claim')

test('F-04：被排除者说出受限命题，引语内含“可能”仍为 warn/alert', () => {
  for (const text of [
    '鲍勃说：“保险箱密码可能是 4721。”',
    '鲍勃说：“保险箱密码是 4721，这可能是真的。”',
  ]) {
    const result = audit(text)
    const hits = byCode(result, 'knowledge-boundary-nonknower-speaks')
    assert.equal(hits.length, 1, text)
    assert.equal(hits[0].characterId, 'bob', text)
    assert.equal(hits[0].level, 'warn', text)
    assert.equal(hits[0].certainty, 'permission-excluded', text)
    assert.equal(hedgedFindings(result).length, 0, text)
    assert.equal(warnings(result).length, 1, text)
  }
})

test('SE-08：被排除者说出受限命题，引语内含“听说”仍为 warn，可进入告警列表', () => {
  const text = '鲍勃说：“我听说保险箱密码是 4721。”'
  const result = audit(text)
  const hits = byCode(result, 'knowledge-boundary-nonknower-speaks')
  assert.equal(hits.length, 1)
  assert.equal(hits[0].level, 'warn')
  assert.equal(hits[0].certainty, 'permission-excluded')
  assert.equal(hedgedFindings(result).length, 0)

  const { warnings: alerts } = knowledgeBoundaryWarnings({
    text, knowledge: { facts: [restrictedFact()] }, cast, present,
  })
  assert.ok(alerts.some(item => item.code === 'knowledge-boundary-nonknower-speaks' && item.level === 'warn'))
})

test('引语内含“也许/我猜的”不降低被排除者的披露，也不把知情披露改判为主观', () => {
  const excluded = audit('鲍勃说：“也许保险箱密码是 4721。”')
  assert.equal(byCode(excluded, 'knowledge-boundary-nonknower-speaks').length, 1)
  assert.equal(hedgedFindings(excluded).length, 0)

  const entitled = audit('爱丽说：“也许保险箱密码是 4721。”')
  const entitledHits = byCode(entitled, 'knowledge-boundary-entitled-disclosure')
  assert.equal(entitledHits.length, 1)
  assert.equal(entitledHits[0].certainty, 'entitled')
  assert.equal(hedgedFindings(entitled).length, 0)
})

test('真叙述性 hedge 仍把披露降为 info（归属分句紧邻引语）', () => {
  const result = audit('鲍勃不确定地说：“保险箱密码是 4721。”')
  assert.equal(warnings(result).length, 0)
  const hedged = hedgedFindings(result)
  assert.equal(hedged.length, 1)
  assert.equal(hedged[0].characterId, 'bob')
  assert.equal(hedged[0].level, 'info')
  assert.equal(hedged[0].certainty, 'subjective')
  assert.equal(byCode(result, 'knowledge-boundary-nonknower-speaks').length, 0)
})

test('真叙述性 hedge 仍把知情披露降为 info（叙述限定优先于权限分支）', () => {
  const result = audit('爱丽不确定地说：“保险箱密码是 4721。”')
  const hedged = hedgedFindings(result)
  assert.equal(hedged.length, 1)
  assert.equal(hedged[0].characterId, 'alice')
  assert.equal(hedged[0].level, 'info')
  assert.equal(hedged[0].certainty, 'subjective')
  assert.equal(byCode(result, 'knowledge-boundary-entitled-disclosure').length, 0)
})

test('真叙述性 hedge 仍可位于引语后，或同一句更早的说话人分句', () => {
  for (const text of [
    '鲍勃说：“保险箱密码是 4721。”他似乎并不确定。',
    '鲍勃说：“保险箱密码是 4721。”鲍勃似乎不确定地看向爱丽。',
    '鲍勃似乎不确定，鲍勃说：“保险箱密码是 4721。”',
    '鲍勃似乎不确定地看向爱丽，鲍勃说：“保险箱密码是 4721。”',
  ]) {
    const result = audit(text)
    const hedged = hedgedFindings(result)
    assert.equal(hedged.length, 1, text)
    assert.equal(hedged[0].characterId, 'bob', text)
    assert.equal(hedged[0].level, 'info', text)
    assert.equal(hedged[0].certainty, 'subjective', text)
    assert.equal(warnings(result).length, 0, text)
  }
})

test('不误降级：上一句、上一引语、其他角色的不确定状态都不属于本条披露', () => {
  for (const text of [
    '也许他早就知道了。鲍勃说：“保险箱密码是 4721。”',
    '爱丽说：“也许吧。”鲍勃说：“保险箱密码是 4721。”',
    '鲍勃说：“保险箱密码是 4721。”爱丽似乎不确定。',
    '鲍勃说：“保险箱密码是 4721。”爱丽似乎不确定地看向鲍勃。',
    '爱丽似乎不确定地看向鲍勃，鲍勃说：“保险箱密码是 4721。”',
  ]) {
    const result = audit(text)
    const hits = byCode(result, 'knowledge-boundary-nonknower-speaks')
    assert.equal(hits.length, 1, text)
    assert.equal(hits[0].characterId, 'bob', text)
    assert.equal(hits[0].level, 'warn', text)
    assert.equal(hedgedFindings(result).length, 0, text)
  }
})

test('跨引语隔离：引语后紧邻的说话人 hedge 不传给下一条引语', () => {
  const text = '鲍勃说：“保险箱密码是 4721。”他似乎不确定。爱丽说：“保险箱密码是 4721。”'
  const result = audit(text)
  assert.equal(hedgedFindings(result).length, 1)
  assert.equal(hedgedFindings(result)[0].characterId, 'bob')

  const alice = result.findings.find(item => item.characterId === 'alice')
  assert.equal(alice.code, 'knowledge-boundary-entitled-disclosure')
  assert.equal(alice.level, 'info')
  assert.equal(alice.certainty, 'entitled')
  assert.equal(warnings(result).length, 0)
})

test('引语遮罩覆盖嵌套引语与文本末尾的未闭合引语', () => {
  const nested = audit('鲍勃说：“爱丽说：‘保险箱密码是 4721’，这可能是真的。”')
  assert.equal(byCode(nested, 'knowledge-boundary-nonknower-speaks').length, 1)
  assert.equal(hedgedFindings(nested).length, 0)

  const unclosed = audit('鲍勃说：“保险箱密码是 4721。”他说，爱丽说：“我猜保险箱密码是 4721')
  assert.equal(byCode(unclosed, 'knowledge-boundary-nonknower-speaks').length, 1)
  assert.equal(hedgedFindings(unclosed).length, 0)
  assert.ok(unclosed.undetermined.some(item => item.reason === 'unclosed-quote'))
})
