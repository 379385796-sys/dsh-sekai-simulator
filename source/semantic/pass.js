/**
 * 语义批次日志（append-only）。
 *
 * 这不是第二套事实账本：它只保存"某次批次看到了什么、模型说了什么、门禁怎么判"，
 * 不保存世界事实，也不能被作者当作事实入口。认知视图仍然只从账本事件 +
 * 这里被采纳的 H 派生，两条路径最后合并进同一个 perceptions 数组。
 */
import { appendFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

export const PASS_FILE = 'semantic-passes.jsonl'
export const PASS_VERSION = 'sekai-semantic/1'
export const CALL_DIR = 'semantic-calls'

export const hashOf = value => createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex')

export function sealPass(body) {
  return hashOf(JSON.stringify(body))
}

/**
 * 读取语义批次日志。合法 JSON 但不是对象记录的行不得进入排序/验证，
 * 也不能被当成末批 seal；坏行单独保留为诊断，不吞掉其余有效批次。
 */
export function readPassLog(storyDir) {
  const file = join(storyDir, PASS_FILE)
  if (!existsSync(file)) return { passes: [], corrupt: [] }
  const lines = readFileSync(file, 'utf8').split('\n')
  const passes = []
  const corrupt = []
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim()
    if (line === '') continue
    let parsed
    try { parsed = JSON.parse(line) } catch {
      corrupt.push({ line: index + 1, reason: 'JSON 解析失败（写入被截断？）', sample: line.slice(0, 120) })
      continue
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      corrupt.push({ line: index + 1, reason: '不是对象记录', sample: line.slice(0, 120) })
      continue
    }
    passes.push(parsed)
  }
  passes.sort((a, b) => (Number(a.window?.toSeq) || 0) - (Number(b.window?.toSeq) || 0))
  return { passes, corrupt }
}

export function readPasses(storyDir) {
  return readPassLog(storyDir).passes
}

/**
 * 完整输入修订：只比末批 seal 无法发现中间批次损坏、移除或重排；
 * 还必须把每个批次的 seal/window 校验结果纳入，否则"正文已损坏但 seal 未变"的
 * 批次不会改变修订值，知识视图会继续复用旧派生缓存。
 */
export function passRevision(passes = []) {
  if (!Array.isArray(passes) || passes.length === 0) return null
  return hashOf(passes.map(pass => {
    const check = verifyPass(pass)
    return `${pass?.seal ?? 'no-seal'}|${pass?.window?.toSeq ?? ''}|${check.ok ? 'ok' : `invalid:${check.reason}`}`
  }).join('\n'))
}

/** 上一次写入被截断时补换行，避免下一条有效记录与坏尾拼接成两行都不可读。 */
function ensureTrailingNewline(file) {
  if (!existsSync(file)) return
  const body = readFileSync(file)
  if (body.length === 0 || body[body.length - 1] === 0x0a) return
  appendFileSync(file, '\n', 'utf8')
}

export function appendPass(storyDir, body) {
  mkdirSync(storyDir, { recursive: true })
  const record = { ...body, version: PASS_VERSION }
  record.seal = sealPass(record)
  ensureTrailingNewline(join(storyDir, PASS_FILE))
  appendFileSync(join(storyDir, PASS_FILE), `${JSON.stringify(record)}\n`, 'utf8')
  return record
}

/**
 * P1-5：把父线的语义证据按历史切点复制到分支。
 *
 * 只复制 `window.toSeq <= cutoffSeq` 且 seal/窗口可验证的 pass：这些 pass 只描述了
 * 分支账本前缀里已经存在的发言，不会把切点之后的“未来听闻”带进子线。失败/过期批次
 * 也保留为诊断证据（不参与 H 推导），坏行与更晚窗口不计入。
 *
 * semantic-calls 是 pass 的批次审计材料；只复制被保留 pass 引用的批次目录，避免
 * 把切点之后的父线审计内容带进分支。queue.json 是执行态（租约/重试），不在此复制，
 * 子线启用语义时由自己的调度器重新排队。
 */
export function copySemanticCarry(sourceDir, targetDir, cutoffSeq, { copyCalls = true } = {}) {
  const limit = Number(cutoffSeq)
  if (!Number.isInteger(limit) || limit < 0) return { status: 'skipped', reason: 'invalid-cutoff', kept: 0, droppedInvalid: 0, droppedFuture: 0, copiedCalls: 0 }
  const { passes, corrupt } = readPassLog(sourceDir)
  const kept = []
  let droppedInvalid = corrupt.length
  let droppedFuture = 0
  for (const pass of passes) {
    if (!verifyPass(pass).ok) { droppedInvalid += 1; continue }
    if (Number(pass.window.toSeq) > limit) { droppedFuture += 1; continue }
    kept.push(pass)
  }
  if (kept.length > 0) {
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(join(targetDir, PASS_FILE), kept.map(pass => `${JSON.stringify(pass)}\n`).join(''), 'utf8')
  }
  let copiedCalls = 0
  if (copyCalls && kept.length > 0) {
    const batchIds = [...new Set(kept.map(pass => pass.batchId).filter(id => typeof id === 'string' && id !== '.' && id !== '..' && /^[A-Za-z0-9._-]{1,120}$/.test(id)))]
    for (const batchId of batchIds) {
      const from = join(sourceDir, CALL_DIR, batchId)
      if (!existsSync(from) || lstatSync(from).isSymbolicLink()) continue
      cpSync(from, join(targetDir, CALL_DIR, batchId), { recursive: true })
      copiedCalls += 1
    }
  }
  return { status: kept.length ? 'written' : 'empty', kept: kept.length, droppedInvalid, droppedFuture, copiedCalls }
}

export function verifyPass(record) {
  if (!record || record.version !== PASS_VERSION) return { ok: false, reason: 'version-mismatch' }
  const { seal, ...body } = record
  if (seal !== sealPass(body)) return { ok: false, reason: 'seal-mismatch' }
  if (!Number.isInteger(record.window?.toSeq)) return { ok: false, reason: 'window-missing' }
  return { ok: true, reason: null }
}

/**
 * 批次 id 的基础部分只由"故事 + 窗口 + 触发原因"决定，不含时间戳；
 * 同一窗口的多次真实模型调用用 attempt 后缀区分（第 1 次保持基础 id 兼容历史），
 * 使 semantic-calls/<batchId>/prompt.json 与 response.json 的对应关系不会被重放覆盖。
 * 无模型调用的全排除尝试不占用 batchId/call 目录。
 */
export function batchIdFor({ storyId, fromSeq, toSeq, trigger, attempt = 1 }) {
  const base = `sp-${fromSeq}-${toSeq}-${hashOf(`${storyId}|${fromSeq}|${toSeq}|${trigger}`).slice(0, 8)}`
  const number = Math.max(1, Math.floor(Number(attempt) || 1))
  return number > 1 ? `${base}-a${number}` : base
}
