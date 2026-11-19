import { seedBinding } from './fixtures/seed-binding.mjs'
/**
 * M3-B4-B · 原生 Fork 只读历史继承视图定向测试。
 *
 * 覆盖：
 *  A. 父子历史绑定：只认 M3-A 持久化契约 + 子故事谱系 + 当前绑定三方一致的已认领 fork。
 *  B. 宿主授权：只接受 M3-B4-A 收紧后的宿主入口；仅账本自洽 / 伪造结果一律拒绝。
 *  C. 视图内容：保守前缀、明确晚于切点、无法证明归属、逐条归属、原始行不改写。
 *  D. 隔离：父子互不影响、不同子会话互不影响、不复制父账本、不注入上下文。
 *  E. 只读：父/子故事目录与账本在读取前后不变。
 *  F. 冷恢复：同一 dataDir 重建服务后同一绑定与切点得到一致结果。
 *
 * 纯 node，确定性，零 Provider / 零网络 / 零正式环境写入。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { RoleplayLabService } from '../index.js'
import {
  resolveForkHistoryView,
  VIEW_ATTRIBUTION,
  VIEW_REFUSAL,
  FORK_HISTORY_VIEW_SCHEMA,
} from '../fork-history-view.js'
import { resolveHistoryPrefix } from '../history-prefix.js'
import { appendEvent } from '../store.js'
import { makeFixture, writeLedgerRows, DEFAULT_AT_SEQ } from './fixtures/history-prefix-fixture.mjs'

// ── 测试脚手架 ──────────────────────────────────────────────────────────────

const PARENT_SESSION = 'session-parent-m3b4b'
const CHILD_A = 'session-child-m3b4b-a'
const CHILD_B = 'session-child-m3b4b-b'

const hostSession = (id, events) => ({ id, header: { version: 4, id }, snapshotEvents: () => events })

/** 真实 cordis 上下文 + 真实 SEKAI 服务构造器；agents/sessions 只是确定性注册表夹具。 */
function makeService({ sessions = {}, dataDir } = {}) {
  const ctx = new Context()
  class Agents extends Service { constructor(c) { super(c, 'agents'); this.get = id => (sessions[String(id)] ? { session: sessions[String(id)] } : undefined) } }
  class Sessions extends Service { constructor(c) { super(c, 'sessions'); this.get = id => sessions[String(id)] } }
  new Agents(ctx); new Sessions(ctx)
  const dir = dataDir ?? mkdtempSync(join(tmpdir(), 'sekai-m3b4b-'))
  const service = new RoleplayLabService(ctx, { dataDir: dir }, () => ({ active: [] }))
  service.nativeForks.deps.bind = (sessionId, storyId) => seedBinding(service, sessionId, storyId)
  return { service, sessions, dataDir: dir, ctx }
}

/** 建父故事 + 真实账本 + 父会话绑定 + 宿主事件夹具。 */
async function setupParent(options = {}) {
  const env = makeService(options)
  const created = await env.service.createStory({ title: 'M3-B4-B parent' })
  const parentStoryId = created.story.id
  const f = makeFixture({ storyId: parentStoryId, sessionId: PARENT_SESSION, ...(options.fixture ?? {}) })
  writeLedgerRows(env.service.storyDir(parentStoryId), f.rows)
  await seedBinding(env.service, PARENT_SESSION, parentStoryId)
  env.sessions[PARENT_SESSION] = hostSession(PARENT_SESSION, f.sessionEvents)
  return { ...env, f, parentStoryId, parentSessionId: PARENT_SESSION }
}

/** 构建历史视图夹具，直接使用注册表，不伪造生产认领所需的 DSH 持久事件前缀。 */
async function forkChild(env, { childSessionId = CHILD_A, atSeq = DEFAULT_AT_SEQ, inheritedEventCount = 4 } = {}) {
  const prepared = await env.service.prepareNativeFork({ parentSessionId: env.parentSessionId, atSeq })
  const claimed = await env.service.nativeForks.claim({
    intentId: prepared.intentId, childSessionId, atSeq, inheritedEventCount, seedLength: inheritedEventCount,
  })
  return claimed
}

const clone = value => JSON.parse(JSON.stringify(value))

function dirDigest(dir) {
  const parts = []
  const walk = current => {
    for (const name of readdirSync(current).sort()) {
      const full = join(current, name)
      const stat = statSync(full)
      if (stat.isDirectory()) { parts.push(`${name}/`); walk(full) } else parts.push(`${name}:${readFileSync(full).toString('base64')}`)
    }
  }
  walk(dir)
  return createHash('sha256').update(parts.join('|')).digest('hex')
}
const fileDigest = path => createHash('sha256').update(readFileSync(path)).digest('hex')

function depsOf(service) {
  return {
    forkBindingOf: childSessionId => service.nativeForks.get(String(childSessionId)),
    bindingOf: sessionId => service.getBinding(String(sessionId)),
    storyMetaOf: storyId => service.storyMeta(String(storyId)),
    storyDirOf: storyId => service.storyDir(storyId),
    resolveFromHost: request => service.resolveHistoryPrefixFromHost(request),
  }
}

const bindingFile = dataDir => join(dataDir, 'native-fork-bindings.json')
const readBindingFile = dataDir => JSON.parse(readFileSync(bindingFile(dataDir), 'utf8'))
const writeBindingFile = (dataDir, data) => writeFileSync(bindingFile(dataDir), `${JSON.stringify(data, null, 2)}\n`, 'utf8')
const claimRecord = (env, childSessionId) => env.service.nativeForks.get(childSessionId)

// ── A. 父子历史绑定 ────────────────────────────────────────────────────────

test('A1 已认领 fork 能解析出完整父子身份与 Session 域切点', async () => {
  const env = await setupParent()
  await forkChild(env)
  const view = env.service.forkHistoryView({ childSessionId: CHILD_A })

  assert.equal(view.schema, FORK_HISTORY_VIEW_SCHEMA)
  assert.equal(view.ok, true)
  assert.equal(view.refusal, null)
  assert.equal(view.identity.parent.sessionId, PARENT_SESSION)
  assert.equal(view.identity.parent.storyId, env.parentStoryId)
  assert.equal(view.identity.child.sessionId, CHILD_A)
  assert.match(view.identity.child.storyId, /^story-fk-/)
  assert.notEqual(view.identity.child.storyId, view.identity.parent.storyId)
  assert.equal(view.identity.fork.atSeq, DEFAULT_AT_SEQ)
  assert.equal(view.identity.fork.ledgerBoundaryMapped, false)
  assert.equal(view.identity.sourceKind, 'sekai-initiated')
  assert.equal(view.cutoff.sessionSeq, DEFAULT_AT_SEQ)
  assert.equal(view.cutoff.mapping, 'none')
  assert.equal(view.N, 5)
  assert.equal(view.cutoff.ledgerWatermark, 5)
})

test('A2 视图只接受 childSessionId：调用方自带切点/父身份/宿主证据一律拒绝', async () => {
  const env = await setupParent()
  await forkChild(env)
  const deps = depsOf(env.service)
  const attempts = [
    { childSessionId: CHILD_A, atSeq: 1 },
    { childSessionId: CHILD_A, parentSessionId: 'session-forged' },
    { childSessionId: CHILD_A, parentStoryId: 'story-forged' },
    { childSessionId: CHILD_A, storyDir: env.service.storyDir(env.parentStoryId) },
    { childSessionId: CHILD_A, sessionEvents: [] },
    { childSessionId: CHILD_A, hostEvidence: { brand: 'sekai.host-session-evidence' } },
    { childSessionId: CHILD_A, ctx: env.ctx },
    { childSessionId: CHILD_A, ledgerSeq: 5 },
    { childSessionId: CHILD_A, inheritHistory: true },
  ]
  for (const input of attempts) {
    const view = resolveForkHistoryView(input, deps)
    assert.equal(view.ok, false)
    assert.equal(view.refusal.code, VIEW_REFUSAL.UNTRUSTED_VIEW_INPUT)
    assert.deepEqual(view.records, [])
    assert.equal(view.N, null)
    assert.equal(view.authorization.granted, false)
    const rejected = view.refusal.detail.rejectedFields
    assert.ok(rejected.includes(Object.keys(input).find(key => key !== 'childSessionId')))
  }
})

test('A3 未登记的会话没有 fork 绑定 → E_FORK_BINDING_NOT_FOUND', async () => {
  const env = await setupParent()
  await forkChild(env)
  for (const id of ['session-never-forked', PARENT_SESSION]) {
    const view = env.service.forkHistoryView({ childSessionId: id })
    assert.equal(view.ok, false)
    assert.equal(view.refusal.code, VIEW_REFUSAL.BINDING_NOT_FOUND)
    assert.deepEqual(view.records, [])
  }
})

test('A4 外部来源未认领的 fork → E_UNTRUSTED_FORK_SOURCE', async () => {
  const env = await setupParent()
  await env.service.noteUnclaimedFork({ childSessionId: 'session-external-fork', reason: 'plugin-initiated' })
  const view = env.service.forkHistoryView({ childSessionId: 'session-external-fork' })
  assert.equal(view.ok, false)
  assert.equal(view.refusal.code, VIEW_REFUSAL.UNTRUSTED_SOURCE)
  assert.equal(view.refusal.detail.sourceKind, 'unknown-external')
  assert.deepEqual(view.records, [])
})

test('A5 绑定存在但未完成认领 → E_FORK_BINDING_NOT_CLAIMED', async () => {
  const env = await setupParent()
  const claimed = await forkChild(env)
  // 模拟「索引建立后状态被改回 prepared」：视图不得把未认领记录当成可继承来源。
  env.service.nativeForks.records.get(claimed.intentId).status = 'prepared'
  const view = env.service.forkHistoryView({ childSessionId: CHILD_A })
  assert.equal(view.ok, false)
  assert.equal(view.refusal.code, VIEW_REFUSAL.BINDING_NOT_CLAIMED)
  assert.deepEqual(view.records, [])
})

test('A6 伪造绑定：父子会话相同 → E_PARENT_CHILD_IDENTITY_CONFLICT', async () => {
  const env = await setupParent()
  const claimed = await forkChild(env)
  const data = readBindingFile(env.dataDir)
  const record = data.records.find(r => r.intentId === claimed.intentId)
  record.parentSessionId = CHILD_A
  writeBindingFile(env.dataDir, data)
  env.service.reloadNativeForkBindings()

  const view = env.service.forkHistoryView({ childSessionId: CHILD_A })
  assert.equal(view.ok, false)
  assert.equal(view.refusal.code, VIEW_REFUSAL.IDENTITY_CONFLICT)
  assert.deepEqual(view.records, [])
})

test('A7 伪造绑定：把父故事当成子故事 → E_PARENT_CHILD_IDENTITY_CONFLICT', async () => {
  const env = await setupParent()
  const claimed = await forkChild(env)
  const data = readBindingFile(env.dataDir)
  const record = data.records.find(r => r.intentId === claimed.intentId)
  record.childStoryId = record.parentStoryId
  writeBindingFile(env.dataDir, data)
  env.service.reloadNativeForkBindings()

  const view = env.service.forkHistoryView({ childSessionId: CHILD_A })
  assert.equal(view.ok, false)
  assert.equal(view.refusal.code, VIEW_REFUSAL.IDENTITY_CONFLICT)
})

test('A8 子故事持久化谱系与绑定不一致 → E_CHILD_STORY_LINEAGE_MISMATCH', async () => {
  const env = await setupParent()
  const claimed = await forkChild(env)
  const storyPath = join(env.service.storyDir(claimed.childStoryId), 'story.json')
  const story = JSON.parse(readFileSync(storyPath, 'utf8'))
  story.nativeFork.parentSessionId = 'session-other-parent'
  writeFileSync(storyPath, `${JSON.stringify(story, null, 2)}\n`, 'utf8')

  const view = env.service.forkHistoryView({ childSessionId: CHILD_A })
  assert.equal(view.ok, false)
  assert.equal(view.refusal.code, VIEW_REFUSAL.STORY_LINEAGE_MISMATCH)
  assert.ok(view.refusal.detail.mismatches.some(m => m.field === 'nativeFork.parentSessionId'))
  assert.deepEqual(view.records, [])
})

test('A9 绑定记录被改动切点（子故事谱系未变）→ 谱系校验拒绝', async () => {
  const env = await setupParent()
  const claimed = await forkChild(env)
  const data = readBindingFile(env.dataDir)
  const record = data.records.find(r => r.intentId === claimed.intentId)
  record.atSeq = 3
  writeBindingFile(env.dataDir, data)
  env.service.reloadNativeForkBindings()

  const view = env.service.forkHistoryView({ childSessionId: CHILD_A })
  assert.equal(view.ok, false)
  assert.equal(view.refusal.code, VIEW_REFUSAL.STORY_LINEAGE_MISMATCH)
  assert.ok(view.refusal.detail.mismatches.some(m => m.field === 'nativeFork.atSeq'))
})

test('A10 子会话被改绑到别的故事 → E_CHILD_STORY_BINDING_MISMATCH', async () => {
  const env = await setupParent()
  const claimed = await forkChild(env)
  const other = await env.service.createStory({ title: 'other' })
  await seedBinding(env.service, CHILD_A, other.story.id)

  const view = env.service.forkHistoryView({ childSessionId: CHILD_A })
  assert.equal(view.ok, false)
  assert.equal(view.refusal.code, VIEW_REFUSAL.CHILD_BINDING_MISMATCH)
  assert.equal(view.refusal.detail.actual, other.story.id)
  assert.ok(claimed.childStoryId)
})

test('A11 父会话被改绑到别的故事 → E_PARENT_STORY_BINDING_MISMATCH', async () => {
  const env = await setupParent()
  await forkChild(env)
  const other = await env.service.createStory({ title: 'other-parent' })
  await seedBinding(env.service, PARENT_SESSION, other.story.id)

  const view = env.service.forkHistoryView({ childSessionId: CHILD_A })
  assert.equal(view.ok, false)
  assert.equal(view.refusal.code, VIEW_REFUSAL.PARENT_BINDING_MISMATCH)
  assert.equal(view.refusal.detail.actual, other.story.id)
})

test('A12 合法认领但切点早于任何可信锚点 → 透传闸门拒绝码，不猜测前缀', async () => {
  const env = await setupParent()
  await forkChild(env, { childSessionId: CHILD_B, atSeq: 2 })
  const view = env.service.forkHistoryView({ childSessionId: CHILD_B })
  assert.equal(view.ok, false)
  assert.equal(view.refusal.code, VIEW_REFUSAL.PARENT_HISTORY_REFUSED)
  assert.equal(view.refusal.detail.gateCode, 'E_NO_TRUSTED_ANCHOR')
  assert.deepEqual(view.records, [])
  assert.equal(view.N, null)
})

test('A13 绑定记录声称已完成切点映射 → E_CUTOFF_MAPPING_UNPROVABLE', async () => {
  const env = await setupParent()
  const claimed = await forkChild(env)
  const data = readBindingFile(env.dataDir)
  data.records.find(r => r.intentId === claimed.intentId).ledgerBoundaryMapped = true
  writeBindingFile(env.dataDir, data)
  env.service.reloadNativeForkBindings()

  const view = env.service.forkHistoryView({ childSessionId: CHILD_A })
  assert.equal(view.ok, false)
  assert.equal(view.refusal.code, VIEW_REFUSAL.CUTOFF_MAPPING)
  assert.equal(view.refusal.code, 'E_CUTOFF_MAPPING_UNPROVABLE')
})

// ── B. 宿主授权 ────────────────────────────────────────────────────────────

test('B1 正常绑定取得宿主授权等级与双注册表证据', async () => {
  const env = await setupParent()
  await forkChild(env)
  const view = env.service.forkHistoryView({ childSessionId: CHILD_A })
  assert.equal(view.authorization.granted, true)
  assert.equal(view.authorization.level, 'host-cross-checked')
  assert.equal(view.authorization.hostWitness, 'cross-checked-with-host-internal-session-snapshot')
  assert.equal(view.authorization.registryCrossChecked, true)
  assert.equal(view.authorization.sessionId, PARENT_SESSION)
  assert.equal(view.authorization.eventCount, env.f.sessionEvents.length)
  assert.equal(typeof view.authorization.fingerprint, 'string')
  assert.equal(view.authorization.fingerprint.length, 64)
})

test('B2 只有 ledger-self-consistent、没有宿主授权 → E_HISTORY_NOT_AUTHORIZED，且无任何记录', async () => {
  const env = await setupParent()
  await forkChild(env)
  const ledgerOnly = resolveHistoryPrefix({
    storyDir: env.service.storyDir(env.parentStoryId),
    atSeq: DEFAULT_AT_SEQ,
    parentSessionId: PARENT_SESSION,
    storyId: env.parentStoryId,
  })
  assert.equal(ledgerOnly.ok, true)
  assert.equal(ledgerOnly.verification.level, 'ledger-self-consistent')

  const service = env.service
  const original = service.resolveHistoryPrefixFromHost
  service.resolveHistoryPrefixFromHost = () => ledgerOnly
  try {
    const view = service.forkHistoryView({ childSessionId: CHILD_A })
    assert.equal(view.ok, false)
    assert.equal(view.refusal.code, VIEW_REFUSAL.HISTORY_NOT_AUTHORIZED)
    assert.equal(view.refusal.detail.level, 'ledger-self-consistent')
    assert.equal(view.authorization.granted, false)
    assert.deepEqual(view.records, [])
    assert.equal(view.N, null)
  } finally {
    service.resolveHistoryPrefixFromHost = original
  }
})

test('B3 调用方拼装的「已授权结果」对象 → E_HISTORY_NOT_AUTHORIZED', async () => {
  const env = await setupParent()
  await forkChild(env)
  const forged = {
    ok: true,
    atSeq: DEFAULT_AT_SEQ,
    N: 5,
    verification: { level: 'host-cross-checked', hostWitness: 'cross-checked-with-host-internal-session-snapshot' },
    prefix: { events: env.f.rows.slice(0, 5), seqs: [1, 2, 3, 4, 5] },
    anchors: [{ eventId: env.f.e1Id, nativeSeq: 3, ledgerSeq: 0 }],
    excluded: [], unprovable: [],
    boundary: { conservative: true, rule: null, openCut: [], afterTurnIndependentEvents: [] },
    hostEvidence: { brand: 'sekai.host-session-evidence', source: 'dsh-session.snapshotEvents', sessionId: PARENT_SESSION },
    authorization: { granted: true },
  }
  const service = env.service
  const original = service.resolveHistoryPrefixFromHost
  service.resolveHistoryPrefixFromHost = () => forged
  try {
    const view = service.forkHistoryView({ childSessionId: CHILD_A })
    assert.equal(view.ok, false)
    assert.equal(view.refusal.code, VIEW_REFUSAL.HISTORY_NOT_AUTHORIZED)
    assert.deepEqual(view.records, [])
  } finally {
    service.resolveHistoryPrefixFromHost = original
  }
})

test('B4 父会话未被宿主加载 → E_PARENT_HISTORY_REFUSED（宿主读取失败不降级）', async () => {
  const env = await setupParent()
  await forkChild(env)
  delete env.sessions[PARENT_SESSION]
  const view = env.service.forkHistoryView({ childSessionId: CHILD_A })
  assert.equal(view.ok, false)
  assert.equal(view.refusal.code, VIEW_REFUSAL.PARENT_HISTORY_REFUSED)
  assert.equal(view.refusal.detail.gateCode, 'E_HOST_SESSION_UNAVAILABLE')
  assert.deepEqual(view.records, [])
})

test('B5 授权结果指向别的切点 → E_HISTORY_IDENTITY_MISMATCH', async () => {
  const env = await setupParent()
  await forkChild(env)
  const service = env.service
  const original = service.resolveHistoryPrefixFromHost
  // 就地篡改同一对象（仍保有闸门的能力登记），但切点与绑定不符。
  service.resolveHistoryPrefixFromHost = request => {
    const result = original(request)
    result.atSeq += 1
    return result
  }
  try {
    const view = service.forkHistoryView({ childSessionId: CHILD_A })
    assert.equal(view.ok, false)
    assert.equal(view.refusal.code, VIEW_REFUSAL.HISTORY_IDENTITY_MISMATCH)
    assert.ok(view.refusal.detail.mismatches.some(m => m.field === 'atSeq'))
  } finally {
    service.resolveHistoryPrefixFromHost = original
  }
})

// ── C. 视图内容与证据边界 ──────────────────────────────────────────────────

test('C1 保守前缀逐字返回原始账本行，不做解释或改写', async () => {
  const env = await setupParent()
  await forkChild(env)
  const view = env.service.forkHistoryView({ childSessionId: CHILD_A })
  assert.deepEqual(view.records, env.f.rows.slice(0, 5))
  assert.equal(JSON.stringify(view.records), JSON.stringify(env.f.rows.slice(0, 5)))
  assert.deepEqual(view.records.map(r => r.seq), [1, 2, 3, 4, 5])
})

test('C2 逐条归属：只有宿主见证的轮次行是 host-cross-checked，其余只享受水位顺序保证', async () => {
  const env = await setupParent()
  await forkChild(env)
  const view = env.service.forkHistoryView({ childSessionId: CHILD_A })
  assert.equal(view.recordAttribution.length, 5)
  const bySeq = new Map(view.recordAttribution.map(row => [row.seq, row]))
  assert.equal(bySeq.get(1).attribution, VIEW_ATTRIBUTION.HOST_CROSS_CHECKED)
  assert.equal(bySeq.get(1).basis, 'verified-communication-anchor')
  for (const seq of [2, 3, 4, 5]) {
    assert.equal(bySeq.get(seq).attribution, VIEW_ATTRIBUTION.PREFIX_WATERMARK_ONLY, `seq ${seq}`)
    assert.equal(bySeq.get(seq).basis, 'anchor-watermark-ordering')
  }
  assert.equal(view.coverage.hostCrossCheckedRecords, 1)
  assert.equal(view.coverage.watermarkOnlyRecords, 4)
  assert.equal(view.coverage.recordCount, 5)
  assert.equal(view.coverage.everyRecordHostProven, false)
  assert.match(view.coverage.note, /不得包装成确定历史事实/)
})

test('C3 明确晚于切点的记录不进入视图，且被单独标注', async () => {
  const env = await setupParent()
  await forkChild(env)
  const view = env.service.forkHistoryView({ childSessionId: CHILD_A })
  assert.deepEqual(view.records.map(r => r.seq), [1, 2, 3, 4, 5])
  assert.deepEqual(view.afterCutoff.map(row => row.seq), [6])
  assert.equal(view.afterCutoff[0].reason, 'EXPLICITLY_AFTER_CUTOFF')
  assert.equal(view.afterCutoff[0].classification, 'EXPLICITLY_AFTER_CUTOFF')
  assert.ok(!view.records.some(row => row.seq === 6))
})

test('C4 无法证明切点归属的记录被单独列出，不冒充可信继承历史', async () => {
  const env = await setupParent()
  await forkChild(env)
  const view = env.service.forkHistoryView({ childSessionId: CHILD_A })
  const reasons = Object.fromEntries(view.unprovable.map(row => [row.seq, row.reason]))
  assert.equal(reasons[7], 'NO_HOST_WITNESS')
  assert.equal(reasons[8], 'UNDETERMINED_VS_CUTOFF')
  assert.equal(reasons[9], 'UNDETERMINED_VS_CUTOFF')
  assert.ok(view.unprovable.every(row => !view.records.some(record => record.seq === row.seq)))
  assert.ok(view.unprovable.every(row => row.classification === row.reason))
})

test('C5 前缀内无宿主见证的轮次行：列表与归属都明确标注，且仍留在原始记录里', async () => {
  const env = await setupParent()
  const rows = clone(env.f.rows)
  delete rows[0].evidence.communication
  writeLedgerRows(env.service.storyDir(env.parentStoryId), rows)
  await forkChild(env)
  const view = env.service.forkHistoryView({ childSessionId: CHILD_A })
  assert.equal(view.ok, true)
  assert.deepEqual(view.records.map(r => r.seq), [1, 2, 3, 4, 5])
  assert.deepEqual(view.prefixWithoutHostWitness.map(row => row.seq), [1])
  const seq1 = view.recordAttribution.find(row => row.seq === 1)
  assert.equal(seq1.attribution, VIEW_ATTRIBUTION.PREFIX_WATERMARK_ONLY)
  assert.equal(seq1.basis, 'no-host-witness-within-prefix')
  assert.equal(view.coverage.hostCrossCheckedRecords, 0)
})

test('C6 撤回时间无法确定且指向前缀内事件 → 整体 fail-closed', async () => {
  const env = await setupParent({ fixture: { retractHitsPrefix: true } })
  await forkChild(env)
  const view = env.service.forkHistoryView({ childSessionId: CHILD_A })
  assert.equal(view.ok, false)
  assert.equal(view.refusal.code, VIEW_REFUSAL.PARENT_HISTORY_REFUSED)
  assert.equal(view.refusal.detail.gateCode, 'E_RETRACT_TIMING_AMBIGUOUS')
  assert.deepEqual(view.records, [])
})

test('C7 视图不合成角色认知：记录里没有新增/改写的认知字段', async () => {
  const env = await setupParent()
  await forkChild(env)
  const view = env.service.forkHistoryView({ childSessionId: CHILD_A })
  for (const row of view.records) {
    const original = env.f.rows.find(item => item.id === row.id)
    assert.deepEqual(row, original)
  }
  assert.equal(view.readonly.restoredKnowledge, false)
  assert.equal(view.readonly.inheritedCognition, false)
  assert.equal(view.readonly.inheritedMemory, false)
  assert.ok(view.notInherited.some(item => item.startsWith('cognition:')))
})

// ── D. 隔离 ────────────────────────────────────────────────────────────────

test('D1 不同子 Session 严格隔离：各自只看到自己绑定的切点', async () => {
  const env = await setupParent()
  await forkChild(env, { childSessionId: CHILD_A, atSeq: DEFAULT_AT_SEQ })
  await forkChild(env, { childSessionId: CHILD_B, atSeq: 3 })
  const a = env.service.forkHistoryView({ childSessionId: CHILD_A })
  const b = env.service.forkHistoryView({ childSessionId: CHILD_B })
  assert.equal(a.ok, true)
  assert.equal(b.ok, true)
  assert.equal(a.N, 5)
  assert.equal(b.N, 0)
  assert.deepEqual(a.records.map(r => r.seq), [1, 2, 3, 4, 5])
  assert.deepEqual(b.records, [])
  assert.notEqual(a.identity.child.storyId, b.identity.child.storyId)
  assert.equal(b.cutoff.sessionSeq, 3)
  assert.deepEqual(b.boundary.openCut.map(item => item.nativeSeq), [3])
})

test('D2 视图不向子账本复制父历史：读完后子目录仍只有三个种子文件', async () => {
  const env = await setupParent()
  const claimed = await forkChild(env)
  const childDir = env.service.storyDir(claimed.childStoryId)
  const before = readdirSync(childDir).sort()
  const view = env.service.forkHistoryView({ childSessionId: CHILD_A })
  assert.equal(view.ok, true)
  assert.deepEqual(readdirSync(childDir).sort(), before)
  assert.deepEqual(before, ['scene.json', 'state.md', 'story.json'])
  assert.equal(view.readonly.copiedToChildLedger, false)
})

test('D3 子故事后续事件不改变父历史，也不改变既定视图', async () => {
  const env = await setupParent()
  const claimed = await forkChild(env)
  const parentDigest = dirDigest(env.service.storyDir(env.parentStoryId))
  const viewBefore = env.service.forkHistoryView({ childSessionId: CHILD_A })

  appendEvent(env.service.storyDir(claimed.childStoryId), {
    storyId: claimed.childStoryId, kind: 'event', authority: 'author', derivation: 'author-edit', summary: '子故事后续事件',
  })

  assert.equal(dirDigest(env.service.storyDir(env.parentStoryId)), parentDigest)
  const viewAfter = env.service.forkHistoryView({ childSessionId: CHILD_A })
  assert.deepEqual(viewAfter.records.map(r => r.seq), viewBefore.records.map(r => r.seq))
  assert.equal(viewAfter.N, viewBefore.N)
  assert.equal(viewAfter.authorization.fingerprint, viewBefore.authorization.fingerprint)
})

test('D4 父故事在 Fork 之后新增的事件不进入既定子视图', async () => {
  const env = await setupParent()
  await forkChild(env)
  const before = env.service.forkHistoryView({ childSessionId: CHILD_A })

  appendEvent(env.service.storyDir(env.parentStoryId), {
    storyId: env.parentStoryId, kind: 'event', authority: 'author', derivation: 'author-edit', summary: 'Fork 之后父故事新增事件',
  })

  const after = env.service.forkHistoryView({ childSessionId: CHILD_A })
  assert.equal(after.ok, true)
  assert.equal(after.N, before.N)
  assert.deepEqual(after.records.map(r => r.seq), before.records.map(r => r.seq))
  assert.ok(after.unprovable.some(row => row.seq === 10), '新增行应落在无法证明归属的分类里')
  assert.ok(!after.records.some(row => row.summary === 'Fork 之后父故事新增事件'))
})

test('D5 读取视图不改变子故事的模型注入内容（不自动注入）', async () => {
  const env = await setupParent()
  const claimed = await forkChild(env)
  const before = env.service.promptParts(CHILD_A)
  env.service.forkHistoryView({ childSessionId: CHILD_A })
  const after = env.service.promptParts(CHILD_A)
  assert.deepEqual(after, before)
  assert.equal(after.meta.storyId, claimed.childStoryId)
  assert.ok(!after.state.includes('作者手工补记'))
  assert.ok(!after.state.includes('奥琳知道密道'))
  assert.equal(env.service.forkHistoryView({ childSessionId: CHILD_A }).readonly.injectedToModelContext, false)
})

// ── E. 只读性 ──────────────────────────────────────────────────────────────

test('E1 读取视图前后父故事目录与账本逐字节不变', async () => {
  const env = await setupParent()
  await forkChild(env)
  const parentDir = env.service.storyDir(env.parentStoryId)
  const before = dirDigest(parentDir)
  const ledgerBefore = fileDigest(join(parentDir, 'ledger.jsonl'))
  for (let i = 0; i < 3; i += 1) env.service.forkHistoryView({ childSessionId: CHILD_A })
  assert.equal(dirDigest(parentDir), before)
  assert.equal(fileDigest(join(parentDir, 'ledger.jsonl')), ledgerBefore)
})

test('E2 拒绝路径同样不写任何文件', async () => {
  const env = await setupParent()
  await forkChild(env)
  const parentBefore = dirDigest(env.service.storyDir(env.parentStoryId))
  const dataBefore = readdirSync(env.dataDir).sort()
  env.service.forkHistoryView({ childSessionId: 'session-unknown' })
  env.service.forkHistoryView({ childSessionId: CHILD_A, atSeq: 1 })
  assert.equal(dirDigest(env.service.storyDir(env.parentStoryId)), parentBefore)
  assert.deepEqual(readdirSync(env.dataDir).sort(), dataBefore)
})

// ── F. 冷恢复 ──────────────────────────────────────────────────────────────

test('F1 同一 dataDir 重建服务（冷恢复）后同一绑定与切点得到一致视图', async () => {
  const env = await setupParent()
  const claimed = await forkChild(env)
  const before = env.service.forkHistoryView({ childSessionId: CHILD_A })
  assert.equal(before.ok, true)

  const revived = makeService({ sessions: env.sessions, dataDir: env.dataDir })
  revived.service.reloadRules?.()
  revived.service.reloadCards?.()
  revived.service.reloadBindings()
  revived.service.nativeForks.reload()
  const after = revived.service.forkHistoryView({ childSessionId: CHILD_A })

  assert.equal(after.ok, true)
  assert.equal(after.N, before.N)
  assert.deepEqual(after.records.map(r => r.seq), before.records.map(r => r.seq))
  assert.deepEqual(after.records.map(r => r.id), before.records.map(r => r.id))
  assert.deepEqual(after.identity, before.identity)
  assert.equal(after.authorization.level, before.authorization.level)
  assert.equal(after.authorization.fingerprint, before.authorization.fingerprint)
  assert.equal(after.cutoff.sessionSeq, before.cutoff.sessionSeq)
  assert.equal(claimed.childStoryId, after.identity.child.storyId)
})

test('F2 冷恢复后拒绝要求不降低：伪造谱系仍被拒绝', async () => {
  const env = await setupParent()
  const claimed = await forkChild(env)
  const storyPath = join(env.service.storyDir(claimed.childStoryId), 'story.json')
  const story = JSON.parse(readFileSync(storyPath, 'utf8'))
  story.nativeFork.atSeq = 3
  writeFileSync(storyPath, `${JSON.stringify(story, null, 2)}\n`, 'utf8')

  const revived = makeService({ sessions: env.sessions, dataDir: env.dataDir })
  revived.service.reloadBindings()
  revived.service.nativeForks.reload()
  const view = revived.service.forkHistoryView({ childSessionId: CHILD_A })
  assert.equal(view.ok, false)
  assert.equal(view.refusal.code, VIEW_REFUSAL.STORY_LINEAGE_MISMATCH)
  assert.deepEqual(view.records, [])
})

// ── G. M3-A / M3-B4-A 契约不退化 ───────────────────────────────────────────

test('G1 M3-A 拒绝闸门未放宽：prepare 携带切点映射意图仍被拒绝', async () => {
  const env = await setupParent()
  await assert.rejects(
    () => env.service.prepareNativeFork({ parentSessionId: PARENT_SESSION, atSeq: 9, ledgerCutoffSeq: 5 }),
    error => error.code === 'E_CUTOFF_MAPPING_UNPROVABLE',
  )
  assert.equal(claimRecord(env, CHILD_A), null)
})

test('G2 视图不接触父账本以外的数据：只读账本即可产出记录', async () => {
  const env = await setupParent()
  await forkChild(env)
  // 删除父故事的 state/scene，视图仍应基于账本工作（不读取状态文件）。
  const dir = env.service.storyDir(env.parentStoryId)
  writeFileSync(join(dir, 'state.md'), 'tampered-state', 'utf8')
  const view = env.service.forkHistoryView({ childSessionId: CHILD_A })
  assert.equal(view.ok, true)
  assert.deepEqual(view.records.map(r => r.seq), [1, 2, 3, 4, 5])
})
