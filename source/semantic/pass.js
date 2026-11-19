/**
 * 语义批次日志（append-only）。
 *
 * 这不是第二套事实账本：它只保存"某次批次看到了什么、模型说了什么、门禁怎么判"，
 * 不保存世界事实，也不能被作者当作事实入口。认知视图仍然只从账本事件 +
 * 这里被采纳的 H 派生，两条路径最后合并进同一个 perceptions 数组。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

export const PASS_FILE = 'semantic-passes.jsonl'
export const PASS_VERSION = 'sekai-semantic/1'
export const CALL_DIR = 'semantic-calls'

export const hashOf = value => createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex')

export function sealPass(body) {
  return hashOf(JSON.stringify(body))
}

export function readPasses(storyDir) {
  const file = join(storyDir, PASS_FILE)
  if (!existsSync(file)) return []
  const lines = readFileSync(file, 'utf8').split('\n').filter(line => line.trim() !== '')
  const passes = []
  for (const line of lines) {
    try { passes.push(JSON.parse(line)) } catch { /* 坏行不吞掉整份日志：跳过并在调用方统计 */ }
  }
  return passes.sort((a, b) => (Number(a.window?.toSeq) || 0) - (Number(b.window?.toSeq) || 0))
}

export function appendPass(storyDir, body) {
  mkdirSync(storyDir, { recursive: true })
  const record = { ...body, version: PASS_VERSION }
  record.seal = sealPass(record)
  appendFileSync(join(storyDir, PASS_FILE), `${JSON.stringify(record)}\n`, 'utf8')
  return record
}

export function verifyPass(record) {
  if (!record || record.version !== PASS_VERSION) return { ok: false, reason: 'version-mismatch' }
  const { seal, ...body } = record
  if (seal !== sealPass(body)) return { ok: false, reason: 'seal-mismatch' }
  if (!Number.isInteger(record.window?.toSeq)) return { ok: false, reason: 'window-missing' }
  return { ok: true, reason: null }
}

/**
 * 批次 id 只由"故事 + 窗口 + 触发原因"决定，不含时间戳。
 * 这样同一个窗口的提示是可复现的：重放/对照不会因为一个 id 变化而重新付费生成。
 * 多次处理同一窗口时，靠 pass 记录里的 startedAt 与 seal 区分，不靠 id。
 */
export function batchIdFor({ storyId, fromSeq, toSeq, trigger }) {
  return `sp-${fromSeq}-${toSeq}-${hashOf(`${storyId}|${fromSeq}|${toSeq}|${trigger}`).slice(0, 8)}`
}
