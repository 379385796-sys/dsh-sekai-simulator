import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context, Service } from '@deepseek-ai/cordis'
import { RoleplayLabService } from '../index.js'
import { loadCharacterState } from '../stage2/character-state.js'
import { RESIDENCY } from '../stage2/residency.js'

const CARDS = [
  { id: 'reina', name: '高坂丽奈', goal: '确认自己真正想走的路。' },
  { id: 'mayu', name: '真由', goal: '今天在家好好休息，晚上和作者见面。' },
  { id: 'kumiko', name: '黄前久美子', goal: '把社团事务处理妥当。' },
  { id: 'kaori', name: '中川夏纪', goal: '照看社团后辈。' },
]

async function makeService() {
  const ctx = new Context()
  class Sessions extends Service {
    constructor(c) { super(c, 'sessions') }
    get() { return undefined }
    list() { return [] }
  }
  new Sessions(ctx)
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-stage2-t9-'))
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

const ev = (kind, ref, sourceSeq) => [{ kind, ref, sourceSeq }]

test('T9 21 个代表性步骤：驻留、状态、作者控制、脚本化考量与证据连续性', async () => {
  const { service, dataDir } = await makeService()
  const created = await service.createStory({
    title: 'T9 长程人物连续性', mode: 'formal',
    cardIds: CARDS.map(card => card.id), viewpointCardId: 'reina',
    stage2: { enabled: true },
  })
  const storyId = created.story?.id ?? created.id
  const storyDir = service.storyDir(storyId)
  const statePath = join(storyDir, 'character-state.json')
  const current = () => service.getStory(storyId).story
  const parts = () => service.promptPartsForStory(storyId, { query: '' })
  let providerCalls = 0
  const providerMessages = []
  service.considerationCall = async (request) => {
    providerCalls += 1
    providerMessages.push(request)
    return {
      ok: true,
      text: JSON.stringify({
        characterId: 'mayu',
        decision: providerCalls === 3 ? 'consider' : 'none',
        summary: providerCalls === 3 ? '想确认作者是否已经回家' : '决定暂时不联系，继续当前生活',
        evidenceRefs: [],
        subjectiveClaims: [],
      }),
      provider: 'scripted-t9', model: 'scripted-t9-model', finish: 'stop',
      usage: { inputTokens: 20, outputTokens: 10 }, aborted: false, durationMs: 1,
    }
  }
  const considerMayu = async (situation) => {
    const beforeStory = JSON.stringify(current())
    const beforeState = readFileSync(statePath, 'utf8')
    const beforeCalls = providerCalls
    const result = await service.considerCharacter(storyId, { characterId: 'mayu', situation, question: '现在是否要联系作者？' })
    assert.equal(result.ok, true)
    assert.equal(result.candidate.meta.committed, false)
    assert.equal(result.candidate.meta.worldFact, false)
    assert.equal(providerCalls, beforeCalls + 1)
    const request = providerMessages.at(-1)
    assert.match(request.user, /本次考量背景/)
    assert.ok(request.user.includes(situation))
    assert.ok(request.user.includes('现在是否要联系作者？'))
    assert.equal(JSON.stringify(current()), beforeStory)
    assert.equal(readFileSync(statePath, 'utf8'), beforeState)
    return result
  }

  const steps = [
    async () => {
      await service.updateScene(storyId, {
        time: '早上', location: '北宇治高中教室',
        presence: { status: 'listed', names: ['高坂丽奈', '黄前久美子', '真由'] },
      })
      assert.equal(current().stage2.residency.characters.mayu.status, RESIDENCY.PRESENT)
    },
    async () => {
      await service.recordCharacterState(storyId, 'kumiko', {
        source: 'character-view', evidence: ['evt-t9-1'],
        entries: [{ kind: 'experience', text: '早上在教室和丽奈、真由说话。', evidence: ['evt-t9-1'], asOfSeq: 1 }],
      })
    },
    async () => {
      await service.recordCharacterState(storyId, 'mayu', {
        source: 'character-view', evidence: ['evt-t9-2'],
        entries: [{ kind: 'commitment', text: '答应作者晚上见面，并记着这件事。', evidence: ['evt-t9-2'], asOfSeq: 2 }],
      })
    },
    async () => {
      const p = parts()
      assert.match(p.stage2FullCards, /真由/)
      assert.match(p.stage2FullCards, /黄前久美子/)
      assert.equal(p.stage2MiniCards, '')
      // N3：作者控制角色（T9 中为视角角色高坂丽奈）进入请求帧的叙事硬保护。
      assert.match(p.stage2AuthorControl, /高坂丽奈/)
      assert.match(p.stage2AuthorControl, /不得替其生成或补写/)
      assert.match(p.stage2AuthorControl, /保持悬置/)
    },
    async () => {
      await service.updateScene(storyId, { presence: { status: 'listed', names: ['高坂丽奈', '黄前久美子'] } })
      assert.equal(current().stage2.residency.characters.mayu.status, RESIDENCY.ACTIVE_OFFSTAGE)
    },
    async () => {
      const p = parts()
      assert.match(p.stage2MiniCards, /运行时小卡/)
      assert.match(p.stage2MiniCards, /真由/)
      assert.doesNotMatch(p.stage2FullCards, /真由/)
    },
    async () => {
      await service.recordCharacterState(storyId, 'mayu', {
        source: 'character-view', evidence: ['evt-t9-3'],
        entries: [{ kind: 'experience', text: '独自在家休息，想起晚上的约定。', evidence: ['evt-t9-3'], asOfSeq: 3 }],
      })
    },
    async () => {
      const result = await considerMayu('作者早上去学校，真由留在家里的上午')
      assert.equal(result.candidate.decision, 'none')
    },
    async () => {
      // 名单未确认不是“无人”或“长期离场”；保持 active-offstage，且不丢状态。
      const before = current().stage2.residency
      await service.updateScene(storyId, { presence: { status: 'unlisted' } })
      assert.deepEqual(current().stage2.residency, before)
      assert.equal(current().stage2.residency.characters.mayu.status, RESIDENCY.ACTIVE_OFFSTAGE)
    },
    async () => {
      await service.updateScene(storyId, { presence: { status: 'listed', names: ['高坂丽奈', '黄前久美子', '真由'] } })
      assert.equal(current().stage2.residency.characters.mayu.status, RESIDENCY.PRESENT)
      const p = parts()
      assert.match(p.stage2FullCards, /真由/)
      assert.doesNotMatch(p.stage2MiniCards, /真由/)
    },
    async () => {
      await service.recordCharacterState(storyId, 'mayu', {
        source: 'character-view', evidence: ['evt-t9-4'],
        entries: [{ kind: 'experience', text: '晚上按约定和作者见了面。', evidence: ['evt-t9-4'], asOfSeq: 4 }],
      })
    },
    async () => {
      await service.updateScene(storyId, { presence: { status: 'listed', names: ['高坂丽奈', '黄前久美子'] } })
      assert.equal(current().stage2.residency.characters.mayu.status, RESIDENCY.ACTIVE_OFFSTAGE)
    },
    async () => {
      await service.updateResidency(storyId, 'mayu', {
        to: RESIDENCY.LONG_TERM_ABSENT, sourceSeq: 5,
        reason: '作者确认真由已经长期搬去国外生活',
        evidence: ev('long-term-move', 'author:mayu-move', 5),
      })
      assert.equal(current().stage2.residency.characters.mayu.status, RESIDENCY.LONG_TERM_ABSENT)
      const p = parts()
      assert.doesNotMatch(p.stage2FullCards, /真由/)
      assert.doesNotMatch(p.stage2MiniCards, /真由/)
      assert.match(p.stage2Anchors, /真由/)
    },
    async () => {
      const result = await considerMayu('真由已经长期在国外生活，作者在原来的城市')
      assert.equal(result.candidate.decision, 'none')
    },
    async () => {
      await service.recordCharacterState(storyId, 'kumiko', {
        source: 'character-view', evidence: ['evt-t9-6'],
        entries: [{ kind: 'experience', text: '真由搬走以后，社团活动仍然继续。', evidence: ['evt-t9-6'], asOfSeq: 6 }],
      })
    },
    async () => {
      // 脚本化模型返回 consider：只是候选，不能写入状态或世界线。
      const result = await considerMayu('真由在国外想起作者，但没有任何约定')
      assert.equal(result.candidate.decision, 'consider')
    },
    async () => {
      await service.updateResidency(storyId, 'mayu', {
        to: RESIDENCY.ACTIVE_OFFSTAGE, sourceSeq: 7,
        reason: '作者确认真由下周回国参加活动，近期会重新参与',
        evidence: ev('return-to-activity', 'author:mayu-return-plan', 7),
      })
      assert.equal(current().stage2.residency.characters.mayu.status, RESIDENCY.ACTIVE_OFFSTAGE)
      const p = parts()
      assert.match(p.stage2MiniCards, /真由/)
      assert.doesNotMatch(p.stage2FullCards, /真由/)
    },
    async () => {
      const result = await considerMayu('真由已确认下周回国，但今天仍在国外')
      assert.equal(result.candidate.decision, 'none')
    },
    async () => {
      await service.updateScene(storyId, { presence: { status: 'listed', names: ['高坂丽奈', '黄前久美子', '真由'] } })
      assert.equal(current().stage2.residency.characters.mayu.status, RESIDENCY.PRESENT)
      const p = parts()
      assert.match(p.stage2FullCards, /真由/)
      assert.doesNotMatch(p.stage2MiniCards, /真由/)
    },
    async () => {
      // 作者控制角色不能被代写行动：考量直接拒绝，并且不调用脚本化 provider。
      const callsBefore = providerCalls
      await assert.rejects(
        () => service.considerCharacter(storyId, { characterId: 'reina', situation: '晚上在教室' }),
        /作者控制角色/,
      )
      assert.equal(providerCalls, callsBefore)
    },
    async () => {
      const state = loadCharacterState(storyDir)
      assert.equal(state.characters.mayu.dynamic.experiences.length, 2)
      assert.equal(state.characters.mayu.dynamic.commitments.length, 1)
      assert.equal(state.characters.kumiko.dynamic.experiences.length, 2)
      assert.equal(state.characters.reina, undefined)
      assert.equal(providerCalls, 4)
      // 每次脚本化考量都只收到逐人物视图，不向状态文件写入；最终档案仍保留证据。
      for (const request of providerMessages) {
        assert.match(request.user, /真由/)
        assert.doesNotMatch(request.user, /黄前久美子.*原本知道|作者控制角色/)
      }
      assert.match(parts().stage2Anchors || '', /真由|中川夏纪/)
      assert.ok(state.revision >= 5)
    },
  ]

  for (const step of steps) await step()
  assert.equal(steps.length, 21)
})
