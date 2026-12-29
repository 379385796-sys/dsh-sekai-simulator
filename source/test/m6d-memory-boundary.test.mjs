/**
 * M6-D · X1/X2/X3 与未知视角 C 的边界验收（全离线、合成数据）。
 * 只验证记忆权限链路；不启动宿主、不调用 Provider、不读真实卡/故事。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { buildMemoryIndex, MemoryIndex, selectMemory, formatMemoryFrame } from '../memory.js'
import { authorInputTrustFor, digest } from '../evidence.js'
import { buildTurnEvent } from '../store.js'
import { memoryVisibilityContext } from '../memory-visibility.js'

const cards = [
  { id: 'alice', name: '爱丽丝' },
  { id: 'bob', name: '鲍勃' },
  { id: 'carol', name: '卡罗尔' },
]

const userEvent = (seq, text) => ({
  seq,
  type: 'user/message',
  data: { message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
})

const turnEvent = (id, seq, quote, authorScope = '', extra = {}) => ({
  id, seq, kind: 'turn', authority: 'prose', status: 'committed', derivation: 'deterministic',
  summary: '', authorScope, facts: [], knowledgeEffects: [], secretFrom: [],
  evidence: { quote, quoteHash: 'q', textHash: 't', textChars: quote.length, messageSeq: seq },
  ...extra,
})

const authorEvent = (id, seq, opts = {}) => ({
  id, seq, kind: 'author', authority: 'author', derivation: 'author-edit', status: 'committed',
  summary: '', facts: [], knowledgeEffects: [], secretFrom: [], ...opts,
})

// ── X1：缺少 hash 时不得仅凭前缀/长度/session 授权 ─────────────────────────

test('X1: missing authorTextHash is fail-closed, not legacy-trusted', () => {
  const authorText = '我把钥匙放回桌上。'
  const event = {
    ...buildTurnEvent({
      storyId: 'story', sessionId: 's1', turnSeq: 1, messageSeq: 5,
      authorText, assistantText: '雨还在下。',
    }),
    status: 'committed',
    id: 'a1',
  }
  const native = [userEvent(4, authorText)]
  // 完整哈希仍可核验。
  assert.equal(event.evidence.authorTextHash, digest(authorText))
  assert.equal(authorInputTrustFor({ events: [event], nativeEvents: native, sessionId: 's1', visibleSeqs: [4] }).get('a1'), true)
  // 缺少哈希：即使前缀、长度、session、可见性都匹配，也不得授权。
  delete event.evidence.authorTextHash
  assert.equal(authorInputTrustFor({ events: [event], nativeEvents: native, sessionId: 's1', visibleSeqs: [4] }).size, 0)
})

// ── X2：240 字符截断不得把条件句前半段当作已完成行动 ──────────────────────

test('X2: truncated authorScope cannot become a completed action memory', () => {
  const authorText = `我已经完成了全部工作，${'细节'.repeat(140)}但实际上只是设想，并未执行。`
  assert.ok(authorText.length > 240, '测试文本必须超过 240 字符')
  const event = {
    ...buildTurnEvent({
      storyId: 'story', sessionId: 's1', turnSeq: 1, messageSeq: 5,
      authorText, assistantText: '雨还在下。',
    }),
    status: 'committed',
    id: 'long1',
  }
  assert.equal(event.evidence.authorChars, authorText.length)
  assert.ok(event.authorScope.length < authorText.length, 'authorScope 应被截断')
  const trust = authorInputTrustFor({ events: [event], nativeEvents: [userEvent(4, authorText)], sessionId: 's1', visibleSeqs: [4] })
  assert.equal(trust.get('long1'), true, '来源本身可核验；问题在记忆动作权威')
  const built = buildMemoryIndex({ events: [event], cast: cards, authorInputTrust: trust })
  assert.ok(!built.docs.some(doc => doc.recallClass === 'author-action'), '截断输入仍生成已完成行动')
  const selected = selectMemory(new MemoryIndex(built.docs), '已经完成 工作 设想')
  assert.ok(!selected.hits.some(hit => hit.text.includes('已经完成')), '截断片段被当作行动注入')
  assert.ok(selected.excluded.some(item => item.reason === 'truncated-author-input'), '缺少截断诊断')
  assert.ok(!formatMemoryFrame(selected).includes('你曾做过'), '截断片段被写成“你曾做过”')
})

// ── X3：爱丽 / 爱丽丝 前缀冲突 ────────────────────────────────────────────

const prefixCards = [
  { id: 'player', name: '爱丽' },
  { id: 'npc', name: '爱丽丝' },
]

test('X3: longer NPC name wins over shorter player-name prefix', () => {
  const built = buildMemoryIndex({
    events: [turnEvent('t1', 1, '爱丽丝推开门走进房间。')],
    cast: prefixCards,
    playerCardId: 'player',
  })
  assert.ok(!built.docs.some(doc => doc.recallClass === 'player-action'), 'NPC 动作被误判为玩家行动')
  const npc = built.docs.find(doc => doc.subjectKind === 'npc')
  assert.ok(npc, 'NPC 动作未保留')
  assert.equal(npc.certainty, 'asserted')
  assert.equal(npc.text, '爱丽丝推开门走进房间。')
})

test('X3: shorter player name still matches when the longer NPC name is absent', () => {
  const built = buildMemoryIndex({
    events: [turnEvent('t1', 1, '爱丽推开门走进房间。')],
    cast: prefixCards,
    playerCardId: 'player',
  })
  const player = built.docs.find(doc => doc.recallClass === 'player-action')
  assert.ok(player, '玩家动作未识别')
  assert.equal(player.text, '爱丽推开门走进房间。')
})

test('X3: NPC autonomy is not excluded by the overlap guard', () => {
  const built = buildMemoryIndex({
    events: [turnEvent('t1', 1, '爱丽丝合上乐谱。')],
    cast: prefixCards,
    playerCardId: 'player',
  })
  const npc = built.docs.find(doc => doc.subjectKind === 'npc')
  assert.ok(npc)
  const selected = selectMemory(new MemoryIndex(built.docs), '乐谱')
  assert.match(formatMemoryFrame(selected), /\[正文记录\] 爱丽丝合上乐谱。/)
})

// ── 未知 C 视角：不在 knownBy、也不在 secretFrom，不等于已知 ──────────────

const SECRET = '保险箱密码是 4721'

test('unknown C: a viewpoint with no knowledge evidence must not receive the secret', () => {
  const knowledge = {
    facts: [{
      id: 'f1', proposition: SECRET, truth: 'author',
      knownBy: [{ cardId: 'alice', source: 'witnessed', eventId: 'a1' }],
      secretFrom: ['bob'], evidence: { eventIds: ['a1'] },
    }],
    beliefs: [],
    perceptions: [],
  }
  const built = buildMemoryIndex({
    events: [authorEvent('a1', 1, { facts: [{ proposition: SECRET }], secretFrom: ['bob'] })],
    knowledge,
    cast: cards,
  })
  const visibility = memoryVisibilityContext({
    story: { id: 's', viewpointCardId: 'carol', cardIds: cards.map(c => c.id) },
    scene: { present: ['爱丽丝', '鲍勃', '卡罗尔'] },
    cast: cards,
  })
  const result = selectMemory(new MemoryIndex(built.docs), SECRET, { visibility })
  assert.ok(!formatMemoryFrame(result).includes(SECRET), 'C 视角拿到了不属于自己的秘密')
  assert.ok(result.excluded.some(item => item.reason === 'secret-redacted-for-viewpoint' && item.detail === 'viewpoint-not-entitled'), '缺少 C 视角未授权诊断')
  // 文档仍留在索引，只是本帧不注入。
  assert.ok(built.docs.some(doc => doc.text.includes(SECRET)))
})

test('unknown C: entitled viewpoint still gets the scoped record', () => {
  const knowledge = {
    facts: [{
      id: 'f1', proposition: SECRET, truth: 'author',
      knownBy: [{ cardId: 'alice', source: 'witnessed', eventId: 'a1' }],
      secretFrom: ['bob'], evidence: { eventIds: ['a1'] },
    }],
    beliefs: [],
    perceptions: [],
  }
  const built = buildMemoryIndex({
    events: [authorEvent('a1', 1, { facts: [{ proposition: SECRET }], secretFrom: ['bob'] })],
    knowledge,
    cast: cards,
  })
  const visibility = memoryVisibilityContext({
    story: { id: 's', viewpointCardId: 'alice', cardIds: cards.map(c => c.id) },
    scene: { present: ['爱丽丝', '鲍勃'] },
    cast: cards,
  })
  const result = selectMemory(new MemoryIndex(built.docs), SECRET, { visibility })
  assert.ok(formatMemoryFrame(result).includes(SECRET), '知情视角无法召回')
  assert.ok(result.hits.some(hit => hit.visibilityVerdict?.verdict === 'scope'))
})
