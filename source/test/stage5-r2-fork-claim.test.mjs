import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { apply as applyAgent } from '../agent.js'
import { sessionSendRefusal } from '../session-send-boundary.js'

// Stage 5 R2 生命周期：官方 Fork 子会话未认领时的可见拒绝、会话内认领入口与安全边界。
// 背景：旧行为在 llm/stream 发送边界拒绝，宿主只记 turn/end blocked，界面显示“已完成”的空回合；
// 且旧指引指向已按作者裁定移除的 Workbench「认领官方分支」，作者无法完成认领。

const CHILD = 'session-stage5-fork-child'
const PARENT = 'session-stage5-fork-parent'

function forkHost() {
  const session = { id: CHILD, isSeeded: true, agentPreset: 'roleplay-lab' }
  const events = [
    { type: 'agent-preset/selected', seq: 0, data: { agentPreset: 'roleplay-lab' } },
    { type: 'user/message', seq: 1, data: { source: { kind: 'roleplay-lab/context' }, message: { content: [{ type: 'text', text: '父故事历史' }] } } },
  ]
  return { session, inheritedEventCount: 2, events }
}

function fakeCtx(host, service) {
  const handlers = {}
  const ctx = {
    on(name, fn) { (handlers[name] ??= []).push(fn) },
    get(name) {
      if (name === 'sessions') return { get: id => (id === host.session.id ? host : undefined) }
      if (name === 'sessionQuery') return { async readSession(id) { return id === host.session.id ? host : undefined } }
      return undefined
    },
    logger: { warn() {}, error() {}, info() {} },
    systemPrompt: { section() {}, context() {} },
    roleplayLab: service,
  }
  applyAgent(ctx)
  return { ctx, handlers }
}

const unclaimedService = () => ({
  presetId: 'roleplay-lab', getBinding: () => null, getNativeForkBinding: () => null,
  formerBindings: new Map(), pendingBindings: [], listBindings: () => [],
})

test('unclaimed seeded fork child: pre-step throws a visible error instead of a silent blocked turn', async () => {
  const host = forkHost()
  const service = unclaimedService()
  const { ctx, handlers } = fakeCtx(host, service)
  const preStep = handlers['agent/pre-step']?.[0]
  assert.equal(typeof preStep, 'function', 'agent.js must register the admission pre-step')
  const refusal = await sessionSendRefusal(ctx, service, CHILD)
  assert.equal(refusal?.code, 'E_SEKAI_FORK_UNCLAIMED')
  await assert.rejects(
    preStep({ agent: { id: CHILD, session: host.session }, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] })),
    error => {
      assert.equal(error instanceof Error, true, 'must throw Error so the host records a visible error turn; a reject is shown as an empty completed turn')
      assert.match(error.message, /尚未认领的原生分支/)
      assert.match(error.message, /已阻止发送/)
      assert.match(error.message, /核对历史切点并确认恢复/)
      assert.doesNotMatch(error.message, /认领官方分支/, 'stale removed-workbench guidance must not be shown')
      return true
    },
  )
})

test('claimed fork child with a matching persisted prefix passes the send boundary', async () => {
  const host = forkHost()
  const claim = {
    status: 'claimed', intentId: 'nfo-stage5', parentSessionId: PARENT, childSessionId: CHILD,
    childStoryId: 'story-stage5-fork', inheritedEventCount: 2, seedLength: 2, atSeq: 1,
    durableBoundary: 'inheritedEventCount', hostPrefixVerified: true,
  }
  const binding = { storyId: 'story-stage5-fork', sessionId: CHILD }
  const story = {
    id: 'story-stage5-fork',
    nativeFork: { intentId: 'nfo-stage5', childSessionId: CHILD, parentSessionId: PARENT, durableBoundary: 'inheritedEventCount' },
  }
  const service = {
    presetId: 'roleplay-lab',
    getBinding: id => (id === CHILD ? binding : null),
    getNativeForkBinding: id => (id === CHILD ? claim : null),
    formerBindings: new Map(), pendingBindings: [], listBindings: () => [binding],
    storyMeta: id => (id === 'story-stage5-fork' ? story : null),
  }
  const { ctx } = fakeCtx(host, service)
  assert.equal(await sessionSendRefusal(ctx, service, CHILD), null)
})

test('unclaimed seeded fork child with a corrupt claim stays blocked (fail-closed)', async () => {
  const host = forkHost()
  const claim = {
    status: 'claimed', intentId: 'nfo-stage5', parentSessionId: PARENT, childSessionId: CHILD,
    childStoryId: 'story-stage5-fork', inheritedEventCount: 99, seedLength: 2, atSeq: 1,
    durableBoundary: 'inheritedEventCount', hostPrefixVerified: true,
  }
  const binding = { storyId: 'story-stage5-fork', sessionId: CHILD }
  const service = {
    presetId: 'roleplay-lab', getBinding: id => (id === CHILD ? binding : null),
    getNativeForkBinding: id => (id === CHILD ? claim : null),
    formerBindings: new Map(), pendingBindings: [], listBindings: () => [binding],
    storyMeta: () => ({ nativeFork: {} }),
  }
  const { ctx } = fakeCtx(host, service)
  assert.equal((await sessionSendRefusal(ctx, service, CHILD))?.code, 'E_SEKAI_FORK_UNCLAIMED')
})

test('client keeps the in-session fork claim banner wired to discover + adopt-official', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.ok(source.includes('function ForkClaimBanner('), 'in-session claim banner exists inside native dock (no Workbench restored)')
  assert.ok(source.includes('h(ForkClaimBanner, { key: sessionId, sessionId })'), 'banner mounted in RoleplayDockBody')
  assert.ok(source.includes("'/native-fork/discover?childSessionId=' + encodeURIComponent(sessionId)"))
  assert.ok(source.includes("'/native-fork/adopt-official'"))
  assert.ok(source.includes('confirmMissing: true, confirmedStateText: true, stateText, sceneConfirmed: true, scene'))
  assert.ok(source.includes('此会话是尚未认领的原生分支'))
  assert.ok(!source.includes('认领官方分支'), 'stale removed-workbench guidance must not remain in client')
})
