import { seedBinding } from './fixtures/seed-binding.mjs'
/**
 * M10-4 · 前置剧情（定向，零 Provider）。
 *
 * 只验证装配与持久化边界，不验证模型是否照做：
 *   1. 创建时随故事落盘，首轮装配即可读到；
 *   2. 与 state 分块、分版本、分哈希，不并入状态原文；
 *   3. 保存后重新读取不丢失，重复提交不产生新版本；
 *   4. 清空是显式操作，清空后整块不注入；
 *   5. 故事之间严格隔离，分支复制、原故事不受影响；
 *   6. 注入顺序在 state 之后、世界常识之前；帧 revisions 记录 prologue 版本与哈希；
 *   7. 前置剧情不会被写成会话消息（装配只产生一个上下文帧）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { Context, Service } from '@deepseek-ai/cordis'
import { RoleplayLabService } from '../index.js'
import { prepareContext } from '../context-lifecycle.js'

const sha = s => createHash('sha256').update(s).digest('hex')
const cards = [
  { id: 'anna', name: '八奈见杏菜', goal: '把社团活动室的零食账算清楚。' },
  { id: 'lemon', name: '烧盐柠檬', goal: '在下次比赛前把状态找回来。' },
]
const CARD_TEXT = card => `# 角色卡：${card.name}\n\n## 目标\n- ${card.goal}\n`

async function makeService() {
  const ctx = new Context()
  class Sessions extends Service {
    constructor(c) { super(c, 'sessions') }
    get() { return undefined }
    list() { return [] }
  }
  new Sessions(ctx)
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-m10-4-'))
  const service = new RoleplayLabService(ctx, { dataDir, contextLifecycle: true }, () => ({ active: [] }))
  service.sessionPreset = () => ({ available: true, preset: 'roleplay-lab' })
  await service.start()
  mkdirSync(join(dataDir, 'cards'), { recursive: true })
  for (const card of cards) writeFileSync(join(dataDir, 'cards', `${card.id}.md`), CARD_TEXT(card), 'utf8')
  service.reloadCards()
  return { service, dataDir }
}

const PROLOGUE = '升上二年级的那一周，文艺部把旧活动室让给了美术部。\n杏菜答应替柠檬保管那本写满比赛记录的笔记本，但一直没有告诉她。'
const storyPath = (dataDir, storyId, file) => join(dataDir, 'stories', storyId, file)

async function create(service, prologue = PROLOGUE) {
  const created = await service.createStory({
    title: 'M10-4 前置剧情', mode: 'formal',
    cardIds: cards.map(card => card.id), viewpointCardId: 'anna', prologue,
  })
  return created.story.id
}

test('P1 创建时落盘，首轮装配即可读到；与 state 分块、分版本', async () => {
  const { service, dataDir } = await makeService()
  const storyId = await create(service)
  const view = service.prologueView(storyId)
  assert.equal(view.text, PROLOGUE)
  assert.equal(view.version, 1)
  assert.equal(view.chars, PROLOGUE.length)
  assert.equal(view.sha256, sha(PROLOGUE))
  assert.ok(existsSync(storyPath(dataDir, storyId, 'prologue.md')))

  const parts = service.promptPartsForStory(storyId, {})
  assert.ok(parts.prologue.startsWith('【前置剧情：'))
  assert.ok(parts.prologue.includes(PROLOGUE))
  assert.ok(!parts.state.includes(PROLOGUE), '前置剧情不得并入 state 原文')
  assert.equal(parts.meta.prologueVersion, 1)
  assert.equal(parts.meta.prologueChars, PROLOGUE.length)
  assert.equal(parts.meta.prologueHash, sha(PROLOGUE))

  // 顺序：state 在 prologue 之前；prologue 在世界常识之前。
  const frame = prepareContext('session-p1', parts)
  const text = frame.content[0].text
  assert.ok(text.indexOf('【状态：') < text.indexOf('【前置剧情：'))
  assert.ok(text.indexOf('【前置剧情：') < text.indexOf('【世界常识') || !text.includes('【世界常识'))
  assert.equal(text.split('【前置剧情：').length, 2, '同一帧内只出现一次')
})

test('P2 保存后重新读取不丢失；重复提交不产生新版本', async () => {
  const { service } = await makeService()
  const storyId = await create(service, '')
  assert.equal(service.prologueView(storyId).version, 0)

  const saved = await service.updatePrologue(storyId, PROLOGUE)
  assert.equal(saved.changed, true)
  assert.equal(saved.prologue.version, 1)
  assert.equal(service.prologueView(storyId).text, PROLOGUE)

  const again = await service.updatePrologue(storyId, PROLOGUE)
  assert.equal(again.changed, false)
  assert.equal(again.prologue.version, 1, '相同内容不得递增版本')

  // 重新读服务（模拟重开）仍能拿到同一份原文。
  const reread = service.promptPartsForStory(storyId, {})
  assert.ok(reread.prologue.includes(PROLOGUE))
})

test('P3 更新前置剧情会改变帧 revision，并把版本写进 revisions', async () => {
  const { service } = await makeService()
  const storyId = await create(service, '')
  await seedBinding(service, 'session-p3', storyId)
  const before = prepareContext('session-p3', service.promptPartsForStory(storyId, {}))
  assert.ok(!before.content[0].text.includes('【前置剧情：'))

  await service.updatePrologue(storyId, PROLOGUE)
  const after = prepareContext('session-p3', service.promptPartsForStory(storyId, {}))
  assert.notEqual(before.source.revision, after.source.revision)
  assert.equal(after.source.revisions.prologue.version, 1)
  assert.equal(after.source.revisions.prologue.hash, sha(PROLOGUE))
  assert.ok(after.content[0].text.includes(PROLOGUE))
})

test('P4 清空是显式操作：文件移除、版本递增、整块不再注入', async () => {
  const { service, dataDir } = await makeService()
  const storyId = await create(service)
  const cleared = await service.updatePrologue(storyId, '')
  assert.equal(cleared.changed, true)
  assert.equal(cleared.prologue.text, '')
  assert.equal(cleared.prologue.version, 2)
  assert.ok(!existsSync(storyPath(dataDir, storyId, 'prologue.md')))
  assert.equal(service.promptPartsForStory(storyId, {}).prologue, '')
})

test('P5 超过上限拒绝保存，原文不变', async () => {
  const { service } = await makeService()
  const storyId = await create(service)
  const tooLong = '字'.repeat(4001)
  await assert.rejects(() => service.updatePrologue(storyId, tooLong), /超过 4000 字符上限/)
  assert.equal(service.prologueView(storyId).text, PROLOGUE)
})

test('P6 故事之间严格隔离；分支复制，原故事不受影响', async () => {
  const { service } = await makeService()
  const a = await create(service, PROLOGUE)
  const b = await create(service, '另一个故事的前置剧情：没有社团，也没有笔记本。')
  assert.ok(service.promptPartsForStory(a, {}).prologue.includes(PROLOGUE))
  assert.ok(!service.promptPartsForStory(b, {}).prologue.includes(PROLOGUE))

  const branch = await service.branchStory(a, {})
  assert.equal(service.prologueView(branch.story.id).text, PROLOGUE)
  assert.equal(service.prologueView(branch.story.id).version, 1)

  await service.updatePrologue(branch.story.id, '分支自己的新背景。')
  assert.equal(service.prologueView(a).text, PROLOGUE, '改分支不得影响原故事')
})

test('P7 Inspector 登记 prologue 块与版本、哈希；未填写时给出 no-prologue', async () => {
  const { service } = await makeService()
  const storyId = await create(service)
  await seedBinding(service, 'session-p7', storyId)
  const inspector = service.inspectStory(storyId, { sessionId: 'session-p7' })
  const block = inspector.blocks.find(item => item.id === 'prologue')
  assert.ok(block)
  assert.equal(block.order, 311)
  assert.equal(block.chars, service.promptPartsForStory(storyId, {}).prologue.length)
  assert.equal(block.sha256, sha(service.promptPartsForStory(storyId, {}).prologue))

  const empty = await create(service, '')
  await seedBinding(service, 'session-p7b', empty)
  const emptyInspector = service.inspectStory(empty, { sessionId: 'session-p7b' })
  assert.ok(emptyInspector.omissions.some(item => item.id === 'prologue' && item.reason === 'no-prologue'))
})

test('P8 prologue.md 只由作者写：正文与账本不改变文件内容', async () => {
  const { service, dataDir } = await makeService()
  const storyId = await create(service)
  const file = storyPath(dataDir, storyId, 'prologue.md')
  const before = readFileSync(file, 'utf8')
  service.recordTurn(storyId, {
    sessionId: 'session-p8', turnSeq: 1, messageSeq: 1,
    assistantText: '杏菜把笔记本放回书包，什么也没说。', authorText: '我走进活动室。',
  })
  assert.equal(readFileSync(file, 'utf8'), before)
  assert.equal(service.prologueView(storyId).text, PROLOGUE)
})

test('P9 原生 Fork 继承前置剧情（稳定背景），但不继承可变状态', async () => {
  const { service } = await makeService()
  const storyId = await create(service, PROLOGUE)
  const forkId = await service.createNativeForkStory({
    childSessionId: 'm10-4-native-child', parentSessionId: 'm10-4-native-parent', parentStoryId: storyId,
    intentId: 'intent-m10-4-1', atSeq: 40, inheritedEventCount: 3, seedLength: 1024, ledgerWatermarkAtFork: 3,
  })
  const forkView = service.prologueView(forkId)
  assert.equal(forkView.text, PROLOGUE)
  assert.equal(forkView.version, 1)
  const parts = service.promptPartsForStory(forkId, {})
  assert.ok(parts.prologue.includes(PROLOGUE))
  assert.ok(!parts.state.includes(PROLOGUE), '前置剧情不得进入子故事 state')
  assert.equal(service.storyMeta(forkId).nativeFork.prologueInherited, true)
})
