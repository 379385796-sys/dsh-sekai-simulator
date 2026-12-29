/**
 * Phase 04 C01 · 可见性预计算优化的差分等价性测试。
 *
 * 参考实现是冻结的 v1.1.2 `attachSecretVisibility`（source/test/fixtures/reference-visibility.mjs，
 * 连同冻结的 evidence-link 纯函数）。当前实现必须对同一输入产生逐字段相等的结果：
 * 覆盖记忆/叙事文档、强/保守/部分/弱关联、片段、撤回前后、空集合、角色别名（含空格/大小写）、
 * 跨故事隔离与审计引用。只在测试内构造数据，不读真实故事/卡/宿主。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { attachSecretVisibility } from '../memory-visibility.js'
import { attachSecretVisibility as referenceAttach } from './fixtures/reference-visibility.mjs'

const SECRET = '北侧仓库的铜钥匙藏在花盆下面'
const CAST = [{ id: 'ilai', name: '伊莱' }, { id: 'molan', name: '茉兰' }]

const fact = (id, proposition, extra = {}) => ({
  id,
  proposition,
  secretFrom: ['ilai'],
  knownBy: [{ cardId: 'ilai', source: 'witnessed' }, { cardId: 'molan', source: 'told' }],
  watch: [],
  evidence: { eventIds: [] },
  ...extra,
})
const doc = (id, text, extra = {}) => ({ id, kind: 'fact', text, ...extra })
const knowledge = (facts, retractedFacts = []) => ({ facts, retractedFacts })

function compare(label, inputDocs, inputKnowledge, options = {}) {
  const docsForRef = structuredClone(inputDocs)
  const docsForCur = structuredClone(inputDocs)
  const ref = referenceAttach(docsForRef, structuredClone(inputKnowledge), options)
  const cur = attachSecretVisibility(docsForCur, structuredClone(inputKnowledge), options)
  assert.deepStrictEqual(ref, cur, label)
  assert.strictEqual(docsForRef === inputDocs, false)
  return cur
}

test('等价：空集合/空文档/仅撤回事实/无秘密事实时保持原行为', () => {
  compare('空文档', [], knowledge([fact('f1', SECRET)]), { cast: CAST })
  compare('空知识', [doc('d1', SECRET)], knowledge([]), { cast: CAST })
  compare('无秘密与撤回', [doc('d1', '公开的天气')], knowledge([fact('f1', '天气晴朗', { secretFrom: [] })]), { cast: CAST })
  compare('只有空命题秘密', [doc('d1', SECRET)], knowledge([fact('f1', '   ', { secretFrom: ['molan'] })]), { cast: CAST })
  const emptyFacts = knowledge([], [fact('r1', '旧仓库的铜钥匙藏在花盆下面', { watch: [], evidence: { eventIds: ['e1'], retractEventIds: ['e2'] } })])
  compare('仅撤回事实的旧正文', [doc('d1', '旧仓库的铜钥匙藏在花盆下面'), doc('d2', '毫不相关')], emptyFacts, { cast: CAST })
})

test('等价：强关联命题/观察词、片段 undetermined', () => {
  const facts = [
    fact('f1', '储物间暗号是 4721', { watch: ['暗号'] }),
    fact('f2', '钟楼入口的钥匙编号为 6602', { watch: ['钟楼入口'] }),
  ]
  const docs = [
    doc('d-prop', '他承认储物间暗号是 4721'),
    doc('d-watch', '她低声说出暗号，没有提数字'),
    doc('d-fragment', '只看到纸上写着 4721'),
    doc('d-none', '今天天气不错'),
    doc('d-empty', ''),
  ]
  const out = compare('强/观察词/片段', docs, knowledge(facts), { cast: CAST })
  const b = out.find(d => d.id === 'd-prop').factBindings[0]
  assert.strictEqual(b.basis, 'proposition')
  assert.strictEqual(out.find(d => d.id === 'd-watch').factBindings[0].basis, 'watch')
  assert.strictEqual(out.find(d => d.id === 'd-fragment').bindingUndetermined[0].reason, 'fragment-only-match')
  assert.strictEqual(out.find(d => d.id === 'd-none').factBindings, undefined)
})

test('等价：保守改写绑定、partial-overlap 与 weak-overlap 均按原判据', () => {
  const facts = [fact('f1', SECRET)]
  const docs = [
    doc('d-conservative', '北侧仓库铜钥匙藏在花盆下面'),
    doc('d-partial', '北侧仓库有一把铜钥匙'),
    doc('d-weak', '花盆'),
    doc('d-numeric', '南侧仓库的铜钥匙藏在花盆下面'),
    doc('d-numeric-value', '北侧仓库的铜钥匙藏在花盆下面，编号 4721'),
  ]
  const out = compare('改写/弱重合', docs, knowledge(facts), { cast: CAST })
  assert.strictEqual(out.find(d => d.id === 'd-conservative').factBindings[0].basis, 'conservative-overlap')
  assert.strictEqual(out.find(d => d.id === 'd-partial').bindingUndetermined[0].reason, 'partial-overlap')
  assert.strictEqual(out.find(d => d.id === 'd-weak').bindingUndetermined[0].reason, 'weak-overlap')
})

test('等价：撤回后记忆/叙事文档保留生命周期的同时不破坏其他绑定', () => {
  const retracted = fact('r1', SECRET, {
    watch: [],
    evidence: { eventIds: ['e-old'], retractEventIds: ['e-retract'] },
  })
  const active = fact('a1', '储物间暗号是 4721', { watch: ['暗号'], evidence: { eventIds: ['e-active'] } })
  const docs = [
    doc('mem-event', '北侧仓库的铜钥匙藏在花盆下面', { kind: 'event', evidenceId: 'e-old' }),
    doc('narr-rewrite', '仓库的铜钥匙藏在花盆下面', { kind: 'narrative' }),
    doc('belief', '她相信北侧仓库的铜钥匙藏在花盆下面', { kind: 'belief' }),
    doc('heard', '听人说北侧仓库的铜钥匙藏在花盆下面', { kind: 'heard' }),
    doc('active', '她提到暗号', { kind: 'fact' }),
    doc('mixed', '暗号指向储物间暗号是 4721，也是北侧仓库的铜钥匙藏在花盆下面的旧事', { kind: 'narrative' }),
  ]
  const out = compare('撤回', docs, knowledge([active], [retracted]), { cast: CAST })
  const mem = out.find(d => d.id === 'mem-event')
  assert.strictEqual(mem.lifecycle.status, 'source-retracted')
  assert.strictEqual(out.find(d => d.id === 'belief').lifecycle, undefined)
  assert.strictEqual(out.find(d => d.id === 'heard').lifecycle, undefined)
  assert.ok(out.find(d => d.id === 'mixed').factBindings.some(b => b.retracted))
  assert.ok(out.find(d => d.id === 'mixed').factBindings.some(b => !b.retracted))
})

test('等价：角色别名（空格/大小写）只从弱关联中剔除，不影响稳定 ID 或强关联', () => {
  const facts = [fact('f1', 'aLiCe 知道钟楼密室的位置', { watch: ['密室'] })]
  const docs = [
    doc('d-alias-only', 'alic e 今天来到广场', { kind: 'narrative' }),
    doc('d-alias-strong', 'aLiCe 知道钟楼密室的位置', { kind: 'narrative' }),
    doc('d-alias-secret', '她悄悄说出密室', { kind: 'narrative' }),
  ]
  const out = compare('别名', docs, knowledge(facts), { cast: [{ id: 'a', name: 'ALICE' }, { id: 'b', name: '伊 莱' }] })
  // 原实现把“alic e”归一后当作 Latin 片段命中 alice（fragment-only），优化必须保持该既有行为。
  assert.strictEqual(out.find(d => d.id === 'd-alias-only').bindingUndetermined[0].reason, 'fragment-only-match')
  assert.strictEqual(out.find(d => d.id === 'd-alias-strong').factBindings[0].basis, 'proposition')
  assert.strictEqual(out.find(d => d.id === 'd-alias-secret').factBindings[0].basis, 'watch')
})

test('等价：跨故事同命题/不同事实集合互不串扰且无跨调用状态', () => {
  const storyA = knowledge([fact('a1', SECRET, { evidence: { eventIds: ['a-e1'] } })])
  const storyB = knowledge([fact('b1', '南侧灯塔的光束在午夜熄灭', { secretFrom: ['molan'], evidence: { eventIds: ['b-e1'] } })])
  const docsA = [doc('a-doc', SECRET), doc('a-shared', '只提到 4721')]
  const docsB = [doc('b-doc', '南侧灯塔的光束在午夜熄灭'), doc('b-shared', '花盆')]
  const outA1 = compare('故事A', docsA, storyA, { cast: CAST })
  const outB1 = compare('故事B', docsB, storyB, { cast: CAST })
  const outA2 = compare('故事A复测', docsA, storyA, { cast: CAST })
  assert.deepStrictEqual(outA1, outA2, '跨调用不应残留绑定/缓存')
  assert.strictEqual(outB1.find(d => d.id === 'b-doc').factBindings[0].factId, 'b1')
  assert.strictEqual(outA1.find(d => d.id === 'a-doc').factBindings[0].factId, 'a1')
})

test('等价：审计稳定 ID（hedged/subjective、未决、未解析）与事件 ID 直接绑定', () => {
  const f1 = fact('f1', '灯塔地下有密道', { watch: ['密道'] })
  const f2 = fact('f2', '仓库里有账本', { watch: ['账本'] })
  const retracted = fact('r1', '旧钟楼的钥匙丢了', { watch: [], evidence: { eventIds: ['e-old'], retractEventIds: ['e-r'] } })
  const docs = [
    doc('audit-hedged', '有人说灯塔地下有密道', { auditStableIds: ['sf-aaaa00000001'], auditRefs: [] }),
    doc('audit-event', '与命题无关的转述', { sourceEventIds: ['e-1'] }),
    doc('audit-unknown', '完全没有提到那件事', { auditStableIds: ['sf-missing'], auditFactIds: ['ghost'] }),
    doc('retract-event', '与旧事无关的正文', { eventId: 'e-old' }),
  ]
  // 稳定 ID 必须与参考实现一致；直接给事实补上 stableId 以覆盖 speaker-audit 分支。
  f1.stableId = 'sf-aaaa00000001'
  f2.stableId = 'sf-aaaa00000002'
  retracted.stableId = 'sf-rrrr00000001'
  docs[0].auditStableIds = ['sf-aaaa00000001']
  docs[0].auditRefs = [{ code: 'knowledge-boundary-hedged-claim', stableId: 'sf-aaaa00000001' }]
  docs[0].text = '有人说灯塔地下有密道'
  docs[1].sourceEventIds = ['e-2']
  const out = compare('审计', docs, knowledge([f1, f2], [retracted]), { cast: CAST })
  const hedged = out.find(d => d.id === 'audit-hedged')
  assert.strictEqual(hedged.factBindings[0].basis, 'speaker-audit')
  assert.strictEqual(hedged.factBindings[0].subjective, true)
  assert.strictEqual(hedged.visibilityKind, 'subjective')
  assert.strictEqual(out.find(d => d.id === 'audit-unknown').bindingUndetermined[0].reason, 'audit-fact-unresolved')
  assert.strictEqual(out.find(d => d.id === 'retract-event').lifecycle.basis, 'event-id')
})

test('等价：确定性伪随机差分（300 组事实/文档组合，多种 kind/审计/别名/撤回）', () => {
  let seed = 0x5eed1234
  const rnd = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed / 0x100000000
  }
  const pick = list => list[Math.floor(rnd() * list.length)]
  const names = ['伊莱', '茉兰', 'Alice', ' 阿 里 ']
  const props = [
    '储物间暗号是 4721', '北侧仓库的铜钥匙藏在花盆下面', '钟楼入口的钥匙编号为 6602',
    'Alice 知道钟楼密室的位置', '东侧走廊的灯在午夜熄灭', '旧钟楼的钥匙丢了',
    '灯塔地下有密道', '仓库里有账本', '会议室桌上有一封未拆的信', '她的名字是 阿 里',
  ]
  const texts = [
    '储物间暗号是 4721', '北侧仓库铜钥匙藏在花盆下面', '北侧仓库有一把铜钥匙', '花盆', '只看到 4721',
    '她低声说出暗号', 'Alice 说钟楼密室的位置', '东侧走廊的灯熄灭了', '仓库的铜钥匙藏在花盆下面',
    '旧钟楼的钥匙丢了', '有人说灯塔地下有密道', '账本在仓库里', '会议室桌上有一封未拆的信',
    '今天天气不错', '伊莱 来到广场', '完全无关的内容 6602', '', '南侧仓库的铜钥匙藏在花盆下面',
    '阿里 知道钟楼密室的位置',
  ]
  const kinds = ['fact', 'event', 'narrative', 'heard', 'belief']
  for (let round = 0; round < 300; round += 1) {
    const facts = []
    const retracted = []
    const stableIds = ['sf-111111111111', 'sf-222222222222', 'sf-333333333333', 'sf-444444444444', 'sf-555555555555']
    const count = 1 + Math.floor(rnd() * 4)
    for (let i = 0; i < count; i += 1) {
      const f = fact(`f${round}-${i}`, pick(props), {
        secretFrom: Array.from({ length: 1 + Math.floor(rnd() * 2) }, () => pick(['ilai', 'molan'])),
        watch: rnd() < 0.45 ? [pick(['暗号', '铜钥匙', '密室', '灯塔', '账本', '信封'])] : [],
        evidence: { eventIds: rnd() < 0.35 ? [`e${round}-${i}`] : [] },
      })
      if (rnd() < 0.5) f.stableId = stableIds[(round + i) % stableIds.length]
      ;(rnd() < 0.28 ? retracted : facts).push(f)
    }
    const docs = []
    const docCount = 1 + Math.floor(rnd() * 5)
    for (let j = 0; j < docCount; j += 1) {
      const d = doc(`d${round}-${j}`, pick(texts), { kind: pick(kinds) })
      if (rnd() < 0.25) d.auditStableIds = [pick(stableIds), 'sf-missing']
      if (rnd() < 0.2) d.auditRefs = [{ code: 'knowledge-boundary-hedged-claim', stableId: pick(stableIds) }]
      if (rnd() < 0.2) d.auditFactIds = [`f${round}-0`, 'ghost']
      if (rnd() < 0.2) d.eventId = `e${round}-0`
      if (rnd() < 0.15) d.sourceEventIds = [`e${round}-1`]
      if (rnd() < 0.1) d.semanticPropositions = [pick(texts)]
      docs.push(d)
    }
    const cast = rnd() < 0.5
      ? names.filter(() => rnd() < 0.6).map((name, i) => ({ id: `c${i}`, name }))
      : CAST
    compare(`随机差分 round=${round}`, docs, knowledge(facts, retracted), { cast })
  }
})
