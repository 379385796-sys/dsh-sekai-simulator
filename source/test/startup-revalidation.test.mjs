/**
 * M5-E · 启动重检与停用台账耐久性：定向测试（确定性，零 Provider）。
 *
 *  B1: 上次非干净关闭 → 绑定会话在首个模型请求前进入重检；干净关闭不误报。
 *  B3: 缺失/损坏/截断台账 → 记录不可作为安全证明，启动重检兜底。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { RoleplayLabService } from '../index.js'
import { DEACTIVATION_SCHEMA } from '../deactivation.js'
import { ADMISSION_REFUSAL } from '../request-admission.js'

const SESSION = 'session-m5e-startup'
const STORY = 'story-m5e-startup'
const LIFECYCLE_SCHEMA = 'sekai-roleplay-lifecycle/1'

function makeService({ list } = {}) {
  const ctx = new Context()
  class Sessions extends Service {
    constructor(c) { super(c, 'sessions') }
    list() { return typeof list === 'function' ? list() : [] }
    get() { return undefined }
  }
  new Sessions(ctx)
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-m5e-'))
  const service = new RoleplayLabService(ctx, { dataDir, contextLifecycle: true }, () => ({ active: [] }))
  service.sessionPreset = () => ({ available: true, preset: 'roleplay-lab' })
  return { ctx, service, dataDir }
}

function bind(service, sessionId = SESSION, storyId = STORY) {
  service.bindings.set(String(sessionId), { sessionId: String(sessionId), storyId, createdAt: 1, updatedAt: 1 })
  service.bindingsAtStart = new Set([String(sessionId)])
}

function writeLifecycle(service, value) {
  writeFileSync(service.lifecycleFile, JSON.stringify(value), 'utf8')
}

test('B1a 首次启动（无上次生命周期）→ 启动重检义务', () => {
  const { service } = makeService()
  const ledger = service.loadDeactivation()
  assert.equal(ledger.missing, true)
  service.startLifecycle(ledger)
  assert.equal(service.startupRevalidation?.required, true)
  assert.match(service.startupRevalidation.reason, /previous-lifecycle/)
  const written = JSON.parse(readFileSync(service.lifecycleFile, 'utf8'))
  assert.equal(written.schema, LIFECYCLE_SCHEMA)
  assert.equal(written.phase, 'started')
  assert.equal(written.clean, false)
})

test('B1b 上次干净关闭 → 不误报启动重检', () => {
  const { service } = makeService()
  writeLifecycle(service, { schema: LIFECYCLE_SCHEMA, runId: 'prev', phase: 'shutdown', clean: true })
  service.startLifecycle(service.loadDeactivation())
  assert.equal(service.startupRevalidation, null)
})

test('B1c 上次非干净关闭 → 绑定会话在首个请求前被拒绝', () => {
  const { service } = makeService()
  bind(service)
  writeLifecycle(service, { schema: LIFECYCLE_SCHEMA, runId: 'prev', phase: 'started', clean: false })
  service.startLifecycle(service.loadDeactivation())
  service.startupPending.set(SESSION, {
    kind: 'startup', sessionId: SESSION, status: 'startup-revalidation', revalidationRequired: true,
  })
  const pending = service.pendingDeactivationOf(SESSION)
  assert.equal(pending.status, 'startup-revalidation')
  const verdict = service.admitRequest({ sessionId: SESSION, messages: [] })
  assert.equal(verdict.decision, 'deny')
  assert.equal(verdict.refusal.code, ADMISSION_REFUSAL.DEACTIVATION_PENDING)
})

test('B1d 冷会话尚未加载：绑定即可建立启动重检义务', () => {
  const { service } = makeService()
  bind(service)
  service.startLifecycle(service.loadDeactivation())
  const pending = service.pendingDeactivationOf(SESSION)
  assert.equal(pending.kind, 'startup')
  assert.equal(pending.status, 'startup-revalidation')
})

test('B1e 未绑定会话不因启动重检被拦截', () => {
  const { service } = makeService()
  service.startLifecycle(service.loadDeactivation())
  assert.equal(service.pendingDeactivationOf('session-other'), null)
})

test('B1f 启动扫描：绑定会话被标记，未绑定会话不标记', () => {
  const session = { id: SESSION, deriveMessages: () => [], snapshotEvents: () => [], surface: { nodes: [] } }
  const other = { id: 'session-other', deriveMessages: () => [], snapshotEvents: () => [], surface: { nodes: [] } }
  const { service } = makeService({ list: () => [session, other] })
  bind(service)
  service.startLifecycle(service.loadDeactivation())
  service.scanStartupSessions()
  assert.equal(service.startupScan.ok, true)
  assert.equal(service.startupScan.checked, 1)
  assert.equal(service.startupPending.has(SESSION), true)
  assert.equal(service.startupPending.has('session-other'), false)
})

test('B1g 启动扫描不可用：fail-closed，不宣称清扫完成', () => {
  const { service } = makeService({ list: () => { throw new Error('sessions unavailable') } })
  bind(service)
  service.startLifecycle(service.loadDeactivation())
  service.scanStartupSessions()
  assert.equal(service.startupScan.ok, false)
  assert.ok(service.startupUnknown)
  const pending = service.pendingDeactivationOf(SESSION)
  assert.equal(pending.status, 'startup-check-unavailable')
})

test('B3a 台账缺失且已有绑定 → 启动重检理由包含 ledger-missing', () => {
  const { service } = makeService()
  bind(service)
  const ledger = service.loadDeactivation()
  assert.equal(ledger.missing, true)
  service.startLifecycle(ledger)
  assert.match(service.startupRevalidation.reason, /deactivation-ledger-missing-with-bindings/)
})

test('B3b 台账坏行 → 记录损坏，但前面的有效记录仍可解析', () => {
  const { service } = makeService()
  writeFileSync(service.deactivationFile, [
    JSON.stringify({ schema: DEACTIVATION_SCHEMA, kind: 'deactivation', sessionId: SESSION, revalidationRequired: true, status: 'pending-retirement' }),
    '{"schema":"sekai-controlled-deactivation/1","kind":"deactivation","sessionId":"broken"',
  ].join('\n'), 'utf8')
  const ledger = service.loadDeactivation()
  assert.equal(ledger.malformed, 1)
  assert.equal(service.ledgerDamaged, true)
  assert.equal(service.pendingDeactivationOf(SESSION) !== null, true)
})

test('B3c 超过 500 条时按会话取最后记录，不被内存截断丢失', () => {
  const { service } = makeService()
  const lines = []
  for (let i = 0; i < 501; i += 1) {
    lines.push(JSON.stringify({
      schema: DEACTIVATION_SCHEMA, kind: 'deactivation', sessionId: SESSION,
      status: 'pending-retirement', revalidationRequired: true, at: `t${i}`,
    }))
  }
  lines.push(JSON.stringify({
    schema: DEACTIVATION_SCHEMA, kind: 'revalidation', sessionId: SESSION, status: 'done', retired: [],
  }))
  writeFileSync(service.deactivationFile, lines.join('\n') + '\n', 'utf8')
  service.loadDeactivation()
  assert.equal(service.pendingDeactivationOf(SESSION), null)
})

test('B3d 截断最后一行：坏行被忽略，前面的 pending 保留', () => {
  const { service } = makeService()
  const good = JSON.stringify({
    schema: DEACTIVATION_SCHEMA, kind: 'deactivation', sessionId: SESSION,
    status: 'pending-retirement', revalidationRequired: true,
  })
  writeFileSync(service.deactivationFile, `${good}\n{"schema":"sekai-controlled-`, 'utf8')
  service.loadDeactivation()
  assert.equal(service.pendingDeactivationOf(SESSION) !== null, true)
})

test('B3e 生命周期写入是原子替换，不留下临时文件', () => {
  const { service, dataDir } = makeService()
  service.writeLifecycle({ schema: LIFECYCLE_SCHEMA, runId: 'x', phase: 'started', clean: false })
  const text = readFileSync(service.lifecycleFile, 'utf8')
  assert.equal(JSON.parse(text).runId, 'x')
  const leftovers = readdirSync(dataDir).filter(name => name.endsWith('.tmp'))
  assert.deepEqual(leftovers, [])
  assert.equal(existsSync(service.lifecycleFile), true)
})
