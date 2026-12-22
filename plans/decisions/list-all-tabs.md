# Agents list every tab and attach on demand (human asked)

- User, 2026-12-15: "add a function to list user opened tabs ... close all the tabs that I open without having to enable the extension on all of them". Then: "use a better name, listalltabs" and "if possible return real Page objects".
- `listAllTabs()` returns every open tab as plain objects. It reads `chrome.tabs` and `chrome.debugger.getTargets` and attaches nothing. `tab.id` is the CDP targetId, equal to `page.targetId()` after attach.
- (agent) `tab.page()` attaches one tab like an icon click by the user: default group, no owner key, shared with every session. It returns the real Playwright Page. `releasePage` hands it back.
- (agent) No flag on `context.pages()` and no lazy Page objects in the fork. `pages()` is sync and every Page needs the debugger and `Runtime.enable`, which would touch every user tab and break `session-owned-tabs.md` and Patchright stealth.
- (agent) Transport: custom `Playwriter.*` CDP methods on `browser.newBrowserCDPSession()`. The relay answers `Target.attachToBrowserTarget` with a new virtual session id each time; the session accepts only `Playwriter.*` methods. No fork change.
- (agent) Tabs private to other live sessions are left out of the list, and close/attach on them is rejected.
- (agent) Security: the extension already had `debugger` and `<all_urls>`, so no new Chrome permission. Refused over Remote control: a remote peer must not see every URL or take over logged-in tabs. ChatGPT's Chrome extension reads all tabs but asks per site; Claude in Chrome sees only its own group.
- Old extensions reply `{id}` with no result; the relay throws "Update the extension".
- Per-site approval (issue #134): see `site-approval.md`.
- Lives in: `playwriter/src/cdp-session.ts` (`listAllTabs`), `playwriter/src/cdp-relay.ts` (`Playwriter.listAllTabs`, `BROWSER_SESSION_PREFIX`), `extension/src/background.ts` (`listAllTabs`, `closeTab`, `attachTab`).