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
    const PLUGIN_VERSION = 'v16-20261216'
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
    function createSearchService(ctx, onNotice) {
      const index = new Map()
      // Generation counter: each search call bumps it; stale callers skip their
      // results so overlapping searches don't overwrite each other.
      let generation = 0

      async function search(query, signal, crossWorkspace, onPartial) {
        const gen = ++generation
        const sessions = ctx.get('sessions')
        const ids = []
        let hostSearchFailed = false
        // Host search runs concurrently with everything below: the current
        // session's hits must never wait for the RPC round-trip.
        const hostSearchPromise = (async () => {
          try {
            const result = await Promise.race([
              sessions.search(query, signal),
              new Promise((resolve) => window.setTimeout(() => resolve(undefined), 8000)),
            ])
            if (result?.ok && result.value) {
              for (const item of result.value.items) if (!ids.includes(item.sessionId)) ids.push(item.sessionId)
            }
          } catch (error) {
            if (!isAbortError(error)) hostSearchFailed = true
          }
        })()
        // Cross-workspace candidates (opt-in): every registered Workspace's
        // sessionIds, so search covers sessions from all workspaces.
        if (crossWorkspace) {
          try {
            const workspaces = ctx.get('workspaces')?.list?.getSnapshot?.()?.items ?? []
            for (const workspace of workspaces) {
              for (const sessionId of workspace.sessionIds ?? []) {
                if (!ids.includes(sessionId)) ids.push(sessionId)
              }
            }
          } catch (error) {
            console.warn('[session-search] workspace enumeration failed:', error?.message ?? error)
          }
        }
        const current = currentSessionId(ctx)
        if (current !== null && !ids.includes(current)) ids.unshift(current)
        onNotice?.(`gen=${gen} candidates=${ids.length} scanning local…`)
        const results = []
        const debug = { ids, hostSearchFailed, loaded: {} }
        const collect = (entry, sessionId) => {
          debug.loaded[sessionId] = entry.messages.length
          for (const message of entry.messages) {
            if (gen !== generation) return false
            const hit = matchQuery(message.text, query)
            if (hit === null) continue
            results.push({ sessionId, title: entry.title, truncated: entry.truncated, message, pos: hit.pos, len: hit.len })
          }
          return true
        }
        // Phase 1: sessions already in the local index (usually the current
        // one, which the conversation UI has already loaded) — instant.
        const missing = []
        for (const sessionId of ids) {
          if (signal.aborted || gen !== generation) {
            hostSearchPromise.catch(() => {})
            return { ok: true, value: { items: ids, result: results, generation: gen } }
          }
          const entry = index.get(sessionId)
          if (entry === undefined) missing.push(sessionId)
          else if (!collect(entry, sessionId)) {
            hostSearchPromise.catch(() => {})
            return { ok: true, value: { items: ids, result: results, generation: gen } }
          }
        }
        // Merge host search candidates (arrived while phase 1 ran).
        await hostSearchPromise.catch(() => {})
        if (signal.aborted || gen !== generation) {
          return { ok: true, value: { items: ids, result: results, generation: gen } }
        }
        for (const sessionId of ids) {
          if (index.get(sessionId) === undefined && !missing.includes(sessionId)) missing.push(sessionId)
        }
        if (hostSearchFailed) {
          // Resilience: scan every visible Session's cached index directly.
          const byId = sessions.list?.getSnapshot?.()?.byId ?? {}
          const visible = Object.values(byId)
            .filter(row => row.header?.origin !== 'subagent' && row.header?.origin !== 'side')
            .map(row => row.id)
          for (const id of visible.slice(0, FALLBACK_SESSION_LIMIT)) if (!ids.includes(id) && !missing.includes(id)) missing.push(id)
          if (crossWorkspace) {
            try {
              const workspaces = ctx.get('workspaces')?.list?.getSnapshot?.()?.items ?? []
              for (const workspace of workspaces) {
                for (const sessionId of workspace.sessionIds ?? []) {
                  if (!ids.includes(sessionId) && !missing.includes(sessionId)) missing.push(sessionId)
                }
              }
            } catch (error) {
              console.warn('[session-search] workspace enumeration failed:', error?.message ?? error)
            }
          }
        }
        if (ids.length > MAX_CANDIDATES) ids.length = MAX_CANDIDATES
        // Phase 2: load missing sessions in small batches; results publish
        // progressively: the current session's hits appear first, others follow.
        if (missing.length > 0) onNotice?.(`gen=${gen} loading ${missing.length} session(s)…`)
        for (let i = 0; i < missing.length; i += LOAD_CONCURRENCY) {
          if (signal.aborted || gen !== generation) break
          const batch = missing.slice(i, i + LOAD_CONCURRENCY)
          await Promise.all(batch.map(async (sessionId) => {
            try {
              const entry = await loadSessionMessages(ctx, sessionId, signal, SEARCH_MESSAGES_PER_SESSION)
              if (gen !== generation) return
              index.set(sessionId, entry)
              collect(entry, sessionId)
            } catch (error) {
              if (!isAbortError(error)) {
                console.warn('[session-search] load failed:', sessionId, error?.message ?? error)
                debug.loaded[sessionId] = `ERR: ${error?.message ?? String(error)}`.slice(0, 120)
              }
            }
          }))
          if (gen === generation && results.length > 0) onPartial?.(results)
        }
        results.sort((a, b) => b.message.time - a.message.time)
        return { ok: true, value: { items: ids, result: results, generation: gen, debug } }
      }

      /** Message plus a bounded context window for inline expansion. */
      function readContext(sessionId, seq, radius) {
        const entry = index.get(sessionId)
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

      return { search, readContext, index, getGeneration: () => generation }
    }

    /** Panel controller shared by the shortcut and the component. */
    function createPanelController(service, store) {
      const setState = (patch) => store.set(prev => ({ ...prev, ...patch }))
      let inFlight = null

      const runSearch = (query) => {
        try {
        if (inFlight !== null) inFlight.abort()
        const controller = new AbortController()
        inFlight = controller
        // Generation at call time; search() bumps it by one, so a still-current
        // search reports gen+1. Anything higher means a newer search took over.
        const gen = service.getGeneration()
        const crossWorkspace = store.getSnapshot().crossWorkspace === true
        setState({ query, status: 'loading', results: [], expandedKey: null, error: null, notice: null })
        console.log('[session-search] runSearch start', query)
        service.search(query, controller.signal, crossWorkspace, (partial) => {
          // Progressive: show hits as batches land instead of waiting for all.
          if (service.getGeneration() !== gen + 1) return
          inFlight = null
          setState({ status: 'ready', results: partial, notice: null })
        }).then((result) => {
          console.log('[session-search] search resolved', JSON.stringify(result?.value?.result?.length))
          // Only apply if this search is still the latest; a newer search overwrote us.
          // Compare the search's own generation (returned inside the result).
          if (!result?.ok || result.value.generation !== gen + 1) {
            console.log('[session-search] stale result dropped, gen', gen + 1, 'vs', service.getGeneration())
            return
          }
          inFlight = null
          if (result.value.result.length === 0) {
            // TEMPORARY diagnostics: surface why nothing matched.
            const d = result.value.debug ?? {}
            const loaded = Object.entries(d.loaded ?? {})
              .map(([id, n]) => `${id.slice(0, 8)}:${n}`).join(' ')
            setState({
              status: 'ready',
              results: [],
              notice: `[debug] ids=${JSON.stringify((d.ids ?? []).map(id => id.slice(0, 8)))} hostFailed=${d.hostSearchFailed} loaded=[${loaded}]`,
            })
            return
          }
          setState({ status: 'ready', results: result.value.result, notice: null })
        }).catch((error) => {
          console.log('[session-search] search rejected:', error?.message ?? error)
          if (service.getGeneration() !== gen + 1 || isAbortError(error)) return
          inFlight = null
          setState({ status: 'error', error: error?.message ?? String(error) })
        })
      } catch (error) {
        console.log('[session-search] runSearch threw:', error?.message ?? error)
        setState({ status: 'error', error: error?.message ?? String(error) })
      }
    }

      const closeSearch = () => {
        if (inFlight !== null) inFlight.abort()
        inFlight = null
        setState({ open: false })
      }

      return {
        store,
        toggle: () => { store.getSnapshot().open ? closeSearch() : setState({ open: true }) },
        close: closeSearch,
        setQuery: (query) => setState({ query }),
        setCrossWorkspace: (checked) => setState({ crossWorkspace: checked === true }),
        runSearch,
        expand: (key) => setState({ expandedKey: key }),
        collapse: () => setState({ expandedKey: null }),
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
.ss-backdrop { position: fixed; inset: 0; z-index: 2147483000; background: color-mix(in srgb, var(--dsw-alias-bg-base) 45%, transparent); display: flex; align-items: flex-start; justify-content: center; padding: 8vh 16px 16px; }
.ss-dialog { width: min(680px, 94vw); max-height: 84vh; display: flex; flex-direction: column; overflow: hidden; border-radius: 12px; border: 1px solid var(--dsw-alias-border-l); background: var(--dsw-alias-bg-layer-1); box-shadow: 0 18px 48px rgba(0,0,0,.28); color: var(--dsw-alias-label-primary); }
.ss-head { display: flex; align-items: center; gap: 8px; padding: 12px 14px; border-bottom: 1px solid var(--dsw-alias-border-l); }
.ss-input { flex: 1; min-width: 0; height: 32px; padding: 0 10px; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); font-size: 13px; outline: none; }
.ss-input:focus { border-color: var(--dsw-alias-state-business-primary); }
.ss-input::placeholder { color: var(--dsw-alias-label-tertiary); }
.ss-close { width: 32px; height: 32px; flex: none; display: grid; place-items: center; border: none; border-radius: 8px; background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; font-size: 12px; }
.ss-close:hover { background: var(--dsw-alias-interactive-bg-hover); }
    .ss-version { font-size: 10px; color: var(--dsw-alias-label-tertiary); padding: 4px 2px; white-space: nowrap; }
.ss-body { overflow-y: auto; padding: 8px; }
.ss-status { padding: 18px 12px; text-align: center; font-size: 13px; color: var(--dsw-alias-label-tertiary); }
.ss-status-error { color: var(--dsw-alias-state-error-primary); }
.ss-group + .ss-group { margin-top: 8px; }
.ss-group-head { display: flex; align-items: baseline; gap: 8px; padding: 6px 8px 2px; }
.ss-group-title { font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ss-group-count { font-size: 11px; color: var(--dsw-alias-label-tertiary); flex: none; }
.ss-row { border: 1px solid var(--dsw-alias-border-l); border-radius: 8px; background: var(--dsw-alias-bg-layer-2); }
.ss-row + .ss-row { margin-top: 6px; }
.ss-row-main { display: flex; align-items: baseline; gap: 8px; padding: 8px 10px; cursor: pointer; }
.ss-row-main:hover { background: var(--dsw-alias-interactive-bg-hover); }
.ss-badge { flex: none; font-size: 10px; font-weight: 600; padding: 1px 6px; border-radius: 999px; background: var(--dsw-alias-bg-layer-3); color: var(--dsw-alias-label-secondary); }
.ss-badge-user { background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 22%, transparent); color: var(--dsw-alias-state-business-primary); }
.ss-time { flex: none; font-size: 11px; color: var(--dsw-alias-label-tertiary); }
.ss-snippet { flex: 1; min-width: 0; font-size: 12.5px; line-height: 1.55; color: var(--dsw-alias-label-secondary); display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.ss-snippet mark { background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 26%, transparent); color: inherit; border-radius: 2px; padding: 0 1px; }
.ss-actions { display: flex; gap: 6px; padding: 0 10px 8px; }
.ss-button { flex: none; font-size: 11.5px; padding: 3px 10px; border-radius: 6px; border: 1px solid var(--dsw-alias-border-l); background: var(--dsw-alias-bg-layer-3); color: var(--dsw-alias-label-primary); cursor: pointer; }
.ss-button:hover { background: var(--dsw-alias-interactive-bg-hover); }
.ss-context { border-top: 1px solid var(--dsw-alias-border-l); padding: 8px 10px; background: var(--dsw-alias-bg-layer-1); }
.ss-context-label { font-size: 10px; font-weight: 600; letter-spacing: .04em; color: var(--dsw-alias-label-tertiary); margin: 8px 0 2px; }
.ss-context-label:first-child { margin-top: 0; }
.ss-context-text { font-size: 12.5px; line-height: 1.6; color: var(--dsw-alias-label-secondary); white-space: pre-wrap; word-break: break-word; }
.ss-context-target { border-left: 2px solid var(--dsw-alias-state-business-primary); padding-left: 8px; }
.ss-notice { padding: 6px 10px 2px; font-size: 11.5px; color: var(--dsw-alias-label-tertiary); }
    .ss-notice-top { margin: 0; padding: 6px 10px; font-size: 11.5px; color: var(--dsw-alias-label-tertiary); background: var(--dsw-alias-bg-page); border-radius: 6px; }
    .ss-search-btn { height: 32px; padding: 0 12px; flex: none; border: none; border-radius: 8px; background: var(--dsw-alias-interactive-bg); color: var(--dsw-alias-label-primary); cursor: pointer; font-size: 12.5px; }
    .ss-scope { display: flex; align-items: center; gap: 6px; padding: 4px 12px; font-size: 11.5px; color: var(--dsw-alias-label-secondary); cursor: pointer; user-select: none; }
    .ss-scope input { accent-color: var(--dsw-alias-interactive-bg); cursor: pointer; }
@keyframes ss-flash-keyframes { from { background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 30%, transparent); } to { background: transparent; } }
.ss-flash { animation: ss-flash-keyframes 2s ease-out 1; border-radius: 6px; }
`

    function SearchPanel(props) {
      const { close, setQuery, setCrossWorkspace, runSearch, expand, collapse, jump, readContext, t } = props
      const state = useStoreValue(controller.store, s => s)
      const inputRef = React.useRef(null)

      const groups = React.useMemo(() => {
        const map = new Map()
        for (const result of state.results) {
          const list = map.get(result.sessionId)
          if (list) list.push(result)
          else map.set(result.sessionId, [{ ...result, title: result.title || result.sessionId }])
        }
        return [...map.entries()]
      }, [state.results])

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
                onClick: () => { const trimmed = state.query.trim(); if (trimmed !== '') runSearch(trimmed) },
              }, '搜索'),
              h('span', { className: 'ss-version' }, PLUGIN_VERSION),
              h('button', {
                type: 'button', className: 'ss-close', 'aria-label': t('close'),
                onClick: close,
              }, '✕'),
            ),
            state.notice ? h('div', { key: 'notice', className: 'ss-notice ss-notice-top' }, state.notice) : null,
            h('label', { className: 'ss-scope' },
              h('input', {
                type: 'checkbox',
                className: 'ss-scope-checkbox',
                checked: state.crossWorkspace === true,
                onChange: (event) => setCrossWorkspace(event.target.checked),
              }),
              h('span', null, t('crossWorkspace')),
            ),
            h('div', { className: 'ss-body' },
              state.status === 'loading'
                ? h('div', { key: 'loading', className: 'ss-status' }, t('loading'))
                : state.status === 'error'
                  ? h('div', { key: 'error', className: 'ss-status ss-status-error' },
                      `${t('errorPrefix')}${state.error ? `: ${state.error}` : ''}`)
                  : state.results.length === 0 && state.query !== ''
                    ? h('div', { key: 'empty', className: 'ss-status' }, t('empty'))
                    : groups.map(([sessionId, results]) => h('div', { key: sessionId, className: 'ss-group' },
                        h('div', { className: 'ss-group-head' },
                          h('span', { className: 'ss-group-title' }, results[0].title || sessionId),
                          h('span', { className: 'ss-group-count' }, String(results.length)),
                        ),
                        results.map((result) => {
                          const expandedKey = `${sessionId}:${result.message.seq}`
                          const expanded = state.expandedKey === expandedKey
                          const context = expanded ? readContext(sessionId, result.message.seq, 2) : null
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
            ),
          )))
    }

    // One controller per plugin instance; created inside apply so it closes over ctx.
    let controller = null

    return {
      inject: ['slots', 'sessions', 'locale', 'shortcuts', 'remote', 'remote.session', 'workspaces'],
      apply(ctx) {
        const store = createStore({
          open: false, query: '', status: 'idle', results: [], expandedKey: null, error: null, notice: null, crossWorkspace: false,
        })
        const service = createSearchService(ctx, (text) => { store.set(prev => ({ ...prev, notice: text })) })
        controller = createPanelController(service, store)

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
          readContext: (sessionId, seq) => service.readContext(sessionId, seq, 2),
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
