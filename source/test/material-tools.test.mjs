import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context, Service } from '@deepseek-ai/cordis'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolsService } from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry, ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import { createScope } from '@deepseek-ai/dsh-scope'
import { RoleplayLabService } from '../index.js'
import { apply as applyAgent } from '../agent.js'
import { adoptMaterialCharacter, persistMaterialAdoption, installMaterialTools, materialProjection, readReceipts, authorMaterialIntent } from '../material-tools.js'
import { materialCardId, materialDigest, normalizeOpening } from '../opening-materials.js'
import { appendEvent } from '../store.js'
import { RESIDENCY } from '../stage2/residency.js'
import { seedBinding } from './fixtures/seed-binding.mjs'

const scopedAgents = new Map()

async function executableFor(service, name, agent) {
  const canonical = scopedAgents.get(agent?.id) ?? agent
  if (!service.ctx.tools.getAll(canonical).some(tool => tool.name === name)) return undefined
  return {
    execute: async (args, options = {}) => {
      const batch = await service.ctx.tools.execute({
        calls: [{ type: 'tool-call', id: `test-${name}`, name, arguments: JSON.stringify(args) }],
        signal: options.signal ?? AbortSignal.timeout(2000),
        agent: canonical,
      })
      const result = batch.results[0]?.result
      if (!result) throw new Error(`no result for ${name}`)
      if (result.isError) throw new Error(`tool ${name} failed: ${JSON.stringify(result.error)}`)
      return result.value
    },
  }
}

function sessionLog(initial = []) {
  const events = [...initial]
  let seq = events.reduce((max, event) => Math.max(max, event.seq ?? 0), 0)
  return {
    events,
    append(type, data) {
      const event = { seq: ++seq, type, data }
      events.push(event)
      return event
    },
    snapshotEvents: () => events.slice(),
  }
}

async function executeCaptured(tools, agent, toolStep, { callId, name, args, log }) {
  const batch = await tools.execute({
    calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
    signal: AbortSignal.timeout(3000),
    agent, toolStep, log,
  })
  return batch.results[0]?.result
}

async function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'sekai-material-tools-')); t.after(() => rmSync(root, { recursive: true, force: true }))
  const dataDir = join(root, 'data'); const source = join(root, 'source'); mkdirSync(source)
  writeFileSync(join(source, '丽奈_角色卡.md'), '# 高坂丽奈\n\n## 目标\n- 主动面对关系。\n')
  const service = new RoleplayLabService(new Context(), { dataDir, ruleIntegrity: 'production-r3' }, () => ({ active: [] }))
  new SystemPrompt(service.ctx, SystemPrompt.Config({}))
  new ToolsService(service.ctx)
  service.ctx.tools.setRoot(new NativeToolRegistry('test-root'))
  await service.start(); service.deployDefaultRules()
  const { story } = await service.createStory({ title: 'dynamic', mode: 'pure', stage2: { enabled: false }, opening: { continuation: '', rawPrompt: '开始', sections: {}, files: [], settings: {}, attachments: [] } })
  await seedBinding(service, 'session-dynamic', story.id)
  service.materialLibrary.authorize(source)
  const agent = { id: 'session-dynamic', session: { id: 'session-dynamic' } }
  scopedAgents.set(agent.id, agent)
  const scoped = createScope(service.ctx, agent)
  const registration = installMaterialTools(scoped.ctx, service, { nativeSession: { id: 'session-dynamic', snapshotEvents: () => [{ seq: 2, type: 'turn/start', data: { turn: 1 } }] }, turn: 1, step: 1 })
  const executable = async (name, caller) => executableFor(service, name, caller)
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
  const service = new RoleplayLabService(new Context(), { dataDir, ruleIntegrity: 'production-r3' }, () => ({ active: [] }))
  new SystemPrompt(service.ctx, SystemPrompt.Config({}))
  new ToolsService(service.ctx)
  service.ctx.tools.setRoot(new NativeToolRegistry('test-root'))
  await service.start(); service.deployDefaultRules()
  const { story } = await service.createStory({ title: 'prefix', mode: 'pure', opening: { continuation: '', rawPrompt: '开始', sections: {}, files: [], settings: {}, attachments: [] } })
  await seedBinding(service, 'session-prefix', story.id)
  service.materialLibrary.authorize(source)
  const agent = { id: 'session-prefix', session: { id: 'session-prefix' } }
  scopedAgents.set(agent.id, agent)
  installMaterialTools(createScope(service.ctx, agent).ctx, service, { nativeSession: { id: 'session-prefix', snapshotEvents: () => [{ seq: 2, type: 'turn/start', data: { turn: 1 } }] }, turn: 1, step: 1 })
  const search = await (await executableFor(service, 'sekai_material_search', agent)).execute({ query: '沈岚' }, { agent, signal: AbortSignal.timeout(1000) })
  const card = search.documents.find(doc => doc.kind === 'character')
  const read = await (await executableFor(service, 'sekai_material_read', agent)).execute({ documentId: card.id, expectedSha256: card.sha256 }, { agent, signal: AbortSignal.timeout(2000) })
  assert.match(read.text, /左腕旧烫伤/)
  assert.deepEqual(JSON.parse(JSON.stringify(read)), read, 'tool output has no undefined keys the host would reject')
  assert.equal(read.retention.status, 'retained')
  assert.equal(read.adopted, true)
})

test('Stage 3 P0-3 archived story material read is reference-only and never writes adoption or receipts', async t => {
  const { service, story, executable } = await setup(t)
  const agent = { id: 'session-dynamic', session: { id: 'session-dynamic' } }
  const doc = service.materialLibrary.search({ query: '丽奈' })[0]
  const prepared = adoptMaterialCharacter(service, story.id, doc.id, { confirm: true })
  class SessionQuery extends Service {
    constructor(ctx) { super(ctx, 'sessionQuery') }
    async readSession(id) { return id === 'session-dynamic' ? { session: { id, agentPreset: 'roleplay-lab' }, events: [] } : null }
  }
  new SessionQuery(service.ctx)
  await service.archiveStory(story.id, story.title)
  const read = await (await executable('sekai_material_read', agent)).execute({ documentId: doc.id, expectedSha256: doc.sha256 }, { agent, signal: AbortSignal.timeout(2000) })
  assert.match(read.text, /主动面对关系/)
  assert.equal(read.archived, true)
  assert.equal(read.receiptPersisted, false)
  assert.equal(read.retention.status, 'reference-only')
  assert.equal(read.retention.archived, true)
  assert.equal(read.adopted, false)
  assert.equal(readReceipts(service.dataDir, story.id).length, 0)
  const archivedStory = JSON.parse(readFileSync(join(service.storyDir(story.id), 'story.json'), 'utf8'))
  assert.equal(archivedStory.cardIds?.length ?? 0, 0)
  assert.throws(() => persistMaterialAdoption(service, story.id, prepared), error => error?.code === 'E_STORY_ARCHIVED')
})

test('Stage 3 P0-3 race: archive before the adoption write lock is observed as reference-only, with no adoption or receipts', async t => {
  const { service, story, executable } = await setup(t)
  const agent = { id: 'session-dynamic', session: { id: 'session-dynamic' } }
  const doc = service.materialLibrary.search({ query: '丽奈' })[0]
  class SessionQuery extends Service {
    constructor(ctx) { super(ctx, 'sessionQuery') }
    async readSession(id) { return id === 'session-dynamic' ? { session: { id, agentPreset: 'roleplay-lab' }, events: [] } : null }
  }
  new SessionQuery(service.ctx)
  const originalWithActiveStoryWrite = service.withActiveStoryWrite.bind(service)
  let archivedBeforeAdoption = false
  service.withActiveStoryWrite = async (storyId, write) => {
    if (!archivedBeforeAdoption && storyId === story.id) {
      archivedBeforeAdoption = true
      await service.archiveStory(story.id, story.title)
    }
    return originalWithActiveStoryWrite(storyId, write)
  }
  const read = await (await executable('sekai_material_read', agent)).execute({ documentId: doc.id, expectedSha256: doc.sha256 }, { agent, signal: AbortSignal.timeout(2000) })
  assert.equal(archivedBeforeAdoption, true)
  assert.match(read.text, /主动面对关系/)
  assert.equal(read.archived, true)
  assert.equal(read.receiptPersisted, false)
  assert.equal(read.retention.status, 'reference-only')
  assert.equal(read.retention.archived, true)
  assert.equal(read.adopted, false)
  assert.equal(readReceipts(service.dataDir, story.id).length, 0)
  const archivedStory = JSON.parse(readFileSync(join(service.storyDir(story.id), 'story.json'), 'utf8'))
  assert.equal(archivedStory.cardIds?.length ?? 0, 0)
})
test('Stage 3 integration: re-adopting updated character keeps live identity across content updates', async t => {
  const { service, story, root, executable } = await setup(t)
  const file = join(root, 'source', '丽奈_角色卡.md')
  const oldText = readFileSync(file, 'utf8')
  const firstDoc = service.materialLibrary.search({ query: '丽奈' })[0]
  const oldFile = { name: '丽奈_角色卡.md', source: 'fixture', kind: 'character', text: oldText, normalizedText: oldText, sha256: materialDigest(oldText) }
  const parse = input => input
  const opening = normalizeOpening({ continuation: '', rawPrompt: '开始', sections: {}, files: [oldFile], settings: {}, attachments: [], viewpoint: null }, 'pure', parse)
  const openingStory = (await service.createStory({ title: 'opening-version', mode: 'pure', stage2: { enabled: false }, opening })).story
  const oldOpeningMeta = service.storyMeta(openingStory.id)
  assert.equal(oldOpeningMeta.cardIds.length, 1)

  const first = persistMaterialAdoption(service, story.id, adoptMaterialCharacter(service, story.id, firstDoc.id, { confirm: true }))
  service.writeStoryMeta(story.id, { playerCardId: first.cardId, viewpointCardId: first.cardId })
  writeFileSync(file, '# 高坂丽奈\n\n## 目标\n- 主动修复关系。\n')
  service.materialLibrary.index()
  const updatedDoc = service.materialLibrary.search({ query: '丽奈' })[0]
  assert.notEqual(updatedDoc.sha256, firstDoc.sha256)

  const second = persistMaterialAdoption(service, story.id, adoptMaterialCharacter(service, story.id, updatedDoc.id, { confirm: true }))
  assert.equal(second.cardId, first.cardId, 'content update keeps the live identity')
  assert.deepEqual(service.storyMeta(story.id).cardIds, [second.cardId])
  assert.equal(service.storyMeta(story.id).playerCardId, second.cardId, 'player binding remains on the live identity')
  assert.equal(service.storyMeta(story.id).viewpointCardId, second.cardId, 'viewpoint binding remains on the live identity')
  const dynamicCards = JSON.parse(readFileSync(join(service.storyDir(story.id), 'dynamic-cards.json'), 'utf8')).cards
  assert.deepEqual(dynamicCards.map(card => card.id), [second.cardId])
  const dynamicParts = service.promptPartsForStory(story.id)
  assert.match(dynamicParts.card, /主动修复关系/)
  assert.equal(dynamicParts.card.includes('主动面对关系'), false)

  const openingAdoption = persistMaterialAdoption(service, openingStory.id, adoptMaterialCharacter(service, openingStory.id, updatedDoc.id, { confirm: true }))
  const openingMeta = service.storyMeta(openingStory.id)
  assert.equal(openingAdoption.cardId, oldOpeningMeta.cardIds[0], 'opening identity survives content update')
  assert.deepEqual(openingMeta.cardIds, [openingAdoption.cardId])
  assert.equal(service.storyMaterials(openingStory).files[0].text, oldText, 'opening snapshot remains immutable')
  const openingParts = service.promptPartsForStory(openingStory.id)
  assert.match(openingParts.card, /主动修复关系/)
  assert.equal(openingParts.card.includes('主动面对关系'), false)
})

test('Stage 3 integration: Stage 2 active frames use the newest adopted card', async t => {
  const { service, root } = await setup(t)
  const stageSource = join(root, 'stage2-source')
  mkdirSync(stageSource)
  const file = join(stageSource, '丽奈_角色卡.md')
  const oldText = '# 高坂丽奈\n\n## 目标\n- 主动面对关系。\n'
  writeFileSync(file, oldText)
  const stageRoot = service.materialLibrary.authorize(stageSource)
  const firstDoc = service.materialLibrary.search({ query: '丽奈' }).find(doc => doc.rootId === stageRoot.id)
  assert.ok(firstDoc)
  const oldFile = { name: '丽奈_角色卡.md', source: 'fixture', kind: 'character', text: oldText, normalizedText: oldText, sha256: materialDigest(oldText) }
  const parse = input => input
  const opening = normalizeOpening({
    continuation: '', rawPrompt: '开始', sections: { background: '北宇治高中', opening: '放学后的教室。' },
    files: [oldFile], settings: { timeText: '五月某日放学后｜北宇治高中教室' }, attachments: [], viewpoint: null,
  }, 'formal', parse)
  const stage2Story = (await service.createStory({ title: 'stage2-version', mode: 'formal', stage2: { enabled: true }, opening })).story
  await service.writeScene(stage2Story.id, { present: ['高坂丽奈'], presentConfirmed: true })
  const oldId = service.storyMeta(stage2Story.id).cardIds[0]
  assert.ok(oldId, 'opening materializes a live card')

  writeFileSync(file, '# 高坂丽奈\n\n## 目标\n- 主动修复关系。\n')
  service.materialLibrary.index()
  const updatedDoc = service.materialLibrary.search({ query: '丽奈' }).find(doc => doc.rootId === stageRoot.id && doc.sha256 !== firstDoc.sha256)
  assert.ok(updatedDoc)
  const adopted = persistMaterialAdoption(service, stage2Story.id, adoptMaterialCharacter(service, stage2Story.id, updatedDoc.id, { confirm: true }))
  assert.deepEqual(service.storyMeta(stage2Story.id).cardIds, [adopted.cardId])
  assert.equal(adopted.cardId, oldId, 'Stage 2 active frame keeps the live identity when content updates')
  const parts = service.promptPartsForStory(stage2Story.id)
  assert.equal(parts.card, '', 'Stage 2 uses active frames, not the legacy card prefix')
  assert.match(parts.stage2FullCards, /主动修复关系/)
  assert.equal(parts.stage2FullCards.includes('主动面对关系'), false, 'retired opening version must not remain in the full active frame')
  assert.equal(parts.stage2MiniCards.includes('主动面对关系'), false)
  assert.equal(parts.stage2Anchors.includes('主动面对关系'), false)
})

test('Stage 3 integration: re-adopting a character preserves state, residency, knowledge and channel history under one live identity', async t => {
  const { service, root } = await setup(t)
  const source = join(root, 'source')
  const reinaPath = join(source, '丽奈_角色卡.md')
  const kumikoPath = join(source, '黄前久美子_角色卡.md')
  const oldReinaText = readFileSync(reinaPath, 'utf8')
  const kumikoText = '# 黄前久美子\n\n## 目标\n- 把社团事务处理妥当。\n'
  writeFileSync(kumikoPath, kumikoText, 'utf8')
  service.materialLibrary.index()
  const reinaDoc = service.materialLibrary.search({ query: '丽奈' })[0]
  const kumikoDoc = service.materialLibrary.search({ query: '久美子' })[0]
  assert.ok(reinaDoc && kumikoDoc)
  const fileOf = (name, text) => ({ name, source: 'fixture', kind: 'character', text, normalizedText: text, sha256: materialDigest(text) })
  const parse = input => input
  const opening = normalizeOpening({
    continuation: '', rawPrompt: '开始', sections: { background: '北宇治高中', opening: '放学后的教室。' },
    files: [fileOf('丽奈_角色卡.md', oldReinaText), fileOf('黄前久美子_角色卡.md', kumikoText)],
    settings: { timeText: '五月某日放学后｜北宇治高中教室' }, attachments: [], viewpoint: null,
  }, 'formal', parse)
  const formal = (await service.createStory({ title: 'identity-continuity', mode: 'formal', stage2: { enabled: true }, opening })).story
  const storyId = formal.id
  const openingMeta = service.storyMeta(storyId)
  const oldId = openingMeta.cardIds[0]
  const kumikoId = openingMeta.cardIds[1]
  assert.ok(oldId && kumikoId && oldId !== kumikoId)
  await service.writeScene(storyId, { present: ['高坂丽奈', '黄前久美子'], presentConfirmed: true })
  const authorEvent = service.appendAuthorEvent(storyId, {
    summary: '丽奈得知周六要一起排练。',
    actors: [oldId, kumikoId],
    facts: [{ proposition: '周六要一起排练。' }],
    knowledgeEffects: [{ who: oldId, proposition: '周六要一起排练。', source: 'told' }],
  }).entry
  const turnEvent = appendEvent(service.storyDir(storyId), {
    kind: 'turn', turnId: 'turn-identity', summary: '丽奈与久美子谈排练。',
    actors: [oldId, kumikoId], authority: 'prose', derivation: 'deterministic',
  }).entry
  const recorded = await service.recordCharacterState(storyId, oldId, {
    entries: [
      { kind: 'experience', text: '练习后曾与久美子争吵。', source: 'author', evidence: [turnEvent.id] },
      { kind: 'goal', text: '主动修复与久美子的关系。', source: 'author', evidence: [turnEvent.id] },
      { kind: 'relationship', text: '想修复与久美子的关系。', targetId: kumikoId, source: 'author', evidence: [turnEvent.id] },
    ],
  })
  assert.equal(recorded.character.dynamic.experiences.length, 1)
  await service.updateResidency(storyId, oldId, {
    to: RESIDENCY.ACTIVE_OFFSTAGE,
    sourceSeq: turnEvent.seq,
    reason: '作者安排丽奈暂时离场',
    evidence: [{ kind: 'author-declaration', ref: 'author:identity-offstage', sourceSeq: turnEvent.seq }],
  })
  const channel = await service.createChannel(storyId, { kind: 'phone', label: '丽奈的手机', participants: [oldId, kumikoId] })
  const sent = await service.recordChannelMessage(storyId, {
    eventId: turnEvent.id, channelId: channel.channel.id, speakerId: oldId,
    recipientIds: [kumikoId], content: '今晚还能一起练习吗？',
  })
  await service.setChannelReceipt(storyId, {
    channelId: channel.channel.id, messageId: sent.message.id,
    recipientId: kumikoId, status: 'answered', atSeq: turnEvent.seq,
  })

  const updatedReinaText = '# 高坂丽奈\n\n## 目标\n- 主动修复关系。\n'
  writeFileSync(reinaPath, updatedReinaText, 'utf8')
  service.materialLibrary.index()
  const updatedDoc = service.materialLibrary.search({ query: '丽奈' })[0]
  assert.notEqual(updatedDoc.sha256, reinaDoc.sha256)
  const adopted = persistMaterialAdoption(service, storyId, adoptMaterialCharacter(service, storyId, updatedDoc.id, {
    confirm: true,
    nativeSession: {
      id: 'session-identity',
      snapshotEvents: () => [{ seq: 3, type: 'turn/end' }, { seq: 4, type: 'assistant/message' }],
    },
  }))
  assert.equal(adopted.cardId, oldId, 'content update keeps the live card identity')
  const meta = service.storyMeta(storyId)
  assert.deepEqual(meta.cardIds, [oldId, kumikoId])
  assert.equal(meta.cardIds.includes(materialCardId(updatedDoc.sha256)), false, 'the new content hash never becomes a second live identity')

  const cards = service.storyCards(service.getStory(storyId).story)
  assert.match(cards.get(oldId).raw, /主动修复关系/)
  assert.equal(cards.get(oldId).raw.includes('主动面对关系'), false)
  const state = service.characterStateView(storyId).state.characters[oldId]
  assert.ok(state.dynamic.experiences.some(entry => entry.text.includes('练习后曾与久美子争吵')))
  assert.ok(state.dynamic.goals.some(entry => entry.text.includes('主动修复与久美子的关系')))
  assert.ok(state.dynamic.relationships.some(entry => entry.targetId === kumikoId && entry.text.includes('想修复与久美子的关系')))
  assert.equal(service.getStory(storyId).story.stage2.residency.characters[oldId].status, RESIDENCY.ACTIVE_OFFSTAGE)

  const fact = service.knowledgeView(storyId).facts.find(item => item.proposition === '周六要一起排练。')
  assert.ok(fact)
  assert.ok(fact.knownBy.some(entry => entry.cardId === oldId), 'derived knowledge keeps the old character join key')
  const channels = service.channelsView(storyId).state
  assert.deepEqual(channels.channels[0].participants, [oldId, kumikoId])
  assert.equal(channels.channels[0].messages[0].speakerId, oldId)
  assert.deepEqual(channels.channels[0].messages[0].recipientIds, [kumikoId])
  assert.equal(channels.channels[0].messages[0].receipts[kumikoId].status, 'answered')
  const ledger = service.storyLedgerForSend(storyId).events
  assert.deepEqual(ledger.find(entry => entry.id === turnEvent.id).actors, [oldId, kumikoId])
  assert.ok(ledger.some(entry => entry.id === authorEvent.id))
})

test('rc.4: first-step pre-step install after ToolStep.capture keeps the declared definitions and receipt turn/step', async t => {
  const { service, story } = await setup(t)
  const sessionId = 'session-step1'
  await seedBinding(service, sessionId, story.id)
  const log = sessionLog([{ seq: 1, type: 'turn/start', data: { turn: 1 } }])
  const agent = { id: sessionId, session: log }
  const scoped = createScope(service.ctx, agent)

  const initial = installMaterialTools(scoped.ctx, service, { nativeSession: log })
  assert.equal(initial.available, true)
  assert.equal(initial.deduped, false)
  const captured = ToolStep.capture(service.ctx.tools, agent)
  assert.deepEqual(captured.declarations.map(tool => tool.name).sort(), ['sekai_material_read', 'sekai_material_search', 'sekai_scene_seed'])

  const refreshed = installMaterialTools(scoped.ctx, service, { nativeSession: log, turn: 1, step: 1 })
  assert.equal(refreshed.available, true)
  assert.equal(refreshed.deduped, true, 'eligible definitions are not replaced when turn/step appears')
  assert.equal(refreshed.disposers.length, 3)
  assert.ok(captured.declarations.every(tool => service.ctx.tools.getAll(agent).includes(tool)), 'captured definition objects keep their identity')

  const searchResult = await executeCaptured(service.ctx.tools, agent, captured, { callId: 'call-step1-search', name: 'sekai_material_search', args: { query: '丽奈' }, log: { turn: 1, step: 1 } })
  assert.equal(searchResult.isError, false, JSON.stringify(searchResult.error))
  const document = searchResult.value.documents[0]
  assert.ok(document, 'material search returned the authorized document through the captured step')
  const readResult = await executeCaptured(service.ctx.tools, agent, captured, { callId: 'call-step1-read', name: 'sekai_material_read', args: { documentId: document.id, expectedSha256: document.sha256 }, log: { turn: 1, step: 1 } })
  assert.equal(readResult.isError, false, JSON.stringify(readResult.error))
  const receipt = readReceipts(service.dataDir, story.id).at(-1)
  assert.equal(receipt.evidence.turn, 1, JSON.stringify(receipt.evidence))
  assert.equal(receipt.evidence.step, 1)
  assert.equal(receipt.evidence.turnStartSeq, 1)
})

test('rc.4: second-step ToolStep.capture and pre-step install keep the declarations executable with the new turn/step', async t => {
  const { service, story } = await setup(t)
  const sessionId = 'session-step2'
  await seedBinding(service, sessionId, story.id)
  const log = sessionLog([{ seq: 1, type: 'turn/start', data: { turn: 1 } }])
  const agent = { id: sessionId, session: log }
  const scoped = createScope(service.ctx, agent)

  installMaterialTools(scoped.ctx, service, { nativeSession: log })
  const step1 = ToolStep.capture(service.ctx.tools, agent)
  const step1Install = installMaterialTools(scoped.ctx, service, { nativeSession: log, turn: 1, step: 1 })
  assert.equal(step1Install.deduped, true)
  const firstSearch = await executeCaptured(service.ctx.tools, agent, step1, { callId: 'call-turn1-search', name: 'sekai_material_search', args: { query: '丽奈' }, log: { turn: 1, step: 1 } })
  assert.equal(firstSearch.isError, false, JSON.stringify(firstSearch.error))

  log.append('assistant/message', { turn: 1, step: 1 })
  log.append('turn/end', { turn: 1 })
  log.append('turn/start', { turn: 2 })
  const step2 = ToolStep.capture(service.ctx.tools, agent)
  assert.ok(step1.declarations.every(tool => step2.declarations.includes(tool)), 'step 2 captured the same definition objects')
  const step2Install = installMaterialTools(scoped.ctx, service, { nativeSession: log, turn: 2, step: 2 })
  assert.equal(step2Install.deduped, true, 'step 2 does not replace the captured definitions')
  assert.equal(step2Install.disposers.length, 3)
  assert.ok(step2.declarations.every(tool => service.ctx.tools.getAll(agent).includes(tool)), 'captured step 2 declarations remain registered')

  const document = firstSearch.value.documents[0]
  const readResult = await executeCaptured(service.ctx.tools, agent, step2, { callId: 'call-turn2-read', name: 'sekai_material_read', args: { documentId: document.id, expectedSha256: document.sha256 }, log: { turn: 2, step: 2 } })
  assert.equal(readResult.isError, false, JSON.stringify(readResult.error))
  const receipt = readReceipts(service.dataDir, story.id).at(-1)
  assert.equal(receipt.evidence.turn, 2, JSON.stringify(receipt.evidence))
  assert.equal(receipt.evidence.step, 2)
  assert.equal(receipt.evidence.turnStartSeq, 6)
})

test('rc.4: default-on stage2 consider gate stays per-agent and drops when disabled', async t => {
  const { service } = await setup(t)
  const offAgent = { id: 'session-dynamic', session: { id: 'session-dynamic' } }
  assert.equal(service.storyMeta(service.getBinding('session-dynamic').storyId).stage2.enabled, false)
  assert.equal(service.ctx.tools.getAll(offAgent).some(tool => tool.name === 'character_consider'), false, 'explicit stage2=false omits consider')

  const { story } = await service.createStory({
    title: 'default-stage2', mode: 'formal',
    opening: { continuation: '', rawPrompt: '开始', sections: {}, files: [], settings: {}, attachments: [] },
  })
  assert.equal(service.storyMeta(story.id).stage2.enabled, true, 'omitting stage2 keeps the default-on gate')
  await seedBinding(service, 'session-stage2', story.id)
  const agent = { id: 'session-stage2', session: { id: 'session-stage2' } }
  const scoped = createScope(service.ctx, agent)
  const noTurn = installMaterialTools(scoped.ctx, service, { nativeSession: { id: 'session-stage2' } })
  assert.equal(noTurn.available, true)
  assert.equal(noTurn.disposers.length, 4, 'default-on stage2 registers search/read/scene_seed/consider')
  assert.equal(service.ctx.tools.getAll(agent).filter(tool => tool.name === 'character_consider').length, 1)
  assert.equal(service.ctx.tools.getAll(offAgent).some(tool => tool.name === 'character_consider'), false, 'consider does not leak to another agent')

  const captured = ToolStep.capture(service.ctx.tools, agent)
  const refreshed = installMaterialTools(scoped.ctx, service, { nativeSession: agent.session, turn: 1, step: 1 })
  assert.equal(refreshed.deduped, true)
  assert.equal(refreshed.disposers.length, 4)
  assert.equal(service.ctx.tools.getAll(agent).filter(tool => tool.name === 'character_consider').length, 1, 'turn refresh keeps a single consider registration')
  assert.ok(captured.declarations.every(tool => service.ctx.tools.getAll(agent).includes(tool)), 'turn refresh keeps the consider definition identity')

  const meta = service.storyMeta(story.id)
  service.writeStoryMeta(story.id, { stage2: { ...meta.stage2, enabled: false } })
  const disabled = installMaterialTools(scoped.ctx, service, { nativeSession: agent.session, turn: 1, step: 2 })
  assert.equal(disabled.deduped, false)
  assert.equal(disabled.disposers.length, 3, 'disabling stage2 removes only consider on the next pre-step, leaving search/read/scene_seed')
  assert.equal(service.ctx.tools.getAll(agent).some(tool => tool.name === 'character_consider'), false)
  assert.ok(service.ctx.tools.getAll(agent).some(tool => tool.name === 'sekai_material_search'))
  assert.ok(service.ctx.tools.getAll(agent).some(tool => tool.name === 'sekai_material_read'))
  assert.ok(service.ctx.tools.getAll(agent).some(tool => tool.name === 'sekai_scene_seed'))
})

test('rc.4: claimed first-turn install lands before ToolStep.capture on a fresh unbound session', async t => {
  const root = mkdtempSync(join(tmpdir(), 'sekai-rc4-claimed-')); t.after(() => rmSync(root, { recursive: true, force: true }))
  const dataDir = join(root, 'data'); mkdirSync(dataDir)
  const ctx = new Context()
  const service = new RoleplayLabService(ctx, { dataDir, ruleIntegrity: 'production-r3' }, () => ({ active: [] }))
  new SystemPrompt(ctx, SystemPrompt.Config({}))
  new ToolsService(ctx)
  ctx.tools.setRoot(new NativeToolRegistry('test-root'))
  await service.start(); service.deployDefaultRules()
  service.journeyWorkspaceForSession = async () => ({ workspace: { id: 'ws-claimed', sessionIds: ['session-claimed'] } })
  service.ensureStorySession = async (storyId, { sessionId }) => {
    await seedBinding(service, sessionId, storyId)
    return service.getBinding(sessionId)
  }
  service.pinStoryTitle = () => {}
  applyAgent(ctx)

  const sessionId = 'session-claimed'
  const log = sessionLog([{ seq: 1, type: 'turn/start', data: { turn: 1 } }])
  const nativeSession = {
    id: sessionId, agentPreset: 'roleplay-lab', header: { id: sessionId, agentPreset: 'roleplay-lab' },
    isSeeded: false, inheritedEventCount: 0, snapshotEvents: log.snapshotEvents, append: log.append,
  }
  const agent = { id: sessionId, session: nativeSession }
  agent.ctx = createScope(ctx, agent).ctx
  assert.equal(service.getBinding(sessionId), null, 'fresh session starts unbound')
  assert.equal(service.nativeJourneyPending(sessionId), false)

  ctx.emit('agent/inbox/claimed', {
    agent, turn: { id: 'turn-1' },
    message: { id: 'm-author', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '故事从雨夜的车站开始。' }] },
  })

  assert.equal(service.nativeJourneyPending(sessionId), true, 'startNativeJourney marked its pending start synchronously')
  const captured = ToolStep.capture(ctx.tools, agent)
  const capturedNames = captured.declarations.map(tool => tool.name)
  for (const name of ['sekai_material_search', 'sekai_material_read', 'sekai_scene_seed', 'character_consider']) {
    assert.ok(capturedNames.includes(name), `rc.4 first-step capture includes ${name}; got ${capturedNames.join(',')}`)
  }
  for (let i = 0; i < 100 && !service.getBinding(sessionId); i++) await new Promise(resolve => setTimeout(resolve, 5))
  const binding = service.getBinding(sessionId)
  assert.ok(binding?.storyId, 'claimed handler created and bound the story')
  const searchResult = await executeCaptured(ctx.tools, agent, captured, { callId: 'call-claimed-search', name: 'sekai_material_search', args: { query: '丽奈' }, log: { turn: 1, step: 1 } })
  assert.equal(searchResult.isError, false, JSON.stringify(searchResult.error))
  assert.deepEqual(searchResult.value.documents, [], 'the captured first-step tool executed on the bound story instead of UNKNOWN_TOOL')
  assert.equal(service.nativeJourneyPending(sessionId), false, 'pending marker is cleared after the start settles')
  assert.match(service.storyMeta(binding.storyId).title, /故事从雨夜的车站开始/)
})

test('Phase 06 NPC search: hit and equivalent query reuse the result without another index search', async t => {
  const { service, executable } = await setup(t)
  const agent = { id: 'session-dynamic', session: { id: 'session-dynamic' } }
  const searchTool = await executable('sekai_material_search', agent)
  const library = service.materialLibrary
  const originalSearch = library.search.bind(library)
  let searches = 0
  library.search = args => { searches += 1; return originalSearch(args) }

  const first = await searchTool.execute({ query: '角色卡　丽奈' }, { agent, signal: AbortSignal.timeout(1000) })
  assert.equal(first.status, 'matched')
  assert.equal(first.documents.length, 1)
  assert.equal(first.documents[0].authority, 'external-reference-not-author-fact')
  assert.equal(first.reused, undefined)
  assert.match(first.guidance, /sekai_material_read with a returned documentId/)
  assert.match(first.guidance, /do not search the same name again/)
  assert.equal(searches, 1)

  const equivalent = await searchTool.execute({ query: ' 丽奈  角色卡 ' }, { agent, signal: AbortSignal.timeout(1000) })
  assert.equal(equivalent.status, 'matched')
  assert.equal(equivalent.reused, true)
  assert.equal(equivalent.documents.length, 1)
  assert.equal(equivalent.documents[0].sha256, first.documents[0].sha256)
  assert.match(equivalent.guidance, /do not search again for the same name/)
  assert.match(equivalent.guidance, /sekai_material_read with a returned documentId/)
  assert.equal(searches, 1, 'term order, width and whitespace variants did not execute another search')

  const bodyOnly = await searchTool.execute({ query: '丽奈', kind: 'body' }, { agent, signal: AbortSignal.timeout(1000) })
  assert.equal(bodyOnly.status, 'no_match')
  assert.equal(bodyOnly.documents.length, 0)
  assert.equal(searches, 2, 'a different filter still performs its normal search')
})

test('Phase 06 NPC search: no-match is explicit, bounded, and covers implied stricter retries', async t => {
  const { service, executable } = await setup(t)
  const agent = { id: 'session-dynamic', session: { id: 'session-dynamic' } }
  const searchTool = await executable('sekai_material_search', agent)
  const library = service.materialLibrary
  const originalSearch = library.search.bind(library)
  let searches = 0
  library.search = args => { searches += 1; return originalSearch(args) }

  const miss = await searchTool.execute({ query: '沈青' }, { agent, signal: AbortSignal.timeout(1000) })
  assert.equal(miss.status, 'no_match')
  assert.equal(miss.query, '沈青')
  assert.equal(miss.kind, null)
  assert.deepEqual(miss.documents, [])
  assert.equal(miss.authority, 'external-reference-not-author-fact')
  assert.equal(miss.catalog.authorizedDocuments, 1)
  assert.equal(miss.catalog.eligibleDocuments, 1)
  assert.deepEqual(miss.catalog.byKind, { character: 1 })
  assert.deepEqual(miss.catalog.names, ['丽奈_角色卡.md'])
  assert.equal(miss.catalog.namesTruncated, false)
  assert.match(miss.guidance, /ordinary NPC without a card can act and be narrated normally/)
  assert.match(miss.guidance, /Do not retry/)
  assert.equal('text' in miss.catalog, false, 'catalog contains names and counts only, never document bodies')
  assert.equal(searches, 1)

  const stricter = await searchTool.execute({ query: '沈青 角色卡' }, { agent, signal: AbortSignal.timeout(1000) })
  assert.equal(stricter.status, 'no_match')
  assert.equal(stricter.reused, true)
  assert.equal(stricter.reusedFrom, '沈青')
  assert.equal(stricter.catalog.eligibleDocuments, 1)
  assert.equal(searches, 1, 'a conjunction containing the empty query is provably empty; cache answered it')

  const kindFiltered = await searchTool.execute({ query: '沈青', kind: 'character' }, { agent, signal: AbortSignal.timeout(1000) })
  assert.equal(kindFiltered.status, 'no_match')
  assert.equal(kindFiltered.reused, true)
  assert.equal(kindFiltered.reusedFrom, '沈青')
  assert.equal(searches, 1, 'restricting an all-kind empty query to one kind cannot create a match')

  const allowedBroader = await searchTool.execute({ query: '沈' }, { agent, signal: AbortSignal.timeout(1000) })
  assert.equal(allowedBroader.status, 'no_match')
  assert.equal(allowedBroader.reused, undefined)
  assert.equal(searches, 2, 'a genuinely broader query still searches normally')
})

test('Phase 06 NPC search: narrowed kind search still searches other kinds and invalid input does not poison the cache', async t => {
  const { service, executable } = await setup(t)
  const agent = { id: 'session-dynamic', session: { id: 'session-dynamic' } }
  const search = await executable('sekai_material_search', agent)
  const emptyQuery = await search.execute({ query: '　 ', kind: 'character' }, { agent })
  assert.equal(emptyQuery.status, 'query_required')
  assert.deepEqual(emptyQuery.documents, [])
  assert.equal(emptyQuery.reused, undefined)
  const wrongKind = await search.execute({ query: '丽奈', kind: '角色卡' }, { agent })
  assert.equal(wrongKind.status, 'unknown_kind')
  assert.deepEqual(wrongKind.allowedKinds, ['character', 'body', 'supplement', 'world', 'time'])
  assert.equal(wrongKind.reused, undefined)
  const specificMiss = await search.execute({ query: '丽奈', kind: 'body' }, { agent })
  assert.equal(specificMiss.status, 'no_match')
  assert.equal(specificMiss.reused, undefined)
  const allKinds = await search.execute({ query: '丽奈' }, { agent })
  assert.equal(allKinds.status, 'matched')
  assert.equal(allKinds.documents.length, 1)
  assert.equal(allKinds.reused, undefined, 'an empty body-kind result must not suppress a wider all-kind search')
})

test('Phase 06 NPC search: additions, same-size content edits and revocation invalidate cached results immediately', async t => {
  const { service, executable, root } = await setup(t)
  const agent = { id: 'session-dynamic', session: { id: 'session-dynamic' } }
  const search = await executable('sekai_material_search', agent)
  const library = service.materialLibrary
  const originalSearch = library.search.bind(library)
  let searches = 0
  library.search = args => { searches += 1; return originalSearch(args) }
  const source = join(root, 'source')

  const beforeAdd = await search.execute({ query: '美绪' }, { agent })
  assert.equal(beforeAdd.status, 'no_match')
  assert.equal(beforeAdd.catalog.authorizedDocuments, 1)
  const added = join(source, '美绪_角色卡.md')
  writeFileSync(added, '# 美绪\n\n她很谨慎。\n')
  const afterAdd = await search.execute({ query: '美绪' }, { agent })
  assert.equal(afterAdd.status, 'matched', 'same-session miss cache is invalidated when a file is added inside the throttle window')
  assert.equal(afterAdd.reused, undefined)
  assert.equal(afterAdd.documents.length, 1)
  const firstSha = afterAdd.documents[0].sha256
  assert.equal(searches, 2)

  // Same byte length and same floored millisecond, different sub-millisecond mtime and content.
  utimesSync(added, 1700000000.0002, 1700000000.0002)
  const oldVersion = await search.execute({ query: '美绪' }, { agent })
  assert.equal(oldVersion.status, 'matched')
  assert.equal(oldVersion.reused, undefined, 'a metadata-only change is a new library snapshot, even with identical bytes')
  const oldSha = oldVersion.documents[0].sha256
  assert.equal(oldSha, firstSha)
  writeFileSync(added, '# 美绪\n\n她更克制。\n')
  utimesSync(added, 1700000000.0008, 1700000000.0008)
  const edited = await search.execute({ query: '美绪' }, { agent })
  assert.equal(edited.status, 'matched')
  assert.equal(edited.reused, undefined)
  assert.notEqual(edited.documents[0].sha256, oldSha, 'sub-millisecond mtime edits cannot reuse the old document version')
  assert.equal(searches, 4)

  // An in-place update that keeps both the byte length and the old mtime must still
  // refresh by content hash before deciding whether cached search results are current.
  const frozenStat = statSync(added)
  const editedSha = edited.documents[0].sha256
  const rewritten = readFileSync(added, 'utf8').replace('更克制', '更安静')
  assert.equal(Buffer.byteLength(rewritten), Buffer.byteLength(readFileSync(added)))
  writeFileSync(added, rewritten)
  utimesSync(added, frozenStat.atime, frozenStat.mtime)
  const preservedMetadata = await search.execute({ query: '美绪' }, { agent })
  assert.equal(preservedMetadata.reused, undefined)
  assert.notEqual(preservedMetadata.documents[0].sha256, editedSha, 'content, not only stat metadata, is the source of truth')
  assert.equal(searches, 5)

  const rootId = library.data.roots.find(item => item.enabled).id
  library.revoke(rootId)
  const revoked = await search.execute({ query: '美绪' }, { agent })
  assert.equal(revoked.status, 'no_match')
  assert.deepEqual(revoked.documents, [])
  assert.equal(revoked.reused, undefined)
  assert.equal(revoked.catalog.authorizedDocuments, 0)
  assert.equal(searches, 6, 'revocation invalidates the cache, runs a fresh search, and gives an explicit empty-library result')
})
