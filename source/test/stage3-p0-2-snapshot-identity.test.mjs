import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context, Service } from '@deepseek-ai/cordis'
import { RoleplayLabService } from '../index.js'
import { buildSceneAnchor, communicationHash } from '../communication.js'
import { appendEvent, readLedger } from '../store.js'
import { findSnapshot, restoreOfficialFork } from '../fork-restore.js'
import { forkInheritDigest, selectSnapshot, snapshotMissingCode, writeSnapshotManifest } from '../snapshot-identity.js'

const CARDS = [{ id: 'reina', name: '高坂丽奈' }, { id: 'kumiko', name: '黄前久美子' }]

async function makeService() {
  const ctx = new Context()
  class Sessions extends Service { constructor(c) { super(c, 'sessions') } get() { return undefined } list() { return [] } }
  new Sessions(ctx)
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-p0-2-'))
  const service = new RoleplayLabService(ctx, { dataDir, contextLifecycle: true }, () => ({ active: [] }))
  service.sessionPreset = () => ({ available: true, preset: 'roleplay-lab' })
  await service.start()
  mkdirSync(join(dataDir, 'cards'), { recursive: true })
  for (const card of CARDS) writeFileSync(join(dataDir, 'cards', `${card.id}.md`), `# 角色卡：${card.name}\n\n## 目标\n- 测试。\n`, 'utf8')
  service.reloadCards()
  return { service, dataDir }
}

function readJson(path, fallback = null) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return fallback }
}

async function makeAmbiguousHistory() {
  const { service, dataDir } = await makeService()
  const created = await service.createStory({ title: 'P0-2 同版本快照', mode: 'formal', cardIds: CARDS.map(card => card.id), viewpointCardId: 'kumiko', stage2: { enabled: true } })
  const storyId = created.story?.id ?? created.id
  const dir = service.storyDir(storyId)
  const author = appendEvent(dir, { kind: 'author', summary: '切点前：丽奈准备联系久美子', authority: 'author' }).entry
  await service.recordCharacterState(storyId, 'reina', { entries: [{ kind: 'intention', text: '切点时的意图：先观察久美子的反应', evidence: [author.id] }] })
  await service.createChannel(storyId, { kind: 'chat', label: '切点前渠道', participants: ['reina', 'kumiko'] })
  const story = JSON.parse(readFileSync(join(dir, 'story.json'), 'utf8'))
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
    kind: 'turn', authority: 'prose', derivation: 'deterministic', turnId: 'turn-cut', summary: '切点回合', evidence: { sessionId: 'parent', messageSeq: 4, turnSeq: 5, atState },
  }).entry
  assert.equal(cutTurn.evidence.atState.ledgerSeq, ledger.lastSeq, 'atState ledgerSeq is the ledger position before the turn is appended')
  const snapshotA = await service.snapshotStory(storyId)
  const postAuthor = appendEvent(dir, { kind: 'author', summary: '切点后：备用钥匙藏在花盆下', authority: 'author' }).entry
  await service.recordCharacterState(storyId, 'reina', { entries: [{ kind: 'knowledge', text: '切点之后才写入的秘密：备用钥匙藏在花盆下', evidence: [postAuthor.id] }] })
  const postChannel = await service.createChannel(storyId, { kind: 'phone', label: '切点后渠道', participants: ['reina', 'kumiko'] })
  await service.recordChannelMessage(storyId, { eventId: cutTurn.id, channelId: postChannel.channel.id, speakerId: 'reina', recipientIds: ['kumiko'], content: '切点之后才发送的通讯：明早见面' })
  const snapshotB = await service.snapshotStory(storyId)
  assert.notEqual(snapshotA, snapshotB)
  return { service, dataDir, storyId, dir, atState, cutTurn, snapshotA, snapshotB, postAuthor }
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

function officialWrapper(service, storyId) {
  const bindings = new Map([['parent', { sessionId: 'parent', storyId }]])
  const rebuilt = []
  return {
    dataDir: service.dataDir,
    bindings,
    rebuilt,
    getBinding: id => bindings.get(id) ?? null,
    writeBinding: async (sessionId, storyId) => { bindings.set(sessionId, { sessionId, storyId }) },
    storyMeta: id => JSON.parse(readFileSync(join(service.storyDir(id), 'story.json'), 'utf8')),
    storyDir: id => service.storyDir(id),
    rebuildStoryKnowledge: async id => { rebuilt.push(id) },
    withStoryWrite: (id, work) => work(),
    withBindingWrite: work => work(),
  }
}

test('P0-2a same-version digest selection picks the cut snapshot, not the later snapshot with future secret/channel', async () => {
  const fixture = await makeAmbiguousHistory()
  try {
    const { dir, atState, cutTurn, snapshotA, snapshotB } = fixture
    const manifestA = readJson(join(dir, 'snapshots', snapshotA, 'snapshot.json'))
    const manifestB = readJson(join(dir, 'snapshots', snapshotB, 'snapshot.json'))
    assert.equal(manifestA.inheritDigest, atState.inheritDigest)
    assert.notEqual(manifestB.inheritDigest, atState.inheritDigest)
    assert.ok(manifestB.ledgerSeq > manifestA.ledgerSeq)
    const selected = selectSnapshot(dir, atState, { cutoffLedgerSeq: cutTurn.seq })
    assert.equal(selected.status, 'selected')
    assert.equal(selected.mode, 'digest')
    assert.equal(selected.name, snapshotA)
    assert.equal(selected.snapshot, join(dir, 'snapshots', snapshotA))
    assert.equal(findSnapshot(dir, atState, { cutoffLedgerSeq: cutTurn.seq }), join(dir, 'snapshots', snapshotA))
    const legacy = selectSnapshot(dir, { stateVersion: atState.stateVersion, sceneVersion: atState.sceneVersion, worldVersion: atState.worldVersion }, { cutoffLedgerSeq: cutTurn.seq })
    assert.equal(legacy.status, 'none')
    assert.equal(legacy.reason, 'ambiguous')
    assert.equal(findSnapshot(dir, { stateVersion: atState.stateVersion, sceneVersion: atState.sceneVersion }), null)
    const mismatched = selectSnapshot(dir, { ...atState, inheritDigest: '0'.repeat(64) }, { cutoffLedgerSeq: cutTurn.seq })
    assert.equal(mismatched.status, 'none')
    assert.equal(mismatched.reason, 'identity-mismatch')
  } finally {
    rmSync(fixture.dataDir, { recursive: true, force: true })
  }
})

test('P0-2b real restore copies the cut snapshot and excludes post-cutoff character state, channel, message and author event', async () => {
  const fixture = await makeAmbiguousHistory()
  try {
    const { service, storyId, atState, cutTurn, snapshotA, postAuthor } = fixture
    const wrapper = officialWrapper(service, storyId)
    const { parent, child } = parentAndChild()
    const input = { parentSessionId: 'parent', childSessionId: 'child', atSeq: 4, parent, child }
    const result = await restoreOfficialFork(wrapper, input)
    assert.equal(result.status, 'restored', JSON.stringify(result))
    assert.equal(result.storyId, 'story-fork-child')
    assert.equal(wrapper.bindings.get('child').storyId, 'story-fork-child')
    const childDir = service.storyDir('story-fork-child')
    const marker = readJson(join(childDir, 'fork-restore.json'))
    assert.equal(marker.snapshot, snapshotA)
    assert.equal(marker.evidence.atState.inheritDigest, atState.inheritDigest)
    const childState = readFileSync(join(childDir, 'character-state.json'), 'utf8')
    assert.match(childState, /切点时的意图/)
    assert.equal(childState.includes('切点之后才写入的秘密'), false)
    const childChannels = readFileSync(join(childDir, 'channels.json'), 'utf8')
    assert.match(childChannels, /切点前渠道/)
    assert.equal(childChannels.includes('切点后渠道'), false)
    assert.equal(childChannels.includes('切点之后才发送的通讯'), false)
    const ledgerRows = readFileSync(join(childDir, 'ledger.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
    assert.deepEqual(ledgerRows.map(row => row.turnId).filter(Boolean), ['turn-cut'])
    assert.equal(ledgerRows.some(row => row.id === postAuthor.id), false)
    assert.equal(ledgerRows.length, cutTurn.seq)
    assert.equal(readFileSync(join(fixture.dir, 'character-state.json'), 'utf8').includes('切点之后才写入的秘密'), true)
  } finally {
    rmSync(fixture.dataDir, { recursive: true, force: true })
  }
})

test('P0-2e a story with sealed opening materials still matches and restores its cut snapshot', async () => {
  const ctx = new Context()
  class Sessions extends Service { constructor(c) { super(c, 'sessions') } get() { return undefined } list() { return [] } }
  new Sessions(ctx)
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-p0-2-opening-'))
  const service = new RoleplayLabService(ctx, { dataDir, contextLifecycle: true, ruleIntegrity: 'production-r3' }, () => ({ active: [] }))
  service.sessionPreset = () => ({ available: true, preset: 'roleplay-lab' })
  try {
    await service.start()
    service.deployDefaultRules()
    const opening = { continuation: '', rawPrompt: '开局资料：雪夜里两人约定明早见面。', sections: {}, files: [], settings: {}, attachments: [] }
    const created = await service.createStory({ title: 'P0-2 开局资料', mode: 'pure', opening })
    const storyId = created.story?.id ?? created.id
    const dir = service.storyDir(storyId)
    const openingPath = join(dir, 'opening-materials.json')
    assert.ok(existsSync(openingPath), 'createStory with opening seals opening-materials.json')
    const openingBytes = readFileSync(openingPath)
    const story = readJson(join(dir, 'story.json'))
    assert.equal(typeof story.openingHash, 'string')
    appendEvent(dir, { kind: 'author', summary: '切点前：开局资料已给定', authority: 'author' })
    const ledger = readLedger(dir)
    const world = readJson(join(dir, 'world.json'), { version: 0 })
    const atState = {
      stateVersion: Number(story.stateVersion ?? 1),
      sceneVersion: Number(story.sceneVersion ?? 1),
      worldVersion: Number(world?.version ?? 0),
      ledgerSeq: ledger.lastSeq,
      inheritDigest: forkInheritDigest(dir, story),
    }
    const cutTurn = appendEvent(dir, {
      kind: 'turn', authority: 'prose', derivation: 'deterministic', turnId: 'turn-cut-opening', summary: '切点回合', evidence: { sessionId: 'parent', messageSeq: 4, turnSeq: 1, atState },
    }).entry
    const snapshotA = await service.snapshotStory(storyId)
    const snapshotDir = join(dir, 'snapshots', snapshotA)
    // 历史快照有意不保存开局资料（B2-023）；摘要不能因此把正常开局故事判为身份不符。
    assert.equal(existsSync(join(snapshotDir, 'opening-materials.json')), false)
    const manifest = readJson(join(snapshotDir, 'snapshot.json'))
    assert.equal(manifest.inheritDigest, atState.inheritDigest)
    const selected = selectSnapshot(dir, atState, { cutoffLedgerSeq: cutTurn.seq })
    assert.equal(selected.status, 'selected', JSON.stringify(selected))
    assert.equal(selected.mode, 'digest')
    assert.equal(selected.name, snapshotA)
    const wrapper = officialWrapper(service, storyId)
    const { parent, child } = parentAndChild()
    const result = await restoreOfficialFork(wrapper, { parentSessionId: 'parent', childSessionId: 'child', atSeq: 4, parent, child })
    assert.equal(result.status, 'restored', JSON.stringify(result))
    const childDir = service.storyDir('story-fork-child')
    assert.deepEqual(readFileSync(join(childDir, 'opening-materials.json')), openingBytes)
    assert.equal(readJson(join(childDir, 'story.json')).openingHash, story.openingHash)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('P0-2c ambiguous legacy cut requires confirmation and never binds a child or silently chooses the later snapshot', async () => {
  const fixture = await makeAmbiguousHistory()
  try {
    const { service, storyId } = fixture
    const wrapper = officialWrapper(service, storyId)
    const { parent, child } = parentAndChild()
    // 模拟历史轮次：atState 没有内容摘要。
    const original = readFileSync(join(fixture.dir, 'ledger.jsonl'), 'utf8')
    const rows = original.trim().split('\n').map(JSON.parse)
    const turnRow = rows.find(row => row.turnId === 'turn-cut')
    delete turnRow.evidence.atState.inheritDigest
    writeFileSync(join(fixture.dir, 'ledger.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n')
    const result = await restoreOfficialFork(wrapper, { parentSessionId: 'parent', childSessionId: 'child', atSeq: 4, parent, child })
    assert.equal(result.status, 'confirmation-required')
    assert.ok(result.missing.includes('snapshot-ambiguous'))
    assert.equal(result.snapshotReason, 'ambiguous')
    assert.equal(wrapper.bindings.has('child'), false)
    assert.equal(existsSync(join(service.storyDir('story-fork-child'), 'state.md')), false)
  } finally {
    rmSync(fixture.dataDir, { recursive: true, force: true })
  }
})

test('P0-2f a unique legacy snapshot without manifest is not auto-selected; it requires confirmation', () => {
  const root = mkdtempSync(join(tmpdir(), 'sekai-p0-2-legacy-'))
  try {
    const dir = join(root, 'story')
    const snapDir = join(dir, 'snapshots', 'rev-001')
    mkdirSync(snapDir, { recursive: true })
    writeFileSync(join(snapDir, 'story.json'), JSON.stringify({ id: 'story', mode: 'formal', cardIds: ['reina'], stateVersion: 2, sceneVersion: 3 }))
    writeFileSync(join(snapDir, 'state.md'), 'SNAPSHOT STATE')
    writeFileSync(join(snapDir, 'scene.json'), JSON.stringify({ location: 'whatever' }))
    const atState = { stateVersion: 2, sceneVersion: 3 }
    const selection = selectSnapshot(dir, atState, { cutoffLedgerSeq: 1 })
    assert.equal(selection.status, 'none', '无清单唯一旧快照不得被静默当切点')
    assert.equal(selection.reason, 'legacy-unverified')
    assert.equal(snapshotMissingCode(selection.reason), 'snapshot-identity-unverified')
    assert.equal(findSnapshot(dir, atState, { cutoffLedgerSeq: 1 }), null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('P0-2d manifest/content mismatch is rejected rather than falling back to a same-version snapshot', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sekai-p0-2-unit-'))
  try {
    const dir = join(root, 'story')
    const snapshots = join(dir, 'snapshots')
    const writeSnap = (name, story, state, scene, ledgerSeq) => {
      const snapDir = join(snapshots, name)
      mkdirSync(snapDir, { recursive: true })
      writeFileSync(join(snapDir, 'story.json'), JSON.stringify(story))
      writeFileSync(join(snapDir, 'state.md'), state)
      writeFileSync(join(snapDir, 'scene.json'), JSON.stringify(scene))
      writeFileSync(join(snapDir, 'world.json'), JSON.stringify({ version: 1 }))
      writeSnapshotManifest(snapDir, { name, story, ledgerSeq })
      return snapDir
    }
    const story = { id: 'story', mode: 'formal', cardIds: ['reina'], stateVersion: 2, sceneVersion: 3 }
    const a = writeSnap('rev-001-a', story, 'STATE-A', { location: 'A' }, 5)
    const digestA = forkInheritDigest(a, story)
    const manifest = readJson(join(a, 'snapshot.json'))
    assert.equal(manifest.inheritDigest, digestA)
    const atState = { stateVersion: 2, sceneVersion: 3, worldVersion: 1, inheritDigest: digestA }
    assert.equal(selectSnapshot(dir, atState, { cutoffLedgerSeq: 5 }).status, 'selected')
    // 修改快照内容但保留旧清单：重算摘要不一致，不能作为该切点快照。
    writeFileSync(join(a, 'state.md'), 'TAMPERED STATE')
    const tampered = selectSnapshot(dir, atState, { cutoffLedgerSeq: 5 })
    assert.equal(tampered.status, 'none')
    assert.equal(tampered.reason, 'identity-mismatch')
    // 清单损坏也不能静默退化。
    writeFileSync(join(a, 'snapshot.json'), '{not-json')
    assert.equal(selectSnapshot(dir, { ...atState, inheritDigest: undefined }, { cutoffLedgerSeq: 5 }).reason, 'manifest-invalid')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('P0-2g recordTurn records the generation-time digest even when a channel is written during generation', async () => {
  const { service, dataDir } = await makeService()
  try {
    const created = await service.createStory({ title: 'P0-2 生成期状态', mode: 'formal', cardIds: CARDS.map(card => card.id), viewpointCardId: 'kumiko', stage2: { enabled: true } })
    const storyId = created.story?.id ?? created.id
    const dir = service.storyDir(storyId)
    const story = readJson(join(dir, 'story.json'))
    const scene = readJson(join(dir, 'scene.json'), { time: '夜', location: '社办', light: '灯光', sound: '安静', present: ['kumiko'] })
    const ledger = readLedger(dir)
    const world = readJson(join(dir, 'world.json'), { version: 0 })
    const sceneText = '场景文本：夜，社办，生成期'
    const content = `上下文\n${sceneText}`
    const message = { id: 'req-p0-2g', role: 'user', content: [{ type: 'text', text: content }], source: { kind: 'roleplay-lab/context', sessionId: 'sess-p0-2g', storyId, textHash: communicationHash(content), version: 1 } }
    const cards = service.castOf(story).map(id => ({ id, name: service.storyCards(story).get(id)?.name ?? id, sha256: service.storyCards(story).get(id)?.sha256 ?? '' }))
    const generationDigest = forkInheritDigest(dir, story)
    const request = {
      version: 'ctv2-directed/1', storyId, sessionId: 'sess-p0-2g', turn: 1, nativeSeq: 2,
      ledgerSeq: ledger.lastSeq, stateVersion: story.stateVersion, sceneVersion: story.sceneVersion,
      inheritDigest: generationDigest, worldVersion: world.version,
      scene: JSON.parse(JSON.stringify(scene)), sceneText, sceneHash: communicationHash(sceneText),
      sceneAnchor: buildSceneAnchor(scene), cards, aliases: story.authorControl?.aliases ?? [], rulesHash: null,
      requestMessage: { id: message.id, source: message.source, text: content },
    }
    const assistantText = '久美子合上笔记本，窗外的夜色沉了下来。'
    const events = [
      { seq: 1, type: 'turn/start', data: { turn: 1 } },
      { seq: 2, type: 'user/message', data: message },
      { seq: 4, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: assistantText }] } } },
      { seq: 6, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    service.communicationRequests = new Map([['sess-p0-2g', request]])
    service.evidenceSessions = new Map([['sess-p0-2g', new WeakRef({ snapshotEvents: () => events })]])
    // 生成期间发生非版本号/非账本写入：渠道内容进入内容摘要，但请求的生成期身份不应被完成时重算覆盖。
    await service.createChannel(storyId, { kind: 'chat', label: '生成期渠道', participants: ['reina', 'kumiko'] })
    const result = service.recordTurn(storyId, { sessionId: 'sess-p0-2g', messageSeq: 4, turnSeq: 6, assistantText })
    const entry = result.entry
    assert.ok(['bound', 'review'].includes(entry.evidence.communication.status), JSON.stringify(entry.evidence.communication))
    assert.equal(entry.evidence.atState.ledgerSeq, ledger.lastSeq, 'atState 使用生成请求的 ledgerSeq')
    assert.equal(entry.evidence.atState.inheritDigest, generationDigest, 'atState 使用生成请求的内容摘要，而非完成时摘要')
    assert.equal(entry.evidence.atState.worldVersion, world.version)
    const snapshotName = await service.snapshotStory(storyId)
    const manifest = readJson(join(dir, 'snapshots', snapshotName, 'snapshot.json'))
    assert.notEqual(manifest.inheritDigest, generationDigest, '生成期渠道写入应改变完成后的快照摘要')
    const selected = selectSnapshot(dir, entry.evidence.atState, { cutoffLedgerSeq: entry.seq })
    assert.equal(selected.status, 'none', '完成期摘要不同的快照不得按旧切点静默选中')
    assert.equal(selected.reason, 'identity-mismatch')
    // 反证：若完成时才重算摘要，同一快照会被错误视为该切点身份。
    assert.equal(selectSnapshot(dir, { ...entry.evidence.atState, inheritDigest: manifest.inheritDigest }, { cutoffLedgerSeq: entry.seq }).status, 'selected')
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})
