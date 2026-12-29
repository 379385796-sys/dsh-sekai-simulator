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
import { buildSourceCorrespondence } from './release-correspondence.mjs'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repoPkg = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'))
const args = process.argv.slice(2)
const valueOf = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null }
const dir = valueOf('--dir') ? resolve(valueOf('--dir')) : join(repo, 'release')
const version = valueOf('--version') ?? repoPkg.version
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
    // 构建标识与包体身份（A06）：已冻结的 v1.1.2 锁保留兼容核验（有 name/build/host，无 sourceCorrespondence）；
    // 当前候选版本（含 v1.1.3）必须提供全套身份字段与 sourceCorrespondence 实算一致，不进入 legacy 分支。
    const legacyLock = version === '1.1.2' && !lock.sourceCorrespondence
    if (legacyLock) {
      ok('旧 v1.1.2 发布锁：按历史字段核验（无 sourceCorrespondence，不比对当前源 package.json 哈希）')
      if (lock.name !== repoPkg.name) fail(`lock.name=${lock.name}，期望 ${repoPkg.name}`)
      if (lock.build !== `phase06-v${version}`) fail(`lock.build=${lock.build}，期望 phase06-v${version}`)
      if (lock.host?.desktop !== repoPkg.engines?.dsh) fail(`lock.host.desktop=${lock.host?.desktop}，期望 engines.dsh=${repoPkg.engines?.dsh}`)
      if (lock.name === repoPkg.name && lock.build === `phase06-v${version}` && lock.host?.desktop === repoPkg.engines?.dsh) ok(`构建标识 ${lock.build}，包 ${lock.name}@${version}，宿主 ${lock.host.desktop}`)
    } else {
      if (lock.name !== repoPkg.name) fail(`lock.name=${lock.name}，期望 ${repoPkg.name}`)
      if (lock.build !== `phase06-v${version}`) fail(`lock.build=${lock.build}，期望 phase06-v${version}`)
      if (lock.host?.desktop !== repoPkg.engines?.dsh) fail(`lock.host.desktop=${lock.host?.desktop}，期望 engines.dsh=${repoPkg.engines?.dsh}`)
      if (lock.name === repoPkg.name && lock.build === `phase06-v${version}` && lock.host?.desktop === repoPkg.engines?.dsh) ok(`构建标识 ${lock.build}，包 ${lock.name}@${version}，宿主 ${lock.host.desktop}`)
      if (!lock.sourceCorrespondence || typeof lock.sourceCorrespondence !== 'object') fail('lock 缺少 sourceCorrespondence（tgz↔工作树对应关系）')
      else {
        const corr = lock.sourceCorrespondence
        const corrPath = join(dir, `SOURCE_CORRESPONDENCE-${version}.json`)
        if (!existsSync(corrPath)) fail(`缺少 ${corrPath}`)
        else {
          try {
            const fileDoc = JSON.parse(readFileSync(corrPath, 'utf8').replace(/^\uFEFF/, ''))
            if (JSON.stringify(fileDoc) !== JSON.stringify(corr)) fail('SOURCE_CORRESPONDENCE 文件与 lock.sourceCorrespondence 不一致')
            else ok(`SOURCE_CORRESPONDENCE-${version}.json 与 lock 内嵌对应关系一致`)
          } catch (error) {
            fail(`SOURCE_CORRESPONDENCE 无法解析：${error instanceof Error ? error.message : String(error)}`)
          }
        }
        const baseline = corr.git?.baseline ?? '6b0c955'
        const { correspondence: recomputed, mismatches } = buildSourceCorrespondence(tgzPath, { repo, baseline })
        for (const line of mismatches) fail(`工作树↔tarball 实算不一致：${line}`)
        if (recomputed.tarballSha256 !== sha || corr.tarballSha256 !== sha) fail('sourceCorrespondence.tarballSha256 与实际不一致')
        if (recomputed.tarballBytes !== bytes.length || corr.tarballBytes !== bytes.length) fail('sourceCorrespondence.tarballBytes 与实际不一致')
        if (corr.entryCount !== recomputed.entryCount || corr.entries?.length !== recomputed.entryCount) fail(`sourceCorrespondence 条目数 ${corr.entryCount} != tarball 普通文件数 ${recomputed.entryCount}`)
        const keys = ['path', 'bytes', 'sha256', 'source', 'sourceBytes', 'sourceSha256', 'match']
        for (let i = 0; i < recomputed.entries.length; i += 1) {
          const expected = recomputed.entries[i]
          const recorded = corr.entries?.[i]
          if (!recorded || keys.some((key) => recorded[key] !== expected[key])) {
            fail(`sourceCorrespondence 条目 ${expected.path} 与当前实算不一致`)
            break
          }
        }
        if (!mismatches.length && JSON.stringify(corr.entries) === JSON.stringify(recomputed.entries)) {
          const normalized = recomputed.entries.filter((entry) => entry.match === 'pack-trailing-newline-normalized').length
          ok(`sourceCorrespondence 实算一致：${recomputed.entryCount} 个包内文件均来自当前工作树${normalized ? `（${normalized} 个 package.json 末尾换行规范化）` : ''}`)
          ok(`git 基线 ${corr.git?.baseline ?? '?'} / 构建时 HEAD ${String(corr.git?.head ?? '?').slice(0, 12)} dirty=${corr.git?.dirty}`)
        }
      }
    }
    // packageJsonSha256 校验对象 = TGZ 内 package/package.json 打包后字节；源码 package.json 单独以 sourcePackageJsonSha256 校验。
    try {
      const packagedSha = tarballEntrySha256(tgzPath, 'package/package.json')
      if (!lock.packageJsonSha256) fail('lock 缺少 packageJsonSha256')
      else if (lock.packageJsonSha256 !== packagedSha) fail(`lock.packageJsonSha256 与 tarball 内 package/package.json 不一致：${lock.packageJsonSha256} vs ${packagedSha}`)
      else ok(`tarball 内 package/package.json sha256 ${packagedSha.slice(0, 12)}…`)
    } catch (error) {
      fail(`无法核验 tarball 内 package/package.json：${error instanceof Error ? error.message : String(error)}`)
    }
    if (legacyLock) {
      ok('旧 v1.1.2 发布锁的 sourcePackageJsonSha256 记录的是当时源 package.json 哈希，不与当前工作树比对')
    } else if (!lock.sourcePackageJsonSha256) {
      fail('lock 缺少 sourcePackageJsonSha256')
    } else {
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
      if (!new RegExp(`^## +v${version.replace(/\./g, '\\.')}(?:\\s|$)`, 'm').test(text)) fail(`${changelog} 缺少 "## v${version}" 发行/候选章节标题`)
      if (!/^##\s+Stage 1/m.test(text) || !/^##\s+Stage 6/m.test(text)) fail(`${changelog} 缺少 Stage 1–6 演进章节`)
    }
    const install = join(repo, 'docs', 'INSTALL.zh-CN.md')
    if (!existsSync(install)) fail(`缺少文档：${install}`)
    else if (!readFileSync(install, 'utf8').includes(version)) fail(`${install} 未写入版本 ${version}`)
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
