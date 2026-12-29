/**
 * 低频语义整理 · 协议层。
 *
 * 只定义"批次输入长什么样、模型该返回什么、返回如何被安全解析"。
 * 这里不做任何权限判断——能不能写进认知，由 gate.js 决定。
 *
 * 协议版本独立于 communication/knowledge 版本：批次格式变化不应让已有的
 * 认知派生失效，反之亦然。
 */
export const SEMANTIC_PROTOCOL = 'sekai-semantic/1'
export const RECOGNIZER = 'semantic-subagent/1'
export const MAX_QUOTE_CHARS = 300

const TYPE_SET = new Set(['H', 'B', 'U'])
const RECEPTION_SET = new Set(['full', 'partial', 'unclear', 'reported', 'inferred'])

/** 只抽取 JSON 对象；拒绝把整段解释当结果。 */
export function extractJson(text) {
  const raw = String(text ?? '').replace(/^\uFEFF/, '').trim()
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const body = fenced ? fenced[1] : raw
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start < 0 || end <= start) return { ok: false, reason: 'no-json-object', value: null }
  try {
    return { ok: true, reason: null, value: JSON.parse(body.slice(start, end + 1)) }
  } catch (error) {
    return { ok: false, reason: `json-parse-failed:${error.message}`, value: null }
  }
}

const finite = value => typeof value === 'number' && Number.isFinite(value)
const text = value => (typeof value === 'string' ? value : '')

/**
 * 形状校验只保证"字段可被程序处理"，不代表内容成立。
 * 语义真假与授权在 gate.js 与现实证据链里判断。
 */
export function normalizeResponse(value) {
  const problems = []
  const list = Array.isArray(value?.candidates) ? value.candidates : null
  if (!list) return { ok: false, reason: 'missing-candidates-array', candidates: [], problems: ['candidates'] }
  const candidates = []
  list.forEach((item, index) => {
    const cid = `c${index + 1}`
    if (!item || typeof item !== 'object') { problems.push(`${cid}:not-object`); return }
    const type = text(item.type).toUpperCase()
    const candidate = {
      cid,
      type: TYPE_SET.has(type) ? type : 'U',
      eventId: text(item.eventId),
      hearerId: item.hearerId === null ? null : text(item.hearerId),
      speakerId: item.speakerId === null ? null : text(item.speakerId),
      // B3：远程/电话/消息的 H 必须由渠道记录与回执证明，不能靠“两人不同框”放宽门禁。
      channelId: item.channelId === null || item.channelId === undefined || item.channelId === '' ? null : text(item.channelId),
      messageId: item.messageId === null || item.messageId === undefined || item.messageId === '' ? null : text(item.messageId),
      start: finite(item.start) ? Math.trunc(item.start) : null,
      end: finite(item.end) ? Math.trunc(item.end) : null,
      quote: text(item.quote),
      reception: RECEPTION_SET.has(text(item.reception)) ? text(item.reception) : 'unclear',
      basis: text(item.basis) || 'unspecified',
      proposition: text(item.proposition) || text(item.quote),
      confidence: finite(item.confidence) ? Math.max(0, Math.min(1, item.confidence)) : null,
      attribution: item.attribution && typeof item.attribution === 'object'
        ? { start: finite(item.attribution.start) ? Math.trunc(item.attribution.start) : null, end: finite(item.attribution.end) ? Math.trunc(item.attribution.end) : null, quote: text(item.attribution.quote) }
        : null,
      notes: text(item.notes).slice(0, 240),
      // 下标不是信任锚点：原话 + 账本哈希才是。模型可以只给原话，由程序唯一定位；
      // 给出下标时仍要逐字正确（否则按现有规则重锚定或拒绝）。
      shapeOk: Boolean(text(item.eventId)) && text(item.quote) !== '',
    }
    if (!candidate.shapeOk) problems.push(`${cid}:incomplete-quote`)
    if (!finite(item.start) || !finite(item.end)) problems.push(`${cid}:span-omitted`)
    if (!TYPE_SET.has(type)) problems.push(`${cid}:unknown-type->U`)
    candidates.push(candidate)
  })
  return { ok: true, reason: null, candidates, problems, notes: text(value.notes).slice(0, 500) }
}

const SYSTEM = `你是 SEKAI 的「认知整理子代理」。你只读一批已经写完的正文轮次，输出"谁从这段交流里获得了什么信息"的结构化候选。
你不是作者：不续写、不改写故事、不判断世界真相、不输出作者行动。

判断范围：
- 谁在说话、谁在听（动作代替"说"、代词承接、连续无归属对白、问答相邻）。
- 完整听到 / 只听到一部分 / 没听清 / 只是转述或猜测。
- 同一次交流里，不同人物分别接收到的不同内容。
- 引语以称呼开头时，该称呼对象不是说话人，不要据此判断 speakerId。

硬性要求：
- 只用给定的人物 id 与 eventId。
- quote 必须逐字照抄正文（含标点），不要改写、不要概括、不要补字。
- start/end 可以省略：程序会在该轮正文里按原话唯一定位。若你确定下标，也可以给出，
  但必须满足 text.slice(start,end) === quote；不确定就不要写。
- H 的 quote 必须是引号内的原话，不超过 300 字；proposition 用原话，不概括。
- 电话、语音、短信、群聊等非物理同场的 H：必须从【渠道记录】中选择与轮次、发送者、接收者匹配的 channelId 与 messageId；只有该接收者的回执为 read 或 answered 才算听到/读到，未读、未接、未送达、queued、missed、unanswered、unreachable 不得作为 H。不要自行编造 channelId/messageId，没有匹配记录就输出 U。
- 群聊按逐人回执判断：只对实际已读/接听的 hearer 输出 H；其他成员不得因为“在群里”就自动共享内容。
- H 只指人物用口说出的原话。写在纸上、印在牌子/书页/屏幕上，或短信、邮件、聊天记录等电子文本里的文字，即使带引号也不是口头说出，不要输出 H；人物把纸面或屏幕上的字念/读出声、或口头说出提到纸/屏幕的话，仍是 H。
- 同场不等于听见。正文写明某人没听见/听不见/没在听、被耳罩耳塞堵住，或与说话人隔墙、隔着门、一人在门外一人在屋内等明确障碍时，不得给该人物输出 H（正文只写“只听到一部分/听了一半”时才可输出 reception:"partial"）。普通直接对话和没有明确障碍的同场交流照常判断。
- "心想/梦见/如果/要是/明天会说/本来要说/打算说"不是已经发生的交流。
- 不输出世界事实、事件真相、未来剧情。
- 不确定就输出 U，或降低 confidence；不要为凑数编造。

输出：只输出一个 JSON 对象，不要解释、不要声明缺口、不要提问、不要 Markdown 围栏。`

/** 批次里的在场标签必须保留四态语义，不能把 unlisted/unconfirmed 缩写成“（无）”。 */
function presenceLabel(item) {
  if (item.presenceStatus === 'none') return '（无）'
  if (item.presenceStatus === 'unlisted') return '未列出（不表示无人）'
  if (item.presenceStatus === 'unconfirmed') return '未确认'
  return (Array.isArray(item.present) && item.present.length ? item.present.join('、') : '（无）')
}

/**
 * 组装一次批次请求。
 * events 必须已经过 resolve.js 的全文解析；excerpt-only 的事件不进入语义批处理，
 * 否则模型会"读懂"一段程序无法证明属于本轮正文的摘录。
 */
export function buildBatchRequest({ storyId, batchId, trigger, window, cast = [], aliases = [], events = [], knownLines = [], channels = [], nowSeq = 0 }) {
  const roster = cast.map(card => `${card.id}=${card.name}`).join('；')
  const lines = []
  lines.push(`【批次】story=${storyId} batch=${batchId} trigger=${trigger?.kind ?? 'batch-window'} 当前最后事件序号=${nowSeq}`)
  lines.push(`【人物】${roster || '（无）'}`)
  lines.push(`【作者控制身份】${aliases.length ? aliases.join('、') : '无'}`)
  lines.push(`【已有认知摘要】${knownLines.length ? '' : '（无）'}`)
  for (const line of knownLines.slice(0, 24)) lines.push(`- ${line}`)
  // B3：只列已登记的渠道/消息/逐人回执；没有记录就不应产生远程 H。
  if (Array.isArray(channels) && channels.length > 0) {
    lines.push('【渠道记录（仅证明发送与回执，不改变 H/B/U 类型）】')
    for (const item of channels.slice(-24)) {
      const receipts = Object.entries(item.receipts ?? {}).map(([id, status]) => `${id}=${status}`).join('、') || '（无）'
      lines.push(`- channel=${item.channelId} kind=${item.kind} message=${item.messageId} event=${item.eventId} speaker=${item.speakerId} recipients=${item.recipientIds.join('、')} status=${item.status} receipts=${receipts}`)
    }
  } else {
    lines.push('【渠道记录】无。远程/电话/消息场景的 H 只能输出 U，除非正文有已登记且已读/接听的匹配记录。')
  }
  lines.push('【轮次】按时间顺序；每段前的在场名单是该轮请求的实际在场依据；未列出/未确认不等于无人。')
  for (const item of events) {
    lines.push('')
    lines.push(`### ${item.eventId} | 第${item.turnSeq}轮 | seq=${item.seq} | 在场：${presenceLabel(item)} | 地点：${item.location || '未知'} | 时间：${item.time || '未知'} | 来源：${item.tier}（${item.text.length}字）`)
    lines.push(item.text)
  }
  lines.push('')
  lines.push('【输出格式｜必须逐字遵守】')
  lines.push('{"candidates":[{"type":"H","eventId":"e-000002","hearerId":"ye","speakerId":"xu","start":10,"end":25,"quote":"原文逐字片段","reception":"full","basis":"action-attribution","proposition":"同一段原文","confidence":0.9,"attribution":{"start":0,"end":9,"quote":"归属片段"},"channelId":null,"messageId":null,"notes":""}]}')
  lines.push('- 顶层只有 candidates 一个键；没有候选就输出 {"candidates":[]}。')
  lines.push('- type 只能是 H（听到原话）/B（形成理解或误解）/U（无法判断）。')
  lines.push('- hearerId 是听到的人，speakerId 是说话的人；两者都必须是上面名单里的 id。')
  lines.push('- 物理同场的 H 可省略 channelId/messageId；非物理同场（电话/消息/群聊）必须给出匹配的 channelId 与 messageId，且该 hearer 回执为 read 或 answered。')
  lines.push('- quote 必须与正文逐字一致（含标点）；start/end 可省略，程序会唯一定位。')
  lines.push(`- 只处理上面 ${events.length} 个轮次。除该 JSON 外不要输出任何字符。`)
  return {
    protocol: SEMANTIC_PROTOCOL,
    system: SYSTEM,
    user: lines.join('\n'),
    meta: { storyId, batchId, protocol: SEMANTIC_PROTOCOL, eventIds: events.map(e => e.eventId), window, trigger },
  }
}
