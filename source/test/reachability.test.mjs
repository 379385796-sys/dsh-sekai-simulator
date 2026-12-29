import{test}from'node:test';import assert from'node:assert/strict';import{readFileSync}from'node:fs'
import{activeEvents,deriveKnowledge}from'../store.js';import{buildCognitionView}from'../cognition.js';import{buildMemoryIndex,MemoryIndex,selectMemory,formatMemoryFrame}from'../memory.js'
const suite=JSON.parse(readFileSync(new URL('./fixtures/reachability/synthetic-cases.json',import.meta.url)))
for(const c of suite)test('reachability: '+c.id,()=>{
 const knowledge=deriveKnowledge(c.events,{cards:c.cast,storyId:'s',at:0}),view=buildCognitionView(knowledge,{cast:c.cast}),docs=buildMemoryIndex({events:activeEvents(c.events),knowledge,cast:c.cast,authorAliases:c.authorAliases}).docs
 const options={displayedFactIds:view.deduplicableFactIds,displayedBeliefKeys:view.displayedBeliefKeys,budgetChars:900,limit:4,...c.options},result=selectMemory(new MemoryIndex(docs),c.query,options),frame=formatMemoryFrame(result)
 assert.equal(frame.length,result.usedChars);assert.ok(frame.length<=options.budgetChars);assert.ok(result.hits.length<=options.limit)
 for(const p of c.required){const f=knowledge.facts.find(f=>f.proposition===p);assert.ok(f);assert.ok(view.deduplicableFactIds.includes(f.id)||result.hits.some(h=>h.id===f.id&&h.authority==='author'&&h.trustedFactSourceIds.length),p)}
 if(c.requiredEvent)assert.ok(result.hits.some(h=>h.text===c.requiredEvent&&h.authority==='prose'))
 for(const p of c.forbiddenAuthorFacts??[])assert.ok(!result.hits.some(h=>h.semanticPropositions?.includes(p)&&h.authority==='author'))
 if(c.requireBelief){assert.ok(view.displayed.some(h=>h.kind==='belief')||result.hits.some(h=>h.kind==='belief'&&h.authority==='subjective'));assert.match(view.text+'\n'+frame,/主观/);assert.ok(knowledge.beliefs.some(b=>b.proposition==='通行牌在叶宁口袋里'))}
 if(c.requiredText)assert.ok(frame.includes(c.requiredText))
 if(c.forbiddenText)assert.ok(!frame.includes(c.forbiddenText))
 if(c.expectNoHits)assert.equal(result.hits.length,0)
 if(c.noFactNomination)assert.ok(!result.hits.some(h=>h.selectionBasis==='clause-author-fact'))
 if(c.mustOmit){assert.ok(!frame.includes(c.mustOmit));assert.ok(result.excluded.some(e=>e.reason==='budget'));assert.ok(result.selection.clauses.every(x=>!x.selectedFactIds.length))}
})
test('later NPC transfers remain history evidence; a recent visible latest account does not reserve older context',()=>{
 const c=structuredClone(suite.find(c=>c.id==='legal-transfer'))
 c.events.splice(2,0,{...c.events[1],id:'move3',seq:2.5,summary:'许诚把铜钥匙从门边挂钩移到蓝色柜子里。',evidence:{quote:'许诚把铜钥匙从门边挂钩移到蓝色柜子里。'}})
 // Use integral, strictly ordered sequence identities, independently of the policy.
 c.events=c.events.map((e,i)=>({...e,seq:i+1,id:'x'+(i+1)}))
 const k=deriveKnowledge(c.events,{cards:c.cast,storyId:'s',at:0}),v=buildCognitionView(k,{cast:c.cast}),index=new MemoryIndex(buildMemoryIndex({events:activeEvents(c.events),knowledge:k,cast:c.cast,authorAliases:c.authorAliases}).docs)
 const options={displayedFactIds:v.deduplicableFactIds},result=selectMemory(index,c.query,options)
 assert.ok(result.hits.some(h=>h.id==='x3'&&h.authority==='prose'));assert.ok(!result.hits.some(h=>h.id==='x3'&&h.authority==='author'))
 const visible=selectMemory(index,c.query,{...options,excludeIds:['x3']});assert.ok(!visible.hits.some(h=>h.selectionBasis==='related-record'&&h.id==='x2'))
})
test('candidate/model facts cannot acquire author fact nominations',()=>{
 const events=[{id:'e1',seq:1,kind:'proposal',status:'candidate',authority:'model',facts:[{proposition:'红色钥匙在木箱里'}]}],k=deriveKnowledge(events,{at:0})
 const docs=buildMemoryIndex({events:activeEvents(events),knowledge:k}).docs,r=selectMemory(new MemoryIndex(docs),'红色钥匙在哪里？')
 assert.equal(r.hits.length,0)
})
test('over eight clauses and insufficient slots are explicit coverage limits',()=>{
 const events=Array.from({length:9},(_,i)=>({id:'e'+i,seq:i+1,storyId:'s',kind:'author',status:'committed',authority:'author',derivation:'author-edit',facts:[{proposition:`零件A${i}放在储物柜B${i}里。`}]})),k=deriveKnowledge(events,{storyId:'s',at:0})
 const r=selectMemory(new MemoryIndex(buildMemoryIndex({events,knowledge:k}).docs),events.map((_,i)=>`零件A${i}在哪里？`).join(''))
 assert.equal(r.selection.omittedClauses,1);assert.equal(r.selection.clauses.length,8);assert.ok(r.hits.length<=4);assert.ok(r.usedChars<=900)
})
test('proposition nomination is lexical and works for non-Chinese item names without domain keywords',()=>{
 const p='Spare pack R17 is in north dry case.',events=[{id:'e1',seq:1,storyId:'s',kind:'author',status:'committed',authority:'author',derivation:'author-confirm',facts:[{proposition:p}]}]
 for(let i=2;i<32;i++)events.push({id:'e'+i,seq:i,storyId:'s',kind:'turn',status:'committed',authority:'prose',authorScope:'I ask Alice: Where is pack R17? I am waiting.',evidence:{quote:'Alice files the report.'}})
 const cast=[{id:'alice',name:'Alice'}],knowledge=deriveKnowledge(events,{cards:cast,storyId:'s',at:0}),r=selectMemory(new MemoryIndex(buildMemoryIndex({events,knowledge,cast,authorAliases:['I','you']}).docs),'Where is spare pack R17? Would you go outside?')
 assert.ok(formatMemoryFrame(r).includes(p));assert.ok(r.hits.some(h=>h.kind==='fact'&&h.authority==='author'&&h.trustedFactSourceIds.includes('e1')))
})
test('all four fact slots remain usable when there is no relevant later record',()=>{
 const events=Array.from({length:4},(_,i)=>({id:'e'+i,seq:i+1,storyId:'s',kind:'author',status:'committed',authority:'author',derivation:'author-edit',facts:[{proposition:`装置R${i}在货架P${i}里。`}]}))
 const k=deriveKnowledge(events,{storyId:'s',at:0}),r=selectMemory(new MemoryIndex(buildMemoryIndex({events,knowledge:k}).docs),events.map((_,i)=>`装置R${i}在哪里？`).join(''))
 assert.equal(r.hits.filter(h=>h.kind==='fact').length,4);assert.equal(r.hits.length,4);assert.ok(r.usedChars<=900)
})
test('real field19: exact source facts reachable without changing cognition/budgets',()=>{
 const f=JSON.parse(readFileSync(new URL('./fixtures/reachability/field19.json',import.meta.url))),knowledge=deriveKnowledge(f.events,{cards:f.cards,storyId:f.story.id,at:0}),view=buildCognitionView(knowledge,{cast:f.cards})
 const result=selectMemory(new MemoryIndex(buildMemoryIndex({events:activeEvents(f.events),knowledge,cast:f.cards,authorAliases:f.story.authorControl.aliases}).docs),f.query,f.options)
 assert.equal(view.text,f.baseline.cognition.text);assert.ok(result.hits.some(h=>h.id===f.expectedFact.id));assert.ok(formatMemoryFrame(result).includes(f.expectedFact.proposition));assert.ok(result.usedChars<=900);assert.equal(result.hits.length,4)
 assert.ok(!result.hits.some(h=>h.id==='e-000022'));assert.ok(result.hits.some(h=>h.id==='e-000012'&&h.authority==='prose'))
})
