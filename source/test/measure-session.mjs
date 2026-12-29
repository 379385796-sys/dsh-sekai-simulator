/**
 * 真实会话测量：解码 DSH session.v4.jsonl.zstd，输出逐轮上下文与用量。
 * 只读；不调用模型、不改任何文件。
 *
 * 用法：node test/measure-session.mjs <session.v4.jsonl.zstd> [--json]
 */
import { readFileSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'

const file = process.argv[2]
if (!file) {
  console.error('usage: node test/measure-session.mjs <session.v4.jsonl.zstd> [--json]')
  process.exit(2)
}
const asJson = process.argv.includes('--json')

function decodeChunks(buffer) {
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
  const chunks = []
  let pos = 0
  while (pos < buffer.length) {
    const index = buffer.indexOf(magic, pos)
    if (index < 0) break
    let end = buffer.indexOf(magic, index + 4)
    if (end < 0) end = buffer.length
    try {
      chunks.push(zstdDecompressSync(buffer.subarray(index, end)).toString('utf8'))
    } catch {
      try {
        chunks.push(zstdDecompressSync(buffer.subarray(index)).toString('utf8'))
        break
      } catch {
        // skip
      }
    }
    pos = end
  }
  return chunks.join('\n')
}

function textOf(value) {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return ''
  return value.map(block => (block && block.type === 'text' ? (block.text ?? '') : '')).join('')
}

function eventText(data) {
  if (!data) return ''
  if (data.message && typeof data.message === 'object') return textOf(data.message.content)
  return textOf(data.content)
}

const events = []
for (const line of decodeChunks(readFileSync(file)).split('\n')) {
  if (!line.trim()) continue
  try {
    events.push(JSON.parse(line))
  } catch {
    // 损坏行跳过；不虚构数据
  }
}

const turns = []
let current = null
for (const event of events) {
  const data = event.data ?? {}
  if (event.type === 'turn/start') {
    current = { turn: data.turn ?? turns.length + 1, systemChars: 0, runtimeChars: 0, authorChars: 0, assistantChars: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 }
    continue
  }
  if (!current) continue
  if (event.type === 'system/message') {
    current.systemChars += textOf(data.message?.content ?? data.content).length
  } else if (event.type === 'user/message') {
    const kind = data.source?.kind ?? 'unknown'
    const chars = eventText(data).length
    if (kind === 'runtime-context') current.runtimeChars += chars
    else current.authorChars += chars
  } else if (event.type === 'assistant/message') {
    current.assistantChars += eventText(data).length
    const usage = data.usage ?? {}
    current.inputTokens += Number(usage.inputTokens) || 0
    current.outputTokens += Number(usage.outputTokens) || 0
    current.cacheReadTokens += Number(usage.cacheReadTokens) || 0
  } else if (event.type === 'turn/end') {
    turns.push(current)
    current = null
  }
}
if (current) turns.push(current)

const summary = {
  file,
  turns: turns.length,
  systemChars: turns.length > 0 ? turns[0].systemChars : 0,
  totalInputTokens: turns.reduce((sum, turn) => sum + turn.inputTokens, 0),
  totalOutputTokens: turns.reduce((sum, turn) => sum + turn.outputTokens, 0),
  totalCacheReadTokens: turns.reduce((sum, turn) => sum + turn.cacheReadTokens, 0),
  maxInputTokens: turns.reduce((max, turn) => Math.max(max, turn.inputTokens), 0),
  note: 'inputTokens/cacheReadTokens 均为 provider 上报值；cacheRead 仅在 provider 实际提供时记录，不推测。',
}

if (asJson) {
  console.log(JSON.stringify({ summary, turns }, null, 2))
} else {
  console.log(`turns=${summary.turns} systemChars=${summary.systemChars} inputTokens=${summary.totalInputTokens} outputTokens=${summary.totalOutputTokens} cacheRead=${summary.totalCacheReadTokens} maxInput=${summary.maxInputTokens}`)
  console.log('turn\tsystem\truntime\tauthor\tassistant\tinputTok\toutputTok\tcacheRead')
  for (const turn of turns) {
    console.log([turn.turn, turn.systemChars, turn.runtimeChars, turn.authorChars, turn.assistantChars, turn.inputTokens, turn.outputTokens, turn.cacheReadTokens].join('\t'))
  }
  console.log(summary.note)
}
