import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { executeDeletion, prepareDeletion } from '../deletion.js'
import { deletionCapabilities, deletionHandlers } from '../deletion-adapters.js'

const input = storyId => ({ storyId, confirmedTitle: 'Synthetic', mode: 'story-and-native' })
const capabilities = { nativeDelete: true, storyDelete: true }
function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'sekai-delete-')); t.after(() => rmSync(root, { recursive: true, force: true }))
  const dataDir = join(root, 'data'); const storyId = 'story-safe'
  mkdirSync(join(dataDir, 'stories', storyId), { recursive: true })
  writeFileSync(join(dataDir, 'stories', storyId, 'story.json'), JSON.stringify({ id: storyId, title: 'Synthetic', deletedAt: 1 }))
  return { root, service: { dataDir, listBindings: () => [{ storyId, sessionId: 'session-safe' }], listStories: () => [], storyDir: id => join(dataDir, 'stories', id), storyMeta: () => null }, storyId }
}
const handlers = (calls = []) => Object.assign(Object.fromEntries(['nativeDelete', 'storyDelete'].map(kind => [kind, async resource => calls.push(resource.kind)])), { verify: async () => true })

test('BETA2-D1 missing native capability blocks before destructive work without plugin requirements', async t => {
  const { service, storyId } = setup(t)
  const job = prepareDeletion(service, { ...input(storyId), capabilities: { storyDelete: true } })
  assert.equal(job.status, 'blocked-capabilities')
  assert.deepEqual(job.resources.map(resource => resource.kind), ['native-session', 'sekai-story'])
  assert.equal(job.resources.some(resource => /memory|billion/.test(resource.kind)), false)
  assert.equal((await executeDeletion(service, job.id, {})).status, 'blocked-capabilities')
})

test('BETA2-D2 partial failure is retryable and never repeats verified resources or replaces the job', async t => {
  const { service, storyId } = setup(t)
  const job = prepareDeletion(service, { ...input(storyId), capabilities })
  const calls = []
  const deleting = handlers(calls)
  deleting.nativeDelete = async () => { throw new Error('transient') }
  assert.equal((await executeDeletion(service, job.id, deleting)).status, 'failed-retryable')
  const recovered = prepareDeletion(service, { ...input(storyId), capabilities })
  assert.equal(recovered.id, job.id)
  assert.equal((await executeDeletion(service, recovered.id, handlers(calls))).status, 'completed')
  assert.equal(calls.filter(kind => kind === 'native-session').length, 1)
  const { service: partial, storyId: later } = setup(t)
  const pending = prepareDeletion(partial, { ...input(later), capabilities })
  const partialHandlers = handlers()
  partialHandlers.verify = async resource => resource.kind === 'native-session'
  const failed = await executeDeletion(partial, pending.id, partialHandlers)
  assert.equal(failed.resources[0].done, true)
  partial.listBindings = () => []
  partialHandlers.verify = async () => true
  const reused = prepareDeletion(partial, { ...input(later), capabilities })
  await executeDeletion(partial, pending.id, partialHandlers)
  assert.notEqual(pending.id, job.id, 'independent synthetic jobs have distinct identities')
  assert.equal(reused.id, pending.id)
  assert.equal(reused.reused, true)
  assert.equal(reused.resources[0].done, true)
  assert.equal(reused.status, 'failed-retryable')
  const partialCalls = []
  const partialRetry = handlers(partialCalls)
  partialRetry.nativeDelete = async resource => { partialCalls.push(resource.kind); throw new Error('must not delete a verified session again') }
  await executeDeletion(partial, pending.id, partialRetry)
  assert.equal(partialCalls.filter(kind => kind === 'native-session').length, 0)
  assert.equal(partialCalls.filter(kind => kind === 'sekai-story').length, 0, 'completed job is read-only on repeated execution')
  assert.equal(calls.filter(kind => kind === 'sekai-story').length, 1)
})

test('BETA2-D3 real adapters delete only synthetic native/story resources and allow retirement tombstones', async t => {
  const { service, storyId, root } = setup(t)
  const external = join(root, 'external-plugin-data.json'); const source = join(root, '丽奈_身体卡.md')
  writeFileSync(external, '{"keep":true}'); writeFileSync(source, 'KEEP SOURCE')
  let forbiddenCalls = 0
  const sessions = new Set(['session-safe'])
  service.ctx = { get: name => name === 'workspaceRegistry' ? { deleteSession: async id => { sessions.delete(id); return { deleted: true } }, sessionKnown: async id => sessions.has(id) } : name === 'memory' || name === 'billionContext' ? { deleteSession: async () => { forbiddenCalls += 1 } } : undefined }
  service.formerBindings = new Map([['session-safe', storyId], ['session-other', 'story-other']])
  service.pendingBindings = new Map()
  service.nativeForks = { list: () => [] }
  service.purgeArchivedStory = async () => { rmSync(service.storyDir(storyId), { recursive: true }); service.listBindings = () => [] }
  assert.deepEqual(deletionCapabilities(service.ctx), { nativeDelete: true, storyDelete: true })
  const completed = await executeDeletion(service, prepareDeletion(service, { ...input(storyId), capabilities: deletionCapabilities(service.ctx) }).id, deletionHandlers(service))
  assert.equal(completed.status, 'completed')
  assert.equal(sessions.size, 0)
  assert.equal(forbiddenCalls, 0)
  assert.equal(readFileSync(external, 'utf8'), '{"keep":true}')
  assert.equal(readFileSync(source, 'utf8'), 'KEEP SOURCE')
  assert.equal(service.formerBindings.get('session-safe'), storyId)
})

test('BETA2-D5 async false/throw/missing verifier and false success never complete; retries are idempotent', async t => {
  for (const mode of ['false', 'throw', 'missing', 'fake-success']) {
    const { service, storyId } = setup(t)
    const job = prepareDeletion(service, { ...input(storyId), capabilities })
    const calls = []; const deleting = handlers(calls)
    if (mode === 'missing') delete deleting.verify
    else if (mode === 'throw') deleting.verify = async () => { throw new Error('verify failed') }
    else if (mode === 'false') deleting.verify = async () => false
    else deleting.verify = async resource => resource.kind === 'native-session'
    const failed = await executeDeletion(service, job.id, deleting)
    assert.equal(failed.status, 'failed-retryable', mode + ': ' + JSON.stringify(failed))
    assert.equal(failed.resources[0].done === true, mode === 'fake-success', 'only an explicitly true async verification may persist done')
    if (mode === 'fake-success') service.listBindings = () => []
    assert.equal(failed.resources[1].done, undefined)
    deleting.verify = async () => true
    assert.equal((await executeDeletion(service, job.id, deleting)).status, 'completed')
    const before = calls.length
    assert.equal((await executeDeletion(service, job.id, deleting)).status, 'completed')
    assert.equal(calls.length, before)
  }
})

test('BETA2-D7 restored/rebound/branched stories invalidate old jobs before any destructive handler', async t => {
  for (const mode of ['restored', 'rebound', 'branched', 'missing']) {
    const { service, storyId } = setup(t)
    const job = prepareDeletion(service, { ...input(storyId), capabilities })
    if (mode === 'restored') {
      const story = JSON.parse(readFileSync(join(service.storyDir(storyId), 'story.json'), 'utf8'))
      delete story.deletedAt
      writeFileSync(join(service.storyDir(storyId), 'story.json'), JSON.stringify(story))
    } else if (mode === 'rebound') service.listBindings = () => [{ storyId, sessionId: 'other-session' }]
    else if (mode === 'branched') service.listStories = () => [{ id: 'child', branchOf: storyId }]
    else rmSync(service.storyDir(storyId), { recursive: true })
    let calls = 0
    const deleting = handlers(); deleting.nativeDelete = async () => { calls += 1 }
    await assert.rejects(() => executeDeletion(service, job.id, deleting), /失效|无效|变化/)
    assert.equal(calls, 0, mode)
  }
})

test('BETA2-D8 restore and deletion share the story lock and cannot interleave destructive work', async t => {
  const { service, storyId } = setup(t)
  const order = []
  service.withStoryWrite = async (id, operation) => {
    order.push('lock:' + id)
    return operation()
  }
  const job = prepareDeletion(service, { ...input(storyId), capabilities })
  const deleting = handlers()
  deleting.nativeDelete = async () => { order.push('native-delete') }
  await executeDeletion(service, job.id, deleting)
  assert.deepEqual(order, ['lock:' + storyId, 'native-delete'])
  const { service: racing, storyId: raceId } = setup(t)
  let release
  const gate = new Promise(resolve => { release = resolve })
  let locked = 0
  racing.withStoryWrite = async (id, operation) => {
    locked += 1
    if (locked === 1) { order.push('restore-start'); await gate; order.push('restore-finish') }
    return operation()
  }
  const racingJob = prepareDeletion(racing, { ...input(raceId), capabilities })
  let deleteCalls = 0
  const racingHandlers = handlers()
  racingHandlers.nativeDelete = async () => { deleteCalls += 1 }
  const restoring = racing.withStoryWrite(raceId, async () => {
    const story = JSON.parse(readFileSync(join(racing.storyDir(raceId), 'story.json'), 'utf8'))
    delete story.deletedAt
    writeFileSync(join(racing.storyDir(raceId), 'story.json'), JSON.stringify(story))
  })
  const deletingRace = executeDeletion(racing, racingJob.id, racingHandlers)
  release()
  await restoring
  await assert.rejects(() => deletingRace, /失效/)
  assert.equal(deleteCalls, 0)
  assert.ok(order.includes('restore-finish'))
})

test('BETA2-D6 capability changes, concurrent execution and native query failures are safe', async t => {
  const { service, storyId } = setup(t)
  const job = prepareDeletion(service, { ...input(storyId), capabilities })
  const calls = []; const deleting = handlers(calls)
  let release; const hold = new Promise(resolve => { release = resolve })
  deleting.nativeDelete = async () => { calls.push('native-session'); await hold }
  const first = executeDeletion(service, job.id, deleting); const second = executeDeletion(service, job.id, deleting)
  release(); assert.equal((await first).status, 'completed'); assert.equal((await second).status, 'completed')
  assert.equal(calls.length, 2)
  const { service: changed, storyId: other } = setup(t)
  const blocked = prepareDeletion(changed, { ...input(other), capabilities })
  const failing = handlers(); failing.available = async capability => capability !== 'nativeDelete'
  const failed = await executeDeletion(changed, blocked.id, failing)
  assert.equal(failed.status, 'failed-retryable')
  assert.equal(existsSync(changed.storyDir(other)), true)
  service.ctx = { get: name => name === 'workspaceRegistry' ? { deleteSession: async () => ({ deleted: true }), sessionKnown: async () => { throw new Error('unknown') } } : undefined }
  await assert.rejects(() => deletionHandlers(service).verify({ kind: 'native-session', id: 'session-safe' }, job), /unknown/)
})
