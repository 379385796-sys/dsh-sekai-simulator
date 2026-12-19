/**
 * Stable-identity plugin admission for roleplay-lab sessions.
 *
 * The author's default is a small allow-list of packages that may contribute
 * memory / prompt helpers. Package identity is the stable package name; it is
 * never derived from a version, install directory, entry id, or display name.
 *
 * Admission is layered because the host does not tag every contribution with
 * its originating package:
 *   1. prompt sections/contexts can be filtered by their known names;
 *   2. tools can be hidden from the roleplay agent scope by tool name;
 *   3. plugin messages carry a source and are filtered at pre-step and again
 *      at the model dispatch boundary.
 *
 * Contributions that carry no package identity (for example a global fetch or
 * a stream interceptor) cannot be attributed by this module. The policy file
 * and the report must keep that boundary explicit.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export const ADMISSION_FILE = 'plugin-admission.json'

export const DEFAULT_ALLOWED_PACKAGES = Object.freeze([
  'billion-context',
  'dsh-prompt-inject',
  'dsh-ai-exporter',
])

/**
 * 只有这个确切的包身份是 SEKAI 自身；@local/ 命名空间下的其他本地包
 * 仍是第三方，必须按稳定包名走默认准入名单或作者显式 allow。
 */
export const SEKAI_PACKAGE_NAME = '@local/dsh-sekai-simulator'
export const HOST_PACKAGE_PREFIX = '@deepseek-ai/'

/**
 * SEKAI 自有的当前上下文帧与退休标记来源（与 context-lifecycle.js 的
 * CONTEXT_SOURCE / RETIRED_SOURCE 一致）。它们由插件自身生成并已通过上下文
 * 生命周期校验，不属于第三方贡献；默认准入不得把它们当作未授权插件消息。
 * 这里不 import context-lifecycle.js，避免纯准入模块被宿主运行时依赖污染。
 */
export const OWN_MESSAGE_SOURCES = Object.freeze([
  'roleplay-lab/context',
  'roleplay-lab/context-retired',
])

/**
 * Stable package rules. Adding a package here lets the admission layer remove
 * its known sections, tools, and messages while keeping every rule versionless.
 */
export const KNOWN_PACKAGES = Object.freeze({
  'dsh-mnemon': Object.freeze({
    sectionPrefixes: ['mnemon:'],
    toolPrefixes: ['mnemon_'],
    sourceKinds: ['dsh-mnemon'],
  }),
  'dsh-prompt-inject': Object.freeze({
    sectionPrefixes: ['user:prompt-inject'],
    toolPrefixes: [],
    sourceKinds: ['dsh-prompt-inject'],
  }),
})

const EMPTY = Object.freeze({ sections: [], contexts: [], messages: 0 })

function strings(value) {
  if (!Array.isArray(value)) return []
  return value.filter((item) => typeof item === 'string' && item.trim() !== '').map((item) => item.trim())
}

function readRawPolicy(dataDir) {
  if (typeof dataDir !== 'string' || dataDir.trim() === '') return { raw: {}, errors: [], unusable: false }
  try {
    const raw = JSON.parse(readFileSync(join(dataDir, ADMISSION_FILE), 'utf8'))
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      return { raw: {}, errors: [ADMISSION_FILE + ' 必须是一个 JSON 对象；已按不允许任何第三方包处理。'], unusable: true }
    }
    return { raw, errors: [], unusable: false }
  } catch (error) {
    if (error && error.code === 'ENOENT') return { raw: {}, errors: [], unusable: false }
    return { raw: {}, errors: [ADMISSION_FILE + ' 无法读取；已按不允许任何第三方包处理：' + String(error?.message ?? error)], unusable: true }
  }
}

/**
 * 读取并归一化作者策略。未知键忽略。allow 省略时用默认三项；显式空数组表示
 * 不允许任何第三方包；类型错误按最窄的空集合处理并给出诊断。
 * 损坏配置永远不会放宽准入。
 */
export function readAdmissionPolicy(dataDir) {
  const { raw, errors: readErrors, unusable } = readRawPolicy(dataDir)
  const errors = [...readErrors]
  const hasAllow = Object.hasOwn(raw, 'allow')
  const allow = strings(raw.allow)
  const deny = strings(raw.deny)
  if (hasAllow && !Array.isArray(raw.allow)) errors.push(ADMISSION_FILE + ' 的 allow 必须是稳定包名数组；已按不允许任何第三方包处理。')
  // 配置不可读/损坏时按显式空集合处理：默认三项只适用于"配置文件缺席"或省略 allow。
  const allowed = new Set(unusable ? [] : hasAllow ? allow : DEFAULT_ALLOWED_PACKAGES)
  for (const name of deny) allowed.delete(name)
  return Object.freeze({
    allowedPackages: Object.freeze([...allowed]),
    deniedPackages: Object.freeze(deny),
    allowedSet: allowed,
    errors: Object.freeze(errors),
    explicitPromptPrefixes: Object.freeze(strings(raw.promptPrefixes)),
    explicitToolPrefixes: Object.freeze(strings(raw.toolPrefixes)),
  })
}

function packageRules(policy) {
  const sections = []
  const tools = []
  for (const [name, rule] of Object.entries(KNOWN_PACKAGES)) {
    if (policy.allowedSet.has(name)) continue
    sections.push(...rule.sectionPrefixes)
    tools.push(...rule.toolPrefixes)
  }
  return {
    sections: [...new Set([...sections, ...policy.explicitPromptPrefixes])],
    tools: [...new Set([...tools, ...policy.explicitToolPrefixes])],
  }
}

export function isPackageAllowed(policy, name) {
  return typeof name === 'string' && policy.allowedSet.has(name)
}

/** True when a prompt section/context name belongs to a blocked contribution. */
export function shouldDropPromptName(policy, name) {
  if (typeof name !== 'string') return false
  return packageRules(policy).sections.some((prefix) => name.startsWith(prefix) || name === prefix.replace(/:$/, ''))
}

/** Return only tools whose names survive the admission policy. */
export function filterToolNames(policy, names) {
  const prefixes = packageRules(policy).tools
  return (Array.isArray(names) ? names : []).filter((name) => {
    if (typeof name !== 'string') return false
    return !prefixes.some((prefix) => name.startsWith(prefix) || name === prefix.replace(/_$/, ''))
  })
}

/** Tools that the policy rejects and that are currently present. */
export function deniedToolNames(policy, names) {
  const all = Array.isArray(names) ? names.filter((name) => typeof name === 'string') : []
  const kept = new Set(filterToolNames(policy, all))
  return all.filter((name) => !kept.has(name))
}

/** Filter a system-prompt assembly without touching SEKAI or host sections. */
export function filterPromptAssembly(policy, assembly) {
  if (!assembly || typeof assembly !== 'object') return { assembly, ...EMPTY }
  const sections = Array.isArray(assembly.sections)
    ? assembly.sections.filter((section) => !shouldDropPromptName(policy, section?.name))
    : assembly.sections
  const contexts = Array.isArray(assembly.contexts)
    ? assembly.contexts.filter((context) => !shouldDropPromptName(policy, context?.name))
    : assembly.contexts
  const removedSections = Array.isArray(assembly.sections) ? assembly.sections.length - (sections?.length ?? 0) : 0
  const removedContexts = Array.isArray(assembly.contexts) ? assembly.contexts.length - (contexts?.length ?? 0) : 0
  return {
    assembly: removedSections + removedContexts > 0 ? { ...assembly, sections, contexts } : assembly,
    sections: Array.isArray(assembly.sections)
      ? assembly.sections.filter((section) => shouldDropPromptName(policy, section?.name)).map((section) => section.name ?? '(unnamed)')
      : [],
    contexts: Array.isArray(assembly.contexts)
      ? assembly.contexts.filter((context) => shouldDropPromptName(policy, context?.name)).map((context) => context.name ?? '(unnamed)')
      : [],
    messages: 0,
  }
}

/** A plugin message is admitted only when its identified package is allowed. */
export function shouldDropMessageSource(policy, source) {
  if (source === null || typeof source !== 'object') return false
  const explicitPlugin = typeof source.plugin === 'string' && source.plugin.trim() !== ''
  const kind = typeof source.kind === 'string' ? source.kind : ''
  const pluginKind = kind.startsWith('plugin:')
  const ids = []
  if (explicitPlugin) ids.push(source.plugin.trim())
  // `kind: 'plugin:<pkg>'` carries the stable package name after the prefix.
  // The prefixed form itself is never a package identity and must not be
  // tested against the allow-list (otherwise whitelisted packages are dropped).
  if (pluginKind) {
    if (!explicitPlugin) ids.push(kind.slice('plugin:'.length))
  } else if (!explicitPlugin && kind !== '' && kind !== 'plugin') {
    ids.push(kind)
  }
  if (ids.length === 0) return false
  for (const id of ids) {
    if (policy.deniedPackages.includes(id)) return true
    // 自有上下文帧不是第三方贡献：默认放行（显式 deny 已在上方优先处理）。
    if (OWN_MESSAGE_SOURCES.includes(id)) continue
    // 宿主官方命名空间与 SEKAI 自身确切身份不是第三方准入目标；
    // @local/ 下其他本地构建仍按包名走准入名单（显式 deny 始终优先）。
    if (id === SEKAI_PACKAGE_NAME || id.startsWith(HOST_PACKAGE_PREFIX)) continue
    const explicit = explicitPlugin || pluginKind
    const packageLooking = explicit || id.startsWith('dsh-') || id.startsWith('mnemon:') || id.includes('.') || id.includes('/')
    // Bare kinds that are neither explicit plugin sources nor package-looking
    // defaults name host runtimes (user/tool/runtime-context). All package /
    // plugin sources must be on the stable-name allow-list, unless the author
    // explicitly adds that package to the allow list.
    if (packageLooking && !policy.allowedSet.has(id)) return true
  }
  return false
}

/** Filter a pre-step message list. Returns the original array when unchanged. */
export function filterInjectedMessages(policy, messages) {
  if (!Array.isArray(messages)) return { messages, removed: 0 }
  let removed = 0
  const kept = messages.filter((message) => {
    if (message && shouldDropMessageSource(policy, message.source)) {
      removed += 1
      return false
    }
    return true
  })
  return removed > 0 ? { messages: kept, removed } : { messages, removed: 0 }
}

/** Filter a model request in place. Never changes durable session history. */
export function filterRequestMessages(policy, request) {
  if (!request || typeof request !== 'object' || !Array.isArray(request.messages)) return 0
  const { messages, removed } = filterInjectedMessages(policy, request.messages)
  if (removed === 0) return 0
  try {
    request.messages = messages
  } catch (error) {
    // 已识别出禁止消息却无法移除时不能静默放行：抛出带 code 的拒绝，
    // 由 llm/stream 边界只拒绝这次 SEKAI 请求，不影响其他 Agent。
    const failure = new Error(`出站请求不可变，无法移除 ${removed} 条未授权插件消息：${error?.message ?? error}`)
    failure.code = 'E_ADMISSION_IMMUTABLE_REQUEST'
    throw failure
  }
  return removed
}

export function admissionDiagnostics(policy, dataDir) {
  return {
    file: join(dataDir ?? '', ADMISSION_FILE),
    allowedPackages: [...policy.allowedPackages],
    deniedPackages: [...policy.deniedPackages],
    promptPrefixes: packageRules(policy).sections,
    toolPrefixes: packageRules(policy).tools,
    errors: [...policy.errors],
    unattributable: '全局 fetch、模型流拦截与其他无包名来源的第三方注入无法按包归因；本项目只承诺拦截可归因的段落、上下文、工具和消息。',
  }
}
