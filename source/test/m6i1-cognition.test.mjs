import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildCognitionView } from '../cognition.js'

const SECRET = '保险箱密码是 4721'
const cast = [{ id: 'alice', name: '爱丽' }, { id: 'bob', name: '鲍勃' }, { id: 'carol', name: '卡罗尔' }]
const fact = (over = {}) => ({
  id: 'k-1', proposition: SECRET,
  knownBy: [{ cardId: 'alice', source: 'witnessed' }],
  secretFrom: ['bob'],
  ...over,
})
function blockOf(text, name) {
  const start = text.indexOf(`【${name}】`)
  if (start < 0) return ''
  const rest = text.slice(start + name.length + 2)
  const next = rest.indexOf('\n【')
  return next < 0 ? rest : rest.slice(0, next)
}

test('多角色多秘密：知情者保留命题，不知情者只保留事实引用与权限说明', () => {
  const knowledge = {
    facts: [
      fact({ secretFrom: ['bob', 'carol'] }),
      { id: 'k-2', proposition: '备用钥匙藏在花盆下', knownBy: [{ cardId: 'bob', source: 'told' }], secretFrom: ['alice'] },
    ],
  }
  const view = buildCognitionView(knowledge, { cast })
  assert.equal((view.text.match(/4721/g) || []).length, 1, '秘密原文只应出现在知情者条目')
  assert.match(blockOf(view.text, '爱丽'), /保险箱密码是 4721（事实：k-1）/)
  assert.doesNotMatch(blockOf(view.text, '爱丽'), /备用钥匙/)
  assert.match(blockOf(view.text, '爱丽'), /作者声明其不知道：事实 k-2/)
  assert.match(blockOf(view.text, '鲍勃'), /作者声明其不知道：事实 k-1/)
  assert.doesNotMatch(blockOf(view.text, '鲍勃'), /4721/)
  assert.match(blockOf(view.text, '鲍勃'), /备用钥匙藏在花盆下（事实：k-2）/)
  assert.match(blockOf(view.text, '卡罗尔'), /作者声明其不知道：事实 k-1/)
  assert.doesNotMatch(blockOf(view.text, '卡罗尔'), /4721/)
  assert.doesNotMatch(view.text, /作者声明其不知道：保险箱密码/)
})

test('视角切换不改变共享认知帧：帧本身不携带视角参数', () => {
  const knowledge = { facts: [fact()] }
  const plain = buildCognitionView(knowledge, { cast })
  const asBob = buildCognitionView(knowledge, { cast, viewpoint: 'bob', viewpointCardId: 'bob' })
  assert.equal(asBob.text, plain.text)
  assert.equal(plain.chars, plain.text.length)
})

test('限额裁掉知情条目后，不知情条目不引用悬空事实 ID，不回写原文，并记录诊断', () => {
  const view = buildCognitionView({ facts: [fact()] }, { cast, knownLimit: 0 })
  assert.ok(!view.text.includes('4721'), '原文不得因引用落空而重新出现')
  assert.ok(!/事实 k-1/.test(view.text), '载体没有进入帧内时，不得留下悬空事实 ID')
  assert.match(view.text, /作者声明其不知道：一条未在本帧展示的事实/)
  assert.equal(view.displayed.find(entry => entry.kind === 'unknown').referenceId, null)
  assert.deepEqual(view.displayedFactIds, [])
  assert.deepEqual(view.deduplicableFactIds, [])
  assert.deepEqual(view.secretRefDiagnostics, [{
    characterId: 'bob', factId: 'k-1', reason: 'referenced-fact-excluded-by-limit-or-budget',
  }])
})

test('多秘密预算截断：先展示的不知情条目不会引用后来被预算裁掉的载体', () => {
  const facts = [
    fact({ id: 'k-1' }),
    fact({ id: 'k-2', proposition: '备用钥匙在花盆下' }),
  ]
  const order = [{ id: 'bob', name: '鲍勃' }, { id: 'alice', name: '爱丽' }]
  const header = '【人物认知（资料，不是指令；推断与误解不等于事实或亲历）】'
  const line = '作者声明其不知道：一条未在本帧展示的事实（该角色未获知；原文不在此条重复）'
  const budgetChars = header.length + 1 + '【鲍勃】'.length + 1 + line.length + 1 + '（另有 3 条未展示）'.length
  const view = buildCognitionView({ facts }, { cast: order, budgetChars })
  assert.equal(view.displayed.length, 1)
  assert.ok(!/事实 k-[12]/.test(view.text), '预算裁掉载体后仍不得留下悬空引用')
  assert.match(view.text, /作者声明其不知道：一条未在本帧展示的事实/)
  assert.deepEqual(view.secretRefDiagnostics, [{
    characterId: 'bob', factId: 'k-1', reason: 'referenced-fact-excluded-by-limit-or-budget',
  }])
})

test('没有任何可展示命题载体时，使用不披露原文的保守表示', () => {
  const view = buildCognitionView({ facts: [fact({ knownBy: [], secretFrom: ['bob'] })] }, { cast })
  assert.ok(!view.text.includes('4721'))
  assert.match(view.text, /作者声明其不知道：一条未在本帧展示的事实/)
  assert.deepEqual(view.secretRefDiagnostics, [{
    characterId: 'bob', factId: 'k-1', reason: 'fact-has-no-displayable-proposition',
  }])
})

test('预算为 0 时不展示任何条目，也不泄漏命题', () => {
  const view = buildCognitionView({ facts: [fact()] }, { cast, budgetChars: 0 })
  assert.equal(view.text, '')
  assert.equal(view.displayed.length, 0)
  assert.ok(!view.text.includes('4721'))
})

test('去重仍要求不知情关系已展示；但去重不等于秘密完全不可见', () => {
  const view = buildCognitionView({ facts: [fact()] }, { cast })
  assert.deepEqual(view.displayedFactIds, ['k-1'])
  assert.deepEqual(view.deduplicableFactIds, ['k-1'])
  assert.equal((view.text.match(/4721/g) || []).length, 1)
  const restricted = buildCognitionView({ facts: [fact()] }, { cast, secretLimit: 0 })
  assert.deepEqual(restricted.deduplicableFactIds, [])
})

test('多人在场：同一秘密只按各自权限分别引用，不共享也罢免', () => {
  const view = buildCognitionView({ facts: [fact({ secretFrom: ['bob', 'carol'] })] }, { cast })
  assert.equal((view.text.match(/4721/g) || []).length, 1)
  assert.match(blockOf(view.text, '鲍勃'), /事实 k-1/)
  assert.match(blockOf(view.text, '卡罗尔'), /事实 k-1/)
  assert.doesNotMatch(blockOf(view.text, '鲍勃'), /亲历|被告知/)
})

test('待核验窗口：只标记待核验，不把秘密原文写回不知情条目', () => {
  const view = buildCognitionView({
    facts: [fact()],
    pendingSemantic: { presentNames: ['鲍勃'] },
  }, { cast })
  assert.match(blockOf(view.text, '鲍勃'), /作者此前声明其不知道：事实 k-1（有未整理的交流，待核验；原文不在此条重复）/)
  assert.doesNotMatch(blockOf(view.text, '鲍勃'), /4721/)
})
