import { createHash } from 'node:crypto'

export const OPENING_FILE = 'opening-materials.json'
export const OPENING_TEXT_LIMIT = 24_000
const KINDS = new Set(['character', 'body', 'supplement', 'world', 'time'])
export const materialDigest = text => createHash('sha256').update(text, 'utf8').digest('hex')
export const materialCardId = digest => 'ref-' + digest

export function normalizeOpening(input, mode, parse) {
  const { continuation, files, viewpoint } = input
  const rawPrompt = typeof input.rawPrompt === 'string' ? input.rawPrompt : ''
  const sections = input.sections && typeof input.sections === 'object' && !Array.isArray(input.sections) ? input.sections : {}
  if (continuation.length > OPENING_TEXT_LIMIT || rawPrompt.length > OPENING_TEXT_LIMIT) throw new Error('开局文本超过长度限制或格式无效。')
  const normalizedSections = {}
  for (const key of ['background', 'opening', 'materialDirectives', 'placeTime', 'specialWorld']) {
    const value = sections[key] ?? ''
    if (typeof value !== 'string' || value.length > OPENING_TEXT_LIMIT) throw new Error('开局分区文本格式无效或过长。')
    normalizedSections[key] = value
  }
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
  for (const file of normalized) {
    if (['body', 'supplement'].includes(file.kind) && !cardDigests.has(file.role)) throw new Error('请为「' + file.name + '」选择所属角色。')
  }
  const selected = viewpoint || (mode === 'formal' && cards.length === 1 ? cards[0].sha256 : null)
  if (selected && !cardDigests.has(selected)) throw new Error('请明确选择主视角角色。')
  const settings = input.settings ?? {}
  const field = (key, limit) => {
    const value = settings[key] ?? ''
    if (typeof value !== 'string' || value.length > limit) throw new Error('城市或时间设定长度无效。')
    return value
  }
  const city = field('city', 120)
  const explicitWorldText = field('worldText', 8000).trim()
  const explicitTimeText = field('timeText', 8000).trim()
  const date = field('date', 10)
  const clock = field('clock', 5)
  // 分区原文会由 journeyUserMessage 送进首轮消息；settings 只补它没有覆盖的背景。
  // 合并完全相同的作者原文，避免旧卷与结构化分区同时进入 world/time 上下文。
  const mergeAuthored = (...parts) => {
    const unique = []
    for (const part of parts.map(text => text.trim()).filter(Boolean)) {
      if (unique.some(existing => existing === part || existing.includes(part))) continue
      const contained = unique.findIndex(existing => part.includes(existing))
      if (contained >= 0) unique.splice(contained, 1, part)
      else unique.push(part)
    }
    return unique.join('\n\n')
  }
  const normalizedWorldText = mergeAuthored(explicitWorldText, normalizedSections.specialWorld)
  const normalizedTimeText = mergeAuthored(explicitTimeText, normalizedSections.placeTime)
  const choice = (kind, hasText, label) => {
    const hasFiles = normalized.some(file => file.kind === kind)
    const selected = settings[kind + 'Source']
    if (hasText && hasFiles && !['text', 'files'].includes(selected)) throw new Error('请选择' + label + '使用填写内容还是引用文件。')
    return hasText && hasFiles ? selected : hasFiles ? 'files' : hasText ? 'text' : null
  }
  const attachments = Array.isArray(input.attachments) ? input.attachments : []
  if (!cards.length && mode === 'formal' && !rawPrompt.trim() && !normalizedSections.background.trim() && !normalizedSections.opening.trim() && attachments.length === 0) {
    throw new Error('可留空角色资料开始；也可在分区或综合 Prompt 中提供故事设定。')
  }
  if (attachments.length > 12) throw new Error('开局最多附带 12 张图片。')
  const normalizedAttachments = attachments.map(item => {
    if (!item || item.type !== 'image' || !/^image\/(png|jpeg|webp|gif)$/iu.test(item.mediaType) || typeof item.data !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/u.test(item.data)) {
      throw new Error('开局图片格式或数据无效。')
    }
    const bytes = Buffer.from(item.data, 'base64')
    if (!bytes.length || bytes.length > 10 * 1024 * 1024) throw new Error('单张开局图片不能超过 10 MB。')
    return { type: 'image', mediaType: item.mediaType, data: item.data, name: String(item.name ?? 'image').slice(0, 255), note: String(item.note ?? '').slice(0, 1000), section: String(item.section ?? 'rawPrompt').slice(0, 40), sha256: materialDigest(bytes) }
  })
  return { schema: 2, files: normalized, continuation, rawPrompt, sections: normalizedSections, attachments: normalizedAttachments, viewpoint: selected, settings: {
    city, worldText: normalizedWorldText, timeText: normalizedTimeText, date, clock,
    worldSource: choice('world', Boolean(city.trim() || normalizedWorldText), '城市与世界设定'),
    timeSource: choice('time', Boolean(normalizedTimeText.trim() || date || clock), '时间设定'),
  } }
}


export function journeyUserMessage(prologue, continuation, opening = null) {
  if (typeof prologue !== 'string' || typeof continuation !== 'string') throw new Error('请填写有效的剧情文本。')
  const blocks = []
  if (opening?.rawPrompt?.trim()) blocks.push(opening.rawPrompt)
  if (opening?.sections) {
    const labels = { background: '背景历史', opening: '开场', materialDirectives: '外置资料及读取要求', placeTime: '城市、时间和原作时间点', specialWorld: '特殊世界补充' }
    for (const [key, label] of Object.entries(labels)) {
      const text = opening.sections[key]
      if (text?.trim() && text !== opening.rawPrompt) blocks.push(`【${label}｜作者原文】\n${text}`)
    }
  }
  if (prologue.trim() && prologue !== opening?.sections?.background) blocks.push('【前置剧情｜作者确定的既定历史】\n' + prologue)
  if (continuation.trim() && continuation !== opening?.sections?.opening) blocks.push('【开局接续｜作者给出的当前场景及动作】\n' + continuation)
  if (!blocks.length) {
    const images = opening?.attachments ?? []
    if (images.length) blocks.push('【开局图片｜作者提供的参考图，说明仅为参考而非既定事实】')
  }
  for (const [index, image] of (opening?.attachments ?? []).entries()) {
    const label = { rawPrompt: '综合 Prompt', background: '背景历史', opening: '开场', materialDirectives: '外置资料及读取要求', placeTime: '城市、时间和原作时间点', specialWorld: '特殊世界补充' }[image.section] ?? '综合 Prompt'
    if (image.note?.trim()) blocks.push(`【图片 ${index + 1}｜归属：${label}｜作者说明（参考，不是自动事实）】\n${image.note.trim()}`)
  }
  if (!blocks.length) throw new Error('请填写分区内容、综合 Prompt，或添加图片。')
  return blocks.join('\n\n')
}
