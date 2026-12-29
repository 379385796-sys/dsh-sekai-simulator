import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { gateCandidates } from '../semantic/gate.js'
import {
  addChannel, addChannelMessage, channelProof, emptyChannelsState, loadChannels, saveChannels,
  setChannelReceipt,
} from '../stage2/channels.js'
import { communicationHash } from '../communication.js'

const CAST = new Map([
  ['xu', { id: 'xu', name: '许诚' }],
  ['ye', { id: 'ye', name: '叶宁' }],
  ['cheng', { id: 'cheng', name: '阿诚' }],
])
const BODY = '电话接通了。“明天的会议改到三点，请准时。”叶宁在电话那头应了一声。'
const QUOTE = '明天的会议改到三点，请准时。'
const START = BODY.indexOf(QUOTE)
const END = START + QUOTE.length

function makeBatch({ present = ['许诚'] } = {}) {
  const requestText = `【场景】${present.join('、')}`
  const requestMessage = { id: 'msg-request', source: { kind: 'roleplay-lab/context', textHash: communicationHash(requestText), frames: [] }, text: requestText }
  const request = {
    version: 'ctv2-directed/1', storyId: 's', sessionId: 'session', turn: 4, nativeSeq: 1, ledgerSeq: 1,
    stateVersion: 1, sceneVersion: 1, scene: { time: '夜', location: '宿舍', light: '', sound: '', present },
    sceneText: '【场景】', sceneHash: 'scene-hash', cards: [], aliases: ['你', '我'], rulesHash: 'rules-hash',
    requestMessage,
  }
  const body = { version: 'ctv2-directed/1', status: 'bound', reason: null, request, completion: { messageSeq: 5, turnSeq: 4, textHash: 'body-hash' }, recording: {} }
  const event = {
    id: 'e-1', seq: 2, kind: 'turn', storyId: 's',
    evidence: {
      sessionId: 'session', messageSeq: 5, turnSeq: 4, textHash: 'body-hash',
      communication: { ...body, seal: communicationHash(body) },
    },
  }
  return { event, batch: new Map([[event.id, { event, resolved: { tier: 'ledger-full', verified: true, textHash: 'body-hash', text: BODY }, present, turnSeq: 4 }]]) }
}

function candidate(overrides = {}) {
  return {
    cid: 'c1', type: 'H', eventId: 'e-1', speakerId: 'xu', hearerId: 'ye',
    start: START, end: END, quote: QUOTE, reception: 'full', basis: 'explicit',
    proposition: QUOTE, confidence: 0.9, ...overrides,
  }
}

function channelState({ receipt = 'answered', recipients = ['ye'] } = {}) {
  let state = emptyChannelsState({ storyId: 's' })
  state = addChannel(state, { id: 'ch-1', kind: recipients.length > 1 ? 'group' : 'phone', participants: ['xu', 'ye', 'cheng'] }).state
  state = addChannelMessage(state, {
    channelId: 'ch-1', eventId: 'e-1', speakerId: 'xu', recipientIds: recipients, content: QUOTE,
    receipts: Object.fromEntries(recipients.map(id => [id, { status: receipt, atSeq: 4 }])),
  }).state
  return state
}

test('B3 渠道证据：远程 H 只有实际已读/接听者才能接收，物理不在场不自动放宽', () => {
  const { batch } = makeBatch({ present: ['许诚'] })
  const ctx = { batch, cast: CAST, aliases: ['你', '我'], activeIds: new Set(['e-1']) }
  // 没有渠道证据时，远程对话仍不能凭“电话里说了”进入认知。
  const noChannel = gateCandidates({ ...ctx, candidates: [candidate()] })
  assert.equal(noChannel.accepted.length, 0)
  assert.equal(noChannel.rejected[0].reason, 'hearer-not-in-scene')

  // 有渠道、有 answered 回执：只凭渠道证据通过；不改变 H 类型，也不写世界事实。
  const state = channelState({ receipt: 'answered' })
  const accepted = gateCandidates({ ...ctx, channels: state, candidates: [candidate({ channelId: 'ch-1', messageId: 'msg-1' })] })
  assert.equal(accepted.accepted.length, 1)
  assert.equal(accepted.accepted[0].type, 'H')
  assert.equal(accepted.accepted[0].proofBasis, 'channel-receipt')
  assert.equal(accepted.accepted[0].channelKind, 'phone')
  assert.equal(accepted.accepted[0].channelDelivery, 'answered')
  assert.equal(accepted.accepted[0].semanticAuthority, 'reported-utterance-not-world')

  // delivered 只说明到达设备，不足以证明听者实际知道内容。
  const delivered = gateCandidates({ ...ctx, channels: channelState({ receipt: 'delivered' }), candidates: [candidate({ channelId: 'ch-1', messageId: 'msg-1' })] })
  assert.equal(delivered.accepted.length, 0)
  assert.equal(delivered.rejected[0].reason, 'channel-receipt-delivered')

  // 消息来源、接收者或所绑定事件不匹配时拒绝。
  const wrongHearer = gateCandidates({ ...ctx, channels: state, candidates: [candidate({ channelId: 'ch-1', messageId: 'msg-1', hearerId: 'cheng' })] })
  assert.equal(wrongHearer.accepted.length, 0)
  assert.match(wrongHearer.rejected[0].reason, /^channel-(message-hearer-not-recipient|receipt-)/)
  const wrongEvent = gateCandidates({ ...ctx, channels: channelState(), candidates: [candidate({ channelId: 'ch-1', messageId: 'msg-1', type: 'B' })] })
  assert.equal(wrongEvent.beliefs.length, 0)
  assert.equal(wrongEvent.rejected[0].reason, 'channel-evidence-only-for-heard')
})

test('B3 群聊逐人接收：已读者入认知，未读/未送达者不共享内容', () => {
  const { batch } = makeBatch({ present: ['许诚'] })
  const ctx = { batch, cast: CAST, aliases: ['你', '我'], activeIds: new Set(['e-1']) }
  let state = channelState({ recipients: ['ye', 'cheng'], receipt: 'read' })
  // cheng 的独立回执改为 delivered：同一消息对 ye 已读、对 cheng 未达。
  state = setChannelReceipt(state, { channelId: 'ch-1', messageId: 'msg-1', recipientId: 'cheng', status: 'delivered', atSeq: 4 }).state
  const ye = gateCandidates({ ...ctx, channels: state, candidates: [candidate({ channelId: 'ch-1', messageId: 'msg-1', hearerId: 'ye' })] })
  assert.equal(ye.accepted.length, 1)
  assert.equal(ye.accepted[0].hearerId, 'ye')
  const cheng = gateCandidates({ ...ctx, channels: state, candidates: [candidate({ channelId: 'ch-1', messageId: 'msg-1', hearerId: 'cheng' })] })
  assert.equal(cheng.accepted.length, 0)
  assert.equal(cheng.rejected[0].reason, 'channel-receipt-delivered')
})

test('GPT-02 渠道回执绑定引语内容：同轮次另一条消息的回执不能为无关引语授权', () => {
  const { batch } = makeBatch({ present: ['许诚'] })
  const ctx = { batch, cast: CAST, aliases: ['你', '我'], activeIds: new Set(['e-1']) }
  // 同一轮次、同一发送者、同一接收者的两条消息：msg-1 说的是别的内容，msg-2 才是候选引语。
  let state = emptyChannelsState({ storyId: 's' })
  state = addChannel(state, { id: 'ch-1', kind: 'phone', participants: ['xu', 'ye'] }).state
  state = addChannelMessage(state, {
    channelId: 'ch-1', eventId: 'e-1', speakerId: 'xu', recipientIds: ['ye'], content: '别的内容。',
    receipts: { ye: { status: 'answered', atSeq: 4 } },
  }).state
  state = addChannelMessage(state, {
    channelId: 'ch-1', eventId: 'e-1', speakerId: 'xu', recipientIds: ['ye'], content: QUOTE,
    receipts: { ye: { status: 'answered', atSeq: 4 } },
  }).state
  const crossMessage = gateCandidates({ ...ctx, channels: state, candidates: [candidate({ channelId: 'ch-1', messageId: 'msg-1' })] })
  assert.equal(crossMessage.accepted.length, 0)
  assert.equal(crossMessage.rejected[0].reason, 'channel-message-quote-mismatch')
  const bound = gateCandidates({ ...ctx, channels: state, candidates: [candidate({ channelId: 'ch-1', messageId: 'msg-2' })] })
  assert.equal(bound.accepted.length, 1)
  assert.equal(bound.accepted[0].messageId, 'msg-2')
  assert.equal(bound.accepted[0].quote, QUOTE)

  // 直接调用 channelProof：显式 quote 优先于 content；不提供 quote 时保持旧调用兼容。
  state.channels[0].messages.push({
    id: 'm-q', channelId: 'ch-1', eventId: 'e-1', speakerId: 'xu', recipientIds: ['ye'],
    content: '正文', quote: '显式引语', receipts: { ye: { status: 'read', atSeq: 4 } },
  })
  const base = { channelId: 'ch-1', messageId: 'm-q', eventId: 'e-1', speakerId: 'xu', hearerId: 'ye' }
  assert.equal(channelProof(state, { ...base, quote: '显式引语' }).ok, true)
  assert.equal(channelProof(state, { ...base, quote: '正文' }).reason, 'message-quote-mismatch')
  assert.equal(channelProof(state, base).ok, true)
})

test('B3 渠道持久化：CAS/reload 可恢复、非法回执与越权参与者被拒绝', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sekai-channels-'))
  let state = emptyChannelsState({ storyId: 's', branchId: 's', generation: 0 })
  state = addChannel(state, { kind: 'phone', participants: ['xu', 'ye'] }).state
  state = addChannelMessage(state, { channelId: 'ch-1', eventId: 'e-1', speakerId: 'xu', recipientIds: ['ye'], content: QUOTE, receipts: { ye: { status: 'answered', atSeq: 4 } } }).state
  const saved = saveChannels(dir, state, { expectedRevision: 0 })
  assert.equal(saved.revision, 1)
  const loaded = loadChannels(dir)
  assert.equal(loaded.revision, 1)
  assert.equal(loaded.channels[0].messages[0].receipts.ye.status, 'answered')
  assert.equal(channelProof(loaded, { channelId: 'ch-1', messageId: 'msg-1', eventId: 'e-1', speakerId: 'xu', hearerId: 'ye' }).ok, true)
  assert.equal(channelProof(loaded, { channelId: 'ch-1', messageId: 'msg-1', eventId: 'e-2', speakerId: 'xu', hearerId: 'ye' }).ok, false)
  assert.throws(() => saveChannels(dir, loaded, { expectedRevision: 0 }), /版本冲突/)
  assert.throws(
    () => addChannelMessage(loaded, { channelId: 'ch-1', eventId: 'e-2', speakerId: 'xu', recipientIds: ['cheng'], content: 'x' }),
    /不是渠道/,
  )
})
