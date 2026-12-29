/**
 * Phase04 A01：听闻授权（permissionAuthority）的有限契约与消费端裁决。
 *
 * 设计边界：
 *  - 纯函数、无 I/O；输入是已通过 pass 完整性校验（seal/active event）的派生记录。
 *  - 生产端（gate accepted 行）写入 `authorityContract: AUTHORITY_CONTRACT_VERSION`；
 *    只有带当前契约标记的语义行才可能解除作者认知限制。旧批次语义行（缺标记或
 *    版本不符）保留为人物听闻/感知，但不具有授权效力（fail-closed）。
 *  - 确定性 dialogue 记录（由账本事件实时重算，见 communication.js/dialogue.js）
 *    不带该标记，按显式 attributonBasis + full 接收继续生效。
 *  - 未知/空/非白名单权限值、弱归属、partial 接收、来源证据与权限值不一致、
 *    源事件/引文/区间不符、渠道回执不可复验，一律不释放授权。
 *  - 本模块不修改任何账本/pass 记录，只给出裁决；派生视图可重建。
 */
import { channelProof, RECEIVED_STATUSES } from '../stage2/channels.js'
import { resolveEventText } from './resolve.js'

/** 新门禁产出的 accepted 行必须携带的契约版本；消费端只认这一版本。 */
export const AUTHORITY_CONTRACT_VERSION = 'sekai-authority/1'

/**
 * 语义 accepted 行允许出现的 permissionAuthority 有限值（与 gate 生产集合一致）。
 * `none` 表示明确无授权，不释放任何作者限制。
 */
export const PERMISSION_AUTHORITY_VALUES = Object.freeze([
  'direct-address',
  'told',
  'named-reception',
  'named-vocative',
  'channel-receipt',
  'none',
])

/** 能解除作者限制的权限值（合法授权枚举）。 */
export const RELEASING_AUTHORITIES = Object.freeze([
  'direct-address',
  'told',
  'named-reception',
  'named-vocative',
  'channel-receipt',
])

/**
 * 权限值 → 必须一致的证据字段（一一对应，不接受“权限值与证据来源不匹配”）。
 *  - 物理同场授权必须同时是 explicit 证据 + strong 归属 + physical-presence 证明；
 *  - 渠道授权必须同时是 channel-receipt 证据 + strong 归属 + channel-receipt 证明。
 */
export const AUTHORITY_EVIDENCE = Object.freeze({
  'direct-address': Object.freeze({ attributionBasis: 'direct-address', evidenceClass: 'explicit', proofBasis: 'physical-presence' }),
  told: Object.freeze({ attributionBasis: 'told', evidenceClass: 'explicit', proofBasis: 'physical-presence' }),
  'named-reception': Object.freeze({ attributionBasis: 'named-reception', evidenceClass: 'explicit', proofBasis: 'physical-presence' }),
  'named-vocative': Object.freeze({ attributionBasis: 'named-vocative', evidenceClass: 'explicit', proofBasis: 'physical-presence' }),
  'channel-receipt': Object.freeze({ attributionBasis: 'channel-receipt', evidenceClass: 'channel-receipt', proofBasis: 'channel-receipt' }),
})

/**
 * 确定性 dialogue 链路（v1.1.2 兼容）可授予听闻的显式 basis 有限集。
 * 只有 dialogue.js 实际会产出的明确称呼/受话/问答/点名听闻才在集合内；
 * `told` 仅由语义门禁 addresseeBasis 产出，不在确定性集合中。
 */
export const DIALOGUE_AUTHORITY_BASES = Object.freeze([
  'direct-address',
  'named-reception',
  'explicit-question-answer',
  'named-vocative',
])

const txt = value => (typeof value === 'string' ? value.trim() : '')
const isNonEmptyString = value => typeof value === 'string' && value.trim().length > 0
const includesId = (value, id) => Array.isArray(value) && value.some(item => String(item) === String(id))

const verdict = (release, reason, authority = null) => ({ release, reason, authority })

/**
 * 确定性 dialogue 记录的授权裁决（旧 v1.1.2 兼容路径）。
 * 由实时事件重算得到，不依赖 pass 账本。
 *
 * @param {object} record deriveCommunication 产生的听闻记录（或 deriveKnowledge 追加 origin 后的副本）
 * @param {{origin?: string}} [options]
 * @returns {{release:boolean, reason:string, authority:string|null}}
 */
export function assessDialogueAuthority(record, { origin = 'dialogue' } = {}) {
  if (origin !== 'dialogue') return verdict(false, 'authority-origin-mismatch', null)
  const basis = typeof record?.attributionBasis === 'string' ? record.attributionBasis.trim() : ''
  if (!DIALOGUE_AUTHORITY_BASES.includes(basis)) return verdict(false, 'authority-basis-not-explicit', null)
  // 旧 v1.1.2 确定性记录没有 reception 字段，缺省即全文听闻（基线 store 同样以 full 兜底）；
  // 显式的 partial/未知值仍然拒绝。
  const reception = record?.reception === undefined || record?.reception === null ? 'full' : txt(record.reception)
  if (reception !== 'full') return verdict(false, 'authority-reception-not-full', null)
  const speakerId = txt(record?.speakerId)
  const characterId = txt(record?.characterId)
  if (!speakerId || !characterId || speakerId === characterId) return verdict(false, 'authority-hearer-mismatch', null)
  // 确定性记录若被额外塞入 permissionAuthority，则必须与显式 basis 一致；不得借冲突字段授予。
  if (record?.permissionAuthority !== undefined && record?.permissionAuthority !== null) {
    const declared = txt(record.permissionAuthority)
    if (declared !== '' && declared !== basis) return verdict(false, 'authority-basis-mismatch', null)
  }
  return verdict(true, 'ok', basis)
}

/**
 * 语义 accepted 行的授权裁决（新契约；旧批次隔离）。
 *
 * @param {object} record accepted 行（store 已复制为听闻记录，含 origin:'semantic'）
 * @param {{event?: object|null, nativeEvents?: Array, channels?: object|null}} [context]
 * @returns {{release:boolean, reason:string, authority:string|null}}
 */
export function assessSemanticAuthority(record, { event = null, nativeEvents = [], channels = null } = {}) {
  const contract = record?.authorityContract
  if (contract !== AUTHORITY_CONTRACT_VERSION) {
    return verdict(false, contract === undefined || contract === null || contract === '' ? 'authority-legacy-unverified' : 'authority-contract-unsupported', null)
  }
  // 严格按有限白名单比较，不做大小写/别名归一：未知值一律 fail-closed。
  const authority = typeof record?.permissionAuthority === 'string' ? record.permissionAuthority : ''
  if (!RELEASING_AUTHORITIES.includes(authority)) {
    return verdict(false, authority === '' ? 'authority-missing' : authority === 'none' ? 'authority-none' : 'authority-unknown', null)
  }
  const expected = AUTHORITY_EVIDENCE[authority]
  if (txt(record?.attributionBasis) !== expected.attributionBasis) return verdict(false, 'authority-basis-mismatch', authority)
  if (txt(record?.attributionStrength) !== 'strong') return verdict(false, 'authority-weak-attribution', authority)
  if (txt(record?.evidenceClass) !== expected.evidenceClass) return verdict(false, 'authority-evidence-class-mismatch', authority)
  if (txt(record?.proofBasis) !== expected.proofBasis) return verdict(false, 'authority-proof-basis-mismatch', authority)
  const reception = txt(record?.reception)
  if (reception !== 'full') return verdict(false, reception === 'partial' ? 'authority-reception-partial' : 'authority-reception-not-full', authority)
  const characterId = txt(record?.characterId)
  const speakerId = txt(record?.speakerId)
  if (!characterId || !speakerId || !isNonEmptyString(record?.speakerName) || characterId === speakerId) {
    return verdict(false, 'authority-hearer-mismatch', authority)
  }
  // 物理同场授权必须明确受话于听者；渠道授权由回执/引文绑定听者，不要求台词语法上的“对…说”。
  if (authority !== 'channel-receipt' && !includesId(record?.addressedTo, characterId)) {
    return verdict(false, 'authority-addressee-mismatch', authority)
  }

  // 源事件：必须是当前有效账本中的同一事件，且原文可被账本/原生消息验证。
  if (!event || typeof event !== 'object') return verdict(false, 'authority-source-missing', authority)
  if (event.kind !== 'turn') return verdict(false, 'authority-source-not-turn', authority)
  if (event.id !== record.eventId || event.seq !== record.eventSeq) return verdict(false, 'authority-source-mismatch', authority)
  if (!isNonEmptyString(record?.textHash) || txt(event.evidence?.textHash) !== record.textHash) {
    return verdict(false, 'authority-source-hash-mismatch', authority)
  }
  const resolved = resolveEventText(event, { nativeEvents })
  if (!resolved.verified || resolved.tier === 'excerpt-only' || resolved.textHash !== record.textHash) {
    return verdict(false, 'authority-source-text-unverified', authority)
  }
  const body = resolved.text
  const { start, end } = record
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > body.length) {
    return verdict(false, 'authority-span-invalid', authority)
  }
  const quote = typeof record.quote === 'string' ? record.quote : ''
  if (quote === '' || body.slice(start, end) !== quote) return verdict(false, 'authority-quote-mismatch', authority)
  // full 接收的命题必须就是引文原话本身：概括后的命题不能冒充“听到原话”。
  if (typeof record.proposition !== 'string' || record.proposition !== quote) {
    return verdict(false, 'authority-proposition-mismatch', authority)
  }

  if (authority === 'channel-receipt') {
    const channelId = txt(record.channelId)
    const messageId = txt(record.messageId)
    if (!channelId || !messageId) return verdict(false, 'authority-channel-id-missing', authority)
    if (!RECEIVED_STATUSES.includes(txt(record.channelDelivery))) {
      return verdict(false, 'authority-channel-not-received', authority)
    }
    // 渠道授权必须能对原始渠道/回执/引文复验；缺 channels 状态时 fail-closed。
    const proof = channelProof(channels, {
      channelId,
      messageId,
      eventId: event.id,
      speakerId,
      hearerId: characterId,
      quote,
    })
    if (!proof.ok) return verdict(false, `authority-channel-${proof.reason}`, authority)
    if (txt(record.channelDelivery) !== proof.receipt.status) {
      return verdict(false, 'authority-channel-delivery-mismatch', authority)
    }
    if (record.channelKind !== undefined && record.channelKind !== null && record.channelKind !== '' &&
        txt(record.channelKind) !== proof.channel.kind) {
      return verdict(false, 'authority-channel-kind-mismatch', authority)
    }
  }
  return verdict(true, 'ok', authority)
}

/**
 * 统一入口：按记录来源选择契约。未知来源 fail-closed。
 * @param {object} heard
 * @param {{event?: object|null, nativeEvents?: Array, channels?: object|null}} [context]
 */
export function assessHeardAuthority(heard, context = {}) {
  if (heard?.origin === 'dialogue') return assessDialogueAuthority(heard, { origin: 'dialogue' })
  if (heard?.origin === 'semantic') {
    return assessSemanticAuthority(heard, { event: context.event ?? null, nativeEvents: context.nativeEvents ?? [], channels: context.channels ?? null })
  }
  return verdict(false, 'authority-origin-unknown', null)
}
