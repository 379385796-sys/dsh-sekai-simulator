/**
 * 结算纯函数测试：提示词组装与模型输出解析。
 * 关键边界：解析失败不产出半成品；未知角色不猜身份。
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { buildSettlementPrompt, extractJsonObject, parseSettlementReply } from '../settlement.js'

const cast = [
  { id: 'card-gaosaka', name: '高坂丽奈' },
  { id: 'card-kumiko', name: '黄前久美子' },
]

describe('结算输出解析', () => {
  it('解析标准 JSON，并映射角色名到 cardId', () => {
    const result = parseSettlementReply(JSON.stringify({
      summary: '本轮结算',
      state: ['约定：周六排练'],
      knowledge: [{ who: '黄前久美子', proposition: '周六要排练', source: 'told', watch: ['周六', '排练'] }],
      uncertain: ['作者是否答应'],
    }), { cast })
    assert.deepEqual(result.changes[0], { target: 'state', op: 'append', text: '- 约定：周六排练' })
    assert.deepEqual(result.changes[1], {
      target: 'knowledge',
      op: 'add',
      who: 'card-kumiko',
      proposition: '周六要排练',
      source: 'told',
      watch: ['周六', '排练'],
    })
    assert.equal(result.uncertain.length, 1)
    assert.deepEqual(result.warnings, [])
  })

  it('容忍 markdown 代码块与前后多话', () => {
    const reply = '好的，结果如下：\n```json\n{"summary":"x","state":["- 地点：音乐教室"],"knowledge":[],"uncertain":[]}\n```\n以上。'
    const result = parseSettlementReply(reply, { cast })
    assert.equal(result.changes.length, 1)
    assert.equal(result.summary, 'x')
  })

  it('未知角色不猜身份：丢弃并给出警告', () => {
    const result = parseSettlementReply(JSON.stringify({
      state: [],
      knowledge: [{ who: '路人甲', proposition: '某人知道某事' }],
    }), { cast })
    assert.equal(result.changes.length, 0)
    assert.equal(result.warnings.length, 1)
    assert.match(result.warnings[0], /未知角色/)
  })

  it('允许用 cardId 指定角色', () => {
    const result = parseSettlementReply(JSON.stringify({
      knowledge: [{ who: 'card-gaosaka', proposition: '她看见了' }],
    }), { cast })
    assert.equal(result.changes[0].who, 'card-gaosaka')
    assert.equal(result.changes[0].source, 'witnessed')
  })

  it('过滤过短的 watch 词并限制数量', () => {
    const result = parseSettlementReply(JSON.stringify({
      knowledge: [{ who: '高坂丽奈', proposition: '某事', watch: ['a', '有效词一', '有效词二', 'x', '有效词三', '有效词四', '有效词五'] }],
    }), { cast })
    assert.deepEqual(result.changes[0].watch, ['有效词一', '有效词二', '有效词三', '有效词四'])
  })

  it('没有 JSON 或 JSON 损坏时报错，不返回半成品', () => {
    assert.throws(() => parseSettlementReply('模型只说了几句话', { cast }), /没有 JSON 对象/)
    assert.throws(() => parseSettlementReply('{"state":[', { cast }), /不完整/)
    assert.throws(() => parseSettlementReply('{"state":[1,]}', { cast }), /解析失败/)
  })

  it('extractJsonObject 只取最外层对象', () => {
    const parsed = extractJsonObject('前言 {"a":1,"b":{"c":2}} 后记')
    assert.deepEqual(parsed, { a: 1, b: { c: 2 } })
  })
})

describe('结算提示词', () => {
  it('包含在场角色、状态原文与正文摘录', () => {
    const prompt = buildSettlementPrompt({
      cast,
      stateText: '- 时间：Day 3',
      turns: [{ evidence: { quote: '她把乐谱翻到第三页。' } }],
    })
    assert.match(prompt, /高坂丽奈（id: card-gaosaka）/)
    assert.match(prompt, /- 时间：Day 3/)
    assert.match(prompt, /她把乐谱翻到第三页/)
    assert.match(prompt, /只提取正文中\*\*已经发生\*\*的事实/)
    assert.match(prompt, /uncertain/)
  })

  it('长正文按段截断，不无限膨胀', () => {
    const prompt = buildSettlementPrompt({
      cast,
      stateText: 'x'.repeat(5000),
      turns: Array.from({ length: 6 }, () => ({ evidence: { quote: 'y'.repeat(2000) } })),
    })
    assert.ok(prompt.length < 12000, `提示词过长：${prompt.length}`)
  })
})
