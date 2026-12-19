import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { RoleplayLabService } from '../index.js'

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))

// Stage 6 发布清理：合成测试人物卡只能留在开发夹具，正式运行环境不得自动部署。
test('STAGE6-R1 fresh data dir boots with empty cards/rules and never seeds synthetic test cards', async t => {
  const root = mkdtempSync(join(tmpdir(), 'sekai-stage6-release-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dataDir = join(root, 'roleplay-lab')
  const service = new RoleplayLabService(new Context(), { dataDir, ruleIntegrity: 'production-r3' }, () => ({ active: [] }))
  await service.start()
  assert.deepEqual(readdirSync(join(dataDir, 'cards')), [], '空白数据目录不得自动写入任何人物卡（含 Phase 1 合成测试卡）')
  assert.deepEqual(readdirSync(join(dataDir, 'rules')), [], '正式规则策略下不得自动播种开发合成规则')
  assert.equal(existsSync(join(dataDir, 'cards', 'orin.md')), false)
})

test('STAGE6-R2 synthetic Phase 1 card lives only in dev fixture, outside packaging whitelist', () => {
  assert.equal(existsSync(join(repoRoot, 'source', 'cards')), false, 'source/cards 测试人物卡目录必须移除')
  const fixture = join(repoRoot, 'source', 'test', 'fixtures', 'cards', 'orin.md')
  assert.equal(existsSync(fixture), true, '历史 Phase 1 人物卡应保留在开发测试夹具中')
  assert.match(readFileSync(fixture, 'utf8'), /PHASE1-CARD-START/u)
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'))
  assert.equal((pkg.files ?? []).some(pattern => String(pattern).includes('cards')), false, '发布文件白名单不得包含 source/cards')
  // 包白名单检查脚本必须显式拒绝 source/cards 与人物卡文件，防止未来回退。
  const check = readFileSync(join(repoRoot, 'scripts', 'check-package.mjs'), 'utf8')
  assert.match(check, /source\\\/cards\\\//u)
  assert.match(check, /PHASE1-CARD/u)
  // 运行时代码不得再引用合成测试人物卡种子目录。
  const index = readFileSync(join(repoRoot, 'source', 'index.js'), 'utf8')
  assert.equal(index.includes('SEED_CARDS_DIR'), false)
  assert.equal(index.includes("join(PLUGIN_ROOT, 'cards')"), false)
})
