# Changelog

## 0.18.0

1. **Playwriter passkeys.** Agents can register and use passkeys with no dialog, Touch ID or focus change, also in background tabs. Keys are saved on disk before the site gets them.

   ```js
   await passkeys.enable({ page: state.page })
   await state.page.getByRole('button', { name: 'Add passkey' }).click()
   ```

   Manage the keys with `playwriter passkey list`, `delete`, `export` and `import`. In an enabled tab, sign-in falls back to Chrome's own passkeys when Playwriter has no key for the site. Not available in Patchright sessions.

2. **Pay with Google Pay.** `openGooglePay({ page, button })` opens the Google Pay sheet in the user's Chrome as a background tab, without stealing focus. Works with Stripe Checkout.

3. **Close a session's tabs, also after the relay restarts.** Only tabs the session created and their popups close, never a tab the user dragged into its group. Works with the Chrome Web Store extension. [#149](https://github.com/remorses/playwriter/issues/149)

   ```bash
   playwriter session delete <id> --close-tabs
   ```

   MCP: `session_delete` with `closeTabs: true`. SDK: `connectViaExtension({ closeTabsOnEnd: true })`. HTTP: `POST /cli/session/delete { sessionId, closeCreatedTabs: true }`, optionally with the `ownershipKey` from `POST /cli/session/new`.

4. Exposed bindings no longer fail with "Assertion error" when several Playwriter clients share a tab.
5. `playwriter cloud login` backs off correctly when the server asks it to slow down, stops polling after the code expires and reports network failures clearly.
6. The skill shows how to write a site SDK with the Node API: a class whose constructor takes one object with the page and shared data, with one object argument per method.

## 0.17.0

1. **Take turns on a shared tab.** Use `await using connection = await connectViaExtension({ sessionName: 'shop', idleTimeoutMs: 60_000, exclusive: true })`. Waiting processes report who holds the session. Pass `signal: AbortSignal.timeout(30_000)` to limit the wait.
2. **Patchright sessions now use Playwright 1.66.1.** Evaluation runs in the main world by default. To use the isolated world, replace the old boolean argument with `await page.evaluate(() => document.title, undefined, { isolatedContext: true })`.
3. **Relay logs omit scripts, typed text and page content by default.** CDP logs default to 32 KiB per entry and 10 MiB per file. Start the relay with `PLAYWRITER_LOG=off` to disable logs or `PLAYWRITER_LOG=full` to include sensitive payloads. [#167](https://github.com/remorses/playwriter/issues/167)
4. Private tabs no longer send download URLs, filenames or progress to other sessions.
5. After an extension reconnect, `state` recovers top-level pages by Chrome target ID, even when tabs share a URL. Check the page before retrying an interrupted action. Restarting the relay still ends the session.
6. Tabs with `idleTimeoutMs` now close after disconnects, reconnects and interrupted launches. Popups you opened yourself stay open.
7. Multiple clients can connect to `http://127.0.0.1:19988` at once. Refusing a duplicate client ID leaves the first connection working. Thanks @ReeceHarding for #169 and #170.
8. `waitForHandoff()` returns when navigation replaces the document. Check the destination to confirm that sign-in succeeded.
9. `createEditor` lists every inline script and style separately and drops old sources on navigation. `getCleanHTML` preserves line breaks and empty table cells. Thanks @inj-src for #171 and #163.
10. Global installs resolve the Hono server peer dependency. Thanks @vichzp for #165.
11. The skill shows how to type sandbox helpers with `import type { BrowserTab, Page } from 'playwriter'` and when to use `patchright: true` for signed-in sites.

## 0.16.0

1. **Find an open Chrome tab without attaching to every tab.** Use `const tabs = await listAllTabs()`, then `await tab.page()` to attach or `await tab.close()` to close it. The SDK exports `listAllTabs({ context })`. Requires extension 0.0.181. Other sessions’ private tabs stay hidden. Remote control does not support this feature.
2. **Close idle tabs automatically.** `await context.newPage({ idleTimeoutMs: 600_000 })` closes the tab after ten minutes of session inactivity. Hand it off to keep it open. SDK idle cleanup leaves tabs you open between runs alone.
3. Patchright uses more natural key timing and small idle pointer movements. Drift stops when you resume input, navigate or disconnect.
4. A single execution that loads the same public site in more than two tabs now shows a warning.
5. Deleting the folder where you started the relay no longer stalls screenshots and later connections. Failed temporary folder creation no longer leaves stale clients. [#156](https://github.com/remorses/playwriter/issues/156)
6. CSS edits with `dryRun: true` leave the stylesheet untouched. Thanks @bardrop for [#150](https://github.com/remorses/playwriter/pull/150).

## 0.15.1

1. **Tabs of `sessionName`/`idleTimeoutMs` sessions keep focus emulation**: the page sees `document.hasFocus()` true and a visible document, so bot checks like Cloudflare's "Just a moment" page finish in the background tab, as they do for other SDK sessions.
## 0.15.0

1. **SDK tabs close themselves when no process uses them**: `connectViaExtension` takes `sessionName` and `idleTimeoutMs`. CLIs that run one process per command reuse one relay session and its tab between runs. `close()` only disconnects, and the relay closes the session's tabs once no process was connected for `idleTimeoutMs`.

   ```ts
   await using connection = await connectViaExtension({
     tabGroup: 'shop',
     sessionName: 'shop', // later processes reuse this session and its tab
     idleTimeoutMs: 60_000, // the tab closes 60s after the last run
   })
   const context = connection.browser.contexts()[0]
   const page = context.pages().find((p) => p.url() === 'https://shop.example/') ?? (await context.newPage())
   ```

   Tabs of such a session are visible only to its connections, so other agents cannot use them or keep them open. A relay restart forgets the session and leaves its tabs open. Docs: https://playwriter.dev/docs/sessions#closing-idle-tabs-automatically

2. **`editor.edit()` and `editor.write()` throw on JavaScript syntax errors**, also with `dryRun: true`. Before, they returned `{ success: true }`, the page kept the old code, and `editor.read()` showed the broken code as if it was applied. If the edited script throws while it runs, that error is reported too.

3. **Docs: attach to a hosted Chrome over authenticated CDP** and inspect its existing tabs.
## 0.14.0

1. **`handoff` cards always have a Done button, and Done is how the agent resumes**: `handoff` drops the `manual` option and `waitForHandoff` drops `until`. `waitForHandoff` returns when the user presses Done and throws when they close the card. It no longer polls the page, so check the page yourself after it returns.

   ```js
   const { link } = await handoff({ page: state.page, message: 'Sign in to Discord with your own account.' })
   // send the link in chat, then wait in a background execute with a long --timeout
   await waitForHandoff({ page: state.page }) // returns on Done, throws on close
   ```

   Done and close both fade the card out right away, even when no `waitForHandoff` is running, and the card no longer comes back after a navigation. A `waitForHandoff` started after the click returns (Done) or throws (close) at once. The skill now tells agents to send the link first and wait only in the background, so the user always sees the link.

2. **Warning for long fixed waits, and faster scraping in the skill**: execute prints a `[WARNING]` when `waitForTimeout()` calls in one call add up to more than 3s, with the waits to use instead. The skill teaches waiting for text on unknown pages (`page.waitForFunction`, `getByText(regex).waitFor()`), `Promise.all([page.waitForResponse(...), click()])` around clicks, reading shop data from the site's own JSON (Shopify `/cart.js`, WooCommerce Store API), and running known flows in one call with parallel tabs.

## 0.13.0

1. **Hand the tab to the user with `handoff()`**: for a step only the user can do, like a sign-in, a 2FA code, a captcha or a phone approval. `handoff` shows a Playwriter card in the tab without stealing focus and returns a link for the chat. Opening the link brings the tab to the front and scrolls to the step.

   ```js
   const { link } = await handoff({ page: state.page, message: 'Sign in to Discord with your own account.' })
   await handoff({ page: state.page, message: 'Enter the 6-digit code.', target: state.page.locator('#otp') }) // rings the field
   await handoff({ page: state.page, message: 'Approve the sign-in on your phone.', manual: true }) // adds a Done button

   await waitForHandoff({ page: state.page, until: /\/channels\/@me/ }) // URL RegExp, or a function run in the page
   await waitForHandoff({ page: state.page }) // manual: waits for Done
   await clearHandoff({ page: state.page }) // remove the card without waiting
   ```

   The card shows one line saying what to do, in the top-right corner or beside a `target` element with a ring around it. If the user closes the card with its X, `waitForHandoff` throws so the agent can ask in chat. The card works on pages with a strict CSP and Trusted Types, lets clicks through, follows the system light or dark mode, and comes back after navigations until the handoff ends.

   Watch how it works: https://playwriter.dev/assets/handoff-explainer.mp4

2. **`releasePage({ page })` hands a tab back to the user without closing it**: the tab stays open, Playwriter detaches the debugger from it and takes it out of the tab group, and no session can see it anymore. Chrome hides the "started debugging this browser" banner once no tab is attached. For Playwright the page is closed. It is a global in `execute` and an export of the `playwriter` package:

   ```ts
   import { releasePage } from 'playwriter'

   await releasePage({ page })
   ```

   Needs extension 0.0.180 or newer. With an older extension `releasePage` throws and the tab stays attached.

3. **`Authorization: Bearer <token>` on the `/cdp` WebSocket**: with `playwriter serve --token`, the `/cdp` WebSocket only read the token from `?token=`, where other local users can read it with `ps`. The relay now also accepts the header, like the HTTP routes do. `?token=` keeps working, and a traforo tunnel still needs it.

   ```ts
   const browser = await chromium.connectOverCDP('ws://127.0.0.1:19988/cdp/session1', {
     headers: { Authorization: `Bearer ${process.env.PLAYWRITER_TOKEN}` },
   })
   ```

4. **Agents use headless Chrome only when the user asks**: the skill, the CLI `--browser` help and the MCP `session_new` description say this. The skill also says to never use headless on live production sites like x.com, Google or Reddit unless asked.

5. **Attach Playwriter's own pages with an icon click**: extension 0.0.175 blocked every `chrome-extension://` page, so a click on the welcome or tutorial page did nothing. Now a user click attaches the tab. Agents still cannot open or navigate to these pages, and automatic attach paths (popups, tabs dragged into a Playwriter group) still skip them. Remote control peers cannot send commands to a tab attached this way.

6. **Tabs attach reliably when another extension's iframe is still loading**: pages with iframes from extensions like LastPass or 1Password could fail to attach with "Cannot access a chrome-extension:// URL of different extension". The extension now removes these iframes before every attach attempt, not only after a failed attach.

7. **The extension no longer keeps Chrome busy when pages change their title**: every tab update made the extension set the icon, title and badge of every open tab again. With 20 tabs that update their title every second, Chrome used about 1.5 CPU cores and attaching a new tab could time out. Now only the tabs whose state changed are updated. Icons, titles and badges look the same as before.

8. **`editor.edit()` writes `newString` as is**: a `newString` with `$$`, `$&`, `` $` `` or `$'` was rewritten. `$$('a')` became `$('a')` and `$&` became the replaced text.

## 0.12.0

1. **MCP sessions work like the CLI**: the MCP now runs code in relay sessions. MCP tabs belong to their session, survive relay upgrades and show in `playwriter session list`. Cancelling a tool call in the client stops the running execute. New MCP tools:

   - `session_list`: active sessions and the browsers a new session can use
   - `session_new`: pick a browser key, `headless`, `cloud` (with proxy options), `direct` CDP or a `remote` control id, plus `patchright` and `tabGroup`
   - `session_update`: switch `patchright` or the tab group
   - `session_delete`: delete a session, optionally closing its tabs

   `execute` and `reset` take an optional `session`. Without it they use a default session, created on first use when one browser is connected.

   **Breaking:** the MCP no longer reads `PLAYWRITER_DIRECT`, and `playwriter --patchright` is removed. Use `session_new` with `direct` or `patchright` instead.

2. **Clients cannot open Playwriter's extension pages**: `Target.createTarget` and `page.goto()` could open `chrome-extension://<playwriter id>/...` pages, and code there had the extension's privileges. The extension now rejects these URLs with `Playwriter clients cannot open extension pages.` Extension pages are also removed from an attached tab's back/forward history. Needs extension 0.0.175.

3. **Hardened local relay**:
   - Websites can no longer start or stop a skill recording with a cross-origin `POST` to `/recorder/*`. Privileged routes check the exact `application/json` media type.
   - `playwriter serve --host` with any non-loopback address, for example a LAN IP, now requires `--token`.
   - `~/.playwriter` is `0700`, and `relay-server.log` and `cdp.jsonl` are `0600`. `cdp.jsonl` redacts `Cookie`, `Set-Cookie`, `Authorization` and cookie results.
   - Relay tokens are compared in constant time, and the Chrome for Testing zip downloads to a private temp folder.

4. **Clearer Patchright guidance for agents**: the skill tells agents to use `--patchright` on every production site where you are logged in, and never on localhost or the site being built in the current project.

## 0.11.0

1. **New `--patchright` session mode with human-like input**: for production sites where you are logged in. The session connects with Patchright (`@playwriter/patchright-core`) instead of Playwright. Mouse moves follow curved paths, clicks get human press timing, scrolling glides in wheel flicks, and key presses are spaced 30-110 ms apart.

   ```bash
   playwriter session new --tab-group shop --patchright
   # switch an existing session; tabs stay open, state is cleared
   playwriter session update 1 --patchright
   playwriter session update 1 --patchright false
   ```

   With Patchright, `page.evaluate` runs in the main world like in Playwright. Pass `true` as fourth argument for Patchright's isolated world, where pages cannot see the call. `snapshot`, `getPageMarkdown` and `waitForPageLoad` always run isolated. `page.on('console')` stays silent because Patchright keeps CDP `Runtime` off; use `getLatestLogs`. The Node API takes `connectViaExtension({ patchright: true })`, and `playwriter --patchright` (MCP) also humanizes input. The driver is now per session, not per relay.

2. **Each CLI session sees only its own tabs**: a session sees the tabs it opened (and their popups), plus tabs you enabled with the extension icon. Parallel agents no longer navigate or close each other's tabs. Tabs of a deleted session become shared again. SDK scripts and the MCP still see every tab. Needs extension 0.0.174; with an older extension every tab stays shared.

3. **Tabs report focus only while an execute uses them**: `document.hasFocus()`, `focus` and `blur` events of a CLI session's tab are active only while an execute of that session runs. Before, every attached tab claimed focus all the time, and chat apps marked messages as read in tabs nobody looked at. MCP and SDK connections keep the always-focused behavior.

4. **Native screen recording**: `recording.start` now uses Chrome's own screen recorder (Chrome 153+). A 1080p recording costs about 4x less Chrome CPU and 15x less CDP traffic.
   - Defaults are 60 fps (max 120) and a 3840 px longest edge. Pass `maxSize: 1920` for X uploads.
   - Output is H.264 MP4, so stop takes under a second. `codec: 'av1'` keeps Chrome's output and needs no ffmpeg.
   - `audio: true` records tab audio, cross-origin iframes included.
   - Auto-stop is 60 minutes and saves the file. A closed page keeps what was recorded. `stop()` returns `endReason`.
   - The video grows in `<name>.<id>.partial.mp4`, so a crash leaves a playable file.
   - `recording.stop({ page })` recovers a lost handle. Relative `outputPath` resolves against the session cwd.
   - The `quality` option is removed. Older Chrome fails with an "update Chrome" error.

5. **Warnings for verification and block pages**: after an execute navigates, Playwriter checks for a verification page. Checks that clear by themselves are waited out. Otherwise execute prints a `[WARNING]` that tells the agent not to reload and to ask the user.

6. **Pages can no longer see Playwriter's scripts**: the ghost cursor, bot challenge check and screenshot cleanup run in a private isolated world. Pages find no `__playwriterGhostCursor` global, leftover `<style>` or `<html>` class. With human-like input, element clicks land a few pixels off center, inside the element.

7. **`snapshot()` shows element state**: in Playwright aria syntax, before the locator:

   ```
   - heading "Settings" [level=2]
   - checkbox "Alerts" [checked] [id="alerts"]
   - [expanded] role=button[name="Menu"i]
   ```

   `snapshot({ search })` now matches strings case-insensitively, handles regexes with the `g` flag, and starts with a match count like `12 matches (showing 10)`. Snapshots never show Playwriter's toolbar.

8. **Web workers work**: `page.on('worker')`, `page.workers()` and `worker.evaluate()` work in Playwright and Patchright sessions, also for workers that already ran before a reconnect.

9. **Safe CLI upgrades**: a newer CLI asks the old relay to drain. It refuses new executes with a "relay is restarting" error and waits up to 30 seconds for running ones. `playwriter serve restart` refuses while executes run; pass `--force` to restart anyway. Ctrl-C or an agent bash timeout on `playwriter -e` aborts the running script.

10. **Session ids are never reused**: ids survive relay restarts in `~/.playwriter/session-counter.json`. A stale `-s 1` now fails with `Session N ended or was lost when the relay restarted` instead of running in another agent's session.

11. **Relay survives agent mistakes**: a missing `await` or a throwing timer callback no longer kills the relay. The session gets a `[WARNING] Unhandled promise rejection in your code (missing await?)` line. `reset` and `session delete` clear pending sandbox timers. `relay-server.log` keeps the previous run as `relay-server.log.1` and rotates at 20 MB. A background relay now uses `PLAYWRITER_PORT`.

12. **Execute output keeps the return value**: long `console.log` output no longer hides the result. Logs keep their start and end, and repeated lines show once with a count, like `[log] retrying (x37)`. `playwriter -e` no longer cuts error output at 64 KiB when piped.

13. **Better recovery guidance**: execute warns when a page in state crashes. Errors for crashed tabs, closed pages and failed navigations give specific steps instead of a session reset. Actions are never retried automatically.

14. **Cookies and `route.fetch()` work**: `route.fetch()`, `context.cookies()` and `context.addCookies()` work, also with older extensions. `context.clearCookies()` throws a clear error, because it would delete cookies for every site in your browser. Fixes [#66](https://github.com/remorses/playwriter/issues/66).

15. **Long `page.evaluate()` calls**: `page.evaluate()` and `page.waitForFunction()` can wait up to 5 minutes. Before, the relay cut them at 30 seconds with a misleading "Execution context was destroyed" error.

16. **New CDP clients no longer break other sessions on a tab**: a running `page.evaluate()` keeps working and element handles stay valid when another client connects.

17. **Raw CDP clients get `Target.targetInfoChanged`**: browser-use and other clients that track page URLs from this event no longer see every page as blank.

18. **`refToLocator` resolves labelled screenshot refs**: it uses refs from the last `screenshotWithAccessibilityLabels` call. Labels are also drawn in the right place on scrolled pages.

19. **Extension welcome page shows if Playwriter is pinned**: the "Pin the extension" step turns into a checkmark when you pin it.

20. **Playwright 1.64.1**: `@xmorse/playwright-core` is based on Playwright 1.64.1. `locator.dblclick()` sends a real double click, and `playwriter recorder` reports clicks live, so a click comes before the popup it opens. Every recording names its first page `page`.

## 0.10.0

1. **`recording.start()` returns a handle and supports a manual clock**: a manual clock keeps agent thinking time out of demo videos.

   ```js
   state.video = await recording.start({ page: state.page, outputPath: '/abs/demo.mp4', clock: 'manual' })

   await state.page.getByRole('button', { name: 'Open' }).click()
   await state.video.wait(800)          // records the next 800ms

   await state.video.setPage(otherTab)  // record another tab from now on
   await state.video.stop()
   ```

   With `clock: 'manual'` frames are written only inside `wait(ms)`. The page keeps running normally, so the video has no idle time and needs no `createDemoVideo` pass. Put each action and its `wait()` in the same execute call. The default `clock: 'real'` records wall-clock time like before. The library `startRecording()` also accepts `clock: 'manual'` and has `wait(ms)` and `setPage(page)`.

   **Breaking:** `recording.stop({ page })`, `recording.isRecording({ page })` and `recording.cancel({ page })` are removed, and so are the `startRecording`, `stopRecording`, `isRecording` and `cancelRecording` sandbox aliases. Use the handle:

   ```js
   state.video = await recording.start({ page: state.page, outputPath })
   await state.video.stop() // also: state.video.cancel(), state.video.isRecording
   ```

   This also fixes `recording.stop()` in a later execute call, which failed with "No active recording for this page" and left the recording running.

2. **Timed-out `execute` code is aborted and cannot overlap the next call**: on timeout the script's running Playwright action is cancelled (a pending click never fires later), its later calls throw, and a new `signal` global (AbortSignal) is aborted. New execute calls always run at once. Pass `signal` to `fetch` or check `signal.aborted` in long loops so they stop on timeout:

   ```js
   for (const url of urls) {
     if (signal.aborted) break
     await fetch(url, { signal })
   }
   ```

3. **Idle headless sessions are deleted after 30 minutes**: the shared headless Chrome now exits when its last session goes away, instead of running for days when agents forget `playwriter session delete`.

4. **Headless mode keeps the Chromium sandbox on**: `--browser headless` sessions now run sandboxed, so a page that exploits a Chrome bug stays inside the renderer sandbox. Linux as root (Docker) keeps the old behaviour, since Chromium cannot start sandboxed there.

5. **Recording no longer crashes NVIDIA NVENC encoders when the viewport changes**: frames keep a fixed sample aspect ratio. Recording also starts faster: the first live frame is used without waiting for a slow screenshot.

6. **Screenshots always restore the page UI**: page screenshots and `screenshotWithAccessibilityLabels` restore the hidden toolbar, scrollbars, caret and labels when capture fails.

7. **Skill docs no longer suggest `.first()`, `.last()` or `.nth()` for strict mode violations**: these click by position and can hit the wrong element. Agents now retry with the unique locator listed in the Playwright error.

8. **Shorter agent install prompt on the extension welcome page**.

## 0.9.0

1. **Screen recording and streaming without an extension click**: `recording.*` and `stream.*` now use CDP screencast piped to `ffmpeg` instead of `chrome.tabCapture`. No user click and no special Chrome flags. Recording now also works in direct CDP mode, headless, cloud browsers and Remote control, and survives cross-site navigation.

   ```js
   await recording.start({ page: state.page, outputPath: './demo.mp4', audio: true })
   await state.page.click('a')
   const { path, duration, size } = await recording.stop({ page: state.page })
   ```

   - **`ffmpeg` on PATH is required.** `.mp4`, `.mov`, `.mkv` use H.264 (hardware encoder when available) + AAC. `.webm` uses VP8 + Opus.
   - **Page audio** with `audio: true` taps `<audio>`, `<video>` and AudioContext output. Default off for recordings, on for streams. Cross-origin iframe audio is not captured.
   - New options `maxSize` (longest edge, default 1920) and `quality` (JPEG, default 90).
   - **Breaking:** `videoBitsPerSecond` and `audioBitsPerSecond` are removed. The library exports `stopRecording`, `isRecording` and `cancelRecording` are replaced by `startRecording({ page, outputPath })`, which returns a recording with `stop()` and `cancel()`. The relay `/recording/*` and `/stream/*` endpoints are removed.
   - `stream.stop()` returns `{ duration, frames }`. Streams end when the page closes or the session is reset.
   - The skill recorder and a video recording on the same tab no longer stop each other.
   - The extension no longer asks for the `tabCapture` permission.

2. **Skill recordings explain why a step failed**:

   - **Toasts and alerts**: new `toast` events hold the text of `role=alert`, `role=status` and `aria-live` regions. A click that sent no request because the site refused it on the client (limits, validation) now shows the reason.
   - **Same-origin GETs** (quota checks, job polling) are recorded. Cross-origin GETs are still skipped.
   - **Compressed response bodies**: gzip and brotli JSON responses are stored instead of `responseBodyOmitted: "encoded"`.
   - **`afterAction`**: `network` and `toast` events carry the id of the action that happened up to 3s before them.
   - **Auto-stop at 500 MB**: recordings stop when frames and events grow past 500 MB. The `recording-stopped` event has `reason: "max-size"` and the total `bytes`.

   New CLI options to read recordings faster:

   ```bash
   playwriter recorder events --errors                          # failed requests, console and page errors, toasts
   playwriter recorder events --exclude 'analytics|telemetry'   # drop noisy network URLs
   playwriter recorder frame 42 --offset 1500                   # screencast frame 1.5s after event 42
   ```

   The thin timeline merges runs of identical requests into one event with `repeat` and `lastId`.

3. **Chrome menus and a smaller in-page toolbar**: right-click a page or the extension icon to find Playwriter actions.

   ```
   page right-click > Playwriter         extension icon right-click
   ├─ Copy Playwriter Locator for this element
   ├─ ───────────                ┐
   ├─ Copy remote agent prompt   │ only while sharing ──> same items
   ├─ Copy remote id             │
   └─ Stop sharing               ┘
   ```

   - **Copy Playwriter Locator** works on any tab, even before you enable Playwriter on it. It pins the right-clicked element (also inside open shadow roots), copies the `playwriter -e 'inspectPinnedElement(...)'` command and attaches the tab.
   - Short toasts like `Copied locator` and a short sound confirm every copy.
   - The in-page toolbar now starts as a small tab at the top center of the page. Click it to open the full toolbar with labels; `×` collapses it again. No hover expansion or dragging. Agent clicks still pass through it.
   - **Record Skill** and **Remote control** start from the toolbar. Toolbar and menus share one Remote control state, so you can start sharing from the toolbar and stop it from the menu.

4. **Breaking: `connectViaExtension()` keeps tabs open on `close()` by default**: each SDK script closes the tabs it opens, so a later process or another script sharing the tab can keep using it.

   ```ts
   await using connection = await connectViaExtension({ tabGroup: 'docs' })
   await using page = await connection.browser.contexts()[0].newPage() // closes its tab at scope end
   await page.goto('https://example.com')
   ```

   Pass `closeTabsOnEnd: true` for the old behavior: `close()` also closes every tab the connection opened, plus popups they opened.

5. **Ghost cursor stays hidden until the agent uses the mouse**: it now appears on the first click, move or scroll, then fades out after 5 seconds idle.

6. **Remote control tunnels no longer stay awake while idle**: relays send WebSocket protocol pings that Cloudflare answers at the edge, instead of a JSON ping every 5 seconds. Dials to a browser that stopped sharing fail at once and back off from 1s up to 60s; after 10 minutes offline the relay stops dialing, and the next `execute` on that session dials again. A failed `playwriter session new --remote <id>` no longer leaves a dial running.

7. **Fixed the page closing when another extension injects an iframe**: password managers like 1Password inject a `chrome-extension://` iframe on focus, and Chrome then detaches the debugger from the whole tab. The extension now removes those iframes, reattaches with the same session and restores init scripts, exposed functions, viewport and emulation, so the same `page` keeps working. Chromium treats this detach as intended: https://issues.chromium.org/issues/498987209

8. **Fixed new tabs missing from `context.pages()`** when Chrome creates them inside a Playwriter group without a later group-change event. Child tabs are now controllable without another extension click.

9. **Fixed `Function "__pw_recorderRecordAction" is not exposed` page errors** when several sessions or CDP clients share a tab. Only the client that exposed a function now answers its calls (via `@xmorse/playwright-core@1.59.14`).

10. **Better welcome page**: the agent install prompt now ends with the agent telling you what Playwriter can do (your own Chrome with logins, working together in one browser, full Playwright API, Record skill, Remote control). CLI examples fit on one line.

11. **Skill tells agents to pass a short `--tab-group` name** like `docs` or `shop` instead of using the default `playwriter` group.

## 0.8.0

1. **Remote control shares the browser, not one tab** — a remote agent connected with `playwriter session new --remote <id>` now gets the same access as a local agent. It sees and drives every tab where Playwriter is enabled, and opens new background tabs with `context.newPage()` in the session's `remote` tab group. `context.pages()[0]` is still the tab where sharing started.

   ```bash
   playwriter session new --remote <id>
   playwriter -s 1 -e "state.page = await context.newPage(); await state.page.goto('https://example.com')"
   ```

   Whole-profile cookie APIs (`Network.getAllCookies`, `Network.clearBrowserCookies`, `Storage.*Cookies`) and `Network.clearBrowserCache` stay blocked, so an agent cannot wipe every login by accident. Remote control is still not a sandbox: share the id only with agents you fully trust.

   **Stop sharing** works from the Remote ON dropdown of any Playwriter tab and closes the tunnel immediately. Tabs the remote agent opened are detached and left open. Sharing also ends when the tab where it started is closed. Remote sessions only regroup or rename tabs they opened, and never touch the tabs of a local session with the same id.

2. **Breaking: no default `page` global, Playwriter never opens tabs on its own** — before, every execute call made sure a default page existed and opened `about:blank` when no tab was open, even when your code never used `page`. Now reading `page` throws with a hint, the relay no longer auto-creates a tab, headless and direct CDP sessions start without a tab, and `PLAYWRITER_AUTO_ENABLE` is removed. Store your own page in `state`:

   ```js
   // new tab
   state.page = await context.newPage()
   await state.page.goto('https://example.com')

   // a tab the user already opened (last match = most recently opened)
   state.page = context.pages().findLast((p) => p.url().includes('example.com'))

   await snapshot({ page: state.page })
   ```

   Helpers now need an explicit page: `snapshot` (also accepts a `locator` or `frame`), `getLatestLogs`, `waitForPageLoad`, `refToLocator`, `screenshotWithAccessibilityLabels`, `getPageMarkdown`, `ghostCursor.*`, `recording.*`, `stream.*`, and `cloud.sendCookies({ from })`. `playwriter stream start` streams `state.page`; `stream stop` and `stream status` also work after a session reset. `reset` no longer reports a current page URL.

3. **`connectViaExtension()` closes only its own tabs, supports `await using`, and can keep tabs** — the connection closes automatically at scope end, also when code throws. `close()` closes only the tabs that connection opened, plus popups they opened, so two SDK scripts or an SDK script next to a CLI session no longer close each other's tabs. Pass `closeTabsOnEnd: false` to keep the tabs, so a later process can reuse them:

   ```ts
   import { connectViaExtension } from 'playwriter'

   // process A
   await using a = await connectViaExtension({ tabGroup: 'job', closeTabsOnEnd: false })
   await (await a.browser.contexts()[0].newPage()).goto('https://example.com')

   // process B, later
   await using b = await connectViaExtension({ tabGroup: 'job' })
   const page = b.browser.contexts()[0].pages().findLast((p) => p.url().includes('example.com'))
   ```

   `await using` needs Node 24+, or TypeScript 5.2+ / tsx. Tab cleanup needs the latest extension; older extensions leave the tabs open and log a warning. `deleteRelaySession({ sessionId, closeCreatedTabs: true })` exposes the same cleanup for custom clients. Popups opened from a session's tab now belong to that session, so `session update --tab-group` moves them too. After a relay restart, a new session `1` never owns or closes the tabs of an older session `1`.

   The recorder instructions and `playwriter skill` now show how to turn a recording into a standalone typed SDK with `connectViaExtension`. See https://playwriter.dev/docs/sessions#node-api.

4. **Pick a browser with `selectBrowser` and `listBrowsers()`** — when the extension runs in more than one browser or profile, choose which one `connectViaExtension()` controls:

   ```ts
   import { connectViaExtension, listBrowsers } from 'playwriter'

   await using connection = await connectViaExtension({
     selectBrowser: (browsers) => {
       // [{ id, browser: 'Brave', email: 'me@work.com', activeTabs, playwriterVersion }]
       return browsers.find((b) => b.browser === 'Brave' && b.email === 'me@work.com')
     },
   })

   // same list, without connecting
   const browsers = await listBrowsers()
   ```

   `id` is stable across restarts, so you can save it. Without `selectBrowser`, connecting with several browsers fails with a list of connected browsers.

5. **Anonymous usage stats** — the local relay sends event names, a random install id, the Playwriter version, OS, session kind, and hourly execute counts to [Strada](https://strada.sh). It never sends code, URLs, page content, emails, or hostnames. The CLI prints a one-time notice. Opt out, then restart the relay:

   ```bash
   export PLAYWRITER_TELEMETRY=0   # or DO_NOT_TRACK=1
   playwriter serve restart
   ```

6. **One clear "extension not connected" error** — `playwriter session new`, `playwriter -e` and `connectViaExtension()` print the same message, written so an agent can pass the install steps to the user. The text and the install URL are exported as `EXTENSION_NOT_CONNECTED_ERROR` and `PLAYWRITER_EXTENSION_URL`.

7. **Simpler extension welcome page** — leads with a short blurb and a "Copy agent prompt to install" button that copies a prompt telling your coding agent to install the Playwriter skill. Full setup docs moved into a collapsible section. The tutorial page is shorter.

8. **Fixed agent clicks blocked by the in-page toolbar** — `locator.click()`, `hover()`, `tap()` and `dragTo()` on elements under the toolbar no longer fail with `<div data-playwriter-toolbar> intercepts pointer events`. Toolbar buttons are no longer focusable, so agent `Tab`, `Enter` or `Space` presses can never trigger them. Needs the latest extension. Fixes #126.

9. **Fixed `PLAYWRITER_TOKEN` being ignored by auto-started relays** — the relay that the CLI and MCP start in the background now enforces the token on privileged requests, the same as `playwriter serve`. Fixes #119.

10. **Fixed enabling a tab while the extension reconnects** — the tab was attached twice, failed with `Another debugger is already attached`, and later commands such as `recorder start` failed with `No tab found`.

## 0.7.0

1. **Remote-control tunnels use path-based URLs** — the share id now travels as `wss://playwriter.dev/tunnel/{id}/extension` (upstream dials `wss://playwriter.dev/tunnel/{id}/upstream`), so it no longer leaks through DNS queries or TLS SNI. Subdomain URLs (`{id}-tunnel.playwriter.dev`) still work so older extensions keep connecting.

   ```sh
   playwriter session new --remote <id>   # unchanged, now dials the path-based tunnel
   ```

   The relay keys remote dials by the full WebSocket URL, so several shared ids on the path form stay distinct tunnels.

2. **Tab groups on remote-control sessions** — shared tabs join a `remote` group by default, and remote agents can set the group title and color when they connect or later with `session update`.

   ```sh
   playwriter session new --remote <id> --tab-group support
   playwriter session update 1 --tab-group review --tab-group-color cyan
   ```

3. **`connectViaExtension()` Node API** — open a Playwriter session, connect over CDP, and close it without posting `/cli/session/new` yourself.

   ```ts
   import { connectViaExtension } from 'playwriter'

   const connection = await connectViaExtension({
     tabGroup: 'email-check',
     tabGroupColor: 'grey',
   })
   const page = await connection.browser.contexts()[0].newPage()
   await page.goto('https://example.com')
   await connection.close()
   ```

   `tabGroupColor` is typed as Chrome's tab group colors. `close()` closes leftover pages, disconnects CDP, and deletes the session.

4. **vs agent-browser comparison page** — new docs page and refreshed comparison tables with Playwriter as the first column. Covers why one programmable `execute` tool in your real Chrome beats a fixed command-per-action CLI.

5. **Fewer extension connect/disconnect loops and startup hangs on Chrome 153.** A late `connect()` can no longer install its WebSocket over a newer attempt. `chrome.storage.local`, `chrome.identity.getProfileUserInfo`, and the high-entropy User-Agent lookup time out after 2s. Debugger detach during startup is bounded so one stuck target cannot stall the restart chain. Related to #40.

6. **Website** — “Get Chrome Extension” CTA, page-width heroes with an ASCII video background, sidebar Changelog link to GitHub releases, `/changelog` redirects, public nav to `/login`, and a `screenshot-2x.png` homepage image so Cloudflare no longer 307s `@` in the filename.

## 0.6.0

1. **Remote control — share one tab of your browser with a remote agent or person, no local install needed.**

   Click the light-blue **Remote control** cloud button in the Playwriter toolbar and confirm the disclosure. The extension opens a secret tunnel (128-bit random id) and copies a ready-to-paste agent prompt to your clipboard. A remote agent connects from any machine with just the share id:

   ```bash
   playwriter session new --remote abc123
   playwriter -s 1 -e "console.log(await page.title())"
   ```

   **The same share is also a live view.** Open `https://playwriter.dev/remote-control#<id>` in any browser to watch the tab streamed frame by frame, with a URL bar and a **Take control** button for clicking, scrolling, and typing. So you can share a tab with a person, not only an agent, and neither side needs an install.

   ```text
   Your Chrome tab ──► extension tunnel upstream ──► wss://{id}-tunnel.playwriter.dev/extension
                                                          │
                                        ┌─────────────────┴─────────────────┐
                                        ▼                                    ▼
                              agent relay (--remote)                 live viewer page
   ```

   Scope and safety:
   - Every host lives under **playwriter.dev**, and shares run on Playwriter's own Durable Objects, isolated from unrelated tunnel traffic.
   - The recipient gets broad CDP access and must be fully trusted. `context.newPage()` / `Target.createTarget` are rejected with a helpful error asking for another shared tab instead.
   - Whole-profile cookie APIs (`Network.getAllCookies`, `Storage.getCookies`, `Storage.setCookies`) and destructive clears are blocked; URL/domain-targeted cookie commands remain available.
   - Only a real click starts a share: the button lives in Chrome's isolated world and the prompt is copied by an offscreen document, so page scripts cannot start it or read the link.
   - Clicking the button again revokes the link instantly. The link survives service-worker restarts but dies when the browser closes, and a debugger detach or tab close also revokes it.
   - Screencast frames are relayed in memory only, never stored; credentials are redacted from logs. The stream drops stale frames past a 2 MiB buffer and asks Chrome for a 960px JPEG at quality 50 every third frame.
   - The tunnel handshake sends only the browser name and Playwriter version, never your email, Google account id, or install id.
   - While a tab is shared, **Remote ON** is a dropdown with **Copy remote URL**, **Copy agent prompt**, **Copy id**, and **Stop sharing**.

2. **Per-session tab groups** — tabs created by a session join a Chrome tab group named after the session's `--tab-group` (default `playwriter`), so multiple agents sharing one browser keep their tabs visually separate.

   ```bash
   # tabs created by this session join a group named "docs"
   playwriter session new --tab-group docs --tab-group-color blue

   # rename or recolor later (moves the session's existing tabs)
   playwriter session update 1 --tab-group research
   ```

   Colors: `grey, blue, red, yellow, green, pink, purple, cyan, orange`. Without a color, each custom group gets a deterministic color from its name; the default `playwriter` group stays green. `session list` shows the group in a new `GROUP` column. Dragging a tab between playwriter groups keeps the connection; moving a whole group to another window no longer disconnects its tabs. Popups and child tabs inherit the opener's group. Only extension sessions support tab groups; the flag warns and is ignored for headless, direct CDP, cloud, and remote-control sessions. Old extensions safely ignore the group name.

3. **`cloud` helper in CLI execution sessions** — list active cloud browsers and send the current page's cookies into one without printing or saving cookie values:

   ```js
   const browsers = await cloud.browsers.list()
   await cloud.sendCookies({ from: state.page, to: browsers[0] })
   ```

   Pass `from` to use another page or `urls` when a login spans more than one HTTP origin.

4. **Toolbar moved into Chrome's isolated extension world** — websites can no longer trigger **Record Skill** or **Remote control**. Previously the toolbar ran in the page's own JavaScript world and any script could post a forged `window.postMessage` to start a recording or open a tunnel. The toolbar now calls `chrome.runtime.sendMessage()` directly, privileged buttons require a real user gesture from the top frame, prompts and pinned-element commands are copied by an offscreen document, and the host uses `all:initial` and refuses clicks when a page hides, covers, or moves it. The toolbar looks exactly the same.

5. **Relay metadata and MCP logs now require the configured relay token** — browser metadata such as profile details, tab titles, and tab URLs is no longer returned without the token.

6. **Secrets redacted from action recordings** — URL credentials, credential-like query parameters, structured network fields, and all form fill values are redacted. Response bodies with unsafe bounds are omitted instead of loaded into memory.

7. **Screen recordings stream to disk** — recording chunks are written directly to a temporary file instead of retained in memory. Failed or disconnected captures remove partial output, capture cancels if the WebSocket send buffer grows too large, and recording stop waits for the final encoded chunk.

8. **Record Skill toolbar button reliability** — the button now shows **Starting…** while the recorder attaches, keeps a stable width, stays clickable during start (a click then stops the recording), shows an error toast on failed start, and no longer starts extra recordings on repeated clicks. The start cue is a short lock-on sweep that resolves to a clear tone.

9. **Quieter, faster CDP handling on chatty sites** — the extension no longer sends a debug log for every Network and page-lifecycle CDP event. On Vite HMR pages those arrive thousands of times per second and used to starve real commands, so `page.screenshot()` and `context.newPage()` timed out and CPU spiked. Events are still forwarded to Playwright. Related to #96.

10. **`session new` no longer kills a busy but healthy relay** — the `/version` probe (and `waitForRelayVersion`) now waits up to 10 seconds. A relay busy attaching many tabs used to miss the old 2 second probe, look dead, and get killed, wiping every in-memory session.

11. **Reconnect no longer wipes attached tabs** — inventory handshake failures now close with browser-safe codes `4005`/`4006` instead of `1011` (which Chrome rejects with `InvalidAccessError`), and a stale ungroup event after reconnect no longer detaches tabs already back in the Playwriter group.

12. **Snapshot correctness** — snapshot references and diff baselines are invalidated after main-frame navigation so old document locators cannot be reused on a new page, and role locators now resolve accessible names changed by CSS text transforms.

13. **Fail closed on stale CDP routing** — a CDP client requesting a stale target or session now gets an error instead of an unrelated attached tab.

14. **Serialized session operations** — commands from one session run in order, and reset/deletion wait for active work.

15. **Stable error codes when no extension is connected** — session creation now returns structured error codes when it cannot find a connected extension. Closes #121.

16. **`listScripts()` waits for parsed scripts** — the debugger waits for `Debugger.scriptParsed` after `Debugger.enable`, so `listScripts()` no longer returns an empty list on an already-loaded page.

17. **Ghost Browser support** — the Playwriter extension installed by Ghost Browser can connect to the local relay.

18. **Better CLI hints** — unknown commands print `Run "playwriter --help"` on stderr, and `session new` prints a reminder to run `playwriter skill`.

19. **Toolbar polish** — toasts match the toolbar's dark surface and appear where you look, the drop shadow is no longer clipped to a gray rectangle, trailing button spacing is fixed, and controls sit at a balanced size. Tooltips hide while a Remote control dialog or menu is open.

20. **Updated vulnerable dependencies** — runtime dependencies moved to patched releases and vulnerable HTML formatting dependencies were removed while preserving readable clean-HTML output.

## 0.5.0

1. **Skill Recorder** — record a workflow once in your real Chrome and let an agent turn it into a reusable skill. Click **Record Skill** on the in-page toolbar, or run:

   ```bash
   playwriter recorder start            # reuse the only session, or create one
   playwriter recorder start -s 1       # attach to an existing session
   # ... perform the workflow in the browser ...
   playwriter recorder stop             # stop the only active recording
   playwriter recorder events           # thin timeline of the latest recording
   playwriter recorder events 4 7       # full details of events 4 and 7
   playwriter recorder events -r 3      # events of recording 3
   playwriter recorder status           # active recordings + current page urls
   ```

   Every click, fill, press, select, and file pick is recorded with Playwright locator code plus structured fields (`text`, `key`, `options`, `files`, `button`, `modifiers`). Mutating xhr/fetch (POST/PUT/PATCH/DELETE) is captured with request and response bodies so the agent can reverse-engineer a site API into an in-page SDK. Analytics collector hosts are dropped. WebSockets are not recorded.

   Events live at `~/.playwriter/recordings/<id>.json`. A jpeg is saved for each visual change in `~/.playwriter/recordings/<id>/frames/<ms>.jpg`. Every event has an `ms` timestamp so you can pick the frame just before a click. Recording runs in the relay daemon, survives CLI exit, and auto-stops after 20 minutes. At most 10 recordings can be active; a new start stops the oldest one.

   `recorder start` prints instructions for writing a `SKILL.md` plus a named helper (`submit.js`, `sdk.js`). The agent skill now installs from https://playwriter.dev:

   ```bash
   npx -y skills add https://playwriter.dev
   ```

   The toolbar Record button creates a session when none exists and no longer fails when many sessions are open. Websites cannot start or stop recordings: CORS on those routes allows only the Playwriter extension origin.

2. **Live RTMP streaming** — stream a browser tab to X Live, Twitch, YouTube, or any RTMP endpoint via ffmpeg. Uses the same `chrome.tabCapture` pipeline as video recording, so the stream survives page navigation. ffmpeg runs inside the relay, so the stream keeps running after the CLI exits.

   ```bash
   playwriter stream start -s 1 --rtmp rtmp://va.pscp.tv:80/x/<stream-key>
   playwriter stream status -s 1
   playwriter stream stop -s 1
   ```

   Repeat `--rtmp` to fan out to several destinations with one encode. Defaults match X Live (1080p, 9000 kbps, 30 fps, 3s keyframes). For Twitch use `--video-bitrate 6000 --keyframe-interval 2`. Same API inside execute:

   ```js
   await stream.start({ rtmpUrls: ['rtmp://va.pscp.tv:80/x/KEY'] })
   await stream.status()
   await stream.stop()
   ```

   Stream keys are never logged. Status output only shows redacted destinations like `rtmp://host/…`.

3. **Native ESM imports in execute** — `import()` now works inside `-e` / MCP execute. Relative modules resolve from the session working directory and run with normal Node.js permissions:

   ```js
   const { inspectPage } = await import('./scripts/inspect-page.mjs')
   console.log(await inspectPage({ page }))
   ```

   Sandboxed `require()` and `importModule()` remain available for restricted access to allowlisted built-ins.

4. **Daemon tutorial on idle icon click** — clicking the extension icon while the local daemon is down now opens a short tutorial tab instead of sitting on a gray or orange badge. A second click focuses the existing tutorial tab.

5. **`PLAYWRITER_EXEC_TIMEOUT` env var** — set the default execution timeout (ms) for CLI `-e`/`-f` and the MCP `execute` tool. Explicit `--timeout` or the MCP `timeout` argument still wins:

   ```bash
   export PLAYWRITER_EXEC_TIMEOUT=30000
   playwriter -s 1 -e 'await page.goto("https://slow.example")'
   ```

6. **Hide Playwriter UI during screenshots** — toolbar, overlay, ghost cursor, scrollbars, and the blinking caret are hidden for `Page.captureScreenshot`, so captured frames stay clean.

7. **Show tracked page errors in execution output** — uncaught exceptions from pages assigned to the current session now appear automatically:

   ```text
   [PAGE ERROR] Uncaught TypeError: Cannot read properties of undefined
   ```

8. **Drop noisy CDP events** — high-frequency events such as `Network.dataReceived`, `*ExtraInfo`, and `webSocketFrame*` are no longer forwarded to Playwright clients. Relay and CDP logs also flush in 500ms batches, so heavy pages no longer flood the relay.

9. **Ghost cursor works on strict CSP pages** — the cursor is now an inline `<svg>` instead of a `data:` background image, so sites like Hacker News no longer block it.

10. **Fix long-running CLI executions** — `-e` / `-f` now follow the configured `--timeout` instead of failing at Node's fixed 300-second response-header timeout.

11. **Fix cross-OS session cwd** — a Windows CLI talking to a WSL relay no longer mangles `C:\Users\...` into a POSIX path. Windows paths are translated to `/mnt/c/...`.

12. **Fix remote relay auth** — MCP startup against token-protected remote relays, including Docker and devcontainer hosts, now sends the bearer token on the health check.

    ```bash
    playwriter --host host.docker.internal --token MY_SECRET_TOKEN
    ```

13. **Harden the execute sandbox** — `process.getBuiltinModule()` and `import()` no longer bypass the built-in allowlist.

14. **Fix stale snapshots after navigation** — `snapshot()` waits for the accessibility cache to update after a full-page or client-side navigation.

15. **Fix `Cannot find module 'ajv'` on `npx playwriter`** — `ajv` is now a direct dependency so npx can resolve it.

16. **Document extension-mode keyboard focus** — skill docs now say agents should click a field before filling it, because Chrome routes OS key events to the focused Chrome window.

Thanks @Ylandolsi for #103 and @tylergibbs1 for #101.

## 0.4.0

1. **Cloud browser sessions via Browser Use** — spin up stealth Chromium VMs in the cloud with `playwriter session new --browser cloud`. Cloud browsers support residential proxies (`--proxy us`, `--proxy de`), custom proxies (`--custom-proxy host:port`), and configurable timeouts (`--timeout 120`). Idle sessions auto-disconnect after 10 minutes.

   New CLI commands for cloud management:
   ```bash
   playwriter cloud login       # authenticate via device flow
   playwriter cloud status      # list active cloud VMs
   playwriter cloud subscribe   # open subscription page
   playwriter cloud live        # open live browser view
   ```

   Selecting a running cloud session (`cloud-1`, `cloud-2`) reattaches to the existing VM instead of creating a new one.

2. **Headless browser mode** — run without the extension or a visible browser:
   ```bash
   playwriter browser install                    # download Chrome for Testing
   playwriter session new --browser headless      # launch headless Chrome
   playwriter -s 1 -e "await page.goto('https://example.com')"
   ```

   Multiple sessions share the same Chrome process. Each session gets its own isolated context. Recording is not available in headless mode.

3. **API key authentication for cloud browsers** — skip the interactive device flow in CI and headless environments:
   ```bash
   export PLAYWRITER_API_KEY=pw_xxxxx
   playwriter session new --browser cloud
   ```

   Create and revoke keys at https://playwriter.dev/dashboard. Authentication priority: `PLAYWRITER_API_KEY` env var, then `PLAYWRITER_CLOUD_TOKEN` env var, then `~/.playwriter/auth.json`.

4. **Fixed relay routing across Chrome profiles** — the relay now identifies extension connections by per-profile install id before falling back to account identity, so two profiles signed into the same Google account no longer replace each other's relay connection. `context.newPage()` and `Target.createTarget` route to the intended browser profile.

5. **Fixed cloud billing race conditions** — concurrent `playwriter session new --browser cloud` requests now use durable per-org slot claims, preventing over-provisioning beyond the subscribed session quantity. Stripe Checkout also verifies Stripe directly before creating subscriptions, avoiding duplicates while webhook delivery is pending.

6. **Fixed `playwriter cloud login`** — the CLI now uses Better Auth's current device authorization endpoints (`/api/auth/device/code`, `/api/auth/device/token`) so cloud browsers appear after approving the login.

## 0.3.1

1. **Auto-page creation enabled by default** — MCP and CLI sessions now automatically create a blank Playwriter-enabled tab when no targets are available, so agents can start working immediately without manual tab setup. Set `PLAYWRITER_AUTO_ENABLE=false` to disable.

## 0.3.0

1. **New `sinceLastCall` option for `getLatestLogs()`** — inspect browser logs after every action without seeing duplicate messages:
   ```bash
   playwriter -s 1 -e 'console.log(await getLatestLogs({ page, sinceLastCall: true }))'
   ```
   The first call returns all buffered console logs and page errors for the page. Later calls return only new entries since the previous `sinceLastCall` read. Logs also persist across navigations, so hydration errors, redirect failures, and startup exceptions are not lost when the page changes.
2. **CDP logs now rotate automatically** — `~/.playwriter/cdp.jsonl` is capped at 10,000 entries by default to prevent unbounded disk growth. Set `PLAYWRITER_CDP_LOG_MAX_ENTRIES` to tune the cap. Rotation keeps the newest half of the log and writes through an atomic temp-file rename to avoid corrupting the JSONL file.
3. **More reliable `getLatestLogs({ page })` results** — page runtime errors and console messages emitted by related frame targets now appear in the returned log stream. This makes React and hydration failures visible through `pageerror` entries instead of requiring manual console listeners.
4. **CLI-created sessions auto-open pages more reliably** — `playwriter session new` can auto-create an initial extension tab even when the shared relay was originally started by MCP. This avoids `No Playwright pages are available` after all enabled tabs have closed.
5. **Remote status checks send bearer tokens** — `/extensions/status` and `/extension/status` requests now include the configured auth token, so remote relays using `--token` no longer reject status checks with 403 responses.
6. **Concurrent relay startup no longer crashes on port races** — simultaneous CLI and MCP commands now deduplicate startup work and treat a competing process winning port `19988` as a clean handoff instead of surfacing `EADDRINUSE`.
7. **Clearer multi-browser names in `playwriter session new`** — browser lists now use full user-agent client hints when available, so Chromium-family browsers such as Chrome Canary can show a more specific name.
8. **Skill docs prefer `getLatestLogs()` for page diagnostics** — the generated Playwriter skill now tells agents to call `getLatestLogs({ page })` instead of adding manual console listeners that miss errors emitted before listener setup.

## 0.2.0

1. **New `-f/--file` flag** — execute JavaScript from a file instead of inline `-e` strings:
   ```bash
   playwriter -s 1 -f script.js
   ```
   The file runs in the same sandbox as `-e` with all context variables (`state`, `page`, `context`, etc.) available. `-e` and `-f` are mutually exclusive.
2. **React component inspection for pinned elements** — agents can call `getReactComponentInfo({ locator })` to get the nearest React component name, parent hierarchy, sanitized props, and source file locations. Non-React elements return `null` instead of throwing.
3. **Performance profiling guide** — new generated `performance-profiling.md` resource covering TTFB, FCP, LCP, CLS measurement, heavy request detection, and interactivity blockers with concrete Playwriter + CDP snippets. Also links to `profano` for deeper `.cpuprofile` analysis.
4. **Shell tab completions** — `playwriter` now supports shell completions via goke. Run the completion setup for your shell to get tab completion on commands and flags.
5. **Security: token required on all requests regardless of source** — the previous loopback bypass on `/cli/*`, `/recording/*`, and `/mcp-log` let any request from `127.0.0.1` skip auth. Under tunnel setups (traforo/ngrok/cloudflared), every public request arrives from localhost, making the bypass equivalent to no auth. The middleware now requires the token on every request.
6. **`--token` works on every remote subcommand** — `session new`, `session list`, `session delete`, `session reset`, and `browser list` all forward `Authorization: Bearer …` to the relay's `/cli/*` endpoints. Previously only `playwriter -e` sent the token. Thanks to @ivanleomk for the original fix.
7. **`POST /mcp-log` is now token-protected** — previously open, so any reachable client could spam the relay log file.
8. **Fixed Next.js webpack layer prefixes in React source paths** — `/(app-pages-browser)/`, `/(ssr)/`, `/(rsc)/` and other webpack layer prefixes are now stripped from source file paths in React component info.
9. **Skill docs require absolute paths for saved artifacts** — `page.screenshot({ path })`, `page.pdf({ path })`, `download.saveAs(path)`, and `video.saveAs(path)` now documented to use absolute paths since Playwright resolves them outside the sandboxed `fs`.

## 0.1.0

1. **New in-page toolbar with pin mode** — every attached tab now gets a floating toolbar you can use to pin elements directly from the page. Pinning copies a natural-language prompt plus the exact `playwriter -e '…'` code needed to inspect that element later, so pasted prompts are immediately useful to an agent instead of just exposing a fragile DOM handle.
2. **Always-on ghost cursor with better motion** — the cursor overlay now appears on every Playwriter-attached tab, survives hard navigations, uses smoother move/press animation timing, and fades away after 5 seconds of idle time so manual browsing stays uncluttered. The next Playwright-driven mouse action brings it back instantly.
3. **`playwriter --help` and `playwriter serve --help` work on clean installs again** — browser-launch code is now lazy-loaded only when `playwriter browser start` actually runs, so generic CLI entrypoints no longer fail early on unrelated browser-install dependencies.
4. **Shared JavaScript dialogs no longer crash multi-client sessions** — when multiple `connectOverCDP()` clients auto-close the same `alert()`/`confirm()`/`prompt()`, duplicate best-effort closes are now ignored instead of surfacing an unhandled rejection that kills the process.

## 0.0.105

1. **Stabilize multi-browser extension connections**. The relay now keys fallback extension identities by a persisted per-install ID instead of collapsing every unsigned Chromium-family browser into `browser:Chromium`. This prevents Chrome/Vivaldi/Helium/Dia instances from replacing each other on the relay when `chrome.identity` returns no profile ID/email.
2. **Stop reconnect handoff loops after replacement**. A replaced extension worker now waits until no replacement connection exists before reclaiming the relay slot, instead of treating `activeTargets: 0` as free. This closes the race where a fresh replacement briefly reports zero targets, gets stolen back, and drops the user's active Playwright tab.
3. **Regression coverage for dual-browser relay stability**. Added an integration test that launches a second Chromium context against the same relay and verifies the original active page stays connected.

## 0.0.104

1. **Executor logs new pages instead of unreachable popups**. Previously, when a page opened another via `window.open` or `target="_blank"`, the executor emitted `[WARNING] Popup window detected ... cannot be controlled by playwriter` and told the agent to retry. Paired with the extension 0.0.80 change (popups are auto-relocated to tabs in the source tab's window), the warning is now `[WARNING] New page opened from current page (index N, initial url: ...)` pointing the agent at the new tab to interact with it.
2. **Minimum extension version check**. If the user has an outdated Playwriter extension (< 0.0.80) that doesn't support popup relocation, the CLI/MCP now emits a warning telling them to update the extension via `chrome://extensions`. The warning is also enqueued into the MCP agent's warning stream so the agent knows why popup behavior is broken.
3. **Skill docs updated**. Removed the section instructing agents to use `cmd+click` (`{ modifiers: ['Meta'] }`) to work around popup windows during OAuth flows — the extension now handles this automatically. Added a short note under "working with pages" explaining popup auto-relocation.

## 0.0.103

1. **Auto-returned Playwright handles are silently skipped** (#82). `await page.goto(url)` and similar single-expression code previously dumped the Playwright Response object, which is useless output — it's a programmatic handle, not display data. That same dump also leaked every process env var because `util.inspect` traversed `_connection._platform.env` at depth 4 (secrets, API keys, tokens). The CLI now skips return values that are Playwright handles (Response, Page, Browser, Request, Frame, BrowserContext, etc.) entirely. Return specific fields (`return response.url()`) or `console.log(response)` to see data.
2. **`@xmorse/playwright-core`** now has custom `util.inspect` handlers on `ChannelOwner` and channel proxies. `console.log(response)` renders a concise summary like `Response@response@abc123 { url: '...', status: 200 }` without leaking internals.

## 0.0.102

1. **`browser` exposed in sandbox** — user code can now call `browser.contexts()` to access pages from all open Chrome profiles when using `--direct` mode. The `browser` variable is available alongside `page`, `context`, etc. in all sandbox code.
2. **`browser start` deprecated and hidden from `--help`** — the command still works if called directly but no longer appears in the help output. Use `session new --direct` for headless automation flows instead.
3. **`PLAYWRITER_DIRECT` only accepts `'1'`** — removed `'auto'` and `'true'` aliases. The standard boolean env var pattern (`PLAYWRITER_DIRECT=1`) is the only accepted value for auto-discovery. Explicit `ws://` endpoints still work as before.

## 0.0.101

1. **Chrome 136+ direct CDP discovery** — `playwriter browser list` and `--direct` auto-discovery now detect Chrome instances where `/json/version` returns 404 (Chrome 136+ with `chrome://inspect` debugging). Previously these were silently ignored. Discovery uses HTTP-only probing and never triggers Chrome's approval dialog.
2. **`--direct` moved to `session new` only** — removed the `--direct` flag from the root command. For MCP, set `PLAYWRITER_DIRECT=1` env var instead.
3. **Unique WS paths per session** — direct CDP connections now use the session ID (CLI) or a UUID (MCP) as the WebSocket path segment, making connections traceable.

## 0.0.100

1. **`resizeImageForAgent` now defaults to PNG** — previously defaulted to JPEG, which caused `image/png` vs `image/jpeg` mismatch errors when MCP clients assumed PNG. All images emitted by playwriter are now consistently PNG unless explicitly overridden with `format: 'jpeg'`.

## 0.0.99

1. **Kitty Graphics Protocol support in CLI** — when `AGENT_GRAPHICS=kitty` is set, the CLI now emits screenshots and resized images as Kitty Graphics Protocol escape sequences to stdout. Agents with `kitty-graphics-agent` (or compatible parsers) automatically extract the PNG images and pass them to the LLM as media parts — no extra tool call or file reading needed.
2. **Screenshots now use PNG format** — `screenshotWithAccessibilityLabels()` now captures and returns PNG instead of JPEG. PNG is lossless and is the only format supported for extraction by the Kitty Graphics Protocol (`f=100`). The `resizeImage()` function now accepts a `format` option (`'jpeg' | 'png'`).
3. **`resizeImageForAgent`** — renamed from `resizeImage`. Resized images are now automatically collected and included in the response (emitted via Kitty Graphics in CLI, included as image parts in MCP). The old `resizeImage` name still works as a backward-compatible alias.

## 0.0.98

1. **Direct CDP connection mode** — new `--direct` flag on `session new` connects to Chrome's built-in debugging WebSocket without needing the Playwriter extension. Works with any Chromium-based browser (Chrome, Brave, Ghost Browser, Arc, Edge, etc.) that has debugging enabled via `chrome://inspect/#remote-debugging` or `--remote-debugging-port`. Auto-discovers instances via DevToolsActivePort files and port scanning (9222-9229). Recording is unavailable in this mode.
2. **`playwriter browser list` command** — lists all Chrome/Chromium instances with debugging enabled, showing port, browser name, and profile info.
3. **MCP direct mode** — set `PLAYWRITER_DIRECT=1` or `PLAYWRITER_DIRECT=ws://...` env var to start the MCP server in direct CDP mode without a relay server.
4. **Multi-browser table includes direct instances** — when multiple extensions are connected, `session new` now also discovers and shows direct CDP instances in the unified selection table.

## 0.0.97

1. **Remove low-value managed-browser unit tests** — dropped the temporary browser-config, browser-launch, and package-path unit tests that were mostly asserting implementation details instead of protecting meaningful product behavior.

## 0.0.96

1. **Document managed-browser recording permissions** — `playwriter browser start` now clearly reports that recording/tab-capture flags are enabled, and the skill docs now explain that `recording.start()` does not require a manual extension click when using the managed browser flow.

## 0.0.95

1. **Skip the welcome tab for bundled automation builds** — the Playwriter CLI now packages an extension build with `welcome.html` disabled on install, so fresh managed browser profiles do not waste a tab in headless and AVPS flows.

## 0.0.94

1. **Make `browser start` work from source checkouts** — runtime package path resolution now falls back to the local `playwriter/` package directory before using installed-package resolution, so `tsx playwriter/src/cli.ts browser start` works during development.
2. **Fall back to Playwright's managed Chromium** — browser autodiscovery now also considers the Chromium / Chrome for Testing binary installed by `@xmorse/playwright-core`, so the command succeeds even when no system-wide Chromium app is installed.

## 0.0.93

1. **Show searched browser paths on launch failures** — `playwriter browser start` now prints every Chrome for Testing / Chromium path it checked, making it much easier to debug autodiscovery issues on local machines and AVPS hosts.

## 0.0.92

1. **Add `playwriter browser start`** — the CLI can now launch a managed Chrome for Testing or Chromium instance with the bundled Playwriter extension preloaded, making fresh AVPS/VPS automation setups much easier.
2. **Bundle the extension into the npm package** — Playwriter now builds and ships an unpacked extension copy inside `dist/extension`, resolved at runtime from the installed package path so the CLI can side-load it without depending on a separate checkout.

## 0.0.91

1. **Stabilize external accessibility snapshot coverage** — Hacker News and shadcn snapshot regression tests now wait for stable page content before capturing the AX tree, avoiding flaky empty interactive snapshots from live pages.
2. **Refresh extension download event expectations** — relay-core coverage now matches the current extension-mode behavior where both `Browser.download*` and `Page.download*` events are observed during downloads.

## 0.0.90

1. **Show session cwd in `playwriter session list`** — the CLI session table now includes the working directory each session was created with, making it easier to tell similar sessions apart.
2. **Fix session cwd leakage across relay restarts** — relative `fs` paths in the sandbox now resolve from the cwd captured by `playwriter session new`, instead of whichever directory last launched the detached relay server.

## 0.0.89

1. **More reliable downloads in extension mode** — download behavior now stays compatible with both `Page.download*` and `Browser.download*` event paths, so Playwright flows like `page.waitForEvent('download')` work consistently when connected through the relay.
2. **Default action timeout is now 60 seconds** — reduced false click failures on slower, real-world pages where the interaction succeeds but post-action waiting previously exceeded short timeout budgets.
3. **Ghost cursor injection is more stable** — recording flows now use direct per-page cursor injection again, avoiding the unreliable init-script persistence path used in prior builds.

## 0.0.80

### Bug Fixes

- **Relaxed relay server version check timeout**: Increased `getRelayServerVersion` timeout from 500ms to 2000ms to prevent false "server not running" detections that kill a healthy relay server and disconnect the extension. This was causing intermittent `session new` failures when the relay was briefly busy (e.g. processing recording chunks).

## 0.0.80 (previous)

### Improvements

- **Descriptive click timeout errors**: When `locator.click()` times out due to actionability failures, the error now includes the reason (e.g. "Element is not visible", "Element is not stable", "<button> intercepts pointer events") instead of just "Timeout exceeded."
- **Faster action timeouts for agents**: Default Playwright action timeout reduced from 10s to 2s. Navigation timeout remains at 10s. Agents now get fast failure with descriptive errors instead of waiting 10 seconds for a generic timeout.

## 0.0.79

### Improvements

- **Faster ghost cursor motion defaults**: Reduced min/max movement durations and increased base movement speed so pointer travel feels snappier while preserving smooth easing.
- **Recording docs now emphasize interaction-driven navigation**: Updated skill guidance to prefer click/type/hover flows during recordings so ghost cursor motion is visible and human-like instead of bypassed by direct `goto` jumps.

## 0.0.78

### Features

- **Add `resizeImage` sandbox utility**: Standalone function to resize images, useful for shrinking screenshots before reading them back into context. Default LLM-optimal mode fits within 1568×1568px; also supports explicit width/height/maxDimension. Available in execute sandbox alongside other utilities.

## 0.0.77

### Improvements

- **Cap speed-up output to source fps in FFmpeg pipeline**: Speed-up filters now use explicit `fps=fps=<source>:round=down` and set output `-r` to the same probed frame rate, keeping accelerated sections bounded to the recording's native fps.

## 0.0.76

### Bug Fixes

- **Fix ultra-short/slow demo generation on variable-framerate recordings**: `probeVideo()` now prefers `avg_frame_rate` and clamps output FPS to sane bounds, avoiding accidental `fps=30000` filter chains.
- **Avoid speeding entire video when no execute timestamps exist**: `computeIdleSections()` now returns no idle sections when timestamps are empty, so `createDemoVideo()` preserves original speed instead of aggressively compressing full recordings.

## 0.0.75

### Improvements

- **Switch minimal cursor to triangular pointer icon**: Updated the `minimal` ghost cursor style to use a stylized triangular SVG pointer (with subtle drop shadow) instead of the circular indicator, while keeping `dot` and `screenstudio` styles available.

## 0.0.74

### Improvements

- **Switch default ghost cursor to a stylized minimal look**: Updated cursor rendering defaults to a cleaner minimal style while preserving `dot` and `screenstudio` options for explicit overrides.

## 0.0.73

### Improvements

- **Simplify recording integration in executor**: Moved ghost-cursor-aware recording wrappers out of `executor.ts` into `screen-recording.ts` via `createRecordingApi(...)`, reducing executor complexity while preserving existing `recording.*` and backward-compatible top-level recording helpers.

## 0.0.72

### Improvements

- **Reduce false "extension disconnected" on relay restarts**: `playwriter session new` now waits longer for extension reconnect and adds a short polling grace window before failing, preventing transient post-restart races from surfacing as hard disconnect errors.

## 0.0.71

### Features

- **Add `recording` and `ghostCursor` namespaces in execute context**: New `recording.start/stop/isRecording/cancel` and `ghostCursor.show/hide` APIs are now exposed for cleaner scripting while keeping `startRecording`, `stopRecording`, `isRecording`, and `cancelRecording` as backward-compatible aliases.
- **Manual cursor overlay controls**: Cursor overlay can now be shown/hidden explicitly outside recording flows for screenshot and demo generation.

## 0.0.70

### Features

- **Ghost cursor overlay during recording**: Playwriter now auto-enables a smooth in-page ghost cursor when `startRecording()` is called, driven by `page.onMouseAction` callbacks from the Playwright fork so both `page.mouse.*` and `locator.click()` actions are visualized.

### Tests

- **Add ghost-cursor integration coverage**: Extended `on-mouse-action.test.ts` to verify callback-driven cursor animation and teardown in real extension-connected runs.

## 0.0.69

### Bug Fixes

- **Scope CDP tab session IDs by extension runtime**: Switched root tab IDs to `pw-tab-<scope>-<n>` so concurrent extension connections do not reuse the same `pw-tab-1`, `pw-tab-2`, etc. The scope is generated once per extension runtime to avoid cross-profile collisions and ambiguous recording-route resolution.
- **Standardize recording routes on CDP `sessionId`**: Recording HTTP routes now treat `sessionId` as a CDP tab session ID (`pw-tab-*`) only, removing executor-target branching from the recording path.

## 0.0.68

### Tests

- **Use a more realistic complex page in aria label screenshot test**: Replaced `example.com` with `old.reddit.com` in the optimized label rendering integration test to keep stronger real-world DOM coverage while preserving faster runtime.

## 0.0.67

### Tests

- **Speed up aria label screenshot integration test**: Reduced the `should show aria ref labels on real pages and save screenshots` runtime by loading fewer external pages, removing `networkidle` waits, and parallelizing initial page loading.

## 0.0.66

### Internal

- **Simplify warning scope tracking**: Replaced warning-scope map + execution ID counter with a direct set of scope objects, keeping the same concurrent warning behavior with less executor state.

## 0.0.65

### Improvements

- **State-aware page-close warnings**: Executor now emits page-close warnings only when the closed page is referenced in session state (for example `state.page`), and warning text includes the exact state key(s) that must be reassigned.
- **Safer active page fallback messaging**: When the active page closes and a replacement tab is available, warning text now includes both fallback index/URL and the affected state key(s).

### Docs

- **Standardize examples on `state.page`**: Updated skill examples and guidance to consistently initialize and use `state.page` at task start, reducing cross-agent tab confusion.

## 0.0.64

### Improvements

- **Warn when active page closes**: Executor now listens for page close events and emits explicit `[WARNING]` messages when the current page is closed, including the closed URL and automatic fallback behavior.
- **Automatic page fallback after close**: When possible, executor switches `page` to another open tab and reports which page index/URL it selected so agents understand context changes immediately.
- **Concurrency-safe warning delivery**: Warning buffering now tracks warning scopes per execute call so concurrent executions do not lose page-close or popup warnings.

### Tests

- **Add active-page-close integration test**: New extension connection test verifies warning emission and successful continuation on a replacement page after closing the active page.

## 0.0.63

### Security

- **Harden privileged HTTP routes against cross-origin attacks**: Added route-level middleware on `/cli/*` and `/recording/*` that blocks cross-origin browser requests via `Sec-Fetch-Site` header validation, rejects POST requests without `Content-Type: application/json` (prevents the CORS preflight bypass via `text/plain`), and enforces token authentication when token mode is enabled. Previously, CORS alone was relied upon, but CORS only blocks reading responses — it does not prevent "simple" POST requests from executing side effects like `/cli/execute`.
- **Token enforcement on HTTP routes**: When `--token` is set (remote access mode), `/cli/*` and `/recording/*` routes now require `Authorization: Bearer <token>` or `?token=<token>`, matching the behavior already documented in remote-access.md.
- **Security regression tests**: Added tests covering Sec-Fetch-Site blocking, Content-Type enforcement, token validation on privileged routes, and pass-through for legitimate Node.js clients.

## 0.0.62

### Features

- **Remote access support**: `PLAYWRITER_HOST` now accepts full URLs (e.g., `https://x-tunnel.traforo.dev`) in addition to plain hostnames, enabling secure remote browser access through tunnels like traforo
- **WebSocket over HTTPS**: Automatically uses `wss://` protocol when connecting to HTTPS relay hosts
- **Remote access documentation**: Added comprehensive guide covering architecture, setup, use cases, and security model for remote Playwriter access

### Internal

- **Centralized host parsing**: New `parseRelayHost()` utility handles URL/hostname detection and returns correct HTTP/WebSocket base URLs

## 0.0.61

### Improvements

- **Simplified Unix port killing**: Replaced shell pipeline approach (lsof/grep/awk/xargs) with direct `lsof -t` for PID discovery and `process.kill()` for termination. This eliminates spawn overhead and makes the code more maintainable while improving reliability.

## 0.0.60

### Bug Fixes

- **Fix relay startup EADDRINUSE timeouts**: If the relay port is already bound but `/version` is not responding, Playwriter now detects the listening PID(s), stops the existing process, and only then starts the relay (the 5s startup timeout now measures post-spawn readiness, not port cleanup time).
- **Harden port-kill implementation**: Replaced Playwriter's port killer with an implementation that mirrors `kill-port-process` (lsof/grep/awk/xargs on unix; taskkill on Windows) and includes the `xargs.stdout` pipe fix from upstream PR #199.

### Tests

- **Add kill-port subprocess test**: New test starts a real HTTP server subprocess on an ephemeral port, measures kill latency, and asserts the port is released.

## 0.0.59

### Bug Fixes

- **Fix "Cannot find module 'graceful-fs'" error**: Updated `@xmorse/playwright-core` to 1.59.3 which adds missing runtime dependencies (`graceful-fs`, `retry`, `signal-exit`) for clean `npx playwriter` installs (GitHub #45)

## 0.0.58

### Bug Fixes

- **Fix `bunx playwriter@latest` relay restarts**: Replaced `kill-port-process` with a vendored cross-platform port killer to avoid runtime crashes during version-mismatch restart flows.
- **Harden relay port cleanup behavior**: Unified relay/test/serve port termination through local `killPortProcess({ port })` helper with Windows/macOS/Linux support.

### Internal

- **Removed `kill-port-process` dependency**: Dropped external dependency and updated lockfile to reduce transitive process-management packages.

## 0.0.57

### Features

- **Ghost Browser Support**: Added integration with Ghost Browser APIs (multi-identity, proxies)
- **Multi-browser Support**: Added support for connecting to multiple browser instances/extensions
- **Screen Recording**: Added concurrent screen recording support in MP4 format (requires extension update)
- **Iframe Handling**: Improved iframe targeting using `Frame` objects and `Runtime.enable` routing
- **Accessibility Snapshots**: Added support for inline locators and better filtering
- **CDP JSONL Logging**: Added structured CDP logging to `~/.playwriter/cdp.jsonl`

### Bug Fixes

- **Fix hung navigations on YouTube and similar sites**: Resume filtered targets (like service workers) to avoid blocking navigations
- **Fix tab group infinite loop**: Prevent infinite loop when dragging tabs
- **Fix log dir permissions on shared machines**: Move default log directory from `/tmp/playwriter` to `~/.playwriter` so each OS user gets their own directory. Fixes startup crash when `/tmp/playwriter` is owned by another user (#44).

## 0.0.56

### Bug Fixes

- **Fix hung navigations on YouTube and similar sites**: Resume filtered targets (like service workers) to avoid blocking navigations. CDP `Target.setAutoAttach` with `waitForDebuggerOnStart: true` requires calling `Runtime.runIfWaitingForDebugger` even on targets we filter out, otherwise they hang forever.
- **Fix auto-enable page selection when no pages**: Properly handles the case when there are no existing pages during auto-enable

### Features

- **CDP JSONL logging**: Added structured CDP logging to a JSONL file (`/tmp/playwriter/cdp.jsonl`) for debugging. Log all CDP messages with direction, timestamp, and source info. Use `jq` to analyze.
- **Sync tab state for automated tabs**: Tab state is now properly synced for programmatically created tabs

### Improvements

- **Better logging output**: Use `util.inspect` for cleaner log output with proper object formatting
- **Set default timeout**: Added sensible default timeouts for operations

## 0.0.55

### Features

- **`playwriter skill` CLI command**: New command that prints full MCP instructions to stdout, useful for agents that need up-to-date documentation without relying on MCP resources

### Internal

- **Moved SKILL.md to src/**: Source of truth for agent instructions now lives in `src/skill.md`
- **Removed docker.package.json**: Cleaned up unused Docker configuration

## 0.0.54

### Features

- **Faster aria snapshot ref lookup**: Refs are now extracted directly from the snapshot string and fetched in parallel (20 concurrent requests), significantly reducing time to generate accessibility snapshots with labels
- **`refFilter` parameter for `getAriaSnapshot`**: New optional filter to include only specific refs by role/name, reducing unnecessary ref lookups
- **Increased default execution timeout**: Execution timeout increased from 5s to 10s for better handling of slow operations

### Bug Fixes

- **Pass cwd to executor in MCP**: File operations in executed code now use the correct working directory

## 0.0.53

### Bug Fixes

- **Fix CLI relay server startup from source**: Detect source vs compiled via `__filename.endsWith('.ts')` instead of env var, fixing `tsx` and `vite-node` execution
- **Wait for extension to reconnect**: CLI now waits up to 10 seconds for extension to reconnect after server (re)start before executing commands

### Improvements

- **Colored CLI output**: Setup messages now use colors (dim for progress, green for success, yellow for warnings)

## 0.0.52

### Features

- **First extension keeps connection**: When multiple Playwriter extensions are installed (e.g., dev and prod), the first one with active tabs now keeps the connection instead of being replaced by newer connections. Idle extensions (no tabs) can still be replaced.
- **Smarter extension slot detection**: `/extension/status` endpoint now returns `activeTargets` count, allowing extensions to know when the slot becomes available (no active tabs).
- **Accessibility snapshot format options**: `accessibilitySnapshot` now supports `format` option (`'yaml'` or `'markdown'`) with deduplication of interactive refs
- **Session management CLI commands**: New CLI commands for managing relay sessions (`playwriter sessions list`, `playwriter sessions kill`)
- **Eval CLI flag**: New `-e/--eval` CLI flag for quick code execution from command line
- **Auto-enable environment variable**: CLI now passes `PLAYWRITER_AUTO_ENABLE` when starting relay server

### Bug Fixes

- **Relay server auto-recovery**: Restored auto-recovery on every execute call
- **Preserve tabs during relay reconnects**: Tabs now persist correctly when relay reconnects
- **Show log file path on connection refused error**: Better debugging experience with log file location in errors
- **Improved error messages for extension connection states**: Clearer error messages when extension isn't connected

### Security

- **Block browser access to CLI endpoints**: Prevents browsers from accessing CLI-specific endpoints

### Internal

- **SKILL.md as source of truth**: Refactored to generate `prompt.md` from `SKILL.md`
- **Aria snapshot module**: New `aria-snapshot.ts` with dedicated accessibility snapshot functions

## 0.0.50

### Bug Fixes

- **Sharp fallback with viewport clipping**: When sharp is unavailable (optional dependency), screenshots now clip to max 1568px instead of relying on Claude's auto-resize
- **Error logging for sharp failures**: Added logging when sharp import or resize fails, making it easier to debug screenshot optimization issues

## 0.0.49

### Features

- **CORS support for relay server**: Added CORS middleware to allow extension's fetch/XHR requests during development. Only allows requests from our specific extension IDs for security.

### Bug Fixes

- **Clearer error messages**: Improved error messages when another Playwriter extension connects, making it easier to diagnose connection issues

## 0.0.48

### Bug Fixes

- **Fix SSE streaming (issue #22)**: CDP's Network domain buffers response bodies by default, which breaks SSE/streaming - data arrives at Chrome but `ReadableStream` never receives it. Now `Network.enable` defaults to `maxTotalBufferSize: 0` to disable buffering.

### Features

- **Auto-switch to another page when default page is closed**: When the current page is closed, MCP automatically switches to another available page instead of erroring
- **Optimized screenshot token usage**: Screenshots are now resized with sharp to reduce Claude token consumption
- **Reading response bodies**: Agents can re-enable Network buffering via `Network.disable` + `Network.enable` with explicit buffer sizes when they need `response.body()`

### Changes

- **Dependencies cleanup**: Removed unused deps, updated to zod v4, replaced chalk with picocolors

## 0.0.47

### Bug Fixes

- **Improved connection reliability**: Use `127.0.0.1` instead of `localhost` to avoid DNS/IPv6 resolution issues, add 15s global timeout wrapper around `connect()` to prevent hanging forever
- **Use domcontentloaded everywhere**: Changed `getCurrentPage()` and prompt guidance to use `domcontentloaded` instead of `load` for faster, more reliable page detection
- **Allow attaching to own extension pages**: Extension pages can now be debugged while still blocking other extensions

### Changes

- **Centralized target filtering**: Consolidated extension ID arrays and target filtering logic for cleaner code
- **Optional wsUrl in getCDPSessionForPage**: `wsUrl` parameter now defaults to `getCdpUrl()` if not provided

## 0.0.46

### Bug Fixes

- **Limit screenshot dimensions to 2000px**: Screenshots are now clipped to max 2000x2000 pixels to avoid Claude API rejection for many-image requests (Claude enforces 2000px limit when >20 images in a request)

## 0.0.45

### Bug Fixes

- **Filter non-page targets from Playwright (issue #14)**: Service workers, web workers, and other non-page targets are now filtered out at the server level. This prevents Playwright from trying to initialize these targets, which would cause timeouts waiting for `executionContextCreated` events and errors on `Target.detachFromTarget`.

## 0.0.44

### Features

- **Search context lines**: `accessibilitySnapshot`, `getCleanHTML`, and `getLatestLogs` now include 5 lines of context above and below each search match
  - Non-contiguous sections are separated by `---`
  - Provides better context for understanding search results

- **CDP discovery endpoints**: Added standard Chrome DevTools Protocol HTTP discovery endpoints
  - `/json/version` - Returns browser info and `webSocketDebuggerUrl`
  - `/json/list` - Returns list of debuggable targets
  - `/json` - Alias for `/json/list`
  - Supports both GET and PUT methods (Chrome 66+ compatibility)
  - Handles trailing slash variants (Playwright compatibility)
  - Allows `chromium.connectOverCDP('http://127.0.0.1:19988')` without needing to call `getCdpUrl` first

## 0.0.43

### Features

- **`getCleanHTML` utility**: New function to get cleaned HTML from a locator or page
  - Removes script, style, svg, head tags
  - Keeps only essential attributes (aria-_, data-_, href, role, title, alt, etc.)
  - Supports `search` option to filter results (returns first 10 matching lines)
  - Supports `showDiffSinceLastCall` to see changes since last snapshot
  - Supports `includeStyles` to optionally keep style/class attributes

### Changes

- **Simplified `accessibilitySnapshot` search**: Removed `contextLines` parameter, search now returns just matching lines instead of context around matches. Use `.split('\n').slice()` for pagination instead.

## 0.0.42

### Bug Fixes

- **Fix "no low surrogate in string" API error**: Sanitize accessibility snapshot text using `toWellFormed()` to remove unpaired Unicode surrogates that break JSON encoding for Claude API (requires Node.js 20+ for sanitization, gracefully degrades on older versions)

## 0.0.41

### Features

- **Arrow connectors in screenshot labels**: Visual labels now show arrow lines from label to element center, making it clearer which element each label references

### Patch Changes

- **Bigger label font**: Increased label font size from 11px to 12px for better readability
- **Fixed screenshot dimensions**: Screenshots now use actual viewport size (`innerWidth`/`innerHeight`) with `scale: 'css'` to match visual appearance

## 0.0.40

### Features

- **`screenshotWithAccessibilityLabels`**: New utility function that takes a screenshot with Vimium-style visual labels overlaid on interactive elements
  - Labels show aria-ref IDs that can be used with `page.locator('aria-ref=e5')`
  - Image and accessibility snapshot are automatically included in the response
  - Can be called multiple times to capture multiple screenshots
  - Labels are color-coded by element type
- **Media elements in aria labels**: Added `img`, `video`, `audio` to INTERACTIVE_ROLES
  - Light blue color scheme for media element labels
  - Agents can now reference images by aria-ref for visual tasks

### Patch Changes

- **Extension fix**: Query playwriter tab group by title instead of caching ID, fixing stale group issues after debugger detach/reattach

## 0.0.39

### Patch Changes

- **Fix icon not updating on WS disconnect**: `maintainLoop` now ensures tabs transition to 'connecting' state when WebSocket is not connected, fixing edge cases where `handleClose` wasn't called
- **Increased aria-labels auto-hide timeout**: Labels now auto-hide after 30 seconds instead of 5 seconds

## 0.0.38

### Patch Changes

- Internal connection handling improvements

## 0.0.36

### Features

- **Visual Aria Ref Labels**: New `showAriaRefLabels()` and `hideAriaRefLabels()` functions overlay Vimium-style labels on interactive elements
  - Labels show aria-ref IDs (e.g., "e1", "e5") that can be used with `page.locator('aria-ref=e5')`
  - Color-coded by element type: yellow=links, orange=buttons, coral=inputs, pink=checkboxes, peach=sliders, salmon=menus, amber=tabs
  - Only shows truly interactive roles (button, link, textbox, combobox, checkbox, etc.)
  - Skips elements covered by opaque overlays using `elementsFromPoint()`
  - Greedy overlap prevention skips labels that would overlap with already-placed ones
  - Auto-hides after 30 seconds to prevent stale labels (timer cancelled if called again)
  - Available in MCP execute context

### Usage

```js
const { snapshot, labelCount } = await showAriaRefLabels({ page })
await page.screenshot({ path: '/tmp/labeled-page.png' })
await page.locator('aria-ref=e5').click()
// Labels auto-hide after 30 seconds, or call hideAriaRefLabels({ page }) manually
```

## 0.0.35

### Patch Changes

- **Persistent WS connection**: Extension now connects to relay server at startup and maintains connection indefinitely, retrying every 5 seconds silently in background
- **Silent background retry**: Connecting badge only shows when user explicitly clicks to attach a tab, not during background reconnection attempts
- **Fixed tab group race condition**: All tab group operations now queue through `tabGroupQueue` to prevent race conditions between `syncTabGroup`, `disconnectEverything`, and `onTabUpdated`
- **Simplified connection states**: Renamed `'disconnected'` to `'idle'`, removed global `'connecting'` state (only individual tabs show connecting state)
- **Auto-create initial tab**: When `PLAYWRITER_AUTO_ENABLE` env var is set, automatically creates an about:blank tab when Playwright connects and no tabs exist

## 0.0.34

### Patch Changes

- **Skip server restart for newer versions**: MCP no longer kills and restarts the relay server when the server version is higher than the MCP version. This prevents older MCPs from disrupting newer server instances.
- **Ping/pong keep-alive**: Added WebSocket ping/pong mechanism to prevent Chrome extension service worker from terminating due to inactivity.

## 0.0.33

### Patch Changes

- **Fixed prompt.md not found error**: Read `prompt.md` from `src/` instead of `dist/`, fixing `ENOENT: no such file or directory` error when running the MCP

## 0.0.32

### Patch Changes

- **Build-time resource generation**: API docs (debugger-api, editor-api, styles-api) are now generated at build time via `build-resources.ts`
- **Hosted resources on playwriter.dev**: Resources now use `https://playwriter.dev/resources/*.md` URLs instead of `playwriter://` custom URIs
- **Simplified mcp.ts**: Resource handlers now read pre-built markdown files from `dist/` instead of constructing content at runtime

## 0.0.31

### Patch Changes

- **Added `styles-api` resource**: New MCP resource (`playwriter://styles-api`) with types and examples for `getStylesForLocator` CSS inspection API
- **Reduced prompt context**: Simplified prompt.md to reference resources (`playwriter://debugger-api`, `playwriter://editor-api`, `playwriter://styles-api`) instead of inline documentation

## 0.0.30

### Patch Changes

- **Wait for main frame execution context**: `Runtime.enable` now waits for the main frame's default execution context (`auxData.isDefault === true`) instead of any context. This prevents "Frame has been detached" errors when pages weren't fully ready.
- **Fix race condition when toggling extension**: When re-enabling the extension on a tab, ignore group removal events while the tab is still in 'connecting' state. Previously, `syncTabGroup` would ungroup 'connecting' tabs which triggered a disconnect during connection.

## 0.0.29

### Patch Changes

- **Fixed Editor/Debugger script listing after page load**: `listScripts()` and `list()` now work correctly even when called after page has loaded
  - `enable()` now disables first then re-enables to force CDP to emit `scriptParsed` and `styleSheetAdded` events
  - Added 100ms debounced wait for events to arrive before returning
  - `listScripts()` and `list()` are now async and auto-call `enable()`
- **Bun/bunx compatibility**: Removed known issue about bunx - the MCP now works with both `npx` and `bunx`

## 0.0.28

### Patch Changes

- **Added `getReactSource` utility**: Extract React component source location (file, line, column) from DOM elements
  - Uses bippy library for React fiber introspection
  - Returns `{ fileName, lineNumber, columnNumber, componentName }` or `null`
  - Only works on local dev servers (Vite, Next.js, CRA) with JSX transform in development mode
- **CSP bypass for script injection**: Changed `getLocatorStringForElement` and `getReactSource` to use CDP `Runtime.evaluate` instead of `addScriptTag`
  - Scripts now work on pages with strict Content Security Policy
- **Switched to Bun.build**: Replaced esbuild and esm.sh downloads with Bun.build for bundling selector-generator and bippy
  - New `build-selector-generator.ts` and `build-bippy.ts` scripts

## 0.0.27

### Patch Changes

- **Fixed gray icon on about:blank pages**: `about:blank` pages now show the black (clickable) icon instead of gray (restricted). Chrome returns `undefined` for `tab.url` on blank pages, which was incorrectly treated as restricted.
- **Auto-recovery after extension replacement**: When another extension instance takes over the connection, the replaced extension now polls `/extension/status` every 3 seconds. When the slot becomes free, it clears the error state so the user can click to reconnect.

## 0.0.26

### Patch Changes

- **Fixed CDP commands sent too soon after attach**: Added 400ms delay after debugger attach before sending CDP commands to prevent race conditions
- **Deferred page emulation setup**: Disabled early `setDeviceScaleFactorForMacOS` and `preserveSystemColorScheme` calls that could fail on newly attached pages
- **Fixed main tab cleanup on detach**: `Target.detachedFromTarget` now properly removes main tabs from state, not just child sessions

## 0.0.25

### Patch Changes

- **Wait for extension after server start**: When MCP starts the relay server, wait 3 seconds for the extension to connect before proceeding

## 0.0.24

### Patch Changes

- **Auto-restart relay server on version mismatch**: Server now exposes `/version` endpoint, MCP checks and restarts server if versions differ after package update
- **Simplified logging**: Single `relay-server.log` file instead of timestamped files with symlinks
- **Cross-platform process killing**: Use `kill-port-process` package for Windows/Mac/Linux compatibility
- **IPv4 compatibility**: Use `127.0.0.1` instead of `localhost` to avoid IPv6 resolution issues
- **Reset tabs on disconnect**: Clear connected tabs state when extension disconnects

## 0.0.23

### Patch Changes

- **Windows compatibility**: Use `os.tmpdir()` for log files instead of XDG paths, ensuring cross-platform support
- **Removed `xdg-basedir` dependency**: Simplified path handling by using Node's built-in `os.tmpdir()`

## 0.0.22

### Patch Changes

- **Green icons for connected tabs**: Extension now uses distinct green icons when tabs are connected
- **Cleaner timeout handling**: Code execution timeouts no longer suggest using reset tool

## 0.0.21

### Patch Changes

- **Improved debug message clarity**: Changed log file path hint to specify "internal playwriter errors" for better guidance

## 0.0.20

### Patch Changes

- **Timestamped log files**: Log files now include timestamps in filename (`relay-server-{timestamp}.log`) instead of overwriting a single file
- **Automatic log cleanup**: Keeps only the 10 most recent log files, deleting older ones automatically
- **Async log writes**: Logger now uses a queue for async file writes instead of blocking sync writes

## 0.0.19

### Patch Changes

- **Added `getCDPSession` utility**: New function to send raw CDP commands through the relay
  - Works with `getCDPSession({ page })` in MCP execute context
  - Returns `{ send, on, off, detach }` interface for CDP commands and events
  - Uses page index matching with URL verification for reliable target identification
- **Converted CDP tests to use relay**: All CDP Session tests now go through the relay instead of direct playwright CDP
  - Debugger, Profiler, and layout metrics tests all use `getCDPSessionForPage`
- **Added warning about `newCDPSession`**: Documented in prompt.md that `page.context().newCDPSession()` does not work through the relay

## 0.0.18

### Patch Changes

- **Marked project as production ready**: Removed "Still in development" notice from README

## 0.0.17

### Patch Changes

- **Improved error debugging**: Log file path now included in error messages and tool description. Log file writes to OS temp directory by default (`PLAYWRITER_LOG_PATH` env var to override)
- **Added CDP Session tests**: New test suite for CDP commands through the relay
  - Debugger test: pauses on `debugger` statement, captures stack trace, local variables, and evaluates expressions
  - Profiler test: profiles JavaScript execution with inline snapshot of function names
  - Layout metrics test: captures viewport dimensions via CDP
- **Refactored test setup**: Extracted `setupTestContext()` and `cleanupTestContext()` to deduplicate beforeAll/afterAll code
- **Improved `getExtensionServiceWorker`**: Now waits for extension global functions to be ready before returning
- **Better TypeScript types**: Uses `Protocol.Debugger.PausedEvent`, `Protocol.Profiler.Profile`, `Protocol.Performance.Metric` instead of `any`

## 0.0.16

### Patch Changes

- **Fixed Stagehand timeout**: Send `Target.attachedToTarget` event after `Target.attachToTarget` returns
  - Stagehand creates sessions from `attachToTarget` response, then expects `attachedToTarget` event to create Page
  - Previously events were only sent from `setAutoAttach` which arrived before sessions were created

## 0.0.15

### Patch Changes

- **Fixed logger safety**: Added optional chaining to logger calls in CDP relay to prevent errors when logger methods are undefined

## 0.0.14

### Patch Changes

- **Added Stagehand support**: CDP relay now works with Stagehand's `cdpUrl` connection option
  - Added `Target.setDiscoverTargets` handler that sends `Target.targetCreated` events for connected targets
  - Added `Target.attachToTarget` handler that returns existing sessionId for already-attached targets
  - Added Stagehand integration test verifying connection and page access
- **Viewport initialization**: Extension now sets initial viewport via `Emulation.setDeviceMetricsOverride` when attaching to tabs
  - Gets layout metrics via `Page.getLayoutMetrics`
  - Sends `Page.frameResized` event after setting viewport

## 0.0.13

### Patch Changes

- **Fixed home directory expansion on Windows**: Use `os.homedir()` instead of `process.env.HOME` for `~` path expansion in browser-config.ts, which doesn't exist on Windows.

## 0.0.12

### Patch Changes

- **Fixed Windows path resolution**: Use `fileURLToPath` for prompt.md path resolution, fixing issues on Windows where `import.meta.url` paths weren't being handled correctly.

## 0.0.11

### Patch Changes

- **Fixed `page.url()` returning empty after extension runs for a while**: The `Target.targetInfoChanged` handler was incorrectly updating the parent page's cached `targetInfo` with child target info (service workers, iframes). Now correctly looks up targets by `targetId` instead of `sessionId`.

## 0.0.10

### Patch Changes

- **Browser console log capture**: Added `getLatestLogs` function to capture and retrieve browser console logs
  - Automatically captures up to 5000 logs per page
  - Logs cleared on page reload/navigation
  - Logs deleted when page is closed
  - Supports filtering by page, search string/regex, and count limit
- **Fixed test contamination**: Added `clearAllLogs` function to prevent log persistence across tests
- **Improved console listener setup**: Made listeners synchronous using page `_guid` for immediate log capture
- **Critical reconnection test**: Added test verifying extension reconnection after `disconnectEverything()`
  - Tests full disconnect/reconnect cycle
  - Verifies MCP client can reconnect with `resetPlaywright()`
  - Ensures pages are visible after reconnection
- **Persistent console listeners**: Console logs now persist across browser reconnections (not cleared in `resetConnection`)

## 0.0.9

### Patch Changes

- Added `tabs` permission to extension manifest to fix `chrome.tabs` access issues
- Implemented `toggleExtensionForActiveTab` global helper in extension background script
- Automated extension loading and toggling in MCP tests using `chromium.launchPersistentContext`
- Added comprehensive tests for extension lifecycle:
  - Toggling extension on new and existing pages
  - Verifying direct CDP connection to relay
  - Handling Playwright connection before extension attachment
- Fixed `getCdpUrl` utility usage in tests
- Updated tests to use unique URLs for better debugging

## 0.0.8

### Patch Changes

- Added `getLocatorStringForElement` utility to `execute` tool context
- Helper generates Playwright locator strings for element handles
- Fixed bug where timeout was not correctly passed to `waitForEvent` in `getCurrentPage`

## 0.0.7

### Patch Changes

- Increased default timeout for execute tool from 3000ms to 5000ms

## 0.0.6

### Patch Changes

- Added `resetPlaywright` functionality to reset Playwright connection
- Added `getCdpUrl` utility function for CDP endpoint access
- Support for multiple tabs in CDP relay
- Support for multiple Playwright clients
- Enhanced prompt documentation with better examples
- Improved CDP relay error handling and logging
- Added `utils.ts` with helper functions

## 0.0.5

### Patch Changes

- Added `activateTab(page)` utility function to bring browser tabs to front and focus them
- Added `Playwriter.activateTab` CDP command support in relay server
- Added `activateTab` message type to extension protocol
- Extension now handles tab activation via `chrome.tabs.update` and `chrome.windows.update`

## 0.0.4

### Patch Changes

- Added `context` field to `State` type
- Renamed `ToolState` interface to `State`
- Limit execute tool output to 1000 characters with truncation message

## 0.0.3

### Patch Changes

- Replace CommonJS `require` with ESM `import` for user-agents module

## 2025-07-24 22:15

- Changed Chrome process stdio from 'ignore' to 'inherit' to print Chrome logs
- Helps with debugging CDP connection issues

## 2025-07-24 22:00

- Simplified email validation by checking profiles directly in MCP connect tool
- Connect tool validates email against available profiles before starting Chrome
- Returns helpful message with available profiles when email doesn't match
- startPlaywriter now simply throws an error for invalid emails

## 2025-07-24 21:45

- Added test infrastructure with vitest for MCP server testing
- Created mcp-client.ts with MCP client setup using vite-node
- Added comprehensive tests for Chrome CDP connection and console log capture
- Fixed callTool signatures to match MCP SDK API
- Added proper TypeScript types for CallToolResult

## 2025-07-24 21:30

- Moved profile listing functionality into connect tool when emailProfile is not provided
- Updated parameter description with agent-appropriate phrasing ("ask your user/owner")
- Removed separate get_profiles tool for cleaner API
- Connect tool now handles both profile listing and connection in one place

## 2025-07-24 21:15

- Modified startPlaywriter to accept optional emailProfile parameter
- Removed prompts dependency and interactive profile selection
- Connect tool now accepts emailProfile parameter or returns available profiles
- Added security guidance for profile selection in MCP response
- Suggests storing selected email in AGENTS.md or CLAUDE.md to avoid repeated selection

## 2025-07-24 21:00

- Integrated Chrome launch via startPlaywriter from playwriter.ts
- Connect tool now starts Chrome with CDP port and connects via playwright.chromium.connectOverCDP
- Added proper cleanup handlers for browser and Chrome process on server shutdown
- Removed placeholder getActivePage function in favor of direct browser connection

## 2025-07-24 20:50

- Moved console object definition outside of the Function constructor template string
- Improved code readability and maintainability

## 2025-07-24 20:45

- Refactored console capture to use a custom console object instead of overriding global console
- Cleaner implementation that avoids modifying global state

## 2025-07-24 20:40

- Enhanced execute tool to capture console.log, console.info, console.warn, console.error, and console.debug output
- Console methods are temporarily overridden during code execution to collect logs
- Output now includes both console logs and return values in a formatted response

## 2025-07-24 20:35

- Added execute tool to run arbitrary JavaScript code with page and context in scope
- The tool uses the Playwright automation guide from prompt.md as its description

## 2025-07-24 20:30

- Fixed MCP server tool registration API usage to match the correct method signature (name, description, schema, handler)
