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
  writeFileSync(temp, JSON.stringify({ schema: 'sekai-deletion-jobs/2', jobs }, null, 2) + '\n')
  renameSync(temp, file(dir))
}
const running = new WeakMap()
const readJsonSafe = path => { try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null } }

export function deletionJobs(service) { return read(service.dataDir) }

/** Only the target story and its explicitly selected native sessions. Never other plugins. */
export function prepareDeletion(service, input = {}) {
  const storyId = String(input.storyId ?? '')
  if (input.mode !== 'story-and-native') throw new Error('删除范围必须为 SEKAI 故事及明确选择的原生对话。')
  const story = service.storyMeta(storyId) ?? readJsonSafe(join(service.storyDir(storyId), 'story.json'))
  if (!story?.deletedAt) throw new Error('删除前必须先归档故事。')
  if (story.title !== input.confirmedTitle) throw new Error('故事名称确认不一致。')
  const existing = read(service.dataDir).find(item => item.storyId === storyId && item.mode === input.mode && ['prepared', 'failed-retryable', 'blocked-capabilities'].includes(item.status))
  if (existing) {
    if (existing.status === 'blocked-capabilities' && existing.resources.every(resource => (input.capabilities ?? {})[resource.capability] === true)) {
      existing.status = 'prepared'; existing.missing = []; existing.updatedAt = Date.now()
      const jobs = read(service.dataDir).map(job => job.id === existing.id ? existing : job)
      write(service.dataDir, jobs)
    }
    return { ...existing, reused: true }
  }
  const sessionIds = [...new Set([
    ...service.listBindings().filter(binding => binding.storyId === storyId).map(binding => binding.sessionId),
    ...(service.pendingBindings?.get?.(storyId) ? [service.pendingBindings.get(storyId)] : []),
  ])]
  if (sessionIds.length > 1) throw new Error('故事存在多个对应原生会话，不能自动扩大删除范围；请先核对唯一归属。')
  const children = service.listStories(true).filter(story => story.branchOf === storyId).map(story => story.id)
  if (children.length) throw new Error('存在独立子分支，不能随父故事级联删除。')
  const capabilities = input.capabilities ?? {}
  const resources = [
    ...sessionIds.map(sessionId => ({ kind: 'native-session', id: sessionId, capability: 'nativeDelete' })),
    { kind: 'sekai-story', id: storyId, capability: 'storyDelete' },
  ]
  const missing = resources.filter(resource => capabilities[resource.capability] !== true)
  const job = {
    id: `delete-${randomUUID()}`, storyId, confirmedTitle: story.title, sessionIds, status: missing.length ? 'blocked-capabilities' : 'prepared',
    mode: input.mode, resources, missing, createdAt: Date.now(), updatedAt: Date.now(), attempts: 0,
    scope: 'Only this SEKAI story and the listed native sessions. Never external plugin data or user source materials.',
    note: missing.length ? 'No destructive step has run. The formal native-session deletion capability is unavailable.' : 'The native-session deletion capability was confirmed before deletion.',
  }
  const jobs = [...read(service.dataDir), job]
  write(service.dataDir, jobs)
  return job
}

export async function executeDeletion(service, jobId, handlers = {}) {
  const previous = running.get(service)?.get(jobId) ?? Promise.resolve()
  const storyId = String(read(service.dataDir).find(item => item.id === jobId)?.storyId ?? '')
  const locked = () => {
    const story = () => typeof service.withStoryWrite === 'function'
      ? service.withStoryWrite(storyId, () => typeof service.withBindingWrite === 'function' ? service.withBindingWrite(() => executeLocked(service, jobId, handlers)) : executeLocked(service, jobId, handlers))
      : executeLocked(service, jobId, handlers)
    return typeof service.nativeForks?.withWrite === 'function' ? service.nativeForks.withWrite(story) : story()
  }
  const current = previous.catch(() => {}).then(locked)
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
  if (!['prepared', 'failed-retryable'].includes(job.status)) throw new Error('删除任务状态无效。')
  if (job.mode !== 'story-and-native') throw new Error('删除任务模式无效。')
  const story = readJsonSafe(join(service.storyDir(job.storyId), 'story.json'))
  if (!story?.deletedAt || job.confirmedTitle !== story.title) throw new Error('故事已恢复、缺失或变化，旧删除任务已失效；未执行任何删除。')
  const live = typeof service.listBindings === 'function' ? service.listBindings() : []
  const currentBindings = live.filter(binding => binding.storyId === job.storyId).map(binding => binding.sessionId)
  if (currentBindings.some(id => !job.sessionIds.includes(id))) throw new Error('当前原生会话绑定超出确认范围，旧删除任务已失效；未执行任何删除。')
  const waiting = job.resources.filter(resource => resource.kind === 'native-session' && resource.done !== true).map(resource => resource.id)
  if (waiting.some(id => !currentBindings.includes(id))) throw new Error('尚未核验的原生会话绑定已变化，旧删除任务已失效。')
  const pendingStory = job.resources.some(resource => resource.kind === 'sekai-story' && resource.done !== true)
  if (!pendingStory && currentBindings.length) throw new Error('故事已核验删除但仍存在活跃绑定，任务状态无效。')
  if (service.pendingBindings?.has?.(job.storyId) && !job.sessionIds.includes(service.pendingBindings.get(job.storyId))) throw new Error('预留会话不属于已确认删除范围。')
  if (service.listStories(true).some(story => story.branchOf === job.storyId)) throw new Error('故事已有独立分支，旧删除任务已失效。')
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
