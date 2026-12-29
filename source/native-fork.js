/**
 * SEKAI · M3-A：DSH 原生 Session Fork ↔ 领域故事的最小可靠绑定。
 *
 * 设计前提（M2 §6 C-01..C-10 + M3-A `m3a-seq-correspondence.mjs` 的核实结论）：
 *  - DSH 不持久化父子谱系，子 header 没有父 sessionId → 由本模块自行持久化。
 *  - atSeq 是 Session event seq；story ledger seq 是账本行号。两套坐标系
 *    **无可靠、完备、双向映射**（已确定性核实：CORRESPONDENCE_UNPROVABLE）。
 *    因此本模块绝不把 atSeq 倒填成 branchPoint.ledgerSeq，绝不按 atSeq
 *    截断/继承账本；任何此类请求一律安全拒绝。
 *  - 持久边界只用 inheritedEventCount（宿主持久化为 seedLength）。
 *    firstLiveSeq / firstLifecycleSeq 是进程内值，冷恢复会变，禁止作为边界。
 *  - 新分支必须是独立故事，零继承父的可变状态（账本/知识/场景/状态/批次日志）。
 *  - 只有 SEKAI 主动 prepare 过的 fork 才能被 claim；外部来源不明的 fork
 *    只登记 unclaimed 审计，不自动认领、不创建故事、不写绑定。
 *
 * 本模块只依赖 node 内置模块，全部外部能力由回调注入，便于确定性测试。
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const FORK_BINDING_FILE = 'native-fork-bindings.json'
export const FORK_BINDING_SCHEMA = 'sekai-native-fork-binding/1'
export const FORK_SOURCE_SEKAI = 'sekai-initiated'
export const DURABLE_BOUNDARY = 'inheritedEventCount'

/**
 * 允许出现在新分支故事目录里的文件（其余一律视为"继承了切点之后的可变状态"）。
 *
 * M9 起 `world.json` 在列：它是**世界常识资料**（地点/别名/邻近/条目），不是
 * 切点之后的可变剧情状态——子故事继承的是「这个世界通常什么样」，不是「此刻发生了什么」。
 * 关键限制由创建侧（`createNativeForkStory`）承担：复制时**必须把日期锚点清为未确认**，
 * 子故事不得继承父故事的最新日期。`ledger/proposals/knowledge/scene/state/snapshots`
 * 仍然一律禁止继承。
 */
export const ALLOWED_CHILD_FILES = Object.freeze(['story.json', 'state.md', 'scene.json', 'world.json', 'prologue.md', 'opening-materials.json'])
/** 明确禁止继承的可变状态 / 批次日志（M3-A 严格限制）。 */
export const FORBIDDEN_CHILD_FILES = Object.freeze([
  'ledger.jsonl', 'proposals.jsonl', 'knowledge.json',
  'semantic-queue.json', 'semantic-passes.jsonl', 'snapshots',
])

/** 出现任一字段即表示调用方试图做「切点映射 / 可变状态继承」，必须拒绝。 */
const CUTOFF_INTENT_FIELDS = Object.freeze([
  'ledgerCutoffSeq', 'cutoffLedgerSeq', 'ledgerSeq', 'branchPoint', 'mapAtSeqToLedgerSeq',
  'inheritLedger', 'inheritHistory', 'inheritKnowledge', 'inheritScene', 'inheritState',
  'inheritBatchLogs', 'inheritSemanticQueue', 'inheritPasses', 'inheritMutableState',
  'copyMutableState', 'copyMutableFiles', 'truncateLedgerAtAtSeq',
])

export const FORK_REFUSAL = Object.freeze({
  CUTOFF_MAPPING_UNPROVABLE: 'E_CUTOFF_MAPPING_UNPROVABLE',
  MUTABLE_STATE_INHERIT: 'E_MUTABLE_STATE_INHERIT_REJECTED',
  MISSING_DURABLE_BOUNDARY: 'E_MISSING_DURABLE_BOUNDARY',
  EPHEMERAL_BOUNDARY: 'E_EPHEMERAL_BOUNDARY_REJECTED',
  UNTRUSTED_FORK_SOURCE: 'E_UNTRUSTED_FORK_SOURCE',
  PARENT_SESSION_UNBOUND: 'E_PARENT_SESSION_UNBOUND',
  INVALID_SESSION_IDENTITY: 'E_INVALID_SESSION_IDENTITY',
  INVALID_AT_SEQ: 'E_INVALID_AT_SEQ',
  INVALID_INTENT: 'E_INVALID_INTENT',
  CUTOFF_MISMATCH: 'E_CUTOFF_MISMATCH',
  ALREADY_CLAIMED: 'E_ALREADY_CLAIMED',
  ADOPT_REPLAY_MISMATCH: 'E_ADOPT_REPLAY_MISMATCH',
  CHILD_ALREADY_BOUND: 'E_CHILD_ALREADY_BOUND',
  NON_INDEPENDENT_STORY: 'E_NON_INDEPENDENT_STORY',
  MISSING_FILE_AUDIT: 'E_MISSING_FILE_AUDIT',
})

export class NativeForkRefusal extends Error {
  constructor(code, reason, detail = {}) {
    super(`${code}: ${reason}`)
    this.name = 'NativeForkRefusal'
    this.code = code
    this.reason = reason
    this.detail = detail
  }
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const isSafeId = value => typeof value === 'string' && SAFE_ID.test(value) && value.trim() !== ''
const isNonNegativeInt = value => Number.isInteger(value) && value >= 0

/**
 * 安全拒绝闸门：任何「按 atSeq 推导账本切点 / 继承可变状态」的意图都在此失败。
 * 这是 M3-A 目标 4「无法证明切点对应关系时必须安全拒绝，禁止猜测」的代码落点。
 */
export function assertNoCutoffMapping(input = {}) {
  const present = CUTOFF_INTENT_FIELDS.filter(key => input[key] !== undefined && input[key] !== null && input[key] !== false)
  if (present.length > 0) {
    throw new NativeForkRefusal(
      FORK_REFUSAL.CUTOFF_MAPPING_UNPROVABLE,
      'atSeq 与 story ledger seq 无可靠映射；禁止按 Session 切点截断/继承账本或倒填 branchPoint.ledgerSeq',
      { rejectedFields: present, verdict: 'CORRESPONDENCE_UNPROVABLE', action: 'refused-not-guessed' },
    )
  }
  return true
}

/**
 * 规范化持久边界：只接受 inheritedEventCount（可选 seedLength 交叉核对）。
 * firstLiveSeq / firstLifecycleSeq 一律丢弃并留审计，绝不作边界。
 */
export function normalizeDurableBoundary(input = {}) {
  if (input.boundarySource === 'firstLiveSeq' || input.firstLiveSeqAsBoundary === true || input.boundarySource === 'firstLifecycleSeq') {
    throw new NativeForkRefusal(
      FORK_REFUSAL.EPHEMERAL_BOUNDARY,
      'firstLiveSeq / firstLifecycleSeq 不持久化（冷恢复会变），不得作为继承边界',
      { rejected: input.boundarySource ?? 'firstLiveSeqAsBoundary' },
    )
  }
  if (!isNonNegativeInt(input.inheritedEventCount)) {
    throw new NativeForkRefusal(
      FORK_REFUSAL.MISSING_DURABLE_BOUNDARY,
      'claim 必须提供非负整数 inheritedEventCount（宿主持久化 seedLength）；不接受 firstLiveSeq 代替',
      { got: input.inheritedEventCount ?? null, accepted: DURABLE_BOUNDARY },
    )
  }
  const seedLength = input.seedLength === undefined ? input.inheritedEventCount : input.seedLength
  if (!isNonNegativeInt(seedLength) || seedLength !== input.inheritedEventCount) {
    throw new NativeForkRefusal(
      FORK_REFUSAL.CUTOFF_MISMATCH,
      'seedLength 必须等于 inheritedEventCount（M2 实测：seedLength 持久化该值）',
      { inheritedEventCount: input.inheritedEventCount, seedLength },
    )
  }
  const ignoredEphemeralBoundaries = []
  for (const key of ['firstLiveSeq', 'firstLifecycleSeq']) {
    if (input[key] !== undefined) ignoredEphemeralBoundaries.push(key)
  }
  return {
    inheritedEventCount: input.inheritedEventCount,
    seedLength,
    durableBoundary: DURABLE_BOUNDARY,
    ignoredEphemeralBoundaries,
  }
}

/** 公开视图：不泄漏内部索引字段。 */
function publicRecord(record) {
  if (!record) return null
  const { _index, ...rest } = record
  return { ...rest }
}

/**
 * 原生 Fork 绑定注册表。
 *
 * @param {object} deps
 * @param {string} deps.dataDir SEKAI 数据目录（写 native-fork-bindings.json）
 * @param {(storyId:string)=>number} deps.readLedgerSeq 读父账本水位（仅观测）
 * @param {(sessionId:string)=>({storyId:string}|null)} deps.getBinding 查会话绑定
 * @param {(normalized:object)=>Promise<string>} deps.createForkStory 创建独立空故事，返回 storyId
 * @param {(storyId:string)=>string[]} deps.listStoryFiles 列出故事目录文件（强制零复制审计）
 * @param {(sessionId:string, storyId:string)=>Promise<void>} deps.bind 写会话↔故事绑定
 */
export class NativeForkRegistry {
  constructor(deps = {}) {
    this.dataDir = deps.dataDir
    if (!this.dataDir) throw new Error('NativeForkRegistry requires dataDir')
    this.deps = deps
    this.file = join(this.dataDir, FORK_BINDING_FILE)
    this.records = new Map()
    this.byChildSession = new Map()
    this.diagnostics = []
    this.now = deps.now ?? (() => Date.now())
    this.pendingWrite = Promise.resolve()
  }

  withWrite(operation) {
    const result = this.pendingWrite.then(operation)
    this.pendingWrite = result.catch(() => {})
    return result
  }

  /** 重启恢复：从持久化文件重建内存索引；坏记录 fail-closed 跳过并记诊断。 */
  reload() {
    this.records = new Map()
    this.byChildSession = new Map()
    this.diagnostics = []
    if (!existsSync(this.file)) return { restored: 0, diagnostics: [] }
    let data
    try {
      data = JSON.parse(readFileSync(this.file, 'utf8'))
    } catch (error) {
      this.diagnostics.push({ kind: 'corrupt-file', message: String(error?.message ?? error) })
      return { restored: 0, diagnostics: this.diagnostics }
    }
    if (data?.schema !== FORK_BINDING_SCHEMA || !Array.isArray(data.records)) {
      this.diagnostics.push({ kind: 'schema-mismatch', schema: data?.schema ?? null })
      return { restored: 0, diagnostics: this.diagnostics }
    }
    for (const record of data.records) {
      if (!record || typeof record.intentId !== 'string' || !['prepared', 'claimed', 'unclaimed'].includes(record.status)) {
        this.diagnostics.push({ kind: 'skipped-record', intentId: record?.intentId ?? null })
        continue
      }
      this.records.set(record.intentId, record)
      if (record.status === 'claimed' && typeof record.childSessionId === 'string') {
        this.byChildSession.set(record.childSessionId, record.intentId)
      }
    }
    return { restored: this.records.size, diagnostics: this.diagnostics }
  }

  async persist(records = this.records) {
    await mkdir(dirname(this.file), { recursive: true })
    const tmp = `${this.file}.${process.pid}.${randomUUID()}.tmp`
    await writeFile(tmp, `${JSON.stringify({ version: 1, schema: FORK_BINDING_SCHEMA, records: [...records.values()] }, null, 2)}\n`, 'utf8')
    await rename(tmp, this.file)
  }

  // Called by the archive purge while holding this registry's write lock.
  async removeRecords(intentIds) {
    if (!intentIds.length) return
    const records = new Map(this.records)
    for (const id of intentIds) records.delete(id)
    await this.persist(records)
    for (const id of intentIds) {
      const record = this.records.get(id)
      if (this.byChildSession.get(record?.childSessionId) === id) this.byChildSession.delete(record.childSessionId)
    }
    this.records = records
  }

  list() {
    return [...this.records.values()].map(publicRecord)
  }

  get(childSessionId) {
    const intentId = this.byChildSession.get(String(childSessionId))
    return intentId ? publicRecord(this.records.get(intentId)) : null
  }

  status() {
    const records = [...this.records.values()]
    return {
      schema: FORK_BINDING_SCHEMA,
      file: FORK_BINDING_FILE,
      total: records.length,
      prepared: records.filter(r => r.status === 'prepared').length,
      claimed: records.filter(r => r.status === 'claimed').length,
      unclaimed: records.filter(r => r.status === 'unclaimed').length,
      durableBoundary: DURABLE_BOUNDARY,
      ledgerBoundaryMapped: false,
      diagnostics: this.diagnostics,
    }
  }

  /**
   * SEKAI 主动发起 native fork 之前登记意图。
   * 只登记「两套坐标系各自的可观测事实」，不做任何映射、不复制任何东西。
   */
  prepare(input = {}) {
    return this.withWrite(() => this.prepareRecord(input))
  }

  async prepareRecord(input) {
    const sourceKind = input.sourceKind ?? FORK_SOURCE_SEKAI
    if (sourceKind !== FORK_SOURCE_SEKAI) {
      throw new NativeForkRefusal(FORK_REFUSAL.UNTRUSTED_FORK_SOURCE, '只接受 SEKAI 主动发起的 native fork 登记', { sourceKind })
    }
    assertNoCutoffMapping(input)
    const parentSessionId = String(input.parentSessionId ?? '')
    if (!isSafeId(parentSessionId)) throw new NativeForkRefusal(FORK_REFUSAL.INVALID_SESSION_IDENTITY, '缺少合法的 parentSessionId')
    if (!isNonNegativeInt(input.atSeq)) throw new NativeForkRefusal(FORK_REFUSAL.INVALID_AT_SEQ, 'atSeq 必须是非负整数（Session 域切点）', { atSeq: input.atSeq ?? null })
    if (typeof this.deps.getBinding !== 'function') throw new NativeForkRefusal(FORK_REFUSAL.UNTRUSTED_FORK_SOURCE, '未接线：缺少会话绑定读取器')
    const parentBinding = this.deps.getBinding(parentSessionId)
    if (!parentBinding?.storyId) throw new NativeForkRefusal(FORK_REFUSAL.PARENT_SESSION_UNBOUND, '父会话尚未绑定故事，无法建立可核验的来源', { parentSessionId })

    const parentStoryId = String(parentBinding.storyId)
    const ledgerWatermarkAtFork = typeof this.deps.readLedgerSeq === 'function'
      ? Number(this.deps.readLedgerSeq(parentStoryId)) || 0
      : null
    const intentId = `nfk-${randomUUID()}`
    const record = {
      schema: FORK_BINDING_SCHEMA,
      intentId,
      status: 'prepared',
      sourceKind: FORK_SOURCE_SEKAI,
      parentSessionId,
      parentStoryId,
      atSeq: input.atSeq,
      ledgerWatermarkAtFork,
      ledgerBoundaryMapped: false,
      boundaryNote: 'atSeq 属 Session 域，ledgerWatermarkAtFork 属账本域；两者均为 fork 时刻的独立观测值，不存在切点映射',
      preparedAt: this.now(),
    }
    await this.persist(new Map(this.records).set(intentId, record))
    this.records.set(intentId, record)
    return publicRecord(record)
  }

  /**
   * B05 崩溃窗口对账：`bind` 已写、registry 仍为 prepared 时，仅当已绑定故事自身的
   * 谱系元数据逐项证明属于本次 intent/父会话/切点/持久边界，才把它视为同一次认领的残留。
   * 任一字段不可信或文件审计不通过都返回 null，由调用方按正常 `E_CHILD_ALREADY_BOUND` 拒绝。
   */
  inspectPreparedResidual(record, input, childSessionId, binding) {
    try {
      const storyId = String(binding?.storyId ?? '')
      if (!record || record.status !== 'prepared' || !isSafeId(storyId)) return null
      if (typeof this.deps.readForkStory !== 'function') return null
      const story = this.deps.readForkStory(storyId)
      const lineage = story?.nativeFork
      if (!lineage || typeof lineage !== 'object') return null
      const boundary = normalizeDurableBoundary(input)
      const proven = story.id === storyId
        && story.nativeForkOf === record.parentStoryId
        && lineage.intentId === record.intentId
        && lineage.sourceKind === FORK_SOURCE_SEKAI
        && lineage.parentSessionId === record.parentSessionId
        && lineage.childSessionId === childSessionId
        && lineage.atSeq === record.atSeq
        && lineage.inheritedEventCount === boundary.inheritedEventCount
        && lineage.seedLength === boundary.seedLength
        && lineage.durableBoundary === DURABLE_BOUNDARY
        && lineage.ledgerBoundaryMapped === false
        && lineage.ledgerWatermarkAtFork === record.ledgerWatermarkAtFork
      if (!proven) return null
      const audit = this.auditChildStory(storyId, record.parentStoryId, childSessionId)
      return { storyId, files: audit.files }
    } catch {
      return null
    }
  }

  /** 全部前置校验；不产生任何副作用。 */
  validateClaim(input = {}, options = {}) {
    assertNoCutoffMapping(input)
    const intentId = String(input.intentId ?? '')
    if (intentId === '') throw new NativeForkRefusal(FORK_REFUSAL.INVALID_INTENT, '缺少 intentId（SEKAI 主动发起的凭证）')
    const record = this.records.get(intentId)
    if (!record) {
      throw new NativeForkRefusal(FORK_REFUSAL.UNTRUSTED_FORK_SOURCE, '找不到 SEKAI 主动登记的 fork 意图；外部插件发起的 fork 不自动认领', { intentId })
    }
    if (record.status !== 'prepared') {
      throw new NativeForkRefusal(FORK_REFUSAL.ALREADY_CLAIMED, `意图状态为 ${record.status}，不能重复认领`, { intentId, status: record.status })
    }
    if (input.sourceKind !== undefined && input.sourceKind !== record.sourceKind) {
      throw new NativeForkRefusal(FORK_REFUSAL.UNTRUSTED_FORK_SOURCE, '来源标记与登记不符', { sourceKind: input.sourceKind })
    }
    if (!isNonNegativeInt(input.atSeq) || input.atSeq !== record.atSeq) {
      throw new NativeForkRefusal(FORK_REFUSAL.CUTOFF_MISMATCH, 'claim 的 atSeq 必须与 prepare 登记的 Session 切点一致（禁止猜测切点）', { expected: record.atSeq, got: input.atSeq ?? null })
    }
    const childSessionId = String(input.childSessionId ?? '')
    if (!isSafeId(childSessionId)) throw new NativeForkRefusal(FORK_REFUSAL.INVALID_SESSION_IDENTITY, '缺少合法的 childSessionId')
    if (childSessionId === record.parentSessionId) throw new NativeForkRefusal(FORK_REFUSAL.INVALID_SESSION_IDENTITY, 'childSessionId 必须不同于 parentSessionId')
    if (this.byChildSession.has(childSessionId)) throw new NativeForkRefusal(FORK_REFUSAL.ALREADY_CLAIMED, '该子会话已被认领过', { childSessionId })
    let residual = null
    if (typeof this.deps.getBinding !== 'function' || this.deps.getBinding(childSessionId)) {
      // 只有 claim 重试且已绑定故事可证明是同一 prepared 意图的残留时才允许对账；其它占用一律拒绝覆盖。
      const binding = typeof this.deps.getBinding === 'function' ? this.deps.getBinding(childSessionId) : null
      if (binding && options.allowResidual === true) residual = this.inspectPreparedResidual(record, input, childSessionId, binding)
      if (!residual) throw new NativeForkRefusal(FORK_REFUSAL.CHILD_ALREADY_BOUND, '子会话已有绑定，拒绝覆盖', { childSessionId })
    }
    const boundary = normalizeDurableBoundary(input)
    if (typeof this.deps.listStoryFiles !== 'function') {
      throw new NativeForkRefusal(FORK_REFUSAL.MISSING_FILE_AUDIT, '未接线：无法审计新分支目录，禁止认领')
    }
    return { record, childSessionId, boundary, residual }
  }

  /** 审计新分支目录：必须独立、零继承父的可变状态。 */
  auditChildStory(childStoryId, parentStoryId, expectedChildSessionId) {
    const files = this.deps.listStoryFiles(childStoryId)
    if (!Array.isArray(files)) throw new NativeForkRefusal(FORK_REFUSAL.MISSING_FILE_AUDIT, '新分支目录不可读', { childStoryId })
    const forbidden = files.filter(name => FORBIDDEN_CHILD_FILES.includes(name) || !ALLOWED_CHILD_FILES.includes(name))
    if (forbidden.length > 0) {
      throw new NativeForkRefusal(
        FORK_REFUSAL.MUTABLE_STATE_INHERIT,
        '新分支目录含被禁止的可变状态/批次日志；M3-A 不继承切点之后的任何状态',
        { childStoryId, forbidden, action: 'refused-not-guessed' },
      )
    }
    if (String(childStoryId) === String(parentStoryId)) {
      throw new NativeForkRefusal(FORK_REFUSAL.NON_INDEPENDENT_STORY, '新分支必须拥有独立 storyId', { childStoryId, parentStoryId })
    }
    for (const other of this.records.values()) {
      if (other.status === 'claimed' && other.childStoryId === childStoryId) {
        throw new NativeForkRefusal(FORK_REFUSAL.NON_INDEPENDENT_STORY, '该 storyId 已被另一分支占用', { childStoryId })
      }
    }
    return { files, inheritedMutableFiles: [], expectedChildSessionId }
  }

  /**
   * 认领 SEKAI 主动发起的 fork：创建独立空故事 + 写绑定 + 落盘谱系。
   * 任何校验失败都在产生副作用之前抛出；父故事目录全程零写入。
   */
  claim(input = {}, verify) {
    return this.withWrite(() => this.claimRecord(input, verify))
  }

  async claimRecord(input, verify) {
    const { record, childSessionId, boundary, residual } = this.validateClaim(input, { allowResidual: Boolean(verify) })
    if (verify) {
      await verify(record, childSessionId, boundary)
      if (this.deps.getBinding(record.parentSessionId)?.storyId !== record.parentStoryId) {
        throw new NativeForkRefusal(FORK_REFUSAL.PARENT_SESSION_UNBOUND, '父会话绑定已变更，无法认领此 Fork')
      }
      if (residual) {
        // 宿主前缀与父绑定已再次核验；旧残留必须仍是同一故事且谱系未变，否则拒绝补写。
        const currentBinding = this.deps.getBinding(childSessionId)
        const current = currentBinding ? this.inspectPreparedResidual(record, input, childSessionId, currentBinding) : null
        if (!current || current.storyId !== residual.storyId) {
          throw new NativeForkRefusal(FORK_REFUSAL.CHILD_ALREADY_BOUND, '子会话绑定在重试校验期间发生变化，拒绝覆盖', { childSessionId })
        }
      } else {
        this.validateClaim(input)
      }
    }
    if (typeof this.deps.createForkStory !== 'function') throw new NativeForkRefusal(FORK_REFUSAL.INVALID_INTENT, '未接线：缺少独立故事创建器')
    if (typeof this.deps.bind !== 'function') throw new NativeForkRefusal(FORK_REFUSAL.INVALID_INTENT, '未接线：缺少绑定写入器')

    const normalized = {
      intentId: record.intentId,
      parentSessionId: record.parentSessionId,
      parentStoryId: record.parentStoryId,
      childSessionId,
      atSeq: record.atSeq,
      ledgerWatermarkAtFork: record.ledgerWatermarkAtFork,
      ...boundary,
    }
    const childStoryId = String(await this.deps.createForkStory(normalized) ?? '')
    if (!isSafeId(childStoryId)) throw new NativeForkRefusal(FORK_REFUSAL.NON_INDEPENDENT_STORY, '独立故事创建器未返回合法 storyId')
    if (residual && childStoryId !== residual.storyId) {
      throw new NativeForkRefusal(FORK_REFUSAL.NON_INDEPENDENT_STORY, '已绑定残留故事与本次认领目标不一致，拒绝替代', { childStoryId, expected: residual.storyId })
    }
    const audit = this.auditChildStory(childStoryId, record.parentStoryId, childSessionId)
    const claimed = {
      ...record,
      status: 'claimed',
      childSessionId,
      childStoryId,
      inheritedEventCount: boundary.inheritedEventCount,
      seedLength: boundary.seedLength,
      durableBoundary: DURABLE_BOUNDARY,
      ignoredEphemeralBoundaries: boundary.ignoredEphemeralBoundaries,
      inheritedMutableFiles: audit.inheritedMutableFiles,
      childStoryFiles: audit.files,
      ledgerBoundaryMapped: false,
      ...(verify ? { hostPrefixVerified: true } : {}),
      claimedAt: this.now(),
    }
    const pendingRecords = new Map(this.records).set(record.intentId, claimed)
    try {
      await this.deps.bind(childSessionId, childStoryId)
      await this.persist(pendingRecords)
    } catch (error) {
      if (this.deps.getBinding(childSessionId)?.storyId === childStoryId) await this.deps.unbind?.(childSessionId)
      throw error
    }
    // The send gate must not see a claim before both writes have finished.
    this.records.set(record.intentId, claimed)
    this.byChildSession.set(childSessionId, record.intentId)
    return publicRecord(claimed)
  }

  /**
   * Beta 2：作者明确选择的官方 UI 历史分支。
   * 与 prepare/claim 的“当前快照零继承”不同，这里由调用方提供宿主精确前缀验证，
   * 并在 restore() 内按 messageSeq 见证恢复历史状态。atSeq 仍不直接等于账本 seq。
   */
  adoptOfficial(input = {}, restore) {
    return this.withWrite(async () => {
      const existing = this.byChildSession.get(input.childSessionId)
      if (existing) {
        const record = this.records.get(existing)
        // FR-05：幂等重放只对「同一请求」成立；参数与既有认领不一致时拒绝，绝不回报旧成功。
        const mismatched = []
        if (String(input.parentSessionId ?? '') !== String(record.parentSessionId)) mismatched.push('parentSessionId')
        if (String(input.parentStoryId ?? '') !== String(record.parentStoryId)) mismatched.push('parentStoryId')
        if (!Number.isInteger(input.atSeq) || input.atSeq !== record.atSeq) mismatched.push('atSeq')
        if (input.inheritedEventCount !== undefined && Number(input.inheritedEventCount) !== Number(record.inheritedEventCount)) mismatched.push('inheritedEventCount')
        if (mismatched.length > 0) {
          throw new NativeForkRefusal(FORK_REFUSAL.ADOPT_REPLAY_MISMATCH, 'adopt-official 重放请求参数与既有认领记录不一致，拒绝返回旧成功', { childSessionId: input.childSessionId, mismatched, expected: { parentSessionId: record.parentSessionId, parentStoryId: record.parentStoryId, atSeq: record.atSeq, inheritedEventCount: record.inheritedEventCount } })
        }
        return { status: 'restored', existing: true, storyId: record.childStoryId, sessionId: input.childSessionId, claim: publicRecord(record) }
      }
      if (typeof restore !== 'function') throw new TypeError('official fork restore callback is required')
      await input.verify()
      const result = await restore()
      if (result?.status !== 'restored' || !result.storyId) return result
      const now = this.now()
      const record = {
        schema: FORK_BINDING_SCHEMA,
        intentId: `nfo-${input.childSessionId}`,
        status: 'claimed',
        sourceKind: 'official-ui',
        parentSessionId: input.parentSessionId,
        parentStoryId: input.parentStoryId,
        childSessionId: input.childSessionId,
        childStoryId: result.storyId,
        atSeq: input.atSeq,
        inheritedEventCount: input.inheritedEventCount,
        seedLength: input.inheritedEventCount,
        durableBoundary: DURABLE_BOUNDARY,
        ledgerBoundaryMapped: false,
        historicalBoundary: 'assistant-messageSeq-witness',
        cutoffMessageSeq: result.evidence?.cutoffMessageSeq ?? null,
        preparedAt: input.preparedAt,
        claimedAt: now,
        hostPrefixVerified: true,
      }
      try { await this.persist(new Map(this.records).set(record.intentId, record)) }
      catch (error) {
        if (this.deps.getBinding(input.childSessionId)?.storyId === result.storyId) await this.deps.unbind?.(input.childSessionId)
        throw error
      }
      this.records.set(record.intentId, record)
      this.byChildSession.set(input.childSessionId, record.intentId)
      return { ...result, claim: publicRecord(record) }
    })
  }

  /**
   * 外部插件发起 / 来源不明的 fork：只登记不认领的审计记录。
   * 不创建故事、不写绑定、不推断父子关系。
   */
  noteUnclaimedFork(input = {}) {
    return this.withWrite(() => this.noteUnclaimedForkRecord(input))
  }

  async noteUnclaimedForkRecord(input) {
    const childSessionId = typeof input.childSessionId === 'string' ? input.childSessionId : null
    const record = {
      schema: FORK_BINDING_SCHEMA,
      intentId: `nfu-${randomUUID()}`,
      status: 'unclaimed',
      sourceKind: 'unknown-external',
      childSessionId,
      reason: String(input.reason ?? 'no-sekai-initiated-intent'),
      note: '外部来源或缺少可靠来源信息：M3-A 不自动认领、不绑定、不创建故事',
      observedAt: this.now(),
    }
    await this.persist(new Map(this.records).set(record.intentId, record))
    this.records.set(record.intentId, record)
    return publicRecord(record)
  }
}
