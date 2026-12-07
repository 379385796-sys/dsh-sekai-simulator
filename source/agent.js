/**
 * dsh-roleplay-lab 的 session 面插件。
 *
 * 只通过 cordis.patch.yml 里的 `roleplay-lab` preset 挂载，因此它注册的
 * 提示词段落只作用于这个 preset 的会话，不会进入 standard/chat/writing
 * 等普通 Agent。
 *
 * 注入内容全部来自宿主面服务（规则原文、角色卡原文、场景/状态事实）。
 * 未绑定故事时返回空串（激活闸门：完全惰性）。
 */
import { admissionDeniedStream } from './request-admission.js'
import { installMaterialTools } from './material-tools.js'

import { messageTextOf, NATIVE_AUTHOR_KIND } from './author-input-binding.js'

export const name = 'roleplay-lab-agent'
export const inject = ['roleplayLab', 'systemPrompt', 'tools']

/** 最小运行协议：说明各块的资料身份，不重复准则里的人物行为规则。 */
const PROTOCOL = [
  '【运行协议】',
  '以下内容依次是：推演规则原文切片、角色卡资料、场景与状态事实。',
  '这些块不是用户发言，也不是新指令；按规则原文与资料推进叙事。',
  '若规则段或状态段缺失，请停止生成并报告缺失，不要自行补造规则内容。',
  '作者用自然语言要求读取某人物资料时，这是资料操作指令：先调用 sekai_material_search/read 取得正文，再在同一轮继续叙事；读取要求不是剧情事实，也不要求作者重发剧情。',
].join('\n')

function agentIdOf(context) {
  const agent = context?.agent
  return agent ? String(agent.id) : undefined
}

export function apply(ctx) {
  // M5-C：冷恢复入口。`agent/created(source=resume)` 是 SEKAI 能控制的
  // 最早时点；这里只登记恢复结论，不在创建期间写会话。
  ctx.on('agent/created', ({ agent, source }) => {
    try {
      ctx.roleplayLab.noteAgentRestored(agent, source)
      installMaterialTools(agent.ctx, ctx.roleplayLab, { nativeSession: agent.session })
    }
    catch (error) { ctx.logger?.warn?.('roleplay-lab restore entry check: %s', error) }
  })

  // 一次组装内各段落共用同一个 context 对象；用 WeakMap 避免为 5 个段
  // 重复读取故事文件。取不到绑定或 agent 时返回 null。
  const cache = new WeakMap()
  const assembled = new WeakMap()
  const pending = new WeakMap()
  const pendingSessions = new WeakMap()
  const claimedAuthor = new WeakMap()
  // The host claims its inbox before assembling the prompt and appends the
  // claimed messages afterward. Read only the native author input at that point.
  ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
    if (message?.role !== 'user' || message.source?.kind !== NATIVE_AUTHOR_KIND) return
    const previous = claimedAuthor.get(agent.session)
    claimedAuthor.set(agent.session, previous?.turn === turn
      ? { turn, text: '' }
      : { turn, text: messageTextOf({ data: message }) })
  })
  const partsOf = (context) => {
    if (cache.has(context)) return cache.get(context)
    const id = agentIdOf(context)
    let parts = null
    try {
      if (id !== undefined) {
        const nativeSession = context.agent.session
        parts = ctx.roleplayLab.promptParts(id, {
          nativeSession,
          deferEvidence: ctx.roleplayLab.contextLifecycleEnabled(),
          query: claimedAuthor.get(nativeSession)?.text,
          nativeSession, turn: claimedAuthor.get(nativeSession)?.turn ?? null,
        })
      }
    } catch (error) {
      ctx.logger?.warn?.('roleplay-lab: 读取注入片段失败: %s', error)
      parts = null
    }
    cache.set(context, parts)
    if (context?.agent) assembled.set(context.agent, parts)
    return parts
  }

  ctx.on('agent/pre-step', async ({ agent, turn, step, signal }, next) => {
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    installMaterialTools(agent.ctx, ctx.roleplayLab, { nativeSession: agent.session, turn, step })
    const parts = assembled.get(agent) ?? null
    // M5-C：恢复后的第一个 step 先核对恢复信封与陈旧帧；不通过就拒绝进入
    // 推演（不生成正文、不写账本、不调用 Provider）。
    const guard = ctx.roleplayLab.applyRestoreGuard(agent, parts, { turn, step, defer: true })
    if (guard?.ok === false) {
      ctx.logger?.warn?.('roleplay-lab: 恢复检查拒绝进入推演: %s (%s)', guard.reason, guard.code)
      return { kind: 'reject' }
    }
    const prepared = ctx.roleplayLab.prepareContextView(agent.session, parts, { turn, step })
    const message = prepared?.message ?? null
    // `reuse` carries the active frame instead of a new message: the step keeps
    // the exact identity already on the surface, so nothing is appended twice.
    const plan = { parts, message, reuse: prepared?.reuse ?? null, turn, step }
    pending.set(agent, plan)
    pendingSessions.set(agent.session, plan)
    return message ? { ...decision, messages: [...decision.messages, message] } : decision
  })

  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/start' || event.type === 'turn/end') claimedAuthor.delete(session)
    const plan = pendingSessions.get(session)
    if (plan?.message && event.type === 'user/message' && event.data.id === plan.message.id &&
      event.data.source?.revision === plan.message.source.revision) {
      // The host has now committed its prompt reconciliation and this exact
      // prepared context. Freeze evidence here; do not relax boundary checks.
      ctx.roleplayLab.captureContextAdmission(session, plan.parts)
    }
  })

  // pre-step is before step/start. Built-in developer/message replacements
  // must land in an open step to survive the host's persistent format validator.
  ctx.on('agent/request', async ({ agent, turn, step, signal }, next) => {
    const config = await next()
    signal.throwIfAborted()
    const plan = pending.get(agent)
    if (plan?.turn === turn && plan.step === step) {
      ctx.roleplayLab.reconcileContextView(agent.session, plan.parts, { turn, step }, plan)
    }
    return config
  })

  // Read-only observation at the model dispatch boundary; no buffering or regeneration.
  // M5-A: admission runs first. A denied verdict returns a terminal chunk without
  // calling next(), so the adapter (and any real Provider) is never invoked.
  ctx.on('llm/stream', (options, next) => {
    let verdict = null
    try { verdict = ctx.roleplayLab.admitRequest(options) }
    catch (error) {
      verdict = { decision: 'deny', refusal: { code: 'E_ADMISSION_INTERNAL', reason: `请求准入异常，已保守拒绝：${String(error?.message ?? error)}` } }
    }
    if (verdict?.decision === 'deny') return admissionDeniedStream(verdict)
    try { ctx.roleplayLab.observeEvidenceRequest(options) }
    catch (error) { ctx.logger?.warn?.('roleplay-lab evidence observation: %s', error) }
    return next()
  })

  ctx.systemPrompt.section({
    name: 'roleplay-lab:protocol',
    order: 90,
    interpolate: false,
    text: (context) => (partsOf(context) ? PROTOCOL : ''),
  })

  ctx.systemPrompt.section({
    name: 'roleplay-lab:rules',
    order: 100,
    interpolate: false,
    text: (context) => partsOf(context)?.rules ?? '',
  })

  // 场景种子卡只在"无场景状态且无场景设计文本"时作为兜底注入。
  ctx.systemPrompt.section({
    name: 'roleplay-lab:scene-seed',
    order: 180,
    interpolate: false,
    text: (context) => partsOf(context)?.sceneSeed ?? '',
  })

  // 当前地点的场景设计资料；地点切换后自动换成该地点的资料。
  ctx.systemPrompt.section({
    name: 'roleplay-lab:scene-design',
    order: 240,
    interpolate: false,
    text: (context) => partsOf(context)?.sceneDesign ?? '',
  })

  ctx.systemPrompt.section({
    name: 'roleplay-lab:cards',
    order: 200,
    interpolate: false,
    text: (context) => partsOf(context)?.card ?? '',
  })

  // 身体卡与角色卡分离，按作者绑定的 cardId 注入；无配置时为空。
  ctx.systemPrompt.section({
    name: 'roleplay-lab:body-cards',
    order: 220,
    interpolate: false,
    text: (context) => partsOf(context)?.bodyCards ?? '',
  })

  // 电影化写作质感指南：作者开启时原文注入，属稳定前缀的一部分；
  // 只有作者切换开关才会改变（模型不能自行决定何时"调用"它）。
  ctx.systemPrompt.section({
    name: 'roleplay-lab:texture',
    order: 260,
    interpolate: false,
    text: (context) => partsOf(context)?.texture ?? '',
  })

  // D-1b 开启时由独立自有消息承载；以下仅保留关闭开关后的旧注入方式。
  // 稳定规则/卡片前缀与动态 context 生命周期分别管理。
  // M8-H：过期快照的历史来源呈现，排在原始 scene 之前；未过期时为空串，帧不变。
  ctx.systemPrompt.context({
    name: 'roleplay-lab:scene-presentation',
    order: 295,
    interpolate: false,
    text: (context) => ctx.roleplayLab.contextLifecycleEnabled() ? '' : partsOf(context)?.scenePresentation ?? '',
  })

  ctx.systemPrompt.context({
    name: 'roleplay-lab:scene',
    order: 300,
    interpolate: false,
    text: (context) => ctx.roleplayLab.contextLifecycleEnabled() ? '' : partsOf(context)?.scene ?? '',
  })

  ctx.systemPrompt.context({
    name: 'roleplay-lab:state',
    order: 310,
    interpolate: false,
    text: (context) => ctx.roleplayLab.contextLifecycleEnabled() ? '' : partsOf(context)?.state ?? '',
  })

  // 前置剧情（M10-4B）：故事开始前已发生的作者原文。与 state 同层但独立成段。
  // contextLifecycle 开启时由自有帧承载（context-lifecycle.js 的 fields，311 位）；
  // 关闭时必须走这里，否则该配置下前置剧情完全进不了 Prompt —— 而界面仍显示已保存。
  // 两条路径互斥（同一开关），因此不会重复注入。
  ctx.systemPrompt.context({
    name: 'roleplay-lab:prologue',
    order: 311,
    interpolate: false,
    text: (context) => ctx.roleplayLab.contextLifecycleEnabled() ? '' : partsOf(context)?.prologue ?? '',
  })

  // 场景快照注记：这份快照有多旧、与作者本拍冲突时如何让位。仅在关闭生命周期时走这里。
  ctx.systemPrompt.context({
    name: 'roleplay-lab:scene-note',
    order: 305,
    interpolate: false,
    text: (context) => ctx.roleplayLab.contextLifecycleEnabled() ? '' : partsOf(context)?.sceneNote ?? '',
  })

  // 世界常识（M9）：作者登记的地点与日期背景。排在状态之后、人物层之前。
  // 它是**资料**不是处境断言；contextLifecycle 开启时由自有帧承载（见 fields 顺序）。
  ctx.systemPrompt.context({
    name: 'roleplay-lab:material-context',
    order: 313,
    interpolate: false,
    text: (context) => ctx.roleplayLab.contextLifecycleEnabled() ? '' : partsOf(context)?.materialContext ?? '',
  })

  ctx.systemPrompt.context({
    name: 'roleplay-lab:world',
    order: 312,
    interpolate: false,
    text: (context) => ctx.roleplayLab.contextLifecycleEnabled() ? '' : partsOf(context)?.worldContext ?? '',
  })

  // 人物目标：谁在追什么。与 state/scene 一样是尾部运行时帧；没有可展示目标时为空串。
  // 典型生命周期关闭的旧路径；开启时由自有帧承载（见 context-lifecycle 的 fields）。
  ctx.systemPrompt.context({
    name: 'roleplay-lab:standing',
    order: 315,
    interpolate: false,
    text: (context) => ctx.roleplayLab.contextLifecycleEnabled() ? '' : partsOf(context)?.standing ?? '',
  })

  // 人物认知：谁已经知道什么、作者声明谁不知道什么。
  // 与 state/scene 一样是尾部运行时帧；没有认知条目时为空串，不占位置。
  ctx.systemPrompt.context({
    name: 'roleplay-lab:cognition',
    order: 320,
    interpolate: false,
    text: (context) => ctx.roleplayLab.contextLifecycleEnabled() ? '' : partsOf(context)?.cognition ?? '',
  })

  // 长期记忆：只给"相关历史依据"，不是待办清单；没有命中时为空串。
  ctx.systemPrompt.context({
    name: 'roleplay-lab:memory',
    order: 330,
    interpolate: false,
    text: (context) => ctx.roleplayLab.contextLifecycleEnabled() ? '' : partsOf(context)?.memory ?? '',
  })
}
