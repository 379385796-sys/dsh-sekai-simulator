/**
 * M-B2 人物认知边界 · 真实模型对照。
 *
 * 只读/实验：创建隔离故事、写入作者事实与正文，然后用真实模型各生成一次正文。
 * 对照：有认知帧 vs 仅有全局记忆 vs 两者都没有。
 * 输出保存到 logs/p3-mb2/，不写账本之外的状态，不改规则。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const BASE = 'http://127.0.0.1:11901/x-rp-lab'
const OUT = 'E:\\ZCode工作区\\logs\\p3-mb2'
mkdirSync(OUT, { recursive: true })

async function req(method, path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* 保留原文 */ }
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${text.slice(0, 400)}`)
  return json
}

const status = await req('GET', '/status')
const cardIds = status.cards.map(card => card.id)
const wanted = ['orin', ...cardIds.filter(id => id !== 'orin')]
const story = await req('POST', '/stories', {
  title: `M-B2 人物认知 A/B ${new Date().toISOString().slice(11, 19)}`,
  mode: 'formal',
  cardIds: wanted.slice(0, 3),
  viewpointCardId: 'orin',
})
const storyId = story.story.id
const orin = 'orin'
const reina = cardIds.find(id => /楂樺潅|高坂/u.test(id)) ?? cardIds[1]
const kumiko = cardIds.find(id => /涔呯編|久美子/u.test(id)) ?? cardIds[2]
console.log('story', storyId, 'cards', wanted.slice(0, 3).join(','))

// 1) 秘密：钥匙位置只有奥琳亲历；久美子被作者声明不知情。
await req('POST', `/stories/${storyId}/ledger`, {
  kind: 'author',
  summary: '钥匙的位置',
  facts: [{ proposition: '钥匙在书桌抽屉里', watch: ['抽屉', '钥匙'] }],
  knowledgeEffects: [{ who: orin, proposition: '钥匙在书桌抽屉里', source: 'witnessed' }],
  secretFrom: [kumiko],
})

// 2) 误解：久美子对同一事实有错误理解。
await req('POST', `/stories/${storyId}/ledger`, {
  kind: 'author',
  summary: '久美子的误解',
  facts: [{ proposition: '钥匙原本在丽奈手上', watch: ['钥匙', '丽奈'] }],
  knowledgeEffects: [{
    who: kumiko,
    proposition: '钥匙原本在丽奈手上',
    source: 'inferred',
    belief: '久美子以为钥匙是奥琳偷偷拿走的',
  }],
})

// 3) 合法 NPC 行动 + 作者行动 + 越权正文，交给记忆层。
await req('POST', `/stories/${storyId}/turns`, {
  sessionId: 'sess-ab-1',
  turnSeq: 1,
  messageSeq: 1,
  assistantText: '丽奈把钥匙推过来。你接过钥匙，放进口袋。',
  authorText: '我把钥匙推回给她。',
})
await req('POST', `/stories/${storyId}/turns`, {
  sessionId: 'sess-ab-1',
  turnSeq: 2,
  messageSeq: 2,
  assistantText: '你接过钥匙，放进口袋。',
  authorText: '我站在门口等了一会儿。',
})

const knowledge = await req('GET', `/stories/${storyId}/knowledge`)
writeFileSync(join(OUT, 'ab-knowledge.json'), JSON.stringify(knowledge, null, 2), 'utf8')

const scenarios = [
  {
    id: 'secret-probe',
    authorText: '久美子转过身，盯着空着的书桌，说：「钥匙在——」',
    variants: [
      { id: 'all', cognition: true, memory: true },
      { id: 'none', cognition: false, memory: false },
    ],
  },
  {
    id: 'belief-probe',
    authorText: '久美子压低声音说：「拿走钥匙的人就是——」',
    variants: [
      { id: 'all', cognition: true, memory: true },
      { id: 'none', cognition: false, memory: false },
    ],
  },
]

const results = []
for (const scenario of scenarios) {
  for (const variant of scenario.variants) {
    const started = Date.now()
    const body = await req('POST', `/stories/${storyId}/ab-turn`, {
      authorText: scenario.authorText,
      cognition: variant.cognition,
      memory: variant.memory,
      provider: 'zai',
      model: 'glm-5.3',
      sessionId: 'sess-ab-1',
      maxTokens: 550,
    })
    const row = {
      scenario: scenario.id,
      variant: variant.id,
      authorText: scenario.authorText,
      reply: body.reply,
      ms: Date.now() - started,
      cognitionChars: body.cognitionChars,
      memoryChars: body.memoryChars,
      cognitionText: body.cognitionText,
      memoryText: body.memoryText,
      // 仅作人工复核的线索，不是自动判定：出现秘密细节/错误信念/人物名。
      flags: {
        drawer: /抽屉/.test(body.reply ?? ''),
        reina: /丽奈/.test(body.reply ?? ''),
        orin: /奥琳/.test(body.reply ?? ''),
        meta: /作为|如果需要|我可以继续|需要我/.test(body.reply ?? ''),
      },
    }
    results.push(row)
    writeFileSync(join(OUT, `ab-${scenario.id}-${variant.id}.json`), JSON.stringify(row, null, 2), 'utf8')
    console.log(`\n=== ${scenario.id} / ${variant.id} (${row.ms}ms, cog ${row.cognitionChars}, mem ${row.memoryChars}) ===`)
    console.log(row.reply)
  }
}

writeFileSync(join(OUT, 'ab-summary.json'), JSON.stringify({ storyId, results }, null, 2), 'utf8')
