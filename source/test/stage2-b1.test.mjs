/**
 * B1：四态在场语义的消费面回归。
 *
 * 四个状态是：listed / none / unlisted / unconfirmed。核心约束：
 * - unlisted / unconfirmed 不是“无人”，不得据此清空/降级人物、公开秘密或断言谁不在场；
 * - none 是作者明确确认现场无人，但也不等于清除核心卡或长期记忆；
 * - legacy 场景（没有 presence 对象）继续按旧的 present 数组解释。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { buildStandingView } from '../standing.js'
import { buildStoryRoster } from '../story-roster.js'
import { resolveMemoryAudience } from '../memory-visibility.js'
import { sceneConfirmed, sceneFreshness, SCENE_CONFIRM_STATE } from '../scene-freshness.js'
import {
  COMMUNICATION_VERSION, SCENE_ANCHOR_VERSION, SCENE_ANCHOR_VERSION_V2,
  buildSceneAnchor, communicationHash, verifySceneAnchor,
} from '../communication.js'
import { planBatch, semanticConfig } from '../semantic/scheduler.js'
import { buildBatchRequest } from '../semantic/protocol.js'
import { gateCandidates } from '../semantic/gate.js'

const CARDS = [
  { id: 'a', name: '甲', raw: '# 角色卡：甲\n\n## 目标\n- 弄清事情的来由。\n' },
  { id: 'b', name: '乙', raw: '# 角色卡：乙\n\n## 目标\n- 守住自己的约定。\n' },
]

test('B1 standing：unlisted/unconfirmed 空名单按全卡兜底，不产生“已不在场”推断', () => {
  const unlisted = buildStandingView({ cards: CARDS, present: [], presentUnlisted: true })
  assert.equal(unlisted.presentSource, 'cast-unlisted')
  assert.deepEqual(unlisted.displayedCardIds.sort(), ['a', 'b'])
  assert.deepEqual(unlisted.absentFromPresent, [])
  assert.match(unlisted.text, /甲/)
  assert.match(unlisted.text, /乙/)

  const unconfirmed = buildStandingView({ cards: CARDS, present: [], presentUnconfirmed: true })
  assert.equal(unconfirmed.presentSource, 'cast-unconfirmed')
  assert.deepEqual(unconfirmed.displayedCardIds.sort(), ['a', 'b'])
  assert.deepEqual(unconfirmed.absentFromPresent, [])

  // 旧调用（无四态标记）的空名单仍保留原义，不能被“全卡兜底”污染回归。
  const legacyEmpty = buildStandingView({ cards: CARDS, present: [] })
  assert.equal(legacyEmpty.text, '')
  assert.deepEqual(legacyEmpty.displayedCardIds, [])
})

test('B1 roster：四态文案与状态明确区分，none 不等于 unlisted', () => {
  const listed = buildStoryRoster({
    coreCards: CARDS, presence: { status: 'listed', names: ['甲'] }, confirmed: true,
  })
  assert.equal(listed.presentStatus, 'listed')
  assert.equal(listed.presentListed, true)
  assert.equal(listed.presentNone, false)
  assert.match(listed.text, /甲/)

  const none = buildStoryRoster({
    coreCards: CARDS, presence: { status: 'none', names: [] }, confirmed: true,
  })
  assert.equal(none.presentStatus, 'none')
  assert.equal(none.presentNone, true)
  assert.equal(none.presentListed, false)
  assert.match(none.text, /作者明确确认现场无人/)

  const unlisted = buildStoryRoster({
    coreCards: CARDS, presence: { status: 'unlisted', names: [] }, confirmed: true,
  })
  assert.equal(unlisted.presentStatus, 'unlisted')
  assert.equal(unlisted.presentNone, false)
  assert.equal(unlisted.presentListed, false)
  assert.match(unlisted.text, /未列出/)
  assert.doesNotMatch(unlisted.text, /作者明确确认现场无人/)

  const unconfirmed = buildStoryRoster({
    coreCards: CARDS, presence: { status: 'unconfirmed', names: [] }, confirmed: false,
  })
  assert.equal(unconfirmed.presentStatus, 'unconfirmed')
  assert.equal(unconfirmed.presentNone, false)
  assert.match(unconfirmed.text, /尚未/)
})

test('B1 记忆受众：unlisted/unconfirmed 必须 fail-closed，none 只保留视角卡', () => {
  const storyFormal = { mode: 'formal', viewpointCardId: 'a' }
  const unlisted = resolveMemoryAudience({
    story: storyFormal,
    scene: { presence: { status: 'unlisted', names: [] }, present: [] },
    cast: CARDS,
  })
  assert.equal(unlisted.determinate, false)
  assert.equal(unlisted.reason, 'presence-unknown')
  assert.equal(unlisted.presenceStatus, 'unlisted')
  assert.ok(!unlisted.presentCardIds.includes('b'))

  const unconfirmed = resolveMemoryAudience({
    story: storyFormal,
    scene: { presence: { status: 'unconfirmed', names: [] }, present: [] },
    cast: CARDS,
  })
  assert.equal(unconfirmed.determinate, false)
  assert.equal(unconfirmed.reason, 'presence-unknown')

  const none = resolveMemoryAudience({
    story: storyFormal,
    scene: { presence: { status: 'none', names: [] }, present: [] },
    cast: CARDS,
  })
  assert.equal(none.determinate, true)
  assert.deepEqual(none.presentCardIds, ['a'])
  assert.equal(none.presenceStatus, 'none')

  // legacy：没有 presence 对象时仍按 present 数组解析。
  const legacy = resolveMemoryAudience({
    story: storyFormal,
    scene: { present: ['乙'] },
    cast: CARDS,
  })
  assert.equal(legacy.determinate, true)
  assert.equal(legacy.presenceStatus, 'legacy')
  assert.ok(legacy.presentCardIds.includes('b'))
})

test('B1 场景新鲜度：unlisted 不把确认场景降为未确认，unconfirmed 保持未确认', () => {
  assert.equal(sceneConfirmed({ presence: { status: 'listed', names: ['甲'] } }), true)
  assert.equal(sceneConfirmed({ presence: { status: 'none', names: [] } }), true)
  assert.equal(sceneConfirmed({ presence: { status: 'unlisted', names: [] } }), true)
  assert.equal(sceneConfirmed({ presence: { status: 'unconfirmed', names: [] } }), false)

  const unlisted = sceneFreshness({ scene: { presence: { status: 'unlisted', names: [] } }, events: [] })
  assert.equal(unlisted.confirmed, true)
  assert.equal(unlisted.confirmState, SCENE_CONFIRM_STATE.CONFIRMED)

  const unconfirmed = sceneFreshness({ scene: { presence: { status: 'unconfirmed', names: [] } }, events: [] })
  assert.equal(unconfirmed.confirmed, false)
  assert.equal(unconfirmed.confirmState, SCENE_CONFIRM_STATE.ESTABLISHING)

  // legacy 文本确认路径保持。
  assert.equal(sceneConfirmed({ time: '傍晚', location: '教室', light: '', sound: '', present: [] }), true)
  assert.equal(sceneConfirmed({ time: '', location: '', light: '', sound: '', present: [] }), false)
})

test('B1 场景锚：v2 固定四态，篡改与非法状态拒绝，legacy v1 仍可验证', () => {
  const scene = {
    time: '傍晚', location: '教室', light: '暖', sound: '静',
    presence: { status: 'unlisted', names: [], declared: true, source: 'author', sourceSeq: 2, version: 'presence-v1' },
    present: [],
  }
  const anchor = buildSceneAnchor(scene)
  assert.equal(anchor.version, SCENE_ANCHOR_VERSION_V2)
  assert.equal(verifySceneAnchor({ scene, sceneAnchor: anchor }).ok, true)

  const tampered = {
    ...anchor,
    snapshot: { ...anchor.snapshot, presence: { ...anchor.snapshot.presence, status: 'none' } },
  }
  assert.equal(verifySceneAnchor({ scene, sceneAnchor: tampered }).ok, false)

  const invalid = {
    ...anchor,
    snapshot: { ...anchor.snapshot, presence: { ...anchor.snapshot.presence, status: 'bogus' } },
  }
  assert.equal(verifySceneAnchor({ scene, sceneAnchor: invalid }).ok, false)

  const legacyScene = { time: '傍晚', location: '教室', light: '暖', sound: '静', present: ['甲'] }
  const legacyAnchor = buildSceneAnchor(legacyScene)
  assert.equal(legacyAnchor.version, SCENE_ANCHOR_VERSION)
  assert.equal(verifySceneAnchor({ scene: legacyScene, sceneAnchor: legacyAnchor }).ok, true)
})

test('B1 调度：unlisted 不产生 unknown-overlap，listed 才可能触发', () => {
  const fact = { id: 'f1', proposition: '秘密基地在北边', secretFrom: ['b'] }
  const makeTurn = (presenceStatus, names) => ({
    id: 'e-1', kind: 'turn', seq: 1, status: 'committed',
    evidence: {
      quote: '乙说：秘密基地在北边。',
      communication: {
        request: {
          scene: { presence: { status: presenceStatus, names }, present: names },
        },
      },
    },
  })
  const config = semanticConfig({ every: 99, trigger: { allowUnknownOverlap: true, minOverlap: 1 } })
  const listed = planBatch({
    events: [makeTurn('listed', ['乙'])],
    passes: [],
    config,
    facts: [fact],
    cast: CARDS,
  })
  assert.equal(listed.due, true)
  assert.equal(listed.kind, 'unknown-overlap')

  const unlisted = planBatch({
    events: [makeTurn('unlisted', [])],
    passes: [],
    config,
    facts: [fact],
    cast: CARDS,
  })
  assert.equal(unlisted.due, false)
  assert.equal(unlisted.reason, 'below-window-no-trigger-hit')
})

test('B1 批次文本：unlisted/unconfirmed/none 在批量提示中不缩写为“（无）”', () => {
  const ev = (id, presenceStatus, present) => ({
    eventId: id, turnSeq: 1, seq: 1, presenceStatus, present,
    location: '教室', time: '傍晚', tier: 'full', text: '甲说：“你好。”',
  })
  const request = buildBatchRequest({
    storyId: 'story-b1', batchId: 'b1', trigger: { kind: 'batch-window' },
    window: [{ id: 'e-1' }],
    cast: CARDS,
    events: [
      ev('e-1', 'unlisted', []),
      ev('e-2', 'unconfirmed', []),
      ev('e-3', 'none', []),
      ev('e-4', 'listed', ['甲', '乙']),
    ],
  })
  assert.match(request.user, /在场：未列出（不表示无人）/)
  assert.match(request.user, /在场：未确认/)
  assert.match(request.user, /在场：（无）/)
  assert.match(request.user, /在场：甲、乙/)
})

function sealedTurn({ body, presenceStatus, present, eventId = 'e-000002' }) {
  const textHash = communicationHash(body)
  const requestText = '现场正文'
  const request = {
    storyId: 'story-b1', sessionId: 'session-b1', ledgerSeq: 1, turn: 1, sceneVersion: 1,
    scene: {
      time: '傍晚', location: '教室', light: '暖', sound: '静',
      presence: { status: presenceStatus, names: presenceStatus === 'listed' ? present : [] },
      present,
    },
    requestMessage: {
      id: 'msg-req', text: requestText,
      source: { kind: 'roleplay-lab/context', textHash: communicationHash(requestText) },
    },
  }
  const completion = { messageSeq: 5, turnSeq: 2, textHash }
  const bodyWithSeal = { version: COMMUNICATION_VERSION, status: 'bound', request, completion }
  const communication = { ...bodyWithSeal, seal: communicationHash(bodyWithSeal) }
  const event = {
    id: eventId, kind: 'turn', seq: 2, storyId: 'story-b1',
    evidence: { sessionId: 'session-b1', messageSeq: 5, turnSeq: 2, textHash, communication },
  }
  const cast = new Map(CARDS.map(card => [card.id, card]))
  const batch = new Map([[eventId, {
    event, turnSeq: 1, present,
    presenceStatus,
    resolved: { tier: 'full', verified: true, textHash, text: body },
  }]])
  return { event, batch, cast, body }
}

test('B1 物理 H：unlisted/unconfirmed 不得按空名单否定在场，listed 才可走物理在场', () => {
  const body = '甲对乙说：“你好。”'
  const quote = '你好。'
  const start = body.indexOf(quote)
  const candidate = {
    eventId: 'e-000002', type: 'H', speakerId: 'a', hearerId: 'b',
    quote, start, end: start + quote.length, reception: 'full',
    proposition: quote, confidence: 0.9, channelId: null, messageId: null,
  }
  const gate = (presenceStatus, present) => {
    const { batch, cast } = sealedTurn({ body, presenceStatus, present })
    return gateCandidates({
      candidates: [candidate], batch, cast, aliases: [], activeIds: new Set(['e-000002']),
    })
  }

  const unlisted = gate('unlisted', [])
  assert.equal(unlisted.accepted.length, 0)
  assert.equal(unlisted.rejected[0].reason, 'presence-unknown')

  const unconfirmed = gate('unconfirmed', [])
  assert.equal(unconfirmed.accepted.length, 0)
  assert.equal(unconfirmed.rejected[0].reason, 'presence-unknown')

  const none = gate('none', [])
  assert.equal(none.accepted.length, 0)
  assert.equal(none.rejected[0].reason, 'hearer-not-in-scene')

  const listed = gate('listed', ['甲', '乙'])
  assert.equal(listed.accepted.length, 1)
  assert.equal(listed.accepted[0].characterId, 'b')
  assert.equal(listed.accepted[0].proofBasis, 'physical-presence')
})
