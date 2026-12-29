import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { RoleplayLabService } from '../index.js'
import { appendEvent, buildTurnEvent } from '../store.js'
import { attachSecretVisibility, classifyCharacterMemoryVisibility, classifyMemoryVisibility } from '../memory-visibility.js'
import { conservativeOverlap, partialOverlap, weakOverlap } from '../evidence-link.js'

const CARDS = [
  { id: 'reina', name: '高坂丽奈' },
  { id: 'kumiko', name: '黄前久美子' },
  { id: 'b', name: 'B角色' },
]
const FACT = '备用钥匙藏在花盆下面'
const NARRATION = '丽奈把备用钥匙藏进花盆底下。'

async function makeService() {
  const ctx = new Context()
  class Sessions extends Service {
    constructor(c) { super(c, 'sessions') }
    get() { return undefined }
    list() { return [] }
  }
  new Sessions(ctx)
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-p0-1-'))
  const service = new RoleplayLabService(ctx, { dataDir, contextLifecycle: true }, () => ({ active: [] }))
  service.sessionPreset = () => ({ available: true, preset: 'roleplay-lab' })
  await service.start()
  mkdirSync(join(dataDir, 'cards'), { recursive: true })
  for (const card of CARDS) writeFileSync(join(dataDir, 'cards', `${card.id}.md`), `# 角色卡：${card.name}\n\n## 目标\n- 参与社团。\n`, 'utf8')
  service.reloadCards()
  return service
}

function secretKnowledge(proposition) {
  return {
    facts: [{
      id: 'k-0001', proposition, secretFrom: ['b'], watch: [],
      knownBy: [{ cardId: 'alice', source: 'witnessed', eventId: 'e-1' }],
    }],
    retractedFacts: [],
  }
}

async function seedStory(service, viewpointCardId, title) {
  const created = await service.createStory({
    title, mode: 'formal',
    cardIds: CARDS.map(card => card.id), viewpointCardId, stage2: { enabled: true },
  })
  const storyId = created.story?.id ?? created.id
  const dir = service.storyDir(storyId)
  await service.updateScene(storyId, {
    time: '夜', location: '社办',
    presence: { status: 'listed', names: CARDS.map(card => card.name) },
  })
  service.appendAuthorEvent(storyId, {
    summary: `作者事实：${FACT}（暂不告诉 B 角色）。`,
    facts: [{ proposition: FACT }],
    knowledgeEffects: [
      { who: 'reina', proposition: FACT, source: 'witnessed' },
      { who: 'kumiko', proposition: FACT, source: 'told' },
    ],
    secretFrom: ['b'],
  })
  // 使用真实 Turn 构建路径：摘要取 assistantText 首行，且 turn 自身 secretFrom 为空。
  const turn = buildTurnEvent({
    storyId, sessionId: 's-p0-1', turnSeq: 1, messageSeq: 1,
    assistantText: NARRATION, authorText: '', actors: ['reina'],
    scene: { time: '夜', location: '社办' }, stateVersion: 1, sceneVersion: 1,
  })
  const t1 = appendEvent(dir, turn).entry
  for (const text of ['久美子整理会议记录。', '丽奈先离开社办。']) {
    appendEvent(dir, {
      storyId, kind: 'turn', authority: 'prose', derivation: 'deterministic', turnId: `turn-${text.length}`,
      summary: text, authorScope: '', actors: [], facts: [], knowledgeEffects: [], secretFrom: [],
      evidence: { quote: text, authorChars: 0 },
    })
  }
  return { storyId, dir, t1 }
}

const SHORT_FACT = '丽奈死了'
const SHORT_NARRATION = '丽奈已经死了。'

async function seedShortStory(service, viewpointCardId, title) {
  const created = await service.createStory({
    title, mode: 'formal',
    cardIds: CARDS.map(card => card.id), viewpointCardId, stage2: { enabled: true },
  })
  const storyId = created.story?.id ?? created.id
  const dir = service.storyDir(storyId)
  await service.updateScene(storyId, {
    time: '夜', location: '社办',
    presence: { status: 'listed', names: CARDS.map(card => card.name) },
  })
  service.appendAuthorEvent(storyId, {
    summary: `作者事实：${SHORT_FACT}（暂不告诉 B 角色）。`,
    facts: [{ proposition: SHORT_FACT }],
    knowledgeEffects: [
      { who: 'reina', proposition: SHORT_FACT, source: 'witnessed' },
      { who: 'kumiko', proposition: SHORT_FACT, source: 'told' },
    ],
    secretFrom: ['b'],
  })
  const turn = buildTurnEvent({
    storyId, sessionId: 's-p0-1-short', turnSeq: 1, messageSeq: 1,
    assistantText: SHORT_NARRATION, authorText: '', actors: ['reina'],
    scene: { time: '夜', location: '社办' }, stateVersion: 1, sceneVersion: 1,
  })
  const t1 = appendEvent(dir, turn).entry
  appendEvent(dir, {
    storyId, kind: 'turn', authority: 'prose', derivation: 'deterministic', turnId: 'turn-short-plain',
    summary: '久美子整理会议记录。', authorScope: '', actors: [], facts: [], knowledgeEffects: [], secretFrom: [],
    evidence: { quote: '久美子整理会议记录。', authorChars: 0 },
  })
  appendEvent(dir, {
    storyId, kind: 'turn', authority: 'prose', derivation: 'deterministic', turnId: 'turn-short-nameonly',
    summary: '丽奈走进教室。', authorScope: '', actors: [], facts: [], knowledgeEffects: [], secretFrom: [],
    evidence: { quote: '丽奈走进教室。', authorChars: 0 },
  })
  return { storyId, dir, t1 }
}

test('P0-1：turn 摘要/旁白复述受限事实时，B 记忆与 consideration 不泄漏，知情者仍保留', async () => {
  const service = await makeService()
  const { storyId, t1 } = await seedStory(service, 'b', 'P0-1 旁白')

  const viewB = service.memoryView(storyId, { query: '备用钥匙 花盆 会议记录 社办' })
  assert.ok(!viewB.frame.includes('备用钥匙'), 'B 记忆帧不得含旁白复述的秘密')
  assert.ok(!viewB.frame.includes('花盆'), 'B 记忆帧不得含秘密载体')
  assert.ok(!viewB.frame.includes(NARRATION), 'B 记忆帧不得含受限旁白原文')
  const t1Hit = (viewB.hits ?? []).find(item => item.id === t1.id)
  assert.equal(t1Hit, undefined, 'B 检索不得命中被复述秘密的 turn')
  assert.ok((viewB.excluded ?? []).some(item => item.id === t1.id), 'B 视角应记录该 turn 的可见性排除')

  const captured = {}
  service.considerationCall = async (request, config, meta) => {
    captured[meta.characterId] = request
    return {
      ok: true,
      text: JSON.stringify({ characterId: meta.characterId, decision: 'none', reason: '测试不行动', evidence: [] }),
      provider: 'fake-provider', model: 'fake-model',
    }
  }
  // 第一故事以 B 为视角时 B 属作者控制，character_consider 按设计拒绝；另建非作者控制视角的故事验证。
  const considerationStory = await seedStory(service, 'reina', 'P0-1 旁白-考量')
  const b = await service.considerCharacter(considerationStory.storyId, { characterId: 'b' })
  assert.equal(b.ok, true)
  assert.ok(captured.b?.user, 'B consideration 应生成 user 提示')
  const bPrompt = JSON.stringify(captured.b)
  assert.ok(!bPrompt.includes('备用钥匙'), 'B consideration 不得读取被复述的秘密')
  assert.ok(!bPrompt.includes('花盆'), 'B consideration 不得读取秘密载体')
  assert.ok(!bPrompt.includes(NARRATION), 'B consideration 不得读取受限旁白原文')
  assert.ok(captured.b.user.includes('久美子整理会议记录'), '普通公开旁白必须保持对 B 可见')

  const k = await service.considerCharacter(considerationStory.storyId, { characterId: 'kumiko' })
  assert.equal(k.ok, true)
  assert.ok(captured.kumiko?.user?.includes('备用钥匙'), '被作者告知的久美子仍应保留该知识，不能因修复泄漏而抹掉')
  assert.ok(captured.kumiko.user.includes(NARRATION) || captured.kumiko.user.includes(FACT), '知情者应保留受限旁白的可用文本')
})

test('P0-1 负控：同型不同数字或相反地点的旁白不得被保守重合误绑为秘密', () => {
  const A = '北侧仓库的暗门密码是 4721'
  const facts = [
    { proposition: A },
    { proposition: '备用钥匙藏在花盆下面' },
  ]
  for (const fact of facts) {
    assert.equal(conservativeOverlap('南侧仓库的暗门密码是 6602', fact), null)
    assert.equal(conservativeOverlap('南侧仓库的暗门密码是 4721', fact), null)
    assert.equal(conservativeOverlap('北侧仓库的暗门密码是 6602', fact), null)
    assert.equal(conservativeOverlap('备用钥匙藏在抽屉下面', fact), null)
  }
  const wrongNumber = attachSecretVisibility(
    [{ id: 'd1', kind: 'turn', text: '南侧仓库的暗门密码是 6602。' }],
    secretKnowledge(A),
  )[0]
  assert.equal((wrongNumber.factBindings ?? []).length, 0, '不同事实不得因共享“仓库/暗门密码”字面而被绑定')
  const wrongPlace = attachSecretVisibility(
    [{ id: 'd2', kind: 'turn', text: '南侧仓库的暗门密码是 4721。' }],
    secretKnowledge(A),
  )[0]
  assert.equal((wrongPlace.factBindings ?? []).length, 0, '相反地点不得绑定同一秘密')

  const paraphrase = attachSecretVisibility(
    [{ id: 'd3', kind: 'turn', text: '北侧仓库暗门密码是 4721。' }],
    secretKnowledge(A),
  )[0]
  assert.equal(paraphrase.factBindings?.length, 1)
  assert.equal(paraphrase.factBindings[0].basis, 'conservative-overlap')
})

test('P0-1 正控：同一事实的旁白改写可绑定，片段/异事实不升级', () => {
  const hidden = { proposition: '备用钥匙藏在花盆下面' }
  assert.equal(conservativeOverlap('备用钥匙藏在花盆底下。', hidden)?.basis, 'conservative-overlap')
  assert.equal(conservativeOverlap('备用钥匙在门垫下。', hidden), null, '只有关键词的异事实不得绑定')
  assert.equal(conservativeOverlap('花盆底下有备用钥匙。', hidden), null, '片段不足时保持未绑定，不冒充完整命题')
  assert.equal(partialOverlap('花盆底下有备用钥匙。', hidden)?.basis, 'partial-overlap', '无法可靠绑定的中等重合改写只能产出 undetermined 诊断')
  assert.equal(conservativeOverlap('丽奈把备用钥匙藏进花盆底下。', hidden)?.basis, 'conservative-overlap')
})

test('P0-1：无秘密文档不被附加限制，CharacterView 复用同一可见性语义', () => {
  const docs = [{ id: 'plain', kind: 'turn', text: '久美子整理会议记录。' }]
  const unchanged = attachSecretVisibility(docs, {
    facts: [{ id: 'f0', proposition: '会议记录在社办', secretFrom: [], knownBy: [] }],
    retractedFacts: [],
  })
  assert.equal(unchanged[0].factBindings ?? undefined, undefined)
  const viewer = { id: 'b', name: 'B角色' }
  assert.equal(classifyCharacterMemoryVisibility(unchanged[0], 'b', CARDS).verdict, 'show')

  const secretDoc = attachSecretVisibility(
    [{ id: 'secret', kind: 'turn', text: '备用钥匙藏在花盆下面。' }],
    secretKnowledge(FACT),
  )[0]
  assert.equal(classifyCharacterMemoryVisibility(secretDoc, 'alice', CARDS).verdict, 'scope')
  assert.equal(classifyCharacterMemoryVisibility(secretDoc, 'b', CARDS).verdict, 'redact')
  assert.equal(classifyCharacterMemoryVisibility(secretDoc, '', CARDS).verdict, 'redact')
  assert.equal(classifyCharacterMemoryVisibility({ ...secretDoc, bindingUndetermined: [{ factId: 'k-0001' }] }, 'alice', CARDS).verdict, 'undetermined')
  // 审计未决即使没有 secretFrom 快照也不得 public；公开分类器与 CharacterView 同一边界。
  const auditUndetermined = { id: 'audit', kind: 'turn', text: '旁白未能可靠归属说话人。', auditUndetermined: [{ reason: 'speaker-unresolved' }] }
  assert.equal(classifyMemoryVisibility(auditUndetermined, { determinate: true, viewpointCardId: 'b', presentCardIds: ['b'], reason: 'character' }, CARDS).verdict, 'undetermined')
  assert.equal(classifyCharacterMemoryVisibility(auditUndetermined, 'b', CARDS).verdict, 'undetermined')
  assert.equal(classifyCharacterMemoryVisibility(unchanged[0], 'b', [viewer]).verdict, 'show')
})

test('P0-1 二轮：低覆盖改写旁白不因共享单元少而公开，memory/CharacterView/consideration 一致', async () => {
  const low = '钥匙被埋在盆栽的土中。'
  const direct = attachSecretVisibility(
    [
      { id: 'low', kind: 'turn', text: low },
      { id: 'plain', kind: 'turn', text: '久美子整理会议记录。' },
    ],
    secretKnowledge(FACT),
    { cast: CARDS },
  )
  assert.equal(direct[0].factBindings?.length ?? 0, 0, '低覆盖旁白不应被强行绑定成完整命题')
  assert.ok((direct[0].bindingUndetermined ?? []).some(item => item.reason === 'weak-overlap'), '低覆盖旁白应记录弱重合未决')
  assert.equal(classifyCharacterMemoryVisibility(direct[0], 'b', CARDS).verdict, 'undetermined')
  assert.equal(classifyMemoryVisibility(direct[0], { determinate: true, viewpointCardId: 'b', presentCardIds: ['b'], reason: 'viewpoint-resolved' }, CARDS).verdict, 'undetermined')
  assert.equal((direct[1].bindingUndetermined ?? []).length, 0, '只共享角色名的普通旁白不应被误判')
  assert.equal(classifyCharacterMemoryVisibility(direct[1], 'b', CARDS).verdict, 'show')

  const service = await makeService()
  const story = await seedStory(service, 'reina', 'P0-1 低覆盖旁白')
  appendEvent(story.dir, {
    storyId: story.storyId, kind: 'turn', authority: 'prose', derivation: 'deterministic',
    turnId: 'turn-low', summary: low, authorScope: '', actors: [], facts: [], knowledgeEffects: [], secretFrom: [],
    evidence: { quote: low, authorChars: 0 },
  })
  const viewB = service.memoryView(story.storyId, { query: '钥匙 盆栽 土 备用 花盆' })
  assert.ok(!viewB.frame.includes('盆栽'), 'B 记忆帧不得包含低覆盖复述旁白')
  assert.ok(!viewB.frame.includes('钥匙被埋'), 'B 记忆帧不得包含低覆盖复述原文')
  const lowHit = (viewB.hits ?? []).find(item => item.id === 'turn-low' || String(item.id).includes('low'))
  assert.equal(lowHit, undefined, 'B 检索不得命中低覆盖复述旁白')

  const captured = {}
  service.considerationCall = async (request, config, meta) => {
    captured[meta.characterId] = request
    return { ok: true, text: JSON.stringify({ characterId: meta.characterId, decision: 'none', reason: '测试不行动', evidence: [] }), provider: 'fake-provider', model: 'fake-model' }
  }
  const b = await service.considerCharacter(story.storyId, { characterId: 'b' })
  assert.equal(b.ok, true)
  const prompt = JSON.stringify(captured.b)
  assert.ok(!prompt.includes('盆栽'), 'B consideration 不得读取低覆盖复述旁白')
  assert.ok(!prompt.includes('钥匙被埋'), 'B consideration 不得读取低覆盖复述原文')
  assert.ok(captured.b.user.includes('久美子整理会议记录'), '低覆盖修复不得误伤普通公开旁白')
})

test('P0-1 三轮：不足 4 个内容单元的短受限事实不得绕过 weakOverlap，仅共享角色名不误伤', async () => {
  const knowledge = {
    facts: [{
      id: 'k-short', proposition: SHORT_FACT, secretFrom: ['b'], watch: [],
      knownBy: [
        { cardId: 'reina', source: 'witnessed', eventId: 'e-1' },
        { cardId: 'kumiko', source: 'told', eventId: 'e-2' },
      ],
    }],
    retractedFacts: [],
  }
  assert.equal(weakOverlap(SHORT_NARRATION, { proposition: SHORT_FACT }, { names: ['高坂丽奈'] })?.basis, 'weak-overlap', '短事实的旁白改写必须进入弱重合未决')
  const direct = attachSecretVisibility(
    [
      { id: 'short-rewrite', kind: 'turn', text: SHORT_NARRATION },
      { id: 'short-nameonly', kind: 'turn', text: '丽奈走进教室。' },
      { id: 'short-plain', kind: 'turn', text: '久美子整理会议记录。' },
    ],
    knowledge,
    { cast: CARDS },
  )
  assert.equal((direct[0].factBindings ?? []).length, 0, '短事实弱重合只产生未决，不得冒充完整绑定')
  assert.ok((direct[0].bindingUndetermined ?? []).some(item => item.reason === 'weak-overlap'), '短事实旁白必须留下弱重合未决')
  assert.ok((direct[0].bindingUndetermined ?? []).some(item => item.reason === 'weak-overlap' && item.term === '死'), '角色名应被排除，剩下的“死”触发未决')
  assert.equal(classifyCharacterMemoryVisibility(direct[0], 'b', CARDS).verdict, 'undetermined')
  assert.equal(classifyMemoryVisibility(direct[0], { determinate: true, viewpointCardId: 'b', presentCardIds: ['b'], reason: 'viewpoint-resolved' }, CARDS).verdict, 'undetermined')
  assert.equal((direct[1].bindingUndetermined ?? []).length, 0, '只共享角色名的旁白不得被误判为短事实秘密')
  assert.equal(classifyCharacterMemoryVisibility(direct[1], 'b', CARDS).verdict, 'show')
  assert.equal(classifyCharacterMemoryVisibility(direct[2], 'b', CARDS).verdict, 'show')

  const service = await makeService()
  const story = await seedShortStory(service, 'b', 'P0-1 短事实旁白')
  const viewB = service.memoryView(story.storyId, { query: '丽奈 死了 教室 会议记录' })
  assert.ok(!viewB.frame.includes(SHORT_NARRATION), 'B 记忆帧不得包含短事实旁白原文')
  assert.ok(!viewB.frame.includes(SHORT_FACT), 'B 记忆帧不得包含短受限事实')
  const t1Hit = (viewB.hits ?? []).find(item => item.id === story.t1.id)
  assert.equal(t1Hit, undefined, '短事实旁白不得被 B 检索命中')
  assert.ok((viewB.excluded ?? []).some(item => item.id === story.t1.id), '短事实旁白应被 B 视角排除')

  const captured = {}
  service.considerationCall = async (request, config, meta) => {
    captured[meta.characterId] = request
    return { ok: true, text: JSON.stringify({ characterId: meta.characterId, decision: 'none', reason: '测试不行动', evidence: [] }), provider: 'fake-provider', model: 'fake-model' }
  }
  const considerationStory = await seedShortStory(service, 'reina', 'P0-1 短事实考量')
  const b = await service.considerCharacter(considerationStory.storyId, { characterId: 'b' })
  assert.equal(b.ok, true)
  const bPrompt = JSON.stringify(captured.b)
  assert.ok(!bPrompt.includes(SHORT_NARRATION), 'B consideration 不得读取短事实旁白原文')
  assert.ok(!bPrompt.includes(SHORT_FACT), 'B consideration 不得读取短受限事实')
  assert.ok(captured.b.user.includes('久美子整理会议记录'), '短事实修复不得误伤普通公开旁白')
  const k = await service.considerCharacter(considerationStory.storyId, { characterId: 'kumiko' })
  assert.equal(k.ok, true)
  assert.ok(captured.kumiko.user.includes(SHORT_FACT), '被作者告知的知情者仍应保留短事实知识')
})
