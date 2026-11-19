import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { contextProjection, prepareContext, reconcileContext, isOwnedContext } from '../context-lifecycle.js'
import { buildEvidencePacket, observeEvidencePacket } from '../evidence.js'
import { RoleplayLabService, apply as applyHost } from '../index.js'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
const req = createRequire(process.env.D1B_RUNTIME_REQUIRE)
const { Session, SessionId } = req('@deepseek-ai/dsh-session')
const { createUserMessage } = req('@deepseek-ai/dsh-llm')
const parts = (text='current', storyId='story') => ({scene:'scene',state:'state',cognition:text,memory:'',meta:{storyId},evidenceInputs:{ledger:{events:[],lastSeq:0},story:{id:storyId},cards:[]}})
const fold = s => s.snapshotEvents().reduce(contextProjection.apply,contextProjection.init())
const fresh = id => Session.create(SessionId(id),[])
const admit = (s,p) => {
 const plan = reconcileContext(s,fold(s),p,{turn:1,step:1})
 if(plan.message)s.append('user/message',plan.message,{surfaceOp:'append'})
 return plan
}
test('replacement removes own old text from derived messages; raw history survives restore',()=>{
 const s=fresh('replace');admit(s,prepareContext('replace',parts('OLD')))
 const foreign=createUserMessage({content:[{type:'text',text:'FOREIGN'}],source:{kind:'runtime-context',sections:[{name:'other',text:'FOREIGN'}]}})
 s.append('user/message',foreign,{surfaceOp:'append'})
 const mixed={id:'mixed',role:'assistant',source:{kind:'model',provider:'phase1-mock',model:'phase1-mock-1'},content:[{type:'text',text:'NPC opens door. You took key.'}]}
 s.append('assistant/message',{turn:1,step:1,message:mixed,stream:[]},{surfaceOp:'append'})
 const plan=admit(s,prepareContext('replace',parts('NEW')))
 assert.equal(plan.retired.length,1)
 assert.ok(!JSON.stringify(s.deriveMessages()).includes('OLD'));assert.ok(JSON.stringify(s.snapshotEvents()).includes('OLD'))
 assert.deepEqual(s.deriveMessages().find(m=>m.id===foreign.id),foreign)
 assert.deepEqual(s.deriveMessages().find(m=>m.id===mixed.id),mixed)
 const restored=Session.create(SessionId('replace'),s.snapshotEvents())
 assert.deepEqual(restored.deriveMessages(),s.deriveMessages());assert.deepEqual(fold(restored),fold(s))
})
test('same source revision reuses message, repeated preparation has no log effect',()=>{
 const s=fresh('reuse'),p=parts(),m=prepareContext('reuse',p);admit(s,m)
 const count=s.snapshotEvents().length
 for(let i=0;i<10;i++){prepareContext('reuse',p);assert.equal(admit(s,prepareContext('reuse',p)).reused,true)}
 assert.equal(s.snapshotEvents().length,count)
})
test('fork identity and story identity force replacement before new admission',()=>{
 const parent=fresh('parent');admit(parent,prepareContext('parent',parts('PARENT')))
 const child=Session.create(SessionId('child'),parent.snapshotEvents())
 admit(child,prepareContext('child',parts('CHILD','branch')))
 assert.ok(!JSON.stringify(child.deriveMessages()).includes('PARENT'));assert.ok(JSON.stringify(parent.deriveMessages()).includes('PARENT'))
 assert.equal(fold(child).active[0].sessionId,'child')
})
test('disable/unbind retires own messages without reactivating previously retired text',()=>{
 const s=fresh('off');admit(s,prepareContext('off',parts('OLD')));admit(s,prepareContext('off',parts('NEW')))
 admit(s,null);assert.equal(fold(s).active.length,0);assert.equal(s.deriveMessages().length,0)
 assert.ok(JSON.stringify(s.snapshotEvents()).includes('OLD'))
})
test('legacy shared context, user quotes and tools are outside ownership',()=>{
 const s=fresh('legacy')
 for(const kind of ['user','runtime-context','plugin:other'])s.append('user/message',createUserMessage({content:[{type:'text',text:'OLD'}],source:{kind}}),{surfaceOp:'append'})
 assert.equal(fold(s).active.length,0);admit(s,prepareContext('legacy',parts('NEW')))
 assert.equal(s.deriveMessages().filter(m=>m.content[0]?.text==='OLD').length,3)
 assert.equal(isOwnedContext({...prepareContext('legacy',parts()),source:{kind:'user'}}),false)
})
test('modified derived ownership is preserved and reported, not a narrative block',()=>{
 const s=fresh('mismatch');admit(s,prepareContext('mismatch',parts('OLD')))
 const state=fold(s),proxy={id:s.id,surface:s.surface,deriveMessages:()=>s.deriveMessages().map(m=>({...m,content:[{type:'text',text:'foreign modification'}]})),append:()=>{throw Error('must not delete')}}
 const result=reconcileContext(proxy,state,prepareContext('mismatch',parts('NEW')),{turn:2,step:1})
 assert.equal(result.retired.length,0);assert.equal(result.unresolved.length,1);assert.ok(result.message)
})
test('budget exclusion changes neither fact authority nor raw history; empty view is safely retired',()=>{
 const s=fresh('budget');admit(s,prepareContext('budget',parts('shown')))
 const p=parts('');p.scene='';p.state='';assert.equal(prepareContext('budget',p),null)
 admit(s,null);assert.equal(s.deriveMessages().length,0)
})
test('new owned runtime input never becomes trusted author input; missing owned observation abstains',()=>{
 const m=prepareContext('evidence',parts('remember'))
 const packet=buildEvidencePacket({story:{id:'story'},events:[],boundary:{sessionId:'evidence',turn:1,ledgerSeq:0,nativeSeq:1},native:{origin:'host-session',sessionId:'evidence',events:[{seq:1,type:'user/message',data:m}],surfaceAtSeq:1,visibleSeqs:[1]},assembly:parts('remember')})
 assert.equal(packet.sources.find(s=>s.locator.messageId===m.id).authorInputTrusted,false)
 const observed=observeEvidencePacket(packet,{sessionId:'evidence',messages:[m],origin:'host-llm-request',lifecycle:{enabled:true,desiredRevision:m.source.revision}})
 assert.equal(observed.display.frames[0].observation,'present-exactly')
 const missing=observeEvidencePacket(packet,{sessionId:'evidence',messages:[],origin:'host-llm-request',lifecycle:{enabled:true,desiredRevision:m.source.revision}})
 assert.equal(missing.display.frames[0].observation,'not-observed');assert.ok(missing.unavailable.some(i=>i.reason==='owned-context-not-observed'))
})
test('malformed producer/revision metadata never establishes ownership',()=>{
 const m=prepareContext('malformed',parts())
 for(const source of [{...m.source,version:99},{...m.source,revision:'invented'},{...m.source,branchId:'different'},{...m.source,ledgerSeq:-1}])assert.equal(isOwnedContext({...m,source}),false)
})
test('unrelated foreign replacement preserves the projection state reference',()=>{
 const state={active:[{seq:1}]}
 assert.equal(contextProjection.apply(state,{type:'developer/message',surfaceOp:{op:'replace',startSeq:5,endSeq:5},data:{}}),state)
})
test('unavailable bound assembly preserves history and explicitly abstains',()=>{
 const service=Object.create(RoleplayLabService.prototype)
 service.getBinding=()=>({storyId:'story'})
 assert.equal(service.reconcileContextView({id:'missing'},null,{turn:1,step:1}),null)
 assert.equal(service.evidencePackets.get('missing').status,'unavailable')
})
test('host publishes no synchronous service until required registration is ready',async()=>{
 const {Context,Service}=req('@deepseek-ai/cordis'),ctx=new Context()
 let enter,release
 const entered=new Promise(resolve=>{enter=resolve}),registration=new Promise(resolve=>{release=resolve})
 class Web extends Service{constructor(c){super(c,'webServer');this.register=()=>{}}}
 class Projections extends Service{constructor(c){super(c,'sessionProjections');this.register=()=>{enter();return registration}}}
 new Web(ctx);new Projections(ctx)
 const dir=mkdtempSync(join(tmpdir(),'rp-d1b-ready-'))
 try{
  const loading=ctx.plugin({name:'ready-check',inject:['webServer','sessionProjections'],apply:applyHost},{dataDir:dir})
  await entered;assert.equal(ctx.get('roleplayLab'),undefined)
  release({stateOf:()=>({active:[]})});await loading
  assert.deepEqual(ctx.roleplayLab.contextStateOf({}),{active:[]})
 }finally{await ctx.fiber.dispose();rmSync(dir,{recursive:true,force:true})}
})

