#!/usr/bin/env node
// 依赖声明一致性检查（无第三方依赖，Windows/macOS/Linux 通用）。
//
// 用法：
//   node scripts/check-dependencies.mjs                       # 检查当前仓库
//   node scripts/check-dependencies.mjs --root <dir>          # 检查指定目录（测试夹具）
//
// 检查项（T-04）：
//   1. package.json 的 dependencies.zod 必须精确固定为 x.y.z（不接受 ^、~ 或范围）。
//   2. pnpm-lock.yaml 必须存在：importer "." 的 specifier/version 与 package.json 一致，
//      packages 中只记录该精确版本的 zod，且带有 sha512 integrity。
//   3. pnpm-workspace.yaml 必须设置 autoInstallPeers: false（peerDependencies 由 DSH 宿主提供，
//      pnpm 不负责解析/安装它们）；lockfile 的 settings.autoInstallPeers 必须与之匹配，
//      否则 `pnpm install --frozen-lockfile` 会因配置不一致而失败。
//   4. 已安装测试环境 node_modules/zod/package.json 的版本必须等于声明版本。
//
// 退出码：0 全部一致；1 存在不一致（逐条打印原因）。
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptRepoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DEPENDENCY = 'zod'
const EXACT_SEMVER = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/u

function readText(path) {
  return readFileSync(path, 'utf8').replace(/^\uFEFF/, '')
}

// 读取 importers "." 下 dependencies.<name> 的 specifier / version（覆盖 pnpm 生成的固定格式）。
function parseImporterDependency(lockText, name) {
  const lines = lockText.replace(/\r\n/g, '\n').split('\n')
  let topSection = ''
  let importer = null
  let inDependencies = false
  let inDependency = false
  const found = { specifier: null, version: null }
  for (const line of lines) {
    if (line && !line.startsWith(' ')) {
      topSection = line.replace(/:.*$/, '')
      importer = null
      inDependencies = false
      inDependency = false
      continue
    }
    if (topSection !== 'importers') continue
    if (/^  \S.*:[ \t]*$/.test(line)) {
      importer = line.trim().replace(/:$/, '')
      inDependencies = false
      inDependency = false
      continue
    }
    if (importer !== '.') continue
    if (/^    \S.*:[ \t]*$/.test(line)) {
      inDependencies = line.trim() === 'dependencies:'
      inDependency = false
      continue
    }
    if (inDependencies && line === `      ${name}:`) {
      inDependency = true
      continue
    }
    if (inDependency) {
      const match = line.match(/^        (specifier|version):[ \t]*(.+?)[ \t]*$/)
      if (match) found[match[1]] = match[2]
      else if (/^      \S/.test(line)) inDependency = false
    }
  }
  return found
}

// packages 段中所有 zod@<version> 条目（pnpm 生成格式：两空格缩进、以冒号结尾）。
function packageVersions(lockText) {
  return [...lockText.matchAll(/^ {2}zod@([^\s:]+):[ \t]*$/gm)].map((match) => match[1])
}

// 取出 packages 段中指定包的块，用于读取 integrity。
function packageBlock(lockText, name, version) {
  const lines = lockText.replace(/\r\n/g, '\n').split('\n')
  let inPackages = false
  let block = null
  for (const line of lines) {
    if (/^\S/.test(line)) {
      inPackages = line === 'packages:'
      if (block) break
      continue
    }
    if (!inPackages) continue
    if (/^ {2}\S/.test(line)) {
      if (block) break
      if (line.trim().replace(/:$/, '') === `${name}@${version}`) block = []
      continue
    }
    if (block) block.push(line)
  }
  return block ? block.join('\n') : null
}

// 读取 lockfile settings 段的简单键值（pnpm 生成格式为 "  key: value"）。
function lockSetting(lockText, key) {
  const lines = lockText.replace(/\r\n/g, '\n').split('\n')
  let inSettings = false
  for (const line of lines) {
    if (/^\S/.test(line)) {
      inSettings = line === 'settings:'
      continue
    }
    if (!inSettings) continue
    const match = line.match(/^ {2}([A-Za-z0-9_-]+):[ \t]*(.+?)[ \t]*$/)
    if (match && match[1] === key) return match[2]
  }
  return null
}

/**
 * 校验 package.json、pnpm-lock.yaml、pnpm-workspace.yaml 与已安装测试环境是否一致。
 * @param {{ root?: string }} [options]
 * @returns {{ failures: string[], notes: string[] }}
 */
export function checkDependencyAlignment({ root = scriptRepoRoot } = {}) {
  const repoRoot = resolve(root)
  const failures = []
  const notes = []
  const ok = (message) => notes.push(`  ok   ${message}`)
  const fail = (message) => failures.push(message)

  // 1) package.json 精确固定声明
  let pkg = null
  const pkgPath = join(repoRoot, 'package.json')
  if (!existsSync(pkgPath)) {
    fail(`缺少 package.json：${pkgPath}`)
  } else {
    try {
      pkg = JSON.parse(readText(pkgPath))
    } catch (error) {
      fail(`package.json 不是合法 JSON：${error.message}`)
    }
  }
  const declared = pkg?.dependencies?.[DEPENDENCY]
  if (pkg && (typeof declared !== 'string' || !EXACT_SEMVER.test(declared))) {
    fail(`dependencies.${DEPENDENCY} 必须精确固定为 x.y.z（不允许 ^、~ 或范围），实际 ${JSON.stringify(declared)}`)
  } else if (pkg) {
    ok(`package.json 精确固定 ${DEPENDENCY}@${declared}`)
  }

  // 2) pnpm-lock.yaml 与声明一致
  const lockPath = join(repoRoot, 'pnpm-lock.yaml')
  let lockText = null
  if (!existsSync(lockPath)) {
    fail('缺少 pnpm-lock.yaml：请用 pnpm install --lockfile-only 生成并提交')
  } else {
    lockText = readText(lockPath)
    const lockfileVersion = lockText.match(/^lockfileVersion:[ \t]*['"]?([0-9.]+)['"]?[ \t]*$/m)?.[1] ?? null
    if (!lockfileVersion || !/^9\./.test(lockfileVersion)) fail(`pnpm-lock.yaml 的 lockfileVersion 应为 9.x，实际 ${lockfileVersion ?? '缺失'}`)
    else ok(`pnpm-lock.yaml lockfileVersion ${lockfileVersion}`)
  }
  if (lockText && typeof declared === 'string') {
    const importer = parseImporterDependency(lockText, DEPENDENCY)
    if (importer.specifier !== declared) fail(`pnpm-lock.yaml importer 的 ${DEPENDENCY} specifier=${importer.specifier ?? '缺失'}，与 package.json 声明的 ${declared} 不一致`)
    if (importer.version !== declared) fail(`pnpm-lock.yaml importer 的 ${DEPENDENCY} version=${importer.version ?? '缺失'}，与 package.json 声明的 ${declared} 不一致`)
    if (importer.specifier === declared && importer.version === declared) ok(`pnpm-lock.yaml importer 固定 ${DEPENDENCY}@${declared}`)
    const versions = [...new Set(packageVersions(lockText))]
    if (versions.length !== 1 || versions[0] !== declared) {
      fail(`pnpm-lock.yaml packages 中的 ${DEPENDENCY} 版本集应为 [${declared}]，实际 [${versions.join(', ') || '空'}]`)
    } else {
      const block = packageBlock(lockText, DEPENDENCY, declared)
      const integrity = block?.match(/integrity:[ \t]*(sha512-[A-Za-z0-9+/=]+)/)?.[1] ?? null
      if (!integrity) fail(`pnpm-lock.yaml 的 ${DEPENDENCY}@${declared} 缺少 sha512 integrity（锁文件须由 pnpm 生成，不能手写版本号）`)
      else ok(`pnpm-lock.yaml 仅记录 ${DEPENDENCY}@${declared}（sha512 integrity 已固定）`)
    }
  }

  // 3) peer 安装策略：宿主提供 peerDependencies，lockfile 不得尝试解析/安装它们
  const workspacePath = join(repoRoot, 'pnpm-workspace.yaml')
  if (!existsSync(workspacePath)) {
    fail('缺少 pnpm-workspace.yaml（需设置 autoInstallPeers: false，避免 pnpm 解析/安装宿主提供的 peerDependencies）')
  } else {
    const workspaceText = readText(workspacePath)
    const value = workspaceText.match(/^autoInstallPeers:[ \t]*(true|false)[ \t]*(?:#.*)?$/m)?.[1] ?? null
    if (value !== 'false') fail(`pnpm-workspace.yaml 必须设置 autoInstallPeers: false（实际 ${value ?? '缺失'}），否则 frozen-lockfile 与锁文件配置不一致`)
    else ok('pnpm-workspace.yaml autoInstallPeers: false（peerDependencies 由宿主提供）')
  }
  if (lockText) {
    const lockAuto = lockSetting(lockText, 'autoInstallPeers')
    if (lockAuto !== 'false') fail(`pnpm-lock.yaml settings.autoInstallPeers 应为 false，实际 ${lockAuto ?? '缺失'}；请用 pnpm install --lockfile-only 重新生成`)
    else ok('pnpm-lock.yaml settings 与 pnpm-workspace.yaml 一致')
  }

  // 4) 已安装测试环境与声明一致
  const installedPath = join(repoRoot, 'node_modules', DEPENDENCY, 'package.json')
  if (!existsSync(installedPath)) {
    fail(`未找到已安装的 ${DEPENDENCY}（node_modules/${DEPENDENCY}/package.json）：无法确认声明版本与测试环境一致；请先安装测试依赖`)
  } else {
    let installed = null
    try {
      installed = JSON.parse(readText(installedPath)).version ?? null
    } catch (error) {
      fail(`node_modules/${DEPENDENCY}/package.json 不可读：${error.message}`)
    }
    if (installed !== null && typeof declared === 'string') {
      if (installed !== declared) fail(`已安装测试环境 ${DEPENDENCY}@${installed} 与 package.json 声明的 ${declared} 不一致`)
      else ok(`已安装测试环境 ${DEPENDENCY}@${installed} 与声明一致`)
    }
  }

  return { failures, notes }
}

function main(argv) {
  const rootFlag = argv.indexOf('--root')
  const root = rootFlag >= 0 ? resolve(argv[rootFlag + 1] ?? '') : scriptRepoRoot
  const result = checkDependencyAlignment({ root })
  console.log(result.notes.join('\n'))
  if (result.failures.length === 0) {
    console.log('\nPASS: 依赖声明、pnpm-lock.yaml 与已安装测试环境一致')
  } else {
    console.log('\nFAIL:')
    for (const line of result.failures) console.log(`  - ${line}`)
    process.exitCode = 1
  }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : null
const isMain = invokedPath !== null && fileURLToPath(import.meta.url).toLowerCase() === invokedPath.toLowerCase()
if (isMain) main(process.argv.slice(2))
