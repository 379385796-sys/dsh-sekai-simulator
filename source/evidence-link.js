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
