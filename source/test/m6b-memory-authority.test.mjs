import test from 'node:test'
import assert from 'node:assert/strict'
import { buildMemoryIndex, selectMemory, formatMemoryFrame } from '../memory.js'
import { authorInputTrustFor, digest } from '../evidence.js'
import { buildTurnEvent } from '../store.js'

const turn = (id, seq, quote, authorScope, extra = {}) => ({
  id, seq, kind: 'turn', authority: 'prose', status: 'committed',
  summary: '', authorScope, evidence: { quote, quoteHash: 'q', textHash: 't', textChars: quote.length, messageSeq: seq },
  ...extra,
})

const factEvent = (id, seq, proposition) => ({
  id, seq, kind: 'author', authority: 'author', derivation: 'author-edit', status: 'committed',
  summary: '', facts: [{ proposition }], knowledgeEffects: [],
})

const cards = [
  { id: 'yu', name: '久美子' },
  { id: 'rin', name: '丽奈' },
]

const query = '钥匙 乐谱 红伞 推开门'

test('A2: unverified authorScope action cannot become an author-action memory', () => {
  const built = buildMemoryIndex({
    events: [turn('a1', 1, '雨还在下。', '我把钥匙放回桌上。')],
    cast: cards,
  })
  assert.ok(!built.docs.some(doc => doc.recallClass === 'author-action' && doc.authority === 'author'))
  const selected = selectMemory(new MemoryIndexShim(built), '我把钥匙放回桌上。')
  assert.ok(!selected.hits.some(hit => hit.text.includes('钥匙')))
  assert.ok(selected.excluded.some(item => item.reason === 'unverified-author-input'))
  assert.equal(formatMemoryFrame(selected), '')
})

test('A2: verified author input keeps normal author-action recall', () => {
  const built = buildMemoryIndex({
    events: [turn('a1', 1, '雨还在下。', '我把钥匙放回桌上。')],
    cast: cards,
    authorInputTrust: new Map([['a1', { trusted: true }]]),
  })
  const action = built.docs.find(doc => doc.recallClass === 'author-action')
  assert.equal(action.authority, 'author')
  const selected = selectMemory(new MemoryIndexShim(built), '我把钥匙放回桌上。')
  assert.ok(selected.hits.some(hit => hit.text.includes('钥匙')))
  assert.match(formatMemoryFrame(selected), /\[已核验作者行动\] 你曾做过：我把钥匙放回桌上。/)
})

test('A2: service trust map comes from the host user message, not authorText', () => {
  const authorText = '我把钥匙放回桌上。'
  const event = {
    ...buildTurnEvent({
      storyId: 'story', sessionId: 's1', turnSeq: 1, messageSeq: 5,
      authorText, assistantText: '雨还在下。',
    }),
    status: 'committed',
    id: 'a1',
  }
  const native = [{
    seq: 4, type: 'user/message',
    data: { message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: authorText }] } },
  }]
  const trusted = authorInputTrustFor({ events: [event], nativeEvents: native, sessionId: 's1', visibleSeqs: [4] })
  assert.equal(trusted.get(event.id), true)
  const built = buildMemoryIndex({ events: [event], cast: cards, authorInputTrust: trusted })
  assert.equal(built.docs.find(doc => doc.recallClass === 'author-action')?.authority, 'author')
  // 相同事件若来自别的会话或没有可见宿主输入，不能借用这条用户消息。
  assert.equal(authorInputTrustFor({ events: [event], nativeEvents: native, sessionId: 's2' }).size, 0)
  assert.equal(authorInputTrustFor({ events: [event], nativeEvents: native, sessionId: 's1', visibleSeqs: [3] }).size, 0)
})

test('A2: bound communication metadata alone does not authorize authorText', () => {
  const event = turn('a1', 1, '雨还在下。', '我把钥匙放回桌上。', {
    evidence: { quote: '雨还在下。', textHash: 't', textChars: 6, messageSeq: 1, communication: { status: 'bound', request: {} } },
  })
  const built = buildMemoryIndex({ events: [event], cast: cards })
  assert.ok(!built.docs.some(doc => doc.authority === 'author' && doc.recallClass === 'author-action'))
})

test('A3: third-person player action is not asserted NPC history', () => {
  const built = buildMemoryIndex({
    events: [turn('a1', 1, '久美子推开门走进房间。', '')],
    cast: cards,
    playerCardId: 'yu',
  })
  assert.ok(!built.docs.some(doc => doc.subjectKind === 'npc' && doc.certainty === 'asserted'))
  const player = built.docs.find(doc => doc.recallClass === 'player-action')
  assert.ok(player)
  assert.notEqual(player.authority, 'author')
  const selected = selectMemory(new MemoryIndexShim(built), query)
  assert.ok(!selected.hits.some(hit => hit.text.includes('推开门')))
  assert.ok(selected.excluded.some(item => item.reason === 'unverified-player-action'))
})

test('A3: NPC autonomy remains recalled when the player card is explicit', () => {
  const built = buildMemoryIndex({
    events: [turn('a1', 1, '丽奈合上乐谱。', '')],
    cast: cards,
    playerCardId: 'yu',
  })
  const npc = built.docs.find(doc => doc.subjectKind === 'npc')
  assert.equal(npc.certainty, 'asserted')
  const selected = selectMemory(new MemoryIndexShim(built), '乐谱')
  assert.ok(selected.hits.some(hit => hit.text.includes('乐谱')))
  assert.match(formatMemoryFrame(selected), /\[正文记录\] 丽奈合上乐谱。/)
})

test('A3: missing player identity downgrades cast-name actions instead of guessing', () => {
  const built = buildMemoryIndex({
    events: [turn('a1', 1, '久美子推开门走进房间。', '')],
    cast: cards,
  })
  assert.ok(!built.docs.some(doc => doc.subjectKind === 'npc' && doc.certainty === 'asserted'))
  const doc = built.docs.find(doc => doc.recallClass === 'control-unconfirmed')
  assert.ok(doc)
  const selected = selectMemory(new MemoryIndexShim(built), query)
  assert.match(formatMemoryFrame(selected), /\[正文记录·行动者未确认\] 久美子推开门走进房间。/)
})

test('G: memory frame labels distinguish facts, prose, beliefs, and hearing', () => {
  const knowledge = {
    facts: [{
      id: 'f1', proposition: '红伞在门边。', truth: 'author', knownBy: [], secretFrom: [], evidence: { eventIds: ['e1'] },
    }],
    beliefs: [{
      key: 'b1', characterId: 'yu', eventId: 'e2', proposition: '丽奈拿走了钥匙。', source: 'inferred', status: 'active', eventSeq: 2,
    }],
    perceptions: [{
      key: 'p1', characterId: 'yu', eventId: 'e2', eventIds: ['e2'], via: 'heard', currentAccess: true,
      speakerName: '丽奈', proposition: '钥匙在抽屉里。', sources: [{ eventSeq: 2 }],
    }],
  }
  const built = buildMemoryIndex({
    events: [
      factEvent('e1', 1, '红伞在门边。'),
      turn('e2', 2, '丽奈说：“钥匙在抽屉里。”', ''),
    ],
    knowledge,
    cast: cards,
  })
  const selectedFact = selectMemory(new MemoryIndexShim(built), '红伞')
  assert.match(formatMemoryFrame(selectedFact), /\[作者确认\] 红伞在门边。/)
  const selectedRecall = selectMemory(new MemoryIndexShim(built), '钥匙 抽屉')
  const frame = formatMemoryFrame(selectedRecall)
  assert.match(frame, /\[听闻\] 久美子听到丽奈说：“钥匙在抽屉里。”/)
  assert.match(frame, /\[主观信念\] 久美子主观认为：丽奈拿走了钥匙。/)
  assert.match(frame, /\[正文记录·行动者未确认\] 丽奈说：“钥匙在抽屉里。”/)
  assert.ok(!frame.includes('你曾做过'))
})

class MemoryIndexShim {
  constructor(built) {
    this.docs = built.docs
    this.rank = (query) => built.docs
      .map(doc => ({ doc, score: doc.text && query.split(/\s+/u).some(term => doc.text.includes(term)) ? 1 : 0 }))
      .filter(hit => hit.score > 0)
  }
}
