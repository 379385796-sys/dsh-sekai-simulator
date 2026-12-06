import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const file = dir => join(dir, 'deletion-jobs.json')
const read = dir => {
  try {
    const value = JSON.parse(readFileSync(file(dir), 'utf8'))
    return Array.isArray(value?.jobs) ? value.jobs : []
  } catch { return [] }
}
const write = (dir, jobs) => {
  mkdirSync(dir, { recursive: true })
  const temp = `${file(dir)}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(temp, JSON.stringify({ schema: 'sekai-deletion-jobs/1', jobs }, null, 2) + '\n')
  renameSync(temp, file(dir))
}
const running = new WeakMap()

export function deletionJobs(service) { return read(service.dataDir) }

export function prepareDeletion(service, input = {}) {
  const storyId = String(input.storyId ?? '')
  const story = service.storyMeta(storyId) ?? readJsonSafe(join(service.storyDir(storyId), 'story.json'))
  if (!story?.deletedAt) throw new Error('彻底删除前必须先归档故事。')
  if (story.title !== input.confirmedTitle) throw new Error('故事名称确认不一致。')
  const sessionIds = service.listBindings().filter(binding => binding.storyId === storyId).map(binding => binding.sessionId)
  const children = service.listStories(true).filter(story => story.branchOf === storyId).map(story => story.id)
  if (children.length) throw new Error('存在独立子分支，不能随父故事级联删除。')
  const capabilities = input.capabilities ?? {}
  const resources = [
    ...sessionIds.map(sessionId => ({ kind: 'native-session', id: sessionId, capability: 'nativeDelete' })),
    ...sessionIds.map(sessionId => ({ kind: 'memory-session-scope', id: sessionId, capability: 'memoryDelete' })),
    ...sessionIds.map(sessionId => ({ kind: 'billion-session', id: sessionId, capability: 'billionDelete' })),
    { kind: 'sekai-story', id: storyId, capability: 'storyDelete' },
  ]
  const missing = resources.filter(resource => capabilities[resource.capability] !== true)
  const job = {
    id: `delete-${randomUUID()}`, storyId, confirmedTitle: story.title, sessionIds, status: missing.length ? 'blocked-capabilities' : 'prepared',
    mode: 'full', resources, missing, createdAt: Date.now(), updatedAt: Date.now(), attempts: 0,
    note: missing.length ? 'No destructive step has run. Install or authorize the missing formal capabilities, then retry.' : 'All required formal capabilities were confirmed before deletion.',
  }
  const jobs = read(service.dataDir).filter(item => item.storyId !== storyId || item.status === 'completed')
  jobs.push(job); write(service.dataDir, jobs)
  return job
}

export async function executeDeletion(service, jobId, handlers = {}) {
  const previous = running.get(service)?.get(jobId) ?? Promise.resolve()
  const current = previous.catch(() => {}).then(() => executeLocked(service, jobId, handlers))
  const jobsForService = running.get(service) ?? new Map()
  jobsForService.set(jobId, current)
  running.set(service, jobsForService)
  try { return await current }
  finally { if (jobsForService.get(jobId) === current) jobsForService.delete(jobId) }
}

async function executeLocked(service, jobId, handlers) {
  const jobs = read(service.dataDir)
  const job = jobs.find(item => item.id === jobId)
  if (!job) throw new Error('删除任务不存在。')
  if (job.status === 'blocked-capabilities') return job
  if (job.status === 'completed') return job
  if (job.mode !== 'full' || job.confirmedTitle !== readJsonSafe(join(service.storyDir(job.storyId), 'story.json'))?.title) throw new Error('故事已变化，请重新核对后再删除。')
  job.attempts += 1
  try {
    for (const resource of job.resources) {
      if (resource.done) continue
      const handler = handlers[resource.capability]
      if (typeof handler !== 'function') throw new Error(`缺少 ${resource.capability} 的实际删除处理器，未继续。`)
      if (typeof handlers.verify !== 'function') throw new Error('缺少逐项实际删除核验能力，未继续。')
      if (typeof handlers.available === 'function' && await handlers.available(resource.capability) !== true) throw new Error(`${resource.capability} 在准备后不再可用，未继续。`)
      await handler(resource, job)
      const verified = await handlers.verify(resource, job)
      if (verified !== true) throw new Error(`${resource.kind} 删除结果未得到明确的实际核验。`)
      resource.done = true; resource.doneAt = Date.now()
      job.updatedAt = Date.now(); write(service.dataDir, jobs)
    }
    if (job.resources.some(resource => resource.done !== true)) throw new Error('删除任务仍有未核验资源。')
    job.status = 'completed'; job.updatedAt = Date.now(); write(service.dataDir, jobs)
    return job
  } catch (error) {
    job.status = 'failed-retryable'; job.error = String(error?.message ?? error); job.updatedAt = Date.now()
    write(service.dataDir, jobs)
    return job
  }
}

function readJsonSafe(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}
