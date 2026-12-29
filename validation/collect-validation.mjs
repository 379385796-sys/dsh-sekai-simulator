#!/usr/bin/env node
// Copy validation evidence only from the explicitly supplied isolated Home.
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'

const args = process.argv.slice(2)
const valueOf = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null }
const home = valueOf('--home')
const out = valueOf('--out')
if (!home || !out || !isAbsolute(home) || !isAbsolute(out)) throw new Error('需要绝对路径 --home <隔离 Home> --out <新证据目录>')
const root = resolve(home)
if (!existsSync(join(root, 'roleplay-lab', 'DO_NOT_USE_PRODUCTION.txt'))) throw new Error('目标没有隔离验收标记，拒绝采集')
if (existsSync(out)) throw new Error('--out 必须是新目录，避免覆盖证据')
mkdirSync(out, { recursive: true })
const profile = join(root, 'profiles', 'beta1-validation')
const pkgDir = join(profile, 'node_modules', '@local', 'dsh-sekai-simulator')
const copy = (source, name) => {
  if (existsSync(source)) cpSync(source, join(out, name), { recursive: true })
}
const readJson = path => {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}
const env = {
  DSH_HOME: root,
  XDG_CONFIG_HOME: join(root, 'xdg-config'),
  XDG_DATA_HOME: join(root, 'xdg-data'),
  XDG_STATE_HOME: join(root, 'xdg-state'),
  XDG_CACHE_HOME: join(root, 'xdg-cache'),
  BILI_CONFIG_FILE: join(root, 'billion-context.json'),
  BILI_SESSIONS_DIR: join(root, 'billion-data', 'sessions'),
  ACP_AUTO_UPDATE: '0', BILI_ADVISORY_CHECK: '0', BILI_RELEASE_NOTES_CHECK: '0',
  ELECTRON_RUN_AS_NODE: '1',
}
const exe = valueOf('--dsh-exe')
const bin = valueOf('--dsh-bin')
if (exe && bin) {
  const dump = spawnSync(exe, [bin, '--profile', 'beta1-validation', '--dump-config'], { env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  writeFileSync(join(out, 'dsh-dump-config.yml'), dump.stdout ?? '')
  writeFileSync(join(out, 'dsh-dump-stderr.txt'), dump.stderr ?? '')
}
copy(join(root, 'roleplay-lab'), 'sekai-data')
copy(join(root, 'memory-store'), 'memory-store')
copy(join(root, 'billion-data'), 'billion-data')
copy(join(root, 'xdg-state', 'billion-context'), 'billion-logs')
copy(join(root, 'billion-context.json'), 'billion-context.json')
copy(join(root, 'sessions'), 'dsh-sessions')
copy(join(profile, 'cordis.patch.yml'), 'cordis.patch.yml')
const manifest = {
  schema: 'sekai-beta1-validation-evidence-v1',
  collectedAt: new Date().toISOString(),
  host: { dshDesktop: '0.2.2-rc.5' },
  plugins: {
    sekai: readJson(join(pkgDir, 'package.json'))?.version ?? null,
    billionContext: readJson(join(profile, 'node_modules', 'billion-context', 'package.json'))?.version ?? null,
    memory: readJson(join(profile, 'node_modules', '@restregular', 'dsh-memory', 'package.json'))?.version ?? null,
  },
  sourceHome: root,
  secrets: '本包不含凭据；采集物可能含私人故事、请求、会话及维护消息，仅限本地脱敏审查，不得直接公开。',
  note: '采集的是隔离环境副本，不包含生产 DSH Home。数据库是时点副本，不复用运行中源库哈希。',
}
writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
const files = []
function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) walk(path)
    else if (entry.isFile()) files.push(path)
  }
}
walk(out)
const hashes = files.map(path => `${createHash('sha256').update(readFileSync(path)).digest('hex')}  ${path.slice(out.length + 1).replaceAll('\\', '/')}`)
writeFileSync(join(out, 'SHA256SUMS.txt'), hashes.join('\n') + '\n')
console.log(JSON.stringify({ ok: true, out, files: files.length, plugins: manifest.plugins, warning: manifest.secrets }, null, 2))
