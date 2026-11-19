/**
 * 模型适配层：只负责"把一次批次请求发出去、把 usage 拿回来"。
 * 没有任何重试风暴：单次调用，失败就留档并让本轮保持未整理状态。
 * Key 只存在于进程内存，绝不写入请求留档、日志或报告。
 */
export const DEFAULT_ENDPOINT = 'https://dabaifan.com/v1/chat/completions'
export const DEFAULT_MODEL = 'deepseek-v4.1-flash-1017'

export function redactRequest({ endpoint, model, messages, maxTokens, extra }) {
  return { endpoint, model, maxTokens, messages, extra: extra ?? null, authorization: '<redacted>' }
}

export async function callChat({
  endpoint = DEFAULT_ENDPOINT,
  apiKey,
  model = DEFAULT_MODEL,
  messages,
  maxTokens = 1600,
  timeoutMs = 240000,
  extra = {},
  fetchImpl = globalThis.fetch,
  signal,
}) {
  if (!apiKey) return { ok: false, status: null, error: 'missing-api-key', text: '', usage: null, finish: null }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const startedAt = Date.now()
  const body = { model, messages, max_tokens: maxTokens, temperature: 0, stream: false, ...extra }
  try {
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
    })
    const raw = await response.text()
    let parsed = null
    try { parsed = JSON.parse(raw) } catch { /* 保留原始文本 */ }
    const text = parsed?.choices?.[0]?.message?.content ?? ''
    const usage = parsed?.usage ?? null
    return {
      ok: response.ok && text !== '',
      status: response.status,
      error: response.ok ? (text === '' ? 'empty-content' : null) : `http-${response.status}`,
      text,
      finish: parsed?.choices?.[0]?.finish_reason ?? null,
      model: parsed?.model ?? model,
      usage: usage ? {
        promptTokens: usage.prompt_tokens ?? null,
        completionTokens: usage.completion_tokens ?? null,
        totalTokens: usage.total_tokens ?? null,
        credit: usage.credit ?? null,
        reasoningTokens: usage.completion_tokens_details?.reasoning_tokens ?? usage.reasoning_tokens ?? null,
      } : null,
      raw,
      durationMs: Date.now() - startedAt,
    }
  } catch (error) {
    return { ok: false, status: null, error: `transport:${error.message}`, text: '', usage: null, finish: null, raw: '', durationMs: Date.now() - startedAt }
  } finally {
    clearTimeout(timer)
  }
}

/** 离线重放：读一份冻结的子 Agent 输出，保持与真实调用相同的处理路径。 */
export function replayChat({ file, readFile }) {
  const raw = readFile(file)
  const parsed = JSON.parse(raw)
  return Promise.resolve({
    ok: true,
    status: 'replay',
    error: null,
    text: parsed.text ?? raw,
    finish: parsed.finish ?? 'stop',
    model: parsed.model ?? 'replay',
    usage: parsed.usage ?? null,
    raw,
    durationMs: 0,
    replay: true,
  })
}
