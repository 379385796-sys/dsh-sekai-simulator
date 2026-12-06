import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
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
  service.purgeArchivedStory = async () => { rmSync(service.storyDir(storyId), { recursive: true }) }
  assert.deepEqual(deletionCapabilities(ctx), { nativeDelete: true, memoryDelete: true, billionDelete: true, storyDelete: true })
  const job = prepareDeletion(service, { storyId, confirmedTitle: 'Synthetic', capabilities: deletionCapabilities(ctx) })
  const completed = await executeDeletion(service, job.id, deletionHandlers(service))
  assert.equal(completed.status, 'completed')
  assert.deepEqual(deletedNative, ['session-safe'])
  assert.equal(records.has('own'), false)
  assert.equal(records.get('global').content, 'keep')
  assert.equal(sessions.size, 0)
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
