import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context, Service } from '@deepseek-ai/cordis'
import { RoleplayLabService } from '../index.js'

const CARDS = [{ id: 'reina', name: '高坂丽奈' }, { id: 'kumiko', name: '黄前久美子' }]

async function makeStory(t, title = 'P0-3 归档写守卫') {
  const ctx = new Context()
  class Sessions extends Service { constructor(c) { super(c, 'sessions') } get() { return undefined } list() { return [] } }
  new Sessions(ctx)
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-p0-3-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const service = new RoleplayLabService(ctx, { dataDir, contextLifecycle: true }, () => ({ active: [] }))
  service.sessionPreset = () => ({ available: true, preset: 'roleplay-lab' })
  await service.start()
  mkdirSync(join(dataDir, 'cards'), { recursive: true })
  for (const card of CARDS) writeFileSync(join(dataDir, 'cards', `${card.id}.md`), `# 角色卡：${card.name}\n\n## 目标\n- 测试。\n`, 'utf8')
  service.reloadCards()
  const created = await service.createStory({ title, mode: 'formal', cardIds: CARDS.map(card => card.id), viewpointCardId: 'kumiko', stage2: { enabled: true } })
  const storyId = created.story?.id ?? created.id
  return { service, dataDir, storyId, title, dir: service.storyDir(storyId) }
}

function readText(path) {
  return existsSync(path) ? readFileSync(path, 'utf8') : null
}

function parseJson(text, fallback = null) {
  try { return JSON.parse(text) } catch { return fallback }
}

function expectArchived(error) {
  return error?.code === 'E_STORY_ARCHIVED'
}

test('P0-3：归档后人物状态、驻留、渠道、场景、世界及其他普通写入口统一拒绝，且不产生半写', async t => {
  const { service, storyId, title, dir } = await makeStory(t)
  const event = service.appendAuthorEvent(storyId, { kind: 'author', summary: '归档前的已确认事实' })
  await service.recordCharacterState(storyId, 'reina', { entries: [{ kind: 'intention', text: '归档前的意图', evidence: [event.entry.id] }] })
  const channel = await service.createChannel(storyId, { kind: 'chat', label: '归档前渠道', participants: ['reina', 'kumiko'] })
  const initialScene = await service.updateScene(storyId, { location: '归档前场景', light: '傍晚' })

  await service.archiveStory(storyId, title)
  const files = {
    state: readText(join(dir, 'character-state.json')),
    channels: readText(join(dir, 'channels.json')),
    scene: readText(join(dir, 'scene.json')),
    world: readText(join(dir, 'world.json')),
    story: readText(join(dir, 'story.json')),
  }
  assert.ok(files.state && files.channels && files.scene && files.story, '归档后的基线文件应存在')

  await assert.rejects(
    service.recordCharacterState(storyId, 'reina', { entries: [{ kind: 'knowledge', text: '归档后不得写入', evidence: [event.entry.id] }] }),
    expectArchived,
  )
  await assert.rejects(
    service.updateResidency(storyId, 'reina', { to: 'active-offstage', evidence: [{ seq: 1, summary: '归档后不得转换' }] }),
    expectArchived,
  )
  await assert.rejects(
    service.createChannel(storyId, { kind: 'chat', label: '归档后新渠道', participants: ['reina', 'kumiko'] }),
    expectArchived,
  )
  await assert.rejects(
    service.recordChannelMessage(storyId, { eventId: event.entry.id, channelId: channel.channel.id, speakerId: 'reina', recipientIds: ['kumiko'], content: '归档后不得发送' }),
    expectArchived,
  )
  await assert.rejects(service.closeChannel(storyId, channel.channel.id), expectArchived)
  await assert.rejects(service.updateScene(storyId, { location: '归档后不应写入的场景' }), expectArchived)
  await assert.rejects(service.updateWorld(storyId, { entries: [] }), expectArchived)
  await assert.rejects(service.updateBodyCard(storyId, 'reina', { path: '' }), expectArchived)
  assert.throws(() => service.updateSemanticSettings(storyId, { enabled: false }), expectArchived)
  assert.throws(() => service.appendAuthorEvent(storyId, { kind: 'author', summary: '归档后作者事实' }), expectArchived)
  assert.throws(() => service.createProposal(storyId, { summary: '归档后候选' }), expectArchived)
  assert.throws(() => service.retractFact(storyId, event.entry.id), expectArchived)
  assert.throws(() => service.recordTurn(storyId, { assistantText: '归档后回合' }), expectArchived)

  assert.equal(readText(join(dir, 'character-state.json')), files.state)
  assert.equal(readText(join(dir, 'channels.json')), files.channels)
  assert.equal(readText(join(dir, 'scene.json')), files.scene)
  assert.equal(readText(join(dir, 'world.json')), files.world)
  assert.equal(readText(join(dir, 'story.json')), files.story)
  assert.equal(JSON.parse(files.story).sceneVersion, initialScene.story.sceneVersion)
})

test('P0-3：归档后合法恢复可用，恢复后正常写入重新生效', async t => {
  const { service, storyId, title, dir } = await makeStory(t, 'P0-3 恢复')
  const event = service.appendAuthorEvent(storyId, { kind: 'author', summary: '恢复前事实' })
  await service.archiveStory(storyId, title)
  await assert.rejects(service.updateScene(storyId, { location: '归档期间' }), expectArchived)

  const restored = await service.restoreArchivedStory(storyId)
  assert.equal(restored.restored, true)
  assert.equal(JSON.parse(readText(join(dir, 'story.json'))).deletedAt, undefined)

  const updated = await service.updateScene(storyId, { location: '恢复后的场景' })
  assert.equal(updated.changed, true)
  assert.match(readText(join(dir, 'scene.json')), /恢复后的场景/)
  await service.recordCharacterState(storyId, 'reina', { entries: [{ kind: 'intention', text: '恢复后的意图', evidence: [event.entry.id] }] })
  const channel = await service.createChannel(storyId, { kind: 'chat', label: '恢复后的渠道', participants: ['reina', 'kumiko'] })
  assert.ok(channel.channel.id)
})

test('P0-3：场景写入第二步失败时回滚 scene.json，不留下半写', async t => {
  const { service, storyId, dir } = await makeStory(t, 'P0-3 场景回滚')
  const scenePath = join(dir, 'scene.json')
  const storyPath = join(dir, 'story.json')
  const beforeScene = readText(scenePath)
  const beforeStory = JSON.parse(readText(storyPath))

  const originalWriteStoryMeta = service.writeStoryMeta.bind(service)
  service.writeStoryMeta = () => { throw new Error('模拟 story.json 写入失败') }
  try {
    await assert.rejects(service.updateScene(storyId, { location: '不应留下的场景', sound: '不应留下的声音' }), /模拟 story\.json 写入失败/)
  } finally {
    service.writeStoryMeta = originalWriteStoryMeta
  }
  assert.equal(readText(scenePath), beforeScene, 'scene.json 必须回滚到写入前的原内容')
  assert.equal(JSON.parse(readText(storyPath)).sceneVersion, beforeStory.sceneVersion, 'story.json 版本不得前进')

  const next = await service.updateScene(storyId, { location: '回滚后的正常更新' })
  assert.equal(next.changed, true)
  assert.match(readText(scenePath), /回滚后的正常更新/)
  assert.equal(JSON.parse(readText(storyPath)).sceneVersion, beforeStory.sceneVersion + 1)
})

test('P0-3：归档与在途场景写按故事写锁串行，在途写完成后归档生效，后续写被拒绝', async t => {
  const { service, storyId, title } = await makeStory(t, 'P0-3 并发')
  const originalSnapshot = service.snapshotStory.bind(service)
  let releaseSnapshot
  let noteSnapshotEntered
  const snapshotEntered = new Promise(resolve => { noteSnapshotEntered = resolve })
  const snapshotGate = new Promise(resolve => { releaseSnapshot = resolve })
  service.snapshotStory = async (...args) => {
    noteSnapshotEntered()
    await snapshotGate
    return originalSnapshot(...args)
  }

  const writing = service.updateScene(storyId, { location: '在途场景写入' })
  await snapshotEntered
  let archiveDone = false
  const archiving = service.archiveStory(storyId, title).then(result => { archiveDone = true; return result })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(archiveDone, false, '归档必须等待在途场景写释放故事写锁')

  releaseSnapshot()
  await writing
  await archiving
  assert.equal(archiveDone, true)
  await assert.rejects(service.updateScene(storyId, { location: '归档后的写入' }), expectArchived)
})
