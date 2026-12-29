/**
 * 记忆检索测试：分词、排序、预算、排除原因、帧语气。
 * 关键边界：候选不入索引；检索不到不产生"未发生/不知道"的断言。
 */
import assert from 'node:assert/strict'
import { describe, it, test } from 'node:test'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import { RoleplayLabService } from '../index.js'

import {
  MemoryIndex,
  buildMemoryDocs,
  buildMemoryIndex,
  formatMemoryFrame,
  selectMemory,
  tokenize,
} from '../memory.js'

const cast = [
  { id: 'card-a', name: '高坂丽奈' },
  { id: 'card-b', name: '黄前久美子' },
]

const turns = [
  ['她翻开乐谱，指着第三页的铅笔记号。', '你看这处转调。'],
  ['雨停在放学后，走廊的灯一盏盏灭。', '我们走快一点。'],
  ['食堂的咖喱卖完了，只剩面包。', '那就吃面包。'],
  ['她在音乐教室练了四十分钟长音。', '我在门口等。'],
  ['乐谱被风吹落到窗下。', '我弯腰去捡。'],
  ['旧图书室的管理员换了人。', '新管理员话很少。'],
  ['她把伞留在门口，自己淋了一段路。', '为什么不用伞。'],
  ['社团会议决定周六加练。', '周六几点。'],
]

function docsFromTurns() {
  const events = turns.map(([assistant, author], index) => ({
    id: `e-${String(index + 1).padStart(6, '0')}`,
    seq: index + 1,
    kind: 'turn',
    storyTime: `Day ${index + 1}`,
    summary: assistant,
    authorScope: author,
    authority: 'prose',
    status: 'committed',
    evidence: { quote: assistant },
  }))
  return buildMemoryDocs({
    events,
    knowledge: {
      facts: [
        { id: 'k-0001', proposition: '约定下次排练在音乐教室', knownBy: [{ cardId: 'card-a' }] },
        { id: 'k-0002', proposition: '丽奈的乐谱第三页有铅笔记号', knownBy: [] },
      ],
    },
    cast,
  })
}

describe('分词', () => {
  it('中文出双字，单独成段的单字保留，拉丁出词', () => {
    const terms = tokenize('乐谱 Rehearsal 周六 雨')
    assert.ok(terms.includes('乐谱'))
    assert.ok(terms.includes('rehearsal'))
    assert.ok(terms.includes('周六'))
    assert.ok(terms.includes('雨'))
    // 长串不拆单字，避免噪声命中
    assert.ok(!terms.includes('乐'))
  })

  it('空文本没有词', () => {
    assert.deepEqual(tokenize(''), [])
    assert.deepEqual(tokenize(null), [])
  })
})

describe('检索准确性', () => {
  it('相关事件排在最前', () => {
    const index = new MemoryIndex(docsFromTurns())
    const hits = index.search('乐谱 第三页 记号')
    assert.ok(hits.length > 0)
    assert.match(hits[0].doc.text, /乐谱/)
  })

  it('无关查询不硬凑命中', () => {
    const index = new MemoryIndex(docsFromTurns())
    const hits = index.search('火星基地 坐标系 推进器')
    assert.equal(hits.length, 0)
  })

  it('空查询返回空结果', () => {
    const index = new MemoryIndex(docsFromTurns())
    assert.deepEqual(index.search(''), [])
  })

  it('同分时较新的事件优先', () => {
    const docs = [
      { id: 'a', kind: 'event', seq: 1, label: '事件', text: '雨停了' },
      { id: 'b', kind: 'event', seq: 9, label: '事件', text: '雨停了' },
    ]
    const hits = new MemoryIndex(docs).search('雨停')
    assert.equal(hits[0].doc.id, 'b')
  })
})

describe('作者口吻隔离（P3-C 回归）', () => {
  it('正文中的越权作者动作不进入记忆索引，同一轮合法叙述保留', () => {
    const built = buildMemoryIndex({
      events: [{
        id: 'e-1', seq: 1, kind: 'turn', authority: 'prose', status: 'committed',
        summary: '她把钥匙推过来。我接过钥匙。',
        authorScope: '她把钥匙推过来，没有说话。',
        evidence: { quote: '她把钥匙推过来。我接过钥匙，放进口袋，说：“明天见。”' },
      }],
      knowledge: null,
      cast,
    })
    const event = built.docs.find(doc => doc.id === 'e-1')
    const author = built.docs.find(doc => doc.id === 'e-1:author')
    assert.ok(event)
    assert.ok(author)
    assert.match(event.text, /她把钥匙推过来/)
    assert.doesNotMatch(event.text, /我接过钥匙/)
    assert.equal(author.authority, 'author-input')
    assert.match(author.text, /她把钥匙推过来，没有说话/)
    assert.equal(built.quarantined.length, 1)
    assert.match(built.quarantined[0].sentences.join(''), /我接过钥匙/)
  })

  it('NPC 主动作用于“你”的合法动作不被误隔离', () => {
    const built = buildMemoryIndex({
      events: [{
        id: 'e-3', seq: 3, kind: 'turn', authority: 'prose', status: 'committed',
        summary: '丽奈拉住你。', authorScope: '',
        evidence: { quote: '丽奈朝你伸出手，轻轻拉住你的衣袖。' },
      }],
      knowledge: null,
      cast,
    })
    assert.equal(built.quarantined.length, 0)
    assert.match(built.docs.find(doc => doc.id === 'e-3').text, /丽奈朝你伸出手/)
  })

  it('作者主语位置的“你”仍被隔离', () => {
    const built = buildMemoryIndex({
      events: [{
        id: 'e-4', seq: 4, kind: 'turn', authority: 'prose', status: 'committed',
        summary: '你接过钥匙。', authorScope: '',
        evidence: { quote: '你接过钥匙，放进口袋。' },
      }],
      knowledge: null,
      cast,
    })
    assert.equal(built.quarantined.length, 1)
    assert.equal(built.docs.some(doc => doc.id === 'e-4'), false)
  })

  it('无主语的越权叙述目前不被代词规则隔离（已知限制）', () => {
    const built = buildMemoryIndex({
      events: [{
        id: 'e-5', seq: 5, kind: 'turn', authority: 'prose', status: 'committed',
        summary: '顺手接过钥匙。', authorScope: '',
        evidence: { quote: '顺手接过钥匙，放进口袋，答应了明天见面。' },
      }],
      knowledge: null,
      cast,
    })
    assert.equal(built.quarantined.length, 0) // 记录为限制，而非宣称安全
    const result = selectMemory(new MemoryIndex(built.docs), '钥匙 明天见面', { limit: 4 })
    assert.equal(result.hits.length, 0)
    assert.ok(result.excluded.some(item => item.reason === 'unverified-subject'))
  })

  it('引号内角色台词里的“我”不触发作者口吻隔离', () => {
    const built = buildMemoryIndex({
      events: [{
        id: 'e-2', seq: 2, kind: 'turn', authority: 'prose', status: 'committed',
        summary: '她说饿了。', authorScope: '',
        evidence: { quote: '她摸了摸肚子，说：“我饿了。”' },
      }],
      knowledge: null,
      cast,
    })
    assert.equal(built.docs.find(doc => doc.id === 'e-2').text, '她摸了摸肚子，说：“我饿了。”')
    assert.equal(built.quarantined.length, 0)
  })
})

describe('索引只含合法事实', () => {
  it('撤回事件不进索引；摘要为空的事件被跳过', () => {
    const docs = buildMemoryDocs({
      events: [
        { id: 'e-1', seq: 1, kind: 'retract', summary: '撤回某条' },
        { id: 'e-2', seq: 2, kind: 'turn', summary: '', authorScope: '', evidence: { quote: '' } },
        { id: 'e-3', seq: 3, kind: 'turn', authority: 'prose', status: 'committed', summary: '有效正文', evidence: { quote: '有效正文' } },
      ],
      knowledge: null,
      cast,
    })
    assert.deepEqual(docs.map(doc => doc.id), ['e-3'])
  })

  it('候选结构不会被当成事实文档', () => {
    const docs = buildMemoryDocs({
      events: [{ id: 'p-0001', seq: 0, kind: 'proposal', summary: '模型猜测的承诺', changes: [] }],
      knowledge: null,
      cast,
    })
    assert.equal(docs.length, 0)
  })

  it('认知命题带人物标注', () => {
    const docs = buildMemoryDocs({
      events: [],
      knowledge: { facts: [{ id: 'k-1', proposition: '周六要排练', knownBy: [{ cardId: 'card-b', source: 'told' }] }] },
      cast,
    })
    assert.equal(docs.length, 1)
    assert.match(docs[0].text, /黄前久美子/)
  })
})

describe('预算与排除原因', () => {
  it('超预算的条目不注入，并记录原因', () => {
    const topics = ['长笛', '圆号', '小号', '鼓点', '合唱', '视奏', '调音', '走台', '彩排', '收工', '加练', '复盘']
    const docs = topics.map((topic, index) => ({
      id: `e-${index}`,
      seq: index,
      kind: 'event',
      label: '事件',
      text: `排练纪要：${topic}。${`${topic}的细节说明`.repeat(6)}`,
    }))
    const result = selectMemory(new MemoryIndex(docs), '排练', { budgetChars: 300, limit: 10 })
    assert.ok(result.usedChars <= 300)
    assert.ok(result.excluded.some(item => item.reason === 'budget'))
  })

  it('超出条数上限的条目记录 limit', () => {
    const topics = ['长笛', '圆号', '小号', '鼓点', '合唱', '视奏', '调音', '走台']
    const docs = topics.map((topic, index) => ({
      id: `e-${index}`,
      seq: index,
      kind: 'event',
      label: '事件',
      text: `雨声里练${topic}`,
    }))
    const result = selectMemory(new MemoryIndex(docs), '雨声', { limit: 2, budgetChars: 5000 })
    assert.equal(result.hits.length, 2)
    assert.ok(result.excluded.some(item => item.reason === 'limit'))
  })

  it('已在状态源里的长行不再重复注入并标明原因', () => {
    const phrase = '下次排练地点定在音乐教室'
    const docs = [{ id: 'e-state', seq: 1, kind: 'event', label: '事件', text: `作者记下：${phrase}` }]
    const result = selectMemory(new MemoryIndex(docs), '排练 音乐教室', {
      excludeTexts: [{ text: phrase, reason: 'duplicate-state' }],
    })
    assert.equal(result.hits.length, 0)
    assert.equal(result.excluded[0].reason, 'duplicate-state')
  })

  it('最近消息历史里的事件不再重复注入', () => {
    const docs = [
      { id: 'e-recent', seq: 10, kind: 'event', label: '事件', text: '乐谱第三页有铅笔记号' },
      { id: 'e-old', seq: 2, kind: 'event', label: '事件', text: '乐谱曾经被雨水打湿' },
    ]
    const result = selectMemory(new MemoryIndex(docs), '乐谱 铅笔记号', { excludeIds: ['e-recent'] })
    assert.ok(!result.hits.some(hit => hit.id === 'e-recent'))
    assert.ok(result.excluded.some(item => item.id === 'e-recent' && item.reason === 'recent-history'))
  })

  it('已在认知帧的命题不再重复注入', () => {
    const docs = buildMemoryDocs({
      events: [],
      knowledge: { facts: [{ id: 'k-1', proposition: '约定下次排练在音乐教室', knownBy: [] }] },
      cast,
    })
    const result = selectMemory(new MemoryIndex(docs), '排练', { excludeTexts: ['约定下次排练在音乐教室'] })
    assert.equal(result.hits.length, 0)
    assert.equal(result.excluded[0].reason, 'duplicate-cognition')
  })

  it('内容高度重复的条目只保留一条', () => {
    const docs = [
      { id: 'e-1', seq: 1, kind: 'event', label: '事件', text: '她在音乐教室练了四十分钟长音。' },
      { id: 'e-2', seq: 2, kind: 'event', label: '事件', text: '她在音乐教室练了四十分钟长音。' },
    ]
    const result = selectMemory(new MemoryIndex(docs), '音乐教室 长音', { limit: 4 })
    assert.equal(result.hits.length, 1)
    assert.equal(result.excluded[0].reason, 'duplicate-selected')
  })

  it('空查询不产生命中也不报错', () => {
    const result = selectMemory(new MemoryIndex(docsFromTurns()), '')
    assert.deepEqual(result.hits, [])
    assert.deepEqual(result.excluded, [])
  })
})

describe('主体承接与作者输入分类', () => {
  it('省略主语承接上一句 NPC 连续动作，不误隔离', () => {
    const built = buildMemoryIndex({
      events: [{
        id: 'e-cont', seq: 9, kind: 'turn', authority: 'prose', status: 'committed',
        summary: '丽奈走到桌边。', authorScope: '',
        evidence: { quote: '丽奈走到桌边。拿起钥匙，放进抽屉。' },
      }],
      knowledge: null,
      cast,
    })
    assert.equal(built.quarantined.length, 0)
    assert.match(built.docs.find(doc => doc.id === 'e-cont').text, /拿起钥匙/)
  })

  it('给予后紧跟“接过”时不继承 NPC 主体，保留为不确定候选', () => {
    const built = buildMemoryIndex({
      events: [{
        id: 'e-transfer', seq: 9.5, kind: 'turn', authority: 'prose', status: 'committed',
        summary: '丽奈把钥匙推过来。', authorScope: '',
        evidence: { quote: '丽奈把钥匙推过来。顺手接过钥匙，放进口袋。' },
      }],
      knowledge: null,
      cast,
    })
    const event = built.docs.find(doc => doc.id === 'e-transfer')
    assert.ok(event)
    assert.doesNotMatch(event.text, /顺手接过/)
    assert.match(built.docs.find(doc => doc.id === 'e-transfer:fragment').text, /顺手接过/)
  })

  it('省略主语承接上一句作者主体仍隔离', () => {
    const built = buildMemoryIndex({
      events: [{
        id: 'e-cont2', seq: 10, kind: 'turn', authority: 'prose', status: 'committed',
        summary: '我接过钥匙。', authorScope: '',
        evidence: { quote: '我接过钥匙。放进口袋。' },
      }],
      knowledge: null,
      cast,
    })
    assert.equal(built.quarantined.length, 1)
    assert.equal(built.quarantined[0].sentences.length, 2)
  })

  it('未经核验的作者行动只作诊断排除；提问/OOC/假设不可', () => {
    const built = buildMemoryIndex({
      events: [
        { id: 'a1', seq: 11, kind: 'turn', authority: 'prose', status: 'committed', summary: '', authorScope: '我把钥匙放回桌上。', evidence: { quote: '雨还在下。' } },
        { id: 'a2', seq: 12, kind: 'turn', authority: 'prose', status: 'committed', summary: '', authorScope: '如果她明天不来怎么办？', evidence: { quote: '雨还在下。' } },
        { id: 'a3', seq: 13, kind: 'turn', authority: 'prose', status: 'committed', summary: '', authorScope: '（OOC）先不要推进剧情。', evidence: { quote: '雨还在下。' } },
      ],
      knowledge: null,
      cast,
    })
    const action = built.docs.find(doc => doc.id === 'a1:author')
    assert.equal(action.recallClass, 'author-action-unverified')
    assert.equal(action.authority, 'author-input')
    assert.equal(action.certainty, 'unverified')
    assert.equal(built.docs.find(doc => doc.id === 'a2:author').recallClass, 'author-input')
    assert.equal(built.docs.find(doc => doc.id === 'a3:author').recallClass, 'author-input')
    const result = selectMemory(new MemoryIndex(built.docs), '钥匙')
    assert.ok(!result.hits.some(hit => hit.id === 'a1:author'))
    assert.ok(result.excluded.some(item => item.id === 'a1:author' && item.reason === 'unverified-author-input'))
  })
})

describe('检索预算不被不确定片段挤占', () => {
  it('大量不确定片段不会挤掉合法 NPC 事件', () => {
    const uncertain = Array.from({ length: 20 }, (_, index) => ({
      id: `u-${index}`, kind: 'event', label: '片段', authority: 'prose', recallClass: 'uncertain',
      text: `钥匙 片段 ${index}`,
    }))
    const legit = {
      id: 'e-legit', kind: 'event', label: '经历', authority: 'prose', recallClass: 'event',
      text: '丽奈把钥匙放在桌上',
    }
    const result = selectMemory(new MemoryIndex([...uncertain, legit]), '钥匙', { limit: 4, budgetChars: 900 })
    assert.ok(result.hits.some(hit => hit.id === 'e-legit'))
    assert.ok(result.excluded.filter(item => item.reason === 'unverified-subject').length === 20)
  })
})

describe('记忆帧语气', () => {
  it('以自然叙述呈现，不暴露索引/命中/证据 ID 等技术语言，也不把所有人物的记忆写成“你记得”', () => {
    const index = new MemoryIndex(docsFromTurns())
    const result = selectMemory(index, '乐谱 记号')
    const frame = formatMemoryFrame(result)
    assert.match(frame, /旧事/)
    assert.match(frame, /^- /m)
    assert.doesNotMatch(frame, /你记得/)
    assert.doesNotMatch(frame, /BM25|索引|命中|证据|e-\d{6}/)
    assert.doesNotMatch(frame, /请(你)?(先|去|继续|接着)/)
    assert.match(frame, /人物只按各自认知/)
  })

  it('没有命中时返回空串，不输出"未发生"之类的断言', () => {
    const index = new MemoryIndex(docsFromTurns())
    const result = selectMemory(index, '火星基地')
    assert.equal(formatMemoryFrame(result), '')
  })
})

test('P2-5 memory cache evicts the least recently used story and rebuilds the same retrieval', async () => {
  const service = new RoleplayLabService(new Context(), { dataDir: mkdtempSync(join(tmpdir(), 'sekai-memory-lru-')) }, () => ({ active: [] }))
  const storyIds = []
  for (let i = 0; i < 33; i += 1) {
    const { story } = await service.createStory({ title: `Memory fixture ${i}` })
    storyIds.push(story.id)
  }
  const [recentId, evictedId] = storyIds
  service.appendAuthorEvent(evictedId, { summary: '旧图书室的管理员换了人。' })
  const recent = service.memoryDocsFor(recentId)
  const evicted = service.memoryDocsFor(evictedId)
  const originalHits = evicted.index.search('图书室 管理员')
  assert.ok(originalHits.length > 0)

  for (const storyId of storyIds.slice(2, 32)) service.memoryDocsFor(storyId)
  assert.equal(service.memoryDocsFor(recentId), recent)
  service.memoryDocsFor(storyIds[32])
  assert.equal(service.memoryCache.size, 32)
  assert.equal(service.memoryCache.has(evictedId), false)
  assert.equal(service.memoryDocsFor(recentId), recent)

  const rebuilt = service.memoryDocsFor(evictedId)
  assert.notEqual(rebuilt, evicted)
  assert.equal(rebuilt.key, evicted.key)
  assert.deepEqual(rebuilt.index.search('图书室 管理员'), originalHits)
})

