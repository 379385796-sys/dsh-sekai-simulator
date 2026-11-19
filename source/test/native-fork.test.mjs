/**
 * M3-A · 原生 Fork 故事绑定的定向测试（纯 node、确定性、零 Provider）。
 *
 * 覆盖：父子身份 / 绑定持久化 / 切点错误与不可证明映射的安全拒绝 /
 * 外部来源不认领 / 父故事零污染 / 新分支独立身份 / 不使用 firstLiveSeq /
 * 重启后身份恢复。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  NativeForkRegistry, NativeForkRefusal, FORK_REFUSAL, FORK_BINDING_SCHEMA,
  FORBIDDEN_CHILD_FILES, ALLOWED_CHILD_FILES, assertNoCutoffMapping, normalizeDurableBoundary,
} from '../native-fork.js'

const PARENT_SESSION = 'session-parent'
const PARENT_STORY = 'story-parent'
const CHILD_SESSION = 'session-child-m3a'
const AT_SEQ = 19
const LEDGER_WATERMARK = 7
const BOUNDARY = 20

function dirDigest(dir) {
  const entries = readdirSync(dir, { withFileTypes: true }).map(e => e.name).sort()
  const parts = entries.map(name => {
    const full = join(dir, name)
    if (!existsSync(full)) return `${name}:missing`
    try { return `${name}:${readFileSync(full).toString('base64')}` } catch { return `${name}:dir` }
  })
  return createHash('sha256').update(parts.join('|')).digest('hex')
}

/** 独立测试夹具：模拟一个"含 fork 切点之后信息"的父故事目录。 */
function makeHarness(options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'sekai-m3a-'))
  const stories = join(root, 'stories')
  const parentDir = join(stories, PARENT_STORY)
  mkdirSync(parentDir, { recursive: true })
  const parentFiles = {
    'story.json': JSON.stringify({ id: PARENT_STORY, ledgerSeq: LEDGER_WATERMARK, stateVersion: 4, sceneVersion: 3 }),
    'state.md': '【父状态原文】包含 Fork 切点之后的推演内容，禁止复制。',
    'scene.json': JSON.stringify({ location: '父场景·切点之后' }),
    'ledger.jsonl': '{"seq":7,"summary":"父账本第 7 行（切点之后信息）"}\n',
    'proposals.jsonl': '{"seq":1}\n',
    'knowledge.json': '{"facts":["父认知"]}\n',
    'semantic-queue.json': '{"watermarkSeq":7}\n',
    'semantic-passes.jsonl': '{"batchId":"sp-parent"}\n',
  }
  for (const [name, content] of Object.entries(parentFiles)) writeFileSync(join(parentDir, name), content, 'utf8')
  mkdirSync(join(parentDir, 'snapshots'), { recursive: true })

  const bindings = new Map([[PARENT_SESSION, { sessionId: PARENT_SESSION, storyId: PARENT_STORY }]])
  const created = []
  const deps = {
    dataDir: root,
    now: () => 1_700_000_000_000,
    readLedgerSeq: () => LEDGER_WATERMARK,
    getBinding: sid => bindings.get(String(sid)) ?? null,
    createForkStory: async normalized => {
      const id = `story-fk-${createHash('sha256').update(normalized.childSessionId).digest('hex').slice(0, 12)}`
      const dir = join(stories, id)
      if (existsSync(join(dir, 'story.json'))) return id
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'story.json'), JSON.stringify({ id, nativeFork: { intentId: normalized.intentId, parentSessionId: normalized.parentSessionId, childSessionId: normalized.childSessionId } }), 'utf8')
      writeFileSync(join(dir, 'state.md'), '【插件内置种子状态】非父状态副本', 'utf8')
      writeFileSync(join(dir, 'scene.json'), JSON.stringify({ location: '内置种子场景' }), 'utf8')
      if (options.corruptChild) writeFileSync(join(dir, 'ledger.jsonl'), '{"seq":1}\n', 'utf8')
      created.push({ id, dir })
      return id
    },
    bind: async (sid, storyId) => { bindings.set(String(sid), { sessionId: String(sid), storyId }) },
  }
  if (!options.noFileAudit) deps.listStoryFiles = storyId => readdirSync(join(stories, String(storyId)))
  const registry = new NativeForkRegistry(deps)
  return { root, stories, parentDir, parentFiles, bindings, created, deps, registry }
}

const prepareDefault = (registry, extra = {}) => registry.prepare({ parentSessionId: PARENT_SESSION, atSeq: AT_SEQ, ...extra })
const claimDefault = (registry, intentId, extra = {}) => registry.claim({
  intentId, childSessionId: CHILD_SESSION, atSeq: AT_SEQ,
  inheritedEventCount: BOUNDARY, seedLength: BOUNDARY,
  ...extra,
})

const refusalCode = code => error => {
  assert.ok(error instanceof NativeForkRefusal, `expected NativeForkRefusal, got ${error?.name}`)
  assert.equal(error.code, code)
  return true
}

test('认领落盘完成前不发布给发送闸门，失败后撤回临时绑定并允许重试', async () => {
  const { registry, bindings, deps } = makeHarness()
  deps.unbind = async id => { bindings.delete(id) }
  const intent = await prepareDefault(registry)
  const persist = registry.persist.bind(registry)
  let reachedPersist
  let resolvePersist
  const entered = new Promise(resolve => { reachedPersist = resolve })
  const hold = new Promise(resolve => { resolvePersist = resolve })
  registry.persist = async () => {
    reachedPersist()
    await hold
    throw new Error('claim write failed')
  }
  const pending = claimDefault(registry, intent.intentId)
  await entered
  assert(bindings.has(CHILD_SESSION))
  assert.equal(registry.get(CHILD_SESSION), null)
  resolvePersist()
  await assert.rejects(pending, /claim write failed/)
  assert(!bindings.has(CHILD_SESSION))
  assert.equal(registry.get(CHILD_SESSION), null)
  registry.persist = persist
  const retried = await claimDefault(registry, intent.intentId)
  assert.equal(registry.get(CHILD_SESSION).intentId, retried.intentId)
})

// ── prepare：SEKAI 主动发起的可靠来源 ─────────────────────────────────────

test('prepare 记录父子身份、父故事、atSeq 与账本水位（两套坐标系各自观测）', async () => {
  const h = makeHarness()
  const r = await prepareDefault(h.registry)
  assert.equal(r.status, 'prepared')
  assert.equal(r.sourceKind, 'sekai-initiated')
  assert.equal(r.parentSessionId, PARENT_SESSION)
  assert.equal(r.parentStoryId, PARENT_STORY)
  assert.equal(r.atSeq, AT_SEQ)
  assert.equal(r.ledgerWatermarkAtFork, LEDGER_WATERMARK)
  assert.equal(r.ledgerBoundaryMapped, false)
  assert.equal(r.boundaryNote.includes('不存在切点映射'), true)
  assert.equal(h.created.length, 0, 'prepare 不创建任何故事')
})

test('prepare 拒绝非 SEKAI 来源（外部插件不自动认领）', async () => {
  const h = makeHarness()
  await assert.rejects(() => prepareDefault(h.registry, { sourceKind: 'external-plugin' }), refusalCode(FORK_REFUSAL.UNTRUSTED_FORK_SOURCE))
})

test('prepare 拒绝父会话未绑定（来源不可核验）', async () => {
  const h = makeHarness()
  await assert.rejects(() => prepareDefault(h.registry, { parentSessionId: 'session-unbound' }), refusalCode(FORK_REFUSAL.PARENT_SESSION_UNBOUND))
})

test('prepare 拒绝非法 atSeq', async () => {
  const h = makeHarness()
  for (const bad of [-1, 1.5, '19', undefined, NaN]) {
    await assert.rejects(() => prepareDefault(h.registry, { atSeq: bad }), refusalCode(FORK_REFUSAL.INVALID_AT_SEQ))
  }
})

test('prepare 拒绝任何「按 atSeq 推导账本切点」的请求', async () => {
  const h = makeHarness()
  for (const field of ['ledgerCutoffSeq', 'ledgerSeq', 'branchPoint', 'inheritLedger']) {
    await assert.rejects(() => prepareDefault(h.registry, { [field]: AT_SEQ }), refusalCode(FORK_REFUSAL.CUTOFF_MAPPING_UNPROVABLE))
  }
})

test('assertNoCutoffMapping 直接拒绝全部映射字段，正常输入放行', () => {
  assert.equal(assertNoCutoffMapping({ atSeq: 19, inheritedEventCount: 20 }), true)
  for (const field of ['inheritKnowledge', 'inheritScene', 'inheritState', 'inheritBatchLogs', 'inheritSemanticQueue', 'inheritPasses', 'copyMutableState', 'inheritHistory']) {
    assert.throws(() => assertNoCutoffMapping({ [field]: true }), refusalCode(FORK_REFUSAL.CUTOFF_MAPPING_UNPROVABLE))
  }
})

// ── claim：可靠绑定 + 独立故事 + 零污染 ───────────────────────────────────

test('claim 成功：父子身份、独立 storyId、持久边界与绑定全部落盘', async () => {
  const h = makeHarness()
  const p = await prepareDefault(h.registry)
  const c = await claimDefault(h.registry, p.intentId)
  assert.equal(c.status, 'claimed')
  assert.equal(c.parentSessionId, PARENT_SESSION)
  assert.equal(c.childSessionId, CHILD_SESSION)
  assert.notEqual(c.childStoryId, c.parentStoryId, '新分支必须独立故事身份')
  assert.ok(c.childStoryId.startsWith('story-fk-'))
  assert.equal(c.inheritedEventCount, BOUNDARY)
  assert.equal(c.seedLength, BOUNDARY)
  assert.equal(c.durableBoundary, 'inheritedEventCount')
  assert.equal(c.ledgerBoundaryMapped, false)
  assert.equal(c.atSeq, AT_SEQ)
  assert.equal(h.bindings.get(CHILD_SESSION)?.storyId, c.childStoryId, '子会话已绑定独立故事')
  assert.equal(h.bindings.get(PARENT_SESSION)?.storyId, PARENT_STORY, '父绑定未被改动')
})

test('claim 持久化到 native-fork-bindings.json，且不含 firstLiveSeq', async () => {
  const h = makeHarness()
  const p = await prepareDefault(h.registry)
  const c = await claimDefault(h.registry, p.intentId, { firstLiveSeq: 21, firstLifecycleSeq: 20 })
  const raw = readFileSync(join(h.root, 'native-fork-bindings.json'), 'utf8')
  const parsed = JSON.parse(raw)
  const stored = parsed.records.find(r => r.intentId === p.intentId)
  // 进程内边界值绝不作为字段或数值落盘；只在 ignoredEphemeralBoundaries
  // 里以「被拒绝的字段名」出现（拒绝审计，不是边界本身）。
  assert.equal(Object.hasOwn(stored, 'firstLiveSeq'), false)
  assert.equal(Object.hasOwn(stored, 'firstLifecycleSeq'), false)
  assert.equal(raw.includes('"firstLiveSeq": 21'), false)
  assert.equal(raw.includes('"firstLifecycleSeq": 20'), false)
  assert.equal(stored.durableBoundary, 'inheritedEventCount')
  assert.equal(stored.inheritedEventCount, BOUNDARY)
  assert.equal(stored.ledgerBoundaryMapped, false)
  assert.deepEqual(c.ignoredEphemeralBoundaries, ['firstLiveSeq', 'firstLifecycleSeq'])
  assert.equal(parsed.schema, FORK_BINDING_SCHEMA)
})

test('新分支目录只含白名单文件，零继承账本/知识/场景/状态/批次日志', async () => {
  const h = makeHarness()
  const p = await prepareDefault(h.registry)
  const c = await claimDefault(h.registry, p.intentId)
  const files = readdirSync(join(h.stories, c.childStoryId)).sort()
  // M9：白名单新增 world.json（稳定世界资料可继承）。断言从「与白名单逐项相等」
  // 收紧为「目录内容全部属于白名单」——真正要守的是「没有继承切点之后的可变状态」，
  // 而不是「白名单恰好三个文件」。
  assert.ok(files.every(name => ALLOWED_CHILD_FILES.includes(name)),
    `新分支目录出现白名单外文件：${files.filter(name => !ALLOWED_CHILD_FILES.includes(name))}`)
  assert.deepEqual(c.inheritedMutableFiles, [])
  for (const forbidden of FORBIDDEN_CHILD_FILES) assert.equal(files.includes(forbidden), false)
  // 本 harness 的 stub 创建器只写三个文件；真实 createNativeForkStory 额外写 world.json。
  assert.ok(c.childStoryFiles.length >= 3)
})

test('新分支 state.md 不是父状态副本（插件内置种子）', async () => {
  const h = makeHarness()
  const p = await prepareDefault(h.registry)
  const c = await claimDefault(h.registry, p.intentId)
  const childState = readFileSync(join(h.stories, c.childStoryId, 'state.md'), 'utf8')
  assert.notEqual(childState, h.parentFiles['state.md'])
  assert.equal(childState.includes('切点之后'), false)
})

test('父故事目录逐字节零污染（含所有可变状态与批次日志）', async () => {
  const h = makeHarness()
  const before = dirDigest(h.parentDir)
  const p = await prepareDefault(h.registry)
  await claimDefault(h.registry, p.intentId)
  assert.equal(dirDigest(h.parentDir), before)
  assert.deepEqual(readdirSync(h.parentDir).sort(), [...Object.keys(h.parentFiles), 'snapshots'].sort())
})

test('两个不同 fork 得到互不相同的独立 storyId', async () => {
  const h = makeHarness()
  const p1 = await prepareDefault(h.registry)
  const p2 = await prepareDefault(h.registry)
  const c1 = await claimDefault(h.registry, p1.intentId, { childSessionId: CHILD_SESSION })
  const c2 = await claimDefault(h.registry, p2.intentId, { childSessionId: 'session-child-m3a-2' })
  assert.notEqual(c1.childStoryId, c2.childStoryId)
  assert.equal(h.bindings.get('session-child-m3a-2')?.storyId, c2.childStoryId)
})

// ── 安全拒绝分支 ──────────────────────────────────────────────────────────

test('切点错误：claim 的 atSeq 与 prepare 不一致 → 拒绝', async () => {
  const h = makeHarness()
  const p = await prepareDefault(h.registry)
  await assert.rejects(() => claimDefault(h.registry, p.intentId, { atSeq: 16 }), refusalCode(FORK_REFUSAL.CUTOFF_MISMATCH))
  assert.equal(h.created.length, 0, '拒绝发生在建故事之前')
})

test('切点映射请求：ledgerCutoffSeq / inheritLedger → 安全拒绝', async () => {
  const h = makeHarness()
  for (const field of ['ledgerCutoffSeq', 'inheritLedger', 'copyMutableState']) {
    const p = await prepareDefault(h.registry)
    await assert.rejects(() => claimDefault(h.registry, p.intentId, { [field]: 5 }), refusalCode(FORK_REFUSAL.CUTOFF_MAPPING_UNPROVABLE))
  }
})

test('只给 firstLiveSeq、缺 inheritedEventCount → 拒绝持久边界缺失', async () => {
  const h = makeHarness()
  const p = await prepareDefault(h.registry)
  await assert.rejects(() => h.registry.claim({ intentId: p.intentId, childSessionId: CHILD_SESSION, atSeq: AT_SEQ, firstLiveSeq: 21 }), refusalCode(FORK_REFUSAL.MISSING_DURABLE_BOUNDARY))
})

test('显式把 firstLiveSeq 当边界 → 拒绝', async () => {
  const h = makeHarness()
  const p = await prepareDefault(h.registry)
  await assert.rejects(() => claimDefault(h.registry, p.intentId, { boundarySource: 'firstLiveSeq' }), refusalCode(FORK_REFUSAL.EPHEMERAL_BOUNDARY))
})

test('seedLength 与 inheritedEventCount 不一致 → 拒绝', async () => {
  const h = makeHarness()
  const p = await prepareDefault(h.registry)
  await assert.rejects(() => claimDefault(h.registry, p.intentId, { seedLength: 21 }), refusalCode(FORK_REFUSAL.CUTOFF_MISMATCH))
})

test('normalizeDurableBoundary 只接受非负整数持久边界', () => {
  assert.deepEqual(normalizeDurableBoundary({ inheritedEventCount: 20 }).seedLength, 20)
  for (const bad of [-1, 1.2, '20', null, undefined]) {
    assert.throws(() => normalizeDurableBoundary({ inheritedEventCount: bad }), refusalCode(FORK_REFUSAL.MISSING_DURABLE_BOUNDARY))
  }
})

test('外部来源不明：无 intentId / 未知 intentId → 不认领', async () => {
  const h = makeHarness()
  await assert.rejects(() => h.registry.claim({ childSessionId: CHILD_SESSION, atSeq: AT_SEQ, inheritedEventCount: BOUNDARY }), refusalCode(FORK_REFUSAL.INVALID_INTENT))
  await assert.rejects(() => claimDefault(h.registry, `nfk-${randomUUID()}`), refusalCode(FORK_REFUSAL.UNTRUSTED_FORK_SOURCE))
  assert.equal(h.created.length, 0)
  assert.equal(h.bindings.has(CHILD_SESSION), false)
})

test('noteUnclaimedFork 只登记审计：不建故事、不绑定、不推断父子关系', async () => {
  const h = makeHarness()
  const before = dirDigest(h.parentDir)
  const r = await h.registry.noteUnclaimedFork({ childSessionId: 'session-external', reason: 'no-sekai-initiated-intent' })
  assert.equal(r.status, 'unclaimed')
  assert.equal(r.sourceKind, 'unknown-external')
  assert.equal(r.parentSessionId, undefined)
  assert.equal(r.childStoryId, undefined)
  assert.equal(h.created.length, 0)
  assert.equal(h.bindings.has('session-external'), false)
  assert.equal(dirDigest(h.parentDir), before)
})

test('重复 claim / 同一子会话二次认领 → 拒绝', async () => {
  const h = makeHarness()
  const p = await prepareDefault(h.registry)
  await claimDefault(h.registry, p.intentId)
  await assert.rejects(() => claimDefault(h.registry, p.intentId), refusalCode(FORK_REFUSAL.ALREADY_CLAIMED))
  const p2 = await prepareDefault(h.registry)
  await assert.rejects(() => claimDefault(h.registry, p2.intentId), refusalCode(FORK_REFUSAL.ALREADY_CLAIMED))
})

test('父子 session 身份相同 → 拒绝', async () => {
  const h = makeHarness()
  const p = await prepareDefault(h.registry)
  await assert.rejects(() => claimDefault(h.registry, p.intentId, { childSessionId: PARENT_SESSION }), refusalCode(FORK_REFUSAL.INVALID_SESSION_IDENTITY))
})

test('子会话已有绑定 → 拒绝覆盖', async () => {
  const h = makeHarness()
  h.bindings.set(CHILD_SESSION, { sessionId: CHILD_SESSION, storyId: 'story-other' })
  const p = await prepareDefault(h.registry)
  await assert.rejects(() => claimDefault(h.registry, p.intentId), refusalCode(FORK_REFUSAL.CHILD_ALREADY_BOUND))
})

test('新分支目录含被禁止的可变状态文件 → 拒绝，且父故事零污染', async () => {
  const h = makeHarness({ corruptChild: true })
  const before = dirDigest(h.parentDir)
  const p = await prepareDefault(h.registry)
  await assert.rejects(
    () => claimDefault(h.registry, p.intentId),
    error => { assert.equal(error.code, FORK_REFUSAL.MUTABLE_STATE_INHERIT); assert.ok(error.detail.forbidden.includes('ledger.jsonl')); return true },
  )
  assert.equal(dirDigest(h.parentDir), before)
})

test('缺少目录审计能力 → fail-closed 拒绝认领', async () => {
  const h = makeHarness({ noFileAudit: true })
  const p = await prepareDefault(h.registry)
  await assert.rejects(() => claimDefault(h.registry, p.intentId), refusalCode(FORK_REFUSAL.MISSING_FILE_AUDIT))
})

// ── 重启恢复 ──────────────────────────────────────────────────────────────

test('重启恢复：新建 registry + reload 后父子身份与谱系完整', async () => {
  const h = makeHarness()
  const p = await prepareDefault(h.registry)
  const c = await claimDefault(h.registry, p.intentId)
  const restarted = new NativeForkRegistry(h.deps)
  const restored = restarted.reload()
  assert.equal(restored.restored, 1)
  const binding = restarted.get(CHILD_SESSION)
  assert.equal(binding.intentId, p.intentId)
  assert.equal(binding.parentSessionId, PARENT_SESSION)
  assert.equal(binding.childStoryId, c.childStoryId)
  assert.equal(binding.inheritedEventCount, BOUNDARY)
  assert.equal(binding.durableBoundary, 'inheritedEventCount')
  assert.equal(binding.ledgerBoundaryMapped, false)
  assert.equal(restarted.status().claimed, 1)
  assert.equal(h.bindings.get(CHILD_SESSION)?.storyId, c.childStoryId)
})

test('重启恢复后仍拒绝重复认领（身份不漂移）', async () => {
  const h = makeHarness()
  const p = await prepareDefault(h.registry)
  await claimDefault(h.registry, p.intentId)
  const restarted = new NativeForkRegistry(h.deps)
  restarted.reload()
  await assert.rejects(() => claimDefault(restarted, p.intentId), refusalCode(FORK_REFUSAL.ALREADY_CLAIMED))
})

test('重启恢复：prepared 意图仍可继续认领', async () => {
  const h = makeHarness()
  const p = await prepareDefault(h.registry)
  const restarted = new NativeForkRegistry(h.deps)
  restarted.reload()
  assert.equal(restarted.status().prepared, 1)
  const c = await claimDefault(restarted, p.intentId)
  assert.equal(c.status, 'claimed')
  assert.equal(new NativeForkRegistry(h.deps).reload().restored, 1)
})

test('重启恢复：损坏的持久化文件 fail-closed，不产生幽灵身份', () => {
  const h = makeHarness()
  writeFileSync(join(h.root, 'native-fork-bindings.json'), '{ broken json', 'utf8')
  const restarted = new NativeForkRegistry(h.deps)
  const restored = restarted.reload()
  assert.equal(restored.restored, 0)
  assert.ok(restored.diagnostics.some(d => d.kind === 'corrupt-file'))
  assert.equal(restarted.get(CHILD_SESSION), null)
  assert.equal(restarted.status().claimed, 0)
})
