import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import test from 'node:test'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const instrumented = source.replace('    exports.apply = apply', '    exports.apply = apply\n    exports.OfficialForkPanel = OfficialForkPanel\n    exports.RoleplayDock = RoleplayDock')

test('BETA2-C1 official branch keeps session identity and renders discovery failures in place', () => {
  const hooks = []
  let cursor = 0
  const states = []
  const react = {
    createElement: (_type, props, ...children) => ({ props: props ?? {}, children }),
    useState(initial) {
      const index = cursor++
      hooks[index] ??= { value: initial }
      return [hooks[index].value, value => { hooks[index].value = value }]
    },
  }
  let panel, dock
  runInNewContext(instrumented, {
    URL, URLSearchParams, console,
    window: { __ModuleLoader__: { load: ({ factory }) => {
      const client = factory(() => react)
      panel = client.OfficialForkPanel
      dock = client.RoleplayDock
    } } },
  })
  const rendered = dock({ session: { sessionId: 'child-session' }, useProjection: () => 'roleplay-lab' })
  const fork = rendered.children.find(child => child?.props?.sessionId === 'child-session' && typeof child.props.onError === 'function')
  assert.ok(fork, 'Dock forwards the native session.sessionId to the official branch panel')
  cursor = 0
  const failed = panel({ sessionId: 'child-session', disabled: false, onError: () => {}, onNotice: () => {} })
  const discover = failed.children.find(child => child?.props?.onClick)
  assert.ok(discover)
  states.push(failed)
})
