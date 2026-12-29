/**
 * Stage 2 R2 character-state 模块测试。
 *
 * 运行：node --test source/test/stage2-character-state.test.mjs
 * 仅使用 node:test / node:assert/strict 与 Node 内置模块；不调用模型、不访问网络、不触碰真实故事数据。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  ANCHOR_SCOPES,
  CHARACTER_STATE_VERSION,
  ENTRY_BUCKETS,
  ENTRY_KINDS,
  ENTRY_SOURCES,
  PERSONA_KERNEL_VERSION,
  STATE_FILE,
  addEntry,
  buildAnchor,
  buildCharacterView,
  canonicalJson,
  deriveAnchors,
  emptyCharacterState,
  ensureCharacter,
  extractPersonaKernel,
  extractPersonaKernelText,
  forkGeneration,
  loadCharacterState,
  saveCharacterState,
  stateDigest,
} from '../stage2/character-state.js'

const MODULE_URL = new URL('../stage2/character-state.js', import.meta.url).href
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const sha256 = value => createHash('sha256').update(value, 'utf8').digest('hex')

function tempDir(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sekai-stage2-charstate-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const CARD_A = `# 星野遥

## 基本
十七岁，摄影部成员。说话尾音常带“……”；习惯把相机挂在左肩，紧张时会反复检查快门线。

## 性格与行为
表面随和，实际对承诺异常认真。被叫到“小遥”时会先愣一下。
使用铁律：绝不主动向他人透露结城交给她的那张旧照片。

## 秘密
她曾在天台看见结城把钥匙藏在水槽下方；这件事她从未对任何人说起。

## 使用方式
作者填写说明：本段是给维护者的元信息，不属于人物人格，不应进入人格核。
`

const CARD_A_V2 = CARD_A.replace('挂在左肩', '挂在右肩')

const CARD_B = `# 结城奏

## 基本
同班同学，学生会书记。随身带着一本墨绿色封皮的记事本，写字时习惯把笔帽咬在嘴里。

## 秘密
把备用钥匙放在社团储物柜第三格，只有久美子知道这件事。
`

function seededState() {
  let state = emptyCharacterState({ storyId: 'story-1', branchId: 'main', generation: 1 })
  state = ensureCharacter(state, { cardId: 'haruka', name: '星野遥', cardRaw: CARD_A })
  state = ensureCharacter(state, { cardId: 'kanade', name: '结城奏', cardRaw: CARD_B })
  return state
}

function walkKeys(value, visitor, at = '$') {
  if (Array.isArray(value)) {
    value.forEach((item, index) => walkKeys(item, visitor, `${at}[${index}]`))
    return
  }
  if (value && typeof value === 'object') {
    for (const [key, nested] of Object.entries(value)) {
      visitor(key, `${at}.${key}`)
      walkKeys(nested, visitor, `${at}.${key}`)
    }
  }
}

// ---------------------------------------------------------------------------
// 常量与空状态
// ---------------------------------------------------------------------------

test('导出常量与空状态形状稳定', () => {
  assert.equal(CHARACTER_STATE_VERSION, 1)
  assert.equal(STATE_FILE, 'character-state.json')
  assert.equal(PERSONA_KERNEL_VERSION, 'persona-kernel-v1')
  assert.deepEqual(ENTRY_KINDS, [
    'experience',
    'knowledge',
    'relationship',
    'emotion',
    'goal',
    'commitment',
    'intention',
    'judgment',
    'expectation',
  ])
  for (const kind of ENTRY_KINDS) {
    assert.equal(typeof ENTRY_BUCKETS[kind], 'string', `${kind} 需要映射到 dynamic 桶`)
  }
  assert.deepEqual(Object.values(ENTRY_BUCKETS).sort(), [
    'commitments',
    'emotions',
    'expectations',
    'experiences',
    'goals',
    'intentions',
    'judgments',
    'knowledge',
    'relationships',
  ])
  assert.ok(ENTRY_SOURCES.includes('character-view'))
  assert.ok(ENTRY_SOURCES.includes('author'))
  assert.ok(ENTRY_SOURCES.includes('semantic'))
  assert.ok(ANCHOR_SCOPES.includes('detached'))
  assert.ok(ANCHOR_SCOPES.includes('present'))

  const empty = emptyCharacterState()
  assert.deepEqual(empty, {
    version: 1,
    storyId: '',
    branchId: '',
    generation: 0,
    revision: 0,
    updatedAt: 0,
    characters: {},
  })
  assert.equal('scene' in empty, false)
  assert.equal('world' in empty, false)

  const custom = emptyCharacterState({ storyId: 's-1', branchId: 'b-1', generation: 3 })
  assert.equal(custom.storyId, 's-1')
  assert.equal(custom.branchId, 'b-1')
  assert.equal(custom.generation, 3)
  assert.equal(custom.revision, 0)
  assert.equal(custom.updatedAt, 0)
  assert.throws(() => emptyCharacterState({ generation: -1 }), /generation/)
  // 每次调用返回独立对象
  assert.notEqual(emptyCharacterState(), emptyCharacterState())
})

// ---------------------------------------------------------------------------
// 人格核：确定性、逐字特异性、仅来自本人卡
// ---------------------------------------------------------------------------

test('persona kernel 是确定性的、保留卡片特异性的逐字摘录，并记录来源哈希/字符数', () => {
  const kernel1 = extractPersonaKernel(CARD_A)
  const kernel2 = extractPersonaKernel(CARD_A)
  assert.deepEqual(kernel1, kernel2)
  assert.equal(kernel1.kernelVersion, 'persona-kernel-v1')
  assert.equal(kernel1.sourceCardSha256, sha256(CARD_A))
  assert.equal(kernel1.sourceCardChars, CARD_A.length)

  // 卡片小节标题和具体正文必须逐字保留，不能变成丢掉特异性的通用摘要。
  for (const phrase of [
    '## 基本',
    '## 性格与行为',
    '## 秘密',
    '说话尾音常带“……”',
    '习惯把相机挂在左肩',
    '紧张时会反复检查快门线',
    '表面随和，实际对承诺异常认真',
    '被叫到“小遥”时会先愣一下',
    '使用铁律：绝不主动向他人透露结城交给她的那张旧照片',
    '她曾在天台看见结城把钥匙藏在水槽下方；这件事她从未对任何人说起',
  ]) {
    assert.ok(kernel1.text.includes(phrase), `人格核丢失具体内容：${phrase}`)
  }

  // 仅跳过明确的“使用方式”元信息节；人物核心设定即便放在“使用铁律”里也保留。
  assert.ok(!kernel1.text.includes('## 使用方式'))
  assert.ok(!kernel1.text.includes('作者填写说明'))
  assert.ok(!kernel1.text.includes('给维护者的元信息'))

  // 姓名单独存放在 character.name，不重复塞进人格核。
  assert.ok(!kernel1.text.startsWith('# 星野遥'))

  // 换行统一与 BOM：文本稳定；哈希/字符数仍对应原始 cardRaw。
  const crlf = CARD_A.replace(/\n/g, '\r\n')
  assert.equal(extractPersonaKernelText(crlf), kernel1.text)
  const bom = `\uFEFF${CARD_A}`
  const fromBom = extractPersonaKernel(bom)
  assert.equal(fromBom.text, kernel1.text)
  assert.equal(fromBom.sourceCardChars, bom.length)
  assert.notEqual(fromBom.sourceCardSha256, kernel1.sourceCardSha256)

  // 卡片具体改动会反映到人格核与哈希。
  const kernelV2 = extractPersonaKernel(CARD_A_V2)
  assert.notEqual(kernelV2.text, kernel1.text)
  assert.ok(kernelV2.text.includes('挂在右肩'))
  assert.ok(!kernelV2.text.includes('挂在左肩'))
  assert.notEqual(kernelV2.sourceCardSha256, kernel1.sourceCardSha256)

  // kernelVersion 只记录在元数据上，不改变正文。
  const customVersion = extractPersonaKernel(CARD_A, { kernelVersion: 'persona-kernel-v9' })
  assert.equal(customVersion.kernelVersion, 'persona-kernel-v9')
  assert.equal(customVersion.text, kernel1.text)

  // 只从本人卡抽取：A 的人格核不包含 B 的任何内容。
  assert.ok(!kernel1.text.includes('墨绿色封皮'))
  assert.ok(!kernel1.text.includes('储物柜第三格'))
  assert.ok(!kernel1.text.includes('久美子'))

  // 空卡 / 纯元信息卡等边界。
  assert.throws(() => extractPersonaKernel(''), /cardRaw/)
  assert.throws(() => extractPersonaKernel('   \n  '), /cardRaw/)
  assert.ok(extractPersonaKernel(CARD_B).text.includes('墨绿色封皮'))
})

// ---------------------------------------------------------------------------
// ensureCharacter：人格核物化、结构、幂等、不替换完整卡
// ---------------------------------------------------------------------------

test('ensureCharacter 物化稳定人格核与完整 dynamic 结构，不保存/替换完整卡，不消费 revision', () => {
  const base = emptyCharacterState({ storyId: 'story-1', branchId: 'main' })
  const baseSnapshot = structuredClone(base)
  const state = ensureCharacter(base, { cardId: 'haruka', name: '星野遥', cardRaw: CARD_A })

  assert.deepEqual(base, baseSnapshot, 'ensureCharacter 不得修改入参')
  assert.equal(state.revision, 0, 'ensureCharacter 不推进状态 revision')
  assert.equal(state.updatedAt, 1, 'ensureCharacter 推进逻辑 updatedAt')
  assert.equal(state.storyId, 'story-1')
  assert.equal(state.branchId, 'main')

  const character = state.characters.haruka
  assert.equal(character.characterId, 'haruka')
  assert.equal(character.name, '星野遥')
  assert.equal(character.lastSeq, 0)
  assert.deepEqual(Object.keys(character.persona).sort(), [
    'kernelVersion',
    'sourceCardChars',
    'sourceCardSha256',
    'text',
  ])
  assert.equal(character.persona.kernelVersion, 'persona-kernel-v1')
  assert.equal(character.persona.sourceCardSha256, sha256(CARD_A))
  assert.equal(character.persona.sourceCardChars, CARD_A.length)
  assert.ok(character.persona.text.includes('习惯把相机挂在左肩'))

  // 不保存完整卡、不用完整卡替换人格核。
  assert.ok(!('fullCard' in character))
  assert.ok(!('cardRaw' in character))
  assert.ok(!('card' in character))

  assert.deepEqual(Object.keys(character.dynamic), [
    'experiences',
    'knowledge',
    'relationships',
    'emotions',
    'goals',
    'commitments',
    'intentions',
    'judgments',
    'expectations',
  ])
  for (const bucket of Object.values(ENTRY_BUCKETS)) {
    assert.deepEqual(character.dynamic[bucket], [])
  }

  // 同一张卡重复 ensure 幂等：结构与 updatedAt 都不变。
  const again = ensureCharacter(state, { cardId: 'haruka', name: '星野遥', cardRaw: CARD_A })
  assert.deepEqual(again, state)
  assert.equal(again.updatedAt, state.updatedAt)

  // 省略 name 时从卡片 H1 推导；仍保留显式 name。
  const fromTitle = ensureCharacter(emptyCharacterState(), { cardId: 'kanade', cardRaw: CARD_B })
  assert.equal(fromTitle.characters.kanade.name, '结城奏')
  const explicit = ensureCharacter(emptyCharacterState(), { cardId: 'kanade', name: '奏', cardRaw: CARD_B })
  assert.equal(explicit.characters.kanade.name, '奏')

  // 自定义 kernelVersion 会进入 persona，并改变摘要。
  const custom = ensureCharacter(emptyCharacterState(), {
    cardId: 'haruka',
    name: '星野遥',
    cardRaw: CARD_A,
    kernelVersion: 'persona-kernel-v9',
  })
  assert.equal(custom.characters.haruka.persona.kernelVersion, 'persona-kernel-v9')
  assert.notEqual(stateDigest(custom), stateDigest(state))

  // 卡片变更后由 ensure 更新 persona，但保留动态状态、lastSeq，且不消费 revision。
  let withEntries = addEntry(seededState(), 'haruka', {
    kind: 'knowledge',
    text: '她记得旧照片背面有一行字。',
    evidence: ['e-000001'],
    asOfSeq: 1,
  })
  withEntries = addEntry(withEntries, 'kanade', {
    kind: 'knowledge',
    text: 'B 的秘密不与 A 共用。',
    evidence: ['e-000002'],
    asOfSeq: 2,
  })
  const revisionBefore = withEntries.revision
  const updatedBefore = withEntries.updatedAt
  const refreshed = ensureCharacter(withEntries, { cardId: 'haruka', name: '星野遥', cardRaw: CARD_A_V2 })
  assert.equal(refreshed.revision, revisionBefore)
  assert.equal(refreshed.updatedAt, updatedBefore + 1)
  assert.ok(refreshed.characters.haruka.persona.text.includes('挂在右肩'))
  assert.ok(!refreshed.characters.haruka.persona.text.includes('挂在左肩'))
  assert.equal(refreshed.characters.haruka.dynamic.knowledge.length, 1)
  assert.equal(refreshed.characters.haruka.lastSeq, 1)
  assert.equal(refreshed.characters.kanade.dynamic.knowledge.length, 1)
  assert.equal(refreshed.characters.haruka.persona.sourceCardSha256, sha256(CARD_A_V2))
  assert.ok(!refreshed.characters.haruka.persona.text.includes('墨绿色封皮'))

  // contactChannels 为可选人物路由信息，可设置/清空。
  const withChannels = ensureCharacter(state, {
    cardId: 'haruka',
    name: '星野遥',
    cardRaw: CARD_A,
    contactChannels: ['phone', ' letter '],
  })
  assert.deepEqual(withChannels.characters.haruka.contactChannels, ['phone', 'letter'])
  assert.ok(withChannels.updatedAt > state.updatedAt)
  const cleared = ensureCharacter(withChannels, {
    cardId: 'haruka',
    name: '星野遥',
    cardRaw: CARD_A,
    contactChannels: [],
  })
  assert.ok(!('contactChannels' in cleared.characters.haruka))

  // 参数校验。
  assert.throws(() => ensureCharacter(emptyCharacterState(), { cardRaw: CARD_A }), /cardId/)
  assert.throws(() => ensureCharacter(emptyCharacterState(), { cardId: 'x', cardRaw: '  ' }), /cardRaw/)
  assert.throws(() => ensureCharacter({}, { cardId: 'x', cardRaw: CARD_A }), /state/)
})

// ---------------------------------------------------------------------------
// addEntry：九种 kind、证据必填、允许集校验、纯函数、revision
// ---------------------------------------------------------------------------

test('addEntry 支持全部九种 kind，追加证据化条目并更新 lastSeq/updatedAt/revision', () => {
  let state = seededState()
  const seededSnapshot = structuredClone(state)
  const baseUpdatedAt = state.updatedAt
  const evidenceIds = []

  for (const [index, kind] of ENTRY_KINDS.entries()) {
    const evidence = [`e-${String(index + 1).padStart(4, '0')}`]
    evidenceIds.push(...evidence)
    const entry = {
      kind,
      text: `${kind}-text`,
      evidence,
      asOfSeq: index + 1,
      source: 'character-view',
    }
    if (kind === 'relationship') {
      entry.targetId = 'kanade'
      entry.status = 'open'
    }
    if (kind === 'goal') entry.confidence = 0.75
    state = addEntry(state, 'haruka', entry, {
      expectedRevision: state.revision,
      allowedEvidence: evidenceIds,
    })
  }

  assert.equal(state.revision, ENTRY_KINDS.length)
  assert.equal(state.updatedAt, baseUpdatedAt + ENTRY_KINDS.length)
  assert.equal(state.characters.haruka.lastSeq, ENTRY_KINDS.length)
  assert.equal(state.storyId, 'story-1')
  assert.equal(state.branchId, 'main')

  for (const [index, kind] of ENTRY_KINDS.entries()) {
    const bucket = state.characters.haruka.dynamic[ENTRY_BUCKETS[kind]]
    assert.equal(bucket.length, 1, `${kind} 应写入 ${ENTRY_BUCKETS[kind]}`)
    const stored = bucket[0]
    assert.match(stored.id, /^ent-[0-9a-f]{16}$/)
    assert.equal(stored.kind, kind)
    assert.equal(stored.text, `${kind}-text`)
    assert.deepEqual(stored.evidence, [`e-${String(index + 1).padStart(4, '0')}`])
    assert.equal(stored.asOfSeq, index + 1)
    assert.equal(stored.source, 'character-view')
  }
  assert.equal(state.characters.haruka.dynamic.relationships[0].targetId, 'kanade')
  assert.equal(state.characters.haruka.dynamic.relationships[0].status, 'open')
  assert.equal(state.characters.haruka.dynamic.goals[0].confidence, 0.75)

  // 只影响指定人物；另一个人物保持不变。
  assert.deepEqual(state.characters.kanade, seededSnapshot.characters.kanade)

  // 不同 kind 写入不同桶，互不混淆（kanade 的桶仍为空）。
  for (const kind of ENTRY_KINDS) {
    assert.deepEqual(state.characters.kanade.dynamic[ENTRY_BUCKETS[kind]], [])
  }

  // 输入状态没有被修改。
  const fresh = seededState()
  assert.deepEqual(fresh, seededSnapshot)
})

test('addEntry 条目 id 稳定；同一起点相同输入得到相同 id，重复追加不会撞 id', () => {
  const entry = { kind: 'knowledge', text: '稳定条目', evidence: ['e-000001'], asOfSeq: 2 }
  const a = addEntry(seededState(), 'haruka', entry)
  const b = addEntry(seededState(), 'haruka', entry)
  assert.equal(a.characters.haruka.dynamic.knowledge[0].id, b.characters.haruka.dynamic.knowledge[0].id)
  assert.equal(a.characters.haruka.dynamic.knowledge[0].id.length, 20)

  const twice = addEntry(a, 'haruka', entry)
  assert.equal(twice.characters.haruka.dynamic.knowledge.length, 2)
  assert.notEqual(
    twice.characters.haruka.dynamic.knowledge[0].id,
    twice.characters.haruka.dynamic.knowledge[1].id,
  )
  assert.equal(stateDigest(a).length, 64)

  // 规范化：text 去首尾空白、evidence 去重去空白、asOfSeq 默认取当前 lastSeq。
  const normalized = addEntry(seededState(), 'haruka', {
    kind: 'emotion',
    text: '  有点不安  ',
    evidence: [' e-000001 ', 'e-000001', 'e-000002'],
  })
  const stored = normalized.characters.haruka.dynamic.emotions[0]
  assert.equal(stored.text, '有点不安')
  assert.deepEqual(stored.evidence, ['e-000001', 'e-000002'])
  assert.equal(stored.asOfSeq, 0)
  assert.equal(stored.source, 'character-view')
  assert.equal(normalized.characters.haruka.lastSeq, 0)

  // 显式 author / semantic 来源与 confidence 保留。
  const authored = addEntry(seededState(), 'kanade', {
    kind: 'experience',
    text: '作者确认的经历',
    evidence: ['author-note-1'],
    asOfSeq: 7,
    source: 'author',
    confidence: 1,
  })
  const authoredEntry = authored.characters.kanade.dynamic.experiences[0]
  assert.equal(authoredEntry.source, 'author')
  assert.equal(authoredEntry.confidence, 1)
  assert.equal(authored.characters.kanade.lastSeq, 7)
})

test('addEntry 对所有 kind 强制非空 evidence，并校验 kind/text/source/confidence/allowlist', () => {
  const base = seededState()
  const baseSnapshot = structuredClone(base)
  const baseDigest = stateDigest(base)

  for (const kind of ENTRY_KINDS) {
    for (const badEvidence of [undefined, [], ['   '], 'e-000001', [42]]) {
      assert.throws(
        () => addEntry(base, 'haruka', { kind, text: 'x', evidence: badEvidence }),
        /evidence/i,
        `${kind} 的坏 evidence=${JSON.stringify(badEvidence)} 必须被拒绝`,
      )
    }
  }

  assert.throws(() => addEntry(base, 'haruka', { kind: 'knowledge', text: '   ', evidence: ['e-1'] }), /text/i)
  assert.throws(() => addEntry(base, 'haruka', { kind: 'mood', text: 'x', evidence: ['e-1'] }), /kind/i)
  assert.throws(
    () => addEntry(base, 'haruka', { kind: 'knowledge', text: 'x', evidence: ['e-1'], source: 'global-fact' }),
    /source/i,
  )
  assert.throws(
    () => addEntry(base, 'haruka', { kind: 'knowledge', text: 'x', evidence: ['e-1'], confidence: 1.2 }),
    /confidence/i,
  )
  assert.throws(
    () => addEntry(base, 'haruka', { kind: 'knowledge', text: 'x', evidence: ['e-1'], confidence: Number.NaN }),
    /confidence/i,
  )
  assert.throws(
    () => addEntry(base, 'haruka', { kind: 'knowledge', text: 'x', evidence: ['e-1'], asOfSeq: -1 }),
    /asOfSeq/i,
  )
  assert.throws(() => addEntry(base, 'nobody', { kind: 'knowledge', text: 'x', evidence: ['e-1'] }), /unknown character/i)
  assert.throws(() => addEntry(base, '', { kind: 'knowledge', text: 'x', evidence: ['e-1'] }), /characterId/i)
  assert.throws(() => addEntry(base, 'haruka', { kind: 'knowledge', text: 'x', evidence: ['e-1'], targetId: 3 }), /targetId/i)
  assert.throws(() => addEntry(base, 'haruka', { kind: 'knowledge', text: 'x', evidence: ['e-1'], status: 3 }), /status/i)

  // 提供允许证据集时，任何不在集合中的 evidence id 都会被拒绝（数组 / Set / 空集合）。
  assert.throws(
    () => addEntry(base, 'haruka', { kind: 'knowledge', text: 'x', evidence: ['e-1', 'e-2'] }, { allowedEvidence: ['e-1'] }),
    /unknown evidence/i,
  )
  assert.throws(
    () => addEntry(base, 'haruka', { kind: 'judgment', text: 'x', evidence: ['e-2'] }, { allowedEvidence: new Set(['e-1']) }),
    /unknown evidence/i,
  )
  assert.throws(
    () => addEntry(base, 'haruka', { kind: 'knowledge', text: 'x', evidence: ['e-1'] }, { allowedEvidence: [] }),
    /unknown evidence/i,
  )
  assert.throws(
    () => addEntry(base, 'haruka', { kind: 'knowledge', text: 'x', evidence: ['e-1'] }, { allowedEvidence: ['  '] }),
    /allowedEvidence/i,
  )
  assert.throws(
    () => addEntry(base, 'haruka', { kind: 'knowledge', text: 'x', evidence: ['e-1'] }, { allowedEvidence: 'e-1' }),
    /allowedEvidence/i,
  )

  // 允许集内全部命中则通过；Set 同样可用。
  const ok = addEntry(
    base,
    'haruka',
    { kind: 'knowledge', text: '在允许集内', evidence: ['e-1'] },
    { allowedEvidence: ['e-1', 'e-2'] },
  )
  assert.equal(ok.characters.haruka.dynamic.knowledge[0].evidence[0], 'e-1')
  const okSet = addEntry(
    base,
    'haruka',
    { kind: 'knowledge', text: '在允许集内', evidence: ['e-2'] },
    { allowedEvidence: new Set(['e-2']) },
  )
  assert.equal(okSet.characters.haruka.dynamic.knowledge[0].evidence[0], 'e-2')

  // allowedEvidence 也可作为第 4 个位置参数直接传入（数组 / Set）。
  assert.throws(
    () => addEntry(base, 'haruka', { kind: 'knowledge', text: 'x', evidence: ['e-3'] }, ['e-1', 'e-2']),
    /unknown evidence/i,
  )
  const okPositional = addEntry(
    base,
    'haruka',
    { kind: 'knowledge', text: '位置参数允许集', evidence: ['e-2'] },
    ['e-1', 'e-2'],
  )
  assert.equal(okPositional.characters.haruka.dynamic.knowledge[0].evidence[0], 'e-2')
  const okPositionalSet = addEntry(
    base,
    'haruka',
    { kind: 'knowledge', text: '位置参数 Set', evidence: ['e-2'] },
    new Set(['e-2']),
  )
  assert.equal(okPositionalSet.characters.haruka.dynamic.knowledge[0].evidence[0], 'e-2')
  assert.throws(
    () => addEntry(base, 'haruka', { kind: 'knowledge', text: 'x', evidence: ['e-2'] }, { allowedEvidence: ['e-1'] }, ['e-2']),
    /twice/i,
  )

  // 不提供允许集时任何非空 evidence 字符串都按证据引用保存（由调用方负责证据来源）。
  const unchecked = addEntry(base, 'haruka', { kind: 'experience', text: 'x', evidence: ['author-note-7'] })
  assert.equal(unchecked.characters.haruka.dynamic.experiences[0].evidence[0], 'author-note-7')

  // 所有失败路径都不修改入参。
  assert.deepEqual(base, baseSnapshot)
  assert.equal(stateDigest(base), baseDigest)
})

test('addEntry 的 expectedRevision 做乐观 CAS；冲突时不修改入参', () => {
  let state = seededState()
  state = addEntry(state, 'haruka', { kind: 'knowledge', text: '第一条', evidence: ['e-000001'] })
  state = addEntry(state, 'kanade', { kind: 'knowledge', text: '另一人的条目', evidence: ['e-000002'] })
  const before = structuredClone(state)
  const digestBefore = stateDigest(state)
  assert.equal(state.revision, 2)
  const harukaBefore = structuredClone(state.characters.haruka)
  const kanadeBefore = structuredClone(state.characters.kanade)

  assert.throws(
    () => addEntry(state, 'haruka', { kind: 'knowledge', text: '冲突条目', evidence: ['e-000003'] }, { expectedRevision: 1 }),
    /revision conflict/i,
  )
  assert.deepEqual(state, before)
  assert.equal(stateDigest(state), digestBefore)

  const next = addEntry(
    state,
    'haruka',
    { kind: 'knowledge', text: '第二条', evidence: ['e-000003'] },
    { expectedRevision: 2 },
  )
  assert.equal(next.revision, 3)
  assert.equal(next.characters.haruka.dynamic.knowledge.length, 2)
  assert.deepEqual(state.characters.haruka, harukaBefore)
  assert.deepEqual(state.characters.kanade, kanadeBefore)
  // 未指定 expectedRevision 时不做 CAS。
  const noCas = addEntry(state, 'kanade', { kind: 'emotion', text: '不检查 revision', evidence: ['e-000004'] })
  assert.equal(noCas.revision, 3)
  assert.equal(noCas.characters.kanade.dynamic.emotions.length, 1)
  assert.throws(
    () => addEntry(state, 'haruka', { kind: 'knowledge', text: 'x', evidence: ['e-1'] }, { expectedRevision: -1 }),
    /expectedRevision/i,
  )
})

// ---------------------------------------------------------------------------
// 一次性角色视图：隔离、公开/已知事件、证据引用
// ---------------------------------------------------------------------------

test('buildCharacterView 只读该角色自己的条目 + 显式公开/已知事实，隔离其他角色私有知识', () => {
  let state = seededState()
  state = addEntry(state, 'haruka', {
    kind: 'knowledge',
    text: 'HARUKA-KNOWLEDGE 她在天台捡到一枚铜制书签。',
    evidence: ['e-000010'],
    asOfSeq: 10,
  })
  state = addEntry(state, 'haruka', {
    kind: 'judgment',
    text: 'HARUKA-JUDGMENT 她认为结城在隐瞒什么。',
    evidence: ['e-000010'],
    asOfSeq: 10,
  })
  state = addEntry(state, 'haruka', {
    kind: 'emotion',
    text: 'HARUKA-EMOTION 不安。',
    evidence: ['e-000010'],
    asOfSeq: 10,
  })
  state = addEntry(state, 'haruka', {
    kind: 'goal',
    text: 'HARUKA-GOAL 弄清铜制书签的来历。',
    evidence: ['e-000011'],
    asOfSeq: 11,
  })
  state = addEntry(state, 'kanade', {
    kind: 'knowledge',
    text: 'KANADE-SECRET 备用钥匙在储物柜第三格。',
    evidence: ['e-000020'],
    asOfSeq: 20,
  })
  state = addEntry(state, 'kanade', {
    kind: 'judgment',
    text: 'KANADE-JUDGMENT 不能让遥知道钥匙的事。',
    evidence: ['e-000020'],
    asOfSeq: 20,
  })
  state = addEntry(state, 'kanade', {
    kind: 'emotion',
    text: 'KANADE-EMOTION 愧疚。',
    evidence: ['e-000020'],
    asOfSeq: 20,
  })

  const events = [
    { eventId: 'e-000010', seq: 10, text: 'EVENT-A-PRIVATE 她在天台捡到书签。' },
    { eventId: 'e-000020', seq: 20, text: 'EVENT-B-PRIVATE 结城把钥匙放进储物柜。' },
    { eventId: 'e-000030', seq: 30, text: 'EVENT-PUBLIC 学园祭定于周六举行。' },
    { eventId: 'e-000040', seq: 40, text: 'EVENT-UNKNOWN 无人知晓的角落。' },
  ]
  const stateBefore = structuredClone(state)
  const digestBefore = stateDigest(state)

  const viewA = buildCharacterView({
    state,
    characterId: 'haruka',
    events,
    publicEventIds: ['e-000030'],
    knownEventIds: ['e-000010'],
  })
  assert.equal(viewA.characterId, 'haruka')
  assert.equal(typeof viewA.text, 'string')
  assert.ok(viewA.text.includes('HARUKA-KNOWLEDGE'))
  assert.ok(viewA.text.includes('HARUKA-JUDGMENT'))
  assert.ok(viewA.text.includes('HARUKA-EMOTION'))
  assert.ok(viewA.text.includes('HARUKA-GOAL'))
  assert.ok(viewA.text.includes('EVENT-A-PRIVATE'))
  assert.ok(viewA.text.includes('EVENT-PUBLIC'))
  assert.ok(viewA.text.includes('e-000010'))
  assert.ok(viewA.text.includes('e-000030'))

  // 私有隔离：B 的条目、B 的私有事件、未公开且 A 不知道的事件、任何人的人格核都不进入 A 的视图。
  for (const forbidden of [
    'KANADE-SECRET',
    'KANADE-JUDGMENT',
    'KANADE-EMOTION',
    'EVENT-B-PRIVATE',
    'EVENT-UNKNOWN',
    '墨绿色封皮',
    '挂在左肩',
    '旧照片',
  ]) {
    assert.ok(!viewA.text.includes(forbidden), `A 的视图泄漏了 ${forbidden}`)
  }

  // allowedEvidenceRefs = A 自己条目的 evidence + 实际渲染的公开/已知事件 id。
  assert.deepEqual([...viewA.allowedEvidenceRefs].sort(), ['e-000010', 'e-000011', 'e-000030'])

  // privateKnowledge 只含 A 自己的 knowledge/judgment，以及仅 A 知道的事件；不含情绪/目标/公开事件/B 条目。
  const privateTextsA = viewA.privateKnowledge.map(item => item.text).join('\n')
  assert.ok(privateTextsA.includes('HARUKA-KNOWLEDGE'))
  assert.ok(privateTextsA.includes('HARUKA-JUDGMENT'))
  assert.ok(!privateTextsA.includes('HARUKA-EMOTION'))
  assert.ok(!privateTextsA.includes('HARUKA-GOAL'))
  assert.ok(!privateTextsA.includes('KANADE'))
  assert.ok(!privateTextsA.includes('EVENT-PUBLIC'))
  assert.ok(viewA.privateKnowledge.some(item => item.eventId === 'e-000010'))

  // B 的视图：看到自己的条目、B 的已知事件、公开事件；看不到 A 的私有内容。
  const viewB = buildCharacterView({
    state,
    characterId: 'kanade',
    events,
    publicEventIds: ['e-000030'],
    knownEventIds: ['e-000020', 'e-000040'],
  })
  assert.ok(viewB.text.includes('KANADE-SECRET'))
  assert.ok(viewB.text.includes('KANADE-JUDGMENT'))
  assert.ok(viewB.text.includes('KANADE-EMOTION'))
  assert.ok(viewB.text.includes('EVENT-B-PRIVATE'))
  assert.ok(viewB.text.includes('EVENT-UNKNOWN'))
  assert.ok(viewB.text.includes('EVENT-PUBLIC'))
  for (const forbidden of ['HARUKA-KNOWLEDGE', 'HARUKA-JUDGMENT', 'HARUKA-EMOTION', 'HARUKA-GOAL', 'EVENT-A-PRIVATE', '铜制书签', '挂在左肩', '墨绿色封皮']) {
    assert.ok(!viewB.text.includes(forbidden), `B 的视图泄漏了 ${forbidden}`)
  }
  assert.deepEqual([...viewB.allowedEvidenceRefs].sort(), ['e-000020', 'e-000030', 'e-000040'])
  const privateTextsB = viewB.privateKnowledge.map(item => item.text).join('\n')
  assert.ok(privateTextsB.includes('KANADE-SECRET'))
  assert.ok(!privateTextsB.includes('KANADE-EMOTION'))
  assert.ok(!privateTextsB.includes('HARUKA'))
  assert.ok(!privateTextsB.includes('EVENT-PUBLIC'))
  // knownEventIds 中非公开的事件属于该角色已知事实，进入 privateKnowledge；公开事件不算私有。
  assert.ok(privateTextsB.includes('EVENT-UNKNOWN'))

  // 不传事件时只包含自己的条目，allowedEvidenceRefs 只来自自己的 evidence。
  const bare = buildCharacterView({ state, characterId: 'haruka' })
  assert.ok(bare.text.includes('HARUKA-KNOWLEDGE'))
  assert.ok(!bare.text.includes('EVENT-PUBLIC'))
  assert.deepEqual([...bare.allowedEvidenceRefs].sort(), ['e-000010', 'e-000011'])
  assert.ok(!JSON.stringify(bare).includes('KANADE'))

  // 纯函数：不修改状态、不产生持久化字段；返回对象没有 scene/world 键。
  assert.deepEqual(state, stateBefore)
  assert.equal(stateDigest(state), digestBefore)
  assert.equal('scene' in viewA, false)
  // M3：一次性 CharacterView 还返回本人状态投影（九桶），不含其他角色/世界状态，供 consideration 消费。
  assert.ok(viewA.state && typeof viewA.state === 'object')
  assert.equal(Array.isArray(viewA.state.knowledge), true)
  assert.ok(viewA.state.knowledge.some(item => String(item.text).includes('HARUKA-KNOWLEDGE')))
  assert.equal(JSON.stringify(viewA.state).includes('KANADE'), false)
  assert.equal('world' in viewA, false)
  assert.equal('scene' in bare, false)

  // 错误路径。
  assert.throws(() => buildCharacterView({ state, characterId: 'nobody' }), /unknown character/i)
  assert.throws(() => buildCharacterView({ state }), /characterId/i)
  assert.throws(() => buildCharacterView({ state, characterId: 'haruka', events: 'bad' }), /events/i)
  assert.throws(
    () => buildCharacterView({ state, characterId: 'haruka', events: [{ eventId: 'e-1' }], publicEventIds: ['e-1'] }),
    /no text/i,
  )
  assert.throws(
    () => buildCharacterView({ state, characterId: 'haruka', events: [{}], publicEventIds: ['e-1'] }),
    /eventId/i,
  )
})

// ---------------------------------------------------------------------------
// 锚点：只有路由字段，无人格核/私密文本
// ---------------------------------------------------------------------------

test('buildAnchor 只含路由字段与开放的 goal/commitment/intention，绝不含人格核或私密状态', () => {
  let state = seededState()
  state = ensureCharacter(state, {
    cardId: 'haruka',
    name: '星野遥',
    cardRaw: CARD_A,
    contactChannels: ['phone', 'letter'],
  })
  const entries = [
    { kind: 'goal', text: 'ANCHOR-OPEN-GOAL 在学园祭前修好旧相机', evidence: ['e-000001'], asOfSeq: 1 },
    { kind: 'commitment', text: 'ANCHOR-OPEN-COMMIT 答应结城保守秘密', evidence: ['e-000002'], asOfSeq: 2 },
    { kind: 'intention', text: 'ANCHOR-OPEN-INTENT 周五放学后去天台', evidence: ['e-000003'], asOfSeq: 3 },
    { kind: 'goal', text: 'ANCHOR-CLOSED-GOAL 已完成的目标', evidence: ['e-000004'], asOfSeq: 4, status: 'completed' },
    { kind: 'commitment', text: 'ANCHOR-CLOSED-COMMIT 已撤回的承诺', evidence: ['e-000005'], asOfSeq: 5, status: 'withdrawn' },
    { kind: 'intention', text: 'ANCHOR-CLOSED-INTENT 已放弃的意图', evidence: ['e-000006'], asOfSeq: 6, status: 'abandoned' },
    { kind: 'emotion', text: 'ANCHOR-EMOTION 紧张得手抖', evidence: ['e-000007'], asOfSeq: 7 },
    { kind: 'knowledge', text: 'ANCHOR-KNOWLEDGE 水槽下方的秘密', evidence: ['e-000008'], asOfSeq: 8 },
    { kind: 'experience', text: 'ANCHOR-EXPERIENCE 在天台看见钥匙', evidence: ['e-000009'], asOfSeq: 9 },
    { kind: 'relationship', text: 'ANCHOR-RELATIONSHIP 对结城保持礼貌距离', evidence: ['e-000010'], asOfSeq: 10, targetId: 'kanade' },
    { kind: 'judgment', text: 'ANCHOR-JUDGMENT 结城在隐瞒', evidence: ['e-000011'], asOfSeq: 11 },
    { kind: 'expectation', text: 'ANCHOR-EXPECTATION 期待学园祭', evidence: ['e-000012'], asOfSeq: 12 },
  ]
  for (const entry of entries) state = addEntry(state, 'haruka', entry)

  const stateBefore = structuredClone(state)
  const anchor = buildAnchor(state.characters.haruka, { stateRevision: state.revision, asOfSeq: 12 })

  // 字段白名单：只有路由信息。
  assert.deepEqual(Object.keys(anchor).sort(), [
    'asOfSeq',
    'characterId',
    'contactChannels',
    'name',
    'openLoops',
    'scope',
    'stateRevision',
  ])
  assert.equal(anchor.characterId, 'haruka')
  assert.equal(anchor.name, '星野遥')
  assert.equal(anchor.scope, 'detached')
  assert.equal(anchor.stateRevision, state.revision)
  assert.equal(anchor.asOfSeq, 12)
  assert.deepEqual(anchor.contactChannels, ['phone', 'letter'])

  // openLoops 只来自未闭合的 goal / commitment / intention；闭合状态和其他 kind 都不进入。
  assert.deepEqual(anchor.openLoops, [
    'ANCHOR-OPEN-GOAL 在学园祭前修好旧相机',
    'ANCHOR-OPEN-COMMIT 答应结城保守秘密',
    'ANCHOR-OPEN-INTENT 周五放学后去天台',
  ])

  const serialized = JSON.stringify(anchor)
  for (const marker of [
    'ANCHOR-CLOSED-GOAL',
    'ANCHOR-CLOSED-COMMIT',
    'ANCHOR-CLOSED-INTENT',
    'ANCHOR-EMOTION',
    'ANCHOR-KNOWLEDGE',
    'ANCHOR-EXPERIENCE',
    'ANCHOR-RELATIONSHIP',
    'ANCHOR-JUDGMENT',
    'ANCHOR-EXPECTATION',
    '证据',
    'evidence',
    'confidence',
    'persona',
    '挂在左肩',
    '旧照片',
    '水槽下方',
    '墨绿色封皮',
  ]) {
    assert.ok(!serialized.includes(marker), `锚点泄漏了 ${marker}`)
  }
  assert.ok(serialized.length < 1000, `锚点体积过大：${serialized.length}`)
  assert.ok(serialized.length < JSON.stringify(state.characters.haruka).length, '锚点应远小于完整人物状态')

  // 只读：buildAnchor 不修改人物状态。
  assert.deepEqual(state, stateBefore)

  // 缺省 asOfSeq 取人物 lastSeq/条目最大 asOfSeq；缺省 scope 为 detached；人物无频道时省略该字段。
  const defaultAnchor = buildAnchor(state.characters.haruka, { stateRevision: 1 })
  assert.equal(defaultAnchor.asOfSeq, 12)
  assert.equal(defaultAnchor.scope, 'detached')
  assert.deepEqual(defaultAnchor.contactChannels, ['phone', 'letter'])

  const { contactChannels: _omitted, ...bareCharacter } = state.characters.haruka
  const bareAnchor = buildAnchor(bareCharacter, { stateRevision: 0 })
  assert.deepEqual(Object.keys(bareAnchor).sort(), ['asOfSeq', 'characterId', 'name', 'openLoops', 'scope', 'stateRevision'])
  assert.equal('contactChannels' in bareAnchor, false)
  assert.equal(bareAnchor.stateRevision, 0)

  // 显式 contactChannels 覆盖人物自带的频道；空数组则省略。
  const override = buildAnchor(state.characters.haruka, {
    stateRevision: 2,
    asOfSeq: 3,
    scope: 'present',
    contactChannels: ['email'],
  })
  assert.deepEqual(override.contactChannels, ['email'])
  assert.equal(override.scope, 'present')
  assert.equal(override.asOfSeq, 3)
  const emptyChannels = buildAnchor(state.characters.haruka, { stateRevision: 2, contactChannels: [] })
  assert.equal('contactChannels' in emptyChannels, false)

  // 开放环去重、截断；status 缺省视为开放。
  let loopState = ensureCharacter(emptyCharacterState(), { cardId: 'x', name: 'X', cardRaw: CARD_B })
  loopState = addEntry(loopState, 'x', { kind: 'goal', text: '重复目标', evidence: ['e-1'] })
  loopState = addEntry(loopState, 'x', { kind: 'goal', text: '重复目标', evidence: ['e-1'] })
  loopState = addEntry(loopState, 'x', { kind: 'intention', text: '长'.repeat(300), evidence: ['e-1'] })
  loopState = addEntry(loopState, 'x', { kind: 'goal', text: '大小写状态', evidence: ['e-1'], status: 'DONE' })
  const loopAnchor = buildAnchor(loopState.characters.x, { stateRevision: 1 })
  assert.equal(loopAnchor.openLoops.filter(text => text === '重复目标').length, 1)
  assert.equal(loopAnchor.openLoops.length, 2)
  assert.ok(loopAnchor.openLoops.some(text => text.length <= 160 && text.endsWith('…')))
  assert.ok(!loopAnchor.openLoops.includes('大小写状态'))

  // 参数校验。
  assert.throws(() => buildAnchor(state.characters.haruka, { stateRevision: 1, scope: 'always' }), /scope/i)
  assert.throws(() => buildAnchor({ name: '无 id' }), /characterId/i)
  assert.throws(() => buildAnchor(state.characters.haruka, { stateRevision: -1 }), /stateRevision/i)
  assert.throws(() => buildAnchor(state.characters.haruka, { stateRevision: 1, asOfSeq: -1 }), /asOfSeq/i)
})

test('deriveAnchors 为每个人物生成轻量锚点，不包含任何人格核或私密条目', () => {
  let state = seededState()
  state = addEntry(state, 'haruka', { kind: 'goal', text: 'OPEN-A 查明旧照片的来历', evidence: ['e-000001'], asOfSeq: 4 })
  state = addEntry(state, 'haruka', { kind: 'emotion', text: 'PRIVATE-A-EMOTION 不安', evidence: ['e-000001'], asOfSeq: 4 })
  state = addEntry(state, 'kanade', { kind: 'knowledge', text: 'PRIVATE-B-KNOWLEDGE 钥匙在储物柜', evidence: ['e-000002'], asOfSeq: 6 })
  state = addEntry(state, 'kanade', { kind: 'intention', text: 'OPEN-B 把钥匙交给久美子', evidence: ['e-000002'], asOfSeq: 6 })

  const anchors = deriveAnchors(state)
  assert.deepEqual(Object.keys(anchors).sort(), ['haruka', 'kanade'])
  for (const [characterId, anchor] of Object.entries(anchors)) {
    assert.equal(anchor.characterId, characterId)
    assert.equal(anchor.scope, 'detached')
    assert.equal(anchor.stateRevision, state.revision)
    assert.equal(anchor.asOfSeq, state.characters[characterId].lastSeq)
    assert.deepEqual(Object.keys(anchor).sort(), [
      'asOfSeq',
      'characterId',
      'name',
      'openLoops',
      'scope',
      'stateRevision',
    ])
  }
  assert.deepEqual(anchors.haruka.openLoops, ['OPEN-A 查明旧照片的来历'])
  assert.deepEqual(anchors.kanade.openLoops, ['OPEN-B 把钥匙交给久美子'])
  assert.equal(anchors.kanade.contactChannels, undefined)

  const serialized = JSON.stringify(anchors)
  for (const marker of [
    'PRIVATE-A-EMOTION',
    'PRIVATE-B-KNOWLEDGE',
    '挂在左肩',
    '墨绿色封皮',
    '水槽下方',
    '储物柜第三格',
    'persona',
    'evidence',
  ]) {
    assert.ok(!serialized.includes(marker), `anchors 泄漏了 ${marker}`)
  }
  assert.ok(serialized.length < 1000, `anchors 体积过大：${serialized.length}`)

  // scope 透传；每人物 asOfSeq 各自独立（A=4, B=6）。
  const present = deriveAnchors(state, { scope: 'present' })
  assert.equal(present.haruka.scope, 'present')
  assert.equal(present.kanade.scope, 'present')
  assert.equal(present.haruka.asOfSeq, 4)
  assert.equal(present.kanade.asOfSeq, 6)
  const offstage = deriveAnchors(state, { scope: 'active-offstage' })
  assert.equal(offstage.haruka.scope, 'active-offstage')

  // 空状态 -> 空映射；非法 scope 抛错。
  assert.deepEqual(deriveAnchors(emptyCharacterState()), {})
  assert.throws(() => deriveAnchors(state, { scope: 'always' }), /scope/i)
  assert.throws(() => deriveAnchors({}), /state/i)
})

// ---------------------------------------------------------------------------
// 持久化：原子写、CAS、损坏保护、无 scene/world
// ---------------------------------------------------------------------------

test('save/load 往返一致、CAS 生效、原子写不残留临时文件、只写 character-state.json', t => {
  const dir = tempDir(t)
  const file = path.join(dir, STATE_FILE)
  assert.equal(loadCharacterState(dir), null, '缺失文件返回 null')

  let state = seededState()
  state = addEntry(state, 'haruka', { kind: 'knowledge', text: '旧照片的背面写着日期。', evidence: ['e-000001'], asOfSeq: 1 })
  state = addEntry(state, 'haruka', { kind: 'emotion', text: '提到旧照片时她会沉默。', evidence: ['e-000001'], asOfSeq: 1 })
  const stateSnapshot = structuredClone(state)
  const digestBefore = stateDigest(state)
  assert.equal(state.revision, 2)

  // 空文件视为 revision 0。保存本身推进 1 版：state 已在内存中推进到 revision 2，落盘 max(0, 2) + 1 = 3。
  const saved = saveCharacterState(dir, state, { expectedRevision: 0, now: 1700000000000 })
  assert.deepEqual(state, stateSnapshot, 'save 不修改入参')
  assert.equal(stateDigest(state), digestBefore)
  assert.equal(saved.revision, 3)
  assert.equal(saved.updatedAt, 1700000000000)
  assert.equal(saved.storyId, 'story-1')
  assert.equal(saved.branchId, 'main')
  assert.equal(saved.generation, 1)
  assert.deepEqual(saved.characters.haruka.dynamic.knowledge[0].evidence, ['e-000001'])

  // 文件是合法 JSON，内容与返回对象一致；目录里只有状态文件（无临时文件残留）。
  assert.ok(existsSync(file))
  const raw = readFileSync(file, 'utf8')
  assert.ok(raw.endsWith('\n'))
  assert.deepEqual(JSON.parse(raw), saved)
  assert.deepEqual(readdirSync(dir), [STATE_FILE])
  const loaded = loadCharacterState(dir)
  assert.deepEqual(loaded, saved)
  assert.equal(stateDigest(loaded), stateDigest(saved))
  // save 显式设置 now 后 updatedAt 从逻辑时钟 4 变为 1700000000000，因此保存后的摘要不同于保存前；
  // 但落盘内容与返回对象、加载结果必须逐字节一致。
  assert.notEqual(stateDigest(saved), digestBefore)

  // CAS：期望 revision 过期则拒绝，且不覆盖磁盘。
  assert.throws(() => saveCharacterState(dir, saved, { expectedRevision: 0 }), /revision conflict/i)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), saved)

  // 期望 revision 匹配：每次保存都再 +1，落盘 revision 前进到 4；未给 now 时保留内存 updatedAt。
  const saved2 = saveCharacterState(dir, saved, { expectedRevision: 3 })
  assert.equal(saved2.revision, 4)
  assert.equal(saved2.updatedAt, 1700000000000)
  assert.equal(loadCharacterState(dir).revision, 4)

  // 在已加载状态上 addEntry，revision 与 updatedAt 逻辑递增；保存时保存本身再推进 1 版。
  let next = addEntry(saved2, 'haruka', { kind: 'judgment', text: '她决定先不追问。', evidence: ['e-000002'], asOfSeq: 2 })
  assert.equal(next.revision, 5)
  assert.equal(next.updatedAt, 1700000000001)
  const saved3 = saveCharacterState(dir, next, { expectedRevision: 4, now: 1700000000005 })
  assert.equal(saved3.revision, 6)
  assert.equal(saved3.updatedAt, 1700000000005)
  const loaded3 = loadCharacterState(dir)
  assert.deepEqual(loaded3, saved3)
  assert.equal(loaded3.characters.haruka.dynamic.judgment, undefined)
  assert.equal(loaded3.characters.haruka.dynamic.judgments.length, 1)

  // 不给 expectedRevision 且内存 revision 落后于磁盘：仍推进磁盘 revision（不静默回退/覆盖旧版本号）。
  const stale = saveCharacterState(dir, saved2, {})
  assert.equal(stale.revision, 7)
  assert.equal(stale.updatedAt, saved2.updatedAt)
  assert.equal(loadCharacterState(dir).revision, 7)
  assert.deepEqual(readdirSync(dir), [STATE_FILE])

  // 空状态保存：磁盘 revision 从 0 推进到 1；updatedAt 保持 0（save 不读时钟）。
  const dir2 = tempDir(t)
  const emptySaved = saveCharacterState(dir2, emptyCharacterState({ storyId: 'empty-story' }), { expectedRevision: 0 })
  assert.equal(emptySaved.revision, 1)
  assert.equal(emptySaved.updatedAt, 0)
  assert.deepEqual(loadCharacterState(dir2), emptySaved)
  const emptyAgain = saveCharacterState(dir2, emptySaved, { expectedRevision: 1 })
  assert.equal(emptyAgain.revision, 2)

  // 非数字 expectedRevision 被拒绝。
  assert.throws(() => saveCharacterState(dir, saved, { expectedRevision: '2' }), /expectedRevision/i)
  assert.throws(() => saveCharacterState(dir, saved, { expectedRevision: -1 }), /expectedRevision/i)
})

test('loadCharacterState 对损坏 JSON / 非法结构明确报错，save 不会静默覆盖损坏文件', t => {
  const dir = tempDir(t)
  const file = path.join(dir, STATE_FILE)

  writeFileSync(file, '{"version": 1, "storyId": ', 'utf8')
  assert.throws(() => loadCharacterState(dir), /invalid JSON/i)
  assert.throws(() => saveCharacterState(dir, emptyCharacterState()), /invalid JSON/i)
  assert.equal(readFileSync(file, 'utf8'), '{"version": 1, "storyId": ', 'state 文件损坏时保存必须中止且不覆盖')

  writeFileSync(file, JSON.stringify({ ...emptyCharacterState(), version: 99 }), 'utf8')
  assert.throws(() => loadCharacterState(dir), /version/i)

  writeFileSync(file, JSON.stringify({ ...emptyCharacterState(), characters: { haruka: 'not-an-object' } }), 'utf8')
  assert.throws(() => loadCharacterState(dir), /characters/i)

  writeFileSync(
    file,
    JSON.stringify({ ...emptyCharacterState(), characters: { haruka: { dynamic: { knowledge: 'not-an-array' } } } }),
    'utf8',
  )
  assert.throws(() => loadCharacterState(dir), /dynamic\.knowledge/i)

  writeFileSync(file, JSON.stringify({ ...emptyCharacterState(), revision: -1 }), 'utf8')
  assert.throws(() => loadCharacterState(dir), /revision/i)

  writeFileSync(file, JSON.stringify({ ...emptyCharacterState(), characters: [] }), 'utf8')
  assert.throws(() => loadCharacterState(dir), /characters/i)

  // 修正后可以正常加载。
  const valid = emptyCharacterState({ storyId: 'ok' })
  writeFileSync(file, JSON.stringify(valid), 'utf8')
  assert.deepEqual(loadCharacterState(dir), valid)

  // 路径参数校验。
  assert.throws(() => loadCharacterState(''), /storyDir/i)
  assert.throws(() => saveCharacterState('', emptyCharacterState()), /storyDir/i)
})

test('原子写：另一个进程连续保存期间，状态文件始终是完整可解析的 JSON', async t => {
  const dir = tempDir(t)
  const file = path.join(dir, STATE_FILE)
  const script = `
import { emptyCharacterState, saveCharacterState } from ${JSON.stringify(MODULE_URL)}
const dir = ${JSON.stringify(dir)}
let state = emptyCharacterState({ storyId: 'atomic-story', branchId: 'main' })
for (let i = 0; i < 40; i += 1) {
  state = { ...state, generation: i }
  saveCharacterState(dir, state, { now: i + 1 })
}
`
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  })
  let stderr = ''
  child.stderr.on('data', chunk => {
    stderr += String(chunk)
  })
  const exit = new Promise(resolve => child.once('exit', code => resolve(code)))

  const deadline = Date.now() + 20000
  while (!existsSync(file)) {
    if (Date.now() > deadline) {
      child.kill()
      assert.fail(`子进程未创建状态文件：${stderr}`)
    }
    await delay(2)
  }

  let reads = 0
  const seenRevisions = new Set()
  while (child.exitCode === null && reads < 3000) {
    const raw = readFileSync(file, 'utf8')
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      child.kill()
      assert.fail(`保存过程中读到了不完整 JSON（原子性被破坏）：${error.message}`)
    }
    assert.equal(parsed.version, CHARACTER_STATE_VERSION)
    assert.equal(parsed.storyId, 'atomic-story')
    assert.equal(parsed.branchId, 'main')
    assert.ok(Number.isInteger(parsed.revision) && parsed.revision >= 1)
    seenRevisions.add(parsed.revision)
    reads += 1
    // 让出事件循环并降低读取频率，避免在 Windows 上持续占用目标文件导致 rename 被拒；
    // 模块自身对 EPERM/EACCES/EBUSY 的短暂重试也在此路径上被真实覆盖。
    await delay(1)
  }

  const code = await exit
  assert.equal(code, 0, `子进程失败：${stderr}`)
  assert.ok(reads > 0, '父进程应在子进程保存期间读到状态文件')
  assert.ok(seenRevisions.size >= 1)

  const finalState = loadCharacterState(dir)
  assert.ok(finalState)
  assert.equal(finalState.storyId, 'atomic-story')
  assert.equal(finalState.generation, 39)
  assert.equal(finalState.revision, 40)
  assert.equal(finalState.updatedAt, 40)
  assert.deepEqual(readdirSync(dir), [STATE_FILE], '完成后不残留临时文件')
})

// ---------------------------------------------------------------------------
// forkGeneration：独立新代数，无父线主观状态，显式人格继承
// ---------------------------------------------------------------------------

test('forkGeneration 不复制父线主观条目；人格继承显式且独立；切点后证据可重新施加', () => {
  let parent = seededState()
  parent = ensureCharacter(parent, { cardId: 'haruka', name: '星野遥', cardRaw: CARD_A, contactChannels: ['phone'] })
  parent = addEntry(parent, 'haruka', { kind: 'knowledge', text: 'PRE-CUTOFF 旧照片的日期', evidence: ['e-000001'], asOfSeq: 1 })
  parent = addEntry(parent, 'haruka', { kind: 'emotion', text: 'PRE-CUTOFF 不安', evidence: ['e-000002'], asOfSeq: 2 })
  parent = addEntry(parent, 'haruka', { kind: 'goal', text: 'POST-CUTOFF 新目标', evidence: ['e-000008'], asOfSeq: 8 })
  parent = addEntry(parent, 'haruka', { kind: 'judgment', text: 'POST-CUTOFF 新判断', evidence: ['e-000009'], asOfSeq: 9 })
  parent = addEntry(parent, 'kanade', { kind: 'knowledge', text: 'POST-CUTOFF 钥匙', evidence: ['e-000010'], asOfSeq: 10 })

  assert.equal(parent.generation, 1)
  assert.equal(parent.revision, 5)
  assert.equal(parent.characters.haruka.lastSeq, 9)
  assert.equal(parent.characters.kanade.lastSeq, 10)
  const parentSnapshot = structuredClone(parent)
  const parentDigest = stateDigest(parent)

  const forked = forkGeneration(parent, {
    branchId: 'branch-fork',
    generation: 2,
    cutoffSeq: 5,
    base: parent,
  })

  // 新代数元信息。
  assert.equal(forked.version, CHARACTER_STATE_VERSION)
  assert.equal(forked.storyId, 'story-1')
  assert.equal(forked.branchId, 'branch-fork')
  assert.equal(forked.generation, 2)
  assert.equal(forked.revision, 0)
  assert.equal(forked.updatedAt, 0)
  assert.equal(forked.cutoffSeq, 5)

  // 人物存在是因为显式 base；但所有主观条目都被清空。
  assert.deepEqual(Object.keys(forked.characters).sort(), ['haruka', 'kanade'])
  for (const characterId of ['haruka', 'kanade']) {
    const parentCharacter = parent.characters[characterId]
    const child = forked.characters[characterId]
    assert.equal(child.characterId, characterId)
    assert.equal(child.name, parentCharacter.name)
    assert.deepEqual(child.persona, parentCharacter.persona)
    assert.equal(child.lastSeq, 0)
    assert.deepEqual(Object.keys(child.dynamic), [
      'experiences',
      'knowledge',
      'relationships',
      'emotions',
      'goals',
      'commitments',
      'intentions',
      'judgments',
      'expectations',
    ])
    for (const bucket of Object.values(ENTRY_BUCKETS)) {
      assert.deepEqual(child.dynamic[bucket], [], `${characterId}.${bucket} 不得继承父线条目`)
    }
  }
  assert.deepEqual(forked.characters.haruka.contactChannels, ['phone'])
  assert.ok(!('contactChannels' in forked.characters.kanade))

  const serialized = JSON.stringify(forked)
  for (const forbidden of ['PRE-CUTOFF', 'POST-CUTOFF', '旧照片的日期', '不安', '新目标', '新判断']) {
    assert.ok(!serialized.includes(forbidden), `fork 泄漏了父线主观内容：${forbidden}`)
  }

  // 父状态完全未变；fork 的人物/人格核与父状态不是同一引用（独立可变）。
  assert.deepEqual(parent, parentSnapshot)
  assert.equal(stateDigest(parent), parentDigest)
  assert.notEqual(forked.characters.haruka, parent.characters.haruka)
  assert.notEqual(forked.characters.haruka.persona, parent.characters.haruka.persona)
  assert.notEqual(forked.characters.haruka.dynamic, parent.characters.haruka.dynamic)

  // 切点之后只能显式重放 <= cutoff 的证据；父线 post-cutoff 条目不会出现。
  let rebuilt = addEntry(
    forked,
    'haruka',
    { kind: 'knowledge', text: 'REAPPLIED 旧照片的日期', evidence: ['e-000001'], asOfSeq: 1, source: 'character-view' },
    { allowedEvidence: ['e-000001', 'e-000002'] },
  )
  rebuilt = addEntry(
    rebuilt,
    'haruka',
    { kind: 'emotion', text: 'REAPPLIED 不安', evidence: ['e-000002'], asOfSeq: 2 },
    { allowedEvidence: ['e-000001', 'e-000002'] },
  )
  assert.equal(rebuilt.revision, 2)
  assert.equal(rebuilt.characters.haruka.lastSeq, 2)
  assert.equal(rebuilt.characters.haruka.dynamic.knowledge.length, 1)
  assert.equal(rebuilt.characters.haruka.dynamic.emotions.length, 1)
  assert.ok(rebuilt.characters.haruka.dynamic.knowledge.every(entry => entry.asOfSeq <= 5))
  assert.ok(rebuilt.characters.haruka.dynamic.emotions.every(entry => entry.asOfSeq <= 5))
  assert.ok(!JSON.stringify(rebuilt).includes('POST-CUTOFF'))
  assert.deepEqual(parent, parentSnapshot, '在 fork 上写入不影响父状态')
  assert.equal(stateDigest(parent), parentDigest)

  // 不传 base：人格不自动继承，新状态人物为空。
  const bare = forkGeneration(parent, { branchId: 'branch-bare', generation: 3, cutoffSeq: 5 })
  assert.deepEqual(bare.characters, {})
  assert.equal(bare.storyId, 'story-1')
  assert.equal(bare.revision, 0)
  assert.equal(bare.updatedAt, 0)
  assert.equal(bare.cutoffSeq, 5)
  assert.ok(!JSON.stringify(bare).includes('星野遥'))
  assert.ok(!JSON.stringify(bare).includes('persona'))
  assert.deepEqual(parent, parentSnapshot)

  // 缺省 cutoffSeq 取父状态最大 asOfSeq/lastSeq（此处 10）。
  const defaultCut = forkGeneration(parent, { branchId: 'branch-default', generation: 4 })
  assert.equal(defaultCut.cutoffSeq, 10)

  // 显式 base 也可以只是人物映射、单个人物记录或数组；只取 persona + 身份/频道。
  const mapBase = forkGeneration(parent, {
    branchId: 'branch-map',
    generation: 5,
    cutoffSeq: 5,
    base: { haruka: { characterId: 'haruka', name: '星野遥', persona: parent.characters.haruka.persona } },
  })
  assert.deepEqual(Object.keys(mapBase.characters), ['haruka'])
  assert.deepEqual(mapBase.characters.haruka.persona, parent.characters.haruka.persona)
  assert.equal(mapBase.characters.haruka.dynamic.goals.length, 0)

  const recordBase = forkGeneration(parent, {
    branchId: 'branch-record',
    generation: 6,
    cutoffSeq: 5,
    base: parent.characters.kanade,
  })
  assert.deepEqual(Object.keys(recordBase.characters), ['kanade'])
  assert.deepEqual(recordBase.characters.kanade.persona, parent.characters.kanade.persona)
  assert.ok(!JSON.stringify(recordBase).includes('星野遥'))

  const arrayBase = forkGeneration(parent, {
    branchId: 'branch-array',
    generation: 7,
    cutoffSeq: 5,
    base: [parent.characters.haruka],
  })
  assert.deepEqual(Object.keys(arrayBase.characters), ['haruka'])

  // 参数与 base 校验。
  assert.throws(() => forkGeneration(parent, { generation: 2 }), /branchId/i)
  assert.throws(() => forkGeneration(parent, { branchId: 'b', generation: -1 }), /generation/i)
  assert.throws(() => forkGeneration(parent, { branchId: 'b', generation: 2, cutoffSeq: -1 }), /cutoffSeq/i)
  assert.throws(
    () => forkGeneration(parent, { branchId: 'b', generation: 2, base: { haruka: { name: '坏 base' } } }),
    /persona/i,
  )
  assert.throws(() => forkGeneration({}, { branchId: 'b', generation: 2 }), /state/i)
})

// ---------------------------------------------------------------------------
// stateDigest：确定性、键序无关、往返稳定
// ---------------------------------------------------------------------------

test('stateDigest 是规范化 JSON 的确定性 SHA-256，键序无关且跨保存/加载稳定', t => {
  let state = seededState()
  state = addEntry(state, 'haruka', { kind: 'knowledge', text: '摘要稳定性。', evidence: ['e-000001'], asOfSeq: 1 })

  const digest = stateDigest(state)
  assert.match(digest, /^[0-9a-f]{64}$/)
  assert.equal(digest, stateDigest(structuredClone(state)))

  // 所有层级的对象键逆序重建后摘要不变；数组顺序仍参与摘要。
  const reverseKeys = value => {
    if (Array.isArray(value)) return value.map(reverseKeys)
    if (value && typeof value === 'object') {
      const out = {}
      for (const key of Object.keys(value).reverse()) out[key] = reverseKeys(value[key])
      return out
    }
    return value
  }
  assert.equal(stateDigest(reverseKeys(state)), digest)

  // 规范化 JSON 行为。
  assert.equal(canonicalJson({ b: 1, a: { d: [3, 2], c: 'x' } }), '{"a":{"c":"x","d":[3,2]},"b":1}')
  assert.equal(canonicalJson({ a: undefined, b: null }), '{"b":null}')
  assert.equal(canonicalJson([undefined, 1]), '[null,1]')
  assert.equal(canonicalJson({ z: -0, y: 1.5 }), '{"y":1.5,"z":0}')
  assert.equal(digest, createHash('sha256').update(canonicalJson(state), 'utf8').digest('hex'))
  assert.throws(() => canonicalJson({ a: Number.NaN }), /non-finite/i)
  assert.throws(() => canonicalJson({ a: Infinity }), /non-finite/i)

  // 规范形式不修改入参。
  const stateSnapshot = structuredClone(state)
  const digestAgain = stateDigest(state)
  assert.equal(digestAgain, digest)
  assert.deepEqual(state, stateSnapshot)

  // 证据化改动会改变摘要；revision/updatedAt 也参与摘要。
  const changed = addEntry(state, 'haruka', { kind: 'knowledge', text: '摘要稳定性。', evidence: ['e-000002'], asOfSeq: 2 })
  assert.notEqual(stateDigest(changed), digest)
  const withOtherTime = { ...state, updatedAt: state.updatedAt + 100 }
  assert.notEqual(stateDigest(withOtherTime), digest)

  // 保存/加载往返：落盘内容与加载结果摘要一致；保存本身推进 revision，因此与保存前摘要不同。
  const dir = tempDir(t)
  const saved = saveCharacterState(dir, state)
  const loaded = loadCharacterState(dir)
  assert.equal(saved.revision, state.revision + 1)
  assert.equal(stateDigest(saved), stateDigest(loaded))
  assert.notEqual(stateDigest(saved), digest)

  // 从同一起点重建同一状态，摘要相同；不同故事/分支元信息改变摘要。
  let rebuilt = seededState()
  rebuilt = addEntry(rebuilt, 'haruka', { kind: 'knowledge', text: '摘要稳定性。', evidence: ['e-000001'], asOfSeq: 1 })
  assert.equal(stateDigest(rebuilt), digest)
  assert.notEqual(stateDigest({ ...state, branchId: 'other-branch' }), digest)
  assert.notEqual(stateDigest({ ...state, storyId: 'other-story' }), digest)
})

// ---------------------------------------------------------------------------
// 不写 scene/world；纯函数不落盘
// ---------------------------------------------------------------------------

test('状态模块只写 character-state.json；所有派生函数不落盘、不产生 scene/world 键', t => {
  const dir = tempDir(t)
  let state = seededState()
  state = addEntry(state, 'haruka', {
    kind: 'knowledge',
    text: '只属于角色状态的知识。',
    evidence: ['e-000001'],
    asOfSeq: 1,
  })
  const saved = saveCharacterState(dir, state)
  const file = path.join(dir, STATE_FILE)
  const rawBefore = readFileSync(file, 'utf8')
  const dirBefore = readdirSync(dir).sort()
  const savedSnapshot = structuredClone(saved)
  const digestBefore = stateDigest(saved)

  // 在已保存状态上调用所有派生/读取函数。
  const anchor = buildAnchor(saved.characters.haruka, { stateRevision: saved.revision, asOfSeq: 1 })
  const anchors = deriveAnchors(saved)
  const view = buildCharacterView({
    state: saved,
    characterId: 'haruka',
    events: [{ eventId: 'e-000001', seq: 1, text: '公开事件。' }],
    publicEventIds: ['e-000001'],
  })
  const forked = forkGeneration(saved, { branchId: 'branch', generation: 2, cutoffSeq: 1, base: saved })
  const digest = stateDigest(saved)

  // 没有写入任何新文件，状态文件字节未变，内存状态未变。
  assert.deepEqual(readdirSync(dir).sort(), dirBefore)
  assert.deepEqual(readdirSync(dir), [STATE_FILE])
  assert.equal(readFileSync(file, 'utf8'), rawBefore)
  assert.deepEqual(saved, savedSnapshot)
  assert.equal(stateDigest(saved), digestBefore)
  assert.equal(digest, digestBefore)
  assert.ok(anchor && anchors && view && forked)

  // 状态顶层只有既定字段；没有 scene/world。
  const persisted = JSON.parse(rawBefore)
  assert.deepEqual(Object.keys(persisted).sort(), [
    'branchId',
    'characters',
    'generation',
    'revision',
    'storyId',
    'updatedAt',
    'version',
  ])
  const forbiddenKeys = new Set(['scene', 'world', 'scenes', 'worlds', 'sceneId', 'worldId', 'sceneState', 'worldState'])
  walkKeys(persisted, (key, at) => {
    assert.ok(!forbiddenKeys.has(key), `状态中不应出现 ${key}（位于 ${at}）`)
  })

  // 派生结果同样不带 scene/world 键。
  for (const [label, value] of [['anchor', anchor], ['anchors', anchors], ['view', view], ['forked', forked]]) {
    walkKeys(value, (key, at) => {
      assert.ok(!forbiddenKeys.has(key), `${label} 中不应出现 ${key}（位于 ${at}）`)
    })
  }

  // fork 状态可独立保存，仍然只写同一个状态文件，不额外产生文件。
  const forkedSaved = saveCharacterState(dir, forked, { expectedRevision: saved.revision })
  assert.equal(forkedSaved.revision, saved.revision + 1)
  assert.equal(forkedSaved.cutoffSeq, 1)
  assert.deepEqual(readdirSync(dir), [STATE_FILE])
  assert.equal(loadCharacterState(dir).branchId, 'branch')
  assert.equal(loadCharacterState(dir).generation, 2)
  assert.ok(!readFileSync(file, 'utf8').includes('只属于角色状态的知识'))
})
