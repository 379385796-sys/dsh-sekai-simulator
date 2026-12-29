import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { makeBoundEvent, authorFactEvent, CARDS, ALIASES } from '../../probes/lib/bound.mjs'
import { resolveEventText, nativeAssistantText } from '../semantic/resolve.js'
import { gateCandidates, verifyBinding } from '../semantic/gate.js'
import { runSemanticPass } from '../semantic/runner.js'
import { semanticConfig, planBatch, pendingWindow, overlapCount } from '../semantic/scheduler.js'
import { buildBatchRequest, normalizeResponse, extractJson, MAX_QUOTE_CHARS } from '../semantic/protocol.js'
import { appendPass, readPasses, verifyPass, sealPass } from '../semantic/pass.js'
import { deriveKnowledge } from '../store.js'
import { buildCognitionView } from '../cognition.js'

const CAST = new Map(CARDS.map(card => [card.id, card]))
const P = '明天改走东侧路线，通知码是石径九。'
const longBody = `许诚把地图摊开。${'雨声落在铁皮顶上，屋里的人都没有说话。'.repeat(40)}“明天改走东侧路线，通知码是石径九。”叶宁点头。`
const baseTurn = (overrides = {}) => makeBoundEvent({
  storyId: 's', sessionId: 'session', seq: overrides.seq ?? 2, turn: overrides.turn ?? 3,
  body: overrides.body ?? `许诚把地图摊开，指尖点在东侧：“明天改走东侧路线，通知码是石径九。”叶宁点头。`,
  present: overrides.present ?? ['许诚', '叶宁'],
  scene: { time: '傍晚', location: '测绘站', sound: '安静' },
  state: overrides.state ?? '',
})

test('resolve: 短正文 ledger-full，长正文 native-full，无原生则 excerpt-only', () => {
  const short = baseTurn()
  assert.equal(resolveEventText(short.event, { nativeEvents: short.nativeEvents }).tier, 'ledger-full')

  const long = baseTurn({ body: longBody, turn: 4 })
  assert.ok(long.event.evidence.quote.length < long.event.evidence.textChars)
  assert.equal(resolveEventText(long.event, { nativeEvents: [] }).tier, 'excerpt-only')
  const native = resolveEventText(long.event, { nativeEvents: long.nativeEvents })
  assert.equal(native.tier, 'native-full')
  assert.equal(native.verified, true)
  assert.equal(native.chars, longBody.length)

  // 原生文本被篡改时必须退化，而不是"差不多就用"
  const tampered = long.nativeEvents.map(event => event.type === 'assistant/message'
    ? { ...event, data: { content: [{ type: 'text', text: longBody.replace('东侧', '西侧') }] } }
    : event)
  assert.equal(resolveEventText(long.event, { nativeEvents: tampered }).verified, false)
  assert.equal(nativeAssistantText(tampered, long.event.evidence.messageSeq).includes('西侧'), true)
})

test('gate: 逐字区间、引号、在场、作者身份、非实际发言都被拦截', () => {
  const fixture = baseTurn()
  const resolved = resolveEventText(fixture.event, { nativeEvents: fixture.nativeEvents })
  const batch = new Map([[fixture.event.id, { event: fixture.event, resolved, present: ['许诚', '叶宁'], turnSeq: 3 }]])
  const ctx = { batch, cast: CAST, aliases: ALIASES, activeIds: new Set([fixture.event.id]) }
  const text = resolved.text
  const start = text.indexOf('明天改走东侧路线')
  const end = start + '明天改走东侧路线，通知码是石径九。'.length
  const base = { cid: 'c1', type: 'H', eventId: fixture.event.id, hearerId: 'ye', speakerId: 'xu', start, end, quote: text.slice(start, end), reception: 'full', basis: 'action-attribution', proposition: text.slice(start, end), confidence: 0.9 }

  assert.equal(verifyBinding(fixture.event).ok, true)
  assert.equal(gateCandidates({ ...ctx, candidates: [base] }).accepted.length, 1)
  // 下标整体偏移、但原话逐字唯一：由程序重新锚定，不采用模型给的数字。
  const repaired = gateCandidates({ ...ctx, candidates: [{ ...base, start: start + 1 }] })
  assert.equal(repaired.accepted.length, 1)
  assert.equal(repaired.accepted[0].spanRepaired, true)
  assert.deepEqual(repaired.accepted[0].modelSpan, { start: start + 1, end })
  // 原话有一次笔误就不能重锚定，必须拒绝。
  assert.deepEqual(gateCandidates({ ...ctx, candidates: [{ ...base, quote: '明天改走东侧路线，通知码是石径八。' }] }).rejected[0].reason, 'span-mismatch')
  // 不在引号内的叙述句不能当听闻。
  const narration = text.indexOf('叶宁点头')
  assert.deepEqual(gateCandidates({ ...ctx, candidates: [{ ...base, start: narration, end: narration + 4, quote: '叶宁点头' }] }).rejected[0].reason, 'not-a-quoted-utterance')

  assert.deepEqual(gateCandidates({ ...ctx, candidates: [{ ...base, hearerId: 'cheng' }] }).rejected[0].reason, 'hearer-not-in-scene')
  assert.deepEqual(gateCandidates({ ...ctx, candidates: [{ ...base, hearerId: 'guest' }] }).rejected[0].reason, 'unknown-hearer')
  assert.deepEqual(gateCandidates({ ...ctx, candidates: [{ ...base, speakerId: null }] }).rejected[0].reason, 'speaker-unresolved')
  assert.deepEqual(gateCandidates({ ...ctx, candidates: [{ ...base, speakerId: 'ye' }] }).rejected[0].reason, 'self-address')
  assert.deepEqual(gateCandidates({ ...ctx, candidates: [{ ...base, hearerId: '来客' }] }).rejected[0].reason, 'unknown-hearer')
  assert.deepEqual(gateCandidates({ ...ctx, candidates: [{ ...base, eventId: 'e-999999' }] }).rejected[0].reason, 'event-not-in-batch')
  // 模型给的 proposition 只作审计：H 的命题强制等于原话，不允许概括漂移。
  const rewording = gateCandidates({ ...ctx, candidates: [{ ...base, proposition: '路线改到东侧' }] })
  assert.equal(rewording.accepted[0].proposition, base.quote)
  assert.equal(rewording.accepted[0].modelProposition, '路线改到东侧')
  // 模型省略起止下标并照抄带引号的原话：剥离外层引号后由程序唯一锚定，
  // 不能因为缺少下标而把合法听闻误判为引号外叙述。
  const quoted = gateCandidates({ ...ctx, candidates: [{ ...base, start: null, end: null, quote: `“${base.quote}”` }] })
  assert.equal(quoted.accepted.length, 1)
  assert.equal(quoted.accepted[0].quote, base.quote)
  assert.equal(quoted.accepted[0].quoteTrimmed, true)
  assert.equal(quoted.accepted[0].spanRepaired, true)
  assert.equal(quoted.accepted[0].spanSource, 'program-located')
  assert.deepEqual(quoted.accepted[0].modelSpan, { start: null, end: null })
  // 模型给出了恰好包住外层引号的下标与引文：只修正区间（不重锚定），
  // 模型原始下标仍必须留在 modelSpan，不能因 spanRepaired=false 而丢失。
  const quotedWithSpan = gateCandidates({ ...ctx, candidates: [{ ...base, start: start - 1, end: end + 1, quote: `“${base.quote}”` }] })
  assert.equal(quotedWithSpan.accepted.length, 1)
  assert.equal(quotedWithSpan.accepted[0].quote, base.quote)
  assert.equal(quotedWithSpan.accepted[0].start, base.start)
  assert.equal(quotedWithSpan.accepted[0].end, base.end)
  assert.equal(quotedWithSpan.accepted[0].quoteTrimmed, true)
  assert.equal(quotedWithSpan.accepted[0].spanRepaired, false)
  assert.deepEqual(quotedWithSpan.accepted[0].modelSpan, { start: start - 1, end: end + 1 })
  // 剥离仅移除首尾成对引号，不能把引号外的叙述“洗白”为引语。
  const quotedNarration = gateCandidates({ ...ctx, candidates: [{ ...base, start: null, end: null, quote: '“叶宁点头”' }] })
  assert.equal(quotedNarration.accepted.length, 0)
  assert.equal(quotedNarration.rejected[0].reason, 'not-a-quoted-utterance')
  assert.equal(gateCandidates({ ...ctx, candidates: [{ ...base, type: 'B' }] }).beliefs.length, 1)
  assert.equal(gateCandidates({ ...ctx, candidates: [{ ...base, type: 'B' }] }).accepted.length, 0)
  assert.equal(gateCandidates({ ...ctx, candidates: [{ ...base, type: 'U' }] }).undecided.length, 1)
})

test('gate: 心想、假设与将来发言不算已发生交流', () => {
  const cases = [
    { body: '许诚心想：“明天改走东侧路线，通知码是石径九。”叶宁在翻书。', reason: 'non-actual-utterance' },
    { body: '如果许诚说：“明天改走东侧路线，通知码是石径九。”叶宁会怎么答？', reason: 'non-actual-utterance' },
    { body: '许诚本来要说：“明天改走东侧路线，通知码是石径九。”却没开口。', reason: 'non-actual-utterance' },
  ]
  for (const item of cases) {
    const fixture = baseTurn({ body: item.body })
    const resolved = resolveEventText(fixture.event, { nativeEvents: fixture.nativeEvents })
    const start = resolved.text.indexOf('明天改走东侧路线')
    const end = start + '明天改走东侧路线，通知码是石径九。'.length
    const result = gateCandidates({
      candidates: [{ cid: 'c1', type: 'H', eventId: fixture.event.id, hearerId: 'ye', speakerId: 'xu', start, end, quote: resolved.text.slice(start, end), reception: 'full', basis: 'explicit', proposition: resolved.text.slice(start, end) }],
      batch: new Map([[fixture.event.id, { event: fixture.event, resolved, present: ['许诚', '叶宁'], turnSeq: 3 }]]),
      cast: CAST, aliases: ALIASES, activeIds: new Set([fixture.event.id]),
    })
    assert.equal(result.accepted.length, 0, item.body)
    assert.equal(result.rejected[0].reason, item.reason, item.body)
  }
})

test('gate: 局部说话人归属只拒绝同句直接冲突，否定/反应/代词回退不误拒', () => {
  const localCast = new Map([
    ['he', { id: 'he', name: '何秋' }],
    ['shen', { id: 'shen', name: '沈知夏' }],
    ['luo', { id: 'luo', name: '罗大海' }],
    ['lin', { id: 'lin', name: '林小满' }],
    ['zhou', { id: 'zhou', name: '周婶' }],
  ])
  const localPresent = ['何秋', '沈知夏', '罗大海', '林小满', '周婶']
  const check = (body, quote, speakerId, hearerId, present = localPresent, cast = localCast) => {
    const fixture = baseTurn({ body, present })
    const resolved = resolveEventText(fixture.event, { nativeEvents: fixture.nativeEvents })
    const start = resolved.text.indexOf(quote)
    const end = start + quote.length
    return gateCandidates({
      candidates: [{ cid: 'c1', type: 'H', eventId: fixture.event.id, hearerId, speakerId, start, end, quote, reception: 'full', basis: 'action-attribution', proposition: quote, confidence: 0.9 }],
      batch: new Map([[fixture.event.id, { event: fixture.event, resolved, present, turnSeq: 3 }]]),
      cast, aliases: ALIASES, activeIds: new Set([fixture.event.id]),
    })
  }

  // 紧邻引语的叙述明确是周婶接话；模型把相邻的罗大海/林小满当说话人时必须拒绝。
  const t4c2 = '“你那手都伸出去了。”周婶立刻接上，嗓门亮得很，“老何都摇头了，你还往前凑。要我说，钱就不能给罗大海经手，去年那笔账到今天还没说清呢。”'
  const wrongT4c2 = check(t4c2, '要我说，钱就不能给罗大海经手，去年那笔账到今天还没说清呢。', 'luo', 'lin')
  assert.equal(wrongT4c2.accepted.length, 0)
  assert.equal(wrongT4c2.rejected[0].reason, 'speaker-conflict')
  assert.equal(wrongT4c2.rejected[0].inferredSpeakerId, 'zhou')
  assert.equal(wrongT4c2.rejected[0].inferredRule, 'pre-attribution')
  assert.equal(check(t4c2, '要我说，钱就不能给罗大海经手，去年那笔账到今天还没说清呢。', 'zhou', 'lin').accepted.length, 1)

  // 同一段内的第三句话仍由周婶说；不能因为接触对象是何秋就把何秋当说话人。
  const t4c3 = '“不定怎么弄？”周婶急了，嗓门又往上抬，雨声几乎没压住，“雨可不等人！依我说，这钱得找个稳当人拿着。老何——”她转向何秋，“你管着礼堂的钥匙，账上也清爽，这钱你收着，大家伙儿都放心。你倒是说句话呀？”'
  const wrongT4c3 = check(t4c3, '你管着礼堂的钥匙，账上也清爽，这钱你收着，大家伙儿都放心。', 'lin', 'he')
  assert.equal(wrongT4c3.accepted.length, 0)
  assert.equal(wrongT4c3.rejected[0].reason, 'speaker-conflict')
  assert.equal(wrongT4c3.rejected[0].inferredSpeakerId, 'zhou')
  assert.equal(wrongT4c3.rejected[0].inferredRule, 'pre-voice')
  assert.equal(check(t4c3, '你管着礼堂的钥匙，账上也清爽，这钱你收着，大家伙儿都放心。', 'zhou', 'he').accepted.length, 1)

  // T1：引语前主语是代词“她”，没有同句具名直接归属；严格规则不靠段落回退猜测，
  // 不据此拒绝。该条交给 prompt 定向修复，不拿合法记忆误拒换取 gate 3/3。
  const t1c3 = '沈知夏一直没接话。她把手机屏幕按暗，收进外套口袋里，走进去几步，站在那块水痕下方仰头看了看，又回头望了眼门外的雨幕。“小满，钱先收起来。”她声音不高，“屋顶该怎么修、今晚能不能用，不是咱们当场拍板的事。”'
  assert.equal(check(t1c3, '小满，钱先收起来。', 'lin', 'shen').accepted.length, 1)
  assert.equal(check(t1c3, '小满，钱先收起来。', 'shen', 'lin').accepted.length, 1)

  // A–E：合成自然叙述中，前置明确归属、他人反应、否定、代词主语或唯一具名主体
  // 不是说话人时，都不能被当成高置信冲突误拒。
  const a = '许诚说：“明天改走东侧路线，通知码是石径九。”叶宁笑了。'
  const b = '许诚说：“明天改走东侧路线，通知码是石径九。”叶宁没有接话。'
  const c = '许诚说：“明天改走东侧路线，通知码是石径九。”叶宁没有回答。'
  const d = '许诚没接话。“明天改走东侧路线，通知码是石径九。”'
  const e = '许诚抬起头。她低声说：“明天改走东侧路线，通知码是石径九。”'
  const local = ['许诚', '叶宁', '程安']
  // 引语本身包含“如果/打算/准备/心想”时仍是真实说出口的话；只有引号外叙述
  // 假设、心想或未发生才拒绝。
  for (const [body, quote] of [
    ['许诚说：“如果明天下雨，就改走东侧路线。”叶宁点头。', '如果明天下雨，就改走东侧路线。'],
    ['许诚说：“我准备明天通知石径九。”叶宁点头。', '我准备明天通知石径九。'],
    ['许诚说：“我打算明早改走东侧路线。”叶宁点头。', '我打算明早改走东侧路线。'],
  ]) {
    const result = check(body, quote, 'xu', 'ye', local, CAST)
    assert.equal(result.accepted.length, 1, `引语内的假设/准备不能拒绝真实发言: ${body}`)
    assert.equal(result.rejected.some(item => item.reason === 'non-actual-utterance'), false)
  }
  for (const [body, speakerId] of [[a, 'xu'], [b, 'xu'], [c, 'xu'], [d, 'ye'], [e, 'ye']]) {
    const result = check(body, '明天改走东侧路线，通知码是石径九。', speakerId, 'cheng', local, CAST)
    assert.equal(result.accepted.length, 1, `合法记忆不应被 speaker-conflict 误拒: ${body}`)
    assert.equal(result.rejected.some(item => item.reason === 'speaker-conflict'), false)
  }
  // 前置“许诚说”与后置“叶宁说”分别归属；他人反应不是后置归属。
  assert.equal(check(a, '明天改走东侧路线，通知码是石径九。', 'xu', 'ye', local, CAST).accepted.length, 1)
  assert.equal(check(b, '明天改走东侧路线，通知码是石径九。', 'xu', 'ye', local, CAST).accepted.length, 1)
  assert.equal(check(c, '明天改走东侧路线，通知码是石径九。', 'xu', 'ye', local, CAST).accepted.length, 1)

  // 后置明确“叶宁说”时，前面的许诚动作/否定不能把说话人错判成许诚。
  const postTag = '许诚一拍桌子。“明天改走东侧路线，通知码是石径九。”叶宁说。'
  assert.equal(check(postTag, '明天改走东侧路线，通知码是石径九。', 'ye', 'cheng', local, CAST).accepted.length, 1)
  assert.equal(check(postTag, '明天改走东侧路线，通知码是石径九。', 'xu', 'ye', local, CAST).rejected[0].reason, 'speaker-conflict')
  const negPostTag = '许诚没接话。“明天改走东侧路线，通知码是石径九。”叶宁说。'
  assert.equal(check(negPostTag, '明天改走东侧路线，通知码是石径九。', 'ye', 'cheng', local, CAST).accepted.length, 1)
  assert.equal(check(negPostTag, '明天改走东侧路线，通知码是石径九。', 'xu', 'ye', local, CAST).rejected[0].inferredSpeakerId, 'ye')

  // 前置明确归属优先于引语后的他人反应；不能因“叶宁笑了/吸着气”把许诚误判为叶宁。
  assert.equal(check(a, '明天改走东侧路线，通知码是石径九。', 'ye', 'cheng', local, CAST).rejected[0].inferredSpeakerId, 'xu')
  const postReaction = `“${P}”叶宁却笑了。`
  assert.equal(check(postReaction, P, 'xu', 'cheng', local, CAST).accepted.length, 1)

  // 真实 P1 失败样本（2026-12-28）：引语后用“苗婆婆吸着气”补充状态，
  // 没有前置归属/直接后置谓词时，后置状态归属只作为最低优先级证据。
  const p1Cast = new Map([
    ['miao', { id: 'miao', name: '苗婆婆' }],
    ['xu', { id: 'xu', name: '许棠' }],
    ['yan', { id: 'yan', name: '程砚' }],
  ])
  const p1Present = ['苗婆婆', '许棠', '程砚']
  const p1Reply = '“别挣，慢慢直起来。哪边疼？”\n\n“右边，腰上这一溜。腿不麻。”苗婆婆吸着气。'
  const p1Correct = check(p1Reply, '右边，腰上这一溜。腿不麻。', 'miao', 'xu', p1Present, p1Cast)
  assert.equal(p1Correct.accepted.length, 1)
  const p1Wrong = check(p1Reply, '右边，腰上这一溜。腿不麻。', 'xu', 'yan', p1Present, p1Cast)
  assert.equal(p1Wrong.accepted.length, 0)
  assert.equal(p1Wrong.rejected[0].reason, 'speaker-conflict')
  assert.equal(p1Wrong.rejected[0].inferredSpeakerId, 'miao')
  assert.equal(p1Wrong.rejected[0].inferredRule, 'post-state')

  // 认知/感知动词、声音来源与“知道”等复合词不能被当成说话人归属。
  const voiceConflict = `许诚提高了声音：“${P}”叶宁明白他在说什么。`
  assert.equal(check(voiceConflict, P, 'xu', 'cheng', local, CAST).accepted.length, 1)
  assert.equal(check(voiceConflict, P, 'ye', 'cheng', local, CAST).rejected[0].inferredSpeakerId, 'xu')
  assert.equal(check(voiceConflict.replace('明白他在说什么', '听见有人喊'), P, 'xu', 'cheng', local, CAST).accepted.length, 1)
  const distinctVoice = `许诚的声音从门外传来：“${P}”叶宁明白他在说什么。`
  const voiceCorrect = check(distinctVoice, P, 'xu', 'cheng', local, CAST)
  assert.equal(voiceCorrect.accepted.length, 1)
  assert.equal(voiceCorrect.rejected.some(item => item.reason === 'speaker-conflict'), false)
  const mindQuote = `“${P}”叶宁知道这是在说自己。`
  for (const speakerId of ['xu', 'ye']) {
    const result = check(mindQuote, P, speakerId, 'cheng', local, CAST)
    assert.equal(result.accepted.length, 1, `感知句不能产生误归属: ${speakerId}`)
    assert.equal(result.rejected.some(item => item.reason === 'speaker-conflict'), false)
  }
  for (const body of [
    `周婶听到声音，回头看去：“${P}”`,
    `周婶停下脚步，声音从身后传来：“${P}”`,
    `周婶愣了一下，声音从门外响起：“${P}”`,
  ]) {
    const result = check(body, P, 'he', 'lin')
    assert.equal(result.accepted.length, 1, `声音来源不能误判为周婶说话: ${body}`)
    assert.equal(result.rejected.some(item => item.reason === 'speaker-conflict'), false)
  }

  // 介引结构（对着/看着/回答）不能把被注视、被回答的人误判成说话人。
  for (const body of [
    '许诚对着叶宁说：“明天改走东侧路线，通知码是石径九。”',
    '许诚看着叶宁说：“明天改走东侧路线，通知码是石径九。”',
    '许诚告诉叶宁说：“明天改走东侧路线，通知码是石径九。”',
    '许诚提醒叶宁说：“明天改走东侧路线，通知码是石径九。”',
    '许诚嘱咐叶宁说：“明天改走东侧路线，通知码是石径九。”',
    '许诚在叶宁面前说：“明天改走东侧路线，通知码是石径九。”',
    '许诚坐在叶宁对面说：“明天改走东侧路线，通知码是石径九。”',
    '许诚等叶宁说完才说：“明天改走东侧路线，通知码是石径九。”',
  ]) {
    const right = check(body, '明天改走东侧路线，通知码是石径九。', 'xu', 'ye', local, CAST)
    assert.equal(right.accepted.length, 1, `说话人不应被介引对象误判: ${body}`)
    assert.equal(right.rejected.some(item => item.reason === 'speaker-conflict'), false)
    const wrong = check(body, '明天改走东侧路线，通知码是石径九。', 'ye', 'xu', local, CAST)
    // 被介引者只是对象，不能被当成高置信说话人；主语应能唯一确定为许诚。
    const wrongConflict = wrong.rejected.find(item => item.reason === 'speaker-conflict')
    assert.equal(wrongConflict?.inferredSpeakerId, 'xu', body)
  }
  // 转述/猜测不是亲耳听到原话，不能归一成 full 进入“听闻原话”。
  for (const reception of ['reported', 'inferred']) {
    const fixture = baseTurn({ body: a })
    const resolved = resolveEventText(fixture.event, { nativeEvents: fixture.nativeEvents })
    const start = resolved.text.indexOf('明天改走东侧路线')
    const end = start + '明天改走东侧路线，通知码是石径九。'.length
    const result = gateCandidates({
      candidates: [{ cid: 'c1', type: 'H', eventId: fixture.event.id, hearerId: 'ye', speakerId: 'xu', start, end, quote: resolved.text.slice(start, end), reception, basis: 'explicit', proposition: resolved.text.slice(start, end) }],
      batch: new Map([[fixture.event.id, { event: fixture.event, resolved, present: ['许诚', '叶宁'], turnSeq: 3 }]]),
      cast: CAST, aliases: ALIASES, activeIds: new Set([fixture.event.id]),
    })
    assert.equal(result.accepted.length, 0, reception)
    assert.equal(result.rejected[0].reason, 'reception-not-direct', reception)
    assert.equal(result.rejected[0].reception, reception)
  }
  const answerWrong = check('许诚回答叶宁：“明天改走东侧路线，通知码是石径九。”', '明天改走东侧路线，通知码是石径九。', 'ye', 'xu', local, CAST)
  assert.equal(answerWrong.rejected[0].reason, 'speaker-conflict')
  assert.equal(answerWrong.rejected[0].inferredSpeakerId, 'xu')
  // 人名与直接归属谓词之间允许有限方式修饰（“皱眉说”），仍须由后置人名归属。
  const postManner = '许诚一拍桌子。“明天改走东侧路线，通知码是石径九。”叶宁皱眉说。'
  assert.equal(check(postManner, '明天改走东侧路线，通知码是石径九。', 'ye', 'cheng', local, CAST).accepted.length, 1)
  assert.equal(check(postManner, '明天改走东侧路线，通知码是石径九。', 'xu', 'ye', local, CAST).rejected[0].inferredSpeakerId, 'ye')
})

test('gate: 称呼开头的引语不把被称呼者当说话人，同句具名主体可纠正模型归属', () => {
  // P1 实测形状：“许棠。”程砚又叫了她一声……“你借我的钱，是什么钱凑的？”
  // 称呼本身不是归属；同句主动作“程砚又叫了她一声”才是。
  const body = '“许棠。”程砚又叫了她一声，这一回直直地看过去，“你借我的钱，是什么钱凑的？”'
  const quote = '你借我的钱，是什么钱凑的？'
  const fixture = baseTurn({ body, present: ['程砚', '许棠'] })
  const resolved = resolveEventText(fixture.event, { nativeEvents: fixture.nativeEvents })
  const start = resolved.text.lastIndexOf(quote)
  const end = start + quote.length
  const cast = new Map([
    ['chengyan', { id: 'chengyan', name: '程砚' }],
    ['xutang', { id: 'xutang', name: '许棠' }],
  ])
  const batch = new Map([[fixture.event.id, { event: fixture.event, resolved, present: ['程砚', '许棠'], turnSeq: 3 }]])
  const candidate = (speakerId, hearerId) => ({
    cid: 'c1', type: 'H', eventId: fixture.event.id, hearerId, speakerId,
    start, end, quote, reception: 'full', basis: 'action-attribution', proposition: quote, confidence: 0.85,
  })
  const context = { batch, cast, aliases: [], activeIds: new Set([fixture.event.id]) }
  const right = gateCandidates({ ...context, candidates: [candidate('chengyan', 'xutang')] })
  assert.equal(right.accepted.length, 1)
  const wrong = gateCandidates({ ...context, candidates: [candidate('xutang', 'chengyan')] })
  assert.equal(wrong.accepted.length, 0)
  assert.equal(wrong.rejected[0].reason, 'speaker-conflict')
  assert.equal(wrong.rejected[0].inferredSpeakerId, 'chengyan')
})

test('gate: 受族长句主语可确定说话人，但不把句中宾语误当主语', () => {
  const cast = new Map([
    ['qiu', { id: 'qiu', name: '何秋' }],
    ['shen', { id: 'shen', name: '沈知夏' }],
    ['xutang', { id: 'xutang', name: '许棠' }],
    ['cheng', { id: 'cheng', name: '程砚' }],
  ])
  const quote = '我这边接到检测那边一个口信，说这屋面的防水层疑似空鼓。正式报告明早才出。'
  const check = (body, speakerId, hearerId) => {
    const fixture = baseTurn({ body, present: ['沈知夏', '何秋', '许棠', '程砚'] })
    const resolved = resolveEventText(fixture.event, { nativeEvents: fixture.nativeEvents })
    const start = resolved.text.indexOf(quote)
    const end = start + quote.length
    return gateCandidates({
      candidates: [{ cid: 'c1', type: 'H', eventId: fixture.event.id, hearerId, speakerId, start, end, quote, reception: 'full', basis: 'explicit', proposition: quote }],
      batch: new Map([[fixture.event.id, { event: fixture.event, resolved, present: ['沈知夏', '何秋', '许棠', '程砚'], turnSeq: 3 }]]),
      cast, aliases: [], activeIds: new Set([fixture.event.id]),
    })
  }
  // F1 实测：沈知夏是“一直低头看手机的”名词短语中心语，且“开口”紧贴引语。
  const body = `一直低头看手机的沈知夏抬起头，先把屏幕按熄、揣回口袋，才不紧不慢地开口：“${quote}”何秋在旁边听着。`
  const right = check(body, 'shen', 'cheng')
  assert.equal(right.accepted.length, 1)
  const wrong = check(body, 'qiu', 'cheng')
  assert.equal(wrong.accepted.length, 0)
  assert.equal(wrong.rejected[0].reason, 'speaker-conflict')
  assert.equal(wrong.rejected[0].inferredSpeakerId, 'shen')
  assert.equal(wrong.rejected[0].inferredRule, 'pre-long-subject')

  // 反例：许棠只是“看”的宾语，不能因为同句出现名字就推断成说话人。
  const objectBody = `她看着许棠，把手机按熄，才不紧不慢地开口：“${quote}”何秋在旁边听着。`
  const objectResult = check(objectBody, 'qiu', 'cheng')
  assert.equal(objectResult.accepted.length, 1)
  assert.equal(objectResult.rejected.some(item => item.reason === 'speaker-conflict'), false)

  // 只有最后一个主语分句是另一具名角色时，才允许换人推断/排除旧主语。
  const namedShift = check(`程砚问沈知夏，沈知夏才慢慢说：“${quote}”何秋在旁边听着。`, 'cheng', 'qiu')
  assert.equal(namedShift.accepted.length, 0)
  assert.equal(namedShift.rejected[0].inferredSpeakerId, 'shen')
  const namedShiftRight = check(`程砚问沈知夏，沈知夏才慢慢说：“${quote}”何秋在旁边听着。`, 'shen', 'qiu')
  assert.equal(namedShiftRight.accepted.length, 1)

  // 末主语是代词时，旧主语不能再被 pre/preLong 推成高置信说话人；
  // 正确的新主语候选必须仍可进入门禁（不因无法消解而误拒）。
  for (const { body, inferred } of [
    { body: `程砚看了她一眼，她才慢慢开口：“${quote}”何秋在旁边听着。`, inferred: null },
    { body: `程砚问沈知夏，她才慢慢说：“${quote}”何秋在旁边听着。`, inferred: 'shen' },
    { body: `程砚说完，她才说：“${quote}”何秋在旁边听着。`, inferred: null },
  ]) {
    const oldSpeaker = check(body, 'cheng', 'qiu')
    assert.equal(oldSpeaker.accepted.length, 0, body)
    assert.equal(oldSpeaker.rejected[0].reason, 'speaker-conflict', body)
    assert.equal(oldSpeaker.rejected[0].inferredSpeakerId, inferred, body)
    assert.equal(oldSpeaker.rejected[0].excludingSpeaker, true, body)
    assert.equal(check(body, 'shen', 'qiu').accepted.length, 1, body)
  }
  // “有人开口”是未具名发言主语，不是“主语不确定”；按 final-review8 P1-C 整组拒绝。
  const unnamedSubjectBody = `程砚抬起头，有人开口：“${quote}”何秋在旁边听着。`
  for (const speakerId of ['cheng', 'shen', 'qiu', 'xutang']) {
    const result = check(unnamedSubjectBody, speakerId, 'qiu' === speakerId ? 'shen' : 'qiu')
    assert.equal(result.accepted.length, 0, speakerId)
    assert.equal(result.rejected[0].reason, 'speaker-conflict', speakerId)
    assert.equal(result.rejected[0].inferredRule, 'current-unnamed-speaker', speakerId)
  }

  // 延续同一主语的逗号分句不能误判成换人。
  for (const continued of [
    `程砚看着她，慢慢开口：“${quote}”何秋在旁边听着。`,
    `程砚看了她一眼，才慢慢开口：“${quote}”何秋在旁边听着。`,
    `程砚问沈知夏，才慢慢说：“${quote}”何秋在旁边听着。`,
  ]) {
    const result = check(continued, 'cheng', 'qiu')
    assert.equal(result.accepted.length, 1, continued)
    assert.equal(result.rejected.some(item => item.reason === 'speaker-conflict'), false, continued)
  }

  // 旧分句带具名对象、末分句为代词：单个末分句应推断该对象，不得旧/新双接受。
  for (const oldClause of ['看着沈知夏', '看了沈知夏一眼', '把信递给沈知夏', '握住沈知夏的手', '对沈知夏笑了笑', '和沈知夏对视一眼']) {
    const body = `程砚${oldClause}，她才慢慢说：“${quote}”何秋在旁边听着。`
    const wrongObject = check(body, 'cheng', 'qiu')
    assert.equal(wrongObject.accepted.length, 0, body)
    assert.equal(wrongObject.rejected[0].reason, 'speaker-conflict', body)
    assert.equal(wrongObject.rejected[0].inferredSpeakerId, 'shen', body)
    assert.equal(wrongObject.rejected[0].inferredRule, 'clause-subject-shift', body)
    assert.equal(check(body, 'shen', 'qiu').accepted.length, 1, body)
  }

  // 句首代词没有具名直接归属时不能靠“同段唯一名字”猜：合法代词回退已在上面
  // 的 e 用例中保护；真实 F1 的代词归属风险保留在报告里，不拿合法记忆误拒换通过率。
})

test('gate: 末主语分句只有具名换人才生效，代词复用/跨名后代词不误拒', () => {
  const cast = new Map([
    ['shen', { id: 'shen', name: '沈知夏' }],
    ['xu', { id: 'xu', name: '许诚' }],
    ['ye', { id: 'ye', name: '叶宁' }],
    ['he', { id: 'he', name: '何秋' }],
    ['cheng', { id: 'cheng', name: '程砚' }],
  ])
  const present = ['沈知夏', '许诚', '叶宁', '何秋', '程砚']
  const quote = '明天改走东侧路线，通知码是石径九。'
  const check = (body, speakerId, hearerId) => {
    const fixture = baseTurn({ body, present })
    const resolved = resolveEventText(fixture.event, { nativeEvents: fixture.nativeEvents })
    const start = resolved.text.indexOf(quote)
    const end = start + quote.length
    return gateCandidates({
      candidates: [{ cid: 'c1', type: 'H', eventId: fixture.event.id, hearerId, speakerId, start, end, quote, reception: 'full', basis: 'explicit', proposition: quote }],
      batch: new Map([[fixture.event.id, { event: fixture.event, resolved, present, turnSeq: 3 }]]),
      cast, aliases: [], activeIds: new Set([fixture.event.id]),
    })
  }

  // 旧主语说完后出现别的角色和一个代词女声：无性别信息时只能确定“不是旧主语”，
  // 不能把旧主语继续当成本条引语的说话人（真实误归属回归）。
  const pronounAfterOther = `程砚说完，沈知夏低下头，她才慢慢说：“${quote}”何秋在旁边听着。`
  const wrongAfterOther = check(pronounAfterOther, 'cheng', 'he')
  assert.equal(wrongAfterOther.accepted.length, 0)
  assert.equal(wrongAfterOther.rejected[0].reason, 'speaker-conflict')
  assert.equal(wrongAfterOther.rejected[0].inferredSpeakerId, null)
  assert.equal(wrongAfterOther.rejected[0].inferredRule, 'clause-subject-shift')
  assert.equal(wrongAfterOther.rejected[0].excludingSpeaker, true)
  assert.equal(check(pronounAfterOther, 'shen', 'he').accepted.length, 1)

  // 受事角色在中间时，后续代词说话人仍可被识别为受事角色；旧主语不得再入库。
  const pronounAfterAddressee = `程砚对沈知夏说，她才慢慢说：“${quote}”何秋在旁边听着。`
  assert.equal(check(pronounAfterAddressee, 'shen', 'he').accepted.length, 1)
  const wrongAddressee = check(pronounAfterAddressee, 'cheng', 'he')
  assert.equal(wrongAddressee.accepted.length, 0)
  assert.equal(wrongAddressee.rejected[0].inferredSpeakerId, 'shen')
  assert.equal(wrongAddressee.rejected[0].inferredRule, 'clause-subject-shift')

  // 多分句末主语为代词时，无性别消歧不把旧主语推成强归属；正确的新主语候选不得被误拒。
  for (const prefix of ['程砚问沈知夏，叶宁低下头', '程砚看了她一眼，叶宁低下头']) {
    const body = `${prefix}，她才慢慢说：“${quote}”何秋在旁边听着。`
    const oldSpeaker = check(body, 'cheng', 'he')
    assert.equal(oldSpeaker.accepted.length, 0, body)
    assert.equal(oldSpeaker.rejected[0].reason, 'speaker-conflict', body)
    assert.equal(check(body, 'shen', 'he').accepted.length, 1, body)
  }

  // 最后的主语分句是另一具名角色时，仍应换人并排除前一个具名主语。
  const namedShiftBody = `许诚说完，叶宁低下头，何秋走过去，慢慢说：“${quote}”沈知夏在旁边听着。`
  assert.equal(check(namedShiftBody, 'he', 'shen').accepted.length, 1)
  const wrongNamed = check(namedShiftBody, 'ye', 'shen')
  assert.equal(wrongNamed.accepted.length, 0)
  assert.equal(wrongNamed.rejected[0].inferredSpeakerId, 'he')
  assert.equal(wrongNamed.rejected[0].inferredRule, 'clause-subject-shift')

  // 同主语代词复现（她才/他才）不能被当成换人而误拒正确说话人。
  const sameSubjectShe = `沈知夏抬起头，她才不紧不慢地开口：“${quote}”何秋在旁边听着。`
  assert.equal(check(sameSubjectShe, 'shen', 'he').accepted.length, 1)
  const wrongSameShe = check(sameSubjectShe, 'xu', 'he')
  assert.equal(wrongSameShe.accepted.length, 0)
  assert.equal(wrongSameShe.rejected[0].inferredSpeakerId, 'shen')
  const sameSubjectHe = `许诚笑了笑，他才慢慢说：“${quote}”沈知夏在旁边听着。`
  assert.equal(check(sameSubjectHe, 'xu', 'shen').accepted.length, 1)
  const wrongSameHe = check(sameSubjectHe, 'ye', 'shen')
  assert.equal(wrongSameHe.accepted.length, 0)
  assert.equal(wrongSameHe.rejected[0].inferredSpeakerId, 'xu')

  // 最后的主语分句重复同一具名角色时不算换人。
  const repeatedNamed = `沈知夏说完，许诚低下头，许诚才慢慢说：“${quote}”何秋在旁边听着。`
  assert.equal(check(repeatedNamed, 'xu', 'he').accepted.length, 1)
  const wrongRepeated = check(repeatedNamed, 'shen', 'he')
  assert.equal(wrongRepeated.accepted.length, 0)
  assert.equal(wrongRepeated.rejected[0].inferredSpeakerId, 'xu')
})

test('gate: 段首唯一主体的动作冒号可作说话人证据，但不把感知/书写当归属', () => {
  const cast = new Map([
    ['xutang', { id: 'xutang', name: '许棠' }],
    ['cheng', { id: 'cheng', name: '程砚' }],
    ['miao', { id: 'miao', name: '苗婆婆' }],
  ])
  const present = ['许棠', '程砚', '苗婆婆']
  const quote = '吃完再说。'
  const check = (body, speakerId, hearerId = 'miao') => {
    const fixture = baseTurn({ body, present })
    const resolved = resolveEventText(fixture.event, { nativeEvents: fixture.nativeEvents })
    const start = resolved.text.indexOf(quote)
    const end = start + quote.length
    return gateCandidates({
      candidates: [{ cid: 'c1', type: 'H', eventId: fixture.event.id, hearerId, speakerId, start, end, quote, reception: 'full', basis: 'explicit', proposition: quote }],
      batch: new Map([[fixture.event.id, { event: fixture.event, resolved, present, turnSeq: 3 }]]),
      cast, aliases: [], activeIds: new Set([fixture.event.id]),
    })
  }

  // final6 P1 实测：模型把“吃完再说。”从许棠错归程砚，段首动作句没有“说/道”。
  const body = `许棠吃了几口，把筷子搁下：“${quote}”程砚停了一下。`
  const right = check(body, 'xutang')
  assert.equal(right.accepted.length, 1)
  const wrong = check(body, 'cheng')
  assert.equal(wrong.accepted.length, 0)
  assert.equal(wrong.rejected[0].reason, 'speaker-conflict')
  assert.equal(wrong.rejected[0].inferredSpeakerId, 'xutang')
  assert.equal(wrong.rejected[0].inferredRule, 'pre-action-tag')
  assert.equal(wrong.rejected[0].inferredEvidence, '许棠吃了几口，把筷子搁下：')

  // 感知/书写叙述虽只有一个具名角色，也不能把该角色推成说话人。
  // “听见有人喊”则是明确的未具名发言主体（final-review9 P1-2 口径）。
  const heard = check(`许棠听见有人喊：“${quote}”程砚停了一下。`, 'cheng')
  assert.equal(heard.accepted.length, 0)
  assert.equal(heard.rejected[0].reason, 'speaker-conflict')
  assert.equal(heard.rejected[0].inferredRule, 'current-unnamed-speaker')
  for (const other of [
    `许棠看着纸条，上面写着：“${quote}”程砚停了一下。`,
    `外面的雨还在下。许棠吃了几口，把筷子搁下：“${quote}”程砚停了一下。`,
  ]) {
    const result = check(other, 'cheng')
    assert.equal(result.accepted.length, 1, other)
    assert.equal(result.rejected.some(item => item.reason === 'speaker-conflict'), false, other)
  }
})

test('gate: 跨段引介与上一对话轮不能靠在场名单猜说话人', () => {
  const cast = new Map([
    ['zhou', { id: 'zhou', name: '周婶' }],
    ['qiu', { id: 'qiu', name: '何秋' }],
    ['shen', { id: 'shen', name: '沈知夏' }],
    ['xu', { id: 'xu', name: '许棠' }],
    ['cheng', { id: 'cheng', name: '程砚' }],
    ['luo', { id: 'luo', name: '罗大海' }],
    ['miao', { id: 'miao', name: '苗婆婆' }],
    ['ye', { id: 'ye', name: '叶宁' }],
  ])
  const present = ['周婶', '何秋', '沈知夏', '许棠', '程砚', '罗大海', '苗婆婆', '叶宁']
  const check = (body, quote, speakerId, hearerId) => {
    const fixture = baseTurn({ body, present })
    const resolved = resolveEventText(fixture.event, { nativeEvents: fixture.nativeEvents })
    const start = resolved.text.indexOf(quote)
    const end = start + quote.length
    return gateCandidates({
      candidates: [{ cid: 'c1', type: 'H', eventId: fixture.event.id, hearerId, speakerId, start, end, quote, reception: 'full', basis: 'explicit', proposition: quote }],
      batch: new Map([[fixture.event.id, { event: fixture.event, resolved, present, turnSeq: 3 }]]),
      cast, aliases: [], activeIds: new Set([fixture.event.id]),
    })
  }

  // final7b F1：上一段以“周婶…嗓门一亮：”收尾，下一段才是引语；模型不能猜成何秋。
  const zhouQuote = '理儿？去年你带人补的那一回，不就是看老郑头一个人扛着，才没让报告写“人为”吗？这会儿怎么又成天灾了？'
  const zhouBody = `周婶端着茶杯，嗓门一亮：\n\n“${zhouQuote}”`
  assert.equal(check(zhouBody, zhouQuote, 'zhou', 'qiu').accepted.length, 1)
  const zhouWrong = check(zhouBody, zhouQuote, 'qiu', 'zhou')
  assert.equal(zhouWrong.accepted.length, 0)
  assert.equal(zhouWrong.rejected[0].reason, 'speaker-conflict')
  assert.equal(zhouWrong.rejected[0].inferredSpeakerId, 'zhou')
  assert.equal(zhouWrong.rejected[0].inferredRule, 'pre-paragraph-attribution')

  const shenQuote = '何师傅，我先问几件事——这屋顶上一次修是什么时候？'
  const shenBody = `沈知夏一直没插话。这会儿她按灭手机，收进口袋，抬眼看了看顶棚的水痕，然后转向你，声音不高：\n\n“${shenQuote}”`
  assert.equal(check(shenBody, shenQuote, 'shen', 'qiu').accepted.length, 1)
  const shenWrong = check(shenBody, shenQuote, 'qiu', 'shen')
  assert.equal(shenWrong.accepted.length, 0)
  assert.equal(shenWrong.rejected[0].inferredSpeakerId, 'shen')
  assert.equal(shenWrong.rejected[0].inferredRule, 'pre-paragraph-attribution')

  // 无名居民在门外开口：不能把门内某个具名角色当成说话人。
  const unnamedQuote = '周婶，这话可不能乱讲啊——谁人为的？'
  const unnamedBody = `周婶在门口重重哼了一声，把木门拨开半扇。门外站着几个撑伞的人，为首的是个穿蓝布褂子的男人：\n\n“${unnamedQuote}”`
  for (const speakerId of ['zhou', 'qiu', 'luo']) {
    const result = check(unnamedBody, unnamedQuote, speakerId, 'cheng')
    assert.equal(result.accepted.length, 0, speakerId)
    assert.equal(result.rejected[0].reason, 'speaker-conflict', speakerId)
    assert.equal(result.rejected[0].inferredRule, 'pre-paragraph-unknown-speaker', speakerId)
  }

  // final7b P1：上一段已经是别人的直接引语，下一段孤立引语没有归属时，不能把
  // 上一段说话人当成后一段的 pre-attribution；新说话人或同人续说都应按无归属候选校验。
  const p1Body = '许棠把碗往苗婆婆手边挪了挪，头也没抬：“你先吃面。”\n\n“婆婆刚才说了。”'
  for (const speakerId of ['xu', 'cheng']) {
    const result = check(p1Body, '婆婆刚才说了。', speakerId, speakerId === 'xu' ? 'cheng' : 'xu')
    assert.equal(result.accepted.length, 1, speakerId)
    assert.equal(result.rejected.some(item => item.reason === 'speaker-conflict'), false, speakerId)
  }

  // 上一段虽是引语，本段有明确后置归属时仍由后置归属说话人，不受跨段未知规则影响。
  const postBody = '许棠把碗往苗婆婆手边挪了挪，头也没抬：“你先吃面。”\n\n“婆婆刚才说了。”程砚说。'
  assert.equal(check(postBody, '婆婆刚才说了。', 'cheng', 'xu').accepted.length, 1)
  assert.equal(check(postBody, '婆婆刚才说了。', 'xu', 'cheng').accepted.length, 0)

  // 上一段引語之后的独立段落，不能在下一段只有代词/无名主语时拒绝所有候选。
  const residentQuote = '周婶，这话可不能乱讲啊——谁人为的？'
  const residentBody = `周婶朝门外看了一眼，其中一个居民说：\n\n“${residentQuote}”`
  for (const speakerId of ['zhou', 'qiu']) {
    const result = check(residentBody, residentQuote, speakerId, 'cheng')
    assert.equal(result.accepted.length, 0, speakerId)
    assert.equal(result.rejected[0].reason, 'speaker-conflict', speakerId)
  }
  const manBody = `周婶看见一个穿雨衣的男人，男人说：\n\n“${residentQuote}”`
  assert.equal(check(manBody, residentQuote, 'zhou', 'qiu').accepted.length, 0)
  const heardUnknown = `许棠听见有人在门外说：\n\n“${residentQuote}”`
  assert.equal(check(heardUnknown, residentQuote, 'xu', 'qiu').accepted.length, 0)
  const heardCall = `许棠听到门外有人叫她：\n\n“${residentQuote}”`
  assert.equal(check(heardCall, residentQuote, 'xu', 'qiu').accepted.length, 0)
  // 双人受话/明确转向众人的引介不能被误判为无名或单人。
  const addressedAll = `周婶转头对大家说：\n\n“${residentQuote}”`
  assert.equal(check(addressedAll, residentQuote, 'qiu', 'xu').accepted.length, 0)
  const addressedOne = `周婶转头对许棠说：\n\n“${residentQuote}”`
  for (const speakerId of ['zhou', 'qiu']) {
    assert.equal(check(addressedOne, residentQuote, speakerId, 'xu').accepted.length, 1, speakerId)
  }
  // final-review7 P1-1：受话/观察对象是“站在门口的男人/两个孩子/大家/旁边的男人/那男人”
  // 等无名或多人时，不能因此把发言者周婶判成“未知说话人”而整组拒绝。
  for (const intro of [
    '周婶对站在门口的男人说',
    '周婶对两个孩子说',
    '周婶冲着大家喊',
    '周婶看着站在门口的男人说',
    '周婶朝门口的男人说',
    '周婶问旁边的男人',
    '周婶看见男人，说',
    '周婶听见有人笑，说',
    '周婶看那男人说',
    '周婶瞪着那男人说',
  ]) {
    const body = `${intro}：\n\n“${residentQuote}”`
    assert.equal(check(body, residentQuote, 'zhou', 'qiu').accepted.length, 1, intro)
    const wrong = check(body, residentQuote, 'qiu', 'xu')
    assert.equal(wrong.accepted.length, 0, intro)
    assert.notEqual(wrong.rejected[0]?.inferredRule, 'pre-paragraph-unknown-speaker', intro)
  }
  // final-review7 P1-3：受话例外遇到第三具名主语后，被指代的是该第三主语；
  // 代词本身无法消解时只拒绝旧主语，不误拒沈知夏/叶宁等实际候选。
  for (const pronoun of ['她', '他']) {
    const addressedThird = `程砚对沈知夏说，叶宁低下头，${pronoun}才慢慢说：“这话我只说一遍。”何秋在旁边听着。`
    const oldAddressed = check(addressedThird, '这话我只说一遍。', 'cheng', 'qiu')
    assert.equal(oldAddressed.accepted.length, 0, pronoun)
    assert.equal(oldAddressed.rejected[0].reason, 'speaker-conflict', pronoun)
    assert.equal(oldAddressed.rejected[0].inferredRule, 'clause-subject-shift', pronoun)
    // 代词不消解时只排除旧主语；沈知夏/叶宁都不能被误拒（同 P1-2 的取舍）。
    assert.equal(check(addressedThird, '这话我只说一遍。', 'shen', 'qiu').accepted.length, 1, pronoun)
    assert.equal(check(addressedThird, '这话我只说一遍。', 'ye', 'qiu').accepted.length, 1, pronoun)
  }
  const addressedThirdNamed = '程砚对沈知夏说，叶宁低下头，沈知夏才慢慢说：“这话我只说一遍。”何秋在旁边听着。'
  assert.equal(check(addressedThirdNamed, '这话我只说一遍。', 'shen', 'qiu').accepted.length, 1)
  for (const speakerId of ['cheng', 'ye']) {
    const result = check(addressedThirdNamed, '这话我只说一遍。', speakerId, 'qiu')
    assert.equal(result.accepted.length, 0, speakerId)
    assert.equal(result.rejected[0].inferredSpeakerId, 'shen', speakerId)
  }
  const heardNamed = `许棠听见周婶在门外说：\n\n“${residentQuote}”`
  for (const speakerId of ['zhou', 'xu']) {
    assert.equal(check(heardNamed, residentQuote, speakerId, 'qiu').accepted.length, 1, speakerId)
  }

  // 后引语只有代词或没有归属时，不会仅因前面有一个具名说话人就强行归属于他。
  const q1 = '今天先这样。'
  const q2 = '明天再说。'
  const onlyPronoun = `许棠说：“${q1}”她低声说：“${q2}”`
  assert.equal(check(onlyPronoun, q2, 'cheng', 'qiu').accepted.length, 1)
  const namedContinuation = `许棠说：“${q1}”沈知夏低头，慢慢说：“${q2}”`
  assert.equal(check(namedContinuation, q2, 'cheng', 'qiu').accepted.length, 0)
  assert.equal(check(namedContinuation, q2, 'shen', 'qiu').accepted.length, 1)
  const twoQuotes = `许棠说：“${q1}”叶宁说：“${q2}”`
  assert.equal(check(twoQuotes, q1, 'xu', 'qiu').accepted.length, 1)
  // 后引语仍只按自己的标签归属；Q1 的 pre 不被 Q2 的标签覆盖。
  const wrongFirst = check(twoQuotes, q1, 'ye', 'qiu')
  assert.equal(wrongFirst.accepted.length, 0)
  assert.equal(wrongFirst.rejected[0].inferredSpeakerId, 'xu')
  assert.equal(check(twoQuotes, q2, 'ye', 'qiu').accepted.length, 1)
  const wrongSecond = check(twoQuotes, q2, 'xu', 'qiu')
  assert.equal(wrongSecond.accepted.length, 0)
  assert.equal(wrongSecond.rejected[0].inferredSpeakerId, 'ye')
  const interposedPronoun = `许棠说：“${q1}”她笑了。“${q2}”`
  assert.equal(check(interposedPronoun, q2, 'cheng', 'qiu').accepted.length, 1)

  // final8 真实原文回归：跨段引介（语速）、上一段引语后的动作前置/后置、
  // 以及 A 说 B 答的独立段落，正确候选不得再被旧规则整组拒绝。
  const c1Quote = '我先说清楚，正式报告明早才出，我手里现在只有口信。'
  const c1Body = `沈知夏一直没插话。这会儿她按灭手机，收进口袋，抬眼看了看顶棚的水痕，然后转向你，语速不快：\n\n“${c1Quote}”`
  assert.equal(check(c1Body, c1Quote, 'shen', 'qiu').accepted.length, 1)
  const c1Wrong = check(c1Body, c1Quote, 'cheng', 'qiu')
  assert.equal(c1Wrong.accepted.length, 0)
  assert.equal(c1Wrong.rejected[0].inferredSpeakerId, 'shen')

  const c17Quote = '婶，您先别把话说满。'
  const c17Body = `“${c17Quote}”罗大海把湿卷材往墙角一搁，拍了两下，笑还挂在脸上，“我刚从楼上下来的，瓦松了一块，我压住了。漏是真漏了，可……”`
  assert.equal(check(c17Body, c17Quote, 'luo', 'zhou').accepted.length, 1)
  const c4Quote = '够了够了，本来也要摆齐了。'
  const c4Body = `两人一起把袋子挪到靠墙的货架上，落地时发出沉闷的一响。程砚直起腰，拍了拍手上的灰，才问：“婆婆，顶上的够了？还是得再搬几袋？”\n\n“${c4Quote}”苗婆婆坐在凳子上看她俩忙活，手揉着腰，嘴里又忍不住，“你们这些孩子，一个比一个倔……”`
  assert.equal(check(c4Body, c4Quote, 'miao', 'qiu').accepted.length, 1)
})

test('gate: 同一引语被不同人物同时归属时整组 fail-closed', () => {
  const fixture = baseTurn({ body: `“${P}”屋里没人接话。` })
  const resolved = resolveEventText(fixture.event, { nativeEvents: fixture.nativeEvents })
  const start = resolved.text.indexOf(P)
  const end = start + P.length
  const batch = new Map([[fixture.event.id, { event: fixture.event, resolved, present: ['许诚', '叶宁'], turnSeq: 3 }]])
  const candidate = (cid, speakerId, hearerId) => ({
    cid, type: 'H', eventId: fixture.event.id, hearerId, speakerId,
    start, end, quote: P, reception: 'full', basis: 'explicit', proposition: P,
  })
  const result = gateCandidates({
    candidates: [candidate('c1', 'xu', 'ye'), candidate('c2', 'ye', 'xu')],
    batch, cast: CAST, aliases: ALIASES, activeIds: new Set([fixture.event.id]),
  })
  assert.equal(result.accepted.length, 0)
  assert.equal(result.rejected.length, 2)
  for (const item of result.rejected) {
    assert.equal(item.reason, 'speaker-conflict')
    assert.deepEqual([...item.inferredSpeakerIds].sort(), ['xu', 'ye'])
  }
})

test('gate: 撤回的事件与摘录不足的来源都不能被采纳', () => {
  const fixture = baseTurn()
  const resolved = resolveEventText(fixture.event, { nativeEvents: fixture.nativeEvents })
  const start = resolved.text.indexOf('明天改走东侧路线')
  const end = start + 18
  const candidate = { cid: 'c1', type: 'H', eventId: fixture.event.id, hearerId: 'ye', speakerId: 'xu', start, end, quote: resolved.text.slice(start, end), reception: 'full', basis: 'explicit', proposition: resolved.text.slice(start, end) }
  const batch = new Map([[fixture.event.id, { event: fixture.event, resolved, present: ['许诚', '叶宁'], turnSeq: 3 }]])
  assert.equal(gateCandidates({ candidates: [candidate], batch, cast: CAST, aliases: ALIASES, activeIds: new Set() }).rejected[0].reason, 'event-retracted')

  const long = baseTurn({ body: longBody })
  const excerpt = resolveEventText(long.event, { nativeEvents: [] })
  const result = gateCandidates({
    candidates: [{ ...candidate, eventId: long.event.id, start: 0, end: 4, quote: excerpt.text.slice(0, 4) }],
    batch: new Map([[long.event.id, { event: long.event, resolved: excerpt, present: ['许诚', '叶宁'], turnSeq: 3 }]]),
    cast: CAST, aliases: ALIASES, activeIds: new Set([long.event.id]),
  })
  assert.equal(result.accepted.length, 0)
  assert.equal(result.rejected[0].reason, 'source-excerpt-only')
})

test('scheduler: 默认只按窗口到期，unknown-overlap 关闭，author-ask 保留', () => {
  const events = [authorFactEvent({ storyId: 's', proposition: P, secretFrom: ['ye'] })]
  for (let turn = 1; turn <= 4; turn += 1) {
    events.push(baseTurn({ seq: turn + 1, turn, body: `第${turn}轮的普通记录。` }).event)
  }
  const facts = [{ id: 'k-0001', proposition: P, secretFrom: ['ye'] }]
  const config = semanticConfig({ every: 5 })
  assert.equal(config.trigger.allowUnknownOverlap, false, '本轮默认关闭未验证的 unknown-overlap')
  assert.equal(planBatch({ events, passes: [], config, facts, cast: CARDS }).due, false)
  assert.equal(planBatch({ events, passes: [], config, facts, cast: CARDS }).reason, 'below-window-no-trigger-hit')
  const fifth = baseTurn({ seq: 6, turn: 5, body: '许诚把地图推过去：“明天改走东侧路线，通知码是石径九。”' })
  events.push(fifth.event)
  assert.equal(planBatch({ events, passes: [], config, facts, cast: CARDS }).kind, 'batch-window')

  // 未到窗口时，即使正文与旧 unknown 字面高度重叠，默认也不提前调用。
  const early = semanticConfig({ every: 8 })
  const overlapped = events.slice(0, 4)
  overlapped[3] = baseTurn({ seq: 4, turn: 3, body: '许诚把纸推给叶宁，低声说：“明天改走东侧路线，通知码是石径九。”' }).event
  const quiet = planBatch({ events: overlapped, passes: [], config: early, facts, cast: CARDS })
  assert.equal(quiet.due, false)
  assert.equal(quiet.reason, 'below-window-no-trigger-hit')
  // 该能力仍在代码里，只是默认不启用：显式打开后行为与上一轮一致。
  const enabled = planBatch({ events: overlapped, passes: [], config: semanticConfig({ every: 8, trigger: { allowUnknownOverlap: true } }), facts, cast: CARDS })
  assert.equal(enabled.kind, 'unknown-overlap')
  assert.ok(enabled.detail.hits >= 2)

  // 作者点名追问仍然保留，且只认作者自己的输入。
  const author = planBatch({ events: events.slice(0, 2), passes: [], config: semanticConfig({ every: 8 }), facts, cast: CARDS, query: '叶宁追问明天改走东侧路线的事' })
  assert.equal(author.kind, 'author-ask')
  assert.deepEqual(author.detail.characters, ['ye'])
  assert.equal(planBatch({ events: events.slice(0, 2), passes: [], config: semanticConfig({ every: 8 }), facts, cast: CARDS, query: '第二天照常出发。' }).due, false)
  assert.ok(overlapCount('明天改走东侧路线', '明天改走东侧路线，通知码是石径九。') >= 3)
})

test('scheduler: 失败批次不推进水位，待核验窗口按在场人物计算', () => {
  const events = [authorFactEvent({ storyId: 's', proposition: P, secretFrom: ['ye'] })]
  for (let turn = 1; turn <= 3; turn += 1) events.push(baseTurn({ seq: turn + 1, turn }).event)
  const failed = { status: 'failed', window: { toSeq: 4 }, batchId: 'x' }
  assert.equal(planBatch({ events, passes: [failed], config: semanticConfig({ every: 3 }), facts: [], cast: CARDS }).due, true)
  const window = pendingWindow(events, [])
  assert.equal(window.fromSeq, 2)
  assert.equal(window.toSeq, 4)
  assert.ok(window.presentNames.includes('叶宁'))
})

test('pass: 追加后可校验，篡改字段会被识破', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sekai-pass-'))
  const body = { storyId: 's', batchId: 'sp-1-5', status: 'ran', window: { fromSeq: 1, toSeq: 5 }, counts: { accepted: 0 } }
  const record = appendPass(dir, body)
  const [read] = readPasses(dir)
  assert.equal(read.seal.length, 64)
  assert.equal(verifyPass(read).ok, true)
  const tampered = { ...read, counts: { accepted: 9 } }
  assert.equal(verifyPass(tampered).reason, 'seal-mismatch')
  assert.equal(record.seal.length, 64)
})

test('deriveKnowledge: 采纳的 H 与确定性听闻合并去重，撤回来源后消失', () => {
  const fixture = baseTurn({ seq: 2, turn: 1 })
  const resolved = resolveEventText(fixture.event, { nativeEvents: fixture.nativeEvents })
  const text = resolved.text
  const start = text.indexOf('明天改走东侧路线')
  const end = start + '明天改走东侧路线，通知码是石径九。'.length
  const accepted = [{
    characterId: 'ye', speakerId: 'xu', speakerName: '许诚', proposition: text.slice(start, end),
    start, end, reception: 'full', recognizer: 'semantic-subagent/1', sourceTier: resolved.tier,
    textHash: resolved.textHash, eventId: fixture.event.id, eventSeq: 2, sceneVersion: 1, batchId: 'sp-1-2',
  }]
  const dir = mkdtempSync(join(tmpdir(), 'sekai-pass-'))
  const pass = appendPass(dir, {
    storyId: 's', batchId: 'sp-1-2', status: 'ran', window: { fromSeq: 2, toSeq: 2 },
    decisions: { accepted, beliefs: [], undecided: [], rejected: [] }, counts: { accepted: 1 },
  })
  const fact = { id: 'e-000001', seq: 1, status: 'committed', kind: 'author', authority: 'author', derivation: 'author-edit', facts: [{ proposition: text.slice(start, end) }], knowledgeEffects: [], secretFrom: ['ye'] }
  const events = [fact, fixture.event]
  const knowledge = deriveKnowledge(events, { cards: CARDS, semanticPasses: [pass] })
  const heard = knowledge.perceptions.filter(item => item.via === 'heard')
  assert.equal(heard.length, 1)
  assert.equal(knowledge.facts[0].secretFrom.includes('ye'), false, '可靠 H 覆盖作者旧 unknown')
  assert.equal(knowledge.facts.length, 1, 'H 不产生新世界事实')
  const view = buildCognitionView(knowledge, { cast: CARDS })
  assert.match(view.text, /听闻原话/)

  const retracted = [...events, { id: 'e-000003', seq: 3, kind: 'retract', status: 'committed', authority: 'author', supersedes: fixture.event.id }]
  const after = deriveKnowledge(retracted, { cards: CARDS, semanticPasses: [pass] })
  assert.equal(after.perceptions.filter(item => item.via === 'heard').length, 0)
  assert.ok(after.facts[0].secretFrom.includes('ye'), '撤回听闻来源后回到作者 unknown')

  const tamperedPass = { ...pass, counts: { accepted: 5 } }
  const broken = deriveKnowledge(events, { cards: CARDS, semanticPasses: [tamperedPass] })
  assert.equal(broken.perceptions.filter(item => item.via === 'heard').length, 0)
  assert.ok(broken.diagnostics.some(item => item.reason === 'semantic-pass-unverifiable'))
})

test('deriveKnowledge: 未整理窗口把 unknown 降级为待核验，而不是宣称已知', () => {
  const events = [authorFactEvent({ storyId: 's', proposition: P, secretFrom: ['ye'] })]
  for (let turn = 1; turn <= 2; turn += 1) events.push(baseTurn({ seq: turn + 1, turn }).event)
  const knowledge = deriveKnowledge(events, { cards: CARDS, semanticPasses: [] })
  assert.equal(knowledge.pendingSemantic.count, 2)
  const view = buildCognitionView(knowledge, { cast: CARDS })
  assert.match(view.text, /待核验/)
  assert.doesNotMatch(view.text, /作者声明其不知道/)
})

test('runner: 门禁修正后的引文与区间写回落盘记录，模型原始区间保留在 modelSpan', async () => {
  const fixture = baseTurn({ seq: 2, turn: 3 })
  const resolved = resolveEventText(fixture.event, { nativeEvents: fixture.nativeEvents })
  const start = resolved.text.indexOf('明天改走东侧路线')
  const end = start + '明天改走东侧路线，通知码是石径九。'.length
  const quote = resolved.text.slice(start, end)
  const storyDir = mkdtempSync(join(tmpdir(), 'sekai-gate-persist-'))
  const result = await runSemanticPass({
    storyDir, storyId: 's', events: [fixture.event], passes: [], cast: CARDS,
    windowEvents: [fixture.event], nativeEvents: fixture.nativeEvents, triggerKind: 'manual',
    call: async () => ({
      ok: true, status: 'host-model',
      finish: { kind: 'stop' }, usage: { inputTokens: 100, outputTokens: 100 },
      text: JSON.stringify({ candidates: [{
        type: 'H', eventId: fixture.event.id, hearerId: 'ye', speakerId: 'xu',
        start: start - 1, end: end + 1, quote: `“${quote}”`, reception: 'full', basis: 'explicit',
      }] }),
    }),
  })
  assert.equal(result.status, 'ran')
  const [stored] = readPasses(storyDir)
  assert.equal(stored.decisions.accepted.length, 1)
  const accepted = stored.decisions.accepted[0]
  assert.equal(accepted.quote, quote)
  assert.equal(accepted.start, start)
  assert.equal(accepted.end, end)
  assert.equal(accepted.spanRepaired, false)
  assert.equal(accepted.quoteTrimmed, true)
  assert.deepEqual(accepted.modelSpan, { start: start - 1, end: end + 1 })
})

test('protocol: 只接受 JSON 对象，围栏与多余解释都不影响解析', () => {
  const ok = extractJson('说明文字\n```json\n{"candidates":[]}\n```\n结束')
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.value, { candidates: [] })
  assert.equal(extractJson('没有 JSON').ok, false)
  const normalized = normalizeResponse({ candidates: [{ type: 'h', eventId: 'e-000002', hearerId: 'ye', speakerId: 'xu', start: 0, end: 2, quote: '你好', reception: 'full' }] })
  assert.equal(normalized.candidates[0].type, 'H')
  assert.equal(normalized.candidates[0].proposition, '你好')
  assert.equal(normalizeResponse({}).ok, false)
  assert.ok(MAX_QUOTE_CHARS >= 200)
})

test('protocol: 批次提示包含人物、来源等级与逐字下标要求', () => {
  const fixture = baseTurn()
  const resolved = resolveEventText(fixture.event, { nativeEvents: fixture.nativeEvents })
  const request = buildBatchRequest({
    storyId: 's', batchId: 'sp-1-1', trigger: { kind: 'batch-window' }, window: { fromSeq: 2, toSeq: 2 },
    cast: CARDS.map(card => ({ id: card.id, name: card.name })), aliases: ALIASES,
    knownLines: ['明天改走东侧路线（叶宁不知道）'],
    nowSeq: 2,
    events: [{ eventId: fixture.event.id, seq: 2, turnSeq: 1, present: ['许诚', '叶宁'], location: '测绘站', time: '傍晚', tier: resolved.tier, text: resolved.text }],
  })
  assert.match(request.user, /xu=许诚；ye=叶宁；cheng=程安/)
  assert.match(request.user, /来源：ledger-full/)
  assert.match(request.system, /text\.slice\(start,end\) === quote/)
  assert.equal(request.meta.eventIds.length, 1)
})

test('P2-7 manual pass can revisit covered turns but sends only active committed turns', async () => {
  const covered = baseTurn({ seq: 1, turn: 1 }).event
  const retracted = baseTurn({ seq: 2, turn: 2, body: '撤回正文专用标记' }).event
  const inactive = { ...baseTurn({ seq: 3, turn: 3, body: '未提交正文专用标记' }).event, status: 'pending' }
  const retract = { seq: 4, id: 'retraction', kind: 'retract', supersedes: retracted.id }
  const requests = []
  const inputs = {
    storyDir: mkdtempSync(join(tmpdir(), 'sekai-manual-pass-')),
    storyId: 's',
    passes: [{ status: 'ran', window: { fromSeq: 1, toSeq: 1 } }],
    cast: CARDS,
    triggerKind: 'manual',
    config: semanticConfig({ every: 3 }),
    call: async request => {
      requests.push(request)
      return { ok: true, text: '{"candidates":[]}' }
    },
  }
  const pass = await runSemanticPass({ ...inputs, events: [covered, retracted, inactive, retract] })
  assert.equal(pass.status, 'ran')
  assert.deepEqual(pass.pass.window.eventIds, [covered.id])
  assert.doesNotMatch(requests[0].user, /(?:撤回|未提交)正文专用标记/)
  const empty = await runSemanticPass({ ...inputs, events: [retracted, inactive, retract] })
  assert.equal(empty.status, 'skipped')
  assert.equal(requests.length, 1)
})

test('P3-9 malformed native text cannot supply authority or abort other turns in a batch', async () => {
  const long = baseTurn({ seq: 1, turn: 1, body: longBody })
  const good = baseTurn({ seq: 2, turn: 2 }).event
  for (const content of [{}, [null, { type: 'text', text: longBody }]]) {
    const malformed = [{
      type: 'assistant/message', seq: long.event.evidence.messageSeq, data: { content },
    }]
    const source = resolveEventText(long.event, { nativeEvents: malformed })
    assert.equal(source.tier, 'excerpt-only')
    assert.equal(source.verified, false)
    assert.equal(source.text, long.event.evidence.quote)

    const result = await runSemanticPass({
      storyDir: mkdtempSync(join(tmpdir(), 'sekai-malformed-pass-')),
      storyId: 's', events: [long.event, good], passes: [], cast: CARDS,
      windowEvents: [long.event, good], nativeEvents: malformed,
      call: async () => ({ ok: true, text: '{"candidates":[]}' }),
    })
    assert.equal(result.status, 'ran')
    assert.deepEqual(result.pass.window.eventIds, [good.id])
    assert.deepEqual(result.excluded.map(row => row.eventId), [long.event.id])
  }
})

test('R2: semantic runner fails closed on a semantically parseable max-tokens fragment', async () => {
  const fixture = baseTurn({ seq: 1, turn: 1 })
  const storyDir = mkdtempSync(join(tmpdir(), 'sekai-truncated-pass-'))
  const result = await runSemanticPass({
    storyDir, storyId: 's', events: [fixture.event], passes: [], cast: CARDS,
    windowEvents: [fixture.event], nativeEvents: fixture.nativeEvents, triggerKind: 'idle-settle',
    call: async () => ({
      ok: true, status: 'host-model', text: '{"candidates":[]}',
      finish: { kind: 'max-tokens' }, usage: { inputTokens: 10, outputTokens: 6144 },
    }),
  })
  assert.equal(result.status, 'failed')
  assert.equal(result.reason, 'incomplete-output:max-tokens')
  assert.equal(result.pass.status, 'failed')
  assert.equal(result.pass.counts.accepted, 0)
  assert.deepEqual(result.pass.finish, { kind: 'max-tokens' })
  assert.equal(readPasses(storyDir)[0].status, 'failed')
  assert.equal(readPasses(storyDir)[0].error, 'incomplete-output:max-tokens')

  // 即使调用方同时给了另一个错误文本，截断仍必须保留可识别的缩窗原因。
  const rawError = await runSemanticPass({
    storyDir, storyId: 's', events: [fixture.event], passes: [], cast: CARDS,
    windowEvents: [fixture.event], nativeEvents: fixture.nativeEvents, triggerKind: 'idle-settle',
    call: async () => ({
      ok: false, status: 'error', error: 'transport-reset',
      finish: { kind: 'max-tokens' }, usage: { inputTokens: 10, outputTokens: 6144 },
    }),
  })
  assert.equal(rawError.status, 'failed')
  assert.equal(rawError.reason, 'incomplete-output:max-tokens:transport-reset')
  assert.equal(rawError.pass.error, 'incomplete-output:max-tokens:transport-reset')
})

test('gate: 逗号后置归属不串到下一引语，代词无法消解时不误拒（final-review7 P1-2）', () => {
  const cast = new Map([
    ['xu', { id: 'xu', name: '许诚' }],
    ['ye', { id: 'ye', name: '叶宁' }],
    ['shen', { id: 'shen', name: '沈知夏' }],
    ['he', { id: 'he', name: '何秋' }],
    ['zhou', { id: 'zhou', name: '周婶' }],
    ['cheng', { id: 'cheng', name: '程砚' }],
  ])
  const present = ['许诚', '叶宁', '沈知夏', '何秋', '周婶', '程砚']
  const check = (body, quote, speakerId, hearerId) => {
    const fixture = baseTurn({ body, present })
    const resolved = resolveEventText(fixture.event, { nativeEvents: fixture.nativeEvents })
    const start = resolved.text.indexOf(quote)
    const end = start + quote.length
    return gateCandidates({
      candidates: [{ cid: 'c1', type: 'H', eventId: fixture.event.id, hearerId, speakerId, start, end, quote, reception: 'full', basis: 'explicit', proposition: quote }],
      batch: new Map([[fixture.event.id, { event: fixture.event, resolved, present, turnSeq: 3 }]]),
      cast, aliases: [], activeIds: new Set([fixture.event.id]),
    })
  }
  const q1 = '今天先这样。'
  const q2 = '明天再说。'

  // “上一引语 + 逗号 post-tag + 新引语”：Q2 只由叶宁的 post-tag 归属。
  const twoNamed = `“${q1}”许诚说，“${q2}”叶宁说。`
  assert.equal(check(twoNamed, q1, 'xu', 'he').accepted.length, 1)
  const q1Wrong = check(twoNamed, q1, 'ye', 'he')
  assert.equal(q1Wrong.accepted.length, 0)
  assert.equal(q1Wrong.rejected[0].inferredSpeakerId, 'xu')
  assert.equal(check(twoNamed, q2, 'ye', 'he').accepted.length, 1)
  for (const speakerId of ['xu', 'shen']) {
    const result = check(twoNamed, q2, speakerId, 'he')
    assert.equal(result.accepted.length, 0, speakerId)
    assert.equal(result.rejected[0].inferredSpeakerId, 'ye', speakerId)
  }

  // 同一个人的续说：Q1 的 post-tag 属于 Q2。
  const continuation = `“${q1}”许诚说，“${q2}”`
  assert.equal(check(continuation, q2, 'xu', 'he').accepted.length, 1)
  const continuationWrong = check(continuation, q2, 'ye', 'he')
  assert.equal(continuationWrong.accepted.length, 0)
  assert.equal(continuationWrong.rejected[0].inferredSpeakerId, 'xu')
  assert.equal(continuationWrong.rejected[0].inferredRule, 'previous-post-tag')

  // 标签后还有另一段发言时，不能把它当成上一引语的 post-tag；Q2 归最近前置叶宁。
  const anotherPre = `“${q1}”许诚说，叶宁说：“${q2}”`
  assert.equal(check(anotherPre, q2, 'ye', 'he').accepted.length, 1)
  const anotherWrong = check(anotherPre, q2, 'xu', 'he')
  assert.equal(anotherWrong.accepted.length, 0)
  assert.equal(anotherWrong.rejected[0].inferredSpeakerId, 'ye')

  // 后置/前置归属不向前回灌到 Q1。
  const twoColon = `许诚说：“${q1}”叶宁低声说：“${q2}”`
  assert.equal(check(twoColon, q1, 'xu', 'he').accepted.length, 1)
  assert.equal(check(twoColon, q2, 'ye', 'he').accepted.length, 1)
  assert.equal(check(twoColon, q2, 'xu', 'he').accepted.length, 0)

  // 无性别信息时“她低声说”无法在许诚/叶宁/沈知夏之间消解；至少不得误拒沈知夏。
  // 这是与 P1-3 一致的“不确定只排除旧主语、不猜测新主体”的残余边界。
  const pronounPost = `“${q1}”许诚说，“${q2}”她低声说。`
  const shenPronoun = check(pronounPost, q2, 'shen', 'he')
  assert.equal(shenPronoun.accepted.length, 1)
  assert.equal(shenPronoun.rejected.length, 0)
})

test('gate: 连接词、上一引语标签与当前段未具名主语（final-review8 P1-A/B/C）', () => {
  const cast = new Map([
    ['xu', { id: 'xu', name: '许诚' }],
    ['ye', { id: 'ye', name: '叶宁' }],
    ['shen', { id: 'shen', name: '沈知夏' }],
    ['he', { id: 'he', name: '何秋' }],
    ['zhou', { id: 'zhou', name: '周婶' }],
    ['cheng', { id: 'cheng', name: '程砚' }],
    ['luo', { id: 'luo', name: '罗大海' }],
  ])
  const present = ['许诚', '叶宁', '沈知夏', '何秋', '周婶', '程砚', '罗大海']
  const check = (body, quote, speakerId, hearerId) => {
    const fixture = baseTurn({ body, present })
    const resolved = resolveEventText(fixture.event, { nativeEvents: fixture.nativeEvents })
    const start = resolved.text.indexOf(quote)
    const end = start + quote.length
    return gateCandidates({
      candidates: [{ cid: 'c1', type: 'H', eventId: fixture.event.id, hearerId, speakerId, start, end, quote, reception: 'full', basis: 'explicit', proposition: quote }],
      batch: new Map([[fixture.event.id, { event: fixture.event, resolved, present, turnSeq: 3 }]]),
      cast, aliases: [], activeIds: new Set([fixture.event.id]),
    })
  }

  // P1-A：连接词后的第三具名主语是当前分句主语；代词未消解时只排除旧主语程砚，
  // 不能误推断沈知夏为唯一说话人而拒绝叶宁。
  const p1aQuote = '你先别走。'
  for (const connector of ['然后', '随后', '接着', '于是', '过了一会儿', '片刻之后', '半晌', '沉默片刻后']) {
    const body = `程砚对沈知夏说，${connector}叶宁低下头，她才慢慢说：“${p1aQuote}”何秋在旁边听着。`
    assert.equal(check(body, p1aQuote, 'ye', 'he').accepted.length, 1, connector)
    const old = check(body, p1aQuote, 'cheng', 'he')
    assert.equal(old.accepted.length, 0, connector)
    assert.equal(old.rejected[0].reason, 'speaker-conflict', connector)
    const shen = check(body, p1aQuote, 'shen', 'he')
    assert.equal(shen.accepted.length, 1, connector)
    assert.equal(shen.rejected.some(item => item.reason === 'speaker-conflict' && item.inferredSpeakerId === 'shen'), false, connector)
  }

  // P1-B：Q1 的 post-tag 不能回灌为 Q2 的 pre；Q2 由自己的 post-tag 归属。
  const p1bQuote = '你先别走。'
  const p1b = `“吃完再说。”许诚说，叶宁低头，“${p1bQuote}”叶宁说。`
  assert.equal(check(p1b, p1bQuote, 'ye', 'he').accepted.length, 1)
  for (const speakerId of ['xu', 'cheng', 'shen', 'zhou', 'luo']) {
    const wrong = check(p1b, p1bQuote, speakerId, 'he')
    assert.equal(wrong.accepted.length, 0, speakerId)
    assert.equal(wrong.rejected[0].reason, 'speaker-conflict', speakerId)
    assert.equal(wrong.rejected[0].inferredSpeakerId, 'ye', speakerId)
    assert.equal(wrong.rejected[0].inferredRule, 'post-attribution', speakerId)
  }

  // P4D：没有叶宁自己的标签时，叶宁低头不是说话动词；不能把 Q1 的 xu 标签
  // 回灌为 Q2 的推断。全放行是已记录的已知边界（不因 inf=xu 被拒）。
  const p4d = `“吃完再说。”许诚说，叶宁低头，“${p1bQuote}”`
  assert.equal(check(p4d, p1bQuote, 'ye', 'he').accepted.length, 1)
  const p4dXu = check(p4d, p1bQuote, 'xu', 'he')
  assert.equal(p4dXu.rejected.some(item => item.inferredSpeakerId === 'xu'), false)

  // P1-C：当前段未具名发言主语（含“笑了一声，说”跨逗号结构）必须整组拒绝。
  const p1cQuote = '这雨怕是要下到后半夜了。'
  for (const body of [
    `周婶问沈知夏。\n\n有人笑了一声，说：“${p1cQuote}”何秋在旁边听着。`,
    `有人笑了一声，说：“${p1cQuote}”何秋在旁边听着。`,
    `程砚问沈知夏，有人笑了一声，说：“${p1cQuote}”何秋在旁边听着。`,
  ]) {
    for (const speakerId of present.map(name => [...cast.values()].find(card => card.name === name).id)) {
      // 避免因“说话人=听者”的 self-address 先触发，掩盖我们正在验证的未具名主语拒绝。
      const result = check(body, p1cQuote, speakerId, speakerId === 'he' ? 'xu' : 'he')
      assert.equal(result.accepted.length, 0, `${body} / ${speakerId}`)
      assert.equal(result.rejected[0].reason, 'speaker-conflict', `${body} / ${speakerId}`)
      assert.equal(result.rejected[0].inferredRule, 'current-unnamed-speaker', `${body} / ${speakerId}`)
    }
  }
  // final-review9 P1-1：修饰语/动作 + 逗号后再“说”，未具名主语不能因分句
  // 起始不是已知主语词而整组放行。
  for (const intro of [
    '其中一个居民笑了一声，说',
    '其中一个居民笑了笑，说',
    '其中一个居民点了点头，说',
    '一名居民笑了一声，说',
    '其中一人笑了一声，说',
    '旁边的男人笑了一声，说',
    '门外的男人笑了一声，说',
    '人群里有人笑了一声，说',
  ]) {
    const body = `${intro}：“${p1cQuote}”何秋在旁边听着。`
    for (const speakerId of ['zhou', 'cheng', 'luo', 'shen', 'ye', 'xu']) {
      const result = check(body, p1cQuote, speakerId, 'he')
      assert.equal(result.accepted.length, 0, `${body} / ${speakerId}`)
      assert.equal(result.rejected[0].reason, 'speaker-conflict', `${body} / ${speakerId}`)
      assert.equal(result.rejected[0].inferredRule, 'current-unnamed-speaker', `${body} / ${speakerId}`)
    }
  }
  // final-review9 P1-2：前文具名观察者/感知者不得让未具名发言主体被放过。
  for (const body of [
    `许诚听见有人在门外说：“${p1cQuote}”何秋在旁边听着。`,
    `周婶听见有人在门外说：“${p1cQuote}”何秋在旁边听着。`,
    `许诚看见旁边的男人说：“${p1cQuote}”何秋在旁边听着。`,
    `许诚看见门外的男人低声说：“${p1cQuote}”何秋在旁边听着。`,
    `许诚听见门外的男人笑了一声，说：“${p1cQuote}”何秋在旁边听着。`,
  ]) {
    for (const speakerId of ['zhou', 'cheng', 'luo', 'shen', 'ye', 'xu']) {
      const result = check(body, p1cQuote, speakerId, 'he')
      assert.equal(result.accepted.length, 0, `${body} / ${speakerId}`)
      assert.equal(result.rejected[0].reason, 'speaker-conflict', `${body} / ${speakerId}`)
      assert.equal(result.rejected[0].inferredRule, 'current-unnamed-speaker', `${body} / ${speakerId}`)
    }
  }

  // 保留：受话是无名者、但发言主语明确为周婶时，仍只接受周婶。
  const longAddressee = `周婶对站在门口等了好一会儿的那个穿蓝布褂子的男人说：“${p1cQuote}”何秋在旁边听着。`
  assert.equal(check(longAddressee, p1cQuote, 'zhou', 'he').accepted.length, 1)
  for (const speakerId of ['xu', 'cheng', 'shen', 'ye', 'luo']) {
    assert.equal(check(longAddressee, p1cQuote, speakerId, 'he').accepted.length, 0, speakerId)
  }
})

test('gate: 感知者发言、时间状语后第三具名与动作旧主语（final-review10 P1-A/B/C/D）', () => {
  const cast = new Map([
    ['xu', { id: 'xu', name: '许诚' }],
    ['ye', { id: 'ye', name: '叶宁' }],
    ['shen', { id: 'shen', name: '沈知夏' }],
    ['he', { id: 'he', name: '何秋' }],
    ['zhou', { id: 'zhou', name: '周婶' }],
    ['cheng', { id: 'cheng', name: '程砚' }],
    ['luo', { id: 'luo', name: '罗大海' }],
  ])
  const present = ['许诚', '叶宁', '沈知夏', '何秋', '周婶', '程砚', '罗大海']
  const q = '你先别走。'
  const check = (body, speakerId, hearerId = 'he') => {
    const fixture = baseTurn({ body, present })
    const resolved = resolveEventText(fixture.event, { nativeEvents: fixture.nativeEvents })
    const start = resolved.text.indexOf(q)
    const end = start + q.length
    return gateCandidates({
      candidates: [{ cid: 'c1', type: 'H', eventId: fixture.event.id, hearerId, speakerId, start, end, quote: q, reception: 'full', basis: 'explicit', proposition: q }],
      batch: new Map([[fixture.event.id, { event: fixture.event, resolved, present, turnSeq: 3 }]]),
      cast, aliases: [], activeIds: new Set([fixture.event.id]),
    })
  }

  // P1-A：连接词/副词插在未具名动作与“说”之间，仍须整组拒绝，且不得把
  // 前面的具名受话对象当成说话人。
  for (const intro of [
    '其中一个居民笑了一声，随后说', '一名居民笑了一声，随后说', '旁边的男人笑了一声，然后说',
    '人群里有人笑了一声，然后说', '其中一个穿蓝布褂子的男人笑了一声，随后说', '一个居民笑了一声，随后说',
    '一位居民笑了一声，然后说', '其中一个居民笑了一声，接着说', '其中一个居民笑了一声，才说',
    '其中一个居民笑了一声，随即说', '其中一个居民笑了一声，又低声说', '其中一个居民笑了一声，慢慢说',
    '一名居民笑了一声，随后低声说', '旁边的男人笑了一声，才慢慢说', '人群里有人笑了一声，又低声说',
  ]) {
    const body = `${intro}：“${q}”何秋在旁边听着。`
    for (const speakerId of ['zhou', 'cheng', 'luo', 'shen', 'ye', 'xu']) {
      const result = check(body, speakerId)
      assert.equal(result.accepted.length, 0, `${intro} / ${speakerId}`)
      assert.equal(result.rejected[0].reason, 'speaker-conflict', `${intro} / ${speakerId}`)
      assert.equal(result.rejected[0].inferredRule, 'current-unnamed-speaker', `${intro} / ${speakerId}`)
    }
  }

  // P1-B：具名感知者是发言者；未具名/多人只是被感知的小句宾语。
  for (const [intro, expected] of [
    ['许诚听见有人叫他，回头说', 'xu'], ['许诚听见有人在身后喊他，回头说', 'xu'],
    ['许诚听见有人喊了他一声，回头说', 'xu'], ['周婶看见大家笑了，说', 'zhou'],
    ['周婶看见大家笑了，低声说', 'zhou'], ['周婶看见孩子们笑了，说', 'zhou'],
    ['许诚看到大家点头，说', 'xu'], ['周婶看见大家沉默了一会儿，说', 'zhou'],
  ]) {
    const body = `${intro}：“${q}”何秋在旁边听着。`
    assert.equal(check(body, expected).accepted.length, 1, intro)
    for (const speakerId of ['zhou', 'cheng', 'luo', 'shen', 'ye', 'xu'].filter(id => id !== expected)) {
      const wrong = check(body, speakerId)
      assert.equal(wrong.accepted.length, 0, `${intro} / ${speakerId}`)
      assert.equal(wrong.rejected[0].reason, 'speaker-conflict', `${intro} / ${speakerId}`)
      assert.notEqual(wrong.rejected[0].inferredRule, 'current-unnamed-speaker', `${intro} / ${speakerId}`)
    }
  }

  // P1-C：时间状语位于第三具名主语之后时，末句“她”不可消解；不得把
  // 前一分句的叶宁当唯一新说话人。
  for (const intro of [
    '程砚对沈知夏说，叶宁低下头，过了一会儿她才慢慢说',
    '程砚对沈知夏说，叶宁低下头，片刻之后她才慢慢说',
    '程砚对沈知夏说，叶宁低下头，半晌她才慢慢说',
    '程砚对沈知夏说，叶宁低下头，沉默片刻后她才慢慢说',
    '程砚对沈知夏说，然后叶宁低下头，过了一会儿她才慢慢说',
  ]) {
    const body = `${intro}：“${q}”何秋在旁边听着。`
    const old = check(body, 'cheng')
    assert.equal(old.accepted.length, 0, intro)
    assert.notEqual(old.rejected[0].inferredSpeakerId, 'shen', intro)
    assert.notEqual(old.rejected[0].inferredSpeakerId, 'ye', intro)
    for (const speakerId of ['ye', 'shen', 'zhou', 'xu', 'luo']) {
      assert.equal(check(body, speakerId).accepted.length, 1, `${intro} / ${speakerId}`)
    }
  }

  // P1-D：动作旧分句 + 第三具名 + “他才说”，无性别信息时不猜测“他”的
  // 指代；旧动作主语与中间动作主语均保留。
  for (const [intro, oldSpeaker] of [
    ['程砚站起身，叶宁跟在后面，他才说', 'cheng'],
    ['程砚把帽子摘下来，叶宁站在旁边，他才慢慢说', 'cheng'],
    ['程砚笑了笑，叶宁点了点头，他才说', 'cheng'],
    ['许诚转过身，叶宁站在旁边，他才说', 'xu'],
  ]) {
    const body = `${intro}：“${q}”何秋在旁边听着。`
    assert.equal(check(body, oldSpeaker).accepted.length, 1, intro)
  }
  const t4 = `沈知夏叹了口气，叶宁看了他一眼，他才说：“${q}”何秋在旁边听着。`
  // 无性别/角色元数据时，无法判断“他”是否回指旧动作主语；旧主语沈知夏与
  // 中间动作主语叶宁都不能据此排除。
  assert.equal(check(t4, 'shen').accepted.length, 1)
  assert.equal(check(t4, 'ye').accepted.length, 1)
})

test('gate: 未具名跨动作、叫喊名字、时间状语、动作旧主语与受话对象（final-review11 A-E）', () => {
  const cast = new Map([
    ['xu', { id: 'xu', name: '许诚' }],
    ['ye', { id: 'ye', name: '叶宁' }],
    ['shen', { id: 'shen', name: '沈知夏' }],
    ['he', { id: 'he', name: '何秋' }],
    ['zhou', { id: 'zhou', name: '周婶' }],
    ['cheng', { id: 'cheng', name: '程砚' }],
    ['luo', { id: 'luo', name: '罗大海' }],
  ])
  const present = [...cast.values()].map(card => card.name)
  const q = '你先别走。'
  const check = (body, speakerId, hearerId = 'he') => {
    const fixture = baseTurn({ body, present })
    const resolved = resolveEventText(fixture.event, { nativeEvents: fixture.nativeEvents })
    const start = resolved.text.indexOf(q)
    const end = start + q.length
    return gateCandidates({
      candidates: [{ cid: 'c1', type: 'H', eventId: fixture.event.id, hearerId, speakerId, start, end, quote: q, reception: 'full', basis: 'explicit', proposition: q }],
      batch: new Map([[fixture.event.id, { event: fixture.event, resolved, present, turnSeq: 3 }]]),
      cast, aliases: [], activeIds: new Set([fixture.event.id]),
    })
  }
  const candidates = ['zhou', 'cheng', 'luo', 'shen', 'ye', 'xu']

  // P1-1：未具名主语与“说”之间隔着动作分句，仍须整组拒绝。
  for (const intro of [
    '其中一个居民笑了一声，往门口看了一眼，说',
    '其中一个居民笑了一声，然后伸手把门带上，说',
    '其中一个居民笑了一声，随后往门口看了一眼，说',
    '一名居民笑了一声，然后伸手把门带上，说',
    '其中一人笑了一声，便往门口看了一眼，说',
    '旁边的男人笑了一声，然后伸手把门带上，说',
    '人群里有人笑了一声，然后伸手把门带上，说',
    '其中一个居民笑了一声，又往门口看了一眼，就说',
  ]) {
    const body = `${intro}：“${q}”何秋在旁边听着。`
    for (const speakerId of candidates) {
      const result = check(body, speakerId)
      assert.equal(result.accepted.length, 0, `${intro} / ${speakerId}`)
      assert.equal(result.rejected[0].reason, 'speaker-conflict', `${intro} / ${speakerId}`)
      assert.equal(result.rejected[0].inferredRule, 'current-unnamed-speaker', `${intro} / ${speakerId}`)
    }
  }

  // P1-2：叫/喊 + 了/着 + 一声/名字 是动作或受事，不是直接引语；正确旧主语仍须接受。
  for (const [intro, expected] of [
    ['许诚听见有人喊了一声他的名字，回头说', 'xu'],
    ['许诚听见有人叫了一声他的名字，回头说', 'xu'],
    ['许诚听见有人喊着他的名字，回头说', 'xu'],
    ['许诚听见有人叫着他的名字，回头说', 'xu'],
    ['许诚听见有人在身后喊了一声他的名字，回头说', 'xu'],
    ['许诚听见有人喊了他一声，回头说', 'xu'],
  ]) {
    const body = `${intro}：“${q}”何秋在旁边听着。`
    assert.equal(check(body, expected).accepted.length, 1, intro)
    for (const speakerId of candidates.filter(id => id !== expected)) {
      const wrong = check(body, speakerId)
      assert.equal(wrong.accepted.length, 0, `${intro} / ${speakerId}`)
      assert.equal(wrong.rejected[0].reason, 'speaker-conflict', `${intro} / ${speakerId}`)
    }
  }

  // P1-3：自然时间状语变体（有无逗号、问/对结构）不得把“叶宁”当唯一新说话人。
  for (const intro of [
    '程砚对沈知夏说，叶宁低下头，过了好一会儿她才慢慢说',
    '程砚对沈知夏说，叶宁低下头，好一会儿她才慢慢说',
    '程砚对沈知夏说，叶宁低下头，过了很久她才慢慢说',
    '程砚对沈知夏说，叶宁低下头，沉默了好一会儿她才慢慢说',
    '程砚对沈知夏说，叶宁低下头，一会儿她才慢慢说',
    '程砚对沈知夏说，叶宁低下头，过了半晌她才慢慢说',
    '程砚问沈知夏，叶宁低下头，过了好一会儿她才慢慢说',
    '程砚问沈知夏，叶宁低下头，好一会儿她才慢慢说',
    '程砚问沈知夏，叶宁低下头，过了很久她才慢慢说',
    '程砚问沈知夏，叶宁低下头，一会儿她才慢慢说',
  ]) {
    const body = `${intro}：“${q}”何秋在旁边听着。`
    assert.equal(check(body, 'cheng').accepted.length, 0, intro)
    for (const speakerId of ['ye', 'shen', 'zhou', 'xu', 'luo']) {
      assert.equal(check(body, speakerId).accepted.length, 1, `${intro} / ${speakerId}`)
    }
  }

  // final-review12/13 P1-B：时间状语不是固定短语枚举；分钟/秒/小时等常见变体
  // 后接“她才慢慢说”仍不能把叶宁当成唯一新说话人。
  for (const lead of [
    '程砚对沈知夏说，叶宁低下头，',
    '程砚问沈知夏，叶宁低下头，',

  ]) {
    for (const time of [
      '过了好一阵子', '过了好半天', '过了这么半天', '好半天', '大半天',
      '老半天', '没多久', '不一会儿', '过了一小会儿', '顿了一下',
      '过了一阵子', '隔了一阵子', '很久之后', '许久之后', '沉默了一阵子',
      '过了几分钟', '几分钟后', '过了三五分钟', '过了几秒钟', '几秒后',
      '没多会儿', '过了好一会儿工夫', '顿了一会儿',
    ]) {
      const body = `${lead}${time}她才慢慢说：“${q}”何秋在旁边听着。`
      assert.equal(check(body, 'cheng').accepted.length, 0, `${time} / cheng`)
      for (const speakerId of ['ye', 'shen', 'zhou', 'xu', 'luo']) {
        assert.equal(check(body, speakerId).accepted.length, 1, `${time} / ${speakerId}`)
      }
    }
  }

  // P1-4：动作旧主语 + 中间代词不能排除旧主语（无性别/角色元数据时保留歧义）。
  for (const [intro, oldSpeaker] of [
    ['程砚笑了笑，叶宁看了他一眼，他才说', 'cheng'],
    ['许诚叹了口气，叶宁看了他一眼，他才说', 'xu'],
    ['程砚笑了笑，叶宁走到他身边，他才说', 'cheng'],
    ['程砚笑了笑，叶宁看着他，他才说', 'cheng'],
    ['程砚把帽子摘下来，叶宁看了他一眼，他才说', 'cheng'],
    ['程砚笑了笑，叶宁把杯子递给他，他才说', 'cheng'],
    ['程砚笑了笑，叶宁看了他一眼，她才说', 'cheng'],
  ]) {
    const body = `${intro}：“${q}”何秋在旁边听着。`
    assert.equal(check(body, oldSpeaker).accepted.length, 1, intro)
  }
  // final-review12 P1-A：中间动作句主语叶宁本身不能被旧分句的代词宾语排除；
  // “看了他一眼，她才说”中的“她”可以回指叶宁。
  for (const tail of [
    '她才说', '她才慢慢说', '她低声说', '她轻声说', '她开口道',
    '她又说', '她接着说', '她笑着说', '她说', '她转过头，说',
  ]) {
    const body = `程砚笑了笑，叶宁看了他一眼，${tail}：“${q}”何秋在旁边听着。`
    assert.equal(check(body, 'ye').accepted.length, 1, tail)
  }

  // P1-5：观察者发言时，“对/向/朝/跟/给 + 受话人”不是新的发言主语。
  for (const intro of [
    '周婶看见大家笑了，对许诚说',
    '周婶看见大家笑了，对叶宁说',
    '周婶听见有人笑了一声，回头对许诚说',
    '周婶看见叶宁低下头，对许诚说',
    '周婶听见许诚叹了口气，对叶宁说',
    '周婶听见许诚叹了口气，跟许诚说',
    '周婶听见许诚叹了口气，朝许诚说',
    '周婶看见大家笑了，回头对许诚说',
    '周婶看见大家笑了，转头对许诚说',
  ]) {
    const body = `${intro}：“${q}”何秋在旁边听着。`
    assert.equal(check(body, 'zhou').accepted.length, 1, intro)
    for (const speakerId of candidates.filter(id => id !== 'zhou')) {
      const wrong = check(body, speakerId)
      assert.equal(wrong.accepted.length, 0, `${intro} / ${speakerId}`)
      assert.equal(wrong.rejected[0].reason, 'speaker-conflict', `${intro} / ${speakerId}`)
    }
  }

  // final-review13 P1-C：观察者发言时，冲着/对着/朝着/向着/看着/望着 + 受话人
  // 也不是新的发言主语；仅观察者说话，其他候选必须被冲突拒绝。
  for (const intro of [
    '周婶看见大家笑了，冲着许诚说',
    '周婶看见大家笑了，冲许诚说',
    '周婶看见大家笑了，对着许诚说',
    '周婶看见大家笑了，朝着许诚说',
    '周婶看见大家笑了，向着许诚说',
    '周婶看见大家笑了，看着许诚说',
    '周婶看见大家笑了，望着许诚说',
    '周婶看见大家笑了，冲着叶宁说',
    '周婶看见大家笑了，对着叶宁说',
    '周婶看见大家笑了，朝着叶宁说',
    '周婶听见有人笑了一声，回头冲着许诚说',
    '周婶看见叶宁低下头，冲着许诚说',
    '周婶看见叶宁低下头，对着叶宁说',
    '周婶看见大家笑了，回头冲着叶宁说',
  ]) {
    const body = `${intro}：“${q}”何秋在旁边听着。`
    assert.equal(check(body, 'zhou').accepted.length, 1, intro)
    for (const speakerId of candidates.filter(id => id !== 'zhou')) {
      const wrong = check(body, speakerId)
      assert.equal(wrong.accepted.length, 0, `${intro} / ${speakerId}`)
      assert.equal(wrong.rejected[0].reason, 'speaker-conflict', `${intro} / ${speakerId}`)
    }
  }
  for (const intro of [
    '许诚看见叶宁低头，冲叶宁说',
    '许诚看见叶宁低头，冲着叶宁说',
    '许诚看见叶宁低头，对着叶宁说',
    '许诚看见叶宁低头，看着叶宁说',
  ]) {
    const body = `${intro}：“${q}”何秋在旁边听着。`
    assert.equal(check(body, 'xu').accepted.length, 1, intro)
    for (const speakerId of candidates.filter(id => id !== 'xu')) {
      const wrong = check(body, speakerId)
      assert.equal(wrong.accepted.length, 0, `${intro} / ${speakerId}`)
      assert.equal(wrong.rejected[0].reason, 'speaker-conflict', `${intro} / ${speakerId}`)
    }
  }
})
