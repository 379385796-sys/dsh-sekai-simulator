import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  readAdmissionPolicy,
  filterPromptAssembly,
  filterInjectedMessages,
  filterRequestMessages,
  deniedToolNames,
  shouldDropPromptName,
  shouldDropMessageSource,
} from '../plugin-admission.js'

const policy = () => readAdmissionPolicy('')

test('default policy admits the two stable packages and removes mnemon prompt pieces', () => {
  const p = policy()
  assert.deepEqual(p.allowedPackages, ['billion-context', 'dsh-prompt-inject'])
  const assembly = {
    sections: [
      { name: 'mnemon:snapshot-history' },
      { name: 'mnemon:routing' },
      { name: 'user:prompt-inject' },
      { name: 'roleplay-lab:rules' },
      { name: 'tool:read' },
    ],
    contexts: [{ name: 'mnemon:runtime-memory' }, { name: 'user:prompt-inject' }, { name: 'roleplay-lab:story' }],
  }
  const out = filterPromptAssembly(p, assembly)
  assert.deepEqual(out.assembly.sections.map((s) => s.name), ['user:prompt-inject', 'roleplay-lab:rules', 'tool:read'])
  assert.deepEqual(out.assembly.contexts.map((c) => c.name), ['user:prompt-inject', 'roleplay-lab:story'])
  assert.deepEqual(out.sections, ['mnemon:snapshot-history', 'mnemon:routing'])
  assert.deepEqual(out.contexts, ['mnemon:runtime-memory'])
  assert.equal(shouldDropPromptName(p, 'mnemon'), true)
  assert.equal(shouldDropPromptName(p, 'mnemon:strategy'), true)
})

test('messages from identified packages are admitted by stable package name', () => {
  const p = policy()
  const messages = [
    { source: { kind: 'user' } },
    { source: { kind: 'host' } },
    { source: { plugin: 'dsh-mnemon' } },
    { source: { kind: 'plugin:dsh-mnemon-strategy-general' } },
    { source: { kind: 'dsh-mnemon-provider' } },
    { source: { kind: 'mnemon:injected' } },
    { source: { plugin: 'billion-context' } },
    { source: { plugin: 'dsh-prompt-inject' } },
    { source: { plugin: 'unknown-helper' } },
    { source: { kind: 'plugin:unknown-helper' } },
  ]
  const { messages: kept, removed } = filterInjectedMessages(p, messages)
  assert.equal(removed, 6)
  assert.deepEqual(kept.map((m) => m.source), [
    { kind: 'user' },
    { kind: 'host' },
    { plugin: 'billion-context' },
    { plugin: 'dsh-prompt-inject' },
  ])
  assert.equal(shouldDropMessageSource(p, { kind: 'plugin' }), false)
  assert.equal(shouldDropMessageSource(p, null), false)
})

test('request filtering hides mnemon tools and never alters non-matching arrays', () => {
  const p = policy()
  assert.deepEqual(deniedToolNames(p, ['read', 'mnemon_recall', 'mnemon_status', 'bash', 'mnemon_view_route']), [
    'mnemon_recall', 'mnemon_status', 'mnemon_view_route',
  ])
  const original = [{ source: { kind: 'user' } }, { source: { plugin: 'billion-context' } }]
  const request = { messages: original }
  assert.equal(filterRequestMessages(p, request), 0)
  assert.equal(request.messages, original)
  assert.equal(filterRequestMessages(p, null), 0)
})

test('author allow/deny overrides remain versionless and explicit deny wins', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sekai-admission-'))
  try {
    writeFileSync(join(dir, 'plugin-admission.json'), JSON.stringify({
      allow: ['billion-context', 'dsh-prompt-inject', 'dsh-mnemon'],
      deny: ['billion-context'],
      promptPrefixes: ['custom-memory:'],
      toolPrefixes: ['custom_memory_'],
    }))
    const p = readAdmissionPolicy(dir)
    assert.deepEqual(p.allowedPackages, ['dsh-prompt-inject', 'dsh-mnemon'])
    assert.equal(p.errors.length, 0)
    assert.equal(shouldDropPromptName(p, 'mnemon:routing'), false)
    assert.equal(shouldDropPromptName(p, 'custom-memory:inject'), true)
    assert.deepEqual(deniedToolNames(p, ['mnemon_recall', 'custom_memory_read', 'read']), ['custom_memory_read'])
    assert.equal(shouldDropMessageSource(p, { plugin: 'dsh-prompt-inject' }), false)
    assert.equal(shouldDropMessageSource(p, { plugin: 'dsh-mnemon' }), false)
    assert.equal(shouldDropMessageSource(p, { plugin: 'billion-context' }), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
