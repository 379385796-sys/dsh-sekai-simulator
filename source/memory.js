/**
 * 长期记忆检索（Phase 2 · M7-B）。
 *
 * 目标：在生成下一轮时，把**与当前处境相关的历史依据**取回来，而不是把整本账本塞进上下文。
 *
 * 边界：
 *  - 索引只收"已生效"的东西：正文事件、作者事实、认知命题。**候选（proposals）永不入索引**。
 *  - 检索不到 ≠ 事件没发生、≠ 人物不知道；帧里只提供依据，不构成待办或行动指令。
 *  - 严格预算：超预算或重复的条目带原因记录，供工作台查看。
 *
 * 纯函数 + 纯数据结构，不依赖宿主或模型，可直接单测。
 */

const K1 = 1.2
const B = 0.75

/** 默认预算：记忆帧最多 900 字符、4 条。认知帧另有自己的 1200 字符预算。 */
export const MEMORY_BUDGET_CHARS = 900
export const MEMORY_LIMIT = 4
/** P1-3：长正文按句界切成约 360 字的检索分块，避免中段事实被首尾摘录丢弃。 */
export const MEMORY_CHUNK_CHARS = 360
export const MEMORY_SELECTION_VERSION = 'clause-evidence/2'
/** 与 store.buildTurnEvent 的 authorScope 截断长度保持同步；仅用于识别不可逆的截断。 */
const AUTHOR_SCOPE_CHARS = 240

import {
  MEMORY_VISIBILITY_VERSION, attachSecretVisibility, classifyMemoryVisibility, visibilityScopeNote,
  aggregateScopeVerdicts, VISIBILITY_FALLBACK_NOTE, VISIBILITY_MIXED_SCOPE_PREFIX,
} from './memory-visibility.js'
import { stableFactId } from './evidence-link.js'
import { resolveEventText } from './semantic/resolve.js'
import { locateQuotes } from './dialogue.js'

const CJK = /[\u4e00-\u9fff]+/gu
const LATIN = /[a-z0-9]{2,}/gu

/**
 * 轻量分词：拉丁词 + 中文双字（单字仅在被单独成段时保留）。
 * 中文不做词典切分——双字足够稳定，且不需要额外依赖。
 * 不把长中文串拆成单字：单字噪声大，会让无关查询也凑出命中。
 */
export function tokenize(text, { includeSingles = false } = {}) {
  const source = String(text ?? '').toLowerCase()
  const terms = []
  for (const match of source.matchAll(LATIN)) terms.push(match[0])
  for (const match of source.matchAll(CJK)) {
    const run = match[0]
    if (run.length === 1) {
      terms.push(run)
      continue
    }
    if (includeSingles) for (const char of run) terms.push(char)
    for (let index = 0; index + 1 < run.length; index += 1) terms.push(run.slice(index, index + 2))
  }
  return terms
}

/** BM25 索引。文档数量在长局里是几百量级，构建成本可接受。 */
export class MemoryIndex {
  constructor(docs = []) {
    this.docs = docs
    this.postings = new Map()
    this.lengths = []
    let total = 0
    docs.forEach((doc, index) => {
      const terms = tokenize(`${doc.label ?? ''} ${doc.text ?? ''}`, { includeSingles: true })
      this.lengths.push(terms.length)
      total += terms.length
      const seen = new Map()
      for (const term of terms) seen.set(term, (seen.get(term) ?? 0) + 1)
      for (const [term, count] of seen) {
        if (!this.postings.has(term)) this.postings.set(term, [])
        this.postings.get(term).push({ index, count })
      }
    })
    this.averageLength = docs.length === 0 ? 0 : total / docs.length
    this.termCount = this.postings.size
  }

  /** BM25 全量排序结果（只含至少命中一个检索词的文档）。 */
  rank(query) {
    const terms = tokenize(query)
    if (terms.length === 0 || this.docs.length === 0) return []
    const unique = [...new Set(terms)]
    const scores = new Array(this.docs.length).fill(0)
    const total = this.docs.length
    for (const term of unique) {
      const postings = this.postings.get(term)
      if (!postings) continue
      const df = postings.length
      const idf = Math.log(1 + (total - df + 0.5) / (df + 0.5))
      for (const { index, count } of postings) {
        const length = this.lengths[index] || 0
        const denom = count + K1 * (1 - B + B * (length / (this.averageLength || 1)))
        scores[index] += idf * ((count * (K1 + 1)) / (denom || 1))
      }
    }
    return scores
      .map((score, index) => ({ doc: this.docs[index], score }))
      .filter(hit => hit.score > 0)
      .sort((a, b) => (b.score - a.score) || ((b.doc.seq ?? 0) - (a.doc.seq ?? 0)))
  }

  /**
   * @returns {{doc: object, score: number}[]} 按分数降序；同分时较新的事件优先。
   * 小语料使用相对门槛，避免低 idf 把所有命中过滤掉。
   */
  search(query, { limit = 8, minScore = 0.01, relativeCutoff = 0.25 } = {}) {
    const ranked = this.rank(query)
    if (ranked.length === 0) return []
    const floor = Math.max(minScore, ranked[0].score * relativeCutoff)
    return ranked.filter(hit => hit.score >= floor).slice(0, limit)
  }
}

/**
 * 构造可检索文档。
 * @param {{events?: object[], knowledge?: object|null, cast?: {id: string, name: string}[]}} input
 */
// 只看"主语位置"的我/你：句首或标点后。像"丽奈朝你伸出手"是NPC动作，不能误隔离。
const AUTHOR_VOICE = /(?:^|[，。！？；：、\s])(我|你)(?!们)/u
// 给予/递出之后紧跟"接过/收下"：主语可能切换，不能沿用上一句 NPC。
const TRANSFER = /(?:递给|递过来|推过来|塞给|抛给|交给|给你|放到你)/u
const RECEIVE = /^(?:顺手|伸手|接|收|拿)/u

function stripQuoted(text) {
  return String(text ?? '').replace(/[“"「『][^”"」』]*[”"」』]/gu, ' ')
}

function splitSentences(text) {
  const source = String(text ?? '')
  const sentences = []
  let buffer = ''
  let quote = 0
  const opens = new Set(['“', '"', '「', '『'])
  const closes = new Set(['”', '"', '」', '』'])
  for (const char of source) {
    buffer += char
    if (opens.has(char) && !closes.has(char)) quote += 1
    else if (closes.has(char) && !opens.has(char)) quote = Math.max(0, quote - 1)
    // 引号内的句号不切句，避免把角色台词拆成半句后误判作者口吻。
    if (quote === 0 && ('。！？!?；;'.includes(char) || char === '\n')) {
      const trimmed = buffer.trim()
      if (trimmed !== '') sentences.push(trimmed)
      buffer = ''
    }
  }
  const tail = buffer.trim()
  if (tail !== '') sentences.push(tail)
  return sentences
}

/**
 * 把一轮正文拆成"可检索的中性叙述"与"疑似作者口吻"。
 * 这不是语义裁判：只在**记忆索引**层隔离疑似作者行动，原始账本与会话历史完整保留；
 * 作者仍可通过作废/审计核对。引号内对白不参与判定，避免把角色台词里的"我"误判为作者。
 */
/**
 * M6-G · 作者输入「行动成立权限」判定（有界保守启发式，**不是自然语言语义裁判**）。
 *
 * 职责分离：
 *  - `evidence.js:authorInputTrustFor()` / `buildEvidencePacket()` 只证明「这段文本来自宿主原生作者输入」，
 *    其 `semanticAuthority: 'none'` 与 `disposition: 'available-input-not-action'` 已明确不授予行动权威。
 *  - 因此**行动是否成立必须在本层单独判断**：来源可信 ≠ 作者确认已完成的动作。
 *    只有「作者口吻主体 + 陈述式动作谓词 + 无任何行动未成立线索」才判为 action。
 *
 * 判定基于账本保存的 `authorScope`（可能被 240 字截断），只使用词法/结构线索。请求、提问、
 * 计划/意图/假设、否定/撤销/拒绝、引用/转述、OOC/旁白、第三人称主体、混合语义，
 * 以及覆盖不到或无法可靠判断的表达，一律落到明确的非行动类别（保守降级，不猜测补足行动事实）。
 * 词表与规则都是有界的，**不声称简单正则可以完整判断自然语言**；不确定的表达宁可保留
 * `indeterminate`，由 `selectMemory` 继续保持「不注入、不作为动作完成证据」。
 *
 * 不改写原始事件、不修改作者输入、不改变正文/NPC 主体分类、不生成新事实。
 */
export const AUTHOR_ACTION_SEMANTICS_VERSION = 'sekai-author-action-semantics/1'
const AUTHOR_SEMANTIC_JUDGE = 'bounded-conservative-heuristic'
const AUTHOR_SEMANTIC_LIMITATION = '有界启发式不是自然语言语义裁判；未覆盖或歧义表达保持非行动状态，不猜测补足行动事实。'

/** 引用 / 转述 / 对白：引号里的「我做了 X」不是作者本人已完成的物理动作。
 *  同时检测未配对的分隔符：splitSentences 对 ASCII `"` 不切换引号状态，
 *  不能因此把半句对白当成作者自己的陈述。此处一律保守判为非行动。 */
const QUOTE_DELIMITER = /[“"「『”」』]/u
const QUOTED_ACTION = /[“"「『][^”"」』]*[”"」』]/u
/** OOC / 旁白 / 括号动作：现有约定视为非行动输入（【我推开门】、（…）、[…]）。 */
const OOC_MARK = /(?:^|\b)OOC\b|出戏|旁白|系统设定|重置|剧本|台词|引用|复述|转述|设定一下/iu
const BRACKET_MARK = /^[（(【[]/u
/** 请求 / 祈使：明确把动作交给对方执行，不是作者已完成的动作。 */
const REQUEST_MARK = /(?:请|麻烦|拜托|劳驾|可否|能否|能不能|可不可以|帮我|替我|给我|让我来|[，。！？；：、\s]吧[。！？!?]?$|好吗[。！？?]?$|行吗[。！？?]?$|可以吗[。！？?]?$)/u
/** 提问：句末问号或疑问词收尾。 */
const QUESTION_MARK = /(?:[？?]\s*$|(?:吗|呢|是不是|要不要|为什么|怎么|如何|什么|谁|哪|几点|多少)\s*[？?。！!]?\s*$)/u
/** 计划 / 意图 / 假设 / 将来 / 条件：动作尚未成立。刻意只用多字符串，避免单字误伤合法行动。 */
const INTENT_MARK = /(?:如果|假如|假设|要是|倘若|万一|也许|或许|可能|大概|想要|想把|想去|想把|打算|准备|正要|将要|试图|尝试|希望|考虑|计划|本想|原以为|设想|幻想|假装|明天|将来|以后|稍后|待会|回头再|先不|暂不|会不会|将会|还没|尚未)/u
/** 否定 / 撤销 / 拒绝：明确否定动作已完成。 `没(?!有)` 避免与「没有」重复计入。 */
const NEGATION_MARK = /(?:没有|没(?!有)|并未|不曾|未曾|未(?!来|必)|不再|别|不要|请勿|不用|勿|取消|撤回|撤销|作废|拒绝|算了|并非|不是|其实|只是|什么都没|都没有|不作数|不成立)/u
/** 有界动作谓词词表：只用来提供「存在动作描述」的正向证据，不是完备语义分析。 */
const ACTION_PREDICATE = /(?:推|拉|打|关|开|拿|取|放|递|接|收|捡|拾|抬|搬|扔|抛|丢|塞|握|摸|碰|掀|翻|合|拧|按|敲|拍|撕|折|写|读|看|听|说|问|答|走|跑|坐|站|躺|跪|转身|回头|点头|摇头|抬头|低头|伸手|离开|进入|走进|走出|回到|来到|靠近|退后|躲|藏|找|搜|查|点亮|熄灭|挂|摘|戴|穿|脱|倒|盛|端|喝|吃|咽|完成|做完|锁|擦|扫|洗|收拾|整理)/u
/** 完成 / 陈述标记：用于消解第二人称「祈使 vs 陈述」歧义。 */
const COMPLETION_MARK = /(?:了|过|已经|已|完毕|好了|完成|做完)/u

/** 非行动判定优先级：越靠前越明确地排除「已完成行动」。混合多句时取最严重者。 */
const NON_ACTION_PRIORITY = ['ooc', 'quoted', 'negation', 'intent', 'request', 'question', 'npc-subject', 'indeterminate', 'speech', 'empty']

/** 准确标签：用于记忆文档与诊断，避免把任何非行动输入写成「作者行动」。 */
const AUTHOR_SEMANTIC_LABELS = {
  action: '作者行动',
  request: '作者请求（非已完成行动）',
  question: '作者提问（非已完成行动）',
  intent: '作者意图/假设（非已完成行动）',
  negation: '作者否定/撤销/拒绝（非已完成行动）',
  quoted: '引用/转述（非已完成行动）',
  ooc: 'OOC/旁白（非已完成行动）',
  'npc-subject': '第三人称主体记录（非已完成行动）',
  speech: '作者发言（非已完成行动）',
  indeterminate: '作者输入语义未确定（保守降级，非已完成行动）',
  empty: '作者输入（空）',
}

/**
 * 单句语义判定。返回 `{ verdict, basis }`；`basis` 是可审计的判定线索，不是自然语言证明。
 * 只有全部条件都通过才返回 `action`。
 */
function classifySentenceSemantics(sentence, { authorAliases = [], castNames = [] } = {}) {
  const raw = String(sentence ?? '').trim()
  if (raw === '') return { verdict: 'empty', basis: ['empty-sentence'] }
  const basis = []
  const outer = stripQuoted(raw).trim()
  const ooc = BRACKET_MARK.test(raw) || OOC_MARK.test(raw)
  const quoted = QUOTED_ACTION.test(raw) || QUOTE_DELIMITER.test(raw)
  if (ooc) basis.push('ooc-or-bracket-marker')
  if (quoted) basis.push('quoted-or-reported-speech')
  if (ooc) return { verdict: 'ooc', basis }
  if (quoted || outer === '') return { verdict: 'quoted', basis: [...basis, 'quoted-text-not-author-own-action'] }

  const negation = NEGATION_MARK.test(outer)
  const intent = INTENT_MARK.test(outer)
  const request = REQUEST_MARK.test(outer)
  const question = QUESTION_MARK.test(outer)
  if (negation) basis.push('negation-retraction-refusal')
  if (intent) basis.push('plan-intent-hypothetical-future')
  if (request) basis.push('request-imperative')
  if (question) basis.push('question-marker')

  const authorSubject = authorAliases.some(alias => alias !== '' && outer.startsWith(alias)) || AUTHOR_VOICE.test(outer)
  const npcSubject = castNames.some(name => name !== '' && outer.startsWith(name)) || /^(他|她|他们|她们|它|它们)/u.test(outer)
  if (npcSubject && !authorSubject) basis.push('third-person-or-npc-subject')

  // 任何「行动未成立」线索都优先于正向动作证据；宁可降级，不猜测。
  if (negation) return { verdict: 'negation', basis }
  if (intent) return { verdict: 'intent', basis }
  if (request) return { verdict: 'request', basis }
  if (question) return { verdict: 'question', basis }
  if (npcSubject && !authorSubject) return { verdict: 'npc-subject', basis }
  if (!authorSubject) return { verdict: 'indeterminate', basis: [...basis, 'no-author-subject'] }
  // 第二人称主语在中文里既可能是陈述也可能是祈使；没有完成标记时无法可靠判断。
  const secondPersonAmbiguous = /^你(?!们)/u.test(outer) && !/^我/u.test(outer)
  if (secondPersonAmbiguous && !COMPLETION_MARK.test(outer)) {
    return { verdict: 'indeterminate', basis: [...basis, 'second-person-subject-ambiguous'] }
  }
  if (!ACTION_PREDICATE.test(outer)) return { verdict: 'speech', basis: [...basis, 'no-action-predicate'] }
  return {
    verdict: 'action',
    basis: [...basis, 'author-subject', 'declarative-action-predicate', 'no-action-not-established-marker'],
  }
}

/**
 * 整段作者输入的行动语义判定。
 * 多句输入只要有一句不是已完成行动，整段都不能作为「你曾做过」的证据。
 * @returns {{version: string, verdict: string, basis: string[], actionEstablished: boolean,
 *   judge: string, limitation: string, sentenceVerdicts: string[]}}
 */
export function authorActionSemantics(text, { authorAliases = [], castNames = [] } = {}) {
  const meta = { version: AUTHOR_ACTION_SEMANTICS_VERSION, judge: AUTHOR_SEMANTIC_JUDGE, limitation: AUTHOR_SEMANTIC_LIMITATION }
  const value = String(text ?? '').trim()
  if (value === '') return { ...meta, verdict: 'empty', basis: ['empty-input'], actionEstablished: false, sentenceVerdicts: [] }
  const verdicts = splitSentences(value).map(sentence => classifySentenceSemantics(sentence, { authorAliases, castNames }))
  if (verdicts.length === 0) return { ...meta, verdict: 'empty', basis: ['empty-input'], actionEstablished: false, sentenceVerdicts: [] }
  const basis = [...new Set(verdicts.flatMap(item => item.basis))]
  const sentenceVerdicts = verdicts.map(item => item.verdict)
  const worst = NON_ACTION_PRIORITY.find(candidate => sentenceVerdicts.includes(candidate))
  if (worst) {
    if (verdicts.length > 1) basis.push('mixed-sentences-conservative-downgrade')
    return { ...meta, verdict: worst, basis, actionEstablished: false, sentenceVerdicts }
  }
  return { ...meta, verdict: 'action', basis, actionEstablished: true, sentenceVerdicts }
}

/** 兼容旧调用：返回语义判定字符串（词汇已扩展，但签名不变）。 */
export function classifyAuthorInput(text, { authorAliases = [], castNames = [] } = {}) {
  return authorActionSemantics(text, { authorAliases, castNames }).verdict
}

/**
 * 主语候选：显式主体 + 上一句主体承接。引号内对白不参与判定。
 * 省略主语时沿用上一句主体：上一句是 NPC 则继续 NPC，是作者则继续作者；
 * 没有上一句主体则视为 unknown（不冒充事实）。
 */
function longestMatchingName(text, names) {
  let best = null
  for (const name of names) {
    if (name === '' || !text.startsWith(name)) continue
    if (best === null || name.length > best.length) best = name
  }
  return best
}

/**
 * P1-4：句首没有人物名但句中出现人物名（时间/地点/身份状语开头）时，按最早出现、
 * 同位置取最长名确定候选主体。单字名太容易误伤，不参与句内匹配；第三人称代词
 * 开头仍走原有代词路径，不在这里抢先判定。
 */
function earliestMatchingSubject(text, playerNames, castNames) {
  let best = null
  let ambiguous = false
  for (const [role, names] of [['player', playerNames], ['npc', castNames]]) {
    for (const name of names) {
      if (typeof name !== 'string' || name.length < 2) continue
      const index = text.indexOf(name)
      if (index < 0) continue
      if (best === null || index < best.index || (index === best.index && name.length > best.name.length)) {
        best = { role, name, index }
        ambiguous = false
      } else if (index === best.index && name.length === best.name.length && name !== best.name) {
        ambiguous = true
      }
    }
  }
  return best === null ? null : { role: ambiguous ? 'ambiguous' : best.role, name: best.name }
}

function classifySentence(sentence, authorAliases, castNames, state, { playerNames = [], playerKnown = false } = {}) {
  const text = stripQuoted(sentence).trim()
  if (text === '') {
    if (state.subject === 'author') return 'author'
    if (state.subject === 'player') return 'player'
    if (state.subject === 'npc') return 'npc'
    if (state.subject === 'control-unconfirmed') return 'control-unconfirmed'
    return 'unknown'
  }
  if (authorAliases.some(alias => alias !== '' && text.startsWith(alias)) || AUTHOR_VOICE.test(text)) {
    state.subject = 'author'
    return 'author'
  }
  // X3：角色名前缀冲突（爱丽 / 爱丽丝）取**最长完整匹配**；
  // 同长度但不同名时无法靠字符串判定控制权，降级为未确认，避免短名抢先。
  let playerName = longestMatchingName(text, playerNames)
  let npcName = longestMatchingName(text, castNames)
  if (!playerName && !npcName && !/^(他|她|他们|她们|它|它们)/u.test(text)) {
    const mid = earliestMatchingSubject(text, playerNames, castNames)
    if (mid?.role === 'ambiguous') {
      state.subject = 'control-unconfirmed'
      return 'control-unconfirmed'
    }
    if (mid?.role === 'player') playerName = mid.name
    else if (mid?.role === 'npc') npcName = mid.name
  }
  if (playerName && npcName) {
    if (playerName.length > npcName.length) {
      state.subject = 'player'
      return 'player'
    }
    if (npcName.length > playerName.length) {
      if (!playerKnown) {
        state.subject = 'control-unconfirmed'
        return 'control-unconfirmed'
      }
      state.subject = 'npc'
      state.lastNpc = npcName
      return 'npc'
    }
    if (playerName === npcName) {
      state.subject = 'player'
      return 'player'
    }
    state.subject = 'control-unconfirmed'
    return 'control-unconfirmed'
  }
  if (playerName) {
    state.subject = 'player'
    return 'player'
  }
  if (npcName) {
    // 没有显式玩家身份时，第三人称卡名不能被认证成"NPC 自主行动"：
    // 它可能是玩家控制的角色。保留正文记录，但不给 asserted 权威。
    if (!playerKnown) {
      state.subject = 'control-unconfirmed'
      return 'control-unconfirmed'
    }
    state.subject = 'npc'
    state.lastNpc = npcName
    return 'npc'
  }
  if (/^(他|她|他们|她们|它|它们)/u.test(text)) {
    // 第三人称代词无法区分玩家与 NPC；没有显式玩家身份时同样降级。
    if (!playerKnown) {
      state.subject = 'control-unconfirmed'
      return 'control-unconfirmed'
    }
    state.subject = 'npc'
    return 'npc'
  }
  // 上一句是"给予/递出"，本句以"接过/收下"等开始：主语可能已切到接收者，不能继承 NPC。
  if (['npc', 'player', 'control-unconfirmed'].includes(state.subject) && TRANSFER.test(state.lastSentence ?? '') && RECEIVE.test(text)) {
    state.subject = 'unknown'
    return 'unknown'
  }
  if (state.subject === 'author') return 'author'
  if (state.subject === 'player') return 'player'
  if (state.subject === 'npc') return 'npc'
  if (state.subject === 'control-unconfirmed') return 'control-unconfirmed'
  return 'unknown'
}

/**
 * 把一轮正文拆成"明确/承接 NPC 主体的叙述"、"无主体片段"与"疑似作者口吻"。
 * 这不是事实权限裁决：作者控制元数据/代词只是候选线索；无主体片段不冒充确定事实。
 */
export function splitTurnEvidence({ quote = '', authorScope = '', summary = '', authorAliases = [], castNames = [], playerNames = [] } = {}) {
  const npcSentences = []
  const playerSentences = []
  const controlSentences = []
  const unknownSentences = []
  const quarantined = []
  const playerKnown = playerNames.length > 0
  const state = { subject: null, lastNpc: castNames.length === 1 ? castNames[0] : undefined, lastSentence: '' }
  for (const sentence of splitSentences(quote)) {
    const kind = classifySentence(sentence, authorAliases, castNames, state, { playerNames, playerKnown })
    if (kind === 'author') quarantined.push(sentence)
    else if (kind === 'player') playerSentences.push(sentence)
    else if (kind === 'npc') npcSentences.push(sentence)
    else if (kind === 'control-unconfirmed') controlSentences.push(sentence)
    else unknownSentences.push(sentence)
    state.lastSentence = stripQuoted(sentence).trim()
  }
  const summaryKind = classifySentence(summary, authorAliases, castNames, { subject: null, lastNpc: undefined }, { playerNames, playerKnown })
  const summaryFallback = summaryKind === 'unknown' ? String(summary ?? '').trim() : ''
  const author = typeof authorScope === 'string' ? authorScope.trim() : ''
  // M6-G：行动语义判定与来源可信判定是两个独立环节。这里只产出语义结论；
  // 宿主来源是否可信由 evidence.js:authorInputTrustFor() 单独给出，不在本函数合并。
  const semantics = authorActionSemantics(author, { authorAliases, castNames })
  return {
    authorText: author,
    authorKind: semantics.verdict,
    authorSemantics: semantics,
    npcText: npcSentences.join('').trim(),
    playerText: playerSentences.join('').trim(),
    controlUnconfirmedText: controlSentences.join('').trim(),
    uncertainText: unknownSentences.join('').trim(),
    summaryFallback,
    quarantined,
  }
}

/**
 * P1-3：只在超长正文上分块。短文本保持单一文档与原 id 不变；分块文本按句界合并，
 * 超长单句再按字符窗口切开。分块只是同一事件证据的可检索切片，不产生新事实。
 */
function splitTextChunks(text, maxChars = MEMORY_CHUNK_CHARS) {
  const source = String(text ?? '').trim()
  if (source === '') return []
  if (source.length <= maxChars) return [source]
  const chunks = []
  let current = ''
  const flush = () => {
    if (current !== '') chunks.push(current)
    current = ''
  }
  for (const sentence of splitSentences(source)) {
    if (sentence.length > maxChars) {
      flush()
      for (let index = 0; index < sentence.length; index += maxChars) chunks.push(sentence.slice(index, index + maxChars))
      continue
    }
    if (current !== '' && current.length + sentence.length > maxChars) flush()
    current += sentence
  }
  flush()
  return chunks
}

/**
 * 构造记忆索引文档（含诊断）。
 * 正文中的疑似作者行动不进入索引；作者自己的输入单独作为 author 文档保留。
 */
export function buildMemoryIndex({ events = [], knowledge = null, cast = [], authorAliases = [], playerCardId = null, authorInputTrust = null } = {}) {
  const docs = []
  const quarantined = []
  const textDiagnostics = []
  const eventById = new Map(events.map(event => [event.id,event]))
  const trustedAuthorInput = eventId => {
    if (!authorInputTrust) return false
    const value = authorInputTrust instanceof Map ? authorInputTrust.get(eventId) : authorInputTrust[eventId]
    return value === true || value?.trusted === true
  }
  const nameOf = id => {
    const found = cast.find(card => card.id === id)
    return found ? found.name : String(id)
  }
  // 卡名可能含姓（高坂丽奈），正文常用短名（丽奈）；仅用于主体候选识别。
  const castNames = cast.flatMap(card => {
    const name = String(card.name ?? '')
    if (name === '') return []
    const aliases = [name]
    for (let start = 1; start <= name.length - 2; start += 1) aliases.push(name.slice(start))
    return aliases
  })
  // 显式玩家卡才提供第三人称控制权身份；viewpointCardId 只是视角，不能冒充玩家。
  const playerCard = playerCardId ? cast.find(card => card.id === playerCardId) : null
  const playerNames = playerCard ? (() => {
    const name = String(playerCard.name ?? '')
    if (name === '') return []
    const aliases = [name]
    for (let start = 1; start <= name.length - 2; start += 1) aliases.push(name.slice(start))
    return aliases
  })() : []
  for (const event of events) {
    // 防御纵深：调用方即使误把候选列表传进来，非 committed/无合法权威的条目也不能入索引。
    if (!['prose', 'author'].includes(event.authority) || event.status !== 'committed') continue
    if (event.kind === 'retract') continue
    if (event.kind === 'turn') {
      const quote = event.evidence && typeof event.evidence.quote === 'string' ? event.evidence.quote : ''
      // P1-3（B2）：账本保存的完整原文只有通过 textHash/fullTextChars 核验才用于切句分块；
      // 校验失败或不完整时回退到已核验的摘录，并把原因留在 textDiagnostics，绝不把错配全文注入记忆。
      const candidateFullText = typeof event.evidence?.fullText === 'string' && event.evidence.fullText !== '' &&
        event.evidence.fullTextTruncated !== true ? event.evidence.fullText : ''
      const resolved = resolveEventText(event)
      const fullText = candidateFullText !== '' && resolved.verified && resolved.text === candidateFullText
        ? candidateFullText
        : ''
      if (candidateFullText !== '' && fullText === '') {
        textDiagnostics.push({
          evidenceId: event.id,
          code: 'fulltext-unverified',
          reason: resolved.reason ?? 'full-text-hash-mismatch',
        })
      }
      const split = splitTurnEvidence({
        quote: fullText || resolved.text || quote,
        authorScope: event.authorScope,
        summary: event.summary,
        authorAliases,
        castNames,
        playerNames,
      })
      // M6-I-2：输出侧审计只作为该轮证据的来源旁注，不新增事实、不改正文。
      // 只有带稳定 factId 的审计结果才允许把整轮文档关联到秘密事实。
      const audit = event.evidence?.speakerAudit ?? null
      const auditRefs = Array.isArray(audit?.refs) ? audit.refs : []
      const auditStableIds = [...new Set(auditRefs.map(ref => ref.stableId).filter(Boolean))]
      const auditFactIds = [...new Set(auditRefs.map(ref => ref.factId).filter(Boolean))]
      const auditUndetermined = Array.isArray(audit?.undetermined) ? audit.undetermined : []
      // 猜测/转述的证据也随轮次入账：它不改变世界事实，只决定该段旧正文
      // 在记忆帧里应保留为“主观表述”还是按越权披露处理。
      const auditCodes = auditRefs.length > 0
        ? { auditRefs: auditRefs.map(ref => ({
          stableId: ref?.stableId ?? null,
          factId: ref?.factId ?? null,
          code: ref?.code ?? null,
          level: ref?.level ?? null,
          speakerId: ref?.speakerId ?? null,
        })) }
        : {}
      const auditMeta = (auditStableIds.length > 0 || auditUndetermined.length > 0)
        ? {
          ...(auditStableIds.length > 0 ? { auditStableIds, auditFactIds } : {}),
          ...(auditUndetermined.length > 0 ? { auditUndetermined } : {}),
          ...auditCodes,
          auditVersion: audit.version ?? null,
        }
        : null
      const usedIds = new Set()
      const push = doc => {
        const id = usedIds.has(doc.id) ? `${doc.id}:${doc.recallClass}` : doc.id
        usedIds.add(id)
        docs.push({ ...doc, ...(auditMeta ?? {}), id })
      }
      // 单个事件可能有多个分块：首块沿用原 id，后续块以 :part:N 标识；同一证据可追溯。
      const pushText = (base, baseId, text) => {
        const chunks = splitTextChunks(text)
        chunks.forEach((chunk, index) => {
          push({
            ...base,
            id: index === 0 ? baseId : `${baseId}:part:${index + 1}`,
            text: chunk,
            ...(chunks.length > 1 ? { chunk: { index: index + 1, total: chunks.length } } : {}),
          })
        })
      }
      if (split.authorText !== '') {
        // M6-G：两个独立判定，绝不合并。
        //   actionEstablished  = 语义层（本文件 authorActionSemantics）判定「作者陈述了一个已完成动作」；
        //   sourceTrusted      = 来源层（evidence.js authorInputTrustFor）判定「文本来自宿主原生作者输入」。
        // 只有两者同时成立、且输入未被截断，才授予 author 权威与 `author-action` 召回类。
        const semantics = split.authorSemantics ?? authorActionSemantics(split.authorText, { authorAliases, castNames })
        const isAction = semantics.verdict === 'action' && semantics.actionEstablished === true
        const sourceTrusted = trustedAuthorInput(event.id)
        // X2：账本只保存 authorScope 的前 240 字符；后半句可能是否定/限定条件。
        // 无法从账本恢复完整语义时，不得把截断片段当作「已完成的作者行动」注入。
        const recordedChars = Number(event.evidence?.authorChars)
        const inputIncomplete =
          (Number.isFinite(recordedChars) && recordedChars > AUTHOR_SCOPE_CHARS) ||
          (!Number.isFinite(recordedChars) && String(event.authorScope ?? '').length >= AUTHOR_SCOPE_CHARS)
        const truncated = isAction && inputIncomplete
        const verified = isAction && !truncated && sourceTrusted
        const actionAuthority = verified ? 'granted'
          : truncated ? 'denied:input-truncated'
            : !isAction ? `denied:not-action:${semantics.verdict}`
              : 'denied:source-untrusted'
        push({
          id: `${event.id}:author`,
          kind: 'author-action',
          seq: Number(event.seq) || 0,
          storyTime: event.storyTime ?? '',
          label: isAction
            ? (truncated
              ? '作者行动记录（输入被截断，不能作为已执行动作）'
              : (verified ? '作者行动' : '作者行动记录（未经核验）'))
            : (AUTHOR_SEMANTIC_LABELS[semantics.verdict] ?? '作者输入（非已完成行动）'),
          // 只有来源核验过、语义判为已完成行动、且未被截断，才取得 author 权威。
          authority: verified ? 'author' : 'author-input',
          recallClass: isAction ? (truncated ? 'author-action-truncated' : (verified ? 'author-action' : 'author-action-unverified')) : 'author-input',
          subjectKind: 'author',
          certainty: verified ? 'asserted' : 'unverified',
          source: 'author',
          evidenceId: event.id,
          // 来源可信与行动成立权限分离的可审计字段：不改写原始事件、不修改作者输入。
          sourceTrusted,
          actionAuthority,
          actionSemantics: {
            version: semantics.version,
            verdict: semantics.verdict,
            basis: semantics.basis,
            actionEstablished: semantics.actionEstablished,
            judge: semantics.judge,
            semanticAuthority: 'none',
            limitation: semantics.limitation,
            sentenceVerdicts: semantics.sentenceVerdicts,
          },
          ...(inputIncomplete ? { inputIncomplete: true } : {}),
          ...(truncated ? { truncation: 'author-scope-truncated' } : {}),
          ...(verified ? { trustBasis: 'author-input-evidence' } : {}),
          text: split.authorText,
        })
      }
      if (split.npcText !== '') {
        pushText({
          kind: 'event',
          seq: Number(event.seq) || 0,
          storyTime: event.storyTime ?? '',
          label: '经历',
          authority: event.authority,
          recallClass: 'event',
          subjectKind: 'npc',
          certainty: 'asserted',
          source: 'prose',
          evidenceId: event.id,
        }, event.id, split.npcText)
      }
      if (split.playerText !== '') {
        pushText({
          kind: 'event',
          seq: Number(event.seq) || 0,
          storyTime: event.storyTime ?? '',
          label: '玩家行动记录',
          authority: 'prose',
          recallClass: 'player-action',
          subjectKind: 'player',
          certainty: 'prose-record-not-confirmed',
          source: 'prose',
          evidenceId: event.id,
        }, event.id, split.playerText)
      }
      if (split.controlUnconfirmedText !== '') {
        pushText({
          kind: 'event',
          seq: Number(event.seq) || 0,
          storyTime: event.storyTime ?? '',
          label: '行动者未确认',
          authority: 'prose',
          recallClass: 'control-unconfirmed',
          subjectKind: 'unknown',
          certainty: 'control-unconfirmed',
          source: 'prose',
          evidenceId: event.id,
        }, event.id, split.controlUnconfirmedText)
      }
      if (split.uncertainText !== '' || split.summaryFallback !== '') {
        pushText({
          // 没有明确 NPC 主体的片段：单独成文档；若本轮没有明确主体，沿用事件 id 以保持兼容。
          kind: 'event',
          seq: Number(event.seq) || 0,
          storyTime: event.storyTime ?? '',
          label: '片段',
          authority: event.authority,
          recallClass: 'uncertain',
          subjectKind: 'unknown',
          certainty: 'uncertain',
          source: 'prose',
          evidenceId: event.id,
        }, usedIds.size > 0 ? `${event.id}:fragment` : event.id, split.uncertainText !== '' ? split.uncertainText : split.summaryFallback)
      }
      if (split.quarantined.length > 0) {
        quarantined.push({
          eventId: event.id,
          turnId: event.turnId,
          reason: 'author-voice',
          sentences: split.quarantined,
        })
      }
      continue
    }
    const facts = (Array.isArray(event.facts) ? event.facts : [])
      .map(item => (item && typeof item.proposition === 'string' ? item.proposition : ''))
      .filter(Boolean)
    const effects = (Array.isArray(event.knowledgeEffects) ? event.knowledgeEffects : [])
      .map(item => {
        if (!item || typeof item.proposition !== 'string') return ''
        // 只取当前派生认知；过期信念与被 secretFrom 覆盖的来源不通过旧事件复活。
        const fact = (knowledge?.facts ?? []).find(fact => String(fact.proposition).replace(/\s+/g, '') === item.proposition.replace(/\s+/g, ''))
        const known = fact?.knownBy?.find(entry => entry.cardId === item.who && ['witnessed', 'told'].includes(entry.source) && (entry.eventIds ?? [entry.eventId]).includes(event.id))
        if (!known) return ''
        return `${nameOf(item.who)}${known.source === 'witnessed' ? '亲历' : '被告知'}：${fact.proposition}`
      })
      .filter(Boolean)
    const text = [event.summary ?? '', ...facts, ...effects].filter(part => String(part).trim() !== '').join('\n')
    if (text.trim() === '') continue
    docs.push({
      id: event.id,
      kind: 'author',
      seq: Number(event.seq) || 0,
      storyTime: event.storyTime ?? '',
      label: event.kind === 'author' ? '作者事实' : '事件',
      authority: event.authority,
      semanticPropositions: facts,
      text,
    })
  }
  for (const fact of Array.isArray(knowledge && knowledge.facts) ? knowledge.facts : []) {
    if (!fact || typeof fact.proposition !== 'string' || fact.proposition.trim() === '') continue
    const known = Array.isArray(fact.knownBy) ? fact.knownBy.filter(entry => ['witnessed', 'told'].includes(entry.source)).map(entry => `${nameOf(entry.cardId)}（${entry.source === 'witnessed' ? '亲历' : '被告知'}）`) : []
    const unknown = (fact.secretFrom ?? []).map(nameOf)
    const hearing=(fact.heardBy??[]).map(h=>`${nameOf(h.characterId)}听过${h.speakerName}的原话${h.reception==='partial'?'（只听到一部分）':''}`)
    const text = `${fact.proposition}${known.length > 0 ? `（已知：${known.join('、')}）` : ''}${hearing.length?`（听闻：${[...new Set(hearing)].join('、')}）`:''}${unknown.length ? `（作者声明不知情：${unknown.join('、')}）` : ''}`
    docs.push({
      id: fact.id,
      kind: 'fact',
      seq: 0,
      storyTime: '',
      label: '事实',
      authority: fact.truth === 'author' ? 'author' : 'prose',
      text,
      stableId: fact.stableId ?? stableFactId(fact.proposition),
      proposition: fact.proposition,
      semanticPropositions: [fact.proposition],
      // Selection metadata only. Does not create a fact or change its authority.
      sourceEventIds: fact.evidence?.eventIds ?? [],
      trustedFactSourceIds: (fact.evidence?.eventIds ?? []).filter(id => {
        const event=eventById.get(id)
        return event?.authority === 'author' && event.status === 'committed' &&
          ['author-edit','author-confirm'].includes(event.derivation) &&
          event.facts?.some(f => String(f.proposition).replace(/\s+/g,'') === fact.proposition.replace(/\s+/g,''))
      }),
      firstSourceSeq: Math.min(...(fact.evidence?.eventIds ?? []).map(id => Number(eventById.get(id)?.seq) || Infinity),Infinity),
      actorTerms: [...new Set(castNames.flatMap(name=>tokenize(name)))],
    })
  }
  for (const belief of knowledge?.beliefs ?? []) {
    if ((belief.status ?? 'active') !== 'active' || !belief.proposition) continue
    docs.push({
      id: `belief:${belief.key ?? `${belief.characterId}|${belief.eventId}|${belief.proposition}`}`,
      kind: 'belief', label: '主观信念', authority: 'subjective', recallClass: 'belief',
      seq: belief.eventSeq ?? 0, storyTime: belief.storyTime ?? '', source: belief.source,
      beliefKey: belief.key ?? `${belief.characterId}|${belief.eventId}|${belief.proposition}`,
      evidenceId: belief.eventId, subjectKind: 'npc', certainty: 'subjective',
      text: `${nameOf(belief.characterId)}主观认为：${belief.proposition}（可以有误，不是客观事实或亲历证明）`,
    })
  }
  for(const p of knowledge?.perceptions??[]){
    if(p.via!=='heard'||!p.currentAccess)continue
    docs.push({id:`heard:${p.key}`,kind:'heard',label:'听闻原话',authority:'character-perception',recallClass:'heard',subjectKind:'npc',certainty:'reported-not-world',source:'prose',seq:p.eventSeq ?? p.sources.at(-1).eventSeq,perceptionKey:p.key,evidenceId:p.eventId,sourceEventIds:p.eventIds,semanticPropositions:[],text:`${nameOf(p.characterId)}听到${p.speakerName}说：“${p.proposition}”${p.reception==='partial'?'（只听到一部分）':''}（保留原话，不作客观事实证明）`})
  }
  // M6-C：只附加可见性元数据，不改文档文本、不改账本、不删任何历史文档。
  // 过滤发生在 selectMemory / formatMemoryFrame 的「注入帧」层。
  attachSecretVisibility(docs, knowledge, { cast })
  return { docs, quarantined, ...(textDiagnostics.length > 0 ? { textDiagnostics } : {}) }
}

/** 兼容旧调用：只要文档数组；诊断请用 buildMemoryIndex。 */
export function buildMemoryDocs(input = {}) {
  return buildMemoryIndex(input).docs
}

function normalizeForCompare(text) {
  return String(text ?? '').replace(/\s+/g, '').toLowerCase()
}

function tokenOverlap(a, b) {
  const left = new Set(tokenize(a))
  const right = new Set(tokenize(b))
  if (left.size === 0 || right.size === 0) return 0
  let shared = 0
  for (const term of left) if (right.has(term)) shared += 1
  return shared / Math.min(left.size, right.size)
}

/**
 * 近似重复判定。
 * 短文本（词数很少）不按相似度判重：这类文本共用几个词就会算出 1.0 的相似度，
 * 会把"同一场景里的两条不同记录"误杀成重复。短文本只在完全相同去重。
 */
function isNearDuplicate(a, b) {
  const leftText = normalizeForCompare(a)
  const rightText = normalizeForCompare(b)
  if (leftText === rightText) return true
  // P1-4：两条事件若共享较长的事实性开头、只在尾部补了一句不同描述（重复生成/重复记录），
  // 也视为近似重复；长度比约束避免拿一个很短片段去吞掉长事件。红绳/蓝绳等实体差异发生在
  // 开头附近，不会被误合并。
  const shorter = Math.min(leftText.length, rightText.length)
  const longer = Math.max(leftText.length, rightText.length)
  if (shorter >= 48 && shorter / longer >= 0.5) {
    let shared = 0
    while (shared < shorter && leftText[shared] === rightText[shared]) shared += 1
    if (shared >= 24) return true
  }
  const left = new Set(tokenize(a))
  const right = new Set(tokenize(b))
  if (Math.min(left.size, right.size) < 8) return false
  return tokenOverlap(a, b) > 0.8
}

/**
 * P1-4：长事件分块候选按事件限流。一个被切成多块的长事件最多贡献两条候选，避免其
 * 分块占满 16 条候选池、把其他事件挤出可比较范围；最终 hits 仍由预算/去重统一裁决。
 * 只限制带 chunk 元数据的正文分块：同一事件的 belief/heard 等认知文档各有独立语义，
 * 不能被分块名额误吞（m6b G 回归）。
 */
function capCandidatesPerEvent(hits, perEvent = 2) {
  const counts = new Map()
  const result = []
  for (const hit of hits) {
    if (!hit.doc.chunk) { result.push(hit); continue }
    const key = String(hit.doc.evidenceId ?? hit.doc.id)
    const seen = counts.get(key) ?? 0
    if (seen >= perEvent) continue
    counts.set(key, seen + 1)
    result.push(hit)
  }
  return result
}

function itemLine(hit) {
  const meta = [hit.doc.label, hit.doc.id]
  if (hit.doc.storyTime) meta.push(hit.doc.storyTime)
  const head = String(hit.doc.text ?? '').split('\n')[0].slice(0, 120)
  return `- [${meta.join(' · ')}] ${head}`
}

// Reuse one proposition-only lexical index per immutable source index. It is a
// disposable search view of the same active ledger, not another fact store.
const factIndexes = new WeakMap()
function planEvidence(index, query, eligible, { limit, excludeIds, displayedFactIds, excludeTexts }) {
  const clauses = query.split(/[。！？!?；;\n]+/u).map(s=>s.trim()).filter(Boolean)
  const bounded = clauses.slice(0,8)
  const shown = new Set(displayedFactIds), recent = new Set(excludeIds.map(String))
  const duplicateState = doc => excludeTexts.some(e => {
    const text=typeof e==='string'?e:e?.text
    const normalized = normalizeForCompare(text)
    const content = e?.reason === 'duplicate-world-context' ? normalized.replace(/^·[^：:]+[：:]/u, '') : normalized
    return content.length >= 6 && normalizeForCompare(doc.text).includes(content)
  })
  let facts = factIndexes.get(index)
  if (!facts) {
    facts = new MemoryIndex(index.docs.filter(d => d.kind==='fact' && d.authority==='author' && d.trustedFactSourceIds?.length).map(d=>({id:d.id,label:'',text:d.proposition,original:d})))
    factIndexes.set(index,facts)
  }
  const byId=new Map(eligible.map(hit=>[hit.doc.id,hit])), nominated=[], diagnostics=[], contextAnchors=new Map()
  const maxFacts=limit
  for (const [i,clause] of bounded.entries()) {
    const ranked=facts.rank(clause)
    const floor=ranked.length?Math.max(.01,ranked[0].score*.25):Infinity
    const candidates=ranked.filter(r=>r.score>=floor)
    const alreadyShown=candidates.filter(r=>shown.has(r.doc.id)).map(r=>r.doc.id)
    if(candidates[0] && shown.has(candidates[0].doc.id) && byId.has(candidates[0].doc.id))contextAnchors.set(candidates[0].doc.id,{...byId.get(candidates[0].doc.id),queryClause:clause})
    const chosen=candidates.find(r=>!shown.has(r.doc.id)&&byId.has(r.doc.id)&&!recent.has(String(r.doc.id))&&!duplicateState(r.doc.original))
    diagnostics.push({clause:i,text:clause,cognitionFactIds:alreadyShown,nominatedFactId:chosen?.doc.id??null,propositionScore:chosen?Number(chosen.score.toFixed(3)):null})
    if (chosen && nominated.length<maxFacts && !nominated.some(r=>r.doc.id===chosen.doc.id)) {nominated.push({...byId.get(chosen.doc.id),selectionBasis:'clause-author-fact'});contextAnchors.set(chosen.doc.id,{...byId.get(chosen.doc.id),queryClause:clause})}
  }
  // Keep one related later-recorded NPC account available alongside historical
  // facts. This does NOT infer transfers, current holders, truth or supersession.
  const related=[]
  for (const anchor of contextAnchors.values()) {
    if(related.length>=(limit?Math.max(1,limit-nominated.length):0))break
    const clauseTerms=new Set(tokenize(anchor.queryClause)),actors=new Set(anchor.doc.actorTerms)
    const topic=[...new Set(tokenize(anchor.doc.proposition).filter(t=>clauseTerms.has(t)&&!actors.has(t)))]
    if(!topic.length)continue
    const records=index.rank(topic.join(' '))
    const reference=records.find(h=>h.doc.id===anchor.doc.id)?.score??Infinity
    const match=records.filter(h=>h.score>=Math.max(.01,reference*.25) && byId.has(h.doc.id) &&
      h.doc.kind==='event' && h.doc.subjectKind==='npc' && Number(h.doc.seq)>anchor.doc.firstSourceSeq &&
      !duplicateState(h.doc)).sort((a,b)=>(b.doc.seq-a.doc.seq)||(b.score-a.score))[0]
    if (match && !recent.has(String(match.doc.id)) && !related.some(h=>h.doc.id===match.doc.id)) related.push({...byId.get(match.doc.id),selectionBasis:'related-record',pairedFactId:anchor.doc.id})
  }
  // Reserve a record slot only when a relevant record actually exists. Four
  // requested facts may use all four slots when there is no such context.
  if(limit>1 && related.length && nominated.length===limit){
    const paired=new Set(related.map(h=>h.pairedFactId))
    let at=nominated.findLastIndex(h=>!paired.has(h.doc.id))
    if(at<0)at=nominated.length-1
    nominated.splice(at,1)
  }
  const raw = capCandidatesPerEvent(eligible, 2).slice(0,Math.max(limit*4,12))
  const unique=new Map()
  const availableRelated=related.filter(h=>shown.has(h.pairedFactId)||nominated.some(f=>f.doc.id===h.pairedFactId))
  for (const hit of [...nominated,...availableRelated.slice(0,Math.max(0,limit-nominated.length)),...raw]) if(!unique.has(hit.doc.id))unique.set(hit.doc.id,hit)
  return {candidates:[...unique.values()],diagnostics,omittedClauses:Math.max(0,clauses.length-bounded.length)}
}

/**
 * 在预算内挑选记忆条目，并为被丢弃的条目记录原因。
 *
 * @returns {{
 *   hits: {id: string, kind: string, label: string, score: number, text: string}[],
 *   excluded: {id: string, label: string, reason: string, detail?: string}[],
 *   usedChars: number, budgetChars: number
 * }}
 */
export function selectMemory(index, query, {
  budgetChars = MEMORY_BUDGET_CHARS,
  limit = MEMORY_LIMIT,
  excludeTexts = [],
  excludeIds = [],
  displayedFactIds = [],
  displayedBeliefKeys = [],
  displayedPerceptionKeys = [],
  // M6-C：可选的本帧可见性上下文（由 service.memoryView 传入）。
  // 不传时完全不参与过滤，保证既有调用方行为逐字不变。
  visibility = null,
} = {}) {
  budgetChars = Number.isFinite(budgetChars) ? Math.max(0, Math.floor(budgetChars)) : 0
  limit = Number.isFinite(limit) ? Math.max(0,Math.floor(limit)) : 0
  const visibilityContext = visibility?.audience ? visibility : null
  const idleSummary = visibilityContext ? {
    version: visibilityContext.version ?? MEMORY_VISIBILITY_VERSION,
    determinate: Boolean(visibilityContext.audience.determinate),
    reason: visibilityContext.audience.reason ?? null,
    viewpointCardId: visibilityContext.audience.viewpointCardId ?? null,
    presentCardIds: [...(visibilityContext.audience.presentCardIds ?? [])],
    scoped: 0, redacted: 0, undetermined: 0,
  } : null
  // 证据关联无法可靠判定时只保留 undetermined 诊断，绝不猜绑事实。
  const bindingDiagnostics = (Array.isArray(index.docs) ? index.docs : []).flatMap(doc =>
    (doc.bindingUndetermined ?? []).map(item => ({ docId: doc.id, ...item })))
  // R2：仅凭过于宽泛的 watch 词项建立的绑定只作可审计诊断，不静默提升为精确授权证据。
  const ambiguityDiagnostics = (Array.isArray(index.docs) ? index.docs : []).flatMap(doc =>
    (Array.isArray(doc.factBindings) ? doc.factBindings : [])
      .filter(item => item?.ambiguous)
      .map(item => ({
        docId: doc.id, stableId: item.stableId ?? null, factId: item.factId ?? null,
        term: item.ambiguousTerm ?? item.term ?? null, reason: item.ambiguity ?? null,
      })))
  const evidence = bindingDiagnostics.length > 0 || ambiguityDiagnostics.length > 0
    ? {
        ...(bindingDiagnostics.length > 0 ? { undetermined: bindingDiagnostics } : {}),
        ...(ambiguityDiagnostics.length > 0 ? { ambiguous: ambiguityDiagnostics } : {}),
        meaning: bindingDiagnostics.length > 0
          ? 'fragment-or-audit-reference-could-not-be-bound-to-fact'
          : 'watch-term-is-too-broad-to-authorize-alone',
      }
    : null
  const emptyResult = () => ({ hits: [], excluded: [], usedChars: 0, budgetChars, ...(idleSummary ? { visibility: idleSummary } : {}), ...(evidence ? { evidence } : {}) })
  if (typeof query !== 'string' || query.trim() === '') return emptyResult()
  const ranked = index.rank(query)
  if (ranked.length === 0) return emptyResult()
  // 无明确主体的片段只做诊断，不占用候选名额/预算，避免把合法记忆挤出。
  const uncertainRanked = ranked.filter(hit => (hit.doc.recallClass ?? 'event') === 'uncertain')
  const authorInputRanked = ranked.filter(hit => (hit.doc.recallClass ?? 'event') === 'author-input')
  const unverifiedAuthorRanked = ranked.filter(hit => (hit.doc.recallClass ?? 'event') === 'author-action-unverified')
  const truncatedAuthorRanked = ranked.filter(hit => (hit.doc.recallClass ?? 'event') === 'author-action-truncated')
  const playerRanked = ranked.filter(hit => (hit.doc.recallClass ?? 'event') === 'player-action')
  // M6-C：秘密可见性裁决。redact 的条目在预筛阶段移除（与既有 excluded 机制一致，
  // 不占候选名额/预算/去重槽位）；scope 的条目保留，但在帧里带显式限知契约。
  const verdictOf = new Map()
  let redactedCount = 0
  let scopedCount = 0
  let undeterminedCount = 0
  if (visibilityContext) {
    for (const hit of ranked) {
      const verdict = classifyMemoryVisibility(hit.doc, visibilityContext.audience, visibilityContext.cast ?? [])
      if (verdict.verdict === 'show') continue
      verdictOf.set(hit.doc.id, verdict)
      // 撤回 lifecycle 的条目单独记原因，不冒充"因视角未展开"的限知旧事。
      if (verdict.verdict === 'redact' && hit.doc.lifecycle?.status !== 'source-retracted') redactedCount += 1
      else if (verdict.verdict === 'scope') scopedCount += 1
      else if (verdict.verdict === 'undetermined' && hit.doc.lifecycle?.status !== 'source-retracted') undeterminedCount += 1
    }
  }
  const visibilitySummary = visibilityContext ? {
    version: visibilityContext.version ?? MEMORY_VISIBILITY_VERSION,
    determinate: Boolean(visibilityContext.audience.determinate),
    reason: visibilityContext.audience.reason ?? null,
    viewpointCardId: visibilityContext.audience.viewpointCardId ?? null,
    presentCardIds: [...(visibilityContext.audience.presentCardIds ?? [])],
    scoped: scopedCount,
    redacted: redactedCount,
    undetermined: undeterminedCount,
  } : null
  // 撤回事实的旧正文：保留为历史证据，但不再作为当前世界事实进入可注入候选。
  const retiredRanked = ranked.filter(hit => hit.doc.lifecycle?.status === 'source-retracted')
  const redactedRanked = ranked.filter(hit => hit.doc.lifecycle?.status !== 'source-retracted' && verdictOf.get(hit.doc.id)?.verdict === 'redact')
  // 可见性未决（改写部分重合、审计引用未决等）：不得进入共享帧，也不得靠占位
  // 把其他合法记忆挤出预算；在 excluded 中保留可审计原因。
  const undeterminedRanked = ranked.filter(hit => hit.doc.lifecycle?.status !== 'source-retracted' && verdictOf.get(hit.doc.id)?.verdict === 'undetermined')
  // 作者输入是来源，不是已成立事实：保留在诊断中，不注入、不占候选/预算。
  // M6-G：排除原因保持原值以兼容既有回归；额外附上语义判定，便于审计「为什么不是行动」。
  const semanticDetail = hit => ({
    ...(hit.doc.actionSemantics?.verdict ? { semanticVerdict: hit.doc.actionSemantics.verdict } : {}),
    ...(hit.doc.actionAuthority ? { actionAuthority: hit.doc.actionAuthority } : {}),
  })
  const eligible = ranked.filter(hit =>
    hit.doc.lifecycle?.status !== 'source-retracted' &&
    !['uncertain', 'author-input', 'author-action-unverified', 'author-action-truncated', 'player-action'].includes(hit.doc.recallClass ?? 'event') &&
    verdictOf.get(hit.doc.id)?.verdict !== 'redact' &&
    verdictOf.get(hit.doc.id)?.verdict !== 'undetermined')
  const excludedPrefilter = [
    ...uncertainRanked.map(hit => ({ id: hit.doc.id, label: hit.doc.label, reason: 'unverified-subject' })),
    ...authorInputRanked.map(hit => ({ id: hit.doc.id, label: hit.doc.label, reason: 'author-input-not-fact', ...semanticDetail(hit) })),
    ...unverifiedAuthorRanked.map(hit => ({ id: hit.doc.id, label: hit.doc.label, reason: 'unverified-author-input', ...semanticDetail(hit) })),
    ...truncatedAuthorRanked.map(hit => ({ id: hit.doc.id, label: hit.doc.label, reason: 'truncated-author-input', ...semanticDetail(hit) })),
    ...playerRanked.map(hit => ({ id: hit.doc.id, label: hit.doc.label, reason: 'unverified-player-action' })),
    ...retiredRanked.map(hit => ({ id: hit.doc.id, label: hit.doc.label, reason: 'source-retracted-current-authority', detail: hit.doc.lifecycle?.factId ?? null })),
    ...redactedRanked.map(hit => ({ id: hit.doc.id, label: hit.doc.label, reason: 'secret-redacted-for-viewpoint', detail: verdictOf.get(hit.doc.id)?.reason ?? null })),
    ...undeterminedRanked.map(hit => ({ id: hit.doc.id, label: hit.doc.label, reason: 'visibility-undetermined', detail: verdictOf.get(hit.doc.id)?.reason ?? null })),
  ]
  if (eligible.length === 0) {
    return { hits: [], excluded: excludedPrefilter, usedChars: 0, budgetChars, ...(visibilitySummary ? { visibility: visibilitySummary } : {}), ...(evidence ? { evidence } : {}) }
  }
  const threshold = Math.max(0.01, eligible[0].score * 0.25)
  const plan = planEvidence(index,query,eligible,{limit,excludeIds,displayedFactIds,excludeTexts})
  const candidates = plan.candidates
  const hits = []
  const excluded = [...excludedPrefilter]
  let usedChars = 0
  const excludeSet = excludeTexts.map(item => {
    if (typeof item === 'string') return { text: item, reason: 'duplicate-cognition' }
    if (item && typeof item.text === 'string') return { text: item.text, reason: item.reason || 'duplicate-cognition' }
    return null
  }).filter(item => item && item.text.trim() !== '')
  const excludedIdSet = new Set(excludeIds.map(String))
  const factSet = new Set(displayedFactIds)
  const beliefSet = new Set(displayedBeliefKeys)
  const perceptionSet=new Set(displayedPerceptionKeys)

  for (const candidate of candidates) {
    const line = itemLine(candidate)
    const text = candidate.doc.text ?? ''
    const entry = {
      id: candidate.doc.id,
      kind: candidate.doc.kind,
      label: candidate.doc.label,
      authority: candidate.doc.authority ?? 'unknown',
      recallClass: candidate.doc.recallClass ?? 'event',
      subjectKind: candidate.doc.subjectKind ?? 'unknown',
      certainty: candidate.doc.certainty ?? 'asserted',
      source: candidate.doc.source ?? 'prose',
      evidenceId: candidate.doc.evidenceId ?? candidate.doc.id,
      semanticPropositions: candidate.doc.semanticPropositions ?? [],
      selectionBasis: candidate.selectionBasis ?? 'bm25',
      pairedFactId: candidate.pairedFactId ?? null,
      sourceEventIds: candidate.doc.sourceEventIds ?? [],
      trustedFactSourceIds: candidate.doc.trustedFactSourceIds ?? [],
      // M6-G：命中条目携带语义/来源分离的诊断字段；不改变召回筛选逻辑。
      ...(candidate.doc.actionSemantics?.verdict ? { semanticVerdict: candidate.doc.actionSemantics.verdict } : {}),
      ...(candidate.doc.actionAuthority ? { actionAuthority: candidate.doc.actionAuthority } : {}),
      ...(candidate.doc.sourceTrusted !== undefined ? { sourceTrusted: candidate.doc.sourceTrusted } : {}),
      ...(candidate.doc.perceptionKey?{perceptionKey:candidate.doc.perceptionKey}:{}),
      ...(candidate.doc.lifecycle ? { lifecycle: candidate.doc.lifecycle } : {}),
      ...(candidate.doc.factBindings ? { factBindings: candidate.doc.factBindings } : {}),
      ...(candidate.doc.auditUndetermined?.length ? { auditUndetermined: candidate.doc.auditUndetermined } : {}),
      ...(verdictOf.get(candidate.doc.id)?.verdict === 'scope'
        ? { visibilityVerdict: verdictOf.get(candidate.doc.id) } : {}),
      score: Number(candidate.score.toFixed(3)),
      line,
      text,
    }
    if (!candidate.selectionBasis && candidate.score < threshold) {
      excluded.push({ id: entry.id, label: entry.label, reason: 'below-threshold', detail: `score ${candidate.score.toFixed(3)} < ${threshold.toFixed(3)}` })
      continue
    }
    if (excludedIdSet.has(String(entry.id))) {
      excluded.push({ id: entry.id, label: entry.label, reason: 'recent-history' })
      continue
    }
    // 只对实际展示过的完整事实/信念文档去重；含额外正文或摘要的事件不因子串命中被整段丢弃。
    if ((candidate.doc.kind === 'fact' && factSet.has(candidate.doc.id)) ||
        (candidate.doc.kind === 'belief' && beliefSet.has(candidate.doc.beliefKey)) ||
        (candidate.doc.kind === 'heard'&&perceptionSet.has(candidate.doc.perceptionKey))) {
      excluded.push({ id: entry.id, label: entry.label, reason: 'duplicate-cognition' })
      continue
    }
    // 已经在认知帧里出现过的命题，不再重复注入。
    const normalizedText = normalizeForCompare(text)
    const duplicateSource = excludeSet.find(existing => {
      const proposition = normalizeForCompare(existing.text)
      // 太短的命题/状态行（如"伞"）不用于去重，否则会误排除所有包含该词的历史事件。
      // 世界资料的 brief 行有「· 地点：」前缀，记忆只登记正文；比较时去掉该展示前缀。
      const content = existing.reason === 'duplicate-world-context' ? proposition.replace(/^·[^：:]+[：:]/u, '') : proposition
      return content.length >= 6 && normalizedText.includes(content)
    })
    if (duplicateSource) {
      excluded.push({ id: entry.id, label: entry.label, reason: duplicateSource.reason })
      continue
    }
    const propositions = JSON.stringify(entry.semanticPropositions.map(item => String(item).replace(/\s+/g, '')).sort())
    if (hits.some(hit => hit.kind === entry.kind && !['belief','heard'].includes(hit.kind) &&
      JSON.stringify(hit.semanticPropositions.map(item => String(item).replace(/\s+/g, '')).sort()) === propositions && isNearDuplicate(hit.text, text))) {
      excluded.push({ id: entry.id, label: entry.label, reason: 'duplicate-selected' })
      continue
    }
    if (hits.length >= limit) {
      excluded.push({ id: entry.id, label: entry.label, reason: 'limit' })
      continue
    }
    // M6-C：预算计算必须包含帧级限知契约行，否则 usedChars 与实际帧长不一致。
    const renderedChars = formatMemoryFrame({ hits: [...hits, entry], ...(visibilitySummary ? { visibility: visibilitySummary } : {}) }).length
    if (renderedChars > budgetChars) {
      excluded.push({ id: entry.id, label: entry.label, reason: 'budget', requiredChars: renderedChars, budgetChars })
      continue
    }
    usedChars = renderedChars
    hits.push(entry)
  }
  const examinedIds=new Set(candidates.map(hit=>hit.doc.id))
  const unexaminedDocs=eligible.filter(hit=>!examinedIds.has(hit.doc.id))
  const unexamined = unexaminedDocs.length
  if (unexamined > 0) {
    excluded.push({ id: 'other-candidates', label: '其它候选', reason: 'candidate-cap', ids: unexaminedDocs.map(hit => hit.doc.id), detail: `${unexamined} 条低排名候选未逐条展开` })
  }
  return { hits, excluded, usedChars, budgetChars, ...(visibilitySummary ? { visibility: visibilitySummary } : {}), ...(evidence ? { evidence } : {}), selection: {
    version:MEMORY_SELECTION_VERSION,rawBm25Ids:ranked.slice(0,Math.max(limit*4,12)).map(h=>h.doc.id),
    eligibleBm25Ids:eligible.slice(0,Math.max(limit*4,12)).map(h=>h.doc.id),
    clauses:plan.diagnostics.map(d=>({...d,selectedFactIds:hits.filter(h=>h.kind==='fact'&&(h.id===d.nominatedFactId)).map(h=>h.id),nominatedExclusion:excluded.find(e=>e.id===d.nominatedFactId||e.ids?.includes(d.nominatedFactId))?.reason??null})),
    omittedClauses:plan.omittedClauses,meaning:'lexical-evidence-coverage-not-question-answering-or-current-state',
  } }
}

/**
 * M6-G：历史交流的准确措辞。生产 `selectMemory` 不把 `author-input` 注入帧，
 * 但工作台/诊断若显式渲染这类条目，也必须使用准确标签，绝不写成「你曾做过」。
 */
const AUTHOR_COMMUNICATION_PREFIX = {
  request: '[作者请求·非行动] 你曾要求：',
  question: '[作者提问·非行动] 你曾问过：',
  intent: '[作者意图/假设·非行动] 你曾设想：',
  negation: '[作者否定/撤销·非行动] 你曾否认：',
  quoted: '[引用/转述·非行动] 你曾写道：',
  ooc: '[OOC/旁白·非行动] 你曾写道：',
  'npc-subject': '[第三人称记录·非行动] 你曾提到：',
  speech: '[作者发言·非行动] 你曾说过：',
  indeterminate: '[语义未确定·非行动] 你曾说过：',
  empty: '[作者输入·空]',
}

/**
 * 记忆帧。措辞刻意保持"历史依据"的语气：不给人物派活、不列待办。
 */
export function formatMemoryFrame(result) {
  if (!result || !Array.isArray(result.hits) || result.hits.length === 0) return ''
  // 记忆是"叙述者知道的旧事"，不是某个人物的完整记忆：
  // 不给人物分配全知视角，也不把所有人物的认知统一成"你记得"。
  // 来源标签按真实 authority/recallClass 生成；prose 不能被写成 author。
  const lines = ['【旧事（叙述中可自然带到；人物只按各自认知，不要让他们说出不知道的事）】']
  // M6-C：限知契约只在帧头写一次，避免每条命中重复占用预算。
  // 这是**单叙述者的上下文约束**，不是各 NPC 物理隔离；措辞必须如实说明。
  const v = result.visibility
  if (v && (v.scoped > 0 || v.redacted > 0)) {
    const scopedHits = result.hits.filter(hit => hit.visibilityVerdict?.verdict === 'scope')
    const hidden = v.redacted > 0 ? `另有 ${v.redacted} 条限知旧事因当前视角未在本帧展开；` : ''
    // M8-I：不同秘密的知情名单可能不同。分别取并集会拼出
    // 「仅 X 可知；X 不知情」这种自相矛盾的全局声明（M8-H §4 实测）。
    // 只有全部 scope 命中的名单完全一致时，才允许给统一名单；
    // 任一不同就退回不点名的保守兜底，不让帧头替逐条权限数据下结论。
    // 没有任何 scope 命中时同样不能对「谁知情」下任何断言（D7：不得凭空声称）。
    const aggregate = aggregateScopeVerdicts(scopedHits.map(hit => hit.visibilityVerdict))
    const contract = scopedHits.length === 0 || !aggregate.uniform
      ? `${scopedHits.length === 0 ? '' : VISIBILITY_MIXED_SCOPE_PREFIX}${VISIBILITY_FALLBACK_NOTE}`
      : visibilityScopeNote(aggregate.verdict)
    // 兜底文案自带句号，帧行统一补一个终止符：先去掉已有的，避免「。。」。
    lines.push(`【限知·单叙述者上下文约束（非物理隔离）】${hidden}${contract.replace(/。+$/u, '')}。`)
  }
  for (const hit of result.hits) {
    const text = String(hit.text ?? '').trim()
    if (text === '') continue
    const authority = hit.authority ?? 'unknown'
    const recallClass = hit.recallClass ?? 'event'
    const scoped = hit.visibilityVerdict?.verdict === 'scope'
    ? (hit.visibilityVerdict.reason === 'subjective-belief-not-fact' ? '｜[限知·主观信念非事实]' : '｜[限知]')
    : ''
    // 撤回事实的旧正文仅保留历史价值，标签必须明确它不再具有当前事实权威。
    if (hit.lifecycle?.status === 'source-retracted') lines.push(`- [旧对白·所指事实已撤回（仅历史记录，不再具当前事实权威）] ${text}${scoped}`)
    else if (recallClass === 'author-action') lines.push(`- [已核验作者行动] 你曾做过：${text}${scoped}`)
    else if (recallClass === 'author-input') lines.push(`- ${AUTHOR_COMMUNICATION_PREFIX[hit.semanticVerdict] ?? '[作者输入] 你曾提过：'}${text}${scoped}`)
    else if (recallClass === 'author-action-unverified') lines.push(`- [未经核验的作者行动] ${text}${scoped}`)
    else if (recallClass === 'player-action') lines.push(`- [正文记录·玩家行动（未经作者确认）] ${text}${scoped}`)
    else if (recallClass === 'control-unconfirmed') lines.push(`- [正文记录·行动者未确认] ${text}${scoped}`)
    else if (recallClass === 'uncertain') lines.push(`- [片段·未确认] 你隐约记得一些片段：${text}${scoped}`)
    else if (recallClass === 'belief') lines.push(`- [主观信念] ${text}${scoped}`)
    else if (recallClass === 'heard') lines.push(`- [听闻] ${text}${scoped}`)
    else if (authority === 'author') lines.push(`- [作者确认] ${text}${scoped}`)
    else lines.push(`- [正文记录] ${text}${scoped}`)
  }
  return lines.length > 1 ? lines.join('\n') : ''
}

// ── 相关历史叙事证据（v1.1.0 统一核心推演） ──────────────────────────────────
// 检索命中只表示「本故事此前交付正文里出现过这段原文」，不认证其为客观事实，
// 不进入 knowledge.facts / cognition，也不替代作者确认的结构化权威字段。
/** 默认预算：与记忆 900/4 独立，避免历史叙事证据挤掉既有记忆召回。 */
export const NARRATIVE_FACT_BUDGET_CHARS = 800
export const NARRATIVE_FACT_LIMIT = 4
export const NARRATIVE_FACT_SELECTION_VERSION = 'narrative-evidence/1'

function namesForNarrative(card, playerCardId) {
  const name = String(card?.name ?? '')
  const aliases = name === '' ? [] : (() => {
    const out = [name]
    for (let start = 1; start <= name.length - 2; start += 1) out.push(name.slice(start))
    return out
  })()
  return card?.id === playerCardId ? aliases : []
}

/**
 * 从已入账且仍有效的 `turn` 原文证据构建「相关历史叙事证据」索引。
 * 保留原文、事件来源（eventId/seq/turnId）、时序（storyTime/location）与来源属性
 * （prose 证据、含引语标记），绝不把传闻/意愿/误认升级为客观事实。
 */
export function buildNarrativeFactDocs({ events = [], cast = [], authorAliases = [], playerCardId = null, nativeEvents = [], knowledge = null } = {}) {
  const docs = []
  const diagnostics = []
  const castNames = cast.flatMap(card => {
    const name = String(card?.name ?? '')
    if (name === '') return []
    const aliases = [name]
    for (let start = 1; start <= name.length - 2; start += 1) aliases.push(name.slice(start))
    return aliases
  })
  const playerNames = playerCardId ? namesForNarrative(cast.find(card => card.id === playerCardId), playerCardId) : []
  const playerKnown = playerNames.length > 0
  for (const event of events) {
    if (event?.kind !== 'turn' || event.authority !== 'prose' || event.status !== 'committed') continue
    const resolved = resolveEventText(event, { nativeEvents })
    if (!resolved.verified || resolved.tier === 'excerpt-only') {
      diagnostics.push({ eventId: event.id, code: 'narrative-full-text-unavailable', reason: resolved.reason })
      continue
    }
    const sentences = []
    const state = { subject: null, lastNpc: castNames.length === 1 ? castNames[0] : undefined, lastSentence: '' }
    for (const sentence of splitSentences(resolved.text)) {
      const kind = classifySentence(sentence, authorAliases, castNames, state, { playerNames, playerKnown })
      state.lastSentence = stripQuoted(sentence).trim()
      // 排除疑似作者口吻越界句与玩家/作者角色已给动作句；其余叙述句（含 NPC 主体、
      // 行动者未确认、无主体环境句）按原文留作叙事证据，不改写、不抽取命题。
      if (kind === 'author' || kind === 'player') continue
      sentences.push(sentence)
    }
    if (sentences.length === 0) continue
    const evidenceText = sentences.join('')
    const hasQuotedSpeech = locateQuotes(evidenceText).quotes.length > 0
    const chunks = splitTextChunks(evidenceText)
    chunks.forEach((chunk, index) => {
      docs.push({
        id: index === 0 ? `${event.id}:wf` : `${event.id}:wf:part:${index + 1}`,
        kind: 'narrative-fact',
        recallClass: 'narrative-fact',
        subjectKind: 'narrative-prose',
        certainty: 'historical-narrative-evidence-not-certified-fact',
        authority: 'prose',
        semanticAuthority: 'historical-narrative-evidence-not-certified-fact',
        source: 'prose',
        evidenceId: event.id,
        seq: Number(event.seq) || 0,
        turnId: event.turnId ?? null,
        storyTime: event.storyTime ?? '',
        location: event.location ?? '',
        sourceTier: resolved.tier,
        textHash: resolved.textHash,
        hasQuotedSpeech,
        text: chunk,
      })
    })
  }
  // 与结构化记忆共用同一份秘密/撤回/未决绑定判定；叙事原文同样只是注入帧，
  // 不删除历史证据，但不得绕过 M6-C 的视角可见性。纯函数调用方不传 knowledge 时保持旧行为。
  attachSecretVisibility(docs, knowledge, { cast })
  return { docs, diagnostics }
}

/**
 * 按当前处境词（作者输入 + 当前地点/激活地名）做 BM25 检索，返回有来源、
 * 有时序、有预算上限的历史叙事证据原文；不写入任何权威状态或人物知识。
 */
export function selectNarrativeFacts(index, query, {
  budgetChars = NARRATIVE_FACT_BUDGET_CHARS,
  limit = NARRATIVE_FACT_LIMIT,
  excludeTexts = [],
  excludeEventIds = [],
  // 与 selectMemory 共用 audience 契约；未传时保持纯词法检索的旧调用行为。
  visibility = null,
} = {}) {
  const visibilityContext = visibility?.audience ? visibility : null
  const visibilitySummary = visibilityContext ? {
    version: visibilityContext.version ?? MEMORY_VISIBILITY_VERSION,
    determinate: Boolean(visibilityContext.audience.determinate),
    reason: visibilityContext.audience.reason ?? null,
    viewpointCardId: visibilityContext.audience.viewpointCardId ?? null,
    presentCardIds: [...(visibilityContext.audience.presentCardIds ?? [])],
    scoped: 0, redacted: 0, undetermined: 0,
  } : null
  const empty = () => ({ hits: [], usedChars: 0, budgetChars, excluded: [], ...(visibilitySummary ? { visibility: visibilitySummary } : {}) })
  if (!index || typeof query !== 'string' || query.trim() === '') return empty()
  const ranked = index.rank(query).filter(hit => hit.doc?.recallClass === 'narrative-fact')
  if (ranked.length === 0) return empty()
  const excludedSet = new Set(excludeEventIds.map(String))
  const excludeTextList = excludeTexts.filter(text => typeof text === 'string' && text.trim().length >= 12)
  const threshold = Math.max(0.01, ranked[0].score * 0.2)
  const hits = []
  const excluded = []
  let usedChars = 0
  for (const hit of ranked) {
    if (hit.score < threshold) break
    const doc = hit.doc
    if (doc.lifecycle?.status === 'source-retracted') {
      excluded.push({ id: doc.id, evidenceId: doc.evidenceId, reason: 'source-retracted-current-authority' })
      continue
    }
    // 叙事证据是额外召回，不承担展示受限知识或主观信念的职责。对本帧不是
    // 明确 `show` 的文档一律不注入：scope 即使视角知情也可由结构化记忆帧
    // 带限知契约提供，避免原始全文绕过逐绑定裁剪。
    if (visibilityContext) {
      const verdict = classifyMemoryVisibility(doc, visibilityContext.audience, visibilityContext.cast ?? [])
      if (verdict.verdict !== 'show') {
        if (verdict.verdict === 'redact') visibilitySummary.redacted += 1
        else if (verdict.verdict === 'scope') visibilitySummary.scoped += 1
        else visibilitySummary.undetermined += 1
        excluded.push({
          id: doc.id, evidenceId: doc.evidenceId,
          reason: verdict.verdict === 'redact'
            ? 'secret-redacted-for-viewpoint'
            : (verdict.verdict === 'undetermined' ? 'visibility-undetermined' : 'restricted-knowledge-not-injected'),
          detail: verdict.reason,
        })
        continue
      }
    }
    if (excludedSet.has(String(doc.evidenceId))) {
      excluded.push({ id: doc.id, evidenceId: doc.evidenceId, reason: 'recent-visible-event' })
      continue
    }
    const text = String(doc.text ?? '')
    if (excludeTextList.some(line => text.includes(line))) {
      excluded.push({ id: doc.id, evidenceId: doc.evidenceId, reason: 'duplicate-current-context' })
      continue
    }
    if (hits.length >= limit || usedChars + text.length > budgetChars) {
      excluded.push({ id: doc.id, evidenceId: doc.evidenceId, reason: 'budget-overflow' })
      continue
    }
    hits.push(doc)
    usedChars += text.length
  }
  return { hits, usedChars, budgetChars, excluded, ...(visibilitySummary ? { visibility: visibilitySummary } : {}) }
}

export function formatNarrativeFactFrame(result) {
  if (!result || !Array.isArray(result.hits) || result.hits.length === 0) return ''
  const lines = [
    '【相关历史叙事证据（原文摘录；非认证客观事实）】',
    '（按当前处境词法检索自本故事已交付正文；保留原文、事件来源与时序；其中可能含人物言语、意愿、传闻、误认或已被覆盖的历史状态，须按事实层次与作者最新明示区分，不自动升级为客观事实或人物知识。）',
  ]
  for (const hit of result.hits) {
    const tags = [hit.evidenceId, hit.hasQuotedSpeech ? '含引语' : '', hit.storyTime ? `时间 ${hit.storyTime}` : '', hit.location ? `地点 ${hit.location}` : '']
      .filter(Boolean).join('｜')
    lines.push(`- [${tags}] ${String(hit.text ?? '').trim()}`)
  }
  return lines.join('\n')
}
