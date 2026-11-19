/**
 * 外部资料层（Phase 2 · M7-A）。
 *
 * 作者的资料放在插件之外（任意本地绝对路径），插件**只读**：
 *  - 逐字加载，不摘要、不改写、不截断；
 *  - 记录 sha256 / 字符数 / 行数，用于完整性校验；
 *  - 不替作者复制文件，也不让模型自己去找文件。
 *
 * 本模块不依赖宿主，可直接单测。
 */
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { extname, isAbsolute, normalize } from 'node:path'

/** 单份资料的读取上限：超过视为配置错误，避免把整个大文件塞进上下文。 */
export const MAX_ASSET_BYTES = 2 * 1024 * 1024

export class AssetError extends Error {
  constructor(message, code) {
    super(message)
    this.name = 'AssetError'
    this.code = code
  }
}

export function sha256(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex')
}

/**
 * 读取一份外部资料。失败时抛出带 code 的 AssetError，由调用方决定怎么呈现。
 * @param {string} path 绝对路径（相对路径会按当前工作目录解析）
 */
export function loadAsset(path) {
  if (typeof path !== 'string' || path.trim() === '') {
    throw new AssetError('未提供资料路径', 'empty')
  }
  if (!isAbsolute(path)) {
    throw new AssetError(`资料路径必须是绝对路径：${path}`, 'not-absolute')
  }
  const abs = normalize(path)
  let stat = null
  try {
    stat = statSync(abs)
  } catch {
    throw new AssetError(`资料文件不存在：${abs}`, 'missing')
  }
  if (!stat.isFile()) throw new AssetError(`资料路径不是文件：${abs}`, 'not-file')
  if (stat.size > MAX_ASSET_BYTES) {
    throw new AssetError(`资料文件过大：${stat.size} 字节（上限 ${MAX_ASSET_BYTES}）`, 'too-large')
  }
  let raw = ''
  try {
    raw = readFileSync(abs, 'utf8')
  } catch (error) {
    throw new AssetError(`资料读取失败：${abs}（${error instanceof Error ? error.message : error}）`, 'read-failed')
  }
  return {
    path: abs,
    raw,
    chars: raw.length,
    lines: raw === '' ? 0 : raw.split('\n').length,
    bytes: stat.size,
    mtimeMs: stat.mtimeMs,
    sha256: sha256(raw),
  }
}

const IMAGE_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

/** 图片资料只读入字节与元信息；本插件当前不把图片发送给模型（见场景系统降级说明）。 */
export function loadImageAsset(path) {
  if (typeof path !== 'string' || path.trim() === '') throw new AssetError('未提供资料路径', 'empty')
  if (!isAbsolute(path)) throw new AssetError(`资料路径必须是绝对路径：${path}`, 'not-absolute')
  const abs = normalize(path)
  let stat = null
  try {
    stat = statSync(abs)
  } catch {
    throw new AssetError(`资料文件不存在：${abs}`, 'missing')
  }
  if (!stat.isFile()) throw new AssetError(`资料路径不是文件：${abs}`, 'not-file')
  if (stat.size > MAX_ASSET_BYTES) {
    throw new AssetError(`图片文件过大：${stat.size} 字节（上限 ${MAX_ASSET_BYTES}）`, 'too-large')
  }
  const ext = extname(abs).toLowerCase()
  const mime = IMAGE_MIME[ext]
  if (mime === undefined) throw new AssetError(`不支持的图片格式：${ext || '（无扩展名）'}`, 'unsupported-image')
  const bytes = readFileSync(abs)
  return {
    path: abs,
    kind: 'image',
    mime,
    bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }
}

/** 资料段文件头：程序添加，不计入原文切片。 */
export function assetHeader(label, asset) {
  return `【资料：${label}｜sha256:${asset.sha256}｜字符数:${asset.chars}｜来源:${asset.path}】`
}

/**
 * 完整性校验：当前文件是否仍与记录一致。
 * @returns {{configured: boolean, enabled: boolean, path?: string, intact?: boolean, recorded?: object, current?: object, error?: string}}
 */
export function verifyAsset(ref) {
  if (!ref || typeof ref.path !== 'string' || ref.path.trim() === '') {
    return { configured: false, enabled: false }
  }
  let current = null
  let error = null
  try {
    const asset = loadAsset(ref.path)
    current = { chars: asset.chars, lines: asset.lines, sha256: asset.sha256, mtimeMs: asset.mtimeMs }
  } catch (failure) {
    error = failure instanceof Error ? failure.message : String(failure)
  }
  const recorded = { chars: ref.chars ?? null, sha256: ref.sha256 ?? null }
  return {
    configured: true,
    enabled: ref.enabled === true,
    path: ref.path,
    recorded,
    current,
    intact: current === null ? false : current.sha256 === recorded.sha256,
    error,
  }
}

/**
 * 外部资料在请求组装时重新读取并计算 hash：
 * mtime/size 不能保证文件内容未变（两者可能碰巧相同），而用户要求文件变更后下一轮即生效。
 * 资料文件有大小上限，因此优先保证准确性，不缓存可能过期的原文。
 */
export class AssetStore {
  get(path) {
    return loadAsset(path)
  }

  clear() {
    // 保留清理接口，供宿主 reload 调用；当前实现不缓存原文。
  }
}
