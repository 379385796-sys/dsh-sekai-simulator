import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const vmGlobals = { AbortController, TextEncoder, TextDecoder, URL, URLSearchParams, setTimeout, clearTimeout, setInterval, clearInterval }

function deferred() {
  let resolve
  let reject
  const promise = new Promise((pass, fail) => { resolve = pass; reject = fail })
  return { promise, resolve, reject }
}

function workbench() {
  const hooks = []
  const waiting = new Map()
  const calls = []
  let cursor = 0
  let render
  let controls
  const useRef = initial => hooks[cursor++] ??= { current: initial }
  const session = {
    getSnapshot: () => ({ running: false }),
    eventSource: { getSnapshot: () => ({ entries: [] }), subscribe: () => () => {} },
  }
  const react = {
    useRef,
    useState(initial) {
      const state = useRef(initial)
      return [state.current, value => {
        state.current = typeof value === 'function' ? value(state.current) : value
      }]
    },
    useCallback: fn => fn,
    useMemo: fn => fn(),
    useEffect() {},
    createElement() {},
  }
  const detail = (id, state = id + ' state') => ({ story: { id, title: id }, state: { text: state } })
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  // Capture the real Workbench callbacks and hook values at the render boundary.
  const anchor = "      if (unified) {\n        const current = storyDetail?.story"
  assert.equal(source.split(anchor).length, 2)
  const instrumented = source.replace(anchor, '      capture({ openStory, loadPrologue, saveState, storyDetail, draftState, saving, error, prologueBusy, prologueStoryId, prologueError, prologueDraft })\n' + anchor)
    .replace('    exports.apply = apply', '    exports.apply = apply\n    exports.Workbench = Workbench\n    exports.WorkbenchCore = WorkbenchCore')
  runInNewContext(instrumented, {
    ...vmGlobals,
    window: { confirm: () => true, __ModuleLoader__: { load: ({ factory }) => {
      const client = factory(() => react)
      // rc.5 客户端 Context 提供 inject(deps, callback)：回调收到带声明服务的 scope。
      const inject = (_deps, callback) => callback({
        remote: {
          session: { modelCatalog: async () => ({ groups: [] }), selectModel: async () => ({ ok: true }) },
          agentTeams: { setEnabled: async () => ({ ok: true }) },
        },
      })
      client.apply({
        sessions: { retain: () => ({ ready: Promise.resolve(), binding: { session }, release() {} }) },
        slots: { inject() {} },
        inject,
      })
      render = client.WorkbenchCore
    } } },
    capture: value => { controls = value },
    fetch: async (url, init) => {
      const path = url.slice('/x-rp-lab'.length)
      const key = (init?.method ?? 'GET') + ' ' + path
      calls.push(key)
      const queue = waiting.get(key)
      let body
      if (queue?.length) {
        const request = queue.shift()
        request.entered.resolve()
        body = await request.reply.promise
      } else if (path === '/bindings') {
        body = { bindings: ['a', 'b'].map(id => ({ storyId: id, sessionId: id })) }
      } else if (path.endsWith('/story-sidebar?availability=1')) {
        const id = path.split('/')[2]
        body = { storyId: id, sessionId: id }
      } else if (path.endsWith('/preset')) {
        body = { available: true }
      } else if (/^\/stories\/[ab]$/.test(path)) {
        body = detail(path.at(-1))
      } else if (path.endsWith('/prologue')) {
        body = { prologue: { text: path.split('/')[2] + ' prologue', version: 1 } }
      } else {
        body = {}
      }
      return { ok: true, json: async () => body }
    },
  })
  return {
    current() {
      cursor = 0
      // 统一工作台（WorkbenchCore）才包含 loadPrologue/saveState 的收敛逻辑；外层 Workbench 只负责路由。
      render({ target: { management: true }, unified: true, active: true })
      return controls
    },
    hold(key) {
      const request = { entered: deferred(), reply: deferred() }
      if (!waiting.has(key)) waiting.set(key, [])
      waiting.get(key).push(request)
      return request
    },
    detail,
    calls,
  }
}

test('loadPrologue: a request for an obsolete story leaves current busy state and ready draft intact', async () => {
  const ui = workbench()
  await ui.current().openStory('a')
  await ui.current().openStory('b')

  const count = ui.calls.length
  await ui.current().loadPrologue('a')

  assert.equal(ui.calls.length, count)
  assert.equal(ui.current().prologueBusy, false)
  assert.equal(ui.current().prologueStoryId, 'b')
  assert.equal(ui.current().prologueDraft, 'b prologue')

  const old = ui.hold('GET /stories/b/prologue')
  const newRead = ui.hold('GET /stories/b/prologue')
  const readingOld = ui.current().loadPrologue('b')
  await old.entered.promise
  const readingNew = ui.current().loadPrologue('b')
  await newRead.entered.promise
  old.reply.reject(new Error('expired read'))
  await readingOld
  assert.equal(ui.current().prologueBusy, true)
  assert.equal(ui.current().prologueError, null)
  newRead.reply.resolve({ prologue: { text: 'current draft', version: 2 } })
  await readingNew
  assert.equal(ui.current().prologueBusy, false)
  assert.equal(ui.current().prologueDraft, 'current draft')
})

test('C10: A→B→A isolates late prologue and save replies from the current Workbench', async () => {
  const ui = workbench()
  await ui.current().openStory('a')

  const oldPrologue = ui.hold('GET /stories/a/prologue')
  const readingOldA = ui.current().loadPrologue('a')
  await oldPrologue.entered.promise
  const oldDetail = ui.hold('GET /stories/a')
  const savingOldA = ui.current().saveState()
  await oldDetail.entered.promise

  await ui.current().openStory('b')
  assert.equal(ui.current().prologueBusy, false)
  assert.equal(ui.current().prologueDraft, 'b prologue')
  assert.equal(ui.current().draftState, 'b state')
  await ui.current().openStory('a')

  const currentWrite = ui.hold('PUT /stories/a/state')
  const savingCurrentA = ui.current().saveState()
  await currentWrite.entered.promise
  oldDetail.reply.resolve(ui.detail('a', 'stale state from first A'))
  oldPrologue.reply.reject(new Error('stale failure from first A'))
  await Promise.all([savingOldA, readingOldA])
  assert.equal(ui.current().saving, 'state')
  assert.equal(ui.current().draftState, 'a state')
  assert.equal(ui.current().prologueDraft, 'a prologue')
  assert.equal(ui.current().prologueError, null)

  const wrongDetail = ui.hold('GET /stories/a')
  currentWrite.reply.resolve({})
  await wrongDetail.entered.promise
  wrongDetail.reply.resolve(ui.detail('b', 'wrong-story state'))
  await savingCurrentA
  assert.equal(ui.current().saving, null)
  assert.equal(ui.current().storyDetail.story.id, 'a')
  assert.equal(ui.current().draftState, 'a state')
  assert.equal(ui.current().error, null)
  assert.equal(ui.current().prologueBusy, false)
})
