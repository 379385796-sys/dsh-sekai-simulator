import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { readDynamicCards, readReceipts } from './material-tools.js'
import { assertLedgerReadable, readLedger } from './store.js'
import { findSnapshot, forkInheritDigest, selectSnapshot, snapshotMissingCode } from './snapshot-identity.js'
import { copySemanticCarry } from './semantic/pass.js'

export { findSnapshot }

const CARRY = ['state.md', 'scene.json', 'world.json', 'prologue.md', 'opening-materials.json', 'dynamic-cards.json', 'character-state.json', 'channels.json']
const json = (path, fallback = null) => { try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return fallback } }
const write = (path, value) => writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n')
const writeJsonl = (path, rows) => write(path, rows.map(row => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : ''))
const cutoffFor = (event, parentSessionId) => event?.evidence?.sessionId === parentSessionId ? Number(event.evidence.messageSeq) : null

export function restoreEvidence(ledgerEvents = [], hostEvents = [], atSeq) {
  const hostCutoff = hostEvents.filter(event => Number.isInteger(event.seq) && event.seq <= atSeq && event.type === 'assistant/message').at(-1)
  if (!hostCutoff) return { status: 'confirmation-required', missing: ['host-assistant-witness'], cutoffMessageSeq: null }
  const messageSeq = Number(hostCutoff.seq)
  const turn = ledgerEvents.filter(event => event.kind === 'turn' && Number(event.evidence?.messageSeq) === messageSeq).at(-1)
  if (!turn) return { status: 'confirmation-required', missing: ['ledger-turn-witness'], cutoffMessageSeq: messageSeq }
  return {
    status: 'candidate', cutoffMessageSeq: messageSeq,
    cutoffTurnSeq: Number(turn.evidence.turnSeq) || null,
    cutoffLedgerSeq: turn.seq,
    atState: turn.evidence.atState ?? null,
    note: 'atState is the version used to generate this turn, not a claim about later edits or the final current state.',
  }
}

export function ledgerPrefixAt(ledgerEvents = [], cutoffMessageSeq, parentSessionId, cutoffLedgerSeq = null) {
  const events = [...ledgerEvents].sort((a, b) => Number(a.seq) - Number(b.seq))
  const cutoff = cutoffLedgerSeq === null ? events.find(event => event.kind === 'turn' && cutoffFor(event, parentSessionId) === cutoffMessageSeq) : events.find(event => Number(event.seq) === Number(cutoffLedgerSeq))
  if (!cutoff) return []
  return events.filter(event => Number(event.seq) <= Number(cutoff.seq)).map(event => ({
    ...event,
    ...(event.evidence?.sessionId === parentSessionId ? { inheritedFrom: { sessionId: parentSessionId, messageSeq: event.evidence.messageSeq } } : {}),
  }))
}

/**
 * FR-02 / Phase04 A05：候选与裁决的继承必须分别证明「位于切点之前」。
 *
 * 候选：前缀账本里可能同时包含直接父会话与更早祖先会话（嵌套 Fork）的行，
 * 以「来源会话 + messageSeq」对收集前缀中所有已证明的切点；候选的来源会话
 * 可以是继承链上任一祖先会话，只要该对出现在前缀里。已采纳候选继续按
 * sourceProposal 精确匹配（提交事件本身就在前缀中，故提案必然先于切点存在）。
 * 缺少会话/消息归属（如 settle-request 自动结算候选）无法证明存在时间：
 * 不静默丢弃，保留原行并显式标注 forkInheritance（timing=unprovable），
 * 由调用方/作者处理（不可采纳，可安全拒绝关闭）。
 *
 * 裁决/备注：提案在切点前存在，不等于它的裁决也发生在切点前。父故事可能
 * 在切点之后才确认/拒绝一个切点前就存在的候选；这类未来裁决与备注不得进入
 * 子故事。判定只使用切点前缀证据，绝不读取父故事当前状态/当前候选日志：
 *  - accept：必须同时满足 (a) 前缀账本中存在指向该候选的 sourceProposal
 *    提交事件（作者确认已入账；事实本身已在子故事前缀里），(b) 裁决行有可靠
 *    时序。仅有提交事件不足以证明裁决行/备注写在切点前：崩溃可能在提交事件
 *    之后、decision 行之前中断，作者在切点后才补完并写入备注；
 *  - reject：拒绝不产生账本事件，只能依赖可靠时序；
 *  - 时序证明：decidedAt 必须严格早于前缀账本最后一个入账时间（切点事件记录
 *    时间），且不早于候选的 createdAt；缺 decidedAt 或前缀无 recordedAt 的
 *    旧数据一律视为不可证，不继承裁决（提案本身仍按存在时间决定去留）。
 * 不继承裁决时保留其可证明存在于切点前的提案行（保持 pending），由子故事
 * 独立裁决；无法证明存在时间的提案仍标 unprovable。
 */
export function filterProposals(rows, prefixLedger = [], parentSessionId = '') {
  const cutoffs = new Set()
  const confirmedIds = new Set()
  let cutoffRecordedAt = null
  for (const event of prefixLedger ?? []) {
    const sessionId = event?.evidence?.sessionId
    const messageSeq = Number(event?.evidence?.messageSeq)
    if (typeof sessionId === 'string' && sessionId !== '' && Number.isInteger(messageSeq)) cutoffs.add(`${sessionId}:${messageSeq}`)
    if (typeof event?.sourceProposal === 'string' && event.sourceProposal !== '') confirmedIds.add(event.sourceProposal)
    const recordedAt = Number(event?.recordedAt)
    if (Number.isFinite(recordedAt) && recordedAt > 0) cutoffRecordedAt = cutoffRecordedAt === null ? recordedAt : Math.max(cutoffRecordedAt, recordedAt)
  }
  const list = Array.isArray(rows) ? rows : []
  const keptProposals = new Map()
  const retained = []
  for (const row of list) {
    if (row?.kind !== 'proposal') continue
    let keep = false
    let unprovable = false
    if (confirmedIds.has(row.id)) keep = true
    else {
      const sessionId = row?.evidence?.sessionId
      const messageSeq = row?.evidence?.messageSeq
      if (typeof sessionId === 'string' && sessionId !== '' && Number.isInteger(messageSeq)) keep = cutoffs.has(`${sessionId}:${messageSeq}`)
      else { keep = true; unprovable = true }
    }
    if (!keep) continue
    const entry = unprovable
      ? { ...row, forkInheritance: { timing: 'unprovable', reason: 'missing-session-message-sequence', parentSessionId } }
      : row
    retained.push(entry)
    keptProposals.set(row.id, row)
  }
  for (const row of list) {
    if (row?.kind !== 'decision') continue
    const proposal = keptProposals.get(row.proposalId)
    if (!proposal) continue
    const decidedAt = Number(row.decidedAt)
    const hasCreatedAt = proposal.createdAt !== undefined && proposal.createdAt !== null
    const createdAt = hasCreatedAt ? Number(proposal.createdAt) : null
    const timingProven = Number.isFinite(decidedAt) && decidedAt > 0
      && cutoffRecordedAt !== null
      && decidedAt < cutoffRecordedAt
      && (!hasCreatedAt || (Number.isFinite(createdAt) && createdAt <= decidedAt))
    let proven = false
    if (row.decision === 'accept') proven = confirmedIds.has(row.proposalId) && timingProven
    else if (row.decision === 'reject') proven = timingProven
    if (!proven) continue
    retained.push(row)
  }
  return retained
}

/**
 * FR-02：回执的来源会话可能是直接父会话，也可能是嵌套 Fork 前缀里的祖先会话。
 * 按回执自身来源会话在 prefixLedger 中定位其切点行（last/next），
 * 而不是要求 receipt.sessionId === 当前父会话 id；来源会话必须确实在前缀中留下过行。
 */
export function receiptCutoff(receipt, prefixLedger, parentSessionId) {
  const declaredSession = typeof receipt?.sessionId === 'string' && receipt.sessionId !== '' ? receipt.sessionId : null
  const originSession = declaredSession ?? parentSessionId
  const originRows = prefixLedger.filter(event => event?.evidence?.sessionId === originSession)
  if (declaredSession !== null && declaredSession !== parentSessionId && originRows.length === 0) return false
  const last = originRows.at(-1)
  const next = originRows.at(-2)
  if (receipt.adopted === true) {
    const boundary = receipt.evidence?.lastSeq
    if (Number.isInteger(boundary)) {
      const cutoff = Number(last?.evidence?.turnSeq)
      const turnStart = receipt.evidence.turnStartSeq
      if (!Number.isInteger(cutoff)) return false
      if (Number.isInteger(turnStart)) return boundary <= cutoff && turnStart <= cutoff
      return boundary <= cutoff
    }
    return Number.isFinite(Number(receipt.at)) && Number(receipt.at) <= Number(last?.recordedAt ?? 0)
  }
  if (originRows.length === 0) return false
  if (Number.isInteger(receipt.evidence?.previousMessageSeq)) {
    const lastSeq = receipt.evidence.lastSeq
    const turnStart = receipt.evidence.turnStartSeq
    if (!Number.isInteger(lastSeq) || !Number.isInteger(turnStart) || turnStart > Number(last?.evidence?.turnSeq)) return false
    return lastSeq < Number(last?.evidence?.turnSeq)
  }
  const at = Number(receipt.at)
  if (!Number.isFinite(at)) return false
  return at >= Number(next?.recordedAt ?? 0) && at <= Number(last?.recordedAt ?? at)
}

/** Validate an official UI fork without writing a binding or a story. */
export function inspectOfficialFork(service, input = {}) {
  const { parent, child } = input
  const parentSessionId = String(input.parentSessionId ?? parent?.session?.id ?? '')
  const childSessionId = String(input.childSessionId ?? child?.session?.id ?? '')
  const atSeq = Number(input.atSeq)
  if (!parentSessionId || !childSessionId || parentSessionId === childSessionId || !Number.isInteger(atSeq) || atSeq < 0) throw new Error('官方分支缺少父子会话或有效切点。')
  const binding = service.getBinding(parentSessionId)
  if (!binding?.storyId) throw new Error('父会话不属于已绑定的 SEKAI 故事。')
  // B05：无论新认领还是已绑定重放，都先核对父故事与父会话当前绑定一致，并用当前宿主快照证明精确前缀与切点；不能只信旧 marker 早返回。
  const requestedParentStoryId = input.parentStoryId ?? binding.storyId
  if (requestedParentStoryId !== binding.storyId) throw new Error('官方分支请求的父故事与父会话当前绑定不一致。')
  if (!parent || !child || child.session?.isSeeded !== true) throw new Error('官方父子会话或 seeded 切点无法核验。')
  if (child.session.parentSession !== undefined && child.session.parentSession !== parentSessionId) throw new Error('子会话声明的父会话不匹配。')
  const parentEvents = parent.events ?? parent.live?.snapshotEvents()
  const childEvents = child.events ?? child.live?.snapshotEvents()
  const count = child.inheritedEventCount ?? child.live?.inheritedEventCount
  if (!Array.isArray(parentEvents) || !Array.isArray(childEvents) || !Number.isInteger(count) || count !== atSeq + 1) throw new Error('宿主分支切点与继承事件数不一致。')
  if (childEvents[count]?.type !== 'session/end-seed' || childEvents[count]?.data?.inherited !== true || !isDeepStrictEqual(parentEvents.slice(0, count), childEvents.slice(0, count))) throw new Error('宿主无法证明子会话继承父会话的精确前缀。')
  if (service.getBinding(childSessionId)) {
    const existingBinding = service.getBinding(childSessionId)
    const story = json(join(service.storyDir(existingBinding.storyId), 'story.json'))
    const marker = json(join(service.storyDir(existingBinding.storyId), 'fork-restore.json'))
    // FR-05：重放短路必须核对请求参数与既有恢复/绑定/谱系三方一致，不能只凭 childSessionId 返回成功。
    const replayMatches = marker?.parentSessionId === parentSessionId
      && marker?.atSeq === atSeq
      && marker?.childSessionId === childSessionId
      && marker?.parentStoryId === requestedParentStoryId
      && story?.nativeForkChildSessionId === childSessionId
      && (story?.nativeForkOf === undefined || story.nativeForkOf === requestedParentStoryId)
      && existingBinding.storyId === `story-fork-${childSessionId}`
    if (replayMatches) return { status: 'restored', storyId: existingBinding.storyId, sessionId: childSessionId, parentStoryId: marker.parentStoryId, atSeq, evidence: marker.evidence, existing: true }
    throw new Error('子会话已经绑定，且与本次官方分支请求的父故事/切点不一致，不能重复认领。')
  }
  const parentStory = service.storyMeta(binding.storyId)
  if (!parentStory) throw new Error('父故事不存在或已归档。')
  const openTurn = childEvents.slice(count + 1).some(event => event.type === 'turn/end' && event.data?.reason?.kind === 'forked')
  if (openTurn && input.confirmOpenCut !== true) return { status: 'confirmation-required', parentStoryId: parentStory.id, childSessionId, atSeq, missing: ['open-cut'], note: '切点位于未完成轮次，宿主合成 forked 结束事件不会入账为完整正文。' }
  if (openTurn) throw new Error('切点位于未完成轮次，当前版本不能以完整历史快照恢复；请在回合结束后创建分支。')
  const storyId = `story-fork-${childSessionId}`
  const parentDir = service.storyDir(parentStory.id)
  const ledgerRead = assertLedgerReadable(readLedger(parentDir), '历史分支')
  const evidence = restoreEvidence(ledgerRead.events, parentEvents, atSeq)
  const missing = [...(evidence.missing ?? [])]
  let snapshotSelection = evidence.atState
    ? selectSnapshot(parentDir, evidence.atState, { cutoffLedgerSeq: evidence.cutoffLedgerSeq })
    : null
  let snapshot = snapshotSelection?.status === 'selected' ? snapshotSelection.snapshot : null
  let snapshotProvenance = snapshot ? 'historical-snapshot' : null
  let snapshotStory = snapshot ? json(join(snapshot, 'story.json')) : null
  if (evidence.status === 'candidate' && evidence.atState && !snapshot) {
    // release4 真实宿主证据：updateScene 在写 scene.json/递增 sceneVersion 前先
    // snapshot，历史快照可能全部停留在切点之前的版本，而切点 atState 与父故事
    // 当前可继承内容逐字节相同。只有当前内容摘要严格等于 atState.inheritDigest
    // 时才把父故事当前内容作为切点内容（只读）；摘要不同仍按缺失快照 fail-closed，
    // 绝不以父故事最新状态冒充切点。
    const proven = proveCurrentStateAsCut(parentDir, evidence.atState)
    if (proven) {
      snapshotSelection = proven.selection
      snapshot = parentDir
      snapshotStory = proven.story
      snapshotProvenance = 'current-identity'
    }
  }
  if (evidence.status === 'candidate' && !snapshot) missing.push(snapshotSelection ? snapshotMissingCode(snapshotSelection.reason) : 'state-scene-snapshot')
  if (missing.length && input.confirmMissing !== true) {
    return {
      status: 'confirmation-required', parentStoryId: parentStory.id, childSessionId, atSeq,
      atState: evidence.atState, missing,
      ...(snapshotSelection && !snapshot ? { snapshotReason: snapshotSelection.reason, snapshotCandidates: snapshotSelection.candidates } : {}),
    }
  }
  if (evidence.status !== 'candidate') throw new Error('缺少可核验的历史切点见证，不能通过手工确认替代账本与原生会话证据。')
  if (!evidence.atState) throw new Error('账本缺少生成前 State/Scene 版本，不能以父故事最新状态代替。')
  if (missing.length && input.confirmMissing === true) {
    if (input.confirmedStateText !== true || typeof input.stateText !== 'string' || !input.stateText.trim() || input.sceneConfirmed !== true || !input.scene || typeof input.scene !== 'object' || Array.isArray(input.scene)) throw new Error('缺少历史快照时，必须提供并分别确认历史 State 与 Scene，不能创建空白状态继续。')
  }
  let scopedCardIds = null
  if (snapshotStory && Array.isArray(snapshotStory.cardIds)) {
    const dynamicCards = readDynamicCards(service.dataDir, parentStory.id)
    const dynamicIds = new Set(dynamicCards.map(card => card.id))
    const snapshotReceipts = json(join(snapshot, 'material-receipts.json'), { receipts: [] }).receipts
    const historicalHashes = new Set(snapshotReceipts.filter(receipt => receipt.adopted).map(receipt => receipt.sha256))
    scopedCardIds = new Set(snapshotStory.cardIds.filter(id => !dynamicIds.has(id) || dynamicCards.some(card => card.id === id && historicalHashes.has(card.sha256))))
  }
  return { status: 'ready', parentStory, parentDir, parentSessionId, childSessionId, atSeq, storyId, evidence, snapshot, snapshotSelection, snapshotStory, snapshotProvenance, scopedCardIds, ledger: ledgerRead.events }
}

/**
 * B05 补丁：切点没有匹配的历史快照时，用「当前可继承内容摘要 === atState.inheritDigest」
 * 证明当前父故事内容就是切点生成前的内容。摘要覆盖 state.md/scene.json/world.json/
 * prologue.md/dynamic-cards.json/character-state.json/channels.json/material-receipts.json
 * 与 story 继承投影（含 stateVersion/sceneVersion/mode/卡片/openingHash 等），因此摘要
 * 相等即内容身份相等；任何切点后写入都会改变摘要并保持需要作者确认。
 */
function proveCurrentStateAsCut(parentDir, atState) {
  const digest = typeof atState?.inheritDigest === 'string' && /^[0-9a-f]{64}$/.test(atState.inheritDigest) ? atState.inheritDigest : null
  if (!digest) return null
  const stateVersion = atState?.stateVersion
  const sceneVersion = atState?.sceneVersion
  if (!Number.isInteger(stateVersion) || stateVersion < 0 || !Number.isInteger(sceneVersion) || sceneVersion < 0) return null
  const story = json(join(parentDir, 'story.json'))
  if (!story || typeof story !== 'object' || Array.isArray(story)) return null
  if (story.stateVersion !== stateVersion || story.sceneVersion !== sceneVersion) return null
  let actual = null
  try { actual = forkInheritDigest(parentDir, story) } catch { actual = null }
  if (actual !== digest) return null
  return {
    story,
    selection: {
      status: 'selected', snapshot: parentDir, name: null, mode: 'current-identity', manifest: null, candidates: [],
      note: '切点没有匹配版本的历史快照，但父故事当前可继承内容摘要与切点 atState.inheritDigest 完全一致；以当前内容作为切点内容，未采用父故事后续状态。',
    },
  }
}

export async function restoreOfficialFork(service, input = {}) {
  // The caller may not know the current parent story yet (automatic discovery),
  // so derive it from the still-live parent binding instead of locking an empty id.
  const parentStoryId = input.parentStoryId ?? service.getBinding(input.parentSessionId)?.storyId
  if (!parentStoryId) return inspectOfficialFork(service, input)
  const execute = () => restoreOfficialForkLocked(service, input)
  return typeof service.withStoryWrite === 'function'
    ? service.withStoryWrite(parentStoryId, () => typeof service.withBindingWrite === 'function' ? service.withBindingWrite(execute) : execute())
    : execute()
}

async function restoreOfficialForkLocked(service, input = {}) {
  const deterministicId = `story-fork-${String(input.childSessionId ?? '')}`
  const existingBinding = service.getBinding(input.childSessionId)
  const existingMarker = json(join(service.storyDir(deterministicId), 'fork-restore.json'))
  if (existingBinding?.storyId === deterministicId && existingMarker?.parentSessionId === input.parentSessionId && existingMarker?.atSeq === Number(input.atSeq) && existingMarker?.childSessionId === input.childSessionId) {
    // FR-05：已恢复的短路不再无条件报成功；父故事必须与既有恢复记录一致，且父会话当前仍绑定该故事。
    const requestedParentStoryId = input.parentStoryId ?? service.getBinding(input.parentSessionId)?.storyId
    const parentStillBound = service.getBinding(input.parentSessionId)?.storyId === existingMarker.parentStoryId
    if (requestedParentStoryId !== existingMarker.parentStoryId || !parentStillBound) {
      throw new Error('官方分支重放请求与既有恢复记录的父故事/当前父会话绑定不一致，拒绝返回既有成功。')
    }
    return { status: 'restored', storyId: deterministicId, sessionId: input.childSessionId, parentStoryId: existingMarker.parentStoryId, atSeq: Number(input.atSeq), evidence: existingMarker.evidence, existing: true }
  }
  const inspected = inspectOfficialFork(service, input)
  if (inspected.status !== 'ready') return inspected
  const { parentStory, parentDir, parentSessionId, childSessionId, atSeq, storyId, evidence, snapshot, snapshotStory, snapshotProvenance, ledger } = inspected
  const dir = service.storyDir(storyId)
  const existingDirMarker = json(join(dir, 'fork-restore.json'))
  if (existsSync(dir) && existingDirMarker?.childSessionId !== childSessionId) throw new Error('分支目录已存在且身份不同，未覆盖。')
  const prefixLedger = ledgerPrefixAt(ledger, evidence.cutoffMessageSeq, parentSessionId, evidence.cutoffLedgerSeq)
  if (!prefixLedger.length || prefixLedger.at(-1)?.seq !== evidence.cutoffLedgerSeq) throw new Error('账本前缀与已选历史切点不一致，未创建分支。')
  const prefixProposals = filterProposals(jsonlFile(join(parentDir, 'proposals.jsonl')), prefixLedger, parentSessionId)
  const prefixReceipts = readReceipts(service.dataDir, parentStory.id).filter(receipt => receiptCutoff(receipt, prefixLedger, parentSessionId))
  const adoptedHashes = new Set(prefixReceipts.filter(receipt => receipt.kind === 'character' && receipt.adopted).map(receipt => receipt.sha256))
  const historicalReceipts = snapshot ? (json(join(snapshot, 'material-receipts.json'), { receipts: [] }).receipts ?? []) : []
  const historicalHashes = new Set(historicalReceipts.filter(receipt => receipt.adopted).map(receipt => receipt.sha256))
  const historicalCardIds = new Set(snapshotStory?.cardIds ?? [])
  const prefixCards = readDynamicCards(service.dataDir, parentStory.id).filter(card => adoptedHashes.has(card.sha256) || historicalCardIds.has(card.id) && historicalHashes.has(card.sha256))
  const now = Date.now()
  const generation = (Number(parentStory.generation) || 0) + 1
  const cutoffSeq = prefixLedger.at(-1)?.seq ?? 0
  // 运行模式随切点快照继承；历史快照缺失 mode 字段时沿用父故事当前模式（兼容限制，
  // 不重写历史快照）。Pure 分支一律不保留 Formal 视角/玩家绑定。
  const inheritedMode = (snapshotStory?.mode ?? parentStory.mode) === 'pure' ? 'pure' : 'formal'
  // 历史 Fork：只有快照（切点）里的驻留/状态可用；没有快照时绝不复制父线当前驻留。
  const inheritedStage2 = snapshotStory?.stage2 && typeof snapshotStory.stage2 === 'object'
    ? { ...snapshotStory.stage2, generation, cutoffSeq }
    : (parentStory.stage2?.enabled !== false
      ? { enabled: true, schemaVersion: 2, residency: { schemaVersion: 1, characters: {}, transitions: [] }, generation, cutoffSeq }
      : null)
  const story = {
    ...(snapshotStory ? Object.fromEntries(['rulePackId', 'ruleHash', 'ruleHashVersion', 'ruleBaselineStatus', 'openingHash', 'authorControl', 'assets', 'prologueVersion', 'materialAdoptionVersion'].filter(key => snapshotStory[key] !== undefined).map(key => [key, snapshotStory[key]])) : {}),
    id: storyId, title: `${parentStory.title} · 分支`,
    branchId: storyId,
    generation,
    cutoffSeq,
    ...(inheritedStage2 ? { stage2: inheritedStage2 } : {}),
    mode: inheritedMode,
    cardIds: snapshotStory?.cardIds ?? prefixCards.map(card => card.id),
    branchOf: parentStory.id, nativeForkOf: parentStory.id,
    nativeForkParentSessionId: parentSessionId, nativeForkChildSessionId: childSessionId,
    nativeFork: {
      intentId: `nfo-${childSessionId}`, sourceKind: 'official-ui',
      parentSessionId, childSessionId, atSeq,
      inheritedEventCount: input.child.inheritedEventCount ?? input.child.live?.inheritedEventCount,
      seedLength: input.child.inheritedEventCount ?? input.child.live?.inheritedEventCount,
      durableBoundary: 'inheritedEventCount',
    },
    nativeForkAtSeq: atSeq, nativeForkCutoffMessageSeq: evidence.cutoffMessageSeq,
    cardId: snapshotStory?.cardId ?? prefixCards[0]?.id ?? null,
    viewpointCardId: snapshotStory?.viewpointCardId ?? null,
    playerCardId: snapshotStory?.playerCardId ?? null,
    nativeForkStateVersion: evidence.atState?.stateVersion ?? null,
    nativeForkSceneVersion: evidence.atState?.sceneVersion ?? null,
    stateVersion: evidence.atState.stateVersion,
    sceneVersion: evidence.atState.sceneVersion,
    ledgerSeq: prefixLedger.at(-1)?.seq ?? 0,
    lastTurnId: prefixLedger.filter(event => event.kind === 'turn').at(-1)?.turnId ?? null,
    createdAt: now, updatedAt: now, deletedAt: undefined,
    journeyLaunch: undefined, pendingProposalAcceptance: null,
  }
  const currentIdentity = snapshotProvenance === 'current-identity'
  const marker = { schema: 'sekai-fork-restore/2', parentStoryId: parentStory.id, parentSessionId, childSessionId, atSeq, evidence, snapshot: snapshot && !currentIdentity ? basename(snapshot) : null, ...(currentIdentity ? { snapshotProvenance: 'current-identity' } : {}), stateSemantics: currentIdentity ? 'pre-generation-atState-verified-current-identity' : snapshot ? 'pre-generation-atState' : 'author-confirmed-manual-history', restoredAt: now }
  const temp = `${dir}.${process.pid}.restoring`
  if (existsSync(temp)) rmSync(temp, { recursive: true })
  try {
    mkdirSync(temp)
    if (snapshot) {
      const snapshotStory = json(join(snapshot, 'story.json'))
      if (!snapshotStory) throw new Error('历史快照元数据不可读。')
      // scopedCardIds === null means no snapshot-scope filter was computed.
      // An empty Set is a computed "allow none" verdict and must not fall back to all ids.
      const scopedIds = inspected.scopedCardIds
      const snapshotAllowed = (snapshotStory.cardIds ?? []).filter(id => scopedIds === null || scopedIds.has(id))
      const allowed = new Set([...snapshotAllowed, ...prefixCards.map(card => card.id)])
      story.cardIds = [...allowed]
      story.cardId = allowed.has(snapshotStory.cardId) ? snapshotStory.cardId : story.cardIds[0] ?? null
      story.viewpointCardId = allowed.has(snapshotStory.viewpointCardId) ? snapshotStory.viewpointCardId : null
      story.playerCardId = allowed.has(snapshotStory.playerCardId) ? snapshotStory.playerCardId : null
      if (inheritedMode === 'pure') {
        story.viewpointCardId = null
        story.playerCardId = null
      }
      if (story.assets?.bodyCards) story.assets.bodyCards = Object.fromEntries(Object.entries(story.assets.bodyCards).filter(([id]) => allowed.has(id)))
      if (lstatSync(snapshot).isSymbolicLink()) throw new Error('历史快照是符号链接，拒绝复制。')
      for (const file of CARRY) if (existsSync(join(snapshot, file))) cpSync(join(snapshot, file), join(temp, file))
      // B2-023：历史快照只保存文本状态，可能不含 opening-materials.json（图片资料较大）。
      // 子故事从快照继承 openingHash；引用快照缺失会让之后每一轮都被 E_RULE_INTEGRITY 拒绝。
      // 只有父目录中的开局资料能被历史 openingHash 证明为同一内容时才复用；无法证明时
      // 明确标记为缺失，让引用装配退回动态卡与账本回执，绝不静默采用父故事最新版本。
      const openingPath = join(temp, 'opening-materials.json')
      const historicalOpeningHash = typeof snapshotStory.openingHash === 'string' ? snapshotStory.openingHash : null
      if (existsSync(openingPath)) {
        const actualOpeningHash = createHash('sha256').update(readFileSync(openingPath)).digest('hex')
        if (historicalOpeningHash && actualOpeningHash !== historicalOpeningHash) throw new Error('历史快照的开局资料与 openingHash 不符，拒绝恢复。')
        story.openingHash = actualOpeningHash
      } else if (historicalOpeningHash) {
        const parentOpening = join(parentDir, 'opening-materials.json')
        if (existsSync(parentOpening)) {
          const rawOpening = readFileSync(parentOpening)
          if (createHash('sha256').update(rawOpening).digest('hex') === historicalOpeningHash) {
            writeFileSync(openingPath, rawOpening)
            story.openingHash = historicalOpeningHash
          }
        }
      }
      if (story.openingHash && !existsSync(openingPath)) {
        delete story.openingHash
        marker.unavailableHistory = [...new Set([...(marker.unavailableHistory ?? []), 'opening-materials.json'])]
      }
    } else {
      if (input.confirmedOpeningMaterials === true && input.openingMaterials && typeof input.openingMaterials === 'object' && !Array.isArray(input.openingMaterials)) {
        const sealed = JSON.stringify(input.openingMaterials)
        write(join(temp, 'opening-materials.json'), sealed)
        story.openingHash = createHash('sha256').update(sealed).digest('hex')
      } else {
        story.cardIds = prefixCards.map(card => card.id)
        story.cardId = prefixCards[0]?.id ?? null
        story.viewpointCardId = null
        story.playerCardId = null
        story.openingHash = undefined
        story.authorControl = { aliases: ['你', '我'], provenance: 'historical-opening-unavailable' }
      }
      for (const file of ['world.json', 'prologue.md']) {
        const confirmed = file === 'world.json' ? input.confirmedWorld === true && input.world && typeof input.world === 'object' && !Array.isArray(input.world) : input.confirmedPrologue === true && typeof input.prologueText === 'string'
        if (confirmed) write(join(temp, file), file === 'world.json' ? input.world : input.prologueText)
      }
      write(join(temp, 'state.md'), String(input.stateText))
      write(join(temp, 'scene.json'), input.scene ?? { time: '', location: '', light: '', sound: '', present: [] })
      marker.unavailableHistory = ['world.json', 'prologue.md', 'opening-materials.json'].filter(file => !existsSync(join(temp, file)))
    }
    for (const file of ['state.md', 'scene.json', 'world.json', 'prologue.md', 'opening-materials.json']) {
      if (existsSync(join(temp, file)) && lstatSync(join(temp, file)).isSymbolicLink()) throw new Error('快照含符号链接，拒绝恢复。')
    }
    // 状态档案只能来自切点快照；归属新分支/新 generation，且不得因复制而继承父线后续写入。
    const statePath = join(temp, 'character-state.json')
    const forkedState = json(statePath)
    if (forkedState) {
      forkedState.branchId = storyId
      forkedState.generation = generation
      forkedState.cutoffSeq = cutoffSeq
      write(statePath, forkedState)
    }
    // B3：历史切点的渠道/回执只属于切点；不能把父线切点后回执带进子线。
    const channelsPath = join(temp, 'channels.json')
    const forkedChannels = json(channelsPath)
    if (forkedChannels) {
      forkedChannels.branchId = storyId
      forkedChannels.generation = generation
      forkedChannels.cutoffSeq = cutoffSeq
      write(channelsPath, forkedChannels)
    }
    writeJsonl(join(temp, 'ledger.jsonl'), prefixLedger)
    writeJsonl(join(temp, 'proposals.jsonl'), prefixProposals)
    // P1-5：heard 证据属于账本前缀中的发言。按切点复制父线已验证的 pass（含审计 call），
    // 不继承父线切点之后的窗口、运行中的 queue 或快照；回执/动态卡仍按自身 cutoff 规则重建。
    marker.semanticCarry = copySemanticCarry(parentDir, temp, cutoffSeq)
    const historicalScoped = historicalReceipts.filter(receipt => receiptCutoff(receipt, prefixLedger, parentSessionId))
    const scopedCharacterHashes = new Set([...prefixReceipts, ...historicalScoped].filter(receipt => receipt.kind === 'character' && receipt.adopted).map(receipt => receipt.sha256))
    const receiptMap = new Map([...prefixReceipts, ...historicalScoped].map(receipt => [`${receipt.documentId}:${receipt.sha256}`, receipt]))
    const coreIds = new Set(prefixCards.map(card => card.id))
    for (const [key, receipt] of receiptMap) {
      if (receipt.adopted && ['body', 'supplement'].includes(receipt.kind) && (!coreIds.has(receipt.associatedCharacterId) || !scopedCharacterHashes.size)) receiptMap.delete(key)
    }
    write(join(temp, 'material-receipts.json'), { schema: 'sekai-material-receipts/1', receipts: [...receiptMap.values()] })
    write(join(temp, 'dynamic-cards.json'), { schema: 'sekai-dynamic-cards/1', cards: prefixCards })
    write(join(temp, 'story.json'), story)
    write(join(temp, 'fork-restore.json'), marker)
    if (!existsSync(dir)) renameSync(temp, dir)
    else {
      const previous = `${dir}.${process.pid}.previous`
      if (existsSync(previous)) rmSync(previous, { recursive: true })
      renameSync(dir, previous)
      try { renameSync(temp, dir); rmSync(previous, { recursive: true }) }
      catch (error) { if (existsSync(previous) && !existsSync(dir)) renameSync(previous, dir); throw error }
    }
    await service.rebuildStoryKnowledge(storyId)
    await service.writeBinding(childSessionId, storyId, { verifiedFork: true })
    return { status: 'restored', storyId, sessionId: childSessionId, parentStoryId: parentStory.id, atSeq, evidence }
  } catch (error) {
    if (existsSync(temp)) rmSync(temp, { recursive: true, force: true })
    throw error
  }
}

function jsonlFile(path) {
  try { return readFileSync(path, 'utf8').split('\n').filter(line => line.trim()).map(line => JSON.parse(line)) }
  catch { return [] }
}
