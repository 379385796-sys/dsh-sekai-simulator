import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context, Service } from '@deepseek-ai/cordis'
import { RoleplayLabService } from '../index.js'
import { normalizeOpening } from '../opening-materials.js'

/**
 * Beta 2 最终小缺陷修复的定向测试（零 Provider）：
 *   1. 开局分区原文已经在首轮消息里送过，世界/时间补充块不得再把同一段注入一次；
 *   2. 通信来源校验比对的是本轮装配的在场角色，字段取不到时不能再退化成空数组，
 *      否则每一轮都会误报 request-recording-source-drift。
 */

const parse = input => input
const CARD = { id: 'anna', name: '八奈见杏菜', goal: '把社团活动室的零食账算清楚。' }

async function makeService() {
  const ctx = new Context()
  class Sessions extends Service {
    constructor(c) { super(c, 'sessions') }
    get() { return undefined }
    list() { return [] }
  }
  new Sessions(ctx)
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-final-fixes-'))
  const service = new RoleplayLabService(ctx, { dataDir, contextLifecycle: true }, () => ({ active: [] }))
  service.sessionPreset = () => ({ available: true, preset: 'roleplay-lab' })
  await service.start()
  mkdirSync(join(dataDir, 'cards'), { recursive: true })
  writeFileSync(join(dataDir, 'cards', `${CARD.id}.md`), `# 角色卡：${CARD.name}\n\n## 目标\n- ${CARD.goal}\n`, 'utf8')
  service.reloadCards()
  return { service, dataDir }
}

test('BETA2-F13 opening partitions are not injected a second time as world/time context', async () => {
  const { service } = await makeService()
  const opening = normalizeOpening({
    continuation: '', files: [], rawPrompt: '', attachments: [], viewpoint: '',
    sections: {
      background: '澜川市老城区',
      opening: '夜里下雨。',
      placeTime: '2025-12-05 22:40｜澜川市老城区河湾路',
      specialWorld: '原作优先：没有超自然力量。',
      materialDirectives: '出场人物的角色卡和身体卡根据推演需要自行查找读取。',
    },
    settings: {},
  }, 'formal', parse)
  const created = await service.createStory({ title: '去重', mode: 'formal', opening, cardIds: [CARD.id], viewpointCardId: CARD.id })
  const parts = service.promptPartsForStory(created.story.id, { query: '' })
  assert.ok(parts)
  assert.ok(!parts.worldContext.includes('原作优先：没有超自然力量。'), '世界补充已被开局原文覆盖，不应重复注入')
  assert.ok(!parts.worldContext.includes('2025-12-05 22:40｜澜川市老城区河湾路'), '时间分区已被开局原文覆盖，不应重复注入')
  assert.ok(!parts.worldContext.includes('出场人物的角色卡和身体卡根据推演需要自行查找读取。'), '读取要求不应重复注入')
})

test('BETA2-F14 evidence cards reflect the assembled cast, not the standby pool', async () => {
  const { service } = await makeService()
  const { createHash } = await import('node:crypto')
  const text = '# 角色卡：八奈见杏菜\n\n## 目标\n- 把社团活动室的零食账算清楚。\n'
  const file = { name: '八奈见杏菜_角色卡.md', source: 'fixture', kind: 'character', text, normalizedText: text, sha256: createHash('sha256').update(text).digest('hex') }
  const opening = normalizeOpening({ continuation: '', files: [file], rawPrompt: '', attachments: [], viewpoint: file.sha256, sections: { opening: '开场。' }, settings: {} }, 'formal', parse)
  const created = await service.createStory({ title: '通信来源', mode: 'formal', opening })
  const parts = service.promptPartsForStory(created.story.id, { query: '' })
  assert.equal(parts.evidenceInputs.cards.length, 1)
  assert.equal(parts.evidenceInputs.cards[0].sha256, file.sha256)
  assert.equal(parts.evidenceInputs.cards[0].name, '八奈见杏菜')
})
