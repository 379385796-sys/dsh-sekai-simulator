// 冻结的 v1.1.2 参考实现（仅用于 Phase04 等价性差分测试；不是产品代码）。
import { conservativeOverlap, linkTextToFact, partialOverlap, retractionOverlap, stableFactId, weakOverlap } from './reference-evidence-link.mjs'
const norm = text => String(text ?? '').replace(/\s+/g, '').toLowerCase()
const unique = list => [...new Set((Array.isArray(list) ? list : []).filter(item => item !== null && item !== undefined && item !== '').map(String))]
export function attachSecretVisibility(docs, knowledge, { cast = [] } = {}) {
  const castNames = (Array.isArray(cast) ? cast : []).map(card => String(card?.name ?? '')).filter(Boolean)
  const facts = Array.isArray(knowledge?.facts) ? knowledge.facts : []
  const retracted = Array.isArray(knowledge?.retractedFacts) ? knowledge.retractedFacts : []
  const secrets = facts.filter(fact =>
    fact && Array.isArray(fact.secretFrom) && fact.secretFrom.length > 0 &&
    String(fact.proposition ?? '').trim() !== '' && norm(fact.proposition).length >= 3)
  if (secrets.length === 0 && retracted.length === 0) return docs
  // 旧账本事实可能没有持久化 stableId；仍按归一化命题重算，避免审计稳定 ID 与文本关联都失效。
  const stableIdOf = fact => {
    if (fact?.stableId) return String(fact.stableId)
    return String(fact?.proposition ?? '').trim() === '' ? null : stableFactId(fact.proposition)
  }
  const knownStableIds = new Set([
    ...facts.map(stableIdOf),
    ...retracted.map(stableIdOf),
  ].filter(Boolean))
  // R2：记录每个 watch 词项被多少条受限事实共用，用于标记弱关联证据。
  const watchCounts = new Map()
  for (const fact of secrets) {
    for (const watch of (Array.isArray(fact.watch) ? fact.watch : [])) {
      const key = norm(watch)
      if (key.length >= 2) watchCounts.set(key, (watchCounts.get(key) ?? 0) + 1)
    }
  }
  for (const doc of docs) {
    if (!doc) continue
    const haystack = [
      doc.text, doc.proposition, ...(Array.isArray(doc.semanticPropositions) ? doc.semanticPropositions : []),
    ].filter(Boolean).join('\n')
    const auditStableIds = Array.isArray(doc.auditStableIds) ? doc.auditStableIds.map(String) : []
    const auditFactIds = Array.isArray(doc.auditFactIds) ? doc.auditFactIds.map(String) : []
    // 输出审计已判定为“猜测/转述”的引语，在记忆帧里保留为主观表述而不是越权披露。
    // 只按稳定 ID 关联；没有审计证据的文档仍按命题/watch 文本关联。
    const hedgedStableIds = new Set((Array.isArray(doc.auditRefs) ? doc.auditRefs : [])
      .filter(ref => ref && ref.code === 'knowledge-boundary-hedged-claim' && ref.stableId)
      .map(ref => String(ref.stableId)))
    const undetermined = []
    const bindings = []
    // 只诊断“仅凭宽泛 watch 才能关联”的情况：正文含完整命题时仍是强证据，不加歧义标记。
    const ambiguityOf = fact => {
      const link = linkTextToFact(haystack, fact)
      if (link.status !== 'bound' || link.basis !== 'watch') return null
      const key = norm(link.term)
      if (key.length <= 2) return { term: link.term, reason: 'watch-term-too-broad' }
      if ((watchCounts.get(key) ?? 0) > 1) return { term: link.term, reason: 'watch-shared-by-multiple-facts' }
      return null
    }
    const bind = (fact, basis, term, isRetracted) => {
      const factStableId = stableIdOf(fact)
      const key = `${factStableId ?? fact.id}|${isRetracted ? 'retracted' : 'active'}`
      if (bindings.some(item => item.key === key)) return
      const binding = {
        key,
        factId: fact.id,
        stableId: factStableId,
        proposition: fact.proposition,
        secretFrom: unique(fact.secretFrom ?? []),
        knownBy: unique((Array.isArray(fact.knownBy) ? fact.knownBy : [])
          .filter(entry => entry && ['witnessed', 'told'].includes(entry.source))
          .map(entry => entry.cardId)),
        basis,
        term,
        retracted: isRetracted,
        subjective: !isRetracted && factStableId ? hedgedStableIds.has(String(factStableId)) : false,
      }
      if (!isRetracted) {
        const ambiguity = ambiguityOf(fact)
        if (ambiguity) Object.assign(binding, { ambiguous: true, ambiguity: ambiguity.reason, ambiguousTerm: ambiguity.term })
      }
      bindings.push(binding)
    }
    const docEventIds = new Set([
      doc.evidenceId, doc.eventId, ...(Array.isArray(doc.sourceEventIds) ? doc.sourceEventIds : []),
    ].filter(Boolean).map(String))
    const eventIdsOf = fact => new Set([
      ...(Array.isArray(fact?.evidence?.eventIds) ? fact.evidence.eventIds : []),
      ...(Array.isArray(fact?.evidence?.retractEventIds) ? fact.evidence.retractEventIds : []),
    ].map(String))
    for (const fact of secrets) {
      // 1) 账本里已有明确来源的说话人审计：整段文档继承该事实的权限约束。
      //    只接受稳定 ID 的审计；旧审计只有序号 ID，跨重建可能错配，不绑定。
      const factStableId = stableIdOf(fact)
      if (factStableId && auditStableIds.includes(factStableId)) {
        bind(fact, 'speaker-audit', 'stable-id', false)
        continue
      }
      // 2) 文档直接由该事实的证据事件派生：事件 ID 是比词面更强的绑定。
      //    作者事件、正文事件、事实索引文档都保留 evidenceId/sourceEventIds。
      const factEventIds = eventIdsOf(fact)
      if ([...docEventIds].some(eventId => factEventIds.has(eventId))) {
        bind(fact, 'event-id', 'event-id', false)
        continue
      }
      const link = linkTextToFact(haystack, fact)
      if (link.status === 'bound') bind(fact, link.basis, link.term, false)
      else {
        // 旁白改写/摘要复述：完整命题未逐字出现时，只接受高覆盖的保守重合。
        // fragment-only 仍不升级为绑定，避免“4721”这类片段把整段误绑为秘密。
        const conservative = conservativeOverlap(haystack, fact)
        if (conservative) bind(fact, conservative.basis, conservative.term, false)
        else if (link.status === 'undetermined') {
          undetermined.push({ factId: fact.id, stableId: factStableId, term: link.term, reason: 'fragment-only-match' })
        } else if (auditFactIds.includes(String(fact.id))) {
          undetermined.push({ factId: fact.id, stableId: factStableId, reason: 'audit-fact-id-without-stable-id' })
        } else {
          const partial = partialOverlap(haystack, fact)
          if (partial) undetermined.push({ factId: fact.id, stableId: factStableId, term: partial.term, reason: 'partial-overlap' })
          else {
            const weak = weakOverlap(haystack, fact, { names: castNames })
            if (weak) undetermined.push({ factId: fact.id, stableId: factStableId, term: weak.term, reason: 'weak-overlap' })
          }
        }
      }
    }
    for (const fact of retracted) {
      const factStableId = stableIdOf(fact)
      if (factStableId && auditStableIds.includes(factStableId)) {
        bind(fact, 'speaker-audit', 'stable-id', true)
        continue
      }
      // 撤回目标事件 ID 直接命中旧正文：不依赖“撤回时补 watch”。
      const factEventIds = eventIdsOf(fact)
      if ([...docEventIds].some(eventId => factEventIds.has(eventId))) {
        bind(fact, 'event-id', 'event-id', true)
        continue
      }
      const link = linkTextToFact(haystack, fact)
      if (link.status === 'bound') bind(fact, link.basis, link.term, true)
      else {
        // 旧账本/无 watch 的撤回：用比 active secret 更保守的短事实关联；
        // 未决时 fail-closed，仍不把旧正文无条件当作公开内容。
        const overlap = retractionOverlap(haystack, fact, { names: castNames })
        if (overlap?.status === 'bound') {
          bind(fact, overlap.basis, overlap.term, true)
          continue
        }
        if (overlap?.status === 'undetermined') {
          undetermined.push({ factId: fact.id, stableId: factStableId, term: overlap.term, reason: 'retraction-overlap-undetermined', retracted: true })
          continue
        }
        const conservative = conservativeOverlap(haystack, fact)
        if (conservative) bind(fact, conservative.basis, conservative.term, true)
        else if (link.status === 'undetermined') {
          undetermined.push({ factId: fact.id, stableId: factStableId, term: link.term, reason: 'fragment-only-match', retracted: true })
        } else {
          const partial = partialOverlap(haystack, fact)
          if (partial) undetermined.push({ factId: fact.id, stableId: factStableId, term: partial.term, reason: 'partial-overlap', retracted: true })
          else {
            const weak = weakOverlap(haystack, fact, { names: castNames })
            if (weak) undetermined.push({ factId: fact.id, stableId: factStableId, term: weak.term, reason: 'weak-overlap', retracted: true })
          }
        }
      }
    }
    // 账本审计引用了一个当前/撤回事实表里都找不到的稳定 ID：保留诊断，不猜绑定。
    for (const stableId of auditStableIds) {
      if (!knownStableIds.has(stableId)) undetermined.push({ factId: null, stableId, reason: 'audit-fact-unresolved' })
    }
    const active = bindings.filter(item => !item.retracted)
    const withdrawn = bindings.filter(item => item.retracted)
    if (active.length > 0) {
      // 权限范围只从匹配到的当前事实取，不把证据关联本身当成新的事实声明。
      doc.secretFrom = unique(active.flatMap(item => item.secretFrom))
      doc.knownBy = unique(active.flatMap(item => item.knownBy))
      doc.secretPropositions = unique(active.map(item => item.proposition))
      if (!doc.visibilityKind) {
        doc.visibilityKind = active.every(item => item.subjective)
          ? 'subjective'
          : doc.kind === 'belief' ? 'subjective'
            : doc.kind === 'heard' ? 'reported' : 'asserted'
      }
    }
    if (withdrawn.length > 0) {
      const first = withdrawn[0]
      // 只给"断言型/事件型"文档挂撤回生命周期；heard/belief 是人物自己的
      // 记忆与信念，撤回事实不等于让人物遗忘，保留其原标签与连续性。
      if (doc.kind !== 'belief' && doc.kind !== 'heard') {
        doc.lifecycle = {
          status: 'source-retracted',
          factId: first.factId,
          stableId: first.stableId,
          proposition: first.proposition,
          basis: first.basis,
          term: first.term,
          retractEventIds: unique(withdrawn.flatMap(item => retracted
            .find(entry => (entry.stableId ?? entry.id) === (item.stableId ?? item.factId))?.evidence?.retractEventIds ?? [])),
        }
      }
      // 防御性快照：即使调用方忽略 lifecycle，旧正文仍按撤回前的限知范围处理。
      doc.secretFrom = unique([...(doc.secretFrom ?? []), ...withdrawn.flatMap(item => item.secretFrom)])
      doc.knownBy = unique([...(doc.knownBy ?? []), ...withdrawn.flatMap(item => item.knownBy)])
      doc.retractedPropositions = unique(withdrawn.map(item => item.proposition))
    }
    if (bindings.length > 0) doc.factBindings = bindings
    if (undetermined.length > 0) doc.bindingUndetermined = undetermined
  }
  return docs
}

/**
 * 判定单条记忆文档在本轮共享帧中的可见性。
 *  - show   : 无秘密标记（普通作者事实 / 正文 / 玩家行动等），行为与 M6-B 完全一致。
 *  - scope  : 有 secretFrom，仍保留给已知者与叙述者，但必须带显式限知契约；
 *             **任何有 secretFrom 的文档都不得无条件 show**。
 *  - redact : 视角角色本人被排除，或视角无法可靠确定 → 不把命题注入共享帧。
 */
