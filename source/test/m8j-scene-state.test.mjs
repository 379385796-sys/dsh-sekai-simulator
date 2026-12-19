/**
 * M8-J · 场景状态闭环（定向，零 Provider）。
 *
 * 覆盖验收清单里可在装配层确定性验证的部分：
 *   1. 同一房间连续六轮以上：场景不被拍数判死，原文逐字不变；
 *   2. 作者明确换场后继续多轮：版本递增、年龄归零、新值生效、不从旧记录回退；
 *   3. NPC 自主离场 / 沉默 / 返回：装配层不推断离场，也不写回已离开者；
 *   4. 作者纠正模型写错的场景事实：更正高于更早的正文；
 *   5. scene.json 部分更新：缺省继承、空串清空、无字段不改版本；
 *   6. 新建故事默认场景：空记录、未确认、种子卡首拍兜底；
 *   7. 冷恢复 / Resume / Fork：帧身份确定、父帧退休、状态不串故事；
 *   8. 已有 sceneHash 与通信匹配：锚点不因呈现层而变；
 *   9. 正常请求路径不产生额外写盘。
 *
 * 不覆盖模型是否真的照做——那属于真实 Provider 待验收项。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { Context, Service } from '@deepseek-ai/cordis'
import { RoleplayLabService } from '../index.js'
import {
  SCENE_CONFIRM_STATE, SCENE_STALE_TURNS, sceneConfirmed, sceneFreshness, scenePresentationNote,
  stateFreshnessNote, turnsUnderRecordedVersion,
} from '../scene-freshness.js'
import { buildStandingView, standingHeader } from '../standing.js'
import { captureCommunicationRequest, communicationHash } from '../communication.js'
import { contextProjection, isOwnedContext, prepareContext, reconcileContext } from '../context-lifecycle.js'

const sha = s => createHash('sha256').update(s).digest('hex')
// 本文件验证旧场景/人物集合契约；Stage 2 已是新故事默认，故显式关闭以保留旧契约回归。
const createLegacyStory = (service, input) => service.createStory({ ...input, stage2: { enabled: false } })
const cards = [
  { id: 'ilai', name: '伊莱', goal: '查清最近半夜靠近地窖的人是谁。' },
  { id: 'molan', name: '茉兰', goal: '入冬前还清旅店欠凯铎的一笔钱。' },
  { id: 'kaiduo', name: '凯铎', goal: '让临河镇在入冬前不出大乱子。' },
  { id: 'weila', name: '维拉', goal: '找到失联的姐姐，线索停在临河镇。' },
  { id: 'shenzhou', name: '沈舟', goal: '不预设，由作者决定。' },
]
const CARD_TEXT = card => `# 角色卡：${card.name}\n\n## 目标\n- ${card.goal}\n`

/** 独立临时数据目录的服务实例；不触碰 home/ 下任何既有故事。 */
async function makeService() {
  const ctx = new Context()
  class Sessions extends Service {
    constructor(c) { super(c, 'sessions') }
    get() { return undefined }
    list() { return [] }
  }
  new Sessions(ctx)
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-m8j-'))
  const service = new RoleplayLabService(ctx, { dataDir, contextLifecycle: true }, () => ({ active: [] }))
  service.sessionPreset = () => ({ available: true, preset: 'roleplay-lab' })
  await service.start()
  mkdirSync(join(dataDir, 'cards'), { recursive: true })
  for (const card of cards) writeFileSync(join(dataDir, 'cards', `${card.id}.md`), CARD_TEXT(card), 'utf8')
  service.reloadCards()
  return { service, dataDir }
}

const scenePath = (dataDir, storyId) => join(dataDir, 'stories', storyId, 'scene.json')
const readScene = (dataDir, storyId) => JSON.parse(readFileSync(scenePath(dataDir, storyId), 'utf8'))
const shaOf = path => createHash('sha256').update(readFileSync(path)).digest('hex')

const ROOM = {
  time: '第一日 夜', location: '银钟旅店前厅', light: '两盏油灯', sound: '檐下雨声',
  present: ['沈舟', '伊莱', '茉兰', '凯铎', '维拉'],
}

/** 记一轮正文；不经过宿主，只走 recordTurn 的机械字段。 */
function turn(service, storyId, sessionId, seq, text = '屋里静了一瞬。') {
  return service.recordTurn(storyId, {
    sessionId, turnSeq: seq, messageSeq: seq * 10 + 5, assistantText: text, authorText: '作者输入',
  })
}

async function storyWithScene(service, scene = ROOM) {
  const created = await createLegacyStory(service, {
    title: 'M8J', mode: 'formal', cardIds: cards.map(c => c.id),
    viewpointCardId: 'ilai', playerCardId: 'shenzhou',
  })
  const storyId = created.story.id
  if (scene) await service.updateScene(storyId, scene)
  return storyId
}

// ── 1. 同一房间连续六轮 ───────────────────────────────────────────────────
test('J1 同一房间连续六轮：场景不被拍数判死，原文与哈希逐字不变', async () => {
  const { service, dataDir } = await makeService()
  const storyId = await storyWithScene(service)
  const sceneSha = shaOf(scenePath(dataDir, storyId))
  const version = service.storyMeta(storyId).sceneVersion
  const rows = []
  for (let n = 0; n < 7; n += 1) {
    if (n > 0) turn(service, storyId, 'session-j1', n)
    const parts = service.promptPartsForStory(storyId, {})
    rows.push({ n, parts })
  }
  // 场景锚点：七次装配逐字相同
  assert.equal(new Set(rows.map(r => r.parts.scene)).size, 1)
  assert.equal(new Set(rows.map(r => r.parts.meta.sceneHash)).size, 1)
  assert.equal(rows[0].parts.meta.sceneHash, sha(rows[0].parts.scene))
  // 未达阈值不出现呈现层；达到阈值后给"连续基线 + 效力次序"
  assert.equal(rows[0].parts.scenePresentation, '')
  assert.equal(rows[1].parts.scenePresentation, '')
  for (let n = SCENE_STALE_TURNS; n < 7; n += 1) {
    const p = rows[n].parts.scenePresentation
    assert.ok(p.includes('连续基线'), `第 ${n} 拍应说明连续基线`)
    assert.ok(p.includes(`此后又推进了 ${n} 拍`), `第 ${n} 拍应如实报出年龄`)
    assert.ok(!/不作为|已失效|可能已过期|不是本拍确认/.test(p), `第 ${n} 拍不得把年龄当失效`)
  }
  // 状态口径：从 confirmed 平滑过渡到 aged，从未出现 unconfirmed
  assert.deepEqual(rows.map(r => r.parts.meta.sceneConfirmState),
    ['confirmed', 'confirmed', 'aged', 'aged', 'aged', 'aged', 'aged'])
  assert.ok(rows.every(r => r.parts.meta.sceneConfirmed === true))
  assert.equal(rows[6].parts.meta.sceneTurnsSinceConfirm, 6)
  // 场景文件零写入
  assert.equal(shaOf(scenePath(dataDir, storyId)), sceneSha)
  assert.equal(service.storyMeta(storyId).sceneVersion, version)
  // 注记仍声明让位与延续，不宣布失效
  assert.ok(rows[6].parts.sceneNote.includes('照此延续'))
  assert.ok(!rows[6].parts.sceneNote.includes('可能已过期'))
})

// ── 2. 作者明确换场后继续多轮 ────────────────────────────────────────────
test('J2 作者换场：版本递增、年龄归零、新值生效、不从旧记录回退', async () => {
  const { service } = await makeService()
  const storyId = await storyWithScene(service)
  for (let n = 1; n <= 4; n += 1) turn(service, storyId, 'session-j2', n)
  const before = service.promptPartsForStory(storyId, {})
  assert.ok(before.scenePresentation.includes('连续基线'))
  const versionBefore = service.storyMeta(storyId).sceneVersion

  await service.updateScene(storyId, {
    time: '第二日 清晨', location: '渡鸦塔下', light: '天光', sound: '河风', present: ['伊莱', '凯铎'],
  })
  const moved = service.promptPartsForStory(storyId, {})
  assert.equal(moved.meta.sceneVersion, versionBefore + 1)
  assert.equal(moved.meta.sceneTurnsSinceConfirm, 0)
  assert.equal(moved.meta.sceneConfirmState, 'confirmed')
  assert.equal(moved.scenePresentation, '', '刚确认的场景不需要任何状态说明')
  assert.ok(moved.scene.includes('时间：第二日 清晨'))
  assert.ok(moved.scene.includes('地点：渡鸦塔下'))
  assert.ok(moved.scene.includes('在场：伊莱、凯铎'))
  assert.ok(!moved.scene.includes('银钟旅店前厅'), '旧地点不得留在场景段里')

  // 换场后继续多轮：年龄重新累积，但仍是"基线"而非"失效"
  for (let n = 5; n <= 8; n += 1) turn(service, storyId, 'session-j2', n)
  const later = service.promptPartsForStory(storyId, {})
  assert.equal(later.meta.sceneTurnsSinceConfirm, 4)
  assert.ok(later.scenePresentation.includes('此后又推进了 4 拍'))
  assert.ok(later.scene.includes('地点：渡鸦塔下'))
})

// ── 3. 人物离场 / 沉默 / 返回 ────────────────────────────────────────────
test('J3 人物自主进出：装配层不推断离场、不写回、不禁止返回', async () => {
  const { service, dataDir } = await makeService()
  const storyId = await storyWithScene(service)
  for (let n = 1; n <= 6; n += 1) turn(service, storyId, 'session-j3', n)
  const parts = service.promptPartsForStory(storyId, {})
  const p = parts.scenePresentation
  // 五种情形必须可区分：未提及 / 沉默 / 离场 / 返回 / 错误写回
  assert.ok(p.includes('本拍没提到某人只是没提到，不等于离开'))
  assert.ok(p.includes('已经离开的人可以在有因果时返回'))
  assert.ok(p.includes('不要凭它把人物写回已离开的位置'))
  assert.ok(p.includes('不要因为它列着某人就强行让那人出场'))
  // 目标段：去掉"人物可能已离开"的负向提示，改为中性口径
  assert.ok(!/可能已离开|或有新到场者/.test(parts.standing))
  assert.ok(parts.standing.includes('之后的人物进出以正文为准'))
  assert.ok(parts.standing.includes('未被提到不等于离开'))
  // 沉默的人一个不少：目标条数不因未提及而减少
  for (const card of cards.filter(c => c.id !== 'shenzhou')) {
    assert.ok(parts.standing.includes(`【${card.name}】`), `目标丢失：${card.name}`)
  }
  // 装配层没有写盘，也没有从 present 里删人
  assert.deepEqual(readScene(dataDir, storyId).present, ROOM.present)
  // 未确认场景的目标段走角色卡兜底，并明说不是在场声明
  const bare = await createLegacyStory(service, { title: 'M8J-bare', mode: 'formal', cardIds: cards.map(c => c.id), viewpointCardId: 'ilai', playerCardId: 'shenzhou' })
  const bareParts = service.promptPartsForStory(bare.story.id, {})
  assert.equal(bareParts.standingView.presentSource, 'cast-unconfirmed')
  assert.ok(bareParts.standing.includes('场景尚未经作者确认'))
  assert.ok(bareParts.standing.includes('不代表此刻都在场'))
  assert.equal(bareParts.standingView.displayed.length, 4)
})

// ── 4. 作者纠正模型写错的场景事实 ────────────────────────────────────────
test('J4 作者纠正：更正高于更早的正文，且不改写证据格式', async () => {
  const { service, dataDir } = await makeService()
  const storyId = await storyWithScene(service)
  for (let n = 1; n <= 3; n += 1) turn(service, storyId, 'session-j4', n, '茉兰站在前厅柜台后面。')
  const wrong = service.promptPartsForStory(storyId, {})
  assert.ok(wrong.scenePresentation.includes('高于更早的正文'), '必须声明更正高于更早的正文')
  assert.ok(wrong.scenePresentation.includes('更早的正文与它冲突时以它为准'))
  // 作者把地点与在场一并更正
  await service.updateScene(storyId, { location: '渡鸦塔地窖', present: ['伊莱', '凯铎'] })
  const fixed = service.promptPartsForStory(storyId, {})
  assert.ok(fixed.scene.includes('地点：渡鸦塔地窖'))
  assert.ok(fixed.scene.includes('在场：伊莱、凯铎'))
  // 未提交的字段继承，不被默认值覆盖
  assert.equal(readScene(dataDir, storyId).time, ROOM.time)
  assert.equal(readScene(dataDir, storyId).light, ROOM.light)
  assert.equal(readScene(dataDir, storyId).sound, ROOM.sound)
  // 场景记录仍是五字段结构，未因纠正新增证据字段
  assert.deepEqual(Object.keys(readScene(dataDir, storyId)).sort(), ['light', 'location', 'present', 'sound', 'time'])
})

// ── 5. scene.json 部分更新语义 ───────────────────────────────────────────
test('J5 部分更新：缺省继承、空串清空、在场缺省继承、无字段不改版本', async () => {
  const { service, dataDir } = await makeService()
  const storyId = await storyWithScene(service)
  const v0 = service.storyMeta(storyId).sceneVersion

  // 只改时间 → 其余原样
  await service.updateScene(storyId, { time: '第二日 正午' })
  assert.deepEqual(readScene(dataDir, storyId), { ...ROOM, time: '第二日 正午' })
  assert.equal(service.storyMeta(storyId).sceneVersion, v0 + 1)

  // 只改在场 → 环境原样；空数组是"清空"，不是"没传"
  await service.updateScene(storyId, { present: [] })
  assert.deepEqual(readScene(dataDir, storyId).present, [])
  assert.equal(readScene(dataDir, storyId).location, ROOM.location)

  // 空串是显式清空；不得回退到默认值（旧实现会写回"旧图书室"）
  await service.updateScene(storyId, { location: '' })
  assert.equal(readScene(dataDir, storyId).location, '')
  assert.notEqual(readScene(dataDir, storyId).location, '旧图书室')

  // 没有任何可改字段 → 不写盘、不递增版本
  const snapshot = shaOf(scenePath(dataDir, storyId))
  const v1 = service.storyMeta(storyId).sceneVersion
  const unchanged = await service.updateScene(storyId, {})
  assert.equal(unchanged.changed, false)
  assert.equal(service.storyMeta(storyId).sceneVersion, v1)
  assert.equal(shaOf(scenePath(dataDir, storyId)), snapshot)

  // 非法输入显式拒绝，不静默写坏
  await assert.rejects(() => service.updateScene(storyId, { present: '伊莱' }), /数组/)
  await assert.rejects(() => service.updateScene(storyId, { time: 12 }), /字符串/)
  assert.equal(service.storyMeta(storyId).sceneVersion, v1)
})

// ── 6. 新建故事默认场景 ──────────────────────────────────────────────────
test('J6 新建故事：空记录、未确认、首拍种子卡兜底、不伪造地点与人名', async () => {
  const { service, dataDir } = await makeService()
  const created = await createLegacyStory(service, {
    title: 'M8J-new', mode: 'formal', cardIds: cards.map(c => c.id), viewpointCardId: 'ilai', playerCardId: 'shenzhou',
  })
  const storyId = created.story.id
  assert.deepEqual(readScene(dataDir, storyId), { time: '', location: '', light: '', sound: '', present: [] })
  assert.equal(sceneConfirmed(readScene(dataDir, storyId)), false)

  const first = service.promptPartsForStory(storyId, {})
  assert.equal(first.meta.sceneConfirmState, SCENE_CONFIRM_STATE.ESTABLISHING)
  assert.equal(first.meta.sceneConfirmed, false)
  assert.ok(first.scenePresentation.includes('本故事还没有作者确认的场景记录'))
  assert.ok(first.scenePresentation.includes('先从作者本拍输入读取'))
  assert.equal(first.meta.sceneSeedUsed, true, '首拍无场景状态时应由种子卡兜底')
  assert.equal(first.meta.sceneSeedReason, 'no-scene-state-at-first-turn')
  assert.ok(first.sceneSeed.length > 0)
  // 不得凭空出现旧默认值
  const all = [first.scene, first.state, first.scenePresentation, first.standing].join('\n')
  assert.ok(!/旧图书室|奥琳|Day 1 09:00/.test(all), '新建故事不得出现伪造的场景/角色')

  // 正文一旦写成，种子卡退场，改为"未确认但已写成"
  turn(service, storyId, 'session-j6', 1, '沈舟推门进来，屋里已经坐了四个人。')
  const later = service.promptPartsForStory(storyId, {})
  assert.equal(later.meta.sceneSeedUsed, false)
  assert.equal(later.meta.sceneSeedReason, 'narrative-already-established')
  assert.equal(later.meta.sceneConfirmState, SCENE_CONFIRM_STATE.UNCONFIRMED)
  assert.ok(later.scenePresentation.includes('「未知」是未确认，不是场景为空'))
  assert.ok(later.scenePresentation.includes('不要每拍重新编定空间'))
  assert.ok(later.scenePresentation.includes('别的故事的场景'))
})

// ── 7. 冷恢复 / Resume / Fork ────────────────────────────────────────────
test('J7 冷恢复与 Fork：帧身份确定、父帧退休、场景不串故事', async () => {
  const { service } = await makeService()
  const storyId = await storyWithScene(service)
  for (let n = 1; n <= 3; n += 1) turn(service, storyId, 'session-j7', n)
  const parts = service.promptPartsForStory(storyId, {})

  // 冷恢复：两次装配得到逐字相同的帧与修订号（与账本回放同源）
  const again = service.promptPartsForStory(storyId, {})
  const a = prepareContext('session-j7', parts, { turn: 4, step: 1 })
  const b = prepareContext('session-j7', again, { turn: 4, step: 1 })
  assert.equal(a.content[0].text, b.content[0].text)
  assert.equal(a.source.revision, b.source.revision)
  assert.equal(isOwnedContext(a), true)
  assert.equal(a.source.revisions.scene.hash, parts.meta.sceneHash)

  // Fork：父帧被退休，子帧换成子故事的场景；父故事场景不被子故事改写
  const req = createRequire(process.env.D1B_RUNTIME_REQUIRE ?? import.meta.url)
  const { Session, SessionId } = req('@deepseek-ai/dsh-session')
  const fold = s => s.snapshotEvents().reduce(contextProjection.apply, contextProjection.init())
  const parent = Session.create(SessionId('m8j-parent'), [])
  parent.append('user/message', a, { surfaceOp: 'append' })
  const childStory = await createLegacyStory(service, {
    title: 'M8J-child', mode: 'formal', cardIds: cards.map(c => c.id), viewpointCardId: 'ilai', playerCardId: 'shenzhou',
  })
  const childParts = service.promptPartsForStory(childStory.story.id, {})
  const child = Session.create(SessionId('m8j-child'), parent.snapshotEvents())
  const plan = reconcileContext(child, fold(child), prepareContext('m8j-child', childParts, { turn: 2, step: 1 }), { turn: 2, step: 1 })
  if (plan.message) child.append('user/message', plan.message, { surfaceOp: 'append' })
  assert.equal(plan.retired.length, 1, '继承来的父帧必须被退休')
  assert.equal(fold(child).active.length, 1)
  assert.equal(fold(child).active[0].sessionId, 'm8j-child')
  // 子故事没有确认场景 → 不得继承父故事的地点
  assert.ok(!childParts.scene.includes('银钟旅店前厅'))
  assert.equal(childParts.meta.sceneConfirmState, SCENE_CONFIRM_STATE.ESTABLISHING)

  // 原生 Fork：子故事零继承账本，但继承了父会话正文 → 不得判成"本拍是起点"，
  // 也不得把父故事的确认记录／父地点带进来。
  const forkStoryId = await service.createNativeForkStory({
    childSessionId: 'm8j-native-child', parentSessionId: 'm8j-native-parent', parentStoryId: storyId,
    intentId: 'intent-m8j-1', atSeq: 40, inheritedEventCount: 3, seedLength: 1024, ledgerWatermarkAtFork: 3,
  })
  const forkParts = service.promptPartsForStory(forkStoryId, {})
  assert.equal(forkParts.meta.sceneConfirmState, SCENE_CONFIRM_STATE.UNCONFIRMED)
  assert.equal(forkParts.meta.sceneConfirmed, false)
  assert.equal(forkParts.meta.sceneSeedUsed, false, 'Fork 继承的正文已确立现场，不再注入种子卡')
  assert.ok(forkParts.scenePresentation.includes('以此前各拍正文已经写定的内容为准'))
  assert.ok(!forkParts.scene.includes('银钟旅店前厅'), '父故事的地点不得进入子故事场景段')
})

// ── 8. sceneHash 与通信匹配 ──────────────────────────────────────────────
test('J8 通信锚点：呈现层不改变 sceneText / sceneHash / 五行命中', async () => {
  const { service } = await makeService()
  const storyId = await storyWithScene(service)
  for (let n = 1; n <= 5; n += 1) turn(service, storyId, 'session-j8', n)
  const parts = service.promptPartsForStory(storyId, { sessionId: 'session-j8' })
  assert.ok(parts.scenePresentation.length > 0)
  const text = [parts.scenePresentation, parts.scene, parts.sceneNote, parts.state, parts.standing, parts.cognition, parts.memory]
    .filter(Boolean).join('\n\n')
  const message = {
    id: 'owned-j8', role: 'user',
    source: {
      kind: 'roleplay-lab/context', version: 1, sessionId: 'session-j8', storyId,
      textHash: communicationHash(text), frames: [{ name: 'state', chars: parts.state.length, hash: communicationHash(parts.state) }],
    },
    content: [{ type: 'text', text }],
  }
  const request = captureCommunicationRequest({
    parts, messages: [message], packet: { scope: { sessionId: 'session-j8', turn: 6 }, boundary: { nativeSeq: 60, ledgerSeq: 5 } },
  })
  assert.ok(request, '过期帧仍必须能被通信来源校验捕获')
  assert.equal(request.sceneText, parts.scene)
  assert.equal(request.sceneHash, communicationHash(parts.scene))
  assert.equal(request.sceneHash, parts.meta.sceneHash)
  for (const [key, label] of [['time', '时间'], ['location', '地点'], ['light', '光'], ['sound', '声']]) {
    assert.ok(request.sceneText.includes(`${label}：${ROOM[key]}`), `${key} 必须精确命中`)
  }
  assert.ok(request.sceneText.includes(`在场：${ROOM.present.join('、')}`))
  assert.ok(text.includes(parts.scene), '原始场景段必须逐字出现在原生消息里')
})

test('J9 未确认场景的通信锚点仍然成立（未知/（无）不吃掉捕获）', async () => {
  const { service } = await makeService()
  const created = await createLegacyStory(service, { title: 'M8J-empty', mode: 'formal', cardIds: cards.map(c => c.id), viewpointCardId: 'ilai' })
  const storyId = created.story.id
  const parts = service.promptPartsForStory(storyId, {})
  const text = [parts.scenePresentation, parts.scene, parts.sceneNote, parts.state].filter(Boolean).join('\n\n')
  const message = {
    id: 'owned-j9', role: 'user',
    source: { kind: 'roleplay-lab/context', version: 1, sessionId: 's', storyId, textHash: communicationHash(text) },
    content: [{ type: 'text', text }],
  }
  const request = captureCommunicationRequest({
    parts, messages: [message], packet: { scope: { sessionId: 's', turn: 1 }, boundary: { nativeSeq: 1, ledgerSeq: 0 } },
  })
  assert.ok(request, '空场景也必须保持证据链可捕获')
  assert.ok(request.sceneText.includes('时间：未知'))
  assert.ok(request.sceneText.includes('在场：（无）'))
  assert.equal(request.sceneHash, communicationHash(parts.scene))
})

// ── 10. 纯函数边界 ───────────────────────────────────────────────────────
test('J10 呈现层与目标段：确定性、无具体值、无否定自主性表述', () => {
  const a = scenePresentationNote({ turns: 5, sceneVersion: 3, confirmState: SCENE_CONFIRM_STATE.AGED })
  assert.equal(a, scenePresentationNote({ turns: 5, sceneVersion: 3, confirmState: SCENE_CONFIRM_STATE.AGED }))
  assert.ok(!/伊莱|茉兰|凯铎|维拉|沈舟|银钟|旅店|第一日/.test(a))
  for (const note of [a, scenePresentationNote({ turns: 0, confirmState: SCENE_CONFIRM_STATE.ESTABLISHING }), scenePresentationNote({ turns: 0, confirmState: SCENE_CONFIRM_STATE.UNCONFIRMED })]) {
    assert.ok(!/不得|禁止|不许|只能/.test(note))
  }
  // 未确认标题不得出现旧的负向提示
  assert.ok(!/可能已离开|或有新到场者/.test(standingHeader({ unconfirmed: true })))
  assert.ok(!/可能已离开|或有新到场者/.test(standingHeader({ stale: true, turns: 9 })))
  // 未过期标题与 M8-A 逐字一致（帧身份不因本修复改变）
  assert.equal(standingHeader({ stale: false }), '【人物目标（作者设定，不是本轮指令；目标决定人物在意什么、愿意付出什么代价，不必每拍都用台词说出）】')
  // 目标段不因未确认而删人
  const view = buildStandingView({
    cards: cards.map(c => ({ id: c.id, name: c.name, raw: CARD_TEXT(c) })),
    present: cards.map(c => c.name), excludeIds: ['shenzhou'], presentUnconfirmed: true,
  })
  assert.equal(view.displayed.length, 4)
  assert.equal(view.presentSource, 'cast-unconfirmed')
})

test('J12 State 与 Scene 独立计龄：旧处境字段让位，其余作者状态不改写', async () => {
  const { service, dataDir } = await makeService()
  const storyId = await storyWithScene(service)
  await service.updateState(storyId, '# 世界线状态\n- 时间：第一日 夜\n- 地点：银钟旅店前厅\n- 承诺：茉兰明日还债。')
  for (let n = 1; n <= 3; n += 1) turn(service, storyId, 'session-j12', n)
  await service.updateScene(storyId, { time: '第二日 清晨', location: '渡鸦塔下', present: ['伊莱', '凯铎'] })
  turn(service, storyId, 'session-j12', 4)
  const parts = service.promptPartsForStory(storyId, {})
  assert.equal(parts.meta.stateTurnsSinceConfirm, 4)
  assert.equal(parts.meta.sceneTurnsSinceConfirm, 1)
  assert.ok(parts.stateNote.includes('状态来源·需核对'))
  assert.ok(parts.stateNote.includes('此后已推进 4 拍'))
  assert.ok(parts.stateNote.includes('较新的场景记录只优先于这份较旧状态里的处境字段'))
  assert.ok(parts.stateNote.includes('关系、承诺、秘密等其他内容没有因此失效'))
  const frame = prepareContext('session-j12', parts, { turn: 5, step: 1 })
  assert.ok(frame.content[0].text.indexOf('状态来源·需核对') < frame.content[0].text.indexOf('# 世界线状态'))
  assert.equal(frame.source.revisions.state.turnsSinceConfirm, 4)
  assert.equal(readFileSync(join(dataDir, 'stories', storyId, 'state.md'), 'utf8').includes('第一日 夜'), true)
  assert.equal(service.storyMeta(storyId).stateVersion, 2)
})

test('J13 State 版本重置与缺锚点保守处理，不误报年龄', async () => {
  assert.equal(turnsUnderRecordedVersion([], 'stateVersion', 2), 0)
  assert.equal(stateFreshnessNote({ turns: 0 }), '')
  const events = [
    { kind: 'turn', evidence: { atState: { stateVersion: 2, sceneVersion: 3 } } },
    { kind: 'turn', evidence: { atState: { stateVersion: 2, sceneVersion: 3 } } },
  ]
  assert.equal(turnsUnderRecordedVersion(events, 'stateVersion', 2), 2)
  assert.equal(turnsUnderRecordedVersion(events, 'sceneVersion', 3), 2)
  assert.equal(turnsUnderRecordedVersion(events, 'stateVersion', 3), 0)
  assert.equal(stateFreshnessNote({ turns: 88, stateVersion: 2, sceneVersion: 33 }).includes('此后已推进 88 拍'), true)
})

test('J14 性格卡中的目标字样不冒充独立作者目标模块', () => {
  const raw = '# 角色卡：周惟俭\n\n## 性格卡\n- 目标：把该说清楚的话说清楚。\n'
  const view = buildStandingView({ cards: [{ id: 'zhou', name: '周惟俭', raw }], present: ['周惟俭'] })
  assert.equal(view.text, '')
  assert.equal(view.excluded[0].reason, 'no-authored-goal')
  const explicit = buildStandingView({ cards: [{ id: 'zhou', name: '周惟俭', raw: raw + '\n## 目标\n- 把该说清楚的话说清楚。\n' }], present: ['周惟俭'] })
  assert.equal(explicit.displayed.length, 1)
  assert.ok(explicit.text.includes('把该说清楚的话说清楚'))
})

test('J11 装配不写盘：连续装配与换场前后 scene.json / state.md 字节可核', async () => {
  const { service, dataDir } = await makeService()
  const storyId = await storyWithScene(service)
  const statePath = join(dataDir, 'stories', storyId, 'state.md')
  const sceneBefore = shaOf(scenePath(dataDir, storyId))
  const stateBefore = shaOf(statePath)
  for (let n = 1; n <= 6; n += 1) {
    turn(service, storyId, 'session-j11', n)
    service.promptPartsForStory(storyId, {})
  }
  assert.equal(shaOf(scenePath(dataDir, storyId)), sceneBefore)
  assert.equal(shaOf(statePath), stateBefore)
  assert.equal(existsSync(join(dataDir, 'stories', storyId, 'scene.json')), true)
})
