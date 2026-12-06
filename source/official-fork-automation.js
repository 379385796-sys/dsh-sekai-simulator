import { restoreOfficialFork, inspectOfficialFork } from './fork-restore.js'
import { sessionRecord } from './session-send-boundary.js'
import { isDeepStrictEqual } from 'node:util'

export function officialForkCandidates(service, child) {
  if (!child?.session?.isSeeded) return []
  const childEvents = child.events ?? child.live?.snapshotEvents?.()
  const count = child.inheritedEventCount ?? child.live?.inheritedEventCount
  if (!Array.isArray(childEvents) || !Number.isInteger(count)) return []
  const marker = childEvents[count]
  if (marker?.type !== 'session/end-seed' || marker.data?.inherited !== true) return []
  const candidates = []
  for (const binding of service.listBindings()) {
    if (binding.sessionId === child.session.id) continue
    const parent = service.__officialForkParents?.get(binding.sessionId)
    if (!parent) continue
    const events = parent.events ?? parent.live?.snapshotEvents?.()
    if (!Array.isArray(events)) continue
    if (isDeepStrictEqual(events.slice(0, count), childEvents.slice(0, count))) {
      candidates.push({ parentSessionId: binding.sessionId, childSessionId: child.session.id, parentStoryId: binding.storyId, atSeq: count - 1, inheritedEventCount: count })
    }
  }
  return candidates
}

export async function adoptOfficialAutomatically(service, childSessionId) {
  const child = await sessionRecord(service.ctx, childSessionId)
  if (!child?.session?.isSeeded || service.getBinding(childSessionId)) return { status: 'not-candidate' }
  const parents = new Map()
  for (const binding of service.listBindings()) parents.set(binding.sessionId, await sessionRecord(service.ctx, binding.sessionId).catch(() => null))
  const previous = service.__officialForkParents
  service.__officialForkParents = parents
  try {
    const candidates = officialForkCandidates(service, child)
    if (candidates.length !== 1) return { status: candidates.length ? 'confirmation-required' : 'not-candidate', missing: ['unique-parent-story'], candidates }
    const candidate = candidates[0]
    const parent = parents.get(candidate.parentSessionId)
    const input = { ...candidate, parent, child }
    const inspected = inspectOfficialFork(service, input)
    if (inspected.status !== 'ready') return inspected
    const result = await service.nativeForks.adoptOfficial({ ...candidate, preparedAt: child.session.createdAt ?? Date.now(), verify: async () => {
      const currentChild = await sessionRecord(service.ctx, candidate.childSessionId)
      const currentParent = await sessionRecord(service.ctx, candidate.parentSessionId)
      if (!currentChild || !currentParent) throw new Error('官方分支来源已不可核验。')
    } }, () => restoreOfficialFork(service, input))
    return result
  } finally {
    if (previous === undefined) delete service.__officialForkParents
    else service.__officialForkParents = previous
  }
}

export function installOfficialForkAutomation(ctx, service) {
  const seen = new Set()
  const attempt = async id => {
    if (seen.has(id)) return
    seen.add(id)
    try {
      const result = await adoptOfficialAutomatically(service, id)
      if (['confirmation-required', 'not-candidate'].includes(result.status)) seen.delete(id)
      if (result.status === 'restored') ctx.logger?.info?.('roleplay-lab 官方分支已自动恢复: %s', id)
    } catch (error) {
      seen.delete(id)
      ctx.logger?.warn?.('roleplay-lab 官方分支自动恢复未执行: %s', String(error?.message ?? error))
    }
  }
  ctx.on('session/created', session => attempt(session.id ?? session.header?.id))
  ctx.on('agent/created', ({ agent }) => attempt(agent.id ?? agent.session?.id))
}
