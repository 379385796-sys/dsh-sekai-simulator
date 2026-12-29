/**
 * 自动调度：把"已经合法入账的推演轮次"变成"到期的后台语义整理"。
 *
 * 三条硬边界：
 *   1. 不阻塞主生成。任何触发只做一次同步的账本读取 + 一次原子写，
 *      模型调用一律在后台任务里跑，调用方（turn/end、llm/stream、idle）从不 await。
 *   2. 不新建第二套事实。待处理窗口永远由「账本 + append-only 批次日志」重新算出来；
 *      semantic-queue.json 只记任务状态（排队/运行/失败/完成、尝试次数、租约、冷却），
 *      即使它损坏，也只是丢掉重试预算，不会让错误认知进入视图。
 *   3. 失败不推进水位。水位只由 status==='ran' 的批次推进；失败/过期批次只留证据。
 *
 * 状态机（每个故事最多一个非终态任务）：
 *   queued ──▶ running ──▶ completed
 *                 │
 *                 ├──▶ failed      （模型/解析/网络失败；按退避重试，最多 maxAttempts 次）
 *                 ├──▶ stale       （模型返回后账本已变：撤回、漂移、窗口失效）
 *                 └──▶ abandoned   （连续失败超出预算；等新事件才恢复）
 *   进程中断：running 且租约过期 ──▶ failed(interrupted)，尝试次数已计入，不会立刻重跑。
 *
 * M1：周期性触发改为 5–8 轮弹性策略（见 elastic.js）。判定规则：
 *   pending < minRounds(默认 5)       → 不触发周期整理
 *   minRounds ≤ pending < maxRounds(8) → 批次年龄 ≥ batchAgeMs(默认 180000) 才入队
 *   pending ≥ maxRounds               → 立即强制入队，不等时间阈值
 *   idle-settle / author-ask          → 保持 M0 不变（不是"周期整理"）
 * 所有判定都不 await 模型；新增的年龄钟与 idle-settle 计时器使用不同 key，互不覆盖。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { pendingTurns, coverageState, coveredSeq, semanticConfig, isAuthorAsk, eventSourceFingerprint, pendingWindow as pendingWindowOf } from './scheduler.js'
import { readPasses, verifyPass } from './pass.js'
import { elasticConfig, elasticDecision, batchStartOf } from './elastic.js'

export const QUEUE_FILE = 'semantic-queue.json'
export const QUEUE_SCHEMA = 'sekai-semantic-queue/1'
const TERMINAL = new Set(['completed', 'stale', 'abandoned', 'skipped', 'excluded'])
const ACTIVE = new Set(['queued', 'running'])

// 同进程重新启用会创建新实例。旧 runner 退出前仍占用该故事的执行权。
const liveRuns = new Map()

/**
 * A03：已落盘并可结算该任务的语义批次记录。
 * 真正完成的 ran 批次照旧按 eventIds（含部分排除补集）匹配；全排除尝试记录
 * status='excluded' 也视为已结算的软结果（无模型调用、不覆盖任何事件），
 * 这样"追加记录后、写回队列前"崩溃重启时不会再次调用/重复写入尝试。
 */
function settledPass(passes, job) {
  return passes.find(pass => {
    if (!verifyPass(pass).ok) return false
    const status = pass.status ?? 'ran'
    if (status !== 'ran' && status !== 'excluded') return false
    if (status === 'ran' && pass.batchId && pass.batchId === job.batchId) return true
    const eventIds = job.window?.eventIds
    if (!eventIds?.length || !pass.window) return false
    const ids = new Set(Array.isArray(pass.window.eventIds) ? pass.window.eventIds : [])
    if (status === 'excluded') {
      // 已经结算过的 excluded 尝试不得再被当作"崩溃前已落盘"：显式有限重试会复用
      // 同一 job，必须让下一次 run 真正再尝试一次，直到 fingerprint 达上限让出窗口。
      if (typeof pass.attemptId === 'string' && Array.isArray(job.excludedAttemptIds) && job.excludedAttemptIds.includes(pass.attemptId)) return false
      for (const item of Array.isArray(pass.excluded) ? pass.excluded : []) if (item?.eventId) ids.add(item.eventId)
      for (const id of Array.isArray(pass.window.attemptedEventIds) ? pass.window.attemptedEventIds : []) ids.add(id)
      return eventIds.every(id => ids.has(id))
    }
    if (eventIds.every(id => ids.has(id))) return true
    // runner 会排除无可验证全文的轮次，实际落盘窗口可能比冻结窗口短。
    if (pass.trigger?.kind !== job.kind || !pass.excluded?.length) return false
    for (const item of pass.excluded) ids.add(item.eventId)
    return ids.size === eventIds.length && eventIds.every(id => ids.has(id))
  })
}

const sha = value => createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex')

export const DEFAULT_AUTOPILOT_CONFIG = {
  enabled: true,
  // M1：every 仍是"触发下界 minRounds"；5–7 轮改由批次年龄决定，8 轮强制。
  every: 5,
  maxRounds: 8,
  batchAgeMs: 180_000,
  // 空闲结算：最后一轮之后静置这么久才认为"故事暂停了"，避免每轮结束都触发一次模型调用。
  // M1 不改：它量的是"静默时长"，与 batchAgeMs 量的"批次已开多久"是两条独立的钟。
  idleGraceMs: 120_000,
  // 进程重启后，未完成窗口的续跑延迟：给宿主加载/会话恢复留出时间。
  resumeDelayMs: 5_000,
  maxAttempts: 2,
  // 失败退避：20s 起，每次 ×3，上限 10 分钟。失败期间不再产生新调用。
  cooldownBaseMs: 20_000,
  cooldownMaxMs: 600_000,
  // 全局并发上限：同一时间最多一个语义批次在跑，避免多故事叠加把中转打满。
  maxConcurrent: 1,
  // 单批最长等待（模型调用超时），超时按失败处理并保留 prompt/response 证据。
  callTimeoutMs: 240_000,
}

export function autopilotConfig(overrides = {}) {
  const merged = { ...DEFAULT_AUTOPILOT_CONFIG, ...(overrides ?? {}) }
  merged.every = Math.max(1, Math.min(40, Number(merged.every) || DEFAULT_AUTOPILOT_CONFIG.every))
  merged.maxAttempts = Math.max(1, Math.min(5, Number(merged.maxAttempts) || DEFAULT_AUTOPILOT_CONFIG.maxAttempts))
  merged.idleGraceMs = Math.max(0, Math.min(3_600_000, Number(merged.idleGraceMs) || 0))
  merged.resumeDelayMs = Math.max(0, Math.min(300_000, Number(merged.resumeDelayMs) || 0))
  merged.maxConcurrent = Math.max(1, Math.min(4, Number(merged.maxConcurrent) || 1))
  // M1：batchAgeMs 允许 0（退化为 M0 固定周期），所以不能用 `|| default`。
  const age = Number(merged.batchAgeMs)
  merged.batchAgeMs = Number.isFinite(age) ? Math.max(0, Math.min(3_600_000, Math.floor(age))) : DEFAULT_AUTOPILOT_CONFIG.batchAgeMs
  const max = Number(merged.maxRounds)
  merged.maxRounds = Number.isFinite(max) && max > 0 ? Math.floor(max) : DEFAULT_AUTOPILOT_CONFIG.maxRounds
  merged.maxRounds = Math.max(merged.maxRounds, merged.every + 1)
  return merged
}

export function emptyQueue(storyId) {
  return {
    schema: QUEUE_SCHEMA,
    storyId: String(storyId ?? ''),
    revision: 0,
    watermarkSeq: 0,
    jobs: [],
    failureStreak: 0,
    // 非截断失败预算只覆盖到该 frontier 为止；出现更新的待整理轮次即开启新预算。
    failureFrontierSeq: null,
    // A03：失败时的 pending 形状摘要（事件 id/seq/来源指纹 + 配置）。新事件、新证据
    // 指纹或配置变化使摘要改变时才解锁新预算，旧 pending 边界内保持终态。
    failureDigest: null,
    // 截断缩窗有自己的有限预算：它仍会退避和封顶，但不占用普通连续失败预算，
    // 否则默认 maxAttempts=2 时第二次缩窗就会卡住，无法继续排空尾窗。
    adaptiveFailures: 0,
    adaptiveBudget: null,
    // A03：截断预算终态同样绑定 frontier + 摘要；只有新 pending 才解锁新有界预算。
    adaptiveFrontierSeq: null,
    adaptiveDigest: null,
    cooldownUntil: 0,
    lastActivityAt: 0,
    lastSettledAt: 0,
    // M1：批次时间起点的审计镜像。真实账本以 pending[0].recordedAt 为准；
    // 这两个字段只用于无 recordedAt 的遗留/合成账本，且随窗口首事件变化自动重置。
    batchStartedAt: 0,
    batchStartSeq: null,
    stats: { scheduled: 0, ran: 0, failed: 0, stale: 0, skippedDuplicate: 0, interrupted: 0, excluded: 0 },
    updatedAt: 0,
  }
}

export function readQueue(storyDir) {
  const file = join(storyDir, QUEUE_FILE)
  if (!existsSync(file)) return null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed?.schema !== QUEUE_SCHEMA) return null
    const merged = { ...emptyQueue(parsed.storyId), ...parsed }
    // A03：区分"字段真正缺失"与"显式 null"（spread/默认值带入的 null）。
    // 旧队列真正缺字段时保留 undefined，写回 JSON 时自然省略，直到新格式显式写入。
    for (const key of ['failureFrontierSeq', 'failureDigest', 'adaptiveFrontierSeq', 'adaptiveDigest']) {
      if (!Object.prototype.hasOwnProperty.call(parsed, key)) merged[key] = undefined
    }
    return merged
  } catch {
    // 队列文件损坏只影响重试预算，不影响认知：返回 null 让调用方按空队列重建。
    return null
  }
}

export function writeQueue(storyDir, queue) {
  mkdirSync(storyDir, { recursive: true })
  const next = { ...queue, revision: (Number(queue.revision) || 0) + 1, updatedAt: Date.now() }
  const file = join(storyDir, QUEUE_FILE)
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, JSON.stringify(next, null, 2), 'utf8')
  renameSync(temp, file)
  return next
}

// P3-03：Phase 02 之前的旧队列可能只持久化了 failureStreak，没有
// failureFrontierSeq。缺少边界时不能把它当成“尚未失败过”或“永久锁定”，
// 否则升级后该故事会在每个新轮次都返回 abandoned。存在 pending 时按旧格式
// 解锁一次新预算；新格式仍严格要求新轮次越过失败边界。
function failureBudgetUnlockedByNewTurn(queue, latestPendingSeq, digest = null) {
  // 真正缺少字段（undefined）的 Phase 02 旧队列：存在 pending 时按旧格式解锁一次新预算。
  // 显式 null 属于新格式（没有可解锁的 boundary），不能当成旧格式。
  if (queue?.failureFrontierSeq === undefined) return Number(queue?.failureStreak) > 0 && latestPendingSeq > 0
  if (queue?.failureDigest && digest && queue.failureDigest !== digest) return true
  const frontier = Number(queue?.failureFrontierSeq) || 0
  return frontier > 0 && latestPendingSeq > frontier
}

/** 手动整理成功后同步既有队列水位；队列不存在时保持“不凭空创建”。 */
export function syncQueueWatermark(storyDir) {
  const queue = readQueue(storyDir)
  if (!queue) return null
  queue.watermarkSeq = coveredSeq(readPasses(storyDir))
  // 手动成功是可验证的成功批次：解除普通失败预算与截断自适应残留，允许后续自动整理。
  queue.failureStreak = 0
  queue.failureFrontierSeq = null
  queue.failureDigest = null
  queue.adaptiveFailures = 0
  queue.adaptiveBudget = null
  queue.adaptiveTurns = null
  queue.adaptiveFrontierSeq = null
  queue.adaptiveDigest = null
  queue.cooldownUntil = 0
  return writeQueue(storyDir, queue)
}

/** 窗口指纹：事件 id + 序号 + 正文哈希。模型返回后用它确认"看到的还是同一批文字"。 */
export function windowDigest(events, eventIds) {
  const byId = new Map(events.map(event => [event.id, event]))
  const parts = eventIds.map(id => {
    const event = byId.get(id)
    if (!event) return `${id}:-:missing`
    return `${id}:${event.seq}:${event.evidence?.textHash ?? ''}`
  })
  return sha(parts.join('|'))
}

/** 撤回/漂移/删除都会让窗口失效；这里只做机械核对，不做语义判断。 */
export function windowValidity(events, window) {
  const byId = new Map(events.map(event => [event.id, event]))
  const retracted = new Set(events.filter(event => event.kind === 'retract').map(event => event.supersedes))
  for (const id of window.eventIds ?? []) {
    const event = byId.get(id)
    if (!event) return { ok: false, reason: 'event-missing', eventId: id }
    if (event.kind !== 'turn') return { ok: false, reason: 'event-not-turn', eventId: id }
    if ((event.status ?? 'committed') !== 'committed') return { ok: false, reason: 'event-not-committed', eventId: id }
    if (retracted.has(id)) return { ok: false, reason: 'event-retracted', eventId: id }
  }
  const expected = window.digest ?? null
  if (expected && windowDigest(events, window.eventIds) !== expected) return { ok: false, reason: 'window-digest-drift' }
  return { ok: true, reason: null }
}

const nowMs = () => Date.now()

export class SemanticAutopilot {
  /**
   * @param {object} options
   * @param {object} options.host 宿主适配器（见 index.js 的 autopilotHost）
   * @param {object} [options.config]
   * @param {(line:object)=>void} [options.log]
   */
  constructor({ host, config = {}, log = null }) {
    this.host = host
    this.config = autopilotConfig(config)
    this.logSink = log
    this.timers = new Map()
    this.inflight = new Map()
    this.slots = 0
    this.pendingPump = []
    this.starting = new Set()
    this.stopped = false
    this.shutdown = new AbortController()
    this.metrics = { scheduled: 0, ran: 0, failed: 0, stale: 0, skippedDuplicate: 0, interrupted: 0, blocked: 0, excluded: 0 }
  }

  log(kind, detail = {}) {
    const line = { at: new Date().toISOString(), kind, ...detail }
    try { this.logSink?.(line) } catch {}
  }

  // ── 报告与审计 ────────────────────────────────────────────────────────────
  snapshot(storyId) {
    const dir = this.host.storyDir(storyId)
    const queue = readQueue(dir) ?? emptyQueue(storyId)
    const { events } = this.host.readLedger(dir)
    const passes = readPasses(dir)
    const nativeEvents = this.nativeEventsFor(storyId)
    const coverage = coverageState(events, passes, { nativeEvents })
    const pending = coverage.pending
    const pendingWindow = pendingWindowOf(events, passes, { nativeEvents })
    const elastic = this.elasticForStory(storyId)
    const startedAt = batchStartOf(pending, queue)
    const now = nowMs()
    const triggerCounts = {}
    for (const job of queue.jobs ?? []) {
      const key = job?.trigger?.policy ?? job?.kind ?? 'unknown'
      triggerCounts[key] = (triggerCounts[key] ?? 0) + 1
    }
    return {
      storyId,
      config: { every: this.storyConfig(storyId).every, idleGraceMs: this.config.idleGraceMs, maxAttempts: this.config.maxAttempts },
      elastic: { ...elastic, idleGraceMs: this.config.idleGraceMs },
      pending: pending.length,
      deferred: coverage.deferred.length,
      batchStartedAt: startedAt,
      batchAgeMs: startedAt === null ? null : Math.max(0, now - startedAt),
      pendingWindow,
      watermarkSeq: queue.watermarkSeq ?? 0,
      coveredSeq: this.coveredSeq(passes),
      cooldownUntil: queue.cooldownUntil ?? 0,
      failureStreak: queue.failureStreak ?? 0,
      adaptiveTurns: queue.adaptiveTurns ?? null,
      adaptiveFailures: queue.adaptiveFailures ?? 0,
      adaptiveBudget: queue.adaptiveBudget ?? null,
      inflight: this.inflight.has(storyId),
      jobs: (queue.jobs ?? []).slice(-12),
      triggerCounts,
      stats: queue.stats ?? emptyQueue(storyId).stats,
      metrics: this.metrics,
    }
  }

  storyConfig(storyId) {
    // 先落全局默认，再让故事级设置覆盖；every 也允许故事级单独配置。
    try { return semanticConfig({ every: this.config.every, ...(this.host.semanticDefaults?.(storyId) ?? {}) }) } catch { return semanticConfig({ every: this.config.every }) }
  }

  /** A03：宿主原生消息（可能迟到/恢复）；只读，用于事件来源指纹与文字可核验性。 */
  nativeEventsFor(storyId) {
    try {
      const value = this.host.nativeEvents?.(storyId)
      return Array.isArray(value) ? value : []
    } catch {
      return []
    }
  }

  /**
   * 失败预算的"当前待整理形状"摘要：事件 id/seq/来源指纹 + 影响窗口形态的配置。
   * 仅当摘要改变（新事件、原文/绑定证据恢复、撤回使 pending 变化、配置变化）时
   * 才解锁新预算；同一 pending 边界内保持终态，不产生无界重试。
   */
  pendingDigest(pending, config = null, nativeEvents = []) {
    const cfg = config ?? semanticConfig({ every: this.config.every })
    const parts = (pending ?? []).map(event => `${event?.id}:${event?.seq}:${eventSourceFingerprint(event, { nativeEvents })}`)
    return sha(`${parts.join('|')}#every=${cfg.every}#maxTurns=${cfg.maxTurnsPerBatch ?? ''}#attempts=${this.config.maxAttempts}`)
  }

  /** M1：故事级弹性参数（下界沿用 every；上界与年龄阈值可全局或按故事覆盖）。 */
  elasticForStory(storyId, config = this.storyConfig(storyId)) {
    return elasticConfig({
      minRounds: config.every,
      maxRounds: this.host.maxRounds?.(storyId) ?? this.config.maxRounds,
      batchAgeMs: this.host.batchAgeMs?.(storyId) ?? this.config.batchAgeMs,
    })
  }

  // ── 生命周期入口（全部同步、非阻塞）────────────────────────────────────────
  start() {
    if (this.shutdown.signal.aborted) this.shutdown = new AbortController()
    this.stopped = false
    const recovered = []
    for (const storyId of this.host.listStoryIds()) {
      try {
        const result = this.recover(storyId)
        if (result) recovered.push(result)
      } catch (error) {
        this.log('recover-failed', { storyId, error: String(error?.message ?? error) })
      }
    }
    this.log('started', { recovered, config: this.config })
    // 重启续跑：延迟给宿主会话恢复留时间；仍在冷却中的批次不会被重跑。
    // M1：无论 recover 是否改动了队列，都要重算一次弹性判定——
    // 否则"重启前已有 5–7 轮且批次年龄已过期"的窗口会一直等到下一轮才被整理。
    clearTimeout(this.timers.get('__resume__'))
    const timer = setTimeout(() => {
      this.timers.delete('__resume__')
      this.resume()
    }, this.config.resumeDelayMs)
    timer.unref?.()
    this.timers.set('__resume__', timer)
    return recovered
  }

  stop() {
    this.stopped = true
    this.shutdown.abort()
    for (const timer of this.timers.values()) { try { clearTimeout(timer) } catch {} }
    this.timers.clear()
    for (const run of liveRuns.values()) {
      if (run.owner !== this) continue
      try {
        this.recover(run.storyId, run.jobId)
      } catch (error) {
        this.log('pause-failed', { storyId: run.storyId, error: String(error?.message ?? error) })
      }
    }
    this.log('stopped', { inflight: [...this.inflight.keys()] })
  }

  /**
   * 重启恢复：running 且租约过期，说明上次进程在批次落盘前就没了。
   * 它已经花掉的那一次算数（attempts 在调用前就写盘），因此不会被无限重跑。
   */
  recover(storyId, pausedJobId = null) {
    const dir = this.host.storyDir(storyId)
    const live = liveRuns.get(resolve(dir))
    const queue = readQueue(dir)
    if (!queue || queue.jobs.length === 0) return null
    const passes = readPasses(dir)
    const { events } = this.host.readLedger(dir)
    const nativeEvents = this.nativeEventsFor(storyId)
    const pending = pendingTurns(events, passes, { nativeEvents })
    const latestPendingSeq = Number(pending.at(-1)?.seq) || 0
    const digest = this.pendingDigest(pending, this.storyConfig(storyId), nativeEvents)
    const now = nowMs()
    let dirty = false
    const notes = []
    for (const job of queue.jobs) {
      if (!ACTIVE.has(job.status)) continue
      const paused = live?.owner === this && job.jobId === pausedJobId
      if (job.status === 'running' && live && !paused) continue
      const pass = settledPass(passes, job)
      if (pass) {
        this.reconcilePass(queue, job, pass, now)
        notes.push({ jobId: job.jobId, action: 'completed', reason: job.recovered })
        dirty = true
        continue
      }
      if (job.status === 'running') {
        if (paused) {
          job.status = 'queued'
          job.attempts = Math.max(0, (job.attempts ?? 1) - 1)
          delete job.leaseUntil
          delete job.startedAt
          notes.push({ jobId: job.jobId, action: 'queued', reason: 'controlled-stop' })
          dirty = true
          continue
        }
        if (job.leaseUntil > now) {
          this.armLeaseTimer(storyId, job.leaseUntil)
          continue
        }
        job.status = 'failed'
        job.finishedAt = now
        job.error = 'interrupted-before-pass-appended'
        job.recovered = 'restart'
        queue.failureStreak = (queue.failureStreak ?? 0) + 1
        // 中断属于非截断失败：清除缩窗自适应状态；预算覆盖到当前待整理边界，
        // 重启本身不解除熔断，只有更新的轮次或手动成功才开启新预算。
        queue.adaptiveFailures = 0
        queue.adaptiveBudget = null
        queue.adaptiveTurns = null
        queue.adaptiveFrontierSeq = null
        queue.adaptiveDigest = null
        queue.failureFrontierSeq = Math.max(latestPendingSeq, Number(job.window?.toSeq) || 0)
        queue.failureDigest = digest
        queue.cooldownUntil = now + this.backoffMs(queue.failureStreak)
        queue.stats.interrupted = (queue.stats.interrupted ?? 0) + 1
        notes.push({ jobId: job.jobId, action: 'failed', reason: 'interrupted', attempts: job.attempts })
        dirty = true
      }
    }
    if (dirty) {
      queue.watermarkSeq = this.coveredSeq(passes)
      writeQueue(dir, queue)
      this.log('recovered', { storyId, notes })
      this.metrics.interrupted += notes.filter(note => note.reason === 'interrupted').length
    }
    return notes.length > 0 ? { storyId, notes } : null
  }

  reconcilePass(queue, job, pass, now) {
    const status = pass.status ?? 'ran'
    if (status === 'excluded') {
      const counted = job.status === 'excluded' && job.finishedAt === now && job.recovered === 'pass-already-appended'
      if (!counted) {
        queue.stats.excluded = (queue.stats.excluded ?? 0) + 1
      }
      // 全排除尝试是软结果：不消耗/不清空故事失败预算，也不产生冷却。
      job.status = 'excluded'
      job.finishedAt = now
      job.batchId = job.batchId ?? null
      job.error = pass.outcome ?? 'no-verifiable-full-text'
      job.attemptId = pass.attemptId ?? null
      if (typeof pass.attemptId === 'string') job.excludedAttemptIds = [...new Set([...(Array.isArray(job.excludedAttemptIds) ? job.excludedAttemptIds : []), pass.attemptId])]
      job.recovered = 'pass-already-appended'
      return
    }
    if (job.status === 'running' && !queue.jobs.some(item => item.status === 'completed' && item.batchId === pass.batchId)) {
      queue.failureStreak = 0
      queue.failureFrontierSeq = null
      queue.failureDigest = null
      queue.adaptiveFailures = 0
      queue.adaptiveBudget = null
      queue.adaptiveTurns = null
      queue.adaptiveFrontierSeq = null
      queue.adaptiveDigest = null
      queue.cooldownUntil = 0
      queue.lastSettledAt = now
      queue.stats.ran = (queue.stats.ran ?? 0) + 1
    }
    job.status = 'completed'
    job.finishedAt = now
    job.batchId = pass.batchId ?? job.batchId ?? null
    job.error = null
    job.recovered = 'pass-already-appended'
  }

  armLeaseTimer(storyId, leaseUntil) {
    const key = `lease:${storyId}`
    clearTimeout(this.timers.get(key))
    const timer = setTimeout(() => {
      this.timers.delete(key)
      if (this.stopped) return
      try { this.recover(storyId) } catch (error) {
        this.log('recover-failed', { storyId, error: String(error?.message ?? error) })
      }
    }, Math.min(2_147_483_647, Math.max(0, leaseUntil - nowMs())))
    timer.unref?.()
    this.timers.set(key, timer)
  }

  /** 重启/恢复后重算弹性判定：到期就补跑，未到期但有 deadline 就重新挂年龄钟。 */
  resume() {
    if (this.stopped || !this.config.enabled) return
    for (const storyId of this.host.listStoryIds()) {
      try { this.settlePlan(storyId) } catch (error) {
        this.log('resume-failed', { storyId, error: String(error?.message ?? error) })
      }
    }
    this.pump()
  }

  /**
   * 一轮合法入账之后调用。只累计与判到期，不调用模型。
   * M1：先同步批次时间起点（真实账本以 recordedAt 为准），再走统一判定。
   */
  noteTurn(storyId, entry = null) {
    if (this.stopped || !this.config.enabled) return { status: 'disabled' }
    const now = nowMs()
    const dir = this.host.storyDir(storyId)
    const queue = this.queueOf(storyId)
    queue.lastActivityAt = now
    const { events } = this.host.readLedger(dir)
    const nativeEvents = this.nativeEventsFor(storyId)
    const pending = pendingTurns(events, readPasses(dir), { nativeEvents })
    const digest = this.pendingDigest(pending, this.storyConfig(storyId), nativeEvents)
    this.syncBatchClock(queue, pending, now)
    writeQueue(dir, queue)
    // 新一轮到达：撤掉当前故事的空闲结算计时器，避免"写一半就去结算"。
    // 注意：这里只清 idle-settle 计时器；batch-age 钟与会话活跃度无关，不重置。
    this.clearTimer(storyId)
    const result = this.settlePlan(storyId, now)
    // 新轮次在冷却中到达时，冷却结束应能自动尝试新预算，而不是永远等下一次外部触发。
    if (result?.status === 'cooldown') {
      const latest = Number(pending.at(-1)?.seq) || 0
      if (failureBudgetUnlockedByNewTurn(queue, latest, digest)) this.armCooldownRetry(storyId, Math.max(0, Number(result.until) - nowMs()))
    }
    return result
  }

  /** 批次时间起点的审计镜像；窗口首事件一变即视为"批次重置"，绝不每轮刷新时钟。 */
  syncBatchClock(queue, pending, now) {
    if (pending.length === 0) { queue.batchStartedAt = 0; queue.batchStartSeq = null; return }
    const first = pending[0]
    const fromEvent = Number(first?.recordedAt)
    if (queue.batchStartSeq !== first.seq) {
      queue.batchStartedAt = Number.isFinite(fromEvent) && fromEvent > 0 ? fromEvent : now
      queue.batchStartSeq = first.seq
    }
  }

  /** 宿主 agent 空闲：启动"静置后结算尾窗"的计时器。 */
  noteIdle(sessionId) {
    if (this.stopped || !this.config.enabled) return null
    const storyId = this.host.storyForSession(sessionId)
    if (storyId && !this.storyConfig(storyId).enabled) return { status: 'disabled', storyId }
    if (!storyId) return null
    const due = this.plan(storyId)
    if (!due.due && due.pending === 0) return null
    this.clearTimer(storyId)
    const grace = this.storyIdleGrace(storyId)
    if (grace <= 0) return this.enqueue(storyId, { kind: 'idle-settle', reason: 'idle-immediate', windowOnly: true })
    const timer = setTimeout(() => {
      this.timers.delete(storyId)
      if (this.stopped) return
      try {
        const check = this.plan(storyId)
        if (check.pending === 0) return
        // 静置期内没有新轮次才结算；有新轮次说明故事还在继续，交给周期规则。
        this.enqueue(storyId, { kind: 'idle-settle', reason: `idle-${grace}ms`, windowOnly: true })
      } catch (error) {
        this.log('idle-settle-failed', { storyId, error: String(error?.message ?? error) })
      }
    }, grace)
    timer.unref?.()
    this.timers.set(storyId, timer)
    return { status: 'armed', storyId, graceMs: grace }
  }

  /** 主模型开始新一轮：撤掉空闲结算计时器（故事还在继续，不能提前结算）。 */
  noteBusy(sessionId) {
    const storyId = this.host.storyForSession(sessionId)
    if (!storyId) return null
    this.clearTimer(storyId)
    return { status: 'disarmed', storyId }
  }

  /** 会话被销毁/故事切换：只落盘，不等模型。 */
  noteDisposed(sessionId) {
    const storyId = this.host.storyForSession(sessionId)
    if (!storyId) return null
    this.clearTimer(storyId)
    try {
      const queue = this.queueOf(storyId)
      queue.lastDisposedAt = nowMs()
      writeQueue(this.host.storyDir(storyId), queue)
    } catch {}
    return { status: 'persisted', storyId }
  }

  /**
   * 作者的请求文本进来时调用（llm/stream 观测点）。
   * 只有"作者点名追问某个被声明不知道的人物"才算到期，这是作者自己的指令，
   * 不是程序猜哪句话重要。命中后异步排队，绝不在这里等模型。
   */
  noteQuery(sessionId, text) {
    if (this.stopped || !this.config.enabled) return { status: 'disabled' }
    const storyId = this.host.storyForSession(sessionId)
    if (storyId && !this.storyConfig(storyId).enabled) return { status: 'disabled', storyId }
    if (!storyId) return { status: 'no-story' }
    if (!isAuthorAsk(text)) return { status: 'not-ask' }
    const facts = this.host.knowledgeFacts(storyId)
    const cast = this.host.cast(storyId)
    const named = []
    for (const fact of facts) {
      for (const id of fact.secretFrom ?? []) {
        const name = cast.find(card => card.id === id)?.name
        if (name && String(text).includes(name)) named.push({ factId: fact.id, characterId: id })
      }
    }
    if (named.length === 0) return { status: 'no-unknown-named' }
    const due = this.plan(storyId)
    if (due.pending === 0) return { status: 'no-pending' }
    return this.enqueue(storyId, { kind: 'author-ask', reason: `author-asks:${named.map(item => item.characterId).join('+')}`, windowOnly: true })
  }

  // ── 到期判断（M1：弹性策略）────────────────────────────────────────────────
  /** 一次读齐账本 / 批次 / 队列 / 配置，供 plan 与 settlePlan 共用，避免重复 IO。 */
  evaluate(storyId, now = nowMs()) {
    const dir = this.host.storyDir(storyId)
    const { events } = this.host.readLedger(dir)
    const passes = readPasses(dir)
    const nativeEvents = this.nativeEventsFor(storyId)
    const coverage = coverageState(events, passes, { nativeEvents })
    const pending = coverage.pending
    const queue = this.queueOf(storyId)
    const config = this.storyConfig(storyId)
    const digest = this.pendingDigest(pending, config, nativeEvents)
    const elastic = this.elasticForStory(storyId, config)
    const batchStartedAt = batchStartOf(pending, queue)
    const decision = config.enabled
      ? elasticDecision({
          pendingCount: pending.length,
          batchStartedAt,
          now,
          config: elastic,
        })
      : { due: false, kind: null, trigger: null, reason: 'disabled', pending: pending.length, ageMs: 0, deadlineAt: null, remainingMs: null, window: null }
    // R2：上一批因输出截断失败时，下一次先处理较小的前缀窗口。
    // 不把失败窗口原样重试，否则同一额度用完只会得到同一份半截 JSON。
    const ceiling = Math.max(config.every, config.maxTurnsPerBatch)
    const adaptive = Number(queue.adaptiveTurns)
    const limit = Number.isFinite(adaptive) && adaptive > 0 ? Math.min(ceiling, Math.max(1, Math.floor(adaptive))) : ceiling
    const slice = pending.slice(0, limit)
    const window = slice.length === 0 ? null : {
      fromSeq: slice[0].seq, toSeq: slice.at(-1).seq,
      eventIds: slice.map(event => event.id), turns: slice.length,
    }
    return { dir, events, passes, pending, queue, config, elastic, decision, window, nativeEvents, coverage, digest }
  }

  plan(storyId, now = nowMs()) {
    const e = this.evaluate(storyId, now)
    const d = e.decision
    return {
      due: d.due,
      kind: d.kind,
      trigger: d.trigger,
      reason: d.reason,
      pending: d.pending,
      window: d.due ? e.window : null,
      ageMs: d.ageMs,
      deadlineAt: d.deadlineAt,
      remainingMs: d.remainingMs,
      elastic: e.elastic,
    }
  }

  /**
   * 统一落点：到期就入队；未到期且还有 deadline 就挂一次性年龄钟。
   * 全程同步返回，模型调用在后台任务里跑，主生成不被等待。
   */
  settlePlan(storyId, now = nowMs()) {
    const evaluation = this.evaluate(storyId, now)
    const due = evaluation.decision
    if (due.due) {
      this.clearAgeTimer(storyId)
      // No write or await between this evaluation and enqueue. pump() reads the committed queue.
      return this.#enqueue(storyId, {
        kind: due.kind ?? 'batch-window', reason: due.reason,
        window: evaluation.window, policy: due.trigger,
      }, evaluation)
    }
    if (due.deadlineAt !== null && due.remainingMs !== null && due.remainingMs > 0) {
      this.armAgeTimer(storyId, due.deadlineAt)
    } else {
      this.clearAgeTimer(storyId)
    }
    return { status: 'not-due', reason: due.reason, pending: due.pending, trigger: due.trigger, waitingMs: due.remainingMs }
  }

  // ── 批次年龄钟（与 idle-settle 计时器不同 key，互不覆盖）────────────────────
  ageTimerKey(storyId) { return `age:${String(storyId)}` }

  armAgeTimer(storyId, deadlineAt) {
    const key = this.ageTimerKey(storyId)
    this.clearAgeTimer(storyId)
    const delay = Math.max(0, Math.min(3_600_000, Number(deadlineAt) - nowMs()))
    // 判定用的 now 与这里重新取时钟之间可能已越过 deadline（事件循环抖动/高负载）。
    // 此时旧钟已清掉，绝不能直接 return 丢掉年龄钟——挂 0ms 让回调立刻重算并到期；
    // 期间状态若有变（已入队/窗口撤销），重算会按新状态弃权或重挂。
    const timer = setTimeout(() => {
      this.timers.delete(key)
      if (this.stopped) return
      try {
        // 到期必须重算：期间可能已被 idle-settle / 强制入队 / 撤回收掉窗口。
        const result = this.settlePlan(storyId)
        this.log('age-timer-fired', { storyId, status: result?.status ?? null, reason: result?.reason ?? null })
      } catch (error) {
        this.log('age-timer-failed', { storyId, error: String(error?.message ?? error) })
      }
    }, delay)
    timer.unref?.()
    this.timers.set(key, timer)
    return delay
  }

  clearAgeTimer(storyId) {
    const key = this.ageTimerKey(storyId)
    const timer = this.timers.get(key)
    if (timer) { clearTimeout(timer); this.timers.delete(key) }
  }

  // ── 排队与执行 ────────────────────────────────────────────────────────────
  enqueue(storyId, options) {
    return this.#enqueue(storyId, options)
  }

  #enqueue(storyId, { kind = 'batch-window', reason = '', window = null, windowOnly = false, policy = null } = {}, evaluation = null) {
    if (this.stopped || !this.config.enabled) return { status: 'disabled' }
    // 故事级显式关闭优先于所有排队/恢复入口：关闭后不再排入新的自动模型调用。
    if (!this.storyConfig(storyId).enabled) return { status: 'disabled' }
    const dir = evaluation?.dir ?? this.host.storyDir(storyId)
    const queue = evaluation?.queue ?? this.queueOf(storyId)
    const now = nowMs()
    const { events } = evaluation ?? this.host.readLedger(dir)
    const passes = evaluation?.passes ?? readPasses(dir)
    const nativeEvents = evaluation?.nativeEvents ?? this.nativeEventsFor(storyId)
    const coverage = evaluation?.coverage ?? coverageState(events, passes, { nativeEvents })
    const pending = evaluation?.pending ?? coverage.pending
    const latestPendingSeq = Number(pending.at(-1)?.seq) || 0
    const config = evaluation?.config ?? this.storyConfig(storyId)
    const digest = evaluation?.digest ?? this.pendingDigest(pending, config, nativeEvents)
    // 截断缩窗预算是独立终态：耗尽后同一 pending 形状内保持 abandoned；
    // 只有新事件/新证据指纹/配置变化（摘要改变）才开启一轮新的有界预算。
    const adaptiveLocked = Number(queue.adaptiveBudget) > 0 && Number(queue.adaptiveFailures) >= Number(queue.adaptiveBudget)
    let adaptiveUnlocked = false
    if (adaptiveLocked) {
      const recorded = queue.adaptiveDigest
      const digestChanged = (recorded === null || recorded === undefined) ? pending.length > 0 : recorded !== digest
      if (!digestChanged) return { status: 'abandoned', reason: 'adaptive-budget', failureStreak: queue.failureStreak ?? 0, pending: pending.length }
      adaptiveUnlocked = true
    }
    // 普通失败预算只锁住同一批待整理轮次：出现更新轮次、新的来源证据（迟到原生消息/
    // 绑定恢复）或配置变化才开启一轮新的有界重试。连续失败仍受 maxAttempts 约束。
    const unlockedByNewTurn = failureBudgetUnlockedByNewTurn(queue, latestPendingSeq, digest)
    const effectiveStreak = unlockedByNewTurn ? 0 : (queue.failureStreak ?? 0)
    if (effectiveStreak >= this.config.maxAttempts) {
      return { status: 'abandoned', reason: 'failure-budget', failureStreak: queue.failureStreak, pending: pending.length }
    }
    // 预算耗尽是明确终态：冷却只是退避，不应把 abandoned 延后成 cooldown。
    if ((queue.cooldownUntil ?? 0) > now) return { status: 'cooldown', until: queue.cooldownUntil, pending: pending.length }
    const active = queue.jobs.find(job => ACTIVE.has(job.status))
    if (active) return { status: 'busy', jobId: active.jobId, jobStatus: active.status }
    if (pending.length === 0) return { status: 'no-pending' }
    const every = config.every
    // 提前触发（idle/author-ask）允许不满窗口；周期批次必须够数。
    if (!windowOnly && pending.length < every) return { status: 'below-window', pending: pending.length, every }
    if (adaptiveUnlocked) {
      queue.adaptiveFailures = 0
      queue.adaptiveBudget = null
      queue.adaptiveTurns = null
      queue.adaptiveFrontierSeq = null
      queue.adaptiveDigest = null
    }
    if (unlockedByNewTurn) {
      queue.failureStreak = 0
      queue.failureFrontierSeq = null
      queue.failureDigest = null
    }
    let target = window
    if (target == null) {
      const ceiling = Math.max(every, config.maxTurnsPerBatch)
      const adaptive = Number(queue.adaptiveTurns)
      const limit = Number.isFinite(adaptive) && adaptive > 0 ? Math.min(ceiling, Math.max(1, Math.floor(adaptive))) : ceiling
      const slice = pending.slice(0, limit)
      target = { fromSeq: slice[0].seq, toSeq: slice.at(-1).seq, eventIds: slice.map(event => event.id), turns: slice.length }
    }
    // 已完成的批次实际覆盖过这个窗口的全部事件：不再重复调用。
    // 不能用 fromSeq..toSeq 区间判断：中间被排除的轮次没有被处理。
    const covered = target.eventIds?.length > 0 && target.eventIds.every(id => coverage.coveredIds.has(id))
    if (covered) {
      queue.stats.skippedDuplicate = (queue.stats.skippedDuplicate ?? 0) + 1
      writeQueue(dir, queue)
      this.metrics.skippedDuplicate += 1
      return { status: 'already-covered' }
    }
    const jobId = `sq-${target.fromSeq}-${target.toSeq}-${sha(`${storyId}|${kind}|${target.eventIds.join(',')}`).slice(0, 8)}`
    const dup = queue.jobs.find(job => job.jobId === jobId && ACTIVE.has(job.status))
    if (dup) return { status: 'duplicate-job', jobId }
    const previous = queue.jobs.find(job => job.jobId === jobId)
    // 同一窗口的重试必须复用同一条任务记录：jobId 是窗口指纹，不是尝试编号。
    // 复用能保住 attempts 预算；能走到这里说明预算已因新轮次/手动成功解锁，
    // 此时 abandoned 旧记录重置 attempts 后允许重新尝试。
    if (previous) {
      if (previous.status === 'failed' || previous.status === 'skipped' || previous.status === 'abandoned' || previous.status === 'excluded') {
        if (unlockedByNewTurn || previous.status === 'abandoned' || previous.status === 'excluded') previous.attempts = 0
        previous.status = 'queued'
        previous.error = null
        delete previous.exhausted
        previous.finishedAt = null
        previous.retriedAt = now
        if (policy) previous.trigger = { ...(previous.trigger ?? {}), policy }
        queue.stats.scheduled = (queue.stats.scheduled ?? 0) + 1
        queue.watermarkSeq = this.coveredSeq(passes)
        writeQueue(dir, queue)
        this.metrics.scheduled += 1
        this.log('requeued', { storyId, jobId, kind, attempt: previous.attempts })
        this.pump()
        return { status: 'queued', jobId, reused: true, attempt: previous.attempts }
      }
    }
    const job = {
      jobId,
      kind,
      reason,
      window: { ...target, digest: windowDigest(events, target.eventIds) },
      status: 'queued',
      attempts: 0,
      createdAt: now,
      ledgerSeq: events.at(-1)?.seq ?? 0,
      trigger: { kind, reason, ...(policy ? { policy } : {}) },
    }
    queue.jobs.push(job)
    queue.jobs = queue.jobs.slice(-40)
    queue.stats.scheduled = (queue.stats.scheduled ?? 0) + 1
    queue.watermarkSeq = this.coveredSeq(passes)
    writeQueue(dir, queue)
    this.metrics.scheduled += 1
    this.log('queued', { storyId, jobId, kind, reason, policy, window: job.window })
    this.pump()
    return { status: 'queued', jobId, window: job.window }
  }

  pump() {
    if (this.stopped || !this.config.enabled) return
    if (this.slots >= this.config.maxConcurrent) return
    const storyIds = this.host.listStoryIds()
    // 接班实例等同一故事库的旧实例退出，保留全局并发上限。
    for (const run of liveRuns.values()) {
      if (run.owner === this || !storyIds.includes(run.storyId)) continue
      if (liveRuns.get(resolve(this.host.storyDir(run.storyId))) !== run) continue
      run.successors.add(this)
      return
    }
    for (const storyId of storyIds) {
      if (this.slots >= this.config.maxConcurrent) return
      if (this.inflight.has(storyId)) continue
      // 关闭后即使队列里还留有旧任务也不启动；重新开启后由既有恢复入口再评估。
      if (!this.storyConfig(storyId).enabled) continue
      const dir = this.host.storyDir(storyId)
      const queue = readQueue(dir)
      if (!queue) continue
      const key = resolve(dir)
      if (liveRuns.has(key)) continue
      if (queue.jobs.some(item => item.status === 'running')) continue
      const job = queue.jobs.find(item => item.status === 'queued')
      if (!job) continue
      // 同一 jobId 已经启动过但状态没变，说明状态写盘失败或记录不唯一：停下来，不空转。
      if (this.starting.has(job.jobId)) continue
      this.starting.add(job.jobId)
      this.slots += 1
      const run = { owner: this, storyId, jobId: job.jobId, successors: new Set() }
      liveRuns.set(key, run)
      const running = this.run(storyId, job.jobId).catch(error => {
        this.log('run-crashed', { storyId, jobId: job.jobId, error: String(error?.message ?? error) })
      }).finally(() => {
        this.slots -= 1
        this.inflight.delete(storyId)
        this.starting.delete(job.jobId)
        liveRuns.delete(key)
        for (const successor of run.successors) {
          if (successor.stopped) continue
          try {
            successor.recover(storyId)
            successor.pump()
          } catch (error) {
            successor.log('resume-failed', { storyId, error: String(error?.message ?? error) })
          }
        }
        this.pump()
      })
      this.inflight.set(storyId, running)
    }
  }

  async run(storyId, jobId) {
    const signal = this.shutdown.signal
    if (signal.aborted) return null
    const dir = this.host.storyDir(storyId)
    const queue = this.queueOf(storyId)
    const job = queue.jobs.find(item => item.jobId === jobId && item.status === 'queued')
    if (!job) return null
    const now = nowMs()
    const passes = readPasses(dir)
    const pass = settledPass(passes, job)
    if (pass) {
      this.reconcilePass(queue, job, pass, now)
      queue.watermarkSeq = this.coveredSeq(passes)
      writeQueue(dir, queue)
      return null
    }
    job.status = 'running'
    job.startedAt = now
    job.attempts = (job.attempts ?? 0) + 1
    job.leaseUntil = now + this.config.callTimeoutMs + 30_000
    writeQueue(dir, queue)
    this.log('job-start', { storyId, jobId, attempt: job.attempts, window: job.window })

    const startedAt = nowMs()
    let result = null
    let failure = null
    try {
      signal.throwIfAborted()
      const { events } = this.host.readLedger(dir)
      const validity = windowValidity(events, job.window)
      if (!validity.ok) {
        return this.finish(storyId, jobId, { status: 'stale', error: validity.reason, detail: validity })
      }
      result = await this.host.runPass({
        storyId,
        storyDir: dir,
        windowEvents: job.window.eventIds.map(id => events.find(event => event.id === id)).filter(Boolean),
        triggerKind: job.kind,
        triggerDetail: job.reason,
        signal,
        revalidate: () => {
          // 模型返回后、写批次前再核一次：撤回、漂移、账本被换掉都算失效。
          const latest = this.host.readLedger(dir)
          const check = windowValidity(latest.events, job.window)
          return { ...check, ledgerSeq: latest.lastSeq }
        },
      })
    } catch (error) {
      failure = String(error?.message ?? error)
    }
    if (signal.aborted) return null
    const durationMs = nowMs() - startedAt

    if (failure) return this.finish(storyId, jobId, { status: 'failed', error: failure, durationMs })
    if (!result) return this.finish(storyId, jobId, { status: 'failed', error: 'no-result', durationMs })
    if (result.status === 'ran') {
      return this.finish(storyId, jobId, {
        status: 'completed',
        batchId: result.pass?.batchId ?? null,
        counts: result.pass?.counts ?? null,
        durationMs,
        usage: result.pass?.usage ?? null,
      })
    }
    if (result.status === 'stale') {
      return this.finish(storyId, jobId, { status: 'stale', error: result.reason ?? 'window-invalidated', detail: result.revalidation ?? null, durationMs })
    }
    if (result.status === 'excluded') {
      // A03：全排除（所有候选都不可用/不可验证）已由 runner 持久化完整尝试记录；
      // 不调用模型、不推进水位、不消耗失败/缩窗预算，仅结算任务并尽快重试状态可能变化的项。
      return this.finish(storyId, jobId, {
        status: 'excluded', error: result.reason ?? 'no-verifiable-full-text',
        excluded: result.excluded ?? [], attemptId: result.pass?.attemptId ?? null, durationMs, soft: true,
      })
    }
    if (result.status === 'skipped') {
      // 没有可用全文/没有窗口：不是失败，但也不推进水位；记为 skipped 并给短冷却。
      return this.finish(storyId, jobId, { status: 'skipped', error: result.reason ?? 'skipped', excluded: result.excluded ?? [], durationMs, soft: true })
    }
    return this.finish(storyId, jobId, { status: 'failed', error: result.reason ?? result.status, batchId: result.pass?.batchId ?? null, durationMs })
  }

  finish(storyId, jobId, { status, error = null, batchId = null, counts = null, durationMs = null, detail = null, excluded = null, attemptId = null, soft = false, usage = null }) {
    const dir = this.host.storyDir(storyId)
    const queue = this.queueOf(storyId)
    const job = [...queue.jobs].reverse().find(item => item.jobId === jobId && ['running', 'queued'].includes(item.status))
    if (!job) return null
    const now = nowMs()
    job.status = status
    job.finishedAt = now
    job.error = error
    job.batchId = batchId ?? job.batchId ?? null
    job.result = counts ?? job.result ?? null
    job.durationMs = durationMs
    job.usage = usage ?? job.usage ?? null
    if (detail) job.detail = detail
    if (excluded) job.excluded = excluded
    if (attemptId) {
      job.attemptId = attemptId
      job.excludedAttemptIds = [...new Set([...(Array.isArray(job.excludedAttemptIds) ? job.excludedAttemptIds : []), attemptId])]
    }
    const passes = readPasses(dir)
    const { events } = this.host.readLedger(dir)
    const nativeEvents = this.nativeEventsFor(storyId)
    const pending = pendingTurns(events, passes, { nativeEvents })
    const latestPendingSeq = Number(pending.at(-1)?.seq) || 0
    const digest = this.pendingDigest(pending, this.storyConfig(storyId), nativeEvents)
    queue.watermarkSeq = this.coveredSeq(passes)
    const adaptive = Number(queue.adaptiveTurns) > 0
    let followUp = false
    let adaptiveRetryMs = null
    if (status === 'completed') {
      queue.failureStreak = 0
      queue.failureFrontierSeq = null
      queue.failureDigest = null
      queue.adaptiveFailures = 0
      queue.adaptiveBudget = null
      queue.adaptiveFrontierSeq = null
      queue.adaptiveDigest = null
      queue.cooldownUntil = 0
      if (adaptive) {
        if (pending.length > 0) followUp = true
        else queue.adaptiveTurns = null
      } else {
        queue.adaptiveTurns = null
      }
      queue.lastSettledAt = now
      queue.stats.ran = (queue.stats.ran ?? 0) + 1
      this.metrics.ran += 1
    } else if (status === 'stale' || status === 'skipped') {
      // 窗口失效/无可用全文：不推进水位。但连续 stale 也要吃退避预算，
      // 否则同一个窗口会在 pump 里被反复重跑（撤回不改变 pending 时尤其明显）。
      // 这是非截断失败：清掉截断自适应残留，失败预算只锁到当前窗口末端。
      queue.failureStreak = (queue.failureStreak ?? 0) + 1
      queue.failureFrontierSeq = Math.max(latestPendingSeq, Number(job.window?.toSeq) || 0)
      queue.failureDigest = digest
      queue.adaptiveFailures = 0
      queue.adaptiveBudget = null
      queue.adaptiveTurns = null
      queue.adaptiveFrontierSeq = null
      queue.adaptiveDigest = null
      queue.cooldownUntil = now + this.backoffMs(queue.failureStreak)
      queue.stats.stale = (queue.stats.stale ?? 0) + 1
      this.metrics.stale += 1
      if ((queue.failureStreak ?? 0) >= this.config.maxAttempts) job.exhausted = true
    } else if (status === 'excluded') {
      // A03：全排除尝试是软结果。历史审计记录已由 runner 追加；队列只结算任务，
      // 不触碰水位/失败预算/缩窗预算/冷却，避免永久坏项耗尽预算阻塞后续正常事件。
      queue.stats.excluded = (queue.stats.excluded ?? 0) + 1
      this.metrics.excluded = (this.metrics.excluded ?? 0) + 1
    } else {
      queue.stats.failed = (queue.stats.failed ?? 0) + 1
      // 只有真正的 max-tokens 截断才进入缩窗自适应；aborted / tool-calls /
      // missing-finish 等其它不完整输出属于普通失败，走失败退避预算。
      const truncated = /incomplete-output:max-tokens/.test(String(error ?? ''))
      if (truncated) {
        const turns = Math.max(1, Number(job.window?.turns) || (job.window?.eventIds?.length ?? 0))
        if (!(Number(queue.adaptiveFailures) > 0)) {
          // 第一次截断时按原窗口大小一次性定预算，覆盖后续每次减半，并保留
          // maxAttempts 次最小窗口尝试；减到 1 轮后也不能无限重试。
          queue.adaptiveBudget = Math.max(1, Math.ceil(Math.log2(Math.max(2, turns))) + this.config.maxAttempts)
        }
        queue.adaptiveFailures = (Number(queue.adaptiveFailures) || 0) + 1
        queue.adaptiveTurns = Math.max(1, Math.floor(turns / 2))
        queue.adaptiveFrontierSeq = Math.max(latestPendingSeq, Number(job.window?.toSeq) || 0)
        queue.adaptiveDigest = digest
      } else {
        // 非截断失败必须清掉截断缩窗状态（CHANGELOG 合同），否则下一次截断
        // 会沿用旧预算/旧缩窗轮数；失败预算的锁只覆盖当前待整理边界。
        queue.adaptiveFailures = 0
        queue.adaptiveBudget = null
        queue.adaptiveTurns = null
        queue.adaptiveFrontierSeq = null
        queue.adaptiveDigest = null
        queue.failureStreak = (queue.failureStreak ?? 0) + 1
        queue.failureFrontierSeq = Math.max(latestPendingSeq, Number(job.window?.toSeq) || 0)
        queue.failureDigest = digest
      }
      // 截断缩窗预算本身已包含最小窗口的 maxAttempts 次尝试；同一窗口在跨
      // 缩窗链重试时不能再用 per-job attempts 提前截断，否则新回合解锁的一轮
      // 预算会在中途被旧 attempts 计数误判为耗尽（A03）。
      const exhausted = truncated
        ? queue.adaptiveFailures >= queue.adaptiveBudget
        : (job.attempts ?? 0) >= this.config.maxAttempts
      if (exhausted) {
        job.status = 'abandoned'
        queue.stats.abandoned = (queue.stats.abandoned ?? 0) + 1
        // 缩窗预算耗尽时把故事级门禁一并关上：否则只改一个 pending 形状就会
        // 产生新 jobId，在冷却后绕过同一窗口的 abandoned 记录再调用一次。
        if (truncated) {
          queue.failureStreak = Math.max(Number(queue.failureStreak) || 0, this.config.maxAttempts)
          queue.failureFrontierSeq = Math.max(latestPendingSeq, Number(job.window?.toSeq) || 0)
          queue.failureDigest = digest
        }
      }
      queue.cooldownUntil = now + this.backoffMs(truncated ? queue.adaptiveFailures : queue.failureStreak)
      if (!exhausted && truncated) {
        // 截断缩窗后的重试仍受冷却和失败预算约束，但不需要等下一轮用户输入才启动。
        // 若不挂这个钟，整个尾窗会在最后一次生成后一直 pending。
        adaptiveRetryMs = Math.max(0, queue.cooldownUntil - nowMs())
      }
      this.metrics.failed += 1
    }
    writeQueue(dir, queue)
    this.log('job-finish', {
      storyId, jobId, status: job.status, batchId: job.batchId, error,
      attempts: job.attempts, durationMs, watermarkSeq: queue.watermarkSeq,
      cooldownUntil: queue.cooldownUntil, failureStreak: queue.failureStreak,
    })
    if (status === 'completed') {
      try { this.host.rebuildKnowledge(storyId) } catch (rebuildError) {
        this.log('rebuild-failed', { storyId, error: String(rebuildError?.message ?? rebuildError) })
      }
    }
    const adaptiveKey = `adaptive:${storyId}`
    const pendingAdaptiveTimer = this.timers.get(adaptiveKey)
    if (pendingAdaptiveTimer) { clearTimeout(pendingAdaptiveTimer); this.timers.delete(adaptiveKey) }
    if (followUp && !this.stopped) {
      // 截断后的缩窗只消化了前缀；余下的到期尾窗继续按缩小窗口处理。
      // 这里仅接续同一批已到期的积压，不改变正常调度时钟或并发上限。
      const key = adaptiveKey
      const timer = setTimeout(() => {
        this.timers.delete(key)
        if (this.stopped) return
        try {
          this.enqueue(storyId, { kind: 'batch-window', reason: 'adaptive-split-continuation', windowOnly: true })
        } catch (error) {
          this.log('adaptive-continuation-failed', { storyId, error: String(error?.message ?? error) })
        }
      }, 0)
      timer.unref?.()
      this.timers.set(key, timer)
    } else if (adaptiveRetryMs !== null && !this.stopped) {
      const key = adaptiveKey
      const timer = setTimeout(() => {
        this.timers.delete(key)
        if (this.stopped) return
        try {
          const result = this.enqueue(storyId, { kind: 'batch-window', reason: 'adaptive-split-retry', windowOnly: true })
          if (result?.status === 'cooldown') {
            const remaining = Math.max(0, Number(result.until) - nowMs())
            this.adaptiveRetry(storyId, remaining)
          }
        } catch (error) {
          this.log('adaptive-retry-failed', { storyId, error: String(error?.message ?? error) })
        }
      }, adaptiveRetryMs)
      timer.unref?.()
      this.timers.set(key, timer)
    }
    const excludedKey = `excluded:${storyId}`
    const pendingExcludedTimer = this.timers.get(excludedKey)
    if (pendingExcludedTimer) { clearTimeout(pendingExcludedTimer); this.timers.delete(excludedKey) }
    if (status === 'excluded' && !this.stopped) {
      // A03：全排除尝试后，若被尝试的事件仍因"暂时不可用"留在 pending，
      // 立刻做有限重试（同一指纹最多 EXCLUDED_RETRY_LIMIT 次，随后 deferred）；
      // 若它们已让出窗口，再让正常调度处理已经可用的后续事件。
      const stillPending = (job.window?.eventIds ?? []).some(id => pending.some(event => event.id === id))
      const timer = setTimeout(() => {
        this.timers.delete(excludedKey)
        if (this.stopped) return
        try {
          if (stillPending) {
            const result = this.enqueue(storyId, { kind: job.kind, reason: 'excluded-retry', windowOnly: true })
            if (result?.status === 'cooldown') this.armCooldownRetry(storyId, Math.max(0, Number(result.until) - nowMs()))
          } else if (pending.length > 0) {
            this.settlePlan(storyId)
          }
        } catch (error) {
          this.log('excluded-followup-failed', { storyId, error: String(error?.message ?? error) })
        }
      }, 0)
      timer.unref?.()
      this.timers.set(excludedKey, timer)
    }
    return { status: job.status, job, queue }
  }

  armCooldownRetry(storyId, delayMs) {
    if (this.stopped) return
    const key = `cooldown:${storyId}`
    const existing = this.timers.get(key)
    if (existing) { clearTimeout(existing); this.timers.delete(key) }
    const timer = setTimeout(() => {
      this.timers.delete(key)
      if (this.stopped) return
      try {
        const result = this.settlePlan(storyId)
        if (result?.status === 'cooldown') {
          this.armCooldownRetry(storyId, Math.max(0, Number(result.until) - nowMs()))
        }
      } catch (error) {
        this.log('cooldown-retry-failed', { storyId, error: String(error?.message ?? error) })
      }
    }, Math.max(0, delayMs))
    timer.unref?.()
    this.timers.set(key, timer)
  }

  adaptiveRetry(storyId, delayMs) {
    if (this.stopped) return
    const key = `adaptive:${storyId}`
    clearTimeout(this.timers.get(key))
    const timer = setTimeout(() => {
      this.timers.delete(key)
      if (this.stopped) return
      try {
        const result = this.enqueue(storyId, { kind: 'batch-window', reason: 'adaptive-split-retry', windowOnly: true })
        if (result?.status === 'cooldown') {
          this.adaptiveRetry(storyId, Math.max(0, Number(result.until) - nowMs()))
        }
      } catch (error) {
        this.log('adaptive-retry-failed', { storyId, error: String(error?.message ?? error) })
      }
    }, Math.max(0, delayMs))
    timer.unref?.()
    this.timers.set(key, timer)
  }

  // ── 小工具 ────────────────────────────────────────────────────────────────
  queueOf(storyId) {
    return readQueue(this.host.storyDir(storyId)) ?? emptyQueue(storyId)
  }

  coveredSeq(passes) {
    return coveredSeq(passes)
  }

  backoffMs(streak) {
    const factor = Math.max(0, (Number(streak) || 1) - 1)
    return Math.min(this.config.cooldownMaxMs, this.config.cooldownBaseMs * 3 ** factor)
  }

  storyIdleGrace(storyId) {
    const override = this.host.idleGraceMs?.(storyId)
    return Number.isFinite(override) ? Math.max(0, override) : this.config.idleGraceMs
  }

  clearTimer(storyId) {
    const timer = this.timers.get(storyId)
    if (timer) { clearTimeout(timer); this.timers.delete(storyId) }
  }

  /** 测试/诊断：等待当前全部后台任务结束（不改变调度决策）。 */
  async drain() {
    while (this.inflight.size > 0) {
      await Promise.allSettled([...this.inflight.values()])
    }
    return this.metrics
  }
}

/** 队列事件的 JSONL 审计（与批次日志分开：这里是调度，不是认知）。 */
export function appendQueueLog(storyDir, line) {
  try {
    mkdirSync(storyDir, { recursive: true })
    appendFileSync(join(storyDir, 'semantic-queue.log.jsonl'), `${JSON.stringify(line)}\n`, 'utf8')
  } catch {}
}

export function listStoryDirs(root) {
  try {
    return readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => join(root, entry.name))
  } catch { return [] }
}
