#!/usr/bin/env node
/**
 * 发布产物一致性校验（无第三方依赖）。
 * 校验：实际 tgz 字节数/SHA-256、release-lock、SHA256SUMS、README 与 CHANGELOG。
 * 任一不一致即非零退出；不修改任何文件。
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tarballEntrySha256 } from './tarball-entry-sha256.mjs'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const valueOf = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null }
const dir = valueOf('--dir') ? resolve(valueOf('--dir')) : join(repo, 'release')
const version = valueOf('--version') ?? JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).version
const failures = []
const notes = []
const fail = message => failures.push(message)
const ok = message => notes.push('  ok   ' + message)

const lockPath = join(dir, `release-lock-${version}.json`)
const sumsPath = join(dir, 'SHA256SUMS.txt')
if (!existsSync(lockPath)) fail(`缺少 ${lockPath}`)
if (!existsSync(sumsPath)) fail(`缺少 ${sumsPath}`)
if (failures.length === 0) {
  const lock = JSON.parse(readFileSync(lockPath, 'utf8').replace(/^\uFEFF/, ''))
  const tgzPath = join(dir, lock.tarball)
  if (!existsSync(tgzPath)) fail(`tarball 不存在：${tgzPath}`)
  else {
    const bytes = readFileSync(tgzPath)
    const sha = createHash('sha256').update(bytes).digest('hex')
    if (lock.version !== version) fail(`lock.version=${lock.version}，期望 ${version}`)
    if (lock.tarballBytes !== bytes.length) fail(`lock.tarballBytes=${lock.tarballBytes}，实际 ${bytes.length}`)
    if (lock.tarballSha256 !== sha) fail(`lock.tarballSha256 不一致：${lock.tarballSha256} vs ${sha}`)
    const sums = readFileSync(sumsPath, 'utf8').trim()
    if (sums !== `${sha}  ${lock.tarball}`) fail(`SHA256SUMS 不一致：${sums}`)
    else ok(`tarball ${lock.tarball} ${bytes.length} 字节 sha256 ${sha}`)
    // packageJsonSha256 校验对象 = TGZ 内 package/package.json 打包后字节；源码 package.json 单独以 sourcePackageJsonSha256 校验。
    try {
      const packagedSha = tarballEntrySha256(tgzPath, 'package/package.json')
      if (!lock.packageJsonSha256) fail('lock 缺少 packageJsonSha256')
      else if (lock.packageJsonSha256 !== packagedSha) fail(`lock.packageJsonSha256 与 tarball 内 package/package.json 不一致：${lock.packageJsonSha256} vs ${packagedSha}`)
      else ok(`tarball 内 package/package.json sha256 ${packagedSha.slice(0, 12)}…`)
    } catch (error) {
      fail(`无法核验 tarball 内 package/package.json：${error instanceof Error ? error.message : String(error)}`)
    }
    if (lock.sourcePackageJsonSha256) {
      const sourceSha = createHash('sha256').update(readFileSync(join(repo, 'package.json'))).digest('hex')
      if (lock.sourcePackageJsonSha256 !== sourceSha) fail('lock.sourcePackageJsonSha256 与仓库源 package.json 不一致')
      else ok(`仓库源 package.json sha256 ${sourceSha.slice(0, 12)}…`)
    }
    const worldManifestPath = join(repo, 'production-world', 'manifest.json')
    if (!existsSync(worldManifestPath)) fail('缺少 production-world/manifest.json')
    else {
      const worldBytes = readFileSync(worldManifestPath)
      const worldSha = createHash('sha256').update(worldBytes).digest('hex')
      const world = JSON.parse(worldBytes.toString('utf8'))
      if (!lock.worldAddendum || lock.worldAddendum.manifestSha256 !== worldSha) fail('lock.worldAddendum.manifestSha256 不一致')
      else ok(`世界附录 ${world.id}@${world.version} sha256 ${worldSha.slice(0, 12)}…`)
      if (lock.worldAddendum?.sectionTextSha256 !== world.sectionTextSha256) fail('lock.worldAddendum.sectionTextSha256 不一致')
      if (lock.worldAddendum?.sourceFrozenSha256 !== '6870e6ece8fa2954b321f638769373658bc39d68cc6614b832ce109a2113552f') fail('世界附录冻结源 SHA 不一致')
      for (const row of world.files ?? []) {
        const actual = createHash('sha256').update(readFileSync(join(repo, 'production-world', row.path))).digest('hex')
        if (row.sha256 !== actual) fail(`世界附录文件哈希不一致：${row.path}`)
        const lockFile = (lock.worldAddendum?.files ?? []).find(item => item.path === row.path)
        if (!lockFile || lockFile.sha256 !== actual) fail(`lock.worldAddendum 文件哈希不一致：${row.path}`)
      }
    }
    const manifest = readFileSync(join(repo, 'production-rules', 'manifest.json'), 'utf8')
    const manifestSha = createHash('sha256').update(manifest).digest('hex')
    if (lock.ruleManifestSha256 !== manifestSha) fail('lock.ruleManifestSha256 与仓库规则 manifest 不一致')
    else ok(`规则 manifest ${lock.rulePackId}@${lock.rulePackVersion} sha256 ${manifestSha.slice(0, 12)}…`)
    const expectedManifest = JSON.parse(manifest)
    if (lock.rulePackId !== expectedManifest.id || lock.rulePackVersion !== expectedManifest.version) fail('lock 规则身份与 manifest 不一致')
    const changelog = join(repo, 'CHANGELOG.md')
    const readme = join(repo, 'README.md')
    if (!existsSync(readme)) fail(`缺少文档：${readme}`)
    else {
      const text = readFileSync(readme, 'utf8')
      if (!text.includes(version)) fail(`${readme} 未写入版本 ${version}`)
      if (!text.includes('CHANGELOG.md')) fail(`${readme} 未链接 CHANGELOG.md`)
      if (!text.includes('docs/INSTALL.zh-CN.md')) fail(`${readme} 未链接 docs/INSTALL.zh-CN.md`)
    }
    if (!existsSync(changelog)) fail(`缺少文档：${changelog}`)
    else {
      const text = readFileSync(changelog, 'utf8')
      if (!text.includes(version)) fail(`${changelog} 未写入版本 ${version}`)
      if (!/^##\s+Stage 1/m.test(text) || !/^##\s+Stage 6/m.test(text)) fail(`${changelog} 缺少 Stage 1–6 演进章节`)
    }
    if (!failures.length) ok('README 版本/文档链接与 CHANGELOG Stage 1–6 章节一致；tarball 字节数、sha256 与 release-lock 一致')
  }
}
if (failures.length) {
  console.error('FAIL: 发布产物一致性校验失败')
  for (const line of failures) console.error('  - ' + line)
  process.exitCode = 1
} else {
  console.log(notes.join('\n'))
  console.log('PASS: 发布产物一致性校验通过')
}
