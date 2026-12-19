/**
 * SEKAI Simulator — Stage 2 R2 character state
 *
 * 逐故事/分支的人物状态档案（`character-state.json`）与轻量锚点/一次性考虑视图生成。
 *
 * 设计边界（与 `docs/SEKAI Simulator v1.0.1 Stage 2 R2 统一架构方案.md` 一致）：
 * - 本模块只拥有“人物视角的证据化状态”，不是世界事实权威，也不写 `scene.json` / `world.json`。
 * - 每条状态都必须带证据引用；`addEntry` 对所有 kind 一视同仁地要求非空 `evidence`。
 * - 不提供“每回合/全体人物自动更新”或“持久化小卡”生成器；`buildCharacterView` 生成的 text
 *   是临时、按需的考虑视图，不落盘。
 * - 人物状态彼此隔离：`buildCharacterView` 只读取该人物自己的条目与显式公开/已知事件。
 * - 人格核（persona kernel）只从该人物完整卡本身做确定性、非 LLM 的逐字抽取；完整卡不被替换，
 *   `sourceCardSha256` / `sourceCardChars` 记录来源。其他人物或世界状态不参与人格核抽取。
 * - 除 `loadCharacterState` / `saveCharacterState` 的磁盘 IO 外，所有导出函数都是纯函数：不修改入参，
 *   不读时钟、不用随机数。`updatedAt` 默认使用逻辑时钟（前值 + 1）；需要墙钟时间时由调用方显式传
 *   `now`（Unix 毫秒）。因此同一输入序列的 `stateDigest` 可稳定复现。
 *
 * 关系（relationships）的表示：采用**数组条目**，与人物结构里 `dynamic.relationships: []` 一致。
 * 指向对象使用条目的可选 `targetId` 字段（例如 `{kind:'relationship', targetId:'kumiko',
 * text:'对久美子保持礼貌的距离', ...}`）。这样关系同样受证据、asOfSeq、status 约束，也便于 anchor
 * 只读取开放目标/承诺/意图。关系条目的 `status` 可标记 closed 状态；其他 kind 的 `status` 仅作
 * 展示/开放环过滤，不从此推导任何世界事实。
 *
 * 版本与 CAS：
 * - `state.revision` 是状态版本。`addEntry` 每次成功追加 +1（传入 `expectedRevision` 时先与
 *   `state.revision` 做 CAS）。
 * - `saveCharacterState` 把状态写入磁盘，**每次成功保存都在 `max(磁盘现有 revision, state.revision)`
 *   的基础上 +1**（空文件视为 0）。因此保存空状态/未修改状态会推进 revision；内存中已由
 *   `addEntry` 推进过的状态在保存时仍会再 +1（保存本身也是一次状态写入版本）。
 *   `expectedRevision` 始终表示“本次保存所基于的磁盘现有 revision”，与之不同则拒绝覆盖。
 * - `ensureCharacter` 是人格核/身份的幂等物化：只更新 `updatedAt`，不消费状态 revision；
 *   `addEntry` 或 `saveCharacterState` 负责版本推进。若人格核与姓名都没有变化，ensure 返回
 *   等价状态（不修改 revision/updatedAt）。
 * - `forkGeneration` 返回 revision 0 的独立新一代状态，仅记录 cutoffSeq 供调用方按证据重建。
 *
 * 导出 API 见文件末尾的 `export` 声明；无第三方依赖，仅使用 Node 内置模块。
 */

import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'

/** 状态文件 schema 版本。 */
export const CHARACTER_STATE_VERSION = 1

/** 落盘文件名（始终通过 `path.join(storyDir, STATE_FILE)` 访问）。 */
export const STATE_FILE = 'character-state.json'

/** 人格核抽取器版本；只记录在 persona 上，不参与文本内容。 */
export const PERSONA_KERNEL_VERSION = 'persona-kernel-v1'

/**
 * 支持的状态条目 kind（单数）。`dynamic` 中对应数组桶（复数）由 `ENTRY_BUCKETS` 映射：
 * experiences / knowledge / relationships / emotions / goals / commitments / intentions /
 * judgments / expectations。
 */
export const ENTRY_KINDS = Object.freeze([
  'experience',
  'knowledge',
  'relationship',
  'emotion',
  'goal',
  'commitment',
  'intention',
  'judgment',
  'expectation',
])

/** 单数 kind -> 人物 `dynamic` 桶名。 */
export const ENTRY_BUCKETS = Object.freeze({
  experience: 'experiences',
  knowledge: 'knowledge',
  relationship: 'relationships',
  emotion: 'emotions',
  goal: 'goals',
  commitment: 'commitments',
  intention: 'intentions',
  judgment: 'judgments',
  expectation: 'expectations',
})

/** 条目来源。`character-view` 表示来自该人物视角/考虑视图，`author` 为作者显式事实，`semantic` 为语义整理。 */
export const ENTRY_SOURCES = Object.freeze(['character-view', 'author', 'semantic'])

/** 锚点作用域（与架构方案 §7.2 一致）。 */
export const ANCHOR_SCOPES = Object.freeze(['present', 'active-offstage', 'detached', 'temporary'])

const KIND_LABELS = Object.freeze({
  experience: '经历',
  knowledge: '认知',
  relationship: '关系',
  emotion: '情绪',
  goal: '目标',
  commitment: '承诺',
  intention: '意图',
  judgment: '判断',
  expectation: '期待',
})

/** 这些 status 视为“已闭合”，不再进入 anchor.openLoops（同时不再被展示为开放环）。 */
const CLOSED_LOOP_STATUSES = new Set([
  'completed',
  'complete',
  'done',
  'fulfilled',
  'met',
  'resolved',
  'closed',
  'withdrawn',
  'abandoned',
  'broken',
  'retracted',
  'cancelled',
  'canceled',
  'failed',
  'dropped',
  'expired',
])

/**
 * 明确属于“使用说明/元信息”的卡节标题：抽取人格核时跳过，避免把作者/测试使用说明当成
 * 人物人格。其余小节（包括“使用铁律”这类行为约束、以及任何未知标题）逐字保留。
 * 仅按标题精确匹配（忽略大小写与首尾空白），不做语义 summarization。
 */
const META_SECTION_TITLES = new Set([
  '使用方式',
  '使用说明',
  '使用须知',
  '使用提示',
  '备注',
  '说明',
  '元信息',
  '测试说明',
  'meta',
  'metadata',
  'usage',
  'notes',
  'note',
])

const PHASE_MARKER_RE = /^\s*【PHASE1-CARD-(?:START|END)】\s*$/u

/** anchor 里的开放环文本上限与条数上限，保持锚点体积可忽略。 */
const ANCHOR_LOOP_MAX_CHARS = 160
const ANCHOR_MAX_OPEN_LOOPS = 8

// ---------------------------------------------------------------------------
// 基础校验与纯函数小工具
// ---------------------------------------------------------------------------

function fail(message) {
  throw new Error(`character-state: ${message}`)
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isNonNegativeInteger(value) {
  return Number.isInteger(value) && value >= 0
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') fail(`${label} must be a non-empty string`)
  return value.trim()
}

function assertOptionalString(value, label) {
  if (value === undefined) return undefined
  if (typeof value !== 'string') fail(`${label} must be a string`)
  return value.trim()
}

function assertNonNegativeInteger(value, label) {
  if (!isNonNegativeInteger(value)) fail(`${label} must be a non-negative integer`)
  return value
}

function assertPlainObject(value, label) {
  if (!isPlainObject(value)) fail(`${label} must be an object`)
  return value
}

function sha256Hex(input) {
  return createHash('sha256').update(input, 'utf8').digest('hex')
}

function nextUpdatedAt(state, now) {
  if (now !== undefined) return assertNonNegativeInteger(now, 'now')
  const previous = Number.isInteger(state?.updatedAt) && state.updatedAt >= 0 ? state.updatedAt : 0
  return previous + 1
}

/** 接受数组或 Set（或可选的单字符串）并归一化为去重后的非空字符串数组。 */
function normalizeRefList(value, label, { allowString = false } = {}) {
  if (value === undefined) return []
  let items
  if (allowString && typeof value === 'string') items = [value]
  else if (Array.isArray(value)) items = value
  else if (value instanceof Set) items = [...value]
  else fail(`${label} must be an array of non-empty strings`)
  const out = []
  for (const item of items) {
    if (typeof item !== 'string' || item.trim() === '') fail(`${label} must only contain non-empty strings`)
    const trimmed = item.trim()
    if (!out.includes(trimmed)) out.push(trimmed)
  }
  return out
}

function toIdSet(value, label) {
  return new Set(normalizeRefList(value, label))
}

function emptyDynamic() {
  return {
    experiences: [],
    knowledge: [],
    relationships: [],
    emotions: [],
    goals: [],
    commitments: [],
    intentions: [],
    judgments: [],
    expectations: [],
  }
}

function bucketOf(character, kind) {
  const pollution = isPlainObject(character) && isPlainObject(character.dynamic) ? character.dynamic : null
  if (!pollution) return []
  const bucket = pollution[ENTRY_BUCKETS[kind]]
  return Array.isArray(bucket) ? bucket : []
}

function evidenceRefsOf(entry) {
  if (!isPlainObject(entry)) return []
  if (typeof entry.evidence === 'string') {
    const trimmed = entry.evidence.trim()
    return trimmed ? [trimmed] : []
  }
  if (!Array.isArray(entry.evidence)) return []
  const out = []
  for (const item of entry.evidence) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (trimmed && !out.includes(trimmed)) out.push(trimmed)
  }
  return out
}

function maxEntrySeq(character) {
  let max = isPlainObject(character) && isNonNegativeInteger(character.lastSeq) ? character.lastSeq : 0
  for (const kind of ENTRY_KINDS) {
    for (const entry of bucketOf(character, kind)) {
      if (isPlainObject(entry) && isNonNegativeInteger(entry.asOfSeq) && entry.asOfSeq > max) max = entry.asOfSeq
    }
  }
  return max
}

function maxStateSeq(state) {
  let max = 0
  for (const character of Object.values(state.characters)) {
    if (!isPlainObject(character)) continue
    const seq = maxEntrySeq(character)
    if (seq > max) max = seq
  }
  return max
}

function sanitizeChannels(value) {
  if (value === undefined) return undefined
  return normalizeRefList(value, 'contactChannels', { allowString: true })
}

function compactAnchorText(text) {
  const normalized = String(text).trim().replace(/\s+/gu, ' ')
  if (normalized.length <= ANCHOR_LOOP_MAX_CHARS) return normalized
  return `${normalized.slice(0, ANCHOR_LOOP_MAX_CHARS - 1)}…`
}

function clone(value) {
  return structuredClone(value)
}

/** 同步小睡（仅用于 Windows rename 的短暂重试；不参与摘要/状态）。 */
function sleepSync(ms) {
  const signal = new Int32Array(new SharedArrayBuffer(4))
  Atomics.wait(signal, 0, 0, ms)
}

/**
 * 用同目录临时文件替换目标文件。Windows 上目标文件可能被杀毒/索引/并发读者短暂占用，
 * rename 会返回 EPERM/EACCES/EBUSY；对此做有限重试，仍失败则抛出原错误（调用方清理临时文件）。
 */
function replaceFileSync(tempFile, targetFile) {
  const retryable = new Set(['EPERM', 'EACCES', 'EBUSY'])
  let lastError
  for (let attempt = 0; attempt < 25; attempt += 1) {
    try {
      renameSync(tempFile, targetFile)
      return
    } catch (error) {
      lastError = error
      if (!retryable.has(error?.code)) throw error
      if (attempt < 24) sleepSync(5)
    }
  }
  throw lastError
}

// ---------------------------------------------------------------------------
// 状态结构校验
// ---------------------------------------------------------------------------

/**
 * 校验状态顶层契约与人物桶形状。人物条目本身保持宽容（允许只有部分 dynamic 桶），
 * 因为 anchor/view 这类读函数需要能处理调用方手工装配的最小人物对象；严格字段校验
 * 留给 `addEntry` / `ensureCharacter` / `forkGeneration` 等写/派生入口。
 */
function validateState(state, label = 'state') {
  if (!isPlainObject(state)) fail(`${label} must be a plain object`)
  if (state.version !== CHARACTER_STATE_VERSION) {
    fail(`${label}.version must be ${CHARACTER_STATE_VERSION} (got ${JSON.stringify(state.version)})`)
  }
  if (typeof state.storyId !== 'string') fail(`${label}.storyId must be a string`)
  if (typeof state.branchId !== 'string') fail(`${label}.branchId must be a string`)
  if (!isNonNegativeInteger(state.generation)) fail(`${label}.generation must be a non-negative integer`)
  if (!isNonNegativeInteger(state.revision)) fail(`${label}.revision must be a non-negative integer`)
  if (!isNonNegativeInteger(state.updatedAt)) fail(`${label}.updatedAt must be a non-negative integer`)
  if (!isPlainObject(state.characters)) fail(`${label}.characters must be an object map`)
  for (const [characterId, character] of Object.entries(state.characters)) {
    if (!isPlainObject(character)) fail(`${label}.characters[${JSON.stringify(characterId)}] must be an object`)
    if (character.dynamic !== undefined) {
      if (!isPlainObject(character.dynamic)) {
        fail(`${label}.characters[${JSON.stringify(characterId)}].dynamic must be an object`)
      }
      for (const bucket of Object.values(ENTRY_BUCKETS)) {
        const entries = character.dynamic[bucket]
        if (entries !== undefined && !Array.isArray(entries)) {
          fail(`${label}.characters[${JSON.stringify(characterId)}].dynamic.${bucket} must be an array`)
        }
      }
    }
    if (character.lastSeq !== undefined && !isNonNegativeInteger(character.lastSeq)) {
      fail(`${label}.characters[${JSON.stringify(characterId)}].lastSeq must be a non-negative integer`)
    }
  }
  return state
}

// ---------------------------------------------------------------------------
// 人格核抽取（仅从该人物完整卡，确定性、逐字、无 LLM）
// ---------------------------------------------------------------------------

/** 从卡片首个一级标题推导姓名（去掉 BOM 与“角色卡：”前缀）；找不到则回退 fallback。 */
function deriveCardName(cardRaw, fallback) {
  const text = String(cardRaw).replace(/^\uFEFF/u, '')
  for (const line of text.split(/\r?\n/u)) {
    const match = /^#\s+(.+?)\s*$/u.exec(line)
    if (!match) continue
    const name = match[1].replace(/^角色卡\s*[:：]\s*/u, '').trim()
    if (name) return name
  }
  return fallback
}

/**
 * 从完整卡抽取人格核文本。
 *
 * 规则（确定性、可复现）：
 * 1. 去 BOM（仅解析用；哈希仍对原始 `cardRaw` 计算）、统一换行为 `\n`、去掉 Phase1 起止标记行；
 * 2. 去掉首个一级标题行（姓名单独存于 character.name）；
 * 3. 按 `##` 分节；仅跳过明确的“使用方式/使用说明/备注/meta”等元信息节，其余小节标题与正文
 *    **逐字保留**（不总结、不删句、不改写）。无小节或所有小节都是元信息时回退保留全部正文；
 * 4. 除换行统一、首尾空白修剪外不改动正文。卡片节内特有名词、口头禅、关系指向等因此不会丢失。
 *
 * 这保证人格核是该人物卡的可审计摘录，而不是会丢掉特异性的通用人格摘要；完整卡仍在资料库中，
 * `persona` 只记录来源哈希与字符数，不替代完整卡。
 */
export function extractPersonaKernelText(cardRaw) {
  if (typeof cardRaw !== 'string' || cardRaw.trim() === '') {
    fail('cardRaw must be a non-empty string')
  }
  const lines = String(cardRaw)
    .replace(/^\uFEFF/u, '')
    .replace(/\r\n?/gu, '\n')
    .split('\n')
    .filter(line => !PHASE_MARKER_RE.test(line))

  while (lines.length && lines[0].trim() === '') lines.shift()
  while (lines.length && lines[lines.length - 1].trim() === '') lines.pop()

  // 去掉首个一级标题；若第一行不是 H1 则保留（可能是前置叙述，不能丢）。
  let contentLines = lines
  if (contentLines.length && /^#\s+\S/u.test(contentLines[0])) contentLines = contentLines.slice(1)
  while (contentLines.length && contentLines[0].trim() === '') contentLines.shift()

  const intro = []
  const sections = []
  let current = null
  for (const line of contentLines) {
    const heading = /^##\s+(.+?)\s*$/u.exec(line)
    if (heading) {
      const title = heading[1].replace(/\s+#+\s*$/u, '').trim()
      current = { title, heading: `## ${title}`, body: [] }
      sections.push(current)
    } else if (current) {
      current.body.push(line)
    } else {
      intro.push(line)
    }
  }

  const kept = sections.filter(section => !META_SECTION_TITLES.has(section.title.toLowerCase()))
  const selected = kept.length ? kept : sections
  const parts = []
  const introText = intro.join('\n').trim()
  if (introText) parts.push(introText)
  for (const section of selected) {
    const body = section.body.join('\n').trim()
    parts.push(body ? `${section.heading}\n${body}` : section.heading)
  }
  let text = parts.join('\n\n').trim()
  if (!text) {
    // 只有标题/标记等极端情况：回退到未去标题的原始正文，避免生成空人格核。
    text = lines.join('\n').trim()
  }
  if (!text) fail('cardRaw has no extractable persona content')
  return text
}

/**
 * 从该人物完整卡构建稳定的人格核对象。
 * 只读取 `cardRaw` 本身，不接收、不读取其他人物或世界状态。
 *
 * @param {string} cardRaw 完整角色卡原文（可含 BOM / CRLF）。
 * @param {{kernelVersion?: string}} [options]
 * @returns {{kernelVersion: string, sourceCardSha256: string, sourceCardChars: number, text: string}}
 */
export function extractPersonaKernel(cardRaw, { kernelVersion = PERSONA_KERNEL_VERSION } = {}) {
  if (typeof cardRaw !== 'string' || cardRaw.trim() === '') fail('cardRaw must be a non-empty string')
  const version = kernelVersion === undefined ? PERSONA_KERNEL_VERSION : assertNonEmptyString(kernelVersion, 'kernelVersion')
  return {
    kernelVersion: version,
    sourceCardSha256: sha256Hex(cardRaw),
    sourceCardChars: cardRaw.length,
    text: extractPersonaKernelText(cardRaw),
  }
}

// ---------------------------------------------------------------------------
// 空状态与读写
// ---------------------------------------------------------------------------

/**
 * 新建空人物状态。不读盘、不看时钟，纯函数。
 *
 * @param {{storyId?: string, branchId?: string, generation?: number}} [options]
 * @returns {{version: number, storyId: string, branchId: string, generation: number, revision: number, updatedAt: number, characters: object}}
 */
export function emptyCharacterState({ storyId = '', branchId = '', generation = 0 } = {}) {
  if (typeof storyId !== 'string') fail('emptyCharacterState.storyId must be a string')
  if (typeof branchId !== 'string') fail('emptyCharacterState.branchId must be a string')
  assertNonNegativeInteger(generation, 'emptyCharacterState.generation')
  return {
    version: CHARACTER_STATE_VERSION,
    storyId,
    branchId,
    generation,
    revision: 0,
    updatedAt: 0,
    characters: {},
  }
}

/**
 * 读取 `path.join(storyDir, STATE_FILE)`。
 * - 文件不存在（ENOENT）返回 `null`（调用方据此用 `emptyCharacterState` 起始）；
 * - JSON 损坏或结构不合法时抛出明确错误，不静默当成空状态，避免保存时覆盖证据；
 * - 其他 IO 错误同样抛出。
 */
export function loadCharacterState(storyDir) {
  const dir = assertNonEmptyString(storyDir, 'loadCharacterState.storyDir')
  const file = path.join(dir, STATE_FILE)
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return null
    fail(`failed to read ${file}: ${error instanceof Error ? error.message : String(error)}`)
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    fail(`invalid JSON in ${file}: ${error instanceof Error ? error.message : String(error)}`)
  }
  validateState(parsed, `character-state file ${file}`)
  return parsed
}

/**
 * 原子保存人物状态（同目录临时文件 + rename），并做乐观并发 CAS。
 * 目标文件短暂被占用（Windows EPERM/EACCES/EBUSY）时对 rename 做有限重试（最多约 120ms）；
 * 最终失败会清理临时文件并抛错，不会留下半写状态。
 *
 * 参数：
 * - `expectedRevision`（可选）：调用方期望的**磁盘现有** revision；文件不存在视为 0。
 *   与磁盘现有 revision 不同则抛错（不会覆盖他人写入）；未提供时不检查。
 * - `now`（可选）：若提供则写入 `updatedAt`；否则保留 `state.updatedAt`（本函数不读时钟）。
 *
 * revision 规则：落盘 revision = `max(磁盘现有 revision, state.revision) + 1`。
 * 即每次成功保存都让版本号前进 1：保存空状态/未修改状态会推进磁盘 revision；
 * `addEntry` 已在内存中推进过的状态保存时同样再 +1（保存本身是一次状态写入）。
 * 这样磁盘 revision 始终严格递增，不会因内存状态落后而回退。
 *
 * @returns {object} 实际写入（并已完成 rename）的新状态对象；不修改入参。
 */
export function saveCharacterState(storyDir, state, { expectedRevision, now } = {}) {
  const dir = assertNonEmptyString(storyDir, 'saveCharacterState.storyDir')
  validateState(state, 'saveCharacterState.state')
  if (expectedRevision !== undefined) {
    assertNonNegativeInteger(expectedRevision, 'saveCharacterState.expectedRevision')
  }
  if (now !== undefined) assertNonNegativeInteger(now, 'saveCharacterState.now')

  const existing = loadCharacterState(dir)
  const currentRevision = existing ? existing.revision : 0
  if (expectedRevision !== undefined && expectedRevision !== currentRevision) {
    fail(
      `revision conflict on save (expected ${expectedRevision}, current ${currentRevision})`,
    )
  }

  const out = clone(state)
  out.revision = Math.max(currentRevision, state.revision) + 1
  if (now !== undefined) out.updatedAt = now

  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, STATE_FILE)
  const tempFile = path.join(dir, `${STATE_FILE}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`)
  try {
    writeFileSync(tempFile, `${JSON.stringify(out, null, 2)}\n`, 'utf8')
    replaceFileSync(tempFile, file)
  } catch (error) {
    try {
      unlinkSync(tempFile)
    } catch {
      /* 临时文件可能尚未创建或已被 rename；忽略清理失败，保留原始错误。 */
    }
    fail(`failed to save ${file}: ${error instanceof Error ? error.message : String(error)}`)
  }
  return out
}

// ---------------------------------------------------------------------------
// 人物物化 / 状态追加
// ---------------------------------------------------------------------------

/**
 * 创建或更新 `state.characters[cardId]` 的人格核与身份，保留既有动态状态与 lastSeq。
 *
 * 人物结构：
 * `{characterId, name, persona:{kernelVersion, sourceCardSha256, sourceCardChars, text},
 *   dynamic:{experiences:[],knowledge:[],relationships:[],emotions:[],goals:[],commitments:[],
 *            intentions:[],judgments:[],expectations:[]}, lastSeq:0, contactChannels?}`
 *
 * - `persona.text` 是人格核原文摘录（不是通用摘要）；完整卡不存进来，也不替换完整卡。
 * - 同卡（同 hash/kernelVersion）重复 ensure 为幂等：不改 revision/updatedAt；卡或姓名/人格核版本
 *   变化时更新 persona/name 并推进 `updatedAt`（不推进 revision，见文件头）。
 * - `contactChannels` 可选，存于人物上供 anchor 使用；不传则保留旧值/省略。
 * - 不读其他人物、世界或 scene。
 *
 * @param {object} state
 * @param {{cardId: string, name?: string, cardRaw: string, kernelVersion?: string, contactChannels?: string[]|string, now?: number}} options
 * @returns {object} 新状态（不修改入参）
 */
export function ensureCharacter(
  state,
  { cardId, name, cardRaw, kernelVersion = PERSONA_KERNEL_VERSION, contactChannels, now } = {},
) {
  validateState(state, 'ensureCharacter.state')
  const id = assertNonEmptyString(cardId, 'ensureCharacter.cardId')
  if (typeof cardRaw !== 'string' || cardRaw.trim() === '') fail('ensureCharacter.cardRaw must be a non-empty string')
  if (name !== undefined && typeof name !== 'string') fail('ensureCharacter.name must be a string')
  if (now !== undefined) assertNonNegativeInteger(now, 'ensureCharacter.now')
  const next = clone(state)
  const existing = Object.prototype.hasOwnProperty.call(next.characters, id)
    ? next.characters[id]
    : undefined

  const persona = extractPersonaKernel(cardRaw, { kernelVersion })
  const explicitName = typeof name === 'string' && name.trim() !== '' ? name.trim() : undefined
  const resolvedName =
    explicitName ??
    (isPlainObject(existing) && typeof existing.name === 'string' && existing.name.trim() !== ''
      ? existing.name.trim()
      : deriveCardName(cardRaw, id))

  const existingChannels = isPlainObject(existing) ? sanitizeChannels(existing.contactChannels) ?? [] : []
  const nextChannels = contactChannels === undefined ? undefined : sanitizeChannels(contactChannels)
  const sameChannels = nextChannels === undefined || JSON.stringify(existingChannels) === JSON.stringify(nextChannels)
  const sameName = isPlainObject(existing) && existing.name === resolvedName
  const samePersona =
    isPlainObject(existing) &&
    isPlainObject(existing.persona) &&
    existing.persona.kernelVersion === persona.kernelVersion &&
    existing.persona.sourceCardSha256 === persona.sourceCardSha256 &&
    existing.persona.sourceCardChars === persona.sourceCardChars &&
    existing.persona.text === persona.text
  const changed = !isPlainObject(existing) || !sameName || !samePersona || !sameChannels

  const character = isPlainObject(existing)
    ? existing
    : { characterId: id, name: resolvedName, persona, dynamic: emptyDynamic(), lastSeq: 0 }
  character.characterId = id
  character.name = resolvedName
  character.persona = persona
  if (!isPlainObject(character.dynamic)) character.dynamic = emptyDynamic()
  for (const bucket of Object.values(ENTRY_BUCKETS)) {
    if (!Array.isArray(character.dynamic[bucket])) character.dynamic[bucket] = []
  }
  if (!isNonNegativeInteger(character.lastSeq)) character.lastSeq = 0
  if (nextChannels !== undefined) {
    if (nextChannels.length) character.contactChannels = nextChannels
    else delete character.contactChannels
  }
  next.characters[id] = character

  if (changed) next.updatedAt = nextUpdatedAt(next, now)
  return next
}

/**
 * 向指定人物追加一条证据化状态。支持所有九种 kind，且**所有 kind 都要求非空 evidence**
 * （比“仅主观 kind 必须带证据”更严格，避免任何无证据状态混入）。
 *
 * 条目结构：
 * `{id, kind, text, evidence:[...], asOfSeq, source, confidence?, targetId?, status?}`
 * - `id` 由稳定哈希生成（同一起点、同一输入可复现）；同一桶内序号参与哈希，重复追加不会撞 id。
 * - `evidence` 至少一个非空字符串；若提供 `allowedEvidence`（数组/Set），其中的 id 必须全部在允许集内，
 *   否则拒绝。
 * - `source` 默认 `character-view`，仅允许 `character-view|author|semantic`。
 * - `asOfSeq` 默认当前 `lastSeq`；写入后 `lastSeq = max(lastSeq, asOfSeq)`。
 * - `targetId` / `status` 可选（关系条目指向对象用 targetId；closed 状态用于 anchor 过滤）。
 * - 传入 `expectedRevision` 时先与 `state.revision` 做 CAS；成功后 `revision += 1`。
 * - 不修改入参；不推导世界事实；不触碰其他人物。
 *
 * - `allowedEvidence` 既可放在 options 对象里，也可作为第 4 个位置参数直接传入数组/Set
 *   （`addEntry(state, characterId, entry, ['e-000001'])`）。
 *
 * @param {object} state
 * @param {string} characterId
 * @param {{kind: string, text: string, evidence: string[], asOfSeq?: number, source?: string, confidence?: number, targetId?: string, status?: string}} entry
 * @param {{expectedRevision?: number, allowedEvidence?: string[]|Set<string>, now?: number}|string[]|Set<string>} [options]
 * @param {string[]|Set<string>} [positionalAllowedEvidence] 可选：允许的证据 id 集合（等价于 options.allowedEvidence）
 * @returns {object} 新状态
 */
export function addEntry(state, characterId, entry, options = {}, positionalAllowedEvidence) {
  validateState(state, 'addEntry.state')
  let expectedRevision
  let allowedEvidence
  let now
  if (Array.isArray(options) || options instanceof Set) {
    // 第 4 个参数直接是 allowedEvidence 数组/Set 的便捷形式。
    allowedEvidence = options
  } else {
    if (options !== undefined && options !== null && !isPlainObject(options)) {
      fail('addEntry: options must be an object or an allowedEvidence array/Set')
    }
    const opts = options ?? {}
    expectedRevision = opts.expectedRevision
    allowedEvidence = opts.allowedEvidence
    now = opts.now
    if (positionalAllowedEvidence !== undefined) {
      if (allowedEvidence !== undefined) fail('addEntry: allowedEvidence must not be provided twice')
      allowedEvidence = positionalAllowedEvidence
    }
  }
  const id = assertNonEmptyString(characterId, 'addEntry.characterId')
  if (!Object.prototype.hasOwnProperty.call(state.characters, id)) {
    fail(`addEntry: unknown character ${JSON.stringify(id)}`)
  }
  if (!isPlainObject(entry)) fail('addEntry: entry must be an object')
  const kind = assertNonEmptyString(entry.kind, 'addEntry.entry.kind')
  if (!ENTRY_KINDS.includes(kind)) {
    fail(`addEntry: unsupported entry kind ${JSON.stringify(entry.kind)}; allowed: ${ENTRY_KINDS.join(', ')}`)
  }
  const text = assertNonEmptyString(entry.text, `addEntry.entry.text (${kind})`)

  let evidence
  if (!Array.isArray(entry.evidence)) {
    fail(`addEntry: evidence is required for kind "${kind}" and must be a non-empty array of evidence ids`)
  }
  evidence = normalizeRefList(entry.evidence, 'addEntry.entry.evidence')
  if (evidence.length === 0) {
    fail(`addEntry: evidence is required for kind "${kind}" (at least one evidence id)`)
  }
  if (allowedEvidence !== undefined) {
    const allowed = toIdSet(allowedEvidence, 'addEntry.allowedEvidence')
    const unknown = evidence.filter(ref => !allowed.has(ref))
    if (unknown.length) {
      fail(
        `addEntry: unknown evidence ref(s) for kind "${kind}": ${unknown.map(ref => JSON.stringify(ref)).join(', ')} (not in allowedEvidence)`,
      )
    }
  }

  const source = entry.source === undefined ? 'character-view' : assertNonEmptyString(entry.source, 'addEntry.entry.source')
  if (!ENTRY_SOURCES.includes(source)) {
    fail(`addEntry: unsupported source ${JSON.stringify(entry.source)}; allowed: ${ENTRY_SOURCES.join(', ')}`)
  }

  let confidence
  if (entry.confidence !== undefined) {
    if (typeof entry.confidence !== 'number' || !Number.isFinite(entry.confidence) || entry.confidence < 0 || entry.confidence > 1) {
      fail('addEntry: confidence must be a finite number between 0 and 1')
    }
    confidence = entry.confidence
  }

  const targetId = assertOptionalString(entry.targetId, 'addEntry.entry.targetId')
  const status = assertOptionalString(entry.status, 'addEntry.entry.status')

  if (expectedRevision !== undefined) {
    assertNonNegativeInteger(expectedRevision, 'addEntry.expectedRevision')
    if (expectedRevision !== state.revision) {
      fail(`revision conflict on addEntry (expected ${expectedRevision}, current ${state.revision})`)
    }
  }
  if (now !== undefined) assertNonNegativeInteger(now, 'addEntry.now')

  const next = clone(state)
  const character = next.characters[id]
  if (!isPlainObject(character.dynamic)) character.dynamic = emptyDynamic()
  const bucketName = ENTRY_BUCKETS[kind]
  if (!Array.isArray(character.dynamic[bucketName])) character.dynamic[bucketName] = []
  const bucket = character.dynamic[bucketName]

  const asOfSeq = entry.asOfSeq === undefined ? (isNonNegativeInteger(character.lastSeq) ? character.lastSeq : 0) : entry.asOfSeq
  assertNonNegativeInteger(asOfSeq, 'addEntry.entry.asOfSeq')

  const existingIds = new Set()
  for (const otherKind of ENTRY_KINDS) {
    for (const existingEntry of bucketOf(character, otherKind)) {
      if (isPlainObject(existingEntry) && typeof existingEntry.id === 'string') existingIds.add(existingEntry.id)
    }
  }
  let ordinal = bucket.length + 1
  let entryId = ''
  for (;;) {
    const seed = JSON.stringify([id, kind, text, evidence, asOfSeq, ordinal])
    entryId = `ent-${sha256Hex(seed).slice(0, 16)}`
    if (!existingIds.has(entryId)) break
    ordinal += 1
  }

  const stored = { id: entryId, kind, text, evidence, asOfSeq, source }
  if (confidence !== undefined) stored.confidence = confidence
  if (targetId !== undefined && targetId !== '') stored.targetId = targetId
  if (status !== undefined && status !== '') stored.status = status
  bucket.push(stored)

  character.lastSeq = Math.max(isNonNegativeInteger(character.lastSeq) ? character.lastSeq : 0, asOfSeq)
  next.updatedAt = nextUpdatedAt(next, now)
  next.revision = state.revision + 1
  return next
}

// ---------------------------------------------------------------------------
// 锚点：只含路由字段，无人格核、无私密内容
// ---------------------------------------------------------------------------

/**
 * 生成单个轻量锚点（detached 人物常驻的索引）。**只包含路由字段**：
 * `{characterId, name, scope, stateRevision, asOfSeq, openLoops, contactChannels?}`。
 *
 * - 不含人格核/persona 文本；
 * - 不含任何情绪、想法、判断、经历、知识、证据正文或秘密；
 * - `openLoops` 仅来自该人物 `dynamic` 的 goal / commitment / intention 中尚未闭合的条目
 *   （status 缺省或非 closed 视为开放），为短字符串（去重、截断到 160 字、最多 8 条）；
 * - `contactChannels` 可选：优先取参数，否则取人物自身的 `contactChannels`；无则不输出该字段。
 *
 * `stateRevision` / `asOfSeq` 缺省时：stateRevision=0；asOfSeq=人物 lastSeq（及条目最大 asOfSeq）。
 *
 * @param {object} character
 * @param {{stateRevision?: number, asOfSeq?: number, scope?: string, contactChannels?: string[]|string}} [options]
 * @returns {object}
 */
export function buildAnchor(character, { stateRevision = 0, asOfSeq, scope = 'detached', contactChannels } = {}) {
  if (!isPlainObject(character)) fail('buildAnchor.character must be an object')
  const characterId = assertNonEmptyString(character.characterId, 'buildAnchor.character.characterId')
  if (character.name !== undefined && typeof character.name !== 'string') {
    fail('buildAnchor.character.name must be a string')
  }
  const name = typeof character.name === 'string' && character.name.trim() ? character.name.trim() : characterId
  if (!ANCHOR_SCOPES.includes(scope)) {
    fail(`buildAnchor.scope must be one of ${ANCHOR_SCOPES.join(', ')} (got ${JSON.stringify(scope)})`)
  }
  assertNonNegativeInteger(stateRevision, 'buildAnchor.stateRevision')
  const resolvedAsOfSeq =
    asOfSeq === undefined ? maxEntrySeq(character) : assertNonNegativeInteger(asOfSeq, 'buildAnchor.asOfSeq')

  const openLoops = []
  for (const kind of ['goal', 'commitment', 'intention']) {
    for (const entry of bucketOf(character, kind)) {
      if (!isPlainObject(entry)) continue
      const status = typeof entry.status === 'string' ? entry.status.trim().toLowerCase() : ''
      if (status && CLOSED_LOOP_STATUSES.has(status)) continue
      if (typeof entry.text !== 'string') continue
      const text = compactAnchorText(entry.text)
      if (!text || openLoops.includes(text)) continue
      openLoops.push(text)
      if (openLoops.length >= ANCHOR_MAX_OPEN_LOOPS) break
    }
    if (openLoops.length >= ANCHOR_MAX_OPEN_LOOPS) break
  }

  const rawChannels = contactChannels === undefined ? character.contactChannels : contactChannels
  const channels = sanitizeChannels(rawChannels) ?? []

  const anchor = { characterId, name, scope, stateRevision, asOfSeq: resolvedAsOfSeq, openLoops }
  if (channels.length) anchor.contactChannels = channels
  return anchor
}

/**
 * 为状态中的每个人物生成锚点映射 `{[characterId]: anchor}`。
 * `stateRevision` 取 `state.revision`；`asOfSeq` 取该人物 lastSeq/条目最大 asOfSeq。
 * `scope` 对所有人物生效（默认 detached，保守：不自动活跃/mini）。
 */
export function deriveAnchors(state, { scope = 'detached', contactChannels } = {}) {
  validateState(state, 'deriveAnchors.state')
  if (!ANCHOR_SCOPES.includes(scope)) {
    fail(`deriveAnchors.scope must be one of ${ANCHOR_SCOPES.join(', ')} (got ${JSON.stringify(scope)})`)
  }
  const anchors = {}
  for (const [characterId, character] of Object.entries(state.characters)) {
    if (!isPlainObject(character)) continue
    // 路由身份一律使用映射键（即 characters[cardId] 的 cardId），与 buildCharacterView 查找键一致。
    const view = {
      ...character,
      characterId,
      name: typeof character.name === 'string' ? character.name : '',
    }
    const options = { stateRevision: state.revision, asOfSeq: maxEntrySeq(character), scope }
    if (contactChannels !== undefined) options.contactChannels = contactChannels
    anchors[characterId] = buildAnchor(view, options)
  }
  return anchors
}

// ---------------------------------------------------------------------------
// 一次性考虑视图（临时、按需；不落盘）
// ---------------------------------------------------------------------------

function formatEntryLine(entry) {
  const refs = evidenceRefsOf(entry)
  const meta = []
  if (refs.length) meta.push(`证据：${refs.join('、')}`)
  if (isPlainObject(entry) && isNonNegativeInteger(entry.asOfSeq)) meta.push(`asOfSeq ${entry.asOfSeq}`)
  if (typeof entry.targetId === 'string' && entry.targetId) meta.push(`对象：${entry.targetId}`)
  if (typeof entry.status === 'string' && entry.status) meta.push(`状态：${entry.status}`)
  if (typeof entry.confidence === 'number' && Number.isFinite(entry.confidence)) meta.push(`置信度：${entry.confidence}`)
  const base = `- ${entry.text.trim()}`
  return meta.length ? `${base}（${meta.join('；')}）` : base
}

/**
 * 组装某个人物的一次性考虑视图（transient，不写入任何文件、不是持久小卡）。
 *
 * 内容严格限定为：
 * 1. 该人物自己的全部证据化条目（按 ENTRY_KINDS 顺序，带证据引用）；
 * 2. `publicEventIds` 明确标记为公开、且出现在 `events` 里的事件事实（`[公开事实]`）；
 * 3. `knownEventIds` 标记该人物已知、但不是公开的事件（`[该角色已知]`）。
 *
 * 不包含：其他人物的任何条目、未公开且该人物不知道的事件、人格核文本、世界状态/内心独白。
 * `allowedEvidenceRefs` 仅包含视图内实际出现的证据：自己条目的 evidence + 被渲染的公开/已知事件 id。
 * `privateKnowledge` 为该人物自己的 knowledge 与 judgment 条目（克隆），加上仅该人物已知的事件
 * 事实（`{eventId, seq, text}`），供调用方检查/隔离；公开事件不进入 privateKnowledge。
 * `state` 为与视图同源的“仅本人条目”动态状态投影（九桶），供 consideration packet 消费；
 * 不把原始 character.dynamic 直接交给模型。
 *
 * @param {{state: object, characterId: string, events?: Array<object>, publicEventIds?: string[]|Set<string>, knownEventIds?: string[]|Set<string>}} params
 * @returns {{characterId: string, text: string, allowedEvidenceRefs: string[], privateKnowledge: object[], state: object}}
 */
export function buildCharacterView({ state, characterId, events = [], publicEventIds = [], knownEventIds = [] } = {}) {
  validateState(state, 'buildCharacterView.state')
  const id = assertNonEmptyString(characterId, 'buildCharacterView.characterId')
  if (!Object.prototype.hasOwnProperty.call(state.characters, id)) {
    fail(`buildCharacterView: unknown character ${JSON.stringify(id)}`)
  }
  if (!Array.isArray(events)) fail('buildCharacterView.events must be an array')
  const publicSet = toIdSet(publicEventIds, 'buildCharacterView.publicEventIds')
  const knownSet = toIdSet(knownEventIds, 'buildCharacterView.knownEventIds')
  const character = state.characters[id]
  const characterName =
    typeof character.name === 'string' && character.name.trim() ? character.name.trim() : id

  const publicEvents = []
  const knownEvents = []
  const seenEventIds = new Set()
  for (const raw of events) {
    if (!isPlainObject(raw)) fail('buildCharacterView.events entries must be objects')
    const eventId = typeof raw.eventId === 'string' ? raw.eventId.trim() : typeof raw.id === 'string' ? raw.id.trim() : ''
    if (!eventId) fail('buildCharacterView.events entries must have a non-empty eventId/id')
    const isPublic = publicSet.has(eventId)
    const isKnown = knownSet.has(eventId)
    if (!isPublic && !isKnown) continue
    if (seenEventIds.has(eventId)) continue
    const rawText = raw.text ?? raw.summary ?? raw.content ?? raw.description ?? raw.body
    if (typeof rawText !== 'string' || rawText.trim() === '') {
      fail(`buildCharacterView: event ${JSON.stringify(eventId)} is public/known but has no text`)
    }
    seenEventIds.add(eventId)
    const seq = isNonNegativeInteger(raw.seq) ? raw.seq : isNonNegativeInteger(raw.asOfSeq) ? raw.asOfSeq : 0
    const event = { eventId, seq, text: rawText.trim() }
    if (isPublic) publicEvents.push(event)
    else knownEvents.push(event)
  }

  const ownEntries = []
  // 与 View 文本同源的“仅本人条目”投影；供 character_consider 的 CharacterView 消费，
  // 不包含其他人物状态、全局秘密或未过滤的原始 character.dynamic。
  const viewState = Object.fromEntries(ENTRY_KINDS.map(kind => [kind, []]))
  for (const kind of ENTRY_KINDS) {
    for (const raw of bucketOf(character, kind)) {
      if (!isPlainObject(raw) || typeof raw.text !== 'string' || raw.text.trim() === '') continue
      ownEntries.push({ kind, entry: raw })
      viewState[kind].push(clone(raw))
    }
  }

  const allowedEvidenceRefs = []
  const addAllowed = ref => {
    if (typeof ref === 'string' && ref.trim() && !allowedEvidenceRefs.includes(ref.trim())) {
      allowedEvidenceRefs.push(ref.trim())
    }
  }
  for (const { entry } of ownEntries) {
    for (const ref of evidenceRefsOf(entry)) addAllowed(ref)
  }
  for (const event of publicEvents) addAllowed(event.eventId)
  for (const event of knownEvents) addAllowed(event.eventId)

  const lines = []
  lines.push('[临时角色视图]')
  lines.push(
    `角色：${characterName}（characterId=${id}；stateRevision=${state.revision}；asOfSeq=${maxEntrySeq(character)}）`,
  )
  lines.push('仅本次按需生成，不是持久小卡；只含该角色自身证据化状态与明确公开/已知事实，不含其他角色私有条目。')
  lines.push('')

  if (ownEntries.length) {
    lines.push('【该角色自身状态】')
    let currentKind = ''
    for (const { kind, entry } of ownEntries) {
      if (kind !== currentKind) {
        lines.push(`— ${KIND_LABELS[kind]} —`)
        currentKind = kind
      }
      lines.push(formatEntryLine(entry))
    }
    lines.push('')
  }
  if (publicEvents.length) {
    lines.push('【明确公开的事实】')
    for (const event of publicEvents) {
      lines.push(`- [${event.eventId}]（seq ${event.seq}）${event.text}`)
    }
    lines.push('')
  }
  if (knownEvents.length) {
    lines.push('【该角色已知但非公开的事实】')
    for (const event of knownEvents) {
      lines.push(`- [${event.eventId}]（seq ${event.seq}）${event.text}`)
    }
    lines.push('')
  }
  if (!ownEntries.length && !publicEvents.length && !knownEvents.length) {
    lines.push('（暂无可用的证据化状态或公开事实）')
  }

  const privateKnowledge = []
  for (const kind of ['knowledge', 'judgment']) {
    for (const raw of bucketOf(character, kind)) {
      if (isPlainObject(raw) && typeof raw.text === 'string' && raw.text.trim() !== '') {
        privateKnowledge.push(clone(raw))
      }
    }
  }
  for (const event of knownEvents) {
    privateKnowledge.push({ eventId: event.eventId, seq: event.seq, text: event.text })
  }

  return {
    characterId: id,
    text: lines.join('\n').trim(),
    allowedEvidenceRefs,
    privateKnowledge,
    state: viewState,
  }
}

// ---------------------------------------------------------------------------
// Fork / Generation
// ---------------------------------------------------------------------------

function validatePersonaForFork(persona, characterId) {
  if (!isPlainObject(persona)) fail(`forkGeneration.base.character[${JSON.stringify(characterId)}].persona must be an object`)
  const kernelVersion = assertNonEmptyString(persona.kernelVersion, `forkGeneration.base.character[${JSON.stringify(characterId)}].persona.kernelVersion`)
  const sourceCardSha256 = assertNonEmptyString(persona.sourceCardSha256, `forkGeneration.base.character[${JSON.stringify(characterId)}].persona.sourceCardSha256`)
  const sourceCardChars = persona.sourceCardChars
  if (!isNonNegativeInteger(sourceCardChars)) {
    fail(`forkGeneration.base.character[${JSON.stringify(characterId)}].persona.sourceCardChars must be a non-negative integer`)
  }
  const text = assertNonEmptyString(persona.text, `forkGeneration.base.character[${JSON.stringify(characterId)}].persona.text`)
  return { kernelVersion, sourceCardSha256, sourceCardChars, text }
}

/**
 * 创建一个独立的新 generation 状态（通常对应分支/官方 Fork 的切点）。
 *
 * 重要契约：
 * - **不复制父线任何主观状态**：`state`（父状态）里的 experiences/knowledge/relationships/emotions/
 *   goals/commitments/intentions/judgments/expectations 一律不带入；新代数从空 dynamic 开始，
 *   由调用方按证据、在 `cutoffSeq` 允许的范围内重新追加（post-cutoff 证据不得重放）。
 * - **人格核继承是显式的**：只有调用方通过 `base`（或别名 `personaBase`；也可作为第三个位置参数传入）
 *   提供一个独立的状态/人物映射时，才复制其中的 `persona` 与身份/contactChannels；`dynamic` 仍清空。
 *   不传 `base` 时新状态 `characters` 为空。父状态本身不会被自动当成可继承 base；即使传父状态作
 *   base，也只取 persona，不取任何主观条目。这是“显式人格继承”，不是“完整状态继承”。
 * - `cutoffSeq` 记录切点（缺省取父状态最大 asOfSeq/lastSeq）；不用于把父状态条目复制过来。
 * - 新状态 revision=0、updatedAt=0（可传 `now`）、`branchId`/`generation` 为新值；`cutoffSeq` 字段
 *   随状态持久化，供后续保存/审计确认切点。
 *
 * @param {object} state 父状态（只读取 storyId、generation 及最大 seq 作为缺省 cut 点）
 * @param {{branchId: string, generation: number, cutoffSeq?: number, base?: object, personaBase?: object, now?: number}} options
 * @param {object} [baseArg] 可选：等同 options.base
 * @returns {object} 新 generation 状态
 */
export function forkGeneration(
  state,
  { branchId, generation, cutoffSeq, base, personaBase, baseState, now } = {},
  baseArg,
) {
  validateState(state, 'forkGeneration.state')
  const nextBranchId = assertNonEmptyString(branchId, 'forkGeneration.branchId')
  assertNonNegativeInteger(generation, 'forkGeneration.generation')
  const resolvedCutoff = cutoffSeq === undefined ? maxStateSeq(state) : assertNonNegativeInteger(cutoffSeq, 'forkGeneration.cutoffSeq')
  if (now !== undefined) assertNonNegativeInteger(now, 'forkGeneration.now')

  const baseInput = base ?? personaBase ?? baseState ?? baseArg
  let baseCharacters = {}
  if (baseInput !== undefined) {
    if (Array.isArray(baseInput)) {
      // 也接受人物记录数组：key 取记录的 characterId。
      for (const record of baseInput) {
        if (!isPlainObject(record) || typeof record.characterId !== 'string' || !record.characterId.trim()) {
          fail('forkGeneration.base array entries must be character records with characterId')
        }
        baseCharacters[record.characterId.trim()] = record
      }
    } else if (!isPlainObject(baseInput)) {
      fail('forkGeneration.base must be a character state, character map, or character record')
    } else if (isPlainObject(baseInput.characters)) {
      baseCharacters = baseInput.characters
    } else if (isPlainObject(baseInput.persona) && 'text' in baseInput.persona) {
      // 单个完整人物记录（含 characterId）。
      const singleId = typeof baseInput.characterId === 'string' ? baseInput.characterId.trim() : ''
      if (!singleId) fail('forkGeneration.base single character record must have characterId')
      baseCharacters = { [singleId]: baseInput }
    } else {
      // 形如 {[cardId]: character} 的人物映射。
      baseCharacters = baseInput
    }
  }

  const characters = {}
  for (const [key, baseCharacter] of Object.entries(baseCharacters)) {
    if (!isPlainObject(baseCharacter)) {
      fail(`forkGeneration.base character ${JSON.stringify(key)} must be an object`)
    }
    const characterId =
      typeof baseCharacter.characterId === 'string' && baseCharacter.characterId.trim()
        ? baseCharacter.characterId.trim()
        : key
    const persona = validatePersonaForFork(baseCharacter.persona, key)
    const name =
      typeof baseCharacter.name === 'string' && baseCharacter.name.trim() ? baseCharacter.name.trim() : characterId
    const character = {
      characterId,
      name,
      persona,
      dynamic: emptyDynamic(),
      lastSeq: 0,
    }
    const channels = sanitizeChannels(baseCharacter.contactChannels) ?? []
    if (channels.length) character.contactChannels = channels
    characters[key] = character
  }

  return {
    version: CHARACTER_STATE_VERSION,
    storyId: state.storyId,
    branchId: nextBranchId,
    generation,
    revision: 0,
    updatedAt: now === undefined ? 0 : now,
    cutoffSeq: resolvedCutoff,
    characters,
  }
}

// ---------------------------------------------------------------------------
// 规范化 JSON 摘要
// ---------------------------------------------------------------------------

function canonicalize(value) {
  if (value === null) return 'null'
  const type = typeof value
  if (type === 'string' || type === 'boolean') return JSON.stringify(value)
  if (type === 'number') {
    if (!Number.isFinite(value)) fail('stateDigest/canonicalJson: non-finite numbers are not supported')
    return JSON.stringify(value)
  }
  if (type === 'undefined') return 'null'
  if (Array.isArray(value)) {
    return `[${value.map(item => (item === undefined ? 'null' : canonicalize(item))).join(',')}]`
  }
  if (type === 'object') {
    const keys = Object.keys(value)
      .filter(key => value[key] !== undefined)
      .sort()
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalize(value[key])}`).join(',')}}`
  }
  fail(`stateDigest/canonicalJson: unsupported value type ${type}`)
}

/**
 * 规范化 JSON：对象键按字典序排序、无多余空白、数组保持原顺序、对象中的 undefined 忽略。
 * 用于稳定摘要与跨进程比较；不修改入参。
 */
export function canonicalJson(value) {
  return canonicalize(value)
}

/**
 * 对状态做确定性 SHA-256（十六进制小写），输入为规范化 JSON。
 * 键顺序不影响结果；JSON 往返后结果一致；`updatedAt`/`revision` 等所有字段都参与摘要。
 */
export function stateDigest(state) {
  return createHash('sha256').update(canonicalize(state), 'utf8').digest('hex')
}
