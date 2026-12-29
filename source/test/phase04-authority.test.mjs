import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { makeBoundEvent, authorFactEvent, CARDS, ALIASES } from '../../probes/lib/bound.mjs'
import { resolveEventText, sha256 } from '../semantic/resolve.js'
import { gateCandidates } from '../semantic/gate.js'
import { appendPass, verifyPass } from '../semantic/pass.js'
import {
  AUTHORITY_CONTRACT_VERSION, PERMISSION_AUTHORITY_VALUES, RELEASING_AUTHORITIES, AUTHORITY_EVIDENCE,
  DIALOGUE_AUTHORITY_BASES, assessDialogueAuthority, assessSemanticAuthority, assessHeardAuthority,
} from '../semantic/authority.js'
import { deriveKnowledge } from '../store.js'
import { buildMemoryIndex, MemoryIndex, selectMemory } from '../memory.js'
import { buildCognitionView } from '../cognition.js'

const P = '明天改走东侧路线，通知码是石径九。'
// 语义 only 正例：受话证据来自引语开头的点名（named-vocative）+ 引语前动作句的强说话人归属。
// 确定性 dialogue 没有言语动词，不会自己产出听闻，因此解除与否只取决于语义授权契约。
const Q = `叶宁，${P}`
const NAMED_BODY = `许诚把地图摊开：“${Q}”叶宁点头。`
const PRESENT = ['许诚', '叶宁']
const CAST_MAP = new Map(CARDS.map(card => [card.id, card]))
const AUDIENCE = {
  determinate: true, reason: 'character', viewpointCardId: 'ye',
  presentCardIds: [...CARDS.map(card => card.id)], unresolvedNames: [],
}

function authorEvent(seq = 1, proposition = Q) {
  return authorFactEvent({ storyId: 's', proposition, secretFrom: ['ye'], seq })
}

function gateFixture({ body = NAMED_BODY, quote = Q } = {}) {
  const fixture = makeBoundEvent({
    storyId: 's', sessionId: 'session', seq: 2, turn: 3, body, present: PRESENT,
    scene: { time: '傍晚', location: '测绘站', sound: '安静' }, state: '',
  })
  const resolved = resolveEventText(fixture.event, { nativeEvents: fixture.nativeEvents })
  const start = resolved.text.indexOf(quote)
  assert.ok(start >= 0, 'quote must be present in the resolved body')
  const candidate = {
    cid: 'c1', type: 'H', eventId: fixture.event.id, hearerId: 'ye', speakerId: 'xu',
    start, end: start + quote.length, quote, reception: 'full', basis: 'action-attribution',
    proposition: quote, confidence: 0.9,
  }
  const gate = gateCandidates({
    batch: new Map([[fixture.event.id, { event: fixture.event, resolved, present: PRESENT, turnSeq: 3 }]]),
    cast: CAST_MAP, aliases: ALIASES, activeIds: new Set([fixture.event.id]), candidates: [candidate],
  })
  return { fixture, gate }
}

function passWith(items, toSeq = 2, batchId = 'batch-a') {
  const dir = mkdtempSync(join(tmpdir(), 'sekai-p04-authority-'))
  return appendPass(dir, {
    storyId: 's', batchId, status: 'ran', window: { fromSeq: 1, toSeq },
    decisions: { accepted: items, beliefs: [], undecided: [], rejected: [] },
    counts: { accepted: items.length },
  })
}

function chain(items, { events = null, channels = null, toSeq = 2 } = {}) {
  const pass = passWith(items, toSeq)
  const all = events ?? [authorEvent(), gateFixture().fixture.event]
  const knowledge = deriveKnowledge(all, {
    cards: CARDS,
    nativeEvents: gateFixture().fixture.nativeEvents,
    semanticPasses: [pass],
    channels,
  })
  return { pass, knowledge, events: all }
}

function yeHits(knowledge, events) {
  const built = buildMemoryIndex({ events, knowledge, cast: CARDS })
  const result = selectMemory(new MemoryIndex(built.docs), P, {
    budgetChars: 4000, limit: 20, visibility: { audience: AUDIENCE, cast: CARDS },
  })
  return { built, result }
}

function yeCognition(knowledge) {
  return buildCognitionView(knowledge, { cast: CARDS }).text
}

// ───────────────────────── 纯契约：值域与证据映射 ─────────────────────────

test('A01 授权值域有限且与证据一一对应，不存在开放集合', () => {
  assert.deepEqual([...PERMISSION_AUTHORITY_VALUES], ['direct-address', 'told', 'named-reception', 'named-vocative', 'channel-receipt', 'none'])
  assert.deepEqual([...RELEASING_AUTHORITIES], ['direct-address', 'told', 'named-reception', 'named-vocative', 'channel-receipt'])
  assert.deepEqual([...DIALOGUE_AUTHORITY_BASES], ['direct-address', 'named-reception', 'explicit-question-answer', 'named-vocative'])
  for (const authority of RELEASING_AUTHORITIES) {
    const expected = AUTHORITY_EVIDENCE[authority]
    assert.ok(expected, `missing evidence mapping for ${authority}`)
    assert.equal(expected.attributionBasis, authority)
    if (authority === 'channel-receipt') {
      assert.equal(expected.evidenceClass, 'channel-receipt')
      assert.equal(expected.proofBasis, 'channel-receipt')
    } else {
      assert.equal(expected.evidenceClass, 'explicit')
      assert.equal(expected.proofBasis, 'physical-presence')
    }
  }
  assert.equal(Object.keys(AUTHORITY_EVIDENCE).includes('none'), false)
})

// ───────────────────────── 确定性 dialogue 兼容路径 ─────────────────────────

test('A01 旧 v1.1.2 dialogue 记录：显式 basis + 缺省 full + 合法说话人仍可解除', () => {
  for (const basis of DIALOGUE_AUTHORITY_BASES) {
    const legacy = { characterId: 'ye', speakerId: 'xu', speakerName: '许诚', attributionBasis: basis }
    const verdict = assessDialogueAuthority(legacy)
    assert.equal(verdict.release, true, `${basis} should keep releasing`)
    assert.equal(verdict.reason, 'ok')
    assert.equal(verdict.authority, basis)
    // 显式 full 同样通过；缺省 reception 由 v1.1.2 记录形状决定（没有该字段）。
    assert.equal(assessDialogueAuthority({ ...legacy, reception: 'full' }).release, true)
  }
})

test('A01 dialogue 弱/未知 basis、partial、说话人不合法、冲突权限字段均 fail-closed', () => {
  const base = { characterId: 'ye', speakerId: 'xu', speakerName: '许诚', attributionBasis: 'direct-address' }
  for (const basis of ['told', 'channel-receipt', 'physical-presence', 'weak-heuristic', 'model-only', '', undefined, 'DIRECT-ADDRESS']) {
    const verdict = assessDialogueAuthority({ ...base, attributionBasis: basis })
    assert.equal(verdict.release, false, `basis ${String(basis)} must not release`)
    assert.equal(verdict.reason, 'authority-basis-not-explicit')
  }
  for (const reception of ['partial', 'reported', 'unknown', '']) {
    const verdict = assessDialogueAuthority({ ...base, reception })
    assert.equal(verdict.release, false)
    assert.equal(verdict.reason, 'authority-reception-not-full')
  }
  assert.equal(assessDialogueAuthority({ ...base, speakerId: 'ye' }).reason, 'authority-hearer-mismatch')
  assert.equal(assessDialogueAuthority({ ...base, speakerId: '' }).reason, 'authority-hearer-mismatch')
  assert.equal(assessDialogueAuthority({ ...base, characterId: '' }).reason, 'authority-hearer-mismatch')
  // 只有显式 permissionAuthority 与 basis 完全一致才不产生冲突；none/其他值/伪造值均拒绝。
  assert.equal(assessDialogueAuthority({ ...base, permissionAuthority: 'direct-address' }).release, true)
  assert.equal(assessDialogueAuthority({ ...base, permissionAuthority: '' }).release, true)
  for (const injected of ['told', 'none', 'weak-heuristic', 'admin']) {
    const verdict = assessDialogueAuthority({ ...base, permissionAuthority: injected })
    assert.equal(verdict.release, false, `injected permissionAuthority ${injected} must not release`)
    assert.equal(verdict.reason, 'authority-basis-mismatch')
  }
  assert.equal(assessDialogueAuthority(base, { origin: 'semantic' }).reason, 'authority-origin-mismatch')
  assert.equal(assessHeardAuthority({ ...base, origin: 'ledger' }).reason, 'authority-origin-unknown')
  assert.equal(assessHeardAuthority({ ...base }).reason, 'authority-origin-unknown')
})

// ───────────────────────── 语义契约：消费端裁决 ─────────────────────────

test('A01 语义 accepted 行：只有当前契约 + 白名单权限 + 匹配来源证据才释放', () => {
  const { fixture, gate } = gateFixture()
  const row = gate.accepted[0]
  const context = { event: fixture.event, nativeEvents: fixture.nativeEvents, channels: null }
  const ok = assessSemanticAuthority(row, context)
  assert.equal(ok.release, true)
  assert.equal(ok.reason, 'ok')
  assert.equal(ok.authority, 'named-vocative')
  assert.equal(assessHeardAuthority({ ...row, origin: 'semantic' }, context).release, true)

  // 旧批次：缺契约或版本不符，即便权限值非空且所有字段自洽也绝不释放。
  for (const strip of [{ authorityContract: undefined }, { authorityContract: 'sekai-authority/0' }, { authorityContract: '' }]) {
    const { authorityContract: _ignored, ...withoutContract } = { ...row, ...strip }
    const legacy = strip.authorityContract === undefined ? withoutContract : { ...row, ...strip }
    const verdict = assessSemanticAuthority(legacy, context)
    assert.equal(verdict.release, false)
    assert.equal(verdict.reason, strip.authorityContract === 'sekai-authority/0' ? 'authority-contract-unsupported' : 'authority-legacy-unverified')
  }
  // 旧基线非空放行集合里的其他值现在全部非法（含大小写变体/旧别名/任意字符串）。
  for (const value of ['author-confirmed', 'explicit', 'author', 'physical-presence', 'TOLD', 'Direct-Address', ' admin ', 'root']) {
    const verdict = assessSemanticAuthority({ ...row, permissionAuthority: value }, context)
    assert.equal(verdict.release, false, `permissionAuthority ${value} must not release`)
    assert.equal(verdict.reason, 'authority-unknown')
  }
  assert.equal(assessSemanticAuthority({ ...row, permissionAuthority: '' }, context).reason, 'authority-missing')
  assert.equal(assessSemanticAuthority({ ...row, permissionAuthority: undefined }, context).reason, 'authority-missing')
  assert.equal(assessSemanticAuthority({ ...row, permissionAuthority: 'none' }, context).reason, 'authority-none')

  const rejected = [
    [{ permissionAuthority: 'told' }, 'authority-basis-mismatch'],
    [{ attributionBasis: 'told' }, 'authority-basis-mismatch'],
    [{ attributionStrength: 'weak' }, 'authority-weak-attribution'],
    [{ attributionStrength: undefined }, 'authority-weak-attribution'],
    [{ evidenceClass: 'weak-heuristic' }, 'authority-evidence-class-mismatch'],
    [{ proofBasis: 'channel-receipt' }, 'authority-proof-basis-mismatch'],
    [{ reception: 'partial' }, 'authority-reception-partial'],
    [{ reception: 'reported' }, 'authority-reception-not-full'],
    [{ reception: undefined }, 'authority-reception-not-full'],
    [{ addressedTo: [] }, 'authority-addressee-mismatch'],
    [{ addressedTo: ['xu'] }, 'authority-addressee-mismatch'],
    [{ characterId: 'xu' }, 'authority-hearer-mismatch'],
    [{ speakerId: 'ye' }, 'authority-hearer-mismatch'],
    [{ speakerName: '' }, 'authority-hearer-mismatch'],
    [{ quote: P, proposition: P }, 'authority-quote-mismatch'],
    [{ proposition: '叶宁明天改走东侧路线。' }, 'authority-proposition-mismatch'],
    [{ start: -1 }, 'authority-span-invalid'],
    [{ end: 9999 }, 'authority-span-invalid'],
    [{ textHash: 'f'.repeat(64) }, 'authority-source-hash-mismatch'],
    [{ eventId: 'other-event' }, 'authority-source-mismatch'],
    [{ eventSeq: 99 }, 'authority-source-mismatch'],
  ]
  for (const [override, reason] of rejected) {
    const verdict = assessSemanticAuthority({ ...row, ...override }, context)
    assert.equal(verdict.release, false, `override ${JSON.stringify(override)} must not release`)
    assert.equal(verdict.reason, reason, `override ${JSON.stringify(override)}`)
  }
  assert.equal(assessSemanticAuthority(row, { ...context, event: null }).reason, 'authority-source-missing')
  assert.equal(assessSemanticAuthority(row, { ...context, event: { ...fixture.event, kind: 'author' } }).reason, 'authority-source-not-turn')
  // 渠道回执缺 channels 状态（无法复验）时同样 fail-closed。
  const channelRow = {
    ...row, permissionAuthority: 'channel-receipt', attributionBasis: 'channel-receipt',
    evidenceClass: 'channel-receipt', proofBasis: 'channel-receipt', addressedTo: ['ye'],
    channelId: 'ch1', messageId: 'm1', channelKind: 'message', channelDelivery: 'read',
  }
  const noChannel = assessSemanticAuthority(channelRow, context)
  assert.equal(noChannel.release, false)
  assert.match(noChannel.reason, /^authority-channel-/)
})

// ───────────────────────── 真实链路：gate → pass → store → memory/prompt ─────────────────────────

test('A01 正向控制：真实 gate accepted → 封签 pass → deriveKnowledge 解除作者限制 → 记忆/认知可见', () => {
  const { fixture, gate } = gateFixture()
  assert.equal(gate.rejected.length, 0)
  assert.equal(gate.accepted.length, 1)
  const row = gate.accepted[0]
  assert.equal(row.permissionAuthority, 'named-vocative')
  assert.equal(row.attributionBasis, 'named-vocative')
  assert.equal(row.attributionStrength, 'strong')
  assert.equal(row.evidenceClass, 'explicit')
  assert.equal(row.reception, 'full')
  assert.equal(row.proofBasis, 'physical-presence')
  assert.equal(row.authorityContract, AUTHORITY_CONTRACT_VERSION)
  assert.deepEqual(row.addressedTo, ['ye'])
  assert.equal(row.proposition, Q)
  assert.equal(row.quote, Q)

  const events = [authorEvent(), fixture.event]
  const { pass, knowledge } = chain([row], { events })
  assert.equal(verifyPass(pass).ok, true)
  assert.equal(knowledge.facts[0].secretFrom.includes('ye'), false)
  const heard = knowledge.perceptions.find(item => item.via === 'heard' && item.characterId === 'ye')
  assert.ok(heard, 'heard perception must exist')
  assert.equal(heard.currentAccess, true)
  assert.equal(heard.origin, 'semantic')
  assert.equal(heard.permissionAuthority, 'named-vocative')
  assert.equal(knowledge.facts[0].heardBy?.[0]?.characterId, 'ye')
  assert.equal(knowledge.diagnostics.some(item => item.reason === 'hearing-authority-rejected'), false)

  const { built, result } = yeHits(knowledge, events)
  assert.ok(built.docs.some(doc => doc.kind === 'heard' && doc.id.startsWith('heard:ye|') && doc.text.includes(P)))
  assert.ok(result.hits.some(hit => hit.id.startsWith('heard:ye|') && hit.text.includes(P)), 'memory prompt for 叶宁 must include the heard quote')
  const cognition = yeCognition(knowledge)
  assert.match(cognition, /听闻原话/)
  assert.ok(cognition.includes(P))
})

test('A01 负向：旧批次缺 authorityContract（同 source/hash/seq/seal、字段自洽）不得解除', () => {
  const { fixture, gate } = gateFixture()
  const legacyRow = { ...gate.accepted[0] }
  delete legacyRow.authorityContract
  const events = [authorEvent(), fixture.event]
  const { pass, knowledge } = chain([legacyRow], { events })
  // 账本封签与来源都仍然有效：拒绝的唯一原因是授权契约。
  assert.equal(verifyPass(pass).ok, true)
  assert.equal(pass.decisions.accepted[0].eventId, fixture.event.id)
  assert.equal(pass.decisions.accepted[0].eventSeq, fixture.event.seq)
  assert.equal(pass.decisions.accepted[0].textHash, fixture.event.evidence.textHash)
  assert.equal(pass.decisions.accepted[0].permissionAuthority, 'named-vocative')

  assert.ok(knowledge.facts[0].secretFrom.includes('ye'))
  const heard = knowledge.perceptions.find(item => item.via === 'heard' && item.characterId === 'ye')
  assert.ok(heard, 'legacy record remains a non-releasing perception')
  assert.equal(heard.currentAccess, false)
  assert.equal(knowledge.facts[0].heardBy, undefined)
  const rejection = knowledge.diagnostics.find(item => item.reason === 'hearing-authority-rejected')
  assert.ok(rejection)
  assert.equal(rejection.authorityReason, 'authority-legacy-unverified')
  assert.equal(rejection.authority, 'named-vocative')

  const { built, result } = yeHits(knowledge, events)
  assert.equal(built.docs.some(doc => doc.kind === 'heard' && doc.id.startsWith('heard:ye|')), false)
  assert.equal(result.hits.some(hit => hit.text.includes(P)), false, 'legacy semantic hearing must not enter 叶宁 memory prompt')
  const cognition = yeCognition(knowledge)
  assert.equal(/听闻原话/.test(cognition), false)
  assert.equal(cognition.includes(P), false)
})

test('A01 负向：封签 pass 中伪造/弱化/不匹配字段逐项 fail-closed，不得仅凭非空权限值解除', () => {
  const { fixture, gate } = gateFixture()
  const row = gate.accepted[0]
  const events = [authorEvent(), fixture.event]
  const cases = [
    ['old alias permissionAuthority', { permissionAuthority: 'author-confirmed' }, 'authority-unknown'],
    ['unknown permissionAuthority', { permissionAuthority: 'admin' }, 'authority-unknown'],
    // 显式 none / 缺失权限值不产生“被拒绝的声明”诊断（store 不把 none 当作声明），但同样不得解除。
    ['none permissionAuthority', { permissionAuthority: 'none' }, null],
    ['missing permissionAuthority', { permissionAuthority: undefined }, null],
    ['authority/basis mismatch', { permissionAuthority: 'told' }, 'authority-basis-mismatch'],
    ['weak attribution', { attributionStrength: 'weak' }, 'authority-weak-attribution'],
    ['weak evidence class', { evidenceClass: 'weak-heuristic' }, 'authority-evidence-class-mismatch'],
    ['proof basis mismatch', { proofBasis: 'channel-receipt' }, 'authority-proof-basis-mismatch'],
    ['partial reception', { reception: 'partial' }, 'authority-reception-partial'],
    ['missing addressee', { addressedTo: [] }, 'authority-addressee-mismatch'],
    ['quote mismatch keeps hash/seq', { quote: P }, 'authority-quote-mismatch'],
    ['span mismatch', { start: -1 }, 'authority-span-invalid'],
  ]
  for (const [label, override, reason] of cases) {
    const tampered = { ...row, ...override }
    const { knowledge } = chain([tampered], { events })
    assert.ok(knowledge.facts[0].secretFrom.includes('ye'), `${label}: secret must remain`)
    const rejection = knowledge.diagnostics.find(item => item.reason === 'hearing-authority-rejected')
    if (reason === null) {
      assert.equal(rejection, undefined, `${label}: none/missing is not a rejected declared authority`)
    } else {
      assert.ok(rejection, `${label}: rejection diagnostic expected`)
      assert.equal(rejection.authorityReason, reason, label)
    }
    assert.equal(knowledge.perceptions.find(item => item.via === 'heard' && item.characterId === 'ye')?.currentAccess, false, label)
  }
})

test('A01 负向：来源事件 hash 漂移/缺失时，即使授权行字段完整也不解除', () => {
  const { fixture, gate } = gateFixture()
  const row = gate.accepted[0]
  // 同一 accepted 行，来源事件原文被改写：hash/seq 校验在授权裁决前即拒绝。
  const drifted = { ...fixture.event, evidence: { ...fixture.event.evidence, textHash: 'a'.repeat(64) } }
  const drift = chain([row], { events: [authorEvent(), drifted] })
  assert.ok(drift.knowledge.facts[0].secretFrom.includes('ye'))
  assert.ok(drift.knowledge.diagnostics.some(item => item.reason === 'semantic-source-drift'))
  // 来源事件不在窗口/账本中：semantic-source-inactive。
  const inactive = chain([row], { events: [authorEvent(), { ...fixture.event, id: 'other-turn' }] })
  assert.ok(inactive.knowledge.facts[0].secretFrom.includes('ye'))
  assert.ok(inactive.knowledge.diagnostics.some(item => item.reason === 'semantic-source-inactive'))
})

test('A01 负向：later barrier（作者在听闻后重新设密）不得被有效契约解除', () => {
  const { fixture, gate } = gateFixture()
  const events = [authorEvent(1), fixture.event, authorEvent(3)]
  const { pass, knowledge } = chain([gate.accepted[0]], { events })
  assert.equal(verifyPass(pass).ok, true)
  assert.ok(knowledge.facts[0].secretFrom.includes('ye'), 'later author secret must keep 叶宁 restricted')
  const heard = knowledge.perceptions.find(item => item.via === 'heard' && item.characterId === 'ye')
  assert.equal(heard?.currentAccess, false)
  assert.ok(knowledge.diagnostics.some(item => item.reason === 'hearing-restricted-by-author'))
  const { result } = yeHits(knowledge, events)
  assert.equal(result.hits.some(hit => hit.text.includes(P)), false)
  assert.equal(/听闻原话/.test(yeCognition(knowledge)), false)
})

test('A01 真实链路：v1.1.2 确定性 dialogue（无 pass、无契约）在合法来源下仍可解除', () => {
  const body = `许诚把地图摊开，对叶宁说：“${P}”叶宁点头。`
  const fixture = makeBoundEvent({
    storyId: 's', sessionId: 'session', seq: 2, turn: 3, body, present: PRESENT,
    scene: { time: '傍晚', location: '测绘站', sound: '安静' }, state: '',
  })
  const events = [authorEvent(1, P), fixture.event]
  const knowledge = deriveKnowledge(events, { cards: CARDS, nativeEvents: fixture.nativeEvents })
  assert.equal(knowledge.facts[0].secretFrom.includes('ye'), false)
  const heard = knowledge.perceptions.find(item => item.via === 'heard' && item.characterId === 'ye')
  assert.ok(heard, 'deterministic dialogue hearing must exist')
  assert.equal(heard.origin, 'dialogue')
  assert.equal(heard.attributionBasis, 'direct-address')
  assert.equal(heard.currentAccess, true)
  const { result } = yeHits(knowledge, events)
  assert.ok(result.hits.some(hit => hit.text.includes(P)), 'deterministic hearing must remain visible to 叶宁 memory')
  assert.match(yeCognition(knowledge), /听闻原话/)

  // 同一确定性听闻，作者事后重新设密（later barrier）时仍不得解除。
  const blockedEvents = [authorEvent(1, P), fixture.event, authorEvent(3, P)]
  const blocked = deriveKnowledge(blockedEvents, { cards: CARDS, nativeEvents: fixture.nativeEvents })
  assert.ok(blocked.facts[0].secretFrom.includes('ye'))
  assert.equal(blocked.perceptions.find(item => item.via === 'heard' && item.characterId === 'ye')?.currentAccess, false)
})

test('A01 渠道回执：可复验回执释放；缺渠道状态/回执不符 fail-closed', () => {
  const turn = {
    id: 't1', seq: 2, kind: 'turn', authority: 'prose', status: 'committed', derivation: 'deterministic',
    evidence: { quote: P, textChars: P.length, textHash: sha256(P) }, facts: [], knowledgeEffects: [],
  }
  const channelRow = {
    characterId: 'ye', speakerId: 'xu', speakerName: '许诚', proposition: P, quote: P,
    start: 0, end: P.length, reception: 'full', recognizer: 'semantic-subagent/1',
    textHash: sha256(P), eventId: 't1', eventSeq: 2, addressedTo: ['ye'],
    attributionBasis: 'channel-receipt', attributionStrength: 'strong',
    evidenceClass: 'channel-receipt', permissionAuthority: 'channel-receipt',
    proofBasis: 'channel-receipt', channelId: 'ch1', messageId: 'm1',
    channelKind: 'message', channelDelivery: 'read', authorityContract: AUTHORITY_CONTRACT_VERSION,
  }
  const channels = {
    version: 1, storyId: 's', revision: 1,
    channels: [{
      id: 'ch1', kind: 'message', label: '与叶宁的消息',
      messages: [{
        id: 'm1', eventId: 't1', speakerId: 'xu', quote: P, content: P, recipientIds: ['ye'],
        receipts: { ye: { status: 'read', atSeq: 2 } },
      }],
    }],
  }
  const events = [authorEvent(1, P), turn]
  const withReceipt = chain([channelRow], { events, channels })
  assert.equal(withReceipt.knowledge.facts[0].secretFrom.includes('ye'), false)
  assert.equal(withReceipt.knowledge.perceptions.find(item => item.via === 'heard')?.currentAccess, true)

  const withoutChannels = chain([channelRow], { events, channels: null })
  assert.ok(withoutChannels.knowledge.facts[0].secretFrom.includes('ye'))
  const rejection = withoutChannels.knowledge.diagnostics.find(item => item.reason === 'hearing-authority-rejected')
  assert.ok(rejection)
  assert.match(rejection.authorityReason, /^authority-channel-/)

  const tamperedReceipt = { ...channelRow, channelDelivery: 'delivered' }
  const bad = chain([tamperedReceipt], { events, channels })
  assert.ok(bad.knowledge.facts[0].secretFrom.includes('ye'))
  assert.ok(bad.knowledge.diagnostics.some(item => item.reason === 'hearing-authority-rejected'))
})
