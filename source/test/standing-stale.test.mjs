/**
 * M8-D · 「场景快照过期 → 人物目标段名单来源降级」的单元契约。
 *
 * 只覆盖装配层确定事实：标题说了什么、目标有没有被删、玩家/秘密边界有没有动、
 * 作者更新场景后能否恢复。不覆盖模型写得像不像人。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { STANDING_BUDGET_CHARS, buildStandingView, standingHeader } from '../standing.js'
import { SCENE_STALE_TURNS, sceneFreshness } from '../scene-freshness.js'

const card = (id, name, body) => ({ id, name, raw: `# 角色卡：${name}\n\n${body}` })
const CARDS = [
  card('ilai', '伊莱', '## 目标\n- 查清最近半夜靠近地窖的人是谁。\n- 不想让凯铎觉得自己失职。\n\n## 说话方式\n- 短句'),
  card('molan', '茉兰', '## 目标\n- 入冬前还清旅店欠凯铎的一笔钱。\n\n## 关系标注\n- 与伊莱是旧同窗'),
  card('kaiduo', '凯铎', '## 目标\n- 让临河镇在入冬前不出大乱子。'),
  card('weila', '维拉', '## 目标\n- 找到失联的姐姐，线索停在临河镇。'),
  card('shenzhou', '沈舟', '## 目标\n- 不预设，由作者决定。\n\n## 身份\n玩家角色'),
]
const PRESENT = ['沈舟', '伊莱', '茉兰', '凯铎', '维拉']
const view = extra => buildStandingView({
  cards: CARDS, present: PRESENT, excludeIds: ['shenzhou'], ...extra,
})
const turn = sceneVersion => ({
  kind: 'turn', status: 'committed', evidence: { atState: { sceneVersion } },
})

test('D1 未过期时标题与 M8-A 逐字一致（帧身份不因本修复改变）', () => {
  assert.equal(
    standingHeader({ stale: false }),
    '【人物目标（作者设定，不是本轮指令；目标决定人物在意什么、愿意付出什么代价，不必每拍都用台词说出）】',
  )
  assert.deepEqual(view().presentSource, 'current-confirmed')
  assert.equal(view().presentStale, false)
})

test('D2 过期标题明确名单来源为「作者最后一次确认的在场名单」', () => {
  const header = standingHeader({ stale: true, turns: 7 })
  assert.ok(header.includes('作者最后一次确认的在场名单'))
  assert.ok(header.includes('不代表当前确定在场者'))
  assert.ok(header.includes('已推进 7 拍未更新'))
})

test('D3 过期时四条目标一条不删（displayed 与常规版完全相同）', () => {
  const fresh = view()
  const stale = view({ presentStale: true, presentStaleTurns: 7 })
  assert.deepEqual(stale.displayedCardIds, fresh.displayedCardIds)
  assert.equal(stale.displayed.length, 4)
  for (const goal of [
    '查清最近半夜靠近地窖的人是谁', '不想让凯铎觉得自己失职',
    '入冬前还清旅店欠凯铎的一笔钱', '让临河镇在入冬前不出大乱子',
    '找到失联的姐姐，线索停在临河镇',
  ]) assert.ok(stale.text.includes(goal), `目标丢失：${goal}`)
})

test('D4 过期只增加标题长度，不因预算挤掉任何目标块', () => {
  const fresh = view()
  const stale = view({ presentStale: true, presentStaleTurns: 7 })
  assert.equal(stale.excluded.filter(item => item.reason === 'budget').length, 0)
  assert.equal(stale.chars - fresh.chars,
    standingHeader({ stale: true, turns: 7 }).length - standingHeader({ stale: false }).length)
  assert.ok(stale.chars <= STANDING_BUDGET_CHARS)
})

test('D5 presentSource 随过期标记切换，且诊断可读', () => {
  assert.equal(view({ presentStale: true, presentStaleTurns: 3 }).presentSource, 'last-confirmed-snapshot')
  assert.equal(view({ presentStale: true, presentStaleTurns: 3 }).presentStale, true)
  assert.equal(view({ presentStale: false }).presentSource, 'current-confirmed')
})

test('D6 过期不扩大玩家控制权：玩家卡仍被排除，「不预设」不进帧', () => {
  const stale = view({ presentStale: true, presentStaleTurns: 7 })
  assert.ok(!stale.displayedCardIds.includes('shenzhou'))
  assert.ok(!stale.text.includes('【沈舟】'))
  assert.ok(!stale.text.includes('不预设'))
  assert.ok(stale.excluded.some(item => item.cardId === 'shenzhou' && item.reason === 'player-card'))
})

test('D7 过期不扩大秘密认知边界：不读其他模块、不补造目标', () => {
  const withSecret = [
    ...CARDS,
    card('spy', '密探', '## 身份\n知道 4721 与 6602。\n\n## 目标\n- 守着门口。'),
  ]
  const stale = buildStandingView({
    cards: withSecret, present: [...PRESENT, '密探'], excludeIds: ['shenzhou'],
    presentStale: true, presentStaleTurns: 7,
  })
  assert.ok(!stale.text.includes('4721'))
  assert.ok(!stale.text.includes('6602'))
  assert.ok(stale.text.includes('守着门口'))
})

test('D8 新到场但无角色卡者只留 unmatchedPresent，不补造目标', () => {
  const stale = buildStandingView({
    cards: CARDS, present: ['伊莱', '凯铎', '老阚'], excludeIds: ['shenzhou'],
    presentStale: true, presentStaleTurns: 7,
  })
  assert.deepEqual(stale.unmatchedPresent, ['老阚'])
  assert.ok(!stale.text.includes('【老阚】'))
  assert.deepEqual(stale.displayedCardIds, ['ilai', 'kaiduo'])
})

test('D9 接线语义：sceneFreshness 判过期 → 标题降级', () => {
  const events = Array.from({ length: 7 }, () => turn(2))
  const freshness = sceneFreshness({ events, sceneVersion: 2, staleAfter: SCENE_STALE_TURNS })
  assert.equal(freshness.stale, true)
  assert.equal(freshness.turns, 7)
  const result = view({ presentStale: freshness.stale, presentStaleTurns: freshness.turns })
  assert.ok(result.text.includes('作者最后一次确认的在场名单'))
  assert.equal(result.presentSource, 'last-confirmed-snapshot')
})

test('D10 作者 PUT /scene 后版本递增 → 恢复最新确认名单与常规标题', () => {
  const events = [...Array.from({ length: 7 }, () => turn(2)), turn(3)]
  const freshness = sceneFreshness({ events, sceneVersion: 3, staleAfter: SCENE_STALE_TURNS })
  assert.equal(freshness.stale, false)
  assert.equal(freshness.turns, 1)
  const newestPresent = ['伊莱', '凯铎']
  const result = buildStandingView({
    cards: CARDS, present: newestPresent, excludeIds: ['shenzhou'],
    presentStale: freshness.stale, presentStaleTurns: freshness.turns,
  })
  assert.equal(result.presentSource, 'current-confirmed')
  assert.ok(!result.text.includes('最后确认'))
  assert.deepEqual(result.displayedCardIds, ['ilai', 'kaiduo'])
  assert.ok(!result.text.includes('【维拉】'))
})

test('D11 阈值以下（1 拍）不降级，避免过早标注稀释信号', () => {
  const freshness = sceneFreshness({ events: [turn(2)], sceneVersion: 2, staleAfter: SCENE_STALE_TURNS })
  assert.equal(freshness.stale, false)
  const result = view({ presentStale: freshness.stale, presentStaleTurns: freshness.turns })
  assert.equal(result.presentSource, 'current-confirmed')
})
