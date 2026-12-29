#!/usr/bin/env node
// A06 release content scan (no third-party dependencies).
// Scans packaged text entries for private host paths, credentials and historical story/session IDs.
// The only historical story IDs allowed are the two that were already published in the v1.1.2 release
// package (release/local-dsh-sekai-simulator-1.1.2.tgz, package/CHANGELOG.md lines 67 and 559; copied
// verbatim into this repository's CHANGELOG.md). The two UUIDs below were published verbatim on the
// same two lines of that same v1.1.2 package. Any other story/session ID or UUID fails the scan.

export const PUBLIC_HISTORICAL_IDS = Object.freeze([
  { id: 'story-20261228014650-194c37', kind: 'story-id', source: 'v1.1.2 published tarball package/CHANGELOG.md line 67' },
  { id: 'e1190e4b-dcad-490c-9b26-92a9b2dbc5c8', kind: 'uuid', source: 'v1.1.2 published tarball package/CHANGELOG.md line 67' },
  { id: 'story-20261219075312-85affd', kind: 'story-id', source: 'v1.1.2 published tarball package/CHANGELOG.md line 559' },
  { id: 'cf812e5d-cf03-4507-ba75-9f341a0a0695', kind: 'uuid', source: 'v1.1.2 published tarball package/CHANGELOG.md line 559' },
])

const ALLOWED_ID_SET = new Set(PUBLIC_HISTORICAL_IDS.map((item) => item.id.toLowerCase()))

const TEXT_ENTRY = /\.(?:js|mjs|cjs|json|txt|md|yml|yaml)$/i

export const SCAN_RULES = [
  { kind: 'private-path', rule: 'windows-user-profile', pattern: /[A-Za-z]:[\\/]{1,2}Users[\\/]{1,2}[^\\/\s"'`<>|]+/gi },
  { kind: 'private-path', rule: 'windows-drive-user-path', pattern: /\b[A-Za-z]:[\\/](?:Users|Agent|Deepseek|Desktop|Documents|AppData)\b[^\s"'`<>|]*/gi },
  { kind: 'private-path', rule: 'workspace-marker', pattern: /Agent工作区|_SEKAI_v\d+|GPT_WORK_[A-Z_]+|release-candidates/gi },
  { kind: 'private-path', rule: 'appdata-path', pattern: /\bAppData[\\/](?:Local|Roaming)\b/gi },
  { kind: 'private-path', rule: 'posix-home-path', pattern: /\/(?:home|Users)\/[A-Za-z0-9._-]{2,}\//g },
  { kind: 'credential', rule: 'private-key-block', pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g },
  { kind: 'credential', rule: 'openai-style-key', pattern: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}\b/g },
  { kind: 'credential', rule: 'github-token', pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  { kind: 'credential', rule: 'aws-access-key-id', pattern: /\bAKIA[0-9A-Z]{16}\b/g },
  { kind: 'credential', rule: 'slack-token', pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { kind: 'credential', rule: 'bearer-token', pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{24,}=*/g },
  { kind: 'credential', rule: 'url-userinfo', pattern: /https?:\/\/[^/\s:@]+:[^/\s@]+@[^\s/]+/g },
  { kind: 'credential', rule: 'env-assignment-secret', pattern: /(?:DEEPSEEK|OPENAI|ANTHROPIC|GITHUB|GH|DSH|SEKAI)_(?:API_KEY|TOKEN|SECRET|PASSWORD)\s*[:=]\s*["'][^"'\s]{8,}["']/g },
  { kind: 'credential', rule: 'code-secret-literal', pattern: /(?:apiKey|api_key|accessToken|access_token|clientSecret|client_secret|secretKey|secret_key|password)\s*[:=]\s*["'][A-Za-z0-9_\-./+=]{12,}["']/g },
  { kind: 'historical-id', rule: 'story-id', pattern: /\bstory-\d{8,}-[0-9a-z]{4,}\b/gi },
  { kind: 'historical-id', rule: 'session-id', pattern: /\bsession-\d{8,}(?:-[0-9a-z]+)?\b/gi },
  { kind: 'historical-id', rule: 'uuid', pattern: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi },
]

function mask(value) {
  if (value.length <= 8) return value[0] + '…'
  return value.slice(0, 4) + '…' + value.slice(-2)
}

/** Scan one text entry. Returns { hits, allowed }. Line numbers are 1-based; credential matches are masked. */
export function scanReleaseText(name, text) {
  const hits = []
  const allowed = []
  const lines = text.split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    for (const { kind, rule, pattern } of SCAN_RULES) {
      pattern.lastIndex = 0
      for (const match of line.matchAll(pattern)) {
        const value = match[0]
        if (kind === 'historical-id') {
          const key = value.toLowerCase()
          if ((rule === 'story-id' || rule === 'uuid') && ALLOWED_ID_SET.has(key)) {
            allowed.push({ path: name, line: index + 1, kind, rule, value })
            continue
          }
        }
        hits.push({ path: name, line: index + 1, kind, rule, value: kind === 'credential' ? mask(value) : value })
      }
    }
  }
  return { hits, allowed }
}

/** Scan the regular-file contents of a tarball (Map<entryName, Buffer>). */
export function scanReleaseEntries(contents, { extraSecretValues = [] } = {}) {
  const hits = []
  const allowed = []
  let scannedEntries = 0
  for (const [name, bytes] of contents) {
    if (!TEXT_ENTRY.test(name)) continue
    scannedEntries += 1
    const text = bytes.toString('utf8')
    const result = scanReleaseText(name, text)
    hits.push(...result.hits)
    allowed.push(...result.allowed)
    for (const secret of extraSecretValues) {
      if (secret && secret.length >= 12 && text.includes(secret)) {
        hits.push({ path: name, line: 0, kind: 'credential', rule: 'process-env-secret-value', value: mask(secret) })
      }
    }
  }
  return { scannedEntries, hits, allowed }
}

/** Collect secret-like values from the build environment (never logged) to detect accidental leaks. */
export function envSecretValues(env = process.env) {
  const values = []
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string' || value.length < 12) continue
    if (/(?:API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|PASSWD|_KEY$)/i.test(key)) values.push(value)
  }
  return [...new Set(values)]
}
