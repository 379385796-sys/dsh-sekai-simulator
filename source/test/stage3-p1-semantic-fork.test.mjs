import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context, Service } from '@deepseek-ai/cordis'
import { RoleplayLabService } from '../index.js'
import { appendEvent, LEDGER_CORRUPT_CODE, readKnowledge, readLedger, rebuildKnowledge } from '../store.js'
import { appendPass, readPasses } from '../semantic/pass.js'
import { forkInheritDigest } from '../snapshot-identity.js'
import { restoreOfficialFork } from '../fork-restore.js'

const CARDS = [{ id: 'reina', name: '高坂丽奈' }, { id: 'kumiko', name: '黄前久美子' }]
const HEARD = '明早我在车站等你。'

async function makeService() {
  const ctx = new Context()
  class Sessions extends Service {
    constructor(c) { super(c, 'sessions') }
    get() { return undefined }
    list() { return [] }
  }
  new Sessions(ctx)
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-p1-semantic-fork-'))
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

function heardPass(dir, { storyId, event, batchId, proposition = HEARD }) {
  return appendPass(dir, {
    storyId, batchId, status: 'ran',
    window: { fromSeq: event.seq, toSeq: event.seq },
    decisions: {
      accepted: [{
        characterId: 'kumiko', speakerId: 'reina', speakerName: '高坂丽奈', proposition,
        start: 0, end: proposition.length, reception: 'full', recognizer: 'semantic-subagent/1', sourceTier: 'excerpt',
        textHash: event.evidence.textHash, eventId: event.id, eventSeq: event.seq, sceneVersion: 1, batchId,
      }],
      beliefs: [], undecided: [], rejected: [],
    },
    counts: { accepted: 1 },
  })
}

function writeCall(dir, batchId) {
  mkdirSync(join(dir, 'semantic-calls', batchId), { recursive: true })
  writeFileSync(join(dir, 'semantic-calls', batchId, 'prompt.json'), JSON.stringify({ batchId }), 'utf8')
}

function heardOf(payload) {
  return (payload?.perceptions ?? []).filter(item => item.via === 'heard')
}

function parentAndChild() {
  const parentEvents = [
    { seq: 0, type: 'session/start' }, { seq: 1, type: 'user/message' },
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
  return {
    dataDir: service.dataDir,
    bindings,
    getBinding: id => bindings.get(id) ?? null,
    writeBinding: async (sessionId, id) => { bindings.set(sessionId, { sessionId, storyId: id }) },
    storyMeta: id => JSON.parse(readFileSync(join(service.storyDir(id), 'story.json'), 'utf8')),
    storyDir: id => service.storyDir(id),
    rebuildStoryKnowledge: async () => {},
    withStoryWrite: (id, work) => work(),
    withBindingWrite: work => work(),
  }
}

test('P1-5a copyBranch carries semantic heard evidence <= cutoff, calls and material continuity; future passes stay out', async () => {
  const { service, dataDir } = await makeService()
  try {
    const created = await service.createStory({ title: 'P1-5 同刻分支', mode: 'formal', cardIds: CARDS.map(card => card.id), viewpointCardId: 'kumiko', stage2: { enabled: true } })
    const storyId = created.story?.id ?? created.id
    const dir = service.storyDir(storyId)
    const event = appendEvent(dir, {
      kind: 'turn', authority: 'prose', derivation: 'deterministic', turnId: 'turn-heard', actors: ['reina', 'kumiko'],
      summary: '丽奈在电话里告诉久美子明早见。',
      evidence: { quote: `高坂丽奈说：「${HEARD}」`, textHash: 'h-heard', textChars: 20, sessionId: 'parent', messageSeq: 1 },
    }).entry
    writeCall(dir, 'sp-cut')
    writeCall(dir, 'sp-future')
    heardPass(dir, { storyId, event, batchId: 'sp-cut' })
    // 切点之后的 pass：不得随分支复制；否则会把“未来听闻”带进子线。
    appendPass(dir, {
      storyId, batchId: 'sp-future', status: 'ran', window: { fromSeq: 99, toSeq: 99 },
      decisions: { accepted: [{ characterId: 'kumiko', speakerId: 'reina', speakerName: '高坂丽奈', proposition: '未来才发生的话。', textHash: 'h-future', eventId: 'e-099', eventSeq: 99, batchId: 'sp-future' }], beliefs: [], undecided: [], rejected: [] },
      counts: { accepted: 1 },
    })
    writeFileSync(join(dir, 'dynamic-cards.json'), JSON.stringify({ schema: 'sekai-dynamic-cards/1', cards: [{ id: 'dyn-reina', name: '丽奈动态卡', sha256: 'a'.repeat(64) }] }), 'utf8')
    writeFileSync(join(dir, 'material-receipts.json'), JSON.stringify({ schema: 'sekai-material-receipts/1', receipts: [{ documentId: 'doc-1', kind: 'body', adopted: true, sha256: 'b'.repeat(64) }] }), 'utf8')
    const parentBefore = heardOf(service.rebuildStoryKnowledge(storyId))
    assert.equal(parentBefore.length, 1)

    const child = await service.copyBranch(storyId, { title: 'heard 分支' })
    const childId = child.story.id
    const childDir = service.storyDir(childId)
    const childPasses = readPasses(childDir)
    assert.deepEqual(childPasses.map(pass => pass.batchId), ['sp-cut'], '子线只继承切点以内的 pass')
    assert.equal(existsSync(join(childDir, 'semantic-calls', 'sp-cut', 'prompt.json')), true)
    assert.equal(existsSync(join(childDir, 'semantic-calls', 'sp-future')), false, '未来批次审计不继承')
    assert.equal(readJson(join(childDir, 'dynamic-cards.json'))?.cards?.[0]?.id, 'dyn-reina')
    assert.equal(readJson(join(childDir, 'material-receipts.json'))?.receipts?.[0]?.documentId, 'doc-1')
    assert.deepEqual(child.story.branchPoint.semanticCarry, { status: 'written', kept: 1, droppedInvalid: 0, droppedFuture: 1, copiedCalls: 1 })
    const childHeard = heardOf(readKnowledge(childDir))
    assert.equal(childHeard.length, 1)
    assert.equal(childHeard[0].characterId, 'kumiko')
    assert.equal(childHeard[0].eventId, event.id)
    assert.equal(childHeard[0].proposition, HEARD)
    // 父线之后新增 pass 不回写子线。
    heardPass(dir, { storyId, event, batchId: 'sp-later' })
    assert.equal(readPasses(childDir).length, 1)
    assert.equal(heardOf(readKnowledge(childDir)).length, 1)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('P1-2 B1：历史 Fork 拒绝重复 seq 的 JSON 合法账本且不创建子目录', async () => {
  const { service, dataDir } = await makeService()
  try {
    const created = await service.createStory({ title: 'P1-2 历史 Fork 账本回归', mode: 'formal', cardIds: CARDS.map(card => card.id), viewpointCardId: 'kumiko', stage2: { enabled: true } })
    const storyId = created.story?.id ?? created.id
    const dir = service.storyDir(storyId)
    appendEvent(dir, { kind: 'author', summary: '切点前：丽奈准备联系久美子', authority: 'author' })
    const first = readLedger(dir).events[0]
    appendFileSync(join(dir, 'ledger.jsonl'), JSON.stringify({ ...first, id: 'e-duplicate-seq' }) + '\n', 'utf8')
    const wrapper = officialWrapper(service, storyId)
    const { parent, child } = parentAndChild()
    await assert.rejects(
      () => restoreOfficialFork(wrapper, { parentSessionId: 'parent', childSessionId: 'child', atSeq: 4, parent, child }),
      error => error.code === LEDGER_CORRUPT_CODE,
    )
    assert.equal(existsSync(service.storyDir('story-fork-child')), false, '账本不完整时不得创建历史分支目录')
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('P1-5b official historical restore carries only prefix semantic H and calls, never post-cutoff heard evidence', async () => {
  const { service, dataDir } = await makeService()
  try {
    const created = await service.createStory({ title: 'P1-5 历史分支', mode: 'formal', cardIds: CARDS.map(card => card.id), viewpointCardId: 'kumiko', stage2: { enabled: true } })
    const storyId = created.story?.id ?? created.id
    const dir = service.storyDir(storyId)
    appendEvent(dir, { kind: 'author', summary: '切点前：丽奈准备联系久美子', authority: 'author' })
    const story = readJson(join(dir, 'story.json'))
    const world = readJson(join(dir, 'world.json'), { version: 0 })
    const before = readLedger(dir).lastSeq
    const atState = { stateVersion: Number(story.stateVersion ?? 1), sceneVersion: Number(story.sceneVersion ?? 1), worldVersion: Number(world?.version ?? 0), ledgerSeq: before, inheritDigest: forkInheritDigest(dir, story) }
    const cutTurn = appendEvent(dir, {
      kind: 'turn', authority: 'prose', derivation: 'deterministic', turnId: 'turn-cut', actors: ['reina', 'kumiko'], summary: '切点回合：丽奈约久美子明早见。',
      evidence: { sessionId: 'parent', messageSeq: 4, turnSeq: 1, atState, quote: `高坂丽奈说：「${HEARD}」`, textHash: 'h-cut', textChars: 20 },
    }).entry
    const snapshotA = await service.snapshotStory(storyId)
    // 切点 pass 在快照之后才写入：仍应被父线历史前缀证明并复制。
    writeCall(dir, 'sp-cut'); writeCall(dir, 'sp-future')
    heardPass(dir, { storyId, event: cutTurn, batchId: 'sp-cut' })
    const postTurn = appendEvent(dir, {
      kind: 'turn', authority: 'prose', derivation: 'deterministic', turnId: 'turn-post', actors: ['reina'], summary: '切点之后：丽奈改变主意。',
      evidence: { sessionId: 'parent', messageSeq: 5, turnSeq: 2, quote: '丽奈说：「计划取消。」', textHash: 'h-post', textChars: 8 },
    }).entry
    heardPass(dir, { storyId, event: postTurn, batchId: 'sp-future', proposition: '计划取消。' })

    const wrapper = officialWrapper(service, storyId)
    const { parent, child } = parentAndChild()
    const result = await restoreOfficialFork(wrapper, { parentSessionId: 'parent', childSessionId: 'child', atSeq: 4, parent, child })
    assert.equal(result.status, 'restored', JSON.stringify(result))
    const childDir = service.storyDir('story-fork-child')
    const marker = readJson(join(childDir, 'fork-restore.json'))
    assert.equal(marker.snapshot, snapshotA)
    assert.deepEqual(marker.semanticCarry, { status: 'written', kept: 1, droppedInvalid: 0, droppedFuture: 1, copiedCalls: 1 })
    const childPasses = readPasses(childDir)
    assert.deepEqual(childPasses.map(pass => pass.batchId), ['sp-cut'])
    assert.equal(existsSync(join(childDir, 'semantic-calls', 'sp-cut', 'prompt.json')), true)
    assert.equal(existsSync(join(childDir, 'semantic-calls', 'sp-future')), false)
    const childLedger = readFileSync(join(childDir, 'ledger.jsonl'), 'utf8')
    assert.equal(childLedger.includes(postTurn.id), false, '历史前缀不包含切点后事件')
    const payload = rebuildKnowledge(childDir, { cards: CARDS })
    const childHeard = heardOf(payload)
    assert.equal(childHeard.length, 1)
    assert.equal(childHeard[0].characterId, 'kumiko')
    assert.equal(childHeard[0].eventId, cutTurn.id)
    assert.equal(childHeard[0].proposition, HEARD)
    assert.equal(payload.diagnostics.some(item => item.reason === 'semantic-source-inactive'), false)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})
