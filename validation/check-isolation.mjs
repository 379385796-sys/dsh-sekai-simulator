#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'

const home = process.argv[process.argv.indexOf('--home') + 1]
const production = process.argv[process.argv.indexOf('--production') + 1]
if (!home || !production || !isAbsolute(home) || !isAbsolute(production)) {
  throw new Error('需要 --home <隔离 Home> --production <生产 DSH Home> 两个绝对路径')
}
const root = resolve(home)
const prod = resolve(production)
if (root === prod || root.startsWith(prod + '\\') || root.startsWith(prod + '/')) throw new Error('隔离 Home 位于生产 Home 内')
if (!existsSync(join(root, 'roleplay-lab', 'DO_NOT_USE_PRODUCTION.txt'))) throw new Error('缺少隔离验收标记')
const profile = join(root, 'profiles', 'beta1-validation')
const pkg = JSON.parse(readFileSync(join(profile, 'package.json'), 'utf8'))
const bundles = pkg.dsh?.profile?.bundles ?? []
for (const required of ['@local/dsh-sekai-simulator', 'billion-context', '@restregular/dsh-memory']) {
  if (!bundles.includes(required)) throw new Error('缺少验收 bundle：' + required)
}
const memoryStore = join(root, 'memory-store')
const billionSessions = join(root, 'billion-data', 'sessions')
if (memoryStore.startsWith(prod) || billionSessions.startsWith(prod)) throw new Error('插件数据目录指向生产')
console.log(JSON.stringify({ ok: true, home: root, production: prod, bundles, memoryStore, billionSessions }, null, 2))
