import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { RoleplayLabService } from '../index.js'
import { SemanticAutopilot, autopilotConfig } from '../semantic/autopilot.js'

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'sekai-stage6-defaults-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dataDir = join(root, 'roleplay-lab')
  mkdirSync(join(dataDir, 'cards'), { recursive: true })
  writeFileSync(join(dataDir, 'cards', 'a.md'), '# 角色卡：甲\n\n## 目标\n- 守住店门。\n', 'utf8')
  const service = new RoleplayLabService(new Context(), { dataDir, ruleIntegrity: 'production-r3' }, () => ({ active: [] }))
  return { service }
}

async function readyStory(t, title) {
  const { service } = setup(t)
  await service.start()
  service.deployDefaultRules()
  const { story } = await service.createStory({ title, mode: 'formal', cardIds: ['a'] })
  return { service, story }
}

test('S6-D1 低频语义整理缺省开启：旧式故事无 semantic 字段继承默认，显式关闭与全局关闭生效', async t => {
  const previous = process.env.SEKAI_SEMANTIC_ENABLED
  delete process.env.SEKAI_SEMANTIC_ENABLED
  t.after(() => { if (previous === undefined) delete process.env.SEKAI_SEMANTIC_ENABLED; else process.env.SEKAI_SEMANTIC_ENABLED = previous })
  const { service, story } = await readyStory(t, '默认语义')
  assert.equal(story.semantic, undefined)
  assert.equal(service.semanticConfigFor(story).enabled, true)
  assert.equal(service.semanticRuntimeStatus().defaultStoryEnabled, true)
  assert.equal(service.semanticView(story.id).config.enabled, true)

  const disabled = service.updateSemanticSettings(story.id, { enabled: false })
  assert.equal(disabled.config.enabled, false)
  assert.equal(service.semanticConfigFor(service.storyMeta(story.id)).enabled, false)
  assert.equal(service.semanticView(story.id).config.enabled, false)

  // 环境变量 0 只关闭“未显式设置”的默认值；故事显式设置始终优先。
  process.env.SEKAI_SEMANTIC_ENABLED = '0'
  assert.equal(service.semanticRuntimeStatus().defaultStoryEnabled, false)
  const other = await service.createStory({ title: '全局关闭', mode: 'formal', cardIds: ['a'] })
  assert.equal(service.semanticConfigFor(other.story).enabled, false)
  const reopened = service.updateSemanticSettings(story.id, { enabled: true })
  assert.equal(reopened.config.enabled, true)
})

test('S6-D2 自动整理默认按故事进入调度；显式关闭后不再入队新的自动模型调用', async t => {
  const previous = process.env.SEKAI_SEMANTIC_ENABLED
  delete process.env.SEKAI_SEMANTIC_ENABLED
  t.after(() => { if (previous === undefined) delete process.env.SEKAI_SEMANTIC_ENABLED; else process.env.SEKAI_SEMANTIC_ENABLED = previous })
  const { service, story } = await readyStory(t, '调度默认')
  const autopilot = new SemanticAutopilot({ host: service.autopilotHost(), config: autopilotConfig(), log: () => {} })
  assert.equal(autopilot.storyConfig(story.id).enabled, true)
  assert.equal(autopilot.config.enabled, true)

  service.updateSemanticSettings(story.id, { enabled: false })
  assert.equal(autopilot.storyConfig(story.id).enabled, false)
  const queued = autopilot.enqueue(story.id, { kind: 'batch-window', reason: 'stage6-off-check' })
  assert.equal(queued.status, 'disabled')
})
