import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context, Service } from '@deepseek-ai/cordis'
import { RoleplayLabService } from '../index.js'
import { appendReceipt } from '../material-tools.js'

const CARDS = [
  { id: 'reina', name: '高坂丽奈', goal: '确认自己真正想走的路。' },
  { id: 'kumiko', name: '黄前久美子', goal: '把社团事务处理妥当。' },
]

async function makeService({ stage2ContextBudgetChars } = {}) {
  const ctx = new Context()
  class Sessions extends Service {
    constructor(c) { super(c, 'sessions') }
    get() { return undefined }
    list() { return [] }
  }
  new Sessions(ctx)
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-stage2-n2n5-'))
  const service = new RoleplayLabService(ctx, {
    dataDir,
    contextLifecycle: true,
    ...(stage2ContextBudgetChars ? { stage2ContextBudgetChars } : {}),
  }, () => ({ active: [] }))
  service.sessionPreset = () => ({ available: true, preset: 'roleplay-lab' })
  await service.start()
  mkdirSync(join(dataDir, 'cards'), { recursive: true })
  for (const card of CARDS) {
    writeFileSync(join(dataDir, 'cards', `${card.id}.md`), `# 角色卡：${card.name}\n\n## 目标\n- ${card.goal}\n`, 'utf8')
  }
  service.reloadCards()
  return { service, dataDir }
}

async function makeStory(service) {
  const created = await service.createStory({
    title: 'N2/N5 集成',
    mode: 'formal',
    cardIds: CARDS.map(card => card.id),
    viewpointCardId: 'reina',
  })
  const storyId = created.story?.id ?? created.id
  await service.updateScene(storyId, {
    time: '放学后', location: '教室',
    presence: { status: 'listed', names: ['高坂丽奈'] },
  })
  return storyId
}

test('N2：当前驻留、请求携带、历史残留与摘要残留分开诊断', async () => {
  const { service, dataDir } = await makeService()
  const storyId = await makeStory(service)
  const story = service.getStory(storyId).story
  const documentId = 'doc-n2'
  const text = '这是外部参考正文，不是作者确认事实。'
  const sha256 = 'a'.repeat(64)
  appendReceipt(dataDir, storyId, {
    documentId, sha256, name: '外部参考', kind: 'supplement', text,
    relativePath: 'materials/n2.md', storyId, sessionId: null, at: Date.now(),
  })

  const withoutSession = service.stage2Diagnostics(storyId)
  assert.equal(withoutSession.enabled, true)
  assert.deepEqual(withoutSession.resident.full.map(item => item.cardId), ['reina'])
  assert.equal(withoutSession.resident.mini.length, 0)
  assert.equal(withoutSession.resident.anchors.some(item => item.cardId === 'kumiko'), true)
  assert.equal(withoutSession.requestCarried.documents.some(item => item.documentId === documentId), true)
  assert.equal(withoutSession.historyResidue.status, 'unavailable')
  assert.equal(withoutSession.summaryResidue.status, 'unknown')
  assert.match(withoutSession.summaryResidue.reason, /摘要/)

  // 原生 tool 结果中逐字出现同一正文时，只能归为“历史残留”，不能重写成“当前驻留”。
  const nativeSession = {
    id: 'native-n2',
    deriveMessages: () => [{ role: 'tool', content: JSON.stringify({ documentId, sha256, text }) }],
  }
  const withHistory = service.stage2Diagnostics(storyId, { nativeSession })
  assert.equal(withHistory.historyResidue.status, 'known')
  assert.equal(withHistory.historyResidue.count, 1)
  assert.equal(withHistory.historyResidue.documents[0].documentId, documentId)
  assert.equal(withHistory.requestCarried.documents.some(item => item.documentId === documentId), false)
  assert.equal(withHistory.resident.full.some(item => item.cardId === 'reina'), true)
  assert.equal(story.stage2.enabled, true)
})

test('N2：诊断按 effectiveResidency 分类，unknown 沿用 lastKnown，presence 列表与装配一致', async () => {
  const { service } = await makeService()
  const storyId = await makeStory(service)
  const storyFile = join(service.storyDir(storyId), 'story.json')
  const writeResidency = characters => {
    const story = JSON.parse(readFileSync(storyFile, 'utf8'))
    story.stage2 = { ...(story.stage2 ?? {}), residency: { schemaVersion: 1, characters, transitions: [] } }
    writeFileSync(storyFile, JSON.stringify(story))
  }
  // 无驻留记录、presence 明确列出：实际装配为完整卡，诊断不能归入锚点。
  writeResidency({})
  const presenceOnly = service.stage2Diagnostics(storyId)
  assert.deepEqual(presenceOnly.resident.full.map(item => item.cardId), ['reina'])
  assert.equal(presenceOnly.resident.full[0].effective, 'present')
  assert.equal(presenceOnly.resident.mini.length, 0)
  assert.equal(presenceOnly.resident.anchors.some(item => item.cardId === 'kumiko'), true)
  const partsOnly = service.promptPartsForStory(storyId, { query: '' })
  assert.match(partsOnly.stage2FullCards, /高坂丽奈/)
  assert.doesNotMatch(partsOnly.stage2FullCards, /黄前久美子/)
  // unknown 仅记录当前不确定；effective 沿用 lastKnown，资料仍按 lastKnown 装配。
  // 场景只确认“已记录但未列出名单”（unlisted），避免现场在场覆盖 lastKnown 分支。
  const sceneFile = join(service.storyDir(storyId), 'scene.json')
  const scene = JSON.parse(readFileSync(sceneFile, 'utf8'))
  scene.presence = { status: 'unlisted', names: [] }
  writeFileSync(sceneFile, JSON.stringify(scene))
  writeResidency({
    reina: { characterId: 'reina', status: 'unknown', lastKnown: 'present' },
    kumiko: { characterId: 'kumiko', status: 'unknown', lastKnown: 'active-offstage' },
  })
  const withLastKnown = service.stage2Diagnostics(storyId)
  assert.deepEqual(withLastKnown.resident.full.map(item => item.cardId), ['reina'])
  assert.deepEqual(withLastKnown.resident.mini.map(item => item.cardId), ['kumiko'])
  assert.equal(withLastKnown.resident.anchors.length, 0)
  assert.equal(withLastKnown.resident.full[0].status, 'unknown')
  assert.equal(withLastKnown.resident.full[0].effective, 'present')
  const parts = service.promptPartsForStory(storyId, { query: '' })
  assert.match(parts.stage2MiniCards, /黄前久美子/)
  assert.match(parts.stage2FullCards, /高坂丽奈/)
})

test('N5：超过 Stage 2 关键资料预算时显式阻断，不静默删卡', async () => {
  const { service } = await makeService({ stage2ContextBudgetChars: 1200 })
  const storyId = await makeStory(service)
  assert.throws(
    () => service.promptPartsForStory(storyId, { query: '' }),
    error => {
      assert.equal(error.code, 'stage2-context-overflow')
      assert.ok(error.details.totalChars > error.details.budgetChars)
      assert.ok(Array.isArray(error.details.contributions))
      assert.match(error.message, /阻断/)
      return true
    },
  )
})

test('N5：默认预算下正常故事的装配不被误阻断', async () => {
  const { service } = await makeService()
  const storyId = await makeStory(service)
  const parts = service.promptPartsForStory(storyId, { query: '' })
  assert.match(parts.stage2FullCards, /高坂丽奈/)
  assert.ok(parts.meta.stage2ContextChars > 0)
  assert.equal(parts.meta.stage2ContextBudget, 240000)
})
