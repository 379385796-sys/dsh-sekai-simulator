// 故事标题与原生会话标题同步的纯函数（Stage 5 R2 补丁）。
//
// Stage 4 的会话管理交给 DSH 原生：宿主会在首条用户消息后按固定字节上限自动
// 生成 fallback 标题（例如从首条消息前 40 字节截断）。当首条消息是含
// 【分区】标记的分区内容或很长的自然段时，原生侧标题会混入排版片段或被截断。
// 这里只负责三个动作，不引入任何模型调用：
//   1. storyTitleFromText / storyTitleFromOpening：从作者原文中取第一行可读子句
//      作为故事标题的确定性派生值；
//   2. hostAutoTitle：本地复算宿主 fallback 标题，用来识别需要迁移的旧自动标题；
//   3. deriveStoryTitle：决定保留作者显式标题还是采用派生标题。
// 最终的“钉住”动作由 index.js 调用宿主公开的 sessionTitle.rename 完成。

const MAX_TITLE_BYTES = 40
const MAX_TITLE_CHARS = 48
const HARD_TITLE_CHARS = 120

const ANSI_SEQUENCE = /\u001B\[[0-?]*[ -/]*[@-~]/gu
const ZERO_WIDTH_CHARS = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/gu
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/gu
const BRACKET_LABEL = /^(?:【[^】\n]{1,24}】|\[[^\]\n]{1,24}\])\s*[：:｜|]?\s*/u
// 已知的结构性标签：单独成行时不是标题；带正文时（如“【时间与地点】南方海边……”）
// 由 BRACKET_LABEL 剥掉标签前缀后再判断正文。
const STRUCTURAL_LABEL = /^(?:背景历史|开场|时间与地点|世界补充|世界设定|特殊世界补充|人物、资料与读取要求|外置资料及读取要求|人物资料及读取要求|前置剧情|开局接续|综合\s*Prompt|故事设定|作者原文|图片\s*\d+)\s*(?:[｜|：:].*)?$/u
const META_LINE = /^(?:请(?:根据|按照|使用|严格|只|写|生成|围绕|遵守|不要|以)|注意[：:]|说明[：:]|提示[：:]|要求[：:]|备注[：:]|作者注[：:]|写作要求|输出要求|(?:SYSTEM|USER|ASSISTANT)\s*[：:])/iu
const FENCE_LINE = /^```/u
const HORIZONTAL_RULE = /^[-=—–_*·\s]{2,}$/u
const CHAPTER_ONLY_LINE = /^第[一二三四五六七八九十百千零〇0-9]{1,4}[章节回卷幕折]\s*(?:[：:]\s*)?$/u
const CLAUSE_SEPARATOR = /[。！？!?；;…，,、]/u
const HAS_CONTENT_CHAR = /[\p{L}\p{N}]/u
const AUTO_TITLE_MARKERS = /【(?:背景历史|开场|时间与地点|世界补充|世界设定|特殊世界补充|人物、资料与读取要求|外置资料及读取要求|人物资料及读取要求|前置剧情|开局接续|综合\s*Prompt|图片\s*\d+)[^】]*】/u

const encoder = new TextEncoder()

function byteLength(text) {
  return encoder.encode(text).length
}

function plainText(raw) {
  return String(raw ?? '')
    .replace(/\r\n?/gu, '\n')
    .replace(ANSI_SEQUENCE, '')
    .replace(ZERO_WIDTH_CHARS, '')
    .replace(CONTROL_CHARS, '')
}

function cleanCandidateLine(raw) {
  let text = plainText(raw)
  text = text.replace(/<!--[\s\S]*?-->/gu, ' ')
  text = text.replace(/<[^>\n]{1,160}>/gu, ' ')
  text = text.replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/gu, '$1')
  text = text.replace(/\*\*|__|~~|`+/gu, '')
  for (let index = 0; index < 4; index++) {
    const before = text
    text = text.replace(/^\s*>\s*/u, '')
    text = text.replace(/^\s*#{1,6}\s+/u, '')
    text = text.replace(/^\s*(?:[-*+•·]\s+|\d{1,3}[.)、]\s+|\[[ xX]\]\s+)/u, '')
    text = text.replace(BRACKET_LABEL, '')
    if (text === before) break
  }
  return text
}

// 清理首尾装饰：引号、括号、句末标点、标题前的强调/项目符号痕迹。
function tidyTitle(text) {
  let title = String(text ?? '').replace(/\s+/gu, ' ').trim()
  title = title.replace(/^[「『《〈（(\[【"'“”‘’—–*~-]+/u, '')
  for (let index = 0; index < 4; index++) {
    const before = title
    title = title.replace(/[。！？!?；;…，,、：:\-—–~·*]+$/u, '').trim()
    title = title.replace(/[」』》〉）)\]】"'“”‘’]+$/u, '').trim()
    if (title === before) break
  }
  return title
}

export function truncateUtf8(text, maxBytes = MAX_TITLE_BYTES) {
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : MAX_TITLE_BYTES
  let output = ''
  let used = 0
  for (const char of String(text ?? '')) {
    const size = byteLength(char)
    if (used + size > limit) break
    output += char
    used += size
  }
  return output
}

// 作者显式标题（保存表单、重命名）只做排版清洗和硬上限，不从正文派生。
export function normalizeStoryTitle(title, { maxChars = HARD_TITLE_CHARS } = {}) {
  if (typeof title !== 'string') return ''
  const text = plainText(title).replace(/\s+/gu, ' ').trim()
  return [...text].slice(0, maxChars).join('').trim()
}

// 尽量贴近宿主自动标题：空白折叠成单个空格，按空白分词取前 maxWords 个，再按
// UTF-8 字节截断。宿主未在 profile 中配置 fallbackMaxWords/fallbackMaxBytes，按
// 观察到的 40 字节与文档示例的 8 词近似。
export function hostAutoTitle(text, { maxWords = 8, maxBytes = MAX_TITLE_BYTES } = {}) {
  const cleaned = plainText(text).replace(/\s+/gu, ' ').trim()
  const words = cleaned.split(' ').filter(Boolean).slice(0, Math.max(1, maxWords)).join(' ')
  return truncateUtf8(words, maxBytes)
}

export function storyTitleFromText(raw, { maxChars = MAX_TITLE_CHARS, maxBytes = MAX_TITLE_BYTES } = {}) {
  if (typeof raw !== 'string') return ''
  const lines = plainText(raw).split('\n')
  let inFence = false
  for (const rawLine of lines) {
    const trimmedLine = rawLine.trim()
    if (FENCE_LINE.test(trimmedLine)) {
      inFence = !inFence
      continue
    }
    if (inFence || !trimmedLine) continue
    if (HORIZONTAL_RULE.test(trimmedLine) || CHAPTER_ONLY_LINE.test(trimmedLine)) continue
    const cleaned = cleanCandidateLine(rawLine)
    const trimmed = cleaned.trim()
    if (!trimmed) continue
    if (STRUCTURAL_LABEL.test(trimmed) || META_LINE.test(trimmed)) continue
    // 只取第一行中的第一个可读子句：优先于整行截断，避免把相邻句子的标点和
    // 后续句子一起带进标题。
    const firstClause = trimmed.split(CLAUSE_SEPARATOR).map(part => part.trim()).find(Boolean) ?? ''
    let title = tidyTitle(firstClause)
    if (!title || !HAS_CONTENT_CHAR.test(title) || title.length < 2) continue
    title = tidyTitle(truncateUtf8(title, maxBytes))
    if ([...title].length > maxChars) title = [...title].slice(0, maxChars).join('')
    title = tidyTitle(title)
    if (!title || !HAS_CONTENT_CHAR.test(title)) continue
    return title
  }
  return ''
}

// 从已保存的开局素材派生标题。优先级：开场接续（故事真正开始的地方）→ 综合
// Prompt → 背景历史 → 前置剧情 → 特殊世界/时间地点等补充 → 附件备注。这样作者
// 只填综合 Prompt 或背景历史、或只贴一张带备注的图片时也能得到可读标题。
export function storyTitleFromOpening(opening = {}, { prologue = '', maxBytes = MAX_TITLE_BYTES } = {}) {
  if (!opening || typeof opening !== 'object') return ''
  const sections = opening.sections && typeof opening.sections === 'object' && !Array.isArray(opening.sections) ? opening.sections : {}
  const notes = Array.isArray(opening.attachments)
    ? opening.attachments.map(item => item?.note).filter(note => typeof note === 'string' && note.trim())
    : []
  const candidates = [
    sections.opening,
    opening.rawPrompt,
    sections.background,
    prologue,
    opening.continuation,
    sections.placeTime,
    sections.specialWorld,
    ...notes,
    sections.materialDirectives,
  ]
  for (const candidate of candidates) {
    const title = storyTitleFromText(candidate, { maxBytes })
    if (title) return title
  }
  return ''
}

// 判断一个标题是否属于需要迁移的旧自动标题：宿主 fallback 原文（或旧实现取
// 首行的截断结果）或含结构标签片段。
export function looksAutoTitle(title, { message = '' } = {}) {
  const clean = normalizeStoryTitle(title)
  if (!clean) return true
  if (AUTO_TITLE_MARKERS.test(clean)) return true
  const candidate = message ? storyTitleFromText(message) : ''
  const firstLine = message ? (plainText(message).trim().split('\n').map(line => line.trim()).find(Boolean) ?? '') : ''
  const flatFirstLine = firstLine.replace(/\s+/gu, ' ')
  if (message) {
    // Host fallback title from the first message bytes: auto only when it is
    // lossy (truncated or mixed across the opening), not when it already is
    // the readable first clause of the opening.
    if (clean === hostAutoTitle(message) && clean !== candidate) return true
    // Legacy implementation took the first 48 characters of the first line.
    if (flatFirstLine.length > 48 && clean === flatFirstLine.slice(0, 48) && clean !== candidate) return true
  }
  return false
}

export function deriveStoryTitle({ title = '', opening = {}, prologue = '', message = '', trustTitle = false, maxBytes = MAX_TITLE_BYTES } = {}) {
  const explicit = normalizeStoryTitle(title)
  const placeholder = explicit === '' || explicit === '未命名故事' || explicit === '未命名推演'
  if (!placeholder) {
    if (trustTitle) return explicit
    if (!looksAutoTitle(explicit, { message })) return explicit
  }
  const derived = storyTitleFromOpening(opening, { prologue, maxBytes })
  if (derived) return derived
  return explicit
}
