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
