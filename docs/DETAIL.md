# Session content search

Searches the full text of every message in your sessions and jumps straight to the hit.

Open the panel with the default shortcut — **Cmd/Ctrl+Alt+F** on Web (macOS / Windows), **Ctrl+Shift+.** in Linux browsers, or **Cmd/Ctrl+Shift+F** on Desktop — or bind your own combination in the Shortcut settings (command id `session.content.search`). Type keywords and every matching message appears, grouped by session, with the matched phrase highlighted. Click a hit to expand the full message with its surrounding context; **Jump to message** scrolls the conversation to that exact message — switching the main view first when the hit lives in another session.

The first search loads each session's messages through the Host event history and builds a process-local index; later searches scan that index instantly, with no network traffic. Sessions are capped at their first 300 messages when indexed, which the panel notes when it applies.

Turning the plugin off removes the panel and its shortcut; nothing else changes.
