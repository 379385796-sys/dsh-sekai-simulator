import test from 'node:test'
import assert from 'node:assert/strict'
import { buildStoryRoster } from '../story-roster.js'

const cards = [
  { id: 'a', name: '甲' }, { id: 'b', name: '乙' }, { id: 'c', name: '丙' },
]

test('ROSTER-1 核心/在场/视角/知识边界分别声明，离场核心不被删除', () => {
  const view = buildStoryRoster({
    coreCards: cards, present: ['甲', '丙'], confirmed: true, mode: 'formal',
    viewpointCardId: 'a', playerCardId: 'a',
  })
  assert.match(view.text, /核心角色（已绑定，持续有效/)
  assert.match(view.text, /甲（作者操控角色；叙述视角；物理在场）/)
  assert.match(view.text, /乙（暂时离场，核心卡持续有效）/)
  assert.match(view.text, /物理在场基线（作者最后确认的场景记录）：甲、丙/)
  assert.match(view.text, /叙述视角：甲/)
  assert.match(view.text, /不会自动获得作者或其他人物的隐私知识/)
  assert.deepEqual(view.offsceneCoreCardIds, ['b'])
})

test('ROSTER-2 未确认场景不把名单冒充在场事实', () => {
  const view = buildStoryRoster({ coreCards: cards, present: ['甲'], confirmed: false, mode: 'formal' })
  assert.match(view.text, /尚未由作者确认/)
  assert.equal(view.text.includes('物理在场基线（作者最后确认的场景记录）：甲'), false)
  assert.deepEqual(view.offsceneCoreCardIds, [])
})

test('ROSTER-3 Pure 无固定视角中心，不声明作者操控角色', () => {
  const view = buildStoryRoster({ coreCards: cards, present: ['甲'], confirmed: true, mode: 'pure' })
  assert.match(view.text, /叙述视角：无固定角色视角中心（第三人称外部可观察视角）/)
  assert.equal(view.text.includes('作者操控角色'), false)
})

test('ROSTER-4 在场但未绑定核心卡的名字不补造卡', () => {
  const view = buildStoryRoster({ coreCards: cards, present: ['甲', '临时船工'], confirmed: true })
  assert.deepEqual(view.unresolvedPresent, ['临时船工'])
  assert.match(view.text, /未绑定核心卡者：临时船工/)
  assert.equal(view.text.includes('【临时船工】'), false)
})

test('ROSTER-5 已确认场景但未列出在场名单时不把任何核心角色判成离场', () => {
  const view = buildStoryRoster({ coreCards: cards, present: [], confirmed: true, mode: 'pure' })
  assert.match(view.text, /作者确认的场景记录未列出在场名单/)
  assert.equal(view.text.includes('（暂时离场'), false)
  assert.equal(view.text.includes('作者确认名单为空'), false)
  assert.deepEqual(view.offsceneCoreCardIds, [])
  assert.equal(view.presentListed, false)
})
