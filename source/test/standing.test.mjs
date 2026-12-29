/**
 * M8-A · 人物目标段的单元契约。
 *
 * 这些断言只覆盖"取的哪一段、给谁、给多少、给不出来时怎么办"，
 * 不覆盖人物写得像不像——那需要真实 Provider 与作者评分。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { STANDING_BUDGET_CHARS, buildOffsceneGoalView, buildStandingView, goalLines } from '../standing.js'

const card = (id, name, body) => ({ id, name, raw: `# 角色卡：${name}\n\n${body}` })

const CARDS = [
  card('a', '甲', '## 性格卡\n- 寡言\n\n## 目标\n- 查清是谁在夜里开过门。\n- 不想让上司觉得自己失职。\n\n## 说话方式\n- 短句'),
  card('b', '乙', '## 性格卡\n- 健谈\n\n## 目标\n- 入冬前还清欠账。\n\n## 关系标注\n- 与甲是旧同窗'),
  card('p', '玩家', '## 身份\n旅人\n\n## 目标\n- 不预设，由作者决定。'),
  card('c', '丙', '## 性格卡\n- 直率'),
]

test('goalLines 只取 ## 目标 模块，不串到相邻模块', () => {
  assert.deepEqual(goalLines(CARDS[0].raw), ['查清是谁在夜里开过门。', '不想让上司觉得自己失职。'])
})

test('goalLines 在缺少该模块时返回空数组，不补造', () => {
  assert.deepEqual(goalLines(CARDS[3].raw), [])
  assert.deepEqual(goalLines(''), [])
  assert.deepEqual(goalLines(undefined), [])
})

test('作者声明"不预设"的目标被过滤，不当作目标', () => {
  assert.deepEqual(goalLines(CARDS[2].raw), [])
})

test('只投影在场角色，顺序跟随场景在场列表', () => {
  const view = buildStandingView({ cards: CARDS, present: ['乙', '甲'] })
  assert.deepEqual(view.displayed.map(block => block.name), ['乙', '甲'])
  assert.ok(view.text.includes('【乙】入冬前还清欠账'))
  assert.ok(!view.text.includes('【丙】'))
  assert.ok(!view.text.includes('【玩家】'))
})

test('不在场者即使有目标也不进入，并记为诊断', () => {
  const view = buildStandingView({ cards: CARDS, present: ['甲'] })
  assert.deepEqual(view.displayedCardIds, ['a'])
  assert.ok(view.absentFromPresent.includes('乙'))
  assert.ok(!view.text.includes('入冬前还清欠账'))
})

test('每角色目标条数受 limit 限制，超出只记诊断', () => {
  const view = buildStandingView({ cards: CARDS, present: ['甲'], limit: 1 })
  assert.ok(view.text.includes('查清是谁在夜里开过门'))
  assert.ok(!view.text.includes('不想让上司觉得自己失职'))
  assert.ok(view.excluded.some(item => item.reason === 'goal-limit'))
})

test('预算不足时整块丢弃，不产生半行截断', () => {
  const full = buildStandingView({ cards: CARDS, present: ['甲'], budgetChars: STANDING_BUDGET_CHARS })
  const tight = buildStandingView({ cards: CARDS, present: ['甲'], budgetChars: full.chars - 1 })
  assert.equal(tight.text, '')
  assert.ok(tight.excluded.some(item => item.reason === 'budget'))
})

test('空在场不输出标题，避免留下空段', () => {
  const view = buildStandingView({ cards: CARDS, present: [] })
  assert.equal(view.text, '')
  assert.equal(view.chars, 0)
})

test('同一输入产生同一输出（可参与帧身份计算）', () => {
  const once = buildStandingView({ cards: CARDS, present: ['甲', '乙'] })
  const twice = buildStandingView({ cards: CARDS, present: ['甲', '乙'] })
  assert.equal(once.text, twice.text)
  assert.deepEqual(once.displayedCardIds, twice.displayedCardIds)
})

test('玩家角色卡即使有目标也被排除，避免替玩家推进动机', () => {
  const player = card('p2', '玩家二', '## 目标\n- 找到失踪的同伴。')
  const view = buildStandingView({ cards: [CARDS[0], player], present: ['甲', '玩家二'], excludeIds: ['p2'] })
  assert.deepEqual(view.displayedCardIds, ['a'])
  assert.ok(!view.text.includes('找到失踪的同伴'))
  assert.ok(view.excluded.some(item => item.reason === 'player-card'))
})

test('在场但没有角色卡的名字不补造，只留诊断', () => {
  const view = buildStandingView({ cards: CARDS, present: ['甲', '临时船工'] })
  assert.deepEqual(view.displayedCardIds, ['a'])
  assert.deepEqual(view.unmatchedPresent, ['临时船工'])
  assert.ok(!view.text.includes('临时船工'))
})

test('输出只含角色目标，不含事实命题或任何数字型秘密字段', () => {
  const view = buildStandingView({ cards: CARDS, present: ['甲', '乙', '丙'] })
  assert.ok(!view.text.includes('事实'))
  assert.ok(!/k-\d+/.test(view.text))
  assert.ok(view.text.startsWith('【人物目标'))
})

test('R3 离场核心角色目标独立保留，不与在场名单混淆', () => {
  const view = buildOffsceneGoalView({ cards: CARDS, offscene: ['乙', '玩家'], excludeIds: ['p'] })
  assert.ok(view.text.startsWith('【离场核心角色目标'))
  assert.ok(view.text.includes('不因暂时离场停止自主模拟'))
  assert.ok(view.text.includes('不代表此刻在场'))
  assert.ok(view.text.includes('【乙】入冬前还清欠账'))
  assert.deepEqual(view.displayedCardIds, ['b'])
  assert.equal(view.text.includes('【玩家】'), false)
  const none = buildOffsceneGoalView({ cards: CARDS, offscene: [] })
  assert.equal(none.text, '')
})
