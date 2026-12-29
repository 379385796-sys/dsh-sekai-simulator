import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'

import { RoleplayLabService } from '../index.js'
import { WORLD_SCHEMA, buildWorldContext } from '../world.js'

const CARDS = [{ id: 'linlan', name: '林岚' }]

async function makeService(t) {
  const ctx = new Context()
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-w02-world-query-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const service = new RoleplayLabService(ctx, { dataDir, ruleIntegrity: 'production-r3' }, () => ({ active: [] }))
  await service.start()
  service.deployDefaultRules()
  return { service, dataDir }
}

test('W-02 scene seed query is not author input: query time words do not suspend temporal conditions', async (t) => {
  const { service, dataDir } = await makeService(t)
  const { story } = await service.createStory({
    title: 'W-02 查询与作者输入分离', mode: 'formal', cardIds: CARDS.map(card => card.id),
    viewpointCardId: null, playerCardId: null, stage2: { enabled: true },
    opening: { continuation: '', rawPrompt: '开始', sections: {}, files: [], settings: {}, attachments: [] },
  })
  const storyId = story.id
  await service.updateScene(storyId, {
    time: '傍晚', location: '玉林巷口', presence: { status: 'listed', names: ['林岚'] },
  })
  writeFileSync(join(service.storyDir(storyId), 'world.json'), JSON.stringify({
    schema: WORLD_SCHEMA,
    version: 1,
    time: { mode: 'unspecified', phase: 'evening' },
    places: [
      { id: 'place-alley', name: '玉林巷口', brief: '巷口有一棵老槐树，雨天容易积水。', enabled: true },
      { id: 'place-umbrella', name: '修伞铺', brief: '修伞铺门口挂着一只旧灯箱，傍晚会亮。', enabled: true },
    ],
    entries: [
      { id: 'entry-evening', order: 1, text: '傍晚时分巷口的店铺陆续亮灯。', when: { phase: ['evening'] }, enabled: true },
    ],
  }), 'utf8')

  // 工具 query 含时间推进词，但它只是模型查询词：不得停用傍晚条目，也不得声称作者本拍写到时间。
  const tool = service.sceneSeedToolPayload({ storyId, query: '第二天早上 修伞铺 灯箱' })
  assert.equal(tool.worldAnchor.time.conditionsActive, true)
  assert.ok(tool.worldAnchor.briefs.some(brief => String(brief).includes('修伞铺')), '查询词仍可用于地点资料提示')

  // 直接验证纯装配：同一时间词放在 queryText 不改变时间条件，放在 authorText 才改变。
  const loaded = service.worldOf(storyId)
  const scene = service.getStory(storyId).scene
  const queried = buildWorldContext({ loaded, scene, authorText: '', queryText: '第二天早上 修伞铺', events: [] })
  assert.equal(queried.meta.time.conditionsActive, true)
  assert.ok(queried.text.includes('傍晚时分巷口的店铺陆续亮灯'))
  assert.equal(queried.text.includes('本拍作者写到了时间推进'), false)
  const authored = buildWorldContext({ loaded, scene, authorText: '第二天早上 修伞铺', events: [] })
  assert.equal(authored.meta.time.conditionsActive, false)
  assert.ok(authored.text.includes('本拍作者写到了时间推进'))
  assert.equal(authored.text.includes('傍晚时分巷口的店铺陆续亮灯'), false)

  // 同一个词出现在作者输入中时，才按既有行为停用旧时间条件。
  const parts = service.promptPartsForStory(storyId, { query: '第二天早上，我去修伞铺。' })
  assert.equal(parts.meta.worldEntries.find(entry => entry.id === 'entry-evening').included, false)
  assert.equal(parts.meta.worldTime.conditionsActive, false)
})
