
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { loadRulePack, requireValidRules } from '../rule-pack.js'

const fixture = fileURLToPath(new URL('../../production-rules/', import.meta.url))
const cli = fileURLToPath(new URL('../deploy-production-rules.mjs', import.meta.url))
const names = ['manifest.json', ...JSON.parse(readFileSync(join(fixture, 'manifest.json'))).files.map(file => file.path)]

function setup(t) {
  const temp = realpathSync(tmpdir())
  const root = mkdtempSync(join(temp, 'sekai-n1-'))
  t.after(() => {
    const resolved = realpathSync(root)
    assert.equal(dirname(resolved), temp)
    assert.match(basename(resolved), /^sekai-n1-/)
    rmSync(resolved, { recursive: true })
  })
  const source = join(root, 'source')
  const data = join(root, 'isolated-home', 'roleplay-lab')
  mkdirSync(source)
  mkdirSync(data, { recursive: true })
  for (const name of names) copyFileSync(join(fixture, name), join(source, name))
  const deploy = (preload = '') => spawnSync(process.execPath, [
    ...(preload ? ['--import', 'data:text/javascript,' + encodeURIComponent(preload)] : []),
    cli, '--source', source, '--isolated-data-dir', data,
  ], { encoding: 'utf8' })
  return { source, data, target: join(data, 'rules'), deploy }
}

function successful(result) {
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout)
}

function refused(result, message) {
  assert.equal(result.status, 1, result.stderr)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, message)
}

function snapshot(path) {
  return readdirSync(path).sort().map(name => [name, readFileSync(join(path, name))])
}

test('fresh isolated deployment and identical repeat preserve all six original files', t => {
  const env = setup(t)
  const initial = successful(env.deploy())
  assert.equal(initial.status, 'deployed')
  assert.equal(initial.pack, 'author-production-beta1-2026-12-06')
  assert.equal(initial.manifestSha256, '9b61f05e106d4904aeea012cdc4a7d503884834833b6dea7437a263ad98092c2')
  const pack = loadRulePack(env.target, 'production-beta1')
  requireValidRules(pack, 'formal', true)
  requireValidRules(pack, 'pure', true)
  assert.deepEqual(snapshot(env.target), snapshot(env.source))
  assert.equal(successful(env.deploy()).status, 'unchanged')
  assert.deepEqual(snapshot(env.target), snapshot(env.source))
  assert.deepEqual(readdirSync(env.data), ['rules'])
})

for (const [id, mutate, reason] of [
  ['missing file', path => unlinkSync(join(path, names[1])), /missing/],
  ['corrupted file', path => writeFileSync(join(path, names[1]), 'damage'), /file-hash-mismatch/],
  ['wrong manifest hash', path => {
    const file = join(path, names[0])
    writeFileSync(file, Buffer.concat([readFileSync(file), Buffer.from(' ')]))
  }, /manifest-hash-mismatch/],
  ['wrong pack version', path => {
    const file = join(path, names[0])
    const manifest = JSON.parse(readFileSync(file))
    manifest.version = 'old'
    writeFileSync(file, JSON.stringify(manifest))
  }, /wrong-version/],
  ['missing manifest', path => unlinkSync(join(path, names[0])), /missing/],
  ['corrupted seed', path => writeFileSync(join(path, names[3]), 'damage'), /file-hash-mismatch/],
]) {
  test(id + ' refuses before writing target or staging', t => {
    const env = setup(t)
    mutate(env.source)
    refused(env.deploy(), reason)
    assert.deepEqual(readdirSync(env.data), [])
  })
}

test('existing different version survives deployment refusal byte-for-byte', t => {
  const env = setup(t)
  mkdirSync(env.target)
  for (const name of names) copyFileSync(join(env.source, name), join(env.target, name))
  const file = join(env.target, names[0])
  const manifest = JSON.parse(readFileSync(file))
  manifest.version = 'another-version'
  writeFileSync(file, JSON.stringify(manifest))
  const before = snapshot(env.target)
  refused(env.deploy(), /已有 rules/)
  assert.deepEqual(snapshot(env.target), before)
  assert.deepEqual(readdirSync(env.data), ['rules'])
})

test('a temporary second-file write failure leaves no published or staged files', t => {
  const env = setup(t)
  refused(env.deploy(`
    import fs from 'node:fs';
    import {syncBuiltinESMExports} from 'node:module';
    const write = fs.writeFileSync;
    let count = 0;
    fs.writeFileSync = (...args) => {
      if (++count === 2) throw new Error('injected temporary write failure');
      return write(...args);
    };
    syncBuiltinESMExports();
  `), /injected temporary write failure/)
  assert.deepEqual(readdirSync(env.data), [])
  assert.equal(successful(env.deploy()).status, 'deployed')
})

test('a late competing rules directory is preserved when publication fails', t => {
  const env = setup(t)
  const result = env.deploy(`
    import fs from 'node:fs';
    import {join} from 'node:path';
    import {syncBuiltinESMExports} from 'node:module';
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      fs.mkdirSync(to);
      fs.writeFileSync(join(to, 'manifest.json'), 'competing version');
      return rename(from, to);
    };
    syncBuiltinESMExports();
  `)
  refused(result, /rename/)
  assert.deepEqual(readdirSync(env.data), ['rules'])
  assert.deepEqual(snapshot(env.target), [['manifest.json', Buffer.from('competing version')]])
})

test('a failed post-publish read quarantines the published directory and reports failure', t => {
  const env = setup(t)
  refused(env.deploy(`
    import fs from 'node:fs';
    import {basename, dirname} from 'node:path';
    import {syncBuiltinESMExports} from 'node:module';
    const read = fs.readFileSync;
    fs.readFileSync = (path, ...args) => {
      if (typeof path === 'string' && basename(dirname(path)) === 'rules')
        throw new Error('injected target read failure');
      return read(path, ...args);
    };
    syncBuiltinESMExports();
  `), /已隔离.*injected target read failure/)
  const [quarantine] = readdirSync(env.data)
  assert.match(quarantine, /^\.rules-staging-/)
  assert.deepEqual(readdirSync(env.data), [quarantine])
  assert.deepEqual(snapshot(join(env.data, quarantine)), snapshot(env.source))
  assert.equal(successful(env.deploy()).status, 'deployed')
})
