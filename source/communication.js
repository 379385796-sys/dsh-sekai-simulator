import{analyzeDialogue,DIALOGUE_VERSION}from'./dialogue.js'
/** Bounded direct communication. Never derives a world fact or a belief. */
import{createHash}from'node:crypto'
import{excerpt}from'./store.js'
import{PRESENCE_STATUS,presenceNames,resolvePresence}from'./stage2/presence.js'
import{resolveEventText}from'./semantic/resolve.js'
export const COMMUNICATION_VERSION='ctv2-directed/1'
const canonical=x=>Array.isArray(x)?'['+x.map(canonical).join(',')+']':x&&typeof x==='object'?'{'+Object.keys(x).sort().map(k=>JSON.stringify(k)+':'+canonical(x[k])).join(',')+'}':JSON.stringify(x)
export const communicationHash=x=>createHash('sha256').update(typeof x==='string'?x:canonical(x)).digest('hex')
const clone=x=>JSON.parse(JSON.stringify(x)),message=e=>e?.data?.message??e?.data
// 共享状态来源（A02）：门禁与确定性听闻路径只读取经哈希核验的 state 帧，
// 不把整段 requestMessage.text（含作者输入、记忆、规则等）当作状态。
export function requestStateFrame(request){
 const frame=request?.requestMessage?.source?.frames?.find(f=>f.name==='state'),text=request?.requestMessage?.text??''
 const offset=typeof text==='string'?text.indexOf('【状态：'):-1
 const state=frame&&offset>=0?text.slice(offset,offset+frame.chars):null
 if(!state||communicationHash(state)!==frame.hash)return null
 return state
}
export const communicationText=m=>typeof m?.content==='string'?m.content:(m?.content??[]).filter(b=>b.type==='text').map(b=>b.text??'').join('')
// B2：场景证据锚与展示文本分离。展示文本是版本化渲染，不能拿来反推/证明证据；
// 证据只认结构化快照及其哈希。旧请求没有 anchor 时保留 legacy 展示匹配以自洽。
export const SCENE_ANCHOR_VERSION='ctv2-scene-anchor/1'
export const SCENE_ANCHOR_VERSION_V2='ctv2-scene-anchor/2'
const scenePresence=scene=>{
 const raw=scene?.presence
 if(!raw||typeof raw!=='object'||Array.isArray(raw))return null
 return resolvePresence({scene,confirmed:true,source:raw.source??'story-commit',sourceSeq:raw.sourceSeq??0})
}
const sceneSnapshot=scene=>{
 const presence=scenePresence(scene)
 const present=presence?presenceNames(presence):(Array.isArray(scene?.present)?scene.present:[]).map(String)
 return {time:String(scene?.time??''),location:String(scene?.location??''),light:String(scene?.light??''),sound:String(scene?.sound??''),present,...(presence?{presence:{status:presence.status,names:presence.names,declared:presence.declared,source:presence.source}}:{})}
}
export function buildSceneAnchor(scene){const snapshot=sceneSnapshot(scene);return{version:snapshot.presence?SCENE_ANCHOR_VERSION_V2:SCENE_ANCHOR_VERSION,snapshot,hash:communicationHash(snapshot)}}
export function verifySceneAnchor(request){
 const anchor=request?.sceneAnchor
 if(!anchor||!anchor.snapshot||![SCENE_ANCHOR_VERSION,SCENE_ANCHOR_VERSION_V2].includes(anchor.version))return{ok:false,reason:'scene-anchor-missing'}
 if(anchor.version===SCENE_ANCHOR_VERSION_V2&&(!anchor.snapshot.presence||![PRESENCE_STATUS.LISTED,PRESENCE_STATUS.NONE,PRESENCE_STATUS.UNLISTED,PRESENCE_STATUS.UNCONFIRMED].includes(anchor.snapshot.presence.status)))return{ok:false,reason:'scene-anchor-mismatch'}
 const expected=buildSceneAnchor(request.scene)
 if(anchor.version!==expected.version||anchor.hash!==expected.hash||communicationHash(anchor.snapshot)!==expected.hash)return{ok:false,reason:'scene-anchor-mismatch'}
 return{ok:true,reason:null}
}
const legacySceneMatches=r=>['time','location','light','sound','present'].every(k=>r.sceneText.includes(k==='present'?'在场：'+(r.scene.present.length?r.scene.present.join('、'):'（无）'):({time:'时间',location:'地点',light:'光',sound:'声'}[k]+'：'+(r.scene[k]||'未知'))))
const sceneMatches=r=>r.sceneAnchor?verifySceneAnchor(r).ok:legacySceneMatches(r)

/** Only called from the host llm/stream observation, not from HTTP body labels. */
export function captureCommunicationRequest({parts,messages,packet}){
 const story=parts.evidenceInputs.story,scene=parts.evidenceInputs.scene
 const actual=messages.find(m=>m.source?.kind==='roleplay-lab/context'&&m.source.sessionId===packet.scope.sessionId&&m.source.storyId===story.id&&m.source.textHash===communicationHash(communicationText(m))&&communicationText(m).includes(parts.scene))
 if(!actual||!scene||!parts.evidenceInputs.consistent)return null
 const result={version:COMMUNICATION_VERSION,storyId:story.id,sessionId:packet.scope.sessionId,turn:packet.scope.turn,nativeSeq:packet.boundary.nativeSeq,ledgerSeq:packet.boundary.ledgerSeq,stateVersion:story.stateVersion,sceneVersion:story.sceneVersion,inheritDigest:typeof parts.evidenceInputs.inheritDigest==='string'?parts.evidenceInputs.inheritDigest:null,worldVersion:Number.isFinite(Number(parts.evidenceInputs.worldVersion))?Number(parts.evidenceInputs.worldVersion):(Number.isFinite(Number(parts.evidenceInputs.world?.version))?Number(parts.evidenceInputs.world.version):null),scene:clone(scene),sceneAnchor:buildSceneAnchor(scene),sceneText:parts.scene,sceneHash:communicationHash(parts.scene),cards:parts.evidenceInputs.cards.map(c=>({id:c.id,name:c.name,sha256:c.sha256})),aliases:story.authorControl?.aliases??[],rulesHash:parts.meta.ruleHash,requestMessage:{id:actual.id,source:clone(actual.source),text:communicationText(actual)}}
 if(!sceneMatches(result))return null
 return clone(result)
}

/** Complete-body comparison binds this request to an actual completed native turn. */
export function bindCommunication({request,events,input,recording}){
 if(!request)return{version:COMMUNICATION_VERSION,status:'unavailable',reason:'no-verified-request'}
 const end=events.find(e=>e.seq===Number(input.turnSeq)&&e.type==='turn/end'),response=events.find(e=>e.seq===Number(input.messageSeq)&&e.type==='assistant/message')
 const start=events.filter(e=>e.type==='turn/start'&&e.seq<Number(input.messageSeq)).at(-1)
 const context=events.find(e=>e.seq<=request.nativeSeq&&message(e)?.id===request.requestMessage.id)
 const interleaved=events.some(e=>e.seq>request.nativeSeq&&e.seq<Number(input.turnSeq)&&(/compaction|checkpoint/.test(e.type)||(e.seq<Number(input.messageSeq)&&['step/start','request/header','user/message','assistant/message'].includes(e.type))||(e.seq>Number(input.messageSeq)&&e.type==='assistant/message')))
 if(!end||!response||!start||!context||interleaved||end.data.turn!==request.turn||end.data.reason?.kind!=='completed'||communicationText(message(context))!==request.requestMessage.text||start.data.turn!==request.turn||response.seq<=request.nativeSeq||end.seq<=response.seq||communicationText(message(response))!==input.assistantText||request.sessionId!==String(input.sessionId))return{version:COMMUNICATION_VERSION,status:'unavailable',reason:'native-turn-or-text-mismatch'}
 const drift=(request.sceneAnchor&&!verifySceneAnchor(request).ok)||recording.sceneVersion!==request.sceneVersion||recording.stateVersion!==request.stateVersion||communicationHash(recording.scene)!==communicationHash(request.scene)||communicationHash(recording.cards)!==communicationHash(request.cards)||recording.ledgerSeq!==request.ledgerSeq||communicationHash(recording.aliases??[])!==communicationHash(request.aliases)
 const body={version:COMMUNICATION_VERSION,status:drift?'review':'bound',reason:drift?'request-recording-source-drift':null,request:clone(request),completion:{messageSeq:response.seq,turnSeq:end.seq,textHash:communicationHash(input.assistantText)},recording:clone(recording)}
 return{...body,seal:communicationHash(body)}
}

/** Rebuilt solely from an immutable turn event's captured provenance. Hash != authority. */
export function deriveCommunication(event,{nativeEvents=[]}={}){
 try{return deriveBound(event,nativeEvents)}catch{return{status:'unavailable',reason:'malformed-communication-evidence',heard:[]}}
}
function deriveBound(event,nativeEvents){
 const c=event.evidence?.communication
 const fail=(status,reason)=>({status,reason,heard:[]})
 if(!c||c.status!=='bound')return fail(c?.status??'unavailable',c?.reason??'legacy-no-request-binding')
 const{seal,...body}=c,r=c.request,quote=event.evidence.quote
 // A complete ledger quote keeps the original path. Otherwise rebuild only from
 // the native completed turn, retaining full-body hash/length and request binding.
 let sourceMatches=communicationHash(quote)===event.evidence.textHash&&quote.length===event.evidence.textChars
 if(!sourceMatches){
  const response=nativeEvents.find(e=>e.seq===c.completion.messageSeq&&e.type==='assistant/message')
  if(response&&response.data.turn===r.turn){
   const text=communicationText(message(response)),rebuilt=excerpt(text)
   const rebound=bindCommunication({request:r,events:nativeEvents,input:{sessionId:event.evidence.sessionId,messageSeq:c.completion.messageSeq,turnSeq:c.completion.turnSeq,assistantText:text},recording:c.recording})
   sourceMatches=rebound.status==='bound'&&rebound.seal===seal&&rebuilt.quote===quote&&rebuilt.textHash===event.evidence.textHash&&rebuilt.textChars===event.evidence.textChars
  }
 }
 if(c.version!==COMMUNICATION_VERSION||seal!==communicationHash(body)||event.seq!==r.ledgerSeq+1||r.storyId!==event.storyId||r.sessionId!==event.evidence.sessionId||c.completion.messageSeq!==event.evidence.messageSeq||c.completion.turnSeq!==event.evidence.turnSeq||c.completion.textHash!==event.evidence.textHash||!sourceMatches||r.requestMessage.source.kind!=='roleplay-lab/context'||r.requestMessage.source.textHash!==communicationHash(r.requestMessage.text)||!r.requestMessage.text.includes(r.sceneText)||r.sceneHash!==communicationHash(r.sceneText)||!sceneMatches(r))return fail('unavailable','provenance-mismatch-or-truncated-body')
 // B02：正文可能只保留了头尾摘录；只有经账本全文/原生消息哈希核验的完整正文才能用于定位台词。
 // 坐标与语义链路统一相对同一全文；excerpt-only 保持 fail-closed。
 const resolved=resolveEventText(event,{nativeEvents})
 if(!resolved.verified||resolved.tier==='excerpt-only'||resolved.textHash!==event.evidence.textHash||resolved.chars!==event.evidence.textChars)return fail('unavailable','full-text-unverified')
 // Inspect the state component actually sent, not the state file read later.
 // The bounded guard only raises review; it never proves somebody did not hear.
 const state=requestStateFrame(r)
 if(!state)return fail('unavailable','request-state-frame-unavailable')
 const present=scenePresence(r.scene)?presenceNames(scenePresence(r.scene)):r.scene.present
 const analysis=analyzeDialogue(resolved.text,{cards:r.cards,present,aliases:r.aliases,state,sound:r.scene.sound})
 const heard=analysis.eligible.map(h=>({...h,via:'heard',understanding:'not-assessed',beliefAssessment:'not-assessed',semanticAuthority:'reported-utterance-not-world',eventId:event.id,eventIds:[event.id],eventSeq:event.seq,sceneVersion:r.sceneVersion,requestMessageId:r.requestMessage.id,sourceRevision:communicationHash(quote)}))
 return{status:heard.length?'accepted-hearing':'review',reason:heard.length?'local-evidence-supported':'no-supported-local-reception',recognizer:DIALOGUE_VERSION,candidates:analysis.candidates,heard}
}
