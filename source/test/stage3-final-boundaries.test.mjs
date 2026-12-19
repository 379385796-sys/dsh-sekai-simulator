import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context, Service } from '@deepseek-ai/cordis'
import { RoleplayLabService } from '../index.js'
import { materialDigest, normalizeOpening } from '../opening-materials.js'
import { appendEvent } from '../store.js'

const parse = input => input
const CARDS = [
  { id: 'reina', name: '高坂丽奈', goal: '确认自己真正想走的路。' },
  { id: 'mayu', name: '真由', goal: '今天在家好好休息，晚上和作者见面。' },
  { id: 'kumiko', name: '黄前久美子', goal: '把社团事务处理妥当。' },
  { id: 'kaori', name: '中川夏纪', goal: '照看社团后辈。' },
]

async function makeService(t) {
  const ctx = new Context()
  class Sessions extends Service {
    constructor(c) { super(c, 'sessions') }
    get() { return undefined }
    list() { return [] }
  }
  new Sessions(ctx)
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-stage3-final-boundaries-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const service = new RoleplayLabService(ctx, { dataDir, contextLifecycle: true }, () => ({ active: [] }))
  service.sessionPreset = () => ({ available: true, preset: 'roleplay-lab' })
  await service.start()
  mkdirSync(join(dataDir, 'cards'), { recursive: true })
  const files = CARDS.map(card => {
    const text = `# 角色卡：${card.name}\n\n## 目标\n- ${card.goal}\n`
    writeFileSync(join(dataDir, 'cards', `${card.id}.md`), text, 'utf8')
    return {
      name: `${card.name}.md`, source: 'fixture', kind: 'character',
      text, normalizedText: text, sha256: materialDigest(text),
    }
  })
  service.reloadCards()
  return { service, dataDir, files }
}

test('Stage 3 final: retired opening ids are not live actors, and consideration contacts/channels stay explicit', async t => {
  const { service, files } = await makeService(t)
  const opening = normalizeOpening({
    continuation: '', rawPrompt: '', attachments: [], files, viewpoint: files[0].sha256,
    sections: { background: '北宇治高中', opening: '放学后的教室。' },
    settings: { timeText: '五月某日放学后｜北宇治高中教室' },
  }, 'formal', parse)
  const created = await service.createStory({ title: '最终身份边界', mode: 'formal', stage2: { enabled: true }, opening })
  const storyId = created.story?.id ?? created.id
  const initial = service.storyCards(service.storyMeta(storyId))
  const idOf = name => [...initial.entries()].find(([, card]) => card.name === name)?.[0]
  const reina = idOf('高坂丽奈')
  const mayu = idOf('真由')
  const kumiko = idOf('黄前久美子')
  const kaori = idOf('中川夏纪')
  assert.ok(reina && mayu && kumiko && kaori, 'opening materializes all four card ids')

  // Retire one opening character from the live cast while keeping the immutable snapshot.
  await service.updateInitialCasting(storyId, {
    title: '最终身份边界', cardIds: [reina, mayu, kaori], viewpointCardId: reina,
  })
  assert.deepEqual(service.getStory(storyId).story.cardIds, [reina, mayu, kaori])
  assert.ok(service.storyCards(service.storyMeta(storyId)).has(kumiko), 'retired snapshot id remains resolvable for forensics')

  const story = service.storyMeta(storyId)
  service.writeStoryMeta(storyId, {
    stage2: {
      ...(story.stage2 ?? {}),
      contactChannels: { [mayu]: ['phone'], [kumiko]: ['phone'] },
    },
  })

  let captured = null
  service.considerationCall = async request => {
    captured = request
    return {
      ok: true,
      text: JSON.stringify({
        characterId: kaori, decision: 'none', summary: '暂时不联系任何人',
        evidenceRefs: [], subjectiveClaims: [],
      }),
      provider: 'scripted-final', model: 'scripted-final', finish: 'stop',
      usage: { inputTokens: 1, outputTokens: 1 }, aborted: false, durationMs: 1,
    }
  }
  const considered = await service.considerCharacter(storyId, { characterId: kaori })
  assert.equal(considered.ok, true)
  assert.ok(captured?.user, 'scripted consideration captured the real request text')
  assert.match(captured.user, /真由/, 'a live character with an explicit channel is a contact')
  assert.match(captured.user, /phone/, 'the contact channel is rendered')
  assert.doesNotMatch(captured.user, /黄前久美子/, 'retired snapshot character must not be offered as a contact')
  assert.doesNotMatch(captured.user, /高坂丽奈/, 'a live character without an explicit channel is not a default contact')

  await assert.rejects(service.considerCharacter(storyId, { characterId: kumiko }), /当前角色/)
  assert.throws(() => service.writeResidency(storyId, kumiko, { status: 'present' }), /当前角色/)
  assert.throws(() => service.applyCharacterState(storyId, kumiko, {
    entries: [{ kind: 'experience', text: '旧快照角色不应再写状态', evidence: [{ kind: 'event', ref: 'evt-final', sourceSeq: 1 }], asOfSeq: 1 }],
  }), /当前角色/)
  assert.throws(() => service.writeChannel(storyId, {
    kind: 'phone', label: '旧快照渠道', participants: [reina, kumiko],
  }), /当前角色/)

  const event = appendEvent(service.storyDir(storyId), {
    kind: 'turn', turnId: 'turn-final-boundary', summary: '丽奈与真由交谈', actors: [reina, mayu],
    authority: 'prose', derivation: 'deterministic',
  }).entry
  const channel = service.writeChannel(storyId, { kind: 'phone', label: '丽奈的手机', participants: [reina, mayu] })
  assert.throws(() => service.writeChannelMessage(storyId, {
    channelId: channel.channel.id, eventId: event.id, speakerId: kumiko, recipientIds: [mayu], content: '不应发送',
  }), /发送者不在本故事当前角色中/)
  assert.throws(() => service.writeChannelMessage(storyId, {
    channelId: channel.channel.id, eventId: event.id, speakerId: reina, recipientIds: [kumiko], content: '不应发送',
  }), /接收者不在本故事当前角色中/)
})
