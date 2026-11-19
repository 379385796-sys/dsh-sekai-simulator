/**
 * M3-B2 · 历史前缀只读解析器定向测试（纯 node，确定性，零 Provider / 零写入子故事）。
 * 覆盖：正常前缀、无锚点、伪造来源、retract 时间歧义、开放切点、轮后独立事件、边界单调性。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  resolveHistoryPrefix, scanHistoryPrefixBoundaries, verifyAnchor,
  PREFIX_REFUSAL, HISTORY_PREFIX_SCHEMA,
} from '../history-prefix.js'
import { assertNoCutoffMapping, FORK_REFUSAL } from '../native-fork.js'
import { communicationHash } from '../communication.js'
import { makeFixture, writeLedgerRows, reread, DEFAULT_AT_SEQ } from './fixtures/history-prefix-fixture.mjs'

const clone = v => JSON.parse(JSON.stringify(v))
const base = f => ({ storyDir: f.storyDir, parentSessionId: f.parentSessionId, sessionEvents: f.sessionEvents })
const resolve = (f, atSeq = DEFAULT_AT_SEQ, extra = {}) => resolveHistoryPrefix({ ...base(f), atSeq, ...extra })
const resolveNoSession = (f, atSeq = DEFAULT_AT_SEQ) => resolveHistoryPrefix({ storyDir: f.storyDir, parentSessionId: f.parentSessionId, atSeq })

/** 重算 seal：模拟蓄意自洽伪造（哈希无密钥，攻击者可以做到）。 */
const reseal = c => { const { seal, ...body } = c; return { ...body, seal: communicationHash(body) } }
function mutate(f, seq, fn) {
  const rows = reread(f.storyDir).map(r => (r.seq === seq ? fn(clone(r)) : r))
  writeLedgerRows(f.storyDir, rows)
  return rows
}
function dirDigest(dir) {
  const parts = readdirSync(dir).sort().map(name => {
    try { return `${name}:${readFileSync(join(dir, name)).toString('base64')}` } catch { return `${name}:dir` }
  })
  return createHash('sha256').update(parts.join('|')).digest('hex')
}

// ── A. 正常前缀与只读性 ───────────────────────────────────────────────────

test('正常前缀：ok=true / N=5 / 5 行原始账本，含排除项与无法证明项', () => {
  const f = makeFixture()
  const r = resolve(f)
  assert.equal(r.ok, true)
  assert.equal(r.schema, HISTORY_PREFIX_SCHEMA)
  assert.equal(r.N, 5)
  assert.deepEqual(r.prefix.seqs, [1, 2, 3, 4, 5])
  assert.equal(r.excluded.length, 1)
  assert.equal(r.excluded[0].reason, 'EXPLICITLY_AFTER_CUTOFF')
  assert.ok(r.unprovable.length >= 3)
  assert.equal(r.completeness.corrupt, 0)
  assert.equal(r.completeness.seqContiguous, true)
  assert.equal(r.completeness.anchorsVerified, 2)
  assert.equal(r.completeness.anchorsRejected, 0)
})

test('只读性：解析前后父故事目录逐字节不变（不写子故事、不复制任何文件）', () => {
  const f = makeFixture()
  const before = dirDigest(f.storyDir)
  resolve(f)
  resolveNoSession(f)
  scanHistoryPrefixBoundaries(base(f), [2, 9, 20])
  assert.equal(dirDigest(f.storyDir), before)
  assert.deepEqual(readdirSync(f.storyDir), ['ledger.jsonl', 'proposals.jsonl'])
})

test('前缀是 append-only 原始行；currentStateApplied=false，未应用当前撤回状态', () => {
  const f = makeFixture()
  const r = resolve(f)
  assert.equal(r.prefix.currentStateApplied, false)
  assert.ok(r.prefix.note.includes('未调用 activeEvents()'))
  assert.equal(r.prefix.events.every(e => Number.isInteger(e.seq) && e.status === 'committed'), true)
  assert.equal(r.retracts.currentStateApplied, false)
})

test('明确区分「可安全查询的历史前缀」与「可以完整恢复的故事状态」', () => {
  const f = makeFixture()
  const r = resolve(f)
  // 输出只含账本行，不含 state/scene/knowledge/队列/批次/快照内容。
  assert.equal(r.restoredState, undefined)
  assert.equal(r.scene, undefined)
  assert.equal(r.knowledge, undefined)
  assert.equal(r.semanticQueue, undefined)
  assert.equal(r.prefix.events.every(e => e.kind !== undefined && e.id !== undefined), true)
  assert.ok(r.prefix.note.includes('不代表可完整恢复的故事状态'))
})

test('可信级别：提供 Session 快照为 host-cross-checked，否则 ledger-self-consistent', () => {
  const f = makeFixture()
  assert.equal(resolve(f).verification.level, 'host-cross-checked')
  const noSession = resolveNoSession(f)
  assert.equal(noSession.ok, true)
  assert.equal(noSession.verification.level, 'ledger-self-consistent')
  assert.equal(noSession.verification.hostWitness, 'not-independently-verified')
  assert.ok(noSession.verification.trustNote.includes('无密钥哈希'))
})

test('锚点 seal 与 drift 均真实重算通过，不是仅凭字段存在', () => {
  const f = makeFixture()
  const r = resolve(f)
  assert.equal(r.anchors.length, 2)
  assert.equal(r.anchors.every(a => a.sealVerified === true && a.driftVerified === true), true)
  assert.deepEqual(r.anchors.map(a => [a.nativeSeq, a.ledgerSeq, a.seq]), [[3, 0, 1], [9, 5, 6]])
  const row = reread(f.storyDir).find(e => e.seq === 1)
  const v = verifyAnchor(row, { storyId: f.storyId, parentSessionId: f.parentSessionId, sessionEvents: f.sessionEvents })
  assert.equal(v.ok, true)
  assert.deepEqual(v.failures, [])
  assert.deepEqual(v.crossFailures, [])
})

// ── B. 伪造来源 / 来源一致性 ──────────────────────────────────────────────

test('伪造 ledgerSeq → 拒绝（SEAL_MISMATCH + WATERMARK_MISMATCH，并触发来源漂移）', () => {
  const f = makeFixture()
  mutate(f, 1, r => { r.evidence.communication.request.ledgerSeq = 2; return r })
  const r = resolveNoSession(f)
  assert.equal(r.ok, false)
  assert.ok([PREFIX_REFUSAL.ANCHOR_PROVENANCE, PREFIX_REFUSAL.SOURCE_DRIFT].includes(r.refusal.code))
  const codes = r.refusal.detail.rejectedAnchors[0].failures.map(x => x.code)
  assert.ok(codes.includes('SEAL_MISMATCH'))
  assert.ok(codes.includes('WATERMARK_MISMATCH'))
  assert.ok(codes.includes('DRIFT_LEDGER_SEQ'))
})

test('伪造 sessionId → 拒绝 SOURCE_DRIFT', () => {
  const f = makeFixture()
  mutate(f, 1, r => { r.evidence.communication.request.sessionId = 'session-forged'; return r })
  const r = resolveNoSession(f)
  assert.equal(r.ok, false)
  assert.equal(r.refusal.code, PREFIX_REFUSAL.SOURCE_DRIFT)
  const codes = r.refusal.detail.rejectedAnchors[0].failures.map(x => x.code)
  assert.ok(codes.includes('SESSION_ID_MISMATCH'))
  assert.ok(codes.includes('SEAL_MISMATCH'))
})

test('伪造 seal 本身 → 拒绝 SEAL_MISMATCH', () => {
  const f = makeFixture()
  mutate(f, 6, r => { r.evidence.communication.seal = 'deadbeef'; return r })
  const r = resolveNoSession(f)
  assert.equal(r.ok, false)
  assert.ok(r.refusal.detail.rejectedAnchors[0].failures.some(x => x.code === 'SEAL_MISMATCH'))
})

test('伪造 status=bound 但 reason 非空 → 拒绝（且 seal 不匹配）', () => {
  const f = makeFixture()
  mutate(f, 1, r => { r.evidence.communication.status = 'review'; r.evidence.communication.reason = 'request-recording-source-drift'; return r })
  const r = resolveNoSession(f)
  assert.equal(r.ok, false)
  assert.ok(r.refusal.detail.rejectedAnchors[0].failures.some(x => x.code === 'NOT_BOUND'))
})

test('来源漂移：recording.sceneVersion 被篡改 → DRIFT_SCENE_VERSION + seal 不匹配', () => {
  const f = makeFixture()
  mutate(f, 1, r => { r.evidence.communication.recording.sceneVersion = 9; return r })
  const r = resolveNoSession(f)
  assert.equal(r.ok, false)
  assert.ok(r.refusal.detail.rejectedAnchors[0].failures.some(x => x.code === 'DRIFT_SCENE_VERSION'))
})

test('completion.turnSeq 与 evidence 不一致 → 拒绝 TURN_SEQ_MISMATCH', () => {
  const f = makeFixture()
  mutate(f, 6, r => { r.evidence.communication.completion.turnSeq = 99; return r })
  const r = resolveNoSession(f)
  assert.equal(r.ok, false)
  assert.ok(r.refusal.detail.rejectedAnchors[0].failures.some(x => x.code === 'TURN_SEQ_MISMATCH'))
})

test('自洽伪造（重算 seal）仅凭账本无法识破，Session 快照交叉校验将其拒绝', () => {
  const f = makeFixture()
  // 伪造 context 消息 id 并重算 seal：账本内所有自洽校验仍通过，
  // 但宿主会话快照里找不到该 context 消息 → 交叉校验失败。
  mutate(f, 6, r => { r.evidence.communication.request.requestMessage.id = 'ctx-forged'; r.evidence.communication = reseal(r.evidence.communication); return r })
  const noSession = resolveNoSession(f)
  assert.equal(noSession.ok, true)
  assert.equal(noSession.verification.level, 'ledger-self-consistent')
  const withSession = resolve(f)
  assert.equal(withSession.ok, false)
  assert.equal(withSession.refusal.code, PREFIX_REFUSAL.ANCHOR_PROVENANCE)
  const cross = withSession.refusal.detail.rejectedAnchors[0].crossFailures.map(x => x.code)
  assert.ok(cross.includes('CONTEXT_MESSAGE_NOT_FOUND'))
})

test('证据冲突：同一 nativeSeq 对应多个 ledgerSeq → EVIDENCE_CONFLICT', () => {
  const f = makeFixture()
  mutate(f, 6, r => { r.evidence.communication.request.nativeSeq = 3; r.evidence.communication = reseal(r.evidence.communication); return r })
  const r = resolveNoSession(f)
  assert.equal(r.ok, false)
  assert.equal(r.refusal.code, PREFIX_REFUSAL.EVIDENCE_CONFLICT)
  assert.ok(r.refusal.detail.conflicts.some(c => c.kind === 'same-native-seq-multiple-ledger-seq'))
})

// ── C. 无锚点 / 边界不完整 / M3-A 闸门 ────────────────────────────────────

test('无锚点 → NO_TRUSTED_ANCHOR，前缀为空', () => {
  const f = makeFixture({ noAnchors: true })
  const r = resolve(f)
  assert.equal(r.ok, false)
  assert.equal(r.refusal.code, PREFIX_REFUSAL.NO_TRUSTED_ANCHOR)
  assert.equal(r.prefix.events.length, 0)
  assert.equal(r.N, null)
})

test('所有锚点晚于 atSeq → NO_TRUSTED_ANCHOR', () => {
  const f = makeFixture()
  const r = resolve(f, 2)
  assert.equal(r.ok, false)
  assert.equal(r.refusal.code, PREFIX_REFUSAL.NO_TRUSTED_ANCHOR)
})

test('坏行 → LEDGER_BOUNDARY_INCOMPLETE', () => {
  const f = makeFixture()
  writeLedgerRows(f.storyDir, reread(f.storyDir), { corruptLine: '{ broken json' })
  const r = resolve(f)
  assert.equal(r.ok, false)
  assert.equal(r.refusal.code, PREFIX_REFUSAL.LEDGER_BOUNDARY_INCOMPLETE)
})

test('seq 缺口 → LEDGER_BOUNDARY_INCOMPLETE', () => {
  const f = makeFixture()
  const rows = reread(f.storyDir).filter(e => e.seq !== 4)
  writeLedgerRows(f.storyDir, rows)
  const r = resolve(f)
  assert.equal(r.ok, false)
  assert.equal(r.refusal.code, PREFIX_REFUSAL.LEDGER_BOUNDARY_INCOMPLETE)
  assert.ok(r.refusal.detail.failures.some(x => x.kind === 'seq-gap-or-reorder'))
})

test('重复 id → LEDGER_BOUNDARY_INCOMPLETE', () => {
  const f = makeFixture()
  mutate(f, 4, r => { r.id = 'e-000002'; return r })
  const r = resolve(f)
  assert.equal(r.ok, false)
  assert.equal(r.refusal.code, PREFIX_REFUSAL.LEDGER_BOUNDARY_INCOMPLETE)
  assert.ok(r.refusal.detail.failures.some(x => x.kind === 'duplicate-id'))
})

test('storyId 漂移 → LEDGER_BOUNDARY_INCOMPLETE', () => {
  const f = makeFixture()
  mutate(f, 2, r => { r.storyId = 'story-other'; return r })
  const r = resolve(f)
  assert.equal(r.ok, false)
  assert.equal(r.refusal.code, PREFIX_REFUSAL.LEDGER_BOUNDARY_INCOMPLETE)
  assert.ok(r.refusal.detail.failures.some(x => x.kind === 'story-id-drift'))
})

test('非法输入（atSeq / parentSessionId / storyDir）→ INVALID_INPUT', () => {
  const f = makeFixture()
  for (const bad of [-1, 1.5, '9', undefined]) {
    assert.equal(resolveHistoryPrefix({ ...base(f), atSeq: bad }).refusal.code, PREFIX_REFUSAL.INVALID_INPUT)
  }
  assert.equal(resolveHistoryPrefix({ storyDir: f.storyDir, atSeq: 9, parentSessionId: '' }).refusal.code, PREFIX_REFUSAL.INVALID_INPUT)
  assert.equal(resolveHistoryPrefix({ atSeq: 9, parentSessionId: f.parentSessionId }).refusal.code, PREFIX_REFUSAL.INVALID_INPUT)
})

test('M3-A 拒绝闸门保留：切点映射字段 → E_CUTOFF_MAPPING_UNPROVABLE', () => {
  const f = makeFixture()
  const r = resolveHistoryPrefix({ ...base(f), atSeq: 9, ledgerCutoffSeq: 5 })
  assert.equal(r.ok, false)
  assert.equal(r.refusal.code, PREFIX_REFUSAL.CUTOFF_MAPPING)
  assert.equal(r.refusal.code, FORK_REFUSAL.CUTOFF_MAPPING_UNPROVABLE)
  assert.equal(r.m3aGate.includes('assertNoCutoffMapping'), true)
  assert.throws(() => assertNoCutoffMapping({ inheritLedger: true }), e => e.code === FORK_REFUSAL.CUTOFF_MAPPING_UNPROVABLE)
})

// ── D. retract 语义 ───────────────────────────────────────────────────────

test('默认：seq>N 的撤回归 UNDETERMINED_TIMING，指向前缀外不触发拒绝', () => {
  const f = makeFixture()
  const r = resolve(f)
  assert.equal(r.ok, true)
  assert.equal(r.retracts.undeterminedTiming.length, 1)
  assert.equal(r.retracts.undeterminedTiming[0].class, 'UNDETERMINED_TIMING')
  assert.equal(r.retracts.provableAfterCutoff.length, 0)
  assert.equal(r.retracts.undeterminedHittingPrefix.length, 0)
})

test('时间无法确定的撤回指向前缀内 → RETRACT_AMBIGUOUS 整体拒绝', () => {
  const f = makeFixture({ retractHitsPrefix: true })
  const r = resolve(f)
  assert.equal(r.ok, false)
  assert.equal(r.refusal.code, PREFIX_REFUSAL.RETRACT_AMBIGUOUS)
  assert.equal(r.prefix.events.length, 0)
  assert.equal(r.refusal.detail.ambiguousRetracts.length, 1)
  assert.ok(r.refusal.detail.ambiguousRetracts[0].supersedes === f.e1Id)
})

test('前缀内撤回 → PROVABLE_BEFORE_CUTOFF；原始撤回行与被撤回事件都在前缀里', () => {
  const f = makeFixture({ fifthRow: 'retract', retract: 'none' })
  const r = resolve(f)
  assert.equal(r.ok, true)
  assert.equal(r.retracts.provableBeforeCutoff.length, 1)
  assert.equal(r.retracts.provableBeforeCutoff[0].class, 'PROVABLE_BEFORE_CUTOFF')
  assert.equal(r.prefix.retractsWithinPrefix.length, 1)
  assert.ok(r.prefix.events.some(e => e.kind === 'retract'))
  assert.ok(r.prefix.events.some(e => e.id === f.e1Id), '被撤回的事件仍作为原始行保留')
  assert.equal(r.prefix.currentStateApplied, false)
})

test('当前 schema 下无法证明任何撤回「确定在切点之后」，并明确标注限制', () => {
  const f = makeFixture()
  const r = resolve(f, 20)
  // atSeq=20 时仍无更晚锚点，撤回仍在 N=5 之外且无 Session 凭据。
  assert.equal(r.ok, true)
  assert.equal(r.retracts.provableAfterCutoff.length, 0)
  assert.equal(r.retracts.undeterminedTiming.length, 1)
  assert.ok(r.retracts.note.includes('无 Session 域凭据'))
  assert.equal(r.retracts.currentStateApplied, false)
})

test('不得把父故事当前状态误当作历史切点状态（不归约 activeEvents）', () => {
  const f = makeFixture({ fifthRow: 'retract', retract: 'none' })
  const r = resolve(f)
  const e1 = r.prefix.events.find(e => e.id === f.e1Id)
  assert.ok(e1)
  assert.equal(e1.status, 'committed', '原始行状态未被当前撤回归约改写')
  assert.ok(r.retracts.warning.includes('不等于切点时刻的历史状态'))
})

// ── E. 开放切点 / 轮后独立事件 ────────────────────────────────────────────

test('开放切点 atSeq=9：turn2 请求已发出、正文未完成，保守前缀不纳入', () => {
  const f = makeFixture()
  const r = resolve(f, 9)
  assert.equal(r.ok, true)
  assert.equal(r.N, 5)
  assert.equal(r.boundary.openCut.length, 1)
  assert.equal(r.boundary.openCut[0].nativeSeq, 9)
  assert.equal(r.boundary.openCut[0].turnSeq, 11)
  assert.equal(r.prefix.events.some(e => e.id === f.e6Id), false)
})

test('开放切点 atSeq=10（assistant 之后、turn/end 之前）仍检出且 N 不变', () => {
  const f = makeFixture()
  const r = resolve(f, 10)
  assert.equal(r.ok, true)
  assert.equal(r.N, 5)
  assert.equal(r.boundary.openCut.length, 1)
  assert.equal(r.excluded.some(e => e.id === f.e6Id), true)
})

test('轮后独立事件（M2 C-09）：只接受显式 atSeq，不推断默认切点', () => {
  const f = makeFixture({ extraIndependentEvent: true })
  const r = resolve(f, 15)
  assert.equal(r.ok, true)
  assert.equal(r.N, 5, '不因轮后独立事件外推边界')
  assert.ok(r.boundary.afterTurnIndependentEvents.some(e => e.type === 'session/title'))
  assert.ok(r.boundary.note.includes('不推断'))
  const withFlag = resolveHistoryPrefix({ ...base(f), atSeq: 15, useDefaultBoundary: true })
  assert.equal(withFlag.N, 5)
})

test('显式 atSeq 下前缀永不纳入 messageSeq>atSeq 的正文', () => {
  const f = makeFixture()
  for (const a of [2, 3, 5, 9, 10, 11, 20]) {
    const r = resolve(f, a)
    if (!r.ok) continue
    const bad = r.prefix.events.filter(e => e.evidence?.sessionId === f.parentSessionId && Number(e.evidence?.messageSeq) > a)
    assert.equal(bad.length, 0, `atSeq=${a} 前缀不得含切点后正文`)
  }
})

// ── F. 边界单调性 ─────────────────────────────────────────────────────────

test('边界扫描 2..20：N 单调不减、null→0→5、永不外推', () => {
  const f = makeFixture()
  const rows = scanHistoryPrefixBoundaries(base(f), [2, 3, 4, 5, 8, 9, 10, 11, 12, 14, 20])
  assert.equal(rows.find(r => r.atSeq === 2).N, null)
  assert.equal(rows.find(r => r.atSeq === 3).N, 0)
  assert.equal(rows.find(r => r.atSeq === 9).N, 5)
  assert.equal(rows.find(r => r.atSeq === 20).N, 5)
  const defined = rows.filter(r => r.N !== null).map(r => r.N)
  for (let i = 1; i < defined.length; i += 1) assert.ok(defined[i] >= defined[i - 1], 'N 必须单调不减')
})

test('被拒绝的 atSeq 一律返回空前缀，不产生部分结果', () => {
  const f = makeFixture()
  const rows = scanHistoryPrefixBoundaries(base(f), [0, 1, 2])
  for (const row of rows) {
    assert.equal(row.ok, false)
    assert.equal(row.prefixRows, 0)
    assert.equal(row.N, null)
  }
})
