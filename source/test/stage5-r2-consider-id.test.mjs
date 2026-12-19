// Round 2 supplement — character_consider character id resolution.
// Real-model runs showed that a long ref-… character id can be mistyped or
// truncated by the model; the tool must tolerate an unambiguous prefix and
// otherwise report the available full ids so the model can retry.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context, Service } from '@deepseek-ai/cordis'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { RoleplayLabService } from '../index.js'

const parse = input => input
const ID_A = 'ref-11112222333344445555666677778888'
const ID_B = 'ref-aaaabbbbccccddddeeeeffff00000001'
const ID_D = 'ref-aaaabbbbccccddddeeeeffff00000002'
const ID_C = 'ref-ccccddddeeeeffffaaaabbbb00000003'
const CARDS = [
  { id: ID_A, name: '甲' },
  { id: ID_B, name: '乙' },
  { id: ID_D, name: '丁' },
  { id: ID_C, name: '丙' },
]

async function makeService() {
  const ctx = new Context()
  class Sessions extends Service {
    constructor(c) { super(c, 'sessions') }
    get() { return undefined }
    list() { return [] }
  }
  new Sessions(ctx)
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-consider-id-'))
  const service = new RoleplayLabService(ctx, { dataDir, contextLifecycle: true }, () => ({ active: [] }))
  service.sessionPreset = () => ({ available: true, preset: 'roleplay-lab' })
  await service.start()
  mkdirSync(join(dataDir, 'cards'), { recursive: true })
  for (const card of CARDS) {
    writeFileSync(join(dataDir, 'cards', `${card.id}.md`), `# 角色卡：${card.name}\n\n## 目标\n- 守住秘密。\n`, 'utf8')
  }
  service.reloadCards()
  return { service, dataDir }
}

async function makeStory(service) {
  const created = await service.createStory({
    title: '编号解析', mode: 'formal',
    cardIds: CARDS.map(card => card.id), viewpointCardId: ID_A,
    stage2: { enabled: true },
  })
  const storyId = created.story?.id ?? created.id
  await service.updateScene(storyId, {
    time: '傍晚', location: '照相馆',
    presence: { status: 'listed', names: ['乙', '丙'] },
  })
  return storyId
}

function installConsideration(service, characterId) {
  const calls = []
  service.considerationCall = async request => {
    calls.push(request)
    return {
      ok: true,
      text: JSON.stringify({
        characterId,
        decision: 'consider',
        summary: '想确认门外的人是谁',
        evidenceRefs: [], subjectiveClaims: [],
      }),
      provider: 'fake-provider', model: 'fake-model', finish: 'stop',
      usage: { inputTokens: 10, outputTokens: 6 }, aborted: false, durationMs: 1,
    }
  }
  return calls
}

test('R2-CONSIDER-1: 完整 characterId 沿用现有行为', async () => {
  const { service } = await makeService()
  const storyId = await makeStory(service)
  const calls = installConsideration(service, ID_C)
  const result = await service.considerCharacter(storyId, { characterId: ID_C, question: '会不会先动？' })
  assert.equal(result.ok, true)
  assert.equal(result.considered, true)
  assert.equal(result.characterId, ID_C)
  assert.equal(result.candidate.decision, 'consider')
  assert.equal(calls.length, 1)
})

test('R2-CONSIDER-2: 唯一前缀解析为完整角色 id 并用于本次考量', async () => {
  const { service } = await makeService()
  const storyId = await makeStory(service)
  const calls = installConsideration(service, ID_C)
  const result = await service.considerCharacter(storyId, { characterId: 'ref-ccccddddeeee', question: '会不会先动？' })
  assert.equal(result.ok, true)
  assert.equal(result.characterId, ID_C)
  assert.equal(result.name, '丙')
  assert.equal(calls.length, 1)
})

test('R2-CONSIDER-3: 歧义前缀与未知 id 被拒绝，并列出可用完整 id', async () => {
  const { service } = await makeService()
  const storyId = await makeStory(service)
  const calls = installConsideration(service, ID_C)
  await assert.rejects(
    () => service.considerCharacter(storyId, { characterId: 'ref-aaaabbbb' }),
    error => /人物不在本故事角色卡中：ref-aaaabbbb/.test(error.message) &&
      /可选：/.test(error.message) && error.message.includes(ID_A) && error.message.includes(ID_B) &&
      error.message.includes('丙'),
  )
  await assert.rejects(
    () => service.considerCharacter(storyId, { characterId: 'ref-0000000000' }),
    error => /可选：/.test(error.message) && error.message.includes(ID_C),
  )
  assert.equal(calls.length, 0)
})

test('R2-CONSIDER-4: 作者控制角色即使前缀唯一仍被拒绝', async () => {
  const { service } = await makeService()
  const storyId = await makeStory(service)
  const calls = installConsideration(service, ID_A)
  await assert.rejects(
    () => service.considerCharacter(storyId, { characterId: ID_A.slice(0, 12) }),
    /作者控制角色/,
  )
  assert.equal(calls.length, 0)
})
