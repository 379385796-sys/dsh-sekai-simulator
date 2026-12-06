import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { executeDeletion, prepareDeletion } from '../deletion.js'
import { deletionCapabilities, deletionHandlers } from '../deletion-adapters.js'

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'sekai-delete-')); t.after(() => rmSync(root, { recursive: true, force: true }))
  const dataDir = join(root, 'data'); const storyId = 'story-safe'
  mkdirSync(join(dataDir, 'stories', storyId), { recursive: true })
  writeFileSync(join(dataDir, 'stories', storyId, 'story.json'), JSON.stringify({ id: storyId, title: 'Synthetic', deletedAt: 1 }))
  return { service: { dataDir, listBindings: () => [{ storyId, sessionId: 'session-safe' }], listStories: () => [], storyDir: id => join(dataDir, 'stories', id), storyMeta: () => null }, storyId }
}

test('BETA2-D1 missing any required capability blocks before destructive work', async t => {
  const { service, storyId } = setup(t)
  const job = prepareDeletion(service, { storyId, confirmedTitle: 'Synthetic', capabilities: { storyDelete: true } })
  assert.equal(job.status, 'blocked-capabilities')
  assert.equal(job.resources.some(resource => resource.done), false)
  assert.equal((await executeDeletion(service, job.id, {})).status, 'blocked-capabilities')
})

test('BETA2-D2 failure is retryable and completed resources are not repeated', async t => {
  const { service, storyId } = setup(t)
  const job = prepareDeletion(service, { storyId, confirmedTitle: 'Synthetic', capabilities: { nativeDelete: true, memoryDelete: true, billionDelete: true, storyDelete: true } })
  const calls = []
  const handlers = Object.fromEntries(['nativeDelete', 'memoryDelete', 'billionDelete', 'storyDelete'].map(kind => [kind, async resource => { calls.push(resource.kind); if (resource.kind === 'native-session' && calls.length === 1) throw new Error('transient') }]))
  handlers.verify = async () => true
  assert.equal((await executeDeletion(service, job.id, handlers)).status, 'failed-retryable')
  assert.equal((await executeDeletion(service, job.id, handlers)).status, 'completed')
  assert.equal(calls.filter(kind => kind === 'sekai-story').length, 1)
})

test('BETA2-D3 real adapter boundaries delete only synthetic session scope and verify all resources', async t => {
  const { service, storyId } = setup(t)
  const records = new Map([
    ['own', { id: 'own', scope: 'session:session-safe', content: 'synthetic' }],
    ['global', { id: 'global', scope: 'global', content: 'keep' }],
  ])
  const sessions = new Set(['session-safe'])
  const deletedNative = []
  const memory = {
    archivedSessionIds: () => [],
    list: async ({ scope }) => [...records.values()].filter(record => record.scope === scope),
    listSync: ({ scope }) => [...records.values()].filter(record => record.scope === scope),
    forget: async ({ id }) => { records.delete(id) },
    flushSync: () => {},
  }
  const billion = { deleteSession: async id => sessions.delete(id), listSessionIds: async () => [...sessions] }
  const ctx = {
    get: name => ({
      workspaceRegistry: { deleteSession: async id => { deletedNative.push(id); return { deleted: true } }, sessionKnown: async () => false },
      memory, billionContext: billion,
    })[name],
  }
  service.ctx = ctx
  service.purgeArchivedStory = async () => { rmSync(service.storyDir(storyId), { recursive: true }); service.listBindings = () => [] }
  assert.deepEqual(deletionCapabilities(ctx), { nativeDelete: true, memoryDelete: true, billionDelete: true, storyDelete: true })
  const job = prepareDeletion(service, { storyId, confirmedTitle: 'Synthetic', capabilities: deletionCapabilities(ctx) })
  const completed = await executeDeletion(service, job.id, deletionHandlers(service))
  assert.equal(completed.status, 'completed')
  assert.deepEqual(deletedNative, ['session-safe'])
  assert.equal(records.has('own'), false)
  assert.equal(records.get('global').content, 'keep')
  assert.equal(sessions.size, 0)
})

test('BETA2-D5 async false/throw/missing verifier never completes and retries do not repeat verified work', async t => {
  for (const mode of ['false', 'throw', 'missing']) {
    const { service, storyId } = setup(t)
    const job = prepareDeletion(service, { storyId, confirmedTitle: 'Synthetic', capabilities: { nativeDelete: true, memoryDelete: true, billionDelete: true, storyDelete: true } })
    const calls = []
    const handlers = Object.fromEntries(['nativeDelete', 'memoryDelete', 'billionDelete', 'storyDelete'].map(kind => [kind, async resource => calls.push(resource.kind)]))
    if (mode !== 'missing') handlers.verify = async resource => {
      if (resource.kind === 'native-session') return true
      if (mode === 'throw') throw new Error('verify failed')
      return false
    }
    const result = await executeDeletion(service, job.id, handlers)
    assert.equal(result.status, 'failed-retryable')
    assert.equal(result.resources[0].done, mode === 'missing' ? undefined : true)
    assert.equal(result.resources.slice(1).some(resource => resource.done), false)
    handlers.verify = async () => true
    assert.equal((await executeDeletion(service, job.id, handlers)).status, 'completed')
    assert.equal(calls.filter(kind => kind === 'native-session').length, 1)
  }
})

test('BETA2-D6 success without actual deletion, changed capabilities and concurrent execution are safe', async t => {
  const { service, storyId } = setup(t)
  const job = prepareDeletion(service, { storyId, confirmedTitle: 'Synthetic', capabilities: { nativeDelete: true, memoryDelete: true, billionDelete: true, storyDelete: true } })
  let exists = true
  const handlers = Object.fromEntries(['nativeDelete', 'memoryDelete', 'billionDelete', 'storyDelete'].map(kind => [kind, async () => {}]))
  handlers.verify = async resource => resource.kind === 'native-session' ? !exists : false
  assert.equal((await executeDeletion(service, job.id, handlers)).status, 'failed-retryable')
  assert.equal(job.resources.some(resource => resource.done), false)
  handlers.verify = async () => true
  let release
  const hold = new Promise(resolve => { release = resolve })
  const original = handlers.nativeDelete
  handlers.nativeDelete = async () => { exists = false; await hold }
  const first = executeDeletion(service, job.id, handlers)
  const second = executeDeletion(service, job.id, handlers)
  release()
  assert.equal((await first).status, 'completed')
  assert.equal((await second).status, 'completed')
  const { service: changed, storyId: other } = setup(t)
  const blocked = prepareDeletion(changed, { storyId: other, confirmedTitle: 'Synthetic', capabilities: { nativeDelete: true, memoryDelete: true, billionDelete: true, storyDelete: true } })
  const calls = []
  const failing = Object.fromEntries(['nativeDelete', 'memoryDelete', 'billionDelete', 'storyDelete'].map(kind => [kind, async resource => calls.push(resource.kind)]))
  failing.verify = async () => true
  failing.available = async capability => capability !== 'billionDelete'
  assert.equal((await executeDeletion(changed, blocked.id, failing)).status, 'failed-retryable')
  assert.equal(calls.includes('billion-session'), false)
})
test('BETA2-D4 unavailable Memory scope inspection and absent Billion service fail before destruction', async t => {
  const memory = { list: async () => [], listSync: () => [], forget: async () => {}, flushSync: () => {} }
  const base = { get: name => ({ workspaceRegistry: { deleteSession: async () => {} }, memory })[name] }
  assert.equal(deletionCapabilities(base).memoryDelete, false)
  assert.equal(deletionCapabilities({ get: () => undefined }).billionDelete, false)
  memory.archivedSessionIds = () => ['session-safe']
  const { service } = setup(t); service.ctx = { get: () => memory }
  await assert.rejects(() => deletionHandlers(service).memoryDelete({ id: 'session-safe' }), /归档会话/)
})
