/**
 * store.js 的单元测试（不启动 DSH，不触碰任何真实数据）。
 *
 * 覆盖 Phase 2 的不变量：权威闸门、append-only、幂等、坏行隔离、
 * 候选裁决、认知重建与"无来源不生成"。
 *
 * 运行：node --test test/store.test.mjs
 */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, beforeEach, describe, it } from 'node:test'

import {
  applyStateChanges,
  appendEvent,
  appendProposal,
  buildTurnEvent,
  decideProposal,
  excerpt,
  listProposals,
  readJsonl,
  readKnowledge,
  readLedger,
  rebuildKnowledge,
  retractEvent,
  sha256,
  turnIdOf,
  writeJsonAtomic,
} from '../store.js'

const root = mkdtempSync(join(tmpdir(), 'rp-lab-store-'))

after(() => rmSync(root, { recursive: true, force: true }))

let caseDir = ''

beforeEach(() => {
  caseDir = mkdtempSync(join(root, 'case-'))
})

function stateFile() {
  return join(caseDir, 'state.md')
}

describe('账本：权威闸门', () => {
  it('接受正文与作者事件，拒绝模型候选', () => {
    const prose = appendEvent(caseDir, {
      kind: 'turn',
      authority: 'prose',
      derivation: 'deterministic',
      summary: '正文一轮',
      turnId: 't-abc-1',
    })
    assert.equal(prose.entry.seq, 1)
    assert.equal(prose.entry.status, 'committed')

    assert.throws(() => appendEvent(caseDir, {
      kind: 'event',
      authority: 'model-candidate',
      derivation: 'model-extract',
      summary: '模型声称：她答应了',
    }), /不能作为既成事实入库/)

    // 被拒绝的条目不能留下任何痕迹。
    assert.equal(readLedger(caseDir).events.length, 1)
  })

  it('正文事件必须是机械推导', () => {
    assert.throws(() => appendEvent(caseDir, {
      kind: 'turn',
      authority: 'prose',
      derivation: 'author-edit',
    }), /必须是 deterministic/)
  })

  it('seq 连续、id 由存储层分配，调用方无法伪造', () => {
    appendEvent(caseDir, { kind: 'author', authority: 'author', summary: '第一条' })
    appendEvent(caseDir, { kind: 'author', authority: 'author', summary: '第二条', id: 'e-999999', seq: 999 })
    const { events, lastSeq } = readLedger(caseDir)
    assert.deepEqual(events.map(event => event.id), ['e-000001', 'e-000002'])
    assert.deepEqual(events.map(event => event.seq), [1, 2])
    assert.equal(lastSeq, 2)
  })
})

describe('账本：幂等与只追加', () => {
  it('同一 turnId 重复上报只记一条', () => {
    const input = {
      kind: 'turn',
      authority: 'prose',
      derivation: 'deterministic',
      turnId: 't-xyz-7',
      summary: '同一轮',
    }
    const first = appendEvent(caseDir, input)
    const second = appendEvent(caseDir, input)
    assert.equal(first.deduped, false)
    assert.equal(second.deduped, true)
    assert.equal(second.entry.id, first.entry.id)
    assert.equal(readLedger(caseDir).events.length, 1)
  })

  it('撤回不改原行，状态由读取归约', () => {
    const { entry } = appendEvent(caseDir, { kind: 'author', authority: 'author', summary: '错误事实' })
    retractEvent(caseDir, entry.id, { reason: '作者更正' })
    const { events } = readLedger(caseDir)
    assert.equal(events[0].status, 'committed') // 原行保持原样，历史不可篡改
    assert.equal(events[1].kind, 'retract')
    const active = readLedger(caseDir).events.filter(event => event.kind !== 'retract')
    assert.equal(active.length, 1)
    assert.equal(active[0].id, entry.id)
  })

  it('撤回只能由作者发起', () => {
    const { entry } = appendEvent(caseDir, { kind: 'turn', authority: 'prose', derivation: 'deterministic', summary: 'x' })
    assert.throws(() => appendEvent(caseDir, {
      kind: 'retract',
      authority: 'prose',
      derivation: 'deterministic',
      supersedes: entry.id,
    }), /撤回只能由作者发起/)
  })
})

describe('账本：崩溃安全', () => {
  it('截断行被隔离，损坏账本追加 fail-closed', () => {
    appendEvent(caseDir, { kind: 'author', authority: 'author', summary: '完整一条' })
    // 模拟进程在写入中途被杀：末行没有换行且被截断。
    writeFileSync(join(caseDir, 'ledger.jsonl'), `${readFileSync(join(caseDir, 'ledger.jsonl'), 'utf8')}{"schema":1,"id":"e-0000`, 'utf8')
    const first = readJsonl(join(caseDir, 'ledger.jsonl'))
    assert.equal(first.rows.length, 1)
    assert.equal(first.corrupt.length, 1)

    // P1-2：损坏账本不能靠 lastSeq 回退静默续写（可能复用/误判 ID），必须先修复或显式恢复。
    assert.throws(() => appendEvent(caseDir, { kind: 'author', authority: 'author', summary: '恢复后的一条' }), error => {
      assert.equal(error.code, 'E_LEDGER_CORRUPT')
      assert.match(error.message, /账本完整性校验失败（追加事件）/)
      return true
    })
    const second = readLedger(caseDir)
    assert.equal(second.events.length, 1) // 不把损坏前缀当成可继续追加的权威
    assert.equal(second.corrupt.length, 1) // 坏行保留可见，不被悄悄抹掉
  })
})

describe('候选：裁决边界', () => {
  it('候选不会进入账本', () => {
    const proposal = appendProposal(caseDir, {
      summary: '丽奈答应周六来',
      changes: [{ target: 'state', op: 'append', text: '- 约定：周六排练' }],
    })
    assert.equal(proposal.status, undefined)
    assert.equal(readLedger(caseDir).events.length, 0)
    assert.equal(listProposals(caseDir).proposals[0].status, 'pending')
  })

  it('拒绝非法变更目标', () => {
    assert.throws(() => appendProposal(caseDir, {
      changes: [{ target: 'scene', op: 'set', location: '音乐教室' }],
    }), /变更目标不支持/)
  })

  it('采纳后按作者确认转正，重复裁决被拒绝', () => {
    const proposal = appendProposal(caseDir, {
      summary: '丽奈知道周六安排',
      changes: [
        { target: 'state', op: 'append', text: '- 约定：周六排练' },
        { target: 'knowledge', op: 'add', who: 'card-gaosaka', proposition: '周六要排练' },
      ],
    })
    const first = decideProposal(caseDir, proposal.id, { decision: 'accept' })
    assert.equal(first.proposal.status, 'pending')
    assert.equal(listProposals(caseDir).proposals[0].status, 'accepted')

    appendEvent(caseDir, {
      kind: 'author',
      authority: 'author',
      derivation: 'author-confirm',
      sourceProposal: proposal.id,
      summary: proposal.summary,
      facts: [{ proposition: '周六要排练' }],
      knowledgeEffects: [{ who: 'card-gaosaka', proposition: '周六要排练', source: 'told' }],
    })
    const knowledge = rebuildKnowledge(caseDir)
    assert.equal(knowledge.facts.length, 1)
    assert.deepEqual(knowledge.facts[0].knownBy.map(entry => entry.cardId), ['card-gaosaka'])

    assert.throws(() => decideProposal(caseDir, proposal.id, { decision: 'reject' }), /已处理/)
  })

  it('被拒绝的候选不产生事实', () => {
    const proposal = appendProposal(caseDir, {
      summary: '模型候选',
      changes: [{ target: 'state', op: 'append', text: '- 承诺：无依据' }],
    })
    decideProposal(caseDir, proposal.id, { decision: 'reject', note: '正文未成立' })
    assert.equal(readLedger(caseDir).events.length, 0)
    assert.equal(listProposals(caseDir).proposals[0].status, 'rejected')
  })
})

describe('状态变更应用', () => {
  it('append 与 replace 都按原文处理', () => {
    const text = '# 状态\n\n- 承诺：无\n'
    const appended = applyStateChanges(text, [{ target: 'state', op: 'append', text: '- 约定：周六排练' }])
    assert.equal(appended, '# 状态\n\n- 承诺：无\n- 约定：周六排练\n')
    const replaced = applyStateChanges(appended, [{ target: 'state', op: 'replace', find: '- 承诺：无', with: '- 承诺：周六陪丽奈练习' }])
    assert.match(replaced, /承诺：周六陪丽奈练习/)
    assert.doesNotMatch(replaced, /承诺：无/)
  })

  it('replace 找不到目标时报错，不静默跳过', () => {
    assert.throws(() => applyStateChanges('- 承诺：无\n', [
      { target: 'state', op: 'replace', find: '- 承诺：有', with: '- 承诺：周六' },
    ]), /目标不存在/)
  })

  it('追加是幂等的：崩溃重试不会写两遍', () => {
    const changes = [{ target: 'state', op: 'append', text: '- 约定：周六排练' }]
    const once = applyStateChanges('- 承诺：无\n', changes)
    const twice = applyStateChanges(once, changes)
    assert.equal(twice, once)
    assert.equal((twice.match(/约定：周六排练/g) || []).length, 1)
  })

  it('追加去重按整行匹配，不会误伤前缀相同的合法内容', () => {
    const existing = '- 约定：周六一起排练\n'
    const longer = applyStateChanges(existing, [{ target: 'state', op: 'append', text: '- 约定：周六' }])
    assert.equal(longer, `${existing}- 约定：周六\n`) // 更短的新行不是"已存在"

    const again = applyStateChanges(`${existing}- 约定：周六\n`, [
      { target: 'state', op: 'append', text: '- 约定：周六' },
    ])
    assert.equal((again.match(/- 约定：周六\n/g) || []).length, 1)
  })

  it('多行追加按整块匹配', () => {
    const block = '- 地点：音乐教室\n- 时间：Day 3 14:20'
    const once = applyStateChanges('# 状态\n', [{ target: 'state', op: 'append', text: block }])
    const twice = applyStateChanges(once, [{ target: 'state', op: 'append', text: block }])
    assert.equal(twice, once)
  })

  it('替换是幂等的：目标已被替换则视为已应用', () => {
    const changes = [{ target: 'state', op: 'replace', find: '- 承诺：无', with: '- 承诺：周六陪丽奈练习' }]
    const once = applyStateChanges('- 承诺：无\n', changes)
    const twice = applyStateChanges(once, changes)
    assert.equal(twice, once)
  })

  it('replace 的 with 包含 find 时仍幂等，不重复叠加后缀', () => {
    const changes = [{ target: 'state', op: 'replace', find: 'HP: 10', with: 'HP: 10/20' }]
    const once = applyStateChanges('HP: 10\nMP: 5\n', changes)
    assert.equal(once, 'HP: 10/20\nMP: 5\n')
    assert.equal(applyStateChanges(once, changes), once)
    assert.equal(applyStateChanges(applyStateChanges(once, changes), changes), once)
  })

  it('replace 跳过已应用片段，同时替换并存的多个旧值与后写的新值', () => {
    const change = { target: 'state', op: 'replace', find: 'HP: 10', with: 'HP: 10/20' }
    assert.equal(applyStateChanges('HP: 10\nHP: 10\n', [change]), 'HP: 10/20\nHP: 10/20\n')
    assert.equal(applyStateChanges('HP: 10\nHP: 10/20\n', [change]), 'HP: 10/20\nHP: 10/20\n')
  })
})

describe('原子写入', () => {
  it('用更短的 JSON 覆盖更长的旧文件，不残留旧内容', () => {
    const file = join(caseDir, 'state.json')
    writeJsonAtomic(file, { items: Array.from({ length: 200 }, (_, index) => `第${index}项`) })
    writeJsonAtomic(file, { ok: true })
    assert.equal(readFileSync(file, 'utf8'), `${JSON.stringify({ ok: true }, null, 2)}\n`)
    assert.deepEqual(readdirSync(caseDir).filter(name => name.endsWith('.tmp')), [])
  })

  it('写入失败时不动原文件（不留半截内容）', () => {
    const target = join(caseDir, 'locked-target')
    mkdirSync(target, { recursive: true })
    writeFileSync(join(target, 'inside.txt'), '原有内容', 'utf8')
    // 目标是目录：rename 一定会失败。修复前这里会直接覆盖写，把原目标破坏掉。
    assert.throws(() => writeJsonAtomic(target, { replaced: true }), /原子写入失败/)
    assert.equal(readFileSync(join(target, 'inside.txt'), 'utf8'), '原有内容')
    assert.deepEqual(readdirSync(caseDir).filter(name => name.startsWith('locked-target.')), [])
  })

  it('重复写入同一文件始终是完整 JSON', () => {
    const file = join(caseDir, 'ledger-index.json')
    for (let round = 1; round <= 30; round += 1) {
      writeJsonAtomic(file, { round, payload: 'x'.repeat(round * 40) })
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      assert.equal(parsed.round, round)
      assert.equal(parsed.payload.length, round * 40)
    }
  })
})

describe('认知视图：谁在何时知道什么', () => {
  it('作者事实 + 目击 + 秘密范围；正文事件同样成立', () => {
    appendEvent(caseDir, {
      kind: 'author',
      authority: 'author',
      storyTime: 'Day 1 09:00',
      summary: '作者的秘密',
      facts: [{ proposition: '久美子的姐姐三年前离开' }],
      secretFrom: ['card-gaosaka'],
    })
    appendEvent(caseDir, {
      kind: 'turn',
      authority: 'prose',
      derivation: 'deterministic',
      storyTime: 'Day 2 15:00',
      summary: '丽奈说出了这件事',
      facts: [{ proposition: '久美子的姐姐三年前离开' }],
      knowledgeEffects: [{ who: 'card-kumiko', proposition: '久美子的姐姐三年前离开', source: 'witnessed' }],
    })
    const payload = rebuildKnowledge(caseDir, { cards: ['card-gaosaka', 'card-kumiko'] })
    assert.equal(payload.facts.length, 1)
    const fact = payload.facts[0]
    assert.equal(fact.truth, 'author')
    assert.deepEqual(fact.secretFrom, ['card-gaosaka'])
    assert.deepEqual(fact.knownBy.map(entry => [entry.cardId, entry.source]), [['card-kumiko', 'witnessed']])
    assert.equal(fact.evidence.eventIds.length, 2)
    assert.equal(payload.orphans.length, 0)
  })

  it('没有事实来源的认知条目不生成，只列为孤儿', () => {
    appendEvent(caseDir, {
      kind: 'author',
      authority: 'author',
      summary: '只声明了谁知道，没有声明事实本身',
      knowledgeEffects: [{ who: 'card-gaosaka', proposition: '作者与丽奈是恋人' }],
    })
    const payload = rebuildKnowledge(caseDir)
    assert.equal(payload.facts.length, 0)
    assert.equal(payload.orphans.length, 1)
    assert.equal(payload.orphans[0].effect.who, 'card-gaosaka')
  })

  it('不根据"没有记录"推断不知道：secretFrom 只来自作者', () => {
    appendEvent(caseDir, {
      kind: 'turn',
      authority: 'prose',
      derivation: 'deterministic',
      summary: '正文里久美子没出现',
      facts: [{ proposition: '丽奈把系带递出' }],
      secretFrom: ['card-kumiko'],
    })
    const payload = rebuildKnowledge(caseDir)
    assert.deepEqual(payload.facts[0].secretFrom, [])
  })

  it('重建是幂等的（除时间戳外）', () => {
    appendEvent(caseDir, {
      kind: 'author',
      authority: 'author',
      summary: '事实',
      facts: [{ proposition: 'A 有伞' }],
      knowledgeEffects: [{ who: 'card-a', proposition: 'A 有伞', source: 'memory' }],
    })
    const first = rebuildKnowledge(caseDir)
    const second = rebuildKnowledge(caseDir)
    assert.deepEqual(second.facts, first.facts)
    assert.deepEqual(second.orphans, first.orphans)
    assert.equal(second.rebuiltFrom.ledgerSeq, first.rebuiltFrom.ledgerSeq)
    assert.deepEqual(readKnowledge(caseDir).facts, first.facts)
  })

  it('人物信念单独记录，不合并、不改写客观事实', () => {
    appendEvent(caseDir, {
      kind: 'author',
      authority: 'author',
      summary: '钥匙在丽奈手里',
      facts: [{ proposition: '钥匙在丽奈手里' }],
      knowledgeEffects: [{
        who: 'card-kumiko',
        proposition: '钥匙在丽奈手里',
        source: 'inferred',
        belief: '久美子以为钥匙被丽奈藏起来了',
      }],
    })
    const payload = rebuildKnowledge(caseDir, { cards: ['card-kumiko'] })
    assert.equal(payload.facts.length, 1)
    assert.equal(payload.facts[0].proposition, '钥匙在丽奈手里')
    // 误解只进 beliefs，不成为事实；也不会伪装成“亲眼看见”。
    assert.equal(payload.perceptions.length, 0)
    assert.equal(payload.beliefs.length, 1)
    assert.equal(payload.beliefs[0].characterId, 'card-kumiko')
    assert.match(payload.beliefs[0].proposition, /藏起来/)
    assert.equal(payload.beliefs[0].aboutFactId, payload.facts[0].id)
  })

  it('感知与信念分开：目击进 perceptions，推测进 beliefs', () => {
    appendEvent(caseDir, {
      kind: 'author',
      authority: 'author',
      summary: '两人对同一件事的理解',
      facts: [{ proposition: '门是锁着的' }],
      knowledgeEffects: [
        { who: 'card-gaosaka', proposition: '门是锁着的', source: 'witnessed' },
        { who: 'card-kumiko', proposition: '门是锁着的', source: 'inferred', belief: '久美子以为门是风吹上的' },
      ],
    })
    const payload = rebuildKnowledge(caseDir, { cards: ['card-gaosaka', 'card-kumiko'] })
    assert.deepEqual(payload.perceptions.map(item => [item.characterId, item.via]), [['card-gaosaka', 'witnessed']])
    assert.deepEqual(payload.beliefs.map(item => item.characterId), ['card-kumiko'])
    // 亲历进 knownBy，推断保留在 beliefs；事实命题仍只有一条。
    assert.equal(payload.facts.length, 1)
    assert.equal(payload.facts[0].proposition, '门是锁着的')
  })

  it('没有人物声明时，不因为人物在名单里就生成认知记录', () => {
    appendEvent(caseDir, {
      kind: 'author',
      authority: 'author',
      summary: '公开事件',
      facts: [{ proposition: '社团决定周六加练' }],
    })
    const payload = rebuildKnowledge(caseDir, { cards: ['card-gaosaka', 'card-kumiko'] })
    assert.equal(payload.facts.length, 1)
    assert.deepEqual(payload.perceptions, [])
    assert.deepEqual(payload.beliefs, [])
    assert.deepEqual(payload.facts[0].knownBy, [])
  })
})

describe('正文事件与摘录', () => {
  it('摘录保留头尾，哈希基于全文', () => {
    const text = `${'甲'.repeat(1000)}${'乙'.repeat(500)}`
    const result = excerpt(text)
    assert.ok(result.quote.length < text.length)
    assert.ok(result.quote.startsWith('甲'))
    assert.ok(result.quote.endsWith('乙'))
    assert.equal(result.textChars, 1500)
    assert.equal(result.textHash, sha256(text))
  })

  it('轮次事件只写机械字段', () => {
    const event = buildTurnEvent({
      storyId: 'story-1',
      sessionId: 'sess-1',
      turnSeq: 12,
      messageSeq: 88,
      assistantText: '她把系带递过来，停住了。',
      authorText: '丽奈把系带递给我。',
      scene: { time: 'Day 3 14:20', location: '音乐教室' },
      actors: ['card-gaosaka'],
      stateVersion: 4,
      sceneVersion: 3,
    })
    assert.equal(event.turnId, turnIdOf('sess-1', 12))
    assert.equal(event.authority, 'prose')
    assert.equal(event.derivation, 'deterministic')
    assert.deepEqual(event.facts, [])
    assert.deepEqual(event.knowledgeEffects, [])
    assert.equal(event.evidence.atState.stateVersion, 4)
    assert.equal(event.evidence.quote, '她把系带递过来，停住了。')
    assert.equal(event.authorScope, '丽奈把系带递给我。')
  })
})
