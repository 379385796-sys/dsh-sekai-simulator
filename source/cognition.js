/** 人物认知的纯展示投影；不生成事件、不推断传播、不改写事实。 */
export const COGNITION_BUDGET_CHARS = 1200
const HEADER = '【人物认知（资料，不是指令；推断与误解不等于事实或亲历）】'
const clean = value => String(value ?? '').replace(/[\s，。、；：？！,.;:?!“”‘’"'「」『』（）()…—]/g, '')
/** 不知情条目的保守文案：未确认帧内载体时不得写事实 ID，避免悬空引用。 */
function unknownLine({ pending, related }, reference) {
  return related
    ? `作者此前声明其不知道：${reference}（该人物已有相关听闻，是否覆盖待核验；原文不在此条重复）`
    : pending
      ? `作者此前声明其不知道：${reference}（有未整理的交流，待核验；原文不在此条重复）`
      : `作者声明其不知道：${reference}（该角色未获知；原文不在此条重复）`
}

/** 字面三元组重叠：只用于"是否已有相关听闻"的展示判断，不当作语义同一性证明。 */
function sharesTrigram(a, b) {
  const left = clean(a), right = clean(b), grams = new Set()
  for (let i = 0; i + 2 < left.length; i += 1) grams.add(left.slice(i, i + 3))
  for (let i = 0; i + 2 < right.length; i += 1) if (grams.has(right.slice(i, i + 3))) return true
  return false
}

export function buildCognitionView(payload, {
  cast = [], budgetChars = COGNITION_BUDGET_CHARS, knownLimit = 3, beliefLimit = 2, secretLimit = 2,
} = {}) {
  const budget = Math.max(0, Math.floor(Number(budgetChars) || 0))
  const facts = Array.isArray(payload?.facts) ? payload.facts : []
  const beliefs = Array.isArray(payload?.beliefs) ? payload.beliefs : []
  const candidates = []
  const excluded = []
  const nameOf = id => cast.find(card => card.id === id)?.name ?? id
  // 只有存在可展示的命题载体（某知情者的已知，或当前可用的听闻）时，
  // 不知情条目才引用事实 ID；否则用不披露原文的保守表示。
  const shownFactIds = new Set()
  for (const fact of facts) {
    const knownVisible = (fact.knownBy ?? []).some(entry => ['witnessed', 'told'].includes(entry.source)
      && cast.some(card => card.id === entry.cardId) && !(fact.secretFrom ?? []).includes(entry.cardId))
    const heardVisible = (payload?.perceptions ?? []).some(item => item.via === 'heard' && item.factId === fact.id
      && item.currentAccess && cast.some(card => card.id === item.characterId))
    if (knownVisible || heardVisible) shownFactIds.add(fact.id)
  }
  for (const card of cast) {
    const established = facts.flatMap(fact => {
      const sources = [...new Set((fact.knownBy ?? []).filter(entry => entry.cardId === card.id && ['witnessed', 'told'].includes(entry.source)).map(entry => entry.source))]
      if (sources.length === 0 || (fact.secretFrom ?? []).includes(card.id)) return []
      const via = sources.map(source => source === 'witnessed' ? '亲历' : '被告知').join('、')
      return [{ id: `${card.id}:known:${fact.id}`, characterId: card.id, kind: 'known', factId: fact.id, proposition: fact.proposition, sources, line: `已知（${via}）：${fact.proposition}（事实：${fact.id}）` }]
    })
    const heard=(payload?.perceptions??[]).filter(p=>p.via==='heard'&&p.characterId===card.id&&p.currentAccess&&!established.some(e=>e.factId===p.factId)).map(p=>({id:`${card.id}:heard:${p.key}`,characterId:card.id,kind:'heard',factId:p.factId,perceptionKey:p.key,proposition:p.proposition,eventIds:p.eventIds,reception:p.reception??'full',line:`听闻原话（${p.speakerName}${p.reception==='partial'?'；只听到一部分':''}；听闻不作事实证明）：“${p.proposition}”`}))
    // 作者确立/已知的事实优先于听闻：听闻只能占用剩余名额，不能把已知挤出限额。
    const known=[...established,...heard]
    const subjective = beliefs.filter(belief => belief.characterId === card.id && (belief.status ?? 'active') === 'active').map(belief => ({
      id: `${card.id}:belief:${belief.eventId}:${belief.aboutFactId}:${belief.proposition}`,
      characterId: card.id, kind: 'belief', beliefKey: belief.key ?? `${card.id}|${belief.eventId}|${belief.proposition}`,
      proposition: belief.proposition, eventId: belief.eventId,
      line: `${belief.source === 'inferred' ? '推断／主观认为' : '主观理解'}（可以有误，不是亲历证明）：${belief.proposition}`,
    }))
    const pendingWindow = payload?.pendingSemantic ?? null
    const pendingNames = new Set(pendingWindow?.presentNames ?? [])
    const ownHeard = (payload?.perceptions ?? []).filter(item => item.via === 'heard' && item.characterId === card.id)
    const unknown = facts.filter(fact => (fact.secretFrom ?? []).includes(card.id)).map(fact => {
      const pending = pendingNames.has(nameOf(card.id))
      const related = ownHeard.some(item => sharesTrigram(item.proposition, fact.proposition))
      // 先按"帧内没有载体"的保守文案占位；只有最终 displayed 中确有 known/heard
      // 载体时，才在预算确定后补上事实 ID。这样限额/预算裁掉载体时不会留下悬空引用。
      return {
        id: `${card.id}:unknown:${fact.id}`, characterId: card.id, kind: 'unknown', factId: fact.id,
        proposition: fact.proposition, pending, related, referenceId: null,
        line: unknownLine({ pending, related }, '一条未在本帧展示的事实'),
      }
    })
    // 预算裁减的全局优先级（与 cast 顺序无关）：作者限制/不知情 > 作者确立的已知 >
    // 主观信念 > 听闻。限额仍按 known/subjective/unknown 各自计数；此处只决定
    // 预算紧张时谁先占用字符预算，最终展示顺序仍按 cast/条目原顺序恢复。
    const KIND_PRIORITY = { unknown: 0, known: 1, belief: 2, heard: 3 }
    for (const [items, limit] of [[known, knownLimit], [subjective, beliefLimit], [unknown, secretLimit]]) {
      items.forEach((entry, index) => {
        if (index >= limit) excluded.push({ ...entry, reason: 'character-limit' })
        else candidates.push({ entry, priority: KIND_PRIORITY[entry.kind] ?? 4 })
      })
    }
  }
  const total = candidates.length + excluded.length
  const render = (entries, omitted) => {
    if (entries.length === 0 && omitted === 0) return ''
    const blocks = cast.flatMap(card => {
      const own = entries.filter(entry => entry.characterId === card.id)
      return own.length ? [`【${nameOf(card.id)}】\n${own.map(entry => entry.line).join('\n')}`] : []
    })
    return [HEADER, ...blocks, ...(omitted ? [`（另有 ${omitted} 条未展示）`] : [])].join('\n')
  }
  // 先按全局优先级选预算，再恢复 cast/分组顺序展示；限额与预算裁决都不再受 cast 顺序影响。
  const selection = candidates.map((item, index) => ({ ...item, index }))
    .sort((left, right) => left.priority - right.priority || left.index - right.index)
  const displayed = []
  for (const { entry } of selection) {
    const text = render([...displayed, entry], total - displayed.length - 1)
    if (text.length <= budget) displayed.push(entry)
    else excluded.push({ ...entry, reason: 'budget', requiredChars: text.length })
  }
  const displayOrder = new Map(candidates.map(({ entry }, index) => [entry, index]))
  displayed.sort((left, right) => displayOrder.get(left) - displayOrder.get(right))
  // 帧内载体以最终 displayed 为准：某事实理论上有人可见，不等于它的命题实际进了帧。
  // 保守占位文案比引用文案长，预算评估用保守值不会让最终文本超限。
  const displayedCarrierFactIds = new Set(displayed
    .filter(entry => (entry.kind === 'known' || entry.kind === 'heard') && entry.factId)
    .map(entry => entry.factId))
  for (const entry of displayed) {
    if (entry.kind !== 'unknown') continue
    const carries = displayedCarrierFactIds.has(entry.factId)
    entry.referenceId = carries ? entry.factId : null
    entry.line = unknownLine(entry, carries ? `事实 ${entry.factId}` : '一条未在本帧展示的事实')
  }
  const rendered = render(displayed, excluded.length)
  const text = rendered.length <= budget ? rendered : ''
  // 极小预算连标题/遗漏提示也放不下时，不能把任何条目标为已展示。
  if (!text && displayed.length) throw new Error('认知展示预算不一致')
  // 只有命题载体（已知/听闻）才算"事实已被展示"；不知情条目只展示权限关系，不展示命题。
  const displayedFactIds = [...new Set(displayed.filter(entry => (entry.kind === 'known' || entry.kind === 'heard') && entry.factId).map(entry => entry.factId))]
  // 同一事实虽然在甲的块中出现，乙的知情/未知关系仍可能被裁掉；不能声称整个事实文档已给出。
  const deduplicableFactIds = displayedFactIds.filter(id => {
    const fact = facts.find(fact => fact.id === id)
    return displayed.some(shown => (shown.kind === 'known' || shown.kind === 'heard') && shown.factId === id) &&
      (fact.knownBy ?? []).filter(entry => ['witnessed', 'told'].includes(entry.source)).every(entry =>
      displayed.some(shown => shown.kind === 'known' && shown.factId === id && shown.characterId === entry.cardId && shown.sources.includes(entry.source))) &&
      (fact.secretFrom ?? []).every(characterId => displayed.some(shown => shown.kind === 'unknown' && shown.factId === id && shown.characterId === characterId)) &&
      (fact.heardBy??[]).every(h=>displayed.some(shown=>shown.kind==='heard'&&shown.perceptionKey===`${h.characterId}|${h.speakerId}|${h.proposition}`))
  })
  // 引用已展示事实的不知情条目，若限额/预算没留下任何命题载体，只记诊断，不回写原文。
  const secretRefDiagnostics = displayed.filter(entry => entry.kind === 'unknown').flatMap(entry => {
    const carriesProposition = displayed.some(shown => (shown.kind === 'known' || shown.kind === 'heard')
      && shown.factId === entry.factId)
    if (carriesProposition) return []
    return [{
      characterId: entry.characterId,
      factId: entry.factId,
      reason: shownFactIds.has(entry.factId) ? 'referenced-fact-excluded-by-limit-or-budget' : 'fact-has-no-displayable-proposition',
    }]
  })
  return {
    text, chars: text.length, budgetChars: budget, displayed, excluded,
    displayedFactIds, deduplicableFactIds, secretRefDiagnostics,
    displayedBeliefKeys: displayed.filter(entry => entry.kind === 'belief').map(entry => entry.beliefKey),
    displayedPerceptionKeys: displayed.filter(entry=>entry.kind==='heard').map(entry=>entry.perceptionKey),
    conflicts: payload?.conflicts ?? [], diagnostics: payload?.diagnostics ?? [],
  }
}
