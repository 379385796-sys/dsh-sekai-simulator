/**
 * 测试夹具：生成可由生产链验证的“绑定轮次事件”。
 *
 * 说明（诚实披露）：仓库历史上的 `probes/lib/bound.mjs` 原始文件已不可得
 * （Git 历史与各阶段工作区副本均无此文件）。本文件是 Stage 5 Round 2
 * 依据现行生产 API 重建的合成夹具，不是历史原件，也不声称复现历史字节；
 * 它只负责用 `source/communication.js` 与 `source/store.js` 的真实函数
 * 构造满足 `verifyBinding` / `deriveCommunication` 契约的事件与原生事件流。
 */
import { createHash } from 'node:crypto'
import { buildTurnEvent } from '../../source/store.js'
import { bindCommunication, buildSceneAnchor, communicationHash, COMMUNICATION_VERSION } from '../../source/communication.js'

const sha256 = text => createHash('sha256').update(String(text)).digest('hex')
const clone = value => JSON.parse(JSON.stringify(value))
const eventId = seq => `e-${String(seq).padStart(6, '0')}`

/** 夹具人物：id 为稳定人物标识，name 为正文与场景中使用的姓名。 */
export const CARDS = [
  { id: 'xu', name: '许诚' },
  { id: 'ye', name: '叶宁' },
  { id: 'cheng', name: '程安' },
].map(card => ({ ...card, sha256: sha256(`card:${card.id}:${card.name}`) }))

/** 作者控制身份别名（与历史夹具一致的“我/你”）。 */
export const ALIASES = ['你', '我']

/** 作者事实事件：由作者直接确认并写入账本的命题。 */
export function authorFactEvent({ storyId = 's', proposition = '', secretFrom = [], seq = 1, id = eventId(seq), watch = [] } = {}) {
  return {
    schema: 'sekai-ledger/1',
    id,
    seq,
    storyId: String(storyId),
    turnId: null,
    kind: 'author',
    storyTime: '',
    location: '',
    actors: [],
    summary: `作者设定：${proposition}`,
    authorScope: '',
    facts: [{ proposition: String(proposition), ...(watch.length ? { watch } : {}) }],
    knowledgeEffects: [],
    secretFrom: secretFrom.map(String),
    authority: 'author',
    derivation: 'author-edit',
    status: 'committed',
    supersedes: null,
    sourceProposal: null,
    evidence: {},
    recordedAt: 0,
  }
}

const sceneTextOf = scene => [
  `时间：${scene.time || '未知'}`,
  `地点：${scene.location || '未知'}`,
  `光：${scene.light || '未知'}`,
  `声：${scene.sound || '未知'}`,
  `在场：${scene.present.length ? scene.present.join('、') : '（无）'}`,
].join('\n')

/**
 * 构造一条满足宿主 communication 见证契约的轮次事件。
 * @param {object} input
 * @returns {{event: object, nativeEvents: object[]}}
 */
export function makeBoundEvent({
  storyId = 's',
  sessionId = 'session',
  seq = 2,
  turn = 1,
  body = '',
  present = ['许诚', '叶宁'],
  scene = {},
  state = '',
  aliases = ALIASES,
  messageSeq: messageSeqInput,
  authorText = '我抬头看了看。',
} = {}) {
  const story = String(storyId)
  const text = String(body)
  const names = present.map(String)
  const fullScene = { time: '', location: '', light: '', sound: '', ...scene, present: names }
  const aliasesList = aliases.map(String)
  const sceneText = sceneTextOf(fullScene)
  const stateFrame = `【状态：${String(state ?? '')}】`
  const requestText = `${sceneText}\n${stateFrame}`
  const requestMessageId = `ctx-${story}-${turn}-${seq}`
  const requestSource = {
    kind: 'roleplay-lab/context',
    storyId: story,
    sessionId: String(sessionId),
    textHash: communicationHash(requestText),
    frames: [{ name: 'state', chars: stateFrame.length, hash: communicationHash(stateFrame) }],
  }
  const messageSeq = Number.isInteger(messageSeqInput) ? messageSeqInput : 1000 + Number(seq) * 10
  const turnSeq = messageSeq + 2
  const nativeSeq = messageSeq - 1
  const cards = CARDS.map(card => ({ id: card.id, name: card.name, sha256: card.sha256 }))
  const ledgerSeq = Number(seq) - 1
  const sceneVersion = 1
  const stateVersion = 1
  const request = {
    version: COMMUNICATION_VERSION,
    storyId: story,
    sessionId: String(sessionId),
    turn: Number(turn),
    nativeSeq,
    ledgerSeq,
    stateVersion,
    sceneVersion,
    inheritDigest: null,
    worldVersion: null,
    scene: clone(fullScene),
    sceneAnchor: buildSceneAnchor(fullScene),
    sceneText,
    sceneHash: communicationHash(sceneText),
    cards,
    aliases: aliasesList,
    rulesHash: null,
    requestMessage: { id: requestMessageId, source: requestSource, text: requestText },
  }
  const recording = {
    scene: clone(fullScene),
    aliases: aliasesList,
    sceneVersion,
    stateVersion,
    ledgerSeq,
    cards,
  }
  const nativeEvents = [
    { seq: nativeSeq - 1, type: 'turn/start', data: { turn: Number(turn) } },
    {
      seq: nativeSeq,
      type: 'user/message',
      data: {
        turn: Number(turn),
        message: {
          id: requestMessageId,
          role: 'user',
          source: requestSource,
          content: [{ type: 'text', text: requestText }],
        },
      },
    },
    {
      seq: messageSeq,
      type: 'assistant/message',
      data: {
        turn: Number(turn),
        message: {
          id: `msg-${messageSeq}`,
          role: 'assistant',
          content: [{ type: 'text', text }],
        },
      },
    },
    { seq: turnSeq, type: 'turn/end', data: { turn: Number(turn), reason: { kind: 'completed' } } },
  ]
  const communication = bindCommunication({
    request,
    events: nativeEvents,
    input: { sessionId: String(sessionId), messageSeq, turnSeq, assistantText: text },
    recording,
  })
  if (communication.status !== 'bound') throw new Error(`fixture bind failed: ${communication.status}/${communication.reason}`)
  const event = buildTurnEvent({
    storyId: story,
    sessionId: String(sessionId),
    turnSeq,
    messageSeq,
    assistantText: text,
    authorText,
    scene: fullScene,
    worldVersion: null,
    actors: names,
    stateVersion,
    sceneVersion,
    inheritDigest: null,
    ledgerSeq,
  })
  // 长正文只保留账本摘录；完整正文由 nativeEvents 提供，确保 native-full 路径可测。
  delete event.evidence.fullText
  delete event.evidence.fullTextChars
  delete event.evidence.fullTextHash
  delete event.evidence.fullTextTruncated
  event.evidence.communication = communication
  event.schema = 'sekai-ledger/1'
  event.id = eventId(seq)
  event.seq = Number(seq)
  event.status = 'committed'
  event.supersedes = null
  event.sourceProposal = null
  event.recordedAt = 0
  return { event, nativeEvents }
}
