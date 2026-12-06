import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context, Service } from '@deepseek-ai/cordis'
import { RoleplayLabService } from '../index.js'
import { executeDeletion, prepareDeletion } from '../deletion.js'
import { deletionHandlers } from '../deletion-adapters.js'

const timeout = (promise, label) => Promise.race([
  promise,
  new Promise((_, reject) => setTimeout(() => reject(new Error(`lock timeout: ${label}`)), 2500)),
])

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'sekai-real-deletion-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const ctx = new Context()
  const service = new RoleplayLabService(ctx, { dataDir: join(root, 'data'), ruleIntegrity: 'production-beta1' }, () => ({ active: [] }))
  await service.start()
  service.deployDefaultRules()
  const { story } = await service.createStory({ title: 'Synthetic', mode: 'pure', opening: { continuation: '', rawPrompt: '开始', sections: {}, files: [], settings: {}, attachments: [] } })
  const other = (await service.createStory({ title: 'Keep Other', mode: 'pure', opening: { continuation: '', rawPrompt: '保留', sections: {}, files: [], settings: {}, attachments: [] } })).story
  const source = join(root, '源角色卡.md')
  const external = join(root, '外部插件数据.json')
  writeFileSync(source, 'KEEP SOURCE')
  writeFileSync(external, '{"keep":true}')
  const sessionId = 'session-safe'
  class SessionQuery extends Service {
    constructor(ctx) { super(ctx, 'sessionQuery') }
    async readSession(id) { return id === sessionId ? { session: { id, agentPreset: 'roleplay-lab' }, events: [] } : null }
  }
  new SessionQuery(ctx)
  await service.withBindingWrite(() => service.persistBindings(new Map(service.bindings).set(sessionId, { sessionId, storyId: story.id }), service.pendingBindings, service.formerBindings))
  await service.archiveStory(story.id, story.title)
  let deleted = false
  let calls = 0
  const registry = {
    deleteSession: async id => { calls += 1; if (id !== sessionId) throw new Error('out of scope'); deleted = true; return { deleted: true } },
    sessionKnown: async () => !deleted,
  }
  class WorkspaceRegistry extends Service {
    constructor(ctx) { super(ctx, 'workspaceRegistry') }
    deleteSession(id) { return registry.deleteSession(id) }
    sessionKnown(id) { return registry.sessionKnown(id) }
  }
  new WorkspaceRegistry(ctx)
  const handlers = deletionHandlers(service)
  return { root, ctx, service, story, other, source, external, sessionId, registry, calls: () => calls }
}

test('BETA2-L1 real executeDeletion -> held story purge completes without reentrant deadlock and preserves unrelated data', async t => {
  const h = await fixture(t)
  const job = prepareDeletion(h.service, { storyId: h.story.id, confirmedTitle: 'Synthetic', mode: 'story-and-native', capabilities: { nativeDelete: true, storyDelete: true } })
  const completed = await timeout(executeDeletion(h.service, job.id, deletionHandlers(h.service)), 'full purge')
  assert.equal(completed.status, 'completed')
  assert.equal(h.calls(), 1)
  assert.equal(existsSync(h.service.storyDir(h.story.id)), false)
  assert.equal(existsSync(h.service.storyDir(h.other.id)), true)
  assert.equal(readFileSync(h.source, 'utf8'), 'KEEP SOURCE')
  assert.equal(readFileSync(h.external, 'utf8'), '{"keep":true}')
  assert.equal(h.service.formerBindings.get(h.sessionId), h.story.id)
  assert.equal((await executeDeletion(h.service, job.id, deletionHandlers(h.service))).status, 'completed')
  assert.equal(h.calls(), 1)
})

test('BETA2-L2 fork/restore contention and failure release use the same lock order', async t => {
  const h = await fixture(t)
  const order = []
  const original = h.service.nativeForks.withWrite.bind(h.service.nativeForks)
  h.service.nativeForks.withWrite = operation => original(() => { order.push('fork-lock'); return operation() })
  const fork = h.service.nativeForks.withWrite(async () => h.service.withBindingWrite(async () => { order.push('binding-lock') }))
  const purge = executeDeletion(h.service, prepareDeletion(h.service, { storyId: h.story.id, confirmedTitle: 'Synthetic', mode: 'story-and-native', capabilities: { nativeDelete: true, storyDelete: true } }).id, deletionHandlers(h.service))
  await timeout(Promise.all([fork, purge]), 'fork and full purge')
  assert.equal(h.calls(), 1)
  const failure = await fixture(t)
  const locked = failure.service.purgeArchivedStoryLocked.bind(failure.service)
  failure.service.purgeArchivedStoryLocked = async (...args) => { await locked(...args); throw new Error('after purge synthetic failure') }
  const failed = await executeDeletion(failure.service, prepareDeletion(failure.service, { storyId: failure.story.id, confirmedTitle: 'Synthetic', mode: 'story-and-native', capabilities: { nativeDelete: true, storyDelete: true } }).id, deletionHandlers(failure.service))
  assert.equal(failed.status, 'failed-retryable')
  await timeout(failure.service.withStoryWrite(failure.story.id, async () => {}), 'lock released after failure')
  await timeout(failure.service.withBindingWrite(async () => {}), 'binding released after failure')
})

test('BETA2-L3 partial native deletion with historical binding retries once and cold-restarts safely', async t => {
  const h = await fixture(t)
  const locked = h.service.purgeArchivedStoryLocked.bind(h.service)
  h.service.purgeArchivedStoryLocked = async () => { throw new Error('story failure before purge') }
  const job = prepareDeletion(h.service, { storyId: h.story.id, confirmedTitle: 'Synthetic', mode: 'story-and-native', capabilities: { nativeDelete: true, storyDelete: true } })
  const failed = await executeDeletion(h.service, job.id, deletionHandlers(h.service))
  assert.equal(failed.status, 'failed-retryable')
  assert.equal(failed.resources[0].done, true)
  assert.equal(h.service.bindings.has(h.sessionId), true)
  h.service.purgeArchivedStoryLocked = locked
  const finished = await timeout(executeDeletion(h.service, job.id, deletionHandlers(h.service)), 'partial retry with pending tombstone')
  assert.equal(finished.status, 'completed')
  assert.equal(h.calls(), 1)
  assert.equal(h.service.formerBindings.get(h.sessionId), h.story.id)
  const again = await executeDeletion(h.service, job.id, deletionHandlers(h.service))
  assert.equal(again.status, 'completed')
  assert.equal(h.calls(), 1)
})

test('BETA2-L4 unexpected binding blocks and lock remains usable after refusal', async t => {
  const h = await fixture(t)
  const job = prepareDeletion(h.service, { storyId: h.story.id, confirmedTitle: 'Synthetic', mode: 'story-and-native', capabilities: { nativeDelete: true, storyDelete: true } })
  await h.service.withBindingWrite(() => h.service.persistBindings(new Map(h.service.bindings).set('unexpected', { sessionId: 'unexpected', storyId: h.story.id }), h.service.pendingBindings, h.service.formerBindings))
  assert.equal(prepareDeletion(h.service, { storyId: h.story.id, confirmedTitle: 'Synthetic', mode: 'story-and-native', capabilities: { nativeDelete: true, storyDelete: true } }).id, job.id)
  await assert.rejects(() => executeDeletion(h.service, job.id, deletionHandlers(h.service)), /失效|范围/)
  assert.equal(h.calls(), 0)
  await timeout(h.service.restoreArchivedStory(h.story.id), 'restore after refusal')
  assert.equal(h.service.storyMeta(h.story.id).id, h.story.id)
})

test('BETA2-L5 restore versus deletion has one legal outcome and releases all locks', async t => {
  const h = await fixture(t)
  const job = prepareDeletion(h.service, { storyId: h.story.id, confirmedTitle: 'Synthetic', mode: 'story-and-native', capabilities: { nativeDelete: true, storyDelete: true } })
  const results = await timeout(Promise.allSettled([h.service.restoreArchivedStory(h.story.id), executeDeletion(h.service, job.id, deletionHandlers(h.service))]), 'restore deletion race')
  const restored = results[0].status === 'fulfilled'
  const deleted = results[1].status === 'fulfilled' && results[1].value.status === 'completed'
  assert.notEqual(restored, deleted)
  assert.equal(h.calls(), restored ? 0 : 1)
  assert.equal(existsSync(h.service.storyDir(h.story.id)), restored)
  await timeout(h.service.withStoryWrite(h.story.id, async () => {}), 'story lock reusable')
  await timeout(h.service.withBindingWrite(async () => {}), 'binding lock reusable')
})

test('BETA2-L6 persisted partial job resumes after service restart without deleting native session twice', async t => {
  const h = await fixture(t)
  const locked = h.service.purgeArchivedStoryLocked.bind(h.service)
  h.service.purgeArchivedStoryLocked = async () => { throw new Error('stop before restart') }
  const job = prepareDeletion(h.service, { storyId: h.story.id, confirmedTitle: 'Synthetic', mode: 'story-and-native', capabilities: { nativeDelete: true, storyDelete: true } })
  await executeDeletion(h.service, job.id, deletionHandlers(h.service))
  const restarted = new RoleplayLabService(new Context(), { dataDir: h.service.dataDir, ruleIntegrity: 'production-beta1' }, () => ({ active: [] }))
  await restarted.start()
  restarted.purgeArchivedStoryLocked = locked.bind(h.service)
  const resumed = await timeout(executeDeletion(restarted, job.id, deletionHandlers(restarted)), 'restart resume')
  assert.equal(resumed.status, 'failed-retryable', 'the new host must independently verify its own session registry')
  assert.equal(h.calls(), 1, 'already verified resource is never repeated across restart')
})
