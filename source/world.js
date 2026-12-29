/**
 * 轻量世界常识（M9）：地点注册表 + 日期锚点 + 条件世界资料。
 *
 * 本模块只做三件事，全部是**纯函数、只读、不写盘**：
 *   1. `readWorld()`      —— 读取/校验 `world.json`，缺失或损坏时降级为空世界；
 *   2. `resolvePlace()`   —— 把自由文本地点（`scene.location` 或作者本拍措辞）
 *                            以确定性的名称/别名归一化匹配解析成稳定 placeId；
 *   3. `buildWorldContext()` —— 用结构键激活地点简介与世界常识条目，
 *                            按独立预算裁剪，产出 `parts.worldContext` 文本与诊断。
 *
 * 设计边界（与 M9-1 定稿一致，不得越界）：
 *  - **资料不是断言**：本模块只回答「这个世界通常是什么样、故事大概处在什么日期」，
 *    不回答「此刻谁在哪、天气如何」。这些属于 `scene.json` 与正文。
 *  - **确定性**：同一输入必须渲染出逐字相同的文本，否则
 *    `revision = digest({sessionId, revisions, text})` 会失效，冷恢复与 Fork 帧身份校验随之失效。
 *    因此这里没有随机、没有递归、没有时间依赖、没有全文扫描。
 *  - **缺失即降级**：没有 `world.json` → 空文本；地点解析不到 → 只说「未登记」，绝不猜；
 *    日期未指定 → 绝不出现任何确定日期。
 *  - **不做**：坐标、距离、路线、日程、事件调度、地图、向量、概率、递归激活、token 计数。
 *
 * 本模块不导入任何宿主模块，可直接单测。
 */
import { createHash } from 'node:crypto'

/** world.json 的 schema 标识；读取时只认这一个值。 */
export const WORLD_SCHEMA = 'sekai-world/1'
/** 世界资料独立预算：认知+记忆的 1800 之外单算，不挤占召回。 */
export const WORLD_CONTEXT_BUDGET_CHARS = 1200
/** 单条地点简介上限；超过视为配置错误（保存时拒绝，读取时整条排除）。 */
export const PLACE_BRIEF_MAX_CHARS = 240
/** 单条世界常识条目上限。 */
export const ENTRY_TEXT_MAX_CHARS = 600
/** 地点数量上限；超过的登记表在保存时拒绝。 */
export const MAX_PLACES = 60
/** 世界常识条目数量上限。 */
export const MAX_ENTRIES = 40
/** 每轮最多注入的地点简介条数（自身 + 祖先 + 邻近）。 */
export const MAX_BRIEFS = 6
/** 每个地点最多登记的邻近地点数。 */
export const MAX_NEARBY = 4
/** 祖先链最大深度，防循环 parentId 造成无限上溯。 */
export const MAX_ANCESTOR_DEPTH = 6

/** 时段枚举。顺序即由早到晚，供诊断与显示使用。 */
export const PHASES = Object.freeze(['dawn', 'morning', 'noon', 'afternoon', 'evening', 'night'])
/** 时段的中文短标签；未登记时段时显示「时段未指明」。 */
export const PHASE_LABEL = Object.freeze({
  dawn: '凌晨', morning: '早上', noon: '正午', afternoon: '午后', evening: '傍晚', night: '夜里',
})
/** 星期派生结果的中文标签，0=周日。 */
const WEEKDAY_LABEL = Object.freeze(['周日', '周一', '周二', '周三', '周四', '周五', '周六'])
/** 公历季节（按月份），仅用于「春/夏/秋/冬」这种背景提示。 */
const SEASON_LABEL = Object.freeze({ spring: '春', summer: '夏', autumn: '秋', winter: '冬' })
/** 地点层级标签：只作展示，不参与任何几何计算。 */
const PLACE_KINDS = Object.freeze(['city', 'area', 'building', 'room', 'street'])
/** 条目受众：public 可注入；author 仅工作台可见。不扩展为权限引擎。 */
const AUDIENCES = Object.freeze(['public', 'author'])

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/u

const emptyWorld = () => ({
  schema: WORLD_SCHEMA,
  version: 0,
  time: { mode: 'unspecified', date: null, phase: null, clock: null, label: null },
  places: [],
  entries: [],
})

/** 与 memory.js 的 `normalizeForCompare` 同口径：去全部空白 + 小写。 */
export function normalizeText(text) {
  return String(text ?? '').replace(/\s+/gu, '').toLowerCase()
}

function sha256(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex')
}

const asString = (value, max = 2000) => (typeof value === 'string' ? value.trim().slice(0, max) : '')
const asStringList = (value, { max = 40, each = 80 } = {}) => (Array.isArray(value) ? value : [])
  .filter(item => typeof item === 'string' && item.trim() !== '')
  .map(item => item.trim().slice(0, each))
  .slice(0, max)

/**
 * 校验日期是否为真实日历日（拒绝 2016-02-30 这类）。
 * @returns {{ok:boolean, y?:number, m?:number, d?:number}}
 */
export function parseIsoDate(value) {
  const match = DATE_PATTERN.exec(String(value ?? '').trim())
  if (!match) return { ok: false }
  const y = Number(match[1])
  const m = Number(match[2])
  const d = Number(match[3])
  if (m < 1 || m > 12 || d < 1 || d > 31) return { ok: false }
  const probe = new Date(Date.UTC(y, m - 1, d))
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== m - 1 || probe.getUTCDate() !== d) return { ok: false }
  return { ok: true, y, m, d }
}

/**
 * 由日期派生星期与季节。**只在读取时计算，永不存储**——
 * 存了必然出现「日期改了星期没改」的不一致，而那种不一致只能靠校验器补，是净负债。
 * @returns {{weekday:number, weekdayLabel:string, season:string, seasonLabel:string}|null}
 */
export function deriveCalendar(date) {
  const parsed = parseIsoDate(date)
  if (!parsed.ok) return null
  // 1970-01-01 是周四（4）。用 UTC 天数做纯算术，不受本地时区影响。
  const days = Math.floor(Date.UTC(parsed.y, parsed.m - 1, parsed.d) / 86400000)
  const weekday = ((days + 4) % 7 + 7) % 7
  const season = parsed.m >= 3 && parsed.m <= 5 ? 'spring'
    : parsed.m >= 6 && parsed.m <= 8 ? 'summer'
      : parsed.m >= 9 && parsed.m <= 11 ? 'autumn' : 'winter'
  return { weekday, weekdayLabel: WEEKDAY_LABEL[weekday], season, seasonLabel: SEASON_LABEL[season] }
}

/** 归一化时间块；任何非法值都退回「未指定」，绝不编造日期。 */
function normalizeTime(raw, warnings) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const label = asString(source.label, 40)
  const mode = source.mode === 'dated' ? 'dated' : 'unspecified'
  const date = asString(source.date, 10)
  const phase = PHASES.includes(source.phase) ? source.phase : null
  const clock = /^([01]\d|2[0-3]):[0-5]\d$/u.test(asString(source.clock, 5)) ? asString(source.clock, 5) : null
  if (phase === null && typeof source.phase === 'string' && source.phase.trim() !== '') {
    warnings.push({ code: 'time-invalid-phase', value: String(source.phase).slice(0, 20) })
  }
  if (mode === 'dated') {
    if (!parseIsoDate(date).ok) {
      // 声称「有日期」但日期不可解析：退回未指定，而不是保留一个假日期。
      warnings.push({ code: 'time-invalid-date', value: date })
      return { mode: 'unspecified', date: null, phase, clock, label: label || null }
    }
    return { mode: 'dated', date, phase, clock, label: label || null }
  }
  // 未指定模式下日期必须为空：保留它等于让模型看到一个「未确认却被当成时间」的值。
  if (date !== '') warnings.push({ code: 'time-dropped-unverified-date', value: date })
  return { mode: 'unspecified', date: null, phase, clock, label: label || null }
}

/** 归一化地点表：拒绝重复 id、悬挂 parentId、非法 kind；循环 parentId 在收集祖先时截断。 */
function normalizePlaces(raw, warnings) {
  const list = Array.isArray(raw) ? raw : []
  const seen = new Set()
  const places = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const id = asString(item.id, 64)
    if (id === '') {
      warnings.push({ code: 'place-missing-id', name: asString(item.name, 80) })
      continue
    }
    if (seen.has(id)) {
      // 重复 id 会让「同一地点」出现两份不同资料，注入时无法判定用哪一份。
      warnings.push({ code: 'place-duplicate-id', id })
      continue
    }
    seen.add(id)
    const name = asString(item.name, 80) || id
    const kind = PLACE_KINDS.includes(item.kind) ? item.kind : 'area'
    places.push({
      id,
      name,
      aliases: asStringList(item.aliases, { max: 12, each: 60 }).filter(alias => normalizeText(alias) !== normalizeText(name)),
      parentId: asString(item.parentId, 64) || null,
      kind,
      brief: asString(item.brief, PLACE_BRIEF_MAX_CHARS * 2),
      nearbyIds: asStringList(item.nearbyIds, { max: MAX_NEARBY, each: 64 }).filter(other => other !== id),
      designKey: asString(item.designKey, 120) || null,
      enabled: item.enabled !== false,
    })
  }
  // parentId 悬挂：指向不存在的地点。保留记录（作者可能稍后补），但明确告警。
  const ids = new Set(places.map(place => place.id))
  for (const place of places) {
    if (place.parentId !== null && !ids.has(place.parentId)) {
      warnings.push({ code: 'place-dangling-parent', id: place.id, parentId: place.parentId })
    }
    place.nearbyIds = place.nearbyIds.filter(other => {
      const target = places.find(item => item.id === other)
      if (!target || target.enabled === false) warnings.push({ code: 'place-invalid-nearby', id: place.id, nearbyId: other })
      return target?.enabled !== false
    })
  }
  return places
}

/** 归一化条件条目。`when` 只认四个确定性键，其余一律忽略（不引入条件表达式）。 */
function normalizeEntries(raw, warnings) {
  const list = Array.isArray(raw) ? raw : []
  const seen = new Set()
  const entries = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const id = asString(item.id, 64)
    const text = asString(item.text, ENTRY_TEXT_MAX_CHARS * 2)
    if (id === '') {
      warnings.push({ code: 'entry-missing-id' })
      continue
    }
    if (seen.has(id)) {
      warnings.push({ code: 'entry-duplicate-id', id })
      continue
    }
    if (text === '') {
      warnings.push({ code: 'entry-empty-text', id })
      continue
    }
    seen.add(id)
    const whenRaw = item.when && typeof item.when === 'object' ? item.when : {}
    const phase = Array.isArray(whenRaw.phase) ? whenRaw.phase : (typeof whenRaw.phase === 'string' ? [whenRaw.phase] : [])
    const weekday = Array.isArray(whenRaw.weekday) ? whenRaw.weekday : (typeof whenRaw.weekday === 'string' ? [whenRaw.weekday] : [])
    entries.push({
      id,
      text,
      when: {
        placeId: asString(whenRaw.placeId, 64) || null,
        phase: phase.filter(value => PHASES.includes(value)),
        weekday: weekday.map(value => String(value).trim().toLowerCase()).filter(value => value !== '').slice(0, 7),
        terms: asStringList(whenRaw.terms, { max: 12, each: 40 }),
      },
      order: Number.isFinite(Number(item.order)) ? Math.floor(Number(item.order)) : 100,
      enabled: item.enabled !== false,
      audience: AUDIENCES.includes(item.audience) ? item.audience : 'public',
    })
  }
  return entries
}

/**
 * 读取并校验世界资料。
 *
 * @param {string|undefined|null} rawText  `world.json` 的原始文本（由调用方负责读文件）。
 * @returns {{status:'absent'|'invalid'|'ok', world:object, hash:string|null, warnings:Array}}
 *   - `absent`：文件不存在或为空 —— 空世界，不报错；
 *   - `invalid`：JSON 不可解析 —— 空世界 + 告警，**绝不**用半截数据推演；
 *   - `ok`：校验后可用。
 */
export function readWorld(rawText) {
  if (typeof rawText !== 'string' || rawText.trim() === '') {
    return { status: 'absent', world: emptyWorld(), hash: null, warnings: [] }
  }
  let parsed = null
  try {
    parsed = JSON.parse(rawText)
  } catch (error) {
    return {
      status: 'invalid', world: emptyWorld(), hash: null,
      warnings: [{ code: 'world-json-unparsable', detail: String(error?.message ?? error).slice(0, 200) }],
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { status: 'invalid', world: emptyWorld(), hash: null, warnings: [{ code: 'world-not-object' }] }
  }
  const warnings = []
  if (parsed.schema !== WORLD_SCHEMA) warnings.push({ code: 'world-schema-mismatch', value: String(parsed.schema ?? '').slice(0, 40) })
  const world = {
    schema: WORLD_SCHEMA,
    version: Number.isFinite(Number(parsed.version)) ? Math.max(0, Math.floor(Number(parsed.version))) : 0,
    time: normalizeTime(parsed.time, warnings),
    places: normalizePlaces(parsed.places, warnings),
    entries: normalizeEntries(parsed.entries, warnings),
  }
  return { status: 'ok', world, hash: sha256(canonicalWorld(world)), warnings }
}

/**
 * 世界资料的规范化序列化：键顺序固定，用于计算 hash。
 * 只覆盖**已归一化**的字段——未知键不进 hash，因此作者手写的注释性字段
 * 不会造成「内容没变但 hash 变了」的帧抖动。
 */
export function canonicalWorld(world) {
  const source = world && typeof world === 'object' ? world : emptyWorld()
  return JSON.stringify({
    schema: WORLD_SCHEMA,
    version: Number(source.version) || 0,
    time: {
      mode: source.time?.mode === 'dated' ? 'dated' : 'unspecified',
      date: source.time?.date ?? null,
      phase: source.time?.phase ?? null,
      clock: source.time?.clock ?? null,
      label: source.time?.label ?? null,
    },
    places: (Array.isArray(source.places) ? source.places : []).map(place => ({
      id: place.id, name: place.name, aliases: place.aliases ?? [], parentId: place.parentId ?? null,
      kind: place.kind ?? 'area', brief: place.brief ?? '', nearbyIds: place.nearbyIds ?? [],
      designKey: place.designKey ?? null, enabled: place.enabled !== false,
    })),
    entries: (Array.isArray(source.entries) ? source.entries : []).map(entry => ({
      id: entry.id, text: entry.text,
      when: {
        placeId: entry.when?.placeId ?? null,
        phase: entry.when?.phase ?? [],
        weekday: entry.when?.weekday ?? [],
        terms: entry.when?.terms ?? [],
      },
      order: Number(entry.order) || 100, enabled: entry.enabled !== false,
      audience: entry.audience === 'author' ? 'author' : 'public',
    })),
  })
}

/** 世界资料的稳定 hash；空世界返回 null（用于 revisions 里区分「没有世界资料」）。 */
export function worldHashOf(world) {
  if (!world || (!Array.isArray(world.places) && !Array.isArray(world.entries))) return null
  if ((world.places ?? []).length === 0 && (world.entries ?? []).length === 0 && world.time?.mode !== 'dated') return null
  return sha256(canonicalWorld(world))
}

// ── 地点解析（确定性文本匹配，不做中文分词） ────────────────────────────────

/**
 * 把自由文本地点解析成稳定 placeId。
 *
 * 匹配口径（**不用** `tokenize()` 的双字切分 —— 那会把「宇治桥」拆成「宇治/治桥」，
 * 对完整地点名反而更差）：
 *   1. 归一化（去空白 + 小写）后做**子串包含**判断，要求命中长度 ≥ 2；
 *   2. 同一地点多个别名命中只算一次；
 *   3. **最长明确匹配优先**：命中文本越长越具体（「宇治桥附近」里的「宇治桥」
 *      胜过「宇治」）；同长时按登记顺序，保证确定性；
 *   4. 出现多个**长度相同且都有效**的候选 → 判定歧义，返回 `ambiguous`，不猜；
 *   5. 完全解析不到 → `null`，由调用方降级为「地点未登记」。
 *
 * @param {string} locationText 待解析文本（`scene.location` 或作者本拍措辞）
 * @param {Array} places 已归一化的地点表
 * @returns {{placeId:string|null, matched:string|null, ambiguous:boolean, candidates:Array<{id:string,matched:string}>}}
 */
export function resolvePlace(locationText, places) {
  const haystack = normalizeText(locationText)
  const list = Array.isArray(places) ? places : []
  const none = { placeId: null, matched: null, ambiguous: false, candidates: [] }
  if (haystack === '') return none
  /** @type {Array<{id:string, matched:string, length:number, order:number}>} */
  const hits = []
  for (const [order, place] of list.entries()) {
    if (place.enabled === false) continue
    // 同一地点的 name 与多个 alias 可能有包含关系（「宇治桥」与「宇治桥附近」）：
    // 取该地点自身**最长**的一个命中，避免同一地点被不同别名重复计入。
    let best = null
    for (const candidate of [place.name, ...(place.aliases ?? [])]) {
      const needle = normalizeText(candidate)
      if (needle === '') continue
      // 单字地名（「家」「校」）只接受**完全相等**，不做子串：否则任何一个含该字的
      // 长句都会被判成那个地点，噪声远大于收益。
      if (needle.length < 2 && haystack !== needle) continue
      if (!haystack.includes(needle)) continue
      if (best === null || needle.length > best.length) best = { matched: candidate, length: needle.length }
    }
    if (best) hits.push({ id: place.id, matched: best.matched, length: best.length, order })
  }
  if (hits.length === 0) return none
  hits.sort((left, right) => (right.length - left.length) || (left.order - right.order))
  const top = hits.filter(hit => hit.length === hits[0].length)
  if (top.length > 1) {
    // 多个同等具体的不同地点：既不取第一个，也不合并，交回调用方降级。
    return { placeId: null, matched: null, ambiguous: true, candidates: top.map(hit => ({ id: hit.id, matched: hit.matched })) }
  }
  return { placeId: hits[0].id, matched: hits[0].matched, ambiguous: false, candidates: hits.map(hit => ({ id: hit.id, matched: hit.matched })) }
}

/**
 * 解析当前场景地点对应的**场景设计资料键**。
 * `sceneDesignParts()` 只按 `scene.location` 精确字符串匹配设计资料键，
 * 所以作者改名后旧资料会失联。这里用稳定 ID 的 `designKey` 把它接回去。
 * @returns {string|null} 命中的 designKey；未命中或与原文相同则返回 null（调用方保持原行为）
 */
export function resolveDesignKey(world, scene) {
  const location = scene && typeof scene.location === 'string' ? scene.location.trim() : ''
  if (location === '') return null
  const places = world?.places ?? []
  const resolved = resolvePlace(location, places)
  if (!resolved.placeId) return null
  const place = places.find(item => item.id === resolved.placeId)
  const key = place?.designKey
  if (typeof key !== 'string' || key.trim() === '') return null
  if (key.trim() === location) return null
  return key.trim()
}

/** 收集祖先链（由近及远），遇循环或超深即停。返回的链**不含自身**。 */
export function ancestorsOf(placeId, places) {
  const byId = new Map((Array.isArray(places) ? places : []).map(place => [place.id, place]))
  const chain = []
  // 自身先进 seen：循环 parentId（甲→乙→甲）在回到自身时立即截断，不把自身当成祖先。
  const seen = new Set([placeId])
  let cursor = byId.get(placeId)?.parentId ?? null
  let depth = 0
  while (cursor !== null && depth < MAX_ANCESTOR_DEPTH) {
    if (seen.has(cursor)) break        // 循环 parentId：静默截断，不抛错、不无限上溯
    const place = byId.get(cursor)
    if (!place) break
    seen.add(cursor)
    chain.push(place)
    cursor = place.parentId ?? null
    depth += 1
  }
  return chain
}

// ── 世界资料激活与渲染 ────────────────────────────────────────────────────

const PHASE_TEXT = phase => PHASE_LABEL[phase] ?? '时段未指明'

/** 日期行：逐字决定模型看到什么。 */
function timeLine(world, { authorMentions = false } = {}) {
  const time = world?.time ?? {}
  const version = Number(world.version) || 0
  if (time.mode === 'dated') {
    const cal = deriveCalendar(time.date)
    const parts = [`日期：${time.date}`]
    if (cal) parts.push(`（${cal.weekdayLabel}）`)
    if (cal) parts.push(`·${cal.seasonLabel}`)
    if (time.phase) parts.push(`·${PHASE_TEXT(time.phase)}`)
    if (time.clock) parts.push(` ${time.clock}`)
    parts.push(`  [作者确认·世界资料第 ${version} 版，这是上次确认的时间基准，不是本拍当前时刻]`)
    return parts.join('')
  }
  const parts = ['日期：未指定（作者尚未确认故事日期）']
  if (time.phase) parts.push(`·${PHASE_TEXT(time.phase)}`)
  if (time.label) parts.push(`·${time.label}`)
  if (authorMentions) parts.push('；本拍作者写到了时间推进，以作者输入为准，不写入世界资料')
  return parts.join('')
}

/** 条目条件命中判定。全部键都是「缺省即不限」；**没有**条件表达式、正则、递归。 */
function entryMatches(entry, key) {
  const when = entry.when ?? {}
  if (when.placeId && !key.scopeIds.has(when.placeId)) return false
  if (Array.isArray(when.phase) && when.phase.length > 0) {
    if (!key.temporalConditionsActive || !key.phase || !when.phase.includes(key.phase)) return false
  }
  if (Array.isArray(when.weekday) && when.weekday.length > 0) {
    if (!key.temporalConditionsActive || !key.weekdayToken || !when.weekday.includes(key.weekdayToken)) return false
  }
  if (Array.isArray(when.terms) && when.terms.length > 0) {
    if (key.authorTerms.size === 0) return false
    if (!when.terms.some(term => key.authorTerms.has(normalizeText(term)))) return false
  }
  return true
}

/** 星期 token（`mon`..`sun`）→ 中文标签，供匹配与展示共用。 */
const WEEKDAY_TOKEN = Object.freeze(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'])

/**
 * 结构键：本轮激活的全部确定性输入。
 * 只读 `world.time`、`places`、`scene.location/present`、作者本拍输入文本。
 * **不读**账本、不读记忆帧、不读认知帧 —— 单向依赖，不会形成循环。
 */
export function buildWorldKey({ world, scene, authorText = '' } = {}) {
  const places = Array.isArray(world?.places) ? world.places : []
  const locationText = scene && typeof scene.location === 'string' ? scene.location.trim() : ''
  const resolved = resolvePlace(locationText, places)
  const selfId = resolved.placeId
  const self = selfId ? places.find(place => place.id === selfId) ?? null : null
  const ancestors = selfId ? ancestorsOf(selfId, places) : []
  const neighborIds = (self?.nearbyIds ?? []).filter(id => id !== selfId)
  const neighbors = neighborIds.map(id => places.find(place => place.id === id)).filter(Boolean)
  // 作者本拍提到的地点：只解析**地点名词表**里的词，不解析整句。
  const mentioned = []
  const mentionedIds = new Set()
  for (const place of places) {
    if (place.enabled === false) continue
    if (place.id === selfId) continue
    const hit = resolvePlace(authorText, [place])
    if (hit.placeId === place.id && !mentionedIds.has(place.id)) {
      mentionedIds.add(place.id)
      mentioned.push(place)
    }
  }
  const cal = world?.time?.mode === 'dated' ? deriveCalendar(world.time.date) : null
  return {
    locationText,
    placeId: selfId,
    place: self,
    ancestors,
    neighbors,
    mentioned,
    // 条目作用域：**当前地点 + 祖先**。不含邻接，也不含「作者本拍提到的地点」——
    // 后者只提供 brief 级常识。让提及改写条目的激活面，等于让一句随口提到
    // 就把目的地整段世界设定搬进上下文。
    scopeIds: new Set([selfId, ...ancestors.map(place => place.id)].filter(Boolean)),
    mentionedIds,
    ambiguous: resolved.ambiguous,
    phase: world?.time?.phase ?? null,
    weekdayToken: cal ? WEEKDAY_TOKEN[cal.weekday] : null,
    // 时间条件是否仍可用由账本中显式作者推进与 world 版本共同决定；
    // 不解析具体新日期，也不靠轮次或关键词写回权威状态。
    authorTerms: new Set(tokenizeTerms(authorText)),
  }
}

/** 词面切分：只取完整词与中文连续串，用于与作者维护的 `when.terms` 比对。 */
function tokenizeTerms(text) {
  const normalized = normalizeText(text)
  if (normalized === '') return []
  const terms = new Set()
  for (const match of normalized.matchAll(/[\u4e00-\u9fff]+/gu)) terms.add(match[0])
  for (const match of normalized.matchAll(/[a-z0-9]{2,}/gu)) terms.add(match[0])
  return [...terms]
}

/**
 * 装配 `parts.worldContext`。
 *
 * @param {object} input
 * @param {{status:string, world:object, hash:string|null, warnings:Array}} [input.loaded] `readWorld()` 的结果
 * @param {object} [input.scene] `scene.json`（只读 location/present）
 * @param {string} [input.authorText] 作者本拍输入，仅用于地点词与时间词面提示
 * @param {string} [input.queryText] 只读查询文本（如场景种子工具的 query）；只参与地点词提示，不被当作作者输入
 * @param {Array} [input.events] 已入账事件，仅用于继承显式场景时间变化的保守状态
 * @param {number|null} [input.worldVersion] 当前 world.json 版本，供作者 PUT 重置该状态
 * @param {object} [input.design] `sceneDesignParts()` 的结果，用于跳过已被整份注入的地点简介
 * @param {number} [input.budgetChars] 预算，默认 WORLD_CONTEXT_BUDGET_CHARS
 * @returns {{text:string, meta:object}}
 */
export function buildWorldContext({ loaded, scene, authorText = '', queryText = '', events = [], worldVersion = null, design = null, budgetChars = WORLD_CONTEXT_BUDGET_CHARS } = {}) {
  const status = loaded?.status ?? 'absent'
  const world = loaded?.world ?? emptyWorld()
  const warnings = Array.isArray(loaded?.warnings) ? loaded.warnings : []
  const designKey = typeof design?.meta?.location === 'string' ? design.meta.location.trim() : ''
  const designValid = design?.meta?.valid === true && designKey !== ''
  // 查询词只用于地点名词提示；时间推进与「本拍作者写到时间」只认真正的作者输入。
  const mentionText = [authorText, queryText].filter(text => typeof text === 'string' && text.trim() !== '').join('\n')
  const key = buildWorldKey({ world, scene, authorText: mentionText })
  const temporalConditionsActive = temporalConditionsRemainActive({ world, events, worldVersion, authorText })
  const budget = Math.max(0, Number(budgetChars) || 0)
  const meta = {
    status,
    version: Number(world.version) || 0,
    hash: loaded?.hash ?? worldHashOf(world),
    budget,
    chars: 0,
    activePlaceId: key.placeId,
    activePlaceName: key.place?.name ?? null,
    unresolvedLocation: key.placeId ? '' : key.locationText,
    ambiguous: key.ambiguous,
    time: {
      mode: world.time?.mode ?? 'unspecified',
      date: world.time?.date ?? null,
      phase: world.time?.phase ?? null,
      clock: world.time?.clock ?? null,
      label: world.time?.label ?? null,
      weekday: key.weekdayToken,
      source: 'author',
      version: Number(world.version) || 0,
      conditionsActive: temporalConditionsActive,
    },
    briefs: [],
    entries: [],
    warnings,
    excluded: [],
  }
  if (status === 'absent') {
    meta.reason = 'no-world-file'
    return { text: '', meta }
  }
  if (status === 'invalid') {
    // 损坏的世界资料不得参与推演：宁可这一拍没有世界常识，也不拿半截数据当真。
    meta.reason = 'world-invalid'
    return { text: '', meta }
  }

  // ── 1. 收集地点简介：自身 → 祖先（近→远）→ 邻近。同一 id 只留一份。 ──────────
  const briefCandidates = []
  const seenBrief = new Set()
  const pushBrief = (place, role) => {
    if (!place || seenBrief.has(place.id)) return
    seenBrief.add(place.id)
    briefCandidates.push({ place, role })
  }
  pushBrief(key.place, 'self')
  for (const place of key.ancestors) pushBrief(place, 'ancestor')
  for (const place of key.neighbors) pushBrief(place, 'nearby')
  // 作者本拍明确提到的其他地点：给简介，但**不改结构化当前位置**（不写 scene.json）。
  for (const place of key.mentioned) pushBrief(place, 'mentioned')

  // ── 2. 依序处理简介，独立预算、整条排除、记录原因 ─────────────────────────
  const lines = []
  let used = 0
  let contentLines = 0
  const header = '【世界常识·地点与日期】以下是作者登记的世界资料，不是本拍的处境确认。'
  const footer = '以上只是这个世界通常的样子。人物具体走向、此刻天气、谁在场，以作者本拍输入和已经写成的正文为准；作者写明去别处、写明时间推进时，按作者输入读取。本段只提供世界常识，不判定换场，也不要求叙事每次都提到这些地方。'
  used += header.length

  const timeText = timeLine(world, { authorMentions: looksLikeTimeMove(authorText) })
  used += timeText.length
  lines.push(timeText)
  // 只有作者确认过日期时，日期行本身才算「世界常识内容」；
  // 未指定日期时那行是「没有锚点」的说明，不值得为它单开一段。
  if (world.time?.mode === 'dated') contentLines += 1

  if (key.place) {
    const ancestors = key.ancestors.map(place => place.name)
    const chain = ancestors.length > 0 ? `；上级地点：${ancestors.join(' ← ')}` : ''
    lines.push(`地点：${key.place.name} 为当前场景登记地点${chain}`)
  } else if (key.locationText !== '') {
    lines.push(`地点：${key.locationText}（未在世界资料中登记；不推断其周边环境）`)
  } else {
    lines.push('地点：未登记（作者尚未确认故事地点；不推断环境）')
    // 地点尚未登记但世界资料里有已登记地点（典型：原生 Fork 的子故事继承了地点表、
    // 场景记录为空）：给一份**名字索引**，让模型知道「这个世界认识哪些地方」，
    // 但不指定其中任何一个是当前位置。这是常识可用性的下限，不是处境断言。
    const names = (world.places ?? []).filter(place => place.enabled !== false).slice(0, 10).map(place => place.name)
    if (names.length > 0) {
      const index = `已登记地点（仅供识别，不代表此刻在哪）：${names.join('、')}`
      if (used + index.length <= budget) {
        lines.push(index)
        used += index.length
        contentLines += 1
      }
    }
  }

  let briefCount = 0
  for (const { place, role } of briefCandidates) {
    const briefText = typeof place.brief === 'string' ? place.brief.trim() : ''
    if (briefText === '') {
      meta.briefs.push({ placeId: place.id, role, chars: 0, text: '', included: false, reason: 'no-brief' })
      continue
    }
    // 该地点的整份场景设计资料已被 sceneDesignParts 注入：简介重复，跳过。
    if (designValid && place.designKey === designKey) {
      meta.briefs.push({ placeId: place.id, role, chars: 0, text: '', included: false, reason: 'design-injected' })
      continue
    }
    if (briefText.length > PLACE_BRIEF_MAX_CHARS) {
      meta.briefs.push({ placeId: place.id, role, chars: briefText.length, text: '', included: false, reason: 'too-long' })
      continue
    }
    if (briefCount >= MAX_BRIEFS) {
      meta.briefs.push({ placeId: place.id, role, chars: briefText.length, text: '', included: false, reason: 'brief-limit' })
      continue
    }
    const line = `· ${place.name}：${briefText}`
    if (used + line.length > budget) {
      meta.briefs.push({ placeId: place.id, role, chars: line.length, text: '', included: false, reason: 'budget' })
      continue
    }
    lines.push(line)
    used += line.length
    briefCount += 1
    contentLines += 1
    meta.briefs.push({ placeId: place.id, role, chars: line.length, text: line, included: true, reason: null })
  }

  // ── 3. 条件条目：结构键匹配 + 确定性排序 + 去重 + 预算 ────────────────────
  const matched = (world.entries ?? [])
    .filter(entry => entry.enabled !== false)
    .filter(entry => entry.audience !== 'author')
    .filter(entry => entryMatches(entry, { ...key, temporalConditionsActive }))
  // 排序：order 降序；同 order 按登记顺序，保证逐字可复现。
  const orderIndex = new Map((world.entries ?? []).map((entry, index) => [entry.id, index]))
  matched.sort((left, right) => (right.order - left.order) || ((orderIndex.get(left.id) ?? 0) - (orderIndex.get(right.id) ?? 0)))
  const emitted = new Set()
  for (const entry of matched) {
    if (emitted.has(entry.id)) continue      // 一条目多路径命中只注入一次
    if (entry.text.length > ENTRY_TEXT_MAX_CHARS) {
      meta.entries.push({ id: entry.id, order: entry.order, chars: entry.text.length, included: false, reason: 'too-long' })
      continue
    }
    if (used + entry.text.length > budget) {
      meta.entries.push({ id: entry.id, order: entry.order, chars: entry.text.length, included: false, reason: 'budget' })
      continue
    }
    emitted.add(entry.id)
    lines.push(entry.text)
    used += entry.text.length
    contentLines += 1
    meta.entries.push({ id: entry.id, order: entry.order, chars: entry.text.length, included: true, reason: null })
  }
  for (const entry of world.entries ?? []) {
    if (emitted.has(entry.id)) continue
    if (meta.entries.some(item => item.id === entry.id)) continue
    if (entry.enabled === false) meta.entries.push({ id: entry.id, order: entry.order, chars: entry.text.length, included: false, reason: 'disabled' })
    else if (entry.audience === 'author') meta.entries.push({ id: entry.id, order: entry.order, chars: entry.text.length, included: false, reason: 'non-public-audience' })
    else if (!temporalConditionsActive && ((entry.when?.phase?.length ?? 0) > 0 || (entry.when?.weekday?.length ?? 0) > 0)) {
      meta.entries.push({ id: entry.id, order: entry.order, chars: entry.text.length, included: false, reason: 'stale-temporal-anchor' })
    } else meta.entries.push({ id: entry.id, order: entry.order, chars: entry.text.length, included: false, reason: 'not-matched' })
  }

  if (contentLines === 0) {
    // 只有标题与地点行、没有实际资料：不占用上下文，也不假装有世界常识。
    meta.chars = 0
    meta.reason = 'no-activatable-content'
    return { text: '', meta }
  }
  if (used + footer.length <= budget) {
    lines.push(footer)
    used += footer.length
  } else {
    meta.excluded.push({ reason: 'budget', target: 'footer' })
  }
  // 预算是最终 UTF-16 文本长度，包含地点行、标题及换行；不能只累计 brief/entry。
  // 低优先级尾段可整条省略，但任何已声明内容不得因计数漏项越过预算。
  let text = [header, ...lines].join('\n')
  if (text.length > budget) {
    if (lines.at(-1) === footer) {
      lines.pop()
      meta.excluded.push({ reason: 'budget', target: 'footer' })
      text = [header, ...lines].join('\n')
    }
    while (text.length > budget && lines.length > 1) {
      const removed = lines.pop()
      meta.excluded.push({ reason: 'budget', target: removed.slice(0, 120) })
      text = [header, ...lines].join('\n')
    }
  }
  meta.chars = text.length
  meta.used = text.length
  meta.reason = null
  return { text, meta }
}

/**
 * 时间条件是否仍可使用上次作者确认的锚点。
 *
 * 作者显式推进后，旧星期/时段的具体匹配值已不可靠；本拍与后续拍保守停用
 * 这些条件，但保留地点和无条件常识。只读取已入账的作者原文（authorScope），
 * 不从模型正文猜时间。作者 PUT 后 worldVersion 变化，暂停状态立即重置。
 * 这不是时间状态机：没有日期推算、时钟、轮次推进或任何写盘。
 */
export function temporalConditionsRemainActive({ world, events = [], worldVersion = null, authorText = '' } = {}) {
  if (looksLikeTimeMove(authorText)) return false
  const version = worldVersion ?? world?.version ?? 0
  const turns = (Array.isArray(events) ? events : []).filter(event => event?.kind === 'turn' && (event.status ?? 'committed') === 'committed')
  let lastVersion = null
  for (const turn of turns) {
    const at = turn.evidence?.atState?.worldVersion
    if (at !== undefined && at !== null) lastVersion = Number(at)
  }
  // 世界 PUT 改变版本后，旧拍不能再使新锚点失效。
  if (lastVersion !== null && lastVersion !== Number(version)) return true
  // 旧账本没有 worldVersion 时，仅在仍为第 0/1 版的既有故事中读取作者推进；
  // 已升级版本缺少版本证据时不猜旧拍是否适用于新锚点。
  const moved = turns.some(turn => {
    const at = turn.evidence?.atState?.worldVersion
    return (at === undefined || at === null ? Number(version) <= 1 : Number(at) === Number(version)) && looksLikeTimeMove(turn.authorScope ?? '')
  })
  return !moved
}

/**
 * 作者本拍输入是否写到了时间推进。
 * 只做**词面提示**，不是解析器：命中即给一句「以作者输入为准」，
 * 不提取日期、不推算、不写盘。误判的最坏后果是多一句提示，不会改任何状态。
 */
const TIME_MOVE_CUES = Object.freeze([
  '第二天', '次日', '翌日', '隔天', '后天', '昨天', '前天',
  '早上', '早晨', '清晨', '上午', '中午', '午后', '下午', '傍晚', '黄昏', '夜里', '晚上', '深夜', '今晚', '明早',
  '小时后', '分钟后', '一周后', '几天后', '数日后', '三天后', '两天后',
  '放学后', '下课后', '入夜', '天亮',
])

export function looksLikeTimeMove(text) {
  const source = String(text ?? '')
  if (source.trim() === '') return false
  return TIME_MOVE_CUES.some(cue => source.includes(cue))
}

/**
 * 校验作者提交的世界资料（保存前）。读取侧已做降级，这里做**拒绝**：
 * 保存一份注定不可用的配置比拒绝更糟。
 * @returns {{ok:true}|{ok:false, error:string}}
 */
export function validateWorldInput(candidate) {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return { ok: false, error: '世界资料必须是对象' }
  }
  const places = Array.isArray(candidate.places) ? candidate.places : []
  const entries = Array.isArray(candidate.entries) ? candidate.entries : []
  if (places.length > MAX_PLACES) return { ok: false, error: `地点数量 ${places.length} 超过 ${MAX_PLACES} 上限；未保存` }
  if (entries.length > MAX_ENTRIES) return { ok: false, error: `世界常识条目 ${entries.length} 超过 ${MAX_ENTRIES} 上限；未保存` }
  const ids = new Set()
  for (const place of places) {
    const id = asString(place?.id, 64)
    if (id === '') return { ok: false, error: '地点缺少稳定 id' }
    if (ids.has(id)) return { ok: false, error: `地点 id 重复：${id}；未保存` }
    ids.add(id)
    const brief = asString(place?.brief, PLACE_BRIEF_MAX_CHARS * 2)
    if (brief.length > PLACE_BRIEF_MAX_CHARS) {
      return { ok: false, error: `地点 ${id} 的简介 ${brief.length} 字符，超过 ${PLACE_BRIEF_MAX_CHARS} 上限；未保存` }
    }
    const nearby = Array.isArray(place?.nearbyIds) ? place.nearbyIds : []
    if (nearby.length > MAX_NEARBY) return { ok: false, error: `地点 ${id} 的邻近地点 ${nearby.length} 个，超过 ${MAX_NEARBY} 上限；未保存` }
    if (place?.parentId !== undefined && place?.parentId !== null && place.parentId === id) {
      return { ok: false, error: `地点 ${id} 的 parentId 指向自身；未保存` }
    }
  }
  // 循环 parentId：允许保存（可能是编辑中间态），但必须能被读取侧安全截断；这里只拒绝自环。
  const entryIds = new Set()
  for (const entry of entries) {
    const id = asString(entry?.id, 64)
    if (id === '') return { ok: false, error: '世界常识条目缺少 id' }
    if (entryIds.has(id)) return { ok: false, error: `世界常识条目 id 重复：${id}；未保存` }
    entryIds.add(id)
    if (asString(entry?.text, ENTRY_TEXT_MAX_CHARS * 2) === '') return { ok: false, error: `世界常识条目 ${id} 缺少文本；未保存` }
    if (asString(entry?.text, ENTRY_TEXT_MAX_CHARS * 2).length > ENTRY_TEXT_MAX_CHARS) {
      return { ok: false, error: `世界常识条目 ${id} 文本超过 ${ENTRY_TEXT_MAX_CHARS} 上限；未保存` }
    }
  }
  const time = candidate.time
  if (time && typeof time === 'object') {
    if (time.mode === 'dated' && !parseIsoDate(time.date).ok) {
      return { ok: false, error: `日期 ${String(time.date ?? '')} 不是有效的 YYYY-MM-DD 日历日；未保存` }
    }
    if (time.mode !== 'dated' && typeof time.date === 'string' && time.date.trim() !== '') {
      return { ok: false, error: '未指定模式下不得携带日期；请把 mode 设为 dated 或清空 date；未保存' }
    }
    if (time.phase !== undefined && time.phase !== null && !PHASES.includes(time.phase)) {
      return { ok: false, error: `未知时段：${String(time.phase)}；未保存` }
    }
  }
  return { ok: true }
}
