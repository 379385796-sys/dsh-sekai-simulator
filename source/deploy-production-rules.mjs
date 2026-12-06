import { createHash } from 'node:crypto'
import {
  lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { loadRulePack, requireValidRules } from './rule-pack.js'

function entry(path) {
  try { return lstatSync(path, { bigint: true }) }
  catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

function directory(path, option) {
  if (!path || !isAbsolute(path)) throw new Error(option + ' 必须为明确指定的绝对路径')
  const actual = realpathSync(path)
  if (!entry(actual)?.isDirectory()) throw new Error(option + ' 必须是已存在的目录')
  return actual
}

function inside(root, path) {
  const child = relative(root, path)
  return child === '' || (child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child))
}

function checkIsolation(dataDir) {
  const defaultHome = join(homedir(), '.dsh')
  if (inside(defaultHome, dataDir) || (entry(defaultHome) && inside(realpathSync(defaultHome), dataDir))) {
    throw new Error('目标必须是隔离 dataDir，拒绝默认 DSH Home 下的目标')
  }
}

function readPinnedProduction(dir, policy = 'production-beta1') {
  if (!['production', 'production-beta1'].includes(policy)) throw new Error('不支持的规则完整性策略：' + policy)
  const pack = loadRulePack(dir, policy)
  requireValidRules(pack, 'formal', true)
  requireValidRules(pack, 'pure', true)
  const files = [
    { path: 'manifest.json', sha256: pack.expectedManifestSha256 },
    ...pack.files.map(file => ({ path: file.path, sha256: file.expectedSha256 })),
  ]
  for (const file of files) {
    const path = join(dir, file.path)
    if (!entry(path)?.isFile()) throw new Error('规则文件必须为普通文件：' + path)
    file.bytes = readFileSync(path)
    if (createHash('sha256').update(file.bytes).digest('hex') !== file.sha256) {
      throw new Error('读取期间规则文件变化：' + path)
    }
  }
  return { pack, files }
}

function verifyTarget(dir, files) {
  if (!entry(dir)?.isDirectory()) throw new Error('目标 rules 必须为普通目录：' + dir)
  if (readdirSync(dir).length !== files.length) throw new Error('目录条目与六文件生产包不一致：' + dir)
  for (const { path, bytes } of files) {
    const target = join(dir, path)
    if (!entry(target)?.isFile() || !readFileSync(target).equals(bytes)) {
      throw new Error('目标规则文件不一致：' + target)
    }
  }
}

function existingDeployment(target, files, { allowEmpty = false } = {}) {
  try { verifyTarget(target, files) }
  catch (error) {
    if (allowEmpty && entry(target)?.isDirectory() && readdirSync(target).length === 0) return false
    throw new Error('已有 rules 与锁定生产包不同，保留原目录：' + error.message, { cause: error })
  }
  return true
}

export function deploy(source, dataDir, policy = 'production-beta1', options = {}) {
  const { pack, files } = readPinnedProduction(source, policy)
  const target = join(dataDir, 'rules')
  const result = { status: 'unchanged', target, pack: pack.id, version: pack.version, manifestSha256: pack.manifestSha256 }
  if (entry(target) && existingDeployment(target, files, options)) return result
  const replacingEmpty = entry(target)?.isDirectory() && readdirSync(target).length === 0
  if (replacingEmpty && options.allowEmpty !== true) {
    throw new Error('空 rules 目录只能在用户明确确认后由产品部署入口处理。')
  }

  // Publish a verified directory in one rename on the target filesystem.
  const staging = mkdtempSync(join(dataDir, '.rules-staging-'))
  const identity = entry(staging)
  let published = false
  try {
    for (const { path, bytes } of files) writeFileSync(join(staging, path), bytes, { flag: 'wx', flush: true })
    verifyTarget(staging, files)
    if (entry(target)) {
      if (existingDeployment(target, files, options)) return result
      if (!(replacingEmpty && options.allowEmpty === true)) {
        throw new Error('目标 rules 在部署期间发生变化，已停止。')
      }
      renameSync(target, join(dataDir, `.rules-empty-backup-${process.pid}-${Date.now()}`))
    }
    renameSync(staging, target)
    published = true
    try { verifyTarget(target, files) }
    catch (error) {
      const current = entry(target)
      if (current?.isDirectory() && current.dev === identity.dev && current.ino === identity.ino && !entry(staging)) {
        renameSync(target, staging)
        throw new Error('目标复核失败，已隔离至 ' + staging + '。' + error.message, { cause: error })
      }
      throw new Error('目标复核失败且目标已变化，请核对 ' + target + '。' + error.message, { cause: error })
    }
    return { ...result, status: 'deployed' }
  } finally {
    if (!published) {
      for (const { path } of files) {
        const temporaryFile = join(staging, path)
        if (entry(temporaryFile)) unlinkSync(temporaryFile)
      }
      rmdirSync(staging)
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    const { values } = parseArgs({
      options: { source: { type: 'string' }, 'isolated-data-dir': { type: 'string' }, policy: { type: 'string' }, 'allow-empty': { type: 'boolean' } },
    })
    const source = directory(values.source, '--source')
    const dataDir = directory(values['isolated-data-dir'], '--isolated-data-dir')
    checkIsolation(dataDir)
    console.log(JSON.stringify(deploy(source, dataDir, values.policy ?? 'production-beta1', { allowEmpty: values['allow-empty'] === true })))
  } catch (error) {
    console.error('生产规则部署失败。' + error.message)
    process.exitCode = 1
  }
}
