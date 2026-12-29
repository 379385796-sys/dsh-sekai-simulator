import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { PUBLIC_HISTORICAL_IDS, envSecretValues, scanReleaseEntries, scanReleaseText } from '../../scripts/release-scan.mjs'

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
const read = (...parts) => readFileSync(join(repoRoot, ...parts), 'utf8')
const pkg = JSON.parse(read('package.json'))
const manifest = JSON.parse(read('scripts', 'release-test-manifest.json'))

test('PHASE04-A06-R1 release manifest pins the complete v1.1.3 suite and exactly the two authorized skips', () => {
  assert.equal(pkg.version, '1.1.3')
  assert.equal(pkg.engines.dsh, '0.4.0-rc.1')
  assert.equal(manifest.schema, 'sekai-release-test-manifest/1')
  assert.equal(manifest.version, pkg.version)
  assert.ok(Number.isInteger(manifest.minimumTotalTests) && manifest.minimumTotalTests >= 1330, 'minimumTotalTests must pin at least the v1.1.2 total')
  const onDisk = readdirSync(join(repoRoot, 'source', 'test'))
    .filter(name => name.endsWith('.test.mjs'))
    .sort()
    .map(name => `source/test/${name}`)
  assert.deepEqual([...manifest.testFiles].sort(), onDisk, 'manifest testFiles must equal the full source/test/*.test.mjs set')
  assert.equal(manifest.allowedSkips.length, 2, 'only the two authorized skips (M8-H, R2-FX2) may be skipped')
  assert.match(manifest.allowedSkips[0].name, /^M8-H /)
  assert.match(manifest.allowedSkips[1].name, /^R2-FX2 /)
  for (const skip of manifest.allowedSkips) {
    assert.ok(skip.name.length > 0 && skip.source.length > 0)
    assert.doesNotThrow(() => new RegExp(skip.reasonPattern))
    assert.doesNotMatch(skip.name, /#\s*(?:SKIP|TODO)/i)
  }
})

test('PHASE04-A06-R2 release test gate runs the full serial TAP suite and audits skips, todos and files fail-closed', () => {
  const gate = read('scripts', 'release-test-gate.ps1')
  assert.match(gate, /--test-concurrency=1/)
  assert.match(gate, /--test-reporter=tap/)
  assert.match(gate, /@testFiles/)
  assert.match(gate, /release-test-manifest\.json/)
  assert.match(gate, /Compare-Object/)
  assert.match(gate, /minimumTotalTests/)
  assert.match(gate, /unauthorized skip/)
  assert.match(gate, /unauthorized todo tests/)
  assert.match(gate, /no package was produced/)
  assert.match(gate, /allowedSkips\.Count -ne 2/)
  assert.match(gate, /observedSkips\.Count -ne \$countSkipped/)
  assert.match(gate, /missing release-test-manifest\.json/)
  // No skip/filter/bypass switch, no environment opt-out and no recursive delete in the gate.
  assert.doesNotMatch(gate, /\[switch\]/i)
  assert.doesNotMatch(gate, /\$Skip(?:Tests)?\b/i)
  assert.doesNotMatch(gate, /\$Filter\b/i)
  assert.doesNotMatch(gate, /Remove-Item[^\r\n]*-Recurse/i)
})

test('PHASE04-A06-R3 build-release runs the gate before packing, audits packages and refuses to overwrite same-version assets', () => {
  const build = read('scripts', 'build-release.ps1')
  const gateCall = build.indexOf('& (Join-Path $PSScriptRoot "release-test-gate.ps1")')
  const packCall = build.indexOf('& $node $pnpm pack --pack-destination $stage')
  assert.ok(gateCall > 0, 'build-release must invoke release-test-gate.ps1')
  assert.ok(packCall > 0, 'build-release must invoke pnpm pack into the staging dir')
  assert.ok(packCall > gateCall, 'the full test gate must run before packaging')
  assert.match(build, /if \(\$LASTEXITCODE -ne 0\) \{ throw "release test gate failed" \}/)
  assert.match(build, /refusing to overwrite existing release assets/)
  assert.match(build, /protectedNames = @\("local-dsh-sekai-simulator-\$version\.tgz", "release-lock-\$version\.json", "SOURCE_CORRESPONDENCE-\$version\.json"\)/)
  assert.match(build, /"scripts\/check-package\.mjs" --tarball \$tgz\.FullName --audit-out \$packageAuditOut/)
  assert.match(build, /"scripts\/release-correspondence\.mjs" \$tgz\.FullName --repo \$repo --baseline \$GitBaseline --out \$corrStagePath/)
  assert.match(build, /phase06-v\$version/)
  assert.match(build, /\$hostVersion = \$pkg\.engines\.dsh/)
  assert.match(build, /"scripts\/verify-release\.mjs" --dir \$OutDir --version \$version/)
  assert.ok(build.indexOf('"scripts/verify-release.mjs"') > packCall, 'verify-release must run after packaging')
  assert.doesNotMatch(build, /Remove-Item[^\r\n]*-Recurse/i)
})

test('PHASE04-A06-R4 privacy scan flags private paths, credentials and unknown historical IDs but allows the published ones', () => {
  const storyIds = PUBLIC_HISTORICAL_IDS.filter(item => item.kind === 'story-id').map(item => item.id)
  const uuids = PUBLIC_HISTORICAL_IDS.filter(item => item.kind === 'uuid').map(item => item.id)
  assert.equal(storyIds.length, 2, 'exactly two published historical story IDs are allowlisted')
  assert.equal(uuids.length, 2, 'exactly the two published UUIDs from the same lines are allowlisted')
  const publishedText = `已公开历史记录：${storyIds.join(' / ')} / ${uuids.join(' / ')}`
  const published = scanReleaseText('package/CHANGELOG.md', publishedText)
  assert.equal(published.hits.length, 0)
  assert.equal(published.allowed.length, 4)

  const unknownStory = 'story-20260101000000-abcdef'
  const unknownUuid = '11111111-2222-3333-4444-555555555555'
  const token = `sk-proj-${'A'.repeat(24)}`
  const dirty = `story=${unknownStory} uuid=${unknownUuid} home=C:\\Users\\alice\\sekai key=${token}`
  const scan = scanReleaseText('package/secret.md', dirty)
  const rules = scan.hits.map(hit => `${hit.kind}/${hit.rule}`)
  assert.ok(rules.includes('historical-id/story-id'), 'unknown story ID must be rejected')
  assert.ok(rules.includes('historical-id/uuid'), 'unknown UUID must be rejected')
  assert.ok(rules.includes('private-path/windows-user-profile'), 'private Windows user path must be rejected')
  assert.ok(rules.includes('credential/openai-style-key'), 'credential literal must be rejected')
  const masked = scan.hits.find(hit => hit.rule === 'openai-style-key')
  assert.ok(!masked.value.includes(token) && masked.value.includes('…'), 'credential matches must be masked in reports')
  assert.equal(scan.allowed.length, 0)
  assert.deepEqual(scanReleaseText('package/README.md', 'clean public text').hits, [])

  const secret = `Qq9${'Z'.repeat(16)}`
  const entries = new Map([
    ['package/README.md', Buffer.from(`leaked ${secret}`)],
    ['package/CHANGELOG.md', Buffer.from(publishedText)],
    ['package/assets/pic.webp', Buffer.from(token)],
  ])
  const entryScan = scanReleaseEntries(entries, { extraSecretValues: [secret, 'Qq9'] })
  assert.equal(entryScan.scannedEntries, 2, 'only text entries are scanned; binaries are skipped')
  assert.equal(entryScan.allowed.length, 4)
  assert.equal(entryScan.hits.length, 1)
  assert.equal(entryScan.hits[0].rule, 'process-env-secret-value')
  assert.ok(!entryScan.hits[0].value.includes(secret), 'environment secret values must never be echoed')
  assert.deepEqual(new Set(envSecretValues({ DEEPSEEK_API_KEY: secret, GITHUB_TOKEN: 'G'.repeat(20), ORDINARY_SETTING: 'O'.repeat(25), SHORT_TOKEN: 'short' })), new Set([secret, 'G'.repeat(20)]))
})

test('PHASE04-A06-R5 v1.1.3 docs mark an unreleased candidate and the frozen v1.1.2 release assets stay intact', () => {
  const changelog = read('CHANGELOG.md')
  assert.match(changelog, /^## v1\.1\.3 /m)
  assert.match(changelog, /^## v1\.1\.2 — Simulation Optimization（正式发行）$/m)
  const v3 = changelog.slice(changelog.indexOf('## v1.1.3'), changelog.indexOf('## v1.1.2 — Simulation Optimization（正式发行）'))
  assert.match(v3, /发行候选，尚未正式发行/)
  // 文档定稿：不得残留占位符；候选状态、产物指针与未完成真实验证必须如实说明（不虚构验收结论）。
  assert.doesNotMatch(v3, /LEAD-TODO|待回填|待填|待补/)
  assert.match(v3, /local-dsh-sekai-simulator-1\.1\.3\.tgz/)
  assert.match(v3, /包内文档不写自身 TGZ 的字节数或 SHA-256/)
  assert.ok(v3.includes('### 变更') && v3.includes('### 验证') && v3.includes('### 已知边界'))

  const readme = read('README.md')
  assert.match(readme, /v1\.1\.3 — 发行候选（尚未发行/)
  assert.match(readme, /v1\.1\.2 — Simulation Optimization（正式发行）/)
  const install = read('docs', 'INSTALL.zh-CN.md')
  assert.match(install, /^# SEKAI Simulator 1\.1\.3（发行候选）：/)
  assert.match(install, /v1\.1\.3 发行候选（尚未发行）/)
  const agents = read('AGENTS.md')
  assert.match(agents, /v1\.1\.3 为 Phase 04 发行候选，尚未发行/)
  assert.match(agents, /v1\.1\.2 — Simulation Optimization（正式发行；GitHub Release v1\.1\.2/)
  assert.match(agents, /v1\.1\.3 候选尚未生成正式资产/)

  // The v1.1.2 release assets are frozen: the published single-line checksum must still match the published tgz and lock.
  const sums = read('release', 'SHA256SUMS.txt').trim().split(/\r?\n/)
  assert.equal(sums.length, 1)
  assert.match(sums[0], /^[0-9a-f]{64}  local-dsh-sekai-simulator-1\.1\.2\.tgz$/)
  const tgzPath = join(repoRoot, 'release', 'local-dsh-sekai-simulator-1.1.2.tgz')
  assert.equal(existsSync(tgzPath), true)
  const tgzHash = createHash('sha256').update(readFileSync(tgzPath)).digest('hex')
  assert.equal(sums[0].split(/\s+/)[0], tgzHash)
  const lock112 = JSON.parse(read('release', 'release-lock-1.1.2.json'))
  assert.equal(lock112.version, '1.1.2')
  assert.equal(lock112.tarballSha256, tgzHash)
  assert.equal(lock112.build, 'phase06-v1.1.2')
})

test('PHASE04-A06-R6 package and release verification pin identity, dependencies, licenses, audit and source correspondence', () => {
  const check = read('scripts', 'check-package.mjs')
  for (const marker of ['release-scan.mjs', 'scanReleaseEntries', 'dependencyResolution', 'zod-LICENSE', '--audit-out', 'auditReport', 'tarballSha256', 'tarballBytes', 'THIRD_PARTY_NOTICES', 'package/package.json', 'whitelist', 'CHANGELOG', 'INSTALL.zh-CN']) {
    assert.ok(check.includes(marker), `check-package.mjs must enforce ${marker}`)
  }
  assert.match(check, /createRequire\(join\(root, 'package\.json'\)\)/, 'check-package must resolve dependencies from the real node_modules')
  assert.match(check, /requireFromRoot\.resolve\(/, 'check-package must resolve zod and peer packages from the repo')
  assert.match(check, /await import\('zod'\)/, 'check-package must actually import the bundled zod runtime')
  assert.match(check, /envSecretValues/)
  assert.match(check, /--dependencies-only/)
  assert.match(check, /scanReleaseEntries\(contents, \{ extraSecretValues: envSecretValues\(\) \}\)/)

  const verify = read('scripts', 'verify-release.mjs')
  for (const marker of ['SOURCE_CORRESPONDENCE', 'sourceCorrespondence', 'phase06-v', 'buildSourceCorrespondence', 'host.desktop', 'engines.dsh', 'tarballSha256', 'tarballBytes', 'CHANGELOG', 'INSTALL.zh-CN', 'package/package.json']) {
    assert.ok(verify.includes(marker), `verify-release.mjs must enforce ${marker}`)
  }
  assert.match(verify, /mismatches/, 'verify-release must fail when recomputed correspondence mismatches the lock')
  assert.match(verify, /sourcePackageJsonSha256/)
})
