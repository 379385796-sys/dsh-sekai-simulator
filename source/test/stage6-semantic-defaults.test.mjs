import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

test('S6-D1 自动语义整理为基础机制：历史关闭配置与旧环境变量均不再关闭，也不改写旧故事数据', async t => {
  const previous = process.env.SEKAI_SEMANTIC_ENABLED
  delete process.env.SEKAI_SEMANTIC_ENABLED
  t.after(() => { if (previous === undefined) delete process.env.SEKAI_SEMANTIC_ENABLED; else process.env.SEKAI_SEMANTIC_ENABLED = previous })
  const { service, story } = await readyStory(t, '默认语义')
  assert.equal(story.semantic, undefined)
  assert.equal(service.semanticConfigFor(story).enabled, true)
  assert.equal(service.semanticRuntimeStatus().defaultStoryEnabled, true)

  // 历史故事数据里的显式关闭不再阻止运行，且不迁移/改写原文件；其它资源参数仍被继承。
  service.writeStoryMeta(story.id, { semantic: { enabled: false, every: 3 } })
  const legacy = service.storyMeta(story.id)
  assert.equal(legacy.semantic.enabled, false)
  assert.equal(service.semanticConfigFor(legacy).enabled, true)
  assert.equal(service.semanticConfigFor(legacy).every, 3)
  assert.equal(service.semanticView(story.id).config.enabled, true)

  // 历史全局关闭环境变量同样不再阻止默认运行。
  process.env.SEKAI_SEMANTIC_ENABLED = '0'
  assert.equal(service.semanticRuntimeStatus().defaultStoryEnabled, true)
  const other = await service.createStory({ title: '旧环境变量', mode: 'formal', cardIds: ['a'] })
  assert.equal(service.semanticConfigFor(other.story).enabled, true)

  // 用户开关的服务方法、HTTP 设置入口与客户端开关均已移除。
  assert.equal(typeof service.updateSemanticSettings, 'undefined')
  const indexSource = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  const clientSource = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.equal(indexSource.includes('updateSemanticSettings'), false)
  assert.equal(indexSource.includes('/semantic/settings'), false)
  assert.equal(clientSource.includes('SemanticAssistSection'), false)
  assert.equal(clientSource.includes('自动记忆整理'), false)
})

test('S6-D2 自动整理默认入队与调度；仅内部调度器 enabled=false 的工程/故障保护仍生效', async t => {
  const previous = process.env.SEKAI_SEMANTIC_ENABLED
  delete process.env.SEKAI_SEMANTIC_ENABLED
  t.after(() => { if (previous === undefined) delete process.env.SEKAI_SEMANTIC_ENABLED; else process.env.SEKAI_SEMANTIC_ENABLED = previous })
  const { service, story } = await readyStory(t, '调度默认')
  service.writeStoryMeta(story.id, { semantic: { enabled: false } })
  const autopilot = new SemanticAutopilot({ host: service.autopilotHost(), config: autopilotConfig(), log: () => {} })
  assert.equal(autopilot.storyConfig(story.id).enabled, true)
  assert.equal(autopilot.config.enabled, true)
  assert.notEqual(autopilot.plan(story.id).reason, 'disabled')

  // 内部测试/故障保护：直接构造 disabled 调度器时仍不排队/不触发（非用户开关）。
  const disabled = new SemanticAutopilot({ host: service.autopilotHost(), config: autopilotConfig({ enabled: false }), log: () => {} })
  assert.equal(disabled.storyConfig(story.id).enabled, true)
  assert.equal(disabled.enqueue(story.id, { kind: 'batch-window', reason: 'internal-fault-check' }).status, 'disabled')
  assert.equal(disabled.noteTurn(story.id).status, 'disabled')
  disabled.stop()
})
