# @local/dsh-session-search

Search message content across all sessions in the Web UI: full-text hits with highlighted snippets, inline context expansion, and one-click jump to the message.

## Features

- **Shortcut panel**: Web default `Cmd/Ctrl+Alt+F` (Linux browsers `Ctrl+Shift+.`, Desktop `Cmd/Ctrl+Shift+F`); rebindable in Settings → Shortcuts
- **Full-text search**: case-insensitive, whitespace-flexible matching; hits show the session title plus a highlighted snippet
- **Inline expansion**: click "Expand" to see the hit message and its ±2 context messages
- **Jump to message**: smooth scroll and highlight in the current session; switches the main view for other sessions first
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

- **Host half** (`index.js`): registers the `GET /session-search/query` route; depends on the `webServer`, `sessionController`, `workspaceRegistry` Host services; search, loading, and matching all run in-process
- **Client half** (`client.js`): React panel (`shell.overlay` slot) plus shortcut registration; `fetch` calls the Host route to render hits; context expansion loads on demand via the `remote.session.page` RPC and caches locally
- **Degradation**: when the Host full-text index is unavailable (deployment config `openAt "never"`), the Host half enumerates every workspace's sessions as candidates as a fallback

## Installation

```bash
# Development machine, direct link install (link mode)
cd ~/works/dsh-plugin-hello
npx -p @deepseek-ai/dsh dsh plugin --profile web add ./dsh-session-search

# Or tarball install
npm pack ./dsh-session-search
npx -p @deepseek-ai/dsh dsh plugin --profile web add ./dsh-session-search-1.0.0.tgz
```

Restart the profile after installation (the Host half loads at service startup):

```bash
systemctl --user restart dsh-web.service   # or the service for the target profile
```

## Verification

1. Open the Web GUI, press the shortcut to open the search panel
2. Type a keyword and press Enter — hits appear with highlighted snippets
3. Click "Expand" — the context (before/center/after) displays correctly
4. Click "Jump to message" — the current session scrolls to the message; other sessions switch first
5. Check "Search all workspaces" and search a cross-workspace keyword — hits from other workspaces appear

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
