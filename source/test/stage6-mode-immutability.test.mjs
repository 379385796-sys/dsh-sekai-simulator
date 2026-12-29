/**
 * Stage 6 运行模式不可变性（P1–P6）定向回归。
 *
 * 产品约束：Formal / Pure 只能在故事创建前选择；story.json 创建后（含 draft、
 * bound-empty、started）锁定，Fork、归档、恢复、重启与规则升级继承原模式。
 * 本文件只做确定性验证，零真实模型、零宿主网络。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { RoleplayLabService, registerRoutes } from '../index.js'
import { seedBinding } from './fixtures/seed-binding.mjs'

const sha = value => createHash('sha256').update(value).digest('hex')

async function makeService(t) {
  const root = mkdtempSync(join(tmpdir(), 'sekai-mode-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dataDir = join(root, 'roleplay-lab')
  mkdirSync(join(dataDir, 'cards'), { recursive: true })
  writeFileSync(join(dataDir, 'cards', 'a.md'), '# 角色卡：甲\n\n## 目标\n- 守住店门。\n', 'utf8')
  const ctx = new Context()
  const service = new RoleplayLabService(ctx, { dataDir, ruleIntegrity: 'production-r3' }, () => ({ active: [] }))
  await service.start()
  service.deployDefaultRules()
  return { ctx, service, dataDir, root }
}

async function create(service, mode, extra = {}) {
  const { story } = await service.createStory({
    title: '模式不可变测试', mode, cardIds: ['a'],
    ...(mode === 'formal' ? { viewpointCardId: 'a', playerCardId: 'a' } : {}),
    ...extra,
  })
  return story
}

const storyDigest = (service, id) => sha(readFileSync(join(service.storyDir(id), 'story.json')))
const snapshotCount = (service, id) => {
  const dir = join(service.storyDir(id), 'snapshots')
  return existsSync(dir) ? readdirSync(dir).length : 0
}

async function rejectsModeLocked(promise, { storyId, current, requested }) {
  await assert.rejects(promise, error => {
    assert.equal(error?.code, 'E_STORY_MODE_LOCKED')
    assert.equal(error?.storyId, storyId)
    assert.equal(error?.currentMode, current)
    assert.equal(error?.requestedMode, requested)
    assert.match(error.message, /运行模式不可修改/)
    return true
  })
}

async function bind(service, sessionId, storyId) {
  await seedBinding(service, sessionId, storyId)
  return sessionId
}

function routeHarness(service) {
  let handler = null
  registerRoutes({ webServer: { register(config) { handler = config.handler; return () => {} } } }, service)
  return async ({ method, path, body }) => {
    let status = 0
    let payload = null
    const req = { method, url: '/x-rp-lab' + path, socket: { remoteAddress: '127.0.0.1' } }
    req[Symbol.asyncIterator] = async function* () {
      if (body !== undefined) yield Buffer.from(JSON.stringify(body))
    }
    const res = {
      writeHead(code) { status = code },
      end(text) { payload = text ? JSON.parse(text) : null },
    }
    await handler(req, res)
    return { status, body: payload }
  }
}

test('MODE-01 cross-mode requests are rejected for draft, bound-empty and started stories without side effects', async t => {
  const { service } = await makeService(t)

  // draft：story.json 已创建即锁定，即使尚未绑定会话。
  {
    const story = await create(service, 'formal')
    const before = storyDigest(service, story.id)
    await rejectsModeLocked(service.updateMode(story.id, 'pure'), { storyId: story.id, current: 'formal', requested: 'pure' })
    await rejectsModeLocked(service.writeMode(story.id, 'pure'), { storyId: story.id, current: 'formal', requested: 'pure' })
    assert.equal(storyDigest(service, story.id), before)
    assert.equal(service.storyMeta(story.id).mode, 'formal')
    assert.equal(snapshotCount(service, story.id), 0)
  }

  // bound-empty：已绑定但未开始；模式端点、journey/mode 与 journey/session 都不能改。
  {
    const story = await create(service, 'formal')
    const sessionId = await bind(service, 'session-bound-empty', story.id)
    const before = storyDigest(service, story.id)
    const snaps = snapshotCount(service, story.id)
    await rejectsModeLocked(service.updateMode(story.id, 'pure'), { storyId: story.id, current: 'formal', requested: 'pure' })
    await rejectsModeLocked(service.setJourneyMode(sessionId, 'pure'), { storyId: story.id, current: 'formal', requested: 'pure' })
    await rejectsModeLocked(
      service.saveJourneyDraft(sessionId, { mode: 'pure', prologue: '新背景', opening: { continuation: '新开场' } }),
      { storyId: story.id, current: 'formal', requested: 'pure' },
    )
    assert.equal(storyDigest(service, story.id), before)
    assert.equal(service.storyMeta(story.id).mode, 'formal')
    assert.equal(service.storyMeta(story.id).ruleHash, before && JSON.parse(readFileSync(join(service.storyDir(story.id), 'story.json'), 'utf8')).ruleHash)
    assert.equal(snapshotCount(service, story.id), snaps)
  }

  // started：已开始的故事同样以 409 拒绝跨模式请求（而不是先报“已开始”）。
  {
    const story = await create(service, 'pure')
    const sessionId = await bind(service, 'session-started', story.id)
    service.writeStoryMeta(story.id, { lastTurnId: 'turn-1' })
    const before = storyDigest(service, story.id)
    const snaps = snapshotCount(service, story.id)
    await rejectsModeLocked(service.updateMode(story.id, 'formal'), { storyId: story.id, current: 'pure', requested: 'formal' })
    await rejectsModeLocked(service.setJourneyMode(sessionId, 'formal'), { storyId: story.id, current: 'pure', requested: 'formal' })
    await rejectsModeLocked(
      service.saveJourneyDraft(sessionId, { mode: 'formal', prologue: '新背景', opening: { continuation: '新开场' } }),
      { storyId: story.id, current: 'pure', requested: 'formal' },
    )
    assert.equal(storyDigest(service, story.id), before)
    assert.equal(service.storyMeta(story.id).mode, 'pure')
    assert.equal(service.storyMeta(story.id).lastTurnId, 'turn-1')
    assert.equal(snapshotCount(service, story.id), snaps)
  }
})

test('MODE-02 same-mode requests are idempotent and normal bound-empty editing still works', async t => {
  const { service } = await makeService(t)
  const story = await create(service, 'formal')
  const sessionId = await bind(service, 'session-idem', story.id)
  const before = storyDigest(service, story.id)
  const snaps = snapshotCount(service, story.id)

  // 同模式端点重复提交：成功、changed=false、不写文件、不建快照。
  const viaUpdate = await service.updateMode(story.id, 'formal')
  assert.equal(viaUpdate.changed, false)
  assert.equal(viaUpdate.story.mode, 'formal')
  const viaWrite = await service.writeMode(story.id, 'formal')
  assert.equal(viaWrite.changed, false)
  assert.equal(storyDigest(service, story.id), before)
  assert.equal(snapshotCount(service, story.id), snaps)

  // 已绑定故事不能触碰内存创建前偏好（包括失败路径与同模式幂等路径）。
  service.journeyModes.set(sessionId, 'pure')
  const same = await service.setJourneyMode(sessionId, 'formal')
  assert.deepEqual(same, { mode: 'formal', storyId: story.id, changed: false })
  assert.equal(service.journeyModes.get(sessionId), 'pure', '绑定后无论成功失败都不修改 journeyModes')
  await rejectsModeLocked(service.setJourneyMode(sessionId, 'pure'), { storyId: story.id, current: 'formal', requested: 'pure' })
  assert.equal(service.journeyModes.get(sessionId), 'pure', '失败路径不得残留新偏好')

  // 正常同模式保存仍可编辑初始设定；模式与规则哈希保持不变。
  service.journeyWorkspaceForSession = async () => ({ workspace: { id: 'ws-idem', sessionIds: [sessionId] } })
  service.storyEditPolicy = async () => ({ editable: true, state: 'bound-empty' })
  service.pinStoryTitle = () => {}
  const edited = await service.saveJourneyDraft(sessionId, {
    mode: 'formal', title: '同模式编辑后的标题', prologue: '新背景', opening: { continuation: '新开场', files: [], sections: { opening: '新开场' } },
  })
  assert.equal(edited.storyId, story.id)
  assert.equal(edited.mode, 'formal')
  const after = service.storyMeta(story.id)
  assert.equal(after.mode, 'formal')
  assert.equal(after.title, '同模式编辑后的标题')
  assert.equal(after.ruleHash, viaUpdate.story.ruleHash)
  assert.equal(after.ruleHashVersion, viaUpdate.story.ruleHashVersion)
  assert.equal(readFileSync(join(service.storyDir(story.id), 'prologue.md'), 'utf8'), '新背景')
  assert.equal(service.listBindings().find(item => item.sessionId === sessionId)?.storyId, story.id)
})

test('MODE-03 pre-creation mode choice drives old /journey/start and native first-turn paths', async t => {
  const { service } = await makeService(t)
  const sessionId = 'session-native-mode'
  service.journeyWorkspaceForSession = async () => ({ workspace: { id: 'ws-native', sessionIds: [sessionId] } })
  service.journeyWorkspace = () => ({ id: 'ws-native', sessionIds: [] })
  service.pinStoryTitle = () => {}

  // 创建前偏好：可自由切换；尚未创建故事。
  const first = await service.setJourneyMode(sessionId, 'pure')
  assert.deepEqual(first, { mode: 'pure', storyId: null, changed: true })
  const again = await service.setJourneyMode(sessionId, 'pure')
  assert.equal(again.changed, false)
  assert.equal(again.storyId, null)

  // 旧 /journey/start：准备阶段按请求 mode 创建故事，之后绑定。
  // 旧开局由既有会话发起；这里替换原生会话创建以便确定性测试（不触碰宿主）。
  const preparedSession = 'session-old-start'
  service.journeyWorkspaceForSession = async () => ({ workspace: { id: 'ws-native', sessionIds: [preparedSession, 'session-native-first'] } })
  service.ensureStorySession = async (storyId, { sessionId: sid }) => {
    await seedBinding(service, sid, storyId)
    return service.getBinding(sid)
  }
  const prepared = await service.prepareJourney({
    requestId: randomUUID(), workspaceId: 'ws-native', sessionId: preparedSession, mode: 'pure', title: '旧开局',
    prologue: '旧开局背景', opening: { continuation: '旧开局开场', files: [], sections: { opening: '旧开局开场' } },
  })
  assert.equal(prepared.storyId.startsWith('story-journey-'), true)
  assert.equal(service.storyMeta(prepared.storyId).mode, 'pure')
  assert.equal(service.storyMeta(prepared.storyId).journeyLaunch !== undefined, true)
  assert.equal(service.getBinding(preparedSession)?.storyId, prepared.storyId)

  // 原生首条消息：创建前偏好 pure 必须创建 Pure 故事并绑定当前原生会话。
  await service.setJourneyMode('session-native-first', 'pure')
  const binding = await service.startNativeJourneyTask({ id: 'session-native-first' }, '原生第一条消息')
  assert.equal(binding?.sessionId, 'session-native-first')
  assert.equal(service.storyMeta(service.getBinding('session-native-first').storyId).mode, 'pure')
})

test('MODE-04 saved-setting launch keeps the created mode and does not reset it', async t => {
  const { service } = await makeService(t)
  const story = await create(service, 'pure', { prologue: '保存的背景' })
  const sessionId = await bind(service, 'session-launch', story.id)
  service.journeyWorkspaceForSession = async () => ({ workspace: { id: 'ws-launch', sessionIds: [sessionId] } })
  service.storyEditPolicy = async () => ({ editable: true, state: 'bound-empty' })
  service.storyMaterials = () => ({ continuation: '保存的开场', rawPrompt: '', files: [], attachments: [], sections: {} })
  service.pinStoryTitle = () => {}
  const resumed = []
  service.resumeJourney = async (storyId, workspaceId, sid) => { resumed.push({ storyId, workspaceId, sid }); return { storyId, sessionId: sid } }

  const launched = await service.launchBoundJourney(sessionId)
  assert.equal(launched.storyId, story.id)
  assert.equal(resumed.length, 1)
  const after = service.storyMeta(story.id)
  assert.equal(after.mode, 'pure')
  assert.ok(after.journeyLaunch)
  assert.equal(after.ruleHash, service.getStory(story.id).story.ruleHash)
})

test('MODE-05 old M3-A native fork inherits Formal/Pure and never adds Formal bindings to Pure', async t => {
  const { service } = await makeService(t)
  const formal = await create(service, 'formal')
  const pure = await create(service, 'pure')
  const makeChild = (parent, suffix) => service.createNativeForkStory({
    intentId: 'intent-' + suffix, parentStoryId: parent.id,
    parentSessionId: 'parent-' + suffix, childSessionId: 'child-' + suffix, ledgerWatermarkAtFork: 0,
  })

  const formalChild = await makeChild(formal, 'formal')
  const formalMeta = service.storyMeta(formalChild)
  assert.equal(formalMeta.mode, 'formal')
  assert.equal(formalMeta.ruleHash, sha(service.rulesForMode('formal')))
  assert.equal(formalMeta.viewpointCardId, 'a')

  const pureChild = await makeChild(pure, 'pure')
  const pureMeta = service.storyMeta(pureChild)
  assert.equal(pureMeta.mode, 'pure')
  assert.equal(pureMeta.ruleHash, sha(service.rulesForMode('pure')))
  assert.equal(pureMeta.viewpointCardId, null, 'Pure 子故事不得继承或兜底生成 Formal 视角')
  assert.equal(pureMeta.playerCardId, null, 'Pure 子故事不得继承 Formal 玩家绑定')
})

test('MODE-06 same-instant branch keeps both modes and Pure bindings stay empty', async t => {
  const { service } = await makeService(t)
  const formal = await create(service, 'formal')
  const pure = await create(service, 'pure')
  service.assertBranchable = async () => []
  service.rebuildStoryKnowledge = () => {}

  const formalBranch = (await service.branchStory(formal.id, { title: 'Formal 分支' })).story
  assert.equal(formalBranch.mode, 'formal')
  assert.equal(formalBranch.ruleHash, sha(service.rulesForMode('formal')))
  assert.equal(formalBranch.viewpointCardId, 'a')

  const pureBranch = (await service.branchStory(pure.id, { title: 'Pure 分支' })).story
  assert.equal(pureBranch.mode, 'pure')
  assert.equal(pureBranch.ruleHash, sha(service.rulesForMode('pure')))
  assert.equal(pureBranch.viewpointCardId, null)
  assert.equal(pureBranch.playerCardId, null)
})

test('MODE-07 archive/restore, restart and rule upgrade preserve the original mode', async t => {
  const { service, ctx, dataDir } = await makeService(t)
  const pure = await create(service, 'pure')
  const formal = await create(service, 'formal')

  await service.archiveStory(pure.id, pure.title)
  assert.equal(service.storyMeta(pure.id), null)
  await service.restoreArchivedStory(pure.id)
  assert.equal(service.storyMeta(pure.id).mode, 'pure')
  assert.equal(service.storyMeta(formal.id).mode, 'formal')

  // 重启：同一数据目录重新装载服务，不改写故事模式。
  const restarted = new RoleplayLabService(new Context(), { dataDir, ruleIntegrity: 'production-r3' }, () => ({ active: [] }))
  await restarted.start()
  assert.equal(restarted.storyMeta(pure.id).mode, 'pure')
  assert.equal(restarted.storyMeta(formal.id).mode, 'formal')
  assert.equal(restarted.getStory(pure.id).story.mode, 'pure')
  assert.equal(restarted.getStory(formal.id).story.mode, 'formal')

  // 规则升级仅更新规则基线：模式与身份字段不变，规则哈希按各自模式重算。
  const fromPack = { id: 'old-rule-pack', version: '0.0.0', manifestSha256: 'old' }
  const toPack = { id: service.rulePack.id, version: service.rulePack.version, manifestSha256: service.rulePack.manifestSha256 ?? 'current' }
  service.rebaselineStoriesAfterRuleUpgrade(fromPack, toPack)
  for (const [story, mode] of [[pure, 'pure'], [formal, 'formal']]) {
    const after = service.storyMeta(story.id)
    assert.equal(after.mode, mode)
    assert.equal(after.id, story.id)
    assert.equal(after.ruleHash, sha(service.rulesForMode(mode)))
    assert.equal(after.ruleHashVersion, service.getStory(story.id).story.ruleHashVersion)
  }
  assert.equal(ctx.get('sessions'), undefined)
})

test('MODE-08 HTTP endpoints return 409 for cross-mode and 200 idempotently for same-mode', async t => {
  const { service } = await makeService(t)
  const story = await create(service, 'formal')
  const sessionId = await bind(service, 'session-route', story.id)
  const call = routeHarness(service)
  const before = storyDigest(service, story.id)

  // PUT /stories/:id/mode：跨模式 409，带结构化字段；同模式 200 changed=false。
  const crossPut = await call({ method: 'PUT', path: `/stories/${story.id}/mode`, body: { mode: 'pure' } })
  assert.equal(crossPut.status, 409)
  assert.equal(crossPut.body.code, 'E_STORY_MODE_LOCKED')
  assert.equal(crossPut.body.storyId, story.id)
  assert.equal(crossPut.body.currentMode, 'formal')
  assert.equal(crossPut.body.requestedMode, 'pure')
  const samePut = await call({ method: 'PUT', path: `/stories/${story.id}/mode`, body: { mode: 'formal' } })
  assert.equal(samePut.status, 200)
  assert.equal(samePut.body.changed, false)
  assert.equal(samePut.body.story.mode, 'formal')

  // POST /journey/mode：已创建故事跨模式 409，同模式幂等。
  const crossJourney = await call({ method: 'POST', path: '/journey/mode', body: { sessionId, mode: 'pure' } })
  assert.equal(crossJourney.status, 409)
  assert.equal(crossJourney.body.code, 'E_STORY_MODE_LOCKED')
  const sameJourney = await call({ method: 'POST', path: '/journey/mode', body: { sessionId, mode: 'formal' } })
  assert.equal(sameJourney.status, 200)
  assert.deepEqual(sameJourney.body, { mode: 'formal', storyId: story.id, changed: false })

  // POST /journey/session：已创建故事显式换模式 409；整个请求无部分写入。
  const crossSession = await call({ method: 'POST', path: '/journey/session', body: {
    sessionId, mode: 'pure', prologue: '新背景', opening: { continuation: '新开场', sections: { opening: '新开场' } },
  } })
  assert.equal(crossSession.status, 409)
  assert.equal(crossSession.body.code, 'E_STORY_MODE_LOCKED')
  assert.equal(storyDigest(service, story.id), before)
  assert.equal(service.storyMeta(story.id).mode, 'formal')
  assert.equal(snapshotCount(service, story.id), 0)
})

test('MODE-09 created stories expose only read-only mode UI; pre-creation dock keeps the selector', () => {
  const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  // 不再存在旧的模式修改事件/状态；已创建故事的 dock 与工作台仅只读展示。
  assert.equal(/switchMode|setSwitchingMode|switchingMode/.test(client), false, '模式修改事件与 switchingMode 状态必须移除')
  assert.match(client, /data-sekai-mode-readonly/u)
  assert.match(client, /创建后不可修改/u)
  assert.match(client, /modeLocked/u)
  assert.match(client, /if \(!draft \|\| draft\.storyId \|\| modeBusy/u)
  // 创建前仍保留 Formal / Pure 两个可点击选择（读取 StorySetupDock 中的选择项文案）。
  assert.equal(client.includes("['formal', '正式', '作者可以作为角色参与；仅在创建故事前选择，创建后不可修改']"), true)
  assert.equal(client.includes("['pure', '纯粹', '固定第三人称多人物叙事；仅在创建故事前选择，创建后不可修改']"), true)
  assert.equal(client.includes('data-sekai-mode-readonly'), true)
  // 已创建故事的故事信息与编辑设定都只读展示运行模式，且与创建前入口使用同一套 Formal / Pure 文案。
  assert.equal(client.includes("saved.mode === 'pure' ? '纯粹（Pure）' : '正式（Formal）'"), true)
  assert.equal(client.includes("storyDetail.story.mode === 'pure' ? '纯粹（Pure）' : '正式（Formal）'"), true)
})
