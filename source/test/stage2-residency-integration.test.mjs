import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context, Service } from '@deepseek-ai/cordis'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { RoleplayLabService } from '../index.js'
import { seedBinding } from './fixtures/seed-binding.mjs'
import { normalizeOpening } from '../opening-materials.js'
import { RESIDENCY } from '../stage2/residency.js'

const parse = input => input
const CARDS = [
  { id: 'reina', name: '高坂丽奈', goal: '确认自己真正想走的路。' },
  { id: 'mayu', name: '真由', goal: '今天在家好好休息，晚上和作者见面。' },
  { id: 'kumiko', name: '黄前久美子', goal: '把社团事务处理妥当。' },
]

async function makeService() {
  const ctx = new Context()
  class Sessions extends Service {
    constructor(c) { super(c, 'sessions') }
    get() { return undefined }
    list() { return [] }
  }
  new Sessions(ctx)
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-stage2-residency-'))
  const service = new RoleplayLabService(ctx, { dataDir, contextLifecycle: true }, () => ({ active: [] }))
  service.sessionPreset = () => ({ available: true, preset: 'roleplay-lab' })
  await service.start()
  mkdirSync(join(dataDir, 'cards'), { recursive: true })
  for (const card of CARDS) {
    writeFileSync(join(dataDir, 'cards', `${card.id}.md`), `# 角色卡：${card.name}\n\n## 目标\n- ${card.goal}\n`, 'utf8')
  }
  service.reloadCards()
  return { service, dataDir }
}

function opening() {
  return normalizeOpening({
    continuation: '', files: [], rawPrompt: '', attachments: [], viewpoint: '',
    sections: {
      background: '北宇治高中',
      opening: '放学后的教室。',
      placeTime: '五月某日放学后｜北宇治高中教室',
    },
    settings: { timeText: '五月某日放学后｜北宇治高中教室' },
  }, 'formal', parse)
}

const evidence = (kind, ref, sourceSeq) => [{ kind, ref, sourceSeq }]

test('Stage 2 场景更新驱动 present/active-offstage，驻留档案随 story 持久化且只装配对应资料', async () => {
  const { service } = await makeService()
  const created = await service.createStory({
    title: '驻留集成', mode: 'formal',
    cardIds: CARDS.map(card => card.id), viewpointCardId: 'reina',
    stage2: { enabled: true },
  })
  const storyId = created.story?.id ?? created.id
  await service.updateScene(storyId, {
    time: '放学后', location: '教室',
    presence: { status: 'listed', names: ['高坂丽奈', '真由'] },
  })
  const current = () => service.getStory(storyId).story
  let story = current()
  assert.equal(story.stage2.residency.characters.reina.status, 'present')
  assert.equal(story.stage2.residency.characters.mayu.status, 'present')
  assert.equal(story.stage2.residency.characters.kumiko, undefined)

  let parts = service.promptPartsForStory(storyId, { query: '' })
  assert.match(parts.stage2FullCards, /高坂丽奈/)
  assert.match(parts.stage2FullCards, /真由/)
  assert.doesNotMatch(parts.stage2FullCards, /黄前久美子/)
  assert.equal(parts.stage2MiniCards, '')
  assert.match(parts.stage2Anchors, /黄前久美子/)

  // 真由离开教室但只是在家休息：自动进入 active-offstage，绝不成为 long-term-absent。
  await service.updateScene(storyId, {
    presence: { status: 'listed', names: ['高坂丽奈'] },
  })
  story = current()
  assert.equal(story.stage2.residency.characters.mayu.status, 'active-offstage')
  parts = service.promptPartsForStory(storyId, { query: '' })
  assert.doesNotMatch(parts.stage2FullCards, /真由/)
  assert.match(parts.stage2MiniCards, /运行时小卡/)
  assert.match(parts.stage2MiniCards, /真由/)
  assert.match(parts.stage2FullCards, /高坂丽奈/)

  // 未列出/未确认名单不能自动降级或清空状态。
  const beforeUnknown = current().stage2.residency
  await service.updateScene(storyId, {
    presence: { status: 'unlisted' },
  })
  assert.deepEqual(current().stage2.residency, beforeUnknown)

  // 作者显式长期离场：只保留锚点与状态档案，不生成小卡或完整卡。
  await service.updateResidency(storyId, 'mayu', {
    to: RESIDENCY.LONG_TERM_ABSENT,
    sourceSeq: 9,
    reason: '作者确认长期迁居国外',
    evidence: evidence('long-term-move', 'author:mayu-move', 9),
  })
  parts = service.promptPartsForStory(storyId, { query: '' })
  assert.doesNotMatch(parts.stage2FullCards, /真由/)
  assert.doesNotMatch(parts.stage2MiniCards, /真由/)
  assert.match(parts.stage2Anchors, /真由/)
  assert.equal(current().stage2.residency.characters.mayu.status, 'long-term-absent')

  // 新的长期离场声明不能越权把 unknown 直接变成 present；更新/返回必须带证据。
  await assert.rejects(
    () => service.updateResidency(storyId, 'kumiko', {
      to: RESIDENCY.PRESENT, sourceSeq: 10,
      evidence: evidence('long-term-move', 'author:bad', 10),
    }),
    /证据不支持/,
  )

  // 重新参与安排：先回到 active-offstage，再由已确认的场景返回 present。
  await service.updateResidency(storyId, 'mayu', {
    to: RESIDENCY.ACTIVE_OFFSTAGE,
    sourceSeq: 11,
    reason: '作者确认她即将回学校参加近期活动',
    evidence: evidence('return-to-activity', 'author:mayu-return-plan', 11),
  })
  parts = service.promptPartsForStory(storyId, { query: '' })
  assert.match(parts.stage2MiniCards, /真由/)
  assert.doesNotMatch(parts.stage2FullCards, /真由/)

  await service.updateScene(storyId, {
    presence: { status: 'listed', names: ['高坂丽奈', '真由'] },
  })
  story = current()
  assert.equal(story.stage2.residency.characters.mayu.status, 'present')
  parts = service.promptPartsForStory(storyId, { query: '' })
  assert.match(parts.stage2FullCards, /真由/)
  assert.doesNotMatch(parts.stage2MiniCards, /真由/)
})

test('character_consider 只返回候选，不写状态/世界线，并拒绝作者控制角色', async () => {
  const { service, dataDir } = await makeService()
  const created = await service.createStory({
    title: '考量集成', mode: 'formal',
    cardIds: CARDS.map(card => card.id), viewpointCardId: 'reina',
    stage2: { enabled: true },
  })
  const storyId = created.story?.id ?? created.id
  await service.updateScene(storyId, {
    time: '放学后', location: '教室',
    presence: { status: 'listed', names: ['高坂丽奈', '真由'] },
  })
  const beforeStory = JSON.stringify(service.getStory(storyId))
  const beforeLedger = existsSync(join(dataDir, 'stories', storyId, 'ledger.json'))
    ? (await import('node:fs')).readFileSync(join(dataDir, 'stories', storyId, 'ledger.json'), 'utf8')
    : null
  let seenRequest = null
  service.considerationCall = async (request, config) => {
    seenRequest = request
    return {
      ok: true,
      text: JSON.stringify({
        characterId: 'kumiko', decision: 'consider',
        summary: '想确认社团事务是否需要联系作者',
        evidenceRefs: [], subjectiveClaims: [],
      }),
      provider: 'fake-provider', model: 'fake-model', finish: 'stop',
      usage: { inputTokens: 12, outputTokens: 8 }, aborted: false, durationMs: 1,
    }
  }
  const result = await service.considerCharacter(storyId, {
    characterId: 'kumiko', situation: '放学后的教室', question: '是否联系作者？',
  })
  assert.equal(result.ok, true)
  assert.equal(result.considered, true)
  assert.equal(result.consideredAction, true)
  assert.equal(result.candidate.decision, 'consider')
  assert.equal(result.candidate.meta.committed, false)
  assert.equal(result.candidate.meta.worldFact, false)
  assert.equal(result.candidate.meta.authority, 'candidate-only-requires-foreground-commit')
  assert.equal(result.model.provider, 'fake-provider')
  assert.ok(seenRequest?.system && seenRequest?.user)
  assert.equal(JSON.stringify(service.getStory(storyId)), beforeStory)
  assert.equal(existsSync(join(dataDir, 'stories', storyId, 'character-state.json')), false)
  if (beforeLedger !== null) {
    assert.equal((await import('node:fs')).readFileSync(join(dataDir, 'stories', storyId, 'ledger.json'), 'utf8'), beforeLedger)
  }

  let called = false
  service.considerationCall = async () => { called = true; return { ok: true, text: '{}' } }
  await assert.rejects(
    () => service.considerCharacter(storyId, { characterId: 'reina' }),
    /作者控制角色/,
  )
  assert.equal(called, false)
})

test('M2：Stage 2 开启但 contextLifecycle 关闭时，完整卡与身体卡回退到 system 前缀而非双重丢失', async () => {
  const { service } = await makeService()
  const created = await service.createStory({
    title: 'M2 回退', mode: 'formal',
    cardIds: CARDS.map(card => card.id), viewpointCardId: 'reina',
    stage2: { enabled: true },
  })
  const storyId = created.story?.id ?? created.id
  const bodyPath = join(tmpdir(), `m2-body-${Date.now()}.txt`)
  writeFileSync(bodyPath, '黑色长发，白色衬衫与深色裙装。', 'utf8')
  await service.updateBodyCard(storyId, 'reina', { path: bodyPath })
  await service.updateScene(storyId, {
    time: '放学后', location: '教室',
    presence: { status: 'listed', names: ['高坂丽奈'] },
  })
  await seedBinding(service, 's-stage2-m2', storyId)
  const original = service.contextLifecycleEnabled
  service.contextLifecycleEnabled = () => false
  const ctx = new Context()
  ctx.roleplayLab = service
  try {
    ctx.systemPrompt = new SystemPrompt(ctx, SystemPrompt.Config({}))
    const { apply: applyAgent } = await import('../agent.js')
    applyAgent(ctx)
    const assembly = await ctx.systemPrompt.assemble({ agent: { id: 's-stage2-m2', session: null } })
    const cards = assembly.sections.find(section => section.name === 'roleplay-lab:cards')
    assert.ok(cards, '回退时必须注册 roleplay-lab:cards 段')
    assert.match(cards.text, /高坂丽奈/)
    assert.match(cards.text, /目标/)
    const body = assembly.sections.find(section => section.name === 'roleplay-lab:body-cards')
    assert.ok(body, '回退时必须注册 roleplay-lab:body-cards 段')
    assert.match(body.text, /黑色长发/)
    // 生命周期关闭时走旧上下文段；system 前缀是唯一卡载体，不能两边都空。
    assert.equal(assembly.contexts.some(section => section.name === 'roleplay-lab:scene'), true)
  } finally {
    service.contextLifecycleEnabled = original
    await ctx.fiber.dispose()
  }
})
