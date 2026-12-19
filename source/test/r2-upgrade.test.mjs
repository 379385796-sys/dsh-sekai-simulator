import test from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { RoleplayLabService } from '../index.js'
import { loadRulePack, requireValidRules } from '../rule-pack.js'

const legacy = fileURLToPath(new URL('../../legacy-production-rules/', import.meta.url))
const legacyNames = ['manifest.json', ...JSON.parse(readFileSync(join(legacy, 'manifest.json'), 'utf8')).files.map(file => file.path)]

// R2 起所有新故事默认启用 Stage 2；本文件锁定的是旧人物集合/场景装配契约，
// 因此显式关闭 Stage 2 来验证旧契约仍未被破坏，而不是模拟历史故事自动降级。
const createLegacyStory = (service, input) => service.createStory({ ...input, stage2: { enabled: false } })

function setup(t, { oldRules = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'sekai-r2-upgrade-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dataDir = join(root, 'roleplay-lab')
  mkdirSync(join(dataDir, 'cards'), { recursive: true })
  writeFileSync(join(dataDir, 'cards', 'a.md'), '# 角色卡：甲\n\n## 目标\n- 守住店门。\n', 'utf8')
  writeFileSync(join(dataDir, 'cards', 'b.md'), '# 角色卡：乙\n\n## 目标\n- 去码头找船。\n', 'utf8')
  if (oldRules) {
    mkdirSync(join(dataDir, 'rules'), { recursive: true })
    for (const name of legacyNames) cpSync(join(legacy, name), join(dataDir, 'rules', name))
  }
  const service = new RoleplayLabService(new Context(), { dataDir, ruleIntegrity: 'production-r3' }, () => ({ active: [] }))
  return { root, dataDir, service }
}

test('R2-U1 旧官方规则先被识别为可升级而非未知损坏；未确认不改写', async t => {
  const { service, dataDir } = setup(t)
  await service.start()
  const before = service.ruleReadiness()
  assert.equal(before.valid, true)
  assert.equal(before.current, false)
  assert.equal(before.upgradeAvailable, true)
  assert.equal(before.upgrade.from.id, 'author-production-2026-11-03')
  assert.equal(before.upgrade.to.id, 'author-production-r3-2026-12-15')
  const rulesBefore = readdirSync(join(dataDir, 'rules')).sort().map(name => [name, readFileSync(join(dataDir, 'rules', name))])
  assert.throws(() => service.deployDefaultRules(), /需作者明确确认/)
  assert.deepEqual(readdirSync(join(dataDir, 'rules')).sort().map(name => [name, readFileSync(join(dataDir, 'rules', name))]), rulesBefore)
})

test('R2-U2 确认升级完整备份旧规则，只更新故事规则基线，不重置状态/场景/绑定/故事字段', async t => {
  const { service, dataDir } = setup(t)
  await service.start()
  const { story } = await createLegacyStory(service, { title: '旧故事', mode: 'formal', cardIds: ['a', 'b'], viewpointCardId: 'a' })
  const oldHash = story.ruleHash
  const stateBefore = readFileSync(join(service.storyDir(story.id), 'state.md'))
  const sceneBefore = readFileSync(join(service.storyDir(story.id), 'scene.json'))
  const result = service.deployDefaultRules({ confirmUpgrade: true })
  assert.equal(result.status, 'upgraded')
  assert.equal(result.storiesUpdated, 1)
  assert.ok(result.backupPath && existsSync(join(result.backupPath, 'manifest.json')))
  const oldPack = loadRulePack(result.backupPath, 'production')
  requireValidRules(oldPack, 'formal', true)
  const current = loadRulePack(join(dataDir, 'rules'), 'production-r3')
  requireValidRules(current, 'formal', true)
  requireValidRules(current, 'pure', true)
  assert.equal(service.ruleReadiness().current, true)
  const updated = JSON.parse(readFileSync(join(service.storyDir(story.id), 'story.json'), 'utf8'))
  assert.equal(updated.rulePackId, 'author-production-r3-2026-12-15')
  assert.equal(updated.ruleBaselineStatus, 'rule-upgraded')
  assert.equal(updated.legacyRuleHash, oldHash)
  assert.notEqual(updated.ruleHash, oldHash)
  assert.deepEqual(updated.cardIds, ['a', 'b'])
  assert.equal(updated.viewpointCardId, 'a')
  assert.equal(updated.mode, 'formal')
  assert.ok(readFileSync(join(service.storyDir(story.id), 'state.md')).equals(stateBefore))
  assert.ok(readFileSync(join(service.storyDir(story.id), 'scene.json')).equals(sceneBefore))
  assert.ok(existsSync(join(dataDir, 'rule-upgrades.jsonl')))
  const check = service.checkText(story.id, '干净正文。')
  assert.equal(check.warnings.some(item => item.code === 'rule-changed'), false)
})

test('R2-U3 checkText 语言告警只告警不改写，并支持例外', async t => {
  const { service } = setup(t, { oldRules: false })
  await service.start()
  service.deployDefaultRules()
  const { story } = await createLegacyStory(service, { title: '语言', mode: 'formal', cardIds: ['a'] })
  const text = '她轻声说：“おはよう，OK。”'
  const result = service.checkText(story.id, text)
  assert.ok(result.warnings.some(item => item.code === 'language-kana'))
  assert.ok(result.warnings.some(item => item.code === 'language-foreign'))
  assert.equal(result.language.modified, false)
  const allowed = service.checkText(story.id, text, { exceptions: ['おはよう', 'OK'] })
  assert.equal(allowed.warnings.filter(item => item.code.startsWith('language-')).length, 0)
})

test('R2-U4 人物集合区分核心/离场/视角，Prompt 注明离场核心持续有效', async t => {
  const { service } = setup(t, { oldRules: false })
  await service.start()
  service.deployDefaultRules()
  const { story } = await createLegacyStory(service, { title: '离场', mode: 'formal', cardIds: ['a', 'b'], viewpointCardId: 'a' })
  await service.updateScene(story.id, { present: ['甲'] })
  const parts = service.promptPartsForStory(story.id, { query: '乙还在码头吗？' })
  assert.ok(parts.roster.includes('乙（暂时离场，核心卡持续有效）'))
  assert.ok(parts.roster.includes('物理在场基线（作者最后确认的场景记录）：甲'))
  assert.deepEqual(parts.meta.offsceneCoreCardIds, ['b'])
  assert.deepEqual(parts.meta.coreCardIds.sort(), ['a', 'b'])
})

test('R2-U5 语义辅助默认开启且只声明宿主模型；显式关闭与重新开启均生效', async t => {
  const previous = process.env.SEKAI_SEMANTIC_ENABLED
  delete process.env.SEKAI_SEMANTIC_ENABLED
  t.after(() => { if (previous === undefined) delete process.env.SEKAI_SEMANTIC_ENABLED; else process.env.SEKAI_SEMANTIC_ENABLED = previous })
  const { service } = setup(t, { oldRules: false })
  await service.start()
  service.deployDefaultRules()
  const { story } = await createLegacyStory(service, { title: '语义', mode: 'formal', cardIds: ['a'] })
  const runtime = service.semanticRuntimeStatus()
  assert.equal(runtime.mode, 'host-model')
  assert.equal(runtime.builtInThirdPartyEndpoint, false)
  assert.equal(runtime.externalEndpoint, null)
  assert.equal(runtime.defaultStoryEnabled, true)
  assert.equal(service.semanticConfigFor(story).enabled, true)
  assert.equal(service.status().semanticRuntime.mode, 'host-model')
  const disabled = service.updateSemanticSettings(story.id, { enabled: false })
  assert.equal(disabled.config.enabled, false)
  assert.equal(service.semanticConfigFor(service.storyMeta(story.id)).enabled, false)
  const updated = service.updateSemanticSettings(story.id, { enabled: true, provider: 'host-provider', model: 'host-model' })
  assert.equal(updated.config.enabled, true)
  assert.equal(updated.config.provider, 'host-provider')
  assert.equal(updated.config.model, 'host-model')
})

test('R2-U6 语义默认调用走宿主 completeText（无外部 endpoint/fetch），并记录用途', async t => {
  const { service } = setup(t, { oldRules: false })
  await service.start()
  service.deployDefaultRules()
  const { story } = await createLegacyStory(service, { title: '宿主模型', mode: 'formal', cardIds: ['a'] })
  const requests = []
  service.completeText = async request => { requests.push(request); return '{"candidates":[]}' }
  const config = { ...service.semanticConfigFor(story), enabled: true, provider: 'host-p', model: 'host-m' }
  const result = await service.defaultSemanticCall({ system: '系统', user: '用户', maxTokens: 512 }, config, { storyId: story.id })
  assert.equal(result.ok, true)
  assert.equal(result.status, 'host-model')
  assert.equal(result.provider, 'host-p')
  assert.equal(result.model, 'host-m')
  assert.equal(requests.length, 1)
  assert.equal(requests[0].purpose, 'roleplay-semantic')
  assert.equal(requests[0].provider, 'host-p')
  assert.equal(requests[0].model, 'host-m')
  assert.equal(requests[0].messages[0].content[0].text.includes('系统'), true)
})

test('R2-U7 BOM 角色卡名称解析正确，在场名单与目标投影不再失配', async t => {
  const { service, dataDir } = setup(t, { oldRules: false })
  await service.start()
  service.deployDefaultRules()
  writeFileSync(join(dataDir, 'cards', 'b.md'), '\uFEFF# 角色卡：乙\n\n## 目标\n- 去码头找船。\n', 'utf8')
  service.reloadCards()
  const cardB = service.listCards().find(card => card.id === 'b')
  assert.equal(cardB.name, '乙')
  assert.equal(cardB.name.includes('#'), false)
  const { story } = await createLegacyStory(service, { title: 'BOM', mode: 'formal', cardIds: ['a', 'b'], viewpointCardId: 'a' })
  await service.updateScene(story.id, { present: ['甲', '乙'] })
  const parts = service.promptPartsForStory(story.id, { query: '乙在哪？' })
  assert.match(parts.roster, /乙（物理在场）/)
  assert.match(parts.standing, /【乙】去码头找船/)
  assert.deepEqual(parts.meta.offsceneCoreCardIds, [])
})

test('R2-U8 离场核心角色目标保留；已确认但空在场名单走核心卡兜底而非清空目标', async t => {
  const { service } = setup(t, { oldRules: false })
  await service.start()
  service.deployDefaultRules()
  const { story } = await createLegacyStory(service, { title: '离场目标', mode: 'formal', cardIds: ['a', 'b'], viewpointCardId: 'a' })
  await service.updateScene(story.id, { present: ['甲'] })
  const parts = service.promptPartsForStory(story.id, { query: '乙在做什么？' })
  assert.match(parts.standing, /【离场核心角色目标/)
  assert.match(parts.standing, /【乙】去码头找船/)
  assert.deepEqual(parts.meta.offsceneGoalDisplayed, ['b'])
  assert.match(parts.roster, /乙（暂时离场，核心卡持续有效）/)
  // 已确认场景但 present 为空：不判离场，目标用核心卡兜底
  await service.updateScene(story.id, { location: '码头', present: [] })
  const bare = service.promptPartsForStory(story.id, { query: '谁在？' })
  assert.equal(bare.standingView.presentSource, 'cast-unlisted')
  assert.match(bare.standing, /未列出在场名单/)
  assert.match(bare.standing, /【甲】守住店门/)
  assert.match(bare.standing, /【乙】去码头找船/)
  assert.deepEqual(bare.meta.offsceneCoreCardIds, [])
})
