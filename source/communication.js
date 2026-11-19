import{analyzeDialogue,DIALOGUE_VERSION}from'./dialogue.js'
/** Bounded direct communication. Never derives a world fact or a belief. */
import{createHash}from'node:crypto'
import{excerpt}from'./store.js'
export const COMMUNICATION_VERSION='ctv2-directed/1'
const canonical=x=>Array.isArray(x)?'['+x.map(canonical).join(',')+']':x&&typeof x==='object'?'{'+Object.keys(x).sort().map(k=>JSON.stringify(k)+':'+canonical(x[k])).join(',')+'}':JSON.stringify(x)
export const communicationHash=x=>createHash('sha256').update(typeof x==='string'?x:canonical(x)).digest('hex')
const clone=x=>JSON.parse(JSON.stringify(x)),message=e=>e?.data?.message??e?.data
export const communicationText=m=>typeof m?.content==='string'?m.content:(m?.content??[]).filter(b=>b.type==='text').map(b=>b.text??'').join('')
const sceneMatches=r=>['time','location','light','sound','present'].every(k=>r.sceneText.includes(k==='present'?'在场：'+(r.scene.present.length?r.scene.present.join('、'):'（无）'):({time:'时间',location:'地点',light:'光',sound:'声'}[k]+'：'+(r.scene[k]||'未知'))))

/** Only called from the host llm/stream observation, not from HTTP body labels. */
export function captureCommunicationRequest({parts,messages,packet}){
 const story=parts.evidenceInputs.story,scene=parts.evidenceInputs.scene
 const actual=messages.find(m=>m.source?.kind==='roleplay-lab/context'&&m.source.sessionId===packet.scope.sessionId&&m.source.storyId===story.id&&m.source.textHash===communicationHash(communicationText(m))&&communicationText(m).includes(parts.scene))
 if(!actual||!scene||!parts.evidenceInputs.consistent)return null
 const result={version:COMMUNICATION_VERSION,storyId:story.id,sessionId:packet.scope.sessionId,turn:packet.scope.turn,nativeSeq:packet.boundary.nativeSeq,ledgerSeq:packet.boundary.ledgerSeq,stateVersion:story.stateVersion,sceneVersion:story.sceneVersion,scene:clone(scene),sceneText:parts.scene,sceneHash:communicationHash(parts.scene),cards:parts.evidenceInputs.cards.map(c=>({id:c.id,name:c.name,sha256:c.sha256})),aliases:story.authorControl?.aliases??[],rulesHash:parts.meta.ruleHash,requestMessage:{id:actual.id,source:clone(actual.source),text:communicationText(actual)}}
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
 const drift=recording.sceneVersion!==request.sceneVersion||recording.stateVersion!==request.stateVersion||communicationHash(recording.scene)!==communicationHash(request.scene)||communicationHash(recording.cards)!==communicationHash(request.cards)||recording.ledgerSeq!==request.ledgerSeq||communicationHash(recording.aliases??[])!==communicationHash(request.aliases)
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
 // Inspect the state component actually sent, not the state file read later.
 // The bounded guard only raises review; it never proves somebody did not hear.
 const frame=r.requestMessage.source.frames?.find(f=>f.name==='state'),offset=r.requestMessage.text.indexOf('【状态：')
 const state=frame&&offset>=0?r.requestMessage.text.slice(offset,offset+frame.chars):null
 if(!state||communicationHash(state)!==frame.hash)return fail('unavailable','request-state-frame-unavailable')
 const analysis=analyzeDialogue(quote,{cards:r.cards,present:r.scene.present,aliases:r.aliases,state,sound:r.scene.sound})
 const heard=analysis.eligible.map(h=>({...h,via:'heard',understanding:'not-assessed',beliefAssessment:'not-assessed',semanticAuthority:'reported-utterance-not-world',eventId:event.id,eventIds:[event.id],eventSeq:event.seq,sceneVersion:r.sceneVersion,requestMessageId:r.requestMessage.id,sourceRevision:communicationHash(quote)}))
 return{status:heard.length?'accepted-hearing':'review',reason:heard.length?'local-evidence-supported':'no-supported-local-reception',recognizer:DIALOGUE_VERSION,candidates:analysis.candidates,heard}
}
