/**
 * 调度：默认不在每轮调用模型。
 *
 * 三种到期条件，全部是程序可复现的：
 *   batch-window        未整理的轮次积累到 every 轮
 *   unknown-overlap     未整理轮次的正文，与某条"作者声明他不知道"的命题有字面重叠，
 *                       且该人物在该轮在场 —— 这表示旧 unknown 可能已被覆盖
 *   author-topic-overlap 本次请求的作者输入，与未整理轮次正文有字面重叠
 *                       —— 作者马上要追问这件事，不能等到第 25 轮
 *
 * 它们都不是"程序知道哪句话重要"：只是字面重叠，命中后仍要由语义模型判断，
 * 再由门禁校验。没命中就继续等。
 */
import { PRESENCE_STATUS, presenceNames, resolvePresence } from '../stage2/presence.js'
import { verifyPass } from './pass.js'
import { resolveEventText } from './resolve.js'
import { verifyBinding } from './gate.js'
import { createHash } from 'node:crypto'

export const ASK_PATTERN = /追问|发问|质问|反问|再问|核实|确认一下|质疑|打听|怎么走|哪条路|再说一遍/
export const isAuthorAsk = value => ASK_PATTERN.test(String(value ?? ''))

export const DEFAULT_SEMANTIC_CONFIG = {
  version: 'sekai-semantic/1',
  enabled: true,
  every: 5,
  maxTurnsPerBatch: 8,
  // High 推理会把预算先花在 reasoning 上：上一轮 1600 在 5 轮窗口上直接 finish=length。
  maxTokens: 6144,
  // unknown-overlap 在上一轮实测中会退化成"几乎每轮调用"，本轮默认关闭；
  // 只保留"作者点名追问某个被声明不知道的人物"这一条有作者意图依据的触发。
  trigger: { enabled: true, minOverlap: 2, allowUnknownOverlap: false, allowAuthorOverlap: true },
}

export function semanticConfig(overrides = {}) {
  const trigger = { ...DEFAULT_SEMANTIC_CONFIG.trigger, ...(overrides.trigger ?? {}) }
  const merged = { ...DEFAULT_SEMANTIC_CONFIG, ...overrides, trigger }
  merged.every = Math.max(1, Math.min(40, Number(merged.every) || DEFAULT_SEMANTIC_CONFIG.every))
  merged.maxTurnsPerBatch = Math.max(merged.every, Math.min(40, Number(merged.maxTurnsPerBatch) || DEFAULT_SEMANTIC_CONFIG.maxTurnsPerBatch))
  merged.trigger.minOverlap = Math.max(1, Math.min(20, Number(merged.trigger.minOverlap) || 2))
  return merged
}

const PUNCT = /[\s，。、；：？！,.;:?!“”‘’"'「」『』（）()《》…—－-]/g
export function bigrams(value) {
  const text = String(value ?? '').replace(PUNCT, '')
  const grams = new Set()
  for (let i = 0; i + 1 < text.length; i += 1) grams.add(text.slice(i, i + 2))
  return grams
}
export function trigrams(value) {
  const text = String(value ?? '').replace(PUNCT, '')
  const grams = new Set()
  for (let i = 0; i + 2 < text.length; i += 1) grams.add(text.slice(i, i + 3))
  return grams
}
export function trigramOverlap(a, b) {
  const left = trigrams(a), right = trigrams(b)
  let hits = 0
  for (const gram of left) if (right.has(gram)) hits += 1
  return hits
}
export function overlapCount(a, b) {
  const left = bigrams(a), right = bigrams(b)
  let hits = 0
  for (const gram of left) if (right.has(gram)) hits += 1
  return hits
}

export function coveredSeq(passes = []) {
  // 诊断用的最大覆盖序号；不用于判断哪些轮次仍未整理（见 coverageState）。
  // 失败批次不推进水位：只有 seal/window 校验通过的 ran 批次才计入。
  return passes
    .filter(pass => (pass?.status ?? 'ran') === 'ran' && verifyPass(pass).ok)
    .reduce((max, pass) => Math.max(max, Number(pass?.window?.toSeq) || 0), 0)
}

// 已被尝试但拿不到可核验原文/绑定失败的轮次，同一来源指纹最多自动重试两次；
// 之后归为 deferred-unverifiable：不再计入 pending（不触发、不挡住后续轮次，
// 也不产生无界自动重试）。原文/绑定证据恢复（来源指纹变化）后只重置一次有界计数，
// 重新进入待整理；手动整理和通过 verifyPass 的真实 ran 覆盖仍可继续推进。
export const EXCLUDED_RETRY_LIMIT = 2

const sha256 = value => createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex')

/** 键序稳定的 JSON 序列化：同一来源在任何进程/调用顺序下得到同一指纹。 */
function stableStringify(value) {
  if (value === undefined) return 'undefined'
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(item => stableStringify(item)).join(',')}]`
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
}

function bindingVerdictOf(event) {
  try {
    const verdict = verifyBinding(event)
    return { ok: verdict?.ok === true, reason: verdict?.ok === true ? null : (verdict?.reason ?? 'binding-invalid') }
  } catch {
    return { ok: false, reason: 'binding-check-failed' }
  }
}

/**
 * 事件来源指纹：结构化 evidence + 当前可核验性（tier/verified/chars/reason）+
 * 绑定校验结果。原文从 excerpt-only 恢复为 ledger-full/native-full，或绑定字段被修复
 * （包括 nativeEvents 后续补齐），指纹都会变化；相同证据与可用性下指纹稳定，
 * 调度器据此区分"同一坏来源的有界重试"与"新证据到达后的有界重新解锁"。
 */
export function eventSourceFingerprint(event, { nativeEvents = [] } = {}) {
  const resolved = resolveEventText(event, { nativeEvents })
  return sha256(stableStringify({
    storyId: event?.storyId ?? null,
    kind: event?.kind ?? null,
    seq: Number.isFinite(Number(event?.seq)) ? Number(event.seq) : null,
    evidence: event?.evidence ?? null,
    resolution: {
      tier: resolved.tier ?? null,
      verified: resolved.verified === true,
      chars: resolved.chars ?? null,
      textHash: resolved.textHash ?? null,
      reason: resolved.reason ?? null,
    },
    binding: bindingVerdictOf(event),
  }))
}

/** 历史尝试里记录的指纹；缺少指纹的旧记录返回 null（保守计入当前指纹）。 */
export function recordedFingerprint(item) {
  const value = item?.fingerprint ?? item?.sourceFingerprint
  return typeof value === 'string' && value !== '' ? value : null
}

/**
 * 覆盖率只由通过 verifyPass 的 ran 批次 window.eventIds 决定；全排除尝试记录
 * （status='excluded'）与其它非 ran 记录不推进覆盖。最大序号水位仅作诊断。
 *
 * 旧版已校验批次只有在 window 真正缺少 eventIds 字段时才按 [fromSeq, toSeq]
 * 区间兼容，并扣除该批次明确 excluded 的事件；eventIds=[] / null / 非法值都不
 * 得等价为覆盖整个区间。
 *
 * 尝试按 eventId + 来源指纹聚合：同一指纹达 excludedRetryLimit 后归入
 * deferred-unverifiable；同一事件出现不同指纹时只重置一次有界计数。
 *
 * @returns {{pending:object[],deferred:object[],coveredIds:Set<string>,exclusion:Map<string,{count:number,reason:string|null,tier:string|null,fingerprint:string|null,limit:number|null,status:string}>,coveredSeq:number,states:Map<string,string>}}
 */
export function coverageState(events = [], passes = [], { excludedRetryLimit = EXCLUDED_RETRY_LIMIT, nativeEvents = [] } = {}) {
  const coveredIds = new Set()
  const legacyRanges = []
  const exclusion = new Map()
  const verified = []
  for (const pass of passes ?? []) {
    if (!verifyPass(pass).ok) continue
    verified.push(pass)
    const status = pass.status ?? 'ran'
    const window = pass.window
    if (status === 'ran') {
      const eventIds = window?.eventIds
      if (Array.isArray(eventIds)) {
        // 显式列表（包括空列表）就是全部完成证据；空列表绝不等价于区间覆盖。
        for (const id of eventIds) if (typeof id === 'string' && id !== '') coveredIds.add(id)
      } else if (eventIds === undefined && window && !Object.prototype.hasOwnProperty.call(window, 'eventIds')) {
        // 真正缺少字段的旧版批次：区间是唯一历史完成证据，但必须扣除该批明确排除的事件。
        const from = Number(window.fromSeq)
        const to = Number(window.toSeq)
        if (Number.isInteger(from) && Number.isInteger(to) && to >= from) {
          const excludedIds = new Set((Array.isArray(pass.excluded) ? pass.excluded : []).map(item => item?.eventId).filter(id => typeof id === 'string'))
          legacyRanges.push({ from, to, excludedIds })
        }
      }
    }
  }
  // 已校验批次里的 excluded 才是真实尝试；按日志顺序聚合 eventId + 来源指纹。
  for (const pass of verified) {
    for (const item of Array.isArray(pass.excluded) ? pass.excluded : []) {
      const id = item?.eventId
      if (typeof id !== 'string' || id === '') continue
      const fp = recordedFingerprint(item)
      const previous = exclusion.get(id)
      if (!previous) {
        exclusion.set(id, { count: 1, reason: item.reason ?? null, tier: item.tier ?? null, fingerprint: fp, limit: null, status: 'pending' })
        continue
      }
      const current = previous.fingerprint
      if (fp !== null && current !== null && fp !== current) {
        // 新证据/新指纹：只重置到本次尝试，保留有界重试。
        previous.count = 1
        previous.fingerprint = fp
      } else {
        previous.count += 1
        if (current === null && fp !== null) previous.fingerprint = fp
      }
      previous.reason = item.reason ?? previous.reason ?? null
      previous.tier = item.tier ?? previous.tier ?? null
    }
  }
  // 被撤回的轮次不再"待整理"：否则撤回会让同一窗口永远到期，批次反复 stale。
  const retracted = new Set(events.filter(event => event.kind === 'retract').map(event => event.supersedes))
  const pending = []
  const deferred = []
  const states = new Map()
  for (const event of events) {
    if (event?.kind !== 'turn' || (event.status ?? 'committed') !== 'committed' || retracted.has(event.id)) continue
    const seq = Number(event.seq)
    const legacyCovered = legacyRanges.some(range => seq >= range.from && seq <= range.to && !range.excludedIds.has(event.id))
    if (legacyCovered) coveredIds.add(event.id)
    if (coveredIds.has(event.id)) {
      states.set(event.id, 'completed')
      const entry = exclusion.get(event.id)
      if (entry) { entry.status = 'completed'; entry.limit = excludedRetryLimit === Infinity ? null : excludedRetryLimit }
      continue
    }
    const fingerprint = eventSourceFingerprint(event, { nativeEvents })
    let entry = exclusion.get(event.id)
    if (entry) {
      // 旧记录没有指纹时保守计入当前来源；有指纹但当前来源已变化时，只按当前指纹的
      // 有界计数判断（此前指纹的尝试不阻塞新证据）。
      const effective = entry.fingerprint === null || entry.fingerprint === fingerprint ? entry.count : 0
      entry.effectiveCount = effective
      entry.currentFingerprint = fingerprint
      entry.limit = excludedRetryLimit === Infinity ? null : excludedRetryLimit
      entry.status = 'temporarily-unavailable'
      if (Number.isFinite(excludedRetryLimit) && effective >= excludedRetryLimit) {
        entry.status = 'deferred-unverifiable'
        deferred.push(event)
        states.set(event.id, 'deferred-unverifiable')
        continue
      }
    }
    if (!entry) {
      // 未尝试过的轮次没有 exclusion 条目；诊断 Map 不凭空造失败记录。
    }
    pending.push(event)
    states.set(event.id, entry ? 'temporarily-unavailable' : 'pending')
  }
  // 已撤回/已不活跃事件的历史尝试保留在 exclusion 供审计；不参与当前状态判断。
  for (const [id, entry] of exclusion) {
    if (!states.has(id)) {
      entry.limit = excludedRetryLimit === Infinity ? null : excludedRetryLimit
      entry.status = 'inactive'
    } else if (entry.fingerprint !== null && entry.fingerprint !== entry.currentFingerprint && entry.status !== 'completed') {
      // 当前指纹与历史记录不同：暴露"已因新证据重置"的诊断，不计入 deferred。
      entry.resetForNewFingerprint = true
    }
  }
  const bySeq = (a, b) => Number(a.seq) - Number(b.seq)
  pending.sort(bySeq)
  deferred.sort(bySeq)
  return { pending, deferred, coveredIds, exclusion, coveredSeq: coveredSeq(passes), states }
}

export function pendingTurns(events = [], passes = [], options = {}) {
  return coverageState(events, passes, options).pending
}

function presentOf(event) {
  const scene = event?.evidence?.communication?.request?.scene
  // B1：unlisted/unconfirmed 不产生未知重叠触发；不能用 actors 或空名单推断在场。
  if (scene?.presence && typeof scene.presence === 'object' && !Array.isArray(scene.presence)) {
    const presence = resolvePresence({ scene, confirmed: true, source: scene.presence.source ?? 'legacy' })
    return presence.status === PRESENCE_STATUS.LISTED ? presenceNames(presence) : []
  }
  const present = scene?.present
  return Array.isArray(present) ? present : []
}

/**
 * @param {object} input
 * @param {object[]} input.events 账本事件（可含撤回）
 * @param {object[]} input.passes 已完成的语义批次
 * @param {object} input.config
 * @param {string} input.query 当前请求的作者输入（可为空）
 * @param {object[]} input.facts 认知视图 facts（用于 unknown 重叠）
 * @param {Array<{id:string,name:string}>} input.cast 人物名单（名字与 id 的映射）
 */
export function planBatch({ events = [], passes = [], config = semanticConfig(), query = '', facts = [], cast = [], allowTriggers = true, nativeEvents = [] }) {
  const pending = pendingTurns(events, passes, { nativeEvents })
  if (!config.enabled) return { due: false, reason: 'disabled', pending: pending.length, window: null }
  if (pending.length === 0) return { due: false, reason: 'no-pending', pending: 0, window: null }
  const window = pending.slice(0, config.maxTurnsPerBatch)
  if (pending.length >= config.every) return { due: true, kind: 'batch-window', reason: `pending=${pending.length}>=every=${config.every}`, pending: pending.length, window }
  if (!config.trigger.enabled || !allowTriggers) return { due: false, reason: 'below-window-no-trigger', pending: pending.length, window: null }

  const unknown = (facts ?? []).filter(fact => Array.isArray(fact.secretFrom) && fact.secretFrom.length > 0)
  // 触发 1：作者本轮明确让某个"被声明为不知道"的人物去追问/核实。
  // 这是作者自己的指令，不是程序猜测哪句话重要。
  if (config.trigger.allowAuthorOverlap && isAuthorAsk(query)) {
    for (const fact of unknown) {
      for (const id of fact.secretFrom) {
        const name = cast.find(card => card.id === id)?.name
        if (name && query.includes(name)) {
          return { due: true, kind: 'author-ask', reason: `author-asks:${id} fact=${fact.id}`, pending: pending.length, window, detail: { factId: fact.id, characters: [id] } }
        }
      }
    }
  }
  // 触发 2：未整理正文里，有具名人物在场、且正文提到该人物与旧 unknown 有连续字面重叠。
  // 用三元组而不是二元组：二元组（"通知"、"路线"）几乎每轮都出现，会让触发退化成每轮调用。
  if (config.trigger.allowUnknownOverlap && unknown.length > 0) {
    for (const turn of pending) {
      const text = turn.evidence?.quote ?? ''
      const present = presentOf(turn)
      for (const fact of unknown) {
        const named = fact.secretFrom.filter(id => {
          const name = cast.find(card => card.id === id)?.name
          return name !== undefined && present.includes(name) && text.includes(name)
        })
        if (named.length === 0) continue
        const hits = trigramOverlap(text, fact.proposition)
        if (hits >= config.trigger.minOverlap) {
          return { due: true, kind: 'unknown-overlap', reason: `trigram=${hits} fact=${fact.id} who=${named.join('+')}`, pending: pending.length, window, detail: { factId: fact.id, characters: named, hits } }
        }
      }
    }
  }
  return { due: false, reason: 'below-window-no-trigger-hit', pending: pending.length, window: null }
}

/**
 * 给认知视图用的"待核验窗口"。不推断任何获知。
 *
 * pending 是尚未核验且仍在正常欠账里的轮次；deferred 是已尝试但同一来源指纹下
 * 原文/绑定不可验证的轮次。两者都不能被展示成"作者声明其不知道（该角色未获知）"：
 * presentNames 是两者的并集，另以 deferred 明细区分"尚不可验证"与普通待核验。
 */
export function pendingWindow(events = [], passes = [], { limit = 12, nativeEvents = [] } = {}) {
  const coverage = coverageState(events, passes, { nativeEvents })
  const pending = coverage.pending
  const deferred = coverage.deferred
  if (pending.length === 0 && deferred.length === 0) return null
  const window = pending.slice(-limit)
  const deferredWindow = deferred.slice(-limit)
  const characters = new Set()
  for (const turn of window) for (const name of presentOf(turn)) characters.add(name)
  const deferredCharacters = new Set()
  for (const turn of deferredWindow) for (const name of presentOf(turn)) deferredCharacters.add(name)
  const windowOf = list => list.length === 0 ? null : {
    fromSeq: Number(list[0].seq),
    toSeq: Number(list.at(-1).seq),
    fromTurn: list[0].evidence?.communication?.request?.turn ?? null,
    toTurn: list.at(-1).evidence?.communication?.request?.turn ?? null,
    eventIds: list.map(event => event.id),
  }
  return {
    ...(windowOf(window) ?? { fromSeq: null, toSeq: null, fromTurn: null, toTurn: null, eventIds: [] }),
    presentNames: [...new Set([...characters, ...deferredCharacters])],
    count: pending.length,
    deferredCount: deferred.length,
    deferred: deferredWindow.length === 0 ? null : {
      ...windowOf(deferredWindow),
      presentNames: [...deferredCharacters],
      count: deferred.length,
    },
    unverifiedCount: pending.length + deferred.length,
  }
}
