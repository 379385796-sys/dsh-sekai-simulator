/**
 * A04：知识派生缓存的真实依赖与失效边界。
 *
 * 覆盖：暖路径命中、篡改/旧版本 assembly 不自证可信、人物卡与别名变更、
 * 语义批次变化、撤回、宿主原文证据恢复、配置/政策版本变化、跨故事与跨服务实例不复用。
 * 所有夹具均为真实落盘形状（story.json、ledger.jsonl、knowledge.json、cards/*.md、
 * semantic-passes.jsonl、宿主 Session 双注册表）；失效后必须与全量重建一致。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'

import { RoleplayLabService } from '../index.js'
import { appendEvent, KNOWLEDGE_DERIVATION_VERSION, retractEvent } from '../store.js'
import { appendPass } from '../semantic/pass.js'

const CARDS = [{ id: 'alice', name: '爱丽丝' }, { id: 'bob', name: '鲍勃' }]
const SECRET_FACT = '书房的钥匙藏在第三层抽屉。'
const HOST_SESSION = 'host-session-a04'

async function fixture(t, { hostEnabled = false } = {}) {
  const ctx = new Context()
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-phase04-knowledge-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const host = {
    enabled: hostEnabled,
    events: [],
    session: null,
  }
  host.session = {
    id: HOST_SESSION,
    header: { id: HOST_SESSION, agentPreset: 'roleplay-lab' },
    snapshotEvents: () => host.events.map(event => structuredClone(event)),
    surface: { nodes: new Set() },
  }
  class Sessions extends Service {
    constructor(c) { super(c, 'sessions') }
    get(id) { return host.enabled && id === HOST_SESSION ? host.session : undefined }
    list() { return host.enabled ? [host.session] : [] }
  }
  class Agents extends Service {
    constructor(c) { super(c, 'agents') }
    get(id) { return host.enabled && id === HOST_SESSION ? { session: host.session } : undefined }
  }
  new Sessions(ctx)
  new Agents(ctx)
  const service = new RoleplayLabService(ctx, { dataDir, ruleIntegrity: 'production-r3' }, () => ({ active: [] }))
  await service.start()
  service.deployDefaultRules()
  mkdirSync(join(dataDir, 'cards'), { recursive: true })
  for (const card of CARDS) {
    writeFileSync(join(dataDir, 'cards', `${card.id}.md`), `# 角色卡：${card.name}\n\n## 目标\n- 测试。\n`, 'utf8')
  }
  service.reloadCards()
  service.sessionForStory = () => HOST_SESSION
  const { story } = await service.createStory({
    title: 'A04 知识缓存依赖',
    mode: 'formal',
    cardIds: ['alice', 'bob'],
    viewpointCardId: 'bob',
    playerCardId: null,
    stage2: { enabled: true },
  })
  return { service, ctx, dataDir, host, storyId: story.id, dir: service.storyDir(story.id) }
}

/** 失效后必须能由当前权威快照证明新鲜，且内容与独立全量派生一致。 */
function assertRebuiltConsistent(service, view, storyId) {
  const snapshot = service.knowledgeSnapshot(storyId)
  assert.equal(service.knowledgeIsFresh(view, snapshot.expected), true, '重建结果必须被当前权威快照证明为新鲜')
  assert.deepEqual(view.rebuiltFrom.dependencies, snapshot.dependencies, '依赖指纹必须是当前权威快照的完整指纹')
  const full = service.deriveStoryKnowledge(storyId)
  assert.deepEqual(view.facts, full.facts)
  assert.deepEqual(view.perceptions, full.perceptions)
  assert.deepEqual(view.beliefs, full.beliefs)
  assert.deepEqual(view.retractedFacts, full.retractedFacts)
  assert.deepEqual(view.retractionDiagnostics, full.retractionDiagnostics)
}

function createStory(service, title, cardIds = ['alice', 'bob'], viewpointCardId = 'bob') {
  return service.createStory({
    title,
    mode: 'formal',
    cardIds,
    viewpointCardId,
    playerCardId: null,
    stage2: { enabled: true },
  })
}

test('A04 暖路径命中、同装配只读复用与篡改/旧版本 assembly 不自证可信', async (t) => {
  const { service, storyId, dir } = await fixture(t)
  const knowledgeFile = join(dir, 'knowledge.json')
  const assembly = {}
  const first = service.knowledgeView(storyId, assembly)
  assert.ok(Array.isArray(first.facts))
  assert.equal(first.derivationVersion, KNOWLEDGE_DERIVATION_VERSION)
  assert.equal(assembly.knowledge, first)
  assert.equal(first.rebuiltFrom.dependencies.policy.knowledgeDerivation, KNOWLEDGE_DERIVATION_VERSION)
  const persisted = readFileSync(knowledgeFile, 'utf8')

  // 同一装配、同一权威状态：命中已验证暖路径（返回同一对象，不重写文件）。
  const second = service.knowledgeView(storyId, assembly)
  assert.equal(second, first, '同一装配的已验证快照应复用')
  assert.equal(readFileSync(knowledgeFile, 'utf8'), persisted)

  // 暖路径不依赖磁盘缓存：磁盘损坏不改变已验证装配的只读复用，也不覆盖损坏字节。
  writeFileSync(knowledgeFile, '{"broken":', 'utf8')
  const third = service.knowledgeView(storyId, assembly)
  assert.equal(third, first, '已验证装配应复用内存快照，而不是重读损坏磁盘')
  assert.equal(readFileSync(knowledgeFile, 'utf8'), '{"broken":', '只读复用不得写盘')
  writeFileSync(knowledgeFile, persisted, 'utf8')

  // 未经验证的"自洽副本"不能凭自身字段自证：只能走磁盘/重建，不能原样返回调用方对象。
  const clone = structuredClone(first)
  const unverified = { knowledge: clone }
  const fourth = service.knowledgeView(storyId, unverified)
  assert.notEqual(fourth, clone, '调用方自带的 knowledge 对象不得原样返回')
  assert.equal(fourth.storyId, storyId)
  assert.deepEqual(fourth.facts, first.facts)
  assert.notEqual(unverified.knowledge, clone, '未验证 assembly 的 knowledge 应被当前视图替换')

  // 已验证装配的 payload 被篡改（facts 清空）：不得继续使用篡改对象。
  const forged = structuredClone(first)
  forged.facts = []
  assembly.knowledge = forged
  const fifth = service.knowledgeView(storyId, assembly)
  assert.notEqual(fifth, forged, '身份被替换的 payload 不得复用')
  assert.deepEqual(fifth.facts, first.facts)
  assert.equal(service.knowledgeIsFresh(fifth, service.knowledgeSnapshot(storyId).expected), true)

  // 旧派生版本 payload 不具备新鲜度。
  const legacy = structuredClone(first)
  legacy.derivationVersion = KNOWLEDGE_DERIVATION_VERSION - 1
  const sixth = service.knowledgeView(storyId, { knowledge: legacy })
  assert.notEqual(sixth, legacy)
  assert.equal(sixth.derivationVersion, KNOWLEDGE_DERIVATION_VERSION)

  // 政策版本字段被改动（伪造依赖指纹）：不得接受。
  const policyForged = structuredClone(first)
  policyForged.rebuiltFrom.dependencies.policy.pass = 'sekai-semantic/0'
  const seventh = service.knowledgeView(storyId, { knowledge: policyForged })
  assert.notEqual(seventh, policyForged)
  assert.equal(seventh.rebuiltFrom.dependencies.policy.pass, first.rebuiltFrom.dependencies.policy.pass)
  assertRebuiltConsistent(service, seventh, storyId)
})

test('A04 人物卡、别名与配置变化触发失效且重建与全量一致', async (t) => {
  const { service, dataDir, storyId } = await fixture(t)
  const assembly = {}
  const base = service.knowledgeView(storyId, assembly)
  const baseDeps = service.knowledgeSnapshot(storyId).dependencies

  // 人物卡内容变化（真实 cards/*.md 落盘 + reloadCards）。
  const alicePath = join(dataDir, 'cards', 'alice.md')
  writeFileSync(alicePath, '# 角色卡：爱丽丝（修订版）\n\n## 目标\n- 新目标。\n', 'utf8')
  service.reloadCards()
  const cardSnap = service.knowledgeSnapshot(storyId)
  const oldAlice = baseDeps.cast.find(card => card.id === 'alice')
  const newAlice = cardSnap.dependencies.cast.find(card => card.id === 'alice')
  assert.notEqual(newAlice.sha256, oldAlice.sha256, '卡内容变化应改变卡摘要')
  assert.equal(newAlice.name, '爱丽丝（修订版）')
  const afterCard = service.knowledgeView(storyId, assembly)
  assert.notEqual(afterCard, base, '人物卡变化后不得复用暖缓存')
  assert.equal(afterCard.rebuiltFrom.dependencies.cast.find(card => card.id === 'alice').sha256, newAlice.sha256)
  assertRebuiltConsistent(service, afterCard, storyId)

  // 别名变化（story.json authorControl.aliases）。
  await service.updateAuthorControl(storyId, ['小爱', '爱丽丝'])
  const aliasSnap = service.knowledgeSnapshot(storyId)
  assert.deepEqual(aliasSnap.dependencies.aliases, ['小爱', '爱丽丝'])
  const afterAlias = service.knowledgeView(storyId, assembly)
  assert.notEqual(afterAlias, afterCard, '别名变化后不得复用暖缓存')
  assert.deepEqual(afterAlias.rebuiltFrom.dependencies.aliases, ['小爱', '爱丽丝'])
  assertRebuiltConsistent(service, afterAlias, storyId)

  // 配置变化：语义整理批次配置写入 story.json，语义修订不变的场景下仍需失效。
  const beforeConfig = service.knowledgeSnapshot(storyId).dependencies.config
  service.writeStoryMeta(storyId, { semantic: { ...(service.storyMeta(storyId).semantic ?? {}), every: 7, maxTurnsPerBatch: 9 } })
  const configSnap = service.knowledgeSnapshot(storyId)
  assert.equal(configSnap.dependencies.config.semantic.every, 7)
  assert.notDeepEqual(configSnap.dependencies.config, beforeConfig)
  const afterConfig = service.knowledgeView(storyId, assembly)
  assert.notEqual(afterConfig, afterAlias, '配置变化后不得复用暖缓存')
  assert.equal(afterConfig.rebuiltFrom.dependencies.config.semantic.every, 7)
  assert.equal(afterConfig.rebuiltFrom.dependencies.config.semanticEnabled, true)
  assertRebuiltConsistent(service, afterConfig, storyId)
})

test('A04 撤回与语义批次变化触发失效且重建与全量一致', async (t) => {
  const { service, storyId, dir } = await fixture(t)
  const assembly = {}
  const base = service.knowledgeView(storyId, assembly)

  const { entry } = appendEvent(dir, {
    kind: 'author',
    authority: 'author',
    derivation: 'author-edit',
    summary: '作者设定事实',
    facts: [{ proposition: SECRET_FACT }],
    knowledgeEffects: [{ who: 'alice', proposition: SECRET_FACT, source: 'witnessed' }],
    evidence: {},
  })
  const withFact = service.knowledgeView(storyId, assembly)
  assert.notEqual(withFact, base, '账本追加后旧视图不得复用')
  assert.ok(withFact.facts.some(fact => fact.proposition === SECRET_FACT))
  assertRebuiltConsistent(service, withFact, storyId)

  retractEvent(dir, entry.id, { reason: 'A04 撤回测试' })
  const afterRetract = service.knowledgeView(storyId, assembly)
  assert.notEqual(afterRetract, withFact, '撤回后不得复用旧视图')
  assert.equal(afterRetract.facts.some(fact => fact.proposition === SECRET_FACT), false, '撤回事实不得继续作为当前事实')
  assert.equal(afterRetract.rebuiltFrom.ledgerSeq, withFact.rebuiltFrom.ledgerSeq + 1)
  assertRebuiltConsistent(service, afterRetract, storyId)

  // 语义批次变化不改变 ledgerSeq，必须靠批次依赖/修订触发失效。
  const passBody = (batchId) => ({
    storyId,
    batchId,
    status: 'ran',
    window: { fromSeq: entry.seq, toSeq: entry.seq },
    decisions: { accepted: [], beliefs: [], undecided: [], rejected: [] },
  })
  appendPass(dir, passBody('sp-a04-1'))
  const withPass = service.knowledgeView(storyId, assembly)
  assert.notEqual(withPass, afterRetract, '语义批次变化后不得复用暖缓存')
  assert.equal(withPass.rebuiltFrom.ledgerSeq, afterRetract.rebuiltFrom.ledgerSeq, '批次变化不推进账本水位')
  assert.equal(withPass.rebuiltFrom.semanticPasses, 1)
  assert.equal(withPass.rebuiltFrom.dependencies.semantic.inScope, 1)
  assert.ok(withPass.rebuiltFrom.semanticRevision)
  assertRebuiltConsistent(service, withPass, storyId)

  appendPass(dir, passBody('sp-a04-2'))
  const withSecondPass = service.knowledgeView(storyId, assembly)
  assert.notEqual(withSecondPass, withPass, '追加语义批次后不得复用暖缓存')
  assert.equal(withSecondPass.rebuiltFrom.semanticPasses, 2)
  assert.notEqual(withSecondPass.rebuiltFrom.semanticRevision, withPass.rebuiltFrom.semanticRevision)
  assert.equal(withSecondPass.rebuiltFrom.dependencies.semantic.inScope, 2)
  assertRebuiltConsistent(service, withSecondPass, storyId)
})

test('A04 宿主原文证据恢复与修订触发失效', async (t) => {
  const { service, host, storyId } = await fixture(t)
  const assembly = {}
  const unavailable = service.knowledgeView(storyId, assembly)
  assert.equal(unavailable.rebuiltFrom.dependencies.hostEvidence.status, 'unavailable')
  assert.equal(unavailable.rebuiltFrom.dependencies.hostEvidence.sessionId, HOST_SESSION)
  assert.equal(unavailable.rebuiltFrom.dependencies.hostEvidence.digest, null)

  // 宿主会话加载并恢复原文证据（真实宿主事件形状：data.message.id/content）。
  host.events = [
    { seq: 1, type: 'user/message', data: { message: { id: 'hm-1', role: 'user', content: [{ type: 'text', text: '今晚的风很凉。' }] } } },
    { seq: 2, type: 'assistant/message', data: { message: { id: 'hm-2', role: 'assistant', content: [{ type: 'text', text: '她把钥匙放回抽屉。' }] } } },
  ]
  host.enabled = true
  const recovered = service.knowledgeView(storyId, assembly)
  assert.notEqual(recovered, unavailable, '宿主原文证据恢复后不得复用缺证时的暖缓存')
  const recoveredDeps = recovered.rebuiltFrom.dependencies.hostEvidence
  assert.equal(recoveredDeps.status, 'available')
  assert.equal(recoveredDeps.eventCount, 2)
  assert.match(recoveredDeps.digest, /^[0-9a-f]{64}$/)
  assertRebuiltConsistent(service, recovered, storyId)

  // 原文修订（事件内容变化但结构/条数相同）同样必须失效。
  host.events = host.events.map((event, index) => index === 1
    ? { ...event, data: { message: { ...event.data.message, content: [{ type: 'text', text: '她把钥匙放进外套口袋。' }] } } }
    : event)
  const revised = service.knowledgeView(storyId, assembly)
  assert.notEqual(revised, recovered, '宿主原文修订后不得复用暖缓存')
  assert.notEqual(revised.rebuiltFrom.dependencies.hostEvidence.digest, recoveredDeps.digest)
  assertRebuiltConsistent(service, revised, storyId)
})

test('A04 跨服务实例不复用已验证快照', async (t) => {
  const { service, dataDir, storyId } = await fixture(t)
  const assembly = {}
  const first = service.knowledgeView(storyId, assembly)

  // 跨服务实例：同一磁盘、同一故事，但另一实例不能复用本实例验证过的 assembly。
  const ctx2 = new Context()
  const service2 = new RoleplayLabService(ctx2, { dataDir, ruleIntegrity: 'production-r3' }, () => ({ active: [] }))
  await service2.start()
  service2.sessionForStory = () => HOST_SESSION
  const crossService = service2.knowledgeView(storyId, assembly)
  assert.notEqual(crossService, first, '不同服务实例不得复用对方的已验证快照')
  assert.equal(crossService.storyId, storyId)
  assert.deepEqual(crossService.facts, first.facts)
  assert.equal(service2.knowledgeIsFresh(crossService, service2.knowledgeSnapshot(storyId).expected), true)
  assertRebuiltConsistent(service2, crossService, storyId)

  // 反向：service2 的暖缓存不能被 service1 的 assembly 冒充。
  const reverseAsm = {}
  const service2Warm = service2.knowledgeView(storyId, reverseAsm)
  const service2Again = service2.knowledgeView(storyId, reverseAsm)
  assert.equal(service2Again, service2Warm, 'service2 自身装配应命中暖路径')
  const service1Again = service.knowledgeView(storyId, reverseAsm)
  assert.notEqual(service1Again, service2Warm, 'service1 不得复用 service2 验证过的快照')
  assertRebuiltConsistent(service, service1Again, storyId)
})

test('A04 跨故事不得复用已验证快照', async (t) => {
  const { service, storyId } = await fixture(t)
  const assembly = {}
  const story1View = service.knowledgeView(storyId, assembly)
  const { story: other } = await createStory(service, 'A04 另一故事', ['alice'], 'alice')
  const story2 = other.id
  assert.notEqual(story2, storyId)

  // 携带故事 1 的已验证 assembly 请求故事 2：必须按故事 2 权威状态重建。
  const story2View = service.knowledgeView(story2, assembly)
  assert.notEqual(story2View, story1View, '跨故事不得复用旧故事视图')
  assert.equal(story2View.storyId, story2)
  assert.equal(story2View.rebuiltFrom.dependencies.scope.storyId, story2)
  assertRebuiltConsistent(service, story2View, story2)

  // 同一 assembly 已被故事 2 覆盖，再请求故事 1 仍须重建为故事 1。
  const story1Again = service.knowledgeView(storyId, assembly)
  assert.notEqual(story1Again, story2View)
  assert.equal(story1Again.storyId, storyId)
  assert.deepEqual(story1Again.facts, story1View.facts)
  assertRebuiltConsistent(service, story1Again, storyId)

  // 不存在的故事必须失败，不能回落到已有快照。
  assert.throws(() => service.knowledgeView('missing-story-a04', assembly), /故事不存在/)
})

test('A04 同步装配内复用权威快照，装配结束或抛错后失效', async (t) => {
  const { service, dataDir, storyId } = await fixture(t)
  const proto = Object.getPrototypeOf(service)
  const original = {
    snapshot: proto.knowledgeSnapshot,
    fresh: proto.knowledgeIsFresh,
    docs: proto.memoryDocsFor,
    narrative: proto.narrativeFactView,
  }
  t.after(() => {
    proto.knowledgeSnapshot = original.snapshot
    proto.knowledgeIsFresh = original.fresh
    proto.memoryDocsFor = original.docs
    proto.narrativeFactView = original.narrative
  })
  let counts = { snapshot: 0, fresh: 0 }
  let captured = null
  proto.knowledgeSnapshot = function (...args) {
    counts.snapshot += 1
    return original.snapshot.apply(this, args)
  }
  proto.knowledgeIsFresh = function (...args) {
    counts.fresh += 1
    return original.fresh.apply(this, args)
  }
  proto.memoryDocsFor = function (storyIdArg, assemblyArg, options) {
    if (String(storyIdArg) === storyId && assemblyArg && typeof assemblyArg === 'object') captured = assemblyArg
    return original.docs.call(this, storyIdArg, assemblyArg, options)
  }

  // 先让 knowledge.json 落盘；随后的一次暖装配只应计算一次权威快照与一次新鲜度。
  service.promptPartsForStory(storyId, { query: '书房' })
  counts = { snapshot: 0, fresh: 0 }
  const parts = service.promptPartsForStory(storyId, { query: '书房' })
  assert.ok(parts && typeof parts === 'object' && parts.meta, '装配应返回提示分段与元数据')
  assert.equal(counts.snapshot, 1, '同一同步装配只应重算一次权威快照')
  assert.equal(counts.fresh, 1, '同一同步装配只应对磁盘视图验证一次新鲜度')
  assert.ok(captured?.knowledge && captured?.passes, '应捕获到装配内部 assembly')
  const firstKnowledge = captured.knowledge

  // 装配结束后不得继续复用该作用域：跨异步调用 + 人物卡变化必须重新读取权威快照。
  await new Promise(resolve => setImmediate(resolve))
  writeFileSync(join(dataDir, 'cards', 'alice.md'), '# 角色卡：爱丽丝（装配后修订）\n\n## 目标\n- 装配后。\n', 'utf8')
  service.reloadCards()
  const beforeCall = counts.snapshot
  const afterCall = service.knowledgeView(storyId, captured)
  assert.equal(counts.snapshot, beforeCall + 1, '装配结束后的调用必须重新计算权威快照')
  assert.notEqual(afterCall, firstKnowledge, '装配结束后不得复用旧快照或已验证结果')
  assert.equal(afterCall.rebuiltFrom.dependencies.cast.find(card => card.id === 'alice').name, '爱丽丝（装配后修订）')
  assertRebuiltConsistent(service, afterCall, storyId)

  // 装配中途抛错时 finally 必须撤销作用域，不能留下可复用的已验证快照。
  let capturedOnError = null
  proto.memoryDocsFor = function (storyIdArg, assemblyArg, options) {
    if (String(storyIdArg) === storyId && assemblyArg && typeof assemblyArg === 'object') capturedOnError = assemblyArg
    return original.docs.call(this, storyIdArg, assemblyArg, options)
  }
  proto.narrativeFactView = function () { throw new Error('A04 模拟装配失败') }
  counts = { snapshot: 0, fresh: 0 }
  try {
    assert.throws(() => service.promptPartsForStory(storyId, { query: '书房' }), /A04 模拟装配失败/)
  } finally {
    proto.narrativeFactView = original.narrative
  }
  assert.equal(counts.snapshot, 1, '抛错前只计算一次权威快照')
  assert.ok(capturedOnError?.knowledge, '抛错装配也应先经过知识视图')
  const staleAtError = capturedOnError.knowledge
  writeFileSync(join(dataDir, 'cards', 'alice.md'), '# 角色卡：爱丽丝（异常后修订）\n\n## 目标\n- 异常后。\n', 'utf8')
  service.reloadCards()
  const beforeErrorCall = counts.snapshot
  const afterError = service.knowledgeView(storyId, capturedOnError)
  assert.equal(counts.snapshot, beforeErrorCall + 1, '装配抛错后不得保留作用域')
  assert.notEqual(afterError, staleAtError, '装配抛错后不得复用旧快照或已验证结果')
  assert.equal(afterError.rebuiltFrom.dependencies.cast.find(card => card.id === 'alice').name, '爱丽丝（异常后修订）')
  assertRebuiltConsistent(service, afterError, storyId)

  // 跨故事：内部装配对象携带故事 1 的作用域记录，请求故事 2 仍须按故事 2 重建。
  const { story: other } = await createStory(service, 'A04 装配作用域另一故事', ['alice'], 'alice')
  const otherView = service.knowledgeView(other.id, capturedOnError)
  assert.equal(otherView.storyId, other.id)
  assert.notEqual(otherView, afterError)
  assertRebuiltConsistent(service, otherView, other.id)

  // 跨服务实例：service2 不得读取 service1 的同步装配快照。
  const ctx2 = new Context()
  const service2 = new RoleplayLabService(ctx2, { dataDir, ruleIntegrity: 'production-r3' }, () => ({ active: [] }))
  await service2.start()
  service2.sessionForStory = () => HOST_SESSION
  const crossService = service2.knowledgeView(storyId, captured)
  assert.notEqual(crossService, afterCall, '跨服务实例不得复用同步装配快照')
  assert.equal(crossService.storyId, storyId)
  assertRebuiltConsistent(service2, crossService, storyId)
  await service2.dispose?.()
})
