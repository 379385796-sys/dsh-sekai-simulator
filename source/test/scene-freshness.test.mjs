/**
 * M8-B · 场景快照新鲜度的契约。
 *
 * 只覆盖"数得对不对、说得准不准"，不覆盖模型会不会照做。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { SCENE_STALE_TURNS, sceneFreshness, sceneFreshnessNote, turnsUnderSceneVersion } from '../scene-freshness.js'

const turn = (sceneVersion, extra = {}) => ({
  kind: 'turn', status: 'committed',
  evidence: { atState: { sceneVersion, stateVersion: 1 } },
  ...extra,
})

test('只数末尾连续、且与当前场景版本相同的拍', () => {
  const events = [turn(2), turn(2), turn(2)]
  assert.equal(turnsUnderSceneVersion(events, 2), 3)
})

test('版本递增后计数归零，旧版本的拍不计入', () => {
  const events = [turn(2), turn(2), turn(3)]
  assert.equal(turnsUnderSceneVersion(events, 3), 1)
  assert.equal(turnsUnderSceneVersion(events, 2), 0)
})

test('撤回或非 committed 的事件不计数', () => {
  const events = [turn(2), turn(2, { status: 'retracted' })]
  assert.equal(turnsUnderSceneVersion(events, 2), 1)
})

test('缺少 atState 的旧账本一律返回 0，不做过期断言', () => {
  assert.equal(turnsUnderSceneVersion([{ kind: 'turn', status: 'committed' }], 2), 0)
  assert.equal(turnsUnderSceneVersion([{ kind: 'turn', evidence: {} }], 2), 0)
  assert.equal(turnsUnderSceneVersion([], 2), 0)
})

test('非 turn 事件不参与计数', () => {
  const events = [{ kind: 'author', status: 'committed', evidence: { atState: { sceneVersion: 2 } } }, turn(2)]
  assert.equal(turnsUnderSceneVersion(events, 2), 1)
})

test('未达阈值时只声明快照语义与让位规则', () => {
  const note = sceneFreshnessNote({ turns: SCENE_STALE_TURNS - 1 })
  assert.ok(note.includes('不随叙事自动推进'))
  assert.ok(note.includes('以作者输入为准'))
  assert.ok(!note.includes('已推进'))
})

test('达到阈值时写出拍数，且不把年龄当成失效宣告', () => {
  const note = sceneFreshnessNote({ turns: 16 })
  assert.ok(note.includes('已推进 16 拍'))
  assert.ok(note.includes('仍是这期间的连续基线'))
  assert.ok(note.includes('以作者输入'))
  // M8-J：拍数只报年龄。旧文案「可能已过期 / 不作为描写依据」把年龄当失效，已移除。
  assert.ok(!/可能已过期|已失效|不再作为|不作为/.test(note))
})

test('阈值边界：恰好等于阈值即视为过期', () => {
  assert.equal(sceneFreshness({ events: [turn(2), turn(2)], sceneVersion: 2 }).stale, true)
  assert.equal(sceneFreshness({ events: [turn(2)], sceneVersion: 2 }).stale, false)
})

test('注记不出现任何否定人物自主性的表述', () => {
  for (const note of [sceneFreshnessNote({ turns: 0 }), sceneFreshnessNote({ turns: 30 })]) {
    assert.ok(!/不得|禁止|不许|只能/.test(note))
    // 明确保留路人与环境变化
    assert.ok(note.includes('路人'))
  }
})

test('同一输入产生同一注记（可参与帧身份计算）', () => {
  assert.equal(sceneFreshnessNote({ turns: 5 }), sceneFreshnessNote({ turns: 5 }))
})

test('结构化结论与注记口径一致', () => {
  const events = [turn(4), turn(4), turn(4)]
  const freshness = sceneFreshness({ events, sceneVersion: 4 })
  assert.equal(freshness.sceneVersion, 4)
  assert.equal(freshness.turns, 3)
  assert.equal(freshness.staleAfter, SCENE_STALE_TURNS)
  // M8-J：aged 只表示「距上次确认已达阈值」；stale 是它的兼容别名，不再表示失效。
  assert.equal(freshness.aged, true)
  assert.equal(freshness.stale, freshness.aged)
  assert.equal(freshness.confirmed, true)
  assert.equal(freshness.confirmState, 'aged')
  assert.equal(sceneFreshnessNote({ turns: freshness.turns }), sceneFreshnessNote({ turns: 3 }))
})

test('未确认场景不产生年龄判定，四种状态互斥', () => {
  const turns = [turn(4), turn(4), turn(4)]
  const absent = sceneFreshness({ events: turns, sceneVersion: 4, scene: { time: '', location: '', light: '', sound: '', present: [] } })
  assert.equal(absent.confirmed, false)
  assert.equal(absent.aged, false)
  assert.equal(absent.confirmState, 'unconfirmed-established')
  assert.equal(absent.committedTurns, 3)

  const empty = sceneFreshness({ events: [], sceneVersion: 1, scene: { time: '', location: '', light: '', sound: '', present: [] } })
  assert.equal(empty.confirmState, 'unconfirmed-establishing')

  const presentOnly = sceneFreshness({ events: [], sceneVersion: 1, scene: { time: '', location: '', light: '', sound: '', present: ['奥琳'] } })
  assert.equal(presentOnly.confirmed, true)
  assert.equal(presentOnly.confirmState, 'confirmed')
  assert.equal(sceneFreshness({ events: [], sceneVersion: 1, scene: null }).confirmState, 'unconfirmed-establishing')
})
