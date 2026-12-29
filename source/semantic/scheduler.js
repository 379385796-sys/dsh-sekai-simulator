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

// 已被尝试但拿不到可核验原文/绑定失败的轮次，最多自动重试两次；之后归为
// deferred：不再计入 pending（不触发、不挡住后续轮次，也不产生无界自动重试）。
// 手动整理和通过 verifyPass 的真实 ran 覆盖仍可继续推进。
export const EXCLUDED_RETRY_LIMIT = 2

/**
 * 覆盖率只由通过 verifyPass 的 ran 批次 window.eventIds 决定。
 * 最大序号水位仅作诊断；否则窗口中间一个未处理轮次会被更大的 toSeq 永久吞掉。
 * 旧版已校验批次缺少 eventIds 时才退回 [fromSeq, toSeq] 区间，保持历史兼容。
 *
 * @returns {{pending:object[],deferred:object[],coveredIds:Set<string>,exclusion:Map<string,{count:number,reason:string|null,tier:string|null}>,coveredSeq:number}}
 */
export function coverageState(events = [], passes = [], { excludedRetryLimit = EXCLUDED_RETRY_LIMIT } = {}) {
  const coveredIds = new Set()
  const legacyRanges = []
  const exclusion = new Map()
  for (const pass of passes ?? []) {
    if (!verifyPass(pass).ok) continue
    if ((pass.status ?? 'ran') === 'ran') {
      const eventIds = pass.window?.eventIds
      if (Array.isArray(eventIds) && eventIds.length > 0) {
        for (const id of eventIds) if (typeof id === 'string' && id !== '') coveredIds.add(id)
      } else {
        const from = Number(pass.window?.fromSeq)
        const to = Number(pass.window?.toSeq)
        if (Number.isInteger(from) && Number.isInteger(to) && to >= from) legacyRanges.push([from, to])
      }
    }
    // 只有已校验批次里的 excluded 才是真实尝试；损坏/伪造记录不能把轮次标为不可用。
    for (const item of Array.isArray(pass.excluded) ? pass.excluded : []) {
      const id = item?.eventId
      if (typeof id !== 'string' || id === '') continue
      const previous = exclusion.get(id)
      if (previous) previous.count += 1
      else exclusion.set(id, { count: 1, reason: item.reason ?? null, tier: item.tier ?? null })
    }
  }
  // 被撤回的轮次不再"待整理"：否则撤回会让同一窗口永远到期，批次反复 stale。
  const retracted = new Set(events.filter(event => event.kind === 'retract').map(event => event.supersedes))
  const pending = []
  const deferred = []
  for (const event of events) {
    if (event?.kind !== 'turn' || (event.status ?? 'committed') !== 'committed' || retracted.has(event.id)) continue
    const seq = Number(event.seq)
    const legacyCovered = legacyRanges.some(([from, to]) => seq >= from && seq <= to)
    if (legacyCovered) coveredIds.add(event.id)
    if (coveredIds.has(event.id)) continue
    const attempts = exclusion.get(event.id)?.count ?? 0
    if (Number.isFinite(excludedRetryLimit) && attempts >= excludedRetryLimit) {
      deferred.push(event)
      continue
    }
    pending.push(event)
  }
  const bySeq = (a, b) => Number(a.seq) - Number(b.seq)
  pending.sort(bySeq)
  deferred.sort(bySeq)
  return { pending, deferred, coveredIds, exclusion, coveredSeq: coveredSeq(passes) }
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
export function planBatch({ events = [], passes = [], config = semanticConfig(), query = '', facts = [], cast = [], allowTriggers = true }) {
  const pending = pendingTurns(events, passes)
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

/** 给认知视图用的"待核验窗口"。不推断任何获知。 */
export function pendingWindow(events = [], passes = [], { limit = 12 } = {}) {
  const pending = pendingTurns(events, passes)
  if (pending.length === 0) return null
  const window = pending.slice(-limit)
  const characters = new Set()
  for (const turn of window) for (const name of presentOf(turn)) characters.add(name)
  return {
    fromSeq: Number(window[0].seq),
    toSeq: Number(window.at(-1).seq),
    fromTurn: window[0].evidence?.communication?.request?.turn ?? null,
    toTurn: window.at(-1).evidence?.communication?.request?.turn ?? null,
    eventIds: window.map(event => event.id),
    presentNames: [...characters],
    count: pending.length,
  }
}
