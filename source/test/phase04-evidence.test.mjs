import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeBoundEvent, authorFactEvent, CARDS } from '../../probes/lib/bound.mjs'
import { resolveEventText } from '../semantic/resolve.js'
import { gateCandidates } from '../semantic/gate.js'
import { appendPass, readPassLog } from '../semantic/pass.js'
import { deriveKnowledge } from '../store.js'
import { deriveCommunication } from '../communication.js'
import {
  EVIDENCE_SCOPE_VERSION, analyzeDialogue, barrierGrade, conditionAppliesToQuote, quoteScope, receptionOf,
} from '../dialogue.js'
import { buildMemoryIndex, MemoryIndex, selectMemory, formatMemoryFrame } from '../memory.js'
import { memoryVisibilityContext } from '../memory-visibility.js'
import { buildCognitionView } from '../cognition.js'

// Phase 04 A02：发言证据范围契约。所有夹具为合成文本；断言覆盖 GPT 复现表、
// 正向听闻/旁听/观察/发现、否定与边界，以及从 gate 到最终记忆/认知帧的完整链路。
const CAST = new Map(CARDS.map(card => [card.id, card]))
const Q = '保险柜密码是四二七一。'
const STORY = 'phase04-evidence'
const PRESENT = ['许诚', '叶宁', '程安']
const SCENE = { time: '傍晚', location: '测绘站', sound: '安静' }
const ROWS = {
  direct: `许诚对叶宁说：“${Q}”`,
  other: `许诚对程安说：“${Q}”`,
  laterOther: `许诚对程安说：“${Q}”随后告诉叶宁另一件事。`,
  prepared: `许诚对程安说：“${Q}”他准备告诉叶宁。`,
  moved: `许诚对叶宁说：“${Q}”随后许诚走到门外，叶宁留在屋内。`,
  onlyThis: `许诚对叶宁说：“${Q}”叶宁只听到他说这句话，没听到其他声音。`,
  clear: `许诚对程安说：“${Q}”叶宁在一旁听得一清二楚。`,
  heard: `许诚对程安说：“${Q}”叶宁听见了。`,
  wallHeard: `许诚隔着墙对叶宁说：“${Q}”叶宁听见了。`,
  wall: `许诚隔着墙对叶宁说：“${Q}”`,
  notHeard: `许诚对叶宁说：“${Q}”叶宁没有听见。`,
  half: `许诚对叶宁说：“${Q}”叶宁只听到一半。`,
  otherHeard: `许诚对程安说：“${Q}”程安只听到这句话。`,
  strongConflict: `许诚对叶宁说：“${Q}”叶宁听见了。`,
}

function fixture(body, { state = '', seq = 2, turn = 3 } = {}) {
  const made = makeBoundEvent({
    storyId: STORY, sessionId: 'session', seq, turn, body,
    present: PRESENT, scene: SCENE, state,
  })
  const resolved = resolveEventText(made.event, { nativeEvents: made.nativeEvents })
  // 同一（可能重复出现的）Q 以 evidence 引文首次锚定的位置为准。
  const start = resolved.text.indexOf(Q, made.event.evidence.quoteStart ?? 0)
  assert.ok(start >= 0, 'quote must exist in fixture body')
  return { ...made, resolved, start, end: start + Q.length }
}

function run(fx, {
  speakerId = 'xu', hearerId = 'ye', proposition = Q, reception = 'full', type = 'H',
} = {}) {
  return gateCandidates({
    candidates: [{
      cid: 'c1', type, eventId: fx.event.id, hearerId, speakerId,
      start: fx.start, end: fx.end, quote: Q, reception, basis: 'explicit', proposition,
    }],
    batch: new Map([[fx.event.id, { event: fx.event, resolved: fx.resolved, present: PRESENT, turnSeq: 3 }]]),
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

function knowledgeFor(events, { passes = [], fact = null, nativeEvents = [] } = {}) {
  return deriveKnowledge(fact ? [fact, ...events] : events, {
    cards: CARDS, semanticPasses: passes, nativeEvents,
  })
}

function finalContext(events, knowledge) {
  const story = { mode: 'formal', viewpointCardId: 'ye' }
  const scene = { present: PRESENT }
  const visibility = memoryVisibilityContext({ story, scene, cast: CARDS })
  const built = buildMemoryIndex({ events, knowledge, cast: CARDS, authorAliases: [] })
  const selected = selectMemory(new MemoryIndex(built.docs), Q, { visibility })
  const cognition = buildCognitionView(knowledge, { cast: CARDS })
  return { frame: formatMemoryFrame(selected), cognition: cognition.text, selected }
}

test('A02-01 共享证据范围契约：只承认引语前文与同句可用分句内的接收/屏障证据', () => {
  assert.equal(EVIDENCE_SCOPE_VERSION, 'utterance-scope/1')

  const later = ROWS.laterOther
  let scope = quoteScope(later, later.indexOf(Q), later.indexOf(Q) + Q.length)
  assert.equal(scope.post[0].usable, false, '“随后告诉…”属于后续事件，不得回指当前引语')
  assert.equal(receptionOf(scope, '叶宁'), null)

  const prepared = ROWS.prepared
  scope = quoteScope(prepared, prepared.indexOf(Q), prepared.indexOf(Q) + Q.length)
  assert.equal(scope.post.some(item => item.usable && item.raw.includes('准备')), false,
    '“准备告诉…”是未来意图，不构成已发生的接收')
  assert.ok(scope.post.some(item => !item.usable && item.raw.includes('准备告诉')),
    '“准备告诉…”整段后缀属于未来意图，只能作为不可用后缀，不能进入当前引语证据')
  assert.equal(receptionOf(scope, '叶宁'), null)

  const moved = ROWS.moved
  scope = quoteScope(moved, moved.indexOf(Q), moved.indexOf(Q) + Q.length)
  assert.equal(scope.post[0].usable, false, '“随后走到门外”是后续移动，不得否决当前发声')
  assert.equal(receptionOf(scope, '叶宁'), null)

  const onlyThis = ROWS.onlyThis
  scope = quoteScope(onlyThis, onlyThis.indexOf(Q), onlyThis.indexOf(Q) + Q.length)
  assert.equal(scope.post[0].usable, true)
  assert.equal(receptionOf(scope, '叶宁')?.kind, 'full', '“只听到这句话、没听到其他声音”仍是完整收到目标台词')

  const clear = ROWS.clear
  scope = quoteScope(clear, clear.indexOf(Q), clear.indexOf(Q) + Q.length)
  assert.equal(scope.post[0].usable, true)
  assert.equal(receptionOf(scope, '叶宁')?.kind, 'full', '同句明确旁听是同一引语的接收证据')

  for (const [label, body, check] of [
    ['否定', ROWS.notHeard, '叶宁没有听见'],
    ['部分', ROWS.half, '叶宁只听到一半'],
    ['他人目标', ROWS.otherHeard, '程安只听到这句话'],
  ]) {
    const start = body.indexOf(Q)
    scope = quoteScope(body, start, start + Q.length)
    assert.ok(scope, 'negated/partial/other-target clause must be located')
    assert.equal(receptionOf(scope, '叶宁'), null, `${label} evidence must not count as full reception`)
  }
})

test('A02-02 GPT 行3：后文“随后告诉叶宁另一件事”不得授权当前引语', () => {
  const fx = fixture(ROWS.laterOther)
  const gate = run(fx)
  assert.equal(gate.accepted.length, 1)
  const accepted = gate.accepted[0]
  assert.equal(accepted.characterId, 'ye')
  assert.equal(accepted.attributionBasis, 'physical-presence')
  assert.equal(accepted.permissionAuthority, 'none', '后续事件不是当前引语的受话证据')
  assert.equal(accepted.authorityContract, 'sekai-authority/1')
  assert.equal(gate.rejected.length, 0, '同场听闻是可保留的弱证据，不是硬拒绝')

  const dlg = analyzeDialogue(ROWS.laterOther, { cards: CARDS, present: PRESENT, aliases: [], state: '' })
  assert.equal(dlg.eligible.length, 1)
  assert.equal(dlg.eligible[0].characterId, 'cheng')
  assert.equal(dlg.eligible[0].attributionBasis, 'direct-address')

  const dir = mkdtempSync(join(tmpdir(), 'sekai-a02-later-'))
  const fact = authorFactEvent({ storyId: STORY, proposition: Q, secretFrom: ['ye'], seq: 1 })
  addPass(dir, 'p-later', gate.accepted)
  const knowledge = knowledgeFor([fx.event], { passes: readPassLog(dir).passes, fact, nativeEvents: fx.nativeEvents })
  const stored = knowledge.facts.find(entry => entry.proposition === Q)
  assert.ok(stored.secretFrom.includes('ye'), '后文告知另一件事不能解除当前台词的作者秘密限制')
  assert.deepEqual((stored.heardBy ?? []).filter(item => item.characterId === 'ye'), [])
  const ctx = finalContext([fact, fx.event], knowledge)
  assert.equal(ctx.frame.includes(Q), false, '叶宁视角不得读到未授权的 Q')
  assert.ok(ctx.cognition.includes('叶宁') || ctx.cognition.includes('未知') || ctx.cognition.includes('未授权'),
    '认知帧应说明叶宁未获得该秘密，而不是把普通同场当作已知')
})

test('A02-03 GPT 行4：未来“准备告诉”不否决已实际发生的台词', () => {
  const fx = fixture(ROWS.prepared)
  const gate = run(fx)
  assert.equal(gate.accepted.length, 1)
  const accepted = gate.accepted[0]
  assert.equal(accepted.characterId, 'ye')
  assert.equal(accepted.permissionAuthority, 'none', '“准备告诉叶宁”是未来意图，不授权当前引语')
  assert.equal(accepted.quote, Q)
  assert.equal(fx.resolved.text.slice(accepted.start, accepted.end), Q)
  assert.equal(gate.rejected.some(item => item.reason === 'non-actual-utterance'), false)

  const dlg = analyzeDialogue(ROWS.prepared, { cards: CARDS, present: PRESENT, aliases: [], state: '' })
  assert.equal(dlg.eligible.length, 1)
  assert.equal(dlg.eligible[0].characterId, 'cheng')
  assert.equal(dlg.eligible[0].proposition, Q, '实际台词必须留在确定性路径中')

  const dir = mkdtempSync(join(tmpdir(), 'sekai-a02-prepared-'))
  const fact = authorFactEvent({ storyId: STORY, proposition: Q, secretFrom: ['ye'], seq: 1 })
  addPass(dir, 'p-prepared', gate.accepted)
  const knowledge = knowledgeFor([fx.event], { passes: readPassLog(dir).passes, fact, nativeEvents: fx.nativeEvents })
  const stored = knowledge.facts.find(entry => entry.proposition === Q)
  assert.ok(stored.secretFrom.includes('ye'))
  assert.equal(knowledge.diagnostics.some(item => item.reason === 'non-actual-utterance'), false)
  assert.equal(finalContext([fact, fx.event], knowledge).frame.includes(Q), false)
})

test('A02-04 GPT 行5：后文移动/隔断不否决此前已说出的引语', () => {
  const fx = fixture(ROWS.moved)
  const gate = run(fx)
  assert.equal(gate.accepted.length, 1)
  assert.equal(gate.accepted[0].characterId, 'ye')
  assert.equal(gate.accepted[0].permissionAuthority, 'direct-address')
  assert.equal(gate.rejected.length, 0, '“随后走到门外”属于后文事件，不能回溯拒绝当前引语')

  const dlg = analyzeDialogue(ROWS.moved, { cards: CARDS, present: PRESENT, aliases: [], state: '' })
  assert.equal(dlg.eligible.length, 1)
  assert.equal(dlg.eligible[0].characterId, 'ye')
  assert.equal(dlg.eligible[0].attributionBasis, 'direct-address')

  const dir = mkdtempSync(join(tmpdir(), 'sekai-a02-moved-'))
  const fact = authorFactEvent({ storyId: STORY, proposition: Q, secretFrom: ['ye'], seq: 1 })
  addPass(dir, 'p-moved', gate.accepted)
  const knowledge = knowledgeFor([fx.event], { passes: readPassLog(dir).passes, fact, nativeEvents: fx.nativeEvents })
  const stored = knowledge.facts.find(entry => entry.proposition === Q)
  assert.equal(stored.secretFrom.includes('ye'), false, '当前引语直接对叶宁说出，后续移动不应撤销已发生的授权')
  assert.equal((stored.heardBy ?? []).some(item => item.characterId === 'ye'), true)
  assert.equal(finalContext([fact, fx.event], knowledge).frame.includes(Q), true)
})

test('A02-05 GPT 行6：“只听到这句话、没听到其他声音”是完整收到目标台词，不因否定其他声音而拒绝', () => {
  const fx = fixture(ROWS.onlyThis)
  const gate = run(fx)
  assert.equal(gate.accepted.length, 1)
  assert.equal(gate.accepted[0].characterId, 'ye')
  assert.equal(gate.accepted[0].permissionAuthority, 'direct-address')
  assert.equal(gate.rejected.some(item => item.reason === 'hearing-barrier'), false)

  const dlg = analyzeDialogue(ROWS.onlyThis, { cards: CARDS, present: PRESENT, aliases: [], state: '' })
  assert.equal(dlg.eligible.length, 1)
  assert.equal(dlg.eligible[0].characterId, 'ye')

  const dir = mkdtempSync(join(tmpdir(), 'sekai-a02-onlythis-'))
  const fact = authorFactEvent({ storyId: STORY, proposition: Q, secretFrom: ['ye'], seq: 1 })
  addPass(dir, 'p-onlythis', gate.accepted)
  const knowledge = knowledgeFor([fx.event], { passes: readPassLog(dir).passes, fact, nativeEvents: fx.nativeEvents })
  assert.equal(knowledge.facts.find(entry => entry.proposition === Q).secretFrom.includes('ye'), false)
  assert.equal(finalContext([fact, fx.event], knowledge).frame.includes(Q), true)
})

test('A02-06 GPT 行7/行8/隔墙听见：同句明确旁听按 named-reception 授权；隔墙一般屏障可被明确接收中和', () => {
  for (const [label, body] of [['听得一清二楚', ROWS.clear], ['叶宁听见了', ROWS.heard]]) {
    const fx = fixture(body)
    const gate = run(fx)
    assert.equal(gate.accepted.length, 1, `${label}: 同一引语的具名接收可被接受`)
    const accepted = gate.accepted[0]
    assert.equal(accepted.characterId, 'ye')
    assert.equal(accepted.attributionBasis, 'named-reception', `${label}: 旁听不是直接受话人`)
    assert.equal(accepted.permissionAuthority, 'named-reception')
    assert.equal(accepted.authorityContract, 'sekai-authority/1')

    const dlg = analyzeDialogue(body, { cards: CARDS, present: PRESENT, aliases: [], state: '' })
    assert.deepEqual(
      dlg.eligible.map(item => `${item.characterId}:${item.attributionBasis}`).sort(),
      ['cheng:direct-address', 'ye:named-reception'],
      `${label}: 直接受话人与明确旁听各自保留不同归属依据`,
    )

    const dir = mkdtempSync(join(tmpdir(), 'sekai-a02-named-'))
    const fact = authorFactEvent({ storyId: STORY, proposition: Q, secretFrom: ['ye'], seq: 1 })
    addPass(dir, 'p-named', gate.accepted)
    const knowledge = knowledgeFor([fx.event], { passes: readPassLog(dir).passes, fact, nativeEvents: fx.nativeEvents })
    const stored = knowledge.facts.find(entry => entry.proposition === Q)
    assert.equal(stored.secretFrom.includes('ye'), false, `${label}: 同句明确完整接收解除当前作者秘密限制`)
    assert.equal((stored.heardBy ?? []).some(item => item.characterId === 'ye'), true)
    assert.equal(finalContext([fact, fx.event], knowledge).frame.includes(Q), true)
  }

  const wallHeard = fixture(ROWS.wallHeard)
  const wallGate = run(wallHeard)
  assert.equal(wallGate.accepted.length, 1, '隔墙但同句明确叶宁听见，属于可解释的一般屏障而非绝对拒绝')
  assert.equal(wallGate.accepted[0].permissionAuthority, 'direct-address')
  assert.equal(wallGate.rejected.length, 0)
  const wallDlg = analyzeDialogue(ROWS.wallHeard, { cards: CARDS, present: PRESENT, aliases: [], state: '' })
  assert.equal(wallDlg.eligible.length, 1)
  assert.equal(wallDlg.eligible[0].characterId, 'ye')
})

test('A02-07 边界：隔墙无接收/明确否定/部分接收/他人目标均不授权；强物理障碍不被明确听见覆盖', () => {
  const wall = fixture(ROWS.wall)
  const wallGate = run(wall)
  assert.equal(wallGate.accepted.length, 0, '隔着墙且没有同句接收证据时必须拒绝')
  assert.equal(wallGate.rejected[0].reason, 'hearing-barrier')
  assert.equal(analyzeDialogue(ROWS.wall, { cards: CARDS, present: PRESENT, aliases: [], state: '' }).eligible.length, 0)

  const notHeard = fixture(ROWS.notHeard)
  const notHeardGate = run(notHeard)
  assert.equal(notHeardGate.accepted.length, 0, '同句明确没听见是听闻障碍，不得接受 full H')
  assert.equal(notHeardGate.rejected[0].reason, 'hearing-barrier')
  assert.equal(analyzeDialogue(ROWS.notHeard, { cards: CARDS, present: PRESENT, aliases: [], state: '' }).eligible.length, 0)

  const half = fixture(ROWS.half)
  const halfGate = run(half)
  assert.equal(halfGate.accepted.length, 0, 'full 候选遇到同句只听到一半必须拒绝')
  assert.equal(halfGate.rejected[0].reason, 'hearing-partial')
  const halfDlg = analyzeDialogue(ROWS.half, { cards: CARDS, present: PRESENT, aliases: [], state: '' })
  assert.equal(halfDlg.eligible.length, 0)

  const otherHeard = fixture(ROWS.otherHeard)
  const otherGate = run(otherHeard)
  assert.equal(otherGate.accepted.length, 1)
  assert.equal(otherGate.accepted[0].permissionAuthority, 'none', '“只听到这句话”若属于他人目标，不能挪给叶宁')
  const otherDlg = analyzeDialogue(ROWS.otherHeard, { cards: CARDS, present: PRESENT, aliases: [], state: '' })
  assert.equal(otherDlg.eligible.length, 1)
  assert.equal(otherDlg.eligible[0].characterId, 'cheng')

  const strong = fixture(ROWS.strongConflict, { state: '叶宁戴着隔音耳罩，听不见。' })
  const strongGate = run(strong)
  assert.equal(strongGate.accepted.length, 0, '强物理不可能（隔音耳罩/听不见）不能被“叶宁听见了”直接覆盖')
  assert.equal(strongGate.rejected[0].reason, 'hearing-barrier')
  const strongDlg = analyzeDialogue(ROWS.strongConflict, {
    cards: CARDS, present: PRESENT, aliases: [], state: '叶宁戴着隔音耳罩，听不见。',
  })
  assert.equal(strongDlg.eligible.length, 0)
  assert.ok(strongDlg.candidates.length >= 1)
})

test('A02-08 正向正常交流与合理认知：直接受话/普通同场区分、无接收不强制拒绝', () => {
  const direct = fixture(ROWS.direct)
  const directGate = run(direct)
  assert.equal(directGate.accepted[0].permissionAuthority, 'direct-address')
  const directDlg = analyzeDialogue(ROWS.direct, { cards: CARDS, present: PRESENT, aliases: [], state: '' })
  assert.equal(directDlg.eligible.length, 1)
  assert.equal(directDlg.eligible[0].characterId, 'ye')

  const other = fixture(ROWS.other)
  const otherGate = run(other)
  assert.equal(otherGate.accepted.length, 1)
  assert.equal(otherGate.accepted[0].characterId, 'ye')
  assert.equal(otherGate.accepted[0].permissionAuthority, 'none', '对第三人说话时同场叶宁不能借同场获得作者授权')
  const otherDlg = analyzeDialogue(ROWS.other, { cards: CARDS, present: PRESENT, aliases: [], state: '' })
  assert.equal(otherDlg.eligible.length, 1)
  assert.equal(otherDlg.eligible[0].characterId, 'cheng')
  const dir = mkdtempSync(join(tmpdir(), 'sekai-a02-other-'))
  const fact = authorFactEvent({ storyId: STORY, proposition: Q, secretFrom: ['ye'], seq: 1 })
  addPass(dir, 'p-other', otherGate.accepted)
  const knowledge = knowledgeFor([other.event], { passes: readPassLog(dir).passes, fact, nativeEvents: other.nativeEvents })
  const stored = knowledge.facts.find(entry => entry.proposition === Q)
  assert.ok(stored.secretFrom.includes('ye'), '普通同场只证明可能听见，不解除作者秘密限制')
  assert.equal((stored.heardBy ?? []).some(item => item.characterId === 'ye'), false)
  const ctx = finalContext([fact, other.event], knowledge)
  assert.equal(ctx.frame.includes(Q), false)
  // 普通交流本身仍可产生普通认知：程安作为直接受话人可听闻。
  assert.ok((stored.heardBy ?? []).some(item => item.characterId === 'cheng'))
})

test('A02-09 观察与偶然发现不依赖于听闻授权：witnessed/knowledgeEffects 可解除秘密限制，推断不能升级为事实', () => {
  const base = makeBoundEvent({
    storyId: STORY, sessionId: 'session', seq: 1, turn: 1, body: '作者设定：保险柜密码只有叶宁不该知道。',
    present: PRESENT, scene: SCENE, state: '',
  })
  const fact = authorFactEvent({ storyId: STORY, proposition: Q, secretFrom: ['ye'], seq: 1 })
  const observation = {
    ...base.event,
    id: 'ev-observation',
    seq: 2,
    kind: 'turn',
    authority: 'prose',
    question: '',
    facts: [],
    evidence: {
      ...base.event.evidence,
      quote: '叶宁亲眼看见许诚把写有四二七一的纸条摊在桌上，确认了保险柜密码是四二七一。',
      textHash: 'a'.repeat(64),
      quoteStart: 0,
      quoteEnd: 1,
    },
    knowledgeEffects: [{ proposition: Q, who: 'ye', source: 'witnessed', confidence: 1 }],
  }
  const observed = deriveKnowledge([fact, observation], { cards: CARDS })
  const observedFact = observed.facts.find(entry => entry.proposition === Q)
  assert.equal(observedFact.secretFrom.includes('ye'), false, '实际观察属于经确认的认知来源，可解除只针对听闻的作者限制')
  assert.ok(observedFact.knownBy.some(item => item.cardId === 'ye' && item.source === 'witnessed'))
  assert.ok(observed.perceptions.some(item => item.characterId === 'ye' && item.via === 'witnessed'))
  const observedCtx = finalContext([fact, observation], observed)
  assert.equal(observedCtx.frame.includes(Q), true)
  assert.ok(observedCtx.cognition.includes('亲历'))

  // 对照：没有观察/接收证据的推断只形成主观信念，不能释放秘密限制，也不能写成客观事实。
  const inference = {
    ...observation, id: 'ev-inference',
    knowledgeEffects: [{ proposition: Q, who: 'ye', source: 'inferred', confidence: 0.6 }],
  }
  const inferred = deriveKnowledge([fact, inference], { cards: CARDS })
  const inferredFact = inferred.facts.find(entry => entry.proposition === Q)
  assert.ok(inferredFact.secretFrom.includes('ye'), '仅推断不能解除作者秘密限制')
  assert.equal(inferredFact.knownBy.some(item => item.cardId === 'ye' && item.source !== 'inferred'), false)
  assert.ok(inferred.beliefs.some(item => item.characterId === 'ye' && item.source === 'inferred'))
  const inferredCtx = finalContext([fact, inference], inferred)
  // 推断只能以“主观信念”进入限知上下文，不能作为客观事实/作者声明展开。
  assert.equal(inferredCtx.selected.hits.some(item => item.kind === 'fact' || item.kind === 'author'), false)
  assert.ok(inferredCtx.frame.includes('主观信念'))
  assert.equal(inferredCtx.frame.includes('作者声明不知情'), false)

  // 偶然发现：同一文本证据里先有实际引语/观察，后续普通行动不撤销它；无明确接收的普通听闻不授权。
  const discovered = makeBoundEvent({
    storyId: STORY, sessionId: 'session', seq: 4, turn: 4,
    body: '叶宁在旧抽屉里偶然发现一张写着「保险柜密码是四二七一」的纸条，才知道许诚早已把密码记下。',
    present: PRESENT, scene: SCENE, state: '',
  })
  // 直接由前台的 knowledgeEffects 承担“发现”的认知来源（不是听闻 H）。
  const discovery = {
    ...discovered.event, id: 'ev-discovery', seq: 4,
    knowledgeEffects: [{ proposition: Q, who: 'ye', source: 'witnessed', confidence: 1 }],
  }
  const found = deriveKnowledge([fact, discovery], { cards: CARDS })
  assert.equal(found.facts.find(entry => entry.proposition === Q).secretFrom.includes('ye'), false)
  assert.ok(found.facts.find(entry => entry.proposition === Q).knownBy.some(item => item.cardId === 'ye' && item.source === 'witnessed'))
})

test('A02-10 撤回与跨批次归属：撤回后秘密恢复；full/partial 跨批次不误判冲突；旧记录缺契约不释放', () => {
  const fx = fixture(ROWS.direct)
  const fact = authorFactEvent({ storyId: STORY, proposition: Q, secretFrom: ['ye'], seq: 1 })
  const dir = mkdtempSync(join(tmpdir(), 'sekai-a02-attr-'))
  const gate = run(fx)
  assert.equal(gate.accepted.length, 1)
  addPass(dir, 'p-full', gate.accepted)
  const knowledge = knowledgeFor([fx.event], { passes: readPassLog(dir).passes, fact, nativeEvents: fx.nativeEvents })
  const stored = knowledge.facts.find(entry => entry.proposition === Q)
  assert.equal(stored.secretFrom.includes('ye'), false)
  assert.ok((stored.heardBy ?? []).some(item => item.characterId === 'ye'))
  assert.equal(finalContext([fact, fx.event], knowledge).frame.includes(Q), true)

  // 撤回事件：撤销后不能继续凭被撤回的听闻解除作者限制。
  const retract = {
    id: 'e-retract-1', seq: 3, kind: 'retract', status: 'committed', authority: 'author', supersedes: fx.event.id,
  }
  const retracted = knowledgeFor([fx.event, retract], {
    passes: readPassLog(dir).passes, fact, nativeEvents: fx.nativeEvents,
  })
  const retractedFact = retracted.facts.find(entry => entry.proposition === Q)
  assert.ok(retractedFact.secretFrom.includes('ye'), '撤回发言后作者秘密限制恢复')
  assert.equal((retractedFact.heardBy ?? []).filter(item => item.characterId === 'ye').length, 0)
  assert.equal(finalContext([fact, fx.event, retract], retracted).frame.includes(Q), false)

  // 跨批次：同一发言的 full 与 partial 候选分别来自不同批次，必须保留 full、不误报归属冲突。
  const fx2 = fixture(ROWS.other)
  const dir2 = mkdtempSync(join(tmpdir(), 'sekai-a02-crossbatch-'))
  const full = run(fx2, { proposition: Q, reception: 'full' })
  const partial = run(fx2, { proposition: '保险柜密码', reception: 'partial' })
  assert.equal(full.accepted.length, 1)
  assert.equal(partial.accepted.length, 1)
  addPass(dir2, 'p-f', full.accepted)
  addPass(dir2, 'p-p', partial.accepted)
  const cross = knowledgeFor([fx2.event], { passes: readPassLog(dir2).passes, fact, nativeEvents: fx2.nativeEvents })
  assert.equal(cross.diagnostics.some(item => item.reason === 'semantic-attribution-conflict'), false)
  assert.equal(cross.perceptions.filter(item => item.characterId === 'ye').length, 2, 'full 与 partial 均保留为感知记录')
  assert.ok(cross.facts.find(entry => entry.proposition === Q).secretFrom.includes('ye'), '非受话的同场听闻不得解除秘密')

  // 旧批次（无 authorityContract）即使声明了 direct-address，也只保留感知，不解除作者秘密限制。
  // 用确定性路径只支持程安的正文，避免直接对叶宁说话的确定性记录独立释放秘密。
  const legacyFx = fixture(ROWS.laterOther)
  const legacyGate = run(legacyFx)
  const legacy = {
    ...legacyGate.accepted[0],
    permissionAuthority: 'direct-address', attributionBasis: 'direct-address',
    addressedTo: ['ye'], evidenceClass: 'explicit',
  }
  delete legacy.authorityContract
  const dir3 = mkdtempSync(join(tmpdir(), 'sekai-a02-legacy-'))
  addPass(dir3, 'p-legacy', [legacy])
  const legacyKnowledge = knowledgeFor([legacyFx.event], { passes: readPassLog(dir3).passes, fact, nativeEvents: legacyFx.nativeEvents })
  assert.ok(legacyKnowledge.facts.find(entry => entry.proposition === Q).secretFrom.includes('ye'))
  assert.equal((legacyKnowledge.facts.find(entry => entry.proposition === Q).heardBy ?? []).some(item => item.characterId === 'ye'), false)
})

test('A02-11 B02 长正文中段台词：确定性听闻与语义坐标相对同一全文，摘录外的台词仍可授权', () => {
  const filler = '安静的房间。'.repeat(90)
  const body = `${filler}许诚对叶宁说：“${Q}”${filler}`
  const fx = fixture(body)
  assert.ok(fx.start > 480, '目标台词必须位于账本头尾摘录之外')

  const comm = deriveCommunication(fx.event, { nativeEvents: fx.nativeEvents })
  assert.equal(comm.status, 'accepted-hearing')
  assert.equal(comm.heard.length, 1)
  const heard = comm.heard[0]
  assert.equal(heard.characterId, 'ye')
  assert.equal(heard.start, fx.start)
  assert.equal(fx.resolved.text.slice(heard.start, heard.end), Q, 'heard 坐标必须能切回全文中的原话')

  const gate = run(fx)
  assert.equal(gate.accepted.length, 1)
  assert.equal(gate.accepted[0].start, heard.start, '语义 accepted 与确定性 heard 使用同一全文坐标')
  assert.equal(gate.accepted[0].end, heard.end)
  assert.equal(gate.accepted[0].permissionAuthority, 'direct-address')

  const dir = mkdtempSync(join(tmpdir(), 'sekai-a02-long-'))
  const fact = authorFactEvent({ storyId: STORY, proposition: Q, secretFrom: ['ye'], seq: 1 })
  addPass(dir, 'p-long', gate.accepted)
  const knowledge = knowledgeFor([fx.event], { passes: readPassLog(dir).passes, fact, nativeEvents: fx.nativeEvents })
  const stored = knowledge.facts.find(entry => entry.proposition === Q)
  assert.equal(stored.secretFrom.includes('ye'), false, '中段直接受话经全文核验后应解除秘密限制')
  assert.equal((stored.heardBy ?? []).some(item => item.characterId === 'ye'), true)
})

test('A02-12 同一分句先发生接收、再出现将来/后续/移动标记：保留标记前接收，后缀不授权也不否决', () => {
  const cases = [
    { label: '明天告诉程安', body: `许诚隔着墙对叶宁说：“${Q}”叶宁听见了并决定明天告诉程安另一件事。`, marker: '明天' },
    { label: '准备随后告诉程安', body: `许诚隔着墙对叶宁说：“${Q}”叶宁听见了并准备随后告诉程安另一件事。`, marker: '准备' },
    { label: '听见后走到门外', body: `许诚隔着墙对叶宁说：“${Q}”叶宁听见了并随后走到门外。`, marker: '随后' },
  ]
  for (const { label, body, marker } of cases) {
    const start = body.indexOf(Q)
    const scope = quoteScope(body, start, start + Q.length)
    assert.ok(scope, `${label}: quote must be located`)
    const received = scope.post.find(item => item.usable && item.raw.includes('叶宁听见了'))
    assert.ok(received, `${label}: “听见了”位于首个后续/将来/移动标记之前，必须保留为可用前缀`)
    assert.equal(received.raw.includes(marker), false, `${label}: 标记及其后缀不得进入可用证据`)
    assert.ok(scope.post.some(item => !item.usable), `${label}: 标记起的后缀必须不可用`)
    assert.equal(receptionOf(scope, '叶宁')?.kind, 'full', `${label}: 标记前明确接收仍算同一引语`)
    assert.equal(receptionOf(scope, '程安'), null, `${label}: 后缀中的“告诉程安”不得成为当前引语的接收证据`)
    assert.equal(conditionAppliesToQuote(scope, { kind: 'body', at: body.indexOf('听见了') }), true,
      `${label}: 前缀内的身体证据仍属于当前引语`)
    assert.equal(conditionAppliesToQuote(scope, { kind: 'body', at: body.indexOf(marker) }), false,
      `${label}: 标记起的条件属于后续事件，不得裁决当前引语`)

    // 隔着墙是一般屏障；标记前的明确接收仍能中和它，不能因后文计划/移动误拒前句。
    const fx = fixture(body)
    const gate = run(fx)
    assert.equal(gate.rejected.some(item => item.reason === 'hearing-barrier'), false,
      `${label}: 后文标记不得抹去同一分句前缀的接收`)
    assert.equal(gate.accepted.length, 1, `${label}: 当前引语应作为一次发声被接受`)
    assert.equal(gate.accepted[0].characterId, 'ye')
    assert.equal(gate.accepted[0].permissionAuthority, 'direct-address', `${label}: 当前引语只授权叶宁受话`)
    assert.equal(gate.accepted[0].quote, Q)

    // 后续“告诉程安”不得把程安变成当前引语的受话人。
    // 若工程仍把程安作为弱同场听闻保留，其权限也只能是 none，不能是授权性依据。
    const other = run(fx, { hearerId: 'cheng' })
    for (const item of other.accepted) {
      assert.equal(item.permissionAuthority, 'none', `${label}: “随后/明天告诉程安”不得给程安当前引语受话授权`)
      assert.equal(item.quote, Q)
    }
    const dlg = analyzeDialogue(body, { cards: CARDS, present: PRESENT, aliases: [], state: '' })
    const ye = dlg.eligible.find(item => item.characterId === 'ye')
    assert.ok(ye, `${label}: 确定性链路保留叶宁的当前引语听闻`)
    assert.equal(ye.attributionBasis, 'direct-address')
    assert.equal(dlg.eligible.some(item => item.characterId === 'cheng'), false,
      `${label}: 后续“告诉程安”不产生当前引语的受话候选`)
  }
})
