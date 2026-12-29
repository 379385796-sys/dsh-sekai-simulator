import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildCognitionView } from '../cognition.js'
import { appendEvent, rebuildKnowledge, retractEvent, activeEvents, readLedger } from '../store.js'
import { buildMemoryIndex, MemoryIndex, selectMemory, formatMemoryFrame } from '../memory.js'
const cast = [{ id: 'reina', name: '丽奈' }, { id: 'kumiko', name: '久美子' }]
const proposition = '登记簿是奥琳收进上锁柜子里的'
function withStory(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'b31-cognition-'))
  try { fn(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}
function event(dir, effect, extra = {}) {
  return appendEvent(dir, { kind: 'author', summary: '登记簿事实与认知', facts: [{ proposition }], knowledgeEffects: effect ? [{ who: 'kumiko', proposition, ...effect }] : [], ...extra }).entry
}
const view = knowledge => buildCognitionView(knowledge, { cast })
const recalled = (dir, knowledge, query = '登记簿') => {
  const built = buildMemoryIndex({ events: activeEvents(readLedger(dir).events), knowledge, cast })
  return { built, frame: formatMemoryFrame(selectMemory(new MemoryIndex(built.docs), query, { budgetChars: 900 })) }
}
describe('A：认知来源、主观理解与可逆修正', () => {
  it('B3-0 误解种子：inferred 不进 knownBy/perceptions，信念与未知同时保留', () => withStory(dir => {
    event(dir, { source: 'inferred', belief: '久美子以为丽奈藏起登记簿' }, { secretFrom: ['kumiko'] })
    const k = rebuildKnowledge(dir)
    assert.deepEqual(k.facts[0].knownBy, [])
    assert.deepEqual(k.perceptions, [])
    assert.deepEqual(k.facts[0].secretFrom, ['kumiko'])
    assert.equal(k.beliefs[0].status, 'active')
    const v = view(k)
    assert.match(v.text, /推断／主观认为.*丽奈藏起/)
    assert.match(v.text, /作者声明其不知道/)
    assert.doesNotMatch(v.text, /(?:^|\n)(?:已知（|亲历：)/)
    assert.equal(k.facts[0].proposition, proposition)
    assert.doesNotMatch(recalled(dir, k).frame, /久美子知道|久美子亲历/)
  }))
  it('没有显式 belief 的 inferred 仍保留同一命题的推断，不删信息', () => withStory(dir => {
    event(dir, { source: 'inferred' })
    const k = rebuildKnowledge(dir)
    assert.equal(k.beliefs[0].proposition, proposition)
    assert.deepEqual(k.facts[0].knownBy, [])
    assert.match(view(k).text, /推断／主观认为/)
  }))
  it('后续告知修正误解并解除更早未知；撤回告知恢复旧误解与未知', () => withStory(dir => {
    const original = event(dir, { source: 'inferred', belief: '久美子以为丽奈藏起登记簿' }, { secretFrom: ['kumiko'] })
    const told = event(dir, { source: 'told' })
    let k = rebuildKnowledge(dir)
    assert.deepEqual(k.facts[0].secretFrom, [])
    assert.deepEqual(k.facts[0].knownBy.map(entry => entry.source), ['told'])
    assert.equal(k.beliefs[0].status, 'superseded')
    assert.equal(k.beliefs[0].supersededBy, told.id)
    assert.match(view(k).text, /已知（被告知）/)
    assert.doesNotMatch(view(k).text, /丽奈藏起/)
    assert.ok(!recalled(dir, k).built.docs.some(doc => doc.kind === 'belief'))
    retractEvent(dir, told.id)
    k = rebuildKnowledge(dir)
    assert.equal(k.beliefs[0].status, 'active')
    assert.equal(k.beliefs[0].eventId, original.id)
    assert.equal(k.beliefs[0].supersededBy, undefined)
    assert.deepEqual(k.facts[0].knownBy, [])
    assert.deepEqual(k.facts[0].secretFrom, ['kumiko'])
    assert.doesNotMatch(JSON.stringify(k), new RegExp(told.id))
  }))
  it('明确亲历不会被写成被告知；不按人物名单自动知情', () => withStory(dir => {
    event(dir, { source: 'witnessed' })
    const k = rebuildKnowledge(dir)
    assert.deepEqual(k.perceptions.map(item => item.via), ['witnessed'])
    assert.match(view(k).text, /已知（亲历）/)
    assert.doesNotMatch(view(k).text, /【丽奈】/)
  }))
  it('同事件已知/未知冲突不选择全知；错误信念不被清除', () => withStory(dir => {
    event(dir, { source: 'inferred', belief: '久美子以为丽奈藏起登记簿' })
    const conflict = event(dir, { source: 'witnessed' }, { secretFrom: ['kumiko'] })
    const k = rebuildKnowledge(dir)
    assert.deepEqual(k.facts[0].knownBy, [])
    assert.deepEqual(k.perceptions, [])
    assert.equal(k.conflicts[0].reason, 'same-event-known-unknown')
    assert.equal(k.conflicts[0].secretEventId, conflict.id)
    assert.equal(k.beliefs[0].status, 'active')
    assert.doesNotMatch(view(k).text, /已知（/)
  }))
  it('较晚作者未知覆盖早期获知，撤回未知后恢复来源', () => withStory(dir => {
    const known = event(dir, { source: 'told' })
    const unknown = event(dir, null, { secretFrom: ['kumiko'] })
    let k = rebuildKnowledge(dir)
    assert.deepEqual(k.facts[0].knownBy, [])
    assert.equal(k.conflicts[0].reason, 'later-explicit-unknown')
    retractEvent(dir, unknown.id)
    k = rebuildKnowledge(dir)
    assert.deepEqual(k.facts[0].knownBy[0].eventIds, [known.id])
    assert.deepEqual(k.facts[0].secretFrom, [])
  }))
  it('更新主观理解可撤回，事实从未随信念变化', () => withStory(dir => {
    event(dir, { source: 'inferred', belief: '久美子以为丽奈藏起登记簿' })
    const second = event(dir, { source: 'inferred', belief: '久美子现在怀疑登记簿被借走了' })
    let k = rebuildKnowledge(dir)
    assert.deepEqual(k.beliefs.map(item => item.status), ['superseded', 'active'])
    assert.doesNotMatch(view(k).text, /丽奈藏起/)
    retractEvent(dir, second.id)
    k = rebuildKnowledge(dir)
    assert.equal(k.facts[0].proposition, proposition)
    assert.match(view(k).text, /丽奈藏起/)
  }))
  it('旧的未知来源不伪装为目击，内容作为未核验主观理解保留', () => withStory(dir => {
    event(dir, { source: 'memory' })
    const k = rebuildKnowledge(dir)
    assert.deepEqual(k.facts[0].knownBy, [])
    assert.equal(k.diagnostics[0].reason, 'unverified-knowledge-source')
    assert.equal(k.beliefs[0].proposition, proposition)
  }))
})
describe('B：实际展示集合与完整渲染预算', () => {
  const facts = Array.from({ length: 4 }, (_, i) => ({ id: 'k-'+i, proposition: `第${i+1}把铜锁编号为乌鹭${i+1}号`, knownBy: [{ cardId: 'kumiko', source: 'told' }] }))
  it('第四事实被限额裁剪后仍可经 BM25 进入 Prompt，前三事实才可去重', () => {
    const k = { facts }
    const v = view(k)
    assert.deepEqual(v.displayedFactIds, ['k-0', 'k-1', 'k-2'])
    assert.equal(v.excluded[0].reason, 'character-limit')
    assert.match(v.text, /另有 1 条未展示/)
    const index = new MemoryIndex(buildMemoryIndex({ knowledge:k, cast }).docs)
    const result = selectMemory(index, facts[3].proposition, { displayedFactIds:v.displayedFactIds })
    assert.ok(result.hits.some(item => item.id === 'k-3'))
    assert.match(v.text+'\n\n'+formatMemoryFrame(result), /第4把铜锁/)
    assert.ok(result.excluded.some(item => item.reason === 'duplicate-cognition'))
  })
  it('认知预算排除的事实，以及 cast 外人物的事实，不参与去重', () => {
    for (const v of [buildCognitionView({ facts }, { cast, budgetChars: 45 }), buildCognitionView({ facts }, { cast: [] })]) {
      assert.deepEqual(v.displayedFactIds, [])
      const index = new MemoryIndex(buildMemoryIndex({ knowledge: { facts }, cast }).docs)
      assert.ok(selectMemory(index, facts[3].proposition, { displayedFactIds: v.displayedFactIds }).hits.some(item => item.id === 'k-3'))
    }
  })
  it('认知预算包含标题、分组、换行和遗漏提示；条目不切半句', () => {
    const k = { facts }
    for (const budget of [0, 1, 45, 80, 130, 180, 1200]) {
      const v = buildCognitionView(k, { cast, budgetChars: budget })
      assert.ok(v.text.length <= budget)
      assert.equal(v.chars, v.text.length)
      for (const entry of v.displayed) assert.ok(v.text.includes(entry.line))
      assert.equal(v.displayed.length+v.excluded.length, 4)
    }
  })
  it('B3-0 单行预览仅20字但最终1647字种子被预算排除', () => {
    const docs = buildMemoryIndex({ events:[{ id:'long',seq:1,kind:'author',authority:'author',status:'committed',summary:'长事实',facts:[{ proposition:'紫铜钥匙'+('详细的既有事件证据。'.repeat(160)) }] }] }).docs
    const r = selectMemory(new MemoryIndex(docs),'紫铜钥匙',{budgetChars:900})
    assert.equal(r.hits.length,0)
    assert.equal(r.usedChars,0)
    assert.ok(r.excluded.some(item => item.reason === 'budget' && item.requiredChars > 900))
    assert.equal(formatMemoryFrame(r),'')
  })
  it('完整条目和作者行动前缀精确计数，恰好预算可放，少一字符不放', () => {
    const doc = { id:'a',kind:'author-action',label:'作者行动',recallClass:'author-action',text:'我把银色徽章放在窗台蓝碟里。\n雨滴落下。' }
    const index = new MemoryIndex([doc])
    const full = selectMemory(index,'银色徽章',{budgetChars:900})
    const count = formatMemoryFrame(full).length
    assert.equal(full.usedChars,count)
    assert.equal(selectMemory(index,'银色徽章',{budgetChars:count}).hits.length,1)
    assert.equal(selectMemory(index,'银色徽章',{budgetChars:count-1}).hits.length,0)
  })
  it('多个完整命中的标题只计一次，不能用正文首行代替全文', () => {
    const docs = ['钥匙留在桌边。','钥匙交给管理员。','钥匙挂在木钩。'].map((s,i)=>({id:String(i),label:'经历',kind:'event',text:s+'\n'+String(i).repeat(25)}))
    for (const budget of [0,45,100,150,200,900]) {
      const r=selectMemory(new MemoryIndex(docs),'钥匙',{budgetChars:budget})
      assert.equal(r.usedChars,formatMemoryFrame(r).length)
      assert.ok(r.usedChars<=budget)
    }
  })
  it('被裁剪的信念保留为 subjective 检索文档，不与世界事实近似去重', () => {
    const k={facts,beliefs:[{characterId:'kumiko',aboutFactId:'k-0',eventId:'e-1',source:'inferred',status:'active',proposition:facts[0].proposition}]}
    const v=buildCognitionView(k,{cast,beliefLimit:0})
    const docs=buildMemoryIndex({knowledge:k,cast}).docs
    const r=selectMemory(new MemoryIndex(docs),facts[0].proposition,{displayedFactIds:v.displayedFactIds,displayedBeliefKeys:v.displayedBeliefKeys})
    assert.ok(r.hits.some(item=>item.kind==='belief'&&item.authority==='subjective'))
    assert.match(formatMemoryFrame(r),/不是客观事实或亲历证明/)
  })
  it('同一事实只展示甲的已知、却裁掉乙的未知时，完整认知关系仍可回忆', () => {
    const k={facts:[{id:'k-scope',proposition:'银铃藏在北塔阁楼',knownBy:[{cardId:'reina',source:'witnessed'}],secretFrom:['kumiko']}]}
    const v=buildCognitionView(k,{cast,secretLimit:0})
    assert.deepEqual(v.displayedFactIds,['k-scope'])
    assert.deepEqual(v.deduplicableFactIds,[])
    const r=selectMemory(new MemoryIndex(buildMemoryIndex({knowledge:k,cast}).docs),'银铃',{displayedFactIds:v.deduplicableFactIds})
    assert.match(formatMemoryFrame(r),/丽奈（亲历）/)
    assert.match(formatMemoryFrame(r),/作者声明不知情：久美子/)
  })
  it('结构化命题大小写不同不被模糊相似度误合并', () => {
    const k={facts:[{id:'k-a',proposition:'文件A藏在北塔阁楼的红箱里',knownBy:[]},{id:'k-b',proposition:'文件a藏在北塔阁楼的红箱里',knownBy:[]}]}
    const r=selectMemory(new MemoryIndex(buildMemoryIndex({knowledge:k}).docs),'文件 北塔阁楼')
    assert.equal(r.hits.length,2)
  })
  it('作者事件与带完整知情范围的事实文档不互相模糊去重', () => {
    const p='银铃藏在北塔阁楼的红色木箱里'
    const k={facts:[{id:'k-scope',proposition:p,knownBy:[{cardId:'reina',source:'witnessed',eventId:'e-1'}],secretFrom:['kumiko']}]}
    const events=[{id:'e-1',seq:1,kind:'author',authority:'author',status:'committed',summary:p,facts:[{proposition:p}]}]
    const v=buildCognitionView(k,{cast,secretLimit:0})
    const r=selectMemory(new MemoryIndex(buildMemoryIndex({events,knowledge:k,cast}).docs),p,{displayedFactIds:v.deduplicableFactIds})
    assert.ok(r.hits.some(item=>item.kind==='author'))
    assert.ok(r.hits.some(item=>item.kind==='fact'))
    assert.match(formatMemoryFrame(r),/作者声明不知情：久美子/)
  })
  it('规范化命题关联保留获知途径，空白差异不会丢失当前来源', () => withStory(dir => {
    appendEvent(dir,{kind:'author',summary:'告知',facts:[{proposition:'门 是 锁 着 的'}],knowledgeEffects:[{who:'kumiko',proposition:'门是锁着的',source:'told'}]})
    const k=rebuildKnowledge(dir),r=recalled(dir,k,'门')
    assert.ok(r.built.docs.some(doc=>doc.text.includes('久美子被告知：门 是 锁 着 的')))
  }))
})
