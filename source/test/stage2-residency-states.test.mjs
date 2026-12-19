import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context, Service } from '@deepseek-ai/cordis'
import { RoleplayLabService } from '../index.js'
import { normalizeOpening } from '../opening-materials.js'
import { RESIDENCY } from '../stage2/residency.js'

const parse = input => input
const CARDS = [
  { id: 'reina', name: '高坂丽奈', goal: '确认自己真正想走的路。' },
  { id: 'mayu', name: '真由', goal: '今天在家好好休息，晚上和作者见面。' },
  { id: 'kumiko', name: '黄前久美子', goal: '把社团事务处理妥当。' },
]
const evidence = (kind, ref, sourceSeq) => [{ kind, ref, sourceSeq }]

async function makeService() {
  const ctx = new Context()
  class Sessions extends Service {
    constructor(c) { super(c, 'sessions') }
    get() { return undefined }
    list() { return [] }
  }
  new Sessions(ctx)
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-stage2-residency-states-'))
  const service = new RoleplayLabService(ctx, { dataDir, contextLifecycle: true }, () => ({ active: [] }))
  service.sessionPreset = () => ({ available: true, preset: 'roleplay-lab' })
  await service.start()
  mkdirSync(join(dataDir, 'cards'), { recursive: true })
  for (const card of CARDS) {
    writeFileSync(join(dataDir, 'cards', `${card.id}.md`), `# 角色卡：${card.name}\n\n## 性格\n- 有自己的判断与生活节奏。\n\n## 目标\n- ${card.goal}\n`, 'utf8')
  }
  service.reloadCards()
  const story = await service.createStory({
    title: '四态驻留回归',
    mode: 'formal',
    cardIds: CARDS.map(card => card.id),
    viewpointCardId: 'reina',
    stage2: { enabled: true },
  })
  const storyId = story.story?.id ?? story.id
  return { service, storyId }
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

const current = (service, storyId) => service.getStory(storyId).story
const partsOf = (service, storyId) => service.promptPartsForStory(storyId, { query: '' })

test('T1 短期日常离场：真由在家休息保持 active-offstage，晚上回家恢复 present，不生成长期离场锚点', async () => {
  const { service, storyId } = await makeService()
  await service.updateScene(storyId, {
    time: '上午', location: '学校',
    presence: { status: 'listed', names: ['高坂丽奈', '真由'] },
  })
  assert.equal(current(service, storyId).stage2.residency.characters.mayu.status, 'present')

  // 作者去学校；真由当天放假在家。场景只确认作者在学校，不能把真由解释为长期离场。
  await service.updateScene(storyId, {
    time: '上午', location: '学校',
    presence: { status: 'listed', names: ['高坂丽奈'] },
  })
  let story = current(service, storyId)
  assert.equal(story.stage2.residency.characters.mayu.status, 'active-offstage')
  let parts = partsOf(service, storyId)
  assert.match(parts.stage2FullCards, /高坂丽奈/)
  assert.doesNotMatch(parts.stage2FullCards, /真由/)
  assert.match(parts.stage2MiniCards, /真由/)
  assert.doesNotMatch(parts.stage2Anchors, /真由/)
  assert.equal(existsSync(join(service.storyDir(storyId), 'character-state.json')), false)

  // 晚上作者回家：真由不是被系统按计时器恢复，而是作者确认她重新在场。
  await service.updateScene(storyId, {
    time: '晚上', location: '家中',
    presence: { status: 'listed', names: ['高坂丽奈', '真由'] },
  })
  story = current(service, storyId)
  assert.equal(story.stage2.residency.characters.mayu.status, 'present')
  parts = partsOf(service, storyId)
  assert.match(parts.stage2FullCards, /真由/)
  assert.doesNotMatch(parts.stage2MiniCards, /真由/)
})

test('T2 短期出差：距离变远不改变 active-offstage，明确近期互动安排仍保留运行时小卡', async () => {
  const { service, storyId } = await makeService()
  await service.updateScene(storyId, {
    time: '周一', location: '教室',
    presence: { status: 'listed', names: ['高坂丽奈'] },
  })

  // 真由去大阪出差三天，周五回来；空间距离不是长期离场证据，活动安排才是。
  await service.updateResidency(storyId, 'mayu', {
    to: RESIDENCY.ACTIVE_OFFSTAGE,
    sourceSeq: 12,
    reason: '真由去大阪短期出差，周五回来；仍属于当前活动范围，有明确近期互动安排',
    evidence: evidence('schedule', 'author:mayu-osaka-trip', 12),
  })
  assert.equal(current(service, storyId).stage2.residency.characters.mayu.status, 'active-offstage')
  let parts = partsOf(service, storyId)
  assert.match(parts.stage2MiniCards, /真由/)
  assert.doesNotMatch(parts.stage2Anchors, /真由/)
  assert.doesNotMatch(parts.stage2FullCards, /真由/)

  // 场景中只列出作者本人，也不应把仍在活动范围的短期出差者降级。
  await service.updateScene(storyId, { presence: { status: 'listed', names: ['高坂丽奈'] } })
  assert.equal(current(service, storyId).stage2.residency.characters.mayu.status, 'active-offstage')
  parts = partsOf(service, storyId)
  assert.match(parts.stage2MiniCards, /真由/)

  await service.updateScene(storyId, { presence: { status: 'listed', names: ['高坂丽奈', '真由'] } })
  assert.equal(current(service, storyId).stage2.residency.characters.mayu.status, 'present')
  assert.match(partsOf(service, storyId).stage2FullCards, /真由/)
})

test('T3 长期迁居：完整卡退出持续驻留、不生成动态小卡、保留状态档案与轻量锚点，前台可 character_consider', async () => {
  const { service, storyId } = await makeService()
  await service.updateScene(storyId, {
    time: '周一', location: '教室',
    presence: { status: 'listed', names: ['高坂丽奈'] },
  })
  await service.updateResidency(storyId, 'mayu', {
    to: RESIDENCY.LONG_TERM_ABSENT,
    sourceSeq: 20,
    reason: '作者确认真由已搬到国外长期生活，脱离当前近期活动范围',
    evidence: evidence('long-term-move', 'author:mayu-moved-abroad', 20),
  })
  let parts = partsOf(service, storyId)
  assert.equal(current(service, storyId).stage2.residency.characters.mayu.status, 'long-term-absent')
  assert.doesNotMatch(parts.stage2FullCards, /真由/)
  assert.doesNotMatch(parts.stage2MiniCards, /真由/)
  assert.match(parts.stage2Anchors, /真由/)
  assert.doesNotMatch(parts.stage2MiniCards, /高坂丽奈.*真由/s)
  assert.equal(existsSync(join(service.storyDir(storyId), 'character-state.json')), false)

  let seenRequest = null
  service.considerationCall = async request => {
    seenRequest = request
    return {
      ok: true,
      text: JSON.stringify({
        characterId: 'mayu', decision: 'consider',
        summary: '想确认作者是否还愿意保持联系',
        evidenceRefs: [], subjectiveClaims: [],
      }),
      provider: 'fake-provider', model: 'fake-model', finish: 'stop',
      usage: { inputTokens: 20, outputTokens: 10 }, aborted: false, durationMs: 1,
    }
  }
  const result = await service.considerCharacter(storyId, {
    characterId: 'mayu',
    situation: '真由已长期在国外生活，当前没有直接通讯。',
    question: '她是否会主动联系作者？',
  })
  assert.equal(result.ok, true)
  assert.equal(result.candidate.decision, 'consider')
  assert.equal(result.candidate.meta.committed, false)
  assert.ok(seenRequest?.system.includes('真由') || seenRequest?.user.includes('真由'))
  // 不要求、也不生成运行时小卡或后台任务。
  assert.equal(existsSync(join(service.storyDir(storyId), 'character-state.json')), false)
  assert.equal(existsSync(join(service.storyDir(storyId), 'jcards')), false)
})

test('T4 未知状态保护：未列出名单不降级；此前在场者仍保持 present 与完整卡，明确无人也只降为 active-offstage', async () => {
  const { service, storyId } = await makeService()
  await service.updateScene(storyId, {
    time: '放学后', location: '教室',
    presence: { status: 'listed', names: ['高坂丽奈', '真由'] },
  })
  const before = structuredClone(current(service, storyId).stage2.residency)

  // 已确认场景记录，但没有列出在场名单：不表示无人，也不改变任何人的有效驻留。
  await service.updateScene(storyId, { presence: { status: 'unlisted' } })
  assert.deepEqual(current(service, storyId).stage2.residency, before)
  let parts = partsOf(service, storyId)
  assert.match(parts.stage2FullCards, /高坂丽奈/)
  assert.match(parts.stage2FullCards, /真由/)
  assert.doesNotMatch(parts.stage2MiniCards, /真由/)

  // 尚未确认（unconfirmed）：仍不改变。
  await service.updateScene(storyId, { presence: { status: 'unconfirmed' } })
  assert.deepEqual(current(service, storyId).stage2.residency, before)
  assert.match(partsOf(service, storyId).stage2FullCards, /真由/)

  // 明确现场无人：只进入 active-offstage，不是 long-term-absent，也不删除档案。
  await service.updateScene(storyId, { presence: { status: 'none' } })
  const afterNone = current(service, storyId).stage2.residency
  assert.equal(afterNone.characters.mayu.status, 'active-offstage')
  assert.equal(afterNone.characters.reina.status, 'active-offstage')
  parts = partsOf(service, storyId)
  assert.doesNotMatch(parts.stage2FullCards, /真由/)
  assert.match(parts.stage2MiniCards, /真由/)
  assert.doesNotMatch(parts.stage2Anchors, /真由/)
})

test('T5 重新参与：长期离场先由近期活动安排回到 active-offstage，再由确认回场恢复 present 与完整卡', async () => {
  const { service, storyId } = await makeService()
  await service.updateScene(storyId, {
    time: '周一', location: '教室',
    presence: { status: 'listed', names: ['高坂丽奈', '真由'] },
  })
  await service.updateScene(storyId, {
    time: '周一', location: '教室',
    presence: { status: 'listed', names: ['高坂丽奈'] },
  })
  await service.updateResidency(storyId, 'mayu', {
    to: RESIDENCY.LONG_TERM_ABSENT,
    sourceSeq: 30,
    reason: '作者确认真由长期搬到国外',
    evidence: evidence('long-term-move', 'author:mayu-long-term', 30),
  })
  assert.equal(current(service, storyId).stage2.residency.characters.mayu.status, 'long-term-absent')

  await service.updateResidency(storyId, 'mayu', {
    to: RESIDENCY.ACTIVE_OFFSTAGE,
    sourceSeq: 31,
    reason: '作者确认真由下周回国参加活动，属于当前近期活动安排',
    evidence: evidence('return-to-activity', 'author:mayu-return-plan', 31),
  })
  let story = current(service, storyId)
  assert.equal(story.stage2.residency.characters.mayu.status, 'active-offstage')
  let parts = partsOf(service, storyId)
  assert.doesNotMatch(parts.stage2FullCards, /真由/)
  assert.match(parts.stage2MiniCards, /真由/)
  assert.doesNotMatch(parts.stage2Anchors, /真由/)

  await service.updateScene(storyId, {
    presence: { status: 'listed', names: ['高坂丽奈', '真由'] },
  })
  story = current(service, storyId)
  assert.equal(story.stage2.residency.characters.mayu.status, 'present')
  parts = partsOf(service, storyId)
  assert.match(parts.stage2FullCards, /真由/)
  assert.doesNotMatch(parts.stage2MiniCards, /真由/)
  assert.match(story.stage2.residency.transitions.at(-1).from, /active-offstage|long-term-absent/)
})
