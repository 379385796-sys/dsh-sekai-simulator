import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { checkDependencyAlignment } from '../../scripts/check-dependencies.mjs'

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
const scriptsDir = join(repoRoot, 'scripts')
const declaredZod = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')).dependencies?.zod

const ZOD_INTEGRITY = 'sha512-4UmzQUF5fxvfcYHlbjBmejU+w+hbDnWFx4aS8kBx7nPBHcO2SqPbpAG8snbdg+Xse4pRefR98hgjFgIMCI/UhA=='
const ENV_TEST_SOURCE = [
  "import assert from 'node:assert/strict'",
  "import { existsSync } from 'node:fs'",
  "import test from 'node:test'",
  "test('gate injects required env', () => {",
  "  assert.equal(process.env.SEKAI_RULE_INTEGRITY_TEST, '1')",
  "  assert.ok(process.env.D1B_RUNTIME_REQUIRE, 'D1B_RUNTIME_REQUIRE must be set')",
  '  assert.equal(existsSync(process.env.D1B_RUNTIME_REQUIRE), true)',
  '  const normalized = process.env.D1B_RUNTIME_REQUIRE.replace(/\\\\/g, "/")',
  "  assert.ok(normalized.endsWith('/node_modules/@deepseek-ai/dsh-llm/package.json'), normalized)",
  '})',
  '',
].join('\n')
const FAIL_TEST_SOURCE = [
  "import assert from 'node:assert/strict'",
  "import test from 'node:test'",
  "test('intentional failure for gate test', () => assert.equal(1, 2))",
  '',
].join('\n')
const MARKER_TEST_SOURCE = [
  "import { writeFileSync } from 'node:fs'",
  "import { fileURLToPath } from 'node:url'",
  "import test from 'node:test'",
  "test('writes a marker if the suite actually runs', () => {",
  "  writeFileSync(fileURLToPath(new URL('../../ran.marker', import.meta.url)), 'ran')",
  '})',
  '',
].join('\n')

function makeTempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function write(path, content) {
  writeFileSync(path, content, 'utf8')
}

// 生成仅含依赖三件套的最小仓库夹具，用于验证 check-dependencies.mjs 的正反例。
function makeDependencyFixture(t, options = {}) {
  const {
    declared = '4.6.6',
    lockSpecifier = declared,
    lockVersion = declared,
    packageEntry = declared,
    installed = declared,
    lockAuto = 'false',
    workspace = 'autoInstallPeers: false\n',
    includeLock = true,
    integrity = ZOD_INTEGRITY,
    includeInstalled = true,
  } = options
  const dir = makeTempDir(t, 'sekai-phase03-deps-')
  write(join(dir, 'package.json'), JSON.stringify({ name: 'sekai-phase03-deps-fixture', version: '0.0.0', private: true, dependencies: { zod: declared } }, null, 2) + '\n')
  if (workspace !== null) write(join(dir, 'pnpm-workspace.yaml'), workspace)
  if (includeLock) {
    const lock = [
      "lockfileVersion: '9.0'",
      '',
      'settings:',
      `  autoInstallPeers: ${lockAuto}`,
      '  excludeLinksFromLockfile: false',
      '',
      'importers:',
      '',
      '  .:',
      '    dependencies:',
      '      zod:',
      `        specifier: ${lockSpecifier}`,
      `        version: ${lockVersion}`,
      '',
      'packages:',
      '',
      `  zod@${packageEntry}:`,
      integrity ? `    resolution: {integrity: ${integrity}}` : '    resolution: {}',
      '',
      'snapshots:',
      '',
      `  zod@${packageEntry}: {}`,
      '',
    ].join('\n')
    write(join(dir, 'pnpm-lock.yaml'), lock)
  }
  if (includeInstalled) {
    mkdirSync(join(dir, 'node_modules', 'zod'), { recursive: true })
    write(join(dir, 'node_modules', 'zod', 'package.json'), JSON.stringify({ name: 'zod', version: installed, license: 'MIT' }) + '\n')
  }
  return dir
}

// 最小发布门禁夹具：真实 lockfile/workspace 配置 + 假 zod/dsh-llm 安装 + 合成测试。
function makeGateFixture(t, { failure = false, marker = false, missingDsh = false } = {}) {
  const dir = makeTempDir(t, 'sekai-phase03-gate-')
  copyFileSync(join(repoRoot, 'pnpm-lock.yaml'), join(dir, 'pnpm-lock.yaml'))
  copyFileSync(join(repoRoot, 'pnpm-workspace.yaml'), join(dir, 'pnpm-workspace.yaml'))
  write(join(dir, 'package.json'), JSON.stringify({ name: 'sekai-phase03-gate-fixture', version: '0.0.0', private: true, type: 'module', dependencies: { zod: declaredZod } }, null, 2) + '\n')
  mkdirSync(join(dir, 'node_modules', 'zod'), { recursive: true })
  write(join(dir, 'node_modules', 'zod', 'package.json'), JSON.stringify({ name: 'zod', version: declaredZod, license: 'MIT' }) + '\n')
  if (!missingDsh) {
    mkdirSync(join(dir, 'node_modules', '@deepseek-ai', 'dsh-llm'), { recursive: true })
    write(join(dir, 'node_modules', '@deepseek-ai', 'dsh-llm', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-llm', version: '0.4.0-rc.1' }) + '\n')
  }
  const testDir = join(dir, 'source', 'test')
  mkdirSync(testDir, { recursive: true })
  if (marker) write(join(testDir, 'a-marker.test.mjs'), MARKER_TEST_SOURCE)
  else write(join(testDir, 'a-env.test.mjs'), ENV_TEST_SOURCE)
  if (failure) write(join(testDir, 'b-fail.test.mjs'), FAIL_TEST_SOURCE)
  return dir
}

function runPowerShellGate(root) {
  // 当前测试进程自身跑在 `node --test` 的 worker 中，会带 NODE_TEST_CONTEXT；
  // 若透传给门禁再启动的 `node --test`，Node 会判定为递归调用并跳过执行。门禁应模拟真实构建环境。
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  return spawnSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', join(scriptsDir, 'release-test-gate.ps1'),
    '-RepoRoot', root,
    '-NodeExe', process.execPath,
  ], { cwd: repoRoot, encoding: 'utf8', timeout: 120000, env })
}

// ---- T-03: release build test gate -------------------------------------------------

test('PHASE03-T03-R1 build-release.ps1 invokes the full test gate before staging/packaging and has no bypass or recursive delete', () => {
  const build = readFileSync(join(scriptsDir, 'build-release.ps1'), 'utf8')
  const gate = readFileSync(join(scriptsDir, 'release-test-gate.ps1'), 'utf8')

  const gateCall = build.search(/release-test-gate\.ps1/)
  const outDirCreate = build.search(/New-Item[^\r\n]*\$OutDir/)
  const stageCreate = build.search(/New-Item[^\r\n]*\$stage/)
  const pack = build.search(/&\s*\$node\s+\$pnpm\s+pack\b/)
  assert.ok(gateCall >= 0, 'build-release.ps1 必须调用 release-test-gate.ps1')
  assert.ok(outDirCreate >= 0 && stageCreate >= 0, 'build-release.ps1 应仍创建输出目录与独立暂存目录')
  assert.ok(pack >= 0, 'build-release.ps1 应仍调用 pnpm pack')
  assert.ok(gateCall < outDirCreate, '测试门禁必须在创建输出目录之前执行')
  assert.ok(gateCall < stageCreate, '测试门禁必须在创建暂存目录之前执行')
  assert.ok(gateCall < pack, '测试门禁必须在 pnpm pack 之前执行')
  assert.doesNotMatch(build, /-SkipTests?\b/i, '不得提供跳过测试的开关')
  assert.doesNotMatch(build, /-Recurse\b/i, '构建脚本不得递归删除目录')
  assert.doesNotMatch(build, /git\s+(?:push|tag)\b|git\s+tag\b/i, '构建脚本不得推送或打标签')

  // 门禁 helper：固定完整套件、串行、必需 env、失败即终止，且不提供过滤/跳过。
  assert.match(gate, /SEKAI_RULE_INTEGRITY_TEST\s*=\s*["']1["']/)
  assert.match(gate, /D1B_RUNTIME_REQUIRE\s*=\s*\$d1bRuntime/)
  assert.match(gate, /Join-Path\s+\$repo\s+"node_modules\\@deepseek-ai\\dsh-llm\\package\.json"/)
  assert.match(gate, /&\s*\$NodeExe\s+--test\s+--test-reporter=tap\s+--test-concurrency=1\s+@testFiles/)
  assert.match(gate, /source\\test/)
  assert.match(gate, /Where-Object\s*\{\s*\$_.Name\s+-like\s+"\*\.test\.mjs"\s*\}/)
  assert.match(gate, /if\s*\(\s*\$testCode\s*-ne\s*0\s*\)\s*\{\s*throw/)
  assert.match(gate, /check-dependencies\.mjs"\)\s+--root\s+\$repo/)
  assert.doesNotMatch(gate, /--test-name-pattern|--test-skip-pattern|--test-only|SkipTests?/i, '门禁不得按名称过滤或跳过测试')
  assert.doesNotMatch(gate, /Remove-Item[^\r\n]*-Recurse/i, '门禁不得递归删除目录')
  assert.doesNotMatch(gate, /ForEach-Object\s+-Parallel/i, '门禁必须保持确定性串行执行')
})

test('PHASE03-T03-R2 release gate runs the full serial suite with required env and passes a green fixture', { skip: process.platform !== 'win32' }, t => {
  const root = makeGateFixture(t)
  const result = runPowerShellGate(root)
  const output = result.stdout + result.stderr
  assert.equal(result.status, 0, output)
  assert.match(output, /test gate : dependency alignment preflight/)
  assert.match(output, /test gate : 1 files \(full source\/test\/\*\.test\.mjs suite, serial\)/)
  assert.match(output, /# tests 1/)
  assert.match(output, /# pass 1/)
  assert.match(output, /test gate : PASS/)
  assert.equal(existsSync(join(root, 'release')), false, '门禁本身不得创建 release 目录')
})

test('PHASE03-T03-R3 release gate fails closed on a red suite before any package artifacts exist', { skip: process.platform !== 'win32' }, t => {
  const root = makeGateFixture(t, { failure: true })
  const result = runPowerShellGate(root)
  const output = result.stdout + result.stderr
  assert.notEqual(result.status, 0, '测试失败时门禁必须非零退出')
  assert.match(output, /# pass 1/)
  assert.match(output, /# fail 1/)
  assert.match(output, /test gate: full source\/test\/\*\.test\.mjs suite failed \(exit 1\); no package was produced/)
  assert.equal(existsSync(join(root, 'release')), false, '失败时不得创建 release 目录或 tarball')
})

test('PHASE03-T03-R4 release gate aborts on dependency preflight failure without running tests', { skip: process.platform !== 'win32' }, t => {
  const root = makeGateFixture(t, { marker: true })
  const pkgPath = join(root, 'package.json')
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  pkg.dependencies.zod = '4.4.3'
  write(pkgPath, JSON.stringify(pkg, null, 2) + '\n')
  const result = runPowerShellGate(root)
  const output = result.stdout + result.stderr
  assert.notEqual(result.status, 0)
  assert.match(output, /test gate: dependency alignment check failed/)
  assert.equal(existsSync(join(root, 'ran.marker')), false, '依赖不一致时不得启动测试套件')
})

test('PHASE03-T03-R5 release gate fails closed when D1B_RUNTIME_REQUIRE target is missing', { skip: process.platform !== 'win32' }, t => {
  const root = makeGateFixture(t, { missingDsh: true })
  const result = runPowerShellGate(root)
  const output = result.stdout + result.stderr
  assert.notEqual(result.status, 0)
  assert.match(output, /test gate: missing /)
  assert.match(output, /@deepseek-ai\\dsh-llm\\packag/)
})

// ---- T-04: zod declaration / lockfile / installed env alignment --------------------

test('PHASE03-T04-R1 zod is pinned exactly and package.json, pnpm-lock.yaml, pnpm-workspace.yaml and installed zod agree', () => {
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'))
  const lock = readFileSync(join(repoRoot, 'pnpm-lock.yaml'), 'utf8')
  const workspace = readFileSync(join(repoRoot, 'pnpm-workspace.yaml'), 'utf8')
  const installed = JSON.parse(readFileSync(join(repoRoot, 'node_modules', 'zod', 'package.json'), 'utf8')).version

  assert.match(declaredZod, /^\d+\.\d+\.\d+$/, 'zod 必须精确固定为 x.y.z（不允许 ^、~ 或范围）')
  assert.equal(pkg.dependencies.zod, declaredZod)
  assert.equal(installed, declaredZod, '已安装测试环境 zod 必须等于声明版本')
  assert.match(lock, new RegExp(`^      zod:\\n        specifier: ${declaredZod.replace(/\./g, '\\.')}\\n        version: ${declaredZod.replace(/\./g, '\\.')}$`, 'm'))
  assert.match(lock, new RegExp(`^  zod@${declaredZod.replace(/\./g, '\\.')}:$`, 'm'))
  assert.match(lock, /integrity: sha512-[A-Za-z0-9+/=]+/)
  assert.match(lock, /^  autoInstallPeers: false$/m)
  assert.match(workspace, /^autoInstallPeers: false$/m)

  const result = checkDependencyAlignment({ root: repoRoot })
  assert.deepEqual(result.failures, [])
  assert.ok(result.notes.some(note => note.includes(`zod@${declaredZod}`)))
  assert.ok(result.notes.some(note => note.includes('已安装测试环境')))
})

test('PHASE03-T04-R2 check-dependencies.mjs and check-package.mjs --dependencies-only both pass on the repo', () => {
  const deps = spawnSync(process.execPath, [join(scriptsDir, 'check-dependencies.mjs')], { cwd: repoRoot, encoding: 'utf8' })
  assert.equal(deps.status, 0, deps.stderr || deps.stdout)
  assert.match(deps.stdout, new RegExp(`zod@${declaredZod.replace(/\./g, '\\.')}`))
  assert.match(deps.stdout, /PASS/)

  const pkgCheck = spawnSync(process.execPath, [join(scriptsDir, 'check-package.mjs'), '--dependencies-only'], { cwd: repoRoot, encoding: 'utf8' })
  assert.equal(pkgCheck.status, 0, pkgCheck.stderr || pkgCheck.stdout)
  assert.match(pkgCheck.stdout, /package\.json 精确固定 zod@/)
  assert.match(pkgCheck.stdout, /PASS/)
})

test('PHASE03-T04-R3 dependency alignment fails closed on drift, ranges, missing lock state and missing installed zod', t => {
  const cases = [
    { name: 'range instead of exact pin', options: { declared: '^4.6.6', lockSpecifier: '^4.6.6' }, expect: /精确固定/ },
    { name: 'installed differs from declared', options: { installed: '4.4.3' }, expect: /已安装测试环境 zod@4\.4\.3.*4\.6\.6/ },
    { name: 'lock specifier/version lag package.json', options: { declared: '4.4.3', lockSpecifier: '4.6.6', lockVersion: '4.6.6', packageEntry: '4.6.6', installed: '4.6.6' }, expect: /importer 的 zod specifier/ },
    { name: 'lock importer version differs', options: { lockVersion: '4.4.3' }, expect: /importer 的 zod version/ },
    { name: 'lock packages contain another zod version', options: { packageEntry: '4.4.3' }, expect: /版本集应为 \[4\.6\.6\]/ },
    { name: 'lock entry lacks integrity', options: { integrity: null }, expect: /缺少 sha512 integrity/ },
    { name: 'missing lockfile', options: { includeLock: false }, expect: /缺少 pnpm-lock\.yaml/ },
    { name: 'missing workspace peer policy', options: { workspace: null }, expect: /缺少 pnpm-workspace\.yaml/ },
    { name: 'lockfile autoInstallPeers mismatch', options: { lockAuto: 'true' }, expect: /settings\.autoInstallPeers 应为 false/ },
    { name: 'installed zod missing', options: { includeInstalled: false }, expect: /未找到已安装的 zod/ },
  ]
  for (const item of cases) {
    const root = makeDependencyFixture(t, item.options)
    const result = checkDependencyAlignment({ root })
    assert.ok(result.failures.length > 0, `${item.name} 应报告失败`)
    assert.ok(result.failures.some(failure => item.expect.test(failure)), `${item.name} 的失败信息不符：${JSON.stringify(result.failures)}`)
  }
})

test('PHASE03-T04-R4 dependency checker CLI exits non-zero on tampered root', t => {
  const root = makeDependencyFixture(t, { declared: '4.4.3', lockSpecifier: '4.6.6', lockVersion: '4.6.6', packageEntry: '4.6.6', installed: '4.6.6' })
  const result = spawnSync(process.execPath, [join(scriptsDir, 'check-dependencies.mjs'), '--root', root], { cwd: repoRoot, encoding: 'utf8' })
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.match(result.stdout, /FAIL/)
  assert.match(result.stdout, /importer 的 zod specifier/)
})
