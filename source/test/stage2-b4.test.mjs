import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { LlmAdapter, LlmRuntime } from '@deepseek-ai/dsh-llm'
import { RoleplayLabService } from '../index.js'

// B4：真实 finish/usage、取消/超时信号传递与诊断，不再把 stop/null 硬编码。
// 这里用宿主 LlmRuntime 的 adapterStream 替身；它只证明请求/回执链，不证明真实模型行为。

function setup(streamBody) {
  const ctx = new Context()
  const llm = new LlmRuntime(ctx)
  const seen = []
  llm.adapterStream = async function* (options) {
    seen.push(options)
    yield* streamBody(options)
  }
  const service = new RoleplayLabService(ctx, { dataDir: mkdtempSync(join(tmpdir(), 'sekai-stage2-b4-')) }, () => ({ active: [] }))
  return { service, llm, seen }
}

test('B4 completeText 返回真实 finish/usage，并把 AbortSignal 传给宿主流', async () => {
  const controller = new AbortController()
  const { service, seen } = setup(async function* () {
    yield { type: 'text-delta', text: '电话' }
    yield { type: 'text-delta', text: '接通了。' }
    yield { type: 'usage', usage: { inputTokens: 11, outputTokens: 7 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const meta = await service.completeText({
    provider: 'stub', model: 'stub',
    messages: [{ role: 'user', content: [{ type: 'text', text: '测试' }] }],
    sessionId: 's-b4', signal: controller.signal, returnMetadata: true,
  })
  assert.equal(meta.text, '电话接通了。')
  assert.deepEqual(meta.finish, { kind: 'stop' })
  assert.deepEqual(meta.usage, { inputTokens: 11, outputTokens: 7 })
  assert.equal(meta.error, null)
  assert.equal(meta.aborted, false)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].signal, controller.signal)
})

test('B4 取消信号进入请求；aborted 返回诊断而不伪装成 stop', async () => {
  const controller = new AbortController()
  let observed = null
  const { service } = setup(async function* (options) {
    observed = options.signal
    yield { type: 'text-delta', text: '部分' }
    controller.abort()
    yield { type: 'finish', reason: { kind: 'aborted' } }
  })
  const meta = await service.completeText({
    provider: 'stub', model: 'stub',
    messages: [{ role: 'user', content: [{ type: 'text', text: '测试' }] }],
    sessionId: 's-b4', signal: controller.signal, returnMetadata: true,
  })
  assert.equal(observed, controller.signal)
  assert.equal(meta.text, '部分')
  assert.equal(meta.aborted, true)
  assert.equal(meta.error, 'aborted')
  assert.deepEqual(meta.finish, { kind: 'aborted' })
})

test('B4 错误 finish 透传 usage 与失败原因；默认模式仍抛错', async () => {
  const { service } = setup(async function* () {
    yield { type: 'text-delta', text: '失败前片段' }
    yield { type: 'usage', usage: { inputTokens: 2, outputTokens: 1 } }
    yield { type: 'finish', reason: { kind: 'error', failure: { message: 'provider-timeout' } } }
  })
  const meta = await service.completeText({
    provider: 'stub', model: 'stub',
    messages: [{ role: 'user', content: [{ type: 'text', text: '测试' }] }],
    sessionId: 's-b4', returnMetadata: true,
  })
  assert.equal(meta.error, 'provider-timeout')
  assert.equal(meta.aborted, false)
  assert.deepEqual(meta.usage, { inputTokens: 2, outputTokens: 1 })
  await assert.rejects(service.completeText({
    provider: 'stub', model: 'stub',
    messages: [{ role: 'user', content: [{ type: 'text', text: '测试' }] }],
    sessionId: 's-b4',
  }), /provider-timeout/)
})

test('B4 defaultSemanticCall 不再硬编码 stop/null，透传 finish 与 usage', async () => {
  const controller = new AbortController()
  const { service } = setup(async function* () {
    yield { type: 'text-delta', text: '思考完成' }
    yield { type: 'usage', usage: { inputTokens: 9, outputTokens: 4 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const result = await service.defaultSemanticCall(
    { system: 'sys', user: 'user', maxTokens: 100, signal: controller.signal },
    { provider: 'stub', model: 'stub', sessionId: 's-b4' },
    { purpose: 'character-consider' },
  )
  assert.equal(result.ok, true)
  assert.equal(result.text, '思考完成')
  assert.deepEqual(result.finish, { kind: 'stop' })
  assert.deepEqual(result.usage, { inputTokens: 9, outputTokens: 4 })
  assert.equal(result.aborted, false)
})

test('R2: defaultSemanticCall 把 max-tokens 视为不完整输出，不交给语义解析器当成功响应', async () => {
  const { service } = setup(async function* () {
    yield { type: 'text-delta', text: '{"candidates":[{"type":"H"' }
    yield { type: 'usage', usage: { inputTokens: 12, outputTokens: 6144 } }
    yield { type: 'finish', reason: { kind: 'max-tokens' } }
  })
  const result = await service.defaultSemanticCall(
    { system: 'sys', user: 'user', maxTokens: 6144 },
    { provider: 'stub', model: 'stub', sessionId: 's-b4' },
    { purpose: 'roleplay-semantic' },
  )
  assert.equal(result.ok, false)
  assert.equal(result.error, 'incomplete-output:max-tokens')
  assert.deepEqual(result.finish, { kind: 'max-tokens' })
  assert.equal(result.usage.outputTokens, 6144)
  assert.equal(result.status, 'host-model-failed')
})

// DSH toolHistory 是会话折叠后的对象（含 updates），空数组会让宿主
// projectToolUpdates 在读取 history.updates.some 时失败。辅助补全不声明
// 工具或折叠历史，必须省略该字段，而不是伪造一个空数组。
test('B4 completeText 经真实 DSH stream 投影时可完成无工具的语义补全', async () => {
  const ctx = new Context()
  const llm = new LlmRuntime(ctx)
  const seen = []
  class StubAdapter extends LlmAdapter {
    async *stream(options) {
      seen.push(options)
      yield { type: 'text-delta', text: '{"candidates":[]}' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  llm.registerAdapter(['stub-real'], new StubAdapter())
  const service = new RoleplayLabService(ctx, { dataDir: mkdtempSync(join(tmpdir(), 'sekai-stage2-b4-real-')) }, () => ({ active: [] }))
  const result = await service.defaultSemanticCall(
    { system: 'sys', user: 'user', maxTokens: 100 },
    { provider: 'stub-real', model: 'stub-real', sessionId: 's-b4-real' },
    { purpose: 'roleplay-semantic' },
  )
  assert.equal(result.ok, true)
  assert.equal(result.text, '{"candidates":[]}')
  assert.equal(seen.length, 1)
  assert.equal(Object.hasOwn(seen[0], 'toolHistory'), false)
})
