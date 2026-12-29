/** Independently implemented bounded discourse analysis, not general Chinese SRL.
 * Quote spans -> local named roles -> scoped predicate polarity/time -> candidates.
 * No external NLP code, model or global all-present hearing inference.
 */
export const DIALOGUE_VERSION='ctv3-local/1'
const PAIRS=new Map([['“','”'],['‘','’'],['「','」'],['『','』'],['"','"']])
// 与 gate.localSpeaker 的直接归属谓词保持同一闭集，避免“回应/喊/叫/念”
// 这类明确发言在审计侧被当作 speaker-unresolved，漏掉受限信息告警（F-04）。
const SPEECH=/接过话|接上|接话|回答|答道|应道|解释|补充|提醒|告诉|问道|问|说(?:道|着)?|开口|回应|喊|叫|念/g
const TEMPORAL=/昨天|昨日|昨夜|从前|当年|曾经|回忆|梦里/g
const NONACTUAL=/如果|假如|要是|本想|本来要|打算|准备|心想|想象/g
const NEG=/没有|并未|未曾|不曾|没|未|不|非/g
// 共享证据范围契约（A02）：一条引语的听闻/受话证据只来自该引语的归属句：
// 引语前同句的分句，以及引语后同句且不是“随后/将来/移动”后续事件的分句。
// 后续事件（“随后告诉叶宁另一件事”“他准备告诉叶宁”“随后走到门外”）不得
// 反过来裁决或授权当前引语；明确接收（“叶宁听见了/听得一清二楚”）只算
// 同一受话人的同句接收证据，不能当任意积极谓词使用。
export const EVIDENCE_SCOPE_VERSION='utterance-scope/1'
const SUBSEQUENT_LEAD=/(?:随后|然后|接着|之后|事后|后来|紧接着|于是|说完|说罢|随后又|然后才|接着又|再后来|旋即|片刻后|过了一会儿|不久后|不久)/
const FUTURE_INTENT=/(?:准备|打算|计划|想要|将要|将会|明天|明日|稍后|一会儿后|第二天|将来|以后|回头再)/
const POST_MOTION=/(?:走到|走出|走开|离开|退到|退了出去|回到|跑去|跑到|冲向|冲了出去|进了|出了|告辞|动身|起身离开)/
const RECEPTION_VERB='听见|听到|听清|听得(?:一清二楚|清清楚楚|清楚|真切|明白|分明|清晰|很清)|听明白|听懂了|听进|听在耳|听着|听了'
const RECEPTION_RE=new RegExp(`(?:${RECEPTION_VERB})`)
const ONLY_HEARING=/只(?:能)?听(?:清|到|见)?(?:了)?/
const ONLY_THIS_UTTERANCE=/只(?:能)?听(?:清|到|见)?(?:了)?(?:[他她它]|对方|那人|这个人)?(?:说|讲|念|读)?的?(?:这|那|此)(?:一)?句(?:话)?/
const OTHER_SOUND_ONLY=/(?:其他|别的|其余|另外|旁)(?:的)?(?:声音|动静|话)/
const PARTIAL_MARK=/没听全|未听全|没听完整|听到一半|没听(?:清|明白|真切)|听不(?:清|明白|真切)|听得模糊/
const STRONG_BARRIER=/(?:隔音|soundproof|厚墙|铅墙|密室|封闭)/i
const escapeRe=value=>String(value??'').replace(/[.*+?^${}()|[\]\\]/g,'\\$&')

function firstEvidenceMarker(raw){
 let cut=-1
 for(const re of [SUBSEQUENT_LEAD,FUTURE_INTENT,POST_MOTION]){
  const hit=re.exec(raw)
  if(hit&&(cut<0||hit.index<cut))cut=hit.index
 }
 return cut
}

/** 同句证据范围：引语前分句 + 引语后同句分句（标注后续事件/将来/移动/明确接收）。 */
export function quoteScope(text,start,end){
 const source=String(text??''),located=locateQuotes(source)
 const q=located.quotes.find(item=>item.start<=start&&end<=item.end)
 if(!q)return null
 const map=masked(source,located.quotes)
 const prior=located.quotes.filter(item=>item.close<=q.open).at(-1)
 const lastEnd=prior?.close??0
 let sentenceRoot=q.open
 while(sentenceRoot>lastEnd&&!/[。！？!?；;\n]/.test(map[sentenceRoot-1]))sentenceRoot--
 let sentenceEnd=q.close
 while(sentenceEnd<map.length&&!/[。！？!?；;\n]/.test(map[sentenceEnd]))sentenceEnd++
 const pre=clauses(map,sentenceRoot,q.open)
 let postClosed=false
 const post=[]
 for(const clause of clauses(map,q.close,sentenceEnd)){
  const raw=source.slice(clause.start,clause.end).trim()
  if(postClosed){
   post.push({...clause,raw,subsequent:false,future:false,motion:false,reception:false,usable:false})
   continue
  }
  const cut=firstEvidenceMarker(raw)
  if(cut===0){
   post.push({...clause,raw,subsequent:SUBSEQUENT_LEAD.test(raw),future:FUTURE_INTENT.test(raw),motion:POST_MOTION.test(raw),reception:false,usable:false})
   postClosed=true
   continue
  }
  const leading=source.slice(clause.start,clause.end).length-source.slice(clause.start,clause.end).trimStart().length
  const prefixStart=clause.start+leading
  if(cut>0){
   // 同一分句先出现已发生的明确接收、再接后续/将来/移动事件时，只保留标记前
   // 的前缀（例如“叶宁听见了并决定明天告诉别人”）；从标记起的后缀及后续分句
   // 都属于另一件事，不参与当前引语的接收/障碍/授权判断。
   const prefixRaw=raw.slice(0,cut).trimEnd()
   const suffixStart=prefixStart+cut
   post.push({
    start:prefixStart,end:prefixStart+prefixRaw.length,text:source.slice(prefixStart,prefixStart+prefixRaw.length),
    raw:prefixRaw,subsequent:false,future:false,motion:false,reception:RECEPTION_RE.test(prefixRaw),usable:true,truncated:cut,
   })
   post.push({
    start:suffixStart,end:clause.end,text:source.slice(suffixStart,clause.end),
    raw:raw.slice(cut),subsequent:SUBSEQUENT_LEAD.test(raw.slice(cut)),future:FUTURE_INTENT.test(raw.slice(cut)),motion:POST_MOTION.test(raw.slice(cut)),
    reception:false,usable:false,
   })
   postClosed=true
   continue
  }
  const usable=!SUBSEQUENT_LEAD.test(raw)&&!FUTURE_INTENT.test(raw)&&!POST_MOTION.test(raw)
  post.push({...clause,raw,subsequent:false,future:false,motion:false,reception:RECEPTION_RE.test(raw),usable})
 }
 return{quote:{open:q.open,start:q.start,end:q.end,close:q.close},located,mask:map,sentenceRoot,sentenceEnd,pre,post}
}

/** 条件是否落在引语的证据范围内：引语前/状态始终有效；引语后仅同句可用分句。 */
export function conditionAppliesToQuote(scope,condition){
 if(!scope||!condition)return false
 if(condition.kind!=='body')return true
 if(condition.at<scope.quote.open)return true
 if(condition.at<scope.quote.close)return true
 // 分句边界按半开区间归属（标记所在位置属于后缀）；只有句末位置才回退到
 // 闭区间，避免“前前缀 end == 后缀 start”时把后续标记误判回前缀。
 const clause=scope.post.find(item=>condition.at>=item.start&&condition.at<item.end)
  ??scope.post.find(item=>condition.at>=item.start&&condition.at<=item.end)
 return Boolean(clause&&clause.usable)
}

/** 强物理不可能（耳罩/听不见/隔音）vs 一般屏障（隔着墙/门外）。 */
export function barrierGrade(condition){
 if(!condition)return 'general'
 if(condition.feature==='ear-cover'||condition.feature==='hearing')return 'strong'
 if(condition.feature==='location'&&STRONG_BARRIER.test(condition.quote??''))return 'strong'
 return 'general'
}

/** 分句内针对具名听者的明确接收证据；否定、部分接收、只听到一半不算完整接收。 */
export function receptionInClause(clauseText,name){
 const raw=String(clauseText??'')
 if(!raw||!name)return null
 const re=new RegExp(`${escapeRe(name)}([^，,。！？!?；;\\n]{0,8}?)(?:${RECEPTION_VERB})`)
 const hit=re.exec(raw)
 if(!hit)return null
 if(/没|未|不|无/.test(hit[1]))return null
 if(PARTIAL_MARK.test(raw))return null
 if(ONLY_HEARING.test(raw)&&!ONLY_THIS_UTTERANCE.test(raw))return null
 return{kind:'full',quote:raw}
}

/** 同一引语、同句、同一受话人的明确完整接收（只扫描可用的引语后分句）。 */
export function receptionOf(scope,name){
 if(!scope?.post||!name)return null
 for(const clause of scope.post){
  if(!clause.usable)continue
  const hit=receptionInClause(clause.raw,name)
  if(hit)return hit
 }
 return null
}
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
  // 明确的空间隔离（隔着门/墙/窗…）与“关着门/锁着门”也是可确定的位置限制；
  // 裸“门外/走到门外”不在此表：门外对话是否可闻取决于听者在屋内还是也在门外，
  // 由语义门禁 hearingAssessment 的门外/屋内分离规则按人判断，避免误伤门外直接对话。
  const LOC_CUE=/隔着?[墙门窗户玻璃帘子门板]|关着门|门关着|门锁着|锁着门|关着窗|窗关着|隔墙|墙外|隔壁|不在场|离场|离开|走出|出门|出了门|走出去|走了出去|退了出去|告辞/g
  const FUTURE_NEAR=/明天|明日|将要|将会|稍后|一会儿后|第二天/
  for(const loc of raw.matchAll(LOC_CUE)){
    if(FUTURE_NEAR.test(raw.slice(0,loc.index)))continue
    const near=polarity(raw.slice(Math.max(0,loc.index-6),loc.index))
    add('location',near===0,loc.index,{uncertain:near>1,time:'current'})
  }
  // 部分听见：只听到一部分或“没听清/听不清”都只证明部分接收，不等于完全没听见，
  // 也不等于完整听见；交给 hearingAssessment 过滤 full 候选、保留 partial 候选。
  // “只听到这一句/他说这句话”是完整接收的同句确认，不是部分接收；“只听”
  // 出现在“没听到其他声音”里只是对其它声源的否定，不能当成部分听闻。
  if(!OTHER_SOUND_ONLY.test(raw)){
   const only=ONLY_HEARING.exec(raw),onlyThis=Boolean(only)&&ONLY_THIS_UTTERANCE.test(raw),partial=PARTIAL_MARK.exec(raw)
   if(only){
    if(onlyThis)add('hearing',false,only.index,{positive:true})
    else add('partial',true,only.index)
   }else if(partial)add('partial',true,partial.index)
   else{
    for(const hear of raw.matchAll(new RegExp(RECEPTION_VERB,'g'))){const n=polarity(raw.slice(Math.max(0,hear.index-6),hear.index));add('hearing',n===1,hear.index,{uncertain:n>1,positive:n===0})}
    const unable=/听不(?:见|清)|deaf|asleep|soundproof/iu.exec(raw);if(unable)add('hearing',true,unable.index)
   }
  }
  if(/[。！？!?；;\n]/.test(s[c.end]??''))owner=null
 }
 return out
}
function restrictions(all,q,receiver,scope){
 const applicable=all.filter(c=>(!c.who||c.who===receiver.id)&&c.time==='current'&&conditionAppliesToQuote(scope,c)&&(c.kind!=='body'||c.at<q.open||(['hearing','partial'].includes(c.feature))))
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
  const scope=quoteScope(text,q.start,q.end)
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
  const postLimit=Math.min(next?.open??text.length,scope?.sentenceEnd??q.close),postClauses=clauses(mask,q.close,postLimit)
  const post=postClauses[0],postInfo=post?speechInfo(post.text,cards):null
  const postOwn=postInfo&&!(next&&mask.slice(q.close,next.open).trimEnd().endsWith('：'))?postInfo:null
  const conflict=preInfo?.actor&&postOwn?.actor&&preInfo.actor.id!==postOwn.actor.id
  const info=preInfo??postOwn
  if(!preInfo&&postOwn){roleText=post.text;roleStart=post.start}
  let speaker=info?.actor??null
  const primary=info?directed(roleText,info,cards):[]
  const recipientBasis=new Map(primary.map(card=>[card.id,'direct-address']))
  const recipientList=()=>[...recipientBasis.keys()].map(id=>cards.find(card=>card.id===id)).filter(Boolean)
  // 明确接收只在同一引语后同句的可用分句里按具名受话人识别；与直接受话人并存时
  // 逐人记录归属依据，不能把“也听见的旁听者”覆盖成直接受话人。
  const acknowledgers=cards.filter(card=>receptionOf(scope,card.name))
  for(const card of acknowledgers)if(!recipientBasis.has(card.id))recipientBasis.set(card.id,'named-reception')
  let recipients=recipientList(),basis=recipients.length?'direct-address':null
  if(!recipients.length&&acknowledgers.length)basis='named-reception'
  // An immediately adjacent explicit question-answer pair can identify its
  // recipient; never use a general "only other present person" fallback.
  if(!recipients.length&&speaker&&previous?.question&&previous.targets.some(c=>c.id===speaker.id)&&previous.speaker&&preInfo&&(/答|应|接/.test(preInfo.verb))){recipientBasis.set(previous.speaker.id,'explicit-question-answer');recipients=recipientList();basis='explicit-question-answer'}
  const spoken=text.slice(q.start,q.end),question=/[？?]/.test(spoken)&&!/[。！!]/.test(spoken)
  // Vocative is local utterance evidence, not a general pronoun resolution.
  if(!recipients.length){const voc=cards.filter(c=>spoken.startsWith(c.name+'，')||spoken.startsWith(c.name+','));if(voc.length===1){recipientBasis.set(voc[0].id,'named-vocative');recipients=recipientList();basis='named-vocative'}}
  const row={start:q.start,end:q.end,quote:spoken,speakerId:speaker?.id??null,receiverIds:recipients.map(c=>c.id),basis,status:'review',reason:null,attribution:info?evidence(text,roleStart,roleStart+roleText.length):null,speakerEvidence:preInfo?.speakerEvidence??(speaker?evidence(text,roleStart+roleText.indexOf(speaker.name),roleStart+roleText.indexOf(speaker.name)+speaker.name.length):null),receivers:[]}
  const invalid=conflict?'conflicting-speakers':!speaker?'speaker-unresolved':!info?.actual?'noncurrent-or-negated-speech':question?'question-only':!recipients.length?'receiver-unresolved':spoken.length>300?'utterance-too-long':null
  if(invalid)row.reason=invalid
  else for(const receiver of recipients){let reason=null;if(receiver.id===speaker.id)reason='self-address-unresolved';else if(aliases.some(a=>[receiver.id,receiver.name,speaker.id,speaker.name].includes(a)))reason='author-controlled-participant';else if(!present.includes(receiver.name)||!present.includes(speaker.name))reason='participant-not-in-request-scene'
   // A speaker explicitly outside/behind a wall cannot be vouched for merely
   // because only the receiver was checked. Ear-cover on the speaker alone
   // does not imply that the receiver cannot hear; scope this guard to location.
   // 同句明确接收只中和一般屏障（隔着墙/门外），不中和耳罩/听不见等强物理障碍。
   const reception=receptionOf(scope,receiver.name)
   const rawLimits=[...restrictions(conditions,q,receiver,scope),...restrictions(conditions,q,speaker,scope).filter(c=>c.feature==='location')]
   const limits=rawLimits.filter(c=>!(reception&&c.feature==='location'&&barrierGrade(c)==='general'))
   if(!reason&&limits.length)reason=limits.some(c=>c.feature==='partial')?'partial-reception':'scoped-reception-barrier'
   row.receivers.push({id:receiver.id,status:reason?'review':'eligible',reason,conditions:limits})
   if(!reason)eligible.push({characterId:receiver.id,speakerId:speaker.id,speakerName:speaker.name,proposition:spoken,start:q.start,end:q.end,recognizer:DIALOGUE_VERSION,attributionBasis:recipientBasis.get(receiver.id)??basis,attribution:row.attribution})
  }
  if(row.receivers.some(r=>r.status==='eligible'))row.status='eligible'
  candidates.push(row)
  previous={speaker,targets:recipients,question:question&&info?.actual&&!conflict&&Boolean(speaker),at:q.close}
 }
  return{version:DIALOGUE_VERSION,candidates:[...candidates,...located.incomplete],eligible,authority:'candidate-only-until-source-verification'}
}

// 语义门禁 F-02：同一个场景不等于听见。这里只做确定性的听闻条件核对，复用
// analyzeDialogue 的按人条件表（听者耳罩/明确没听见/离场/只听到一部分），再补上
// 明确的空间隔离与“门外—屋内”分离。拿不准的表述不构成障碍，不误伤普通直接对话。
const BARRIER_LOCATION=/隔着|隔墙|墙外|隔壁|不在场|离场|告辞|出了门|走出门|走出去了?|走出了|走了出去|退了出去|离开了|离开(?:房间|屋子|这里|现场|教室|屋)/
const VOICE_CARRY=/声音|传来|响起|嗓门|声线/
const isLocationBarrier=condition=>{
  if(condition.feature!=='location')return false
  const quote=condition.quote??''
  if(!BARRIER_LOCATION.test(quote))return false
  // “声音从墙外传来/门外响起”可能是隔空可闻的叙述；只有“隔着墙”这类明确
  // 隔离声源的表述才在带声音字样时仍然构成障碍。
  if(VOICE_CARRY.test(quote)&&!/隔着|隔墙/.test(quote))return false
  return true
}
const barrierView=condition=>({feature:condition.feature,who:condition.who??null,quote:condition.quote??'',start:condition.start,end:condition.end,uncertain:condition.uncertain===true})

/**
 * 对单个候选听闻 H 做确定性的听闻障碍评估。
 * @param {string} text 本轮正文（完整）
 * @param {{cards?:Array,hearerId?:string,speakerId?:string,start?:number,end?:number,state?:string,sound?:string}} options
 * @returns {{quote:object|null,receiver:Array,speaker:Array,hard:Array,partial:boolean,separation:string|null,reception:string|null,overridden:Array}}
 *  - receiver: 作用于听者的条件（hearing / ear-cover / location / partial）
 *  - speaker: 作用于说话人的位置类条件
 *  - hard: 明确障碍（scope: hearer | speaker | separation）
 *  - partial: 听者只听到一部分；仅用于过滤 full 候选，partial 候选可保留
 *  - reception: 同引语同句同一听者的明确接收（explicit-full），只中和一般屏障
 *  - overridden: 被明确接收证据中和的一般屏障（保留供审计）
 */
export function hearingAssessment(text,{cards=[],hearerId,speakerId,start,end,state='',sound=''}={}){
  const hearer=cards.find(card=>card?.id===hearerId)??null
  const speaker=cards.find(card=>card?.id===speakerId)??null
  const empty={quote:null,receiver:[],speaker:[],hard:[],partial:false,separation:null,reception:null,overridden:[]}
  if(!hearer?.name||!speaker?.name||!Number.isInteger(start)||!Number.isInteger(end))return empty
  const scope=quoteScope(text,start,end)
  if(!scope)return empty
  const q=scope.quote,mask=scope.mask
  const stateMask=masked(state,locateQuotes(state).quotes)
  // A02 真实链路回归：state 是当前装配状态帧，含“长期离场不生成、不维护动态小卡”
  // 等策略说明，不能把其中的位置词当成某句引语发生时的听闻障碍。位置限制只认
  // 本轮正文；state 只补充耳罩/听不见/部分听到等听闻条件，且不把位置词带入裁决。
  const stateConditions=conditionTable(stateMask,cards,'state')
    .filter(condition=>condition.feature==='hearing'||condition.feature==='ear-cover'||condition.feature==='partial')
  const conditions=[...stateConditions,...conditionTable(sound,cards,'sound'),...conditionTable(mask,cards,'body')]
  const receiver=restrictions(conditions,q,hearer,scope).filter(condition=>condition.feature==='hearing'||condition.feature==='ear-cover'||condition.feature==='partial'||isLocationBarrier(condition))
  const speakerLimits=restrictions(conditions,q,speaker,scope).filter(isLocationBarrier)
  // 同一引语/同句/同一听者的明确完整接收，只把“隔着墙/门外”这类一般位置屏障
  // 降为可由接收事实解释；耳罩、听不见、隔音等强物理不可能仍然硬拒。
  const reception=receptionOf(scope,hearer.name)
  const full=reception?.kind==='full'
  const overridden=[]
  const assess=(condition,scopeName)=>{
    if(full&&barrierGrade(condition)==='general'){overridden.push({scope:scopeName,...barrierView(condition)});return false}
    return true
  }
  const hard=[
    ...receiver.filter(condition=>condition.feature!=='partial'&&assess(condition,'hearer')).map(condition=>({scope:'hearer',...barrierView(condition)})),
    ...speakerLimits.filter(condition=>assess(condition,'speaker')).map(condition=>({scope:'speaker',...barrierView(condition)})),
  ]
  const partial=receiver.some(condition=>condition.feature==='partial')
  // 门外/屋内分离：只有说话人明确在门外且听者明确留在屋内（或反向）才成立。
  // 只写“某某走到门外说”而听者位置不明时不算障碍（门外的人仍可直接对话）；
  // “声音从门外传来”不是位置移动，上面的正则不会把它当作 speakerOut。
  // 分离只在同一引语的归属句与同句可用分句里成立；后续事件（随后移动/离开）
  // 不构成当前引语的听闻障碍。
  const momentText=[text.slice(scope.sentenceRoot,q.close),...scope.post.filter(item=>item.usable).map(item=>text.slice(item.start,item.end))].join(' ')
  const outAtDoor=name=>new RegExp(`${escapeRe(name)}[^，,。！？!?；;\\n]{0,8}?(?:走到|站在|待在|留在|在|去了|到了|退到|躲到|回到)门外`).test(momentText)
  const inside=name=>new RegExp(`${escapeRe(name)}[^，,。！？!?；;\\n]{0,12}?(?:屋里|屋内|房里|房间内|房间里|室内|门内|屋里头)`).test(momentText)
  let separation=null
  if(outAtDoor(speaker.name)&&inside(hearer.name))separation='speaker-outside-hearer-inside'
  else if(outAtDoor(hearer.name)&&inside(speaker.name))separation='hearer-outside-speaker-inside'
  if(separation){
    if(full)overridden.push({scope:'separation',feature:'location',who:hearer.id,quote:separation,start:q.start,end:q.end,uncertain:false})
    else hard.push({scope:'separation',feature:'location',who:hearer.id,quote:separation,start:q.start,end:q.end,uncertain:false})
  }
  return{quote:{start:q.start,end:q.end},receiver,speaker:speakerLimits,hard,partial,separation,reception:full?'explicit-full':null,overridden}
}
