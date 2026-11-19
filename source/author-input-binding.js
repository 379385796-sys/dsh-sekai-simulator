/**
 * SEKAI M6-F · 宿主原生作者消息绑定（纯函数，无宿主依赖）。
 *
 * ── 修复的现场事实（M6-E 在 DSH 0.2.2-rc.1 / Cordis 4.1.0 实测）──
 *   一轮真实事件的顺序是：
 *     turn/start(seq 5)
 *       → user/message   source.kind = 'user'                (seq 9)  ← 真正的作者输入
 *       → user/message   source.kind = 'runtime-context'     (seq 10) ← 宿主运行快照
 *       → user/message   source.kind = 'roleplay-lab/context'(seq 11) ← 插件自有帧
 *       → request/header … → assistant/message(seq 16) → turn/end
 *   旧代码取「turn/start 之前最后一条非插件 context 的 user 消息」：
 *     · 作者消息在 turn/start **之后**，永远选不到 → 首轮 authorScope=''；
 *     · 只排除 roleplay-lab/context，不排除 runtime-context → 次轮误取 791 字快照。
 *
 * ── 本模块的边界 ──
 *   · 不建立第二套作者身份系统：唯一的来源白名单与 evidence.js 的
 *     authorInputTrustFor() / buildEvidencePacket() 完全一致
 *     （宿主 Session 快照里的 user/message + source.kind === 'user' + messageSeq 之前）。
 *   · 在其上收紧为「当前 turn 窗口内、可见 surface 内、唯一一条」；
 *     任何条件不足都 fail-closed 返回空文本，绝不猜测、绝不借历史消息。
 *   · 只做「选取」；authorTextHash / 长度 / 前缀核验与其后的信任裁决全部不变。
 *   · 不写账本、不改认知、不改秘密可见性、不引入新的身份凭据。
 */
export const AUTHOR_INPUT_BINDING_VERSION = 'sekai-author-input-binding/1'

/** 唯一认可的宿主原生作者来源。与 evidence.js:authorInputTrustFor() 的判定同源。 */
export const NATIVE_AUTHOR_KIND = 'user'

/** 明确记录（仅用于审计展示）的非作者 user/message 来源，不作为「允许列表」的反向定义。 */
export const KNOWN_NON_AUTHOR_KINDS = Object.freeze([
  'runtime-context', 'roleplay-lab/context', 'system-prompt', 'model', 'tool', 'fallback',
])

export const AUTHOR_BINDING_REFUSAL = Object.freeze({
  NO_HOST_EVENTS: 'E_AUTHOR_NO_HOST_EVENTS',
  NO_SESSION: 'E_AUTHOR_NO_SESSION',
  NO_TURN_WINDOW: 'E_AUTHOR_NO_TURN_WINDOW',
  NO_VISIBLE_SURFACE: 'E_AUTHOR_NO_VISIBLE_SURFACE',
  NO_CANDIDATE: 'E_AUTHOR_NO_NATIVE_USER_MESSAGE',
  AMBIGUOUS: 'E_AUTHOR_AMBIGUOUS_NATIVE_USER_MESSAGES',
  NOT_VISIBLE: 'E_AUTHOR_NOT_VISIBLE',
  NOT_APPENDED: 'E_AUTHOR_NOT_APPENDED_TO_SURFACE',
  EMPTY_TEXT: 'E_AUTHOR_EMPTY_TEXT',
})

const messageOf = event => event?.data?.message ?? event?.data
const int = value => Number.isInteger(value) && value >= 0

/** 与 evidence.js:messageText / semantic/resolve.js:messageText 同语义。 */
export function messageTextOf(event) {
  const message = messageOf(event)
  if (typeof message?.content === 'string') return message.content
  return (Array.isArray(message?.content) ? message.content : [])
    .filter(part => part?.type === 'text').map(part => part?.text ?? '').join('')
}

/**
 * 解析本轮唯一的合法作者输入。
 *
 * @param {object}  args
 * @param {Array}   args.events        宿主 Session 快照（由 readHostSessionEvidence 品牌化读出）
 * @param {string}  args.sessionId     绑定会话 id
 * @param {number}  args.startSeq      本轮 turn/start 的 seq（按 data.turn === 当前 turn 选出）
 * @param {number}  args.assistantSeq  本轮最终 assistant/message 的 seq（= messageSeq）
 * @param {Array}   args.visibleSeqs   宿主 session.surface.nodes（可见 surface 的 seq 集合）
 * @param {number}  [args.turn]        当前 turn 号（仅用于诊断）
 * @returns {{ok:boolean, authorText:string, authorSeq:number|null, reason:string|null,
 *            candidates:Array, window:object, version:string}}
 */
export function resolveAuthorInput({ events = [], sessionId = '', turn = null, startSeq = null, assistantSeq = null, visibleSeqs = null } = {}) {
  const version = AUTHOR_INPUT_BINDING_VERSION
  const fail = (reason, extra = {}) => ({
    ok: false, authorText: '', authorSeq: null, reason, candidates: [], version, ...extra,
  })
  const window = { sessionId: String(sessionId), turn, startSeq, assistantSeq }

  if (!Array.isArray(events) || events.length === 0) return fail(AUTHOR_BINDING_REFUSAL.NO_HOST_EVENTS, { window })
  if (String(sessionId) === '') return fail(AUTHOR_BINDING_REFUSAL.NO_SESSION, { window })
  // 窗口必须有两端：start 界定「本轮」，assistant 界定「作者输入必在请求之前」。
  // 缺任一端就无法排除上一轮 / 下一轮的历史消息。
  if (!int(startSeq) || !int(assistantSeq) || startSeq >= assistantSeq) {
    return fail(AUTHOR_BINDING_REFUSAL.NO_TURN_WINDOW, { window })
  }
  let visible = null
  try {
    if (visibleSeqs && typeof visibleSeqs[Symbol.iterator] === 'function' && typeof visibleSeqs !== 'string') {
      visible = new Set([...visibleSeqs].map(Number).filter(Number.isInteger))
    }
  } catch { visible = null }
  if (!visible || visible.size === 0) return fail(AUTHOR_BINDING_REFUSAL.NO_VISIBLE_SURFACE, { window })

  // 正向白名单：宿主原生 user/message 且 source.kind === 'user'。
  // 不采用「最近一条任意 user 消息」，也不采用排除列表；runtime-context、
  // roleplay-lab/context、system-prompt、model、tool 等一概不匹配。
  const inWindow = events.filter(event =>
    event && event.type === 'user/message' && int(event.seq) &&
    event.seq > startSeq && event.seq < assistantSeq &&
    messageOf(event)?.source?.kind === NATIVE_AUTHOR_KIND,
  )
  const candidates = inWindow.map(event => ({
    seq: event.seq,
    sourceKind: messageOf(event)?.source?.kind ?? null,
    role: messageOf(event)?.role ?? null,
    surfaceOp: event.surfaceOp ?? null,
    visible: visible.has(event.seq),
    chars: messageTextOf(event).length,
  }))

  // 唯一性：窗口内恰好一条原生作者消息。0 条 / 多条都不猜测。
  if (inWindow.length === 0) return fail(AUTHOR_BINDING_REFUSAL.NO_CANDIDATE, { window, candidates })
  if (inWindow.length > 1) return fail(AUTHOR_BINDING_REFUSAL.AMBIGUOUS, { window, candidates })

  const author = inWindow[0]
  // 可见 surface：该消息必须真的在宿主本轮请求可见的节点里，不是被移除的过期历史。
  if (!visible.has(author.seq)) return fail(AUTHOR_BINDING_REFUSAL.NOT_VISIBLE, { window, candidates })
  // 若宿主给出 surfaceOp，必须是 append（顺序/来源的宿主证据）。
  if (author.surfaceOp != null && author.surfaceOp !== 'append') {
    return fail(AUTHOR_BINDING_REFUSAL.NOT_APPENDED, { window, candidates })
  }
  const authorText = messageTextOf(author)
  if (authorText.trim() === '') return fail(AUTHOR_BINDING_REFUSAL.EMPTY_TEXT, { window, candidates })

  return {
    ok: true, authorText, authorSeq: author.seq, reason: null,
    candidates, window: { ...window, visibleCount: visible.size }, version,
  }
}
