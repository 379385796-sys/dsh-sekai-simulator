import { createHash } from 'node:crypto'

export const OPENING_FILE = 'opening-materials.json'
export const OPENING_TEXT_LIMIT = 24_000
const KINDS = new Set(['character', 'body', 'supplement', 'world', 'time'])
export const materialDigest = text => createHash('sha256').update(text, 'utf8').digest('hex')
export const materialCardId = digest => 'ref-' + digest

export function normalizeOpening(input, mode, parse) {
  const { continuation, files, viewpoint } = input
  if (typeof continuation !== 'string' || continuation.length > OPENING_TEXT_LIMIT) throw new Error('开局接续超过长度限制或格式无效。')
  if (!Array.isArray(files) || files.length > 12) throw new Error('最多可引用 12 份角色资料。')
  let bytes = 0
  const digests = new Set()
  const normalized = files.map(file => {
    if (!file || typeof file.name !== 'string' || file.name.length > 255 || !/\.(txt|md|markdown|json)$/iu.test(file.name) ||
        /[/\\\u0000-\u001f]/u.test(file.name)) throw new Error('只支持 UTF-8 TXT、Markdown 和 JSON 角色资料。')
    if (!KINDS.has(file.kind) || typeof file.text !== 'string' || !file.text.trim() ||
        /[\u0000-\u0008\u000b\u000c\u000e-\u001f\uFFFD]/u.test(file.text)) {
      throw new Error('无法读取「' + file.name + '」的 UTF-8 正文，或资料类型无效。')
    }
    const size = Buffer.byteLength(file.text)
    bytes += size
    if (size > 400_000 || bytes > 600_000) throw new Error('单个文件限 400 KB，合计限 600 KB。')
    const sha256 = materialDigest(file.text)
    if (sha256 !== file.sha256) throw new Error('「' + file.name + '」校验不符，请重新读入。')
    if (digests.has(sha256)) throw new Error('引用内容重复：' + file.name)
    digests.add(sha256)
    const source = typeof file.source === 'string' ? file.source.slice(0, 2048) : file.name
    return { name: file.name, source, sha256, kind: file.kind, text: file.text,
      normalizedText: parse(file.name, file.text, file.kind), role: file.kind === 'character' ? sha256 : (file.role ?? null) }
  })
  const cards = normalized.filter(file => file.kind === 'character')
  const cardDigests = new Set(cards.map(file => file.sha256))
  if (!cards.length && mode === 'formal') throw new Error('正式模式需要至少一张角色卡与明确的主视角。')
  for (const file of normalized) {
    if (['body', 'supplement'].includes(file.kind) && !cardDigests.has(file.role)) throw new Error('请为「' + file.name + '」选择所属角色。')
  }
  const selected = viewpoint || (cards.length === 1 ? cards[0].sha256 : null)
  if ((cards.length || selected) && !cardDigests.has(selected)) throw new Error('请明确选择主视角角色。')
  const settings = input.settings ?? {}
  const field = (key, limit) => {
    const value = settings[key] ?? ''
    if (typeof value !== 'string' || value.length > limit) throw new Error('城市或时间设定长度无效。')
    return value
  }
  const city = field('city', 120)
  const worldText = field('worldText', 8000)
  const timeText = field('timeText', 8000)
  const date = field('date', 10)
  const clock = field('clock', 5)
  const choice = (kind, hasText, label) => {
    const hasFiles = normalized.some(file => file.kind === kind)
    const selected = settings[kind + 'Source']
    if (hasText && hasFiles && !['text', 'files'].includes(selected)) throw new Error('请选择' + label + '使用填写内容还是引用文件。')
    return hasText && hasFiles ? selected : hasFiles ? 'files' : hasText ? 'text' : null
  }
  return { schema: 1, files: normalized, continuation, viewpoint: selected, settings: {
    city, worldText, timeText, date, clock,
    worldSource: choice('world', Boolean(city.trim() || worldText.trim()), '城市与世界设定'),
    timeSource: choice('time', Boolean(timeText.trim() || date || clock), '时间设定'),
  } }
}


export function journeyUserMessage(prologue, continuation) {
  if (typeof prologue !== 'string' || typeof continuation !== 'string') throw new Error('请填写有效的剧情文本。')
  const blocks = []
  if (prologue.trim()) blocks.push('【前置剧情｜作者确定的既定历史】\n' + prologue)
  if (continuation.trim()) blocks.push('【开局接续｜作者给出的当前场景及动作】\n' + continuation)
  if (!blocks.length) throw new Error('请先填写前置剧情或开局接续。')
  return blocks.join('\n\n')
}
