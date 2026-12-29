import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { appendPass } from '../semantic/pass.js'
import { sha256 } from '../semantic/resolve.js'
import { deriveKnowledge } from '../store.js'
import { buildMemoryIndex } from '../memory.js'

const P = '明天改走东侧路线，通知码是石径九。'
const CAST = [{ id: 'ye', name: '叶宁' }, { id: 'xu', name: '许诚' }, { id: 'cheng', name: '程远' }]

function authorEvent() {
  return {
    id: 'a1', seq: 1, kind: 'author', authority: 'author', status: 'committed', derivation: 'author-edit',
    facts: [{ proposition: P }], knowledgeEffects: [], secretFrom: ['ye'],
  }
}

function turnEvent(id, seq, body = P) {
  return {
    id, seq, kind: 'turn', authority: 'prose', status: 'committed', derivation: 'deterministic',
    // 与真实绑定事件一致：evidence 的引文/字符数/哈希自洽，消费端才能复验原文与区间。
    evidence: { quote: body, textChars: body.length, textHash: sha256(body) }, facts: [], knowledgeEffects: [],
  }
}

function accepted(event, overrides = {}) {
  const quote = overrides.quote ?? event.evidence.quote
  return {
    characterId: 'ye', speakerId: 'xu', speakerName: '许诚', proposition: quote, quote,
    start: 0, end: quote.length, reception: 'full', recognizer: 'semantic-subagent/1',
    textHash: event.evidence.textHash, eventId: event.id, eventSeq: event.seq,
    addressedTo: [], attributionBasis: 'physical-presence', attributionStrength: 'strong',
    evidenceClass: 'physical-presence', permissionAuthority: 'none',
    proofBasis: 'physical-presence', authorityContract: 'sekai-authority/1', ...overrides,
  }
}

function passFor(dir, events, acceptedItems, batchId = 'batch-1') {
  const toSeq = Math.max(...events.map(event => event.seq))
  return appendPass(dir, {
    storyId: 's', batchId, status: 'ran', window: { fromSeq: 1, toSeq },
    decisions: { accepted: acceptedItems, beliefs: [], undecided: [], rejected: [] },
    counts: { accepted: acceptedItems.length },
  })
}

function knowledgeWith(acceptedOverrides = {}, { reception = 'full', prefix = 'explicit', channels = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sekai-p02-heard-'))
  const turn = turnEvent('t1', 2)
  const pass = passFor(dir, [authorEvent(), turn], [accepted(turn, {
    reception,
    addressedTo: ['ye'],
    attributionBasis: prefix,
    attributionStrength: 'strong',
    evidenceClass: prefix === 'explicit' ? 'explicit' : prefix,
    permissionAuthority: prefix,
    ...acceptedOverrides,
  })])
  return deriveKnowledge([authorEvent(), turn], { cards: CAST, semanticPasses: [pass], channels })
}

test('F-08 仅在场听闻不解除作者不知情声明，历史 H 与来源仍保留', () => {
  const knowledge = knowledgeWith({ attributionBasis: 'physical-presence', permissionAuthority: 'none', evidenceClass: 'physical-presence' })
  assert.ok(knowledge.facts[0].secretFrom.includes('ye'))
  const heard = knowledge.perceptions.filter(item => item.via === 'heard')
  assert.equal(heard.length, 1)
  assert.equal(heard[0].currentAccess, false)
  assert.deepEqual(heard[0].eventIds, ['t1'])
  assert.equal(knowledge.facts[0].heardBy, undefined)
  assert.ok(knowledge.diagnostics.some(item => item.reason === 'hearing-restricted-by-author'))
})

test('F-08 明确点名/告知且完整接收的 H 可解除作者不知情声明', () => {
  const knowledge = knowledgeWith({ attributionBasis: 'direct-address', permissionAuthority: 'direct-address', evidenceClass: 'explicit' })
  assert.equal(knowledge.facts[0].secretFrom.includes('ye'), false)
  assert.equal(knowledge.facts[0].heardBy?.[0]?.characterId, 'ye')
  assert.equal(knowledge.perceptions.find(item => item.via === 'heard')?.currentAccess, true)
})

test('F-08 partial 明确点名也不能解除作者不知情声明', () => {
  const knowledge = knowledgeWith({ attributionBasis: 'direct-address', permissionAuthority: 'direct-address', evidenceClass: 'explicit' }, { reception: 'partial' })
  assert.ok(knowledge.facts[0].secretFrom.includes('ye'))
  assert.equal(knowledge.perceptions.find(item => item.via === 'heard')?.currentAccess, false)
})

test('F-08 渠道回执完整接收可解除；弱归属不能', () => {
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
  const receipt = knowledgeWith({
    attributionBasis: 'channel-receipt', permissionAuthority: 'channel-receipt', evidenceClass: 'channel-receipt',
    proofBasis: 'channel-receipt', channelId: 'ch1', messageId: 'm1', channelKind: 'message', channelDelivery: 'read',
  }, { channels })
  assert.equal(receipt.facts[0].secretFrom.includes('ye'), false)
  const weak = knowledgeWith({ attributionBasis: 'direct-address', permissionAuthority: 'none', attributionStrength: 'weak', evidenceClass: 'weak-heuristic' })
  assert.ok(weak.facts[0].secretFrom.includes('ye'))
})

test('F-05 记忆渲染保留 partial 语义', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sekai-p02-partial-memory-'))
  const turn = turnEvent('t1', 2)
  const noSecret = { ...authorEvent(), secretFrom: [] }
  const pass = passFor(dir, [noSecret, turn], [accepted(turn, {
    reception: 'partial', addressedTo: ['ye'], attributionBasis: 'direct-address',
    permissionAuthority: 'direct-address', evidenceClass: 'explicit',
  })])
  const knowledge = deriveKnowledge([noSecret, turn], { cards: CAST, semanticPasses: [pass] })
  const built = buildMemoryIndex({ events: [noSecret, turn], knowledge, cast: CAST })
  const fact = built.docs.find(doc => doc.kind === 'fact')
  assert.match(fact.text, /只听到一部分/)
  const heard = built.docs.find(doc => doc.kind === 'heard')
  assert.match(heard.text, /只听到一部分/)
})

test('F-03 跨批次相反说话者：唯一强归属胜出，两个强归属则全部拒绝', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sekai-p02-conflict-'))
  const turn = turnEvent('t1', 2)
  const strongXu = accepted(turn, { attributionBasis: 'direct-address', permissionAuthority: 'direct-address', evidenceClass: 'explicit' })
  const weakCheng = accepted(turn, { speakerId: 'cheng', speakerName: '程远', attributionStrength: 'weak', evidenceClass: 'weak-heuristic', permissionAuthority: 'none' })
  const passA = passFor(dir, [turn], [strongXu], 'batch-a')
  const passB = passFor(dir, [turn], [weakCheng], 'batch-b')
  const resolved = deriveKnowledge([turn], { cards: CAST, semanticPasses: [passA, passB] })
  const heard = resolved.perceptions.filter(item => item.via === 'heard')
  assert.equal(heard.length, 1)
  assert.equal(heard[0].speakerId, 'xu')
  assert.ok(resolved.diagnostics.some(item => item.reason === 'semantic-attribution-conflict'))

  const dir2 = mkdtempSync(join(tmpdir(), 'sekai-p02-conflict2-'))
  const passC = passFor(dir2, [turn], [accepted(turn, { speakerId: 'cheng', speakerName: '程远', attributionBasis: 'direct-address', permissionAuthority: 'direct-address', evidenceClass: 'explicit' })], 'batch-c')
  const passD = passFor(dir2, [turn], [accepted(turn, { attributionBasis: 'direct-address', permissionAuthority: 'direct-address', evidenceClass: 'explicit' })], 'batch-d')
  const ambiguous = deriveKnowledge([turn], { cards: CAST, semanticPasses: [passC, passD] })
  assert.equal(ambiguous.perceptions.filter(item => item.via === 'heard').length, 0)
})

test('F-04 同一引语多次来源：后续完整接收不被首条 partial 掩盖', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sekai-p02-reception-'))
  const first = turnEvent('t1', 2)
  const second = turnEvent('t2', 3)
  const partial = accepted(first, { reception: 'partial', attributionBasis: 'direct-address', permissionAuthority: 'direct-address', evidenceClass: 'explicit' })
  const full = accepted(second, { reception: 'full', attributionBasis: 'direct-address', permissionAuthority: 'direct-address', evidenceClass: 'explicit' })
  const pass = passFor(dir, [first, second], [partial, full])
  const knowledge = deriveKnowledge([first, second], { cards: CAST, semanticPasses: [pass] })
  const heard = knowledge.perceptions.filter(item => item.via === 'heard')
  assert.equal(heard.length, 1)
  assert.equal(heard[0].reception, 'full')
  assert.equal(heard[0].sources.length, 2)
})
