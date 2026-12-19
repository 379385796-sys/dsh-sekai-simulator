// SEKAI Simulator R2 — Stage 2 durable background job store/queue tests.
//
// Pure in-process tests: node:test + node:assert/strict + real temp dirs.
// No real model calls, no DSH host, no world/author state writes.
// Every timestamp is injected so ordering, leases, backoff and expiry are deterministic.

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  readdirSync,
  existsSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as jobsModule from '../stage2/jobs.js'
import {
  JOB_STORE_VERSION,
  JOB_FILE,
  JOB_STATUS,
  JOB_STATUSES,
  JOB_TYPES,
  FORBIDDEN_JOB_TYPES,
  JOB_LEASE_MS,
  JOB_MAX_ATTEMPTS,
  JOB_TIMEOUT_MS,
  JOB_BACKOFF_BASE_MS,
  JOB_BACKOFF_MAX_MS,
  emptyJobStore,
  loadJobStore,
  saveJobStore,
  enqueueJob,
  claimJobs,
  heartbeatJob,
  completeJob,
  failJob,
  cancelJob,
  recoverExpiredLeases,
  reclaimAfterFork,
  jobDiagnostics,
} from '../stage2/jobs.js'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const T0 = 1_700_000_000_000
const T1 = T0 + 60_000

function tmpDir (t) {
  const dir = mkdtempSync(join(tmpdir(), 'sekai-stage2-jobs-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function baseStore (overrides = {}) {
  return emptyJobStore({ storyId: 'story-1', generation: 0, branchId: 'branch-root', ...overrides })
}

let enqueueSeq = 0
function enqueue (store, overrides = {}) {
  enqueueSeq += 1
  return enqueueJob(store, {
    type: JOB_TYPES.STATE_REVIEW,
    idempotencyKey: `idem-${enqueueSeq}`,
    payload: { seq: enqueueSeq },
    generation: store.generation ?? 0,
    cutoffSeq: 10,
    now: T0,
    ...overrides,
  })
}

function counterTokens (prefix = 'lease') {
  let n = 0
  return () => {
    n += 1
    return `${prefix}-${n}`
  }
}

function claim (store, overrides = {}) {
  return claimJobs(store, { workerId: 'worker-1', now: T0, leaseMs: 1000, ...overrides })
}

function claimedJob (storeOverrides = {}, enqueueOverrides = {}, claimOverrides = {}) {
  const enq = enqueue(baseStore(storeOverrides), enqueueOverrides)
  const cl = claimJobs(enq.store, {
    workerId: 'worker-1',
    now: T0 + 10,
    leaseMs: 1000,
    tokenFactory: () => 'tok-1',
    ...claimOverrides,
  })
  assert.equal(cl.jobs.length, 1, 'claimedJob helper expected exactly one claimable job')
  return { store: cl.store, job: cl.jobs[0], token: cl.jobs[0].leaseToken, beforeClaim: enq.store }
}

function expectCode (fn, code) {
  assert.throws(fn, error => {
    assert.equal(error.name, 'JobStoreError')
    assert.equal(error.code, code)
    return true
  })
}

/**
 * Parent-generation fixture used by reclaimAfterFork tests.
 * Parent generation 0, job statuses in store order:
 *   A pending (cutoff 10), B running (cutoff 20), C completed (cutoff 5),
 *   D failed (cutoff 15), E cancelled (cutoff 9), F pending (cutoff 30),
 *   G pending (cutoff null), H pending (cutoff 20), I dead (cutoff 12).
 * Fork cutoff is 20 in the tests, so F is post-cutoff; A/B/G/H are prefix jobs
 * from generation 0; C/D/E/I are terminal.
 */
function setupForkParent () {
  let s = baseStore({ storyId: 'story-1', generation: 0, branchId: 'branch-root' })
  const push = (key, priority, cutoffSeq, extra = {}) => {
    const r = enqueue(s, {
      idempotencyKey: key,
      payload: { kind: 'state-review', key },
      priority,
      cutoffSeq,
      // Fork tests complete parent jobs at T0+59s; timeoutMs is a hard deadline in P1-6, so
      // these long-running fixtures explicitly opt into a 120s timeout instead of the 30s default.
      timeoutMs: 120_000,
      now: T0,
      ...extra,
    })
    s = r.store
    return r.job
  }
  const a = push('fork-a', 0, 10)
  const b = push('fork-b', 100, 20)
  const c = push('fork-c', 90, 5)
  const d = push('fork-d', 80, 15)
  const e = push('fork-e', 70, 9)
  const f = push('fork-f', 0, 30)
  const g = push('fork-g', 0, null)
  const h = push('fork-h', 0, 20)
  const i = push('fork-i', 60, 12, { maxAttempts: 1 })

  const tokens = counterTokens('fork-token')
  const claimOne = (now) => {
    const r = claimJobs(s, { workerId: 'worker-parent', now, leaseMs: 60_000, limit: 1, tokenFactory: tokens })
    s = r.store
    assert.equal(r.jobs.length, 1, 'setupForkParent expected one claimable job')
    return r.jobs[0]
  }
  const jb = claimOne(T0 + 10)
  const jc = claimOne(T0 + 20)
  const jd = claimOne(T0 + 30)
  const je = claimOne(T0 + 40)
  const ji = claimOne(T0 + 50)
  assert.deepEqual([jb.id, jc.id, jd.id, je.id, ji.id], [b.id, c.id, d.id, e.id, i.id])

  s = completeJob(s, {
    jobId: c.id,
    workerId: 'worker-parent',
    leaseToken: jc.leaseToken,
    result: { indexed: true },
    now: T0 + 60,
  }).store
  const failedD = failJob(s, {
    jobId: d.id,
    workerId: 'worker-parent',
    leaseToken: jd.leaseToken,
    error: 'bad evidence',
    retryable: false,
    now: T0 + 61,
  })
  assert.equal(failedD.applied, true)
  s = failedD.store
  const cancelledE = cancelJob(s, { jobId: e.id, now: T0 + 62, reason: 'not needed' })
  assert.equal(cancelledE.applied, true)
  s = cancelledE.store
  const deadI = failJob(s, {
    jobId: i.id,
    workerId: 'worker-parent',
    leaseToken: ji.leaseToken,
    error: 'boom',
    now: T0 + 63,
  })
  assert.equal(deadI.applied, true)
  assert.equal(deadI.job.status, 'dead')
  s = deadI.store

  assert.deepEqual(
    s.jobs.map(job => job.status),
    ['pending', 'running', 'completed', 'failed', 'cancelled', 'pending', 'pending', 'pending', 'dead'],
  )

  return {
    store: s,
    before: structuredClone(s),
    jobs: { a, b, c, d, e, f, g, h, i },
    tokens: {
      a: null,
      b: jb.leaseToken,
      c: jc.leaseToken,
      d: jd.leaseToken,
      e: je.leaseToken,
      f: null,
      g: null,
      h: null,
      i: ji.leaseToken,
    },
  }
}

// ---------------------------------------------------------------------------
// Constants and store shape
// ---------------------------------------------------------------------------

test('constants: version, file name, statuses, maintenance types and defaults are exported and frozen', () => {
  assert.equal(JOB_STORE_VERSION, 1)
  assert.equal(JOB_FILE, '.stage2-jobs.json')
  assert.deepEqual(JOB_STATUS, {
    PENDING: 'pending',
    RUNNING: 'running',
    COMPLETED: 'completed',
    FAILED: 'failed',
    CANCELLED: 'cancelled',
    DEAD: 'dead',
  })
  assert.deepEqual([...JOB_STATUSES], ['pending', 'running', 'completed', 'failed', 'cancelled', 'dead'])
  assert.ok(Object.isFrozen(JOB_STATUS))
  assert.ok(Object.isFrozen(JOB_STATUSES))
  assert.ok(Object.isFrozen(JOB_TYPES))
  assert.deepEqual(JOB_TYPES, {
    STATE_REVIEW: 'state-review',
    EVIDENCE_EXTRACT: 'evidence-extract',
    PERSONA_KERNEL_REFRESH: 'persona-kernel-refresh',
    FORK_RECONCILE: 'fork-reconcile',
  })
  assert.ok(Object.isFrozen(FORBIDDEN_JOB_TYPES))
  assert.ok(FORBIDDEN_JOB_TYPES.length >= 5)
  assert.ok(FORBIDDEN_JOB_TYPES.includes('autonomous-action'))
  assert.ok(FORBIDDEN_JOB_TYPES.includes('character-autonomy'))
  assert.ok(FORBIDDEN_JOB_TYPES.includes('auto-trigger'))
  assert.equal(JOB_LEASE_MS, 60_000)
  assert.equal(JOB_MAX_ATTEMPTS, 3)
  assert.equal(JOB_TIMEOUT_MS, 30_000)
  assert.equal(JOB_BACKOFF_BASE_MS, 1_000)
  assert.equal(JOB_BACKOFF_MAX_MS, 30_000)
  // The module exposes no scheduler, timer, autonomy or world-writing helper:
  // background maintenance is caller-driven (claim/heartbeat/complete/fail/cancel/recover).
  for (const banned of [
    'startScheduler',
    'startTimer',
    'scheduleJob',
    'runJob',
    'runCharacterTurn',
    'simulateCharacter',
    'autoTrigger',
    'triggerOnEvent',
    'applyWorldWrite',
    'enqueueCharacterAction',
  ]) {
    assert.equal(banned in jobsModule, false, `${banned} must not be exported`)
  }
})

test('emptyJobStore: defaults, explicit binding, and validation', () => {
  assert.deepEqual(emptyJobStore(), {
    version: 1,
    storyId: null,
    branchId: null,
    generation: null,
    revision: 0,
    createdAt: null,
    updatedAt: null,
    jobs: [],
    recovery: null,
    lastReclaim: null,
  })
  const bound = emptyJobStore({ storyId: 'story-1', generation: 0, branchId: 'branch-root', now: T0 })
  assert.deepEqual(bound, {
    version: 1,
    storyId: 'story-1',
    branchId: 'branch-root',
    generation: 0,
    revision: 0,
    createdAt: T0,
    updatedAt: T0,
    jobs: [],
    recovery: null,
    lastReclaim: null,
  })
  // fresh objects are independent (no shared mutable state)
  const a = emptyJobStore()
  const b = emptyJobStore()
  a.jobs.push({})
  assert.equal(b.jobs.length, 0)
  assert.notEqual(a.jobs, b.jobs)
  expectCode(() => emptyJobStore({ generation: -1 }), 'E_INVALID_GENERATION')
  expectCode(() => emptyJobStore({ generation: 1.5 }), 'E_INVALID_GENERATION')
  expectCode(() => emptyJobStore({ generation: '0' }), 'E_INVALID_GENERATION')
  expectCode(() => emptyJobStore({ storyId: '' }), 'E_INVALID_ARGUMENT')
  expectCode(() => emptyJobStore({ branchId: 7 }), 'E_INVALID_ARGUMENT')
  expectCode(() => emptyJobStore({ now: Number.NaN }), 'E_INVALID_ARGUMENT')
})

// ---------------------------------------------------------------------------
// enqueueJob
// ---------------------------------------------------------------------------

test('enqueue: creates a pending job with the full shape, clones payload, and leaves input untouched', () => {
  const empty = emptyJobStore({ storyId: 'story-1', branchId: 'branch-root' })
  const payload = { steps: [{ kind: 'state-review', ref: 'm1' }], n: 3 }
  const { store, job, created } = enqueueJob(empty, {
    type: 'state-review',
    idempotencyKey: 'idem-full',
    payload,
    generation: 0,
    cutoffSeq: 12,
    maxAttempts: 4,
    timeoutMs: 5000,
    priority: 7,
    now: T0,
  })
  assert.equal(created, true)
  assert.equal(empty.jobs.length, 0)
  assert.equal(empty.generation, null)
  assert.equal(empty.revision, 0)
  assert.notEqual(store, empty)
  assert.equal(store.generation, 0)
  assert.equal(store.jobs.length, 1)
  assert.equal(store.jobs[0], job)
  assert.match(job.id, /^job-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  assert.deepEqual(
    { ...job, id: 'job-fixed' },
    {
      id: 'job-fixed',
      type: 'state-review',
      idempotencyKey: 'idem-full',
      payload: { steps: [{ kind: 'state-review', ref: 'm1' }], n: 3 },
      storyId: 'story-1',
      branchId: 'branch-root',
      generation: 0,
      cutoffSeq: 12,
      status: 'pending',
      priority: 7,
      createdAt: T0,
      updatedAt: T0,
      queuedAt: T0,
      nextRunAt: T0,
      attempts: 0,
      maxAttempts: 4,
      timeoutMs: 5000,
      workerId: null,
      leaseToken: null,
      leaseAcquiredAt: null,
      leaseExpiresAt: null,
      startedAt: null,
      deadlineAt: null,
      finishedAt: null,
      result: null,
      error: null,
      terminalReason: null,
      cancelReason: null,
      supersededBy: null,
    },
  )
  payload.steps[0].kind = 'mutated'
  assert.equal(job.payload.steps[0].kind, 'state-review')
  assert.notEqual(job.payload, payload)
})

test('enqueue: applies defaults (payload null, cutoffSeq null, maxAttempts 3, timeoutMs 30000, priority 0)', () => {
  const { job, store } = enqueueJob(baseStore(), {
    type: 'evidence-extract',
    idempotencyKey: 'idem-default',
    generation: 0,
    now: T0,
  })
  assert.equal(job.payload, null)
  assert.equal(job.cutoffSeq, null)
  assert.equal(job.maxAttempts, 3)
  assert.equal(job.timeoutMs, 30_000)
  assert.equal(job.priority, 0)
  assert.equal(job.status, 'pending')
  assert.equal(job.storyId, 'story-1')
  assert.equal(job.branchId, 'branch-root')
  assert.equal(job.generation, 0)
  assert.equal(job.createdAt, T0)
  assert.equal(job.queuedAt, T0)
  assert.equal(job.nextRunAt, T0)
  assert.equal(job.updatedAt, T0)
  assert.equal(store.updatedAt, T0)
  // explicit null payload behaves like the default
  const r2 = enqueueJob(store, {
    type: 'state-review',
    idempotencyKey: 'idem-default-2',
    payload: null,
    generation: 0,
    now: T0 + 1,
  })
  assert.equal(r2.job.payload, null)
})

test('enqueue: idempotencyKey returns the existing job without duplication, reset, or payload comparison', () => {
  const first = enqueue(baseStore(), {
    idempotencyKey: 'idem-same',
    payload: { a: 1 },
    type: 'state-review',
    priority: 5,
    now: T0,
  })
  const { store: s2, job: dup, created } = enqueueJob(first.store, {
    type: 'evidence-extract',
    idempotencyKey: 'idem-same',
    payload: { a: 2 },
    generation: 0,
    cutoffSeq: 99,
    priority: 1,
    now: T0 + 5,
  })
  assert.equal(created, false)
  assert.equal(s2, first.store)
  assert.equal(dup, first.job)
  assert.equal(first.store.jobs.length, 1)
  assert.deepEqual(dup.payload, { a: 1 })
  assert.equal(dup.type, 'state-review')
  assert.equal(dup.priority, 5)
  assert.equal(dup.createdAt, T0)

  // terminal jobs keep their key: no re-enqueue, no state reset
  const c = claim(first.store, { now: T0 + 10, tokenFactory: () => 'tok-1' })
  const done = completeJob(c.store, {
    jobId: first.job.id,
    workerId: 'worker-1',
    leaseToken: 'tok-1',
    result: { ok: true },
    now: T0 + 20,
  })
  assert.equal(done.applied, true)
  const again = enqueueJob(done.store, {
    type: 'state-review',
    idempotencyKey: 'idem-same',
    payload: { a: 3 },
    generation: 0,
    now: T0 + 30,
  })
  assert.equal(again.created, false)
  assert.equal(again.store, done.store)
  assert.equal(again.job.status, 'completed')
  assert.equal(done.store.jobs.length, 1)

  // a new key enqueues normally
  const fresh = enqueueJob(done.store, {
    type: 'state-review',
    idempotencyKey: 'idem-new',
    generation: 0,
    now: T0 + 31,
  })
  assert.equal(fresh.created, true)
  assert.equal(fresh.store.jobs.length, 2)

  // idempotency keys are scoped per store / per generation
  const other = enqueue(baseStore(), { idempotencyKey: 'idem-same', now: T0 })
  assert.equal(other.created, true)
})

test('enqueue: validates type, idempotencyKey, generation and options', () => {
  const store = baseStore()
  const opts = { type: 'state-review', idempotencyKey: 'idem-v', generation: 0, now: T0 }
  expectCode(() => enqueueJob(store, { ...opts, type: '' }), 'E_INVALID_JOB_TYPE')
  expectCode(() => enqueueJob(store, { ...opts, type: '   ' }), 'E_INVALID_JOB_TYPE')
  expectCode(() => enqueueJob(store, { ...opts, type: 42 }), 'E_INVALID_JOB_TYPE')
  expectCode(() => enqueueJob(store, { ...opts, idempotencyKey: '' }), 'E_IDEMPOTENCY_KEY_REQUIRED')
  expectCode(() => enqueueJob(store, { ...opts, idempotencyKey: '  ' }), 'E_IDEMPOTENCY_KEY_REQUIRED')
  expectCode(() => enqueueJob(store, { ...opts, idempotencyKey: undefined }), 'E_IDEMPOTENCY_KEY_REQUIRED')
  expectCode(() => enqueueJob(store, { type: 'state-review', idempotencyKey: 'idem-v', now: T0 }), 'E_GENERATION_REQUIRED')
  expectCode(() => enqueueJob(store, { ...opts, generation: null }), 'E_GENERATION_REQUIRED')
  expectCode(() => enqueueJob(store, { ...opts, generation: 1 }), 'E_GENERATION_MISMATCH')
  expectCode(() => enqueueJob(store, { ...opts, generation: -1 }), 'E_INVALID_GENERATION')
  expectCode(() => enqueueJob(store, { ...opts, generation: 0.5 }), 'E_INVALID_GENERATION')
  expectCode(() => enqueueJob(store, { ...opts, maxAttempts: 0 }), 'E_INVALID_MAX_ATTEMPTS')
  expectCode(() => enqueueJob(store, { ...opts, maxAttempts: 1.5 }), 'E_INVALID_MAX_ATTEMPTS')
  expectCode(() => enqueueJob(store, { ...opts, timeoutMs: 0 }), 'E_INVALID_TIMEOUT')
  expectCode(() => enqueueJob(store, { ...opts, timeoutMs: '30s' }), 'E_INVALID_TIMEOUT')
  expectCode(() => enqueueJob(store, { ...opts, priority: 'high' }), 'E_INVALID_PRIORITY')
  expectCode(() => enqueueJob(store, { ...opts, priority: Number.NaN }), 'E_INVALID_PRIORITY')
  expectCode(() => enqueueJob(store, { ...opts, cutoffSeq: -1 }), 'E_INVALID_CUTOFF')
  expectCode(() => enqueueJob(store, { ...opts, cutoffSeq: 1.5 }), 'E_INVALID_CUTOFF')
  expectCode(() => enqueueJob(store, { ...opts, now: Number.NaN }), 'E_INVALID_ARGUMENT')
  expectCode(() => enqueueJob(null, opts), 'E_INVALID_STORE')
  assert.equal(store.jobs.length, 0)
  assert.equal(store.revision, 0)
  // the store remains usable after rejected enqueues
  const ok = enqueueJob(store, { ...opts, idempotencyKey: 'idem-ok' })
  assert.equal(ok.created, true)
  assert.equal(ok.store.jobs.length, 1)
})

test('enqueue: rejects autonomous/autonomy job types and accepts custom state-maintenance types', () => {
  const store = baseStore()
  for (const type of ['autonomous-action', 'character-autonomy', 'auto-trigger', ...FORBIDDEN_JOB_TYPES]) {
    expectCode(() => enqueueJob(store, { type, idempotencyKey: `idem-${type}`, generation: 0, now: T0 }), 'E_FORBIDDEN_JOB_TYPE')
  }
  // Defense-in-depth heuristics: any type that looks autonomous/autonomy-related is rejected.
  for (const type of ['autonomous-planning', 'character-autonomy-tick', 'AUTONOMY-loop', 'autonomous']) {
    expectCode(() => enqueueJob(store, { type, idempotencyKey: `idem-${type}`, generation: 0, now: T0 }), 'E_FORBIDDEN_JOB_TYPE')
  }
  assert.equal(store.jobs.length, 0)
  const custom = enqueueJob(store, { type: 'index-refresh', idempotencyKey: 'idem-custom', generation: 0, now: T0 })
  assert.equal(custom.created, true)
  assert.equal(custom.job.type, 'index-refresh')
  const trimmed = enqueueJob(custom.store, {
    type: '  evidence-extract  ',
    idempotencyKey: 'idem-trim',
    generation: 0,
    now: T0,
  })
  assert.equal(trimmed.job.type, 'evidence-extract')
})

test('enqueue: an unbound store binds to the first generation and then rejects other generations', () => {
  const empty = emptyJobStore({ storyId: 'story-1' })
  const first = enqueueJob(empty, { type: 'state-review', idempotencyKey: 'bind-a', generation: 2, now: T0 })
  assert.equal(first.created, true)
  assert.equal(first.store.generation, 2)
  assert.equal(first.store.branchId, null)
  assert.equal(empty.generation, null)
  assert.equal(first.job.generation, 2)
  expectCode(
    () => enqueueJob(first.store, { type: 'state-review', idempotencyKey: 'bind-b', generation: 1, now: T0 }),
    'E_GENERATION_MISMATCH',
  )
  // a duplicate key with another generation is a mismatch, never a silent hit
  expectCode(
    () => enqueueJob(first.store, { type: 'state-review', idempotencyKey: 'bind-a', generation: 1, now: T0 }),
    'E_GENERATION_MISMATCH',
  )
  const second = enqueueJob(first.store, { type: 'state-review', idempotencyKey: 'bind-b', generation: 2, now: T0 })
  assert.equal(second.created, true)
  assert.equal(second.store.jobs.length, 2)
})

test('enqueue: payload must be JSON-serializable and is deep-cloned', () => {
  const store = baseStore()
  const circular = {}
  circular.self = circular
  expectCode(
    () => enqueueJob(store, { type: 'state-review', idempotencyKey: 'p-circ', payload: circular, generation: 0, now: T0 }),
    'E_PAYLOAD_NOT_JSON',
  )
  expectCode(
    () => enqueueJob(store, { type: 'state-review', idempotencyKey: 'p-big', payload: 1n, generation: 0, now: T0 }),
    'E_PAYLOAD_NOT_JSON',
  )
  expectCode(
    () => enqueueJob(store, { type: 'state-review', idempotencyKey: 'p-fn', payload: () => {}, generation: 0, now: T0 }),
    'E_PAYLOAD_NOT_JSON',
  )
  expectCode(
    () => enqueueJob(store, { type: 'state-review', idempotencyKey: 'p-sym', payload: Symbol('s'), generation: 0, now: T0 }),
    'E_PAYLOAD_NOT_JSON',
  )
  assert.equal(store.jobs.length, 0)

  const payload = { nested: { list: [1, 2], text: '证据' }, flag: true, nil: null }
  const { job } = enqueueJob(store, {
    type: 'evidence-extract',
    idempotencyKey: 'p-ok',
    payload,
    generation: 0,
    now: T0,
  })
  payload.nested.list.push(3)
  payload.nested.text = 'mutated'
  assert.deepEqual(job.payload, { nested: { list: [1, 2], text: '证据' }, flag: true, nil: null })

  // JSON round-trip semantics: undefined properties are dropped / become null in arrays
  const dropped = enqueueJob(baseStore(), {
    type: 'state-review',
    idempotencyKey: 'p-undef',
    payload: { a: 1, b: undefined, c: [undefined, 2] },
    generation: 0,
    now: T0,
  })
  assert.deepEqual(dropped.job.payload, { a: 1, c: [null, 2] })
})

test('enqueue: supports deterministic jobId / idFactory and rejects duplicate ids', () => {
  const store = baseStore()
  const a = enqueueJob(store, {
    type: 'state-review',
    idempotencyKey: 'id-a',
    generation: 0,
    now: T0,
    jobId: 'job-fixed-a',
  })
  assert.equal(a.job.id, 'job-fixed-a')
  expectCode(
    () => enqueueJob(a.store, { type: 'state-review', idempotencyKey: 'id-b', generation: 0, now: T0, jobId: 'job-fixed-a' }),
    'E_DUPLICATE_JOB_ID',
  )
  const seq = counterTokens('job-seq')
  const b = enqueueJob(a.store, { type: 'state-review', idempotencyKey: 'id-b', generation: 0, now: T0, idFactory: seq })
  const c = enqueueJob(b.store, { type: 'state-review', idempotencyKey: 'id-c', generation: 0, now: T0, idFactory: seq })
  assert.equal(b.job.id, 'job-seq-1')
  assert.equal(c.job.id, 'job-seq-2')
  expectCode(
    () => enqueueJob(c.store, { type: 'state-review', idempotencyKey: 'id-d', generation: 0, now: T0, idFactory: () => 'job-seq-1' }),
    'E_DUPLICATE_JOB_ID',
  )
  expectCode(
    () => enqueueJob(c.store, { type: 'state-review', idempotencyKey: 'id-e', generation: 0, now: T0, idFactory: () => '' }),
    'E_INVALID_ARGUMENT',
  )
  expectCode(
    () => enqueueJob(c.store, { type: 'state-review', idempotencyKey: 'id-f', generation: 0, now: T0, idFactory: 'nope' }),
    'E_INVALID_ARGUMENT',
  )
})

// ---------------------------------------------------------------------------
// claimJobs
// ---------------------------------------------------------------------------

test('claim: claims due pending jobs with lease metadata and does not mutate the input store', () => {
  const enq = enqueue(baseStore(), { payload: { x: 1 }, timeoutMs: 5000 })
  const before = structuredClone(enq.store)
  const { store: s1, jobs } = claim(enq.store, { now: T0 + 100, leaseMs: 2000 })
  assert.equal(jobs.length, 1)
  assert.equal(s1.jobs[0], jobs[0])
  const j = jobs[0]
  assert.equal(j.id, enq.job.id)
  assert.equal(j.status, 'running')
  assert.equal(j.workerId, 'worker-1')
  assert.match(j.leaseToken, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  assert.equal(j.leaseAcquiredAt, T0 + 100)
  assert.equal(j.leaseExpiresAt, T0 + 2100)
  assert.equal(j.attempts, 1)
  assert.equal(j.startedAt, T0 + 100)
  assert.equal(j.deadlineAt, T0 + 5100)
  assert.equal(j.nextRunAt, null)
  assert.equal(j.finishedAt, null)
  assert.equal(j.updatedAt, T0 + 100)
  assert.equal(s1.updatedAt, T0 + 100)
  assert.deepEqual(enq.store, before)
  // a second claim before expiry returns the same store and no jobs
  const again = claim(s1, { now: T0 + 200 })
  assert.equal(again.store, s1)
  assert.deepEqual(again.jobs, [])
  // another worker cannot claim the running job either
  const other = claim(s1, { workerId: 'worker-2', now: T0 + 300 })
  assert.equal(other.store, s1)
  assert.deepEqual(other.jobs, [])
})

test('claim: orders by priority desc, then due time, createdAt and enqueue order; respects limit', () => {
  let s = baseStore()
  const push = (key, priority, now) => {
    s = enqueue(s, { idempotencyKey: key, priority, now, cutoffSeq: null }).store
  }
  push('ord-a', 0, T0)
  push('ord-b', 5, T0)
  push('ord-c', 1, T0 + 50)
  push('ord-d', 1, T0 - 10)
  push('ord-e', 1, T0 - 10)

  const tokens = counterTokens('claim-token')
  const first = claimJobs(s, { workerId: 'worker-1', now: T0 + 100, leaseMs: 1000, limit: 2, tokenFactory: tokens })
  assert.deepEqual(first.jobs.map(j => j.idempotencyKey), ['ord-b', 'ord-d'])
  assert.equal(first.jobs[0].leaseToken, 'claim-token-1')
  assert.equal(first.jobs[1].leaseToken, 'claim-token-2')

  const second = claimJobs(first.store, { workerId: 'worker-1', now: T0 + 100, leaseMs: 1000, limit: 2, tokenFactory: tokens })
  assert.deepEqual(second.jobs.map(j => j.idempotencyKey), ['ord-e', 'ord-c'])
  assert.equal(second.jobs[0].leaseToken, 'claim-token-3')
  assert.equal(second.jobs[1].leaseToken, 'claim-token-4')

  const third = claimJobs(second.store, { workerId: 'worker-1', now: T0 + 100, leaseMs: 1000, limit: 5, tokenFactory: tokens })
  assert.deepEqual(third.jobs.map(j => j.idempotencyKey), ['ord-a'])
  assert.equal(third.jobs[0].leaseToken, 'claim-token-5')

  const fourth = claimJobs(third.store, { workerId: 'worker-1', now: T0 + 100, leaseMs: 1000, tokenFactory: tokens })
  assert.equal(fourth.store, third.store)
  assert.deepEqual(fourth.jobs, [])
})

test('claim: generation filter is fail-closed and does not throw', () => {
  const { store: s0 } = enqueue(baseStore({ generation: 0 }), { idempotencyKey: 'gen-a' })
  const wrongArg = claim(s0, { generation: 1 })
  assert.equal(wrongArg.store, s0)
  assert.deepEqual(wrongArg.jobs, [])
  const rightArg = claim(s0, { generation: 0 })
  assert.equal(rightArg.jobs.length, 1)
  // omitted generation falls back to the store binding
  const { store: s1 } = enqueue(baseStore({ generation: 0 }), { idempotencyKey: 'gen-b' })
  assert.equal(claim(s1).jobs.length, 1)
  // an unbound empty store claims nothing
  const empty = emptyJobStore()
  assert.equal(claim(empty).store, empty)
  assert.deepEqual(claim(empty).jobs, [])
  // invalid explicit generation is a programmer error
  expectCode(() => claim(s0, { generation: -1 }), 'E_INVALID_GENERATION')
  expectCode(() => claim(s0, { generation: '1' }), 'E_INVALID_GENERATION')
  // a pending job for a different generation is never handed out, with or without an explicit filter
  const mixed = baseStore({ generation: 1 })
  mixed.jobs = structuredClone(s0.jobs) // pending job for generation 0
  assert.deepEqual(claim(mixed).jobs, [])
  assert.deepEqual(claim(mixed, { generation: 0 }).jobs, [])
  assert.equal(mixed.jobs[0].status, 'pending')
})

test('claim: validates workerId, limit, leaseMs and tokenFactory', () => {
  const { store } = enqueue(baseStore(), { idempotencyKey: 'val-a' })
  expectCode(() => claimJobs(store, { now: T0 }), 'E_INVALID_ARGUMENT')
  expectCode(() => claimJobs(store, { workerId: '', now: T0 }), 'E_INVALID_ARGUMENT')
  expectCode(() => claimJobs(store, { workerId: '   ', now: T0 }), 'E_INVALID_ARGUMENT')
  expectCode(() => claimJobs(store, { workerId: 'w', now: T0, limit: 0 }), 'E_INVALID_ARGUMENT')
  expectCode(() => claimJobs(store, { workerId: 'w', now: T0, limit: 1.5 }), 'E_INVALID_ARGUMENT')
  expectCode(() => claimJobs(store, { workerId: 'w', now: T0, leaseMs: 0 }), 'E_INVALID_ARGUMENT')
  expectCode(() => claimJobs(store, { workerId: 'w', now: T0, leaseMs: '60000' }), 'E_INVALID_ARGUMENT')
  expectCode(() => claimJobs(store, { workerId: 'w', now: T0, tokenFactory: 'nope' }), 'E_INVALID_ARGUMENT')
  expectCode(() => claimJobs(store, { workerId: 'w', now: T0, tokenFactory: () => '' }), 'E_INVALID_ARGUMENT')
  expectCode(() => claimJobs(store, { workerId: 'w', now: T0, tokenFactory: () => 42 }), 'E_INVALID_ARGUMENT')
  expectCode(() => claimJobs(store, { workerId: 'w', now: T0, now2: 1, limit: -2 }), 'E_INVALID_ARGUMENT')
  assert.equal(store.jobs[0].status, 'pending')
})

test('claim: enforces unique lease tokens across running jobs and supports injection', () => {
  let s = baseStore()
  s = enqueue(s, { idempotencyKey: 'tok-a' }).store
  s = enqueue(s, { idempotencyKey: 'tok-b' }).store

  // a constant factory cannot produce two unique tokens for one claim
  expectCode(() => claimJobs(s, { workerId: 'w', now: T0, limit: 2, tokenFactory: () => 'same-token' }), 'E_DUPLICATE_LEASE_TOKEN')
  assert.equal(s.jobs[0].status, 'pending')
  assert.equal(s.jobs[1].status, 'pending')

  // a constant factory works for a single claim, then collides with the still-running job
  const one = claimJobs(s, { workerId: 'w', now: T0, limit: 1, tokenFactory: () => 'same-token' })
  assert.equal(one.jobs.length, 1)
  assert.equal(one.jobs[0].leaseToken, 'same-token')
  expectCode(
    () => claimJobs(one.store, { workerId: 'w', now: T0 + 1, limit: 1, tokenFactory: () => 'same-token' }),
    'E_DUPLICATE_LEASE_TOKEN',
  )

  // a flaky factory that repeats once then produces a fresh token still succeeds (bounded retry loop)
  let calls = 0
  const flaky = () => {
    calls += 1
    return calls === 1 ? 'same-token' : `fresh-${calls}`
  }
  const two = claimJobs(one.store, { workerId: 'w', now: T0 + 2, limit: 1, tokenFactory: flaky })
  assert.equal(two.jobs[0].leaseToken, 'fresh-2')
})

test('claim: does not auto-recover an expired running lease; recovery is explicit', () => {
  const { store: s0, job } = enqueue(baseStore(), { idempotencyKey: 'no-auto', maxAttempts: 3 })
  const c = claim(s0, { now: T0, leaseMs: 1000, tokenFactory: () => 'tok-1' })
  const token = c.jobs[0].leaseToken
  // far past the lease expiry, but the job is still running → claim returns nothing
  const lateClaim = claim(c.store, { now: T0 + 5000 })
  assert.equal(lateClaim.store, c.store)
  assert.deepEqual(lateClaim.jobs, [])
  // explicit recovery makes it claimable again
  const rec = recoverExpiredLeases(c.store, { now: T0 + 5000 })
  assert.deepEqual(rec.requeued, [job.id])
  const c2 = claim(rec.store, { now: T0 + 5000, leaseMs: 1000, tokenFactory: () => 'lease-new' })
  assert.equal(c2.jobs.length, 1)
  assert.equal(c2.jobs[0].attempts, 2)
  assert.equal(c2.jobs[0].leaseToken, 'lease-new')
  // the old token is dead after recovery
  const stale = completeJob(c2.store, {
    jobId: job.id,
    workerId: 'worker-1',
    leaseToken: token,
    result: { late: true },
    now: T0 + 5001,
  })
  assert.equal(stale.applied, false)
  assert.equal(stale.error, 'lease-mismatch')
  assert.equal(stale.store, c2.store)
  assert.equal(stale.store.jobs[0].result, null)
  const done = completeJob(c2.store, {
    jobId: job.id,
    workerId: 'worker-1',
    leaseToken: 'lease-new',
    result: { ok: true },
    now: T0 + 5002,
  })
  assert.equal(done.applied, true)
})

// ---------------------------------------------------------------------------
// heartbeatJob
// ---------------------------------------------------------------------------

test('heartbeat: extends the lease for a matching running token and never shortens it', () => {
  const { store: s0 } = enqueue(baseStore(), { idempotencyKey: 'hb-1', timeoutMs: 5000 })
  const c = claim(s0, { now: T0, leaseMs: 1000, tokenFactory: () => 'tok-1' })
  const id = c.jobs[0].id
  const before = structuredClone(c.store)

  const hb = heartbeatJob(c.store, { jobId: id, workerId: 'worker-1', leaseToken: 'tok-1', now: T0 + 400, leaseMs: 2000 })
  assert.equal(hb.applied, true)
  assert.equal(hb.job.leaseExpiresAt, T0 + 2400)
  assert.equal(hb.job.leaseAcquiredAt, T0)
  assert.equal(hb.job.attempts, 1)
  assert.equal(hb.job.updatedAt, T0 + 400)
  assert.deepEqual(c.store, before) // input untouched

  // a shorter requested lease never shortens the expiry
  const short = heartbeatJob(hb.store, { jobId: id, workerId: 'worker-1', leaseToken: 'tok-1', now: T0 + 500, leaseMs: 100 })
  assert.equal(short.applied, true)
  assert.equal(short.job.leaseExpiresAt, T0 + 2400)

  // workerId is optional when the token matches; T0+300+2000 is still below the current expiry
  const noWorker = heartbeatJob(short.store, { jobId: id, leaseToken: 'tok-1', now: T0 + 300, leaseMs: 2000 })
  assert.equal(noWorker.applied, true)
  assert.equal(noWorker.job.leaseExpiresAt, T0 + 2400)

  // rejected: wrong token / wrong worker / unknown job
  const wrongToken = heartbeatJob(noWorker.store, { jobId: id, workerId: 'worker-1', leaseToken: 'tok-x', now: T0 + 600, leaseMs: 2000 })
  assert.equal(wrongToken.applied, false)
  assert.equal(wrongToken.error, 'lease-mismatch')
  assert.equal(wrongToken.store, noWorker.store)
  const wrongWorker = heartbeatJob(noWorker.store, { jobId: id, workerId: 'worker-2', leaseToken: 'tok-1', now: T0 + 600, leaseMs: 2000 })
  assert.equal(wrongWorker.applied, false)
  assert.equal(wrongWorker.error, 'lease-mismatch')
  assert.equal(wrongWorker.store, noWorker.store)
  const unknown = heartbeatJob(noWorker.store, { jobId: 'job-missing', leaseToken: 'tok-1', now: T0 + 600 })
  assert.equal(unknown.applied, false)
  assert.equal(unknown.error, 'not-found')

  // at the exact expiry the lease is already considered expired
  const atExpiry = heartbeatJob(noWorker.store, { jobId: id, workerId: 'worker-1', leaseToken: 'tok-1', now: T0 + 2400, leaseMs: 2000 })
  assert.equal(atExpiry.applied, false)
  assert.equal(atExpiry.error, 'lease-expired')
  assert.equal(atExpiry.store, noWorker.store)

  expectCode(() => heartbeatJob(noWorker.store, { jobId: id, leaseToken: 'tok-1', now: T0 + 1, leaseMs: 0 }), 'E_INVALID_ARGUMENT')
  expectCode(() => heartbeatJob(noWorker.store, { leaseToken: 'tok-1', now: T0 + 1 }), 'E_INVALID_ARGUMENT')
})

test('heartbeat: rejects pending, cancelled, completed, failed and dead jobs', () => {
  const pending = enqueue(baseStore(), { idempotencyKey: 'hb-p' })
  const hbPending = heartbeatJob(pending.store, { jobId: pending.job.id, workerId: 'worker-1', leaseToken: 'tok', now: T0 + 1 })
  assert.equal(hbPending.applied, false)
  assert.equal(hbPending.error, 'not-running')
  assert.equal(hbPending.store, pending.store)

  // cancelled while running
  const r = claimedJob()
  const cancelled = cancelJob(r.store, { jobId: r.job.id, now: T0 + 20 })
  const hbCancelled = heartbeatJob(cancelled.store, { jobId: r.job.id, workerId: 'worker-1', leaseToken: r.token, now: T0 + 30, leaseMs: 1000 })
  assert.equal(hbCancelled.applied, false)
  assert.equal(hbCancelled.error, 'cancelled')
  assert.equal(hbCancelled.store, cancelled.store)

  // completed
  const done = completeJob(r.store, { jobId: r.job.id, workerId: 'worker-1', leaseToken: r.token, result: {}, now: T0 + 20 })
  const hbDone = heartbeatJob(done.store, { jobId: r.job.id, workerId: 'worker-1', leaseToken: r.token, now: T0 + 30, leaseMs: 1000 })
  assert.equal(hbDone.applied, false)
  assert.equal(hbDone.error, 'not-running')

  // failed (non-retryable)
  const failed = failJob(r.store, { jobId: r.job.id, workerId: 'worker-1', leaseToken: r.token, error: 'bad', retryable: false, now: T0 + 20 })
  const hbFailed = heartbeatJob(failed.store, { jobId: r.job.id, workerId: 'worker-1', leaseToken: r.token, now: T0 + 30, leaseMs: 1000 })
  assert.equal(hbFailed.applied, false)
  assert.equal(hbFailed.error, 'not-running')

  // dead
  const d = claimedJob({}, { maxAttempts: 1 })
  const dead = failJob(d.store, { jobId: d.job.id, workerId: 'worker-1', leaseToken: d.token, error: 'boom', now: T0 + 20 })
  assert.equal(dead.job.status, 'dead')
  const hbDead = heartbeatJob(dead.store, { jobId: d.job.id, workerId: 'worker-1', leaseToken: d.token, now: T0 + 30, leaseMs: 1000 })
  assert.equal(hbDead.applied, false)
  assert.equal(hbDead.error, 'not-running')
})

// ---------------------------------------------------------------------------
// completeJob
// ---------------------------------------------------------------------------

test('complete: running + matching token → completed, clears lease, clones result, leaves input untouched', () => {
  const { store: s0, job } = enqueue(baseStore(), { idempotencyKey: 'done-1', payload: { a: 1 }, timeoutMs: 5000 })
  const c = claim(s0, { now: T0 + 10, leaseMs: 1000, tokenFactory: () => 'tok-1' })
  const before = structuredClone(c.store)
  const result = { evidence: [{ id: 'e1', text: 'ok' }], count: 2 }
  const done = completeJob(c.store, {
    jobId: job.id,
    workerId: 'worker-1',
    leaseToken: 'tok-1',
    result,
    now: T0 + 100,
  })
  assert.equal(done.applied, true)
  const j = done.job
  assert.equal(j.status, 'completed')
  assert.equal(j.finishedAt, T0 + 100)
  assert.equal(j.attempts, 1)
  assert.equal(j.error, null)
  assert.equal(j.terminalReason, null)
  assert.equal(j.nextRunAt, null)
  assert.equal(j.supersededBy, null)
  assert.deepEqual(j.result, { evidence: [{ id: 'e1', text: 'ok' }], count: 2 })
  assert.equal(j.workerId, null)
  assert.equal(j.leaseToken, null)
  assert.equal(j.leaseAcquiredAt, null)
  assert.equal(j.leaseExpiresAt, null)
  assert.equal(j.startedAt, T0 + 10)
  assert.equal(j.deadlineAt, T0 + 5010)
  assert.equal(j.updatedAt, T0 + 100)
  assert.equal(done.store.jobs[0], j)
  assert.equal(done.store.updatedAt, T0 + 100)
  assert.deepEqual(c.store, before)
  result.evidence[0].text = 'mutated'
  assert.equal(j.result.evidence[0].text, 'ok')

  // a completed job can never be claimed, cancelled, failed or re-completed
  assert.deepEqual(claim(done.store, { now: T0 + 9999 }).jobs, [])
  assert.equal(
    completeJob(done.store, { jobId: job.id, workerId: 'worker-1', leaseToken: 'tok-1', result: { second: true }, now: T0 + 101 }).error,
    'already-completed',
  )
  assert.equal(
    failJob(done.store, { jobId: job.id, workerId: 'worker-1', leaseToken: 'tok-1', error: 'late', now: T0 + 101 }).error,
    'already-completed',
  )
  assert.equal(cancelJob(done.store, { jobId: job.id, now: T0 + 101 }).error, 'not-cancellable')
})

test('complete: duplicate completion is idempotent and never overwrites result or finishedAt', () => {
  const r = claimedJob()
  const first = completeJob(r.store, { jobId: r.job.id, workerId: 'worker-1', leaseToken: r.token, result: { v: 1 }, now: T0 + 100 })
  assert.equal(first.applied, true)
  const second = completeJob(first.store, { jobId: r.job.id, workerId: 'worker-1', leaseToken: r.token, result: { v: 2 }, now: T0 + 200 })
  assert.equal(second.applied, false)
  assert.equal(second.error, 'already-completed')
  assert.equal(second.store, first.store)
  assert.deepEqual(second.job.result, { v: 1 })
  assert.equal(second.job.finishedAt, T0 + 100)
  const third = completeJob(first.store, { jobId: r.job.id, leaseToken: r.token, now: T0 + 300 })
  assert.equal(third.applied, false)
  assert.equal(third.error, 'already-completed')
})

test('complete: rejects wrong token/worker, pending, unknown, expired and already-failed/dead jobs', () => {
  // pending job
  const pending = enqueue(baseStore(), { idempotencyKey: 'rej-p' })
  const rPending = completeJob(pending.store, { jobId: pending.job.id, workerId: 'worker-1', leaseToken: 'tok', result: {}, now: T0 + 1 })
  assert.equal(rPending.applied, false)
  assert.equal(rPending.error, 'not-running')
  assert.equal(rPending.store, pending.store)

  // running job
  const r = claimedJob({}, { idempotencyKey: 'rej-run' })
  const before = structuredClone(r.store)
  const wrongToken = completeJob(r.store, { jobId: r.job.id, workerId: 'worker-1', leaseToken: 'tok-x', result: {}, now: T0 + 20 })
  assert.equal(wrongToken.applied, false)
  assert.equal(wrongToken.error, 'lease-mismatch')
  assert.equal(wrongToken.store, r.store)
  const wrongWorker = completeJob(r.store, { jobId: r.job.id, workerId: 'worker-2', leaseToken: r.token, result: {}, now: T0 + 20 })
  assert.equal(wrongWorker.applied, false)
  assert.equal(wrongWorker.error, 'lease-mismatch')
  assert.equal(wrongWorker.store, r.store)
  const missingToken = completeJob(r.store, { jobId: r.job.id, workerId: 'worker-1', result: {}, now: T0 + 20 })
  assert.equal(missingToken.applied, false)
  assert.equal(missingToken.error, 'lease-mismatch')
  assert.deepEqual(r.store, before)

  // unknown job
  const unknown = completeJob(r.store, { jobId: 'job-missing', workerId: 'worker-1', leaseToken: r.token, result: {}, now: T0 + 20 })
  assert.equal(unknown.applied, false)
  assert.equal(unknown.error, 'not-found')
  assert.equal(unknown.job, null)

  // workerId is optional when the token matches
  const noWorker = completeJob(r.store, { jobId: r.job.id, leaseToken: r.token, result: { ok: true }, now: T0 + 20 })
  assert.equal(noWorker.applied, true)

  // at the exact lease expiry the completion is rejected; the lease-expired window starts at T0+1010
  const exp = claimedJob()
  const atExpiry = completeJob(exp.store, { jobId: exp.job.id, workerId: 'worker-1', leaseToken: exp.token, result: {}, now: T0 + 10 + 1000 })
  assert.equal(atExpiry.applied, false)
  assert.equal(atExpiry.error, 'lease-expired')
  assert.equal(atExpiry.store, exp.store)
  const afterExpiry = completeJob(exp.store, { jobId: exp.job.id, workerId: 'worker-1', leaseToken: exp.token, result: {}, now: T0 + 10 + 1001 })
  assert.equal(afterExpiry.applied, false)
  assert.equal(afterExpiry.error, 'lease-expired')

  // failed (non-retryable) and dead jobs
  const f = claimedJob({}, { maxAttempts: 1, idempotencyKey: 'rej-fail' })
  const failed = failJob(f.store, { jobId: f.job.id, workerId: 'worker-1', leaseToken: f.token, error: 'bad', retryable: false, now: T0 + 30 })
  assert.equal(failed.job.status, 'failed')
  const failedDone = completeJob(failed.store, { jobId: f.job.id, workerId: 'worker-1', leaseToken: f.token, result: { late: true }, now: T0 + 31 })
  assert.equal(failedDone.applied, false)
  assert.equal(failedDone.error, 'already-failed')
  assert.equal(failedDone.store, failed.store)

  const d = claimedJob({}, { maxAttempts: 1, idempotencyKey: 'rej-dead' })
  const dead = failJob(d.store, { jobId: d.job.id, workerId: 'worker-1', leaseToken: d.token, error: 'boom', now: T0 + 30 })
  assert.equal(dead.job.status, 'dead')
  const deadDone = completeJob(dead.store, { jobId: d.job.id, workerId: 'worker-1', leaseToken: d.token, result: { late: true }, now: T0 + 31 })
  assert.equal(deadDone.applied, false)
  assert.equal(deadDone.error, 'already-dead')
  assert.equal(deadDone.store, dead.store)
  assert.equal(deadDone.store.jobs[0].result, null)
})

test('complete: non-JSON result is rejected without changing state; undefined result becomes null', () => {
  const r = claimedJob({}, { idempotencyKey: 'res-json' })
  const circular = {}
  circular.self = circular
  expectCode(
    () => completeJob(r.store, { jobId: r.job.id, workerId: 'worker-1', leaseToken: r.token, result: circular, now: T0 + 20 }),
    'E_PAYLOAD_NOT_JSON',
  )
  expectCode(
    () => completeJob(r.store, { jobId: r.job.id, workerId: 'worker-1', leaseToken: r.token, result: 1n, now: T0 + 20 }),
    'E_PAYLOAD_NOT_JSON',
  )
  assert.equal(r.store.jobs[0].status, 'running')
  assert.equal(r.store.jobs[0].result, null)
  const done = completeJob(r.store, { jobId: r.job.id, workerId: 'worker-1', leaseToken: r.token, result: undefined, now: T0 + 20 })
  assert.equal(done.applied, true)
  assert.equal(done.job.result, null)
})

test('complete: late completion after cancel is rejected and the result never lands', () => {
  const r = claimedJob({}, { idempotencyKey: 'cancel-late' })
  const cancelled = cancelJob(r.store, { jobId: r.job.id, now: T0 + 30, reason: 'author stopped it' })
  assert.equal(cancelled.applied, true)
  assert.equal(cancelled.job.status, 'cancelled')
  assert.equal(cancelled.job.cancelReason, 'author stopped it')
  assert.equal(cancelled.job.finishedAt, T0 + 30)
  assert.equal(cancelled.job.nextRunAt, null)
  assert.equal(cancelled.job.workerId, null)
  assert.equal(cancelled.job.leaseToken, null)
  assert.equal(cancelled.job.leaseExpiresAt, null)

  const late = completeJob(cancelled.store, {
    jobId: r.job.id,
    workerId: 'worker-1',
    leaseToken: r.token,
    result: { shouldNotLand: true },
    now: T0 + 40,
  })
  assert.equal(late.applied, false)
  assert.equal(late.error, 'cancelled')
  assert.equal(late.store, cancelled.store)
  const stored = late.store.jobs.find(j => j.id === r.job.id)
  assert.equal(stored.status, 'cancelled')
  assert.equal(stored.result, null)
  assert.equal(stored.finishedAt, T0 + 30)

  const lateFail = failJob(cancelled.store, {
    jobId: r.job.id,
    workerId: 'worker-1',
    leaseToken: r.token,
    error: 'late failure',
    now: T0 + 41,
  })
  assert.equal(lateFail.applied, false)
  assert.equal(lateFail.error, 'cancelled')
  assert.equal(lateFail.store, cancelled.store)
  assert.equal(lateFail.store.jobs[0].status, 'cancelled')
  assert.equal(lateFail.store.jobs[0].attempts, 1)
  assert.equal(lateFail.store.jobs[0].nextRunAt, null)

  const lateHeartbeat = heartbeatJob(cancelled.store, {
    jobId: r.job.id,
    workerId: 'worker-1',
    leaseToken: r.token,
    now: T0 + 42,
    leaseMs: 5000,
  })
  assert.equal(lateHeartbeat.applied, false)
  assert.equal(lateHeartbeat.error, 'cancelled')

  // cancel is terminal and idempotent
  const again = cancelJob(cancelled.store, { jobId: r.job.id, now: T0 + 43 })
  assert.equal(again.applied, false)
  assert.equal(again.error, 'already-cancelled')
  assert.equal(again.store, cancelled.store)

  // recovery and claims ignore cancelled jobs
  assert.deepEqual(claim(cancelled.store, { now: T0 + 50 }).jobs, [])
  const rec = recoverExpiredLeases(cancelled.store, { now: T0 + 99_999 })
  assert.equal(rec.store, cancelled.store)
  assert.deepEqual(rec.recovered, [])
})

// ---------------------------------------------------------------------------
// cancelJob
// ---------------------------------------------------------------------------

test('cancel: pending job becomes cancelled and is never claimed; unknown/terminal/duplicate handling', () => {
  const { store: s0, job } = enqueue(baseStore(), { idempotencyKey: 'can-1' })
  const before = structuredClone(s0)
  const cancelled = cancelJob(s0, { jobId: job.id, now: T0 + 5 })
  assert.equal(cancelled.applied, true)
  assert.equal(cancelled.job.status, 'cancelled')
  assert.equal(cancelled.job.cancelReason, 'cancelled')
  assert.equal(cancelled.job.finishedAt, T0 + 5)
  assert.equal(cancelled.job.attempts, 0)
  assert.equal(cancelled.job.nextRunAt, null)
  assert.equal(cancelled.job.leaseToken, null)
  assert.deepEqual(s0, before)
  assert.deepEqual(claim(cancelled.store, { now: T0 + 10 }).jobs, [])

  const unknown = cancelJob(cancelled.store, { jobId: 'job-missing', now: T0 + 10 })
  assert.equal(unknown.applied, false)
  assert.equal(unknown.error, 'not-found')
  assert.equal(unknown.job, null)

  // completed/failed/dead are not cancellable
  const r = claimedJob({}, { idempotencyKey: 'can-done' })
  const done = completeJob(r.store, { jobId: r.job.id, workerId: 'worker-1', leaseToken: r.token, result: {}, now: T0 + 20 })
  const cancelDone = cancelJob(done.store, { jobId: r.job.id, now: T0 + 30 })
  assert.equal(cancelDone.applied, false)
  assert.equal(cancelDone.error, 'not-cancellable')
  assert.equal(cancelDone.store, done.store)

  const f = claimedJob({}, { maxAttempts: 1, idempotencyKey: 'can-fail' })
  const failed = failJob(f.store, { jobId: f.job.id, workerId: 'worker-1', leaseToken: f.token, error: 'bad', retryable: false, now: T0 + 20 })
  assert.equal(failed.job.status, 'failed')
  assert.equal(cancelJob(failed.store, { jobId: f.job.id, now: T0 + 30 }).error, 'not-cancellable')

  const d = claimedJob({}, { maxAttempts: 1, idempotencyKey: 'can-dead' })
  const dead = failJob(d.store, { jobId: d.job.id, workerId: 'worker-1', leaseToken: d.token, error: 'bad', now: T0 + 20 })
  assert.equal(dead.job.status, 'dead')
  assert.equal(cancelJob(dead.store, { jobId: d.job.id, now: T0 + 30 }).error, 'not-cancellable')

  // a running job can be cancelled; its lease is cleared and attempts stay at 1
  const rr = claimedJob({}, { idempotencyKey: 'can-run' })
  const cancelRunning = cancelJob(rr.store, { jobId: rr.job.id, now: T0 + 25, reason: 'operator' })
  assert.equal(cancelRunning.applied, true)
  assert.equal(cancelRunning.job.status, 'cancelled')
  assert.equal(cancelRunning.job.cancelReason, 'operator')
  assert.equal(cancelRunning.job.workerId, null)
  assert.equal(cancelRunning.job.leaseToken, null)
  assert.equal(cancelRunning.job.attempts, 1)

  // invalid arguments
  expectCode(() => cancelJob(rr.store, { jobId: rr.job.id, now: T0 + 1, reason: '   ' }), 'E_INVALID_ARGUMENT')
  expectCode(() => cancelJob(rr.store, { jobId: rr.job.id, now: T0 + 1, reason: 42 }), 'E_INVALID_ARGUMENT')
  expectCode(() => cancelJob(rr.store, { jobId: '', now: T0 + 1 }), 'E_INVALID_ARGUMENT')
  expectCode(() => cancelJob(rr.store, { jobId: rr.job.id, now: Number.NaN }), 'E_INVALID_ARGUMENT')
})

// ---------------------------------------------------------------------------
// failJob
// ---------------------------------------------------------------------------

test('fail: retryable failure requeues with exponential backoff until attempts are exhausted → dead', () => {
  const { store: s0, job } = enqueue(baseStore(), { idempotencyKey: 'fail-1', maxAttempts: 3, timeoutMs: 5000 })
  const c1 = claim(s0, { now: T0, leaseMs: 1000, tokenFactory: () => 'tok-1' })
  const before = structuredClone(c1.store)

  const f1 = failJob(c1.store, {
    jobId: job.id,
    workerId: 'worker-1',
    leaseToken: 'tok-1',
    error: { code: 'ETIMEDOUT', message: 'first attempt timed out' },
    now: T0 + 100,
  })
  assert.equal(f1.applied, true)
  assert.equal(f1.job.status, 'pending')
  assert.equal(f1.job.attempts, 1)
  assert.equal(f1.job.nextRunAt, T0 + 100 + 1000)
  assert.equal(f1.job.finishedAt, null)
  assert.equal(f1.job.terminalReason, null)
  assert.equal(f1.job.workerId, null)
  assert.equal(f1.job.leaseToken, null)
  assert.equal(f1.job.leaseAcquiredAt, null)
  assert.equal(f1.job.leaseExpiresAt, null)
  assert.deepEqual(f1.job.error, { message: 'first attempt timed out', code: 'ETIMEDOUT', retryable: true, at: T0 + 100 })
  assert.deepEqual(c1.store, before) // input untouched

  // not claimable before nextRunAt
  const early = claim(f1.store, { now: T0 + 1099, tokenFactory: () => 'tok-early' })
  assert.equal(early.store, f1.store)
  assert.deepEqual(early.jobs, [])
  // claimable at nextRunAt; the last failure info is retained while running
  const c2 = claim(f1.store, { now: T0 + 1100, tokenFactory: () => 'tok-2' })
  assert.equal(c2.jobs.length, 1)
  assert.equal(c2.jobs[0].attempts, 2)
  assert.equal(c2.jobs[0].error.message, 'first attempt timed out')

  const f2 = failJob(c2.store, { jobId: job.id, workerId: 'worker-1', leaseToken: 'tok-2', error: 'second failed', now: T0 + 1200 })
  assert.equal(f2.applied, true)
  assert.equal(f2.job.status, 'pending')
  assert.equal(f2.job.attempts, 2)
  assert.equal(f2.job.nextRunAt, T0 + 1200 + 2000)
  assert.deepEqual(f2.job.error, { message: 'second failed', code: null, retryable: true, at: T0 + 1200 })

  const c3 = claim(f2.store, { now: T0 + 3200, tokenFactory: () => 'tok-3' })
  assert.equal(c3.jobs.length, 1)
  assert.equal(c3.jobs[0].attempts, 3)
  const f3 = failJob(c3.store, { jobId: job.id, workerId: 'worker-1', leaseToken: 'tok-3', error: 'third failed', now: T0 + 3300 })
  assert.equal(f3.applied, true)
  assert.equal(f3.job.status, 'dead')
  assert.equal(f3.job.attempts, 3)
  assert.equal(f3.job.terminalReason, 'max-attempts')
  assert.equal(f3.job.finishedAt, T0 + 3300)
  assert.equal(f3.job.nextRunAt, null)
  assert.equal(f3.job.leaseToken, null)
  assert.deepEqual(f3.job.error, { message: 'third failed', code: null, retryable: true, at: T0 + 3300 })

  // dead is terminal: no claims, no completion/failure overwrite, no cancel
  assert.deepEqual(claim(f3.store, { now: T0 + 99_999 }).jobs, [])
  assert.equal(
    completeJob(f3.store, { jobId: job.id, workerId: 'worker-1', leaseToken: 'tok-3', result: { late: true }, now: T0 + 3400 }).error,
    'already-dead',
  )
  assert.equal(
    failJob(f3.store, { jobId: job.id, workerId: 'worker-1', leaseToken: 'tok-3', error: 'again', now: T0 + 3400 }).error,
    'already-dead',
  )
  assert.equal(cancelJob(f3.store, { jobId: job.id, now: T0 + 3400 }).error, 'not-cancellable')
})

test('fail: backoff is exponential and bounded by backoffMaxMs', () => {
  const { store: s0, job } = enqueue(baseStore(), { idempotencyKey: 'backoff-1', maxAttempts: 5, timeoutMs: 60_000 })
  let store = s0
  let now = T0
  const expected = [100, 200, 250, 250] // base 100, cap 250
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const c = claim(store, { now, leaseMs: 10_000, tokenFactory: () => `bk-${attempt}` })
    assert.equal(c.jobs.length, 1, `attempt ${attempt + 1} should be claimable at ${now}`)
    assert.equal(c.jobs[0].attempts, attempt + 1)
    store = c.store
    const failed = failJob(store, {
      jobId: job.id,
      workerId: 'worker-1',
      leaseToken: `bk-${attempt}`,
      error: `e${attempt}`,
      now: now + 10,
      backoffBaseMs: 100,
      backoffMaxMs: 250,
    })
    assert.equal(failed.applied, true)
    assert.equal(failed.job.status, 'pending')
    assert.equal(failed.job.nextRunAt, now + 10 + expected[attempt])
    now = failed.job.nextRunAt
    store = failed.store
  }
  // fifth attempt exhausts maxAttempts
  const c5 = claim(store, { now, leaseMs: 10_000, tokenFactory: () => 'bk-4' })
  assert.equal(c5.jobs[0].attempts, 5)
  const f5 = failJob(c5.store, {
    jobId: job.id,
    workerId: 'worker-1',
    leaseToken: 'bk-4',
    error: 'e4',
    now: now + 10,
    backoffBaseMs: 100,
    backoffMaxMs: 250,
  })
  assert.equal(f5.job.status, 'dead')
  assert.equal(f5.job.terminalReason, 'max-attempts')

  // invalid backoff config is a programmer error
  const r = claimedJob({}, { idempotencyKey: 'backoff-bad' })
  expectCode(() => failJob(r.store, { jobId: r.job.id, leaseToken: r.token, error: 'x', now: T0 + 20, backoffBaseMs: -1 }), 'E_INVALID_ARGUMENT')
  expectCode(
    () => failJob(r.store, { jobId: r.job.id, leaseToken: r.token, error: 'x', now: T0 + 20, backoffBaseMs: 100, backoffMaxMs: 50 }),
    'E_INVALID_ARGUMENT',
  )
})

test('fail: retryable=false → failed immediately; maxAttempts=1 makes the first failure dead', () => {
  const r = claimedJob({}, { idempotencyKey: 'nr-1', maxAttempts: 3 })
  const f = failJob(r.store, {
    jobId: r.job.id,
    workerId: 'worker-1',
    leaseToken: r.token,
    error: new Error('payload invalid'),
    retryable: false,
    now: T0 + 50,
  })
  assert.equal(f.applied, true)
  assert.equal(f.job.status, 'failed')
  assert.equal(f.job.terminalReason, 'non-retryable')
  assert.equal(f.job.attempts, 1)
  assert.equal(f.job.finishedAt, T0 + 50)
  assert.equal(f.job.nextRunAt, null)
  assert.equal(f.job.leaseToken, null)
  assert.deepEqual(f.job.error, { message: 'payload invalid', code: null, retryable: false, at: T0 + 50 })
  assert.deepEqual(claim(f.store, { now: T0 + 99_999 }).jobs, [])
  assert.equal(
    failJob(f.store, { jobId: r.job.id, workerId: 'worker-1', leaseToken: r.token, error: 'again', now: T0 + 60 }).error,
    'already-failed',
  )
  assert.equal(
    completeJob(f.store, { jobId: r.job.id, workerId: 'worker-1', leaseToken: r.token, result: {}, now: T0 + 60 }).error,
    'already-failed',
  )
  assert.equal(cancelJob(f.store, { jobId: r.job.id, now: T0 + 60 }).error, 'not-cancellable')

  const r1 = claimedJob({}, { idempotencyKey: 'max1-1', maxAttempts: 1 })
  const d = failJob(r1.store, { jobId: r1.job.id, workerId: 'worker-1', leaseToken: r1.token, error: 'boom', now: T0 + 50 })
  assert.equal(d.applied, true)
  assert.equal(d.job.status, 'dead')
  assert.equal(d.job.terminalReason, 'max-attempts')
  assert.equal(d.job.attempts, 1)
  assert.equal(d.job.finishedAt, T0 + 50)
})

test('fail: rejects wrong token/worker, unknown, pending, expired and cancelled jobs (no retry after cancel)', () => {
  const r = claimedJob({}, { idempotencyKey: 'fail-rej' })
  const wrongToken = failJob(r.store, { jobId: r.job.id, workerId: 'worker-1', leaseToken: 'tok-x', error: 'x', now: T0 + 20 })
  assert.equal(wrongToken.applied, false)
  assert.equal(wrongToken.error, 'lease-mismatch')
  assert.equal(wrongToken.store, r.store)
  const wrongWorker = failJob(r.store, { jobId: r.job.id, workerId: 'worker-2', leaseToken: r.token, error: 'x', now: T0 + 20 })
  assert.equal(wrongWorker.applied, false)
  assert.equal(wrongWorker.error, 'lease-mismatch')
  const unknown = failJob(r.store, { jobId: 'job-missing', workerId: 'worker-1', leaseToken: r.token, error: 'x', now: T0 + 20 })
  assert.equal(unknown.applied, false)
  assert.equal(unknown.error, 'not-found')

  // pending job rejects the stale worker
  const rp = enqueue(baseStore(), { idempotencyKey: 'fail-pending' })
  const pendingFail = failJob(rp.store, { jobId: rp.job.id, workerId: 'worker-1', leaseToken: 'tok', error: 'x', now: T0 + 20 })
  assert.equal(pendingFail.applied, false)
  assert.equal(pendingFail.error, 'not-running')

  // expired lease: the worker must not be able to fail/retry it after the lease is gone
  const exp = claimedJob({}, { idempotencyKey: 'fail-exp' })
  const expiredFail = failJob(exp.store, {
    jobId: exp.job.id,
    workerId: 'worker-1',
    leaseToken: exp.token,
    error: 'late',
    now: T0 + 10 + 1000,
  })
  assert.equal(expiredFail.applied, false)
  assert.equal(expiredFail.error, 'lease-expired')
  assert.equal(expiredFail.store, exp.store)

  // after recovery the job is pending again; the old worker's fail is rejected as not-running
  const recovered = recoverExpiredLeases(exp.store, { now: T0 + 10 + 1000 })
  assert.deepEqual(recovered.requeued, [exp.job.id])
  const staleFail = failJob(recovered.store, {
    jobId: exp.job.id,
    workerId: 'worker-1',
    leaseToken: exp.token,
    error: 'late',
    now: T0 + 10 + 1001,
  })
  assert.equal(staleFail.applied, false)
  assert.equal(staleFail.error, 'not-running')
  assert.equal(staleFail.store, recovered.store)

  // cancelled: no retry, no state change
  const c = claimedJob({}, { idempotencyKey: 'fail-cancel' })
  const cancelled = cancelJob(c.store, { jobId: c.job.id, now: T0 + 20 })
  const cancelledFail = failJob(cancelled.store, {
    jobId: c.job.id,
    workerId: 'worker-1',
    leaseToken: c.token,
    error: 'late',
    now: T0 + 30,
  })
  assert.equal(cancelledFail.applied, false)
  assert.equal(cancelledFail.error, 'cancelled')
  assert.equal(cancelledFail.store, cancelled.store)
  assert.equal(cancelledFail.store.jobs[0].status, 'cancelled')
  assert.equal(cancelledFail.store.jobs[0].attempts, 1)
  assert.equal(cancelledFail.store.jobs[0].nextRunAt, null)

  expectCode(() => failJob(r.store, { jobId: r.job.id, leaseToken: r.token, error: 'x', now: Number.NaN }), 'E_INVALID_ARGUMENT')
})

test('fail: normalizes string, Error, object and missing errors', () => {
  const failWith = (error) => {
    const r = claimedJob({}, { idempotencyKey: `norm-${enqueueSeq}-${Math.random()}` })
    return failJob(r.store, {
      jobId: r.job.id,
      workerId: 'worker-1',
      leaseToken: r.token,
      error,
      retryable: false,
      now: T0 + 42,
    }).job.error
  }
  assert.deepEqual(failWith('plain failure'), { message: 'plain failure', code: null, retryable: false, at: T0 + 42 })
  const custom = Object.assign(new Error('coded failure'), { code: 'E_EVIDENCE' })
  assert.deepEqual(failWith(custom), { message: 'coded failure', code: 'E_EVIDENCE', retryable: false, at: T0 + 42 })
  assert.deepEqual(failWith({ message: 'object failure', code: 'E_OBJ' }), { message: 'object failure', code: 'E_OBJ', retryable: false, at: T0 + 42 })
  assert.deepEqual(failWith({ code: 'E_ONLY' }), { message: '{"code":"E_ONLY"}', code: 'E_ONLY', retryable: false, at: T0 + 42 })
  assert.deepEqual(failWith(undefined), { message: 'job failed', code: null, retryable: false, at: T0 + 42 })
  assert.deepEqual(failWith(''), { message: 'job failed', code: null, retryable: false, at: T0 + 42 })
  assert.deepEqual(failWith(123), { message: '123', code: null, retryable: false, at: T0 + 42 })

  // retryable flag reflects the failJob option
  const rr = claimedJob({}, { idempotencyKey: 'norm-retryable' })
  const retryErr = failJob(rr.store, {
    jobId: rr.job.id,
    workerId: 'worker-1',
    leaseToken: rr.token,
    error: 'later',
    now: T0 + 42,
  }).job.error
  assert.equal(retryErr.retryable, true)
  assert.equal(retryErr.at, T0 + 42)
})

// ---------------------------------------------------------------------------
// recoverExpiredLeases
// ---------------------------------------------------------------------------

test('recover: expired lease with attempts left → pending retry at now, idempotent, old token is dead', () => {
  const { store: s0, job } = enqueue(baseStore(), { idempotencyKey: 'rec-1', maxAttempts: 3 })
  const c = claim(s0, { now: T0, leaseMs: 1000, tokenFactory: () => 'tok-1' })
  const before = structuredClone(c.store)

  // before expiry: nothing to do
  const beforeRec = recoverExpiredLeases(c.store, { now: T0 + 999 })
  assert.equal(beforeRec.store, c.store)
  assert.deepEqual(beforeRec.recovered, [])

  // exactly at expiry: requeued
  const rec = recoverExpiredLeases(c.store, { now: T0 + 1000 })
  assert.deepEqual(rec.requeued, [job.id])
  assert.deepEqual(rec.dead, [])
  assert.deepEqual(rec.superseded, [])
  assert.deepEqual(rec.recovered, [job.id])
  const rj = rec.store.jobs[0]
  assert.equal(rj.status, 'pending')
  assert.equal(rj.nextRunAt, T0 + 1000)
  assert.equal(rj.attempts, 1)
  assert.equal(rj.workerId, null)
  assert.equal(rj.leaseToken, null)
  assert.equal(rj.leaseAcquiredAt, null)
  assert.equal(rj.leaseExpiresAt, null)
  assert.equal(rj.finishedAt, null)
  assert.equal(rj.terminalReason, null)
  assert.deepEqual(rj.error, {
    message: 'lease expired before completion; job requeued',
    code: 'lease-expired',
    retryable: true,
    at: T0 + 1000,
  })
  assert.deepEqual(c.store, before) // input untouched

  // idempotent while the job is still pending
  const again = recoverExpiredLeases(rec.store, { now: T0 + 1000 })
  assert.equal(again.store, rec.store)
  assert.deepEqual(again.recovered, [])
  assert.deepEqual(again.requeued, [])

  // claim at recovery time → attempts 2, new token; the old token is rejected
  const c2 = claim(rec.store, { now: T0 + 1000, leaseMs: 1000, tokenFactory: () => 'tok-2' })
  assert.equal(c2.jobs.length, 1)
  assert.equal(c2.jobs[0].attempts, 2)
  assert.equal(c2.jobs[0].leaseToken, 'tok-2')
  assert.equal(c2.jobs[0].deadlineAt, T0 + 1000 + 30_000)
  const stale = completeJob(c2.store, {
    jobId: job.id,
    workerId: 'worker-1',
    leaseToken: 'tok-1',
    result: { late: true },
    now: T0 + 1001,
  })
  assert.equal(stale.applied, false)
  assert.equal(stale.error, 'lease-mismatch')
  assert.equal(stale.store, c2.store)
  assert.equal(stale.store.jobs[0].result, null)
  const done = completeJob(c2.store, { jobId: job.id, workerId: 'worker-1', leaseToken: 'tok-2', result: { ok: 1 }, now: T0 + 1001 })
  assert.equal(done.applied, true)
  assert.equal(done.job.status, 'completed')
})

test('recover: expired lease with attempts exhausted → dead; late completion rejected', () => {
  const { store: s0, job } = enqueue(baseStore(), { idempotencyKey: 'rec-dead', maxAttempts: 2 })
  const c1 = claim(s0, { now: T0, leaseMs: 1000, tokenFactory: () => 'tok-1' })
  const r1 = recoverExpiredLeases(c1.store, { now: T0 + 1000 })
  assert.deepEqual(r1.requeued, [job.id])
  const c2 = claim(r1.store, { now: T0 + 1000, leaseMs: 1000, tokenFactory: () => 'tok-2' })
  assert.equal(c2.jobs[0].attempts, 2)
  const r2 = recoverExpiredLeases(c2.store, { now: T0 + 2000 })
  assert.deepEqual(r2.requeued, [])
  assert.deepEqual(r2.dead, [job.id])
  assert.deepEqual(r2.recovered, [job.id])
  const dj = r2.store.jobs[0]
  assert.equal(dj.status, 'dead')
  assert.equal(dj.terminalReason, 'lease-expired')
  assert.equal(dj.finishedAt, T0 + 2000)
  assert.equal(dj.nextRunAt, null)
  assert.equal(dj.leaseToken, null)
  assert.deepEqual(dj.error, {
    message: 'lease expired before completion; max attempts exhausted',
    code: 'lease-expired',
    retryable: true,
    at: T0 + 2000,
  })

  // late completions from either token are rejected; nothing is overwritten
  for (const token of ['tok-1', 'tok-2']) {
    const late = completeJob(r2.store, { jobId: job.id, workerId: 'worker-1', leaseToken: token, result: { late: true }, now: T0 + 2001 })
    assert.equal(late.applied, false)
    assert.equal(late.error, 'already-dead')
    assert.equal(late.store, r2.store)
  }
  assert.equal(r2.store.jobs[0].result, null)

  // idempotent; never claimable again
  const r3 = recoverExpiredLeases(r2.store, { now: T0 + 5000 })
  assert.equal(r3.store, r2.store)
  assert.deepEqual(r3.recovered, [])
  assert.deepEqual(claim(r2.store, { now: T0 + 99_999 }).jobs, [])
  assert.equal(cancelJob(r2.store, { jobId: job.id, now: T0 + 99_999 }).error, 'not-cancellable')
})

test('recover: leaves valid running, pending and terminal jobs untouched', () => {
  let s = baseStore()
  s = enqueue(s, { idempotencyKey: 'mix-a', maxAttempts: 3, timeoutMs: 60_000, now: T0 }).store
  s = enqueue(s, { idempotencyKey: 'mix-b', maxAttempts: 3, timeoutMs: 60_000, now: T0 }).store
  s = enqueue(s, { idempotencyKey: 'mix-c', maxAttempts: 3, timeoutMs: 60_000, now: T0 }).store
  const a = s.jobs[0]
  const b = s.jobs[1]
  const c = s.jobs[2]
  // claim A with a long lease at T0, B with a short lease at T0+100, C with a short lease
  const cA = claimJobs(s, { workerId: 'w', now: T0, leaseMs: 5000, limit: 1, tokenFactory: () => 'tok-a' })
  const cB = claimJobs(cA.store, { workerId: 'w', now: T0 + 100, leaseMs: 1000, limit: 1, tokenFactory: () => 'tok-b' })
  const cC = claimJobs(cB.store, { workerId: 'w', now: T0 + 100, leaseMs: 1000, limit: 1, tokenFactory: () => 'tok-c' })
  assert.deepEqual([cA.jobs[0].id, cB.jobs[0].id, cC.jobs[0].id], [a.id, b.id, c.id])
  // a fourth pending job stays pending
  const p = enqueue(cC.store, { idempotencyKey: 'mix-d', maxAttempts: 3, now: T0 + 200 })
  let store = p.store
  store = completeJob(store, { jobId: c.id, workerId: 'w', leaseToken: 'tok-c', result: { ok: true }, now: T0 + 300 }).store

  // A expiry = T0+5000, B expiry = T0+1100; recover at T0+1200 → only B requeued
  const rec = recoverExpiredLeases(store, { now: T0 + 1200 })
  assert.deepEqual(rec.requeued, [b.id])
  assert.deepEqual(rec.dead, [])
  assert.deepEqual(rec.superseded, [])
  assert.equal(rec.store.jobs.find(j => j.id === a.id).status, 'running')
  assert.equal(rec.store.jobs.find(j => j.id === a.id).leaseToken, 'tok-a')
  assert.equal(rec.store.jobs.find(j => j.id === b.id).status, 'pending')
  assert.equal(rec.store.jobs.find(j => j.id === c.id).status, 'completed')
  assert.equal(rec.store.jobs.find(j => j.id === p.job.id).status, 'pending')

  // A can still be completed; B's old token cannot
  const doneA = completeJob(rec.store, { jobId: a.id, workerId: 'w', leaseToken: 'tok-a', result: { ok: true }, now: T0 + 1300 })
  assert.equal(doneA.applied, true)
  const staleB = completeJob(rec.store, { jobId: b.id, workerId: 'w', leaseToken: 'tok-b', result: { late: true }, now: T0 + 1300 })
  assert.equal(staleB.applied, false)
  assert.equal(staleB.error, 'not-running')
})

test('recover: old-generation pending/running jobs are superseded, never retried in the new generation', () => {
  const parent = baseStore({ generation: 0 })
  const a = enqueue(parent, { idempotencyKey: 'old-a', now: T0 })
  const b = enqueue(a.store, { idempotencyKey: 'old-b', now: T0 })
  const claimed = claimJobs(b.store, { workerId: 'w', now: T0, leaseMs: 60_000, limit: 1, tokenFactory: () => 'tok-old' })
  assert.equal(claimed.jobs[0].id, a.job.id) // a is running, b stays pending

  // Synthetic child-generation store that still contains old-generation active jobs
  // (e.g. a hand-edited/legacy file); recover must neutralize them rather than retry them.
  const child = emptyJobStore({ storyId: 'story-1', generation: 1, branchId: 'branch-child' })
  child.jobs = structuredClone(claimed.store.jobs)

  const rec = recoverExpiredLeases(child, { now: T0 + 50 })
  assert.deepEqual(rec.superseded, [a.job.id, b.job.id])
  assert.deepEqual(rec.recovered, [a.job.id, b.job.id])
  assert.deepEqual(rec.requeued, [])
  assert.deepEqual(rec.dead, [])
  for (const job of rec.store.jobs) {
    assert.equal(job.status, 'cancelled')
    assert.equal(job.cancelReason, 'stale-generation')
    assert.equal(job.supersededBy, 1)
    assert.equal(job.finishedAt, T0 + 50)
    assert.equal(job.nextRunAt, null)
    assert.equal(job.workerId, null)
    assert.equal(job.leaseToken, null)
    assert.equal(job.leaseExpiresAt, null)
    assert.equal(job.terminalReason, null)
    assert.equal(job.error, null)
  }
  assert.equal(child.jobs[0].status, 'running') // input untouched

  // no claims; old tokens are rejected as cancelled, never retried
  assert.deepEqual(claimJobs(rec.store, { workerId: 'w', now: T0 + 60 }).jobs, [])
  assert.equal(
    completeJob(rec.store, { jobId: a.job.id, workerId: 'w', leaseToken: 'tok-old', result: { bad: true }, now: T0 + 60 }).error,
    'cancelled',
  )
  assert.equal(failJob(rec.store, { jobId: b.job.id, leaseToken: 'x', error: 'x', now: T0 + 60 }).error, 'cancelled')
  const again = recoverExpiredLeases(rec.store, { now: T0 + 70 })
  assert.equal(again.store, rec.store)
  assert.deepEqual(again.recovered, [])
})

// ---------------------------------------------------------------------------
// Generation isolation
// ---------------------------------------------------------------------------

test('generation guard: complete/fail/heartbeat reject jobs whose generation differs from the store binding', () => {
  const parent = baseStore({ generation: 0 })
  const e = enqueue(parent, { idempotencyKey: 'guard-a', maxAttempts: 3 })
  const c = claim(e.store, { now: T0, leaseMs: 60_000, tokenFactory: () => 'tok-g' })
  const token = c.jobs[0].leaseToken

  // Synthetic child-generation store that still carries the parent's running job
  const child = emptyJobStore({ storyId: 'story-1', generation: 1, branchId: 'branch-child' })
  child.jobs = structuredClone(c.store.jobs)
  const before = structuredClone(child)

  const r1 = completeJob(child, { jobId: e.job.id, workerId: 'worker-1', leaseToken: token, result: { bad: true }, now: T0 + 10 })
  assert.equal(r1.applied, false)
  assert.equal(r1.error, 'generation-mismatch')
  assert.equal(r1.store, child)
  const r2 = failJob(child, { jobId: e.job.id, workerId: 'worker-1', leaseToken: token, error: 'x', now: T0 + 10 })
  assert.equal(r2.applied, false)
  assert.equal(r2.error, 'generation-mismatch')
  assert.equal(r2.store, child)
  const r3 = heartbeatJob(child, { jobId: e.job.id, workerId: 'worker-1', leaseToken: token, now: T0 + 10, leaseMs: 1000 })
  assert.equal(r3.applied, false)
  assert.equal(r3.error, 'generation-mismatch')
  assert.equal(r3.store, child)
  assert.deepEqual(child, before)

  // an existing key from the old generation cannot be re-used under the new generation
  expectCode(
    () => enqueueJob(child, { type: 'state-review', idempotencyKey: 'guard-a', generation: 1, now: T0 + 10 }),
    'E_GENERATION_MISMATCH',
  )

  // claims never hand old-generation jobs to the new generation, with or without an explicit filter
  assert.deepEqual(claimJobs(child, { workerId: 'worker-child', now: T0 + 10 }).jobs, [])
  assert.deepEqual(claimJobs(child, { workerId: 'worker-child', now: T0 + 10, generation: 0 }).jobs, [])

  // an old-generation pending job is likewise invisible to the new generation
  const oldPending = structuredClone(e.job)
  oldPending.id = 'job-old-pending'
  oldPending.idempotencyKey = 'guard-b'
  oldPending.status = 'pending'
  oldPending.nextRunAt = T0
  oldPending.attempts = 0
  child.jobs.push(oldPending)
  assert.deepEqual(claimJobs(child, { workerId: 'worker-child', now: T0 + 10 }).jobs, [])
  assert.deepEqual(claimJobs(child, { workerId: 'worker-child', now: T0 + 10, generation: 1 }).jobs, [])
  assert.equal(child.jobs[1].status, 'pending')
})

// ---------------------------------------------------------------------------
// reclaimAfterFork
// ---------------------------------------------------------------------------

test('reclaimAfterFork: copy-none policy drops every parent job with a reason and derives a clean child store', () => {
  const fx = setupForkParent()
  const forkAt = T0 + 60_000
  const result = reclaimAfterFork(fx.store, {
    newGeneration: 1,
    branchId: 'branch-child',
    cutoffSeq: 20,
    now: forkAt,
    storyId: 'story-1',
  })
  const { a, b, c, d, e, f, g, h, i } = fx.jobs
  const allIds = [a.id, b.id, c.id, d.id, e.id, f.id, g.id, h.id, i.id]

  assert.deepEqual(result.dropped, allIds)
  assert.deepEqual(result.copied, [])
  assert.deepEqual(result.kept, [])
  assert.deepEqual(result.droppedDetails, [
    { id: a.id, type: 'state-review', status: 'pending', generation: 0, cutoffSeq: 10, reason: 'superseded' },
    { id: b.id, type: 'state-review', status: 'running', generation: 0, cutoffSeq: 20, reason: 'superseded' },
    { id: c.id, type: 'state-review', status: 'completed', generation: 0, cutoffSeq: 5, reason: 'completed' },
    { id: d.id, type: 'state-review', status: 'failed', generation: 0, cutoffSeq: 15, reason: 'terminal' },
    { id: e.id, type: 'state-review', status: 'cancelled', generation: 0, cutoffSeq: 9, reason: 'terminal' },
    { id: f.id, type: 'state-review', status: 'pending', generation: 0, cutoffSeq: 30, reason: 'post-cutoff' },
    { id: g.id, type: 'state-review', status: 'pending', generation: 0, cutoffSeq: null, reason: 'superseded' },
    { id: h.id, type: 'state-review', status: 'pending', generation: 0, cutoffSeq: 20, reason: 'superseded' },
    { id: i.id, type: 'state-review', status: 'dead', generation: 0, cutoffSeq: 12, reason: 'terminal' },
  ])
  assert.deepEqual(result.droppedByReason, {
    completed: 1,
    'post-cutoff': 1,
    superseded: 4,
    'copy-none': 0,
    terminal: 3,
  })

  const child = result.store
  assert.equal(child.version, 1)
  assert.equal(child.storyId, 'story-1')
  assert.equal(child.branchId, 'branch-child')
  assert.equal(child.generation, 1)
  assert.equal(child.revision, 0)
  assert.equal(child.createdAt, null)
  assert.equal(child.updatedAt, null)
  assert.deepEqual(child.jobs, [])
  assert.equal(child.recovery, null)
  assert.deepEqual(child.lastReclaim, {
    at: forkAt,
    fromGeneration: 0,
    fromBranchId: 'branch-root',
    fromStoryId: 'story-1',
    fromRevision: fx.store.revision,
    cutoffSeq: 20,
    policy: 'copy-none',
    copied: [],
    dropped: allIds,
    droppedCount: 9,
    droppedByReason: { completed: 1, 'post-cutoff': 1, superseded: 4, 'copy-none': 0, terminal: 3 },
  })

  // the parent store is untouched
  assert.deepEqual(fx.store, fx.before)
})

test('reclaimAfterFork: no parent job or token can complete, fail, heartbeat, claim or leak into the child', () => {
  const fx = setupForkParent()
  const forkAt = T0 + 60_000
  const { store: child } = reclaimAfterFork(fx.store, {
    newGeneration: 1,
    branchId: 'branch-child',
    cutoffSeq: 20,
    now: forkAt,
  })

  for (const [key, job] of Object.entries(fx.jobs)) {
    const token = fx.tokens[key] ?? 'stale-token'
    const done = completeJob(child, {
      jobId: job.id,
      workerId: 'worker-parent',
      leaseToken: token,
      result: { poison: true },
      now: forkAt + 1,
    })
    assert.equal(done.applied, false, `parent job ${key} must not complete on the child`)
    assert.equal(done.error, 'not-found')
    assert.equal(done.store, child)
    const failed = failJob(child, { jobId: job.id, workerId: 'worker-parent', leaseToken: token, error: 'poison', now: forkAt + 1 })
    assert.equal(failed.applied, false)
    assert.equal(failed.error, 'not-found')
    const hb = heartbeatJob(child, { jobId: job.id, workerId: 'worker-parent', leaseToken: token, now: forkAt + 1, leaseMs: 1000 })
    assert.equal(hb.applied, false)
    assert.equal(hb.error, 'not-found')
  }

  // the parent worker (even holding B's still-valid token) cannot claim or write into the child queue
  assert.deepEqual(claimJobs(child, { workerId: 'worker-parent', now: forkAt + 2, tokenFactory: () => 'child-tok' }).jobs, [])
  assert.deepEqual(claimJobs(child, { workerId: 'worker-parent', now: forkAt + 2, generation: 0, tokenFactory: () => 'child-tok' }).jobs, [])

  // child generation enqueue: generation 0 is rejected; a parent idempotency key is free again on the child
  expectCode(
    () => enqueueJob(child, { type: 'state-review', idempotencyKey: 'child-new', generation: 0, now: forkAt + 3 }),
    'E_GENERATION_MISMATCH',
  )
  const fresh = enqueueJob(child, {
    type: 'state-review',
    idempotencyKey: 'fork-a',
    payload: { fresh: true },
    generation: 1,
    cutoffSeq: 20,
    now: forkAt + 3,
  })
  assert.equal(fresh.created, true)
  assert.notEqual(fresh.job.id, fx.jobs.a.id)
  assert.equal(fresh.store.jobs.length, 1)

  const claimed = claimJobs(fresh.store, { workerId: 'worker-child', now: forkAt + 4, leaseMs: 1000, tokenFactory: () => 'child-tok-1' })
  assert.equal(claimed.jobs.length, 1)
  assert.equal(claimed.jobs[0].idempotencyKey, 'fork-a')
  assert.equal(claimed.jobs[0].generation, 1)

  // a parent token cannot complete the child job, even when the key was re-enqueued
  const wrongToken = completeJob(claimed.store, {
    jobId: claimed.jobs[0].id,
    workerId: 'worker-parent',
    leaseToken: fx.tokens.b,
    result: { poison: true },
    now: forkAt + 5,
  })
  assert.equal(wrongToken.applied, false)
  assert.equal(wrongToken.error, 'lease-mismatch')
  const ok = completeJob(claimed.store, {
    jobId: claimed.jobs[0].id,
    workerId: 'worker-child',
    leaseToken: 'child-tok-1',
    result: { ok: true },
    now: forkAt + 6,
  })
  assert.equal(ok.applied, true)
  assert.deepEqual(ok.job.result, { ok: true })

  // the parent branch store is still intact and its running job is still completable by the parent worker
  const parentDone = completeJob(fx.store, {
    jobId: fx.jobs.b.id,
    workerId: 'worker-parent',
    leaseToken: fx.tokens.b,
    result: { parent: true },
    now: T0 + 59_000,
  })
  assert.equal(parentDone.applied, true)
  assert.equal(parentDone.error, undefined)
  assert.deepEqual(parentDone.job.result, { parent: true })
  // completeJob is pure: the parent input store is untouched, and the child store is never a parent write target
  assert.equal(fx.store.jobs.find(j => j.id === fx.jobs.b.id).status, 'running')
  assert.deepEqual(child.jobs, [])
})

test('reclaimAfterFork: validates newGeneration/cutoff and rejects generation regression', () => {
  const fx = setupForkParent()
  const base = { branchId: 'branch-child', cutoffSeq: 20, now: T1 }
  expectCode(() => reclaimAfterFork(fx.store, { ...base }), 'E_GENERATION_REQUIRED')
  expectCode(() => reclaimAfterFork(fx.store, { ...base, newGeneration: null }), 'E_GENERATION_REQUIRED')
  expectCode(() => reclaimAfterFork(fx.store, { ...base, newGeneration: -1 }), 'E_INVALID_GENERATION')
  expectCode(() => reclaimAfterFork(fx.store, { ...base, newGeneration: 1.5 }), 'E_INVALID_GENERATION')
  expectCode(() => reclaimAfterFork(fx.store, { ...base, newGeneration: 1, cutoffSeq: -1 }), 'E_INVALID_CUTOFF')
  expectCode(() => reclaimAfterFork(fx.store, { ...base, newGeneration: 1, cutoffSeq: 2.5 }), 'E_INVALID_CUTOFF')
  expectCode(() => reclaimAfterFork(fx.store, { ...base, newGeneration: 1, branchId: '' }), 'E_INVALID_ARGUMENT')
  expectCode(() => reclaimAfterFork(fx.store, { ...base, newGeneration: 1, storyId: '' }), 'E_INVALID_ARGUMENT')

  const g5 = emptyJobStore({ storyId: 'story-1', generation: 5, branchId: 'branch-root' })
  expectCode(() => reclaimAfterFork(g5, { newGeneration: 4, now: T1 }), 'E_GENERATION_REGRESSION')
  const g2 = emptyJobStore({ storyId: 'story-1', generation: 2, branchId: 'branch-root' })
  expectCode(() => reclaimAfterFork(g2, { newGeneration: 1, now: T1 }), 'E_GENERATION_REGRESSION')

  // same-generation reclaim is allowed (drops all jobs) and defaults branchId/storyId from the parent
  const same = reclaimAfterFork(fx.store, { newGeneration: 0, cutoffSeq: 20, now: T1 })
  assert.equal(same.store.generation, 0)
  assert.equal(same.store.branchId, 'branch-root')
  assert.equal(same.store.storyId, 'story-1')
  assert.equal(same.dropped.length, 9)
  assert.deepEqual(same.store.jobs, [])

  // an unbound store may fork to generation 0 and defaults to empty ids
  const unbound = reclaimAfterFork(emptyJobStore(), { newGeneration: 0, now: T1 })
  assert.equal(unbound.store.generation, 0)
  assert.equal(unbound.store.branchId, null)
  assert.equal(unbound.store.storyId, null)
  assert.deepEqual(unbound.dropped, [])
  assert.deepEqual(unbound.store.jobs, [])
  assert.equal(unbound.store.lastReclaim.cutoffSeq, null)
  assert.equal(unbound.store.lastReclaim.fromGeneration, null)
  assert.equal(unbound.store.lastReclaim.droppedCount, 0)

  // no reclaim call ever mutates the parent store
  assert.deepEqual(fx.store, fx.before)
})

test('reclaimAfterFork + save: in-place fork requires explicit expectedRevision and old-generation saves are refused', (t) => {
  const dir = tmpDir(t)
  const parentDir = tmpDir(t)
  const fx = setupForkParent()
  const parentStore = fx.store
  saveJobStore(dir, parentStore, { now: T0 + 70_000 })
  assert.equal(parentStore.revision, 1)
  saveJobStore(parentDir, parentStore, { expectedRevision: 0, now: T0 + 70_001 })
  assert.equal(parentStore.revision, 1)

  const child = reclaimAfterFork(fx.store, {
    newGeneration: 1,
    branchId: 'branch-child',
    cutoffSeq: 20,
    now: T0 + 60_000,
  }).store
  assert.equal(child.revision, 0)

  // without an explicit expectedRevision the child store cannot clobber the parent file (base 0 vs disk revision 1)
  expectCode(() => saveJobStore(dir, child, { now: T0 + 60_001 }), 'E_REVISION_CONFLICT')
  assert.equal(loadJobStore(dir, { now: T0 + 60_001 }).generation, 0)

  // with the parent's revision it is an explicit in-place fork overwrite (generation 0 → 1)
  const savedChild = saveJobStore(dir, child, { expectedRevision: 1, now: T0 + 60_001 })
  assert.equal(savedChild.revision, 2)
  let onDisk = loadJobStore(dir, { now: T0 + 60_002 })
  assert.equal(onDisk.generation, 1)
  assert.equal(onDisk.branchId, 'branch-child')
  assert.equal(onDisk.revision, 2)
  assert.deepEqual(onDisk.jobs, [])
  assert.equal(onDisk.lastReclaim.policy, 'copy-none')
  assert.equal(onDisk.lastReclaim.droppedCount, 9)

  // the old-generation worker still holds the parent revision-1 store and completes job B in parent memory
  const parentDone = completeJob(parentStore, {
    jobId: fx.jobs.b.id,
    workerId: 'worker-parent',
    leaseToken: fx.tokens.b,
    result: { poison: true },
    now: T0 + 59_000,
  })
  assert.equal(parentDone.applied, true)
  assert.equal(parentStore.revision, 1)

  // ...but the old store can never write into the child file: not with its own revision, not even with an explicit expectedRevision
  expectCode(() => saveJobStore(dir, parentDone.store, { now: T0 + 60_003 }), 'E_GENERATION_MISMATCH')
  expectCode(() => saveJobStore(dir, parentDone.store, { expectedRevision: 2, now: T0 + 60_003 }), 'E_GENERATION_MISMATCH')
  onDisk = loadJobStore(dir, { now: T0 + 60_004 })
  assert.equal(onDisk.generation, 1)
  assert.equal(onDisk.revision, 2)
  assert.deepEqual(onDisk.jobs, [])
  assert.equal(onDisk.lastReclaim.droppedCount, 9)

  // the parent branch saved to its own directory remains valid and keeps the parent completion
  const parentSaved = saveJobStore(parentDir, parentDone.store, { now: T0 + 70_002 })
  assert.equal(parentSaved.revision, 2)
  const parentLoaded = loadJobStore(parentDir, { now: T0 + 70_003 })
  assert.equal(parentLoaded.generation, 0)
  assert.equal(parentLoaded.revision, 2)
  assert.equal(parentLoaded.branchId, 'branch-root')
  const parentB = parentLoaded.jobs.find(j => j.id === fx.jobs.b.id)
  assert.equal(parentB.status, 'completed')
  assert.deepEqual(parentB.result, { poison: true })
})

// ---------------------------------------------------------------------------
// Persistence: saveJobStore / loadJobStore
// ---------------------------------------------------------------------------

test('save: atomic roundtrip persists exact fields, increments revision, and leaves no temp files', (t) => {
  const dir = tmpDir(t)
  let store = baseStore({ storyId: 'story-1', generation: 0, branchId: 'branch-root', now: T0 })
  store = enqueue(store, { idempotencyKey: 'rt-a', payload: { kind: 'state-review', refs: ['m1', 'm2'] }, cutoffSeq: 7, now: T0 }).store
  store = enqueue(store, { idempotencyKey: 'rt-b', payload: null, now: T0 + 1 }).store
  const c = claimJobs(store, { workerId: 'worker-1', now: T0 + 10, leaseMs: 5000, limit: 1, tokenFactory: () => 'tok-rt' })
  store = c.store
  store = completeJob(store, {
    jobId: c.jobs[0].id,
    workerId: 'worker-1',
    leaseToken: 'tok-rt',
    result: { evidence: [1, 2, 3] },
    now: T0 + 20,
  }).store
  store = enqueue(store, { idempotencyKey: 'rt-c', now: T0 + 30 }).store

  const saved = saveJobStore(dir, store, { now: T1 })
  assert.equal(saved, store)
  assert.equal(store.revision, 1)
  assert.equal(store.createdAt, T0)
  assert.equal(store.updatedAt, T1)
  assert.equal(store.recovery, null)

  // raw file: exact shape, pretty JSON with trailing newline, no recovery field, no temp files
  const rawText = readFileSync(join(dir, JOB_FILE), 'utf8')
  const raw = JSON.parse(rawText)
  assert.equal(rawText.endsWith('\n'), true)
  assert.deepEqual(Object.keys(raw).sort(), [
    'branchId',
    'createdAt',
    'generation',
    'jobs',
    'lastReclaim',
    'revision',
    'storyId',
    'updatedAt',
    'version',
  ])
  assert.equal(raw.version, 1)
  assert.equal(raw.revision, 1)
  assert.equal(raw.storyId, 'story-1')
  assert.equal(raw.branchId, 'branch-root')
  assert.equal(raw.generation, 0)
  assert.equal(raw.createdAt, T0)
  assert.equal(raw.updatedAt, T1)
  assert.equal(raw.lastReclaim, null)
  assert.equal(raw.jobs.length, 3)
  assert.equal('recovery' in raw, false)
  assert.deepEqual(readdirSync(dir), [JOB_FILE])

  // load returns an equivalent store (deep-equal to the saved store)
  const loaded = loadJobStore(dir, { now: T1 + 5 })
  assert.equal(loaded.recovery, null)
  assert.deepEqual(loaded, saved)

  // second save after claiming bumps the revision and stays readable
  const c2 = claimJobs(loaded, { workerId: 'worker-1', now: T1 + 10, leaseMs: 5000, limit: 1, tokenFactory: () => 'tok-rt-2' })
  assert.equal(c2.jobs.length, 1)
  assert.equal(c2.jobs[0].idempotencyKey, 'rt-b')
  const saved2 = saveJobStore(dir, c2.store, { now: T1 + 20 })
  assert.equal(saved2.revision, 2)
  const loaded2 = loadJobStore(dir, { now: T1 + 30 })
  assert.equal(loaded2.revision, 2)
  const running = loaded2.jobs.find(j => j.id === c2.jobs[0].id)
  assert.equal(running.status, 'running')
  assert.equal(running.leaseToken, 'tok-rt-2')
  assert.equal(running.workerId, 'worker-1')
  assert.deepEqual(readdirSync(dir), [JOB_FILE])
})

test('save: revision CAS rejects stale writers and accepts explicit expectedRevision', (t) => {
  const dir = tmpDir(t)
  let s = baseStore()
  s = enqueue(s, { idempotencyKey: 'cas-a', now: T0 }).store
  const r1 = saveJobStore(dir, s, { now: T1 })
  assert.equal(r1.revision, 1)
  const writerA = structuredClone(s) // revision 1
  const writerB = structuredClone(s) // revision 1
  const savedA = saveJobStore(dir, writerA, { now: T1 + 10 })
  assert.equal(savedA.revision, 2)

  // B still believes revision 1: rejected, disk unchanged
  expectCode(() => saveJobStore(dir, writerB, { now: T1 + 20 }), 'E_REVISION_CONFLICT')
  assert.equal(loadJobStore(dir, { now: T1 + 21 }).revision, 2)
  // explicit expectedRevision can assert the current revision
  expectCode(() => saveJobStore(dir, writerB, { expectedRevision: 0, now: T1 + 30 }), 'E_REVISION_CONFLICT')
  expectCode(() => saveJobStore(dir, writerB, { expectedRevision: 1, now: T1 + 30 }), 'E_REVISION_CONFLICT')
  const forced = saveJobStore(dir, writerB, { expectedRevision: 2, now: T1 + 40 })
  assert.equal(forced.revision, 3)
  assert.equal(loadJobStore(dir, { now: T1 + 41 }).revision, 3)

  // invalid expectedRevision is a programmer error
  expectCode(() => saveJobStore(dir, writerB, { expectedRevision: -1 }), 'E_INVALID_ARGUMENT')
  expectCode(() => saveJobStore(dir, writerB, { expectedRevision: 1.5 }), 'E_INVALID_ARGUMENT')

  // explicit expectedRevision 0 can also overwrite a corrupt file whose parsed revision is 0
  writeFileSync(join(dir, JOB_FILE), '{broken')
  expectCode(() => saveJobStore(dir, writerB, { now: T1 + 50 }), 'E_REVISION_CONFLICT') // base 3 vs corrupt revision 0
  const overwritten = saveJobStore(dir, writerB, { expectedRevision: 0, now: T1 + 60 })
  assert.equal(overwritten.revision, 1)
  const repaired = loadJobStore(dir, { now: T1 + 61 })
  assert.equal(repaired.recovery, null)
  assert.equal(repaired.revision, 1)
  assert.equal(repaired.jobs.length, 1)
  assert.equal(repaired.jobs[0].idempotencyKey, 'cas-a')
})

test('save: rejects duplicate ids/keys, invalid job shapes and unbound stores without touching disk', (t) => {
  const dir = tmpDir(t)
  const store = baseStore()
  const two = enqueue(
    enqueue(store, { idempotencyKey: 'sv-a', jobId: 'job-sv-a' }).store,
    { idempotencyKey: 'sv-b', jobId: 'job-sv-b' },
  ).store

  const dupKey = structuredClone(two)
  dupKey.jobs[1].idempotencyKey = 'sv-a'
  expectCode(() => saveJobStore(dir, dupKey, { now: T1 }), 'E_INVALID_STORE')

  const dupId = structuredClone(two)
  dupId.jobs[1].id = 'job-sv-a'
  expectCode(() => saveJobStore(dir, dupId, { now: T1 }), 'E_INVALID_STORE')

  const badStatus = structuredClone(two)
  badStatus.jobs[0].status = 'paused'
  expectCode(() => saveJobStore(dir, badStatus, { now: T1 }), 'E_INVALID_STORE')

  const missingKey = structuredClone(two)
  missingKey.jobs[0].idempotencyKey = ''
  expectCode(() => saveJobStore(dir, missingKey, { now: T1 }), 'E_INVALID_STORE')

  const noLease = structuredClone(two)
  noLease.jobs[0].status = 'running'
  expectCode(() => saveJobStore(dir, noLease, { now: T1 }), 'E_INVALID_STORE')

  const wrongGen = structuredClone(two)
  wrongGen.jobs[0].generation = 1
  expectCode(() => saveJobStore(dir, wrongGen, { now: T1 }), 'E_INVALID_STORE')

  assert.equal(existsSync(join(dir, JOB_FILE)), false)
  assert.equal(readdirSync(dir).length, 0)

  // after all rejected saves the store is still persistable and the disk gets only the valid state
  const saved = saveJobStore(dir, two, { now: T1 })
  assert.equal(saved.revision, 1)
  assert.equal(loadJobStore(dir, { now: T1 + 1 }).jobs.length, 2)

  expectCode(() => saveJobStore(dir, { ...two, jobs: 'nope' }, { now: T1 + 1 }), 'E_INVALID_STORE')
  expectCode(() => saveJobStore(dir, null, { now: T1 + 1 }), 'E_INVALID_STORE')
  expectCode(() => saveJobStore('', two, { now: T1 + 1 }), 'E_INVALID_ARGUMENT')
  expectCode(() => saveJobStore(dir, two, { now: T1 + 1, expectedRevision: '1' }), 'E_INVALID_ARGUMENT')
})

test('save: refuses active old-generation jobs in a bound store; allows terminal tombstones', (t) => {
  const dir = tmpDir(t)
  const parent = baseStore({ generation: 0 })
  const e = enqueue(parent, { idempotencyKey: 'old-job' })
  const child = emptyJobStore({ storyId: 'story-1', generation: 1, branchId: 'branch-child' })
  child.jobs = structuredClone(e.store.jobs)

  expectCode(() => saveJobStore(dir, child, { now: T1 }), 'E_INVALID_STORE')
  assert.equal(existsSync(join(dir, JOB_FILE)), false)
  assert.equal(readdirSync(dir).length, 0)

  // once superseded (terminal tombstone), the old-generation record is persistable for audit
  const rec = recoverExpiredLeases(child, { now: T0 + 10 })
  assert.equal(rec.store.jobs[0].status, 'cancelled')
  assert.equal(rec.store.jobs[0].cancelReason, 'stale-generation')
  const saved = saveJobStore(dir, rec.store, { now: T1 })
  assert.equal(saved.revision, 1)
  const loaded = loadJobStore(dir, { now: T1 + 1 })
  assert.equal(loaded.generation, 1)
  assert.equal(loaded.jobs.length, 1)
  assert.equal(loaded.jobs[0].status, 'cancelled')
  assert.equal(loaded.jobs[0].generation, 0)
  assert.equal(loaded.jobs[0].supersededBy, 1)
  assert.equal(loaded.recovery, null)

  // an unbound store holding jobs is invalid to persist
  const unbound = emptyJobStore()
  unbound.jobs = structuredClone(e.store.jobs)
  expectCode(() => saveJobStore(dir, unbound, { expectedRevision: 1, now: T1 + 2 }), 'E_INVALID_STORE')
})

test('load: missing file recovers to an empty store with a diagnostic flag (no crash)', (t) => {
  const dir = tmpDir(t)
  const loaded = loadJobStore(dir, { now: T0 })
  assert.deepEqual(loaded, {
    version: 1,
    storyId: null,
    branchId: null,
    generation: null,
    revision: 0,
    createdAt: null,
    updatedAt: null,
    jobs: [],
    recovery: { reason: 'missing', missing: true, corrupt: false, at: T0, detail: loaded.recovery.detail },
    lastReclaim: null,
  })
  assert.match(loaded.recovery.detail, /\.stage2-jobs\.json/)
  const diag = jobDiagnostics(loaded, { now: T0 + 1 })
  assert.equal(diag.recovered, true)
  assert.equal(diag.corrupt, false)
  assert.equal(diag.recovery.reason, 'missing')
  assert.equal(diag.total, 0)
  assert.equal(existsSync(join(dir, JOB_FILE)), false)

  // a new job can be enqueued into the recovered store; save clears the recovery flag
  let store = enqueueJob(loaded, { type: 'state-review', idempotencyKey: 'after-missing', generation: 0, now: T0 + 2 }).store
  assert.equal(store.recovery.reason, 'missing')
  store = saveJobStore(dir, store, { now: T0 + 3 })
  const reloaded = loadJobStore(dir, { now: T0 + 4 })
  assert.equal(reloaded.recovery, null)
  assert.equal(reloaded.revision, 1)
  assert.equal(reloaded.jobs.length, 1)
  assert.equal(reloaded.generation, 0)
  assert.equal(jobDiagnostics(reloaded, { now: T0 + 5 }).recovered, false)
})

test('load: corrupt JSON recovers to an empty store, backs up the original bytes, and save can overwrite it', (t) => {
  const dir = tmpDir(t)
  const file = join(dir, JOB_FILE)
  const rawCorrupt = '{ "version": 1, "jobs": ['
  writeFileSync(file, rawCorrupt)

  const loaded = loadJobStore(dir, { now: T0 })
  assert.equal(loaded.recovery.reason, 'corrupt')
  assert.equal(loaded.recovery.corrupt, true)
  assert.equal(loaded.recovery.missing, false)
  assert.equal(loaded.recovery.at, T0)
  assert.equal(typeof loaded.recovery.detail, 'string')
  assert.equal(loaded.recovery.backupFile, `${file}.corrupt`)
  assert.equal(loaded.recovery.backupError, null)
  assert.equal(readFileSync(loaded.recovery.backupFile, 'utf8'), rawCorrupt)
  assert.deepEqual(loaded.jobs, [])
  assert.equal(loaded.revision, 0)
  assert.equal(loaded.generation, null)
  const diag = jobDiagnostics(loaded, { now: T0 + 1 })
  assert.equal(diag.corrupt, true)
  assert.equal(diag.recovered, true)

  // save without explicit expectedRevision accepts base 0 for a corrupt file (parsed revision 0)
  let store = enqueueJob(loaded, { type: 'state-review', idempotencyKey: 'after-corrupt', generation: 0, now: T0 + 2 }).store
  store = saveJobStore(dir, store, { now: T0 + 3 })
  assert.equal(store.revision, 1)
  assert.equal(store.recovery, null)
  const repaired = loadJobStore(dir, { now: T0 + 4 })
  assert.equal(repaired.recovery, null)
  assert.equal(repaired.revision, 1)
  assert.equal(repaired.jobs.length, 1)
  assert.equal(repaired.jobs[0].idempotencyKey, 'after-corrupt')

  // corrupt + base 0 only works for revision 0; a stale base > 0 conflicts
  writeFileSync(file, 'not json at all')
  const staleStore = structuredClone(repaired) // revision 1
  expectCode(() => saveJobStore(dir, staleStore, { now: T0 + 5 }), 'E_REVISION_CONFLICT')
  expectCode(() => saveJobStore(dir, staleStore, { expectedRevision: 3, now: T0 + 5 }), 'E_REVISION_CONFLICT')
  const fixed = saveJobStore(dir, staleStore, { expectedRevision: 0, now: T0 + 6 })
  assert.equal(fixed.revision, 1)
  assert.equal(loadJobStore(dir, { now: T0 + 7 }).recovery, null)
})

test('load: invalid shape and wrong version are handled without crashing', (t) => {
  const dir = tmpDir(t)
  const file = join(dir, JOB_FILE)

  // wrong shape: jobs not an array
  writeFileSync(file, JSON.stringify({ version: 1, revision: 2, jobs: 'nope', generation: 0 }))
  let loaded = loadJobStore(dir, { now: T0 })
  assert.equal(loaded.recovery.reason, 'corrupt')
  assert.equal(loaded.recovery.corrupt, true)
  assert.equal(loaded.revision, 0)
  assert.equal(existsSync(`${file}.corrupt`), true)

  // missing version
  writeFileSync(file, JSON.stringify({ revision: 1, jobs: [] }))
  loaded = loadJobStore(dir, { now: T0 + 1 })
  assert.equal(loaded.recovery.reason, 'corrupt')
  assert.equal(loaded.recovery.corrupt, true)

  // invalid revision / invalid generation
  writeFileSync(file, JSON.stringify({ version: 1, revision: -1, jobs: [], generation: 0 }))
  assert.equal(loadJobStore(dir, { now: T0 + 2 }).recovery.corrupt, true)
  writeFileSync(file, JSON.stringify({ version: 1, revision: 1, jobs: [], generation: 'x' }))
  assert.equal(loadJobStore(dir, { now: T0 + 3 }).recovery.corrupt, true)

  // future version: no crash, no backup, no overwrite; save refuses unless explicit expectedRevision
  const future = JSON.stringify({ version: 2, revision: 4, jobs: [{ anything: true }], generation: 1, futureField: 'keep' })
  writeFileSync(file, future)
  rmSync(`${file}.corrupt`, { force: true })
  loaded = loadJobStore(dir, { now: T0 + 4 })
  assert.equal(loaded.recovery.reason, 'unsupported-version')
  assert.equal(loaded.recovery.corrupt, false)
  assert.equal(loaded.recovery.missing, false)
  assert.equal(loaded.recovery.unsupportedVersion, 2)
  assert.equal(loaded.recovery.fileRevision, 4)
  assert.deepEqual(loaded.jobs, [])
  assert.equal(loaded.revision, 0)
  assert.equal(loaded.generation, null)
  assert.equal(existsSync(`${file}.corrupt`), false)
  assert.equal(readFileSync(file, 'utf8'), future)

  const store = enqueueJob(loaded, { type: 'state-review', idempotencyKey: 'future-a', generation: 1, now: T0 + 5 }).store
  expectCode(() => saveJobStore(dir, store, { now: T0 + 6 }), 'E_REVISION_CONFLICT')
  assert.equal(readFileSync(file, 'utf8'), future)

  // explicit expectedRevision matching the file's parsed revision allows an intentional overwrite
  const overwritten = saveJobStore(dir, store, { expectedRevision: 4, now: T0 + 7 })
  assert.equal(overwritten.revision, 5)
  const after = loadJobStore(dir, { now: T0 + 8 })
  assert.equal(after.recovery, null)
  assert.equal(after.revision, 5)
  assert.equal(after.generation, 1)
  assert.equal(after.jobs.length, 1)
})

test('load: partially corrupt job list keeps valid jobs, reports dropped entries, and repairs on save', (t) => {
  const dir = tmpDir(t)
  const file = join(dir, JOB_FILE)
  let store = baseStore({ now: T0 })
  for (const [id, key] of [['job-1', 'k1'], ['job-2', 'k2'], ['job-3', 'k3'], ['job-4', 'k4']]) {
    store = enqueue(store, { idempotencyKey: key, jobId: id, now: T0 }).store
  }
  saveJobStore(dir, store, { now: T1 })
  const raw = JSON.parse(readFileSync(file, 'utf8'))
  raw.jobs[1].status = 'running' // no worker/lease → invalid-job
  raw.jobs[2].idempotencyKey = 'k1' // duplicate key of job-1
  raw.jobs[3].status = 'failed' // terminal non-completed: result must be normalized away
  raw.jobs[3].result = 'should not survive'
  const edited = JSON.stringify(raw)
  writeFileSync(file, edited)

  const loaded = loadJobStore(dir, { now: T1 + 1 })
  assert.equal(loaded.recovery.reason, 'partial')
  assert.equal(loaded.recovery.corrupt, true)
  assert.equal(loaded.recovery.missing, false)
  assert.equal(loaded.recovery.backupFile, `${file}.corrupt`)
  assert.equal(readFileSync(loaded.recovery.backupFile, 'utf8'), edited)
  assert.deepEqual(loaded.recovery.droppedJobs, [
    { index: 1, id: 'job-2', reason: 'invalid-job' },
    { index: 2, id: 'job-3', reason: 'duplicate-idempotency-key' },
  ])
  assert.deepEqual(loaded.jobs.map(j => j.id), ['job-1', 'job-4'])
  assert.equal(loaded.jobs[1].result, null)
  assert.equal(loaded.jobs[1].status, 'failed')
  assert.equal(loaded.revision, 1)
  assert.equal(loaded.generation, 0)
  assert.equal(loaded.createdAt, T0)

  // save repairs the file and clears the recovery flag
  const repaired = saveJobStore(dir, loaded, { now: T1 + 2 })
  assert.equal(repaired.revision, 2)
  const clean = loadJobStore(dir, { now: T1 + 3 })
  assert.equal(clean.recovery, null)
  assert.equal(clean.revision, 2)
  assert.deepEqual(clean.jobs.map(j => j.id), ['job-1', 'job-4'])
})

test('load: a running job without a full lease is dropped as partial corruption', (t) => {
  const dir = tmpDir(t)
  const file = join(dir, JOB_FILE)
  const enq = enqueue(baseStore(), { idempotencyKey: 'run-a', now: T0 })
  const c = claim(enq.store, { now: T0 + 10, leaseMs: 1000, tokenFactory: () => 'tok-1' })
  saveJobStore(dir, c.store, { now: T1 })
  const raw = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(raw.jobs[0].status, 'running')
  raw.jobs[0].leaseToken = null
  writeFileSync(file, JSON.stringify(raw))

  const loaded = loadJobStore(dir, { now: T1 + 1 })
  assert.equal(loaded.recovery.reason, 'partial')
  assert.equal(loaded.jobs.length, 0)
  assert.deepEqual(loaded.recovery.droppedJobs, [{ index: 0, id: raw.jobs[0].id, reason: 'invalid-job' }])
  // after save the broken job is gone for good and the file is clean
  const saved = saveJobStore(dir, loaded, { now: T1 + 2 })
  assert.equal(saved.revision, 2)
  const clean = loadJobStore(dir, { now: T1 + 3 })
  assert.equal(clean.jobs.length, 0)
  assert.equal(clean.recovery, null)
})

test('persistence lifecycle: enqueue → save → load → claim → save → load → recover → claim → complete → save → load', (t) => {
  const dir = tmpDir(t)
  // enqueue two jobs on a fresh store and persist
  let store = emptyJobStore({ storyId: 'story-1', generation: 0, branchId: 'branch-root', now: T0 })
  store = enqueue(store, { idempotencyKey: 'life-a', payload: { kind: 'state-review', refs: ['m1'] }, cutoffSeq: 4, maxAttempts: 3, timeoutMs: 60_000, now: T0 }).store
  store = enqueue(store, { idempotencyKey: 'life-b', payload: { kind: 'evidence-extract' }, cutoffSeq: 5, maxAttempts: 2, timeoutMs: 60_000, priority: 2, now: T0 + 1 }).store
  store = saveJobStore(dir, store, { now: T0 + 2 })
  assert.equal(store.revision, 1)

  // worker 1 loads and claims the high-priority job; the lease is persisted
  let worker1 = loadJobStore(dir, { now: T0 + 10 })
  assert.equal(worker1.recovery, null)
  const c1 = claimJobs(worker1, { workerId: 'worker-1', now: T0 + 10, leaseMs: 1000, limit: 1, tokenFactory: () => 'tok-w1' })
  assert.equal(c1.jobs.length, 1)
  assert.equal(c1.jobs[0].idempotencyKey, 'life-b')
  worker1 = saveJobStore(dir, c1.store, { now: T0 + 11 })
  assert.equal(worker1.revision, 2)

  // worker 1 dies without heartbeating; its lease expires at T0+1010.
  // worker 2 loads, sees the stale lease in diagnostics, recovers, claims and completes.
  let worker2 = loadJobStore(dir, { now: T0 + 5000 })
  assert.equal(worker2.recovery, null)
  const diag = jobDiagnostics(worker2, { now: T0 + 5000 })
  assert.equal(diag.staleLeaseCount, 1)
  assert.equal(diag.staleLeases[0].jobId, c1.jobs[0].id)
  assert.equal(diag.byStatus.pending, 1)
  assert.equal(diag.byStatus.running, 1)
  const rec = recoverExpiredLeases(worker2, { now: T0 + 5000 })
  assert.deepEqual(rec.requeued, [c1.jobs[0].id])
  worker2 = rec.store
  const c2 = claimJobs(worker2, { workerId: 'worker-2', now: T0 + 5001, leaseMs: 60_000, limit: 1, tokenFactory: () => 'tok-w2' })
  assert.equal(c2.jobs.length, 1)
  assert.equal(c2.jobs[0].idempotencyKey, 'life-b')
  assert.equal(c2.jobs[0].attempts, 2)
  worker2 = saveJobStore(dir, c2.store, { now: T0 + 5002 })
  assert.equal(worker2.revision, 3)

  // worker 1 wakes up late and tries to complete with its stale token: rejected, nothing persisted
  const staleStore = loadJobStore(dir, { now: T0 + 5003 })
  const staleDone = completeJob(staleStore, {
    jobId: c1.jobs[0].id,
    workerId: 'worker-1',
    leaseToken: 'tok-w1',
    result: { stale: true },
    now: T0 + 5004,
  })
  assert.equal(staleDone.applied, false)
  assert.equal(staleDone.error, 'lease-mismatch')
  assert.equal(staleDone.store, staleStore)

  // worker 2 completes with the live token and persists
  worker2 = completeJob(worker2, {
    jobId: c2.jobs[0].id,
    workerId: 'worker-2',
    leaseToken: 'tok-w2',
    result: { evidence: ['e1'] },
    now: T0 + 5005,
  }).store
  worker2 = saveJobStore(dir, worker2, { now: T0 + 5006 })
  assert.equal(worker2.revision, 4)

  // final read: life-b completed with worker 2's result, life-a still pending
  const finalStore = loadJobStore(dir, { now: T0 + 5010 })
  assert.equal(finalStore.recovery, null)
  assert.equal(finalStore.revision, 4)
  const b = finalStore.jobs.find(j => j.idempotencyKey === 'life-b')
  const a = finalStore.jobs.find(j => j.idempotencyKey === 'life-a')
  assert.equal(b.status, 'completed')
  assert.deepEqual(b.result, { evidence: ['e1'] })
  assert.equal(b.attempts, 2)
  assert.equal(b.leaseToken, null)
  assert.equal(a.status, 'pending')
  assert.equal(a.attempts, 0)
  // the queue only ever persisted its own file; no world/author files were created
  assert.deepEqual(readdirSync(dir), [JOB_FILE])
  assert.equal(jobDiagnostics(finalStore, { now: T0 + 5010 }).active, 1)
})

// ---------------------------------------------------------------------------
// jobDiagnostics
// ---------------------------------------------------------------------------

test('diagnostics: counts by status/type, stale leases and overdue running jobs', () => {
  let s = baseStore()
  const add = (key, type, priority, extra = {}) => {
    const r = enqueue(s, { idempotencyKey: key, type, priority, now: T0, ...extra })
    s = r.store
    return r.job
  }
  const a = add('diag-a', 'state-review', 0)
  const b = add('diag-b', 'evidence-extract', 50, { timeoutMs: 5000 })
  const c = add('diag-c', 'state-review', 40, { timeoutMs: 1000 })
  const d = add('diag-d', 'persona-kernel-refresh', 30, { timeoutMs: 10_000 })
  const e = add('diag-e', 'fork-reconcile', 20, { timeoutMs: 10_000 })

  const tokens = counterTokens('diag-token')
  const claimOne = (now, leaseMs) => {
    const r = claimJobs(s, { workerId: 'worker-diag', now, leaseMs, limit: 1, tokenFactory: tokens })
    assert.equal(r.jobs.length, 1)
    s = r.store
    return r.jobs[0]
  }
  // b: lease exp T0+1010, deadline T0+5010
  // c: lease exp T0+10020, deadline T0+1020
  // d: lease exp T0+10030, deadline T0+10030
  // e: lease exp T0+1040, deadline T0+10040
  const jb = claimOne(T0 + 10, 1000)
  const jc = claimOne(T0 + 20, 10_000)
  const jd = claimOne(T0 + 30, 10_000)
  const je = claimOne(T0 + 40, 1000)
  assert.deepEqual([jb.id, jc.id, jd.id, je.id], [b.id, c.id, d.id, e.id])

  s = completeJob(s, { jobId: b.id, workerId: 'worker-diag', leaseToken: jb.leaseToken, result: { ok: true }, now: T0 + 50 }).store
  s = failJob(s, { jobId: c.id, workerId: 'worker-diag', leaseToken: jc.leaseToken, error: 'transient', now: T0 + 60 }).store
  s = cancelJob(s, { jobId: d.id, now: T0 + 70 }).store
  assert.equal(s.jobs.find(j => j.id === e.id).status, 'running')

  // early view: nothing stale or overdue yet
  const early = jobDiagnostics(s, { now: T0 + 500 })
  assert.equal(early.total, 5)
  assert.equal(early.active, 3)
  assert.deepEqual(early.byStatus, { pending: 2, running: 1, completed: 1, failed: 0, cancelled: 1, dead: 0 })
  assert.deepEqual(early.byType, {
    'state-review': 2,
    'evidence-extract': 1,
    'persona-kernel-refresh': 1,
    'fork-reconcile': 1,
  })
  assert.equal(early.staleLeaseCount, 0)
  assert.equal(early.overdueRunningCount, 0)
  assert.equal(early.recovered, false)
  assert.equal(early.corrupt, false)
  assert.equal(early.recovery, null)
  assert.equal(early.generation, 0)
  assert.equal(early.branchId, 'branch-root')
  assert.equal(early.storyId, 'story-1')
  assert.equal(early.revision, 0)
  assert.equal(early.lastReclaim, null)

  // late view: e is the only running job; its lease expired at T0+1040 and its timeout budget ended at T0+10040
  const lateAt = T0 + 60_000
  const late = jobDiagnostics(s, { now: lateAt })
  assert.equal(late.staleLeaseCount, 1)
  assert.deepEqual(
    late.staleLeases.map(x => ({
      jobId: x.jobId,
      type: x.type,
      workerId: x.workerId,
      generation: x.generation,
      attempts: x.attempts,
      maxAttempts: x.maxAttempts,
      leaseExpiresAt: x.leaseExpiresAt,
      overdueMs: x.overdueMs,
    })),
    [
      {
        jobId: e.id,
        type: 'fork-reconcile',
        workerId: 'worker-diag',
        generation: 0,
        attempts: 1,
        maxAttempts: 3,
        leaseExpiresAt: T0 + 1040,
        overdueMs: lateAt - (T0 + 1040),
      },
    ],
  )
  assert.equal(late.overdueRunningCount, 1)
  assert.deepEqual(
    late.overdueRunning.map(x => ({ jobId: x.jobId, deadlineAt: x.deadlineAt, overdueMs: x.overdueMs, timeoutMs: x.timeoutMs })),
    [{ jobId: e.id, deadlineAt: T0 + 10040, overdueMs: lateAt - (T0 + 10040), timeoutMs: 10_000 }],
  )
  // the single running job overlaps stale lease + overdue deadline; pending jobs never count
  assert.equal(a.status, 'pending')

  // diagnostics is read-only
  const before = structuredClone(s)
  jobDiagnostics(s, { now: lateAt })
  assert.deepEqual(s, before)

  // stale leases are ordered by expiry: claim the two remaining pending jobs (c has higher priority than a)
  const claimed = claimJobs(s, { workerId: 'worker-diag', now: T0 + 60_001, leaseMs: 100, tokenFactory: () => 'diag-late-a' })
  assert.deepEqual(claimed.jobs.map(j => j.idempotencyKey), ['diag-c'])
  const claimed2 = claimJobs(claimed.store, { workerId: 'worker-diag', now: T0 + 60_001, leaseMs: 200, tokenFactory: () => 'diag-late-b' })
  assert.deepEqual(claimed2.jobs.map(j => j.idempotencyKey), ['diag-a'])
  const sorted = jobDiagnostics(claimed2.store, { now: T0 + 70_000 })
  assert.equal(sorted.staleLeaseCount, 3)
  for (let idx = 1; idx < sorted.staleLeases.length; idx += 1) {
    assert.ok(sorted.staleLeases[idx - 1].leaseExpiresAt <= sorted.staleLeases[idx].leaseExpiresAt)
  }

  expectCode(() => jobDiagnostics(null), 'E_INVALID_STORE')
  expectCode(() => jobDiagnostics(s, { now: Number.NaN }), 'E_INVALID_ARGUMENT')
})

test('diagnostics: exposes load recovery flags and generation binding', (t) => {
  const dir = tmpDir(t)
  const file = join(dir, JOB_FILE)

  // missing
  const missing = loadJobStore(dir, { now: T0 })
  const dMissing = jobDiagnostics(missing, { now: T0 + 1 })
  assert.equal(dMissing.recovered, true)
  assert.equal(dMissing.corrupt, false)
  assert.equal(dMissing.recovery.reason, 'missing')
  assert.deepEqual(dMissing.staleLeases, [])
  assert.deepEqual(dMissing.overdueRunning, [])

  // corrupt
  writeFileSync(file, 'garbage')
  const corrupt = loadJobStore(dir, { now: T0 + 2 })
  const dCorrupt = jobDiagnostics(corrupt, { now: T0 + 3 })
  assert.equal(dCorrupt.recovered, true)
  assert.equal(dCorrupt.corrupt, true)
  assert.equal(dCorrupt.recovery.reason, 'corrupt')

  // clean after save (explicitly bound store: an unbound recovered store would keep null storyId/branchId)
  const bound = emptyJobStore({ storyId: 'story-1', branchId: 'branch-root' })
  const store = saveJobStore(
    dir,
    enqueueJob(bound, { type: 'state-review', idempotencyKey: 'diag-clean', generation: 0, now: T0 + 4 }).store,
    { now: T0 + 5 },
  )
  const dClean = jobDiagnostics(loadJobStore(dir, { now: T0 + 6 }), { now: T0 + 7 })
  assert.equal(dClean.recovered, false)
  assert.equal(dClean.corrupt, false)
  assert.equal(dClean.recovery, null)
  assert.equal(dClean.total, 1)
  assert.equal(dClean.generation, 0)
  assert.equal(dClean.branchId, 'branch-root')
  assert.equal(dClean.revision, 1)

  // reclaim metadata is surfaced
  const reclaimed = reclaimAfterFork(store, { newGeneration: 1, branchId: 'branch-child', cutoffSeq: 3, now: T0 + 8 }).store
  const dReclaimed = jobDiagnostics(reclaimed, { now: T0 + 9 })
  assert.equal(dReclaimed.generation, 1)
  assert.equal(dReclaimed.branchId, 'branch-child')
  assert.equal(dReclaimed.total, 0)
  assert.equal(dReclaimed.lastReclaim.policy, 'copy-none')
  assert.equal(dReclaimed.lastReclaim.droppedCount, 1)
  assert.equal(dReclaimed.lastReclaim.fromGeneration, 0)
})

// ---------------------------------------------------------------------------
// Purity / isolation
// ---------------------------------------------------------------------------

test('purity: mutators never mutate their input store and rejected operations return the same reference', () => {
  const start = baseStore()
  const snapshot = structuredClone(start)
  const e = enqueue(start, { idempotencyKey: 'pure-a', now: T0 })
  assert.deepEqual(start, snapshot)

  const snap1 = structuredClone(e.store)
  const c = claimJobs(e.store, { workerId: 'worker-1', now: T0 + 10, leaseMs: 1000, tokenFactory: () => 'tok-pure' })
  assert.deepEqual(e.store, snap1)

  const snap2 = structuredClone(c.store)
  const hb = heartbeatJob(c.store, { jobId: c.jobs[0].id, workerId: 'worker-1', leaseToken: 'tok-pure', now: T0 + 20, leaseMs: 2000 })
  assert.deepEqual(c.store, snap2)

  const snap3 = structuredClone(hb.store)
  const done = completeJob(hb.store, { jobId: c.jobs[0].id, workerId: 'worker-1', leaseToken: 'tok-pure', result: { ok: true }, now: T0 + 30 })
  assert.equal(done.applied, true)
  assert.deepEqual(hb.store, snap3)
  assert.deepEqual(c.store, snap2) // the original claimed store survives the whole chain unchanged

  // rejected operations return the same store reference
  const reject = completeJob(done.store, { jobId: c.jobs[0].id, workerId: 'worker-1', leaseToken: 'tok-pure', result: {}, now: T0 + 40 })
  assert.equal(reject.store, done.store)

  // mutating a returned store's nested job never affects earlier stores
  done.store.jobs[0].result.evidence = [{ id: 'mut' }]
  assert.deepEqual(c.store.jobs[0].result, null)
  assert.deepEqual(hb.store.jobs[0].result, null)

  // fork reclaim leaves the parent state untouched
  const parent = e.store
  const parentSnap = structuredClone(parent)
  const forked = reclaimAfterFork(parent, { newGeneration: 1, branchId: 'branch-child', cutoffSeq: 10, now: T0 + 50 })
  assert.deepEqual(parent, parentSnap)
  forked.store.jobs.push({})
  assert.deepEqual(parent, parentSnap)

  // two independent stores with the same inputs evolve identically (no hidden module state)
  const run = () => {
    let s = baseStore()
    s = enqueueJob(s, { type: 'state-review', idempotencyKey: 'det-a', payload: { k: 1 }, generation: 0, now: T0, jobId: 'job-det' }).store
    const cl = claimJobs(s, { workerId: 'w', now: T0 + 1, leaseMs: 100, tokenFactory: () => 'tok-det' })
    s = completeJob(cl.store, { jobId: 'job-det', workerId: 'w', leaseToken: 'tok-det', result: { r: 1 }, now: T0 + 2 }).store
    return s
  }
  assert.deepEqual(run(), run())
})
