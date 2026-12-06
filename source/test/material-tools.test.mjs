import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolsService } from '@deepseek-ai/dsh-tools'
import { RoleplayLabService } from '../index.js'
import { adoptMaterialCharacter, installMaterialTools, materialProjection, readReceipts } from '../material-tools.js'
import { seedBinding } from './fixtures/seed-binding.mjs'

async function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'sekai-material-tools-')); t.after(() => rmSync(root, { recursive: true, force: true }))
  const dataDir = join(root, 'data'); const source = join(root, 'source'); mkdirSync(source)
  writeFileSync(join(source, '丽奈_角色卡.md'), '# 高坂丽奈\n\n## 目标\n- 主动面对关系。\n')
  const service = new RoleplayLabService(new Context(), { dataDir, ruleIntegrity: 'production-beta1' }, () => ({ active: [] }))
  new SystemPrompt(service.ctx, {})
  new ToolsService(service.ctx)
  await service.start(); service.deployDefaultRules()
  const { story } = await service.createStory({ title: 'dynamic', mode: 'pure', opening: { continuation: '', rawPrompt: '开始', sections: {}, files: [], settings: {}, attachments: [] } })
  await seedBinding(service, 'session-dynamic', story.id)
  service.materialLibrary.authorize(source)
  const registration = installMaterialTools(service.ctx, service)
  assert.equal(registration.available, true)
  return { service, story, root }
}

test('BETA2-T1 roleplay tool registry exposes search/read and continues with a receipt', async t => {
  const { service } = await setup(t)
  const agent = { id: 'session-dynamic', session: { id: 'session-dynamic' } }
  const searchTool = service.ctx.tools.executable('sekai_material_search', agent)
  assert.ok(searchTool, 'tool is visible to roleplay-lab agent scope')
  const search = await searchTool.execute({ query: '丽奈' }, { agent, signal: AbortSignal.timeout(1000) })
  assert.equal(search.documents.length, 1)
  const readTool = service.ctx.tools.executable('sekai_material_read', agent)
  const read = await readTool.execute({ documentId: search.documents[0].id, expectedSha256: search.documents[0].sha256 }, { agent, signal: AbortSignal.timeout(1000) })
  assert.match(read.text, /主动面对关系/)
  const receipts = readReceipts(service.dataDir, service.bindings.get('session-dynamic').storyId)
  assert.equal(receipts.length, 1)
  assert.equal(receipts[0].authority, 'external-reference-not-author-fact')
  assert.equal(materialProjection(receipts).documents[0].sha256, search.documents[0].sha256)
  const parts = service.promptPartsForStory(service.bindings.get('session-dynamic').storyId, { query: '丽奈在哪里？' })
  assert.ok(parts.materialContext.includes('动态外置资料'))
  assert.doesNotMatch(parts.card, /动态读取/, 'reading does not automatically add a character to the story cast')
})

test('BETA2-T3 explicit adoption adds a persistent core card without asserting story facts', async t => {
  const { service, story } = await setup(t)
  const doc = service.materialLibrary.search({ query: '丽奈' })[0]
  assert.throws(() => adoptMaterialCharacter(service, story.id, doc.id), /明确确认/)
  const adopted = adoptMaterialCharacter(service, story.id, doc.id, { confirm: true })
  assert.ok(service.storyMeta(story.id).cardIds.includes(adopted.cardId))
  const parts = service.promptPartsForStory(story.id, { query: '丽奈' })
  assert.ok(parts.card.includes(doc.sha256))
  assert.ok(parts.card.includes('主动面对关系'))
  assert.equal(readReceipts(service.dataDir, story.id)[0].adopted, true)
})

test('BETA2-T2 tool cannot be used by an ordinary unbound session', async t => {
  const { service } = await setup(t)
  const agent = { id: 'ordinary', session: { id: 'ordinary' } }
  const tool = service.ctx.tools.executable('sekai_material_search', agent)
  await assert.rejects(() => tool.execute({ query: '丽奈' }, { agent, signal: AbortSignal.timeout(1000) }), /已绑定/)
})
