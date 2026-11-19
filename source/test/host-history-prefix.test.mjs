/**
 * M3-B3 · 宿主交叉验证闸门定向测试（纯 node，确定性，零 Provider / 零写入子故事）。
 *
 * 覆盖：
 *  A. 可信宿主读取路径（品牌、指纹、身份核对、失败分支）。
 *  B. 闸门拒绝（调用方自提交事件/证据、未知会话、身份不符、M3-A 闸门保留）。
 *  C. 正常宿主交叉验证（host-cross-checked + 授权）。
 *  D. 严格区分「仅凭账本」与「宿主交叉验证」——纯解析器不得自我授权。
 *  E. 伪造 / 来源漂移 / 错误会话 / 错误切点的拒绝。
 *  F. 只读性。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  resolveHistoryPrefixFromHost as unboundResolve,
  authorizeHistoryInheritance,
  HOST_PREFIX_REFUSAL,
  HOST_PREFIX_SCHEMA,
} from '../host-history-prefix.js'
import {
  readHostSessionEvidence,
  snapshotFingerprint,
  HOST_EVIDENCE_BRAND,
  HOST_EVIDENCE_REFUSAL,
  HOST_EVIDENCE_SOURCE,
  HostEvidenceError,
} from '../host-session-evidence.js'
import { resolveHistoryPrefix } from '../history-prefix.js'
import { communicationHash } from '../communication.js'
import { excerpt } from '../store.js'
import { makeFixture, writeLedgerRows, reread, DEFAULT_AT_SEQ, LONG_REPLY2, REPLY2 } from './fixtures/history-prefix-fixture.mjs'
import { Context, Service } from '@deepseek-ai/cordis'
import { RoleplayLabService } from '../index.js'

// Existing gate matrix now runs through a constructed SEKAI service, using
// deterministic registry services instead of accepting ctx in the request.
function serviceFor(host) {
  const ctx = new Context()
  class Agents extends Service { constructor(c) { super(c, 'agents'); this.get = id => host.agents?.get(id) } }
  class Sessions extends Service { constructor(c) { super(c, 'sessions'); this.get = id => host.get?.('sessions')?.get(id) } }
  new Agents(ctx); new Sessions(ctx)
  return new RoleplayLabService(ctx, { dataDir: process.env.TEMP }, () => ({ active: [] }))
}
function resolveHistoryPrefixFromHost({ ctx, ...input }) {
  return serviceFor(ctx).resolveHistoryPrefixFromHost(input)
}

test('M3-B4-A external ctx, service lookalikes and forged result never authorize', () => {
  const f = makeFixture(), ctx = fakeHost({ [f.parentSessionId]: hostSession(f.parentSessionId, f.sessionEvents) })
  const input = { storyDir: f.storyDir, parentSessionId: f.parentSessionId, atSeq: DEFAULT_AT_SEQ }
  for (const r of [unboundResolve({ ...input, ctx }), unboundResolve(input, { ctx }),
    unboundResolve(input, Object.assign(Object.create(RoleplayLabService.prototype), { ctx })),
    serviceFor(ctx).resolveHistoryPrefixFromHost({ ...input, ctx })]) {
    assert.equal(r.ok, false); assert.equal(r.refusal.code, HOST_PREFIX_REFUSAL.UNTRUSTED_CONTEXT)
    assert.equal(r.N, null); assert.deepEqual(r.prefix.events, [])
    assert.equal(authorizeHistoryInheritance(r).authorized, false)
  }
})

test('M3-B4-A missing second registry fails closed', () => {
  const f = makeFixture(), ctx = fakeHost({ [f.parentSessionId]: hostSession(f.parentSessionId, f.sessionEvents) }, { sameRegistry: false })
  const r = serviceFor(ctx).resolveHistoryPrefixFromHost({ storyDir: f.storyDir, parentSessionId: f.parentSessionId, atSeq: DEFAULT_AT_SEQ })
  assert.equal(r.ok, false); assert.equal(r.refusal.code, HOST_PREFIX_REFUSAL.HOST_SESSION_UNAVAILABLE)
})

test('M3-B4-A knowledge source lookup works after restore without captured weak references', () => {
  const f = makeFixture({ longReply: true, retract: 'none' })
  // The history parser fixture uses compact scene labels; deriveCommunication
  // requires the production field labels. Keep its absent state frame deliberate.
  const row = f.rows.find(e => e.id === f.e6Id), c = row.evidence.communication, r = c.request
  r.sceneText = `时间：${r.scene.time}\n地点：${r.scene.location}\n光：${r.scene.light}\n声：${r.scene.sound}\n在场：${r.scene.present.join('、')}`
  r.sceneHash = communicationHash(r.sceneText); r.requestMessage.text = r.sceneText
  r.requestMessage.source.textHash = communicationHash(r.requestMessage.text)
  f.sessionEvents.find(e => e.seq === 7).data.content[0].text = r.requestMessage.text
  const { seal, ...body } = c; c.seal = communicationHash(body); writeLedgerRows(f.storyDir, f.rows)
  const service = serviceFor(fakeHost({ [f.parentSessionId]: hostSession(f.parentSessionId, f.sessionEvents) }))
  service.storyMeta = () => ({ id: f.storyId }); service.storyDir = () => f.storyDir
  service.castOf = () => []; service.sessionForStory = () => f.parentSessionId
  assert.equal(service.evidenceSessions, undefined)
  const diagnostic = service.rebuildStoryKnowledge(f.storyId).learningDiagnostics.find(e => e.eventId === f.e6Id)
  // This parser fixture intentionally has no state frame. Reaching that guard
  // proves full-body provenance passed without changing the cognition decision.
  assert.equal(diagnostic.reason, 'request-state-frame-unavailable')
})

const clone = v => JSON.parse(JSON.stringify(v))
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

/** 确定性注册表夹具；不作为生产信任根，授权测试由真实服务构造器接线。 */
function fakeHost(sessions, { sameRegistry = true } = {}) {
  return {
    agents: {
      get(id) {
        const s = sessions[String(id)]
        return s ? { session: s } : undefined
      },
    },
    // 宿主的第二个会话注册表；双注册表必须解析出同一个会话对象。
    get: name => (name === 'sessions'
      ? { get: id => (sameRegistry ? sessions[String(id)] : undefined) }
      : undefined),
  }
}
const hostSession = (id, events) => ({
  id,
  header: { version: 4, id },
  snapshotEvents: () => events,
})

// ── A. 可信宿主读取路径 ────────────────────────────────────────────────────

test('A1 宿主读取路径产出带品牌与指纹的证据', () => {
  const f = makeFixture()
  const ctx = fakeHost({ [f.parentSessionId]: hostSession(f.parentSessionId, f.sessionEvents) })
  const evidence = readHostSessionEvidence(ctx, f.parentSessionId)
  assert.equal(evidence.brand, HOST_EVIDENCE_BRAND)
  assert.equal(evidence.source, HOST_EVIDENCE_SOURCE)
  assert.equal(evidence.sessionId, f.parentSessionId)
  assert.equal(evidence.eventCount, f.sessionEvents.length)
  assert.equal(evidence.fingerprint, snapshotFingerprint(f.sessionEvents))
  assert.ok(evidence.fingerprint && evidence.fingerprint.length === 64)
})

test('A2 会话未加载 → SESSION_NOT_LOADED', () => {
  const f = makeFixture()
  const ctx = fakeHost({})
  assert.throws(() => readHostSessionEvidence(ctx, f.parentSessionId), e =>
    e instanceof HostEvidenceError && e.code === HOST_EVIDENCE_REFUSAL.SESSION_NOT_LOADED)
})

test('A3 宿主返回的会话身份与请求不一致 → SESSION_IDENTITY_MISMATCH', () => {
  const f = makeFixture()
  const ctx = fakeHost({ [f.parentSessionId]: hostSession('session-other', f.sessionEvents) })
  assert.throws(() => readHostSessionEvidence(ctx, f.parentSessionId), e =>
    e instanceof HostEvidenceError && e.code === HOST_EVIDENCE_REFUSAL.SESSION_IDENTITY_MISMATCH)
})

test('A4 header 身份漂移 → SESSION_IDENTITY_MISMATCH', () => {
  const f = makeFixture()
  const ctx = fakeHost({ [f.parentSessionId]: { id: f.parentSessionId, header: { id: 'session-x' }, snapshotEvents: () => f.sessionEvents } })
  assert.throws(() => readHostSessionEvidence(ctx, f.parentSessionId), e =>
    e instanceof HostEvidenceError && e.code === HOST_EVIDENCE_REFUSAL.SESSION_IDENTITY_MISMATCH)
})

test('A5 宿主 Session 无 snapshotEvents → SESSION_API_MISSING', () => {
  const ctx = fakeHost({ 's1': { id: 's1', header: { id: 's1' } } })
  assert.throws(() => readHostSessionEvidence(ctx, 's1'), e =>
    e instanceof HostEvidenceError && e.code === HOST_EVIDENCE_REFUSAL.SESSION_API_MISSING)
})

test('A6 宿主上下文不可用 → CONTEXT_UNAVAILABLE', () => {
  assert.throws(() => readHostSessionEvidence(null, 's1'), e =>
    e instanceof HostEvidenceError && e.code === HOST_EVIDENCE_REFUSAL.CONTEXT_UNAVAILABLE)
})

// ── B. 闸门拒绝 ────────────────────────────────────────────────────────────

test('B1 调用方自提交 sessionEvents → E_UNTRUSTED_SESSION_EVENTS，且无前缀', () => {
  const f = makeFixture()
  const ctx = fakeHost({ [f.parentSessionId]: hostSession(f.parentSessionId, f.sessionEvents) })
  const r = resolveHistoryPrefixFromHost({
    ctx, storyDir: f.storyDir, atSeq: DEFAULT_AT_SEQ, parentSessionId: f.parentSessionId,
    sessionEvents: f.sessionEvents,
  })
  assert.equal(r.ok, false)
  assert.equal(r.refusal.code, HOST_PREFIX_REFUSAL.UNTRUSTED_SESSION_EVENTS)
  assert.equal(r.prefix.events.length, 0)
  assert.equal(r.N, null)
  assert.equal(r.authorization.granted, false)
  assert.equal(authorizeHistoryInheritance(r).authorized, false)
})

test('B2 调用方自提交 hostEvidence → E_UNTRUSTED_HOST_EVIDENCE', () => {
  const f = makeFixture()
  const ctx = fakeHost({ [f.parentSessionId]: hostSession(f.parentSessionId, f.sessionEvents) })
  const r = resolveHistoryPrefixFromHost({
    ctx, storyDir: f.storyDir, atSeq: DEFAULT_AT_SEQ, parentSessionId: f.parentSessionId,
    hostEvidence: { brand: HOST_EVIDENCE_BRAND, events: f.sessionEvents },
  })
  assert.equal(r.ok, false)
  assert.equal(r.refusal.code, HOST_PREFIX_REFUSAL.UNTRUSTED_HOST_EVIDENCE)
  assert.equal(r.prefix.events.length, 0)
})

test('B3 会话不在宿主内 → E_HOST_SESSION_UNAVAILABLE', () => {
  const f = makeFixture()
  const ctx = fakeHost({})
  const r = resolveHistoryPrefixFromHost({
    ctx, storyDir: f.storyDir, atSeq: DEFAULT_AT_SEQ, parentSessionId: f.parentSessionId,
  })
  assert.equal(r.ok, false)
  assert.equal(r.refusal.code, HOST_PREFIX_REFUSAL.HOST_SESSION_UNAVAILABLE)
  assert.equal(r.prefix.events.length, 0)
})

test('B4 身份不符 → E_HOST_SESSION_IDENTITY_MISMATCH', () => {
  const f = makeFixture()
  const ctx = fakeHost({ [f.parentSessionId]: hostSession('session-other', f.sessionEvents) })
  const r = resolveHistoryPrefixFromHost({
    ctx, storyDir: f.storyDir, atSeq: DEFAULT_AT_SEQ, parentSessionId: f.parentSessionId,
  })
  assert.equal(r.ok, false)
  assert.equal(r.refusal.code, HOST_PREFIX_REFUSAL.HOST_SESSION_IDENTITY_MISMATCH)
})

test('B5 M3-A 拒绝闸门在宿主路径上原样保留 → E_CUTOFF_MAPPING_UNPROVABLE', () => {
  const f = makeFixture()
  const ctx = fakeHost({ [f.parentSessionId]: hostSession(f.parentSessionId, f.sessionEvents) })
  const r = resolveHistoryPrefixFromHost({
    ctx, storyDir: f.storyDir, atSeq: DEFAULT_AT_SEQ, parentSessionId: f.parentSessionId,
    ledgerCutoffSeq: 3,
  })
  assert.equal(r.ok, false)
  assert.equal(r.refusal.code, 'E_CUTOFF_MAPPING_UNPROVABLE')
  assert.equal(r.prefix.events.length, 0)
})

// ── C. 正常宿主交叉验证 ────────────────────────────────────────────────────

test('C1 宿主交叉验证通过：level=host-cross-checked 且授权通过', () => {
  const f = makeFixture()
  const ctx = fakeHost({ [f.parentSessionId]: hostSession(f.parentSessionId, f.sessionEvents) })
  const r = resolveHistoryPrefixFromHost({
    ctx, storyDir: f.storyDir, atSeq: DEFAULT_AT_SEQ, parentSessionId: f.parentSessionId,
  })
  assert.equal(r.ok, true)
  assert.equal(r.schema, HOST_PREFIX_SCHEMA)
  assert.equal(r.verification.level, 'host-cross-checked')
  assert.equal(r.authorization.granted, true)
  assert.equal(r.N, 5)
  assert.deepEqual(r.prefix.seqs, [1, 2, 3, 4, 5])
  assert.equal(r.hostEvidence.brand, HOST_EVIDENCE_BRAND)
  assert.equal(r.hostEvidence.sessionId, f.parentSessionId)
  const gate = authorizeHistoryInheritance(r)
  assert.equal(gate.authorized, true)
  assert.equal(gate.sessionId, f.parentSessionId)
})

test('C2 宿主证据指纹与实际读取的快照一致（证明用的是同一份读到的证据）', () => {
  const f = makeFixture()
  const ctx = fakeHost({ [f.parentSessionId]: hostSession(f.parentSessionId, f.sessionEvents) })
  const r = resolveHistoryPrefixFromHost({
    ctx, storyDir: f.storyDir, atSeq: DEFAULT_AT_SEQ, parentSessionId: f.parentSessionId,
  })
  assert.equal(r.hostEvidence.fingerprint, snapshotFingerprint(f.sessionEvents))
  assert.equal(r.hostEvidence.eventCount, f.sessionEvents.length)
})

test('C3 授权闸门独立可测：解析器结果缺品牌证据 → 不授权', () => {
  const f = makeFixture()
  const raw = resolveHistoryPrefix({
    storyDir: f.storyDir, atSeq: DEFAULT_AT_SEQ, parentSessionId: f.parentSessionId,
    sessionEvents: f.sessionEvents,
  })
  assert.equal(raw.ok, true)
  assert.equal(raw.verification.level, 'host-cross-checked')
  assert.equal(authorizeHistoryInheritance(raw).authorized, false)
  assert.equal(authorizeHistoryInheritance(raw).code, HOST_PREFIX_REFUSAL.HOST_EVIDENCE_REQUIRED)
})

// ── D. 严格区分「仅凭账本」与「宿主交叉验证」 ──────────────────────────────

test('D1 无宿主证据（仅凭账本）→ level=ledger-self-consistent，绝不授权', () => {
  const f = makeFixture()
  const raw = resolveHistoryPrefix({
    storyDir: f.storyDir, atSeq: DEFAULT_AT_SEQ, parentSessionId: f.parentSessionId,
  })
  assert.equal(raw.ok, true)
  assert.equal(raw.verification.level, 'ledger-self-consistent')
  assert.equal(raw.verification.hostWitness, 'not-independently-verified')
  const gate = authorizeHistoryInheritance(raw)
  assert.equal(gate.authorized, false)
  assert.equal(gate.code, HOST_PREFIX_REFUSAL.HOST_EVIDENCE_REQUIRED)
})

test('D2 调用方自造事件快照能让纯解析器自认 host-cross-checked，但仍无法获得授权', () => {
  const f = makeFixture()
  const forgedEvents = f.sessionEvents.map(e => ({ ...e }))
  const raw = resolveHistoryPrefix({
    storyDir: f.storyDir, atSeq: DEFAULT_AT_SEQ, parentSessionId: f.parentSessionId,
    sessionEvents: forgedEvents,
  })
  assert.equal(raw.verification.level, 'host-cross-checked')
  assert.equal(authorizeHistoryInheritance(raw).authorized, false)
})

// ── E. 伪造 / 漂移 / 错误会话 / 错误切点 ───────────────────────────────────

test('E1 自洽伪造账本（重算 seal）被宿主交叉验证拒绝', () => {
  const f = makeFixture()
  mutate(f, 6, r => {
    r.evidence.communication.request.requestMessage.id = 'ctx-forged'
    r.evidence.communication = reseal(r.evidence.communication)
    return r
  })
  const ctx = fakeHost({ [f.parentSessionId]: hostSession(f.parentSessionId, f.sessionEvents) })
  const r = resolveHistoryPrefixFromHost({
    ctx, storyDir: f.storyDir, atSeq: DEFAULT_AT_SEQ, parentSessionId: f.parentSessionId,
  })
  assert.equal(r.ok, false)
  assert.equal(r.refusal.code, 'E_ANCHOR_PROVENANCE_INVALID')
  assert.equal(r.prefix.events.length, 0)
  assert.equal(authorizeHistoryInheritance(r).authorized, false)
})

test('E2 伪造 seal → 拒绝', () => {
  const f = makeFixture()
  mutate(f, 6, r => { r.evidence.communication.seal = 'deadbeef'; return r })
  const ctx = fakeHost({ [f.parentSessionId]: hostSession(f.parentSessionId, f.sessionEvents) })
  const r = resolveHistoryPrefixFromHost({
    ctx, storyDir: f.storyDir, atSeq: DEFAULT_AT_SEQ, parentSessionId: f.parentSessionId,
  })
  assert.equal(r.ok, false)
  assert.equal(r.refusal.code, 'E_ANCHOR_PROVENANCE_INVALID')
})

test('E3 来源漂移（recording.sceneVersion 篡改）→ E_SOURCE_DRIFT', () => {
  const f = makeFixture()
  mutate(f, 6, r => { r.evidence.communication.recording.sceneVersion = 9; r.evidence.communication = reseal(r.evidence.communication); return r })
  const ctx = fakeHost({ [f.parentSessionId]: hostSession(f.parentSessionId, f.sessionEvents) })
  const r = resolveHistoryPrefixFromHost({
    ctx, storyDir: f.storyDir, atSeq: DEFAULT_AT_SEQ, parentSessionId: f.parentSessionId,
  })
  assert.equal(r.ok, false)
  assert.equal(r.refusal.code, 'E_SOURCE_DRIFT')
})

test('E4 错误会话：换成宿主内另一个真实会话的事件 → 拒绝', () => {
  const f = makeFixture()
  const otherEvents = f.sessionEvents.map(e => ({ ...e, seq: e.seq + 100 }))
  const ctx = fakeHost({ [f.parentSessionId]: hostSession(f.parentSessionId, otherEvents) })
  const r = resolveHistoryPrefixFromHost({
    ctx, storyDir: f.storyDir, atSeq: DEFAULT_AT_SEQ, parentSessionId: f.parentSessionId,
  })
  assert.equal(r.ok, false)
  assert.equal(r.prefix.events.length, 0)
})

test('E5 错误切点：atSeq 早于任何锚点 → E_NO_TRUSTED_ANCHOR，不授权', () => {
  const f = makeFixture()
  const ctx = fakeHost({ [f.parentSessionId]: hostSession(f.parentSessionId, f.sessionEvents) })
  const r = resolveHistoryPrefixFromHost({
    ctx, storyDir: f.storyDir, atSeq: 2, parentSessionId: f.parentSessionId,
  })
  assert.equal(r.ok, false)
  assert.equal(r.refusal.code, 'E_NO_TRUSTED_ANCHOR')
  assert.equal(r.prefix.events.length, 0)
  assert.equal(authorizeHistoryInheritance(r).authorized, false)
})

// ── H. 定向审查发现的漏洞（M3-B3 第二轮修复） ─────────────────────────────

test('H1 跨轮伪造：completion 指向别的轮次的正文 → 拒绝', () => {
  const f = makeFixture()
  mutate(f, 1, r => {
    const c = r.evidence.communication
    c.completion.messageSeq = 10
    c.completion.turnSeq = 11
    c.completion.textHash = communicationHash(REPLY2)
    r.evidence.messageSeq = 10
    r.evidence.turnSeq = 11
    r.evidence.quote = excerpt(REPLY2).quote
    r.evidence.textChars = REPLY2.length
    r.evidence.textHash = communicationHash(REPLY2)
    r.evidence.communication = reseal(c)
    return r
  })
  const ctx = fakeHost({ [f.parentSessionId]: hostSession(f.parentSessionId, f.sessionEvents) })
  const r = resolveHistoryPrefixFromHost({
    ctx, storyDir: f.storyDir, atSeq: DEFAULT_AT_SEQ, parentSessionId: f.parentSessionId,
  })
  assert.equal(r.ok, false)
  assert.equal(r.prefix.events.length, 0)
  assert.equal(authorizeHistoryInheritance(r).authorized, false)
  const codes = r.refusal.detail.rejectedAnchors.flatMap(a => a.crossFailures.map(c => c.code))
  assert.ok(codes.includes('ASSISTANT_TURN_MISMATCH') || codes.includes('TURN_END_TURN_MISMATCH'), `实际失败码：${codes}`)
})

test('H2 伪造轮次号（request.turn=99，宿主无此轮）→ 拒绝', () => {
  const f = makeFixture()
  mutate(f, 6, r => {
    r.evidence.communication.request.turn = 99
    r.evidence.communication = reseal(r.evidence.communication)
    return r
  })
  const ctx = fakeHost({ [f.parentSessionId]: hostSession(f.parentSessionId, f.sessionEvents) })
  const r = resolveHistoryPrefixFromHost({
    ctx, storyDir: f.storyDir, atSeq: DEFAULT_AT_SEQ, parentSessionId: f.parentSessionId,
  })
  assert.equal(r.ok, false)
  assert.equal(r.prefix.events.length, 0)
  const codes = r.refusal.detail.rejectedAnchors.flatMap(a => a.crossFailures.map(c => c.code))
  assert.ok(codes.includes('TURN_START_NOT_FOUND') || codes.includes('TURN_END_TURN_MISMATCH'), `实际失败码：${codes}`)
})

test('H3 伪造 nativeSeq 早于本轮真实请求派发位置 → 拒绝（保守前缀不得被撑大）', () => {
  const f = makeFixture()
  // 第二轮的请求派发在宿主 seq 8（request/header）；把 nativeSeq 指到 seq 2（更早）。
  mutate(f, 6, r => {
    r.evidence.communication.request.nativeSeq = 2
    r.evidence.communication = reseal(r.evidence.communication)
    return r
  })
  const ctx = fakeHost({ [f.parentSessionId]: hostSession(f.parentSessionId, f.sessionEvents) })
  const r = resolveHistoryPrefixFromHost({
    ctx, storyDir: f.storyDir, atSeq: DEFAULT_AT_SEQ, parentSessionId: f.parentSessionId,
  })
  assert.equal(r.ok, false)
  assert.equal(r.prefix.events.length, 0)
  const codes = r.refusal.detail.rejectedAnchors.flatMap(a => a.crossFailures.map(c => c.code))
  assert.ok(codes.includes('REQUEST_BOUNDARY_BEFORE_DISPATCH') || codes.includes('REQUEST_BEFORE_TURN_START'), `实际失败码：${codes}`)
})

test('H4 账本行顺序与宿主轮次完成序不一致 → 拒绝（轮次绑定先拦下，行序检查为纵深防御）', () => {
  const f = makeFixture()
  // 把第一轮的锚点伪造成「声称比第二轮更晚完成」→ 行序与宿主序矛盾。
  mutate(f, 1, r => {
    r.evidence.communication.completion.turnSeq = 20
    r.evidence.turnSeq = 20
    r.evidence.communication = reseal(r.evidence.communication)
    return r
  })
  const ctx = fakeHost({ [f.parentSessionId]: hostSession(f.parentSessionId, f.sessionEvents) })
  const r = resolveHistoryPrefixFromHost({
    ctx, storyDir: f.storyDir, atSeq: DEFAULT_AT_SEQ, parentSessionId: f.parentSessionId,
  })
  assert.equal(r.ok, false)
  assert.ok(['E_EVIDENCE_CONFLICT', 'E_ANCHOR_PROVENANCE_INVALID'].includes(r.refusal.code), `实际拒绝码：${r.refusal.code}`)
  assert.equal(r.prefix.events.length, 0)
})

test('H5 畸形账本行（缺 recording.scene）不得抛异常，必须安全拒绝', () => {
  const f = makeFixture()
  mutate(f, 6, r => {
    delete r.evidence.communication.recording.scene
    r.evidence.communication = reseal(r.evidence.communication)
    return r
  })
  const ctx = fakeHost({ [f.parentSessionId]: hostSession(f.parentSessionId, f.parentSessionId ? f.sessionEvents : f.sessionEvents) })
  let result = null
  assert.doesNotThrow(() => {
    result = resolveHistoryPrefixFromHost({
      ctx, storyDir: f.storyDir, atSeq: DEFAULT_AT_SEQ, parentSessionId: f.parentSessionId,
    })
  })
  assert.equal(result.ok, false)
  assert.equal(result.prefix.events.length, 0)
  const codes = result.refusal.detail.rejectedAnchors.flatMap(a => a.failures.map(c => c.code))
  assert.ok(codes.includes('RECORDING_SCENE_MISSING'), `实际失败码：${codes}`)
})

test('H6 调用方伪造的「已授权结果」对象不得获得授权', () => {
  const forged = {
    ok: true,
    verification: { level: 'host-cross-checked' },
    hostEvidence: { brand: 'sekai.host-session-evidence', source: 'dsh-session.snapshotEvents', sessionId: 'session-x', fingerprint: 'x'.repeat(64) },
    authorization: { granted: true },
  }
  const gate = authorizeHistoryInheritance(forged)
  assert.equal(gate.authorized, false)
  assert.equal(gate.code, HOST_PREFIX_REFUSAL.HOST_EVIDENCE_REQUIRED)
})

test('H7 宿主两个会话注册表解析出不同对象 → 拒绝', () => {
  const f = makeFixture()
  const sessions = { [f.parentSessionId]: hostSession(f.parentSessionId, f.sessionEvents) }
  const ctx = {
    agents: { get: id => (sessions[String(id)] ? { session: sessions[String(id)] } : undefined) },
    get: name => (name === 'sessions' ? { get: () => ({ id: f.parentSessionId, header: { id: f.parentSessionId }, snapshotEvents: () => [] }) } : undefined),
  }
  const r = resolveHistoryPrefixFromHost({
    ctx, storyDir: f.storyDir, atSeq: DEFAULT_AT_SEQ, parentSessionId: f.parentSessionId,
  })
  assert.equal(r.ok, false)
  assert.equal(r.refusal.code, HOST_PREFIX_REFUSAL.HOST_SESSION_UNAVAILABLE)
  assert.equal(r.prefix.events.length, 0)
})

test('H8 纯解析器结果（无能力登记）永远不可授权', () => {
  const f = makeFixture()
  const raw = resolveHistoryPrefix({
    storyDir: f.storyDir, atSeq: DEFAULT_AT_SEQ, parentSessionId: f.parentSessionId,
    sessionEvents: f.sessionEvents,
  })
  assert.equal(raw.verification.level, 'host-cross-checked')
  assert.equal(authorizeHistoryInheritance(raw).authorized, false)
  const copy = { ...raw }
  assert.equal(authorizeHistoryInheritance(copy).authorized, false)
})

// ── G. 超长正文（账本只存摘录）——M3-B3 真实宿主暴露的缺陷的确定性回归 ──────

test('G1 超长正文：账本存的是截断摘录，摘录 ≠ 正文（真实宿主同形）', () => {
  const f = makeFixture({ longReply: true })
  const row = reread(f.storyDir).find(e => e.kind === 'turn' && e.evidence?.communication?.request?.nativeSeq === 9)
  assert.ok(row, '应存在第二轮锚点')
  assert.ok(row.evidence.textChars > 640, `正文长度应超过 640：${row.evidence.textChars}`)
  assert.ok(row.evidence.quote.length < row.evidence.textChars, '摘录应短于正文')
  assert.equal(row.evidence.quote, excerpt(LONG_REPLY2).quote, '摘录应等于确定性截取结果')
  // M3-B2 的旧口径（拿摘录重算全文哈希）在这条路径上必然失败。
  assert.notEqual(communicationHash(row.evidence.quote), row.evidence.textHash)
})

test('G2 超长正文：宿主交叉验证重建摘录后通过，并获得授权', () => {
  const f = makeFixture({ longReply: true })
  const ctx = fakeHost({ [f.parentSessionId]: hostSession(f.parentSessionId, f.sessionEvents) })
  const r = resolveHistoryPrefixFromHost({
    ctx, storyDir: f.storyDir, atSeq: DEFAULT_AT_SEQ, parentSessionId: f.parentSessionId,
  })
  assert.equal(r.ok, true)
  assert.equal(r.verification.level, 'host-cross-checked')
  assert.equal(r.authorization.granted, true)
  assert.equal(authorizeHistoryInheritance(r).authorized, true)
})

test('G3 超长正文：只凭账本仍只是 ledger-self-consistent，不得授权', () => {
  const f = makeFixture({ longReply: true })
  const raw = resolveHistoryPrefix({
    storyDir: f.storyDir, atSeq: DEFAULT_AT_SEQ, parentSessionId: f.parentSessionId,
  })
  assert.equal(raw.ok, true)
  assert.equal(raw.verification.level, 'ledger-self-consistent')
  assert.equal(authorizeHistoryInheritance(raw).authorized, false)
})

test('G4 超长正文：正文被篡改（摘录重建失败）→ 拒绝', () => {
  const f = makeFixture({ longReply: true })
  // 篡改宿主事件里的 assistant 正文，但账本不动 → 重建摘录必然对不上。
  const tamperedEvents = f.sessionEvents.map(e =>
    e.type === 'assistant/message' && e.seq === 10
      ? { ...e, data: { ...e.data, message: { ...e.data.message, content: [{ type: 'text', text: `${LONG_REPLY2}（被改写）` }] } } }
      : e)
  const ctx = fakeHost({ [f.parentSessionId]: hostSession(f.parentSessionId, tamperedEvents) })
  const r = resolveHistoryPrefixFromHost({
    ctx, storyDir: f.storyDir, atSeq: DEFAULT_AT_SEQ, parentSessionId: f.parentSessionId,
  })
  assert.equal(r.ok, false)
  assert.equal(r.refusal.code, 'E_ANCHOR_PROVENANCE_INVALID')
  const codes = r.refusal.detail.rejectedAnchors.flatMap(a => a.crossFailures.map(c => c.code))
  assert.ok(codes.includes('ASSISTANT_TEXT_HASH_MISMATCH'))
  assert.equal(r.prefix.events.length, 0)
})

// ── F. 只读性 ─────────────────────────────────────────────────────────────
test('F1 宿主交叉验证前后父故事目录逐字节不变', () => {
  const f = makeFixture()
  const before = dirDigest(f.storyDir)
  const ctx = fakeHost({ [f.parentSessionId]: hostSession(f.parentSessionId, f.sessionEvents) })
  resolveHistoryPrefixFromHost({
    ctx, storyDir: f.storyDir, atSeq: DEFAULT_AT_SEQ, parentSessionId: f.parentSessionId,
  })
  assert.equal(dirDigest(f.storyDir), before)
})

test('F2 父故事目录不产生任何新文件（不复制账本/场景/状态/知识）', () => {
  const f = makeFixture()
  const before = readdirSync(f.storyDir).sort()
  const ctx = fakeHost({ [f.parentSessionId]: hostSession(f.parentSessionId, f.sessionEvents) })
  resolveHistoryPrefixFromHost({
    ctx, storyDir: f.storyDir, atSeq: DEFAULT_AT_SEQ, parentSessionId: f.parentSessionId,
  })
  assert.deepEqual(readdirSync(f.storyDir).sort(), before)
})
