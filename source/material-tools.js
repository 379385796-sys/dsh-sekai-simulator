import { defineTool } from '@deepseek-ai/dsh-tools'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { materialCardId } from './opening-materials.js'
import { readLedger as readLedgerForMaterial } from './store.js'
import { scopeOf } from '@deepseek-ai/dsh-scope'

const sha256 = text => createHash('sha256').update(text).digest('hex')
// Tool output must be lossless JSON: undefined properties and array holes are
// rejected by the host pipeline before the model ever sees the result.
const lossless = value => {
  if (Array.isArray(value)) return value.map(item => item === undefined ? null : lossless(item))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) if (item !== undefined) out[key] = lossless(item)
    return out
  }
  return value
}
const text = value => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }]
const receiptFile = (dir, storyId) => join(dir, 'stories', storyId, 'material-receipts.json')
const installedToolScopes = new WeakMap()
const installedToolAgents = new WeakMap()
const installedToolContexts = new WeakMap()
const MATERIAL_SEARCH_KINDS = new Set(['character', 'body', 'supplement', 'world', 'time'])
const MATERIAL_SEARCH_CACHE_LIMIT = 64
const STORY_WRITE_BLOCK_CODES = new Set(['E_STORY_ARCHIVED', 'E_STORY_PURGING'])
const storyWriteBlocked = error => STORY_WRITE_BLOCK_CODES.has(error?.code)

const materialQueryText = value => String(value ?? '').normalize('NFKC').replace(/\s+/gu, ' ').trim().toLowerCase()
const materialQueryTerms = value => [...new Set(materialQueryText(value).split(' ').filter(Boolean))].sort()

export const MATERIAL_STORE_UNREADABLE = 'E_MATERIAL_STORE_UNREADABLE'

/** 资料证据文件：只有 ENOENT 是合法的"尚无记录"，其他错误必须显式失败并保留原件。 */
function readArrayFile(file, key) {
  let text
  try { text = readFileSync(file, 'utf8') } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw unreadableStore(file, error)
  }
  let value
  try { value = JSON.parse(text) } catch (error) { throw unreadableStore(file, error) }
  if (!Array.isArray(value?.[key])) throw unreadableStore(file, new Error(`缺少有效的 ${key} 数组`))
  return value[key]
}
function unreadableStore(file, error) {
  const failure = new Error(`资料证据文件无法读取，已拒绝覆盖并保留原件：${file}（${error?.message ?? error}）`)
  failure.code = MATERIAL_STORE_UNREADABLE
  return failure
}

export function readReceipts(dir, storyId) {
  return readArrayFile(receiptFile(dir, storyId), 'receipts')
}

export function appendReceipt(dir, storyId, receipt) {
  const file = receiptFile(dir, storyId)
  mkdirSync(join(file, '..'), { recursive: true })
  const current = readReceipts(dir, storyId)
  const existing = current.find(item => item.documentId === receipt.documentId && item.sha256 === receipt.sha256 && item.adopted === true)
  if (existing && receipt.adopted === true) receipt = { ...receipt, evidence: existing.evidence ?? receipt.evidence, at: existing.at ?? receipt.at }
  const receipts = current.filter(item => !(item.documentId === receipt.documentId && item.sha256 === receipt.sha256))
  receipts.push(receipt)
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, JSON.stringify({ schema: 'sekai-material-receipts/1', receipts }, null, 2) + '\n')
  renameSync(temp, file)
  return receipt
}

export function materialProjection(receipts = [], { coreCardIds = [], nativeSession = null, turn = null } = {}) {
  const core = new Set(coreCardIds)
  const seen = new Set()
  const current = nativeHistoryMaterials(nativeSession, turn, receipts)
  const kept = []
  let omitted = 0
  for (const receipt of receipts) {
    if (!receipt || typeof receipt.text !== 'string' || !receipt.text.trim()) continue
    if (receipt.adopted === true || core.has(materialCardId(receipt.sha256))) continue
    if (receipt.associatedCharacterId && ['body', 'supplement'].includes(receipt.kind)) continue
    if (current.has(`${receipt.documentId}:${receipt.sha256}`)) continue
    const key = `${receipt.documentId}:${receipt.sha256}`
    if (seen.has(key)) continue
    seen.add(key)
    kept.push({ ...receipt, presentation: 'historical-reference' })
  }
  const visible = kept.slice(-4)
  omitted = kept.length - visible.length
  let chars = visible.reduce((sum, item) => sum + item.text.length, 0)
  while (visible.length > 1 && chars > 48000) { visible.shift(); omitted += 1; chars = visible.reduce((sum, item) => sum + item.text.length, 0) }
  const text = visible.length ? `【动态外置资料｜外部参考，不是作者确认事实】\n${omitted ? `另有 ${omitted} 份旧参考资料未在本帧展开，可按需通过 sekai_material_search/read 重新取得。\n` : ''}${visible.map(item => `【资料：${item.name}｜sha256:${item.sha256}】\n${item.text}`).join('\n\n')}` : ''
  return {
    hash: sha256(JSON.stringify(visible.map(item => [item.documentId, item.sha256]))),
    text,
    documents: visible.map(item => ({ documentId: item.documentId, sha256: item.sha256, kind: item.kind, name: item.name, presentation: item.presentation })),
  }
}

export function nativeHistoryMaterials(nativeSession, turn = null, expectedReceipts = []) {
  const ids = new Set()
  if (!nativeSession) return ids
  const expected = new Map(expectedReceipts.filter(item => typeof item?.text === 'string' && item.text.length > 0).map(item => [`${item.documentId}:${item.sha256}`, item.text]))
  if (!expected.size) return ids
  try {
    if (typeof nativeSession.deriveMessages !== 'function') return ids
    const messages = nativeSession.deriveMessages()
    if (!Array.isArray(messages)) return ids
    for (const message of messages) {
      if (message?.role !== 'tool') continue
      const payload = typeof message.content === 'string' ? message.content : Array.isArray(message.content) ? message.content.map(block => typeof block?.text === 'string' ? block.text : '').join('\n') : ''
      for (const [id, body] of expected) {
        let result
        try { result = JSON.parse(payload) } catch { continue }
        if (`${result?.documentId}:${result?.sha256}` === id && result.text === body) ids.add(id)
      }
    }
  } catch { /* absent, invalid or mismatched text never proves outbound presence */ }
  return ids
}

export function adoptionWitness(nativeSession) {
  try {
    const events = nativeSession?.snapshotEvents?.() ?? []
    const previousMessageSeq = events.filter(event => event.type === 'assistant/message').at(-1)?.seq ?? null
    const lastSeq = events.at(-1)?.seq ?? null
    return Number.isInteger(lastSeq) ? { previousMessageSeq, lastSeq } : null
  } catch { return null }
}

export function adoptMaterialCharacter(service, storyId, documentId, { confirm = false, nativeSession = null, source = 'manual-confirmation', result: providedResult = null } = {}) {
  if (!confirm && source === 'manual-confirmation') throw new Error('将外部角色资料正式加入故事需要明确确认。')
  const result = providedResult ?? service.materialLibrary.read(documentId)
  if (result.document.kind !== 'character') throw new Error('只有角色卡可通过此操作加入故事。')
  const story = service.storyMeta(storyId)
  if (!story) throw new Error('故事不存在。')
  const witness = adoptionWitness(nativeSession)
  if (readLedgerForMaterial(service.storyDir(storyId)).lastSeq > 0 && !witness) throw new Error('运行中采纳需要可核验的原生子会话切点，请等待当前回合结束。')
  const adoptedAt = Date.now()
  const receipt = {
    documentId, name: result.document.name, kind: 'character', sha256: result.document.sha256,
    relativePath: result.document.relativePath, text: result.text, storyId, sessionId: nativeSession?.id ?? null,
    at: adoptedAt, adopted: true, source, authority: 'external-reference-not-author-fact',
    evidence: witness ? { ...witness, adoptedAt } : { adoptedAt },
  }
  const previous = readReceipts(service.dataDir, storyId).find(item => item.documentId === documentId && item.sha256 === result.document.sha256 && item.adopted === true)
  if (previous?.evidence) receipt.evidence = previous.evidence
  const receipts = [...readReceipts(service.dataDir, storyId).filter(item => !(item.documentId === documentId && item.sha256 === result.document.sha256)), receipt]
  const existingDynamicCards = readDynamicCards(service.dataDir, storyId)
  // A re-adopted character keeps its live identity. The card id is the
  // ledger/state/knowledge/residency/channel join key, not a content version;
  // the current bytes are represented by sha256 and the adoption receipt.
  // Otherwise every edit would silently start a new person with no history.
  let opening = null
  try { opening = service.storyMaterials(story) } catch { opening = null }
  const openingFiles = Array.isArray(opening?.files) ? opening.files : []
  const liveCardIds = new Set([
    ...(story.cardIds ?? []),
    ...(story.cardId ? [story.cardId] : []),
    ...(story.viewpointCardId ? [story.viewpointCardId] : []),
    ...(story.playerCardId ? [story.playerCardId] : []),
  ])
  const preferredIds = [story.cardId, story.viewpointCardId, story.playerCardId].filter(Boolean)
  const pickLiveId = ids => preferredIds.map(id => ids.find(item => item === id)).find(Boolean)
    ?? ids.find(id => (story.cardIds ?? []).includes(id))
    ?? ids[0]
  const priorDynamic = existingDynamicCards
    .filter(card => card.documentId === documentId && liveCardIds.has(card.id))
  const priorDynamicId = pickLiveId(priorDynamic.map(card => card.id))
  const openingIds = openingFiles
    .filter(file => file.kind === 'character' && file.name === result.document.name && liveCardIds.has(materialCardId(file.sha256)))
    .map(file => materialCardId(file.sha256))
  const openingId = pickLiveId(openingIds)
  const cardId = priorDynamicId ?? openingId ?? materialCardId(result.document.sha256)
  // Same document at a new version replaces its earlier dynamic card, not only
  // a same-hash card. The identity chosen above is retained rather than retired.
  const retiredCardIds = new Set(existingDynamicCards
    .filter(card => card.documentId === documentId && card.id !== cardId)
    .map(card => card.id))
  // Opening snapshots are immutable. An older adopted version sealed there is
  // retired by removing its id from the live story binding; the snapshot keeps
  // its bytes as evidence of what the story opened with.
  for (const file of openingFiles) {
    if (file.kind === 'character' && file.name === result.document.name && file.sha256 !== result.document.sha256) {
      const openingCardId = materialCardId(file.sha256)
      if (openingCardId !== cardId) retiredCardIds.add(openingCardId)
    }
  }
  const cardIds = [...new Set([...(story.cardIds ?? []), cardId])].filter(id => !retiredCardIds.has(id))
  const dynamicCards = existingDynamicCards.filter(card => card.id !== cardId && !retiredCardIds.has(card.id))
  dynamicCards.push({ id: cardId, documentId, sha256: result.document.sha256, name: result.document.name, raw: result.text, source: result.document.relativePath, adoptedAt: previous?.at ?? adoptedAt, evidence: receipt.evidence })
  const patch = { cardIds, cardId: story.cardId && retiredCardIds.has(story.cardId) ? cardId : (story.cardId ?? cardId), materialAdoptionVersion: (story.materialAdoptionVersion ?? 0) + 1 }
  if (story.viewpointCardId && retiredCardIds.has(story.viewpointCardId)) patch.viewpointCardId = cardId
  if (story.playerCardId && retiredCardIds.has(story.playerCardId)) patch.playerCardId = cardId
  return { cardId, cardIds, dynamicCards, receipt, receipts, storyPatch: patch }
}

function materialAdoptionIsClean(service, storyId, prepared) {
  const current = service.storyMeta(storyId)
  if (!current || current.materialAdoptionVersion !== prepared.storyPatch.materialAdoptionVersion - 1 || !current.cardIds?.includes(prepared.cardId)) return false
  const currentDynamicCards = readDynamicCards(service.dataDir, storyId)
  const sameIds = (left, right) => {
    const a = new Set((left ?? []).map(String))
    const b = new Set((right ?? []).map(String))
    return a.size === b.size && [...a].every(id => b.has(id))
  }
  const sameCardContent = (left, right) => left.every(card => {
    const other = right.find(item => item.id === card.id)
    return other && other.documentId === card.documentId && other.sha256 === card.sha256 && other.raw === card.raw
  })
  // A duplicate adoption is only a no-op when the live bindings are already
  // clean. Stories polluted by the old replacement path keep the retired id;
  // re-adopting the same version must repair that state instead of returning
  // early and leaving both versions live. Stable identity means the id alone
  // no longer proves the card bytes are current, so compare the actual version.
  return (current.cardIds?.length ?? 0) === prepared.cardIds.length
    && sameIds(current.cardIds, prepared.cardIds)
    && currentDynamicCards.length === prepared.dynamicCards.length
    && sameIds(currentDynamicCards.map(card => card.id), prepared.dynamicCards.map(card => card.id))
    && sameCardContent(currentDynamicCards, prepared.dynamicCards)
    && current.cardId === prepared.storyPatch.cardId
    && (!Object.hasOwn(prepared.storyPatch, 'viewpointCardId') || current.viewpointCardId === prepared.storyPatch.viewpointCardId)
    && (!Object.hasOwn(prepared.storyPatch, 'playerCardId') || current.playerCardId === prepared.storyPatch.playerCardId)
}

export function persistMaterialAdoption(service, storyId, prepared) {
  if (typeof service.requireActiveStory === 'function') service.requireActiveStory(storyId)
  const current = service.storyMeta(storyId)
  if (!current) throw new Error('故事已归档或不存在。')
  if (materialAdoptionIsClean(service, storyId, prepared)) {
    return { cardId: prepared.cardId, cardIds: prepared.cardIds, receipt: prepared.receipt, deduped: true }
  }
  if ((current.materialAdoptionVersion ?? 0) !== (prepared.storyPatch.materialAdoptionVersion - 1)) throw new Error('角色资料集合已变化，请重新确认。')
  writeReceipts(service.dataDir, storyId, prepared.receipts)
  writeDynamicCards(service.dataDir, storyId, prepared.dynamicCards)
  service.writeStoryMeta(storyId, prepared.storyPatch)
  service.openingCardsByStory = new WeakMap()
  service.memoryCache.delete(storyId)
  return { cardId: prepared.cardId, cardIds: prepared.cardIds, receipt: prepared.receipt }
}

export function writeReceipts(dir, storyId, receipts) {
  const file = receiptFile(dir, storyId)
  mkdirSync(join(file, '..'), { recursive: true })
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, JSON.stringify({ schema: 'sekai-material-receipts/1', receipts }, null, 2) + '\n')
  renameSync(temp, file)
}

export function readDynamicCards(dir, storyId) {
  return readArrayFile(join(dir, 'stories', storyId, 'dynamic-cards.json'), 'cards')
}

export function writeDynamicCards(dir, storyId, cards) {
  const file = join(dir, 'stories', storyId, 'dynamic-cards.json')
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, JSON.stringify({ schema: 'sekai-dynamic-cards/1', cards }, null, 2) + '\n')
  renameSync(temp, file)
}

export function authorMaterialIntent(parts) {
  const text = [parts?.evidenceInputs?.materialDirectives, parts?.worldContext, parts?.nativeAuthorText].filter(Boolean).join('\n')
  if (!/(资料|角色卡|身体卡|按需读取|读取.*(?:卡|资料)|material)/iu.test(text)) return null
  return '【资料调用边界】作者保留完整原话。作者在本轮用自然语言写明“读取某人的角色卡/身体卡”时，必须先调用 sekai_material_search/read 取得正文（先检索、再读取），然后于同一轮继续推演；不得以“已在上下文中”为由跳过，也不得把资料读取要求写成剧情事实。外部文件是参考版本，不是人物已出场、对白、关系或作者确认事实。作者未指定固定命令，读取要求属于资料操作，不改变剧情。'
}

export function installMaterialTools(ctx, service, turnContext = {}) {
  if (!ctx.tools?.register) return { available: false, reason: 'tool-registry-unavailable' }
  const scope = scopeOf(ctx)
  const agentKey = turnContext.nativeSession
  const agentRef = scope !== undefined
    ? scope
    : turnContext.agent ?? (agentKey ? { id: agentKey.id, session: agentKey } : undefined)
  const isScoped = scope !== undefined
  const owner = isScoped ? scope : agentKey ?? ctx
  const entriesByOwner = isScoped ? installedToolScopes : agentKey ? installedToolAgents : installedToolContexts
  let installed = entriesByOwner.get(owner)
  const firstInstall = !installed
  if (!installed) {
    installed = new Map()
    entriesByOwner.set(owner, installed)
  }
  let changed = false
  // rc.4 removed `register(definition, { when })`: the calling scope decides
  // visibility. Install runs on `agent.ctx`, so only that Agent's scope owns
  // these tools. Re-evaluate the former per-Agent conditions on every install
  // (claimed, pre-step, restore) and add or remove only the affected tools.
  // ToolStep.capture keeps the exact registered definition objects and the
  // host rejects calls after a same-name replacement with UNKNOWN_TOOL, so an
  // eligible entry is never replaced merely because turn or step advanced.
  const registerWithWhen = (definition, { when }) => {
    let eligible = false
    try { eligible = Boolean(agentRef && when({ agent: agentRef })) } catch { eligible = false }
    const current = installed.get(definition.name)
    if (eligible && !current) {
      installed.set(definition.name, { disposer: ctx.tools.register(definition) })
      changed = true
    } else if (!eligible && current) {
      try { current.disposer() } catch { /* the host may already have disposed this Agent scope */ }
      installed.delete(definition.name)
      changed = true
    }
  }
  const runtimeOf = exec => {
    const session = exec.agent?.session ?? turnContext.nativeSession
    const events = session?.snapshotEvents?.() ?? []
    // rc.4 logs `tool/call` before dispatching the batch; its durable turn and
    // step are authoritative, while the install-time turnContext is fallback.
    const callEvent = exec.callId === undefined
      ? undefined
      : events.findLast(event => event.type === 'tool/call' && event.data?.callId === exec.callId)
    const callTurn = callEvent?.data?.turn
    const callStep = callEvent?.data?.step
    const turn = Number.isSafeInteger(callTurn)
      ? callTurn
      : Number.isSafeInteger(turnContext.turn) ? turnContext.turn : Number.isSafeInteger(exec.turn) ? exec.turn : null
    const step = Number.isSafeInteger(callStep)
      ? callStep
      : Number.isSafeInteger(turnContext.step) ? turnContext.step : Number.isSafeInteger(exec.step) ? exec.step : null
    const turnStarts = events.filter(event => event.type === 'turn/start')
    const turnStartEvent = (turn === null ? undefined : turnStarts.findLast(event => event.data?.turn === turn)) ?? (callEvent ? turnStarts.filter(event => event.seq < callEvent.seq).at(-1) : turnStarts.at(-1))
    const turnStart = turnStartEvent?.seq ?? null
    const previousAssistant = events.filter(event => event.type === 'assistant/message' && (turnStart === null || event.seq < turnStart)).at(-1)?.seq ?? null
    return { session, events, turnStart, previousAssistant, turn, step }
  }
  const scoped = (exec, action) => {
    const sessionId = String(exec.agent?.session?.id ?? exec.agent?.id ?? '')
    const binding = service.getBinding(sessionId)
    if (!binding?.storyId) throw new Error('资料工具只能用于已绑定的 SEKAI 故事。')
    return { sessionId, storyId: binding.storyId }
  }
  const output = {
    schema: { type: 'object', additionalProperties: true },
    render: (_args, value) => text(value),
  }
  const when = ({ agent }) => {
    const sessionId = String(agent?.session?.id ?? agent?.id ?? '')
    return Boolean(service.getBinding(sessionId)?.storyId || service.nativeJourneyPending?.(sessionId))
  }
  // Per installed agent scope. Exact/equivalent searches reuse the last result
  // only while the authorized library snapshot is unchanged. A bounded cache
  // also remembers empty results so a stricter superset query cannot loop.
  const materialSearchStates = new Map()
  const searchGuidance = 'No authorized document matched this completed search. This is not an error, a missing rule, or missing state. Do not retry this query or synonyms, shorter/broader terms, category names, or kind variants; use the bounded catalog only as index metadata. A different, specific document name may still be searched. An ordinary NPC without a card can act and be narrated normally from established rules, story and context; do not invent reference facts.'
  const matchedGuidance = 'This search returned authorized document metadata, not the document text. If the author asked you to read or check the material, call sekai_material_read with a returned documentId before narrating; do not search the same name again. Otherwise continue normally without inventing reference facts.'
  const reusedGuidance = 'This exact or equivalent search was already completed against the current authorized library snapshot. These are its current results; do not search again for the same name. If the author asked you to read or check the material, call sekai_material_read with a returned documentId before narrating. Otherwise continue normally without inventing reference facts.'
  const materialSearchResult = ({ query, kind, status, documents, catalog = null, reused = false, reusedFrom = null, guidance = null }) => lossless({
    query,
    kind,
    status,
    documents,
    authority: 'external-reference-not-author-fact',
    ...(reused ? { reused } : {}),
    ...(reusedFrom ? { reusedFrom } : {}),
    ...(catalog ? {
      catalog: {
        authorizedDocuments: catalog.authorizedDocuments,
        eligibleDocuments: catalog.eligibleDocuments,
        byKind: catalog.byKind,
        names: catalog.names,
        namesTruncated: catalog.namesTruncated,
      },
    } : {}),
    ...(guidance ? { guidance } : {}),
  })
  registerWithWhen(defineTool({
    name: 'sekai_material_search',
    description: 'Search once with a specific name in the user-authorized SEKAI material library (character/body/supplement/world/time documents). Returns document metadata/IDs, not facts. A no_match result is complete and explicitly identifies an empty or unmatched authorized library; do not retry equivalents, broader/category terms, or kind variants. An ordinary NPC does not need a card. Search again only for a different specific name or after the author changes the material library.',
    parameters: {
      query: { type: 'string', required: true, description: 'Character, place, canon, event or document name.' },
      kind: { type: 'string', description: 'Optional category: character, body, supplement, world or time. Omit to search all categories.' },
    },
    output,
    async execute(args, exec) {
      const { sessionId, storyId } = scoped(exec)
      const library = service.materialLibrary
      const query = materialQueryText(args?.query)
      const terms = materialQueryTerms(query)
      const rawKind = typeof args?.kind === 'string' ? args.kind.normalize('NFKC').trim().toLowerCase() : ''
      const kind = rawKind || null
      if (terms.length === 0) {
        return materialSearchResult({
          query, kind, status: 'query_required', documents: [],
          guidance: 'Provide a specific, non-empty document or character name. Whitespace alone cannot be searched.',
        })
      }
      if (kind !== null && !MATERIAL_SEARCH_KINDS.has(kind)) {
        return lossless({
          query, kind, status: 'unknown_kind', documents: [], authority: 'external-reference-not-author-fact',
          allowedKinds: [...MATERIAL_SEARCH_KINDS],
          guidance: 'Use one of the allowed kind values, or omit kind to search all categories, then search the specific name.',
        })
      }
      // Refresh synchronously before both the snapshot key and any cache hit:
      // additions, edits and revocations take effect even inside the normal
      // index throttle window, so a changed library can never reuse old data.
      library.refreshIfStale(0, { force: true })
      const revision = library.revision()
      const sessionKey = `${storyId}\0${sessionId}`
      let state = materialSearchStates.get(sessionKey)
      if (!state || state.revision !== revision) {
        state = { revision, entries: new Map() }
        materialSearchStates.set(sessionKey, state)
      }
      const canonicalArgs = { query: terms.join(' '), kind, limit: 30 }
      const canonicalKey = JSON.stringify({ terms, kind })
      const cached = state.entries.get(canonicalKey)
      if (cached) {
        state.entries.delete(canonicalKey)
        state.entries.set(canonicalKey, cached)
        const hit = cached.documents.length > 0
        return materialSearchResult({
          query, kind, status: cached.documents.length ? 'matched' : 'no_match',
          documents: cached.documents, catalog: cached.catalog, reused: true,
          guidance: hit ? reusedGuidance : searchGuidance,
        })
      }
      // Conjunction search is monotone: if a prior empty result covered the
      // same or all kinds, any stricter query containing all prior terms is
      // also provably empty. This is query entailment, not a call-count cap.
      const covered = [...state.entries.values()].find(entry => entry.documents.length === 0
        && (entry.kind === null || entry.kind === kind)
        && entry.terms.every(term => terms.includes(term)))
      if (covered) {
        const catalog = library.catalog({ kind, limit: 20 })
        const entry = { terms, kind, documents: [], catalog }
        if (state.entries.size >= MATERIAL_SEARCH_CACHE_LIMIT) state.entries.delete(state.entries.keys().next().value)
        state.entries.set(canonicalKey, entry)
        return materialSearchResult({
          query, kind, status: 'no_match', documents: [], catalog, reused: true, reusedFrom: covered.terms.join(' '),
          guidance: searchGuidance,
        })
      }
      const documents = library.search(canonicalArgs)
      const catalog = documents.length ? null : library.catalog({ kind, limit: 20 })
      const entry = { terms, kind, documents, catalog }
      if (state.entries.size >= MATERIAL_SEARCH_CACHE_LIMIT) state.entries.delete(state.entries.keys().next().value)
      state.entries.set(canonicalKey, entry)
      return materialSearchResult({
        query, kind, status: documents.length ? 'matched' : 'no_match', documents, catalog,
        guidance: documents.length ? matchedGuidance : searchGuidance,
      })
    },
  }), { when })
  registerWithWhen(defineTool({
    name: 'sekai_material_read',
    description: 'Read an authorized document by documentId. Character/body/supplement reads also read and persist all uniquely associated character, body and supplement texts for this story. References never assert presence, relationships or author facts.',
    parameters: {
      documentId: { type: 'string', required: true },
      expectedSha256: { type: 'string', description: 'Optional version returned by search.' },
    },
    output,
    async execute(args, exec) {
      const { sessionId, storyId } = scoped(exec)
      let archiveError = null
      try {
        if (typeof service.requireActiveStory === 'function') service.requireActiveStory(storyId)
      } catch (error) { archiveError = error }
      const result = service.materialLibrary.read(args.documentId, args.expectedSha256 ?? null)
      const runtime = runtimeOf(exec)
      const events = runtime.events
      const turnStart = runtime.turnStart
      const previousAssistant = runtime.previousAssistant
      const runtimeEvidence = { turn: runtime.turn, step: runtime.step, turnStartSeq: turnStart, previousMessageSeq: previousAssistant, lastSeq: events.at(-1)?.seq ?? null, readSeq: events.at(-1)?.seq ?? null }
      const receipt = {
        documentId: result.document.id, name: result.document.name, kind: result.document.kind,
        sha256: result.document.sha256, relativePath: result.document.relativePath,
        text: result.text, storyId, sessionId, at: Date.now(), authority: 'external-reference-not-author-fact',
        evidence: runtimeEvidence,
      }
      let retention = { status: 'reference-only' }
      let group = null
      if (['character', 'body', 'supplement'].includes(result.document.kind)) {
        group = service.materialLibrary.readGroup(args.documentId)
        if (archiveError) {
          retention = { status: 'reference-only', archived: true, reason: '故事已归档或正在删除；本次只返回资料读取内容，不采纳、不写回执。' }
        } else if (group.status === 'unique' && !service.materialLibrary.materialConflict(group.documents[0])) {
          const characterResult = service.materialLibrary.read(group.documents[0].id, group.documents[0].sha256)
          const prepared = adoptMaterialCharacter(service, storyId, group.documents[0].id, { nativeSession: runtime.session, source: 'automatic-unique-read', result: characterResult })
          const writeAdoption = async () => {
            if (typeof service.requireActiveStory === 'function') service.requireActiveStory(storyId)
            if (materialAdoptionIsClean(service, storyId, prepared)) {
              const existing = readReceipts(service.dataDir, storyId).find(item => item.documentId === prepared.receipt.documentId && item.sha256 === prepared.receipt.sha256 && item.adopted)?.evidence
              if (existing) receipt.evidence = { ...existing, ...runtimeEvidence }
              return { cardId: prepared.cardId, receipt: { ...prepared.receipt, evidence: receipt.evidence }, deduped: true }
            }
            await service.snapshotStory(storyId)
            return persistMaterialAdoption(service, storyId, prepared)
          }
          const hasStoryWrite = typeof service.withStoryWrite === 'function'
          let persisted = null
          try {
            persisted = typeof service.withActiveStoryWrite === 'function'
              ? await service.withActiveStoryWrite(storyId, writeAdoption)
              : hasStoryWrite ? await service.withStoryWrite(storyId, writeAdoption) : await writeAdoption()
          } catch (error) {
            // 读取后、落盘前被归档/清理：不能把自动采用或回执写到归档故事上，
            // 退回只读结果；非归档错误继续如实抛出。
            if (!storyWriteBlocked(error)) throw error
            archiveError = error
          }
          if (persisted) {
            receipt.evidence = { ...persisted.receipt.evidence, ...runtimeEvidence }
            retention = { status: 'retained', cardId: persisted.cardId, associatedCharacterId: persisted.cardId, associatedDocuments: [], authority: 'reference-not-presence-or-author-fact' }
          } else {
            retention = { status: 'reference-only', archived: true, reason: '读取后、写回前故事已被归档或进入永久删除；本次只返回读取内容，不采纳、不写回执。' }
          }
        } else retention = { status: 'confirmation-required', reason: group.reason ?? service.materialLibrary.materialConflict(group.documents[0]), candidates: group.candidates.map(doc => ({ id: doc.id, name: doc.name, sha256: doc.sha256 })) }
      }
      const first = { ...receipt, adopted: retention.status === 'retained', retention }
      if (retention.status === 'retained') { first.source = 'automatic-unique-read'; first.associatedCharacterId = retention.cardId }
      const results = [first]
      if (group?.status === 'unique') {
        for (const document of group.documents) {
          if (document.id === result.document.id) continue
          const associated = service.materialLibrary.read(document.id, document.sha256)
          const adopted = retention.status === 'retained'
          results.push({
            documentId: document.id, name: document.name, kind: document.kind, sha256: document.sha256,
            relativePath: document.relativePath, text: associated.text, storyId, sessionId, at: Date.now(),
            adopted, source: adopted ? 'automatic-associated-read' : 'associated-read-only',
            ...(adopted ? { associatedCharacterId: retention.associatedCharacterId } : {}),
            authority: 'external-reference-not-author-fact', evidence: receipt.evidence,
          })
        }
      }
      const safe = lossless(results)
      const adoptionPersisted = retention.status === 'retained'
      let receiptsWritten = adoptionPersisted
      if (!archiveError) {
        const persistReadReceipts = async () => {
          // B3：尾段回执也必须在故事写锁内重新确认 active；不能沿用入口时
          // 缓存的 archiveError 在锁外写入归档故事。
          if (typeof service.requireActiveStory === 'function') service.requireActiveStory(storyId)
          const existing = readReceipts(service.dataDir, storyId)
          writeReceipts(service.dataDir, storyId, [
            ...existing.filter(item => !safe.some(next => next.documentId === item.documentId && next.sha256 === item.sha256)),
            ...safe.map(item => {
              const first = existing.find(previous => previous.documentId === item.documentId && previous.sha256 === item.sha256 && previous.adopted === true)
              return first?.evidence && item.adopted
                ? { ...item, evidence: { ...first.evidence, ...(item.evidence ?? {}) }, at: first.at ?? item.at }
                : item
            }),
          ])
        }
        try {
          if (typeof service.withActiveStoryWrite === 'function') await service.withActiveStoryWrite(storyId, persistReadReceipts)
          else if (typeof service.withStoryWrite === 'function') await service.withStoryWrite(storyId, persistReadReceipts)
          else await persistReadReceipts()
          receiptsWritten = true
        } catch (error) {
          if (!storyWriteBlocked(error)) throw error
          archiveError = error
        }
      }
      const archived = Boolean(archiveError)
      const archivedReadOnly = archived && !adoptionPersisted
      const persisted = archived ? Boolean(receiptsWritten) : false
      return lossless({
        ...safe[0],
        ...(archivedReadOnly ? {
          adopted: false,
          retention: { status: 'reference-only', archived: true, reason: '故事已归档或正在删除；本次只返回资料读取内容，不采纳、不写回执。' },
        } : {}),
        associatedMaterials: archivedReadOnly ? safe.slice(1).map(item => ({ ...item, adopted: false, source: item.adopted ? 'associated-read-only' : item.source, ...(item.associatedCharacterId ? { associatedCharacterId: undefined } : {}) })) : safe.slice(1),
        ...(archived ? { archived: true, receiptPersisted: persisted, archiveReason: archiveError instanceof Error ? archiveError.message : String(archiveError) } : {}),
        note: archived
          ? (adoptionPersisted
            ? 'The story was archived after this tool had already persisted the adoption; the adoption receipt remains on disk, while no further read receipt was written outside the active-story boundary. Restore the story before further material actions.'
            : 'The story is archived or being purged; the tool returned the material text read-only and did not adopt it or persist any receipt. Restore the story first for adoption/receipt writes.')
          : 'The tool actually read every uniquely associated text. Retained references never assert presence, relationships or author facts.',
      })
    },
  }), { when })
  const whenConsider = ({ agent }) => {
    const sessionId = String(agent?.session?.id ?? agent?.id ?? '')
    const binding = service.getBinding(sessionId)
    if (!binding?.storyId) return Boolean(service.nativeJourneyPending?.(sessionId))
    try { return service.storyMeta(binding.storyId)?.stage2?.enabled !== false } catch { return false }
  }
  registerWithWhen(defineTool({
    name: 'sekai_scene_seed',
    description: 'Read author-confirmed scene/world baselines and relevant historical narrative space evidence for a new scene, time jump or physical-condition change. Also returns the pinned Scene Seed rule text ONLY when it is not already in system prompt (seedRulesStatus=included); do not call merely to re-read rules already present in system prompt. Read-only; never writes scene.json or any story file.',
    parameters: {
      query: { type: 'string', description: 'Optional place/space query for retrieving relevant prior narrative evidence.' },
      reason: { type: 'string', description: 'new-scene | time-jump | physical-change | space-insufficient | author-request (advisory label only).' },
    },
    output,
    async execute(args, exec) {
      const { storyId } = scoped(exec)
      return lossless(service.sceneSeedToolPayload({ storyId, query: String(args.query ?? '') }))
    },
  }), { when })
  registerWithWhen(defineTool({
    name: 'character_consider',
    description: 'Read-only foreground consideration for whether a SEKAI character might initiate an action or contact from their own perspective. Builds a transient CharacterView on demand (no persistent mini card, no background trigger), calls the host-configured model in isolation, and returns a candidate intent only. It never writes world facts, character state, or communication delivery. Use only when the current scene gives a concrete reason to consider an offstage or re-entering character; do not call every turn or for author-controlled characters.',
    parameters: {
      characterId: { type: 'string', required: true, description: 'Character card id from this story\'s character cards: pass the complete ref-… id as shown in the story cards or material results; a unique prefix of a valid id is accepted, and unknown ids return the available list.' },
      situation: { type: 'string', description: 'Optional one-call background context for this consideration (e.g. time, place, recent arrangement the caller wants considered). Background only: not a world fact, not character knowledge, not evidence, and not an author command; it never enters allowedEvidenceRefs, cannot satisfy evidenceRefs, and cannot by itself authorize act/contact. Sanitized, flattened, and truncated to fit the packet budget.' },
      question: { type: 'string', description: 'Optional one-call framing question for this consideration (e.g. whether to contact the author). Background only: not a world fact, not character knowledge, not evidence, and not an author command; it never enters allowedEvidenceRefs, cannot satisfy evidenceRefs, and cannot by itself authorize act/contact. Sanitized, flattened, and truncated to fit the packet budget.' },
    },
    output,
    async execute(args, exec) {
      const { storyId } = scoped(exec)
      const input = args && typeof args === 'object' ? args : {}
      const result = await service.considerCharacter(storyId, {
        characterId: input.characterId,
        situation: input.situation,
        question: input.question,
        signal: exec.signal,
      })
      return lossless(result)
    },
  }), { when: whenConsider })
  if (firstInstall && !isScoped && agentKey && typeof ctx.effect === 'function') {
    ctx.effect(() => () => { installedToolAgents.delete(agentKey) }, 'sekai-material-tools')
  }
  const disposers = [...installed.values()].map(entry => entry.disposer)
  return { available: true, deduped: !changed, disposers }
}
