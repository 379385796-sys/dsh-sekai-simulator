import { seedBinding } from './fixtures/seed-binding.mjs'
/**
 * M10-4B 定向回归：前置剧情最小修复。
 *
 * 覆盖：
 *  1. legacy 注入路径（contextLifecycle:false）确实带 prologue，且与自有帧互斥、不重复；
 *  2. Inspector 合计算入 prologue，且与尾部块一致；
 *  3. 没有前置剧情的旧故事帧文本/revisions/证据包保持原样；
 *  4. 前置剧情不进入账本与长期记忆；
 *  5. 证据包里空 prologue 不再登记；
 *  6. abTurn 的实验系统段包含前置剧情；
 *  7. 前端保存守卫（切故事 / 读失败 / 载入中）不允许提交；
 *  8. 故事隔离、Fork 继承、帧复用稳定性不退化；
 *  9. 作者接口把「读失败」与「未填写」分开，装配路径仍可降级。
 *
 * 零 Provider、零宿主、零网络。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import vm from 'node:vm'
import { Context, Service } from '@deepseek-ai/cordis'
import { RoleplayLabService } from '../index.js'
import { prepareContext } from '../context-lifecycle.js'
import { apply as applyAgent } from '../agent.js'

const sha = s => createHash('sha256').update(s).digest('hex')
const CARDS = [
  { id: 'anna', name: '八奈见杏菜', goal: '把社团活动室的零食账算清楚。' },
  { id: 'lemon', name: '烧盐柠檬', goal: '在下次比赛前把状态找回来。' },
]
const CARD_TEXT = card => `# 角色卡：${card.name}\n\n## 目标\n- ${card.goal}\n`
const PROLOGUE = '升上二年级的那一周，文艺部把旧活动室让给了美术部。\n杏菜把蓝皮笔记本放进了自己的书包，没有告诉柠檬。'
const OTHER_PROLOGUE = '另一个故事：没有社团，也没有笔记本，只有一间空教室和一排旧课桌。'

async function makeService({ contextLifecycle = true } = {}) {
  const ctx = new Context()
  class Sessions extends Service {
    constructor(c) { super(c, 'sessions') }
    get() { return undefined }
    list() { return [] }
  }
  new Sessions(ctx)
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-m10-4b-'))
  const service = new RoleplayLabService(ctx, { dataDir, contextLifecycle }, () => ({ active: [] }))
  service.sessionPreset = () => ({ available: true, preset: 'roleplay-lab' })
  await service.start()
  mkdirSync(join(dataDir, 'cards'), { recursive: true })
  for (const card of CARDS) writeFileSync(join(dataDir, 'cards', `${card.id}.md`), CARD_TEXT(card), 'utf8')
  service.reloadCards()
  return { service, dataDir }
}

const storyPath = (dataDir, storyId, file) => join(dataDir, 'stories', storyId, file)

async function create(service, prologue = PROLOGUE) {
  const created = await service.createStory({
    title: 'M10-4B', mode: 'formal',
    cardIds: CARDS.map(card => card.id), viewpointCardId: 'anna', prologue,
  })
  return created.story.id
}

/** 记录 agent.js 注册的全部段落，供 legacy 路径验证。 */
function fakeHost(service, lifecycle, storyId) {
  const sections = []
  const contexts = []
  const ctx = {
    logger: { warn() {}, info() {} },
    on() {},
    systemPrompt: {
      section: options => sections.push(options),
      context: options => contexts.push(options),
    },
    roleplayLab: {
      // 段落拿到的是会话 id；这里固定回同一个故事的 parts，模拟真实绑定。
      promptParts: () => service.promptPartsForStory(storyId, {}),
      contextLifecycleEnabled: () => lifecycle,
    },
  }
  applyAgent(ctx)
  return { sections, contexts }
}

const evalAll = (contexts, context) => contexts.map(item => item.text(context) || '').filter(Boolean).join('\n\n')
const countBlocks = text => text.split('【前置剧情：').length - 1

test('B1 legacy 注入路径：contextLifecycle:false 时带前置剧情，开启时为空且不重复', async () => {
  const { service } = await makeService()
  const storyId = await create(service)
  const parts = service.promptPartsForStory(storyId, {})
  assert.ok(parts.prologue.includes('【前置剧情：'))

  const off = fakeHost(service, false, storyId)
  const prologueSections = off.contexts.filter(item => item.name === 'roleplay-lab:prologue')
  assert.equal(prologueSections.length, 1, '只允许注册一个前置剧情段')
  assert.equal(prologueSections[0].order, 311, '前置剧情固定在 state(310) 之后、world(312) 之前')
  assert.equal(prologueSections[0].interpolate, false)

  const legacyContext = { agent: { id: 'session-legacy', session: { id: 'session-legacy' } } }
  assert.equal(prologueSections[0].text(legacyContext), parts.prologue, '关闭生命周期时必须由该段承载')
  const legacyText = evalAll(off.contexts, legacyContext)
  assert.equal(countBlocks(legacyText), 1, 'legacy 路径同一轮只能出现一次')
  assert.ok(legacyText.indexOf('【状态：') < legacyText.indexOf('【前置剧情：'), 'state 仍在前置剧情之前')

  const on = fakeHost(service, true, storyId)
  const onContext = { agent: { id: 'session-lifecycle', session: { id: 'session-lifecycle' } } }
  assert.equal(on.contexts.find(item => item.name === 'roleplay-lab:prologue').text(onContext), '', '开启生命周期时该段必须让位给自有帧')
  assert.equal(evalAll(on.contexts, onContext), '', '开启生命周期时所有 legacy context 段都应为空')
})

test('B2 Inspector 合计计入 prologue，且与尾部块一致', async () => {
  const { service } = await makeService()
  const storyId = await create(service)
  await seedBinding(service, 'session-b2', storyId)
  const parts = service.promptPartsForStory(storyId, {})
  const inspector = service.inspectStory(storyId, { sessionId: 'session-b2' })

  const expected = ['scene', 'state', 'prologue', 'worldContext', 'standing', 'cognition', 'memory']
    .reduce((sum, name) => sum + (parts[name] ?? '').length, 0)
  assert.equal(inspector.totals.tailChars, expected, 'tailChars 必须覆盖全部尾部块')
  assert.ok(inspector.totals.tailChars >= parts.prologue.length)
  assert.equal(inspector.totals.totalChars, inspector.totals.systemChars + inspector.totals.tailChars)

  const withoutPrologue = expected - parts.prologue.length
  assert.equal(withoutPrologue, inspector.totals.tailChars - parts.prologue.length, '差额必须恰好是前置剧情块')
})

test('B3 没有前置剧情的旧故事：帧文本、revisions、证据包都保持原样', async () => {
  const { service } = await makeService()
  const storyId = await create(service, '')
  await seedBinding(service, 'session-b3', storyId)
  const parts = service.promptPartsForStory(storyId, {})
  assert.equal(parts.prologue, '')

  const frame = prepareContext('session-b3', parts)
  assert.ok(!frame.content[0].text.includes('【前置剧情：'))
  assert.equal(Object.hasOwn(frame.source.revisions, 'prologue'), false, '未填写时不得新增 revision 键')
  assert.equal(frame.source.revisions.state.version, 1)

  const inspector = service.inspectStory(storyId, { sessionId: 'session-b3' })
  assert.ok(inspector.omissions.some(item => item.id === 'prologue' && item.reason === 'no-prologue'))
  assert.equal(inspector.totals.tailChars, ['scene', 'state', 'worldContext', 'standing', 'cognition', 'memory']
    .reduce((sum, name) => sum + (parts[name] ?? '').length, 0))

  // 重复装配得到同一 revision：帧可复用，不因新增字段抖动。
  assert.equal(prepareContext('session-b3', service.promptPartsForStory(storyId, {})).source.revision, frame.source.revision)
})

test('B4 前置剧情不进入账本与长期记忆', async () => {
  const { service, dataDir } = await makeService()
  const storyId = await create(service)
  await service.recordTurn(storyId, {
    sessionId: 'session-b4', turnSeq: 1, messageSeq: 1,
    assistantText: '杏菜把书包合上，转身去看窗外的操场。',
    authorText: '我推门走进活动室。',
  })
  const raw = readFileSync(storyPath(dataDir, storyId, 'ledger.jsonl'), 'utf8')
  assert.ok(!raw.includes('蓝皮笔记本'), '账本原文不得出现前置剧情文本')
  const event = JSON.parse(raw.trim().split('\n').at(-1))
  assert.ok(!String(event.summary ?? '').includes('蓝皮笔记本'))
  assert.ok(!String(event.authorScope ?? '').includes('蓝皮笔记本'))
  assert.equal((event.facts ?? []).length, 0, 'turn 事件不得携带事实')
  assert.ok(!JSON.stringify(event.evidence ?? {}).includes('蓝皮笔记本'))

  const view = service.memoryView(storyId, { query: '蓝皮笔记本' })
  assert.equal(view.hits.length, 0, '前置剧情不得进入记忆索引')
  assert.equal(view.frame, '')
})

test('B5 证据包：有前置剧情时登记，未填写时不登记空资源', async () => {
  const { service } = await makeService()
  const withPrologue = await create(service)
  const empty = await create(service, '')
  const nativeFor = id => ({ id, snapshotEvents: () => [], surface: { nodes: [] } })

  for (const [storyId, sessionId, expected] of [
    [withPrologue, 'session-b5-a', true],
    [empty, 'session-b5-b', false],
  ]) {
    await seedBinding(service, sessionId, storyId)
    const parts = service.promptPartsForStory(storyId, {})
    const packet = service.captureEvidence(sessionId, nativeFor(sessionId), parts)
    const ids = packet.resources.map(item => item.id)
    assert.equal(ids.includes('prologue'), expected, `${storyId} 的 prologue 资源登记不符合预期`)
    if (expected) {
      assert.equal(packet.resources.find(item => item.id === 'prologue').version, 1)
    }
  }
})

test('B6 abTurn 的实验系统段包含前置剧情', async () => {
  const { service } = await makeService()
  const storyId = await create(service)
  const parts = service.promptPartsForStory(storyId, {})
  const captured = []
  service.resolveModelTarget = () => ({ provider: 'stub', model: 'stub' })
  service.completeText = async ({ messages }) => {
    captured.push(messages[0].content[0].text)
    return { raw: '正文' }
  }
  const result = await service.abTurn(storyId, { authorText: '继续。' })
  assert.equal(result.reply.raw, '正文')
  assert.equal(countBlocks(captured[0]), 1, '实验装配同样只能出现一次')
  assert.ok(captured[0].indexOf('【状态：') < captured[0].indexOf('【前置剧情：'))
  assert.ok(captured[0].includes('【人物目标'), '实验装配必须与生产同样包含人物目标')
  if (parts.worldContext) assert.ok(captured[0].includes('【世界常识'), '实验装配必须与生产同样包含世界资料')
})

test('B7 前端保存守卫：切故事与读失败都不允许提交', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  let moduleExports = null
  const sandbox = {
    window: { __ModuleLoader__: { load: ({ factory }) => { moduleExports = factory(() => ({})) } } },
    document: {},
    console,
    setTimeout,
    clearTimeout,
    URL,
    fetch: () => { throw new Error('test 不允许网络') },
  }
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  assert.ok(moduleExports && typeof moduleExports.prologueSaveState === 'function', '守卫函数必须可单独验证')
  const guard = moduleExports.prologueSaveState
  // 守卫在 vm 的独立 realm 里创建对象，跨 realm 的 deepStrictEqual 会因原型不同失败，逐字段断言。
  const check = (input, ok, reason) => {
    const verdict = guard(input)
    assert.equal(verdict.ok, ok, `ok 不符合预期：${JSON.stringify(input)}`)
    assert.equal(verdict.reason, reason, `reason 不符合预期：${JSON.stringify(input)}`)
  }

  check({ storyId: 'a', prologueStoryId: 'a', loadError: null, busy: false }, true, '')
  check({ storyId: 'b', prologueStoryId: 'a', loadError: null, busy: false }, false, 'not-current-story')
  check({ storyId: 'a', prologueStoryId: null, loadError: null, busy: true }, false, 'loading')
  check({ storyId: 'a', prologueStoryId: null, loadError: '读取失败', busy: false }, false, 'load-failed')
  check({ storyId: null, prologueStoryId: null, loadError: null, busy: false }, false, 'no-story')
})

test('B8 故事隔离、Fork 继承与帧复用不退化', async () => {
  const { service } = await makeService()
  const a = await create(service, PROLOGUE)
  const b = await create(service, OTHER_PROLOGUE)
  assert.ok(service.promptPartsForStory(a, {}).prologue.includes('蓝皮笔记本'))
  assert.ok(!service.promptPartsForStory(b, {}).prologue.includes('蓝皮'), 'B 的故事不得出现 A 的独有背景')
  assert.ok(service.promptPartsForStory(b, {}).prologue.includes('空教室'))

  const forkId = await service.createNativeForkStory({
    childSessionId: 'm10-4b-child', parentSessionId: 'm10-4b-parent', parentStoryId: a,
    intentId: 'intent-m10-4b', atSeq: 12, inheritedEventCount: 2, seedLength: 512, ledgerWatermarkAtFork: 2,
  })
  const forkParts = service.promptPartsForStory(forkId, {})
  assert.ok(forkParts.prologue.includes('蓝皮笔记本'))
  assert.equal(service.storyMeta(forkId).nativeFork.prologueInherited, true)
  assert.equal(countBlocks(prepareContext('m10-4b-child', forkParts).content[0].text), 1)

  // 同一 parts 重复装配 → 同一 revision，冷恢复可复用。
  assert.equal(prepareContext('m10-4b-child', forkParts).source.revision,
    prepareContext('m10-4b-child', service.promptPartsForStory(forkId, {})).source.revision)
})

test('B9 作者接口区分「读失败」与「未填写」，装配路径仍可降级', async () => {
  const { service, dataDir } = await makeService()
  const storyId = await create(service, '')
  assert.equal(service.prologueView(storyId).text, '', '文件不存在 = 未填写')
  assert.equal(service.prologueView(storyId).version, 0)

  // 用同名目录制造一个非 ENOENT 的读错误（EISDIR）。
  mkdirSync(storyPath(dataDir, storyId, 'prologue.md'))
  assert.equal(existsSync(storyPath(dataDir, storyId, 'prologue.md')), true)
  assert.equal(service.prologueOf(storyId), '', '装配路径读不到时降级为空，不阻塞推演')
  assert.ok(!prepareContext('session-b9', service.promptPartsForStory(storyId, {})).content[0].text.includes('【前置剧情：'))
  assert.throws(() => service.prologueView(storyId), /前置剧情读取失败/)
})
