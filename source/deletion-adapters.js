import { existsSync, lstatSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'

/** SEKAI never reads, deletes or requires external Memory/Billion capabilities. */
export function deletionCapabilities(ctx) {
  return { nativeDelete: typeof ctx.get('workspaceRegistry')?.deleteSession === 'function', storyDelete: true }
}

export function deletionHandlers(service) {
  const ctx = service.ctx
  return {
    available: async capability => deletionCapabilities(ctx)[capability] === true,
    nativeDelete: async resource => {
      const result = await ctx.get('workspaceRegistry').deleteSession(resource.id)
      if (result?.deleted !== true) throw new Error('原生会话删除未确认。')
    },
    storyDelete: async (resource, job) => {
      if (typeof service.purgeArchivedStoryLocked !== 'function') throw new Error('缺少持锁故事清理实现，未继续。')
      await service.purgeArchivedStoryLocked(job.storyId, job.confirmedTitle)
    },
    verify: async (resource, job) => {
      if (resource.kind === 'native-session') {
        if (!job.sessionIds.includes(resource.id)) throw new Error('原生会话不属于已确认删除范围。')
        const registry = ctx.get('workspaceRegistry')
        if (typeof registry.sessionKnown === 'function') return (await registry.sessionKnown(resource.id)) === false
        if (ctx.get('sessions')?.get?.(resource.id)) return false
        const persistence = ctx.get('sessionPersistence')
        if (typeof persistence?.locate !== 'function') return false
        const location = await persistence.locate(resource.id)
        if (location === null || location === undefined || typeof location !== 'object') throw new Error('宿主会话持久化工件无法核验，不能当成已删除。')
        return location.exists === false || location.found === false
      }
      if (resource.kind === 'sekai-story') {
        if (job.storyId !== resource.id) return false
        const dir = resolve(service.storyDir(resource.id))
        if (existsSync(dir)) return false
        if (relative(dirname(dir), dir).includes('..') || lstatSync(dirname(dir)).isSymbolicLink()) throw new Error('故事目录归属无法安全核验。')
        // formerBindings are deliberately retained as tombstones, not live bindings.
        const retired = [...(service.formerBindings?.entries?.() ?? [])]
        if (retired.some(([sessionId, storyId]) => storyId === resource.id && !job.sessionIds.includes(sessionId))) throw new Error('发现未确认的退休会话身份。')
        return service.listBindings().every(binding => binding.storyId !== resource.id) &&
          !(service.pendingBindings?.has?.(resource.id)) &&
          !service.nativeForks?.list?.().some(record => record.parentStoryId === resource.id || record.childStoryId === resource.id)
      }
      return false
    },
  }
}
