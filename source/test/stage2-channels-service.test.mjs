import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context, Service } from '@deepseek-ai/cordis'
import { RoleplayLabService } from '../index.js'
import { appendEvent } from '../store.js'

const CARDS = [
  { id: 'reina', name: '高坂丽奈', goal: '确认自己真正想走的路。' },
  { id: 'kumiko', name: '黄前久美子', goal: '把社团事务处理妥当。' },
]

async function makeService() {
  const ctx = new Context()
  class Sessions extends Service {
    constructor(c) { super(c, 'sessions') }
    get() { return undefined }
    list() { return [] }
  }
  new Sessions(ctx)
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-stage2-channels-service-'))
  const service = new RoleplayLabService(ctx, { dataDir, contextLifecycle: true }, () => ({ active: [] }))
  service.sessionPreset = () => ({ available: true, preset: 'roleplay-lab' })
  await service.start()
  mkdirSync(join(dataDir, 'cards'), { recursive: true })
  for (const card of CARDS) writeFileSync(join(dataDir, 'cards', `${card.id}.md`), `# 角色卡：${card.name}\n\n## 目标\n- ${card.goal}\n`, 'utf8')
  service.reloadCards()
  return { service, dataDir }
}

test('B3 Service 全链路：渠道消息→回执→视图→分支复制与渠道隔离', async () => {
  const { service } = await makeService()
  const created = await service.createStory({
    title: '通讯集成', mode: 'formal', cardIds: CARDS.map(card => card.id), viewpointCardId: 'kumiko',
    stage2: { enabled: true },
  })
  const storyId = created.story?.id ?? created.id
  // 确认不在场的丽奈通过电话联系久美子；电话渠道与回执都只是通讯证据。
  const channel = await service.createChannel(storyId, { kind: 'phone', label: '丽奈的手机', participants: ['reina', 'kumiko'] })
  const event = appendEvent(service.storyDir(storyId), {
    kind: 'turn', turnId: 'turn-phone', summary: '丽奈来电，久美子接听', actors: ['reina', 'kumiko'], authority: 'prose', derivation: 'deterministic',
  }).entry
  const sent = await service.recordChannelMessage(storyId, {
    channelId: channel.channel.id, eventId: event.id, speakerId: 'reina', recipientIds: ['kumiko'], content: '今晚能见一面吗？',
  })
  const messageId = sent.message.id
  assert.equal(sent.message.receipts.kumiko.status, 'queued')
  await service.setChannelReceipt(storyId, { channelId: channel.channel.id, messageId, recipientId: 'kumiko', status: 'answered', atSeq: event.seq })
  let view = service.channelsView(storyId)
  assert.equal(view.state.channels[0].messages[0].receipts.kumiko.status, 'answered')
  assert.equal(view.briefs[0].receipts.kumiko, 'answered')
  assert.match(service.promptPartsForStory(storyId, { query: '' }).stage2Channels, /丽奈的手机|queued|answered/)

  // 分支复制通讯证据并重写归属，回执修改互不污染。
  const child = await service.copyBranch(storyId, { title: '通讯分支' })
  const childId = child.story.id
  const childChannels = service.channelsView(childId)
  assert.equal(childChannels.state.branchId, childId)
  assert.equal(childChannels.state.channels[0].messages[0].content, '今晚能见一面吗？')
  assert.equal(childChannels.state.channels[0].messages[0].receipts.kumiko.status, 'answered')
  await service.setChannelReceipt(childId, { channelId: channel.channel.id, messageId, recipientId: 'kumiko', status: 'read' })
  assert.equal(service.channelsView(childId).state.channels[0].messages[0].receipts.kumiko.status, 'read')
  assert.equal(service.channelsView(storyId).state.channels[0].messages[0].receipts.kumiko.status, 'answered')
})
