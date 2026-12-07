window.__ModuleLoader__.load({
  id: '@local/dsh-sekai-simulator',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    const React = require('react')
    const { useCallback, useEffect, useMemo, useRef, useState } = React
    const h = React.createElement

    // ── 由 apply() 注入的客户端服务 ──────────────────────────────────────────
    let sessionsFace
    let workspacesFace
    let uiWorkspaceFace
    let sidebarRightFace
    let layoutFace

    const API = '/x-rp-lab'

    // Host-side session retention fails with raw codes such as
    // "sessions.retain: unknown session …"; keep the reason but explain what is
    // still possible and never imply the missing session was deleted.
    function explainError(message) {
      const raw = String(message ?? '')
      if (/unknown session|sessions\.retain/iu.test(raw)) {
        return '原生会话无法读取（宿主日志缺失或损坏）。故事资料仍可管理：可归档、仅删 SEKAI 资料或删除故事及原生对话；无法读取的会话不会被当作已删除。原始错误：' + raw
      }
      return raw
    }

    async function api(path, init) {
      const response = await fetch(`${API}${path}`, init)
      const body = await response.json().catch(() => ({}))
      if (!response.ok) {
        const message = String(body.error || `HTTP ${response.status}`)
        const error = new Error(explainError(message))
        error.status = response.status
        throw error
      }
      if (['POST', 'PUT', 'DELETE'].includes(init?.method) &&
          /^\/(bindings|stories)(\/|$)/.test(path) &&
          !/\/(check|turns)$/.test(path)) {
        for (const invalidate of sidebarListeners) invalidate()
      }
      return body
    }

    // Story detail reads expose state.text, while write replies expose state.raw.
    const savedStateText = detail => detail?.state?.text ?? detail?.state?.raw ?? ''

    function matchesStoryOperation(current, operation, storyId, replyStoryId) {
      return current === operation && operation.storyId === storyId && replyStoryId === storyId
    }

    async function journeyRetryId(requestId, ending) {
      const seed = new TextEncoder().encode(requestId + ':' + ending)
      const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', seed))
      bytes[6] = (bytes[6] & 15) | 64
      bytes[8] = (bytes[8] & 63) | 128
      const hex = [...bytes.subarray(0, 16)].map(byte => byte.toString(16).padStart(2, '0')).join('')
      return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
    }

    async function openBoundNativeStory(storyId, sessionId, signal, initial) {
      if (typeof storyId !== 'string' || !storyId || typeof sessionId !== 'string' || !sessionId) {
        throw new Error('故事或会话标识缺失')
      }
      const target = encodeURIComponent(sessionId)
      await sessionsFace.using(sessionId, { source: 'roleplay-lab', signal }, async reference => {
        const [binding, story, status] = await Promise.all([
          api(`/bindings/${target}`, { signal }),
          api(`/stories/${encodeURIComponent(storyId)}`, { signal }),
          api('/status', { signal }),
          sessionsFace.refreshProjections(sessionId),
        ])
        signal.throwIfAborted()
        const session = reference.binding.session.getSnapshot()
        const summary = sessionsFace.list.getSnapshot().byId[sessionId]
        if (binding.binding?.sessionId !== sessionId || binding.binding?.storyId !== storyId || story.story?.id !== storyId) {
          throw new Error('故事与会话绑定已变更，请刷新故事列表')
        }
        if (session.sessionId !== sessionId || session.removed || session.subagent || session.openState !== 'open' || summary?.archived) {
          throw new Error('绑定的原生会话当前不可用')
        }
        if (session.blank && !initial?.workspaceId &&
            !workspacesFace.list.getSnapshot().items.some(workspace => workspace.sessionIds.includes(sessionId))) {
          throw new Error('空白故事会话尚未加入原生工作区，可先在旧工作台继续此会话')
        }
        if (!status.presetId || summary?.projectionValues?.agentPreset !== status.presetId) {
          throw new Error('绑定会话的推演预设无法确认')
        }
        uiWorkspaceFace.openSession(sessionId)
        if (initial) {
          // rc.5 reports the terminal event of an already accepted, continuable
          // error. Its native continuation carries retry provenance, without adding author text.
          const ending = initial.retry ? summary.projectionValues?.conversationContinuation : null
          const retry = Number.isSafeInteger(ending) && ending >= 0
          const requestId = retry ? await journeyRetryId(initial.requestId, ending) : initial.requestId
          const content = retry ? [] : [{ type: 'text', text: initial.text }, ...(initial.attachments ?? []).map(item => ({ type: 'image', mediaType: item.mediaType, data: item.data, name: item.name }))]
          signal.throwIfAborted()
          const result = await reference.binding.session.prompt(content, 'queue', signal, requestId)
          if (result?.ok === false) throw new Error(result.error?.message || 'DSH 未接收首条开局消息。')
        }
      })
    }

    /**
     * M10-4B：前置剧情保存守卫（纯函数，单独导出便于定向测试）。
     *
     * 只有同时满足「有当前故事、草稿确实属于当前故事、读取没有失败、不在载入中」
     * 才允许提交。切换故事时 prologueStoryId 会先被置空，因此旧故事的草稿
     * 不可能以新故事的 id 写出去。
     */
    function prologueSaveState({ storyId, prologueStoryId, loadError, busy }) {
      if (!storyId) return { ok: false, reason: 'no-story' }
      if (busy) return { ok: false, reason: 'loading' }
      if (loadError) return { ok: false, reason: 'load-failed' }
      if (prologueStoryId !== storyId) return { ok: false, reason: 'not-current-story' }
      return { ok: true, reason: '' }
    }

    function storyWorkspace(cwd) {
      const state = workspacesFace?.list?.getSnapshot?.()
      const workspace = state?.items.find(item => item.workspaceId && (!cwd || item.path === cwd))
      if (state?.phase !== 'ready' || !workspace?.workspaceId) {
        throw new Error('故事工作区尚未就绪。请先在 DSH 打开工作区，再重试。')
      }
      return workspace
    }

    function journeyWorkspaceId(cwd) {
      try { return storyWorkspace(cwd).workspaceId } catch { return null }
    }

    function jsonWrite(method, body) {
      return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
    }

    // ── 事件窗口 → 工作台正文条目 ────────────────────────────────────────────

    function textOfContent(content) {
      if (typeof content === 'string') return content
      if (!Array.isArray(content)) return ''
      let text = ''
      for (const block of content) {
        if (!block || typeof block !== 'object') continue
        if (block.type === 'text' && typeof block.text === 'string') text += block.text
      }
      return text
    }

    /** 消息正文：user/message 直接带 content；assistant/message 包在 data.message.content。 */
    function eventText(data) {
      if (!data) return ''
      if (data.message && typeof data.message === 'object') return textOfContent(data.message.content)
      return textOfContent(data.content)
    }

    /**
     * M11-1：取「本轮自己的」助手正文。
     *
     * 不能取全局最后一条 `assistant/message`：失败 / 中断轮可能根本没有该事件，
     * 那样会把上一轮的正文当成这一轮再次上报，形成重复记账。
     * 多 step 轮次取最后一条非空正文；整轮没有正文时返回空串。
     */
    function assistantForTurn(entries, turn) {
      const target = Number(turn)
      let found = { text: '', seq: 0 }
      if (!Number.isFinite(target)) return found
      for (const entry of entries) {
        const event = entry && entry.event
        if (!event || event.type !== 'assistant/message') continue
        if (Number(event.data && event.data.turn) !== target) continue
        const text = eventText(event.data)
        if (text.trim() !== '' || found.text === '') found = { text, seq: event.seq }
      }
      return found
    }

    /**
     * M11-1：一轮是否算「有效叙事」。
     *
     * 只看 DSH 的结构化结束原因（completed / max-tokens / aborted / error）与
     * 该轮真实的助手正文；**不按文本内容判断拒绝**，避免把 NPC 的合法拒绝
     * 对白当作异常输出删掉。
     */
    function classifyTurnEnd({ reasonKind, text }) {
      const kind = typeof reasonKind === 'string' ? reasonKind : ''
      if (kind === 'error') return { record: false, code: 'provider-error' }
      if (kind === 'aborted') return { record: false, code: 'interrupted' }
      if (kind === 'max-tokens') return { record: false, code: 'max-tokens' }
      if (typeof text !== 'string' || text.trim() === '') return { record: false, code: 'no-prose' }
      return { record: true, code: 'ok' }
    }

    /** 跳过入账时给作者看的原因；与 classifyTurnEnd 的 code 一一对应。 */
    function turnSkipMessage(code, reason) {
      if (code === 'provider-error') {
        const detail = reason && reason.error && reason.error.message ? `：${reason.error.message}` : ''
        return `本轮运行失败${detail}。本轮未计入账本。`
      }
      if (code === 'interrupted') return '本轮被中断，没有完整正文，未计入账本。'
      if (code === 'max-tokens') return '本轮输出达到上限（或思考占满额度），没有完整正文，未计入账本；可提高输出上限后重新提交。'
      return '本轮已结束但没有收到叙事正文，未计入账本。请确认 DSH 已选择可用模型、Provider 凭据有效。'
    }

    /**
     * 只取正文：作者输入（user/user-rpc）与叙事输出（assistant/message 持久条目 +
     * assistant/live-chunk 实时分片）。运行时上下文、工具与系统行不进入工作台正文区。
     */
    function buildItems(entries, snapshot) {
      const items = []
      const streams = new Map()
      for (const entry of entries) {
        const event = entry && entry.event
        if (!event) continue
        if (event.type === 'user/message') {
          const kind = event.data && event.data.source && event.data.source.kind
          if (kind === 'user' || kind === 'user-rpc') {
            const text = eventText(event.data)
            if (text.trim() !== '') items.push({ kind: 'author', text, key: `u-${event.seq}` })
          }
          continue
        }
        if (event.type === 'assistant/message') {
          const text = eventText(event.data)
          if (text.trim() !== '') items.push({ kind: 'narrator', text, key: `a-${event.seq}` })
          continue
        }
        if (event.type === 'assistant/live-chunk') {
          const chunk = event.data && event.data.chunk
          if (!chunk) continue
          const attempt = String((event.data && event.data.attemptId) || 'live')
          let item = streams.get(attempt)
          if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
            if (!item) {
              item = { kind: 'stream', text: '', key: `s-${attempt}` }
              streams.set(attempt, item)
              items.push(item)
            }
            item.text += chunk.text
          } else if (chunk.type === 'block-end' && chunk.block && chunk.block.type === 'text') {
            if (!item) {
              item = { kind: 'stream', text: '', key: `s-${attempt}` }
              streams.set(attempt, item)
              items.push(item)
            }
            if (item.text === '') item.text = chunk.block.text || ''
          }
        }
      }
      // 尚未入档的本地提交回显（原生 session 控制器的 pendingSubmissions）。
      // 与已入档作者消息同文时跳过，避免入档瞬间重复显示。
      const persistedAuthorTexts = new Set(items.filter(item => item.kind === 'author').map(item => item.text))
      const pending = (snapshot && snapshot.pendingSubmissions) || []
      for (const submission of pending) {
        if (!submission || typeof submission.text !== 'string' || submission.text.trim() === '') continue
        if (persistedAuthorTexts.has(submission.text)) continue
        items.push({ kind: 'author pending', text: submission.text, key: `p-${submission.requestId}` })
      }
      return items
    }

    function shortId(id) {
      return typeof id === 'string' && id.length > 14 ? `${id.slice(0, 8)}…${id.slice(-4)}` : String(id ?? '')
    }

    function hashPrefix(hash) {
      return typeof hash === 'string' && hash.length >= 12 ? hash.slice(0, 12) : (hash ?? '—')
    }

    // ── 样式（组件内渲染，随卸载移除） ──────────────────────────────────────
    const themeAliases = `
      --sekai-bg: var(--dsw-alias-bg-base, Canvas);
      --sekai-surface: var(--dsw-alias-bg-layer-1, Canvas);
      --sekai-text: var(--dsw-alias-label-primary, CanvasText);
      --sekai-muted: var(--dsw-alias-label-secondary, CanvasText);
      --sekai-border: var(--dsw-alias-border-l, color-mix(in srgb, CanvasText 24%, Canvas));
      --sekai-hover: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, CanvasText 9%, Canvas));
      --sekai-accent: var(--dsw-alias-button-primary-fill, Highlight);
      --sekai-on-accent: var(--dsw-alias-label-on-color, HighlightText);
      --sekai-error: var(--dsw-alias-state-error-primary, MarkText);
      --sekai-warning: var(--dsw-alias-state-warning-primary, CanvasText);
      --sekai-success: var(--dsw-alias-state-success-primary, CanvasText);
      --sekai-radius: var(--dsw-radius-md, 8px);
    `

    const brandPalette = `
      :is(.sekai-unified-panel, .sekai-entry-mark) {
        --sekai-brand: #a04337;
        --sekai-scene: #246e65;
        --sekai-memory: #64559a;
        --sekai-diagnostics: #79591d;
        --sekai-saved: #286745;
        --sekai-danger: #a63b45;
      }
      :where([data-ds-dark-theme]) :is(.sekai-unified-panel, .sekai-entry-mark) {
        --sekai-brand: #efa798;
        --sekai-scene: #81c9b7;
        --sekai-memory: #b7aae5;
        --sekai-diagnostics: #d4b276;
        --sekai-saved: #92cdaa;
        --sekai-danger: #f0a0a6;
      }
    `

    const controlsCss = `
      :is(.rplab-overlay, .sekai-confirm, .rplab-launcher, .rplab-dock, .sekai-panel, .sekai-native-story) {
        ${themeAliases}
        color: var(--sekai-text); font-family: var(--dsh-font-family-text, inherit); line-height: 1.5;
      }
      :is(.rplab-overlay, .sekai-confirm, .rplab-launcher, .rplab-dock, .sekai-panel, .sekai-native-story) :focus-visible {
        outline: 2px solid var(--dsw-focus-ring-color, var(--sekai-accent)); outline-offset: 2px;
      }
      :is(.rplab-overlay, .sekai-native-story) :is(input, select, textarea) {
        box-sizing: border-box; max-width: 100%; border: 1px solid var(--sekai-border);
        border-radius: var(--sekai-radius); background: var(--sekai-bg); color: var(--sekai-text);
        padding: 6px 8px; font: inherit;
      }
      :is(.rplab-overlay .rplab-btn, .rplab-overlay .sekai-drawer-tabs button, .sekai-confirm .rplab-btn, .rplab-launcher .rplab-btn, .rplab-dock .rplab-btn, .sekai-panel .rplab-btn, .sekai-native-story button) {
        color: var(--sekai-text); background: var(--sekai-surface); border: 1px solid var(--sekai-border);
        border-radius: var(--sekai-radius); padding: 6px 10px; font: inherit; font-size: 13px;
        min-height: 30px; box-shadow: none; cursor: pointer;
      }
      :is(.rplab-overlay .rplab-btn, .rplab-overlay .sekai-drawer-tabs button, .sekai-confirm .rplab-btn, .rplab-launcher .rplab-btn, .rplab-dock .rplab-btn, .sekai-panel .rplab-btn, .sekai-native-story button):hover:not(:disabled) { background: var(--sekai-hover); color: var(--sekai-text); }
      :is(.rplab-overlay, .sekai-confirm, .rplab-launcher, .sekai-panel) .rplab-btn.primary,
      .rplab-overlay .sekai-drawer-tabs button.active {
        background: color-mix(in srgb, var(--sekai-accent) 12%, var(--sekai-surface));
        border-color: var(--sekai-accent); color: var(--sekai-text); font-weight: 600;
      }
      :is(.rplab-overlay, .sekai-confirm, .rplab-launcher, .sekai-panel) .rplab-btn.primary:hover:not(:disabled) {
        background: color-mix(in srgb, var(--sekai-accent) 20%, var(--sekai-surface)); color: var(--sekai-text);
      }
      :is(.rplab-overlay, .sekai-confirm, .rplab-launcher, .rplab-dock, .sekai-panel, .sekai-native-story) button:disabled { opacity: .5; cursor: default; }
    `

    function WorkbenchStyles() {
      return h('style', null, beta2Motion + `
        .rplab-root { display: flex; gap: 20px; min-height: 560px; height: calc(100vh - 160px); color: inherit; font-family: inherit; }
        .rplab-side { width: 292px; flex: none; display: flex; flex-direction: column; gap: 14px; overflow: auto; padding-right: 16px; border-right: 1px solid color-mix(in srgb, currentColor 14%, transparent); }
        .rplab-side h3 { margin: 0; font-size: 15px; font-weight: 600; letter-spacing: .02em; }
        .rplab-muted { opacity: .62; font-size: 12px; line-height: 1.5; }
        .rplab-card { border: 1px solid color-mix(in srgb, currentColor 12%, transparent); border-radius: 10px; padding: 10px 12px; display: flex; flex-direction: column; gap: 6px; }
        .rplab-kv { display: flex; justify-content: space-between; gap: 8px; font-size: 12px; }
        .rplab-kv b { font-weight: 560; }
        .rplab-btn { appearance: none; border: 1px solid color-mix(in srgb, currentColor 22%, transparent); background: transparent; color: inherit; border-radius: 8px; padding: 7px 12px; font-size: 13px; cursor: pointer; font-family: inherit; }
        .rplab-btn:hover:not(:disabled) { border-color: color-mix(in srgb, currentColor 42%, transparent); }
        .rplab-btn:disabled { opacity: .45; cursor: default; }
        .rplab-btn.primary { border-color: color-mix(in srgb, currentColor 55%, transparent); font-weight: 560; }
        .rplab-story { border: 1px solid color-mix(in srgb, currentColor 12%, transparent); border-radius: 9px; padding: 9px 11px; cursor: pointer; display: flex; flex-direction: column; gap: 4px; text-align: left; background: transparent; color: inherit; font-family: inherit; }
        .rplab-story:hover { border-color: color-mix(in srgb, currentColor 30%, transparent); }
        .rplab-story.active { border-color: color-mix(in srgb, currentColor 52%, transparent); }
        .rplab-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 10px; }
        .rplab-topbar { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
        .rplab-title { font-size: 16px; font-weight: 600; }
        .rplab-badges { display: flex; gap: 6px; flex-wrap: wrap; }
        .rplab-badge { font-size: 11px; border: 1px solid color-mix(in srgb, currentColor 18%, transparent); border-radius: 999px; padding: 2px 9px; opacity: .85; white-space: nowrap; }
        .rplab-badge.ok { border-color: color-mix(in srgb, var(--sekai-success) 55%, transparent); }
        .rplab-badge.warn { border-color: color-mix(in srgb, var(--sekai-warning) 60%, transparent); }
        .rplab-prose { flex: 1; overflow: auto; padding: 10px 18px 28px 2px; scroll-behavior: smooth; }
        .rplab-empty { opacity: .55; font-size: 13px; padding: 28px 4px; line-height: 1.8; }
        .rplab-author { margin: 0 0 18px; padding-left: 12px; border-left: 2px solid color-mix(in srgb, currentColor 22%, transparent); }
        .rplab-author-tag { font-size: 11px; opacity: .55; letter-spacing: .08em; }
        .rplab-author-text { margin-top: 3px; font-size: 14px; line-height: 1.75; white-space: pre-wrap; opacity: .82; }
        .rplab-author.pending .rplab-author-text { opacity: .5; }
        .rplab-narrator { margin: 0 0 20px; font-size: 16px; line-height: 1.95; white-space: pre-wrap; letter-spacing: .01em; }
        .rplab-narrator.stream::after { content: '▍'; opacity: .5;  }
        .rplab-composer { border: 1px solid color-mix(in srgb, currentColor 16%, transparent); border-radius: 12px; padding: 10px 12px; display: flex; flex-direction: column; gap: 8px; }
        .rplab-composer textarea { width: 100%; min-height: 76px; max-height: 240px; resize: vertical; border: none; outline: none; background: transparent; color: inherit; font-family: inherit; font-size: 14px; line-height: 1.7; }
        .rplab-composer-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
        .rplab-hint { font-size: 11px; opacity: .5; }
        .rplab-error { border: 1px solid color-mix(in srgb, var(--sekai-error) 55%, transparent); border-radius: 8px; padding: 8px 10px; font-size: 12px; color: var(--sekai-error); white-space: pre-wrap; }
        .rplab-warnings { border: 1px solid color-mix(in srgb, var(--sekai-warning) 55%, transparent); border-radius: 9px; padding: 8px 10px; display: flex; flex-direction: column; gap: 6px; font-size: 12px; }
        .rplab-warning { line-height: 1.55; }
        .rplab-warning b { font-weight: 620; margin-right: 6px; }
        .rplab-editor { display: flex; flex-direction: column; gap: 6px; }
        .rplab-editor label { font-size: 11px; opacity: .62; display: flex; flex-direction: column; gap: 3px; }
        .rplab-editor input, .rplab-editor textarea { border: 1px solid color-mix(in srgb, currentColor 18%, transparent); border-radius: 6px; background: transparent; color: inherit; font-family: inherit; font-size: 12px; padding: 5px 7px; }
        .rplab-editor textarea { min-height: 150px; resize: vertical; line-height: 1.6; }
        .rplab-mode-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12px; }
        .rplab-mode-row select, .rplab-editor select { border: 1px solid color-mix(in srgb, currentColor 22%, transparent); border-radius: 6px; background: transparent; color: inherit; font-family: inherit; font-size: 12px; padding: 4px 6px; }
        .rplab-multi { font-size: 11px; opacity: .75; display: flex; flex-direction: column; gap: 3px; }
        .rplab-multi select { border: 1px solid color-mix(in srgb, currentColor 22%, transparent); border-radius: 6px; background: transparent; color: inherit; font-family: inherit; font-size: 12px; padding: 4px 6px; }
        .rplab-dirty { font-size: 11px; color: var(--sekai-warning); line-height: 1.5; }
        .rplab-rules { display: flex; flex-direction: column; gap: 3px; font-size: 11px; opacity: .72; }
        .rplab-overlay { position: fixed; inset: 0; z-index: 9999; background: var(--sekai-surface); color: var(--sekai-text); display: flex; flex-direction: column; }
        .rplab-overlay-shell { width: 100%; max-width: 1320px; height: 100%; margin: 0 auto; padding: 16px 24px 20px; display: flex; flex-direction: column; min-height: 0; }
        .rplab-overlay .rplab-root { height: 100%; min-height: 0; gap: 22px; }
        .rplab-overlay .rplab-side { width: 300px; flex: none; border: 1px solid var(--sekai-border); border-radius: 18px; padding: 16px; background: var(--sekai-surface);  }
        .rplab-overlay .rplab-side h3 { color: var(--sekai-text); }
        .rplab-overlay .rplab-muted { opacity: .55; }
        .rplab-overlay .rplab-main { gap: 12px; }
        .rplab-overlay .rplab-prose { background: var(--sekai-surface); border: 1px solid var(--sekai-border); border-radius: 18px; padding: 26px 32px 30px;  }
        .rplab-overlay .rplab-narrator { font-family: inherit; font-size: 17px; line-height: 2.02; color: var(--sekai-text); letter-spacing: .015em; }
        .rplab-overlay .rplab-author { border-left-color: var(--sekai-border); }
        .rplab-overlay .rplab-author-tag { color: var(--sekai-accent); font-weight: 600; opacity: .8; }
        .rplab-overlay .rplab-author-text { color: var(--sekai-muted); }
        .rplab-overlay .rplab-btn { border-radius: 999px; border-color: var(--sekai-border); color: var(--sekai-text); }
        .rplab-overlay .rplab-btn:hover:not(:disabled) { border-color: var(--sekai-border); color: var(--sekai-accent); }
        .rplab-overlay .rplab-btn.primary { background: var(--sekai-surface); border-color: transparent; color: var(--sekai-on-accent);  }
        .rplab-overlay .rplab-btn.primary:hover:not(:disabled) { color: var(--sekai-on-accent); filter: brightness(1.03); }
        .rplab-overlay .rplab-card { background: var(--sekai-surface); border-color: var(--sekai-border); border-radius: 12px; }
        .rplab-overlay .rplab-story { border-radius: 12px; background: var(--sekai-surface); }
        .rplab-overlay .rplab-story.active { border-color: var(--sekai-border); background: var(--sekai-border); }
        .rplab-overlay .rplab-badge { border-color: var(--sekai-border); background: var(--sekai-surface); }
        .rplab-overlay .rplab-badge.ok { border-color: var(--sekai-border); color: var(--sekai-accent); }
        .rplab-overlay .rplab-badge.warn { border-color: var(--sekai-border); color: var(--sekai-warning); }
        .rplab-overlay .rplab-warnings { background: var(--sekai-surface); border-color: var(--sekai-border); }
        .rplab-overlay .rplab-composer { background: var(--sekai-surface); border-color: var(--sekai-border); border-radius: 16px;  }
        .rplab-overlay .rplab-composer textarea { color: var(--sekai-text); }
        .rplab-overlay .rplab-title { color: var(--sekai-text); }
        .rplab-close { border-radius: 999px; padding: 6px 14px; }
        .rplab-side-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
        .rplab-collapse { border: none; background: transparent; color: inherit; opacity: .55; cursor: pointer; font-size: 12px; padding: 2px 4px; }
        .rplab-rail { width: 40px; flex: none; display: flex; flex-direction: column; align-items: center; gap: 10px; padding-top: 6px; }
        .rplab-rail button { writing-mode: vertical-rl; letter-spacing: .18em; font-size: 12px; }
        .rplab-launcher { display: flex; flex-direction: column; gap: 14px; max-width: 760px; }
        .rplab-launcher-card { border: 1px solid color-mix(in srgb, currentColor 12%, transparent); border-radius: 14px; padding: 18px 20px; display: flex; flex-direction: column; gap: 12px; }
        .rplab-launcher-title { font-size: 18px; font-weight: 650; }
        .rplab-launcher p { margin: 0; font-size: 13px; line-height: 1.8; opacity: .7; }
        .rplab-dock { display: flex; align-items: center; justify-content: flex-end; padding: 2px 2px 6px; }
        .rplab-dock { gap: 6px; flex-wrap: wrap; }
        .rplab-manager { flex: 1; min-height: 0; overflow: auto; padding: 8px 0; }
        .rplab-manager .sekai-drawer { position: static; width: auto; min-width: 0; overflow: visible; border: 0;  border-radius: 10px; }
        .rplab-manager .rplab-side { min-width: 0; }
        .rplab-tabs { display: flex; gap: 4px; flex-wrap: wrap; }
        .rplab-tab { appearance: none; border: 1px solid transparent; background: transparent; color: inherit; border-radius: 999px; padding: 3px 9px; font-size: 11px; cursor: pointer; font-family: inherit; opacity: .6; }
        .rplab-tab.active { border-color: color-mix(in srgb, currentColor 26%, transparent); opacity: 1; }
        .rplab-facts { max-height: 300px; overflow: auto; display: flex; flex-direction: column; gap: 7px; }
        .rplab-fact { border-left: 2px solid color-mix(in srgb, currentColor 16%, transparent); padding: 2px 0 2px 8px; font-size: 11.5px; line-height: 1.55; }
        .rplab-fact.head { border-left-color: color-mix(in srgb, var(--sekai-accent) 70%, transparent); }
        .rplab-fact.candidate { border-left-color: color-mix(in srgb, var(--sekai-warning) 70%, transparent); }
        .rplab-fact-meta { opacity: .52; font-size: 10.5px; }
        .rplab-fact-actions { display: flex; gap: 6px; margin-top: 4px; }
        .rplab-btn.tiny { padding: 2px 9px; font-size: 11px; border-radius: 999px; }
        .rplab-facts-form { display: flex; flex-direction: column; gap: 5px; }
        .rplab-facts-form input, .rplab-facts-form textarea { border: 1px solid color-mix(in srgb, currentColor 16%, transparent); border-radius: 6px; background: transparent; color: inherit; font-family: inherit; font-size: 11.5px; padding: 5px 7px; }
        .rplab-facts-form textarea { min-height: 52px; resize: vertical; line-height: 1.55; }
        .rplab-overlay { background: var(--sekai-surface); color: var(--sekai-text); }
        .rplab-overlay-shell { max-width: 1620px; padding: 10px 20px 16px; }
        .rplab-overlay .rplab-root { display: grid; grid-template-columns: 248px minmax(0, 1fr) 300px; grid-template-rows: minmax(0, 1fr); gap: 18px; height: 100%; min-height: 0; position: relative; }
        .rplab-overlay .rplab-side { width: auto; padding: 14px; gap: 10px; border: 1px solid var(--sekai-border); border-radius: 12px; background: var(--sekai-surface);  overflow: auto; }
        .rplab-overlay .rplab-side h3 { font-size: 13px; color: var(--sekai-text); }
        .rplab-overlay .rplab-muted { opacity: .68; }
        .rplab-overlay .rplab-card { background: var(--sekai-surface); border-color: var(--sekai-border); border-radius: 8px; }
        .rplab-overlay .rplab-story { border-radius: 8px; background: transparent; }
        .rplab-overlay .rplab-story.active { border-color: var(--sekai-accent); background: var(--sekai-surface);  }
        .rplab-overlay .rplab-btn { border-radius: 8px; border-color: var(--sekai-border); color: var(--sekai-text); }
        .rplab-overlay .rplab-btn:hover:not(:disabled) { border-color: var(--sekai-accent); color: var(--sekai-accent); }
        .rplab-overlay .rplab-btn.primary { background: var(--sekai-accent); border-color: transparent; color: var(--sekai-surface);  }
        .rplab-overlay .rplab-btn.primary:hover:not(:disabled) { color: var(--sekai-surface); filter: brightness(1.06); }
        .rplab-overlay .rplab-badge { border-color: var(--sekai-border); background: var(--sekai-surface); color: var(--sekai-muted); }
        .rplab-overlay .rplab-badge.ok { border-color: var(--sekai-success); color: var(--sekai-success); background: var(--sekai-surface); }
        .rplab-overlay .rplab-badge.warn { border-color: var(--sekai-warning); color: var(--sekai-warning); background: var(--sekai-surface); }
        .rplab-overlay .rplab-warnings { background: var(--sekai-surface); border-color: var(--sekai-warning); border-radius: 8px; }
        .rplab-overlay .rplab-error { border-radius: 8px; }
        .rplab-overlay .rplab-main { gap: 0; min-width: 0; }
        .sekai-scene { position: relative; height: 168px; flex: none; border-radius: 12px 12px 0 0; overflow: hidden; background: var(--sekai-surface); border: 1px solid var(--sekai-border); border-bottom: none; }
        .sekai-scene-img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; object-position: center 42%; display: block; }
        .sekai-scene-veil { position: absolute; inset: 0; background: color-mix(in srgb, var(--sekai-surface) 70%, transparent); }
        .sekai-scene-inner { position: relative; height: 100%; padding: 20px 26px; display: flex; flex-direction: column; justify-content: center; gap: 7px; }
        .sekai-scene-over { font-size: 10px; letter-spacing: .16em; color: var(--sekai-accent); font-weight: 650; }
        .sekai-scene-title { font-size: 25px; font-weight: 650; color: var(--sekai-text); line-height: 1.3; }
        .sekai-scene-meta { font-size: 11px; color: var(--sekai-muted); }
        .sekai-scene-season { position: absolute; right: 22px; top: 18px; font-size: 22px; color: var(--sekai-border); font-family: inherit; }
        .sekai-paper { flex: 1; min-height: 0; display: flex; flex-direction: column; background: var(--sekai-surface); border: 1px solid var(--sekai-border); border-top: none; }
        .sekai-paper-info { padding: 12px 28px 0; font-size: 10px; color: var(--sekai-muted); letter-spacing: .02em; }
        .rplab-overlay .rplab-prose { flex: 1; min-height: 0; background: var(--sekai-surface); border: none; border-radius: 0;  padding: 14px 28px 20px; }
        .rplab-overlay .rplab-narrator { font-size: 16px; line-height: 1.95; color: var(--sekai-text); }
        .rplab-overlay .rplab-author { border-left-color: var(--sekai-accent); background: var(--sekai-surface); border-radius: 0 6px 6px 0; padding: 9px 14px; }
        .rplab-overlay .rplab-author-tag { color: var(--sekai-accent); font-weight: 650; }
        .rplab-overlay .rplab-author-text { color: var(--sekai-muted); }
        .sekai-composer { flex: none; border: 1px solid var(--sekai-border); border-top: none; border-radius: 0 0 12px 12px; background: var(--sekai-surface); padding: 12px 20px 14px; display: flex; flex-direction: column; gap: 8px; }
        .rplab-overlay .rplab-composer { background: transparent; border: none; border-radius: 0;  padding: 0; }
        .rplab-overlay .rplab-composer textarea { font-family: inherit; font-size: 14px; min-height: 54px; }
        .sekai-composer-tabs { display: flex; align-items: center; gap: 16px; font-size: 11px; color: var(--sekai-muted); border-top: 1px solid var(--sekai-border); padding-top: 9px; }
        .sekai-composer-tabs b { color: var(--sekai-accent); font-weight: 600; }
        .sekai-right { display: flex; flex-direction: column; gap: 14px; overflow: auto; min-height: 0; }
        .sekai-card { background: var(--sekai-surface); border: 1px solid var(--sekai-border); border-radius: 12px; padding: 14px 16px; display: flex; flex-direction: column; gap: 9px; }
        .sekai-card-head { font-size: 10px; letter-spacing: .14em; color: var(--sekai-muted); font-weight: 650; display: flex; align-items: center; justify-content: space-between; }
        .sekai-card-hr { height: 1px; background: var(--sekai-border); }
        .sekai-label { font-size: 10px; color: var(--sekai-muted); }
        .sekai-value { font-size: 13px; color: var(--sekai-text); font-family: inherit; }
        .sekai-value-sm { font-size: 11px; color: var(--sekai-muted); line-height: 1.7; }
        .sekai-portrait-wrap { position: relative; height: 196px; border-radius: 12px 12px 0 0; overflow: hidden; background: var(--sekai-surface); }
        .sekai-portrait { width: 100%; height: 100%; object-fit: cover; object-position: center 28%; display: block; }
        .sekai-person-name { font-size: 18px; font-family: inherit; color: var(--sekai-text); }
        .sekai-person-role { font-size: 10px; color: var(--sekai-muted); }
        .sekai-cover { width: 100%; height: 88px; object-fit: cover; object-position: center 38%; border-radius: 8px; display: block; }
        .sekai-empty { font-size: 12px; color: var(--sekai-muted); line-height: 1.8; }
        .sekai-drawer { position: absolute; right: 0; top: 0; bottom: 0; width: 300px; z-index: 5; background: var(--sekai-surface); border-left: 1px solid var(--sekai-border); border-radius: 12px 0 0 12px;  padding: 14px; overflow: auto; }
        .sekai-drawer .rplab-side { width: auto; border: none;  background: transparent; padding: 0; }
        .sekai-drawer-head { display: flex; align-items: center; justify-content: space-between; font-size: 12px; color: var(--sekai-text); font-weight: 650; margin-bottom: 10px; }
        .sekai-titlebar { flex: none; padding: 18px 28px 16px; background: var(--sekai-surface); border: 1px solid var(--sekai-border); border-bottom: none; border-radius: 12px 12px 0 0; display: flex; flex-direction: column; gap: 6px; }
        .sekai-titlebar .sekai-scene-title { font-size: 23px; }
        .sekai-titlebar .sekai-scene-meta { color: var(--sekai-muted); }
        .rplab-overlay .sekai-main { min-height: 0; max-height: 100%; overflow: hidden; }
        .sekai-paper { overflow: hidden; min-height: 0; flex: 1 1 auto; }
        .rplab-overlay .rplab-prose { flex: 1 1 auto; min-height: 0; padding: 16px 0 20px; overflow-y: auto; overscroll-behavior: contain; }
        .rplab-overlay .sekai-composer { flex: none; }
        .rplab-overlay .rplab-prose > * { box-sizing: border-box; width: min(800px, calc(100% - 56px)); margin-left: auto; margin-right: auto; }
        .rplab-overlay .rplab-narrator { font-size: 16px; line-height: 1.95; }
        .sekai-runtime { margin-bottom: 10px; gap: 4px; }
        .sekai-notes { font-size: 10px; line-height: 1.7; color: var(--sekai-muted); margin-top: 4px; }
        .rplab-overlay { overflow: hidden; }
        .rplab-overlay .rplab-overlay-shell { box-sizing: border-box; padding: 44px 20px 16px; overflow: hidden; }
        .rplab-overlay .rplab-root { min-width: 0; overflow: hidden; }
        .rplab-overlay .sekai-rail, .rplab-overlay .sekai-right { min-width: 0; }
        @media (max-width: 1120px) {
          .rplab-overlay .rplab-root { grid-template-columns: 220px minmax(0, 1fr); }
          .rplab-overlay .sekai-right { display: none; }
          .sekai-drawer { width: min(300px, 44vw); }
        }
        .rplab-overlay .sekai-card-head { font-size: 11px; color: #35566B; letter-spacing: .1em; }
        .rplab-overlay .sekai-label { font-size: 11px; color: var(--sekai-muted); }
        .rplab-overlay .sekai-value-sm { font-size: 12px; color: #40514D; }
        .rplab-overlay .rplab-muted { opacity: .78; }
        .rplab-overlay .rplab-hint { opacity: .72; }
        .rplab-overlay .rplab-fact-meta { font-size: 11px; opacity: .78; }
        .rplab-overlay .sekai-notes { font-size: 11px; color: #5C6B66; line-height: 1.75; }
        .rplab-overlay .rplab-btn { font-weight: 560; }
        .rplab-overlay .rplab-collapse { font-size: 12px; color: var(--sekai-accent); opacity: 1; }
        .rplab-overlay .rplab-collapse:hover { text-decoration: underline; }
        .rplab-overlay .sekai-composer-tabs { font-size: 12px; }
        .rplab-overlay .sekai-right { gap: 16px; }
        .rplab-overlay .rplab-side, .rplab-overlay .sekai-card,
        .rplab-overlay .sekai-paper, .rplab-overlay .sekai-composer,
        .rplab-overlay .sekai-titlebar { border-color: var(--sekai-border); }
        .sekai-card-hr { background: var(--sekai-surface); }
        .sekai-drawer-tabs { display: flex; flex-wrap: wrap; gap: 6px; margin: 0 0 12px; padding-bottom: 10px; border-bottom: 1px solid var(--sekai-border); }
        .sekai-drawer-tabs button { appearance: none; border: 1px solid var(--sekai-border); background: var(--sekai-surface); color: var(--sekai-muted); border-radius: 8px; padding: 6px 9px; font-size: 11.5px; font-family: inherit; cursor: pointer; font-weight: 560; }
        .sekai-drawer-tabs button:hover { border-color: var(--sekai-accent); color: var(--sekai-accent); }
        .sekai-drawer-tabs button.active { background: var(--sekai-surface); border-color: var(--sekai-accent); color: var(--sekai-accent); }
        .sekai-group-intro { font-size: 11.5px; line-height: 1.75; color: var(--sekai-muted); background: var(--sekai-surface); border-left: 3px solid var(--sekai-accent); padding: 8px 10px; border-radius: 0 6px 6px 0; margin-bottom: 10px; }
        .sekai-group-stack { display: flex; flex-direction: column; gap: 10px; }
        .sekai-prologue { display: flex; flex-direction: column; gap: 6px; margin-top: 2px; }
        .sekai-prologue-title { font-size: 11.5px; font-weight: 640; color: var(--sekai-accent); letter-spacing: .02em; }
        .sekai-prologue-input { width: 100%; box-sizing: border-box; min-height: 92px; max-height: 220px; resize: vertical; border: 1px solid var(--sekai-border); border-radius: 8px; background: var(--sekai-surface); color: var(--sekai-text); font-family: inherit; font-size: 12.5px; line-height: 1.7; padding: 8px 10px; outline: none; }
        .sekai-prologue-input:focus { border-color: var(--sekai-accent); background: var(--sekai-surface); }
        .sekai-prologue-hint { font-size: 11px; color: var(--sekai-muted); line-height: 1.6; }
        .sekai-drawer[data-tab="story"] [data-sekai-group]:not([data-sekai-group~="story"]) { display: none !important; }
        .sekai-drawer[data-tab="scene"] [data-sekai-group]:not([data-sekai-group~="scene"]) { display: none !important; }
        .sekai-drawer[data-tab="memory"] [data-sekai-group]:not([data-sekai-group~="memory"]) { display: none !important; }
        .sekai-drawer[data-tab="diag"] [data-sekai-group]:not([data-sekai-group~="diag"]) { display: none !important; }
        ${controlsCss}
        dialog.rplab-overlay:not([open]), dialog.sekai-confirm:not([open]) { display: none; }
        dialog.rplab-overlay {
          box-sizing: border-box; border: 0; padding: 0; margin: 0; max-width: none; max-height: none;
          width: 100%; height: 100%; background: var(--sekai-bg); color: var(--sekai-text);
        }
        dialog.rplab-overlay.sekai-management-overlay {
          width: min(1180px, calc(100% - 40px)); height: min(860px, calc(100% - 52px));
          margin: auto; border: 1px solid var(--sekai-border); border-radius: 16px;
        }
        .sekai-management-overlay::backdrop { background: var(--dsw-alias-bg-mask-drop, rgb(0 0 0 / 38%)); }
        .rplab-overlay .rplab-manager-shell { padding: 0; }
        .rplab-manager-shell > .sekai-modal-head {
          flex: none; flex-wrap: nowrap; padding: 12px clamp(16px, 3vw, 32px);
          background: var(--sekai-surface); gap: 16px;
        }
        .rplab-manager-shell > .rplab-manager {
          padding: clamp(14px, 2.6vw, 32px) clamp(14px, 3vw, 32px);
          overscroll-behavior: contain; scrollbar-gutter: stable;
        }
        .rplab-manager-shell .rplab-close { flex: none; min-height: 36px; padding-inline: 15px; }
        .sekai-page-head.sekai-management-head {
          display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px 20px;
          align-items: center; margin: 0 0 22px;
        }
        .sekai-management-head > .sekai-back { grid-column: 1 / -1; justify-self: start; }
        .sekai-management-head .sekai-heading-copy { min-width: 0; }
        .sekai-page-head.sekai-management-head h2 { font-size: clamp(21px, 3vw, 30px); line-height: 1.3; }
        .sekai-panel .sekai-page-head.sekai-management-head h2 { font-size: clamp(26px, 4vw, 38px); }
        .sekai-heading-copy > p { margin: 5px 0 0; color: var(--sekai-muted); font-size: 13px; }
        .sekai-panel .sekai-management-head {
          padding-bottom: 22px; border-bottom: 1px solid var(--sekai-border);
        }
        .rplab-manager .sekai-story-list {
          grid-template-columns: repeat(auto-fit, minmax(min(100%, 300px), 1fr)); align-items: stretch;
        }
        .rplab-manager .sekai-story-list > p { grid-column: 1 / -1; }
        .rplab-manager .sekai-manager-story {
          display: flex; flex-direction: column; justify-content: space-between; gap: 20px;
          padding: clamp(16px, 2.2vw, 24px); border-radius: 12px;
          background: color-mix(in srgb, var(--sekai-accent) 3%, var(--sekai-surface));
        }
        .sekai-manager-story:only-child { width: min(100%, 640px); }
        :is(.sekai-panel, .sekai-management-overlay) .rplab-manager .rplab-btn.primary {
          background: var(--sekai-text); color: var(--sekai-surface); border-color: var(--sekai-text);
        }
        :is(.sekai-panel, .sekai-management-overlay) .rplab-manager .rplab-btn.primary:hover:not(:disabled) {
          background: color-mix(in srgb, var(--sekai-text) 86%, var(--sekai-surface)); color: var(--sekai-surface);
        }
        .rplab-manager .sekai-manager-story h3 { font-size: 19px; line-height: 1.42; margin: 7px 0 5px; }
        .sekai-story-tags { display: flex; flex-wrap: wrap; gap: 5px 8px; }
        .sekai-story-tags > span {
          border: 1px solid var(--sekai-border); border-radius: 999px; color: var(--sekai-muted);
          padding: 2px 9px; line-height: 1.5; font-size: 12px;
        }
        .sekai-story-tags > span:first-child {
          background: color-mix(in srgb, var(--sekai-accent) 10%, var(--sekai-surface)); color: var(--sekai-text);
        }
        .rplab-manager .sekai-story-meta { font-size: 13px; color: var(--sekai-muted); }
        .rplab-manager .sekai-story-empty {
          padding: 20px; border: 1px dashed var(--sekai-border); border-radius: 12px; margin: 0;
        }
        .rplab-manager .sekai-detail-grid {
          display: grid; grid-template-columns: minmax(152px, 205px) minmax(0, 1fr);
          gap: clamp(12px, 2.3vw, 26px); align-items: start;
        }
        .sekai-detail-grid > .sekai-drawer-tabs {
          display: grid; align-content: start; gap: 5px; padding: 8px; margin: 0;
          border: 1px solid var(--sekai-border); border-radius: 12px; background: var(--sekai-surface);
        }
        .sekai-detail-grid > .sekai-drawer-tabs button { text-align: start; border-color: transparent; }
        .sekai-detail-grid > .sekai-drawer-tabs button.active { border-color: var(--sekai-accent); }
        .sekai-detail-content { min-width: 0; display: grid; gap: 10px; }
        .sekai-detail-content > .rplab-side { overflow: visible; min-width: 0; }
        .rplab-manager .sekai-detail-content .rplab-editor { gap: 10px; padding: 14px; }
        .rplab-manager .sekai-editor-pair {
          display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 170px), 1fr)); gap: 10px;
        }
        .rplab-manager .sekai-editor-pair label { display: grid; gap: 5px; align-content: start; }
        .rplab-manager .sekai-editor-pair select { width: 100%; }
        .rplab-manager .sekai-create-form { grid-template-columns: repeat(2, minmax(0, 1fr)); }
        .rplab-manager .sekai-create-form > :is(.sekai-create-start, p, button) { grid-column: 1 / -1; }
        .sekai-create-form .sekai-create-basics { align-content: start; }
        .rplab-manager .sekai-create-form fieldset { padding: 12px 16px 16px; }
        .rplab-manager .sekai-create-form :is(input, select) { min-width: 0; width: 100%; }
        .rplab-manager .rplab-editor textarea { min-height: 96px; }
        @media (max-width: 890px) {
          .rplab-manager .sekai-detail-grid { grid-template-columns: minmax(0, 1fr); }
          .sekai-detail-grid > .sekai-drawer-tabs { grid-template-columns: repeat(auto-fit, minmax(min(100%, 112px), 1fr)); }
          .sekai-detail-grid > .sekai-drawer-tabs button { text-align: center; }
        }
        @media (max-width: 560px) {
          .sekai-page-head.sekai-management-head, .rplab-manager .sekai-create-form { grid-template-columns: minmax(0, 1fr); }
          .sekai-management-head > .rplab-btn { justify-self: start; }
          dialog.rplab-overlay.sekai-management-overlay { width: calc(100% - 20px); height: calc(100% - 28px); }
        }
        .sekai-modal-head, .sekai-page-head, .sekai-page-actions {
          display: flex; flex-wrap: wrap; align-items: center; gap: 8px;
        }
        .sekai-modal-head { justify-content: space-between; padding-bottom: 10px; border-bottom: 1px solid var(--sekai-border); }
        .sekai-page-head { margin-bottom: 12px; }
        .sekai-page-head h2 { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; font-size: 19px; margin: 0; }
        .sekai-story-list, .sekai-create-form { display: grid; gap: 12px; justify-items: stretch; }
        .sekai-manager-story, .sekai-create-form fieldset {
          box-sizing: border-box; min-width: 0; padding: 12px; border: 1px solid var(--sekai-border);
          border-radius: var(--sekai-radius); background: var(--sekai-surface); overflow-wrap: anywhere;
        }
        .sekai-manager-story h3, .sekai-manager-story p, .sekai-create-form p { margin: 0; }
        .sekai-manager-story h3 { font-size: 15px; }
        .sekai-create-form fieldset, .sekai-create-form label { display: grid; gap: 8px; }
        .sekai-create-form label, .rplab-manager .rplab-editor label { font-size: 13px; opacity: 1; }
        .sekai-create-form legend { font-weight: 600; }
        .sekai-create-form > button { justify-self: start; }
        .sekai-start-fields { display: grid; gap: 8px; grid-template-columns: repeat(auto-fit, minmax(min(100%, 10rem), 1fr)); }
        .rplab-overlay .rplab-manager .rplab-side { padding: 0; border: 0; background: transparent; }
        .rplab-manager .sekai-drawer { padding: 0; background: transparent; }
        .rplab-manager :is(.rplab-muted, .sekai-notes, .rplab-fact-meta) { color: var(--sekai-muted); opacity: 1; }
        .rplab-manager .rplab-fact-actions { flex-wrap: wrap; }
        .sekai-save-status { margin: 0 0 8px; font-size: 13px; }
        .sekai-save-status:empty { display: none; }
        .rplab-manager .rplab-card, .rplab-manager .sekai-detail { min-width: 0; overflow-wrap: anywhere; }
        .rplab-manager .rplab-card h3, .sekai-detail p, .sekai-detail pre { margin: 4px 0; }
        .sekai-detail > summary { cursor: pointer; padding: 4px 0; font-weight: 600; }
        .sekai-detail[open] > summary { margin-bottom: 6px; }
        .sekai-detail pre { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 15rem; overflow: auto; }
        .sekai-section { box-sizing: border-box; padding: 8px 10px; border: 1px solid var(--sekai-border);
          border-radius: var(--sekai-radius); background: var(--sekai-surface); }
        .sekai-section > label, .sekai-world-form > label, .sekai-detail > label { display: grid; gap: 4px; margin: 8px 0; }
        .sekai-section > button, .sekai-detail > button { margin-block: 4px; }
        .sekai-section :is(input, select, textarea) { min-width: 0; width: 100%; }
        .rplab-manager .rplab-facts-form > :is(input, textarea) { min-width: 0; width: 100%; }
        .sekai-saved-fields { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 4px 12px; margin: 4px 0; }
        .sekai-saved-fields dt { color: var(--sekai-muted); }
        .sekai-saved-fields dd { margin: 0; }
        .sekai-confirm { overflow: auto; overflow-wrap: anywhere; max-height: min(75vh, 560px); }
        .rplab-manager .rplab-facts { overscroll-behavior: contain; }
        .sekai-confirm { width: min(440px, calc(100% - 32px)); box-sizing: border-box;
          background: var(--sekai-surface); border: 1px solid var(--sekai-border); border-radius: var(--sekai-radius); padding: 16px; }
        .sekai-confirm::backdrop { background: var(--dsw-alias-bg-mask-drop, rgb(0 0 0 / 42%)); }
        .sekai-confirm h2 { font-size: 16px; margin: 0; }
        .sekai-confirm p { white-space: pre-wrap; }
        .sekai-confirm .sekai-page-actions { justify-content: flex-end; }
        .sekai-panel { box-sizing: border-box; height: 100%; overflow: auto;
          padding: clamp(12px, 3vw, 24px); background: var(--sekai-bg); }
        .sekai-panel > .rplab-manager { max-width: 1200px; overflow: visible; margin-inline: auto; padding: clamp(12px, 3.8vw, 48px) 0; }
        .sekai-panel .rplab-muted { color: var(--sekai-muted); opacity: 1; }
        .rplab-launcher h2 { margin: 0; font-size: 16px; }
        .rplab-launcher .rplab-btn { align-self: flex-start; }
        .rplab-launcher-card { flex: 1 1 240px; }
        .rplab-launcher { flex-flow: row wrap; }
        .rplab-launcher > :is(details, .sekai-owned-settings) { flex: 1 0 100%; }
        .sekai-owned-settings { border-top: 1px solid var(--sekai-border); padding-block: 12px; }
        ${brandPalette}
        .sekai-workbench-host { height: 100%; min-width: 0; min-height: 0; }
        .sekai-unified-panel {
          --sekai-wash: color-mix(in srgb, var(--sekai-brand) 9%, var(--sekai-surface));
          --sekai-line: color-mix(in srgb, var(--sekai-brand) 30%, var(--sekai-border));
          --sekai-quiet: color-mix(in srgb, var(--sekai-text) 4%, var(--sekai-surface));
          --sekai-input: color-mix(in srgb, var(--sekai-text) 3%, var(--sekai-bg));
          color-scheme: light;
          padding: clamp(14px, 2.6vw, 34px); scrollbar-gutter: stable;
        }
        :where([data-ds-dark-theme]) .sekai-unified-panel { color-scheme: dark; }
        .sekai-unified { width: min(100%, 1320px); margin-inline: auto; }
        .sekai-unified-head {
          display: flex; align-items: center; justify-content: space-between; gap: 10px;
          padding-bottom: 15px; border-bottom: 1px solid var(--sekai-border); margin-bottom: 16px;
        }
        .sekai-unified-head h2 { font-size: clamp(22px, 2.5vw, 32px); font-weight: 700; line-height: 1.24; margin: 0; }
        .sekai-unified-head p { color: var(--sekai-muted); font-size: 13px; margin: 4px 0 0; }
        .sekai-unified-panel :focus-visible { outline-color: var(--sekai-brand); }
        .sekai-unified .sekai-journey[hidden], .sekai-unified-grid[hidden], .sekai-journey input[hidden] { display: none; }
        .sekai-journey { display: grid; gap: 14px; animation: sekai-journey-in 190ms ease-out; }
        .sekai-journey-head { display: flex; align-items: start; gap: 12px 20px; flex-wrap: wrap; justify-content: space-between; }
        .sekai-journey-head > label { flex: 1 1 15rem; max-width: 30rem; }
        .sekai-journey label { display: grid; gap: 5px; min-width: 0; color: var(--sekai-text); font-size: 13px; }
        .sekai-journey :is(input:not([hidden]), select, textarea) {
          width: 100%; min-width: 0; border: 1px solid var(--sekai-border); border-radius: 8px;
          box-sizing: border-box; padding: 8px; background: var(--sekai-input, var(--sekai-surface)); color: var(--sekai-text);
          font: inherit;
        }
        .sekai-journey textarea { display: block; resize: vertical; line-height: 1.65; }
        .sekai-journey-editor textarea { min-height: clamp(118px, 18vh, 210px); padding: 11px 12px; }
        .sekai-journey-writing .sekai-journey-editor:first-child textarea { min-height: clamp(140px, 22vh, 245px); }
        .sekai-journey-head p, .sekai-journey-editor span, .sekai-journey-footer p, .sekai-journey-drop span {
          font-size: 12px; color: var(--sekai-muted); margin: 4px 0 0;
        }
        .sekai-journey-mode { display: inline-flex; background: var(--sekai-quiet); padding: 3px; border: 1px solid var(--sekai-border); border-radius: 9px; }
        .sekai-journey-mode button { border: 1px solid transparent; border-radius: 6px; padding: 6px 10px; color: var(--sekai-text); background: transparent;
          transition: background-color 120ms ease, border-color 120ms ease; }
        .sekai-journey-mode button[aria-pressed="true"] { color: var(--sekai-brand); background: var(--sekai-wash); border-color: var(--sekai-line); }
        .sekai-journey-columns { display: grid; grid-template-columns: minmax(0, 2fr) minmax(235px, 1fr); gap: 14px; align-items: start; }
        .sekai-journey-writing, .sekai-journey-sources { display: grid; gap: 10px; min-width: 0; }
        .sekai-journey-sources { padding: 13px; background: var(--sekai-surface); border: 1px solid var(--sekai-border); border-radius: 10px; }
        .sekai-journey-sources h3 { margin: 0; font-size: 15px; }
        .sekai-journey-mode-box p { color: var(--sekai-muted); margin: 4px 0 0; font-size: 12px; }
        .sekai-journey-chips { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 5px; }
        .sekai-journey-chips span { border-radius: 999px; padding: 2px 7px; color: var(--sekai-scene); background: var(--sekai-quiet); font-size: 12px; }
        .sekai-journey-chips span:is([data-kind="body"], [data-kind="time"]) { color: var(--sekai-memory); }
        .sekai-journey-files li[data-needs-role] { border-color: var(--sekai-brand); }
        .sekai-journey-group-details { min-width: 0; margin-top: 5px; font-size: 12px; }
        .sekai-journey-group-details summary { cursor: pointer; color: var(--sekai-muted); }
        .sekai-journey-file-controls { overflow-wrap: anywhere; margin-top: 8px; }
        .sekai-journey-file-controls select { flex: 1 1 8rem; }
        .sekai-journey-settings { border: 1px solid var(--sekai-border); border-radius: 8px; padding: 8px; }
        .sekai-journey-settings summary { font-size: 13px; font-weight: 620; cursor: pointer; }
        .sekai-journey-settings[open] > :not(summary) { margin-block-start: 8px; }
        .sekai-journey-drop { display: flex; align-items: center; flex-wrap: wrap; gap: 7px; padding: 8px; border: 1px dashed var(--sekai-border);
          border-radius: 8px; transition: background-color 120ms ease, border-color 120ms ease; }
        .sekai-journey-drop[data-dragging="true"] { background: var(--sekai-wash); border-color: var(--sekai-brand); }
        .sekai-journey-search, .sekai-journey-footer { display: flex; gap: 8px; align-items: center; min-width: 0; }
        .sekai-journey-files { list-style: none; display: grid; gap: 7px; margin: 0; padding: 0; }
        .sekai-journey-files li, .sekai-journey-diff { min-width: 0; overflow-wrap: anywhere; border: 1px solid var(--sekai-border);
          border-radius: 8px; padding: 8px; animation: sekai-journey-in 150ms ease-out; }
        .sekai-journey-files p, .sekai-journey-empty { margin: 3px 0; font-size: 12px; color: var(--sekai-muted); }
        .sekai-journey-diff pre { white-space: pre-wrap; }
        .sekai-journey-conflict { border-inline-start: 2px solid var(--sekai-brand); padding-inline-start: 6px; }
        .sekai-journey-footer { position: sticky; bottom: 0; z-index: 1; justify-content: space-between; flex-wrap: wrap;
          border-block-start: 1px solid var(--sekai-border); background: var(--sekai-bg); padding: 9px 0; }
        .sekai-journey-footer .rplab-btn.primary { background: var(--sekai-accent); color: var(--sekai-on-accent); font-weight: 620; }
        @keyframes sekai-journey-in { from { opacity: .82; } to { opacity: 1; } }
        @media (max-width: 1020px) { .sekai-journey-columns { grid-template-columns: minmax(0, 1fr); } }
        @media (prefers-reduced-motion: reduce) {
          .sekai-journey, .sekai-journey *, .sekai-journey *::before { animation: none !important; transition: none !important; }
        }
        .sekai-unified .rplab-error {
          color: var(--sekai-danger);
          border-color: color-mix(in srgb, var(--sekai-danger) 45%, var(--sekai-border));
          background: color-mix(in srgb, var(--sekai-danger) 6%, var(--sekai-surface));
        }
        .sekai-unified .rplab-dirty { color: var(--sekai-diagnostics); }
        .sekai-unified-grid { display: grid; grid-template-columns: minmax(175px, .28fr) minmax(0, 1fr); gap: clamp(12px, 2.2vw, 26px); align-items: start; }
        .sekai-unified-grid:not(:has(.sekai-story-nav)) { grid-template-columns: minmax(0, 1fr); }
        .sekai-story-nav {
          position: sticky; top: 0; min-width: 0; background: var(--sekai-surface);
          border: 1px solid var(--sekai-border); border-radius: 12px; padding: 7px;
        }
        .sekai-story-menu { display: grid; gap: 4px; list-style: none; margin: 0; padding: 0; }
        .sekai-story-choice {
          display: grid; gap: 3px; width: 100%; padding: 10px 11px; border: 1px solid transparent;
          border-inline-start-width: 3px; border-radius: 7px; background: transparent; color: var(--sekai-text);
          text-align: start; font: inherit; cursor: pointer; overflow-wrap: anywhere;
          transition: background-color 110ms ease, border-color 110ms ease;
        }
        .sekai-story-choice strong { font-size: 14px; font-weight: 620; }
        .sekai-story-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 6px; }
        .sekai-story-chip {
          --sekai-chip-ink: var(--sekai-muted);
          display: inline-flex; align-items: center; min-width: 0; padding: 1px 6px;
          border-radius: 999px; color: var(--sekai-chip-ink); background: var(--sekai-quiet);
          line-height: 1.55; font-size: 11.5px; font-weight: 530;
        }
        .sekai-story-chip[data-tone="formal"] { --sekai-chip-ink: var(--sekai-brand); }
        .sekai-story-chip[data-tone="pure"] { --sekai-chip-ink: var(--sekai-memory); }
        .sekai-story-chip[data-tone="bound"] { --sekai-chip-ink: var(--sekai-saved); }
        .sekai-story-chip[data-tone] { background: color-mix(in srgb, var(--sekai-chip-ink) 8%, var(--sekai-surface)); }
        .sekai-story-choice:hover:not(:disabled) { background: var(--sekai-quiet); border-color: var(--sekai-border); translate: 1px 0; }
        .sekai-story-choice[aria-current="true"] { background: var(--sekai-wash); border-color: var(--sekai-line); border-inline-start-color: var(--sekai-brand); }
        .sekai-story-picker { display: none; gap: 5px; font-size: 13px; }
        .sekai-story-picker select {
          box-sizing: border-box; min-width: 0; width: 100%; border: 1px solid var(--sekai-border);
          border-radius: 7px; background: var(--sekai-bg); color: var(--sekai-text); font: inherit; padding: 6px 8px;
        }
        .sekai-unified-detail { min-width: 0; overflow-wrap: anywhere; }
        .sekai-unified-detail > .rplab-dirty { margin: 6px 0 8px; font-size: 13px; }
        .sekai-unified-detail > .sekai-story-empty { border: 1px dashed var(--sekai-border); padding: 16px; border-radius: 10px; margin: 0; }
        .sekai-empty-stories { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; }
        .sekai-empty-book {
          display: grid; place-items: center; width: 44px; height: 44px; flex: none;
          border: 1px solid var(--sekai-line); border-radius: 10px;
          background: var(--sekai-wash); color: var(--sekai-brand);
        }
        .sekai-empty-stories > div { flex: 1 1 180px; }
        .sekai-empty-stories h3 { margin: 0; font-size: 16px; }
        .sekai-empty-stories p { margin: 3px 0 0; color: var(--sekai-muted); font-size: 13px; }
        .sekai-story-identity {
          display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
          padding: 13px 16px; margin-bottom: 10px; background: var(--sekai-surface);
          border: 1px solid var(--sekai-border); border-radius: 11px;
          box-shadow: inset 0 2px var(--sekai-line); animation: sekai-fade-in 110ms ease-out;
        }
        .sekai-story-identity h3 { margin: 0; font-size: clamp(18px, 2vw, 25px); line-height: 1.32; }
        .sekai-story-identity > div { min-width: 0; }
        .sekai-story-identity .sekai-story-meta { margin: 5px 0 0; }
        .sekai-unified .rplab-btn { min-height: 34px; transition: background-color 110ms ease, border-color 110ms ease; }
        .sekai-unified .sekai-resume.rplab-btn.primary {
          background: var(--sekai-text); color: var(--sekai-surface); border-color: var(--sekai-text);
        }
        .sekai-unified .sekai-resume.rplab-btn.primary:hover:not(:disabled) {
          background: color-mix(in srgb, var(--sekai-text) 88%, var(--sekai-brand)); color: var(--sekai-surface);
        }
        .sekai-unified .sekai-drawer { position: static; width: auto; border: 0; padding: 0; background: transparent; overflow: visible; }
        .sekai-unified .sekai-detail-grid { display: grid; gap: 9px; }
        .sekai-unified .sekai-drawer-tabs { display: flex; gap: 4px; padding: 5px; border-radius: 9px; }
        .sekai-unified :is([data-section], [data-tab]) { --sekai-section-ink: var(--sekai-brand); }
        .sekai-unified :is([data-section="scene"], [data-tab="scene"]) { --sekai-section-ink: var(--sekai-scene); }
        .sekai-unified :is([data-section="memory"], [data-tab="memory"]) { --sekai-section-ink: var(--sekai-memory); }
        .sekai-unified :is([data-section="diag"], [data-tab="diag"]) { --sekai-section-ink: var(--sekai-diagnostics); }
        .sekai-unified .sekai-drawer-tabs button {
          display: inline-flex; align-items: center; justify-content: center; gap: 5px;
          padding: 5px clamp(7px, 1vw, 14px); min-height: 34px; font-size: 13px;
          transition: border-color 110ms ease, background-color 110ms ease, color 110ms ease;
        }
        .sekai-unified .sekai-drawer-tabs button:hover:not(.active) { background: var(--sekai-quiet); color: var(--sekai-text); }
        .sekai-unified .sekai-drawer-tabs button.active {
          background: color-mix(in srgb, var(--sekai-section-ink) 8%, var(--sekai-surface));
          border-color: color-mix(in srgb, var(--sekai-section-ink) 47%, var(--sekai-border));
          color: var(--sekai-section-ink); font-weight: 650;
        }
        .sekai-section-glyph { flex: none; }
        .sekai-unified .rplab-side { gap: 9px; }
        .sekai-unified .rplab-card, .sekai-unified .sekai-section { padding: 10px 13px; background: var(--sekai-surface); }
        .sekai-unified .rplab-editor label, .sekai-unified .rplab-kv, .sekai-unified .rplab-muted { font-size: 13px; opacity: 1; }
        .sekai-unified .rplab-editor label { gap: 5px; align-items: start; }
        .sekai-unified .sekai-editor-pair label select { min-width: min(100%, 7rem); }
        .sekai-unified .rplab-editor textarea { min-height: 92px; }
        .sekai-unified .sekai-editor-pair { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 160px), 1fr)); gap: 10px; }
        .sekai-unified :is(input, textarea, select) { box-sizing: border-box; max-width: 100%; color: var(--sekai-text); font-size: 13px; }
        .sekai-unified :is(input, textarea, select):not(:disabled):not([readonly]) {
          border-color: color-mix(in srgb, var(--sekai-muted) 44%, var(--sekai-border));
          background: var(--sekai-input);
        }
        .sekai-unified .sekai-detail > summary {
          border-radius: 5px; transition: color 150ms ease, background-color 150ms ease;
        }
        .sekai-unified .sekai-detail > summary:hover { background: var(--sekai-quiet); }
        .sekai-unified .sekai-detail[open] > summary::marker { color: var(--sekai-section-ink); }
        .sekai-unified .sekai-detail pre { background: var(--sekai-quiet); border-radius: 5px; padding: 7px 9px; }
        .sekai-unified-head { flex-wrap: wrap; }
        .sekai-action-row { display: flex; align-items: center; flex-wrap: wrap; gap: 7px; }
        .sekai-unified-head > .sekai-action-row { justify-content: flex-end; }
        :is(.sekai-unified, .rplab-manager) .sekai-card-library { min-width: 0; margin: 0 0 12px; }
        .sekai-card-library[hidden] { display: none; }
        .sekai-archive-list { list-style: none; display: grid; gap: 6px; margin: 0; padding: 0; }
        .sekai-archive-list li { justify-content: space-between; overflow-wrap: anywhere; }
        .sekai-unified .rplab-btn.sekai-purge { color: var(--sekai-danger); }
        .sekai-card-library-grid { display: grid; grid-template-columns: minmax(0, 1.65fr) minmax(0, 1fr); gap: 14px; }
        .sekai-card-library :is(.sekai-card-import, .sekai-card-saved),
        .sekai-unified .sekai-initial { min-width: 0; margin: 0; padding: 0; border: 0; }
        .sekai-card-import, .sekai-unified .sekai-initial { display: grid; gap: 10px; }
        .sekai-card-library legend, .sekai-initial legend { padding: 0; margin-bottom: 7px; font-size: 13px; font-weight: 650; }
        .sekai-card-library .sekai-card-drop {
          display: flex; align-items: center; gap: 10px; flex-wrap: wrap; min-width: 0;
          padding: 10px; margin: 0; border: 1px dashed var(--sekai-border); border-radius: 8px;
          color: var(--sekai-text); background: color-mix(in srgb, var(--sekai-brand) 4%, var(--sekai-surface));
          transition: border-color 140ms ease, background-color 140ms ease;
        }
        .sekai-card-drop:is(:focus-within, [data-dragging="true"]) {
          border-color: var(--sekai-brand);
          background: color-mix(in srgb, var(--sekai-brand) 10%, var(--sekai-surface));
        }
        .sekai-card-drop input[hidden] { display: none; }
        .sekai-card-drop .sekai-file-picker { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; }
        .sekai-file-picker svg { flex: none; color: var(--sekai-brand); }
        .sekai-card-drop-copy { flex: 1 1 10em; min-width: 0; }
        .sekai-card-drop-copy p { margin: 0; overflow-wrap: anywhere; }
        .sekai-card-drop-copy p + p { margin-top: 2px; font-size: 12px; color: var(--sekai-muted); }
        .sekai-card-library :is(input:not([type="file"]), select, textarea) {
          padding: 6px 8px; border: 1px solid var(--sekai-border); border-radius: 6px;
          font: inherit; color: var(--sekai-text); background: var(--sekai-input, var(--sekai-surface));
        }
        @media (prefers-reduced-motion: reduce) { .sekai-card-drop { transition: none; } }
        .sekai-card-library label, .sekai-initial .sekai-field-grid label { display: grid; gap: 4px; min-width: 0; font-size: 13px; }
        .sekai-card-library :is(input, textarea, select), .sekai-initial .sekai-field-grid :is(input, select) {
          width: 100%; min-width: 0; box-sizing: border-box;
        }
        .sekai-card-library textarea { resize: vertical; }
        .sekai-card-saved h4 { margin: 0 0 6px; font-size: 13px; }
        .sekai-card-saved ul { display: grid; gap: 5px; list-style: none; margin: 0; padding: 0; }
        .sekai-card-saved li { display: flex; gap: 5px; flex-wrap: wrap; align-items: center; font-size: 12px; }
        .sekai-field-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 135px), 1fr)); gap: 8px; }
        .sekai-initial-fields { grid-template-columns: repeat(auto-fit, minmax(min(100%, 155px), 1fr)); }
        .sekai-unified .sekai-initial-roster { padding: 0; margin: 0; border: 0; min-width: 0; }
        .sekai-role-options { display: flex; align-items: start; flex-wrap: wrap; gap: 6px; }
        .sekai-unified .rplab-editor .sekai-role-options > label {
          display: inline-flex; align-items: center; gap: 5px; min-width: 0;
          background: var(--sekai-quiet); border: 1px solid var(--sekai-border); border-radius: 6px; padding: 4px 7px;
        }
        .sekai-role-options input[type="checkbox"] { width: 14px; height: 14px; margin: 0; accent-color: var(--sekai-brand); }
        .sekai-initial-footer { justify-content: space-between; border-bottom: 1px solid var(--sekai-border); padding-bottom: 10px; }
        .sekai-initial-footer p { margin: 0; }
        .sekai-unified .sekai-story-actions { margin: 8px 0 10px; }
        .sekai-save-status:empty { margin: 0; }
        @media (max-width: 960px) {
          .sekai-card-library-grid { grid-template-columns: minmax(0, 1fr); }
        }
        .sekai-unified .sekai-save-status[data-saved="true"] { color: var(--sekai-saved); }
        .sekai-unified .sekai-save-status[data-saved="true"]:not(:empty)::before {
          content: ""; display: inline-block; margin-inline-end: 6px; width: 5px; height: 5px;
          border-radius: 50%; background: currentColor; vertical-align: .15em;
        }
        @keyframes sekai-fade-in { from { opacity: .86; } to { opacity: 1; } }
        @media (max-width: 960px) {
          .sekai-unified-grid { grid-template-columns: minmax(0, 1fr); }
          .sekai-story-nav { position: static; padding: 8px 10px; }
          .sekai-story-picker { display: grid; }
          .sekai-story-menu { display: none; }
        }
        @media (prefers-reduced-motion: reduce) {
          .sekai-unified :is(button, summary, .sekai-story-identity) { animation: none !important; transition: none !important; }
        }
        .rplab-launcher p { opacity: 1; color: var(--sekai-muted); }
        .rplab-launcher summary { cursor: pointer; }
      `)
    }

    // ── M10-1.5 · 按归属解析的可替换视觉素材 ───────────────────────────────
    // 冻结接口没有图片归属字段，因此用前端本地映射，不新增后端能力。
    // 默认映射为空 = 默认无图；任何故事 / 角色 / 地点都不会被自动套上演示图。
    //
    // window.__SEKAI_UI_ASSETS__ 形状（键为明确归属，值为可替换 URL）：
    //   { cover:    { [storyId]:        url },
    //     portrait: { [viewpointCardId]: url },
    //     scene:    { [storyId]:        url } }
    // 旧版扁平字符串（{cover:'x.webp'}）不再被接受，避免重新变成全局演示图。
    // 资源加载失败时由 onError 降级为无图布局，正文与推演不受影响。
    const UI_ASSETS = (typeof window !== 'undefined' && window.__SEKAI_UI_ASSETS__) || {}
    function assetFor(kind, ownerKey) {
      const table = UI_ASSETS[kind]
      if (!table || typeof table !== 'object' || !ownerKey) return ''
      const src = table[ownerKey]
      return typeof src === 'string' && src.trim() !== '' ? src : ''
    }
    function SekaiImage(props) {
      // 只记住「加载失败的那一个 src」：切换故事 / 视角后 src 变化会自动重试，
      // 不会把上一个故事的失败状态带到下一个故事。
      const [failedSrc, setFailedSrc] = useState('')
      const src = props.src
      if (!src || failedSrc === src) return props.fallback || null
      return h('img', {
        className: props.className,
        src,
        alt: typeof props.alt === 'string' ? props.alt : '',
        onError: () => setFailedSrc(src),
      })
    }

    // ── 全屏 overlay 开关（模块级；设置页启动器、输入栏入口与 overlay 共用） ──
    let overlayOpen = false
    let overlayTarget = null
    const overlayListeners = new Set()
    function setOverlayOpen(open, target = null) {
      if (overlayOpen === open) return
      overlayTarget = open ? target : null
      overlayOpen = open
      for (const listener of overlayListeners) listener()
    }
    function subscribeOverlay(listener) {
      overlayListeners.add(listener)
      return () => overlayListeners.delete(listener)
    }
    function useOverlayOpen() {
      return React.useSyncExternalStore(subscribeOverlay, () => overlayOpen, () => false)
    }

    // Keep editors mounted while the host switches main panels.
    let panelHost = null
    let panelTarget = null
    const panelListeners = new Set()
    const subscribePanel = listener => {
      panelListeners.add(listener)
      return () => panelListeners.delete(listener)
    }
    function notifyPanel() {
      for (const listener of panelListeners) listener()
    }
    function showWorkbench(target = {}) {
      panelTarget = target
      layoutFace.selectPanel(WORKBENCH_PANEL)
      notifyPanel()
    }

    const journeyKinds = [['character', '角色卡'], ['body', '身体卡'], ['supplement', '角色补充'],
      ['world', '城市／世界设定'], ['time', '时间／年代设定']]
    const journeyFormats = /\.(txt|md|markdown|json)$/iu
    const emptyJourneySettings = { city: '', worldText: '', timeText: '', date: '', clock: '', worldSource: '', timeSource: '' }
    const beta2Motion = `
      .sekai-journey .rplab-btn, .sekai-journey-mode button, .sekai-image-item, .sekai-journey-settings, .sekai-rule-alert { transition: background-color 160ms ease, border-color 160ms ease, color 160ms ease, opacity 160ms ease, transform 160ms ease; }
      .sekai-journey .rplab-btn:hover:not(:disabled), .sekai-journey-mode button:hover:not(:disabled) { transform: translateY(-1px); }
      .sekai-journey .rplab-btn:active:not(:disabled), .sekai-journey-mode button:active:not(:disabled) { transform: translateY(0); }
      .sekai-journey-mode button[aria-pressed="true"] { border-color: var(--sekai-accent); }
      .sekai-image-item { display: grid; grid-template-columns: 64px minmax(0, 1fr) auto; gap: 8px; align-items: center; padding: 6px; border: 1px solid var(--sekai-border); border-radius: 8px; }
      .sekai-image-item img { width: 64px; height: 48px; object-fit: cover; border-radius: 5px; }
      .sekai-image-tools { display: grid; gap: 6px; padding: 7px 0; }
      .sekai-image-tools[data-dragging="true"] { outline: 1px dashed var(--sekai-accent); outline-offset: 4px; }
      .sekai-rule-alert { padding: 12px; border: 1px solid var(--sekai-danger); border-radius: 8px; }
      .sekai-journey textarea::placeholder, .sekai-journey input::placeholder { color: var(--sekai-muted); opacity: .82; }
      @media (prefers-reduced-motion: reduce) { .sekai-journey .rplab-btn, .sekai-journey-mode button, .sekai-image-item, .sekai-journey-settings, .sekai-rule-alert { transition: none; transform: none !important; } }
    `
    const journeyStem = name => name.normalize('NFKC').toLowerCase().replace(/\.[^.]+$/u, '')
    const roleStem = name => journeyStem(name).replace(/[\s_-]*(角色卡|身体卡|角色补充|character[ _-]*card|body[ _-]*card)$/iu, '')
    const journeyKind = name => {
      if (/(时间|日历|年代|历法|calendar|timeline)/iu.test(name)) return 'time'
      if (/(世界卡|世界观|城市|地理|地点设定|world)/iu.test(name)) return 'world'
      if (/(身体卡|body.card)/iu.test(name)) return 'body'
      if (/(补充|supplement)/iu.test(name)) return 'supplement'
      return 'character'
    }
    const pathOfJourneyFile = file => {
      try { return window.__DSH_HOST_PATHS__?.pathFor(file) || file.webkitRelativePath || file.name }
      catch { return file.webkitRelativePath || file.name }
    }
    const journeyPathKey = path => path.trim().normalize('NFKC').replaceAll('\\', '/').toLowerCase()

    async function readJourneyFile(file) {
      if (!journeyFormats.test(file.name)) throw new Error('格式不支持：' + file.name + '（可用 TXT、Markdown、JSON）')
      if (file.size > 400_000) throw new Error('文件超过 400 KB：' + file.name)
      let bytes, text
      try {
        bytes = await file.arrayBuffer()
        text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
      } catch {
        throw new Error('无法读取「' + file.name + '」。请检查读权限、UTF-8 编码，或重新选中文件。')
      }
      if (!text.trim() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\uFFFD]/u.test(text)) throw new Error('正文为空或含非文本字符：' + file.name)
      let json = null
      if (/\.json$/iu.test(file.name)) {
        try {
          json = JSON.parse(text.replace(/^\uFEFF/u, ''))
          if (!json || typeof json !== 'object' || Array.isArray(json) || Object.keys(json).length === 0) throw Error()
        } catch { throw new Error('JSON 格式无效：' + file.name) }
      }
      const digest = await crypto.subtle.digest('SHA-256', bytes)
      const sha256 = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('')
      return { name: file.name, source: pathOfJourneyFile(file), text, sha256, kind: journeyKind(file.name), role: '', size: bytes.byteLength, json }
    }

    function JourneyForm({ visible, blocked, onStart }) {
      const [mode, setMode] = useState('formal')
      const [title, setTitle] = useState('')
      const [sections, setSections] = useState({ background: '', opening: '', materialDirectives: '', placeTime: '', specialWorld: '' })
      const [rawPrompt, setRawPrompt] = useState('')
      const [viewpoint, setViewpoint] = useState('')
      const [files, setFiles] = useState([])
      const [images, setImages] = useState([])
      const [library, setLibrary] = useState({ roots: [], documents: 0 })
      const [rootPath, setRootPath] = useState('')
      const [query, setQuery] = useState('')
      const [matches, setMatches] = useState([])
      const [rules, setRules] = useState(null)
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      const [busy, setBusy] = useState('')
      const [dragging, setDragging] = useState('')
      const filePicker = useRef(null)
      const imagePicker = useRef(null)
      const imageSection = useRef('rawPrompt')
      const requestId = useRef(null)
      const cards = files.filter(file => file.kind === 'character')
      const roleLabel = file => file.name.replace(/\.(txt|md|markdown|json)$/iu, '').replace(/_/gu, ' ')
      const refreshRules = async () => setRules((await api('/rules/readiness')).readiness)
      const refreshLibrary = async () => setLibrary((await api('/material-library')).library)
      useEffect(() => { if (visible) { void refreshRules().catch(failure => setError(failure.message)); void refreshLibrary().catch(() => {}) } }, [visible])
      const patch = (key, value) => setSections(before => ({ ...before, [key]: value }))
      const readImage = async (file, section = imageSection.current) => {
        if (!/^image\/(png|jpeg|webp|gif)$/iu.test(file.type)) throw new Error('图片仅支持 PNG、JPEG、WebP 或 GIF：' + file.name)
        if (file.size > 10 * 1024 * 1024) throw new Error('单张图片不能超过 10 MB。')
        const data = await new Promise((resolve, reject) => {
          const reader = new FileReader(); reader.onload = () => resolve(String(reader.result).split(',')[1] || ''); reader.onerror = reject; reader.readAsDataURL(file)
        })
        return { key: crypto.randomUUID(), name: file.name, mediaType: file.type, data, note: '', section, preview: URL.createObjectURL(file) }
      }
      const addImages = async (input, section = imageSection.current) => {
        setBusy('images'); setError('')
        try { const added = await Promise.all(Array.from(input || []).map(file => readImage(file, section))); setImages(before => [...before, ...added]) }
        catch (failure) { setError(failure.message) } finally { setBusy('') }
      }
      const patchImage = (key, value) => setImages(before => before.map(image => image.key === key ? { ...image, ...value } : image))
      const removeImage = key => setImages(before => {
        const image = before.find(item => item.key === key); if (image?.preview) URL.revokeObjectURL(image.preview)
        return before.filter(item => item.key !== key)
      })
      const moveImage = (key, delta) => setImages(before => {
        const index = before.findIndex(item => item.key === key); const next = index + delta
        if (index < 0 || next < 0 || next >= before.length) return before
        const copy = [...before]; const [item] = copy.splice(index, 1); copy.splice(next, 0, item); return copy
      })
      const imageControls = section => h('div', { className: 'sekai-image-tools', onDragOver: event => { event.preventDefault(); setDragging(section) }, onDragLeave: () => setDragging(''), onDrop: event => { event.preventDefault(); setDragging(''); void addImages(event.dataTransfer.files, section) }, onPaste: event => { const chosen = Array.from(event.clipboardData.files).filter(file => file.type.startsWith('image/')); if (chosen.length) { event.preventDefault(); void addImages(chosen, section) } }, 'data-dragging': dragging === section || undefined },
        h('button', { type: 'button', className: 'rplab-btn tiny', onClick: () => { imageSection.current = section; imagePicker.current?.click() }, disabled: Boolean(busy) }, busy === 'images' ? '读取图片…' : '添加图片'),
        h('span', { className: 'rplab-muted' }, '可粘贴、拖拽或选择多图'),
        images.filter(image => image.section === section).map((image, index) => h('div', { key: image.key, className: 'sekai-image-item' },
          h('img', { src: image.preview, alt: image.note || image.name }),
          h('input', { value: image.note, placeholder: '图片说明（可选，不作为自动事实）', onChange: event => patchImage(image.key, { note: event.target.value }) }),
          h('div', { className: 'sekai-action-row' },
            h('button', { type: 'button', className: 'rplab-btn tiny', onClick: () => moveImage(image.key, -1), disabled: index === 0 }, '上移'),
            h('button', { type: 'button', className: 'rplab-btn tiny', onClick: () => moveImage(image.key, 1) }, '下移'),
            h('button', { type: 'button', className: 'rplab-btn tiny', onClick: () => removeImage(image.key) }, '移除')))))
      const textArea = (key, label, hint, placeholder) => h('label', { className: 'sekai-journey-editor' },
        h('strong', null, label), h('span', null, hint),
        h('textarea', { value: sections[key], maxLength: 24000, placeholder, onChange: event => patch(key, event.target.value) }),
        ['background', 'opening', 'specialWorld', 'placeTime', 'materialDirectives'].includes(key) && imageControls(key))
      const authorize = async () => {
        setBusy('authorize'); setError('')
        try {
          if (!rootPath.trim()) throw new Error('请输入你已明确授权读取的资料目录绝对路径。')
          await api('/material-library/roots', jsonWrite('POST', { path: rootPath.trim(), confirm: true }))
          await refreshLibrary(); setNotice('资料目录已保存授权并完成索引。')
        } catch (failure) { setError(failure.message) } finally { setBusy('') }
      }
      const search = async () => {
        setBusy('search'); setError('')
        try { setMatches((await api('/material-library/search?q=' + encodeURIComponent(query))).documents); if (!query.trim()) setError('请输入人物、地点、原作或资料名称。') }
        catch (failure) { setError(failure.message) } finally { setBusy('') }
      }
      const adopt = async doc => {
        setBusy('read'); setError('')
        try {
          const result = await api('/material-library/documents/' + encodeURIComponent(doc.id))
          const file = { name: doc.name, source: doc.relativePath, kind: doc.kind, text: result.text, normalizedText: result.text, sha256: doc.sha256, role: '' }
          if (file.kind === 'body' || file.kind === 'supplement') {
            const candidate = files.find(other => other.kind === 'character' && roleStem(other.name) === roleStem(file.name))
            if (candidate) file.role = candidate.sha256
          }
          setFiles(before => before.some(item => item.sha256 === file.sha256) ? before : [...before, file])
          setMatches([])
        } catch (failure) { setError(failure.message) } finally { setBusy('') }
      }
      const deploy = async () => {
        setBusy('rules'); setError('')
        try { await api('/rules/deploy-default', jsonWrite('POST', { confirm: true })); await refreshRules(); setNotice('公共规则已通过完整性校验并重载。') }
        catch (failure) { setError(failure.message); await refreshRules().catch(() => {}) } finally { setBusy('') }
      }
      const submit = async event => {
        event.preventDefault(); if (blocked || busy) return
        setBusy('launch'); setError(''); setNotice('')
        try {
          if (!rules?.valid) throw new Error('请先完成公共规则部署与完整性检查。')
          if (!Object.values(sections).some(text => text.trim()) && !rawPrompt.trim() && !images.length) throw new Error('请填写分区内容、综合 Prompt，或添加图片。')
          requestId.current ??= crypto.randomUUID()
          const city = sections.placeTime.split(/[\n，,]/u).map(text => text.trim()).find(Boolean) || ''
          const payload = { requestId: requestId.current, title, mode, prologue: sections.background,
            opening: { continuation: sections.opening, rawPrompt, sections, files, viewpoint: mode === 'formal' ? viewpoint : '', settings: { ...emptyJourneySettings, city, worldText: sections.specialWorld } },
            attachments: images.map(image => ({ type: 'image', mediaType: image.mediaType, data: image.data, name: image.name, note: image.note, section: image.section })) }
          payload.opening.attachments = payload.attachments
          await onStart(payload); requestId.current = null
          setTitle(''); setSections({ background: '', opening: '', materialDirectives: '', placeTime: '', specialWorld: '' }); setRawPrompt(''); setFiles([]); setImages([]); setViewpoint('')
        } catch (failure) { setError(explainError(failure.message || failure)) } finally { setBusy('') }
      }
      return h('form', { className: 'sekai-journey', hidden: !visible, onSubmit: submit, 'aria-busy': Boolean(busy) },
        h('header', { className: 'sekai-journey-head' }, h('label', null, '故事名称（可选）', h('input', { value: title, maxLength: 120, placeholder: '例如：重逢之后的日常', onChange: event => setTitle(event.target.value) }))),
        rules?.valid && rules.extraFiles?.length > 0 && h('p', { className: 'rplab-muted', role: 'status' }, '规则目录含未纳入公共规则包的额外文件；现有内容未改动：' + rules.extraFiles.join('、')),
        rules && !rules.valid && h('section', { className: 'sekai-rule-alert', role: 'alert' },
          h('strong', null, '开始之前需要完成规则检查'),
          h('p', null, `规则目录：${rules.state}；${rules.issue?.file || ''} ${rules.issue?.problem || ''}`),
          rules.canDeploy ? h('button', { type: 'button', className: 'rplab-btn primary', disabled: busy === 'rules', onClick: deploy }, busy === 'rules' ? '正在校验并部署…' : '确认部署公共规则') : h('p', null, '规则目录已有内容或不可写，未覆盖。请先备份并核对规则。')),
        h('div', { className: 'sekai-journey-mode-box' }, h('div', { className: 'sekai-journey-mode', 'aria-label': '推演模式' },
          ...[['formal', '正式推演'], ['pure', '纯粹推演']].map(([id, label]) => h('button', { key: id, type: 'button', 'aria-pressed': mode === id, onClick: () => setMode(id) }, label))),
          h('p', null, mode === 'formal' ? '作者可参与互动，可选同一人物作为作者角色与主视角。' : '第三人称多人物叙事，不绑定作者角色或固定主视角。')),
        h('div', { className: 'sekai-journey-columns' },
          h('section', { className: 'sekai-journey-writing', 'aria-label': '剧情与世界' },
            textArea('background', '背景历史', '已经发生的关系、经历与原作前提。', mode === 'formal' ? '例如：我们曾在战争中分别，如今重新回到高中时期。' : '例如：两位角色在事件结束后再次相遇。'),
            textArea('opening', '开场', '当前场景、开局事件或作者已经到达的位置。', mode === 'formal' ? '例如：夜里，我住在丽奈家的客房。' : '例如：雨后的音乐教室，丽奈独自整理乐谱。'),
            h('label', { className: 'sekai-journey-editor' }, h('strong', null, '城市、时间和原作时间点'), h('span', null, '可写地点、日期、年代和原作进度。'), h('textarea', { value: sections.placeTime, placeholder: '例如：京都，高中二年级的春天，遵循 TV 动画原作到合宿之前。', onChange: event => patch('placeTime', event.target.value) }), imageControls('placeTime')),
            textArea('specialWorld', '特殊世界补充', '架空世界、社会共识、原作遵循或明确偏离。', '例如：本故事严格遵循 TV 动画原作；转生为作者明确改变的设定。')),
          h('section', { className: 'sekai-journey-sources', 'aria-label': '外部资料与作者身份' },
            h('label', { className: 'sekai-journey-editor' }, h('strong', null, '外置资料及读取要求'), h('span', null, '初始读取与后续按需读取都可以写明。'), h('textarea', { value: sections.materialDirectives, placeholder: '例如：读取初始出场人物的角色卡和身体卡，后续出场人物按需读取。', onChange: event => patch('materialDirectives', event.target.value) }), imageControls('materialDirectives')),
            h('details', { className: 'sekai-journey-settings', open: true }, h('summary', null, '授权资料库与初始引用（可选）'),
              h('div', { className: 'sekai-journey-search' }, h('input', { value: rootPath, placeholder: '明确授权的资料目录绝对路径', onChange: event => setRootPath(event.target.value) }), h('button', { type: 'button', className: 'rplab-btn', onClick: authorize, disabled: busy === 'authorize' }, '授权并索引')),
              library.roots.length > 0 && h('p', { className: 'rplab-muted' }, `已保存 ${library.roots.filter(root => root.enabled).length} 个授权目录，索引 ${library.documents} 份资料。`),
              h('div', { className: 'sekai-journey-search' }, h('input', { value: query, placeholder: '人物、地点、原作或资料名称', onChange: event => setQuery(event.target.value) }), h('button', { type: 'button', className: 'rplab-btn', onClick: search, disabled: busy === 'search' }, '查找')),
              matches.map(doc => h('button', { key: doc.id, type: 'button', className: 'rplab-btn', onClick: () => void adopt(doc) }, `${doc.relativePath} · ${doc.kind}`)),
              files.map(file => h('div', { key: file.sha256, className: 'sekai-journey-file-controls' }, h('strong', null, file.name), h('p', null, file.source), h('button', { type: 'button', className: 'rplab-btn tiny', onClick: () => setFiles(before => before.filter(item => item.sha256 !== file.sha256)) }, '解除引用'))),
              h('button', { type: 'button', className: 'rplab-btn', onClick: () => filePicker.current?.click() }, '手动添加资料文件')),
            mode === 'formal' && cards.length > 0 && h('label', null, '作者角色 / 主视角（可选，同一人物）', h('select', { value: viewpoint, onChange: event => setViewpoint(event.target.value) }, h('option', { value: '' }, '不明确指定'), cards.map(card => h('option', { key: card.sha256, value: card.sha256 }, roleLabel(card))))),
            h('p', { className: 'rplab-muted' }, '资料是参考来源，不会自动登记为剧情事实。未读取的人物仍可后续按需加载。'))),
        h('label', { className: 'sekai-journey-editor sekai-raw-prompt' }, h('strong', null, '综合 Prompt'), h('span', null, '可直接粘贴过去在 DSH 普通对话中使用的完整开局内容。与分区可以只用其一，也可以并用。'), h('textarea', { value: rawPrompt, maxLength: 24000, placeholder: '在这里粘贴完整开局 Prompt；原文会保留，不强制摘要或拆分。', onChange: event => setRawPrompt(event.target.value) }), imageControls('rawPrompt')),
        h('input', { hidden: true, type: 'file', accept: '.txt,.md,.markdown,.json', multiple: true, ref: filePicker, onChange: async event => { const chosen = Array.from(event.target.files); event.target.value = ''; for (const file of chosen) { const item = await readJourneyFile(file); setFiles(before => [...before, item]) } } }),
        h('input', { hidden: true, type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif', multiple: true, ref: imagePicker, onChange: event => { void addImages(event.target.files); event.target.value = '' } }),
        error && h('p', { className: 'rplab-error', role: 'alert' }, error), notice && h('p', { role: 'status' }, notice),
        h('footer', { className: 'sekai-journey-footer' }, h('p', null, '分区与综合 Prompt 均可单独使用；作者原文和图片说明不会自动提升为事实。'), h('button', { type: 'submit', className: 'rplab-btn primary', disabled: blocked || Boolean(busy) || !rules?.valid }, busy === 'launch' ? '正在准备并发送…' : '开始旅程')))
    }

    function InitialCasting({ story, cards, blocked, onSave, onDirty, modeControl, status }) {
      const [title, setTitle] = useState(story.title)
      const [ids, setIds] = useState(story.cardIds ?? [])
      const [viewpoint, setViewpoint] = useState(story.viewpointCardId ?? '')
      const changed = title !== story.title || viewpoint !== (story.viewpointCardId ?? '') ||
        JSON.stringify(ids) !== JSON.stringify(story.cardIds ?? [])
      useEffect(() => { onDirty(changed); return () => onDirty(false) }, [changed, onDirty])

      const toggleCard = (id, checked) => {
        const next = checked ? [...ids, id] : ids.filter(item => item !== id)
        setIds(next)
        if (!next.includes(viewpoint)) setViewpoint(next[0] ?? '')
      }
      return h('fieldset', { className: 'sekai-initial', disabled: blocked },
        h('legend', null, '名称与初始角色'),
        h('div', { className: 'sekai-field-grid sekai-initial-fields' },
          h('label', null, '故事名称', h('input', { value: title, maxLength: 120, onChange: e => setTitle(e.target.value) })),
          modeControl,
          h('label', null, '主视角', h('select', { value: viewpoint, onChange: e => setViewpoint(e.target.value) },
            h('option', { value: '' }, '请选择'),
            cards.filter(card => ids.includes(card.id)).map(card => h('option', { key: card.id, value: card.id }, card.name))))),
        h('fieldset', { className: 'sekai-initial-roster' },
          h('legend', null, '初始角色'),
          h('div', { className: 'sekai-role-options' }, cards.map(card => h('label', { key: card.id },
            h('input', { type: 'checkbox', checked: ids.includes(card.id), onChange: e => toggleCard(card.id, e.target.checked) }),
            h('span', null, card.name))))),
        h('div', { className: 'sekai-action-row sekai-initial-footer' },
          h('p', { className: 'rplab-muted' }, status),
          h('button', { type: 'button', className: 'rplab-btn', disabled: blocked || !changed || !title.trim() || !viewpoint,
            onClick: () => onSave({ title, cardIds: ids, viewpointCardId: viewpoint }) }, '保存名称与初始角色')))
    }

    function MaterialAdoptionPanel({ storyId, sessionId, disabled, confirmAction, onChanged, onError }) {
      const [query, setQuery] = useState('')
      const [matches, setMatches] = useState([])
      const [busy, setBusy] = useState(false)
      const search = async () => {
        setBusy(true); onError(null)
        try { setMatches((await api('/material-library/search?q=' + encodeURIComponent(query) + '&kind=character')).documents) }
        catch (failure) { onError(failure.message) } finally { setBusy(false) }
      }
      const adopt = async doc => {
        if (!await confirmAction('将「' + doc.name + '」加入当前故事？', '只采纳这份资料及其 SHA-256 版本作为核心角色资料；不代表人物已出场，也不把外部资料写成作者确认事实。', '确认加入人物')) return
        setBusy(true); onError(null)
        try {
          await api('/stories/' + encodeURIComponent(storyId) + '/material-characters', jsonWrite('POST', { documentId: doc.id, sessionId, confirm: true }))
          setMatches([]); await onChanged()
        } catch (failure) { onError(failure.message) } finally { setBusy(false) }
      }
      return h('section', { className: 'rplab-card', 'data-sekai-group': 'story' },
        h('h3', null, '运行中加入人物'),
        h('p', { className: 'rplab-muted' }, '从已授权资料库选择角色。读取不等于出场；确认后持续进入核心卡、Standing 与认知装配。'),
        h('div', { className: 'sekai-journey-search' }, h('input', { value: query, placeholder: '输入新人物或角色卡名称', onChange: event => setQuery(event.target.value) }), h('button', { type: 'button', className: 'rplab-btn', disabled: disabled || busy, onClick: search }, '查找角色')),
        matches.map(doc => h('div', { key: doc.id, className: 'sekai-action-row' }, h('span', null, doc.name), h('button', { type: 'button', className: 'rplab-btn', disabled: disabled || busy, onClick: () => adopt(doc) }, '确认加入'))))
    }

    function OfficialForkPanel({ sessionId, disabled, onError, onNotice }) {
      const [candidate, setCandidate] = useState(null)
      const [checkNotice, setCheckNotice] = useState('')
      const [busy, setBusy] = useState(false)
      const [localNotice, setLocalNotice] = useState('')
      const [localError, setLocalError] = useState('')
      onError = message => { setLocalError(message ?? ''); if (message) console.error('[SEKAI]', message) }
      onNotice = message => { setLocalNotice(message ?? '') }
      const adopt = async () => {
        if (!candidate || busy || disabled) return
        setBusy(true); onError(null)
        try {
          const result = await api('/native-fork/adopt-official', jsonWrite('POST', candidate))
          if (result.status === 'confirmation-required') {
            const missing = (result.missing || []).join('、')
            const stateText = window.prompt('缺少历史证据：' + missing + '。\n不能自动使用父故事最新 State。请粘贴你已核对的历史 State 原文；取消则不恢复。')
            if (stateText === null || !stateText.trim()) throw new Error('未提供已确认的历史 State，未创建分支。')
            const sceneText = window.prompt('请粘贴已核对的历史 Scene JSON（含时间、地点、光、声和在场名单）。')
            if (sceneText === null) throw new Error('未提供已确认的历史 Scene，未创建分支。')
            let scene
            try { scene = JSON.parse(sceneText) } catch { throw new Error('历史 Scene 不是有效 JSON，未创建分支。') }
            if (!window.confirm('分别确认以上 State 与 Scene 来自真实历史切点？确认后才恢复。')) return
            const restored = await api('/native-fork/adopt-official', jsonWrite('POST', { ...candidate, confirmMissing: true, confirmedStateText: true, sceneConfirmed: true, stateText, scene }))
            if (restored.status !== 'restored') throw new Error('分支恢复未完成。')
          } else if (result.status !== 'restored') throw new Error('分支恢复未完成。')
          setCandidate(null); onNotice('官方分支已恢复并绑定。请回到原生会话继续推演。')
        } catch (failure) { onError(failure.message) }
        finally { setBusy(false) }
      }
      if (!sessionId) return null
      return h('section', { className: 'rplab-card' },
        h('h3', null, '官方历史分支'),
        localError && h('p', { className: 'rplab-error', role: 'alert' }, localError),
        localNotice && h('p', { role: 'status' }, localNotice),
        checkNotice && h('p', { role: 'status' }, checkNotice),
        candidate
          ? h(React.Fragment, null, h('p', { className: 'rplab-muted' }, '已核验父故事 ' + candidate.parentStoryId + '，切点 seq=' + candidate.atSeq + '。恢复后才允许发送。'),
            h('button', { type: 'button', className: 'rplab-btn', disabled: disabled || busy, onClick: adopt }, busy ? '正在恢复…' : '认领并恢复此分支'))
          : h('button', { type: 'button', className: 'rplab-btn', disabled: disabled || busy, onClick: async () => {
            setBusy(true); onError(null); setCheckNotice('')
            try {
              const result = await api('/native-fork/discover?childSessionId=' + encodeURIComponent(sessionId))
              const reasonText = {
                'already-bound': '当前会话已绑定 SEKAI 故事，不需要再次认领。',
                'not-seeded': '当前会话不是从官方消息分支创建的子会话（没有可继承的历史），不能按官方分支认领。',
                'missing-history': '宿主没有提供可核验的继承历史长度，无法确认切点。',
                'marker-missing': '缺少官方分支继承标记（session/end-seed），历史证据不足。',
                'ambiguous-parent': '有多个父会话的历史前缀与该会话一致，需要人工确认父故事。',
                'prefix-mismatch': '继承历史与任何已绑定的父故事都不一致：可能不是官方分支，或父故事尚未绑定。',
              }
              if (result.candidates.length !== 1) {
                const detail = result.reason ? (reasonText[result.reason] ?? ('未知原因：' + result.reason)) : '没有可核验且未认领的官方分支。'
                setCheckNotice('未发现可认领的官方分支：' + detail)
                return
              }
              setCandidate(result.candidates[0])
              setCheckNotice('已发现唯一可认领的官方分支（父故事 ' + result.candidates[0].parentStoryId + '，切点 seq=' + result.candidates[0].atSeq + '）。')
            } catch (failure) { onError(failure.message) }
            finally { setBusy(false) }
          } }, busy ? '正在核验…' : '检查当前会话是否为官方分支'))
    }

    // ── 工作台组件 ──────────────────────────────────────────────────────────
    function Workbench(props) {
      const managementOnly = props?.target?.management === true
      const confirmAction = props.confirmAction
      const unified = props.unified === true
      const active = !unified || props.active
      const [page, setPage] = useState(props.target?.storyId ? 'detail' : 'home')
      const [workspaceView, setWorkspaceView] = useState(props.target?.storyId ? 'stories' : 'journey')
      const pageHeading = useRef(null)
      const previousPage = useRef(page)
      useEffect(() => {
        if (page !== previousPage.current) pageHeading.current?.focus()
        previousPage.current = page
      }, [page])
      const createLock = useRef(false)
      const [savedNotice, setSavedNotice] = useState('')
      const [workspaceState, setWorkspaceState] = useState(() => workspacesFace?.list?.getSnapshot?.())
      useEffect(() => {
        if (!managementOnly || !workspacesFace?.list?.subscribe) return
        const update = () => setWorkspaceState(workspacesFace.list.getSnapshot())
        const unsubscribe = workspacesFace.list.subscribe(update)
        update()
        return unsubscribe
      }, [managementOnly])
      const [status, setStatus] = useState(null)
      const [stories, setStories] = useState([])
      const [injection, setInjection] = useState(null)
      const [sessionPreset, setSessionPreset] = useState(null)
      const [currentStoryId, setCurrentStoryId] = useState(null)
      const [requestedStoryId, setRequestedStoryId] = useState(null)
      const [sessionId, setSessionId] = useState(null)
      const [sessionIssue, setSessionIssue] = useState('')
      const [branchBoundary] = useStorySidebar(sessionId, false, !unified, active)
      const [view, setView] = useState({ items: [], running: false })
      const [storyDetail, setStoryDetail] = useState(null)
      const [draftState, setDraftState] = useState('')
      // M10-4：前置剧情是故事级作者原文，与 state.md 分开编辑、分开保存。
      // prologueSaved 是服务端已保存的版本，prologueDraft 是当前输入；
      // 两者不同即计入未保存修改，避免切故事时静默丢失。
      const [prologueSaved, setPrologueSaved] = useState('')
      const [prologueDraft, setPrologueDraft] = useState('')
      const [prologueVersion, setPrologueVersion] = useState(0)
      // M10-4B：草稿归属与载入状态。切故事时先置空，读回成功后才指向新故事；
      // 读失败保留错误、不把「读不到」当成「未填写」。
      const [prologueStoryId, setPrologueStoryId] = useState(null)
      const [prologueError, setPrologueError] = useState(null)
      const [prologueBusy, setPrologueBusy] = useState(false)
      const [sceneDraft, setSceneDraft] = useState({ time: '', location: '', light: '', sound: '', present: '' })
      const [authorAliasesDraft, setAuthorAliasesDraft] = useState('')
      const [saving, setSaving] = useState(null)
      const [switchingMode, setSwitchingMode] = useState(false)
      const [switchingViewpoint, setSwitchingViewpoint] = useState(false)
      const [warnings, setWarnings] = useState([])
      const [draft, setDraft] = useState('')
      const [error, setError] = useState(null)
      const [writeBusy, setBusy] = useState(false)
      const [storyLoading, setStoryLoading] = useState(false)
      const busy = writeBusy || storyLoading
      // M10-1：侧栏语义改为「高级设置抽屉」，默认收起；常用操作直接可见。
      const [sidebarOpen, setSidebarOpen] = useState(managementOnly)
      // M10-2：抽屉内四组轻量切换。只是显示切换，所有控件始终留在 DOM 中，
      // 任何原有操作、草稿与读写权限都不会因为切换而丢失。
      const [drawerTab, setDrawerTab] = useState('story')
      const openDrawer = useCallback((tab) => {
        setDrawerTab(tab || 'story')
        setSidebarOpen(true)
      }, [])
      const [facts, setFacts] = useState(null)
      const [factsTab, setFactsTab] = useState('ledger')
      const [factsError, setFactsError] = useState(null)
      const [factNotice, setFactNotice] = useState('')
      const [worldDirty, setWorldDirty] = useState(false)
      const [worldSaving, setWorldSaving] = useState(false)
      const [factAction, setFactAction] = useState(null)
      const [authorFact, setAuthorFact] = useState('')
      const [candidateDraft, setCandidateDraft] = useState('')
      const [settleBusy, setSettleBusy] = useState(false)
      const [settleNote, setSettleNote] = useState(null)
      const [changeEdits, setChangeEdits] = useState({})
      const [assets, setAssets] = useState(null)
      const [bodyCards, setBodyCards] = useState(null)
      const [bodyCardPaths, setBodyCardPaths] = useState({})
      const [sceneDesigns, setSceneDesigns] = useState(null)
      const [sceneDesignPath, setSceneDesignPath] = useState('')
      const [sceneDesignKind, setSceneDesignKind] = useState('text')
      const [texturePath, setTexturePath] = useState('')
      const [assetBusy, setAssetBusy] = useState(null)
      const [assetError, setAssetError] = useState(null)
      const refRef = useRef(null)
      const sessionRef = useRef(null)
      const sessionIdRef = useRef(null)
      const unsubRef = useRef(null)
      const scrollRef = useRef(null)
      const bottomRef = useRef(true)
      const storyIdRef = useRef(null)
      const checkedTurnsRef = useRef(new Set())
      const nativeOpeningRef = useRef(null)
      const storyReadRef = useRef(null)
      const handledNavigation = useRef(null)
      const requestedFacts = useRef(null)
      const requestedDiagnostics = useRef(null)
      const storySelectionRef = useRef(null)
      const prologueLoadRef = useRef(null)
      const activeStoryOperationRef = useRef(null)
      useEffect(() => () => nativeOpeningRef.current?.abort(), [])
      const dirtyRef = useRef(false)
      const [castingDirty, setCastingDirty] = useState(false)
      // M10-3：记录会话事件流条目数（只增），用于「提交后长时间无响应」的如实提示。
      // 不用 entry.seq：该字段不一定存在，曾导致正常轮次也被误报为无响应。
      const lastEventCountRef = useRef(0)

      const detach = useCallback(() => {
        storySelectionRef.current = null
        prologueLoadRef.current = null
        activeStoryOperationRef.current = null
        storyIdRef.current = null
        if (unsubRef.current) {
          try { unsubRef.current() } catch { /* ignore */ }
          unsubRef.current = null
        }
        if (refRef.current) {
          try { refRef.current.release() } catch { /* ignore */ }
          refRef.current = null
        }
        sessionRef.current = null
        sessionIdRef.current = null
      }, [])

      /**
       * 事实层视图（账本 / 候选 / 认知）。只读聚合，不参与 Prompt 组装。
       */
      const beginStoryOperation = useCallback((storyId) => {
        const selection = storySelectionRef.current
        if (selection?.storyId !== storyId) return null
        if (activeStoryOperationRef.current) {
          setError('当前故事正在保存，请稍候。')
          return null
        }
        const operation = { storyId }
        activeStoryOperationRef.current = operation
        const current = (replyStoryId = storyId) => storySelectionRef.current === selection &&
          matchesStoryOperation(activeStoryOperationRef.current, operation, storyIdRef.current, replyStoryId)
        return { current, finish: () => { if (current()) activeStoryOperationRef.current = null } }
      }, [])

      const loadFacts = useCallback(async (targetStoryId) => {
        const storyId = targetStoryId || storyIdRef.current
        if (!storyId) return
        const selection = storySelectionRef.current
        if (selection?.storyId !== storyId) return
        try {
          const body = await api(`/stories/${encodeURIComponent(storyId)}/facts`)
          if (storySelectionRef.current !== selection) return
          setFacts(body)
          setFactsError(null)
        } catch (failure) {
          if (storySelectionRef.current !== selection) return
          setFactsError(String(failure && failure.message ? failure.message : failure))
        }
      }, [])

      const loadAssets = useCallback(async (targetStoryId) => {
        const storyId = targetStoryId || storyIdRef.current
        if (!storyId) return
        const selection = storySelectionRef.current
        if (selection?.storyId !== storyId) return
        try {
          const [assetBody, bodyCardBody, sceneBody] = await Promise.all([
            api(`/stories/${encodeURIComponent(storyId)}/assets`),
            api(`/stories/${encodeURIComponent(storyId)}/body-cards`),
            api(`/stories/${encodeURIComponent(storyId)}/scene-designs`),
          ])
          if (storySelectionRef.current !== selection) return
          setAssets(assetBody.assets || null)
          const texture = assetBody.assets && assetBody.assets.texture
          if (texture && typeof texture.path === 'string' && texture.path !== '') setTexturePath(texture.path)
          const status = bodyCardBody.bodyCards || null
          setBodyCards(status)
          setBodyCardPaths(Object.fromEntries((status?.cards || []).map(card => [card.cardId, card.path || ''])))
          setSceneDesigns(sceneBody.sceneDesigns || null)
          setAssetError(null)
        } catch (failure) {
          if (storySelectionRef.current !== selection) return
          setAssetError(String(failure && failure.message ? failure.message : failure))
        }
      }, [])

      const publish = useCallback(() => {
        const session = sessionRef.current
        if (!session) return
        const snapshot = session.getSnapshot()
        const entries = session.eventSource.getSnapshot().entries
        if (entries.length > lastEventCountRef.current) lastEventCountRef.current = entries.length
        // M10-3：运行状态以会话事件流为准——最后一个 turn 事件是 turn/end，即本轮已结束。
        // 只依赖 snapshot.running 时，真实宿主在部分路径上会滞留「生成中」，
        // 把发送按钮永久禁用，直接阻断连续推演（第 2 轮后无法再发送）。
        let lastTurnKind = null
        for (let i = entries.length - 1; i >= 0; i -= 1) {
          const type = entries[i] && entries[i].event && entries[i].event.type
          if (type === 'turn/start' || type === 'turn/end') { lastTurnKind = type; break }
        }
        const turnsSettled = lastTurnKind === 'turn/end'
        if (managementOnly) {
          const running = snapshot.running === true && !turnsSettled
          setView(previous => previous.running === running ? previous : { items: [], running })
          const end = entries.findLast(entry => entry?.event?.type === 'turn/end')?.event
          const storyId = storyIdRef.current
          if (storyId && end && !checkedTurnsRef.current.has(end.seq)) {
            checkedTurnsRef.current.add(end.seq)
            if (!unified || requestedFacts.current === storySelectionRef.current) void loadFacts(storyId)
          }
          return
        }
        // M10-4：一旦本轮真的开始或结束，就撤掉「无响应」提示；只清这一条，
        // 不覆盖真实的模型失败 / 绑定错误。
        if (lastTurnKind === 'turn/start' || lastTurnKind === 'turn/end') {
          setError(previous => (typeof previous === 'string' && previous.startsWith('本轮提交后约') ? null : previous))
        }
        setView({ items: buildItems(entries, snapshot), running: (snapshot.running === true) && !turnsSettled })
        const storyId = storyIdRef.current
        if (!storyId) return
        let lastTurnEnd = null
        let lastTurnEndData = null
        let lastAssistantText = ''
        let lastAssistantSeq = 0
        for (const entry of entries) {
          const event = entry && entry.event
          if (!event) continue
          if (event.type === 'assistant/message') {
            lastAssistantText = eventText(event.data)
            lastAssistantSeq = event.seq
          }
          if (event.type === 'turn/end') { lastTurnEnd = event.seq; lastTurnEndData = event.data }
        }
        // M11-1：一轮只判定一次。同一历史 turn/end 会在作者输入事件与流式分片期间
        // 反复 publish，重复判定会造成重复记账或重复提示。
        if (lastTurnEnd === null) return
        if (checkedTurnsRef.current.has(lastTurnEnd)) return
        checkedTurnsRef.current.add(lastTurnEnd)

        // 清除本轮的一次性查询词；服务端同时有 TTL，避免工作台意外关闭后残留。
        // 无论本轮是否入账都要清——它只属于刚刚提交的那一次。
        if (sessionIdRef.current) {
          api(`/sessions/${encodeURIComponent(sessionIdRef.current)}/memory-query`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ query: '' }),
          }).catch(() => {})
        }

        const turnEndReason = lastTurnEndData && lastTurnEndData.reason
        const endedTurn = lastTurnEndData && lastTurnEndData.turn
        // 优先按 turn 取本轮正文；宿主没有给 turn 时退回旧行为，避免误伤正常轮次。
        const own = Number.isFinite(Number(endedTurn))
          ? assistantForTurn(entries, endedTurn)
          : { text: lastAssistantText, seq: lastAssistantSeq }
        // M11-1：只有"明确完成 + 确有正文"的轮次才进入事实层。
        // 失败 / 中断 / 输出上限 / 空正文一律不入账、不做生成后检查。
        const verdict = classifyTurnEnd({ reasonKind: turnEndReason && turnEndReason.kind, text: own.text })
        if (!verdict.record) {
          setError(turnSkipMessage(verdict.code, turnEndReason))
          return
        }

        // 宿主 turn/end 监听统一入账，旧工作台只刷新事实并保留原有提示。
        void loadFacts(storyId)

        // 生成后检查：只对真正入账的轮次执行；只产生警告，不改写正文。
        api(`/stories/${encodeURIComponent(storyId)}/check`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: own.text }),
        }).then((result) => {
          // 每次检查替换上一次结果：警告只反映最近一轮的生成后检查。
          setWarnings(Array.isArray(result.warnings) ? result.warnings : [])
        }).catch(() => {})
      }, [loadFacts, managementOnly, unified])

      /**
       * M10-4B：前置剧情读取独立成函数，供「打开故事」与「重试」共用。
       * 失败绝不降级成空文本：prologueStoryId 保持 null 并记录错误，
       * 保存入口因此被守卫拦住，不会用半截状态覆盖原文。
       */
      const loadPrologue = useCallback(async (storyId) => {
        const selection = storySelectionRef.current
        if (!selection || selection.storyId !== storyId || storyIdRef.current !== storyId) return
        const load = {}
        prologueLoadRef.current = load
        const current = () => storySelectionRef.current === selection && prologueLoadRef.current === load
        setPrologueStoryId(null)
        setPrologueError(null)
        setPrologueBusy(true)
        try {
          const body = await api(`/stories/${encodeURIComponent(storyId)}/prologue`)
          if (!current()) return
          const prologue = body && body.prologue ? body.prologue : null
          setPrologueSaved(prologue ? prologue.text : '')
          setPrologueDraft(prologue ? prologue.text : '')
          setPrologueVersion(prologue ? prologue.version : 0)
          setPrologueStoryId(storyId)
        } catch (failure) {
          if (!current()) return
          setPrologueSaved('')
          setPrologueDraft('')
          setPrologueVersion(0)
          setPrologueError(`前置剧情读取失败：${failure && failure.message ? failure.message : failure}`)
        } finally {
          if (current()) setPrologueBusy(false)
        }
      }, [])

      const attach = useCallback(async (storyId, targetSessionId) => {
        detach()
        if (!sessionsFace) throw new Error('客户端未注入 sessions 服务')
        storyIdRef.current = storyId
        const selection = { storyId }
        storySelectionRef.current = selection
        const selected = () => storySelectionRef.current === selection
        setStoryDetail(null)
        setCurrentStoryId(null)
        setSessionId(null)
        setDraftState('')
        setSaving(null)
        setAssetBusy(null)
        setFactAction(null)
        setSettleBusy(false)
        setSwitchingMode(false)
        setSwitchingViewpoint(false)
        // M10-4B：进入新故事的第一刻就撤销旧草稿的归属，之后只有读回成功才恢复可保存。
        setPrologueStoryId(null)
        setPrologueError(null)
        setPrologueBusy(false)
        checkedTurnsRef.current = new Set()
        sessionIdRef.current = targetSessionId
        setWarnings([])
        setFacts(null)
        setFactsTab('ledger')
        setFactsError(null)
        setFactNotice('')
        setAuthorFact('')
        setCandidateDraft('')
        setChangeEdits({})
        setSettleNote(null)
        setWorldDirty(false)
        setWorldSaving(false)
        setAssets(null)
        setBodyCards(null)
        setBodyCardPaths({})
        setSceneDesigns(null)
        setSceneDesignPath('')
        setAssetError(null)
        setTexturePath('')
        setSavedNotice('')
        setView({ items: [], running: false })
        setInjection(null)
        setSessionPreset(null)
        setSessionIssue('')
        if (targetSessionId) {
          let recovered = true
          if (!unified) {
            try {
              const reference = sessionsFace.retain(targetSessionId, { source: 'roleplay-lab' })
              refRef.current = reference
            const session = reference.binding.session
            sessionRef.current = session
            unsubRef.current = session.eventSource.subscribe(publish)
              await reference.ready
            } catch (error) {
              if (!selected()) return
              // 原生会话损坏/缺失不应连带让整个故事不可管理：保留故事级只读管理，
              // 明确提示原因，绝不把“读不到”当成“已删除”。
              detach()
              recovered = false
              setSessionIssue('原生会话无法读取（' + String(error?.message ?? error) + '）。已进入故事资料只读管理：可查看、归档或删除 SEKAI 数据；无法读取的会话不会被当作已删除。')
            }
            if (recovered) {
              if (!selected()) return
              publish()
            }
          }
          setSessionId(targetSessionId)
          setCurrentStoryId(storyId)
          try {
            const [injectionSettled, presetSettled] = await Promise.allSettled([
              unified ? Promise.resolve(null) : api(`/injection/${encodeURIComponent(targetSessionId)}`),
              api(`/sessions/${encodeURIComponent(targetSessionId)}/preset`),
            ])
            if (!selected()) return
            setInjection(injectionSettled.status === 'fulfilled' ? injectionSettled.value : null)
            const presetValue = presetSettled.status === 'fulfilled' ? presetSettled.value : null
            setSessionPreset(presetValue)
            if (!unified && (!presetValue || presetValue.available !== true)) {
              // 会话刚恢复时宿主 Agent 可能尚未 live：稍后重试一次。
              window.setTimeout(() => {
                if (!selected()) return
                api(`/sessions/${encodeURIComponent(targetSessionId)}/preset`)
                  .then(value => { if (selected()) setSessionPreset(value) })
                  .catch(() => {})
              }, 1200)
            }
          } catch {
            if (!selected()) return
            setInjection(null)
            setSessionPreset(null)
          }
        } else {
          setCurrentStoryId(storyId)
        }
        try {
          const detail = await api(`/stories/${encodeURIComponent(storyId)}`)
          if (!selected() || detail.story?.id !== storyId) return
          setStoryDetail(detail)
          setDraftState(savedStateText(detail))
          setSceneDraft({
            time: detail.scene ? (detail.scene.time || '') : '',
            location: detail.scene ? (detail.scene.location || '') : '',
            light: detail.scene ? (detail.scene.light || '') : '',
            sound: detail.scene ? (detail.scene.sound || '') : '',
            present: detail.scene && Array.isArray(detail.scene.present) ? detail.scene.present.join('、') : '',
          })
          setAuthorAliasesDraft(
            detail.story && detail.story.authorControl && Array.isArray(detail.story.authorControl.aliases)
              ? detail.story.authorControl.aliases.join('、')
              : '',
          )
          // M10-4B：前置剧情读不到时不再静默当成空文本，由 loadPrologue 记录错误并锁住保存。
          await loadPrologue(storyId)
        } catch {
          if (!selected()) return
          setError('无法读取故事详情，请重新选择故事。')
          setStoryDetail(null)
          setPrologueSaved('')
          setPrologueDraft('')
          setPrologueVersion(0)
          setPrologueStoryId(null)
          setPrologueError(null)
        }
        if (!selected()) return
        if (!unified) void loadFacts(storyId)
        void loadAssets(storyId)
      }, [detach, publish, loadFacts, loadAssets, loadPrologue, unified])

      const refreshList = useCallback(async (signal) => {
        const [statusBody, storiesBody] = await Promise.all([api('/status', { signal }), api('/stories', { signal })])
        signal?.throwIfAborted()
        setStatus(statusBody)
        setStories(storiesBody.stories || [])
        return statusBody
      }, [])

      /** 质感指南：只切路径与开关，插件不复制、不改写资料。 */
      const saveTextureAsset = useCallback(async (patch) => {
        const storyId = storyIdRef.current
        if (!storyId) return
        const operation = beginStoryOperation(storyId)
        if (!operation) return
        setAssetBusy('texture')
        setAssetError(null)
        setSavedNotice('')
        try {
          const body = await api(`/stories/${encodeURIComponent(storyId)}/assets/texture`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(patch),
          })
          if (!operation.current()) return
          setSavedNotice('叙事参考已保存。')
          setAssets(body.assets || null)
          const texture = body.assets && body.assets.texture
          if (texture && typeof texture.path === 'string' && texture.path !== '') setTexturePath(texture.path)
          if (!operation.current()) return
          if (sessionIdRef.current) {
            await api(`/injection/${encodeURIComponent(sessionIdRef.current)}`).then(value => { if (operation.current()) setInjection(value) }).catch(() => {})
          }
          await refreshList()
        } catch (failure) {
          if (!operation.current()) return
          setAssetError(String(failure && failure.message ? failure.message : failure))
        } finally {
          if (operation.current()) {
            setAssetBusy(null)
            operation.finish()
          }
        }
      }, [beginStoryOperation, refreshList])

      /** 身体卡：按人物绑定外部文件；不写入角色卡，也不让模型自行找文件。 */
      const saveBodyCard = useCallback(async (cardId, patch) => {
        const storyId = storyIdRef.current
        if (!storyId || !cardId) return
        const operation = beginStoryOperation(storyId)
        if (!operation) return
        setAssetBusy(`body:${cardId}`)
        setAssetError(null)
        setSavedNotice('')
        try {
          const body = await api(`/stories/${encodeURIComponent(storyId)}/body-cards/${encodeURIComponent(cardId)}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(patch),
          })
          if (!operation.current()) return
          setSavedNotice('人物资料已保存。')
          const status = body.bodyCards || null
          setBodyCards(status)
          setBodyCardPaths(current => {
            const next = { ...current }
            for (const card of status?.cards || []) next[card.cardId] = card.path || ''
            return next
          })
          if (!operation.current()) return
          if (sessionIdRef.current) {
            await api(`/injection/${encodeURIComponent(sessionIdRef.current)}`).then(value => { if (operation.current()) setInjection(value) }).catch(() => {})
          }
          await refreshList()
        } catch (failure) {
          if (!operation.current()) return
          setAssetError(String(failure && failure.message ? failure.message : failure))
        } finally {
          if (operation.current()) {
            setAssetBusy(null)
            operation.finish()
          }
        }
      }, [beginStoryOperation, refreshList])

      /** 场景设计资料：按当前地点绑定外部文本/图片；旧地点资料不会继续注入。 */
      const saveSceneDesign = useCallback(async (location, patch) => {
        const storyId = storyIdRef.current
        if (!storyId || !location) return
        const operation = beginStoryOperation(storyId)
        if (!operation) return
        setAssetBusy('scene-design')
        setAssetError(null)
        setSavedNotice('')
        try {
          const body = await api(`/stories/${encodeURIComponent(storyId)}/scene-designs/${encodeURIComponent(location)}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(patch),
          })
          if (!operation.current()) return
          setSavedNotice('地点资料已保存。')
          setSceneDesigns(body.sceneDesigns || null)
          if (!operation.current()) return
          if (sessionIdRef.current) {
            await api(`/injection/${encodeURIComponent(sessionIdRef.current)}`).then(value => { if (operation.current()) setInjection(value) }).catch(() => {})
          }
          await refreshList()
        } catch (failure) {
          if (!operation.current()) return
          setAssetError(String(failure && failure.message ? failure.message : failure))
        } finally {
          if (operation.current()) {
            setAssetBusy(null)
            operation.finish()
          }
        }
      }, [beginStoryOperation, refreshList])

      /** 作者手动作废无效正文证据：复用 retract，不自动裁判、不改正文。 */
      const retractTurnEvidence = useCallback(async (turn) => {
        const storyId = storyIdRef.current
        if (!storyId || !turn) return
        const selection = storySelectionRef.current
        const confirmed = await confirmAction('作废正文证据',
          `作废这一轮的正文证据？\n\n轮次：${turn.turnId}\n\n作用范围：\n· 该轮从生效账本视图中移除，并重建派生认知；\n· 不删除会话正文历史，也不影响其他轮次；\n· 作废后记忆检索不再引用它。`,
        )
        if (!confirmed || storySelectionRef.current !== selection) return
        const operation = beginStoryOperation(storyId)
        if (!operation) return
        setFactAction(turn.id)
        setFactsError(null)
        setFactNotice('')
        try {
          await api(`/stories/${encodeURIComponent(storyId)}/ledger/${encodeURIComponent(turn.id)}/retract`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reason: '作者手动作废：该轮正文包含未授权作者行为' }),
          })
          if (!operation.current()) return
          setFactNotice('这一轮的证据已作废。')
          await loadFacts(storyId)
          if (!operation.current()) return
          if (sessionIdRef.current) {
            await api(`/injection/${encodeURIComponent(sessionIdRef.current)}`).then(value => { if (operation.current()) setInjection(value) }).catch(() => {})
          }
          await refreshList()
        } catch (failure) {
          if (!operation.current()) return
          setFactsError(String(failure && failure.message ? failure.message : failure))
        } finally {
          if (operation.current()) {
            setFactAction(null)
            operation.finish()
          }
        }
      }, [beginStoryOperation, loadFacts, refreshList, confirmAction])

      useEffect(() => () => {
        storyReadRef.current?.abort()
        detach()
      }, [detach])

      useEffect(() => {
        if (!active) return
        const controller = new AbortController()
        const reload = () => refreshList(controller.signal).catch(error => {
          if (!controller.signal.aborted) setError(String(error.message || error))
        })
        void reload()
        const unsubscribe = unified ? subscribeOverlay(() => { if (!overlayOpen) void reload() }) : undefined
        return () => {
          controller.abort()
          unsubscribe?.()
        }
      }, [refreshList, active, unified])

      const stateSourceText = savedStateText(storyDetail)
      const sceneSource = storyDetail && storyDetail.scene ? storyDetail.scene : {}
      const savedWorld = branchBoundary?.data?.storyId === currentStoryId ? branchBoundary.data.saved?.world : null
      const sceneSourcePresent = Array.isArray(sceneSource.present) ? sceneSource.present.join('、') : ''
      const stateDirty = storyDetail !== null && draftState !== stateSourceText
      const sceneDirty = storyDetail !== null && (
        sceneDraft.time !== (sceneSource.time || '') ||
        sceneDraft.location !== (sceneSource.location || '') ||
        sceneDraft.light !== (sceneSource.light || '') ||
        sceneDraft.sound !== (sceneSource.sound || '') ||
        sceneDraft.present !== sceneSourcePresent
      )
      // M10-4B：只有「草稿确实属于当前故事且读回成功」时才可编辑/保存/计脏。
      const prologueReady = Boolean(
        storyDetail && storyDetail.story && prologueStoryId === storyDetail.story.id && !prologueError,
      )
      const prologueEditorRef = useRef(null)
      const focusPrologueRef = useRef(props?.target?.focus === 'prologue' ? props.target.storyId : null)
      const focusPrologue = useCallback(() => {
        if (!prologueReady || focusPrologueRef.current !== currentStoryId || !prologueEditorRef.current) return
        focusPrologueRef.current = null
        const section = prologueEditorRef.current.closest('details')
        if (section) section.open = true
        prologueEditorRef.current.focus()
        prologueEditorRef.current.scrollIntoView({ block: 'center' })
      }, [prologueReady, currentStoryId])
      useEffect(() => { if (active && drawerTab === 'story') focusPrologue() }, [active, drawerTab, focusPrologue])
      const prologueDirty = prologueReady && prologueDraft !== prologueSaved
      const aliasesSaved = storyDetail?.story?.authorControl?.aliases?.join('、') ?? ''
      const aliasesDirty = Boolean(storyDetail && authorAliasesDraft !== aliasesSaved)
      const memoryDraft = Boolean(authorFact || candidateDraft || Object.keys(changeEdits).length)
      const dirty = stateDirty || sceneDirty || prologueDirty || aliasesDirty || worldDirty || memoryDraft || castingDirty
      const onDirtyChange = props && props.onDirtyChange
      const closeBlocked = writeBusy || Boolean(saving) || switchingMode || switchingViewpoint ||
        Boolean(assetBusy) || Boolean(factAction) || settleBusy || worldSaving
      const leavingBlocked = closeBlocked || storyLoading
      const onBusyChange = props.onBusyChange
      useEffect(() => { onBusyChange?.(closeBlocked) }, [onBusyChange, closeBlocked])
      useEffect(() => {
        dirtyRef.current = dirty
        if (typeof onDirtyChange === 'function') onDirtyChange(dirty)
      }, [dirty, onDirtyChange])

      const confirmDiscard = useCallback(() => !dirtyRef.current || confirmAction(
        '离开当前编辑？', '当前草稿有未保存修改，继续将丢弃这些修改。', '丢弃并继续',
      ), [confirmAction])

      const openStory = useCallback(async (storyId, expectedSessionId, {
        confirmed = false, section = 'story', bindIfMissing = !managementOnly,
      } = {}) => {
        if (typeof storyId !== 'string' || !storyId) return
        if (!confirmed && !(await confirmDiscard())) return
        const read = bindIfMissing ? null : new AbortController()
        if (read) {
          storyReadRef.current?.abort()
          storyReadRef.current = read
        }
        const signal = read?.signal
        const setOpening = read ? setStoryLoading : setBusy
        setError(null)
        if (unified) {
          setRequestedStoryId(storyId)
          setPage('detail')
        }
        setOpening(true)
        try {
          let statusBody = status
          if (!statusBody) statusBody = await refreshList(signal)
          const bindingBody = await api('/bindings', { signal })
          const existing = (bindingBody.bindings || []).find(binding => binding.storyId === storyId &&
            (!expectedSessionId || binding.sessionId === expectedSessionId))
          if (expectedSessionId && !existing) throw new Error('故事与会话绑定已变更')
          let targetSessionId = existing ? existing.sessionId : undefined
          if (!targetSessionId && bindIfMissing) {
            targetSessionId = await createSession(storyId, storyWorkspace(statusBody.cwd).workspaceId)
          }
          if (targetSessionId && !unified) {
            const available = await api(sidebarUrl(targetSessionId, true), { signal })
            if (available.storyId !== storyId || available.sessionId !== targetSessionId) throw new Error('故事与会话绑定已变更')
          }
          signal?.throwIfAborted()
          setDrawerTab(section)
          setPage('detail')
          await attach(storyId, targetSessionId)
          signal?.throwIfAborted()
          if (!unified || bindIfMissing) await refreshList(signal)
        } catch (failure) {
          if (!signal?.aborted) {
            const raw = String(failure && failure.message ? failure.message : failure)
            setError(/unknown session|sessions\.retain/iu.test(raw)
              ? '无法读取该故事的原生会话（宿主日志缺失或损坏：' + raw + '）。故事资料仍可管理：可归档、仅删 SEKAI 资料或删除故事及原生对话；无法读取的会话不会被当作已删除。'
              : raw)
          }
        } finally {
          if (storyReadRef.current === read) storyReadRef.current = null
          if (!signal?.aborted) setOpening(false)
        }
      }, [status, refreshList, attach, managementOnly, unified, confirmDiscard])

      const initialTarget = useRef(props?.target)
      useEffect(() => {
        const target = initialTarget.current
        if (!target) return
        initialTarget.current = null
        openDrawer(target.tabName)
        if (target.storyId) void openStory(target.storyId, target.sessionId, { confirmed: true, section: target.tabName })
      }, [openStory, openDrawer])

      useEffect(() => {
        if (!unified || !active || !status || leavingBlocked || overlayOpen) return
        const request = props.navigation
        if (request && request !== handledNavigation.current) {
          handledNavigation.current = request
          if (request.storyId) {
            setWorkspaceView('stories')
            if (request.storyId === currentStoryId &&
                (!request.sessionId || request.sessionId === sessionId)) {
              openDrawer(request.tabName)
              if (request.focus === 'prologue') {
                focusPrologueRef.current = request.storyId
                if (drawerTab === 'story') focusPrologue()
              }
            } else {
              focusPrologueRef.current = request.focus === 'prologue' ? request.storyId : null
              void openStory(request.storyId, request.sessionId, { section: request.tabName })
            }
            return
          }
        }
        if (workspaceView === 'stories' && page === 'home' && stories.length) void openStory(stories[0].id, undefined, { confirmed: true })
      }, [unified, active, status, leavingBlocked, props.navigation, currentStoryId, sessionId, page, workspaceView,
        stories, drawerTab, focusPrologue, openDrawer, openStory])

      useEffect(() => {
        if (!unified || !active || storyLoading || drawerTab !== 'memory') return
        const selection = storySelectionRef.current
        if (selection && requestedFacts.current !== selection) {
          requestedFacts.current = selection
          void loadFacts(selection.storyId)
        }
      }, [unified, active, storyLoading, currentStoryId, drawerTab, loadFacts])

      useEffect(() => {
        if (!unified || !active || !sessionId) return
        // Observe a live host session if present. Never retain one just for management.
        const session = sessionsFace.binding(sessionId)?.session
        if (!session) return
        sessionRef.current = session
        const unsubscribe = session.eventSource.subscribe(publish)
        publish()
        return () => {
          unsubscribe()
          if (sessionRef.current === session) sessionRef.current = null
        }
      }, [unified, active, sessionId, publish])

      useEffect(() => {
        if (!unified || !active || !sessionId || storyLoading || drawerTab !== 'diag') return
        const selection = storySelectionRef.current
        if (!selection || requestedDiagnostics.current === selection) return
        const controller = new AbortController()
        api('/injection/' + encodeURIComponent(sessionId), { signal: controller.signal }).then(value => {
          if (selection !== storySelectionRef.current || controller.signal.aborted) return
          requestedDiagnostics.current = selection
          setInjection(value)
        }).catch(() => {})
        return () => controller.abort()
      }, [unified, active, sessionId, storyLoading, drawerTab])

      const openNativeStory = useCallback(async (storyId, targetSessionId, confirmed = false) => {
        if (nativeOpeningRef.current) return
        if (!unified && !confirmed && !(await confirmDiscard())) return
        if (nativeOpeningRef.current) return
        const controller = new AbortController()
        nativeOpeningRef.current = controller
        setBusy(true)
        setError(null)
        try {
          await openBoundNativeStory(storyId, targetSessionId, controller.signal)
          if (!unified) setOverlayOpen(false)
        } catch (failure) {
          if (!controller.signal.aborted) setError(explainError(failure.message || failure))
        } finally {
          nativeOpeningRef.current = null
          if (!controller.signal.aborted) setBusy(false)
        }
      }, [confirmDiscard, unified])

      const createSession = useCallback(async (storyId, workspaceId) => {
        const result = await api(`/stories/${encodeURIComponent(storyId)}/session`, jsonWrite('POST', { workspaceId }))
        return result.binding.sessionId
      }, [])

      const startUnboundStory = async storyId => {
        if (createLock.current || (!unified && !(await confirmDiscard())) || createLock.current) return
        createLock.current = true
        setError(null)
        setBusy(true)
        try {
          const statusBody = status ?? await refreshList()
          const { workspaceId } = storyWorkspace(statusBody.cwd)
          const target = await createSession(storyId, workspaceId)
          await refreshList()
          await openNativeStory(storyId, target, true)
        } catch (failure) {
          setError(explainError(failure.message || failure))
        } finally {
          createLock.current = false
          setBusy(false)
        }
      }

      const startJourney = async payload => {
        setBusy(true)
        try {
          const statusBody = status ?? await refreshList()
          const workspaceId = journeyWorkspaceId(statusBody.cwd)
          const start = await api('/journey/start', jsonWrite('POST', { workspaceId, ...payload }))
          const signal = new AbortController().signal
          await openBoundNativeStory(start.storyId, start.sessionId, signal, start)
          setWorkspaceView('stories')
          setRequestedStoryId(start.storyId)
          setPage('home')
          await refreshList()
        } finally { setBusy(false) }
      }

      const saveInitialCasting = async patch => {
        const id = storyIdRef.current
        const operation = beginStoryOperation(id)
        if (!operation) return
        setSaving('initial')
        setError(null)
        try {
          const detail = await api('/stories/' + encodeURIComponent(id) + '/initial', jsonWrite('PUT', patch))
          if (operation.current()) {
            setStoryDetail(previous => ({ ...previous, ...detail }))
            setSavedNotice('初始角色和名称已保存')
          }
          await refreshList()
        } catch (failure) { if (operation.current()) setError(failure.message) }
        finally { if (operation.current()) setSaving(null); operation.finish() }
      }

      const archiveSelectedStory = async () => {
        const selected = storyDetail?.story
        const selection = storySelectionRef.current
        if (!selected || activeStoryOperationRef.current) return
        const ok = await confirmAction('归档「' + selected.title + '」？',
          '故事将从活跃列表隐藏并暂停推演。故事文件、聊天会话和角色卡都会保留，可在「已归档」恢复。' +
          (dirtyRef.current ? ' 当前未保存的故事草稿将丢弃。' : ''), '归档故事')
        if (!ok || selection !== storySelectionRef.current || activeStoryOperationRef.current) return
        setBusy(true)
        setError(null)
        try {
          await api('/stories/' + encodeURIComponent(selected.id) + '/archive', jsonWrite('POST', { title: selected.title }))
          if (archiveOpen) await loadArchivedStories()
          const next = stories.find(item => item.id !== selected.id)
          setRequestedStoryId(null)
          setStoryDetail(null)
          await refreshList()
          if (next) await openStory(next.id, undefined, { confirmed: true, bindIfMissing: false })
          else setPage('home')
          setArchiveNotice('故事已归档，可在「已归档」恢复。')
        } catch (failure) { setError(failure.message) }
        finally { setBusy(false) }
      }

      const branchStory = useCallback(async () => {
        const storyId = storyIdRef.current
        const activeSessionId = sessionIdRef.current
        if (!storyId || !activeSessionId || activeStoryOperationRef.current) return
        const selection = storySelectionRef.current
        const discardNote = dirtyRef.current ? '\n\n当前未保存的草稿会被丢弃。' : ''
        if (!(await confirmAction('创建分支故事？',
          '将以「' + storyDetail.story.title + '」已保存的当前状态和故事记录创建新故事及独立会话。原故事与原会话保留。此操作不指定聊天消息作为历史切点。' + discardNote,
          '创建分支')) || storySelectionRef.current !== selection || activeStoryOperationRef.current) return
        setBusy(true)
        setError(null)
        try {
          const source = await api(sidebarUrl(activeSessionId, false))
          if (source.storyId !== storyId || storyIdRef.current !== storyId || sessionIdRef.current !== activeSessionId) {
            throw new Error('故事绑定已更改，请重新选择故事')
          }
          if (source.rewind) throw new Error('聊天已回退。当前分支工具会复制整份账本，无法按此切点安全继续。')
          const created = await api(`/stories/${encodeURIComponent(storyId)}/branch`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
          })
          await refreshList()
          await openStory(created.story.id, undefined, { confirmed: true, bindIfMissing: true })
        } catch (failure) {
          setError(String(failure && failure.message ? failure.message : failure))
        } finally {
          setBusy(false)
        }
      }, [refreshList, openStory, confirmAction, storyDetail])

      const submit = useCallback(async () => {
        const session = sessionRef.current
        const text = draft.trim()
        if (!session || text === '') return
        setDraft('')
        setError(null)
        try {
          const activeSessionId = sessionIdRef.current
          if (activeSessionId) {
            // 当前作者输入作为本轮检索词；失败时服务端回退到最近两轮，不阻塞叙事。
            await api(`/sessions/${encodeURIComponent(activeSessionId)}/memory-query`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ query: text }),
            }).catch(() => null)
          }
          const echo = session.beginSubmission({ text, attachments: draft.attachments ?? [], mode: 'queue' })
          // M10-3：模型挂起时不要静默等待。M10-4 修正触发条件：
          //  - 用户在这 20 秒内切换了故事/会话时，不得把提示写到新故事上；
          //  - 只要已出现任何新事件、本轮已 turn/end 或宿主仍报告运行中，就不是「无响应」。
          // 旧实现只看 snapshot.running 与全局事件计数，正常轮次也会误报，且切换后会残留。
          const startCount = lastEventCountRef.current
          const submitSessionId = activeSessionId || null
          const submitStoryId = storyIdRef.current
          window.setTimeout(() => {
            if (sessionIdRef.current !== submitSessionId || storyIdRef.current !== submitStoryId) return
            const live = sessionRef.current
            if (!live || typeof live.getSnapshot !== 'function') return
            const running = live.getSnapshot().running === true
            const entries = live.eventSource.getSnapshot().entries
            if (running || entries.length > startCount) return
            let lastTurnKind = null
            for (let i = entries.length - 1; i >= 0; i -= 1) {
              const type = entries[i] && entries[i].event && entries[i].event.type
              if (type === 'turn/start' || type === 'turn/end') { lastTurnKind = type; break }
            }
            if (lastTurnKind === 'turn/start' || lastTurnKind === 'turn/end') return
            setError('本轮提交后约 20 秒仍未收到模型响应。请确认 DSH 已选择可用模型、Provider 凭据有效。')
          }, 20000)
          const result = await session.prompt([{ type: 'text', text }, ...(draft.attachments ?? []).map(item => ({ type: 'image', mediaType: item.mediaType, data: item.data, name: item.name }))], 'queue', undefined, echo.requestId)
          if (result && result.ok === false) {
            setError(result.error && result.error.message ? result.error.message : '提交失败')
          }
          publish()
        } catch (failure) {
          setError(String(failure && failure.message ? failure.message : failure))
        }
      }, [draft, publish])

      const stop = useCallback(async () => {
        const session = sessionRef.current
        if (!session) return
        try {
          await session.cancel()
          publish()
        } catch (failure) {
          setError(String(failure && failure.message ? failure.message : failure))
        }
      }, [publish])

      const saveAuthorControl = useCallback(async () => {
        const storyId = storyIdRef.current
        if (!storyId) return
        const operation = beginStoryOperation(storyId)
        if (!operation) return
        setSaving('author-control')
        setError(null)
        try {
          const aliases = authorAliasesDraft.split(/[、,，\s]+/u).map(item => item.trim()).filter(Boolean)
          const detail = await api(`/stories/${encodeURIComponent(storyId)}/author-control`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ aliases }),
          })
          if (!operation.current(detail.story?.id ?? null)) return
          setStoryDetail(detail)
          setAuthorAliasesDraft(detail.story.authorControl.aliases.join('、'))
          setSavedNotice('作者称呼已保存。')
          await loadFacts(storyId)
        } catch (failure) {
          if (!operation.current()) return
          setError(String(failure && failure.message ? failure.message : failure))
        } finally {
          if (operation.current()) {
            setSaving(null)
            operation.finish()
          }
        }
      }, [beginStoryOperation, authorAliasesDraft, loadFacts])

      const saveState = useCallback(async () => {
        const storyId = storyIdRef.current
        if (!storyId) return
        const operation = beginStoryOperation(storyId)
        if (!operation) return
        setSaving('state')
        setError(null)
        setSavedNotice('')
        try {
          await api(`/stories/${encodeURIComponent(storyId)}/state`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: draftState }),
          })
          const detail = await api(`/stories/${encodeURIComponent(storyId)}`)
          if (!operation.current(detail.story?.id ?? null)) return
          setStoryDetail(detail)
          setDraftState(savedStateText(detail))
          if (sessionId) {
            const injectionResult = await api(`/injection/${encodeURIComponent(sessionId)}`)
            if (!operation.current()) return
            setInjection(injectionResult)
          }
          await refreshList()
          if (operation.current()) setSavedNotice('状态已保存。')
        } catch (failure) {
          if (!operation.current()) return
          setError(String(failure && failure.message ? failure.message : failure))
        } finally {
          if (operation.current()) {
            setSaving(null)
            operation.finish()
          }
        }
      }, [beginStoryOperation, draftState, sessionId, refreshList])

      const savePrologue = useCallback(async () => {
        const storyId = storyIdRef.current
        const guard = prologueSaveState({
          storyId,
          prologueStoryId,
          loadError: prologueError,
          busy: prologueBusy,
        })
        if (!guard.ok) {
          // 不静默失败：明确告诉作者为什么没保存，避免以为已经写进去了。
          setError(guard.reason === 'load-failed'
            ? '前置剧情没有成功载入，已阻止保存（避免用空内容覆盖原文）。请先点「重试读取」。'
            : '前置剧情仍在切换或载入中，已阻止保存。请等当前故事载入完成后再试。')
          return
        }
        const operation = beginStoryOperation(storyId)
        if (!operation) return
        setSaving('prologue')
        setError(null)
        setSavedNotice('')
        try {
          const body = await api(`/stories/${encodeURIComponent(storyId)}/prologue`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: prologueDraft }),
          })
          if (!operation.current()) return
          const prologue = body && body.prologue ? body.prologue : null
          setPrologueSaved(prologue ? prologue.text : '')
          setPrologueDraft(prologue ? prologue.text : '')
          setPrologueVersion(prologue ? prologue.version : 0)
          setPrologueStoryId(storyId)
          const detail = await api(`/stories/${encodeURIComponent(storyId)}`)
          if (!operation.current(detail.story?.id ?? null)) return
          setStoryDetail(detail)
          if (sessionId) {
            const injectionResult = await api(`/injection/${encodeURIComponent(sessionId)}`)
            if (!operation.current()) return
            setInjection(injectionResult)
          }
          await refreshList()
          if (operation.current()) setSavedNotice('前置剧情已保存。')
        } catch (failure) {
          if (!operation.current()) return
          setError(String(failure && failure.message ? failure.message : failure))
        } finally {
          if (operation.current()) {
            setSaving(null)
            operation.finish()
          }
        }
      }, [beginStoryOperation, prologueDraft, prologueStoryId, prologueError, prologueBusy, sessionId, refreshList])

      const saveScene = useCallback(async () => {
        const storyId = storyIdRef.current
        if (!storyId) return
        const operation = beginStoryOperation(storyId)
        if (!operation) return
        setSaving('scene')
        setError(null)
        setSavedNotice('')
        try {
          const present = sceneDraft.present
            .split(/[、,，\n]/)
            .map(item => item.trim())
            .filter(item => item !== '')
          await api(`/stories/${encodeURIComponent(storyId)}/scene`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              scene: {
                time: sceneDraft.time,
                location: sceneDraft.location,
                light: sceneDraft.light,
                sound: sceneDraft.sound,
                present,
              },
            }),
          })
          const detail = await api(`/stories/${encodeURIComponent(storyId)}`)
          if (!operation.current(detail.story?.id ?? null)) return
          setStoryDetail(detail)
          setSceneDraft(draft => draft === sceneDraft ? {
            time: detail.scene?.time || '', location: detail.scene?.location || '',
            light: detail.scene?.light || '', sound: detail.scene?.sound || '',
            present: detail.scene?.present?.join('、') || '',
          } : draft)
          // M10-3：地点变化会改变「场景设计」的当前地点归属；立即重拉，避免继续显示旧空态。
          const sceneDesignBody = await api(`/stories/${encodeURIComponent(storyId)}/scene-designs`).catch(() => null)
          if (!operation.current()) return
          if (sceneDesignBody) setSceneDesigns(sceneDesignBody.sceneDesigns || null)
          if (sessionId) {
            const injectionResult = await api(`/injection/${encodeURIComponent(sessionId)}`)
            if (!operation.current()) return
            setInjection(injectionResult)
          }
          await refreshList()
          if (operation.current()) setSavedNotice('场景已保存。')
        } catch (failure) {
          if (!operation.current()) return
          setError(String(failure && failure.message ? failure.message : failure))
        } finally {
          if (operation.current()) {
            setSaving(null)
            operation.finish()
          }
        }
      }, [beginStoryOperation, sceneDraft, sessionId, refreshList])

      const switchMode = useCallback(async (modeId) => {
        const storyId = storyIdRef.current
        if (!storyId) return
        const operation = beginStoryOperation(storyId)
        if (!operation) return
        setSwitchingMode(true)
        setError(null)
        setSavedNotice('')
        try {
          await api(`/stories/${encodeURIComponent(storyId)}/mode`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ mode: modeId }),
          })
          const detail = await api(`/stories/${encodeURIComponent(storyId)}`)
          if (!operation.current(detail.story?.id ?? null)) return
          setStoryDetail(detail)
          if (sessionId) {
            const injectionResult = await api(`/injection/${encodeURIComponent(sessionId)}`)
            if (!operation.current()) return
            setInjection(injectionResult)
          }
          setWarnings([])
          await refreshList()
          if (operation.current()) setSavedNotice('规则模式已保存。')
        } catch (failure) {
          if (!operation.current()) return
          setError(String(failure && failure.message ? failure.message : failure))
        } finally {
          if (operation.current()) {
            setSwitchingMode(false)
            operation.finish()
          }
        }
      }, [beginStoryOperation, sessionId, refreshList])

      const switchViewpoint = useCallback(async (cardId) => {
        const storyId = storyIdRef.current
        if (!storyId || cardId === '') return
        const operation = beginStoryOperation(storyId)
        if (!operation) return
        setSwitchingViewpoint(true)
        setError(null)
        setSavedNotice('')
        try {
          await api(`/stories/${encodeURIComponent(storyId)}/viewpoint`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ cardId }),
          })
          const detail = await api(`/stories/${encodeURIComponent(storyId)}`)
          if (!operation.current(detail.story?.id ?? null)) return
          setStoryDetail(detail)
          if (sessionId) {
            const injectionResult = await api(`/injection/${encodeURIComponent(sessionId)}`)
            if (!operation.current()) return
            setInjection(injectionResult)
          }
          setWarnings([])
          await refreshList()
          if (operation.current()) setSavedNotice('主视角已保存。')
        } catch (failure) {
          if (!operation.current()) return
          setError(String(failure && failure.message ? failure.message : failure))
        } finally {
          if (operation.current()) {
            setSwitchingViewpoint(false)
            operation.finish()
          }
        }
      }, [beginStoryOperation, sessionId, refreshList])

      // ── 事实层操作（账本 / 候选） ─────────────────────────────────────────
      // 作者事实直接入账；候选必须由作者采纳才转正，绝不自动升级为事实。

      const recordAuthorFact = useCallback(async () => {
        const storyId = storyIdRef.current
        const text = authorFact.trim()
        if (!storyId || text === '') return
        const selection = storySelectionRef.current
        if (!(await confirmAction('保存作者事实？',
          '「' + storyDetail.story.title + '」将直接记录这条事实。\n\n' + text, '保存事实')) ||
          storySelectionRef.current !== selection) return
        const operation = beginStoryOperation(storyId)
        if (!operation) return
        setFactAction('author')
        setFactsError(null)
        setFactNotice('')
        try {
          await api(`/stories/${encodeURIComponent(storyId)}/ledger`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              kind: 'author',
              summary: text,
              storyTime: storyDetail && storyDetail.scene ? storyDetail.scene.time : '',
            }),
          })
          if (!operation.current()) return
          setFactNotice('作者事实已保存。')
          setAuthorFact('')
          await loadFacts(storyId)
          await refreshList()
        } catch (failure) {
          if (!operation.current()) return
          setFactsError(String(failure && failure.message ? failure.message : failure))
        } finally {
          if (operation.current()) {
            setFactAction(null)
            operation.finish()
          }
        }
      }, [beginStoryOperation, authorFact, storyDetail, loadFacts, refreshList, confirmAction])

      const submitCandidate = useCallback(async () => {
        const storyId = storyIdRef.current
        const text = candidateDraft.trim()
        if (!storyId || text === '') return
        const operation = beginStoryOperation(storyId)
        if (!operation) return
        setFactAction('candidate')
        setFactsError(null)
        setFactNotice('')
        try {
          await api(`/stories/${encodeURIComponent(storyId)}/proposals`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              summary: text.split('\n')[0].slice(0, 60),
              origin: 'manual',
              changes: [{ target: 'state', op: 'append', text }],
            }),
          })
          if (!operation.current()) return
          setFactNotice('已加入待确认候选。')
          setCandidateDraft('')
          await loadFacts(storyId)
        } catch (failure) {
          if (!operation.current()) return
          setFactsError(String(failure && failure.message ? failure.message : failure))
        } finally {
          if (operation.current()) {
            setFactAction(null)
            operation.finish()
          }
        }
      }, [beginStoryOperation, candidateDraft, loadFacts])

      const resolveCandidate = useCallback(async (proposal, decision) => {
        const storyId = storyIdRef.current
        if (!storyId || !proposal) return
        const selection = storySelectionRef.current
        const accepting = decision === 'accept'
        const discard = accepting && savedStateText(storyDetail) !== draftState
          ? '\n\n当前故事状态草稿会被采纳后的已保存状态替换。' : ''
        if (!(await confirmAction(accepting ? '采纳候选？' : '忽略候选？',
          '故事「' + storyDetail.story.title + '」\n候选：' + (proposal.summary || '未命名候选') + '\n\n' +
          (accepting ? '将所列变更写入故事状态或人物认知。' : '从待确认列表移除，故事状态保持原值。') + discard,
          accepting ? '确定采纳' : '确定忽略')) || storySelectionRef.current !== selection) return
        const operation = beginStoryOperation(storyId)
        if (!operation) return
        setFactAction(proposal.id)
        setFactsError(null)
        setFactNotice('')
        try {
          // 作者可以在采纳前改写状态追加/替换文本；知识条目保持原样。
          const changes = decision === 'accept' && Array.isArray(proposal.changes)
            ? proposal.changes.map((change, index) => {
                const edited = changeEdits[`${proposal.id}:${index}`]
                if (edited === undefined || change.target !== 'state') return change
                return change.op === 'append' ? { ...change, text: edited } : { ...change, with: edited }
              })
            : undefined
          const body = await api(`/stories/${encodeURIComponent(storyId)}/proposals/${encodeURIComponent(proposal.id)}/decision`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(changes ? { decision, changes } : { decision }),
          })
          if (!operation.current()) return
          setFactNotice(accepting ? '候选已采纳。' : '候选已忽略。')
          setFacts(body)
          setChangeEdits((current) => {
            const next = { ...current }
            for (const key of Object.keys(next)) {
              if (key.startsWith(`${proposal.id}:`)) delete next[key]
            }
            return next
          })
          if (decision === 'accept') {
            const detail = await api(`/stories/${encodeURIComponent(storyId)}`)
            if (!operation.current(detail.story?.id ?? null)) return
            setStoryDetail(detail)
            setDraftState(savedStateText(detail))
            if (!operation.current()) return
            if (sessionIdRef.current) {
              await api(`/injection/${encodeURIComponent(sessionIdRef.current)}`).then(value => { if (operation.current()) setInjection(value) }).catch(() => {})
            }
            await refreshList()
          }
        } catch (failure) {
          if (!operation.current()) return
          setFactsError(String(failure && failure.message ? failure.message : failure))
        } finally {
          if (operation.current()) {
            setFactAction(null)
            operation.finish()
          }
        }
      }, [beginStoryOperation, refreshList, changeEdits, confirmAction, storyDetail, draftState])

      /** 场景末结算：让模型提取候选（只进 proposals，不写事实）。 */
      const runSettlement = useCallback(async () => {
        const storyId = storyIdRef.current
        if (!storyId) return
        const selection = storySelectionRef.current
        if (!(await confirmAction('生成结算候选？',
          '将使用「' + storyDetail.story.title + '」的已保存内容和近期记录发起一次模型请求。结果进入待确认列表。', '开始结算')) ||
          storySelectionRef.current !== selection) return
        const operation = beginStoryOperation(storyId)
        if (!operation) return
        setSettleBusy(true)
        setSettleNote(null)
        setFactsError(null)
        setFactNotice('')
        try {
          const result = await api(`/stories/${encodeURIComponent(storyId)}/settle`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sessionId: sessionIdRef.current, maxTurns: 6 }),
          })
          if (!operation.current()) return
          if (result.message) setSettleNote(result.message)
          else if (Array.isArray(result.uncertain) && result.uncertain.length > 0) {
            setSettleNote(`已生成候选；${result.uncertain.length} 条不确定项写在候选说明里`)
          } else {
            setSettleNote('已生成候选，等你确认')
          }
          await loadFacts(storyId)
        } catch (failure) {
          if (!operation.current()) return
          setSettleNote(`结算失败：${failure && failure.message ? failure.message : failure}`)
        } finally {
          if (operation.current()) {
            setSettleBusy(false)
            operation.finish()
          }
        }
      }, [beginStoryOperation, loadFacts, confirmAction, storyDetail])

      const rebuildStoryKnowledge = async () => {
        const storyId = storyIdRef.current
        const selection = storySelectionRef.current
        if (!storyId || !(await confirmAction('重新生成人物认知？',
          '将依据「' + storyDetail.story.title + '」已保存的记录重新生成人物认知。会话正文保留。', '重新生成认知')) ||
          storySelectionRef.current !== selection) return
        const operation = beginStoryOperation(storyId)
        if (!operation) return
        setFactAction('rebuild')
        setFactsError(null)
        setFactNotice('')
        try {
          await api('/stories/' + encodeURIComponent(storyId) + '/knowledge/rebuild', { method: 'POST' })
          if (!operation.current()) return
          setFactNotice('人物认知已重新生成。')
          await loadFacts(storyId)
        } catch (failure) {
          if (operation.current()) setFactsError(String(failure.message || failure))
        } finally {
          if (operation.current()) {
            setFactAction(null)
            operation.finish()
          }
        }
      }

      // 贴底跟随：用户上滚时暂停自动滚动。
      useEffect(() => {
        const node = scrollRef.current
        if (!node) return
        if (bottomRef.current) node.scrollTop = node.scrollHeight
      }, [view.items.length, view.items[view.items.length - 1] ? view.items[view.items.length - 1].text : ''])

      const onScroll = useCallback(() => {
        const node = scrollRef.current
        if (!node) return
        bottomRef.current = node.scrollHeight - node.scrollTop - node.clientHeight < 80
      }, [])

      const meta = injection && injection.meta
      const ruleInfo = status && status.rulePack
      const modeOptions = status && status.rulePack && Array.isArray(status.rulePack.modeList) && status.rulePack.modeList.length > 0
        ? status.rulePack.modeList
        : [{ id: 'formal', name: '正式' }]
      const modeNameOf = (id) => {
        const found = modeOptions.find(item => item.id === id)
        return found ? found.name : id
      }
      const cardOptions = storyDetail?.opening?.cards ?? (status && Array.isArray(status.cards) ? status.cards : [])
      const cardNameOf = (id) => {
        const found = cardOptions.find(item => item.id === id)
        return found ? found.name : id
      }
      const storyCardIds = storyDetail && storyDetail.story
        ? (Array.isArray(storyDetail.story.cardIds) && storyDetail.story.cardIds.length > 0
            ? storyDetail.story.cardIds
            : (storyDetail.story.cardId ? [storyDetail.story.cardId] : []))
        : []
      const storyViewpoint = storyDetail && storyDetail.story
        ? (storyDetail.story.viewpointCardId ?? '')
        : ''

      const textureAsset = assets && assets.texture ? assets.texture : null
      const textureConfigured = Boolean(textureAsset && textureAsset.configured)
      const textureEnabled = Boolean(textureAsset && textureAsset.enabled)
      const textureSummary = textureConfigured
        ? `${textureEnabled ? '已启用' : '已关闭'} · ${textureAsset.recorded && textureAsset.recorded.chars !== null ? textureAsset.recorded.chars : '—'} 字符 · ${
            textureAsset.intact ? '完整性 OK' : (textureAsset.error ? '读取失败' : '文件已变更')
          }`
        : '未配置'

      const bodyCardList = bodyCards && Array.isArray(bodyCards.cards) ? bodyCards.cards : []
      const bodyCardConfigured = bodyCardList.filter(card => card.configured).length
      const bodyCardEnabled = bodyCardList.filter(card => card.enabled).length
      const bodyCardSummary = bodyCardList.length === 0
        ? '无在场角色'
        : `${bodyCardEnabled} 张启用 / ${bodyCardConfigured} 张已绑定 / ${bodyCardList.length} 位在场`

      const activeSceneLocation = sceneDesigns ? (sceneDesigns.activeLocation || '') : ''
      const activeSceneDesign = sceneDesigns && Array.isArray(sceneDesigns.locations)
        ? sceneDesigns.locations.find(item => item.location === activeSceneLocation)
        : null
      const sceneDesignEntries = activeSceneDesign && Array.isArray(activeSceneDesign.entries) ? activeSceneDesign.entries : []
      const sceneDesignSummary = activeSceneLocation === ''
        ? '未设置当前地点'
        : `${activeSceneLocation} · ${sceneDesignEntries.length} 份资料`

      const MEMORY_REASONS = {
        budget: '超出字符预算',
        limit: '超出条数上限',
        'duplicate-cognition': '已在认知帧',
        'duplicate-state': '已在当前状态源',
        'unverified-subject': '主体不明，暂不作为确定经历',
        'author-input-not-fact': '作者来源，不等同已成立事实',
        'duplicate-selected': '与本轮其它命中重复',
        'recent-history': '已在近期消息历史中',
        'below-threshold': '相关度低于入选阈值',
        'candidate-cap': '低排名候选合并计数',
      }
      const memoryView = facts && facts.memory ? facts.memory : null
      const inspectorView = facts && facts.inspector ? facts.inspector : null
      const authorityView = facts && facts.authorityAudit ? facts.authorityAudit : null

      const bindingForStory = useCallback((storyId) => {
        return (status && status.bindings ? status.bindings : []).find(binding => binding.storyId === storyId)
      }, [status])

      const ledgerEvents = facts && facts.ledger && Array.isArray(facts.ledger.events) ? facts.ledger.events : []
      const pendingCandidates = facts && Array.isArray(facts.proposals) ? facts.proposals : []
        const knownFacts = facts && facts.knowledge && Array.isArray(facts.knowledge.facts) ? facts.knowledge.facts : []
        const knownBeliefs = facts && facts.knowledge && Array.isArray(facts.knowledge.beliefs) ? facts.knowledge.beliefs : []
      const ledgerInfo = facts && facts.stats ? facts.stats : null
      const corruptCount = facts
        ? (facts.ledger && Array.isArray(facts.ledger.corrupt) ? facts.ledger.corrupt.length : 0) +
          (Array.isArray(facts.corrupt) ? facts.corrupt.length : 0)
        : 0

      const factsCard = storyDetail ? h('div', { className: 'rplab-card', 'data-sekai-group': 'memory' },
        h('h3', null, '故事记忆'),
        h('p', { className: 'rplab-muted' }, '查看已经发生的事、人物所知和等待你确认的内容。'),
        h('div', { className: 'rplab-tabs', 'aria-label': '故事记忆视图' },
          [['ledger', '已保存事实'], ['candidates', '待确认候选'], ['knowledge', '人物认知'], ['memory', '相关记忆']].map(([id, label]) =>
            h('button', { key: id, className: 'rplab-tab' + (factsTab === id ? ' active' : ''),
              'aria-pressed': factsTab === id, onClick: () => setFactsTab(id) },
            id === 'candidates' && pendingCandidates.length ? label + '（' + pendingCandidates.length + '）' : label)),
          h('button', { className: 'rplab-btn tiny', onClick: () => loadFacts(storyIdRef.current) }, '刷新记忆')),
        h('details', { className: 'sekai-detail' },
          h('summary', null, '记忆诊断与维护'),
          h('div', { className: 'rplab-fact-actions' },
            h('button', { className: 'rplab-btn tiny', 'aria-pressed': factsTab === 'inspector', onClick: () => setFactsTab('inspector') }, '查看请求组装'),
            h('button', { className: 'rplab-btn tiny', 'aria-pressed': factsTab === 'authority', onClick: () => setFactsTab('authority') }, '核对正文证据'),
            h('button', { className: 'rplab-btn tiny', onClick: rebuildStoryKnowledge, disabled: leavingBlocked },
              factAction === 'rebuild' ? '正在重新生成…' : '重新生成人物认知')),
          ledgerInfo && h('p', { className: 'rplab-fact-meta' }, ledgerInfo.total + ' 条记录 · seq ' + ledgerInfo.lastSeq)),
        factsError && h('p', { className: 'rplab-error', role: 'alert' }, factsError),
        h('p', { className: 'sekai-save-status', role: 'status' }, factNotice),
        corruptCount > 0
          ? h('div', { className: 'rplab-dirty' }, `账本有 ${corruptCount} 行损坏记录：已隔离保留，未参与事实判断`)
          : null,
        factsTab === 'ledger'
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
              ledgerEvents.length === 0
                ? h('div', { className: 'rplab-muted' }, '暂无已保存事实。完成的推演正文会自动留下记录。')
                : h('div', { className: 'rplab-facts', tabIndex: 0, 'aria-label': '记录列表' }, ledgerEvents.map(item => h('div', {
                    key: item.id,
                    className: `rplab-fact${item.authority === 'author' ? ' head' : ''}${item.kind === 'retract' ? ' candidate' : ''}`,
                  },
                  h('div', null, item.summary || '（无摘要）'),
                  h('p', { className: 'rplab-muted' },
                    (item.kind === 'retract' ? '作废记录' : item.authority === 'author' ? '作者确认' : '来自推演正文') +
                    (item.storyTime ? ' · ' + item.storyTime : '')),
                  h('details', { className: 'sekai-detail' },
                    h('summary', null, '来源详情'),
                    h('p', { className: 'rplab-fact-meta' }, item.id + ' · ' + item.authority + ' · ' + item.kind),
                    item.evidence?.quote && h('pre', null, item.evidence.quote))))),
              h('details', { className: 'sekai-detail' },
                h('summary', null, '添加作者事实'),
                h('p', { className: 'rplab-muted' }, '确认后直接保存在当前故事。仍需判断的内容可先加为候选。'),
                h('label', { className: 'rplab-facts-form' }, '事实内容（必填）', h('input', {
                  value: authorFact,
                  onChange: event => setAuthorFact(event.target.value),
                })),
                h('button', {
                  className: 'rplab-btn tiny',
                  onClick: recordAuthorFact,
                  disabled: leavingBlocked || authorFact.trim() === '',
                }, factAction === 'author' ? '正在保存…' : '保存作者事实')))
          : null,
        factsTab === 'candidates'
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
              h('div', { className: 'rplab-muted' }, '候选等你确认后才会改变故事状态或人物认知。可先阅读改动，再选择采纳或忽略。'),
              h('div', { className: 'rplab-fact-actions' },
                h('button', { className: 'rplab-btn tiny', onClick: runSettlement, disabled: leavingBlocked },
                  settleBusy ? '正在生成候选…' : '生成结算候选'),
                settleNote && h('span', { role: settleNote.startsWith('结算失败') ? 'alert' : 'status' }, settleNote)),
              pendingCandidates.length === 0
                ? h('p', { className: 'rplab-muted' }, '没有需要确认的候选。')
                : h('div', { className: 'rplab-facts', tabIndex: 0, 'aria-label': '记录列表' }, pendingCandidates.map(item => h('div', { key: item.id, className: 'rplab-fact candidate' },
                    h('div', null, item.summary || '（未命名候选）'),
                    item.risk === 'high' && h('p', { className: 'rplab-warning' }, '需要仔细核对的变更'),
                    h('details', { className: 'sekai-detail' }, h('summary', null, '候选来源'),
                      h('p', { className: 'rplab-fact-meta' }, item.id + ' · ' + item.origin),
                      item.rationale && h('pre', null, item.rationale),
                      item.evidence?.quote && h('pre', null, item.evidence.quote)),
                    Array.isArray(item.changes)
                      ? item.changes.map((change, index) => {
                          const key = `${item.id}:${index}`
                          if (change.target === 'state') {
                            const value = changeEdits[key] !== undefined
                              ? changeEdits[key]
                              : (change.op === 'append' ? change.text : change.with)
                            return h('label', { key, className: 'rplab-facts-form' },
                              change.op === 'append' ? '追加故事状态（采纳前可编辑）' : '替换「' + change.find + '」（采纳前可编辑）',
                              h('input', {
                                value,
                                onChange: event => setChangeEdits({ ...changeEdits, [key]: event.target.value }),
                              }))
                          }
                          return h('div', { key, className: 'rplab-fact-meta' },
                            `认知：${cardNameOf(change.who)} — ${change.proposition}`
                            + (Array.isArray(change.watch) && change.watch.length > 0 ? `（关键词：${change.watch.join('、')}）` : ''))
                        })
                      : null,
                    h('div', { className: 'rplab-fact-actions' },
                      h('button', { className: 'rplab-btn tiny', onClick: () => resolveCandidate(item, 'accept'), disabled: leavingBlocked }, factAction === item.id ? '正在处理…' : '采纳候选'),
                      h('button', { className: 'rplab-btn tiny', onClick: () => resolveCandidate(item, 'reject'), disabled: leavingBlocked }, '忽略候选'))))),
              h('details', { className: 'sekai-detail' },
                h('summary', null, '添加候选'),
                h('label', { className: 'rplab-facts-form' }, '候选状态内容（必填）', h('textarea', {
                  value: candidateDraft,
                  onChange: event => setCandidateDraft(event.target.value),
                })),
                h('button', {
                  className: 'rplab-btn tiny',
                  onClick: submitCandidate,
                  disabled: leavingBlocked || candidateDraft.trim() === '',
                }, factAction === 'candidate' ? '提交中…' : '提交候选')))
          : null,
        factsTab === 'knowledge'
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
              h('p', { className: 'rplab-muted' }, '查看哪些人物知道一件事，以及他们各自的理解。保密范围按已保存的故事资料显示。'),
              knownFacts.length === 0
                ? h('div', { className: 'rplab-muted' }, '还没有认知事实。')
                : h('div', { className: 'rplab-facts', tabIndex: 0, 'aria-label': '记录列表' }, knownFacts.map(item => h('div', { key: item.id, className: 'rplab-fact' },
                    h('div', null, item.proposition),
                    h('div', { className: 'rplab-fact-meta' },
                      `${item.truth === 'author' ? '作者设定' : '正文来源'} · 已知：${item.knownBy.length > 0 ? item.knownBy.map(entry => `${cardNameOf(entry.cardId)}（${entry.source === 'witnessed' ? '亲历' : '被告知'}）`).join('、') : '—'}`
                      + (Array.isArray(item.secretFrom) && item.secretFrom.length > 0 ? ` · 保密：${item.secretFrom.map(cardNameOf).join('、')}` : '')),
                    h('details', { className: 'sekai-detail' }, h('summary', null, '认知来源'),
                      h('p', { className: 'rplab-fact-meta' }, item.id))))),
              knownBeliefs.length === 0
                ? null
                : h('div', null,
                    h('div', { className: 'rplab-muted' }, '主观信念：人物自己的理解，不会改写事实。'),
                    h('div', { className: 'rplab-facts', tabIndex: 0, 'aria-label': '记录列表' }, knownBeliefs.map((item, index) => h('div', { key: `b-${index}`, className: 'rplab-fact candidate' },
                      h('div', null, item.proposition),
                      h('div', { className: 'rplab-fact-meta' }, `${cardNameOf(item.characterId)} ${(item.status ?? 'active') === 'active' ? '当前认为' : '曾认为（已有后续证据／理解）'} · 来源：${item.source === 'inferred' ? '推测' : item.source}`))))) )
          : null,
        factsTab === 'authority'
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
              h('div', { className: 'rplab-muted' },
                '只呈现来源与证据，不做自动违规判定：正文证据（prose）不等于作者授权，作者确认（author）与候选（proposal）分开。'),
              authorityView
                ? h('div', null,
                    h('div', { className: 'rplab-fact-meta' },
                      `检查：${authorityView.checks.onlyLegalAuthorities ? '账本权威合法' : '存在异常权威'} · 正文轮次 ${authorityView.checks.proseTurnEvents} · 作者确认 ${authorityView.checks.authorConfirmEvents}`),
                    h('div', { className: 'rplab-facts', tabIndex: 0, 'aria-label': '记录列表' }, (authorityView.turns || []).map(turn =>
                      h('div', { key: turn.id, className: 'rplab-fact' },
                        h('div', null, `${turn.turnId} · ${turn.authority} · ${turn.storyTime || '—'}`),
                        h('div', { className: 'rplab-fact-meta' }, `作者输入：${String(turn.authorScope || '（空）').slice(0, 80)}`),
                        h('div', { className: 'rplab-fact-meta' }, `模型正文：${String(turn.assistantQuote || '').replace(/\s+/g, ' ').slice(0, 120)}`),
                        h('details', { className: 'sekai-detail' },
                          h('summary', null, '证据维护'),
                          h('button', {
                            className: 'rplab-btn tiny',
                            onClick: () => retractTurnEvidence(turn),
                            disabled: leavingBlocked,
                          }, factAction === turn.id ? '作废中…' : '作废此轮证据'))))),
                    h('div', { className: 'rplab-fact-meta' }, authorityView.legend))
                : h('div', { className: 'rplab-muted' }, '暂无审计数据。'))
          : null,
        factsTab === 'inspector'
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
              h('div', { className: 'rplab-muted' },
                '本轮组装核对：顺序、版本、哈希、长度与遗漏。只读视图，不改写正文。'),
              inspectorView
                ? h('div', null,
                    h('div', { className: 'rplab-fact-meta' },
                      `${inspectorView.mode} · system ${inspectorView.totals.systemChars} 字 · tail ${inspectorView.totals.tailChars} 字 · 合计 ${inspectorView.totals.totalChars} 字`),
                    h('div', { className: 'rplab-facts', tabIndex: 0, 'aria-label': '记录列表' }, (inspectorView.blocks || []).map(block => h('div', { key: block.id, className: 'rplab-fact' },
                      h('div', null, `${block.order} · ${block.kind} · ${block.id}`),
                      h('div', { className: 'rplab-fact-meta' },
                        `${block.chars ?? '—'} 字符${block.version ? ` · ${block.version}` : ''}${block.sha256 ? ` · ${hashPrefix(block.sha256)}` : ''}`)))),
                    (inspectorView.omissions || []).length > 0
                      ? h('div', { className: 'rplab-facts', tabIndex: 0, 'aria-label': '记录列表' }, inspectorView.omissions.map(item => h('div', { key: `${item.order}-${item.id}`, className: 'rplab-fact candidate' },
                          h('div', { className: 'rplab-fact-meta' }, `未注入 ${item.order} · ${item.id}：${item.reason}`))))
                      : null)
                : h('div', { className: 'rplab-muted' }, '故事未绑定会话或无组装结果。'))
          : null,
        factsTab === 'memory'
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
              h('div', { className: 'rplab-muted' },
                '本轮检索使用最近两轮正文推导的查询；只提供历史依据，不构成待办。检索不到不等于没发生过。'),
              memoryView
                ? h('details', { className: 'sekai-detail' },
                    h('summary', null, '检索范围与统计'),
                    h('div', { className: 'rplab-fact-meta' },
                      `索引 ${memoryView.indexSize} 条 · 命中 ${memoryView.hits.length} · 略过 ${memoryView.excluded.length} · 作者口吻隔离 ${(memoryView.quarantined || []).length} 段 · 实际 ${memoryView.usedChars} / ${memoryView.budgetChars} 字符`),
                    h('div', { className: 'rplab-fact-meta' }, `查询：${String(memoryView.query || '（空）').replace(/\s+/g, ' ').slice(0, 160)}`))
                : h('div', { className: 'rplab-muted' }, '暂时没有检索结果。'),
              memoryView && memoryView.cognition
                ? h('details', null,
                    h('summary', null, `实际认知帧与裁剪诊断（${memoryView.cognition.chars} 字符，略过 ${memoryView.cognition.excluded.length} 条）`),
                    h('pre', { style: { whiteSpace: 'pre-wrap' } }, memoryView.cognition.text || '（空帧）'),
                    h('pre', { style: { whiteSpace: 'pre-wrap' } }, JSON.stringify({ excluded: memoryView.cognition.excluded, conflicts: memoryView.cognition.conflicts, diagnostics: memoryView.cognition.diagnostics }, null, 2)))
                : null,
              memoryView
                ? h('details', null, h('summary', null, '实际旧事帧（包含标题与完整内容）'), h('pre', { style: { whiteSpace: 'pre-wrap' } }, memoryView.frame || '（空帧）'))
                : null,
              memoryView && memoryView.hits.length > 0
                ? h('div', { className: 'rplab-facts', tabIndex: 0, 'aria-label': '记录列表' }, memoryView.hits.map(hit => h('div', { key: `h-${hit.id}`, className: 'rplab-fact' },
                    h('div', null, hit.line),
                    h('details', { className: 'sekai-detail' }, h('summary', null, '命中详情'),
                      h('p', { className: 'rplab-fact-meta' }, `得分 ${hit.score} · ${hit.label}`)))))
                : null,
              memoryView && memoryView.excluded.length > 0
                ? h('details', { className: 'sekai-detail' }, h('summary', null, '略过的记忆'),
                    h('div', { className: 'rplab-facts', tabIndex: 0, 'aria-label': '记录列表' }, memoryView.excluded.map(item => h('div', { key: `x-${item.id}`, className: 'rplab-fact candidate' },
                    h('div', { className: 'rplab-fact-meta' }, `略过 ${item.label} ${item.id}：${MEMORY_REASONS[item.reason] || item.reason}`)))))
                : null,
              memoryView && (memoryView.quarantined || []).length > 0
                ? h('details', { className: 'sekai-detail' }, h('summary', null, '隔离的来源'),
                    h('div', { className: 'rplab-facts', tabIndex: 0, 'aria-label': '记录列表' }, memoryView.quarantined.map(item => h('div', { key: `q-${item.eventId}`, className: 'rplab-fact candidate' },
                    h('div', { className: 'rplab-fact-meta' }, `作者口吻隔离：${item.turnId || item.eventId} · ${item.sentences.length} 句（原文保留，仅不进入记忆）`)))))
                : null)
          : null,
      ) : null

      const workspaceReady = Boolean(status && workspaceState?.phase === 'ready' &&
        workspaceState.items.some((item, index) => item.workspaceId && (status.cwd ? item.path === status.cwd : index === 0)))
      const [archiveOpen, setArchiveOpen] = useState(false)
      const [archiveRows, setArchiveRows] = useState([])
      const [archiveLoading, setArchiveLoading] = useState(false)
      const [archiveNotice, setArchiveNotice] = useState('')
      const loadArchivedStories = async () => {
        const [result, deleted] = await Promise.all([api('/stories?state=archived'), api('/deletion-jobs')])
        setArchiveRows([...result.stories, ...deleted.jobs.filter(job => job.mode === 'story-and-native' && job.status !== 'completed' && !result.stories.some(story => story.id === job.storyId)).map(job => ({ id: job.storyId, title: job.confirmedTitle, deletionJob: job, purgePending: true }))])
      }
      const toggleArchive = async () => {
        setArchiveOpen(!archiveOpen)
        if (archiveOpen) return
        setArchiveLoading(true)
        setError(null)
        try { await loadArchivedStories() }
        catch (failure) { setError(failure.message) }
        finally { setArchiveLoading(false) }
      }
      const restoreArchived = async story => {
        if (writeBusy || activeStoryOperationRef.current) return
        setBusy(true)
        setError(null)
        try {
          await api('/stories/' + encodeURIComponent(story.id) + '/archive', { method: 'DELETE' })
          setArchiveRows(rows => rows.filter(row => row.id !== story.id))
          await refreshList()
          setArchiveNotice('已恢复「' + story.title + '」。')
        } catch (failure) { setError(failure.message) }
        finally { setBusy(false) }
      }
      const purgeArchived = async (story, full = false) => {
        if (writeBusy || activeStoryOperationRef.current) return
        setBusy(true)
        setError(null)
        try {
          const description = full
            ? '删除此故事的 SEKAI 专属资料及其对应 DSH 原生对话，并逐项核验。不会主动删除 Memory、Billion Context、原始角色卡/身体卡/图片、授权目录或其他故事与分支；其他插件只遵循其自身生命周期。'
            : '仅清除 SEKAI 故事文件、账本和快照，原生聊天和全部外置原始资料保留。'
          if (!(await confirmAction((full ? '删除 SEKAI 资料及原生对话「' : '仅删除 SEKAI 资料「') + story.title + '」？', description, '继续'))) return
          if (!(await confirmAction('最后确认：' + (full ? '删除 SEKAI 资料及原生对话' : '仅删除 SEKAI 资料'), '此操作不可恢复：' + story.title, full ? '删除故事及原生对话' : '仅删除 SEKAI 资料'))) return
          if (!full) {
            await api('/stories/' + encodeURIComponent(story.id) + '/archive/purge', jsonWrite('POST', { title: story.title }))
            setArchiveRows(rows => rows.filter(row => row.id !== story.id))
            setArchiveNotice('已仅删除「' + story.title + '」的 SEKAI 资料；原生聊天与外部记忆保留。')
            return
          }
          const prepared = story.deletionJob ?? await api('/deletion-jobs', jsonWrite('POST', { storyId: story.id, confirmedTitle: story.title, mode: 'story-and-native', confirm: true }))
          if (prepared.status === 'blocked-capabilities') {
            setArchiveNotice('删除未开始：宿主原生会话删除能力不可用，未删除任何内容。可改用“仅删 SEKAI 资料”。')
            setError('缺失能力：' + prepared.missing.map(item => item.capability).join('、'))
            return
          }
          const job = await api('/deletion-jobs/' + encodeURIComponent(prepared.id), jsonWrite('POST', { confirm: true }))
          if (job.status !== 'completed') throw new Error(job.error || '删除尚未完成，请重试任务 ' + job.id)
          setArchiveRows(rows => rows.filter(row => row.id !== story.id))
          setArchiveNotice('已删除「' + story.title + '」的 SEKAI 资料及所选原生对话，并通过逐项核验；未主动处理其他插件数据或用户源文件。')
        } catch (failure) {
          await loadArchivedStories().catch(() => {})
          setError(failure.message)
        } finally { setBusy(false) }
      }
      const initialLocked = unified && storyDetail?.initialEdit?.editable !== true
      const savedModeControl = storyDetail && h('label', { className: 'rplab-mode-row' },
        h('span', null, '规则模式'),
        h('select', { value: storyDetail.story.mode, disabled: initialLocked || leavingBlocked || view.running,
          onChange: event => switchMode(event.target.value) },
        modeOptions.map(mode => h('option', { key: mode.id, value: mode.id }, mode.name))))
      const sidebar = h('aside', { className: 'rplab-side' },
        !managementOnly && h('div', { className: 'rplab-side-head', 'data-sekai-group': 'story' },
          h('h3', null, '故事世界'),
          h('button', { className: 'rplab-collapse', title: '收起侧栏', onClick: () => setSidebarOpen(false) }, '收起 ≪')),

        h('details', { className: 'rplab-card sekai-detail', 'data-sekai-group': 'diag' },
          h('summary', null, '规则文件与指纹'),
          h('div', { className: 'rplab-kv' }, h('span', null, '规则包'), h('b', null, ruleInfo ? `${ruleInfo.name} · ${ruleInfo.version}` : '加载中')),
          h('div', { className: 'rplab-kv' }, h('span', null, '文件数 / 字符'), h('b', null, ruleInfo ? `${ruleInfo.files.length} / ${ruleInfo.totalChars}` : '—')),
          h('div', { className: 'rplab-kv' }, h('span', null, '预设'), h('b', null, status ? status.presetId : '—')),
          ruleInfo ? h('div', { className: 'rplab-rules' }, ruleInfo.files.map(file => h('div', { key: file.id }, `${file.id} · ${file.chars} 字符 · ${hashPrefix(file.sha256)}`))) : null,
        ),
        (!managementOnly || currentStoryId) && h('details', { className: 'rplab-card sekai-detail', 'data-sekai-group': 'diag' },
          h('summary', null, '最近请求与会话状态'),
          h('div', { className: 'rplab-kv' }, h('span', null, '当前会话'), h('b', null, sessionId ? shortId(sessionId) : '未绑定')),
          h('div', { className: 'rplab-kv' }, h('span', null, '会话预设'), h('b', null, sessionPreset && sessionPreset.available ? (sessionPreset.preset ?? '未知') : '—')),
          h('div', { className: 'rplab-kv' }, h('span', null, '运行'), h('b', null, view.running ? '进行中' : '空闲')),
          meta ? h('div', { className: 'rplab-rules' },
            h('div', null, `规则 ${meta.ruleChars} 字符 · ${hashPrefix(meta.ruleHash)}`),
            h('div', null, `卡 ${meta.cardNames && meta.cardNames.length > 0 ? meta.cardNames.join(' + ') : (meta.cardId ?? '—')} · ${hashPrefix(meta.cardHash)}`),
            h('div', null, `状态 v${meta.stateVersion} · ${hashPrefix(meta.stateHash)}`),
            h('div', null, `场景 ${hashPrefix(meta.sceneHash)}`),
          ) : h('div', { className: 'rplab-muted' }, injection && injection.bound === false ? '未绑定故事：规则不注入' : '等待会话就绪'),
        ),
        storyDetail ? h('div', { className: 'rplab-card rplab-editor', 'data-sekai-group': 'story scene diag' },

          storyDetail.opening && h('details', { className: 'sekai-section sekai-detail', 'data-sekai-group': 'story' },
            h('summary', null, '开局资料快照'),
            storyDetail.opening.continuation && h('pre', null, storyDetail.opening.continuation),
            ...storyDetail.opening.files.map(file => h('p', { key: file.sha256 }, file.name + ' · ' + file.sha256.slice(0, 12))),
            h('p', { className: 'rplab-muted' }, '引用使用开始时固定的版本。原文件后续变化不影响这个故事。')),
          unified ? h('div', { 'data-sekai-group': 'story' },
            h(InitialCasting, { key: storyDetail.story.id + ':' + storyDetail.story.title + ':' + storyDetail.story.cardIds?.join(',') + ':' + storyDetail.story.viewpointCardId,
              story: storyDetail.story, cards: cardOptions, blocked: initialLocked || leavingBlocked || view.running,
              status: storyDetail.initialEdit?.reason ?? '正在核验初始设定权限。',
              modeControl: savedModeControl, onSave: saveInitialCasting, onDirty: setCastingDirty }))
            : h('div', { className: 'sekai-editor-pair', 'data-sekai-group': 'story' },
              savedModeControl,
              h('label', { className: 'rplab-mode-row' },
                h('span', null, '已保存的主视角'),
                h('select', { value: storyViewpoint, disabled: leavingBlocked || view.running || storyCardIds.length === 0,
                  onChange: event => switchViewpoint(event.target.value) },
                storyCardIds.map(id => h('option', { key: id, value: id }, cardNameOf(id))))),
              h('div', { className: 'rplab-kv' },
                h('span', null, '在场角色'),
                h('b', null, storyCardIds.length > 0 ? storyCardIds.map(cardNameOf).join(' + ') : '—'))),
          h('details', { className: 'sekai-detail sekai-section', 'data-sekai-group': 'story' },
            h('summary', null, '作者称呼（可选）'),
          h('label', { 'data-sekai-group': 'story' }, '用于辨别作者身份的称呼（可用顿号分隔）',
            h('input', {
              value: authorAliasesDraft,
              placeholder: '你、我、作者角色名',
              onChange: event => setAuthorAliasesDraft(event.target.value),
            })),
          h('button', { className: 'rplab-btn tiny', 'data-sekai-group': 'story', onClick: saveAuthorControl, disabled: leavingBlocked },
            saving === 'author-control' ? '保存中…' : '保存作者控制')),
          h('section', { className: 'sekai-detail sekai-section', 'data-sekai-group': 'diag' },
            h('h3', null, '分支与恢复'),
            h('p', { className: 'rplab-muted' }, '继续推演会打开原会话。创建分支会以已保存的内容建立新故事和独立会话。原有正文可在 DSH 会话中查看。'),
            h('button', { className: 'rplab-btn tiny', onClick: branchStory, disabled: busy || view.running ||
              leavingBlocked || branchBoundary?.data?.storyId !== currentStoryId || Boolean(branchBoundary?.data?.rewind) }, '创建分支故事'),
            !sessionId && h('p', { className: 'rplab-muted' }, '绑定原会话后才能创建分支。'),
            branchBoundary?.data?.rewind && h('span', { role: 'status', className: 'rplab-fact-meta' }, '聊天已回退，现有分支无法验证该切点。'),
            storyDetail.story && storyDetail.story.branchOf
              ? h('details', { className: 'sekai-detail' }, h('summary', null, '分支来源'),
                  h('p', null, '原故事：' + (stories.find(item => item.id === storyDetail.story.branchOf)?.title || '未能读取名称')),
                  h('p', { className: 'rplab-fact-meta' }, storyDetail.story.branchOf))
              : null),
          h('details', { className: 'sekai-detail sekai-section', 'data-sekai-group': 'story' },
            h('summary', null, prologueError ? '前置剧情 · 载入失败' : prologueDirty ? '前置剧情 · 有草稿' : '前置剧情（可选）'),
          h('div', { className: 'rplab-kv', 'data-sekai-group': 'story' },
            h('span', null, '前置剧情'),
            h('b', null, prologueError
              ? '载入失败'
              : prologueBusy
                ? '载入中…'
                : prologueVersion > 0 ? `v${prologueVersion} · ${prologueDraft.length} 字符` : '未填写')),
          h('label', { 'data-sekai-group': 'story' }, '前置剧情草稿（故事开始前的背景）',
            h('textarea', {
              ref: prologueEditorRef,
              value: prologueDraft,
              maxLength: 4000,
              disabled: initialLocked || !prologueReady,
              placeholder: '故事开始前已经发生的事：背景、人物关系、未解决的约定……',
              onChange: event => setPrologueDraft(event.target.value),
            })),
          h('p', { className: 'rplab-muted' }, '保存后用于推演。第一轮作者行动请在原会话输入。'),
          prologueReady && h('details', { className: 'sekai-detail' }, h('summary', null, '查看已保存的前置剧情'),
            h('pre', null, prologueSaved || '未填写')),
          // M10-4B：读失败必须可见，且保存按钮保持禁用——不能把「读不到」当成「空前置剧情」。
          prologueError
            ? h('div', { className: 'rplab-dirty', 'data-sekai-group': 'story' },
                `${prologueError}（已禁止保存，避免覆盖原文）`)
            : null,
          h('button', { className: 'rplab-btn', 'data-sekai-group': 'story', onClick: savePrologue, disabled: initialLocked || leavingBlocked || !prologueReady },
            saving === 'prologue' ? '保存中…' : '保存前置剧情'),
          prologueError
            ? h('button', {
                className: 'rplab-btn tiny',
                'data-sekai-group': 'story',
                onClick: () => { if (storyIdRef.current) void loadPrologue(storyIdRef.current) },
                disabled: prologueBusy,
              }, prologueBusy ? '读取中…' : '重试读取前置剧情')
            : null),
          h('details', { className: 'sekai-detail', 'data-sekai-group': 'diag' },
            h('summary', null, '状态版本与快照'),
            h('b', null, `v${storyDetail.state ? storyDetail.state.version : '—'} · ${storyDetail.snapshots || 0} 个快照`)),
          h('details', { className: 'sekai-detail sekai-section', 'data-sekai-group': 'story' },
            h('summary', null, stateDirty ? '故事状态 · 有草稿' : '故事状态'),
          h('label', { 'data-sekai-group': 'story' }, '故事状态草稿（必填）',
            h('textarea', { value: draftState, onChange: event => setDraftState(event.target.value) })),
          h('p', { className: 'rplab-muted' }, '保存后用于后续推演。'),
          h('details', { className: 'sekai-detail' }, h('summary', null, '查看已保存的故事状态'), h('pre', null, stateSourceText || '未填写')),
          h('button', { className: 'rplab-btn', 'data-sekai-group': 'story', onClick: saveState, disabled: leavingBlocked || draftState.trim() === '' },
            saving === 'state' ? '保存中…' : '保存状态')),
          h('section', { 'data-sekai-group': 'scene', className: 'sekai-detail sekai-section' },
            h('h3', null, '已保存场景'),
            h('dl', { className: 'sekai-saved-fields' },
              [['地点', sceneSource.location], ['场景时间', sceneSource.time], ['光线', sceneSource.light],
                ['声音', sceneSource.sound], ['在场人物', sceneSourcePresent]].map(([label, value]) =>
                h(React.Fragment, { key: label }, h('dt', null, label), h('dd', null, value || '未设定'))))),
          h('details', { className: 'sekai-detail sekai-section', 'data-sekai-group': 'scene' },
            h('summary', null, sceneDirty ? '编辑场景 · 有草稿' : '编辑场景'),
          h('div', { className: 'rplab-kv', 'data-sekai-group': 'scene' },
            h('span', null, '场景草稿'),
            h('b', null, sceneDirty ? '有未保存修改' : '与已保存场景一致')),
          h('label', { 'data-sekai-group': 'scene' }, '场景时间（可选）', h('input', { value: sceneDraft.time, onChange: event => setSceneDraft({ ...sceneDraft, time: event.target.value }) })),
          h('label', { 'data-sekai-group': 'scene' }, '场景地点（可选）', h('input', { value: sceneDraft.location, onChange: event => setSceneDraft({ ...sceneDraft, location: event.target.value }) })),
          h('label', { 'data-sekai-group': 'scene' }, '光线（可选）', h('input', { value: sceneDraft.light, onChange: event => setSceneDraft({ ...sceneDraft, light: event.target.value }) })),
          h('label', { 'data-sekai-group': 'scene' }, '声音（可选）', h('input', { value: sceneDraft.sound, onChange: event => setSceneDraft({ ...sceneDraft, sound: event.target.value }) })),
          h('label', { 'data-sekai-group': 'scene' }, '在场人物（可选，用顿号分隔）', h('input', { value: sceneDraft.present, onChange: event => setSceneDraft({ ...sceneDraft, present: event.target.value }) })),
          h('button', { className: 'rplab-btn', 'data-sekai-group': 'scene', onClick: saveScene, disabled: leavingBlocked },
            saving === 'scene' ? '保存中…' : '保存场景')),
          managementOnly && h('section', { className: 'sekai-detail sekai-section', 'data-sekai-group': 'scene' },
            h('h3', null, '世界日期与时间'),
            h('p', { className: 'rplab-muted' }, '世界日期与时间用于故事日历。场景时间是对当前场景的文字描述。'),
            savedWorld && savedWorld.status !== 'invalid'
              ? h(React.Fragment, null,
                  h('p', null, '已保存世界时间：' + worldTimeLabel(savedWorld.time)),
                  h('details', { className: 'sekai-detail' }, h('summary', null, worldDirty ? '编辑世界时间 · 有草稿' : '查看或编辑世界时间'),
                    h(TimeEditor, { key: currentStoryId + ':' + savedWorld.version, data: branchBoundary.data,
                      onDirtyChange: setWorldDirty, onBusyChange: setWorldSaving, blocked: leavingBlocked && !worldSaving,
                      onSaved: () => setSavedNotice('世界时间已保存。') })))
              : h('p', { className: 'rplab-muted' }, !sessionId
                  ? '绑定故事会话后可在此查看和编辑。'
                  : savedWorld?.status === 'invalid' ? '已保存的世界资料无法读取。' : '正在等待已保存的世界资料。')),
          h('details', { className: 'sekai-detail sekai-section', 'data-sekai-group': 'scene' },
            h('summary', null, '叙事参考 · ' + (textureConfigured ? (textureEnabled ? '已启用' : '已关闭') : '未配置')),
          h('div', { className: 'rplab-kv', 'data-sekai-group': 'scene' }, h('span', null, '质感指南'), h('b', null, textureSummary)),
          h('label', { 'data-sekai-group': 'scene' }, '外部资料路径（只读原文，插件不改写）',
            h('input', {
              value: texturePath,
              placeholder: 'E:\\...\\电影化写作质感指南.txt',
              onChange: event => setTexturePath(event.target.value),
            })),
          h('div', { className: 'rplab-fact-actions', 'data-sekai-group': 'scene' },
            h('button', {
              className: 'rplab-btn tiny',
              onClick: () => loadAssets(storyIdRef.current),
              disabled: leavingBlocked,
            }, '检查完整性'),
            h('button', {
              className: 'rplab-btn tiny',
              onClick: () => saveTextureAsset({ path: texturePath }),
              disabled: leavingBlocked || texturePath.trim() === '',
            }, assetBusy === 'texture' ? '读取中…' : '读取并启用'),
            textureConfigured && textureEnabled
              ? h('button', { className: 'rplab-btn tiny', onClick: () => saveTextureAsset({ enabled: false }), disabled: leavingBlocked }, '关闭')
              : null,
            textureConfigured && !textureEnabled
              ? h('button', { className: 'rplab-btn tiny', onClick: () => saveTextureAsset({ enabled: true }), disabled: leavingBlocked }, '启用')
              : null)),
          h('details', { className: 'rplab-body-cards sekai-detail sekai-section', 'data-sekai-group': 'story' },
            h('summary', null, '人物补充资料 · ' + bodyCardSummary),
            h('div', { className: 'rplab-muted' },
              '身体卡按人物单独绑定外部原文，不并入角色卡；未绑定的角色不注入任何默认资料。'),
            bodyCardList.map(card => {
              const busyKey = `body:${card.cardId}`
              const statusText = !card.configured
                ? '未绑定'
                : `${card.enabled ? '已启用' : '已关闭'} · ${card.recorded && card.recorded.chars !== null ? card.recorded.chars : '—'} 字符 · ${
                    card.intact ? '完整性 OK' : (card.error ? '读取失败' : '文件已变更')
                  }`
              return h('div', { key: card.cardId, className: 'rplab-facts-form' },
                h('div', { className: 'rplab-kv' },
                  h('span', null, card.name),
                  h('b', { className: 'rplab-fact-meta' }, statusText)),
                h('label', null, card.name + '的资料路径（绑定时必填）', h('input', {
                  value: bodyCardPaths[card.cardId] ?? '',
                  placeholder: `E:\\...\\身体卡_${card.name}.txt`,
                  onChange: event => setBodyCardPaths({ ...bodyCardPaths, [card.cardId]: event.target.value }),
                })),
                h('div', { className: 'rplab-fact-actions' },
                  h('button', {
                    className: 'rplab-btn tiny',
                    onClick: () => saveBodyCard(card.cardId, { path: bodyCardPaths[card.cardId] ?? '' }),
                    disabled: leavingBlocked || (bodyCardPaths[card.cardId] ?? '').trim() === '',
                  }, assetBusy === busyKey ? '读取中…' : '绑定并启用'),
                  card.configured && card.enabled
                    ? h('button', { className: 'rplab-btn tiny', onClick: () => saveBodyCard(card.cardId, { enabled: false }), disabled: leavingBlocked }, '关闭')
                    : null,
                  card.configured && !card.enabled
                    ? h('button', { className: 'rplab-btn tiny', onClick: () => saveBodyCard(card.cardId, { enabled: true }), disabled: leavingBlocked }, '启用')
                    : null))
            }),
            bodyCards && Array.isArray(bodyCards.orphans) && bodyCards.orphans.length > 0
              ? h('div', { className: 'rplab-dirty' },
                  `有 ${bodyCards.orphans.length} 份身体卡绑定到不在场的角色，未注入：${bodyCards.orphans.map(item => item.name).join('、')}`)
              : null,
            h('div', { className: 'rplab-fact-actions' },
              h('button', { className: 'rplab-btn tiny', onClick: () => loadAssets(storyIdRef.current) }, '检查完整性'))),
          h('details', { className: 'rplab-scene-designs sekai-detail sekai-section', 'data-sekai-group': 'scene' },
            h('summary', null, `场景设计（当前地点）· ${sceneDesignSummary}`),
            h('div', { className: 'rplab-muted' },
              '场景设计只描述当前地点；地点改变后不会继续注入旧地点资料。当前版本不发送图片，图片只记录元信息。'),
            activeSceneLocation === ''
              ? h('div', { className: 'rplab-dirty' }, '先在「编辑场景」中保存地点，再绑定这个地点的资料。')
              : h('div', { className: 'rplab-facts-form' },
                  h('label', null, '地点资料路径（绑定时必填）', h('input', {
                    value: sceneDesignPath,
                    placeholder: 'E:\\...\\教室平面图.txt 或 .png',
                    onChange: event => setSceneDesignPath(event.target.value),
                  })),
                  h('label', null, '资料类型（必选）', h('select', {
                    value: sceneDesignKind,
                    onChange: event => setSceneDesignKind(event.target.value),
                  }, h('option', { value: 'text' }, '文本设计资料'), h('option', { value: 'image' }, '图片（仅记录，不发送）'))),
                  h('div', { className: 'rplab-fact-actions' },
                    h('button', {
                      className: 'rplab-btn tiny',
                      onClick: () => saveSceneDesign(activeSceneLocation, { path: sceneDesignPath, kind: sceneDesignKind }),
                      disabled: leavingBlocked || sceneDesignPath.trim() === '',
                    }, assetBusy === 'scene-design' ? '读取中…' : '绑定到当前地点'))),
            sceneDesignEntries.map(entry => h('div', { key: entry.path, className: 'rplab-fact-meta' },
              `${entry.kind === 'image' ? '图片' : '文本'} · ${entry.path} · ${
                entry.kind === 'image'
                  ? '未发送（多模态降级）'
                  : (entry.enabled === false ? '已关闭' : (entry.delivered ? '已注入' : '未注入'))
              }`)),
            sceneDesigns && sceneDesigns.imageNote
              ? h('div', { className: 'rplab-fact-meta' }, sceneDesigns.imageNote)
              : null),
          // 资料读取失败属于真实错误，任何分组下都保持可见，不随显示切换隐藏。
          assetError ? h('div', { className: 'rplab-error', role: 'alert', 'data-sekai-group': 'story scene memory diag' }, assetError) : null,
        ) : null,
        factsCard,
      )

      const badges = []
      if (meta) {
        badges.push(h('span', { key: 'rules', className: 'rplab-badge ok' }, `规则 ${meta.ruleChars} 字符`))
        badges.push(h('span', { key: 'card', className: 'rplab-badge ok' }, `卡 ${meta.cardNames && meta.cardNames.length > 0 ? meta.cardNames.join(' + ') : (meta.cardId ?? '—')}`))
        badges.push(h('span', { key: 'state', className: 'rplab-badge ok' }, `状态 v${meta.stateVersion}`))
        if (meta.bodyCardChars > 0) {
          badges.push(h('span', { key: 'body', className: 'rplab-badge ok' }, `身体卡 ${meta.bodyCardChars} 字符`))
        }
      } else {
        badges.push(h('span', { key: 'none', className: 'rplab-badge warn' }, '未绑定：规则不注入'))
      }
      badges.push(h('span', { key: 'preset', className: 'rplab-badge' }, status ? status.presetId : '—'))
      if (storyDetail && storyDetail.story) {
        badges.push(h('span', { key: 'mode', className: 'rplab-badge' }, `模式 ${modeNameOf(storyDetail.story.mode)}`))
        if (storyViewpoint !== '') {
          badges.push(h('span', { key: 'viewpoint', className: 'rplab-badge' }, `视角 ${cardNameOf(storyViewpoint)}`))
        }
      }
      if (sessionPreset && sessionPreset.available && status && sessionPreset.preset && sessionPreset.preset !== status.presetId) {
        badges.push(h('span', { key: 'preset-warn', className: 'rplab-badge warn' }, `会话预设 ${sessionPreset.preset}：推演规则不会注入`))
      }

      const sessionBanner = sessionIssue && h('p', { className: 'rplab-error', role: 'alert' }, sessionIssue)
      const prose = !managementOnly && h('div', { className: 'rplab-prose', ref: scrollRef, onScroll },
        view.items.length === 0
          ? h('div', { className: 'rplab-empty' }, '正文区为空。创建或打开一个推演，然后在下方输入作者指令：行动、对白或范围限定。')
          : view.items.map(item => item.kind === 'author' || item.kind === 'author pending'
            ? h('div', { key: item.key, className: `rplab-author${item.kind === 'author pending' ? ' pending' : ''}` },
                h('div', { className: 'rplab-author-tag' }, '作者'),
                h('div', { className: 'rplab-author-text' }, item.text))
            : h('div', { key: item.key, className: `rplab-narrator${item.kind === 'stream' ? ' stream' : ''}` }, item.text)),
      )

      const composer = !managementOnly && h('div', { className: 'rplab-composer' },
        h('textarea', {
          value: draft,
          placeholder: '作者指令：提交行动、对白或本轮范围限定…（Enter 发送，Shift+Enter 换行）',
          onChange: event => setDraft(event.target.value),
          onKeyDown: (event) => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault()
              void submit()
            }
          },
        }),
        h('div', { className: 'rplab-composer-row' },
          h('span', { className: 'rplab-hint' }, view.running ? '模型正在生成；可停止本轮。' : '一轮一次叙事请求；正文实时流式呈现。'),
          h('div', { style: { display: 'flex', gap: 8 } },
            view.running ? h('button', { className: 'rplab-btn', onClick: stop }, '停止') : null,
            h('button', { className: 'rplab-btn primary', onClick: submit, disabled: !sessionId || view.running || draft.trim() === '' }, '发送'),
          ),
        ),
      )

      // ── M10-1 · 三栏渲染（数据 / 回调全部复用，不新增请求） ──────────────
      const currentStoryTitle = currentStoryId
        ? (stories.find(story => story.id === currentStoryId) || {}).title || '推演'
        : '未选择故事'
      const sceneTime = sceneSource.time || ''
      const sceneLocation = sceneSource.location || ''
      const sceneLight = sceneSource.light || ''
      const sceneSound = sceneSource.sound || ''
      const presentText = Array.isArray(sceneSource.present)
        ? sceneSource.present.join(' · ')
        : (sceneSourcePresent || '')
      const viewpointName = storyViewpoint ? cardNameOf(storyViewpoint) : '—'
      const activeBinding = bindingForStory(currentStoryId)
      const presetMismatch = Boolean(
        sessionPreset && sessionPreset.available && status
        && sessionPreset.preset && sessionPreset.preset !== status.presetId,
      )
      const stateVersion = storyDetail && storyDetail.state ? storyDetail.state.version : null
      const snapshotCount = storyDetail && typeof storyDetail.snapshots === 'number' ? storyDetail.snapshots : 0

      // M10-1.5 · 素材归属：封面 / 场景按 storyId、肖像按视角卡 id 精确匹配。
      // 场景图额外要求场景已确认（有明确地点或时间），避免用通用背景暗示已有地点。
      const sceneConfirmed = Boolean(sceneLocation || sceneTime)
      const coverSrc = assetFor('cover', currentStoryId)
      const portraitSrc = assetFor('portrait', storyViewpoint)
      const sceneSrc = sceneConfirmed ? assetFor('scene', currentStoryId) : ''

      // 左栏：故事与视角。常用操作直接可见，工程诊断全部收进抽屉。
      const storyRail = h('aside', { className: 'rplab-side sekai-rail' },
        // 无归属封面时不渲染占位块，也不显示「可替换」提示（避免暗示该有图）。
        coverSrc
          ? h(SekaiImage, { src: coverSrc, className: 'sekai-cover', alt: '故事封面' })
          : null,
        h('div', { className: 'sekai-value' }, currentStoryTitle),
        h('div', { className: 'sekai-label' }, storyDetail && storyDetail.story
          ? `${modeNameOf(storyDetail.story.mode)} · 第三场 · ${storyDetail.story.branchOf ? '分支' : '进行中'}`
          : '尚未选择故事'),
        h('div', { className: 'sekai-card-hr' }),
        h('div', { className: 'sekai-card-head' },
          h('span', null, '我的故事  /  STORIES'),
          h('button', { className: 'rplab-collapse', onClick: () => openDrawer('story') }, '新建')),
        stories.length === 0
          ? h('div', { className: 'sekai-empty' }, '还没有故事。点「新建」创建第一个。')
          : null,
        stories.map(story => {
          const binding = bindingForStory(story.id)
          return h(React.Fragment, { key: story.id }, h('button', {
            className: `rplab-story${story.id === currentStoryId ? ' active' : ''}`,
            onClick: () => openStory(story.id),
            disabled: busy,
          },
          h('span', { style: { fontSize: 12, fontWeight: 560 } }, story.title),
          h('span', { className: 'rplab-muted' }, binding ? `已绑定 ${shortId(binding.sessionId)}` : '未绑定会话')),
          binding && h('button', {
            className: 'rplab-btn',
            disabled: busy,
            'aria-label': `在原生聊天打开 ${story.title}`,
            onClick: () => openNativeStory(story.id, binding.sessionId),
          }, '在原生聊天打开'))
        }),
        h('div', { className: 'sekai-card-hr' }),
        h('div', { className: 'sekai-card-head' }, h('span', null, '视角  /  VIEWPOINT')),
        h('div', { className: 'sekai-value' }, viewpointName),
        h('div', { className: 'sekai-label' }, storyDetail && storyDetail.story
          ? `${storyCardIds.length} 位在场角色 · 视角不是玩家控制权`
          : '打开故事后显示'),
        h('button', { className: 'rplab-collapse', onClick: () => openDrawer('story') }, '切换视角 ›'),
        h('div', { className: 'sekai-card-hr' }),
        h('div', { className: 'sekai-card-head' }, h('span', null, '故事工具  /  TOOLS')),
        h('button', { className: 'rplab-btn', onClick: () => openDrawer('story') }, '设置与高级'),
        h('div', { className: 'sekai-label', style: { lineHeight: 1.7 } },
          '场景 / 世界 / 记忆 / 认知 · Fork · Resume · Inspector'),
      )

      // 中栏：有归属场景图时是横幅，无图时自然退化为精简标题区。
      // 不为了填满空白而增加装饰；章节 / 场景信息仍完整保留。
      const storyMetaLine = [sceneTime, sceneLocation].filter(Boolean).join('　') +
        (viewpointName && viewpointName !== '—' ? `　·　视角 ${viewpointName}` : '')
      const sceneBanner = sceneSrc
        ? h('div', { className: 'sekai-scene' },
            h(SekaiImage, { src: sceneSrc, className: 'sekai-scene-img', alt: '当前场景' }),
            h('div', { className: 'sekai-scene-veil' }),
            h('div', { className: 'sekai-scene-inner' },
              h('div', { className: 'sekai-scene-over' }, 'CURRENT SCENE  ·  此刻'),
              h('div', { className: 'sekai-scene-title' }, currentStoryTitle),
              h('div', { className: 'sekai-scene-meta' },
                [sceneTime, sceneLocation, viewpointName && viewpointName !== '—' ? `视角 ${viewpointName}` : '']
                  .filter(Boolean).join('　·　') || '选择故事后显示此刻状态'),
            ),
          )
        : h('div', { className: 'sekai-titlebar' },
            h('div', { className: 'sekai-scene-over' }, '此刻  ·  CURRENT STORY'),
            h('div', { className: 'sekai-scene-title' }, currentStoryTitle),
            storyMetaLine ? h('div', { className: 'sekai-scene-meta' }, storyMetaLine) : null,
          )

      const mainStage = h('main', { className: 'rplab-main sekai-main' },
        sceneBanner,
        h('div', { className: 'sekai-paper' },
          // 真实发生的拒绝 / 异常 / 配置错误始终明确展示，不隐藏、不变成模型正文。
          error ? h('div', { className: 'rplab-error', style: { margin: '6px auto 0', maxWidth: 800 } }, error) : null,
          warnings.length > 0 ? h('div', { className: 'rplab-warnings', style: { margin: '6px auto 0', maxWidth: 800 } },
            warnings.map(warning => h('div', { key: warning.code, className: 'rplab-warning' },
              h('b', null, warning.code),
              warning.message,
              warning.evidence ? h('span', { className: 'rplab-muted' }, ` · ${warning.evidence}`) : null)),
            h('div', null, h('button', { className: 'rplab-btn', onClick: () => setWarnings([]) }, '忽略警告')),
          ) : null,
          sessionBanner,
          prose,
        ),
        h('div', { className: 'sekai-composer' },
          composer,
          h('div', { className: 'sekai-composer-tabs' },
            h('button', { className: 'rplab-collapse', onClick: () => openDrawer('scene') }, '场景'),
            h('button', { className: 'rplab-collapse', onClick: () => openDrawer('scene') }, '世界'),
            h('button', { className: 'rplab-collapse', onClick: () => openDrawer('memory') }, '记忆'),
            h('button', { className: 'rplab-collapse', onClick: () => openDrawer('memory') }, '认知'),
            h('span', { style: { marginLeft: 'auto' } }, '记忆 / 认知 / 事实为只读视图'),
          ),
        ),
      )

      // 右栏：以「此刻」为主。人物图只在视角卡有明确素材归属时展示，
      // 不会把某位角色的肖像套到其他视角角色身上。
      const nowPanel = h('aside', { className: 'sekai-right' },
        portraitSrc
          ? h('div', { className: 'sekai-card', style: { padding: 0, overflow: 'hidden' } },
              h('div', { className: 'sekai-portrait-wrap' },
                h(SekaiImage, { src: portraitSrc, className: 'sekai-portrait', alt: '视角角色' })),
              h('div', { style: { padding: '10px 16px 14px', display: 'flex', flexDirection: 'column', gap: 5 } },
                h('div', { className: 'sekai-person-name' }, viewpointName),
                h('div', { className: 'sekai-person-role' }, `视角 · ${storyCardIds.length} 位在场角色`),
              ),
            )
          : null,
        h('div', { className: 'sekai-card' },
          h('div', { className: 'sekai-card-head' }, h('span', null, '此刻  /  NOW')),
          h('div', { className: 'sekai-card-hr' }),
          h('div', { className: 'sekai-label' }, '日期与时间'),
          h('div', { className: 'sekai-value' }, sceneTime || '未设置'),
          h('div', { className: 'sekai-label' }, '地点'),
          h('div', { className: 'sekai-value' }, sceneLocation || '未设置'),
          h('div', { className: 'sekai-label' }, '场景描述'),
          h('div', { className: 'sekai-value-sm' }, [sceneLight, sceneSound].filter(Boolean).join('　/　') || '场景未确认'),
          h('div', { className: 'sekai-label' }, '在场人物'),
          h('div', { className: 'sekai-value-sm' }, presentText || '—'),
          h('div', { className: 'sekai-label' }, '当前视角'),
          h('div', { className: 'sekai-value-sm' }, viewpointName === '—' ? '未选择' : viewpointName),
        ),
        h('div', { className: 'sekai-card' },
          h('div', { className: 'sekai-card-head' }, h('span', null, '会话  /  SESSION')),
          h('div', { className: 'sekai-card-hr' }),
          h('div', { className: 'sekai-value-sm' }, activeBinding
            ? '已绑定推演会话'
            : '未绑定会话：规则不注入'),
          // preset 不符是「实际发生的配置错误」，在此明确显示，不隐藏。
          presetMismatch
            ? h('div', { className: 'rplab-error', style: { marginTop: 2 } }, '会话预设不符：推演规则不会注入')
            : null,
        ),
        h('div', { className: 'sekai-card' },
          h('div', { className: 'sekai-card-head' }, h('span', null, '面板  /  PANELS')),
          h('div', { className: 'sekai-card-hr' }),
          h('button', { className: 'rplab-btn', onClick: () => openDrawer('scene') }, '场景与世界'),
          h('div', { className: 'sekai-label' }, '记忆 / 认知 / 事实为只读视图'),
        ),
      )

      // 高级设置抽屉：原有全部编辑器与事实层视图整体收纳，功能不删减。
      // M10-2 按用途分四组，只做显示切换——所有控件始终留在 DOM 中，
      // 未保存的草稿、读写权限与冻结接口回调都不受影响。
      const drawerTabs = [
        { id: 'story', label: '角色与状态' },
        { id: 'scene', label: '场景与世界' },
        { id: 'memory', label: '记忆与认知' },
        { id: 'diag', label: '高级信息' },
      ]
      const drawerNav = h('nav', { className: 'sekai-drawer-tabs', 'aria-label': '故事管理分区' },
        drawerTabs.map(tab => h('button', {
          key: tab.id,
          className: drawerTab === tab.id ? 'active' : '',
          'aria-pressed': drawerTab === tab.id,
          onClick: () => setDrawerTab(tab.id),
          'data-section': unified ? tab.id : undefined,
        }, unified && h(SectionGlyph, { section: tab.id }), tab.label)))
      const advancedDrawer = sidebarOpen
        ? h('div', { className: managementOnly ? 'sekai-drawer sekai-detail-grid' : 'sekai-drawer', 'data-tab': drawerTab },
            !managementOnly && h('div', { className: 'sekai-drawer-head' },
              h('span', null, '高级设置 · 四组'),
              h('button', { className: 'rplab-btn rplab-collapse', onClick: () => setSidebarOpen(false) }, '关闭 ›')),
            drawerNav,
            h(managementOnly ? 'div' : React.Fragment, managementOnly ? { className: 'sekai-detail-content' } : null,
            !managementOnly && h('div', { className: 'sekai-group-intro', 'data-sekai-group': 'story' },
              '故事操作 · 创建、视角、在场人物、状态原文和当前状态分支。'),
            h('div', { className: 'sekai-group-intro', 'data-sekai-group': 'scene' },
              '查看已保存的场景，按需调整世界时间或补充地点资料。'),
            h('div', { className: 'sekai-group-intro', 'data-sekai-group': 'diag' },
              '在这里创建分支，或按需检查会话和规则。'),
            h('details', { className: 'rplab-card sekai-runtime sekai-detail', 'data-sekai-group': 'diag' },
              h('summary', null, '规则与运行状态'),
              h('div', { className: 'rplab-fact-meta' }, ruleInfo ? `规则包 ${ruleInfo.name} · ${ruleInfo.version}` : '规则包加载中'),
              h('div', { className: 'rplab-fact-meta' }, stateVersion !== null
                ? `state v${stateVersion} · ${snapshotCount} 个快照（无恢复入口）`
                : '状态源等待就绪'),
              h('div', { className: 'rplab-fact-meta' }, status ? `preset ${status.presetId}` : 'preset —'),
              h('div', { className: 'rplab-fact-meta' }, sessionPreset && sessionPreset.available
                ? `会话预设 ${sessionPreset.preset}`
                : '会话预设未就绪'),
              h('div', { className: 'rplab-badges', style: { marginTop: 4 } }, badges),
            ),
            h('details', { className: 'rplab-card sekai-runtime sekai-detail', 'data-sekai-group': 'diag' },
              h('summary', null, '绑定详情'),
              h('div', { className: 'rplab-fact-meta' }, currentStoryId ? `当前故事 ${shortId(currentStoryId)}` : '当前故事未选择'),
              h('div', { className: 'rplab-fact-meta' }, activeBinding ? `已绑定会话 ${shortId(activeBinding.sessionId)}` : '未绑定会话：规则不注入'),
              h('div', { className: 'rplab-fact-meta' }, sessionId ? `当前会话 ${shortId(sessionId)}` : '当前会话未就绪'),
              presetMismatch
                ? h('div', { className: 'rplab-error' }, '会话预设不符：推演规则不会注入')
                : null,
            ),
            error || warnings.length > 0
              ? h('div', { className: 'rplab-card sekai-runtime', 'data-sekai-group': 'diag' },
                  h('div', { className: 'rplab-fact-meta' }, '当前运行信息  /  LIVE ERRORS'),
                  error ? h('div', { className: 'rplab-error' }, error) : null,
                  warnings.length > 0
                    ? h('div', { className: 'rplab-warnings' }, warnings.map(warning => h('div', {
                        key: warning.code, className: 'rplab-warning',
                      }, h('b', null, warning.code), warning.message)))
                    : null,
                )
              : null,
            h('details', { className: 'rplab-card sekai-runtime sekai-detail', 'data-sekai-group': 'diag' },
              h('summary', null, '使用须知'),
              h('div', { className: 'sekai-notes' },
                '已知运行限制（尚未发生的风险，SEKAI 无法自动检测或自动阻断）：压缩后的历史摘要可能携带旧事实；热停用后不应继续向旧绑定会话发送。需要严格隔离时应另建无历史继承的会话。'),
              h('div', { className: 'sekai-notes' },
                '可在此核对分支与绑定信息。打开原会话可继续已有故事；状态快照供诊断使用。'),
              h('details', { className: 'rplab-body-cards' },
                h('summary', null, '工具与扩展'),
                h('p', null, '在 DSH 设置中选择模型和工具权限，模板请在「系统提示词注入」为 roleplay-lab 指定。压缩会话与日志位于「bili设置」。技能由宿主配置。')),
            ),
            sidebar))
        : null

      if (unified) {
        const current = storyDetail?.story
        const visibleStory = current?.id === requestedStoryId ? current : null
        const choice = requestedStoryId ?? ''
        const cannotNavigate = leavingBlocked || Boolean(activeStoryOperationRef.current)
        const modeName = story => modeOptions.find(mode => mode.id === story.mode)?.name ?? story.mode
        const storyStatus = (story, binding) => !binding ? '未绑定会话' : story.lastTurnId ? '已有推演记录' : '已绑定会话'
        const selectStory = id => {
          if (cannotNavigate || (id === currentStoryId && storyDetail && id === requestedStoryId)) return
          focusPrologueRef.current = null
          void openStory(id, undefined)
        }
        const place = sceneSource.location
        const listedStory = stories.find(story => story.id === visibleStory?.id)
        const incompleteJourney = Boolean(visibleStory?.journeyLaunch && !listedStory?.lastTurnId && !visibleStory?.lastTurnId)
        const resume = async () => {
          if (!incompleteJourney) {
            if (activeBinding) await openNativeStory(visibleStory.id, activeBinding.sessionId)
            else await startUnboundStory(visibleStory.id)
            return
          }
          if (createLock.current) return
          createLock.current = true
          setBusy(true)
          setError(null)
          try {
            const statusBody = status ?? await refreshList()
            const workspaceId = journeyWorkspaceId(statusBody.cwd)
            const saved = await api('/stories/' + encodeURIComponent(visibleStory.id) + '/journey', jsonWrite('POST', { workspaceId }))
            await openBoundNativeStory(saved.storyId, saved.sessionId, new AbortController().signal, { ...saved, retry: true })
          } catch (failure) { setError(explainError(failure.message || failure)) }
          finally { createLock.current = false; setBusy(false) }
        }
        return h('div', { className: 'sekai-unified' },
          h('header', { className: 'sekai-unified-head' },
            h('div', null, h('h2', { tabIndex: -1 }, workspaceView === 'journey' ? '开始旅程' : '故事世界'),
              workspaceView === 'stories' && status && h('p', null, stories.length + ' 个故事')),
            h('div', { className: 'sekai-action-row' },
              workspaceView !== 'journey' && h('button', { type: 'button', className: 'rplab-btn', disabled: cannotNavigate,
                onClick: () => setWorkspaceView('journey') }, '开始旅程'),
              h('button', { type: 'button', className: 'rplab-btn', 'aria-pressed': workspaceView === 'stories',
                onClick: () => setWorkspaceView('stories'), disabled: cannotNavigate }, '我的故事'),
              h('button', { type: 'button', className: 'rplab-btn', 'aria-expanded': archiveOpen,
                'aria-controls': 'sekai-story-archive', onClick: toggleArchive, disabled: archiveLoading }, '已归档'))),
          error && h('p', { className: 'rplab-error', role: 'alert' }, error),
          h(JourneyForm, { visible: workspaceView === 'journey', blocked: cannotNavigate,
            onStart: startJourney }),
          archiveNotice && h('p', { role: 'status', className: 'sekai-save-status', 'data-saved': true }, archiveNotice),
          archiveOpen && h('section', { id: 'sekai-story-archive', className: 'rplab-card sekai-card-library', 'aria-label': '已归档故事', 'aria-busy': archiveLoading },
            archiveLoading ? h('p', { role: 'status' }, '正在读取归档…') : archiveRows.length
              ? h('ul', { className: 'sekai-archive-list' }, archiveRows.map(row => h('li', { key: row.id, className: 'sekai-action-row' },
                h('strong', null, row.title),
                h('div', { className: 'sekai-action-row' },
                  !row.purgePending && h('button', { type: 'button', className: 'rplab-btn', disabled: cannotNavigate, onClick: () => restoreArchived(row),
                    'aria-label': '恢复故事：' + row.title }, '恢复故事'),
                  h('button', { type: 'button', className: 'rplab-btn', disabled: cannotNavigate, onClick: () => purgeArchived(row, false),
                    'aria-label': '仅删除 SEKAI 资料：' + row.title }, '仅删 SEKAI 资料'),
                  h('button', { type: 'button', className: 'rplab-btn sekai-purge', disabled: cannotNavigate, onClick: () => purgeArchived(row, true),
                    'aria-label': '删除 SEKAI 资料及原生对话：' + row.title }, row.deletionJob ? '重试删除故事及对话' : '删除故事及原生对话')))))
              : h('p', { className: 'rplab-muted' }, '还没有已归档的故事。')),
          h(OfficialForkPanel, { sessionId: props.target?.sessionId ?? null, disabled: cannotNavigate, onError: setError, onNotice: setArchiveNotice }),
          h('div', { className: 'sekai-unified-grid', hidden: workspaceView !== 'stories' },
            stories.length > 0 && h('nav', { className: 'sekai-story-nav', 'aria-label': '故事' },
              h('label', { className: 'sekai-story-picker' }, '选择故事',
                h('select', { value: choice, onChange: event => selectStory(event.target.value), disabled: cannotNavigate },
                  !choice && h('option', { value: '', disabled: true }, '请选择故事'),
                  stories.map(story => h('option', { key: story.id, value: story.id }, story.title)))),
              h('ul', { className: 'sekai-story-menu' }, stories.map(story => {
                const binding = bindingForStory(story.id)
                return h('li', { key: story.id },
                  h('button', { className: 'sekai-story-choice', onClick: () => selectStory(story.id),
                    'data-story-id': story.id, 'aria-current': choice === story.id ? 'true' : undefined, disabled: cannotNavigate },
                    h('strong', null, story.title),
                    h('span', { className: 'sekai-story-meta' },
                      h(StoryChip, { tone: story.mode }, modeName(story)),
                      h(StoryChip, { tone: binding ? 'bound' : undefined }, storyStatus(story, binding)))))
              }))),
            h('section', { className: 'sekai-unified-detail', hidden: archiveOpen || undefined, 'aria-label': '故事详情', 'aria-busy': storyLoading || undefined },
              !status && !error && h('p', { role: 'status', className: 'sekai-story-empty' }, '正在读取故事…'),
              status && !stories.length && h(EmptyStories, { onCreate: () => setWorkspaceView('journey'), disabled: cannotNavigate }),
              storyLoading && !visibleStory && h('p', { role: 'status', className: 'sekai-story-empty' }, '正在读取故事详情…'),
              !storyLoading && choice && !visibleStory && h('button', { className: 'rplab-btn', onClick: () => selectStory(choice) }, '重新读取故事详情'),
              visibleStory && h(React.Fragment, null,
                h('div', { key: visibleStory.id, className: 'sekai-story-identity' },
                  h('div', null, h('h3', null, visibleStory.title),
                    h('p', { className: 'sekai-story-meta' },
                      h(StoryChip, { tone: visibleStory.mode }, modeName(visibleStory)),
                      storyViewpoint && h(StoryChip, null, '主视角 ' + cardNameOf(storyViewpoint)),
                      h(StoryChip, { tone: activeBinding ? 'bound' : undefined }, activeBinding ? '已绑定会话' : '未绑定会话'),
                      place && h(StoryChip, null, place),
                      (visibleStory.branchOf || visibleStory.nativeForkOf) && h(StoryChip, null, '分支'))),
                  h('button', { className: 'rplab-btn primary sekai-resume', onClick: resume, disabled: cannotNavigate },
                    incompleteJourney ? '继续／重试开局' : activeBinding && (listedStory?.lastTurnId ?? visibleStory.lastTurnId) ? '继续推演' : '开始推演')),
                h('div', { className: 'sekai-story-meta sekai-story-actions' },
                  h('button', { type: 'button', className: 'rplab-btn', onClick: branchStory,
                    disabled: cannotNavigate || !activeBinding || view.running || branchBoundary?.data?.storyId !== currentStoryId || !!branchBoundary?.data?.rewind }, '从当前状态创建分支'),
                  (visibleStory.branchOf || visibleStory.nativeForkOf) && h('button', { type: 'button', className: 'rplab-btn',
                    onClick: () => selectStory(visibleStory.branchOf ?? visibleStory.nativeForkOf) }, '查看父故事'),
                  h('button', { type: 'button', className: 'rplab-btn', disabled: cannotNavigate, onClick: archiveSelectedStory }, '归档故事')),

                h('p', { role: 'status', className: 'sekai-save-status', 'data-saved': !!savedNotice },
                  saving || switchingMode || switchingViewpoint || worldSaving ? '正在保存…' : savedNotice),
                dirty && h('p', { className: 'rplab-dirty', role: 'status' }, '有未保存修改'),
                h(MaterialAdoptionPanel, { storyId: visibleStory.id, sessionId: activeBinding?.sessionId, disabled: cannotNavigate || !activeBinding,
                  confirmAction, onChanged: async () => { await refreshList(); await openStory(visibleStory.id, activeBinding.sessionId, { confirmed: true, bindIfMissing: false }) }, onError: setError }),
                advancedDrawer))))
      }

      // Test hook boundary: keep these management callbacks inspectable without rendering UI.
      if (managementOnly) {
        const returnToWorkbench = async () => {
          if (!leavingBlocked && await confirmDiscard()) setOverlayOpen(false)
        }
        return h('div', { className: 'rplab-manager', 'aria-busy': busy || undefined },
          h('div', { className: 'sekai-page-head' },
            h('h2', { ref: pageHeading, tabIndex: -1 }, '开始旅程'),
            h('button', { className: 'rplab-btn', disabled: leavingBlocked, onClick: returnToWorkbench }, '返回工作台')),
          error && h('p', { className: 'rplab-error', role: 'alert' }, error),
          h(JourneyForm, { visible: true, blocked: leavingBlocked, onStart: startJourney }))
      }

      return h('div', { className: 'rplab-root' },
        h(WorkbenchStyles),
        storyRail,
        mainStage,
        nowPanel,
        advancedDrawer,
      )
    }

    // ── 全屏工作台：overlay 宿主 ───────────────────────────────────────────
    function trapModalTab(event) {
      if (event.key !== 'Tab') return
      const dialog = event.currentTarget
      const controls = [...dialog.querySelectorAll('button, input, select, textarea, summary, a[href], [tabindex]')]
        .filter(node => node.closest('dialog') === dialog && node.tabIndex >= 0 &&
          !node.matches(':disabled') && node.getClientRects().length && getComputedStyle(node).visibility !== 'hidden')
      const first = controls[0]
      const last = controls.at(-1)
      if (first && (event.shiftKey ? document.activeElement === first : document.activeElement === last)) {
        event.preventDefault()
        const next = event.shiftKey ? last : first
        next.focus()
      }
    }

    function ActionConfirmation({ request, onResult }) {
      const modal = useRef(null)
      const cancel = useRef(null)
      useEffect(() => {
        const dialog = modal.current
        dialog.showModal()
        cancel.current.focus()
        return () => { if (dialog.open) dialog.close() }
      }, [])
      return h('dialog', { ref: modal, className: 'sekai-confirm', 'aria-label': request.title,
        onCancel: event => { event.preventDefault(); onResult(false) }, onKeyDown: trapModalTab },
        h('h2', null, request.title),
        h('p', null, request.message),
        h('div', { className: 'sekai-page-actions' },
          h('button', { className: 'rplab-btn', ref: cancel, onClick: () => onResult(false) }, '取消'),
          h('button', { className: 'rplab-btn primary', onClick: () => onResult(true) }, request.label)))
    }

    function WorkbenchOverlay() {
      const open = useOverlayOpen()
      return h(React.Fragment, null, h(UnifiedWorkbenchSurface),
        open && h(WorkbenchDialog, { target: overlayTarget }))
    }

    function useWorkbenchConfirmation(fallback) {
      const [request, setRequest] = useState(null)
      const pending = useRef(null)
      const confirmAction = useCallback((title, message, label = '确认作废') => {
        if (pending.current) return Promise.resolve(false)
        return new Promise(resolve => {
          pending.current = { resolve, previous: document.activeElement }
          setRequest({ title, message, label })
        })
      }, [])
      const finishConfirm = result => {
        const current = pending.current
        if (!current) return
        pending.current = null
        setRequest(null)
        current.resolve(result)
        requestAnimationFrame(() => {
          if (current.previous?.isConnected && current.previous.getClientRects().length && !current.previous.matches(':disabled')) {
            current.previous.focus()
          } else {
            fallback()?.focus()
          }
        })
      }
      useEffect(() => () => pending.current?.resolve(false), [])
      return { request, pending, confirmAction, finishConfirm }
    }

    function WorkbenchDialog({ target }) {
      const [dirty, setDirty] = useState(false)
      const [busy, setBusy] = useState(false)
      const modal = useRef(null)
      const closeButton = useRef(null)
      const { request, pending, confirmAction, finishConfirm } = useWorkbenchConfirmation(() => closeButton.current)
      useEffect(() => {
        const dialog = modal.current
        const previous = document.activeElement
        dialog.showModal()
        closeButton.current.focus()
        return () => {
          if (dialog.open) dialog.close()
          if (previous?.isConnected && !previous.closest('[role="dialog"]')) previous.focus()
        }
      }, [])
      const requestClose = async () => {
        if (busy) return
        if (dirty && !(await confirmAction('关闭工作台？', '当前草稿有未保存修改，关闭将丢弃这些修改。', '丢弃并关闭'))) return
        setOverlayOpen(false)
      }
      const managementOnly = target?.management === true
      return h('dialog', { ref: modal, className: managementOnly ? 'rplab-overlay sekai-management-overlay' : 'rplab-overlay',
        'aria-label': managementOnly ? '故事世界' : '旧版推演工作台',
        onCancel: event => {
          event.preventDefault()
          if (event.target === modal.current && !pending.current) void requestClose()
        },
        onKeyDown: event => { if (event.target.closest('dialog') === modal.current) trapModalTab(event) } },
        h(WorkbenchStyles),
        h('div', { className: managementOnly ? 'rplab-overlay-shell rplab-manager-shell' : 'rplab-overlay-shell' },
          h('header', { className: 'sekai-modal-head' },
            h('strong', null, managementOnly ? '故事世界' : '旧版推演工作台'),
            h('button', { className: 'rplab-btn rplab-close', ref: closeButton, onClick: requestClose, disabled: busy }, '关闭')),
          h(Workbench, { onDirtyChange: setDirty, onBusyChange: setBusy, target, confirmAction })),
        request && h(ActionConfirmation, { key: request.title, request, onResult: finishConfirm }))
    }

    // ── 设置页启动器（工作台已迁移到全屏 overlay） ─────────────────────────
    function WorkbenchLauncher(props) {
      const creating = useRef(false)
      const [openingStandard, setOpeningStandard] = useState(false)
      const [standardError, setStandardError] = useState('')
      const openStandard = async () => {
        if (creating.current) return
        creating.current = true
        setOpeningStandard(true)
        setStandardError('')
        try {
          const { phase, items } = workspacesFace.list.getSnapshot()
          const { byId } = sessionsFace.list.getSnapshot()
          const current = Object.keys(byId).find(id => (byId[id].retainedBy?.mainView ?? 0) > 0)
          const workspace = items.find(item => item.sessionIds.includes(current)) ?? items[0]
          if (phase !== 'ready' || !workspace) throw new Error('工作区尚未就绪，请先打开工作区。')
          // Omitting sessionId makes the public host API mint a fresh Session.
          const sessionId = await sessionsFace.create({ workspaceId: workspace.workspaceId, agentPreset: 'standard' })
          if (typeof sessionId !== 'string' || !sessionId) throw new Error('宿主未返回新会话标识。')
          uiWorkspaceFace.openSession(sessionId)
          props?.close?.()
        } catch (error) {
          setStandardError(error instanceof Error ? error.message : String(error))
        } finally {
          creating.current = false
          setOpeningStandard(false)
        }
      }
      const launch = target => {
        props?.close?.()
        showWorkbench(target)
      }
      return h('div', { className: 'rplab-launcher' },
        h(WorkbenchStyles),
        h('section', { className: 'rplab-launcher-card' },
          h('h2', { className: 'rplab-launcher-title' }, '故事世界'),
          h('p', { className: 'rplab-muted' }, 'DSH Sekai Simulator v1.0'),
          h('button', { className: 'rplab-btn primary', onClick: () => launch({ management: true }) }, '打开故事世界')),
        h('section', { className: 'rplab-launcher-card' },
          h('h2', { className: 'rplab-launcher-title' }, '普通会话'),
          h('p', null, '从这里创建独立 standard 会话。DSH 全局「新会话」可能复用尚未首发的故事会话。'),
          h('button', { className: 'rplab-btn', onClick: openStandard, disabled: openingStandard },
            openingStandard ? '正在创建普通会话…' : '新建独立标准会话'),
          standardError && h('p', { role: 'alert' }, standardError)),
        h('p', { className: 'sekai-owned-settings' }, '叙事模板由「系统提示词注入」管理，界面外观由 Claude Style 管理。'))
    }

    const WORKBENCH_PANEL = 'roleplay-lab.workbench'

    const sectionGlyphs = {
      story: 'M8 7.5a2.1 2.1 0 1 0 0-4.2 2.1 2.1 0 0 0 0 4.2ZM4 12.8V12a4 4 0 0 1 8 0v.8',
      scene: 'M2 12.8h12L9.5 6.6l-2.4 3.2-1.5-1.9L2 12.8Zm2.6-7.1a1 1 0 1 0 0-2 1 1 0 0 0 0 2Z',
      memory: 'M3.2 4.1h6.2l3.4 3v5.6H3.2V4.1Zm6.2 0v3h3.4M5.3 8.7h2.3m-2.3 2h5.2',
      diag: 'M2.5 4.5h11m-7.9-1.6v3.2m-3.1 2h11m-3.8-1.6v3.2m-7.2 2h11m-7.9-1.6v3.2',
    }

    function SectionGlyph({ section }) {
      return h('svg', { className: 'sekai-section-glyph', width: 14, height: 14,
        viewBox: '0 0 16 16', 'aria-hidden': true, focusable: 'false', fill: 'none' },
        h('path', { d: sectionGlyphs[section], stroke: 'currentColor', strokeWidth: 1.25,
          strokeLinecap: 'round', strokeLinejoin: 'round' }))
    }

    function StoryChip({ tone, children }) {
      return h('span', { className: 'sekai-story-chip', 'data-tone': tone }, children)
    }

    function EmptyStories({ onCreate, disabled }) {
      return h('div', { className: 'sekai-story-empty sekai-empty-stories' },
        h('span', { className: 'sekai-empty-book' }, h(BookMark, { size: 24 })),
        h('div', null, h('h3', null, '还没有故事。'),
          h('p', null, '新建故事后，可以设定角色、主视角和开场。')),
        h('button', { className: 'rplab-btn', onClick: onCreate, disabled }, '开始旅程'))
    }

    function BookMark({ size, sidebar = false }) {
      return h('svg', { className: sidebar ? 'sekai-entry-mark' : undefined,
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true, focusable: 'false' },
        sidebar && h('style', null, `
          ${brandPalette}
          .sekai-entry-mark { display: block; flex: none; }
          .sekai-entry-mark .sekai-book-star { transform-origin: 12px 4.9px; transition: transform 150ms ease, fill 150ms ease; }
          :is(button, a, [role="button"], [role="tab"]):is(:hover, :focus-visible) .sekai-entry-mark .sekai-book-star {
            transform: translateY(-.6px) scale(1.06); fill: var(--sekai-brand);
          }
          :is([aria-selected="true"], [aria-current="page"], [data-active="true"], [data-state="active"]) .sekai-entry-mark .sekai-book-star { fill: var(--sekai-brand); }
          @media (prefers-reduced-motion: reduce) {
            .sekai-entry-mark .sekai-book-star { transition: none; transform: none !important; }
          }
        `),
        h('path', { d: 'M12 11.6C9.3 9.4 6 8.9 2.8 9.9v9.5c3.2-1 6.5-.5 9.2 1.7 2.7-2.2 6-2.7 9.2-1.7V9.9c-3.2-1-6.5-.5-9.2 1.7Zm0 0v9.5',
          stroke: 'currentColor', strokeWidth: 1.85, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        h('path', { className: 'sekai-book-star', d: 'M12 1.5 13 3.8 15.4 4.9 13 6 12 8.3 11 6 8.6 4.9 11 3.8Z', fill: 'currentColor' }))
    }

    function WorkbenchIcon({ size = 18 }) {
      return h(BookMark, { size, sidebar: true })
    }

    function WorkbenchPanel() {
      const anchor = useRef(null)
      React.useLayoutEffect(() => {
        const node = anchor.current
        panelHost = node
        notifyPanel()
        return () => {
          if (panelHost === node) {
            panelHost = null
            notifyPanel()
          }
        }
      }, [])
      return h('div', { ref: anchor, className: 'sekai-workbench-host' })
    }

    function UnifiedWorkbenchSurface() {
      const host = React.useSyncExternalStore(subscribePanel, () => panelHost, () => null)
      const target = React.useSyncExternalStore(subscribePanel, () => panelTarget, () => null)
      const [root] = useState(() => {
        const node = document.createElement('section')
        node.className = 'sekai-panel sekai-unified-panel'
        node.setAttribute('aria-label', '开启旅程')
        return node
      })
      React.useLayoutEffect(() => {
        if (!host) return
        host.appendChild(root)
        return () => { if (root.parentNode === host) root.remove() }
      }, [host, root])
      const { request, confirmAction, finishConfirm } = useWorkbenchConfirmation(() => root.querySelector('.sekai-unified-head h2'))
      const { createPortal } = require('react-dom')
      return h(React.Fragment, null,
        createPortal(h(React.Fragment, null, h(WorkbenchStyles),
          h(Workbench, { target: unifiedTarget, unified: true, active: !!host, navigation: target, confirmAction })), root),
        request && h(ActionConfirmation, { key: request.title, request, onResult: finishConfirm }))
    }

    const unifiedTarget = { management: true }

    const STORY_TAB = 'roleplay-lab.story'
    const sidebarListeners = new Set()
    const sidebarUrl = (id, metadataOnly) => `/sessions/${encodeURIComponent(id)}/story-sidebar${metadataOnly ? '?availability=1' : ''}`

    function useStorySidebar(sessionId, metadataOnly = false, poll = true, active = true) {
      const [result, setResult] = useState(null)
      const refreshRef = useRef(null)
      useEffect(() => {
        if (!sessionId || !active) return undefined
        let pending
        let mounted = true
        const load = async (invalidate = false) => {
          if (pending && !invalidate) return
          pending?.abort()
          if (invalidate && poll) setResult(null)
          const controller = new AbortController()
          pending = controller
          try {
            const data = await api(sidebarUrl(sessionId, metadataOnly), { signal: controller.signal })
            if (mounted && !controller.signal.aborted && data.sessionId === sessionId && data.storyId) {
              setResult({ sessionId, data })
            }
          } catch (error) {
            if (mounted && !controller.signal.aborted) setResult(previous => ({
              sessionId, error, data: !poll && previous?.sessionId === sessionId ? previous.data : undefined,
            }))
          } finally {
            if (pending === controller) pending = null
          }
        }
        const invalidate = () => { void load(true) }
        const interval = poll ? window.setInterval(() => { if (!document.hidden) void load() }, 5000) : null
        sidebarListeners.add(invalidate)
        if (poll) window.addEventListener('focus', invalidate)
        const events = !metadataOnly ? sessionsFace.binding(sessionId)?.session?.eventSource : null
        let lastBoundary = null
        const unsubscribe = events?.subscribe(() => {
          const tail = events.getSnapshot().entries.at(-1)?.event
          if (!tail || tail.seq === lastBoundary) return
          if (tail.type === 'turn/end' || tail.data?.source?.kind === 'dsh-rewind') {
            lastBoundary = tail.seq
            invalidate()
          }
        })
        refreshRef.current = invalidate
        void load()
        return () => {
          mounted = false
          pending?.abort()
          unsubscribe?.()
          sidebarListeners.delete(invalidate)
          window.removeEventListener('focus', invalidate)
          if (interval !== null) window.clearInterval(interval)
          refreshRef.current = null
        }
      }, [sessionId, metadataOnly, poll, active])
      return [result?.sessionId === sessionId ? result : null, () => refreshRef.current?.()]
    }

    const sidebarCss = `
      ${controlsCss}
      .sekai-native-story { box-sizing: border-box; width: 100%; max-width: 500px; margin-inline: auto; padding: 16px clamp(12px, 3%, 20px) 20px; min-width: 0; display: grid; gap: 14px; align-content: start; overflow-wrap: anywhere; }
      .sekai-native-story h2 { font-size: 17px; margin: 0; }
      .sekai-native-story h3 { font-size: 13px; margin: 0 0 7px; }
      .sekai-native-story p { font-size: 12px; margin: 5px 0; line-height: 1.5; }
      .sekai-native-story dl { display: grid; grid-template-columns: 5em minmax(0,1fr); gap: 6px 8px; margin: 0; font-size: 13px; }
      .sekai-native-story dt, .sekai-native-story .sekai-sidebar-meta { opacity: .72; }
      .sekai-native-story dd { margin: 0; }
      .sekai-native-story section, .sekai-native-story details { border-top: 1px solid color-mix(in srgb, currentColor 16%, transparent); padding-top: 11px; }
      .sekai-native-story summary { cursor: pointer; font-size: 13px; }
      .sekai-native-story button { border: 1px solid color-mix(in srgb, currentColor 27%, transparent); border-radius: 6px; padding: 4px 9px; color: var(--sekai-text); background: var(--sekai-surface); cursor: pointer; }
      .sekai-native-story header { display: flex; gap: 8px; justify-content: space-between; align-items: start; }
      .sekai-native-story header button { flex: none; }
      .sekai-native-story .sekai-sidebar-setting { background: var(--sekai-surface); border: 0; border-radius: 8px; padding: 12px; }
      .sekai-native-story .sekai-sidebar-place { display: block; font-size: 15px; }
      .sekai-native-story .sekai-sidebar-actions { display: flex; flex-wrap: wrap; gap: 7px; }
      .sekai-native-story input, .sekai-native-story select { color: inherit; font: inherit; max-width: 100%; }
      .sekai-native-story form { display: grid; gap: 6px; padding-top: 9px; justify-items: start; font-size: 12px; }
      .sekai-native-story form label { display: flex; align-items: center; gap: 6px; }
      .sekai-native-story [role="alert"] { border-inline-start: 3px solid var(--sekai-error); padding-inline-start: 8px; }
    `

    const worldPhases = [['', '未设定'], ['dawn', '凌晨'], ['morning', '早上'], ['noon', '正午'],
      ['afternoon', '午后'], ['evening', '傍晚'], ['night', '夜里']]

    function worldTimeLabel(time) {
      return [time.date, worldPhases.find(([id]) => id && id === time.phase)?.[1], time.clock].filter(Boolean).join(' · ') || '未设定'
    }

    function TimeEditor({ data, onSaved, onDirtyChange, onBusyChange, blocked }) {
      const initial = data.saved.world.time
      const [time, setTime] = useState(initial)
      const [saving, setSaving] = useState(false)
      const [error, setError] = useState('')
      const dirty = ['date', 'phase', 'clock'].some(key => (time[key] || '') !== (initial[key] || ''))
      useEffect(() => { onDirtyChange?.(dirty) }, [onDirtyChange, dirty])
      useEffect(() => () => { onDirtyChange?.(false); onBusyChange?.(false) }, [onDirtyChange, onBusyChange])
      const field = key => event => setTime(previous => ({ ...previous, [key]: event.target.value || null }))
      async function save(event) {
        event.preventDefault()
        if (blocked || saving || !dirty) return
        setSaving(true)
        onBusyChange?.(true)
        setError('')
        try {
          const latest = await api(sidebarUrl(data.sessionId, false))
          if (latest.storyId !== data.storyId || latest.saved.world.version !== data.saved.world.version) {
            throw new Error('世界资料已更新，请重新打开编辑区')
          }
          await api(`/stories/${encodeURIComponent(data.storyId)}/world`, {
            method: 'PUT', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ expectedVersion: data.saved.world.version, world: { time: { ...time, mode: time.date ? 'dated' : 'unspecified' } } }),
          })
          onDirtyChange?.(false)
          onSaved?.()
        } catch (failure) {
          setError(failure.message)
        } finally {
          setSaving(false)
          onBusyChange?.(false)
        }
      }
      return h('form', { onSubmit: save, className: 'sekai-world-form' },
        !onSaved && h('p', { className: 'rplab-muted' }, '已保存世界时间：' + worldTimeLabel(initial)),
        h('label', null, '世界日期（可选）', h('input', { type: 'date', disabled: saving, value: time.date ?? '', onChange: field('date') })),
        h('label', null, '世界时段（可选）', h('select',  { value: time.phase ?? '', disabled: saving, onChange: field('phase') },
          worldPhases.map(([id, label]) => h('option', { key: id, value: id }, label)))),
        h('label', null, '世界钟点（可选）', h('input', { type: 'time', disabled: saving, value: time.clock ?? '', onChange: field('clock') })),
        h('button', { type: 'submit', className: 'rplab-btn', disabled: blocked || saving || !dirty }, saving ? '正在保存…' : '保存世界时间'),
        error && h('p', { role: 'alert' }, error))
    }

    function StoryPane({ sessionId, useTabInfo }) {
      const { tab } = useTabInfo()
      return tab.visible ? h(StoryPaneBody, { key: sessionId, sessionId, tab }) : null
    }

    function StoryPaneBody({ sessionId, tab }) {
      const [result, refresh] = useStorySidebar(sessionId)
      useEffect(() => {
        if (result?.error?.status === 404) tab.actions.close()
      }, [result?.error, tab.actions])
      const data = result?.data
      const button = (label, onClick) => h('button', { type: 'button', onClick }, label)
      if (!data) return h('div', { className: 'sekai-native-story' }, h('style', null, sidebarCss),
        h('p', { role: result?.error ? 'alert' : 'status' }, result?.error ? '故事资料暂不可用' : '正在读取已保存的故事资料…'),
        result?.error && button('重试', refresh))
      const { saved, observed, rewind } = data
      const { scene, world, viewpoint } = saved
      const pairs = rows => h('dl', null, rows.map(([label, value]) =>
        h(React.Fragment, { key: label }, h('dt', null, label), h('dd', null, value || '未设定'))))
      const management = (tabName, focus) => showWorkbench({ storyId: data.storyId, sessionId, tabName, focus })
      return h('article', { className: 'sekai-native-story', 'data-story-id': data.storyId },
        h('style', null, sidebarCss),
        h('header', null, h('h2', null, saved.title), button('刷新', refresh)),
        rewind && h('div', { role: 'alert' },
          h('strong', null, '聊天历史已回退，当前会话已停止推演'),
          h('p', null, 'SEKAI 账本保留原轮次。现有分支无法验证回退切点。'),
          button('查看故事记录', () => management('memory'))),
        h('section', { className: 'sekai-sidebar-setting', 'aria-label': '已保存的时间与地点' },
          h('h3', null, '时间与地点'),
          h('strong', { className: 'sekai-sidebar-place' }, scene.location || world.place || '地点未设定'),
          h('p', { className: 'sekai-sidebar-meta' }, [world.city, world.area].filter(Boolean).join(' · ') || '城市与区域未设定'),
          h('p', null, [world.time.date, world.weekday].filter(Boolean).join(' · ') || '故事日期未设定'),
          h('p', null, [world.phaseLabel, world.time.clock, world.time.label].filter(Boolean).join(' · ') || '时段未设定'),
          world.status === 'invalid' && h('p', { role: 'status' }, '已保存的世界资料无法解析'),
          world.ambiguousPlace && h('p', { role: 'status' }, '地点匹配存在歧义，城市与区域暂未确认。'),
          world.temporalAnchorActive === false && h('p', { role: 'status' }, '作者已推进时间，上次保存的时间锚点已失效。')),
        h('section', { 'aria-label': '已保存状态' },
          h('h3', null, '已保存场景'),
          pairs([
            ['场景时间', scene.time], ['光线', scene.light], ['声音', scene.sound],
            ['在场角色', scene.present?.join('、')], ['当前视角', viewpoint?.name],
          ])),
        h('div', { className: 'sekai-sidebar-actions' },
          button('编辑场景', () => management('scene')),
          button('编辑前置剧情', () => management('story', 'prologue'))),
        h('details', null, h('summary', null, '编辑故事时间'),
          h(TimeEditor, { key: `${data.storyId}:${world.version}`, data })),
        h('details', null, h('summary', null, '最近请求的注入证据'),
          observed ? h('div', null,
            h('p', null, `第 ${observed.turn} 轮 · 场景 ${observed.sceneVersion ?? '未确认'} · 世界 ${observed.worldVersion ?? '未确认'}`),
            h('p', { className: 'sekai-sidebar-meta' }, `已保存版本 · 场景 ${scene.version} · 世界 ${world.version}`),
            observed.timeConditionsActive === false && h('p', null, '该请求未沿用旧时间条件。'))
            : h('p', null, '当前没有可核验的请求证据。')),
        h('details', null, h('summary', null, '故事管理'),
          h('p', null, button('打开故事管理', () => management('story'))),
          h('p', null, button('查看事实、认知与记忆', () => management('memory')))))
    }

    function StoryDock({ sessionId }) {
      const [result] = useStorySidebar(sessionId, true)
      if (!result?.data) return null
      return h(React.Fragment, null,
        sidebarRightFace && h('button', { className: 'rplab-btn', type: 'button',
          onClick: () => sidebarRightFace.openTabIn(sessionId, STORY_TAB) }, '故事信息'),
        h('button', { className: 'rplab-btn', type: 'button',
          onClick: () => showWorkbench({ storyId: result.data.storyId, sessionId, tabName: 'story' }) }, '故事管理'),
        h('button', { className: 'rplab-btn', type: 'button',
          onClick: () => showWorkbench({ storyId: result.data.storyId, sessionId, tabName: 'diag' }) }, '故事分支'))
    }

    // ── RP 会话输入栏快捷入口 ──────────────────────────────────────────────
    function RoleplayDock(props) {
      const sessionId = props?.sessionId ?? props?.session?.sessionId ?? props?.session?.id ?? null
      const projected = props && typeof props.useProjection === 'function' ? props.useProjection('agentPreset') : undefined
      const listed = props && typeof props.useSessions === 'function' && sessionId
        ? props.useSessions(state => state.byId && state.byId[sessionId] ? state.byId[sessionId].agentPreset : undefined)
        : undefined
      const preset = typeof projected === 'string' ? projected : listed
      if (preset !== 'roleplay-lab') return null
      return h('div', { className: 'rplab-dock' },
        h(WorkbenchStyles),
        h(StoryDock, { key: sessionId, sessionId }),
        h(OfficialForkPanel, { sessionId, disabled: false, onError: () => {}, onNotice: () => {} }))
    }

    // ── 插件入口 ────────────────────────────────────────────────────────────
    // M10-1.5 真实宿主接入修复：rc.3 客户端 Context 是受 Proxy 保护的作用域，
    // 读取服务属性必须在 exports.inject 中声明，否则抛
    //   Error: cannot get property "sessions" without inject
    // 导致整个客户端 entry 激活失败、三槽位注册不上。
    // sessions / workspaces / slots 均为 rc.3 客户端实际提供的服务（与
    // dsh-client-ui-agent-preset 等正常插件的声明方式一致），必须完整声明并
    // 直接访问；不得删掉会话能力或用软读取伪装成可用。
    function apply(ctx) {
      sessionsFace = ctx.sessions
      workspacesFace = ctx.workspaces
      uiWorkspaceFace = ctx.uiWorkspace
      layoutFace = ctx.layout
      sidebarRightFace = ctx.sidebarRight
      if (sidebarRightFace && ctx.sidebarRightTabs) {
        ctx.effect(() => ctx.sidebarRightTabs.register({ id: STORY_TAB, kind: STORY_TAB, title: () => '故事信息' }))
        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register(
          { name: 'sidebar.right.pane.tab', key: STORY_TAB }, StoryPane,
        )))
      }
      ctx.slots.inject('main', () => ctx.slots.register(
        { name: 'main', key: WORKBENCH_PANEL }, WorkbenchPanel,
      ))
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
        { name: 'sidebar.panellist', id: WORKBENCH_PANEL, order: 41, label: '开启旅程' },
        WorkbenchIcon,
      ))
      ctx.slots.inject('settings.section', () => ctx.slots.register(
        { name: 'settings.section', id: 'roleplay-lab', order: 41, label: () => '故事世界' },
        WorkbenchLauncher,
      ))
      ctx.slots.inject('shell.overlay', () => ctx.slots.register(
        { name: 'shell.overlay', id: 'roleplay-lab.overlay' },
        WorkbenchOverlay,
      ))
      ctx.slots.inject('conversation.input.dock', () => ctx.slots.register(
        { name: 'conversation.input.dock', id: 'roleplay-lab.dock', order: 20 },
        RoleplayDock,
      ))
    }

    exports.apply = apply
    exports.matchesStoryOperation = matchesStoryOperation
    exports.inject = ['slots', 'sessions', 'workspaces', 'uiWorkspace', 'layout', 'sidebarRight', 'sidebarRightTabs']
    exports.openBoundNativeStory = openBoundNativeStory
    // M10-4B / M11-1：纯函数单独导出，供定向测试直接验证（宿主只消费 apply/inject）。
    exports.prologueSaveState = prologueSaveState
    exports.classifyTurnEnd = classifyTurnEnd
    exports.assistantForTurn = assistantForTurn
    exports.turnSkipMessage = turnSkipMessage
    return module.exports
  },
});
