/**
 * M1 · 5–8 轮弹性触发策略（纯判定：不读磁盘、不发请求、不写状态）。
 *
 * ── 与 M0 的 120s idle-settle 是两条互相独立的钟 ────────────────────────────
 *   idle-settle（M0 已有，本轮不改）：量「最后一轮之后静默了多久」。
 *     agent/status=idle 起表，任何新轮次（noteTurn / noteBusy）都撤表重来；
 *     到期允许结算不足 minRounds 的尾窗（windowOnly），属于"暂停尾窗结算"。
 *   batch-age（M1 新增）：量「当前未整理批次从第一条轮次起已经开了多久」。
 *     起点是 pending[0].recordedAt；新轮次不重置，只有批次被成功结算、
 *     coveredSeq 前进、窗口首事件变化时才自动前移（＝批次重置）。
 *     只在 minRounds ≤ pending < maxRounds 生效，默认 180s。
 *   forced（M1 新增）：pending ≥ maxRounds 立即入队，不等任何时间阈值。
 *
 * 三者最终都汇入同一个 enqueue()：ACTIVE 单任务、jobId 窗口指纹、
 * already-covered、failureStreak / cooldown 共同保证同一窗口最多一次模型调用。
 * 因为 idleGraceMs(120s) < batchAgeMs(180s)，暂停时通常先由 idle-settle 结算；
 * 年龄钟到期若发现 pending 已为 0 或窗口已被覆盖，直接弃权，不产生第二次调用。
 *
 * ── 轮次计数 ──────────────────────────────────────────────────────────────
 *   pendingTurns(ledger, passes) 的长度：已提交、未被撤回、seq > coveredSeq 的
 *   turn 事件数（coveredSeq 只由 status==='ran' 的批次推进）。即"距上次成功整理
 *   累计的未整理轮数"，不是故事的绝对轮号。撤回会让计数减少，不会倒填。
 */
export const DEFAULT_ELASTIC = {
  minRounds: 5,
  maxRounds: 8,
  batchAgeMs: 180_000,
}

/** 只做范围收敛；0 是合法值（等价 M0 固定周期触发，用于回归与显式配置）。 */
export function elasticConfig(overrides = {}) {
  const raw = { ...DEFAULT_ELASTIC, ...(overrides ?? {}) }
  const positiveInt = (value, fallback) => {
    const n = Number(value)
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
  }
  const config = {
    minRounds: Math.max(1, Math.min(40, positiveInt(raw.minRounds, DEFAULT_ELASTIC.minRounds))),
    maxRounds: Math.max(1, Math.min(40, positiveInt(raw.maxRounds, DEFAULT_ELASTIC.maxRounds))),
    batchAgeMs: DEFAULT_ELASTIC.batchAgeMs,
  }
  const age = Number(raw.batchAgeMs)
  config.batchAgeMs = Number.isFinite(age) ? Math.max(0, Math.min(3_600_000, Math.floor(age))) : DEFAULT_ELASTIC.batchAgeMs
  // 强制上限必须严格大于下界，否则"5–7 轮区间"为空，forced 会退化为 minRounds 触发。
  config.maxRounds = Math.max(config.maxRounds, Math.min(40, config.minRounds + 1))
  return config
}

/**
 * 时间起点：当前未整理窗口第一条 turn 事件的 recordedAt（批次打开时刻）。
 * 真实账本 store.js 的 appendEvent 会写 recordedAt；旧/合成账本缺该字段时
 * 回退到队列的 batchStartedAt（由 noteTurn 维护）。两者皆无则返回 null，
 * 此时关闭基于时间的触发（fail-closed），只保留 forced 与 idle-settle，
 * 避免"没有时间证据却反复到期"放大成本。
 */
export function batchStartOf(pending = [], queue = null) {
  const first = pending?.[0]
  if (!first) return null
  const fromEvent = Number(first.recordedAt)
  if (Number.isFinite(fromEvent) && fromEvent > 0) return fromEvent
  const fromQueue = Number(queue?.batchStartedAt)
  if (Number.isFinite(fromQueue) && fromQueue > 0) return fromQueue
  return null
}

/**
 * @param {object} input
 * @param {number} input.pendingCount   未整理轮数
 * @param {number|null} input.batchStartedAt  批次打开时刻（毫秒），null = 无时间证据
 * @param {number} input.now            当前时刻（毫秒），由调用方注入以便确定性测试
 * @param {object} input.config         elasticConfig 结果
 * @returns {{due:boolean, kind:string|null, trigger:string, reason:string,
 *            pending:number, ageMs:number|null, deadlineAt:number|null,
 *            remainingMs:number|null}}
 */
export function elasticDecision({ pendingCount = 0, batchStartedAt = null, now = Date.now(), config = DEFAULT_ELASTIC } = {}) {
  const c = elasticConfig(config)
  const n = Math.max(0, Number(pendingCount) || 0)
  const base = { pending: n, ageMs: null, deadlineAt: null, remainingMs: null }

  if (n === 0) {
    return { ...base, due: false, kind: null, trigger: 'no-pending', reason: 'elastic-no-pending' }
  }
  if (n < c.minRounds) {
    return { ...base, due: false, kind: null, trigger: 'below-min',
      reason: `elastic-below-min:pending=${n}<minRounds=${c.minRounds}` }
  }
  if (n >= c.maxRounds) {
    const age = batchStartedAt === null ? null : Math.max(0, now - Number(batchStartedAt))
    return { ...base, due: true, kind: 'batch-window', trigger: 'forced', ageMs: age, deadlineAt: now, remainingMs: 0,
      reason: `elastic-force:pending=${n}>=maxRounds=${c.maxRounds}` }
  }

  // minRounds ≤ n < maxRounds：结合批次年龄判断
  if (c.batchAgeMs <= 0) {
    // 0 = 显式关闭时间等待，退化为 M0 的"够 minRounds 就触发"。
    return { ...base, due: true, kind: 'batch-window', trigger: 'age-disabled', deadlineAt: now, remainingMs: 0,
      reason: `elastic-age-disabled:pending=${n} batchAgeMs=0` }
  }
  if (batchStartedAt === null || !Number.isFinite(Number(batchStartedAt))) {
    return { ...base, due: false, kind: null, trigger: 'no-age-evidence',
      reason: `elastic-no-age-evidence:pending=${n} (no batch-start timestamp)` }
  }
  const start = Number(batchStartedAt)
  const age = Math.max(0, now - start)
  const deadlineAt = start + c.batchAgeMs
  if (age >= c.batchAgeMs) {
    return { ...base, due: true, kind: 'batch-window', trigger: 'age', ageMs: age, deadlineAt, remainingMs: 0,
      reason: `elastic-age:age=${age}ms>=batchAgeMs=${c.batchAgeMs}ms pending=${n}` }
  }
  return { ...base, due: false, kind: null, trigger: 'waiting-age', ageMs: age, deadlineAt,
    remainingMs: c.batchAgeMs - age,
    reason: `elastic-wait:pending=${n} age=${age}ms<batchAgeMs=${c.batchAgeMs}ms` }
}
