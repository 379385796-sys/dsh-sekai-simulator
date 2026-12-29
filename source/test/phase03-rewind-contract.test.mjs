import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { RoleplayLabService } from '../index.js'
import { rewindMarkerOf, sessionSendRefusal } from '../session-send-boundary.js'
import { seedBinding } from './fixtures/seed-binding.mjs'

test('rewindMarkerOf recognizes the DSH 0.4.0-rc.1 origin without misreading ordinary sessions', () => {
  assert.equal(rewindMarkerOf([], { origin: 'rewind' })?.origin, 'rewind')
  assert.equal(rewindMarkerOf([], { origin: 'fork' }), undefined)
  assert.equal(rewindMarkerOf([], undefined), undefined)
  const legacy = { seq: 7, type: 'user/message', data: { source: { kind: 'dsh-rewind' } } }
  assert.equal(rewindMarkerOf([legacy], { origin: 'rewind' }), legacy)
})

test('origin rewind child of a story is read-only, resolves the parent sidebar, and cannot be rebound', async () => {
  const ctx = new Context()
  const sessions = new Map()
  class Sessions extends Service {
    constructor(c) { super(c, 'sessions') }
    get(id) { return sessions.get(id) }
  }
  new Sessions(ctx)
  const service = new RoleplayLabService(ctx, { dataDir: mkdtempSync(join(tmpdir(), 'sekai-phase03-rewind-')) }, () => ({ active: [] }))
  await service.start()
  const { story } = await service.createStory({ title: 'rewind contract' })
  const parentEvents = []
  const childEvents = []
  sessions.set('parent', { header: { id: 'parent', agentPreset: 'roleplay-lab' }, snapshotEvents: () => parentEvents })
  sessions.set('child', {
    header: { id: 'child', agentPreset: 'roleplay-lab', origin: 'rewind', parentSession: 'parent' },
    snapshotEvents: () => childEvents,
  })
  await seedBinding(service, 'parent', story.id)

  const refusal = await sessionSendRefusal(ctx, service, 'child')
  assert.equal(refusal?.code, 'E_SEKAI_STORY_REWOUND')

  const sidebar = await service.storySidebar('child')
  assert.equal(sidebar?.storyId, story.id)
  assert.deepEqual(sidebar?.rewind, { seq: null, origin: 'rewind' })

  await assert.rejects(service.writeBinding('child', story.id), /已回退/)
  assert.equal(service.getBinding('parent')?.storyId, story.id)
})

test('origin rewind of an ordinary non-SEKAI session is not classified as a story rewind', async () => {
  const ctx = new Context()
  const sessions = new Map()
  class Sessions extends Service {
    constructor(c) { super(c, 'sessions') }
    get(id) { return sessions.get(id) }
  }
  new Sessions(ctx)
  const service = new RoleplayLabService(ctx, { dataDir: mkdtempSync(join(tmpdir(), 'sekai-phase03-rewind-ordinary-')) }, () => ({ active: [] }))
  await service.start()
  const events = []
  sessions.set('ordinary-parent', { header: { id: 'ordinary-parent', agentPreset: 'standard' }, snapshotEvents: () => events })
  sessions.set('ordinary-child', {
    header: { id: 'ordinary-child', agentPreset: 'standard', origin: 'rewind', parentSession: 'ordinary-parent' },
    snapshotEvents: () => events,
  })
  assert.equal(await sessionSendRefusal(ctx, service, 'ordinary-child'), null)
})
