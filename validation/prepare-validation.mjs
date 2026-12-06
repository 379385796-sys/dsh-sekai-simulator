#!/usr/bin/env node
// Prepare a clean DSH Home without reading or copying the production profile.
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const pkgRoot = resolve(here, '..')
const args = process.argv.slice(2)
const valueOf = name => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : null
}
const home = valueOf('--home')
const suppliedTarball = valueOf('--tarball')
const node = valueOf('--node') ?? 'node'
const pnpm = valueOf('--pnpm')
if (!home || !isAbsolute(home)) throw new Error('必须提供绝对路径 --home <隔离 DSH Home>')
const root = resolve(home)
if (root === resolve(pkgRoot) || root === resolve(process.cwd())) throw new Error('隔离 Home 不能是插件源码目录或当前目录')
const productionHome = process.env.DSH_HOME ? resolve(process.env.DSH_HOME) : null
if (productionHome && (root === productionHome || root.startsWith(productionHome + '\\') || root.startsWith(productionHome + '/'))) {
  throw new Error('隔离 Home 不能等于或位于当前 DSH_HOME 内')
}
if (existsSync(root)) throw new Error('为保证可复现，--home 必须尚不存在；请使用新目录，不覆盖任何已有环境')
const profile = join(root, 'profiles', 'beta1-validation')
const data = join(root, 'roleplay-lab')
const pkgDir = join(profile, 'node_modules', '@local', 'dsh-sekai-simulator')
const marker = join(data, 'DO_NOT_USE_PRODUCTION.txt')
mkdirSync(profile, { recursive: true })
mkdirSync(data, { recursive: true })
writeFileSync(marker, 'This Home is for isolated SEKAI validation only.\n')

const tarball = suppliedTarball ? resolve(suppliedTarball) : join(pkgRoot, 'local-dsh-sekai-simulator-1.0.1-beta.1.tgz')
if (!existsSync(tarball)) throw new Error('找不到 Beta 1 tgz；用 --tarball 指定绝对路径，或先构建并复制到包根目录')
const profileJson = readFileSync(join(here, 'profile.template.json'), 'utf8')
  .replace('__SEKAI_TARBALL_FILE_URL__', 'file:' + tarball.replaceAll('\\', '/'))
writeFileSync(join(profile, 'package.json'), profileJson)
writeFileSync(join(profile, 'cordis.patch.yml'), readFileSync(join(here, 'cordis.template.yml'), 'utf8')
  .replace('__MEMORY_STORE_DIR__', join(root, 'memory-store').replaceAll('\\', '/')))
writeFileSync(join(profile, 'pnpm-workspace.yaml'), 'onlyBuiltDependencies: []\n')
// exFAT validation drives cannot create pnpm's default symlinks. Hoisted uses
// junctions/copies on Windows and keeps the validation Home self-contained.
writeFileSync(join(profile, '.npmrc'), 'node-linker=hoisted\n')
writeFileSync(join(root, 'billion-context.json'), readFileSync(join(here, 'billion-context.json')))

console.log('安装隔离依赖（SEKAI 本地包；Billion Context 0.1.218；Memory 0.47.0）…')
const installEnv = { ...process.env, npm_config_node_linker: 'hoisted' }
const result = pnpm
  ? spawnSync(node, [pnpm, '--dir', profile, '--config.node-linker=hoisted', 'install'], { stdio: 'inherit', env: installEnv })
  : spawnSync('pnpm', ['--dir', profile, '--config.node-linker=hoisted', 'install'], { stdio: 'inherit', shell: process.platform === 'win32', env: installEnv })
if (result.error) throw result.error
if (result.status !== 0) throw new Error(`pnpm install 失败：${result.status}`)
if (!existsSync(join(pkgDir, 'production-rules', 'manifest.json'))) throw new Error('SEKAI 新规则包未随 tgz 安装')
if (!existsSync(join(pkgDir, 'legacy-production-rules', 'manifest.json'))) throw new Error('旧规则回退包未随 tgz 安装')

const deploy = spawnSync(node, [
  join(pkgDir, 'source', 'deploy-production-rules.mjs'),
  '--source', join(pkgDir, 'production-rules'),
  '--isolated-data-dir', data,
], { encoding: 'utf8' })
if (deploy.status !== 0) {
  // An empty rules directory is created by first plugin startup. Preserve it as
  // an empty preflight artifact rather than deleting any user file.
  const rules = join(data, 'rules')
  if (existsSync(rules) && readdirSync(rules).length === 0) {
    renameSync(rules, join(data, 'rules-empty-before-validation'))
    const retry = spawnSync(node, [join(pkgDir, 'source', 'deploy-production-rules.mjs'), '--source', join(pkgDir, 'production-rules'), '--isolated-data-dir', data], { encoding: 'utf8' })
    if (retry.status !== 0) throw new Error(retry.stderr)
    console.log(retry.stdout.trim())
  } else throw new Error(deploy.stderr)
} else console.log(deploy.stdout.trim())
console.log(JSON.stringify({
  ok: true, home: root, profile: 'beta1-validation', dataDir: data,
  memoryStore: join(root, 'memory-store'),
  billionSessions: join(root, 'billion-data', 'sessions'),
  billionConfig: join(root, 'billion-context.json'),
  next: '按 validation/README.md 设置隔离环境变量并启动 DSH；不要复用生产 DSH Home。',
}, null, 2))
