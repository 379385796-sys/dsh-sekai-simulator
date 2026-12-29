/**
 * SEKAI M6-C · 共享记忆秘密可见性契约（纯函数，无 I/O、无账本写入）。
 *
 * 架构前提（必须随能力一起交接）：
 *   当前是**单一叙述者**模型。记忆帧只有一份，注入给同一个叙述者上下文，
 *   不存在「每个 NPC 各自的物理模型 / 各自的上下文」。因此本模块实现的是
 *   **上下文约束**：让共享帧不再把 secretFrom 事实无条件当作全体角色可自然
 *   带到旧事；它不是、也不能被称为不同 NPC 之间的物理隔离。
 *   不引入独立 NPC Agent，不引入多模型架构。
 *
 * 五层区分（本模块只消费既有派生结果，不新建事实）：
 *   1. 世界客观事实        knowledge.facts[].proposition（author truth）
 *   2. 特定角色已知的事实  fact.knownBy（witnessed / told）
 *   3. 特定角色错误信念    knowledge.beliefs（subjective，永不升级为事实）
 *   4. 明确不知情的秘密    fact.secretFrom
 *   5. 叙述者连续性历史    ledger / knowledge / memory index 保持原样；
 *                          仅在「注入帧」这一层做限知标注或按视角隐去。
 *
 * 不变量：不改原始账本、不全局删除历史、不把 belief/heard 升级为事实。
 */
import { conservativeOverlapFromShape, contrastGroupIndexes, linkFragments, linkTerms, normalizeLinkText, overlapShapeFromPrepared, overlapUnits, partialOverlapFromShape, retractionOverlapFromShape, stableFactId, weakOverlapFromShape } from './evidence-link.js'
import { PRESENCE_STATUS, presenceNames, resolvePresence } from './stage2/presence.js'

export const MEMORY_VISIBILITY_VERSION = 'secret-scope/2'

const norm = text => String(text ?? '').replace(/\s+/g, '').toLowerCase()
const unique = list => [...new Set((Array.isArray(list) ? list : []).filter(item => item !== null && item !== undefined && item !== '').map(String))]

/**
 * 解析本轮共享记忆帧的受众：叙事视角卡 + 在场角色。
 * viewpointCardId 是**叙事视角**（M6-B 已明确它不等于玩家控制权），
 * 这里只用它判断「本帧从谁的视角被阅读」，不用于判定玩家或授权。
 *
 * determinate=false 时（视角无法可靠确定）→ 调用方必须 fail-closed，
 * 不得凭空声称所有角色知情。
 */
export function resolveMemoryAudience({ story = null, scene = null, cast = [] } = {}) {
  const cards = Array.isArray(cast) ? cast.filter(card => card && card.id !== undefined) : []
  const byId = new Map(cards.map(card => [String(card.id), card]))
  const byName = new Map(cards.map(card => [String(card.name ?? '').trim(), card]).filter(([name]) => name !== ''))
  // B1：Stage 2 的四态 presence 是唯一在场依据。unlisted/unconfirmed 不是“无人”，
  // 但也不能据此把 secretFrom 当成“不在场可公开”，因此 determinate=false 让调用方 fail-closed。
  // none 是“确定无人”，只保留视角卡；legacy 场景继续读 scene.present。
  const hasPresence = scene?.presence && typeof scene.presence === 'object' && !Array.isArray(scene.presence)
  const presence = hasPresence ? resolvePresence({ scene, confirmed: true, source: scene.presence.source ?? 'legacy' }) : null
  const presenceUnknown = presence !== null && (presence.status === PRESENCE_STATUS.UNLISTED || presence.status === PRESENCE_STATUS.UNCONFIRMED)
  const presentRaw = hasPresence
    ? (presence.status === PRESENCE_STATUS.LISTED ? presenceNames(presence) : [])
    : (Array.isArray(scene?.present) ? scene.present : [])
  const resolved = []
  const unresolvedNames = []
  for (const raw of presentRaw) {
    const key = String(raw ?? '').trim()
    if (key === '') continue
    const card = byId.get(key) ?? byName.get(key)
    if (card) resolved.push(String(card.id))
    else unresolvedNames.push(key)
  }
  const rawViewpoint = story?.viewpointCardId
  const viewpointCardId = rawViewpoint !== null && rawViewpoint !== undefined && byId.has(String(rawViewpoint))
    ? String(rawViewpoint)
    : null
  const presentCardIds = unique([...resolved, viewpointCardId])
  // scene 完全不可得时无法确认在场名单；即使视角卡有效也必须 fail-closed（D7）。
  const sceneUnavailable = scene === null || scene === undefined
  const determinate = !sceneUnavailable && !presenceUnknown && cards.length > 0 && (story?.mode === 'pure' || Boolean(viewpointCardId))
  return {
    determinate,
    viewpointCardId,
    presentCardIds,
    unresolvedNames,
    presenceStatus: presence?.status ?? 'legacy',
    castIds: cards.map(card => String(card.id)),
    reason: determinate
      ? (story?.mode === 'pure' && !viewpointCardId ? 'third-person-narrator' : 'viewpoint-resolved')
      : (sceneUnavailable ? 'scene-unavailable'
        : (presenceUnknown ? 'presence-unknown'
          : (cards.length === 0 ? 'cast-unavailable' : 'viewpoint-unresolved'))),
  }
}

/**
 * 由已派生的 knowledge 给记忆文档附加秘密可见性元数据（纯派生，不改账本）。
 * 命中条件：文档正文 / 命题中包含某个带 secretFrom 的事实命题。
 * belief / heard 也标注，但保留其 visibilityKind；它们本来就不是世界事实，
 * 在受限视角下同样不外显，避免「借主观信念/转述原话把秘密带进共享帧」。
 */
export function attachSecretVisibility(docs, knowledge, { cast = [] } = {}) {
  const lower = value => normalizeLinkText(value).toLowerCase()
  const castNames = (Array.isArray(cast) ? cast : []).map(card => String(card?.name ?? '')).filter(Boolean)
  const facts = Array.isArray(knowledge?.facts) ? knowledge.facts : []
  const retracted = Array.isArray(knowledge?.retractedFacts) ? knowledge.retractedFacts : []
  const secrets = facts.filter(fact =>
    fact && Array.isArray(fact.secretFrom) && fact.secretFrom.length > 0 &&
    String(fact.proposition ?? '').trim() !== '' && norm(fact.proposition).length >= 3)
  if (secrets.length === 0 && retracted.length === 0) return docs

  // 角色名单元只与 cast 有关：在文档循环外预计算一次。
  const excludedUnits = new Set()
  for (const name of castNames) {
    for (const unit of overlapUnits(name)) excludedUnits.add(unit)
  }

  // 旧账本事实可能没有持久化 stableId；仍按归一化命题重算，避免审计稳定 ID 与文本关联都失效。
  const stableIdOf = fact => {
    if (fact?.stableId) return String(fact.stableId)
    return String(fact?.proposition ?? '').trim() === '' ? null : stableFactId(fact.proposition)
  }
  // 每条事实只准备一次：内容单元、角色名排除后的单元、链接词/片段、证据事件集合。
  const prepareFact = fact => {
    const proposition = String(fact?.proposition ?? '')
    const rawUnits = overlapUnits(proposition)
    return {
      fact,
      stableId: stableIdOf(fact),
      proposition: fact.proposition,
      eventIds: new Set([
        ...(Array.isArray(fact?.evidence?.eventIds) ? fact.evidence.eventIds : []),
        ...(Array.isArray(fact?.evidence?.retractEventIds) ? fact.evidence.retractEventIds : []),
      ].map(String)),
      rawUnits,
      filteredUnits: rawUnits.filter(unit => !excludedUnits.has(unit)),
      terms: linkTerms(fact),
      fragments: linkFragments(fact),
    }
  }
  const knownStableIds = new Set([...facts.map(stableIdOf), ...retracted.map(stableIdOf)].filter(Boolean))
  const secretPrep = secrets.map(prepareFact)
  const retractedPrep = retracted.map(prepareFact)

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
    const flat = lower(haystack)
    // 文本侧词元与对照组成员每文档只算一次，而不是每 (文档, 事实) 对重算。
    const textUnits = new Set(overlapUnits(flat))
    const textGroupsPresent = contrastGroupIndexes(textUnits)
    const auditStableIds = Array.isArray(doc.auditStableIds) ? doc.auditStableIds.map(String) : []
    const auditStableIdSet = new Set(auditStableIds)
    const auditFactIds = Array.isArray(doc.auditFactIds) ? doc.auditFactIds.map(String) : []
    const auditFactIdSet = new Set(auditFactIds)
    // 输出审计已判定为“猜测/转述”的引语，在记忆帧里保留为主观表述而不是越权披露。
    // 只按稳定 ID 关联；没有审计证据的文档仍按命题/watch 文本关联。
    const hedgedStableIds = new Set((Array.isArray(doc.auditRefs) ? doc.auditRefs : [])
      .filter(ref => ref && ref.code === 'knowledge-boundary-hedged-claim' && ref.stableId)
      .map(ref => String(ref.stableId)))
    const undetermined = []
    const bindings = []
    let bindingKeys = null
    // 同一个 (文档, 事实) 的 overlapShape 被保守/部分/弱关联共享，只计算一次。
    const shapeCache = new Map()
    const defaultShapeOf = f => {
      if (!shapeCache.has(f)) shapeCache.set(f, overlapShapeFromPrepared(f.rawUnits, textUnits, textGroupsPresent))
      return shapeCache.get(f)
    }
    const linkOf = f => {
      if (flat === '') return { status: 'none' }
      const term = f.terms.find(item => flat.includes(item.key))
      if (term) return { status: 'bound', basis: term.basis, term: term.term, key: term.key }
      const fragment = f.fragments.find(item => flat.includes(item.key))
      if (fragment) return { status: 'undetermined', basis: 'fragment', term: fragment.term, key: fragment.key }
      return { status: 'none' }
    }
    const weakOf = f => {
      const shape = f.rawUnits.length >= 4
        ? defaultShapeOf(f)
        : overlapShapeFromPrepared(f.rawUnits, textUnits, textGroupsPresent, { minFactUnits: 1 })
      return weakOverlapFromShape(shape, excludedUnits)
    }
    const retractionOf = f => {
      if (f.filteredUnits.length === 0) return null
      const shape = overlapShapeFromPrepared(f.rawUnits, textUnits, textGroupsPresent, { minFactUnits: 1, requireNumeric: false })
      return retractionOverlapFromShape(shape, f.filteredUnits, excludedUnits)
    }
    // 只诊断“仅凭宽泛 watch 才能关联”的情况：正文含完整命题时仍是强证据，不加歧义标记。
    const ambiguityOf = f => {
      const link = linkOf(f)
      if (link.status !== 'bound' || link.basis !== 'watch') return null
      const key = norm(link.term)
      if (key.length <= 2) return { term: link.term, reason: 'watch-term-too-broad' }
      if ((watchCounts.get(key) ?? 0) > 1) return { term: link.term, reason: 'watch-shared-by-multiple-facts' }
      return null
    }
    const bind = (f, basis, term, isRetracted) => {
      const fact = f.fact
      const factStableId = f.stableId
      const key = `${factStableId ?? fact.id}|${isRetracted ? 'retracted' : 'active'}`
      if (bindingKeys === null) bindingKeys = new Set()
      if (bindingKeys.has(key)) return
      bindingKeys.add(key)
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
        const ambiguity = ambiguityOf(f)
        if (ambiguity) Object.assign(binding, { ambiguous: true, ambiguity: ambiguity.reason, ambiguousTerm: ambiguity.term })
      }
      bindings.push(binding)
    }
    const docEventIds = new Set([
      doc.evidenceId, doc.eventId, ...(Array.isArray(doc.sourceEventIds) ? doc.sourceEventIds : []),
    ].filter(Boolean).map(String))
    for (const f of secretPrep) {
      const fact = f.fact
      // 1) 账本里已有明确来源的说话人审计：整段文档继承该事实的权限约束。
      //    只接受稳定 ID 的审计；旧审计只有序号 ID，跨重建可能错配，不绑定。
      if (f.stableId && auditStableIdSet.has(f.stableId)) {
        bind(f, 'speaker-audit', 'stable-id', false)
        continue
      }
      // 2) 文档直接由该事实的证据事件派生：事件 ID 是比词面更强的绑定。
      //    作者事件、正文事件、事实索引文档都保留 evidenceId/sourceEventIds。
      if ([...docEventIds].some(eventId => f.eventIds.has(eventId))) {
        bind(f, 'event-id', 'event-id', false)
        continue
      }
      const link = linkOf(f)
      if (link.status === 'bound') bind(f, link.basis, link.term, false)
      else {
        // 旁白改写/摘要复述：完整命题未逐字出现时，只接受高覆盖的保守重合。
        // fragment-only 仍不升级为绑定，避免“4721”这类片段把整段误绑为秘密。
        const conservative = conservativeOverlapFromShape(defaultShapeOf(f))
        if (conservative) bind(f, conservative.basis, conservative.term, false)
        else if (link.status === 'undetermined') {
          undetermined.push({ factId: fact.id, stableId: f.stableId, term: link.term, reason: 'fragment-only-match' })
        } else if (auditFactIdSet.has(String(fact.id))) {
          undetermined.push({ factId: fact.id, stableId: f.stableId, reason: 'audit-fact-id-without-stable-id' })
        } else {
          const partial = partialOverlapFromShape(defaultShapeOf(f))
          if (partial) undetermined.push({ factId: fact.id, stableId: f.stableId, term: partial.term, reason: 'partial-overlap' })
          else {
            const weak = weakOf(f)
            if (weak) undetermined.push({ factId: fact.id, stableId: f.stableId, term: weak.term, reason: 'weak-overlap' })
          }
        }
      }
    }
    for (const f of retractedPrep) {
      const fact = f.fact
      if (f.stableId && auditStableIdSet.has(f.stableId)) {
        bind(f, 'speaker-audit', 'stable-id', true)
        continue
      }
      // 撤回目标事件 ID 直接命中旧正文：不依赖“撤回时补 watch”。
      if ([...docEventIds].some(eventId => f.eventIds.has(eventId))) {
        bind(f, 'event-id', 'event-id', true)
        continue
      }
      const link = linkOf(f)
      if (link.status === 'bound') bind(f, link.basis, link.term, true)
      else {
        // 旧账本/无 watch 的撤回：用比 active secret 更保守的短事实关联；
        // 未决时 fail-closed，仍不把旧正文无条件当作公开内容。
        const overlap = retractionOf(f)
        if (overlap?.status === 'bound') {
          bind(f, overlap.basis, overlap.term, true)
          continue
        }
        if (overlap?.status === 'undetermined') {
          undetermined.push({ factId: fact.id, stableId: f.stableId, term: overlap.term, reason: 'retraction-overlap-undetermined', retracted: true })
          continue
        }
        const conservative = conservativeOverlapFromShape(defaultShapeOf(f))
        if (conservative) bind(f, conservative.basis, conservative.term, true)
        else if (link.status === 'undetermined') {
          undetermined.push({ factId: fact.id, stableId: f.stableId, term: link.term, reason: 'fragment-only-match', retracted: true })
        } else {
          const partial = partialOverlapFromShape(defaultShapeOf(f))
          if (partial) undetermined.push({ factId: fact.id, stableId: f.stableId, term: partial.term, reason: 'partial-overlap', retracted: true })
          else {
            const weak = weakOf(f)
            if (weak) undetermined.push({ factId: fact.id, stableId: f.stableId, term: weak.term, reason: 'weak-overlap', retracted: true })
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
function classifyMemoryVisibilityCore(doc, audience, cast = []) {
  const excluded = Array.isArray(doc?.secretFrom) ? doc.secretFrom.map(String) : []
  if (excluded.length === 0) return { verdict: 'show' }
  const nameOf = id => {
    const card = (Array.isArray(cast) ? cast : []).find(item => String(item?.id) === String(id))
    return card?.name ? String(card.name) : String(id)
  }
  const kind = doc.visibilityKind ?? (doc.kind === 'belief' ? 'subjective' : doc.kind === 'heard' ? 'reported' : 'asserted')
  // Pure has no fixed character viewpoint. The third-person narrator may retain
  // public narrative continuity, but restricted knowledge must not leak as if
  // every character knew it. Scene-unavailable remains fail-closed.
  if (audience?.reason === 'third-person-narrator') {
    if (kind === 'subjective') return { verdict: 'scope', reason: 'subjective-belief-not-fact', excludedPresent: [], entitledPresent: [], excludedNames: [], entitledNames: [], unresolvedNames: [], visibilityKind: kind }
    return { verdict: 'redact', reason: 'third-person-restricted-knowledge', excludedPresent: [], entitledPresent: [], excludedNames: [], entitledNames: [], unresolvedNames: [], visibilityKind: kind }
  }
  // D7：视角无法可靠确定时，一律不外显含秘密的命题（fail-closed）。
  if (!audience?.determinate) {
    return { verdict: 'redact', reason: 'viewpoint-undetermined', excludedPresent: excluded, visibilityKind: kind }
  }
  // D4：角色自己的主观猜测是合法的角色认知，不是被授予的世界事实。
  // 它必须保留但永远带 [主观信念] 标签；不因秘密过滤被悄悄删掉，
  // 也不得借此把 secret 命题升级为 known fact。
  if (kind === 'subjective') {
    return { verdict: 'scope', reason: 'subjective-belief-not-fact', excludedPresent: [], entitledPresent: [], excludedNames: excluded.map(nameOf), entitledNames: [], unresolvedNames: [], visibilityKind: kind }
  }
  const present = unique(audience.presentCardIds)
  const excludedPresent = excluded.filter(id => present.includes(id))
  if (audience.viewpointCardId && excluded.includes(String(audience.viewpointCardId))) {
    return { verdict: 'redact', reason: 'viewpoint-character-excluded', excludedPresent, visibilityKind: kind }
  }
  const known = unique(doc?.knownBy)
  // 未知视角 C：既不在 knownBy，也不在 secretFrom，不等于已经知情。
  // 视角人物没有知情证据时，不得把带 secretFrom 的命题注入本帧；
  // 这不是新增事实，只是可见性裁决的 fail-closed。
  if (audience.viewpointCardId && !known.includes(String(audience.viewpointCardId))) {
    return {
      verdict: 'redact',
      reason: 'viewpoint-not-entitled',
      excludedPresent,
      entitledPresent: [],
      excludedNames: excluded.map(nameOf),
      entitledNames: [],
      unresolvedNames: unique(audience.unresolvedNames),
      visibilityKind: kind,
    }
  }
  // R7：整段正文同时绑定多个受限事实时，并集 knownBy/secretFrom 不能代替逐条授权。
  // 只有当前视角对每一条非主观绑定都满足可见性条件，才允许未裁剪的整段正文进入本帧；
  // 任一绑定无权限即保守排除整段，不做逐句裁剪，也不删除历史事件本身。
  // 【M6 最终独立审查扩展】reported（听闻）文档与 asserted 文档同受逐绑定裁决：
  // 一段听闻原文可以同时携带多条受限事实的命题，若按并集授权，只知其一的视角
  // 会借文档级 knownBy 并集看到其余秘密原文（独立探针 B1/B2 复现）。heard 文档
  // 的撤回绑定只保留防御性快照约束，同样参与裁决，避免已撤回秘密经听闻原文外泄。
  // subjective 文档维持既有设计：主观猜测不因“不是事实”被整段删除。
  const factBindings = Array.isArray(doc?.factBindings) ? doc.factBindings.filter(item => item) : []
  const activeBindings = factBindings.filter(item => !item.retracted)
  const perBindingPool = kind === 'reported' ? factBindings : activeBindings
  if ((kind === 'asserted' || kind === 'reported') && perBindingPool.length > 1) {
    const viewpoint = String(audience.viewpointCardId ?? '')
    const blocking = perBindingPool.find(binding => {
      const bindingExcluded = Array.isArray(binding.secretFrom) ? binding.secretFrom.map(String) : []
      if (bindingExcluded.includes(viewpoint)) return true
      if (binding.subjective === true) return false
      const bindingKnown = Array.isArray(binding.knownBy) ? binding.knownBy.map(String) : []
      return !bindingKnown.includes(viewpoint)
    })
    if (blocking) {
      const bindingExcluded = Array.isArray(blocking.secretFrom) ? blocking.secretFrom.map(String) : []
      const reason = bindingExcluded.includes(viewpoint) ? 'viewpoint-character-excluded' : 'viewpoint-not-entitled-to-restricted-fact'
      return {
        verdict: 'redact',
        reason,
        factStableId: blocking.stableId ?? null,
        factId: blocking.factId ?? null,
        excludedPresent: (bindingExcluded.length > 0 ? bindingExcluded : excluded).filter(id => present.includes(id)),
        entitledPresent: [],
        excludedNames: (bindingExcluded.length > 0 ? bindingExcluded : excluded).map(nameOf),
        entitledNames: [],
        unresolvedNames: unique(audience.unresolvedNames),
        visibilityKind: kind,
      }
    }
  }
  const entitledPresent = present.filter(id => known.includes(id))
  return {
    verdict: 'scope',
    reason: excludedPresent.length > 0 ? 'mixed-knowledge-scene' : 'secret-not-unconditionally-shared',
    excludedPresent,
    entitledPresent,
    excludedNames: excluded.map(nameOf),
    entitledNames: entitledPresent.map(nameOf),
    unresolvedNames: unique(audience.unresolvedNames),
    visibilityKind: kind,
  }
}

/**
 * 可见性最终裁决：redact 理由（视角被排除/不明确/未授权）优先保留；
 * 其余情况下，只要存在无法可靠绑定的秘密证据（改写未决或审计未决），
 * 一律 fail-closed 为 `undetermined`，不得因为 `secretFrom` 为空或仅为 scope
 * 就把未决文档当作公开/已知正文。`bindings` 未决信息可能只存在于文档
 * 而没有 secretFrom 快照，因此不能再依赖 `excluded.length === 0` 短路。
 */
export function classifyMemoryVisibility(doc, audience, cast = []) {
  const verdict = classifyMemoryVisibilityCore(doc, audience, cast)
  if (verdict.verdict === 'redact') return verdict
  // 主观信念是人物自己的推测，不是世界事实断言；既有 D4 契约要求保留并标 [主观信念]，
  // 不能因片段命中秘密就被静默删除或升级。未决绑定只作诊断，不覆盖该主观裁决。
  // 无 secretFrom 的 belief 会由 core 的早退返回 show（历史 D4 契约），同样豁免。
  const subjective = doc?.kind === 'belief' || doc?.visibilityKind === 'subjective' || verdict.reason === 'subjective-belief-not-fact'
  if (subjective) return verdict
  const bindingUndetermined = Array.isArray(doc?.bindingUndetermined) && doc.bindingUndetermined.length > 0
  const auditUndetermined = Array.isArray(doc?.auditUndetermined) && doc.auditUndetermined.length > 0
  if (!bindingUndetermined && !auditUndetermined) return verdict
  return {
    ...verdict,
    verdict: 'undetermined',
    reason: bindingUndetermined ? 'binding-undetermined' : 'audit-undetermined',
    ...(bindingUndetermined ? { bindingUndetermined: doc.bindingUndetermined } : {}),
    ...(auditUndetermined ? { auditUndetermined: doc.auditUndetermined } : {}),
  }
}

/**
 * 逐人物认知视图（CharacterView）的可见性裁决。
 *
 * 复用记忆帧同一套 `classifyMemoryVisibility` 边界，而不是另写一套“是否公开”的规则：
 * 以目标人物作为单一定点视角，presentCardIds 取故事人物集合（目标人物始终纳入）。
 * 没有秘密且没有未决绑定的文档才允许成为 public；`scope` 只能进入该人物的已知集合；
 * `redact` 与 `undetermined` 均不得进入 CharacterView 的公开或已知事实。
 * 目标人物缺失时 fail-closed。
 */
export function classifyCharacterMemoryVisibility(doc, characterId, cast = []) {
  const target = String(characterId ?? '')
  if (target === '') {
    return { verdict: 'redact', reason: 'character-undetermined', excludedPresent: [], entitledPresent: [], excludedNames: [], entitledNames: [], unresolvedNames: [] }
  }
  const castList = (Array.isArray(cast) ? cast : []).map(item =>
    item && typeof item === 'object' ? item : { id: String(item) })
  const presentCardIds = unique([...castList.map(item => item.id), target])
  const verdict = classifyMemoryVisibility(doc, {
    reason: 'character',
    determinate: true,
    viewpointCardId: target,
    presentCardIds,
    unresolvedNames: [],
  }, castList)
  return verdict
}

/**
 * 帧头限知契约的保守兜底：不对全帧点名。
 *
 * M8-I：这条文案原本只在「本帧没有任何 scope 命中」时使用；现在也用于
 * 「多条秘密的知情名单彼此不一致」的情况——那种情况下任何统一名单都会
 * 自相矛盾，只能退回不点名。
 */
export const VISIBILITY_FALLBACK_NOTE = '未外显的限知旧事仅由叙述者保持连续性，不得让不知情人物凭空知悉或说出。'

/**
 * 名单不一致时的前置说明。它只声明「各有独立范围」，不列任何名字，
 * 因此不会与逐条的权限数据冲突。
 */
export const VISIBILITY_MIXED_SCOPE_PREFIX = '本帧并存多条限知旧事，知情范围各不相同，不合并为统一名单，各条只对各自的知情者成立；'

/**
 * 把本帧多条 scope 判定合并成一条可安全写进帧头的契约。
 *
 * 为什么不能直接分别取并集（M8-H §4 / M8-I D1）：
 *   秘密 A 知情 {伊莱, 凯铎}、不知情 {茉兰, 维拉}
 *   秘密 B 知情 {茉兰, 凯铎}、不知情 {伊莱, 维拉}
 *   并集后 → 「仅伊莱、凯铎、茉兰可知；茉兰、维拉、伊莱不知情」
 *   同一个人同时被写成「可知」和「不知情」，叙述者无法判断谁可以开口。
 *
 * 判定规则（保守优先）：
 *   - 所有 scope 命中的知情名单 / 不知情名单**完全一致** → 统一名单合法，沿用精确文案；
 *   - 任一条不同 → `uniform:false`，调用方必须退回不点名的兜底，不得拼接名单。
 *
 * 纯函数，只读判定结果，不改任何事实、认知或权限数据。
 */
export function aggregateScopeVerdicts(verdicts = []) {
  const list = (Array.isArray(verdicts) ? verdicts : []).filter(item => item && typeof item === 'object')
  if (list.length === 0) return { uniform: false, verdict: null, count: 0 }
  // 去重但保留首次出现顺序：名单一致时输出要与修复前逐字相同。
  const ordered = key => [...new Set((Array.isArray(key) ? key : []).map(String))]
  const signature = item => JSON.stringify([
    ordered(item.entitledNames).sort(),
    ordered(item.excludedNames).sort(),
    ordered(item.unresolvedNames).sort(),
  ])
  const first = signature(list[0])
  const uniform = list.every(item => signature(item) === first)
  if (!uniform) return { uniform: false, verdict: null, count: list.length }
  // 名单一致时并集等于任一单条，保留聚合形式以免调用方再分支。
  return {
    uniform: true,
    count: list.length,
    verdict: {
      entitledNames: ordered(list.flatMap(item => item.entitledNames ?? [])),
      excludedNames: ordered(list.flatMap(item => item.excludedNames ?? [])),
      unresolvedNames: ordered(list.flatMap(item => item.unresolvedNames ?? [])),
    },
  }
}

/**
 * 帧内限知契约文案。措辞是给叙述者的约束，不是给角色的新知识。
 * 传入的是本帧所有 scope 命中聚合后的判定，因此只在帧头出现一次。
 */
export function visibilityScopeNote(verdict) {
  const may = verdict.entitledNames?.length
    ? `仅${verdict.entitledNames.join('、')}可知`
    : '无在场人物被证实知情'
  const no = verdict.excludedNames?.length
    ? `${verdict.excludedNames.join('、')}不知情`
    : '未列出的人物不知情'
  const unresolved = verdict.unresolvedNames?.length
    ? `；另有 ${verdict.unresolvedNames.length} 名未识别在场人物按不知情处理`
    : ''
  return `${may}；${no}，勿让其说出或据此行动；限知旧事是叙述者连续性信息，不是全体角色的共同记忆${unresolved}`
}

/** 供 index.js 组装的可直接传入 selectMemory 的上下文。 */
export function memoryVisibilityContext({ story = null, scene = null, cast = [] } = {}) {
  const audience = resolveMemoryAudience({ story, scene, cast })
  return { version: MEMORY_VISIBILITY_VERSION, audience, cast }
}
