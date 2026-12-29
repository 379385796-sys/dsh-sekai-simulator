import assert from 'node:assert/strict'
import { test } from 'node:test'
import { auditSpeakerExposure } from '../speaker-audit.js'

// F-04 残余：说话人审计与门禁的直接归属谓词必须一致。此前审计只识别
// “说/回答/告诉…”而漏掉“回应/喊/叫/念”，导致被排除者说出受限命题时
// 只得到 speaker-unresolved，不进入告警列表。
const SECRET = '保险箱密码是 4721'
const cast = [{ id: 'alice', name: '爱丽' }, { id: 'bob', name: '鲍勃' }, { id: 'carol', name: '卡萝尔' }]
const present = cast.map(card => card.name)
const facts = [{
  id: 'k-1', proposition: SECRET, watch: ['保险箱', '密码'],
  knownBy: [{ cardId: 'alice', source: 'witnessed' }], secretFrom: ['bob'],
}]
const audit = text => auditSpeakerExposure({ text, knowledge: { facts }, cast, present, playerCardId: null })

for (const verb of ['回应', '喊', '叫', '念']) {
  test(`F-04 审计识别“${verb}”归属并保留受限披露告警`, () => {
    const result = audit(`鲍勃${verb}：“${SECRET}。”`)
    const hits = result.findings.filter(item => item.code === 'knowledge-boundary-nonknower-speaks')
    assert.equal(hits.length, 1, verb)
    assert.equal(hits[0].characterId, 'bob', verb)
    assert.equal(hits[0].level, 'warn', verb)
    assert.equal(hits[0].certainty, 'permission-excluded', verb)
  })
}
