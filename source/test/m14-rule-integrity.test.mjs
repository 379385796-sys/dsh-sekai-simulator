import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { appendFileSync, copyFileSync, cpSync, mkdtempSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context, Service } from '@deepseek-ai/cordis'
import { createSystemMessage, createUserMessage, LlmRuntime, markAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { SystemPrompt, renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import { apply as applyAgent } from '../agent.js'
import { RoleplayLabService, registerRoutes } from '../index.js'
import { installRuleIntegrityBoundary, lastRuleIntegrityException } from '../rule-integrity.js'
import { seedBinding } from './fixtures/seed-binding.mjs'

const sources = join(import.meta.dirname, '..', '..', 'legacy-production-rules')
const synthetic = join(import.meta.dirname, '..', 'rules')
const expectedManifest = 'b13f5b1ba4cbde23a0e89f6840921ecab6ccafda716fb8a04dd4164e295f0ece'
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const manifest = JSON.parse(readFileSync(join(sources, 'manifest.json')))
const entries = new Map(manifest.files.map(entry => [entry.id, entry]))
const id = 'm14-bound-story'

async function setup({ policy = 'production', pack = sources, mode, dataDir = mkdtempSync(join(tmpdir(), 'sekai-m14-')), storyId } = {}) {
  const ctx = new Context()
  const systemPrompt = new SystemPrompt(ctx, SystemPrompt.Config({}))
  const llm = new LlmRuntime(ctx)
  const calls = []
  // Use the real LlmRuntime waterfall. The terminal adapter stub never uses a network.
  llm.adapterStream = async function* (options) {
    calls.push(options)
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const dir = join(dataDir, 'rules')
  if (pack) cpSync(pack, dir, { recursive: true })
  const service = new RoleplayLabService(ctx, { dataDir, ruleIntegrity: policy }, () => ({ active: [] }))
  await service.start()
  if (!storyId) {
    const { story } = await service.createStory(mode === undefined ? { title: 'M14 fixture' } : { title: 'M14 fixture', mode })
    storyId = story.id
    await seedBinding(service, id, storyId)
  }
  installRuleIntegrityBoundary(ctx, service)
  applyAgent({ roleplayLab: service, systemPrompt, on() {} })
  const system = async () => createSystemMessage(renderPrompt(await systemPrompt.assemble({ agent: { id } })))
  const send = async ({ messages, sessionId = id, purpose } = {}) => {
    const chunks = []
    for await (const chunk of llm.stream(markAgentLoopRequest({ provider: 'stub', model: 'stub', messages: messages ?? [await system()], sessionId, purpose }))) {
      chunks.push(chunk)
    }
    if (process.env.SEKAI_M14_EVIDENCE) {
      appendFileSync(process.env.SEKAI_M14_EVIDENCE, JSON.stringify({
        sessionId, storyId, mode: service.storyMeta(storyId).mode,
        outcome: chunks.at(-1)?.reason, calls: calls.length, lastAccepted: calls.at(-1)?.messages ?? null,
      }) + '\n')
    }
    assert.equal(chunks.length, 1)
    return chunks[0].reason
  }
  const file = fileId => join(dir, entries.get(fileId).path)
  return { service, calls, send, system, storyId, dataDir, dir, file }
}

function checkRaw(message, included) {
  const text = message.content[0].text
  for (const { id, path, chars, sha256 } of manifest.files) {
    const header = '【文件：' + id + '｜'
    const at = text.indexOf(header)
    if (!included.includes(id)) {
      assert.equal(at, -1, id)
      continue
    }
    assert(at >= 0, id)
    assert.equal(text.lastIndexOf(header), at, id)
    const start = text.indexOf('\n', at) + 1
    const body = Buffer.from(text.slice(start, start + chars))
    assert(body.equals(readFileSync(join(sources, path))), id)
    assert.equal(hash(body), sha256, id)
  }
}

async function assertRefused(env, problem, file, options, mode = 'formal') {
  const before = env.calls.length
  const verdict = await env.send(options)
  assert.equal(env.calls.length, before, 'the adapter must see zero rejected requests')
  assert.equal(verdict.kind, 'error')
  assert.equal(verdict.failure.code, 'E_RULE_INTEGRITY')
  assert(verdict.failure.message.includes('模式 ' + mode))
  assert(verdict.failure.message.includes(file))
  assert(verdict.failure.message.includes(problem))
  assert(verdict.failure.message.includes(manifest.id))
}

test('formal and pure deliver the exact pinned bodies and switch modes without stale authorization', async () => {
  const env = await setup()
  const status = env.service.status().rulePack
  assert.equal(status.id, manifest.id)
  assert.equal(status.manifestSha256, expectedManifest)
  assert.equal(status.expectedManifestSha256, expectedManifest)
  assert.equal(status.issue, null)
  assert.deepEqual(status.modeIssues, {})
  // Both modes are checked independently before any narrative turn is committed.
  // Once a story has started, its initial mode is intentionally locked.
  assert.equal((await env.send()).kind, 'stop')
  const formal = env.calls[0].messages[0]
  checkRaw(formal, ['general', 'calltable', 'scene-seed'])
  const pureEnv = await setup({ mode: 'pure' })
  assert.equal((await pureEnv.send()).kind, 'stop')
  const pure = pureEnv.calls[0].messages[0]
  checkRaw(pure, ['pure-guide', 'pure-calltable', 'scene-seed'])
  await assertRefused(pureEnv, 'request-rules-mismatch', 'pure-guide', { messages: [formal] }, 'pure')
  const before = pureEnv.calls.length
  const wrongMode = await pureEnv.send({ messages: [formal] })
  assert.equal(pureEnv.calls.length, before)
  assert.equal(wrongMode.kind, 'error')
  assert.equal(wrongMode.failure.code, 'E_RULE_INTEGRITY')
  assert.match(wrongMode.failure.message, /request-rules-mismatch/)
  assert.equal((await env.send()).kind, 'stop')
  assert.deepEqual(env.calls[1].messages[0].content, formal.content)
})

for (const [mode, fileId, damage, problem] of [
  ['formal', 'general', 'delete', 'missing'],
  ['formal', 'calltable', 'delete', 'missing'],
  ['pure', 'pure-guide', 'delete', 'missing'],
  ['pure', 'pure-calltable', 'delete', 'missing'],
  ['formal', 'general', 'replace', 'file-hash-mismatch'],
  ['formal', 'general', 'empty', 'empty'],
  ['formal', 'general', 'invalid', 'invalid-utf8'],
  ['formal', 'scene-seed', 'delete', 'missing'],
  ['pure', 'scene-seed', 'replace', 'file-hash-mismatch'],
]) {
  test(mode + ': ' + fileId + ' ' + problem + ' blocks before adapter, even without reload', async () => {
    const env = await setup({ mode })
    const assembled = await env.system()
    const path = env.file(fileId)
    if (damage === 'delete') unlinkSync(path)
    else writeFileSync(path, { replace: '修改内容', empty: ' \n', invalid: Buffer.from([255]) }[damage])
    await assertRefused(env, problem, entries.get(fileId).path, { messages: [assembled] }, mode)
    env.service.reloadRules()
    await assertRefused(env, problem, entries.get(fileId).path, undefined, mode)
    if (fileId === 'scene-seed') {
      const parts = env.service.promptParts(id)
      assert.equal(parts.sceneSeed, '')
      assert.equal(parts.meta.sceneSeedUsed, false)
      assert.equal(parts.meta.sceneSeedRequired, true)
    }
    assert.equal(env.calls.length, 0)
  })
}

test('a missing seed is tolerated only with a real scene source, and inactive-mode files do not block', async () => {
  const env = await setup()
  await env.service.updateScene(env.storyId, { time: '日间' })
  unlinkSync(env.file('scene-seed'))
  unlinkSync(env.file('pure-guide'))
  env.service.reloadRules()
  assert.equal((await env.send()).kind, 'stop')
  checkRaw(env.calls[0].messages[0], ['general', 'calltable'])
  const pureEnv = await setup({ mode: 'pure' })
  await pureEnv.service.updateScene(pureEnv.storyId, { time: '日间' })
  unlinkSync(pureEnv.file('scene-seed'))
  unlinkSync(pureEnv.file('general'))
  unlinkSync(pureEnv.file('calltable'))
  pureEnv.service.reloadRules()
  assert.equal((await pureEnv.send()).kind, 'stop')
  checkRaw(pureEnv.calls[0].messages[0], ['pure-guide', 'pure-calltable'])
  const before = pureEnv.calls.length
  const verdict = await pureEnv.send({ messages: [env.calls[0].messages[0]] })
  assert.equal(pureEnv.calls.length, before)
  assert.equal(verdict.kind, 'error')
  assert.equal(verdict.failure.code, 'E_RULE_INTEGRITY')
  assert.match(verdict.failure.message, /request-rules-mismatch/)
})

test('cold startup and reload with missing manifest cannot fall back to bundled synthetic rules', async () => {
  const env = await setup()
  const assembled = await env.system()
  unlinkSync(join(env.dir, 'manifest.json'))
  await assertRefused(env, 'missing', 'manifest.json', { messages: [assembled] })
  env.service.reloadRules()
  await assertRefused(env, 'missing', 'manifest.json')
  const cold = await setup({ pack: null, dataDir: env.dataDir, storyId: env.storyId })
  await assertRefused(cold, 'missing', 'manifest.json')
  assert.throws(() => readFileSync(join(cold.dir, 'manifest.json')), { code: 'ENOENT' })
  copyFileSync(join(sources, 'manifest.json'), join(cold.dir, 'manifest.json'))
  await assertRefused(cold, 'request-rules-mismatch', 'general')
  cold.service.reloadRules()
  assert.equal((await cold.send()).kind, 'stop')
})

test('wrong pack, wrong version, and changed self-reported content hashes are never trusted', async () => {
  const wrongPack = await setup({ pack: synthetic })
  await assertRefused(wrongPack, 'wrong-pack', 'manifest.json')
  const env = await setup()
  const path = join(env.dir, 'manifest.json')
  const draft = JSON.parse(readFileSync(path))
  draft.version = '9999'
  writeFileSync(path, JSON.stringify(draft))
  await assertRefused(env, 'wrong-version', 'manifest.json')
  draft.version = manifest.version
  const forged = '自报哈希与正文一致'
  writeFileSync(env.file('general'), forged)
  draft.files.find(file => file.id === 'general').sha256 = hash(forged)
  writeFileSync(path, JSON.stringify(draft))
  await assertRefused(env, 'manifest-hash-mismatch', 'manifest.json')
  writeFileSync(path, '{')
  await assertRefused(env, 'invalid-manifest', 'manifest.json')
  assert.equal(env.calls.length, 0)
})

test('explicit synthetic fixture config works; a missing policy fails closed', async () => {
  const syntheticEnv = await setup({ policy: 'synthetic-test', pack: null })
  assert.equal(syntheticEnv.service.status().rulePack.id, 'synthetic-formal-v1')
  assert.equal((await syntheticEnv.send()).kind, 'stop')
  assert.match(syntheticEnv.calls[0].messages[0].content[0].text, /【文件：core｜/)
  const env = await setup({ policy: null })
  const verdict = await env.send()
  assert.equal(verdict.kind, 'error')
  assert.match(verdict.failure.message, /policy-required/)
  assert.equal(env.calls.length, 0)
})

test('an unbound DSH session bypasses SEKAI even when the production package is absent', async () => {
  const env = await setup({ pack: null })
  assert.equal((await env.send({ sessionId: 'standard-dsh', messages: [createSystemMessage('ordinary DSH')] })).kind, 'stop')
  assert.equal(env.calls.length, 1)
})

test('request boundary rejects missing seed text, and rule text in a user message cannot authorize', async () => {
  const env = await setup()
  const full = (await env.system()).content[0].text
  const seed = env.service.promptParts(id).sceneSeed
  await assertRefused(env, 'request-seed-mismatch', 'scene-seed', { messages: [createSystemMessage(full.replace(seed, ''))] })
  const fake = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: full }] })
  await assertRefused(env, 'request-rules-mismatch', 'general', { messages: [createSystemMessage('different system'), fake] })
})

test('story API paths check rule integrity before calling an adapter without a session binding', async () => {
  const env = await setup()
  await env.service.recordTurn(env.storyId, {
    sessionId: id, turnSeq: 1, messageSeq: 11, authorText: '继续', assistantText: '已有夹具正文。',
  })
  unlinkSync(env.file('general'))
  const target = { provider: 'stub', model: 'stub' }
  const expected = { code: 'E_RULE_INTEGRITY', detail: { fileId: 'general' } }
  const check = error => error.code === expected.code && error.detail.fileId === expected.detail.fileId
  await assert.rejects(env.service.abTurn(env.storyId, { ...target, authorText: '继续' }), check)
  await assert.rejects(env.service.settleStory(env.storyId, target), check)
  await assert.rejects(env.service.extractEventCandidates(env.storyId, { ...target, text: '夹具事件' }), check)
  assert.equal(env.calls.length, 0)
})


test('cold-loaded historical story with an unknown mode is denied without rewriting it', async () => {
  const env = await setup()
  const path = join(env.service.storyDir(env.storyId), 'story.json')
  const story = JSON.parse(readFileSync(path))
  const persisted = JSON.stringify({ ...story, mode: 'invalid-mode' })
  writeFileSync(path, persisted)
  const cold = await setup({ pack: null, dataDir: env.dataDir, storyId: env.storyId })
  assert.equal(cold.service.storyMeta(env.storyId).mode, 'invalid-mode')
  await assertRefused(cold, 'unknown-mode', 'manifest.json', undefined, 'invalid-mode')
  assert.equal(readFileSync(path, 'utf8'), persisted)
})

test('cold restore reloads disk integrity instead of accepting an older successful pack', async () => {
  const env = await setup()
  assert.equal((await env.send()).kind, 'stop')
  writeFileSync(env.file('calltable'), '损坏的重启资料')
  const cold = await setup({ pack: null, dataDir: env.dataDir, storyId: env.storyId })
  await assertRefused(cold, 'file-hash-mismatch', entries.get('calltable').path)
  copyFileSync(join(sources, entries.get('calltable').path), cold.file('calltable'))
  await assertRefused(cold, 'request-rules-mismatch', 'general')
  cold.service.reloadRules()
  assert.equal((await cold.send()).kind, 'stop')
})

test('manual and scheduled semantic calls validate before invoking their model callback', async () => {
  const env = await setup()
  const { makeBoundEvent } = await import('../../probes/lib/bound.mjs')
  const { appendEvent } = await import('../store.js')
  const fixture = makeBoundEvent({
    storyId: env.storyId, sessionId: id, seq: 1, turn: 1, present: ['许诚', '叶宁'],
    scene: {}, body: '许诚对叶宁说：“夹具通知。”',
  })
  const dir = env.service.storyDir(env.storyId)
  appendEvent(dir, fixture.event)
  let invokes = 0
  env.service.semanticCall = async () => { invokes++; throw new Error('unexpected model callback') }
  env.service.assertBranchable = async () => undefined
  unlinkSync(env.file('general'))
  const check = error => error.code === 'E_RULE_INTEGRITY' && error.detail.fileId === 'general'
  await assert.rejects(env.service.semanticPass(env.storyId, { trigger: 'manual' }), check)
  await assert.rejects(env.service.runScheduledPass({
    storyId: env.storyId, storyDir: dir, windowEvents: [fixture.event], triggerKind: 'window',
  }), check)
  assert.equal(invokes, 0)
})

test('a local HTTP stub observes valid requests while every missing-file dispatch has zero network requests', async t => {
  const { createServer } = await import('node:http')
  const wire = []
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    wire.push(JSON.parse(Buffer.concat(chunks).toString()))
    response.writeHead(200, { 'content-type': 'application/json' }).end('{}')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const env = await setup()
  const runtime = env.service.ctx.get('llm')
  runtime.adapterStream = async function* (options) {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/v1/chat/completions', {
      method: 'POST', body: JSON.stringify({ messages: options.messages }),
    })
    assert.equal(response.status, 200)
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  assert.equal((await env.send()).kind, 'stop')
  checkRaw(wire[0].messages[0], ['general', 'calltable', 'scene-seed'])
  const pureEnv = await setup({ mode: 'pure' })
  const pureRuntime = pureEnv.service.ctx.get('llm')
  pureRuntime.adapterStream = runtime.adapterStream
  assert.equal((await pureEnv.send()).kind, 'stop')
  checkRaw(wire[1].messages[0], ['pure-guide', 'pure-calltable', 'scene-seed'])
  unlinkSync(pureEnv.file('pure-guide'))
  for (let n = 0; n < 3; n++) {
    const reason = await pureEnv.send()
    assert.equal(reason.failure.code, 'E_RULE_INTEGRITY')
  }
  assert.equal(wire.length, 2)
})

test('integrity check exceptions return sanitized structured diagnostics without dispatch', async () => {
  const env = await setup()
  const request = await env.system()
  const original = Object.assign(new Error('apiKey=fixture-secret E:/private/path full-rule-body'), {
    cause: new Error('another secret'),
  })
  const check = env.service.ruleRefusalForRequest
  env.service.ruleRefusalForRequest = () => { throw original }
  const result = await env.send({ messages: [request] })
  assert.equal(env.calls.length, 0)
  assert.equal(result.kind, 'error')
  const { code, message, detail } = result.failure
  assert.equal(code, 'E_RULE_INTEGRITY')
  assert.deepEqual(Object.keys(detail).sort(), ['diagnosticId', 'problem'])
  assert.equal(detail.problem, 'internal')
  assert.match(detail.diagnosticId, /^[a-f0-9-]{36}$/)
  assert(message.includes(detail.diagnosticId))
  assert.doesNotMatch(JSON.stringify(result), /fixture-secret|private\/path|full-rule-body|another secret/)
  const local = lastRuleIntegrityException(env.service)
  assert.equal(local.diagnosticId, detail.diagnosticId)
  assert.equal(local.error, original)
  env.service.ruleRefusalForRequest = check
  assert.equal((await env.send({ messages: [request] })).kind, 'stop')
  assert.equal(env.calls.length, 1)
})

test('integrity boundary preserves an existing refusal and leaves downstream exceptions alone', async () => {
  let hook
  const refusal = { code: 'E_RULE_INTEGRITY', reason: 'existing missing refusal', detail: { problem: 'missing' } }
  const service = { ruleRefusalForRequest: () => refusal }
  installRuleIntegrityBoundary({ on(_event, callback) { hook = callback } }, service)
  const provider = () => { throw new Error('adapter must not run for a refusal') }
  const chunks = await Array.fromAsync(hook({}, provider))
  assert.equal(chunks.length, 1)
  assert.deepEqual(chunks[0].reason.failure, { code: refusal.code, message: refusal.reason })
  assert.equal(lastRuleIntegrityException(service), undefined)
  service.ruleRefusalForRequest = () => null
  const downstream = new Error('downstream exception')
  assert.throws(() => hook({}, () => { throw downstream }), error => error === downstream)
  assert.equal(lastRuleIntegrityException(service), undefined)
})

test('story creation HTTP validates explicit modes before story, binding or Session writes', async t => {
  const env = await setup()
  const { createServer } = await import('node:http')
  let sessionCreates = 0
  const sessionController = new Service(env.service.ctx, 'sessionController')
  sessionController.create = () => { sessionCreates++; throw new Error('unexpected Session creation') }
  let handler
  registerRoutes({ webServer: { register(route) { handler = route.handler } } }, env.service)
  const server = createServer(handler)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const post = async fields => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/x-rp-lab/stories', {
      method: 'POST', body: JSON.stringify({ title: 'M14 N3', ...fields }),
    })
    return { status: response.status, body: await response.json() }
  }
  const snapshot = () => ({
    stories: readdirSync(join(env.dataDir, 'stories'), { recursive: true }).sort(),
    bindings: env.service.listBindings(),
    bindingFiles: readdirSync(env.dataDir).filter(name => name.includes('binding')).sort()
      .map(name => [name, readFileSync(join(env.dataDir, name))]),
    sessionCreates,
  })
  const before = snapshot()
  for (const mode of ['draft', 'forml', 'Pure', '', ' pure', 1, true, null, {}, []]) {
    const result = await post({ mode, prologue: 'must not persist' })
    assert.equal(result.status, 400)
    assert.match(result.body.error, /mode.*formal.*pure/)
    assert.deepEqual(snapshot(), before)
  }
  await assert.rejects(env.service.createStory({ mode: undefined }), /mode/)
  assert.deepEqual(snapshot(), before)
  for (const [fields, expected] of [[{ mode: 'formal' }, 'formal'], [{ mode: 'pure' }, 'pure'], [{}, 'formal']]) {
    const result = await post(fields)
    assert.equal(result.status, 200)
    assert.equal(result.body.story.mode, expected)
    assert.equal(env.service.storyMeta(result.body.story.id).mode, expected)
  }
  assert.equal(sessionCreates, 0)
  assert.deepEqual(env.service.listBindings(), before.bindings)
})

test('explicit mode requires a verified manifest; omitted mode retains the historical default', async () => {
  const env = await setup({ pack: null })
  const before = readdirSync(join(env.dataDir, 'stories')).sort()
  await assert.rejects(env.service.createStory({ mode: 'pure' }), /模式清单不可用/)
  assert.deepEqual(readdirSync(join(env.dataDir, 'stories')).sort(), before)
  assert.equal((await env.service.createStory()).story.mode, 'formal')
})

test('manual semantic pass HTTP forwards explicit provider/model and rejects a partial pair', async t => {
  const env = await setup()
  const seen = []
  env.service.semanticPass = async (storyId, input) => { seen.push({ storyId, input }); return { status: 'ran' } }
  let handler
  registerRoutes({ webServer: { register(route) { handler = route.handler } } }, env.service)
  const { createServer } = await import('node:http')
  const server = createServer(handler)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const post = async body => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/x-rp-lab/stories/' + env.storyId + '/semantic/pass', {
      method: 'POST', body: JSON.stringify(body),
    })
    return { status: response.status, body: await response.json() }
  }

  const forwarded = await post({ query: '核对通知码', trigger: 'manual', provider: ' opencode-go ', model: ' hy4-flash ' })
  assert.equal(forwarded.status, 200)
  assert.deepEqual(seen, [{
    storyId: env.storyId,
    input: { query: '核对通知码', trigger: 'manual', provider: 'opencode-go', model: 'hy4-flash' },
  }])

  for (const body of [
    { query: 'x', provider: 'opencode-go' },
    { query: 'x', model: 'hy4-flash' },
    { query: 'x', provider: 'opencode-go', model: '' },
    { query: 'x', provider: 1, model: 'hy4-flash' },
  ]) {
    const rejected = await post(body)
    assert.equal(rejected.status, 400)
    assert.match(rejected.body.error, /provider 与 model 必须同时提供/)
  }
  assert.equal(seen.length, 1)
})

test('semantic model target uses explicit provider/model without a loaded session', async () => {
  const env = await setup()
  const result = await env.service.defaultSemanticCall(
    { system: 's', user: 'u', maxTokens: 512 },
    { provider: 'explicit-provider', model: 'explicit-model' },
    { storyId: null },
  )
  assert.equal(result.provider, 'explicit-provider')
  assert.equal(result.model, 'explicit-model')
  assert.equal(env.calls.at(-1).provider, 'explicit-provider')
  assert.equal(env.calls.at(-1).model, 'explicit-model')
  assert.equal(env.calls.at(-1).sessionId, null)
})
