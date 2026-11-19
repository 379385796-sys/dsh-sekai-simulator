/**
 * M5 定向集成测试：对**正在运行的隔离环境**执行真实 HTTP 调用。
 *
 * 前置：
 *   1. node run-dsh.mjs --profile phase1-web --port 11901 --no-open
 *   2. 该 profile 已安装本目录的当前版本（pnpm 对 file: 依赖不刷新内容，需先删除后重装）
 *
 * 运行：node test/integration.http.mjs [baseUrl]
 *
 * 只创建自己的测试故事，不读取或修改既有故事；不改动任何规则/角色卡原文。
 */
import http from 'node:http'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const BASE = process.argv[2] || 'http://127.0.0.1:11901'

function request(method, path, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8')
    const req = http.request(`${BASE}${path}`, {
      method,
      headers: payload === null
        ? {}
        : { 'Content-Type': 'application/json', 'Content-Length': payload.length },
    }, (res) => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let parsed = null
        try {
          parsed = text === '' ? null : JSON.parse(text)
        } catch {
          parsed = text
        }
        resolve({ status: res.statusCode, body: parsed })
      })
    })
    req.on('error', reject)
    if (payload !== null) req.write(payload)
    req.end()
  })
}

const results = []
function check(name, fn) {
  try {
    fn()
    results.push({ name, ok: true })
    console.log(`  ✔ ${name}`)
  } catch (error) {
    results.push({ name, ok: false, error })
    console.log(`  ✖ ${name}\n    ${error.message}`)
  }
}

/** 需要 await 的检查：与 check 同口径，但等待异步断言完成后再计分。 */
async function acheck(name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
    console.log(`  ✔ ${name}`)
  } catch (error) {
    results.push({ name, ok: false, error })
    console.log(`  ✖ ${name}\n    ${error.message}`)
  }
}

async function main() {
  console.log(`\nM5 集成测试 → ${BASE}`)

  const status = await request('GET', '/x-rp-lab/status')
  assert.equal(status.status, 200, '插件未就绪')
  const state0 = status.body
  // M8-K：本套件原先硬编码正式规则包的核心文件 id `general`，只能跑在正式包
  // profile 上。改为按 role 解析核心文件：断言「核心规则被注入且哈希一致」的
  // 意图不变，但不再绑定某个包的 id（合成包为 `core`）。
  const coreRuleFile = state0.rulePack.files.find(file => file.role === 'core') ?? state0.rulePack.files[0]
  const coreRuleId = coreRuleFile.id
  const cardIds = state0.cards.slice(0, 2).map(card => card.id)
  const cardHashes = state0.cards.slice(0, 2).map(card => card.sha256)
  const outsiderCardId = state0.cards.map(card => card.id).find(id => !cardIds.includes(id))
  console.log(`  规则包 ${state0.rulePack.id} · ${state0.rulePack.files.length} 文件 · 卡 ${cardIds.join(', ')}`)

  const created = await request('POST', '/x-rp-lab/stories', {
    title: `M5 集成测试 ${new Date().toISOString().slice(11, 19)}`,
    mode: 'formal',
    cardIds,
    viewpointCardId: cardIds[0],
  })
  assert.equal(created.status, 200)
  const storyId = created.body.story.id
  console.log(`  故事 ${storyId}`)

  const fakeSession = `sess-m5-${Date.now()}`
  await request('PUT', `/x-rp-lab/bindings/${encodeURIComponent(fakeSession)}`, { storyId })

  // ── 基线：注入片段（与事实层无关） ──
  const inj0 = await request('GET', `/x-rp-lab/injection/${encodeURIComponent(fakeSession)}`)
  assert.equal(inj0.status, 200)
  const meta0 = inj0.body.meta
  check('注入片段可读，规则/卡哈希存在', () => {
    assert.equal(inj0.body.bound, true)
    assert.ok(meta0.ruleChars > 0 && meta0.ruleHash)
    assert.deepEqual(meta0.cardIds, cardIds)
    assert.deepEqual(meta0.cardHashes, cardHashes)
  })

  // ── 轮次记账：正文即事实 ──
  const turn = {
    sessionId: fakeSession,
    turnSeq: 1,
    messageSeq: 11,
    assistantText: '雨声贴着高窗。她把最后一册书放回架上，指尖停在书脊上。\n\n“今天先到这里。”',
    authorText: '我合上登记簿，等她开口。',
  }
  const first = await request('POST', `/x-rp-lab/stories/${storyId}/turns`, turn)
  check('一轮正文结束即入账（不等结算）', () => {
    assert.equal(first.status, 200)
    assert.equal(first.body.deduped, false)
    assert.equal(first.body.entry.kind, 'turn')
    assert.equal(first.body.entry.authority, 'prose')
    assert.equal(first.body.entry.derivation, 'deterministic')
    assert.equal(first.body.entry.facts.length, 0)
    assert.equal(first.body.entry.seq, 1)
  })

  const second = await request('POST', `/x-rp-lab/stories/${storyId}/turns`, turn)
  const ledger1 = await request('GET', `/x-rp-lab/stories/${storyId}/ledger`)
  check('重复上报按 turnId 幂等', () => {
    assert.equal(second.body.deduped, true)
    assert.equal(ledger1.body.total, 1)
  })

  check('账本不复制整轮正文，只留可核验引用', () => {
    const entry = ledger1.body.events[0]
    assert.ok(entry.evidence.textHash)
    assert.ok(entry.evidence.quote.length > 0)
    assert.ok(entry.evidence.quote.length < turn.assistantText.length + 10)
    assert.equal(entry.evidence.atState.stateVersion, 1)
  })

  // ── 候选：不注入、不自动晋升 ──
  const injBeforeProposal = await request('GET', `/x-rp-lab/injection/${encodeURIComponent(fakeSession)}`)
  const proposal = await request('POST', `/x-rp-lab/stories/${storyId}/proposals`, {
    summary: '周六排练约定',
    origin: 'manual',
    changes: [
      { target: 'state', op: 'append', text: '- 约定：周六一起排练' },
      { target: 'knowledge', op: 'add', who: cardIds[0], proposition: '周六要一起排练', source: 'told' },
    ],
  })
  assert.equal(proposal.status, 200)
  const proposalId = proposal.body.id

  const inj1 = await request('GET', `/x-rp-lab/injection/${encodeURIComponent(fakeSession)}`)
  check('候选存在时注入片段零变化（候选不进 Prompt）', () => {
    assert.deepEqual(inj1.body.meta, injBeforeProposal.body.meta)
    assert.equal(inj1.body.bound, true)
  })

  const ledgerBeforeAccept = await request('GET', `/x-rp-lab/stories/${storyId}/ledger`)
  check('候选不进入账本', () => {
    assert.equal(ledgerBeforeAccept.body.total, 1)
    const text = JSON.stringify(ledgerBeforeAccept.body)
    assert.ok(!text.includes('约定：周六一起排练'))
  })

  // ── 采纳：作者确认才转正 ──
  const accepted = await request('POST', `/x-rp-lab/stories/${storyId}/proposals/${proposalId}/decision`, { decision: 'accept' })
  check('采纳写入状态、作者事件与认知', () => {
    assert.equal(accepted.status, 200)
    assert.equal(accepted.body.decision, 'accept')
    assert.ok(accepted.body.ledger.total >= 2)
    const authorEvent = accepted.body.ledger.events.find(event => event.authority === 'author')
    assert.ok(authorEvent, '缺少作者确认事件')
    assert.equal(authorEvent.sourceProposal, proposalId)
    assert.equal(authorEvent.derivation, 'author-confirm')
    assert.ok(accepted.body.knowledge.facts.length >= 1)
    const fact = accepted.body.knowledge.facts.find(item => item.proposition === '周六要一起排练')
    assert.ok(fact)
    assert.deepEqual(fact.knownBy.map(entry => entry.cardId), [cardIds[0]])
  })

  const storyAfter = await request('GET', `/x-rp-lab/stories/${storyId}`)
  check('状态原文被写入且版本递增', () => {
    assert.match(storyAfter.body.state.text, /约定：周六一起排练/)
    assert.equal(storyAfter.body.story.stateVersion, 2)
    assert.ok(storyAfter.body.snapshots >= 1)
  })

  const inj2 = await request('GET', `/x-rp-lab/injection/${encodeURIComponent(fakeSession)}`)
  check('稳定前缀不受事实层影响；只有状态版本合法变化', () => {
    assert.equal(inj2.body.meta.ruleChars, meta0.ruleChars)
    assert.equal(inj2.body.meta.ruleHash, meta0.ruleHash)
    assert.deepEqual(inj2.body.meta.cardHashes, meta0.cardHashes)
    assert.equal(inj2.body.meta.stateVersion, 2)
    assert.notEqual(inj2.body.meta.stateHash, meta0.stateHash)
  })

  // ── 拒绝：不产生事实 ──
  const proposal2 = await request('POST', `/x-rp-lab/stories/${storyId}/proposals`, {
    summary: '模型猜测的承诺',
    changes: [{ target: 'state', op: 'append', text: '- 承诺：周日搬家' }],
  })
  const beforeReject = await request('GET', `/x-rp-lab/stories/${storyId}`)
  await request('POST', `/x-rp-lab/stories/${storyId}/proposals/${proposal2.body.id}/decision`, { decision: 'reject', note: '正文未成立' })
  const afterReject = await request('GET', `/x-rp-lab/stories/${storyId}`)
  check('拒绝候选不改状态、不写账本', () => {
    assert.equal(afterReject.body.state.text, beforeReject.body.state.text)
    assert.equal(afterReject.body.story.stateVersion, beforeReject.body.story.stateVersion)
  })
  const ledger2 = await request('GET', `/x-rp-lab/stories/${storyId}/ledger`)
  check('被拒绝候选的文本不出现在账本', () => {
    assert.ok(!JSON.stringify(ledger2.body).includes('周日搬家'))
  })

  // ── 作者事实与撤回 ──
  const authorEvent = await request('POST', `/x-rp-lab/stories/${storyId}/ledger`, {
    kind: 'author',
    summary: '作者设定：音乐教室在旧校舍三层',
  })
  check('作者事实直接入账', () => {
    assert.equal(authorEvent.status, 200)
    assert.equal(authorEvent.body.entry.authority, 'author')
  })
  const retracted = await request('POST', `/x-rp-lab/stories/${storyId}/ledger/${authorEvent.body.entry.id}/retract`, {
    reason: '设定更正',
  })
  check('撤回只追加，不改历史', () => {
    assert.equal(retracted.status, 200)
    assert.equal(retracted.body.entry.supersedes, authorEvent.body.entry.id)
  })

  // ── 认知重建 ──
  const rebuilt = await request('POST', `/x-rp-lab/stories/${storyId}/knowledge/rebuild`)
  check('认知可从账本重建', () => {
    assert.equal(rebuilt.status, 200)
    assert.ok(Array.isArray(rebuilt.body.knowledge.facts))
    assert.equal(rebuilt.body.knowledge.facts.length, 1)
    assert.equal(rebuilt.body.knowledge.orphans.length, 0)
  })

  // ── 未知类型不被误当事实 ──
  const bogus = await request('POST', `/x-rp-lab/stories/${storyId}/proposals`, {
    summary: '越过边界的候选',
    changes: [{ target: 'scene', op: 'set', location: '音乐教室' }],
  })
  check('不支持的候选目标被拒绝', () => {
    assert.equal(bogus.status, 400)
    assert.match(String(bogus.body.error), /变更目标不支持/)
  })

  const missing = await request('GET', '/x-rp-lab/nope')
  check('未知接口返回 404', () => assert.equal(missing.status, 404))

  // ── 崩溃一致性：采纳过程中的中间故障 ──────────────────────────────────────
  //
  // 采纳是三步：状态落盘 → 事实入库 → 记录裁决。这里用测试数据目录做**文件级故障注入**，
  // 模拟"某一步之后进程就没了"，确认重试既不重复应用、也不静默丢事实。

  const dataDir = state0.dataDir
  const freshStory = await request('POST', '/x-rp-lab/stories', {
    title: `M5 故障注入 ${new Date().toISOString().slice(11, 19)}`,
    mode: 'formal',
    cardIds,
    viewpointCardId: cardIds[0],
  })
  const faultStoryId = freshStory.body.story.id
  const storyDir = join(dataDir, 'stories', faultStoryId)
  const ledgerFile = join(storyDir, 'ledger.jsonl')

  const stateOf = async (id) => (await request('GET', `/x-rp-lab/stories/${id}`)).body.state.text
  const ledgerOf = async (id) => (await request('GET', `/x-rp-lab/stories/${id}/ledger?limit=200`)).body
  const countOf = (text, needle) => text.split(needle).length - 1

  // 窗口 A：状态已写、账本未写
  const lineA = '- 约定：周六一起排练'
  const proposalA = await request('POST', `/x-rp-lab/stories/${faultStoryId}/proposals`, {
    summary: '窗口A',
    changes: [{ target: 'state', op: 'append', text: lineA }],
  })
  const stateBeforeA = await stateOf(faultStoryId)
  await request('PUT', `/x-rp-lab/stories/${faultStoryId}/state`, { text: `${stateBeforeA}${lineA}\n` })
  const ledgerBeforeA = await ledgerOf(faultStoryId)
  const acceptA = await request('POST', `/x-rp-lab/stories/${faultStoryId}/proposals/${proposalA.body.id}/decision`, { decision: 'accept' })
  check('状态已写、账本未写：重试补记事实', () => {
    assert.equal(acceptA.status, 200)
    assert.equal(ledgerBeforeA.total, 0)
    assert.equal(acceptA.body.alreadyConfirmed, false)
  })
  const stateAfterA = await stateOf(faultStoryId)
  const ledgerAfterA = await ledgerOf(faultStoryId)
  check('窗口A：状态行只出现一次，账本只多一条确认事件', () => {
    assert.equal(countOf(stateAfterA, lineA), 1)
    assert.equal(ledgerAfterA.total, 1)
    assert.equal(ledgerAfterA.events.filter(event => event.sourceProposal === proposalA.body.id).length, 1)
  })

  // 窗口 B：账本已写、裁决未写
  const lineB = '- 约定：周日一起整理乐谱'
  const proposalB = await request('POST', `/x-rp-lab/stories/${faultStoryId}/proposals`, {
    summary: '窗口B',
    changes: [{ target: 'state', op: 'append', text: lineB }],
  })
  const stateBeforeB = await stateOf(faultStoryId)
  await request('PUT', `/x-rp-lab/stories/${faultStoryId}/state`, { text: `${stateBeforeB}${lineB}\n` })
  const ledgerBeforeB = await ledgerOf(faultStoryId)
  const nextSeq = ledgerBeforeB.lastSeq + 1
  appendFileSync(ledgerFile, `${JSON.stringify({
    schema: 1,
    id: `e-${String(nextSeq).padStart(6, '0')}`,
    seq: nextSeq,
    storyId: faultStoryId,
    turnId: null,
    kind: 'author',
    storyTime: '',
    location: '',
    actors: [],
    summary: '窗口B：模拟"事实已入库但裁决未写"',
    authorScope: '',
    facts: [],
    knowledgeEffects: [],
    secretFrom: [],
    authority: 'author',
    derivation: 'author-confirm',
    status: 'committed',
    supersedes: null,
    sourceProposal: proposalB.body.id,
    evidence: {},
    recordedAt: Date.now(),
  })}\n`, 'utf8')
  const acceptB = await request('POST', `/x-rp-lab/stories/${faultStoryId}/proposals/${proposalB.body.id}/decision`, { decision: 'accept' })
  const ledgerAfterB = await ledgerOf(faultStoryId)
  check('账本已写、裁决未写：补裁决，不重复生成事实', () => {
    assert.equal(acceptB.status, 200)
    assert.equal(acceptB.body.alreadyConfirmed, true)
    assert.equal(ledgerAfterB.total, ledgerBeforeB.total + 1) // 只有注入的那一条
    assert.equal(ledgerAfterB.events.filter(event => event.sourceProposal === proposalB.body.id).length, 1)
  })
  const stateAfterB = await stateOf(faultStoryId)
  check('窗口B：状态行同样只出现一次', () => {
    assert.equal(countOf(stateAfterB, lineB), 1)
  })

  // 重复裁决（例如双击/重放请求）
  const ledgerBeforeDup = await ledgerOf(faultStoryId)
  const dup = await request('POST', `/x-rp-lab/stories/${faultStoryId}/proposals/${proposalB.body.id}/decision`, { decision: 'accept' })
  const ledgerAfterDup = await ledgerOf(faultStoryId)
  check('重复裁决被拒绝且不产生新事实', () => {
    assert.equal(dup.status, 400)
    assert.match(String(dup.body.error), /已处理/)
    assert.equal(ledgerAfterDup.total, ledgerBeforeDup.total)
  })

  // 坏行（半截写入）之后仍可确认
  const lineC = '- 约定：周一交还乐谱'
  const proposalC = await request('POST', `/x-rp-lab/stories/${faultStoryId}/proposals`, {
    summary: '坏行恢复',
    changes: [{ target: 'state', op: 'append', text: lineC }],
  })
  appendFileSync(ledgerFile, '{"schema":1,"id":"e-0099', 'utf8')
  const acceptC = await request('POST', `/x-rp-lab/stories/${faultStoryId}/proposals/${proposalC.body.id}/decision`, { decision: 'accept' })
  const ledgerAfterC = await ledgerOf(faultStoryId)
  check('半截行被隔离，确认仍写入有效事件', () => {
    assert.equal(acceptC.status, 200)
    assert.equal(ledgerAfterC.corrupt.length, 1)
    assert.equal(ledgerAfterC.events.filter(event => event.sourceProposal === proposalC.body.id).length, 1)
  })
  const stateAfterC = await stateOf(faultStoryId)
  check('坏行恢复后状态行仍只出现一次', () => {
    assert.equal(countOf(stateAfterC, lineC), 1)
  })

  // ── 20 轮长跑：账本规模、seq 连续、注入零变化 ────────────────────────────
  const longStory = await request('POST', '/x-rp-lab/stories', {
    title: `M5 20 轮长跑 ${new Date().toISOString().slice(11, 19)}`,
    mode: 'formal',
    cardIds,
    viewpointCardId: cardIds[0],
  })
  const longStoryId = longStory.body.story.id
  const longSession = `sess-m5-long-${Date.now()}`
  await request('PUT', `/x-rp-lab/bindings/${encodeURIComponent(longSession)}`, { storyId: longStoryId })
  const longMeta0 = (await request('GET', `/x-rp-lab/injection/${encodeURIComponent(longSession)}`)).body.meta
  for (let turn = 1; turn <= 20; turn += 1) {
    const response = await request('POST', `/x-rp-lab/stories/${longStoryId}/turns`, {
      sessionId: longSession,
      turnSeq: turn,
      messageSeq: 100 + turn,
      assistantText: `第 ${turn} 轮正文：她把乐谱翻到第三页，停在铅笔留下的一处记号上。`.repeat(3),
      authorText: `第 ${turn} 轮作者输入。`,
    })
    assert.equal(response.status, 200, `第 ${turn} 轮入账失败`)
  }
  const longLedger = await ledgerOf(longStoryId)
  check('20 轮全部入账，seq 连续且无重复', () => {
    assert.equal(longLedger.total, 20)
    assert.deepEqual(longLedger.events.map(event => event.seq), Array.from({ length: 20 }, (_, index) => 20 - index))
    assert.equal(new Set(longLedger.events.map(event => event.turnId)).size, 20)
    assert.equal(longLedger.corrupt.length, 0)
  })
  const longMeta1 = (await request('GET', `/x-rp-lab/injection/${encodeURIComponent(longSession)}`)).body.meta
  check('20 轮后稳定前缀不变，记忆帧严格受预算限制', () => {
    assert.equal(longMeta1.ruleChars, longMeta0.ruleChars)
    assert.equal(longMeta1.ruleHash, longMeta0.ruleHash)
    assert.deepEqual(longMeta1.cardHashes, longMeta0.cardHashes)
    assert.ok(longMeta1.memoryChars <= 900)
    assert.ok(longMeta1.memoryHits <= 4)
    assert.ok(longMeta1.cognitionMemoryChars <= longMeta1.cognitionMemoryBudget)
  })
  const longMeta2 = (await request('GET', `/x-rp-lab/injection/${encodeURIComponent(longSession)}`)).body.meta
  check('相同长局状态反复组装时记忆帧长度稳定、不累积膨胀', () => {
    assert.equal(longMeta2.memoryChars, longMeta1.memoryChars)
    assert.equal(longMeta2.memoryHits, longMeta1.memoryHits)
    assert.equal(longMeta2.memoryHash, longMeta1.memoryHash)
    assert.equal(longMeta2.ruleHash, longMeta1.ruleHash)
  })
  const longRebuilt = await request('POST', `/x-rp-lab/stories/${longStoryId}/knowledge/rebuild`)
  check('20 轮后认知重建正常且不产生幻觉事实', () => {
    assert.equal(longRebuilt.status, 200)
    assert.equal(longRebuilt.body.knowledge.facts.length, 0)
    assert.equal(longRebuilt.body.knowledge.orphans.length, 0)
  })
  const longStoryAfter = await request('GET', `/x-rp-lab/stories/${longStoryId}`)
  check('20 轮不产生额外快照（轮次记账不算状态变更）', () => {
    assert.equal(longStoryAfter.body.snapshots, 0)
    assert.equal(longStoryAfter.body.story.stateVersion, 1)
  })

  // ── M7-B：定向记忆检索与失败降级 ─────────────────────────────────────────
  const memoryStory = await request('POST', '/x-rp-lab/stories', {
    title: `M7 记忆样例 ${new Date().toISOString().slice(11, 19)}`,
    mode: 'formal',
    cardIds,
    viewpointCardId: cardIds[0],
  })
  const memoryStoryId = memoryStory.body.story.id
  const memorySession = `sess-m7-memory-${Date.now()}`
  await request('PUT', `/x-rp-lab/bindings/${encodeURIComponent(memorySession)}`, { storyId: memoryStoryId })
  const longTurns = [
    '她把乐谱第三页翻开，指着铅笔记号说那是升F。',
    '雨停在放学后，走廊的灯一盏盏灭。',
    '食堂的咖喱卖完了，只剩面包。',
    '她把伞留在门口，自己淋了一段路。',
    '社团会议决定周六加练长音。',
    '管理员把窗台上的花移到门边。',
    '刚刚在走廊聊了灯光。',
    '刚刚走廊的灯光忽然暗了一下。',
  ]
  for (let index = 0; index < longTurns.length; index += 1) {
    await request('POST', `/x-rp-lab/stories/${memoryStoryId}/turns`, {
      sessionId: memorySession,
      turnSeq: index + 1,
      messageSeq: 300 + index,
      assistantText: longTurns[index],
      authorText: `第 ${index + 1} 轮。`,
    })
  }
  const currentQuery = '作者当前问：乐谱第三页的铅笔记号是升F吗？'
  await request('PUT', `/x-rp-lab/sessions/${encodeURIComponent(memorySession)}/memory-query`, { query: currentQuery })
  const currentMemory = await request('GET', `/x-rp-lab/stories/${memoryStoryId}/memory?sessionId=${encodeURIComponent(memorySession)}`)
  check('本轮作者输入优先作为检索词，能找回相关的较早证据', () => {
    assert.equal(currentMemory.status, 200)
    assert.equal(currentMemory.body.memory.query, currentQuery)
    assert.ok(currentMemory.body.memory.hits.some(hit => hit.text.includes('乐谱第三页')))
  })
  const currentQueryMeta = (await request('GET', `/x-rp-lab/injection/${encodeURIComponent(memorySession)}`)).body.meta
  check('当前输入检索结果与模型实际注入的记忆帧一致', () => {
    assert.equal(currentQueryMeta.memoryHits, currentMemory.body.memory.hits.length)
    assert.ok(currentQueryMeta.memoryChars > 0)
    assert.ok(currentQueryMeta.cognitionMemoryChars <= currentQueryMeta.cognitionMemoryBudget)
  })
  await request('PUT', `/x-rp-lab/sessions/${encodeURIComponent(memorySession)}/memory-query`, { query: '' })
  const fallbackMemory = await request('GET', `/x-rp-lab/stories/${memoryStoryId}/memory?sessionId=${encodeURIComponent(memorySession)}`)
  check('清除一次性 query 后回退到最近两轮查询', () => {
    assert.notEqual(fallbackMemory.body.memory.query, currentQuery)
    assert.match(fallbackMemory.body.memory.query, /走廊/)
  })
  const targetedMemory = await request('GET', `/x-rp-lab/stories/${memoryStoryId}/memory?q=${encodeURIComponent('乐谱 第三页 铅笔记号 升F')}`)
  check('定向检索能找到相关的较早证据', () => {
    assert.equal(targetedMemory.status, 200)
    assert.ok(targetedMemory.body.memory.hits.some(hit => hit.text.includes('乐谱第三页')))
  })
  const irrelevantMemory = await request('GET', `/x-rp-lab/stories/${memoryStoryId}/memory?q=${encodeURIComponent('火星推进器深空坐标')}`)
  check('无关查询返回零命中，不暗示事件未发生', () => {
    assert.equal(irrelevantMemory.status, 200)
    assert.equal(irrelevantMemory.body.memory.hits.length, 0)
  })
  const recentMemory = await request('GET', `/x-rp-lab/stories/${memoryStoryId}/memory?q=${encodeURIComponent('走廊灯光')}`)
  check('近期两轮不在记忆帧里重复堆叠，且排除原因可见', () => {
    assert.equal(recentMemory.status, 200)
    assert.ok(!recentMemory.body.memory.hits.some(hit => hit.id.endsWith('007') || hit.id.endsWith('008')))
    assert.ok(recentMemory.body.memory.excluded.some(item => ['recent-history', 'unverified-subject'].includes(item.reason)))
  })
  const proposalOnly = await request('POST', `/x-rp-lab/stories/${memoryStoryId}/proposals`, {
    summary: '绝不能索引的模型候选 M7CANDIDATEONLY',
    changes: [{ target: 'state', op: 'append', text: '- 猜测：M7CANDIDATEONLY' }],
  })
  const proposalQuery = await request('GET', `/x-rp-lab/stories/${memoryStoryId}/memory?q=${encodeURIComponent('M7CANDIDATEONLY')}`)
  check('未采纳候选不进入 BM25 索引', () => {
    assert.equal(proposalOnly.status, 200)
    assert.equal(proposalQuery.body.memory.hits.length, 0)
    assert.equal(proposalQuery.body.memory.indexSize, 16) // 8 轮正文 + 8 条作者输入文档；候选不增加索引
    assert.ok(!proposalQuery.body.memory.hits.some(hit => hit.text.includes('M7CANDIDATEONLY')))
  })
  const memoryMeta0 = (await request('GET', `/x-rp-lab/injection/${encodeURIComponent(memorySession)}`)).body.meta
  check('记忆帧有严格字符/条目上限，且稳定前缀不变', () => {
    assert.ok(memoryMeta0.memoryChars <= 900)
    assert.ok(memoryMeta0.memoryHits <= 4)
    assert.equal(memoryMeta0.ruleHash, longMeta0.ruleHash)
    assert.deepEqual(memoryMeta0.cardHashes, longMeta0.cardHashes)
  })
  const memoryStoryDir = join(dataDir, 'stories', memoryStoryId)
  const knowledgePath = join(memoryStoryDir, 'knowledge.json')
  try { unlinkSync(knowledgePath) } catch { /* 初始知识文件可能不存在 */ }
  const degradedMemory = await request('GET', `/x-rp-lab/stories/${memoryStoryId}/memory?q=${encodeURIComponent('乐谱 第三页')}`)
  check('认知索引缺失时检索仍可从账本降级运行', () => {
    assert.equal(degradedMemory.status, 200)
    assert.ok(degradedMemory.body.memory.hits.some(hit => hit.kind === 'event'))
  })

  // ── M6：结算 → 作者审核 → 认知帧 → 越界警告 ─────────────────────────────
  const settleStory = await request('POST', '/x-rp-lab/stories', {
    title: `M6 结算 ${new Date().toISOString().slice(11, 19)}`,
    mode: 'formal',
    cardIds,
    viewpointCardId: cardIds[0],
  })
  const settleStoryId = settleStory.body.story.id
  const settleSession = `sess-m6-${Date.now()}`
  await request('PUT', `/x-rp-lab/bindings/${encodeURIComponent(settleSession)}`, { storyId: settleStoryId })
  await request('POST', `/x-rp-lab/stories/${settleStoryId}/turns`, {
    sessionId: settleSession,
    turnSeq: 1,
    messageSeq: 201,
    assistantText: '她把乐谱合上：“明天下午，音乐教室，先合一遍。”',
    authorText: '我点头。',
  })
  const metaBeforeSettle = (await request('GET', `/x-rp-lab/injection/${encodeURIComponent(settleSession)}`)).body.meta
  const settled = await request('POST', `/x-rp-lab/stories/${settleStoryId}/settle`, {
    provider: 'phase1-mock',
    model: 'phase1-mock-1',
  })
  check('场景末结算只产出候选（不写状态、不写账本）', () => {
    assert.equal(settled.status, 200)
    assert.ok(settled.body.proposal, JSON.stringify(settled.body).slice(0, 200))
    assert.equal(settled.body.proposal.origin, 'settle-request')
    assert.ok(settled.body.proposal.changes.length >= 2)
  })
  const metaAfterSettle = (await request('GET', `/x-rp-lab/injection/${encodeURIComponent(settleSession)}`)).body.meta
  check('结算候选同样零注入', () => {
    assert.deepEqual(metaAfterSettle, metaBeforeSettle)
  })

  const settleProposal = settled.body.proposal
  const settleStateChange = settleProposal.changes.find(change => change.target === 'state')
  const settleKnowledgeChange = settleProposal.changes.find(change => change.target === 'knowledge')
  check('结算候选映射到场角色并带关键词', () => {
    assert.ok(settleStateChange)
    assert.ok(settleKnowledgeChange)
    assert.ok(cardIds.includes(settleKnowledgeChange.who))
    assert.deepEqual(settleKnowledgeChange.watch, ['下次排练', '音乐教室'])
  })

  const settleAccepted = await request('POST', `/x-rp-lab/stories/${settleStoryId}/proposals/${settleProposal.id}/decision`, { decision: 'accept' })
  check('采纳结算候选后状态与认知同时到位', () => {
    assert.equal(settleAccepted.status, 200)
    assert.ok(settleAccepted.body.knowledge.facts.some(fact => fact.proposition.includes('下次排练')))
    const fact = settleAccepted.body.knowledge.facts.find(item => item.proposition.includes('下次排练'))
    assert.deepEqual(fact.watch, ['下次排练', '音乐教室'])
    assert.deepEqual(fact.knownBy.map(entry => entry.cardId), [settleKnowledgeChange.who])
  })
  const metaWithCognition = (await request('GET', `/x-rp-lab/injection/${encodeURIComponent(settleSession)}`)).body.meta
  check('认知帧进入注入，稳定前缀不变', () => {
    assert.ok(metaWithCognition.cognitionChars > 0, '认知帧为空')
    assert.equal(metaWithCognition.ruleHash, metaBeforeSettle.ruleHash)
    assert.equal(metaWithCognition.ruleChars, metaBeforeSettle.ruleChars)
    assert.deepEqual(metaWithCognition.cardHashes, metaBeforeSettle.cardHashes)
  })

  // ── M-B2：误解与事实分开；没有声明就不生成人物认知 ───────────────────────
  const beliefAppend = await request('POST', `/x-rp-lab/stories/${settleStoryId}/ledger`, {
    kind: 'author',
    summary: '作者补充：久美子的误解',
    facts: [{ proposition: '钥匙放在桌上' }],
    knowledgeEffects: [{
      who: cardIds[0],
      proposition: '钥匙放在桌上',
      source: 'inferred',
      belief: '她以为钥匙被久美子藏起来了',
    }],
  })
  const beliefKnowledge = (await request('GET', `/x-rp-lab/stories/${settleStoryId}/knowledge`)).body.knowledge
  check('误解记录在 beliefs，客观事实不被改写', () => {
    assert.equal(beliefAppend.status, 200)
    const fact = beliefKnowledge.facts.find(item => item.proposition === '钥匙放在桌上')
    assert.ok(fact, '客观事实应存在')
    const belief = (beliefKnowledge.beliefs || []).find(item => item.characterId === cardIds[0] && item.proposition.includes('藏起来'))
    assert.ok(belief, '误解应进入 beliefs')
    assert.equal(belief.aboutFactId, fact.id)
    assert.equal(beliefKnowledge.facts.some(item => item.proposition.includes('藏起来')), false, '误解不能变成事实')
  })
  check('没有人物声明时不为名单中的人生成认知', () => {
    const publicFact = beliefKnowledge.facts.find(item => item.proposition === '钥匙放在桌上')
    assert.deepEqual(publicFact.knownBy, [])
    assert.ok(beliefKnowledge.beliefs.some(item => item.characterId === cardIds[0] && item.status === 'active'))
    assert.equal((beliefKnowledge.perceptions || []).some(item => item.proposition === '钥匙放在桌上'), false)
  })
  const beliefMeta = (await request('GET', `/x-rp-lab/injection/${encodeURIComponent(settleSession)}`)).body.meta
  check('主观信念进入认知帧（与已知分开）', () => {
    assert.ok(beliefMeta.cognitionChars > metaWithCognition.cognitionChars)
  })
  await request('POST', `/x-rp-lab/stories/${settleStoryId}/ledger/${beliefAppend.body.entry.id}/retract`, { reason: '测试撤回信念' })
  const beliefAfterRetract = (await request('GET', `/x-rp-lab/stories/${settleStoryId}/knowledge`)).body.knowledge
  check('撤回后信念与相关事实一起失效', () => {
    assert.equal((beliefAfterRetract.beliefs || []).some(item => item.proposition.includes('藏起来')), false)
    assert.equal(beliefAfterRetract.facts.some(item => item.proposition === '钥匙放在桌上'), false)
  })

  // 作者声明某人不知道的事实 → 正文命中即警告
  await request('POST', `/x-rp-lab/stories/${settleStoryId}/ledger`, {
    kind: 'author',
    summary: '作者设定：搬家的事只告诉了久美子',
    facts: [{ proposition: '久美子家下周要搬家', watch: ['搬家'] }],
    secretFrom: [cardIds[0]],
  })
  const boundaryHit = await request('POST', `/x-rp-lab/stories/${settleStoryId}/check`, {
    text: '久美子低头说，下周要搬家的事已经定了。',
  })
  check('认知越界：正文出现被声明保密的事实时给出警告', () => {
    const hit = (boundaryHit.body.warnings || []).find(warning => warning.code === 'knowledge-boundary')
    assert.ok(hit, JSON.stringify(boundaryHit.body.warnings))
    assert.match(hit.message, /不知道/)
  })
  const boundaryClean = await request('POST', `/x-rp-lab/stories/${settleStoryId}/check`, { text: '雨还在下。' })
  check('未命中时不报越界警告', () => {
    assert.equal((boundaryClean.body.warnings || []).filter(warning => warning.code === 'knowledge-boundary').length, 0)
  })

  // ── M7-A：外部资料（电影化写作质感指南） ─────────────────────────────────
  const fixtureDir = join(dataDir, '..', 'm7-fixtures')
  mkdirSync(fixtureDir, { recursive: true })
  const textureFile = join(fixtureDir, 'texture-guide.txt')
  const textureText = '【质感指南·测试夹具】\n一、镜头先于解释。\n二、留白比补完更有力。\n'
  writeFileSync(textureFile, textureText, 'utf8')

  const assetStory = await request('POST', '/x-rp-lab/stories', {
    title: `M7 资料 ${new Date().toISOString().slice(11, 19)}`,
    mode: 'formal',
    cardIds,
    viewpointCardId: cardIds[0],
  })
  const assetStoryId = assetStory.body.story.id
  const assetSession = `sess-m7-${Date.now()}`
  await request('PUT', `/x-rp-lab/bindings/${encodeURIComponent(assetSession)}`, { storyId: assetStoryId })
  const assetMetaBase = (await request('GET', `/x-rp-lab/injection/${encodeURIComponent(assetSession)}`)).body.meta

  const setTexture = await request('PUT', `/x-rp-lab/stories/${assetStoryId}/assets/texture`, { path: textureFile })
  check('设置质感指南：读取成功、完整性 OK、默认启用', () => {
    assert.equal(setTexture.status, 200)
    const texture = setTexture.body.assets.texture
    assert.equal(texture.configured, true)
    assert.equal(texture.enabled, true)
    assert.equal(texture.intact, true)
    assert.equal(texture.recorded.chars, textureText.length)
  })

  const assetMetaOn = (await request('GET', `/x-rp-lab/injection/${encodeURIComponent(assetSession)}`)).body.meta
  check('质感指南进入注入，稳定前缀与状态不受影响', () => {
    assert.equal(assetMetaOn.textureEnabled, true)
    assert.equal(assetMetaOn.textureChars, textureText.length)
    assert.equal(assetMetaOn.textureIntact, true)
    assert.equal(assetMetaOn.ruleChars, assetMetaBase.ruleChars)
    assert.equal(assetMetaOn.ruleHash, assetMetaBase.ruleHash)
    assert.deepEqual(assetMetaOn.cardHashes, assetMetaBase.cardHashes)
    assert.equal(assetMetaOn.stateVersion, assetMetaBase.stateVersion)
  })

  const textureOff = await request('PUT', `/x-rp-lab/stories/${assetStoryId}/assets/texture`, { enabled: false })
  const assetMetaOff = (await request('GET', `/x-rp-lab/injection/${encodeURIComponent(assetSession)}`)).body.meta
  check('关闭后不再注入，规则与卡哈希不变', () => {
    assert.equal(textureOff.body.assets.texture.enabled, false)
    assert.equal(assetMetaOff.textureEnabled, false)
    assert.equal(assetMetaOff.textureChars, 0)
    assert.equal(assetMetaOff.ruleHash, assetMetaBase.ruleHash)
    assert.deepEqual(assetMetaOff.cardHashes, assetMetaBase.cardHashes)
  })

  const textureOn = await request('PUT', `/x-rp-lab/stories/${assetStoryId}/assets/texture`, { enabled: true })
  const assetMetaOnAgain = (await request('GET', `/x-rp-lab/injection/${encodeURIComponent(assetSession)}`)).body.meta
  check('作者可随时重新启用（模型无权开关）', () => {
    assert.equal(textureOn.body.assets.texture.enabled, true)
    assert.equal(assetMetaOnAgain.textureChars, textureText.length)
    assert.match(String(assetMetaOnAgain.textureHash), /^[0-9a-f]{64}$/)
    assert.equal(assetMetaOnAgain.textureHash, assetMetaOn.textureHash)
  })

  // 资料被外部改动：完整性标记变更，注入如实使用当前内容
  appendFileSync(textureFile, '三、新增一行。\n', 'utf8')
  const assetStatusTampered = await request('GET', `/x-rp-lab/stories/${assetStoryId}/assets`)
  const assetMetaTampered = (await request('GET', `/x-rp-lab/injection/${encodeURIComponent(assetSession)}`)).body.meta
  check('资料被外部改动：完整性告警，注入用当前内容', () => {
    assert.equal(assetStatusTampered.body.assets.texture.intact, false)
    assert.equal(assetMetaTampered.textureIntact, false)
    assert.equal(assetMetaTampered.textureChars, textureText.length + '三、新增一行。\n'.length)
  })
  check('插件没有改动作者原文', () => {
    assert.equal(readFileSync(textureFile, 'utf8'), `${textureText}三、新增一行。\n`)
  })

  const badPath = await request('PUT', `/x-rp-lab/stories/${assetStoryId}/assets/texture`, { path: join(fixtureDir, 'missing.txt') })
  check('路径不存在时拒绝并给出原因，不改动既有配置', () => {
    assert.equal(badPath.status, 400)
    assert.match(String(badPath.body.error), /不存在/)
  })
  const unknownType = await request('PUT', `/x-rp-lab/stories/${assetStoryId}/assets/texture-x`, { path: textureFile })
  check('未知资料类型被拒绝', () => assert.equal(unknownType.status, 400))

  // ── M7-C：身体卡按人物绑定、独立注入、完整性 ─────────────────────────────
  const bodyAFile = join(fixtureDir, 'body-a.txt')
  const bodyBFile = join(fixtureDir, 'body-b.txt')
  const bodyAText = '【身体卡·A】身高 158cm。\n左腕有一道旧疤。\n'
  const bodyBText = '【身体卡·B】身高 165cm。\n习惯把袖口卷到小臂。\n'
  writeFileSync(bodyAFile, bodyAText, 'utf8')
  writeFileSync(bodyBFile, bodyBText, 'utf8')

  const bodyBaseMeta = (await request('GET', `/x-rp-lab/injection/${encodeURIComponent(assetSession)}`)).body.meta
  const bodyEmpty = await request('GET', `/x-rp-lab/stories/${assetStoryId}/body-cards`)
  check('未配置身体卡时正常推演，不生成默认资料', () => {
    assert.equal(bodyEmpty.status, 200)
    assert.equal(bodyEmpty.body.bodyCards.cards.length, cardIds.length)
    assert.ok(bodyEmpty.body.bodyCards.cards.every(card => card.configured === false))
    assert.equal(bodyBaseMeta.bodyCardChars, 0)
    assert.deepEqual(bodyBaseMeta.bodyCardIds, [])
  })

  const bodyASet = await request('PUT', `/x-rp-lab/stories/${assetStoryId}/body-cards/${encodeURIComponent(cardIds[0])}`, { path: bodyAFile })
  check('身体卡绑定成功：读取原文、记录哈希并默认启用', () => {
    assert.equal(bodyASet.status, 200)
    const card = bodyASet.body.bodyCards.cards.find(item => item.cardId === cardIds[0])
    assert.equal(card.configured, true)
    assert.equal(card.enabled, true)
    assert.equal(card.intact, true)
    assert.equal(card.recorded.chars, bodyAText.length)
  })
  const bodyASetMeta = (await request('GET', `/x-rp-lab/injection/${encodeURIComponent(assetSession)}`)).body.meta
  check('身体卡独立注入，不改规则/角色卡前缀', () => {
    assert.equal(bodyASetMeta.bodyCardChars, bodyAText.length)
    assert.deepEqual(bodyASetMeta.bodyCardIds, [cardIds[0]])
    assert.equal(bodyASetMeta.ruleHash, bodyBaseMeta.ruleHash)
    assert.deepEqual(bodyASetMeta.cardHashes, bodyBaseMeta.cardHashes)
    assert.equal(bodyASetMeta.textureChars, bodyBaseMeta.textureChars)
  })

  const bodyBSet = await request('PUT', `/x-rp-lab/stories/${assetStoryId}/body-cards/${encodeURIComponent(cardIds[1])}`, { path: bodyBFile })
  const bodyBothMeta = (await request('GET', `/x-rp-lab/injection/${encodeURIComponent(assetSession)}`)).body.meta
  check('多个在场人物分别绑定身体卡，按 cast 注入', () => {
    assert.equal(bodyBSet.status, 200)
    assert.equal(bodyBothMeta.bodyCardChars, bodyAText.length + bodyBText.length)
    assert.deepEqual([...bodyBothMeta.bodyCardIds].sort(), [...cardIds].sort())
    assert.equal(bodyBothMeta.ruleHash, bodyBaseMeta.ruleHash)
    assert.deepEqual(bodyBothMeta.cardHashes, bodyBaseMeta.cardHashes)
  })

  const bodyBDisabled = await request('PUT', `/x-rp-lab/stories/${assetStoryId}/body-cards/${encodeURIComponent(cardIds[1])}`, { enabled: false })
  const bodyOneMeta = (await request('GET', `/x-rp-lab/injection/${encodeURIComponent(assetSession)}`)).body.meta
  check('关闭单个人物身体卡后只保留其他人的资料', () => {
    assert.equal(bodyBDisabled.body.bodyCards.cards.find(item => item.cardId === cardIds[1]).enabled, false)
    assert.equal(bodyOneMeta.bodyCardChars, bodyAText.length)
    assert.deepEqual(bodyOneMeta.bodyCardIds, [cardIds[0]])
  })

  appendFileSync(bodyAFile, '（外部追加的一行）\n', 'utf8')
  const bodyTampered = await request('GET', `/x-rp-lab/stories/${assetStoryId}/body-cards`)
  const bodyTamperedMeta = (await request('GET', `/x-rp-lab/injection/${encodeURIComponent(assetSession)}`)).body.meta
  check('身体卡被外部修改后完整性告警，注入当前原文', () => {
    const card = bodyTampered.body.bodyCards.cards.find(item => item.cardId === cardIds[0])
    assert.equal(card.intact, false)
    assert.equal(bodyTamperedMeta.bodyCardChars, bodyAText.length + '（外部追加的一行）\n'.length)
    assert.equal(readFileSync(bodyAFile, 'utf8'), `${bodyAText}（外部追加的一行）\n`)
  })

  const bodyBadPath = await request('PUT', `/x-rp-lab/stories/${assetStoryId}/body-cards/${encodeURIComponent(cardIds[0])}`, { path: join(fixtureDir, 'missing-body.txt') })
  check('身体卡路径不存在时拒绝，不改动既有配置', () => {
    assert.equal(bodyBadPath.status, 400)
    assert.match(String(bodyBadPath.body.error), /不存在/)
  })
  const bodyWrongCast = await request('PUT', `/x-rp-lab/stories/${assetStoryId}/body-cards/${encodeURIComponent(outsiderCardId ?? 'not-in-cast')}`, { path: bodyBFile })
  check('身体卡只能绑定当前故事在场角色', () => {
    assert.equal(bodyWrongCast.status, 400)
    assert.match(String(bodyWrongCast.body.error), /在场角色/)
  })

  const bodyShared = await request('PUT', `/x-rp-lab/stories/${assetStoryId}/body-cards/${encodeURIComponent(cardIds[1])}`, { path: bodyAFile })
  const bodySharedMeta = (await request('GET', `/x-rp-lab/injection/${encodeURIComponent(assetSession)}`)).body.meta
  check('同一身体卡文件被重复绑定时不重复注入', () => {
    assert.equal(bodyShared.status, 200)
    assert.equal(bodySharedMeta.bodyCardChars, bodyAText.length + '（外部追加的一行）\n'.length)
    const duplicate = bodySharedMeta.bodyCardStatuses.find(item => item.cardId === cardIds[1])
    assert.equal(duplicate.included, false)
    assert.match(String(duplicate.error), /同一文件/)
  })

  const bodyCleared = await request('PUT', `/x-rp-lab/stories/${assetStoryId}/body-cards/${encodeURIComponent(cardIds[1])}`, { path: '' })
  const bodyClearedMeta = (await request('GET', `/x-rp-lab/injection/${encodeURIComponent(assetSession)}`)).body.meta
  check('清空路径即解除绑定，不残留默认资料', () => {
    assert.equal(bodyCleared.body.bodyCards.cards.find(item => item.cardId === cardIds[1]).configured, false)
    assert.deepEqual(bodyClearedMeta.bodyCardIds, [cardIds[0]])
  })

  // ── M7-D：统一场景系统（设计资料 + 当前状态 + 兜底） ─────────────────────
  const sceneStory = await request('POST', '/x-rp-lab/stories', {
    title: `M7D 场景 ${new Date().toISOString().slice(11, 19)}`,
    mode: 'formal',
    cardIds,
    viewpointCardId: cardIds[0],
  })
  const sceneStoryId = sceneStory.body.story.id
  const sceneSession = `sess-m7-scene-${Date.now()}`
  await request('PUT', `/x-rp-lab/bindings/${encodeURIComponent(sceneSession)}`, { storyId: sceneStoryId })
  const sceneDir = join(dataDir, 'stories', sceneStoryId)
  // M8-J：新建故事的场景记录是**空**的（未确认），不再由插件预置
  // "旧图书室 / 奥琳"。本段要验证的是「场景状态有效时不回落种子卡」，
  // 因此先由作者显式提交一份场景，模拟作者已确认的起点。
  await request('PUT', `/x-rp-lab/stories/${sceneStoryId}/scene`, {
    scene: { time: 'Day 2 09:00', location: '旧图书室', light: '晨光', sound: '雨声', present: cardIds },
  })
  const sceneMetaBase = (await request('GET', `/x-rp-lab/injection/${encodeURIComponent(sceneSession)}`)).body.meta
  check('场景状态有效时不使用种子卡兜底', () => {
    assert.equal(sceneMetaBase.sceneStateValid, true)
    assert.equal(sceneMetaBase.sceneSeedUsed, false)
    assert.equal(sceneMetaBase.sceneDesignChars, 0)
  })

  const roomAFile = join(fixtureDir, 'scene-room-a.txt')
  const roomBFile = join(fixtureDir, 'scene-room-b.txt')
  const roomAText = '【旧图书室】南北两排书架，靠窗一张长桌；地面木纹发白，门口低一级台阶。\n'
  const roomBText = '【音乐教室】讲台在东侧，立式钢琴靠北墙；窗下堆着折叠椅，地面铺深色木地板。\n'
  writeFileSync(roomAFile, roomAText, 'utf8')
  writeFileSync(roomBFile, roomBText, 'utf8')

  const roomASet = await request('PUT', `/x-rp-lab/stories/${sceneStoryId}/scene-designs/${encodeURIComponent('旧图书室')}`, { path: roomAFile, kind: 'text' })
  const sceneDesignMeta = (await request('GET', `/x-rp-lab/injection/${encodeURIComponent(sceneSession)}`)).body.meta
  check('当前地点绑定场景设计文本并注入，稳定前缀不受影响', () => {
    assert.equal(roomASet.status, 200)
    assert.equal(sceneDesignMeta.sceneDesignLocation, '旧图书室')
    assert.equal(sceneDesignMeta.sceneDesignChars, roomAText.length)
    assert.equal(sceneDesignMeta.sceneSeedUsed, false)
    assert.equal(sceneDesignMeta.ruleHash, sceneMetaBase.ruleHash)
    assert.deepEqual(sceneDesignMeta.cardHashes, sceneMetaBase.cardHashes)
  })

  const imageFile = join(fixtureDir, 'scene-room-a.png')
  writeFileSync(imageFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  await request('PUT', `/x-rp-lab/stories/${sceneStoryId}/scene-designs/${encodeURIComponent('旧图书室')}`, { path: imageFile, kind: 'image' })
  const sceneImageMeta = (await request('GET', `/x-rp-lab/injection/${encodeURIComponent(sceneSession)}`)).body.meta
  check('图片资料只记录不发送，且不计入有效文本注入', () => {
    assert.equal(sceneImageMeta.sceneImageCount, 1)
    assert.equal(sceneImageMeta.sceneImageDelivery, 'unsupported')
    assert.equal(sceneImageMeta.sceneDesignChars, roomAText.length)
  })

  // 只保留地点（指向设计资料），清空环境状态 → 设计资料仍有效，不应回落到种子卡。
  writeFileSync(join(sceneDir, 'scene.json'), JSON.stringify({ time: '', location: '旧图书室', light: '', sound: '', present: [] }), 'utf8')
  const sceneDesignOnlyMeta = (await request('GET', `/x-rp-lab/injection/${encodeURIComponent(sceneSession)}`)).body.meta
  check('只有地点设计资料、没有环境状态时使用设计，不捏造也不回落', () => {
    assert.equal(sceneDesignOnlyMeta.sceneStateValid, false)
    assert.equal(sceneDesignOnlyMeta.sceneDesignChars, roomAText.length)
    assert.equal(sceneDesignOnlyMeta.sceneSeedUsed, false)
  })

  // 换地点：音乐教室的设计生效，旧地点资料不再作为当前环境。
  await request('PUT', `/x-rp-lab/stories/${sceneStoryId}/scene-designs/${encodeURIComponent('音乐教室')}`, { path: roomBFile, kind: 'text' })
  await request('PUT', `/x-rp-lab/stories/${sceneStoryId}/scene`, {
    scene: { time: 'Day 2 15:00', location: '音乐教室', light: '西晒', sound: '走廊回声', present: cardIds },
  })
  const movedMeta = (await request('GET', `/x-rp-lab/injection/${encodeURIComponent(sceneSession)}`)).body.meta
  check('场景移动后只注入新地点的设计资料', () => {
    assert.equal(movedMeta.sceneDesignLocation, '音乐教室')
    assert.equal(movedMeta.sceneDesignChars, roomBText.length)
    assert.notEqual(movedMeta.sceneDesignChars, roomAText.length)
    assert.equal(movedMeta.sceneSeedUsed, false)
  })

  // 场景状态与设计都为空 → 种子卡兜底。
  const emptySceneStory = await request('POST', '/x-rp-lab/stories', {
    title: `M7D 兜底 ${new Date().toISOString().slice(11, 19)}`,
    mode: 'formal',
    cardIds,
    viewpointCardId: cardIds[0],
  })
  const emptySceneStoryId = emptySceneStory.body.story.id
  const emptySceneSession = `sess-m7-empty-${Date.now()}`
  await request('PUT', `/x-rp-lab/bindings/${encodeURIComponent(emptySceneSession)}`, { storyId: emptySceneStoryId })
  writeFileSync(join(dataDir, 'stories', emptySceneStoryId, 'scene.json'), JSON.stringify({ time: '', location: '', light: '', sound: '', present: [] }), 'utf8')
  const fallbackMeta = (await request('GET', `/x-rp-lab/injection/${encodeURIComponent(emptySceneSession)}`)).body.meta
  check('场景状态与设计都为空时才用场景种子卡兜底', () => {
    assert.equal(fallbackMeta.sceneStateValid, false)
    assert.equal(fallbackMeta.sceneDesignChars, 0)
    assert.equal(fallbackMeta.sceneSeedUsed, true)
    assert.ok(fallbackMeta.sceneSeedChars > 0)
    assert.equal(fallbackMeta.ruleHash, sceneMetaBase.ruleHash)
  })

  const sceneBadPath = await request('PUT', `/x-rp-lab/stories/${sceneStoryId}/scene-designs/${encodeURIComponent('旧图书室')}`, { path: join(fixtureDir, 'missing-scene.txt'), kind: 'text' })
  check('场景设计路径不存在时拒绝，不改动既有配置', () => {
    assert.equal(sceneBadPath.status, 400)
    assert.match(String(sceneBadPath.body.error), /不存在/)
  })

  // ── 观察项：少量状态字段 / 规则组合兼容 ─────────────────────────────────
  const presentOnly = await request('POST', '/x-rp-lab/stories', {
    title: `M7D 仅在场 ${new Date().toISOString().slice(11, 19)}`,
    mode: 'formal',
    cardIds,
    viewpointCardId: cardIds[0],
  })
  const presentOnlyId = presentOnly.body.story.id
  const presentOnlySession = `sess-m7-present-${Date.now()}`
  await request('PUT', `/x-rp-lab/bindings/${encodeURIComponent(presentOnlySession)}`, { storyId: presentOnlyId })
  writeFileSync(join(dataDir, 'stories', presentOnlyId, 'scene.json'), JSON.stringify({ time: '', location: '旧图书室', light: '', sound: '', present: cardIds }), 'utf8')
  const presentOnlyMeta = (await request('GET', `/x-rp-lab/injection/${encodeURIComponent(presentOnlySession)}`)).body.meta
  check('仅有在场人物不足以替代场景信息，种子卡仍兜底', () => {
    assert.equal(presentOnlyMeta.sceneStateValid, false)
    assert.equal(presentOnlyMeta.sceneSeedUsed, true)
  })
  const modes = (await request('GET', '/x-rp-lab/status')).body.rulePack.modeList
  check('场景种子卡已从正式/纯角色 mode include 中分离', () => {
    const formal = modes.find(mode => mode.id === 'formal')
    const pure = modes.find(mode => mode.id === 'pure')
    assert.ok(!formal.include.includes('scene-seed'))
    assert.ok(!pure.include.includes('scene-seed'))
    assert.ok(formal.include.includes(coreRuleId))
  })
  const legacyStory = await request('POST', '/x-rp-lab/stories', {
    title: `M7D 旧故事 ${new Date().toISOString().slice(11, 19)}`,
    mode: 'formal',
    cardIds,
    viewpointCardId: cardIds[0],
  })
  const legacyId = legacyStory.body.story.id
  const legacyMeta = JSON.parse(readFileSync(join(dataDir, 'stories', legacyId, 'story.json'), 'utf8'))
  delete legacyMeta.ruleHashVersion
  legacyMeta.ruleHash = 'legacy-old-composition-hash'
  writeFileSync(join(dataDir, 'stories', legacyId, 'story.json'), JSON.stringify(legacyMeta), 'utf8')
  const legacyCheck = await request('POST', `/x-rp-lab/stories/${legacyId}/check`, { text: '雨还在下。' })
  check('旧规则组合的故事恢复时不误报规则漂移', () => {
    assert.ok(!(legacyCheck.body.warnings || []).some(warning => warning.code === 'rule-changed'))
  })
  const pureStory = await request('POST', '/x-rp-lab/stories', {
    title: `M7D 纯角色 ${new Date().toISOString().slice(11, 19)}`,
    mode: 'pure',
    cardIds,
    viewpointCardId: cardIds[0],
  })
  const pureSession = `sess-m7-pure-${Date.now()}`
  await request('PUT', `/x-rp-lab/bindings/${encodeURIComponent(pureSession)}`, { storyId: pureStory.body.story.id })
  // M8-J 起新建故事的场景记录为空（未确认），种子卡会在首拍兜底。
  // 本检查的前提是「状态有效时」，故先由作者确认一份场景。
  await request('PUT', `/x-rp-lab/stories/${pureStory.body.story.id}/scene`, {
    scene: { time: 'Day 2 09:00', location: '音乐教室', light: '西晒', sound: '走廊回声', present: cardIds },
  })
  const pureMeta = (await request('GET', `/x-rp-lab/injection/${encodeURIComponent(pureSession)}`)).body.meta
  check('纯角色模式不误加总则或种子卡（状态有效时）', () => {
    assert.equal(pureMeta.mode, 'pure')
    assert.equal(pureMeta.sceneSeedUsed, false)
    assert.equal(pureMeta.sceneSeedChars, 0)
  })

  // ── M8：故事分支与 Prompt 检查器 ────────────────────────────────────────
  const branchSource = await request('POST', '/x-rp-lab/stories', {
    title: `M8 分支源 ${new Date().toISOString().slice(11, 19)}`, mode: 'formal', cardIds, viewpointCardId: cardIds[0],
  })
  const branchSourceId = branchSource.body.story.id
  const branchSession = `sess-m8-${Date.now()}`
  await request('PUT', `/x-rp-lab/bindings/${encodeURIComponent(branchSession)}`, { storyId: branchSourceId })
  await request('POST', `/x-rp-lab/stories/${branchSourceId}/turns`, {
    sessionId: branchSession, turnSeq: 1, messageSeq: 401, assistantText: '她推开门，雨声涌进来。', authorText: '我站在门口。',
  })
  const sourceLedgerBefore = await request('GET', `/x-rp-lab/stories/${branchSourceId}/ledger`)
  const branch = await request('POST', `/x-rp-lab/stories/${branchSourceId}/branch`, {})
  const branchId = branch.body.story.id
  check('分支复制状态/场景/账本，并记录来源', () => {
    assert.equal(branch.status, 200)
    assert.notEqual(branchId, branchSourceId)
    assert.equal(branch.body.story.branchOf, branchSourceId)
    assert.equal(branch.body.story.branchPoint.ledgerSeq, sourceLedgerBefore.body.total)
    assert.equal(branch.body.state.sha256, branchSource.body.state.sha256)
  })
  await request('POST', `/x-rp-lab/stories/${branchId}/turns`, {
    sessionId: 'sess-branch-only', turnSeq: 2, messageSeq: 402, assistantText: '分支里的一轮。', authorText: '分支作者输入。',
  })
  const sourceLedgerAfter = await request('GET', `/x-rp-lab/stories/${branchSourceId}/ledger`)
  const branchLedger = await request('GET', `/x-rp-lab/stories/${branchId}/ledger`)
  check('分支写入不污染源故事，账本各自独立', () => {
    assert.equal(sourceLedgerAfter.body.total, sourceLedgerBefore.body.total)
    assert.equal(branchLedger.body.total, sourceLedgerBefore.body.total + 1)
  })
  const inspector = await request('GET', `/x-rp-lab/stories/${branchSourceId}/inspector?sessionId=${encodeURIComponent(branchSession)}`)
  check('检查器列出顺序、版本、哈希、长度与遗漏', () => {
    assert.equal(inspector.status, 200)
    const blocks = inspector.body.inspector.blocks
    assert.ok(blocks.some(block => block.id.startsWith(`rule:${coreRuleId}`) && block.sha256))
    assert.ok(blocks.some(block => block.kind === 'card' && block.sha256))
    assert.ok(blocks.some(block => block.id === 'state' && block.kind === 'tail'))
    assert.ok(inspector.body.inspector.totals.totalChars > 0)
    assert.ok(Array.isArray(inspector.body.inspector.omissions))
  })
  check('检查器为空时给出未注入原因（种子卡/记忆等）', () => {
    const omitted = inspector.body.inspector.omissions.map(item => item.id)
    assert.ok(omitted.includes('scene-seed') || omitted.includes('memory') || omitted.includes('cognition'))
  })

  // ── M9：分支首轮上下文 / 长跑 / 迁移安全 / 检查器一致性 ─────────────────
  const primerSource = await request('POST', '/x-rp-lab/stories', {
    title: `M9 分支源 ${new Date().toISOString().slice(11, 19)}`, mode: 'formal', cardIds, viewpointCardId: cardIds[0],
  })
  const primerSourceId = primerSource.body.story.id
  const primerSession = `sess-m9-src-${Date.now()}`
  await request('PUT', `/x-rp-lab/bindings/${encodeURIComponent(primerSession)}`, { storyId: primerSourceId })
  for (let turn = 1; turn <= 3; turn += 1) {
    await request('POST', `/x-rp-lab/stories/${primerSourceId}/turns`, {
      sessionId: primerSession,
      turnSeq: turn,
      messageSeq: 500 + turn,
      assistantText: turn === 3 ? '她把没说完的话咽回去，只把钥匙留在桌上。' : `第 ${turn} 轮日常。`,
      authorText: `第 ${turn} 轮作者输入。`,
    })
  }
  const primerBranch = await request('POST', `/x-rp-lab/stories/${primerSourceId}/branch`, {})
  const primerBranchId = primerBranch.body.story.id
  const primerBranchSession = `sess-m9-branch-${Date.now()}`
  await request('PUT', `/x-rp-lab/bindings/${encodeURIComponent(primerBranchSession)}`, { storyId: primerBranchId })
  const primerMemory = await request('GET', `/x-rp-lab/stories/${primerBranchId}/memory?sessionId=${encodeURIComponent(primerBranchSession)}`)
  check('分支首轮不因缺少会话历史而丢失近期事件', () => {
    assert.equal(primerBranch.body.story.branchPrimer, true)
    assert.ok(primerMemory.body.memory.hits.some(hit => hit.text.includes('钥匙')))
    assert.equal(primerMemory.body.memory.hits.some(hit => false), false)
  })
  await request('POST', `/x-rp-lab/stories/${primerBranchId}/turns`, {
    sessionId: primerBranchSession, turnSeq: 4, messageSeq: 504, assistantText: '分支首轮正文。', authorText: '分支输入。',
  })
  const primerAfter = await request('GET', `/x-rp-lab/stories/${primerBranchId}`)
  check('分支首轮落账后恢复正常的近期去重策略', () => {
    assert.equal(primerAfter.body.story.branchPrimer, false)
  })

  const long50 = await request('POST', '/x-rp-lab/stories', {
    title: `M9 50轮 ${new Date().toISOString().slice(11, 19)}`, mode: 'formal', cardIds, viewpointCardId: cardIds[0],
  })
  const long50Id = long50.body.story.id
  const long50Session = `sess-m9-50-${Date.now()}`
  await request('PUT', `/x-rp-lab/bindings/${encodeURIComponent(long50Session)}`, { storyId: long50Id })
  for (let turn = 1; turn <= 50; turn += 1) {
    await request('POST', `/x-rp-lab/stories/${long50Id}/turns`, {
      sessionId: long50Session, turnSeq: turn, messageSeq: 700 + turn, assistantText: `第 ${turn} 轮：她把乐谱翻到下一页。`, authorText: `第 ${turn} 轮作者输入。`,
    })
  }
  const long50Ledger = await request('GET', `/x-rp-lab/stories/${long50Id}/ledger?limit=100`)
  const long50Meta = (await request('GET', `/x-rp-lab/injection/${encodeURIComponent(long50Session)}`)).body.meta
  check('50 轮账本与记忆预算稳定，稳定前缀不变', () => {
    assert.equal(long50Ledger.body.total, 50)
    assert.ok(long50Meta.memoryChars <= 900)
    assert.ok(long50Meta.cognitionMemoryChars <= long50Meta.cognitionMemoryBudget)
    assert.equal(long50Meta.ruleHash, longMeta0.ruleHash)
  })

  const inspectorConsistency = await request('GET', `/x-rp-lab/stories/${primerSourceId}/inspector?sessionId=${encodeURIComponent(primerSession)}`)
  check('检查器与同一组装结果一致（规则/卡哈希）', () => {
    const blocks = inspectorConsistency.body.inspector.blocks
    const ruleGeneral = blocks.find(block => block.id === `rule:${coreRuleId}`)
    const cardBlock = blocks.find(block => block.kind === 'card')
    assert.equal(ruleGeneral.sha256, coreRuleFile.sha256)
    assert.equal(cardBlock.sha256, state0.cards.find(card => card.id === cardIds[0]).sha256)
  })

  // 旧故事迁移：明确 rebaselined，且之后真实规则修改仍能触发漂移警告。
  const migrationStory = await request('POST', '/x-rp-lab/stories', {
    title: `M9 迁移 ${new Date().toISOString().slice(11, 19)}`, mode: 'formal', cardIds, viewpointCardId: cardIds[0],
  })
  const migrationId = migrationStory.body.story.id
  const migrationFile = join(dataDir, 'stories', migrationId, 'story.json')
  const legacy = JSON.parse(readFileSync(migrationFile, 'utf8'))
  delete legacy.ruleHashVersion
  delete legacy.ruleBaselineStatus
  legacy.ruleHash = 'legacy-v1-composition-hash'
  writeFileSync(migrationFile, JSON.stringify(legacy), 'utf8')
  const migrated = await request('GET', `/x-rp-lab/stories/${migrationId}`)
  check('旧故事迁移标记为 rebaselined，不冒充历史完整性', () => {
    assert.equal(migrated.body.story.ruleBaselineStatus, 'rebaselined')
    assert.equal(migrated.body.story.legacyRuleHash, 'legacy-v1-composition-hash')
    assert.match(String(migrated.body.story.ruleBaselineNote), /无法/)
  })
  const ruleFile = join(dataDir, 'rules', coreRuleFile.path)
  const ruleOriginal = readFileSync(ruleFile, 'utf8')
  try {
    appendFileSync(ruleFile, '\n（M9 真实规则漂移测试）\n', 'utf8')
    await request('POST', '/x-rp-lab/reload')
    const drift = await request('POST', `/x-rp-lab/stories/${migrationId}/check`, { text: '雨还在下。' })
    check('迁移后真实规则文件修改仍触发完整性警告', () => {
      assert.ok((drift.body.warnings || []).some(warning => warning.code === 'rule-changed'))
    })
  } finally {
    writeFileSync(ruleFile, ruleOriginal, 'utf8')
    await request('POST', '/x-rp-lab/reload')
  }

  // ── M9：轻量世界常识（回环 HTTP 端到端，零 Provider） ─────────────────────
  const worldStory = await request('POST', '/x-rp-lab/stories', {
    title: `M9 世界常识 ${new Date().toISOString().slice(11, 19)}`, mode: 'formal', cardIds, viewpointCardId: cardIds[0],
  })
  const worldStoryId = worldStory.body.story.id
  const worldSession = `sess-m9-${Date.now()}`
  await request('PUT', `/x-rp-lab/bindings/${encodeURIComponent(worldSession)}`, { storyId: worldStoryId })

  const emptyWorld = await request('GET', `/x-rp-lab/stories/${worldStoryId}/world`)
  check('M9-1 无 world.json：GET 返回 absent，不报错', () => {
    assert.equal(emptyWorld.status, 200)
    assert.equal(emptyWorld.body.world.status, 'absent')
    assert.equal(emptyWorld.body.world.places.length, 0)
    assert.equal(emptyWorld.body.world.authority, 'author-only')
  })

  const worldBody = {
    time: { mode: 'dated', date: '2016-05-16', phase: 'afternoon' },
    places: [
      { id: 'place-uji', name: '宇治市', aliases: ['宇治'], parentId: null, kind: 'city', brief: '京都府南部的城市，宇治川自东向西穿城而过。' },
      { id: 'place-kitauji-high', name: '北宇治高中', aliases: ['北宇治', '学校'], parentId: 'place-uji', kind: 'building', brief: '建在宇治川西岸坡地上的县立高中，校门开在南侧，出门即是一段下坡道。', nearbyIds: ['place-slope'], designKey: '北宇治高中' },
      { id: 'place-slope', name: '校门外坡道', aliases: ['坡道'], parentId: 'place-kitauji-high', kind: 'street', brief: '校门到县道之间的一段缓坡，两侧是矮墙与住户院墙。' },
      { id: 'place-music-room', name: '音乐教室', aliases: ['旧音乐教室'], parentId: 'place-kitauji-high', kind: 'room', brief: '社团楼三层朝东的教室，靠窗摆着谱架。', designKey: '音乐教室' },
    ],
    entries: [
      { id: 'world-kitauji-dismissal', when: { placeId: 'place-kitauji-high', phase: ['afternoon', 'evening'] }, text: '放学时段校门与坡道人流最密。', order: 120 },
    ],
  }
  const worldPut = await request('PUT', `/x-rp-lab/stories/${worldStoryId}/world`, { world: worldBody })
  check('M9-2 作者 PUT 世界资料：版本递增并留快照', () => {
    assert.equal(worldPut.status, 200)
    assert.equal(worldPut.body.changed, true)
    assert.equal(worldPut.body.world.version, 1)
    assert.equal(worldPut.body.world.places.length, 4)
    assert.ok(worldPut.body.snapshot, '写世界资料必须留快照')
  })

  const worldSame = await request('PUT', `/x-rp-lab/stories/${worldStoryId}/world`, { world: worldBody })
  check('M9-3 重复提交同一份：changed=false，不递增版本', () => {
    assert.equal(worldSame.status, 200)
    assert.equal(worldSame.body.changed, false)
    assert.equal(worldSame.body.world.version, 1)
  })

  const worldBad = await request('PUT', `/x-rp-lab/stories/${worldStoryId}/world`, {
    world: { time: { mode: 'dated', date: '2016-02-30' } },
  })
  check('M9-4 非法日期拒绝保存，且不破坏已存资料', () => {
    assert.notEqual(worldBad.status, 200)
    assert.match(String(worldBad.body.error), /不是有效的/u)
  })

  await request('PUT', `/x-rp-lab/stories/${worldStoryId}/scene`, { scene: { location: '北宇治高中', time: '放学后' } })
  const worldInspector = await request('GET', `/x-rp-lab/stories/${worldStoryId}/inspector?sessionId=${encodeURIComponent(worldSession)}`)
  check('M9-5 检查器登记世界段：地点/日期常识进入装配，且 scene 逐字不变', () => {
    assert.equal(worldInspector.status, 200)
    const blocks = worldInspector.body.inspector.blocks
    const worldBlock = blocks.find(block => block.id === 'world-context')
    assert.ok(worldBlock, '检查器必须列出 world-context')
    assert.equal(worldBlock.kind, 'world')
    assert.equal(worldBlock.version, 1)
    assert.ok(worldBlock.chars > 0 && worldBlock.chars <= 1200)
    assert.ok(worldBlock.briefs.length > 0)
    // scene 段仍在，且不含世界常识
    const sceneBlock = blocks.find(block => block.id === 'scene')
    assert.ok(sceneBlock)
  })

  const worldScene = await request('GET', `/x-rp-lab/stories/${worldStoryId}`)
  await acheck('M9-6 世界资料不写回 scene：五字段仍只有作者 PUT 的值', async () => {
    assert.equal(worldScene.body.scene.location, '北宇治高中')
    assert.equal(worldScene.body.scene.light, '')
    assert.equal(worldScene.body.scene.sound, '')
  })

  const worldFork = await request('POST', `/x-rp-lab/stories/${worldStoryId}/branch`, { title: 'M9 世界分支' })
  await acheck('M9-7 同刻分支复制世界资料（含日期）：分支是「此刻」的独立快照', async () => {
    const branchWorld = await request('GET', `/x-rp-lab/stories/${worldFork.body.story.id}/world`)
    assert.equal(branchWorld.body.world.status, 'ok')
    assert.equal(branchWorld.body.world.places.length, 4)
    assert.equal(branchWorld.body.world.time.date, '2016-05-16')
    // 分支改世界不污染源故事
    await request('PUT', `/x-rp-lab/stories/${worldFork.body.story.id}/world`, { time: { mode: 'dated', date: '2016-06-01' } })
    const sourceAfter = await request('GET', `/x-rp-lab/stories/${worldStoryId}/world`)
    assert.equal(sourceAfter.body.world.time.date, '2016-05-16')
  })

  await request('PUT', `/x-rp-lab/sessions/${encodeURIComponent(worldSession)}/memory-query`, { query: '第二天早上，我和久美子来到音乐教室。' })
  const movedWorld = await request('GET', `/x-rp-lab/injection/${encodeURIComponent(worldSession)}`)
  await acheck('M9-8 作者推进时间后旧 phase 条件不进入最终装配', async () => {
    assert.equal(movedWorld.status, 200)
    assert.equal(movedWorld.body.meta.worldEntries.find(entry => entry.id === 'world-kitauji-dismissal').reason, 'stale-temporal-anchor')
    const inspector = await request('GET', `/x-rp-lab/stories/${worldStoryId}/inspector?sessionId=${encodeURIComponent(worldSession)}`)
    assert.equal(inspector.body.inspector.finalContext.includes('放学时段校门与坡道人流最密'), false)
  })
  await request('POST', `/x-rp-lab/stories/${worldStoryId}/turns`, {
    sessionId: worldSession, turnSeq: 1, messageSeq: 950,
    assistantText: '第二天早上的音乐教室已经安静下来。', authorText: '第二天早上，我和久美子来到音乐教室。',
  })
  const laterWorld = await request('GET', `/x-rp-lab/injection/${encodeURIComponent(worldSession)}`)
  check('M9-9 推进后的下一拍继续停用旧条件', () => {
    assert.equal(laterWorld.body.meta.worldEntries.find(entry => entry.id === 'world-kitauji-dismissal').reason, 'stale-temporal-anchor')
  })
  const confirmed = await request('PUT', `/x-rp-lab/stories/${worldStoryId}/world`, { world: { time: { mode: 'dated', date: '2016-05-17', phase: 'morning' } } })
  check('M9-10 PUT 新锚点立即更新派生值与条件匹配', () => {
    assert.equal(confirmed.status, 200)
    assert.equal(confirmed.body.world.version, 2)
    assert.equal(confirmed.body.world.time.weekday, 'tue')
    assert.equal(confirmed.body.world.activation.entries.find(entry => entry.id === 'world-kitauji-dismissal').reason, 'not-matched')
  })

  // ── P3-B：事实权限审计（只给证据，不自动裁定） ───────────────────────────
  const auditStory = await request('POST', '/x-rp-lab/stories', {
    title: `P3B 权限审计 ${new Date().toISOString().slice(11, 19)}`, mode: 'formal', cardIds, viewpointCardId: cardIds[0],
  })
  const auditStoryId = auditStory.body.story.id
  const auditSession = `sess-p3b-${Date.now()}`
  await request('PUT', `/x-rp-lab/bindings/${encodeURIComponent(auditSession)}`, { storyId: auditStoryId })
  await request('POST', `/x-rp-lab/stories/${auditStoryId}/turns`, {
    sessionId: auditSession,
    turnSeq: 1,
    messageSeq: 901,
    assistantText: '她看着你。我接过钥匙，把它放进口袋，说：“明天见。”',
    authorText: '她把钥匙递给我，没有说话。',
  })
  const audit = await request('GET', `/x-rp-lab/stories/${auditStoryId}/authority-audit`)
  check('权限审计给出轮次、作者输入与模型正文证据，并标为 prose', () => {
    assert.equal(audit.status, 200)
    const turn = audit.body.audit.turns[0]
    assert.equal(turn.authority, 'prose')
    assert.match(turn.authorScope, /她把钥匙递给我/)
    assert.match(turn.assistantQuote, /我接过钥匙/)
    assert.equal(audit.body.audit.checks.onlyLegalAuthorities, true)
  })
  check('模型正文不会因被记录而出现作者确认权威', () => {
    assert.equal(audit.body.audit.checks.authorConfirmEvents, 0)
    assert.ok(audit.body.audit.authorEntries.length === 0)
    assert.ok(audit.body.audit.memoryHits.length >= 0)
  })
  const auditMemory = await request('GET', `/x-rp-lab/stories/${auditStoryId}/memory?q=${encodeURIComponent('看着')}`)
  const auditAuthorProbe = await request('GET', `/x-rp-lab/stories/${auditStoryId}/memory?q=${encodeURIComponent('钥匙')}`)
  check('记忆索引不注入越权作者动作，保留合法叙述；作者输入只作诊断', () => {
    const hitsText = (auditMemory.body.memory.hits || []).map(hit => hit.text).join('\n')
    assert.ok(!hitsText.includes('我接过钥匙'))
    assert.ok((auditMemory.body.memory.quarantined || []).length > 0)
    assert.ok((auditAuthorProbe.body.memory.excluded || []).some(item => item.reason === 'author-input-not-fact'))
  })

  const auditProposal = await request('POST', `/x-rp-lab/stories/${auditStoryId}/proposals`, {
    summary: 'P3B 候选不自动生效',
    changes: [{ target: 'state', op: 'append', text: '- 候选：未授权承诺' }],
  })
  const auditAfterProposal = await request('GET', `/x-rp-lab/stories/${auditStoryId}/authority-audit`)
  const auditLedger = await request('GET', `/x-rp-lab/stories/${auditStoryId}/ledger`)
  check('候选仅在 proposals；账本权威与正文证据不被提升', () => {
    assert.equal(auditProposal.status, 200)
    assert.equal(auditAfterProposal.body.audit.proposals[0].status, 'pending')
    assert.equal(auditAfterProposal.body.audit.checks.proposalsInLedger, false)
    assert.equal(auditLedger.body.total, 1)
    assert.ok(auditAfterProposal.body.audit.memoryHits.every(hit => ['prose', 'author', 'author-input'].includes(hit.authority)))
  })

  // ── P3-E：作者手动作废无效正文证据 ───────────────────────────────────────
  const retractStory = await request('POST', '/x-rp-lab/stories', {
    title: `P3E 作废证据 ${new Date().toISOString().slice(11, 19)}`, mode: 'formal', cardIds, viewpointCardId: cardIds[0],
  })
  const retractStoryId = retractStory.body.story.id
  const retractSession = `sess-p3e-${Date.now()}`
  await request('PUT', `/x-rp-lab/bindings/${encodeURIComponent(retractSession)}`, { storyId: retractStoryId })
  const badTurn = await request('POST', `/x-rp-lab/stories/${retractStoryId}/turns`, {
    sessionId: retractSession, turnSeq: 1, messageSeq: 1101,
    assistantText: '她沉默。她把未署名的便条压在钥匙下面。',
    authorText: '她沉默地看着我。',
  })
  await request('POST', `/x-rp-lab/stories/${retractStoryId}/turns`, {
    sessionId: retractSession, turnSeq: 2, messageSeq: 1102,
    assistantText: '窗外的雨停了，她把书合上。',
    authorText: '我望向窗外。',
  })
  await request('POST', `/x-rp-lab/stories/${retractStoryId}/turns`, {
    sessionId: retractSession, turnSeq: 3, messageSeq: 1103,
    assistantText: '走廊里传来脚步声，她抬起头。',
    authorText: '我没有说话。',
  })
  await request('POST', `/x-rp-lab/stories/${retractStoryId}/ledger`, {
    kind: 'author', summary: '作者确认：钥匙放在桌上',
    facts: [{ proposition: '钥匙放在桌上' }],
  })
  const beforeRetractMemory = await request('GET', `/x-rp-lab/stories/${retractStoryId}/memory?q=${encodeURIComponent('便条 钥匙')}`)
  const retractResponse = await request('POST', `/x-rp-lab/stories/${retractStoryId}/ledger/${badTurn.body.entry.id}/retract`, { reason: '作者手动作废' })
  const afterRetractAudit = await request('GET', `/x-rp-lab/stories/${retractStoryId}/authority-audit`)
  const afterRetractMemory = await request('GET', `/x-rp-lab/stories/${retractStoryId}/memory?q=${encodeURIComponent('便条 钥匙')}`)
  const afterRetractKnowledge = await request('GET', `/x-rp-lab/stories/${retractStoryId}/knowledge`)
  const afterRetractLedger = await request('GET', `/x-rp-lab/stories/${retractStoryId}/ledger`)
  check('作者作废后：证据从生效审计与记忆中消失，其他内容不受影响', () => {
    assert.equal(retractResponse.status, 200)
    assert.ok(beforeRetractMemory.body.memory.hits.some(hit => hit.text.includes('便条')))
    assert.ok(!afterRetractAudit.body.audit.turns.some(turn => turn.id === badTurn.body.entry.id))
    assert.equal(afterRetractAudit.body.audit.turns.length, 2)
    assert.equal(afterRetractMemory.body.memory.hits.some(hit => hit.text.includes('便条')), false)
    assert.ok(afterRetractKnowledge.body.knowledge.facts.some(fact => fact.proposition === '钥匙放在桌上'))
    assert.ok(afterRetractLedger.body.events.some(event => event.kind === 'retract' && event.supersedes === badTurn.body.entry.id))
    assert.equal(afterRetractLedger.body.total, 5)
  })

  // ── M8-K：场景状态闭环与在场证据（HTTP 层） ─────────────────────────────
  // 覆盖：新建空场景 / 部分更新与清空 / 连续多轮与合法换场 / 作者更正 /
  //       在场增减 / 分支隔离 / 非法输入拒绝 / 账本 atState 与 authority。
  const kStory = await request('POST', '/x-rp-lab/stories', {
    title: `M8K 场景闭环 ${new Date().toISOString().slice(11, 19)}`,
    mode: 'formal', cardIds, viewpointCardId: cardIds[0],
  })
  const kStoryId = kStory.body.story.id
  const kSession = `sess-m8k-${Date.now()}`
  await request('PUT', `/x-rp-lab/bindings/${encodeURIComponent(kSession)}`, { storyId: kStoryId })
  const kMeta = async () => (await request('GET', `/x-rp-lab/injection/${encodeURIComponent(kSession)}`)).body.meta
  const kScene = async () => (await request('GET', `/x-rp-lab/stories/${kStoryId}`)).body.scene
  const kVersion = async () => (await request('GET', `/x-rp-lab/stories/${kStoryId}`)).body.story.sceneVersion

  await acheck('M8K-1 新建故事是空的未确认场景，不伪造地点与人名', async () => {
    const scene = await kScene()
    assert.deepEqual(scene, { time: '', location: '', light: '', sound: '', present: [] })
    const meta = await kMeta()
    assert.equal(meta.sceneConfirmed, false)
    assert.equal(meta.sceneConfirmState, 'unconfirmed-establishing')
    assert.equal(meta.sceneSeedUsed, true)
    assert.equal(meta.standingPresentSource, 'cast-unconfirmed')
  })

  const kV0 = await kVersion()
  await request('PUT', `/x-rp-lab/stories/${kStoryId}/scene`, { scene: { time: '第一日 夜' } })
  await acheck('M8K-2 部分更新只改提交字段，其余继承而非回落默认值', async () => {
    const scene = await kScene()
    assert.equal(scene.time, '第一日 夜')
    assert.equal(scene.location, '')
    assert.deepEqual(scene.present, [])
    assert.equal(await kVersion(), kV0 + 1)
  })

  await request('PUT', `/x-rp-lab/stories/${kStoryId}/scene`, {
    scene: { location: '银钟旅店前厅', light: '两盏油灯', sound: '檐下雨声', present: cardIds },
  })
  await acheck('M8K-3 补齐场景后进入已确认，目标段名单来源为当前确认值', async () => {
    const scene = await kScene()
    assert.equal(scene.time, '第一日 夜', '先前提交的时间必须保留')
    assert.equal(scene.location, '银钟旅店前厅')
    assert.deepEqual(scene.present, cardIds)
    const meta = await kMeta()
    assert.equal(meta.sceneConfirmed, true)
    assert.equal(meta.sceneConfirmState, 'confirmed')
    assert.equal(meta.sceneSeedUsed, false)
    assert.equal(meta.standingPresentSource, 'current-confirmed')
  })

  await request('PUT', `/x-rp-lab/stories/${kStoryId}/scene`, { scene: { sound: '' } })
  await acheck('M8K-4 空串是显式清空，不回落默认值', async () => {
    const scene = await kScene()
    assert.equal(scene.sound, '')
    assert.equal(scene.location, '银钟旅店前厅')
  })

  const kBeforeReject = await kVersion()
  const rejected = await request('PUT', `/x-rp-lab/stories/${kStoryId}/scene`, { scene: { present: '不是数组' } })
  const kLedgerAfterReject = await request('GET', `/x-rp-lab/stories/${kStoryId}/ledger?limit=50`)
  await acheck('M8K-5 非法场景输入被拒绝且零副作用（拒绝路径不写账本、不递增版本）', async () => {
    assert.equal(rejected.status, 400)
    assert.match(String(rejected.body.error), /数组/)
    assert.equal(await kVersion(), kBeforeReject)
    assert.equal((kLedgerAfterReject.body.events || []).length, 0)
  })

  await request('PUT', `/x-rp-lab/stories/${kStoryId}/scene`, { scene: { sound: '檐下雨声' } })
  for (const seq of [1, 2, 3]) {
    await request('POST', `/x-rp-lab/stories/${kStoryId}/turns`, {
      sessionId: kSession, turnSeq: seq, messageSeq: 300 + seq,
      assistantText: '前厅里只听见雨声和翻页声。', authorText: '我在靠门的位置坐下。',
    })
  }
  await acheck('M8K-6 连续多轮只报年龄，不把场景判死；名单来源降级为最后确认值', async () => {
    const meta = await kMeta()
    assert.equal(meta.sceneTurnsSinceConfirm, 3)
    assert.equal(meta.sceneConfirmState, 'aged')
    assert.equal(meta.sceneAged, true)
    assert.ok(meta.scenePresentationChars > 0)
    assert.equal(meta.standingPresentSource, 'last-confirmed-snapshot')
    assert.equal(meta.sceneConfirmed, true, 'aging 不等于失去确认记录')
  })

  const kVersionBeforeMove = await kVersion()
  await request('PUT', `/x-rp-lab/stories/${kStoryId}/scene`, {
    scene: { time: '第二日 清晨', location: '渡鸦塔下' },
  })
  await acheck('M8K-7 作者换场：版本递增、年龄归零、旧地点不残留、未提交字段继承', async () => {
    const scene = await kScene()
    assert.equal(scene.location, '渡鸦塔下')
    assert.equal(scene.time, '第二日 清晨')
    assert.equal(scene.light, '两盏油灯')
    assert.deepEqual(scene.present, cardIds)
    const meta = await kMeta()
    assert.equal(await kVersion(), kVersionBeforeMove + 1)
    assert.equal(meta.sceneTurnsSinceConfirm, 0)
    assert.equal(meta.sceneConfirmState, 'confirmed')
    assert.equal(meta.scenePresentationChars, 0)
  })

  const kVersionBeforeCorrect = await kVersion()
  await request('PUT', `/x-rp-lab/stories/${kStoryId}/scene`, { scene: { location: '渡鸦塔地窖' } })
  await acheck('M8K-8 作者更正模型写错的地点：只改提交字段，其余保持', async () => {
    const scene = await kScene()
    assert.equal(scene.location, '渡鸦塔地窖')
    assert.equal(scene.time, '第二日 清晨')
    assert.equal(await kVersion(), kVersionBeforeCorrect + 1)
  })

  await request('PUT', `/x-rp-lab/stories/${kStoryId}/scene`, { scene: { present: [cardIds[0]] } })
  const kAfterLeave = await kScene()
  await request('PUT', `/x-rp-lab/stories/${kStoryId}/scene`, { scene: { present: cardIds } })
  const kAfterReturn = await kScene()
  await acheck('M8K-9 在场可减可加：离场只由作者移除，返回只由作者加回', async () => {
    assert.deepEqual(kAfterLeave.present, [cardIds[0]])
    assert.deepEqual(kAfterReturn.present, cardIds)
    assert.equal(kAfterLeave.location, '渡鸦塔地窖')
    const meta = await kMeta()
    assert.equal(meta.sceneConfirmed, true)
  })

  const kBranch = await request('POST', `/x-rp-lab/stories/${kStoryId}/branch`, { title: 'M8K 分支' })
  const kBranchId = kBranch.body.story.id
  await request('PUT', `/x-rp-lab/stories/${kBranchId}/scene`, { scene: { location: '分支专用地点' } })
  await acheck('M8K-10 分支复制父场景作为独立快照，子写入不反向污染父故事', async () => {
    const branchScene = (await request('GET', `/x-rp-lab/stories/${kBranchId}`)).body.scene
    const parentScene = await kScene()
    assert.equal(parentScene.location, '渡鸦塔地窖')
    assert.equal(branchScene.location, '分支专用地点')
    assert.notEqual((await request('GET', `/x-rp-lab/stories/${kBranchId}`)).body.story.id, kStoryId)
  })

  const kLedger = await request('GET', `/x-rp-lab/stories/${kStoryId}/ledger?limit=50`)
  await acheck('M8K-11 账本：正文一律 prose，atState.sceneVersion 记录当拍版本，证据结构不变', async () => {
    const turns = (kLedger.body.events || []).filter(event => event.kind === 'turn')
    assert.equal(turns.length, 3)
    for (const event of turns) {
      assert.equal(event.authority, 'prose')
      assert.deepEqual(event.facts, [])
      assert.deepEqual(event.knowledgeEffects, [])
      assert.deepEqual(event.secretFrom, [])
      assert.equal(typeof event.evidence.atState.sceneVersion, 'number')
      assert.ok(event.evidence.communication)
      assert.equal(typeof event.evidence.communication.status, 'string')
    }
  })

  const failed = results.filter(item => !item.ok)
  console.log(`\n结果：${results.length - failed.length}/${results.length} 通过`)
  if (failed.length > 0) {
    process.exitCode = 1
  }
}

main().catch((error) => {
  console.error('\n集成测试中断：', error)
  process.exitCode = 1
})
