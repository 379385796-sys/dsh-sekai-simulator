import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { RoleplayLabService } from '../index.js'
import { loadRulePack, requireValidRules } from '../rule-pack.js'

function setup(t, { empty = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'sekai-beta2-rules-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dataDir = join(root, 'roleplay-lab')
  mkdirSync(dataDir, { recursive: true })
  if (empty) mkdirSync(join(dataDir, 'rules'))
  const service = new RoleplayLabService(new Context(), { dataDir, ruleIntegrity: 'production-beta1' }, () => ({ active: [] }))
  return { root, dataDir, service }
}

test('BETA2-R1 fresh install is explicit before confirmed deployment, then both modes validate', async t => {
  const { service, dataDir } = setup(t)
  await service.start()
  const before = service.ruleReadiness()
  assert.equal(before.valid, false)
  assert.equal(before.state, 'empty')
  assert.equal(before.canDeploy, true)
  assert.equal(before.issue.problem, 'missing')
  const deployed = service.deployDefaultRules()
  assert.equal(deployed.status, 'deployed')
  assert.equal(deployed.readiness.valid, true)
  assert.deepEqual(deployed.readiness.extraFiles, [], 'manifest mode references are not undeclared extra files')
  writeFileSync(join(dataDir, 'rules', 'author-note.txt'), 'keep this unrelated file')
  const extra = service.ruleReadiness()
  assert.equal(extra.valid, true)
  assert.deepEqual(extra.extraFiles, ['author-note.txt'])
  assert.equal(readFileSync(join(dataDir, 'rules', 'author-note.txt'), 'utf8'), 'keep this unrelated file')
  const pack = loadRulePack(join(dataDir, 'rules'), 'production-beta1')
  requireValidRules(pack, 'formal', true)
  requireValidRules(pack, 'pure', true)
  assert.equal(service.deployDefaultRules().status, 'unchanged')
  assert.deepEqual(readdirSync(dataDir).filter(name => name.includes('staging')), [])
})

test('BETA2-R2 an existing empty directory is deployable only through the explicit service action', async t => {
  const { service } = setup(t, { empty: true })
  await service.start()
  assert.equal(service.ruleReadiness().state, 'empty')
  assert.equal(service.deployDefaultRules().readiness.valid, true)
})

test('BETA2-R3 non-empty user rules and their bytes are never overwritten', async t => {
  const { service, dataDir } = setup(t, { empty: true })
  const marker = join(dataDir, 'rules', 'author-note.txt')
  writeFileSync(marker, 'keep me')
  await service.start()
  const readiness = service.ruleReadiness()
  assert.equal(readiness.valid, false)
  assert.equal(readiness.canDeploy, false)
  assert.throws(() => service.deployDefaultRules(), /已有内容未改动/)
  assert.equal(readFileSync(marker, 'utf8'), 'keep me')
  assert.equal(readdirSync(join(dataDir, 'rules')).length, 1)
})

test('BETA2-R4 symlink rules directory is not an implicit deployment target', async t => {
  const { service, dataDir, root } = setup(t)
  mkdirSync(join(root, 'elsewhere'))
  const { symlinkSync } = await import('node:fs')
  symlinkSync(join(root, 'elsewhere'), join(dataDir, 'rules'), 'junction')
  await service.start()
  assert.equal(service.ruleReadiness().canDeploy, false)
  assert.throws(() => service.deployDefaultRules(), /已有内容未改动/)
})
