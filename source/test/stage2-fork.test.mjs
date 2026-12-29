import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context, Service } from '@deepseek-ai/cordis'
import { RoleplayLabService } from '../index.js'
import { addEntry, emptyCharacterState, ensureCharacter, loadCharacterState, saveCharacterState } from '../stage2/character-state.js'

const CARDS = [
  { id: 'reina', name: '高坂丽奈', goal: '确认自己真正想走的路。' },
  { id: 'kumiko', name: '黄前久美子', goal: '把社团事务处理妥当。' },
]
const CARD_RAW = '# 角色卡：高坂丽奈\n\n## 目标\n- 确认自己真正想走的路。\n'

async function makeService() {
  const ctx = new Context()
  class Sessions extends Service {
    constructor(c) { super(c, 'sessions') }
    get() { return undefined }
    list() { return [] }
  }
  new Sessions(ctx)
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-stage2-fork-'))
  const service = new RoleplayLabService(ctx, { dataDir, contextLifecycle: true }, () => ({ active: [] }))
  service.sessionPreset = () => ({ available: true, preset: 'roleplay-lab' })
  await service.start()
  mkdirSync(join(dataDir, 'cards'), { recursive: true })
  for (const card of CARDS) {
    writeFileSync(join(dataDir, 'cards', `${card.id}.md`), `# 角色卡：${card.name}\n\n## 目标\n- ${card.goal}\n`, 'utf8')
  }
  service.reloadCards()
  return { service, dataDir }
}

function writeState(service, storyId, text) {
  const dir = service.storyDir(storyId)
  let state = emptyCharacterState({ storyId, branchId: storyId, generation: 0 })
  state = ensureCharacter(state, { cardId: 'reina', name: '高坂丽奈', cardRaw: CARD_RAW })
  state = addEntry(state, 'reina', {
    kind: 'experience', text,
    evidence: ['evt-fork-1'],
    source: 'character-view',
  })
  saveCharacterState(dir, state, { expectedRevision: 0 })
  return state
}

test('T8 同刻分支复制状态但隔离 generation/branchId；父线后续写入不污染子分支', async () => {
  const { service } = await makeService()
  const created = await service.createStory({
    title: 'Fork 隔离', mode: 'formal', cardIds: ['reina', 'kumiko'], viewpointCardId: 'kumiko',
    stage2: { enabled: true },
  })
  const storyId = created.story?.id ?? created.id
  writeState(service, storyId, '丽奈在教室等久美子。')
  const child = await service.copyBranch(storyId, { title: '分支' })
  const childId = child.story?.id ?? child.id
  const childDir = service.storyDir(childId)
  const childStory = service.getStory(childId).story
  assert.equal(childStory.generation, 1)
  assert.equal(childStory.branchId, childId)
  assert.equal(Number.isInteger(childStory.cutoffSeq), true)
  const childState = loadCharacterState(childDir)
  assert.equal(childState.branchId, childId)
  assert.equal(childState.generation, 1)
  assert.equal(childState.characters.reina.dynamic.experiences[0].text, '丽奈在教室等久美子。')

  // 父分支继续写入：子分支的状态文件与 generation 不应改变。
  const childRevisionBefore = loadCharacterState(childDir).revision
  const parentDir = service.storyDir(storyId)
  const parentState = loadCharacterState(parentDir)
  const parentNext = addEntry(parentState, 'reina', {
    kind: 'experience', text: '父线后来发生的事。',
    evidence: ['evt-fork-2'],
    source: 'character-view',
  })
  saveCharacterState(parentDir, parentNext, { expectedRevision: parentState.revision })
  const childAgain = loadCharacterState(childDir)
  assert.equal(childAgain.revision, childRevisionBefore)
  assert.equal(childAgain.characters.reina.dynamic.experiences.length, 1)
  assert.equal(service.getStory(childId).story.generation, 1)
})

test('T8 原生历史 Fork 使用新 generation/cutoff，不复制父线最新人物状态档案', async () => {
  const { service } = await makeService()
  const created = await service.createStory({
    title: '原生 Fork 隔离', mode: 'formal', cardIds: ['reina', 'kumiko'], viewpointCardId: 'kumiko',
    stage2: { enabled: true },
  })
  const storyId = created.story?.id ?? created.id
  writeState(service, storyId, '父线当前状态。')
  const childId = await service.createNativeForkStory({
    parentStoryId: storyId,
    parentSessionId: 'parent-session',
    childSessionId: 'child-session',
    intentId: 'intent-fork-1',
    atSeq: 12,
    ledgerWatermarkAtFork: 7,
    inheritedEventCount: 5,
    seedLength: 5,
  })
  const child = service.getStory(childId).story
  assert.equal(child.generation, 1)
  assert.equal(child.cutoffSeq, 7)
  assert.equal(child.branchId, childId)
  assert.equal(child.stage2.enabled, true)
  assert.equal(child.stage2.residency.characters.reina, undefined)
  // 原生历史 Fork 不继承父线最新状态文件；需要时只能从切点证据/快照重建。
  assert.equal(existsSync(join(service.storyDir(childId), 'character-state.json')), false)
  const parentState = readFileSync(join(service.storyDir(storyId), 'character-state.json'), 'utf8')
  assert.match(parentState, /父线当前状态/)
})

test('默认 Stage 2：未写 stage2 元数据的故事在分支与原生 Fork 中仍默认启用，generation 正确推进', async () => {
  const { service } = await makeService()
  const created = await service.createStory({
    title: '无 stage2 元数据', mode: 'formal', cardIds: ['reina', 'kumiko'], viewpointCardId: 'kumiko',
    stage2: { enabled: false },
  })
  const storyId = created.story?.id ?? created.id
  // 模拟 Stage 2 成为默认系统之前创建的旧 story.json：没有 stage2 键。
  const storyPath = join(service.storyDir(storyId), 'story.json')
  const raw = JSON.parse(readFileSync(storyPath, 'utf8'))
  delete raw.stage2
  writeFileSync(storyPath, JSON.stringify(raw, null, 2), 'utf8')

  const copied = await service.copyBranch(storyId, { title: '默认分支' })
  const copiedStory = service.getStory(copied.story?.id ?? copied.id).story
  assert.equal(copiedStory.stage2?.enabled, true)
  assert.equal(copiedStory.stage2?.generation, 1)
  assert.equal(copiedStory.stage2?.schemaVersion, 2)

  const childId = await service.createNativeForkStory({
    parentStoryId: storyId,
    parentSessionId: 'parent-default-session',
    childSessionId: 'child-default-session',
    intentId: 'intent-default-fork',
    atSeq: 6,
    ledgerWatermarkAtFork: 4,
    inheritedEventCount: 3,
    seedLength: 3,
  })
  const child = service.getStory(childId).story
  assert.equal(child.stage2?.enabled, true)
  assert.equal(child.stage2?.generation, 1)
  assert.equal(child.stage2?.cutoffSeq, 4)
})
