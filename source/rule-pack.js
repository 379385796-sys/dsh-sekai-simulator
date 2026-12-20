import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export const RULE_INTEGRITY_CODE = 'E_RULE_INTEGRITY'

const POLICIES = {
  'production-r3': {
    id: 'author-production-r3-2026-12-15',
    version: '2026-12-15.r3',
    manifestSha256: 'a58e24fe01d1a951ad31bfa5a6097041d26d325b337dbd0d8f85cb1e27dac1a7',
    required: { formal: ['formal'], pure: ['pure'] },
  },
  'production-r2': {
    id: 'author-production-r2-2026-12-15',
    version: '2026-12-15.r2',
    manifestSha256: '6ae0e0a65215d3b046f3e3cf5e03fd606967ba3b152c4803879075e92e21be07',
    required: { formal: ['formal'], pure: ['pure'] },
  },
  production: {
    id: 'author-production-2026-11-03',
    version: '2026-11-03',
    manifestSha256: 'b13f5b1ba4cbde23a0e89f6840921ecab6ccafda716fb8a04dd4164e295f0ece',
    required: { formal: ['general', 'calltable'], pure: ['pure-guide', 'pure-calltable'] },
  },
  // Beta 1 ships a new default pack but keeps the previous production identity
  // valid. Existing user data/config is never migrated or overwritten implicitly.
  'production-beta1': {
    id: 'author-production-beta1-2026-12-06',
    version: '2026-12-06-beta.1',
    manifestSha256: '9b61f05e106d4904aeea012cdc4a7d503884834833b6dea7437a263ad98092c2',
    required: { formal: ['general', 'calltable'], pure: ['pure-guide', 'pure-calltable'] },
  },
  'synthetic-test': {
    id: 'synthetic-formal-v1',
    version: '2026-11-03',
    manifestSha256: '14b8bb20a02bb96babbd1322343c5b94b2e24edb9b95910c98d7341146217bb3',
    required: { formal: ['core', 'calltable'], pure: ['pure-calltable', 'pure-guide'] },
    hashes: {
      core: '5bb6699ab13b20c9b91d8771065752881aad300fd5d8a15cc1284a4261f0896f',
      calltable: 'ae900cd0e1b8f25cd5d3001b4625f3df9c2ceef226a53e471317d6d596cc2c33',
      'pure-calltable': 'a9ff87ebb175796df08263d8e9b65d6e0fad350727b395cf7621c688a8e61167',
      'pure-guide': '89d1ecfec930fcca6f04f072e29ca6fa4384c1aadb5a2e3cebc08ddc729a4c702',
      'scene-seed': '2dcc379d9fe6fd65703a0cba239cc80a5adaa55a34adbe29d8d2a932acff001e',
    },
  },
}

export function ruleIntegrityPolicy(config) {
  if (config.ruleIntegrity !== undefined) return config.ruleIntegrity
  // Explicit opt-in for the Node regression suite. No test default in a live host.
  return process.env.NODE_TEST_CONTEXT && process.env.SEKAI_RULE_INTEGRITY_TEST === '1'
    ? 'synthetic-test'
    : null
}

// A bundle upgrade can replace an implicit `production` patch value with the new
// default. Preserve only a byte-verified official legacy deployment; corruption,
// unknown packs and explicit user policy choices never enter this fallback.
export const OFFICIAL_LEGACY_POLICIES = ['production-r2', 'production-beta1', 'production']

export function rulePolicyInfo(policy) {
  return typeof policy === 'string' && Object.hasOwn(POLICIES, policy)
    ? { profile: policy, id: POLICIES[policy].id, version: POLICIES[policy].version, manifestSha256: POLICIES[policy].manifestSha256 }
    : null
}

export function recognizedOfficialPack(dir, profiles = OFFICIAL_LEGACY_POLICIES) {
  for (const profile of profiles) {
    const pack = loadRulePack(dir, profile)
    if (!pack.issue && !pack.seedIssue && !pack.modeIssues.formal && !pack.modeIssues.pure) return { pack, profile }
  }
  return null
}

// A bundle upgrade may still carry the previous official deployment. Read it
// so old stories keep working, but mark it legacy in readiness: it is upgraded
// only by an explicit author action that backs up the old rules first. Corruption,
// unknown packs and explicit user policy choices never enter this fallback.
export function compatibleRulePack(dir, configuredPolicy) {
  const primary = loadRulePack(dir, configuredPolicy)
  if (primary.issue?.problem !== 'wrong-pack' || configuredPolicy !== 'production-r3') {
    return { pack: primary, policy: configuredPolicy }
  }
  const legacy = recognizedOfficialPack(dir)
  if (!legacy) return { pack: primary, policy: configuredPolicy }
  // Once the official legacy manifest is identified, retain its detailed file
  // diagnostics. A damaged official pack stays blocked by normal mode checks.
  return { pack: legacy.pack, policy: legacy.profile }
}

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function readBytes(dir, path) {
  try { return { bytes: readFileSync(join(dir, path)) } }
  catch (error) { return { failure: error.code === 'ENOENT' ? 'missing' : 'unreadable' } }
}

function loadFile(dir, entry, policy) {
  const { bytes, failure } = readBytes(dir, entry.path)
  const actual = bytes ? sha256(bytes) : null
  const expected = policy.hashes?.[entry.id] ?? entry.sha256
  let raw = ''
  let problem = failure ?? null
  if (bytes) {
    try { raw = utf8.decode(bytes) }
    catch { problem = 'invalid-utf8' }
    if (!problem && !raw.trim()) problem = 'empty'
    if (!problem && (!expected || actual !== expected)) problem = 'file-hash-mismatch'
  }
  return {
    id: entry.id,
    path: entry.path,
    role: entry.role ?? 'core',
    order: entry.order ?? 0,
    version: entry.version ?? policy.version,
    raw: problem ? '' : raw,
    chars: raw.length,
    lines: raw ? raw.split('\n').length : 0,
    sha256: actual,
    expectedSha256: expected ?? null,
    missing: failure === 'missing',
    problem,
  }
}

function section(file) {
  return `【文件：${file.id}｜版本 ${file.version}｜sha256:${file.sha256}｜字符数:${file.chars}】\n${file.raw}`
}

export function loadRulePack(dir, profile) {
  const policy = typeof profile === 'string' && Object.hasOwn(POLICIES, profile) ? POLICIES[profile] : null
  const pack = {
    id: 'missing', name: '规则包未通过完整性校验', version: '—', profile,
    manifestSha256: null, expectedId: policy?.id ?? null, expectedVersion: policy?.version ?? null,
    expectedManifestSha256: policy?.manifestSha256 ?? null,
    files: [], modes: {}, modeList: [], modeIssues: {}, seedText: '', totalChars: 0, issue: null,
  }
  const manifestPath = 'manifest.json'
  if (!policy) {
    pack.issue = { file: manifestPath, problem: 'policy-required' }
    return pack
  }
  const { bytes, failure } = readBytes(dir, manifestPath)
  if (failure) {
    pack.issue = { file: manifestPath, problem: failure }
    return pack
  }
  pack.manifestSha256 = sha256(bytes)
  let manifest
  try { manifest = JSON.parse(utf8.decode(bytes)) }
  catch {
    pack.issue = { file: manifestPath, problem: 'invalid-manifest' }
    return pack
  }
  pack.id = typeof manifest?.id === 'string' ? manifest.id : 'unknown'
  pack.version = typeof manifest?.version === 'string' ? manifest.version : '—'
  if (pack.id !== policy.id || pack.version !== policy.version || pack.manifestSha256 !== policy.manifestSha256) {
    const problem = pack.id !== policy.id ? 'wrong-pack'
      : pack.version !== policy.version ? 'wrong-version'
        : 'manifest-hash-mismatch'
    pack.issue = { file: manifestPath, problem }
    return pack
  }
  // Only the independently pinned manifest can name files or supply expected hashes.
  pack.name = manifest.name
  pack.files = [...manifest.files].sort((a, b) => a.order - b.order).map(entry => loadFile(dir, entry, policy))
  const files = new Map(pack.files.map(file => [file.id, file]))
  pack.totalChars = pack.files.reduce((sum, file) => sum + file.raw.length, 0)
  for (const mode of manifest.modes) {
    const include = mode.include.filter(id => id !== 'scene-seed')
    pack.modeList.push({ id: mode.id, name: mode.name, include })
    const required = policy.required[mode.id]
    if (!required || required.length !== include.length || !required.every((id, index) => include[index] === id)) {
      pack.modeIssues[mode.id] = { file: manifestPath, problem: 'invalid-mode-files' }
      continue
    }
    const issue = required.map(id => fileIssue(files.get(id), id)).find(Boolean)
    if (issue) pack.modeIssues[mode.id] = issue
    else pack.modes[mode.id] = include.map(id => section(files.get(id))).join('\n\n---\n\n')
  }
  const seed = files.get('scene-seed')
  pack.seedIssue = fileIssue(seed, 'scene-seed')
  if (!pack.seedIssue) pack.seedText = section(seed)
  return pack
}

function fileIssue(file, id) {
  if (!file) return { file: id, fileId: id, problem: 'file-id-missing' }
  if (!file.problem) return null
  return { file: file.path, fileId: id, problem: file.problem, expectedSha256: file.expectedSha256, actualSha256: file.sha256 }
}

export function ruleRefusal(pack, mode, seedRequired = false) {
  const modeIssue = Object.hasOwn(pack.modeIssues, mode) ? pack.modeIssues[mode] : null
  const issue = pack.issue ?? modeIssue ??
    (!Object.hasOwn(pack.modes, mode) ? { file: 'manifest.json', problem: 'unknown-mode' } : null) ??
    (seedRequired ? pack.seedIssue : null)
  return issue ? refusal(pack, mode, issue) : null
}

function refusal(pack, mode, issue) {
  const detail = {
    pack: pack.id, version: pack.version, mode, profile: pack.profile,
    expectedPack: pack.expectedId, expectedVersion: pack.expectedVersion,
    manifestSha256: pack.manifestSha256, expectedManifestSha256: pack.expectedManifestSha256,
    ...issue,
  }
  const reason = `SEKAI 规则完整性校验失败：包 ${pack.id}@${pack.version}（预期 ${pack.expectedId ?? '未配置'}@${pack.expectedVersion ?? '—'}），模式 ${mode}，文件 ${issue.file}，原因 ${issue.problem}`
  return { code: RULE_INTEGRITY_CODE, reason, detail }
}

export function requireValidRules(pack, mode, seedRequired) {
  const failure = ruleRefusal(pack, mode, seedRequired)
  if (failure) throw Object.assign(new Error(failure.reason), { code: failure.code, detail: failure.detail })
}

export function ruleRequestRefusal(pack, mode, seedRequired, messages) {
  const failure = ruleRefusal(pack, mode, seedRequired)
  if (failure) return failure
  const system = Array.isArray(messages) ? messages.findLast(message =>
    message?.role === 'system' && message.source?.kind === 'system-prompt' && message.content?.length > 0) : null
  const blocks = Array.isArray(system?.content) ? system.content : []
  const text = blocks.filter(block => block?.type === 'text').map(block => block.text).join('')
  // rc.4 trims each section edge in `renderPrompt`; pinned mode/seed blocks may
  // end with a newline, so compare section edges without trailing whitespace.
  const hasSection = block => {
    const edge = value => value.replace(/^\s+|\s+$/g, '')
    return `\n\n${edge(text)}\n\n`.includes(`\n\n${edge(block)}\n\n`)
  }
  if (!hasSection(pack.modes[mode])) {
    return refusal(pack, mode, {
      file: pack.modeList.find(item => item.id === mode).include.join(', '),
      problem: 'request-rules-mismatch',
    })
  }
  if (seedRequired && !hasSection(pack.seedText)) {
    return refusal(pack, mode, { file: 'scene-seed', problem: 'request-seed-mismatch' })
  }
  return null
}
