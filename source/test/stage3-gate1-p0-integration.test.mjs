import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context, Service } from '@deepseek-ai/cordis'
import { RoleplayLabService } from '../index.js'
import { appendEvent, buildTurnEvent, readLedger } from '../store.js'
import { forkInheritDigest, selectSnapshot } from '../snapshot-identity.js'
import { restoreOfficialFork } from '../fork-restore.js'

const CARDS = [
  { id: 'reina', name: '高坂丽奈' },
  { id: 'kumiko', name: '黄前久美子' },
  { id: 'b', name: 'B角色' },
]
const SECRET = '备用钥匙藏在花盆下面'
const NARRATION = '丽奈把备用钥匙藏进花盆底下。'
const POST_SECRET = '切点之后才写下的秘密：备用钥匙在鞋柜夹层'

function readJson(path, fallback = null) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return fallback }
}

async function makeService(t) {
  const ctx = new Context()
  class Sessions extends Service {
    constructor(c) { super(c, 'sessions') }
    get() { return undefined }
    list() { return [] }
  }
  new Sessions(ctx)
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-gate1-p0-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const service = new RoleplayLabService(ctx, { dataDir, contextLifecycle: true }, () => ({ active: [] }))
  service.sessionPreset = () => ({ available: true, preset: 'roleplay-lab' })
  await service.start()
  mkdirSync(join(dataDir, 'cards'), { recursive: true })
  for (const card of CARDS) writeFileSync(join(dataDir, 'cards', `${card.id}.md`), `# 角色卡：${card.name}\n\n## 目标\n- 参与社团。\n`, 'utf8')
  service.reloadCards()
  return { service, dataDir }
}

function officialWrapper(service, storyId) {
  const bindings = new Map([['parent', { sessionId: 'parent', storyId }]])
  const rebuilt = []
  return {
    dataDir: service.dataDir,
    bindings,
    rebuilt,
    getBinding: id => bindings.get(id) ?? null,
    writeBinding: async (sessionId, storyIdToBind) => { bindings.set(sessionId, { sessionId, storyId: storyIdToBind }) },
    storyMeta: id => JSON.parse(readFileSync(join(service.storyDir(id), 'story.json'), 'utf8')),
    storyDir: id => service.storyDir(id),
    rebuildStoryKnowledge: async id => { rebuilt.push(id) },
    withStoryWrite: (id, work) => work(),
    withBindingWrite: work => work(),
  }
}

function parentAndChild() {
  const parentEvents = [
    { seq: 0, type: 'session/start' },
    { seq: 1, type: 'user/message' },
    { seq: 2, type: 'turn/start', data: { turn: 1 } },
    { seq: 4, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'before' }] } } },
    { seq: 8, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'after' }] } } },
  ]
  const childEvents = [...parentEvents.slice(0, 5), { seq: 5, type: 'session/end-seed', data: { inherited: true } }]
  return {
    parent: { session: { id: 'parent' }, events: parentEvents },
    child: { session: { id: 'child', isSeeded: true, parentSession: 'parent', createdAt: 1 }, inheritedEventCount: 5, events: childEvents },
  }
}

test('Gate1 集成：P0-1 旁白隔离、P0-2 切点恢复、P0-3 归档守卫在同一故事链上成立', async t => {
  const { service } = await makeService(t)
  const created = await service.createStory({
    title: 'Gate1 P0 集成', mode: 'formal', cardIds: CARDS.map(card => card.id), viewpointCardId: 'reina', stage2: { enabled: true },
  })
  const storyId = created.story?.id ?? created.id
  const dir = service.storyDir(storyId)
  await service.updateScene(storyId, { time: '夜', location: '社办', presence: { status: 'listed', names: CARDS.map(card => card.name) } })

  // P0-1：作者事实含秘密，真实 Turn 以旁白复述该秘密，turn 自身 secretFrom 为空。
  const authorWithSecret = service.appendAuthorEvent(storyId, {
    summary: `作者事实：${SECRET}（暂不告诉 B 角色）。`,
    facts: [{ proposition: SECRET }],
    knowledgeEffects: [
      { who: 'reina', proposition: SECRET, source: 'witnessed' },
      { who: 'kumiko', proposition: SECRET, source: 'told' },
    ],
    secretFrom: ['b'],
  })
  const narrationTurn = buildTurnEvent({
    storyId, sessionId: 's-gate1', turnSeq: 1, messageSeq: 1,
    assistantText: NARRATION, authorText: '', actors: ['reina'],
    scene: { time: '夜', location: '社办' }, stateVersion: 1, sceneVersion: 1,
  })
  const narrationEntry = appendEvent(dir, narrationTurn).entry
  const publicTurn = appendEvent(dir, {
    storyId, kind: 'turn', authority: 'prose', derivation: 'deterministic', turnId: 'turn-gate1-public',
    summary: '久美子整理会议记录。', authorScope: '', actors: [], facts: [], knowledgeEffects: [], secretFrom: [],
    evidence: { quote: '久美子整理会议记录。', authorChars: 0 },
  }).entry

  // 切点前的状态：P0-1 的受限旁白仍在同一故事链；另有切点前人物状态与渠道。
  await service.recordCharacterState(storyId, 'reina', {
    entries: [{ kind: 'knowledge', text: `切点前已知：${SECRET}`, evidence: [authorWithSecret.entry.id, narrationEntry.id] }],
  })
  const preCutChannel = await service.createChannel(storyId, { kind: 'chat', label: '切点前渠道', participants: ['reina', 'kumiko'] })
  assert.ok(preCutChannel.channel.id)

  // P0-3：归档后写入口统一拒绝，合法恢复后重新可用（此时尚无子分支，允许归档父故事）。
  await service.archiveStory(storyId, 'Gate1 P0 集成')
  await assert.rejects(service.recordCharacterState(storyId, 'reina', { entries: [{ kind: 'knowledge', text: '归档后写入', evidence: [authorWithSecret.entry.id] }] }), err => err.code === 'E_STORY_ARCHIVED')
  await assert.rejects(service.createChannel(storyId, { kind: 'chat', label: '归档后渠道', participants: ['reina', 'kumiko'] }), err => err.code === 'E_STORY_ARCHIVED')
  await assert.rejects(service.updateScene(storyId, { location: '归档后场景' }), err => err.code === 'E_STORY_ARCHIVED')
  await assert.rejects(service.recordChannelMessage(storyId, { eventId: authorWithSecret.entry.id, channelId: preCutChannel.channel.id, speakerId: 'reina', recipientIds: ['kumiko'], content: '归档后消息' }), err => err.code === 'E_STORY_ARCHIVED')
  const restoredParent = await service.restoreArchivedStory(storyId)
  assert.equal(restoredParent.restored, true)
  const afterRestore = await service.updateScene(storyId, { location: '恢复后的社办' })
  assert.equal(afterRestore.changed, true)

  const story = readJson(join(dir, 'story.json'))
  const world = readJson(join(dir, 'world.json'), { version: 0 })
  const ledger = readLedger(dir)
  const atState = {
    stateVersion: Number(story.stateVersion ?? 1),
    sceneVersion: Number(story.sceneVersion ?? 1),
    worldVersion: Number(world?.version ?? 0),
    ledgerSeq: ledger.lastSeq,
    inheritDigest: forkInheritDigest(dir, story),
  }
  const cutTurn = appendEvent(dir, {
    kind: 'turn', authority: 'prose', derivation: 'deterministic', turnId: 'turn-gate1-cut', summary: '切点回合',
    evidence: { sessionId: 'parent', messageSeq: 4, turnSeq: 5, atState },
  }).entry
  const snapshotA = await service.snapshotStory(storyId)

  // 切点后：新秘密、新人物状态、新渠道与新通讯消息。
  const postAuthor = service.appendAuthorEvent(storyId, { summary: `切点后作者事实：${POST_SECRET}。`, facts: [{ proposition: POST_SECRET }] })
  await service.recordCharacterState(storyId, 'reina', { entries: [{ kind: 'knowledge', text: POST_SECRET, evidence: [postAuthor.entry.id] }] })
  const postChannel = await service.createChannel(storyId, { kind: 'phone', label: '切点后渠道', participants: ['reina', 'kumiko'] })
  await service.recordChannelMessage(storyId, {
    eventId: cutTurn.id, channelId: postChannel.channel.id, speakerId: 'reina', recipientIds: ['kumiko'], content: '切点后通讯：明早见面',
  })
  const snapshotB = await service.snapshotStory(storyId)
  assert.notEqual(snapshotA, snapshotB)

  const selected = selectSnapshot(dir, atState, { cutoffLedgerSeq: cutTurn.seq })
  assert.equal(selected.status, 'selected', JSON.stringify(selected))
  assert.equal(selected.mode, 'digest')
  assert.equal(selected.name, snapshotA)

  // P0-2：真实 restore 路径。
  const wrapper = officialWrapper(service, storyId)
  const { parent, child } = parentAndChild()
  const restored = await restoreOfficialFork(wrapper, { parentSessionId: 'parent', childSessionId: 'child', atSeq: 4, parent, child })
  assert.equal(restored.status, 'restored', JSON.stringify(restored))
  assert.equal(restored.storyId, 'story-fork-child')
  const childDir = service.storyDir('story-fork-child')
  assert.equal(readJson(join(childDir, 'fork-restore.json')).snapshot, snapshotA)
  const childState = readFileSync(join(childDir, 'character-state.json'), 'utf8')
  assert.match(childState, /切点前已知/)
  assert.equal(childState.includes(POST_SECRET), false)
  const childChannels = readFileSync(join(childDir, 'channels.json'), 'utf8')
  assert.match(childChannels, /切点前渠道/)
  assert.equal(childChannels.includes('切点后渠道'), false)
  assert.equal(childChannels.includes('切点后通讯'), false)
  const childRows = readFileSync(join(childDir, 'ledger.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(childRows.some(row => row.id === postAuthor.entry.id), false)
  assert.equal(childRows.some(row => row.turnId === 'turn-gate1-cut'), true)

  // P0-1 在子线仍成立：B 的 consideration 不得读到旁白复述的秘密；知情者保留该知识。
  const captured = {}
  service.considerationCall = async (request, config, meta) => {
    captured[meta.characterId] = request
    return { ok: true, text: JSON.stringify({ characterId: meta.characterId, decision: 'none', reason: '集成测试不行动', evidence: [] }), provider: 'fake-provider', model: 'fake-model' }
  }
  const b = await service.considerCharacter('story-fork-child', { characterId: 'b' })
  assert.equal(b.ok, true)
  const bPrompt = JSON.stringify(captured.b)
  assert.equal(bPrompt.includes('备用钥匙'), false, '子线 B consideration 不得读取受限旁白')
  assert.equal(bPrompt.includes('花盆'), false)
  assert.equal(bPrompt.includes(NARRATION), false)
  assert.ok(captured.b.user.includes('久美子整理会议记录'), '普通公开旁白在子线仍应对 B 可见')
  const k = await service.considerCharacter('story-fork-child', { characterId: 'kumiko' })
  assert.equal(k.ok, true)
  assert.ok(captured.kumiko.user.includes('备用钥匙'), '子线知情者仍应保留该知识')

  // P0-3：子线保留同一归档守卫；归档父故事须先归档活跃子分支（来源保护）。
  await assert.rejects(service.archiveStory(storyId, 'Gate1 P0 集成'), /先归档活跃的子分支/)
  await service.archiveStory('story-fork-child', 'Gate1 P0 集成 · 分支')
  await assert.rejects(service.updateScene('story-fork-child', { location: '子线归档后场景' }), err => err.code === 'E_STORY_ARCHIVED')
  assert.equal((await service.restoreArchivedStory('story-fork-child')).restored, true)
  assert.equal((await service.updateScene('story-fork-child', { location: '子线恢复后场景' })).changed, true)
})
