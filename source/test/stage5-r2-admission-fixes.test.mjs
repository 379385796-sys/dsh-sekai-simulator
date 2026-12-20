import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  KNOWN_PACKAGES,
  readAdmissionPolicy,
  filterPromptAssembly,
  shouldDropMessageSource,
} from '../plugin-admission.js'
import { ensureAgentAdmission } from '../agent.js'

// Stage 5 Round 2 real-host fixes (admission-verification.md D1/D3/D5):
// - D1: late-registered tools (dsh-mnemon registers asynchronously) must be
//   restricted through `tools/change` before the first model request.
// - D3: author deny / allow:[] must strip dsh-prompt-inject's `user:prompt-inject`
//   prompt section.
// - D5: `kind: 'plugin:<pkg>'` must be identified by `<pkg>`, not by the literal
//   `plugin:<pkg>` string, so whitelisted packages are not dropped.

const policy = () => readAdmissionPolicy('')
const policyWith = (raw) => {
  const dir = mkdtempSync(join(tmpdir(), 'sekai-adm-fixes-'))
  try {
    writeFileSync(join(dir, 'plugin-admission.json'), JSON.stringify(raw))
    return readAdmissionPolicy(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('D3: dsh-prompt-inject section is kept by default and removed by deny or empty allow', () => {
  assert.ok(KNOWN_PACKAGES['dsh-prompt-inject'], 'prompt-inject must be a known package')
  const assembly = {
    sections: [{ name: 'user:prompt-inject' }, { name: 'roleplay-lab:rules' }],
    contexts: [{ name: 'user:prompt-inject' }, { name: 'roleplay-lab:story' }],
  }
  const defaults = filterPromptAssembly(policy(), assembly)
  assert.deepEqual(defaults.assembly.sections.map((s) => s.name), ['user:prompt-inject', 'roleplay-lab:rules'])
  assert.deepEqual(defaults.assembly.contexts.map((c) => c.name), ['user:prompt-inject', 'roleplay-lab:story'])

  for (const raw of [
    { deny: ['dsh-prompt-inject'] },
    { allow: [] },
    { allow: ['billion-context', 'dsh-ai-exporter'] },
  ]) {
    const out = filterPromptAssembly(policyWith(raw), assembly)
    assert.deepEqual(out.assembly.sections.map((s) => s.name), ['roleplay-lab:rules'], JSON.stringify(raw))
    assert.deepEqual(out.assembly.contexts.map((c) => c.name), ['roleplay-lab:story'], JSON.stringify(raw))
    assert.deepEqual(out.sections, ['user:prompt-inject'])
  }

  // Unknown third-party prompt names are outside attribution (documented boundary).
  const unknown = filterPromptAssembly(policyWith({ deny: ['dsh-prompt-inject'] }), {
    sections: [{ name: 'unknown-helper:prompt' }], contexts: [],
  })
  assert.deepEqual(unknown.assembly.sections.map((s) => s.name), ['unknown-helper:prompt'])
})

test('D5: plugin:<pkg> message sources are matched by package name', () => {
  const defaults = policy()
  assert.equal(shouldDropMessageSource(defaults, { kind: 'plugin:billion-context' }), false)
  assert.equal(shouldDropMessageSource(defaults, { kind: 'plugin:dsh-prompt-inject' }), false)
  assert.equal(shouldDropMessageSource(defaults, { kind: 'plugin:dsh-ai-exporter' }), false)
  assert.equal(shouldDropMessageSource(defaults, { kind: 'plugin:dsh-mnemon' }), true)
  assert.equal(shouldDropMessageSource(defaults, { kind: 'plugin:unknown-helper' }), true)
  assert.equal(shouldDropMessageSource(defaults, { plugin: 'billion-context', kind: 'plugin:billion-context' }), false)
  assert.equal(shouldDropMessageSource(defaults, { kind: 'plugin' }), false)

  assert.equal(shouldDropMessageSource(policyWith({ deny: ['dsh-prompt-inject'] }), { kind: 'plugin:dsh-prompt-inject' }), true)
  assert.equal(shouldDropMessageSource(policyWith({ allow: [] }), { kind: 'plugin:billion-context' }), true)
})

test('D1: a tool registered after agent creation is restricted through tools/change', () => {
  const events = new EventEmitter()
  const toolNames = ['read']
  const denied = new Set()
  let restrictCalls = 0
  const tools = {
    getAll: (agent) => agent === target ? toolNames.filter((name) => !denied.has(name)).map((name) => ({ name })) : [],
    restrict: ({ deny }) => {
      restrictCalls += 1
      for (const name of deny) denied.add(name)
      events.emit('tools/change')
    },
  }
  const target = {
    id: 'agent-late-tools',
    ctx: { on: (event, handler) => events.on(event, handler), tools },
  }
  const agent = { ...target, ctx: { ...target.ctx, tools: { ...tools, getAll: () => tools.getAll(target) } } }
  const ctx = { roleplayLab: { dataDir: '' }, logger: { warn: () => {} } }

  ensureAgentAdmission(ctx, agent)
  assert.equal(restrictCalls, 0)
  assert.deepEqual(tools.getAll(target).map((tool) => tool.name), ['read'])

  // Third-party plugin (mnemon) finishes async registration and emits the
  // registry change; the watcher must restrict the denied tool immediately.
  toolNames.push('mnemon_recall', 'mnemon_status')
  events.emit('tools/change')
  assert.deepEqual([...denied].sort(), ['mnemon_recall', 'mnemon_status'])
  assert.deepEqual(tools.getAll(target).map((tool) => tool.name), ['read'])

  // A second change does not re-restrict already handled names.
  events.emit('tools/change')
  assert.equal(restrictCalls, 2)
  assert.deepEqual(tools.getAll(target).map((tool) => tool.name), ['read'])
})
