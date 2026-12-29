import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeBoundEvent, authorFactEvent, CARDS } from '../../probes/lib/bound.mjs'
import { resolveEventText } from '../semantic/resolve.js'
import { gateCandidates } from '../semantic/gate.js'
import { appendPass, readPassLog } from '../semantic/pass.js'
import { SemanticAutopilot, emptyQueue, readQueue } from '../semantic/autopilot.js'
import { readLedger } from '../store.js'
import { pendingTurns } from '../semantic/scheduler.js'
import { deriveKnowledge } from '../store.js'

// Phase 03 评审回归：只锁定可直接复现的 Phase 02 语义记忆缺陷。
// 全部夹具为合成文本。测试失败表示产品缺陷仍存在，不表示夹具不稳定。
const CAST = new Map(CARDS.map(card => [card.id, card]))
const QUOTE = '明天改走东侧路线，通知码是石径九。'
const STORY = 'phase03-review'

function fixture(body, { state = '', seq = 2, turn = 3 } = {}) {
  const made = makeBoundEvent({
    storyId: STORY, sessionId: 'session', seq, turn, body,
    present: ['许诚', '叶宁', '程安'],
    scene: { time: '傍晚', location: '测绘站', sound: '安静' }, state,
  })
  const resolved = resolveEventText(made.event, { nativeEvents: made.nativeEvents })
  const start = resolved.text.indexOf(QUOTE)
  assert.ok(start >= 0, 'quote must exist in fixture body')
  return { ...made, resolved, start, end: start + QUOTE.length }
}

function run(fx, { speakerId = 'xu', hearerId = 'ye', proposition = QUOTE, reception = 'full', type = 'H' } = {}) {
  return gateCandidates({
    candidates: [{
      cid: 'c1', type, eventId: fx.event.id, hearerId, speakerId,
      start: fx.start, end: fx.end, quote: QUOTE, reception, basis: 'explicit', proposition,
    }],
    batch: new Map([[fx.event.id, { event: fx.event, resolved: fx.resolved, present: ['许诚', '叶宁', '程安'], turnSeq: 3 }]]),
    cast: CAST, aliases: [], activeIds: new Set([fx.event.id]),
  })
}

function addPass(dir, batchId, accepted) {
  return appendPass(dir, {
    storyId: STORY, batchId,
    window: { fromSeq: 2, toSeq: 2, eventIds: accepted.map(item => item.eventId) },
    trigger: { kind: 'manual' }, status: 'ran',
    decisions: { accepted, beliefs: [], undecided: [], rejected: [] },
  })
}

function knowledgeOf(fx, fact, passes) {
  return deriveKnowledge([fact, fx.event], {
    cards: CARDS, semanticPasses: passes, nativeEvents: fx.nativeEvents,
  })
}

test('P3-01 状态条件（耳罩/听不见）在知识推导中仍须阻止听闻与秘密释放', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sekai-p3-state-'))
  const fact = authorFactEvent({ storyId: STORY, proposition: QUOTE, secretFrom: ['ye'], seq: 1 })
  const fx = fixture(`许诚对叶宁说：“${QUOTE}”叶宁没有反应。`, { state: '叶宁戴着隔音耳罩，听不见。' })
  const gate = run(fx)
  // 状态文本明确写了耳罩/听不见，gate 仍把候选当作已听见接受。
  assert.equal(gate.accepted.length, 0, 'state hearing barrier must reject semantic candidate')
  assert.equal(gate.rejected[0]?.reason, 'hearing-barrier')

  addPass(dir, 'p-state', [{
    ...fx.event.evidence, cid: 'c1', eventId: fx.event.id, eventSeq: fx.event.seq,
    type: 'H', speakerId: 'xu', speakerName: '许诚', hearerId: 'ye', hearing: 'full',
    quote: QUOTE, proposition: QUOTE, reception: 'full', evidenceClass: 'explicit',
    permissionAuthority: 'direct-address', attributionBasis: 'direct-address',
    addressedTo: ['ye'], textHash: fx.event.evidence.textHash,
  }])
  const knowledge = knowledgeOf(fx, fact, readPassLog(dir).passes)
  const stored = knowledge.facts.find(entry => entry.proposition === QUOTE)
  assert.ok(stored, 'author fact must survive')
  assert.ok(stored.secretFrom.includes('ye'), 'author secretFrom must not be released by an unheard utterance')
  assert.deepEqual(stored.heardBy ?? [], [], 'unheard utterance must not count as heard')
})

test('P3-02 同一发言 full 与 partial 候选跨批次时不得被判为归属冲突而丢弃 full', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sekai-p3-attr-'))
  const fact = authorFactEvent({ storyId: STORY, proposition: QUOTE, secretFrom: ['ye'], seq: 1 })
  // 对第三人说话、但语义模型把叶宁列为受话人：确定性 dialogue 不会先给叶宁补记录，
  // 同一引用的 full/partial 候选会落在同一归属组里，从而暴露身份键冲突。
  const fx = fixture(`许诚对程安说：“${QUOTE}”`)
  const full = run(fx, { proposition: QUOTE, reception: 'full' })
  const partial = run(fx, { proposition: '明天改走东侧路线', reception: 'partial' })
  assert.equal(full.accepted.length, 1, 'full candidate passes gate')
  assert.equal(partial.accepted.length, 1, 'partial candidate passes gate')
  // 两个批次都合法；full 应当确立听闻并释放秘密，partial 不应把整条归属打成冲突。
  addPass(dir, 'p-full', full.accepted)
  addPass(dir, 'p-partial', partial.accepted)
  const knowledge = knowledgeOf(fx, fact, readPassLog(dir).passes)
  const stored = knowledge.facts.find(entry => entry.proposition === QUOTE)
  assert.ok(stored, 'author fact must survive')
  assert.equal(knowledge.diagnostics.some(item => item.reason === 'semantic-attribution-conflict' && item.eventId === fx.event.id), false, 'full/partial candidates for one utterance must not be treated as an attribution conflict')
  // 该发言明确对程安说，叶宁并未被明确受话；full 候选可以作为“听到但当前
  // 无权引用”的 perception 保留，但不能释放作者 secretFrom，也不能进入 heardBy。
  // 这里锁定的是 full/partial 不再被误判为归属冲突而一起丢弃。
  const perceptions = knowledge.perceptions.filter(item => item.characterId === 'ye')
  assert.ok(perceptions.some(item => item.reception === 'full' && item.proposition === QUOTE), 'full candidate must survive alongside the partial candidate as a perception')
  assert.ok(perceptions.some(item => item.reception === 'partial'), 'partial candidate must survive alongside the full candidate as a perception')
  assert.equal(perceptions.find(item => item.reception === 'full' && item.proposition === QUOTE)?.currentAccess, false, 'a non-addressed semantic candidate must not release the author secret')
  assert.ok(stored.secretFrom.includes('ye'), 'author secretFrom must remain for a non-addressed hearer')
  assert.deepEqual((stored.heardBy ?? []).filter(item => item.characterId === 'ye'), [], 'non-addressed semantic hearing must not be promoted to heardBy')
})

test('P3-03 旧版队列缺少 failureFrontierSeq 时，新轮次仍须解锁已耗尽的失败预算', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sekai-p3-queue-'))
  const events = [authorFactEvent({ storyId: STORY, proposition: QUOTE, secretFrom: ['ye'], seq: 1 })]
  const flush = () => writeFileSync(join(dir, 'ledger.jsonl'), events.map(event => JSON.stringify(event)).join('\n') + '\n', 'utf8')
  flush()
  const addTurn = index => {
    const { event } = makeBoundEvent({
      storyId: STORY, sessionId: 'session', seq: events.length + 1, turn: index + 1,
      body: `许诚说：“${QUOTE}”叶宁点头。第 ${index + 1} 次。`,
      present: ['许诚', '叶宁'], scene: { time: '傍晚', location: '测绘站', sound: '安静' },
    })
    events.push(event); flush(); return event
  }
  const story = { list: () => [STORY], dir: () => dir }
  const host = {
    listStoryIds: () => [STORY], storyDir: () => dir, readLedger,
    cast: () => CAST, knowledgeFacts: () => [], semanticDefaults: () => ({ every: 3 }),
    idleGraceMs: () => 0, storyForSession: () => STORY, runPass: async () => ({ status: 'ran', pass: {} }),
  }
  const autopilot = new SemanticAutopilot({
    host, config: { every: 3, cooldownBaseMs: 60000, maxAttempts: 2, resumeDelayMs: 0, idleGraceMs: 0, batchAgeMs: 0 },
  })
  addTurn(0); addTurn(1)
  const oldQueue = {
    ...emptyQueue(STORY), failureStreak: 2, batchStartSeq: 1, watermarkSeq: 0,
    batchStartedAt: 0, lastAttemptAt: 0,
  }
  // 模拟 Phase 02 之前持久化的队列：有 failureStreak，没有 failureFrontierSeq。
  writeFileSync(join(dir, 'semantic-queue.json'), JSON.stringify(oldQueue), 'utf8')
  assert.equal(readQueue(dir).failureFrontierSeq, null)
  const result = autopilot.noteTurn(STORY, addTurn(2))
  assert.notEqual(result.status, 'abandoned', 'new turn must unlock a legacy queue whose streaked budget has no frontier')
})

test('P3-04 引语之后同句的“写下这句话”不得把已经说出口的台词判成书面文本', () => {
  const fx = fixture(`许诚对叶宁说：“${QUOTE}”他在纸上写下这句话。`)
  const gate = run(fx)
  assert.equal(gate.accepted.length, 1, 'spoken quote followed by later writing narration must still be accepted')
  assert.notEqual(gate.rejected[0]?.reason, 'non-spoken-text')
})
