#!/usr/bin/env node
// A06 source correspondence: maps every regular file in the release tarball back to the repository
// worktree bytes it was built from (path, bytes, sha256, match kind) and records the git baseline.
// No third-party dependencies. Usage:
//   node scripts/release-correspondence.mjs <tgz> [--repo <root>] [--out <file>] [--baseline <sha>]
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { listTarballEntries } from './tarball-entry-sha256.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function git(repo, args) {
  try {
    return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return null
  }
}

export function readGitInfo(repo, baseline) {
  const head = git(repo, ['rev-parse', 'HEAD'])
  if (!head) return { available: false, baseline, head: null, dirty: null, changedFiles: null }
  const status = git(repo, ['status', '--porcelain'])
  const changedFiles = status === null ? null : status.split(/\r?\n/).filter(Boolean).length
  return { available: true, baseline, head, dirty: changedFiles === null ? null : changedFiles > 0, changedFiles }
}

/**
 * Build the correspondence document from the tarball bytes and the current worktree.
 * Returns { correspondence, mismatches }. matching tolerates only the trailing-newline normalization
 * that pnpm pack applies to package/package.json.
 */
export function buildSourceCorrespondence(tgzPath, { repo = ROOT, baseline = '6b0c955', gitInfo = null } = {}) {
  const bytes = readFileSync(tgzPath)
  const entries = []
  const mismatches = []
  const contents = listTarballEntries(tgzPath)
  for (const [name, body] of [...contents.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
    const tarSha = sha256(body)
    if (!name.startsWith('package/')) {
      mismatches.push(`tarball entry outside package/: ${name}`)
      continue
    }
    const rel = name.slice('package/'.length)
    const local = join(repo, rel)
    if (!existsSync(local)) {
      mismatches.push(`worktree file missing for tarball entry: ${rel}`)
      entries.push({ path: name, source: rel, bytes: body.length, sha256: tarSha, sourceBytes: null, sourceSha256: null, match: 'missing-source' })
      continue
    }
    const current = readFileSync(local)
    let match = 'exact'
    if (!current.equals(body)) {
      if (rel === 'package.json' && current.toString('utf8').trimEnd() === body.toString('utf8').trimEnd()) match = 'pack-trailing-newline-normalized'
      else {
        match = 'mismatch'
        mismatches.push(`tarball content differs from worktree: ${rel}`)
      }
    }
    entries.push({ path: name, source: rel, bytes: body.length, sha256: tarSha, sourceBytes: current.length, sourceSha256: sha256(current), match })
  }
  const correspondence = {
    schema: 'sekai-source-correspondence/1',
    generatedAt: new Date().toISOString(),
    tarball: tgzPath.replace(/\\/g, '/').split('/').pop(),
    tarballBytes: bytes.length,
    tarballSha256: sha256(bytes),
    git: gitInfo ?? readGitInfo(repo, baseline),
    entryCount: entries.length,
    entries,
  }
  return { correspondence, mismatches }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  const valueOf = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null }
  const tgz = args.find((arg) => !arg.startsWith('--') && arg !== valueOf('--repo') && arg !== valueOf('--out') && arg !== valueOf('--baseline'))
  if (!tgz) {
    console.error('usage: node scripts/release-correspondence.mjs <tgz> [--repo <root>] [--out <file>] [--baseline <sha>]')
    process.exit(2)
  }
  const repo = valueOf('--repo') ? resolve(valueOf('--repo')) : ROOT
  const baseline = valueOf('--baseline') ?? process.env.SEKAI_RELEASE_GIT_BASELINE ?? '6b0c955'
  const { correspondence, mismatches } = buildSourceCorrespondence(resolve(tgz), { repo, baseline })
  if (mismatches.length) {
    console.error('FAIL: source correspondence mismatch')
    for (const line of mismatches) console.error('  - ' + line)
    process.exit(1)
  }
  const json = JSON.stringify(correspondence, null, 2) + '\n'
  const out = valueOf('--out')
  if (out) writeFileSync(resolve(out), json, 'utf8')
  else process.stdout.write(json)
}
