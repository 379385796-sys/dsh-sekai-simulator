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
import { communicationHash, requestStateFrame } from '../communication.js'
import { locateQuotes, hearingAssessment, quoteScope, receptionOf } from '../dialogue.js'
import { AUTHORITY_CONTRACT_VERSION } from './authority.js'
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

/** 只保留引号外叙述用于“是否真的说出口”的判断；引语本身永远不参与。 */
function narrationOutsideQuotes(text) {
  const chars = text.split('')
  for (const quote of locateQuotes(text).quotes) {
    for (let i = quote.start; i < quote.end; i += 1) chars[i] = ' '
  }
  return chars.join('')
}

/**
 * 模型有时把引号本身也包含进 quote（“……”）。引号是标点，不是原话内容：
 * 成对剥离一层，并同步修正下标；只处理首尾成对的引号，不做任何模糊匹配。
 */
const QUOTE_PAIRS = new Map([['“', '”'], ['‘', '’'], ['「', '」'], ['『', '』'], ['"', '"']])
function trimQuoteMarks(value, start, end) {
  if (value.length < 2) return { quote: value, start, end, trimmed: false }
  if (QUOTE_PAIRS.get(value[0]) !== value[value.length - 1]) return { quote: value, start, end, trimmed: false }
  // 模型省略下标时（start/end 均为 null）同样可能把外层引号带进 quote。
  // 此时没有可偏移的合法区间：只剥离引号，交给下方唯一原文定位处理。
  if (!Number.isInteger(start) || !Number.isInteger(end)) {
    return { quote: value.slice(1, -1), start, end, trimmed: true }
  }
  if (end - start < 2) return { quote: value, start, end, trimmed: false }
  return { quote: value.slice(1, -1), start: start + 1, end: end - 1, trimmed: true }
}

function enclosingQuote(text, start, end) {
  const located = locateQuotes(text)
  return located.quotes.find(quote => quote.start <= start && end <= quote.end) ?? null
}

/**
 * B01 发言 occurrence 锚点：原始正文中包住 [start,end) 的最内层引号框（content 区间）。
 * 与 enclosingQuote（只看顶层引号）不同，嵌套引语各自形成独立锚点；同一引语的
 * full 整句、子串 partial 与重锚后的 span 都落在同一个锚点上，而重复出现的引语
 * 因位置不同不会被合并。只依赖原文与程序核验后的 canonical span，不信任模型。
 */
export function quoteOccurrence(text, start, end) {
  const source = String(text ?? '')
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > source.length) return null
  const pairs = new Map([['“', '”'], ['‘', '’'], ['「', '」'], ['『', '』'], ['"', '"']])
  const stack = []
  let best = null
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]
    if (stack.length && ch === stack.at(-1).close) {
      const frame = stack.pop()
      if (frame.open + 1 <= start && end <= i) {
        const span = i - (frame.open + 1)
        if (!best || span < best.span) best = { start: frame.open + 1, end: i, span }
      }
    } else if (pairs.has(ch)) {
      stack.push({ open: i, close: pairs.get(ch) })
    }
  }
  return best ? { start: best.start, end: best.end } : null
}

const normalize = value => String(value ?? '').replace(/[\s，。、；：？！,.;:?!“”‘’"'「」『』]/g, '')

const SENTENCE_END = /[。！？!?；;\n]/
// 前置说话人归属只接受直接引语归属谓词；不把“笑”“声音”“嗓门”等表象词
// 单独当作归属。说话人与谓词之间允许有限的方式/时间修饰（不含句读、其他
// 具名人物、否定或所属/被动结构）；宁可返回 null 也不扩大拒绝面。
const DIRECT_ATTRIBUTION_SOURCE = '接过话|接上|接话|回答|开口|回应|低声说|轻声说|补充|解释|告诉|提醒|说|道|问|答|喊|叫'
const DIRECT_AND_BETWEEN = new RegExp(`^([^，,。！？!?；;\\n]{0,8}?)(${DIRECT_ATTRIBUTION_SOURCE})`)
// 受族长句主语：只允许句首具名主体，或“的”字定语后的具名主体，且谓词必须
// 紧贴引语前（允许冒号）。中间可含逗号与方式状语，但不能跨句或出现其他人的
// 话语主体；仅作为高置信冲突证据，拿不准仍返回 null。
const LONG_PRE_AND_BETWEEN = new RegExp(`^([^。！？!?；;\\n]{0,40}?)(${DIRECT_ATTRIBUTION_SOURCE})[：:]?[ \\t“"「『]*$`)
const ADDRESSEE_BEFORE = /(?:告诉|提醒|嘱咐|对|向|朝|跟|给|问|看|望|盯|冲|拉|扶|牵|抱|搂|拍|推|拦|挡|到|被|由|让|叫|请|派|和|与|同|把|将|在|等)(?:着|了)?$/
const NEGATION = /(?:没有|没|不|未|别|并未|不曾)/
const ATTRIBUTION_NOISE = /(?:知道|明白|懂得?|听见|听到|听出|看见|看到|发现|觉得|以为|记得|想起|意识到|察觉|听说|据说|判断|猜|估计|确认|问题|问候|答案|说明|说服|说法)/
const SINGLE_VERB_HEAD = /(?:听|据|小|学|虽)$/
const SINGLE_VERB_TAIL = /^[明服法书题号候案]/
const DAO_TAIL_WORDS = /(?:知|难|味|街|报|渠|轨|频|一|跑)道$/
const VOICE_NOISE = /(?:听到|听见|听出|传来|响起|回头|转身|停下|停住|愣|怔|看见|看到|发现|明白|知道|似乎|好像|仿佛)/
const SPEECH_INTRO_CUE = /(?:说|道|问|答|喊|叫|开口|接话|回应|补充|解释|告诉|提醒|低声|轻声|声音|嗓门|嗓子|语速|语气|口吻|声调|压低声音|压低嗓子|压着嗓子|哼了一声|哼了声)/
const UNNAMED_SPEAKER = /(?:其中一个|其中一人|有人|旁人|别人|大家|众人|对方|居民|来人|客人|陌生人|男人|女人|老者|年轻人|老人|孩子|姑娘|小伙子)/
// 判断“无名人物”是否只是发言者的受话/观察宾语（“对站在门口的男人说”
// “看见有人笑，说”），而不是发言主语。修饰语可以变化，不能靠枚举固定短语。
const ADDRESS_TARGET_BEFORE = /(?:对|向|朝|跟|给|告诉|提醒|嘱咐|问|请|叫|让|和|与|冲|望|盯|瞪|看(?!见)|瞧|拉|扶|牵|抱|搂|拍|推|拦|挡)(?:着|了)?[^，,。！？!?；;：:\n]{0,40}$/
const ACTION_TAG_NOISE = /(?:听见|听到|听出|看见|看到|发现|觉得|以为|明白|知道|记得|想起|意识到|察觉|听说|据说|写着|印着|刻着|标着|显示|读着|念着|有人|旁人|别人|大家|众人|对方|声音|传来|响起)/
const ADDRESSEE_PREFIX = /^(?:对着|看着|望着|盯着|冲着|对|向|朝|跟|给|告诉|提醒|嘱咐|看|望|盯|冲|拉|扶|牵|抱|搂|拍|推|拦|挡|等|(?:坐|站|走|跑|躺|停|靠|凑|来|去)?在)(?:着|了)?$/
const ADDRESSEE_SUFFIX = /^(?:面前|对面|身边|说完|说完才|说完就|说完便)?$/
// 引语后无“说/道”等谓词、但紧接着“具名人物 + 呼吸/神态/动作”时，作为
// 最低优先级的后置状态归属。只在同句没有前置归属、直接后置归属或声音线索
// 时使用；带“听了/闻言/却/也”等反应标记时视为他人反应，不推断。
const POST_STATE_SOURCE = '吸着气|吸了口气|倒吸|喘着气|喘了口气|笑了|笑了笑|冷笑|苦笑|皱眉|皱了皱眉|点头|点了点头|摇头|摇了摇头|叹了口气|叹气|沉默|低头|抬起头|抬眼|转身|别过脸|咳嗽|咳了一声|哽咽|咬着牙|抿着嘴|没回头'
const POST_STATE_AND_BETWEEN = new RegExp(`^([^，,。！？!?；;\\n]{0,8}?)(${POST_STATE_SOURCE})`)
const POST_REACTION_BEFORE = /^(?:却|也|仍|还|倒|反而|只|跟着|忍不住|听了|闻言|见状)/
// “叫/喊 + 一声/名字/人称代词”是动作或受事，不是直接引语归属；只排除
// 这些明确的宾语形式，“叫了一声：‘……’”这类冒号引语仍按直接引语处理。
const CALL_OBJECT_AFTER_SOURCE = '(?:了|着)?(?:一声|一声声)?(?:[他她它我你您人众]|(?:的)?名字|什么)'
const CALL_OBJECT_AFTER = new RegExp(`^${CALL_OBJECT_AFTER_SOURCE}`)
const NON_SPEECH_CALL = new RegExp(`(?:叫|喊)${CALL_OBJECT_AFTER_SOURCE}`)

/**
 * 只用于高置信说话人冲突检测的局部同句归属：把引号内容遮掉，只接受
 * 引语同句内“人名 + 直接归属谓词”的前置/后置归属，或句首唯一具名主体
 * 后紧接同一句中的声音线索（例如“周婶急了，嗓门又往上抬”）。
 * 不退回整段，不把否定/他人反应/代词主语猜成说话人；任何不确定都返回
 * null，绝不据此拒绝合法候选。
 */
function localSpeaker(body, start, end, cast) {
  const people = [...cast.values()]
    .map(card => ({ id: card.id, name: card.name }))
    .filter(person => typeof person.name === 'string' && person.name.length >= 2)
    .sort((a, b) => b.name.length - a.name.length)
  if (!people.length) return null
  const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp(people.map(person => escape(person.name)).join('|'), 'g')
  let paraStart = 0
  let paraEnd = body.length
  const boundary = /\r?\n[ \t]*\r?\n/g
  let match
  while ((match = boundary.exec(body))) {
    if (match.index + match[0].length <= start) paraStart = match.index + match[0].length
    if (match.index >= end) { paraEnd = match.index; break }
  }
  const paragraph = body.slice(paraStart, paraEnd)
  const relativeStart = start - paraStart
  const relativeEnd = end - paraStart
  if (relativeStart < 0 || relativeEnd > paragraph.length) return null
  const stripClauseLead = clause => {
    let text = clause.replace(/^[\s“”‘’「」『』"']+/, '')
    let previous
    do {
      previous = text
      text = text.replace(/^(?:(?:过了?|隔了?)?(?:好|一|半|几|许|很|大|老|这么|那么)?(?:会儿功夫|会儿|小会儿|一阵子|阵子|陣|阵|片刻|半晌|半天|久|一会儿|一小会儿)(?:之后|以后|后|工夫)?|(?:沉默|安静|停顿|愣)了?(?:好|一|半|几|许|很|这么|那么)?(?:会儿|一会儿|小会儿|一阵子|阵子|片刻|半晌|半天|久)(?:之后|以后|后|工夫)?|(?:过了?|隔了?|顿(?:了)?)?(?:好|一|半|几|许|很|大|老|这么|那么|[0-9零一二两三四五六七八九十百千]+)?(?:分钟|秒钟|秒|个?小时|个?钟头|刻钟|会儿工夫|会儿|小会儿|阵子|一阵子|片刻|半晌|半天|久|多会儿)(?:之后|以后|后|工夫)?|没(?:过)?(?:多会儿|多大会儿|多久|一会儿|会儿)|没(?:过)?多久|没(?:一?会儿|一会儿)|不一会儿?|好一会儿|顿(?:了)?一下|顿(?:了)?顿|稍后|良久|然后|接着|随后|于是|但是|但|可是|可|却|而|又|也|还|只|先|紧接着|跟着|随即|立刻|马上|同时|这时|此时|才|便|就|慢慢|缓缓|低声|轻声|小声|笑着|连忙|赶紧|急忙|抢着|继续)\s*/, '')
    } while (text !== previous)
    return text
  }
  const hasDirectSpeech = text => {
    const source = String(text)
    const pattern = new RegExp(DIRECT_ATTRIBUTION_SOURCE, 'g')
    for (const match of source.matchAll(pattern)) {
      const after = source.slice(match.index + match[0].length)
      // “叫他/喊他/喊了他一声”是动作/受事，不是引语谓词；单独的“喊：”仍是。
      if ((match[0] === '叫' || match[0] === '喊') && CALL_OBJECT_AFTER.test(after)) continue
      return true
    }
    return false
  }
  const startsWithSubject = text => {
    const cleaned = stripClauseLead(text)
    return people.some(person => cleaned.startsWith(person.name))
      || /^(?:她们|他们|它们|咱们|我们|你们|大家|众人|有人|旁人|别人|对方|居民|来人|客人|陌生人|男人|女人|老者|年轻人|老人|孩子|姑娘|小伙子|她|他|它|我|你|您)/.test(cleaned)
  }
  // 引号本身可能包含在 start 之前，因此段首判断允许左引号与空白。
  const atParagraphStart = /^[ \t“"「『]*$/.test(paragraph.slice(0, relativeStart))
  // 有些叙述把“某某声音不高：”单独成段，下一段才是引语。只有引语单独成段时，
  // 才查看紧邻的上一段；上一段中已经有引语对话时，不跨对话轮次推断。
  let previousParagraph = null
  if (atParagraphStart && paraStart > 0) {
    const prior = body.slice(0, paraStart)
    const boundaries = [...prior.matchAll(/\r?\n[ \t]*\r?\n/g)]
    const previousEnd = boundaries.length ? boundaries.at(-1).index : prior.replace(/\s+$/g, '').length
    const previousStart = boundaries.length > 1 ? boundaries.at(-2).index + boundaries.at(-2)[0].length : 0
    const candidate = body.slice(previousStart, previousEnd).trim()
    if (candidate) previousParagraph = candidate
  }
  const allQuotes = locateQuotes(paragraph).quotes
  const chars = paragraph.split('')
  for (const quote of allQuotes) {
    for (let i = quote.start; i < quote.end; i += 1) chars[i] = ' '
  }
  const masked = chars.join('')
  const before = masked.slice(0, relativeStart)
  let sentenceStart = 0
  for (let i = before.length - 1; i >= 0; i -= 1) {
    if (SENTENCE_END.test(before[i])) { sentenceStart = i + 1; break }
  }
  let previousQuoteClose = 0
  for (const quote of allQuotes) {
    if (quote.close <= relativeStart) previousQuoteClose = Math.max(previousQuoteClose, quote.close)
  }
  // “Q1”A说，“Q2”B说。两句共享同一句、但 A 的 post-tag 是 Q1 的归属，
  // 不能变成 Q2 的 pre。先识别紧贴上一引语闭合处的 post-tag，再把 Q2 的
  // sentenceBefore 从该 post-tag 之后起算。这里只识别带“人名+直接谓词+逗号/
  // 句号”的完整回帖标签，不把“许诚说，叶宁说：”中的前置归属误当回帖。
  const sentenceStartBeforePreviousQuote = sentenceStart
  let previousPostTag = null
  if (previousQuoteClose > 0 && previousQuoteClose >= sentenceStartBeforePreviousQuote) {
    const gap = before.slice(previousQuoteClose)
    const lead = gap.match(/^[\s，,、]*/)?.[0] ?? ''
    const gapBody = gap.slice(lead.length)
    for (const person of people) {
      if (!gapBody.startsWith(person.name)) continue
      const suffix = gapBody.slice(person.name.length)
      const verb = suffix.match(new RegExp(`^([^，,。！？!?；;：:\\n]{0,8}?)(${DIRECT_ATTRIBUTION_SOURCE})(?=[，,。；;])`))
      if (!verb) continue
      const end = previousQuoteClose + lead.length + person.name.length + verb[0].length
      previousPostTag = { speakerId: person.id, speakerName: person.name, end, text: person.name + verb[0] }
      break
    }
    // 只有标签后直接就是当前引语（中间至多标点/空白/开引号）时，它才是
    // 上一引语的独立 post-tag。像“周婶立刻接上，嗓门亮得很，‘Q’”中的
    // 标签同时是当前引语的前置归属，不能剥掉。
    if (previousPostTag) {
      const afterTag = before.slice(previousPostTag.end, relativeStart)
        .replace(/^[\s，,、]+/, '')
        .replace(/[\s“"「『]+$/g, '')
      // 标签后若直接接当前引语，或只剩无主语的状语（如“嗓门亮得很”），
      // 该标签仍可能是当前引语的 pre；若后面已经起了新的主语（具名/代词/
      // 有人…），标签属于上一引语的 post，当前引语的归属必须从新主语之后起算。
      if (afterTag && !afterTag.split(/[，,]/).some(startsWithSubject)) previousPostTag = null
    }
  }
  if (previousQuoteClose > sentenceStart) sentenceStart = previousQuoteClose
  if (previousPostTag) sentenceStart = Math.max(sentenceStart, previousPostTag.end)
  let afterEnd = relativeEnd
  while (afterEnd < masked.length && !SENTENCE_END.test(masked[afterEnd])) afterEnd += 1
  const nextQuote = allQuotes.find(quote => quote.open >= relativeEnd) ?? null
  if (nextQuote && nextQuote.open < afterEnd) afterEnd = nextQuote.open
  const after = masked.slice(relativeEnd, afterEnd)
  const sentenceBefore = before.slice(sentenceStart)
  // 同一段里连续多次发言时，声音线索可能出现在第一次引语之前（如
  // “周婶急了，嗓门又往上抬……‘…’她转向何秋，‘…’”）。只有在上一个引语
  // 之后没有新的直接发言归属时，才把段落开头的声音线索沿用到当前引语；
  // 否则“许诚嗓门一抬：‘Q1’她低声说：‘Q2’”会把许诚继续套到 Q2。
  const sincePreviousQuote = previousQuoteClose > 0 ? before.slice(previousQuoteClose) : ''
  const voicePrefix = previousQuoteClose > 0
    && !new RegExp(DIRECT_ATTRIBUTION_SOURCE).test(sincePreviousQuote)
    ? before
    : sentenceBefore
  const resolve = name => people.find(person => person.name === name)?.id ?? null
  const namesIn = text => [...new Set([...text.matchAll(pattern)].map(match => match[0]))]
  const unnamedSpeaker = text => {
    const source = String(text)
    const segments = source.split(/[，,。！？!?；;：:]/)
    const finalColon = /[：:]\s*$/.test(source)
    const speechAtStart = segment => hasDirectSpeech(stripClauseLead(segment.trim()))
    for (const [index, segment] of segments.entries()) {
      const tokens = new RegExp(UNNAMED_SPEAKER.source, 'g')
      let token
      while ((token = tokens.exec(segment))) {
        const prefix = segment.slice(0, token.index)
        const suffix = segment.slice(token.index + token[0].length)
        const perception = /(?:听见|听到|看见|看到|发现|感觉|感到)/.test(prefix)
        const directHere = hasDirectSpeech(suffix)
        // 未具名主语后可能先接若干动作分句，再说出引语。向发言谓词方向
        // 跨越纯动作分句；一旦出现新的具名主语，就停止（新主语会接管发言）。
        let forwardSpeech = directHere
        if (!forwardSpeech) {
          for (let scan = index + 1; scan < segments.length; scan += 1) {
            if (namesIn(segments[scan]).length) break
            if (hasDirectSpeech(segments[scan])) { forwardSpeech = true; break }
          }
        }
        // “周婶听见有人笑，说”是已记录的真歧义：有人笑与周婶说都可能。
        // 但“听见门外的男人笑了一声，说”的说话主体是那个未具名男人；
        // “听见有人在门外说”已是同段直接发言。两者必须区分。
        const ambiguousPerception = perception
          && (token[0] === '有人' || (!directHere && suffix.trim() === ''))
        const crossSpeaking = forwardSpeech && !ambiguousPerception
        // “周婶对站在门口的男人说/问旁边的男人”：未具名者是受话或观察对象。
        // 但“看见旁边的男人说”里未具名者本身在发言，不能因“看见”跳过。
        if (ADDRESS_TARGET_BEFORE.test(prefix) && !(perception && (directHere || crossSpeaking))) continue
        // 具名感知者 + 感知宾语（“许诚听见有人叫他，回头说”）：宾语不是发言主语，
        // 由后面的具名主语说话。若没有后续“说”，仍按未具名发言来源处理。
        const objectCall = perception && namesIn(prefix).length > 0
          && NON_SPEECH_CALL.test(suffix)
        if (objectCall) {
          const call = suffix.match(NON_SPEECH_CALL)
          const laterSpeech = Boolean(call)
            && (hasDirectSpeech(suffix.slice(call.index + call[0].length))
              || segments.slice(index + 1).some(part => hasDirectSpeech(part)))
          if (laterSpeech) continue
          return true
        }
        // 看见/看到 + 群体宾语小句（“周婶看见大家笑了，说”“许诚看到大家点头，说”）：
        // 群体是被观察对象，后一直接谓词属于具名感知者，不把群体当发言主语。
        const groupPerception = perception && namesIn(prefix).length > 0
          && /^(?:大家|众人|孩子们?|人们|旁人|别人|对方|学生们?|所有人)$/.test(token[0])
        if (groupPerception && forwardSpeech) continue
        // “许棠听见有人在门外说/听到有人叫她”：未具名者本身就是发言主语。
        if (directHere) return true
        // “其中一个居民笑了一声，说/许诚听见门外的男人笑了一声，说”：动作与
        // 直接发言谓词分处相邻逗号，主语仍是该未具名者。
        if (crossSpeaking) return true
        // “为首的是个穿蓝布褂子的男人：”这类无显式“说”的冒号引介。
        if (finalColon && index === segments.length - 1 && suffix.trim() === '') return true
      }
    }
    return false
  }
  const admissibleBetween = between => {
    const inside = namesIn(between)
    if (inside.length === 0) return true
    if (inside.length > 1) return false
    const index = between.indexOf(inside[0])
    const prefix = between.slice(0, index)
    // A02：说话人与受话人之间允许位置状语（“隔着墙对叶宁说”“在门外向叶宁
    // 说”）。剥去位置状语后仍须由既有 ADDRESSEE_PREFIX 判定受话谓词，不另
    // 扩受话词表；中间只有这一名他者时才采信，不把“许诚看见叶宁说”误归
    // 为直接受话。
    const locativeLead = (text, i) => i > 0 && i < text.length
      && /^(?:[^，,。！？!?；;\n]{0,4}?在|隔着)[^，,。！？!?；;\n]{1,8}$/.test(text.slice(0, i))
      && ADDRESSEE_PREFIX.test(text.slice(i))
    const locative = [...prefix].some((_, i) => locativeLead(prefix, i))
    return (ADDRESSEE_PREFIX.test(prefix) || locative)
      && ADDRESSEE_SUFFIX.test(between.slice(index + inside[0].length))
  }
  // 逗号后的最后一个主语分句决定是否换人。具名主语可直接换人；代词/“有人”
  // 不能单独当作换人证据。尤其不能因为末分句是代词，就让旧主语继续被
  // pre/preLong 推成高置信（那会把“程砚看了她一眼，她才说”错归给程砚）。
  const subjectWords = ['她们', '他们', '它们', '咱们', '我们', '你们', '大家', '众人', '有人', '旁人', '别人', '对方', '居民', '来人', '客人', '陌生人', '男人', '女人', '老者', '年轻人', '老人', '孩子', '姑娘', '小伙子', '她', '他', '它', '我', '你', '您']
  const subjectTokens = [...new Set([...people.map(person => person.name), ...subjectWords])]
    .sort((a, b) => b.length - a.length)
  const PERSONAL_PRONOUNS = new Set(['她', '他', '它', '我', '你', '您'])
  const clauseSubjects = clauses => {
    const found = []
    for (const [index, clause] of clauses.entries()) {
      const cleaned = stripClauseLead(clause)
      for (const token of subjectTokens) {
        if (cleaned.startsWith(token)) {
          found.push({ id: resolve(token), name: token, index })
          break
        }
      }
    }
    return found
  }
  const hasUnnamedSpeakerSubject = text => {
    const clauses = String(text).split(/[，,]/)
    const speechIndex = clauses.findLastIndex(clause => new RegExp(DIRECT_ATTRIBUTION_SOURCE).test(clause))
    if (speechIndex < 0) return false
    const last = clauseSubjects(clauses).filter(item => item.index <= speechIndex).at(-1)
    return Boolean(last && !last.id && !PERSONAL_PRONOUNS.has(last.name))
  }
  const currentUnknown = hasUnnamedSpeakerSubject(sentenceBefore) || unnamedSpeaker(sentenceBefore)
    ? { excludeAll: true, rule: 'current-unnamed-speaker', text: sentenceBefore.slice(-60) }
    : null
  let clauseShift = null
  const noteClauseShift = (speakerId, verb, suffix, earlierCast = false) => {
    void verb
    const segments = suffix.split(/[，,]/)
    const oldClause = segments[0]
    const clauses = segments.slice(1)
    if (!clauses.length) return false
    const subjects = clauseSubjects(clauses)
    const last = subjects.at(-1)
    if (!last) return false
    const oldNames = namesIn(oldClause)
    const oldNameSet = new Set(oldNames)
    // 有人/代词本身不能消解时，只要后续分句里出现第三个具名主体（即使前面
    // 带“过了一会儿/片刻之后/半晌”等时间状语而未被分句主语识别），也不能
    // 把旧受话对象推成唯一说话人；只排除旧主语，让实际新主体候选通过。
    const thirdNamedOutsideOld = people.some(person =>
      person.id !== speakerId
      && !oldNameSet.has(person.name)
      && clauses.some(clause => clause.includes(person.name)))
    // 引语前最后的主语只有在其后仍有“说/问/开口…”等引语谓词时，才可能
    // 构成换人；否则只是动作描述，不能把引语归给那个动作的执行者。
    const tail = clauses.slice(last.index).join('，')
    if (!new RegExp(DIRECT_ATTRIBUTION_SOURCE).test(tail)) return false
    // 旧分句只是动作/神态、没有受话或其他具名宾语时，“他才说”可能回指旧主语；
    // 只有后续分句已出现另一个人的代词宾语（“叶宁看了他一眼”）才排除旧主语。
    const oldIsActionOnly = oldNames.length === 0
      && !/(?:^|[^其])(?:她|他|它)(?!们)|她们|他们|它们|咱们|我们|你们/.test(oldClause)
      && !new RegExp(DIRECT_ATTRIBUTION_SOURCE).test(oldClause)
    const intermediatePronoun = clauses.slice(0, -1)
      .some(clause => /(?:^|[^其])(?:她|他|它)(?!们)|她们|他们|它们|咱们|我们|你们/.test(clause))
    if (last.id) {
      if (last.id === speakerId) return false
      clauseShift = { oldSpeakerId: speakerId, newSpeakerId: last.id, subject: last.name }
      return true
    }
    if (thirdNamedOutsideOld) {
      // 中间分句的代词不能在没有性别/角色元数据时单独证明“旧动作主语不是
      // 说话人”（“程砚笑了笑，叶宁看了他一眼，他才说”）。保留旧主语为候选，
      // 接受“代词可回指旧主语或新主语”的歧义，不把旧主语排除掉。
      if (oldIsActionOnly) return false
      clauseShift = { oldSpeakerId: speakerId, newSpeakerId: null, subject: last.name }
      return true
    }
    // “有人/大家/别人…”明确不是旧主语，直接排除旧说话人，但不猜新说话人。
    if (!PERSONAL_PRONOUNS.has(last.name)) {
      clauseShift = { oldSpeakerId: speakerId, newSpeakerId: null, subject: last.name }
      return true
    }
    // 末分句是“她/他”等代词：不能把旧主语直接当成新说话人。先看旧分句
    // 的宾语——A 看着/递信/问 B，她才说——单个分句时可直接推断 B；多分句时
    // 无法从无性别的 cast 消歧，只排除旧主语 A，让真正的 B/C 候选通过。
    // 否则“沈知夏抬起头，她才开口”“许诚笑了笑，他才说”仍是同一主语复现。
    const objectId = oldNames.length === 1 ? resolve(oldNames[0]) : null
    const objectPronoun = /(?:^|[^其])(?:她|他|它)(?!们)|她们|他们|它们|咱们|我们|你们/.test(oldClause)
    const addressed = oldNames.length === 1
      && new RegExp(`(?:对|向|朝|跟|给)${escape(oldNames[0])}(?:说|道|问|喊|叫|笑|点头)`).test(oldClause)
    if (subjects.length > 1) {
      // “程砚对沈知夏说，叶宁低下头，她才说”：addressed 例外只在没有第三
      // 具名主语时成立；中间出现第三个名字时，旧说话人不能继续被采信。
      // 末主语是代词且 cast 没有性别信息，只排除旧主语，不猜新说话人。
      const thirdNamed = subjects.slice(0, -1)
        .some(item => item.id && item.id !== speakerId && !oldNameSet.has(item.name))
      if (addressed && thirdNamed) {
        clauseShift = { oldSpeakerId: speakerId, newSpeakerId: null, subject: last.name }
        return true
      }
      // “许诚对叶宁说，叶宁低下头，他才说”是旧主语继续；“程砚问沈知夏，
      // 叶宁低下头，她才说”则不是。无性别信息时分不清时宁可只排除旧主语，
      // 不误把另一个具名角色推成新说话人。
      if ((objectId && objectId !== speakerId && !addressed) || objectPronoun) {
        clauseShift = { oldSpeakerId: speakerId, newSpeakerId: null, subject: objectId ? oldNames[0] : last.name }
        return true
      }
      // 旧分句本身带直接发言谓词（如“程砚说完”）时，后续出现另一个主语与
      // 代词复现，不能再把旧主语当作新引语的高置信说话人；只排除旧主语，
      // 不猜新说话人。没有发言谓词的动作句（“把帽子摘下来”）保持放行。
      if (!addressed && new RegExp(DIRECT_ATTRIBUTION_SOURCE).test(oldClause)) {
        clauseShift = { oldSpeakerId: speakerId, newSpeakerId: null, subject: last.name }
        return true
      }
      return false
    }
    if (objectId && objectId !== speakerId) {
      clauseShift = { oldSpeakerId: speakerId, newSpeakerId: objectId, subject: oldNames[0] }
      return true
    }
    const oldHasDirectSpeech = new RegExp(DIRECT_ATTRIBUTION_SOURCE).test(oldClause)
    // 中间动作分句的主语（“程砚笑了笑，叶宁看了他一眼，她才说”中的叶宁）不是
    // 旧说话人；旧分句里的代词宾语可能回指更早的角色，不能据此排除该中间主语。
    // 只有其本身带直接发言谓词，或它就是句首/当前归属者时，才允许按代词宾语排除。
    if (oldHasDirectSpeech || (objectPronoun && !earlierCast)) {
      clauseShift = { oldSpeakerId: speakerId, newSpeakerId: null, subject: last.name }
      return true
    }
    // 同主语复现的代词（“沈知夏抬起头，她才说”）仍只是代词推断：记录为弱换人
    // 线索，不把旧主语升级成可硬拒其他候选的强归属（F-06/SE-02）。
    if (PERSONAL_PRONOUNS.has(last.name) && oldIsActionOnly) {
      clauseShift = { oldSpeakerId: speakerId, newSpeakerId: null, subject: last.name }
      return true
    }
    return false
  }
  // 末主语换人的识别不依赖前面的动词是否命中直接归属规则；否则“看着/递给/
  // 问……”等旧分句会被 badSpeechMatch 提前跳过，旧/新候选可能都放行。
  for (const token of sentenceBefore.matchAll(pattern)) {
    if (ADDRESSEE_BEFORE.test(sentenceBefore.slice(0, token.index))) continue
    noteClauseShift(resolve(token[0]), null, sentenceBefore.slice(token.index + token[0].length), namesIn(sentenceBefore.slice(0, token.index)).length > 0)
  }
  const badSpeechMatch = (verb, suffix, allowAdverb = false) => {
    const between = verb[1]
    const word = verb[2]
    // “不紧不慢地开口”“不动声色地说”是固定方式状语，不是否定发言。
    const cleaned = allowAdverb ? between.replace(/不紧不慢|不慌不忙|不急不缓|不疾不徐|不动声色/g, '') : between
    if (NEGATION.test(cleaned) || !admissibleBetween(between) || (allowAdverb ? /[的得]/ : /[的地得]/).test(between)) return true
    if (ATTRIBUTION_NOISE.test(between)) return true
    const after = suffix.slice(between.length + word.length)
    if (word === '道' && (DAO_TAIL_WORDS.test(`${between}道`) || /^[理德]/.test(after))) return true
    if (SINGLE_VERB_HEAD.test(between) && /^[说道问]/.test(word)) return true
    if (SINGLE_VERB_TAIL.test(after) && /^[说问道答]$/.test(word)) return true
    return false
  }

  // 引语前的同句直接归属：取最靠近引语的一个“人名 + 直接归属谓词”。
  let pre = null
  for (const token of sentenceBefore.matchAll(pattern)) {
    if (ADDRESSEE_BEFORE.test(sentenceBefore.slice(0, token.index))) continue
    const suffix = sentenceBefore.slice(token.index + token[0].length)
    if (noteClauseShift(resolve(token[0]), null, suffix, namesIn(sentenceBefore.slice(0, token.index)).length > 0)) continue
    const verb = suffix.match(DIRECT_AND_BETWEEN)
    if (!verb || badSpeechMatch(verb, suffix)) continue
    if (!pre || token.index > pre.index) {
      pre = {
        speakerId: resolve(token[0]),
        rule: 'pre-attribution',
        index: token.index,
        text: sentenceBefore.slice(token.index, token.index + token[0].length + verb[0].length),
      }
    }
  }

  // 受族长句里的具名主语仍可确定说话人（P1 实测“一直低头看手机的沈知夏
  // 抬起头，……才不紧不慢地开口”）。只接受句首或“的”字定语后的名字，且
  // 名字后到引语前必须紧贴直接归属谓词；其他人名、否定或所属结构一律不猜。
  let preLong = null
  for (const token of sentenceBefore.matchAll(pattern)) {
    const prefix = sentenceBefore.slice(0, token.index).replace(/^[\s“”‘’「」『』"'，,。；;：:]+/, '')
    const nounPhrase = prefix.length === 0
      || (prefix.endsWith('的') && prefix.length <= 24 && !/[，,。！？!?；;\n]/.test(prefix) && !namesIn(prefix).length)
    if (!nounPhrase) continue
    const suffix = sentenceBefore.slice(token.index + token[0].length)
    if (noteClauseShift(resolve(token[0]), null, suffix, namesIn(sentenceBefore.slice(0, token.index)).length > 0)) continue
    const verb = suffix.match(LONG_PRE_AND_BETWEEN)
    if (!verb || badSpeechMatch(verb, suffix, true)) continue
    if (!preLong || token.index > preLong.index) {
      preLong = {
        speakerId: resolve(token[0]),
        rule: 'pre-long-subject',
        index: token.index,
        text: sentenceBefore.slice(token.index, token.index + token[0].length + verb[0].length),
      }
    }
  }

  // 段首动作句后直接用冒号引出一句对话（如“许棠吃了几口，把筷子搁下：”）。
  // 只在整句只有一个具名角色、该角色位于句首、且动作不含感知/书写类叙述时
  // 才采用；这是比直接引语谓词更弱的证据，任何冲突仍由强信号集合统一处理。
  let preAction = null
  {
    const sentenceNames = namesIn(sentenceBefore)
    const trimmedAction = sentenceBefore.replace(/^[\s“”‘’「」『』"']+/, '').replace(/[“"「『]*$/, '')
    if (sentenceNames.length === 1
      && clauseSubjects(sentenceBefore.split(/[，,]/)).length === 1
      && /[：:]\s*$/.test(trimmedAction)) {
      const person = people.find(candidate => candidate.name === sentenceNames[0])
      if (person && trimmedAction.startsWith(person.name)) {
        const action = trimmedAction.slice(person.name.length)
        if (action && !ACTION_TAG_NOISE.test(action)) {
          preAction = {
            speakerId: person.id,
            rule: 'pre-action-tag',
            text: trimmedAction,
          }
        }
      }
    }
  }

  // 句首唯一具名主体 + 同句声音线索（不跨越另一位具名人物，且排除否定）。
  const trimmed = voicePrefix.replace(/^[\s，,。、；：:？！!?“”‘’「」『』"']+/, '')
  let voice = null
  for (const person of people) {
    if (!trimmed.startsWith(person.name)) continue
    const rest = trimmed.slice(person.name.length)
    const cue = rest.match(/^([^。！？；\n]{0,30}?)(?:声音|嗓门)/)
    if (!cue || NEGATION.test(cue[1]) || VOICE_NOISE.test(cue[1])) continue
    if (namesIn(cue[1]).length) continue
    if (!voice || person.name.length > (voice.name?.length ?? 0)) {
      voice = { speakerId: person.id, name: person.name, rule: 'pre-voice', text: person.name + cue[0] }
    }
  }
  // 紧邻的上一段以冒号收尾，且整段只出现一位具名角色：这是跨段落的说话人引介。
  // 上一段没有任何具名角色，或明确以“其中一个/居民/有人……”等无名主体作主语时，
  // 无法把说话人落到 cast 上；此时拒绝全部候选，而不让模型按在场名单猜。
  let preParagraph = null
  let paragraphUnknown = null
  if (previousParagraph) {
    const previousHasQuote = locateQuotes(previousParagraph).quotes.length > 0
    if (!previousHasQuote && /[：:]\s*$/.test(previousParagraph)) {
      // 只看冒号前最后一句：同一段前文可能是别人，冒号前的主语才是引介人。
      const sentenceEnds = ['。', '！', '？', '!', '?'].map(mark => previousParagraph.lastIndexOf(mark))
      const lastSentenceEnd = Math.max(-1, ...sentenceEnds)
      const intro = (lastSentenceEnd >= 0 ? previousParagraph.slice(lastSentenceEnd + 1) : previousParagraph).trim()
      const opening = people.find(person => previousParagraph.startsWith(person.name))
      for (const person of people) {
        if (intro.startsWith(person.name)
          && namesIn(intro).length === 1
          && !unnamedSpeaker(intro)
          && SPEECH_INTRO_CUE.test(intro)) {
          preParagraph = { speakerId: person.id, rule: 'pre-paragraph-attribution', text: intro }
          break
        }
      }
      if (!preParagraph && opening
        && namesIn(previousParagraph).length === 1
        && /^[^，。！？!?]{0,8}(?:她|他|它|她们|他们)/.test(intro)
        && !unnamedSpeaker(intro)
        && SPEECH_INTRO_CUE.test(intro)) {
        preParagraph = { speakerId: opening.id, rule: 'pre-paragraph-attribution', text: intro }
      }
      if (!preParagraph && (namesIn(intro).length === 0 || unnamedSpeaker(intro))) {
        paragraphUnknown = { excludeAll: true, rule: 'pre-paragraph-unknown-speaker', text: intro.slice(-60) }
      }
    }
  }
  // 具名感知者是发言者、未具名/多人只是被感知对象（“周婶看见大家笑了，说”
  // “许诚听见有人叫他，回头说”）。只接受句首具名感知者，且感知宾语为无名/
  // 群体、后接没有新主语的直接引语谓词；任何其他具名主体一律不猜。
  let perceptionSpeaker = null
  {
    const firstClauses = stripClauseLead(sentenceBefore).split(/[，,]/)
    if (firstClauses.length >= 2) {
      const namePattern = people.map(person => escape(person.name)).join('|')
      const addressPattern = new RegExp(`(?:冲着?|对着?|朝着?|向着?|看着?|望着?|对|向|朝|跟|给|同|和|与)(?:${namePattern})[^，,。！？!?；;\\n]{0,8}?(?:说|道|问|答|喊|叫)`, 'g')
      for (const person of people) {
        const head = firstClauses[0]
        if (!head.startsWith(person.name)) continue
        const rest = head.slice(person.name.length)
        if (!/(?:听见|听到|看见|看到|发现|感觉|感到)/.test(rest)) continue
        // “听见门外的男人笑了一声，说”中，具体无名者才是发言主体，不能把
        // 观察者许诚当作强说话人；只有“有人叫他，回头说”这类观察者回应，
        // 或“大家笑了，说”这类群体反应，才保留观察者发言的强归属。
        const specificUnnamed = /(?:男人|女人|老者|年轻人|老人|孩子|姑娘|小伙子|陌生人|客人|来人)/.test(rest)
        const groupOrObjectUnnamed = /(?:大家|众人|有人|旁人|别人|对方|居民|孩子们|人们)/.test(rest)
        if (specificUnnamed && !groupOrObjectUnnamed) continue
        const tail = firstClauses.slice(1).join('，')
        // “对/向/朝/跟/给/同/和/与 + 人名 + 说”是受话对象，不是新的发言主语。
        // 观察者看见/听见具名对象时，只有在这种明确对某人发言的结构下才允许
        // 推断观察者为说话人；否则仍保留“具名对象本身可能发言”的歧义。
        const hasAddressSpeech = addressPattern.test(tail)
        addressPattern.lastIndex = 0
        const tailWithoutAddress = tail.replace(addressPattern, '')
        addressPattern.lastIndex = 0
        if (!new RegExp(UNNAMED_SPEAKER.source).test(rest) && !hasAddressSpeech) continue
        if (namesIn(rest).length && !hasAddressSpeech) continue
        if (namesIn(tailWithoutAddress).length) continue
        const cleanedTail = stripClauseLead(tail.trim())
        if (/^(?:她们|他们|她|他|它|我|你|您|大家|众人|有人|旁人|别人|对方|居民|来人|客人|陌生人|男人|女人|老者|年轻人|老人|孩子|姑娘|小伙子)/.test(cleanedTail)) continue
        if (!hasDirectSpeech(cleanedTail)) continue
        perceptionSpeaker = { speakerId: person.id, rule: 'perception-speaker', text: stripClauseLead(head) }
        break
      }
    }
  }

  // 引语后的同句直接归属：必须从引语后（允许前置标点/连接词）直接以
  // “人名 + 直接归属谓词”开始；他人反应、否定、代词主语都不算。
  let post = null
  let postState = null
  let postText = after.replace(/^[\s，,、：:。.;；!?！?“”‘’「」『』"']+/, '')
  postText = postText.replace(/^(?:这时|此时|随后|接着|于是|然后)\s*/, '')
  // 引语后若是“下一引语的前置归属”（例如：许诚说：“A”叶宁说：“B”），
  // 这段文字属于下一引语，不得当作当前引语的后置归属，否则会制造假冲突。
  const introducesNextQuote = Boolean(nextQuote)
    && /[：:]\s*$/.test(postText.replace(/[”"」』]+$/, '').trim())
  if (!introducesNextQuote) {
    for (const person of people) {
      if (!postText.startsWith(person.name)) continue
      const suffix = postText.slice(person.name.length)
      const verb = suffix.match(DIRECT_AND_BETWEEN)
      if (verb && !badSpeechMatch(verb, suffix)) {
        post = {
          speakerId: person.id,
          rule: 'post-attribution',
          text: person.name + verb[0],
        }
        break
      }
      const state = suffix.match(POST_STATE_AND_BETWEEN)
      if (atParagraphStart && state && !NEGATION.test(state[1]) && !namesIn(state[1]).length
        && !POST_REACTION_BEFORE.test(state[1])) {
        postState = {
          speakerId: person.id,
          rule: 'post-state',
          text: person.name + state[0],
        }
      }
    }
  }

  // 上一引语的后置标签（“Q1”许诚说，“Q2”）不再算 Q2 的 pre；Q2 没有任何
  // 自己的归属证据、且引语后没出现新的说话人动作时，才把同人续说作为弱回退。
  // “她低声说”无法凭无性别 cast 区分同人/换人，直接不猜（不拒正确候选）。
  const postOpening = after.replace(/^[\s，,、：:。.;；!?！?“”‘’「」『』"']+/, '')
  const postPronounSpeech = /^(?:她们|他们|它们|咱们|我们|你们|她|他|它)[^，,。！？!?；;\n]{0,12}?(?:接过话|接上|接话|回答|开口|回应|低声说|轻声说|补充|解释|告诉|提醒|说|道|问|答|喊|叫)/.test(postOpening)
  const hasOwnAttribution = Boolean(pre || preLong || preAction || preParagraph || perceptionSpeaker || post || postState || voice || clauseShift || paragraphUnknown || currentUnknown)
  if (previousPostTag && !postPronounSpeech && !hasOwnAttribution) {
    const gapTail = before.slice(previousPostTag.end, relativeStart)
      .replace(/^[\s，,、]+/, '')
      .replace(/[\s“"「『]+$/g, '')
    const afterNames = namesIn(after)
    if (gapTail === '' && !afterNames.some(name => name !== previousPostTag.speakerName)) {
      return { speakerId: previousPostTag.speakerId, rule: 'previous-post-tag', text: previousPostTag.text, strength: 'weak' }
    }
  }

  // F-06 / SE-02 / SE-03：明确具名归属（前置/后置/动作冒号/声音/段首/感知者）是
  // strong，仍可排除明显错误的模型说话人；后置状态、上一引语回帖、分句主语换人、
  // 无具名/段首无名等只是 weak 线索——不硬否决模型候选，也不作为授权证据。
  const strong = [pre, preLong, preAction, preParagraph, perceptionSpeaker, post, voice].filter(Boolean)
  if (new Set(strong.map(item => item.speakerId)).size > 1) return null
  if (post) return { ...post, strength: 'strong' }
  if (pre) return { ...pre, strength: 'strong' }
  if (preLong) return { ...preLong, strength: 'strong' }
  if (preAction) return { ...preAction, strength: 'strong' }
  if (preParagraph) return { ...preParagraph, strength: 'strong' }
  if (perceptionSpeaker) return { ...perceptionSpeaker, strength: 'strong' }
  if (voice) return { ...voice, strength: 'strong' }
  if (currentUnknown) return { ...currentUnknown, strength: 'weak' }
  if (postState) return { ...postState, strength: 'weak' }
  if (clauseShift) {
    return {
      speakerId: clauseShift.newSpeakerId ?? null,
      excludedSpeakerId: clauseShift.oldSpeakerId,
      rule: 'clause-subject-shift',
      text: `${clauseShift.oldSpeakerId}…${clauseShift.subject}`,
      strength: 'weak',
    }
  }
  if (paragraphUnknown) return { ...paragraphUnknown, strength: 'weak' }
  return null
}

const escapeRegex = value => String(value ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// F-01：书写/印刷/电子文本 vs 口头说出。只做小的确定性证据判断：紧邻引语的
// 分句以“写着/印着/显示/收到…短信”等书写或电子呈现谓词收尾，或引语后的紧邻
// 分句是“纸上写着”。不维护主题词表；朗读/念出/说给…听 仍是口头说出，正文
// 提到纸/屏幕但人物确实开口说话（“写着字的纸条说/念着”）不误杀。
const SPEECH_TAIL = /(?:说|问|答|喊|叫|念|读|讲|谈|告诉|提醒|嘱咐|补充|解释|开口|回应|接话|低声|轻声)(?:着|道)?$/
const READ_ALOUD = /(?:念着|念道|念出|朗读|诵读|读着|读出|读给[^，,。！？!?；;]{0,6}?听|念给[^，,。！？!?；;]{0,6}?听|照着[^，,。！？!?；;]{0,8}?(?:念|读))/
const WRITTEN_PREDICATE_ANY = /写着|写道|写有|写下|写了|写的|写在|印着|印有|刻着|刻有|标着|标有|题着|题有|记着|记录着|显示着|显示|弹出|浮现|留着一行|有一行字/
const WRITTEN_PREDICATE_END = /(写着|写道|写有|写下|写了|写的|印着|印有|刻着|刻有|标着|标有|题着|题有|记着|记录着|显示着|显示|弹出|浮现|留着一行|有一行字)([^，,。！？!?；;]{0,12})$/
const WRITTEN_MEDIA_END = /(?:纸条|字条|便条|纸片|纸页|信纸|纸上|信上|信里|书页|书上|卡片|牌子|木牌|黑板|白板|屏幕|屏幕上|手机|手机上|公告|通知|海报|报纸|杂志|笔记|日记|名单|清单|表格|文件|档案|报告|招牌|横幅|标语|门牌|路牌|短信|微信|邮件|聊天记录|对话框|消息)(?:内容|上的字|上)?$/
const ELECTRONIC_PRESENT = /(?:收到|发来|弹出|跳出|出现|显示)(?:了)?(?:一条|一则|一封|一个)?[^，,。！？!?；;]{0,10}?(?:短信|邮件|消息|微信|通知|信息|聊天记录)(?:内容)?$/
const ELECTRONIC_CONTENT = /(?:短信|邮件|微信|消息|通知|聊天记录)(?:的)?(?:内容|文字|正文|原文)(?:是|如下)?$/
const ELECTRONIC_OPENED = /(?:打开|点开|翻开|展开|拆开|看到|看见)(?:了)?(?:一条|一封|一则)?(?:短信|邮件|消息|微信|通知|信件?|纸条|字条|便条|信纸|笔记本)(?:内容|上|里)?$/
const SCREEN_DISPLAY = /(?:屏幕上?|显示屏上?|手机屏幕上?|电脑屏幕上?|对话框里?|聊天窗口里?|消息里|短信里|邮件里|微信里|聊天记录里)[^，,。！？!?；;]{0,16}?(?:显示着?|出现|弹出|跳出|写着|写道|有一行|留着一行)/
// “收到一条短信，内容是：”“打开邮件，正文是：”这类引语在另一分句交代电子/书面载体，
// 前一分句给出载体与接收动作；只在引语前的同一句内、且分句以“内容/正文是”收尾时生效。
const WRITTEN_LEAD = /(?:收到|发来|弹出|跳出|打开|点开|翻开|展开|拆开|看到|看见|屏幕上?|手机屏幕上?|电脑屏幕上?)[^。！？!?；;\n]{0,24}?(?:短信|邮件|消息|微信|通知|信息|聊天记录|纸条|字条|便条|信纸|信件?|笔记本|纸页|纸片)[^。！？!?；;\n]{0,8}?$/
function writtenClause(clause) {
  const tail = String(clause ?? '')
    .replace(/[\s“”"「」『』]+$/g, '')
    .replace(/[：:，,；;。!！?？、]+$/g, '')
    .trim()
  if (!tail) return false
  // “念着纸条上写的字：”/“她照着信上的话念：”是朗读，不是书面接收。
  if (READ_ALOUD.test(tail) && !/(?:写着|写道|写有|写下|写了)(?:[^，,。！？!?；;]{0,12})$/.test(tail)) return false
  const predicate = WRITTEN_PREDICATE_END.exec(tail)
  if (predicate && !SPEECH_TAIL.test(predicate[2])) return true
  if (WRITTEN_MEDIA_END.test(tail) && WRITTEN_PREDICATE_ANY.test(tail)) return true
  if (ELECTRONIC_PRESENT.test(tail) || ELECTRONIC_CONTENT.test(tail) || ELECTRONIC_OPENED.test(tail) || SCREEN_DISPLAY.test(tail)) return true
  return false
}
function nonSpokenText(narration, start, end, scope = null) {
  const before = narration.slice(0, start)
  const clauseStart = Math.max(
    before.lastIndexOf('，'), before.lastIndexOf(','), before.lastIndexOf('；'), before.lastIndexOf(';'),
    before.lastIndexOf('。'), before.lastIndexOf('！'), before.lastIndexOf('!'), before.lastIndexOf('？'),
    before.lastIndexOf('?'), before.lastIndexOf('\n'),
  ) + 1
  const preClause = before.slice(clauseStart)
  const leadStart = Math.max(
    0, before.lastIndexOf('。') + 1, before.lastIndexOf('！') + 1, before.lastIndexOf('？') + 1,
    before.lastIndexOf('!') + 1, before.lastIndexOf('?') + 1, before.lastIndexOf('\n') + 1,
  )
  const electronicLead = /(?:内容|文字|正文|原文)(?:是|如下)?$/.test(preClause.replace(/[\s：:，,“”"「」『』‘’]+$/g, ''))
    && WRITTEN_LEAD.test(before.slice(leadStart))
  if (writtenClause(preClause) || electronicLead) {
    return { where: 'before', evidence: electronicLead ? before.slice(leadStart).trim() : preClause.trim() }
  }
  // 书面证据也以同一引语的证据范围为界：后续事件（随后/准备/移动）之后的
  // 书写描述不能反向把当前口头引语判成书面文本。
  const usablePost = scope?.post?.find(item => item.usable)
  const postClause = usablePost ? narration.slice(usablePost.start, usablePost.end) : ''
  // P3-04：引语前的同一分句已明确是口头说出（如“对叶宁说：”）时，引语后
  // 紧接着叙述“他在纸上写下这句话”不能反过来把已经说出口的台词判成书面文本。
  // 仍保留真正的书面引语（引语前为“写着/纸上写着”，或后置书面谓词而没有口头引导）。
  const speechLead = preClause.replace(/[\s“”"「」『』‘’：:，,]+$/g, '')
  if (!SPEECH_TAIL.test(speechLead) && writtenClause(postClause)) return { where: 'after', evidence: postClause.trim() }
  return null
}

// F-07：只从正文的确定性表述判断“这句引语是否明确说给候选听者听”。
// 仅返回明确受话证据：告诉/叮嘱/…+听者名（told）、对/向/回答/问/喊/…+听者名或
// 明确面向众人的群体受话（direct-address）、说给…听、引语以听者称呼开头
// （named-vocative）、同句明确写听者听见/听着（named-reception）。仅同场、
// 模型推断、弱归属线索都不产生这些依据；调用方再叠加 strong 归属/渠道回执要求。
function addresseeBasis(scope, body, quote, hearer) {
  if (!scope || !body || !hearer?.name) return null
  const name = escapeRegex(hearer.name)
  // 受话证据只取当前引语的引介分句与同句可用后续分句；后续事件（“随后告诉
  // 叶宁另一件事”“他准备告诉叶宁”）不构成当前引语的受话授权。
  const intro = body.slice(scope.sentenceRoot, scope.quote.open)
  const post = scope.post.filter(item => item.usable).map(item => body.slice(item.start, item.end))
  const sentence = [intro, ...post].join(' ')
  // F-07 复查：同一分句中被否定的“告诉/对…说”不是受话证据。否则
  // “许诚说：‘…’但他没有告诉叶宁”会把 told 当成权限依据，错误解除作者限制。
  // 只检查紧邻受话谓词的否定前缀；“没有犹豫地告诉”这类副词修饰不算否定。
  const negated = /(?:没有|没|未|不曾|并未|从未|从不|并不|决不|绝不|不要|别|不)(?:再|曾|有|会|要|敢|愿意|打算|准备)?(?:直接|明确|亲口|当面|公开)?(?:把[^，,。！？!?；;]{0,24})?$/
  const positive = pattern => {
    const global = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`)
    for (const match of sentence.matchAll(global)) {
      const before = sentence.slice(0, match.index)
      const clauseStart = Math.max(...['，', ',', '。', '！', '!', '？', '?', '；', ';', '\n'].map(ch => before.lastIndexOf(ch))) + 1
      if (!negated.test(before.slice(clauseStart).trim())) return true
    }
    return false
  }
  if (positive(new RegExp(`(?:告诉|叮嘱|嘱咐|提醒|通知|交代|转告|告诫|央求|求告|哀求|恳求)(?:了|着|过)?${name}`))) return 'told'
  if (positive(new RegExp(`(?:对着?|向|朝着?|冲着?|跟|同|和|与|回答|答复|回应|问|喊|叫|骂|责备|责怪|请求|请|劝|安慰|恭喜|招呼|喊住|叫住)(?:着|了|过)?${name}`))) return 'direct-address'
  if (positive(new RegExp(`(?:说|讲|念|读)给${name}听`))) return 'direct-address'
  if (positive(/(?:对|向|朝|冲|跟|同|和|与)(?:着|了)?(?:大家|众人|所有人|在场(?:的)?(?:人|众人)?|他们|她们|两人|三人|几人)/)) return 'direct-address'
  if (new RegExp(`^${name}[，,：:！!]`).test(String(quote ?? '').trimStart())) return 'named-vocative'
  // 明确接收与确定性听闻路径共享同一判定：同引语/同句/同一听者，且覆盖
  // “听得一清二楚”等常见同义表达；否定、只听到一半、其他声音不算。
  if (receptionOf(scope, hearer.name)) return 'named-reception'
  return null
}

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
    const occurrence = quoteOccurrence(body, start, end)
    if (!enclosingQuote(body, start, end) || !occurrence) { reject('not-a-quoted-utterance'); continue }
    const narration = narrationOutsideQuotes(body)
    // 共享证据范围（A02）：只把同一引语的归属句与同句可用分句用于时态、思想、
    // 书写、受话与听闻判断；“随后/准备/移动”等后续事件不能反向裁决当前引语。
    const scope = quoteScope(body, start, end)
    if (!scope) { reject('not-a-quoted-utterance'); continue }
    const utteranceIntro = body.slice(scope.sentenceRoot, scope.quote.open)
    const usablePost = scope.post.filter(item => item.usable).map(item => body.slice(item.start, item.end))
    const utteranceText = [utteranceIntro, ...usablePost].join(' ')
    // F-01：书面/印刷/电子文本不是口头说出。只在紧邻引语的确定性书写呈现证据
    // 下拒绝；朗读、念出、说给…听仍按口头 H 处理。
    const written = nonSpokenText(narration, start, end, scope)
    if (written) {
      reject('non-spoken-text', { nonSpokenEvidence: written.evidence, nonSpokenWhere: written.where })
      continue
    }
    // 常态/将来情态只由引语自身的引介决定；引语后的“他准备告诉叶宁”属于后续
    // 动作，不能把已经说出的台词判成非实际。
    if (NONACTUAL.test(utteranceIntro)) { reject('non-actual-utterance'); continue }
    const before = narration.slice(Math.max(0, start - 16), start)
    if (THOUGHT.test(before) || THOUGHT.test(utteranceText)) { reject('inner-thought'); continue }
    const hearer = candidate.hearerId ? cast.get(candidate.hearerId) : null
    if (!hearer) { reject('unknown-hearer'); continue }
    if (aliasSet.has(hearer.id) || aliasSet.has(hearer.name)) { reject('author-controlled-hearer'); continue }
    if (candidate.speakerId === hearer.id) { reject('self-address'); continue }
    const speaker = candidate.speakerId ? cast.get(candidate.speakerId) : null
    if (!speaker) { reject('speaker-unresolved'); continue }
    if (aliasSet.has(speaker.id) || aliasSet.has(speaker.name)) { reject('author-controlled-speaker'); continue }
    // F-06/SE-02：只有强归属证据（明确名字/动作冒号/前引语等）才能推翻模型给出
    // 的说话人；弱线索（状态、上一句说话人、分句主语切换等）只作审计与排序参考，
    // 不硬拒、不授权。
    const inferred = candidate.type === 'H' ? localSpeaker(body, start, end, cast) : null
    const attributionStrength = inferred?.strength === 'strong'
      ? 'strong'
      : inferred?.strength === 'weak' ? 'weak' : 'model-only'
    if (attributionStrength === 'strong') {
      const inferredOther = inferred.speakerId ? inferred.speakerId !== speaker.id : false
      const excluded = inferred.excludedSpeakerId === speaker.id || inferred.excludeAll === true
      if (inferredOther || excluded) {
        reject('speaker-conflict', {
          inferredSpeakerId: inferred.speakerId ?? null,
          excludingSpeaker: excluded,
          inferredRule: inferred.rule,
          inferredEvidence: inferred.text,
        })
        continue
      }
    }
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
        quote,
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
      // F-02：同场不等于听见。只有 H 需要证明声音到达；同场下明确的听不见/耳罩、
      // 隔墙/门外/离场等隔断或部分听到都由对话条件给出确定性判断。
      if (candidate.type === 'H') {
        // P3-01：状态/声音条件是听闻裁决的一部分，不能只把本轮正文交给
        // hearingAssessment 而漏掉本轮上下文中的“戴着隔音耳罩/听不见”等条件。
        const request = item.event?.evidence?.communication?.request
        // A02：只把经哈希核验的 state 帧交给听闻判断，不扫描整段请求提示词。
        const stateText = requestStateFrame(request) ?? ''
        const soundText = request?.scene?.sound ?? ''
        const hearing = hearingAssessment(body, {
          cards: [...cast.values()],
          hearerId: hearer.id,
          speakerId: speaker.id,
          start,
          end,
          state: stateText,
          sound: soundText,
        })
        if (hearing.hard.length) {
          reject('hearing-barrier', { hearingScope: hearing.hard[0].scope, hearingBarriers: hearing.hard })
          continue
        }
        if (hearing.partial && candidate.reception === 'full') {
          reject('hearing-partial', { hearingScope: 'hearer', hearingBarriers: hearing.receiver })
          continue
        }
      }
    }
    if (candidate.type === 'B') {
      beliefs.push({ ...pick(candidate), status: 'accepted-candidate', authority: 'belief-candidate-not-applied' })
      continue
    }
    if (candidate.type === 'U' || candidate.reception === 'unclear') {
      undecided.push({ ...pick(candidate), status: 'undecided', reason: candidate.type === 'U' ? 'model-undecided' : 'reception-unclear' })
      continue
    }
    // reported/inferred 不是亲耳听到原话：不能把转述或猜测归一成 full 写进“听闻原话”。
    if (candidate.reception === 'reported' || candidate.reception === 'inferred') {
      reject('reception-not-direct', { reception: candidate.reception })
      continue
    }
    // H 的命题就是原话本身：模型给的 proposition 只作审计字段，
    // 不允许把"概括后的意思"写成人物听到的内容（那正是语义漂移进入事实层的入口）。
    if (candidate.reception === 'partial') {
      const proposition = normalize(candidate.proposition)
      const quoteNorm = normalize(quote)
      if (proposition === '' || !quoteNorm.includes(proposition)) { reject('partial-proposition-not-in-quote'); continue }
    }
    // F-07：受话与权限依据。只有已登记渠道回执，或“强说话人归属 + 明确受话证据”
    // 才可能放开作者限制；同场、弱线索、模型自述都记 none。
    const addressee = candidate.type === 'H' ? addresseeBasis(scope, body, quote, hearer) : null
    const permissionAuthority = channel
      ? 'channel-receipt'
      : (attributionStrength === 'strong' && addressee ? addressee : 'none')
    const attribution = candidate.type !== 'H' ? {} : {
      addressedTo: addressee ? [hearer.id] : [],
      attributionBasis: channel
        ? 'channel-receipt'
        : (addressee ?? (attributionStrength === 'strong'
          ? 'physical-presence'
          : attributionStrength === 'weak' ? 'weak-heuristic' : 'model-only')),
      attributionStrength: channel ? 'strong' : attributionStrength,
      evidenceClass: channel
        ? 'channel-receipt'
        : attributionStrength === 'strong' ? 'explicit' : attributionStrength === 'weak' ? 'weak-heuristic' : 'model-only',
      speakerAttributionRule: channel ? 'channel-receipt' : (inferred?.rule ?? null),
      permissionAuthority,
    }
    accepted.push({
      ...pick(candidate),
      ...attribution,
      // 对外记录门禁实际核验过的原话与区间：quote 是去掉外层引号后的结果，
      // start/end 是程序定位或重锚后的位置；模型给的原始值保留在 modelSpan。
      quote,
      start,
      end,
      // B01：同一发言的 occurrence 锚点（最内层引号内容区间）；full/partial/重锚共享，
      // 嵌套与重复引语各自独立，供门禁冲突分组与 store 跨批次归属/聚合使用。
      quoteOccurrence: occurrence,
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
      // Keep the model's raw span whenever the accepted span moved for any
      // reason: not only program re-anchoring, but also stripping outer quote
      // marks from a model-supplied span that pointed at those marks.
      modelSpan: (spanRepaired || trimmed.trimmed) ? { start: candidate.start, end: candidate.end } : null,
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
      authorityContract: AUTHORITY_CONTRACT_VERSION,
    })
  }
  // 同一引语在同一轮里被不同人物“说出”是自相矛盾的归属。不能只保留先到的
  // 一条（顺序依赖会把错误说话人固化），也不能两条都接受；整组 fail-closed。
  const speakersBySpan = new Map()
  const occurrenceKey = record => {
    const occurrence = record.quoteOccurrence
    return occurrence
      ? `${record.eventId}:${occurrence.start}:${occurrence.end}`
      : `${record.eventId}:${record.start}:${record.end}`
  }
  for (const record of accepted) {
    if (record.type !== 'H') continue
    const key = occurrenceKey(record)
    if (!speakersBySpan.has(key)) speakersBySpan.set(key, new Set())
    speakersBySpan.get(key).add(record.speakerId)
  }
  const conflicting = new Map(
    [...speakersBySpan].filter(([, ids]) => ids.size > 1).map(([key, ids]) => [key, [...ids]]),
  )
  if (conflicting.size > 0) {
    for (let index = accepted.length - 1; index >= 0; index -= 1) {
      const record = accepted[index]
      if (record.type !== 'H') continue
      const key = occurrenceKey(record)
      if (!conflicting.has(key)) continue
      accepted.splice(index, 1)
      rejected.push({
        ...record,
        status: 'rejected',
        reason: 'speaker-conflict',
        inferredSpeakerIds: conflicting.get(key),
      })
    }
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
