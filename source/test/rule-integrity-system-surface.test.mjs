import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

import { loadRulePack, ruleRequestRefusal, effectiveSystemSections } from '../rule-pack.js'
import { installRuleIntegrityBoundary } from '../rule-integrity.js'

const req = createRequire(process.env.D1B_RUNTIME_REQUIRE ?? new URL('../../package.json', import.meta.url))
const { Context, Service } = req('@deepseek-ai/cordis')
const { SystemPrompt } = req('@deepseek-ai/dsh-system-prompt')
const { SessionId, buildSessionHeader, checkSessionLog } = req('@deepseek-ai/dsh-session')
const { Session } = req('@deepseek-ai/dsh-session-store')
const { ArraySessionData } = req('@deepseek-ai/dsh-session-data')
const { LlmRuntime, markAgentLoopRequest } = req('@deepseek-ai/dsh-llm')

const unregisteredState = Object.freeze({
  getState: () => undefined,
  getStates: () => Object.freeze({}),
})

function createSession(id) {
  const sessionId = SessionId(id)
  const log = checkSessionLog(sessionId, buildSessionHeader(sessionId), [], 0, 'snapshot')
  return Session.fromData(new ArraySessionData(log, unregisteredState), { mode: 'create' })
}

function createHostSystemPrompt(ctx) {
  ctx.sessionProjections = {
    register(def) {
      return {
        stateOf(session) {
          let state = def.init()
          for (const event of session.snapshotEvents()) state = def.apply(state, event) ?? state
          return state
        },
      }
    },
  }
  return new SystemPrompt(ctx, SystemPrompt.Config({ includeHarnessIdentity: true }))
}

async function setup() {
  const pack = loadRulePack(fileURLToPath(new URL('../../production-rules/', import.meta.url)), 'production-r3')
  assert.equal(pack.issue, null)
  const session = createSession('rule-surface-test')
  const ctx = new Context()
  const sp = createHostSystemPrompt(ctx)
  await sp[Service.init]()

  let seedText = pack.seedText
  sp.section({ name: 'roleplay-lab:protocol', order: 90, interpolate: false, text: () => 'PROTOCOL' })
  sp.section({ name: 'roleplay-lab:rules', order: 100, interpolate: false, text: () => pack.modes.formal })
  sp.section({ name: 'roleplay-lab:scene-seed', order: 180, interpolate: false, text: () => seedText })
  sp.section({ name: 'roleplay-lab:roster', order: 190, interpolate: false, text: () => 'ROSTER' })

  const assemble = async (turn, step) => {
    const assembly = await sp.assemble({ session })
    for (const { message, intent } of assembly.systemUpdates(false)) {
      session.append('system/message', { turn, step, message }, intent)
    }
    return session.deriveMessages()
  }
  return { pack, session, ctx, sp, assemble, setSeed: value => { seedText = value } }
}

test('rc.4 multi-block SystemPrompt: legal first turn passes and any tampered rule block is refused', async () => {
  const { pack, assemble } = await setup()
  const messages = await assemble(1, 1)
  const systems = messages.filter(m => m.role === 'system')
  assert.equal(systems.length, 1)
  assert.ok(systems[0].source.sections.length >= 4)
  assert.equal(ruleRequestRefusal(pack, 'formal', true, messages), null)

  const tampered = messages.map(m => m.role === 'system' && Array.isArray(m.source?.sections)
    ? { ...m, content: m.content.map(b => b.type === 'text' ? { ...b, text: b.text.replace('SEKAI', 'TAMPERED') } : b) }
    : m)
  const failure = ruleRequestRefusal(pack, 'formal', true, tampered)
  assert.equal(failure?.detail?.problem, 'request-rules-mismatch')
})

test('rc.4 incremental seed delta and compaction-style rebuild do not cause false refusal', async () => {
  const { pack, session, ctx, assemble, setSeed } = await setup()
  await assemble(1, 1)
  setSeed('')
  const deltaMessages = await assemble(2, 1)
  assert.equal(deltaMessages.filter(m => m.role === 'system').length, 2)
  assert.equal(ruleRequestRefusal(pack, 'formal', false, deltaMessages), null)
  // If the seed is still required while its effective section was emptied, fail closed.
  assert.equal(ruleRequestRefusal(pack, 'formal', true, deltaMessages)?.detail?.problem, 'request-seed-mismatch')

  // A system message without attributed sections flips the host projection to needsRebuild,
  // just like compaction/summary; the next systemUpdates rebuilds a single reset head.
  session.append('system/message', { turn: 2, step: 2, message: {
    id: 'foreign-sys', role: 'system', content: [{ type: 'text', text: 'external summary instruction' }],
    source: { kind: 'system-prompt' },
  } }, { surfaceOp: 'append' })
  const rebuilt = await assemble(2, 2)
  assert.equal(rebuilt.filter(m => m.role === 'system').length, 1)
  assert.equal(rebuilt.find(m => m.role === 'system').source.reset, true)
  assert.equal(ruleRequestRefusal(pack, 'formal', false, rebuilt), null)
  assert.equal(ctx.get('systemPrompt') instanceof SystemPrompt, true)
})

test('world-addendum effective section is verified when supplied, including tamper and issue', async () => {
  const { pack, ctx, sp, assemble } = await setup()
  const worldText = '【文件：world｜版本 1｜sha256:abc｜字符数:5】\nWORLD'
  sp.section({ name: 'roleplay-lab:world-addendum', order: 182, interpolate: false, text: () => worldText })
  const messages = await assemble(1, 1)
  const worldAddendum = { text: worldText, issue: null }
  assert.equal(ruleRequestRefusal(pack, 'formal', true, messages, worldAddendum), null)
  assert.equal(ruleRequestRefusal(pack, 'formal', true, messages, { text: worldText + '\nEXTRA', issue: null })?.detail?.problem, 'request-world-addendum-mismatch')
  assert.equal(ruleRequestRefusal(pack, 'formal', true, messages, { text: worldText, issue: { problem: 'file-hash-mismatch' } })?.detail?.problem, 'request-world-addendum-mismatch')
  assert.equal(ruleRequestRefusal(pack, 'formal', true, messages, null), null)
})

test('legacy single-string system fixtures keep working; attributed surfaces never fall back', () => {
  const pack = loadRulePack(fileURLToPath(new URL('../../production-rules/', import.meta.url)), 'production-r3')
  assert.equal(pack.issue, null)
  const legacy = [{ role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: `\n\n${pack.modes.formal.trim()}\n\n${pack.seedText.trim()}\n\n` }] }]
  assert.equal(effectiveSystemSections(legacy).attributed, false)
  assert.equal(ruleRequestRefusal(pack, 'formal', true, legacy), null)
  assert.equal(ruleRequestRefusal(pack, 'formal', true, legacy, { text: 'x', issue: null })?.detail?.problem, 'request-world-addendum-mismatch')
  const attributedEmpty = [{ role: 'system', source: { kind: 'system-prompt', sections: [] }, content: [] }]
  assert.equal(effectiveSystemSections(attributedEmpty).attributed, true)
  assert.equal(ruleRequestRefusal(pack, 'formal', false, attributedEmpty)?.detail?.problem, 'request-rules-mismatch')
})

test('installRuleIntegrityBoundary admits legal rc.4 surface and terminates tampered requests before adapter', async () => {
  const { pack, assemble } = await setup()
  const messages = await assemble(1, 1)
  const ctx = new Context()
  const llm = new LlmRuntime(ctx)
  let adapterCalls = 0
  llm.adapterStream = async function* () {
    adapterCalls += 1
    yield { type: 'text-delta', text: 'ok' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  let seedRequired = true
  installRuleIntegrityBoundary(ctx, {
    ruleRefusalForRequest(options) {
      return ruleRequestRefusal(pack, 'formal', seedRequired, options.messages)
    },
  })
  const send = async () => {
    const chunks = []
    for await (const chunk of llm.stream(markAgentLoopRequest({ provider: 'stub', model: 'stub-model', messages, toolHistory: [] }))) {
      chunks.push(chunk)
    }
    return chunks
  }
  const okChunks = await send()
  assert.equal(okChunks.at(-1).type, 'finish')
  assert.equal(okChunks.at(-1).reason.kind, 'stop')
  assert.equal(adapterCalls, 1)

  const tampered = messages.map(m => m.role === 'system' && Array.isArray(m.source?.sections)
    ? { ...m, content: m.content.map(b => b.type === 'text' ? { ...b, text: b.text.replace('SEKAI', 'TAMPERED') } : b) }
    : m)
  const badChunks = []
  const badOptions = markAgentLoopRequest({ provider: 'stub', model: 'stub-model', messages: tampered, toolHistory: [] })
  for await (const chunk of llm.stream(badOptions)) badChunks.push(chunk)
  assert.equal(badChunks.at(-1).reason.failure.code, 'E_RULE_INTEGRITY')
  assert.equal(adapterCalls, 1)
  assert.equal(seedRequired, true)
})
