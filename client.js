/**
 * Session content search panel (Client half of @local/dsh-session-search).
 *
 * Searches message content across every visible Session: candidates come from
 * the Host session.search index, each candidate's messages are loaded once
 * through remote.session.follow/page and cached in a process-local index, so
 * repeated searches scan locally with zero network traffic. Hits expand inline
 * with context and can jump to the rendered message (current Session scrolls
 * in place; another Session switches the main view through uiWorkspace).
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-session-search',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'sessionSearch'
    const PLUGIN_VERSION = 'v21-20261216'
    const MAX_MESSAGES_PER_SESSION = 300
    // Search pages are smaller than expansion pages: hits surface fast and
    // expansion still gets its +-2 context window from the loaded entry.
    const SEARCH_MESSAGES_PER_SESSION = 120
    const MAX_CANDIDATES = 40
    const FALLBACK_SESSION_LIMIT = 30
    const DEBOUNCE_MS = 250
    const LOAD_CONCURRENCY = 4
    const SNIPPET_PAD = 48
    const JPOLL_MS = 120
    const JPOLL_LIMIT_MS = 4000

    /** Runtime dictionaries (locale JSON files carry the display metadata). */
    const dictionaries = {
      en: {
        search: 'Search conversation content',
        placeholder: 'Type keywords to search message content across all sessions…',
        loading: 'Searching…',
        empty: 'No messages contain that keyword',
        errorPrefix: 'Search failed',
        close: 'Close',
        expand: 'Expand',
        collapse: 'Collapse',
        jump: 'Jump to message',
        jumpFailed: 'Location failed: the message is not rendered yet',
        roleUser: 'You',
        roleAssistant: 'Assistant',
        contextBefore: 'Before',
        contextAfter: 'After',
        indexLimited: 'This session indexed its first {count} messages only',
        shortcutLabel: 'Search conversation content',
        crossWorkspace: 'Search all workspaces',
        ungrouped: ' Ungrouped',
        hitsCount: '{n} hits',
        workspaceFallback: 'Untitled workspace',
        footerHint: 'Enter to search · Esc to close',
        collapseWorkspace: 'Collapse workspace',
        expandWorkspace: 'Expand workspace',
      },
      zh: {
        search: '搜索对话内容',
        placeholder: '输入关键词，搜索所有会话的消息内容…',
        loading: '正在搜索…',
        empty: '没有找到包含该关键词的消息',
        errorPrefix: '搜索失败',
        close: '关闭',
        expand: '展开原文',
        collapse: '收起',
        jump: '跳转到该消息',
        jumpFailed: '定位失败：消息尚未渲染',
        roleUser: '用户',
        roleAssistant: '助手',
        contextBefore: '上文',
        contextAfter: '下文',
        indexLimited: '该会话仅索引了前 {count} 条消息',
        shortcutLabel: '搜索对话内容',
        crossWorkspace: '搜索所有工作区',
        ungrouped: '未分组',
        hitsCount: '{n} 条结果',
        workspaceFallback: '未命名工作区',
        footerHint: 'Enter 搜索 · Esc 关闭',
        collapseWorkspace: '折叠工作区',
        expandWorkspace: '展开工作区',
      },
    }

    /** Minimal observable store (snapshot + subscribe) without Client packages. */
    function createStore(initial) {
      let value = initial
      const listeners = new Set()
      return {
        getSnapshot: () => value,
        set(next) {
          value = typeof next === 'function' ? next(value) : next
          for (const listener of listeners) listener()
        },
        subscribe(listener) {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
      }
    }

    /** Selector hook over one store. */
    function useStoreValue(store, selector) {
      const [value, setValue] = React.useState(() => selector(store.getSnapshot()))
      React.useEffect(() => store.subscribe(() => setValue(selector(store.getSnapshot()))), [store])
      return value
    }

    function isAbortError(error) {
      return error instanceof DOMException && error.name === 'AbortError'
        || error?.name === 'AbortError'
        || error?.code === 'cancelled'
    }

    /** Case-insensitive, whitespace-flexible match position and length. */
    function matchQuery(text, query) {
      const foldedText = text.toLowerCase()
      const foldedQuery = query.toLowerCase()
      const direct = foldedText.indexOf(foldedQuery)
      if (direct >= 0) return { pos: direct, len: foldedQuery.length }
      const words = foldedQuery.trim().split(/\s+/).filter(Boolean)
        .map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      if (words.length === 0) return null
      if (words.length === 1) {
        const pos = foldedText.indexOf(words[0])
        return pos >= 0 ? { pos, len: words[0].length } : null
      }
      const match = new RegExp(words.join('\\s+')).exec(foldedText)
      return match === null ? null : { pos: match.index, len: match[0].length }
    }

    /** Extract plain text from one wire event, tolerant of shapes. DSH stores message text in `data.message.content` for all message types. */
    function extractText(event) {
      const data = event?.data
      if (typeof data === 'string') return data
      if (data && typeof data === 'object') {
        // Deep-nest into `data.message` if present (user/assistant messages).
        const message = data.message
        if (message && typeof message === 'object' && Array.isArray(message.content)) {
          const blocks = message.content
            .filter(block => block && typeof block === 'object' && block.type === 'text')
            .map(block => typeof block.text === 'string' ? block.text : '')
          return blocks.join('')
        }
        if (typeof data.text === 'string') return data.text
        if (Array.isArray(data.content)) {
          return data.content
            .filter(block => block && typeof block === 'object' && block.type === 'text')
            .map(block => typeof block.text === 'string' ? block.text : '')
            .join('')
        }
      }
      return null
    }

    /** Unpack packed assistant chunk rows into assistant/chunk events. */
    function unpackChunks(record) {
      const event = record?.event
      if (!event || typeof event !== 'object' || !Array.isArray(event.data?.texts)) return []
      const { texts, dt = [], index = 0, turn, step } = event.data
      let time = event.time
      const chunks = []
      for (let i = 0; i < texts.length; i++) {
        if (i > 0) time += dt[i - 1]
        chunks.push({ type: 'assistant/chunk', seq: event.seq + i, time, data: { turn, step, chunk: { type: 'text-delta', index, text: texts[i] } } })
      }
      return chunks
    }

    /**
     * Fold one page of history records into message entries, merging packed
     * assistant streams; returns [{ seq, time, role, text }].
     */
    function recordsToMessages(records) {
      const events = []
      for (const record of records ?? []) {
        if (record?.type === 'event' && record.event) events.push(record.event)
        else if (record?.type === 'chunks') events.push(...unpackChunks(record))
      }
      const messages = []
      let buffer = null
      const flush = () => {
        if (buffer !== null && buffer.text) {
          messages.push({ seq: buffer.seq, time: buffer.time, role: 'assistant', text: buffer.text })
        }
        buffer = null
      }
      for (const event of events) {
        if (event.type === 'assistant/chunk') {
          const chunk = event.data?.chunk
          if (chunk && chunk.type === 'text-delta' && typeof chunk.text === 'string') {
            if (buffer !== null && buffer.seq === event.seq - 1) buffer.text += chunk.text
            else {
              flush()
              buffer = { seq: event.seq, time: event.time, text: chunk.text }
            }
            continue
          }
        }
        flush()
        const text = extractText(event)
        if (text !== null && text.trim() !== '') {
          messages.push({
            seq: event.seq,
            time: event.time,
            role: event.type === 'user/message' ? 'user' : 'assistant',
            text,
          })
        }
      }
      flush()
      return messages
    }

    /** Session catalog display title. */
    function sessionTitle(ctx, sessionId) {
      const row = ctx.get('sessions')?.list?.getSnapshot?.()?.byId?.[sessionId]
      return typeof row?.title === 'string' ? row.title : ''
    }

    /** One plugin instance; set in apply() so helpers can read Host services. */
    let pluginCtx = null

    /** The Workspace owning one Session (registry lookup; null when ungrouped). */
    function workspaceForSession(sessionId) {
      const items = pluginCtx?.get('workspaces')?.list?.getSnapshot?.()?.items
      if (!Array.isArray(items)) return null
      return items.find(workspace => (workspace.sessionIds ?? []).includes(sessionId)) ?? null
    }

    /** Display title for a Workspace row (explicit title, else path basename). */
    function workspaceName(workspace, fallback) {
      if (workspace == null) return fallback
      const title = typeof workspace.title === 'string' ? workspace.title.trim() : ''
      if (title !== '') return title
      const path = typeof workspace.path === 'string' ? workspace.path : ''
      const base = path.split('/').filter(Boolean).pop()
      return base !== undefined && base !== '' ? base : fallback
    }

    /** The Session currently shown in the main conversation view. */
    function currentSessionId(ctx) {
      const byId = ctx.get('sessions')?.list?.getSnapshot?.()?.byId
      if (!byId) return null
      for (const row of Object.values(byId)) {
        if ((row.retainedBy?.mainView ?? 0) > 0) return row.id
      }
      return null
    }

    /**
     * Load one Session's messages through the public page surface,
     * capped at MAX_MESSAGES_PER_SESSION. Uses bounded page requests (not the
     * live follow stream, which never ends for an active Session and would
     * hang the search forever).
     */
    async function loadSessionMessages(ctx, sessionId, signal, cap = MAX_MESSAGES_PER_SESSION) {
      const remote = ctx.get('remote')
      const seen = new Set()
      const messages = []
      let truncated = false
      const pushRecords = (records) => {
        for (const message of recordsToMessages(records)) {
          if (seen.has(message.seq)) continue
          seen.add(message.seq)
          messages.push(message)
        }
      }
      // Walk newest-first pages backwards until the cap fills or the log ends.
      let beforeSeq
      for (let pages = 0; messages.length < cap && pages < 20; pages++) {
        const request = { address: { kind: 'session', sessionId }, maxMessages: cap }
        if (beforeSeq !== undefined) request.beforeSeq = beforeSeq
        const response = await remote.session.page(request, signal)
        if (signal.aborted) break
        // Browser RPC results arrive as { ok, value } envelopes; a failure
        // envelope must surface, not silently read as zero records.
        if (response && response.ok === false) {
          throw new Error(response.error?.message ?? 'session page failed')
        }
        const page = response?.value ?? response
        const before = messages.length
        pushRecords(page.records)
        truncated = page.hasMore === true
        const seqs = (page.records ?? []).map(record => record?.event?.seq).filter(seq => Number.isSafeInteger(seq))
        if (seqs.length === 0 || messages.length === before) break
        beforeSeq = Math.min(...seqs)
      }
      messages.sort((a, b) => a.seq - b.seq)
      return { title: sessionTitle(ctx, sessionId), messages, truncated }
    }

    /** Search service: candidate discovery + per-session indexing + local scan. */
    /**
     * Search through the Host route (/session-search/query): candidate
     * discovery, history loading, and matching all run in-process on the
     * Host; only matched hits cross the wire. Optional progress callback
     * receives nothing here (one round-trip), kept for interface stability.
     */
    async function searchViaHost(query, crossWorkspace, signal, onPartial) {
      const url = new URL('/session-search/query', window.location.origin)
      url.searchParams.set('query', query)
      if (crossWorkspace === true) url.searchParams.set('cross', '1')
      const response = await fetch(url, { signal, headers: { accept: 'application/json' } })
      if (!response.ok) {
        throw new Error(`search failed: HTTP ${response.status}`)
      }
      const body = await response.json()
      if (!body?.ok) {
        throw new Error(body?.error?.message ?? 'search failed')
      }
      onPartial?.(body.value?.hits ?? [])
      return body.value?.hits ?? []
    }

    /** Expand-context cache: sessionId -> messages, loaded on demand (expand is
     * rare, so one session's page load is cheap). */
    const contextIndex = new Map()

    async function loadContextMessages(ctx, sessionId, signal) {
      if (contextIndex.has(sessionId)) return contextIndex.get(sessionId)
      const entry = await loadSessionMessages(ctx, sessionId, signal)
      contextIndex.set(sessionId, entry)
      return entry
    }

    /** Message plus a bounded context window for inline expansion. */
    async function readContextFor(sessionId, seq, radius) {
      const entry = contextIndex.get(sessionId)
      if (entry === undefined) return null
      const position = entry.messages.findIndex(message => message.seq === seq)
      if (position < 0) return null
      const from = Math.max(0, position - radius)
      const to = Math.min(entry.messages.length, position + radius + 1)
      return {
        target: entry.messages[position],
        before: entry.messages.slice(from, position),
        after: entry.messages.slice(position + 1, to),
        truncated: entry.truncated,
      }
    }

    /** Panel controller shared by the shortcut and the component. */
    function createPanelController(ctx, store) {
      const setState = (patch) => store.set(prev => ({ ...prev, ...patch }))
      let inFlight = null

      const runSearch = async (query) => {
        if (inFlight !== null) inFlight.abort()
        const controller = new AbortController()
        inFlight = controller
        // Scope checkbox removed: search always spans all workspaces.
        const crossWorkspace = true
        setState({ query, status: 'loading', results: [], expandedKey: null, error: null, notice: null })
        try {
          const hits = await searchViaHost(query.trim(), crossWorkspace, controller.signal)
          inFlight = null
          if (hits.length === 0) {
            // Surface why: host search ran but nothing matched.
            setState({ status: 'ready', results: [], notice: '搜索已返回，但无匹配（Host 索引可能未就绪）' })
            return
          }
          setState({ status: 'ready', results: hits, notice: null })
        } catch (error) {
          inFlight = null
          if (!isAbortError(error)) {
            setState({ status: 'error', error: error?.message ?? String(error) })
          }
        }
      }

      const closeSearch = () => {
        if (inFlight !== null) inFlight.abort()
        inFlight = null
        setState({ open: false })
      }

      const expand = async (key) => {
        setState({ expandedKey: key })
        if (store.getSnapshot().contexts[key] !== undefined) return
        const sessionId = key.split(':')[0]
        const seq = Number(key.split(':')[1])
        try {
          const context = await readContextFor(sessionId, seq, 2)
          setState(prev => ({ contexts: { ...prev.contexts, [key]: context } }))
        } catch (error) {
          // Context load failure leaves the row expanded without context.
        }
      }
      const collapse = () => setState({ expandedKey: null })

      return {
        store,
        toggle: () => { store.getSnapshot().open ? closeSearch() : setState({ open: true }) },
        close: closeSearch,
        setQuery: (query) => setState({ query }),
        setCrossWorkspace: (checked) => setState({ crossWorkspace: checked === true }),
        runSearch,
        expand,
        collapse,
        notice: (text) => setState({ notice: text }),
      }
    }

    /** Scroll the conversation to the rendered node carrying one message.
     * Conversation node keys are business ids (message ids), not event seqs,
     * so match the rendered node by text as well as by key. */
    function jumpToMessage(message, onMissing) {
      const started = Date.now()
      const seq = message.seq
      const normalized = message.text.replace(/\s+/g, ' ').trim()
      // Distinctive needle: leading 80 chars (whole text when short).
      const needle = normalized.length > 80 ? normalized.slice(0, 80) : normalized
      const timer = window.setInterval(() => {
        const nodes = document.querySelectorAll('[data-chat-node-key]')
        for (const node of nodes) {
          const key = node.getAttribute('data-chat-node-key') ?? ''
          const byKey = key === `event:${seq}` || key.includes(`:${seq}`)
          const byText = needle.length >= 12 &&
            (node.textContent ?? '').replace(/\s+/g, ' ').includes(needle)
          if (!byKey && !byText) continue
          window.clearInterval(timer)
          node.scrollIntoView({ block: 'center', behavior: 'smooth' })
          node.classList.add('ss-flash')
          window.setTimeout(() => node.classList.remove('ss-flash'), 2000)
          return
        }
        if (Date.now() - started > JPOLL_LIMIT_MS) {
          window.clearInterval(timer)
          onMissing?.()
        }
      }, JPOLL_MS)
    }

    function formatTime(time) {
      const date = new Date(time)
      return Number.isNaN(date.getTime()) ? '' : date.toLocaleString()
    }

    /** Snippet around the match, rendered with <mark>. */
    function renderSnippet(text, pos, len) {
      const start = Math.max(0, pos - SNIPPET_PAD)
      const end = Math.min(text.length, pos + len + SNIPPET_PAD)
      return [
        start > 0 ? '…' : '',
        text.slice(start, pos),
        h('mark', null, text.slice(pos, pos + len)),
        text.slice(pos + len, end),
        end < text.length ? '…' : '',
      ]
    }

    const PANEL_CSS = `
/* ── backdrop & shell ─────────────────────────────────────────────── */
.ss-backdrop { position: fixed; inset: 0; z-index: 2147483000; background: color-mix(in srgb var(--dsw-alias-bg-base) 55%, transparent); backdrop-filter: blur(4px); display: flex; align-items: flex-start; justify-content: center; padding: 8vh 16px 16px; }
.ss-dialog { width: min(720px, 94vw); max-height: 84vh; display: flex; flex-direction: column; overflow: hidden; border-radius: 14px; border: 1px solid var(--dsw-alias-border-l); background: var(--dsw-alias-bg-layer-1); box-shadow: 0 24px 64px rgba(0,0,0,.34); color: var(--dsw-alias-label-primary); }
.ss-dialog::before { content: ''; display: block; height: 3px; background: linear-gradient(90deg, var(--dsw-alias-state-business-primary), color-mix(in srgb, var(--dsw-alias-state-business-primary) 30%, var(--dsw-alias-border-l))); }

/* ── header: unified search bar ────────────────────────────────────── */
.ss-head { display: flex; align-items: center; gap: 10px; padding: 14px 14px 12px; }
.ss-searchbar { flex: 1; min-width: 0; display: flex; align-items: center; gap: 8px; height: 36px; padding: 0 4px 0 12px; border-radius: 10px; border: 1px solid var(--dsw-alias-border-l); background: var(--dsw-alias-bg-layer-2); transition: border-color .15s ease, box-shadow .15s ease; }
.ss-searchbar:focus-within { border-color: var(--dsw-alias-state-business-primary); box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-business-primary) 14%, transparent); }
.ss-searchbar svg { flex: none; color: var(--dsw-alias-label-tertiary); }
.ss-input { flex: 1; min-width: 0; height: 100%; border: none; outline: none; background: transparent; color: var(--dsw-alias-label-primary); font-size: 13.5px; }
.ss-input::placeholder { color: var(--dsw-alias-label-tertiary); }
.ss-search-btn { height: 28px; padding: 0 16px; flex: none; border: none; border-radius: 7px; background: var(--dsw-alias-state-business-primary); color: var(--dsw-alias-bg-base); font-size: 12.5px; font-weight: 600; cursor: pointer; transition: filter .15s ease; }
.ss-search-btn:hover { filter: brightness(1.08); }
.ss-search-btn:disabled { opacity: .55; cursor: default; }
.ss-head-right { display: flex; align-items: center; gap: 6px; flex: none; }
.ss-version { font-size: 10px; color: var(--dsw-alias-label-tertiary); padding: 3px 7px; border-radius: 999px; background: var(--dsw-alias-bg-layer-3); white-space: nowrap; }
.ss-close { width: 32px; height: 32px; display: grid; place-items: center; border: none; border-radius: 8px; background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; font-size: 13px; transition: background .15s ease, color .15s ease; }
.ss-close:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }

/* ── body ────────────────────────────────────────────────────────── */
.ss-body { overflow-y: auto; padding: 10px 12px 12px; scrollbar-width: thin; }
.ss-status { padding: 26px 12px; text-align: center; font-size: 13px; color: var(--dsw-alias-label-tertiary); }
.ss-status .ss-status-glyph { display: block; font-size: 22px; margin-bottom: 8px; opacity: .5; }
.ss-status-error { color: var(--dsw-alias-state-error-primary); }

/* ── workspace group ──────────────────────────────────────────────── */
.ss-workspace { margin-top: 12px; }
.ss-workspace:first-child { margin-top: 2px; }
.ss-workspace-head { display: flex; align-items: center; gap: 9px; padding: 7px 10px; border-radius: 9px; background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 7%, transparent); border-left: 3px solid var(--dsw-alias-state-business-primary); cursor: pointer; transition: background .15s ease; }
.ss-workspace-head:hover { background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 11%, transparent); }
.ss-workspace-chevron { flex: none; display: grid; place-items: center; color: var(--dsw-alias-label-tertiary); transition: transform .15s ease; }
.ss-workspace-chevron-collapsed { transform: rotate(-90deg); }
.ss-workspace-icon { flex: none; width: 22px; height: 22px; display: grid; place-items: center; border-radius: 6px; background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 14%, transparent); color: var(--dsw-alias-state-business-primary); }
.ss-workspace-icon svg { width: 13px; height: 13px; }
.ss-workspace-meta { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
.ss-workspace-title { font-size: 12.5px; font-weight: 650; color: var(--dsw-alias-label-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ss-workspace-path { font-size: 10.5px; color: var(--dsw-alias-label-tertiary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); }
.ss-workspace-count { flex: none; font-size: 10.5px; font-weight: 600; padding: 2px 8px; border-radius: 999px; background: var(--dsw-alias-bg-layer-3); color: var(--dsw-alias-label-secondary); }

/* ── session group ───────────────────────────────────────────────── */
.ss-group { margin-top: 8px; }
.ss-group-head { display: flex; align-items: baseline; gap: 8px; padding: 4px 10px 4px; }
.ss-group-title { font-size: 11.5px; font-weight: 600; color: var(--dsw-alias-label-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ss-group-title::before { content: '💬 '; font-size: 10px; }
.ss-group-count { font-size: 10.5px; color: var(--dsw-alias-label-tertiary); flex: none; }

/* ── hit row ─────────────────────────────────────────────────────── */
.ss-row { border: 1px solid var(--dsw-alias-border-l); border-radius: 9px; background: var(--dsw-alias-bg-layer-2); transition: border-color .15s ease, background .15s ease; }
.ss-row + .ss-row { margin-top: 6px; }
.ss-row:hover { border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 35%, var(--dsw-alias-border-l)); background: var(--dsw-alias-interactive-bg-hover); }
.ss-row-main { display: flex; align-items: baseline; gap: 8px; padding: 9px 11px; cursor: pointer; }
.ss-badge { flex: none; font-size: 10px; font-weight: 700; padding: 2px 7px; border-radius: 999px; background: var(--dsw-alias-bg-layer-3); color: var(--dsw-alias-label-secondary); letter-spacing: .02em; }
.ss-badge-user { background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 20%, transparent); color: var(--dsw-alias-state-business-primary); }
.ss-time { flex: none; font-size: 10.5px; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }
.ss-snippet { flex: 1; min-width: 0; font-size: 12.5px; line-height: 1.6; color: var(--dsw-alias-label-secondary); display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.ss-snippet mark { background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 28%, transparent); color: var(--dsw-alias-state-business-primary); font-weight: 600; border-radius: 3px; padding: 0 2px; }
.ss-actions { display: flex; gap: 6px; padding: 0 11px 9px; }
.ss-button { flex: none; font-size: 11px; padding: 4px 11px; border-radius: 6px; border: 1px solid var(--dsw-alias-border-l); background: var(--dsw-alias-bg-layer-3); color: var(--dsw-alias-label-primary); cursor: pointer; transition: background .15s ease, border-color .15s ease; }
.ss-button:hover { background: var(--dsw-alias-interactive-bg-hover); border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 40%, var(--dsw-alias-border-l)); }
.ss-context { border-top: 1px dashed var(--dsw-alias-border-l); padding: 9px 11px; background: color-mix(in srgb, var(--dsw-alias-bg-page) 60%, transparent); }
.ss-context-label { font-size: 9.5px; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; color: var(--dsw-alias-label-tertiary); margin: 9px 0 3px; }
.ss-context-label:first-child { margin-top: 0; }
.ss-context-text { font-size: 12px; line-height: 1.65; color: var(--dsw-alias-label-secondary); white-space: pre-wrap; word-break: break-word; }
.ss-context-target { border-left: 2px solid var(--dsw-alias-state-business-primary); padding: 1px 0 1px 10px; background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 5%, transparent); border-radius: 0 6px 6px 0; }
.ss-notice { padding: 6px 10px 2px; font-size: 11.5px; color: var(--dsw-alias-label-tertiary); }
.ss-notice-top { margin: 0 0 8px; padding: 7px 11px; font-size: 11.5px; color: var(--dsw-alias-label-tertiary); background: var(--dsw-alias-bg-page); border: 1px solid var(--dsw-alias-border-l); border-radius: 8px; }

/* ── footer stats ─────────────────────────────────────────────────── */
.ss-footer { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 14px; border-top: 1px solid var(--dsw-alias-border-l); font-size: 11px; color: var(--dsw-alias-label-tertiary); background: var(--dsw-alias-bg-layer-2); }
.ss-footer kbd { font-family: var(--dsw-font-mono, ui-monospace, monospace); font-size: 10px; padding: 1px 5px; border-radius: 4px; border: 1px solid var(--dsw-alias-border-l); background: var(--dsw-alias-bg-layer-1); }
@keyframes ss-flash-keyframes { from { background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 30%, transparent); } to { background: transparent; } }
.ss-flash { animation: ss-flash-keyframes 2s ease-out 1; border-radius: 6px; }
`

    /** Inline glyphs (stroke icons inherit the surrounding label color). */
    const SEARCH_ICON = h('svg', { viewBox: '0 0 16 16', width: 14, height: 14, fill: 'none', stroke: 'currentColor', strokeWidth: 1.7 },
      h('circle', { cx: 7, cy: 7, r: 4.6 }),
      h('line', { x1: 10.4, y1: 10.4, x2: 14, y2: 14 }),
    )
    const FOLDER_ICON = h('svg', { viewBox: '0 0 16 16', width: 13, height: 13, fill: 'none', stroke: 'currentColor', strokeWidth: 1.5 },
      h('path', { d: 'M1.5 4.5h4l1.5 2h7.5v6.5h-13z' }),
    )
    const CHEVRON_ICON = h('svg', { viewBox: '0 0 16 16', width: 12, height: 12, fill: 'none', stroke: 'currentColor', strokeWidth: 2 },
      h('polyline', { points: '4,6 8,10 12,6' }),
    )

    function SearchPanel(props) {
      const { close, setQuery, setCrossWorkspace, runSearch, expand, collapse, jump, t } = props
      const state = useStoreValue(controller.store, s => s)
      const inputRef = React.useRef(null)

      const groups = React.useMemo(() => {
        // Two levels: Workspace -> Session -> hits, preserving result order.
        const byWorkspace = new Map()
        for (const result of state.results) {
          const workspace = workspaceForSession(result.sessionId)
          const key = workspace !== null ? `ws:${workspace.workspaceId}` : 'ungrouped'
          let wsGroup = byWorkspace.get(key)
          if (wsGroup === undefined) {
            wsGroup = { workspace, sessions: new Map() }
            byWorkspace.set(key, wsGroup)
          }
          const titled = { ...result, title: result.title || result.sessionId }
          const list = wsGroup.sessions.get(result.sessionId)
          if (list) list.push(titled)
          else wsGroup.sessions.set(result.sessionId, [titled])
        }
        return [...byWorkspace.entries()]
      }, [state.results])

      // Collapsed workspace keys (view-local; survives re-renders within one open panel).
      const [collapsed, setCollapsed] = React.useState(() => new Set())
      const toggleWorkspace = React.useCallback((key) => {
        setCollapsed(prev => {
          const next = new Set(prev)
          if (next.has(key)) next.delete(key)
          else next.add(key)
          return next
        })
      }, [])

      React.useEffect(() => {
        if (state.open) inputRef.current?.focus()
      }, [state.open])

      React.useEffect(() => {
        if (!state.open) return
        const onKey = (event) => {
          if (event.key === 'Escape') {
            event.stopPropagation()
            close()
          }
        }
        document.addEventListener('keydown', onKey, true)
        return () => document.removeEventListener('keydown', onKey, true)
      }, [state.open, close])

      if (!state.open) return null

      return h(React.Fragment, null,
        h('style', null, PANEL_CSS),
        h('div', {
          className: 'ss-backdrop',
          onClick: (event) => { if (event.target === event.currentTarget) close() },
        },
          h('div', { className: 'ss-dialog', role: 'dialog', 'aria-modal': true, 'aria-label': t('search') },
            h('div', { className: 'ss-head' },
              h('div', { className: 'ss-searchbar' },
                h('span', { className: 'ss-searchbar-icon' }, SEARCH_ICON),
                h('input', {
                  ref: inputRef,
                  className: 'ss-input',
                  value: state.query,
                  placeholder: t('placeholder'),
                  'aria-label': t('search'),
                  onChange: (event) => setQuery(event.target.value),
                  onKeyDown: (event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      const trimmed = state.query.trim()
                      if (trimmed !== '') runSearch(trimmed)
                    }
                  },
                }),
                h('button', {
                  type: 'button', className: 'ss-search-btn', 'aria-label': t('search'),
                  disabled: state.query.trim() === '',
                  onClick: () => { const trimmed = state.query.trim(); if (trimmed !== '') runSearch(trimmed) },
                }, t('search')),
              ),
              h('div', { className: 'ss-head-right' },
                h('span', { className: 'ss-version' }, PLUGIN_VERSION),
                h('button', {
                  type: 'button', className: 'ss-close', 'aria-label': t('close'),
                  onClick: close,
                }, '✕'),
              ),
            ),
            state.notice ? h('div', { key: 'notice', className: 'ss-notice ss-notice-top' }, state.notice) : null,
            h('div', { className: 'ss-body' },
              state.status === 'loading'
                ? h('div', { key: 'loading', className: 'ss-status' }, t('loading'))
                : state.status === 'error'
                  ? h('div', { key: 'error', className: 'ss-status ss-status-error' },
                      `${t('errorPrefix')}${state.error ? `: ${state.error}` : ''}`)
                  : state.results.length === 0 && state.query !== ''
                    ? h('div', { key: 'empty', className: 'ss-status' },
                        h('span', { className: 'ss-status-glyph' }, '🔍'),
                        t('empty'))
                    : groups.map(([wsKey, wsGroup]) => {
                      const ws = wsGroup.workspace
                      const wsTitle = workspaceName(ws, t('workspaceFallback'))
                      const wsPath = ws !== null && typeof ws.path === 'string' && ws.path !== '' ? ws.path : null
                      const wsHits = [...wsGroup.sessions.values()].reduce((n, list) => n + list.length, 0)
                      const isCollapsed = collapsed.has(wsKey)
                      return h('div', { key: wsKey, className: 'ss-workspace' },
                        h('div', {
                          className: 'ss-workspace-head',
                          role: 'button',
                          tabIndex: 0,
                          'aria-expanded': !isCollapsed,
                          'aria-label': isCollapsed ? t('expandWorkspace') : t('collapseWorkspace'),
                          onClick: () => toggleWorkspace(wsKey),
                          onKeyDown: (event) => {
                            if (event.key === 'Enter' || event.key === ' ') {
                              event.preventDefault()
                              toggleWorkspace(wsKey)
                            }
                          },
                        },
                          h('span', { className: `ss-workspace-chevron ${isCollapsed ? 'ss-workspace-chevron-collapsed' : ''}` }, CHEVRON_ICON),
                          h('span', { className: 'ss-workspace-icon' }, FOLDER_ICON),
                          h('div', { className: 'ss-workspace-meta' },
                            h('span', { className: 'ss-workspace-title' },
                              wsKey === 'ungrouped' ? t('ungrouped') : wsTitle),
                            wsPath !== null ? h('span', { className: 'ss-workspace-path' }, wsPath) : null,
                          ),
                          h('span', { className: 'ss-workspace-count' },
                            t('hitsCount', { n: wsHits })),
                        ),
                        isCollapsed ? null : [...wsGroup.sessions.entries()].map(([sessionId, results]) => h('div', { key: sessionId, className: 'ss-group' },
                          h('div', { className: 'ss-group-head' },
                            h('span', { className: 'ss-group-title' }, results[0].title),
                            h('span', { className: 'ss-group-count' }, String(results.length)),
                          ),
                        results.map((result) => {
                          const expandedKey = `${sessionId}:${result.message.seq}`
                          const expanded = state.expandedKey === expandedKey
                          const context = expanded ? state.contexts[expandedKey] ?? null : null
                          return h('div', { key: expandedKey, className: 'ss-row' },
                            h('div', {
                              className: 'ss-row-main',
                              onClick: () => { expanded ? collapse() : expand(expandedKey) },
                            },
                              h('span', { className: `ss-badge ${result.message.role === 'user' ? 'ss-badge-user' : ''}` },
                                result.message.role === 'user' ? t('roleUser') : t('roleAssistant')),
                              h('span', { className: 'ss-time' }, formatTime(result.message.time)),
                              h('div', { className: 'ss-snippet' }, renderSnippet(result.message.text, result.pos, result.len)),
                            ),
                            h('div', { className: 'ss-actions' },
                              h('button', {
                                type: 'button', className: 'ss-button',
                                onClick: () => { expanded ? collapse() : expand(expandedKey) },
                              }, expanded ? t('collapse') : t('expand')),
                              h('button', {
                                type: 'button', className: 'ss-button',
                                onClick: () => jump(sessionId, result.message),
                              }, t('jump')),
                            ),
                            context === null ? null : h('div', { className: 'ss-context' },
                              context.before.length > 0
                                ? h('div', { key: 'before' },
                                    h('div', { className: 'ss-context-label' }, t('contextBefore')),
                                    context.before.map(message => h('div', { key: message.seq, className: 'ss-context-text' },
                                      `[${message.role === 'user' ? t('roleUser') : t('roleAssistant')}] ${message.text}`)),
                                  )
                                : null,
                              h('div', { key: 'target', className: 'ss-context-target' },
                                h('div', { className: 'ss-context-label' },
                                  `${context.target.role === 'user' ? t('roleUser') : t('roleAssistant')} · ${formatTime(context.target.time)}`),
                                h('div', { className: 'ss-context-text' }, context.target.text),
                              ),
                              context.after.length > 0
                                ? h('div', { key: 'after' },
                                    h('div', { className: 'ss-context-label' }, t('contextAfter')),
                                    context.after.map(message => h('div', { key: message.seq, className: 'ss-context-text' },
                                      `[${message.role === 'user' ? t('roleUser') : t('roleAssistant')}] ${message.text}`)),
                                  )
                                : null,
                             context.truncated ? h('div', { key: 'truncated', className: 'ss-notice' },
                               t('indexLimited', { count: MAX_MESSAGES_PER_SESSION })) : null,
                           ),
                         )
                       }),
                       )),
                     )
                   }),
           ),
           state.results.length > 0 ? h('div', { className: 'ss-footer' },
             h('span', null, t('hitsCount', { n: state.results.length })),
             h('span', null, t('footerHint')),
           ) : null,
         )))
    }

    // One controller per plugin instance; created inside apply so it closes over ctx.
    let controller = null

    return {
      inject: ['slots', 'locale', 'shortcuts', 'uiWorkspace'],
      apply(ctx) {
        const store = createStore({
          open: false, query: '', status: 'idle', results: [], expandedKey: null, error: null, notice: null, crossWorkspace: false, contexts: {},
        })
        controller = createPanelController(ctx, store)
        pluginCtx = ctx

        const jump = (sessionId, message) => {
          const current = currentSessionId(ctx)
          const uiWorkspace = ctx.get('uiWorkspace')
          if (sessionId !== current && uiWorkspace && typeof uiWorkspace.openSession === 'function') {
            try {
              uiWorkspace.openSession(sessionId)
            } catch (error) {
              controller.notice(t('jumpFailed'))
              return
            }
          }
          jumpToMessage(message, () => controller.notice(t('jumpFailed')))
        }

        const injectProps = {
          close: controller.close,
          setQuery: controller.setQuery,
          setCrossWorkspace: controller.setCrossWorkspace,
          runSearch: controller.runSearch,
          expand: controller.expand,
          collapse: controller.collapse,
          jump,
          t: (key, params) => {
            const dict = dictionaries[ctx.locale?.getSnapshot?.()?.active ?? 'en'] ?? dictionaries.en
            let text = dict[key] ?? dictionaries.en[key] ?? key
            if (params !== undefined) {
              for (const [name, value] of Object.entries(params)) text = text.replaceAll(`{${name}}`, String(value))
            }
            return text
          },
        }

        ctx.effect(() => {
          const disposers = []
          const disposeAll = () => {
            while (disposers.length > 0) {
              try { disposers.pop()() } catch (error) { console.warn('[session-search] dispose failed:', error?.message ?? error) }
            }
          }
          try {
            // Register per locale: a previous failed activation may have left the
            // same dictionaries registered (Cordis keeps effects of failed fibers).
            for (const locale of ['en', 'zh']) {
              try {
                disposers.push(ctx.locale.register(NS, locale, dictionaries[locale]))
              } catch (error) {
                console.warn('[session-search] locale already registered:', locale, error?.message ?? error)
              }
            }
            disposers.push(ctx.shortcuts.register({
              id: 'session.content.search',
              label: () => (dictionaries[ctx.locale?.getSnapshot?.()?.active ?? 'en'] ?? dictionaries.en).shortcutLabel,
              aliases: ['search conversation content', 'search chat content'],
              defaults: {
                // KeyF+primary+shift on the Web belongs to the built-in `session.fork`,
                // so Web uses primary+alt; Web/Linux only admits three combos.
                'desktop:macos': { code: 'KeyF', modifiers: ['primary', 'shift'] },
                'desktop:windows': { code: 'KeyF', modifiers: ['primary', 'shift'] },
                'desktop:linux': { code: 'KeyF', modifiers: ['primary', 'shift'] },
                'web:macos': { code: 'KeyF', modifiers: ['primary', 'alt'] },
                'web:windows': { code: 'KeyF', modifiers: ['primary', 'alt'] },
                'web:linux': { code: 'Period', modifiers: ['primary', 'shift'] },
              },
              regions: ['page', 'editable'],
              modals: [],
              resolve: () => ({ status: 'handled', run: () => controller.toggle() }),
            }))
            disposers.push(ctx.slots.inject('shell.overlay', () => ctx.slots.register({
              name: 'shell.overlay',
              id: 'session-search.panel',
              locale: NS,
              // The slot renderer calls the inject face as a function and spreads
              // its result as props; a plain object here crashes the entry.
              inject: () => injectProps,
            }, SearchPanel)))
          } catch (error) {
            disposeAll()
            throw error
          }
          return disposeAll
        }, 'session-search: registrations')
      },
    }
  },
})
