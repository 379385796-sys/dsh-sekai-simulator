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
