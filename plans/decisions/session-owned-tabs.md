# Sessions own the tabs they create (human asked)

- User, 2026-11-10: "i would want to make pages created by agents via page new owned by the agent".
- A tab a CLI session opens with `context.newPage()`, and every popup opened from it, belongs to that session while the session exists. Only that session's Playwright clients see it: attach events, target lists, replays on connect, commands.
- (agent) Shared with every session: tabs the user toggled with the extension icon, tabs of deleted sessions or of an older relay start, tabs of SDK sessions (`createRelaySession`, scripts in several processes share one tab).
- (agent) Clients without a session (the MCP) see every tab, like before.
- (agent) The extension sends the tab's `groupKey` as `ownerKey` on `Target.attachedToTarget`. It equals the relay's `ownershipKey(sessionId)`. Old extensions send none, so every tab stays shared with them.
- (agent) OOPIF iframes and worker sessions follow the owner of their parent tab. Existing workers replay under their parent after reconnecting.
- Why: agents in parallel sessions stop navigating or closing each other's tabs. A Playwright session no longer sends `Runtime.enable` to a Patchright session's tabs, which broke Patchright stealth.
- Lost: one CLI session cannot pick up a tab another live CLI session opened.
- (agent, issue #143) `releasePage({ page })` hands a tab back to the user: detached and ungrouped like an icon click, left open, invisible to every session. The relay checks ownership, so a session can only release tabs it can see.
- (agent, issue #149) After a relay restart, `POST /cli/session/delete { sessionId, closeCreatedTabs: true }` still closes the lost session's tabs: the relay sends `closeTabsForKey` with the old key to every local extension. The key comes from the body (`ownershipKey` from `session/new`, SDK) or from the `ownerKey` of reattached tabs whose key ends in `:<sessionId>` (CLI, MCP; ids never repeat thanks to the counter file). The extension keeps `groupKey` across the restart, so only tabs the old session created close, never a tab the user dragged into its group. `listAllTabs()` does not expose the key: `group` is cosmetic and cleanup by key needs no new extension. Sessions are not persisted to disk (tried in 2c4265957, removed in 531a5ffcf), so `idleTimeoutMs` does not survive a restart. Keys live in service worker memory: if Chrome stops the worker while the relay is down, they are likely lost and nothing closes (`closedTabs: 0`, not reproduced).
- Open: whether a session can adopt a shared tab so others stop seeing it.
- Lives in: `playwriter/src/cdp-relay.ts` (`canClientSeeTarget`), `playwriter/src/relay-state.ts`, `extension/src/background.ts` (`ownerKey`).
