import { seedBinding } from './fixtures/seed-binding.mjs'
/**
 * M5-D · 受控停用与重新启用重检：定向测试（确定性、零 Provider）。
 *
 *  D1  有界会话：退休自有帧，原始 user/message 事件保留；
 *  D2  重复停用：不重复退休，只追加审计记录；
 *  D3  开放 turn：停用不写 surface，登记重检义务；
 *  D4  不可验证帧：整体拒绝，不部分退休；
 *  D5  未绑定但有帧：拒绝并登记，不猜测删除；
 *  D6  会话不在 live registry：只登记，不写事件；
 *  D7  重新启用重检：残留帧被退休，请求边界解除 pending；
 *  D8  重检遇到不可验证帧：拒绝，保持 pending，不写事件；
 *  D9  投影冲突：拒绝，退休列表为空；
 *  D10 纯函数：turn 边界、未绑定判定、记录构造。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { createSession as createNativeSession } from './fixtures/rc4-session.mjs'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { RoleplayLabService } from '../index.js'
import {
  CONTEXT_SOURCE, RETIRED_SOURCE, contextProjection, prepareContext,
} from '../context-lifecycle.js'
import {
  DEACTIVATION_REFUSAL, DEACTIVATION_SCHEMA, DEACTIVATION_STATUS,
  deactivationReason, deactivationRecord, hasOpenTurn, planDeactivationFrames,
  revalidationReason, revalidationRecord,
} from '../deactivation.js'
import { RESTORE_REFUSAL } from '../restore-guard.js'
import { ADMISSION_REFUSAL } from '../request-admission.js'

const SESSION = 'session-m5d'
const STORY_TITLE = 'M5-D'

const fold = session => session.snapshotEvents().reduce(contextProjection.apply, contextProjection.init())
const framesOf = session => session.deriveMessages().filter(message => message.source?.kind === CONTEXT_SOURCE)
const retirementsOf = session => session.snapshotEvents()
  .filter(event => event.type === 'developer/message' && event.data?.message?.source?.kind === RETIRED_SOURCE)

let storySeq = 0
function partsFor(storyId, stateText = '状态一') {
  return {
    scene: '回廊', state: stateText, cognition: '奥琳只知道门后有人。', memory: '',
    meta: { storyId, stateVersion: 1, sceneHash: 'scene-hash', rulePackVersion: 1, ruleHash: 'rule-hash', cardHashes: [] },
    evidenceInputs: {
      ledger: { events: [{ seq: 0, kind: 'turn' }], lastSeq: 0, consistent: true },
      story: { id: storyId, sceneVersion: 1 }, cards: [], consistent: true,
    },
  }
}

function makeService({ contextStateOf } = {}) {
  const ctx = new Context()
  const sessions = new Map()
  class Agents extends Service {
    constructor(c) { super(c, 'agents') }
    get(id) { const session = sessions.get(String(id)); return session ? { session } : undefined }
  }
  class Sessions extends Service {
    constructor(c) { super(c, 'sessions') }
    get(id) { return sessions.get(String(id)) }
    list() { return [...sessions.values()] }
  }
  new Agents(ctx); new Sessions(ctx)
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-m5d-'))
  const service = new RoleplayLabService(ctx, { dataDir, contextLifecycle: true }, contextStateOf ?? (session => fold(session)))
  service.sessionPreset = () => ({ available: true, preset: 'roleplay-lab' })
  return { ctx, service, sessions, dataDir }
}

async function fixture({ bind = true, createSession = true, contextStateOf } = {}) {
  const env = makeService({ contextStateOf })
  const created = await env.service.createStory({ title: `M5-D ${++storySeq}` })
  const storyId = created.story.id
  if (bind) await seedBinding(env.service, SESSION, storyId)
  const session = createSession ? createNativeSession(SESSION) : null
  if (session) env.sessions.set(SESSION, session)
  const agent = session
    ? { session, ctx: { get: name => (name === 'roleplayLab' ? env.service : undefined) } }
    : null
  return { ...env, storyId, session, agent }
}

function writeFrame(service, session, parts, position = { turn: 1, step: 1 }) {
  const prepared = service.prepareContextView(session, parts, position)
  service.reconcileContextView(session, parts, position, prepared)
  session.append('user/message', prepared.message, { surfaceOp: 'append' })
  return prepared.message
}

function appendedRetirementReason(session) {
  const events = retirementsOf(session)
  return events.length > 0 ? events[events.length - 1].data.message.source.reason : null
}

function logOf(service) {
  return readFileSync(service.deactivationFile, 'utf8')
    .split('\n').filter(line => line.trim() !== '').map(line => JSON.parse(line))
}

// ── D10 纯函数 ─────────────────────────────────────────────────────────────

test('D10a hasOpenTurn 与宿主 turn/start、turn/end 规则一致', () => {
  assert.equal(hasOpenTurn([]), null)
  assert.equal(hasOpenTurn([{ type: 'turn/start', data: { turn: 3 } }, { type: 'turn/end', data: { turn: 3 } }]), null)
  assert.equal(hasOpenTurn([{ type: 'turn/start', data: { turn: 3 } }]), 3)
  assert.equal(hasOpenTurn([
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'turn/end', data: { turn: 1 } },
    { type: 'turn/start', data: { turn: 5 } },
  ]), 5)
})

test('D10b 未绑定且无自有帧：不需要退休', () => {
  const plan = planDeactivationFrames({
    sessionId: SESSION, binding: null, state: { active: [] },
    messages: [], events: [], surfaceNodes: [],
  })
  assert.equal(plan.ok, true)
  assert.equal(plan.status, DEACTIVATION_STATUS.UNBOUND)
})

test('D10c 记录构造保留 schema 与重检义务', () => {
  const record = deactivationRecord({
    trigger: 'controlled-disable', sessionId: SESSION, storyId: 'story-1',
    status: DEACTIVATION_STATUS.RETIRED, retired: [{ seq: 4 }],
  })
  assert.equal(record.schema, DEACTIVATION_SCHEMA)
  assert.equal(record.kind, 'deactivation')
  assert.equal(record.revalidationRequired, true)
  assert.deepEqual(record.retired, [{ seq: 4 }])
  const revalidation = revalidationRecord({ sessionId: SESSION, status: 'done' })
  assert.equal(revalidation.kind, 'revalidation')
  assert.equal(revalidation.status, 'done')
})

test('D10d 停用与重检使用不同的退休 reason', () => {
  assert.equal(deactivationReason({ reason: 'restore-stale' }), 'controlled-disable')
  assert.equal(deactivationReason({ reason: 'restore-inherited-parent' }), 'controlled-disable-inherited-parent')
  assert.equal(revalidationReason({ reason: 'restore-stale' }), 'controlled-reenable')
  assert.equal(revalidationReason({ reason: 'restore-inherited-parent' }), 'controlled-reenable-inherited-parent')
})

// ── D1 / D2 ────────────────────────────────────────────────────────────────

test('D1 受控停用：不写 surface，只登记待退休意图，原始事件保留', async () => {
  const env = await fixture()
  const message = writeFrame(env.service, env.session, partsFor(env.storyId))
  const other = createUserMessage({ content: [{ type: 'text', text: '普通用户消息' }] })
  env.session.append('user/message', other, { surfaceOp: 'append' })
  const before = env.session.snapshotEvents().length

  const result = await env.service.deactivate('controlled-disable')
  assert.equal(result.sessions, 1)
  assert.equal(result.retired, 0)
  assert.equal(result.records[0].sessionId, SESSION)
  assert.equal(result.records[0].status, DEACTIVATION_STATUS.PENDING_RETIREMENT)
  assert.equal(result.records[0].pendingFrames, 1)
  assert.equal(framesOf(env.session).length, 1, '停用阶段不得改 surface')
  assert.equal(retirementsOf(env.session).length, 0)
  assert.equal(env.session.snapshotEvents().length, before, '停用阶段不得追加任何事件')
  const raw = JSON.stringify(env.session.snapshotEvents())
  assert.ok(raw.includes(message.id), '原始帧事件必须保留')
  assert.ok(raw.includes('普通用户消息'), '其他插件/用户消息不得被清理')
  const record = logOf(env.service).find(row => row.sessionId === SESSION && row.status === DEACTIVATION_STATUS.PENDING_RETIREMENT)
  assert.ok(record)
  assert.equal(record.retired.length, 0)
  assert.ok(env.service.pendingDeactivationOf(SESSION))
})

test('D2 重复停用：surface 不变，重复登记待退休意图', async () => {
  const env = await fixture()
  writeFrame(env.service, env.session, partsFor(env.storyId))
  await env.service.deactivate()
  const afterFirst = env.session.snapshotEvents().length
  const retirements = retirementsOf(env.session).length
  const result = await env.service.deactivate()
  assert.equal(result.retired, 0)
  assert.equal(result.records[0].status, DEACTIVATION_STATUS.PENDING_RETIREMENT)
  assert.equal(env.session.snapshotEvents().length, afterFirst, '第二次停用不得再写 surface')
  assert.equal(retirementsOf(env.session).length, retirements)
})

// ── D3 / D4 / D5 / D6 / D9 ────────────────────────────────────────────────

test('D3 开放 turn：停用不写 surface，登记重检义务', async () => {
  const env = await fixture()
  writeFrame(env.service, env.session, partsFor(env.storyId))
  env.session.append('turn/start', { turn: 1 })
  const before = env.session.snapshotEvents().length
  const result = await env.service.deactivate()
  assert.equal(result.records[0].status, DEACTIVATION_STATUS.TURN_ACTIVE)
  assert.equal(result.records[0].refusal, DEACTIVATION_REFUSAL.TURN_ACTIVE)
  assert.equal(env.session.snapshotEvents().length, before)
  assert.equal(framesOf(env.session).length, 1)
  assert.ok(env.service.pendingDeactivationOf(SESSION))
})

test('D4 不可验证帧：整体拒绝，不部分退休', async () => {
  const env = await fixture()
  writeFrame(env.service, env.session, partsFor(env.storyId))
  const bad = createUserMessage({
    content: [{ type: 'text', text: '伪造帧' }],
    source: {
      kind: CONTEXT_SOURCE, version: 1, sessionId: SESSION, storyId: env.storyId, branchId: env.storyId,
      revision: 'forged', textHash: 'forged', ledgerSeq: 0, revisions: {}, frames: [],
    },
  })
  env.session.append('user/message', bad, { surfaceOp: 'append' })
  const before = env.session.snapshotEvents().length
  const result = await env.service.deactivate()
  assert.equal(result.records[0].status, DEACTIVATION_STATUS.PROJECTION_CONFLICT)
  assert.equal(result.records[0].refusal, RESTORE_REFUSAL.FRAME_UNVERIFIABLE)
  assert.equal(env.session.snapshotEvents().length, before)
  assert.equal(retirementsOf(env.session).length, 0)
  assert.equal(framesOf(env.session).length, 2)
})

test('D5 未绑定但有帧：拒绝并登记，不猜测删除', async () => {
  const env = await fixture({ bind: false })
  writeFrame(env.service, env.session, partsFor('story-unbound'))
  const before = env.session.snapshotEvents().length
  const result = await env.service.deactivate()
  assert.equal(result.records[0].status, DEACTIVATION_STATUS.UNBOUND_FRAMES)
  assert.equal(result.records[0].refusal, DEACTIVATION_REFUSAL.UNBOUND_FRAMES)
  assert.equal(env.session.snapshotEvents().length, before)
  assert.equal(framesOf(env.session).length, 1)
})

test('D6 会话不在 live registry：只登记，不写事件', async () => {
  const env = await fixture({ createSession: false })
  const result = await env.service.deactivate()
  assert.equal(result.records[0].sessionId, SESSION)
  assert.equal(result.records[0].status, DEACTIVATION_STATUS.SESSION_MISSING)
  assert.ok(env.service.pendingDeactivationOf(SESSION))
})

test('D9 投影冲突：拒绝，退休列表为空', async () => {
  const env = await fixture()
  writeFrame(env.service, env.session, partsFor(env.storyId))
  const session = env.session
  const state = {
    active: [
      ...fold(session).active,
      { seq: 999, id: 'ghost', hash: 'h', storyId: env.storyId, sessionId: SESSION, revision: 'r' },
    ],
  }
  const plan = planDeactivationFrames({
    sessionId: SESSION, binding: { storyId: env.storyId }, state,
    messages: session.deriveMessages(), events: session.snapshotEvents(),
    surfaceNodes: session.surface?.nodes,
  })
  assert.equal(plan.ok, false)
  assert.equal(plan.status, DEACTIVATION_STATUS.PROJECTION_CONFLICT)
  assert.equal(plan.stale, undefined)
  assert.ok(plan.refusals.some(item => item.code === 'E_RESTORE_PROJECTION_CONFLICT'))
})

// ── D7 / D8 ───────────────────────────────────────────────────────────────

test('D7 重新启用重检：残留帧被退休，pending 解除', async () => {
  const env = await fixture()
  writeFrame(env.service, env.session, partsFor(env.storyId))
  await env.service.deactivate()
  assert.equal(framesOf(env.session).length, 1)
  assert.ok(env.service.pendingDeactivationOf(SESSION))
  // 停用后不会再由本插件写帧；这里直接进入重新启用后的重检。
  const result = env.service.revalidateDeactivated(env.session, { turn: 2, step: 1 })
  assert.equal(result.ok, true)
  assert.equal(result.revalidated, true)
  assert.equal(result.retired.length, 1)
  assert.equal(framesOf(env.session).length, 0)
  assert.equal(appendedRetirementReason(env.session), 'controlled-reenable')
  assert.equal(env.service.pendingDeactivationOf(SESSION), null)
  assert.equal(env.service.revalidateDeactivated(env.session).skipped, true)
  const done = logOf(env.service).filter(row => row.kind === 'revalidation' && row.status === 'done')
  assert.equal(done.length, 1)
})

test('D8 重检遇到不可验证帧：拒绝、保持 pending、不写事件', async () => {
  const env = await fixture()
  writeFrame(env.service, env.session, partsFor(env.storyId))
  await env.service.deactivate()
  const bad = createUserMessage({
    content: [{ type: 'text', text: '残留坏帧' }],
    source: {
      kind: CONTEXT_SOURCE, version: 1, sessionId: SESSION, storyId: env.storyId, branchId: env.storyId,
      revision: 'forged', textHash: 'forged', ledgerSeq: 0, revisions: {}, frames: [],
    },
  })
  env.session.append('user/message', bad, { surfaceOp: 'append' })
  const before = env.session.snapshotEvents().length
  const result = env.service.revalidateDeactivated(env.session)
  assert.equal(result.ok, false)
  assert.equal(result.code, RESTORE_REFUSAL.FRAME_UNVERIFIABLE)
  assert.equal(env.session.snapshotEvents().length, before)
  assert.ok(env.service.pendingDeactivationOf(SESSION))
})


for (const entry of ['diagnostic', 'restore-guard']) {
  test(`P2-1 ${entry}: deduplicates one refusal until successful revalidation`, async () => {
    let projectionConflict = false
    const env = await fixture({
      contextStateOf(session) {
        const state = fold(session)
        if (!projectionConflict) return state
        return {
          ...state,
          active: [...state.active, {
            seq: 999, id: 'ghost', hash: 'h', storyId: env.storyId, sessionId: SESSION, revision: 'r',
          }],
        }
      },
    })
    const { service, session, agent, storyId } = env
    const parts = partsFor(storyId, '重新启用后的状态')
    const position = { turn: 2, step: 1 }
    const check = entry === 'diagnostic'
      ? () => service.revalidateDeactivated(session, position)
      : () => service.applyRestoreGuard(agent, parts, position)
    const refusals = () => logOf(service).filter(row =>
      row.sessionId === SESSION && row.kind === 'revalidation' && row.status === 'refused')

    writeFrame(service, session, partsFor(storyId))
    await service.deactivate()
    projectionConflict = true
    for (const attempt of [1, 2]) {
      assert.equal(check().code, RESTORE_REFUSAL.PROJECTION_CONFLICT, `refusal ${attempt}`)
      assert.equal(refusals().length, 1)
    }
    assert.equal(refusals()[0].refusal.code, RESTORE_REFUSAL.PROJECTION_CONFLICT)
    assert.ok(service.pendingDeactivationOf(SESSION))

    projectionConflict = false
    if (entry === 'diagnostic') {
      assert.equal(check().revalidated, true)
    } else {
      assert.equal(check().deferredRevalidation, true)
      const prepared = service.prepareContextView(session, parts, position)
      service.reconcileContextView(session, parts, position, prepared)
    }
    assert.equal(service.pendingDeactivationOf(SESSION), null)

    writeFrame(service, session, parts, { turn: 3, step: 1 })
    await service.deactivate()
    projectionConflict = true
    for (const attempt of [1, 2]) {
      assert.equal(check().code, RESTORE_REFUSAL.PROJECTION_CONFLICT, `new refusal ${attempt}`)
      assert.equal(refusals().length, 2, 'successful revalidation lets the same refusal be logged again')
    }
  })
}

// ── 请求闸门 ───────────────────────────────────────────────────────────────

test('D11 停用后请求准入直接拒绝，重检完成后解除', async () => {
  const env = await fixture()
  writeFrame(env.service, env.session, partsFor(env.storyId))
  await env.service.deactivate()
  const denied = env.service.admitRequest({ sessionId: SESSION, messages: env.session.deriveMessages() })
  assert.equal(denied.ok, false)
  assert.equal(denied.reason, ADMISSION_REFUSAL.DEACTIVATION_PENDING)
  env.service.revalidateDeactivated(env.session)
  // 重检完成后不再命中 pending；后续判定取决于正常准入条件。
  const after = env.service.admitRequest({ sessionId: SESSION, messages: env.session.deriveMessages() })
  assert.notEqual(after.reason, ADMISSION_REFUSAL.DEACTIVATION_PENDING)
})
