/**
 * 生成后语言告警（确定性、只读）。
 *
 * 规则：作者简体中文语境下，正文不应含假名或非必要外文。这里只做
 * Unicode / 拉丁词检测并返回 warning 证据，**绝不改写正文**；作者明确要求的
 * 原文、必要异语言材料由作者/调用方通过 exceptions 显式豁免。URL、邮箱、
 * 路径和代码片段属于工程材料，不当作叙事正文误报。
 */
const KANA = /[\u3040-\u30FF\u31F0-\u31FF\uFF66-\uFF9D]/u
const LATIN_WORD = /[A-Za-z\u00C0-\u024F]{2,}/gu

const ENGINEERING = [
  /```[\s\S]*?```/gu,
  /`[^`\n]*`/gu,
  /(?:https?:\/\/|file:\/\/)[^\s）)】\]>]+/giu,
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu,
  /(?:[A-Za-z]:\\|\/)[^\s，。；！？）)】\]>]+/gu,
]

function maskEngineering(text) {
  let masked = String(text ?? '')
  for (const re of ENGINEERING) masked = masked.replace(re, m => ' '.repeat(m.length))
  return masked
}

function maskTerms(text, exceptions) {
  if (!Array.isArray(exceptions) || exceptions.length === 0) return text
  let masked = text
  for (const raw of exceptions) {
    const term = String(raw ?? '').trim()
    if (term === '') continue
    masked = masked.split(term).join(' '.repeat(term.length))
  }
  return masked
}

function snippet(text, index, length, radius = 16) {
  const start = Math.max(0, index - radius)
  const end = Math.min(text.length, index + length + radius)
  return text.slice(start, end).replace(/\s+/gu, ' ').trim()
}

export function checkDeliveryLanguage(text, {
  allowKana = false,
  allowForeign = false,
  exceptions = [],
  maxFindings = 12,
} = {}) {
  const body = typeof text === 'string' ? text : ''
  const masked = maskTerms(maskEngineering(body), exceptions)
  const kana = []
  if (!allowKana) {
    for (let i = 0; i < masked.length && kana.length < maxFindings; i += 1) {
      const char = masked[i]
      if (!KANA.test(char)) continue
      kana.push({
        code: 'language-kana',
        level: 'warn',
        message: '语言告警：正文出现假名（规则要求简体中文正文不含假名；仅作者明确原文要求或必要异语言材料例外）。未改写正文。',
        evidence: `「${char}」U+${char.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')} · ${snippet(body, i, 1)}`,
      })
      // 连续假名串合并为一条告警，避免刷屏。
      while (i + 1 < masked.length && KANA.test(masked[i + 1])) i += 1
    }
  }
  const foreign = []
  if (!allowForeign) {
    const seen = new Set()
    LATIN_WORD.lastIndex = 0
    let match
    while ((match = LATIN_WORD.exec(masked)) !== null && foreign.length < maxFindings) {
      const word = match[0]
      const key = word.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      foreign.push({
        code: 'language-foreign',
        level: 'warn',
        message: '语言告警：正文出现非必要外文单词（规则要求简体中文正文不含非必要外文字母／单词；仅作者明确原文要求或必要异语言材料例外）。未改写正文。',
        evidence: `「${word}」 · ${snippet(body, match.index, word.length)}`,
      })
    }
  }
  const warnings = [...kana, ...foreign]
  return {
    warnings,
    summary: {
      checked: body.length,
      kanaFindings: kana.length,
      foreignFindings: foreign.length,
      exceptions: Array.isArray(exceptions) ? exceptions.filter(Boolean).map(String) : [],
      allowKana: allowKana === true,
      allowForeign: allowForeign === true,
      modified: false,
    },
  }
}
