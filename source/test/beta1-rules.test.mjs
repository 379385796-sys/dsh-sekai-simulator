import test from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { compatibleRulePack, loadRulePack, requireValidRules, ruleRequestRefusal } from '../rule-pack.js'

const root = fileURLToPath(new URL('../../', import.meta.url))
const current = join(root, 'production-rules')
const legacy = join(root, 'legacy-production-rules')
const cli = fileURLToPath(new URL('../deploy-production-rules.mjs', import.meta.url))
const names = ['manifest.json', ...JSON.parse(readFileSync(join(current, 'manifest.json'), 'utf8')).files.map(file => file.path)]
const legacyNames = ['manifest.json', ...JSON.parse(readFileSync(join(legacy, 'manifest.json'), 'utf8')).files.map(file => file.path)]

function copyPack(source, target, list = names) {
  mkdirSync(target, { recursive: true })
  for (const name of list) copyFileSync(join(source, name), join(target, name))
}

function isolated(t) {
  const temp = realpathSync(tmpdir())
  const dir = mkdtempSync(join(temp, 'sekai-r2-rules-'))
  t.after(() => {
    const resolved = realpathSync(dir)
    assert.equal(dirname(resolved), temp)
    assert.match(basename(resolved), /^sekai-r2-rules-/)
    rmSync(resolved, { recursive: true, force: true })
  })
  return dir
}

test('R2-R1 新编译包自包含，Formal 恢复跨轮且 7 条必查，Pure 采用新版停止纪律', () => {
  const pack = loadRulePack(current, 'production-r3')
  requireValidRules(pack, 'formal', true)
  requireValidRules(pack, 'pure', true)
  assert.equal(pack.modes.formal.includes('同一节点的跨轮处理'), true)
  assert.equal(pack.modes.formal.includes('必查（7 条，每轮）'), true)
  assert.equal(/必查（6\s*条/.test(pack.modes.formal), false)
  assert.equal(pack.modes.formal.includes('Instant RE'), true)
  assert.equal(pack.modes.formal.includes('人物因果完整性'), true)
  assert.equal(pack.modes.pure.includes('角色间互动自主，不设停轮点'), true)
  assert.equal(pack.modes.pure.includes('戏剧节点停止'), false)
  assert.equal(pack.modes.pure.includes('同一节点不重复截回'), true)
  assert.equal(pack.seedText.includes('生成即写回'), false)
  assert.equal(pack.seedText.includes('不得自动写入权威场景状态'), true)
  assert.equal(pack.files.some(file => /总则|指南|调用表|种子卡/u.test(file.path)), false)
})

test('R2-R2 旧 production 官方包仍可加载与回退，但不能冒充新策略', () => {
  const pack = loadRulePack(legacy, 'production')
  requireValidRules(pack, 'formal', true)
  requireValidRules(pack, 'pure', true)
  assert.equal(pack.modes.formal.includes('同一节点的跨轮处理'), false)
  assert.equal(loadRulePack(current, 'production').issue.problem, 'wrong-pack')
  const fallback = compatibleRulePack(legacy, 'production-r3')
  assert.equal(fallback.policy, 'production')
  requireValidRules(fallback.pack, 'formal', true)
  assert.equal(loadRulePack(legacy, 'production-r3').issue.problem, 'wrong-pack')
})

test('R2-R3 新包部署不覆盖旧用户规则，重复部署保持原子不变', t => {
  const dir = isolated(t)
  const data = join(dir, 'isolated')
  mkdirSync(data)
  const result = () => spawnSync(process.execPath, [cli, '--source', current, '--isolated-data-dir', data], { encoding: 'utf8' })
  const first = result()
  assert.equal(first.status, 0, first.stderr)
  assert.equal(JSON.parse(first.stdout).status, 'deployed')
  const target = join(data, 'rules')
  const before = readdirSync(target).sort().map(name => [name, readFileSync(join(target, name))])
  copyPack(legacy, target, legacyNames)
  const legacyBefore = readdirSync(target).sort().map(name => [name, readFileSync(join(target, name))])
  const second = result()
  assert.equal(second.status, 1)
  assert.match(second.stderr, /保留原目录/)
  assert.deepEqual(readdirSync(target).sort().map(name => [name, readFileSync(join(target, name))]), legacyBefore)
  assert.notDeepEqual(legacyBefore, before)
  // 旧规则仍可用于回退，部署失败没有删除、改写或混入新文本。
  const pack = loadRulePack(target, 'production')
  requireValidRules(pack, 'formal', true)
  assert.equal(pack.modes.formal.includes('同一节点的跨轮处理'), false)
})

test('R2-R4 显式确认升级会完整备份旧官方规则，再替换新包；自定义规则仍拒绝', t => {
  const dir = isolated(t)
  const data = join(dir, 'isolated')
  const target = join(data, 'rules')
  copyPack(legacy, target, legacyNames)
  const oldSnapshot = readdirSync(target).sort().map(name => [name, readFileSync(join(target, name))])
  const refused = spawnSync(process.execPath, [cli, '--source', current, '--isolated-data-dir', data], { encoding: 'utf8' })
  assert.equal(refused.status, 1)
  assert.deepEqual(readdirSync(target).sort().map(name => [name, readFileSync(join(target, name))]), oldSnapshot)
  const upgraded = spawnSync(process.execPath, [cli, '--source', current, '--isolated-data-dir', data, '--upgrade'], { encoding: 'utf8' })
  assert.equal(upgraded.status, 0, upgraded.stderr)
  const body = JSON.parse(upgraded.stdout)
  assert.equal(body.upgraded, true)
  assert.ok(body.backupPath && existsSync(join(body.backupPath, 'manifest.json')))
  assert.deepEqual(readdirSync(body.backupPath).sort().map(name => [name, readFileSync(join(body.backupPath, name))]), oldSnapshot)
  const pack = loadRulePack(target, 'production-r3')
  requireValidRules(pack, 'formal', true)
  // 自定义/未知包即使加 --upgrade 也不会被覆盖。
  writeFileSync(join(target, 'author-note.txt'), 'keep me')
  const customRefused = spawnSync(process.execPath, [cli, '--source', current, '--isolated-data-dir', data, '--upgrade'], { encoding: 'utf8' })
  assert.equal(customRefused.status, 1)
  assert.equal(readFileSync(join(target, 'author-note.txt'), 'utf8'), 'keep me')
})

test('R2-R5 Formal 请求包含新运行规则原文，篡改仍拒发', t => {
  const pack = loadRulePack(current, 'production-r3')
  const messages = [{ role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: pack.modes.formal }] }]
  assert.equal(ruleRequestRefusal(pack, 'formal', false, messages), null)
  const tamperedMessages = [{ role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: pack.modes.formal.replace('同一节点的跨轮处理', '被删除的跨轮处理') }] }]
  assert.equal(ruleRequestRefusal(pack, 'formal', false, tamperedMessages).detail.problem, 'request-rules-mismatch')
  const tampered = join(isolated(t), 'rules')
  copyPack(current, tampered)
  writeFileSync(join(tampered, names[1]), readFileSync(join(tampered, names[1]), 'utf8') + ' ')
  assert.equal(loadRulePack(tampered, 'production-r3').modeIssues.formal.problem, 'file-hash-mismatch')
})
