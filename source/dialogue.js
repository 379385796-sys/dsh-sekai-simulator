/** Independently implemented bounded discourse analysis, not general Chinese SRL.
 * Quote spans -> local named roles -> scoped predicate polarity/time -> candidates.
 * No external NLP code, model or global all-present hearing inference.
 */
export const DIALOGUE_VERSION='ctv3-local/1'
const PAIRS=new Map([['“','”'],['‘','’'],['「','」'],['『','』'],['"','"']])
const SPEECH=/接过话|接话|回答|答道|应道|解释|补充|提醒|告诉|问道|问|说(?:道|着)?|开口/g
const TEMPORAL=/昨天|昨日|昨夜|从前|当年|曾经|回忆|梦里/g
const NONACTUAL=/如果|假如|要是|本想|本来要|打算|准备|心想|想象/g
const NEG=/没有|并未|未曾|不曾|没|未|不|非/g
// Closed lexical class for subjectless verbal/adverbial continuations. Unknown
// nouns/pronouns never inherit a speaker merely because a name was nearby.
const CONTINUATION=['对','向','跟','转头','转身','抬头','抬眼','低声','轻声','压低','缓缓','又','再次','先','接着','于是','仍','才','补充','解释','说道','说']
const evidence=(s,start,end,kind='body')=>({kind,start,end,quote:s.slice(start,end)})

export function locateQuotes(text){
 const stack=[],quotes=[],incomplete=[]
 for(let i=0;i<text.length;i++){
  const ch=text[i]
  if(stack.length&&ch===stack.at(-1).close){const q=stack.pop();q.end=i;q.close=i+1;if(stack.length)stack.at(-1).nested=true;else quotes.push(q)}
  else if(PAIRS.has(ch))stack.push({open:i,start:i+1,close:PAIRS.get(ch),nested:false})
 }
 for(const q of stack)incomplete.push({start:q.start,open:q.open,status:'review',reason:'unclosed-quote'})
 return{quotes,incomplete}
}
function masked(text,quotes){const a=text.split('');for(const q of quotes){for(let i=q.open;i<q.close;i++)if(a[i]!=='\n')a[i]=' ';a[q.end]='\n'}return a.join('')}
function clauses(text,start=0,end=text.length){const out=[];let at=start;for(let i=start;i<=end;i++)if(i===end||/[，,。！？!?；;\n]/.test(text[i])){if(text.slice(at,i).trim())out.push({start:at,end:i,text:text.slice(at,i)});at=i+1}return out}
function mentions(s,cards){const out=[];for(const c of cards)if(c?.name)for(let p=0;(p=s.indexOf(c.name,p))>=0;p+=c.name.length)out.push({card:c,start:p,end:p+c.name.length});return out.sort((a,b)=>a.start-b.start||b.end-a.end)}
function leading(s,cards){const t=s.trimStart().replace(/^(?:但是|然而|但|而|随后|这时|一旁的|一旁|只有|接着|现在|今天|昨天|昨日|昨夜|此刻|稍后|后来|再次)+/u,'');const found=cards.filter(c=>t.startsWith(c.name));return found.length===1?found[0]:null}
function polarity(prefix){return[...prefix.matchAll(NEG)].length}
function tense(s){if(/明天|明日|将要|将会|稍后|后来|第二天|一会儿后/.test(s))return'future';const past=[...s.matchAll(TEMPORAL)].at(-1)?.index??-1,now=Math.max(s.lastIndexOf('现在'),s.lastIndexOf('今天'),s.lastIndexOf('此刻'));return past>now?'past':'current'}
function speechInfo(s,cards){
 const matches=[...s.matchAll(SPEECH)],verb=matches.at(-1)
 if(!verb)return null
 let tail=s.slice(verb.index+verb[0].length)
 for(const c of cards)tail=tail.replaceAll(c.name,'')
 if(!/^[\s：:，,道了一遍句些话和与及、]*$/u.test(tail))return null
 const actor=leading(s,cards),prefix=s.slice(0,verb.index),modal=[...s.matchAll(NONACTUAL)].length>0,neg=polarity(prefix.slice(-7))
 return{actor,verb:verb[0],verbAt:verb.index,actual:!modal&&!neg&&tense(s)==='current',reason:modal?'nonactual-speech':neg?'negated-speech':tense(s)==='past'?'historical-speech':null}
}
function directed(s,info,cards){
 const ms=mentions(s,cards),marked=ms.filter(m=>m.start>0&&/(?:对着|对|向|跟|告诉|问)$/.test(s.slice(0,m.start)))
 const first=marked.at(-1);if(!first)return[]
 const out=[first.card];let end=first.end
 for(const m of ms.filter(m=>m.start>=end)){if(m.start===first.start)continue;const link=s.slice(end,m.start);if(/^[和与及、\s]+$/.test(link)){out.push(m.card);end=m.end}}
 return[...new Map(out.map(c=>[c.id,c])).values()]
}

/** Conditions are scoped to a named subject. Unbound barriers stay review,
 * negated wearing is not negated hearing, and quoted content is not conditions.
 */
function conditionTable(s,cards,kind){
 const out=[];let owner=null
 for(const c of clauses(s)){
  const explicit=leading(c.text,cards);if(explicit)owner=explicit
  else if(/^[\s]*(?:他|她|他们|她们)/.test(c.text))owner=null
  const who=explicit??owner,raw=c.text,add=(feature,active,at,extra={})=>out.push({who:who?.id??null,feature,active,uncertain:false,time:tense(raw),...extra,...evidence(s,c.start,c.end,kind),at:c.start+at})
  const ear=/(?:耳罩|耳塞|隔音耳机|earplugs|earmuffs)/iu.exec(raw)
  if(ear){const action=/(?:戴(?:上|着|了)?|摘(?:下|掉|了)?|取下|wears?)/iu.exec(raw);if(action){const n=polarity(raw.slice(Math.max(0,action.index-6),action.index)),remove=/摘|取下/.test(action[0]);add('ear-cover',n===1?remove:!remove,action.index,{uncertain:n>1})}}
  // 离场词条：同一轮里写明的离场，必须能压过场景快照里尚未更新的在场名单。
  // 旧表只收「出门」，收不到「出了门 / 走了出去 / 退了出去」这类最常见写法
  // （M8-K 审计：`维拉拎着包袱出了门` 之后仍被判为可听者）。否定式不构成离场，
  // 按极性置为 inactive，避免「她没有离开」反而把她挡在听闻之外。
  //
  // M8-K 收尾：一个子句里可以先后出现多个词条（`没有离开，后来还是出了门`），
  // 只取首个匹配会把「先否定、后真实离场」误判成未离场。改为逐条登记，
  // 由 restrictions 的 byFeature 取最后一条裁决（与 speechInfo 取最后动词同构）。
  // 局部未来标记（明天/稍后/第二天…）不构成当前离场；`后来` 属叙事顺序词，
  // 不按未来处理——否则「后来还是出了门」会被 time!=='current' 过滤掉。
  const LOC_CUE=/隔墙|墙外|隔壁|不在场|离场|离开|走出|出门|出了门|走出去|走了出去|退了出去|告辞/g
  const FUTURE_NEAR=/明天|明日|将要|将会|稍后|一会儿后|第二天/
  for(const loc of raw.matchAll(LOC_CUE)){
    if(FUTURE_NEAR.test(raw.slice(0,loc.index)))continue
    const near=polarity(raw.slice(Math.max(0,loc.index-6),loc.index))
    add('location',near===0,loc.index,{uncertain:near>1,time:'current'})
  }
  const partial=/只(?:能)?听(?:清|到|见)?|没听全|未听全|没听完整|听到一半/.exec(raw)
  if(partial)add('partial',true,partial.index)
  else{for(const hear of raw.matchAll(/听(?:见|到|清|完|罢|后|了)/g)){const n=polarity(raw.slice(Math.max(0,hear.index-6),hear.index));add('hearing',n===1,hear.index,{uncertain:n>1,positive:n===0})}const unable=/听不(?:见|清)|deaf|asleep|soundproof/iu.exec(raw);if(unable)add('hearing',true,unable.index)}
  if(/[。！？!?；;\n]/.test(s[c.end]??''))owner=null
 }
 return out
}
function restrictions(all,q,receiver,postEnd){
 const applicable=all.filter(c=>(!c.who||c.who===receiver.id)&&c.time==='current'&&(c.kind!=='body'||c.at<q.open||(['hearing','partial'].includes(c.feature)&&c.at<postEnd)))
 const byFeature=new Map();for(const c of applicable)byFeature.set(c.feature,c)
 return [...byFeature.values()].filter(c=>c.active||c.uncertain)
}

export function analyzeDialogue(text,{cards=[],present=[],aliases=[],state='',sound=''}={}){
 const located=locateQuotes(text),mask=masked(text,located.quotes),candidates=[],eligible=[]
 const stateMask=masked(state,locateQuotes(state).quotes)
 const conditions=[...conditionTable(stateMask,cards,'state'),...conditionTable(sound,cards,'sound'),...conditionTable(mask,cards,'body')]
 let previous=null
 for(let index=0;index<located.quotes.length;index++){
  const q=located.quotes[index],next=located.quotes[index+1],lastEnd=index?located.quotes[index-1].close:0
  let sentenceRoot=q.open;while(sentenceRoot>0&&!/[。！？!?；;\n]/.test(mask[sentenceRoot-1]))sentenceRoot--
  let preStart=q.open;while(preStart>lastEnd&&!/[。！？!?；;\n]/.test(mask[preStart-1]))preStart--
  preStart=Math.max(preStart,lastEnd,q.open-180)
  let preInfo=null,subject=null,subjectEvidence=null,roleText='',roleStart=preStart
  for(const c of clauses(mask,preStart,q.open)){
   const actor=leading(c.text,cards);if(actor){subject=actor;subjectEvidence=evidence(text,c.start+c.text.indexOf(actor.name),c.start+c.text.indexOf(actor.name)+actor.name.length)}
   const info=speechInfo(c.text,cards)
   if(info){
    const inherit=!info.actor&&CONTINUATION.some(head=>c.text.trimStart().startsWith(head))&&!/^\s*[他她]/.test(c.text)
    preInfo={...info,actor:info.actor??(inherit?subject:null),speakerEvidence:subjectEvidence,actual:info.actual&&tense(mask.slice(sentenceRoot,c.end))==='current'&&!NONACTUAL.test(mask.slice(sentenceRoot,c.end))};NONACTUAL.lastIndex=0
    roleText=c.text;roleStart=c.start
   }
  }
  const postLimit=Math.min(next?.open??text.length,q.close+150),postClauses=clauses(mask,q.close,postLimit)
  const post=postClauses[0],postInfo=post?speechInfo(post.text,cards):null
  const postOwn=postInfo&&!(next&&mask.slice(q.close,next.open).trimEnd().endsWith('：'))?postInfo:null
  const conflict=preInfo?.actor&&postOwn?.actor&&preInfo.actor.id!==postOwn.actor.id
  const info=preInfo??postOwn
  if(!preInfo&&postOwn){roleText=post.text;roleStart=post.start}
  let speaker=info?.actor??null,recipients=info?directed(roleText,info,cards):[],basis=recipients.length?'direct-address':null
  let ackEnd=q.close;while(ackEnd<postLimit&&!/[。！？!?；;\n]/.test(mask[ackEnd]))ackEnd++
  const acknowledgers=conditions.filter(c=>c.kind==='body'&&c.at>=q.close&&c.at<ackEnd&&c.time==='current'&&c.feature==='hearing'&&c.positive&&!c.uncertain&&c.who).map(c=>cards.find(x=>x.id===c.who)).filter(Boolean)
  if(!recipients.length&&acknowledgers.length){recipients=[...new Map(acknowledgers.map(c=>[c.id,c])).values()];basis='named-reception'}
  // An immediately adjacent explicit question-answer pair can identify its
  // recipient; never use a general "only other present person" fallback.
  if(!recipients.length&&speaker&&previous?.question&&previous.targets.some(c=>c.id===speaker.id)&&previous.speaker&&preInfo&&(/答|应|接/.test(preInfo.verb))){recipients=[previous.speaker];basis='explicit-question-answer'}
  const spoken=text.slice(q.start,q.end),question=/[？?]/.test(spoken)&&!/[。！!]/.test(spoken)
  // Vocative is local utterance evidence, not a general pronoun resolution.
  if(!recipients.length){const voc=cards.filter(c=>spoken.startsWith(c.name+'，')||spoken.startsWith(c.name+','));if(voc.length===1){recipients=voc;basis='named-vocative'}}
  const row={start:q.start,end:q.end,quote:spoken,speakerId:speaker?.id??null,receiverIds:recipients.map(c=>c.id),basis,status:'review',reason:null,attribution:info?evidence(text,roleStart,roleStart+roleText.length):null,speakerEvidence:preInfo?.speakerEvidence??(speaker?evidence(text,roleStart+roleText.indexOf(speaker.name),roleStart+roleText.indexOf(speaker.name)+speaker.name.length):null),receivers:[]}
  const invalid=conflict?'conflicting-speakers':!speaker?'speaker-unresolved':!info?.actual?'noncurrent-or-negated-speech':question?'question-only':!recipients.length?'receiver-unresolved':spoken.length>300?'utterance-too-long':null
  if(invalid)row.reason=invalid
  else for(const receiver of recipients){let reason=null;if(receiver.id===speaker.id)reason='self-address-unresolved';else if(aliases.some(a=>[receiver.id,receiver.name,speaker.id,speaker.name].includes(a)))reason='author-controlled-participant';else if(!present.includes(receiver.name)||!present.includes(speaker.name))reason='participant-not-in-request-scene'
   // A speaker explicitly outside/behind a wall cannot be vouched for merely
   // because only the receiver was checked. Ear-cover on the speaker alone
   // does not imply that the receiver cannot hear; scope this guard to location.
   const limits=[...restrictions(conditions,q,receiver,postLimit),...restrictions(conditions,q,speaker,postLimit).filter(c=>c.feature==='location')];if(!reason&&limits.length)reason=limits.some(c=>c.feature==='partial')?'partial-reception':'scoped-reception-barrier'
   row.receivers.push({id:receiver.id,status:reason?'review':'eligible',reason,conditions:limits})
   if(!reason)eligible.push({characterId:receiver.id,speakerId:speaker.id,speakerName:speaker.name,proposition:spoken,start:q.start,end:q.end,recognizer:DIALOGUE_VERSION,attributionBasis:basis,attribution:row.attribution})
  }
  if(row.receivers.some(r=>r.status==='eligible'))row.status='eligible'
  candidates.push(row)
  previous={speaker,targets:recipients,question:question&&info?.actual&&!conflict&&Boolean(speaker),at:q.close}
 }
 return{version:DIALOGUE_VERSION,candidates:[...candidates,...located.incomplete],eligible,authority:'candidate-only-until-source-verification'}
}
