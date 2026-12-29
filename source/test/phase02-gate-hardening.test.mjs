import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeBoundEvent, CARDS } from '../../probes/lib/bound.mjs'
import { resolveEventText } from '../semantic/resolve.js'
import { gateCandidates } from '../semantic/gate.js'

// Phase 02 F-01/F-02/F-06/F-07 聚焦回归：书面文本不冒充口声、同场不等于听见、
// 强归属才可硬拒、受话与权限依据可审计。所有夹具均为合成文本。
const CAST = new Map(CARDS.map(card => [card.id, card]))
const QUOTE = '明天改走东侧路线，通知码是石径九。'

function run(body, { speakerId = 'xu', hearerId = 'ye', present = ['许诚', '叶宁', '程安'], state = '', reception = 'full', proposition = QUOTE, type = 'H' } = {}) {
  const fixture = makeBoundEvent({
    storyId: 's', sessionId: 'session', seq: 2, turn: 3, body, present,
    scene: { time: '傍晚', location: '测绘站', sound: '安静' }, state,
  })
  const resolved = resolveEventText(fixture.event, { nativeEvents: fixture.nativeEvents })
  const start = resolved.text.indexOf(QUOTE)
  assert.ok(start >= 0, 'quote must exist in fixture body')
  const end = start + QUOTE.length
  return gateCandidates({
    candidates: [{ cid: 'c1', type, eventId: fixture.event.id, hearerId, speakerId, start, end, quote: QUOTE, reception, basis: 'explicit', proposition }],
    batch: new Map([[fixture.event.id, { event: fixture.event, resolved, present, turnSeq: 3 }]]),
    cast: CAST, aliases: [], activeIds: new Set([fixture.event.id]),
  })
}

test('F-01 书面/印刷/电子文本不作为口头 H 接收', () => {
  for (const body of [
    `许诚看着纸条，上面写着：“${QUOTE}”叶宁点头。`,
    `叶宁打开手机，屏幕上显示着：“${QUOTE}”许诚站在旁边。`,
    `许诚翻开档案，报告上写着：“${QUOTE}”叶宁在外间等着。`,
    `叶宁收到一条短信，内容是：“${QUOTE}”许诚放下手机。`,
  ]) {
    const result = run(body)
    assert.equal(result.accepted.length, 0, body)
    assert.equal(result.rejected[0].reason, 'non-spoken-text', body)
  }
  // 引语后紧邻的“写在黑板上/屏幕上显示”同样识别为书面呈现。
  const post = run(`“${QUOTE}”这句话写在黑板上，字迹很重。`)
  assert.equal(post.accepted.length, 0)
  assert.equal(post.rejected[0].reason, 'non-spoken-text')
  assert.equal(post.rejected[0].nonSpokenWhere, 'after')
})

test('F-01 正文提到纸笔/屏幕但人物确实开口（含朗读）时不误杀', () => {
  const spoken = run(`许诚把纸条放下，抬头说：“${QUOTE}”叶宁点头。`)
  assert.equal(spoken.accepted.length, 1)
  assert.equal(spoken.rejected.some(item => item.reason === 'non-spoken-text'), false)
  const readAloud = run(`许诚展开信纸，念道：“${QUOTE}”叶宁点头。`)
  assert.equal(readAloud.accepted.length, 1)
  assert.equal(readAloud.rejected.some(item => item.reason === 'non-spoken-text'), false)
  const readTo = run(`许诚把纸条上的字念给叶宁听：“${QUOTE}”`)
  assert.equal(readTo.accepted.length, 1)
  assert.equal(readTo.rejected.some(item => item.reason === 'non-spoken-text'), false)
})

test('F-02 明确听不见/耳罩/隔墙/门外分离拒绝为 hearing-barrier', () => {
  const earCover = run(`叶宁戴着隔音耳罩，听不见。许诚说：“${QUOTE}”叶宁没有反应。`)
  assert.equal(earCover.accepted.length, 0)
  assert.equal(earCover.rejected[0].reason, 'hearing-barrier')
  const nothingHeard = run(`许诚说：“${QUOTE}”叶宁什么也没听见，低头翻着册子。`)
  assert.equal(nothingHeard.accepted.length, 0)
  assert.equal(nothingHeard.rejected[0].reason, 'hearing-barrier')
  const wall = run(`许诚隔着墙说：“${QUOTE}”叶宁在隔壁整理卷宗。`)
  assert.equal(wall.accepted.length, 0)
  assert.equal(wall.rejected[0].reason, 'hearing-barrier')
  const door = run(`许诚站在门外说：“${QUOTE}”叶宁留在屋里整理卷宗。`)
  assert.equal(door.accepted.length, 0)
  assert.equal(door.rejected[0].reason, 'hearing-barrier')
  assert.equal(door.rejected[0].hearingScope, 'separation')
})

test('F-02 普通直接对话、否定耳罩与同在门外不误拒', () => {
  for (const body of [
    `许诚说：“${QUOTE}”叶宁点头。`,
    `叶宁没有戴耳罩，听得很清楚。许诚说：“${QUOTE}”叶宁点头。`,
    `许诚站在门外说：“${QUOTE}”叶宁站在门外听着。`,
  ]) {
    const result = run(body)
    assert.equal(result.accepted.length, 1, body)
    assert.equal(result.rejected.some(item => item.reason === 'hearing-barrier'), false, body)
  }
})

test('F-02 没听清/只听到一半区分 full 与 partial', () => {
  const body = `许诚说：“${QUOTE}”叶宁没听清，只听到一半。`
  const asFull = run(body)
  assert.equal(asFull.accepted.length, 0)
  assert.equal(asFull.rejected[0].reason, 'hearing-partial')
  assert.equal(asFull.rejected[0].hearingScope, 'hearer')
  const asPartial = run(body, { reception: 'partial', proposition: '明天改走东侧路线' })
  assert.equal(asPartial.accepted.length, 1)
  assert.equal(asPartial.accepted[0].reception, 'partial')
  assert.equal(asPartial.accepted[0].proposition, '明天改走东侧路线')
})

test('F-06 强归属（前置/后置）仍硬拒明显错误的说话人', () => {
  const pre = run(`许诚说：“${QUOTE}”叶宁点头。`, { speakerId: 'cheng' })
  assert.equal(pre.accepted.length, 0)
  assert.equal(pre.rejected[0].reason, 'speaker-conflict')
  assert.equal(pre.rejected[0].inferredSpeakerId, 'xu')
  const post = run(`“${QUOTE}”许诚说。`, { speakerId: 'cheng' })
  assert.equal(post.accepted.length, 0)
  assert.equal(post.rejected[0].reason, 'speaker-conflict')
  assert.equal(post.rejected[0].inferredSpeakerId, 'xu')
})

test('F-07 仅强归属+明确受话（或渠道回执）给出权限依据；同场/弱线索/模型归属只记 none', () => {
  // 明确受话：告诉 → told；对…说 → direct-address。
  const told = run(`许诚告诉叶宁：“${QUOTE}”`)
  assert.equal(told.accepted.length, 1)
  assert.equal(told.accepted[0].permissionAuthority, 'told')
  assert.equal(told.accepted[0].attributionBasis, 'told')
  assert.equal(told.accepted[0].attributionStrength, 'strong')
  assert.equal(told.accepted[0].evidenceClass, 'explicit')
  assert.deepEqual(told.accepted[0].addressedTo, ['ye'])

  const direct = run(`许诚对叶宁说：“${QUOTE}”`)
  assert.equal(direct.accepted.length, 1)
  assert.equal(direct.accepted[0].permissionAuthority, 'direct-address')
  assert.equal(direct.accepted[0].attributionBasis, 'direct-address')
  assert.deepEqual(direct.accepted[0].addressedTo, ['ye'])

  // 强归属但只是同场、没有明确受话：不得作为授权依据。
  const sameScene = run(`许诚说：“${QUOTE}”叶宁点头。`)
  assert.equal(sameScene.accepted.length, 1)
  assert.equal(sameScene.accepted[0].attributionStrength, 'strong')
  assert.equal(sameScene.accepted[0].attributionBasis, 'physical-presence')
  assert.equal(sameScene.accepted[0].evidenceClass, 'explicit')
  assert.equal(sameScene.accepted[0].permissionAuthority, 'none')
  assert.deepEqual(sameScene.accepted[0].addressedTo, [])

  // 弱线索（未具名发言主语）只记录，不授权、不硬拒。
  const weak = run(`程安抬起头，有人开口：“${QUOTE}”叶宁点头。`)
  assert.equal(weak.accepted.length, 1)
  assert.equal(weak.accepted[0].attributionStrength, 'weak')
  assert.equal(weak.accepted[0].attributionBasis, 'weak-heuristic')
  assert.equal(weak.accepted[0].evidenceClass, 'weak-heuristic')
  assert.equal(weak.accepted[0].permissionAuthority, 'none')
  assert.equal(weak.accepted[0].speakerAttributionRule, 'current-unnamed-speaker')

  // 模型自述说话人、正文无任何线索：不授权。
  const modelOnly = run(`雨落在窗上。“${QUOTE}”叶宁点头。`)
  assert.equal(modelOnly.accepted.length, 1)
  assert.equal(modelOnly.accepted[0].attributionStrength, 'model-only')
  assert.equal(modelOnly.accepted[0].attributionBasis, 'model-only')
  assert.equal(modelOnly.accepted[0].evidenceClass, 'model-only')
  assert.equal(modelOnly.accepted[0].permissionAuthority, 'none')
  assert.deepEqual(modelOnly.accepted[0].addressedTo, [])
})
