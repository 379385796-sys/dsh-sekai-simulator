import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import test from 'node:test'

// Phase 03 / F-UI-05：故事设定对话框的可访问性行为（初始焦点、背景隔离、
// Tab 焦点陷阱、Escape 脏检查、关闭后焦点恢复、只读字段），以及 F-UI-08 的
// FileReader 错误信息与 ForkClaimBanner 卸载竞态残留。用最小 hooks 运行时
// 真实挂载组件；FakeElement 只实现被测代码用到的那一小块 DOM API。

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

const ok = body => ({ ok: true, status: 200, json: async () => body })
const fail = (status, error) => ({ ok: false, status, json: async () => ({ error }) })

const DEFAULT_TAB_INDEX = { BUTTON: 0, INPUT: 0, SELECT: 0, TEXTAREA: 0, A: 0, SUMMARY: 0 }

class FakeElement {
  constructor(tag, doc) {
    this.tagName = String(tag).toUpperCase()
    this.nodeType = 1
    this.ownerDocument = doc
    this.attributes = new Map()
    this.children = []
    this.parentElement = null
    this.parentNode = null
    this.style = {}
    this.disabled = false
    this.readOnly = false
    this.textContent = ''
    this.tabIndex = DEFAULT_TAB_INDEX[this.tagName] ?? -1
    this.open = false
    this.__handlers = {}
    this.__props = {}
  }

  get id() { return this.getAttribute('id') || '' }
  set id(value) { this.setAttribute('id', value) }
  get className() { return this.getAttribute('class') || '' }
  set className(value) { this.setAttribute('class', value) }
  get inert() { return this.hasAttribute('inert') }
  set inert(value) { if (value) this.setAttribute('inert', ''); else this.removeAttribute('inert') }

  setAttribute(name, value) {
    const key = String(name).toLowerCase()
    this.attributes.set(key, String(value))
    if (key === 'tabindex') this.tabIndex = Number(value)
    if (key === 'disabled') this.disabled = true
    if (key === 'readonly') this.readOnly = true
    if (key === 'value') this.value = String(value)
  }

  getAttribute(name) {
    const key = String(name).toLowerCase()
    return this.attributes.has(key) ? this.attributes.get(key) : null
  }

  removeAttribute(name) {
    const key = String(name).toLowerCase()
    this.attributes.delete(key)
    if (key === 'disabled') this.disabled = false
    if (key === 'readonly') this.readOnly = false
    if (key === 'tabindex') this.tabIndex = DEFAULT_TAB_INDEX[this.tagName] ?? -1
  }

  hasAttribute(name) { return this.attributes.has(String(name).toLowerCase()) }

  get isConnected() {
    let node = this
    while (node.parentElement) node = node.parentElement
    return node === this.ownerDocument.body
  }

  contains(node) {
    let current = node
    while (current) {
      if (current === this) return true
      current = current.parentElement
    }
    return false
  }

  focus() {
    for (let node = this; node; node = node.parentElement) if (node.hasAttribute?.('inert')) return
    if (this.disabled) return
    if (this.style.visibility === 'hidden' || this.style.display === 'none') return
    this.ownerDocument.activeElement = this
  }

  // 原生 <dialog> 的最小模态行为：打开/关闭状态（焦点陷阱与 Esc 由处理器覆盖）。
  showModal() {
    this.open = true
    this.setAttribute('open', '')
  }

  close() {
    this.open = false
    this.removeAttribute('open')
  }

  getClientRects() {
    return this.style.display === 'none' || this.style.visibility === 'hidden' ? [] : [{}]
  }

  _matchPart(part) {
    let notDisabled = false
    if (part.includes(':not(:disabled)')) { notDisabled = true; part = part.replace(':not(:disabled)', '') }
    if (part === ':disabled') return this.disabled
    let matched = true
    const tag = /^([a-z][a-z0-9]*)/i.exec(part)
    if (tag) { matched = this.tagName === tag[1].toUpperCase(); part = part.slice(tag[0].length) }
    if (matched) {
      for (const match of part.matchAll(/\.([\w-]+)/g)) {
        if (!this.className.split(/\s+/).includes(match[1])) { matched = false; break }
      }
    }
    if (matched) {
      for (const match of part.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)) {
        const name = match[1]
        if (!this.hasAttribute(name)) { matched = false; break }
        if (match[2] !== undefined && this.getAttribute(name) !== match[2]) { matched = false; break }
      }
    }
    if (matched && notDisabled) matched = !this.disabled
    return matched
  }

  matches(selector) {
    return String(selector).split(',').some(part => {
      const trimmed = part.trim()
      return trimmed ? this._matchPart(trimmed) : false
    })
  }

  closest(selector) {
    for (let node = this; node; node = node.parentElement) if (node.matches(selector)) return node
    return null
  }

  appendChild(child) {
    child.parentElement = this
    child.parentNode = this
    this.children.push(child)
    return child
  }

  querySelectorAll(selector) {
    const found = []
    const visit = element => {
      for (const child of element.children) {
        if (child.matches(selector)) found.push(child)
        visit(child)
      }
    }
    visit(this)
    return found
  }

  querySelector(selector) { return this.querySelectorAll(selector)[0] || null }
}

class FakeDocument {
  constructor() {
    this.body = new FakeElement('body', this)
    this.head = new FakeElement('head', this)
    this.activeElement = null
  }
  createElement(tag) { return new FakeElement(tag, this) }
  getElementById(id) {
    let found = null
    const visit = element => {
      for (const child of element.children) {
        if (child.id === id) found = child
        else visit(child)
      }
    }
    visit(this.body)
    visit(this.head)
    return found
  }
  querySelector(selector) { return this.body.querySelector(selector) }
  querySelectorAll(selector) { return this.body.querySelectorAll(selector) }
}

function createRuntime() {
  const instances = new Map()
  let current = null
  let tick = 0
  let dirty = false
  let pendingEffects = []
  let errors = []
  let onTree = null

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
    return { ...node, __path: path, children: (node.children || []).map((child, index) => renderNode(child, path + '/' + index)) }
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
    setOnTree(fn) { onTree = fn },
    render(node) {
      tick += 1
      dirty = false
      pendingEffects = []
      const tree = renderNode(node, '0')
      if (onTree) onTree(tree)
      commit()
      return tree
    },
    isDirty: () => dirty,
  }
}

function loadClient({ fetchImpl, reducedMotion = true } = {}) {
  const runtime = createRuntime()
  const doc = new FakeDocument()
  const app = new FakeElement('div', doc)
  app.setAttribute('id', 'app')
  const trigger = new FakeElement('button', doc)
  trigger.setAttribute('id', 'trigger')
  trigger.textContent = '打开故事设定'
  app.children = [trigger]
  trigger.parentElement = app
  trigger.parentNode = app
  doc.body.children = [app]
  app.parentElement = doc.body
  app.parentNode = doc.body
  doc.activeElement = trigger

  const registry = new Map()
  const body = doc.body

  const collect = (value, out) => {
    if (value == null || typeof value !== 'object') return
    if (Array.isArray(value)) { for (const item of value) collect(item, out); return }
    out.push(value)
  }

  const build = (node, parent) => {
    if (node == null || typeof node !== 'object' || node.type == null) return null
    const path = node.__path
    let el = registry.get(path)
    if (!el || el.tagName !== String(node.type).toUpperCase()) {
      el = new FakeElement(node.type, doc)
      registry.set(path, el)
    }
    el.parentElement = parent
    el.parentNode = parent
    el.attributes = new Map()
    el.disabled = false
    el.readOnly = false
    el.tabIndex = DEFAULT_TAB_INDEX[el.tagName] ?? -1
    el.__props = node.props || {}
    el.__handlers = {}
    for (const [name, value] of Object.entries(el.__props)) {
      if (name === 'ref' || name === 'key' || name === 'children' || name === 'style') continue
      if (name.startsWith('on')) {
        if (typeof value === 'function') el.__handlers[name] = value
        continue
      }
      if (value === undefined || value === null || value === false) continue
      const attr = name === 'className' ? 'class' : name === 'htmlFor' ? 'for' : name === 'tabIndex' ? 'tabindex' : name === 'readOnly' ? 'readonly' : name.toLowerCase()
      if (value === true) el.setAttribute(attr, '')
      else el.setAttribute(attr, String(value))
    }
    const text = textOf(node)
    el.textContent = text
    const kids = []
    for (const child of node.children || []) collect(child, kids)
    el.children = []
    for (const child of kids) {
      const built = build(child, el)
      if (built) el.children.push(built)
    }
    const ref = el.__props.ref
    if (typeof ref === 'function') ref(el)
    else if (ref && typeof ref === 'object') ref.current = el
    return el
  }

  const hydrate = tree => {
    const roots = []
    const nodes = []
    collect(tree, nodes)
    for (const node of nodes) {
      const el = build(node, body)
      if (el) roots.push(el)
    }
    body.children = [app, ...roots]
    for (const el of body.children) { el.parentElement = body; el.parentNode = body }
  }
  runtime.setOnTree(hydrate)

  const sidebarListeners = new Map()
  const timers = { next: 0, pending: new Map(), cleared: [] }
  const window = {
    confirm: () => { window.confirmCalls += 1; return true },
    confirmCalls: 0,
    matchMedia: () => ({ matches: reducedMotion }),
    requestAnimationFrame: fn => { fn(0); return 0 },
    cancelAnimationFrame() {},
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
    '    exports.apply = apply\n    exports.__test = { StorySetupSheet, ForkClaimBanner, openStorySetup, closeStorySetup, subscribeSetupSheet, ensureStoryStyle, STORY_NATIVE_CSS, confirmLayerCss, maintenanceCss, WorkbenchDialog, MaintenancePanel }\n',
  )
  assert.ok(instrumented.includes('exports.__test = { StorySetupSheet'), 'test anchor: __test exports')
  runInNewContext(instrumented, {
    console,
    AbortController,
    setTimeout,
    clearTimeout,
    URLSearchParams,
    crypto: { randomUUID: () => 'uuid-' + (++uuid) },
    URL: { createObjectURL: () => 'blob:fake', revokeObjectURL() {} },
    document: doc,
    getComputedStyle: el => ({ visibility: el.style.visibility || 'visible' }),
    requestAnimationFrame: window.requestAnimationFrame,
    cancelAnimationFrame: window.cancelAnimationFrame,
    FileReader: class FakeFileReader {
      readAsDataURL() {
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
  return { client, runtime, window, timers, document: doc, app, trigger }
}

async function flush(runtime, node, rounds = 10) {
  let tree = null
  for (let index = 0; index < rounds; index += 1) {
    tree = runtime.render(node)
    await new Promise(resolve => setTimeout(resolve, 0))
  }
  return tree
}

function runTimers(ui) {
  for (let guard = 0; guard < 20; guard += 1) {
    const pending = [...ui.timers.pending.entries()]
    if (!pending.length) return
    for (const [id, timer] of pending) {
      ui.timers.pending.delete(id)
      timer.fn()
    }
  }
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

function findNode(root, predicate) {
  let found = null
  walk(root, node => { if (!found && predicate(node)) found = node })
  return found
}

function buttons(root, label) {
  const found = []
  walk(root, node => {
    if (node.type === 'button' && textOf(node).includes(label)) found.push(node)
  })
  return found
}

function component(ui, name, props = {}) {
  const type = ui.client.__test[name]
  assert.equal(typeof type, 'function', 'component exported for test: ' + name)
  return { type, props, children: [] }
}

function pressKey(element, key, options = {}) {
  let prevented = false
  let stopped = false
  const handler = element.__handlers.onKeyDown
  assert.equal(typeof handler, 'function', 'keydown handler is attached')
  handler({
    key,
    shiftKey: Boolean(options.shiftKey),
    preventDefault() { prevented = true },
    stopPropagation() { stopped = true },
  })
  return { prevented, stopped }
}

function readyDraft(overrides = {}) {
  return {
    storyId: null,
    mode: 'formal',
    started: false,
    editable: true,
    opening: { rawPrompt: '', attachments: [], sections: { background: '' } },
    ...overrides,
  }
}

function baseFetch(draft) {
  return async url => {
    if (url.startsWith('/x-rp-lab/journey/session?')) return ok(draft)
    if (url === '/x-rp-lab/rules/readiness') return ok({ readiness: { valid: true, canDeploy: false, upgradeAvailable: false } })
    return ok({})
  }
}

test('F-UI-05 StorySetupSheet: initial focus, background inert, Tab trap and focus restore on close', async () => {
  const ui = loadClient({ fetchImpl: baseFetch(readyDraft()) })
  const root = component(ui, 'StorySetupSheet', { sessionId: 'sess-a11y', initialTab: 'background' })
  await flush(ui.runtime, root)

  const sheet = ui.document.querySelector('.sekai-sheet')
  assert.ok(sheet, 'dialog section is rendered')
  assert.ok(ui.document.activeElement === sheet, 'initial focus moves to the dialog container')
  assert.equal(ui.app.getAttribute('inert'), '', 'background is inert while the dialog is open')
  assert.equal(ui.app.getAttribute('aria-hidden'), 'true', 'background is hidden from assistive technology')

  const controls = sheet.querySelectorAll('button:not(:disabled)')
  assert.ok(controls.length >= 2, 'dialog has multiple focusable controls')
  const first = controls[0]
  const last = controls.at(-1)

  last.focus()
  assert.ok(ui.document.activeElement === last, 'last control receives focus')
  assert.equal(pressKey(sheet, 'Tab').prevented, true, 'Tab on the last control is handled by the trap')
  assert.ok(ui.document.activeElement === first, 'Tab wraps from the last control to the first')

  first.focus()
  assert.equal(pressKey(sheet, 'Tab', { shiftKey: true }).prevented, true, 'Shift+Tab on the first control is handled by the trap')
  assert.ok(ui.document.activeElement === last, 'Shift+Tab wraps from the first control to the last')

  // inert 背景中的真实 focus() 会被浏览器拦截；这里直接模拟焦点泄漏到背景，
  // 验证 Tab 仍会被拉回对话框。
  ui.document.activeElement = ui.trigger
  assert.ok(ui.document.activeElement === ui.trigger, 'simulated focus leak points at the background trigger')
  assert.equal(pressKey(sheet, 'Tab').prevented, true)
  assert.ok(ui.document.activeElement === first, 'Tab from outside the dialog is pulled back inside')

  let closes = 0
  const unsubscribe = ui.client.__test.subscribeSetupSheet(() => { closes += 1 })
  const escape = pressKey(sheet, 'Escape')
  assert.equal(escape.prevented, true, 'Escape is handled by the dialog, not a global window listener')
  assert.equal(closes, 1, 'Escape on a clean dialog closes the setup sheet')
  assert.equal(ui.window.confirmCalls, 0, 'no window.confirm prompt is used')
  assert.equal(ui.document.querySelector('.sekai-confirm-card'), null, 'clean Escape opens no discard confirmation')
  unsubscribe()

  ui.runtime.render(null)
  assert.ok(ui.document.activeElement === ui.trigger, 'closing the dialog restores focus to the trigger')
  assert.equal(ui.app.hasAttribute('inert'), false, 'background inert attribute is restored on close')
  assert.equal(ui.app.hasAttribute('aria-hidden'), false, 'background aria-hidden is restored on close')
})

test('F-UI-05 StorySetupSheet: dirty Escape opens in-dialog confirmation, cancel refocuses the sheet, confirm closes', async () => {
  const ui = loadClient({ fetchImpl: baseFetch(readyDraft({ opening: { rawPrompt: '', attachments: [], sections: { background: '旧背景' } } })) })
  const root = component(ui, 'StorySetupSheet', { sessionId: 'sess-dirty', initialTab: 'background' })
  await flush(ui.runtime, root)

  let sheet = ui.document.querySelector('.sekai-sheet')
  const textarea = sheet.querySelector('textarea')
  assert.ok(textarea, 'background textarea is rendered')
  textarea.__handlers.onChange({ target: { value: '新背景' } })
  await flush(ui.runtime, root)

  let closes = 0
  const unsubscribe = ui.client.__test.subscribeSetupSheet(() => { closes += 1 })

  pressKey(sheet, 'Escape')
  assert.equal(closes, 0, 'dirty Escape does not close immediately')
  await flush(ui.runtime, root)

  const card = ui.document.querySelector('.sekai-confirm-card')
  assert.ok(card, 'dirty Escape opens an in-dialog confirmation')
  assert.match(card.textContent, /放弃尚未保存的故事设定/)
  assert.equal(sheet.getAttribute('inert'), '', 'the sheet behind the confirmation is inert')
  assert.equal(sheet.getAttribute('aria-hidden'), 'true', 'the sheet behind the confirmation is aria-hidden')
  assert.ok(card.contains(ui.document.activeElement) === true, 'focus moves into the confirmation card, not an inert region')
  assert.equal(ui.window.confirmCalls, 0, 'window.confirm is never used for the dirty check')

  // 确认层打开时，焦点应停留在确认层；对 sheet 的 Escape 处理器是空操作。
  pressKey(sheet, 'Escape')
  await flush(ui.runtime, root)
  assert.ok(ui.document.querySelector('.sekai-confirm-card'), 'Escape on the inert sheet does not dismiss the confirmation')
  assert.equal(closes, 0)

  const cancel = card.querySelectorAll('button').find(button => button.textContent === '取消')
  assert.ok(cancel, 'confirmation offers a cancel button')
  assert.ok(ui.document.activeElement === cancel, 'confirmation initially focuses cancel')
  cancel.__handlers.onClick({ preventDefault() {} })
  runTimers(ui)
  await flush(ui.runtime, root)
  assert.equal(ui.document.querySelector('.sekai-confirm-card'), null, 'cancel closes the confirmation')
  assert.equal(closes, 0, 'cancel keeps the sheet open')
  assert.equal(sheet.hasAttribute('inert'), false, 'sheet is interactive again after cancel')
  assert.equal(sheet.getAttribute('aria-hidden'), null, 'aria-hidden is removed after cancel')
  assert.ok(ui.document.activeElement === sheet, 'focus returns to the sheet after cancel')

  pressKey(sheet, 'Escape')
  await flush(ui.runtime, root)
  const cardAgain = ui.document.querySelector('.sekai-confirm-card')
  assert.ok(cardAgain, 'dirty Escape opens the confirmation again')
  const discard = cardAgain.querySelectorAll('button').find(button => button.textContent === '放弃并关闭')
  assert.ok(discard, 'confirmation offers discard')
  discard.__handlers.onClick({ preventDefault() {} })
  runTimers(ui)
  await flush(ui.runtime, root)
  assert.equal(closes, 1, 'confirming discard closes the setup sheet')
  unsubscribe()

  ui.runtime.render(null)
  assert.ok(ui.document.activeElement === ui.trigger, 'unmounting restores focus to the trigger')
  assert.equal(ui.app.hasAttribute('inert'), false, 'background attributes are restored after confirm+close')
  assert.equal(ui.app.hasAttribute('aria-hidden'), false)
})

test('F-UI-05 StorySetupSheet: read-only stories render native readOnly fields and remove destructive image controls', async () => {
  const draft = readyDraft({
    storyId: 'story-locked',
    started: true,
    editable: false,
    prologue: '旧背景',
    opening: {
      rawPrompt: '',
      sections: { background: '旧背景' },
      files: [],
      attachments: [{ mediaType: 'image/png', data: 'AAAA', name: 'a.png', section: 'background', note: '说明', sha256: 's1' }],
    },
  })
  const ui = loadClient({ fetchImpl: baseFetch(draft) })
  const root = component(ui, 'StorySetupSheet', { sessionId: 'sess-readonly', initialTab: 'background' })
  await flush(ui.runtime, root)

  const sheet = ui.document.querySelector('.sekai-sheet')
  assert.ok(sheet, 'dialog section is rendered')
  const body = sheet.querySelector('.sekai-sheet-body')
  assert.ok(body.className.includes('is-readonly'), 'read-only body class is applied')

  const textarea = sheet.querySelector('textarea')
  assert.ok(textarea, 'background textarea is shown read-only')
  assert.equal(textarea.readOnly, true, 'textarea uses native readOnly, not pointer-events blocking')
  assert.equal(textarea.hasAttribute('readonly'), true, 'textarea has the readonly attribute')
  assert.equal(textarea.getAttribute('aria-readonly'), 'true', 'textarea exposes aria-readonly')

  const noteInputs = sheet.querySelectorAll('input')
  assert.ok(noteInputs.length >= 1, 'image note input is rendered')
  for (const input of noteInputs) {
    assert.equal(input.readOnly, true, 'image note input is readOnly too')
    assert.equal(input.hasAttribute('readonly'), true)
  }

  const removeButtons = sheet.querySelectorAll('button').filter(button => button.getAttribute('title') === '移除图片' || button.getAttribute('aria-label') === '移除图片')
  assert.equal(removeButtons.length, 0, 'read-only sheet does not render image remove buttons')

  const drop = sheet.querySelector('.sekai-sheet-drop-zone')
  assert.ok(drop, 'drop zone wrapper remains for layout')
  assert.equal(drop.__handlers.onDrop, undefined, 'read-only drop zone has no drop handler')
  assert.equal(drop.__handlers.onDragEnter, undefined, 'read-only drop zone has no drag handler')
  assert.equal(drop.__handlers.onDragOver, undefined)
})

test('F-UI-08 residual: all FileReader paths turn ProgressEvent failures into readable errors, and ForkClaimBanner unmount race schedules no timer', async () => {
  assert.doesNotMatch(source, /reader\.onerror = reject\b/, 'no FileReader error handler forwards a ProgressEvent as the displayed message')
  const errorPattern = /reader\.onerror = \(\) => reject\(new Error\('无法读取图片「' \+ file\.name \+ '」，请重试或更换图片。'\)\)/g
  assert.equal((source.match(errorPattern) || []).length, 3, 'StorySetupSheet + JourneyForm + JourneyStudio all use the readable fallback')
  assert.equal((source.match(/reader\.onabort = \(\) => reject\(/g) || []).length, 3, 'aborted reads also reject with readable copy')
  assert.match(source, /catch \(failure\) \{ setError\(failureMessage\(failure\) \|\| '无法读取所选图片，请重试。'\) \} finally \{ setBusy\(''\) \}/)
  assert.match(source, /catch \(failure\) \{ setError\(failureMessage\(failure\) \|\| '公共规则部署失败，请重试。'\); await refreshRules\(\)\.catch\(\(\) => \{\}\) \} finally \{ setBusy\(''\) \}/)

  let releaseAdopt
  const adoptGate = new Promise(resolve => { releaseAdopt = resolve })
  const ui = loadClient({
    fetchImpl: async url => {
      if (url.includes('/native-fork/discover')) return ok({ candidates: [{ parentStoryId: 'parent-story', atSeq: 7, inheritedEventCount: 4 }] })
      if (url.includes('/native-fork/adopt-official')) return adoptGate
      return ok({})
    },
  })
  const root = component(ui, 'ForkClaimBanner', { sessionId: 'child-unmount-race' })
  const tree = await flush(ui.runtime, root)
  const adopt = buttons(tree, '核对并认领此分支')[0]
  assert.ok(adopt, 'candidate offers adopt')
  const pending = adopt.props.onClick()
  ui.runtime.render(null) // unmount while adopt is still in flight
  releaseAdopt(ok({ status: 'restored' }))
  await pending
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(ui.timers.pending.size, 0, 'a late adopt response after unmount does not schedule the 1600ms refresh timer')
})

test('F-UI-01 residual: legacy session-read failure copy no longer claims native conversation deletion', () => {
  assert.equal(/可归档、仅删 SEKAI 资料或删除故事及原生对话/.test(source), false, 'legacy session-read copy no longer promises deleting the native conversation')
  assert.ok(/无法读取该故事的原生会话（宿主日志缺失或损坏：' \+ raw \+ '）。故事资料仍可管理：可归档或仅删 SEKAI 自有数据，不删除原生会话；无法读取的会话不会被当作已删除。/.test(source), 'legacy copy matches the fail-closed deletion boundary')
})

// B11 回归：故事设定面板的脏数据确认层是独立 portal，必须随 ensureStoryStyle()
// 注入自己的主题变量、遮罩、卡片和按钮样式（旧管理界面的 maintenanceCss 不会
// 出现在宿主会话页里）；同时 inert 必须用布尔 true，否则宿主 React 会丢弃该属性。
test('B11/F-UI-05 regression: discard confirmation CSS ships with ensureStoryStyle and shares one block with maintenance CSS', async () => {
  const ui = loadClient({ fetchImpl: baseFetch(readyDraft()) })
  const { ensureStoryStyle, STORY_NATIVE_CSS, confirmLayerCss, maintenanceCss } = ui.client.__test
  assert.equal(typeof ensureStoryStyle, 'function')
  assert.equal(typeof confirmLayerCss, 'string')
  assert.ok(confirmLayerCss.length > 500, 'confirmation CSS block is a real stylesheet, not a stub')

  ensureStoryStyle()
  ensureStoryStyle()
  const styles = ui.document.head.querySelectorAll('style')
  assert.equal(styles.length, 1, 'ensureStoryStyle injects exactly one style element')
  const style = styles[0]
  assert.equal(style.id, 'sekai-stage4-style')
  const injected = style.textContent

  // 每一条都是真实浏览器里缺失过的规则：position static/无遮罩/卡片透明/原生按钮。
  for (const needle of [
    '.sekai-confirm-layer {',
    'position: fixed; inset: 0; z-index: 20;',
    'background: rgb(15 17 21 / 24%);',
    '.sekai-confirm-card {',
    'width: min(440px, 100%);',
    'background: var(--sekai-raised);',
    '.sekai-confirm-card .rplab-btn {',
    '.sekai-confirm-card .rplab-btn.danger {',
    '.sekai-confirm-card .rplab-btn.primary {',
    '.sekai-confirm-layer :focus-visible {',
    '@media (max-width: 560px) {',
    '@media (max-width: 390px) {',
    'prefers-reduced-motion: reduce',
  ]) {
    assert.ok(injected.includes(needle), 'ensureStoryStyle injects confirmation rule: ' + needle)
  }
  // 主题变量必须由确认层自己声明（不再依赖 .rplab-overlay 祖先）。
  for (const variable of ['--sekai-text: var(--dsw-alias-label-primary', '--sekai-raised: var(--dsw-alias-bg-layer-2', '--sekai-error: var(--dsw-alias-state-error-primary', '--sekai-hairline: color-mix']) {
    const at = injected.indexOf(variable)
    assert.ok(at > 0, 'confirm layer declares ' + variable)
    const layerAt = injected.indexOf('.sekai-confirm-layer {')
    assert.ok(at > layerAt && at < injected.indexOf('}', at), 'theme token ' + variable + ' is declared inside .sekai-confirm-layer')
  }
  // 旧管理界面的 maintenanceCss 与新面板注入的是同一个块，避免出现两套会漂移的规则。
  assert.ok(STORY_NATIVE_CSS.includes(confirmLayerCss), 'STORY_NATIVE_CSS embeds confirmLayerCss')
  assert.ok(maintenanceCss.includes(confirmLayerCss), 'maintenanceCss embeds the same confirmLayerCss')
  assert.equal((maintenanceCss.match(/\.sekai-confirm-card \.rplab-btn\.danger \{/g) || []).length, 1, 'confirm rules are not duplicated inside maintenanceCss')
  assert.equal((injected.match(/\.sekai-confirm-card \.rplab-btn\.danger \{/g) || []).length, 1, 'confirm rules are not duplicated inside the injected story style')

  const root = component(ui, 'StorySetupSheet', { sessionId: 'sess-inert-prop', initialTab: 'background' })
  await flush(ui.runtime, root)
  const sheet = ui.document.querySelector('.sekai-sheet')
  const area = sheet.querySelector('textarea')
  area.__handlers.onChange({ target: { value: 'B11 脏数据' } })
  await flush(ui.runtime, root)
  pressKey(sheet, 'Escape')
  await flush(ui.runtime, root)
  assert.ok(ui.document.querySelector('.sekai-confirm-card'), 'dirty Escape opens the confirmation')
  assert.equal(sheet.__props.inert, true, 'sheet is given boolean inert=true (empty string is dropped by host React)')
  assert.equal(sheet.inert, true)
  assert.equal(sheet.getAttribute('inert'), '', 'inert attribute is present on the underlying section')
  assert.equal(sheet.getAttribute('aria-hidden'), 'true')
  assert.equal((source.match(/inert: confirmDiscard \? '' : undefined/g) || []).length, 0, 'no legacy empty-string inert prop remains')
  assert.match(source, /inert: confirmDiscard \? true : undefined/, 'inert uses the boolean-true prop form')

  const cancel = ui.document.querySelector('.sekai-confirm-card').querySelectorAll('button').find(button => button.textContent === '取消')
  cancel.__handlers.onClick({ preventDefault() {} })
  runTimers(ui)
  await flush(ui.runtime, root)
  assert.equal(sheet.__props.inert, undefined, 'inert prop is removed again when the confirmation closes')
  assert.equal(sheet.hasAttribute('inert'), false)
})

// B11 真实界面回归：从宿主设置页打开“故事数据维护”时，宿主的设置浮层在对话框打开后
// 才把焦点收回到自己的触发按钮；焦点落到对话框外后浏览器会把 activeElement 退到 BODY。
// 对话框在首帧后补一次初始焦点（仅当焦点不在对话框内），并且不得抢走对话框内已有的焦点。

function maintenanceFetch({ failActive = false, failArchived = false } = {}) {
  const state = { failActive, failArchived }
  state.fetch = async url => {
    if (url === '/x-rp-lab/stories') {
      if (state.failActive) return fail(500, 'B11 注入：故事列表读取失败（测试）')
      return ok({ stories: [] })
    }
    if (url === '/x-rp-lab/stories?state=archived') {
      if (state.failArchived) return fail(500, 'B11 注入：已封存故事读取失败（测试）')
      return ok({ stories: [] })
    }
    if (url === '/x-rp-lab/rules/readiness') return ok({ readiness: { valid: true, canDeploy: false, upgradeAvailable: false } })
    return ok({})
  }
  return state
}

test('B11 maintenance dialog: initial focus is re-asserted after the host steals it to the background', async () => {
  const fetchState = maintenanceFetch()
  const ui = loadClient({ fetchImpl: fetchState.fetch })
  const root = component(ui, 'WorkbenchDialog', { target: { maintenance: true } })
  await flush(ui.runtime, root)
  const dialog = ui.document.querySelector('dialog.sekai-maint-overlay')
  assert.ok(dialog, 'maintenance dialog is mounted')
  assert.equal(dialog.open, true, 'native showModal() keeps the dialog open')
  const close = dialog.querySelector('.rplab-close')
  assert.ok(close, 'dialog has a 关闭 button')
  assert.equal(ui.document.activeElement, close, 'first paint focuses the 关闭 button')

  // 真实浏览器里宿主在对话框获得初始焦点约 15ms 后把焦点收回设置触发器；焦点离开模态后
  // Chrome 将 activeElement 落到 BODY。这里直接模拟“焦点已在对话框外”。
  ui.document.activeElement = ui.trigger
  runTimers(ui)
  assert.equal(ui.document.activeElement, close, 'delayed retry moves focus back to 关闭 when focus ended up outside the dialog')
  runTimers(ui)
  assert.equal(ui.document.activeElement, close, 'no further retry fires after the single guarded retry')
})

test('B11 maintenance dialog: the delayed retry never steals focus that is already inside the dialog', async () => {
  const fetchState = maintenanceFetch()
  const ui = loadClient({ fetchImpl: fetchState.fetch })
  const root = component(ui, 'WorkbenchDialog', { target: { maintenance: true } })
  await flush(ui.runtime, root)
  const dialog = ui.document.querySelector('dialog.sekai-maint-overlay')
  const close = dialog.querySelector('.rplab-close')
  const refresh = dialog.querySelectorAll('button').find(button => button.textContent.includes('刷新'))
  assert.ok(refresh, 'maintenance panel rendered its 刷新 button')
  assert.equal(ui.document.activeElement, close)
  refresh.focus()
  assert.equal(ui.document.activeElement, refresh, 'focus moved inside the dialog')
  ui.timers.pending.size && runTimers(ui)
  assert.equal(ui.document.activeElement, refresh, 'retry leaves focus alone when it is already inside the dialog')
})

test('B11 maintenance dialog: closing the dialog cancels the pending focus retry and restores focus to the opener', async () => {
  const fetchState = maintenanceFetch()
  const ui = loadClient({ fetchImpl: fetchState.fetch })
  const root = component(ui, 'WorkbenchDialog', { target: { maintenance: true } })
  await flush(ui.runtime, root)
  const dialog = ui.document.querySelector('dialog.sekai-maint-overlay')
  assert.equal(ui.document.activeElement, dialog.querySelector('.rplab-close'))
  ui.document.activeElement = ui.trigger
  ui.runtime.render(null)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(dialog.open, false, 'cleanup closes the native dialog')
  assert.equal(ui.timers.pending.size, 0, 'pending focus retry timer is cleared on unmount')
  assert.equal(ui.document.activeElement, ui.trigger, 'focus returns to the still-connected opener')
})

test('B11 maintenance load failure: the empty state is announced as an alert and retry recovers', async () => {
  const fetchState = maintenanceFetch({ failActive: true })
  const ui = loadClient({ fetchImpl: fetchState.fetch })
  const root = component(ui, 'MaintenancePanel', {})
  await flush(ui.runtime, root)
  const stateEl = ui.document.querySelector('.sekai-maint-state')
  assert.ok(stateEl, 'load failure renders the maintenance state block')
  assert.equal(stateEl.getAttribute('role'), 'alert', 'load-failure empty state is exposed as role=alert')
  assert.match(stateEl.textContent, /暂时无法读取故事数据/, 'alert text explains the failure')
  assert.match(stateEl.textContent, /重新读取/, 'automatic retry button stays in the state block')

  fetchState.failActive = false
  const retry = ui.document.querySelectorAll('button').find(button => button.textContent.includes('重新读取'))
  assert.ok(retry, 'retry button exists')
  retry.__handlers.onClick({ preventDefault() {} })
  await flush(ui.runtime, root)
  assert.equal(ui.document.querySelector('.sekai-maint-state[role="alert"]'), null, 'the alert state disappears after a successful retry')
  const afterState = ui.document.querySelector('.sekai-maint-state')
  assert.ok(afterState, 'the empty list state reuses the state block without the alert role')
  assert.equal(afterState.getAttribute('role'), null, 'the non-error empty state is not announced as an alert')
  assert.doesNotMatch(afterState.textContent, /暂时无法读取故事数据/, 'the failure message is gone after a successful retry')
  assert.match(afterState.textContent, /没有需要维护的故事/, 'empty list state is shown after a successful retry')
})
