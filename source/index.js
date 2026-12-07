/**
 * dsh-roleplay-lab 宿主面插件。
 *
 * 职责（只做事实与权限，不做叙事判断）：
 *  - 规则包导入/哈希/字符数统计，按模式原文拼接；
 *  - 角色卡 Markdown 原文加载与模块标题索引；
 *  - 故事目录（story.json / state.md / scene.json）与"会话↔故事"绑定；
 *  - 供 session 面读取的注入片段（规则/卡/场景/状态）；
 *  - 仅回环可访问的 /x-rp-lab HTTP 接口，供浏览器工作台使用。
 *
 * 会话、模型、流式响应与持久化全部复用 DSH 原生能力，本插件不重建。
 */
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { appendFileSync, closeSync, copyFileSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { copyFile, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Service } from '@deepseek-ai/cordis'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import * as dshLlm from '@deepseek-ai/dsh-llm'
import {
  KNOWLEDGE_FILE,
  KNOWLEDGE_DERIVATION_VERSION,
  LEDGER_FILE,
  PROPOSALS_FILE,
  activeEvents,
  appendEvent,
  appendProposal,
  applyStateChanges,
  buildConfirmedEvent,
  buildTurnEvent,
  decideProposal,
  ledgerStats,
  listProposals,
  readKnowledge,
  readLedger,
  rebuildKnowledge,
  retractEvent,
  validateChange,
  writeJsonAtomic as writeJsonFile,
} from './store.js'
import { buildSettlementPrompt, parseSettlementReply } from './settlement.js'
import { OPENING_FILE, OPENING_TEXT_LIMIT, journeyUserMessage, materialCardId, normalizeOpening } from './opening-materials.js'
import { deploy as deployRulesTo } from './deploy-production-rules.mjs'
import { MaterialLibrary } from './material-library.js'
import { installMaterialTools as installMaterialToolsInAgent, adoptMaterialCharacter, persistMaterialAdoption, materialProjection, nativeHistoryMaterials, readDynamicCards, readReceipts, authorMaterialIntent } from './material-tools.js'

import { AssetStore, assetHeader, loadAsset, loadImageAsset, verifyAsset } from './assets.js'
import { MEMORY_BUDGET_CHARS, MEMORY_LIMIT, MEMORY_SELECTION_VERSION, MemoryIndex, buildMemoryIndex, formatMemoryFrame, selectMemory } from './memory.js'
import { buildCognitionView } from './cognition.js'
import { STANDING_BUDGET_CHARS, buildStandingView } from './standing.js'
import { SCENE_CONFIRM_STATE, SCENE_STALE_TURNS, establishedTurns, sceneFreshness, sceneFreshnessNote, scenePresentationNote, stateFreshnessNote, turnsUnderRecordedVersion } from './scene-freshness.js'
import { knowledgeBoundaryWarnings, speakerAuditEvidence } from './speaker-audit.js'
import { memoryVisibilityContext } from './memory-visibility.js'
import { buildEvidencePacket, observeEvidencePacket, authorInputTrustFor } from './evidence.js'
import {
  CONTEXT_SOURCE, contextProjection, prepareContext, reconcileContext, reusableContext, verifyReusedContext,
} from './context-lifecycle.js'
import {
  RESTORE_REFUSAL, assessRestoreEnvelope, buildRestoreRetirement, inspectRestoredFrames,
} from './restore-guard.js'
// M5-D：受控停用时的自有帧退休；只在插件 fiber 以 entry.disabled=true 卸载时运行。
import {
  DEACTIVATION_REFUSAL, DEACTIVATION_SCHEMA, DEACTIVATION_STATUS,
  deactivationReason, deactivationRecord, hasOpenTurn, lastTurnOf, planDeactivationFrames, revalidationReason, revalidationRecord,
} from './deactivation.js'
import { captureCommunicationRequest, bindCommunication } from './communication.js'
import { installLifecycleProbe } from './semantic/lifecycle-probe.js'
import { SemanticAutopilot, appendQueueLog, autopilotConfig } from './semantic/autopilot.js'
import { runSemanticPass } from './semantic/runner.js'
import { messageText } from './semantic/resolve.js'
import { semanticConfig } from './semantic/scheduler.js'
import { readPasses, PASS_FILE } from './semantic/pass.js'
import { callChat, DEFAULT_ENDPOINT, DEFAULT_MODEL } from './semantic/model.js'
// M3-A：DSH 原生 Session Fork ↔ 领域故事的最小可靠绑定（纯逻辑，无宿主依赖）。
import { NativeForkRegistry, DURABLE_BOUNDARY, FORK_BINDING_FILE, FORK_SOURCE_SEKAI } from './native-fork.js'
import { restoreOfficialFork, inspectOfficialFork } from './fork-restore.js'
import { installOfficialForkAutomation, discoverOfficialFork } from './official-fork-automation.js'
import { deletionJobs, executeDeletion, prepareDeletion } from './deletion.js'
import { deletionCapabilities, deletionHandlers } from './deletion-adapters.js'
import { currentPresetOf, installSessionSendBoundary, rewindMarkerOf, sessionRecord, sessionSendRefusal, verifyForkPrefix } from './session-send-boundary.js'
import { observedSidebarSummary, savedWorldSummary } from './story-sidebar.js'
import { resolveHistoryPrefixFromHost } from './host-history-prefix.js'
import { readHostSessionEvidence, isHostEvidenceVerified, snapshotFingerprint } from './host-session-evidence.js'
// M6-F：宿主原生作者消息绑定（纯函数，与 evidence.js 的原生来源契约同源）。
import { resolveAuthorInput } from './author-input-binding.js'
import { resolveForkHistoryView } from './fork-history-view.js'
import {
  compatibleRulePack, installRuleIntegrityBoundary, loadRulePack, requireValidRules, ruleIntegrityPolicy, ruleRefusal,
  ruleRequestRefusal, RULE_INTEGRITY_CODE,
} from './rule-integrity.js'
import { admitRequest as admitRequestAtBoundary, ADMISSION_REFUSAL, REQUEST_ADMISSION_SCHEMA } from './request-admission.js'
// M9：轻量世界常识（地点注册表 + 日期锚点 + 条件世界资料）。纯函数、只读、不写盘。
import {
  WORLD_CONTEXT_BUDGET_CHARS, WORLD_SCHEMA, buildWorldContext, canonicalWorld, readWorld,
  resolveDesignKey, validateWorldInput, worldHashOf,
} from './world.js'

// Populated only by the existing service constructor. A closure retains the
// private key across Cordis contextual proxies; callers cannot supply a root.
const HISTORY_HOST_CONTEXTS = new WeakMap()
export const historyHostContextOf = key => HISTORY_HOST_CONTEXTS.get(key)

export const name = 'roleplay-lab'
export const inject = ['webServer', 'sessionProjections']

const PLUGIN_ROOT = dirname(fileURLToPath(import.meta.url))
const SEED_RULES_DIR = join(PLUGIN_ROOT, 'rules')
const SEED_CARDS_DIR = join(PLUGIN_ROOT, 'cards')
const PRODUCTION_RULES_DIR = join(PLUGIN_ROOT, '..', 'production-rules')

const DEFAULT_STATE = `# 世界线状态

- 时间：（未设定）
- 地点：（未设定）
- 在场：（未设定）
- 关系：（未设定）
- 承诺：无
- 秘密：无

【PHASE1-STATE-START】
以上为本轮状态源原文；作者可手工编辑此文件，下一轮注入会自动带出新版本号与哈希。
【PHASE1-STATE-END】
`

/**
 * 新建故事的场景记录：**空**，且不算作者确认。
 *
 * 旧值（Day 1 09:00 / 旧图书室 / 晨光 / 细雨 / 奥琳）是插件凭空写的，却与作者
 * PUT 的结果存在同一个 `scene.json` 里、被同一段帧以同样的口吻声明，等于把插件
 * 的占位当成作者已确认的世界事实。M8-J 起，新建故事没有确认记录：
 *  - `sceneConfirmed()` 为 false → 呈现层说「待确立」，不冒充当前场景；
 *  - 首拍由场景种子卡 / 场景设计资料兜底，模型按规则确立一次并写进正文；
 *  - 只有作者 PUT /scene 才会把记录变成确认事实，并让 `sceneVersion` 递增。
 *
 * 五个字段的形状与顺序保持不变：`sceneHeader` / `sceneBody` / `sceneHash` /
 * `communication.sceneMatches` 都按这五项逐字校验，不能借机改结构。
 */
const DEFAULT_SCENE = {
  time: '',
  location: '',
  light: '',
  sound: '',
  present: [],
}

const STATE_PREFIX = '【状态：'
const SCENE_PREFIX = '【场景：'
// M10-4：前置剧情是**故事级**作者原文（故事开始前已发生的背景/事件/人物关系），
// 与 state.md（此刻状态）分文件、分块、分版本。空文件表示未填写，整块不注入。
const PROLOGUE_PREFIX = '【前置剧情：'
const PROLOGUE_FILE = 'prologue.md'
const PROLOGUE_MAX_CHARS = 4000

/** 外部资料类型 → 注入时的标签。内容永远是作者原文。 */
const ASSET_LABELS = {
  texture: '电影化写作质感指南',
}
const BODY_CARD_LABEL = '身体卡'
const BODY_CARD_BUDGET_CHARS = 30000
const SCENE_DESIGN_BUDGET_CHARS = 12000
/** 规则组合版本：2 起场景种子卡从 mode 中分离、改为场景兜底段。 */
const RULE_COMPOSITION_VERSION = 2
/**
 * M14-N5：叙事装配的识别标记。与 agent.js 的 PROTOCOL 首行一致，由本插件的
 * systemPrompt.section 注入；它与规则段头一起用于判断"这次请求是不是叙事装配"，
 * 用于兜住房东未标记的请求（例如装配失败导致规则段为空时仍能被识别为叙事）。
 */
const storyAuxiliaryRequests = new WeakSet()
const HOST_AUXILIARY_PURPOSES = new Set(['session-title', 'compaction'])
const IMAGE_EXT = /\.(png|jpe?g|webp|gif)$/iu

/** cognition + memory 合计预算；scene/state 与原文资料各自独立，不静默截断。 */
const COGNITION_MEMORY_BUDGET_CHARS = 1800
const MEMORY_CACHE_MAX_STORIES = 32
/**
 * 人物目标段独立预算，不从认知/记忆的 1800 里扣。以下常量只是把两段上限相加供报告口径，
 * 不是新的闸门：认知+记忆仍受 1800 约束，目标段受自身 600 约束。
 * 理由：记忆预算决定 L1/L2 召回能否成立（M7-C 已验证），为新增段落让位会
 * 悄悄改变召回结果；宁可让帧整体增长一个有明确上限的字数。
 */
const COGNITION_MEMORY_STANDING_BUDGET_CHARS = COGNITION_MEMORY_BUDGET_CHARS + STANDING_BUDGET_CHARS

/**
 * M9：世界常识文件与上限。单文件、单版本号——拆成多份会让「世界版本」出现多个数字，
 * `revisions` 摘要要么合并（等于单文件）要么分裂（无意义）。
 */
const WORLD_FILE = 'world.json'

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function isLoopback(req) {
  const address = req.socket.remoteAddress ?? ''
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

function sendJson(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(JSON.stringify(body))
}

async function readBody(req, limit = 4 * 1024 * 1024) {
  const parts = []
  let total = 0
  for await (const part of req) {
    const chunk = part
    total += chunk.length
    if (total > limit) throw new Error('request body too large')
    parts.push(chunk)
  }
  return Buffer.concat(parts)
}

function readText(file) {
  return readFileSync(file, 'utf8')
}

function readJson(file, fallback) {
  try {
    return JSON.parse(readText(file))
  } catch {
    return fallback
  }
}

/**
 * 异步原子写（bindings / state / scene 等异步路径用）。
 * 注意：同步方法里**不能**调用它——未 await 的 Promise 会变成未处理拒绝并杀死宿主进程。
 * 同步路径请用 store.js 的 `writeJsonFile`。
 */
async function writeJsonAtomicAsync(file, value) {
  await mkdir(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  let lastError = null
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      await rename(tmp, file)
      return
    } catch (error) {
      lastError = error
      const code = error && error.code
      if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') break
      await new Promise(resolve => setTimeout(resolve, 10 * 2 ** attempt))
    }
  }
  try { await rm(tmp, { force: true }) } catch { /* 清理失败不影响结论 */ }
  const busy = lastError && ['EPERM', 'EBUSY', 'EACCES'].includes(lastError.code)
  throw new Error(
    `原子写入失败：${file}${busy ? '（目标文件被占用，原文件保持不变）' : ''}${lastError ? `：${lastError.message}` : ''}`,
  )
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

function safeStoryId(id) {
  return typeof id === 'string' && SAFE_ID.test(id) ? id : undefined
}

function charLength(text) {
  return text.length
}

function lineCount(text) {
  return text === '' ? 0 : text.split('\n').length
}

/** 规则/卡片/状态文件头：程序添加，不改正文；头不计入"原文切片"。 */
function cardHeader(card) {
  return `【角色卡：${card.name}｜sha256:${card.sha256}｜字符数:${card.chars}】`
}

function stateHeader(story, state) {
  return `${STATE_PREFIX}${story.id}｜版本 ${story.stateVersion}｜sha256:${state.sha256}｜字符数:${state.chars}】`
}

function sceneHeader(story, scene) {
  const present = Array.isArray(scene.present) && scene.present.length > 0 ? scene.present.join('、') : '（无）'
  return `${SCENE_PREFIX}${story.id}｜版本 ${story.sceneVersion ?? 1}｜时间 ${scene.time || '未知'}｜地点 ${scene.location || '未知'}｜光 ${scene.light || '未知'}｜声 ${scene.sound || '未知'}｜在场 ${present}】`
}

/**
 * 前置剧情块：作者的「故事开始前」原文。
 *
 * 与 state.md 的差别是语义，不是存储位置：state 回答「此刻是什么状态」，
 * prologue 回答「开始前发生过什么」。两者都按作者原文注入，但标题、版本、
 * 哈希与帧内顺序各自独立——否则模型会把已发生的背景读成当前处境，
 * 作者也会在编辑当前状态时误改前置剧情。
 *
 * 空串表示作者没有填写：整块不注入，既有帧逐字不变。
 */
function prologueHeader(story, text) {
  return `${PROLOGUE_PREFIX}${story.id}｜版本 ${story.prologueVersion ?? 1}｜sha256:${sha256(text)}｜字符数:${charLength(text)}】`
}

function prologueBlock(story, text) {
  if (text === '') return ''
  return `${prologueHeader(story, text)}\n（以下是作者填写的故事开始前背景；已发生，不是本拍作者行动，也不是当前场景。）\n${text}`
}

/** 场景状态是否有实际内容：空字段不算有效资料（不是看文件是否存在）。 */
function sceneStateHasContent(scene) {
  if (!scene || typeof scene !== 'object') return false
  // location 只是"指向哪份设计资料"的索引；present 是 cast，不是环境事实。
  // 只有环境三要素（时间/光/声）才足以让场景状态独立成立；否则仍需要场景种子卡兜底。
  return [scene.time, scene.light, scene.sound]
    .some(value => typeof value === 'string' && value.trim() !== '')
}

function sceneNeedsSeed(sceneStateValid, designValid, narrativeEstablished) {
  return !sceneStateValid && !designValid && !narrativeEstablished
}

function sceneBody(scene) {
  return [
    `时间：${scene.time || '未知'}`,
    `地点：${scene.location || '未知'}`,
    `光：${scene.light || '未知'}`,
    `声：${scene.sound || '未知'}`,
    `在场：${Array.isArray(scene.present) && scene.present.length > 0 ? scene.present.join('、') : '（无）'}`,
  ].join('\n')
}

/** 从角色卡 Markdown 提取标题名与 `##` 模块清单（模块原文不拆分，仅索引）。 */
function parseCard(id, raw) {
  const lines = raw.split('\n')
  const titleLine = lines.find(line => line.trim().startsWith('#')) ?? ''
  const name = titleLine.replace(/^#+\s*/, '').replace(/^角色卡[：:]\s*/, '').trim() || id
  const modules = []
  for (const line of lines) {
    const match = /^##\s+(.+?)\s*$/.exec(line)
    if (match) modules.push(match[1])
  }
  return {
    id,
    name,
    raw,
    chars: charLength(raw),
    lines: lineCount(raw),
    sha256: sha256(raw),
    modules,
  }
}

function normalizeCardDraft({ name = '', text, format = 'text' } = {}) {
  if (typeof text !== 'string' || !text.trim() || text.length > 100_000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffd]/u.test(text)) {
    throw new Error('请输入 UTF-8 文本，最多 100,000 字符；不支持二进制图片')
  }
  if (typeof name !== 'string') throw new Error('角色名称必须为文本')
  let body = text.trim()
  if (format === 'json') {
    const parsed = JSON.parse(body)
    const data = parsed?.data ?? parsed
    if (!data || Array.isArray(data) || typeof data !== 'object') throw new Error('角色卡 JSON 必须是对象')
    name ||= typeof data.name === 'string' ? data.name : ''
    body = Object.entries({ description: '角色资料', personality: '性格', scenario: '情境', first_mes: '开场对白', mes_example: '对话示例' })
      .filter(([key]) => typeof data[key] === 'string' && data[key].trim())
      .map(([key, label]) => '## ' + label + '\n' + data[key].trim()).join('\n\n')
    if (!body) throw new Error('JSON 缺少受支持的角色资料字段')
  } else if (format !== 'text') throw new Error('只支持 TXT、Markdown 和受支持字段的 JSON')
  const heading = /^#\s+(.+)\r?$/mu.exec(body)
  name = (name || heading?.[1]?.replace(/^角色卡[：:]\s*/u, '') || '').trim()
  if (!name || name.length > 80 || /[\r\n\u0000-\u001f]/u.test(name)) throw new Error('请输入单行角色名称，最多 80 字符')
  if (heading && format === 'text') body = body.slice(0, heading.index) + body.slice(heading.index + heading[0].length)
  body = body.trim()
  if (!body) throw new Error('请填写角色资料正文')
  return '# ' + name + '\n\n' + body + '\n'
}

const LIFECYCLE_SCHEMA = 'sekai-roleplay-lifecycle/1'

export class RoleplayLabService extends Service {
  contextLifecycleEnabled() { return this.config.contextLifecycle !== false }

  /**
   * Prepare the step's own frame. A step that would write the exact frame already
   * active prepares nothing: the host appends only `decision.messages`, so an
   * identical multi-step step must not manufacture a second copy to append.
   */
  prepareContextView(nativeSession, parts, position) {
    if (!this.contextLifecycleEnabled()) return null
    const desired = prepareContext(nativeSession.id, parts, position)
    if (!desired) return null
    // 重新启用后的重检：必须写出一份新的当前帧，旧帧留到 agent/request 内
    // 与替代帧一起按合法 surfaceOp 退休；不能在这里复用旧帧。
    const pendingRetirement = this.pendingDeactivationOf(String(nativeSession.id)) !== null
    const reuse = pendingRetirement ? null : reusableContext(nativeSession, this.contextStateOf(nativeSession), desired)
    const restoreState = this.restoreStates?.get(nativeSession)
    const restoreRetirements = restoreState?.status === 'deferred' ? restoreState.retirements ?? null : null
    return { message: reuse ? null : desired, reuse, restoreRetirements }
  }

  captureContextAdmission(nativeSession, parts) {
    try { return this.captureEvidence(String(nativeSession.id), nativeSession, parts) }
    catch (error) {
      this.evidencePackets ??= new Map()
      this.evidencePackets.set(String(nativeSession.id), { status: 'unavailable', reason: String(error.message), disposition: 'review' })
      return null
    }
  }

  reconcileContextView(nativeSession, parts, position, plan) {
    // Accept both the step plan ({message, reuse}) and a bare prepared message:
    // other callers and older tests pass only the message.
    const structured = plan !== null && typeof plan === 'object' && 'message' in plan
    const desired = structured ? plan.message : plan
    const reuse = structured ? plan.reuse : null
    if (!parts && this.getBinding(String(nativeSession.id))) {
      // Missing assembly is not proof of invalidity. Preserve unverifiable history;
      // report the gap rather than silently clearing or stopping an NPC response.
      this.evidencePackets ??= new Map()
      this.evidencePackets.set(String(nativeSession.id), { status: 'unavailable', reason: 'bound-context-assembly-unavailable-history-preserved', disposition: 'review' })
      return null
    }
    const state = this.contextStateOf(nativeSession)
    this.contextDiagnostics ??= new WeakMap()
    if (reuse) {
      // Continuous step with an unchanged view: prove the active frame is still
      // exactly this frame, then write nothing. A failed proof is reported as
      // unresolved so M5-A admission fails closed instead of reusing blindly.
      const check = verifyReusedContext(nativeSession, state, reuse)
      if (check.verified) {
        if (parts) this.captureContextAdmission(nativeSession, parts)
        this.contextDiagnostics.set(nativeSession, {
          version: 1, enabled: this.contextLifecycleEnabled(), storyId: parts?.meta.storyId ?? null,
          desiredRevision: reuse.revision, message: undefined,
          reused: true, retired: [], unresolved: [], current: reuse,
        })
        return null
      }
      this.contextDiagnostics.set(nativeSession, {
        version: 1, enabled: this.contextLifecycleEnabled(), storyId: parts?.meta.storyId ?? null,
        desiredRevision: reuse.revision, message: undefined,
        reused: false, retired: [], unresolved: check.unresolved, current: null,
      })
      return null
    }
    // Each admitted step has one frozen message identity. A retry reuses it;
    // a step whose view really changed retires the old identity in the same
    // request it replaces, so the surface never holds two active frames.
    const result = reconcileContext(nativeSession, state, desired, position, Boolean(desired && state.active.some(entry => entry.id !== desired.id)), structured ? plan.restoreRetirements ?? null : null)
    if (parts && !desired) this.captureContextAdmission(nativeSession, parts)
    this.contextDiagnostics.set(nativeSession, { version: 1, enabled: this.contextLifecycleEnabled(), storyId: parts?.meta.storyId ?? null, desiredRevision: desired?.source.revision ?? null, ...result, message: undefined })
    const restoreState = this.restoreStates?.get(nativeSession)
    if (restoreState?.status === 'deferred') {
      restoreState.status = 'done'
      restoreState.retired = result.retired ?? []
      this.recordRestore(String(nativeSession.id), {
        status: 'done', code: null, reason: 'restore-checked', storyId: restoreState.storyId ?? null,
        preset: restoreState.preset ?? null, retired: result.retired ?? [], kept: restoreState.kept ?? [],
      })
    }
    // 停用重检的退休发生在 agent/request（开放 step）内。只有当旧帧已经全部
    // 被本步 retirement 遮蔽、且没有未决冲突时，才解除准入闸门。
    const pendingKey = String(nativeSession.id)
    const pendingRecord = this.pendingDeactivationOf(pendingKey)
    if (pendingRecord) {
      const keepId = desired?.id ?? null
      let remaining = null
      try {
        remaining = nativeSession.deriveMessages()
          .filter(message => message?.source?.kind === CONTEXT_SOURCE && message.id !== keepId)
      } catch { remaining = null }
      if (remaining !== null && remaining.length === 0 && (result.unresolved?.length ?? 0) === 0) {
        this.pendingRevalidation.delete(pendingKey)
        this.startupPending.delete(pendingKey)
        this.startupResolved.add(pendingKey)
        this.revalidationRefusals.delete(pendingKey)
        this.appendDeactivationRecord(revalidationRecord({
          sessionId: pendingKey, status: 'done', retired: result.retired ?? [],
          trigger: pendingRecord.kind === 'startup' ? 'startup-revalidation' : 'controlled-reenable',
        }))
      }
    }
    return result.message
  }

  // ── M5-C：冷恢复准入与陈旧帧处理 ──────────────────────────────────────────
  //
  // `agent/created(source=resume)` 只登记结论；真正的帧检查发生在恢复后的
  // 第一个 pre-step（仍在任何模型请求之前），因为只有那里才有本步的注入片段。

  recordRestore(sessionId, value) {
    this.restoreRecords ??= new Map()
    const entry = { version: 1, sessionId: String(sessionId), at: new Date().toISOString(), ...value }
    this.restoreRecords.set(String(sessionId), entry)
    while (this.restoreRecords.size > 32) this.restoreRecords.delete(this.restoreRecords.keys().next().value)
    return entry
  }

  noteAgentRestored(agent, source) {
    if (source !== 'resume') return null
    const session = agent?.session
    if (!session) return null
    this.restoreStates ??= new WeakMap()
    const sessionId = String(session.id)
    const set = value => {
      this.restoreStates.set(session, value)
      return this.recordRestore(sessionId, value)
    }
    try {
      const binding = this.getBinding(sessionId)
      if (!binding?.storyId) {
        // 未绑定不是“恢复失败”：插件对这些会话本来就是惰性的。
        return set({ status: 'inactive', code: null, reason: 'unbound-session', storyId: null, preset: null })
      }
      const presetState = this.sessionPreset(sessionId)
      const preset = presetState.available ? presetState.preset : null
      // 本方法只由 session 面插件（preset 内）注册的钩子调用；钩子能运行本身
      // 就是“选定 preset 含该插件”的证据。host 面的 roleplayLab 服务对所有
      // Agent 可见，不能拿它当证据。
      const pluginMounted = true
      let story = null
      try { story = this.storyMeta(binding.storyId) } catch { story = null }
      const envelope = assessRestoreEnvelope({
        preset, expectedPreset: this.presetId, pluginMounted, binding, story,
      })
      if (!envelope.ok) {
        const first = envelope.refusals[0]
        return set({
          status: 'refused', code: first.code, reason: first.reason, detail: first.detail,
          refusals: envelope.refusals, storyId: binding.storyId, preset,
        })
      }
      return set({ status: 'pending', code: null, reason: 'awaiting-first-step', storyId: binding.storyId, preset })
    } catch (error) {
      return set({
        status: 'refused', code: RESTORE_REFUSAL.INTERNAL,
        reason: `恢复入口检查异常，已保守拒绝：${String(error?.message ?? error)}`,
        detail: { error: String(error?.message ?? error) }, storyId: null, preset: null,
      })
    }
  }

  applyRestoreGuard(agent, parts, position = {}) {
    const session = agent?.session
    if (!session) return { ok: true, skipped: true }
    const pendingSessionId = String(session.id)
    // 停用重检：停用时没有合法 turn，不能写 retirement。这里只做只读证明，
    // 真正的退休推迟到本步 agent/request（step 已打开，符合宿主持久化格式）。
    const pendingRetirement = this.pendingDeactivationOf(pendingSessionId)
    if (pendingRetirement) {
      const binding = this.getBinding(pendingSessionId)
      let plan = null
      try {
        plan = planDeactivationFrames({
          sessionId: pendingSessionId,
          binding,
          state: this.contextStateOf(session),
          messages: session.deriveMessages(),
          events: session.snapshotEvents(),
          surfaceNodes: session.surface?.nodes,
          forkBinding: this.getNativeForkBinding(pendingSessionId),
        })
      } catch (error) {
        return {
          ok: false,
          code: DEACTIVATION_REFUSAL.INTERNAL,
          reason: `停用重检异常：${String(error?.message ?? error)}`,
          detail: { error: String(error?.message ?? error) },
        }
      }
      if (!plan.ok) {
        const refusal = plan.refusal ?? {}
        if (this.markRevalidationRefusal(pendingSessionId, refusal.code ?? DEACTIVATION_REFUSAL.INTERNAL)) {
          this.appendDeactivationRecord(revalidationRecord({
            sessionId: pendingSessionId,
            status: 'refused',
            refusal: {
              code: refusal.code ?? DEACTIVATION_REFUSAL.INTERNAL,
              reason: refusal.reason ?? '停用重检发现不可验证的残留帧',
              detail: refusal.detail ?? {},
            },
          }))
        }
        return {
          ok: false,
          code: refusal.code ?? DEACTIVATION_REFUSAL.INTERNAL,
          reason: refusal.reason ?? '停用重检发现不可验证的残留帧，拒绝进入推演',
          detail: refusal.detail ?? {},
        }
      }
      if (!parts) {
        return {
          ok: false,
          code: DEACTIVATION_REFUSAL.INTERNAL,
          reason: '停用重检时注入片段不可用，无法写入替代帧',
          detail: { sessionId: pendingSessionId },
        }
      }
      return { ok: true, deferredRevalidation: true, pendingStatus: pendingRetirement.status ?? null }
    }
    const state = this.restoreStates?.get(session)
    if (!state || state.status === 'inactive' || state.status === 'done') {
      return { ok: true, skipped: true }
    }
    if (state.status === 'refused') {
      return { ok: false, code: state.code, reason: state.reason, detail: state.detail ?? {} }
    }
    if (state.status !== 'pending' && state.status !== 'deferred') return { ok: true, skipped: true }
    const sessionId = String(session.id)
    const refuse = (code, reason, detail = {}) => {
      state.status = 'refused'; state.code = code; state.reason = reason; state.detail = detail
      this.recordRestore(sessionId, {
        status: 'refused', code, reason, detail, storyId: state.storyId ?? null, preset: state.preset ?? null,
        retired: state.retired ?? [], kept: state.kept ?? [],
      })
      return { ok: false, code, reason, detail }
    }
    const binding = this.getBinding(sessionId)
    if (!binding?.storyId || binding.storyId !== state.storyId) {
      return refuse(RESTORE_REFUSAL.BINDING_UNAVAILABLE, '恢复后的故事绑定缺失或已变化，拒绝进入推演', {
        expected: state.storyId ?? null, got: binding?.storyId ?? null,
      })
    }
    if (!parts) {
      return refuse(RESTORE_REFUSAL.ASSEMBLY_UNAVAILABLE, '恢复后的注入片段不可用，无法判断上下文帧是否陈旧', {
        storyId: binding.storyId,
      })
    }
    let desired = null
    try { desired = prepareContext(sessionId, parts, position) }
    catch (error) {
      return refuse(RESTORE_REFUSAL.ASSEMBLY_UNAVAILABLE, '恢复后的注入片段无法生成目标修订', {
        storyId: binding.storyId, error: String(error?.message ?? error),
      })
    }
    const inspection = inspectRestoredFrames({
      session, binding, desired,
      state: this.contextStateOf(session),
      forkBinding: this.getNativeForkBinding(sessionId),
      messages: session.deriveMessages(),
      events: session.snapshotEvents(),
      surfaceNodes: session.surface?.nodes,
    })
    if (!inspection.ok) {
      const first = inspection.refusals[0]
      return refuse(first.code, first.reason, { ...first.detail, refusals: inspection.refusals })
    }
    if (position?.defer === true) {
      // pre-step 在 step/start 之前，不能在这里写 developer/message。只记录
      // 退休计划与原因，由本步 agent/request 在开放 step 内执行。
      if (inspection.stale.length === 0) {
        state.status = 'done'; state.code = null; state.reason = 'restore-checked'
        state.retired = []; state.kept = inspection.kept
        this.recordRestore(sessionId, {
          status: 'done', code: null, reason: 'restore-checked',
          storyId: binding.storyId, preset: state.preset ?? null, retired: [], kept: inspection.kept,
        })
        return { ok: true, retired: [], kept: inspection.kept, deferred: true }
      }
      const retirements = new Map(inspection.stale.map(entry => [entry.seq, entry.reason]))
      state.status = 'deferred'; state.retirements = retirements
      state.retired = []; state.kept = inspection.kept
      this.recordRestore(sessionId, {
        status: 'deferred', code: null, reason: 'restore-checked-deferred',
        storyId: binding.storyId, preset: state.preset ?? null, retired: [], kept: inspection.kept,
      })
      return { ok: true, retired: [], kept: inspection.kept, deferred: true, retirements: retirements.size }
    }
    const retired = []
    try {
      for (const entry of inspection.stale) {
        const { data, options } = buildRestoreRetirement({ sessionId, entry, reason: entry.reason, position })
        const event = session.append('developer/message', data, options)
        retired.push({
          seq: entry.seq, messageId: entry.id, revision: entry.revision,
          replacementSeq: event.seq, reason: entry.reason,
        })
      }
    } catch (error) {
      return refuse(RESTORE_REFUSAL.INTERNAL, `陈旧帧退休失败，已保守拒绝：${String(error?.message ?? error)}`, {
        error: String(error?.message ?? error), retired,
      })
    }
    state.status = 'done'; state.code = null; state.reason = 'restore-checked'
    state.retired = retired; state.kept = inspection.kept
    this.recordRestore(sessionId, {
      status: 'done', code: null, reason: 'restore-checked',
      storyId: binding.storyId, preset: state.preset ?? null,
      retired, kept: inspection.kept,
    })
    return {
      ok: true, retired, kept: inspection.kept,
    }
  }

  lastRestore(sessionId) { return this.restoreRecords?.get(String(sessionId)) ?? null }

  // ── M5-D：受控停用与重新启用重检 ──────────────────────────────────────────
  //
  // 可靠入口只有 Cordis 的插件 fiber Unload：`Entry.update({disabled:true})`
  // 会 await fiber.dispose()，本插件的 effect disposer 因此能在 sessions 与
  // session 持久化句柄仍存活时退休自有帧。Profile 关闭 / 插件被直接移除没有
  // 同等入口，见 DEACTIVATION_LIMITS。

  async deactivate(trigger = 'controlled-disable') {
    this.stopSemanticWork()
    if (this.deactivationTask) return this.deactivationTask
    this.deactivationTask = this._deactivate(trigger).finally(() => { this.deactivationTask = null })
    return this.deactivationTask
  }

  async _deactivate(trigger) {
    const at = new Date().toISOString()
    let sessions = null
    try { sessions = this.ctx.get('sessions') ?? null } catch { sessions = null }
    const candidates = new Set()
    for (const sessionId of this.bindings.keys()) candidates.add(String(sessionId))
    if (typeof sessions?.list === 'function') {
      for (const session of sessions.list()) {
        try {
          if (session?.deriveMessages?.().some(message => message?.source?.kind === CONTEXT_SOURCE)) {
            candidates.add(String(session.id))
          }
        } catch { /* 读不到派生消息的会话不会被当作可退休对象 */ }
      }
    }

    const summary = []
    for (const sessionId of candidates) {
      let session = null
      try { session = typeof sessions?.get === 'function' ? sessions.get(sessionId) : null } catch { session = null }
      const binding = this.getBinding(sessionId)
      const presetState = (() => { try { return this.sessionPreset(sessionId) } catch { return null } })()
      const preset = presetState?.available ? presetState.preset : null
      if (!session) {
        const record = deactivationRecord({
          at, trigger, sessionId, storyId: binding?.storyId ?? null, preset,
          status: DEACTIVATION_STATUS.SESSION_MISSING, revalidationRequired: true,
          refusal: {
            code: DEACTIVATION_REFUSAL.SESSION_UNAVAILABLE,
            reason: '停用时会话不在 live registry；只登记重检义务，未写任何会话事件',
            detail: { bound: Boolean(binding?.storyId) },
          },
        })
        this.appendDeactivationRecord(record)
        summary.push(record)
        continue
      }
      try {
        const messages = session.deriveMessages()
        const events = session.snapshotEvents()
        const openTurn = hasOpenTurn(events)
        if (openTurn !== null) {
          const record = deactivationRecord({
            at, trigger, sessionId, storyId: binding?.storyId ?? null, preset,
            status: DEACTIVATION_STATUS.TURN_ACTIVE, revalidationRequired: true, openTurn,
            refusal: {
              code: DEACTIVATION_REFUSAL.TURN_ACTIVE,
              reason: '会话有未结束的 turn；停用时不得改 surface，留给重新启用后的首个 pre-step 重检',
              detail: { turn: openTurn },
            },
          })
          this.appendDeactivationRecord(record)
          summary.push(record)
          continue
        }
        const plan = planDeactivationFrames({
          sessionId, binding,
          state: this.contextStateOf(session),
          messages,
          events,
          surfaceNodes: session.surface?.nodes,
          forkBinding: this.getNativeForkBinding(sessionId),
        })
        if (!plan.ok) {
          const record = deactivationRecord({
            at, trigger, sessionId, storyId: binding?.storyId ?? null, preset,
            status: plan.status, revalidationRequired: true,
            refusal: plan.refusal, kept: plan.keptBrief ?? [],
          })
          this.appendDeactivationRecord(record)
          summary.push(record)
          continue
        }
        if (plan.stale.length === 0) {
          const record = deactivationRecord({
            at, trigger, sessionId, storyId: binding?.storyId ?? null, preset,
            status: plan.status, revalidationRequired: true,
          })
          this.appendDeactivationRecord(record)
          summary.push(record)
          continue
        }
        // 停用发生在 turn 之外。宿主的持久化格式只允许 developer/message
        // 匹配“已打开的 turn 与 step”（dsh-session-persistence-jsonl 的
        // SessionFormatError），因此不能在这里写 retirement——那会把会话日志
        // 写坏并让之后的 resume 失败。停用阶段只登记意图与重检义务；真正的
        // surface 退休留到重新启用后的首个开放 step（agent/request），由
        // reconcileContextView 与替代帧一起完成。
        const record = deactivationRecord({
          at, trigger, sessionId, storyId: binding?.storyId ?? null, preset,
          status: DEACTIVATION_STATUS.PENDING_RETIREMENT, revalidationRequired: true,
          retired: [], kept: plan.keptBrief ?? [],
          pendingFrames: plan.staleBrief ?? [],
          refusal: null,
        })
        this.appendDeactivationRecord(record)
        summary.push(record)
      } catch (error) {
        const record = deactivationRecord({
          at, trigger, sessionId, storyId: binding?.storyId ?? null, preset,
          status: DEACTIVATION_STATUS.ERROR, revalidationRequired: true,
          error: String(error?.message ?? error),
          refusal: {
            code: DEACTIVATION_REFUSAL.INTERNAL,
            reason: '停用处理异常，本会话未写任何事件',
            detail: { error: String(error?.message ?? error) },
          },
        })
        this.appendDeactivationRecord(record)
        summary.push(record)
      }
    }
    return {
      ok: true,
      trigger: String(trigger ?? 'controlled-disable'),
      at,
      sessions: summary.length,
      retired: summary.reduce((count, record) => count + (record.retired?.length ?? 0), 0),
      records: summary.map(record => ({
        sessionId: record.sessionId, status: record.status,
        retired: record.retired?.length ?? 0,
        pendingFrames: record.pendingFrames?.length ?? 0,
        refusal: record.refusal?.code ?? null,
      })),
    }
  }

  /**
   * 同步重检入口：仅供单元测试与诊断使用，生产路径不调用。
   * 生产路径在 pre-step 只读检查、在 agent/request（step 已打开）内退休，
   * 见 applyRestoreGuard / reconcileContextView。这里保留同样的
   * inspectRestoredFrames(desired:null) 语义，便于直接验证拒绝与退休结果。
   */
  revalidateDeactivated(session, position = {}) {
    const sessionId = String(session?.id ?? '')
    const pending = this.pendingRevalidation.get(sessionId)
    if (!pending) return { ok: true, skipped: true }
    const settle = (status, extra = {}) => {
      this.pendingRevalidation.delete(sessionId)
      this.revalidationRefusals.delete(sessionId)
      this.appendDeactivationRecord(revalidationRecord({
        sessionId, status, retired: extra.retired ?? [], refusal: extra.refusal ?? null,
      }))
      return { ok: true, revalidated: true, previousStatus: pending.status ?? null, ...extra }
    }
    const refuse = (code, reason, detail = {}) => {
      if (this.markRevalidationRefusal(sessionId, code)) {
        this.appendDeactivationRecord(revalidationRecord({
          sessionId, status: 'refused', refusal: { code, reason, detail },
        }))
      }
      return { ok: false, code, reason, detail }
    }
    const binding = this.getBinding(sessionId)
    let messages = []
    try { messages = session.deriveMessages() } catch (error) {
      return refuse(DEACTIVATION_REFUSAL.INTERNAL, `重检时派生消息失败：${String(error?.message ?? error)}`, {
        error: String(error?.message ?? error),
      })
    }
    const visible = messages.filter(message => message?.source?.kind === CONTEXT_SOURCE)
    if (!binding || typeof binding.storyId !== 'string' || binding.storyId === '') {
      if (visible.length > 0) {
        return refuse(DEACTIVATION_REFUSAL.BINDING_CHANGED,
          '停用后会话已无故事绑定，但表面仍有自有帧；无法证明归属，拒绝进入推演', {
            frames: visible.map(message => message?.id ?? null),
          })
      }
      return settle('done', { retired: [] })
    }
    let inspection
    try {
      inspection = inspectRestoredFrames({
        session,
        binding,
        desired: null,
        state: this.contextStateOf(session),
        forkBinding: this.getNativeForkBinding(sessionId),
        messages,
        events: session.snapshotEvents(),
        surfaceNodes: session.surface?.nodes,
      })
    } catch (error) {
      return refuse(DEACTIVATION_REFUSAL.INTERNAL, `重检帧检查异常：${String(error?.message ?? error)}`, {
        error: String(error?.message ?? error),
      })
    }
    if (!inspection.ok) {
      const first = inspection.refusals[0] ?? {
        code: DEACTIVATION_REFUSAL.INTERNAL, reason: '重检未返回可解释的拒绝', detail: {},
      }
      return refuse(first.code, first.reason, { ...first.detail, refusals: inspection.refusals })
    }
    const retired = []
    try {
      for (const entry of inspection.stale) {
        const { data, options } = buildRestoreRetirement({
          sessionId, entry, reason: revalidationReason(entry),
          position: {
            turn: Number.isSafeInteger(position?.turn) && position.turn > 0
              ? position.turn
              : Math.max(1, lastTurnOf(session.snapshotEvents())),
            step: Number.isSafeInteger(position?.step) && position.step > 0 ? position.step : 1,
          },
        })
        const event = session.append('developer/message', data, options)
        retired.push({
          seq: entry.seq, messageId: entry.id, revision: entry.revision,
          reason: revalidationReason(entry), replacementSeq: event.seq,
        })
      }
    } catch (error) {
      return refuse(DEACTIVATION_REFUSAL.APPEND_FAILED,
        `重检退休事件追加失败：${String(error?.message ?? error)}`, {
          error: String(error?.message ?? error), retired,
        })
    }
    const remaining = session.deriveMessages().filter(message => message?.source?.kind === CONTEXT_SOURCE)
    if (remaining.length > 0) {
      return refuse(DEACTIVATION_REFUSAL.FRAME_UNVERIFIABLE,
        '重检退休后仍可见自有帧，拒绝进入推演', {
          frames: remaining.map(message => message?.id ?? null),
        })
    }
    return settle('done', { retired })
  }

  constructor(ctx, config = {}, contextStateOf) {
    if (typeof contextStateOf !== 'function') throw new Error('RoleplayLabService requires a ready context projection reader')
    super(ctx, 'roleplayLab')
    const historyHostKey = Object.freeze({})
    HISTORY_HOST_CONTEXTS.set(historyHostKey, this.ctx)
    this.resolveHistoryPrefixFromHost = (input = {}) => resolveHistoryPrefixFromHost(input, historyHostKey)
    // Cordis injects a service proxy. Retain a domain reader, not JS #fields
    // or a publicly exposed registration handle.
    this.contextStateOf = contextStateOf
    this.turnRequestWitnesses = new WeakMap()
    this.semanticShutdown = new AbortController()
    // M5-C：按 Session 键控，避免 preset 实例跨会话串味。
    this.restoreStates = new WeakMap()
    this.restoreRecords = new Map()
    this.config = config
    this.rulePolicy = ruleIntegrityPolicy(config)
    this.dataDir = config.dataDir && config.dataDir.trim() !== '' ? config.dataDir : dshHomePath('roleplay-lab')
    this.presetId = typeof config.presetId === 'string' && config.presetId !== '' ? config.presetId : 'roleplay-lab'
    this.rulePack = null
    // M14-N5：最近一次请求的规则闸门身份判定（只读诊断，不参与放行）。
    this.ruleIdentity = null
    this.cards = new Map()
    this.assets = new AssetStore()
    this.materialLibrary = new MaterialLibrary(this.dataDir)
    this.memoryCache = new Map()
    this.bindings = new Map()
    this.pendingBindings = new Map()
    this.formerBindings = new Map()
    this.previousBindingStories = new Map()
    this.bindingFileIssue = null
    this.bindingWrites = Promise.resolve()
    this.memoryQueries = new Map()
    this.bindingsFile = join(this.dataDir, 'bindings.json')
    // M5-D：append-only 的停用/重检记录。只追加，不覆盖、不删除原始会话事件。
    this.deactivationFile = join(this.dataDir, 'deactivation.jsonl')
    this.deactivationRecords = []
    this.pendingRevalidation = new Map()
    this.deactivationTask = null
    this.revalidationRefusals = new Map()
    // M5-E：启动重检与生命周期证据。lifecycle.json 记录上一次进程是否
    // 以受控方式结束；deactivation.jsonl 只是待重检清单，不是安全证明。
    this.lifecycleFile = join(this.dataDir, 'lifecycle.json')
    this.runId = `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`
    this.startedAt = Date.now()
    this.bindingsAtStart = new Set()
    this.startupRevalidation = null
    this.startupPending = new Map()
    this.startupResolved = new Set()
    this.startupUnknown = null
    this.startupScan = { ok: true, checked: 0, marked: [], error: null, at: null }
    this.ledgerDamaged = false
    this.ledgerMissing = false
    this.ledgerWriteFailed = false
    this.lifecycleWriteFailed = false
    // M3-A：把「读父账本水位 / 查绑定 / 建独立故事 / 审计目录 / 写绑定」注入纯逻辑注册表。
    this.nativeForks = new NativeForkRegistry({
      dataDir: this.dataDir,
      readLedgerSeq: storyId => readLedger(this.storyDir(storyId)).lastSeq,
      getBinding: sessionId => this.getBinding(String(sessionId)),
      createForkStory: normalized => this.createNativeForkStory(normalized),
      listStoryFiles: storyId => {
        try { return readdirSync(this.storyDir(storyId)) } catch { return [] }
      },
      bind: (sessionId, storyId) => this.bind(sessionId, storyId, { verifiedFork: true }),
      unbind: sessionId => this.unbind(sessionId),
    })
  }

  async start() {
    this.ensureLayout()
    this.reloadRules()
    this.reloadCards()
    this.archivedStories = new Set(this.listStories(true).filter(story => story.archivedAt).map(story => story.id))
    this.reloadBindings()
    // M3-A：重启后恢复原生 Fork 谱系与子会话→子故事索引。
    this.nativeForks.reload()
    this.bindingsAtStart = new Set(this.bindings.keys())
    // M5-D：恢复上次停用留下的重检义务。
    const ledger = this.loadDeactivation()
    // M5-E：上次进程是否干净结束；台账缺失/损坏也会强制一次启动重检。
    // 这里不能用“没有 pending 记录”推断安全。
    this.startLifecycle(ledger)
    this.scanStartupSessions()
  }

  readLifecycle() {
    try {
      const value = JSON.parse(readFileSync(this.lifecycleFile, 'utf8'))
      return value && typeof value === 'object' && !Array.isArray(value) ? value : null
    } catch { return null }
  }

  /** 写 lifecycle 证据；失败只记录，不阻断插件加载，但下次启动会按未清理处理。 */
  writeLifecycle(value) {
    const data = `${JSON.stringify(value)}\n`
    const temp = `${this.lifecycleFile}.${process.pid}.${Date.now()}.tmp`
    let fd = null
    try {
      fd = openSync(temp, 'w')
      try { writeSync(fd, data); fsyncSync(fd) } finally { closeSync(fd); fd = null }
      renameSync(temp, this.lifecycleFile)
      return true
    } catch (error) {
      this.lifecycleWriteFailed = true
      if (fd !== null) { try { closeSync(fd) } catch { /* 已关闭 */ } }
      try { if (existsSync(temp)) unlinkSync(temp) } catch { /* 临时文件清理失败不覆盖主文件 */ }
      try { writeFileSync(this.lifecycleFile, data) } catch { /* 只记录警告 */ }
      this.ctx.logger?.warn?.('roleplay-lab 生命周期记录写入失败：%s', String(error?.message ?? error))
      return false
    }
  }

  startLifecycle(ledger) {
    const previous = this.readLifecycle()
    const previousClean = previous?.schema === LIFECYCLE_SCHEMA
      && previous.clean === true
      && previous.phase === 'shutdown'
    const reasons = []
    if (!previousClean) {
      reasons.push(previous === null ? 'previous-lifecycle-missing-or-corrupt' : `previous-clean=${String(previous.clean)}`)
    }
    if (this.ledgerMissing && this.bindingsAtStart.size > 0) reasons.push('deactivation-ledger-missing-with-bindings')
    if (this.ledgerDamaged) reasons.push('deactivation-ledger-damaged')
    this.startupRevalidation = reasons.length > 0
      ? { required: true, reason: reasons.join(','), at: new Date().toISOString() }
      : null
    const record = {
      schema: LIFECYCLE_SCHEMA,
      runId: this.runId,
      phase: 'started',
      clean: false,
      startedAt: new Date(this.startedAt).toISOString(),
      pid: process.pid,
      previous: previous === null ? null : {
        runId: previous.runId ?? null,
        phase: previous.phase ?? null,
        clean: previous.clean === true,
      },
      startupRevalidation: this.startupRevalidation,
      ledger: ledger ?? null,
    }
    this.writeLifecycle(record)
    this.appendLedgerLine({
      schema: DEACTIVATION_SCHEMA,
      kind: 'lifecycle',
      at: record.startedAt,
      runId: this.runId,
      phase: 'started',
      clean: false,
      startupRevalidation: this.startupRevalidation,
      ledger: ledger ?? null,
    })
  }

  /**
   * 只读扫描当前已加载的绑定会话。已加载的会话先标记；尚未 resume 的冷会话
   * 由 bindingsAtStart 和请求准入在首次请求前拦住，pre-step 再做只读检查。
   */
  scanStartupSessions() {
    const at = new Date().toISOString()
    let sessions = null
    try { sessions = this.ctx.get('sessions') ?? null } catch (error) {
      this.startupUnknown = `sessions-unavailable:${String(error?.message ?? error)}`
    }
    if (!sessions || typeof sessions.list !== 'function') {
      this.startupUnknown ??= 'sessions-list-unavailable'
      this.startupScan = { ok: false, checked: 0, marked: [], error: this.startupUnknown, at }
      this.appendStartupCheckFailure('startup-scan-unavailable', this.startupUnknown)
      return
    }
    let list = []
    try { list = sessions.list() } catch (error) {
      this.startupUnknown = `sessions-list-failed:${String(error?.message ?? error)}`
      this.startupScan = { ok: false, checked: 0, marked: [], error: this.startupUnknown, at }
      this.appendStartupCheckFailure('startup-scan-failed', this.startupUnknown)
      return
    }
    let checked = 0
    const marked = []
    for (const session of list) {
      const id = String(session?.id ?? '')
      if (id === '' || !this.bindingsAtStart.has(id)) continue
      const binding = this.getBinding(id)
      if (!binding || typeof binding.storyId !== 'string' || binding.storyId === '') continue
      checked += 1
      try {
        const plan = planDeactivationFrames({
          sessionId: id,
          binding,
          state: this.contextStateOf(session),
          messages: session.deriveMessages(),
          events: session.snapshotEvents(),
          surfaceNodes: session.surface?.nodes,
          forkBinding: this.getNativeForkBinding(id),
        })
        if (!plan.ok) {
          this.markStartupPending(id, {
            status: 'startup-check-failed',
            revalidationRequired: true,
            at,
            reason: plan.refusal?.reason ?? '启动只读检查未能证明安全',
            refusal: plan.refusal ?? null,
          })
          marked.push(id)
        } else if (this.startupRevalidation?.required) {
          this.markStartupPending(id, {
            status: 'startup-revalidation',
            revalidationRequired: true,
            at,
            reason: this.startupRevalidation.reason,
          })
          marked.push(id)
        }
      } catch (error) {
        this.markStartupPending(id, {
          status: 'startup-check-failed',
          revalidationRequired: true,
          at,
          reason: `启动只读检查异常：${String(error?.message ?? error)}`,
          refusal: { code: DEACTIVATION_REFUSAL.INTERNAL, reason: String(error?.message ?? error), detail: {} },
        })
        marked.push(id)
      }
    }
    this.startupScan = { ok: true, checked, marked, error: null, at }
    this.appendLedgerLine({
      schema: DEACTIVATION_SCHEMA,
      kind: 'lifecycle',
      at,
      runId: this.runId,
      phase: 'startup-scan',
      checked,
      marked,
      required: this.startupRevalidation?.required === true,
      reason: this.startupRevalidation?.reason ?? null,
      unknown: this.startupUnknown,
    })
  }

  markStartupPending(sessionId, record) {
    this.startupPending.set(String(sessionId), {
      kind: 'startup', sessionId: String(sessionId), ...record,
    })
  }

  appendStartupCheckFailure(status, reason) {
    this.appendLedgerLine({
      schema: DEACTIVATION_SCHEMA,
      kind: 'lifecycle',
      at: new Date().toISOString(),
      runId: this.runId,
      phase: 'startup-scan',
      status,
      reason,
    })
  }

  /** 进程/插件卸载时写 lifecycle；只有仍在 loader 树中的 entry 才算干净关闭。 */
  writeLifecycleShutdown(entry = null) {
    const at = new Date().toISOString()
    let disabled = false
    try { disabled = entry?.disabled === true } catch { disabled = false }
    let mounted = false
    try {
      const loader = this.ctx.get('loader')
      if (loader && typeof loader.entries === 'function') {
        for (const candidate of loader.entries()) {
          if (candidate === entry) { mounted = true; break }
        }
      }
    } catch { mounted = false }
    const clean = !disabled && mounted
    const record = {
      schema: LIFECYCLE_SCHEMA,
      runId: this.runId,
      phase: disabled ? 'disabled' : (mounted ? 'shutdown' : 'removed'),
      clean,
      endedAt: at,
      pid: process.pid,
      reason: disabled ? 'controlled-disable' : (mounted ? 'clean-shutdown' : 'entry-removed'),
    }
    this.writeLifecycle(record)
    this.appendLedgerLine({
      schema: DEACTIVATION_SCHEMA, kind: 'lifecycle', at, runId: this.runId,
      phase: record.phase, clean, reason: record.reason,
    })
    return record
  }

  appendLedgerLine(record) {
    const line = `${JSON.stringify(record)}\n`
    let fd = null
    try {
      fd = openSync(this.deactivationFile, 'a')
      try { writeSync(fd, line); fsyncSync(fd) } finally { closeSync(fd); fd = null }
      return true
    } catch (error) {
      this.ledgerWriteFailed = true
      if (fd !== null) { try { closeSync(fd) } catch { /* 已关闭 */ } }
      else { try { appendFileSync(this.deactivationFile, line) } catch { /* 下面记录警告 */ } }
      this.ctx.logger?.warn?.('roleplay-lab 停用台账写入失败：%s', String(error?.message ?? error))
      return false
    }
  }

  loadDeactivation() {
    this.deactivationRecords = []
    this.pendingRevalidation = new Map()
    this.revalidationRefusals = new Map()
    this.ledgerDamaged = false
    this.ledgerMissing = false
    let raw = ''
    try { raw = readFileSync(this.deactivationFile, 'utf8') } catch {
      this.ledgerMissing = true
      return { records: 0, malformed: 0, missing: true }
    }
    const records = []
    let malformed = 0
    for (const line of raw.split('\n')) {
      if (line.trim() === '') continue
      try {
        const record = JSON.parse(line)
        if (record?.schema === DEACTIVATION_SCHEMA && record?.sessionId !== undefined) records.push(record)
      } catch {
        malformed += 1
      }
    }
    this.ledgerDamaged = malformed > 0
    this.deactivationRecords = records.slice(-500)
    const lastBySession = new Map()
    for (const record of records) lastBySession.set(String(record.sessionId), record)
    for (const [sessionId, record] of lastBySession) {
      const pending = record.kind === 'deactivation'
        ? record.revalidationRequired === true
        : record.kind === 'revalidation' && record.status !== 'done'
      if (pending) this.pendingRevalidation.set(sessionId, record)
    }
    return { records: records.length, malformed, missing: false }
  }

  deactivationLog() { return this.deactivationRecords.slice() }

  pendingDeactivationOf(sessionId) {
    const id = String(sessionId)
    const real = this.pendingRevalidation.get(id)
    if (real) return real
    if (this.startupResolved.has(id)) return null
    const marked = this.startupPending.get(id)
    if (marked) return marked
    if (this.startupUnknown) {
      return {
        kind: 'startup', sessionId: id, status: 'startup-check-unavailable',
        revalidationRequired: true, at: this.startupScan.at,
        reason: this.startupUnknown,
      }
    }
    if (this.startupRevalidation?.required && this.bindingsAtStart.has(id) && this.getBinding(id)) {
      return {
        kind: 'startup', sessionId: id, status: 'startup-revalidation',
        revalidationRequired: true, at: this.startupRevalidation.at,
        reason: this.startupRevalidation.reason,
      }
    }
    return null
  }

  markRevalidationRefusal(sessionId, code) {
    const codes = this.revalidationRefusals.get(sessionId) ?? new Set()
    if (codes.has(code)) return false
    codes.add(code)
    this.revalidationRefusals.set(sessionId, codes)
    return true
  }

  appendDeactivationRecord(record) {
    this.appendLedgerLine(record)
    this.deactivationRecords.push(record)
    while (this.deactivationRecords.length > 500) this.deactivationRecords.shift()
    const sessionId = String(record.sessionId)
    if (record.kind === 'deactivation' && record.revalidationRequired === true) {
      this.pendingRevalidation.set(sessionId, record)
    } else if (record.kind === 'revalidation' && record.status === 'done') {
      this.pendingRevalidation.delete(sessionId)
      this.startupPending.delete(sessionId)
      this.startupResolved.add(sessionId)
      this.revalidationRefusals.delete(sessionId)
    }
  }

  /** 数据目录与合成资料种子（只在缺失时写入，不覆盖作者改动）。 */
  ensureLayout() {
    mkdirSync(join(this.dataDir, 'rules'), { recursive: true })
    mkdirSync(join(this.dataDir, 'cards'), { recursive: true })
    mkdirSync(join(this.dataDir, 'stories'), { recursive: true })

    const rulesTarget = join(this.dataDir, 'rules')
    if (this.rulePolicy === 'synthetic-test' && !existsSync(join(rulesTarget, 'manifest.json')) && existsSync(SEED_RULES_DIR)) {
      for (const file of readdirSync(SEED_RULES_DIR)) {
        copyFileSync(join(SEED_RULES_DIR, file), join(rulesTarget, file))
      }
    }
    const cardsTarget = join(this.dataDir, 'cards')
    const hasAnyCard = readdirSync(cardsTarget).some(file => file.endsWith('.md') || file.endsWith('.txt'))
    if (existsSync(SEED_CARDS_DIR) && !hasAnyCard) {
      for (const file of readdirSync(SEED_CARDS_DIR)) {
        if (file.endsWith('.md')) copyFileSync(join(SEED_CARDS_DIR, file), join(cardsTarget, file))
      }
    }
  }

  readRulePack() {
    return compatibleRulePack(join(this.dataDir, 'rules'), this.rulePolicy)
  }

  reloadRules() {
    const { pack, policy } = this.readRulePack()
    this.rulePolicy = policy
    this.rulePack = pack
    this.effectiveRulePolicy = policy
  }

  ruleReadiness() {
    const { pack, policy } = this.readRulePack()
    const target = join(this.dataDir, 'rules')
    let state = 'unavailable'
    try {
      const stat = lstatSync(target)
      if (!stat.isDirectory() || stat.isSymbolicLink()) state = 'invalid-target'
      else state = readdirSync(target).length === 0 ? 'empty' : 'occupied'
    } catch (error) {
      if (error.code === 'ENOENT') state = 'missing-directory'
      else state = 'unreadable'
    }
    const formalRefusal = ruleRefusal(pack, 'formal', true)
    const pureRefusal = ruleRefusal(pack, 'pure', true)
    const valid = !pack.issue && !pack.seedIssue && !formalRefusal && !pureRefusal
    const manifest = (() => { try { return JSON.parse(readFileSync(join(target, 'manifest.json'), 'utf8')) } catch { return null } })()
    const declared = new Set(['manifest.json', ...(Array.isArray(manifest?.files) ? manifest.files.map(file => file.path) : [])].filter(value => typeof value === 'string'))
    const extraFiles = valid && manifest ? readdirSync(target).filter(file => !declared.has(file)) : []
    return {
      valid,
      canDeploy: !valid && ['empty', 'missing-directory'].includes(state) && existsSync(join(PRODUCTION_RULES_DIR, 'manifest.json')),
      extraFiles,
      state,
      policy,
      issue: pack.issue ?? null,
      modeIssues: pack.modeIssues ?? {},
      seedIssue: pack.seedIssue ?? null,
      pack: { id: pack.id, version: pack.version, expectedId: pack.expectedId, manifestSha256: pack.manifestSha256 },
    }
  }

  deployDefaultRules() {
    const before = this.ruleReadiness()
    if (before.valid) return { status: 'unchanged', readiness: before }
    if (!before.canDeploy) throw new Error('只有不存在或为空的规则目录可部署公共规则；已有内容未改动。')
    const result = deployRulesTo(PRODUCTION_RULES_DIR, this.dataDir, this.rulePolicy, { allowEmpty: true })
    this.reloadRules()
    const readiness = this.ruleReadiness()
    if (!readiness.valid) throw new Error('规则已写入但重载校验仍未通过，请检查具体错误。')
    return { ...result, readiness }
  }

  reloadCards() {
    this.cards = new Map()
    const dir = join(this.dataDir, 'cards')
    let files = []
    try {
      // 作者角色卡为 .txt，合成夹具为 .md；两者都按原文加载，不改内容。
      files = readdirSync(dir).filter(file => file.endsWith('.md') || file.endsWith('.txt'))
    } catch {
      files = []
    }
    for (const file of files) {
      const id = file.replace(/\.(md|txt)$/u, '')
      this.cards.set(id, parseCard(id, readText(join(dir, file))))
    }
  }

  reloadBindings() {
    // Remember identities across a hot reload even if the next file cannot be read.
    for (const [id, binding] of this.bindings) this.previousBindingStories.set(id, binding.storyId)
    for (const [id, storyId] of this.formerBindings) this.previousBindingStories.set(id, storyId)
    for (const [storyId, id] of this.pendingBindings) this.previousBindingStories.set(id, storyId)
    this.bindings = new Map()
    this.pendingBindings = new Map()
    this.formerBindings = new Map()
    this.bindingFileIssue = null
    let raw
    try { raw = readText(this.bindingsFile) }
    catch (error) {
      this.bindingFileIssue = error.code === 'ENOENT' && !this.previousBindingStories.size ? 'missing' : 'unreadable'
      return
    }
    try {
      const data = JSON.parse(raw)
      const mapping = value => value && typeof value === 'object' && !Array.isArray(value)
      if (!mapping(data?.bindings) || !mapping(data.pending ?? {}) || !mapping(data.former ?? {})) {
        throw new Error('invalid binding document')
      }
      const bindings = Object.entries(data.bindings)
      const pending = Object.entries(data.pending ?? {})
      const former = Object.entries(data.former ?? {})
      if (bindings.some(([id, b]) => !safeStoryId(id) || !safeStoryId(b?.storyId) || (b.sessionId !== undefined && b.sessionId !== id)) ||
          [...pending, ...former].some(([id, value]) => !safeStoryId(id) || !safeStoryId(value))) {
        throw new Error('invalid binding entry')
      }
      this.bindings = new Map(bindings.map(([id, value]) => [id, { ...value, sessionId: id }]))
      this.pendingBindings = new Map(pending)
      this.formerBindings = new Map(former)
    } catch {
      this.bindingFileIssue = 'corrupt'
    }
  }

  withBindingWrite(write) {
    const result = this.bindingWrites.then(write)
    this.bindingWrites = result.catch(() => {})
    return result
  }

  async persistBindings(bindings = this.bindings, pending = this.pendingBindings, former = this.formerBindings) {
    if (this.bindingFileIssue && this.bindingFileIssue !== 'missing') {
      throw new Error('绑定文件损坏或无法读取，请先恢复绑定文件并重新加载')
    }
    writeJsonFile(this.bindingsFile, {
      version: 1,
      bindings: Object.fromEntries(bindings),
      pending: Object.fromEntries(pending),
      former: Object.fromEntries(former),
    })
    this.bindings = bindings
    this.pendingBindings = pending
    this.formerBindings = former
    this.bindingFileIssue = null
  }

  // ── 规则与卡片 ────────────────────────────────────────────────────────────

  listCards() {
    return [...this.cards.values()].map(card => ({
      id: card.id,
      name: card.name,
      chars: card.chars,
      sha256: card.sha256,
      modules: card.modules,
    }))
  }

  cardDraft(input = {}) {
    this.reloadCards()
    const card = parseCard('preview', normalizeCardDraft(input))
    const key = value => value.normalize('NFKC').toLowerCase()
    const duplicate = [...this.cards.values()].find(item => item.sha256 === card.sha256 || key(item.name) === key(card.name))
    return { ...card, conflict: duplicate ? { id: duplicate.id, name: duplicate.name } : null }
  }

  saveCardDraft(input = {}) {
    const { conflict, sha256: digest, raw } = this.cardDraft(input)
    if (digest !== input.expectedSha256) throw new Error('预览已过期，请重新预览')
    if (conflict) throw new Error('已存在同名或相同内容的角色卡，请更名后重新预览')
    const id = 'import-' + randomUUID()
    const target = join(this.dataDir, 'cards', id + '.md')
    const temp = target + '.pending'
    try {
      writeFileSync(temp, raw, { encoding: 'utf8', flag: 'wx', flush: true })
      renameSync(temp, target)
    } finally {
      if (existsSync(temp)) unlinkSync(temp)
    }
    const card = parseCard(id, raw)
    this.cards.set(id, card)
    return { id, name: card.name }
  }

  rulesForMode(modeId) {
    const pack = this.rulePack
    if (!pack) return ''
    return Object.hasOwn(pack.modes, modeId) ? pack.modes[modeId] : ''
  }

  // ── 故事 ──────────────────────────────────────────────────────────────────

  storyDir(storyId) {
    const id = safeStoryId(storyId)
    if (!id) throw new Error('非法故事 id')
    return join(this.dataDir, 'stories', id)
  }

  /** 旧故事迁移：把当前规则组合记为基线，之后的真实规则修改仍能触发漂移警告。 */
  ensureRuleBaseline(storyId, meta) {
    if (!meta || meta.ruleHashVersion === RULE_COMPOSITION_VERSION || !this.rulesForMode(meta.mode ?? 'formal')) return meta
    const patch = {
      // 旧组合的 ruleHash 与当前组合不可比：保留原值作为历史线索，绝不冒充"已核验"。
      legacyRuleHash: typeof meta.ruleHash === 'string' ? meta.ruleHash : null,
      ruleHash: sha256(this.rulesForMode(meta.mode ?? 'formal')),
      ruleHashVersion: RULE_COMPOSITION_VERSION,
      ruleBaselineStatus: 'rebaselined',
      ruleBaselineNote: '旧规则组合的基线无法与当前组合比较；此处以迁移时的规则文件重建基线，完整性从迁移后开始核验。',
      ruleBaselineMigratedAt: Date.now(),
    }
    try {
      this.writeStoryMeta(storyId, patch)
    } catch (error) {
      this.ctx.logger?.warn?.('roleplay-lab: 旧故事规则基线迁移写入失败: %s', error instanceof Error ? error.message : error)
    }
    return { ...meta, ...patch }
  }

  getStory(storyId) {
    const dir = this.storyDir(storyId)
    const meta = this.ensureRuleBaseline(storyId, this.storyMeta(storyId))
    if (!meta) return null
    let stateRaw = ''
    try {
      stateRaw = readText(join(dir, 'state.md'))
    } catch {
      stateRaw = ''
    }
    const scene = readJson(join(dir, 'scene.json'), { ...DEFAULT_SCENE })
    return {
      story: meta,
      state: { raw: stateRaw, chars: charLength(stateRaw), sha256: sha256(stateRaw) },
      scene,
      snapshots: this.listSnapshots(storyId).length,
    }
  }

  listSnapshots(storyId) {
    try {
      return readdirSync(join(this.storyDir(storyId), 'snapshots'), { withFileTypes: true })
        .filter(entry => entry.isDirectory())
        .map(entry => entry.name)
        .sort()
    } catch {
      return []
    }
  }

  /** 写状态/场景前快照当前故事目录；只保留最近 10 个。 */
  async snapshotStory(storyId) {
    const dir = this.storyDir(storyId)
    const story = readJson(join(dir, 'story.json'), null)
    if (!story) return null
    const root = join(dir, 'snapshots')
    const name = `rev-${String(story.stateVersion ?? 1).padStart(3, '0')}-${Date.now()}`
    const target = join(root, name)
    await mkdir(target, { recursive: true })
    for (const file of ['story.json', 'state.md', PROLOGUE_FILE, 'scene.json', WORLD_FILE, LEDGER_FILE, PROPOSALS_FILE, KNOWLEDGE_FILE, 'material-receipts.json', 'dynamic-cards.json']) {
      try {
        await copyFile(join(dir, file), join(target, file))
      } catch {
        // 缺失的文件不阻塞快照
      }
    }
    const entries = readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .sort()
    for (const old of entries.slice(0, Math.max(0, entries.length - 10))) {
      await rm(join(root, old), { recursive: true, force: true })
    }
    return name
  }

  /**
   * 前置剧情：故事开始前的作者原文。
   *
   * 与 state.md 同级（故事目录内的作者文件），但**独立文件、独立版本**：
   *  - 只有作者能写（HTTP PUT /stories/:id/prologue）；正文、结算与语义子 Agent
   *    都没有写通道，模型叙事永远不会被提升为前置剧情；
   *  - 不进入会话历史：它只作为每轮系统帧的一个块注入，关闭重开不会重复追加；
   *  - 每个故事一个文件，分支复制、故事之间不共享。
   */
  prologuePath(storyId) {
    return join(this.storyDir(storyId), PROLOGUE_FILE)
  }

  /**
   * 读作者原文：文件不存在 = 未填写；其它读错误**不**伪装成空文本。
   *
   * 装配路径必须宽松（读不到就整块不注入，不能让一轮推演失败），所以这里只返回
   * 文本或空串；需要区分「未填写 / 读失败」的调用方用 readPrologueStrict。
   */
  prologueOf(storyId, verbatim = false) {
    try {
      const text = readText(this.prologuePath(storyId))
      return verbatim ? text : text.trim()
    } catch { return '' }
  }

  /** 供作者接口使用：ENOENT 视为未填写，其它错误如实抛出，避免「读失败=空前置剧情」。 */
  readPrologueStrict(storyId) {
    try {
      const text = readText(this.prologuePath(storyId))
      return this.storyMeta(storyId)?.openingHash ? text : text.trim()
    } catch (error) {
      if (error && error.code === 'ENOENT') return ''
      throw new Error(`前置剧情读取失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  prologueView(storyId) {
    const story = this.storyMeta(storyId)
    if (!story) throw new Error('故事不存在')
    // M10-4B：作者接口不再把权限/IO 错误降级成「未填写」，否则前端会把空文本当原文保存。
    const text = this.readPrologueStrict(storyId)
    return {
      text,
      chars: charLength(text),
      sha256: sha256(text),
      version: story.prologueVersion ?? 0,
      maxChars: this.storyMeta(storyId)?.openingHash ? OPENING_TEXT_LIMIT : PROLOGUE_MAX_CHARS,
      authority: 'author',
      note: '故事开始前已发生的作者原文；与第一轮作者行动分开，不写入会话历史。',
    }
  }

  /**
   * 作者更新前置剧情。
   *
   * 语义沿用 updateState / updateScene：显式提交、先快照、内容真正变化才递增
   * prologueVersion；提交空串是明确的清除，不是「未提供」。
   */
  async updatePrologue(storyId, text) {
    return this.withStoryWrite(storyId, () => this.withBindingWrite(() => this.writePrologue(storyId, text)))
  }

  async writePrologue(storyId, text) {
    if (typeof text !== 'string') throw new Error('前置剧情必须是文本')
    const story = this.storyMeta(storyId)
    if (!story) throw new Error('故事不存在')
    const limit = story.openingHash ? OPENING_TEXT_LIMIT : PROLOGUE_MAX_CHARS
    const next = story.openingHash ? text : text.trim()
    if (charLength(next) > limit) {
      throw new Error(`前置剧情 ${charLength(next)} 字符，超过 ${limit} 字符上限；未保存`)
    }
    const current = this.prologueOf(storyId)
    if (next === current) {
      return { ...this.getStory(storyId), prologue: this.prologueView(storyId), changed: false }
    }
    const snapshot = await this.snapshotStory(storyId)
    if (next === '') { if (existsSync(this.prologuePath(storyId))) unlinkSync(this.prologuePath(storyId)) }
    else writeFileSync(this.prologuePath(storyId), next, 'utf8')
    this.writeStoryMeta(storyId, { prologueVersion: (story.prologueVersion ?? 0) + 1 })
    return { ...this.getStory(storyId), prologue: this.prologueView(storyId), changed: true, snapshot }
  }

  /**
   * 作者手工更新状态原文：先快照，再原子写，stateVersion+1。
   * 程序不改写正文，只保存作者提交的原文。
   */
  async updateState(storyId, text) {
    return this.withStoryWrite(storyId, () => this.writeState(storyId, text))
  }

  async writeState(storyId, text) {
    if (typeof text !== 'string' || text.trim() === '') throw new Error('状态文本不能为空')
    const dir = this.storyDir(storyId)
    const story = readJson(join(dir, 'story.json'), null)
    if (!story) throw new Error('故事不存在')
    const snapshot = await this.snapshotStory(storyId)
    await writeFile(join(dir, 'state.md'), text, 'utf8')
    this.writeStoryMeta(storyId, { stateVersion: (story.stateVersion ?? 1) + 1 })
    return { ...this.getStory(storyId), snapshot }
  }

  /**
   * 场景事实更新（时间/地点/光/声/在场）：作者显式提交，快照 + 版本递增。
   *
   * M8-J 修正的语义（旧实现的三个问题）：
   *  1. **部分更新会造出假场景**：旧代码用 `pick(input.x, DEFAULT_SCENE.x)` 逐字段兜底，
   *     调用方只传 `time` 时，地点会被写成 `旧图书室`、在场被清成 `[]`，等于凭空
   *     生成作者没说过的事实。现在缺省字段**继承当前记录**，不做任何默认值回退。
   *  2. **无法显式清空**：旧 `pick` 把空串也当作"没传"，作者清不掉一个字段。
   *     现在 `''` 是明确的"清空"，只有 `undefined` / `null` 才是"未提供"。
   *  3. **无字段提交也会递增版本**：会把新鲜度信号白白重置。现在没有任何可改字段时
   *     返回 `changed: false`，不写盘、不递增。
   *
   * 仍然只有作者能走这条路：模型正文、结算候选都没有写 `scene.json` 的通道。
   */
  async updateScene(storyId, input = {}) {
    return this.withStoryWrite(storyId, () => this.writeScene(storyId, input))
  }

  async writeScene(storyId, input) {
    const dir = this.storyDir(storyId)
    const story = readJson(join(dir, 'story.json'), null)
    if (!story) throw new Error('故事不存在')
    const current = readJson(join(dir, 'scene.json'), {}) ?? {}
    const provided = (value) => value !== undefined && value !== null
    const text = (value, fallback, label) => {
      if (!provided(value)) return typeof fallback === 'string' ? fallback : ''
      if (typeof value !== 'string') throw new Error(`场景字段必须是字符串：${label}`)
      return value.trim().slice(0, 300)
    }
    const names = (list) => (Array.isArray(list) ? list : [])
      .filter(item => typeof item === 'string' && item.trim() !== '')
      .map(item => item.trim().slice(0, 80))
      .slice(0, 20)
    const fields = ['time', 'location', 'light', 'sound']
    const touched = fields.some(key => provided(input[key])) || provided(input.present)
    if (!touched) return { ...this.getStory(storyId), changed: false }
    if (provided(input.present) && !Array.isArray(input.present)) throw new Error('场景在场名单必须是数组')
    const scene = {
      time: text(input.time, current.time, 'time'),
      location: text(input.location, current.location, 'location'),
      light: text(input.light, current.light, 'light'),
      sound: text(input.sound, current.sound, 'sound'),
      present: provided(input.present)
        ? names(input.present)
        : names(current.present),
    }
    const snapshot = await this.snapshotStory(storyId)
    writeJsonFile(join(dir, 'scene.json'), scene)
    this.writeStoryMeta(storyId, { sceneVersion: (story.sceneVersion ?? 1) + 1 })
    return { ...this.getStory(storyId), snapshot, changed: true }
  }

  /**
   * 切换故事模式：只改清单选择，不改规则原文；同时更新规则哈希，
   * 避免把有意切换误报为规则漂移。
   */
  async updateMode(storyId, modeId) {
    return this.withStoryWrite(storyId, () => this.withBindingWrite(() => this.writeMode(storyId, modeId)))
  }

  async writeMode(storyId, modeId) {
    const dir = this.storyDir(storyId)
    const story = readJson(join(dir, 'story.json'), null)
    if (!story) throw new Error('故事不存在')
    const valid = this.rulePack?.modeList?.some(item => item.id === modeId)
    if (!valid) throw new Error(`未知模式：${modeId}`)
    if (story.mode === modeId) {
      return { ...this.getStory(storyId), changed: false }
    }
    await this.requireInitialEdit(storyId)
    const snapshot = await this.snapshotStory(storyId)
    await this.requireInitialEdit(storyId)
    this.writeStoryMeta(storyId, {
      mode: modeId,
      ruleHash: sha256(this.rulesForMode(modeId)),
      ruleHashVersion: RULE_COMPOSITION_VERSION,
    })
    return { ...this.getStory(storyId), snapshot, changed: true }
  }

  /**
   * 切换视角角色：仅改变卡片注入顺序与元数据，不改角色原文。
   * 视角角色必须在当前在场角色（cardIds）中。
   */
  /** 作者控制的角色/别名：显式归属信息，供记忆权限判定参考，不做自然语言裁决。 */
  async updateAuthorControl(storyId, aliases) {
    return this.withStoryWrite(storyId, () => this.writeAuthorControl(storyId, aliases))
  }

  async writeAuthorControl(storyId, aliases) {
    const story = this.storyMeta(storyId)
    if (!story) throw new Error('故事不存在')
    const list = Array.isArray(aliases)
      ? [...new Set(aliases.map(String).map(alias => alias.trim()).filter(Boolean))].slice(0, 20)
      : []
    this.writeStoryMeta(storyId, { authorControl: { aliases: list } })
    this.memoryCache.delete(storyId)
    return this.getStory(storyId)
  }

  async updateViewpoint(storyId, cardId) {
    return this.withStoryWrite(storyId, () => this.withBindingWrite(() => this.writeViewpoint(storyId, cardId)))
  }

  async writeViewpoint(storyId, cardId) {
    const dir = this.storyDir(storyId)
    const story = readJson(join(dir, 'story.json'), null)
    if (!story) throw new Error('故事不存在')
    const cardIds = Array.isArray(story.cardIds) && story.cardIds.length > 0
      ? story.cardIds
      : (story.cardId ? [story.cardId] : [])
    if (!cardIds.includes(cardId)) throw new Error('视角角色必须在当前在场角色中')
    if (story.viewpointCardId === cardId) return { ...this.getStory(storyId), changed: false }
    await this.requireInitialEdit(storyId)
    this.writeStoryMeta(storyId, { viewpointCardId: cardId })
    return { ...this.getStory(storyId), changed: true }
  }

  /**
   * 生成后检查（可程序化部分）：规则哈希漂移 + 元叙述/分析泄漏关键词。
   * 只返回警告与证据，不改写正文。
   */
  checkText(storyId, text) {
    const bundle = this.getStory(storyId)
    if (!bundle) throw new Error('故事不存在')
    const body = typeof text === 'string' ? text : ''
    const warnings = []
    const story = bundle.story
    const currentRuleHash = sha256(this.rulesForMode(story.mode ?? 'formal'))
    // 旧故事（v1 规则组合）保留原哈希，不因场景种子卡分离误报"规则漂移"。
    const hashComparable = story.ruleHashVersion === RULE_COMPOSITION_VERSION
    if (hashComparable && typeof story.ruleHash === 'string' && story.ruleHash !== '' && currentRuleHash !== story.ruleHash) {
      warnings.push({
        code: 'rule-changed',
        level: 'warn',
        message: '规则文件已变更：当前规则哈希与故事创建时不一致，回放可能无法复现。',
        evidence: `story ${story.ruleHash.slice(0, 12)} → now ${currentRuleHash.slice(0, 12)}`,
      })
    }
    const patterns = [
      { code: 'meta-ai', re: /作为(?:一个)?\s*AI|作为一个?人工智能|As an AI/iu, message: '元叙述：出现 AI/人工智能自指' },
      { code: 'meta-checker', re: /七层(?:内部)?检查|内部检查器|检查器输出/iu, message: '元叙述：暴露内部检查器' },
      { code: 'meta-analysis', re: /(?:^|\n)\s*(?:【)?分析(?:报告|如下|[：:])/u, message: '元叙述：输出分析报告' },
      { code: 'meta-rules', re: /(?:^|\n)\s*规则(?:如下|原文|[：:])/u, message: '元叙述：复述规则文本' },
      { code: 'meta-thought', re: /以下是我的思考|<思考>/u, message: '元叙述：输出思考过程' },
      // 与现行总则 / 纯角色指南的输出纪律对齐（不绑定具体版本号）：
      // 不得输出“停在这里/交还作者/触发规则”等停止说明或运行状态。
      { code: 'meta-stop', re: /停在这里|交还作者|范围约束生效中|不给她们落定|这一拍不会齐|触发[^。\n]{0,8}规则|未触发[^。\n]{0,8}规则/u, message: '元叙述：输出停止说明或运行状态' },
      { code: 'meta-structure', re: /因果差异点|反应路径|七层分析|自检结果/u, message: '元叙述：输出分析结构或自检过程' },
    ]
    for (const pattern of patterns) {
      const match = pattern.re.exec(body)
      if (!match) continue
      const start = Math.max(0, match.index - 24)
      const end = Math.min(body.length, match.index + match[0].length + 48)
      warnings.push({
        code: pattern.code,
        level: 'warn',
        message: pattern.message,
        evidence: body.slice(start, end).replace(/\s+/g, ' ').trim(),
      })
    }
    // 认知越界：引语交给确定性说话人审计；旁白只按关键词警告。只警告，不改正文。
    try {
      const cast = this.castOf(story)
      const names = Object.fromEntries(cast.map(id => [id, this.storyCards(story).get(id)?.name ?? id]))
      const boundary = knowledgeBoundaryWarnings({
        text: body,
        knowledge: this.knowledgeView(storyId),
        cast,
        names,
        present: Array.isArray(bundle.scene?.present) ? bundle.scene.present : [],
        aliases: Array.isArray(story.authorControl?.aliases) ? story.authorControl.aliases : [],
        playerCardId: story.playerCardId ?? null,
      })
      warnings.push(...boundary.warnings)
    } catch {
      // 认知视图缺失时不阻塞生成后检查。
    }
    return {
      warnings,
      ruleHash: currentRuleHash,
      storyRuleHash: story.ruleHash ?? null,
      stateVersion: story.stateVersion ?? 1,
    }
  }

  listStories(includeArchived = false) {
    const root = join(this.dataDir, 'stories')
    let ids = []
    try {
      ids = readdirSync(root, { withFileTypes: true })
        .filter(entry => entry.isDirectory())
        .map(entry => entry.name)
        .filter(id => safeStoryId(id) !== undefined)
    } catch {
      ids = []
    }
    const stories = []
    for (const id of ids) {
      const meta = readJson(join(root, id, 'story.json'), null)
      if (!meta || (meta.deletedAt && !includeArchived)) continue
      stories.push({
        id: meta.id ?? id,
        title: meta.title ?? id,
        mode: meta.mode ?? 'formal',
        cardId: meta.cardId ?? null,
        cardIds: Array.isArray(meta.cardIds) ? meta.cardIds : (meta.cardId ? [meta.cardId] : []),
        viewpointCardId: meta.viewpointCardId ?? meta.cardId ?? null,
        createdAt: meta.createdAt ?? 0,
        updatedAt: meta.updatedAt ?? 0,
        stateVersion: meta.stateVersion ?? 1,
        ledgerSeq: meta.ledgerSeq ?? 0,
        lastTurnId: meta.lastTurnId ?? null,
        branchOf: meta.branchOf ?? meta.nativeForkOf ?? null,
        ...(includeArchived && meta.deletedAt ? { archivedAt: meta.deletedAt, purgePending: Boolean(meta.purgeStartedAt) } : {}),
        ruleBaselineStatus: meta.ruleBaselineStatus ?? 'unknown',
      })
    }
    return stories.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  async createStory(input = {}, launch = null) {
    let mode = 'formal'
    if (Object.hasOwn(input, 'mode')) {
      const modes = (this.rulePack?.modeList ?? []).map(item => item.id)
      if (modes.length === 0) throw new Error('无法校验 mode：已验证的规则包模式清单不可用，请检查规则包并重新加载')
      if (!modes.includes(input.mode)) throw new Error(`无效的 mode，允许值：${modes.join('、')}`)
      mode = input.mode
    }
    const title = typeof input.title === 'string' && input.title.trim() !== '' ? input.title.trim() : '未命名推演'
    // M10-4：前置剧情随创建一起落盘。它不是会话消息，也不参与标题/视角的推断；
    // 只接受作者显式提交的文本，空串表示未填写。
    const quick = Object.hasOwn(input, 'opening')
    const prologue = typeof input.prologue === 'string' ? (quick ? input.prologue : input.prologue.trim()) : ''
    const prologueLimit = quick ? OPENING_TEXT_LIMIT : PROLOGUE_MAX_CHARS
    if (charLength(prologue) > prologueLimit) {
      throw new Error(`前置剧情 ${charLength(prologue)} 字符，超过 ${prologueLimit} 字符上限；未创建`)
    }
    const requestedCardIds = Array.isArray(input.cardIds)
      ? input.cardIds
      : (typeof input.cardId === 'string' ? [input.cardId] : [])
    const validCardIds = [...new Set(requestedCardIds.filter(id => typeof id === 'string' && this.cards.has(id)))]
    const firstCardId = [...this.cards.keys()][0]
    const materials = quick ? normalizeOpening(input.opening ?? {}, mode, (name, text, kind) => {
      if (!/\.json$/iu.test(name)) return text
      try {
        if (kind === 'world' || kind === 'time') {
          const data = JSON.parse(text.replace(/^\uFEFF/u, ''))
          if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length === 0) throw new Error('需要非空 JSON 对象')
          return text
        }
        return normalizeCardDraft({ text, format: 'json' })
      }
      catch (error) { throw new Error('无法解析「' + name + '」：' + error.message) }
    }) : null
    if (materials && ruleRefusal(this.readRulePack().pack, mode, true)) throw new Error('生产规则或场景种子文件无法核验。请检查规则安装后再开始。')
    if (materials && materials.files.filter(file => file.kind === 'body' || file.kind === 'supplement')
      .reduce((size, file) => size + file.normalizedText.length, 0) > BODY_CARD_BUDGET_CHARS) {
      throw new Error('身体卡与补充资料超过合计 ' + BODY_CARD_BUDGET_CHARS + ' 字符上限。')
    }
    const start = materials?.settings
    const time = start?.timeSource === 'text'
      ? { mode: start.date ? 'dated' : 'unspecified', ...(start.date ? { date: start.date } : {}), ...(start.clock ? { clock: start.clock } : {}) }
      : null
    let openingWorld = null
    if (time && (start.date || start.clock)) {
      const candidate = { schema: WORLD_SCHEMA, version: 1, time, places: [], entries: [] }
      const checked = validateWorldInput(candidate)
      if (!checked.ok) throw new Error(checked.error)
      openingWorld = readWorld(JSON.stringify(candidate)).world
    }
    const sealed = materials ? JSON.stringify(materials) : null
    const cardIds = materials ? materials.files.filter(file => file.kind === 'character').map(file => materialCardId(file.sha256))
      : validCardIds.length > 0 ? validCardIds
      : (firstCardId === undefined ? [] : [firstCardId])
    const cardId = cardIds[0] ?? null
    const requestedViewpoint = typeof input.viewpointCardId === 'string' ? input.viewpointCardId : ''
    const viewpointCardId = mode === 'pure' ? null : materials?.viewpoint ? materialCardId(materials.viewpoint)
      : cardIds.includes(requestedViewpoint) ? requestedViewpoint : (cardIds[0] ?? null)
    // 显式玩家控制权身份；只接受本故事卡集内的卡。视角卡不等于玩家卡。
    const requestedPlayer = typeof input.playerCardId === 'string' ? input.playerCardId : ''
    const playerCardId = mode === 'pure' ? null
      : materials?.viewpoint ? materialCardId(materials.viewpoint)
      : cardIds.includes(requestedPlayer) ? requestedPlayer : null
    const now = Date.now()
    const id = launch?.storyId ?? `story-${new Date(now).toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)}-${randomUUID().slice(0, 6)}`
    const dir = this.storyDir(id)
    await mkdir(dir, { recursive: true })
    const story = {
      id,
      title,
      mode,
      rulePackId: this.rulePack?.id ?? 'missing',
      ruleHash: sha256(this.rulesForMode(mode)),
      ruleHashVersion: RULE_COMPOSITION_VERSION,
      ruleBaselineStatus: 'native',
      cardId,
      cardIds,
      viewpointCardId,
      playerCardId,
      createdAt: now,
      updatedAt: now,
      stateVersion: 1,
      sceneVersion: 1,
      // 0 = 作者没有填写前置剧情；从 1 开始才是真实存在的一版。
      prologueVersion: prologue === '' ? 0 : 1,
      ...(sealed === null ? {} : { openingHash: sha256(sealed) }),
      ...(launch ? { journeyLaunch: { requestId: launch.requestId, fingerprint: launch.fingerprint, firstMessageHash: launch.firstMessageHash } } : {}),
      // 作者控制角色/别名的显式元数据；只说明归属，不代替自然语言主体识别。
      authorControl: {
        aliases: Array.isArray(input.authorControl?.aliases)
          ? [...new Set(input.authorControl.aliases.map(String).map(alias => alias.trim()).filter(Boolean))].slice(0, 20)
          : ['你', '我'],
      },
    }
    await writeFile(join(dir, 'state.md'), DEFAULT_STATE, 'utf8')
    if (sealed !== null) await writeFile(join(dir, OPENING_FILE), sealed, { encoding: 'utf8', flag: 'wx' })
    if (openingWorld) await writeJsonAtomicAsync(join(dir, WORLD_FILE), openingWorld)
    const scene = start?.worldSource === 'text' && start.city.trim() ? { ...DEFAULT_SCENE, location: start.city.trim() } : DEFAULT_SCENE
    await writeJsonAtomicAsync(join(dir, 'scene.json'), scene)
    if (prologue !== '') await writeFile(join(dir, PROLOGUE_FILE), prologue, 'utf8')
    await writeJsonAtomicAsync(join(dir, 'story.json'), story)
    return this.getStory(id)
  }

  journeyWorkspace(workspaceId) {
    const registry = this.ctx.get('workspaceRegistry')
    if (workspaceId != null) {
      const selected = safeStoryId(workspaceId) && registry?.get(workspaceId)
      if (selected) return selected
      throw new Error('所选的 DSH 工作区不可用。请先打开目标工作区。')
    }
    const cwd = this.config.cwd
    const available = registry?.list?.().filter(workspace => safeStoryId(workspace.id) && (!cwd || workspace.path === cwd)) ?? []
    if (available.length === 1) return available[0]
    throw new Error('无法确定唯一的 DSH 工作区。请先打开目标工作区，再开始旅程。')
  }

  async prepareJourney({ requestId, workspaceId, ...input }) {
    if (typeof requestId !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(requestId)) {
      throw new Error('开局请求身份无效。')
    }
    const workspace = this.journeyWorkspace(workspaceId)
    if (!input.opening || typeof input.opening !== 'object') throw new Error('缺少开局资料。')
    const text = journeyUserMessage(input.prologue, input.opening.continuation, input.opening)
    const storyId = 'story-journey-' + requestId
    const fingerprint = sha256(JSON.stringify(input))
    await this.withStoryWrite(storyId, async () => {
      const existing = readJson(join(this.storyDir(storyId), 'story.json'), null)
      if (existing) {
        if (existing.deletedAt || existing.journeyLaunch?.fingerprint !== fingerprint) {
          throw new Error('此前的开局已保存。请保留该次提交的原文和资料重试，或在「我的故事」查看。')
        }
        return
      }
      // A purged startup must never reuse the original story and Session identities.
      if (this.listBindings().some(binding => binding.storyId === storyId) ||
          this.pendingBindings.has(storyId) || [...this.formerBindings.values()].includes(storyId)) {
        throw new Error('此开局请求已有不可重新创建的故事身份。')
      }
      await this.createStory(input, { storyId, requestId, fingerprint, firstMessageHash: sha256(text) })
    })
    return this.resumeJourney(storyId, workspace.id)
  }

  async resumeJourney(storyId, workspaceId) {
    const workspace = this.journeyWorkspace(workspaceId)
    const story = this.storyMeta(storyId)
    if (!story?.journeyLaunch) throw new Error('找不到已保存的开局请求。')
    const materials = this.storyMaterials(story)
    const text = journeyUserMessage(this.readPrologueStrict(storyId), materials.continuation, materials)
    if (sha256(text) !== story.journeyLaunch.firstMessageHash) throw new Error('已保存的开局原文发生变化，无法安全重试。')
    const binding = await this.ensureStorySession(storyId, { workspaceId: workspace.id })
    const owner = workspace.sessionIds.includes(binding.sessionId) ? workspace :
      this.ctx.get('workspaceRegistry')?.list?.().find(item => item.sessionIds.includes(binding.sessionId))
    if (!owner) throw new Error('已绑定的会话不属于任何可验证的 DSH 工作区。')
    return { storyId, sessionId: binding.sessionId, workspaceId: owner.id, requestId: story.journeyLaunch.requestId, text, attachments: materials.attachments ?? [] }
  }

  // ── 事实层（Phase 2 · M5） ────────────────────────────────────────────────
  //
  // 语义边界：正文中成立的事件直接记账（不等结算）；模型候选只进 proposals，
  // 除非作者采纳，否则不进入事实层、更不进入任何 Prompt 注入。

  withStoryWrite(storyId, write) {
    this.pendingStoryWrites ??= new Map()
    const pending = (this.pendingStoryWrites.get(storyId)?.catch(() => {}) ?? Promise.resolve()).then(write)
    this.pendingStoryWrites.set(storyId, pending)
    return pending.finally(() => {
      if (this.pendingStoryWrites.get(storyId) === pending) this.pendingStoryWrites.delete(storyId)
    })
  }

  writeStoryMeta(storyId, patch) {
    const current = this.storyMeta(storyId)
    if (!current) throw new Error('故事不存在')
    // A synchronous read/merge/rename keeps this commit in the same boundary
    // as the synchronous ledger index update, even after an awaited snapshot.
    writeJsonFile(join(this.storyDir(storyId), 'story.json'), { ...current, ...patch, updatedAt: Date.now() })
  }

  storyMeta(storyId) {
    const story = readJson(join(this.storyDir(storyId), 'story.json'), null)
    return story?.deletedAt ? null : story
  }

  async storyEditPolicy(storyId, forDeletion = false) {
    const initialState = () => {
      const story = this.storyMeta(storyId)
      if (!story) return 'missing'
      const ledger = readLedger(this.storyDir(storyId))
      if (ledger.corrupt.length) return 'unverified'
      if (story.branchOf || story.nativeForkOf) return 'branch'
      if (story.lastTurnId || ledger.events.some(row => row.kind === 'turn')) return 'started'
      return null
    }
    const result = state => ({
      state, editable: state === 'draft' || state === 'bound-empty',
      reason: {
        missing: '故事不存在。', unverified: '账本或原生会话无法完整核验。',
        branch: '分支的继承历史已锁定初始设定。', started: '故事已开始推演，初始设定已锁定。',
        running: '推演仍在进行，请先等待本轮结束。',
        draft: '尚未绑定会话，可以调整初始设定。', 'bound-empty': '已核验原生会话尚未开始，可以调整初始设定。',
      }[state],
    })
    const state = initialState()
    if (state && (!forDeletion || ['unverified', 'missing'].includes(state))) return result(state)
    const bindings = this.listBindings().filter(b => b.storyId === storyId)
    if ((this.bindingFileIssue && this.bindingFileIssue !== 'missing') || this.pendingBindings.has(storyId) || bindings.length > 1) return result('unverified')
    const ids = [...new Set([...bindings.map(b => b.sessionId), ...[...this.formerBindings].filter(([, story]) => story === storyId).map(([id]) => id)])]
    for (const id of ids) {
      try {
        const record = await sessionRecord(this.ctx, id)
        const events = record?.events ?? record?.live?.snapshotEvents()
        if (record?.session?.id !== id || !Array.isArray(events)) return result('unverified')
        if (hasOpenTurn(events) !== null) return result(record.live ? 'running' : 'unverified')
        if (!forDeletion && (record.session.isSeeded || events.some(e => e.type === 'turn/start' || e.type === 'turn/end'))) return result('started')
      } catch {
        return result('unverified')
      }
    }
    return result(initialState() ?? (ids.length ? 'bound-empty' : 'draft'))
  }

  async requireInitialEdit(storyId) {
    const policy = await this.storyEditPolicy(storyId)
    if (!policy.editable) throw new Error(policy.reason)
  }

  async updateInitialCasting(storyId, input) {
    return this.withStoryWrite(storyId, () => this.withBindingWrite(async () => {
      await this.requireInitialEdit(storyId)
      const before = this.storyMeta(storyId)
      const title = typeof input.title === 'string' ? input.title.trim() : ''
      const cardIds = Array.isArray(input.cardIds) ? [...new Set(input.cardIds)] : []
      const viewpointCardId = input.viewpointCardId
      if (!title || title.length > 120) throw new Error('请输入 1 到 120 字符的故事名称')
      if (!cardIds.length || cardIds.length > 20 || cardIds.some(id => !this.storyCards(before).has(id)) || !cardIds.includes(viewpointCardId)) {
        throw new Error('请选择已保存的角色卡及有效的主视角')
      }
      if (before.playerCardId && !cardIds.includes(before.playerCardId)) throw new Error('不能移除已声明为作者控制的角色')
      await this.snapshotStory(storyId)
      await this.requireInitialEdit(storyId)
      this.writeStoryMeta(storyId, { title, cardIds, cardId: cardIds[0], viewpointCardId })
      this.memoryCache.delete(storyId)
      return this.getStory(storyId)
    }))
  }

  async archiveStory(storyId, confirmedTitle) {
    return this.nativeForks.withWrite(() => this.withStoryWrite(storyId, () => this.withBindingWrite(async () => {
      const story = this.storyMeta(storyId)
      if (!story || story.title !== confirmedTitle) throw new Error('故事已更改，请重新核对名称')
      const policy = await this.storyEditPolicy(storyId, true)
      if (['unverified', 'running', 'missing'].includes(policy.state)) throw new Error(policy.reason)
      if (this.autopilot?.inflight?.has(storyId) || this.manualSemanticStories?.has(storyId)) throw new Error('记忆整理正在运行，请稍后再归档。')
      if (this.listStories().some(item => item.branchOf === storyId)) throw new Error('请先归档活跃的子分支，以保留分支的来源。')
      // Keep the on-disk marker readable by previous builds, and retain the binding for send rejection.
      this.writeStoryMeta(storyId, { deletedAt: Date.now() })
      this.archivedStories ??= new Set()
      this.archivedStories.add(storyId)
      return { archived: true, storyId }
    })))
  }

  async restoreArchivedStory(storyId) {
    return this.nativeForks.withWrite(() => this.withStoryWrite(storyId, () => this.withBindingWrite(() => {
      const path = join(this.storyDir(storyId), 'story.json')
      const story = readJson(path, null)
      if (!story?.deletedAt) throw new Error('找不到已归档的故事')
      if (story.purgeStartedAt) throw new Error('永久删除已经开始，请重试完成删除。')
      const parent = story.branchOf ?? story.nativeForkOf
      if (parent) {
        const source = readJson(join(this.storyDir(parent), 'story.json'), null)
        if (source?.deletedAt) throw new Error('请先恢复父故事。')
      }
      const { deletedAt, ...restored } = story
      writeJsonFile(path, { ...restored, updatedAt: Date.now() })
      this.archivedStories?.delete(storyId)
      return { restored: true, storyId }
    })))
  }

  purgeArchivedStory(storyId, confirmedTitle) {
    if (!existsSync(this.storyDir(storyId)) && this.formerBindings instanceof Map && [...this.formerBindings.values()].includes(storyId)) return { purged: true, storyId, already: true }
    // Public entry: always acquire nativeForks -> story -> binding in this order.
    return this.nativeForks.withWrite(() => this.withStoryWrite(storyId, () => this.withBindingWrite(() => this.purgeArchivedStoryLocked(storyId, confirmedTitle))))
  }

  /** Internal entry: caller already holds nativeForks, story and binding write locks. */
  async purgeArchivedStoryLocked(storyId, confirmedTitle) {
    {
      const dir = resolve(this.storyDir(storyId))
      const stories = dirname(dir)
      const checkedDirectory = path => lstatSync(path).isDirectory() && relative(path, realpathSync.native(path)) === ''
      if (!checkedDirectory(stories) || !checkedDirectory(dir)) throw new Error('故事目录路径无法安全核验。')
      const checkFiles = path => {
        for (const entry of readdirSync(path, { withFileTypes: true })) {
          const file = join(path, entry.name)
          if ((!entry.isDirectory() && !entry.isFile()) || relative(file, realpathSync.native(file)) !== '') {
            throw new Error('故事目录包含链接或特殊文件，未能删除。')
          }
          if (entry.isDirectory()) checkFiles(file)
        }
      }
      checkFiles(dir)
      const metaPath = join(dir, 'story.json')
      const story = readJson(metaPath, null)
      if (!story?.deletedAt || story.title !== confirmedTitle) throw new Error('请核对已归档的故事名称。')
      const allStories = this.listStories(true)
      if (allStories.some(row => row.branchOf === storyId)) throw new Error('请先处理这个故事的子分支，包括已归档的分支。')
      if (this.autopilot?.inflight?.has(storyId) || this.manualSemanticStories?.has(storyId)) throw new Error('记忆整理正在运行，请稍后重试。')
      if (this.nativeForks.status().diagnostics.length || (this.bindingFileIssue && this.bindingFileIssue !== 'missing')) {
        throw new Error('会话绑定或分支记录无法核验。')
      }
      const bindings = new Map(this.bindings)
      const pending = new Map(this.pendingBindings)
      const former = new Map(this.formerBindings)
      const retire = (sessionId, id) => {
        if (sessionId === undefined || sessionId === null) return
        if (!safeStoryId(sessionId) || !safeStoryId(id) || (former.has(sessionId) && former.get(sessionId) !== id) ||
            (bindings.has(sessionId) && bindings.get(sessionId).storyId !== id)) {
          throw new Error('会话绑定身份不一致，未能删除。')
        }
        former.set(sessionId, id)
        bindings.delete(sessionId)
      }
      for (const [sessionId, binding] of this.bindings) {
        if (binding.storyId === storyId) retire(sessionId, storyId)
      }
      retire(pending.get(storyId), storyId)
      pending.delete(storyId)
      const forks = this.nativeForks.list().filter(row => row.childStoryId === storyId || row.parentStoryId === storyId)
      for (const fork of forks) {
        if (fork.childStoryId && fork.childStoryId !== storyId && allStories.some(row => row.id === fork.childStoryId)) {
          throw new Error('仍有原生分支依赖此故事。')
        }
        if (fork.childSessionId && fork.status === 'claimed') retire(fork.childSessionId, fork.childStoryId)
      }
      const committed = { ...story, purgeStartedAt: story.purgeStartedAt ?? Date.now() }
      writeJsonFile(metaPath, committed)
      // Persist the retired identity before removing any story content.
      await this.persistBindings(bindings, pending, former)
      await this.nativeForks.removeRecords(forks.map(row => row.intentId))
      // Recheck paths after async binding writes. Keep the marker until the end so failures can be retried.
      if (!checkedDirectory(stories) || !checkedDirectory(dir)) throw new Error('故事目录已经改变。')
      checkFiles(dir)
      for (const file of readdirSync(dir)) {
        if (file !== 'story.json') rmSync(join(dir, file), { recursive: true })
      }
      unlinkSync(metaPath)
      try { rmdirSync(dir) }
      catch (error) { writeJsonFile(metaPath, committed); throw error }
      this.archivedStories?.delete(storyId)
      this.memoryCache.delete(storyId)
      return { purged: true, storyId }
    }
  }

  /**
   * story.json 只承载索引信息（ledgerSeq / lastTurnId）。写失败不影响已经入账的事实，
   * 所以这里不抛错、只返回警告：一轮已经成立的正文不该因为索引写不进去而变成接口错误。
   */
  touchStoryMeta(storyId, patch) {
    try {
      this.writeStoryMeta(storyId, patch)
      return null
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.ctx.logger?.warn?.('roleplay-lab: story.json 索引写入失败（事实已入账）: %s', message)
      return `story.json 索引未更新：${message}`
    }
  }

  storyMaterials(story) {
    if (!story?.openingHash) return null
    const raw = readFileSync(join(this.storyDir(story.id), OPENING_FILE), 'utf8')
    if (sha256(raw) !== story.openingHash) throw new Error('故事引用快照的 SHA-256 不符。')
    return JSON.parse(raw)
  }

  storyCards(story, materials) {
    if (!story?.openingHash) {
      // B2-023：历史开局资料缺失时，装配范围必须限制在该故事自己的角色身份上，
      // 不能把全量授权卡池当成“代替开局资料”注入（否则分支会看到不属于自己的卡片）。
      const merged = new Map()
      const scopedIds = Array.isArray(story?.cardIds) ? story.cardIds : []
      if (scopedIds.length > 0) {
        for (const id of scopedIds) {
          const card = this.cards.get(id)
          if (card) merged.set(id, card)
        }
      } else {
        for (const card of this.cards.values()) merged.set(card.id, card)
      }
      for (const card of readDynamicCards(this.dataDir, story.id)) merged.set(card.id, parseCard(card.id, card.raw))
      return merged
    }
    this.openingCardsByStory ??= new WeakMap()
    if (!materials && this.openingCardsByStory.has(story)) return this.openingCardsByStory.get(story)
    materials ??= this.storyMaterials(story)
    const cards = new Map(materials.files.filter(file => file.kind === 'character').map(file => {
      const id = materialCardId(file.sha256)
      const card = parseCard(id, file.normalizedText)
      if (card.name === id) card.name = file.name.replace(/\.[^.]+$/u, '')
      return [id, card]
    }))
    for (const card of readDynamicCards(this.dataDir, story.id)) cards.set(card.id, parseCard(card.id, card.raw))
    this.openingCardsByStory.set(story, cards)
    return cards
  }

  openingView(story) {
    const materials = this.storyMaterials(story)
    if (!materials) return null
    return {
      continuation: materials.continuation,
      settings: materials.settings,
      files: materials.files.map(({ name, kind, source, sha256, role }) => ({ name, kind, source, sha256, role })),
      cards: [...this.storyCards(story, materials).values()].map(({ id, name }) => ({ id, name })),
    }
  }

  /** 在场角色（按注入顺序，视角卡在前）。 */
  castOf(story) {
    const cardIds = Array.isArray(story.cardIds) && story.cardIds.length > 0
      ? story.cardIds
      : (story.cardId ? [story.cardId] : [])
    return story.viewpointCardId && cardIds.includes(story.viewpointCardId)
      ? [story.viewpointCardId, ...cardIds.filter(id => id !== story.viewpointCardId)]
      : cardIds
  }

  /** 一轮正文结束：只写机械可确定的字段。 */
  recordTurn(storyId, input = {}) {
    const story = this.storyMeta(storyId)
    if (!story) throw new Error('故事不存在')
    const turnSeq = Number(input.turnSeq)
    if (!Number.isFinite(turnSeq) || turnSeq <= 0) throw new Error('缺少有效的 turnSeq')
    if (typeof input.assistantText !== 'string' || input.assistantText.trim() === '') {
      throw new Error('本轮没有正文，不入账')
    }
    // M11-1：结构化的非完整结束原因一律拒收。客户端已经拦过一层，这里是数据边界的
    // 第二道闸——只有"明确完成"的轮次才允许成为故事事实。未知 kind 放行以保持向前兼容。
    const terminal = typeof input.terminal === 'string' ? input.terminal : ''
    if (terminal === 'error' || terminal === 'aborted' || terminal === 'max-tokens') {
      throw new Error(`本轮结束原因为 ${terminal}，没有完整叙事，不入账`)
    }
    const dir = this.storyDir(storyId)
    const scene = readJson(join(dir, 'scene.json'), { ...DEFAULT_SCENE })
    const request = this.communicationRequests?.get(String(input.sessionId))
    const native = this.evidenceSessions?.get(String(input.sessionId))?.deref()
    const communication = bindCommunication({request:request?.storyId===storyId?request:null,events:native?.snapshotEvents()??[],input,recording:{scene,aliases:story.authorControl?.aliases??[],sceneVersion:story.sceneVersion,stateVersion:story.stateVersion,ledgerSeq:readLedger(dir).lastSeq,cards:this.castOf(story).map(id=>({id,name:this.storyCards(story).get(id)?.name,sha256:this.storyCards(story).get(id)?.sha256}))}})
    const bound = ['bound','review'].includes(communication.status) && communication.request
    const event = buildTurnEvent({
      storyId,
      sessionId: input.sessionId,
      turnSeq,
      messageSeq: input.messageSeq,
      assistantText: input.assistantText,
      authorText: input.authorText,
      scene: bound ? communication.request.scene : scene,
      actors: this.castOf(story),
      stateVersion: bound ? communication.request.stateVersion : story.stateVersion ?? 1,
      sceneVersion: bound ? communication.request.sceneVersion : story.sceneVersion ?? 1,
      // M9：只记录本轮装配所用世界资料版本，供旧时间条件在作者 PUT 后安全重置；
      // 不从正文提取日期，也不改变 scene/state 的证据口径。
      worldVersion: this.worldVersionOf(storyId),
    })
    event.evidence.communication = communication
    // M6-I-2：生成后审计只写证据/警告，不改正文、不替作者确认事实、不额外调用模型。
    // 审计失败时宁可不写，也不写入无法说明来源的半截结果。
    try {
      const auditScene = bound ? communication.request.scene : scene
      event.evidence.speakerAudit = speakerAuditEvidence({
        text: input.assistantText,
        knowledge: this.knowledgeView(storyId),
        cast: this.castOf(story).map(id => ({ id, name: this.storyCards(story).get(id)?.name ?? id })),
        present: auditScene?.present ?? [],
        aliases: story.authorControl?.aliases ?? [],
        playerCardId: story.playerCardId ?? null,
      })
    } catch (error) {
      this.ctx.logger?.warn?.('roleplay-lab: 说话人审计失败（本轮仍入账，不写入审计）: %s', error instanceof Error ? error.message : error)
    }
    const { entry, deduped } = appendEvent(dir, event)
    // 账本已写入即事实成立；story.json 只是索引，写不进去也不该让这一轮变成失败。
    // 入账成功才进入待处理窗口；去重命中的旧轮次不重复计数。
    if (!deduped) {
      try { this.autopilot?.noteTurn(storyId, entry) } catch (error) {
        this.ctx.logger?.warn?.('roleplay-lab: 自动调度登记失败（事实已入账）: %s', error instanceof Error ? error.message : error)
      }
    }
    const warning = deduped
      ? null
      : this.touchStoryMeta(storyId, {
          ledgerSeq: entry.seq,
          lastTurnId: entry.turnId,
          // 分支首轮落账后，宿主会话已持有这一轮；不再需要放宽记忆排除。
          ...(story.branchOf ? { branchPrimer: false } : {}),
        })
    return { entry, deduped, warning }
  }

  /** 作者直接录入事实：这是除"正文即事实"之外唯一能写账本的入口。 */
  appendAuthorEvent(storyId, input = {}) {
    const story = this.storyMeta(storyId)
    if (!story) throw new Error('故事不存在')
    const facts = Array.isArray(input.facts) ? input.facts : []
    const effects = Array.isArray(input.knowledgeEffects) ? input.knowledgeEffects : []
    // 作者条目可以是结构化事实，也可以是一条自由文本事实（摘要即内容）。
    if (typeof input.summary !== 'string' || input.summary.trim() === '') throw new Error('作者事实需要一条摘要')
    const dir = this.storyDir(storyId)
    const scene = readJson(join(dir, 'scene.json'), { ...DEFAULT_SCENE })
    const { entry, deduped } = appendEvent(dir, {
      storyId,
      kind: input.kind === 'note' ? 'author' : String(input.kind ?? 'author'),
      authority: 'author',
      derivation: 'author-edit',
      summary: input.summary,
      storyTime: input.storyTime ?? scene.time ?? '',
      location: input.location ?? scene.location ?? '',
      actors: Array.isArray(input.actors) ? input.actors : this.castOf(story),
      facts,
      knowledgeEffects: effects,
      secretFrom: Array.isArray(input.secretFrom) ? input.secretFrom : [],
      evidence: { quote: typeof input.quote === 'string' ? input.quote.slice(0, 2000) : '' },
    })
    const warning = deduped ? null : this.touchStoryMeta(storyId, { ledgerSeq: entry.seq })
    if (!deduped) {
      try {
        this.rebuildStoryKnowledge(storyId)
      } catch (error) {
        this.ctx.logger?.warn?.('roleplay-lab: 认知重建失败（事实已入账）: %s', error instanceof Error ? error.message : error)
      }
    }
    return { entry, deduped, warning }
  }

  /** 撤回一条事实（只追加，不改历史）。 */
  retractFact(storyId, eventId, input = {}) {
    if (!this.storyMeta(storyId)) throw new Error('故事不存在')
    const { entry } = retractEvent(this.storyDir(storyId), String(eventId ?? ''), { reason: String(input.reason ?? '') })
    this.rebuildStoryKnowledge(storyId)
    return { entry }
  }

  ledgerView(storyId, { limit = 40 } = {}) {
    if (!this.storyMeta(storyId)) throw new Error('故事不存在')
    const dir = this.storyDir(storyId)
    const { events, corrupt, lastSeq } = readLedger(dir)
    const newestFirst = [...events].reverse()
    return {
      lastSeq,
      total: events.length,
      corrupt,
      events: newestFirst.slice(0, Math.max(1, Math.min(200, Number(limit) || 40))),
    }
  }

  /** 候选生成入口：目前由作者/工作台手工提出；模型提取在下一里程碑接入。 */
  createProposal(storyId, input = {}) {
    const story = this.storyMeta(storyId)
    if (!story) throw new Error('故事不存在')
    return appendProposal(this.storyDir(storyId), {
      ...input,
      storyId,
      baseStateVersion: story.stateVersion ?? 1,
    })
  }

  /**
   * 裁决候选。采纳顺序：状态落盘 → 事实入库 → 记录裁决。
   * 任一步失败都不会让"候选"变成事实；重复采纳按 sourceProposal 幂等。
   */
  async resolveProposal(storyId, proposalId, input = {}) {
    return this.withStoryWrite(storyId, () => this.writeProposalDecision(storyId, proposalId, input))
  }

  async writeProposalDecision(storyId, proposalId, input = {}) {
    const decision = input.decision === 'accept' ? 'accept' : (input.decision === 'reject' ? 'reject' : null)
    if (!decision) throw new Error('需要 decision = accept | reject')
    const bundle = this.getStory(storyId)
    if (!bundle) throw new Error('故事不存在')
    const dir = this.storyDir(storyId)
    const { proposals } = listProposals(dir)
    const proposal = proposals.find(item => item.id === proposalId)
    if (!proposal) throw new Error(`候选不存在：${proposalId}`)
    if (proposal.status !== 'pending') throw new Error(`候选已处理：${proposal.status}`)

    const pending = bundle.story.pendingProposalAcceptance
    if (pending && pending.proposalId !== proposalId && proposals.some(item => item.id === pending.proposalId && item.status === 'pending')) {
      throw new Error('另一个采纳操作尚未完成，请先重试该候选')
    }
    const already = readLedger(dir).events.find(event => event.kind === 'author' && event.sourceProposal === proposalId)
    if (decision === 'reject') {
      if (already || pending?.proposalId === proposalId) throw new Error('候选采纳已开始写入，请重试采纳以完成裁决')
      decideProposal(dir, proposalId, { decision, note: String(input.note ?? '') })
      return { ...this.factsView(storyId), resolved: proposalId, decision }
    }

    const changes = pending?.proposalId === proposalId ? pending.changes
      : Array.isArray(input.changes) && input.changes.length > 0 ? input.changes : proposal.changes
    changes.forEach(validateChange)
    // applyStateChanges 是幂等的：崩溃重试不会重复追加同一行。
    const nextState = applyStateChanges(bundle.state.raw, changes)
    let story = bundle.story
    if (!already) {
      if (nextState !== bundle.state.raw) {
        if (pending?.proposalId !== proposalId) this.writeStoryMeta(storyId, { pendingProposalAcceptance: { proposalId, changes } })
        try {
          const updated = await this.writeState(storyId, nextState)
          story = updated.story
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          throw new Error(`状态写入未完成（候选仍待确认；状态文本可能已落盘，重试是幂等的）：${message}`)
        }
      }
      try {
        appendEvent(dir, {
          ...buildConfirmedEvent(proposal, {
            changes,
            stateVersion: story.stateVersion ?? 1,
            sceneVersion: story.sceneVersion ?? 1,
            scene: bundle.scene,
          }),
          storyId,
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        throw new Error(
          `状态已写入（v${story.stateVersion ?? 1}），但账本确认未完成：重试会补记同一事实，且不会重复应用状态。原因：${message}`,
        )
      }
      this.touchStoryMeta(storyId, { ledgerSeq: readLedger(dir).lastSeq })
    }
    decideProposal(dir, proposalId, { decision, note: String(input.note ?? ''), editedChanges: changes })
    if (this.storyMeta(storyId)?.pendingProposalAcceptance?.proposalId === proposalId) {
      this.touchStoryMeta(storyId, { pendingProposalAcceptance: null })
    }
    this.rebuildStoryKnowledge(storyId)
    return { ...this.factsView(storyId), resolved: proposalId, decision, alreadyConfirmed: Boolean(already) }
  }

  knowledgeView(storyId, assembly = null) {
    if (assembly?.knowledge) return assembly.knowledge
    if (!this.storyMeta(storyId)) throw new Error('故事不存在')
    const dir = this.storyDir(storyId)
    let payload = readKnowledge(dir)
    const passes = assembly ? (assembly.passes ??= readPasses(dir)) : readPasses(dir)
    // 只迁移可丢弃的派生文件，不修改旧账本；分支也不能继续沿用父故事的视图标识。
    // 语义批次不改变 ledgerSeq，所以派生的新鲜度还要单独比对批次日志。
    if (payload?.derivationVersion !== KNOWLEDGE_DERIVATION_VERSION || payload?.storyId !== storyId || payload?.rebuiltFrom?.ledgerSeq !== (assembly?.ledger ?? readLedger(dir)).lastSeq || (payload?.rebuiltFrom?.semanticRevision ?? null) !== (passes.at(-1)?.seal ?? null)) {
      payload = this.rebuildStoryKnowledge(storyId)
    }
    if (assembly) assembly.knowledge = payload
    return payload
  }

  /** 低频语义整理的运行入口。这里不决定"有没有重要事件"，只执行已经写明的到期规则。 */
  semanticConfigFor(story) {
    return semanticConfig({
      // 只作审计：实际请求的模型/推理档由 defaultSemanticCall 决定，
      // 中转若不回显这些字段，批次记录里也不假装服务端确认过。
      requestedModel: process.env.SEKAI_SEMANTIC_MODEL ?? DEFAULT_MODEL,
      reasoningEffort: process.env.SEKAI_SEMANTIC_REASONING ?? null,
      ...(this.semanticSettings ?? {}),
      ...(story?.semantic ?? {}),
    })
  }

  nativeEventsForStory(storyId) {
    try {
      const sessionId = this.sessionForStory?.(storyId)
      if (!sessionId) return []
      return this.evidenceSessions?.get(String(sessionId))?.deref()?.snapshotEvents() ?? []
    } catch {
      return []
    }
  }

  stopSemanticWork() {
    if (this.semanticShutdown.signal.aborted) return
    this.semanticShutdown.abort()
    this.autopilot?.stop()
  }

  defaultSemanticCall({ system, user, maxTokens, signal }, config) {
    const apiKey = process.env.SEKAI_SEMANTIC_KEY ?? ''
    // 原生验证时指向本机回环（127.0.0.1），Key 由回环进程持有，不进入宿主进程。
    const endpoint = config.endpoint ?? process.env.SEKAI_SEMANTIC_ENDPOINT ?? DEFAULT_ENDPOINT
    const model = config.model ?? process.env.SEKAI_SEMANTIC_MODEL ?? DEFAULT_MODEL
    const effort = config.reasoningEffort ?? process.env.SEKAI_SEMANTIC_REASONING ?? null
    const extra = effort ? { reasoning_effort: effort } : {}
    return callChat({
      endpoint,
      apiKey,
      model,
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      maxTokens,
      extra,
      signal,
      timeoutMs: Number(process.env.SEKAI_SEMANTIC_TIMEOUT_MS ?? 240000),
    })
  }

  async semanticPass(storyId, input) {
    this.manualSemanticStories ??= new Map()
    const running = this.manualSemanticStories
    running.set(storyId, (running.get(storyId) ?? 0) + 1)
    try {
      return await this.runManualSemanticPass(storyId, input)
    } finally {
      if (running.get(storyId) === 1) running.delete(storyId)
      else running.set(storyId, running.get(storyId) - 1)
    }
  }

  async runManualSemanticPass(storyId, { query = '', trigger = null, config: override = null } = {}) {
    const signal = this.semanticShutdown.signal
    signal.throwIfAborted()
    const story = this.storyMeta(storyId)
    if (!story) throw new Error('故事不存在')
    const dir = this.storyDir(storyId)
    const { events } = readLedger(dir)
    const passes = readPasses(dir)
    const cast = this.castOf(story).map(id => ({ id, name: this.storyCards(story).get(id)?.name ?? id }))
    const knowledge = this.knowledgeView(storyId)
    const config = semanticConfig({ ...this.semanticConfigFor(story), ...(override ?? {}) })
    const invoke = this.semanticCall ?? (request => this.defaultSemanticCall(request, config))
    const call = async request => {
      await this.assertBranchable(storyId)
      signal.throwIfAborted()
      this.requireStoryRules(storyId)
      return invoke(request)
    }
    const result = await runSemanticPass({
      storyDir: dir,
      storyId,
      events,
      passes,
      cast,
      aliases: story.authorControl?.aliases ?? [],
      facts: knowledge?.facts ?? [],
      query,
      nativeEvents: this.nativeEventsForStory(storyId),
      call,
      config,
      triggerKind: trigger,
      signal,
    })
    signal.throwIfAborted()
    if (result.status === 'ran') this.rebuildStoryKnowledge(storyId)
    return result
  }

  semanticView(storyId) {
    const story = this.storyMeta(storyId)
    if (!story) throw new Error('故事不存在')
    const passes = readPasses(this.storyDir(storyId))
    const payload = this.knowledgeView(storyId)
    return {
      config: this.semanticConfigFor(story),
      counts: {
        passes: passes.length,
        ran: passes.filter(pass => pass.status === 'ran').length,
        failed: passes.filter(pass => pass.status === 'failed').length,
        accepted: passes.reduce((sum, pass) => sum + (pass.counts?.accepted ?? 0), 0),
        rejected: passes.reduce((sum, pass) => sum + (pass.counts?.rejected ?? 0), 0),
      },
      pending: payload?.pendingSemantic ?? null,
      coveredSeq: passes.filter(pass => pass.status === 'ran').reduce((max, pass) => Math.max(max, pass.window?.toSeq ?? 0), 0),
      passes: passes.map(pass => ({
        batchId: pass.batchId, status: pass.status, trigger: pass.trigger, window: pass.window,
        counts: pass.counts, usage: pass.usage, finish: pass.finish, error: pass.error ?? null,
        durationMs: pass.timing?.durationMs ?? null,
      })),
      file: PASS_FILE,
    }
  }

  // ── 自动调度（Phase 5）────────────────────────────────────────────────────
  //
  // 调度只读账本 + append-only 批次日志，任务状态另存 semantic-queue.json。
  // 这里的方法都是"给调度器用的小适配"，不引入第二套事实或第二套认知视图。

  /** 故事级语义默认值（周期、空闲宽限都可单独配置）。 */
  semanticDefaultsFor(storyId) {
    const story = this.storyMeta(storyId)
    return this.semanticConfigFor(story)
  }

  autopilotHost() {
    return {
      listStoryIds: () => this.listStories().map(story => story.id),
      storyDir: id => this.storyDir(id),
      readLedger,
      cast: id => {
        const story = this.storyMeta(id)
        return story ? this.castOf(story).map(cardId => ({ id: cardId, name: this.storyCards(story).get(cardId)?.name ?? cardId })) : []
      },
      knowledgeFacts: id => readKnowledge(this.storyDir(id))?.facts ?? [],
      semanticDefaults: id => this.semanticDefaultsFor(id),
      idleGraceMs: id => {
        const value = this.storyMeta(id)?.semantic?.idleGraceMs
        return Number.isFinite(value) ? Number(value) : undefined
      },
      // M1：故事级可覆盖弹性上界与年龄阈值；返回 undefined 时由全局配置兜底。
      maxRounds: id => {
        const value = this.storyMeta(id)?.semantic?.maxRounds
        return Number.isFinite(value) ? Number(value) : undefined
      },
      batchAgeMs: id => {
        const value = this.storyMeta(id)?.semantic?.batchAgeMs
        return Number.isFinite(value) ? Number(value) : undefined
      },
      storyForSession: sessionId => this.getBinding(String(sessionId))?.storyId ?? null,
      runPass: args => this.runScheduledPass(args),
      rebuildKnowledge: id => this.rebuildStoryKnowledge(id),
    }
  }

  /** 后台批次入口：冻结窗口由调度器给，这里只补上下文并调用同一条 runner。 */
  async runScheduledPass({ storyId, storyDir, windowEvents, triggerKind, triggerDetail, revalidate, signal = this.semanticShutdown.signal }) {
    signal.throwIfAborted()
    const story = this.storyMeta(storyId)
    if (!story) throw new Error('故事不存在')
    const { events } = readLedger(storyDir)
    const passes = readPasses(storyDir)
    const cast = this.castOf(story).map(id => ({ id, name: this.storyCards(story).get(id)?.name ?? id }))
    const knowledge = readKnowledge(storyDir)
    const config = this.semanticConfigFor(story)
    const invoke = this.semanticCall ?? (request => this.defaultSemanticCall(request, config))
    const call = async request => {
      await this.assertBranchable(storyId)
      signal.throwIfAborted()
      this.requireStoryRules(storyId)
      return invoke(request)
    }
    return runSemanticPass({
      storyDir,
      storyId,
      events,
      passes,
      cast,
      aliases: story.authorControl?.aliases ?? [],
      facts: knowledge?.facts ?? [],
      nativeEvents: this.nativeEventsForStory(storyId),
      call,
      config,
      triggerKind,
      triggerDetail,
      windowEvents,
      revalidate,
      signal,
    })
  }

  /**
   * 从宿主会话事件自动入账一轮。
   *
   * 入账条件沿用 recordTurn 的全部硬边界：必须有本轮实际请求的 witness、
   * assistant 消息属于本轮、turn/end 是 completed。缺一样就跳过，不猜、不补。
   *
   * M6-F：作者文本不再取「turn/start 之前最后一条非插件 context 的用户消息」。
   * 真实宿主把作者 user/message 排在 turn/start 之后，旧规则必然取空或误取
   * runtime-context 快照。改由 authorTextForTurn() 按宿主原生来源 +
   * 当前 turn 窗口 + 可见 surface + 唯一性解析；证据不足时留空并 fail-closed，
   * 正文入账、认知派生与去重逻辑完全不变。
   */
  recordTurnFromSession(session, endEvent) {
    const terminal = endEvent?.data?.reason?.kind
    if (endEvent?.type !== 'turn/end' || terminal !== 'completed') return { skipped: 'incomplete-turn' }
    const sessionId = String(session?.id ?? '')
    const storyId = sessionId === '' ? null : (this.getBinding(sessionId)?.storyId ?? null)
    if (!storyId) return { skipped: 'unbound-session' }
    const turn = endEvent?.data?.turn
    const turnSeq = endEvent.seq
    if (!Number.isSafeInteger(turn) || !Number.isSafeInteger(turnSeq)) return { skipped: 'invalid-turn' }
    let native
    try {
      if (this.ctx.get('sessions')?.get(sessionId) !== session) return { skipped: 'unverified-host-session' }
      native = readHostSessionEvidence(this.ctx, sessionId)
      if (!isHostEvidenceVerified(native)) return { skipped: 'unverified-host-session' }
    } catch {
      return { skipped: 'unverified-host-session' }
    }
    const events = native.events
    if (currentPresetOf({ session: session.header }, events) !== this.presetId ||
        this.listBindings().some(other => other.storyId === storyId && other.sessionId !== sessionId)) {
      return { skipped: 'not-unique-story-session' }
    }
    const end = events.find(event => event.seq === turnSeq)
    if (end?.type !== 'turn/end' || end.data.turn !== turn || end.data.reason?.kind !== 'completed') {
      return { skipped: 'unverified-turn-end' }
    }
    const start = events.findLast(event => event.type === 'turn/start' && event.seq < turnSeq)
    if (start?.data?.turn !== turn) return { skipped: 'no-matching-turn-start' }
    const step = events.findLast(event => event.type === 'step/start' && start.seq < event.seq && event.seq < turnSeq)
    const assistant = events.findLast(event => event.type === 'assistant/message' &&
      start.seq < event.seq && event.seq < turnSeq && event.data?.turn === turn)
    if (step?.data?.turn !== turn || !assistant || assistant.seq <= step.seq ||
        assistant.data.step !== step.data.step || assistant.data.interrupted ||
        ![...(session.surface?.nodes ?? [])].includes(assistant.seq)) return { skipped: 'no-final-assistant-message' }
    const text = messageText(assistant.data?.message)
    if (!text.trim()) return { skipped: 'no-final-assistant-text' }
    const witness = this.turnRequestWitnesses.get(session)
    const source = assistant.data.message?.source
    if (!witness || witness.binding !== this.getBinding(sessionId) || witness.startSeq !== start.seq ||
        witness.stepSeq !== step.seq || witness.requestSeq >= assistant.seq ||
        source?.provider !== witness.provider || source?.model !== witness.model) return { skipped: 'no-request-witness' }
    const authorText = this.authorTextForTurn({ session, sessionId, storyId, start, assistant, turn })
    return this.recordTurn(storyId, {
      sessionId,
      turnSeq,
      messageSeq: Number(assistant.seq),
      assistantText: text,
      authorText,
      terminal,
    })
  }

  /**
   * M6-F：只解析本轮作者文本，不建立第二套作者身份系统。
   *
   * 证据链：readHostSessionEvidence()（DSH 双注册表 + session 身份核对 + 品牌化）
   * → 与回调 session 快照做结构指纹核对（消息顺序来自宿主）
   * → session.surface.nodes（可见 surface）
   * → resolveAuthorInput()（原生来源白名单 + 本轮窗口 + 唯一性）。
   * 任一步失败都返回空串；空 authorText 经 buildTurnEvent 生成 authorChars=0，
   * 其后 authorInputTrustFor 的全文长度/前缀/hash 核验自然不授予作者行动权威。
   */
  authorTextForTurn({ session, sessionId, storyId, start, assistant, turn }) {
    const diagnostic = { sessionId, turn, startSeq: start?.seq ?? null, assistantSeq: assistant?.seq ?? null }
    // 复用既有审计通道（调用点也用 appendQueueLog 记 auto-recorded），不新增结构。
    const log = (tag, detail = {}) => {
      const line = { at: new Date().toISOString(), kind: 'author-binding', tag, storyId, ...diagnostic, ...detail }
      try { appendQueueLog(this.storyDir(storyId), line) } catch {}
      try { this.ctx.logger?.info?.('roleplay-lab: author-binding %s', JSON.stringify(line)) } catch {}
    }
    try {
      const native = readHostSessionEvidence(this.ctx, sessionId)
      if (!isHostEvidenceVerified(native)) return (log('unverified-host-evidence'), '')
      const local = session?.snapshotEvents?.() ?? []
      if (snapshotFingerprint(local) !== native.fingerprint) return (log('snapshot-mismatch'), '')
      const nodes = session?.surface?.nodes
      const visibleSeqs = nodes && typeof nodes[Symbol.iterator] === 'function' ? [...nodes] : null
      const resolved = resolveAuthorInput({
        events: native.events, sessionId, turn,
        startSeq: start?.seq ?? null,
        assistantSeq: assistant?.seq ?? null,
        visibleSeqs,
      })
      log(resolved.ok ? 'resolved' : 'fail-closed', {
        version: resolved.version, ok: resolved.ok, authorSeq: resolved.authorSeq,
        chars: resolved.authorText.length, reason: resolved.reason,
        candidates: resolved.candidates,
      })
      return resolved.ok ? resolved.authorText : ''
    } catch (error) {
      log('fail-closed', { ok: false, error: String(error?.message ?? error) })
      return ''
    }
  }

  rebuildStoryKnowledge(storyId) {
    const story = this.storyMeta(storyId)
    if (!story) throw new Error('故事不存在')
    let nativeEvents = []
    try { nativeEvents = readHostSessionEvidence(this.ctx, this.sessionForStory(storyId)).events } catch {
      // No verified body: long excerpts remain unavailable; never substitute text.
    }
    return rebuildKnowledge(this.storyDir(storyId), { cards: this.castOf(story), nativeEvents })
  }

  /** 工作台用的聚合视图：账本 + 候选 + 认知。 */
  factsView(storyId, { limit = 40 } = {}) {
    const ledger = this.ledgerView(storyId, { limit })
    const { proposals, corrupt } = listProposals(this.storyDir(storyId))
    const payload = this.knowledgeView(storyId)
    const sessionId = this.sessionForStory(storyId)
    const cognitionChars = this.cognitionTextForStory(storyId).length
    const memoryBudget = Math.max(0, Math.min(MEMORY_BUDGET_CHARS, COGNITION_MEMORY_BUDGET_CHARS - cognitionChars - (cognitionChars ? 2 : 0)))
    let memory = null
    try {
      memory = this.memoryView(storyId, { sessionId, budgetChars: memoryBudget })
    } catch {
      // 记忆检索失败时工作台仍可查看账本/认知；下一轮注入也会降级为空帧。
    }
    let inspector = null
    try {
      inspector = this.inspectStory(storyId, { sessionId })
    } catch {
      inspector = null
    }
    let authorityAudit = null
    try {
      authorityAudit = this.authorityAudit(storyId, { limit: 20 })
    } catch {
      authorityAudit = null
    }
    return {
      inspector,
      authorityAudit,
      ledger,
      proposals: proposals.filter(item => item.status === 'pending'),
      resolvedProposals: proposals.filter(item => item.status !== 'pending').slice(-10),
      corrupt,
      knowledge: payload,
      memory,
      memoryBudget,
      cognitionChars,
      stats: ledgerStats(this.storyDir(storyId)),
    }
  }

  // ── 长期记忆检索（M7-B） ──────────────────────────────────────────────────
  //
  // 索引只收已生效的事件与认知命题；候选永不入索引。
  // 检索用"最近两轮的作者输入 + 正文摘要"作查询，服务端可复现，便于工作台核对。

  /** 文档与索引按账本/认知/卡集缓存，避免每轮重建。 */
  memoryDocsFor(storyId, assembly = null) {
    const story = this.storyMeta(storyId)
    if (!story) throw new Error('故事不存在')
    const dir = this.storyDir(storyId)
    const ledger = assembly?.ledger ?? readLedger(dir)
    const knowledge = this.knowledgeView(storyId, assembly)
    const cast = this.castOf(story).map(id => ({ id, name: this.storyCards(story).get(id)?.name ?? id }))
    const sessionId = this.sessionForStory(storyId)
    let authorInputTrust = new Map()
    try {
      const native = readHostSessionEvidence(this.ctx, sessionId)
      const nativeSession = this.evidenceSessions?.get(String(sessionId))?.deref()
      authorInputTrust = authorInputTrustFor({
        events: ledger.events,
        nativeEvents: native.events,
        sessionId,
        visibleSeqs: nativeSession?.surface?.nodes ? [...nativeSession.surface.nodes] : null,
      })
    } catch {
      // 无宿主证据时保持空信任集：行动仍是正文记录，不升级为作者行动。
    }
    const playerCardId = story.playerCardId ?? null
    const key = sha256(JSON.stringify({ events: ledger.events, knowledge: { ...knowledge, rebuiltFrom: undefined }, cast, authorControl: story.authorControl, playerCardId, trustedAuthorInputs: [...authorInputTrust.keys()].sort(), derivation: KNOWLEDGE_DERIVATION_VERSION, selection: MEMORY_SELECTION_VERSION }))
    const cached = this.memoryCache.get(storyId)
    if (cached && cached.key === key) {
      this.memoryCache.delete(storyId)
      this.memoryCache.set(storyId, cached)
      return cached
    }
    const authorAliases = story && story.authorControl && Array.isArray(story.authorControl.aliases)
      ? story.authorControl.aliases.map(String).filter(alias => alias.trim() !== '')
      : []
    const built = buildMemoryIndex({ events: assembly?.active ?? activeEvents(ledger.events), knowledge, cast, authorAliases, playerCardId, authorInputTrust })
    const entry = { key, docs: built.docs, quarantined: built.quarantined, index: new MemoryIndex(built.docs), cast }
    this.memoryCache.delete(storyId)
    this.memoryCache.set(storyId, entry)
    if (this.memoryCache.size > MEMORY_CACHE_MAX_STORIES) {
      this.memoryCache.delete(this.memoryCache.keys().next().value)
    }
    return entry
  }

  memoryQueryFor(events) {
    const turns = events.filter(event => event.kind === 'turn').slice(-2)
    return turns
      .map(event => [event.authorScope, event.summary].filter(part => typeof part === 'string' && part.trim() !== '').join('\n'))
      .join('\n')
      .trim()
  }

  /** 工作台提交当前作者输入作为本轮检索词；只保存在内存中，五分钟自动过期。 */
  setMemoryQuery(sessionId, query) {
    const id = String(sessionId ?? '')
    if (id === '') throw new Error('缺少会话 id')
    if (!this.getBinding(id)) throw new Error('会话未绑定故事：不接受记忆查询词')
    const text = typeof query === 'string' ? query.trim().slice(0, 2000) : ''
    if (text === '') {
      this.memoryQueries.delete(id)
      return { sessionId: id, cleared: true }
    }
    this.memoryQueries.set(id, { query: text, at: Date.now() })
    return { sessionId: id, cleared: false, chars: text.length }
  }

  memoryQueryForSession(sessionId) {
    const id = String(sessionId ?? '')
    const pending = this.memoryQueries.get(id)
    if (!pending) return ''
    if (Date.now() - pending.at > 5 * 60 * 1000) {
      this.memoryQueries.delete(id)
      return ''
    }
    return pending.query
  }

  /**
   * 检索视图：查询、命中、被排除项及原因。工作台用它核对"本轮到底注入/排除了什么"。
   */
  memoryView(storyId, { query, sessionId, budgetChars = MEMORY_BUDGET_CHARS, includeRecent = false, excludeCognition = true, cognitionView, worldLines = [] } = {}, assembly = null) {
    const story = this.storyMeta(storyId)
    if (!story) throw new Error('故事不存在')
    const { events } = assembly?.ledger ?? readLedger(this.storyDir(storyId))
    const active = activeEvents(events)
    if (assembly) assembly.active = active
    const cached = this.memoryDocsFor(storyId, assembly)
    const supplied = typeof query === 'string' ? query.trim() : ''
    const sessionQuery = supplied === '' && sessionId ? this.memoryQueryForSession(sessionId) : ''
    const q = supplied || sessionQuery || this.memoryQueryFor(active)
    const cognition = excludeCognition ? (cognitionView ?? this.cognitionViewForStory(storyId)) : buildCognitionView(null)
    budgetChars = Math.floor(Math.max(0, Math.min(MEMORY_BUDGET_CHARS, Number(budgetChars) || 0, COGNITION_MEMORY_BUDGET_CHARS - cognition.chars - (cognition.chars ? 2 : 0))))
    // 状态源已独立注入；与其完全重复的历史片段不再塞进记忆帧。
    const stateLines = readFileSync(join(this.storyDir(storyId), 'state.md'), 'utf8')
      .split(/\r?\n/u)
      .map(text => text.trim())
      .filter(text => text.length >= 12)
      .map(text => ({ text, reason: 'duplicate-state' }))
    // M9：世界常识段也已独立注入；与它重复的历史片段同样不进记忆帧。
    // 方向是单向的：world 不读 memory，因此不会形成循环。
    const excludeTexts = [...stateLines, ...(Array.isArray(worldLines) ? worldLines : [])]
    // 最近两轮已作为会话历史的一部分，无需重复；但新分支没有宿主历史，首次必须补齐。
    const branchPrimer = Boolean(story && story.branchOf && story.branchPrimer !== false)
    const recentTurnIds = branchPrimer || includeRecent
      ? []
      : active.filter(event => event.kind === 'turn').slice(-2).map(event => event.id)
    // M6-C：共享帧的秘密可见性上下文。scene.present 是在场人物，viewpointCardId 是
    // 叙事视角（不是玩家控制权）。readJson 出错会回退，这里显式以 null 作回退值：
    // scene 缺失/损坏时 resolveMemoryAudience 判 scene-unavailable 并 fail-closed，
    // 不会凭空声称所有角色知情。
    const scene = readJson(join(this.storyDir(storyId), 'scene.json'), null)
    const visibility = memoryVisibilityContext({ story, scene, cast: cached.cast ?? [] })
    const result = selectMemory(cached.index, q, {
      excludeTexts, excludeIds: recentTurnIds, budgetChars,
      displayedFactIds: cognition.deduplicableFactIds, displayedBeliefKeys: cognition.displayedBeliefKeys,displayedPerceptionKeys:cognition.displayedPerceptionKeys,
      visibility,
    })
    return {
      query: q,
      indexSize: cached.docs.length,
      memoryVisibility: visibility.audience,
      quarantined: cached.quarantined ?? [],
      recentTurnIds,
      budgetChars,
      limit: MEMORY_LIMIT,
      ...result,
      frame: formatMemoryFrame(result),
      cognition,
    }
  }

  // ── 外部资料（M7-A：电影化写作质感指南） ──────────────────────────────────
  //
  // 资料永远是作者原文、只读；启用状态与完整性记录写在 story.json。
  // 插件不复制、不摘要、不改写，也不让模型自己去找文件。

  assetStatus(storyId) {
    const story = this.storyMeta(storyId)
    if (!story) throw new Error('故事不存在')
    const refs = story.assets && typeof story.assets === 'object' ? story.assets : {}
    const result = {}
    for (const [type, label] of Object.entries(ASSET_LABELS)) {
      result[type] = { label, ...verifyAsset(refs[type]) }
    }
    return result
  }

  /** 身体卡按 cardId 独立绑定；只展示本故事当前 cast，额外引用标为 orphan。 */
  bodyCardStatus(storyId) {
    const story = this.storyMeta(storyId)
    if (!story) throw new Error('故事不存在')
    const refs = story.assets && story.assets.bodyCards && typeof story.assets.bodyCards === 'object'
      ? story.assets.bodyCards
      : {}
    const cast = [...new Set(this.castOf(story))]
    const cards = cast.map(cardId => {
      const card = this.storyCards(story).get(cardId)
      const ref = refs[cardId]
      return {
        cardId,
        name: card?.name ?? cardId,
        ...verifyAsset(ref),
      }
    })
    const orphans = Object.keys(refs).filter(cardId => !cast.includes(cardId)).map(cardId => ({
      cardId,
      name: this.storyCards(story).get(cardId)?.name ?? cardId,
      ...verifyAsset(refs[cardId]),
      warning: '绑定角色当前不在故事 cast 中，不会注入',
    }))
    return { cards, orphans, budgetChars: BODY_CARD_BUDGET_CHARS }
  }

  async updateBodyCard(storyId, cardId, input = {}) {
    return this.withStoryWrite(storyId, () => this.writeBodyCard(storyId, cardId, input))
  }

  async writeBodyCard(storyId, cardId, input = {}) {
    const story = this.storyMeta(storyId)
    if (!story) throw new Error('故事不存在')
    if (story.openingHash) throw new Error('使用开局固定资料的故事不能通过此入口更换身体卡。')
    const id = String(cardId ?? '')
    if (!this.cards.has(id)) throw new Error(`角色卡不存在：${id}`)
    const cast = [...new Set(this.castOf(story))]
    if (!cast.includes(id)) throw new Error('身体卡只能绑定到当前故事在场角色')

    const assets = story.assets && typeof story.assets === 'object' ? { ...story.assets } : {}
    const refs = assets.bodyCards && typeof assets.bodyCards === 'object' ? { ...assets.bodyCards } : {}
    let ref = refs[id] && typeof refs[id] === 'object' ? { ...refs[id] } : {}
    if (typeof input.path === 'string') {
      const path = input.path.trim()
      if (path === '') {
        delete refs[id]
        ref = {}
      } else {
        const asset = loadAsset(path)
        ref = {
          path: asset.path,
          sha256: asset.sha256,
          chars: asset.chars,
          lines: asset.lines,
          enabled: true,
          recordedAt: Date.now(),
        }
        refs[id] = ref
      }
    }
    if (typeof input.enabled === 'boolean') {
      const hasPath = typeof ref.path === 'string' && ref.path !== ''
      if (input.enabled && !hasPath) throw new Error('先为该人物绑定身体卡文件，再启用')
      if (hasPath) {
        ref.enabled = input.enabled
        refs[id] = ref
      }
    }

    // 写配置前先验证所有启用资料的当前大小；不截断、不静默只注入一部分。
    let enabledChars = 0
    for (const currentId of cast) {
      const currentRef = refs[currentId]
      if (!currentRef || currentRef.enabled !== true || typeof currentRef.path !== 'string') continue
      enabledChars += loadAsset(currentRef.path).chars
    }
    const enablingOrReplacing = input.enabled === true || (typeof input.path === 'string' && input.path.trim() !== '')
    if (enablingOrReplacing && enabledChars > BODY_CARD_BUDGET_CHARS) {
      throw new Error(`启用的身体卡合计 ${enabledChars} 字符，超过 ${BODY_CARD_BUDGET_CHARS} 字符上限；未保存配置`)
    }

    if (Object.keys(refs).length === 0) delete assets.bodyCards
    else assets.bodyCards = refs
    this.writeStoryMeta(storyId, { assets })
    this.assets.clear()
    return this.bodyCardStatus(storyId)
  }

  /** 多人物身体卡独立注入；仅处理当前 cast，逐文件校验并拒绝超总预算，不截断。 */
  bodyCardParts(story) {
    const refs = story.assets && story.assets.bodyCards && typeof story.assets.bodyCards === 'object'
      ? story.assets.bodyCards
      : {}
    const cast = [...new Set(this.castOf(story))]
    const blocks = []
    const statuses = []
    const seen = new Map()
    let chars = 0
    for (const cardId of cast) {
      const ref = refs[cardId]
      if (!ref || ref.enabled !== true || typeof ref.path !== 'string' || ref.path === '') continue
      const name = this.storyCards(story).get(cardId)?.name ?? cardId
      try {
        const asset = this.assets.get(ref.path)
        // 同一文件被绑给多个角色时只注入一次，避免相同资料在上下文里重复占位。
        if (seen.has(asset.sha256)) {
          statuses.push({
            cardId,
            name,
            enabled: true,
            included: false,
            intact: asset.sha256 === ref.sha256,
            chars: asset.chars,
            error: `与「${seen.get(asset.sha256)}」使用同一文件，已注入一次`,
          })
          continue
        }
        if (chars + asset.chars > BODY_CARD_BUDGET_CHARS) {
          statuses.push({ cardId, name, enabled: true, included: false, intact: asset.sha256 === ref.sha256, chars: asset.chars, error: `超过身体卡合计 ${BODY_CARD_BUDGET_CHARS} 字符上限` })
          continue
        }
        blocks.push(`${assetHeader(`${BODY_CARD_LABEL}：${name}`, asset)}\n${asset.raw}`)
        chars += asset.chars
        seen.set(asset.sha256, name)
        statuses.push({ cardId, name, enabled: true, included: true, intact: asset.sha256 === ref.sha256, chars: asset.chars, sha256: asset.sha256 })
      } catch (error) {
        statuses.push({ cardId, name, enabled: true, included: false, intact: false, chars: 0, error: error instanceof Error ? error.message : String(error) })
      }
    }
    return { text: blocks.join('\n\n'), meta: { chars, ids: statuses.filter(item => item.included).map(item => item.cardId), statuses, budgetChars: BODY_CARD_BUDGET_CHARS } }
  }

  // ── 轻量世界常识（M9）：地点注册表 + 日期锚点 + 条件世界资料 ──────────────
  //
  // 边界（与 M8 的既有权威模型一致，不得越界）：
  //  - `world.json` **只有作者 PUT 能写**；模型正文、结算候选、语义子 Agent 都没有写通道
  //    （与 updateScene 同一条理由：正文一律 authority=prose，不写结构化事实）。
  //  - 世界资料是**背景常识**，不是当前处境断言。它不回答「此刻谁在哪、天气如何」，
  //    也不参与 scene.json 五字段、sceneHash、communication 锚点。
  //  - 缺失/损坏一律降级为空世界：宁可这一拍没有世界常识，也不拿半截数据当真。

  worldPath(storyId) {
    return join(this.storyDir(storyId), WORLD_FILE)
  }

  /** 读世界资料（含降级）；供装配与路由共用。永远返回结构，不抛错。 */
  worldOf(storyId) {
    let raw = null
    try { raw = readText(this.worldPath(storyId)) } catch { raw = null }
    return readWorld(raw)
  }

  worldVersionOf(storyId) {
    try {
      const loaded = this.worldOf(storyId)
      return loaded.status === 'ok' ? Number(loaded.world.version) || 0 : 0
    } catch { return 0 }
  }

  /** 世界资料的世界总览（M10 只读接口；本轮回环可读）。 */
  worldStatus(storyId) {
    const story = this.storyMeta(storyId)
    if (!story) throw new Error('故事不存在')
    const loaded = this.worldOf(storyId)
    const scene = readJson(join(this.storyDir(storyId), 'scene.json'), { ...DEFAULT_SCENE })
    const design = this.sceneDesignParts(story, scene)
    const parts = buildWorldContext({ loaded, scene, design })
    return {
      storyId,
      status: loaded.status,
      version: loaded.status === 'ok' ? loaded.world.version : 0,
      hash: loaded.hash,
      schema: WORLD_SCHEMA,
      budgetChars: WORLD_CONTEXT_BUDGET_CHARS,
      time: parts.meta.time,
      places: loaded.status === 'ok' ? loaded.world.places : [],
      entries: loaded.status === 'ok' ? loaded.world.entries : [],
      activePlaceId: parts.meta.activePlaceId,
      activePlaceName: parts.meta.activePlaceName,
      unresolvedLocation: parts.meta.unresolvedLocation,
      ambiguousLocation: parts.meta.ambiguous,
      sceneLocation: String(scene.location ?? ''),
      designKey: resolveDesignKey(loaded.world, scene),
      activation: { chars: parts.meta.chars, briefs: parts.meta.briefs, entries: parts.meta.entries, reason: parts.meta.reason ?? null },
      warnings: loaded.warnings,
      snapshots: this.listSnapshots(storyId).length,
      authority: 'author-only',
      note: '世界资料是背景常识，不是当前处境断言；只有作者 PUT 能写，正文与候选都没有写通道。',
    }
  }

  /**
   * 作者更新世界资料。
   *
   * 语义沿用 `updateScene()`（M8-J 已确立的三条）：
   *  1. **部分更新继承**：未提供的顶层键继承当前值；不做默认值回退（不凭空造设定）；
   *  2. **显式清空**：`''` / `null` 是清除，`undefined` 才是「未提供」；
   *  3. **无可改字段不递增**：返回 `changed:false`，不写盘、不递增版本、不重置诊断。
   *
   * 另外两条世界资料专有的：
   *  4. **保存前校验**：非法日期/重复 id/超预算一律拒绝保存（保存注定不可用的配置比拒绝更糟）；
   *  5. **写前快照**：作者纠正后可回滚（含 world.json）。
   */
  async updateWorld(storyId, input = {}, expectedVersion) {
    return this.withStoryWrite(storyId, () => this.writeWorld(storyId, input, expectedVersion))
  }

  async writeWorld(storyId, input, expectedVersion) {
    const dir = this.storyDir(storyId)
    const story = readJson(join(dir, 'story.json'), null)
    if (!story) throw new Error('故事不存在')
    const loaded = this.worldOf(storyId)
    if (loaded.status === 'invalid') {
      // 损坏的文件不静默覆盖：先让作者知道，再决定是否覆盖。
      throw new Error('现有 world.json 无法解析，拒绝在损坏数据上写入；请先修复或清空该文件')
    }
    const current = loaded.status === 'ok' ? loaded.world : { schema: WORLD_SCHEMA, version: 0, time: {}, places: [], entries: [] }
    if (expectedVersion !== undefined) {
      if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0) throw new Error('世界版本无效')
      if (expectedVersion !== current.version) {
        const error = new Error('世界资料已更新，请重新读取后再保存')
        error.code = 'E_WORLD_VERSION_CONFLICT'
        throw error
      }
    }
    const provided = value => value !== undefined
    const touched = ['time', 'places', 'entries'].some(key => provided(input[key]))
    if (!touched) {
      return { ...this.getStory(storyId), world: this.worldStatus(storyId), changed: false }
    }
    // 合并：只替换显式提供的顶层键；其余继承。数组整体替换（作者编辑的最小惊讶语义）。
    const candidate = {
      schema: WORLD_SCHEMA,
      time: provided(input.time) ? (input.time === null || input.time === '' ? {} : input.time) : current.time,
      places: provided(input.places) ? (input.places === null || input.places === '' ? [] : input.places) : current.places,
      entries: provided(input.entries) ? (input.entries === null || input.entries === '' ? [] : input.entries) : current.entries,
    }
    const verdict = validateWorldInput(candidate)
    if (!verdict.ok) throw new Error(verdict.error)
    // 归一化后比较：只有真正的内容变化才递增版本（避免「重复提交同一份」造成帧抖动）。
    const nextNormalized = readWorld(JSON.stringify({ ...candidate, version: 0 })).world
    const currentNormalized = readWorld(JSON.stringify({ ...current, version: 0 })).world
    if (canonicalWorld(nextNormalized) === canonicalWorld(currentNormalized)) {
      return { ...this.getStory(storyId), world: this.worldStatus(storyId), changed: false }
    }
    const snapshot = await this.snapshotStory(storyId)
    const next = {
      schema: WORLD_SCHEMA,
      version: (Number(current.version) || 0) + 1,
      time: nextNormalized.time,
      places: nextNormalized.places,
      entries: nextNormalized.entries,
    }
    await writeJsonAtomicAsync(this.worldPath(storyId), next)
    return { ...this.getStory(storyId), world: this.worldStatus(storyId), snapshot, changed: true }
  }

  // ── 统一场景系统（M7-D）：场景设计资料 + 当前场景状态 ────────────────────

  sceneDesignsOf(story) {
    return story && story.assets && story.assets.sceneDesigns && typeof story.assets.sceneDesigns === 'object'
      ? story.assets.sceneDesigns
      : {}
  }

  sceneDesignStatus(storyId) {
    const story = this.storyMeta(storyId)
    if (!story) throw new Error('故事不存在')
    const designs = this.sceneDesignsOf(story)
    const locations = Object.keys(designs)
    let activeLocation = ''
    try {
      activeLocation = String(readJson(join(this.storyDir(storyId), 'scene.json'), {}).location ?? '').trim()
    } catch {
      activeLocation = ''
    }
    const items = []
    for (const location of locations) {
      const entries = Array.isArray(designs[location]?.entries) ? designs[location].entries : []
      items.push({
        location,
        active: location === activeLocation,
        entries: entries.map(entry => this.sceneDesignEntryStatus(entry)),
      })
    }
    return {
      activeLocation,
      locations: items,
      budgetChars: SCENE_DESIGN_BUDGET_CHARS,
      imageDelivery: 'unsupported',
      imageNote: '本插件尚未把图片作为原生多模态内容发送；图片只记录元信息，不计入有效场景资料。',
    }
  }

  sceneDesignEntryStatus(entry) {
    const kind = entry.kind === 'image' ? 'image' : 'text'
    if (kind === 'image') {
      try {
        const asset = loadImageAsset(entry.path)
        return {
          path: entry.path,
          kind,
          enabled: entry.enabled === true,
          configured: true,
          intact: asset.sha256 === entry.sha256,
          bytes: asset.bytes,
          mime: asset.mime,
          delivered: false,
          error: null,
        }
      } catch (error) {
        return { path: entry.path, kind, enabled: entry.enabled === true, configured: true, intact: false, delivered: false, error: error instanceof Error ? error.message : String(error) }
      }
    }
    const status = verifyAsset(entry)
    return { path: entry.path, kind, ...status, delivered: status.intact && status.enabled }
  }

  async updateSceneDesign(storyId, location, input = {}) {
    return this.withStoryWrite(storyId, () => this.writeSceneDesign(storyId, location, input))
  }

  async writeSceneDesign(storyId, location, input = {}) {
    const story = this.storyMeta(storyId)
    if (!story) throw new Error('故事不存在')
    const place = String(location ?? '').trim()
    if (place === '') throw new Error('缺少场景地点')
    const assets = story.assets && typeof story.assets === 'object' ? { ...story.assets } : {}
    const designs = assets.sceneDesigns && typeof assets.sceneDesigns === 'object' ? { ...assets.sceneDesigns } : {}
    const current = designs[place] && typeof designs[place] === 'object' ? designs[place] : { location: place, entries: [] }
    let entries = Array.isArray(current.entries) ? [...current.entries] : []

    if (typeof input.path === 'string') {
      const path = input.path.trim()
      if (path === '') {
        delete designs[place]
        entries = []
      } else {
        const kind = input.kind === 'image' || (input.kind === undefined && IMAGE_EXT.test(path)) ? 'image' : 'text'
        const existing = entries.find(entry => entry.path === path)
        if (kind === 'image') {
          const asset = loadImageAsset(path)
          const nextEntry = {
            path: asset.path,
            kind: 'image',
            sha256: asset.sha256,
            bytes: asset.bytes,
            mime: asset.mime,
            enabled: existing ? existing.enabled !== false : true,
            recordedAt: existing?.recordedAt ?? Date.now(),
          }
          entries = existing ? entries.map(entry => (entry.path === path ? nextEntry : entry)) : [...entries, nextEntry]
        } else {
          const asset = loadAsset(path)
          const nextEntry = {
            path: asset.path,
            kind: 'text',
            sha256: asset.sha256,
            chars: asset.chars,
            lines: asset.lines,
            enabled: existing ? existing.enabled !== false : true,
            recordedAt: existing?.recordedAt ?? Date.now(),
          }
          entries = existing ? entries.map(entry => (entry.path === path ? nextEntry : entry)) : [...entries, nextEntry]
        }
        designs[place] = { location: place, entries }
      }
    }

    if (typeof input.enabled === 'boolean' && typeof input.path === 'string' && input.path.trim() !== '') {
      const path = input.path.trim()
      entries = entries.map(entry => (entry.path === path ? { ...entry, enabled: input.enabled } : entry))
      if (Object.keys(designs).includes(place)) designs[place] = { location: place, entries }
    }

    if (entries.length === 0 && !designs[place]) delete designs[place]
    else if (entries.length === 0) delete designs[place]
    else designs[place] = { location: place, entries }

    // 校验文本资料总量，避免保存一个注定超预算的配置。
    let textChars = 0
    for (const entry of entries) {
      if (entry.kind === 'text' && entry.enabled !== false) textChars += loadAsset(entry.path).chars
    }
    if (textChars > SCENE_DESIGN_BUDGET_CHARS && (typeof input.path === 'string' && input.path.trim() !== '' || input.enabled === true)) {
      throw new Error(`场景设计文本合计 ${textChars} 字符，超过 ${SCENE_DESIGN_BUDGET_CHARS} 上限；未保存配置`)
    }

    if (Object.keys(designs).length === 0) delete assets.sceneDesigns
    else assets.sceneDesigns = designs
    this.writeStoryMeta(storyId, { assets })
    this.assets.clear()
    return this.sceneDesignStatus(storyId)
  }

  sceneDesignForStory(story, scene, loadedWorld = this.worldOf(story.id)) {
    const designKey = resolveDesignKey(loadedWorld.world, scene)
    return this.sceneDesignParts(story, designKey ? { ...scene, location: designKey } : scene)
  }

  /** 只取当前地点的设计资料；地点变化即换资料，旧地点不会继续注入。 */
  sceneDesignParts(story, scene) {
    const location = scene && typeof scene.location === 'string' ? scene.location.trim() : ''
    const designs = this.sceneDesignsOf(story)
    const design = location !== '' ? designs[location] : null
    const entries = design && Array.isArray(design.entries) ? design.entries : []
    const statuses = []
    const blocks = []
    let chars = 0
    let imageCount = 0
    for (const entry of entries) {
      if (entry.enabled === false) {
        statuses.push({ path: entry.path, kind: entry.kind, included: false, reason: 'disabled' })
        continue
      }
      if (entry.kind === 'image') {
        imageCount += 1
        statuses.push({ path: entry.path, kind: 'image', included: false, reason: 'image-unsupported' })
        continue
      }
      try {
        const asset = this.assets.get(entry.path)
        if (chars + asset.chars > SCENE_DESIGN_BUDGET_CHARS) {
          statuses.push({ path: entry.path, kind: 'text', included: false, reason: 'budget', chars: asset.chars })
          continue
        }
        blocks.push(`${assetHeader(`场景设计：${location}`, asset)}\n${asset.raw}`)
        chars += asset.chars
        statuses.push({ path: entry.path, kind: 'text', included: true, chars: asset.chars, sha256: asset.sha256, intact: asset.sha256 === entry.sha256 })
      } catch (error) {
        statuses.push({ path: entry.path, kind: 'text', included: false, reason: 'unreadable', error: error instanceof Error ? error.message : String(error) })
      }
    }
    return {
      text: blocks.join('\n\n'),
      meta: {
        location,
        valid: blocks.length > 0,
        chars,
        imageCount,
        imageDelivery: 'unsupported',
        entries: statuses,
        budgetChars: SCENE_DESIGN_BUDGET_CHARS,
      },
    }
  }

  async updateAsset(storyId, type, input = {}) {
    return this.withStoryWrite(storyId, () => this.writeAsset(storyId, type, input))
  }

  async writeAsset(storyId, type, input = {}) {
    const label = ASSET_LABELS[type]
    if (label === undefined) throw new Error(`未知资料类型：${type}`)
    const story = this.storyMeta(storyId)
    if (!story) throw new Error('故事不存在')
    const assets = story.assets && typeof story.assets === 'object' ? { ...story.assets } : {}
    let ref = assets[type] && typeof assets[type] === 'object' ? { ...assets[type] } : {}

    if (typeof input.path === 'string') {
      const path = input.path.trim()
      if (path === '') {
        ref = {}
      } else {
        // 读不到就报错，不记录半成品配置。
        const asset = loadAsset(path)
        ref = {
          path: asset.path,
          sha256: asset.sha256,
          chars: asset.chars,
          lines: asset.lines,
          enabled: true,
          recordedAt: Date.now(),
        }
      }
    }
    if (typeof input.enabled === 'boolean') {
      const hasPath = typeof ref.path === 'string' && ref.path !== ''
      if (input.enabled && !hasPath) throw new Error('先设置资料路径，再启用')
      ref.enabled = input.enabled && hasPath
    }

    if (Object.keys(ref).length === 0) delete assets[type]
    else assets[type] = ref
    this.writeStoryMeta(storyId, { assets })
    this.assets.clear()
    return this.assetStatus(storyId)
  }

  /** 质感指南：只有作者开启且文件可读时才注入；读不到就留空，不编造内容。 */
  texturePart(story) {
    const ref = story.assets && story.assets.texture
    if (!ref || ref.enabled !== true || typeof ref.path !== 'string' || ref.path === '') {
      return { text: '', meta: { enabled: false, chars: 0, hash: null, intact: null } }
    }
    try {
      const asset = this.assets.get(ref.path)
      return {
        text: `${assetHeader(ASSET_LABELS.texture, asset)}\n${asset.raw}`,
        meta: { enabled: true, chars: asset.chars, hash: asset.sha256, intact: asset.sha256 === ref.sha256 },
      }
    } catch (error) {
      return {
        text: '',
        meta: {
          enabled: true,
          chars: 0,
          hash: null,
          intact: false,
          error: error instanceof Error ? error.message : String(error),
        },
      }
    }
  }

  // ── 事实权限审计（P3-B）：只呈现来源与证据，不做语义裁定 ─────────────────
  authorityAudit(storyId, { limit = 20 } = {}) {
    const story = this.storyMeta(storyId)
    if (!story) throw new Error('故事不存在')
    const dir = this.storyDir(storyId)
    const { events } = readLedger(dir)
    const active = activeEvents(events)
    const turns = active
      .filter(event => event.kind === 'turn')
      .slice(-Math.max(1, Math.min(100, Number(limit) || 20)))
      .map(event => ({
        id: event.id,
        turnId: event.turnId,
        seq: event.seq,
        storyTime: event.storyTime,
        // 作者本轮实际输入 vs 模型正文摘录：供作者自己对照，不做自动判定。
        authorScope: event.authorScope,
        assistantQuote: event.evidence?.quote ?? '',
        summary: event.summary,
        authority: event.authority,
        derivation: event.derivation,
      }))
    const authorEntries = active
      .filter(event => event.authority === 'author')
      .slice(-limit)
      .map(event => ({
        id: event.id,
        kind: event.kind,
        summary: event.summary,
        authority: event.authority,
        derivation: event.derivation,
        sourceProposal: event.sourceProposal,
        quote: event.evidence?.quote ?? '',
      }))
    const { proposals } = listProposals(dir)
    const knowledge = this.knowledgeView(storyId)
    const facts = (Array.isArray(knowledge && knowledge.facts) ? knowledge.facts : []).map(fact => ({
      id: fact.id,
      proposition: fact.proposition,
      truth: fact.truth,
      evidenceEventIds: fact.evidence?.eventIds ?? [],
    }))
    const memory = (() => {
      try {
        return this.memoryView(storyId, { sessionId: this.sessionForStory(storyId) })
      } catch {
        return null
      }
    })()
    return {
      storyId,
      turns,
      authorEntries,
      proposals: proposals.map(proposal => ({ id: proposal.id, status: proposal.status, summary: proposal.summary, origin: proposal.origin })),
      facts,
      memoryHits: (memory?.hits ?? []).map(hit => ({ id: hit.id, label: hit.label, authority: hit.authority, score: hit.score })),
      checks: {
        ledgerAuthorities: [...new Set(active.map(event => event.authority))],
        onlyLegalAuthorities: active.every(event => ['prose', 'author'].includes(event.authority)),
        proposalsInLedger: active.some(event => event.kind === 'proposal'),
        authorConfirmEvents: active.filter(event => event.derivation === 'author-confirm').length,
        proseTurnEvents: active.filter(event => event.kind === 'turn' && event.authority === 'prose').length,
      },
      legend: 'prose=正文中发生的事件，不等于作者授权；author=作者录入/确认；proposal=未采纳候选，不是事实。检索到只代表可回忆，不提升权威。',
      inspectedAt: Date.now(),
    }
  }

  // ── Prompt 检查器（M8）：同一条组装路径的可核对视图，不改写任何正文 ──────
  inspectStory(storyId, { sessionId } = {}) {
    const story = this.storyMeta(storyId)
    if (!story) throw new Error('故事不存在')
    const session = sessionId || this.sessionForStory(storyId)
    if (!session) throw new Error('故事未绑定会话：检查器只能核对已绑定的组装')
    const parts = this.promptParts(session)
    if (!parts) throw new Error('组装片段为空：会话未绑定到该故事')
    const mode = this.rulePack?.modeList?.find(item => item.id === (story.mode ?? 'formal'))
    const include = Array.isArray(mode?.include) ? mode.include : []
    const files = (this.rulePack?.files ?? []).filter(file => include.includes(file.id))
    const blocks = []
    const omissions = []
    let systemChars = 0
    let order = 100
    for (const file of files) {
      blocks.push({
        id: `rule:${file.id}`,
        order,
        kind: 'rules',
        version: file.version,
        chars: file.chars,
        lines: file.lines,
        sha256: file.sha256,
        preview: file.raw.slice(0, 100),
        included: true,
      })
      systemChars += file.chars
      order += 1
    }
    if (parts.sceneSeed) {
      blocks.push({ id: 'scene-seed', order: 180, kind: 'rules', chars: parts.sceneSeed.length, sha256: sha256(parts.sceneSeed), included: true, reason: 'no-scene-content' })
      systemChars += parts.sceneSeed.length
    } else {
      omissions.push({ id: 'scene-seed', order: 180, reason: story && this.storyMeta(storyId) ? (sceneStateHasContent(this.getStory(storyId)?.scene ?? {}) ? 'scene-state-valid' : 'scene-design-valid') : 'not-needed' })
    }
    const cardIds = parts.meta.cardIds ?? []
    for (const cardId of cardIds) {
      const card = this.storyCards(story).get(cardId)
      if (!card) continue
      blocks.push({ id: `card:${cardId}`, order: 200, kind: 'card', name: card.name, chars: card.chars, lines: card.lines, sha256: card.sha256, preview: card.raw.slice(0, 100), included: true })
      systemChars += card.chars
    }
    if (parts.bodyCards) {
      blocks.push({ id: 'body-cards', order: 220, kind: 'body-cards', chars: parts.meta.bodyCardChars, included: true, entries: parts.meta.bodyCardStatuses })
    }
    for (const entry of parts.meta.bodyCardStatuses ?? []) {
      if (entry.included === false) omissions.push({ id: `body-card:${entry.cardId}`, order: 220, reason: entry.error || 'not-included' })
    }
    if (parts.sceneDesign) {
      blocks.push({ id: 'scene-design', order: 240, kind: 'scene-design', location: parts.meta.sceneDesignLocation, chars: parts.meta.sceneDesignChars, included: true, entries: parts.meta.sceneDesignEntries })
    }
    for (const entry of parts.meta.sceneDesignEntries ?? []) {
      if (entry.included === false) omissions.push({ id: `scene-design:${entry.path}`, order: 240, reason: entry.reason || 'not-included' })
    }
    if (parts.texture) {
      blocks.push({ id: 'texture', order: 260, kind: 'texture', chars: parts.meta.textureChars, sha256: parts.meta.textureHash, included: true })
    } else if (parts.meta.textureEnabled) {
      omissions.push({ id: 'texture', order: 260, reason: parts.meta.textureError || 'unreadable' })
    }
    const tail = [
      ['scene', 300, parts.scene],
      ['state-note', 309, parts.stateNote],
      ['state', 310, parts.state],
      // M10-4：前置剧情在 state 之后、世界常识之前——先读此刻处境，再读开始前的背景。
      ['prologue', 311, parts.prologue],
      ['material-context', 313, parts.materialContext],
      // world-context has a specialized entry below; do not duplicate it as tail.
      ['standing', 315, parts.standing],
      ['cognition', 320, parts.cognition],
      ['memory', 330, parts.memory],
    ]
    for (const [name, tailOrder, text] of tail) {
      if (text) blocks.push({ id: name, order: tailOrder, kind: 'tail', chars: charLength(text), sha256: sha256(text), included: true })
      else omissions.push({ id: name, order: tailOrder, reason: name === 'memory' ? 'no-hits' : name === 'cognition' ? 'no-facts' : name === 'prologue' ? 'no-prologue' : 'empty' })
    }
    // M9：世界常识段独立登记（state 之后、人物层之前），并逐条给出子项排除原因。
    if (parts.worldContext) {
      blocks.push({
        id: 'world-context', order: 312, kind: 'world', chars: parts.meta.worldChars,
        version: parts.meta.worldVersion, hash: parts.meta.worldHash, included: true,
        activePlaceId: parts.meta.worldActivePlaceId,
        briefs: parts.meta.worldBriefs, entries: parts.meta.worldEntries,
        budgetChars: parts.meta.worldBudget,
      })
      for (const entry of parts.meta.worldEntries ?? []) {
        if (entry.included === false) omissions.push({ id: `world-entry:${entry.id}`, order: 312, reason: entry.reason || 'not-included' })
      }
      for (const brief of parts.meta.worldBriefs ?? []) {
        if (brief.included === false) omissions.push({ id: `world-brief:${brief.placeId}`, order: 312, reason: brief.reason || 'not-included' })
      }
    } else {
      const reason = parts.meta.worldStatus === 'invalid' ? 'world-invalid'
        : parts.meta.worldStatus === 'absent' ? 'no-world-file'
          : (parts.meta.worldReason || 'no-world-context')
      omissions.push({ id: 'world-context', order: 312, reason })
    }
    // M10-4B：尾部块合计必须覆盖全部 tail 块；漏掉 prologue 会让检查器少报一整块字符数。
    const tailChars = ['scene', 'stateNote', 'state', 'prologue', 'worldContext', 'materialContext', 'standing', 'cognition', 'memory'].reduce((sum, name) => sum + charLength(parts[name] ?? ''), 0)
    const finalContext = prepareContext(session, parts, { turn: null, step: null })
    return {
      // 与自有帧生产函数共享同一份 parts；供只读诊断核对最终装配，不另写拼接规则。
      finalContext: finalContext?.content?.[0]?.text ?? '',
      storyId,
      sessionId: session,
      mode: story.mode ?? 'formal',
      rulePack: { id: this.rulePack?.id, version: this.rulePack?.version },
      ruleBaseline: {
        status: story.ruleBaselineStatus ?? 'unknown',
        note: story.ruleBaselineNote ?? null,
        legacyRuleHash: story.legacyRuleHash ?? null,
      },
      blocks,
      omissions,
      totals: { systemChars, tailChars, totalChars: systemChars + tailChars },
      inspectedAt: Date.now(),
    }
  }

  // ── 场景末结算（M6） ──────────────────────────────────────────────────────
  //
  // 结算只产出候选：模型输出永远先进 proposals，作者采纳才成为事实。

  sessionForStory(storyId) {
    for (const binding of this.bindings.values()) {
      if (binding.storyId === storyId) return binding.sessionId
    }
    return null
  }

  resolveModelTarget(sessionId, provider, model) {
    if (typeof provider === 'string' && provider !== '' && typeof model === 'string' && model !== '') {
      return { provider, model }
    }
    const sessions = this.ctx.get('sessions')
    const session = sessionId ? sessions?.get?.(String(sessionId)) : undefined
    const header = session && typeof session.requestHeader === 'function' ? session.requestHeader() : undefined
    const config = header && header.config ? header.config : undefined
    if (config && typeof config.provider === 'string' && typeof config.model === 'string') {
      return { provider: config.provider, model: config.model }
    }
    throw new Error('无法确定结算用模型：请先在该故事的会话里完成一轮，或在请求中显式提供 provider/model')
  }

  /** 一次纯文本补全（复用宿主 LLM 服务，不新增会话、不写入叙事历史）。 */
  async completeText({ provider, model, messages, sessionId, maxTokens = 900, purpose = 'roleplay-settlement' }) {
    const llm = this.ctx.get('llm')
    if (!llm || typeof llm.stream !== 'function') throw new Error('宿主未提供 LLM 流接口，无法执行结算')
    let text = ''
    const request = {
      provider,
      model,
      messages,
      maxTokens,
      sessionId,
      purpose,
      toolHistory: [],
    }
    storyAuxiliaryRequests.add(request)
    for await (const chunk of llm.stream(request)) {
      if (!chunk) continue
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
        text += chunk.text
        continue
      }
      if (chunk.type === 'block-end' && chunk.block && chunk.block.type === 'text' && text === '') {
        text = chunk.block.text || ''
        continue
      }
      if (chunk.type === 'finish' && chunk.reason && chunk.reason.kind === 'error') {
        throw new Error('结算模型调用失败')
      }
    }
    return text
  }

  /** 实验用：调用轻量/当前模型做结构化事件候选提取，只返回候选文本，不写任何事实。 */
  async extractEventCandidates(storyId, input = {}) {
    const story = this.storyMeta(storyId)
    if (!story) throw new Error('故事不存在')
    const text = typeof input.text === 'string' ? input.text : ''
    if (text.trim() === '') throw new Error('缺少待提取正文')
    const sessionId = input.sessionId || this.sessionForStory(storyId)
    const target = this.resolveModelTarget(sessionId, input.provider, input.model)
    const cast = this.castOf(story).map(id => this.storyCards(story).get(id)?.name ?? id)
    const aliases = story.authorControl && Array.isArray(story.authorControl.aliases) ? story.authorControl.aliases : []
    const prompt = [
      '你是事件抽取器。对下面每个片段输出严格 JSON 数组，不要解释、不要 markdown。',
      `在场人物：${cast.join('、') || '（无）'}。作者控制角色别名：${aliases.join('、') || '你、我'}。`,
      '每个对象字段：id, occurred, actor, object, participants, ambiguity, source, evidence。',
      'occurred 取值：yes/attempt/intent/hypothetical/negated/reported/recalled。',
      'actor/object 无法可靠确定时写 null，并在 ambiguity 说明，不要猜测。',
      '片段：',
      text,
    ].join('\n')
    this.requireStoryRules(storyId)
    const reply = await this.completeText({
      ...target,
      sessionId,
      maxTokens: 1600,
      purpose: 'roleplay-event-extract',
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
    })
    return { raw: reply, provider: target.provider, model: target.model }
  }

  /**
   * 实验用：按真实注入片段生成一次正文（不写账本、不建立会话历史）。
   * 用于对照"有/无认知与记忆帧"时，人物是否会越权使用不知情的信息。
   */
  async abTurn(storyId, input = {}) {
    const authorText = String(input.authorText ?? '').trim()
    if (authorText === '') throw new Error('缺少作者输入')
    const parts = this.promptPartsForStory(storyId, {
      sessionId: input.sessionId,
      query: authorText,
      // 实验没有宿主会话历史，不能沿用"最近两轮已在历史里"的排除。
      includeRecent: true,
      includeCognition: input.cognition !== false,
    })
    if (!parts) throw new Error('故事不存在')
    const includeCognition = input.cognition !== false
    const includeMemory = input.memory !== false
    const { rules, seed } = this.requireStoryRules(storyId, parts.meta.sceneSeedRequired)
    const system = [
      rules,
      seed,
      parts.card,
      parts.scene,
      parts.stateNote,
      parts.state,
      // M10-4B：实验接口也必须看到前置剧情，否则 A/B 结论与真实装配不同源。
      parts.prologue,
      parts.worldContext,
      parts.materialContext,
      includeCognition ? parts.standing : '',
      includeCognition ? parts.cognition : '',
      includeMemory ? parts.memory : '',
      // 仅实验接口：帮助模型进入"续写正文"而不是复述/讨论作者输入。
      '【实验说明】按当前场景继续写正文，只输出正文；不要复述作者输入，不要解释设定或提问。',
    ].filter(part => typeof part === 'string' && part.trim() !== '').join('\n\n')
    const target = this.resolveModelTarget(input.sessionId, input.provider, input.model)
    const reply = await this.completeText({
      ...target,
      sessionId: input.sessionId,
      maxTokens: Math.max(120, Math.min(1200, Number(input.maxTokens) || 700)),
      purpose: 'roleplay-ab',
      messages: [
        // 实验接口把稳定前缀与运行时帧放在同一条用户消息里：部分 provider 适配器不接收裸 system 角色。
        { role: 'user', content: [{ type: 'text', text: `${system}\n\n【作者】${authorText}\n\n（以角色身份续写下一段正文，不要解释、不要翻译、不要反问作者。）` }] },
      ],
    })
    return {
      reply,
      provider: target.provider,
      model: target.model,
      systemChars: system.length,
      cognitionChars: includeCognition ? parts.cognition.length : 0,
      memoryChars: includeMemory ? parts.memory.length : 0,
      cognitionIncluded: includeCognition,
      memoryIncluded: includeMemory,
      cognitionText: parts.cognition,
      memoryText: parts.memory,
      meta: parts.meta,
    }
  }

  async settleStory(storyId, input = {}) {
    const story = this.storyMeta(storyId)
    if (!story) throw new Error('故事不存在')
    const dir = this.storyDir(storyId)
    const sessionId = input.sessionId || this.sessionForStory(storyId)
    const target = this.resolveModelTarget(sessionId, input.provider, input.model)
    const maxTurns = Math.max(1, Math.min(12, Number(input.maxTurns) || 6))
    const { events } = readLedger(dir)
    const turns = activeEvents(events).filter(event => event.kind === 'turn').slice(-maxTurns)
    if (turns.length === 0) throw new Error('还没有可结算的正文：先进行至少一轮推演')
    const cast = this.castOf(story)
      .map(id => this.storyCards(story).get(id))
      .filter(Boolean)
      .map(card => ({ id: card.id, name: card.name }))
    const prompt = buildSettlementPrompt({
      cast,
      stateText: readFileSync(join(dir, 'state.md'), 'utf8'),
      turns,
      knowledge: readKnowledge(dir),
    })
    this.requireStoryRules(storyId)
    const reply = await this.completeText({
      ...target,
      sessionId,
      maxTokens: 900,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
    })
    const parsed = parseSettlementReply(reply, { cast })
    if (parsed.changes.length === 0) {
      return {
        proposal: null,
        warnings: parsed.warnings,
        uncertain: parsed.uncertain,
        raw: reply.slice(0, 4000),
        message: '本次结算没有提取到可采纳的候选',
      }
    }
    const proposal = this.createProposal(storyId, {
      summary: parsed.summary || '场景末结算',
      origin: 'settle-request',
      changes: parsed.changes,
      rationale: parsed.uncertain.join('\n'),
      evidence: { quote: reply.slice(0, 800) },
    })
    return { proposal, warnings: parsed.warnings, uncertain: parsed.uncertain, raw: reply.slice(0, 4000) }
  }

  // ── 认知视图注入（M6） ────────────────────────────────────────────────────

  /**
   * 在场角色各自"知道什么 / 作者声明其不知道什么"。
   * 只读派生数据，带字符预算；超预算的条目在末尾说明，不静默截断。
   */
  cognitionText(sessionId) {
    const binding = this.getBinding(String(sessionId ?? ''))
    if (!binding) return ''
    return this.cognitionTextForStory(binding.storyId)
  }

  /** 认知帧按故事生成：实验/工作台预览不需要先有会话绑定。 */
  cognitionTextForStory(storyId) {
    return this.cognitionViewForStory(storyId).text
  }

  cognitionViewForStory(storyId, assembly = null) {
    const story = this.storyMeta(storyId)
    if (!story) return buildCognitionView(null)
    const payload = this.knowledgeView(storyId, assembly)
    return buildCognitionView(payload, { cast: this.castOf(story).map(id => ({ id, name: this.storyCards(story).get(id)?.name ?? id })) })
  }

  /** 从当前故事快照生成独立分支：复制状态/场景/账本/候选/认知，不共享绑定与后续写入。 */
  async branchStory(storyId, input = {}) {
    return this.withStoryWrite(storyId, () => this.withBindingWrite(() => this.copyBranch(storyId, input)))
  }

  async assertBranchable(storyId) {
    const sources = new Set([
      ...this.listBindings().filter(binding => binding.storyId === storyId).map(binding => binding.sessionId),
      ...[...this.formerBindings].filter(([, formerly]) => formerly === storyId).map(([id]) => id),
    ])
    const records = await Promise.all([...sources].map(id => sessionRecord(this.ctx, id)))
    for (const record of records) {
      const events = record?.events ?? record?.live?.snapshotEvents()
      if (!events) throw new Error('分支来源的宿主历史无法核验')
      if (rewindMarkerOf(events)) throw new Error('故事已回退；当前快照分支无法安全继续')
    }
    return records
  }

  async copyBranch(storyId, input) {
    if (!this.storyMeta(storyId)) throw new Error('故事不存在')
    const verifySource = async () => {
      const records = await this.assertBranchable(storyId)
      for (const record of records) {
        const events = record.live?.snapshotEvents() ?? record.events
        if (rewindMarkerOf(events) || hasOpenTurn(events) !== null) throw new Error('来源会话正在推演或已回退，不能创建当前快照分支')
      }
      const ledger = readLedger(this.storyDir(storyId))
      if (ledger.corrupt.length) throw new Error('来源账本无法完整核验，不能创建分支')
      return ledger.lastSeq
    }
    const ledgerSeq = await verifySource()
    const source = this.storyMeta(storyId)
    if (source.pendingProposalAcceptance && listProposals(this.storyDir(storyId)).proposals.some(
      item => item.id === source.pendingProposalAcceptance.proposalId && item.status === 'pending')) {
      throw new Error('来源故事的候选采纳尚未完成，请先重试采纳')
    }
    const sourceDir = this.storyDir(storyId)
    const now = Date.now()
    const id = `story-${new Date(now).toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)}-${randomUUID().slice(0, 6)}`
    const targetDir = this.storyDir(id)
    await mkdir(targetDir, { recursive: true })
    const title = typeof input.title === 'string' && input.title.trim() !== ''
      ? input.title.trim()
      : `${source.title ?? storyId}（分支）`
    const branch = {
      ...source,
      journeyLaunch: undefined,
      pendingProposalAcceptance: null,
      id,
      title,
      branchOf: source.id,
      // 分支没有宿主会话历史：首次推演时放宽记忆的"近期两轮"排除，补齐近期依据。
      branchPrimer: true,
      branchPoint: {
        ledgerSeq,
        stateVersion: Number(source.stateVersion) || 1,
        sceneVersion: Number(source.sceneVersion) || 1,
        worldVersion: this.worldVersionOf(storyId),
        at: now,
      },
      createdAt: now,
      updatedAt: now,
    }
    try {
      // 同刻分支（不是历史切点）：世界资料与当前日期一起复制，是正确语义——
      // 分支从「此刻」出发，此刻的世界设定与日期就是基线。两分支之后各自 PUT，互不影响。
      for (const file of ['state.md', PROLOGUE_FILE, OPENING_FILE, 'scene.json', WORLD_FILE, 'ledger.jsonl', 'proposals.jsonl', 'knowledge.json']) {
        const from = join(sourceDir, file)
        if (existsSync(from)) await copyFile(from, join(targetDir, file))
      }
      if (await verifySource() !== ledgerSeq) throw new Error('来源故事在复制期间发生入账或撤回，请重试')
      writeJsonFile(join(targetDir, 'story.json'), branch)
    } catch (error) {
      await rm(targetDir, { recursive: true, force: true })
      throw error
    }
    this.rebuildStoryKnowledge(id)
    return this.getStory(id)
  }

  // ── 绑定 ──────────────────────────────────────────────────────────────────

  getBinding(sessionId) {
    return this.bindings.get(String(sessionId)) ?? null
  }

  storyLedgerForSend(storyId) {
    return readLedger(this.storyDir(storyId))
  }

  listBindings() {
    return [...this.bindings.values()]
  }

  async bind(sessionId, storyId, options) {
    return this.withBindingWrite(() => this.writeBinding(sessionId, storyId, options))
  }

  async labelStorySession(sessionId, storyId) {
    const story = this.storyMeta(storyId)
    if (!story) throw new Error('故事不存在')
    const controller = this.ctx.get('sessionController')
    if (!controller?.rename) return { available: false }
    const mode = story.mode === 'pure' ? 'pure' : 'formal'
    const branch = story.branchOf || story.nativeForkOf ? '·分支' : ''
    const title = `[SEKAI·${mode}${branch}] ${story.title}`.slice(0, 180)
    await controller.rename(sessionId, title)
    return { available: true, title }
  }

  async writeBinding(sessionId, storyId, { verifiedFork = false } = {}) {
    if (typeof sessionId !== 'string' || !SAFE_ID.test(sessionId)) throw new Error('缺少合法的会话 id')
    if (!this.storyMeta(storyId)) throw new Error(`故事 ${storyId} 不存在`)
    const host = await sessionRecord(this.ctx, sessionId)
    if (host?.session?.id !== sessionId || host.session.origin === 'subagent') throw new Error('宿主会话不可验证')
    const events = host.events ?? host.live.snapshotEvents()
    if (currentPresetOf(host, events) !== this.presetId) throw new Error('宿主会话的当前预设不匹配')
    if (hasOpenTurn(events)) throw new Error('运行中的会话不能改变绑定')
    if (rewindMarkerOf(events)) throw new Error('已回退的故事会话不能重新绑定')
    const existing = this.getBinding(sessionId)
    if (existing && existing.storyId !== storyId) throw new Error('宿主会话已经绑定其他故事')
    if (this.formerBindings.has(sessionId) && this.formerBindings.get(sessionId) !== storyId) {
      throw new Error('该会话保留其他故事的历史')
    }
    if (this.listBindings().some(binding => binding.storyId === storyId && binding.sessionId !== sessionId)) {
      throw new Error('故事已经绑定其他宿主会话')
    }
    if (host.session.isSeeded && !verifiedFork && !this.getNativeForkBinding(sessionId)) {
      throw new Error('原生 Fork 必须走已预登记的认领流程')
    }
    if (existing) return existing
    const reserved = this.pendingBindings.get(storyId)
    if (reserved && reserved !== sessionId) throw new Error('故事已预留另一个宿主会话')
    const now = Date.now()
    const binding = { sessionId, storyId, createdAt: now, updatedAt: now }
    const pending = new Map(this.pendingBindings)
    pending.delete(storyId)
    await this.persistBindings(new Map(this.bindings).set(sessionId, binding), pending)
    await this.labelStorySession(sessionId, storyId).catch(error => {
      this.ctx.logger?.warn?.('roleplay-lab 会话标识更新失败（不影响绑定）：%s', String(error?.message ?? error))
    })
    return binding
  }

  async ensureStorySession(storyId, { workspaceId } = {}) {
    return this.withBindingWrite(async () => {
      if (!this.storyMeta(storyId)) throw new Error('故事不存在')
      const existing = this.listBindings().filter(binding => binding.storyId === storyId)
      if (existing.length > 1) throw new Error('故事已有多个绑定，需要核对宿主记录')
      if (existing.length === 1) {
        if (!(await this.storySidebar(existing[0].sessionId, true))) throw new Error('已有故事绑定无法核验')
        return existing[0]
      }
      const controller = this.ctx.get('sessionController')
      if (!controller?.create) throw new Error('宿主未提供原生会话创建服务')
      const sessionId = this.pendingBindings.get(storyId) ?? `session-${randomUUID()}`
      if (!this.pendingBindings.has(storyId)) {
        await this.persistBindings(this.bindings, new Map(this.pendingBindings).set(storyId, sessionId))
      }
      let host
      try { host = await sessionRecord(this.ctx, sessionId) }
      catch (error) {
        if (error?.code !== 'SESSION_QUERY_SESSION_NOT_FOUND') throw error
      }
      if (host) {
        // A previous attempt may have created the Session but failed to save the binding.
        if (workspaceId) {
          const workspace = this.ctx.get('workspaceRegistry')?.get(workspaceId)
          if (!workspace) throw new Error('宿主工作区不可用')
          if (!workspace.sessionIds.includes(sessionId)) await workspace.attachSession(sessionId)
        }
      } else {
        const created = await controller.create({ sessionId, agentPreset: this.presetId,
          ...(workspaceId ? { workspaceId } : { cwd: this.config.cwd || process.cwd() }) })
        if (created?.sessionId !== sessionId) throw new Error('宿主未返回预留的会话身份')
      }
      return this.writeBinding(sessionId, storyId)
    })
  }

  async adoptMaterial(storyId, documentId, sessionId, confirm) {
    return this.withStoryWrite(storyId, async () => {
      const binding = this.getBinding(sessionId)
      if (!binding || binding.storyId !== storyId) throw new Error('当前原生会话不属于此故事。')
      const host = await sessionRecord(this.ctx, sessionId)
      if (!host?.session || hasOpenTurn(host.events ?? host.live?.snapshotEvents())) throw new Error('请等待当前回合结束后再采纳人物。')
      const nativeSession = host.live ?? { id: sessionId, snapshotEvents: () => host.events }
      await this.snapshotStory(storyId)
      const prepared = adoptMaterialCharacter(this, storyId, documentId, { confirm, nativeSession })
      return persistMaterialAdoption(this, storyId, prepared)
    })
  }

  async unbind(sessionId) {
    return this.withBindingWrite(async () => {
      const id = String(sessionId ?? '')
      const binding = this.getBinding(id)
      if (!binding) return false
      const host = await sessionRecord(this.ctx, id)
      const events = host?.events ?? host?.live?.snapshotEvents()
      if (!events || hasOpenTurn(events)) throw new Error('宿主会话不可验证或仍在运行')
      if (rewindMarkerOf(events)) throw new Error('已回退的故事会话必须保留保护绑定')
      const next = new Map(this.bindings)
      next.delete(id)
      await this.persistBindings(next, this.pendingBindings, new Map(this.formerBindings).set(id, binding.storyId))
      return true
    })
  }

  // ── M3-A：DSH 原生 Session Fork 的最小可靠绑定 ────────────────────────────
  //
  // 只做「身份 / 谱系 / 持久边界 / 独立故事」的可靠关联。
  // atSeq（Session 域）与 ledgerSeq（账本域）无可靠映射（已确定性核实），
  // 因此这里绝不截断或继承父账本，也不复制 knowledge / scene / state / 批次日志。
  // 新分支从插件内置种子开始，拥有独立 storyId 与独立目录。

  /**
   * 创建零继承的独立故事：story.json / state.md / scene.json，
   * 以及父故事存在时的 prologue.md（稳定背景，随 Fork 继承；不是可变状态）。
   */
  async createNativeForkStory(normalized) {
    const childSessionId = String(normalized.childSessionId)
    const childStoryId = `story-fk-${sha256(childSessionId).slice(0, 12)}`
    const dir = this.storyDir(childStoryId)
    const existing = readJson(join(dir, 'story.json'), null)
    if (existing) {
      // 确定性 id 让失败重试幂等；不同 intent 不得复用同一故事 id。
      if (existing.nativeFork?.intentId !== normalized.intentId) {
        throw new Error(`独立故事 id 已被其它 fork 占用：${childStoryId}`)
      }
      return childStoryId
    }
    await mkdir(dir, { recursive: true })
    const now = Date.now()
    const firstCardId = [...this.cards.keys()][0] ?? null
    const cardIds = firstCardId ? [firstCardId] : []
    // M9：先复制世界资料（不含日期），把结论写进 story.json 的 nativeFork 审计字段，
    // 再落 story.json —— 这样「继承了哪些、没继承什么」与故事元数据同时可见。
    // 子目录此时已 mkdir：copyWorldForFork 只读父故事、只写子 world.json。
    const worldInheritance = await this.copyWorldForFork(normalized.parentStoryId, childStoryId)
    // M10-4：前置剧情是稳定背景（不是 state/scene 那种可变状态），随 Fork 继承。
    // 与 world 同理，复制的是父故事**当前**版本，而不是切点那一刻的历史版本。
    const parentStory = this.storyMeta(normalized.parentStoryId)
    const parentPrologue = parentStory ? this.prologueOf(normalized.parentStoryId, Boolean(parentStory.openingHash)) : ''
    if (parentStory?.openingHash) this.storyMaterials(parentStory)
    const story = {
      id: childStoryId,
      title: `原生 Fork 分支 · ${childSessionId.slice(0, 24)}`,
      mode: 'formal',
      rulePackId: this.rulePack?.id ?? 'missing',
      ruleHash: sha256(this.rulesForMode('formal')),
      ruleHashVersion: RULE_COMPOSITION_VERSION,
      ruleBaselineStatus: 'native',
      cardId: parentStory?.openingHash ? parentStory.cardId : firstCardId,
      cardIds: parentStory?.openingHash ? parentStory.cardIds : cardIds,
      viewpointCardId: parentStory?.openingHash ? parentStory.viewpointCardId : firstCardId,
      ...(parentStory?.openingHash ? { openingHash: parentStory.openingHash, playerCardId: parentStory.playerCardId } : {}),
      stateVersion: 1,
      sceneVersion: 1,
      prologueVersion: parentPrologue === '' ? 0 : (parentStory?.prologueVersion ?? 1),
      createdAt: now,
      updatedAt: now,
      // 领域分支用 forkOf（不是 branchOf）：不触发 branchPrimer / evidence 父前缀继承。
      nativeForkOf: normalized.parentStoryId,
      nativeFork: {
        intentId: normalized.intentId,
        sourceKind: FORK_SOURCE_SEKAI,
        parentSessionId: normalized.parentSessionId,
        childSessionId,
        atSeq: normalized.atSeq,
        inheritedEventCount: normalized.inheritedEventCount,
        seedLength: normalized.seedLength,
        durableBoundary: DURABLE_BOUNDARY,
        ledgerWatermarkAtFork: normalized.ledgerWatermarkAtFork,
        ledgerBoundaryMapped: false,
        inheritedMutableFiles: [],
        // M9：世界资料继承的审计记录（稳定资料继承、日期不继承）。
        worldInheritance,
        // M10-4：前置剧情作为稳定背景继承；没有填写时为 false。
        prologueInherited: parentPrologue !== '',
        coordNote: '两套 seq 坐标系各自观测，未做切点映射；继承历史入账留待 M3-B',
      },
    }
    await writeJsonAtomicAsync(join(dir, 'story.json'), story)
    await writeFile(join(dir, 'state.md'), DEFAULT_STATE, 'utf8')
    await writeJsonAtomicAsync(join(dir, 'scene.json'), DEFAULT_SCENE)
    if (parentPrologue !== '') await writeFile(join(dir, PROLOGUE_FILE), parentPrologue, 'utf8')
    if (parentStory?.openingHash) await copyFile(join(this.storyDir(parentStory.id), OPENING_FILE), join(dir, OPENING_FILE))
    return childStoryId
  }

  /**
   * M9：把父故事的**稳定世界资料**复制给原生 Fork 的子故事，但**不继承当前日期**。
   *
   * 为什么这样切：
   *  - 地点注册表、别名、邻近关系与条件条目属「这个世界通常什么样」，是故事基线，
   *    子故事没有它就得从零重记地理，与 M9 目标相反；
   *  - 日期锚点是「父故事讲到哪一天」，属切点之后的**可变状态**。直接继承会把
   *    父故事最新日期冒充成历史切点的日期——正是任务书点名禁止的错误。
   *    因此复制后强制把 `time` 清为未确认，并把 `version` 归 1（子故事自己的第一版）。
   *
   * 已知限制（不冒充完全复现）：这里复制的是**父故事当前**的稳定资料，
   * 不是「切点那一刻」的历史版本。若某份地点资料在切点之后被作者改过，
   * 子故事拿到的是改动后的版本。这一点记入 `nativeFork.worldInheritance`，
   * 并由 `fork-history-view` 的 `notInherited` 与 `readonly` 明示。
   * 不为此建设历史时间回放系统。
   */
  async copyWorldForFork(parentStoryId, childStoryId) {
    const summary = { status: 'none', source: null, dateInherited: false, note: null }
    try {
      const parentStory = this.storyMeta(parentStoryId)
      if (!parentStory) return summary
      const loaded = this.worldOf(parentStoryId)
      if (loaded.status !== 'ok') {
        summary.status = loaded.status === 'invalid' ? 'parent-world-invalid' : 'none'
        summary.note = loaded.status === 'invalid' ? '父故事 world.json 无法解析，子故事不继承任何世界资料' : null
        return summary
      }
      if ((loaded.world.places ?? []).length === 0 && (loaded.world.entries ?? []).length === 0) {
        summary.status = 'empty-parent'
        return summary
      }
      const childWorld = {
        schema: WORLD_SCHEMA,
        version: 1,
        // 日期不继承：位置、条目照抄，时间一律回到「未确认」。
        time: { mode: 'unspecified', date: null, phase: null, clock: null, label: null },
        places: loaded.world.places.map(place => ({ ...place })),
        entries: loaded.world.entries.map(entry => ({ ...entry, when: { ...entry.when } })),
      }
      await writeJsonAtomicAsync(this.worldPath(childStoryId), childWorld)
      summary.status = 'inherited-settings-only'
      summary.source = { parentStoryId, parentVersion: loaded.world.version, parentHash: loaded.hash }
      summary.note = '继承稳定地点资料与条目；不继承日期锚点（父故事最新日期不得冒充历史切点日期）。若资料在切点后被改过，子故事拿到的是改动后的版本。'
      return summary
    } catch (error) {
      // 复制失败不阻塞 Fork：子故事退回空世界（降级，不是错误终止）。
      summary.status = 'copy-failed'
      summary.note = String(error?.message ?? error).slice(0, 200)
      return summary
    }
  }

  reloadNativeForkBindings() { return this.nativeForks.reload() }
  nativeForkStatus() { return this.nativeForks.status() }
  listNativeForkBindings() { return this.nativeForks.list() }
  getNativeForkBinding(childSessionId) { return this.nativeForks.get(String(childSessionId)) }
  /** SEKAI 主动发起 native fork 之前登记意图；不产生任何故事或账本写入。 */
  prepareNativeFork(input = {}) { return this.nativeForks.prepare(input) }
  /** 认领已登记的 fork：建独立故事 + 写绑定 + 落盘谱系；不可证明的切点请求安全拒绝。 */
  claimNativeFork(input = {}) {
    return this.nativeForks.claim(input, (record, childSessionId, boundary) =>
      verifyForkPrefix(this.ctx.get('sessionQuery'), this.presetId, record, childSessionId, boundary))
  }
  /** 外部来源不明的 fork：只登记审计，不认领、不绑定、不创建故事。 */
  noteUnclaimedFork(input = {}) { return this.nativeForks.noteUnclaimedFork(input) }

  /**
   * M3-B4-B：子故事的只读历史继承视图。
   *
   * 只读：不写父/子故事目录，不向子账本复制历史，不注入模型上下文。
   * 切点与父身份只能来自 M3-A 持久化绑定；调用方只能提供 childSessionId。
   * 历史前缀必须经本服务构造器闭包持有的宿主授权入口，并再次通过能力复核。
   */
  forkHistoryView(input = {}) {
    return resolveForkHistoryView(input, {
      // 已认领记录在 claimed 索引里；外部/未认领 fork 只有审计记录（不在索引中），
      // 再按 childSessionId 查一次，才能给出「来源不可信」而不是「不存在」的准确拒绝。
      forkBindingOf: childSessionId => {
        const id = String(childSessionId)
        return this.nativeForks.get(id) ?? this.nativeForks.list().find(record => record.childSessionId === id) ?? null
      },
      bindingOf: sessionId => this.getBinding(String(sessionId)),
      storyMetaOf: storyId => this.storyMeta(String(storyId)),
      storyDirOf: storyId => this.storyDir(storyId),
      resolveFromHost: request => this.resolveHistoryPrefixFromHost(request),
    })
  }

  // ── 注入片段（session 面调用；同步、只读） ────────────────────────────────

  /**
   * 某个会话本轮应注入的片段。未绑定时返回 null（激活闸门：完全惰性）。
   * @param {string} sessionId - DSH 会话 id（= agent id）。
   * @returns {{rules: string, card: string, scene: string, state: string, cognition: string, meta: object} | null}
   */
  promptParts(sessionId, { nativeSession, deferEvidence = false, query, turn = null } = {}) {
    const binding = this.getBinding(sessionId)
    if (!binding) return null
    const parts = this.promptPartsForStory(binding.storyId, { sessionId, query, nativeSession, turn })
    if (parts && nativeSession && !deferEvidence) {
      try {
        this.captureEvidence(sessionId, nativeSession, parts)
      } catch (error) {
        // Evidence collection must never suppress a legal NPC reply.
        this.evidencePackets ??= new Map()
        this.evidencePackets.set(String(sessionId), { status: 'unavailable', reason: String(error.message), disposition: 'review' })
      }
    }
    return parts
  }

  /** Host-only snapshot adapter. HTTP clients cannot label their own messages trusted. */
  captureEvidence(sessionId, nativeSession, parts) {
    if (String(nativeSession.id) !== String(sessionId)) throw new Error('Native session identity mismatch')
    const binding = this.getBinding(sessionId), story = parts.evidenceInputs?.story
    if (!story) throw new Error('No bound evidence story')
    if (binding?.storyId !== story.id || !parts.evidenceInputs.consistent) throw new Error('Assembly source revision changed; evidence unavailable')
    const events = nativeSession.snapshotEvents()
    const turn = events.filter(e => e.type === 'turn/start').at(-1)?.data?.turn ?? 0
    const ledger = parts.evidenceInputs.ledger
    // M10-4B：未填写前置剧情时不登记空资源——否则每个故事的证据包都会多一条
    // 空 `prologue`，`sources` 编号整体后移，且与「没有该字段」的旧证据不可比。
    // 只跳过空 prologue，不改动其它字段既有的登记行为。
    const resources = Object.entries(parts).filter(([key, value]) => typeof value === 'string' && !['cognition', 'memory'].includes(key) && !(key === 'prologue' && value === '')).map(([id, text]) => ({ id, text, version: id === 'state' ? parts.meta.stateVersion : id === 'prologue' ? parts.meta.prologueVersion : id === 'rules' ? parts.meta.rulePackVersion : null, capturedAtBoundary: true }))
    resources.push({ id: 'story-and-card-identity', text: JSON.stringify({ story, cards: parts.evidenceInputs.cards }), capturedAtBoundary: true })
    const nativeSeq = events.at(-1)?.seq ?? 0
    const packet = buildEvidencePacket({ story, events: ledger.events, boundary: { ledgerSeq: ledger.lastSeq, nativeSeq, sessionId: String(sessionId), turn }, native: { sessionId: String(sessionId), origin: 'host-session', events, visibleSeqs: nativeSession.surface?.nodes ? [...nativeSession.surface.nodes] : null, surfaceAtSeq: nativeSeq }, resources, cards: parts.evidenceInputs.cards.map(card => ({ id: card.id, name: card.name })), assembly: parts, semanticPasses: parts.evidenceInputs.semanticPasses ?? [] })
    this.evidencePackets ??= new Map()
    this.evidencePackets.set(String(sessionId), packet)
    this.evidenceSessions ??= new Map()
    this.evidenceSessions.set(String(sessionId), new WeakRef(nativeSession))
    this.evidenceAssemblies ??= new Map()
    this.evidenceAssemblies.set(String(sessionId), parts)
    // Bounded audit cache, not persistent fact storage. Callers may export packets.
    while (this.evidencePackets.size > 32) {
      const oldest = this.evidencePackets.keys().next().value
      this.evidencePackets.delete(oldest); this.evidenceSessions.delete(oldest); this.evidenceAssemblies.delete(oldest)
    }
    return packet
  }

  // ── M5-A：最小请求边界准入 ────────────────────────────────────────────────
  //
  // 只读判定；不清理日志、不改写消息、不写文件。
  // 拒绝由 agent.js 在 llm/stream 最前面直接返回终止 chunk，adapter 不会被调用。

  // rc.3's marker records the exact object in the dsh-llm module's WeakSet.
  requestIdentity(options) {
    if (typeof dshLlm.isAgentLoopRequest !== 'function' || typeof dshLlm.markAgentLoopRequest !== 'function') {
      return { kind: 'unverified', reason: 'marker-unavailable' }
    }
    const live = this.ctx.get('llm')
    const expected = dshLlm.LlmRuntime?.prototype
    if (!live || !expected || Object.getPrototypeOf(live) !== expected) {
      return { kind: 'unverified', reason: 'llm-module-mismatch' }
    }
    const marked = dshLlm.isAgentLoopRequest(options)
    if (marked === true) return { kind: 'narrative', via: 'agent-loop-marker' }
    if (marked !== false) return { kind: 'unverified', reason: 'marker-contract-invalid' }
    if (storyAuxiliaryRequests.has(options)) return { kind: 'auxiliary', via: 'sekai-request-identity' }
    if (HOST_AUXILIARY_PURPOSES.has(options.purpose)) return { kind: 'auxiliary', via: 'host-purpose' }
    return { kind: 'unverified', reason: 'request-identity-unverified' }
  }

  /** Re-read the pinned files at dispatch and compare them to the actual current system message. */
  ruleRefusalForRequest(options) {
    const binding = this.getBinding(String(options?.sessionId ?? ''))
    if (!binding) return null
    const story = this.storyMeta(binding.storyId)
    const mode = story ? story.mode ?? 'formal' : 'unknown'
    const { pack } = this.readRulePack()
    const identity = this.requestIdentity(options)
    this.ruleIdentity = { ...identity, at: new Date().toISOString() }
    const failure = ruleRefusal(pack, mode)
    if (failure) return failure
    if (identity.kind === 'unverified') {
      return {
        code: RULE_INTEGRITY_CODE,
        reason: `SEKAI 无法核验故事模型请求身份，已拒绝请求（${identity.reason}）`,
        publicDetail: { problem: identity.reason },
      }
    }
    if (identity.kind === 'auxiliary') return null
    if (story?.openingHash) {
      try { this.storyMaterials(story) }
      catch { return { code: RULE_INTEGRITY_CODE, reason: '故事引用快照无法核验，已拒绝发送。', publicDetail: { problem: 'story-materials' } } }
    }
    const dir = this.storyDir(binding.storyId)
    const scene = readJson(join(dir, 'scene.json'), { ...DEFAULT_SCENE })
    const established = Boolean(story.nativeForkOf) || establishedTurns(readLedger(dir).events) > 0
    if (story.journeyLaunch && !established && !options.messages?.some(message =>
      message.role === 'user' && sha256(messageText(message)) === story.journeyLaunch.firstMessageHash)) {
      return { code: RULE_INTEGRITY_CODE, reason: '无法在原生请求中核对首次开局原文，已拒绝发送。', publicDetail: { problem: 'journey-first-message' } }
    }
    const seedRequired = sceneNeedsSeed(sceneStateHasContent(scene), this.sceneDesignForStory(story, scene).meta.valid, established)
    return ruleRequestRefusal(pack, mode, seedRequired, options.messages)
  }

  requireStoryRules(storyId, seedRequired = false) {
    const story = this.storyMeta(storyId)
    if (!story) throw new Error('故事不存在')
    const mode = story.mode ?? 'formal'
    const { pack } = this.readRulePack()
    requireValidRules(pack, mode, seedRequired)
    return { rules: pack.modes[mode], seed: seedRequired ? pack.seedText : '' }
  }

  requestAdmissionEnabled() { return this.config.requestAdmission !== false }

  admitRequest(options = {}) {
    const id = typeof options?.sessionId === 'string' ? options.sessionId : ''
    try {
      const verdict = admitRequestAtBoundary(options, {
        enabled: this.requestAdmissionEnabled() && this.contextLifecycleEnabled(),
        bindingOf: sessionId => this.getBinding(String(sessionId)),
        restoreOf: sessionId => this.lastRestore(String(sessionId)),
        deactivationOf: sessionId => this.pendingDeactivationOf(String(sessionId)),
        diagnosticsOf: sessionId => {
          const key = String(sessionId)
          const agents = typeof this.ctx.get === 'function' ? this.ctx.get('agents') : null
          const native = agents?.get?.(key)?.session ?? this.evidenceSessions?.get(key)?.deref() ?? null
          return native ? (this.contextDiagnostics?.get(native) ?? null) : null
        },
      })
      this.requestAdmissions ??= new Map()
      // 辅助调用（标题/压缩）不参与叙事准入记录，避免覆盖上一轮的真实判定。
      if (options?.purpose === undefined) {
        this.requestAdmissions.set(id, { ...verdict, at: new Date().toISOString() })
        while (this.requestAdmissions.size > 32) this.requestAdmissions.delete(this.requestAdmissions.keys().next().value)
      }
      return verdict
    } catch (error) {
      const verdict = {
        schema: REQUEST_ADMISSION_SCHEMA,
        ok: false,
        decision: 'deny',
        reason: ADMISSION_REFUSAL.INTERNAL,
        sessionId: id === '' ? null : id,
        storyId: null,
        counts: null,
        frames: { own: [], retired: [], unknownNamespace: [] },
        unresolved: [],
        unverifiedForeign: [],
        diagnostics: 'unavailable',
        warnings: [],
        refusal: {
          code: ADMISSION_REFUSAL.INTERNAL,
          reason: `请求准入内部异常，已保守拒绝：${String(error?.message ?? error)}`,
          detail: { error: String(error?.message ?? error) },
        },
        limits: [],
      }
      this.requestAdmissions ??= new Map()
      this.requestAdmissions.set(id, { ...verdict, at: new Date().toISOString() })
      return verdict
    }
  }

  lastRequestAdmission(sessionId) {
    return this.requestAdmissions?.get(String(sessionId)) ?? null
  }

  observeEvidenceRequest(options) {
    // Auxiliary title/compaction calls are not this narrative turn's Prompt.
    if (options.purpose !== undefined) return
    const id = String(options.sessionId ?? '')
    const binding = this.getBinding(id)
    const live = this.ctx.get('sessions')?.get(id)
    // The shared LLM hook also sees untagged calls made by tools and other consumers.
    if (dshLlm.isAgentLoopRequest?.(options) && binding && live && this.ctx.get('agents')?.get(id)?.session === live) {
      const events = live.snapshotEvents()
      const start = events.findLast(event => event.type === 'turn/start' || event.type === 'turn/end')
      const step = events.findLast(event => event.type === 'step/start' || event.type === 'step/end')
      if (start?.type === 'turn/start' && step?.type === 'step/start' &&
          step.seq > start.seq && step.data.turn === start.data.turn &&
          currentPresetOf({ session: live.header }, events) === this.presetId) {
        this.turnRequestWitnesses.set(live, {
          binding, startSeq: start.seq, stepSeq: step.seq, requestSeq: events.at(-1).seq,
          provider: options.provider, model: options.model,
        })
      }
    }
    const packet = this.evidencePackets?.get(id)
    if (!packet?.contract) return
    const native = this.evidenceSessions?.get(id)?.deref()
    const events = native?.snapshotEvents() ?? []
    const requestIds = new Set((options.messages ?? []).map(message => message.id).filter(Boolean))
    // pre-step admits the claimed messages after assembly. Only messages that
    // are actually in this request may advance that prepared evidence boundary.
    const unadmittedMessage = events.some(event => {
      if (event.seq <= packet.boundary.nativeSeq) return false
      if (event.surfaceOp && typeof event.surfaceOp === 'object') return true
      if (!['user/message', 'assistant/message'].includes(event.type)) return false
      const message = event.data?.message ?? event.data
      return !requestIds.has(message.id)
    })
    if (!native || events.filter(e => e.type === 'turn/start').at(-1)?.data?.turn !== packet.scope.turn || unadmittedMessage) {
      this.evidencePackets.set(id, { status: 'unavailable', reason: 'request-boundary-changed', disposition: 'review' }); return
    }
    const assembly = this.evidenceAssemblies?.get(id)
    if (!assembly) return
    const admitted = this.captureEvidence(id, native, assembly)
    this.evidencePackets.set(id, observeEvidencePacket(admitted, { sessionId: id, messages: options.messages ?? [], origin: 'host-llm-request', lifecycle: this.contextDiagnostics?.get(native) ?? null }))
    // This cache is only populated by the actual host request hook. HTTP record
    // bodies cannot supply a request witness. Missing/evicted witnesses abstain.
    this.communicationRequests ??= new Map()
    const witness = captureCommunicationRequest({parts:assembly,messages:options.messages??[],packet:admitted})
    this.communicationRequests.delete(id)
    if(witness)this.communicationRequests.set(id,witness)
    while(this.communicationRequests.size>32)this.communicationRequests.delete(this.communicationRequests.keys().next().value)
    // 作者本轮的点名追问可以提前排队，但绝不在这里等模型：命中只是异步入队，
    // 本轮的认知帧仍然显示"待核验"，不会宣称已知，也不会宣称不知道。
    try {
      const authorText = [...(options.messages ?? [])].reverse()
        .find(message => message?.role === 'user' && message?.source?.kind !== CONTEXT_SOURCE)
      if (authorText) this.autopilot?.noteQuery(id, messageText(authorText))
    } catch (error) {
      this.ctx.logger?.warn?.('roleplay-lab: 提前触发登记失败: %s', error instanceof Error ? error.message : error)
    }
  }

  evidenceForSession(sessionId) {
    const packet = this.evidencePackets?.get(String(sessionId))
    const binding = this.getBinding(sessionId)
    if (packet?.status === 'unavailable') return packet
    return packet?.scope?.storyId === binding?.storyId ? packet : { status: 'unavailable', reason: 'no-captured-packet-for-binding', disposition: 'review' }
  }

  async storySidebar(sessionId, metadataOnly = false) {
    const binding = this.getBinding(sessionId)
    if (!binding) return null
    const host = await sessionRecord(this.ctx, sessionId)
    if (host?.session?.id !== sessionId || currentPresetOf(host) !== this.presetId || this.listBindings().some(other => other.storyId === binding.storyId && other.sessionId !== sessionId)) return null
    const refusal = await sessionSendRefusal(this.ctx, this, sessionId, host)
    if (refusal && refusal.code !== 'E_SEKAI_STORY_REWOUND') return null
    if (!metadataOnly) {
      // Scene content and story.sceneVersion are separate atomic file writes.
      let pending
      while ((pending = this.pendingStoryWrites?.get(binding.storyId))) await pending
    }
    if (this.getBinding(sessionId)?.storyId !== binding.storyId) return null
    const storyId = binding.storyId
    const story = this.storyMeta(storyId)
    if (!story) return null
    const identity = { sessionId, storyId, preset: this.presetId }
    if (metadataOnly) return identity
    // One synchronous read of the saved scene, world and ledger projection.
    // Request evidence comes from the last host observation, never this read.
    const dir = this.storyDir(storyId)
    const scene = readJson(join(dir, 'scene.json'), null) ?? { ...DEFAULT_SCENE }
    const loaded = this.worldOf(storyId)
    const events = host.events ?? host.live.snapshotEvents()
    const rewind = rewindMarkerOf(events)
    const cardId = this.castOf(story)[0] ?? null
    return {
      ...identity,
      saved: {
        title: story.title,
        scene: {
          time: scene.time ?? '', location: scene.location ?? '', light: scene.light ?? '', sound: scene.sound ?? '',
          present: Array.isArray(scene.present) ? scene.present : [], version: story.sceneVersion ?? 1,
        },
        viewpoint: cardId ? { id: cardId, name: this.storyCards(story).get(cardId)?.name ?? cardId } : null,
        world: savedWorldSummary(loaded, scene, readLedger(dir).events),
      },
      observed: observedSidebarSummary(this.evidenceForSession(sessionId), this.evidenceAssemblies?.get(sessionId), sessionId, storyId),
      rewind: rewind ? { seq: rewind.seq } : null,
    }
  }

  /**
   * 按故事装配注入片段（promptParts 的无绑定版本）。
   * sessionId 只用于"当前作者输入"的一次性检索词，不写任何数据。
   */
  promptPartsForStory(storyId, { sessionId = '', query = undefined, includeRecent = false, includeCognition = true, nativeSession = null, turn = null } = {}) {
    // 显式 query 优先；未提供时消费工作台已登记的本拍作者输入。
    // 旧默认 '' 会把会话查询挡在 worldContext 之外，跨轮按需条件因此失效。
    const authorQuery = query === undefined && sessionId ? this.memoryQueryForSession(sessionId) : String(query ?? '')
    let bundle = null
    try {
      bundle = this.getStory(storyId)
    } catch {
      bundle = null
    }
    if (!bundle) return null
    const story = bundle.story
    const dir = this.storyDir(storyId)
    const evidenceLedger = readLedger(dir)
    // Shared only by synchronous reads in this assembly. Re-read before accepting evidence.
    const assembly = { ledger: evidenceLedger }
    const cardIds = Array.isArray(story.cardIds) && story.cardIds.length > 0
      ? story.cardIds
      : (story.cardId ? [story.cardId] : [])
    const orderedCardIds = story.viewpointCardId && cardIds.includes(story.viewpointCardId)
      ? [story.viewpointCardId, ...cardIds.filter(id => id !== story.viewpointCardId)]
      : cardIds
    const materials = this.storyMaterials(story)
    const scopedCards = this.storyCards(story, materials)
    const allCards = orderedCardIds.map(id => scopedCards.get(id)).filter(Boolean)
    if (materials && allCards.length !== orderedCardIds.length) throw new Error('故事引用快照缺少已绑定角色。')
    const dynamicCardById = new Map(readDynamicCards(this.dataDir, storyId).map(card => [card.id, card]))
    const currentMaterialIds = nativeHistoryMaterials(nativeSession, turn, readReceipts(this.dataDir, storyId))
    const currentCardIds = new Set(orderedCardIds.filter(id => {
      const card = dynamicCardById.get(id)
      return card && currentMaterialIds.has(`${card.documentId}:${card.sha256}`)
    }))
    const cards = allCards.filter(card => !currentCardIds.has(card.id))
    let cardText = cards.map(card => `${cardHeader(card)}\n${card.raw}`).join('\n\n')
    const rules = this.rulesForMode(story.mode ?? 'formal')
    const stateText = `${stateHeader(story, bundle.state)}\n${bundle.state.raw}`
    const sceneText = `${sceneHeader(story, bundle.scene)}\n${sceneBody(bundle.scene)}`
    // M10-4：前置剧情是独立的作者块，不并入 state、不并入 scene。
    // 未填写时返回空串，context-lifecycle 会把它过滤掉，既有帧逐字不变。
    const prologueText = this.prologueOf(storyId, Boolean(materials))
    const firstOpening = materials?.continuation.trim() && !story.nativeForkOf && establishedTurns(evidenceLedger.events) === 0
    const opening = firstOpening
      ? '【作者指定的开局接续｜来自故事开局资料｜' + story.openingHash + '】\n' +
        '这是当前场景及作者动作已经到达的位置。不要复述作者动作，不要替作者执行后续动作。\n' + materials.continuation
      : ''
    const openingOnNativeWire = story.journeyLaunch && !story.nativeForkOf && establishedTurns(evidenceLedger.events) === 0
    const prologue = openingOnNativeWire
      ? '【作者开局来源】第一条原生用户消息中的「前置剧情」属于既定历史，「开局接续」标明当前场景及作者动作已到达的位置。不要复述或替作者追加动作；接续为空时，允许从环境或其他角色展开。'
      : [prologueBlock(story, prologueText), opening].filter(Boolean).join('\n\n')
    // 场景记录状态：只读 `scene.json` 与账本里已有的 atState.sceneVersion。
    // 不解析作者正文、不写盘、不产生事件。M8-J 起这里同时回答两个问题：
    // 「作者有没有留下确认记录」（confirmed）与「距上次确认过了几拍」（turns）。
    // 两者不能合成一个 stale 布尔——拍数增加不代表场景失效。
    // 原生 Fork 的子故事账本零继承，但继承了父会话正文：现场已写成，不能判成"起点"。
    const inheritedNarrative = Boolean(story.nativeForkOf)
    const freshness = sceneFreshness({
      events: evidenceLedger.events,
      sceneVersion: story.sceneVersion ?? 1,
      staleAfter: SCENE_STALE_TURNS,
      scene: bundle.scene,
      established: inheritedNarrative ? true : null,
    })
    const sceneNote = sceneFreshnessNote({
      turns: freshness.turns,
      staleAfter: SCENE_STALE_TURNS,
      confirmed: freshness.confirmed,
    })
    const stateTurns = turnsUnderRecordedVersion(evidenceLedger.events, 'stateVersion', story.stateVersion ?? 1)
    const stateNote = stateFreshnessNote({
      turns: stateTurns, stateVersion: story.stateVersion ?? 1, sceneVersion: story.sceneVersion ?? 1,
    })
    // 呈现层与原始锚点分离：sceneText（= sceneHeader + sceneBody）逐字不动，它同时是
    // sceneHash 的输入、communication.sceneMatches 的五行精确命中依据，以及
    // captureCommunicationRequest / deriveBound 的 `includes(parts.scene)` 锚点；
    // 改动它会使权限证据链失效，也会让 M8-G 真实 wire 的逐字回归失败。
    // 因此状态说明只写在独立字段里，且仅在「需要说明」时非空：
    //   confirmed 且未达年龄阈值 → 空串，帧文本与帧身份逐字不变（零回归）。
    const scenePresentation = freshness.confirmState === SCENE_CONFIRM_STATE.CONFIRMED
      ? ''
      : scenePresentationNote({
          turns: freshness.turns,
          aged: freshness.aged,
          sceneVersion: story.sceneVersion ?? 1,
          confirmState: freshness.confirmState,
        })
    const cognitionView = includeCognition ? this.cognitionViewForStory(storyId, assembly) : buildCognitionView(null)
    const cognition = cognitionView.text
    // 人物目标段：只从作者角色卡的 `## 目标` 取值。与认知段互不替代——
    // 认知回答"谁知道什么"，目标回答"谁要什么"。
    // 名单来源三态：已确认（当前/最后确认值）按 scene.present 裁剪；未确认时
    // scene.present 不是名单，改用本故事角色卡兜底，并由标题声明"不代表此刻都在场"。
    // 无论哪一态，本段都不判断谁真的在场，也不删任何目标。
    const sceneRecorded = freshness.confirmed
    const standingNames = sceneRecorded
      ? (Array.isArray(bundle.scene?.present) ? bundle.scene.present : [])
      : cards.map(card => card.name)
    const standingView = buildStandingView({
      cards: allCards.filter(card => !currentCardIds.has(card.id)).map(card => ({ id: card.id, name: card.name, raw: card.raw })),
      present: standingNames,
      budgetChars: STANDING_BUDGET_CHARS,
      excludeIds: story.playerCardId ? [story.playerCardId] : [],
      presentStale: freshness.aged,
      presentStaleTurns: freshness.turns,
      presentUnconfirmed: !sceneRecorded,
    })
    const standing = includeCognition ? standingView.text : ''
    const bodyCards = this.bodyCardParts(story)
    const pinnedExtras = materials?.files.filter(file => ['body', 'supplement'].includes(file.kind) && orderedCardIds.includes(materialCardId(file.role)))
      .map(file => {
        const role = scopedCards.get(materialCardId(file.role))?.name
        return '【故事引用：' + (file.kind === 'body' ? '身体卡' : '补充资料') + '｜' + role + '｜sha256:' + file.sha256 + '】\n' + file.normalizedText
      }) ?? []
    const bodyHashes = new Set([
      ...(materials?.files ?? []).filter(file => ['body', 'supplement'].includes(file.kind)).map(file => file.sha256),
      ...bodyCards.meta.statuses.filter(item => item.included).map(item => item.sha256),
      ...currentMaterialIds,
    ])
    const dynamicBodyExtras = readReceipts(this.dataDir, storyId)
      .filter(file => file.adopted === true && ['body', 'supplement'].includes(file.kind) && orderedCardIds.includes(file.associatedCharacterId) && !bodyHashes.has(file.sha256) && !currentMaterialIds.has(`${file.documentId}:${file.sha256}`))
      .map(file => {
        const role = scopedCards.get(file.associatedCharacterId)?.name ?? file.associatedCharacterId
        return '【故事引用：' + (file.kind === 'body' ? '身体卡' : '补充资料') + '｜' + role + '｜sha256:' + file.sha256 + '】\n' + file.text
      })
    const texture = this.texturePart(story)
    // M9：先按稳定地点 ID 把当前地点映射回**场景设计资料键**，再取资料。
    // `sceneDesignParts()` 只按 `scene.location` 精确匹配（作者改名后旧资料会失联），
    // 这里用 world 的 `designKey` 接回去：函数本体零改动，只换传参。
    // 未登记 / 未配置 designKey / 与原文本相同 → 保持原行为（逐字不变）。
    const worldLoaded = this.worldOf(story.id)
    const sceneDesign = this.sceneDesignForStory(story, bundle.scene, worldLoaded)
    // M9：世界常识段。资料不是断言——只给「这个世界通常什么样 + 上次确认的日期基准」。
    const worldParts = buildWorldContext({ loaded: worldLoaded, scene: bundle.scene, authorText: authorQuery, events: evidenceLedger.events, design: sceneDesign })
    const settings = materials?.settings
    // 开局分区原文已经随首轮消息送出；世界/时间/读取要求的补充块若与原文重复，
    // 会把同一段设定在同一请求里注入两次。这里按行去重，只保留原文未覆盖的部分。
    const openingCorpus = [
      materials?.rawPrompt,
      materials?.sections?.background, materials?.sections?.opening,
      materials?.sections?.placeTime, materials?.sections?.specialWorld,
      materials?.sections?.materialDirectives,
    ].filter(text => typeof text === 'string' && text.trim()).join('\n')
    const freshLines = value => String(value ?? '').split(/\r?\n/).map(line => line.trim())
      .filter(line => line && !openingCorpus.includes(line))
    const contextSettings = []
    for (const [kind, label, text] of [
      ['world', '开局城市与世界资料', [settings?.city, settings?.worldText].filter(Boolean).join('\n')],
      ['time', '开局时间背景资料', settings?.timeText ?? ''],
    ]) {
      if (settings?.[kind + 'Source'] === 'text') {
        const remaining = freshLines(text)
        if (remaining.length) contextSettings.push('【作者提供的' + label + '】\n' + remaining.join('\n'))
      }
      if (settings?.[kind + 'Source'] === 'files') {
        for (const file of materials.files.filter(file => file.kind === kind)) {
          if (openingCorpus.includes(file.normalizedText.trim())) continue
          contextSettings.push('【作者引用的' + label + '｜sha256:' + file.sha256 + '】\n' + file.normalizedText)
        }
      }
    }
    const directives = materials?.sections?.materialDirectives?.trim() ?? ''
    const directivesBlock = directives && !openingCorpus.includes(directives) ? '【作者的外置资料读取要求】\n' + directives : ''
    const worldContext = [worldParts.text, ...contextSettings, directivesBlock, authorMaterialIntent({ worldParts, nativeAuthorText: authorQuery })].filter(Boolean).join('\n\n')
    const materialReceipts = readReceipts(this.dataDir, storyId)
    const materialView = materialProjection(materialReceipts, { coreCardIds: orderedCardIds, nativeSession, turn })
    const dynamicCards = []
    const dynamicSupplements = materialProjection(materialReceipts, { coreCardIds: orderedCardIds, nativeSession, turn }).text
    // 世界常识的每一行都作为记忆去重的排除因子：同一段地理/日期事实不该在记忆帧里重说一遍。
    const worldLines = worldContext === ''
      ? []
      : worldContext.split(/\r?\n/u).map(text => text.trim())
        .filter(text => text.length >= 12)
        .map(text => ({ text, reason: 'duplicate-world-context' }))
    const sceneStateValid = sceneStateHasContent(bundle.scene)
    // 场景种子卡：**兜底段**，不是常驻规则。三个条件同时成立才注入：
    //  ① 环境三要素无效（时间/光/声全空）——只有地点索引或只有在场名单都不算场景成立；
    //  ② 当前地点没有场景设计资料——有资料就不需要重新生成空间；
    //  ③ 叙事尚未确立——还没有入账正文（原生 Fork 的子故事虽有 0 拍账本，但继承了
    //     父会话正文，同样算"已确立"）。场景一旦在正文里写成，后续读正文连续性即可，
    //     再注入种子卡只会诱导每拍重造空间（种子卡自己也写着"场景未变不重新生成"）。
    // 位置参数不改：它永远是独立的 system 段，不混进规则原文，不与调用表重复。
    const sceneSeedRequired = sceneNeedsSeed(sceneStateValid, sceneDesign.meta.valid, freshness.narrativeEstablished)
    const sceneSeedText = sceneSeedRequired ? (this.rulePack?.seedText ?? '') : ''
    const sceneSeedReason = sceneSeedText !== ''
      ? 'no-scene-state-at-first-turn'
      : (sceneStateValid
          ? 'scene-state-valid'
          : (sceneDesign.meta.valid
              ? 'scene-design-valid'
              : (freshness.narrativeEstablished ? 'narrative-already-established' : 'scene-seed-unavailable')))
    let memory = ''
    let memoryView = null
    let memoryMeta = { chars: 0, hits: 0, excluded: 0 }
    const memoryBudget = Math.max(0, Math.min(MEMORY_BUDGET_CHARS, COGNITION_MEMORY_BUDGET_CHARS - cognition.length - (cognition.length ? 2 : 0)))
    try {
      const view = this.memoryView(story.id, { query: authorQuery || undefined, sessionId, budgetChars: memoryBudget, includeRecent, excludeCognition: includeCognition, cognitionView, worldLines }, assembly)
      memoryView = view
      memory = view.frame
      memoryMeta = { chars: memory.length, hits: view.hits.length, excluded: view.excluded.length, quarantined: view.quarantined?.length ?? 0 }
    } catch {
      // 记忆检索失败时静默降级为空帧：不影响本轮正常推演。
      memory = ''
    }
    const semanticPasses = readPasses(dir)
    return {
      rules,
      card: cardText,
      scenePresentation,
      scene: sceneText,
      sceneNote,
      state: stateText,
      stateNote,
      prologue,
      standing,
      cognition,
      bodyCards: [bodyCards.text, ...pinnedExtras, ...dynamicBodyExtras].filter(Boolean).join('\n\n'),
      worldContext,
      materialContext: dynamicSupplements,
      sceneDesign: sceneDesign.text,
      sceneSeed: sceneSeedText,
      texture: texture.text,
      memory,
      cognitionView,
      standingView,
      memoryView,
      evidenceInputs: {
        story: JSON.parse(JSON.stringify(story)), ledger: evidenceLedger,
        // 通信来源校验比较的是“本轮装配的在场角色”，不是未出场的待机卡池。
        cards: this.castOf(story).map(id => scopedCards.get(id)).filter(Boolean).map(({ id, name, sha256 }) => ({ id, name, sha256 })),
        scene: JSON.parse(JSON.stringify(bundle.scene)),
        // M9：世界资料随装配一起冻结，供证据包与诊断核对「本轮看到的是哪一版世界」。
        // 它只是**资料**（author-only），没有事实权威，也不进入 sceneText/sceneHash。
        world: { status: worldParts.meta.status, version: worldParts.meta.version, hash: worldParts.meta.hash },
        semanticPasses,
        consistent: JSON.stringify(evidenceLedger.events) === JSON.stringify(readLedger(dir).events) &&
          JSON.stringify(bundle.scene) === JSON.stringify(readJson(join(dir, 'scene.json'), { ...DEFAULT_SCENE })) &&
          JSON.stringify(story) === JSON.stringify(this.storyMeta(storyId)) &&
          (!materials || sha256(readFileSync(join(dir, OPENING_FILE), 'utf8')) === story.openingHash) &&
          (!assembly.passes || JSON.stringify(assembly.passes) === JSON.stringify(semanticPasses)),
      },
      meta: {
        storyId: story.id,
        mode: story.mode ?? 'formal',
        rulePackId: this.rulePack?.id ?? 'missing',
        ruleIntegrity: this.rulePack ? ruleRefusal(this.rulePack, story.mode ?? 'formal', sceneSeedRequired)?.detail ?? null : null,
        rulePackVersion: this.rulePack?.version ?? '—',
        ruleChars: charLength(rules),
        ruleHash: sha256(rules),
        cardId: cards[0]?.id ?? null,
        cardIds: cards.map(card => card.id),
        cardNames: cards.map(card => card.name),
        viewpointCardId: cards[0]?.id ?? null,
        viewpointCardName: cards[0]?.name ?? null,
        cardHash: cards[0]?.sha256 ?? null,
        cardHashes: cards.map(card => card.sha256),
        stateVersion: story.stateVersion ?? 1,
        stateHash: bundle.state.sha256,
        stateChars: bundle.state.chars,
        stateTurnsSinceConfirm: stateTurns,
        stateNoteChars: charLength(stateNote),
        // M10-4：前置剧情独立的版本/哈希/字符数，供检查器与证据包核对；
        // 不进 sceneHash/stateHash，也不改变通信来源校验的锚点。
        prologueVersion: story.prologueVersion ?? 0,
        prologueHash: sha256(prologueText),
        prologueChars: charLength(prologueText),
        prologueBlockChars: charLength(prologue),
        // sceneHash 仍只覆盖未改动的 sceneText（通信来源校验 + 冷恢复/Fork 身份）。
        sceneHash: sha256(sceneText),
        sceneVersion: story.sceneVersion ?? 1,
        scenePresentationChars: charLength(scenePresentation),
        // 兼容字段：stale 只表示「距上次确认达阈值」，不表示场景失效。
        // 新代码读 sceneConfirmState / sceneConfirmed / sceneAged。
        scenePresentationStale: freshness.aged,
        sceneNoteChars: charLength(sceneNote),
        sceneTurnsSinceConfirm: freshness.turns,
        sceneSnapshotStale: freshness.aged,
        sceneConfirmed: freshness.confirmed,
        sceneAged: freshness.aged,
        sceneConfirmState: freshness.confirmState,
        sceneEstablishedTurns: freshness.committedTurns,
        cognitionChars: charLength(cognition),
        standingChars: charLength(standing),
        standingBudget: STANDING_BUDGET_CHARS,
        standingPresentSource: standingView.presentSource,
        standingPresentStale: standingView.presentStale,
        standingDisplayed: standingView.displayedCardIds,
        standingExcluded: standingView.excluded,
        cognitionDisplay: { displayed: cognitionView.displayed, excluded: cognitionView.excluded, conflicts: cognitionView.conflicts, diagnostics: cognitionView.diagnostics },
        bodyCardChars: [bodyCards.text, ...pinnedExtras, ...dynamicBodyExtras].filter(Boolean).join('\n\n').length,
        bodyCardIds: bodyCards.meta.ids,
        bodyCardStatuses: bodyCards.meta.statuses,
        bodyCardBudget: bodyCards.meta.budgetChars,
        sceneStateValid,
        sceneDesignChars: sceneDesign.meta.chars,
        sceneDesignLocation: sceneDesign.meta.location,
        sceneDesignEntries: sceneDesign.meta.entries,
        sceneImageCount: sceneDesign.meta.imageCount,
        sceneImageDelivery: sceneDesign.meta.imageDelivery,
        sceneDesignBudget: sceneDesign.meta.budgetChars,
        sceneSeedRequired,
        sceneSeedUsed: sceneSeedText !== '',
        sceneSeedReason,
        sceneSeedChars: charLength(sceneSeedText),
        sceneSeedHash: sceneSeedText === '' ? null : sha256(sceneSeedText),
        cognitionMemoryChars: charLength(cognition) + memoryMeta.chars + (cognition && memory ? 2 : 0),
        cognitionMemoryBudget: COGNITION_MEMORY_BUDGET_CHARS,
        cognitionMemoryStandingBudget: COGNITION_MEMORY_STANDING_BUDGET_CHARS,
        memoryChars: memoryMeta.chars,
        memoryProjection: {
          frameHash: memoryView ? sha256(memoryView.frame ?? '') : null,
          hits: memoryView?.hits?.map(hit => ({ id: hit.id ?? hit.doc?.id ?? null, reason: hit.reason ?? null })) ?? [],
          excluded: memoryView?.excluded?.map(hit => ({ id: hit.id ?? hit.doc?.id ?? null, reason: hit.reason ?? null })) ?? [],
        },
        memoryHash: memory ? sha256(memory) : null,
        memoryHits: memoryMeta.hits,
        memoryExcluded: memoryMeta.excluded,
        memoryQuarantined: memoryMeta.quarantined ?? 0,
        // M9：世界常识段的独立预算与命中诊断；worldHash 只覆盖 world.json 内容，
        // 与 sceneHash 完全无关（后者仍只覆盖 sceneText）。
        worldStatus: worldParts.meta.status,
        worldVersion: worldParts.meta.version,
        worldHash: worldParts.meta.hash,
        worldProjectionHash: sha256(JSON.stringify({
          text: worldParts.text,
          activePlaceId: worldParts.meta.activePlaceId,
          conditionsActive: worldParts.meta.conditionsActive ?? null,
          entries: worldParts.meta.entries ?? [],
          briefs: worldParts.meta.briefs ?? [],
          materials: materialView.documents,
          materialTextHash: materialView.hash,
          dynamicCardHashes: dynamicCards.map(receipt => receipt.sha256),
        })),
        worldChars: charLength(worldContext),
        worldBudget: WORLD_CONTEXT_BUDGET_CHARS,
        worldActivePlaceId: worldParts.meta.activePlaceId,
        worldActivePlaceName: worldParts.meta.activePlaceName,
        worldUnresolvedLocation: worldParts.meta.unresolvedLocation,
        worldAmbiguousLocation: worldParts.meta.ambiguous,
        worldTime: worldParts.meta.time,
        worldBriefs: worldParts.meta.briefs,
        worldEntries: worldParts.meta.entries,
        worldReason: worldParts.meta.reason ?? null,
        worldWarnings: worldParts.meta.warnings,
        worldDesignKey: resolveDesignKey(worldLoaded.world, bundle.scene),
        textureEnabled: texture.meta.enabled === true,
        textureChars: texture.meta.chars ?? 0,
        textureHash: texture.meta.hash ?? null,
        textureIntact: texture.meta.intact ?? null,
        ...(texture.meta.error ? { textureError: texture.meta.error } : {}),
      },
    }
  }

  /**
   * 会话实际运行的 Agent preset（来自 host 的 agentPreset 会话投影）。
   * 用于工作台提示"非推演 preset 时规则不会注入"；不做任何请求级检测声明。
   * @param {string} sessionId - DSH 会话 id。
   */
  sessionPreset(sessionId) {
    try {
      const sessions = this.ctx.get('sessions')
      const projections = this.ctx.get('sessionProjections')
      const session = sessions?.get?.(String(sessionId))
      if (!session || !projections) return { available: false, preset: null }
      return { available: true, preset: projections.stateOf(session, 'agentPreset') ?? null }
    } catch (error) {
      return { available: false, preset: null, error: String(error) }
    }
  }

  /** 工作台状态：规则包清单 + 卡列表 + 预设 id + 数据目录。 */
  status() {
    return {
      ok: true,
      presetId: this.presetId,
      dataDir: this.dataDir,
      cwd: typeof this.config.cwd === 'string' && this.config.cwd.trim() !== '' ? this.config.cwd : null,
      rulePack: {
        id: this.rulePack?.id ?? 'missing',
        name: this.rulePack?.name ?? '规则包缺失',
        version: this.rulePack?.version ?? '—',
        totalChars: this.rulePack?.totalChars ?? 0,
        files: (this.rulePack?.files ?? []).map(file => ({
          id: file.id,
          path: file.path,
          role: file.role,
          order: file.order,
          version: file.version,
          chars: file.chars,
          lines: file.lines,
          sha256: file.sha256,
          missing: file.missing,
          problem: file.problem,
          expectedSha256: file.expectedSha256,
        })),
        modes: Object.keys(this.rulePack?.modes ?? {}),
        modeList: this.rulePack?.modeList ?? [],
        profile: this.rulePolicy,
        effectiveProfile: this.effectiveRulePolicy ?? this.rulePolicy,
        manifestSha256: this.rulePack?.manifestSha256 ?? null,
        expectedManifestSha256: this.rulePack?.expectedManifestSha256 ?? null,
        expectedPack: this.rulePack?.expectedId ?? null,
        issue: this.rulePack?.issue ?? null,
        modeIssues: this.rulePack?.modeIssues ?? {},
        seedIssue: this.rulePack?.seedIssue ?? null,
        // M14-N5：最近一次请求的闸门身份判定，供作者判断是否退回兼容模式。
        requestIdentity: this.ruleIdentity ?? null,
      },
      cards: this.listCards(),
      bindings: this.listBindings(),
      bindingFileIssue: this.bindingFileIssue,
    }
  }
}

/**
 * 自动调度的挂载点。
 *
 * 实测可用的宿主接口（详见技术附录）：
 *   session/event  turn/end（data.turn、data.reason.kind）→ 一轮结束
 *   agent/status   idle → 空闲结算计时；running → 撤掉计时
 *   agent/disposed 会话销毁/故事切换 → 只落盘待处理窗口
 *   llm/stream     实际请求 → 作者点名追问的提前排队（observeEvidenceRequest 内）
 *
 * 这些回调里没有任何 await 模型：turn/end 只做一次入账 + 一次到期判断。
 */
export function installAutopilot(ctx, service, overrides = {}) {
  if (typeof ctx?.on !== 'function') return null
  const config = autopilotConfig({
    enabled: process.env.SEKAI_SCHEDULER_DISABLED !== '1',
    // M1 弹性触发：every=下界(minRounds)，maxRounds=强制上界，batchAgeMs=5–7 轮的批次年龄阈值。
    // 环境变量：SEKAI_SCHEDULER_EVERY / SEKAI_SCHEDULER_MAX_ROUNDS / SEKAI_BATCH_AGE_MS。
    // batchAgeMs=0 会退化为 M0 的"够 every 轮就触发"，供回归与显式配置使用。
    every: Number(process.env.SEKAI_SCHEDULER_EVERY ?? 5),
    maxRounds: Number(process.env.SEKAI_SCHEDULER_MAX_ROUNDS ?? 8),
    batchAgeMs: Number(process.env.SEKAI_BATCH_AGE_MS ?? 180000),
    idleGraceMs: Number(process.env.SEKAI_IDLE_GRACE_MS ?? 120000),
    resumeDelayMs: Number(process.env.SEKAI_RESUME_DELAY_MS ?? 5000),
    maxAttempts: Number(process.env.SEKAI_MAX_ATTEMPTS ?? 2),
    cooldownBaseMs: Number(process.env.SEKAI_COOLDOWN_BASE_MS ?? 20000),
    maxConcurrent: Number(process.env.SEKAI_MAX_CONCURRENT ?? 1),
    callTimeoutMs: Number(process.env.SEKAI_SEMANTIC_TIMEOUT_MS ?? 240000),
    ...overrides,
  })
  const autopilot = new SemanticAutopilot({
    host: service.autopilotHost(),
    config,
    log: line => {
      // 调度日志跟着故事目录走（便于按故事审计）；无法定位故事时落到全局日志。
      const storyId = line.storyId ?? null
      if (storyId) appendQueueLog(service.storyDir(storyId), line)
      try { service.ctx?.logger?.debug?.('roleplay-lab autopilot: %s', JSON.stringify(line)) } catch {}
    },
  })
  service.autopilot = autopilot

  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'turn/end' || event?.data?.reason?.kind !== 'completed') return
    try {
      const recorded = service.recordTurnFromSession(session, event)
      if (recorded?.entry && !recorded.deduped) {
        // recordTurn 内部已经 noteTurn；这里只补审计。
        appendQueueLog(service.storyDir(recorded.entry.storyId), {
          at: new Date().toISOString(), kind: 'auto-recorded', storyId: recorded.entry.storyId,
          eventId: recorded.entry.id, turnId: recorded.entry.turnId, sessionId: String(session?.id ?? ''),
        })
      }
    } catch (error) {
      try {
        appendQueueLog(service.dataDir, { at: new Date().toISOString(), kind: 'auto-record-failed', error: String(error?.message ?? error) })
      } catch {}
    }
  })

  ctx.on('agent/status', payload => {
    const status = payload?.status
    const sessionId = String(payload?.agent?.id ?? payload?.agent?.session?.id ?? '')
    if (sessionId === '') return
    try {
      if (status === 'idle') autopilot.noteIdle(sessionId)
      else if (status === 'running') autopilot.noteBusy(sessionId)
    } catch (error) {
      ctx.logger?.warn?.('roleplay-lab: 空闲结算登记失败: %s', error instanceof Error ? error.message : error)
    }
  })

  ctx.on('agent/disposed', payload => {
    try { autopilot.noteDisposed(String(payload?.agent?.id ?? '')) } catch {}
  })

  const recovered = autopilot.start()
  ctx.logger?.info?.('roleplay-lab 自动调度已就绪（every=%d，maxRounds=%d，batchAge=%dms，idle=%dms，恢复=%d 个故事）', config.every, config.maxRounds, config.batchAgeMs, config.idleGraceMs, recovered.length)
  return autopilot
}

/** 注册 /x-rp-lab 回环 HTTP 接口；返回宿主 webServer 的注销函数。 */
export function registerRoutes(ctx, service) {
  return ctx.webServer.register({
    kind: 'prefix',
    path: '/x-rp-lab',
    handler: async (req, res) => {
      if (!isLoopback(req)) {
        sendJson(res, 403, { error: 'loopback only' })
        return
      }
      try {
        await route(req, res, service)
      } catch (error) {
        if (error?.code === RULE_INTEGRITY_CODE) {
          sendJson(res, 422, { refused: true, code: error.code, error: error.message, detail: error.detail })
          return
        }
        sendJson(res, error?.code === 'E_WORLD_VERSION_CONFLICT' ? 409 : 400, { error: error instanceof Error ? error.message : String(error) })
      }
    },
  })
}

/** M3-A：把「安全拒绝」输出为结构化 422，而不是当成普通参数错误吞掉。 */
async function nativeForkResponse(res, fn) {
  try {
    sendJson(res, 200, await fn())
  } catch (error) {
    if (error?.name === 'NativeForkRefusal') {
      sendJson(res, 422, { refused: true, code: error.code, error: error.message, detail: error.detail ?? {} })
      return
    }
    throw error
  }
}

async function route(req, res, service) {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const path = url.pathname.replace(/^\/x-rp-lab/, '') || '/'
  const method = req.method ?? 'GET'
  if (path === '/stories' && method === 'GET' && url.searchParams.get('state') === 'archived') {
    sendJson(res, 200, { stories: service.listStories(true).filter(story => story.archivedAt) })
    return
  }
  const purgeMatch = /^\/stories\/([^/]+)\/archive\/purge$/.exec(path)
  if (purgeMatch && method === 'POST') {
    const body = JSON.parse((await readBody(req)).toString('utf8'))
    sendJson(res, 200, await service.purgeArchivedStory(decodeURIComponent(purgeMatch[1]), body.title))
    return
  }
  const archiveAction = /^\/stories\/([^/]+)\/archive$/.exec(path)
  if (archiveAction && (method === 'POST' || method === 'DELETE')) {
    const storyId = decodeURIComponent(archiveAction[1])
    if (method === 'DELETE') {
      sendJson(res, 200, await service.restoreArchivedStory(storyId))
    } else {
      const body = JSON.parse((await readBody(req)).toString('utf8'))
      sendJson(res, 200, await service.archiveStory(storyId, body.title))
    }
    return
  }
  if (path === '/deletion-jobs' && method === 'GET') {
    sendJson(res, 200, { jobs: deletionJobs(service) })
    return
  }

  if (path === '/deletion-jobs' && method === 'POST') {
    const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
    if (body.confirm !== true || body.mode !== 'story-and-native') throw new Error('删除 SEKAI 故事及其原生对话需要单独明确确认。')
    sendJson(res, 200, prepareDeletion(service, { ...body, capabilities: deletionCapabilities(service.ctx) }))
    return
  }

  const deletionJobMatch = /^\/deletion-jobs\/([^/]+)$/.exec(path)
  if (deletionJobMatch && method === 'POST') {
    const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
    if (body.confirm !== true) throw new Error('请再次明确确认执行删除任务。')
    const current = deletionJobs(service).find(job => job.id === decodeURIComponent(deletionJobMatch[1]))
    if (!current) throw new Error('删除任务不存在。')
    if (current.status === 'blocked-capabilities') {
      sendJson(res, 409, { error: '必要的正式删除能力不齐，未执行任何破坏性操作。请启用完整能力后重新创建任务。', job: current })
      return
    }
    sendJson(res, 200, await executeDeletion(service, current.id, deletionHandlers(service)))
    return
  }

  const requestedStory = /^\/stories\/([^/]+)(?:\/|$)/.exec(path)
  if (requestedStory && service.archivedStories?.has(decodeURIComponent(requestedStory[1]))) {
    sendJson(res, 410, { error: '故事已归档，请在故事世界恢复后继续推演。' })
    return
  }
  const cardMatch = /^\/cards\/([^/]+)$/.exec(path)
  if (cardMatch && method === 'GET') {
    const card = service.cards.get(decodeURIComponent(cardMatch[1]))
    sendJson(res, card ? 200 : 404, card ?? { error: '角色卡不存在' })
    return
  }
  const initial = /^\/stories\/([^/]+)\/initial$/.exec(path)
  if (initial && method === 'PUT') {
    const input = JSON.parse((await readBody(req)).toString('utf8'))
    sendJson(res, 200, await service.updateInitialCasting(decodeURIComponent(initial[1]), input))
    return
  }

  const ensureSession = /^\/stories\/([^/]+)\/session$/.exec(path)
  if (ensureSession && method === 'POST') {
    const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
    if (body.workspaceId !== undefined && (typeof body.workspaceId !== 'string' || !SAFE_ID.test(body.workspaceId))) {
      throw new Error('工作区标识无效')
    }
    sendJson(res, 200, { binding: await service.ensureStorySession(decodeURIComponent(ensureSession[1]), body) })
    return
  }

  const sidebarMatch = /^\/sessions\/([^/]+)\/story-sidebar$/.exec(path)
  if (sidebarMatch && method === 'GET') {
    const sidebar = await service.storySidebar(decodeURIComponent(sidebarMatch[1]), url.searchParams.get('availability') === '1')
    sendJson(res, sidebar ? 200 : 404, sidebar ?? { error: '此会话没有可用的故事绑定' })
    return
  }

  const evidenceMatch = /^\/sessions\/([^/]+)\/evidence$/.exec(path)
  if (evidenceMatch && method === 'GET') {
    sendJson(res, 200, { meaning: 'captured-boundary-view-not-current-truth', evidence: service.evidenceForSession(decodeURIComponent(evidenceMatch[1])) })
    return
  }

  if (path === '/status' && method === 'GET') {
    sendJson(res, 200, { ...service.status(), ruleReadiness: service.ruleReadiness() })
    return
  }

  if (path === '/material-library' && method === 'GET') {
    sendJson(res, 200, { library: service.materialLibrary.status() })
    return
  }

  if (path === '/material-library/roots' && method === 'POST') {
    const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
    if (body.confirm !== true) { sendJson(res, 409, { error: '请明确授权一个资料目录。' }); return }
    sendJson(res, 200, { root: service.materialLibrary.authorize(body.path), library: service.materialLibrary.status() })
    return
  }

  const materialRootMatch = /^\/material-library\/roots\/([^/]+)$/.exec(path)
  if (materialRootMatch && method === 'DELETE') {
    sendJson(res, 200, { library: service.materialLibrary.revoke(decodeURIComponent(materialRootMatch[1])) })
    return
  }

  if (path === '/material-library/reindex' && method === 'POST') {
    sendJson(res, 200, { documents: service.materialLibrary.index().length, library: service.materialLibrary.status() })
    return
  }

  if (path === '/material-library/search' && method === 'GET') {
    sendJson(res, 200, { documents: service.materialLibrary.search({ query: url.searchParams.get('q') ?? '', kind: url.searchParams.get('kind') || null }) })
    return
  }

  const materialAdoptMatch = /^\/stories\/([^/]+)\/material-characters$/.exec(path)
  if (materialAdoptMatch && method === 'POST') {
    const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
    sendJson(res, 200, await service.adoptMaterial(decodeURIComponent(materialAdoptMatch[1]), body.documentId, body.sessionId, body.confirm === true))
    return
  }

  const materialReadMatch = /^\/material-library\/documents\/([^/]+)$/.exec(path)
  if (materialReadMatch && method === 'GET') {
    sendJson(res, 200, service.materialLibrary.read(decodeURIComponent(materialReadMatch[1]), url.searchParams.get('sha256') || null))
    return
  }

  if (path === '/rules/readiness' && method === 'GET') {
    sendJson(res, 200, { readiness: service.ruleReadiness() })
    return
  }

  if (path === '/rules/deploy-default' && method === 'POST') {
    const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
    if (body.confirm !== true) { sendJson(res, 409, { error: '必须由用户明确确认部署公共规则。' }); return }
    sendJson(res, 200, await service.deployDefaultRules())
    return
  }

  if (path === '/stories' && method === 'GET') {
    sendJson(res, 200, { stories: service.listStories() })
    return
  }

  if (path === '/journey/start' && method === 'POST') {
    const body = JSON.parse((await readBody(req)).toString('utf8'))
    sendJson(res, 200, await service.prepareJourney(body))
    return
  }

  if (path === '/stories' && method === 'POST') {
    const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
    sendJson(res, 200, await service.createStory(body))
    return
  }

  // M10-4：故事级前置剧情。作者唯一写通道；模型正文、结算与候选都没有写入口。
  const prologueMatch = /^\/stories\/([^/]+)\/prologue$/.exec(path)
  if (prologueMatch && method === 'GET') {
    sendJson(res, 200, { prologue: service.prologueView(decodeURIComponent(prologueMatch[1])) })
    return
  }
  if (prologueMatch && method === 'PUT') {
    const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
    sendJson(res, 200, await service.updatePrologue(decodeURIComponent(prologueMatch[1]), body.text))
    return
  }

  const branchMatch = /^\/stories\/([^/]+)\/branch$/.exec(path)
  if (branchMatch && method === 'POST') {
    const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
    sendJson(res, 200, await service.branchStory(decodeURIComponent(branchMatch[1]), body))
    return
  }

  const journeyRetry = /^\/stories\/([^/]+)\/journey$/.exec(path)
  if (journeyRetry && method === 'POST') {
    const { workspaceId } = JSON.parse((await readBody(req)).toString('utf8'))
    sendJson(res, 200, await service.resumeJourney(decodeURIComponent(journeyRetry[1]), workspaceId))
    return
  }
  const storyMatch = /^\/stories\/([^/]+)$/.exec(path)
  if (storyMatch && method === 'GET') {
    const bundle = service.getStory(decodeURIComponent(storyMatch[1]))
    if (!bundle) {
      sendJson(res, 404, { error: '故事不存在' })
      return
    }
    sendJson(res, 200, {
      story: bundle.story,
      opening: service.openingView(bundle.story),
      initialEdit: await service.storyEditPolicy(decodeURIComponent(storyMatch[1])),
      state: {
        chars: bundle.state.chars,
        sha256: bundle.state.sha256,
        version: bundle.story.stateVersion ?? 1,
        text: bundle.state.raw,
      },
      scene: bundle.scene,
      snapshots: bundle.snapshots,
    })
    return
  }

  const stateMatch = /^\/stories\/([^/]+)\/state$/.exec(path)
  if (stateMatch && method === 'PUT') {
    const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
    sendJson(res, 200, await service.updateState(decodeURIComponent(stateMatch[1]), body.text))
    return
  }

  const sceneMatch = /^\/stories\/([^/]+)\/scene$/.exec(path)
  if (sceneMatch && method === 'PUT') {
    const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
    sendJson(res, 200, await service.updateScene(decodeURIComponent(sceneMatch[1]), body.scene ?? body))
    return
  }

  const modeMatch = /^\/stories\/([^/]+)\/mode$/.exec(path)
  if (modeMatch && method === 'PUT') {
    const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
    sendJson(res, 200, await service.updateMode(decodeURIComponent(modeMatch[1]), String(body.mode ?? '')))
    return
  }

  const authorControlMatch = /^\/stories\/([^/]+)\/author-control$/.exec(path)
  if (authorControlMatch && method === 'PUT') {
    const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
    sendJson(res, 200, await service.updateAuthorControl(decodeURIComponent(authorControlMatch[1]), body.aliases))
    return
  }

  const viewpointMatch = /^\/stories\/([^/]+)\/viewpoint$/.exec(path)
  if (viewpointMatch && method === 'PUT') {
    const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
    sendJson(res, 200, await service.updateViewpoint(decodeURIComponent(viewpointMatch[1]), String(body.cardId ?? '')))
    return
  }

  const checkMatch = /^\/stories\/([^/]+)\/check$/.exec(path)
  if (checkMatch && method === 'POST') {
    const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
    sendJson(res, 200, service.checkText(decodeURIComponent(checkMatch[1]), body.text ?? ''))
    return
  }

  // ── 事实层：账本 / 候选 / 认知 ────────────────────────────────────────────

  const turnsMatch = /^\/stories\/([^/]+)\/turns$/.exec(path)
  if (turnsMatch && method === 'POST') {
    sendJson(res, 410, { error: '原生宿主完成轮次后自动入账；该接口已停止接受客户端正文' })
    return
  }

  const factsMatch = /^\/stories\/([^/]+)\/facts$/.exec(path)
  if (factsMatch && method === 'GET') {
    const limit = Number(url.searchParams.get('limit')) || 40
    sendJson(res, 200, service.factsView(decodeURIComponent(factsMatch[1]), { limit }))
    return
  }

  // 低频语义整理：显式入口，不在每轮生成里隐式调用。
  const semanticPassMatch = /^\/stories\/([^/]+)\/semantic\/pass$/.exec(path)
  if (semanticPassMatch && method === 'POST') {
    const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
    sendJson(res, 200, await service.semanticPass(decodeURIComponent(semanticPassMatch[1]), { query: String(body.query ?? ''), trigger: body.trigger ?? null }))
    return
  }

  const semanticQueueMatch = /^\/stories\/([^/]+)\/semantic\/queue$/.exec(path)
  if (semanticQueueMatch && method === 'GET') {
    const storyId = decodeURIComponent(semanticQueueMatch[1])
    if (!service.storyMeta(storyId)) throw new Error('故事不存在')
    sendJson(res, 200, service.autopilot ? service.autopilot.snapshot(storyId) : { error: '调度未启用' })
    return
  }

  const semanticViewMatch = /^\/stories\/([^/]+)\/semantic$/.exec(path)
  if (semanticViewMatch && method === 'GET') {
    sendJson(res, 200, service.semanticView(decodeURIComponent(semanticViewMatch[1])))
    return
  }
  const ledgerMatch = /^\/stories\/([^/]+)\/ledger$/.exec(path)
  if (ledgerMatch) {
    const storyId = decodeURIComponent(ledgerMatch[1])
    if (method === 'GET') {
      const limit = Number(url.searchParams.get('limit')) || 40
      sendJson(res, 200, service.ledgerView(storyId, { limit }))
      return
    }
    if (method === 'POST') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
      sendJson(res, 200, service.appendAuthorEvent(storyId, body))
      return
    }
  }

  const retractMatch = /^\/stories\/([^/]+)\/ledger\/([^/]+)\/retract$/.exec(path)
  if (retractMatch && method === 'POST') {
    const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
    sendJson(res, 200, service.retractFact(
      decodeURIComponent(retractMatch[1]),
      decodeURIComponent(retractMatch[2]),
      body,
    ))
    return
  }

  const proposalsMatch = /^\/stories\/([^/]+)\/proposals$/.exec(path)
  if (proposalsMatch) {
    const storyId = decodeURIComponent(proposalsMatch[1])
    if (method === 'GET') {
      const { proposals, corrupt } = listProposals(service.storyDir(storyId))
      sendJson(res, 200, { proposals, corrupt })
      return
    }
    if (method === 'POST') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
      sendJson(res, 200, service.createProposal(storyId, body))
      return
    }
  }

  const proposalDecisionMatch = /^\/stories\/([^/]+)\/proposals\/([^/]+)\/decision$/.exec(path)
  if (proposalDecisionMatch && method === 'POST') {
    const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
    sendJson(res, 200, await service.resolveProposal(
      decodeURIComponent(proposalDecisionMatch[1]),
      decodeURIComponent(proposalDecisionMatch[2]),
      body,
    ))
    return
  }

  const knowledgeMatch = /^\/stories\/([^/]+)\/knowledge$/.exec(path)
  if (knowledgeMatch && method === 'GET') {
    sendJson(res, 200, { knowledge: service.knowledgeView(decodeURIComponent(knowledgeMatch[1])) })
    return
  }

  const authorityMatch = /^\/stories\/([^/]+)\/authority-audit$/.exec(path)
  if (authorityMatch && method === 'GET') {
    sendJson(res, 200, {
      audit: service.authorityAudit(decodeURIComponent(authorityMatch[1]), {
        limit: Number(url.searchParams.get('limit')) || 20,
      }),
    })
    return
  }

  const inspectorMatch = /^\/stories\/([^/]+)\/inspector$/.exec(path)
  if (inspectorMatch && method === 'GET') {
    sendJson(res, 200, {
      inspector: service.inspectStory(decodeURIComponent(inspectorMatch[1]), {
        sessionId: url.searchParams.get('sessionId') ?? undefined,
      }),
    })
    return
  }

  const memoryMatch = /^\/stories\/([^/]+)\/memory$/.exec(path)
  if (memoryMatch && method === 'GET') {
    sendJson(res, 200, {
      memory: service.memoryView(decodeURIComponent(memoryMatch[1]), {
        query: url.searchParams.get('q') ?? undefined,
        sessionId: url.searchParams.get('sessionId') ?? undefined,
      }),
    })
    return
  }

  const rebuildMatch = /^\/stories\/([^/]+)\/knowledge\/rebuild$/.exec(path)
  if (rebuildMatch && method === 'POST') {
    sendJson(res, 200, { knowledge: service.rebuildStoryKnowledge(decodeURIComponent(rebuildMatch[1])) })
    return
  }

  const extractMatch = /^\/stories\/([^/]+)\/extract-events$/.exec(path)
  if (extractMatch && method === 'POST') {
    const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
    sendJson(res, 200, await service.extractEventCandidates(decodeURIComponent(extractMatch[1]), body))
    return
  }

  const abMatch = /^\/stories\/([^/]+)\/ab-turn$/.exec(path)
  if (abMatch && method === 'POST') {
    const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
    sendJson(res, 200, await service.abTurn(decodeURIComponent(abMatch[1]), body))
    return
  }

  const settleMatch = /^\/stories\/([^/]+)\/settle$/.exec(path)
  if (settleMatch && method === 'POST') {
    const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
    sendJson(res, 200, await service.settleStory(decodeURIComponent(settleMatch[1]), body))
    return
  }

  const assetsMatch = /^\/stories\/([^/]+)\/assets$/.exec(path)
  if (assetsMatch && method === 'GET') {
    sendJson(res, 200, { assets: service.assetStatus(decodeURIComponent(assetsMatch[1])) })
    return
  }

  // M9：世界常识。GET 只读总览 + 本拍激活诊断；PUT 是**唯一**写通道（回环闸门已在外层）。
  // 正文、结算候选、语义子 Agent 都没有这条路径，与 `PUT /scene` 的权限模型同构。
  const worldMatch = /^\/stories\/([^/]+)\/world$/.exec(path)
  if (worldMatch) {
    const storyId = decodeURIComponent(worldMatch[1])
    if (method === 'GET') {
      sendJson(res, 200, { world: service.worldStatus(storyId) })
      return
    }
    if (method === 'PUT') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
      sendJson(res, 200, await service.updateWorld(storyId, body.world ?? body, body.expectedVersion))
      return
    }
  }

  const assetTypeMatch = /^\/stories\/([^/]+)\/assets\/([^/]+)$/.exec(path)
  if (assetTypeMatch && method === 'PUT') {
    const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
    sendJson(res, 200, {
      assets: await service.updateAsset(
        decodeURIComponent(assetTypeMatch[1]),
        decodeURIComponent(assetTypeMatch[2]),
        body,
      ),
    })
    return
  }

  const sceneDesignsMatch = /^\/stories\/([^/]+)\/scene-designs$/.exec(path)
  if (sceneDesignsMatch && method === 'GET') {
    sendJson(res, 200, { sceneDesigns: service.sceneDesignStatus(decodeURIComponent(sceneDesignsMatch[1])) })
    return
  }

  const sceneDesignMatch = /^\/stories\/([^/]+)\/scene-designs\/([^/]+)$/.exec(path)
  if (sceneDesignMatch && method === 'PUT') {
    const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
    sendJson(res, 200, {
      sceneDesigns: await service.updateSceneDesign(
        decodeURIComponent(sceneDesignMatch[1]),
        decodeURIComponent(sceneDesignMatch[2]),
        body,
      ),
    })
    return
  }

  const bodyCardsMatch = /^\/stories\/([^/]+)\/body-cards$/.exec(path)
  if (bodyCardsMatch && method === 'GET') {
    sendJson(res, 200, { bodyCards: service.bodyCardStatus(decodeURIComponent(bodyCardsMatch[1])) })
    return
  }  const bodyCardMatch = /^\/stories\/([^/]+)\/body-cards\/([^/]+)$/.exec(path)
  if (bodyCardMatch && method === 'PUT') {
    const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
    sendJson(res, 200, {
      bodyCards: await service.updateBodyCard(
        decodeURIComponent(bodyCardMatch[1]),
        decodeURIComponent(bodyCardMatch[2]),
        body,
      ),
    })
    return
  }

  if (path === '/bindings' && method === 'GET') {
    sendJson(res, 200, { bindings: service.listBindings() })
    return
  }

  const bindMatch = /^\/bindings\/([^/]+)$/.exec(path)
  if (bindMatch) {
    const sessionId = decodeURIComponent(bindMatch[1])
    if (method === 'GET') {
      sendJson(res, 200, { binding: service.getBinding(sessionId) })
      return
    }
    if (method === 'PUT') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
      sendJson(res, 200, { binding: await service.bind(sessionId, body.storyId) })
      return
    }
    if (method === 'DELETE') {
      sendJson(res, 200, { removed: await service.unbind(sessionId) })
      return
    }
  }

  // M3-A：SEKAI 主动发起 native fork 的内部回环入口（非 UI、非自动认领 hook）。
  if (path === '/native-fork/prepare' && method === 'POST') {
    const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
    await nativeForkResponse(res, () => service.prepareNativeFork(body))
    return
  }
  if (path === '/native-fork/claim' && method === 'POST') {
    const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
    await nativeForkResponse(res, () => service.claimNativeFork(body))
    return
  }
  if (path === '/native-fork/unclaimed' && method === 'POST') {
    const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
    await nativeForkResponse(res, () => service.noteUnclaimedFork(body))
    return
  }
  if (path === '/native-fork/discover' && method === 'GET') {
    const result = await discoverOfficialFork(service, url.searchParams.get('childSessionId') ?? '')
    sendJson(res, 200, { candidates: result.candidates, reason: result.reason, checkedParents: result.checkedParents ?? 0 })
    return
  }

  if (path === '/native-fork/adopt-official' && method === 'POST') {
    const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
    const parent = await sessionRecord(service.ctx, body.parentSessionId)
    const child = await sessionRecord(service.ctx, body.childSessionId)
    if (!parent || !child || child.session.isSeeded !== true) throw new Error('官方父子会话或 seeded 切点无法核验。')
    const childEvents = child.events ?? child.live.snapshotEvents()
    const atSeq = Number(body.atSeq)
    if (!childEvents.slice(0, (child.inheritedEventCount ?? child.live?.inheritedEventCount)).some(event => event.seq === atSeq)) throw new Error('宿主分支切点不在子会话继承历史中。')
    const inspected = inspectOfficialFork(service, { ...body, parent, child, atSeq })
    if (inspected.existing) { sendJson(res, 200, inspected); return }
    const result = await service.nativeForks.adoptOfficial({
      parentSessionId: body.parentSessionId, childSessionId: body.childSessionId,
      parentStoryId: inspected.parentStoryId ?? inspected.parentStory?.id,
      inheritedEventCount: child.inheritedEventCount ?? child.live?.inheritedEventCount,
      atSeq, preparedAt: child.session.createdAt ?? Date.now(),
      verify: async () => {
        const checked = inspectOfficialFork(service, { ...body, parent: await sessionRecord(service.ctx, body.parentSessionId), child: await sessionRecord(service.ctx, body.childSessionId), atSeq })
        if (!['ready', 'confirmation-required'].includes(checked.status)) throw new Error('官方分支来源或恢复证据已变化。')
      },
    }, () => restoreOfficialFork(service, { ...body, parent, child, atSeq }))
    sendJson(res, 200, result)
    return
  }

  if (path === '/native-fork/status' && method === 'GET') {
    sendJson(res, 200, service.nativeForkStatus())
    return
  }
  if (path === '/native-fork/bindings' && method === 'GET') {
    sendJson(res, 200, { bindings: service.listNativeForkBindings() })
    return
  }
  const nativeForkMatch = /^\/native-fork\/bindings\/([^/]+)$/.exec(path)
  if (nativeForkMatch && method === 'GET') {
    sendJson(res, 200, { binding: service.getNativeForkBinding(decodeURIComponent(nativeForkMatch[1])) })
    return
  }

  const injectionMatch = /^\/injection\/([^/]+)$/.exec(path)
  if (injectionMatch && method === 'GET') {
    const sessionId = decodeURIComponent(injectionMatch[1])
    const parts = service.promptParts(sessionId)
    sendJson(res, 200, {
      bound: parts !== null,
      meta: parts?.meta ?? null,
    })
    return
  }

  const memoryQueryMatch = /^\/sessions\/([^/]+)\/memory-query$/.exec(path)
  if (memoryQueryMatch && method === 'PUT') {
    const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
    sendJson(res, 200, service.setMemoryQuery(decodeURIComponent(memoryQueryMatch[1]), body.query))
    return
  }

  const presetMatch = /^\/sessions\/([^/]+)\/preset$/.exec(path)
  if (presetMatch && method === 'GET') {
    sendJson(res, 200, service.sessionPreset(decodeURIComponent(presetMatch[1])))
    return
  }

  if (path === '/reload' && method === 'POST') {
    service.reloadRules()
    service.reloadCards()
    await service.withBindingWrite(() => service.reloadBindings())
    service.reloadNativeForkBindings()
    service.assets.clear()
    sendJson(res, 200, service.status())
    return
  }

  sendJson(res, 404, { error: `未知接口: ${method} ${path}` })
}

export async function apply(ctx, config = {}) {
  // Await before Service's constructor publishes its synchronous domain API.
  // The current plugin fiber owns the private registration and its disposal.
  const handle = await ctx.sessionProjections.register(contextProjection)
  ctx.fiber.assertActive()
  const service = new RoleplayLabService(ctx, config, session => handle.stateOf(session))
  await service.start()
  installSessionSendBoundary(ctx, service)
  installOfficialForkAutomation(ctx, service)
  installRuleIntegrityBoundary(ctx, service)
  // M5-D：唯一可靠的受控停用入口是 Entry.update({disabled:true}) 触发的
  // 插件 fiber Unload。只有 entry 显式 disabled 才是“停用”；Profile 关闭、
  // 插件被移除或进程崩溃都不写退休事件（见 deactivation.js 的 LIMITS）。
  ctx.effect(() => async () => {
    service.stopSemanticWork()
    let disabled = false
    try { disabled = ctx.fiber?.entry?.disabled === true } catch { disabled = false }
    if (!disabled) return
    try { await service.deactivate('controlled-disable') }
    catch (error) { ctx.logger?.warn?.('roleplay-lab 受控停用失败：%s', String(error?.message ?? error)) }
  }, 'roleplay-lab.deactivation')
  // M5-E：干净关闭标记。只在本 fiber 仍挂在 loader 树上且不是显式停用时
  // 才写 clean=true；移除、崩溃或受控停用都会留下非 clean 状态，供下次启动
  // 触发全量启动重检。
  ctx.effect(() => () => {
    try { service.writeLifecycleShutdown(ctx.fiber?.entry ?? null) }
    catch (error) { ctx.logger?.warn?.('roleplay-lab 生命周期收尾失败：%s', String(error?.message ?? error)) }
  }, 'roleplay-lab.lifecycle')
  // 只读探针：本轮先量出宿主真实可用的生命周期事件，再决定调度挂点。
  if (process.env.SEKAI_LIFECYCLE_LOG) installLifecycleProbe(ctx, 'roleplay-lab')
  installAutopilot(ctx, service)
  const disposeRoutes = registerRoutes(ctx, service)
  // webServer.register 只返回注销函数，不自动随 fiber 释放；显式挂在 fiber 上，
  // 否则重新启用时会因重复 prefix 路由而启动失败（M5-D 宿主实测发现）。
  ctx.effect(() => () => {
    try { disposeRoutes() }
    catch (error) { ctx.logger?.warn?.('roleplay-lab 路由注销失败：%s', String(error?.message ?? error)) }
  }, 'roleplay-lab.routes')
  ctx.logger?.info?.('roleplay-lab 已就绪（数据目录：%s）', service.dataDir)
}
