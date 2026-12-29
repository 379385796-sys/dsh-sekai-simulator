import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { RoleplayLabService } from '../index.js'

function setupCapture(streamBody) {
  const ctx = new Context()
  const llm = new LlmRuntime(ctx)
  const seen = []
  llm.adapterStream = async function* (options) {
    seen.push(options)
    yield* streamBody(options)
  }
  const service = new RoleplayLabService(ctx, { dataDir: '', semantic: { enabled: false } }, () => ({ active: [] }))
  service.resolveModelTarget = () => ({ provider: 'deepseek-account', model: 'deepseek-flash' })
  return { ctx, service, seen }
}

test('roleplay-semantic disables runaway reasoning on request only while prompt and maxTokens stay identical', async t => {
  const { ctx, service, seen } = setupCapture(async function* () {
    yield { type: 'text-delta', text: '{"candidates":[]}' }
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 6 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  t.after(() => ctx.fiber.dispose())
  const result = await service.defaultSemanticCall(
    { system: 'SYS', user: 'USR', maxTokens: 6144 },
    { provider: 'deepseek-account', model: 'deepseek-flash', sessionId: 's-sem' },
    { purpose: 'roleplay-semantic' },
  )
  assert.equal(result.ok, true)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].reasoningEffort, 'off')
  assert.equal(seen[0].maxTokens, 6144)
  assert.equal(seen[0].purpose, 'roleplay-semantic')
  assert.equal(seen[0].messages.length, 1)
  assert.equal(seen[0].messages[0].content[0].text, 'SYS\n\nUSR')
})

test('model rejecting off effort locally (usage=null) retries once without override and succeeds', async t => {
  const { ctx, service, seen } = setupCapture(async function* (options) {
    if (options.reasoningEffort === 'off') {
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'UNSUPPORTED_REASONING_EFFORT', message: 'not supported' } } }
      return
    }
    yield { type: 'text-delta', text: '{"candidates":[]}' }
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 6 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  t.after(() => ctx.fiber.dispose())
  service.resolveModelTarget = () => ({ provider: 'custom-provider', model: 'no-off-model' })
  const result = await service.defaultSemanticCall(
    { system: 'S', user: 'U', maxTokens: 1200 },
    { provider: 'custom-provider', model: 'no-off-model', sessionId: 's-fallback' },
    { purpose: 'roleplay-semantic' },
  )
  assert.equal(result.ok, true)
  assert.equal(result.usage?.outputTokens, 6)
  assert.equal(seen.length, 2, 'exactly one bounded retry')
  assert.equal(seen[0].reasoningEffort, 'off')
  assert.equal(Object.hasOwn(seen[1], 'reasoningEffort'), false)
})

test('semantic never retries override removal after usage was consumed', async t => {
  const { ctx, service, seen } = setupCapture(async function* () {
    yield { type: 'usage', usage: { inputTokens: 50, outputTokens: 10 } }
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'UNSUPPORTED_REASONING_EFFORT', message: 'late error' } } }
  })
  t.after(() => ctx.fiber.dispose())
  const result = await service.defaultSemanticCall(
    { system: 'A', user: 'B', maxTokens: 500 },
    { provider: 'p', model: 'm', sessionId: 's-late' },
    { purpose: 'roleplay-semantic' },
  )
  assert.equal(result.ok, false)
  assert.equal(seen.length, 1, 'no retry after usage consumed')
})

test('character-consider and ordinary completeText keep host default reasoning (no reasoningEffort field)', async t => {
  const { ctx, service, seen } = setupCapture(async function* () {
    yield { type: 'text-delta', text: '{"candidates":[]}' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  t.after(() => ctx.fiber.dispose())
  const c1 = await service.defaultSemanticCall(
    { system: 'C-SYS', user: 'C-USR', maxTokens: 2000 },
    { provider: 'deepseek-account', model: 'deepseek-flash', sessionId: 's-sem' },
    { purpose: 'character-consider' },
  )
  assert.equal(c1.ok, true)
  assert.equal(Object.hasOwn(seen[0], 'reasoningEffort'), false, 'character-consider must not inherit semantic off effort')

  const c2 = await service.completeText({
    provider: 'deepseek-account', model: 'deepseek-flash', sessionId: 's-sem',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'plain' }] }], maxTokens: 500,
  })
  assert.equal(c2, '{"candidates":[]}')
  assert.equal(Object.hasOwn(seen[1], 'reasoningEffort'), false, 'ordinary completeText request shape unchanged')
})
