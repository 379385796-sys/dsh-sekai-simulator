import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { MaterialLibrary } from '../material-library.js'

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'sekai-materials-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'source'); const data = join(root, 'data')
  mkdirSync(source); mkdirSync(data)
  writeFileSync(join(source, '丽奈_角色卡.md'), '# 高坂丽奈\n\n## 目标\n- 真诚面对关系。\n')
  writeFileSync(join(source, '丽奈_身体卡.md'), '# 身体资料\n')
  writeFileSync(join(source, '原作时间线.txt'), '仅作外部参考。')
  const library = new MaterialLibrary(data)
  return { root, source, data, library }
}

test('BETA2-M1 persistent authorized index, same-stem association and read receipts', t => {
  const { library, source, data } = setup(t)
  const root = library.authorize(source)
  const cards = library.search({ query: '丽奈' })
  assert.equal(cards.length, 2)
  const association = library.associate(cards.map(doc => doc.id))
  assert.equal(association.links.length, 1)
  const body = cards.find(doc => doc.kind === 'body')
  const read = library.read(body.id)
  assert.match(read.text, /身体资料/)
  assert.equal(read.document.authority, 'external-reference-not-author-fact')
  const restored = new MaterialLibrary(data)
  assert.equal(restored.status().roots[0].id, root.id)
  assert.equal(restored.status().documents, 3)
  library.revoke(root.id)
  assert.throws(() => library.read(body.id), /撤销/)
})

test('BETA2-M2 traversal and symlinks are excluded; changed versions need reindex', t => {
  const { library, source, root } = setup(t)
  const secret = join(root, 'outside.txt'); writeFileSync(secret, 'outside')
  try { symlinkSync(secret, join(source, 'linked.txt')) } catch (error) {
    assert.equal(error.code, 'EPERM', 'Windows without symlink privilege cannot exercise this branch')
  }
  library.authorize(source)
  assert.equal(library.search({ query: 'linked' }).length, 0)
  const card = library.search({ query: '丽奈_角色卡' })[0]
  assert.throws(() => library.read(card.id, 'wrong-version'), /版本/)
  writeFileSync(join(source, '丽奈_角色卡.md'), '# changed')
  assert.throws(() => library.read(card.id), /重新索引/)
  library.index()
  assert.match(library.read(card.id).text, /changed/)
  assert.throws(() => library.authorize(join(source, '..', 'missing')), /ENOENT/)
})
test('BETA2-M5 prefix naming (角色卡_名字) and English cards resolve to one character stem', t => {
  const root = mkdtempSync(join(tmpdir(), 'sekai-materials-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'source'); const data = join(root, 'data')
  mkdirSync(source); mkdirSync(data)
  writeFileSync(join(source, '角色卡_沈岚.md'), '# 沈岚\n\n左腕有一道旧烫伤。\n')
  writeFileSync(join(source, '身体卡_沈岚.md'), '# 身体资料\n\n身高 168。\n')
  writeFileSync(join(source, '角色补充_沈岚.txt'), '补充：怕冷。\n')
  writeFileSync(join(source, 'Character Card - Shen Lan.md'), '# Shen Lan\n')
  writeFileSync(join(source, 'Body Card - Shen Lan.md'), '# Body\n')
  const library = new MaterialLibrary(data)
  library.authorize(source)
  const cards = library.search({ query: '沈岚' })
  assert.equal(cards.filter(doc => doc.kind === 'character').length, 1)
  assert.equal(cards.find(doc => doc.kind === 'character').stem, '沈岚')
  assert.equal(cards.find(doc => doc.kind === 'body').stem, '沈岚')
  const group = library.readGroup(cards.find(doc => doc.kind === 'character').id)
  assert.equal(group.status, 'unique')
  assert.equal(group.documents.length, 3)
  const english = library.search({ query: 'shen lan' })
  assert.equal(english.filter(doc => doc.kind === 'character').length, 1)
  assert.equal(english.find(doc => doc.kind === 'character').stem, 'shen lan')
})
test('BETA2-M6 authorized directory changes are picked up by the light refresh check', t => {
  const { library, source } = setup(t)
  library.authorize(source)
  assert.equal(library.search({ query: '沈岚' }).length, 0)
  writeFileSync(join(source, '角色卡_沈岚.md'), '# 沈岚\n\n左腕有一道旧烫伤。\n')
  library.lastRefreshAt = 0
  library.refreshIfStale(0)
  const found = library.search({ query: '沈岚' })
  assert.equal(found.length, 1)
  const before = found[0]
  writeFileSync(join(source, '角色卡_沈岚.md'), '# 沈岚\n\n左腕有一道旧烫伤。\n\n补充：2019 年冬。\n')
  library.lastRefreshAt = 0
  library.refreshIfStale(0)
  const updated = library.search({ query: '沈岚' })[0]
  assert.notEqual(updated.sha256, before.sha256)
  assert.throws(() => library.read(before.id, before.sha256), /版本与请求不一致/)
  assert.match(library.read(updated.id, updated.sha256).text, /2019 年冬/)
})
