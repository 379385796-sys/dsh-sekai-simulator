import { restoreOfficialFork, inspectOfficialFork } from './fork-restore.js'
import { sessionRecord } from './session-send-boundary.js'
import { isDeepStrictEqual } from 'node:util'

export function officialForkCandidates(service, child, parents = new Map()) {
  if (!child?.session?.isSeeded) return []
  const childEvents = child.events ?? child.live?.snapshotEvents?.()
  const count = child.inheritedEventCount ?? child.live?.inheritedEventCount
  if (!Array.isArray(childEvents) || !Number.isInteger(count)) return []
  const marker = childEvents[count]
  if (marker?.type !== 'session/end-seed' || marker.data?.inherited !== true) return []
  const candidates = []
  for (const binding of service.listBindings()) {
    if (binding.sessionId === child.session.id) continue
    const parent = parents.get(binding.sessionId)
    if (!parent) continue
    const events = parent.events ?? parent.live?.snapshotEvents?.()
    if (!Array.isArray(events)) continue
    if (isDeepStrictEqual(events.slice(0, count), childEvents.slice(0, count))) {
      candidates.push({ parentSessionId: binding.sessionId, childSessionId: child.session.id, parentStoryId: binding.storyId, atSeq: count - 1, inheritedEventCount: count, parentInheritedEventCount: parent.inheritedEventCount ?? parent.live?.inheritedEventCount ?? 0 })
    }
  }
  const lineage = new Map(candidates.map(candidate => [candidate.parentSessionId, candidate]))
  const isAncestor = (left, right) => lineage.has(left.parentSessionId) && lineage.get(left.parentSessionId).parentInheritedEventCount >= right.inheritedEventCount
  const nearest = candidates.filter(candidate => !candidates.some(other => other !== candidate && isAncestor(other, candidate)))
  return (nearest.length ? nearest : candidates.sort((a, b) => b.parentInheritedEventCount - a.parentInheritedEventCount).slice(0, 1)).map(({ parentInheritedEventCount, ...candidate }) => candidate)
}

export async function discoverOfficialFork(service, childSessionId) {
  const child = await sessionRecord(service.ctx, childSessionId)
  const binding = service.getBinding(childSessionId)
  const claim = typeof service.getNativeForkBinding === 'function'
    ? service.getNativeForkBinding(childSessionId)
    : service.nativeForks?.get?.(childSessionId)
  // B05：只有 binding 与 claim 都存在才算已认领；binding 已写而 registry 未落盘的崩溃窗口仍需可发现、可人工恢复。
  if (binding && (claim || binding.storyId !== `story-fork-${childSessionId}` || !child?.session?.isSeeded)) return { candidates: [], reason: 'already-bound' }
  if (!child?.session?.isSeeded) return { candidates: [], reason: 'not-seeded' }
  const childEvents = child.events ?? child.live?.snapshotEvents?.()
  const count = child.inheritedEventCount ?? child.live?.inheritedEventCount
  if (!Array.isArray(childEvents) || !Number.isInteger(count)) return { candidates: [], reason: 'missing-history' }
  if (childEvents[count]?.type !== 'session/end-seed' || childEvents[count]?.data?.inherited !== true) return { candidates: [], reason: 'marker-missing' }
  const parents = new Map()
  for (const binding of service.listBindings()) parents.set(binding.sessionId, await sessionRecord(service.ctx, binding.sessionId).catch(() => null))
  const candidates = officialForkCandidates(service, child, parents)
  return { candidates, reason: candidates.length === 1 ? null : candidates.length ? 'ambiguous-parent' : 'prefix-mismatch', checkedParents: parents.size, parents }
}

export async function adoptOfficialAutomatically(service, childSessionId) {
  const child = await sessionRecord(service.ctx, childSessionId)
  if (!child?.session?.isSeeded) return { status: 'not-candidate' }
  const binding = service.getBinding(childSessionId)
  const claim = typeof service.getNativeForkBinding === 'function'
    ? service.getNativeForkBinding(childSessionId)
    : service.nativeForks?.get?.(childSessionId)
  if (claim || (binding && binding.storyId !== `story-fork-${childSessionId}`)) return { status: 'not-candidate' }
  const discovered = await discoverOfficialFork(service, childSessionId)
  const { candidates, parents } = discovered
  if (candidates.length !== 1) return { status: candidates.length ? 'confirmation-required' : 'not-candidate', missing: ['unique-parent-story'], candidates, reason: discovered.reason }
  const candidate = candidates[0]
  const parent = parents.get(candidate.parentSessionId)
  const input = { ...candidate, parent, child }
  const inspected = inspectOfficialFork(service, input)
  const recovering = Boolean(binding)
  if (recovering) {
    if (inspected.status !== 'restored' || inspected.existing !== true || inspected.storyId !== binding.storyId) return { status: 'not-candidate', reason: 'binding-recovery-unprovable' }
  } else if (inspected.status !== 'ready') return inspected
  const adoptInput = { ...candidate, preparedAt: child.session.createdAt ?? Date.now() }
  let verified = null
  adoptInput.verify = async () => {
    const currentChild = await sessionRecord(service.ctx, candidate.childSessionId)
    const currentParent = await sessionRecord(service.ctx, candidate.parentSessionId)
    if (!currentChild || !currentParent) throw new Error('官方分支来源已不可核验。')
    // Automatic adoption mutates host state without an author prompt. It may only
    // proceed on the same fresh snapshot that is actually restored, never on the
    // discovery-time copy.
    const checked = inspectOfficialFork(service, { ...candidate, parent: currentParent, child: currentChild })
    if (recovering) {
      if (checked.status !== 'restored' || checked.existing !== true || checked.storyId !== inspected.storyId || checked.parentStoryId !== inspected.parentStoryId || checked.atSeq !== candidate.atSeq) throw new Error('官方分支恢复证据在自动认领前已变化。')
    } else if (checked.status !== 'ready') throw new Error('官方分支恢复证据在自动认领前已变化。')
    adoptInput.parentStoryId = checked.parentStoryId ?? checked.parentStory?.id
    adoptInput.inheritedEventCount = currentChild.inheritedEventCount ?? currentChild.live?.inheritedEventCount
    verified = { parent: currentParent, child: currentChild }
  }
  return service.nativeForks.adoptOfficial(adoptInput, () => {
    if (!verified) throw new Error('官方分支尚未完成最新宿主快照核验。')
    return restoreOfficialFork(service, { ...candidate, parent: verified.parent, child: verified.child })
  })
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
  // DSH dispatches these events with a carrier filter; global listeners are
  // required for the plugin's child scope to observe native Fork creation.
  ctx.on('session/created', session => attempt(session.id ?? session.header?.id), { global: true })
  ctx.on('agent/created', ({ agent }) => attempt(agent.id ?? agent.session?.id), { global: true })
}
