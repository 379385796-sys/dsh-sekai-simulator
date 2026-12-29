import { seedBinding } from './fixtures/seed-binding.mjs'
/**
 * M9 · 轻量世界常识（定向，零 Provider）。
 *
 * 覆盖任务书 §七 的 A–H：
 *   A. 北宇治高中与校外坡道：加载必要资料，不强制写坡道，不产生冲突信息；
 *   B. 改道前往宇治桥：识别目的地并激活资料，但不覆盖结构化 scene；
 *   C. 长期地点稳定：多轮不修改 → 版本与哈希稳定，无 TTL；
 *   D. 日期与时间推进：星期一放学后 →「第二天早上」，旧锚点不被称作当前日期，星期正确；
 *   E. 地点改名与别名：改 name 保留 id → 旧别名与既有设计资料仍能关联，无重复注入；
 *   F. Fork 与 Resume：稳定资料可用、当前日期不继承、父子独立、冷恢复帧身份有效；
 *   G. 安全与退化：无 world.json / 坏 JSON / 重复 id / 循环 parentId / 超预算 / 非作者写入 / 秘密；
 *   H. 既有能力：sceneText/sceneHash/CONTEXT_VERSION 不变、去重、memory 不重复。
 *
 * 不覆盖模型是否真的照做——那属于真实 Provider 待验收项。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { Context, Service } from '@deepseek-ai/cordis'
import { SystemPrompt, renderContextSnapshot } from '@deepseek-ai/dsh-system-prompt'
import { RoleplayLabService, apply as applyHost } from '../index.js'
import {
  MAX_ENTRIES, MAX_PLACES, WORLD_CONTEXT_BUDGET_CHARS, WORLD_SCHEMA,
  ancestorsOf, buildWorldContext, canonicalWorld, deriveCalendar,
  parseIsoDate, readWorld, resolveDesignKey, resolvePlace, validateWorldInput, worldHashOf,
} from '../world.js'
import { CONTEXT_VERSION, contextProjection, prepareContext, isOwnedContext } from '../context-lifecycle.js'
import { selectMemory, buildMemoryIndex, MemoryIndex, formatMemoryFrame } from '../memory.js'
import { createSession } from './fixtures/rc4-session.mjs'

const sha = s => createHash('sha256').update(s).digest('hex')
const req = createRequire(process.env.D1B_RUNTIME_REQUIRE ?? import.meta.url)

const cards = [
  { id: 'kumiko', name: '黄前久美子', goal: '把社团带上全国大赛。' },
  { id: 'reina', name: '高坂丽奈', goal: '吹好小号，不再退让。' },
]
const CARD_TEXT = card => `# 角色卡：${card.name}\n\n## 目标\n- ${card.goal}\n`

async function makeService() {
  const ctx = new Context()
  class Sessions extends Service {
    constructor(c) { super(c, 'sessions') }
    get() { return undefined }
    list() { return [] }
  }
  new Sessions(ctx)
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-m9-'))
  const service = new RoleplayLabService(ctx, { dataDir, contextLifecycle: true }, () => ({ active: [] }))
  service.sessionPreset = () => ({ available: true, preset: 'roleplay-lab' })
  await service.start()
  mkdirSync(join(dataDir, 'cards'), { recursive: true })
  for (const card of cards) writeFileSync(join(dataDir, 'cards', `${card.id}.md`), CARD_TEXT(card), 'utf8')
  service.reloadCards()
  return { service, dataDir }
}

const worldPath = (dataDir, storyId) => join(dataDir, 'stories', storyId, 'world.json')
const shaOf = path => sha(readFileSync(path))

/** 北宇治世界资料：与示例数据同源，测试内联一份以免测试依赖外部文件。 */
const UJI_WORLD = {
  schema: WORLD_SCHEMA,
  version: 2,
  time: { mode: 'dated', date: '2016-05-16', phase: 'afternoon' },
  places: [
    {
      id: 'place-uji', name: '宇治市', aliases: ['宇治'], parentId: null, kind: 'city',
      brief: '京都府南部的城市，宇治川自东向西穿城而过，两岸是住宅与茶田；市内以平等院与宇治桥为地标。',
      nearbyIds: [], designKey: null, enabled: true,
    },
    {
      id: 'place-kitauji-high', name: '北宇治高中', aliases: ['北宇治', '县立北宇治高中', '学校'],
      parentId: 'place-uji', kind: 'building',
      brief: '建在宇治川西岸坡地上的县立高中。校门开在南侧，出门即是一段下坡道，通往县道；音乐教室在社团楼三层。',
      nearbyIds: ['place-slope', 'place-uji-bridge'], designKey: '北宇治高中', enabled: true,
    },
    {
      id: 'place-slope', name: '校门外坡道', aliases: ['校门口的坡道', '坡道'],
      parentId: 'place-kitauji-high', kind: 'street',
      brief: '校门到县道之间的一段缓坡，两侧是矮墙与住户院墙；放学时学生成群下行，雨天路面湿滑，坡底右转可沿河堤走。',
      nearbyIds: [], designKey: null, enabled: true,
    },
    {
      id: 'place-uji-bridge', name: '宇治桥', aliases: ['桥', '桥上', '宇治桥附近'],
      parentId: 'place-uji', kind: 'street',
      brief: '横跨宇治川的桥，桥面宽阔，栏杆为青铜色；从北宇治高中步行约十五分钟。',
      nearbyIds: ['place-kitauji-high'], designKey: null, enabled: true,
    },
    {
      id: 'place-music-room', name: '音乐教室', aliases: ['旧音乐教室', '社团楼三层那间教室'],
      parentId: 'place-kitauji-high', kind: 'room',
      brief: '社团楼三层朝东的教室，靠窗摆着谱架与旧钢琴，午后的光会落在谱架上。',
      nearbyIds: [], designKey: '音乐教室', enabled: true,
    },
  ],
  entries: [
    { id: 'world-uji-river', when: { placeId: 'place-uji' }, text: '宇治川沿岸有堤岸步道，傍晚风大；市内通学多用自行车或步行。', order: 100, enabled: true, audience: 'public' },
    { id: 'world-kitauji-dismissal', when: { placeId: 'place-kitauji-high', phase: ['afternoon', 'evening'] }, text: '放学时段校门与坡道人流最密，社团活动一般在社团楼与操场两处。', order: 120, enabled: true, audience: 'public' },
    { id: 'world-uji-bridge-season', when: { placeId: 'place-uji-bridge' }, text: '桥上是看宇治川对岸山色最常用的位置，春末傍晚仍有凉意。', order: 100, enabled: true, audience: 'public' },
  ],
}

async function storyWithWorld(service, dataDir, { world = UJI_WORLD, scene = { location: '北宇治高中', time: '放学后', light: '', sound: '', present: ['黄前久美子'] } } = {}) {
  const created = await service.createStory({
    title: 'M9', mode: 'formal', cardIds: cards.map(card => card.id), viewpointCardId: 'kumiko',
  })
  const storyId = created.story.id
  if (world) writeFileSync(worldPath(dataDir, storyId), JSON.stringify(world, null, 2), 'utf8')
  if (scene) await service.updateScene(storyId, scene)
  return storyId
}

function turn(service, storyId, sessionId, seq, text = '两人并肩走下坡道。', authorText = '作者输入') {
  return service.recordTurn(storyId, { sessionId, turnSeq: seq, messageSeq: seq * 10 + 5, assistantText: text, authorText })
}

// ── 纯函数：日期 ────────────────────────────────────────────────────────────
test('W0 日期派生：星期与季节正确，非法日期拒绝', () => {
  assert.deepEqual(deriveCalendar('2016-05-16'), { weekday: 1, weekdayLabel: '周一', season: 'spring', seasonLabel: '春' })
  assert.deepEqual(deriveCalendar('2016-05-17'), { weekday: 2, weekdayLabel: '周二', season: 'spring', seasonLabel: '春' })
  assert.equal(deriveCalendar('2016-05-22').weekdayLabel, '周日')
  assert.equal(deriveCalendar('2024-02-29').weekdayLabel, '周四')     // 闰日
  assert.equal(deriveCalendar('2016-12-01').season, 'winter')
  assert.equal(deriveCalendar('2016-07-01').season, 'summer')
  assert.equal(deriveCalendar('2016-10-01').season, 'autumn')
  // 非法日期：不猜，一律 null
  for (const bad of ['2016-02-30', '2016-13-01', '20160516', '', null, undefined, '2016-05-32']) {
    assert.equal(deriveCalendar(bad), null, `${String(bad)} 不应派生出星期`)
  }
  assert.equal(parseIsoDate('2016-02-29').ok, true)
  assert.equal(parseIsoDate('2015-02-29').ok, false)
})

// ── 纯函数：地点解析（中文别名，不依赖双字分词） ──────────────────────────────
test('W1 地点解析：「宇治桥附近」命中宇治桥，最长明确匹配优先', () => {
  const { world } = readWorld(JSON.stringify(UJI_WORLD))
  const hit = resolvePlace('宇治桥附近', world.places)
  assert.equal(hit.placeId, 'place-uji-bridge')
  // 命中该地点自身最长的匹配文本（'宇治桥附近' 比 '宇治桥' 更具体）
  assert.equal(hit.matched, '宇治桥附近')
  assert.equal(hit.ambiguous, false)
  // 「宇治」也命中宇治市，但更短 → 不得胜出
  assert.ok(hit.candidates.some(candidate => candidate.id === 'place-uji'))
  // 完整地点名（不做双字切分）
  assert.equal(resolvePlace('旧音乐教室', world.places).placeId, 'place-music-room')
  assert.equal(resolvePlace('社团楼三层那间教室', world.places).placeId, 'place-music-room')
  assert.equal(resolvePlace('县立北宇治高中', world.places).placeId, 'place-kitauji-high')
  // 未登记 → null，不猜
  assert.equal(resolvePlace('某座没登记的塔', world.places).placeId, null)
  assert.equal(resolvePlace('', world.places).placeId, null)
})

test('W2 地点解析：同等具体的多个候选 → 判歧义，不擅自选择', () => {
  const { world } = readWorld(JSON.stringify({
    schema: WORLD_SCHEMA,
    places: [{ id: 'east', name: '东楼' }, { id: 'west', name: '西楼' }],
  }))
  const hit = resolvePlace('我在东楼和西楼之间', world.places)
  assert.equal(hit.placeId, null)
  assert.equal(hit.ambiguous, true)
  assert.equal(hit.candidates.length, 2)
})

test('W3 地点解析：同一地点多个别名只算一次', () => {
  const { world } = readWorld(JSON.stringify({
    schema: WORLD_SCHEMA,
    places: [{ id: 'p', name: '宇治桥', aliases: ['桥', '桥上', '宇治桥附近'] }],
  }))
  const hit = resolvePlace('宇治桥附近的那座桥上', world.places)
  assert.equal(hit.placeId, 'p')
  assert.equal(hit.candidates.filter(candidate => candidate.id === 'p').length, 1)
  // 命中该地点自身最长别名
  assert.equal(hit.matched, '宇治桥附近')
})

// ── 纯函数：祖先与循环 ─────────────────────────────────────────────────────
test('W4 祖先链：正常上溯；循环 parentId 静默截断且不含自身', () => {
  const { world } = readWorld(JSON.stringify(UJI_WORLD))
  assert.deepEqual(ancestorsOf('place-music-room', world.places).map(place => place.id),
    ['place-kitauji-high', 'place-uji'])
  const cyclic = readWorld(JSON.stringify({
    schema: WORLD_SCHEMA,
    places: [{ id: 'a', name: '甲地', parentId: 'b' }, { id: 'b', name: '乙地', parentId: 'a' }],
  }))
  const chain = ancestorsOf('a', cyclic.world.places).map(place => place.id)
  assert.deepEqual(chain, ['b'])            // 回到自身立即停
  assert.ok(!chain.includes('a'))
})

// ── 纯函数：读取与降级 ─────────────────────────────────────────────────────
test('W5 读取降级：缺失=absent；坏 JSON=invalid；绝不半截使用', () => {
  assert.equal(readWorld(null).status, 'absent')
  assert.equal(readWorld('').status, 'absent')
  assert.equal(readWorld('   ').status, 'absent')
  const broken = readWorld('{ not json')
  assert.equal(broken.status, 'invalid')
  assert.equal(broken.world.places.length, 0)
  assert.equal(broken.warnings[0].code, 'world-json-unparsable')
  assert.equal(readWorld('[]').status, 'invalid')
  // invalid 时装配必须给空文本，而不是拿空世界冒充「没有世界」
  const built = buildWorldContext({ loaded: broken, scene: { location: '北宇治高中' } })
  assert.equal(built.text, '')
  assert.equal(built.meta.reason, 'world-invalid')
})

test('W6 读取归一化：重复 id 去掉并告警；非法日期退回未指定', () => {
  const dup = readWorld(JSON.stringify({
    schema: WORLD_SCHEMA,
    places: [{ id: 'p', name: '甲' }, { id: 'p', name: '乙' }],
  }))
  assert.equal(dup.world.places.length, 1)
  assert.ok(dup.warnings.some(warning => warning.code === 'place-duplicate-id'))
  const badDate = readWorld(JSON.stringify({ schema: WORLD_SCHEMA, time: { mode: 'dated', date: '2016-02-30' } }))
  assert.equal(badDate.world.time.mode, 'unspecified')
  assert.equal(badDate.world.time.date, null)
  assert.ok(badDate.warnings.some(warning => warning.code === 'time-invalid-date'))
  // 未指定模式却带日期：丢弃，不允许「未确认却被当成时间」
  const smuggled = readWorld(JSON.stringify({ schema: WORLD_SCHEMA, time: { mode: 'unspecified', date: '2016-05-16' } }))
  assert.equal(smuggled.world.time.date, null)
  assert.ok(smuggled.warnings.some(warning => warning.code === 'time-dropped-unverified-date'))
})

test('W7 保存前校验：非法日期/重复 id/超预算一律拒绝', () => {
  assert.equal(validateWorldInput({ time: { mode: 'dated', date: '2016-02-30' } }).ok, false)
  assert.equal(validateWorldInput({ time: { mode: 'unspecified', date: '2016-05-16' } }).ok, false)
  assert.equal(validateWorldInput({ time: { mode: 'dated', date: '2016-05-16', phase: '傍晩' } }).ok, false)
  assert.equal(validateWorldInput({ places: [{ id: 'p', name: '甲' }, { id: 'p', name: '乙' }] }).ok, false)
  assert.equal(validateWorldInput({ places: [{ id: 'p', name: '甲', parentId: 'p' }] }).ok, false)
  assert.equal(validateWorldInput({ places: Array.from({ length: MAX_PLACES + 1 }, (_, i) => ({ id: `p${i}`, name: `地${i}` })) }).ok, false)
  assert.equal(validateWorldInput({ entries: Array.from({ length: MAX_ENTRIES + 1 }, (_, i) => ({ id: `e${i}`, text: '文' })) }).ok, false)
  assert.equal(validateWorldInput({ entries: [{ id: 'e', text: '   ' }] }).ok, false)
  assert.equal(validateWorldInput({ places: [{ id: 'p', name: '甲', brief: 'x'.repeat(300) }] }).ok, false)
  assert.equal(validateWorldInput({ time: { mode: 'dated', date: '2016-05-16', phase: 'afternoon' } }).ok, true)
})

// ── A. 北宇治高中与校外坡道 ────────────────────────────────────────────────
test('A1 从北宇治高中出发：加载学校/坡道必要资料，不强制写坡道', async () => {
  const { service, dataDir } = await makeService()
  const storyId = await storyWithWorld(service, dataDir)
  const parts = service.promptPartsForStory(storyId, {})
  assert.ok(parts.worldContext.length > 0, '世界常识段应非空')
  assert.ok(parts.worldContext.includes('北宇治高中'))
  assert.ok(parts.worldContext.includes('校门外坡道'), '校门外坡道必须由邻近关系带出')
  assert.ok(parts.worldContext.includes('宇治市'), '上级城市背景必须带出')
  // 首行自述身份：资料不是处境断言
  assert.ok(parts.worldContext.startsWith('【世界常识·地点与日期】'))
  assert.ok(parts.worldContext.includes('不是本拍的处境确认'))
  // 末段声明「不要求每次都提到这些地方」——不强制写坡道
  assert.ok(/不要求叙事每次都提到这些地方/u.test(parts.worldContext))
  // 不产生与既定环境冲突的信息：未登记的商业街绝不出现
  assert.ok(!parts.worldContext.includes('商业街'))
  assert.equal(parts.meta.worldActivePlaceId, 'place-kitauji-high')
  assert.equal(parts.meta.worldStatus, 'ok')
  // 场景设计资料已注入当前地点 → 学校 brief 跳过，不重复
  const school = parts.meta.worldBriefs.find(brief => brief.placeId === 'place-kitauji-high')
  // 本测试未配置 sceneDesigns，因此 school brief 应被正常注入
  assert.equal(school.included, true)
})

test('A2 场景设计资料已注入时：同一地点的 brief 跳过，不重复注入', async () => {
  const { service, dataDir } = await makeService()
  const storyId = await storyWithWorld(service, dataDir)
  // 配置一份「北宇治高中」的场景设计资料（既有 M7-D 能力）
  const docPath = join(dataDir, 'design-kitauji.md')
  writeFileSync(docPath, '# 北宇治高中\n\n校门南向，出门即坡道。', 'utf8')
  await service.updateSceneDesign(storyId, '北宇治高中', { path: docPath, kind: 'text' })
  const parts = service.promptPartsForStory(storyId, {})
  const school = parts.meta.worldBriefs.find(brief => brief.placeId === 'place-kitauji-high')
  assert.equal(school.included, false)
  assert.equal(school.reason, 'design-injected')
  // 其他地点 brief 与条目照常
  assert.ok(parts.worldContext.includes('校门外坡道'))
})

// ── B. 改道前往宇治桥 ─────────────────────────────────────────────────────
test('B1 作者提出改道：激活目的地资料，但不覆盖结构化 scene', async () => {
  const { service, dataDir } = await makeService()
  const storyId = await storyWithWorld(service, dataDir)
  const sceneBefore = readFileSync(join(dataDir, 'stories', storyId, 'scene.json'), 'utf8')
  const parts = service.promptPartsForStory(storyId, { query: '今天不走这边了，我们去宇治桥附近看看。' })
  // 目的地资料被激活
  assert.ok(parts.worldContext.includes('宇治桥'), '作者提到的目的地必须带出简介')
  assert.ok(parts.worldContext.includes('桥面宽阔'))
  // 但当前登记地点仍是学校：不擅自改写结构化位置
  assert.equal(parts.meta.worldActivePlaceId, 'place-kitauji-high')
  assert.equal(readFileSync(join(dataDir, 'stories', storyId, 'scene.json'), 'utf8'), sceneBefore, 'scene.json 必须零写入')
  assert.equal(service.storyMeta(storyId).sceneVersion, 2, 'sceneVersion 不得因其推进')
  const worldBefore = readFileSync(worldPath(dataDir, storyId), 'utf8')
  assert.equal(readFileSync(worldPath(dataDir, storyId), 'utf8'), worldBefore, 'world.json 必须零写入')
})

test('B2 目的地条目不因「被提及」而冒充当前地点', async () => {
  const { service, dataDir } = await makeService()
  const storyId = await storyWithWorld(service, dataDir)
  // 桥的季节条目 when.placeId=桥：桥不在「当前+祖先」里，只有 terms 提及
  const parts = service.promptPartsForStory(storyId, { query: '我们去宇治桥附近看看。' })
  const bridgeSeason = parts.meta.worldEntries.find(entry => entry.id === 'world-uji-bridge-season')
  assert.equal(bridgeSeason.included, false)
  assert.equal(bridgeSeason.reason, 'not-matched')
  // 桥的 brief 仍给（简介级），不扩散到条目。
  // 桥同时是学校的 nearby，因此 role 取更近的来源（nearby 先于 mentioned 收集）。
  const bridgeBrief = parts.meta.worldBriefs.find(brief => brief.placeId === 'place-uji-bridge')
  assert.equal(bridgeBrief.included, true)
  assert.ok(['nearby', 'mentioned'].includes(bridgeBrief.role))
})

// ── C. 长期地点稳定 ───────────────────────────────────────────────────────
test('C1 连续多轮不改 world.json：版本与哈希稳定，无 TTL', async () => {
  const { service, dataDir } = await makeService()
  const storyId = await storyWithWorld(service, dataDir)
  const worldSha = shaOf(worldPath(dataDir, storyId))
  const hashes = []
  for (let n = 0; n < 12; n += 1) {
    if (n > 0) turn(service, storyId, 'session-c1', n)
    const parts = service.promptPartsForStory(storyId, {})
    hashes.push(parts.meta.worldHash)
    assert.equal(parts.meta.worldVersion, 2)
  }
  assert.equal(new Set(hashes).size, 1, '世界哈希必须逐轮不变')
  assert.equal(shaOf(worldPath(dataDir, storyId)), worldSha, 'world.json 必须零写入')
  // 地点简介段逐字不变
  const rows = []
  for (let n = 0; n < 3; n += 1) rows.push(service.promptPartsForStory(storyId, {}).worldContext)
  assert.equal(new Set(rows).size, 1, '相同输入必须渲染相同文本（确定性）')
  // 同一锚点连续多轮仍须激活，不得把“停用旧条件”扩大成随拍数失效。
  assert.equal(rows[0].includes('放学时段校门与坡道人流最密'), true)
})

test('C2 临时情境不固化为世界常识：天气/在场/当前事件不进 world.json', async () => {
  const { service, dataDir } = await makeService()
  const storyId = await storyWithWorld(service, dataDir)
  await service.updateScene(storyId, { light: '雨', sound: '雨声', present: ['黄前久美子', '高坂丽奈'] })
  turn(service, storyId, 'session-c2', 1, '雨越下越大。')
  const raw = readFileSync(worldPath(dataDir, storyId), 'utf8')
  // 结构化禁用键：这些一旦写进世界资料，就等于把临时状态固化成世界常识。
  for (const forbidden of ['"weather"', '"present"', '"currentEvent"', '"light"', '"sound"']) {
    assert.equal(raw.includes(forbidden), false, `world.json 不得出现 ${forbidden}`)
  }
  // 当前在场人物不得进入世界资料（雨作为「雨天路面湿滑」的长期地理特征是合法的）
  assert.equal(raw.includes('高坂丽奈'), false, '当前在场人物不得写进世界资料')
})

// ── D. 日期与时间推进 ─────────────────────────────────────────────────────
test('D1 日期行：上次作者确认的时间基准，不是当前时刻', async () => {
  const { service, dataDir } = await makeService()
  const storyId = await storyWithWorld(service, dataDir)
  const parts = service.promptPartsForStory(storyId)
  assert.ok(parts.worldContext.includes('2016-05-16'))
  assert.ok(parts.worldContext.includes('周一'))
  assert.ok(parts.worldContext.includes('春'))
  assert.ok(parts.worldContext.includes('午后'))
  // 关键措辞：必须自称「上次确认的时间基准」，不能宣称就是此刻
  assert.ok(parts.worldContext.includes('上次确认的时间基准'))
  assert.ok(parts.worldContext.includes('不是本拍当前时刻'))
  // 不得出现「现在是 / 当前时间 / 此刻是」
  assert.ok(!/现在是|当前时间是|此刻是/u.test(parts.worldContext))
})

test('D2 「第二天早上」：旧锚点不被称作当前日期，推进不写回', async () => {
  const { service, dataDir } = await makeService()
  const storyId = await storyWithWorld(service, dataDir)
  const worldBefore = shaOf(worldPath(dataDir, storyId))
  const parts = service.promptPartsForStory(storyId, { query: '第二天早上，我和久美子来到音乐教室。' })
  const frame = prepareContext('session-d2', parts, { turn: 1, step: 1 }).content[0].text
  // 锚点仍是上次确认值，但旧周一/午后条件不得进入最终 Prompt。
  assert.ok(parts.worldContext.includes('2016-05-16'))
  assert.ok(parts.worldContext.includes('上次确认的时间基准'))
  assert.equal(parts.meta.worldEntries.find(entry => entry.id === 'world-kitauji-dismissal').reason, 'stale-temporal-anchor')
  assert.equal(frame.includes('放学时段校门与坡道人流最密'), false)
  assert.ok(frame.includes('社团楼三层朝东的教室'), '提及的目的地仍应提供稳定地点常识')
  assert.ok(!/强制|必须回到|不得推进/u.test(frame), '不得强制回退到旧日期')
  assert.equal(shaOf(worldPath(dataDir, storyId)), worldBefore, '正文时间推进不得写回 world.json')
  assert.equal(service.storyMeta(storyId).sceneVersion, 2)

  // 推进入账后，后续没有重述日期的轮次也不能恢复旧条件。
  turn(service, storyId, 'session-d2', 1, '第二天早上的排练开始了。', '第二天早上，我和久美子来到音乐教室。')
  for (let seq = 2; seq <= 4; seq += 1) {
    const later = service.promptPartsForStory(storyId, { query: '久美子翻开下一页乐谱。' })
    assert.equal(later.meta.worldEntries.find(entry => entry.id === 'world-kitauji-dismissal').included, false)
    assert.equal(later.worldContext.includes('放学时段校门与坡道人流最密'), false)
    turn(service, storyId, 'session-d2', seq, '她继续看谱。', '久美子翻开下一页乐谱。')
  }
  // 新 PUT 立即重置暂停状态，只按新锚点激活。
  await service.updateWorld(storyId, { time: { mode: 'dated', date: '2016-05-17', phase: 'morning' } })
  const confirmed = service.promptPartsForStory(storyId)
  assert.equal(confirmed.meta.worldTime.weekday, 'tue')
  assert.equal(confirmed.meta.worldEntries.find(entry => entry.id === 'world-kitauji-dismissal').included, false)
  assert.equal(confirmed.meta.worldEntries.find(entry => entry.id === 'world-kitauji-dismissal').reason, 'not-matched')
})

test('D3 未指定日期：绝不出现任何确定年份', async () => {
  const world = { ...UJI_WORLD, time: { mode: 'unspecified', phase: 'evening' } }
  const loaded = readWorld(JSON.stringify(world))
  const built = buildWorldContext({ loaded, scene: { location: '北宇治高中' } })
  assert.ok(built.text.includes('日期：未指定'))
  assert.equal(/\b(19|20)\d{2}\b/u.test(built.text), false, '未指定日期时不得出现年份')
  assert.ok(built.text.includes('傍晚'))
})

test('D4 作者 PUT 日期后：版本递增、星期随之更新', async () => {
  const { service, dataDir } = await makeService()
  const storyId = await storyWithWorld(service, dataDir)
  const before = service.promptPartsForStory(storyId)
  assert.ok(before.worldContext.includes('2016-05-16（周一）'))
  const updated = await service.updateWorld(storyId, { time: { mode: 'dated', date: '2016-05-17', phase: 'morning' } })
  assert.equal(updated.changed, true)
  const after = service.promptPartsForStory(storyId)
  assert.ok(after.worldContext.includes('2016-05-17（周二）'))
  assert.ok(after.worldContext.includes('早上'))
  assert.notEqual(after.meta.worldHash, before.meta.worldHash)
  assert.equal(after.meta.worldVersion, before.meta.worldVersion + 1)
})

test('D5 无实际变化的重复提交：不递增版本、不改变哈希（避免帧抖动）', async () => {
  const { service, dataDir } = await makeService()
  const storyId = await storyWithWorld(service, dataDir)
  const before = service.promptPartsForStory(storyId)
  const result = await service.updateWorld(storyId, { time: { mode: 'dated', date: '2016-05-16', phase: 'afternoon' } })
  assert.equal(result.changed, false)
  const after = service.promptPartsForStory(storyId)
  assert.equal(after.meta.worldVersion, before.meta.worldVersion)
  assert.equal(after.meta.worldHash, before.meta.worldHash)
})

// ── E. 地点改名与别名 ─────────────────────────────────────────────────────
test('E1 改 name 保留 id：旧别名仍解析，设计资料仍关联', async () => {
  const { service, dataDir } = await makeService()
  const storyId = await storyWithWorld(service, dataDir)
  const docPath = join(dataDir, 'design-music.md')
  writeFileSync(docPath, '# 音乐教室\n\n靠窗的谱架。', 'utf8')
  await service.updateSceneDesign(storyId, '音乐教室', { path: docPath, kind: 'text' })

  // 作者改名（id 不变，旧名进别名）
  const renamed = UJI_WORLD.places.map(place => place.id === 'place-music-room'
    ? { ...place, name: '旧音乐教室', aliases: ['音乐教室', '社团楼三层那间教室'] }
    : place)
  await service.updateWorld(storyId, { places: renamed })
  await service.updateScene(storyId, { location: '旧音乐教室' })

  const parts = service.promptPartsForStory(storyId)
  // 场景段仍是作者写的地点文本（五字段不动）
  assert.ok(parts.scene.includes('地点：旧音乐教室'))
  // designKey 把新名字接回旧资料：资料照样注入
  assert.equal(parts.meta.worldDesignKey, '音乐教室')
  assert.ok(parts.sceneDesign.includes('靠窗的谱架'), '改名后既有设计资料必须仍能注入')
  // 简介不重复：该地点的 brief 被标记 design-injected
  const room = parts.meta.worldBriefs.find(brief => brief.placeId === 'place-music-room')
  assert.equal(room.included, false)
  assert.equal(room.reason, 'design-injected')
})

test('E2 场景文本本身不变时：不加 designKey 覆盖，行为与 M8-K 逐字一致', async () => {
  const { service, dataDir } = await makeService()
  const storyId = await storyWithWorld(service, dataDir)   // location='北宇治高中'，designKey='北宇治高中'
  const parts = service.promptPartsForStory(storyId)
  assert.equal(parts.meta.worldDesignKey, null, '键相同时不覆盖，保持原行为')
})

// ── F. Fork 与 Resume ─────────────────────────────────────────────────────
test('F1 原生 Fork：继承稳定地点资料，但不继承当前日期', async () => {
  const { service, dataDir } = await makeService()
  const storyId = await storyWithWorld(service, dataDir)
  assert.equal(service.promptPartsForStory(storyId).meta.worldVersion, 2)
  const forkStoryId = await service.createNativeForkStory({
    childSessionId: 'm9-native-child', parentSessionId: 'm9-native-parent', parentStoryId: storyId,
    intentId: 'intent-m9-1', atSeq: 40, inheritedEventCount: 3, seedLength: 1024, ledgerWatermarkAtFork: 3,
  })
  const childWorldRaw = JSON.parse(readFileSync(worldPath(dataDir, forkStoryId), 'utf8'))
  // 稳定资料继承
  assert.equal(childWorldRaw.places.length, UJI_WORLD.places.length)
  assert.ok(childWorldRaw.places.some(place => place.id === 'place-kitauji-high'))
  assert.ok(childWorldRaw.entries.length > 0)
  // 日期不继承
  assert.equal(childWorldRaw.time.mode, 'unspecified')
  assert.equal(childWorldRaw.time.date, null)
  assert.equal(childWorldRaw.time.phase, null)
  // 子故事版本从 1 开始（自己的第一版）
  assert.equal(childWorldRaw.version, 1)

  const childParts = service.promptPartsForStory(forkStoryId)
  assert.ok(!childParts.worldContext.includes('2016-05-16'), '子故事不得继承父故事最新日期')
  assert.ok(childParts.worldContext.includes('日期：未指定'))
  assert.ok(childParts.worldContext.includes('北宇治高中'), '稳定地点常识仍可用')
  // 审计记录
  const childMeta = service.storyMeta(forkStoryId)
  assert.equal(childMeta.nativeFork.worldInheritance.status, 'inherited-settings-only')
  assert.equal(childMeta.nativeFork.worldInheritance.dateInherited, false)
})

test('F2 Fork 父子独立：子故事改 world 不污染父故事', async () => {
  const { service, dataDir } = await makeService()
  const storyId = await storyWithWorld(service, dataDir)
  const parentSha = shaOf(worldPath(dataDir, storyId))
  const forkStoryId = await service.createNativeForkStory({
    childSessionId: 'm9-child-2', parentSessionId: 'm9-parent-2', parentStoryId: storyId,
    intentId: 'intent-m9-2', atSeq: 20, inheritedEventCount: 2, seedLength: 512, ledgerWatermarkAtFork: 2,
  })
  await service.updateWorld(forkStoryId, { time: { mode: 'dated', date: '2016-05-20', phase: 'noon' } })
  assert.equal(shaOf(worldPath(dataDir, storyId)), parentSha, '父故事 world.json 必须零写入')
  assert.equal(service.promptPartsForStory(storyId).meta.worldVersion, 2)
  assert.ok(service.promptPartsForStory(forkStoryId).worldContext.includes('2016-05-20'))
})

test('F3 冷恢复：世界版本进 revisions，状态变化不复用旧帧', async () => {
  const { service, dataDir } = await makeService()
  const storyId = await storyWithWorld(service, dataDir)

  const fold = session => session.snapshotEvents().reduce(contextProjection.apply, contextProjection.init())

  const parts1 = service.promptPartsForStory(storyId, { sessionId: 'm9-resume' })
  const message1 = prepareContext('m9-resume', parts1, { turn: 1, step: 1 })
  assert.ok(message1.source.revisions.world, 'revisions 必须含 world 摘要')
  assert.equal(message1.source.revisions.world.hash, parts1.meta.worldHash)
  const session = createSession('m9-resume', [])
  session.append('user/message', message1, { surfaceOp: 'append' })
  assert.equal(fold(session).active.length, 1)
  assert.ok(isOwnedContext(message1))

  // 世界资料变化 → revision 变化 → 不复用旧帧
  await service.updateWorld(storyId, { time: { mode: 'dated', date: '2016-05-18', phase: 'night' } })
  const parts2 = service.promptPartsForStory(storyId, { sessionId: 'm9-resume' })
  const message2 = prepareContext('m9-resume', parts2, { turn: 2, step: 1 })
  assert.notEqual(message2.source.revision, message1.source.revision)
  assert.notEqual(message2.source.revisions.world.hash, message1.source.revisions.world.hash)
  // CONTEXT_VERSION 不变（新增字段不改版本）
  assert.equal(message2.source.version, CONTEXT_VERSION)
  assert.equal(CONTEXT_VERSION, 1)
})

test('F4 世界资料未变时：revision 稳定（不无意义重建帧）', async () => {
  const { service, dataDir } = await makeService()
  const storyId = await storyWithWorld(service, dataDir)
  const a = prepareContext('m9-stable', service.promptPartsForStory(storyId, { sessionId: 'm9-stable' }), { turn: 1, step: 1 })
  const b = prepareContext('m9-stable', service.promptPartsForStory(storyId, { sessionId: 'm9-stable' }), { turn: 2, step: 1 })
  assert.equal(a.source.revision, b.source.revision, '同一世界 + 同一故事 → 同一帧身份')
  // 但真正变化时必须变
  await service.updateWorld(storyId, { places: UJI_WORLD.places.map(place => place.id === 'place-slope' ? { ...place, brief: '一段更陡的坡。' } : place) })
  const c = prepareContext('m9-stable', service.promptPartsForStory(storyId, { sessionId: 'm9-stable' }), { turn: 3, step: 1 })
  assert.notEqual(c.source.revision, a.source.revision)
})

test('BETA1-D1 作者输入改变派生世界视图时 revision 必须更新', async () => {
  const { service, dataDir } = await makeService()
  const storyId = await storyWithWorld(service, dataDir)
  const firstParts = service.promptPartsForStory(storyId, { query: '我和久美子在学校门口见面。' })
  const first = prepareContext('m9-query', firstParts, { turn: 1, step: 1 })
  assert.equal(firstParts.meta.worldTime.conditionsActive, true)
  const secondParts = service.promptPartsForStory(storyId, { query: '第二天早上，我和久美子来到音乐教室。' })
  const second = prepareContext('m9-query', secondParts, { turn: 2, step: 1 })
  assert.equal(secondParts.meta.worldTime.conditionsActive, false)
  assert.notEqual(secondParts.worldContext, firstParts.worldContext)
  assert.notEqual(second.source.revision, first.source.revision,
    '派生世界视图变化不能复用上一作者输入的旧帧')
  assert.notEqual(second.source.revisions.world.projectionHash, first.source.revisions.world.projectionHash)
  assert.equal(JSON.stringify(second.source.revisions).includes('第二天早上'), false,
    'revision 不得持久化作者原文')
})

test('BETA1-D2 作者输入变化但派生世界视图不变时 revision 保持稳定', async () => {
  const { service, dataDir } = await makeService()
  const storyId = await storyWithWorld(service, dataDir)
  const a = prepareContext('m9-same-view', service.promptPartsForStory(storyId, { query: '久美子翻开乐谱。' }), { turn: 1, step: 1 })
  const b = prepareContext('m9-same-view', service.promptPartsForStory(storyId, { query: '她把这一页重新看了一遍。' }), { turn: 2, step: 1 })
  assert.equal(a.source.revisions.world.projectionHash, b.source.revisions.world.projectionHash)
  assert.equal(a.source.revision, b.source.revision, '查询文字不同但激活视图相同，不应制造无意义重建')
})

test('BETA1-M1 不同查询改变记忆命中时 revision 更新，且不保存查询原文', async () => {
  const { service, dataDir } = await makeService()
  const storyId = await storyWithWorld(service, dataDir)
  turn(service, storyId, 'm9-memory', 1, '丽奈把乐谱收进盒子。', '我们去音乐教室。')
  turn(service, storyId, 'm9-memory', 2, '她在桥边买了一杯咖啡。', '桥边有家咖啡店。')
  const firstParts = service.promptPartsForStory(storyId, { query: '丽奈的乐谱收进盒子了吗？', includeRecent: true })
  const first = prepareContext('m9-memory', firstParts, { turn: 1, step: 1 })
  const secondParts = service.promptPartsForStory(storyId, { query: '她在哪里买了咖啡？', includeRecent: true })
  const second = prepareContext('m9-memory', secondParts, { turn: 2, step: 1 })
  assert.notEqual(firstParts.memory, secondParts.memory)
  assert.notEqual(second.source.revisions.memory.frameHash, first.source.revisions.memory.frameHash)
  assert.notEqual(second.source.revision, first.source.revision)
  assert.equal(JSON.stringify(second.source.revisions.memory).includes('宇治桥怎么走'), false)
  assert.equal(JSON.stringify(second.source.revisions.memory).includes('丽奈的乐谱'), false)
})

test('BETA1-M2 查询变化但记忆结果相同时保持 revision 稳定', async () => {
  const { service, dataDir } = await makeService()
  const storyId = await storyWithWorld(service, dataDir)
  const a = prepareContext('m9-memory-stable', service.promptPartsForStory(storyId, { query: '完全不同的第一句。' }), { turn: 1, step: 1 })
  const b = prepareContext('m9-memory-stable', service.promptPartsForStory(storyId, { query: '完全不同的第二句。' }), { turn: 2, step: 1 })
  assert.equal(a.source.revisions.memory.frameHash, b.source.revisions.memory.frameHash)
  assert.deepEqual(a.source.revisions.memory.hits, b.source.revisions.memory.hits)
  assert.equal(a.source.revision, b.source.revision)
})

// ── G. 安全与退化 ─────────────────────────────────────────────────────────
test('G1 无 world.json 的既有故事：正常运行，worldContext 为空', async () => {
  const { service, dataDir } = await makeService()
  const created = await service.createStory({ title: 'G1', mode: 'formal', cardIds: cards.map(card => card.id), viewpointCardId: 'kumiko' })
  const storyId = created.story.id
  await service.updateScene(storyId, { location: '某处', time: '夜' })
  const parts = service.promptPartsForStory(storyId)
  assert.equal(parts.worldContext, '')
  assert.equal(parts.meta.worldStatus, 'absent')
  // 其他段照常
  assert.ok(parts.scene.includes('某处'))
  assert.ok(parts.rules.length > 0)
  // 不阻塞推演
  const recorded = turn(service, storyId, 'session-g1', 1)
  assert.ok(recorded.entry.id)
})

test('G2 坏 JSON：装配降级为空世界，不拿半截数据推演，并如实报告', async () => {
  const { service, dataDir } = await makeService()
  const storyId = await storyWithWorld(service, dataDir, { world: null })
  writeFileSync(worldPath(dataDir, storyId), '{ broken', 'utf8')
  const parts = service.promptPartsForStory(storyId)
  assert.equal(parts.worldContext, '')
  assert.equal(parts.meta.worldStatus, 'invalid')
  await seedBinding(service, 'session-g2', storyId)
  const inspector = service.inspectStory(storyId, { sessionId: 'session-g2' })
  assert.ok(inspector.omissions.some(item => item.id === 'world-context' && item.reason === 'world-invalid'))
  // 损坏文件上不得静默覆盖
  await assert.rejects(() => service.updateWorld(storyId, { time: { mode: 'dated', date: '2016-01-01' } }), /无法解析/u)
})

test('G3 非作者写入被拒：PUT 之外的路径不写 world.json；正文入账不改世界', async () => {
  const { service, dataDir } = await makeService()
  const storyId = await storyWithWorld(service, dataDir)
  const before = shaOf(worldPath(dataDir, storyId))
  // 正文入账（authority=prose）
  const recorded = turn(service, storyId, 'session-g3', 1, '学校外面下起了雨，我们改去宇治桥。')
  assert.equal(recorded.entry.authority, 'prose')
  assert.equal(shaOf(worldPath(dataDir, storyId)), before, '正文不得写回 world.json')
  // 服务层没有「正文写世界」的方法
  assert.equal(typeof service.writeWorldFromProse, 'undefined')
  assert.equal(typeof service.applyWorldFromCandidate, 'undefined')
})

test('G4 audience=author 的条目永不注入', async () => {
  const world = {
    ...UJI_WORLD,
    entries: [...UJI_WORLD.entries, { id: 'secret-note', when: { placeId: 'place-kitauji-high' }, text: '久美子其实讨厌这座学校。', order: 200, enabled: true, audience: 'author' }],
  }
  const loaded = readWorld(JSON.stringify(world))
  const built = buildWorldContext({ loaded, scene: { location: '北宇治高中' } })
  assert.equal(built.text.includes('久美子其实讨厌这座学校'), false, '作者私有条目不得进入 Prompt')
  const entry = built.meta.entries.find(item => item.id === 'secret-note')
  assert.equal(entry.included, false)
  assert.equal(entry.reason, 'non-public-audience')
})

test('G5 超预算：整条排除 + 记录原因，不静默截断', async () => {
  const world = {
    schema: WORLD_SCHEMA,
    places: [{ id: 'p', name: '某地', brief: '甲'.repeat(200) }],
    entries: Array.from({ length: 20 }, (_, i) => ({ id: `e${i}`, when: {}, text: `乙${i}-${'异'.repeat(200)}`, order: 200 - i })),
  }
  const loaded = readWorld(JSON.stringify(world))
  const built = buildWorldContext({ loaded, scene: { location: '某地' }, budgetChars: 500 })
  assert.ok(built.text.length <= 500, `文本 ${built.text.length} 必须在预算内`)
  const over = built.meta.entries.filter(entry => entry.reason === 'budget')
  assert.ok(over.length > 0, '必须有条目因预算被排除')
  // 每条排除都有明确原因，且排除项不是半截文本
  for (const entry of built.meta.entries) {
    assert.ok(entry.included === true || typeof entry.reason === 'string')
  }
  // 未注入条目的文本不得出现在输出里
  for (const entry of over) {
    assert.equal(built.text.includes(world.entries.find(item => item.id === entry.id).text), false, `${entry.id} 不得进入最终文本`)
  }
})

test('G6 world.json 缺失目录不阻塞、非法别名不炸', async () => {
  const { service, dataDir } = await makeService()
  const storyId = await storyWithWorld(service, dataDir, {
    world: { schema: WORLD_SCHEMA, places: [{ id: 'p', name: '甲', aliases: [null, 123, '  ', '乙'], brief: '描述' }] },
    scene: { location: '甲', time: '日间' },
  })
  const parts = service.promptPartsForStory(storyId)
  assert.equal(parts.meta.worldStatus, 'ok')
  const place = parts.meta.worldBriefs.find(brief => brief.placeId === 'p')
  assert.equal(place.included, true)
  // 非法别名被过滤，只剩合法字符串
  const world = service.worldStatus(storyId)
  assert.deepEqual(world.places[0].aliases, ['乙'])
})

// ── H. 既有能力回归 ───────────────────────────────────────────────────────
test('H1 sceneText / sceneHash / CONTEXT_VERSION 不受世界资料影响', async () => {
  const { service, dataDir } = await makeService()
  const withoutWorld = await storyWithWorld(service, dataDir, { world: null })
  const withWorld = await storyWithWorld(service, dataDir)
  await service.updateScene(withoutWorld, { location: '北宇治高中', time: '放学后', light: '晴', sound: '人声', present: ['黄前久美子'] })
  await service.updateScene(withWorld, { location: '北宇治高中', time: '放学后', light: '晴', sound: '人声', present: ['黄前久美子'] })
  const a = service.promptPartsForStory(withoutWorld)
  const b = service.promptPartsForStory(withWorld)
  // sceneHeader 含 storyId（两故事不同），归一化后再逐字比对正文与五行。
  assert.equal(a.scene.replace(withoutWorld, '<ID>'), b.scene.replace(withWorld, '<ID>'), 'sceneText 除 storyId 外必须逐字相同')
  assert.notEqual(a.meta.sceneHash, b.meta.sceneHash)   // 因 storyId 不同
  assert.equal(a.meta.sceneHash, sha(a.scene))
  assert.equal(b.meta.sceneHash, sha(b.scene))
  assert.ok(!b.scene.includes('世界常识'), '世界资料绝不能进 sceneText')
  assert.equal(a.scene.includes('世界常识'), false, '世界资料绝不能进 sceneText')
  // 有 world 时世界段非空，无 world 时为空
  assert.equal(a.worldContext, '')
  assert.ok(b.worldContext.length > 0)
})

test('H2 世界资料与记忆不重复注入：命中被标 duplicate-world-context', async () => {
  const { service, dataDir } = await makeService()
  const storyId = await storyWithWorld(service, dataDir)
  // 让一段与已注入的无条件世界常识逐字一致的内容进入账本（作者事实）。
  // 不使用坡道：作者本拍提到它时，brief 是按需激活的，不能把另一拍才该出现的资料当成去重前提。
  service.appendAuthorEvent(storyId, {
    kind: 'note', summary: '宇治川沿岸有堤岸步道，傍晚风大；市内通学多用自行车或步行。',
  })
  const duplicatedEventId = readFileSync(join(dataDir, 'stories', storyId, 'ledger.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)).at(-1).id
  const parts = service.promptPartsForStory(storyId, { query: '宇治川沿岸的步道怎样？' })
  const excluded = parts.memoryView.excluded ?? []
  const dup = excluded.filter(item => item.reason === 'duplicate-world-context')
  assert.ok(parts.meta.worldHash, '世界资料在装配中生效')
  assert.ok(Array.isArray(excluded))
  assert.ok(dup.length > 0, '完全重复的世界资料必须实际命中去重，不得只检查数组存在')
  assert.ok(dup.some(item => item.id === duplicatedEventId), '定向作者事件必须走生产去重路径')
  // 反向：记忆帧不得整段复制世界常识的完整行
  const worldLines = parts.worldContext.split('\n').filter(line => line.length >= 20)
  for (const line of worldLines) {
    assert.equal(parts.memory.includes(line), false, `记忆帧不得重复世界常识行：${line.slice(0, 20)}…`)
  }
  assert.equal(parts.memory.includes('宇治川沿岸有堤岸步道，傍晚风大'), false)
})

test('H3 检查器登记世界段与子项排除原因', async () => {
  const { service, dataDir } = await makeService()
  const storyId = await storyWithWorld(service, dataDir)
  await seedBinding(service, 'session-h3', storyId)
  const inspector = service.inspectStory(storyId, { sessionId: 'session-h3' })
  const block = inspector.blocks.find(item => item.id === 'world-context')
  assert.ok(block, '检查器必须列出世界常识段')
  assert.equal(block.kind, 'world')
  assert.equal(block.version, 2)
  assert.equal(block.hash, service.promptPartsForStory(storyId).meta.worldHash)
  assert.ok(block.briefs.length > 0)
  assert.ok(block.entries.length > 0)
  assert.ok(inspector.omissions.some(item => item.id === 'world-entry:world-uji-bridge-season'))
})

test('H4 快照包含 world.json：作者纠正后可回滚', async () => {
  const { service, dataDir } = await makeService()
  const storyId = await storyWithWorld(service, dataDir)
  const before = JSON.parse(readFileSync(worldPath(dataDir, storyId), 'utf8'))
  const result = await service.updateWorld(storyId, { time: { mode: 'dated', date: '2016-05-19', phase: 'night' } })
  assert.ok(result.snapshot, '写世界资料前必须留快照')
  const snapWorld = join(dataDir, 'stories', storyId, 'snapshots', result.snapshot, 'world.json')
  assert.ok(existsSync(snapWorld), '快照目录必须含 world.json')
  assert.equal(JSON.parse(readFileSync(snapWorld, 'utf8')).time.date, before.time.date)
})

test('H5 分部分更新语义：未提供继承、null 清空、无字段不递增', async () => {
  const { service, dataDir } = await makeService()
  const storyId = await storyWithWorld(service, dataDir)
  const v0 = service.storyMeta(storyId)
  // 只改 date：places/entries 继承
  const r1 = await service.updateWorld(storyId, { time: { mode: 'dated', date: '2016-05-21' } })
  assert.equal(r1.changed, true)
  assert.equal(r1.world.places.length, UJI_WORLD.places.length)
  assert.equal(r1.world.entries.length, UJI_WORLD.entries.length)
  // 无可改字段
  const r2 = await service.updateWorld(storyId, {})
  assert.equal(r2.changed, false)
  assert.equal(service.worldStatus(storyId).version, r1.world.version)
  // 显式清空 entries
  const r3 = await service.updateWorld(storyId, { entries: [] })
  assert.equal(r3.changed, true)
  assert.equal(r3.world.entries.length, 0)
  assert.equal(r3.world.places.length, UJI_WORLD.places.length, 'places 不受影响')
  assert.equal(v0.sceneVersion, service.storyMeta(storyId).sceneVersion, '世界写入不得改 sceneVersion')
})

test('H6 世界资料与 scene 双轨：不改变 scene.time，冲突由措辞而非代码消解', async () => {
  const { service, dataDir } = await makeService()
  const storyId = await storyWithWorld(service, dataDir)
  await service.updateScene(storyId, { time: '第二天早上' })
  const parts = service.promptPartsForStory(storyId)
  // scene 五字段保留作者文本（逐字不动）
  assert.ok(parts.scene.includes('时间：第二天早上'))
  // 世界段给结构化锚点 + 明确来源与次序
  assert.ok(parts.worldContext.includes('2016-05-16'))
  assert.ok(parts.worldContext.includes('上次确认的时间基准'))
  // 世界段必须排在 scene 之后（帧内顺序）
  const text = [parts.scenePresentation, parts.scene, parts.sceneNote, parts.state, parts.worldContext, parts.standing, parts.cognition, parts.memory]
    .filter(Boolean).join('\n\n')
  assert.ok(text.indexOf(parts.scene) < text.indexOf(parts.worldContext), 'scene 必须在 worldContext 之前')
})

test('D6 会话作者输入进入世界装配：推进时旧条件实际排除', async () => {
  const { service, dataDir } = await makeService()
  const storyId = await storyWithWorld(service, dataDir)
  await seedBinding(service, 'session-d6', storyId)
  service.setMemoryQuery('session-d6', '第二天早上，我和久美子来到音乐教室。')
  const parts = service.promptParts('session-d6')
  assert.equal(parts.meta.worldTime.conditionsActive, false)
  assert.equal(parts.meta.worldEntries.find(entry => entry.id === 'world-kitauji-dismissal').reason, 'stale-temporal-anchor')
  assert.equal(parts.worldContext.includes('放学时段校门与坡道人流最密'), false)
})

test('W8 地点与读取边界：禁用/悬挂邻近不激活，歧义不误接设计资料', () => {
  const loaded = readWorld(JSON.stringify({
    schema: WORLD_SCHEMA,
    places: [
      { id: 'self', name: '本馆', parentId: 'missing-parent', brief: '本馆常识', nearbyIds: ['disabled', 'missing', 'disabled'] },
      { id: 'disabled', name: '旧馆', brief: '已停用资料', enabled: false },
      { id: 'parent', name: '城市', brief: '上级常识' },
      { id: 'other', name: '同城', aliases: ['城市'], designKey: '错误设计' },
    ],
    entries: [
      { id: 'public', text: '普通公开条目', when: {}, audience: 'public' },
      { id: 'secret', text: '作者私密条目', when: {}, audience: 'author' },
    ],
  }))
  assert.ok(loaded.warnings.some(warning => warning.code === 'place-dangling-parent'))
  const built = buildWorldContext({ loaded, scene: { location: '本馆' } })
  assert.equal(built.text.includes('已停用资料'), false)
  assert.equal(built.meta.briefs.filter(brief => brief.placeId === 'disabled').length, 0)
  assert.equal(built.text.includes('作者私密条目'), false)
  const ambiguous = readWorld(JSON.stringify({ schema: WORLD_SCHEMA, places: [{ id: 'a', name: '同名地', designKey: '甲' }, { id: 'b', name: '同名地', designKey: '乙' }] }))
  assert.equal(resolveDesignKey(ambiguous.world, { location: '同名地' }), null)
})

test('G7 世界段最终预算包含地点行与换行：输出绝不越过上限', () => {
  const loaded = readWorld(JSON.stringify({
    schema: WORLD_SCHEMA,
    places: [{ id: 'p', name: '长地点名称', brief: '固定地理资料', nearbyIds: [] }],
    entries: [{ id: 'e', text: '稳定常识', when: {} }],
  }))
  const built = buildWorldContext({ loaded, scene: { location: '长地点名称' }, budgetChars: 120 })
  assert.ok(built.text.length <= 120, `实际输出 ${built.text.length} 不得超过预算`)
  assert.equal(built.meta.chars, built.text.length)
  assert.ok(built.meta.excluded.some(item => item.reason === 'budget'))
})

test('H7 旧路径（contextLifecycle:false）实际 SystemPrompt 装配包含世界段', async () => {
  const { service, dataDir } = await makeService()
  const storyId = await storyWithWorld(service, dataDir)
  await seedBinding(service, 's-h7', storyId)
  const original = service.contextLifecycleEnabled
  service.contextLifecycleEnabled = () => false
  const ctx = new Context()
  ctx.roleplayLab = service
  try {
    ctx.systemPrompt = new SystemPrompt(ctx, SystemPrompt.Config({}))
    const { apply: applyAgent } = await import('../agent.js')
    applyAgent(ctx)
    const agent = { id: 's-h7', session: null }
    const assembly = await ctx.systemPrompt.assemble({ agent })
    const rendered = renderContextSnapshot(assembly)
    const world = assembly.contexts.find(section => section.name === 'roleplay-lab:world')
    assert.ok(world.text.includes('【世界常识·地点与日期】'))
    assert.ok(world.text.includes('校门外坡道'))
    assert.ok(rendered.includes(world.text), '最终运行时上下文必须实际包含世界段')
    assert.equal(service.prepareContextView({ id: 's-h7' }, service.promptParts('s-h7'), { turn: 1, step: 1 }), null)
  } finally {
    service.contextLifecycleEnabled = original
    await ctx.fiber.dispose()
  }
})

test('H8 worldHash 语义：空世界为 null，重复规范化确定性', () => {
  assert.equal(worldHashOf({ schema: WORLD_SCHEMA, version: 0, time: { mode: 'unspecified' }, places: [], entries: [] }), null)
  const loaded = readWorld(JSON.stringify(UJI_WORLD))
  const again = readWorld(JSON.stringify(UJI_WORLD))
  assert.equal(loaded.hash, again.hash)
  assert.equal(loaded.hash, worldHashOf(loaded.world))
  // 未知键不进哈希
  const withNoise = readWorld(JSON.stringify({ ...UJI_WORLD, comment: '作者备注', extra: { a: 1 } }))
  assert.equal(withNoise.hash, loaded.hash)
  // 内容变化必须改哈希
  const changed = readWorld(JSON.stringify({ ...UJI_WORLD, places: UJI_WORLD.places.map(place => place.id === 'place-slope' ? { ...place, brief: '更陡' } : place) }))
  assert.notEqual(changed.hash, loaded.hash)
})
