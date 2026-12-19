/**
 * Stage 2 R2 §7.4：后台任务持久队列（background job store）。
 *
 * 定位与边界（先读再改）：
 * - 只服务“状态维护 / 证据整理 / 索引 / Fork 对账”类后台作业；不承载人物自主行动，
 *   没有固定轮次、事件、活动或关系触发器。模块内不注册任何 timer / interval / 自动入队逻辑：
 *   enqueue 只会把任务落成 pending，必须由外部 worker 显式 claim 才可能运行。
 * - 自动角色行动（autonomous-action、character-autonomy 等）在 enqueue 时直接拒绝。
 * - 队列只保存 payload / result 这类不透明 JSON；本模块不读写故事世界、人物卡、场景或作者状态。
 * - 任务绑定 story generation 与 Fork 切点 cutoffSeq。Fork 出的新 generation 绝不继承父代任务：
 *   reclaimAfterFork 采用“copy none”策略（理由见该函数注释），父代旧 worker 的完成结果不可能
 *   写入子分支：子队列没有旧 job id、generation guard 拒绝旧 job、save 的 revision CAS 拒绝旧 store。
 *
 * 状态机：
 *   pending --claim--> running --complete--> completed
 *   pending --claim--> running --fail(retryable, attempts<max)--> pending (nextRunAt=now+backoff)
 *   pending --claim--> running --fail(!retryable)--> failed
 *   pending --claim--> running --fail(retryable, attempts>=max)--> dead
 *   pending/running --cancel--> cancelled
 *   running(lease 过期) --recoverExpiredLeases--> pending | dead
 *   pending/running(旧 generation) --recoverExpiredLeases--> cancelled (superseded)
 * 终态（completed / failed / cancelled / dead）不可被晚到 complete/fail/heartbeat 改写。
 *
 * 持久化：
 * - 所有 mutator 都是纯函数式：不修改传入 store，返回 `{store, ...}`；调用方负责 saveJobStore。
 * - saveJobStore 用原子写（同目录临时文件 + fsync + rename），并以 revision 做 CAS：
 *   `expectedRevision` 缺省取 store.revision，磁盘当前 revision 必须相等，否则抛 E_REVISION_CONFLICT。
 *   成功写入的 revision = base + 1，且会把传入 store 的 revision/updatedAt 同步为成功值并清空 recovery。
 * - loadJobStore 对缺失 / 损坏 / 版本不支持 / 部分 job 损坏都不抛异常：返回空 store（或保留可解析 job）
 *   并带 `store.recovery` 诊断；corrupt 原文件会尽力备份为 `.stage2-jobs.json.corrupt`。
 * - 无任何模块级内存状态：进程重启后唯一事实来源是 `.stage2-jobs.json`。
 *
 * 租约（lease）即 fencing token：
 * - claim 时生成唯一 leaseToken（默认 crypto.randomUUID，可用 tokenFactory 注入确定性值），
 *   attempts 在 claim 时 +1，并记录 leaseExpiresAt = now + leaseMs。
 * - heartbeat 只在 running、令牌（及可选的 workerId）匹配、且 now < leaseExpiresAt 时延长租约
 *   （取 max(原到期, now + leaseMs)，绝不缩短）。
 * - complete / fail 只在 running、令牌匹配、且租约尚未过期时生效；租约过期后即使尚未被 recover，
 *   也一律拒绝（lease-expired），由 recoverExpiredLeases 接管重排或判 dead。
 * - 因此“取消后晚到完成”“租约回收后旧 worker 完成”“过期后完成”都会因状态/令牌/过期而不落盘。
 *
 * 重试与错误：
 * - attempts 在 claim 时已 +1；failJob 不再加。retryable=true 且 attempts < maxAttempts → pending，
 *   nextRunAt = now + min(backoffBaseMs * 2^(attempts-1), backoffMaxMs)，无抖动，保证测试确定性。
 * - retryable=false → failed（terminalReason='non-retryable'）；重试耗尽 → dead（'max-attempts'）；
 *   lease 过期且重试耗尽 → dead（'lease-expired'）；cancel 后不再重试。
 * - error 统一存 `{message, code, retryable, at}`；job.error 表示“最后一次失败信息”，成功完成时清空。
 *
 * 时间：所有入口的 `now` 均可显式传入（测试必须传），缺省 Date.now()。timeoutMs 仅作为 worker 预算
 * 记录在 job 上并在 claim 时生成 deadlineAt；队列强制力来自 lease（heartbeat / leaseExpiresAt），
 * jobDiagnostics 会把 running 且超过 deadlineAt 的任务列为 overdueRunning 供上层处理。
 */

import { randomUUID } from 'node:crypto'
import {
  closeSync,
  copyFileSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'

export const JOB_STORE_VERSION = 1
export const JOB_FILE = '.stage2-jobs.json'

/** job 状态枚举（终态：completed / failed / cancelled / dead）。 */
export const JOB_STATUS = Object.freeze({
  PENDING: 'pending',
  RUNNING: 'running',
  COMPLETED: 'completed',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
  DEAD: 'dead',
})

export const JOB_STATUSES = Object.freeze(Object.values(JOB_STATUS))

/** §7.4 推荐的后台维护作业种类；允许自定义维护类 type，但自主行动类会被拒绝。 */
export const JOB_TYPES = Object.freeze({
  STATE_REVIEW: 'state-review',
  EVIDENCE_EXTRACT: 'evidence-extract',
  PERSONA_KERNEL_REFRESH: 'persona-kernel-refresh',
  FORK_RECONCILE: 'fork-reconcile',
})

export const FORBIDDEN_JOB_TYPES = Object.freeze([
  'autonomous-action',
  'autonomous',
  'character-autonomy',
  'character-action',
  'proactive-action',
  'auto-action',
  'auto-turn',
  'auto-trigger',
  'presence-tick',
  'activity-trigger',
  'event-trigger',
  'turn-trigger',
  'round-trigger',
])

export const JOB_LEASE_MS = 60_000
export const JOB_MAX_ATTEMPTS = 3
export const JOB_TIMEOUT_MS = 30_000
export const JOB_BACKOFF_BASE_MS = 1_000
export const JOB_BACKOFF_MAX_MS = 30_000

const FORBIDDEN_JOB_TYPE_SET = new Set(FORBIDDEN_JOB_TYPES)
const TERMINAL_STATUSES = new Set([
  JOB_STATUS.COMPLETED,
  JOB_STATUS.FAILED,
  JOB_STATUS.CANCELLED,
  JOB_STATUS.DEAD,
])

/** 带稳定错误码的队列异常；`code` 用于调用方分支，不依赖 message 文本。 */
export class JobStoreError extends Error {
  constructor (code, message, details = null) {
    super(message)
    this.name = 'JobStoreError'
    this.code = code
    if (details && typeof details === 'object') Object.assign(this, details)
  }
}

// ---------------------------------------------------------------------------
// 基础校验与小工具
// ---------------------------------------------------------------------------

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function nowMs (value, name = 'now') {
  const at = value === undefined || value === null ? Date.now() : value
  if (typeof at !== 'number' || !Number.isFinite(at)) {
    throw new JobStoreError('E_INVALID_ARGUMENT', `${name} must be a finite epoch-ms number`)
  }
  return at
}

function validateGeneration (value, name = 'generation') {
  if (!Number.isInteger(value) || value < 0) {
    throw new JobStoreError('E_INVALID_GENERATION', `${name} must be a non-negative integer`)
  }
  return value
}

function normalizeOptionalId (value, name) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || value.trim() === '') {
    throw new JobStoreError('E_INVALID_ARGUMENT', `${name} must be a non-empty string or null`)
  }
  return value
}

function normalizeOptionalCutoff (value, name = 'cutoffSeq') {
  if (value === undefined || value === null) return null
  if (!Number.isInteger(value) || value < 0) {
    throw new JobStoreError('E_INVALID_CUTOFF', `${name} must be a non-negative integer or null`)
  }
  return value
}

function normalizeMaxAttempts (value) {
  const maxAttempts = value === undefined || value === null ? JOB_MAX_ATTEMPTS : value
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new JobStoreError('E_INVALID_MAX_ATTEMPTS', 'maxAttempts must be an integer >= 1')
  }
  return maxAttempts
}

function normalizeTimeout (value) {
  const timeoutMs = value === undefined || value === null ? JOB_TIMEOUT_MS : value
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new JobStoreError('E_INVALID_TIMEOUT', 'timeoutMs must be a positive finite number')
  }
  return timeoutMs
}

function normalizePriority (value) {
  const priority = value === undefined || value === null ? 0 : value
  if (typeof priority !== 'number' || !Number.isFinite(priority)) {
    throw new JobStoreError('E_INVALID_PRIORITY', 'priority must be a finite number')
  }
  return priority
}

function normalizeLeaseMs (value) {
  const leaseMs = value === undefined || value === null ? JOB_LEASE_MS : value
  if (typeof leaseMs !== 'number' || !Number.isFinite(leaseMs) || leaseMs <= 0) {
    throw new JobStoreError('E_INVALID_ARGUMENT', 'leaseMs must be a positive finite number')
  }
  return leaseMs
}

function normalizeLimit (value) {
  const limit = value === undefined || value === null ? 1 : value
  if (!Number.isInteger(limit) || limit < 1) {
    throw new JobStoreError('E_INVALID_ARGUMENT', 'limit must be a positive integer')
  }
  return limit
}

function normalizeBackoff ({ backoffBaseMs, backoffMaxMs }) {
  const base = backoffBaseMs === undefined || backoffBaseMs === null ? JOB_BACKOFF_BASE_MS : backoffBaseMs
  const max = backoffMaxMs === undefined || backoffMaxMs === null ? JOB_BACKOFF_MAX_MS : backoffMaxMs
  if (typeof base !== 'number' || !Number.isFinite(base) || base < 0) {
    throw new JobStoreError('E_INVALID_ARGUMENT', 'backoffBaseMs must be a non-negative finite number')
  }
  if (typeof max !== 'number' || !Number.isFinite(max) || max < 0) {
    throw new JobStoreError('E_INVALID_ARGUMENT', 'backoffMaxMs must be a non-negative finite number')
  }
  if (max < base) {
    throw new JobStoreError('E_INVALID_ARGUMENT', 'backoffMaxMs must be >= backoffBaseMs')
  }
  return { base, max }
}

function assertStoryDir (storyDir) {
  if (typeof storyDir !== 'string' || storyDir.trim() === '') {
    throw new JobStoreError('E_INVALID_ARGUMENT', 'storyDir must be a non-empty path string')
  }
}

function jobFilePath (storyDir) {
  return join(storyDir, JOB_FILE)
}

function requireJobId (jobId) {
  if (typeof jobId !== 'string' || jobId.trim() === '') {
    throw new JobStoreError('E_INVALID_ARGUMENT', 'jobId must be a non-empty string')
  }
  return jobId
}

function findJob (store, jobId) {
  return store.jobs.find(job => job && job.id === jobId) || null
}

function clearLease (job) {
  job.workerId = null
  job.leaseToken = null
  job.leaseAcquiredAt = null
  job.leaseExpiresAt = null
}

function generationMismatch (store, job) {
  const bound = store.generation ?? null
  return bound !== null && job.generation !== bound
}

function leaseMatches (job, workerId, leaseToken) {
  if (typeof leaseToken !== 'string' || leaseToken === '') return false
  if (job.leaseToken !== leaseToken) return false
  if (workerId !== undefined && workerId !== null) {
    if (typeof workerId !== 'string' || job.workerId !== workerId) return false
  }
  return true
}

function assertMaintenanceType (type) {
  const normalized = type.toLowerCase()
  if (FORBIDDEN_JOB_TYPE_SET.has(normalized) || normalized.startsWith('autonomous') || normalized.includes('autonomy')) {
    throw new JobStoreError(
      'E_FORBIDDEN_JOB_TYPE',
      `job type "${type}" is not a state-maintenance job; automatic character autonomy / fixed triggers are out of scope`,
      { type },
    )
  }
}

/** JSON 克隆并校验可序列化；undefined 归一为 null（与落盘后的读回值一致）。 */
function cloneJsonValue (value, label) {
  if (value === undefined) return null
  if (typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') {
    throw new JobStoreError('E_PAYLOAD_NOT_JSON', `${label} must be JSON-serializable`)
  }
  let text
  try {
    text = JSON.stringify(value)
  } catch (error) {
    throw new JobStoreError('E_PAYLOAD_NOT_JSON', `${label} must be JSON-serializable: ${error.message}`, { cause: error })
  }
  if (text === undefined) return null
  return JSON.parse(text)
}

function normalizeError (error, { retryable, now }) {
  let message = 'job failed'
  let code = null
  if (typeof error === 'string') {
    message = error || message
  } else if (error instanceof Error) {
    message = error.message || message
    if (typeof error.code === 'string') code = error.code
  } else if (isPlainObject(error)) {
    message = typeof error.message === 'string' && error.message !== '' ? error.message : JSON.stringify(error)
    if (typeof error.code === 'string') code = error.code
  } else if (error !== undefined && error !== null) {
    message = String(error)
  }
  return { message, code, retryable: retryable === true, at: now }
}

function normalizeStoredError (value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return { message: value, code: null, retryable: false, at: null }
  if (isPlainObject(value)) {
    return {
      message: typeof value.message === 'string' ? value.message : JSON.stringify(value),
      code: typeof value.code === 'string' ? value.code : null,
      retryable: value.retryable === true,
      at: Number.isFinite(value.at) ? value.at : null,
    }
  }
  return { message: String(value), code: null, retryable: false, at: null }
}

function makeJobId (store, { jobId, idFactory }) {
  const existingIds = new Set(store.jobs.map(job => job && job.id).filter(Boolean))
  if (jobId !== undefined && jobId !== null) {
    if (typeof jobId !== 'string' || jobId.trim() === '') {
      throw new JobStoreError('E_INVALID_ARGUMENT', 'jobId must be a non-empty string')
    }
    if (existingIds.has(jobId)) {
      throw new JobStoreError('E_DUPLICATE_JOB_ID', `job id "${jobId}" already exists in the job store`, { jobId })
    }
    return jobId
  }
  const factory = idFactory === undefined || idFactory === null ? () => `job-${randomUUID()}` : idFactory
  if (typeof factory !== 'function') {
    throw new JobStoreError('E_INVALID_ARGUMENT', 'idFactory must be a function')
  }
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = factory()
    if (typeof candidate !== 'string' || candidate.trim() === '') {
      throw new JobStoreError('E_INVALID_ARGUMENT', 'idFactory must return a non-empty string')
    }
    if (!existingIds.has(candidate)) return candidate
  }
  throw new JobStoreError('E_DUPLICATE_JOB_ID', 'idFactory did not produce a unique job id')
}

// ---------------------------------------------------------------------------
// store 形状
// ---------------------------------------------------------------------------

function assertStore (store) {
  if (!isPlainObject(store)) {
    throw new JobStoreError('E_INVALID_STORE', 'job store must be a plain object')
  }
  if (store.version !== JOB_STORE_VERSION) {
    throw new JobStoreError('E_INVALID_STORE', `unsupported job store version: ${String(store.version)}`)
  }
  if (!Array.isArray(store.jobs)) {
    throw new JobStoreError('E_INVALID_STORE', 'job store jobs must be an array')
  }
  if (!Number.isInteger(store.revision) || store.revision < 0) {
    throw new JobStoreError('E_INVALID_STORE', 'job store revision must be a non-negative integer')
  }
  if (store.generation !== null && store.generation !== undefined && !(Number.isInteger(store.generation) && store.generation >= 0)) {
    throw new JobStoreError('E_INVALID_STORE', 'job store generation must be a non-negative integer or null')
  }
}

function cloneStore (store) {
  let copy
  try {
    copy = structuredClone(store)
  } catch (error) {
    throw new JobStoreError('E_INVALID_STORE', `job store is not cloneable: ${error.message}`, { cause: error })
  }
  if (copy.generation === undefined) copy.generation = null
  if (copy.recovery === undefined) copy.recovery = null
  if (copy.lastReclaim === undefined) copy.lastReclaim = null
  return copy
}

/** 新建空 store。generation 缺省为 null（未绑定），首次 enqueue / reclaim 时绑定。 */
export function emptyJobStore ({ storyId = null, generation = null, branchId = null, now = null } = {}) {
  const normalizedStoryId = normalizeOptionalId(storyId, 'storyId')
  const normalizedBranchId = normalizeOptionalId(branchId, 'branchId')
  let normalizedGeneration = null
  if (generation !== null && generation !== undefined) {
    normalizedGeneration = validateGeneration(generation, 'generation')
  }
  let createdAt = null
  if (now !== null && now !== undefined) createdAt = nowMs(now)
  return {
    version: JOB_STORE_VERSION,
    storyId: normalizedStoryId,
    branchId: normalizedBranchId,
    generation: normalizedGeneration,
    revision: 0,
    createdAt,
    updatedAt: createdAt,
    jobs: [],
    recovery: null,
    lastReclaim: null,
  }
}

// ---------------------------------------------------------------------------
// 落盘：原子写 + CAS
// ---------------------------------------------------------------------------

const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4))

function sleepSync (ms) {
  Atomics.wait(SLEEP_CELL, 0, 0, ms)
}

function backupCorruptFile (file) {
  const backupFile = `${file}.corrupt`
  try {
    copyFileSync(file, backupFile)
    return { backupFile, backupError: null }
  } catch (error) {
    return { backupFile: null, backupError: `${error.code ?? 'COPY_FAILED'}: ${error.message}` }
  }
}

function writeFileAtomic (file, text) {
  const dir = dirname(file)
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
  let fd = null
  try {
    mkdirSync(dir, { recursive: true })
    fd = openSync(tmp, 'wx')
    writeFileSync(fd, text, 'utf8')
    fsyncSync(fd)
    closeSync(fd)
    fd = null
    let renameError = null
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        renameSync(tmp, file)
        renameError = null
        break
      } catch (error) {
        renameError = error
        const retryable = error && ['EPERM', 'EBUSY', 'EACCES'].includes(error.code)
        if (!retryable || attempt === 5) break
        sleepSync(10 * 2 ** attempt)
      }
    }
    if (renameError) throw renameError
    if (process.platform !== 'win32') {
      try {
        const dirFd = openSync(dir, 'r')
        try {
          fsyncSync(dirFd)
        } finally {
          closeSync(dirFd)
        }
      } catch {
        // 目录 fsync 是 best-effort；失败不影响文件已 rename 的事实。
      }
    }
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // ignore
      }
    }
    try {
      rmSync(tmp, { force: true })
    } catch {
      // ignore
    }
    throw new JobStoreError('E_WRITE_FAILED', `failed to atomically write ${file}: ${error.message}`, {
      cause: error,
      fsCode: error && error.code ? error.code : null,
    })
  }
}

/** 读取原始文件并做最小结构判定；永不因文件损坏抛异常。 */
function readStoredFile (file) {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return { kind: 'missing' }
    return { kind: 'unreadable', error }
  }
  let raw
  try {
    raw = JSON.parse(text)
  } catch (error) {
    return { kind: 'invalid-json', error }
  }
  if (!isPlainObject(raw)) return { kind: 'invalid-shape', detail: 'top-level JSON value must be an object' }
  return { kind: 'parsed', raw }
}

/**
 * 读取磁盘上的 revision 供 CAS 使用。
 * - 缺失：revision 0
 * - 损坏 / 无 version / version 非整数 / v1 但 revision 或 jobs 非法：revision 0 且 corrupt=true
 * - 未来版本：返回其 revision（若可解析，否则 0）与 version，由 saveJobStore 决定是否允许覆盖
 */
function readCurrentRevision (file) {
  const read = readStoredFile(file)
  if (read.kind === 'missing') return { exists: false, revision: 0, corrupt: false }
  if (read.kind === 'unreadable') {
    throw new JobStoreError('E_READ_FAILED', `cannot read job store ${file}: ${read.error.code ?? read.error.message}`, {
      cause: read.error,
    })
  }
  if (read.kind === 'invalid-json' || read.kind === 'invalid-shape') {
    return { exists: true, revision: 0, corrupt: true }
  }
  const raw = read.raw
  if (!Number.isInteger(raw.version)) return { exists: true, revision: 0, corrupt: true }
  if (raw.version !== JOB_STORE_VERSION) {
    return {
      exists: true,
      revision: Number.isInteger(raw.revision) && raw.revision >= 0 ? raw.revision : 0,
      corrupt: false,
      version: raw.version,
      generation: undefined,
    }
  }
  if (!Number.isInteger(raw.revision) || raw.revision < 0 || !Array.isArray(raw.jobs)) {
    return { exists: true, revision: 0, corrupt: true, version: raw.version, generation: undefined }
  }
  return {
    exists: true,
    revision: raw.revision,
    corrupt: false,
    version: raw.version,
    generation: Number.isInteger(raw.generation) && raw.generation >= 0 ? raw.generation : null,
  }
}

function emptyWithRecovery (recovery) {
  const store = emptyJobStore()
  store.recovery = recovery
  return store
}

function corruptEmptyStore (file, { at, detail }) {
  const backup = backupCorruptFile(file)
  return emptyWithRecovery({
    reason: 'corrupt',
    missing: false,
    corrupt: true,
    at,
    detail,
    backupFile: backup.backupFile,
    backupError: backup.backupError,
  })
}

/**
 * 读取 story 的 job store。
 *
 * 返回值恒为 store 对象：
 * - 正常文件：`store.recovery === null`。
 * - 文件缺失：空 store，`recovery = {reason:'missing', missing:true, corrupt:false, ...}`。
 * - 读取失败（非 ENOENT）：空 store，`recovery.reason = 'unreadable'`。
 * - JSON/结构损坏：空 store，`recovery = {reason:'corrupt', corrupt:true, backupFile, ...}`；
 *   原文件尽力备份到 `.stage2-jobs.json.corrupt`。
 * - version 非 1：空 store，`recovery.reason = 'unsupported-version'`（不备份、不覆盖；
 *   saveJobStore 在未显式给 expectedRevision 时也会拒绝覆盖未来版本文件）。
 * - version 1 但部分 job 项无效/重复：保留有效 job，`recovery.reason = 'partial'`，corrupt=true，
 *   备份原文件，并在 recovery.droppedJobs 中列出被丢弃项。
 *
 * 不抛文件相关异常；只有 storyDir 非字符串这种调用错误才抛 E_INVALID_ARGUMENT。
 */
export function loadJobStore (storyDir, { now } = {}) {
  assertStoryDir(storyDir)
  const at = nowMs(now)
  const file = jobFilePath(storyDir)
  const read = readStoredFile(file)
  if (read.kind === 'missing') {
    return emptyWithRecovery({
      reason: 'missing',
      missing: true,
      corrupt: false,
      at,
      detail: `${JOB_FILE} does not exist; returning an empty job store`,
    })
  }
  if (read.kind === 'unreadable') {
    return emptyWithRecovery({
      reason: 'unreadable',
      missing: false,
      corrupt: false,
      at,
      detail: `cannot read ${JOB_FILE}: ${read.error.code ?? read.error.message}`,
    })
  }
  if (read.kind === 'invalid-json') {
    return corruptEmptyStore(file, { at, detail: `invalid JSON in ${JOB_FILE}: ${read.error.message}` })
  }
  if (read.kind === 'invalid-shape') {
    return corruptEmptyStore(file, { at, detail: `${JOB_FILE}: ${read.detail}` })
  }
  const raw = read.raw
  if (!Number.isInteger(raw.version)) {
    return corruptEmptyStore(file, { at, detail: `${JOB_FILE}: missing or invalid version` })
  }
  if (raw.version !== JOB_STORE_VERSION) {
    return emptyWithRecovery({
      reason: 'unsupported-version',
      missing: false,
      corrupt: false,
      at,
      detail: `unsupported job store version ${raw.version}; expected ${JOB_STORE_VERSION}`,
      unsupportedVersion: raw.version,
      fileRevision: Number.isInteger(raw.revision) && raw.revision >= 0 ? raw.revision : null,
    })
  }
  if (!Number.isInteger(raw.revision) || raw.revision < 0) {
    return corruptEmptyStore(file, { at, detail: `${JOB_FILE}: missing or invalid revision` })
  }
  if (!Array.isArray(raw.jobs)) {
    return corruptEmptyStore(file, { at, detail: `${JOB_FILE}: jobs must be an array` })
  }
  if (raw.generation !== null && raw.generation !== undefined && !(Number.isInteger(raw.generation) && raw.generation >= 0)) {
    return corruptEmptyStore(file, { at, detail: `${JOB_FILE}: invalid generation` })
  }

  const storyId = typeof raw.storyId === 'string' && raw.storyId.trim() !== '' ? raw.storyId : null
  const branchId = typeof raw.branchId === 'string' && raw.branchId.trim() !== '' ? raw.branchId : null
  const declaredGeneration = Number.isInteger(raw.generation) && raw.generation >= 0 ? raw.generation : null
  const fallback = { storyId, branchId, generation: declaredGeneration }
  const jobs = []
  const droppedJobs = []
  const seenIds = new Set()
  const seenKeys = new Set()
  raw.jobs.forEach((entry, index) => {
    const job = normalizeStoredJob(entry, fallback)
    let reason = null
    if (!job) reason = 'invalid-job'
    else if (seenIds.has(job.id)) reason = 'duplicate-id'
    else if (seenKeys.has(job.idempotencyKey)) reason = 'duplicate-idempotency-key'
    if (reason) {
      droppedJobs.push({
        index,
        id: isPlainObject(entry) && typeof entry.id === 'string' ? entry.id : null,
        reason,
      })
      return
    }
    seenIds.add(job.id)
    seenKeys.add(job.idempotencyKey)
    jobs.push(job)
  })

  let generation = declaredGeneration
  if (generation === null && jobs.length > 0) {
    const jobGenerations = new Set(jobs.map(job => job.generation))
    if (jobGenerations.size === 1) generation = [...jobGenerations][0]
  }

  const createdAt = Number.isFinite(raw.createdAt) ? raw.createdAt : null
  const updatedAt = Number.isFinite(raw.updatedAt) ? raw.updatedAt : null
  const store = {
    version: JOB_STORE_VERSION,
    storyId,
    branchId,
    generation,
    revision: raw.revision,
    createdAt,
    updatedAt,
    jobs,
    recovery: null,
    lastReclaim: isPlainObject(raw.lastReclaim) ? raw.lastReclaim : null,
  }
  if (droppedJobs.length > 0) {
    const backup = backupCorruptFile(file)
    store.recovery = {
      reason: 'partial',
      missing: false,
      corrupt: true,
      at,
      detail: `dropped ${droppedJobs.length} invalid job entr${droppedJobs.length === 1 ? 'y' : 'ies'} from ${JOB_FILE}`,
      droppedJobs,
      backupFile: backup.backupFile,
      backupError: backup.backupError,
    }
  }
  return store
}

/**
 * 将单个落盘 job 归一化；关键字段（id/type/key/status/generation）非法时返回 null（由 load 丢弃并标记 partial）。
 * running job 必须有完整租约（workerId/leaseToken/leaseExpiresAt/attempts>=1），否则视为损坏项。
 */
function normalizeStoredJob (raw, fallback) {
  if (!isPlainObject(raw)) return null
  if (typeof raw.id !== 'string' || raw.id.trim() === '') return null
  if (typeof raw.type !== 'string' || raw.type.trim() === '') return null
  if (typeof raw.idempotencyKey !== 'string' || raw.idempotencyKey.trim() === '') return null
  if (!JOB_STATUSES.includes(raw.status)) return null
  let generation = raw.generation
  if (generation === undefined || generation === null) generation = fallback.generation
  if (!Number.isInteger(generation) || generation < 0) return null

  const status = raw.status
  const maxAttempts = Number.isInteger(raw.maxAttempts) && raw.maxAttempts >= 1 ? raw.maxAttempts : JOB_MAX_ATTEMPTS
  let attempts = Number.isInteger(raw.attempts) && raw.attempts >= 0 ? raw.attempts : 0
  const timeoutMs = typeof raw.timeoutMs === 'number' && Number.isFinite(raw.timeoutMs) && raw.timeoutMs > 0
    ? raw.timeoutMs
    : JOB_TIMEOUT_MS
  const priority = typeof raw.priority === 'number' && Number.isFinite(raw.priority) ? raw.priority : 0
  const createdAt = Number.isFinite(raw.createdAt) ? raw.createdAt : 0
  const updatedAt = Number.isFinite(raw.updatedAt) ? raw.updatedAt : createdAt
  const queuedAt = Number.isFinite(raw.queuedAt) ? raw.queuedAt : createdAt
  const payload = raw.payload === undefined ? null : raw.payload
  const cutoffSeq = Number.isInteger(raw.cutoffSeq) && raw.cutoffSeq >= 0 ? raw.cutoffSeq : null

  let workerId = typeof raw.workerId === 'string' && raw.workerId !== '' ? raw.workerId : null
  let leaseToken = typeof raw.leaseToken === 'string' && raw.leaseToken !== '' ? raw.leaseToken : null
  let leaseAcquiredAt = Number.isFinite(raw.leaseAcquiredAt) ? raw.leaseAcquiredAt : null
  let leaseExpiresAt = Number.isFinite(raw.leaseExpiresAt) ? raw.leaseExpiresAt : null
  let startedAt = Number.isFinite(raw.startedAt) ? raw.startedAt : leaseAcquiredAt
  const deadlineAt = Number.isFinite(raw.deadlineAt) ? raw.deadlineAt : null
  let finishedAt = Number.isFinite(raw.finishedAt) ? raw.finishedAt : null
  let result = raw.result === undefined ? null : raw.result
  let error = normalizeStoredError(raw.error)
  const terminalReason = typeof raw.terminalReason === 'string' ? raw.terminalReason : null
  const cancelReason = typeof raw.cancelReason === 'string' ? raw.cancelReason : null
  const supersededBy = Number.isInteger(raw.supersededBy) ? raw.supersededBy : null
  let nextRunAt = Number.isFinite(raw.nextRunAt) ? raw.nextRunAt : null

  if (status === JOB_STATUS.RUNNING) {
    if (workerId === null || leaseToken === null || leaseExpiresAt === null || attempts < 1) return null
    if (leaseAcquiredAt === null) leaseAcquiredAt = startedAt ?? updatedAt
    if (startedAt === null) startedAt = leaseAcquiredAt
    nextRunAt = null
    finishedAt = null
    if (result === undefined) result = null
  } else {
    workerId = null
    leaseToken = null
    leaseAcquiredAt = null
    leaseExpiresAt = null
    if (status === JOB_STATUS.PENDING) {
      if (nextRunAt === null) nextRunAt = createdAt
      finishedAt = null
    } else {
      nextRunAt = null
      if (status !== JOB_STATUS.COMPLETED) {
        result = null
      } else {
        error = null
      }
    }
  }

  return {
    id: raw.id,
    type: raw.type.trim(),
    idempotencyKey: raw.idempotencyKey,
    payload,
    storyId: typeof raw.storyId === 'string' && raw.storyId !== '' ? raw.storyId : fallback.storyId,
    branchId: typeof raw.branchId === 'string' && raw.branchId !== '' ? raw.branchId : fallback.branchId,
    generation,
    cutoffSeq,
    status,
    priority,
    createdAt,
    updatedAt,
    queuedAt,
    nextRunAt,
    attempts,
    maxAttempts,
    timeoutMs,
    workerId,
    leaseToken,
    leaseAcquiredAt,
    leaseExpiresAt,
    startedAt,
    deadlineAt,
    finishedAt,
    result,
    error,
    terminalReason,
    cancelReason,
    supersededBy,
  }
}

function assertPersistable (store) {
  if (!Array.isArray(store.jobs)) {
    throw new JobStoreError('E_INVALID_STORE', 'job store jobs must be an array')
  }
  const bound = store.generation ?? null
  if (bound === null && store.jobs.length > 0) {
    throw new JobStoreError('E_INVALID_STORE', 'cannot persist jobs while the store generation is unbound')
  }
  const ids = new Set()
  const keys = new Set()
  for (const job of store.jobs) {
    if (!isPlainObject(job)) {
      throw new JobStoreError('E_INVALID_STORE', 'job entries must be objects')
    }
    if (typeof job.id !== 'string' || job.id.trim() === '') {
      throw new JobStoreError('E_INVALID_STORE', 'every job needs a non-empty string id')
    }
    if (ids.has(job.id)) {
      throw new JobStoreError('E_INVALID_STORE', `duplicate job id in store: ${job.id}`, { jobId: job.id })
    }
    ids.add(job.id)
    if (typeof job.idempotencyKey !== 'string' || job.idempotencyKey.trim() === '') {
      throw new JobStoreError('E_INVALID_STORE', `job ${job.id} needs a non-empty idempotencyKey`, { jobId: job.id })
    }
    if (keys.has(job.idempotencyKey)) {
      throw new JobStoreError('E_INVALID_STORE', `duplicate idempotencyKey in store: ${job.idempotencyKey}`, {
        jobId: job.id,
        idempotencyKey: job.idempotencyKey,
      })
    }
    keys.add(job.idempotencyKey)
    if (!JOB_STATUSES.includes(job.status)) {
      throw new JobStoreError('E_INVALID_STORE', `job ${job.id} has invalid status: ${String(job.status)}`, { jobId: job.id })
    }
    if (!Number.isInteger(job.generation) || job.generation < 0) {
      throw new JobStoreError('E_INVALID_STORE', `job ${job.id} has invalid generation`, { jobId: job.id })
    }
    if (bound !== null && job.generation !== bound && (job.status === JOB_STATUS.PENDING || job.status === JOB_STATUS.RUNNING)) {
      throw new JobStoreError(
        'E_INVALID_STORE',
        `cannot persist active job ${job.id} of generation ${job.generation} inside store generation ${bound}`,
        { jobId: job.id, jobGeneration: job.generation, storeGeneration: bound },
      )
    }
    if (job.status === JOB_STATUS.RUNNING) {
      if (typeof job.workerId !== 'string' || job.workerId === '' || typeof job.leaseToken !== 'string' || job.leaseToken === '' || !Number.isFinite(job.leaseExpiresAt)) {
        throw new JobStoreError('E_INVALID_STORE', `running job ${job.id} is missing a complete lease`, { jobId: job.id })
      }
    }
  }
}

/**
 * 原子保存 job store，并以 revision 做 CAS。
 *
 * - base = expectedRevision（显式给出时）否则 store.revision；
 * - 磁盘当前 revision 必须等于 base，否则抛 `E_REVISION_CONFLICT`（含 expectedRevision / actualRevision）；
 * - 成功时写入 revision = base + 1，`createdAt` 首次落盘时固定、`updatedAt = now`；
 * - 传入的 store 会被同步为已落盘状态（revision/createdAt/updatedAt，recovery 清空）并作为返回值返回，
 *   因此 `store = saveJobStore(dir, store, {expectedRevision})` 与忽略返回值两种写法都能继续正确 CAS；
 * - 写入前校验：job id / idempotencyKey 唯一、活跃 job 的 generation 必须等于 store.generation
 *   （终态旧 generation 记录可作为审计墓碑保留）；不通过抛 `E_INVALID_STORE`，磁盘不变；
 * - 磁盘为损坏文件、且 base === 0 时允许覆盖（覆盖前尽力备份 `.corrupt`）；未来版本文件只有显式
 *   expectedRevision 命中时才允许覆盖；读取磁盘失败抛 `E_READ_FAILED`；写入失败抛 `E_WRITE_FAILED`。
 * - `recovery` 是 load 期诊断，不会写入磁盘。
 */
export function saveJobStore (storyDir, store, { expectedRevision, now } = {}) {
  assertStoryDir(storyDir)
  assertStore(store)
  assertPersistable(store)
  const at = nowMs(now)
  const hasExpected = expectedRevision !== undefined && expectedRevision !== null
  if (hasExpected && (!Number.isInteger(expectedRevision) || expectedRevision < 0)) {
    throw new JobStoreError('E_INVALID_ARGUMENT', 'expectedRevision must be a non-negative integer')
  }
  const base = hasExpected ? expectedRevision : store.revision
  const file = jobFilePath(storyDir)
  const current = readCurrentRevision(file)

  if (current.exists && current.version !== undefined && current.version !== JOB_STORE_VERSION && !hasExpected) {
    throw new JobStoreError(
      'E_REVISION_CONFLICT',
      `on-disk job store uses unsupported version ${current.version}; pass expectedRevision explicitly to overwrite it`,
      {
        expectedRevision: base,
        actualRevision: current.revision,
        exists: true,
        corrupt: false,
        unsupportedVersion: current.version,
        storyDir,
      },
    )
  }
  // 代际护栏：旧 generation 的 store 永远不能覆盖磁盘上更新 generation 的 store（即使显式给了 expectedRevision）。
  // 这是 Fork 的硬边界：父代 worker 无论持有多旧的 revision，都不能把父代状态/完成结果写进子分支文件。
  // 合法的原地 Fork（新 generation 覆盖旧文件）是“前进代际”，需显式 expectedRevision 命中旧 revision。
  if (current.exists && !current.corrupt && current.version === JOB_STORE_VERSION) {
    const currentGeneration = current.generation ?? null
    const storeGeneration = store.generation ?? null
    if (storeGeneration === null && currentGeneration !== null && !hasExpected) {
      throw new JobStoreError(
        'E_GENERATION_MISMATCH',
        `on-disk job store belongs to generation ${currentGeneration}; an unbound store cannot overwrite it without an explicit expectedRevision`,
        {
          actualGeneration: currentGeneration,
          storeGeneration: null,
          actualRevision: current.revision,
          expectedRevision: base,
          storyDir,
        },
      )
    }
    if (storeGeneration !== null && currentGeneration !== null && storeGeneration < currentGeneration) {
      throw new JobStoreError(
        'E_GENERATION_MISMATCH',
        `on-disk job store belongs to generation ${currentGeneration}; refusing to overwrite it with an older-generation store (generation ${storeGeneration})`,
        {
          actualGeneration: currentGeneration,
          storeGeneration,
          actualRevision: current.revision,
          expectedRevision: base,
          storyDir,
        },
      )
    }
  }
  if (current.revision !== base) {
    throw new JobStoreError(
      'E_REVISION_CONFLICT',
      `job store revision conflict: expected ${base}, found ${current.revision}${current.corrupt ? ' (corrupt on-disk file)' : ''}`,
      {
        expectedRevision: base,
        actualRevision: current.revision,
        exists: current.exists,
        corrupt: Boolean(current.corrupt),
        unsupportedVersion: current.version,
        storyDir,
      },
    )
  }

  const revision = base + 1
  const createdAt = Number.isFinite(store.createdAt) ? store.createdAt : at
  const persisted = {
    version: JOB_STORE_VERSION,
    storyId: typeof store.storyId === 'string' && store.storyId.trim() !== '' ? store.storyId : null,
    branchId: typeof store.branchId === 'string' && store.branchId.trim() !== '' ? store.branchId : null,
    generation: store.generation ?? null,
    revision,
    createdAt,
    updatedAt: at,
    jobs: store.jobs,
    lastReclaim: isPlainObject(store.lastReclaim) ? store.lastReclaim : null,
  }

  let text
  try {
    text = `${JSON.stringify(persisted, null, 2)}\n`
  } catch (error) {
    throw new JobStoreError('E_INVALID_STORE', `job store is not JSON-serializable: ${error.message}`, { cause: error })
  }

  // 覆盖损坏文件前再尽力留一份原始字节（load 时通常已备份；这里覆盖 load→save 之间未落盘的情况）。
  if (current.exists && current.corrupt) backupCorruptFile(file)

  writeFileAtomic(file, text)

  store.revision = revision
  store.createdAt = createdAt
  store.updatedAt = at
  store.recovery = null
  return store
}

// ---------------------------------------------------------------------------
// 入队与领取
// ---------------------------------------------------------------------------

/**
 * 入队一个后台维护任务。
 *
 * - `generation` 必填；store 已绑定 generation 时必须一致，未绑定时绑定为该值。
 * - `idempotencyKey` 在单个 store 内终身唯一（含终态 job）：命中即返回既有 job（created:false），
 *   不比较 payload、不重复入队、不重置状态；只有 Fork reclaim 后的新 store 才有新的 key 空间。
 * - payload 是 JSON 克隆后的不透明数据；默认 null。cutoffSeq 缺省 null。
 * - 返回 `{store, job, created}`；未创建时 store 为原引用且未被修改。
 */
export function enqueueJob (store, {
  type,
  idempotencyKey,
  payload,
  generation,
  cutoffSeq,
  maxAttempts,
  timeoutMs,
  now,
  priority,
  jobId,
  idFactory,
} = {}) {
  assertStore(store)
  const at = nowMs(now)
  if (typeof type !== 'string' || type.trim() === '') {
    throw new JobStoreError('E_INVALID_JOB_TYPE', 'type must be a non-empty string')
  }
  const normalizedType = type.trim()
  assertMaintenanceType(normalizedType)
  if (typeof idempotencyKey !== 'string' || idempotencyKey.trim() === '') {
    throw new JobStoreError('E_IDEMPOTENCY_KEY_REQUIRED', 'idempotencyKey must be a non-empty string')
  }
  if (generation === undefined || generation === null) {
    throw new JobStoreError('E_GENERATION_REQUIRED', 'generation is required to enqueue a background job')
  }
  const gen = validateGeneration(generation, 'generation')
  const bound = store.generation ?? null
  if (bound !== null && bound !== gen) {
    throw new JobStoreError(
      'E_GENERATION_MISMATCH',
      `job store is bound to generation ${bound}; refusing to enqueue a job for generation ${gen}`,
      { storeGeneration: bound, generation: gen },
    )
  }
  const cutoff = normalizeOptionalCutoff(cutoffSeq, 'cutoffSeq')
  const maxAttemptsValue = normalizeMaxAttempts(maxAttempts)
  const timeoutValue = normalizeTimeout(timeoutMs)
  const priorityValue = normalizePriority(priority)

  const existing = store.jobs.find(job => job && job.idempotencyKey === idempotencyKey)
  if (existing) {
    if (existing.generation !== gen) {
      throw new JobStoreError(
        'E_GENERATION_MISMATCH',
        `idempotencyKey "${idempotencyKey}" already belongs to generation ${existing.generation}; refusing generation ${gen}`,
        { storeGeneration: bound, generation: gen, existingGeneration: existing.generation },
      )
    }
    return { store, job: existing, created: false }
  }

  const payloadClone = cloneJsonValue(payload, 'payload')
  const id = makeJobId(store, { jobId, idFactory })
  const next = cloneStore(store)
  next.generation = gen
  const job = {
    id,
    type: normalizedType,
    idempotencyKey,
    payload: payloadClone,
    storyId: next.storyId ?? null,
    branchId: next.branchId ?? null,
    generation: gen,
    cutoffSeq: cutoff,
    status: JOB_STATUS.PENDING,
    priority: priorityValue,
    createdAt: at,
    updatedAt: at,
    queuedAt: at,
    nextRunAt: at,
    attempts: 0,
    maxAttempts: maxAttemptsValue,
    timeoutMs: timeoutValue,
    workerId: null,
    leaseToken: null,
    leaseAcquiredAt: null,
    leaseExpiresAt: null,
    startedAt: null,
    deadlineAt: null,
    finishedAt: null,
    result: null,
    error: null,
    terminalReason: null,
    cancelReason: null,
    supersededBy: null,
  }
  next.jobs.push(job)
  next.updatedAt = at
  return { store: next, job, created: true }
}

function compareClaimCandidates (a, b) {
  const prioA = Number.isFinite(a.job.priority) ? a.job.priority : 0
  const prioB = Number.isFinite(b.job.priority) ? b.job.priority : 0
  if (prioA !== prioB) return prioB - prioA // 数值越大越先领取
  const dueA = Number.isFinite(a.job.nextRunAt) ? a.job.nextRunAt : (Number.isFinite(a.job.createdAt) ? a.job.createdAt : 0)
  const dueB = Number.isFinite(b.job.nextRunAt) ? b.job.nextRunAt : (Number.isFinite(b.job.createdAt) ? b.job.createdAt : 0)
  if (dueA !== dueB) return dueA - dueB
  const createdA = Number.isFinite(a.job.createdAt) ? a.job.createdAt : 0
  const createdB = Number.isFinite(b.job.createdAt) ? b.job.createdAt : 0
  if (createdA !== createdB) return createdA - createdB
  return a.index - b.index
}

/**
 * 领取到期的 pending 任务（包含退避到期的重试任务；不自动回收过期 running）。
 *
 * - 只匹配 `generation === effective`，effective = 传入 generation（若有）否则 store.generation；
 *   generation 与 store 绑定不一致时安全地返回空列表（不抛错、不修改 store）。
 * - 到期条件：nextRunAt <= now（nextRunAt 缺失视为立即到期）。
 * - 排序：priority 数值降序 → nextRunAt/createdAt 升序 → createdAt 升序 → 入队顺序。
 * - 每次领取：status=running、workerId、leaseToken（默认 randomUUID；tokenFactory 可注入）、
 *   leaseAcquiredAt=now、leaseExpiresAt=now+leaseMs（不短于 timeoutMs 由调用方保证）、attempts+1、
 *   startedAt=now、deadlineAt=now+timeoutMs、nextRunAt=null。
 * - 租约令牌在“当前所有 running job + 本次领取”中必须唯一；tokenFactory 必须每次产出新令牌。
 * - 返回 `{store, jobs}`；无任务时返回原 store 引用与空数组。
 */
export function claimJobs (store, {
  workerId,
  now,
  leaseMs,
  limit,
  generation,
  types = null,
  tokenFactory,
} = {}) {
  assertStore(store)
  const at = nowMs(now)
  if (typeof workerId !== 'string' || workerId.trim() === '') {
    throw new JobStoreError('E_INVALID_ARGUMENT', 'workerId must be a non-empty string')
  }
  const lease = normalizeLeaseMs(leaseMs)
  const maxClaims = normalizeLimit(limit)
  if (tokenFactory !== undefined && tokenFactory !== null && typeof tokenFactory !== 'function') {
    throw new JobStoreError('E_INVALID_ARGUMENT', 'tokenFactory must be a function')
  }
  const bound = store.generation ?? null
  let effective = bound
  if (generation !== undefined && generation !== null) {
    effective = validateGeneration(generation, 'generation')
  }
  if (effective === null) return { store, jobs: [] }
  if (bound !== null && effective !== bound) return { store, jobs: [] }
  const allowedTypes = types === null || types === undefined
    ? null
    : new Set((Array.isArray(types) ? types : [types]).filter(type => typeof type === 'string' && type !== ''))

  const candidates = []
  store.jobs.forEach((job, index) => {
    if (!job || job.status !== JOB_STATUS.PENDING) return
    if (job.generation !== effective) return
    if (allowedTypes && !allowedTypes.has(job.type)) return
    const due = job.nextRunAt === null || job.nextRunAt === undefined || (Number.isFinite(job.nextRunAt) && job.nextRunAt <= at)
    if (!due) return
    candidates.push({ job, index })
  })
  if (candidates.length === 0) return { store, jobs: [] }
  candidates.sort(compareClaimCandidates)
  const selected = candidates.slice(0, maxClaims)

  const next = cloneStore(store)
  const usedTokens = new Set(
    next.jobs
      .filter(job => job && job.status === JOB_STATUS.RUNNING && typeof job.leaseToken === 'string' && job.leaseToken !== '')
      .map(job => job.leaseToken),
  )
  const makeToken = typeof tokenFactory === 'function' ? tokenFactory : () => randomUUID()
  const claimed = []
  for (const { index } of selected) {
    const target = next.jobs[index]
    let token = null
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const candidate = makeToken(target)
      if (typeof candidate !== 'string' || candidate.trim() === '') {
        throw new JobStoreError('E_INVALID_ARGUMENT', 'tokenFactory must return a non-empty string')
      }
      if (!usedTokens.has(candidate)) {
        token = candidate
        break
      }
    }
    if (token === null) {
      throw new JobStoreError('E_DUPLICATE_LEASE_TOKEN', 'tokenFactory did not produce a unique lease token')
    }
    usedTokens.add(token)
    target.status = JOB_STATUS.RUNNING
    target.workerId = workerId
    target.leaseToken = token
    target.leaseAcquiredAt = at
    target.leaseExpiresAt = at + lease
    target.attempts = (Number.isInteger(target.attempts) ? target.attempts : 0) + 1
    target.startedAt = at
    target.deadlineAt = at + target.timeoutMs
    target.nextRunAt = null
    target.finishedAt = null
    target.updatedAt = at
    claimed.push(target)
  }
  next.updatedAt = at
  return { store: next, jobs: claimed }
}

/**
 * 续租：仅当 job 为 running、租约令牌（以及传入的 workerId，若有）匹配且 now < leaseExpiresAt 时生效。
 * 新到期 = max(当前 leaseExpiresAt, now + leaseMs)，不会缩短。已过期、已取消、已完成、pending 均拒绝。
 * 返回 `{store, applied, job?, error?}`；错误码：not-found / cancelled / not-running /
 * generation-mismatch / lease-mismatch / lease-expired。
 */
export function heartbeatJob (store, { jobId, workerId, leaseToken, now, leaseMs } = {}) {
  assertStore(store)
  requireJobId(jobId)
  const at = nowMs(now)
  const lease = normalizeLeaseMs(leaseMs)
  const job = findJob(store, jobId)
  if (!job) return { store, applied: false, job: null, error: 'not-found' }
  if (job.status === JOB_STATUS.CANCELLED) return { store, applied: false, job, error: 'cancelled' }
  if (job.status !== JOB_STATUS.RUNNING) return { store, applied: false, job, error: 'not-running' }
  if (generationMismatch(store, job)) return { store, applied: false, job, error: 'generation-mismatch' }
  if (!leaseMatches(job, workerId, leaseToken)) return { store, applied: false, job, error: 'lease-mismatch' }
  if (!Number.isFinite(job.leaseExpiresAt) || at >= job.leaseExpiresAt) {
    return { store, applied: false, job, error: 'lease-expired' }
  }
  // 超时边界：deadlineAt 表示本次尝试的绝对截止时间；到点后不得再续租或续命。
  if (Number.isFinite(job.deadlineAt) && at >= job.deadlineAt) {
    return { store, applied: false, job, error: 'deadline-exceeded' }
  }
  const next = cloneStore(store)
  const target = findJob(next, jobId)
  target.leaseExpiresAt = Math.max(job.leaseExpiresAt, at + lease)
  target.updatedAt = at
  next.updatedAt = at
  return { store: next, applied: true, job: target }
}

/** 终态/租约拒绝原因；返回 null 表示可以落完成或失败。 */
function finishRejection (job, store, { workerId, leaseToken, now, allowExpiredDeadline = false }) {
  if (!job) return 'not-found'
  switch (job.status) {
    case JOB_STATUS.CANCELLED:
      return 'cancelled'
    case JOB_STATUS.COMPLETED:
      return 'already-completed'
    case JOB_STATUS.FAILED:
      return 'already-failed'
    case JOB_STATUS.DEAD:
      return 'already-dead'
    case JOB_STATUS.RUNNING:
      break
    default:
      return 'not-running'
  }
  if (generationMismatch(store, job)) return 'generation-mismatch'
  if (!leaseMatches(job, workerId, leaseToken)) return 'lease-mismatch'
  if (!Number.isFinite(job.leaseExpiresAt) || now >= job.leaseExpiresAt) return 'lease-expired'
  // 超时后不得再以“完成”落盘；失败仍需能记录超时，所以 failJob 显式放行超时后的失败上报。
  if (!allowExpiredDeadline && Number.isFinite(job.deadlineAt) && now >= job.deadlineAt) return 'deadline-exceeded'
  return null
}

/**
 * 完成 job：仅当 running、令牌匹配（workerId 传入时也需匹配）、租约未过期时生效。
 *
 * - 幂等：同一完成重复提交不会改写 result / finishedAt，返回 `applied:false, error:'already-completed'`。
 * - 晚到/过期/取消/被回收/旧 generation 的完成一律拒绝且不改状态；错误码：
 *   not-found / cancelled / already-completed / already-failed / already-dead / not-running /
 *   generation-mismatch / lease-mismatch / lease-expired。
 * - `result` 经 JSON 克隆；完成后清空 lease、error、nextRunAt、terminalReason。
 * - 返回 `{store, applied, job?, error?}`；被拒绝时 store 为原引用。
 */
export function completeJob (store, { jobId, workerId, leaseToken, result, now } = {}) {
  assertStore(store)
  requireJobId(jobId)
  const at = nowMs(now)
  const job = findJob(store, jobId)
  const rejection = finishRejection(job, store, { workerId, leaseToken, now: at })
  if (rejection) return { store, applied: false, job: job ?? null, error: rejection }
  const resultClone = cloneJsonValue(result, 'result')
  const next = cloneStore(store)
  const target = findJob(next, jobId)
  target.status = JOB_STATUS.COMPLETED
  target.result = resultClone
  target.error = null
  target.terminalReason = null
  target.finishedAt = at
  target.updatedAt = at
  target.nextRunAt = null
  target.supersededBy = null
  clearLease(target)
  next.updatedAt = at
  return { store: next, applied: true, job: target }
}

/**
 * 上报失败：attempts 已在 claim 时 +1，这里不再加。
 *
 * - 仅 running、令牌匹配（workerId 传入时也匹配）、租约未过期时生效；取消/终态/过期/被回收一律拒绝
 *   （cancelled 不会重试；lease 过期后由 recoverExpiredLeases 决定）。
 * - retryable=false → failed（terminalReason='non-retryable'）。
 * - retryable=true 且 attempts < maxAttempts → pending，nextRunAt = now + min(base * 2^(attempts-1), max)，
 *   无抖动；backoffBaseMs/backoffMaxMs 可对单次调用覆盖（默认 1000 / 30000）。
 * - retryable=true 且 attempts >= maxAttempts → dead（terminalReason='max-attempts'）。
 * - error 归一化为 `{message, code, retryable, at}`；pending 重试时保留为“最后一次失败信息”。
 * - 返回 `{store, applied, job?, error?}`；错误码与 completeJob 相同。
 */
export function failJob (store, {
  jobId,
  workerId,
  leaseToken,
  error,
  now,
  retryable = true,
  backoffBaseMs,
  backoffMaxMs,
} = {}) {
  assertStore(store)
  requireJobId(jobId)
  const at = nowMs(now)
  const backoff = normalizeBackoff({ backoffBaseMs, backoffMaxMs })
  const retryAllowed = retryable !== false
  const job = findJob(store, jobId)
  const rejection = finishRejection(job, store, { workerId, leaseToken, now: at, allowExpiredDeadline: true })
  if (rejection) return { store, applied: false, job: job ?? null, error: rejection }
  const next = cloneStore(store)
  const target = findJob(next, jobId)
  const normalizedError = normalizeError(error, { retryable: retryAllowed, now: at })
  clearLease(target)
  target.nextRunAt = null
  target.updatedAt = at
  next.updatedAt = at
  if (!retryAllowed) {
    target.status = JOB_STATUS.FAILED
    target.error = normalizedError
    target.terminalReason = 'non-retryable'
    target.finishedAt = at
    return { store: next, applied: true, job: target }
  }
  if (target.attempts < target.maxAttempts) {
    const exponent = Math.max(0, target.attempts - 1)
    const delay = Math.min(backoff.base * 2 ** exponent, backoff.max)
    target.status = JOB_STATUS.PENDING
    target.error = normalizedError
    target.nextRunAt = at + delay
    target.finishedAt = null
    target.terminalReason = null
    target.deadlineAt = null
    return { store: next, applied: true, job: target }
  }
  target.status = JOB_STATUS.DEAD
  target.error = normalizedError
  target.terminalReason = 'max-attempts'
  target.finishedAt = at
  return { store: next, applied: true, job: target }
}

/**
 * 取消 job：pending/running → cancelled；清空租约、nextRunAt；记录 cancelReason（默认 'cancelled'）。
 * - 已取消：`applied:false, error:'already-cancelled'`（幂等，不改状态）。
 * - 终态（completed/failed/dead）：`applied:false, error:'not-cancellable'`。
 * - 取消 running 后，旧 worker 的 complete/fail/heartbeat 均因状态 cancelled 被拒绝；旧结果无法落盘。
 * - 返回 `{store, applied, job?, error?}`。
 */
export function cancelJob (store, { jobId, now, reason = 'cancelled' } = {}) {
  assertStore(store)
  requireJobId(jobId)
  const at = nowMs(now)
  if (reason !== undefined && reason !== null && (typeof reason !== 'string' || reason.trim() === '')) {
    throw new JobStoreError('E_INVALID_ARGUMENT', 'reason must be a non-empty string when provided')
  }
  const job = findJob(store, jobId)
  if (!job) return { store, applied: false, job: null, error: 'not-found' }
  if (job.status === JOB_STATUS.CANCELLED) return { store, applied: false, job, error: 'already-cancelled' }
  if (job.status !== JOB_STATUS.PENDING && job.status !== JOB_STATUS.RUNNING) {
    return { store, applied: false, job, error: 'not-cancellable' }
  }
  const next = cloneStore(store)
  const target = findJob(next, jobId)
  target.status = JOB_STATUS.CANCELLED
  target.cancelReason = reason === undefined || reason === null ? 'cancelled' : reason
  target.nextRunAt = null
  target.finishedAt = at
  target.terminalReason = null
  target.updatedAt = at
  clearLease(target)
  next.updatedAt = at
  return { store: next, applied: true, job: target }
}

// ---------------------------------------------------------------------------
// 租约回收与 Fork 交接
// ---------------------------------------------------------------------------

/**
 * 回收过期租约（幂等、无自动 timer，由外部周期调用）。
 *
 * 处理对象（按 store 中 job 顺序）：
 * 1. generation 与 store 绑定不一致的 pending/running job → cancelled（cancelReason='stale-generation'，
 *    supersededBy=store.generation）；旧 generation 任务绝不在新 generation 队列里重试。
 * 2. 其余 running 且租约过期（leaseExpiresAt <= now，或缺失 leaseExpiresAt）：
 *    - attempts < maxAttempts → pending，nextRunAt=now（立即可被重新领取），error={code:'lease-expired', retryable:true}；
 *    - attempts >= maxAttempts → dead（terminalReason='lease-expired'）。
 * 3. 租约仍有效的 running、pending、所有终态：不动。
 *
 * 返回 `{store, recovered, requeued, dead, superseded}`，四个数组均为 job id；
 * recovered = requeued + dead + superseded（本次实际变更的 job）。无变更时返回原 store 引用。
 */
export function recoverExpiredLeases (store, { now } = {}) {
  assertStore(store)
  const at = nowMs(now)
  const actions = []
  for (const job of store.jobs) {
    if (!job || typeof job !== 'object') continue
    const staleGeneration = generationMismatch(store, job)
    if (job.status === JOB_STATUS.RUNNING) {
      if (staleGeneration) {
        actions.push({ job, action: 'superseded' })
        continue
      }
      const expired = !Number.isFinite(job.leaseExpiresAt) || job.leaseExpiresAt <= at
      if (!expired) continue
      if (Number.isInteger(job.attempts) && job.attempts < job.maxAttempts) {
        actions.push({ job, action: 'requeue' })
      } else {
        actions.push({ job, action: 'dead' })
      }
    } else if (job.status === JOB_STATUS.PENDING && staleGeneration) {
      actions.push({ job, action: 'superseded' })
    }
  }
  if (actions.length === 0) {
    return { store, recovered: [], requeued: [], dead: [], superseded: [] }
  }
  const next = cloneStore(store)
  const requeued = []
  const dead = []
  const superseded = []
  for (const { job, action } of actions) {
    const target = findJob(next, job.id)
    if (!target) continue
    target.updatedAt = at
    if (action === 'requeue') {
      target.status = JOB_STATUS.PENDING
      target.nextRunAt = at
      target.finishedAt = null
      target.terminalReason = null
      target.deadlineAt = null
      target.error = {
        message: 'lease expired before completion; job requeued',
        code: 'lease-expired',
        retryable: true,
        at,
      }
      clearLease(target)
      requeued.push(job.id)
    } else if (action === 'dead') {
      target.status = JOB_STATUS.DEAD
      target.nextRunAt = null
      target.finishedAt = at
      target.terminalReason = 'lease-expired'
      target.error = {
        message: 'lease expired before completion; max attempts exhausted',
        code: 'lease-expired',
        retryable: true,
        at,
      }
      clearLease(target)
      dead.push(job.id)
    } else {
      target.status = JOB_STATUS.CANCELLED
      target.cancelReason = 'stale-generation'
      target.supersededBy = store.generation ?? null
      target.nextRunAt = null
      target.finishedAt = at
      target.updatedAt = at
      clearLease(target)
      superseded.push(job.id)
    }
  }
  next.updatedAt = at
  return {
    store: next,
    recovered: [...requeued, ...dead, ...superseded],
    requeued,
    dead,
    superseded,
  }
}

function forkDropReason (job, { newGeneration, cutoffSeq }) {
  if (job.status === JOB_STATUS.COMPLETED) return 'completed'
  if (cutoffSeq !== null && job.cutoffSeq !== null && job.cutoffSeq > cutoffSeq) return 'post-cutoff'
  if ((job.status === JOB_STATUS.PENDING || job.status === JOB_STATUS.RUNNING) && job.generation !== null && job.generation < newGeneration) {
    return 'superseded'
  }
  if (job.status === JOB_STATUS.PENDING || job.status === JOB_STATUS.RUNNING) return 'copy-none'
  return 'terminal'
}

/**
 * Fork 后为子分支派生新 generation 的 job store。**copy-none 策略**：不复制任何父代 job。
 *
 * 选择 copy-none 的理由：
 * - 父代 job 的 payload / result 是在父代 generation 与旧 cutoff 下构造的，无法证明其只依赖 Fork 前缀；
 *   即使 job.cutoffSeq <= fork cutoff，worker 执行时仍可能读取父代最新状态、补写父代证据或重复副作用。
 * - 父子分支在 Fork 后可并行推进；把父代 pending/running 任务搬进子队列，等于让父代绑定的 worker
 *   有能力写子分支派生状态。最保守且可审计的做法是子队列从空开始，由子分支按新 generation 重新入队。
 * - completed job 绝不复制（结果属于父代）；failed/dead/cancelled 也无需继承；父代 idempotency key
 *   不进入子 store，子分支可安全复用同名 key 重新入队新任务。
 * - 因此子 store 天然不含旧 job id：旧 worker 的 complete/fail/heartbeat 在子 store 只会 not-found；
 *   旧 store 想保存到子文件也会被 revision CAS 拒绝（见 saveJobStore）。
 *
 * dropped 中列出全部未复制的父代 job id，droppedDetails 给出 `{id,type,status,generation,cutoffSeq,reason}`：
 * - 'completed'：已完成，不复制；
 * - 'post-cutoff'：job.cutoffSeq > 传入 cutoffSeq（触及 Fork 切点之后的证据/状态），不复制；
 * - 'superseded'：pending/running 且 generation < newGeneration，被新 generation 取代（取消/丢弃）；
 * - 'copy-none'：pending/running 但不满足 post-cutoff/old-generation 条件，仍按 copy-none 丢弃；
 * - 'terminal'：failed/dead/cancelled 终态，不复制。
 * job.cutoffSeq 为 null 视为“无法证明只依赖前缀”，但旧 generation 的 pending/running 仍按 superseded 丢弃。
 *
 * 新 store：generation=newGeneration、branchId=传入值（缺省沿用旧值）、storyId 沿用（可用 storyId 覆盖）、
 * revision=0、jobs=[]、lastReclaim 记录本次派生摘要；父 store 完全不被修改。
 * newGeneration 必须 >= 旧 store.generation（若已绑定），回退 generation 抛 E_GENERATION_REGRESSION。
 *
 * 返回 `{store, dropped, droppedDetails, droppedByReason, copied: [], kept: []}`。
 */
export function reclaimAfterFork (store, {
  newGeneration,
  branchId,
  cutoffSeq,
  now,
  storyId,
} = {}) {
  assertStore(store)
  const at = nowMs(now)
  if (newGeneration === undefined || newGeneration === null) {
    throw new JobStoreError('E_GENERATION_REQUIRED', 'newGeneration is required to reclaim after fork')
  }
  const nextGeneration = validateGeneration(newGeneration, 'newGeneration')
  const previousGeneration = store.generation ?? null
  if (previousGeneration !== null && nextGeneration < previousGeneration) {
    throw new JobStoreError(
      'E_GENERATION_REGRESSION',
      `newGeneration ${nextGeneration} must be >= current store generation ${previousGeneration}`,
      { storeGeneration: previousGeneration, newGeneration: nextGeneration },
    )
  }
  const nextBranchId = branchId === undefined || branchId === null
    ? (store.branchId ?? null)
    : normalizeOptionalId(branchId, 'branchId')
  const nextStoryId = storyId === undefined || storyId === null
    ? (store.storyId ?? null)
    : normalizeOptionalId(storyId, 'storyId')
  const cutoff = normalizeOptionalCutoff(cutoffSeq, 'cutoffSeq')

  const droppedByReason = { completed: 0, 'post-cutoff': 0, superseded: 0, 'copy-none': 0, terminal: 0 }
  const droppedDetails = store.jobs.map(job => {
    const reason = forkDropReason(job, { newGeneration: nextGeneration, cutoffSeq: cutoff })
    droppedByReason[reason] += 1
    return {
      id: job.id,
      type: job.type,
      status: job.status,
      generation: job.generation,
      cutoffSeq: job.cutoffSeq ?? null,
      reason,
    }
  })
  const dropped = droppedDetails.map(detail => detail.id)

  const nextStore = emptyJobStore({ storyId: nextStoryId, generation: nextGeneration, branchId: nextBranchId })
  nextStore.lastReclaim = {
    at,
    fromGeneration: previousGeneration,
    fromBranchId: store.branchId ?? null,
    fromStoryId: store.storyId ?? null,
    fromRevision: store.revision,
    cutoffSeq: cutoff,
    policy: 'copy-none',
    copied: [],
    dropped,
    droppedCount: dropped.length,
    droppedByReason,
  }
  return {
    store: nextStore,
    dropped,
    droppedDetails,
    droppedByReason,
    copied: [],
    kept: [],
  }
}

// ---------------------------------------------------------------------------
// 诊断（只读）
// ---------------------------------------------------------------------------

/**
 * 队列诊断摘要（只读、不修改 store）。
 *
 * - byStatus：六种状态计数（始终包含全部键，缺省 0）；byType：按 job.type 计数；total/active。
 * - staleLeases：running 且 leaseExpiresAt <= now（或缺失）的任务，含 overdueMs；按到期时间升序。
 * - overdueRunning：running 且 deadlineAt <= now（截至当前已超过 timeoutMs 预算）的任务，含 overdueMs；
 *   与 staleLeases 可重叠。注意：超过 deadline 但租约仍有效的任务不会自动失败，需由 worker/heartbeat
 *   策略或上层取消处理；租约过期才由 recoverExpiredLeases 接管。
 * - recovery/recovered/corrupt：透出 loadJobStore 的恢复诊断；save 成功后 recovery 会被清空。
 * - generation/branchId/storyId/revision/lastReclaim：store 绑定信息。
 */
export function jobDiagnostics (store, { now } = {}) {
  assertStore(store)
  const at = nowMs(now)
  const byStatus = {}
  for (const status of JOB_STATUSES) byStatus[status] = 0
  const byType = {}
  const staleLeases = []
  const overdueRunning = []
  for (const job of store.jobs) {
    if (!job || typeof job !== 'object') continue
    if (Object.prototype.hasOwnProperty.call(byStatus, job.status)) byStatus[job.status] += 1
    if (typeof job.type === 'string') byType[job.type] = (byType[job.type] ?? 0) + 1
    if (job.status !== JOB_STATUS.RUNNING) continue
    const leaseExpired = !Number.isFinite(job.leaseExpiresAt) || job.leaseExpiresAt <= at
    if (leaseExpired) {
      staleLeases.push({
        jobId: job.id,
        type: job.type,
        workerId: job.workerId ?? null,
        generation: job.generation,
        attempts: job.attempts,
        maxAttempts: job.maxAttempts,
        leaseExpiresAt: Number.isFinite(job.leaseExpiresAt) ? job.leaseExpiresAt : null,
        overdueMs: Number.isFinite(job.leaseExpiresAt) ? at - job.leaseExpiresAt : null,
      })
    }
    if (Number.isFinite(job.deadlineAt) && job.deadlineAt <= at) {
      overdueRunning.push({
        jobId: job.id,
        type: job.type,
        workerId: job.workerId ?? null,
        generation: job.generation,
        attempts: job.attempts,
        timeoutMs: job.timeoutMs,
        deadlineAt: job.deadlineAt,
        overdueMs: at - job.deadlineAt,
      })
    }
  }
  staleLeases.sort((a, b) => (a.leaseExpiresAt ?? -Infinity) - (b.leaseExpiresAt ?? -Infinity) || a.jobId.localeCompare(b.jobId))
  overdueRunning.sort((a, b) => a.deadlineAt - b.deadlineAt || a.jobId.localeCompare(b.jobId))
  const recovery = store.recovery ?? null
  return {
    total: store.jobs.length,
    active: byStatus[JOB_STATUS.PENDING] + byStatus[JOB_STATUS.RUNNING],
    byStatus,
    byType,
    staleLeases,
    staleLeaseCount: staleLeases.length,
    overdueRunning,
    overdueRunningCount: overdueRunning.length,
    generation: store.generation ?? null,
    branchId: store.branchId ?? null,
    storyId: store.storyId ?? null,
    revision: store.revision,
    recovery,
    recovered: recovery !== null,
    corrupt: Boolean(recovery && recovery.corrupt),
    lastReclaim: store.lastReclaim ?? null,
  }
}
