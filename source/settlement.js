/**
 * 场景末结算：把"最近几轮正文 + 当前状态"整理成**候选**。
 *
 * 边界：
 *  - 这里只产出候选（proposals），永不写账本、永不改状态；
 *  - 模型输出不是事实，解析失败就整次失败，不落任何半成品；
 *  - who 只能是在场角色，未知角色直接丢弃并给出警告，不猜身份。
 *
 * 本文件是纯函数，便于单测（不依赖宿主或模型）。
 */

const MAX_STATE_CHANGES = 8
const MAX_KNOWLEDGE_CHANGES = 8

/** 结算提示词：只提取已发生的事实，不确定项单独列出。 */
export function buildSettlementPrompt({ cast = [], stateText = '', turns = [], knowledge = null } = {}) {
  const castLines = cast.map(card => `- ${card.name}（id: ${card.id}）`).join('\n') || '（无）'
  const turnLines = turns
    .map((turn, index) => `【第 ${index + 1} 段】${String(turn.evidence && turn.evidence.quote ? turn.evidence.quote : turn.summary ?? '').slice(0, 700)}`)
    .join('\n\n') || '（没有可结算的正文）'
  const knownLines = Array.isArray(knowledge && knowledge.facts)
    ? knowledge.facts.slice(0, 12).map(fact => `- ${fact.proposition}`).join('\n')
    : ''
  return [
    '你是状态提取器，不是叙事者。输入是已经写出的正文片段与当前状态。',
    '只提取正文中**已经发生**的事实；不推测意图，不补造未发生的世界事实，不替作者角色决定。',
    '无法确认的内容一律放进 uncertain，不要写进 knowledge。',
    '',
    '在场角色（who 只能取这些名字）：',
    castLines,
    '',
    '当前状态原文：',
    String(stateText).slice(0, 2000) || '（空）',
    knownLines === '' ? '' : `\n已有认知条目：\n${knownLines}`,
    '',
    '最近正文：',
    turnLines,
    '',
    '输出**只有一段 JSON**，不要解释、不要 markdown 代码块：',
    '{"summary":"一句话概括","state":["追加到状态的一行（以 - 开头）"],',
    ' "knowledge":[{"who":"角色名","proposition":"可判定的事实","source":"witnessed|told|inferred","belief":"可选：该角色以为/误解成什么（不改变事实）","watch":["正文里可能指代该事实的短语"]}],',
    ' "uncertain":["无法确认的观察"]}',
    '',
    '规则：state 只写需要长期记住的稳定变化；knowledge 只写该角色确实在场/被告知的事；',
    'belief 只在该角色的理解与事实不同（误解、猜测）时填写，它不会改写 proposition；',
    `state 最多 ${MAX_STATE_CHANGES} 条，knowledge 最多 ${MAX_KNOWLEDGE_CHANGES} 条；没有就给空数组。`,
  ].filter(line => line !== '').join('\n')
}

function stripFence(text) {
  const raw = String(text ?? '').trim()
  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(raw)
  return fenced ? fenced[1].trim() : raw
}

/** 从模型输出里取出 JSON 对象；容忍前后多话或代码块。 */
export function extractJsonObject(text) {
  const body = stripFence(text)
  const start = body.indexOf('{')
  if (start < 0) throw new Error('模型输出里没有 JSON 对象')
  const end = body.lastIndexOf('}')
  if (end <= start) throw new Error('结算 JSON 不完整：缺少结束括号')
  const slice = body.slice(start, end + 1)
  try {
    return JSON.parse(slice)
  } catch (error) {
    throw new Error(`结算 JSON 解析失败：${error instanceof Error ? error.message : String(error)}`)
  }
}

function asArray(value) {
  return Array.isArray(value) ? value : []
}

/**
 * 把模型输出转成 proposal.changes。
 * @returns {{changes: object[], summary: string, uncertain: string[], warnings: string[]}}
 */
export function parseSettlementReply(reply, { cast = [] } = {}) {
  const parsed = extractJsonObject(reply)
  const warnings = []
  const changes = []
  const byName = new Map()
  for (const card of cast) {
    byName.set(String(card.name), card.id)
    byName.set(String(card.id), card.id)
  }

  for (const item of asArray(parsed.state).slice(0, MAX_STATE_CHANGES)) {
    const text = typeof item === 'string' ? item.trim() : ''
    if (text === '') continue
    changes.push({ target: 'state', op: 'append', text: text.startsWith('-') ? text : `- ${text}` })
  }

  for (const item of asArray(parsed.knowledge).slice(0, MAX_KNOWLEDGE_CHANGES)) {
    if (item === null || typeof item !== 'object') continue
    const who = String(item.who ?? '').trim()
    const proposition = String(item.proposition ?? '').trim()
    if (proposition === '') continue
    const cardId = byName.get(who)
    if (cardId === undefined) {
      // 不猜身份：未知角色直接丢弃，并让作者看见。
      warnings.push(`丢弃一条认知候选：未知角色「${who}」`)
      continue
    }
    const watch = asArray(item.watch)
      .map(term => String(term).trim())
      .filter(term => term.length >= 2)
      .slice(0, 4)
    const change = {
      target: 'knowledge',
      op: 'add',
      who: cardId,
      proposition,
      source: ['witnessed', 'told', 'inferred'].includes(String(item.source)) ? String(item.source) : 'witnessed',
    }
    const belief = typeof item.belief === 'string' ? item.belief.trim().slice(0, 300) : ''
    if (belief !== '') change.belief = belief
    if (watch.length > 0) change.watch = watch
    changes.push(change)
  }

  const uncertain = asArray(parsed.uncertain)
    .map(item => String(item).trim())
    .filter(item => item !== '')
    .slice(0, 8)

  return {
    changes,
    summary: String(parsed.summary ?? '').trim().slice(0, 120),
    uncertain,
    warnings,
  }
}
