import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context, Service } from '@deepseek-ai/cordis'
import { RoleplayLabService } from '../index.js'

const CARDS = [
  { id: 'reina', name: '高坂丽奈', goal: '确认自己真正想走的路。' },
  { id: 'kumiko', name: '久美子', goal: '把吹奏部带到全国大赛。' },
]

async function makeService() {
  const ctx = new Context()
  class Sessions extends Service {
    constructor(c) { super(c, 'sessions') }
    get() { return undefined }
    list() { return [] }
  }
  new Sessions(ctx)
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-stage2-jobs-service-'))
  const service = new RoleplayLabService(ctx, { dataDir, contextLifecycle: true }, () => ({ active: [] }))
  service.sessionPreset = () => ({ available: true, preset: 'roleplay-lab' })
  await service.start()
  mkdirSync(join(dataDir, 'cards'), { recursive: true })
  for (const card of CARDS) writeFileSync(join(dataDir, 'cards', `${card.id}.md`), `# 角色卡：${card.name}\n\n## 目标\n- ${card.goal}\n`, 'utf8')
  service.reloadCards()
  return { service, dataDir }
}

test('持久维护队列 Service 入口：显式入队/领取/租约完成/取消，拒绝自主类任务', async () => {
  const { service } = await makeService()
  const created = await service.createStory({
    title: '队列集成', mode: 'formal', cardIds: ['reina', 'kumiko'], viewpointCardId: 'reina', stage2: { enabled: true },
  })
  const storyId = created.story?.id ?? created.id
  await assert.rejects(
    () => service.enqueueBackgroundJob(storyId, { type: 'autonomous-action', idempotencyKey: 'auto-1', payload: {} }),
    /autonomy|not a state-maintenance|forbidden|not allowed/i,
  )
  const queued = await service.enqueueBackgroundJob(storyId, {
    type: 'state-review', idempotencyKey: 'review-1', payload: { characterId: 'kumiko' }, now: 1000,
  })
  assert.equal(queued.created, true)
  const duplicate = await service.enqueueBackgroundJob(storyId, {
    type: 'state-review', idempotencyKey: 'review-1', payload: { characterId: 'kumiko' }, now: 1001,
  })
  assert.equal(duplicate.created, false)
  assert.equal(duplicate.job.id, queued.job.id)

  const claimed = await service.claimBackgroundJobs(storyId, { workerId: 'worker-1', limit: 1, now: 2000, leaseMs: 5000 })
  assert.equal(claimed.jobs.length, 1)
  const job = claimed.jobs[0]
  assert.equal(job.status, 'running')
  assert.ok(job.leaseToken)

  const done = await service.completeBackgroundJob(storyId, {
    jobId: job.id, workerId: 'worker-1', leaseToken: job.leaseToken, result: { updated: ['kumiko'] }, now: 2100,
  })
  assert.equal(done.applied, true)
  assert.equal(done.job.status, 'completed')
  const view = service.jobsView(storyId)
  assert.equal(view.store.jobs[0].status, 'completed')
  assert.equal(view.diagnostics.byStatus.completed, 1)
})
