import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import test from 'node:test'

// F-UI-02 / F-UI-03 / F-UI-04 / F-UI-08 定向回归：
// 这些缺陷都在 bundled React 组件里，原测试只有静态源码断言。这里用最小
// hooks 运行时真实挂载组件，模拟 fetch/FileReader 失败，断言错误可见、可重试、
// 不把失败伪装成空列表，且发送守卫不会静默放行。

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

const ok = body => ({ ok: true, status: 200, json: async () => body })
const fail = (status, error) => ({ ok: false, status, json: async () => ({ error }) })

function createRuntime() {
  const instances = new Map()
  let current = null
  let tick = 0
  let dirty = false
  let pendingEffects = []
  let errors = []

  const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, index) => Object.is(value, b[index]))

  const react = {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat(Infinity) }
    },
    useState(initial) {
      const ctx = current
      if (!ctx) throw new Error('useState outside render')
      const inst = ctx.inst
      const index = ctx.si++
      if (!(index in inst.states)) inst.states[index] = typeof initial === 'function' ? initial() : initial
      const set = next => {
        if (inst.unmounted) return
        const prev = inst.states[index]
        const value = typeof next === 'function' ? next(prev) : next
        if (Object.is(prev, value)) return
        inst.states[index] = value
        dirty = true
      }
      return [inst.states[index], set]
    },
    useRef(initial) {
      const ctx = current
      if (!ctx) throw new Error('useRef outside render')
      const inst = ctx.inst
      const index = ctx.ri++
      if (!(index in inst.refs)) inst.refs[index] = { current: initial }
      return inst.refs[index]
    },
    useCallback(fn, deps) {
      const ctx = current
      if (!ctx) throw new Error('useCallback outside render')
      const inst = ctx.inst
      const index = ctx.ci++
      const prev = inst.callbacks[index]
      if (prev && sameDeps(prev.deps, deps)) return prev.fn
      inst.callbacks[index] = { fn, deps }
      return fn
    },
    useMemo(fn, deps) {
      const ctx = current
      if (!ctx) throw new Error('useMemo outside render')
      const inst = ctx.inst
      const index = ctx.mi++
      const prev = inst.memos[index]
      if (prev && sameDeps(prev.deps, deps)) return prev.value
      const value = fn()
      inst.memos[index] = { value, deps }
      return value
    },
    useEffect(fn, deps) {
      const ctx = current
      if (!ctx) throw new Error('useEffect outside render')
      const inst = ctx.inst
      const index = ctx.ei++
      const prev = inst.effects[index]
      const changed = !prev || deps === undefined || !sameDeps(prev.deps, deps)
      if (changed) {
        inst.effects[index] = { deps }
        ctx.effects.push({ index, fn })
      }
    },
    useSyncExternalStore(_subscribe, getSnapshot) { return getSnapshot() },
  }

  function renderNode(node, path) {
    if (node == null || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return node
    if (Array.isArray(node)) return node.map((child, index) => renderNode(child, path + '[' + index + ']'))
    if (typeof node !== 'object') return node
    if (node.type === react.Fragment) return (node.children || []).map((child, index) => renderNode(child, path + '/f' + index))
    if (typeof node.type === 'function') {
      const name = node.type.name || 'anonymous'
      const key = node.props?.key !== undefined ? ':' + String(node.props.key) : ''
      const childPath = path + '/' + name + key
      let inst = instances.get(childPath)
      if (!inst) {
        inst = { states: [], refs: [], effects: [], callbacks: [], memos: [], cleanups: {}, unmounted: false }
        instances.set(childPath, inst)
      }
      const parent = current
      const ctx = { inst, si: 0, ri: 0, ei: 0, ci: 0, mi: 0, effects: [] }
      current = ctx
      let out
      try {
        out = node.type(node.props ?? {})
      } finally {
        current = parent
      }
      const rendered = renderNode(out, childPath)
      inst.visited = tick
      for (const effect of ctx.effects) pendingEffects.push({ inst, index: effect.index, fn: effect.fn })
      return rendered
    }
    return { ...node, children: (node.children || []).map((child, index) => renderNode(child, path + '/' + index)) }
  }

  function commit() {
    const effects = pendingEffects
    pendingEffects = []
    for (const { inst, index, fn } of effects) {
      if (inst.unmounted) continue
      const old = inst.cleanups[index]
      if (typeof old === 'function') {
        delete inst.cleanups[index]
        try { old() } catch (error) { errors.push(error) }
      }
      try {
        const cleanup = fn()
        if (typeof cleanup === 'function') inst.cleanups[index] = cleanup
      } catch (error) { errors.push(error) }
    }
    for (const [path, inst] of [...instances]) {
      if (inst.visited === tick) continue
      inst.unmounted = true
      for (const key of Object.keys(inst.cleanups)) {
        const cleanup = inst.cleanups[key]
        delete inst.cleanups[key]
        if (typeof cleanup === 'function') {
          try { cleanup() } catch (error) { errors.push(error) }
        }
      }
      instances.delete(path)
    }
    if (errors.length) {
      const queued = errors
      errors = []
      throw queued[0]
    }
  }

  return {
    react,
    render(node) {
      tick += 1
      dirty = false
      pendingEffects = []
      const tree = renderNode(node, '0')
      commit()
      return tree
    },
    isDirty: () => dirty,
  }
}

function loadClient({ fetchImpl } = {}) {
  const runtime = createRuntime()
  const sidebarListeners = new Map()
  const timers = { next: 0, pending: new Map(), cleared: [] }
  const window = {
    confirm: () => true,
    addEventListener(type, fn) {
      if (!sidebarListeners.has(type)) sidebarListeners.set(type, [])
      sidebarListeners.get(type).push(fn)
    },
    removeEventListener(type, fn) {
      const list = sidebarListeners.get(type)
      if (!list) return
      const index = list.indexOf(fn)
      if (index >= 0) list.splice(index, 1)
    },
    dispatchEvent(event) {
      for (const fn of [...(sidebarListeners.get(event?.type) || [])]) fn(event)
      return true
    },
    setTimeout(fn, ms) {
      const id = ++timers.next
      timers.pending.set(id, { fn, ms })
      return id
    },
    clearTimeout(id) {
      timers.cleared.push(id)
      timers.pending.delete(id)
    },
  }
  let uuid = 0
  let client
  // 只做测试侧导出，不改生产行为；锚点缺失时测试立即失败。
  const instrumented = source.replace(
    '    exports.apply = apply\n',
    '    exports.apply = apply\n    exports.__test = { MaintenancePanel, WorkbenchLauncher, ForkClaimBanner, StorySetupDock, StorySetupSheet }\n',
  )
  assert.ok(instrumented.includes('exports.__test = { MaintenancePanel'), 'test anchor: __test exports')
  runInNewContext(instrumented, {
    console,
    AbortController,
    setTimeout,
    clearTimeout,
    URLSearchParams,
    crypto: { randomUUID: () => 'uuid-' + (++uuid) },
    URL: { createObjectURL: () => 'blob:fake', revokeObjectURL() {} },
    FileReader: class FakeFileReader {
      readAsDataURL() {
        // 浏览器 FileReader 的 error 事件是 ProgressEvent，没有 .message（F-UI-08）。
        setTimeout(() => { if (typeof this.onerror === 'function') this.onerror({ type: 'error', target: this }) }, 0)
      }
    },
    window: {
      ...window,
      __ModuleLoader__: { load: ({ factory }) => { client = factory(() => runtime.react) } },
    },
    fetch: async (url, init) => {
      if (fetchImpl) return fetchImpl(String(url), init)
      return ok({})
    },
  })
  return { client, runtime, window, timers }
}

async function flush(runtime, node, rounds = 10) {
  let tree = null
  for (let index = 0; index < rounds; index += 1) {
    tree = runtime.render(node)
    await new Promise(resolve => setTimeout(resolve, 0))
  }
  return tree
}

function walk(node, visit) {
  if (node == null || typeof node !== 'object') return
  if (Array.isArray(node)) { for (const item of node) walk(item, visit); return }
  visit(node)
  if (node.children) for (const child of node.children) walk(child, visit)
}

function textOf(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (node.children) return node.children.map(textOf).join('')
  return ''
}

function buttons(root, label) {
  const found = []
  walk(root, node => {
    if (node.type === 'button' && textOf(node).includes(label)) found.push(node)
  })
  return found
}

function alerts(root) {
  const found = []
  walk(root, node => {
    if (node.props?.role === 'alert') found.push(textOf(node))
  })
  return found
}

function findNode(root, predicate) {
  let found = null
  walk(root, node => { if (!found && predicate(node)) found = node })
  return found
}

function component(ui, name, props = {}) {
  const type = ui.client.__test[name]
  assert.equal(typeof type, 'function', 'component exported for test: ' + name)
  return { type, props, children: [] }
}

test('F-UI-02 MaintenancePanel: archived fetch failure is an error (not an empty list), and retry recovers', async () => {
  let archivedFails = true
  const ui = loadClient({
    fetchImpl: async url => {
      if (url === '/x-rp-lab/stories') return ok({ stories: [{ id: 'active-1', title: '活跃故事', mode: 'formal' }] })
      if (url.includes('/stories?state=archived')) {
        return archivedFails ? fail(503, '归档目录暂不可用') : ok({ stories: [{ id: 'archived-1', title: '旧日故事', mode: 'pure', archivedAt: '2026-01-01T00:00:00.000Z' }] })
      }
      return ok({})
    },
  })
  const root = component(ui, 'MaintenancePanel', {})
  let tree = await flush(ui.runtime, root)
  let text = textOf(tree)
  assert.match(text, /活跃故事/, 'active story remains visible')
  assert.match(text, /已归档故事读取失败，列表可能不完整：归档目录暂不可用/, 'archived failure is surfaced with its message')
  assert.ok(alerts(tree).some(line => line.includes('已归档故事读取失败')), 'failure uses role=alert')
  assert.doesNotMatch(text, /没有需要维护的故事/, 'failure must not be rendered as an empty archive')
  assert.equal(buttons(tree, '重试').length, 1, 'archived failure offers retry')

  archivedFails = false
  await buttons(tree, '重试')[0].props.onClick()
  tree = await flush(ui.runtime, root)
  text = textOf(tree)
  assert.match(text, /旧日故事/, 'retry shows the archived story once the fetch recovers')
  assert.doesNotMatch(text, /已归档故事读取失败/, 'error clears after success')
  assert.equal(buttons(tree, '重试').length, 0)
})

test('F-UI-02 MaintenancePanel: refresh failure after purge keeps success notice, removes the row, and warns that rows may be stale', async () => {
  let activeFails = false
  let purged = 0
  const ui = loadClient({
    fetchImpl: async url => {
      if (url === '/x-rp-lab/stories') {
        if (activeFails) return fail(503, '活跃列表暂不可用')
        return ok({ stories: [{ id: 's1', title: '故事一', mode: 'formal' }, { id: 's2', title: '故事二', mode: 'pure' }] })
      }
      if (url.includes('/stories?state=archived')) return ok({ stories: [] })
      if (url.includes('/archive/purge')) { purged += 1; activeFails = true; return ok({ ok: true }) }
      if (url.includes('/archive')) return ok({ ok: true })
      return ok({})
    },
  })
  const root = component(ui, 'MaintenancePanel', { confirmAction: async () => true })
  let tree = await flush(ui.runtime, root)
  const purgeButton = buttons(tree, '清理 SEKAI 数据')[0]
  assert.ok(purgeButton, 'row exposes purge action')
  await purgeButton.props.onClick()
  tree = await flush(ui.runtime, root)
  const text = textOf(tree)
  assert.equal(purged, 1, 'purge endpoint called once')
  assert.match(text, /已清理「故事一」的 SEKAI 自有数据/, 'success notice survives the failed refresh')
  assert.match(text, /刷新失败，列表可能不是最新：活跃列表暂不可用/, 'failed refresh is surfaced')
  assert.ok(alerts(tree).some(line => line.includes('刷新失败，列表可能不是最新')), 'refresh failure uses role=alert')
  assert.doesNotMatch(text, /暂时无法读取故事数据/, 'stale rows are not replaced by a full-page error')
  const listItems = []
  walk(tree, node => { if (node.type === 'li') listItems.push(textOf(node)) })
  assert.equal(listItems.length, 1, 'purged row removed from the local list')
  assert.match(listItems[0], /故事二/)
  assert.ok(buttons(tree, '重试').length >= 1, 'failed refresh offers retry')
})

test('F-UI-02 WorkbenchLauncher: archived failure shows incomplete count + retry instead of claiming zero archived stories', async () => {
  let archivedFails = true
  const ui = loadClient({
    fetchImpl: async url => {
      if (url === '/x-rp-lab/stories') return ok({ stories: [{ id: 'a', title: 'A', mode: 'formal' }, { id: 'b', title: 'B', mode: 'pure' }] })
      if (url.includes('/stories?state=archived')) {
        return archivedFails ? fail(503, '归档服务不可用') : ok({ stories: [{ id: 'c', title: 'C', mode: 'formal', archivedAt: '2026-01-01T00:00:00.000Z' }] })
      }
      return ok({})
    },
  })
  const root = component(ui, 'WorkbenchLauncher', {})
  let tree = await flush(ui.runtime, root)
  let text = textOf(tree)
  assert.match(text, /计数不完整/, 'count is marked incomplete rather than showing 2')
  assert.match(text, /已归档故事读取失败，数量可能不完整：归档服务不可用/, 'archived failure message shown in launcher')
  assert.ok(alerts(tree).some(line => line.includes('已归档故事读取失败')), 'launcher archived failure uses role=alert')
  assert.ok(buttons(tree, '重新读取').length >= 1, 'launcher offers retry')
  const countNode = findNode(tree, node => typeof node.props?.className === 'string' && node.props.className.includes('sekai-settings-count'))
  assert.ok(countNode, 'count node exists')
  assert.match(textOf(countNode), /—/, 'unknown total is not rendered as a numeric count')
  assert.doesNotMatch(textOf(countNode), /2/, 'unknown total must not fall back to the active-only count')

  archivedFails = false
  await buttons(tree, '重新读取')[0].props.onClick()
  tree = await flush(ui.runtime, root)
  text = textOf(tree)
  assert.doesNotMatch(text, /已归档故事读取失败|计数不完整/, 'launcher clears the archived failure after retry')
  const recovered = findNode(tree, node => typeof node.props?.className === 'string' && node.props.className.includes('sekai-settings-count'))
  assert.match(textOf(recovered), /3/, 'total counts active + archived once archived succeeds')
})

test('F-UI-03 ForkClaimBanner: discover failure keeps an alert with retry instead of silently hiding the banner', async () => {
  let discoverFails = true
  const ui = loadClient({
    fetchImpl: async url => {
      if (url.includes('/native-fork/discover')) {
        return discoverFails ? fail(503, '发现服务不可用') : ok({ candidates: [{ parentStoryId: 'parent-story', atSeq: 7, inheritedEventCount: 4 }] })
      }
      return ok({})
    },
  })
  const root = component(ui, 'ForkClaimBanner', { sessionId: 'child-1' })
  let tree = await flush(ui.runtime, root)
  assert.ok(tree, 'banner is not hidden on discover failure')
  let text = textOf(tree)
  assert.match(text, /暂时无法确认此会话是否需要认领 SEKAI 分支/, 'explains that claim state is unknown')
  assert.match(text, /发现服务不可用/, 'surfaces the discover error')
  assert.match(text, /发送仍可能被拒绝/, 'does not imply the backend will accept messages')
  assert.ok(alerts(tree).some(line => line.includes('暂时无法确认此会话是否需要认领')), 'error uses role=alert')
  assert.ok(buttons(tree, '重新检查').length >= 1, 'error state offers retry')
  assert.doesNotMatch(text, /此会话是尚未认领的原生分支/, 'failure is not shown as a known candidate')

  discoverFails = false
  await buttons(tree, '重新检查')[0].props.onClick()
  tree = await flush(ui.runtime, root)
  text = textOf(tree)
  assert.match(text, /此会话是尚未认领的原生分支/, 'retry re-runs discovery and shows candidate')
  assert.match(text, /parent-story/)
  assert.doesNotMatch(text, /暂时无法确认此会话是否需要认领/, 'failure banner clears after retry succeeds')
})

test('F-UI-08 ForkClaimBanner: the 1600ms post-adopt retry timer is cleared on unmount', async () => {
  const ui = loadClient({
    fetchImpl: async url => {
      if (url.includes('/native-fork/discover')) return ok({ candidates: [{ parentStoryId: 'parent-story', atSeq: 7, inheritedEventCount: 4 }] })
      if (url.includes('/native-fork/adopt-official')) return ok({ status: 'restored' })
      return ok({})
    },
  })
  const root = component(ui, 'ForkClaimBanner', { sessionId: 'child-2' })
  let tree = await flush(ui.runtime, root)
  const adopt = buttons(tree, '核对并认领此分支')[0]
  assert.ok(adopt, 'candidate offers adopt action')
  await adopt.props.onClick()
  tree = await flush(ui.runtime, root)
  assert.match(textOf(tree), /官方分支已认领/, 'adopt success is shown')
  assert.equal(ui.timers.pending.size, 1, 'post-adopt refresh timer is scheduled')
  const [[timerId, timer]] = [...ui.timers.pending.entries()]
  assert.equal(timer.ms, 1600, 'refresh delay is 1600ms')
  assert.equal(typeof timer.fn, 'function')

  ui.runtime.render(null) // unmount
  assert.ok(ui.timers.cleared.includes(timerId), 'unmount clears the pending 1600ms timer')
  assert.equal(ui.timers.pending.size, 0, 'no timer remains scheduled after unmount')
})

function makeApplyContext(blocks, sessionId, summaryOverride = {}) {
  const summary = { sessionId, agentPreset: 'roleplay-lab', projectionValues: { agentPreset: 'roleplay-lab' }, blank: true, ...summaryOverride }
  return {
    sessions: { list: { getSnapshot: () => ({ byId: { [sessionId]: summary } }), subscribe: () => () => {} } },
    workspaces: {},
    uiWorkspace: {},
    conversation: {
      blocks: {
        set(id, value) {
          if (value === undefined) blocks.delete(id)
          else blocks.set(id, value)
        },
      },
    },
    layout: {},
    sidebarRight: null,
    slots: { inject: (_name, fn) => fn?.(), register: () => () => {} },
    inject: (_names, fn) => fn?.({ remote: {} }),
    effect: fn => { fn?.() },
  }
}

test('F-UI-04 StorySetupDock: load failure keeps the dock/error and blocks the composer; retry recovers', async () => {
  const sessionId = 'sess-dock'
  const blocks = new Map()
  let journeyMode = 'fail'
  const journeyDraft = { storyId: null, mode: 'formal', started: false, editable: true, opening: { rawPrompt: '', attachments: [], sections: {} } }
  const ui = loadClient({
    fetchImpl: async url => {
      if (url.startsWith('/x-rp-lab/journey/session?')) {
        return journeyMode === 'fail' ? fail(503, '设定服务不可用') : ok(journeyDraft)
      }
      if (url === '/x-rp-lab/rules/readiness') return ok({ readiness: { valid: true, canDeploy: false, upgradeAvailable: false } })
      return ok({})
    },
  })
  ui.client.apply(makeApplyContext(blocks, sessionId))
  const root = component(ui, 'StorySetupDock', { sessionId })
  let tree = await flush(ui.runtime, root)
  let text = textOf(tree)
  assert.match(text, /读取故事设定失败：设定服务不可用/, 'dock surfaces load failure with its reason')
  assert.match(text, /发送已暂时停用，请重试/, 'explains that sending is paused')
  assert.ok(alerts(tree).some(line => line.includes('读取故事设定失败')), 'dock failure uses role=alert')
  assert.ok(buttons(tree, '重试').length >= 1, 'dock offers retry')
  const blocked = blocks.get(sessionId)
  assert.ok(blocked && /读取故事设定失败/.test(blocked.reason), 'composer is blocked while the draft is unknown (not silently falling back to native chat)')

  journeyMode = 'ok'
  await buttons(tree, '重试')[0].props.onClick()
  tree = await flush(ui.runtime, root)
  text = textOf(tree)
  assert.equal(blocks.get(sessionId), undefined, 'composer unblocks after retry succeeds')
  assert.doesNotMatch(text, /读取故事设定失败/, 'error clears after retry succeeds')
  assert.match(text, /背景历史/, 'normal dock sections are shown after recovery')

  // 已有 draft 时刷新失败：保留旧设定并阻止继续发送，不能把旧行当最新或静默放行。
  journeyMode = 'fail'
  ui.window.dispatchEvent({ type: 'sekai-story-change', detail: { sessionId } })
  tree = await flush(ui.runtime, root)
  text = textOf(tree)
  assert.match(text, /读取故事设定失败：设定服务不可用/, 'refresh failure is surfaced without dropping the existing draft')
  assert.match(text, /背景历史/, 'existing draft sections remain visible while refresh error is shown')
  const refreshBlocked = blocks.get(sessionId)
  assert.ok(refreshBlocked && /读取故事设定失败/.test(refreshBlocked.reason), 'composer is blocked when refreshing an existing draft fails')

  journeyMode = 'ok'
  await buttons(tree, '重试').find(button => textOf(button) === '重试').props.onClick()
  tree = await flush(ui.runtime, root)
  assert.equal(blocks.get(sessionId), undefined, 'composer unblocks after refresh retry succeeds')
  assert.doesNotMatch(textOf(tree), /读取故事设定失败/)
})

test('F-UI-08 StorySetupSheet: FileReader error without .message still produces readable fallback text', async () => {
  const ui = loadClient({
    fetchImpl: async url => {
      if (url.startsWith('/x-rp-lab/journey/session?')) {
        return ok({ storyId: null, mode: 'formal', started: false, editable: true, opening: { rawPrompt: '', attachments: [], sections: {} } })
      }
      if (url === '/x-rp-lab/rules/readiness') return ok({ readiness: { valid: true, canDeploy: false, upgradeAvailable: false } })
      return ok({})
    },
  })
  const root = component(ui, 'StorySetupSheet', { sessionId: 'sess-sheet', initialTab: 'background' })
  let tree = await flush(ui.runtime, root)
  assert.match(textOf(tree), /故事设定/, 'sheet loads')
  const drop = findNode(tree, node => node.type === 'div' && node.props?.className === 'sekai-sheet-drop-zone')
  assert.ok(drop && typeof drop.props.onDrop === 'function', 'image drop zone is rendered')
  await drop.props.onDrop({
    preventDefault() {},
    dataTransfer: { files: [{ name: 'broken.png', type: 'image/png', size: 64 }] },
  })
  tree = await flush(ui.runtime, root)
  const text = textOf(tree)
  assert.match(text, /无法读取图片「broken\.png」/, 'fallback message names the image that failed')
  assert.match(text, /请重试或更换图片/, 'fallback message explains recovery')
  assert.ok(alerts(tree).some(line => line.includes('无法读取图片「broken.png」')), 'image read error uses role=alert')
})

test('F-UI-04 StorySetupDock: refresh failure keeps the existing draft but pauses start until retry succeeds', async () => {
  const sessionId = 'sess-dock-draft'
  const blocks = new Map()
  let journeyMode = 'ok'
  const draft = {
    storyId: 'story-bound',
    mode: 'formal',
    started: false,
    editable: true,
    opening: { rawPrompt: '', attachments: [], sections: { background: '旧背景' } },
  }
  const ui = loadClient({
    fetchImpl: async url => {
      if (url.startsWith('/x-rp-lab/journey/session?')) return journeyMode === 'fail' ? fail(503, '设定服务不可用') : ok(draft)
      if (url === '/x-rp-lab/rules/readiness') return ok({ readiness: { valid: true, canDeploy: false, upgradeAvailable: false } })
      return ok({})
    },
  })
  ui.client.apply(makeApplyContext(blocks, sessionId, { blank: false }))
  const root = component(ui, 'StorySetupDock', { sessionId })
  let tree = await flush(ui.runtime, root)
  assert.equal(buttons(tree, '开始推演').length, 1, 'start is available with a valid draft')
  assert.equal(blocks.get(sessionId), undefined, 'composer is not blocked before the refresh failure')

  journeyMode = 'fail'
  ui.window.dispatchEvent({ type: 'sekai-story-change', detail: { sessionId } })
  tree = await flush(ui.runtime, root)
  const text = textOf(tree)
  assert.match(text, /读取故事设定失败：设定服务不可用/, 'refresh failure is surfaced')
  assert.equal(buttons(tree, '开始推演').length, 0, 'stale draft cannot be submitted while refresh is failing')
  const blocked = blocks.get(sessionId)
  assert.ok(blocked && /读取故事设定失败/.test(blocked.reason), 'composer stays blocked while refresh is failing')

  journeyMode = 'ok'
  await buttons(tree, '重试')[0].props.onClick()
  tree = await flush(ui.runtime, root)
  assert.equal(blocks.get(sessionId), undefined, 'composer unblocks after retry')
  assert.equal(buttons(tree, '开始推演').length, 1, 'start is available again after retry')
  assert.doesNotMatch(textOf(tree), /读取故事设定失败/)
})
