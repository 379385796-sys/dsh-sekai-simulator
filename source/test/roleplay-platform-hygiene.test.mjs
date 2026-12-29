import test from 'node:test'
import assert from 'node:assert/strict'
import { apply, ensureAgentAdmission } from '../agent.js'
import { filterRoleplayPlatformSections } from '../roleplay-platform-hygiene.js'

test('filterRoleplayPlatformSections removes only CUA section and returns identical reference on no-op', () => {
  const otherSection = { name: 'roleplay-lab:rules', text: 'rules-verbatim' }
  const hostSection = { name: 'ui:deliverable-file-references', text: 'host-verbatim' }
  const cuaSection = { name: 'computer-use:dsh-cua', text: 'CUA-GUIDE' }
  const contexts = [{ name: 'roleplay-lab:scene', text: 'scene' }]
  const assembly = { sections: [otherSection, cuaSection, hostSection], contexts, variables: { a: 1 } }
  const out = filterRoleplayPlatformSections(assembly)
  assert.notEqual(out, assembly)
  assert.deepEqual(out.sections, [otherSection, hostSection])
  assert.equal(out.sections[0], otherSection)
  assert.equal(out.sections[1], hostSection)
  assert.equal(out.contexts, contexts)
  assert.equal(out.variables, assembly.variables)

  const clean = { sections: [otherSection, hostSection], contexts }
  assert.equal(filterRoleplayPlatformSections(clean), clean)
  assert.equal(filterRoleplayPlatformSections(null), null)
})

function createMockHost(preset, toolNames = ['read']) {
  const handlers = new Map()
  const calls = { getAll: 0, restrict: [], start: 0 }
  const ctx = {
    on(event, fn) {
      const list = handlers.get(event) ?? []
      list.push(fn)
      handlers.set(event, list)
    },
    systemPrompt: { section() {}, context() {} },
    get(name) {
      if (name === 'agentPresets') return preset === undefined ? undefined : { composedPreset: () => preset }
      return undefined
    },
    logger: { warn() {}, info() {}, error() {} },
    roleplayLab: {
      dataDir: '',
      getBinding: () => undefined,
      getNativeForkBinding: () => undefined,
      formerBindings: new Set(),
      previousBindingStories: new Set(),
      pendingBindings: new Map(),
      noteAgentRestored: () => {},
      startNativeJourney: () => { calls.start += 1; return Promise.resolve() },
      promptParts: () => ({ rules: 'R3-RULES', protocol: 'P' }),
      applyRestoreGuard: () => ({ ok: true }),
      prepareContextView: () => ({ reuse: null }),
      captureContextAdmission: () => {},
      reconcileContextView: () => {},
      contextLifecycleEnabled: () => true,
      admitRequest: () => { calls.admit = (calls.admit || 0) + 1; return { decision: 'allow' } },
      observeEvidenceRequest: () => {},
    },
  }
  apply(ctx)
  return {
    ctx, handlers, calls,
    agent: {
      id: `agent-${preset || 'none'}`,
      session: { id: `sess-${preset}`, agentPreset: undefined },
      ctx: {
        on: () => {},
        tools: {
          getAll: () => { calls.getAll += 1; return toolNames.map(name => ({ name })) },
          restrict: ({ deny }) => { calls.restrict.push(deny) },
        },
      },
    },
  }
}

test('SEKAI roleplay agent assemble drops CUA section while preserving SEKAI and host sections and rules filter', async () => {
  const { ctx, handlers, agent } = createMockHost('roleplay-lab')
  const rulesSection = { name: 'roleplay-lab:rules', text: 'R3-RULES' }
  const hostSection = { name: 'ui:deliverable-file-references', text: 'UI' }
  const assembly = { sections: [{ name: 'computer-use:dsh-cua', text: 'CUA-18K' }, rulesSection, hostSection], contexts: [] }
  const out = await handlers.get('system-prompt/assemble')[0]({}, { agent }, async () => assembly)
  assert.deepEqual(out.sections.map(s => s.name), ['roleplay-lab:rules', 'ui:deliverable-file-references'])
  assert.equal(out.sections[0], rulesSection)
  assert.equal(out.sections[1], hostSection)
})

test('roleplay ensureAgentAdmission does not pretend to restrict CUA via tools.restrict (own-layer include exempt)', () => {
  const { ctx, agent, calls } = createMockHost('roleplay-lab', ['read', 'cua_run_code', 'cua'])
  ensureAgentAdmission(ctx, agent)
  assert.equal(calls.getAll >= 1, true)
  assert.deepEqual(calls.restrict, [], 'no no-op restrict call is recorded or claimed')
})

for (const preset of ['standard', 'ptc', 'chat']) {
  test(`${preset} agent keeps exact prompt assembly reference and zero admission side effects`, async () => {
    const { handlers, calls, agent } = createMockHost(preset, ['cua_run_code', 'cua'])
    for (const fn of handlers.get('agent/created') || []) fn({ agent, source: 'create' })
    for (const fn of handlers.get('tools/change') || []) fn()
    const cuaSection = { name: 'computer-use:dsh-cua', text: 'CUA-18K' }
    const assembly = Object.freeze({ sections: Object.freeze([cuaSection]), contexts: Object.freeze([]) })
    const out = await handlers.get('system-prompt/assemble')[0]({}, { agent }, async () => assembly)
    assert.equal(out, assembly, `${preset} assembly must be byte-for-byte untouched (same reference)`)
    assert.equal(out.sections[0], cuaSection)
    assert.equal(calls.getAll, 0, `${preset} must not enter ensureAgentAdmission`)
    assert.deepEqual(calls.restrict, [])
  })
}
