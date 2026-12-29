import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'

import { RoleplayLabService } from '../index.js'
import { appendEvent, buildTurnEvent, retractEvent } from '../store.js'
import { MemoryIndex, buildNarrativeFactDocs, selectNarrativeFacts, NARRATIVE_FACT_BUDGET_CHARS } from '../memory.js'
import { STAGE2_FIELDS, prepareContext } from '../context-lifecycle.js'

const CARDS = [{ id: 'linlan', name: '林岚' }]
const WORLD_SENTENCE = '巷口积水漫过路缘，修伞铺门口的旧灯箱换成了蓝色。'
const NPC_SENTENCE = '林岚把伞往门边挪了半步。'
const QUOTED_SENTENCE = '“我昨天根本没去过那家店。”林岚说。'
const PLAYER_SENTENCE = '你伸手把伞拿起来。'

async function makeService(t) {
  const ctx = new Context()
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-world-continuity-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const service = new RoleplayLabService(ctx, { dataDir, ruleIntegrity: 'production-r3' }, () => ({ active: [] }))
  await service.start()
  service.deployDefaultRules()
  return { service, dataDir }
}

async function makeStory(service) {
  const { story } = await service.createStory({
    title: '叙事证据连续性', mode: 'formal', cardIds: CARDS.map(card => card.id),
    viewpointCardId: null, playerCardId: null, stage2: { enabled: true },
    opening: { continuation: '', rawPrompt: '开始', sections: {}, files: [], settings: {}, attachments: [] },
  })
  await service.updateScene(story.id, {
    time: '上午 09:20', location: '玉林巷口', presence: { status: 'listed', names: ['林岚'] },
  })
  return { storyId: story.id, dir: service.storyDir(story.id) }
}

test('narrative evidence docs preserve verbatim text, source, timing and authority without certifying facts', () => {
  const text = `${WORLD_SENTENCE}${NPC_SENTENCE}${QUOTED_SENTENCE}${PLAYER_SENTENCE}`
  const event = buildTurnEvent({ storyId: 's1', sessionId: 'sess', turnSeq: 1, messageSeq: 7, assistantText: text, authorText: '' })
  event.id = 'e-000001'
  event.seq = 1
  event.status = 'committed'
  event.storyTime = '上午 09:20'
  event.location = '玉林巷口'
  const { docs } = buildNarrativeFactDocs({
    events: [event], cast: CARDS, authorAliases: ['你', '我'], playerCardId: null,
  })
  assert.ok(docs.length >= 1)
  const joined = docs.map(doc => doc.text).join('')
  assert.ok(joined.includes(WORLD_SENTENCE))
  assert.ok(joined.includes(NPC_SENTENCE))
  assert.ok(joined.includes(QUOTED_SENTENCE))
  assert.equal(joined.includes(PLAYER_SENTENCE), false, '玩家/作者角色已给动作不得混入客观叙事证据')
  for (const doc of docs) {
    assert.equal(doc.evidenceId, event.id)
    assert.equal(doc.storyTime, '上午 09:20')
    assert.equal(doc.location, '玉林巷口')
    assert.equal(doc.authority, 'prose')
    assert.equal(doc.semanticAuthority, 'historical-narrative-evidence-not-certified-fact')
    assert.equal(doc.recallClass, 'narrative-fact')
  }
  assert.ok(docs.some(doc => doc.hasQuotedSpeech), '含对白引语的片段必须标记含引语')
  const index = new MemoryIndex(docs)
  const hits = selectNarrativeFacts(index, '修伞铺 旧灯箱 积水')
  assert.ok(hits.hits.some(hit => hit.text.includes(WORLD_SENTENCE)))
  assert.equal(selectNarrativeFacts(index, '修伞铺 旧灯箱 积水', { excludeEventIds: [event.id] }).hits.length, 0)
  const tight = selectNarrativeFacts(index, '修伞铺 旧灯箱 积水', { budgetChars: 20 })
  assert.equal(tight.usedChars <= 20, true)
  assert.ok(tight.excluded.some(item => item.reason === 'budget-overflow'))
  assert.equal(NARRATIVE_FACT_BUDGET_CHARS, 800)
})

test('prompt assembly injects frame-labelled narrative evidence but never grants character knowledge', async (t) => {
  const { service } = await makeService(t)
  const { storyId, dir } = await makeStory(service)
  const text = `${WORLD_SENTENCE}${NPC_SENTENCE}${QUOTED_SENTENCE}`
  const entry = appendEvent(dir, buildTurnEvent({
    storyId, sessionId: 's-evidence', turnSeq: 1, messageSeq: 11, assistantText: text, authorText: '',
  })).entry
  const parts = service.promptPartsForStory(storyId, { sessionId: 's-evidence', query: '修伞铺 灯箱' })
  assert.ok(parts.narrativeFacts.includes('【相关历史叙事证据（原文摘录；非认证客观事实）】'))
  assert.ok(parts.narrativeFacts.includes(WORLD_SENTENCE))
  assert.ok(parts.narrativeFacts.includes(entry.id))
  assert.ok(parts.narrativeFacts.includes('含引语'))
  assert.equal(parts.cognition.includes(WORLD_SENTENCE), false, '叙事证据不得进入人物认知视图')
  assert.equal(service.knowledgeView(storyId).facts.some(fact => fact.proposition.includes(WORLD_SENTENCE)), false)
  assert.ok(parts.inputPermissionNote.includes('本轮输入权限核对'))
  assert.ok(!parts.inputPermissionNote.includes('上方') && !parts.inputPermissionNote.includes('下方'))
  assert.ok(!parts.inputPermissionNote.includes('打电话求复职'))
  assert.ok(parts.meta.narrativeFactHash)
  assert.ok(parts.meta.narrativeFactHits >= 1)
  assert.ok(parts.meta.clockAnchorHint)
  assert.equal(parts.meta.clockAnchorHint.anchors[0].clock, '09:20')

  // Retraction removes the source from active narrative evidence without rewriting history.
  retractEvent(dir, entry.id, { reason: '更正' })
  const after = service.promptPartsForStory(storyId, { sessionId: 's-evidence', query: '修伞铺 灯箱' })
  assert.equal(after.narrativeFacts.includes(WORLD_SENTENCE), false)
  assert.equal(readFileSync(join(dir, 'scene.json'), 'utf8').includes('09:20'), true)
})

test('M6C: narrative history and scene-seed excerpts never bypass secret viewpoint redaction', async (t) => {
  const { service } = await makeService(t)
  const cards = [{ id: 'alice', name: '爱丽丝' }, { id: 'bob', name: '鲍勃' }]
  const secret = '保险箱密码是4721'
  const { story } = await service.createStory({
    title: '叙事秘密视角隔离', mode: 'formal', cardIds: ['alice', 'bob'], viewpointCardId: 'bob',
    playerCardId: null, stage2: { enabled: true },
    opening: { continuation: '', rawPrompt: '开始', sections: {}, files: [], settings: {}, attachments: [] },
  })
  const storyId = story.id
  const dir = service.storyDir(storyId)
  await service.updateScene(storyId, {
    time: '夜里 23:10', location: '上锁的书房', presence: { status: 'listed', names: ['爱丽丝', '鲍勃'] },
  })
  // 作者设定：爱丽丝知道密码，鲍勃被明确排除；故事当前以鲍勃为叙事视角。
  appendEvent(dir, {
    id: 'e-author-secret', seq: 1, storyId, kind: 'author', authority: 'author', derivation: 'author-edit',
    status: 'committed', summary: '作者设定秘密', facts: [{ proposition: secret }],
    knowledgeEffects: [{ who: 'alice', proposition: secret, source: 'witnessed' }],
    secretFrom: ['bob'], evidence: {},
  })
  const prose = `书房里只亮着一盏台灯。爱丽丝低声念出${secret}，随后把纸条折好。`
  appendEvent(dir, buildTurnEvent({
    storyId, sessionId: 's-secret-view', turnSeq: 1, messageSeq: 23, assistantText: prose, authorText: '',
  }))

  // 原文仍作为历史保存，并带上与结构化记忆同源的限知元数据；只是不允许注入鲍勃视角。
  const cached = service.memoryDocsFor(storyId)
  const secretDoc = cached.narrativeDocs.find(doc => String(doc.text).includes(secret))
  assert.ok(secretDoc, '秘密原文不应被从历史索引删除')
  assert.ok(Array.isArray(secretDoc.secretFrom) && secretDoc.secretFrom.includes('bob'))
  const parts = service.promptPartsForStory(storyId, {
    sessionId: 's-secret-view', query: '保险箱 密码 4721 爱丽丝',
  })
  assert.equal(parts.narrativeFacts.includes('4721'), false)
  assert.equal(parts.narrativeFacts.includes('把纸条折好'), false)
  assert.equal(parts.meta.narrativeFactHits, 0)
  const seed = service.sceneSeedToolPayload({ storyId, query: '保险箱 密码 4721 爱丽丝' })
  assert.equal(JSON.stringify(seed).includes('4721'), false)
  assert.equal(service.knowledgeView(storyId).facts.find(fact => fact.proposition === secret)?.secretFrom.includes('bob'), true)
})

test('narrative evidence cache invalidates when host text evidence becomes available or changes', async (t) => {
  const { service } = await makeService(t)
  const { storyId, dir } = await makeStory(service)
  appendEvent(dir, buildTurnEvent({
    storyId, sessionId: 's-evidence', turnSeq: 1, messageSeq: 11,
    assistantText: `${WORLD_SENTENCE}${NPC_SENTENCE}`, authorText: '',
  }))
  const unavailable = service.memoryDocsFor(storyId)
  const originalCtx = service.ctx
  const originalSessionForStory = service.sessionForStory
  const nativeEvents = [{ seq: 1, type: 'user/message', data: { id: 'native-message-1' } }]
  const session = { id: 'host-session-evidence', header: { id: 'host-session-evidence' }, snapshotEvents: () => nativeEvents }
  try {
    service.ctx = {
      get(name) {
        if (name === 'agents') return { get: id => id === 'host-session-evidence' ? { session } : undefined }
        if (name === 'sessions') return { get: id => id === 'host-session-evidence' ? session : undefined }
        return originalCtx.get?.(name)
      },
    }
    service.sessionForStory = () => 'host-session-evidence'
    const available = service.memoryDocsFor(storyId)
    assert.notEqual(available.key, unavailable.key)
    assert.notEqual(available, unavailable, 'must rebuild rather than reuse the host-evidence-missing index')
    nativeEvents.push({ seq: 2, type: 'assistant/message', data: { id: 'native-message-2' } })
    const changed = service.memoryDocsFor(storyId)
    assert.notEqual(changed.key, available.key)
    assert.notEqual(changed, available)
  } finally {
    service.ctx = originalCtx
    service.sessionForStory = originalSessionForStory
  }
})

test('context frame field order, revision identity and lifecycle=false fallback are coherent', async (t) => {
  const { service } = await makeService(t)
  const { storyId } = await makeStory(service)
  const materialIndex = STAGE2_FIELDS.indexOf('materialContext')
  assert.equal(STAGE2_FIELDS[materialIndex + 1], 'narrativeFacts')
  assert.equal(STAGE2_FIELDS.at(-1), 'inputPermissionNote')
  const parts = service.promptPartsForStory(storyId, { query: '玉林巷口' })
  const frame = prepareContext('s-frame', parts, { turn: 1, step: 1 })
  assert.ok(frame.content[0].text.includes('【本轮输入权限核对'))
  assert.equal(prepareContext('s-frame', parts, { turn: 1, step: 1 }).source.revision, frame.source.revision)
})

test('P5-TOOL-OPT: sceneSeedToolPayload omits duplicate rules when Seed in system and includes them mid-scene otherwise', async t => {
  const { service } = await makeService(t)
  const { story } = await service.createStory({
    title: '工具去重分支', mode: 'formal', cardIds: ['linlan'],
    playerCardId: null,
    opening: { continuation: '', rawPrompt: '开始', sections: {}, files: [], settings: {}, attachments: [] },
  })
  const storyId = story.id
  // Turn 1: scene time/light/sound all empty, 0 committed turns -> Seed in system prompt -> omit duplicate rules text
  const p1 = service.sceneSeedToolPayload({ storyId, query: '巷口' })
  assert.equal(p1.seedRulesStatus, 'already-in-system-prompt')
  assert.equal(p1.seedRules, '')
  assert.equal(p1.seedSha256.length, 64)

  // 1 committed turn -> narrativeEstablished true, Seed retired from system -> tool includes rules for mid-scene use
  appendEvent(service.storyDir(storyId), buildTurnEvent({
    storyId, sessionId: 's1', turnSeq: 1, messageSeq: 10,
    assistantText: '巷口积水漫过路缘，灯箱换成了蓝色。', authorText: '',
  }))
  const p2 = service.sceneSeedToolPayload({ storyId, query: '巷口 灯箱' })
  assert.equal(p2.seedRulesStatus, 'included')
  assert.equal(p2.seedRules, service.rulePack.seedText)
  assert.ok(JSON.stringify(p2).length < 8000)
})
