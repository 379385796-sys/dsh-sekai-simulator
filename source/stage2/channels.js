/**
 * Stage 2 远程通讯渠道与回执（B3）。
 *
 * 设计目标：
 *  - 渠道/消息/回执是账本之外的通讯证据记录，不是世界事实，也不改变 H/B/U 的类型；
 *  - 只有“实际接听/已读”的接收者才允许把远程话语作为 H 接收；
 *  - 群聊逐人判断回执；未读、未接、未送达只保留为通讯状态，不进入该人物认知；
 *  - 没有任何按关系、亲密度、轮数自动触发通讯的逻辑，也不从正文关键词猜测渠道。
 *
 * 记录只追加/更新回执；不保存人物内心，不写 ledger，不替代 scene 的物理在场。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeJsonAtomic } from '../store.js'

export const CHANNELS_FILE = 'channels.json'
export const CHANNELS_VERSION = 1
export const CHANNEL_KINDS = Object.freeze(['phone', 'message', 'in-person', 'group', 'other'])
export const RECEIPT_STATUSES = Object.freeze(['queued', 'delivered', 'read', 'answered', 'missed', 'unanswered', 'unreachable', 'failed'])
/** 只有这些回执状态足以证明接收者实际获得了话语内容。 */
export const RECEIVED_STATUSES = Object.freeze(['read', 'answered'])

const text = value => (typeof value === 'string' ? value.trim() : '')
const ids = value => [...new Set((Array.isArray(value) ? value : []).map(value => text(value)).filter(Boolean))]

export function emptyChannelsState({ storyId = '', branchId = null, generation = 0 } = {}) {
  return {
    version: CHANNELS_VERSION,
    storyId: String(storyId ?? ''),
    branchId: branchId ?? null,
    generation: Number.isInteger(generation) ? generation : 0,
    revision: 0,
    updatedAt: 0,
    channels: [],
  }
}

export function normalizeChannelsState(value, fallback = {}) {
  const base = emptyChannelsState(fallback)
  if (!value || typeof value !== 'object' || Array.isArray(value)) return base
  return {
    version: CHANNELS_VERSION,
    storyId: text(value.storyId) || base.storyId,
    branchId: value.branchId === null || value.branchId === undefined ? base.branchId : String(value.branchId),
    generation: Number.isInteger(value.generation) ? value.generation : base.generation,
    revision: Number.isInteger(value.revision) && value.revision >= 0 ? value.revision : 0,
    updatedAt: Number.isFinite(value.updatedAt) ? value.updatedAt : 0,
    channels: Array.isArray(value.channels) ? value.channels.map(channel => ({
      ...channel,
      id: text(channel?.id),
      messages: Array.isArray(channel?.messages) ? channel.messages : [],
    })).filter(channel => channel.id !== '') : [],
  }
}

export function loadChannels(storyDir) {
  const file = join(storyDir, CHANNELS_FILE)
  if (!existsSync(file)) return null
  let parsed
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error(`channels: 无法解析 ${CHANNELS_FILE}: ${error.message}`)
  }
  if (!parsed || typeof parsed !== 'object' || parsed.version !== CHANNELS_VERSION || !Array.isArray(parsed.channels)) {
    throw new Error(`channels: ${CHANNELS_FILE} 结构无效`)
  }
  return normalizeChannelsState(parsed)
}

/** 原子保存；revision 自增并做 CAS（与 character-state 同语义）。 */
export function saveChannels(storyDir, state, { expectedRevision = null } = {}) {
  if (!state || typeof state !== 'object' || state.version !== CHANNELS_VERSION || !Array.isArray(state.channels)) {
    throw new Error('channels: 待保存状态结构无效')
  }
  const disk = existsSync(join(storyDir, CHANNELS_FILE)) ? loadChannels(storyDir) : null
  if (expectedRevision !== null && expectedRevision !== undefined) {
    const currentRevision = disk ? disk.revision : 0
    if (currentRevision !== expectedRevision) {
      const error = new Error(`channels: 版本冲突（期望 ${expectedRevision}，当前 ${disk ? currentRevision : '无'}）`)
      error.code = 'REVISION_CONFLICT'
      throw error
    }
  }
  const next = {
    ...state,
    revision: Math.max(Number(disk?.revision) || 0, Number(state.revision) || 0) + 1,
    updatedAt: Date.now(),
  }
  writeJsonAtomic(join(storyDir, CHANNELS_FILE), next)
  return next
}

function nextId(prefix, items) {
  const used = new Set(items.map(item => text(item?.id)))
  let index = 1
  while (used.has(`${prefix}-${index}`)) index += 1
  return `${prefix}-${index}`
}

export function addChannel(state, input = {}) {
  const kind = CHANNEL_KINDS.includes(input.kind) ? input.kind : 'other'
  const participants = ids(input.participants)
  if (participants.length === 0) throw new Error('channel: 至少需要一名参与者')
  const channel = {
    id: text(input.id) || nextId('ch', state.channels),
    kind,
    label: text(input.label),
    participants,
    status: 'open',
    createdAt: Date.now(),
    messages: [],
  }
  return { state: { ...state, channels: [...state.channels, channel] }, channel }
}

export function addChannelMessage(state, input = {}) {
  const channel = state.channels.find(item => item.id === input.channelId)
  if (!channel) throw new Error(`channel: 渠道不存在 ${String(input.channelId ?? '')}`)
  const speakerId = text(input.speakerId)
  if (!speakerId) throw new Error('channel: 消息需要 speakerId')
  const recipientIds = ids(input.recipientIds)
  if (recipientIds.length === 0) throw new Error('channel: 消息至少需要一名接收者')
  for (const id of [speakerId, ...recipientIds]) {
    if (!channel.participants.includes(id)) {
      throw new Error(`channel: ${id} 不是渠道 ${channel.id} 的参与者`)
    }
  }
  if (recipientIds.includes(speakerId)) throw new Error('channel: 发送者不能同时列为接收者')
  const eventId = text(input.eventId)
  if (!eventId) throw new Error('channel: 消息需要关联 eventId')
  const receipts = {}
  for (const id of recipientIds) {
    const explicit = input.receipts && typeof input.receipts === 'object' ? input.receipts[id] : null
    const requested = typeof explicit === 'string' ? explicit : explicit?.status
    const status = RECEIPT_STATUSES.includes(requested)
      ? requested
      : (RECEIPT_STATUSES.includes(input.status) ? input.status : 'queued')
    receipts[id] = { status, atSeq: Number.isInteger(explicit?.atSeq) ? explicit.atSeq : (Number.isInteger(input.atSeq) ? input.atSeq : null) }
  }
  const message = {
    id: text(input.id) || nextId('msg', channel.messages),
    channelId: channel.id,
    eventId,
    seq: Number.isInteger(input.seq) ? input.seq : null,
    speakerId,
    recipientIds,
    content: String(input.content ?? ''),
    quote: text(input.quote),
    status: RECEIPT_STATUSES.includes(input.status) ? input.status : 'queued',
    receipts,
    createdAt: Date.now(),
  }
  channel.messages.push(message)
  return { state, channel, message }
}

export function setChannelReceipt(state, input = {}) {
  const channel = state.channels.find(item => item.id === input.channelId)
  if (!channel) throw new Error(`channel: 渠道不存在 ${String(input.channelId ?? '')}`)
  const message = channel.messages.find(item => item.id === input.messageId)
  if (!message) throw new Error(`channel: 消息不存在 ${String(input.messageId ?? '')}`)
  const recipientId = text(input.recipientId)
  if (!message.recipientIds.includes(recipientId)) throw new Error(`channel: ${recipientId} 不是该消息接收者`)
  const status = RECEIPT_STATUSES.includes(input.status) ? input.status : null
  if (!status) throw new Error(`channel: 未知回执状态 ${String(input.status ?? '')}`)
  message.receipts[recipientId] = { status, atSeq: Number.isInteger(input.atSeq) ? input.atSeq : null }
  return { state, channel, message }
}

export function closeChannel(state, channelId) {
  const channel = state.channels.find(item => item.id === channelId)
  if (!channel) throw new Error(`channel: 渠道不存在 ${String(channelId ?? '')}`)
  channel.status = 'closed'
  return { state, channel }
}

/**
 * 验证远程 H 的渠道证据。
 * 必须同时满足：渠道存在、消息属于该语义批次轮次、发送者一致、候选引语与消息内容
 * 逐字一致（GPT-02：同轮次回执只能证明该条消息的内容）、接收者在接收者列表、
 * 该接收者的回执为 read/answered。仅 in-person 走物理在场分支。
 */
export function channelProof(state, { channelId, messageId, eventId, speakerId, hearerId, quote } = {}) {
  if (!state || !Array.isArray(state.channels)) return { ok: false, reason: 'channels-unavailable' }
  const channel = channelId ? state.channels.find(item => item.id === channelId) : null
  if (!channel) return { ok: false, reason: 'channel-not-found' }
  const message = channel.messages.find(item => item.id === messageId)
  if (!message) return { ok: false, reason: 'message-not-found' }
  if (message.eventId !== eventId) return { ok: false, reason: 'message-event-mismatch' }
  if (message.speakerId !== speakerId) return { ok: false, reason: 'message-speaker-mismatch' }
  // 回执绑定的是具体内容：候选引语必须与消息的显式 quote（缺省为 content）逐字相等。
  // 未提供 quote 时保持旧调用兼容；提供时不允许用同轮次/同发送者的另一条消息顶替。
  if (quote !== undefined && quote !== null && String(quote).length > 0) {
    const boundText = text(message.quote) || String(message.content ?? '')
    if (boundText !== String(quote)) return { ok: false, reason: 'message-quote-mismatch' }
  }
  if (!message.recipientIds.includes(hearerId)) return { ok: false, reason: 'message-hearer-not-recipient' }
  const receipt = message.receipts?.[hearerId]
  if (!receipt || !RECEIVED_STATUSES.includes(receipt.status)) return { ok: false, reason: `receipt-${receipt?.status ?? 'missing'}` }
  return {
    ok: true,
    channel: { id: channel.id, kind: channel.kind, label: channel.label },
    message: { id: message.id, eventId: message.eventId, speakerId: message.speakerId, recipientIds: message.recipientIds, status: message.status },
    receipt: { status: receipt.status, atSeq: receipt.atSeq ?? null },
  }
}

/** 给上下文/提示的简短渠道摘要（不含未接收内容之外的人物隐私）。 */
export function channelBriefs(state, { limit = 12 } = {}) {
  if (!state || !Array.isArray(state.channels)) return []
  const rows = []
  for (const channel of state.channels) {
    for (const message of channel.messages) {
      rows.push({
        channelId: channel.id,
        kind: channel.kind,
        messageId: message.id,
        eventId: message.eventId,
        speakerId: message.speakerId,
        recipientIds: message.recipientIds,
        status: message.status,
        receipts: Object.fromEntries(Object.entries(message.receipts ?? {}).map(([id, value]) => [id, value.status])),
      })
    }
  }
  return rows.slice(-Math.max(1, Math.min(50, Number(limit) || 12)))
}

export function inputFromChannelRecord(record) {
  return {
    ...record,
    eventId: text(record?.eventId),
    speakerId: text(record?.speakerId),
    recipientIds: ids(record?.recipientIds),
  }
}
