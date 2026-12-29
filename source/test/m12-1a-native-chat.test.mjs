import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

function nativeFixture({ binding = { sessionId: 'session-b', storyId: 'story-b' }, preset = 'roleplay-lab', snapshot, fail, abort } = {}) {
  const opened = []
  const sessionId = 'session-b'
  const body = {
    '/x-rp-lab/status': { presetId: 'roleplay-lab' },
    '/x-rp-lab/bindings/session-b': { binding },
    '/x-rp-lab/stories/story-b': { story: { id: 'story-b' } },
  }
  const workspace = {
    openSession(id) { opened.push(id) },
  }
  const sessions = {
    list: { getSnapshot: () => ({ byId: { [sessionId]: { projectionValues: { agentPreset: preset } } } }) },
    async refreshProjections() { abort?.abort() },
    async using(id, options, fn) {
      assert.equal(id, sessionId)
      if (fail) throw new Error('temporary connection failure')
      return fn({ binding: { session: { getSnapshot: () => snapshot ?? { sessionId, openState: 'open' } } } })
    },
  }
  let client
  runInNewContext(readFileSync(new URL('../client.js', import.meta.url), 'utf8'), {
    window: { __ModuleLoader__: { load: ({ factory }) => { client = factory(() => ({})) } } },
    fetch: async path => ({ ok: true, json: async () => body[path] }),
  })
  // rc.5 客户端 Context 提供 inject(deps, callback)：回调收到带声明服务的 scope。
  // 这里提供 remote 桩以匹配 client.js 的 ctx.inject(['remote', ...], scope => scope.remote)。
  const inject = (_deps, callback) => callback({
    remote: {
      session: { modelCatalog: async () => ({ groups: [] }), selectModel: async () => ({ ok: true }) },
      agentTeams: { setEnabled: async () => ({ ok: true }) },
    },
  })
  client.apply({ sessions, uiWorkspace: workspace, slots: { inject() {} }, inject })
  return { opened, open: () => client.openBoundNativeStory('story-b', sessionId, (abort ?? new AbortController()).signal) }
}

test('validated story opens the existing Session through native workspace navigation', async () => {
  const f = nativeFixture()
  await f.open()
  assert.deepEqual(f.opened, ['session-b'])
})

test('binding mismatch, wrong preset, and invalid Session identity fail before navigation', async () => {
  for (const options of [
    { binding: null },
    { binding: { sessionId: 'session-a', storyId: 'story-b' } },
    { binding: { sessionId: 'session-b', storyId: 'story-a' } },
    { preset: 'standard' },
    { snapshot: { sessionId: 'session-a', openState: 'open' } },
    { snapshot: { sessionId: 'session-b', openState: 'error' } },
  ]) {
    const f = nativeFixture(options)
    await assert.rejects(f.open())
    assert.deepEqual(f.opened, [])
  }
})

test('temporary session error and cancelled open never navigate or create a Session', async () => {
  for (const options of [{ fail: true }, { abort: new AbortController() }]) {
    const f = nativeFixture(options)
    await assert.rejects(f.open())
    assert.deepEqual(f.opened, [])
  }
})
