import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeBoundEvent, CARDS } from '../../probes/lib/bound.mjs'
import { resolveEventText } from '../semantic/resolve.js'
import { gateCandidates } from '../semantic/gate.js'

// Phase 03 复查 F-07/F-08：被否定的“告诉/对…说”不得成为受话证据，
// 更不能把 author 不知情声明解除为人物当前认知。
const CAST = new Map(CARDS.map(card => [card.id, card]))
const QUOTE = '明天改走东侧路线，通知码是石径九。'

function run(body) {
  const fixture = makeBoundEvent({
    storyId: 's', sessionId: 'session', seq: 2, turn: 3, body,
    present: ['许诚', '叶宁', '程安'],
    scene: { time: '傍晚', location: '测绘站', sound: '安静' }, state: '',
  })
  const resolved = resolveEventText(fixture.event, { nativeEvents: fixture.nativeEvents })
  const start = resolved.text.indexOf(QUOTE)
  assert.ok(start >= 0)
  return gateCandidates({
    candidates: [{
      cid: 'c1', type: 'H', eventId: fixture.event.id, hearerId: 'ye', speakerId: 'xu',
      start, end: start + QUOTE.length, quote: QUOTE, reception: 'full', basis: 'explicit', proposition: QUOTE,
    }],
    batch: new Map([[fixture.event.id, { event: fixture.event, resolved, present: ['许诚', '叶宁', '程安'], turnSeq: 3 }]]),
    cast: CAST, aliases: [], activeIds: new Set([fixture.event.id]),
  })
}

test('F-07 引语后“没有告诉叶宁”不产生 told 受话依据', () => {
  const result = run(`许诚说：“${QUOTE}”但他没有告诉叶宁。叶宁站在旁边。`)
  assert.equal(result.accepted.length, 1)
  assert.equal(result.accepted[0].permissionAuthority, 'none')
  assert.equal(result.accepted[0].attributionBasis, 'physical-presence')
  assert.deepEqual(result.accepted[0].addressedTo, [])
})

test('F-07 “对程安说…没有告诉叶宁”不把叶宁当受话人', () => {
  const result = run(`许诚对程安说：“${QUOTE}”许诚没有告诉叶宁。`)
  assert.equal(result.accepted.length, 1)
  assert.equal(result.accepted[0].permissionAuthority, 'none')
  assert.equal(result.accepted[0].attributionBasis, 'physical-presence')
})

test('F-07 否定只作用于所在分句；后一分句明确告诉仍记录受话依据', () => {
  const result = run(`许诚没有犹豫，告诉叶宁：“${QUOTE}”`)
  assert.equal(result.accepted.length, 1)
  assert.equal(result.accepted[0].attributionBasis, 'told')
  assert.deepEqual(result.accepted[0].addressedTo, ['ye'])
  // 该句说话人归属只有 model-only，按 F-06 不得据此解除作者限制；
  // 这里只验证否定没有跨越分句吞掉后一分句的受话证据。
  assert.equal(result.accepted[0].attributionStrength, 'model-only')
  assert.equal(result.accepted[0].permissionAuthority, 'none')
})
