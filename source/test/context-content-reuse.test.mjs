import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  CONTEXT_SOURCE,
  contextProjection,
  contextTextHashOf,
  isOwnedContext,
  prepareContext,
  reusableContentIdenticalContext,
  reusableContext,
  verifyReusedContext,
} from '../context-lifecycle.js'
import { RoleplayLabService } from '../index.js'
import { createSession } from './fixtures/rc4-session.mjs'

const baseParts = (overrides = {}) => ({
  scene: '【场景】旧码头钟表铺｜在场：林岚',
  state: '【状态】一切照旧。',
  cognition: '',
  memory: '',
  meta: { storyId: 'story-1', stateHash: 'hash-a', stateTurnsSinceConfirm: 0 },
  evidenceInputs: { ledger: { events: [], lastSeq: 0 }, story: { id: 'story-1', ledgerSeq: 0 }, cards: [] },
  ...overrides,
})

const fold = session => session.snapshotEvents().reduce(contextProjection.apply, contextProjection.init())
const activeFrames = session => session.deriveMessages().filter(m => m.source?.kind === CONTEXT_SOURCE)

function makeService() {
  const service = Object.create(RoleplayLabService.prototype)
  const sessions = new Map()
  service.ctx = { get: () => undefined }
  service.config = { requestAdmission: true }
  service.contextLifecycleEnabled = () => true
  service.contextStateOf = session => fold(session)
  service.getBinding = () => ({ storyId: 'story-1' })
  service.lastRestore = () => undefined
  service.pendingDeactivationOf = () => null
  service.captureContextAdmission = (session, parts) => { (service.captured ??= []).push({ id: session.id, parts }) }
  service.restoreStates = new WeakMap()
  service.contextDiagnostics = new WeakMap()
  service.evidenceSessions = new Map()
  service.registerSession = (session) => { sessions.set(session.id, session); service.evidenceSessions.set(String(session.id), { deref: () => session }) }
  return service
}

function runStep(service, session, parts, { turn, step }) {
  const prepared = service.prepareContextView(session, parts, { turn, step })
  const plan = { parts, message: prepared?.message ?? null, reuse: prepared?.reuse ?? null, turn, step }
  // Reconcile first (retires old frame in place), then commit desired frame onto surface.
  const resultMessage = service.reconcileContextView(session, parts, { turn, step }, plan)
  if (plan.message && !session.deriveMessages().some(m => m.id === plan.message.id)) {
    session.append('user/message', plan.message, { surfaceOp: 'append' })
  }
  return { plan, resultMessage, diag: service.contextDiagnostics.get(session) }
}

test('contextTextHashOf matches prepareContext textHash for base and Stage 2 field orders', () => {
  const p1 = baseParts()
  assert.equal(contextTextHashOf(p1), prepareContext('s-1', p1).source.textHash)
  const p2 = baseParts({ stage2: { enabled: true, residency: { r: 1 } }, stage2Presence: '在场三人', stage2FullCards: '完整卡', stage2MiniCards: '小卡' })
  assert.equal(contextTextHashOf(p2), prepareContext('s-1', p2).source.textHash)
  assert.equal(contextTextHashOf(null), prepareContext('s-1', { scene: '' })?.source.textHash ?? contextTextHashOf({}), contextTextHashOf(null))
})

test('reusableContentIdenticalContext matches textHash only and leaves legacy reusableContext contract untouched', () => {
  const session = createSession('s-pure', [])
  const p1 = baseParts()
  const p2 = baseParts({ evidenceInputs: { ledger: { events: [{ id: 'e1' }], lastSeq: 1 }, story: { id: 'story-1', ledgerSeq: 1 }, cards: [] }, meta: { storyId: 'story-1', stateHash: 'hash-a', stateTurnsSinceConfirm: 1 } })
  const m1 = prepareContext(session.id, p1)
  const m2 = prepareContext(session.id, p2)
  assert.equal(m1.source.textHash, m2.source.textHash, 'fixture differs only in non-rendered metadata')
  assert.notEqual(m1.source.revision, m2.source.revision)
  const entry = { seq: 1, id: m1.id, hash: m1.source.textHash, storyId: m1.source.storyId, sessionId: m1.source.sessionId, revision: m1.source.revision }
  assert.equal(reusableContext(session, { active: [entry] }, m2), null, 'legacy strict-revision reusableContext unchanged')
  assert.equal(reusableContentIdenticalContext(session, { active: [entry] }, m2), entry)
  assert.equal(reusableContentIdenticalContext({ id: 'other-session' }, { active: [entry] }, m2), null)
  assert.equal(reusableContentIdenticalContext(session, { active: [entry, { ...entry, seq: 2 }] }, m2), null)
  assert.equal(reusableContentIdenticalContext(session, { active: [{ ...entry, storyId: 'other-story' }] }, m2), null)
  assert.equal(reusableContentIdenticalContext(session, { active: [entry] }, prepareContext(session.id, baseParts({ state: '正文变了' }))), null)
  assert.equal(verifyReusedContext(session, { active: [entry] }, entry, 'wrong-fresh-hash').verified, false)
})

test('metadata-only revision change reuses active frame with zero retire/append and passes real request admission', () => {
  const service = makeService()
  const session = createSession('s-reuse-meta', [])
  service.registerSession(session)
  const p1 = baseParts()
  const r1 = runStep(service, session, p1, { turn: 1, step: 1 })
  assert.equal(r1.diag.reused, false)
  assert.equal(activeFrames(session).length, 1)
  const keptFrame = activeFrames(session)[0]
  const beforeCount = session.snapshotEvents().length

  const p2 = baseParts({
    evidenceInputs: { ledger: { events: [{ id: 'e1', kind: 'turn' }], lastSeq: 1 }, story: { id: 'story-1', ledgerSeq: 1, updatedAt: 999 }, cards: [] },
    meta: { storyId: 'story-1', stateHash: 'hash-a', stateTurnsSinceConfirm: 1 },
  })
  const r2 = runStep(service, session, p2, { turn: 2, step: 1 })
  assert.equal(r2.resultMessage, null, 'reuse branch writes no replacement result')
  assert.equal(r2.diag.reused, true)
  assert.equal(r2.diag.retired.length, 0)
  assert.deepEqual(r2.diag.unresolved, [])
  assert.equal(r2.diag.desiredRevision, keptFrame.source.revision, 'desiredRevision matches retained frame revision')
  assert.equal(session.snapshotEvents().length, beforeCount, 'no session event appended or replaced on reuse')
  assert.equal(activeFrames(session).length, 1)
  assert.equal(activeFrames(session)[0].id, keptFrame.id)
  assert.equal(activeFrames(session)[0].source.textHash, contextTextHashOf(p2))
  assert.ok(isOwnedContext(activeFrames(session)[0]), 'retained frame remains internally self-consistent')
  assert.equal(service.captured.at(-1).parts, p2, 'admission captured fresh parts for evidence observation')

  const verdict = service.admitRequest({ sessionId: session.id, messages: session.deriveMessages() })
  assert.equal(verdict.decision, 'allow', JSON.stringify(verdict.refusal ?? verdict))
})

test('changed textHash still retires old frame and appends new frame; desiredRevision matches new frame', () => {
  const service = makeService()
  const session = createSession('s-text-changed', [])
  service.registerSession(session)
  runStep(service, session, baseParts(), { turn: 1, step: 1 })
  const r2 = runStep(service, session, baseParts({ state: '【状态】林岚翻开了怀表后盖。' }), { turn: 2, step: 1 })
  assert.equal(r2.diag.reused, false)
  assert.equal(r2.diag.retired.length, 1)
  assert.equal(activeFrames(session).length, 1)
  assert.equal(activeFrames(session)[0].source.revision, r2.diag.desiredRevision)
  assert.equal(activeFrames(session)[0].content[0].text.includes('翻开了怀表后盖'), true)
  assert.equal(service.admitRequest({ sessionId: session.id, messages: session.deriveMessages() }).decision, 'allow')
})

test('surface tampering or fresh parts change between pre-step and agent/request fails closed with unresolved', () => {
  // (a) Surface message text tampered after pre-step -> reuse verification fails closed.
  const serviceA = makeService()
  const sessionA = createSession('s-tamper', [])
  serviceA.registerSession(sessionA)
  runStep(serviceA, sessionA, baseParts(), { turn: 1, step: 1 })
  // Forge a surface wrapper whose deriveMessages returns altered text with original source metadata.
  const originalDerive = sessionA.deriveMessages.bind(sessionA)
  sessionA.deriveMessages = () => originalDerive().map(m => m.source?.kind === CONTEXT_SOURCE ? { ...m, content: [{ type: 'text', text: m.content[0].text + '\n篡改' }] } : m)
  const planA = serviceA.prepareContextView(sessionA, baseParts(), { turn: 2, step: 1 })
  assert.ok(planA.reuse, 'projected entry still matches hash claim')
  const structuredA = { parts: baseParts(), message: null, reuse: planA.reuse, turn: 2, step: 1 }
  const resA = serviceA.reconcileContextView(sessionA, baseParts(), { turn: 2, step: 1 }, structuredA)
  assert.equal(resA, null)
  assert.equal(serviceA.contextDiagnostics.get(sessionA).reused, false)
  assert.equal(serviceA.contextDiagnostics.get(sessionA).unresolved.length, 1)

  // (b) Fresh parts legitimately change after prepareContextView -> expectedTextHash mismatch, no blind reuse.
  const serviceB = makeService()
  const sessionB = createSession('s-parts-moved', [])
  serviceB.registerSession(sessionB)
  runStep(serviceB, sessionB, baseParts(), { turn: 1, step: 1 })
  const p1fresh = baseParts()
  const preparedB = serviceB.prepareContextView(sessionB, p1fresh, { turn: 2, step: 1 })
  const changedFresh = baseParts({ state: '【状态】本步中途新确认了场景事实。' })
  serviceB.reconcileContextView(sessionB, changedFresh, { turn: 2, step: 1 }, { parts: changedFresh, message: null, reuse: preparedB.reuse, turn: 2, step: 1 })
  assert.equal(serviceB.contextDiagnostics.get(sessionB).reused, false)
  assert.equal(serviceB.contextDiagnostics.get(sessionB).unresolved.length, 1)
  const verdict = serviceB.admitRequest({ sessionId: sessionB.id, messages: sessionB.deriveMessages() })
  assert.equal(verdict.decision, 'deny', 'unresolved reuse cannot pass request admission')
})

test('cross-session inherited frame with identical text is never reused (fork identity boundary)', () => {
  const service = makeService()
  const parent = createSession('s-parent', [])
  service.registerSession(parent)
  runStep(service, parent, baseParts(), { turn: 1, step: 1 })
  const child = createSession('s-child', parent.snapshotEvents())
  service.registerSession(child)
  service.getBinding = id => (String(id) === String(child.id) ? { storyId: 'story-1' } : { storyId: 'story-1' })
  const r = runStep(service, child, baseParts(), { turn: 1, step: 1 })
  assert.equal(r.diag.reused, false, 'fork lineage sessionId differs from frame source sessionId')
  assert.equal(r.diag.retired.length >= 1, true)
  assert.equal(activeFrames(child).every(m => m.source.sessionId === String(child.id)), true)
})
