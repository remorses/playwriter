---
'playwriter': patch
---

Close a session's tabs after the relay restarts. Pass the `ownershipKey` from `POST /cli/session/new` to `POST /cli/session/delete` with `closeCreatedTabs: true`: the relay closes only the tabs that session created and their popups, never a tab the user dragged into its group. `connectViaExtension({ closeTabsOnEnd: true })` now does this in `close()` too. Works with the Chrome Web Store extension.

Fixes #149
