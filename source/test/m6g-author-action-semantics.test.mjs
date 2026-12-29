/**
 * M6-G · 作者输入可信性与行动成立权限分离（纯函数定向测试）。
 *
 * 复现基线：M6-F 真实宿主 B 组出现
 *   `- [已核验作者行动] 你曾做过：请把乐谱递给我。`
 * 但 `请把乐谱递给我。` 是玩家请求，不是已完成的物理动作。
 *
 * 覆盖 A–I 定向案例，以及完整链路
 *   authorInputTrustFor → buildMemoryIndex → splitTurnEvidence → selectMemory → formatMemoryFrame
 * 明确：来源可信只证明文本来自作者；行动是否成立由语义层单独判断。
 *
 * 合成事件、零 Provider、零网络、不改写原始账本。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  AUTHOR_ACTION_SEMANTICS_VERSION,
  MemoryIndex,
  authorActionSemantics,
  buildMemoryIndex,
  classifyAuthorInput,
  formatMemoryFrame,
  selectMemory,
  splitTurnEvidence,
} from '../memory.js'
import { authorInputTrustFor, digest } from '../evidence.js'
import { buildTurnEvent } from '../store.js'

const SESSION = 'session-M6G-A'
const CAST = [
  { id: 'player', name: '爱丽' },
  { id: 'npc', name: '爱丽丝' },
  { id: 'bob', name: '鲍勃' },
]
const ALIASES = ['我', '你']

const turn = (id, seq, authorScope, extra = {}) => ({
  id, seq, kind: 'turn', authority: 'prose', status: 'committed',
  summary: '', authorScope, evidence: { quote: '雨还在下。' }, ...extra,
})
const build = (authorScope, { id = 'e1', trusted = false, cast = CAST, extra = {} } = {}) =>
  buildMemoryIndex({
    events: [turn(id, 1, authorScope, extra)],
    knowledge: null,
    cast,
    authorAliases: ALIASES,
    ...(trusted ? { authorInputTrust: new Map([[id, true]]) } : {}),
  })
const authorDoc = (built, id = 'e1') => built.docs.find(doc => doc.id === `${id}:author`)
const frameFor = (built, query = '钥匙 乐谱 推开门 打开门 递给') =>
  formatMemoryFrame(selectMemory(new MemoryIndex(built.docs), query))

// ── 0. 契约元数据 ──────────────────────────────────────────────────────────

test('G00 语义判定显式声明自身为有界启发式，不声称完整判断自然语言', () => {
  const s = authorActionSemantics('请把乐谱递给我。')
  assert.equal(s.version, AUTHOR_ACTION_SEMANTICS_VERSION)
  assert.equal(s.judge, 'bounded-conservative-heuristic')
  assert.match(s.limitation, /不是自然语言语义裁判/)
  assert.equal(s.actionEstablished, false)
  // 兼容旧签名：仍返回字符串判定
  assert.equal(classifyAuthorInput('请把乐谱递给我。'), 'request')
})

// ── A. 已核验的玩家行动声明仍应正常召回 ─────────────────────────────────────

test('G-A1 明确陈述的已完成动作 → action（语义层）', () => {
  const s = authorActionSemantics('我把钥匙放回桌上。', { authorAliases: ALIASES })
  assert.equal(s.verdict, 'action')
  assert.equal(s.actionEstablished, true)
  assert.deepEqual(s.sentenceVerdicts, ['action'])
})

test('G-A2 来源可信 + 语义成立 → author-action / author，帧含「你曾做过」', () => {
  const built = build('我把钥匙放回桌上。', { trusted: true })
  const doc = authorDoc(built)
  assert.equal(doc.recallClass, 'author-action')
  assert.equal(doc.authority, 'author')
  assert.equal(doc.certainty, 'asserted')
  assert.equal(doc.sourceTrusted, true)
  assert.equal(doc.actionAuthority, 'granted')
  assert.equal(doc.actionSemantics.verdict, 'action')
  assert.equal(doc.actionSemantics.semanticAuthority, 'none')
  assert.match(frameFor(built), /\[已核验作者行动\] 你曾做过：我把钥匙放回桌上。/)
})

test('G-A3 语义成立但来源未核验 → 不授予作者行动权威（A2 契约不回退）', () => {
  const built = build('我把钥匙放回桌上。')
  const doc = authorDoc(built)
  assert.equal(doc.recallClass, 'author-action-unverified')
  assert.equal(doc.authority, 'author-input')
  assert.equal(doc.sourceTrusted, false)
  assert.equal(doc.actionAuthority, 'denied:source-untrusted')
  const result = selectMemory(new MemoryIndex(built.docs), '钥匙 放回')
  assert.ok(!result.hits.some(hit => hit.id === 'e1:author'))
  assert.ok(result.excluded.some(item => item.reason === 'unverified-author-input'))
  assert.doesNotMatch(formatMemoryFrame(result), /你曾做过/)
})

// ── B. 明确请求不能标为「你曾做过」 ────────────────────────────────────────

test('G-B1 请求语义 → request，不是 action', () => {
  const s = authorActionSemantics('请把乐谱递给我。', { authorAliases: ALIASES })
  assert.equal(s.verdict, 'request')
  assert.equal(s.actionEstablished, false)
  assert.ok(s.basis.includes('request-imperative'))
})

test('G-B2 来源可信的请求仍不得成为已完成行动（本轮核心修复）', () => {
  const built = build('请把乐谱递给我。', { trusted: true })
  const doc = authorDoc(built)
  assert.equal(doc.sourceTrusted, true, '来源确实可信——问题不在来源')
  assert.equal(doc.recallClass, 'author-input')
  assert.equal(doc.authority, 'author-input')
  assert.equal(doc.actionAuthority, 'denied:not-action:request')
  assert.equal(doc.actionSemantics.verdict, 'request')
  const frame = frameFor(built, '钥匙 乐谱 递给我')
  assert.doesNotMatch(frame, /你曾做过/)
  assert.doesNotMatch(frame, /请把乐谱递给我。/)
  const result = selectMemory(new MemoryIndex(built.docs), '钥匙 乐谱 递给我')
  assert.ok(!result.hits.some(hit => hit.id === 'e1:author'))
  const excluded = result.excluded.find(item => item.id === 'e1:author')
  assert.equal(excluded.reason, 'author-input-not-fact')
  assert.equal(excluded.semanticVerdict, 'request')
  assert.equal(excluded.actionAuthority, 'denied:not-action:request')
})

test('G-B3 其它请求措辞同样降级（请/麻烦/能否/吧/给我）', () => {
  for (const text of ['麻烦你把门关上。', '能否把灯点亮？', '帮我把书拿来。', '把乐谱递给我吧。', '把钥匙给我。']) {
    const s = authorActionSemantics(text, { authorAliases: ALIASES })
    assert.notEqual(s.verdict, 'action', text)
    assert.equal(s.actionEstablished, false, text)
  }
})

// ── C. 计划 / 意图 / 假设不能自动形成行动记忆 ────────────────────────────────

test('G-C1 打算 / 准备 / 想要 均判为 intent', () => {
  for (const text of ['我打算把钥匙放回桌上。', '我准备推开门。', '我想把灯点亮。']) {
    assert.equal(authorActionSemantics(text, { authorAliases: ALIASES }).verdict, 'intent', text)
  }
})

test('G-C2 假设 / 条件 / 疑问 → 非行动，不注入', () => {
  for (const text of ['假如我打开门，会发生什么？', '如果我推开门会怎样？', '也许我把钥匙放回了桌上。']) {
    const built = build(text, { trusted: true })
    assert.equal(authorDoc(built).recallClass, 'author-input', text)
    assert.equal(authorDoc(built).sourceTrusted, true, text)
    assert.doesNotMatch(frameFor(built), /你曾做过/, text)
  }
})

// ── D. 否定 / 撤销 / 拒绝 ──────────────────────────────────────────────────

test('G-D1 我没有打开门。→ negation，不生成 action 记忆', () => {
  const built = build('我没有打开门。', { trusted: true })
  assert.equal(authorDoc(built).actionSemantics.verdict, 'negation')
  assert.equal(authorDoc(built).recallClass, 'author-input')
  assert.doesNotMatch(frameFor(built, '打开门 钥匙'), /你曾做过/)
})

test('G-D2 撤销 / 拒绝 / 否定变体均降级', () => {
  for (const text of ['我并未打开门。', '我不曾推开门。', '取消刚才那个动作。', '我拒绝交出钥匙。', '我并没有把钥匙放回桌上。']) {
    assert.notEqual(authorActionSemantics(text, { authorAliases: ALIASES }).verdict, 'action', text)
  }
})

// ── E. 引用 / OOC / 讨论中的行动描述 ───────────────────────────────────────

test('G-E1 他说：“我打开了门。” → quoted，引号内动作不算作者行动', () => {
  const text = '他说：“我打开了门。”'
  const s = authorActionSemantics(text, { authorAliases: ALIASES })
  assert.equal(s.verdict, 'quoted')
  const built = build(text, { trusted: true })
  assert.equal(authorDoc(built).recallClass, 'author-input')
  assert.doesNotMatch(frameFor(built, '打开门'), /你曾做过/)
})

test('G-E2 ASCII 直引号的转述同样保守降级（splitSentences 不切换 ASCII 引号状态）', () => {
  const s = authorActionSemantics('他说:"我打开了门。"', { authorAliases: ALIASES })
  assert.notEqual(s.verdict, 'action')
  assert.equal(s.actionEstablished, false)
})

test('G-E3 【我推开门】/（OOC）先不要推进剧情。→ ooc，不是已完成行动', () => {
  for (const text of ['【我推开门】', '（我推开门）', '[我推开门]', '（OOC）先不要推进剧情。']) {
    const built = build(text, { trusted: true })
    assert.equal(authorDoc(built).actionSemantics.verdict, 'ooc', text)
    assert.equal(authorDoc(built).recallClass, 'author-input', text)
    assert.doesNotMatch(frameFor(built, '推开门'), /你曾做过/, text)
  }
})

// ── F. 保守降级：不确定、混合语义、发言 ────────────────────────────────────

test('G-F1 无作者主体 / 第二人称歧义 / 无动作谓词 → indeterminate 或 speech', () => {
  assert.equal(authorActionSemantics('乐谱在桌上。').verdict, 'indeterminate')
  assert.equal(authorActionSemantics('你推开门。', { authorAliases: ALIASES }).verdict, 'indeterminate')
  assert.equal(authorActionSemantics('我觉得这里很安静。', { authorAliases: ALIASES }).verdict, 'speech')
  for (const text of ['我觉得这里很安静。', '乐谱在桌上。']) {
    const built = build(text, { trusted: true })
    assert.equal(authorDoc(built).recallClass, 'author-input', text)
    assert.ok(authorDoc(built).actionAuthority.startsWith('denied:not-action:'), text)
  }
})

test('G-F2 多句混合（一句行动 + 一句请求）整段保守降级，不猜测补足行动事实', () => {
  const text = '我把钥匙放回桌上。请把乐谱递给我。'
  const s = authorActionSemantics(text, { authorAliases: ALIASES })
  assert.notEqual(s.verdict, 'action')
  assert.ok(s.basis.includes('mixed-sentences-conservative-downgrade'))
  const built = build(text, { trusted: true })
  assert.equal(authorDoc(built).recallClass, 'author-input')
  assert.doesNotMatch(frameFor(built), /你曾做过/)
})

test('G-F3 后置否定在同一段输入内也能压过前半句的动作描述', () => {
  const text = '我推开门，但我其实没有推开门，只是假设了一下，什么都没有做。'
  const s = authorActionSemantics(text, { authorAliases: ALIASES })
  assert.notEqual(s.verdict, 'action')
  const built = build(text, { trusted: true })
  assert.equal(authorDoc(built).recallClass, 'author-input')
  assert.doesNotMatch(frameFor(built), /你曾做过/)
})

// ── G. 长输入与截断（复用 M6-D X2，不回退） ────────────────────────────────

test('G-G1 >240 字且后置否定的截断输入：X2 fail-closed 继续生效', () => {
  const authorText = `我已经完成了全部工作，${'细节'.repeat(140)}但实际上只是设想，并未执行。`
  assert.ok(authorText.length > 240)
  const event = {
    ...buildTurnEvent({
      storyId: 'story', sessionId: SESSION, turnSeq: 1, messageSeq: 5,
      authorText, assistantText: '雨还在下。',
    }),
    status: 'committed', id: 'long1',
  }
  assert.ok(event.authorScope.length < authorText.length, 'authorScope 应被截断')
  const built = buildMemoryIndex({ events: [event], knowledge: null, cast: CAST, authorAliases: ALIASES, authorInputTrust: new Map([['long1', true]]) })
  const doc = built.docs.find(d => d.id === 'long1:author')
  assert.equal(doc.sourceTrusted, true)
  assert.equal(doc.inputIncomplete, true)
  assert.equal(doc.recallClass, 'author-action-truncated')
  assert.equal(doc.actionAuthority, 'denied:input-truncated')
  const result = selectMemory(new MemoryIndex(built.docs), '已经完成 工作 设想')
  assert.ok(result.excluded.some(item => item.reason === 'truncated-author-input'))
  assert.doesNotMatch(formatMemoryFrame(result), /你曾做过/)
})

test('G-G2 长输入但语义本身是请求 / 否定时，即使未截断也不得升级', () => {
  const long = `请把${'乐谱'.repeat(120)}递给我。`
  const built = build(long, {
    trusted: true,
    extra: { evidence: { quote: '雨还在下。', authorChars: long.length } },
  })
  assert.equal(authorDoc(built).actionSemantics.verdict, 'request')
  assert.equal(authorDoc(built).recallClass, 'author-input')
  assert.equal(authorDoc(built).authority, 'author-input')
})

// ── H. 第三人称玩家行动与 NPC 自主行动对照 ─────────────────────────────────

test('G-H1 第三人称作者输入 → npc-subject，不冒充作者已完成行动', () => {
  const built = build('爱丽丝把乐谱翻到下一页。', { trusted: true })
  assert.equal(authorDoc(built).actionSemantics.verdict, 'npc-subject')
  assert.equal(authorDoc(built).recallClass, 'author-input')
  assert.equal(authorDoc(built).sourceTrusted, true)
})

test('G-H2 NPC 自主行动不因本轮修复被误判为玩家/作者行动', () => {
  const built = buildMemoryIndex({
    events: [{
      id: 't1', seq: 1, kind: 'turn', authority: 'prose', status: 'committed',
      summary: '', authorScope: '继续。',
      evidence: { quote: '爱丽丝把乐谱翻到下一页。爱丽推开门走进房间。' },
    }],
    knowledge: null, cast: CAST, authorAliases: ALIASES, playerCardId: 'player',
  })
  const npc = built.docs.find(doc => doc.recallClass === 'event' && doc.subjectKind === 'npc')
  const player = built.docs.find(doc => doc.recallClass === 'player-action')
  assert.ok(npc && /爱丽丝把乐谱翻到下一页/.test(npc.text))
  assert.ok(player && /爱丽推开门走进房间/.test(player.text))
  assert.notEqual(player.authority, 'author')
  assert.ok(!built.docs.some(doc => doc.recallClass === 'author-action'))
})

// ── I. 链路职责分离：来源验证在哪、语义判断在哪 ────────────────────────────

test('G-I1 authorInputTrustFor 对请求文本返回可信，但 buildMemoryIndex 不授予行动权威', () => {
  const authorText = '请把乐谱递给我。'
  const event = {
    ...buildTurnEvent({
      storyId: 'story', sessionId: SESSION, turnSeq: 18, messageSeq: 16,
      assistantText: '爱丽丝把乐谱翻到下一页。', authorText,
    }),
    id: 'e-native', seq: 1, status: 'committed',
  }
  const nativeEvents = [{
    seq: 9, type: 'user/message',
    data: { message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: authorText }] } },
  }]
  const trust = authorInputTrustFor({ events: [event], nativeEvents, sessionId: SESSION, visibleSeqs: [9] })
  assert.equal(trust.get('e-native'), true, 'A2 来源核验仍然通过')
  assert.equal(event.evidence.authorTextHash, digest(authorText))
  const built = buildMemoryIndex({ events: [event], knowledge: null, cast: CAST, authorAliases: ALIASES, authorInputTrust: trust })
  const doc = built.docs.find(d => d.id === 'e-native:author')
  assert.equal(doc.sourceTrusted, true)
  assert.equal(doc.actionAuthority, 'denied:not-action:request')
  assert.equal(doc.recallClass, 'author-input')
  assert.doesNotMatch(frameFor(built, '乐谱 递给我'), /你曾做过/)
})

test('G-I2 splitTurnEvidence 把语义结论与来源结论分开返回，不合并授权', () => {
  const split = splitTurnEvidence({ quote: '爱丽丝把乐谱翻到下一页。', authorScope: '请把乐谱递给我。', authorAliases: ALIASES, castNames: ['爱丽丝'] })
  assert.equal(split.authorKind, 'request')
  assert.equal(split.authorSemantics.verdict, 'request')
  assert.equal(split.authorSemantics.actionEstablished, false)
  assert.equal(split.authorSemantics.semanticAuthority, undefined, '语义层不持有来源权威')
  assert.ok(!('sourceTrusted' in split.authorSemantics), '语义层不产生来源信任')
})

test('G-I3 原始事件与作者输入不被改写（不通过改数据制造正确结果）', () => {
  const event = turn('e1', 1, '请把乐谱递给我。')
  const snapshot = JSON.parse(JSON.stringify(event))
  build('请把乐谱递给我。', { trusted: true })
  const built = buildMemoryIndex({ events: [event], knowledge: null, cast: CAST, authorAliases: ALIASES, authorInputTrust: new Map([['e1', true]]) })
  assert.deepEqual(event, snapshot)
  assert.equal(built.docs.find(d => d.id === 'e1:author').text, '请把乐谱递给我。')
})

test('G-I4 历史交流若被显式渲染，使用准确标签且绝不写成「你曾做过」', () => {
  for (const [verdict, label] of [
    ['request', '你曾要求'], ['question', '你曾问过'], ['intent', '你曾设想'],
    ['negation', '你曾否认'], ['quoted', '你曾写道'], ['ooc', '你曾写道'],
    ['indeterminate', '你曾说过'], ['speech', '你曾说过'],
  ]) {
    const frame = formatMemoryFrame({ hits: [{
      text: '示例输入。', recallClass: 'author-input', authority: 'author-input', semanticVerdict: verdict,
    }] })
    assert.match(frame, new RegExp(label), verdict)
    assert.match(frame, /非行动/, verdict)
    assert.doesNotMatch(frame, /你曾做过/, verdict)
  }
})

test('G-I5 空作者输入不产生文档，也不产生任何行动断言', () => {
  assert.equal(authorActionSemantics('   ').verdict, 'empty')
  const built = build('   ', { trusted: true })
  assert.equal(authorDoc(built), undefined)
  assert.doesNotMatch(frameFor(built), /你曾做过/)
})
