/**
 * 原文来源解析：语义模型可以"读懂"一段文字，不等于程序能证明这段文字属于
 * 一次实际完成的生成。这里把来源能力分成三级，逐级给出可核验的证据。
 *
 *   ledger-full   账本摘录就是全文（textChars 与摘录长度一致，哈希一致）
 *   ledger-fulltext 账本显式保存了完整副本（fullText + fullTextChars + fullTextHash），
 *                  用于长正文中段事实与语义解析；副本哈希不一致或显式截断则不采用
 *   native-full   账本只存了头尾摘录，但原生 session 里仍有这条 assistant 消息，
 *                 消息序号一致、全文哈希与 evidence.textHash 一致
 *   excerpt-only  两边都拿不到全文：只能离线分析，不能授予 H
 *
 * 关键点：完整副本只是原文证据，不修改事实权威；native-full 不修改账本，
 * 也不新建第二套存储契约——它只是把已经存在、且被账本哈希锚定的原生消息重新读出来。
 */
import { createHash } from 'node:crypto'

export const sha256 = value => createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex')

export function messageText(message) {
  if (typeof message?.content === 'string') return message.content
  return (message?.content ?? []).filter(block => block.type === 'text').map(block => block.text ?? '').join('')
}

const nativeMessageOf = event => event?.data?.message ?? event?.data

export function nativeAssistantText(nativeEvents, messageSeq) {
  const hit = (nativeEvents ?? []).find(event => event.type === 'assistant/message' && Number(event.seq) === Number(messageSeq))
  if (!hit) return null
  const message = nativeMessageOf(hit)
  const content = message?.content
  // Unusable native source: keep the ledger excerpt without certifying full text.
  if (typeof content !== 'string' && (!Array.isArray(content) || content.some(block =>
    !block || typeof block !== 'object' || (block.type === 'text' && typeof block.text !== 'string')
  ))) return null
  return messageText(message)
}

/**
 * @returns {{tier:'ledger-full'|'native-full'|'excerpt-only',text:string,chars:number,textHash:string,verified:boolean,reason:string|null}}
 */
export function resolveEventText(event, { nativeEvents = [] } = {}) {
  const evidence = event?.evidence ?? {}
  const quote = typeof evidence.quote === 'string' ? evidence.quote : ''
  const expectedHash = evidence.textHash ?? null
  const expectedChars = Number.isInteger(evidence.textChars) ? evidence.textChars : null
  if (expectedHash && expectedChars !== null && quote.length === expectedChars && sha256(quote) === expectedHash) {
    return { tier: 'ledger-full', text: quote, chars: quote.length, textHash: expectedHash, verified: true, reason: null }
  }
  // P1-3：长正文由账本显式保存原文副本；仍以同一 textHash 核验，不能把截断标记当全文。
  const fullText = typeof evidence.fullText === 'string' ? evidence.fullText : null
  if (fullText !== null && evidence.fullTextTruncated !== true && expectedHash &&
      (evidence.fullTextChars === undefined || Number(evidence.fullTextChars) === fullText.length) &&
      sha256(fullText) === expectedHash) {
    return { tier: 'ledger-fulltext', text: fullText, chars: fullText.length, textHash: expectedHash, verified: true, reason: null }
  }
  const native = nativeAssistantText(nativeEvents, evidence.messageSeq)
  if (native !== null && expectedHash && sha256(native) === expectedHash && (expectedChars === null || native.length === expectedChars)) {
    return { tier: 'native-full', text: native, chars: native.length, textHash: expectedHash, verified: true, reason: null }
  }
  const mismatch = native !== null && expectedHash && sha256(native) !== expectedHash ? 'native-text-hash-mismatch' : 'full-text-unavailable'
  return { tier: 'excerpt-only', text: quote, chars: quote.length, textHash: expectedHash, verified: false, reason: mismatch }
}

/** 项目内相对路径形式的完整原文定位（用于报告与证据行）。 */
export function describeSource(resolved) {
  return `${resolved.tier}:${resolved.chars}:${(resolved.textHash ?? '').slice(0, 12)}`
}
