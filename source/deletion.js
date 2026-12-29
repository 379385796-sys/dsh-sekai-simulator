import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const file = dir => join(dir, 'deletion-jobs.json')
export const DELETION_JOBS_UNREADABLE = 'E_DELETION_JOBS_UNREADABLE'

/**
 * 任务仓库是唯一可恢复的删除进度记录。只有"文件确实不存在"才意味着首次初始化；
 * 解析失败、schema 不符、权限或 I/O 错误必须显式失败并保留原件，不能退化为空数组
 * （否则下一次 prepare 会把不确定的历史任务覆盖掉）。
 */
const read = dir => {
  let text
  try {
    text = readFileSync(file(dir), 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    const failure = new Error(`删除任务仓库无法读取，已保留原件：${error?.message ?? error}`)
    failure.code = DELETION_JOBS_UNREADABLE
    throw failure
  }
  let value
  try { value = JSON.parse(text) } catch (error) {
    const failure = new Error(`删除任务仓库已损坏，已保留原件：${error?.message ?? error}`)
    failure.code = DELETION_JOBS_UNREADABLE
    throw failure
  }
  if (!Array.isArray(value?.jobs)) {
    const failure = new Error('删除任务仓库缺少有效的 jobs 数组，已保留原件。')
    failure.code = DELETION_JOBS_UNREADABLE
    throw failure
  }
  return value.jobs
}
const write = (dir, jobs) => {
  mkdirSync(dir, { recursive: true })
  const temp = `${file(dir)}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(temp, JSON.stringify({ schema: 'sekai-deletion-jobs/2', jobs }, null, 2) + '\n')
  renameSync(temp, file(dir))
}
/**
 * 只合并当前任务的经验证更新。读→改→写全部同步完成，中间没有 await，
 * 因此不同任务/不同入口（prepare、execute、restart）不会用旧的全量快照互相覆盖。
 */
const mergeJob = (dir, job) => {
  const jobs = read(dir)
  const index = jobs.findIndex(item => item?.id === job.id)
  if (index >= 0) jobs[index] = job
  else jobs.push(job)
  write(dir, jobs)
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
      mergeJob(service.dataDir, existing)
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
  mergeJob(service.dataDir, job)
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
  const dir = service.dataDir
  const job = read(dir).find(item => item.id === jobId)
  if (!job) throw new Error('删除任务不存在。')
  if (job.status === 'blocked-capabilities') return job
  if (job.status === 'completed') return job
  if (!['prepared', 'failed-retryable'].includes(job.status)) throw new Error('删除任务状态无效。')
  if (job.mode !== 'story-and-native') throw new Error('删除任务模式无效。')
  const hadAttempt = job.attempts > 0
  const story = readJsonSafe(join(service.storyDir(job.storyId), 'story.json'))
  const storyArchived = Boolean(story?.deletedAt && job.confirmedTitle === story.title)
  // 首次执行必须看到已归档且身份一致的故事；已执行过的任务允许进入"结果不确定"
  // 对账模式，但绝不把任意缺失路径当成成功，也不再允许任何破坏性 handler 运行。
  if (!storyArchived && !hadAttempt) throw new Error('故事已恢复、缺失或变化，旧删除任务已失效；未执行任何删除。')
  const reconcileOnly = !storyArchived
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
      if (typeof handlers.verify !== 'function') throw new Error('缺少逐项实际删除核验能力，未继续。')
      // 上一次执行可能在副作用完成后崩溃（核验/落盘失败）。只允许用同一资源的
      // 正式宿主查询、退休身份、绑定与目录证据对账补记完成，不扩大删除范围。
      // 显式区分"未执行 / 已核验 / 结果不确定"：处理器自己报错且故事仍可核验时，
      // 不把任意 verify=true 当作已经删除，仍按原路径重新执行该资源。
      const uncertain = hadAttempt && (reconcileOnly || (resource.uncertain === true && resource.failureStage !== 'handler'))
      if (uncertain && await handlers.verify(resource, job) === true) {
        resource.done = true; resource.doneAt = Date.now(); resource.reconciled = true
        delete resource.uncertain; delete resource.failureStage
        job.updatedAt = Date.now(); mergeJob(dir, job)
        continue
      }
      if (reconcileOnly) throw new Error('故事身份无法核验，且未能证明同一资源已删除；不执行任何破坏性操作。')
      const handler = handlers[resource.capability]
      if (typeof handler !== 'function') throw new Error(`缺少 ${resource.capability} 的实际删除处理器，未继续。`)
      if (typeof handlers.available === 'function' && await handlers.available(resource.capability) !== true) throw new Error(`${resource.capability} 在准备后不再可用，未继续。`)
      delete resource.reconciled
      resource.uncertain = true; resource.failureStage = 'handler'
      job.updatedAt = Date.now(); mergeJob(dir, job)
      await handler(resource, job)
      resource.failureStage = 'verify'
      job.updatedAt = Date.now(); mergeJob(dir, job)
      const verified = await handlers.verify(resource, job)
      if (verified !== true) throw new Error(`${resource.kind} 删除结果未得到明确的实际核验。`)
      resource.failureStage = 'persist'
      resource.done = true; resource.doneAt = Date.now()
      delete resource.uncertain; delete resource.failureStage
      job.updatedAt = Date.now(); mergeJob(dir, job)
    }
    if (job.resources.some(resource => resource.done !== true)) throw new Error('删除任务仍有未核验资源。')
    job.status = 'completed'; job.updatedAt = Date.now(); mergeJob(dir, job)
    return job
  } catch (error) {
    job.status = 'failed-retryable'; job.error = String(error?.message ?? error); job.updatedAt = Date.now()
    mergeJob(dir, job)
    return job
  }
}
