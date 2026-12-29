/**
 * M11-1 定向回归：异常输出与故事数据的隔离。
 *
 * 只用 DSH 的结构化结束原因（completed / max-tokens / aborted / error）与真实正文判定，
 * 不做任何关键词过滤。覆盖：
 *  1. 正常叙事照常入账；
 *  2. 失败 / 中断 / 输出上限 / 空正文一律不入账，账本与记忆不变；
 *  3. 服务端数据边界独立拒收非完整轮次；
 *  4. 同一轮重复上报只入账一次；
 *  5. 跨轮取不到自己的正文时不会把上一轮正文重复入账；
 *  6. 含拒绝措辞的合法对白仍可入账（证明未做文本过滤）。
 *
 * 零 Provider、零宿主、零网络。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { Context, Service } from '@deepseek-ai/cordis'
import { RoleplayLabService } from '../index.js'

const CARDS = [
  { id: 'anna', name: '八奈见杏菜', goal: '把社团活动室的零食账算清楚。' },
  { id: 'lemon', name: '烧盐柠檬', goal: '在下次比赛前把状态找回来。' },
]
const CARD_TEXT = card => `# 角色卡：${card.name}\n\n## 目标\n- ${card.goal}\n`
const NORMAL = '杏菜把布丁放进冰箱，回头看了一眼窗外。'
const REFUSAL = "**I'm sorry, but I can't continue or generate any further roleplay content in this context.**"
const NPC_REFUSAL = '「我不能答应你。」她把部志合上，语气很轻，却没有退让。'

async function makeService() {
  const ctx = new Context()
  class Sessions extends Service {
    constructor(c) { super(c, 'sessions') }
    get() { return undefined }
    list() { return [] }
  }
  new Sessions(ctx)
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-m11-1-'))
  const service = new RoleplayLabService(ctx, { dataDir, contextLifecycle: true }, () => ({ active: [] }))
  service.sessionPreset = () => ({ available: true, preset: 'roleplay-lab' })
  await service.start()
  mkdirSync(join(dataDir, 'cards'), { recursive: true })
  for (const card of CARDS) writeFileSync(join(dataDir, 'cards', `${card.id}.md`), CARD_TEXT(card), 'utf8')
  service.reloadCards()
  const created = await service.createStory({
    title: 'M11-1', mode: 'formal', cardIds: CARDS.map(card => card.id), viewpointCardId: 'anna',
  })
  return { service, dataDir, storyId: created.story.id }
}

const ledgerPath = (dataDir, storyId) => join(dataDir, 'stories', storyId, 'ledger.jsonl')
const readLedgerLines = file => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : [])

/** 加载真实 client.js（走 __ModuleLoader__），取纯函数做定向断言。 */
function loadClient() {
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
  return moduleExports
}

test('C1 结束原因分类：只有"完成且有正文"才入账', () => {
  const { classifyTurnEnd } = loadClient()
  const cases = [
    [{ reasonKind: 'completed', text: NORMAL }, true, 'ok'],
    [{ reasonKind: 'completed', text: '   \n ' }, false, 'no-prose'],
    [{ reasonKind: 'completed', text: '' }, false, 'no-prose'],
    [{ reasonKind: 'max-tokens', text: '' }, false, 'max-tokens'],
    [{ reasonKind: 'max-tokens', text: NORMAL }, false, 'max-tokens'],
    [{ reasonKind: 'error', text: NORMAL }, false, 'provider-error'],
    // 网关/Provider 级内容过滤通常以 HTTP 错误进入 DSH，同样落到 error 分支。
    [{ reasonKind: 'error', text: REFUSAL }, false, 'provider-error'],
    [{ reasonKind: 'aborted', text: NORMAL }, false, 'interrupted'],
    [{ reasonKind: undefined, text: NORMAL }, true, 'ok'],
  ]
  for (const [input, record, code] of cases) {
    const verdict = classifyTurnEnd(input)
    assert.equal(verdict.record, record, `record 不符合预期：${JSON.stringify(input)}`)
    assert.equal(verdict.code, code, `code 不符合预期：${JSON.stringify(input)}`)
  }
})

test('C2 文本内容不参与判定：含拒绝措辞的合法对白照常入账，纯文本拒绝无法被识别', () => {
  const { classifyTurnEnd } = loadClient()
  assert.equal(classifyTurnEnd({ reasonKind: 'completed', text: NPC_REFUSAL }).record, true, 'NPC 合法拒绝不得被删')
  // 同一规则下，模型英文拒绝对白与正常正文结构相同 —— 这是已知边界，不是过滤遗漏。
  assert.equal(classifyTurnEnd({ reasonKind: 'completed', text: REFUSAL }).record, true)
})

test('C3 按 turn 取正文：失败轮不会把上一轮正文重复上报', () => {
  const { assistantForTurn } = loadClient()
  const entries = [
    { event: { type: 'assistant/message', seq: 10, data: { turn: 1, message: { content: [{ type: 'text', text: '第一轮正文' }] } } } },
    { event: { type: 'assistant/message', seq: 20, data: { turn: 2, message: { content: [{ type: 'text', text: '第二轮正文' }] } } } },
    { event: { type: 'turn/end', seq: 21, data: { turn: 2, reason: { kind: 'completed' } } } },
    { event: { type: 'turn/end', seq: 31, data: { turn: 3, reason: { kind: 'error' } } } },
  ]
  // 纯函数在 vm 的独立 realm 里返回对象，逐字段断言以免原型不同导致 deepEqual 失败。
  const t2 = assistantForTurn(entries, 2)
  assert.equal(t2.text, '第二轮正文')
  assert.equal(t2.seq, 20)
  const t3 = assistantForTurn(entries, 3)
  assert.equal(t3.text, '', '第 3 轮没有自己的正文，不得回退到第 2 轮')
  assert.equal(t3.seq, 0)
  const t4 = assistantForTurn(entries, 4)
  assert.equal(t4.text, '')
  assert.equal(t4.seq, 0)
})

test('C4 多 step 轮次取最后一条非空正文；整轮为空时为空', () => {
  const { assistantForTurn } = loadClient()
  const entries = [
    { event: { type: 'assistant/message', seq: 11, data: { turn: 1, message: { content: [{ type: 'text', text: '正文前半' }] } } } },
    { event: { type: 'assistant/message', seq: 13, data: { turn: 1, message: { content: [] } } } },
    { event: { type: 'assistant/message', seq: 15, data: { turn: 2, message: { content: [] } } } },
    // 非 text 块（思考）不计入正文
    { event: { type: 'assistant/message', seq: 16, data: { turn: 3, message: { content: [{ type: 'reasoning', text: '思考' }] } } } },
  ]
  const t1 = assistantForTurn(entries, 1)
  assert.equal(t1.text, '正文前半')
  assert.equal(t1.seq, 11)
  const t2 = assistantForTurn(entries, 2)
  assert.equal(t2.text, '')
  assert.equal(t2.seq, 15)
  const t3 = assistantForTurn(entries, 3)
  assert.equal(t3.text, '', '只有思考块时正文为空')
  assert.equal(t3.seq, 16)
})

test('C5 跳过提示可读且区分原因', () => {
  const { turnSkipMessage } = loadClient()
  const provider = turnSkipMessage('provider-error', { error: { message: '连接被拒绝' } })
  assert.ok(provider.includes('连接被拒绝') && provider.includes('未计入账本'))
  assert.ok(turnSkipMessage('interrupted', {}).includes('中断'))
  assert.ok(turnSkipMessage('max-tokens', {}).includes('输出上限'))
  assert.ok(turnSkipMessage('no-prose', {}).includes('没有收到叙事正文'))
})

test('D1 空正文与空白正文在服务端被拒，账本不新增', async () => {
  const { service, dataDir, storyId } = await makeService()
  const before = readLedgerLines(ledgerPath(dataDir, storyId)).length
  assert.throws(() => service.recordTurn(storyId, { sessionId: 's-d1', turnSeq: 5, messageSeq: 3, assistantText: '' }), /没有正文/)
  assert.throws(() => service.recordTurn(storyId, { sessionId: 's-d1', turnSeq: 6, messageSeq: 4, assistantText: '  \n ' }), /没有正文/)
  assert.equal(readLedgerLines(ledgerPath(dataDir, storyId)).length, before)
})

test('D2 非完整结束原因在数据边界被拒，账本与记忆都不受影响', async () => {
  const { service, dataDir, storyId } = await makeService()
  const file = ledgerPath(dataDir, storyId)
  const before = readLedgerLines(file).length
  for (const terminal of ['error', 'aborted', 'max-tokens']) {
    assert.throws(
      () => service.recordTurn(storyId, { sessionId: 's-d2', turnSeq: 7, messageSeq: 5, assistantText: REFUSAL, terminal }),
      /没有完整叙事/,
    )
  }
  assert.equal(readLedgerLines(file).length, before)
  const view = service.memoryView(storyId, { query: 'sorry', includeRecent: true })
  assert.equal(view.hits.length, 0, '被拒的异常文本不得进入记忆索引')
})

test('D3 正常轮次照常入账：一条 turn、facts 为空、可被记忆检索', async () => {
  const { service, dataDir, storyId } = await makeService()
  const result = service.recordTurn(storyId, {
    sessionId: 's-d3', turnSeq: 9, messageSeq: 6, assistantText: NORMAL, authorText: '我打开冰箱。', terminal: 'completed',
  })
  assert.equal(result.deduped, false)
  const lines = readLedgerLines(ledgerPath(dataDir, storyId))
  assert.equal(lines.length, 1)
  const entry = JSON.parse(lines[0])
  assert.equal(entry.kind, 'turn')
  assert.equal(entry.authority, 'prose')
  assert.deepEqual(entry.facts, [], '正文事件不得携带事实')
  assert.ok(entry.evidence.quote.includes('布丁'))
  const view = service.memoryView(storyId, { query: '布丁', includeRecent: true })
  assert.ok(view.hits.length >= 1, '正常正文仍应进入记忆索引')
})

test('D4 同一轮重复上报只入账一次（含内容不同的重放）', async () => {
  const { service, dataDir, storyId } = await makeService()
  const first = service.recordTurn(storyId, { sessionId: 's-d4', turnSeq: 11, messageSeq: 7, assistantText: NORMAL })
  const again = service.recordTurn(storyId, { sessionId: 's-d4', turnSeq: 11, messageSeq: 7, assistantText: `${NORMAL}（重放）` })
  assert.equal(first.deduped, false)
  assert.equal(again.deduped, true, '同一 turnSeq 必须命中去重')
  assert.equal(readLedgerLines(ledgerPath(dataDir, storyId)).length, 1)
})

test('D5 失败轮不影响既有正常轮次的事实与索引', async () => {
  const { service, dataDir, storyId } = await makeService()
  service.recordTurn(storyId, { sessionId: 's-d5', turnSeq: 13, messageSeq: 8, assistantText: NORMAL })
  const storyBefore = JSON.parse(readFileSync(join(dataDir, 'stories', storyId, 'story.json'), 'utf8'))
  assert.throws(() => service.recordTurn(storyId, { sessionId: 's-d5', turnSeq: 14, messageSeq: 9, assistantText: '', terminal: 'max-tokens' }))
  const storyAfter = JSON.parse(readFileSync(join(dataDir, 'stories', storyId, 'story.json'), 'utf8'))
  assert.equal(storyAfter.ledgerSeq, storyBefore.ledgerSeq, '被拒轮次不得推进账本索引')
  assert.equal(readLedgerLines(ledgerPath(dataDir, storyId)).length, 1)
  assert.ok(service.memoryView(storyId, { query: '布丁', includeRecent: true }).hits.length >= 1, '既有正常事实仍在')
})

test('D6 失败后重新提交：新轮次正常入账，不与失败轮串账', async () => {
  const { service, dataDir, storyId } = await makeService()
  const file = ledgerPath(dataDir, storyId)
  // 失败轮：max-tokens 空正文，被拒。
  assert.throws(() => service.recordTurn(storyId, { sessionId: 's-d6', turnSeq: 20, messageSeq: 10, assistantText: '', terminal: 'max-tokens' }), /没有正文/)
  // 重试轮：同一会话、新的 turnSeq，正常正文。
  const retry = service.recordTurn(storyId, {
    sessionId: 's-d6', turnSeq: 23, messageSeq: 12, assistantText: NORMAL, authorText: '我重新提交。', terminal: 'completed',
  })
  assert.equal(retry.deduped, false)
  assert.equal(readLedgerLines(file).length, 1, '只有成功那轮入账')
  assert.equal(retry.entry.evidence.turnSeq, 23)
  assert.equal(retry.entry.authorScope, '我重新提交。')
  // 失败轮没有留下任何拒绝文本痕迹。
  assert.ok(!readFileSync(file, 'utf8').includes('sorry'))
})

test('D7 被中断的轮次即使带部分正文也不入账（数据边界）', async () => {
  const { service, dataDir, storyId } = await makeService()
  const before = readLedgerLines(ledgerPath(dataDir, storyId)).length
  assert.throws(
    () => service.recordTurn(storyId, { sessionId: 's-d7', turnSeq: 25, messageSeq: 13, assistantText: NORMAL.slice(0, 8), terminal: 'aborted' }),
    /没有完整叙事/,
  )
  assert.equal(readLedgerLines(ledgerPath(dataDir, storyId)).length, before)
  assert.equal(service.memoryView(storyId, { query: '布丁', includeRecent: true }).hits.length, 0)
})
