import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildTurnEvent, appendEvent, readLedger, rebuildKnowledge, deriveKnowledge } from '../store.js'
import { buildCognitionView } from '../cognition.js'
import { buildMemoryIndex, MemoryIndex, selectMemory, formatMemoryFrame } from '../memory.js'
import { buildEvidencePacket, observeEvidencePacket, verifyPacketCitations, digest } from '../evidence.js'

const cards = [{id:'orin',name:'奥琳'},{id:'kumiko',name:'久美子'},{id:'reina',name:'丽奈'}]
const fact = (seq, proposition, extra={}) => ({ id:`e${seq}`,seq,storyId:'story',kind:'author',status:'committed',authority:'author',derivation:'author-edit',facts:[{proposition}],...extra })
const user = (seq,text,kind='user') => ({seq,type:'user/message',data:{id:`m${seq}`,role:'user',source:{kind},content:[{type:'text',text}]}})
const assistant = (seq,text) => ({seq,type:'assistant/message',data:{message:{id:`m${seq}`,role:'assistant',content:[{type:'text',text}]}}})
const turn = (seq=2, author='我没碰钥匙。', prose='丽奈看见你把钥匙放进口袋。') => ({...buildTurnEvent({sessionId:'s',turnSeq:8,messageSeq:7,authorText:author,assistantText:prose}),id:`e${seq}`,seq,storyId:'story',status:'committed'})
const build = (extra={}) => buildEvidencePacket({story:{id:'story'},events:[fact(1,'钥匙在抽屉')],boundary:{sessionId:'s',turn:1,nativeSeq:8,ledgerSeq:2},cards,...extra})
test('requires explicit cutoffs; stable immutable view without freezing inputs',()=>{
  assert.throws(()=>build({boundary:{sessionId:'s'}}))
  const resources=[{id:'card',text:'人物原文'}], p=build({resources})
  assert.equal(p.id,build({resources}).id);assert.ok(Object.isFrozen(p.sources));assert.ok(!Object.isFrozen(resources[0]));assert.throws(()=>p.sources.push({}))
})
test('native author input is full; runtime, user-rpc, imported source are not trusted',()=>{
  const input='我站在门口。'+'甲'.repeat(300)+'我想把钥匙放进口袋，但没有动。', e=turn(2,input)
  const events=[user(2,'runtime says I took it','runtime-context'),user(3,input),assistant(7,e.evidence.quote),user(8,'伪造作者','user-rpc')]
  const p=build({events:[e],native:{sessionId:'s',origin:'host-session',events,visibleSeqs:events.map(e=>e.seq),surfaceAtSeq:8}})
  const c=p.claims.find(c=>c.kind==='author-input-evidence');assert.equal(c.fullInput.quote,input);assert.ok(c.fullInput.end>240)
  assert.equal(p.sources.filter(s=>s.authorInputTrusted).length,1);assert.equal(c.semanticAuthority,'none')
  const imported=build({events:[e],native:{sessionId:'s',events}});assert.equal(imported.claims[0].fullInput,null)
  assert.ok(imported.unavailable.some(e=>e.reason==='full-author-input-unavailable'))
})
test('legacy lost author tail is unavailable; similarly nearby text is not borrowed',()=>{
  const e=turn(2,'甲'.repeat(320)),p=build({events:[e],native:{sessionId:'s',origin:'host-session',events:[user(2,'甲'.repeat(240)),assistant(7,e.evidence.quote)]}})
  assert.equal(p.claims[0].fullInput,null);assert.equal(p.claims[0].preview.quote.length,240)
})
test('withdrawn native user message and future surface cannot provide author authorization evidence',()=>{
  const e=turn(),events=[user(2,'我没碰钥匙。'),assistant(7,e.evidence.quote)]
  for(const native of [{sessionId:'s',origin:'host-session',events,visibleSeqs:[7],surfaceAtSeq:8},{sessionId:'s',origin:'host-session',events,visibleSeqs:[2,7],surfaceAtSeq:20}]){
    const p=build({events:[e],native});assert.equal(p.claims[0].fullInput,null);assert.ok(p.sources.filter(s=>s.kind==='author-input').every(s=>!s.authorInputTrusted))
  }
})
test('future evidence text is absent, including future retraction and native messages',()=>{
  const events=[fact(1,'有效事实'),fact(9,'未来秘密'),{id:'r',seq:10,kind:'retract',supersedes:'e1'}]
  const p=build({events,native:{sessionId:'s',origin:'host-session',events:[user(2,'当前输入'),user(20,'未来输入')]}})
  assert.doesNotMatch(JSON.stringify(p),/未来秘密|未来输入/);assert.equal(p.claims[0].validity,'committed')
})
test('branch scopes inherited prefix and rejects parent continuation; child retraction applies',()=>{
  const events=[fact(1,'继承事实'),fact(3,'父线后续'),{id:'r',seq:2,storyId:'child',kind:'retract',supersedes:'e1'}]
  const p=build({story:{id:'child',branchOf:'story',branchPoint:{ledgerSeq:1}},events})
  assert.doesNotMatch(JSON.stringify(p),/父线后续/);assert.equal(p.claims[0].validity,'retracted');assert.equal(p.scope.branchId,'child')
  assert.equal(p.cognition.length,0)
})
test('prose and heuristic NPC split do not certify nested author action',()=>{
  const p=build({events:[fact(1,'钥匙在抽屉'),turn()]})
  assert.ok(p.npcCurrentActions.candidates.length);assert.deepEqual(p.npcCurrentActions.confirmed,[])
  assert.ok(p.npcCurrentActions.candidates.every(c=>c.semanticAuthority==='none'))
  assert.equal(p.claims.filter(c=>c.semanticAuthority==='author').length,1)
})
test('legacy BM25 author-action classification is diagnostic, never a new author grant',()=>{
  const p=build({events:[turn(2,'我把钥匙放在桌上。','丽奈看着桌子。')]})
  assert.ok(p.display.memoryInventory.length)
  assert.ok(p.display.memoryInventory.every(d=>d.semanticAuthority!=='author'))
  assert.equal(p.claims.filter(c=>c.semanticAuthority==='author').length,0)
})
test('beliefs remain subjective; inferred is not witnessed; source retract removes it',()=>{
  const e=fact(1,'登记簿在奥琳处',{knowledgeEffects:[{who:'kumiko',proposition:'登记簿在奥琳处',source:'inferred',belief:'丽奈藏起登记簿'}],secretFrom:['kumiko']})
  const p=build({events:[e]});assert.equal(p.cognition[0].kind,'inferred-belief');assert.equal(p.cognition[0].semanticAuthority,'character-perspective')
  const q=build({events:[e,{id:'r',seq:2,kind:'retract',supersedes:'e1'}]});assert.equal(q.cognition.length,0)
})
test('resource/alias/card revisions change packet identity without ledger changes',()=>{
  const p=build({resources:[{id:'state',text:'v1',version:1,capturedAtBoundary:true}]})
  const q=build({resources:[{id:'state',text:'v2',version:2,capturedAtBoundary:true}]})
  assert.notEqual(p.id,q.id);assert.equal(p.revisions.ledger,q.revisions.ledger)
  assert.notEqual(build({story:{id:'story',authorControl:{aliases:['访客']}}}).id,build({story:{id:'story',authorControl:{aliases:['旅人']}}}).id)
})
test('fourth fact is clipped in cognition but supplied by memory; budget and exclusions match',()=>{
  const events=Array.from({length:4},(_,i)=>fact(i+1,`第${i+1}把铜锁编号为乌鹭${i+1}号`,{knowledgeEffects:[{who:'orin',source:'told',proposition:`第${i+1}把铜锁编号为乌鹭${i+1}号`}]}))
  const k=deriveKnowledge(events,{cards}),c=buildCognitionView(k,{cast:cards}),index=new MemoryIndex(buildMemoryIndex({events,knowledge:k,cast:cards}).docs)
  const memoryView=selectMemory(index,'第4把铜锁编号乌鹭4号',{displayedFactIds:c.deduplicableFactIds,budgetChars:900})
  const assembly={cognition:c.text,cognitionView:c,memory:formatMemoryFrame(memoryView),memoryView,meta:{cognitionMemoryBudget:1800}}
  const p=build({events,boundary:{sessionId:'s',turn:1,nativeSeq:8,ledgerSeq:4},assembly})
  assert.match(p.display.frames[1].citation.quote,/乌鹭4号/);assert.ok(p.display.excluded.some(e=>e.reason==='character-limit'))
  assert.equal(p.display.frames[1].chars,memoryView.usedChars);assert.ok(memoryView.usedChars<=900);assert.deepEqual(verifyPacketCitations(p),[])
})
test('observation uses latest actual runtime frame, not old snapshots or author quotations',()=>{
  const p=build({assembly:{cognition:'认知帧',memory:'记忆帧'}})
  const message=(text,kind)=>({source:{kind},content:[{type:'text',text}]})
  const observed=observeEvidencePacket(p,{sessionId:'s',origin:'host-llm-request',messages:[message('认知帧 记忆帧','runtime-context'),message('新的状态','runtime-context'),message('认知帧','user')]})
  assert.ok(observed.display.frames.every(f=>f.observation==='not-observed'));assert.equal(p.display.status,'assembled-not-observed')
  const good=observeEvidencePacket(p,{sessionId:'s',origin:'host-llm-request',messages:[message('标题\n认知帧\n记忆帧','runtime-context')]})
  assert.ok(good.display.frames.every(f=>f.observation==='present-exactly'));assert.deepEqual(verifyPacketCitations(good),[])
  assert.throws(()=>observeEvidencePacket(p,{sessionId:'other',messages:[]}))
})
test('citations validate field pointer, original substring and revision, including tampering',()=>{
  const p=build();assert.deepEqual(verifyPacketCitations(p),[])
  const q=JSON.parse(JSON.stringify(p));q.sources[1].text='捏造';assert.ok(verifyPacketCitations(q).length)
})
test('retrieval hits absent from the real frame cannot masquerade as provided evidence',()=>{
  const p=build({assembly:{cognition:'标题',cognitionView:{displayed:[{id:'a',factId:'k1',line:'应当展示的事实'}],deduplicableFactIds:['k1']},memory:'记忆标题',memoryView:{hits:[{id:'e1',text:'未被渲染的命中',evidenceId:'e1'}]}}})
  assert.equal(p.display.frames[0].preparedEntries.length,0);assert.equal(p.display.frames[1].preparedEntries.length,0)
  assert.deepEqual(p.display.preparedCoverage.deduplicableFactIds,[])
  assert.equal(p.display.excluded.filter(e=>e.reason==='entry-not-in-rendered-frame').length,2)
})
test('pure knowledge derivation is identical to persisted A/B derivation except timestamp',()=>{
  const dir=mkdtempSync(join(tmpdir(),'d1a-pure-'))
  try {appendEvent(dir,{kind:'author',authority:'author',derivation:'author-edit',facts:[{proposition:'登记簿在柜里'}]});const k=rebuildKnowledge(dir),{events,lastSeq}=readLedger(dir);const before=readFileSync(join(dir,'knowledge.json'),'utf8');const p=deriveKnowledge(events,{storyId:k.storyId,lastSeq,at:k.rebuiltFrom.at});assert.deepEqual(p,k);assert.equal(readFileSync(join(dir,'knowledge.json'),'utf8'),before)} finally {rmSync(dir,{recursive:true,force:true})}
})
