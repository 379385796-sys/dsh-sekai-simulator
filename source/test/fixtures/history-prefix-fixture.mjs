/**
 * M3-B2 · 确定性只读夹具（供 source/test/*.test.mjs 与 probes/ 复用）。
 * 用真实 store.js / communication.js 函数构造账本与 Session 事件，不修改任何实现。
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  appendEvent, buildTurnEvent, retractEvent, appendProposal, decideProposal,
  buildConfirmedEvent, readLedger,
} from '../../store.js'
import { bindCommunication, communicationHash } from '../../communication.js'

export const STORY = 'story-parent-m3b2'
export const SESSION = 'session-parent-m3b2'
export const ALIASES = ['你', '我']
export const CARDS = [{ id: 'orin', name: '奥琳', sha256: 'card-hash-fixture' }]
export const SCENE = { time: 'Day 1 09:00', location: '旧图书室', light: '晨光', sound: '细雨', present: ['奥琳'] }
export const SCENE_TEXT = '【场景：story-parent-m3b2｜版本 1｜时间 Day 1 09:00｜地点 旧图书室｜光 晨光｜声 细雨｜在场：奥琳】'
export const CTX1 = `${SCENE_TEXT}\nROLEPLAY_CONTEXT_V1`
export const CTX2 = `${SCENE_TEXT}\nROLEPLAY_CONTEXT_V2`
export const REPLY1 = '第一轮的助手正文。'
export const REPLY2 = '第二轮的助手正文。'
export const REPLY3 = '第三轮的助手正文（HTTP 手工入账，无宿主请求见证）。'
/**
 * M3-B3 新增：超过 640 字的正文。账本只存「头 480 + 尾 160」摘录，全文哈希另存，
 * 因此摘录**不等于**正文；用于确定性覆盖「摘录 ↔ 正文」必须由宿主交叉复验重建的路径。
 */
export const LONG_REPLY2 = `第二轮的超长助手正文。${'他低头翻了一页记录，又把笔帽扣回去，确认了一遍编号。'.repeat(26)}`
export const DEFAULT_AT_SEQ = 9

const msg = (id, role, text, source) => ({ id, role, ...(source ? { source } : {}), content: [{ type: 'text', text }] })
const ctxSource = (text, { sessionId = SESSION, storyId = STORY } = {}) => ({ kind: 'roleplay-lab/context', sessionId, storyId, version: 1, textHash: communicationHash(text) })
const sev = (seq, type, data) => ({ type, seq, time: 1_700_000_000_000 + seq, data })

/** 父会话确定性事件；一个 turn 占多条事件（M2 实测同形状）。 */
export function makeSessionEvents({ extraIndependentEvent = false, reply2 = REPLY2, sessionId = SESSION, storyId = STORY } = {}) {
  const source = { sessionId, storyId }
  const events = [
    sev(0, 'permission/preset', {}),
    sev(1, 'turn/start', { turn: 1 }),
    sev(2, 'user/message', msg('ctx-1', 'user', CTX1, ctxSource(CTX1, source))),
    sev(3, 'request/header', { turn: 1, step: 1 }),
    sev(4, 'assistant/message', { turn: 1, step: 1, message: msg('a1', 'assistant', REPLY1) }),
    sev(5, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    sev(6, 'turn/start', { turn: 2 }),
    sev(7, 'user/message', msg('ctx-2', 'user', CTX2, ctxSource(CTX2, source))),
    sev(8, 'request/header', { turn: 2, step: 1 }),
    sev(9, 'developer/message', { turn: 2, step: 1 }),
    sev(10, 'assistant/message', { turn: 2, step: 1, message: msg('a2', 'assistant', reply2) }),
    sev(11, 'turn/end', { turn: 2, reason: { kind: 'completed' } }),
    sev(12, 'turn/start', { turn: 3 }),
    sev(13, 'assistant/message', { turn: 3, step: 1, message: msg('a3', 'assistant', REPLY3) }),
    sev(14, 'turn/end', { turn: 3, reason: { kind: 'completed' } }),
  ]
  if (extraIndependentEvent) events.push(sev(15, 'session/title', { title: '轮后独立事件（M2 C-09）' }))
  return events
}

const requestFor = ({ turn, nativeSeq, ledgerSeq, ctxId, ctxText, storyId, sessionId }) => ({
  version: 'ctv2-directed/1',
  storyId, sessionId, turn,
  nativeSeq, ledgerSeq,
  stateVersion: 1, sceneVersion: 1,
  scene: { ...SCENE }, sceneText: SCENE_TEXT, sceneHash: communicationHash(SCENE_TEXT),
  cards: JSON.parse(JSON.stringify(CARDS)), aliases: [...ALIASES], rulesHash: 'rules-hash-fixture',
  requestMessage: { id: ctxId, source: ctxSource(ctxText, { sessionId, storyId }), text: ctxText },
})
const recordingFor = ledgerSeq => ({ sceneVersion: 1, stateVersion: 1, scene: { ...SCENE }, cards: JSON.parse(JSON.stringify(CARDS)), ledgerSeq, aliases: [...ALIASES] })

/** 用真实 bindCommunication 产出 status='bound' + seal 的宿主见证对象。 */
export function makeBoundCommunication({ turn, nativeSeq, ledgerSeq, ctxId, ctxText, turnSeq, messageSeq, assistantText, storyId = STORY, sessionId = SESSION }, sessionEvents) {
  const request = requestFor({ turn, nativeSeq, ledgerSeq, ctxId, ctxText, storyId, sessionId })
  const communication = bindCommunication({
    request, events: sessionEvents,
    input: { turnSeq, messageSeq, assistantText, sessionId },
    recording: recordingFor(ledgerSeq),
  })
  if (communication.status !== 'bound') throw new Error(`夹具失败：turn ${turn} 的 communication=${communication.status}/${communication.reason}`)
  return communication
}

function turnRow({ turnSeq, messageSeq, assistantText, authorText, communication, storyId = STORY, sessionId = SESSION }) {
  const event = buildTurnEvent({
    storyId, sessionId, turnSeq, messageSeq,
    assistantText, authorText, scene: SCENE, actors: ['orin'], stateVersion: 1, sceneVersion: 1,
  })
  if (communication) event.evidence.communication = communication
  return event
}

/**
 * 构造 9 行账本：
 *  seq1 turn1(bound 3/0) / seq2 作者补记 / seq3 候选采纳 / seq4 场景变化 /
 *  seq5 人物认知或 retract(可选) / seq6 turn2(bound 9/5) / seq7 HTTP turn(无见证) /
 *  seq8 retract(默认指向 seq6) / seq9 切点后补记
 */
export function makeFixture(options = {}) {
  const {
    noAnchors = false, fifthRow = 'knowledge', retract = 'after-cutoff',
    retractHitsPrefix = false, extraIndependentEvent = false, longReply = false,
    storyId = STORY, sessionId = SESSION,
  } = options
  const root = mkdtempSync(join(tmpdir(), 'sekai-m3b2-'))
  const storyDir = join(root, storyId)
  mkdirSync(storyDir, { recursive: true })
  const reply2 = longReply ? LONG_REPLY2 : REPLY2
  const sessionEvents = makeSessionEvents({ extraIndependentEvent, reply2, sessionId, storyId })

  const comm1 = noAnchors ? null : makeBoundCommunication(
    { turn: 1, nativeSeq: 3, ledgerSeq: 0, ctxId: 'ctx-1', ctxText: CTX1, turnSeq: 5, messageSeq: 4, assistantText: REPLY1, storyId, sessionId }, sessionEvents)
  const e1 = appendEvent(storyDir, turnRow({ turnSeq: 5, messageSeq: 4, assistantText: REPLY1, authorText: '作者输入 1', communication: comm1, storyId, sessionId })).entry

  appendEvent(storyDir, { storyId, kind: 'event', authority: 'author', derivation: 'author-edit', summary: '作者手工补记' })

  const proposal = appendProposal(storyDir, { storyId, summary: '候选：奥琳知道密道', changes: [{ target: 'knowledge', op: 'add', proposition: '奥琳知道密道', who: 'orin', source: 'told' }] })
  const { changes } = decideProposal(storyDir, proposal.id, { decision: 'accept' })
  appendEvent(storyDir, buildConfirmedEvent(proposal, { changes, stateVersion: 1, sceneVersion: 1, scene: SCENE }))

  appendEvent(storyDir, { storyId, kind: 'scene', authority: 'author', derivation: 'author-edit', summary: '场景切换到回廊', location: '回廊' })

  if (fifthRow === 'retract') {
    retractEvent(storyDir, e1.id, { reason: '切点前撤回第一轮' })
  } else {
    appendEvent(storyDir, { storyId, kind: 'knowledge', authority: 'author', derivation: 'author-edit', summary: '认知条目：奥琳看见信笺' })
  }

  const comm2 = noAnchors ? null : makeBoundCommunication(
    { turn: 2, nativeSeq: DEFAULT_AT_SEQ, ledgerSeq: 5, ctxId: 'ctx-2', ctxText: CTX2, turnSeq: 11, messageSeq: 10, assistantText: reply2, storyId, sessionId }, sessionEvents)
  const e6 = appendEvent(storyDir, turnRow({ turnSeq: 11, messageSeq: 10, assistantText: reply2, authorText: '作者输入 2', communication: comm2, storyId, sessionId })).entry

  appendEvent(storyDir, turnRow({ turnSeq: 14, messageSeq: 13, assistantText: REPLY3, authorText: '作者输入 3（HTTP 上报）', communication: null, storyId, sessionId }))

  if (retract !== 'none') retractEvent(storyDir, retractHitsPrefix ? e1.id : e6.id, { reason: '切点之后决定撤回' })

  appendEvent(storyDir, { storyId, kind: 'event', authority: 'author', derivation: 'author-edit', summary: '切点之后补记', storyTime: 'Day 1 08:00（回填的更早故事时间）' })

  return {
    root, storyDir, ledgerPath: join(storyDir, 'ledger.jsonl'),
    sessionEvents, storyId, parentSessionId: sessionId, atSeq: DEFAULT_AT_SEQ,
    rows: readLedger(storyDir).events,
    e1Id: e1.id, e6Id: e6.id,
  }
}

/** 重写账本（用于伪造 / 损坏 / seq 缺口测试）；只在临时夹具目录内使用。 */
export function writeLedgerRows(storyDir, rows, { corruptLine = null } = {}) {
  const text = rows.map(r => JSON.stringify(r)).join('\n') + '\n' + (corruptLine ? `${corruptLine}\n` : '')
  writeFileSync(join(storyDir, 'ledger.jsonl'), text, 'utf8')
}

export function reread(storyDir) {
  return readLedger(storyDir).events
}
