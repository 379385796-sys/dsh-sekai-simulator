import { existsSync, lstatSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'

/** Only public host/plugin capabilities. No private database or filesystem shortcuts. */
export function deletionCapabilities(ctx) {
  const registry = ctx.get('workspaceRegistry')
  const memory = ctx.get('memory')
  const billion = ctx.get('billionContext') ?? ctx.get('billionContextStorage')
  const archivedAvailable = typeof memory?.archivedSessionIds === 'function' || typeof memory?.impl?.archivedSessionIds === 'function'
  return {
    nativeDelete: typeof registry?.deleteSession === 'function',
    memoryDelete: typeof memory?.list === 'function' && typeof memory?.listSync === 'function' && typeof memory?.forget === 'function' && typeof memory?.flushSync === 'function' && archivedAvailable,
    billionDelete: typeof billion?.deleteSession === 'function' && typeof billion?.listSessionIds === 'function',
    storyDelete: true,
  }
}

function memoryArchivedSessions(memory) {
  const ids = typeof memory.archivedSessionIds === 'function' ? memory.archivedSessionIds() : memory.impl?.archivedSessionIds?.()
  return { available: Array.isArray(ids), ids: ids ?? [] }
}

export function deletionHandlers(service) {
  const ctx = service.ctx
  return {
    available: async capability => deletionCapabilities(ctx)[capability] === true,
    nativeDelete: async resource => {
      const result = await ctx.get('workspaceRegistry').deleteSession(resource.id)
      if (result?.deleted !== true) throw new Error('原生会话删除未确认。')
    },
    memoryDelete: async resource => {
      const memory = ctx.get('memory')
      const scope = `session:${resource.id}`
      const archived = memoryArchivedSessions(memory)
      if (!archived.available || archived.ids.includes(resource.id)) throw new Error('归档会话的 Memory 枚举能力不确定，已停止。')
      const records = memory.listSync({ scope, includeSuperseded: true, includeExpired: true, limit: 100000 })
      if (records.length >= 100000) throw new Error('Memory 记录数超过安全枚举上限。')
      for (const record of records) {
        if (record.scope !== scope) throw new Error('Memory 返回了会话作用域之外的记录。')
        await memory.forget({ id: record.id, visibilityApproved: true })
      }
      memory.flushSync()
    },
    billionDelete: async resource => {
      const billion = ctx.get('billionContext') ?? ctx.get('billionContextStorage')
      await billion.deleteSession(resource.id)
    },
    storyDelete: async (resource, job) => {
      await service.purgeArchivedStory(job.storyId, job.confirmedTitle)
    },
    verify: async (resource, job) => {
      if (resource.kind === 'native-session') {
        const registry = ctx.get('workspaceRegistry')
        if (typeof registry.sessionKnown === 'function') return !(await registry.sessionKnown(resource.id))
        if (ctx.get('sessions')?.get?.(resource.id)) return false
        const persistence = ctx.get('sessionPersistence')
        if (typeof persistence?.locate !== 'function') return false
        const location = await persistence.locate(resource.id)
        if (location === null || location === undefined) throw new Error('宿主会话持久化工件无法核验，不能当成已删除。')
        return location.exists === false || location.found === false
      }
      if (resource.kind === 'memory-session-scope') {
        const memory = ctx.get('memory')
        return memory.listSync({ scope: `session:${resource.id}`, includeSuperseded: true, includeExpired: true, limit: 1 }).length === 0
      }
      if (resource.kind === 'billion-session') {
        const billion = ctx.get('billionContext') ?? ctx.get('billionContextStorage')
        return !(await billion.listSessionIds()).includes(resource.id)
      }
      if (resource.kind === 'sekai-story') {
        const dir = resolve(service.storyDir(resource.id))
        if (existsSync(dir)) return false
        if (relative(dirname(dir), dir).includes('..') || lstatSync(dirname(dir)).isSymbolicLink()) throw new Error('故事目录归属无法安全核验。')
        return service.listBindings().every(binding => binding.storyId !== resource.id) &&
          ![...(service.formerBindings?.values?.() ?? [])].includes(resource.id) &&
          !(service.pendingBindings?.has?.(resource.id)) &&
          !service.nativeForks?.list?.().some(record => record.parentStoryId === resource.id || record.childStoryId === resource.id)
      }
      return false
    },
  }
}
