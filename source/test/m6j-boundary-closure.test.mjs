import test from 'node:test'
import assert from 'node:assert/strict'
import { activeEvents, deriveKnowledge } from '../store.js'
import { MEMORY_LIMIT, MemoryIndex, buildMemoryIndex, formatMemoryFrame, selectMemory } from '../memory.js'
import { memoryVisibilityContext } from '../memory-visibility.js'

const A = '北侧仓库的暗门密码是 4721'
const B = '南侧仓库的暗门密码是 6602'
const cards = [
  { id: 'alice', name: '爱丽' },
  { id: 'erlise', name: '爱丽丝' },
  { id: 'bob', name: '鲍勃' },
  { id: 'carol', name: '卡罗尔' },
]

function authorEvent({ id, seq, facts = [], effects = [], secretFrom = [], summary = '' }) {
  return {
    schema: 1, id, seq, storyId: 's', turnId: null, kind: 'author',
    storyTime: '', location: '', actors: [], summary, authorScope: '',
    facts, knowledgeEffects: effects, secretFrom,
    authority: 'author', derivation: 'author-edit', status: 'committed',
    supersedes: null, sourceProposal: null, evidence: { quote: summary },
    recordedAt: '2026-11-09T00:00:00.000Z',
  }
}

function turnEvent({ id, seq, quote }) {
  return {
    schema: 1, id, seq, storyId: 's', turnId: `t-${id}`, kind: 'turn',
    storyTime: '', location: '', actors: [], summary: '', authorScope: '',
    facts: [], knowledgeEffects: [], secretFrom: [],
    authority: 'prose', derivation: 'deterministic', status: 'committed',
    supersedes: null, sourceProposal: null,
    evidence: { quote, textChars: quote.length, textHash: `h-${id}` },
    recordedAt: '2026-11-09T00:00:00.000Z',
  }
}

const lastSeq = events => events.at(-1)?.seq ?? 0

function knowledgeOf(events) {
  return deriveKnowledge(events, { cards, storyId: 's', lastSeq: lastSeq(events) })
}

function viewOf(events, viewpoint, query) {
  const knowledge = knowledgeOf(events)
  const docs = buildMemoryIndex({ events: activeEvents(events), knowledge, cast: cards }).docs
  const visibility = memoryVisibilityContext({
    story: { viewpointCardId: viewpoint },
    scene: { present: cards.map(card => card.id) },
    cast: cards,
  })
  const result = selectMemory(new MemoryIndex(docs), query, { visibility, budgetChars: 2400, limit: MEMORY_LIMIT })
  return { docs, result, frame: formatMemoryFrame(result) }
}

const hit = (result, id) => (result.hits ?? []).find(item => item.id === id) ?? null
const excluded = (result, id) => (result.excluded ?? []).find(item => item.id === id) ?? null

function multiSecretStory() {
  return [
    authorEvent({
      id: 'e-1', seq: 1,
      facts: [{ proposition: A, watch: ['4721'] }],
      effects: [{ who: 'alice', proposition: A, source: 'witnessed' }],
      secretFrom: ['erlise', 'carol'],
      summary: '作者设定：北侧暗门只有爱丽丝与卡罗尔知道，爱丽与鲍勃见过开启。',
    }),
    authorEvent({
      id: 'e-2', seq: 2,
      effects: [{ who: 'bob', proposition: A, source: 'witnessed' }],
      summary: '作者设定：鲍勃也见过北侧暗门开启。',
    }),
    authorEvent({
      id: 'e-3', seq: 3,
      facts: [{ proposition: B, watch: ['6602'] }],
      secretFrom: ['carol'],
      summary: '作者设定：南侧暗门只有卡罗尔知道，爱丽丝与鲍勃见过开启。',
    }),
    authorEvent({
      id: 'e-4', seq: 4,
      effects: [
        { who: 'erlise', proposition: B, source: 'witnessed' },
        { who: 'bob', proposition: B, source: 'witnessed' },
      ],
      summary: '作者设定：爱丽丝与鲍勃都见过南侧暗门开启。',
    }),
    turnEvent({ id: 'e-5', seq: 5, quote: `爱丽说：「${A}。${B}。」` }),
    turnEvent({ id: 'e-6', seq: 6, quote: '爱丽把登记簿合上，窗外雨声渐小。' }),
    turnEvent({ id: 'e-7', seq: 7, quote: '爱丽丝把窗户关好，回头看了一眼卡罗尔。' }),
  ]
}

test('多秘密文档：视角无权获知其中一条时，整段保守排除', () => {
  const events = multiSecretStory()
  const query = '暗门密码 4721 6602'

  const alice = viewOf(events, 'alice', query)
  assert.equal(hit(alice.result, 'e-5'), null)
  assert.equal(excluded(alice.result, 'e-5')?.reason, 'secret-redacted-for-viewpoint')
  assert.equal(excluded(alice.result, 'e-5')?.detail, 'viewpoint-not-entitled-to-restricted-fact')
  assert.ok(!alice.frame.includes('6602'), '记忆帧不得含无权获知的秘密原文')

  const bob = viewOf(events, 'bob', query)
  assert.ok(hit(bob.result, 'e-5'), '两条受限事实都知情时不应被排除')
  assert.equal(hit(bob.result, 'e-5').visibilityVerdict?.verdict, 'scope')

  const carol = viewOf(events, 'carol', query)
  assert.equal(excluded(carol.result, 'e-5')?.detail, 'viewpoint-character-excluded')

  const erlise = viewOf(events, 'erlise', query)
  assert.equal(excluded(erlise.result, 'e-5')?.detail, 'viewpoint-character-excluded')
})

test('多秘密文档：有权获知的部分仍可经事实文档进入帧', () => {
  const events = multiSecretStory()
  const alice = viewOf(events, 'alice', '暗门密码 4721')
  assert.ok(alice.frame.includes('4721'))
  assert.ok(!alice.frame.includes('6602'))
})

test('宽泛 watch 只留下可审计歧义诊断，不静默升级为精确授权', () => {
  const events = [
    authorEvent({
      id: 'e-1', seq: 1,
      facts: [{ proposition: '花盆下面有一把备用钥匙', watch: ['钥匙'] }],
      effects: [{ who: 'alice', proposition: '花盆下面有一把备用钥匙', source: 'witnessed' }],
      secretFrom: ['carol'],
      summary: '作者设定：备用钥匙的位置只有爱丽知道。',
    }),
    turnEvent({ id: 'e-2', seq: 2, quote: '鲍勃说：「厨房门边挂着一把钥匙。」' }),
    turnEvent({ id: 'e-3', seq: 3, quote: '天亮后，众人继续整理旧图书室。' }),
    turnEvent({ id: 'e-4', seq: 4, quote: '爱丽把登记簿合上。' }),
  ]
  const view = viewOf(events, 'alice', '厨房门边 钥匙')
  const doc = view.docs.find(item => item.evidenceId === 'e-2' && item.kind !== 'author')
  const binding = (doc?.factBindings ?? []).find(item => !item.retracted)
  assert.ok(binding)
  assert.equal(binding.ambiguous, true)
  assert.equal(binding.ambiguity, 'watch-term-too-broad')
  assert.equal(binding.ambiguousTerm, '钥匙')
  assert.ok(view.result.evidence.ambiguous?.some(item => item.reason === 'watch-term-too-broad'))
  assert.ok(view.frame.includes('厨房门边'))
})

test('精确 watch 不产生歧义诊断', () => {
  const events = [
    authorEvent({
      id: 'e-1', seq: 1,
      facts: [{ proposition: '箱子的号码是 5510', watch: ['箱子的号码'] }],
      effects: [{ who: 'alice', proposition: '箱子的号码是 5510', source: 'witnessed' }],
      secretFrom: ['carol'],
      summary: '作者设定：箱子的号码只有爱丽知道。',
    }),
    turnEvent({ id: 'e-2', seq: 2, quote: '鲍勃说：「那个箱子的号码是五五一零。」' }),
    turnEvent({ id: 'e-3', seq: 3, quote: '天亮后，众人继续整理旧图书室。' }),
    turnEvent({ id: 'e-4', seq: 4, quote: '爱丽把登记簿合上。' }),
  ]
  const view = viewOf(events, 'alice', '箱子的号码')
  const doc = view.docs.find(item => item.evidenceId === 'e-2' && item.kind !== 'author')
  const binding = (doc?.factBindings ?? []).find(item => !item.retracted)
  assert.ok(binding)
  assert.ok(!binding.ambiguous)
  assert.equal(view.result.evidence?.ambiguous ?? null, null)
})

test('同一 watch 词项属于多条受限事实时标记共用', () => {
  const events = [
    authorEvent({
      id: 'e-1', seq: 1,
      facts: [
        { proposition: '花盆下面有一把备用钥匙', watch: ['备用钥匙'] },
        { proposition: '门房抽屉里有一把备用钥匙', watch: ['备用钥匙'] },
      ],
      effects: [{ who: 'alice', proposition: '花盆下面有一把备用钥匙', source: 'witnessed' }],
      secretFrom: ['carol'],
      summary: '作者设定：两处备用钥匙的位置只有爱丽知道。',
    }),
    turnEvent({ id: 'e-2', seq: 2, quote: '鲍勃说：「抽屉里还有一把备用钥匙。」' }),
    turnEvent({ id: 'e-3', seq: 3, quote: '天亮后，众人继续整理旧图书室。' }),
    turnEvent({ id: 'e-4', seq: 4, quote: '爱丽把登记簿合上。' }),
  ]
  const view = viewOf(events, 'alice', '抽屉 备用钥匙')
  const doc = view.docs.find(item => item.evidenceId === 'e-2' && item.kind !== 'author')
  const bindings = (doc?.factBindings ?? []).filter(item => !item.retracted)
  assert.equal(bindings.length, 2)
  assert.ok(bindings.every(item => item.ambiguous === true))
  assert.ok(bindings.every(item => item.ambiguity === 'watch-shared-by-multiple-facts'))
})
