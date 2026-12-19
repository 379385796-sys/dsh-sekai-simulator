/**
 * 权限门禁：语义模型可以提出判断，但只有通过这些确定性检查的候选才能进入认知视图。
 *
 * 门禁只回答四个问题：
 *   1. 这条来源是不是一次真实完成、且原文可核验的生成事件？
 *   2. 引用区间是否逐字落在该事件正文的引号内？
 *   3. 人物身份、在场、作者控制权是否自洽？
 *   4. 这句话在当前时点是否"真的说出口了"（不是心想、假设、将来、本来要）？
 *
 * 它不判断"这句话是否属实"，也不产生世界事实：H 只是"某人听到了这句原话"。
 */
import { communicationHash } from '../communication.js'
import { locateQuotes } from '../dialogue.js'
import { MAX_QUOTE_CHARS, RECOGNIZER } from './protocol.js'
import { channelProof } from '../stage2/channels.js'

const NONACTUAL = /如果|要是|假如|倘若|本想|本来要|本来想|打算|准备|心想|心想道|暗想|想道|思忖|梦里|梦见/
const THOUGHT = /心想|暗想|想道|思忖|在心里|默默想/
const ATTR = /说|道|问|答|解释|告诉|提醒|补充|开口|念|喊|叫|低声|轻声|回应|接过话/

function stripSeal(record) {
  const { seal, ...body } = record
  return body
}

/**
 * 绑定校验：与 deriveCommunication 使用同一套 seal 与身份字段，
 * 但不要求 "账本摘录 == 全文"——那一条正是本轮要绕开的能力缺口。
 * 全文完整性由 resolve.js 的哈希校验单独保证。
 */
export function verifyBinding(event) {
  const communication = event?.evidence?.communication
  const fail = reason => ({ ok: false, reason })
  if (!communication || communication.status !== 'bound') return fail(`communication-${communication?.status ?? 'missing'}`)
  if (communication.seal !== communicationHash(stripSeal(communication))) return fail('seal-mismatch')
  const request = communication.request
  if (!request) return fail('request-missing')
  if (event.seq !== request.ledgerSeq + 1) return fail('ledger-seq-mismatch')
  if (request.storyId !== event.storyId) return fail('story-mismatch')
  if (request.sessionId !== event.evidence?.sessionId) return fail('session-mismatch')
  if (communication.completion?.messageSeq !== event.evidence?.messageSeq) return fail('message-seq-mismatch')
  if (communication.completion?.turnSeq !== event.evidence?.turnSeq) return fail('turn-seq-mismatch')
  if (communication.completion?.textHash !== event.evidence?.textHash) return fail('completion-hash-mismatch')
  const source = request.requestMessage?.source
  if (source?.kind !== 'roleplay-lab/context') return fail('not-owned-context')
  if (request.requestMessage?.text && source?.textHash !== communicationHash(request.requestMessage.text)) return fail('request-text-hash-mismatch')
  const presence = request.scene?.presence
  const presenceValid = Boolean(presence && typeof presence === 'object' && !Array.isArray(presence)
    && ['listed', 'none', 'unlisted', 'unconfirmed'].includes(presence.status))
  if (!Array.isArray(request.scene?.present) && !presenceValid) return fail('scene-present-missing')
  return { ok: true, reason: null }
}

function sentenceAround(text, index) {
  let start = index
  while (start > 0 && !/[。！？!?；;\n]/.test(text[start - 1])) start -= 1
  let end = index
  while (end < text.length && !/[。！？!?；;\n]/.test(text[end])) end += 1
  return text.slice(start, end)
}

/**
 * 模型有时把引号本身也包含进 quote（“……”）。引号是标点，不是原话内容：
 * 成对剥离一层，并同步修正下标；只处理首尾成对的引号，不做任何模糊匹配。
 */
const QUOTE_PAIRS = new Map([['“', '”'], ['‘', '’'], ['「', '」'], ['『', '』'], ['"', '"']])
function trimQuoteMarks(value, start, end) {
  if (value.length < 2 || end - start < 2) return { quote: value, start, end, trimmed: false }
  if (QUOTE_PAIRS.get(value[0]) !== value[value.length - 1]) return { quote: value, start, end, trimmed: false }
  return { quote: value.slice(1, -1), start: start + 1, end: end - 1, trimmed: true }
}

function enclosingQuote(text, start, end) {
  const located = locateQuotes(text)
  return located.quotes.find(quote => quote.start <= start && end <= quote.end) ?? null
}

const normalize = value => String(value ?? '').replace(/[\s，。、；：？！,.;:?!“”‘’"'「」『』]/g, '')

/**
 * @param {object} input
 * @param {Array} input.candidates 协议层已规范化的候选
 * @param {Map<string,{event:object,resolved:object,present:string[],turnSeq:number}>} input.batch
 * @param {Map<string,{id:string,name:string}>} input.cast
 * @param {string[]} input.aliases 作者控制身份
 * @param {Set<string>} input.activeIds 当前有效（未撤回）事件 id
 */
export function gateCandidates({ candidates = [], batch, cast, aliases = [], activeIds, channels = null }) {
  const accepted = []
  const beliefs = []
  const undecided = []
  const rejected = []
  const aliasSet = new Set(aliases.map(String))
  for (const candidate of candidates) {
    const reject = (reason, extra = {}) => rejected.push({ ...pick(candidate), status: 'rejected', reason, ...extra })
    const item = batch.get(candidate.eventId)
    if (!item) { reject('event-not-in-batch'); continue }
    if (activeIds && !activeIds.has(candidate.eventId)) { reject('event-retracted'); continue }
    if (item.event.kind !== 'turn') { reject('not-a-turn-event'); continue }
    const binding = verifyBinding(item.event)
    if (!binding.ok) { reject(`binding-${binding.reason}`); continue }
    if (item.resolved.tier === 'excerpt-only') { reject('source-excerpt-only'); continue }
    if (!item.resolved.verified) { reject(`source-${item.resolved.reason ?? 'unverified'}`); continue }
    if (item.resolved.textHash !== item.event.evidence?.textHash) { reject('text-hash-drift'); continue }
    const body = item.resolved.text
    const trimmed = trimQuoteMarks(candidate.quote, candidate.start, candidate.end)
    let start = trimmed.start
    let end = trimmed.end
    const quote = trimmed.quote
    // 模型可以只给原话：程序负责定位，且要求全篇唯一。定位不到就拒绝，不做模糊匹配。
    let spanRepaired = false
    let spanSource = 'model'
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > body.length) {
      const first = quote === '' ? -1 : body.indexOf(quote)
      const second = first < 0 ? -1 : body.indexOf(quote, first + 1)
      if (first < 0) { reject('span-missing'); continue }
      if (second >= 0) { reject('span-missing-ambiguous'); continue }
      start = first
      end = first + quote.length
      spanRepaired = true
      spanSource = 'program-located'
    }
    if (body.slice(start, end) !== quote) {
      // 模型的下标可能整体偏移。原话是逐字给出的，就由程序重新锚定：
      // 必须在本轮正文中唯一出现，否则仍然拒绝（不做模糊匹配）。
      const first = body.indexOf(quote)
      const second = first < 0 ? -1 : body.indexOf(quote, first + 1)
      if (first < 0 || second >= 0) { reject('span-mismatch'); continue }
      start = first
      end = first + quote.length
      spanRepaired = true
      spanSource = 'program-reanchored'
    }
    if (quote.length > MAX_QUOTE_CHARS) { reject('quote-too-long'); continue }
    if (!enclosingQuote(body, start, end)) { reject('not-a-quoted-utterance'); continue }
    const sentence = sentenceAround(body, start)
    if (NONACTUAL.test(sentence)) { reject('non-actual-utterance'); continue }
    const before = body.slice(Math.max(0, start - 16), start)
    if (THOUGHT.test(before) || THOUGHT.test(sentence)) { reject('inner-thought'); continue }
    const hearer = candidate.hearerId ? cast.get(candidate.hearerId) : null
    if (!hearer) { reject('unknown-hearer'); continue }
    if (aliasSet.has(hearer.id) || aliasSet.has(hearer.name)) { reject('author-controlled-hearer'); continue }
    if (candidate.speakerId === hearer.id) { reject('self-address'); continue }
    const speaker = candidate.speakerId ? cast.get(candidate.speakerId) : null
    if (!speaker) { reject('speaker-unresolved'); continue }
    if (aliasSet.has(speaker.id) || aliasSet.has(speaker.name)) { reject('author-controlled-speaker'); continue }
    // B3：物理同场仍要求双方在场；电话/消息/群聊等远程 H 必须由已登记渠道 +
    // 实际接听/已读回执证明，绝不放宽 O/B 的在场条件，也不把 H 改写成 O。
    let channel = null
    const channelHint = Boolean(candidate.channelId || candidate.messageId)
    if (channelHint) {
      if (candidate.type !== 'H') { reject('channel-evidence-only-for-heard'); continue }
      const proof = channelProof(channels, {
        channelId: candidate.channelId,
        messageId: candidate.messageId,
        eventId: item.event.id,
        speakerId: speaker.id,
        hearerId: hearer.id,
      })
      if (!proof.ok) { reject(`channel-${proof.reason}`); continue }
      channel = proof
    }
    if (!channel) {
      // B1：名单未列出/未确认不是“无人”，不能据此断言谁不在场；这类物理 H 必须保持未决，
      // 不能靠同会话上下文或 event.actors 推断。远程 H 仍可凭已登记渠道证据通过。
      if (item.presenceStatus === 'unlisted' || item.presenceStatus === 'unconfirmed') { reject('presence-unknown'); continue }
      if (!item.present.includes(hearer.name)) { reject('hearer-not-in-scene'); continue }
      if (!item.present.includes(speaker.name)) { reject('speaker-not-in-scene'); continue }
    }
    if (candidate.type === 'B') {
      beliefs.push({ ...pick(candidate), status: 'accepted-candidate', authority: 'belief-candidate-not-applied' })
      continue
    }
    if (candidate.type === 'U' || candidate.reception === 'unclear') {
      undecided.push({ ...pick(candidate), status: 'undecided', reason: candidate.type === 'U' ? 'model-undecided' : 'reception-unclear' })
      continue
    }
    // H 的命题就是原话本身：模型给的 proposition 只作审计字段，
    // 不允许把"概括后的意思"写成人物听到的内容（那正是语义漂移进入事实层的入口）。
    if (candidate.reception === 'partial') {
      const proposition = normalize(candidate.proposition)
      const quoteNorm = normalize(quote)
      if (proposition === '' || !quoteNorm.includes(proposition)) { reject('partial-proposition-not-in-quote'); continue }
    }
    accepted.push({
      ...pick(candidate),
      modelProposition: candidate.proposition,
      proposition: candidate.reception === 'partial' ? candidate.proposition : quote,
      status: 'accepted',
      characterId: hearer.id,
      speakerId: speaker.id,
      speakerName: speaker.name,
      reception: candidate.reception === 'partial' ? 'partial' : 'full',
      recognizer: RECOGNIZER,
      semanticAuthority: 'reported-utterance-not-world',
      understanding: 'not-assessed',
      beliefAssessment: 'not-assessed',
      sourceTier: item.resolved.tier,
      spanRepaired,
      spanSource,
      modelSpan: spanRepaired ? { start: candidate.start, end: candidate.end } : null,
      quoteTrimmed: trimmed.trimmed,
      textHash: item.resolved.textHash,
      eventId: item.event.id,
      eventSeq: item.event.seq,
      turnSeq: item.turnSeq,
      sceneVersion: item.event.evidence?.communication?.request?.sceneVersion ?? null,
      channelId: channel?.channel?.id ?? null,
      messageId: channel?.message?.id ?? null,
      channelKind: channel?.channel?.kind ?? null,
      channelDelivery: channel?.receipt?.status ?? null,
      proofBasis: channel ? 'channel-receipt' : 'physical-presence',
    })
  }
  return { accepted, beliefs, undecided, rejected }
}

function pick(candidate) {
  return {
    cid: candidate.cid,
    type: candidate.type,
    hearerId: candidate.hearerId,
    speakerId: candidate.speakerId,
    channelId: candidate.channelId ?? null,
    messageId: candidate.messageId ?? null,
    start: candidate.start,
    end: candidate.end,
    quote: candidate.quote,
    proposition: candidate.proposition,
    reception: candidate.reception,
    basis: candidate.basis,
    confidence: candidate.confidence,
    attribution: candidate.attribution,
    notes: candidate.notes,
  }
}
