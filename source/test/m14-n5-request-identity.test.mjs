import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, readFileSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import {
  createSystemMessage, createUserMessage, LlmRuntime, markAgentLoopRequest,
} from '@deepseek-ai/dsh-llm'
import { SystemPrompt, renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import { apply as applyAgent } from '../agent.js'
import { RoleplayLabService } from '../index.js'
import { installRuleIntegrityBoundary } from '../rule-integrity.js'
import { seedBinding } from './fixtures/seed-binding.mjs'

// M14-N5：请求身份判定。宿主 dsh-agent-loop 用 markAgentLoopRequest 给"由主循环
// 组装的那一个请求对象"打引用标记；闸门据此区分叙事请求与辅助请求。本文件同时
// 覆盖标记可用、标记不可用（模块副本/契约不满足）与未标记三种情形。

// 基线规则从仓库内 legacy-production-rules 读取（与本地 gitignored 的
// production-rule-fixture 逐字节等价，见 stage5-r2-fixture-equivalence R2-FX2），
// 使公开克隆无需作者本地规则夹具即可运行。
const sources = join(import.meta.dirname, '..', '..', 'legacy-production-rules')
const manifest = JSON.parse(readFileSync(join(sources, 'manifest.json'), 'utf8'))
const pathOf = (id, dir) => join(dir, manifest.files.find(file => file.id === id).path)
const id = 'm14-n5-bound'

async function setup ({ mode = 'formal', Runtime = LlmRuntime } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-m14-n5-'))
  const ctx = new Context()
  const systemPrompt = new SystemPrompt(ctx, SystemPrompt.Config({}))
  const llm = new Runtime(ctx)
  const calls = []
  llm.adapterStream = async function * (options) {
    calls.push(options)
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  cpSync(sources, join(dataDir, 'rules'), { recursive: true })
  const service = new RoleplayLabService(ctx, { dataDir, ruleIntegrity: 'production' }, () => ({ active: [] }))
  await service.start()
  const { story } = await service.createStory({ title: 'M14 N5 fixture', mode })
  await seedBinding(service, id, story.id)
  installRuleIntegrityBoundary(ctx, service)
  applyAgent({ roleplayLab: service, systemPrompt, on () {} })
  const system = async () => createSystemMessage(renderPrompt(await systemPrompt.assemble({ agent: { id } })))
  const send = async ({ messages, sessionId = id, purpose, mark = false, stamp = markAgentLoopRequest } = {}) => {
    const options = { provider: 'stub', model: 'stub', messages: messages ?? [await system()], sessionId, purpose }
    if (mark) stamp(options)
    const chunks = []
    for await (const chunk of llm.stream(options)) chunks.push(chunk)
    assert.equal(chunks.length, 1)
    return chunks[0].reason
  }
  return { service, llm, calls, send, system, dataDir, storyId: story.id, dir: join(dataDir, 'rules') }
}

const failureOf = reason => reason?.failure?.message ?? ''

test('a marked agent-loop request is always checked as narrative', async () => {
  const env = await setup()
  assert.equal((await env.send({ mark: true })).kind, 'stop')
  assert.equal(env.service.ruleIdentity.kind, 'narrative')
  assert.equal(env.service.ruleIdentity.via, 'agent-loop-marker')
  assert.equal(env.calls.length, 1)
})

test('a marked narrative request with a damaged pack is refused before the adapter', async () => {
  const env = await setup()
  const assembled = await env.system()
  unlinkSync(pathOf('calltable', env.dir))
  const reason = await env.send({ messages: [assembled], mark: true })
  assert.equal(reason.kind, 'error')
  assert.equal(reason.failure.code, 'E_RULE_INTEGRITY')
  assert.match(failureOf(reason), /missing/u)
  assert.equal(env.calls.length, 0)
})

test('host-tagged auxiliary calls run with pack-level integrity only', async () => {
  const env = await setup()
  const title = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '生成标题' }] })
  assert.equal((await env.send({ messages: [createSystemMessage('标题生成'), title], purpose: 'session-title' })).kind, 'stop')
  assert.equal(env.service.ruleIdentity.via, 'host-purpose')
  assert.equal((await env.send({ messages: [createSystemMessage('压缩'), title], purpose: 'compaction' })).kind, 'stop')
  assert.equal(env.calls.length, 2)
})

test('exact SEKAI auxiliary requests work without purpose; cloned requests do not', async () => {
  const env = await setup()
  const stream = env.llm.stream.bind(env.llm)
  const local = { provider: 'stub', model: 'stub', sessionId: id, messages: [createSystemMessage('辅助提示词')] }
  env.llm.stream = request => {
    delete request.purpose
    return stream(request)
  }
  await env.service.completeText(local)
  assert.equal(env.calls.length, 1)
  assert.equal(env.calls[0].purpose, undefined)
  assert.equal(env.service.status().rulePack.requestIdentity.via, 'sekai-request-identity')
  assert.equal((await env.send({ messages: local.messages })).failure.detail.problem, 'request-identity-unverified')
  assert.equal(env.calls.length, 1)
  unlinkSync(pathOf('general', env.dir))
  // 规则缺件闸门在 adapter 之前拒绝；completeText 原样抛出宿主 finish 的错误消息（不是适配器失败文案）。
  await assert.rejects(env.service.completeText(local), error => {
    assert.match(String(error?.message), /规则完整性校验失败/u)
    assert.match(String(error?.message), /missing/u)
    return true
  })
  assert.equal(env.calls.length, 1)
})

test('unmarked, cloned and unknown-purpose requests are denied', async () => {
  const env = await setup()
  const messages = [await env.system()]
  for (const input of [
    { messages },
    { messages: [createSystemMessage('辅助提示词')] },
    { messages, purpose: 'unknown-purpose' },
    { messages, purpose: 'roleplay-ab' },
    { messages, mark: true, stamp: request => markAgentLoopRequest({ ...request }) },
  ]) {
    const reason = await env.send(input)
    assert.equal(reason.kind, 'error')
    assert.equal(reason.failure.code, 'E_RULE_INTEGRITY')
    assert.equal(reason.failure.detail.problem, 'request-identity-unverified')
  }
  assert.equal(env.calls.length, 0)
})

test('separate marker registry and separate LLM runtime fail closed', async () => {
  const foreign = await import(import.meta.resolve('@deepseek-ai/dsh-llm') + '?n5-second-instance')
  assert.notEqual(foreign.LlmRuntime.prototype, LlmRuntime.prototype)
  const env = await setup()
  const wrongMark = await env.send({ mark: true, stamp: foreign.markAgentLoopRequest })
  assert.equal(wrongMark.failure.detail.problem, 'request-identity-unverified')
  assert.equal(env.calls.length, 0)
  const mismatch = await setup({ Runtime: foreign.LlmRuntime })
  for (const options of [{ mark: true, stamp: foreign.markAgentLoopRequest }, { purpose: 'session-title' }]) {
    const result = await mismatch.send(options)
    assert.equal(result.failure.code, 'E_RULE_INTEGRITY')
    assert.equal(result.failure.detail.problem, 'llm-module-mismatch')
  }
  assert.equal(mismatch.calls.length, 0)
  assert.equal((await mismatch.send({ sessionId: 'plain-dsh', messages: [createSystemMessage('ordinary')] })).kind, 'stop')
})

test('a known auxiliary purpose cannot override the native marker or bypass pack checks', async () => {
  const env = await setup()
  const messages = [createSystemMessage('标题')]
  const marked = await env.send({ messages, purpose: 'session-title', mark: true })
  assert.match(failureOf(marked), /request-rules-mismatch/)
  assert.equal(env.calls.length, 0)
  unlinkSync(pathOf('general', env.dir))
  const title = await env.send({ messages, purpose: 'session-title' })
  assert.match(failureOf(title), /missing/)
  assert.equal(env.calls.length, 0)
})

test('seed validation still applies to narrative requests only', async () => {
  const env = await setup()
  const assembled = await env.system()
  const seed = env.service.promptParts(id).sceneSeed
  assert.ok(seed.length > 0)
  const withoutSeed = createSystemMessage(assembled.content[0].text.replace(seed, ''))
  const narrative = await env.send({ messages: [withoutSeed], mark: true })
  assert.match(failureOf(narrative), /request-seed-mismatch/)
  assert.equal(env.calls.length, 0)
  assert.equal((await env.send({ messages: [createSystemMessage('标题')], purpose: 'session-title' })).kind, 'stop')
  assert.equal(env.calls.length, 1)
})
