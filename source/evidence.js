/** Independent read-only provenance contract. No semantic judge or fact mutation. */
import { createHash } from 'node:crypto'
import { activeEvents, ledgerStatus, deriveKnowledge } from './store.js'
import { buildMemoryIndex } from './memory.js'

export const EVIDENCE_VERSION = 'roleplay-evidence/1'
export const digest = value => createHash('sha256').update(typeof value === 'string' ? value : canonical(value)).digest('hex')
function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}'
  return JSON.stringify(value) ?? 'null'
}
const clone = value => JSON.parse(JSON.stringify(value))
export function freeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) { Object.values(value).forEach(freeze); Object.freeze(value) }
  return value
}
export function messageText(message) {
  if (typeof message?.content === 'string') return message.content
  return (message?.content ?? []).filter(b => b.type === 'text').map(b => b.text ?? '').join('')
}
const messageOf = event => event.data?.message ?? event.data
const finiteSeq = value => Number.isInteger(value) && value >= 0

/**
 * 复用 EvidencePacket 的 author-input 来源条件，只返回 eventId -> 是否可信。
 * 供记忆索引在装配期使用；不生成 packet、不授予行动本身以作者权威。
 */
export function authorInputTrustFor({ events = [], nativeEvents = [], sessionId = null, visibleSeqs = null } = {}) {
  const trust = new Map()
  const id = String(sessionId ?? '')
  if (id === '') return trust
  // 无法确认边界内的可见 surface 时，不授予作者行动权威（同 EvidencePacket）。
  if (!Array.isArray(visibleSeqs)) return trust
  const visible = new Set(visibleSeqs)
  for (const event of events) {
    if (event.kind !== 'turn' || event.evidence?.sessionId !== id) continue
    const authorNative = nativeEvents.filter(item => item.type === 'user/message' && item.seq < Number(event.evidence?.messageSeq) && messageOf(item)?.source?.kind === 'user').at(-1)
    if (!authorNative) continue
    if (!visible.has(authorNative.seq)) continue
    const text = messageText(messageOf(authorNative))
    if (event.evidence?.authorChars !== text.length) continue
    if (!text.replace(/\r\n/g, '\n').trim().startsWith(event.authorScope ?? '')) continue
    // X1 / fail-closed：没有全文哈希时，前缀、长度与会话信息不足以证明来源；
    // 旧账本中的缺失哈希记录一律不授予作者行动权威，不改写历史。
    const expectedHash = event.evidence?.authorTextHash
    if (typeof expectedHash !== 'string' || expectedHash === '') continue
    if (expectedHash !== digest(text)) continue
    trust.set(event.id, true)
  }
  return trust
}

/** All cutoffs are explicit. A caller must preserve the input snapshot for replay.
 * nativeOrigin is a host adapter assertion, never inferred from a user/message label.
 * resources are the versions captured at assembly, not historical versions guessed now.
 */
export function buildEvidencePacket({ story, events = [], native = {}, boundary, resources = [], assembly = null, cards = [], semanticPasses = [] }) {
  if (!story?.id || !boundary?.sessionId || !finiteSeq(boundary.ledgerSeq) || !finiteSeq(boundary.nativeSeq) || !finiteSeq(boundary.turn)) throw new Error('Evidence requires explicit story/session/turn and nonnegative sequence boundaries')
  const scope = { storyId: story.id, branchId: story.id, parentStoryId: story.branchOf ?? null, branchPoint: story.branchPoint ?? null, sessionId: boundary.sessionId, turn: boundary.turn }
  const sources = [], claims = [], unavailable = [], conflicts = [], omitted = []
  const add = (kind, text, locator, extra = {}) => {
    const source = { id: `s${sources.length + 1}`, kind, text: String(text ?? ''), locator, revision: digest(String(text ?? '')), ...extra }
    sources.push(source); return source
  }
  const cite = source => ({ sourceId: source.id, start: 0, end: source.text.length, quote: source.text })
  const inScope = event => {
    if (!finiteSeq(event.seq) || event.seq > boundary.ledgerSeq) return false
    if (event.storyId && event.storyId !== story.id && !(story.branchOf && event.storyId === story.branchOf && event.seq <= story.branchPoint?.ledgerSeq)) return false
    if (event.evidence?.sessionId === scope.sessionId && Number(event.evidence.messageSeq) > boundary.nativeSeq) return false
    return true
  }
  const bounded = events.filter(inScope)
  const ids = new Set()
  let previousSeq = -1
  for (const event of bounded) {
    if (!event.id || ids.has(event.id) || event.seq <= previousSeq) throw new Error('Ambiguous ledger identity or sequence; evidence unavailable')
    ids.add(event.id); previousSeq = event.seq
  }
  const status = ledgerStatus(bounded), active = activeEvents(bounded)
  for (const event of events.filter(e => !inScope(e))) omitted.push({ kind: 'ledger-event', eventId: event.id, reason: 'outside-explicit-boundary-or-branch' })
  const nativeEligible = e => finiteSeq(e.seq) && e.seq <= boundary.nativeSeq && !(Number(e.data?.turn) > boundary.turn)
  const nativeEvents = (native.events ?? []).filter(nativeEligible)
  for (const event of (native.events ?? []).filter(e => !nativeEligible(e))) omitted.push({ kind: 'native-event', messageSeq: event.seq, reason: 'outside-native-sequence-or-turn' })
  const nativeSessionMatches = native.sessionId === scope.sessionId
  const hostNative = nativeSessionMatches && native.origin === 'host-session'
  const visible = native.surfaceAtSeq === boundary.nativeSeq && Array.isArray(native.visibleSeqs) ? new Set(native.visibleSeqs) : null
  if (!visible) unavailable.push({ reason: 'surface-at-boundary-unavailable', disposition: 'review' })
  const nativeSources = new Map()
  for (const event of nativeEvents) {
    if (!['user/message', 'assistant/message'].includes(event.type)) continue
    const message = messageOf(event), role = event.type === 'user/message' ? 'user' : 'assistant'
    const kind = role === 'user' && message?.source?.kind === 'user' ? 'author-input' : role === 'assistant' ? 'raw-prose' : 'runtime-or-plugin-input'
    const surfaceStatus = visible ? (visible.has(event.seq) ? 'visible' : 'superseded') : 'unavailable'
    const source = add(kind, messageText(message), { sessionId: native.sessionId ?? null, messageSeq: event.seq, messageId: message?.id ?? null, jsonPointer: event.data?.message ? '/data/message/content' : '/data/content' }, {
      origin: hostNative ? 'host-session' : 'unverified-import', completeness: 'full-text-blocks', role, messageSource: message?.source ?? null,
      validity: nativeSessionMatches ? 'in-boundary' : 'session-mismatch', surfaceStatus, authorInputTrusted: kind === 'author-input' && hostNative && surfaceStatus === 'visible',
      semanticAuthority: 'none',
    })
    nativeSources.set(event.seq, source)
  }
  if (!hostNative) unavailable.push({ reason: 'trusted-native-session-unavailable', disposition: 'review' })
  const authorEvents = nativeEvents.filter(event => event.type === 'user/message' && messageOf(event)?.source?.kind === 'user')
  const ledgerSources = new Map()
  const proseSources = new Map()
  for (const event of bounded) {
    const validity = status.get(event.id) ?? 'committed'
    const source = add('ledger-event', JSON.stringify(event), { storyId: event.storyId ?? story.id, eventId: event.id, ledgerSeq: event.seq, jsonPointer: '' }, { validity, authority: event.authority ?? 'unknown' })
    ledgerSources.set(event.id, source)
    const field = (text, pointer) => add('ledger-field', text, { eventId: event.id, ledgerSeq: event.seq, jsonPointer: pointer, parentSourceId: source.id }, { validity })
    for (const [i, fact] of (event.facts ?? []).entries()) {
      if (typeof fact.proposition !== 'string') continue
      const factSource = field(fact.proposition, `/facts/${i}/proposition`)
      const authorEstablished = event.authority === 'author' && ['author-edit', 'author-confirm'].includes(event.derivation)
      claims.push({ kind: authorEstablished ? 'author-established-fact' : 'structured-claim', eventId: event.id, validity, effective: validity === 'committed', semanticAuthority: authorEstablished && validity === 'committed' ? 'author' : 'unverified', text: fact.proposition, citation: cite(factSource) })
    }
    if (event.kind !== 'turn') continue
    const scopeSource = field(event.authorScope ?? '', '/authorScope')
    const messageSeq = Number(event.evidence?.messageSeq)
    const authorNative = authorEvents.findLast(e => e.seq < messageSeq)
    // Cross-session/branch history must never borrow this session's nearby user input.
    const nativeAuthorSource = event.evidence?.sessionId === scope.sessionId && authorNative ? nativeSources.get(authorNative.seq) : null
    const expectedAuthorHash = event.evidence?.authorTextHash
    const recovered = nativeAuthorSource && event.evidence?.authorChars === nativeAuthorSource.text.length && nativeAuthorSource.text.replace(/\r\n/g, '\n').trim().startsWith(event.authorScope ?? '') && typeof expectedAuthorHash === 'string' && expectedAuthorHash !== '' && expectedAuthorHash === nativeAuthorSource.revision ? nativeAuthorSource : null
    if (!recovered?.authorInputTrusted) unavailable.push({ eventId: event.id, reason: 'full-author-input-unavailable', disposition: 'review', preview: cite(scopeSource), recordedChars: event.evidence?.authorChars ?? null })
    claims.push({ kind: 'author-input-evidence', eventId: event.id, validity, semanticAuthority: 'none', fullInput: recovered?.authorInputTrusted ? cite(recovered) : null, preview: cite(scopeSource), bindingBasis: recovered?.authorInputTrusted ? 'session-sequence-prefix-length-sha256' : 'unavailable', disposition: recovered?.authorInputTrusted ? 'available-input-not-action' : 'review' })
    const prose = field(event.evidence?.quote ?? '', '/evidence/quote')
    proseSources.set(event.id, prose)
    const nativeProse = event.evidence?.sessionId === scope.sessionId ? nativeSources.get(event.evidence?.messageSeq) : null
    if (nativeProse?.surfaceStatus === 'superseded' && validity === 'committed') conflicts.push({ eventId: event.id, reason: 'ledger-source-outside-native-surface', disposition: 'review', citations: [cite(prose), cite(nativeProse)] })
    if (nativeProse && nativeProse.revision !== event.evidence?.textHash) conflicts.push({ eventId: event.id, reason: 'native-prose-hash-mismatch', citations: [cite(prose), cite(nativeProse)] })
    claims.push({ kind: 'raw-prose-evidence', eventId: event.id, validity, semanticAuthority: 'none', citation: cite(prose), fullText: nativeProse?.kind === 'raw-prose' && nativeProse.revision === event.evidence?.textHash ? cite(nativeProse) : null, completeness: event.evidence?.textChars === prose.text.length ? 'full' : 'excerpt' })
  }
  const knowledge = deriveKnowledge(bounded, { cards, storyId: story.id, lastSeq: boundary.ledgerSeq, semanticPasses })
  // A/B sentence classification remains a heuristic. Never certify its NPC split as fact.
  // 没有显式玩家身份时，卡名动作只能作为“行动者未确认”候选；它同样不是已确认 NPC 行动。
  const indexed = buildMemoryIndex({ events: active, knowledge, cast: cards, authorAliases: story.authorControl?.aliases ?? [] })
  const npcCandidates = indexed.docs.filter(d => (d.subjectKind === 'npc' && d.source === 'prose') || d.recallClass === 'control-unconfirmed').map(d => {
    const source = proseSources.get(d.evidenceId)
    return { eventId: d.evidenceId, text: d.text, semanticAuthority: 'none', disposition: 'review', basis: d.recallClass === 'control-unconfirmed' ? 'control-unconfirmed-heuristic' : 'AB-heuristic-not-semantic-validation', citations: source ? [cite(source)] : [] }
  })
  const cognition = [...knowledge.perceptions.map(p => ({ ...p, kind: p.via })), ...knowledge.beliefs.map(b => ({ ...b, kind: b.source === 'inferred' ? 'inferred-belief' : 'subjective-belief' }))].map(entry => {
    const ids = entry.eventIds ?? [entry.eventId]
    return { ...entry, semanticAuthority: 'character-perspective', citations: ids.flatMap(id => {
      const eventSource = ledgerSources.get(id)
      return eventSource ? [cite(eventSource)] : []
    }) }
  })
  const resourceViews = resources.map(r => {
    const source = add('resource', r.text, { resourceId: r.id, ...r.locator }, { version: r.version ?? null, capturedAtBoundary: r.capturedAtBoundary === true, semanticAuthority: 'reference-not-ledger' })
    return { id: r.id, revision: source.revision, version: r.version ?? null, citation: cite(source), temporalStatus: r.capturedAtBoundary === true ? 'captured-at-boundary' : 'historical-version-unavailable' }
  })
  const display = { status: assembly ? 'assembled-not-observed' : 'unavailable', frames: [], excluded: [], retrieval: assembly?.memoryView ?? null }
  if (assembly) {
    for (const name of ['cognition', 'memory']) {
      const source = add('assembled-frame', assembly[name] ?? '', { frame: name, turn: scope.turn }, { semanticAuthority: 'none' })
      display.frames.push({ name, citation: cite(source), chars: source.text.length, preparedEntries: name === 'cognition' ? assembly.cognitionView?.displayed ?? [] : assembly.memoryView?.hits ?? [], observedEntries: [] })
    }
    display.excluded = [...(assembly.cognitionView?.excluded ?? []).map(e => ({ frame: 'cognition', ...e })), ...(assembly.memoryView?.excluded ?? []).map(e => ({ frame: 'memory', ...e }))]
    display.preparedCoverage = { deduplicableFactIds: assembly.cognitionView?.deduplicableFactIds ?? [], displayedBeliefKeys: assembly.cognitionView?.displayedBeliefKeys ?? [] }
    display.observedCoverage = { deduplicableFactIds: [], displayedBeliefKeys: [] }
    display.budget = { cognition: assembly.cognitionView?.budgetChars ?? null, memory: assembly.memoryView?.budgetChars ?? null, combined: assembly.meta?.cognitionMemoryBudget ?? null, renderedChars: (assembly.cognition ?? '').length + (assembly.memory ?? '').length + (assembly.cognition && assembly.memory ? 2 : 0) }
    for (const frame of display.frames) {
      frame.preparedEntries = frame.preparedEntries.map(entry => {
        const ids = entry.eventId || entry.evidenceId ? [entry.eventId ?? entry.evidenceId] : knowledge.facts.find(f => f.id === entry.factId)?.evidence.eventIds ?? []
        const sourceCitations = ids.flatMap(id => {
          const source = ledgerSources.get(id)
          return source ? [cite(source)] : []
        })
        return { ...entry, semanticAuthority: frame.name === 'cognition' ? 'character-perspective' : 'rendered-context-not-authority', sourceCitations, sourceStatus: sourceCitations.length ? 'resolved-event-source-not-semantic-proof' : 'unavailable' }
      })
      frame.preparedEntries = frame.preparedEntries.filter(entry => {
        const renderedEntry = frame.name === 'cognition' ? entry.line : String(entry.text ?? '').trim()
        const matches = typeof renderedEntry === 'string' && renderedEntry !== '' && frame.citation.quote.includes(renderedEntry)
        if (!matches) display.excluded.push({ frame: frame.name, id: entry.id, reason: 'entry-not-in-rendered-frame' })
        return matches
      })
      const budget = display.budget[frame.name]
      if (budget !== null && frame.chars > budget) unavailable.push({ reason: 'rendered-budget-mismatch', frame: frame.name, disposition: 'review' })
    }
    const shown = display.frames.find(f => f.name === 'cognition').preparedEntries
    display.preparedCoverage.deduplicableFactIds = display.preparedCoverage.deduplicableFactIds.filter(id => {
      const entries = (assembly.cognitionView?.displayed ?? []).filter(e => e.factId === id)
      return entries.length > 0 && entries.every(e => shown.some(s => s.id === e.id))
    })
    display.preparedCoverage.displayedBeliefKeys = display.preparedCoverage.displayedBeliefKeys.filter(key => shown.some(e => e.beliefKey === key))
    if (display.budget.combined !== null && display.budget.renderedChars > display.budget.combined) unavailable.push({ reason: 'combined-rendered-budget-mismatch', disposition: 'review' })
  }
  display.memoryInventory = indexed.docs.map(doc => ({ id: doc.id, eventId: doc.evidenceId, retrievalAuthority: doc.authority, semanticAuthority: 'none-use-claims-and-source-validity', presentation: display.frames.find(f => f.name === 'memory')?.preparedEntries.some(h => h.id === doc.id) ? 'prepared-in-frame-not-yet-observed' : 'not-displayed', exclusion: display.excluded.find(e => e.id === doc.id || e.ids?.includes(doc.id))?.reason ?? 'not-recalled-or-outside-selection' }))
  const packet = { contract: EVIDENCE_VERSION, scope, boundary: clone(boundary), revisions: { configuration: digest({ story, cards }), ledger: digest(bounded), native: digest(nativeEvents), resources: digest(resourceViews), knowledge: digest(knowledge), derivation: 'AB-knowledge-2/evidence-1' }, sources, claims, cognition, knowledgeBoundaries: knowledge.facts.map(f => ({ factId: f.id, secretFrom: f.secretFrom, knownBy: f.knownBy, eventIds: f.evidence.eventIds })), npcCurrentActions: { confirmed: [], candidates: npcCandidates, limitation: 'No semantic validator; legal current NPC actions are not blocked, candidates are not certified.' }, invalidation: { retractions: bounded.filter(e => e.kind === 'retract').map(e => ({ eventId: e.id, target: e.supersedes })), conflicts: [...knowledge.conflicts, ...conflicts], quarantined: indexed.quarantined }, resources: resourceViews, display, omitted, unavailable }
  packet.learning = {version:'ctv3-local/1',sourceContract:'ctv2-directed/1',diagnostics:knowledge.learningDiagnostics??[],authority:'character-hearing-only-not-belief-or-world',automaticAuthorFacts:false}
  packet.revisions.derivation='knowledge-4/ctv3-local-1/evidence-1'
  packet.id = digest(packet)
  return freeze(clone(packet))
}

/** Observation only. Does not replace messages, call a model or authorize anything. */
export function observeEvidencePacket(packet, { sessionId, messages, origin = 'unverified-import', lifecycle = null }) {
  if (sessionId !== packet.scope.sessionId) throw new Error('Observation session mismatch')
  const observed = clone(packet)
  observed.sources = observed.sources.filter(source => source.kind !== 'observed-runtime-message')
  const ownedIndex = messages.findLastIndex(message => message.source?.kind === 'roleplay-lab/context' && message.source?.version === 1 && message.source.sessionId === sessionId && message.source.storyId === packet.scope.storyId && (!lifecycle?.desiredRevision || message.source.revision === lifecycle.desiredRevision) && message.source.textHash === digest(messageText(message)))
  const latestRuntimeIndex = ownedIndex >= 0 ? ownedIndex : lifecycle?.enabled ? -1 : messages.findLastIndex(message => message.source?.kind === 'runtime-context')
  observed.contextLifecycle = { ...clone(lifecycle ?? {}), actualOwnedMessageIds: messages.filter(m => m.source?.kind === 'roleplay-lab/context').map(m => m.id), legacyRuntimeMessages: messages.filter(m => m.source?.kind === 'runtime-context').map(m => ({ id: m.id, disposition: 'unmanaged-shared-or-legacy' })) }
  if (lifecycle?.enabled && lifecycle.desiredRevision && ownedIndex < 0) observed.unavailable.push({ reason: 'owned-context-not-observed', disposition: 'review' })
  observed.parentPacketId = packet.parentPacketId ?? packet.id
  observed.display.status = origin === 'host-llm-request' ? 'observed-request' : 'imported-request'
  observed.display.requestRevision = digest(messages)
  const requestSources = new Map()
  messages.forEach((message, i) => {
    if (!['runtime-context', 'roleplay-lab/context'].includes(message.source?.kind)) return
    const text = messageText(message), source = { id: `request-${observed.sources.length}`, kind: 'observed-runtime-message', text, revision: digest(text), locator: { requestRevision: observed.display.requestRevision, messageIndex: i }, semanticAuthority: 'none', origin }
    observed.sources.push(source); requestSources.set(i, source)
  })
  observed.display.frames = observed.display.frames.map(frame => {
    const quote = frame.citation.quote
    const matches = quote ? messages.flatMap((message, i) => {
      // Do not treat user quotations or old assistant prose as injected memory.
      if (i !== latestRuntimeIndex) return []
      const text = messageText(message), start = text.lastIndexOf(quote)
      return start < 0 ? [] : [{ messageIndex: i, start, end: start + quote.length, messageRevision: digest(text), citation: { sourceId: requestSources.get(i).id, start, end: start + quote.length, quote } }]
    }) : []
    return { ...frame, observation: quote === '' ? 'empty' : matches.length ? 'present-exactly' : 'not-observed', matches, observedEntries: matches.length ? frame.preparedEntries : [] }
  })
  if (observed.display.frames.find(f => f.name === 'cognition')?.observation === 'present-exactly') observed.display.observedCoverage = clone(observed.display.preparedCoverage)
  if (observed.display.budget) observed.display.budget.observedRenderedChars = observed.display.frames.filter(f => f.observation === 'present-exactly').reduce((sum, f) => sum + f.chars, 0) + (observed.display.frames.length === 2 && observed.display.frames.every(f => f.observation === 'present-exactly') ? 2 : 0)
  const { id: previousId, ...content } = observed
  observed.id = digest(content)
  return freeze(observed)
}

export function verifyPacketCitations(packet) {
  const errors = [], byId = new Map(packet.sources.map(s => [s.id, s]))
  for (const source of packet.sources) {
    if (source.revision !== digest(source.text)) errors.push({ sourceId: source.id, reason: 'revision-mismatch' })
    if (source.locator.parentSourceId) {
      try {
        const parent = JSON.parse(byId.get(source.locator.parentSourceId).text)
        const value = source.locator.jsonPointer.split('/').slice(1).reduce((v, k) => v[k.replace(/~1/g, '/').replace(/~0/g, '~')], parent)
        if (String(value ?? '') !== source.text) errors.push({ sourceId: source.id, reason: 'json-pointer-mismatch' })
      } catch { errors.push({ sourceId: source.id, reason: 'unresolved-parent' }) }
    }
  }
  function visit(value) {
    if (!value || typeof value !== 'object') return
    if (typeof value.sourceId === 'string' && 'quote' in value) {
      const source = byId.get(value.sourceId)
      if (!source || !Number.isInteger(value.start) || !Number.isInteger(value.end) || value.start < 0 || value.end < value.start || value.end > source.text.length || source.text.slice(value.start, value.end) !== value.quote) errors.push(value)
    }
    Object.values(value).forEach(visit)
  }
  visit(packet); return errors
}
