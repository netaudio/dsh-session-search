/**
 * Session content search (Host half of @netaudio/dsh-session-search).
 *
 * Serves one HTTP route, /session-search/query, that runs the whole search
 * in-process: candidate discovery through the sessionController service
 * (the same code path the session/page RPC uses, without wire serialization),
 * per-session history pages read locally, and message matching on the Host.
 * Only matched hits cross the wire, so the browser never downloads whole
 * session histories to search them.
 */
export const inject = ['webServer', 'sessionController', 'workspaceRegistry']

/** Case-insensitive substring match position and length (mirrors client). */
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

/** Extract searchable plain text from one wire event (tolerant of shapes). */
function extractText(event) {
  const data = event?.data
  if (typeof data === 'string') return data
  if (data && typeof data === 'object') {
    const message = data.message
    if (message && typeof message === 'object' && Array.isArray(message.content)) {
      return message.content
        .filter(block => block && typeof block === 'object' && block.type === 'text')
        .map(block => typeof block.text === 'string' ? block.text : '')
        .join('')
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

const SEARCH_MESSAGES_PER_SESSION = 120
const MAX_CANDIDATES = 40
// Mirrors dsh-client-ui-conversation's conversationContextKey: the exact value
// rendered as [data-chat-node-key]. Kinds come from the chat node definitions
// (message.ts -> 'input-message', assistant.ts -> 'assistant-step').
const CONTEXT_KIND = { user: 'input-message', assistant: 'assistant-step' }

/** Reconstruct the rendered node key so jump can match it precisely. */
function chatNodeKey(message) {
  const kind = CONTEXT_KIND[message.role]
  if (kind === undefined) return null
  const id = message.role === 'user'
    ? (message.messageId !== undefined ? String(message.messageId) : null)
    : (message.turn !== undefined && message.step !== undefined ? `${message.turn}:${message.step}` : null)
  if (id === null) return null
  return `${kind.length}:${kind}${id}`
}

/** Load one session's messages newest-first through the in-process controller. */
async function loadSessionMessages(controller, sessionId, signal) {
  const messages = []
  let beforeSeq
  for (let pages = 0; pages < 20; pages++) {
    const request = { address: { kind: 'session', sessionId }, maxMessages: SEARCH_MESSAGES_PER_SESSION }
    if (beforeSeq !== undefined) request.beforeSeq = beforeSeq
    const response = await controller.events(request, signal)
    const page = response?.value ?? response
    if (signal?.aborted) break
    if (pages === 0) console.log('[session-search] events() shape:', JSON.stringify(page && Object.keys(page)), 'records:', page?.records?.length ?? page?.value?.records?.length ?? '?')
    const before = messages.length
    for (const record of page?.records ?? []) {
      const event = record?.event
      if (!event || typeof event !== 'object') continue
      const text = extractText(event)
      if (text !== null && text.trim() !== '') {
        const role = event.type === 'user/message' ? 'user' : 'assistant'
        const message = { seq: event.seq, time: event.time, role, text }
        // Capture the identity needed to reconstruct the rendered node key.
        if (role === 'user' && event.data?.id !== undefined) {
          message.messageId = String(event.data.id)
        } else if (role === 'assistant' && event.data?.turn !== undefined && event.data?.step !== undefined) {
          message.turn = event.data.turn
          message.step = event.data.step
        }
        messages.push(message)
      }
    }
    const hasMore = page?.hasMore === true
    const seqs = (page?.records ?? []).map(record => record?.event?.seq).filter(seq => Number.isSafeInteger(seq))
    if (seqs.length === 0 || messages.length === before || !hasMore && seqs.length < SEARCH_MESSAGES_PER_SESSION) break
    if (!hasMore) break
    beforeSeq = Math.min(...seqs)
  }
  messages.sort((a, b) => a.seq - b.seq)
  return messages
}

/** Run the full search in-process; only hits return to the browser. */
async function searchOnHost(ctx, query, crossWorkspace, signal) {
  const controller = ctx.sessionController
  const ids = []
  let hostSearchFailed = false
  try {
    const result = await controller.search({ query }, signal)
    if (result?.ok && result.value) {
      for (const item of result.value.items) if (!ids.includes(item.sessionId)) ids.push(item.sessionId)
    }
    console.log('[session-search] host search returned', result?.ok ? result.value?.items?.length ?? 0 : 'failed', 'candidates')
  } catch (error) {
    hostSearchFailed = true
    console.warn('[session-search] host search failed:', error?.message ?? error)
  }
  if (crossWorkspace) {
    try {
      for (const workspace of ctx.workspaceRegistry.list()) {
        for (const sessionId of workspace.sessionIds ?? []) {
          if (!ids.includes(sessionId)) ids.push(sessionId)
        }
      }
    } catch (error) {
      // Workspace enumeration is best-effort.
    }
  }
  // The Host full-text index is disabled in this deployment (openAt "never"):
  // fall back to every registered workspace's sessions as candidates.
  if (hostSearchFailed || ids.length === 0) {
    try {
      for (const workspace of ctx.workspaceRegistry.list()) {
        for (const sessionId of workspace.sessionIds ?? []) {
          if (!ids.includes(sessionId)) ids.push(sessionId)
        }
      }
      console.log('[session-search] fallback enumerated', ids.length, 'candidates')
    } catch (error) {
      console.warn('[session-search] fallback enumeration failed:', error?.message ?? error)
    }
  }
  if (ids.length > MAX_CANDIDATES) ids.length = MAX_CANDIDATES
  const hits = []
  for (const sessionId of ids) {
    if (signal?.aborted) break
    let title = ''
    try {
      const { header } = await controller.state({ address: { kind: 'session', sessionId } }, signal)
      title = header?.title ?? ''
    } catch (error) {
      // Title is presentation-only; a failure must not drop the session.
    }
    let messages
    try {
      messages = await loadSessionMessages(controller, sessionId, signal)
    } catch (error) {
      continue
    }
    for (const message of messages) {
      const hit = matchQuery(message.text, query)
      if (hit === null) continue
      hits.push({
        sessionId,
        title,
        truncated: messages.length >= SEARCH_MESSAGES_PER_SESSION,
        message,
        nodeKey: chatNodeKey(message),
        pos: hit.pos,
        len: hit.len,
      })
    }
  }
  hits.sort((a, b) => b.message.time - a.message.time)
  return { hits, hostSearchFailed, candidateCount: ids.length }
}

export function apply(ctx) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    auth: 'required',
    path: '/session-search/query',
    handler: async (req, res, peer) => {
      if (peer?.principal?.kind !== 'owner') {
        res.writeHead(403, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: { code: 'forbidden', message: 'owner access required' } }))
        return
      }
      if (req.method !== 'GET') {
        res.writeHead(405, { allow: 'GET', 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: { code: 'method-not-allowed', message: 'GET only' } }))
        return
      }
      let url
      try {
        url = new URL(req.url, 'http://localhost')
      } catch (error) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: { code: 'bad-request', message: 'unreadable URL' } }))
        return
      }
      const query = url.searchParams.get('query') ?? ''
      const crossWorkspace = url.searchParams.get('cross') === '1'
      if (query.trim().length === 0) {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ ok: true, value: { hits: [] } }))
        return
      }
      const controller = new AbortController()
      const onClose = () => controller.abort()
      req.on('close', onClose)
      try {
        const value = await searchOnHost(ctx, query.trim(), crossWorkspace, controller.signal)
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ ok: true, value }))
      } catch (error) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: { code: 'internal', message: error instanceof Error ? error.message : String(error) } }))
      } finally {
        req.off('close', onClose)
      }
    },
  }), 'session-search: GET /session-search/query')
}
