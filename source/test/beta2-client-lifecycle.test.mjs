import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import test from 'node:test'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

/**
 * 加载客户端并暴露测试所需的组件。
 *
 * 说明：BETA2-C1 旧测试走已移除的 `RoleplayDock`（旧侧栏入口）。现行拓扑中
 * 官方分支入口在 `StoryPaneBody` 的「查看故事记录」→ `showWorkbench(target)`
 * → 全屏 `Workbench`/`WorkbenchCore`，由 `WorkbenchCore` 把 `target.sessionId`
 * 传给 `OfficialForkPanel`。这里只做测试侧插桩（替换 StoryPaneBody 的数据源、
 * 暴露组件引用与 overlay 目标），不改生产文件；若这些接线被改断，测试会真实失败。
 */
function loadClient({ fetchImpl } = {}) {
  const hooks = []
  let cursor = 0
  let client
  let overlayTarget
  const react = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState(initial) {
      const index = cursor++
      hooks[index] ??= { value: typeof initial === 'function' ? initial() : initial }
      return [hooks[index].value, value => { hooks[index].value = typeof value === 'function' ? value(hooks[index].value) : value }]
    },
    useRef(initial) {
      const index = cursor++
      hooks[index] ??= { current: initial }
      return hooks[index]
    },
    useCallback: fn => fn,
    useMemo: fn => fn(),
    useEffect() {},
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  }
  const sidebarData = {
    storyId: 'story-1',
    saved: {
      title: '旧故事', scene: {}, world: { time: {} }, viewpoint: {},
    },
    observed: null,
    rewind: null,
  }
  let instrumented = source
    .replace('    exports.apply = apply',
      '    exports.apply = apply\n    exports.OfficialForkPanel = OfficialForkPanel\n    exports.WorkbenchCore = WorkbenchCore\n    exports.StoryPaneBody = StoryPaneBody\n    exports.__overlayTarget = () => overlayTarget')
    .replace('      const [result, refresh] = useStorySidebar(sessionId)',
      '      const [result, refresh] = [__sidebarData, () => {}]')
  assert.ok(instrumented.includes('exports.WorkbenchCore = WorkbenchCore'), 'test anchor: WorkbenchCore export')
  assert.ok(instrumented.includes('= [__sidebarData, () => {}]'), 'test anchor: StoryPaneBody sidebar stub')
  runInNewContext(instrumented, {
    URL, URLSearchParams, console,
    AbortController, TextEncoder, TextDecoder,
    setTimeout, clearTimeout, setInterval, clearInterval,
    __sidebarData: { data: sidebarData },
    window: {
      confirm: () => true,
      __ModuleLoader__: { load: ({ factory }) => {
        client = factory(() => react)
        overlayTarget = client.__overlayTarget
      } },
    },
    fetch: async (url, init) => {
      if (fetchImpl) return fetchImpl(url, init)
      return { ok: true, json: async () => ({}) }
    },
  })
  return {
    client,
    resetHooks() { cursor = 0 },
    overlayTarget: () => overlayTarget(),
  }
}

function walk(node, visit) {
  if (!node || typeof node !== 'object') return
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

function findButton(root, label) {
  let found = null
  walk(root, node => {
    if (!found && node.type === 'button' && textOf(node) === label) found = node
  })
  return found
}

test('BETA2-C1 official branch: sidebar -> Workbench target -> OfficialForkPanel keeps the session identity', () => {
  const ui = loadClient()
  assert.equal(typeof ui.client.WorkbenchCore, 'function', 'WorkbenchCore must be available for the session-linked official branch view')

  // 1) 侧栏里的故事操作把 sessionId 一起交给 showWorkbench，避免从侧栏跳到官方分支时丢会话身份。
  ui.resetHooks()
  const pane = ui.client.StoryPaneBody({ sessionId: 'child-session', tab: { visible: true, actions: { close() {} } } })
  const manage = findButton(pane, '查看故事记录')
  assert.ok(manage, 'story pane exposes the story management action')
  manage.props.onClick()
  const target = ui.overlayTarget()
  assert.equal(target?.storyId, 'story-1')
  assert.equal(target?.sessionId, 'child-session', 'story pane action must carry the native session id into the workbench target')
  assert.equal(target?.tabName, 'memory')

  // 2) WorkbenchCore 把 target.sessionId 原样传给官方分支面板，并接上 onError/onNotice。
  ui.resetHooks()
  const tree = ui.client.WorkbenchCore({ target: { storyId: 'story-1', sessionId: 'child-session', tabName: 'diag' }, unified: true, active: true })
  let fork = null
  walk(tree, node => {
    if (!fork && node.type === ui.client.OfficialForkPanel) fork = node
  })
  assert.ok(fork, 'unified workbench renders OfficialForkPanel inside the current topology')
  assert.equal(fork.props.sessionId, 'child-session', 'the official branch panel receives the workbench target session id')
  assert.equal(typeof fork.props.onError, 'function')
  assert.equal(typeof fork.props.onNotice, 'function')
})

test('BETA2-C1 official branch: discovery failures render in place and keep the discover action available', async () => {
  // 3) 宿主返回错误：面板就地显示 alert，不抛异常、不跳转，并可再次尝试发现。
  const failing = loadClient({
    fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({ error: '宿主不可用' }) }),
  })
  const renderPanel = ({ client, resetHooks }, sessionId = 'child-session') => {
    resetHooks()
    return client.OfficialForkPanel({ sessionId, disabled: false, onError: () => {}, onNotice: () => {} })
  }
  let view = renderPanel(failing)
  let discover = findButton(view, '检查当前会话是否为官方分支')
  assert.ok(discover, 'official branch panel renders the discovery action in place')
  await discover.props.onClick()
  view = renderPanel(failing)
  let alert = null
  walk(view, node => {
    if (node.type === 'p' && node.props.role === 'alert') alert = node
  })
  assert.ok(alert, 'discovery transport failure renders an in-place alert')
  assert.match(textOf(alert), /宿主不可用/)
  assert.ok(findButton(view, '检查当前会话是否为官方分支'), 'after a failed discovery the discover action remains available')
  assert.equal(alert.props.className, 'rplab-error')

  // 4) 无候选（not-seeded）：同样就地给出原因，不跳转。
  const empty = loadClient({
    fetchImpl: async () => ({ ok: true, json: async () => ({ candidates: [], reason: 'not-seeded' }) }),
  })
  view = renderPanel(empty)
  discover = findButton(view, '检查当前会话是否为官方分支')
  await discover.props.onClick()
  view = renderPanel(empty)
  let notice = ''
  walk(view, node => {
    if (node.type === 'p' && node.props.role === 'status') notice += textOf(node)
  })
  assert.match(notice, /未发现可认领的官方分支：当前会话不是从官方消息分支创建的子会话/)
  assert.ok(findButton(view, '检查当前会话是否为官方分支'), 'after an empty discovery the discover action remains available')
})
