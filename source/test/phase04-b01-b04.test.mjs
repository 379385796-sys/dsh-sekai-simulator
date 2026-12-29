import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeBoundEvent, authorFactEvent, CARDS, ALIASES } from '../../probes/lib/bound.mjs'
import { resolveEventText } from '../semantic/resolve.js'
import { gateCandidates, quoteOccurrence } from '../semantic/gate.js'
import { appendPass, verifyPass } from '../semantic/pass.js'
import { deriveKnowledge } from '../store.js'
import { buildMemoryIndex, MemoryIndex, selectMemory } from '../memory.js'
import { buildCognitionView } from '../cognition.js'

// Phase 04 B01/B04：真实 gate → 封签 pass → deriveKnowledge → memory/cognition 形状。
// 全部夹具为合成文本；失败表示产品缺陷仍存在，不放宽断言。
const P = '明天改走东侧路线，通知码是石径九。'
const Q = `叶宁，${P}`
// 确定性 dialogue 不会产出听闻（无言语动词），解除只可能来自语义 pass：
// named-vocative（引语开头点名）+ 引语前动作句的强说话人归属 + full 接收。
const NAMED = `许诚把地图摊开：“${Q}”叶宁点头。`
// 无说话人归属、无受话证据：gate 仍能接收候选，但授权只能是 none，不得解除。
const AMBIG = `“${Q}”`
const PRESENT = ['许诚', '叶宁', '程安']
const CAST = new Map(CARDS.map(card => [card.id, card]))
const AUDIENCE = {
  determinate: true, reason: 'character', viewpointCardId: 'ye',
  presentCardIds: [...CARDS.map(card => card.id)], unresolvedNames: [],
}

function turn(body, seq = 2) {
  const made = makeBoundEvent({
    storyId: 's', sessionId: 'session', seq, turn: seq + 1, body, present: PRESENT,
    scene: { time: '傍晚', location: '测绘站', sound: '安静' }, state: '',
  })
  const resolved = resolveEventText(made.event, { nativeEvents: made.nativeEvents })
  return { ...made, resolved }
}

function candidate(t, { speakerId = 'xu', quote = Q, reception = 'full', proposition = quote } = {}) {
  const start = t.resolved.text.indexOf(quote)
  assert.ok(start >= 0, `quote must exist in fixture body: ${quote}`)
  return {
    cid: `c-${t.event.id}-${speakerId}-${start}`, type: 'H', eventId: t.event.id, hearerId: 'ye',
    speakerId, start, end: start + quote.length, quote, reception, basis: 'action-attribution',
    proposition, confidence: 0.9,
  }
}

function gateOf(t, candidates) {
  return gateCandidates({
    batch: new Map([[t.event.id, { event: t.event, resolved: t.resolved, present: PRESENT, turnSeq: t.event.evidence.turnSeq ?? 3 }]]),
    cast: CAST, aliases: ALIASES, activeIds: new Set([t.event.id]), candidates,
  })
}

function mkPass(items, toSeq, batchId) {
  const dir = mkdtempSync(join(tmpdir(), 'sekai-b01b04-'))
  return appendPass(dir, {
    storyId: 's', batchId, status: 'ran', window: { fromSeq: 1, toSeq },
    decisions: { accepted: items, beliefs: [], undecided: [], rejected: [] },
    counts: { accepted: items.length },
  })
}

function authorEvent(seq = 1) {
  return authorFactEvent({ storyId: 's', proposition: Q, secretFrom: ['ye'], seq })
}

function yePerceptions(knowledge) {
  return knowledge.perceptions.filter(item => item.via === 'heard' && item.characterId === 'ye')
}

function yeMemory(knowledge, events) {
  const built = buildMemoryIndex({ events, knowledge, cast: CARDS })
  const result = selectMemory(new MemoryIndex(built.docs), P, {
    budgetChars: 4000, limit: 20, visibility: { audience: AUDIENCE, cast: CARDS },
  })
  return { built, result }
}

function cog(knowledge) {
  return buildCognitionView(knowledge, { cast: CARDS }).text
}

// ───────────────────────── B01：occurrence 锚点与归属冲突 ─────────────────────────

test('B01 1 occurrence 锚点：嵌套引语各自独立，重复引语按位置区分，无引号返回 null', () => {
  const nested = `许诚说：“外层台词。程安低声说：‘暗号是青松。’”`
  const outer = nested.indexOf('外层台词')
  const inner = nested.indexOf('暗号是青松')
  const outerOcc = quoteOccurrence(nested, outer, outer + 4)
  const innerOcc = quoteOccurrence(nested, inner, inner + 6)
  assert.ok(outerOcc && innerOcc, 'both quotes must have an occurrence anchor')
  assert.notDeepEqual(outerOcc, innerOcc, 'inner quote must not inherit the outer occurrence')
  assert.ok(innerOcc.start > outerOcc.start && innerOcc.end < outerOcc.end, 'inner anchor lies inside the outer anchor')
  // 同一引语内的 full 整句、子串 partial 与重锚 span 落在同一锚点。
  const fullOcc = quoteOccurrence(nested, nested.indexOf('外层台词'), nested.indexOf('外层台词') + 4)
  assert.deepEqual(fullOcc, outerOcc)
  const repeated = `“${P}”随后又有人重复：“${P}”`
  const first = repeated.indexOf(P)
  const second = repeated.lastIndexOf(P)
  const firstOcc = quoteOccurrence(repeated, first, first + P.length)
  const secondOcc = quoteOccurrence(repeated, second, second + P.length)
  assert.notDeepEqual(firstOcc, secondOcc, 'two separate occurrences of the same text must not share an anchor')
  assert.equal(quoteOccurrence('没有引号的句子', 0, 2), null)
  assert.equal(quoteOccurrence(nested, -1, 3), null)
})

test('B01 2 跨批次不同 span、不同说话人：同一 occurrence 重锚候选均被判冲突，不得解除作者限制', () => {
  const t = turn(AMBIG, 2)
  const full = gateOf(t, [candidate(t, { speakerId: 'xu', quote: Q, proposition: Q })])
  const sub = gateOf(t, [candidate(t, { speakerId: 'cheng', quote: P, proposition: P })])
  assert.equal(full.accepted.length, 1, 'ambiguous full-span candidate passes gate as non-releasing')
  assert.equal(sub.accepted.length, 1, 'ambiguous sub-span candidate passes gate as non-releasing')
  assert.deepEqual(sub.accepted[0].quoteOccurrence, full.accepted[0].quoteOccurrence, 'different spans of one quote share the occurrence anchor')
  assert.equal(full.accepted[0].permissionAuthority, 'none')
  assert.equal(sub.accepted[0].permissionAuthority, 'none')
  const passA = mkPass(full.accepted, 2, 'b01-a')
  const passB = mkPass(sub.accepted, 2, 'b01-b')
  const events = [authorEvent(1), t.event]
  const knowledge = deriveKnowledge(events, { cards: CARDS, nativeEvents: t.nativeEvents, semanticPasses: [passA, passB], lastSeq: 2 })
  assert.ok(knowledge.diagnostics.some(item => item.reason === 'semantic-attribution-conflict' && item.eventId === t.event.id), 'same occurrence across batches must be grouped as an attribution conflict')
  assert.deepEqual(yePerceptions(knowledge), [], 'conflicting candidates for one occurrence must all be dropped')
  assert.ok(knowledge.facts[0].secretFrom.includes('ye'))
  assert.equal(knowledge.facts[0].heardBy, undefined)
})

test('B01 3 不同事件相同命题不合并：跨事件同文归因各自评估，不误判为同一 occurrence 冲突', () => {
  const t2 = turn(AMBIG, 2)
  const t5 = turn(AMBIG, 5)
  const c2 = gateOf(t2, [candidate(t2, { speakerId: 'xu', quote: Q, proposition: Q })])
  const c5 = gateOf(t5, [candidate(t5, { speakerId: 'cheng', quote: Q, proposition: Q })])
  assert.equal(c2.accepted.length, 1)
  assert.equal(c5.accepted.length, 1)
  // 相同正文的 occurrence 坐标可以相同；归属身份必须结合 eventId，不能跨事件折叠。
  assert.equal(c2.accepted[0].eventId, t2.event.id)
  assert.equal(c5.accepted[0].eventId, t5.event.id)
  const events = [authorEvent(1), t2.event, t5.event]
  const native = [...(t2.nativeEvents ?? []), ...(t5.nativeEvents ?? [])]
  const knowledge = deriveKnowledge(events, {
    cards: CARDS, nativeEvents: native, lastSeq: 5,
    semanticPasses: [mkPass(c5.accepted, 5, 'b01-e5'), mkPass(c2.accepted, 2, 'b01-e2')],
  })
  assert.equal(knowledge.diagnostics.some(item => item.reason === 'semantic-attribution-conflict'), false, 'different events must not be collapsed into one occurrence conflict')
  const heard = yePerceptions(knowledge)
  assert.equal(heard.length, 2, 'two different speakers/occurrences on two events stay separate perceptions')
  assert.deepEqual(heard.map(item => item.eventId).sort(), [t2.event.id, t5.event.id].sort())
  for (const item of heard) assert.equal(item.currentAccess, false, 'speaker-less candidates cannot release the author secret')
  assert.ok(knowledge.facts[0].secretFrom.includes('ye'))
})

test('B01 4 同一事件重复引语：按 occurrence 保留两个来源，不因同 eventId 合并成一个来源', () => {
  const body = `“${P}”随后又有人重复：“${P}”`
  const t = turn(body, 2)
  const first = candidate(t, { speakerId: 'xu', quote: P, proposition: P })
  const secondStart = t.resolved.text.lastIndexOf(P)
  const second = {
    ...first, cid: 'c-second', start: secondStart, end: secondStart + P.length,
  }
  const gate = gateOf(t, [first, second])
  assert.equal(gate.accepted.length, 2, 'both quote occurrences pass gate')
  assert.notDeepEqual(gate.accepted[0].quoteOccurrence, gate.accepted[1].quoteOccurrence)
  const events = [authorEvent(1), t.event]
  const knowledge = deriveKnowledge(events, {
    cards: CARDS, nativeEvents: t.nativeEvents, lastSeq: 2,
    semanticPasses: [mkPass(gate.accepted, 2, 'b01-dup')],
  })
  const heard = yePerceptions(knowledge)
  assert.equal(heard.length, 1, 'same hearer|speaker|proposition remains one aggregated perception')
  assert.equal(heard[0].sources.length, 2, 'two distinct occurrences in one event stay two sources')
  assert.deepEqual([...new Set(heard[0].sources.map(item => `${item.quoteOccurrence.start}:${item.quoteOccurrence.end}`))].length, 2)
  assert.ok(knowledge.facts[0].secretFrom.includes('ye'), 'non-addressing model-only candidates never release the secret')
})

// ───────────────────────── B04：partial/full 聚合、排序、撤回与重建 ─────────────────────────

test('B04 1 partial→full 跨批次乱序、重复来源：full 代表行与 memory evidence/seq 对齐，来源去重且按时间排序', () => {
  const t2 = turn(NAMED, 2)
  const t5 = turn(NAMED, 5)
  const g2 = gateOf(t2, [candidate(t2, { reception: 'partial' })])
  const g5 = gateOf(t5, [candidate(t5, { reception: 'full' })])
  assert.equal(g2.accepted.length, 1)
  assert.equal(g5.accepted.length, 1)
  assert.equal(g5.accepted[0].permissionAuthority, 'named-vocative')
  const p2 = mkPass(g2.accepted, 2, 'b04-p2')
  const p5 = mkPass(g5.accepted, 5, 'b04-p5')
  const p5dup = mkPass(g5.accepted, 5, 'b04-p5-dup')
  assert.equal(verifyPass(p5).ok, true)
  const events = [authorEvent(1), t2.event, t5.event]
  const native = [...(t2.nativeEvents ?? []), ...(t5.nativeEvents ?? [])]
  for (const [label, passes] of [
    ['normal', [p2, p5]],
    ['reversed', [p5, p2]],
    ['duplicate-late', [p5dup, p2, p5]],
  ]) {
    const knowledge = deriveKnowledge(events, { cards: CARDS, nativeEvents: native, semanticPasses: passes, lastSeq: 5 })
    const fact = knowledge.facts[0]
    assert.equal(fact.secretFrom.includes('ye'), false, `${label}: full releasing source clears author secretFrom`)
    assert.deepEqual(fact.heardBy.map(item => [item.eventId, item.eventSeq, item.reception]), [
      [t2.event.id, 2, 'partial'], [t5.event.id, 5, 'full'],
    ], `${label}: heardBy is deduped and ordered by event time, retaining partial then full semantics`)
    const heard = yePerceptions(knowledge)
    assert.equal(heard.length, 1, `${label}: one aggregated perception`)
    const p = heard[0]
    assert.equal(p.reception, 'full', `${label}: later full is not masked by earlier partial`)
    assert.equal(p.currentAccess, true)
    assert.equal(p.eventId, t5.event.id, `${label}: representative is the releasing full source`)
    assert.equal(p.eventSeq, 5)
    assert.equal(p.seq, 5)
    assert.deepEqual(p.eventIds, [t2.event.id, t5.event.id], `${label}: eventIds are deduped and time-ordered`)
    assert.deepEqual(p.sources.map(item => [item.eventId, item.eventSeq, item.reception]), [
      [t2.event.id, 2, 'partial'], [t5.event.id, 5, 'full'],
    ], `${label}: sources are deduped, ordered and keep per-source reception`)
    const { built, result } = yeMemory(knowledge, events)
    const heardDoc = built.docs.find(doc => doc.kind === 'heard' && doc.id.startsWith('heard:ye|'))
    assert.ok(heardDoc, `${label}: heard memory doc exists`)
    assert.equal(heardDoc.seq, p.seq, `${label}: memory seq equals representative event seq`)
    assert.equal(heardDoc.evidenceId, p.eventId, `${label}: memory evidenceId equals representative eventId`)
    assert.deepEqual(heardDoc.sourceEventIds, [t2.event.id, t5.event.id])
    assert.ok(result.hits.some(hit => hit.id === heardDoc.id && hit.evidenceId === t5.event.id && hit.text.includes(Q)), `${label}: memory prompt surfaces heard quote with full-evidence id`)
    assert.match(cog(knowledge), /听闻原话/)
  }
})

test('B04 2 full 授权无效（仅同场弱归属）+ partial 有效：聚合保留 full 接收但不得解除，memory/cognition 不出现听闻', () => {
  const t2 = turn(NAMED, 2)
  const t5 = turn(AMBIG, 5)
  const g2 = gateOf(t2, [candidate(t2, { reception: 'partial' })])
  const g5 = gateOf(t5, [candidate(t5, { reception: 'full' })])
  assert.equal(g2.accepted.length, 1)
  assert.equal(g5.accepted.length, 1)
  assert.equal(g5.accepted[0].permissionAuthority, 'none')
  const events = [authorEvent(1), t2.event, t5.event]
  const native = [...(t2.nativeEvents ?? []), ...(t5.nativeEvents ?? [])]
  const knowledge = deriveKnowledge(events, {
    cards: CARDS, nativeEvents: native, lastSeq: 5,
    semanticPasses: [mkPass(g2.accepted, 2, 'b04b-p2'), mkPass(g5.accepted, 5, 'b04b-p5')],
  })
  const fact = knowledge.facts[0]
  assert.ok(fact.secretFrom.includes('ye'), 'invalid full authority must not release the author secret')
  assert.equal(fact.heardBy, undefined)
  const heard = yePerceptions(knowledge)
  assert.equal(heard.length, 1)
  assert.equal(heard[0].reception, 'full', 'the invalid full row still determines reception but not access')
  assert.equal(heard[0].currentAccess, false)
  assert.deepEqual(heard[0].eventIds, [t2.event.id, t5.event.id])
  assert.equal(heard[0].eventId, t5.event.id, 'representative is the full row even when it is non-releasing')
  assert.equal(heard[0].eventSeq, 5)
  assert.ok(knowledge.diagnostics.some(item => item.reason === 'hearing-restricted-by-author'))
  assert.ok(knowledge.diagnostics.some(item => item.reason === 'hearing-authority-rejected' && item.eventId === t2.event.id && item.authorityReason === 'authority-reception-partial'))
  const { built, result } = yeMemory(knowledge, events)
  assert.equal(built.docs.some(doc => doc.kind === 'heard' && doc.id.startsWith('heard:ye|')), false, 'no heard memory doc for restricted hearing')
  assert.equal(result.hits.some(hit => hit.text.includes(P)), false, 'restricted hearing must not enter 叶宁 memory prompt')
  assert.equal(/听闻原话/.test(cog(knowledge)), false)
  assert.equal(cog(knowledge).includes(P), false)
})

test('B04 3 撤回 full 来源：只保留 partial 历史，不恢复授权；重建/乱序/重复 pass 结果确定', () => {
  const t2 = turn(NAMED, 2)
  const t5 = turn(NAMED, 5)
  const g2 = gateOf(t2, [candidate(t2, { reception: 'partial' })])
  const g5 = gateOf(t5, [candidate(t5, { reception: 'full' })])
  const p2 = mkPass(g2.accepted, 2, 'b04c-p2')
  const p5 = mkPass(g5.accepted, 5, 'b04c-p5')
  const p5dup = mkPass(g5.accepted, 5, 'b04c-p5-dup')
  const retract = {
    id: 'e-6', seq: 6, kind: 'retract', authority: 'author', supersedes: t5.event.id,
    derivation: 'author-edit', summary: '撤回 5', evidence: { reason: 'test' }, recordedAt: Date.now(),
  }
  const events = [authorEvent(1), t2.event, t5.event, retract]
  const native = [...(t2.nativeEvents ?? []), ...(t5.nativeEvents ?? [])]
  const snapshots = []
  for (const passes of [[p2, p5], [p5, p2], [p5dup, p2, p5]]) {
    const knowledge = deriveKnowledge(events, { cards: CARDS, nativeEvents: native, semanticPasses: passes, lastSeq: 6 })
    const fact = knowledge.facts[0]
    assert.ok(fact.secretFrom.includes('ye'), 'retracting the full source restores/keeps the author secret')
    assert.equal(fact.heardBy, undefined)
    assert.ok(knowledge.diagnostics.some(item => item.reason === 'semantic-source-inactive' && item.eventId === t5.event.id), 'retracted full batch is inactive')
    const heard = yePerceptions(knowledge)
    assert.equal(heard.length, 1)
    assert.equal(heard[0].reception, 'partial')
    assert.equal(heard[0].currentAccess, false)
    assert.equal(heard[0].eventId, t2.event.id)
    assert.equal(heard[0].eventSeq, 2)
    assert.deepEqual(heard[0].eventIds, [t2.event.id])
    assert.deepEqual(heard[0].sources.map(item => item.eventId), [t2.event.id])
    const { built, result } = yeMemory(knowledge, events)
    assert.equal(built.docs.some(doc => doc.kind === 'heard' && doc.id.startsWith('heard:ye|')), false)
    assert.equal(result.hits.some(hit => hit.text.includes(P)), false)
    assert.equal(/听闻原话/.test(cog(knowledge)), false)
    snapshots.push(JSON.stringify({ secretFrom: fact.secretFrom, heardBy: fact.heardBy ?? null, heard }))
  }
  assert.equal(snapshots[0], snapshots[1], 'pass order must not change rebuilt knowledge')
  assert.equal(snapshots[0], snapshots[2], 'duplicate passes must not change rebuilt knowledge')
  // 不批量删除账本/记忆/批次：撤回后旧 pass 仍封签有效、原始记录仍在。
  assert.equal(verifyPass(p5).ok, true)
  assert.equal(p5.decisions.accepted[0].eventId, t5.event.id)
})

test('B04 4 旧故事重建：来源事件本身已撤回时旧语义 full 行无授权效力；缺 occurrence 的旧行从核验原文重算锚点', () => {
  // 旧故事旧批次：pass accepted 行没有 quoteOccurrence 字段（v1.1.3 之前的合法封签形状）。
  const t2 = turn(NAMED, 2)
  const t5 = turn(NAMED, 5)
  const g2 = gateOf(t2, [candidate(t2, { reception: 'partial' })])
  const g5 = gateOf(t5, [candidate(t5, { reception: 'full' })])
  const legacy = row => { const copy = { ...row }; delete copy.quoteOccurrence; return copy }
  assert.equal('quoteOccurrence' in legacy(g5.accepted[0]), false)
  const p2 = mkPass([legacy(g2.accepted[0])], 2, 'b04d-p2')
  const p5 = mkPass([legacy(g5.accepted[0])], 5, 'b04d-p5')
  const events = [authorEvent(1), t2.event, t5.event]
  const native = [...(t2.nativeEvents ?? []), ...(t5.nativeEvents ?? [])]
  const knowledge = deriveKnowledge(events, { cards: CARDS, nativeEvents: native, semanticPasses: [p5, p2], lastSeq: 5 })
  const fact = knowledge.facts[0]
  assert.equal(fact.secretFrom.includes('ye'), false, 'legacy accepted row with verified source still releases under authority contract')
  assert.equal(fact.heardBy.length, 2)
  const heard = yePerceptions(knowledge)
  assert.equal(heard.length, 1)
  assert.equal(heard[0].eventId, t5.event.id)
  assert.deepEqual(heard[0].eventIds, [t2.event.id, t5.event.id])
  const { built } = yeMemory(knowledge, events)
  const heardDoc = built.docs.find(doc => doc.kind === 'heard' && doc.id.startsWith('heard:ye|'))
  assert.equal(heardDoc.seq, 5)
  assert.equal(heardDoc.evidenceId, t5.event.id)
  assert.deepEqual(heardDoc.sourceEventIds, [t2.event.id, t5.event.id])
})

test('B04 5 later barrier：听闻后作者重新设密，full 有效来源也不得解除；heardBy/记忆/认知全部受限', () => {
  const t2 = turn(NAMED, 2)
  const t5 = turn(NAMED, 5)
  const g2 = gateOf(t2, [candidate(t2, { reception: 'partial' })])
  const g5 = gateOf(t5, [candidate(t5, { reception: 'full' })])
  const events = [authorEvent(1), t2.event, t5.event, authorEvent(6)]
  const native = [...(t2.nativeEvents ?? []), ...(t5.nativeEvents ?? [])]
  const knowledge = deriveKnowledge(events, {
    cards: CARDS, nativeEvents: native, lastSeq: 6,
    semanticPasses: [mkPass(g2.accepted, 2, 'b04e-p2'), mkPass(g5.accepted, 5, 'b04e-p5')],
  })
  const fact = knowledge.facts[0]
  assert.ok(fact.secretFrom.includes('ye'), 'later author secret must keep 叶宁 restricted')
  assert.equal(fact.heardBy, undefined)
  const heard = yePerceptions(knowledge)
  assert.equal(heard.length, 1)
  assert.equal(heard[0].reception, 'full')
  assert.equal(heard[0].currentAccess, false)
  assert.deepEqual(heard[0].eventIds, [t2.event.id, t5.event.id])
  assert.ok(knowledge.diagnostics.some(item => item.reason === 'hearing-restricted-by-author' && item.characterId === 'ye'))
  const { built, result } = yeMemory(knowledge, events)
  assert.equal(built.docs.some(doc => doc.kind === 'heard' && doc.id.startsWith('heard:ye|')), false)
  assert.equal(result.hits.some(hit => hit.text.includes(P)), false)
  assert.equal(/听闻原话/.test(cog(knowledge)), false)
  assert.equal(cog(knowledge).includes(P), false)
})
