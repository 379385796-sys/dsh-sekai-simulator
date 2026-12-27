import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context, Service } from '@deepseek-ai/cordis'
import { RoleplayLabService } from '../index.js'
import { appendEvent, buildTurnEvent, readKnowledge } from '../store.js'
import { appendPass } from '../semantic/pass.js'
import { loadJobStore } from '../stage2/jobs.js'

const CARDS = [
  { id: 'reina', name: '高坂丽奈' },
  { id: 'kumiko', name: '黄前久美子' },
  { id: 'b', name: 'B角色' },
]
const SECRET = '备用钥匙在花盆下面'
const OLD_PROSE = '对了，花盆底下那把备用钥匙你拿着用。'
const LONG_MIDDLE = '中段密语：明日祭典在钟楼集合。'
const HEARD = '明早我在车站等你。'

async function makeService(t) {
  const ctx = new Context()
  class Sessions extends Service {
    constructor(c) { super(c, 'sessions') }
    get() { return undefined }
    list() { return [] }
  }
  new Sessions(ctx)
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-p1-integration-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const service = new RoleplayLabService(ctx, { dataDir, contextLifecycle: true }, () => ({ active: [] }))
  service.sessionPreset = () => ({ available: true, preset: 'roleplay-lab' })
  await service.start()
  mkdirSync(join(dataDir, 'cards'), { recursive: true })
  for (const card of CARDS) writeFileSync(join(dataDir, 'cards', `${card.id}.md`), `# 角色卡：${card.name}\n\n## 目标\n- 参与社团。\n`, 'utf8')
  service.reloadCards()
  return { service, dataDir }
}

async function makeStory(service, title) {
  const created = await service.createStory({
    title, mode: 'formal', cardIds: CARDS.map(card => card.id), viewpointCardId: 'kumiko', playerCardId: 'kumiko', stage2: { enabled: true },
  })
  const storyId = created.story?.id ?? created.id
  await service.updateScene(storyId, {
    time: '夜', location: '社办', presence: { status: 'listed', names: CARDS.map(card => card.name) },
  })
  return { storyId, title: created.story?.title ?? title, dir: service.storyDir(storyId) }
}

test('P1 集成 A：撤回隔离、长正文中段检索与分支 heard 连续性在同一故事链成立', async t => {
  const { service } = await makeService(t)
  const { storyId, dir } = await makeStory(service, 'P1 集成 A')

  // P1-1：作者事实撤回了「备用钥匙」，但旧旁白仍以改写正文存在。
  const fact = service.appendAuthorEvent(storyId, {
    summary: `作者事实：${SECRET}（暂不告诉 B 角色）。`,
    facts: [{ proposition: SECRET }],
    knowledgeEffects: [{ who: 'kumiko', proposition: SECRET, source: 'told' }],
    secretFrom: ['b'],
  })
  appendEvent(dir, buildTurnEvent({
    storyId, sessionId: 's-int', turnSeq: 1, messageSeq: 1,
    assistantText: OLD_PROSE, authorText: '',
  }))
  await service.retractFact(storyId, fact.entry.id, { reason: 'P1 集成分支撤回' })
  const afterRetract = service.memoryView(storyId, { query: '备用钥匙 花盆', includeRecent: true })
  assert.equal(afterRetract.frame.includes('花盆底下'), false, '撤回事实的旧正文不得作为当前记忆注入')
  assert.equal(afterRetract.hits.some(hit => hit.text.includes('花盆底下')), false)

  // P1-3：关键事实位于长正文中段（超出首尾摘录范围），只存在于 fullText。
  const filler = '夜色渐浓，社办里隐约传来翻动乐谱的轻响，窗外的灯火映照着旧木桌。'
  const longText = filler.repeat(22).slice(0, 900) + '高坂丽奈把一张折好的纸条推到久美子面前，纸条上写着中段密语：明日祭典在钟楼集合。' + filler.repeat(15).slice(0, 900) + HEARD
  const longEvent = appendEvent(dir, buildTurnEvent({
    storyId, sessionId: 's-int', turnSeq: 2, messageSeq: 2,
    assistantText: longText, authorText: '',
  })).entry
  assert.ok(longEvent.evidence.fullText.includes(LONG_MIDDLE), '长正文应保存可核验的 fullText')
  assert.equal(longEvent.evidence.quote.includes(LONG_MIDDLE), false, '首尾摘录不包含中段事实')
  const midView = service.memoryView(storyId, { query: '中段密语 钟楼', includeRecent: true })
  assert.ok(midView.hits.some(hit => hit.text.includes(LONG_MIDDLE)), '中段事实应可被检索')
  assert.ok(midView.frame.includes('中段密语'), '中段事实应进入记忆帧')
  assert.equal(midView.hits.some(hit => hit.text.includes('中段密语') && hit.kind === 'heard'), false)

  // P1-5：heard 证据属于切点；子分支继承 heard，但不继承之后新增的 heard。
  appendPass(dir, {
    storyId, batchId: 'sp-int-cut', status: 'ran',
    window: { fromSeq: longEvent.seq, toSeq: longEvent.seq },
    decisions: {
      accepted: [{
        characterId: 'kumiko', speakerId: 'reina', speakerName: '高坂丽奈', proposition: HEARD,
        start: 0, end: HEARD.length, reception: 'full', recognizer: 'semantic-subagent/1', sourceTier: 'excerpt',
        textHash: longEvent.evidence.textHash, eventId: longEvent.id, eventSeq: longEvent.seq, sceneVersion: 1, batchId: 'sp-int-cut',
      }],
      beliefs: [], undecided: [], rejected: [],
    },
    counts: { accepted: 1 },
  })
  const parentKnowledge = service.rebuildStoryKnowledge(storyId)
  assert.ok(parentKnowledge.perceptions.some(item => item.via === 'heard' && item.proposition === HEARD))
  const child = await service.copyBranch(storyId, { title: 'P1 集成 A 分支' })
  const childId = child.story.id
  const childBudget = readKnowledge(service.storyDir(childId))
  const childHeard = childBudget.perceptions.filter(item => item.via === 'heard' && item.proposition === HEARD)
  assert.equal(childHeard.length, 1, '子分支应继承切点内的 heard')
  assert.equal(childHeard[0].characterId, 'kumiko')

  appendPass(dir, {
    storyId, batchId: 'sp-int-future', status: 'ran',
    window: { fromSeq: 99, toSeq: 99 },
    decisions: {
      accepted: [{
        characterId: 'kumiko', speakerId: 'reina', speakerName: '高坂丽奈', proposition: '未来才发生的话。',
        start: 0, end: 8, reception: 'full', recognizer: 'semantic-subagent/1', sourceTier: 'excerpt',
        textHash: longEvent.evidence.textHash, eventId: longEvent.id, eventSeq: longEvent.seq, sceneVersion: 1, batchId: 'sp-int-future',
      }],
      beliefs: [], undecided: [], rejected: [],
    },
    counts: { accepted: 1 },
  })
  service.rebuildStoryKnowledge(storyId)
  const childAfter = readKnowledge(service.storyDir(childId))
  assert.deepEqual(childAfter.perceptions.filter(item => item.via === 'heard').map(item => item.proposition), [HEARD],
    '子分支不得继承切点后新增的 heard')
  assert.equal(service.storyDir(childId) !== dir, true)
})

test('P1 集成 B：损坏账本 fail-closed 且归档取消运行中的后台任务', async t => {
  const { service } = await makeService(t)

  // P1-6：后台任务运行中归档，任务必须被取消、handler 收到中止，之后恢复也不复活。
  const storyA = await makeStory(service, 'P1 集成 B 任务')
  const enqueued = await service.enqueueBackgroundJob(storyA.storyId, {
    type: 'state-review', idempotencyKey: 'p1-int-job', payload: { characterId: 'reina' }, timeoutMs: 5000,
  })
  let startedResolve
  const started = new Promise(resolve => { startedResolve = resolve })
  let handlerAborted = false
  const runPromise = service.runBackgroundWorkerOnce({
    workerId: 'p1-int-worker', leaseMs: 600, storyIds: [storyA.storyId],
    handlers: {
      'state-review': async job => {
        startedResolve()
        await new Promise(resolve => {
          const onAbort = () => { handlerAborted = true; resolve() }
          if (job.signal.aborted) onAbort()
          else job.signal.addEventListener('abort', onAbort, { once: true })
        })
      },
    },
  })
  await started
  const archived = await service.archiveStory(storyA.storyId, storyA.title)
  const outcome = await runPromise
  assert.equal(archived.archived, true)
  assert.equal(archived.cancelledJobs.length, 1, '归档必须取消未终态任务')
  assert.deepEqual(archived.cancelledJobs, [enqueued.job.id])
  assert.equal(handlerAborted, true, '运行中的 handler 必须收到中止信号')
  assert.ok(outcome.outcomes.some(item => item.jobId === enqueued.job.id && item.status === 'aborted'))
  const jobAfter = loadJobStore(storyA.dir).jobs.find(job => job.id === enqueued.job.id)
  assert.equal(jobAfter.status, 'cancelled')
  assert.throws(() => service.appendAuthorEvent(storyA.storyId, { summary: '归档后写入' }), error => error.code === 'E_STORY_ARCHIVED')

  // P1-2：同一服务链上另一故事账本末行截断；读取、追加、记忆与知识视图都必须 fail-closed。
  const storyB = await makeStory(service, 'P1 集成 B 损坏账本')
  service.appendAuthorEvent(storyB.storyId, { summary: '损坏前事实', facts: [{ proposition: '门是关着的' }] })
  appendFileSync(join(storyB.dir, 'ledger.jsonl'), '{"schema":1,"id":"e-000003","seq":3,"kind":"retract"', 'utf8')
  const rejectCode = code => error => { assert.equal(error.code, code); return true }
  assert.throws(() => service.appendAuthorEvent(storyB.storyId, { summary: '损坏后写入' }), rejectCode('E_LEDGER_CORRUPT'))
  await assert.rejects(service.retractFact(storyB.storyId, 'e-000001', { reason: '损坏' }), rejectCode('E_LEDGER_CORRUPT'))
  assert.throws(() => service.memoryView(storyB.storyId, { query: '门' }), rejectCode('E_LEDGER_CORRUPT'))
  assert.throws(() => service.knowledgeView(storyB.storyId), rejectCode('E_LEDGER_CORRUPT'))
  const ledgerText = readFileSync(join(storyB.dir, 'ledger.jsonl'), 'utf8')
  assert.equal(ledgerText.includes('损坏后写入'), false, '损坏账本不得被静默续写')
})
