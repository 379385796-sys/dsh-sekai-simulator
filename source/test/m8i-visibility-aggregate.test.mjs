/**
 * M8-I · 帧头限知契约的聚合一致性（定向验收，全离线）。
 *
 * 背景：M8-H §4 在 M8-G 第 5/8 拍的真实帧里读到
 *   「仅茉兰、凯铎、伊莱可知；伊莱、维拉、茉兰不知情」
 * —— 同一个人同时出现在「可知」与「不知情」两侧。成因是 formatMemoryFrame
 * 把本帧所有 scope 命中的 entitledNames / excludedNames **分别取并集**。
 *
 * 本测试锁定的不变量：
 *   1. 只有**所有** scope 命中的知情名单完全一致时，帧头才允许给出统一名单；
 *   2. 名单不一致时必须退回不点名的保守兜底，绝不产生「X 可知；X 不知情」；
 *   3. 单秘密、名单一致的多秘密仍保留精确点名（不因修复而整体退化）；
 *   4. 底层的 fact / knownBy / secretFrom 与命中条目本身不被修改。
 *
 * 不启动宿主、不调用 Provider、不读真实卡/真实故事。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { buildMemoryIndex, MemoryIndex, selectMemory, formatMemoryFrame } from '../memory.js'
import { memoryVisibilityContext, aggregateScopeVerdicts } from '../memory-visibility.js'
import { deriveKnowledge, activeEvents } from '../store.js'

const cards = [
  { id: 'ilai', name: '伊莱' },
  { id: 'molan', name: '茉兰' },
  { id: 'kaiduo', name: '凯铎' },
  { id: 'weila', name: '维拉' },
]
const SECRET_A = '储物间暗号是 4721'
const SECRET_B = '号牌号码是 6602'
const QUERY = '暗号 号牌 储物间 4721 6602'

const authorEvent = (id, seq, opts = {}) => ({
  id, seq, kind: 'author', authority: 'author', derivation: 'author-edit', status: 'committed',
  summary: '', facts: [], knowledgeEffects: [], secretFrom: [], ...opts,
})

/** 事实 A：伊莱、凯铎知情；茉兰、维拉不知情。 */
const factA = (id = 'a1', seq = 1) => authorEvent(id, seq, {
  facts: [{ proposition: SECRET_A }],
  knowledgeEffects: [
    { who: 'ilai', source: 'witnessed', proposition: SECRET_A },
    { who: 'kaiduo', source: 'witnessed', proposition: SECRET_A },
  ],
  secretFrom: ['molan', 'weila'],
})

/** 事实 B：茉兰、凯铎知情；伊莱、维拉不知情（与 A 的名单刻意不同）。 */
const factB = (id = 'a2', seq = 2) => authorEvent(id, seq, {
  facts: [{ proposition: SECRET_B }],
  knowledgeEffects: [
    { who: 'molan', source: 'witnessed', proposition: SECRET_B },
    { who: 'kaiduo', source: 'witnessed', proposition: SECRET_B },
  ],
  secretFrom: ['ilai', 'weila'],
})

/** 与 A 名单完全一致的第二个秘密，用于验证「名单一致时仍精确点名」。 */
const factBUniform = (id = 'a2', seq = 2) => authorEvent(id, seq, {
  facts: [{ proposition: SECRET_B }],
  knowledgeEffects: [
    { who: 'ilai', source: 'witnessed', proposition: SECRET_B },
    { who: 'kaiduo', source: 'witnessed', proposition: SECRET_B },
  ],
  secretFrom: ['molan', 'weila'],
})

function frameFor({
  events,
  viewpoint = 'kaiduo',
  present = ['伊莱', '茉兰', '凯铎', '维拉'],
  query = QUERY,
  budgetChars = 1400,
} = {}) {
  const active = activeEvents(events)
  const knowledge = deriveKnowledge(active, { cards, storyId: 's', lastSeq: 999 })
  const built = buildMemoryIndex({ events: active, knowledge, cast: cards, playerCardId: null })
  const visibility = memoryVisibilityContext({
    story: { id: 's', viewpointCardId: viewpoint },
    scene: { present },
    cast: cards,
  })
  const result = selectMemory(new MemoryIndex(built.docs), query, { visibility, budgetChars })
  return { active, knowledge, built, result, frame: formatMemoryFrame(result) }
}

const scopeLineOf = frame => frame.split('\n').find(line => line.includes('限知·单叙述者')) ?? ''

/** 把「仅 X 可知；Y 不知情」拆成两份名单；没有统一点名时返回 null。 */
function parseScopeNames(line) {
  const m = /仅([^；]+?)可知；([^，]+?)不知情/.exec(line)
  if (!m) return null
  return { entitled: m[1].split('、').filter(Boolean), excluded: m[2].split('、').filter(Boolean) }
}

function assertNoSelfContradiction(frame, label) {
  const line = scopeLineOf(frame)
  const names = parseScopeNames(line)
  if (!names) return
  const both = names.entitled.filter(name => names.excluded.includes(name))
  assert.deepEqual(both, [], `${label}：以下人物同时被写成「可知」与「不知情」→ ${both.join('、')}\n${line}`)
}

// ───────────────────────── D1：单秘密，精确点名（回归） ─────────────────────────

test('D1 单秘密：保留精确名单，不因修复而退化', () => {
  const { frame, result } = frameFor({ events: [factA()] })
  assert.ok(frame.includes(SECRET_A), '知情视角无法召回秘密 A')
  const line = scopeLineOf(frame)
  const names = parseScopeNames(line)
  assert.ok(names, `单秘密应保留统一点名：${line}`)
  assert.ok(names.entitled.includes('伊莱') && names.entitled.includes('凯铎'), `可知名单缺失：${line}`)
  assert.ok(names.excluded.includes('茉兰') && names.excluded.includes('维拉'), `不知情名单缺失：${line}`)
  // 与 M8-G 第 4 拍真实 wire 的帧头逐字一致：单秘密路径不得因修复而改变。
  assert.equal(
    line,
    '【限知·单叙述者上下文约束（非物理隔离）】仅伊莱、凯铎可知；茉兰、维拉不知情，'
    + '勿让其说出或据此行动；限知旧事是叙述者连续性信息，不是全体角色的共同记忆。',
  )
  assert.ok(result.hits.some(hit => hit.visibilityVerdict?.verdict === 'scope'), '缺少 scope 命中')
})

// ───────────────────────── D2：多条秘密，知情名单不同（M8-G 复现） ─────────────────────────

test('D2 两条秘密名单不同：不得出现「X 可知；X 不知情」的自相矛盾', () => {
  const { frame, result } = frameFor({ events: [factA(), factB()] })
  assert.ok(frame.includes(SECRET_A) && frame.includes(SECRET_B), '两条限知旧事都应召回')
  assert.ok(result.hits.filter(hit => hit.visibilityVerdict?.verdict === 'scope').length >= 2, '应有两条以上 scope 命中')
  assertNoSelfContradiction(frame, 'D2')
  const line = scopeLineOf(frame)
  // 修复后：退回到不点名的保守兜底，明确说明各条范围不同。
  assert.equal(parseScopeNames(line), null, `名单不一致时不得给出统一名单：${line}`)
  assert.match(line, /知情范围各不相同|不合并/, `缺少范围差异说明：${line}`)
  assert.match(line, /不得让不知情人物凭空知悉或说出/, `缺少既有保守兜底：${line}`)
  // 命中条目本身仍逐条标记 [限知]，只是帧头不再下全局断言。
  assert.equal((frame.match(/｜\[限知\]/g) ?? []).length, result.hits.length, '逐条限知标记丢失')
})

test('D3 两条秘密名单一致：仍保留精确点名（不过度保守）', () => {
  const { frame } = frameFor({ events: [factA(), factBUniform()] })
  const names = parseScopeNames(scopeLineOf(frame))
  assert.ok(names, `名单一致时应保留统一点名：${scopeLineOf(frame)}`)
  assert.deepEqual(names.entitled.sort(), ['伊莱', '凯铎'].sort())
  assert.deepEqual(names.excluded.sort(), ['茉兰', '维拉'].sort())
  assertNoSelfContradiction(frame, 'D3')
})

// ───────────────────────── D4：同一人物分别知道不同秘密 ─────────────────────────

test('D4 视角知 A 不知 B：B 不外显，也不被写成「伊莱可知」', () => {
  const { frame, result } = frameFor({ events: [factA(), factB()], viewpoint: 'ilai' })
  assert.ok(frame.includes(SECRET_A), '视角对 A 知情，应可召回')
  assert.ok(!frame.includes(SECRET_B), '视角对 B 不知情，B 不得外显')
  assert.ok(result.visibility.redacted > 0, '缺少 B 的 redact 计数')
  assertNoSelfContradiction(frame, 'D4')
  // A 的单条判定里，伊莱是知情者、茉兰/维拉不知情；不得把 B 的知情者写进来。
  const line = scopeLineOf(frame)
  if (parseScopeNames(line)) {
    assert.ok(parseScopeNames(line).entitled.includes('伊莱'))
    assert.ok(!parseScopeNames(line).entitled.includes('茉兰'), `把 B 的知情者写进了 A 的契约：${line}`)
  }
})

// ───────────────────────── D5：确定性 / 预算 / Fork 重建 ─────────────────────────

test('D5 同一输入重复装配逐字一致（确定性）', () => {
  const a = frameFor({ events: [factA(), factB()] })
  const b = frameFor({ events: [factA(), factB()] })
  assert.equal(a.frame, b.frame)
  assert.equal(a.result.usedChars, b.result.usedChars)
})

test('D6 预算一致：usedChars 与帧长相同，且不超预算', () => {
  const { frame, result } = frameFor({ events: [factA(), factB()], budgetChars: 1400 })
  assert.equal(result.usedChars, frame.length)
  assert.ok(frame.length <= 1400, `帧超预算：${frame.length}`)
})

test('D7 Fork/恢复：从账本前缀与 JSON 往返重建，均不产生矛盾声明', () => {
  // Fork 到只有 A 的时点：应回到单秘密精确点名，不残留 B 的名单。
  const forkAtA = frameFor({ events: [factA()] })
  assert.ok(forkAtA.frame.includes(SECRET_A))
  assert.ok(!forkAtA.frame.includes(SECRET_B))
  assertNoSelfContradiction(forkAtA.frame, 'D7-fork')

  // Fork 到 A+B 的时点：重建结果与主线逐字一致（不依赖内存态）。
  const main = frameFor({ events: [factA(), factB()] })
  const restoredEvents = JSON.parse(JSON.stringify([factA(), factB()]))
  const restored = frameFor({ events: restoredEvents })
  assert.equal(restored.frame, main.frame, 'JSON 往返（冷恢复）后帧不一致')
  assertNoSelfContradiction(restored.frame, 'D7-restore')
})

// ───────────────────────── D8：无秘密 / 全部隐去（既有路径不变） ─────────────────────────

test('D8 无可见性上下文：帧不出现限知段（旧调用方零回归）', () => {
  const active = activeEvents([factA()])
  const knowledge = deriveKnowledge(active, { cards, storyId: 's', lastSeq: 999 })
  const built = buildMemoryIndex({ events: active, knowledge, cast: cards })
  const result = selectMemory(new MemoryIndex(built.docs), QUERY, { budgetChars: 1400 })
  const frame = formatMemoryFrame(result)
  assert.equal(result.visibility, undefined)
  assert.ok(!frame.includes('限知'), frame)
})

test('D9 全部隐去（scoped=0）：沿用既有兜底文案，且不点名', () => {
  // 视角被两条秘密排除，但命中一条普通作者事实 → 帧存在、仍有 redacted 计数。
  const open = authorEvent('a3', 3, { facts: [{ proposition: '红伞在门边' }] })
  const { frame, result } = frameFor({ events: [factA(), factB(), open], viewpoint: 'weila', query: '红伞 暗号 号牌' })
  assert.equal(result.visibility.scoped, 0)
  assert.ok(result.visibility.redacted >= 2)
  assert.ok(!frame.includes(SECRET_A) && !frame.includes(SECRET_B))
  const line = scopeLineOf(frame)
  assert.match(line, /另有 \d+ 条限知旧事因当前视角未在本帧展开/)
  assert.match(line, /未外显的限知旧事仅由叙述者保持连续性/)
  assert.equal(parseScopeNames(line), null, `没有 scope 命中却给出了名单：${line}`)
  assert.ok(!/。。/.test(line), `兜底文案出现双句号：${line}`)
})

// ───────────────────────── D10：底层数据不被修复改写 ─────────────────────────

test('D10 修复只改帧头措辞，不改 fact/knownBy/secretFrom', () => {
  const { knowledge, built } = frameFor({ events: [factA(), factB()] })
  const factAEntry = knowledge.facts.find(fact => fact.proposition === SECRET_A)
  const factBEntry = knowledge.facts.find(fact => fact.proposition === SECRET_B)
  assert.deepEqual(factAEntry.secretFrom.sort(), ['molan', 'weila'].sort())
  assert.deepEqual(factBEntry.secretFrom.sort(), ['ilai', 'weila'].sort())
  assert.deepEqual(factAEntry.knownBy.map(item => item.cardId).sort(), ['ilai', 'kaiduo'].sort())
  assert.deepEqual(factBEntry.knownBy.map(item => item.cardId).sort(), ['kaiduo', 'molan'].sort())
  assert.ok(built.docs.some(doc => String(doc.text).includes(SECRET_A)))
  assert.ok(built.docs.some(doc => String(doc.text).includes(SECRET_B)))
})

// ───────────────────────── D11：聚合函数本身 ─────────────────────────

test('D11 aggregateScopeVerdicts：空/单条/顺序/不一致', () => {
  assert.deepEqual(aggregateScopeVerdicts([]), { uniform: false, verdict: null, count: 0 })
  const one = aggregateScopeVerdicts([{
    entitledNames: ['凯铎', '伊莱'], excludedNames: ['茉兰'], unresolvedNames: [],
  }])
  assert.equal(one.uniform, true)
  assert.equal(one.count, 1)
  // 顺序必须保留首次出现顺序（单秘密帧不得因修复改名序）。
  assert.deepEqual(one.verdict.entitledNames, ['凯铎', '伊莱'])
  const different = aggregateScopeVerdicts([
    { entitledNames: ['伊莱'], excludedNames: ['茉兰'] },
    { entitledNames: ['茉兰'], excludedNames: ['伊莱'] },
  ])
  assert.equal(different.uniform, false)
  assert.equal(different.verdict, null)
  // 同一名单、不同排列 → 仍视为一致。
  const reordered = aggregateScopeVerdicts([
    { entitledNames: ['伊莱', '凯铎'], excludedNames: ['茉兰'] },
    { entitledNames: ['凯铎', '伊莱'], excludedNames: ['茉兰'] },
  ])
  assert.equal(reordered.uniform, true)
})
