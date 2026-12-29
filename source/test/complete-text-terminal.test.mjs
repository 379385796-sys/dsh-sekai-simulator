/**
 * MB-03 定向回归：completeText 不再把缺失 finish 伪装为 stop，也不会让
 * 非语义调用方在 max-tokens 等非正常终态下静默拿到部分文本。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { RoleplayLabService } from '../index.js'

const invoke = async (chunks, options = {}) => {
  const ctx = {
    get: name => name === 'llm'
      ? {
          stream: async function* () {
            for (const chunk of chunks) yield chunk
          },
        }
      : null,
  }
  return RoleplayLabService.prototype.completeText.call({ ctx }, {
    provider: 'p', model: 'm', messages: [], ...options,
  })
}

test('MB-03: 缺失 finish 帧保留 MISSING_FINISH 诊断，不伪造 stop；非元数据调用直接拒绝', async () => {
  const chunks = [{ type: 'text-delta', text: '{"summary":"ok"}' }]
  const meta = await invoke(chunks, { returnMetadata: true })
  assert.equal(meta.finish.kind, 'error')
  assert.equal(meta.finish.failure.code, 'MISSING_FINISH')
  assert.match(meta.finish.failure.message, /finish/)
  assert.match(meta.error, /incomplete-output:missing-finish/)
  assert.equal(meta.text, '{"summary":"ok"}', '诊断对象仍保留已收到的文本，供审计定位')

  await assert.rejects(invoke(chunks), /incomplete-output:missing-finish/)
})

test('MB-03: 非元数据调用在缺帧/截断/错误终态下抛错，仅 stop/completed 返回文本', async () => {
  await assert.rejects(invoke([]), /incomplete-output:missing-finish/)
  await assert.rejects(
    invoke([{ type: 'text-delta', text: '{"ok":true}' }, { type: 'finish', reason: { kind: 'max-tokens' } }]),
    /incomplete-output:max-tokens/,
  )
  await assert.rejects(
    invoke([{ type: 'text-delta', text: 'partial' }, { type: 'finish', reason: { kind: 'error', failure: { message: 'boom' } } }]),
    /boom/,
  )
  await assert.rejects(
    invoke([{ type: 'text-delta', text: 'partial' }, { type: 'finish', reason: 'aborted' }]),
    /incomplete-output:aborted/,
  )
  for (const kind of ['stop', 'completed']) {
    const text = await invoke([{ type: 'text-delta', text: '完整正文' }, { type: 'finish', reason: { kind } }])
    assert.equal(text, '完整正文')
  }
})

test('MB-03: 元数据调用保留原始终态；缺少 finish 但流已 aborted 仍按 aborted 诊断', async () => {
  const truncated = await invoke([
    { type: 'text-delta', text: '{"ok":true}' },
    { type: 'finish', reason: { kind: 'max-tokens' } },
  ], { returnMetadata: true })
  assert.equal(truncated.finish.kind, 'max-tokens')
  assert.match(truncated.error, /incomplete-output:max-tokens/)
  assert.equal(truncated.text, '{"ok":true}')

  const aborted = await invoke([{ type: 'text-delta', text: 'x' }], { returnMetadata: true, signal: { aborted: true } })
  assert.equal(aborted.aborted, true)
  assert.equal(aborted.finish.kind, 'aborted')
  assert.equal(aborted.error, 'aborted')
})
