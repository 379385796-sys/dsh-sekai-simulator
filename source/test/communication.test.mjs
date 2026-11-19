import{test}from'node:test';import assert from'node:assert/strict';import{readFileSync}from'node:fs'
import{captureCommunicationRequest,bindCommunication,deriveCommunication,communicationHash as hash}from'../communication.js'
import{deriveKnowledge,buildTurnEvent}from'../store.js';import{buildCognitionView}from'../cognition.js';import{buildMemoryIndex,MemoryIndex,selectMemory,formatMemoryFrame}from'../memory.js'
const frozen=JSON.parse(readFileSync(new URL('../../corpus/cases.json',import.meta.url))),P=frozen.P,cards=[{id:'xu',name:'许诚',sha256:'x'},{id:'ye',name:'叶宁',sha256:'y'},{id:'cheng',name:'程安',sha256:'z'}]
test('M3-B4-A short provenance retains exact previous result',()=>{
 const x=bound(frozen.cases[0]);assert.deepEqual(deriveCommunication(x.e,{nativeEvents:x.events}),deriveCommunication(x.e))
})
test('M3-B4-A long body reconstructs excerpt; derivation and cognition rules stay unchanged',()=>{
 const c=frozen.cases[0],x=bound(c,{body:c.body+'\n'+'安静的房间。'.repeat(160)}),before=JSON.stringify(x)
 const r=deriveCommunication(x.e,{nativeEvents:x.events}),short=deriveCommunication(bound(c).e)
 assert.equal(r.status,short.status);assert.deepEqual(r.heard.map(h=>h.proposition),short.heard.map(h=>h.proposition));assert.ok(r.heard.length)
 const k=deriveKnowledge([fact,x.e],{cards,nativeEvents:x.events});assert.equal(k.perceptions.filter(p=>p.via==='heard').length,r.heard.length);assert.equal(k.facts.length,1);assert.equal(k.beliefs.length,0)
 assert.equal(JSON.stringify(x),before)
})
test('M3-B4-A long missing body, hidden-middle tamper, excerpt tamper and source mismatch reject',()=>{
 const c=frozen.cases[0],x=bound(c,{body:c.body+'\n'+'安静的房间。'.repeat(160)})
 assert.equal(deriveCommunication(x.e).status,'unavailable')
 for(const mutate of[
  y=>{y.events.find(e=>e.seq===5).data.content[0].text=y.input.assistantText.slice(0,600)+'改'+y.input.assistantText.slice(601)},
  y=>{y.e.evidence.quote+='改'},
  y=>{y.e.evidence.textChars++},
  y=>{y.e.evidence.sessionId='other'},
  y=>{y.events.find(e=>e.seq===5).data.turn=2},
  y=>{y.events.find(e=>e.seq===7).data.reason.kind='cancelled'},
  y=>{y.events=y.events.filter(e=>e.seq!==2)},
 ]){const y=structuredClone(x);mutate(y);const r=deriveCommunication(y.e,{nativeEvents:y.events});assert.equal(r.status,'unavailable');assert.deepEqual(r.heard,[])}
})
test('M3-B4-A excerpt reconstruction uses original whitespace and CRLF rules',()=>{
 const c=frozen.cases[0],x=bound(c,{body:'  \r\n'+c.body+'\r\n'+'静。'.repeat(400)+'\r\n  '})
 assert.notEqual(x.e.evidence.quote.length,x.e.evidence.textChars)
 assert.notEqual(deriveCommunication(x.e,{nativeEvents:x.events}).status,'unavailable')
})
export const fact={id:'e1',seq:1,storyId:'s',kind:'author',status:'committed',authority:'author',derivation:'author-edit',facts:[{proposition:P}],knowledgeEffects:[{who:'xu',source:'told',proposition:P}],secretFrom:['ye','cheng']}
export function bound(c,{seq=2,drift=false,body=c.body}={}){
 const scene={time:'上午',location:'测绘站',light:'自然光',sound:'安静',present:c.present},sceneText='【场景：s｜版本 1】\n时间：上午\n地点：测绘站\n光：自然光\n声：安静\n在场：'+(scene.present.join('、')||'（无）'),story={id:'s',sceneVersion:1,stateVersion:1,authorControl:{aliases:['来客','我','你']}}
 const state='【状态：s｜版本 1】\n'+(c.state||'NPC可以正常自主交流。'),content='上下文\n'+sceneText+'\n\n'+state,message={id:'owned',role:'user',source:{kind:'roleplay-lab/context',version:1,sessionId:'session',storyId:'s',textHash:hash(content),frames:[{name:'state',chars:state.length,hash:hash(state)}]},content:[{type:'text',text:content}]}
 const parts={scene:sceneText,meta:{ruleHash:'synthetic'},evidenceInputs:{story,scene,cards,consistent:true}},packet={scope:{sessionId:'session',turn:1},boundary:{nativeSeq:3,ledgerSeq:seq-1}}
 const request=captureCommunicationRequest({parts,messages:[message],packet}),events=[{seq:1,type:'turn/start',data:{turn:1}},{seq:2,type:'user/message',data:message},{seq:5,type:'assistant/message',data:{turn:1,content:[{type:'text',text:body}]}},{seq:7,type:'turn/end',data:{turn:1,reason:{kind:'completed'}}}],input={sessionId:'session',messageSeq:5,turnSeq:7,assistantText:body},recording={scene,aliases:story.authorControl.aliases,sceneVersion:drift?2:1,stateVersion:1,cards,ledgerSeq:seq-1}
 const communication=bindCommunication({request,events,input,recording}),e={...buildTurnEvent({...input,storyId:'s',scene,actors:cards.map(c=>c.id),stateVersion:1,sceneVersion:1}),id:'e'+seq,seq,status:'committed'}
 e.evidence.communication=communication;return{e,request,events,input,recording,parts,message,packet}
}
// Versioned expectation changes are frozen separately; V2 corpus stays intact.
const revisions=JSON.parse(readFileSync(new URL('../../corpus/natural-cases.json',import.meta.url))).v2Revisions
for(const c of frozen.cases)test('CTV2 frozen / V3 explicit revision '+c.id,()=>{
 const{e}=bound(c),before=JSON.stringify(e),r=deriveCommunication(e),k=deriveKnowledge([fact,e],{cards,storyId:'s'}),v=buildCognitionView(k,{cast:cards})
 const expected=revisions[c.id]??c.heard;assert.equal(r.heard.length,expected);assert.equal(k.perceptions.filter(p=>p.via==='heard').length,expected);assert.equal(k.facts.length,1);assert.equal(k.facts[0].proposition,P);assert.equal(k.beliefs.length,0);assert.deepEqual(e.facts,[]);assert.deepEqual(e.knowledgeEffects,[]);assert.equal(e.authority,'prose');assert.equal(JSON.stringify(e),before)
 for(const h of r.heard){assert.equal(e.evidence.quote.slice(h.start,h.end),h.proposition);assert.equal(h.beliefAssessment,'not-assessed');assert.ok(!('belief' in h))}
 if(c.id==='direct'||c.id==='bystander'){assert.ok(!k.facts[0].secretFrom.includes('ye'));assert.ok(k.facts[0].secretFrom.includes('cheng'));assert.match(v.text,/听闻原话/);assert.ok(!v.displayed.some(d=>d.kind==='unknown'&&d.characterId==='ye'));assert.ok(!k.facts[0].knownBy.some(b=>b.cardId==='ye'))}
 if(c.id==='lie'||c.id==='quoted-author'){assert.ok(k.facts[0].secretFrom.includes('ye'));assert.ok(v.text.includes(c.body.split('“')[1].split('”')[0]));assert.ok(!k.facts.some(f=>f.proposition===c.body.split('“')[1].split('”')[0]))}
 assert.ok(v.chars<=1200)
})
test('drift, failed native binding, missing provenance, corruption and truncation abstain',()=>{
 const c=frozen.cases[0];assert.equal(deriveCommunication(bound(c,{drift:true}).e).status,'review')
 const x=bound(c);assert.equal(bindCommunication({...x,events:[],input:x.input}).status,'unavailable')
 for(const mutate of[e=>delete e.evidence.communication,e=>e.evidence.communication.request.scene.present.push('坏'),e=>e.evidence.communication={status:'bound'},e=>e.evidence.textHash='bad',e=>e.evidence.textChars=999]){const e=structuredClone(x.e);mutate(e);assert.equal(deriveCommunication(e).heard.length,0)}
 const missing=structuredClone(x);missing.message.source.kind='runtime-context';assert.equal(captureCommunicationRequest({parts:missing.parts,messages:[missing.message],packet:missing.packet}),null)
})
test('historical unknown, repeated sources, local withdrawal, branch and restore',()=>{
 const c=frozen.cases[0],a=bound(c).e,b=bound(c,{seq:3}).e,retract={id:'e4',seq:4,kind:'retract',status:'committed',authority:'author',supersedes:'e2'},events=[fact,a,b,retract]
 const past=deriveKnowledge(events,{cards,lastSeq:1});assert.ok(past.facts[0].secretFrom.includes('ye'))
 const first=deriveKnowledge(events,{cards,lastSeq:2});assert.ok(!first.facts[0].secretFrom.includes('ye'))
 const both=deriveKnowledge(events,{cards,lastSeq:3});assert.deepEqual(both.perceptions.find(p=>p.via==='heard').eventIds,['e2','e3'])
 const now=deriveKnowledge(events,{cards});assert.deepEqual(now.perceptions.find(p=>p.via==='heard').eventIds,['e3']);assert.ok(!now.facts[0].secretFrom.includes('ye'))
 assert.deepEqual(deriveKnowledge(JSON.parse(JSON.stringify(events)),{cards}),now)
 const child=deriveKnowledge(events.slice(0,3),{cards,storyId:'child'});assert.deepEqual(child.perceptions.find(p=>p.via==='heard').eventIds,['e2','e3'])
 const all=deriveKnowledge([...events,{...retract,id:'e5',seq:5,supersedes:'e3'}],{cards});assert.ok(all.facts[0].secretFrom.includes('ye'))
})
test('100 turns, reduced Prompt and absent native compaction evidence do not erase hearing',()=>{
 const a=bound(frozen.cases[0]).e,events=[fact,a,...Array.from({length:100},(_,i)=>({id:'f'+i,seq:i+3,kind:'turn',authority:'prose',status:'committed',evidence:{quote:'普通日常。'}}))]
 const k=deriveKnowledge(events,{cards});assert.deepEqual(k.perceptions.find(p=>p.via==='heard').eventIds,['e2']);assert.ok(!k.facts[0].secretFrom.includes('ye'))
 const compacted={...events.at(-1),id:'summary',seq:103,evidence:{quote:'摘要称叶宁不知道路线。'}};const k2=deriveKnowledge([...events,compacted],{cards});assert.deepEqual(k2.perceptions,k.perceptions)
})
test('rendered cognition identities and memory budget/dedup agree; undisplayed hearing stays retrievable',()=>{
 const a=bound(frozen.cases[0]).e,k=deriveKnowledge([fact,a],{cards}),v=buildCognitionView(k,{cast:cards}),index=new MemoryIndex(buildMemoryIndex({events:[fact,a],knowledge:k,cast:cards}).docs)
 const r=selectMemory(index,P,{displayedFactIds:v.deduplicableFactIds,displayedPerceptionKeys:v.displayedPerceptionKeys,budgetChars:900});assert.ok(!r.hits.some(h=>h.kind==='heard'));assert.equal(formatMemoryFrame(r).length,r.usedChars)
 const hidden=buildCognitionView(k,{cast:cards,budgetChars:0}),r2=selectMemory(index,P,{displayedFactIds:hidden.deduplicableFactIds,displayedPerceptionKeys:hidden.displayedPerceptionKeys,budgetChars:900});assert.ok(r2.hits.some(h=>h.kind==='heard'||h.kind==='fact'&&h.text.includes('听闻')));assert.ok(r2.usedChars<=900);assert.ok(r2.hits.length<=4)
})
test('later explicit unknown hides current access but keeps historical speech; author fact correction does not erase quotation',()=>{
 const a=bound(frozen.cases[0]).e,unknown={...fact,id:'e3',seq:3,knowledgeEffects:[]},events=[fact,a,unknown],k=deriveKnowledge(events,{cards});assert.ok(k.facts[0].secretFrom.includes('ye'));assert.ok(k.perceptions.some(p=>p.via==='heard'&&!p.currentAccess));assert.ok(!buildCognitionView(k,{cast:cards}).displayed.some(x=>x.kind==='heard'))
 const corrected=deriveKnowledge([fact,a,{id:'e3',seq:3,kind:'retract',status:'committed',authority:'author',supersedes:'e1'}],{cards});assert.equal(corrected.facts.length,0);assert.ok(corrected.perceptions.some(p=>p.proposition===P&&p.factId===null))
})
test('literal span starts inside quotation even if speech equals a participant name',()=>{const c={...frozen.cases[0],body:'许诚对叶宁说：“许诚”'};const e=bound(c).e,h=deriveCommunication(e).heard[0];assert.equal(h.start,c.body.indexOf('“')+1)})
test('author-control drift and author-controlled named participants do not grant hearing',()=>{const x=bound(frozen.cases[0]);assert.equal(bindCommunication({...x,recording:{...x.recording,aliases:['许诚']}}).status,'review');const c=structuredClone(x.e.evidence.communication);c.request.aliases=['许诚'];const{seal,...payload}=c;c.seal=hash(payload);const e=structuredClone(x.e);e.evidence.communication=c;assert.equal(deriveCommunication(e).heard.length,0)})
test('different recipients hearing the same long quotation cannot be near-deduplicated',()=>{const q='这里保存着同一份重要通知，传阅时请保留原话以及各人实际听闻的来源。',c={body:`许诚对叶宁说：“${q}”\n许诚对程安说：“${q}”`,present:cards.map(c=>c.name)},e=bound(c).e,k=deriveKnowledge([fact,e],{cards}),docs=buildMemoryIndex({events:[fact,e],knowledge:k,cast:cards}).docs.filter(d=>d.kind==='heard'),r=selectMemory(new MemoryIndex(docs),q,{budgetChars:900,limit:4});assert.equal(r.hits.length,2);assert.equal(new Set(r.hits.map(h=>h.perceptionKey)).size,2)})
test('summary/checkpoint/interleaved requests and incomplete turns cannot authenticate speech',()=>{for(const type of['compaction/start','session/checkpoint','request/header','assistant/message']){const x=bound(frozen.cases[0]);assert.equal(bindCommunication({...x,events:[...x.events,{seq:4,type,data:{}}]}).status,'unavailable')}const x=bound(frozen.cases[0]);x.events.at(-1).data.reason.kind='cancelled';assert.equal(bindCommunication(x).status,'unavailable')})
test('explicitly contradicted NPC claim is remembered without believing or changing world truth',()=>{const x=JSON.parse(readFileSync(new URL('../../corpus/truth-conflict-extension.json',import.meta.url))),f={...fact,facts:[{proposition:P},{proposition:x.authorFact}]},e=bound({body:`许诚对叶宁说：“${x.npcUtterance}”`,present:['许诚','叶宁']}).e,k=deriveKnowledge([f,e],{cards});assert.ok(k.perceptions.some(p=>p.via==='heard'&&p.proposition===x.npcUtterance));assert.ok(!k.facts.some(f=>f.proposition===x.npcUtterance));assert.ok(k.facts.find(f=>f.proposition===x.authorFact).secretFrom.includes('ye'));assert.equal(k.beliefs.length,0);const corrected=deriveKnowledge([fact,bound(frozen.cases[0]).e,{id:'e3',seq:3,kind:'retract',authority:'author',status:'committed',supersedes:'e1'},{...fact,id:'e4',seq:4,facts:[{proposition:'明天走西侧路线，通知码是红桥五。'}],knowledgeEffects:[]}],{cards});assert.ok(corrected.facts[0].secretFrom.includes('ye'));assert.ok(corrected.perceptions.some(p=>p.via==='heard'&&p.proposition===P&&p.factId===null))})
test('actual request state barriers and missing state provenance prevent automatic reception',()=>{for(const state of['叶宁戴隔音耳罩，听不见。','Ye wears earplugs.','叶宁没有戴耳罩。']){const x=bound(frozen.cases[0]),c=x.e.evidence.communication,r=c.request,old=r.requestMessage.text.slice(r.requestMessage.text.indexOf('【状态：')),next='【状态：s｜版本 1】\n'+state;r.requestMessage.text=r.requestMessage.text.replace(old,next);r.requestMessage.source.frames=[{name:'state',chars:next.length,hash:hash(next)}];r.requestMessage.source.textHash=hash(r.requestMessage.text);delete c.seal;c.seal=hash(c);assert.equal(deriveCommunication(x.e).heard.length,state==='叶宁没有戴耳罩。'?1:0)}const x=bound(frozen.cases[0]),c=x.e.evidence.communication;delete c.request.requestMessage.source.frames;delete c.seal;c.seal=hash(c);assert.equal(deriveCommunication(x.e).status,'unavailable')})

const natural=JSON.parse(readFileSync(new URL('../../corpus/natural-cases.json',import.meta.url)))
for(const c of natural.cases)test('V3 full bound reduction '+c.id,()=>{const x=bound(c),k=deriveKnowledge([fact,x.e],{cards}),r=deriveCommunication(x.e);assert.deepEqual(r.heard.map(h=>({speaker:h.speakerId,who:h.characterId,text:h.proposition})),c.expected);assert.equal(k.facts.length,1);assert.equal(k.beliefs.length,0);assert.deepEqual(x.e.knowledgeEffects,[]);for(const h of r.heard){assert.equal(x.e.evidence.quote.slice(h.start,h.end),h.proposition);assert.equal(h.semanticAuthority,'reported-utterance-not-world')}assert.equal(new Set(k.perceptions.flatMap(p=>p.eventIds??[])).has(undefined),false)})
