import test from 'node:test'
import assert from 'node:assert/strict'
import {
  RESIDENCY,
  emptyResidencyState,
  residencyFor,
  residencyMaterialPlan,
  transitionResidency,
  residencyStateOf,
} from '../stage2/residency.js'

function accept(state, input) {
  const result = transitionResidency(state, input)
  assert.equal(result.ok, true, result.reason ?? 'transition should succeed')
  return result
}

function evidence(kind, ref, sourceSeq = 1) {
  return [{ kind, ref, sourceSeq }]
}

test('T1 短期日常离场：真由留在家保持 active-offstage，晚上回家恢复 present，只保留状态档案', () => {
  let state = emptyResidencyState()
  state = accept(state, {
    characterId: 'mayu', to: RESIDENCY.PRESENT, sourceSeq: 1,
    evidence: evidence('scene-confirmation', 'author:present-morning'),
  }).state
  // 作者早上去学校，真由当天放假在家：已确认离开现场、仍属当前活动范围。
  state = accept(state, {
    characterId: 'mayu', to: RESIDENCY.ACTIVE_OFFSTAGE, sourceSeq: 2,
    reason: '白天各自活动，晚上预计见面',
    evidence: evidence('leave-with-activity', 'author:school-day', 2),
  }).state
  assert.equal(state.characters.mayu.status, 'active-offstage')
  assert.equal(residencyFor({ characterId: 'mayu', state }).effective, 'active-offstage')
  const away = residencyMaterialPlan({ characterId: 'mayu', state })
  assert.equal(away.material, 'runtime-mini')
  assert.equal(away.status, 'active-offstage')
  // 不得因为当天未再提及就自动降级：空证据转换被拒绝。
  const blocked = transitionResidency(state, {
    characterId: 'mayu', to: RESIDENCY.LONG_TERM_ABSENT, sourceSeq: 3,
    evidence: evidence('insufficient', 'no-mention'),
  })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.code, 'evidence-kind-mismatch')
  // 未确认的在场名单不改变驻留。
  assert.equal(residencyFor({ characterId: 'mayu', state, presence: { status: 'unconfirmed' } }).effective, 'active-offstage')
  // 晚上作者回家：确认真由返回现场。
  state = accept(state, {
    characterId: 'mayu', to: RESIDENCY.PRESENT, sourceSeq: 4,
    evidence: evidence('return', 'author:home-evening', 4),
  }).state
  const home = residencyMaterialPlan({ characterId: 'mayu', state })
  assert.equal(home.material, 'full')
  assert.equal(state.characters.mayu.status, 'present')
  assert.equal(state.characters.mayu.lastKnown, 'present')
  assert.equal(state.characters.mayu.asOfSeq, 4)
  // 人物状态档案仍在，未生成/持久化“小卡”字符串。
  assert.equal(JSON.stringify(state).includes('dynamicCard'), false)
})

test('T2 短期出差：空间距离变远不自动变成 long-term-absent', () => {
  let state = emptyResidencyState()
  state = accept(state, {
    characterId: 'reina', to: RESIDENCY.PRESENT, sourceSeq: 1,
    evidence: evidence('scene-confirmation', 'author:home'),
  }).state
  state = accept(state, {
    characterId: 'reina', to: RESIDENCY.ACTIVE_OFFSTAGE, sourceSeq: 2,
    reason: '短期出差，周末回来',
    evidence: evidence('schedule', 'author:short-trip', 2),
  }).state
  // 场景物理名单确认她不在现场，不等于长期离场。
  const view = residencyFor({ characterId: 'reina', state, presence: { status: 'none' } })
  assert.equal(view.effective, 'active-offstage')
  assert.equal(residencyMaterialPlan({ characterId: 'reina', state, presence: { status: 'none' } }).material, 'runtime-mini')
  // 仅因轮数/距离/未提及的转换没有任何接口，也不接受无关证据。
  const byDistance = transitionResidency(state, {
    characterId: 'reina', to: RESIDENCY.LONG_TERM_ABSENT, sourceSeq: 3,
    evidence: evidence('stale', 'distance:500km'),
  })
  assert.equal(byDistance.ok, false)
  assert.equal(byDistance.code, 'evidence-kind-mismatch')
  // 明确新的近期互动安排仍是 active-offstage，不是 long-term。
  const still = transitionResidency(state, {
    characterId: 'reina', to: RESIDENCY.LONG_TERM_ABSENT, sourceSeq: 3,
    evidence: evidence('schedule', 'weekend-plan'),
  })
  assert.equal(still.ok, false)
})

test('T3 长期迁居：完整卡退出持续驻留、无运行时小卡；只留状态档案与轻量锚点', () => {
  let state = emptyResidencyState()
  state = accept(state, {
    characterId: 'reina', to: RESIDENCY.LONG_TERM_ABSENT, sourceSeq: 5,
    reason: '已搬到国外长期生活，脱离当前近期活动范围',
    evidence: evidence('long-term-move', 'story-commit:chapter-9', 5),
  }).state
  const plan = residencyMaterialPlan({ characterId: 'reina', state, presence: { status: 'none' } })
  assert.equal(plan.effective, 'long-term-absent')
  assert.equal(plan.material, 'anchor-only')
  assert.notEqual(plan.material, 'runtime-mini')
  // 长期离场不意味着 deleted：档案/锚点仍在。
  assert.equal(state.characters.reina.status, 'long-term-absent')
  assert.equal(state.transitions.at(-1).from, 'unknown')
  // 转换到 present 必须有返回/作者/场景确认证据；长期离场本身不自动触发。
  const noEvidence = transitionResidency(state, {
    characterId: 'reina', to: RESIDENCY.PRESENT, sourceSeq: 6, evidence: [],
  })
  assert.equal(noEvidence.ok, false)
  assert.equal(noEvidence.code, 'evidence-missing')
})

test('T4 未知状态保护：无证据、未提及、名单未列出都不会降级', () => {
  let state = emptyResidencyState()
  state = accept(state, {
    characterId: 'mayu', to: RESIDENCY.PRESENT, sourceSeq: 1,
    evidence: evidence('scene-confirmation', 'author:present'),
  }).state
  state = accept(state, {
    characterId: 'mayu', to: RESIDENCY.UNKNOWN, sourceSeq: 2,
    reason: '场景记录失效，无法确认是否仍在现场',
    evidence: evidence('stale', 'scene:version-3', 2),
  }).state
  assert.equal(state.characters.mayu.status, 'unknown')
  assert.equal(state.characters.mayu.lastKnown, 'present')
  // Unknown 保留此前有效驻留 present。
  assert.equal(residencyFor({ characterId: 'mayu', state, presence: { status: 'unconfirmed' } }).effective, 'present')
  assert.equal(residencyMaterialPlan({ characterId: 'mayu', state, presence: { status: 'unconfirmed' } }).material, 'full')
  // 未列出名单不是“无人”，不改变驻留。
  assert.equal(residencyFor({ characterId: 'mayu', state, presence: { status: 'unlisted' } }).effective, 'present')
  // 从未有过有效状态的人物：unknown 且没有 effective，最小资料。
  const fresh = residencyMaterialPlan({ characterId: 'newcomer', state: emptyResidencyState() })
  assert.equal(fresh.effective, 'unknown')
  assert.equal(fresh.material, 'anchor-only')
  // 不能拿“冲突”证据升级为 present。
  const bad = transitionResidency(state, {
    characterId: 'mayu', to: RESIDENCY.PRESENT, sourceSeq: 3,
    evidence: evidence('conflict', 'two-reports'),
  })
  assert.equal(bad.ok, false)
  assert.equal(bad.code, 'evidence-kind-mismatch')
})

test('T5 重新参与：long-term-absent → active-offstage → present，版本递增且重建资料', () => {
  let state = emptyResidencyState()
  state = accept(state, {
    characterId: 'reina', to: RESIDENCY.LONG_TERM_ABSENT, sourceSeq: 5,
    evidence: evidence('long-term-move', 'story:move', 5),
  }).state
  const beforeRevision = state.characters.reina.revision
  // 出现新的实际参与安排。
  state = accept(state, {
    characterId: 'reina', to: RESIDENCY.ACTIVE_OFFSTAGE, sourceSeq: 8,
    reason: '因工作项目回到本市，周末与作者见面',
    evidence: evidence('return-to-activity', 'story:return-plan', 8),
    expectedRevision: beforeRevision,
  }).state
  assert.equal(state.characters.reina.status, 'active-offstage')
  assert.equal(state.characters.reina.revision, beforeRevision + 1)
  assert.equal(residencyMaterialPlan({ characterId: 'reina', state }).material, 'runtime-mini')
  // 确认返回现场。
  state = accept(state, {
    characterId: 'reina', to: RESIDENCY.PRESENT, sourceSeq: 9,
    evidence: evidence('scene-confirmation', 'author:arrival', 9),
  }).state
  assert.equal(state.characters.reina.status, 'present')
  assert.equal(residencyMaterialPlan({ characterId: 'reina', state }).material, 'full')
  assert.equal(state.transitions.length, 3)
  assert.deepEqual(state.transitions.map(item => item.to), ['long-term-absent', 'active-offstage', 'present'])
})

test('状态机校验：非法证据、CAS、声明者与同态转换', () => {
  let state = emptyResidencyState()
  state = accept(state, {
    characterId: 'a', to: RESIDENCY.PRESENT, sourceSeq: 1,
    evidence: evidence('scene-confirmation', 'author:start', 1),
  }).state
  const stale = transitionResidency(state, {
    characterId: 'a', to: RESIDENCY.ACTIVE_OFFSTAGE, sourceSeq: 2,
    expectedRevision: 99,
    evidence: evidence('leave-with-activity', 'author:leave', 2),
  })
  assert.equal(stale.ok, false)
  assert.equal(stale.code, 'revision-conflict')
  const model = transitionResidency(state, {
    characterId: 'a', to: RESIDENCY.ACTIVE_OFFSTAGE, sourceSeq: 2,
    declaredBy: 'model', evidence: evidence('leave-with-activity', 'model:guess', 2),
  })
  assert.equal(model.ok, false)
  assert.equal(model.code, 'invalid-declarer')
  const noSeq = transitionResidency(state, {
    characterId: 'a', to: RESIDENCY.ACTIVE_OFFSTAGE,
    evidence: evidence('leave-with-activity', 'author:leave', 2),
  })
  assert.equal(noSeq.ok, false)
  assert.equal(noSeq.code, 'source-seq-missing')
  const same = transitionResidency(state, {
    characterId: 'a', to: RESIDENCY.PRESENT, sourceSeq: 2,
    evidence: evidence('scene-confirmation', 'author:again', 2),
  })
  assert.equal(same.ok, false)
  assert.equal(same.code, 'no-transition')
  // 旧 activeScope 不是四态；不自动迁移成 present。
  assert.deepEqual(residencyStateOf({ stage2: { activeScope: ['a'] } }), emptyResidencyState())
})
