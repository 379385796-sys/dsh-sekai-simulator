/**
 * M8-K · 场景来源可信性、听者证据与 `stale` 别名审计（定向，零 Provider）。
 *
 * 三组契约：
 *  A. 呈现层必须同时说清四件事：作者输入最高、变化要写成过程、无过程跳点不升级为
 *     连续性、判断不了时不得把任何一方补成已确认事实；且装配层不得改写作者记录。
 *  B. 听者证据：未提及/沉默不出听者；同一轮写明的离场压过快照名单；快照移除后
 *     不再接受该人；合法返回可以恢复；否定式离场不误挡。
 *  C. `stale` 只是 `aged` 的只读兼容别名，且不得越过四态结论。
 *
 * 全部为纯函数层；不写盘、不调用模型。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import {
  SCENE_CONFIRM_STATE, sceneFreshness, scenePresentationNote,
} from '../scene-freshness.js'
import { analyzeDialogue } from '../dialogue.js'
import { deriveCommunication } from '../communication.js'
import { deriveKnowledge } from '../store.js'
import { RoleplayLabService } from '../index.js'
import { makeBoundEvent, CARDS } from '../../probes/lib/bound.mjs'

const ROOT = join(import.meta.dirname, '..', '..')

// ── A. 呈现层：来源可信性的四条判据 ──────────────────────────────────────
const AGED = scenePresentationNote({ turns: 4, sceneVersion: 2, confirmState: SCENE_CONFIRM_STATE.AGED })

test('K-A1 过期呈现层同时声明「作者最高 / 四类变化可继承 / 无依据跳点不算 / 冲突不补成事实」', () => {
  assert.ok(AGED.includes('作者本拍输入最高'))
  // 四类可继承：作者写明到达、时间跳跃、有因果依据的压缩叙事、光声自然变化
  assert.ok(AGED.includes('作者写明的到达'))
  assert.ok(AGED.includes('时间跳跃'))
  assert.ok(AGED.includes('有因果依据的压缩叙事'))
  assert.ok(AGED.includes('光线与声音可随叙事自然变化'))
  assert.ok(AGED.includes('走动与进出写成过程即成立'))
  // 只有「无依据」的地点跳点被排除，且不得反过来推翻记录
  assert.ok(AGED.includes('没有任何依据、直接出现在别处的地点跳点不算'))
  assert.ok(AGED.includes('也不能据此推翻本记录'))
  assert.ok(AGED.includes('高于更早的正文'))
  assert.ok(AGED.includes('不要把任何一方补成已确认的事实'))
  // 不再要求「所有变化都必须写成过程」
  assert.ok(!AGED.includes('光线与声音要写成'))
  assert.ok(!AGED.includes('一旦写出就继续成立'))
  // 仍不禁止人物自由
  assert.ok(!/不得|禁止|不许|只能/.test(AGED))
  assert.ok(AGED.includes('可以在有因果时返回'))
})

test('K-A2 未确认呈现层允许「作者写明」与「写成过程」两种换场', () => {
  const text = scenePresentationNote({ turns: 2, sceneVersion: 1, confirmState: SCENE_CONFIRM_STATE.UNCONFIRMED })
  assert.ok(text.includes('换场可以由作者写明、也可以写成过程'))
  assert.ok(text.includes('凭空出现在别处不算已经完成的移动'))
  assert.ok(text.includes('以此前各拍正文已经写定的内容为准'))
})

test('K-A3 已确认且未达阈值时不产生任何附加文本', () => {
  assert.equal(scenePresentationNote({ turns: 0, sceneVersion: 1, confirmState: SCENE_CONFIRM_STATE.CONFIRMED }), '')
  assert.equal(scenePresentationNote({ turns: 1, sceneVersion: 1, confirmState: SCENE_CONFIRM_STATE.CONFIRMED }), '')
})

test('K-A4 无依据的正文断言不改写作者记录，也不改变场景值', async () => {
  const { service } = await serviceWithScene()
  const storyId = await createRecordedStory(service)
  const before = service.promptPartsForStory(storyId, {})
  const beforeVersion = service.storyMeta(storyId).sceneVersion
  // 五轮正文都断言"其实在海边"，但没有任何过程
  for (let n = 1; n <= 5; n += 1) {
    service.recordTurn(storyId, {
      sessionId: 'session-k', turnSeq: n, messageSeq: n * 10,
      assistantText: '众人其实已经在海边，咸风灌进窗子。', authorText: '我抬头看了看。',
    })
  }
  const after = service.promptPartsForStory(storyId, {})
  assert.equal(after.scene, before.scene, '场景段（记录值）不得被正文改写')
  assert.equal(after.meta.sceneHash, before.meta.sceneHash)
  assert.equal(service.storyMeta(storyId).sceneVersion, beforeVersion)
  assert.equal(after.meta.sceneConfirmed, true)
  // 但呈现层会告诉模型如何取舍，而不是让它把「海边」当成已确认事实
  assert.ok(after.scenePresentation.includes('不能据此推翻本记录'))
  assert.ok(after.scenePresentation.includes('此后又推进了 5 拍'))
})

// ── B. 听者证据：谁算听到 ────────────────────────────────────────────────
const ALL_PRESENT = ['许诚', '叶宁', '程安']
const story = { id: 's-k', sceneVersion: 1, stateVersion: 1, authorControl: { aliases: ['你', '我'] } }
const factEvent = {
  id: 'e-1', seq: 1, kind: 'author', status: 'committed', authority: 'author',
  summary: '作者设定：暗号是 4721', facts: [{ proposition: '暗号是 4721', watch: ['4721'] }],
  knowledgeEffects: [], secretFrom: [], storyTime: '', location: '', evidence: {},
}
const heardOf = body => {
  const { event } = makeBoundEvent({
    storyId: story.id, sessionId: 'session-k', seq: 2, turn: 1, body, present: ALL_PRESENT, scene: {},
  })
  return deriveCommunication(event, { nativeEvents: [] })
}

test('K-B1 只有被点名的人算听者，在场不等于听到', () => {
  const result = heardOf('许诚对叶宁说：“暗号是 4721。”')
  assert.equal(result.status, 'accepted-hearing')
  assert.deepEqual(result.heard.map(item => item.characterId), ['ye'])
})

test('K-B2 未提及与沉默都不产生听者', () => {
  const result = heardOf('许诚对叶宁说：“暗号是 4721。”程安低头擦杯子，一句话没说。')
  assert.deepEqual(result.heard.map(item => item.characterId), ['ye'])
})

test('K-B3 同一轮写明的离场压过快照名单（出了门 / 走了出去）', () => {
  for (const departure of ['程安拎着包袱出了门。', '程安走了出去。', '程安退了出去。', '程安告辞离开。']) {
    const result = heardOf(`${departure}许诚对程安说：“暗号是 4721。”`)
    assert.deepEqual(result.heard, [], `离场后不应再被记为听者：${departure}`)
    const row = result.candidates.find(item => item.quote && item.quote.includes('4721'))
    assert.ok(row, '引语本身仍应被识别')
    const receiver = row.receivers.find(item => item.id === 'cheng')
    assert.equal(receiver?.status, 'review')
    assert.equal(receiver?.reason, 'scoped-reception-barrier')
  }
})

test('K-B4 否定式离场不误挡（她没有离开 / 还没出门）', () => {
  for (const text of ['程安没有离开。', '程安还没出门。']) {
    const result = heardOf(`${text}许诚对程安说：“暗号是 4721。”`)
    assert.deepEqual(result.heard.map(item => item.characterId), ['cheng'], text)
  }
})

test('K-B5 快照已移除该人时拒绝接受为听者（名单是硬闸门）', () => {
  const { event } = makeBoundEvent({
    storyId: story.id, sessionId: 'session-k', seq: 3, turn: 2,
    body: '许诚对程安说：“暗号是 4721。”', present: ['许诚', '叶宁'], scene: {},
  })
  const result = deriveCommunication(event, { nativeEvents: [] })
  assert.deepEqual(result.heard, [])
  const row = result.candidates.find(item => item.quote && item.quote.includes('4721'))
  assert.equal(row.receivers.find(item => item.id === 'cheng')?.reason, 'participant-not-in-request-scene')
})

test('K-B6 合法返回后可以重新成为听者', () => {
  const result = heardOf('程安推门回来，把包袱放在脚边。许诚对程安说：“暗号是 4721。”')
  assert.deepEqual(result.heard.map(item => item.characterId), ['cheng'])
})

test('K-B7 作者状态声明不在场时不接受为听者', () => {
  const { event } = makeBoundEvent({
    storyId: story.id, sessionId: 'session-k', seq: 4, turn: 3,
    body: '许诚对程安说：“暗号是 4721。”', present: ALL_PRESENT, scene: {},
    state: '程安不在场，她还在渡口。',
  })
  const result = deriveCommunication(event, { nativeEvents: [] })
  assert.deepEqual(result.heard, [])
})

test('K-B8 离场者不得被补造成知情：perceptions 里没有她', () => {
  const { event } = makeBoundEvent({
    storyId: story.id, sessionId: 'session-k', seq: 2, turn: 1,
    body: '程安拎着包袱出了门。许诚对程安说：“暗号是 4721。”', present: ALL_PRESENT, scene: {},
  })
  const knowledge = deriveKnowledge([factEvent, event], { cards: CARDS })
  const heard = (knowledge.perceptions ?? []).filter(item => item.via === 'heard')
  assert.deepEqual(heard, [], '没有依据的听者不得进入认知')
  // 事实层不变，也不因这次「未听」改变作者声明的秘密范围
  assert.equal(knowledge.facts.length, 1)
  assert.ok(!(knowledge.facts[0].knownBy ?? []).some(entry => entry.cardId === 'cheng'))
})

test('K-B9 先否定离场、后真实离场：同轮取最后一次，不误判为在场', () => {
  // 同一轮里先否认离场、随后真的离开。旧实现只取子句内第一个词条，
  // 会把「没有离开」当成结论；M8-K 收尾改为登记全部词条、由最后一条裁决。
  for (const body of [
    '程安没有离开，后来还是出了门。许诚对程安说：“暗号是 4721。”',
    '程安没有离开，还是出了门。许诚对程安说：“暗号是 4721。”',
    '程安没有离开却还是出了门。许诚对程安说：“暗号是 4721。”',
  ]) {
    const result = heardOf(body)
    assert.deepEqual(result.heard, [], `先否定后离场不得算听者：${body}`)
  }
  // 两处否定 = 确实没走，仍可听
  const still = heardOf('程安没有离开，也没有出门。许诚对程安说：“暗号是 4721。”')
  assert.deepEqual(still.heard.map(item => item.characterId), ['cheng'])
  // 未来的离场（明天/稍后）不构成当前离场
  const future = heardOf('程安明天就离开。许诚对程安说：“暗号是 4721。”')
  assert.deepEqual(future.heard.map(item => item.characterId), ['cheng'])
})

test('K-B10 先听见对话、后离场：离场不追溯撤销已经发生的听闻', () => {
  for (const body of [
    '许诚说：“暗号是 4721。”程安听见了，转身出了门。',
    '许诚说：“暗号是 4721。”程安听见了这句话，随后出了门。',
  ]) {
    const result = heardOf(body)
    assert.deepEqual(result.heard.map(item => item.characterId), ['cheng'], `先听见后离场应当算听者：${body}`)
  }
  // 对照组：先离场、后听见 —— 不得归因
  const late = heardOf('程安出了门，才听见许诚说：“暗号是 4721。”')
  assert.deepEqual(late.heard, [])
})

// ── C. `stale` 别名审计 ─────────────────────────────────────────────────
test('K-C1 stale 始终等于 aged，且不跨状态', () => {
  const absent = { time: '', location: '', light: '', sound: '', present: [] }
  const confirmed = { time: '夜', location: '前厅', light: '灯', sound: '雨', present: ['伊莱'] }
  const cases = [
    sceneFreshness({ events: [], sceneVersion: 1, scene: absent }),
    sceneFreshness({ events: [], sceneVersion: 1, scene: confirmed }),
    sceneFreshness({ events: [{ kind: 'turn', status: 'committed', evidence: { atState: { sceneVersion: 1 } } }], sceneVersion: 1, scene: confirmed }),
    sceneFreshness({ events: [{ kind: 'turn', status: 'committed', evidence: { atState: { sceneVersion: 1 } } }, { kind: 'turn', status: 'committed', evidence: { atState: { sceneVersion: 1 } } }], sceneVersion: 1, scene: confirmed }),
    sceneFreshness({ events: [], sceneVersion: 1, scene: absent, established: true }),
  ]
  for (const item of cases) assert.equal(item.stale, item.aged)
  assert.deepEqual(cases.map(item => item.confirmState), [
    'unconfirmed-establishing', 'confirmed', 'confirmed', 'aged', 'unconfirmed-established',
  ])
})

test('K-C2 别名不得越过四态结论', () => {
  // 即使调用方仍传 stale:true，只要四态说是 confirmed，就不得出现「连续基线」文本
  assert.equal(scenePresentationNote({ turns: 9, stale: true, confirmState: SCENE_CONFIRM_STATE.CONFIRMED }), '')
  // 反向：四态说 aged，即使 stale 缺省也要给出说明
  assert.ok(scenePresentationNote({ turns: 3, confirmState: SCENE_CONFIRM_STATE.AGED }).includes('连续基线'))
})

test('K-C3 装配层不再读 freshness.stale，主参数已改为 aged', () => {
  const index = readFileSync(join(ROOT, 'source', 'index.js'), 'utf8')
  const sceneModule = readFileSync(join(ROOT, 'source', 'scene-freshness.js'), 'utf8')
  assert.equal(index.includes('freshness.stale'), false, 'index.js 不得再读 stale 做判定')
  const signature = /export function scenePresentationNote\(\{([^}]*)\}/.exec(sceneModule)?.[1] ?? ''
  assert.ok(signature.includes('aged = false'), '主参数应为 aged')
  assert.ok(/stale\s*=\s*false/.test(signature), '保留 stale 兼容参数')
  // 四态优先：给了 confirmState 时，别名不得改写结论
  assert.ok(/confirmState \?\? \(aged \|\| stale/.test(sceneModule))
})

// ── 测试用最小服务（与 m8j 同构，只建临时目录） ───────────────────────────
async function serviceWithScene() {
  const ctx = new Context()
  class Sessions extends Service {
    constructor(c) { super(c, 'sessions') }
    get() { return undefined }
    list() { return [] }
  }
  new Sessions(ctx)
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-m8k-'))
  const service = new RoleplayLabService(ctx, { dataDir, contextLifecycle: true }, () => ({ active: [] }))
  service.sessionPreset = () => ({ available: true, preset: 'roleplay-lab' })
  await service.start()
  mkdirSync(join(dataDir, 'cards'), { recursive: true })
  for (const card of [{ id: 'ilai', name: '伊莱' }, { id: 'kaiduo', name: '凯铎' }]) {
    writeFileSync(join(dataDir, 'cards', `${card.id}.md`), `# 角色卡：${card.name}\n\n## 目标\n- 守住这个镇子。\n`, 'utf8')
  }
  service.reloadCards()
  return { service, dataDir }
}

async function createRecordedStory(service) {
  const created = await service.createStory({
    title: 'M8K', mode: 'formal', cardIds: ['ilai', 'kaiduo'], viewpointCardId: 'ilai',
  })
  await service.updateScene(created.story.id, {
    time: '第一日 夜', location: '银钟旅店前厅', light: '两盏油灯', sound: '檐下雨声', present: ['伊莱', '凯铎'],
  })
  return created.story.id
}
