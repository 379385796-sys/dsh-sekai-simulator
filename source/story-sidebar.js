import { ancestorsOf, deriveCalendar, PHASE_LABEL, resolvePlace, temporalConditionsRemainActive } from './world.js'

export function savedWorldSummary(loaded, scene, events) {
  const { world, status } = loaded
  const { time, places } = world
  const match = resolvePlace(scene.location, places)
  const place = places.find(item => item.id === match.placeId)
  const lineage = place ? [place, ...ancestorsOf(place.id, places)] : []
  return {
    status,
    version: status === 'ok' ? world.version : 0,
    time,
    weekday: time.mode === 'dated' ? deriveCalendar(time.date)?.weekdayLabel ?? null : null,
    phaseLabel: PHASE_LABEL[time.phase] ?? null,
    temporalAnchorActive: status === 'ok' ? temporalConditionsRemainActive({ world, events }) : null,
    city: lineage.find(item => item.kind === 'city')?.name ?? null,
    area: lineage.find(item => item.kind === 'area')?.name ?? null,
    place: place?.name ?? null,
    ambiguousPlace: match.ambiguous,
  }
}

export function observedSidebarSummary(packet, assembly, sessionId, storyId) {
  if (packet?.scope?.sessionId !== sessionId || packet.scope.storyId !== storyId ||
      packet.display?.status !== 'observed-request' || assembly?.meta?.storyId !== storyId) return null
  const messages = packet.sources
    .filter(source => source.kind === 'observed-runtime-message')
    .map(source => source.text)
  const includes = block => typeof block === 'string' && block !== '' && messages.some(text => text.includes(block))
  const worldObserved = includes(assembly.worldContext)
  return {
    turn: packet.scope.turn,
    sceneVersion: includes(assembly.scene) ? assembly.meta.sceneVersion : null,
    worldVersion: worldObserved ? assembly.meta.worldVersion : null,
    timeConditionsActive: worldObserved ? assembly.meta.worldTime?.conditionsActive ?? null : null,
  }
}
