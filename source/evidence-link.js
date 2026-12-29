/**
 * M6-I-2 · 事实—证据关联（纯函数，无 I/O、无账本写入）。
 *
 * 只回答一个有限问题：这段文本与某条作者事实之间，是否存在**可审计的关联证据**。
 *   - proposition：归一化后完整命题出现在文本里 → 可靠关联。
 *   - watch：作者显式声明的观察词出现在文本里 → 可靠关联（作者定义的关联，不是模型猜测）。
 *   - fragment：只共享数字/拉丁片段（如 4721）→ undetermined，只记录、不绑定权限。
 *
 * 本模块不判断自然语言语义，不猜测改写，不把片段命中升级为事实绑定。
 * 稳定 ID 只由归一化命题生成，跨重建、跨冷恢复保持同一；旧数据的 k-0001 序号 ID
 * 仍由 store.js 保留，不作为跨重建的证据键。
 */
import { createHash } from 'node:crypto'

export const EVIDENCE_LINK_VERSION = 'fact-evidence-link/1'

/** 只做空白归一化；大小写只在比较时忽略，展示仍用原文。 */
export const normalizeLinkText = value => String(value ?? '').replace(/\s+/g, '')

const lower = value => normalizeLinkText(value).toLowerCase()

/** 稳定事实 ID：同一归一化命题在任何一次重建中都得到同一个 ID。 */
export function stableFactId(proposition) {
  return `sf-${createHash('sha256').update(lower(proposition)).digest('hex').slice(0, 12)}`
}

/**
 * 作者可声明的关联词。proposition 优先；watch 只在命题不是同一字符串时加入。
 * @returns {{key: string, term: string, basis: 'proposition'|'watch'}[]}
 */
export function linkTerms(fact) {
  const out = []
  const add = (value, basis) => {
    const term = normalizeLinkText(value)
    if (term.length < 2) return
    const key = term.toLowerCase()
    if (out.some(item => item.key === key)) return
    out.push({ key, term, basis })
  }
  add(fact?.proposition, 'proposition')
  for (const watch of Array.isArray(fact?.watch) ? fact.watch : []) add(watch, 'watch')
  return out
}

const FRAGMENT = /[0-9]{3,}|[a-z]{3,}/giu

// 仅用于“同一事实的保守改写”判定：剔除高频虚词后，按汉字与数字/拉丁词元比较。
// 这不是语义理解，也不用于把片段命中升级为绑定；事实覆盖不足或文本过短时返回 null，
// 让调用方退回 undetermined / none。
const FUNCTION_CHARS = new Set('的了是在有和与及或就都也还把被给对从向于而且但则若这那其之个们着过很太又再才只我你他她它吗呢吧啊呀哪谁什么怎么')
const OVERLAP_TOKEN = /[\u3400-\u9fff]|[a-z0-9]+/gu
export function overlapUnits(value) {
  const units = []
  for (const match of lower(value).matchAll(OVERLAP_TOKEN)) {
    const token = match[0]
    if (/^[a-z0-9]+$/u.test(token) ? token.length < 2 : FUNCTION_CHARS.has(token)) continue
    if (!units.includes(token)) units.push(token)
  }
  return units
}
const NUMERIC = /^[a-z0-9]+$/u
// 方向/位置对立刻意只做冲突否决：同一命题若把“北”改成“南”，即使其余字面高度重合也不得绑定。
// 同义改写（“下面”/“底下”）不属于同一冲突组，仍由覆盖率决定。
const CONTRAST_GROUPS = [
  new Set(['东', '西']), new Set(['南', '北']), new Set(['左', '右']),
  new Set(['上', '下']), new Set(['前', '后']), new Set(['里', '外']),
  new Set(['内', '外']), new Set(['进', '出']), new Set(['开', '关']),
]

/** 文本侧预计算：内容单元集合 + 出现的对照组成员下标，供同文档多条事实复用。 */
export function contrastGroupIndexes(textUnits) {
  const present = new Set()
  for (const unit of textUnits) {
    for (let i = 0; i < CONTRAST_GROUPS.length; i += 1) if (CONTRAST_GROUPS[i].has(unit)) present.add(i)
  }
  return present
}

/**
 * 预计算形态的 overlapShape：factUnits 来自 overlapUnits(fact.proposition)，
 * textUnits/textGroupsPresent 来自同一文档，避免每条事实重复分词与扫描对照表。
 * 返回值与 overlapShape() 完全一致。
 */
export function overlapShapeFromPrepared(factUnits, textUnits, textGroupsPresent, { minFactUnits = 4, requireNumeric = true } = {}) {
  if (factUnits.length < minFactUnits) return null
  // 数字/拉丁词元（编号、金额、日期等）默认必须原样出现，不能被其他值替代。
  // 撤回关联允许短事实省略数值，但缺失数值只能产生 undetermined，不能直接绑定。
  if (requireNumeric) {
    for (const unit of factUnits) if (NUMERIC.test(unit) && !textUnits.has(unit)) return null
  }
  for (let i = 0; i < CONTRAST_GROUPS.length; i += 1) {
    const group = CONTRAST_GROUPS[i]
    const factInGroup = factUnits.filter(unit => group.has(unit))
    if (factInGroup.length === 0) continue
    if (factInGroup.some(unit => textUnits.has(unit))) continue
    if (textGroupsPresent.has(i)) return null
  }
  const shared = factUnits.filter(unit => textUnits.has(unit))
  return {
    factUnits, textUnits, shared,
    factCoverage: shared.length / factUnits.length,
    textCoverage: shared.length / Math.max(1, textUnits.size),
  }
}

const overlapShape = (text, fact, options = {}) => {
  const factUnits = overlapUnits(fact?.proposition)
  const textUnits = new Set(overlapUnits(text))
  return overlapShapeFromPrepared(factUnits, textUnits, contrastGroupIndexes(textUnits), options)
}

export function conservativeOverlapFromShape(shape) {
  if (!shape) return null
  const threshold = Math.max(4, Math.ceil(shape.factUnits.length * 0.85))
  if (shape.shared.length < threshold || shape.factCoverage < 0.85) return null
  return {
    status: 'bound',
    basis: 'conservative-overlap',
    term: shape.shared.join(''),
    key: shape.shared.join(' '),
  }
}

export function partialOverlapFromShape(shape) {
  if (!shape) return null
  if (shape.shared.length < 3 || shape.factCoverage < 0.5 || shape.textCoverage < 0.3) return null
  return {
    status: 'undetermined',
    basis: 'partial-overlap',
    term: shape.shared.join(''),
    key: shape.shared.join(' '),
  }
}

export function weakOverlapFromShape(shape, excludedUnits) {
  if (!shape) return null
  const shared = shape.shared.filter(unit => !excludedUnits.has(unit))
  if (shared.length === 0) return null
  return {
    status: 'undetermined',
    basis: 'weak-overlap',
    term: shared.join(''),
    key: shared.join(' '),
  }
}

export function retractionOverlapFromShape(shape, factUnitsFiltered, excludedUnits) {
  if (factUnitsFiltered.length === 0 || !shape) return null
  const shared = shape.shared.filter(unit => !excludedUnits.has(unit))
  if (shared.length === 0) return null
  const factCoverage = shared.length / factUnitsFiltered.length
  const hasDistinctive = shared.some(unit => NUMERIC.test(unit))
  const result = {
    status: 'undetermined',
    basis: 'retraction-overlap',
    term: shared.join(''),
    key: shared.join(' '),
  }
  if (factCoverage >= 0.85 || (shared.length >= 2 && factCoverage >= 0.6) || (hasDistinctive && shared.length >= 2 && factCoverage >= 0.4)) {
    result.status = 'bound'
  }
  return result
}

/**
 * 保守改写关联：只在文本覆盖事实的绝大多数内容单元时返回绑定。
 * 门槛刻意偏高：常见虚词被忽略、至少 4 个事实单元、覆盖率 ≥85% 且共享单元数
 * ≥ ceil(85% * 单元数)。另有两类硬否决：
 * - 事实中的数字/拉丁词元必须原样出现（“4721”不能被“6602”替代）；
 * - 事实与文本落入同一方向/位置对照组的相反项时拒绝（“北侧”不绑定“南侧”）。
 * 不满足时返回 null，不产生 undetermined。
 * @returns {{status: 'bound', basis: 'conservative-overlap', term: string, key: string} | null}
 */
export function conservativeOverlap(text, fact) {
  return conservativeOverlapFromShape(overlapShape(text, fact))
}

/**
 * 中覆盖改写：作者事实有至少一半内容单元出现在文本中，但因语序/虚词/同义替换
 * 等无法可靠绑定（也未达到保守绑定门槛）。只产生 `partial-overlap` 的
 * undetermined 诊断，让调用方 fail-closed，绝不把该文本当作秘密公开的理由。
 * 仍执行数字/拉丁词元与方向/位置对照组的硬否决；文本覆盖不足（<30%）也拒绝，
 * 避免把泛词共现当成对同一事实的谈论。
 * @returns {{status: 'undetermined', basis: 'partial-overlap', term: string, key: string} | null}
 */
export function partialOverlap(text, fact) {
  return partialOverlapFromShape(overlapShape(text, fact))
}

/**
 * 弱重合嫌疑：只要文本与受限事实在排除角色名后仍共享至少一个内容单元，就认为
 * 可能是对该事实的低覆盖改写，返回 undetermined。它不绑定事实，只触发 fail-closed；
 * 用于覆盖 partialOverlap 覆盖不足的缩减/换词旁白（例如只保留“钥匙/花盆”等核心词），
 * 也覆盖不足 4 个内容单元的短命题（短命题不因单元数少而被 public）。
 * 角色名由调用方通过 names 传入并从共享单元中剔除，避免“某角色出现在公开旁白里”
 * 被误判为在谈论关于该角色的秘密。数字/拉丁词元及方向对立的硬否决仍由 overlapShape 执行。
 * @returns {{status: 'undetermined', basis: 'weak-overlap', term: string, key: string} | null}
 */
export function weakOverlap(text, fact, { names = [] } = {}) {
  const excluded = new Set((Array.isArray(names) ? names : []).flatMap(name => overlapUnits(String(name ?? ''))))
  return weakOverlapFromShape(overlapShape(text, fact, { minFactUnits: 1 }), excluded)
}

/**
 * 撤回旧正文时的保守关联：短事实、无 watch 事实也能被识别，但只在不依赖完整命题
 * 逐字匹配时绑定。角色名不计入覆盖率；数字/拉丁词缺失不再直接否决，只作为
 * “高区分度共享单元”辅助判断；返回 undetermined 时调用方必须 fail-closed。
 * 不改用 NLP 或自动生成 watch。
 * @returns {{status: 'bound', basis: 'retraction-overlap', term: string, key: string}
 *   | {status: 'undetermined', basis: 'retraction-overlap', term: string, key: string} | null}
 */
export function retractionOverlap(text, fact, { names = [] } = {}) {
  const excluded = new Set((Array.isArray(names) ? names : []).flatMap(name => overlapUnits(String(name ?? ''))))
  const factUnits = overlapUnits(fact?.proposition).filter(unit => !excluded.has(unit))
  if (factUnits.length === 0) return null
  return retractionOverlapFromShape(overlapShape(text, fact, { minFactUnits: 1, requireNumeric: false }), factUnits, excluded)
}

/**
 * 命题/观察词中的"可区分片段"（数字、拉丁词）。只用于记录 undetermined；
 * 单独命中片段不足以证明文本在谈同一条事实。
 * @returns {{key: string, term: string}[]}
 */
export function linkFragments(fact) {
  const out = []
  const sources = [fact?.proposition, ...(Array.isArray(fact?.watch) ? fact.watch : [])]
  for (const source of sources) {
    for (const match of String(source ?? '').matchAll(FRAGMENT)) {
      const term = match[0]
      const key = term.toLowerCase()
      if (!out.some(item => item.key === key)) out.push({ key, term })
    }
  }
  return out
}

/**
 * 文本与事实的关联判定。
 * @returns {{status: 'bound', basis: 'proposition'|'watch', term: string, key: string}
 *   | {status: 'undetermined', basis: 'fragment', term: string, key: string}
 *   | {status: 'none'}}
 */
export function linkTextToFact(text, fact) {
  const flat = lower(text)
  if (flat === '') return { status: 'none' }
  const term = linkTerms(fact).find(item => flat.includes(item.key))
  if (term) return { status: 'bound', basis: term.basis, term: term.term, key: term.key }
  const fragment = linkFragments(fact).find(item => flat.includes(item.key))
  if (fragment) return { status: 'undetermined', basis: 'fragment', term: fragment.term, key: fragment.key }
  return { status: 'none' }
}
