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
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-stage2-state-service-'))
  const service = new RoleplayLabService(ctx, { dataDir, contextLifecycle: true }, () => ({ active: [] }))
  service.sessionPreset = () => ({ available: true, preset: 'roleplay-lab' })
  await service.start()
  mkdirSync(join(dataDir, 'cards'), { recursive: true })
  for (const card of CARDS) writeFileSync(join(dataDir, 'cards', `${card.id}.md`), `# 角色卡：${card.name}\n\n## 目标\n- ${card.goal}\n`, 'utf8')
  service.reloadCards()
  return { service, dataDir }
}

test('人物状态档案：证据必填、逐人物更新、运行时小卡与分支隔离', async () => {
  const { service } = await makeService()
  const created = await service.createStory({
    title: '状态集成', mode: 'formal', cardIds: CARDS.map(card => card.id), viewpointCardId: 'kumiko',
    stage2: { enabled: true },
  })
  const storyId = created.story?.id ?? created.id
  const dir = service.storyDir(storyId)
  const event = appendEvent(dir, { kind: 'author', summary: '作者确认丽奈今晚会联系久美子', authority: 'author', derivation: 'author-edit' }).entry
  // 缺少 evidence 必须拒绝，不能把猜测写进人物档案。
  await assert.rejects(
    () => service.recordCharacterState(storyId, 'reina', { entries: [{ kind: 'knowledge', text: '她今晚想联系久美子' }] }),
    /evidence/,
  )
  const recorded = await service.recordCharacterState(storyId, 'reina', {
    entries: [
      { kind: 'knowledge', text: '她今晚想联系久美子', evidence: [event.id] },
      { kind: 'intention', text: '今晚给久美子打电话', evidence: [event.id] },
    ],
  })
  assert.ok(recorded.revision >= 1)
  const parentRevision = recorded.revision
  assert.equal(recorded.character.dynamic.knowledge.length, 1)
  const view = service.characterStateView(storyId)
  assert.equal(view.anchors.reina.openLoops.length, 1)
  assert.equal(view.state.characters.kumiko, undefined)

  // 丽奈暂时离场：小卡从状态档案渲染，不生成新的持久化小卡。
  await service.updateScene(storyId, { time: '夜', location: '久美子家', presence: { status: 'listed', names: ['高坂丽奈', '黄前久美子'] } })
  await service.updateScene(storyId, { time: '夜', location: '久美子家', presence: { status: 'listed', names: ['黄前久美子'] } })
  const parts = service.promptPartsForStory(storyId, { query: '' })
  assert.match(parts.stage2MiniCards, /今晚想联系久美子|今晚给久美子打电话/)

  // 分支继承同刻档案并重写 generation；两分支之后各自追加互不污染。
  const child = await service.copyBranch(storyId, { title: '状态分支' })
  const childId = child.story.id
  await service.recordCharacterState(childId, 'reina', {
    entries: [{ kind: 'emotion', text: '她有些紧张', evidence: [event.id] }],
  })
  assert.equal(service.characterStateView(childId).state.characters.reina.dynamic.emotions.length, 1)
  assert.equal(service.characterStateView(storyId).state.characters.reina.dynamic.emotions.length, 0)
  assert.equal(service.characterStateView(storyId).state.revision, parentRevision)
  assert.equal(service.characterStateView(childId).state.branchId, childId)
  assert.ok(service.characterStateView(childId).state.revision > parentRevision)
})
