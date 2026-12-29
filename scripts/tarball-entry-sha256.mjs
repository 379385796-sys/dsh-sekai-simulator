#!/usr/bin/env node
/**
 * 读取 tgz 内指定文件的原始字节并计算 SHA-256（无第三方依赖，支持 PAX 扩展头）。
 * release-lock 的 packageJsonSha256 指向发布包内 package/package.json 的打包后字节，
 * 因为 npm/pnpm pack 会对 package.json 做规范化序列化，与仓库源文件字节不同。
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { pathToFileURL } from 'node:url'

export function listTarballEntries(tgzPath) {
  const buf = gunzipSync(readFileSync(tgzPath))
  const contents = new Map()
  let paxPath = null
  for (let offset = 0; offset + 512 <= buf.length;) {
    const header = buf.subarray(offset, offset + 512)
    if (header.every(b => b === 0)) break
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '')
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '')
    const size = parseInt(header.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim() || '0', 8) || 0
    const type = String.fromCharCode(header[156] || 48)
    const body = buf.subarray(offset + 512, offset + 512 + size)
    const declared = prefix ? `${prefix}/${name}` : name
    if (type === 'x' || type === 'g' || type === 'L') {
      if (type === 'L') paxPath = body.toString('utf8').replace(/\0.*$/, '')
      else {
        let cursor = 0
        while (cursor < body.length) {
          const end = body.indexOf(0x0a, cursor)
          if (end < 0) break
          const record = body.subarray(cursor, end).toString('utf8')
          cursor = end + 1
          const space = record.indexOf(' ')
          if (space < 0) continue
          const pair = record.slice(space + 1)
          const eq = pair.indexOf('=')
          if (eq >= 0 && pair.slice(0, eq) === 'path') paxPath = pair.slice(eq + 1)
        }
      }
      offset += 512 + Math.ceil(size / 512) * 512
      continue
    }
    const full = paxPath ?? declared
    paxPath = null
    if (type === '0' || type === '\0') contents.set(full, body)
    offset += 512 + Math.ceil(size / 512) * 512
  }
  return contents
}

export function tarballEntrySha256(tgzPath, entryName = 'package/package.json') {
  const entries = listTarballEntries(tgzPath)
  const body = entries.get(entryName)
  if (!body) throw new Error(`tarball 缺少 ${entryName}`)
  return createHash('sha256').update(body).digest('hex')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , tgzPath, entryName] = process.argv
  if (!tgzPath) {
    console.error('usage: node scripts/tarball-entry-sha256.mjs <tgz> [entryName]')
    process.exit(2)
  }
  process.stdout.write(`${tarballEntrySha256(tgzPath, entryName || 'package/package.json')}\n`)
}
