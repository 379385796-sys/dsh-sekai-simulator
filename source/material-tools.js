import { defineTool } from '@deepseek-ai/dsh-tools'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { materialCardId } from './opening-materials.js'
import { readLedger as readLedgerForMaterial } from './store.js'

const sha256 = text => createHash('sha256').update(text).digest('hex')
const text = value => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }]
const receiptFile = (dir, storyId) => join(dir, 'stories', storyId, 'material-receipts.json')

export function readReceipts(dir, storyId) {
  try {
    const value = JSON.parse(readFileSync(receiptFile(dir, storyId), 'utf8'))
    return Array.isArray(value?.receipts) ? value.receipts : []
  } catch { return [] }
}

export function appendReceipt(dir, storyId, receipt) {
  const file = receiptFile(dir, storyId)
  mkdirSync(join(file, '..'), { recursive: true })
  const receipts = readReceipts(dir, storyId).filter(item => !(item.documentId === receipt.documentId && item.sha256 === receipt.sha256))
  receipts.push(receipt)
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, JSON.stringify({ schema: 'sekai-material-receipts/1', receipts }, null, 2) + '\n')
  renameSync(temp, file)
  return receipt
}

export function materialProjection(receipts = []) {
  const texts = receipts.map(item => item.text).filter(text => typeof text === 'string' && text)
  return {
    hash: sha256(JSON.stringify(receipts.map(item => [item.documentId, item.sha256]))),
    text: texts.join('\n\n'),
    documents: receipts.map(item => ({ documentId: item.documentId, sha256: item.sha256, kind: item.kind, name: item.name })),
  }
}

export function adoptMaterialCharacter(service, storyId, documentId, { confirm = false } = {}) {
  if (!confirm) throw new Error('将外部角色资料正式加入故事需要明确确认。')
  const result = service.materialLibrary.read(documentId)
  if (result.document.kind !== 'character') throw new Error('只有角色卡可通过此操作加入故事。')
  const story = service.storyMeta(storyId)
  if (!story) throw new Error('故事不存在。')
  if (readLedgerForMaterial(service.storyDir(storyId)).lastSeq > 0) throw new Error('已开始的故事不能在未复核的情况下改变核心角色集合。')
  const cardId = materialCardId(result.document.sha256)
  const receipts = readReceipts(service.dataDir, storyId).filter(item => item.documentId !== documentId)
  receipts.push({ documentId, name: result.document.name, kind: 'character', sha256: result.document.sha256, relativePath: result.document.relativePath, text: result.text, storyId, sessionId: null, at: Date.now(), adopted: true, authority: 'external-reference-not-author-fact' })
  const file = receiptFile(service.dataDir, storyId)
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, JSON.stringify({ schema: 'sekai-material-receipts/1', receipts }, null, 2) + '\n')
  renameSync(temp, file)
  const cardIds = [...new Set([...(story.cardIds ?? []), cardId])]
  const dynamicCards = readDynamicCards(service.dataDir, storyId).filter(card => card.id !== cardId)
  dynamicCards.push({ id: cardId, documentId, sha256: result.document.sha256, name: result.document.name, raw: result.text, source: result.document.relativePath, adoptedAt: Date.now() })
  writeDynamicCards(service.dataDir, storyId, dynamicCards)
  service.writeStoryMeta(storyId, { cardIds, cardId: story.cardId ?? cardId })
  return { cardId, cardIds, receipt: receipts.at(-1) }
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

export function installMaterialTools(ctx, service, turnContext = {}) {
  if (!ctx.tools?.register) return { available: false, reason: 'tool-registry-unavailable' }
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
  ctx.tools.register(defineTool({
    name: 'sekai_material_search',
    description: 'Search only the user-authorized SEKAI material library for character cards, body cards, canon, places, events or supplements. Returns metadata and document IDs, not facts.',
    parameters: {
      query: { type: 'string', required: true, description: 'Character, place, canon, event or document name.' },
      kind: { type: 'string', description: 'Optional index category; not a whitelist.' },
    },
    output,
    async execute(args, exec) {
      scoped(exec)
      return { documents: service.materialLibrary.search(args), authority: 'external-reference-not-author-fact' }
    },
  }))
  ctx.tools.register(defineTool({
    name: 'sekai_material_read',
    description: 'Read an authorized SEKAI document by documentId. The text is an external reference, never automatically an author-confirmed story fact or a formal rule.',
    parameters: {
      documentId: { type: 'string', required: true },
      expectedSha256: { type: 'string', description: 'Optional version returned by search.' },
    },
    output,
    async execute(args, exec) {
      const { sessionId, storyId } = scoped(exec)
      const result = service.materialLibrary.read(args.documentId, args.expectedSha256 ?? null)
      const events = turnContext.nativeSession?.snapshotEvents?.() ?? []
      const turnStart = events.findLast(event => event.type === 'turn/start' && event.data?.turn === turnContext.turn)?.seq ?? null
      const previousAssistant = events.filter(event => event.type === 'assistant/message' && (turnStart === null || event.seq < turnStart)).at(-1)?.seq ?? null
      const receipt = {
        documentId: result.document.id, name: result.document.name, kind: result.document.kind,
        sha256: result.document.sha256, relativePath: result.document.relativePath,
        text: result.text, storyId, sessionId, at: Date.now(), authority: 'external-reference-not-author-fact',
        evidence: { turn: turnContext.turn ?? null, step: turnContext.step ?? null, turnStartSeq: turnStart, previousMessageSeq: previousAssistant },
      }
      appendReceipt(service.dataDir, storyId, receipt)
      return { ...receipt, note: 'This tool result is native history. The next SEKAI derived frame may refresh to keep this source available after compaction.' }
    },
  }))
  return { available: true }
}
