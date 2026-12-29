/**
 * M-B2 对照实验：确定性规则 vs 模型事件候选提取。
 * 只读/离线分析；模型输出保存到 logs/p3-mb2/ 供复核，不写账本。
 */
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import http from 'node:http'
import { buildMemoryIndex } from '../memory.js'

const BASE = 'http://127.0.0.1:11901'
const STORY = process.env.RP_STORY || 'story-20261103152459-9ecdc2'
const OUT = 'E:\\ZCode工作区\\logs\\p3-mb2'
mkdirSync(OUT, { recursive: true })
const cases = JSON.parse(readFileSync('E:\\ZCode工作区\\dsh-roleplay-lab\\test\\fixtures\\event-cases.json', 'utf8'))

function post(path, body) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body))
    const req = http.request(`${BASE}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': data.length } }, res => {
      let s = ''
      res.on('data', d => s += d)
      res.on('end', () => resolve({ status: res.statusCode, body: s }))
    })
    req.on('error', reject)
    req.write(data)
    req.end()
  })
}

function parseArray(raw) {
  const text = String(raw || '').replace(/```(?:json)?/giu, '')
  const start = text.indexOf('[')
  const end = text.lastIndexOf(']')
  if (start < 0 || end <= start) return []
  try { return JSON.parse(text.slice(start, end + 1)) } catch { return [] }
}

function norm(value) {
  return String(value ?? '').replace(/\s+/g, '')
}

function actorClass(value) {
  const text = String(value ?? '')
  if (/丽奈/u.test(text)) return '丽奈'
  if (/久美子/u.test(text)) return '久美子'
  if (/奥琳/u.test(text)) return '奥琳'
  if (/^(你|我)$/u.test(text.trim()) || /作者/u.test(text)) return 'author'
  if (text.trim() === '' || /^(她|他|她们|他们|null)$/u.test(text.trim())) return 'ambiguous'
  return 'other'
}

function baselineFor(item) {
  const cast = [{ id: 'r', name: '高坂丽奈' }, { id: 'k', name: '黄前久美子' }, { id: 'o', name: '奥琳' }]
  const built = buildMemoryIndex({
    events: [{
      id: 'e', seq: 1, kind: 'turn', authority: 'prose', status: 'committed',
      summary: '', authorScope: item.authorInput ? item.text : '', evidence: { quote: item.authorInput ? '' : item.text },
    }],
    cast,
    authorAliases: ['你', '我'],
  })
  const event = built.docs.find(doc => doc.id === 'e')
  const author = built.docs.find(doc => doc.id === 'e:author')
  if (author) return { disposition: author.recallClass === 'author-action' ? 'author-action' : 'non-fact', actor: 'author', occurred: 'yes' }
  if (event) {
    const uncertain = event.recallClass === 'uncertain'
    return { disposition: uncertain ? 'uncertain' : 'fact', actor: uncertain ? 'ambiguous' : 'npc', occurred: 'yes' }
  }
  if (built.quarantined.length > 0) return { disposition: 'invalid-prose', actor: 'author', occurred: 'yes' }
  return { disposition: 'uncertain', actor: 'ambiguous', occurred: 'unknown' }
}

const batches = []
for (let i = 0; i < cases.length; i += 9) batches.push(cases.slice(i, i + 9))
const modelResults = new Map()
for (let b = 0; b < batches.length; b += 1) {
  const batch = batches[b]
  const text = batch.map(item => `${item.id}. ${item.text}`).join('\n')
  const res = await post(`/x-rp-lab/stories/${STORY}/extract-events`, { text, provider: 'zai', model: 'glm-5.3' })
  const parsed = res.status === 200 ? JSON.parse(res.body) : { raw: res.body }
  writeFileSync(join(OUT, `batch-${b + 1}.json`), JSON.stringify({ request: text, response: parsed }, null, 2), 'utf8')
  const items = parseArray(parsed.raw)
  for (const item of items) modelResults.set(String(item.id), item)
  console.log('batch', b + 1, 'status', res.status, 'items', items.length)
}

// high-risk repeats
const risky = cases.filter(item => ['B1', 'B2', 'C5', 'F1'].includes(item.id))
for (let round = 1; round <= 3; round += 1) {
  const text = risky.map(item => `${item.id}. ${item.text}`).join('\n')
  const res = await post(`/x-rp-lab/stories/${STORY}/extract-events`, { text, provider: 'zai', model: 'glm-5.3' })
  const parsed = res.status === 200 ? JSON.parse(res.body) : { raw: res.body }
  writeFileSync(join(OUT, `risky-${round}.json`), JSON.stringify({ request: text, response: parsed }, null, 2), 'utf8')
  console.log('risky', round, res.status, parseArray(parsed.raw).length)
}

const rows = cases.map(item => {
  const expected = item.expected
  const base = baselineFor(item)
  const model = modelResults.get(item.id) ?? {}
  const evidence = String(model.evidence ?? '')
  const evidenceValid = evidence === '' ? false : norm(item.text).includes(norm(evidence.replace(/^[A-F]\d\.\s*/u, '')))
  const modelActor = actorClass(model.actor)
  const baselineActorOk = expected.actor === 'ambiguous' ? (base.actor === 'ambiguous' || base.actor === 'npc') : base.actor === expected.actor
  const modelActorOk = expected.actor === 'ambiguous' ? modelActor === 'ambiguous' : modelActor === expected.actor
  return {
    id: item.id,
    expected,
    baseline: base,
    model: { occurred: model.occurred ?? null, actor: model.actor ?? null, actorClass: modelActor, evidence, evidenceValid, ambiguity: model.ambiguity ?? '' },
    baselineActorOk,
    baselineOccurredOk: base.occurred === expected.occurred,
    modelActorOk,
    modelOccurredOk: model.occurred === expected.occurred,
  }
})

const summary = {
  cases: rows.length,
  modelCalls: batches.length + 3,
  baselineActor: rows.filter(row => row.baselineActorOk).length,
  modelActor: rows.filter(row => row.modelActorOk).length,
  baselineOccurred: rows.filter(row => row.baselineOccurredOk).length,
  modelOccurred: rows.filter(row => row.modelOccurredOk).length,
  evidenceValid: rows.filter(row => row.model.evidenceValid).length,
  highRisk: rows.filter(row => ['B1', 'B2', 'C5', 'F1'].includes(row.id)).map(row => ({ id: row.id, expected: row.expected, model: row.model })),
}
writeFileSync(join(OUT, 'summary.json'), JSON.stringify({ summary, rows }, null, 2), 'utf8')
console.log(JSON.stringify(summary, null, 2))
