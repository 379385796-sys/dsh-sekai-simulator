/**
 * v1.0.2 Stage 6 收尾：AsyncLocalStorage / 并发锁定向回归。
 * 验证 prepareJourney 的故事锁 → 绑定锁覆盖“创建 → 绑定”全过程；
 * 并发 saveJourneyDraft / setJourneyMode 不会留下孤儿故事或改写创建前偏好。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { RoleplayLabService } from '../index.js'
import { seedBinding } from './fixtures/seed-binding.mjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function makeService(t) {
  const root = mkdtempSync(join(tmpdir(), 'sekai-v102-lock-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dataDir = join(root, 'roleplay-lab')
  mkdirSync(join(dataDir, 'cards'), { recursive: true })
  writeFileSync(join(dataDir, 'cards', 'a.md'), '# 角色卡：甲\n\n## 目标\n- 守住店门。\n', 'utf8')
  const service = new RoleplayLabService(new Context(), { dataDir, ruleIntegrity: 'production-r3' }, () => ({ active: [] }))
  await service.start()
  service.deployDefaultRules()
  return { service, dataDir }
}

function pauseFirstCreate(service) {
  const realCreate = service.createStory.bind(service)
  let created
  let release
  let calls = 0
  const createdSignal = new Promise(resolve => { created = resolve })
  const releaseSignal = new Promise(resolve => { release = resolve })
  service.createStory = async (...args) => {
    calls += 1
    const result = await realCreate(...args)
    if (calls === 1) {
      created()
      await releaseSignal
    }
    return result
  }
  return { createdSignal, release: () => release(), calls: () => calls }
}

function installWorkspaceStubs(service, sessionId) {
  service.journeyWorkspaceForSession = async () => ({ workspace: { id: 'ws-lock', sessionIds: [sessionId] } })
  service.ensureStorySession = async (storyId, { sessionId: sid }) => {
    await seedBinding(service, sid, storyId)
    return service.getBinding(sid)
  }
}

const opening = text => ({ continuation: text, files: [], sections: { opening: text }, settings: {}, attachments: [] })

test('V102-LOCK-01 prepareJourney 与并发 saveJourneyDraft 共享绑定锁：只有一个故事创建并绑定，无孤儿', async t => {
  const { service } = await makeService(t)
  const sessionId = 'session-lock-save'
  installWorkspaceStubs(service, sessionId)
  const gate = pauseFirstCreate(service)

  const savePromise = service.saveJourneyDraft(sessionId, {
    mode: 'formal', title: '并发保存', prologue: '', opening: opening('保存开场'),
  })
  await gate.createdSignal

  const requestId = randomUUID()
  const preparePromise = service.prepareJourney({
    requestId, workspaceId: 'ws-lock', sessionId, mode: 'pure', title: '并发旧开局', prologue: '', opening: opening('旧开局'),
  })
  await sleep(30)
  assert.equal(gate.calls(), 1, 'prepareJourney 不得在绑定锁被占用时先行创建第二个故事')
  gate.release()

  const saved = await savePromise
  assert.equal(saved.storyId, service.getBinding(sessionId)?.storyId)
  await assert.rejects(preparePromise, /宿主会话已经绑定其他故事/)
  assert.equal(gate.calls(), 1, '拒绝发生在创建故事之前，不留下孤儿故事')
  assert.equal(service.listStories().length, 1)
  assert.equal(service.listStories()[0].id, saved.storyId)
})

test('V102-LOCK-02 prepareJourney 创建→绑定期间 setJourneyMode 不得改写创建前偏好或成功切换', async t => {
  const { service } = await makeService(t)
  const sessionId = 'session-lock-mode'
  installWorkspaceStubs(service, sessionId)
  const gate = pauseFirstCreate(service)

  const requestId = randomUUID()
  const preparePromise = service.prepareJourney({
    requestId, workspaceId: 'ws-lock', sessionId, mode: 'formal', title: '锁模式开局', prologue: '', opening: opening('开局文本'),
  })
  await gate.createdSignal
  let modeDone = false
  const modePromise = service.setJourneyMode(sessionId, 'pure')
    .then(value => ({ ok: true, value }), error => ({ ok: false, error }))
    .finally(() => { modeDone = true })
  await sleep(30)
  assert.equal(modeDone, false, 'setJourneyMode 必须等待 prepareJourney 完成创建与绑定')
  gate.release()

  const prepared = await preparePromise
  const modeResult = await modePromise
  assert.equal(modeResult.ok, false)
  assert.equal(modeResult.error?.code, 'E_STORY_MODE_LOCKED')
  const binding = service.getBinding(sessionId)
  assert.equal(binding.storyId, prepared.storyId)
  assert.equal(service.storyMeta(prepared.storyId).mode, 'formal')
  assert.equal(service.journeyModes.get(sessionId), undefined, '失败路径不得残留创建前偏好')
})
