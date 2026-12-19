import test from 'node:test'
import assert from 'node:assert/strict'
import { buildTurnEvent, excerpt } from '../store.js'
import { MEMORY_LIMIT, MemoryIndex, buildMemoryIndex, formatMemoryFrame, selectMemory } from '../memory.js'
import { resolveEventText, sha256 } from '../semantic/resolve.js'

const CAST = [
  { id: 'rinko', name: '高坂丽奈' },
  { id: 'yuka', name: '加藤叶月' },
  { id: 'player', name: '旅人' },
]

function turnEvent({ id, seq, quote, fullText, authority = 'prose' }) {
  const evidence = { quote, textChars: quote.length, textHash: 'hash-placeholder' }
  if (fullText !== undefined) {
    evidence.fullText = fullText
    evidence.fullTextChars = fullText.length
    evidence.fullTextHash = evidence.textHash
  }
  return {
    schema: 1, id, seq, storyId: 's', turnId: `t-${id}`, kind: 'turn',
    storyTime: '', location: '', actors: [], summary: '', authorScope: '',
    facts: [], knowledgeEffects: [], secretFrom: [], authority,
    derivation: 'deterministic', status: 'committed', supersedes: null,
    sourceProposal: null, evidence, recordedAt: '2026-12-17T00:00:00.000Z',
  }
}

test('P1-3: 长正文保存可核验全文，中段事实可检索且来源可追溯', () => {
  const filler = '高坂丽奈沿着走廊慢慢走，听见窗外的雨声。'
  const target = '高坂丽奈把红色钥匙放在窗台第三块砖下面。'
  const text = `高坂丽奈走进教室。${filler.repeat(24)}${target}${filler.repeat(24)}高坂丽奈关上门。`
  const built = buildTurnEvent({
    storyId: 's', sessionId: 'session-p1-3', turnSeq: 1, messageSeq: 1,
    assistantText: text, authorText: '', scene: { time: '', location: '' }, actors: [], stateVersion: 1, sceneVersion: 1,
  })
  assert.equal(built.evidence.fullText, text, '完整原文不应被 trim 或换行改写')
  assert.equal(built.evidence.fullTextHash, built.evidence.textHash)
  assert.ok(built.evidence.quote.length < text.length, '摘录仍应短于正文')
  const resolved = resolveEventText(built, { nativeEvents: [] })
  assert.equal(resolved.tier, 'ledger-fulltext')
  assert.equal(resolved.verified, true)
  assert.equal(resolved.text, text)
  assert.equal(resolved.textHash, built.evidence.textHash)

  const event = { id: 'e-long', seq: 1, authority: 'prose', status: 'committed', ...built }
  const index = buildMemoryIndex({ events: [event], cast: CAST, playerCardId: 'player' })
  const chunks = index.docs.filter(doc => doc.evidenceId === 'e-long')
  assert.ok(chunks.length > 1, '长正文应切成多个可检索分块')
  assert.ok(chunks.some(doc => doc.id.includes(':part:')), '分块 id 应保留事件来源')
  const result = selectMemory(new MemoryIndex(index.docs), '红色钥匙 窗台', { budgetChars: 2400, limit: MEMORY_LIMIT })
  const hit = result.hits.find(item => item.text.includes('红色钥匙'))
  assert.ok(hit, '中段事实必须可召回')
  assert.equal(hit.evidenceId, 'e-long')
  assert.ok(formatMemoryFrame(result).includes('红色钥匙'))
})

test('P1-3: 未保存全文的长摘录不伪造全文，语义解析保持 excerpt-only', () => {
  const raw = `高坂丽奈把笛子放在桌上。${'雨声落在窗台上。'.repeat(100)}`
  const cut = excerpt(raw)
  const event = turnEvent({ id: 'e-excerpt', seq: 1, quote: cut.quote })
  event.evidence.textHash = cut.textHash
  event.evidence.textChars = cut.textChars
  assert.equal(event.evidence.fullText, undefined)
  const resolved = resolveEventText(event, { nativeEvents: [] })
  assert.equal(resolved.tier, 'excerpt-only')
  assert.equal(resolved.verified, false)
})

test('P1-3: 超过全文上限时只标记截断，不把前缀伪装成全文', () => {
  const raw = '高坂丽奈开始整理乐器。'.repeat(1800)
  const cut = excerpt(raw, { includeFullText: true })
  assert.ok(cut.fullText === undefined)
  assert.equal(cut.fullTextTruncated, true)
  assert.equal(cut.textHash, buildTurnEvent({
    storyId: 's', sessionId: 'x', turnSeq: 1, messageSeq: 1, assistantText: raw, authorText: '', scene: {}, actors: [],
  }).evidence.textHash)
})

test('P1-4: 时间/地点/身份状语开头的人物句仍可确定候选主体', () => {
  const quote = '清晨，高坂丽奈推开音乐教室的门。放学后，旅人在走廊里停下脚步。'
  const event = turnEvent({ id: 'e-subject', seq: 1, quote })
  const built = buildMemoryIndex({ events: [event], cast: CAST, playerCardId: 'player' })
  const npc = built.docs.find(doc => doc.text.includes('推开音乐教室'))
  const player = built.docs.find(doc => doc.text.includes('走廊里停下'))
  assert.ok(npc, '状语开头的 NPC 句不应落为 uncertain')
  assert.equal(npc.recallClass, 'event')
  assert.ok(player, '状语开头的玩家句应识别为 player-action')
  assert.equal(player.recallClass, 'player-action')
})

test('P1-4: 重复事件共享长开头只选一条，可区分的近似实体不误合并', () => {
  const prefix = '高坂丽奈在音乐教室里整理乐谱，把每一份谱子按顺序放进文件袋，又把桌面擦干净。'
  const a = `${prefix}然后她坐在窗边休息，直到天色暗下来。`
  const b = `${prefix}然后她关灯离开教室，锁好门才下楼。`
  const dup = buildMemoryIndex({
    events: [turnEvent({ id: 'e-dup-a', seq: 1, quote: a }), turnEvent({ id: 'e-dup-b', seq: 2, quote: b })],
    cast: CAST, playerCardId: 'player',
  })
  const dupResult = selectMemory(new MemoryIndex(dup.docs), '高坂丽奈 乐谱 文件袋', { budgetChars: 2400, limit: MEMORY_LIMIT })
  const dupHits = dupResult.hits.filter(hit => ['e-dup-a', 'e-dup-b'].includes(hit.evidenceId))
  assert.equal(dupHits.length, 1, '重复生成的事件只应占一个槽位')
  assert.ok(dupResult.excluded.some(item => item.reason === 'duplicate-selected'), '应记录被去重的重复事件')

  const red = '高坂丽奈把红绳系在乐器箱把手上，又用胶带固定了一下。'
  const blue = '加藤叶月在更衣室挂钩上看见蓝绳，顺手把它收进口袋。'
  const distinct = buildMemoryIndex({
    events: [turnEvent({ id: 'e-red', seq: 3, quote: red }), turnEvent({ id: 'e-blue', seq: 4, quote: blue })],
    cast: CAST, playerCardId: 'player',
  })
  const distinctResult = selectMemory(new MemoryIndex(distinct.docs), '红绳 蓝绳', { budgetChars: 2400, limit: MEMORY_LIMIT })
  const ids = new Set(distinctResult.hits.map(hit => hit.evidenceId))
  assert.ok(ids.has('e-red') && ids.has('e-blue'), '红绳/蓝绳不应因相似度被误合并')
})

test('P1-3 B2：fullText 哈希或长度不匹配时拒绝全文并回退摘录、留诊断', () => {
  const target = '高坂丽奈把紫色钥匙藏在旧钢琴顶盖里。'
  const filler = '高坂丽奈沿着走廊慢慢走，听见窗外的雨声。'
  const full = `高坂丽奈走进教室。${filler.repeat(40)}${target}${filler.repeat(40)}高坂丽奈关上门。`
  const built = buildTurnEvent({
    storyId: 's', sessionId: 'session-b2', turnSeq: 1, messageSeq: 1,
    assistantText: full, authorText: '', scene: {}, actors: [],
  })
  const event = { id: 'e-hash-check', seq: 1, authority: 'prose', status: 'committed', ...built }
  const valid = buildMemoryIndex({ events: [event], cast: CAST, playerCardId: 'player' })
  assert.ok(valid.docs.some(doc => doc.text.includes('紫色钥匙')))
  assert.equal(valid.textDiagnostics, undefined)

  const tamperedHash = {
    ...event,
    evidence: { ...event.evidence, fullText: event.evidence.fullText.replace(target, '高坂丽奈把伪造的绿色钥匙藏在别处。') },
  }
  const byHash = buildMemoryIndex({ events: [tamperedHash], cast: CAST, playerCardId: 'player' })
  assert.equal(byHash.docs.some(doc => doc.text.includes('绿色钥匙') || doc.text.includes('紫色钥匙')), false)
  assert.equal(byHash.textDiagnostics?.find(item => item.evidenceId === 'e-hash-check')?.code, 'fulltext-unverified')

  const tamperedChars = {
    ...event,
    evidence: { ...event.evidence, fullTextChars: event.evidence.fullTextChars - 1 },
  }
  const byChars = buildMemoryIndex({ events: [tamperedChars], cast: CAST, playerCardId: 'player' })
  assert.equal(byChars.docs.some(doc => doc.text.includes('紫色钥匙')), false)
  assert.equal(byChars.textDiagnostics?.find(item => item.evidenceId === 'e-hash-check')?.code, 'fulltext-unverified')
  // 防止误把有效哈希算作无效：确认事件文本哈希确实是全文哈希。
  assert.equal(event.evidence.textHash, sha256(full))
})

test('P1-4: 同一长事件分块最多占两条候选，不挤掉其它事件', () => {
  const filler = '高坂丽奈把红绳收进抽屉，又继续整理桌上的乐谱。'
  const longText = `高坂丽奈推开门。${filler.repeat(40)}`
  const target = '高坂丽奈在窗台发现一张便签，上面写着红绳。'
  const built = buildMemoryIndex({
    events: [
      turnEvent({ id: 'e-many', seq: 1, quote: longText }),
      turnEvent({ id: 'e-target', seq: 2, quote: target }),
    ],
    cast: CAST, playerCardId: 'player',
  })
  // 长事件被分成多个分块；若按原始 BM25 顺序直接截 16 条候选，目标事件可能被挤出。
  const result = selectMemory(new MemoryIndex(built.docs), '红绳 便签', { budgetChars: 4000, limit: 4 })
  assert.ok(result.hits.some(hit => hit.evidenceId === 'e-target'), '目标事件应进入候选并入选')
  assert.ok(result.hits.filter(hit => hit.evidenceId === 'e-many').length <= 2, '同一事件分块不应占满命中槽位')
})
