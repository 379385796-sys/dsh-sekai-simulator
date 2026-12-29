import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context, Service } from '@deepseek-ai/cordis'
import { RoleplayLabService } from '../index.js'
import { JOB_STATUS, loadJobStore } from '../stage2/jobs.js'

const CARDS = [
  { id: 'reina', name: '高坂丽奈', goal: '确认自己真正想走的路。' },
  { id: 'kumiko', name: '黄前久美子', goal: '把社团事务处理妥当。' },
]

async function makeService() {
  const ctx = new Context()
  class Sessions extends Service {
    constructor(c) { super(c, 'sessions') }
    get() { return undefined }
    list() { return [] }
  }
  new Sessions(ctx)
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-stage2-worker-'))
  const service = new RoleplayLabService(ctx, {
    dataDir,
    contextLifecycle: true,
  }, () => ({ active: [] }))
  service.sessionPreset = () => ({ available: true, preset: 'roleplay-lab' })
  await service.start()
  mkdirSync(join(dataDir, 'cards'), { recursive: true })
  for (const card of CARDS) {
    writeFileSync(join(dataDir, 'cards', `${card.id}.md`), `# 角色卡：${card.name}\n\n## 目标\n- ${card.goal}\n`, 'utf8')
  }
  service.reloadCards()
  return service
}

async function makeStory(service) {
  const created = await service.createStory({
    title: '后台最小执行器',
    mode: 'formal',
    cardIds: CARDS.map(card => card.id),
    viewpointCardId: 'reina',
  })
  return created.story?.id ?? created.id
}

function waitFor (predicate, timeoutMs = 1000) {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const timer = setInterval(() => {
      try {
        const value = predicate()
        if (value) { clearInterval(timer); resolve(value) }
        else if (Date.now() - started > timeoutMs) { clearInterval(timer); reject(new Error('timed out')) }
      } catch (error) {
        clearInterval(timer)
        reject(error)
      }
    }, 10)
  })
}

test('后台执行器默认不启动，必须显式提供 handler', async () => {
  const service = await makeService()
  assert.equal(service.backgroundWorker, null)
  assert.throws(() => service.startBackgroundWorker({}), /handlers/)
  const result = service.startBackgroundWorker({
    intervalMs: 50,
    handlers: { 'state-review': async () => ({ reviewed: true }) },
  })
  assert.equal(result.started, true)
  service.stopBackgroundWorker()
  assert.equal(service.backgroundWorker, null)
})

test('只消费显式入队且由 handler 白名单允许的维护任务', async () => {
  const service = await makeService()
  const storyId = await makeStory(service)
  const enqueued = await service.enqueueBackgroundJob(storyId, {
    type: 'state-review',
    idempotencyKey: 'worker-consume-1',
    payload: { characterId: 'kumiko' },
  })
  assert.ok(enqueued.job?.id)
  const seen = []
  service.startBackgroundWorker({
    intervalMs: 50,
    handlers: {
      'state-review': async (job) => { seen.push(job.id); return { reviewed: true } },
    },
  })
  const job = await waitFor(() => {
    const current = service.jobsView(storyId).store.jobs.find(item => item.id === enqueued.job.id)
    return current?.status === JOB_STATUS.COMPLETED ? current : null
  })
  assert.equal(job.status, JOB_STATUS.COMPLETED)
  assert.deepEqual(seen, [enqueued.job.id])
  service.stopBackgroundWorker()
})

test('handler 普通抛错默认按可重试处理，不伪装成终态失败', async () => {
  const service = await makeService()
  const storyId = await makeStory(service)
  const enqueued = await service.enqueueBackgroundJob(storyId, {
    type: 'evidence-extract',
    idempotencyKey: 'worker-retry-1',
    payload: { characterId: 'kumiko' },
  })
  service.startBackgroundWorker({
    intervalMs: 60000,
    handlers: {
      'evidence-extract': async () => { throw new Error('temporary provider failure') },
    },
  })
  const job = await waitFor(() => {
    const current = service.jobsView(storyId).store.jobs.find(item => item.id === enqueued.job.id)
    return current?.status === JOB_STATUS.PENDING && current.attempts === 1 ? current : null
  })
  assert.equal(job.status, JOB_STATUS.PENDING)
  assert.equal(job.error?.retryable, true)
  assert.match(job.error?.message ?? '', /temporary provider failure/)
  assert.ok(job.nextRunAt > Date.now())
  assert.equal(job.terminalReason, null)
  service.stopBackgroundWorker()
})

test('handler 显式 retryable=false 才按不可重试失败归档，不伪造完成', async () => {
  const service = await makeService()
  const storyId = await makeStory(service)
  const enqueued = await service.enqueueBackgroundJob(storyId, {
    type: 'evidence-extract',
    idempotencyKey: 'worker-fail-1',
    payload: { characterId: 'kumiko' },
  })
  service.startBackgroundWorker({
    intervalMs: 50,
    handlers: {
      'evidence-extract': async () => { const error = new Error('provider failed'); error.retryable = false; throw error },
    },
  })
  const job = await waitFor(() => {
    const current = service.jobsView(storyId).store.jobs.find(item => item.id === enqueued.job.id)
    return current?.status === JOB_STATUS.FAILED ? current : null
  })
  assert.equal(job.status, JOB_STATUS.FAILED)
  assert.match(job.error?.message ?? '', /provider failed/)
  service.stopBackgroundWorker()
})

test('作者控制角色的维护任务在入队阶段被拒绝', async () => {
  const service = await makeService()
  const storyId = await makeStory(service)
  await assert.rejects(
    () => service.enqueueBackgroundJob(storyId, {
      type: 'state-review',
      idempotencyKey: 'worker-author-1',
      payload: { characterId: 'reina' },
    }),
    /作者控制角色/,
  )
  const allowed = await service.enqueueBackgroundJob(storyId, {
    type: 'state-review',
    idempotencyKey: 'worker-author-2',
    payload: { characterId: 'kumiko' },
  })
  assert.ok(allowed.job?.id)
})

test('P1-6 timeout aborts the running handler and records a timeout failure', async () => {
  const service = await makeService()
  const storyId = await makeStory(service)
  let signal = null
  let aborted = false
  const enqueued = await service.enqueueBackgroundJob(storyId, {
    type: 'state-review',
    idempotencyKey: 'worker-timeout-1',
    payload: { characterId: 'kumiko' },
    maxAttempts: 1,
    timeoutMs: 80,
  })
  try {
    service.startBackgroundWorker({
      intervalMs: 60000,
      handlers: {
        'state-review': async (job) => {
          signal = job.signal
          await new Promise((resolve, reject) => {
            const late = setTimeout(() => resolve({ late: true }), 1000)
            job.signal.addEventListener('abort', () => {
              aborted = true
              clearTimeout(late)
              reject(job.signal.reason ?? new Error('aborted'))
            }, { once: true })
          })
        },
      },
    })
    const job = await waitFor(() => {
      const current = service.jobsView(storyId).store.jobs.find(item => item.id === enqueued.job.id)
      return current?.status === JOB_STATUS.DEAD && current.attempts === 1 ? current : null
    }, 2000)
    assert.equal(aborted, true)
    assert.equal(signal?.aborted, true)
    assert.equal(job.status, JOB_STATUS.DEAD)
    assert.equal(job.terminalReason, 'max-attempts')
    assert.equal(job.error?.code, 'E_JOB_TIMEOUT')
    assert.equal(job.error?.retryable, true)
    assert.match(job.error?.message ?? '', /超过超时上限/)
  } finally {
    service.stopBackgroundWorker()
  }
})

test('P1-6 heartbeat renews a short lease while a long handler runs', async () => {
  const service = await makeService()
  const storyId = await makeStory(service)
  const enqueued = await service.enqueueBackgroundJob(storyId, {
    type: 'state-review',
    idempotencyKey: 'worker-heartbeat-1',
    payload: { characterId: 'kumiko' },
    timeoutMs: 2000,
  })
  let calls = 0
  let renewalsObserved = 0
  let handlerElapsedMs = 0
  try {
    service.startBackgroundWorker({
      intervalMs: 60,
      leaseMs: 1000,
      handlers: {
        'state-review': async (job, { service: workerService, storyId: workerStoryId }) => {
          calls += 1
          const startedAt = Date.now()
          const initialExpiresAt = job.leaseExpiresAt
          let lastExpiresAt = initialExpiresAt
          // handler 故意比首个租约更久：必须观察到心跳把 leaseExpiresAt 推后，才能证明续租生效。
          while (Date.now() - startedAt < 1400) {
            const current = workerService.jobsView(workerStoryId).store.jobs.find(item => item.id === job.id)
            const expiresAt = current?.leaseExpiresAt
            if (Number.isFinite(expiresAt) && expiresAt > initialExpiresAt && expiresAt > lastExpiresAt) {
              lastExpiresAt = expiresAt
              renewalsObserved += 1
            }
            await new Promise(resolve => setTimeout(resolve, 20))
          }
          handlerElapsedMs = Date.now() - startedAt
          return { ok: true }
        },
      },
    })
    const job = await waitFor(() => {
      const current = service.jobsView(storyId).store.jobs.find(item => item.id === enqueued.job.id)
      return current?.status === JOB_STATUS.COMPLETED ? current : null
    }, 5000)
    assert.equal(job.status, JOB_STATUS.COMPLETED)
    assert.equal(job.attempts, 1)
    assert.equal(calls, 1)
    assert.ok(renewalsObserved >= 1, `应观察到心跳续租，实际续租次数=${renewalsObserved}`)
    assert.ok(handlerElapsedMs > 1000, `handler 应比首个租约更久，实际=${handlerElapsedMs}ms`)
    assert.deepEqual(job.result, { ok: true })
  } finally {
    service.stopBackgroundWorker()
  }
})

test('P1-6 worker tick recovers an expired lease before claiming', async () => {
  const service = await makeService()
  const storyId = await makeStory(service)
  const enqueued = await service.enqueueBackgroundJob(storyId, {
    type: 'state-review',
    idempotencyKey: 'worker-recover-1',
    payload: { characterId: 'kumiko' },
    maxAttempts: 2,
    timeoutMs: 5000,
  })
  const claimed = await service.claimBackgroundJobs(storyId, {
    workerId: 'dead-worker',
    leaseMs: 100,
  })
  assert.equal(claimed.jobs.length, 1)
  assert.equal(claimed.jobs[0].status, JOB_STATUS.RUNNING)
  // 等租约过期（不调用 recover），模拟 worker 崩溃后由下一 tick 自动接管。
  await new Promise(resolve => setTimeout(resolve, 160))
  let calls = 0
  const result = await service.runBackgroundWorkerOnce({
    workerId: 'recover-worker',
    handlers: {
      'state-review': async () => {
        calls += 1
        return { recovered: true }
      },
    },
  })
  const job = service.jobsView(storyId).store.jobs.find(item => item.id === enqueued.job.id)
  assert.equal(calls, 1)
  assert.equal(result.completed, 1)
  assert.equal(result.outcomes.some(item => item.status === 'completed'), true)
  assert.equal(job.status, JOB_STATUS.COMPLETED)
  assert.equal(job.attempts, 2)
})

test('P1-6 archive cancels queued/running jobs; restore does not resurrect them', async () => {
  const service = await makeService()
  const storyId = await makeStory(service)
  const enqueued = await service.enqueueBackgroundJob(storyId, {
    type: 'state-review',
    idempotencyKey: 'worker-archive-1',
    payload: { characterId: 'kumiko' },
    timeoutMs: 5000,
  })
  const claimed = await service.claimBackgroundJobs(storyId, { workerId: 'archive-worker', leaseMs: 60000 })
  assert.equal(claimed.jobs.length, 1)
  const title = service.listStories().find(story => story.id === storyId).title
  const archived = await service.archiveStory(storyId, title)
  assert.equal(archived.archived, true)
  assert.deepEqual(archived.cancelledJobs, [enqueued.job.id])
  const archivedJob = loadJobStore(service.storyDir(storyId)).jobs.find(item => item.id === enqueued.job.id)
  assert.equal(archivedJob.status, JOB_STATUS.CANCELLED)
  assert.equal(archivedJob.cancelReason, 'story-archived')
  await assert.rejects(
    () => service.completeBackgroundJob(storyId, {
      jobId: enqueued.job.id,
      workerId: 'archive-worker',
      leaseToken: claimed.jobs[0].leaseToken,
      result: { late: true },
    }),
    error => error?.code === 'E_STORY_ARCHIVED',
  )
  const restored = await service.restoreArchivedStory(storyId)
  assert.equal(restored.restored, true)
  assert.deepEqual(restored.cancelledJobs, [])
  const afterRestore = service.jobsView(storyId).store.jobs.find(item => item.id === enqueued.job.id)
  assert.equal(afterRestore.status, JOB_STATUS.CANCELLED)
  const reclaimed = await service.claimBackgroundJobs(storyId, { workerId: 'new-worker', leaseMs: 60000 })
  assert.equal(reclaimed.jobs.length, 0)
})
