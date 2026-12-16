# Session content search

Searches the full text of every message in your sessions and jumps straight to the hit.

Open the panel with the default shortcut — **Cmd/Ctrl+Alt+F** on Web (macOS / Windows), **Ctrl+Shift+.** in Linux browsers, or **Cmd/Ctrl+Shift+F** on Desktop — or bind your own combination in the Shortcut settings (command id `session.content.search`). Type keywords and every matching message appears, grouped by session, with the matched phrase highlighted. **Jump to message** scrolls the conversation to that exact message — switching the main view first when the hit lives in another session, and paging older history in on demand so even messages far above the loaded window are found.

Matching runs entirely on the Host: each search scans the relevant sessions' event history in-process and returns only the matched hits, so the browser never downloads whole session histories. Each session is searched over its most recent 120 messages.

Turning the plugin off removes the panel and its shortcut; nothing else changes.
