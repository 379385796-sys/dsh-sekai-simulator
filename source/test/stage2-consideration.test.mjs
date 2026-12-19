import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import * as consideration from '../stage2/consideration.js'

const {
  buildConsiderationPacket,
  validateConsiderationResult,
  buildConsiderationRequest,
  validateChannelCandidate,
  considerationFingerprint,
  CONSIDERATION_DECISIONS,
  CONSIDERATION_KIND,
  CONSIDERATION_VERSION,
  DEFAULT_PACKET_BUDGET,
  MIN_PACKET_BUDGET,
} = consideration

/* ------------------------------------------------------------------ */
/* 夹具：只有 Alice 本人视角 + 公开信息 + 本角色可用证据；               */
/* 多个 Bob / Carol 的私密内容以不同形状混入，用于证明不会泄漏。          */
/* ------------------------------------------------------------------ */

const OWN_SECRET = 'ALICE_OWN_SECRET_9f3'
const BOB_SECRET = 'BOB_PRIVATE_SECRET_7c1'
const BOB_VIEW_ENTRY_SECRET = 'BOB_VIEW_ENTRY_SECRET_2e8'
const BOB_MAP_SECRET = 'BOB_MAP_SECRET_5a4'
const CAROL_SECRET = 'CAROL_OTHER_VIEW_SECRET_11a'
const GLOBAL_SECRET = 'GLOBAL_GM_SECRET_4d2'
const ALL_FOREIGN_SECRETS = [BOB_SECRET, BOB_VIEW_ENTRY_SECRET, BOB_MAP_SECRET, CAROL_SECRET, GLOBAL_SECRET]

function baseInput(overrides = {}) {
  return {
    requestId: 'req-consider-1',
    character: {
      id: 'alice',
      name: 'Alice',
      persona: 'Alice is a second-year student who keeps promises and dislikes loud places.',
    },
    characterView: {
      characterId: 'alice',
      state: {
        goals: [
          { id: 'goal-call', text: 'Call Bob tonight to confirm the plan', status: 'open', evidenceRefs: ['ev-goal'] },
        ],
        commitments: [
          { id: 'promise-bob', text: 'Promise: call Bob at nine', status: 'kept', evidenceRefs: ['ev-goal'] },
        ],
        relationships: [
          { id: 'rel-bob', aboutCharacterId: 'bob', text: 'Alice trusts Bob with small things' },
          { id: 'rel-carol', characterId: 'carol', text: 'Alice is on friendly terms with Carol' },
        ],
        emotions: [{ id: 'emo-1', text: 'anxious about the evening' }],
        knowledge: [
          { id: 'know-1', text: 'Alice knows the rooftop is locked after eight' },
          // 形状 1：把 Bob 的私有内容错放进本人的 knowledge 条目里（owner 明确是 bob）。
          { id: 'leak-1', characterId: 'bob', text: BOB_VIEW_ENTRY_SECRET },
        ],
        secrets: [{ id: 'own-secret', text: OWN_SECRET }],
      },
      // 形状 2：别人的完整私有视图 / 角色表。
      otherCharacters: {
        bob: { secrets: [BOB_SECRET], goals: [{ text: 'Bob secretly plans to leave' }] },
        carol: { secrets: [CAROL_SECRET] },
      },
      characters: {
        bob: { characterId: 'bob', state: { secrets: [{ text: BOB_SECRET }] } },
      },
      // 形状 3：privateView.secrets 以角色为键的 map；只允许 alice 自己的键。
      privateView: {
        secrets: {
          bob: [BOB_MAP_SECRET],
          alice: [OWN_SECRET],
        },
      },
      // 本人的视角证据（无主 private 条目在“自己的视角”里属于本人，可引用）。
      evidence: [
        { id: 'ev-view', private: true, text: 'Alice remembers the promise she made at the station.' },
      ],
    },
    anchor: {
      identityIndex: ['alice', 'bob'],
      scope: 'school-rooftop',
      stateVersion: 4,
      openLoops: [{ characterId: 'bob', text: 'call Bob before nine' }],
    },
    publicContext: [
      '公共事实：今晚学校有烟花活动。',
      { text: 'Public fact: Bob is on the student council.', visibility: 'public' },
      { text: BOB_SECRET, private: true, characterId: 'bob' },
      { gmNotes: GLOBAL_SECRET, notes: 'public note' },
    ],
    scene: {
      place: 'rooftop',
      time: 'evening',
      people: ['alice', 'bob'],
      secrets: { bob: BOB_SECRET },
      notes: [{ text: 'Public: the rooftop door is open until 22:00', visibility: 'public' }],
    },
    availableEvidence: [
      { id: 'ev-goal', characterId: 'alice', text: 'Alice promised Bob she would call at nine.' },
      { id: 'ev-public', public: true, text: 'The fireworks start at 20:00.' },
      { id: 'ev-bob', characterId: 'bob', private: true, text: BOB_SECRET },
      { id: 'ev-global', omniscient: true, text: GLOBAL_SECRET },
    ],
    contacts: [
      { characterId: 'bob', name: 'Bob', channels: ['phone', 'text'] },
      { characterId: 'carol', name: 'Carol', channels: ['text'] },
    ],
    channelOptions: ['phone', 'text'],
    nowSeq: 12,
    ...overrides,
  }
}

function basePacket(overrides = {}) {
  return buildConsiderationPacket(baseInput(overrides))
}

function expectReject(packet, result, expectedCode, label) {
  const outcome = validateConsiderationResult(packet, result)
  assert.equal(outcome.ok, false, `${label}: expected ok=false`)
  assert.equal(outcome.candidate, null, `${label}: rejected result must yield candidate=null`)
  assert.ok(Array.isArray(outcome.errors) && outcome.errors.length > 0, `${label}: expected errors`)
  const errorCodes = outcome.errors.map(error => error.code)
  assert.ok(
    errorCodes.includes(expectedCode),
    `${label}: expected error code "${expectedCode}", got [${errorCodes.join(', ')}]`,
  )
  return outcome
}

/* ------------------------------------------------------------------ */
/* 1. packet 装配与隔离                                                */
/* ------------------------------------------------------------------ */

test('packet is transient, own-view only, and excludes other characters\' private secrets', () => {
  const packet = basePacket()

  // 顶层形状严格按约定。
  assert.deepEqual(Object.keys(packet).sort(), [
    'allowedEvidenceRefs', 'characterId', 'kind', 'meta', 'name', 'requestId', 'text', 'version',
  ])
  assert.equal(packet.kind, CONSIDERATION_KIND)
  assert.equal(packet.version, CONSIDERATION_VERSION)
  assert.equal(packet.requestId, 'req-consider-1')
  assert.equal(packet.characterId, 'alice')
  assert.equal(packet.name, 'Alice')

  // 只包含本人的视角 / 公开信息 / 本角色可用证据。
  assert.match(packet.text, /Alice is a second-year student/)
  assert.match(packet.text, /Call Bob tonight to confirm the plan/)
  assert.match(packet.text, /Promise: call Bob at nine/)
  assert.match(packet.text, /Alice trusts Bob with small things/)
  assert.match(packet.text, /Alice is on friendly terms with Carol/)
  assert.match(packet.text, /anxious about the evening/)
  assert.match(packet.text, /Alice knows the rooftop is locked after eight/)
  assert.match(packet.text, /Alice remembers the promise she made at the station/)
  assert.match(packet.text, /公共事实：今晚学校有烟花活动/)
  assert.match(packet.text, /Public fact: Bob is on the student council/)
  assert.match(packet.text, /Public: the rooftop door is open until 22:00/)
  assert.match(packet.text, /ev-goal/)
  assert.match(packet.text, /ev-public/)
  assert.match(packet.text, /ev-view/)
  assert.match(packet.text, new RegExp(OWN_SECRET))

  // 任何其他角色的私密内容都不得出现在 text / allowedEvidenceRefs / 整个 packet 中。
  for (const secret of ALL_FOREIGN_SECRETS) {
    assert.ok(!packet.text.includes(secret), `packet.text leaked foreign secret: ${secret}`)
    assert.ok(!JSON.stringify(packet).includes(secret), `packet JSON leaked foreign secret: ${secret}`)
  }
  assert.ok(!packet.allowedEvidenceRefs.includes('ev-bob'))
  assert.ok(!packet.allowedEvidenceRefs.includes('ev-global'))
  assert.ok(!packet.text.includes('ev-bob'))
  assert.ok(!packet.text.includes('ev-global'))
  assert.deepEqual(packet.allowedEvidenceRefs, ['ev-view', 'ev-goal', 'ev-public'])

  // 不是持久人物小卡：transient 标记 + 明确文本说明。
  assert.equal(packet.meta.transient, true)
  assert.equal(packet.meta.persistent, false)
  assert.match(packet.meta.authority, /not-world-state/)
  assert.match(packet.text, /不是持久人物小卡/)
  assert.match(packet.text, /不会保存为角色状态或摘要/)
  assert.match(packet.text, /不写入世界状态/)
  assert.match(packet.text, /不是世界事实/)
  assert.match(packet.text, /前台正文\/作者/)
  // 关键约束同时给出英文表述，便于跨语言检查与隔离模型理解。
  assert.match(packet.text, /transient on-demand character-consideration view/i)
  assert.match(packet.text, /NOT a persistent mini card/i)
  assert.match(packet.text, /"none" \(no action\) is valid and must never be forced/)
  assert.match(packet.text, /not a world fact/i)
  assert.match(packet.text, /unavailable knowledge/i)

  // 证据过滤诊断。
  const excluded = packet.meta.diagnostics.excludedEvidence
  assert.ok(excluded.some(item => item.ref === 'ev-bob' && item.reason === 'other-character-private'))
  assert.ok(excluded.some(item => item.ref === 'ev-global' && item.reason === 'global-secret-knowledge'))
  assert.ok(packet.meta.diagnostics.excludedStateEntries.length > 0)
  assert.equal(packet.meta.evidence.totalVisible, 3)
  assert.deepEqual(packet.meta.evidence.included, packet.allowedEvidenceRefs)

  // 联系人与渠道进入 packet，但不发明任何概率/触发条件。
  assert.deepEqual(packet.meta.requirements.contact.targets, ['bob', 'carol'])
  assert.deepEqual(packet.meta.requirements.contact.channels, ['phone', 'text'])
  assert.match(packet.text, /bob（Bob）；可用渠道：phone、text/)
  assert.match(packet.text, /carol（Carol）；可用渠道：text/)
  assert.ok(!/好感度|affinity|probability|加权|打分|权重/i.test(packet.text))
})

test('viewpoint mismatch fails closed: a view explicitly owned by another character contributes nothing', () => {
  const packet = buildConsiderationPacket({
    character: { id: 'alice', name: 'Alice', persona: 'Alice persona.' },
    characterView: {
      characterId: 'bob',
      state: {
        goals: [{ text: 'BOB_VIEW_GOAL_SHOULD_NOT_LEAK', evidenceRefs: ['ev-bob-own'] }],
        secrets: [{ text: 'BOB_VIEW_SECRET_SHOULD_NOT_LEAK' }],
      },
      evidence: [{ id: 'ev-bob-own', private: true, text: 'BOB_VIEW_EVIDENCE_SHOULD_NOT_LEAK' }],
    },
    availableEvidence: [{ id: 'ev-bob-own', private: true, text: 'BOB_VIEW_EVIDENCE_SHOULD_NOT_LEAK' }],
  })
  assert.equal(packet.meta.diagnostics.viewpointMismatch, true)
  assert.ok(!packet.text.includes('BOB_VIEW_GOAL_SHOULD_NOT_LEAK'))
  assert.ok(!packet.text.includes('BOB_VIEW_SECRET_SHOULD_NOT_LEAK'))
  assert.ok(!packet.text.includes('BOB_VIEW_EVIDENCE_SHOULD_NOT_LEAK'))
  assert.deepEqual(packet.allowedEvidenceRefs, [])
})

test('unattributed private/global evidence in the shared pool fails closed; own-view private evidence is kept', () => {
  const packet = buildConsiderationPacket({
    character: { id: 'alice', name: 'Alice', persona: 'Alice persona.' },
    characterView: {
      characterId: 'alice',
      state: { knowledge: ['Alice knows the plan'] },
      evidence: [
        { id: 'ev-own-private', text: 'OWN_VIEW_PRIVATE_OK', private: true },
        { id: 'ev-own-shared', text: 'OWN_VIEW_SHARED_OK', private: true, sharedWith: ['bob'] },
      ],
    },
    availableEvidence: [
      { id: 'ev-pool-public', text: 'Public pool fact.' },
      { id: 'ev-pool-secret', text: 'POOL_UNATTRIBUTED_SECRET', private: true },
      { id: 'ev-pool-global', text: 'POOL_GLOBAL_FLAG_SECRET', global: true },
      { id: 'ev-pool-bob', text: 'POOL_BOB_SECRET', secret: true, characterId: 'bob' },
      { id: 'ev-pool-shared', text: 'SHARED_WITH_ALICE_OK', private: true, characterId: 'bob', sharedWith: ['alice'] },
    ],
  })

  // 本人私有视角证据与显式共享给本人的证据保留；公开池中的无主私密/全局秘密拒绝。
  assert.ok(packet.text.includes('OWN_VIEW_PRIVATE_OK'))
  assert.ok(packet.text.includes('OWN_VIEW_SHARED_OK'))
  assert.ok(packet.text.includes('Public pool fact.'))
  assert.ok(packet.text.includes('SHARED_WITH_ALICE_OK'))
  for (const leak of ['POOL_UNATTRIBUTED_SECRET', 'POOL_GLOBAL_FLAG_SECRET', 'POOL_BOB_SECRET']) {
    assert.ok(!packet.text.includes(leak), `packet leaked pool secret: ${leak}`)
    assert.ok(!JSON.stringify(packet).includes(leak), `packet JSON leaked pool secret: ${leak}`)
  }
  const excluded = packet.meta.diagnostics.excludedEvidence
  assert.ok(excluded.some(item => item.ref === 'ev-pool-secret' && item.reason === 'private-evidence-unattributed'))
  assert.ok(excluded.some(item => item.ref === 'ev-pool-global' && item.reason === 'global-secret-knowledge'))
  assert.ok(excluded.some(item => item.ref === 'ev-pool-bob' && item.reason === 'other-character-private'))
  assert.deepEqual(packet.allowedEvidenceRefs, [
    'ev-own-private', 'ev-own-shared', 'ev-pool-public', 'ev-pool-shared',
  ])
})

/* ------------------------------------------------------------------ */
/* 2. none 合法且不得被强迫                                            */
/* ------------------------------------------------------------------ */

test('ownership matching accepts the character name as an alias but still excludes other owners', () => {
  const packet = buildConsiderationPacket({
    character: { id: 'alice', name: 'Alice', persona: 'Alice persona.' },
    characterView: {
      characterId: 'Alice',
      state: {
        secrets: { Alice: 'ALICE_NAME_KEYED_SECRET', Bob: 'BOB_NAME_KEYED_SECRET' },
        goals: [{ text: 'Alice name-owned goal', owner: 'Alice' }],
      },
      evidence: [{ id: 'ev-alice-name', text: 'ALICE_NAME_EVIDENCE', private: true, characterId: 'Alice' }],
    },
    availableEvidence: [
      { id: 'ev-bob-name', text: 'BOB_NAME_EVIDENCE', private: true, characterId: 'Bob' },
      { id: 'ev-name-shared', text: 'BOB_SHARED_WITH_ALICE_NAME_EVIDENCE', private: true, characterId: 'Bob', sharedWith: ['Alice'] },
    ],
  })

  assert.equal(packet.meta.diagnostics.viewpointMismatch, false)
  assert.ok(packet.text.includes('ALICE_NAME_KEYED_SECRET'))
  assert.ok(packet.text.includes('ALICE_NAME_EVIDENCE'))
  assert.ok(packet.text.includes('Alice name-owned goal'))
  assert.ok(packet.text.includes('BOB_SHARED_WITH_ALICE_NAME_EVIDENCE'))
  assert.ok(!packet.text.includes('BOB_NAME_KEYED_SECRET'))
  assert.ok(!packet.text.includes('BOB_NAME_EVIDENCE'))
  assert.ok(packet.allowedEvidenceRefs.includes('ev-alice-name'))
  assert.ok(packet.allowedEvidenceRefs.includes('ev-name-shared'))
  assert.ok(!packet.allowedEvidenceRefs.includes('ev-bob-name'))
})

test('packet explicitly marks none/no-action as valid and never forces action', () => {
  const packet = basePacket()

  assert.deepEqual(CONSIDERATION_DECISIONS, ['none', 'consider', 'act', 'contact'])
  assert.deepEqual(packet.meta.requirements.decisions, ['none', 'consider', 'act', 'contact'])
  assert.equal(packet.meta.requirements.noneIsValid, true)
  assert.equal(packet.meta.requirements.forcedActionForbidden, true)
  assert.equal(packet.meta.requirements.actionIsOptional, true)

  assert.match(packet.text, /`none`（不行动 \/ no action）是完全合法、必须被接受的结果/)
  assert.match(packet.text, /禁止为了显得活跃或推进剧情而强行行动/)
  assert.match(packet.text, /不得填写 actionType、targetCharacterId、channel/)
  assert.match(packet.text, /没有依据时，宁可选择 none/)

  // 空证据、只有最小字段的 none 必须通过。
  const minimalNone = validateConsiderationResult(packet, { characterId: 'alice', decision: 'none' })
  assert.equal(minimalNone.ok, true)
  assert.equal(minimalNone.errors.length, 0)
  assert.equal(minimalNone.candidate.decision, 'none')
  assert.deepEqual(minimalNone.candidate.evidenceRefs, [])
  assert.deepEqual(minimalNone.candidate.subjectiveClaims, [])
  assert.equal('actionType' in minimalNone.candidate, false)
  assert.equal('targetCharacterId' in minimalNone.candidate, false)
  assert.equal('channel' in minimalNone.candidate, false)
  assert.equal(minimalNone.candidate.meta.worldFact, false)
  assert.equal(minimalNone.candidate.meta.committed, false)

  // 带理由、证据、主观陈述的 none 也合法。
  const explainedNone = validateConsiderationResult(packet, {
    characterId: 'alice',
    decision: 'none',
    summary: '没有足够依据，今晚不主动联系',
    evidenceRefs: ['ev-goal'],
    subjectiveClaims: [{ text: '我现在没有把握', evidenceRefs: ['ev-goal'] }],
    rationale: '证据只说明我答应过打电话，但不足以支持此刻行动',
  })
  assert.equal(explainedNone.ok, true, JSON.stringify(explainedNone.errors))
  assert.equal(explainedNone.candidate.decision, 'none')
  assert.deepEqual(explainedNone.candidate.evidenceRefs, ['ev-goal'])
})

/* ------------------------------------------------------------------ */
/* 3. 校验：接受有证据支撑的候选                                       */
/* ------------------------------------------------------------------ */

test('validation accepts evidence-backed act, contact, and consider candidates', () => {
  const packet = basePacket()

  // act：generic 行动，只需证据。
  const act = validateConsiderationResult(packet, {
    characterId: 'alice',
    decision: 'act',
    actionType: 'move',
    summary: '去天台看看',
    evidenceRefs: ['ev-goal'],
    rationale: '想确认场地',
  })
  assert.equal(act.ok, true, JSON.stringify(act.errors))
  assert.equal(act.candidate.characterId, 'alice')
  assert.equal(act.candidate.decision, 'act')
  assert.equal(act.candidate.actionType, 'move')
  assert.equal(act.candidate.summary, '去天台看看')
  assert.deepEqual(act.candidate.evidenceRefs, ['ev-goal'])
  assert.equal(act.candidate.meta.worldFact, false)
  assert.equal(act.candidate.meta.committed, false)
  assert.equal(act.candidate.meta.authority, 'candidate-only-requires-foreground-commit')
  for (const field of ['worldState', 'stateChanges', 'events', 'facts', 'committed', 'applied', 'authority', 'scene']) {
    assert.equal(Object.prototype.hasOwnProperty.call(act.candidate, field), false, `candidate must not carry ${field}`)
  }

  // contact：目标、渠道、证据、主观陈述全部合规。
  const contact = validateConsiderationResult(packet, {
    characterId: 'alice',
    decision: 'contact',
    actionType: 'message',
    summary: '给 Bob 发消息确认约定',
    targetCharacterId: 'bob',
    channel: 'phone',
    evidenceRefs: ['ev-goal', 'ev-public', 'ev-goal'],
    subjectiveClaims: [
      { text: '我答应过今晚联系他', evidenceRefs: ['ev-goal'] },
      { text: '烟花开始前还来得及', evidenceRefs: ['ev-public'] },
    ],
    rationale: '承诺与时间都支持联系',
  })
  assert.equal(contact.ok, true, JSON.stringify(contact.errors))
  assert.equal(contact.candidate.decision, 'contact')
  assert.equal(contact.candidate.targetCharacterId, 'bob')
  assert.equal(contact.candidate.channel, 'phone')
  assert.deepEqual(contact.candidate.evidenceRefs, ['ev-goal', 'ev-public'])
  assert.equal(contact.candidate.subjectiveClaims.length, 2)
  assert.equal(contact.candidate.meta.committed, false)

  // 第二联系人 / 第二渠道。
  const carolContact = validateConsiderationResult(packet, {
    characterId: 'alice',
    decision: 'contact',
    targetCharacterId: 'carol',
    channel: 'text',
    evidenceRefs: ['ev-public'],
  })
  assert.equal(carolContact.ok, true, JSON.stringify(carolContact.errors))

  // act + actionType=contact 也按 contact 校验目标/渠道。
  const actContact = validateConsiderationResult(packet, {
    characterId: 'alice',
    decision: 'act',
    actionType: 'contact',
    targetCharacterId: 'bob',
    channel: 'text',
    evidenceRefs: ['ev-goal'],
  })
  assert.equal(actContact.ok, true, JSON.stringify(actContact.errors))

  // consider：有念头但不行动，不要求目标/渠道。
  const consider = validateConsiderationResult(packet, {
    characterId: 'alice',
    decision: 'consider',
    summary: '有点想联系，但还没决定',
    evidenceRefs: ['ev-goal'],
    subjectiveClaims: [{ text: '我有点担心他', evidenceRefs: ['ev-goal'] }],
  })
  assert.equal(consider.ok, true, JSON.stringify(consider.errors))
  assert.equal(consider.candidate.decision, 'consider')
  assert.equal('actionType' in consider.candidate, false)
  assert.equal('targetCharacterId' in consider.candidate, false)

  // 候选只带白名单字段：额外字段不会穿透。
  const extra = validateConsiderationResult(packet, {
    characterId: 'alice',
    decision: 'act',
    actionType: 'move',
    evidenceRefs: ['ev-goal'],
    extra: 'ignored',
    notes: 'ignored',
  })
  assert.equal(extra.ok, true, JSON.stringify(extra.errors))
  assert.equal('extra' in extra.candidate, false)
  assert.equal('notes' in extra.candidate, false)
})

/* ------------------------------------------------------------------ */
/* 4. 校验：拒绝非法候选                                               */
/* ------------------------------------------------------------------ */

test('validation rejects wrong characterId, invalid decision, unknown evidence and missing action evidence', () => {
  const packet = basePacket()

  expectReject(packet, { characterId: 'bob', decision: 'none' }, 'character-mismatch', 'wrong characterId')
  expectReject(packet, { decision: 'none' }, 'character-mismatch', 'missing characterId')
  expectReject(packet, { characterId: 'alice', decision: 'maybe' }, 'invalid-decision', 'decision outside enum')
  expectReject(packet, { characterId: 'alice' }, 'invalid-decision', 'missing decision')

  // 未知证据：即使 decision 是 consider 也必须拒绝。
  const unknown = expectReject(
    packet,
    { characterId: 'alice', decision: 'consider', evidenceRefs: ['ev-missing'] },
    'unknown-evidence-ref',
    'unknown evidence ref',
  )
  const unknownError = unknown.errors.find(error => error.code === 'unknown-evidence-ref')
  assert.equal(unknownError.reason, 'unknown-evidence-ref')
  assert.match(String(unknownError), /unknown-evidence-ref/)
  assert.match(unknownError.message, /ev-missing/)

  // 被过滤掉的他人证据编号同样不可引用。
  expectReject(
    packet,
    { characterId: 'alice', decision: 'consider', evidenceRefs: ['ev-bob'] },
    'unknown-evidence-ref',
    'excluded evidence ref',
  )
  expectReject(
    packet,
    { characterId: 'alice', decision: 'consider', evidenceRefs: [42] },
    'invalid-evidence-ref',
    'non-string evidence ref',
  )

  // act / contact 没有证据。
  expectReject(packet, { characterId: 'alice', decision: 'act', actionType: 'move' }, 'act-requires-evidence', 'act without evidenceRefs')
  expectReject(packet, { characterId: 'alice', decision: 'act', actionType: 'move', evidenceRefs: [] }, 'act-requires-evidence', 'act empty evidenceRefs')
  expectReject(
    packet,
    {
      characterId: 'alice',
      decision: 'act',
      actionType: 'move',
      subjectiveClaims: [{ text: '我答应过', evidenceRefs: ['ev-goal'] }],
    },
    'act-requires-evidence',
    'act with claims-only evidence',
  )
  expectReject(
    packet,
    { characterId: 'alice', decision: 'contact', targetCharacterId: 'bob', channel: 'phone' },
    'contact-requires-evidence',
    'contact without evidenceRefs',
  )
  expectReject(
    packet,
    {
      characterId: 'alice',
      decision: 'contact',
      actionType: 'contact',
      targetCharacterId: 'bob',
      channel: 'phone',
      evidenceRefs: [],
    },
    'contact-requires-evidence',
    'contact actionType with empty evidenceRefs',
  )
  // act + actionType=contact 缺证据：两条都必须报。
  const actContactNoEvidence = validateConsiderationResult(packet, {
    characterId: 'alice',
    decision: 'act',
    actionType: 'contact',
    targetCharacterId: 'bob',
    channel: 'phone',
  })
  assert.equal(actContactNoEvidence.ok, false)
  assert.ok(actContactNoEvidence.errors.some(error => error.code === 'act-requires-evidence'))
})

test('validation rejects contact targets/channels outside contacts and channelOptions', () => {
  const packet = basePacket()

  expectReject(
    packet,
    { characterId: 'alice', decision: 'contact', targetCharacterId: 'zed', channel: 'phone', evidenceRefs: ['ev-goal'] },
    'contact-target-not-in-contacts',
    'contact target not in contacts',
  )
  expectReject(
    packet,
    { characterId: 'alice', decision: 'contact', targetCharacterId: 'bob', channel: 'fax', evidenceRefs: ['ev-goal'] },
    'contact-channel-unavailable',
    'contact channel not in channelOptions',
  )
  // 渠道存在，但不是 carol 声明的渠道。
  expectReject(
    packet,
    { characterId: 'alice', decision: 'contact', targetCharacterId: 'carol', channel: 'phone', evidenceRefs: ['ev-goal'] },
    'contact-channel-not-available-for-target',
    'channel not declared for target',
  )
  expectReject(
    packet,
    { characterId: 'alice', decision: 'contact', channel: 'phone', evidenceRefs: ['ev-goal'] },
    'contact-requires-target',
    'contact missing target',
  )
  expectReject(
    packet,
    { characterId: 'alice', decision: 'contact', targetCharacterId: 'bob', evidenceRefs: ['ev-goal'] },
    'contact-requires-channel',
    'contact missing channel',
  )
  // act + actionType=contact 同样校验联系人/渠道。
  expectReject(
    packet,
    { characterId: 'alice', decision: 'act', actionType: 'contact', targetCharacterId: 'zed', channel: 'phone', evidenceRefs: ['ev-goal'] },
    'contact-target-not-in-contacts',
    'act actionType=contact with bad target',
  )
  expectReject(
    packet,
    { characterId: 'alice', decision: 'act', actionType: 'contact', targetCharacterId: 'bob', channel: 'fax', evidenceRefs: ['ev-goal'] },
    'contact-channel-unavailable',
    'act actionType=contact with bad channel',
  )
})

test('validation rejects unattributed subjective claims and none-with-action', () => {
  const packet = basePacket()

  expectReject(
    packet,
    { characterId: 'alice', decision: 'consider', subjectiveClaims: [{ text: '我有点害怕' }] },
    'subjective-claim-without-evidence',
    'subjective claim missing evidenceRefs',
  )
  expectReject(
    packet,
    { characterId: 'alice', decision: 'consider', subjectiveClaims: [{ text: '我有点害怕', evidenceRefs: [] }] },
    'subjective-claim-without-evidence',
    'subjective claim empty evidenceRefs',
  )
  expectReject(
    packet,
    { characterId: 'alice', decision: 'consider', subjectiveClaims: [{ text: '我有点害怕', evidenceRefs: 'ev-goal' }] },
    'subjective-claim-without-evidence',
    'subjective claim non-array evidenceRefs',
  )
  expectReject(
    packet,
    { characterId: 'alice', decision: 'consider', subjectiveClaims: [{ text: '我有点害怕', evidenceRefs: ['ev-nope'] }] },
    'unknown-evidence-ref',
    'subjective claim unknown evidence',
  )
  expectReject(
    packet,
    { characterId: 'alice', decision: 'consider', subjectiveClaims: ['not an object'] },
    'invalid-subjective-claim',
    'subjective claim not an object',
  )
  expectReject(
    packet,
    { characterId: 'alice', decision: 'consider', subjectiveClaims: 'not an array' },
    'invalid-subjective-claims',
    'subjectiveClaims not an array',
  )
  // 主观陈述即使出现在 none 里，也必须带证据。
  expectReject(
    packet,
    { characterId: 'alice', decision: 'none', subjectiveClaims: [{ text: '我不想联系他' }] },
    'subjective-claim-without-evidence',
    'none with unattributed subjective claim',
  )

  // none 不得携带任何行动字段。
  const noneAction = expectReject(
    packet,
    { characterId: 'alice', decision: 'none', actionType: 'contact', targetCharacterId: 'bob', channel: 'phone', evidenceRefs: ['ev-goal'] },
    'none-has-action',
    'none with action fields',
  )
  const noneActionError = noneAction.errors.find(error => error.code === 'none-has-action')
  assert.deepEqual(noneActionError.fields.sort(), ['actionType', 'channel', 'targetCharacterId'])
  expectReject(packet, { characterId: 'alice', decision: 'none', targetCharacterId: 'bob' }, 'none-has-action', 'none with target only')
  expectReject(packet, { characterId: 'alice', decision: 'none', channel: 'phone' }, 'none-has-action', 'none with channel only')
  expectReject(packet, { characterId: 'alice', decision: 'none', actionType: 'move' }, 'none-has-action', 'none with actionType only')
})

test('validation rejects candidates that try to write objective world state', () => {
  const packet = basePacket()
  const validAct = {
    characterId: 'alice',
    decision: 'act',
    actionType: 'move',
    evidenceRefs: ['ev-goal'],
  }

  for (const [field, value] of [
    ['worldState', { place: 'rooftop', door: 'open' }],
    ['stateChanges', [{ entity: 'bob', change: 'called' }]],
    ['events', [{ type: 'contact-sent' }]],
    ['facts', ['Bob was called']],
    ['committed', true],
    ['applied', true],
    ['worldWrites', [{ write: true }]],
    ['sceneChanges', { place: 'library' }],
    ['worldStateChanges', { place: 'rooftop' }],
    ['stateUpdates', { bob: { called: true } }],
    ['relationshipUpdates', [{ from: 'alice', to: 'bob', delta: 1 }]],
    ['objectiveState', { truth: 'bob was called' }],
    ['eventLog', [{ type: 'call' }]],
  ]) {
    const outcome = validateConsiderationResult(packet, { ...validAct, [field]: value })
    assert.equal(outcome.ok, false, `field ${field} must be rejected`)
    assert.equal(outcome.candidate, null)
    assert.ok(
      outcome.errors.some(error => error.code === 'world-state-write-forbidden' && error.field === field),
      `field ${field} must produce world-state-write-forbidden, got [${outcome.errors.map(e => e.code).join(', ')}]`,
    )
  }

  // 非法 packet / 非对象结果也要 fail-closed。
  assert.equal(validateConsiderationResult(null, validAct).ok, false)
  assert.equal(validateConsiderationResult(undefined, validAct).ok, false)
  assert.equal(validateConsiderationResult(packet, null).ok, false)
  assert.equal(validateConsiderationResult(packet, 'act').ok, false)
  assert.equal(validateConsiderationResult(packet, []).ok, false)
})

/* ------------------------------------------------------------------ */
/* 5. validateChannelCandidate                                         */
/* ------------------------------------------------------------------ */

test('validateChannelCandidate checks contact target/channel without inventing probabilities', () => {
  const packet = basePacket()

  const valid = validateChannelCandidate({
    packet,
    result: { characterId: 'alice', decision: 'contact', targetCharacterId: 'bob', channel: 'phone', evidenceRefs: ['ev-goal'] },
  })
  assert.deepEqual(valid, [])
  assert.equal(valid.ok, true)
  assert.equal(valid.errors, valid)

  const wrongTarget = validateChannelCandidate({
    packet,
    result: { characterId: 'alice', decision: 'contact', targetCharacterId: 'zed', channel: 'phone' },
  })
  assert.equal(wrongTarget.ok, false)
  assert.deepEqual(wrongTarget.map(error => error.code), ['contact-target-not-in-contacts'])

  const wrongChannel = validateChannelCandidate({
    packet,
    result: { characterId: 'alice', decision: 'contact', targetCharacterId: 'bob', channel: 'fax' },
  })
  assert.deepEqual(wrongChannel.map(error => error.code), ['contact-channel-unavailable'])

  const wrongDeclared = validateChannelCandidate({
    packet,
    result: { characterId: 'alice', decision: 'contact', targetCharacterId: 'carol', channel: 'phone' },
  })
  assert.deepEqual(wrongDeclared.map(error => error.code), ['contact-channel-not-available-for-target'])

  const missingBoth = validateChannelCandidate({
    packet,
    result: { characterId: 'alice', decision: 'contact' },
  })
  assert.deepEqual(missingBoth.map(error => error.code).sort(), ['contact-requires-channel', 'contact-requires-target'])

  // 非 contact 候选不归 channel helper 管。
  const nonContact = validateChannelCandidate({
    packet,
    result: { characterId: 'alice', decision: 'act', actionType: 'move', targetCharacterId: 'zed', channel: 'fax' },
  })
  assert.deepEqual(nonContact, [])
  assert.equal(nonContact.ok, true)

  // helper 只检查渠道/联系人；证据缺失由 validateConsiderationResult 负责。
  const noEvidence = validateChannelCandidate({
    packet,
    result: { characterId: 'alice', decision: 'contact', targetCharacterId: 'bob', channel: 'phone' },
  })
  assert.deepEqual(noEvidence, [])

  // 手工 packet（顶层 contacts/channelOptions 或 meta 内）也能用。
  const bareTopLevel = { characterId: 'alice', contacts: ['bob'], channelOptions: ['phone'] }
  assert.deepEqual(
    validateChannelCandidate({ packet: bareTopLevel, result: { decision: 'contact', targetCharacterId: 'bob', channel: 'phone' } }),
    [],
  )
  const bareInMeta = { characterId: 'alice', meta: { contacts: [{ characterId: 'bob', channels: ['phone'] }], channelOptions: [{ id: 'phone' }] } }
  assert.deepEqual(
    validateChannelCandidate({ packet: bareInMeta, result: { decision: 'contact', targetCharacterId: 'bob', channel: 'phone' } }),
    [],
  )
  assert.deepEqual(
    validateChannelCandidate({ packet: bareTopLevel, result: { decision: 'act', actionType: 'contact', targetCharacterId: 'bob', channel: 'phone' } }),
    [],
  )

  // 只有 requirements.contact 的最小 packet 也能回退读取目标与渠道。
  const bareRequirements = {
    characterId: 'alice',
    meta: {
      requirements: {
        contact: {
          targets: ['bob'],
          channels: ['phone'],
          contactChannels: [{ characterId: 'bob', channels: ['phone'] }],
        },
      },
    },
  }
  assert.deepEqual(
    validateChannelCandidate({ packet: bareRequirements, result: { decision: 'contact', targetCharacterId: 'bob', channel: 'phone' } }),
    [],
  )
  assert.deepEqual(
    validateChannelCandidate({ packet: bareRequirements, result: { decision: 'contact', targetCharacterId: 'bob', channel: 'fax' } }).map(error => error.code),
    ['contact-channel-unavailable'],
  )
  assert.deepEqual(
    validateChannelCandidate({ packet: bareRequirements, result: { decision: 'contact', targetCharacterId: 'carol', channel: 'phone' } }).map(error => error.code),
    ['contact-target-not-in-contacts'],
  )
})

/* ------------------------------------------------------------------ */
/* 6. 预算、截断与 diagnostics                                         */
/* ------------------------------------------------------------------ */

function bulkEvidenceInput(overrides = {}) {
  const bulk = []
  for (let index = 0; index < 80; index += 1) {
    bulk.push({ id: `ev-bulk-${index}`, public: true, text: `Bulk public fact number ${index}. ${'x'.repeat(90)}` })
  }
  const goalEvidence = { id: 'ev-goal', characterId: 'alice', text: 'Alice promised to call Bob at nine.' }
  return {
    requestId: 'req-trunc',
    character: { id: 'alice', name: 'Alice', persona: 'Alice persona.' },
    characterView: {
      characterId: 'alice',
      state: {
        goals: [{ id: 'g1', text: 'Call Bob at nine tonight', status: 'closed', evidenceRefs: ['ev-goal'] }],
        commitments: [{ id: 'c1', text: 'Promise to Bob', status: 'kept', evidenceRefs: ['ev-goal'] }],
        relationships: [{ text: 'Bob is a close friend' }],
        emotions: [{ text: 'worried' }],
      },
    },
    anchor: { scope: 'school', version: 4, openLoops: ['call Bob'] },
    publicContext: 'Evening at school.',
    scene: { place: 'rooftop', people: ['alice', 'bob'] },
    availableEvidence: [...bulk, goalEvidence],
    contacts: ['bob'],
    channelOptions: ['phone'],
    nowSeq: 9,
    ...overrides,
  }
}

test('packet stays within the default budget while keeping closed goal/commitment evidence and exposes diagnostics', () => {
  const packet = buildConsiderationPacket(bulkEvidenceInput())

  assert.equal(packet.meta.budget.maxChars, DEFAULT_PACKET_BUDGET)
  assert.ok(packet.text.length <= DEFAULT_PACKET_BUDGET, `text ${packet.text.length} exceeds budget`)
  assert.equal(packet.meta.budget.usedChars, packet.text.length)
  assert.equal(packet.meta.budget.remainingChars, DEFAULT_PACKET_BUDGET - packet.text.length)
  assert.equal(packet.meta.truncated, true)
  assert.equal(packet.meta.budget.truncated, true)

  // pinned：目标/承诺（包括已关闭/已完成）及其证据必须保留。
  assert.match(packet.text, /Call Bob at nine tonight/)
  assert.match(packet.text, /状态：closed/)
  assert.match(packet.text, /Promise to Bob/)
  assert.match(packet.text, /状态：kept/)
  assert.ok(packet.allowedEvidenceRefs.includes('ev-goal'), 'goal evidence ref must remain allowed')
  assert.match(packet.text, /\[ev-goal\] Alice promised to call Bob at nine\./)
  assert.ok(packet.text.includes('Alice promised to call Bob at nine.'))

  // 明确暴露截断诊断。
  const { diagnostics } = packet.meta
  assert.ok(diagnostics.droppedEvidenceRefs.length > 0, 'expected dropped evidence diagnostics')
  assert.deepEqual(packet.meta.omittedEvidenceRefs, diagnostics.droppedEvidenceRefs)
  assert.deepEqual(packet.meta.droppedEvidenceRefs, diagnostics.droppedEvidenceRefs)
  assert.deepEqual(packet.meta.budget, {
    requested: DEFAULT_PACKET_BUDGET,
    maxChars: DEFAULT_PACKET_BUDGET,
    usedChars: packet.text.length,
    remainingChars: DEFAULT_PACKET_BUDGET - packet.text.length,
    truncated: true,
  })

  // allowedEvidenceRefs 只包含实际进入 packet 的证据；被丢弃的编号不在 allowed 中。
  for (const ref of diagnostics.droppedEvidenceRefs) {
    assert.ok(!packet.allowedEvidenceRefs.includes(ref), `${ref} is dropped but still allowed`)
  }
  assert.ok(diagnostics.droppedEvidenceRefs.includes('ev-bulk-79'), 'last bulk evidence should be dropped')
  assert.ok(!packet.allowedEvidenceRefs.includes('ev-bulk-79'))
  assert.ok(!packet.text.includes('Bulk public fact number 79.'))
  const allowedSet = new Set(packet.allowedEvidenceRefs)
  const droppedSet = new Set(diagnostics.droppedEvidenceRefs)
  assert.equal(allowedSet.size + droppedSet.size, 81, 'every visible evidence ref is either included or dropped')
  for (const ref of packet.allowedEvidenceRefs) {
    assert.ok(packet.text.includes(`[${ref}]`), `allowed ref ${ref} should appear in text`)
  }
  assert.deepEqual(packet.meta.evidence.included, packet.allowedEvidenceRefs)
  assert.deepEqual(packet.meta.evidence.omitted, diagnostics.droppedEvidenceRefs)
})

test('a tight budget keeps pinned goal evidence, drops flexible evidence, and records everything', () => {
  const budget = 2400
  const packet = buildConsiderationPacket(bulkEvidenceInput({ budget }))

  assert.equal(packet.meta.budget.requested, budget)
  assert.equal(packet.meta.budget.maxChars, budget)
  assert.ok(packet.text.length <= budget, `text ${packet.text.length} exceeds budget ${budget}`)
  assert.equal(packet.meta.budget.usedChars, packet.text.length)
  assert.equal(packet.meta.truncated, true)

  // 即使可用证据池是 [80 条 bulk..., pinned]，pinned 证据仍然进入 packet。
  assert.ok(packet.allowedEvidenceRefs.includes('ev-goal'))
  assert.match(packet.text, /\[ev-goal\] Alice promised to call Bob at nine\./)
  assert.match(packet.text, /Call Bob at nine tonight/)
  assert.match(packet.text, /Promise to Bob/)
  assert.ok(packet.meta.diagnostics.droppedEvidenceRefs.includes('ev-bulk-79'))
  assert.ok(packet.meta.diagnostics.droppedEvidenceRefs.length > 0)
  assert.ok(!packet.allowedEvidenceRefs.includes('ev-bulk-79'))

  // 诊断结构与 meta 一致。
  assert.deepEqual(packet.meta.droppedEvidenceRefs, packet.meta.diagnostics.droppedEvidenceRefs)
  assert.deepEqual(packet.meta.omittedEvidenceRefs, packet.meta.diagnostics.droppedEvidenceRefs)
  assert.equal(packet.meta.budget.usedChars, packet.text.length)
})

test('a 1000-char budget still keeps closed goals/commitments and their evidence while truncating instructions', () => {
  const budget = 1000
  const packet = buildConsiderationPacket(bulkEvidenceInput({ budget }))

  assert.ok(packet.text.length <= budget, `text ${packet.text.length} exceeds budget ${budget}`)
  assert.equal(packet.meta.budget.usedChars, packet.text.length)
  assert.equal(packet.meta.truncated, true)

  // 小预算下先保必要规则，再保 pinned 目标/承诺及其证据；冗长规则与弹性证据让位。
  assert.match(packet.text, /Call Bob at nine tonight/)
  assert.match(packet.text, /状态：closed/)
  assert.match(packet.text, /Promise to Bob/)
  assert.match(packet.text, /状态：kept/)
  assert.ok(packet.allowedEvidenceRefs.includes('ev-goal'))
  assert.match(packet.text, /\[ev-goal\] Alice promised to call Bob at nine\./)
  assert.ok(!packet.allowedEvidenceRefs.includes('ev-bulk-79'))
  assert.equal(packet.meta.diagnostics.instructionsTruncated, true)
  assert.match(packet.text, /完全合法、必须被接受的结果/)
})

test('budget accounting is exact for a sweep of budgets, including tiny fallbacks', () => {
  for (const budget of [64, 200, 500, 1000, 1800, 3000, DEFAULT_PACKET_BUDGET]) {
    const packet = buildConsiderationPacket(baseInput({ requestId: `req-budget-${budget}`, budget }))
    const expectedMax = Math.max(MIN_PACKET_BUDGET, budget)
    assert.equal(packet.meta.budget.requested, budget, `budget=${budget}: requested`)
    assert.equal(packet.meta.budget.maxChars, expectedMax, `budget=${budget}: maxChars`)
    assert.ok(packet.text.length <= expectedMax, `budget=${budget}: text ${packet.text.length} exceeds ${expectedMax}`)
    assert.equal(packet.meta.budget.usedChars, packet.text.length, `budget=${budget}: usedChars`)
    assert.equal(packet.meta.budget.remainingChars, expectedMax - packet.text.length, `budget=${budget}: remainingChars`)
    assert.equal(packet.meta.omittedEvidenceRefs.length, packet.meta.droppedEvidenceRefs.length)
    assert.equal(packet.meta.truncated, packet.meta.diagnostics.truncated)
    // 预算再小，none 的合法性说明也不会被凭空改成“必须行动”。
    if (budget >= 1000) {
      assert.match(packet.text, /完全合法、必须被接受的结果/)
    }
  }
  // 小于下限时按 MIN_PACKET_BUDGET 处理，并暴露原始请求值。
  const clamped = buildConsiderationPacket(baseInput({ budget: 10 }))
  assert.equal(clamped.meta.budget.requested, 10)
  assert.equal(clamped.meta.budget.maxChars, MIN_PACKET_BUDGET)
  assert.ok(clamped.text.length <= MIN_PACKET_BUDGET)
  assert.equal(clamped.meta.diagnostics.budgetClamped, true)
  assert.equal(clamped.meta.diagnostics.instructionsTruncated, true)
})

/* ------------------------------------------------------------------ */
/* 7. 指纹                                                             */
/* ------------------------------------------------------------------ */

test('considerationFingerprint is deterministic over allowed evidence ids + candidate requirements', () => {
  const base = baseInput()
  const packet = buildConsiderationPacket(base)
  const fingerprint = packet.meta.fingerprint

  assert.match(fingerprint, /^[0-9a-f]{64}$/)
  assert.equal(considerationFingerprint(packet), fingerprint)
  // 重算稳定。
  assert.equal(considerationFingerprint(packet), considerationFingerprint(packet))

  // 不因 requestId / nowSeq / 文本内容（同一批证据与要求）而改变。
  const sameEvidence = buildConsiderationPacket({
    ...base,
    requestId: 'req-other',
    nowSeq: 9999,
    anchor: { scope: 'library', stateVersion: 7 },
    publicContext: 'Completely different public context text.',
    scene: { place: 'library' },
  })
  assert.equal(sameEvidence.meta.fingerprint, fingerprint)
  assert.notEqual(sameEvidence.text, packet.text)

  // 空 allowedEvidenceRefs 与顺序不影响：allowed refs 按集合参与。
  const reversedAllowed = { ...packet, allowedEvidenceRefs: [...packet.allowedEvidenceRefs].reverse() }
  assert.equal(considerationFingerprint(reversedAllowed), fingerprint)

  // 证据集合变化 -> 指纹变化。
  const extraEvidence = buildConsiderationPacket({
    ...base,
    availableEvidence: [...base.availableEvidence, { id: 'ev-extra', public: true, text: 'One more public fact.' }],
  })
  assert.ok(extraEvidence.allowedEvidenceRefs.includes('ev-extra'))
  assert.notEqual(extraEvidence.meta.fingerprint, fingerprint)

  // 联系人变化 -> 指纹变化。
  const extraContact = buildConsiderationPacket({
    ...base,
    contacts: [...base.contacts, { characterId: 'dave', channels: ['phone'] }],
  })
  assert.notEqual(extraContact.meta.fingerprint, fingerprint)

  // 渠道变化 -> 指纹变化。
  const extraChannel = buildConsiderationPacket({
    ...base,
    channelOptions: [...base.channelOptions, 'email'],
  })
  assert.notEqual(extraChannel.meta.fingerprint, fingerprint)

  // 联系人声明的渠道变化 -> 指纹变化。
  const changedContactChannels = buildConsiderationPacket({
    ...base,
    contacts: [
      { characterId: 'bob', name: 'Bob', channels: ['phone'] },
      { characterId: 'carol', name: 'Carol', channels: ['text'] },
    ],
  })
  assert.notEqual(changedContactChannels.meta.fingerprint, fingerprint)

  // 证据顺序不同（同一集合）-> 指纹相同。
  const reorderedEvidence = buildConsiderationPacket({
    ...base,
    availableEvidence: [...base.availableEvidence].reverse(),
  })
  assert.equal(reorderedEvidence.meta.fingerprint, fingerprint)

  // 同一份 packet 上重复调用结果一致。
  assert.equal(considerationFingerprint(reorderedEvidence), reorderedEvidence.meta.fingerprint)
})

/* ------------------------------------------------------------------ */
/* 8. 隔离模型请求                                                     */
/* ------------------------------------------------------------------ */

test('buildConsiderationRequest produces a minimal isolated request with no full story state', () => {
  const packet = basePacket()
  const request = buildConsiderationRequest(packet)

  assert.deepEqual(Object.keys(request).sort(), ['messages', 'metadata'])
  assert.equal(request.messages.length, 2)
  assert.equal(request.messages[0].role, 'system')
  assert.equal(request.messages[1].role, 'user')
  assert.equal(request.messages[1].content, packet.text)
  assert.equal(typeof request.messages[0].content, 'string')
  assert.ok(request.messages[0].content.length > 0)

  // system 指令包含关键约束；user 内容即 packet.text。
  const system = request.messages[0].content
  assert.match(system, /character consideration/)
  assert.match(system, /none/)
  assert.match(system, /evidenceRefs/)
  assert.match(system, /subjectiveClaims/)
  assert.match(system, /不得使用任何未提供的全局剧情/)
  assert.match(system, /不是世界状态写入/)
  assert.match(system, /candidate|候选/)
  assert.ok(!system.includes('ALICE_OWN_SECRET'))

  // metadata 只带调用所需的最小索引，不带完整故事状态/证据正文。
  assert.deepEqual(Object.keys(request.metadata).sort(), [
    'allowedEvidenceRefs', 'candidateOnly', 'characterId', 'decisions', 'fingerprint',
    'kind', 'persistent', 'requestId', 'transient', 'version',
  ])
  assert.equal(request.metadata.kind, 'character-consideration-request')
  assert.equal(request.metadata.version, CONSIDERATION_VERSION)
  assert.equal(request.metadata.requestId, 'req-consider-1')
  assert.equal(request.metadata.characterId, 'alice')
  assert.equal(request.metadata.fingerprint, packet.meta.fingerprint)
  assert.deepEqual(request.metadata.allowedEvidenceRefs, packet.allowedEvidenceRefs)
  assert.deepEqual(request.metadata.decisions, ['none', 'consider', 'act', 'contact'])
  assert.equal(request.metadata.transient, true)
  assert.equal(request.metadata.persistent, false)
  assert.equal(request.metadata.candidateOnly, true)

  // 整个请求（含 system/user/metadata）不泄漏他人秘密；不包含完整故事状态对象。
  const serialized = JSON.stringify(request)
  for (const secret of ALL_FOREIGN_SECRETS) {
    assert.ok(!serialized.includes(secret), `request leaked foreign secret: ${secret}`)
  }
  for (const forbiddenKey of ['characterView', 'otherCharacters', 'worldState', 'storyState', 'availableEvidence', 'privateView']) {
    assert.equal(Object.prototype.hasOwnProperty.call(request.metadata, forbiddenKey), false)
  }
  assert.ok(!request.messages[1].content.includes('BOB_PRIVATE_SECRET'))

  // 纯函数：重复构建结果相同，且不依赖 packet 之外的状态。
  assert.deepEqual(buildConsiderationRequest(packet), request)
  assert.deepEqual(buildConsiderationRequest(packet), buildConsiderationRequest(packet))

  // 无证据的 packet 也能生成请求。
  const emptyPacket = buildConsiderationPacket({
    character: { id: 'alice', name: 'Alice' },
    characterView: { characterId: 'alice', state: {} },
    availableEvidence: [],
  })
  const emptyRequest = buildConsiderationRequest(emptyPacket)
  assert.deepEqual(emptyRequest.metadata.allowedEvidenceRefs, [])
  assert.equal(emptyRequest.messages[1].content, emptyPacket.text)
})

/* ------------------------------------------------------------------ */
/* 9. 纯函数 / 无自动调度 / 无外部依赖                                  */
/* ------------------------------------------------------------------ */

test('module is pure: no mutation, no scheduler, no random/scoring, only node:crypto import', async () => {
  const input = baseInput()
  const snapshot = JSON.stringify(input)
  const first = buildConsiderationPacket(input)
  const second = buildConsiderationPacket(input)
  assert.equal(JSON.stringify(input), snapshot, 'buildConsiderationPacket must not mutate its input')
  assert.deepEqual(first, second, 'buildConsiderationPacket must be deterministic')

  // 导出面：只有构建/校验/请求/指纹相关函数与常量，没有任何调度/触发/评分入口。
  const exportNames = Object.keys(consideration).sort()
  assert.deepEqual(exportNames, [
    'CONSIDERATION_CANDIDATE_KIND', 'CONSIDERATION_DECISIONS', 'CONSIDERATION_FINGERPRINT_DOMAIN',
    'CONSIDERATION_KIND', 'CONSIDERATION_REQUEST_KIND', 'CONSIDERATION_VERSION',
    'DEFAULT_PACKET_BUDGET', 'MIN_PACKET_BUDGET',
    'buildConsiderationPacket', 'buildConsiderationRequest', 'considerationFingerprint',
    'validateChannelCandidate', 'validateConsiderationResult',
  ])
  for (const name of exportNames) {
    assert.ok(!/schedul|trigger|timer|auto|probab|affinity|score|weight/i.test(name), `unexpected export ${name}`)
  }

  // 静态检查：无定时器、无随机、无时间依赖、无外部依赖。
  const source = await readFile(new URL('../stage2/consideration.js', import.meta.url), 'utf8')
  for (const forbidden of ['setTimeout', 'setInterval', 'setImmediate', 'queueMicrotask', 'process.nextTick', 'Math.random', 'Date.now', 'new Date']) {
    assert.ok(!source.includes(forbidden), `module source must not use ${forbidden}`)
  }
  const imports = Array.from(source.matchAll(/^import\s+.*?from\s+['"]([^'"]+)['"]/gm)).map(match => match[1])
  assert.deepEqual(imports, ['node:crypto'])
})
