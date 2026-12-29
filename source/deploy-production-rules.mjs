import { createHash, randomUUID } from 'node:crypto'
import {
  lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { loadRulePack, recognizedOfficialPack, requireValidRules } from './rule-pack.js'

const SUPPORTED = ['production', 'production-beta1', 'production-r2', 'production-r3']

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

function readPinnedProduction(dir, policy = 'production-r3') {
  if (!SUPPORTED.includes(policy)) throw new Error('不支持的规则完整性策略：' + policy)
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
  if (readdirSync(dir).length !== files.length) throw new Error('目录条目与锁定规则包不一致：' + dir)
  for (const { path, bytes } of files) {
    const target = join(dir, path)
    if (!entry(target)?.isFile() || !readFileSync(target).equals(bytes)) {
      throw new Error('目标规则文件不一致：' + target)
    }
  }
}

const sameDeployment = (target, files) => {
  try { verifyTarget(target, files); return true } catch { return false }
}

/** 只有字节完整、身份可确认的官方旧包才允许被显式升级流程替换；自定义/未知/损坏一律拒绝。 */
function verifiedUpgradeSource(target) {
  if (!entry(target)?.isDirectory() || entry(target).isSymbolicLink()) return null
  const found = recognizedOfficialPack(target)
  if (!found) return null
  return { policy: found.profile, id: found.pack.id, version: found.pack.version, manifestSha256: found.pack.manifestSha256 }
}

export function deploy(source, dataDir, policy = 'production-r3', options = {}) {
  const { pack, files } = readPinnedProduction(source, policy)
  const target = join(dataDir, 'rules')
  const result = { status: 'unchanged', target, pack: pack.id, version: pack.version, manifestSha256: pack.manifestSha256 }
  if (entry(target) && sameDeployment(target, files)) return result
  const replacingEmpty = entry(target)?.isDirectory() && readdirSync(target).length === 0
  if (replacingEmpty && options.allowEmpty !== true) {
    throw new Error('空 rules 目录只能在用户明确确认后由产品部署入口处理。')
  }
  let upgrade = null
  if (entry(target) && !replacingEmpty) {
    if (options.upgrade !== true) {
      throw new Error('已有 rules 与锁定生产包不同，保留原目录：未请求显式升级。')
    }
    upgrade = verifiedUpgradeSource(target)
    if (!upgrade) throw new Error('已有 rules 不是可确认的官方旧版规则包，保留原目录：不覆盖自定义或未知规则。')
  }

  // Publish a verified directory in one rename on the target filesystem.
  const staging = mkdtempSync(join(dataDir, '.rules-staging-'))
  const identity = entry(staging)
  let published = false
  let backupRoot = null
  let backupRules = null
  try {
    for (const { path, bytes } of files) writeFileSync(join(staging, path), bytes, { flag: 'wx', flush: true })
    verifyTarget(staging, files)
    if (entry(target)) {
      if (sameDeployment(target, files)) return result
      if (replacingEmpty && options.allowEmpty === true) {
        renameSync(target, join(dataDir, `.rules-empty-backup-${process.pid}-${Date.now()}`))
      } else if (upgrade) {
        const stamp = new Date().toISOString().replace(/[-:.]/g, '').slice(0, 14)
        backupRoot = join(options.backupRoot ?? join(dataDir, 'rule-backups'), `${stamp}-${upgrade.id}-${randomUUID().slice(0, 6)}`)
        mkdirSync(backupRoot, { recursive: true })
        backupRules = join(backupRoot, 'rules')
        renameSync(target, backupRules)
        writeFileSync(join(backupRoot, 'backup.json'), JSON.stringify({
          schema: 'sekai-rule-backup/1',
          at: new Date().toISOString(),
          previous: upgrade,
          target: { pack: pack.id, version: pack.version, manifestSha256: pack.manifestSha256 },
          rulesDir: backupRules,
        }, null, 2) + '\n', 'utf8')
      } else {
        throw new Error('目标 rules 在部署期间发生变化，已停止。')
      }
    }
    renameSync(staging, target)
    published = true
    try { verifyTarget(target, files) }
    catch (error) {
      const current = entry(target)
      if (current?.isDirectory() && current.dev === identity.dev && current.ino === identity.ino && !entry(staging)) {
        renameSync(target, staging)
        if (backupRules && entry(backupRules)) {
          try { renameSync(backupRules, target) } catch {}
        }
        throw new Error('目标复核失败，已隔离至 ' + staging + '。' + error.message, { cause: error })
      }
      throw new Error('目标复核失败且目标已变化，请核对 ' + target + '。' + error.message, { cause: error })
    }
    return { ...result, status: 'deployed', ...(upgrade ? { upgraded: true, upgradeFrom: upgrade, backupPath: backupRules, backupRoot } : {}) }
  } finally {
    if (!published) {
      for (const { path } of files) {
        const temporaryFile = join(staging, path)
        if (entry(temporaryFile)) unlinkSync(temporaryFile)
      }
      try { rmdirSync(staging) } catch {}
      // If the old verified pack was moved and no new pack was published, put it back.
      if (backupRules && entry(backupRules) && !entry(target)) {
        try { renameSync(backupRules, target) } catch {}
      }
    }
  }
}

const invokedAsCli = (() => {
  if (!process.argv[1]) return false
  try { return resolve(process.argv[1]).toLowerCase() === resolve(realpathSync(fileURLToPath(import.meta.url))).toLowerCase() } catch { return false }
})()

if (invokedAsCli) {
  try {
    const { values } = parseArgs({
      options: {
        source: { type: 'string' }, 'isolated-data-dir': { type: 'string' }, policy: { type: 'string' },
        'allow-empty': { type: 'boolean' }, upgrade: { type: 'boolean' }, 'backup-root': { type: 'string' },
      },
    })
    const source = directory(values.source, '--source')
    const dataDir = directory(values['isolated-data-dir'], '--isolated-data-dir')
    checkIsolation(dataDir)
    const backupRoot = values['backup-root'] ? directory(values['backup-root'], '--backup-root') : undefined
    console.log(JSON.stringify(deploy(source, dataDir, values.policy ?? 'production-r3', {
      allowEmpty: values['allow-empty'] === true, upgrade: values.upgrade === true, ...(backupRoot ? { backupRoot } : {}),
    })))
  } catch (error) {
    console.error('生产规则部署失败。' + error.message)
    process.exitCode = 1
  }
}
