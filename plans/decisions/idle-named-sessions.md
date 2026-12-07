# Named sessions with an idle timeout close their own tabs (human asked)

- User, 2026-12-07: "I don't like that the tabs remain even after we use them. I would like to automatically stop them after one minute of non use."
- (agent) `connectViaExtension({ sessionName, idleTimeoutMs })` and `POST /cli/session/new { name, idleTimeoutMs }`. A later process with the same name, in the same browser, gets the same live session. The relay deletes the session with `closeCreatedTabs` once no Playwright client of it was connected for `idleTimeoutMs`.
- (agent) Idle means "no connected client", never CDP traffic. Every Playwright connect sends `Page.enable`/`Runtime.enable` to all tabs it can see, so counting commands would let unrelated sessions keep a tab alive.
- (agent) Named and idle sessions are not shared like other SDK sessions: their tabs are private, else another session could use a tab the idle timer then closes. Processes share a tab by reusing the session, so other agents neither see it nor keep it alive.
- (agent) The SDK only skips the delete on `close()` when the relay echoes `idleTimeoutMs`. Old relays: `close()` deletes the session and closes its tabs. No extension change: closing uses `closeTabsForKey`.
- (agent) `sessionName` without `idleTimeoutMs` is refused in the SDK, because `close()` would delete a session other processes reuse. `closeTabsOnEnd` with `idleTimeoutMs` is refused too.
- Rejected: a reaper process per skill (duplicated, races new runs), `window.close()` timers in the page (Chrome blocks them), a per-tab CDP activity timer in the relay or extension (any connect resets it).
- Lost: a relay restart forgets the session, so its tabs stay open. A client of the CLI executor (`playwriter -s <id> -e`) on a named session counts as connected until the session is deleted.
- Lives in: `playwriter/src/cdp-relay.ts` (`startIdleTimer`, `forgetSession`, `deleteSession`), `playwriter/src/relay-client.ts` (`connectViaExtension`).