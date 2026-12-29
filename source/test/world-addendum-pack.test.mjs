import test from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'

import { loadRulePack, loadWorldAddendum, WORLD_ADDENDUM_POLICY, ruleRequestRefusal } from '../rule-pack.js'
import { RoleplayLabService } from '../index.js'

const { SystemPrompt } = createRequire(process.env.D1B_RUNTIME_REQUIRE ?? new URL('../../package.json', import.meta.url))('@deepseek-ai/dsh-system-prompt')
const PRODUCTION_WORLD_DIR = fileURLToPath(new URL('../../production-world/', import.meta.url))
const PRODUCTION_RULES_DIR = fileURLToPath(new URL('../../production-rules/', import.meta.url))

function isolatedWorld(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sekai-world-addendum-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const name of ['manifest.json', 'world.runtime.txt', 'bridge.runtime.txt', 'input-permission.runtime.txt']) {
    cpSync(join(PRODUCTION_WORLD_DIR, name), join(dir, name))
  }
  return dir
}

test('production-world pack is pinned, complete and keeps R3 rules byte-identical', () => {
  const addendum = loadWorldAddendum(PRODUCTION_WORLD_DIR, WORLD_ADDENDUM_POLICY)
  assert.equal(addendum.issue, null)
  assert.equal(addendum.id, WORLD_ADDENDUM_POLICY.id)
  assert.equal(addendum.version, WORLD_ADDENDUM_POLICY.version)
  assert.equal(addendum.manifestSha256, WORLD_ADDENDUM_POLICY.manifestSha256)
  assert.ok(addendum.text.includes('## 1. 世界独立存在'))
  assert.ok(addendum.text.includes('## 9. 与 R3 / 工程边界'))
  assert.ok(!addendum.text.includes('未经作者明确确认为最终基线前，不作为生产运行准则生效'))
  assert.ok(addendum.text.includes('F-2') || addendum.text.includes('formal:39'))
  assert.ok(addendum.text.includes('《场景种子运行卡》是局部空间模块'))
  assert.ok(addendum.inputPermissionText.includes('本轮输入权限核对'))
  assert.ok(!addendum.inputPermissionText.includes('上方') && !addendum.inputPermissionText.includes('下方'))
  assert.ok(!addendum.inputPermissionText.includes('打电话求复职'))
  assert.ok(addendum.inputPermissionText.includes('不取消人物依自身性格、现态与处境自主行动的权利'))

  const r3 = loadRulePack(PRODUCTION_RULES_DIR, 'production-r3')
  assert.equal(r3.manifestSha256, 'a58e24fe01d1a951ad31bfa5a6097041d26d325b337dbd0d8f85cb1e27dac1a7')
  assert.equal(r3.issue, null)
})

test('tampered, missing or invalid world-addendum files fail closed', (t) => {
  const dir = isolatedWorld(t)
  const badWorld = join(dir, 'world.runtime.txt')
  writeFileSync(badWorld, readFileSync(badWorld, 'utf8').replace('## 1. 世界独立存在', '## 1. 世界独立不存在'), 'utf8')
  assert.equal(loadWorldAddendum(dir).issue.problem, 'file-hash-mismatch')
  assert.equal(loadWorldAddendum(dir).text, '')

  const good = isolatedWorld(t)
  rmSync(join(good, 'manifest.json'))
  assert.equal(loadWorldAddendum(good).issue.problem, 'missing')
  assert.equal(loadWorldAddendum(good).text, '')

  const badBridge = isolatedWorld(t)
  const bridge = join(badBridge, 'bridge.runtime.txt')
  writeFileSync(bridge, readFileSync(bridge, 'utf8') + 'EXTRA', 'utf8')
  assert.equal(loadWorldAddendum(badBridge).issue.problem, 'file-hash-mismatch')

  const badNote = isolatedWorld(t)
  const note = join(badNote, 'input-permission.runtime.txt')
  writeFileSync(note, readFileSync(note, 'utf8').replace('区分', '辨别'), 'utf8')
  assert.equal(loadWorldAddendum(badNote).issue.problem, 'file-hash-mismatch')
})

test('service exposes world addendum diagnostics without touching <dataDir>/rules', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-world-svc-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const service = new RoleplayLabService(new Context(), { dataDir, ruleIntegrity: 'production-r3' }, () => ({ active: [] }))
  await service.start()
  service.deployDefaultRules()
  assert.equal(service.worldAddendum.issue, null)
  assert.equal(service.status().worldAddendum.valid, true)
  assert.equal(service.ruleReadiness().worldAddendum.valid, true)
  assert.deepEqual(service.ruleReadiness().extraFiles, [])
  assert.equal(service.worldAddendumText(), service.worldAddendum.text)
  assert.equal(service.inputPermissionText(), service.worldAddendum.inputPermissionText)
})

test('outbound effective-section check verifies world addendum alongside R3 rules', async () => {
  const pack = loadRulePack(PRODUCTION_RULES_DIR, 'production-r3')
  const addendum = loadWorldAddendum(PRODUCTION_WORLD_DIR, WORLD_ADDENDUM_POLICY)
  const sp = new SystemPrompt(new Context(), SystemPrompt.Config({ includeHarnessIdentity: false }))
  sp.section({ name: 'roleplay-lab:rules', order: 100, interpolate: false, text: () => pack.modes.formal })
  sp.section({ name: 'roleplay-lab:world-addendum', order: 182, interpolate: false, text: () => addendum.text })
  const assembly = await sp.assemble()
  const text = assembly.sections.filter(s => s.retire !== true).map(s => s.text.trim()).filter(Boolean).join('\n\n')
  const message = { role: 'system', source: { kind: 'system-prompt', sections: [
    { name: 'roleplay-lab:rules', order: 100, state: 'active', contentIndex: 0 },
    { name: 'roleplay-lab:world-addendum', order: 182, state: 'active', contentIndex: 1 },
  ] }, content: [
    { type: 'text', text: pack.modes.formal.trim() },
    { type: 'text', text: addendum.text.trim() },
  ] }
  assert.equal(ruleRequestRefusal(pack, 'formal', false, [message], addendum), null)
  assert.equal(ruleRequestRefusal(pack, 'formal', false, [
    { ...message, content: [message.content[0], { type: 'text', text: addendum.text.trim() + '\nTAMPER' }] },
  ], addendum)?.detail?.problem, 'request-world-addendum-mismatch')
  assert.equal(ruleRequestRefusal(pack, 'formal', false, [{ ...message, source: { kind: 'system-prompt', sections: [message.source.sections[0]] } }], addendum)?.detail?.problem, 'request-world-addendum-mismatch')
  assert.ok(text.includes('世界模拟总则'))
})
