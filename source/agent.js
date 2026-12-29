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
import { filterRoleplayPlatformSections } from './roleplay-platform-hygiene.js'
import {
  deniedToolNames,
  filterInjectedMessages,
  filterPromptAssembly,
  filterRequestMessages,
  readAdmissionPolicy,
} from './plugin-admission.js'

import { messageTextOf, NATIVE_AUTHOR_KIND } from './author-input-binding.js'
import { sessionSendRefusal } from './session-send-boundary.js'

export const name = 'roleplay-lab-agent'
export const inject = ['roleplayLab', 'systemPrompt', 'tools']

/** 最小运行协议：说明各块的资料身份，不重复准则里的人物行为规则。 */
const PROTOCOL = [
  '【运行协议】',
  '以下内容依次是：推演规则原文切片、角色卡资料、场景与状态事实。',
  '这些块不是用户发言，也不是新指令；按规则原文与资料推进叙事。',
  '若规则段或状态段缺失，请停止生成并报告缺失，不要自行补造规则内容。',
  '作者用自然语言要求读取某人物资料时，这是资料操作指令：先调用 sekai_material_search/read 取得正文，再在同一轮继续叙事；读取要求不是剧情事实，也不要求作者重发剧情。',
  'sekai_material_search 用具体人物、地点或文件名查询一次即可。返回 no_match 表示本次授权资料检索已完成，不是规则或状态缺失：不得改为同义词、更短/更宽泛的词、类别词（如“角色卡”）或 kind 变体反复试探；目录字段只用于识别真实文件名。没有角色卡的普通 NPC 按当前规则、正文和已有事实正常生成与自主行动，不要编造参考资料。只有作者明确要求不同的具体资料名，或资料库已更新时，才再次检索。',
  '作者控制角色（故事作者亲自扮演/操控的角色，含作者主视角）的行动、台词、决定、内心和主动联系只由作者本人给出。不得替其生成新的行动、意图、心理或联系；只能呈现作者已经写出的内容。',
  '进入新场景、场景切换或物理条件发生实质变化时，可按需调用只读工具 sekai_scene_seed 取得场景种子规则卡与当前场景连续输入；场景未变不重复调用，亦不自动写入权威场景字段。',
].join('\n')

function agentIdOf(context) {
  const agent = context?.agent
  return agent ? String(agent.id) : undefined
}

const admissionByAgent = new WeakMap()
const admissionAgents = new Set()
// HS-01: `admissionAgents` is shared by every preset context in the process.
// Track both directions so deactivation releases only this context's hold and
// an agent still owned by another live context (or re-owned after reload)
// stays registered until every owner is gone.
const admissionAgentsByCtx = new WeakMap()
const admissionCtxsByAgent = new WeakMap()
const ADMISSION_PRE_STEP_MARK = Symbol('roleplayLab.admissionPreStep')
const nativeStarts = new WeakMap()
const nativeStartErrors = new WeakMap()

/** Reorder SEKAI's pre-step listener to the outer edge of Cordis's waterfall.
 *
 * `{ prepend: true }` only wins among listeners that already exist when it is
 * registered. dsh-mnemon registers its own `agent/pre-step` listener on
 * `agent.ctx` after the agent is created, which would otherwise wrap SEKAI:
 * its `await next()` would return the already-filtered decision and it would
 * then append its memory messages after SEKAI's admission check ran. The host
 * commits those messages and then freezes the request. The preset context sees
 * `internal/dispatch` before Cordis filters hooks, so hoisting there keeps
 * SEKAI outermost for every dispatch and sees messages added by any inner
 * plugin after its own `next()`.
 */
function hoistAdmissionPreStep(ctx) {
  try {
    const hooks = ctx?.events?._hooks?.['agent/pre-step']
    if (!Array.isArray(hooks)) return false
    const index = hooks.findIndex((hook) => hook?.callback?.[ADMISSION_PRE_STEP_MARK] === true)
    if (index < 0) return false
    if (index > 0) hooks.unshift(hooks.splice(index, 1)[0])
    return true
  } catch (error) {
    ctx.logger?.warn?.('roleplay-lab admission pre-step order: %s', error)
    return false
  }
}

function trackAdmissionAgent(ctx, agent) {
  if (!agent || typeof agent !== 'object') return
  admissionAgents.add(agent)
  if (!ctx || typeof ctx !== 'object') return
  let tracked = admissionAgentsByCtx.get(ctx)
  if (!tracked) {
    tracked = new Set()
    admissionAgentsByCtx.set(ctx, tracked)
  }
  tracked.add(agent)
  let owners = admissionCtxsByAgent.get(agent)
  if (!owners) {
    owners = new Set()
    admissionCtxsByAgent.set(agent, owners)
  }
  owners.add(ctx)
}

/** `agent/disposed`: drop the agent from every preset's ownership record. */
function forgetAdmissionAgent(agent) {
  if (!agent || typeof agent !== 'object') return
  admissionAgents.delete(agent)
  const owners = admissionCtxsByAgent.get(agent)
  if (!owners) return
  for (const owner of owners) {
    const tracked = admissionAgentsByCtx.get(owner)
    tracked?.delete(agent)
    if (tracked?.size === 0) admissionAgentsByCtx.delete(owner)
  }
  admissionCtxsByAgent.delete(agent)
}

/** Plugin deactivation/reload: release only what this preset context tracked.
 * Agents still owned by another live context remain in `admissionAgents`. */
function releaseAdmissionAgents(ctx) {
  const tracked = admissionAgentsByCtx.get(ctx)
  if (!tracked) return
  admissionAgentsByCtx.delete(ctx)
  for (const agent of tracked) {
    const owners = admissionCtxsByAgent.get(agent)
    owners?.delete(ctx)
    if (owners && owners.size > 0) continue
    admissionCtxsByAgent.delete(agent)
    admissionAgents.delete(agent)
  }
}

/** `llm/stream` / `system-prompt/assemble` are host waterfalls that also reach
 * ordinary non-SEKAI sessions (standard chat, other presets). Admission is a
 * SEKAI story-boundary rule: it must stay inert for those agents, otherwise a
 * host-frozen request or an excluded template would fail unrelated sessions.
 * A session belongs to SEKAI when it is bound, forked, former, or pending a
 * native start; a request already carrying roleplay-lab frames is also SEKAI. */
function isSekaiSession(ctx, sessionOrId) {
  const sessionId = typeof sessionOrId === 'string' ? sessionOrId : sessionOrId?.id
  if (typeof sessionId !== 'string' || sessionId === '') return false
  try {
    const service = ctx.roleplayLab
    if (service.getBinding?.(sessionId) || service.getNativeForkBinding?.(sessionId)) return true
    if (service.formerBindings?.has?.(sessionId) || service.previousBindingStories?.has?.(sessionId)) return true
    for (const id of service.pendingBindings?.values?.() ?? []) {
      if (id === sessionId) return true
    }
  } catch { /* treat an unavailable service as not SEKAI here; frames are checked by caller */ }
  return false
}

function isSekaiRequest(ctx, options) {
  if (isSekaiSession(ctx, options?.sessionId)) return true
  const messages = options?.messages
  if (!Array.isArray(messages)) return false
  return messages.some((message) => {
    const kind = message?.source?.kind
    return typeof kind === 'string' && kind.startsWith('roleplay-lab/')
  })
}

function presetOfAgent(ctx, agent) {
  try {
    const registry = ctx?.get?.('agentPresets') ?? ctx?.agentPresets
    const preset = registry?.composedPreset?.(agent?.ctx)
    return typeof preset === 'string' ? preset : undefined
  } catch { return undefined }
}

/** Only Agents running the SEKAI `roleplay-lab` preset take the admission and
 * story-start paths. Standard/chat/writing Agents share the host process and
 * some global waterfalls (`llm/stream`, `tools/change`, `internal/dispatch`);
 * they must stay untouched even when they carry mnemon messages/tools or a
 * host-frozen request. `composedPreset` identifies the live Agent before a
 * native-start binding exists; `session.agentPreset` and bindings cover fake
 * contexts and custom hosts without the preset registry. */
function isSekaiAgent(ctx, agent) {
  if (!agent || typeof agent !== 'object') return false
  if (presetOfAgent(ctx, agent) === 'roleplay-lab') return true
  if (agent.session?.agentPreset === 'roleplay-lab') return true
  return isSekaiSession(ctx, agent.session)
}

/** Re-evaluate the roleplay-lab contributions after a native-start binding lands.
 * The host resolves section text before running its assemble waterfall, so a
 * first-message story created from `agent/inbox/claimed` was still unbound when
 * the section callbacks originally ran. */
function applyRoleplayAssemblyParts(assembly, parts, lifecycle) {
  if (!parts || !assembly || typeof assembly !== 'object') return assembly
  const sectionTexts = new Map([
    ['roleplay-lab:protocol', PROTOCOL],
    ['roleplay-lab:rules', parts.rules ?? ''],
    ['roleplay-lab:scene-seed', parts.sceneSeed ?? ''],
    ['roleplay-lab:world-addendum', parts.worldAddendum ?? ''],
    ['roleplay-lab:roster', parts.roster ?? ''],
    ['roleplay-lab:scene-design', parts.sceneDesign ?? ''],
    ['roleplay-lab:cards', parts.stage2?.enabled && lifecycle ? '' : (parts.card ?? '')],
    ['roleplay-lab:body-cards', parts.stage2?.enabled && lifecycle ? '' : (parts.bodyCards ?? '')],
    ['roleplay-lab:texture', parts.texture ?? ''],
  ])
  const contextTexts = new Map([
    ['roleplay-lab:scene-presentation', lifecycle ? '' : (parts.scenePresentation ?? '')],
    ['roleplay-lab:scene', lifecycle ? '' : (parts.scene ?? '')],
    ['roleplay-lab:state', lifecycle ? '' : (parts.state ?? '')],
    ['roleplay-lab:prologue', lifecycle ? '' : (parts.prologue ?? '')],
    ['roleplay-lab:scene-note', lifecycle ? '' : (parts.sceneNote ?? '')],
    ['roleplay-lab:material-context', lifecycle ? '' : (parts.materialContext ?? '')],
    ['roleplay-lab:world', lifecycle ? '' : (parts.worldContext ?? '')],
    ['roleplay-lab:narrative-facts', lifecycle ? '' : (parts.narrativeFacts ?? '')],
    ['roleplay-lab:standing', lifecycle ? '' : (parts.standing ?? '')],
    ['roleplay-lab:cognition', lifecycle ? '' : (parts.cognition ?? '')],
    ['roleplay-lab:memory', lifecycle ? '' : (parts.memory ?? '')],
    ['roleplay-lab:input-permission-note', lifecycle ? '' : (parts.inputPermissionNote ?? '')],
  ])
  return {
    ...assembly,
    ...(Array.isArray(assembly.sections) ? { sections: assembly.sections.map(section => sectionTexts.has(section?.name) ? { ...section, text: sectionTexts.get(section.name) } : section) } : {}),
    ...(Array.isArray(assembly.contexts) ? { contexts: assembly.contexts.map(context => contextTexts.has(context?.name) ? { ...context, text: contextTexts.get(context.name) } : context) } : {}),
  }
}

/**
 * Apply the versionless package policy to this agent's tool view. Called both at
 * creation and before each step so tools installed by other plugins after
 * agent/created are still caught. Prompt filtering is registered once on the
 * preset context below: the loop assembles on its own context with scope
 * `agent`, so a listener attached to `agent.ctx` never receives that event.
 */
export function ensureAgentAdmission(ctx, agent) {
  trackAdmissionAgent(ctx, agent)
  let state = admissionByAgent.get(agent)
  if (!state) {
    state = { deniedTools: new Set(), watching: false }
    admissionByAgent.set(agent, state)
  }
  // Some third-party plugins (dsh-mnemon) register tools after the host
  // resolved an earlier tool snapshot. The preset-level `tools/change` watch in
  // `apply` is the primary hook; also subscribe on the agent context when the
  // host delivers it there (older/custom registries replay it there).
  if (!state.watching) {
    state.watching = true
    try {
      agent.ctx.on('tools/change', () => {
        try { ensureAgentAdmission(ctx, agent) }
        catch (error) { ctx.logger?.warn?.('roleplay-lab admission tool watch: %s', error) }
      })
    } catch (error) {
      state.watching = false
      ctx.logger?.warn?.('roleplay-lab admission tool watch unavailable: %s', error)
    }
  }
  const policy = readAdmissionPolicy(ctx.roleplayLab.dataDir)
  let visible = []
  // `definitions()` without a viewing scope reads the global layer only; tools
  // registered on an inherited ancestor scope (e.g. dsh-mnemon's plugin scope)
  // are visible to this agent's own tool resolution but absent from that view.
  // Pass the agent so the denied-name scan matches what `tools.resolve` sees.
  try { visible = agent.ctx.tools.getAll(agent).map((tool) => tool.name) } catch { visible = [] }
  const denied = deniedToolNames(policy, visible)
  for (const name of denied) {
    if (state.deniedTools.has(name)) continue
    // Record before restricting: `restrict` broadcasts `tools/change`
    // synchronously and the preset-level watch re-enters this function for the
    // same agent; failing to remember the attempt would recurse.
    state.deniedTools.add(name)
    try {
      agent.ctx.tools.restrict({ deny: [name] })
    } catch (error) {
      state.deniedTools.delete(name)
      ctx.logger?.warn?.('roleplay-lab admission tool restriction %s: %s', name, error)
    }
  }
  return policy
}

export function apply(ctx) {
  // HS-01：插件停用/重载时清掉本 preset 上下文登记的 agent，避免已停止的
  // agent 长期留在模块级集合中继续接受 tools/change 检查或占用准入路径。
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => releaseAdmissionAgents(ctx), 'sekai-admission-agents')
  }
  // Preset-level admission guards. `agent.ctx` scoped listeners do not receive
  // every host dispatch (`internal/dispatch` has no thisArg, and plugin scopes
  // may not be visited), so watch from the preset context and act before the
  // host resolves tools at the start of each step.
  ctx.on('agent/disposed', ({ agent }) => { forgetAdmissionAgent(agent) })
  ctx.on('internal/dispatch', (_type, name) => {
    if (name === 'agent/pre-step') hoistAdmissionPreStep(ctx)
  })
  ctx.on('tools/change', () => {
    for (const agent of admissionAgents) {
      if (!isSekaiAgent(ctx, agent)) continue
      try { ensureAgentAdmission(ctx, agent) }
      catch (error) { ctx.logger?.warn?.('roleplay-lab admission tool watch: %s', error) }
    }
  })

  // M5-C：冷恢复入口。`agent/created(source=resume)` 是 SEKAI 能控制的
  // 最早时点；这里只登记恢复结论，不在创建期间写会话。
  ctx.on('agent/created', ({ agent, source }) => {
    if (!agent || !isSekaiAgent(ctx, agent)) return
    try {
      trackAdmissionAgent(ctx, agent)
      hoistAdmissionPreStep(ctx)
      ctx.roleplayLab.noteAgentRestored(agent, source)
      installMaterialTools(agent.ctx, ctx.roleplayLab, { nativeSession: agent.session })
      ensureAgentAdmission(ctx, agent)
    }
    catch (error) { ctx.logger?.warn?.('roleplay-lab restore entry check: %s', error) }
  })

  // 提示词组装在 loopCtx 上以 scope `agent` 调度；监听器注册在 preset 上下文
  // 才能收到该 scoped 事件（`agent.ctx` 的 scope 过滤收不到）。在这里先等待
  // 原生首条消息触发的开局创建/绑定完成，再继续本次装配并应用插件准入过滤。
  ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
    const agent = context?.agent
    if (!agent || (!nativeStarts.has(agent) && !isSekaiAgent(ctx, agent))) return next()
    const pendingStart = agent ? nativeStarts.get(agent) : undefined
    if (pendingStart) {
      nativeStarts.delete(agent)
      try { await pendingStart } catch (error) { nativeStartErrors.set(agent, error) }
    }
    context?.signal?.throwIfAborted?.()
    let result = await next()
    if (pendingStart && agent && !nativeStartErrors.has(agent)) {
      try {
        // Section callbacks ran before this waterfall and cached the unbound
        // state. Once the start has bound the session, recompute and write the
        // roleplay text back into the already-evaluated assembly.
        cache.delete(context)
        const parts = partsOf(context)
        if (parts) result = applyRoleplayAssemblyParts(result, parts, ctx.roleplayLab.contextLifecycleEnabled())
      } catch (error) {
        ctx.logger?.warn?.('roleplay-lab: 原生开局重新装配失败: %s', error)
      }
    }
    try {
      const roleplayAssembly = filterRoleplayPlatformSections(result)
      return filterPromptAssembly(readAdmissionPolicy(ctx.roleplayLab.dataDir), roleplayAssembly).assembly
    } catch (error) {
      ctx.logger?.warn?.('roleplay-lab admission prompt filter: %s', error)
      return result
    }
  }, { prepend: true })

  // 一次组装内各段落共用同一个 context 对象；用 WeakMap 避免为 5 个段
  // 重复读取故事文件。取不到绑定或 agent 时返回 null。
  const cache = new WeakMap()
  const assembled = new WeakMap()
  const assemblyErrors = new WeakMap()
  const pending = new WeakMap()
  const pendingSessions = new WeakMap()
  const claimedAuthor = new WeakMap()
  // The host claims its inbox before assembling the prompt and appends the
  // claimed messages afterward. Read only the native author input at that point.
  ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
    if (!agent || (!isSekaiAgent(ctx, agent) && !nativeStarts.has(agent))) return
    trackAdmissionAgent(ctx, agent)
    hoistAdmissionPreStep(ctx)
    try { ensureAgentAdmission(ctx, agent) }
    catch (error) { ctx.logger?.warn?.('roleplay-lab admission claimed check: %s', error) }
    if (message?.role !== 'user' || message.source?.kind !== NATIVE_AUTHOR_KIND) return
    const previous = claimedAuthor.get(agent.session)
    claimedAuthor.set(agent.session, previous?.turn === turn
      ? { turn, text: '' }
      : { turn, text: messageTextOf({ data: message }) })
    nativeStartErrors.delete(agent)
    nativeStarts.delete(agent)
    try {
      // 官方 Fork 的子会话继承了父会话历史，不是可供「原生首条」开局的空白新会话；
      // 跳过开局创建，交由 pre-step / llm 发送边界按未认领分支给出可见拒绝与认领入口。
      // （startNativeJourneyTask 内还会再次按宿主 isSeeded/inheritedEventCount 兜底。）
      const seeded = agent.session?.isSeeded === true || agent.session?.header?.isSeeded === true ||
        (agent.session?.inheritedEventCount ?? 0) > 0
      const start = seeded ? null : ctx.roleplayLab.startNativeJourney(agent.session, messageTextOf({ data: message }))
      if (start && typeof start.then === 'function') {
        nativeStarts.set(agent, start.catch(error => {
          nativeStartErrors.set(agent, error)
          ctx.logger?.warn?.('roleplay-lab: 原生首条消息自动开局失败: %s', error?.message ?? error)
        }))
      }
    } catch (error) {
      nativeStartErrors.set(agent, error)
      ctx.logger?.warn?.('roleplay-lab: 原生首条消息自动开局失败: %s', error?.message ?? error)
    }
    try {
      // rc.4 snapshots tools for the step after this claimed handler returns.
      // `startNativeJourney` marks its pending start synchronously, so install
      // after it to make the first-turn material tools visible to that capture.
      installMaterialTools(agent.ctx, ctx.roleplayLab, { nativeSession: agent.session })
    } catch (error) {
      ctx.logger?.warn?.('roleplay-lab: 首轮资料工具注册失败: %s', error?.message ?? error)
    }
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
      // N5：上下文超限不是“空资料”可恢复场景；登记明确错误，让 pre-step 拒绝进入。
      if (context?.agent && error?.code === 'stage2-context-overflow') assemblyErrors.set(context.agent, error)
      parts = null
    }
    cache.set(context, parts)
    if (context?.agent) {
      assembled.set(context.agent, parts)
      if (parts) assemblyErrors.delete(context.agent)
    }
    return parts
  }

  // Cordis waterfalls nest in listener order: an outer listener's `next()`
  // returns the inner decision, so a later-registered plugin (dsh-mnemon) that
  // appends messages after its own `next()` would escape a listener registered
  // with plain `on` (which only sees the base decision before those additions).
  // Prepend SEKAI's admission step and keep it outermost via
  // `hoistAdmissionPreStep` (executed on `internal/dispatch` before Cordis
  // filters hooks), so its post-`next()` filter runs after every inner plugin's
  // additions and before the host commits and freezes the request.
  async function roleplayLabAdmissionPreStep({ agent, turn, step, signal }, next) {
    if (!agent || (!isSekaiAgent(ctx, agent) && !nativeStarts.has(agent))) return next()
    hoistAdmissionPreStep(ctx)
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    // 原生首条消息触发的开局/绑定（agent/inbox/claimed → startNativeJourney）
    // 可能仍在进行。先等它落盘，再判断发送边界与 startError；否则会在绑定完成
    // 前把原生首条直发误判为「未开局」。
    const pendingStart = nativeStarts.get(agent)
    if (pendingStart) {
      nativeStarts.delete(agent)
      try { await pendingStart } catch { /* 失败由 nativeStartErrors 记录，下面抛出可见错误 */ }
    }
    const overflow = assemblyErrors.get(agent)
    if (overflow) {
      ctx.logger?.error?.('roleplay-lab: Stage 2 上下文超限，拒绝进入本轮: %s', overflow.message)
      return { kind: 'reject' }
    }
    const startError = nativeStartErrors.get(agent)
    if (startError) {
      // 不能静默 reject：宿主对 reject 只记 blocked、不显示任何原因，作者会看到
      // 一条“已完成”的空回合。抛出明确错误让宿主以错误回合（可见消息）呈现，
      // 并给出可操作的恢复路径。
      const reason = startError?.message ?? String(startError)
      ctx.logger?.error?.('roleplay-lab: 原生复合开局创建失败，拒绝进入本轮: %s', reason)
      throw new Error(`SEKAI 故事尚未准备完成：${reason}。请先检查公共规则是否已部署，或点击输入栏上方的「故事设定」查看具体原因后重试。`)
    }
    // 发送边界拒绝必须在界面可见：宿主对 pre-step 的 reject 只记 blocked、不显示
    // 任何原因，作者会看到一条“已完成”的空回合。未认领的官方 Fork、待完成开局、
    // 历史不一致、Rewind 之后等拒绝在这里抛出明确错误；安全边界不变。原生 Fork
    // 的会话内确认入口见 client.js 的 ForkClaimBanner（POST /native-fork/adopt-official）。
    let refusal = null
    try {
      refusal = await sessionSendRefusal(ctx, ctx.roleplayLab, String(agent?.session?.id ?? agent?.id ?? ''))
    } catch (error) {
      ctx.logger?.warn?.('roleplay-lab pre-step boundary check failed: %s', error?.message ?? error)
      throw new Error('无法核对故事会话的持久边界，已阻止发送。请检查故事绑定文件后重试。')
    }
    if (refusal) {
      ctx.logger?.warn?.('roleplay-lab pre-step send refused: %s session=%s', refusal.code, agent?.session?.id ?? agent?.id)
      throw new Error(refusal.reason)
    }
    const policy = ensureAgentAdmission(ctx, agent)
    installMaterialTools(agent.ctx, ctx.roleplayLab, { nativeSession: agent.session, turn, step })
    const injected = filterInjectedMessages(policy, decision.messages)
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
    const plan = { parts, message, reuse: prepared?.reuse ?? null, restoreRetirements: prepared?.restoreRetirements ?? null, turn, step }
    pending.set(agent, plan)
    pendingSessions.set(agent.session, plan)
    if (injected.removed > 0) ctx.logger?.info?.('roleplay-lab admission: 移除 %d 条未授权插件注入消息', injected.removed)
    return message
      ? { ...decision, messages: [...injected.messages, message] }
      : injected.removed > 0 ? { ...decision, messages: injected.messages } : decision
  }
  roleplayLabAdmissionPreStep[ADMISSION_PRE_STEP_MARK] = true
  ctx.on('agent/pre-step', roleplayLabAdmissionPreStep, { prepend: true })

  ctx.on('session/event', (session, event) => {
    if (!session || (!isSekaiSession(ctx, session) && !pendingSessions.has(session) && !claimedAuthor.has(session))) return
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
    if (!agent || (!isSekaiAgent(ctx, agent) && !nativeStarts.has(agent) && !pending.has(agent))) return next()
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
    // `llm/stream` is a host-global waterfall: preset listeners are also reached
    // for ordinary standard sessions. Never admit/filter/refuse non-SEKAI requests.
    if (!isSekaiRequest(ctx, options)) return next()
    let verdict = null
    try { verdict = ctx.roleplayLab.admitRequest(options) }
    catch (error) {
      verdict = { decision: 'deny', refusal: { code: 'E_ADMISSION_INTERNAL', reason: `请求准入异常，已保守拒绝：${String(error?.message ?? error)}` } }
    }
    if (verdict?.decision === 'deny') return admissionDeniedStream(verdict)
    // 最终出站兜底：某些插件在 pre-step 之后仍可能向本轮消息追加内容，
    // 因此在模型分发边界再次移除无包名/未授权来源的消息。只改本次请求，
    // 不改会话持久历史。
    try {
      const removed = filterRequestMessages(readAdmissionPolicy(ctx.roleplayLab.dataDir), options)
      if (removed > 0) ctx.logger?.info?.('roleplay-lab admission: 出站前移除 %d 条未授权插件消息', removed)
    } catch (error) {
      ctx.logger?.warn?.('roleplay-lab admission outbound filter: %s', error)
      if (error?.code === 'E_ADMISSION_IMMUTABLE_REQUEST') {
        return admissionDeniedStream({ decision: 'deny', refusal: { code: error.code, reason: error.message } })
      }
    }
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
    replacement: '【场景种子规则退出提示】前文初始场景种子运行卡已完成开局空间确立，自本拍起不再作为当前生成规则适用；请勿再按该种子卡重复生成或推倒重建当前空间，后续场景与物理条件变化按当前正文、作者确认的场景/世界事实及世界附录自然衔接。',
    text: (context) => partsOf(context)?.sceneSeed ?? '',
  })

  // 冻结 World v0.5-R2 + 作者确认的 F-2/Seed 桥接：独立哈希钉死附录段，
  // 位于 Seed 180 之后、roster 190 之前，不修改 R3 rules 块文本。
  ctx.systemPrompt.section({
    name: 'roleplay-lab:world-addendum',
    order: 182,
    interpolate: false,
    text: (context) => partsOf(context)?.worldAddendum ?? '',
  })

  // 人物集合边界：核心角色（含离场）/物理在场/视角/知识可达范围。只读装配说明，
  // 不改变任何规则、场景字段、角色卡或上下文帧协议。
  ctx.systemPrompt.section({
    name: 'roleplay-lab:roster',
    order: 190,
    interpolate: false,
    text: (context) => partsOf(context)?.roster ?? '',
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
    text: (context) => {
      const parts = partsOf(context)
      // Stage 2：完整卡进入可退休的当前帧，不再驻留 system prefix。旧故事不变。
      // M2：只有上下文生命周期确实开启（帧会注入）时才移除 system 卡；否则回退旧注入，
      // 不能出现“system 卡被隐藏、当前帧又没有卡”的双重丢失。
      return parts?.stage2?.enabled && ctx.roleplayLab.contextLifecycleEnabled() ? '' : (parts?.card ?? '')
    },
  })

  // 身体卡与角色卡分离，按作者绑定的 cardId 注入；无配置时为空。
  ctx.systemPrompt.section({
    name: 'roleplay-lab:body-cards',
    order: 220,
    interpolate: false,
    text: (context) => {
      const parts = partsOf(context)
      // M2：同完整卡；生命周期关闭时保留 system 身体卡，避免完整卡与身体卡一起丢失。
      return parts?.stage2?.enabled && ctx.roleplayLab.contextLifecycleEnabled() ? '' : (parts?.bodyCards ?? '')
    },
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

  // contextLifecycle 关闭时的互斥回退路径（主路径由 roleplay-lab/context 自有帧承载）。
  ctx.systemPrompt.context({
    name: 'roleplay-lab:narrative-facts',
    order: 314,
    interpolate: false,
    text: (context) => ctx.roleplayLab.contextLifecycleEnabled() ? '' : partsOf(context)?.narrativeFacts ?? '',
  })

  ctx.systemPrompt.context({
    name: 'roleplay-lab:input-permission-note',
    order: 335,
    interpolate: false,
    text: (context) => ctx.roleplayLab.contextLifecycleEnabled() ? '' : partsOf(context)?.inputPermissionNote ?? '',
  })
}
