/**
 * M8-H · 场景呈现层契约 + 通信来源校验链零 Provider 回归。
 *
 * 核心不变量：parts.scene（sceneHeader + sceneBody 五行）是通信来源校验锚点，
 * 逐字不动。新增的 scenePresentation 只是额外的呈现层，不得让
 *   - communication.captureCommunicationRequest 的 `includes(parts.scene)` 失效；
 *   - communication.sceneMatches 的五行精确命中失效；
 *   - deriveBound 的 `r.sceneHash !== communicationHash(r.sceneText)` 失效；
 *   - context-lifecycle 的帧身份 / Fork / 冷恢复失效。
 *
 * 夹具取自 M8-G 真实 wire 与 scene.json（只读），不发起任何 Provider 请求。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import {
  SCENE_STALE_TURNS, sceneFreshness, sceneFreshnessNote, scenePresentationNote,
  turnsUnderSceneVersion,
} from '../scene-freshness.js'
import { captureCommunicationRequest, communicationHash } from '../communication.js'
import { prepareContext, isOwnedContext, reconcileContext, contextProjection } from '../context-lifecycle.js'
import { buildStandingView } from '../standing.js'

const ROOT = join(import.meta.dirname, '..', '..')
const sha = s => createHash('sha256').update(s).digest('hex')
const BEATS = JSON.parse(readFileSync(join(ROOT, 'fixture', 'm8c-story-beats.json'), 'utf8')).beats
// 历史真实 scene.json 与 captures wire 均不在树中；优先读取真实运行目录，缺件时回退到
// 合成重建的场景夹具（仅提供 time/location/light/sound/present 形状，不声称复现历史 wire 字节）。
const REAL_SCENE_PATH = join(ROOT, 'home', 'roleplay-lab', 'stories', 'story-20261111084903-1eed71', 'scene.json')
const REAL_SCENE = JSON.parse(readFileSync(existsSync(REAL_SCENE_PATH) ? REAL_SCENE_PATH : join(ROOT, 'fixture', 'm8h-scene.json'), 'utf8'))
const CARDS = [
  { id: 'shenzhou', name: '沈舟' }, { id: 'ilai', name: '伊莱' },
  { id: 'molan', name: '茉兰' }, { id: 'kaiduo', name: '凯铎' }, { id: 'weila', name: '维拉' },
].map(c => ({ ...c, sha256: sha(c.id) }))

/** 从 M8-G 真实 wire 提取逐字的 scene 段与整帧，作为「原始锚点」基线。 */
function realWire(beat) {
  const path = beat === 1
    ? join(ROOT, 'captures', 'm8f-first-beat-resume', 'wire-001.json')
    : join(ROOT, 'captures', 'm8g-continuity-real', `wire-${String(beat).padStart(3, '0')}.json`)
  if (!existsSync(path)) return null
  const wire = JSON.parse(readFileSync(path, 'utf8'))
  const textOf = m => typeof m?.content === 'string' ? m.content
    : Array.isArray(m?.content) ? m.content.map(p => p?.text ?? '').join('') : ''
  const frame = (wire.body?.messages ?? [])
    .filter(m => m.role === 'user' && textOf(m).includes('【场景：'))
    .map(textOf).join('\n')
  const at = frame.indexOf('【场景：')
  const noteAt = frame.indexOf('（场景', at)
  return { frame, sceneText: frame.slice(at, noteAt > at ? noteAt : undefined).trim() }
}

/** 造一份与装配层同形的 parts；freshness 由拍数决定。 */
function partsFor({ turns, scene = REAL_SCENE, sceneVersion = 2, includePresentation = true }) {
  const freshness = sceneFreshness({ events: Array.from({ length: turns }, () => ({
    kind: 'turn', status: 'committed', evidence: { atState: { sceneVersion } },
  })), sceneVersion })
  const present = Array.isArray(scene.present) ? scene.present.join('、') : '（无）'
  // 与 index.js 的 sceneHeader / sceneBody 逐字同形（M8-H 未改动这两个函数）。
  const sceneText = `【场景：story-20261111084903-1eed71｜版本 ${sceneVersion}｜时间 ${scene.time || '未知'}｜地点 ${scene.location || '未知'}｜光 ${scene.light || '未知'}｜声 ${scene.sound || '未知'}｜在场 ${present}】\n`
    + `时间：${scene.time || '未知'}\n地点：${scene.location || '未知'}\n光：${scene.light || '未知'}\n声：${scene.sound || '未知'}\n在场：${present}`
  const presentation = includePresentation
    ? scenePresentationNote({ turns: freshness.turns, stale: freshness.stale, sceneVersion })
    : ''
  const standingView = buildStandingView({
    cards: CARDS.map(c => ({ ...c, raw: `## 目标\n目标占位` })),
    present: scene.present ?? [], budgetChars: 600, excludeIds: ['shenzhou'],
    presentStale: freshness.stale, presentStaleTurns: freshness.turns,
  })
  return {
    scenePresentation: presentation,
    scene: sceneText,
    sceneNote: sceneFreshnessNote({ turns: freshness.turns }),
    state: '【状态：story｜版本 2】\n状态占位',
    standing: standingView.text,
    cognition: '【人物认知】\n认知占位',
    memory: '【旧事】\n旧事占位',
    meta: { storyId: 'story-20261111084903-1eed71', ruleHash: sha('rules'), sceneHash: sha(sceneText), stateVersion: 2, cardHashes: CARDS.map(c => c.sha256) },
    evidenceInputs: {
      story: { id: 'story-20261111084903-1eed71', sceneVersion, stateVersion: 2, authorControl: { aliases: ['你', '我'] } },
      scene, cards: CARDS, consistent: true,
      ledger: { events: [], lastSeq: 0 },
    },
    freshness,
  }
}

// ── 1. 呈现层自身的契约 ──────────────────────────────────────────────────
test('M8-H 未过期时呈现层为空串（帧逐字不变）', () => {
  for (const turns of [0, 1, SCENE_STALE_TURNS - 1]) {
    assert.equal(scenePresentationNote({ turns, stale: false }), '')
    assert.equal(scenePresentationNote({ turns, stale: turns >= SCENE_STALE_TURNS }), '')
  }
})

test('M8-J 达到年龄阈值时呈现层给效力次序，不宣布场景失效', () => {
  const note = scenePresentationNote({ turns: 7, stale: true, sceneVersion: 2 })
  assert.ok(note.includes('连续基线'))
  assert.ok(note.includes('此后又推进了 7 拍'))
  assert.ok(note.includes('效力次序'))
  assert.ok(note.includes('作者本拍输入最高'))
  assert.ok(note.includes('高于更早的正文'))
  assert.ok(note.includes('以它为准'))
  // 旧文案把年龄当失效：这条断言防止它悄悄回来。
  assert.ok(!note.includes('不作为本拍地点、光线、声音或人物位置的描写依据'))
  assert.ok(!/可能已过期|不是本拍确认的当前处境/.test(note))
  // 不得禁止任何叙事自由（与 scene-freshness 的既有口径一致）
  assert.ok(!/不得|禁止|不许|只能/.test(note))
  // 人物可以走动、离场、返回；没被提到不等于离开
  assert.ok(note.includes('不等于离开'))
  assert.ok(note.includes('可以在有因果时返回'))
  assert.ok(note.includes('不要凭它把人物写回已离开的位置'))
})

test('M8-J 未确认场景给出「待确立 / 未确认」两态，都不冒充作者确认', () => {
  const establishing = scenePresentationNote({ turns: 0, sceneVersion: 1, confirmState: 'unconfirmed-establishing' })
  assert.ok(establishing.includes('还没有作者确认的场景记录'))
  assert.ok(establishing.includes('本拍是这场戏的起点') || establishing.includes('先从作者本拍输入读取'))
  assert.ok(establishing.includes('沿用'))

  const established = scenePresentationNote({ turns: 3, sceneVersion: 1, confirmState: 'unconfirmed-established' })
  assert.ok(established.includes('「未知」是未确认，不是场景为空'))
  assert.ok(established.includes('以此前各拍正文已经写定的内容为准'))
  assert.ok(established.includes('不要每拍重新编定空间'))
  assert.ok(established.includes('别的故事的场景'))
  assert.ok(established.includes('不等于他离开'))

  // 已确认且未达阈值：空串，帧逐字不变
  assert.equal(scenePresentationNote({ turns: 1, sceneVersion: 2, confirmState: 'confirmed' }), '')
})

test('M8-H 呈现层确定性、且不含秘密数字或玩家名', () => {
  const a = scenePresentationNote({ turns: 5, stale: true, sceneVersion: 3 })
  assert.equal(a, scenePresentationNote({ turns: 5, stale: true, sceneVersion: 3 }))
  assert.ok(!/4721|6602|沈舟|伊莱|茉兰|凯铎|维拉/.test(a))
})

// ── 2. 原始锚点逐字不动（对 M8-G 真实 wire） ───────────────────────────
// 原始 captures/m8f-* 与 captures/m8g-* wire 不在仓库且不可恢复。没有可核对的原始
// 字节时，该断言必须显式 skip（TAP 计入 skipped），不能以“零断言通过”冒充历史锚点
// 已验证。当前机制的等效回归（合成场景经生产装配）见 stage5-r2-fixture-equivalence.test.mjs。
const WIRE_FILES = [
  join(ROOT, 'captures', 'm8f-first-beat-resume', 'wire-001.json'),
  ...Array.from({ length: 8 }, (_, index) => join(ROOT, 'captures', 'm8g-continuity-real', `wire-${String(index + 1).padStart(3, '0')}.json`)),
]
const missingWireFiles = WIRE_FILES.filter(path => !existsSync(path))

test('M8-H 装配出的 scene 段与 M8-G 八拍真实 wire 逐字一致', {
  skip: missingWireFiles.length
    ? `原始证据缺失：${missingWireFiles.length}/9 份历史 wire 不在仓库且不可恢复（captures/）；历史逐字锚点无法执行`
    : false,
}, () => {
  for (const beat of BEATS) {
    const real = realWire(beat.n)
    assert.ok(real, `拍 ${beat.n} 的原始 wire 缺失，不得静默跳过`)
    const p = partsFor({ turns: beat.n - 1 })
    assert.equal(p.scene, real.sceneText, `拍 ${beat.n} 的 sceneText 必须逐字不变`)
  }
})

test('M8-H sceneHash 只覆盖 sceneText，与呈现层无关', () => {
  const fresh = partsFor({ turns: 1 })
  const stale = partsFor({ turns: 7 })
  assert.equal(fresh.scene, stale.scene)
  assert.equal(fresh.meta.sceneHash, stale.meta.sceneHash)
  assert.equal(fresh.meta.sceneHash, communicationHash(fresh.scene))
  assert.equal(stale.meta.sceneHash, communicationHash(stale.scene))
})

// ── 3. 通信来源校验链：captureCommunicationRequest / sceneMatches ───────
function captureFor(parts) {
  // 与 context-lifecycle.prepareContext 同序：呈现层在 scene 之前。
  const text = [parts.scenePresentation, parts.scene, parts.sceneNote, parts.state, parts.standing, parts.cognition, parts.memory]
    .filter(Boolean).join('\n\n')
  const message = {
    id: 'owned-m8h', role: 'user',
    source: {
      kind: 'roleplay-lab/context', version: 1, sessionId: 'session-m8h',
      storyId: parts.evidenceInputs.story.id, textHash: communicationHash(text),
      storyVersion: parts.evidenceInputs.story.sceneVersion,
      frames: [{ name: 'state', chars: parts.state.length, hash: communicationHash(parts.state) }],
    },
    content: [{ type: 'text', text }],
  }
  return {
    message, text,
    request: captureCommunicationRequest({
      parts, messages: [message],
      packet: { scope: { sessionId: 'session-m8h', turn: 1 }, boundary: { nativeSeq: 1, ledgerSeq: 0 } },
    }),
  }
}

test('M8-H 过期帧仍能被通信来源校验捕获（includes + sceneMatches 通过）', () => {
  for (const turns of [0, 1, 2, 4, 7]) {
    const p = partsFor({ turns })
    const { request, text } = captureFor(p)
    assert.ok(request, `turns=${turns} 时 captureCommunicationRequest 不得返回 null`)
    assert.equal(request.sceneText, p.scene)
    assert.equal(request.sceneHash, communicationHash(request.sceneText))
    assert.ok(text.includes(p.scene), '原始 scene 必须逐字出现在原生消息里')
    // sceneMatches 的五行精确命中（communication.js 内部函数，此处等价复核）
    const s = p.evidenceInputs.scene
    for (const [key, label] of [['time', '时间'], ['location', '地点'], ['light', '光'], ['sound', '声']]) {
      assert.ok(request.sceneText.includes(`${label}：${s[key] || '未知'}`), `${key} 必须精确命中`)
    }
    assert.ok(request.sceneText.includes(`在场：${s.present.join('、')}`))
  }
})

test('M8-H deriveBound 的两个硬条件不被呈现层破坏', () => {
  const p = partsFor({ turns: 7 })
  const { request, message, text } = captureFor(p)
  // deriveBound: !r.requestMessage.text.includes(r.sceneText) → 必须 false
  assert.ok(message.content[0].text.includes(request.sceneText))
  // deriveBound: r.sceneHash !== communicationHash(r.sceneText) → 必须相等
  assert.equal(request.sceneHash, communicationHash(request.sceneText))
  // 呈现层确实存在且位于 scene 之前
  assert.ok(p.scenePresentation.length > 0)
  assert.ok(text.indexOf(p.scenePresentation) < text.indexOf(p.scene))
})

test('M8-H 移除呈现层不改变通信捕获结果（证明它是纯附加层）', () => {
  const withLayer = captureFor(partsFor({ turns: 7 }))
  const without = captureFor(partsFor({ turns: 7, includePresentation: false }))
  assert.ok(withLayer.request && without.request)
  assert.equal(withLayer.request.sceneText, without.request.sceneText)
  assert.equal(withLayer.request.sceneHash, without.request.sceneHash)
  assert.deepEqual(withLayer.request.scene, without.request.scene)
})

// ── 4. 帧身份 / Fork / 冷恢复 ──────────────────────────────────────────
test('M8-H prepareContext：呈现层在帧首，帧身份自洽（isOwnedContext 通过）', () => {
  const p = partsFor({ turns: 7 })
  const message = prepareContext('session-m8h', p, { turn: 1, step: 1 })
  const text = message.content[0].text
  assert.ok(text.startsWith(p.scenePresentation))
  assert.ok(text.indexOf(p.scenePresentation) < text.indexOf(p.scene))
  assert.equal(isOwnedContext(message), true)
  // 场景身份哈希仍绑定未改动的 sceneText
  assert.equal(message.source.revisions.scene.hash, p.meta.sceneHash)
  assert.equal(message.source.revisions.scene.hash, communicationHash(p.scene))
})

test('M8-H 未过期帧与「不带呈现层」的旧帧逐字一致（零回归）', () => {
  const fresh = partsFor({ turns: 1 })
  const legacy = partsFor({ turns: 1, includePresentation: false })
  const a = prepareContext('s', fresh, { turn: 1, step: 1 })
  const b = prepareContext('s', legacy, { turn: 1, step: 1 })
  assert.equal(a.content[0].text, b.content[0].text)
  assert.equal(a.source.textHash, b.source.textHash)
  assert.equal(a.source.revision, b.source.revision)
})

test('M8-H Fork 继承父帧后按 revision 退休，不残留父帧呈现层', () => {
  const req = createRequire(process.env.D1B_RUNTIME_REQUIRE ?? import.meta.url)
  const { Session, SessionId } = req('@deepseek-ai/dsh-session')
  const fold = s => s.snapshotEvents().reduce(contextProjection.apply, contextProjection.init())
  const parent = Session.create(SessionId('m8h-parent'), [])
  const admit = (s, m) => {
    const plan = reconcileContext(s, fold(s), m, { turn: 1, step: 1 })
    if (plan.message) s.append('user/message', plan.message, { surfaceOp: 'append' })
    return plan
  }
  admit(parent, prepareContext('m8h-parent', partsFor({ turns: 1 }), { turn: 1, step: 1 }))
  const child = Session.create(SessionId('m8h-child'), parent.snapshotEvents())
  const plan = admit(child, prepareContext('m8h-child', partsFor({ turns: 7 }), { turn: 2, step: 1 }))
  assert.equal(plan.retired.length, 1, '父帧必须被退休')
  assert.ok(JSON.stringify(child.deriveMessages()).includes('连续基线'), '子帧应含过期呈现层')
  assert.equal(fold(child).active.length, 1)
  assert.equal(fold(child).active[0].sessionId, 'm8h-child')
  // 冷恢复：由事件重建的消息与恢复前一致
  const restored = Session.create(SessionId('m8h-child'), child.snapshotEvents())
  assert.deepEqual(restored.deriveMessages(), child.deriveMessages())
  assert.deepEqual(fold(restored), fold(child))
})
