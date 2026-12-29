/** 输出侧说话人权限审计：确定性、只读、只给证据与警告；不改写正文。
 * 只回答"谁在说、说的是哪条受限事实、说话人是否有获知证据"，
 * 不判断世界真相，也不把猜测、提问、假设或谎言自动升级为越权事实。
 */
import { analyzeDialogue, locateQuotes } from './dialogue.js'
import { linkFragments, stableFactId } from './evidence-link.js'

export const SPEAKER_AUDIT_VERSION = 'speaker-audit/2'

const HEDGE = /我猜|猜测|猜|也许|或许|可能|大概|似乎|好像|听说|据说|应该是|大概是|莫非|难道|未必|不确定|不清楚|记不清|印象中|仿佛|简直像/u
const KNOWLEDGE_CLAIM = /我知道|我早就知道|我早知道|我清楚|我晓得|我记得|我当然知道|我一直知道/u
const clean = value => String(value ?? '').replace(/\s+/g, '')

function maskQuotes(text, quotes) {
  const chars = text.split('')
  for (const quote of quotes) {
    for (let index = quote.open; index < quote.close; index += 1) {
      if (chars[index] !== '\n') chars[index] = ' '
    }
  }
  return chars.join('')
}

const CLAUSE_BREAK = /[，,。！？!?；;\n]/u
const SENTENCE_BREAK = /[。！？!?；;\n]/u
const LEADING_NARRATIVE = /[\s，,、]/u

// 审计不确定措辞时只看引语之外、紧邻引语的归属叙述。问题 F-04/SE-08：
// 引语内的“可能/听说/也许/我猜的”只是被引用的话，不能反过来把受限披露降为主观猜测；
// 未闭合引语的内容同样不参与判断（自 open 起遮罩到文末）。
function hedgeNarrativeMask(body, located) {
  const chars = maskQuotes(body, located.quotes).split('')
  for (const incomplete of located.incomplete) {
    for (let index = incomplete.open; index < chars.length; index += 1) {
      if (chars[index] !== '\n') chars[index] = ' '
    }
  }
  return chars.join('')
}

function clauseStartBefore(text, index, floor) {
  let start = index
  while (start > floor && !CLAUSE_BREAK.test(text[start - 1] ?? '')) start -= 1
  return start
}

// 归属句里位于引语前的限定叙述：紧邻引语的分句（如“鲍勃不确定地说：”），
// 以及同一句内更早、以本条说话人为主语的分句（如“鲍勃似乎不确定，鲍勃说：”）。
// 上一句、上一引语、以及已点名的其他角色状态都不计入；不新增任何措辞词表。
function otherCardLeads(clause, speakerName, cardNames) {
  if (!speakerName) return false
  const speakerIndex = clause.indexOf(speakerName)
  return cardNames.some(name => {
    if (!name || name === speakerName) return false
    const index = clause.indexOf(name)
    return index !== -1 && (speakerIndex === -1 || index <= speakerIndex)
  })
}

function preHedgeContext(masked, quote, adjacentStart, priorClose, speakerName, cardNames) {
  let contextStart = adjacentStart
  if (speakerName) {
    let cursor = adjacentStart
    while (cursor > priorClose) {
      const delimiter = cursor - 1
      if (SENTENCE_BREAK.test(masked[delimiter] ?? '') || !CLAUSE_BREAK.test(masked[delimiter] ?? '')) break
      const start = clauseStartBefore(masked, delimiter, priorClose)
      const clause = masked.slice(start, delimiter)
      if (!clause.includes(speakerName)) break
      if (otherCardLeads(clause, speakerName, cardNames)) break
      contextStart = start
      cursor = start
    }
  }
  return masked.slice(contextStart, quote.open)
}

// 引语后紧邻的叙述分句（如“‘密码是 4721。’他似乎并不确定”），不跨句号/分号，
// 不侵入下一条引语的归属短语；若该分句以其他角色为主语（含未点名本条说话人），
// 则是别人的状态，不归本条。
function postHedgeContext(masked, quote, limit, speakerName, cardNames) {
  let start = quote.close
  while (start < limit && LEADING_NARRATIVE.test(masked[start] ?? '')) start += 1
  if (start >= limit || SENTENCE_BREAK.test(masked[start] ?? '')) return ''
  let end = start
  while (end < limit && !CLAUSE_BREAK.test(masked[end] ?? '')) end += 1
  const clause = masked.slice(start, end)
  if (!clause) return ''
  if (otherCardLeads(clause, speakerName, cardNames)) return ''
  return clause
}

function factTerms(fact) {
  const terms = []
  const add = value => {
    const term = clean(value)
    if (term.length >= 2) terms.push(term)
  }
  add(fact.proposition)
  for (const watch of Array.isArray(fact.watch) ? fact.watch : []) add(watch)
  return [...new Set(terms)]
}

function matchTerm(text, terms) {
  const flat = clean(text)
  return terms.find(term => flat.includes(term)) ?? null
}

const factRef = (fact, basis, term) => ({
  factId: fact.id,
  stableId: stableFactId(fact.proposition),
  proposition: fact.proposition,
  basis,
  term,
})

function severityFor(kind) {
  return kind === 'warning' ? 'warn' : 'info'
}

export function auditSpeakerExposure({
  text, knowledge, cast = [], present = [], aliases = [], playerCardId = null,
} = {}) {
  const body = typeof text === 'string' ? text : ''
  const cards = (Array.isArray(cast) ? cast : []).map(card => (typeof card === 'string'
    ? { id: card, name: card }
    : { id: String(card?.id ?? ''), name: String(card?.name ?? card?.id ?? '') })).filter(card => card.id !== '')
  const cardById = new Map(cards.map(card => [card.id, card]))
  const nameOf = id => cardById.get(id)?.name ?? id
  const restricted = (Array.isArray(knowledge?.facts) ? knowledge.facts : [])
    .filter(fact => Array.isArray(fact?.secretFrom) && fact.secretFrom.length > 0)
  const located = locateQuotes(body)
  const presentNames = (Array.isArray(present) ? present : []).map(name => String(name))
  const analysis = cards.length
    ? analyzeDialogue(body, { cards, present: presentNames, aliases: Array.isArray(aliases) ? aliases : [] })
    : { candidates: [] }
  const rows = (Array.isArray(analysis?.candidates) ? analysis.candidates : [])
    .filter(row => Number.isInteger(row?.start) && Number.isInteger(row?.end))

  const findings = []
  const undetermined = []
  const quotes = []
  const seen = new Set()
  const push = finding => {
    const key = `${finding.code}|${finding.offset}|${finding.characterId ?? ''}|${finding.factId ?? ''}`
    if (seen.has(key)) return
    seen.add(key)
    findings.push(finding)
  }

  // 不确定措辞只看引语之外的归属/限定叙述，不看引语内容本身。
  // 【Phase03 F-04/SE-08】旧实现把整段引语（含“可能/听说/也许/我猜的”）并入窗口，
  // 会把被排除说话人的受限披露降为 info；现在引语（含嵌套、未闭合）全部遮罩，
  // 只检查引语紧邻的归属分句与前一分句，上一句/上一引语/其他角色状态均不借用。
  // 归属叙述内的不确定判断仍先于权限分支，保持既有级别语义（hedged→info，其余见下）。
  const maskedNarrative = hedgeNarrativeMask(body, located)
  const cardNames = cards.map(card => card.name).filter(Boolean)
  const adjacentStarts = located.quotes.map((quote, index) => clauseStartBefore(
    maskedNarrative, quote.open, index > 0 ? located.quotes[index - 1].close : 0,
  ))
  for (let quoteIndex = 0; quoteIndex < located.quotes.length; quoteIndex += 1) {
    const quote = located.quotes[quoteIndex]
    const priorQuoteClose = quoteIndex > 0 ? located.quotes[quoteIndex - 1].close : 0
    const nextLimit = quoteIndex + 1 < located.quotes.length ? adjacentStarts[quoteIndex + 1] : body.length
    const quoteText = body.slice(quote.start, quote.end)
    const row = rows.find(candidate => candidate.start === quote.start && candidate.end === quote.end) ?? null
    const matched = restricted.flatMap(fact => {
      const term = matchTerm(quoteText, factTerms(fact))
      return term === null ? [] : [{ fact, term, basis: 'proposition-or-watch' }]
    })
    quotes.push({
      start: quote.start,
      end: quote.end,
      quote: quoteText,
      speakerId: row?.speakerId ?? null,
      speakerName: row?.speakerId ? nameOf(row.speakerId) : null,
      status: row?.status ?? 'review',
      reason: row?.reason ?? (row ? null : 'quote-not-analyzed'),
      factIds: [...new Set(matched.map(item => item.fact.id))],
      factRefs: matched.map(item => factRef(item.fact, item.basis, item.term)),
    })
    if (matched.length === 0) {
      // 完整命题/作者观察词都不命中，但共享了数字或拉丁片段：只记录 undetermined，
      // 不据此把整段文本绑定到事实，也不假装识别了自然语言改写。
      const fragments = restricted.flatMap(fact => linkFragments(fact)
        .filter(item => clean(quoteText).toLowerCase().includes(item.key))
        .map(item => factRef(fact, 'fragment', item.term)))
      if (fragments.length > 0) {
        undetermined.push({
          start: quote.start,
          end: quote.end,
          quote: quoteText,
          reason: 'fragment-only-match',
          factIds: [...new Set(fragments.map(item => item.factId))],
          factRefs: fragments,
        })
      }
      continue
    }
    const speakerId = row?.speakerId ?? null
    const speakerName = speakerId ? nameOf(speakerId) : null
    const factIds = [...new Set(matched.map(item => item.fact.id))]
    if (!row || !speakerId) {
      undetermined.push({
        start: quote.start,
        end: quote.end,
        quote: quoteText,
        reason: row?.reason ?? 'speaker-unresolved',
        factIds,
        factRefs: matched.map(item => factRef(item.fact, item.basis, item.term)),
      })
      continue
    }
    const hedged = HEDGE.test(
      preHedgeContext(maskedNarrative, quote, adjacentStarts[quoteIndex], priorQuoteClose, speakerName, cardNames)
      + '\n'
      + postHedgeContext(maskedNarrative, quote, nextLimit, speakerName, cardNames),
    )
    for (const { fact, term } of matched) {
      const excluded = (fact.secretFrom ?? []).includes(speakerId)
      const entitled = (fact.knownBy ?? []).some(entry => entry.cardId === speakerId && ['witnessed', 'told'].includes(entry.source))
      const base = {
        characterId: speakerId,
        characterName: speakerName,
        factId: fact.id,
        factStableId: stableFactId(fact.proposition),
        factProposition: fact.proposition,
        term,
        quote: quoteText,
        offset: quote.start,
        permission: { excluded, entitled },
      }
      if (hedged) {
        push({
          ...base,
          code: 'knowledge-boundary-hedged-claim',
          level: 'info',
          certainty: 'subjective',
          message: `说话人权限：${speakerName} 的表述含不确定措辞，按猜测/转述保留，不作越权判定。`,
          evidence: `命中：${term}；引语：${quoteText.slice(0, 80)}`,
        })
      } else if (row.reason === 'noncurrent-or-negated-speech') {
        push({
          ...base,
          code: 'knowledge-boundary-nonactual-quote',
          level: 'info',
          certainty: 'nonactual',
          message: `说话人权限：该引语位于假设、否定或非当前语境，无法判定为当前越权陈述。`,
          evidence: `命中：${term}；原因：${row.reason}`,
        })
      } else if (row.reason === 'question-only') {
        push({
          ...base,
          code: 'knowledge-boundary-question',
          level: 'info',
          certainty: 'question',
          message: `说话人权限：该引语是提问而非陈述，不按越权披露处理。`,
          evidence: `命中：${term}`,
        })
      } else if (playerCardId && speakerId === playerCardId) {
        push({
          ...base,
          code: 'knowledge-boundary-player-speech',
          level: 'info',
          certainty: 'player-controlled',
          message: `说话人权限：引语来自玩家控制角色，作者权威不因此改写；仅记录。`,
          evidence: `命中：${term}`,
        })
      } else if (excluded) {
        push({
          ...base,
          code: 'knowledge-boundary-nonknower-speaks',
          level: severityFor('warning'),
          certainty: KNOWLEDGE_CLAIM.test(quoteText) ? 'claims-knowledge-without-record' : entitled ? 'conflicting-records' : 'permission-excluded',
          message: `说话人权限：${speakerName} 被作者标记为不知道「${fact.proposition}」，却在该引语中说出相关内容。`,
          evidence: `命中：${term}；引语：${quoteText.slice(0, 80)}`,
        })
      } else if (entitled) {
        push({
          ...base,
          code: 'knowledge-boundary-entitled-disclosure',
          level: 'info',
          certainty: 'entitled',
          message: `说话人权限：${speakerName} 有获知记录，该披露不构成不知情者越权。`,
          evidence: `命中：${term}`,
        })
      } else {
        push({
          ...base,
          code: 'knowledge-boundary-unevidenced-claim',
          level: severityFor('warning'),
          certainty: KNOWLEDGE_CLAIM.test(quoteText) ? 'claims-knowledge-without-record' : 'no-evidence',
          message: `说话人权限：${speakerName} 没有该事实的 witnessed/told 记录，需人工确认是否越权。`,
          evidence: `命中：${term}；引语：${quoteText.slice(0, 80)}`,
        })
      }
    }
  }

  // 未闭合引语仍可能包含受限命题：只记录不确定，不伪造说话人。
  for (const incomplete of located.incomplete) {
    const tail = body.slice(incomplete.open)
    const matched = restricted.flatMap(fact => {
      const term = matchTerm(tail, factTerms(fact))
      return term === null ? [] : [{ fact, term }]
    })
    if (matched.length === 0) continue
    undetermined.push({
      start: incomplete.open,
      end: body.length,
      quote: tail,
      reason: 'unclosed-quote',
      factIds: [...new Set(matched.map(item => item.fact.id))],
      factRefs: matched.map(item => factRef(item.fact, item.basis ?? 'proposition-or-watch', item.term)),
    })
  }

  const narrationText = maskQuotes(body, located.quotes)
  const flatNarration = narrationText.replace(/\s+/g, '')
  const narration = []
  for (const fact of restricted) {
    for (const term of factTerms(fact)) {
      if (!flatNarration.includes(term)) continue
      narration.push({ factId: fact.id, stableId: stableFactId(fact.proposition), term })
    }
  }

  const warn = findings.filter(finding => finding.level === 'warn').length
  return {
    version: SPEAKER_AUDIT_VERSION,
    findings,
    quotes,
    undetermined,
    narration,
    narrationText,
    summary: {
      quotes: located.quotes.length,
      incompleteQuotes: located.incomplete.length,
      restrictedFacts: restricted.length,
      findings: findings.length,
      warnings: warn,
      infos: findings.length - warn,
      undetermined: undetermined.length,
    },
  }
}

/**
 * 供宿主 recordTurn 入账的紧凑审计证据（不调用模型、不改正文）。
 * 只保留"哪个引语关联到哪条事实"的稳定引用与未决诊断；整段文档是否继承
 * 事实权限由 memory-visibility 依据这些稳定 ID 判定。发言者不确定时
 * speakerId 保持 null，绝不强行绑定 NPC。
 */
export function speakerAuditEvidence(input = {}) {
  const audit = auditSpeakerExposure(input)
  const refs = []
  const add = ({ stableId, factId = null, quote = '', characterId = null, code = null, level = null }) => {
    if (!stableId) return
    const id = String(stableId)
    const text = String(quote ?? '').slice(0, 160)
    const key = `${id}|${text}|${characterId ?? ''}`
    if (refs.some(ref => ref.key === key)) return
    refs.push({ key, factId, stableId: id, quote: text, speakerId: characterId ?? null, code, level })
  }
  for (const finding of audit.findings) {
    add({
      stableId: finding.factStableId,
      factId: finding.factId,
      quote: finding.quote,
      characterId: finding.characterId,
      code: finding.code,
      level: finding.level,
    })
  }
  for (const item of audit.undetermined) {
    for (const ref of Array.isArray(item.factRefs) ? item.factRefs : []) {
      // 片段命中（如只有 4721）不构成事实绑定，只保留 undetermined。
      if (ref.basis === 'fragment') continue
      add({
        stableId: ref.stableId,
        factId: ref.factId,
        quote: item.quote,
        characterId: null,
        code: 'speaker-unresolved',
        level: 'info',
      })
    }
  }
  // 旁白复述受限事实同样要进入审计证据：未加引号的叙述也可以把作者事实带进
  // 摘要/记忆帧。此处只记录稳定 ID 的旁白命中，不判断说话人权限；是否绑定由
  // memory-visibility 按事实完整 ID 决定（不把片段命中算作旁白命中）。
  for (const item of audit.narration) {
    add({
      stableId: item.stableId,
      factId: item.factId ?? null,
      quote: '',
      characterId: null,
      code: 'speaker-narration-hit',
      level: 'info',
    })
  }
  const undetermined = audit.undetermined.map(item => ({
    quote: String(item.quote ?? '').slice(0, 160),
    reason: item.reason,
    factIds: Array.isArray(item.factIds) ? item.factIds : [],
    stableIds: [...new Set((item.factRefs ?? []).map(ref => ref.stableId).filter(Boolean))],
    basis: [...new Set((item.factRefs ?? []).map(ref => ref.basis).filter(Boolean))],
  }))
  return {
    version: SPEAKER_AUDIT_VERSION,
    // 不做静默截断：所有稳定 ID 引用与未决诊断都必须流入 memory-visibility；
    // 丢失 ref 会使受限事实的 speaker-audit 绑定缺口变成 fail-open 风险。
    refs: refs.map(({ key, ...rest }) => rest),
    undetermined,
    summary: audit.summary,
  }
}

/** checkText 使用的警告组装：把说话人审计结果与旁白关键词命中合并为 warning 列表。
 * 引语内命中只由说话人审计负责；旁白命中仍用旧 knowledge-boundary 文案，保持兼容。
 */
export function knowledgeBoundaryWarnings({
  text, knowledge, cast = [], present = [], aliases = [], playerCardId = null, names = {},
} = {}) {
  const idOf = card => (typeof card === 'string' ? card : String(card?.id ?? ''))
  const resolved = (Array.isArray(cast) ? cast : [])
    .map(card => (typeof card === 'string'
      ? { id: card, name: names[card] ?? card }
      : { id: String(card?.id ?? ''), name: String(card?.name ?? card?.id ?? '') }))
    .filter(card => card.id !== '')
  const audit = auditSpeakerExposure({ text, knowledge, cast: resolved, present, aliases, playerCardId })
  const warnings = audit.findings.map(finding => ({
    code: finding.code,
    level: finding.level,
    message: finding.message,
    evidence: finding.evidence,
  }))
  const nameOf = id => resolved.find(card => card.id === id)?.name ?? id
  const flat = String(audit.narrationText ?? '').replace(/\s+/g, '')
  for (const fact of Array.isArray(knowledge?.facts) ? knowledge.facts : []) {
    const blocked = (Array.isArray(cast) ? cast : []).filter(id => (Array.isArray(fact?.secretFrom) ? fact.secretFrom : []).includes(idOf(id)))
    if (blocked.length === 0) continue
    const terms = [fact.proposition, ...(Array.isArray(fact.watch) ? fact.watch : [])]
      .map(term => String(term ?? '').replace(/\s+/g, ''))
      .filter(term => term.length >= 2)
    const hit = terms.find(term => flat.includes(term))
    if (hit === undefined) continue
    warnings.push({
      code: 'knowledge-boundary',
      level: 'warn',
      message: `知情边界：正文旁白出现「${fact.proposition}」，但 ${blocked.map(idOf).map(nameOf).join('、')} 被作者标记为不知道。`,
      evidence: `命中：${hit}`,
    })
  }
  return { warnings, audit }
}
