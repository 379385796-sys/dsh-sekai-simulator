/**
 * CA-01 回归：派生知识（knowledge.json）不是可信自证缓存。
 *
 * 1. sceneSeedToolPayload / narrativeFactView 必须与记忆主链路使用同一份
 *    经当前账本新鲜度校验的知识视图，缺失/陈旧/损坏的 knowledge.json 下
 *    不得让受限叙事原文绕过秘密视角裁剪，且只读工具不得重建写盘。
 * 2. knowledgeView 不得信任调用方塞入的 assembly.knowledge / assembly.ledger；
 *    只有版本、故事、账本水位、语义修订/开关/条数、事件数与当前权威状态一致
 *    才可接受。
 * 3. settleStory / autopilotHost 的直接 readKnowledge 路径同样使用新鲜视图；
 *    后台观察点保持只读。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'

import { RoleplayLabService } from '../index.js'
import { appendEvent, buildTurnEvent } from '../store.js'

const CARDS = [{ id: 'alice', name: '爱丽丝' }, { id: 'bob', name: '鲍勃' }]
const SECRET = '保险箱密码是4721'
const SECRET_PROSE = `书房里只亮着一盏台灯。爱丽丝低声念出${SECRET}，随后把纸条折好。`
const PUBLIC_PROSE = '窗台上的风铃在夜风里响了两声。'
const QUERY = '保险箱 密码 4721 风铃 夜风'

async function makeService(t) {
  const ctx = new Context()
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-context-knowledge-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const service = new RoleplayLabService(ctx, { dataDir, ruleIntegrity: 'production-r3' }, () => ({ active: [] }))
  await service.start()
  service.deployDefaultRules()
  return { service, dataDir }
}

/** 作者设定爱丽丝知情、鲍勃被排除；叙事视角为鲍勃。 */
async function setupStory(t) {
  const { service } = await makeService(t)
  const { story } = await service.createStory({
    title: 'CA-01 知识新鲜度', mode: 'formal', cardIds: ['alice', 'bob'], viewpointCardId: 'bob',
    playerCardId: null, stage2: { enabled: true },
    opening: { continuation: '', rawPrompt: '开始', sections: {}, files: [], settings: {}, attachments: [] },
  })
  const storyId = story.id
  const dir = service.storyDir(storyId)
  await service.updateScene(storyId, {
    time: '夜里 23:10', location: '上锁的书房', presence: { status: 'listed', names: ['爱丽丝', '鲍勃'] },
  })
  appendEvent(dir, {
    id: 'e-author-secret', seq: 1, storyId, kind: 'author', authority: 'author', derivation: 'author-edit',
    status: 'committed', summary: '作者设定秘密', facts: [{ proposition: SECRET }],
    knowledgeEffects: [{ who: 'alice', proposition: SECRET, source: 'witnessed' }],
    secretFrom: ['bob'], evidence: {},
  })
  appendEvent(dir, buildTurnEvent({
    storyId, sessionId: 's-secret-view', turnSeq: 1, messageSeq: 23, assistantText: SECRET_PROSE, authorText: '',
  }))
  appendEvent(dir, buildTurnEvent({
    storyId, sessionId: 's-public-view', turnSeq: 2, messageSeq: 29, assistantText: PUBLIC_PROSE, authorText: '',
  }))
  return { service, storyId, dir }
}

const knowledgePath = dir => join(dir, 'knowledge.json')

/** 构造一份“陈旧但结构合法”的缓存：水位停在秘密尚未进入认知的时刻，且不含任何事实。 */
function writeStaleKnowledge(dir, freshRaw) {
  const stale = JSON.parse(freshRaw)
  stale.facts = []
  stale.perceptions = []
  stale.beliefs = []
  stale.rebuiltFrom = { ...stale.rebuiltFrom, ledgerSeq: 1, events: 1, semanticPasses: 0 }
  writeFileSync(knowledgePath(dir), JSON.stringify(stale), 'utf8')
  return readFileSync(knowledgePath(dir), 'utf8')
}

test('CA-01 sceneSeedToolPayload：缺失/陈旧/损坏 knowledge.json 不泄漏受限叙事原文，且只读不写盘', async (t) => {
  const { service, storyId, dir } = await setupStory(t)
  // 先让主链路落一份新鲜认知，确认正常路径下秘密已被视角裁剪。
  const fresh = service.knowledgeView(storyId)
  const secretFact = fresh.facts.find(fact => fact.proposition === SECRET)
  assert.ok(secretFact, '账本中的作者秘密事实应被派生')
  assert.ok(secretFact.secretFrom.includes('bob'))
  const freshRaw = readFileSync(knowledgePath(dir), 'utf8')

  const baseline = service.sceneSeedToolPayload({ storyId, query: QUERY })
  assert.equal(JSON.stringify(baseline).includes('4721'), false, '新鲜认知下不得注入秘密原文')
  const baselineHits = service.narrativeFactView(storyId, { query: QUERY }).hits
  assert.ok(baselineHits.some(hit => hit.text.includes('风铃')), '公开叙事证据应正常召回，用于证明不是整段丢弃')

  // 1) knowledge.json 缺失：旧实现用 `readKnowledge(dir) ?? {}` 会让秘密事实不可见、原文被当作公开历史。
  rmSync(knowledgePath(dir), { force: true })
  const seedMissing = service.sceneSeedToolPayload({ storyId, query: QUERY })
  assert.equal(JSON.stringify(seedMissing).includes('4721'), false, '缺失 knowledge.json 时不得泄漏秘密原文')
  assert.equal(existsSync(knowledgePath(dir)), false, '只读场景种子工具不得重建写盘 knowledge.json')

  // 2) knowledge.json 陈旧（结构合法但水位/事实落后）：必须按当前账本在内存重建视图，且不改写陈旧缓存字节。
  writeFileSync(knowledgePath(dir), freshRaw, 'utf8')
  const staleRaw = writeStaleKnowledge(dir, freshRaw)
  const seedStale = service.sceneSeedToolPayload({ storyId, query: QUERY })
  assert.equal(JSON.stringify(seedStale).includes('4721'), false, '陈旧 knowledge.json 时不得泄漏秘密原文')
  assert.equal(readFileSync(knowledgePath(dir), 'utf8'), staleRaw, '只读场景种子工具不得改写陈旧的 knowledge.json')

  // 3) knowledge.json 损坏：同样不信任、不泄漏、不覆盖原始损坏字节。
  writeFileSync(knowledgePath(dir), '{"broken":', 'utf8')
  const seedCorrupt = service.sceneSeedToolPayload({ storyId, query: QUERY })
  assert.equal(JSON.stringify(seedCorrupt).includes('4721'), false, '损坏 knowledge.json 时不得泄漏秘密原文')
  assert.equal(readFileSync(knowledgePath(dir), 'utf8'), '{"broken":', '只读场景种子工具不得覆盖损坏缓存')

  // 4) 直接调用 narrativeFactView 并塞入空/伪造 knowledge 也不得绕过校验。
  writeFileSync(knowledgePath(dir), freshRaw, 'utf8')
  const forged = service.narrativeFactView(storyId, { query: QUERY }, { knowledge: {} })
  assert.equal(JSON.stringify(forged).includes('4721'), false, '伪造的空 knowledge 不得绕过叙事原文裁剪')
  const forgedStale = service.narrativeFactView(storyId, { query: QUERY }, {
    knowledge: { ...fresh, facts: [], perceptions: [], beliefs: [] },
  })
  assert.equal(JSON.stringify(forgedStale).includes('4721'), false, '伪造的空事实视图不得绕过叙事原文裁剪')
})

test('CA-01 knowledgeView：不信任任意 truthy assembly.knowledge/ledger，陈旧/无效即按当前账本重建', async (t) => {
  const { service, storyId, dir } = await setupStory(t)
  const base = service.knowledgeView(storyId)
  assert.ok(base.facts.some(fact => fact.proposition === SECRET))

  // 空对象 / 缺字段 / 伪造事实 / 伪造水位：全部不得被当成视图返回。
  const empty = service.knowledgeView(storyId, { knowledge: {} })
  assert.ok(empty.facts.some(fact => fact.proposition === SECRET), 'truthy 的空 knowledge 不得直接返回')
  const noFacts = service.knowledgeView(storyId, { knowledge: { ...base, facts: [] } })
  assert.ok(noFacts.facts.some(fact => fact.proposition === SECRET), '被清空 facts 的伪造视图不得返回')
  const fakeFact = service.knowledgeView(storyId, {
    knowledge: { ...base, facts: [...base.facts, { proposition: '伪造的认知事实' }] },
  })
  assert.equal(fakeFact.facts.some(fact => fact.proposition === '伪造的认知事实'), false, '伪造事实不得被接受')
  const staleView = service.knowledgeView(storyId, {
    knowledge: { ...base, rebuiltFrom: { ...base.rebuiltFrom, ledgerSeq: 0, events: 0 } },
  })
  assert.ok(staleView.facts.some(fact => fact.proposition === SECRET), '水位过期的视图必须重建')

  // assembly.ledger 自报为旧账本也不能降低当前水位。
  const forgedLedger = service.knowledgeView(storyId, {
    ledger: { events: [], lastSeq: 0 },
    knowledge: { ...base, rebuiltFrom: { ...base.rebuiltFrom, ledgerSeq: 0, events: 0 } },
  })
  assert.ok(forgedLedger.facts.some(fact => fact.proposition === SECRET), '不得信任调用方自报的旧账本')
  assert.equal(forgedLedger.rebuiltFrom.ledgerSeq, base.rebuiltFrom.ledgerSeq)

  // 磁盘陈旧时默认主链路重建并写回新鲜文件；随后合法 assembly 被接受。
  writeStaleKnowledge(dir, readFileSync(knowledgePath(dir), 'utf8'))
  const rebuilt = service.knowledgeView(storyId)
  assert.ok(rebuilt.facts.some(fact => fact.proposition === SECRET))
  const onDisk = JSON.parse(readFileSync(knowledgePath(dir), 'utf8'))
  assert.equal(onDisk.rebuiltFrom.ledgerSeq, rebuilt.rebuiltFrom.ledgerSeq)
  assert.ok(onDisk.facts.some(fact => fact.proposition === SECRET))
  const accepted = service.knowledgeView(storyId, { knowledge: rebuilt })
  assert.ok(accepted.facts.some(fact => fact.proposition === SECRET))
})

test('CA-01 settleStory 与 autopilotHost：直接 readKnowledge 路径改用新鲜知识视图；观察点只读', async (t) => {
  const { service, storyId, dir } = await setupStory(t)
  const fresh = service.knowledgeView(storyId)
  const freshRaw = readFileSync(knowledgePath(dir), 'utf8')

  // autopilotHost.knowledgeFacts：陈旧缓存下仍返回按当前账本派生的新鲜事实，且不写盘。
  const staleRaw = writeStaleKnowledge(dir, freshRaw)
  const host = service.autopilotHost()
  const hostFacts = host.knowledgeFacts(storyId)
  assert.ok(hostFacts.some(fact => fact.proposition === SECRET), 'autopilotHost 不得把陈旧缓存当成空事实')
  assert.equal(readFileSync(knowledgePath(dir), 'utf8'), staleRaw, 'autopilotHost 观察点不得改写 knowledge.json')

  // settleStory：陈旧缓存下结算提示词必须带出按当前账本派生的认知条目（不再读陈旧 facts=[]）。
  let captured = null
  const originalCompleteText = service.completeText
  service.completeText = async request => {
    captured = request.messages?.[0]?.content?.[0]?.text ?? ''
    return '{"summary":"无变化","state":[],"knowledge":[],"uncertain":[]}'
  }
  try {
    await service.settleStory(storyId, { sessionId: 's-settle', provider: 'p', model: 'm' })
  } finally {
    service.completeText = originalCompleteText
  }
  assert.ok(captured !== null, '应调用结算模型')
  assert.ok(captured.includes(SECRET), '结算提示词必须包含当前账本派生的已有认知事实')
  const afterSettle = JSON.parse(readFileSync(knowledgePath(dir), 'utf8'))
  assert.ok(afterSettle.facts.some(fact => fact.proposition === SECRET), '结算读取应重建并写回新鲜认知缓存')
  assert.equal(afterSettle.rebuiltFrom.ledgerSeq, fresh.rebuiltFrom.ledgerSeq)
})
