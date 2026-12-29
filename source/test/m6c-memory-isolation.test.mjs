/**
 * M6-C · 共享记忆秘密可见性：D2–D7 定向验收 + M6-B 回归（全离线、合成数据）。
 *
 * 前提声明：当前是单叙述者模型。本测试验证的是**注入帧的上下文约束**
 * （哪些命题被外显、带什么限知契约），不是不同 NPC 之间的物理隔离。
 * 测试不启动宿主、不调用 Provider、不读真实卡/真实故事。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { buildMemoryIndex, MemoryIndex, selectMemory, formatMemoryFrame } from '../memory.js'
import { memoryVisibilityContext, resolveMemoryAudience, classifyMemoryVisibility, MEMORY_VISIBILITY_VERSION } from '../memory-visibility.js'
import { deriveKnowledge, activeEvents } from '../store.js'
import { buildCognitionView } from '../cognition.js'

const cards = [
  { id: 'alice', name: '爱丽丝' },
  { id: 'bob', name: '鲍勃' },
  { id: 'carol', name: '卡罗尔' },
]
const SECRET = '保险箱密码是 4721'
const OPEN_FACT = '红伞在门边'

const authorEvent = (id, seq, opts = {}) => ({
  id, seq, kind: 'author', authority: 'author', derivation: 'author-edit', status: 'committed',
  summary: '', facts: [], knowledgeEffects: [], secretFrom: [], ...opts,
})
const turnEvent = (id, seq, quote) => ({
  id, seq, kind: 'turn', authority: 'prose', status: 'committed', derivation: 'deterministic',
  summary: '', authorScope: '', evidence: { quote, textChars: quote.length, messageSeq: seq },
  facts: [], knowledgeEffects: [], secretFrom: [],
})

/** D2 基线事件集：alice 亲历秘密，bob 被作者声明排除。 */
function secretEvents() {
  return [
    authorEvent('a1', 1, {
      facts: [{ proposition: SECRET }],
      knowledgeEffects: [{ who: 'alice', source: 'witnessed', proposition: SECRET }],
      secretFrom: ['bob'],
    }),
    authorEvent('a2', 2, { facts: [{ proposition: OPEN_FACT }] }),
  ]
}

/** 完整链路：ledger → deriveKnowledge → buildMemoryIndex → memoryView 等价装配。 */
function frameFor({ events, story = { id: 's', viewpointCardId: 'alice', cardIds: ['alice', 'bob', 'carol'] }, scene = { present: ['爱丽丝', '鲍勃'] }, query = SECRET, budgetChars = 900 }) {
  const active = activeEvents(events)
  const knowledge = deriveKnowledge(active, { cards, storyId: 's', lastSeq: 999 })
  const built = buildMemoryIndex({ events: active, knowledge, cast: cards, playerCardId: 'alice' })
  const visibility = memoryVisibilityContext({ story, scene, cast: cards })
  const result = selectMemory(new MemoryIndex(built.docs), query, { visibility, budgetChars })
  const frame = formatMemoryFrame(result)
  return { active, knowledge, built, visibility, result, frame }
}

// ───────────────────────── D2：A 知道秘密，B 被 secretFrom 排除 ─────────────────────────

test('D2a 视角=B（被排除者）：秘密命题不得进入共享记忆帧', () => {
  const { frame, result, built } = frameFor({
    events: secretEvents(),
    story: { id: 's', viewpointCardId: 'bob' },
    scene: { present: ['爱丽丝', '鲍勃'] },
  })
  assert.ok(!frame.includes(SECRET), `秘密泄漏到 B 的帧: ${frame}`)
  assert.ok(result.excluded.some(e => e.reason === 'secret-redacted-for-viewpoint'), '缺少 redact 诊断')
  assert.equal(result.visibility.redacted > 0, true)
  // 原始账本/索引未删除：文档仍在，只是不注入本帧。
  assert.ok(built.docs.some(d => String(d.text).includes(SECRET)), '历史文档被从索引删除了')
})

test('D2b 视角=A（知情者）：秘密仍可召回，但必须带限知契约，不得无条件展示', () => {
  const { frame, result } = frameFor({ events: secretEvents() })
  assert.ok(frame.includes(SECRET), '知情者无法召回秘密')
  assert.match(frame, /限知/, '缺少限知契约')
  assert.match(frame, /爱丽丝/, '未点名可知者')
  assert.match(frame, /鲍勃/, '未点名不知情者')
  assert.ok(result.hits.some(h => h.visibilityVerdict?.verdict === 'scope'))
  assert.equal(result.visibility.version, MEMORY_VISIBILITY_VERSION)
})

test('D2c 无可见性上下文（旧调用方）→ 行为与 M6-B 逐字一致', () => {
  const active = activeEvents(secretEvents())
  const knowledge = deriveKnowledge(active, { cards, storyId: 's', lastSeq: 999 })
  const built = buildMemoryIndex({ events: active, knowledge, cast: cards, playerCardId: 'alice' })
  const result = selectMemory(new MemoryIndex(built.docs), SECRET, { budgetChars: 900 })
  assert.equal(result.visibility, undefined, '旧调用方不应出现 visibility 字段')
  assert.ok(!formatMemoryFrame(result).includes('限知'), '旧调用方帧被意外改写')
})

// ───────────────────────── D3：合法传播后 B 获得新认知 ─────────────────────────

test('D3 B 后来被合法告知 → secretFrom 清空、B 进 knownBy、B 视角可召回', () => {
  const told = authorEvent('a3', 3, {
    knowledgeEffects: [{ who: 'bob', source: 'told', proposition: SECRET }],
  })
  const events = [...secretEvents(), told]
  const active = activeEvents(events)
  const knowledge = deriveKnowledge(active, { cards, storyId: 's', lastSeq: 999 })
  const fact = knowledge.facts.find(f => f.proposition === SECRET)
  assert.equal(fact.secretFrom.length, 0, '合法告知后 secretFrom 未清空')
  assert.ok(fact.knownBy.some(e => e.cardId === 'bob' && e.source === 'told'), 'B 未获得 told 认知')
  const { frame, result } = frameFor({ events, story: { id: 's', viewpointCardId: 'bob' }, scene: { present: ['鲍勃'] } })
  assert.ok(frame.includes(SECRET), '合法告知后 B 仍无法召回')
  assert.equal(result.visibility.redacted, 0, '合法告知后仍被隐去')
  assert.ok(!frame.includes('限知'), '秘密已公开却仍带限知标记')
})

// ───────────────────────── D4：猜测 ≠ 已知事实 ─────────────────────────

test('D4 B 只猜测秘密：belief 不是 known fact，不升级、不被悄悄删除', () => {
  const guess = authorEvent('a3', 3, {
    knowledgeEffects: [{ who: 'bob', source: 'inferred', proposition: SECRET, belief: '密码可能是 4721' }],
  })
  const events = [...secretEvents(), guess]
  const active = activeEvents(events)
  const knowledge = deriveKnowledge(active, { cards, storyId: 's', lastSeq: 999 })
  const fact = knowledge.facts.find(f => f.proposition === SECRET)
  assert.deepEqual(fact.secretFrom, ['bob'], '猜测不应改变 secretFrom')
  assert.ok(!fact.knownBy.some(e => e.cardId === 'bob'), '猜测把 B 升级为已知者')
  assert.equal(knowledge.beliefs.length, 1, '猜测未保留为 belief')
  const cog = buildCognitionView(knowledge, { cast: cards })
  assert.match(cog.text, /主观/, '认知帧未标注主观')
  // 视角=A：猜测仍以 [主观信念] 保留，世界事实带限知契约，两者不混淆。
  const knownView = frameFor({ events, query: '密码 4721' })
  assert.ok(!knownView.frame.includes('你曾做过'), '主观信念被写成作者行动')
  const beliefLine = knownView.frame.split('\n').find(l => l.includes('主观认为')) ?? ''
  assert.ok(beliefLine !== '', '主观信念被静默删除')
  assert.match(beliefLine, /\[主观信念\]/)
  assert.ok(!beliefLine.includes('[作者确认]'), 'belief 被标成作者确认')
  assert.match(knownView.frame, /限知/, '世界事实缺少限知契约')
  // 视角=B：世界事实命题不外显，但 B 自己的猜测仍可见（主观认知不被删）。
  const bobView = frameFor({ events, query: '密码 4721', story: { id: 's', viewpointCardId: 'bob' }, scene: { present: ['爱丽丝', '鲍勃'] } })
  assert.ok(bobView.result.visibility.redacted > 0, 'B 不应拿到世界事实命题')
  assert.ok(!bobView.frame.includes(SECRET), '世界事实命题泄漏给 B')
  assert.match(bobView.frame, /\[主观信念\]/, 'B 自己的猜测被静默删除')
  assert.ok(!/所有(角色|人)(都)?(已知|知情)|全体角色已知/.test(bobView.frame), '凭空声称所有角色知情')
})

// ───────────────────────── D5：撤回后认知与记忆同步失效 ─────────────────────────

test('D5 撤回原始秘密事件 → facts/beliefs/perceptions/记忆文档一起消失', () => {
  const retract = {
    id: 'r1', seq: 4, kind: 'retract', authority: 'author', derivation: 'author-edit',
    status: 'committed', supersedes: 'a1',
  }
  const events = [...secretEvents(), retract]
  const active = activeEvents(events)
  const knowledge = deriveKnowledge(active, { cards, storyId: 's', lastSeq: 999 })
  assert.equal(knowledge.facts.filter(f => f.proposition === SECRET).length, 0, '撤回后事实仍在')
  assert.equal(knowledge.beliefs.length, 0)
  assert.equal(knowledge.perceptions.length, 0)
  const built = buildMemoryIndex({ events: active, knowledge, cast: cards, playerCardId: 'alice' })
  assert.ok(!built.docs.some(d => String(d.text).includes(SECRET)), '撤回后记忆文档仍在')
  const visibility = memoryVisibilityContext({ story: { id: 's', viewpointCardId: 'alice' }, scene: { present: ['爱丽丝'] }, cast: cards })
  const result = selectMemory(new MemoryIndex(built.docs), SECRET, { visibility })
  assert.equal(result.visibility.redacted, 0)
  assert.ok(!formatMemoryFrame(result).includes(SECRET), '撤回后帧仍含秘密')
})

// ───────────────────────── D6：多人同场，部分知情部分不知情 ─────────────────────────

test('D6 三人同场（A 知、B 排除、C 未声明）→ 限知契约点名，不声称全员知情', () => {
  const { frame, result } = frameFor({
    events: secretEvents(),
    story: { id: 's', viewpointCardId: 'alice' },
    scene: { present: ['爱丽丝', '鲍勃', '卡罗尔'] },
  })
  assert.match(frame, /爱丽丝/, '未点名可知者')
  assert.match(frame, /鲍勃/, '未点名不知情者')
  assert.ok(!/所有(角色|人)(都)?(已知|知情)|全体角色已知/.test(frame), '凭空声称所有角色知情')
  const scope = result.hits.find(h => h.visibilityVerdict?.verdict === 'scope')?.visibilityVerdict
  assert.ok(scope)
  assert.ok(scope.excludedPresent.includes('bob'))
  assert.ok(!scope.entitledPresent.includes('bob'), 'B 被算作可知者')
})

test('D6b 视角切换到被排除者 C（新排除）→ 该帧不含秘密', () => {
  const events = [
    authorEvent('a1', 1, {
      facts: [{ proposition: SECRET }],
      knowledgeEffects: [{ who: 'alice', source: 'witnessed', proposition: SECRET }],
      secretFrom: ['carol'],
    }),
  ]
  const { frame, result } = frameFor({
    events, story: { id: 's', viewpointCardId: 'carol' }, scene: { present: ['爱丽丝', '卡罗尔'] },
  })
  assert.ok(!frame.includes(SECRET))
  assert.ok(result.excluded.some(e => e.reason === 'secret-redacted-for-viewpoint'))
})

// ───────────────────────── D7：视角不可靠 → fail-closed ─────────────────────────

test('D7a 无 viewpointCardId → determinate=false，秘密不外显，不声称全员知情', () => {
  const audience = resolveMemoryAudience({ story: { cardIds: cards.map(c => c.id) }, scene: { present: ['爱丽丝'] }, cast: cards })
  assert.equal(audience.determinate, false)
  const { frame, result } = frameFor({ events: secretEvents(), story: { id: 's' }, scene: { present: ['爱丽丝'] } })
  assert.ok(!frame.includes(SECRET), '视角不明却外显了秘密')
  assert.equal(result.visibility.determinate, false)
  assert.ok(result.excluded.some(e => e.detail === 'viewpoint-undetermined'), '缺少 fail-closed 诊断')
})

test('D7b cast 为空 → determinate=false；在场名字无法识别时按不知情处理', () => {
  const empty = resolveMemoryAudience({ story: { viewpointCardId: 'alice' }, scene: { present: ['爱丽丝'] }, cast: [] })
  assert.equal(empty.determinate, false)
  assert.equal(empty.reason, 'cast-unavailable')
  // scene.present 非数组时只保留已解析的视角卡，不猜测其他在场者。
  const malformed = resolveMemoryAudience({ story: { viewpointCardId: 'alice' }, scene: { present: '不是数组' }, cast: cards })
  assert.equal(malformed.determinate, true)
  assert.deepEqual(malformed.presentCardIds, ['alice'])
  // 在场名单里有无法映射到 cast 的名字 → 按不知情处理并写入限知契约。
  const { frame, result } = frameFor({ events: secretEvents(), scene: { present: ['爱丽丝', '陌生人甲'] } })
  assert.match(frame, /未识别在场人物按不知情处理/)
  assert.ok(result.visibility.scoped > 0)
  assert.ok(!/所有(角色|人)(都)?(已知|知情)/.test(frame))
})

test('D7c 直接分类：空 audience 永不声称全员知情', () => {
  const doc = { secretFrom: ['bob'], knownBy: ['alice'], text: SECRET }
  assert.equal(classifyMemoryVisibility(doc, null).verdict, 'redact')
  assert.equal(classifyMemoryVisibility(doc, { determinate: false }).verdict, 'redact')
})

test('D7d scene 完全不可得（memoryView 读取失败路径）→ fail-closed 不外显秘密', () => {
  const unavailable = resolveMemoryAudience({ story: { viewpointCardId: 'alice' }, scene: null, cast: cards })
  assert.equal(unavailable.determinate, false)
  assert.equal(unavailable.reason, 'scene-unavailable')
  const active = activeEvents(secretEvents())
  const knowledge = deriveKnowledge(active, { cards, storyId: 's', lastSeq: 999 })
  const built = buildMemoryIndex({ events: active, knowledge, cast: cards, playerCardId: 'alice' })
  const visibility = memoryVisibilityContext({ story: { viewpointCardId: 'alice' }, scene: null, cast: cards })
  const result = selectMemory(new MemoryIndex(built.docs), SECRET, { visibility })
  assert.ok(!formatMemoryFrame(result).includes(SECRET), 'scene 不可得却外显了秘密')
  assert.ok(result.excluded.some(e => e.detail === 'viewpoint-undetermined'))
})

// ───────────────────────── 回归：M6-B A2/A3/G、NPC 自主性、预算/去重 ─────────────────────────

test('R1 NPC 自主行动仍可召回（有秘密共存时不被误伤）', () => {
  const events = [...secretEvents(), turnEvent('t1', 3, '卡罗尔合上乐谱。')]
  const { frame, result } = frameFor({ events, query: '乐谱', scene: { present: ['爱丽丝', '卡罗尔'] } })
  assert.match(frame, /\[正文记录\] 卡罗尔合上乐谱。/)
  assert.equal(result.visibility.redacted, 0, '普通正文被 secret 过滤误伤')
})

test('R2 合法作者事实与主观信念区分不变；prose 不标 author', () => {
  const { frame } = frameFor({ events: secretEvents(), query: '红伞' })
  assert.match(frame, /\[作者确认\]/)
  assert.ok(!frame.includes('[已核验作者行动]'), '凭空出现作者行动')
  assert.ok(!frame.includes('你曾做过'))
})

test('R3 预算/去重/命中数不退化：有秘密场景帧仍在预算内且 ≤ limit', () => {
  const { result, frame } = frameFor({ events: secretEvents(), budgetChars: 900 })
  assert.ok(frame.length <= 900, `帧超预算: ${frame.length}`)
  assert.ok(result.hits.length <= 4, '超过 MEMORY_LIMIT')
  assert.equal(result.usedChars, frame.length, 'usedChars 与帧长不一致')
  assert.ok(Array.isArray(result.excluded), '缺少排除诊断数组')
  assert.ok(result.selection.clauses.length >= 0, '选择诊断丢失')
  // 收紧预算时仍按预算规则丢弃，并把原因写入 excluded；不得超预算注入。
  const tight = frameFor({ events: secretEvents(), budgetChars: 120 })
  assert.ok(tight.frame.length <= 120, `紧预算超支: ${tight.frame.length}`)
  assert.ok(tight.result.excluded.some(e => e.reason === 'budget' || e.reason === 'candidate-cap'), '紧预算下缺少预算诊断')
})

test('R4 无秘密故事：可见性上下文不改变帧内容（与 M6-B 等价）', () => {
  const events = [
    authorEvent('a1', 1, { facts: [{ proposition: OPEN_FACT }], knowledgeEffects: [{ who: 'alice', source: 'witnessed', proposition: OPEN_FACT }] }),
  ]
  const active = activeEvents(events)
  const knowledge = deriveKnowledge(active, { cards, storyId: 's', lastSeq: 999 })
  const built = buildMemoryIndex({ events: active, knowledge, cast: cards, playerCardId: 'alice' })
  const visibility = memoryVisibilityContext({ story: { id: 's', viewpointCardId: 'alice' }, scene: { present: ['爱丽丝'] }, cast: cards })
  const withV = selectMemory(new MemoryIndex(built.docs), OPEN_FACT, { visibility })
  const withoutV = selectMemory(new MemoryIndex(built.docs), OPEN_FACT, {})
  assert.equal(formatMemoryFrame(withV), formatMemoryFrame(withoutV), '无秘密时帧被改写')
  assert.equal(withV.visibility.scoped, 0)
  assert.equal(withV.visibility.redacted, 0)
})

test('R5 无 secretFrom 的普通 fact 文档不附加可见性元数据', () => {
  const events = [authorEvent('a1', 1, { facts: [{ proposition: OPEN_FACT }] })]
  const { built } = frameFor({ events })
  assert.ok(!built.docs.some(d => d.secretFrom), '普通事实被误标为秘密')
})
