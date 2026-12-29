import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context, Service } from '@deepseek-ai/cordis'
import { RoleplayLabService } from '../index.js'
import { JOB_STATUS } from '../stage2/jobs.js'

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
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-stage2-t6-'))
  const service = new RoleplayLabService(ctx, { dataDir, contextLifecycle: true }, () => ({ active: [] }))
  service.sessionPreset = () => ({ available: true, preset: 'roleplay-lab' })
  await service.start()
  mkdirSync(join(dataDir, 'cards'), { recursive: true })
  for (const card of CARDS) {
    writeFileSync(join(dataDir, 'cards', `${card.id}.md`), `# 角色卡：${card.name}\n\n## 目标\n- ${card.goal}\n`, 'utf8')
  }
  service.reloadCards()
  const created = await service.createStory({
    title: 'T6 竞态与隔离', mode: 'formal',
    cardIds: CARDS.map(card => card.id), viewpointCardId: 'reina',
  })
  return { service, storyId: created.story?.id ?? created.id }
}

function deferred () {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function waitFor (predicate, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const timer = setInterval(() => {
      try {
        const value = predicate()
        if (value) { clearInterval(timer); resolve(value) }
        else if (Date.now() - started > timeoutMs) { clearInterval(timer); reject(new Error('timed out')) }
      } catch (error) { clearInterval(timer); reject(error) }
    }, 10)
  })
}

function jobById (service, storyId, id) {
  return service.jobsView(storyId).store.jobs.find(job => job.id === id)
}

test('T6 后台运行中前台可推进；取消后迟到完成被拒绝，不覆盖取消态', async () => {
  const { service, storyId } = await makeService()
  const enqueued = await service.enqueueBackgroundJob(storyId, {
    type: 'state-review', idempotencyKey: 't6-cancel-1',
    payload: { characterId: 'kumiko' },
  })
  const started = deferred()
  const gate = deferred()
  service.startBackgroundWorker({
    intervalMs: 60,
    handlers: {
      'state-review': async () => {
        started.resolve()
        await gate.promise
        return { reviewed: true }
      },
    },
  })
  await started.promise
  // 前台在后台 handler 运行期间继续写场景：不应被后台租约阻塞。
  await service.updateScene(storyId, {
    time: '放学前', location: '音乐教室',
    presence: { status: 'listed', names: ['高坂丽奈'] },
  })
  const cancelled = await service.cancelBackgroundJob(storyId, {
    jobId: enqueued.job.id, reason: '作者取消',
  })
  assert.equal(cancelled.applied, true)
  assert.equal(jobById(service, storyId, enqueued.job.id).status, JOB_STATUS.CANCELLED)
  gate.resolve()
  await new Promise(resolve => setTimeout(resolve, 80))
  const after = jobById(service, storyId, enqueued.job.id)
  assert.equal(after.status, JOB_STATUS.CANCELLED)
  assert.equal(after.result, null)
  service.stopBackgroundWorker()
})

test('T6 两个 worker 竞争同一任务时只执行一次', async () => {
  const { service, storyId } = await makeService()
  const enqueued = await service.enqueueBackgroundJob(storyId, {
    type: 'evidence-extract', idempotencyKey: 't6-race-1',
    payload: { characterId: 'kumiko' },
  })
  const seen = []
  const handlers = {
    'evidence-extract': async (job) => {
      seen.push(job.id)
      await new Promise(resolve => setTimeout(resolve, 20))
      return { extracted: true }
    },
  }
  await Promise.all([
    service.runBackgroundWorkerOnce({ handlers, workerId: 't6-worker-a' }),
    service.runBackgroundWorkerOnce({ handlers, workerId: 't6-worker-b' }),
  ])
  assert.deepEqual(seen, [enqueued.job.id])
  assert.equal(jobById(service, storyId, enqueued.job.id).status, JOB_STATUS.COMPLETED)
})

test('T6 错误租约不能完成或覆盖 running 任务', async () => {
  const { service, storyId } = await makeService()
  const enqueued = await service.enqueueBackgroundJob(storyId, {
    type: 'persona-kernel-refresh', idempotencyKey: 't6-lease-1',
    payload: { characterId: 'kumiko' },
  })
  const claimed = await service.claimBackgroundJobs(storyId, { workerId: 't6-lease-worker', limit: 1 })
  assert.equal(claimed.jobs.length, 1)
  const rejected = await service.completeBackgroundJob(storyId, {
    jobId: enqueued.job.id, workerId: 't6-lease-worker', leaseToken: 'wrong-token', result: { bad: true },
  })
  assert.equal(rejected.applied, false)
  assert.equal(jobById(service, storyId, enqueued.job.id).status, JOB_STATUS.RUNNING)
  const accepted = await service.completeBackgroundJob(storyId, {
    jobId: enqueued.job.id, workerId: 't6-lease-worker', leaseToken: claimed.jobs[0].leaseToken, result: { ok: true },
  })
  assert.equal(accepted.applied, true)
  assert.equal(jobById(service, storyId, enqueued.job.id).status, JOB_STATUS.COMPLETED)
})

test('T6 Fork 复制空任务队列（copy-none），父线 running/pending 任务不进入子分支', async () => {
  const { service, storyId } = await makeService()
  const running = await service.enqueueBackgroundJob(storyId, {
    type: 'evidence-extract', idempotencyKey: 't6-fork-running',
    payload: { characterId: 'kumiko' },
  })
  await service.claimBackgroundJobs(storyId, { workerId: 't6-fork-worker', limit: 1 })
  const pending = await service.enqueueBackgroundJob(storyId, {
    type: 'state-review', idempotencyKey: 't6-fork-pending',
    payload: { characterId: 'kumiko' },
  })
  const child = await service.copyBranch(storyId, { title: 'T6 分支' })
  const childId = child.story?.id ?? child.id
  const childJobs = service.jobsView(childId).store.jobs
  assert.equal(childJobs.length, 0)
  // 子分支从空队列起步；新任务必须用子 generation 入队，不能继承父代任务 id。
  const childJob = await service.enqueueBackgroundJob(childId, {
    type: 'state-review', idempotencyKey: 't6-child', payload: { characterId: 'kumiko' },
  })
  assert.equal(childJobs.some(job => job.id === running.job.id || job.id === pending.job.id), false)
  assert.equal(service.jobsView(childId).store.generation, 1)
  assert.equal(service.jobsView(childId).store.jobs.some(job => job.id === childJob.job.id), true)
  // 父线任务仍保留且状态不被子分支影响。
  assert.equal(service.jobsView(storyId).store.jobs.find(job => job.id === running.job.id).status, JOB_STATUS.RUNNING)
  assert.equal(service.jobsView(storyId).store.jobs.find(job => job.id === pending.job.id).status, JOB_STATUS.PENDING)
})
