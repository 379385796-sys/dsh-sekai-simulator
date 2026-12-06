import test from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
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

function copyPack(source, target) {
  mkdirSync(target, { recursive: true })
  for (const name of names) copyFileSync(join(source, name), join(target, name))
}

function isolated(t) {
  const temp = realpathSync(tmpdir())
  const dir = mkdtempSync(join(temp, 'sekai-beta1-rules-'))
  t.after(() => {
    const resolved = realpathSync(dir)
    assert.equal(dirname(resolved), temp)
    assert.match(basename(resolved), /^sekai-beta1-rules-/)
    rmSync(resolved, { recursive: true })
  })
  return dir
}

test('BETA1-R1 新默认包包含同一节点跨轮语义，纯角色模式不受影响', () => {
  const pack = loadRulePack(current, 'production-beta1')
  requireValidRules(pack, 'formal', true)
  requireValidRules(pack, 'pure', true)
  assert.ok(pack.modes.formal.includes('同一节点的跨轮处理'))
  assert.ok(pack.modes.formal.includes('不得仅因内容更具体、情绪更强而自动当作新信号再次截回'))
  assert.ok(pack.modes.formal.includes('沉默、拒绝、回避、暂缓'))
  assert.ok(pack.modes.formal.includes('局部处理中一旦出现真回球，立即停止'))
  assert.equal(pack.modes.pure.includes('同一节点的跨轮处理'), false)
})

test('BETA1-R2 旧生产包仍可加载并回退，新包不能直接冒充旧策略', () => {
  const pack = loadRulePack(legacy, 'production')
  requireValidRules(pack, 'formal', true)
  requireValidRules(pack, 'pure', true)
  assert.equal(pack.modes.formal.includes('同一节点的跨轮处理'), false)
  assert.equal(loadRulePack(current, 'production').issue.problem, 'wrong-pack')
  assert.equal(loadRulePack(legacy, 'production-beta1').issue.problem, 'wrong-pack')
})

test('BETA1-R3 新包部署不覆盖旧用户规则，重复部署保持原子不变', t => {
  const dir = isolated(t)
  const data = join(dir, 'isolated')
  mkdirSync(data)
  const result = () => spawnSync(process.execPath, [cli, '--source', current, '--isolated-data-dir', data], { encoding: 'utf8' })
  const first = result()
  assert.equal(first.status, 0, first.stderr)
  assert.equal(JSON.parse(first.stdout).status, 'deployed')
  const target = join(data, 'rules')
  const before = readdirSync(target).sort().map(name => [name, readFileSync(join(target, name))])
  copyPack(legacy, target)
  const legacyBefore = readdirSync(target).sort().map(name => [name, readFileSync(join(target, name))])
  assert.deepEqual(legacyBefore.map(([name]) => name), before.map(([name]) => name))
  const second = result()
  assert.equal(second.status, 1)
  assert.match(second.stderr, /已有 rules 与锁定生产包不同，保留原目录/)
  assert.deepEqual(readdirSync(target).sort().map(name => [name, readFileSync(join(target, name))]), legacyBefore)
  // 旧规则仍可用于回退，部署失败没有删除、改写或混入新文本。
  const pack = loadRulePack(target, 'production')
  requireValidRules(pack, 'formal', true)
  assert.equal(pack.modes.formal.includes('同一节点的跨轮处理'), false)
})

test('BETA1-R4 旧默认配置升级后沿用完整旧包，显式新策略与损坏规则不放松', t => {
  const dir = join(isolated(t), 'rules')
  copyPack(legacy, dir)
  const upgraded = compatibleRulePack(dir, 'production-beta1')
  assert.equal(upgraded.policy, 'production')
  requireValidRules(upgraded.pack, 'formal', true)
  const explicit = compatibleRulePack(dir, 'production')
  assert.equal(explicit.policy, 'production')
  requireValidRules(explicit.pack, 'pure', true)
  writeFileSync(join(dir, names[1]), 'tampered')
  const damaged = compatibleRulePack(dir, 'production-beta1')
  assert.equal(damaged.policy, 'production')
  assert.equal(damaged.pack.modeIssues.formal.problem, 'file-hash-mismatch')
  assert.throws(() => requireValidRules(damaged.pack, 'formal', true), /E_RULE_INTEGRITY|file-hash-mismatch/)
})

test('BETA1-R5 formal 请求包含新规则原文，篡改仍拒发', t => {
  const pack = loadRulePack(current, 'production-beta1')
  const messages = [{ role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: pack.modes.formal }] }]
  assert.equal(ruleRequestRefusal(pack, 'formal', false, messages), null)
  const legacyMessages = [{ role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: pack.modes.formal.replace('同一节点的跨轮处理', '被删除的跨轮处理') }] }]
  assert.equal(ruleRequestRefusal(pack, 'formal', false, legacyMessages).detail.problem, 'request-rules-mismatch')
  const tampered = join(isolated(t), 'rules')
  copyPack(current, tampered)
  writeFileSync(join(tampered, names[1]), readFileSync(join(tampered, names[1]), 'utf8') + ' ')
  assert.equal(loadRulePack(tampered, 'production-beta1').modeIssues.formal.problem, 'file-hash-mismatch')
})
