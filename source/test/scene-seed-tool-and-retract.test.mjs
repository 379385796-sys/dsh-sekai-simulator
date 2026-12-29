import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolsService } from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry, ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import { createScope } from '@deepseek-ai/dsh-scope'

import { RoleplayLabService } from '../index.js'
import { appendEvent, buildTurnEvent } from '../store.js'
import { installMaterialTools } from '../material-tools.js'
import { forkInheritDigest } from '../snapshot-identity.js'
import { loadRulePack, loadWorldAddendum, WORLD_ADDENDUM_POLICY } from '../rule-pack.js'
import { seedBinding } from './fixtures/seed-binding.mjs'

const sha = text => createHash('sha256').update(text, 'utf8').digest('hex')
const CARDS = [{ id: 'linlan', name: '林岚' }]

async function makeService(t) {
  const ctx = new Context()
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-seed-retract-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const service = new RoleplayLabService(ctx, { dataDir, ruleIntegrity: 'production-r3' }, () => ({ active: [] }))
  await service.start()
  service.deployDefaultRules()
  return { service, dataDir }
}

async function makeStory(service) {
  const { story } = await service.createStory({
    title: '场景工具与撤回', mode: 'formal', cardIds: CARDS.map(card => card.id),
    viewpointCardId: 'linlan', playerCardId: 'linlan', stage2: { enabled: true },
    opening: { continuation: '', rawPrompt: '开始', sections: {}, files: [], settings: {}, attachments: [] },
  })
  await service.updateScene(story.id, {
    time: '上午 09:20', location: '玉林巷口', light: '散射天光', sound: '电动车铃声', presence: { status: 'listed', names: ['林岚'] },
  })
  return { storyId: story.id, dir: service.storyDir(story.id) }
}

function snapshotDir(dir) {
  const out = {}
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    if (!name.isFile()) continue
    out[name.name] = sha(readFileSync(join(dir, name.name), 'utf8'))
  }
  return out
}

test('sekai_scene_seed returns pinned Seed card and continuity inputs without modifying any story file', async (t) => {
  const { service } = await makeService(t)
  const { storyId, dir } = await makeStory(service)
  appendEvent(dir, buildTurnEvent({
    storyId, sessionId: 's-tool', turnSeq: 1, messageSeq: 21,
    assistantText: '巷口积水漫过路缘，修伞铺门口的旧灯箱换成了蓝色。', authorText: '',
  }))
  const before = snapshotDir(dir)
  const payload = service.sceneSeedToolPayload({ storyId, query: '修伞铺 灯箱' })
  assert.equal(payload.schema, 'sekai-scene-seed-input/1')
  assert.equal(payload.seedRules, service.rulePack.seedText)
  assert.equal(payload.seedSha256, sha(service.rulePack.seedText))
  assert.equal(payload.authorSceneBaseline.scene.location, '玉林巷口')
  assert.equal(payload.authorSceneBaseline.confirmed, true)
  assert.equal(payload.authorSceneBaseline.sceneVersion, service.storyMeta(storyId).sceneVersion)
  assert.equal(payload.worldAnchor.status, 'absent')
  assert.ok(payload.narrativeWorldFacts.text.includes('修伞铺门口的旧灯箱换成了蓝色'))
  assert.ok(payload.narrativeWorldFacts.evidenceIds.includes('e-000001'))
  assert.ok(JSON.stringify(payload).length < 8000)
  assert.deepEqual(snapshotDir(dir), before, '场景种子工具必须纯只读')

  // rc.4 tool registration + ToolStep.capture identity + execution
  new SystemPrompt(service.ctx, SystemPrompt.Config({}))
  new ToolsService(service.ctx)
  service.ctx.tools.setRoot(new NativeToolRegistry('test-root'))
  await seedBinding(service, 'session-seed-tool', storyId)
  const agent = { id: 'session-seed-tool', session: { id: 'session-seed-tool' } }
  const scoped = createScope(service.ctx, agent)
  installMaterialTools(scoped.ctx, service, { nativeSession: agent.session })
  const captured = ToolStep.capture(service.ctx.tools, agent)
  assert.ok(captured.declarations.map(tool => tool.name).includes('sekai_scene_seed'))
  const batch = await service.ctx.tools.execute({
    calls: [{ type: 'tool-call', id: 'call-seed', name: 'sekai_scene_seed', arguments: JSON.stringify({ query: '修伞铺' }) }],
    signal: AbortSignal.timeout(3000), agent, toolStep: captured,
  })
  const result = batch.results[0]?.result
  assert.equal(result.isError, false, JSON.stringify(result.error))
  const rendered = typeof result.value === 'string' ? result.value : JSON.stringify(result.value ?? '')
  assert.ok(rendered.includes('sekai-scene-seed-input/1'))
  assert.ok(rendered.includes('修伞铺'))
  assert.deepEqual(snapshotDir(dir), before)
})

test('provenance retract cleans exact proposal state writes, protects author edits and is safe on duplicate/missing provenance', async (t) => {
  const { service } = await makeService(t)
  const { storyId, dir } = await makeStory(service)
  const appendText = '\n- 自动确认：外部岗位已给他人。'
  const proposal = service.createProposal(storyId, {
    summary: '提案状态追加', changes: [{ target: 'state', op: 'append', text: appendText }],
  })
  const accepted = await service.resolveProposal(storyId, proposal.id, { decision: 'accept' })
  assert.equal(accepted.resolved, proposal.id)
  const confirmedEventId = readFileSync(join(dir, 'proposals.jsonl'), 'utf8')
    .split('\n').filter(Boolean).map(line => JSON.parse(line)).find(row => row.kind === 'decision' && row.proposalId === proposal.id)?.proposalId
  assert.equal(confirmedEventId, proposal.id)
  const provenance = JSON.parse(readFileSync(join(dir, 'state-provenance.json'), 'utf8'))
  assert.equal(provenance.entries.length, 1)
  assert.ok(provenance.entries[0].eventId.startsWith('e-'))
  assert.ok(Array.isArray(provenance.entries[0].hunks) && provenance.entries[0].hunks.length === 1)
  assert.ok(provenance.entries[0].hunks[0].afterText.includes('- 自动确认：外部岗位已给他人。'))
  const provPath = join(dir, 'state-provenance.json')
  const digestWithProvenance = forkInheritDigest(dir, service.storyMeta(storyId))
  const savedProvenance = readFileSync(provPath, 'utf8')
  unlinkSync(provPath)
  assert.equal(forkInheritDigest(dir, service.storyMeta(storyId)), digestWithProvenance, 'provenance 边车文件不参与 forkInheritDigest')
  writeFileSync(provPath, savedProvenance, 'utf8')
  assert.equal(readFileSync(join(dir, 'state.md'), 'utf8').includes('外部岗位已给他人'), true)

  const retract = await service.retractFact(storyId, provenance.entries[0].eventId, { reason: '作者撤回' })
  assert.equal(retract.stateCleanup.status, 'cleaned')
  assert.equal(readFileSync(join(dir, 'state.md'), 'utf8').includes('外部岗位已给他人'), false)
  assert.equal(JSON.parse(readFileSync(join(dir, 'scene.json'), 'utf8')).time, '上午 09:20')
  const duplicate = await service.retractFact(storyId, provenance.entries[0].eventId, { reason: '重复撤回' })
  assert.equal(duplicate.stateCleanup.status, 'already-reverted')

  // Author manually edits the appended line before retraction: never force-delete.
  const proposal2 = service.createProposal(storyId, {
    summary: '第二提案', changes: [{ target: 'state', op: 'append', text: '\n- 提案行：原内容。' }],
  })
  await service.resolveProposal(storyId, proposal2.id, { decision: 'accept' })
  const prov2 = JSON.parse(readFileSync(join(dir, 'state-provenance.json'), 'utf8'))
  const entry2 = prov2.entries.find(item => item.proposalId === proposal2.id)
  await service.updateState(storyId, readFileSync(join(dir, 'state.md'), 'utf8').replace('提案行：原内容。', '提案行：作者后来亲手改写为新的真实情况。'))
  const conflict = await service.retractFact(storyId, entry2.eventId, { reason: '测试冲突' })
  assert.equal(conflict.stateCleanup.status, 'conflict')
  assert.equal(readFileSync(join(dir, 'state.md'), 'utf8').includes('作者后来亲手改写为新的真实情况'), true, '作者后续编辑必须保留')

  // Missing provenance (e.g. Fork child / snapshot restore with unclear attribution): fail closed without deleting.
  unlinkSync(join(dir, 'state-provenance.json'))
  const untracked = await service.retractFact(storyId, entry2.eventId, { reason: '来源不明' })
  assert.equal(untracked.stateCleanup.status, 'untracked')
  assert.equal(readFileSync(join(dir, 'state.md'), 'utf8').includes('作者后来亲手改写为新的真实情况'), true)
  assert.equal(existsSync(join(dir, 'state-provenance.json')), false)
})
