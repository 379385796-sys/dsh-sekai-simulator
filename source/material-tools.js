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
const unscopedToolContexts = new WeakSet()

export function readReceipts(dir, storyId) {
  try {
    const value = JSON.parse(readFileSync(receiptFile(dir, storyId), 'utf8'))
    return Array.isArray(value?.receipts) ? value.receipts : []
  } catch { return [] }
}

export function appendReceipt(dir, storyId, receipt) {
  const file = receiptFile(dir, storyId)
  mkdirSync(join(file, '..'), { recursive: true })
  const existing = readReceipts(dir, storyId).find(item => item.documentId === receipt.documentId && item.sha256 === receipt.sha256 && item.adopted === true)
  if (existing && receipt.adopted === true) receipt = { ...receipt, evidence: existing.evidence ?? receipt.evidence, at: existing.at ?? receipt.at }
  const receipts = readReceipts(dir, storyId).filter(item => !(item.documentId === receipt.documentId && item.sha256 === receipt.sha256))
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
  const cardId = materialCardId(result.document.sha256)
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
  const cardIds = [...new Set([...(story.cardIds ?? []), cardId])]
  const dynamicCards = readDynamicCards(service.dataDir, storyId).filter(card => card.id !== cardId)
  dynamicCards.push({ id: cardId, documentId, sha256: result.document.sha256, name: result.document.name, raw: result.text, source: result.document.relativePath, adoptedAt: previous?.at ?? adoptedAt, evidence: receipt.evidence })
  return { cardId, cardIds, dynamicCards, receipt, receipts, storyPatch: { cardIds, cardId: story.cardId ?? cardId, materialAdoptionVersion: (story.materialAdoptionVersion ?? 0) + 1 } }
}

export function persistMaterialAdoption(service, storyId, prepared) {
  const current = service.storyMeta(storyId)
  if (!current) throw new Error('故事已归档或不存在。')
  if (current.cardIds?.includes(prepared.cardId) && current.materialAdoptionVersion === prepared.storyPatch.materialAdoptionVersion - 1) return { cardId: prepared.cardId, cardIds: current.cardIds, receipt: prepared.receipt, deduped: true }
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
  try {
    const value = JSON.parse(readFileSync(join(dir, 'stories', storyId, 'dynamic-cards.json'), 'utf8'))
    return Array.isArray(value?.cards) ? value.cards : []
  } catch { return [] }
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
  if (agentKey && installedToolAgents.has(agentKey)) return { available: true, deduped: true }
  if (scope === undefined && unscopedToolContexts.has(ctx)) return { available: true, deduped: true }
  if (scope !== undefined && installedToolScopes.has(scope)) return { available: true, deduped: true }
  const runtimeOf = exec => {
    const session = exec.agent?.session ?? turnContext.nativeSession
    const events = session?.snapshotEvents?.() ?? []
    const turnStart = events.findLast(event => event.type === 'turn/start' && event.data?.turn === exec.turn)?.seq ?? events.findLast(event => event.type === 'turn/start')?.seq ?? null
    const previousAssistant = events.filter(event => event.type === 'assistant/message' && (turnStart === null || event.seq < turnStart)).at(-1)?.seq ?? null
    return { session, events, turnStart, previousAssistant }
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
  const disposers = []
  const when = ({ agent }) => Boolean(service.getBinding(String(agent?.session?.id ?? agent?.id ?? ''))?.storyId)
  disposers.push(ctx.tools.register(defineTool({
    name: 'sekai_material_search',
    description: 'Search only the user-authorized SEKAI material library for character cards, body cards, canon, places, events or supplements. Returns metadata and document IDs, not facts.',
    parameters: {
      query: { type: 'string', required: true, description: 'Character, place, canon, event or document name.' },
      kind: { type: 'string', description: 'Optional index category; not a whitelist.' },
    },
    output,
    async execute(args, exec) {
      scoped(exec)
      return lossless({ documents: service.materialLibrary.search(args), authority: 'external-reference-not-author-fact' })
    },
  }), { when }))
  disposers.push(ctx.tools.register(defineTool({
    name: 'sekai_material_read',
    description: 'Read an authorized document by documentId. Character/body/supplement reads also read and persist all uniquely associated character, body and supplement texts for this story. References never assert presence, relationships or author facts.',
    parameters: {
      documentId: { type: 'string', required: true },
      expectedSha256: { type: 'string', description: 'Optional version returned by search.' },
    },
    output,
    async execute(args, exec) {
      const { sessionId, storyId } = scoped(exec)
      const result = service.materialLibrary.read(args.documentId, args.expectedSha256 ?? null)
      const events = runtimeOf(exec).events
      const turnStart = runtimeOf(exec).turnStart
      const previousAssistant = runtimeOf(exec).previousAssistant
      const receipt = {
        documentId: result.document.id, name: result.document.name, kind: result.document.kind,
        sha256: result.document.sha256, relativePath: result.document.relativePath,
        text: result.text, storyId, sessionId, at: Date.now(), authority: 'external-reference-not-author-fact',
        evidence: { turn: exec.turn ?? turnContext.turn ?? null, step: exec.step ?? turnContext.step ?? null, turnStartSeq: turnStart, previousMessageSeq: previousAssistant, lastSeq: events.at(-1)?.seq ?? null, readSeq: events.at(-1)?.seq ?? null },
      }
      let retention = { status: 'reference-only' }
      let group = null
      if (['character', 'body', 'supplement'].includes(result.document.kind)) {
        group = service.materialLibrary.readGroup(args.documentId)
        if (group.status === 'unique' && !service.materialLibrary.materialConflict(group.documents[0])) {
          const characterResult = service.materialLibrary.read(group.documents[0].id, group.documents[0].sha256)
          const prepared = adoptMaterialCharacter(service, storyId, group.documents[0].id, { nativeSession: runtimeOf(exec).session, source: 'automatic-unique-read', result: characterResult })
          const persisted = typeof service.withStoryWrite === 'function'
            ? await service.withStoryWrite(storyId, async () => {
              const current = service.storyMeta(storyId)
              if (current?.cardIds?.includes(prepared.cardId)) {
                receipt.evidence = readReceipts(service.dataDir, storyId).find(item => item.documentId === prepared.receipt.documentId && item.sha256 === prepared.receipt.sha256 && item.adopted)?.evidence ?? receipt.evidence
                return { cardId: prepared.cardId, receipt: { ...prepared.receipt, evidence: receipt.evidence }, deduped: true }
              }
              await service.snapshotStory(storyId)
              return persistMaterialAdoption(service, storyId, prepared)
            })
            : persistMaterialAdoption(service, storyId, prepared)
          receipt.evidence = persisted.receipt.evidence
          retention = { status: 'retained', cardId: persisted.cardId, associatedCharacterId: persisted.cardId, associatedDocuments: [], authority: 'reference-not-presence-or-author-fact' }
        } else retention = { status: 'confirmation-required', reason: group.reason ?? service.materialLibrary.materialConflict(group.documents[0]), candidates: group.candidates.map(doc => ({ id: doc.id, name: doc.name, sha256: doc.sha256 })) }
      }
      const first = { ...receipt, adopted: retention.status === 'retained', retention }
      if (retention.status === 'retained') { first.source = 'automatic-unique-read'; first.associatedCharacterId = retention.cardId }
      const results = [first]
      if (group?.status === 'unique') {
        for (const document of group.documents) {
          if (document.id === result.document.id) continue
          const associated = service.materialLibrary.read(document.id, document.sha256)
          results.push({
            documentId: document.id, name: document.name, kind: document.kind, sha256: document.sha256,
            relativePath: document.relativePath, text: associated.text, storyId, sessionId, at: Date.now(),
            adopted: true, source: 'automatic-associated-read', associatedCharacterId: retention.associatedCharacterId,
            authority: 'external-reference-not-author-fact', evidence: receipt.evidence,
          })
        }
      }
      const safe = lossless(results)
      const existing = readReceipts(service.dataDir, storyId)
      writeReceipts(service.dataDir, storyId, [
        ...existing.filter(item => !safe.some(next => next.documentId === item.documentId && next.sha256 === item.sha256)),
        ...safe.map(item => {
          const first = existing.find(previous => previous.documentId === item.documentId && previous.sha256 === item.sha256 && previous.adopted === true)
          return first?.evidence && item.adopted ? { ...item, evidence: first.evidence, at: first.at ?? item.at } : item
        }),
      ])
      return lossless({ ...safe[0], associatedMaterials: safe.slice(1), note: 'The tool actually read every uniquely associated text. Retained references never assert presence, relationships or author facts.' })
    },
  }), { when }))
  if (scope !== undefined) installedToolScopes.set(scope, disposers)
  if (agentKey) {
    installedToolAgents.set(agentKey, disposers)
    if (typeof ctx.effect === 'function') ctx.effect(() => () => { installedToolAgents.delete(agentKey) }, 'sekai-material-tools')
  } else if (scope === undefined) unscopedToolContexts.add(ctx)
  return { available: true, disposers }
}
