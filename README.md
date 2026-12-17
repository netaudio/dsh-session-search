# @netaudio/dsh-session-search

[简体中文](./README.zh.md) · **English**

Search message content across all sessions in the Web UI: full-text hits with highlighted snippets, and one-click jump that lands precisely on the message.

## Features

- **Shortcut panel**: Web default `Cmd/Ctrl+Alt+F` (Linux browsers `Ctrl+Shift+.`, Desktop `Cmd/Ctrl+Shift+F`); rebindable in Settings → Shortcuts
- **Full-text search**: case-insensitive, whitespace-flexible matching; hits show the session title plus a highlighted snippet
- **Jump to message**: locates the exact message — the Host reconstructs each message's rendered node key so the client matches it precisely, and drives the app's own history loader (`session.loadThrough`) to page older messages in before scrolling; switches the main view first for other sessions
- **Search scope**: sessions across all registered workspaces (opt-in checkbox "Search all workspaces" controls cross-workspace scope)

## Architecture

**Matching runs on the Host** — the browser only downloads matched hits, never whole session histories:

```
Browser panel ──fetch──> Host route /session-search/query
                            │
                            ├─ sessionController.search()    candidate discovery (in-process)
                            ├─ workspaceRegistry.list()     workspace session enumeration (opt-in)
                            ├─ sessionController.events()   per-session history paging (in-process, no RPC serialization)
                            └─ local matchQuery()           only the matched few KB cross the wire
```

- **Host half** (`index.js`): registers the `GET /session-search/query` route; depends on the `webServer`, `sessionController`, `workspaceRegistry` Host services; search, loading, and matching all run in-process, and each hit carries a reconstructed `nodeKey` (mirroring the client's `conversationContextKey`) so the browser can locate the exact message node
- **Client half** (`client.js`): React panel (`shell.overlay` slot) plus shortcut registration; `fetch` calls the Host route to render hits; jumping first calls `sessions.binding(id).session.loadThrough(seq)` to page the hit's history into the turn-aware Chat view, matches the node by its exact `nodeKey` (with a Markdown-normalized text fallback), reveals any `hidden="until-found"` row, then scrolls it into view
- **Degradation**: when the Host full-text index is unavailable (deployment config `openAt "never"`), the Host half enumerates every workspace's sessions as candidates as a fallback

## Installation

```bash
# From npm (public registry)
npx -p @deepseek-ai/dsh dsh plugin --profile web add @netaudio/dsh-session-search

# Development machine, direct link install (link mode)
cd ~/works/dsh-plugin-hello
npx -p @deepseek-ai/dsh dsh plugin --profile web add ./dsh-session-search

# Or tarball install
npm pack ./dsh-session-search
npx -p @deepseek-ai/dsh dsh plugin --profile web add ./netaudio-dsh-session-search-1.1.0.tgz
```

Restart the profile after installation (the Host half loads at service startup):

```bash
systemctl --user restart dsh-web.service   # or the service for the target profile
```

> Newly published versions are not picked up for ~24h: pnpm's minimum-release-age resolves to the newest release at least 24h old. To install your own release right away, pin it — `@netaudio/dsh-session-search@1.1.0`.

## Verification

1. Open the Web GUI, press the shortcut to open the search panel
2. Type a keyword and press Enter — hits appear with highlighted snippets
3. Click "Jump to message" — the current session pages history and scrolls to the exact message; other sessions switch first
4. Check "Search all workspaces" and search a cross-workspace keyword — hits from other workspaces appear

## Layout

```
index.js               Host half (route + in-process search)
client.js              Client half (panel + shortcut)
cordis.patch.yml       Bundle patch layer
locale/en.json         Plugin metadata
locale/zh.json         Plugin metadata
docs/DETAIL.md         Detail page documentation
icon.svg               Icon
```

## Development

See [DEVELOPER.md](./DEVELOPER.md) for development, packaging, and release flow.
