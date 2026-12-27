import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const SCHEMA = 'sekai-material-library/1'
const TEXT_EXT = new Set(['.txt', '.md', '.markdown', '.json'])
const MAX_FILES = 5000
const MAX_BYTES = 400_000
const sha256 = value => createHash('sha256').update(value).digest('hex')
const norm = value => String(value ?? '').normalize('NFKC').replace(/\s+/gu, ' ').trim().toLowerCase()
const inside = (root, path) => {
  const rel = relative(root, path)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
}
const kindOf = name => {
  if (/(身体卡|body[ _-]*card)/iu.test(name)) return 'body'
  if (/(补充|supplement)/iu.test(name)) return 'supplement'
  if (/(时间|日历|年代|历法|calendar|timeline)/iu.test(name)) return 'time'
  if (/(世界|城市|地理|地点|原作|world|canon)/iu.test(name)) return 'world'
  return 'character'
}
const KIND_TOKEN = new Set(['角色卡', '身体卡', '角色补充', '身体补充', '角色资料', '身体资料', '角色设定', '身体设定', 'charactercard', 'bodycard', 'character', 'body', 'supplement'])
const KIND_PREFIX = /^(?:角色卡|身体卡|角色补充|身体补充|角色资料|身体资料|角色设定|身体设定|charactercard|bodycard|character|body|supplement)/u
const KIND_SUFFIX = /(?:角色卡|身体卡|角色补充|身体补充|角色资料|身体资料|角色设定|身体设定|charactercard|bodycard|character|body|supplement)$/u
const isKindToken = token => KIND_TOKEN.has(token)
// Cards are commonly named 角色卡_名字 / 名字_角色卡 / 名字-角色卡-v2 / Character Card - Shen Lan.
// The kind marker and any variant label behind it (v2, 旧版, A…) are naming noise, not identity.
const stem = name => {
  const base = norm(basename(name, extname(name))).replace(/character[\s_-]*card/gu, 'charactercard').replace(/body[\s_-]*card/gu, 'bodycard')
  const tokens = base.split(/[\s_\-·.]+/u).filter(Boolean)
  const marker = tokens.findIndex(isKindToken)
  let kept = marker < 0 ? tokens : (marker === 0 ? tokens.slice(1) : tokens.slice(0, marker))
  kept = kept.filter(token => !isKindToken(token))
  if (kept.length === 0) return ''
  let value = kept.join(' ')
  let previous = null
  while (previous !== value) {
    previous = value
    value = value.replace(KIND_PREFIX, '').replace(KIND_SUFFIX, '').replace(/^[\s_-]+|[\s_-]+$/gu, '')
  }
  return value
}
export const MATERIAL_LIBRARY_CORRUPT_CODE = 'E_MATERIAL_LIBRARY_CORRUPT'

export class MaterialLibrary {
  constructor(dataDir) {
    this.file = join(dataDir, 'material-library.json')
    this.data = { schema: SCHEMA, roots: [], documents: [] }
    this.lastRefreshAt = 0
    this.loadState = 'absent'
    this.loadError = null
    this.reload()
  }

  /**
   * 读取索引。文件不存在才是合法的空状态；文件存在但无法解析/schema 不符时
   * 记录为 corrupt，不能静默当成空索引，否则下一次授权/保存会覆盖原始文件。
   */
  reload() {
    if (!existsSync(this.file)) {
      this.loadState = 'absent'
      this.loadError = null
      return
    }
    try {
      const data = JSON.parse(readFileSync(this.file, 'utf8'))
      if (data?.schema !== SCHEMA || !Array.isArray(data.roots) || !Array.isArray(data.documents)) throw new Error('schema 或结构不是 sekai-material-library/1')
      this.data = data
      this.loadState = 'ok'
      this.loadError = null
    } catch (error) {
      this.loadState = 'corrupt'
      this.loadError = String(error?.message ?? error)
    }
  }

  /** 损坏状态下的本地阻断：不读取、不索引、不保存，保留原始损坏文件等待人工修复。 */
  assertHealthy() {
    if (this.loadState !== 'corrupt') return
    const error = new Error(`资料授权索引损坏（${this.file}）：${this.loadError ?? '无法解析'}；已拒绝读写，不会覆盖原始文件。请先备份并修复 material-library.json，或移走该文件后重启。`)
    error.code = MATERIAL_LIBRARY_CORRUPT_CODE
    throw error
  }

  save() {
    this.assertHealthy()
    mkdirSync(join(this.file, '..'), { recursive: true })
    const temp = `${this.file}.${process.pid}.tmp`
    writeFileSync(temp, JSON.stringify(this.data, null, 2) + '\n')
    renameSync(temp, this.file)
  }

  /**
   * 轻量失效检查：只比较目录元数据（路径/大小/mtime），有变化才重新索引。
   * force 供工具在复用检索结果前复核授权资料：重新读取正文并比对 sha256，
   * 覆盖“同大小且把 mtime 恢复原值”的更新，不改变其他调用方的节流。
   */
  refreshIfStale(maxAgeMs = 5000, { force = false } = {}) {
    this.assertHealthy()
    const now = Date.now()
    if (!force && now - this.lastRefreshAt < Math.max(1000, maxAgeMs)) return false
    this.lastRefreshAt = now
    if (force) {
      const roots = this.data.roots.filter(item => item.enabled)
      const before = JSON.stringify(this.data.documents)
      for (const root of roots) this.index(root.id)
      return JSON.stringify(this.data.documents) !== before
    }
    let changed = false
    for (const root of this.data.roots.filter(item => item.enabled)) {
      try {
        const realRoot = realpathSync(root.path)
        const seen = new Set()
        const walk = (dir, depth) => {
          if (depth > 12 || seen.size >= MAX_FILES) return
          for (const entry of readdirSync(dir, { withFileTypes: true })) {
            if (entry.name.startsWith('.')) continue
            const full = join(dir, entry.name)
            const stat = lstatSync(full)
            if (stat.isSymbolicLink()) continue
            if (entry.isDirectory()) walk(full, depth + 1)
            else if (entry.isFile() && TEXT_EXT.has(extname(entry.name).toLowerCase()) && stat.size <= MAX_BYTES) {
              seen.add(`${relative(realRoot, realpathSync(full)).replaceAll('\\', '/')}|${stat.size}|${stat.mtimeMs}`)
            }
          }
        }
        walk(realRoot, 0)
        const indexed = new Set(this.data.documents.filter(doc => doc.rootId === root.id)
          .map(doc => `${doc.relativePath}|${doc.size}|${doc.mtimeMs}`))
        if (seen.size !== indexed.size || [...seen].some(key => !indexed.has(key))) {
          this.index(root.id)
          changed = true
        }
      } catch {}
    }
    return changed
  }

  status() {
    this.refreshIfStale()
    return { roots: this.data.roots.map(({ id, path, addedAt, enabled }) => ({ id, path, addedAt, enabled })), documents: this.data.documents.length }
  }

  authorize(path) {
    this.assertHealthy()
    if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('资料目录必须为用户明确选择的绝对路径。')
    const root = realpathSync(path)
    const stat = lstatSync(root)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('资料目录必须是普通真实目录。')
    const existing = this.data.roots.find(item => item.path === root)
    if (existing) { existing.enabled = true; this.save(); this.index(existing.id); return existing }
    const record = { id: `root-${randomUUID().slice(0, 8)}`, path: root, addedAt: Date.now(), enabled: true }
    this.data.roots.push(record)
    this.save()
    this.index(record.id)
    return record
  }

  revoke(rootId) {
    this.assertHealthy()
    const root = this.data.roots.find(item => item.id === rootId)
    if (!root) throw new Error('授权目录不存在。')
    root.enabled = false
    this.save()
    return this.status()
  }

  index(rootId = null) {
    this.assertHealthy()
    const roots = this.data.roots.filter(root => root.enabled && (!rootId || root.id === rootId))
    const docs = []
    for (const root of roots) {
      const realRoot = realpathSync(root.path)
      const walk = (dir, depth) => {
        if (depth > 12 || docs.length >= MAX_FILES) return
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (entry.name.startsWith('.')) continue
          const full = join(dir, entry.name)
          const stat = lstatSync(full)
          if (stat.isSymbolicLink()) continue
          if (entry.isDirectory()) walk(full, depth + 1)
          else if (entry.isFile() && TEXT_EXT.has(extname(entry.name).toLowerCase()) && stat.size <= MAX_BYTES) {
            const rel = relative(realRoot, full).replaceAll('\\', '/')
            const real = realpathSync(full)
            if (!inside(realRoot, real)) continue
            const bytes = readFileSync(real)
            if (bytes.includes(0)) continue
            const text = bytes.toString('utf8')
            if (text.includes('\uFFFD')) continue
            docs.push({ id: `doc-${sha256(root.id + ':' + rel).slice(0, 20)}`, rootId: root.id, relativePath: rel, name: basename(rel), kind: kindOf(rel), stem: stem(rel), aliases: [], size: stat.size, mtimeMs: stat.mtimeMs, sha256: sha256(bytes) })
          }
        }
      }
      walk(realRoot, 0)
    }
    this.data.documents = [...this.data.documents.filter(doc => !roots.some(root => root.id === doc.rootId)), ...docs]
    this.save()
    return this.data.documents
  }

  search({ query = '', kind = null, limit = 30 } = {}) {
    this.refreshIfStale()
    const q = norm(query)
    if (!q) return []
    const terms = q.split(' ').filter(Boolean)
    return this.data.documents.filter(doc => {
      const root = this.data.roots.find(item => item.id === doc.rootId)
      if (!root?.enabled || (kind && doc.kind !== kind)) return false
      const text = norm([doc.relativePath, doc.name, doc.stem, ...doc.aliases].join(' '))
      return terms.every(term => text.includes(term))
    }).slice(0, Math.max(1, Math.min(30, limit))).map(doc => this.publicDoc(doc))
  }

  /**
   * 仅失效于用户已授权资料集合的确定性快照标识。用于会话内复用检索结果：
   * 新增/修改/撤销目录或文件都会改变标识，未生效的旧结果不会跨版本复用。
   */
  revision() {
    this.assertHealthy()
    const roots = this.data.roots.filter(root => root.enabled)
      .map(({ id, path }) => ({ id, path })).sort((a, b) => a.id.localeCompare(b.id))
    const enabled = new Set(roots.map(root => root.id))
    const documents = this.data.documents.filter(doc => enabled.has(doc.rootId))
      .map(({ id, rootId, relativePath, name, kind, stem: label, aliases, size, mtimeMs, sha256: digest }) => ({ id, rootId, relativePath, name, kind, stem: label, aliases, size, mtimeMs, sha256: digest }))
      .sort((a, b) => a.id.localeCompare(b.id))
    return sha256(JSON.stringify({ schema: SCHEMA, roots, documents }))
  }

  /** 检索未命中时的有界目录元数据；只含文件名/类别计数，不含文件正文或剧情事实。 */
  catalog({ kind = null, limit = 20 } = {}) {
    this.assertHealthy()
    const enabled = new Map(this.data.roots.filter(root => root.enabled).map(root => [root.id, root]))
    const docs = this.data.documents.filter(doc => enabled.has(doc.rootId))
    const counts = {}
    for (const doc of docs) counts[doc.kind] = (counts[doc.kind] ?? 0) + 1
    const eligible = kind ? docs.filter(doc => doc.kind === kind) : docs
    const names = [...new Set(eligible.map(doc => doc.name))].sort((a, b) => a.localeCompare(b)).slice(0, Math.max(0, Math.min(40, limit)))
    return { authorizedDocuments: docs.length, eligibleDocuments: eligible.length, byKind: counts, names, namesTruncated: names.length < new Set(eligible.map(doc => doc.name)).size }
  }

  publicDoc(doc) {
    const root = this.data.roots.find(item => item.id === doc.rootId)
    return { ...doc, rootEnabled: Boolean(root?.enabled), authority: 'external-reference-not-author-fact' }
  }

  read(documentId, expectedSha256 = null) {
    this.refreshIfStale()
    const doc = this.data.documents.find(item => item.id === documentId)
    const root = doc && this.data.roots.find(item => item.id === doc.rootId)
    if (!doc || !root?.enabled) throw new Error('资料不存在或目录授权已撤销。')
    if (expectedSha256 && expectedSha256 !== doc.sha256) throw new Error('资料版本与请求不一致，请重新检索。')
    const base = realpathSync(root.path)
    const candidate = resolve(base, doc.relativePath)
    const stat = lstatSync(candidate)
    if (!inside(base, candidate) || !stat.isFile() || stat.isSymbolicLink()) throw new Error('资料路径越权或包含链接，已拒绝。')
    const real = realpathSync(candidate)
    if (!inside(base, real)) throw new Error('资料真实路径越过授权目录。')
    const bytes = readFileSync(real)
    const currentSha = sha256(bytes)
    if (currentSha !== doc.sha256) throw new Error('文件已变化，请重新索引后再读取。')
    return { document: this.publicDoc(doc), text: bytes.toString('utf8'), readAt: Date.now() }
  }

  candidates({ character = '', kind = 'character', rootId = null } = {}) {
    this.refreshIfStale()
    const query = norm(character)
    if (!query) return []
    return this.data.documents.filter(doc => {
      if (doc.kind !== kind) return false
      const root = this.data.roots.find(item => item.id === doc.rootId)
      return root?.enabled && (!rootId || root.id === rootId) && norm(doc.stem) === query
    }).map(doc => this.publicDoc(doc))
  }

  readGroup(documentId) {
    const doc = this.data.documents.find(item => item.id === documentId)
    if (!doc) throw new Error('资料不存在。')
    const candidates = this.candidates({ character: doc.stem, kind: 'character', rootId: doc.rootId })
    if (candidates.length !== 1) return { status: 'confirmation-required', reason: 'character-identity-ambiguous', candidates }
    const character = candidates[0]
    const extras = ['body', 'supplement'].flatMap(kind => this.candidates({ character: character.stem, kind, rootId: doc.rootId }))
    if (extras.length > 2 || new Set(extras.map(extra => extra.kind)).size !== extras.length) return { status: 'confirmation-required', reason: 'associated-material-version-ambiguous', candidates: [character, ...extras] }
    return { status: 'unique', documents: [character, ...extras] }
  }

  materialConflict(document) {
    const character = document.kind === 'character' ? document : null
    if (!character) return null
    if (/(作者|玩家|主视角|第一人称|player|author|protagonist)/iu.test(`${document.name}\n${document.relativePath}`)) return 'author-control-ambiguous'
    return null
  }

  associate(documentIds = []) {
    this.assertHealthy()
    const docs = documentIds.map(id => this.data.documents.find(doc => doc.id === id)).filter(Boolean)
    const characters = docs.filter(doc => doc.kind === 'character').sort((a, b) => a.id.localeCompare(b.id))
    const extras = docs.filter(doc => doc.kind === 'body' || doc.kind === 'supplement').sort((a, b) => a.id.localeCompare(b.id))
    const ambiguous = []
    const links = []
    for (const extra of extras) {
      const matches = characters.filter(card => card.stem === extra.stem)
      if (matches.length === 1) links.push({ documentId: extra.id, role: matches[0].sha256 })
      else ambiguous.push({ documentId: extra.id, candidateIds: matches.map(card => card.id) })
    }
    return { links, ambiguous }
  }
}
