import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  OWN_MESSAGE_SOURCES,
  readAdmissionPolicy,
  filterInjectedMessages,
  filterRequestMessages,
  shouldDropMessageSource,
} from '../plugin-admission.js'

// Stage 5 Round 2 regression: the outbound admission guard (S5-010) must not treat
// SEKAI's own context frames as unauthorized third-party messages. On rc.5 the
// model request is frozen, so dropping own frames turns every formal turn into
// E_ADMISSION_IMMUTABLE_REQUEST and silently strips history when mutable.

const ownFrame = {
  id: 'rp-context-1', role: 'user',
  content: [{ type: 'text', text: '当前处境…' }],
  source: { kind: 'roleplay-lab/context', version: 1, sessionId: 's1', storyId: 'st1', branchId: 'st1', revision: 'r1', textHash: 'h1', ledgerSeq: 2 },
}
const retiredFrame = {
  id: 'rp-retired-s1-3', role: 'developer', content: [],
  source: { kind: 'roleplay-lab/context-retired', version: 1, previousMessageId: 'rp-context-0', previousRevision: 'r0', reason: 'view-superseded' },
}
const authorMessage = { id: 'u1', role: 'user', content: [{ type: 'text', text: '作者输入' }], source: { kind: 'user' } }
const runtimeContext = { id: 'rt1', role: 'user', content: [{ type: 'text', text: '宿主运行快照' }], source: { kind: 'runtime-context' } }
const foreignMessage = { id: 'p1', role: 'user', content: [{ type: 'text', text: '未授权插件注入' }], source: { plugin: 'dsh-mnemon' } }
const foreignKindMessage = { id: 'p2', role: 'user', content: [{ type: 'text', text: '未授权注入' }], source: { kind: 'other-plugin/context' } }

const policy = () => readAdmissionPolicy('')

test('default policy admits own context frames (current and retired) and keeps foreign packages out', () => {
  const p = policy()
  assert.deepEqual([...OWN_MESSAGE_SOURCES], ['roleplay-lab/context', 'roleplay-lab/context-retired'])
  assert.equal(shouldDropMessageSource(p, ownFrame.source), false)
  assert.equal(shouldDropMessageSource(p, retiredFrame.source), false)
  assert.equal(shouldDropMessageSource(p, authorMessage.source), false)
  assert.equal(shouldDropMessageSource(p, runtimeContext.source), false)
  assert.equal(shouldDropMessageSource(p, foreignMessage.source), true)
  assert.equal(shouldDropMessageSource(p, foreignKindMessage.source), true)
  // Explicit deny still wins over the own-frame exemption (policy read through a real file).
  const dir = mkdtempSync(join(tmpdir(), 'sekai-adm-own-'))
  try {
    writeFileSync(join(dir, 'plugin-admission.json'), JSON.stringify({ deny: ['roleplay-lab/context'] }))
    const fromFile = readAdmissionPolicy(dir)
    assert.equal(shouldDropMessageSource(fromFile, ownFrame.source), true)
    assert.equal(shouldDropMessageSource(fromFile, { kind: 'roleplay-lab/context-retired' }), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('explicit empty allow and corrupt policy never drop own frames', () => {
  const empty = readAdmissionPolicy('')
  const emptyPolicy = { ...empty, allowedSet: new Set(), allowedPackages: [] }
  assert.equal(shouldDropMessageSource(emptyPolicy, ownFrame.source), false)
  assert.equal(shouldDropMessageSource(emptyPolicy, foreignMessage.source), true)
  const dir = mkdtempSync(join(tmpdir(), 'sekai-adm-corrupt-'))
  try {
    writeFileSync(join(dir, 'plugin-admission.json'), '{ not json')
    const corrupt = readAdmissionPolicy(dir)
    assert.equal(corrupt.errors.length > 0, true)
    assert.equal(shouldDropMessageSource(corrupt, ownFrame.source), false)
    assert.equal(shouldDropMessageSource(corrupt, foreignMessage.source), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('pre-step filter keeps own frames in history while removing unlisted plugin messages', () => {
  const p = policy()
  const messages = [authorMessage, ownFrame, retiredFrame, runtimeContext, foreignMessage, foreignKindMessage]
  const out = filterInjectedMessages(p, messages)
  assert.equal(out.removed, 2)
  assert.deepEqual(out.messages.map((m) => m.id), ['u1', 'rp-context-1', 'rp-retired-s1-3', 'rt1'])
  assert.equal(out.messages.includes(ownFrame), true)
})

test('frozen model request (rc.5 shape) with own frames does not throw and is not mutated', () => {
  const p = policy()
  const request = Object.freeze({ messages: Object.freeze([authorMessage, ownFrame, retiredFrame, runtimeContext]) })
  assert.equal(filterRequestMessages(p, request), 0)
  assert.equal(request.messages.length, 4)
  assert.equal(request.messages[1], ownFrame)
})

test('frozen request with unauthorized message is refused, not silently passed', () => {
  const p = policy()
  const request = Object.freeze({ messages: Object.freeze([authorMessage, ownFrame, foreignMessage]) })
  assert.throws(() => filterRequestMessages(p, request), (error) => {
    assert.equal(error.code, 'E_ADMISSION_IMMUTABLE_REQUEST')
    assert.match(error.message, /未授权插件消息|无法移除/u)
    return true
  })
  assert.equal(request.messages.length, 3)
  assert.equal(request.messages[2], foreignMessage)
})

test('mutable request removes only the unauthorized message and keeps own frames', () => {
  const p = policy()
  const request = { messages: [authorMessage, ownFrame, foreignMessage, retiredFrame, foreignKindMessage] }
  assert.equal(filterRequestMessages(p, request), 2)
  assert.deepEqual(request.messages.map((m) => m.id), ['u1', 'rp-context-1', 'rp-retired-s1-3'])
})
