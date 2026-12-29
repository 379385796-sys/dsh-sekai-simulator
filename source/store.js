/**
 * dsh-roleplay-lab · 事实层存储（Phase 2 / M5）。
 *
 * 三层文件，三种权威，互不越界：
 *   ledger.jsonl     唯一事件账本；turn 是生成证据，不代表每句都通过语义或作者授权验证。
 *                    authority=prose  → 正文来源（合法 NPC 行动无需逐项作者确认）
 *                    authority=author → 作者录入/确认的条目
 *   proposals.jsonl  候选与裁决：模型或作者提出、尚未成立的改动；**永不进入 Prompt**
 *   knowledge.json   派生认知视图：事实 × 人物，可从账本全量重建，不手工维护
 *
 * 硬约束（对应 Phase 2 计划的 IN1/IN2/IN5/IN6/IN8）：
 *   - 账本 append-only：不提供改/删；更正以 retract 事件表达，读取时归约状态。
 *   - committed 仅接受 authority ∈ {prose, author}，且 derivation 必须是可追溯来源。
 *   - 候选只能在作者采纳后，以 author 事件（derivation=author-confirm）转正。
 *   - 认知视图不接受"没有来源"的事实，也不根据"没有记录"推断"不知道"。
 *
 * 本模块不依赖 cordis 或任何宿主 API，可直接用 node --test 单测。
 */
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import { deriveCommunication } from './communication.js'
import { assessHeardAuthority } from './semantic/authority.js'
import { quoteOccurrence } from './semantic/gate.js'
import { resolveEventText } from './semantic/resolve.js'
import { loadChannels } from './stage2/channels.js'
import { passRevision, readPasses, verifyPass } from './semantic/pass.js'
import { pendingWindow } from './semantic/scheduler.js'
import { stableFactId } from './evidence-link.js'

export const SCHEMA = 1
export const LEDGER_FILE = 'ledger.jsonl'
export const PROPOSALS_FILE = 'proposals.jsonl'
export const KNOWLEDGE_FILE = 'knowledge.json'
/** 仅派生视图的版本；账本 schema 与事件权限不变。8：A01 听闻授权契约（旧缓存需重建）。 */
export const KNOWLEDGE_DERIVATION_VERSION = 8

/** 账本允许的事件类型。 */
export const EVENT_KINDS = ['turn', 'event', 'author', 'scene', 'knowledge', 'relation', 'retract']
/** 能进入 committed 的权威来源。模型候选不在此列，这是防污染的唯一闸门。 */
export const COMMIT_AUTHORITIES = ['prose', 'author']
/** 允许的推导方式：机械可复现的、作者编辑的、作者确认的。 */
export const COMMIT_DERIVATIONS = ['deterministic', 'author-edit', 'author-confirm']

// ── 基础工具 ────────────────────────────────────────────────────────────────

export function sha256(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex')
}

function asArray(value) {
  return Array.isArray(value) ? value : []
}

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== ''
}

/** 命题归一化：只用于去重比较，不改变存储原文。 */
export function normalizeProposition(proposition) {
  return String(proposition ?? '').replace(/\s+/g, '').trim()
}

/**
 * 文本摘录：账本不把整轮正文当作事实，只保留可核验的引用（头尾摘录 + 全文哈希）。
 * P1-3：长正文可选保存完整副本（含独立哈希）供中段事实检索与语义解析使用；
 * 完整副本只是原文证据，不升级为事实，也不能绕过作者确认。
 */
export const FULL_TEXT_LIMIT = 12000

export function excerpt(text, { head = 480, tail = 160, includeFullText = false } = {}) {
  const raw = typeof text === 'string' ? text : ''
  const compact = raw.replace(/\r\n/g, '\n').trim()
  const max = head + tail
  const quote = compact.length <= max
    ? compact
    : (tail > 0 ? `${compact.slice(0, head)}\n……\n${compact.slice(-tail)}` : compact.slice(0, head))
  const result = { quote, textChars: raw.length, textHash: sha256(raw) }
  if (includeFullText && compact.length > max) {
    if (raw.length <= FULL_TEXT_LIMIT) {
      // 保留原始字节（不 trim/不改行尾），使 fullText 可由既有 textHash 直接核验。
      result.fullText = raw
      result.fullTextChars = raw.length
      result.fullTextHash = sha256(raw)
    } else {
      // 超限时只标记“原文未完整保存”，不把前缀伪装成全文；语义入口可回退原生消息。
      result.fullTextTruncated = true
    }
  }
  return result
}

function firstLine(text) {
  const line = String(text ?? '').replace(/\r\n/g, '\n').split('\n').find(item => item.trim() !== '')
  return line === undefined ? '' : line.trim().slice(0, 120)
}

export function turnIdOf(sessionId, turnSeq) {
  const prefix = sha256(String(sessionId ?? '')).slice(0, 6)
  return `t-${prefix}-${String(turnSeq)}`
}

// ── JSONL 读写（崩溃安全） ──────────────────────────────────────────────────

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

const RETRYABLE_WRITE_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])

/**
 * 原子写：写临时文件 → rename 覆盖。
 *
 * Windows 上目标文件可能被索引/杀软短暂占用，rename 会报 EPERM/EBUSY；
 * 这里只做退避重试，**失败就放弃并且不碰原文件**。
 * 绝不在 rename 失败后直接覆盖目标：那会破坏原子性，进程在写入中途退出就会截断原文件。
 */
export function writeJsonAtomic(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  const payload = `${JSON.stringify(value, null, 2)}\n`
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(tmp, payload, 'utf8')
  let lastError = null
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      renameSync(tmp, file)
      return { ok: true, attempts: attempt + 1 }
    } catch (error) {
      lastError = error
      if (!RETRYABLE_WRITE_CODES.has(error && error.code)) break
      sleepSync(10 * 2 ** attempt)
    }
  }
  try { unlinkSync(tmp) } catch { /* 清理失败不影响结论 */ }
  const busy = lastError && RETRYABLE_WRITE_CODES.has(lastError.code)
  throw new Error(
    `原子写入失败：${file}${busy ? '（目标文件被占用，原文件保持不变）' : ''}${lastError ? `：${lastError.message}` : ''}`,
  )
}

/** 纯文本原子替换：与 writeJsonAtomic 同口径，供 state.md 等文本状态使用。 */
export function writeTextAtomic(file, text) {
  mkdirSync(dirname(file), { recursive: true })
  const payload = String(text ?? '')
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(tmp, payload, 'utf8')
  let lastError = null
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      renameSync(tmp, file)
      return { ok: true, attempts: attempt + 1 }
    } catch (error) {
      lastError = error
      if (!RETRYABLE_WRITE_CODES.has(error && error.code)) break
      sleepSync(10 * 2 ** attempt)
    }
  }
  try { unlinkSync(tmp) } catch { /* 清理失败不影响结论 */ }
  const busy = lastError && RETRYABLE_WRITE_CODES.has(lastError.code)
  throw new Error(
    `原子写入失败：${file}${busy ? '（目标文件被占用，原文件保持不变）' : ''}${lastError ? `：${lastError.message}` : ''}`,
  )
}

/** 上一次写入被截断时，补一个换行，避免把新行接到坏行尾部。 */
function ensureTrailingNewline(file) {
  if (!existsSync(file)) return
  const size = statSync(file).size
  if (size === 0) return
  const fd = openSync(file, 'r')
  try {
    const buffer = Buffer.alloc(1)
    readSync(fd, buffer, 0, 1, size - 1)
    if (buffer[0] !== 0x0a) appendFileSync(file, '\n', 'utf8')
  } finally {
    closeSync(fd)
  }
}

/**
 * 追加一行。坏行不会被修复、也不会被覆盖：坏行之后的新记录仍然可读。
 * @returns {{ok: true}}
 */
export function appendJsonl(file, row) {
  mkdirSync(dirname(file), { recursive: true })
  ensureTrailingNewline(file)
  appendFileSync(file, `${JSON.stringify(row)}\n`, 'utf8')
  return { ok: true }
}

/**
 * 读取 JSONL。坏行单独收集，不阻塞其余行；返回顺序即写入顺序。
 * 只有"文件不存在"是合法的初始化状态；权限、I/O 错误、目录或解码失败
 * 必须带 code 返回，绝不能伪装成空历史（否则派生/追加会复用已有序号）。
 * @returns {{rows: object[], corrupt: {line: number, reason: string, sample: string}[], readError: string|null}}
 */
export function readJsonl(file) {
  const rows = []
  const corrupt = []
  let text = ''
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { rows, corrupt, readError: null }
    return { rows, corrupt, readError: `读取失败（${error?.code ?? 'UNKNOWN'}）：${error?.message ?? error}` }
  }
  const lines = text.split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim()
    if (line === '') continue
    let parsed = null
    try {
      parsed = JSON.parse(line)
    } catch {
      corrupt.push({ line: index + 1, reason: 'JSON 解析失败（写入被截断？）', sample: line.slice(0, 120) })
      continue
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      corrupt.push({ line: index + 1, reason: '不是对象记录', sample: line.slice(0, 120) })
      continue
    }
    rows.push(parsed)
  }
  return { rows, corrupt, readError: null }
}

// ── 账本 ────────────────────────────────────────────────────────────────────

function eventId(seq) {
  return `e-${String(seq).padStart(6, '0')}`
}

/** 权威边界：不符合边界的条目在这里就被拒绝，不进入存储层。 */
export function assertCommittable(entry) {
  if (!EVENT_KINDS.includes(entry.kind)) {
    throw new Error(`账本拒绝：未知事件类型 ${entry.kind}`)
  }
  if (!COMMIT_AUTHORITIES.includes(entry.authority)) {
    throw new Error(`账本拒绝：authority=${entry.authority} 不能作为既成事实入库（候选请写入 proposals）`)
  }
  if (!COMMIT_DERIVATIONS.includes(entry.derivation)) {
    throw new Error(`账本拒绝：derivation=${entry.derivation} 无法追溯到正文或作者`)
  }
  // 正文事件只能承载机械可确定的字段；需要解释的字段一律走候选。
  if (entry.kind === 'turn' && entry.derivation !== 'deterministic') {
    throw new Error('账本拒绝：正文事件必须是 deterministic 推导')
  }
  if (entry.kind === 'retract' && entry.authority !== 'author') {
    throw new Error('账本拒绝：撤回只能由作者发起')
  }
}

// 账本完整性：损坏、重复 ID、重复/非法 seq 是致命失败；旧夹具缺 id 仅诊断，
// 兼容历史数据，但不能作为新写入的起点。
export const LEDGER_CORRUPT_CODE = 'E_LEDGER_CORRUPT'
export function ledgerIntegrity(events = [], corrupt = []) {
  const fatal = []
  const diagnostics = []
  for (const item of asArray(corrupt)) {
    fatal.push({ code: 'corrupt-line', line: item?.line ?? null, reason: String(item?.reason ?? '损坏行') })
  }
  const seenIds = new Map()
  const seenSeqs = new Map()
  for (const event of asArray(events)) {
    const id = typeof event?.id === 'string' ? event.id.trim() : ''
    if (id === '') {
      diagnostics.push({ code: 'missing-id', seq: event?.seq ?? null })
    } else {
      if (seenIds.has(id)) fatal.push({ code: 'duplicate-id', id, seq: event?.seq ?? null })
      else seenIds.set(id, event?.seq ?? null)
    }
    const seq = event?.seq
    if (!Number.isInteger(seq) || seq <= 0) {
      fatal.push({ code: 'invalid-seq', id: id || null, seq: seq ?? null })
    } else if (seenSeqs.has(seq)) {
      fatal.push({ code: 'duplicate-seq', seq, ids: [seenSeqs.get(seq), id || null] })
    } else {
      seenSeqs.set(seq, id || null)
    }
  }
  return { ok: fatal.length === 0, fatal, diagnostics, corrupt: asArray(corrupt).length, byId: seenIds }
}

/** 损坏账本不得静默参与派生、装配或继续追加。 */
export function assertLedgerReadable(ledger, context = '账本') {
  const integrity = ledger?.integrity ?? ledgerIntegrity(ledger?.events ?? [], ledger?.corrupt ?? [])
  if (!integrity.ok) {
    const first = integrity.fatal[0]
    const detail = integrity.fatal.slice(0, 5).map(item => item.code === 'corrupt-line' ? `第 ${item.line} 行损坏` : item.code).join('、')
    const error = new Error(`账本完整性校验失败（${context}）：${first?.code ?? 'unknown'}${detail ? `（${detail}）` : ''}；请先修复账本，系统不会把损坏数据当作有效事实。`)
    error.code = LEDGER_CORRUPT_CODE
    error.integrity = integrity
    error.detail = { context, failures: integrity.fatal }
    throw error
  }
  return ledger
}

/** 账本曾存在、但当前读不到的只读判定码。 */
export const LEDGER_HISTORY_MISSING_CODE = 'E_LEDGER_HISTORY_MISSING'

/**
 * 账本缺失 ≠ 全新故事：只读盘点"这里曾经有账本"的直接工件。
 *
 * 只认"只有在账本至少提交过一次事件后才可能出现"的工件：故事被推进的账本水位/
 * 回合标记、已落盘的派生知识、语义批次/调度调用审计、带账本边界的快照。
 * 不把候选、角色状态、频道、资料回执、空快照当作历史——候选可以在新故事尚未
 * 入账前合法存在，角色状态/频道/资料读取也不是入账证据。
 * 也不把 semantic-queue.json / semantic-queue.log.jsonl 当作历史：它们是执行态与
 * 诊断日志，autopilot 在首轮账本提交前就可能写入（如 author-binding 诊断、
 * noteQuery 排队、noteDisposed 落盘），若算作证据会把合法的新故事首轮误判为
 * "历史账本丢失"而拒绝。命中任意一项即 fail-closed，绝不把空历史当初始化起点。
 */
export function ledgerHistoryEvidence(storyDir) {
  const evidence = []
  const readJson = (...parts) => {
    try { return JSON.parse(readFileSync(join(storyDir, ...parts), 'utf8')) } catch { return null }
  }
  const nonEmptyFile = name => {
    try { return statSync(join(storyDir, name)).size > 0 } catch { return false }
  }
  const nonEmptyDir = name => {
    try { return readdirSync(join(storyDir, name)).length > 0 } catch { return false }
  }
  const story = readJson('story.json')
  if (Number(story?.ledgerSeq) > 0) evidence.push('story.json#ledgerSeq')
  if (typeof story?.lastTurnId === 'string' && story.lastTurnId.trim() !== '') evidence.push('story.json#lastTurnId')
  const derived = readJson(KNOWLEDGE_FILE)?.rebuiltFrom
  if (Number(derived?.ledgerSeq) > 0 || Number(derived?.events) > 0 || Number(derived?.semanticPasses) > 0) evidence.push('knowledge.json#rebuiltFrom')
  if (nonEmptyFile('semantic-passes.jsonl')) evidence.push('semantic-passes.jsonl')
  if (nonEmptyDir('semantic-calls')) evidence.push('semantic-calls/')
  // 只有带账本边界的快照 manifest 才算历史；ledgerSeq=0 的开局快照不证明曾入账。
  let entries = []
  try { entries = readdirSync(join(storyDir, 'snapshots'), { withFileTypes: true }) } catch {}
  if (entries.some(entry => entry.isDirectory() && Number(readJson('snapshots', entry.name, 'snapshot.json')?.ledgerSeq) > 0)) evidence.push('snapshots/#ledgerSeq')
  return evidence
}

/**
 * 初始化/追加/重建的统一闸门：账本损坏照旧拒绝；账本不存在（或为空）但存在
 * 历史痕迹时也拒绝，避免把"历史账本丢失"当成"全新故事"继续写或重建空视图。
 */
export function assertLedgerInitializable(storyDir, context = '账本') {
  const ledger = assertLedgerReadable(readLedger(storyDir), context)
  if (ledger.events.length === 0) {
    const evidence = ledgerHistoryEvidence(storyDir)
    if (evidence.length > 0) {
      const error = new Error(`账本缺失但存在历史记录痕迹（${evidence.join('、')}），拒绝作为全新故事初始化（${context}）；请先恢复 ${LEDGER_FILE} 或备份后人工处理。`)
      error.code = LEDGER_HISTORY_MISSING_CODE
      error.detail = { storyDir, evidence }
      throw error
    }
  }
  return ledger
}

export function readLedger(storyDir) {
  const { rows, corrupt, readError } = readJsonl(join(storyDir, LEDGER_FILE))
  // 读取错误与坏行一样是致命的完整性失败：让 assertLedgerReadable / corrupt 计数
  // 在派生、发送、追加和 storyEditPolicy 上都能 fail-closed，且保留原始诊断。
  const allCorrupt = readError ? [...corrupt, { line: null, reason: readError, sample: '' }] : corrupt
  const sorted = [...rows].sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0))
  const lastSeq = sorted.reduce((max, row) => Math.max(max, Number(row.seq) || 0), 0)
  return { events: sorted, corrupt: allCorrupt, readError, lastSeq, integrity: ledgerIntegrity(sorted, allCorrupt) }
}

/** 账本状态归约：append-only 存储 + 读取时计算有效状态。 */
export function ledgerStatus(events) {
  const status = new Map()
  for (const event of events) status.set(event.id, event.status ?? 'committed')
  for (const event of events) {
    if (event.kind === 'retract' && nonEmpty(event.supersedes)) status.set(event.supersedes, 'retracted')
  }
  return status
}

export function activeEvents(events) {
  const status = ledgerStatus(events)
  return events.filter(event => event.kind !== 'retract' && status.get(event.id) === 'committed')
}

/**
 * 追加事实事件。调用方只能提供语义字段，seq/id/状态由存储层裁决。
 * turnId 存在时按幂等键去重：重复上报返回已有条目。
 * @returns {{entry: object, deduped: boolean}}
 */
export function appendEvent(storyDir, input = {}) {
  const ledger = assertLedgerInitializable(storyDir, '追加事件')
  const { events, lastSeq } = ledger
  const turnId = nonEmpty(input.turnId) ? input.turnId : null
  if (turnId !== null) {
    const existing = events.find(event => event.kind === 'turn' && event.turnId === turnId)
    if (existing) return { entry: existing, deduped: true }
  }
  const seq = lastSeq + 1
  const nextId = eventId(seq)
  if (events.some(event => event.id === nextId)) {
    const error = new Error(`账本拒绝：生成的事件 ID ${nextId} 与已有事件冲突，停止追加。`)
    error.code = LEDGER_CORRUPT_CODE
    throw error
  }
  const entry = {
    schema: SCHEMA,
    id: nextId,
    seq,
    storyId: String(input.storyId ?? basename(storyDir)),
    turnId,
    kind: String(input.kind ?? 'event'),
    storyTime: String(input.storyTime ?? ''),
    location: String(input.location ?? ''),
    actors: asArray(input.actors).map(String),
    summary: String(input.summary ?? ''),
    authorScope: String(input.authorScope ?? ''),
    facts: asArray(input.facts),
    knowledgeEffects: asArray(input.knowledgeEffects),
    secretFrom: asArray(input.secretFrom).map(String),
    authority: String(input.authority ?? 'author'),
    derivation: String(input.derivation ?? 'author-edit'),
    status: 'committed',
    supersedes: nonEmpty(input.supersedes) ? input.supersedes : null,
    sourceProposal: nonEmpty(input.sourceProposal) ? input.sourceProposal : null,
    evidence: input.evidence && typeof input.evidence === 'object' ? input.evidence : {},
    recordedAt: Date.now(),
  }
  assertCommittable(entry)
  appendJsonl(join(storyDir, LEDGER_FILE), entry)
  return { entry, deduped: false }
}

/** 更正既有事实：不改原行，追加一条 retract 记录。 */
export function retractEvent(storyDir, eventIdValue, { reason = '' } = {}) {
  const { events } = assertLedgerReadable(readLedger(storyDir), '撤回事件')
  const target = events.find(event => event.id === eventIdValue)
  if (!target) throw new Error(`账本拒绝：找不到事件 ${eventIdValue}`)
  if (target.kind === 'retract') throw new Error('账本拒绝：不能撤回撤回记录')
  const targetPropositions = asArray(target.facts).map(fact => String(fact?.proposition ?? '').trim()).filter(Boolean)
  const targetStableIds = asArray(target.facts).map(fact => stableFactId(fact?.proposition ?? '')).filter(Boolean)
  return appendEvent(storyDir, {
    kind: 'retract',
    authority: 'author',
    derivation: 'author-edit',
    summary: `撤回 ${eventIdValue}：${reason}`.trim(),
    supersedes: eventIdValue,
    evidence: { reason, targetEventId: eventIdValue, targetPropositions, targetStableIds },
  })
}

/**
 * 由工作台上报构造正文事件。
 * 只写机械可确定的字段：轮次、消息序号、原文摘录与哈希、当时的场景快照。
 * 不做任何"这段文字说明了什么"的判断——那属于候选，不属于事实。
 */
export function buildTurnEvent({
  storyId,
  sessionId,
  turnSeq,
  messageSeq,
  assistantText,
  authorText,
  scene,
  worldVersion,
  actors,
  stateVersion,
  sceneVersion,
  inheritDigest,
  ledgerSeq,
}) {
  const assistant = excerpt(assistantText, { includeFullText: true })
  const author = excerpt(authorText, { head: 240, tail: 0 })
  return {
    storyId,
    kind: 'turn',
    turnId: turnIdOf(sessionId, turnSeq),
    storyTime: nonEmpty(scene && scene.time) ? scene.time : '',
    location: nonEmpty(scene && scene.location) ? scene.location : '',
    actors: asArray(actors).map(String),
    summary: firstLine(assistantText) || '（本轮无正文）',
    authorScope: author.quote,
    // 正文事件不携带语义判断：需要解释的事实一律走候选。
    facts: [],
    knowledgeEffects: [],
    secretFrom: [],
    authority: 'prose',
    derivation: 'deterministic',
    evidence: {
      sessionId: String(sessionId ?? ''),
      turnSeq: Number(turnSeq) || 0,
      messageSeq: Number(messageSeq) || 0,
      quote: assistant.quote,
      textChars: assistant.textChars,
      textHash: assistant.textHash,
      ...(assistant.fullText !== undefined
        ? { fullText: assistant.fullText, fullTextChars: assistant.fullTextChars, fullTextHash: assistant.fullTextHash }
        : {}),
      ...(assistant.fullTextTruncated ? { fullTextTruncated: true } : {}),
      authorChars: author.textChars,
      // Provenance consistency only; this hash never grants author action authority.
      authorTextHash: author.textHash,
      atState: {
        stateVersion: Number(stateVersion) || 1,
        sceneVersion: Number(sceneVersion) || 1,
        ...(Number.isFinite(Number(worldVersion)) ? { worldVersion: Number(worldVersion) } : {}),
        ...(Number.isInteger(Number(ledgerSeq)) && Number(ledgerSeq) >= 0 ? { ledgerSeq: Number(ledgerSeq) } : {}),
        ...(typeof inheritDigest === 'string' && inheritDigest ? { inheritDigest } : {}),
      },
    },
  }
}

export function ledgerStats(storyDir) {
  const { events, corrupt, lastSeq } = readLedger(storyDir)
  return { lastSeq, total: events.length, active: activeEvents(events).length, corrupt: corrupt.length }
}

// ── 候选（proposals） ───────────────────────────────────────────────────────

const CHANGE_TARGETS = ['state', 'knowledge']

export function validateChange(change, index) {
  if (change === null || typeof change !== 'object') throw new Error(`候选第 ${index + 1} 条变更不是对象`)
  if (!CHANGE_TARGETS.includes(change.target)) {
    throw new Error(`候选第 ${index + 1} 条变更目标不支持：${change.target}（当前支持 state / knowledge）`)
  }
  if (change.target === 'state') {
    if (change.op === 'append' && nonEmpty(change.text)) return
    if (change.op === 'replace' && nonEmpty(change.find) && typeof change.with === 'string') return
    throw new Error(`候选第 ${index + 1} 条状态变更无效：需要 append+text 或 replace+find/with`)
  }
  if (change.op !== 'add') throw new Error(`候选第 ${index + 1} 条知识变更无效：目前只支持 add`)
  if (!nonEmpty(change.proposition)) throw new Error(`候选第 ${index + 1} 条知识变更缺少 proposition`)
  if (change.watch !== undefined && !Array.isArray(change.watch)) {
    throw new Error(`候选第 ${index + 1} 条知识变更的 watch 必须是数组`)
  }
}

export function appendProposal(storyDir, input = {}) {
  const changes = asArray(input.changes)
  if (changes.length === 0) throw new Error('候选必须包含至少一条变更')
  changes.forEach(validateChange)
  const { proposals } = listProposals(storyDir)
  const seq = proposals.reduce((max, proposal) => Math.max(max, proposal.seq ?? 0), 0) + 1
  const row = {
    schema: SCHEMA,
    kind: 'proposal',
    id: `p-${String(seq).padStart(4, '0')}`,
    seq,
    storyId: String(input.storyId ?? basename(storyDir)),
    createdAt: Date.now(),
    origin: String(input.origin ?? 'manual'),
    summary: String(input.summary ?? ''),
    rationale: String(input.rationale ?? ''),
    changes,
    evidence: input.evidence && typeof input.evidence === 'object' ? input.evidence : {},
    risk: input.risk === 'high' ? 'high' : 'low',
    baseStateVersion: Number(input.baseStateVersion) || 0,
  }
  appendJsonl(join(storyDir, PROPOSALS_FILE), row)
  return row
}

/**
 * 候选状态归约：proposal 行建立候选，decision 行改变其状态。
 * 存储仍是 append-only，历史裁决可完整回看。
 */
export function listProposals(storyDir) {
  const { rows, corrupt, readError } = readJsonl(join(storyDir, PROPOSALS_FILE))
  if (readError) {
    const error = new Error(`候选日志无法读取，已拒绝裁决与追加：${readError}`)
    error.code = LEDGER_CORRUPT_CODE
    throw error
  }
  const proposals = []
  const byId = new Map()
  for (const row of rows) {
    if (row.kind === 'proposal') {
      const proposal = { ...row, status: 'pending', decidedAt: null, decision: null, note: '' }
      proposals.push(proposal)
      byId.set(row.id, proposal)
      continue
    }
    if (row.kind === 'decision' && byId.has(row.proposalId)) {
      const proposal = byId.get(row.proposalId)
      proposal.status = row.decision === 'accept' ? 'accepted' : 'rejected'
      proposal.decidedAt = row.decidedAt ?? null
      proposal.decision = row.decision
      proposal.note = row.note ?? ''
    }
  }
  return { proposals, corrupt }
}

/**
 * Phase04 A05：Fork 继承候选的写前校验。切点归属不可证明（或只带未知时序标记）
 * 的继承候选不得转正为 author 事件；拒绝（关闭候选）是安全的，仍允许。
 * 该检查只读、无副作用，store 与 service 都在任何状态/账本/元数据/来源写入前调用它。
 */
export function assertProposalAcceptable(proposal, decision = 'accept') {
  if (decision !== 'accept') return
  const marker = proposal?.forkInheritance
  if (marker && marker.timing !== 'pre-cut') {
    const error = new Error('该候选继承自 Fork 切点不可证明的时段，不能直接采纳；请在子故事中重新生成候选，或拒绝以关闭该候选。')
    error.code = 'E_FORK_INHERITANCE_UNPROVABLE'
    error.detail = { proposalId: proposal?.id ?? null, forkInheritance: marker }
    throw error
  }
}

export function decideProposal(storyDir, proposalId, { decision, note = '', editedChanges = null } = {}) {
  if (decision !== 'accept' && decision !== 'reject') throw new Error(`未知裁决：${decision}`)
  const { proposals } = listProposals(storyDir)
  const proposal = proposals.find(item => item.id === proposalId)
  if (!proposal) throw new Error(`候选不存在：${proposalId}`)
  if (proposal.status !== 'pending') throw new Error(`候选已处理：${proposal.status}`)
  // Phase03/04：Fork 时无法证明位于切点之前的继承候选必须保持未决，不能直接
  // 采纳成子故事的 author 事件。保留原行供审计与作者重新生成，但拒绝转正；
  // 拒绝只写一条 decision 行关闭候选，不改状态/账本/知识，是安全出口。
  assertProposalAcceptable(proposal, decision)
  const changes = Array.isArray(editedChanges) && editedChanges.length > 0 ? editedChanges : proposal.changes
  if (decision === 'accept') changes.forEach(validateChange)
  const row = {
    schema: SCHEMA,
    kind: 'decision',
    id: `d-${randomUUID().slice(0, 8)}`,
    proposalId,
    decision,
    decidedAt: Date.now(),
    note: String(note ?? ''),
    editedChanges: Array.isArray(editedChanges) && editedChanges.length > 0 ? editedChanges : null,
  }
  appendJsonl(join(storyDir, PROPOSALS_FILE), row)
  return { row, proposal, changes }
}

/** 采纳后转正的事件：只有作者确认这一步能产生 author 事件。 */
export function buildConfirmedEvent(proposal, { changes, stateVersion, sceneVersion, scene, inheritDigest, ledgerSeq } = {}) {
  const list = asArray(changes)
  const knowledgeChanges = list.filter(change => change.target === 'knowledge')
  return {
    kind: 'author',
    authority: 'author',
    derivation: 'author-confirm',
    sourceProposal: proposal.id,
    storyTime: nonEmpty(scene && scene.time) ? scene.time : '',
    location: nonEmpty(scene && scene.location) ? scene.location : '',
    summary: nonEmpty(proposal.summary) ? proposal.summary : `采纳候选 ${proposal.id}`,
    facts: knowledgeChanges.map(change => ({
      proposition: String(change.proposition).trim(),
      ...(Array.isArray(change.watch) && change.watch.length > 0 ? { watch: change.watch.map(String) } : {}),
    })),
    knowledgeEffects: knowledgeChanges
      .filter(change => nonEmpty(change.who))
      .map(change => ({
        who: String(change.who),
        proposition: String(change.proposition).trim(),
        source: nonEmpty(change.source) ? change.source : 'told',
        since: nonEmpty(change.since) ? change.since : '',
        confidence: Number.isFinite(change.confidence) ? change.confidence : 1,
        ...(nonEmpty(change.belief) ? { belief: String(change.belief).trim() } : {}),
      })),
    secretFrom: knowledgeChanges.flatMap(change => (nonEmpty(change.secretFrom) ? [change.secretFrom] : [])),
    evidence: {
      proposalId: proposal.id,
      quote: String((proposal.evidence && proposal.evidence.quote) || ''),
      atState: {
        stateVersion: Number(stateVersion) || 1,
        sceneVersion: Number(sceneVersion) || 1,
        ...(Number.isInteger(Number(ledgerSeq)) && Number(ledgerSeq) >= 0 ? { ledgerSeq: Number(ledgerSeq) } : {}),
        ...(typeof inheritDigest === 'string' && inheritDigest ? { inheritDigest } : {}),
      },
    },
  }
}

/** 按行归一化：只用于"是否已经应用过"的比较，不改写原文。 */
function normalizedLines(value) {
  return String(value ?? '').replace(/\r\n/g, '\n').split('\n').map(line => line.replace(/\s+$/u, ''))
}

/**
 * 完整行匹配（不是子串匹配）。
 * 用子串会把"- 约定：周六"误判为"已存在"（因为原文里有"- 约定：周六一起排练"），
 * 从而吞掉一次合法的追加。多行文本要求连续行全部匹配。
 */
function containsBlock(text, block) {
  const haystack = normalizedLines(text)
  const needle = normalizedLines(block)
  if (needle.length > 0 && needle[needle.length - 1] === '') needle.pop()
  if (needle.length === 0 || needle.every(line => line === '')) return false
  if (needle.length === 1) return haystack.includes(needle[0])
  outer: for (let start = 0; start + needle.length <= haystack.length; start += 1) {
    for (let offset = 0; offset < needle.length; offset += 1) {
      if (haystack[start + offset] !== needle[offset]) continue outer
    }
    return true
  }
  return false
}

/**
 * 把候选里的 state 变更应用到作者状态原文。
 *
 * **幂等**：同一段追加文本已经在原文里、或 replace 的 find 已不在而 with 已在，
 * 都视为"已应用"并跳过。这是崩溃恢复的安全网——如果进程在"状态已写、账本未写"
 * 之间退出，重试不会把同一行追加两次。
 *
 * 只有既找不到 find 又找不到 with 时才报错（目标真的不存在），不静默跳过。
 */

/**
 * 计算两段状态文本之间的精确、互不重叠行级变更块（hunk）。
 * 每个 hunk 的 (contextBefore + afterText + contextAfter) 是 afterText 全文的精确连续子串，
 * 替换回 (contextBefore + beforeText + contextAfter) 即可无损还原该块，不影响块外作者编辑。
 */
function stateLineStarts(text) {
  const starts = [0]
  for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) starts.push(i + 1)
  if (starts.at(-1) !== text.length) starts.push(text.length)
  return starts
}

export function stateDiffHunks(beforeText, afterText) {
  const before = String(beforeText ?? '')
  const after = String(afterText ?? '')
  if (before === after) return []
  const startsA = stateLineStarts(before)
  const startsB = stateLineStarts(after)
  const countA = startsA.length - 1
  const countB = startsB.length - 1
  const linesA = Array.from({ length: countA }, (_, i) => before.slice(startsA[i], startsA[i + 1]))
  const linesB = Array.from({ length: countB }, (_, i) => after.slice(startsB[i], startsB[i + 1]))

  // LCS 回溯得到单调递增的精确相同行锚点；超大输入退化为首尾公共区间单块（仍由上下文锚点保护）。
  let anchors = []
  if (countA * countB <= 2_000_000) {
    const dp = Array.from({ length: countA + 1 }, () => new Uint32Array(countB + 1))
    for (let i = countA - 1; i >= 0; i -= 1) {
      for (let j = countB - 1; j >= 0; j -= 1) {
        dp[i][j] = linesA[i] === linesB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
      }
    }
    let i = 0
    let j = 0
    while (i < countA && j < countB) {
      if (linesA[i] === linesB[j]) { anchors.push([i, j]); i += 1; j += 1 }
      else if (dp[i + 1][j] >= dp[i][j + 1]) i += 1
      else j += 1
    }
  }
  const bounds = [[-1, -1], ...anchors, [countA, countB]]
  const hunks = []
  const capPrefix = s => s.slice(-120)
  const capSuffix = s => s.slice(0, 120)
  for (let k = 0; k + 1 < bounds.length; k += 1) {
    const [pa, pb] = bounds[k]
    const [ca, cb] = bounds[k + 1]
    const beforePart = before.slice(startsA[pa + 1], startsA[ca])
    const afterPart = after.slice(startsB[pb + 1], startsB[cb])
    if (beforePart === afterPart) continue
    const contextBefore = pa >= 0 ? capPrefix(before.slice(startsA[pa], startsA[pa + 1])) : ''
    const contextAfter = ca < countA ? capSuffix(before.slice(startsA[ca], startsA[ca + 1])) : ''
    hunks.push({ beforeText: beforePart, afterText: afterPart, contextBefore, contextAfter })
  }
  return hunks
}

function countOccurrences(text, needle) {
  if (needle === '') return 0
  let count = 0
  let pos = 0
  while (true) {
    const idx = text.indexOf(needle, pos)
    if (idx < 0) break
    count += 1
    pos = idx + needle.length
  }
  return count
}

/**
 * 在给定文本上逆序撤销一组 provenance hunk（全有或全无，纯函数不改入参）。
 * 同时容忍同一 hunk 已被撤销（中断重试幂等），但拒绝来源不唯一或已被作者改写的块。
 */
export function invertStateDiffHunks(currentText, hunks, { beforeStateHash = '' } = {}) {
  if (!Array.isArray(hunks)) return { ok: false, reason: '来源记录缺少 hunks 数组，未改写 state.md。' }
  if (beforeStateHash && createHash('sha256').update(String(currentText ?? ''), 'utf8').digest('hex') === beforeStateHash) {
    return { ok: true, text: String(currentText ?? ''), alreadyReverted: true }
  }
  let next = String(currentText ?? '')
  const list = Array.isArray(hunks) ? hunks : []
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const hunk = list[i]
    if (!hunk || typeof hunk.beforeText !== 'string' || typeof hunk.afterText !== 'string'
      || typeof hunk.contextBefore !== 'string' || typeof hunk.contextAfter !== 'string') {
      return { ok: false, reason: `第 ${i + 1} 个来源变更块格式无效，未改写 state.md。` }
    }
    const appliedSpan = `${hunk.contextBefore}${hunk.afterText}${hunk.contextAfter}`
    const revertedSpan = `${hunk.contextBefore}${hunk.beforeText}${hunk.contextAfter}`
    const appliedCount = countOccurrences(next, appliedSpan)
    if (appliedCount === 1) {
      next = next.replace(appliedSpan, revertedSpan)
      continue
    }
    // 撤销后的目标状态仍可用上下文唯一锚定：替换/删除按完整 revertedSpan；
    // 纯插入的 beforeText 为空，revertedSpan 退化为上下文锚点本身，只有在锚点
    // 唯一且没有残留插入文本时才可判定“已撤销”。作者改写插入行会使锚点不成立，
    // 多个相同锚点会因不唯一而拒绝，绝不猜测删除位置。
    if (appliedCount === 0 && hunk.beforeText !== '' && countOccurrences(next, revertedSpan) === 1) {
      continue
    }
    if (appliedCount === 0 && hunk.beforeText === '' && hunk.afterText !== '') {
      // 纯插入撤销后不能只看上下文锚点存在：作者可能把插入行改写成了别的内容，
      // 锚点仍在。因此还必须确认原文边界位置精确恢复：文末插入须恰好回到文末，
      // 文首插入须恰好回到文首；中间插入由 contextBefore+contextAfter 的唯一邻接证明。
      let alreadyReverted = false
      if (revertedSpan === '') alreadyReverted = next === ''
      else if (countOccurrences(next, revertedSpan) === 1) {
        if (hunk.contextAfter === '') alreadyReverted = next.endsWith(revertedSpan)
        else if (hunk.contextBefore === '') alreadyReverted = next.startsWith(revertedSpan)
        else alreadyReverted = true
      }
      if (alreadyReverted) continue
    }
    return { ok: false, reason: `变更块与当前 state.md 来源冲突（匹配 ${appliedCount} 处），未强行删除或覆盖作者内容。`, matches: appliedCount }
  }
  return { ok: true, text: next }
}

/**
 * replace 的幂等应用。with 包含 find（例如 `HP: 10` → `HP: 10/20`）时，
 * 不能简单按子串再替换一次；先跳过已经完整的 with 片段，只替换其外的 find。
 * 这样 `applyStateChanges(applyStateChanges(text, c), c)` 不会变成 `/20/20`，
 * 同时仍能一次替换同一原文中的多个 find（包括与已应用片段并存的旧值）。
 */
function replaceAllIdempotent(text, find, withText) {
  if (find === '' || !withText.includes(find)) return text.split(find).join(withText)
  let result = ''
  let index = 0
  while (index < text.length) {
    if (text.startsWith(withText, index)) {
      result += withText
      index += withText.length
    } else if (text.startsWith(find, index)) {
      result += withText
      index += find.length
    } else {
      result += text[index]
      index += 1
    }
  }
  return result
}

export function applyStateChanges(stateText, changes) {
  let text = String(stateText ?? '')
  for (const change of asArray(changes)) {
    if (change.target !== 'state') continue
    if (change.op === 'append') {
      if (containsBlock(text, change.text)) continue
      if (text !== '' && !text.endsWith('\n')) text += '\n'
      text += `${String(change.text).replace(/\s+$/u, '')}\n`
      continue
    }
    if (change.op === 'replace') {
      const find = String(change.find ?? '')
      const withText = String(change.with ?? '')
      if (text.includes(find)) {
        text = replaceAllIdempotent(text, find, withText)
        continue
      }
      if (containsBlock(text, change.with)) continue
      throw new Error(`状态变更目标不存在：${String(change.find).slice(0, 60)}`)
    }
  }
  return text
}

// ── 认知视图（派生） ────────────────────────────────────────────────────────

export function readKnowledge(storyDir) {
  try {
    return JSON.parse(readFileSync(join(storyDir, KNOWLEDGE_FILE), 'utf8'))
  } catch {
    return null
  }
}

/**
 * 从账本重建认知视图。
 * 规则：事实只能来自已生效事件；人物可见性只能来自事件里的 knowledgeEffects；
 * 秘密范围只能来自作者条目的 secretFrom。没有来源的认知条目不会凭空出现（IN6）。
 */
export function rebuildKnowledge(storyDir, { cards = [], semanticEnabled = true, nativeEvents = [], dependencies = null, channelsOverride = undefined } = {}) {
  const { events, lastSeq } = assertLedgerInitializable(storyDir, '重建知识')
  const semanticPasses = readPasses(storyDir)
  // A01：渠道回执授权需要原始渠道状态做只读复验；缺失时渠道授权 fail-closed，不影响其它来源。
  // A04：index 可传入与指纹同一份的渠道快照；显式 null 表示无渠道授权，不得回退为重新加载。
  let channels = null
  if (channelsOverride !== undefined) channels = channelsOverride
  else {
    try { channels = loadChannels(storyDir) } catch { channels = null }
  }
  const payload = deriveKnowledge(events, { cards, storyId: basename(storyDir), lastSeq, at: Date.now(), semanticPasses, semanticEnabled, nativeEvents, channels, dependencies })
  writeJsonAtomic(join(storyDir, KNOWLEDGE_FILE), payload)
  return payload
}

// H（听闻原话）只是“人物听到过某句话”的记录，不等于人物知道该命题，也不等于作者授权公开。
// A01：授权裁决统一由 semantic/authority.js 的有限契约完成（见该文件与 CHANGELOG Phase04）。
//  - 新门禁 accepted 行必须携带 authorityContract；旧批次语义行保留为听闻/感知，但不解除 secretFrom。
//  - 确定性 dialogue 记录按显式 attributionBasis + full 接收继续兼容 v1.1.2。
//  - 未知权限值、弱归属、partial 接收、来源/引文/渠道回执不符等一律 fail-closed。
function hearingAuthorityVerdict(heard, context) {
  return assessHeardAuthority(heard, context)
}

function hearingIdentity(heard) {
  // 归属冲突只关心“同一引文是谁说的”。同一说话人的 full 与 partial 候选
  // 是不同的接收程度，不是互相矛盾的说话者身份；不能把命题文本并入身份键，
  // 否则同一句台词的 full/partial 候选会被误判为归属冲突而一起丢弃。
  return `${heard?.speakerId ?? heard?.speakerName ?? ''}`
}

/** B04：同一来源（事件 + occurrence 锚点）的身份；用于去重、heardBy 与感知聚合。 */
function hearingSourceKey(heard) {
  const occurrence = heard?.quoteOccurrence
  if (occurrence && Number.isInteger(occurrence.start) && Number.isInteger(occurrence.end)) {
    return `${heard?.eventId ?? ''}|occ:${occurrence.start}:${occurrence.end}`
  }
  if (Number.isFinite(heard?.start) && Number.isFinite(heard?.end)) {
    return `${heard?.eventId ?? ''}|span:${heard.start}:${heard.end}`
  }
  return `${heard?.eventId ?? ''}|prop:${normalizeProposition(heard?.proposition)}`
}

/** 来源时间/位置顺序：事件序号 → 起点 → 终点 → 事件 ID；保证与批次重放顺序无关。 */
function hearingSourceOrder(a, b) {
  const seqA = Number(a?.eventSeq ?? a?.seq ?? 0)
  const seqB = Number(b?.eventSeq ?? b?.seq ?? 0)
  if (seqA !== seqB) return seqA - seqB
  const startA = Number(a?.quoteOccurrence?.start ?? a?.start ?? 0)
  const startB = Number(b?.quoteOccurrence?.start ?? b?.start ?? 0)
  if (startA !== startB) return startA - startB
  const endA = Number(a?.quoteOccurrence?.end ?? a?.end ?? 0)
  const endB = Number(b?.quoteOccurrence?.end ?? b?.end ?? 0)
  if (endA !== endB) return endA - endB
  return String(a?.eventId ?? '').localeCompare(String(b?.eventId ?? ''))
}

function resolveHeardAttribution(allHeard, diagnostics, occurrenceOf = null) {
  const groups = new Map()
  for (const heard of allHeard) {
    const occurrence = occurrenceOf ? occurrenceOf(heard) : null
    if (occurrence && Number.isInteger(occurrence.start) && Number.isInteger(occurrence.end)) {
      heard.quoteOccurrence = { start: occurrence.start, end: occurrence.end }
    }
    // B01：同一发言 occurrence（事件 + 最内层引号内容区间）分组；full、子串 partial
    // 与重锚 span 落在同一锚点，嵌套/重复引号各自独立，不同事件的同一文本不互判冲突。
    const key = hearingSourceKey(heard)
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(heard)
  }
  const kept = []
  for (const group of groups.values()) {
    const identities = new Set(group.map(hearingIdentity))
    if (identities.size <= 1) {
      kept.push(...group)
      continue
    }
    const dialogue = group.filter(heard => heard?.origin === 'dialogue')
    let chosen = null
    if (dialogue.length > 0) {
      if (new Set(dialogue.map(hearingIdentity)).size === 1) chosen = new Set([hearingIdentity(dialogue[0])])
    } else {
      // 同一引用在不同批次得到相反说话者：只接受唯一强归属；两个强归属或仅有弱/模型归属时全部拒绝。
      const strong = group.filter(heard => heard?.attributionStrength === 'strong')
      if (new Set(strong.map(hearingIdentity)).size === 1) chosen = new Set([hearingIdentity(strong[0])])
    }
    const selected = chosen ? group.filter(heard => chosen.has(hearingIdentity(heard))) : []
    diagnostics.push({
      reason: 'semantic-attribution-conflict',
      eventId: group[0]?.eventId ?? null,
      start: group[0]?.start ?? null,
      end: group[0]?.end ?? null,
      speakers: [...new Set(group.map(heard => heard?.speakerId ?? heard?.speakerName ?? null))],
      kept: selected.length,
    })
    kept.push(...selected)
  }
  return kept
}

/**
 * Pure rebuild for bounded evidence views; never reads or writes a story directory.
 * channels 为渠道状态原始对象（loadChannels 的返回值）；仅用于复验 channel-receipt 授权，
 * 缺失时不授予渠道授权（fail-closed），其余听闻与感知不受影响。
 */
export function deriveKnowledge(events, { cards = [], storyId = '', lastSeq = events.at(-1)?.seq ?? 0, at = null, semanticPasses = [], semanticEnabled = true, nativeEvents = [], channels = null, dependencies = null } = {}) {
  if (!Number.isInteger(lastSeq) || lastSeq < 0) throw new Error('Knowledge requires a nonnegative sequence boundary')
  const active = activeEvents(events.filter(event=>Number.isInteger(event.seq)&&event.seq<=lastSeq))
  const known = new Set(asArray(cards).map(card => (card && typeof card === 'object' ? card.id : card)).map(String))
  const facts = new Map()
  const orphans = []
  // 主观信念与客观事实分开存放：信念可以有不同措辞，但永远不改写 fact.proposition。
  const beliefs = []
  const observations = []
  const secretDeclarations = []
  const diagnostics = []
  const conflicts = []
  const learningDiagnostics = []
  const heard = []
  for(const event of active.filter(e=>e.kind==='turn'&&e.authority==='prose')){
    const result=deriveCommunication(event,{nativeEvents})
    learningDiagnostics.push({eventId:event.id,status:result.status,reason:result.reason,recognizer:result.recognizer??null,candidates:result.candidates??[]})
    heard.push(...result.heard.map(item => ({ ...item, origin: 'dialogue' })))
  }
  // 低频语义整理的采纳结果：只在来源事件仍有效、hash 未漂移、批次日志未被篡改时生效。
  // 它写入同一个 heard 数组，不新建第二套认知集合，也不产生任何世界事实。
  const inScopePasses = asArray(semanticPasses).filter(pass => Number(pass?.window?.toSeq) <= lastSeq)
  const activeById = new Map(active.map(event => [event.id, event]))
  for (const pass of inScopePasses) {
    const check = verifyPass(pass)
    if (!check.ok) { diagnostics.push({ reason: 'semantic-pass-unverifiable', batchId: pass?.batchId ?? null, detail: check.reason }); continue }
    if (pass.status !== 'ran') { diagnostics.push({ reason: 'semantic-pass-not-ran', batchId: pass.batchId, detail: pass.error ?? null }); continue }
    for (const item of asArray(pass.decisions?.accepted)) {
      const source = activeById.get(item?.eventId)
      if (!source || source.kind !== 'turn') { diagnostics.push({ reason: 'semantic-source-inactive', batchId: pass.batchId, eventId: item?.eventId ?? null }); continue }
      if (source.evidence?.textHash !== item.textHash || source.seq !== item.eventSeq) { diagnostics.push({ reason: 'semantic-source-drift', batchId: pass.batchId, eventId: item.eventId }); continue }
      const character = asArray(cards).map(card => (card && typeof card === 'object' ? card.id : card)).map(String).includes(String(item.characterId))
      if (asArray(cards).length > 0 && !character) { diagnostics.push({ reason: 'semantic-character-unknown', batchId: pass.batchId, characterId: item.characterId }); continue }
      heard.push({
        characterId: item.characterId,
        speakerId: item.speakerId,
        speakerName: item.speakerName,
        proposition: item.proposition,
        quote: item.quote ?? null,
        start: item.start,
        end: item.end,
        // B01：门禁核验过的 occurrence 锚点；旧批次缺失时由 resolveHeardAttribution
        // 从已核验正文与 canonical span 重新计算（不信任模型原始 span）。
        quoteOccurrence: item.quoteOccurrence ?? null,
        via: 'heard',
        reception: item.reception ?? 'full',
        recognizer: item.recognizer,
        sourceTier: item.sourceTier,
        batchId: pass.batchId,
        beliefAssessment: 'not-assessed',
        semanticAuthority: 'reported-utterance-not-world',
        eventId: item.eventId,
        eventIds: [item.eventId],
        eventSeq: item.eventSeq,
        sceneVersion: item.sceneVersion ?? null,
        channelId: item.channelId ?? null,
        messageId: item.messageId ?? null,
        channelKind: item.channelKind ?? null,
        channelDelivery: item.channelDelivery ?? null,
        proofBasis: item.proofBasis ?? 'physical-presence',
        origin: 'semantic',
        addressedTo: asArray(item.addressedTo).map(String),
        attributionBasis: item.attributionBasis ?? null,
        attributionStrength: item.attributionStrength ?? null,
        speakerAttributionRule: item.speakerAttributionRule ?? null,
        evidenceClass: item.evidenceClass ?? null,
        permissionAuthority: item.permissionAuthority ?? null,
        authorityContract: item.authorityContract ?? null,
        textHash: item.textHash ?? null,
      })
    }
  }
  // B01：把跨批次行统一到“原文 occurrence 锚点”。确定性 dialogue 行不带锚点时，
  // 用与门禁相同的全文核验 + 最内层引号扫描补齐；正文无法核验则退回 exact span。
  const activeEventById = new Map(active.map(event => [event.id, event]))
  const fullTextByEvent = new Map()
  const occurrenceOf = item => {
    const own = item?.quoteOccurrence
    if (own && Number.isInteger(own.start) && Number.isInteger(own.end) && own.start >= 0 && own.end > own.start) {
      return { start: own.start, end: own.end }
    }
    if (!Number.isInteger(item?.start) || !Number.isInteger(item?.end) || item.start < 0 || item.end <= item.start) return null
    const event = activeEventById.get(item?.eventId)
    if (!event) return null
    if (!fullTextByEvent.has(event.id)) {
      let text = null
      try {
        const resolved = resolveEventText(event, { nativeEvents })
        if (resolved?.verified === true && resolved.tier !== 'excerpt-only' && typeof resolved.text === 'string') text = resolved.text
      } catch {
        text = null
      }
      fullTextByEvent.set(event.id, text)
    }
    const text = fullTextByEvent.get(event.id)
    return typeof text === 'string' && text !== '' ? quoteOccurrence(text, item.start, item.end) : null
  }
  const resolvedHeard = resolveHeardAttribution(heard, diagnostics, occurrenceOf)
  heard.length = 0
  heard.push(...resolvedHeard)

  const touch = (proposition, event, watch = []) => {
    const key = normalizeProposition(proposition)
    if (key === '') return null
    let fact = facts.get(key)
    if (!fact) {
      fact = {
        id: '',
        proposition: String(proposition).trim(),
        truth: 'world',
        truthSources: [],
        knownBy: [],
        secretFrom: [],
        watch: [],
        evidence: { eventIds: [] },
      }
      facts.set(key, fact)
    }
    if (!fact.evidence.eventIds.includes(event.id)) fact.evidence.eventIds.push(event.id)
    for (const term of asArray(watch)) {
      const value = String(term ?? '').trim()
      if (value !== '' && !fact.watch.includes(value)) fact.watch.push(value)
    }
    const source = event.authority === 'author' ? 'author' : 'prose'
    if (!fact.truthSources.includes(source)) fact.truthSources.push(source)
    fact.truth = fact.truthSources.includes('author') ? 'author' : 'world'
    return fact
  }

  for (const event of active) {
    for (const item of asArray(event.facts)) {
      if (item && nonEmpty(item.proposition)) touch(item.proposition, event, item.watch)
    }
  }

  for (const event of active) {
    const ownFacts = asArray(event.facts)
      .map(item => (item && nonEmpty(item.proposition) ? facts.get(normalizeProposition(item.proposition)) : null))
      .filter(Boolean)

    for (const effect of asArray(event.knowledgeEffects)) {
      if (!effect || !nonEmpty(effect.proposition)) continue
      const fact = facts.get(normalizeProposition(effect.proposition))
      if (!fact) {
        // 不静默丢弃：来源不明的认知条目单独列出，等作者补事实。
        orphans.push({ eventId: event.id, effect })
        continue
      }
      const cardId = String(effect.who ?? '')
      if (cardId === '') continue
      const source = nonEmpty(effect.source) ? effect.source : 'witnessed'
      const confidence = Number.isFinite(effect.confidence) ? effect.confidence : 1
      const reliable = ['witnessed', 'told'].includes(source)
      if (reliable) observations.push({ fact, cardId, source, confidence, eventId: event.id, seq: event.seq,
        since: nonEmpty(effect.since) ? effect.since : String(event.storyTime ?? '') })
      else if (source !== 'inferred') diagnostics.push({ reason: 'unverified-knowledge-source', eventId: event.id, characterId: cardId, source })
      // 新的明确获知/新的主观理解更新同一命题的当前信念，原信念留作有来源的历史。
      // 误解/推测只进 beliefs：信念是人物自己的理解，不合并进事实命题。
      const beliefText = nonEmpty(effect.belief)
        ? String(effect.belief).trim().slice(0, 300)
        : (!reliable ? fact.proposition : '')
      if (beliefText !== '') {
        const key = `${cardId}|${beliefText}|${event.id}`
        if (!beliefs.some(belief => belief.key === key)) {
          beliefs.push({
            key,
            characterId: cardId,
            proposition: beliefText,
            aboutProposition: fact.proposition,
            aboutFactId: null,
            source,
            confidence,
            eventId: event.id,
            eventSeq: event.seq,
            storyTime: nonEmpty(event.storyTime) ? event.storyTime : '',
            status: 'active',
          })
        }
      }
    }

    if (event.authority === 'author') {
      for (const cardId of asArray(event.secretFrom)) {
        for (const fact of ownFacts) {
          secretDeclarations.push({ fact, cardId: String(cardId), eventId: event.id, seq: event.seq })
        }
      }
    }
  }

  let index = 0
  const list = []
  const perceptions = []
  const factIdByProposition = new Map()
  // B04：听闻授权裁决结果按来源对象缓存，供 heardBy 去重与感知代表行/当前访问复算共用。
  const authorityByHeard = new Map()
  for (const fact of facts.values()) {
    index += 1
    fact.id = `k-${String(index).padStart(4, '0')}`
    // 稳定 ID 只由归一化命题生成：序号 ID 会随事实增删漂移，不能作为跨重建证据键。
    fact.stableId = stableFactId(fact.proposition)
    factIdByProposition.set(normalizeProposition(fact.proposition), fact.id)
    const people = new Set([...observations.filter(item => item.fact === fact).map(item => item.cardId), ...secretDeclarations.filter(item => item.fact === fact).map(item => item.cardId), ...heard.filter(h=>normalizeProposition(h.proposition)===normalizeProposition(fact.proposition)).map(h=>h.characterId)])
    for (const cardId of people) {
      const own = observations.filter(item => item.fact === fact && item.cardId === cardId)
      const secret = secretDeclarations.filter(item => item.fact === fact && item.cardId === cardId).at(-1)
      const heardOwn=heard.filter(h=>h.characterId===cardId&&normalizeProposition(h.proposition)===normalizeProposition(fact.proposition))
      // A01：只有通过有限授权契约裁决的听闻才能解除作者对人物的不知情声明；
      // 旧批次语义行、未知/弱/伪造授权、partial 接收与来源不符的听闻仍保留在 perceptions/heardBy
      // （currentAccess 为 false），但不能把 secretFrom 洗掉。
      // 作者在当前秘密之后重新设密（secret.seq >= 听闻事件 seq）同样不会被解除。
      const authorityContext = item => ({ event: activeById.get(item.eventId) ?? null, nativeEvents, channels })
      const authorityVerdicts = new Map(heardOwn.map(item => [item, hearingAuthorityVerdict(item, authorityContext(item))]))
      for (const item of heardOwn) authorityByHeard.set(item, authorityVerdicts.get(item))
      const releasingHeard = heardOwn.filter(item => authorityVerdicts.get(item).release === true)
      const latestKnownSeq = [...own.map(item=>item.seq),...releasingHeard.map(item=>item.eventSeq)].reduce((max,seq)=>Math.max(max,seq),-1)
      const blocked = secret && secret.seq >= latestKnownSeq
      if (blocked) {
        fact.secretFrom.push(cardId)
        if (own.length) conflicts.push({ factId: fact.id, characterId: cardId, reason: secret.seq === latestKnownSeq ? 'same-event-known-unknown' : 'later-explicit-unknown', secretEventId: secret.eventId, knowledgeEventIds: own.map(item => item.eventId) })
        else if (heardOwn.length) diagnostics.push({ reason: 'hearing-restricted-by-author', factId: fact.id, characterId: cardId, eventIds: heardOwn.map(item => item.eventId) })
        // 只记录“声称有授权却被拒绝”的语义行，便于审计伪造/旧批次/弱证据；普通非授权听闻不刷诊断。
        for (const item of heardOwn) {
          const declared = item.origin === 'semantic' ? String(item.permissionAuthority ?? '').trim() : ''
          if (declared && declared !== 'none' && authorityVerdicts.get(item).release !== true) {
            diagnostics.push({ reason: 'hearing-authority-rejected', factId: fact.id, characterId: cardId, eventId: item.eventId, authority: declared, authorityReason: authorityVerdicts.get(item).reason })
          }
        }
      }
      const effective = blocked ? [] : own.filter(item => !secret || item.seq > secret.seq)
      const effectiveHeard=blocked?[]:heardOwn.filter(h=>!secret||h.eventSeq>secret.seq)
      // B04：同一 occurrence 的重复批次/重复来源只保留一条 heardBy 来源；接收等级取
      // 最强的 full；若其中有可解除限制的来源，以该来源作为代表（字段来自它而非首行）。
      if (effectiveHeard.length) {
        const bySource = new Map()
        for (const item of effectiveHeard) {
          const sourceKey = hearingSourceKey(item)
          const itemRelease = authorityByHeard.get(item)?.release === true
          const itemFull = (item.reception ?? 'full') === 'full'
          let entry = bySource.get(sourceKey)
          if (!entry) {
            entry = { rep: item, releasing: itemRelease, full: itemFull }
            bySource.set(sourceKey, entry)
            continue
          }
          const repFull = (entry.rep.reception ?? 'full') === 'full'
          entry.full = entry.full || itemFull
          if (itemRelease && !entry.releasing) {
            entry.rep = item
            entry.releasing = true
          } else if (!entry.releasing && !repFull && itemFull) {
            entry.rep = item
          }
        }
        ;(fact.heardBy ??= []).push(...[...bySource.values()]
          .map(entry => ({ ...entry.rep, reception: entry.full ? 'full' : (entry.rep.reception ?? 'full') }))
          .sort(hearingSourceOrder))
      }
      for (const item of effective) {
        const existing = fact.knownBy.find(entry => entry.cardId === cardId && entry.source === item.source)
        if (existing) {
          existing.eventIds.push(item.eventId)
          existing.eventId = item.eventId
          existing.confidence = item.confidence
          existing.since = item.since
        } else fact.knownBy.push({ cardId, source: item.source, confidence: item.confidence, since: item.since, eventId: item.eventId, eventIds: [item.eventId], knownToCard: known.size === 0 || known.has(cardId) })
      }
    }
    list.push(fact)
  }

  // ── 撤回事实的证据生命周期（M6-I-2）──────────────────────────────────────
  // 撤回世界事实 ≠ 历史对白从未发生。这里只登记"不再由任何 active 事件主张"
  // 的命题，保留其历史权限快照供旧正文标注；不删除旧事件、不清空记忆、
  // 不把撤回等同于人物遗忘，也不让旧正文重新获得当前事实权威。
  const retractedFacts = []
  const retractionDiagnostics = []
  {
    const bounded = events
      .filter(event => Number.isInteger(event.seq) && event.seq <= lastSeq)
      .sort((a, b) => a.seq - b.seq)
    const byId = new Map(bounded.map(event => [event.id, event]))
    const activeKeys = new Set(facts.keys())
    const entries = new Map()
    for (const retract of bounded.filter(event => event.kind === 'retract')) {
      const targetId = String(retract.supersedes ?? '')
      const target = byId.get(targetId)
      if (!target) {
        retractionDiagnostics.push({ reason: 'retract-target-missing', eventId: retract.id, targetId })
        continue
      }
      const propositions = asArray(target.facts)
        .filter(item => item && nonEmpty(item.proposition))
        .map(item => item.proposition)
      if (propositions.length === 0) {
        retractionDiagnostics.push({ reason: 'retract-target-has-no-facts', eventId: retract.id, targetId })
        continue
      }
      for (const proposition of propositions) {
        const key = normalizeProposition(proposition)
        // 同一命题若仍由另一条 active 作者事件主张，就没有被撤回。
        if (activeKeys.has(key)) continue
        let entry = entries.get(key)
        if (!entry) {
          const stableId = stableFactId(proposition)
          entry = {
            id: `retracted:${stableId}`,
            stableId,
            proposition: String(proposition).trim(),
            watch: [],
            knownBy: [],
            secretFrom: [],
            evidence: { eventIds: [], retractEventIds: [], retractSeq: 0 },
            status: 'retracted',
          }
          entries.set(key, entry)
        }
        if (!entry.evidence.eventIds.includes(target.id)) entry.evidence.eventIds.push(target.id)
        if (!entry.evidence.retractEventIds.includes(retract.id)) entry.evidence.retractEventIds.push(retract.id)
        entry.evidence.retractSeq = Math.max(entry.evidence.retractSeq, Number(retract.seq) || 0)
      }
    }
    // 历史权限快照：只取撤回时点及之前的作者声明/获知记录。它只用于旧正文的
    // 展示约束，不是当前认知，也不写回当前 knownBy/secretFrom。
    for (const entry of entries.values()) {
      const cutoff = entry.evidence.retractSeq
      const key = normalizeProposition(entry.proposition)
      for (const event of bounded) {
        if ((Number(event.seq) || 0) > cutoff) continue
        for (const item of asArray(event.facts)) {
          if (!item || normalizeProposition(item.proposition) !== key) continue
          for (const term of asArray(item.watch)) {
            const value = String(term ?? '').trim()
            if (value !== '' && !entry.watch.includes(value)) entry.watch.push(value)
          }
        }
        if (event.authority !== 'author') continue
        const asserts = asArray(event.facts).some(item => item && normalizeProposition(item.proposition) === key)
        if (asserts) {
          for (const cardId of asArray(event.secretFrom)) {
            const value = String(cardId ?? '')
            if (value !== '' && !entry.secretFrom.includes(value)) entry.secretFrom.push(value)
          }
        }
        for (const effect of asArray(event.knowledgeEffects)) {
          if (!effect || normalizeProposition(effect.proposition) !== key) continue
          const cardId = String(effect.who ?? '')
          if (cardId === '') continue
          const source = nonEmpty(effect.source) ? effect.source : 'witnessed'
          if (!['witnessed', 'told'].includes(source)) continue
          const existing = entry.knownBy.find(item => item.cardId === cardId && item.source === source)
          if (existing) {
            if (!existing.eventIds.includes(event.id)) existing.eventIds.push(event.id)
          } else {
            entry.knownBy.push({ cardId, source, eventId: event.id, eventIds: [event.id] })
          }
        }
      }
      retractedFacts.push(entry)
    }
  }

  for (const fact of list) {
    for (const entry of fact.knownBy) {
      // 感知/获知（亲历、被告知）与主观推测分开；inferred 只算信念。
      if (!['witnessed', 'told'].includes(entry.source)) continue
      perceptions.push({
        characterId: entry.cardId,
        factId: fact.id,
        proposition: fact.proposition,
        via: entry.source,
        eventId: entry.eventId,
        eventIds: entry.eventIds,
        confidence: entry.confidence,
      })
    }
  }
  for (const belief of beliefs) {
    belief.aboutFactId = factIdByProposition.get(normalizeProposition(belief.aboutProposition)) ?? null
    const fact = list.find(item => item.id === belief.aboutFactId)
    const laterBeliefs = beliefs.filter(item => item.characterId === belief.characterId && normalizeProposition(item.aboutProposition) === normalizeProposition(belief.aboutProposition) && item.eventSeq > belief.eventSeq)
    const laterEvidence = observations.filter(item => item.fact === fact && item.cardId === belief.characterId && item.seq > belief.eventSeq && fact.knownBy.some(entry => entry.cardId === item.cardId && entry.source === item.source && entry.eventIds.includes(item.eventId)))
    const next = [...laterBeliefs.map(item => ({ seq: item.eventSeq, eventId: item.eventId })), ...laterEvidence].sort((a, b) => a.seq - b.seq)[0]
    if (next) {
      belief.status = 'superseded'
      belief.supersededBy = next.eventId
    }
  }

  // H is remembered speech, not B or F. Repeated independent sources survive
  // independently; a withdrawn fact does not erase the remembered quotation.
  // B04：同一 “听者|说话人|命题” 仍聚合为一个感知，但不再用先到的首行做代表：
  //  1) 同一 occurrence 的重复批次/重复来源先去重（保留 release/full 行）；
  //  2) sources 按事件时间排序，eventIds 同步去重排序；
  //  3) reception 取所有来源中最强接收（full 不被后续 partial 覆盖）；
  //  4) 代表行优先取可解除限制的 full 来源，否则取 full 来源，再取最新来源；
  //     eventId/eventSeq 与代表行一致，memory 的 seq/evidence 链接因此对齐；
  //  5) currentAccess 用事实最终 secretFrom 重新计算，不继承首行权限。
  const heardGroups = new Map()
  for (const h of heard) {
    const key = `${h.characterId}|${h.speakerId}|${h.proposition}`
    if (!heardGroups.has(key)) heardGroups.set(key, [])
    heardGroups.get(key).push(h)
  }
  for (const [key, rows] of heardGroups) {
    const bySource = new Map()
    for (const h of rows) {
      const sourceKey = hearingSourceKey(h)
      const itemRelease = authorityByHeard.get(h)?.release === true
      const itemFull = (h.reception ?? 'full') === 'full'
      let entry = bySource.get(sourceKey)
      if (!entry) {
        entry = { rep: h, releasing: itemRelease, full: itemFull }
        bySource.set(sourceKey, entry)
        continue
      }
      const repFull = (entry.rep.reception ?? 'full') === 'full'
      entry.full = entry.full || itemFull
      if (itemRelease && !entry.releasing) {
        entry.rep = h
        entry.releasing = true
      } else if (!entry.releasing && !repFull && itemFull) {
        entry.rep = h
      }
    }
    const entries = [...bySource.values()].sort((a, b) => hearingSourceOrder(a.rep, b.rep))
    const sources = entries.map(entry => ({
      ...entry.rep,
      reception: entry.full ? 'full' : (entry.rep.reception ?? 'full'),
    }))
    const anyFull = sources.some(item => (item.reception ?? 'full') === 'full')
    const releasing = entries.filter(entry => entry.releasing).map(entry => entry.rep)
    const fullReps = entries.filter(entry => (entry.rep.reception ?? 'full') === 'full').map(entry => entry.rep)
    const representative = (releasing.length ? releasing : (fullReps.length ? fullReps : entries.map(entry => entry.rep))).at(-1)
    const fact = list.find(f => normalizeProposition(f.proposition) === normalizeProposition(representative.proposition))
    const eventIds = []
    for (const item of sources) {
      for (const id of [item.eventId, ...asArray(item.eventIds)]) {
        if (id && !eventIds.includes(id)) eventIds.push(id)
      }
    }
    perceptions.push({
      ...representative,
      key,
      factId: fact?.id ?? null,
      reception: anyFull ? 'full' : 'partial',
      eventId: representative.eventId,
      eventSeq: representative.eventSeq ?? representative.seq ?? null,
      seq: representative.eventSeq ?? representative.seq ?? null,
      eventIds,
      sources,
      currentAccess: !fact || !(fact.secretFrom ?? []).includes(representative.characterId),
    })
  }

  // 未整理的轮次窗口：认知视图用它把"作者声明其不知道"降级为"待核验"，
  // 而不是在下一轮推演里继续宣称人物一无所知。
  const pendingSemantic = semanticEnabled ? pendingWindow(active.filter(event => event.kind === 'turn'), inScopePasses, { nativeEvents }) : null
  const payload = {
    schema: SCHEMA,
    derivationVersion: KNOWLEDGE_DERIVATION_VERSION,
    storyId,
    rebuiltFrom: {
      ledgerSeq: lastSeq,
      events: active.length,
      at,
      semanticPasses: inScopePasses.length,
      // 完整输入修订 + 实际影响派生的开关：只比末批 seal 会漏掉中间批次
      // 损坏/移除，也会在切换语义开关时沿用旧 pendingSemantic。
      semanticRevision: passRevision(inScopePasses),
      semanticEnabled: semanticEnabled === true,
      // A04：派生输入依赖指纹（cards/aliases/native evidence 等）原样写入，由 index 校验。
      ...(dependencies != null ? { dependencies } : {}),
      // A01：渠道回执状态变化会影响授权结论（仅兼容/调试；主指纹见 dependencies）。
      channelsRevision: Number.isFinite(channels?.revision) ? channels.revision : null,
    },
    pendingSemantic,
    facts: list,
    // 已撤回事实只作为证据生命周期记录存在：不是当前世界事实，也不进入认知帧。
    retractedFacts,
    retractionDiagnostics,
    // 人物认知边界：只记录被明确声明/采纳的感知与信念，不按"在场名单"自动派生。
    perceptions,
    beliefs,
    orphans,
    conflicts,
    diagnostics,
    learningDiagnostics,
  }
  return payload
}

/** 未知人物的认知条目不删，只标记：卡片可能只是暂未加载。 */
export function knowledgeFor(factPayload, cardIds) {
  const wanted = new Set(asArray(cardIds).map(String))
  const facts = asArray(factPayload && factPayload.facts)
  return facts.filter(fact => fact.knownBy.some(entry => wanted.has(entry.cardId)))
}
