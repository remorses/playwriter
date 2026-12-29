---
'playwriter': patch
---

Close a session's tabs, also after the relay restarts. Only tabs the session created and their popups close, never a tab the user dragged into its group. Works with the Chrome Web Store extension.

- CLI: `playwriter session delete <id> --close-tabs`
- MCP: `session_delete` with `closeTabs: true`
- SDK: `connectViaExtension({ closeTabsOnEnd: true })` in `close()`
- HTTP: `POST /cli/session/delete { sessionId, closeCreatedTabs: true }`, optionally with the `ownershipKey` from `POST /cli/session/new`. The response has `closedTabs`.

Right after a restart the relay waits a few seconds for the extension to reconnect.

Fixes #149
