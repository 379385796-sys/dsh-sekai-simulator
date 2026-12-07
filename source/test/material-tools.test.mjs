import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolsService } from '@deepseek-ai/dsh-tools'
import { RoleplayLabService } from '../index.js'
import { adoptMaterialCharacter, persistMaterialAdoption, installMaterialTools, materialProjection, readReceipts, authorMaterialIntent } from '../material-tools.js'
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
  const registration = installMaterialTools(service.ctx, service, { nativeSession: { id: 'session-dynamic', snapshotEvents: () => [{ seq: 2, type: 'turn/start', data: { turn: 1 } }] }, turn: 1, step: 1 })
  const executable = async (name, agent) => {
    const set = await service.ctx.tools.resolve({ agent, signal: AbortSignal.timeout(2000) })
    return service.ctx.tools.executable(name, agent, set)
  }
  assert.equal(registration.available, true)
  return { service, story, root, executable }
}

test('BETA2-T1 roleplay tool registry exposes search/read and continues with a receipt', async t => {
  const { service, executable } = await setup(t)
  const agent = { id: 'session-dynamic', session: { id: 'session-dynamic' } }
  const searchTool = await executable('sekai_material_search', agent)
  assert.ok(searchTool, 'tool is visible to roleplay-lab agent scope')
  const search = await searchTool.execute({ query: '丽奈' }, { agent, signal: AbortSignal.timeout(1000) })
  assert.equal(search.documents.length, 1)
  const readTool = await executable('sekai_material_read', agent)
  const read = await readTool.execute({ documentId: search.documents[0].id, expectedSha256: search.documents[0].sha256 }, { agent, signal: AbortSignal.timeout(1000) })
  assert.match(read.text, /主动面对关系/)
  const receipts = readReceipts(service.dataDir, service.bindings.get('session-dynamic').storyId)
  assert.equal(receipts.length, 1)
  assert.equal(receipts[0].authority, 'external-reference-not-author-fact')
  assert.equal(materialProjection(receipts).documents.length, 0, 'unique automatic retention moves this character to core cards, not duplicate references')
  const parts = service.promptPartsForStory(service.bindings.get('session-dynamic').storyId, { query: '丽奈在哪里？' })
  assert.equal(parts.materialContext, '')
  assert.match(parts.card, /主动面对关系/, 'unambiguous read persists core reference without asserting presence')
})

test('BETA2-T3 explicit adoption adds a persistent core card without asserting story facts', async t => {
  const { service, story } = await setup(t)
  const doc = service.materialLibrary.search({ query: '丽奈' })[0]
  assert.throws(() => adoptMaterialCharacter(service, story.id, doc.id), /明确确认/)
  const adopted = persistMaterialAdoption(service, story.id, adoptMaterialCharacter(service, story.id, doc.id, { confirm: true }))
  assert.ok(service.storyMeta(story.id).cardIds.includes(adopted.cardId))
  const parts = service.promptPartsForStory(story.id, { query: '丽奈' })
  assert.ok(parts.card.includes(doc.sha256))
  assert.ok(parts.card.includes('主动面对关系'))
  assert.equal(readReceipts(service.dataDir, story.id)[0].adopted, true)
})

test('BETA2-T4 started story adopts through native binding with snapshot, Standing and no duplicate outbound card', async t => {
  const { service, story } = await setup(t)
  await service.appendAuthorEvent(story.id, { summary: '故事已经开始。' })
  const doc = service.materialLibrary.search({ query: '丽奈' })[0]
  const events = [{ seq: 4, type: 'assistant/message' }, { seq: 5, type: 'turn/end' }]
  const nativeSession = { id: 'session-dynamic', header: { id: 'session-dynamic', agentPreset: 'roleplay-lab' }, snapshotEvents: () => events, surface: { nodes: new Set() } }
  const { Service } = await import('@deepseek-ai/cordis')
  class Sessions extends Service { constructor(ctx) { super(ctx, 'sessions') } get() { return nativeSession } }
  new Sessions(service.ctx)
  const adopted = await service.adoptMaterial(story.id, doc.id, 'session-dynamic', true)
  assert.equal(adopted.receipt.evidence.lastSeq, 5)
  assert.equal(service.storyMeta(story.id).cardIds.includes(adopted.cardId), true)
  assert.equal(service.listSnapshots(story.id).length, 1)
  const parts = service.promptParts('session-dynamic', { nativeSession, turn: 1 })
  assert.ok(parts.standing.includes('主动面对关系'))
  assert.equal(parts.materialContext, '')
  const outbound = [parts.card, parts.materialContext].filter(Boolean).join('\n\n')
  assert.equal(outbound.split('主动面对关系').length - 1, 1)
  assert.equal(service.storyMaterials(story).files.length, 0, 'opening snapshot remains immutable')
})

test('BETA2-T5 projection distinguishes current tool result, adopted card and bounded historical rereads', () => {
  const receipts = Array.from({ length: 8 }, (_, index) => ({ documentId: `doc-${index}`, sha256: `${index}`.repeat(64), kind: 'supplement', name: `资料${index}`, text: `UNIQUE_${index}` }))
  const nativeSession = { deriveMessages: () => [{ role: 'tool', content: [{ type: 'text', text: JSON.stringify({ documentId: 'doc-7', sha256: '7'.repeat(64), text: 'UNIQUE_7' }) }] }] }
  const projected = materialProjection(receipts, { nativeSession, turn: 7 })
  assert.equal(projected.text.includes('UNIQUE_7'), false, 'current native tool result is not duplicated')
  assert.equal(projected.text.includes('UNIQUE_0'), false, 'old history is bounded')
  assert.equal(projected.text.includes('UNIQUE_6'), true)
  assert.match(projected.text, /重新取得/)
  const compacted = materialProjection(receipts, { nativeSession: { deriveMessages: () => [], snapshotEvents: () => [{ type: 'tool/result', data: { turn: 7, result: { documentId: 'doc-7', sha256: '7'.repeat(64) } } }] } })
  const unavailable = materialProjection(receipts, { nativeSession: { snapshotEvents: () => [{ type: 'tool/result', data: { turn: 7, result: { documentId: 'doc-7', sha256: '7'.repeat(64) } } }] }, turn: 7 })
  assert.ok(unavailable.text.includes('UNIQUE_7'), 'a persisted tool event without derived messages is not outbound proof')
  assert.ok(compacted.text, 'unknown/compacted native history never proves that full text is still present')
  const missingText = materialProjection(receipts, { nativeSession: { deriveMessages: () => [{ role: 'tool', content: [{ type: 'text', text: JSON.stringify({ documentId: 'doc-7', sha256: '7'.repeat(64) }) }] }] }, turn: 7 })
  assert.ok(missingText.text.includes('UNIQUE_7'), 'metadata without body must not suppress normal material assembly')
  const mismatchedText = materialProjection(receipts, { nativeSession: { deriveMessages: () => [{ role: 'tool', content: [{ type: 'text', text: JSON.stringify({ documentId: 'doc-7', sha256: '7'.repeat(64), text: 'OTHER' }) }] }] }, turn: 7 })
  assert.ok(mismatchedText.text.includes('UNIQUE_7'))
  const adopted = materialProjection([{ ...receipts[0], adopted: true }])
  assert.equal(adopted.text, '')
})

test('BETA2-T6 running adoption rejects wrong binding and unresolved host witness', async t => {
  const { service, story } = await setup(t)
  await service.appendAuthorEvent(story.id, { summary: '已经开始' })
  const doc = service.materialLibrary.search({ query: '丽奈' })[0]
  await assert.rejects(() => service.adoptMaterial(story.id, doc.id, 'other-session', true), /不属于此故事/)
  assert.throws(() => adoptMaterialCharacter(service, story.id, doc.id, { confirm: true }), /原生子会话切点/)
})
test('BETA2-T7 natural-language material intent preserves author text and only supplies tool boundary', () => {
  const input = 'XXX剧情和我的反应……（请读取丽奈角色卡/身体卡）'
  const guidance = authorMaterialIntent({ nativeAuthorText: input })
  assert.match(guidance, /sekai_material_search\/read/)
  assert.match(guidance, /不是人物已出场、对白、关系或作者确认事实/)
  assert.equal(input, 'XXX剧情和我的反应……（请读取丽奈角色卡/身体卡）')
  assert.equal(authorMaterialIntent({ nativeAuthorText: '今天继续练习。' }), null)
})

test('BETA2-T8 body read automatically links its unique character without presence facts', async t => {
  const { service, story, root, executable } = await setup(t)
  writeFileSync(join(root, 'source', '丽奈_身体卡.md'), '# 身体资料\n- 黑色长发。\n')
  service.materialLibrary.index()
  const doc = service.materialLibrary.search({ query: '丽奈_身体卡' })[0]
  const agent = { id: 'session-dynamic', session: { id: 'session-dynamic' } }
  const result = await (await executable('sekai_material_read', agent)).execute({ documentId: doc.id, expectedSha256: doc.sha256 }, { agent })
  assert.equal(result.retention.status, 'retained')
  assert.ok(result.associatedCharacterId)
  const cards = service.storyCards(service.storyMeta(story.id))
  assert.ok([...cards.values()].some(card => card.raw.includes('主动面对关系')))
  const parts = service.promptPartsForStory(story.id)
  assert.match(parts.bodyCards, /黑色长发/)
  assert.equal(parts.materialContext.includes('黑色长发'), false)
  const receipts = readReceipts(service.dataDir, story.id)
  assert.equal(receipts.filter(item => item.kind === 'body').length, 1)
  assert.equal(receipts.filter(item => item.kind === 'character').length, 1)
  assert.equal(service.getStory(story.id).scene.present.length, 0)
  assert.equal(service.storyMaterials(story).files.length, 0)
})
test('BETA2-T10 character read actually reads associated body, preserves its first boundary and survives source unavailability', async t => {
  const { service, story, root, executable } = await setup(t)
  writeFileSync(join(root, 'source', '丽奈_身体卡.md'), '# 身体资料\n- 黑色长发。\n')
  service.materialLibrary.index()
  const agent = { id: 'session-dynamic', session: { id: 'session-dynamic' } }
  const doc = service.materialLibrary.search({ query: '丽奈_角色卡' })[0]
  const read = await (await executable('sekai_material_read', agent)).execute({ documentId: doc.id, expectedSha256: doc.sha256 }, { agent })
  assert.equal(read.associatedMaterials.length, 1)
  assert.match(read.associatedMaterials[0].text, /黑色长发/)
  const firstBody = readReceipts(service.dataDir, story.id).find(item => item.kind === 'body')
  const snapshotsAfterFirst = service.listSnapshots(story.id).length
  const again = await (await executable('sekai_material_read', agent)).execute({ documentId: doc.id, expectedSha256: doc.sha256 }, { agent })
  assert.equal(service.listSnapshots(story.id).length, snapshotsAfterFirst, 'same-version rereads do not create duplicate adoption snapshots')
  const secondBody = readReceipts(service.dataDir, story.id).find(item => item.kind === 'body')
  assert.deepEqual(secondBody.evidence, firstBody.evidence)
  rmSync(join(root, 'source', '丽奈_身体卡.md'))
  const parts = service.promptPartsForStory(story.id)
  assert.match(parts.bodyCards, /黑色长发/)
  assert.equal(parts.bodyCards.split('黑色长发').length - 1, 1)
  assert.equal(materialProjection(readReceipts(service.dataDir, story.id)).text.includes('黑色长发'), false)
  const currentPayload = readReceipts(service.dataDir, story.id).find(item => item.kind === 'character')
  const nativeCurrent = { deriveMessages: () => [{ role: 'tool', content: [{ type: 'text', text: JSON.stringify(currentPayload) }] }] }
  const deduped = service.promptPartsForStory(story.id, { nativeSession: nativeCurrent, turn: 1 })
  assert.equal(deduped.card.includes('主动面对关系'), false)
  assert.equal(deduped.standing.includes('主动面对关系'), false)
  const bodyPayload = readReceipts(service.dataDir, story.id).find(item => item.kind === 'body')
  const bodyCurrent = { deriveMessages: () => [{ role: 'tool', content: [{ type: 'text', text: JSON.stringify(bodyPayload) }] }] }
  const dedupedBody = service.promptPartsForStory(story.id, { nativeSession: bodyCurrent, turn: 1 })
  assert.equal(dedupedBody.bodyCards.includes('黑色长发'), false)
  const compacted = service.promptPartsForStory(story.id, { nativeSession: { deriveMessages: () => [] }, turn: 2 })
  assert.match(compacted.card, /主动面对关系/)
  assert.match(compacted.bodyCards, /黑色长发/)
  const metadataOnly = { ...bodyPayload, text: '' }
  const metadataCurrent = { deriveMessages: () => [{ role: 'tool', content: [{ type: 'text', text: JSON.stringify(metadataOnly) }] }] }
  assert.match(service.promptPartsForStory(story.id, { nativeSession: metadataCurrent, turn: 1 }).bodyCards, /黑色长发/)
})

test('BETA2-T9 ambiguous character remains reference-only and never silently joins the core cast', async t => {
  const { service, story, root, executable } = await setup(t)
  const { createHash } = await import('node:crypto')
  for (const suffix of ['A', 'B']) {
    const text = `# 丽奈${suffix}\n\n## 目标\n- 版本${suffix}。\n`
    writeFileSync(join(root, 'source', `丽奈_角色卡_${suffix}.md`), text)
  }
  service.materialLibrary.index()
  const agent = { id: 'session-dynamic', session: { id: 'session-dynamic' } }
  const doc = service.materialLibrary.search({ query: '丽奈_角色卡_A' })[0]
  const result = await (await executable('sekai_material_read', agent)).execute({ documentId: doc.id, expectedSha256: doc.sha256 }, { agent })
  assert.equal(result.retention.status, 'confirmation-required')
  assert.equal(service.storyMeta(story.id).cardIds.length, 0)
  assert.equal(service.getStory(story.id).scene.present.length, 0)
})
test('BETA2-T2 tool cannot be used by an ordinary unbound session', async t => {
  const { service, executable } = await setup(t)
  const agent = { id: 'ordinary', session: { id: 'ordinary' } }
  const tool = await executable('sekai_material_search', agent)
  assert.equal(tool, undefined, 'ordinary sessions cannot resolve or invoke SEKAI tools')
})
test('BETA2-T6 prefix-named cards associate and read output is lossless JSON', async t => {
  const root = mkdtempSync(join(tmpdir(), 'sekai-material-prefix-')); t.after(() => rmSync(root, { recursive: true, force: true }))
  const dataDir = join(root, 'data'); const source = join(root, 'source'); mkdirSync(source)
  writeFileSync(join(source, '角色卡_沈岚.md'), '# 沈岚\n\n左腕旧烫伤，说话留半句。\n')
  writeFileSync(join(source, '身体卡_沈岚.md'), '# 身体资料\n\n身高 168。\n')
  const service = new RoleplayLabService(new Context(), { dataDir, ruleIntegrity: 'production-beta1' }, () => ({ active: [] }))
  new SystemPrompt(service.ctx, {})
  new ToolsService(service.ctx)
  await service.start(); service.deployDefaultRules()
  const { story } = await service.createStory({ title: 'prefix', mode: 'pure', opening: { continuation: '', rawPrompt: '开始', sections: {}, files: [], settings: {}, attachments: [] } })
  await seedBinding(service, 'session-prefix', story.id)
  service.materialLibrary.authorize(source)
  installMaterialTools(service.ctx, service, { nativeSession: { id: 'session-prefix', snapshotEvents: () => [{ seq: 2, type: 'turn/start', data: { turn: 1 } }] }, turn: 1, step: 1 })
  const agent = { id: 'session-prefix', session: { id: 'session-prefix' } }
  const set = await service.ctx.tools.resolve({ agent, signal: AbortSignal.timeout(2000) })
  const search = await service.ctx.tools.executable('sekai_material_search', agent, set).execute({ query: '沈岚' }, { agent, signal: AbortSignal.timeout(1000) })
  const card = search.documents.find(doc => doc.kind === 'character')
  const read = await service.ctx.tools.executable('sekai_material_read', agent, set).execute({ documentId: card.id, expectedSha256: card.sha256 }, { agent, signal: AbortSignal.timeout(2000) })
  assert.match(read.text, /左腕旧烫伤/)
  assert.deepEqual(JSON.parse(JSON.stringify(read)), read, 'tool output has no undefined keys the host would reject')
  assert.equal(read.retention.status, 'retained')
  assert.equal(read.adopted, true)
})