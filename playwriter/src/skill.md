## CLI Usage

If `playwriter` command is not found, install globally or use npx/bunx:

```bash
npm install -g playwriter@latest
# or use without installing:
npx playwriter@latest session new --tab-group docs
bunx playwriter@latest session new --tab-group docs
```

If using npx or bunx always use @latest for the first session command. so we are sure of using the latest version of the package

### Session management

Each session runs in an **isolated sandbox** with its own `state` object. Use sessions to:

- Keep state separate between different tasks or agents
- Persist data (pages, variables) across multiple execute calls
- Avoid interference when multiple agents use playwriter simultaneously

Get a new session ID to use in commands. Always pass a short task-specific `--tab-group` name (see Tab groups):

```bash
playwriter session new --tab-group docs
# outputs: 1
```

**Always use your own session** - pass `-s <id>` to all commands. Using the same session preserves your `state` between calls. Using a different session gives you a fresh `state`.

List all active sessions with their state keys:

```bash
playwriter session list
# ID  State Keys
# --------------
# 1   myPage, userData
# 2   -
```

Reset a session if the browser connection is stale or broken:

```bash
playwriter session reset <sessionId>
```

### Tab groups

**Always** set a custom group name for every session instead of the defaults (`playwriter` locally, `remote` for remote control). Use the shortest clear **single-word** name with no spaces, describing the task or site: `docs`, `shop`, `test`, `scrape`, `github`. When verifying a local dev server, use the short project name, like `--tab-group shop`.

```bash
playwriter session new --tab-group docs
playwriter session new --tab-group scrape --tab-group-color grey
```

Colors: `grey, blue, red, yellow, green, pink, purple, cyan, orange`; otherwise color is derived from the name. Chrome can collapse or move groups. Dragging a tab between Playwriter groups keeps it connected; dragging it out disconnects it. Local and remote-control extension sessions only.

### Patchright

**Always** use `--patchright` every time you drive a production website with the user's credentials or account: x.com, Google, Gmail, Reddit, LinkedIn, Instagram, GitHub, email, shopping, banking, admin dashboards. If the session was created without it, run `session update <id> --patchright` before touching that site. **Never** for localhost, dev servers, tunnels or the user's own sites (the app or website being built in the current project, even in production). It connects with Patchright and moves the mouse and types like a person. Switch an existing session mid-task, even after pages loaded:

```bash
playwriter session new --tab-group shop --patchright
playwriter session update <sessionId> --patchright  # --patchright false switches back
```

Switching reconnects: tabs stay open, `state` is cleared, so get the page again with `context.pages().find(p => p.url().includes('...'))`. `page.evaluate` runs in the main world as usual. Pages can notice code that touches DOM methods or globals they hook; on bot-protected pages pass `{ isolatedContext: true }` for an isolated world that sees the DOM but not page globals: `page.evaluate(() => document.title, undefined, { isolatedContext: true })`. `page.on('console')` and `page.on('pageerror')` stay silent; use `getLatestLogs`, which turns on CDP Runtime for a few milliseconds to read buffered logs (pages could notice in that moment).

Node programs and TypeScript SDKs use the `playwriter` package as a library. Do not POST `/cli/session/new` yourself. Docs: https://playwriter.dev/docs/sessions#node-api. Same rule as `--patchright`: pass `patchright: true` when the script drives a production website with the user's login.

```ts
import { connectViaExtension } from 'playwriter'

// connection: disconnects and deletes the session at scope end, also on throw. It does NOT close tabs
await using connection = await connectViaExtension({ tabGroup: 'shop', patchright: true })
// page: closes the tab this script opened
await using page = await connection.browser.contexts()[0].newPage()
await page.goto('https://example.com')
```

**Always** close the tabs your script opens (`await using page` or `page.close()`). A tab you leave open stays in Chrome, so a later process can reuse it via `context.pages()`. Match the tab by its **exact** url (`p.url() === 'https://example.com/app'`), never `startsWith`/`includes`: `context.pages()` also lists tabs other sessions opened for other work. `closeTabsOnEnd: true` makes `close()` also close every tab the session opened. To leave a tab open for the user instead, call `releasePage({ page })` (exported by `playwriter`). CLIs that run one process per command and reuse one tab: pass `sessionName: 'shop', idleTimeoutMs: 60_000`. Each run reuses the same session, `close()` only disconnects, and the relay closes its tabs 60s after the last run. If runs can overlap, add `exclusive: true`: they take turns on the tab, and a waiting run logs which process it waits for.

Write site SDKs as a **class**: `new SiteClient({ page, ...sharedDataAndSecrets })`, one object argument for the constructor and for each method, `fetch` inside `page.evaluate`. Never pass the client or page to every call. Docs: https://playwriter.dev/docs/sessions#writing-an-sdk

To share one tab between processes (for example many SDK scripts calling `fetch` inside a signed-in site), keep the holder list inside the tab (`window.__shared`, updated with one atomic `page.evaluate`), and let the last holder call `page.close()`. Full example: https://playwriter.dev/docs/sessions#sharing-one-tab-between-processes

With several browsers or profiles connected, pass `selectBrowser: (browsers) => browsers.find((b) => b.email === 'me@work.com')`. Each item has `id` (stable), `browser` (Chrome, Brave, Ghost...), `email`.

### Remote access (control browser from another machine)

Playwriter can control a Chrome browser running on a different machine over the internet. The host machine runs `playwriter serve` with a [traforo](https://traforo.dev) tunnel, and the remote machine connects through the tunnel URL.

```bash
# Host machine (has Chrome + extension)
npx -y traforo -p 19988 -- npx -y playwriter serve --token MY_SECRET_TOKEN

# Remote machine
export PLAYWRITER_HOST=https://<tunnel-id>-tunnel.traforo.dev
export PLAYWRITER_TOKEN=MY_SECRET_TOKEN
playwriter session new --tab-group docs
playwriter -s 1 -e "state.page = await context.newPage({ idleTimeoutMs: 10 * 60_000 }); await state.page.goto('https://example.com')"
```

For the full guide (Docker, LAN, MCP config, security), see: https://playwriter.dev/docs/remote-access

### Direct CDP connection (no extension needed)

Playwriter can connect directly to a Chrome instance via the Chrome DevTools Protocol, bypassing the browser extension entirely. This is useful for:

- Chrome running with remote debugging enabled (CI, Docker, headless environments)
- Cloud browser providers that expose a CDP endpoint (e.g. `wss://xxx.cdp.browser-use.com`)
- Any service or machine that gives you a `ws://` or `wss://` URL to a Chrome DevTools session

**Prerequisites:** you need a CDP-enabled Chrome. Either:

- Open `chrome://inspect/#remote-debugging` in Chrome
- Launch Chrome with `--remote-debugging-port=9222`
- Use `playwriter browser start` (enables debugging automatically)
- Use a cloud browser provider URL (no local Chrome needed)

**CLI usage:**

```bash
# Auto-discover local Chrome instances with debugging enabled
playwriter session new --direct

# Connect to a specific CDP endpoint (local or cloud browser provider)
playwriter session new --direct ws://localhost:9222/devtools/browser/...
playwriter session new --direct wss://xxx.cdp.browser-use.com

# Connect to a remote Chrome instance (host:port auto-resolves to ws://)
playwriter session new --direct 192.168.1.50:9222

# Then use the session normally
playwriter -s 1 -e "state.page = await context.newPage({ idleTimeoutMs: 10 * 60_000 }); await state.page.goto('https://example.com')"
```

### Remote control (drive another user's browser)

When a user shares their browser with you, they send a secret **id** (created by the toolbar **Remote control** button). The user needs no playwriter install, only the extension.

**How it works:** the extension opens a secret tunnel. Your CLI dials it with the id and talks CDP as if the browser were local. You see every tab where the user enabled Playwriter and can open new tabs with `context.newPage()` (older extensions reject new tabs; then stay in the shared tab). `context.pages()[0]` is the tab where the user started sharing.

Connect with:

```bash
playwriter session new --remote <id> --tab-group shop
# prints a session id; use it normally afterwards, no extra flags needed
playwriter -s 1 -e "state.page = context.pages()[0]; console.log(await state.page.title())"
```

Tabs you open join the `--tab-group` group (default `remote`). Always pass a short task name.

Rules for remote-control sessions:

- Other tabs may belong to the user or their local agents. Prefer your own pages: `state.page = context.pages()[0]` for the shared tab, or `await context.newPage({ idleTimeoutMs: 10 * 60_000 })` for new work.
- The user revokes access anytime with **Stop sharing**, or by closing the tab where sharing started; the id then stops working permanently. If the connection dies, ask the user for a fresh id.
- Never print, log, or share the id: whoever has it can control the user's browser as them.

**Use cases:** the user is logged into a website and wants you (a remote agent like Devin, a cloud bot, or a CLI agent on another machine) to act in their authenticated session without sharing passwords.

### Headless browser (no extension, no user browser)

Launch a headless Chrome automatically. No extension setup, no user browser involvement. Use it only when the user asks for headless, or in CI/server environments with no user browser. Never use headless on live production sites (x.com, Google, Reddit, LinkedIn, GitHub, shopping, banking and similar) unless the user asks: use the user's browser. Do not pick headless to avoid stealing focus: Playwriter does not steal focus in normal extension tabs by default, only a few operations do.

```bash
# Install Chrome for Testing (first time only, if no Chrome is available)
playwriter browser install

# Launch headless Chrome and create a session
playwriter session new --browser headless

# Use the session normally
playwriter -s 1 -e "state.page = await context.newPage({ idleTimeoutMs: 10 * 60_000 }); await state.page.goto('https://example.com')"
playwriter -s 1 -e "console.log(await snapshot({ page: state.page }))"
```

Multiple sessions reuse the same headless Chrome process. A headless session is deleted after 30 minutes with no execute; Chrome exits with the last one. Run `playwriter session delete <id>` when done.

If no Chrome binary is found, `playwriter session new --browser headless` will tell you to run `playwriter browser install` first to download Chrome for Testing.

### Cloud browsers (stealth, proxies, CAPTCHA solving)

Cloud browsers are full Chromium instances running in the cloud. They work exactly like a local Chrome session but with stealth and anti-detection built in. No local Chrome or extension needed.

**When to use cloud browsers:**

- **CAPTCHA bypass.** Cloudflare Turnstile, reCAPTCHA v2/v3, and hCaptcha are solved automatically via token injection. No API keys, no manual solving, no extra code.
- **Anti-detection.** Stealth Chromium patches remove `navigator.webdriver`, CDP leak fingerprints, and other automation signals. Sites that block Playwright, Puppeteer, or Selenium work normally.
- **Residential proxies.** Route traffic through residential IPs in 195+ countries with `--proxy <region>`. Proxy is disabled by default to save cost; enable it only when you need anti-detection or geo-targeting.
- **VPS and headless environments.** Run browser automation from any server without installing Chrome. The cloud browser runs remotely and you connect via CDP.
- **Parallel execution.** Spin up multiple cloud browsers to run tasks in parallel with subagents. Each browser is an isolated instance with its own IP, fingerprint, and cookie jar.
- **Multiple identities.** Control separate logged-in accounts on the same site simultaneously. Each cloud browser has independent cookies and storage, so sessions don't interfere with each other.

**Authentication:** two options depending on your environment.

```bash
# Option 1: Interactive login (opens browser for OAuth)
playwriter cloud login

# Option 2: API key (for CI, VPS, headless — no browser needed)
# Create one at https://playwriter.dev/dashboard, then:
export PLAYWRITER_API_KEY=pw_xxxxx
```

```bash
# Check active cloud sessions
playwriter cloud status

# Start a cloud browser session (no proxy, cheapest)
playwriter session new --browser cloud

# Start with US residential proxy (for anti-detection / geo-targeting)
playwriter session new --browser cloud --proxy us

# Use a different region
playwriter session new --browser cloud --proxy de

# Use a custom proxy
playwriter session new --browser cloud --custom-proxy user:pass@host:8080
```

Cloud sessions auto-stop after 10 minutes of inactivity. When proxy is enabled, raster images are blocked by default to reduce bandwidth costs. Pass `--disable-proxy-bandwidth-acceleration` if you need images to load.

### Execute code

```bash
playwriter -s <sessionId> -e "<code>"
```

The `-s` flag specifies a session ID (required). Get one with `playwriter session new --tab-group <name>`. Use the same session to persist state across commands.

**Execution timeout:** default is 10000ms. Override per call with `--timeout <ms>`, or set a new default via env:

```bash
# One-off longer timeout 
playwriter -s 1 --timeout 120000 -e '...'

# Default for all -e/-f in this shell
export PLAYWRITER_EXEC_TIMEOUT=30000
playwriter -s 1 -e '...'
```

PLAYWRITER_EXEC_TIMEOUT is the default fallback. --timeout overrides it, and MCP clients can set the env var or pass a per-call timeout.

On timeout the code is aborted: its running and later Playwright calls fail and the global `signal` (AbortSignal) is aborted. Steps done before the timeout stay done, so check the page before retrying. In long-running code, pass `signal` to `fetch` and check `signal.aborted` in loops so it stops on timeout:

```js
for (const url of urls) {
  if (signal.aborted) break
  state.results.push(await (await fetch(url, { signal })).text())
}
```

Calls in one session run in order.

**File-based execution:** for complex multi-line code, write a `.js` file and run it with `-f` instead of fighting with bash quoting:

```bash
playwriter -s 1 -f ./scripts/my-automation.js
```

`-f` and `-e` cannot be used together. The file content is executed with the same sandbox context (context, state, snapshot, etc.).

**Examples:**

```bash
# Navigate to a page
playwriter -s 1 -e 'state.page = await context.newPage({ idleTimeoutMs: 10 * 60_000 }); await state.page.goto("https://example.com")'

# Click a button
playwriter -s 1 -e 'await state.page.click("button")'

# Get page title
playwriter -s 1 -e 'await state.page.title()'

# Take a screenshot
playwriter -s 1 -e 'await state.page.screenshot({ path: "/absolute/path/to/screenshot.png", scale: "css" })'

# Get accessibility snapshot
playwriter -s 1 -e 'await snapshot({ page: state.page })'

# Get accessibility snapshot for a specific iframe
playwriter -s 1 -e 'const frame = await state.page.locator("iframe").contentFrame(); await snapshot({ page: state.page, frame })'
```

**Why single quotes?** Always wrap `-e` code in single quotes (`'...'`) to prevent bash from interpreting `$`, backticks, and other special characters inside your JS code. Use double quotes or backtick template literals for strings inside the JS code.

**Multiline code:**

```bash
# Preferred: use heredoc with quoted delimiter (disables all bash expansion)
playwriter -s 1 -e "$(cat <<'EOF'
const links = await state.page.$$eval('a', els => els.map(e => e.href));
console.log('Found', links.length, 'links');
const price = text.match(/\$[\d.]+/);
EOF
)"

# Alternative: $'...' syntax (but beware: \n and \t become special, and
# single quotes inside must be escaped as \')
playwriter -s 1 -e $'
const title = await state.page.title();
const url = state.page.url();
console.log({ title, url });
'
```

**Quoting rules summary:**
- **Single quotes** (`'...'`): best for one-liners. No bash expansion at all. But you cannot include a literal single quote inside — use double quotes for JS strings instead.
- **Heredoc** (`<<'EOF'`): best for multiline code. The quoted `'EOF'` delimiter disables all bash expansion. Any character works inside, including `$`, backticks, and single quotes.
- **`$'...'`**: allows `\'` escaping but `\n`, `\t`, `\\` become special — conflicts with JS regex patterns.

### Execute from file

For longer scripts, use `-f` instead of `-e` to execute JavaScript from a file:

```bash
playwriter -s 1 -f script.js
```

The file is read from disk and executed in the same sandbox as `-e`. All context variables (`state`, `context`, etc.) are available. `-e` and `-f` cannot be used together.

### Recording user actions for skill generation

Before any recorder work, run `playwriter skill` once and read the full output (never truncate).

The user can start recording from the Playwriter toolbar (**Record Skill** button) or ask you to run `playwriter recorder start`. Both write the same event file. The toolbar does not pick a session; the relay attaches to any free extension session (or creates one). Session choice does not matter: extension sessions share the same Chrome tabs. You identify the recording later at **stop** time.

`playwriter recorder start` records everything the user does in the browser (clicks, typing, navigations, xhr/fetch, toast and alert text) as events with generated locator strings. It also saves a jpeg of each visual change into a frames folder. User clicks flash a ripple in those frames. To see the screen at an event, open the path printed by `playwriter recorder frame <eventId>`. When the user asks you to "start recording", run it and let them perform their workflow. You may run playwriter commands on that session if they ask (snapshot, inspect, click something). If they did not ask, ask first. Do not drive the workflow yourself.

```bash
playwriter recorder start            # reuse the only session, or create one
playwriter recorder start -s 1       # attach to an existing session
playwriter recorder status           # active recordings + current page urls
playwriter recorder stop             # stop the only active recording
playwriter recorder stop 3           # stop recording 3 when several are active
playwriter recorder events           # thin timeline of the latest recording
playwriter recorder events -r 3      # events of recording 3
playwriter recorder events 4 7       # full details of events 4 and 7
playwriter recorder events --errors   # failed requests, console errors, toasts
playwriter recorder frame 7 --offset 1000  # screenshot path 1s after event 7
```

Run `playwriter recorder stop` when they say done, then `playwriter recorder events -r <id>` to read the events. If stop fails because **more than one recording is active**, the error lists each recording id, session, and current or last page URL. Pick the one that matches the workflow (or ask the user), then `playwriter recorder stop <id>`. Replay the flow with **playwriter** commands only (`playwriter -s <id> -e '...'`), never raw Playwright. The `recorder start` output prints full instructions for turning a recording into a reusable skill: a SKILL.md of markdown instructions with example playwriter commands, plus an importable helper script (`submit.js`, `sdk.js`) for cheap replay. Recording runs inside the relay daemon, so it survives CLI exits. Pass `-s <id>` to record an existing session; the recorder attaches to all Playwriter-enabled tabs and does not open a new tab. A recording auto-stops after 20 minutes or 500 MB of frames and events (`reason: "max-size"`).

If the user started from the toolbar and then says "done", still run `playwriter recorder stop` (or `stop <id>` if several are listed). The toolbar **Stop recording…** button also works.

### Live streaming to RTMP (X Live, Twitch, YouTube)

Niche use case: `playwriter stream start|stop|status` streams `state.page` live to RTMP endpoints via CDP screencast and ffmpeg (must be on PATH). It survives navigation and CLI exit, and ends when the page closes or the session is reset. Docs: https://playwriter.dev/docs/streaming

### Debugging playwriter issues

If some internal critical error happens you can read the relay server logs to understand the issue. The log file is located in the user home directory:

```bash
playwriter logfile  # prints the log file path
# typically: ~/.playwriter/relay-server.log
```

The relay log contains logs from the extension, MCP and WS server. A separate CDP JSONL log is created alongside it (see `playwriter logfile`) with all CDP commands/responses and events, with long strings truncated. Both files are recreated every time the server starts. For debugging internal playwriter errors, read these files with grep/rg to find relevant lines.

Example: summarize CDP traffic counts by direction + method:

```bash
jq -r '.direction + "\t" + (.message.method // "response")' ~/.playwriter/cdp.jsonl | uniq -c
```

If you find a bug, you can create a gh issue using `gh issue create -R remorses/playwriter --title title --body body`. Ask for user confirmation before doing this.

---

# playwriter best practices

Control user's Chrome browser via playwright code snippets. Prefer single-line code with semicolons between statements. Use playwriter immediately without waiting for user actions; only if you get "extension is not connected" or "no browser tabs have Playwriter enabled" should you ask the user to click the playwriter extension icon on the target tab.

**When to use playwriter instead of webfetch/curl:** If a website is JS-heavy (SPAs like Instagram, Twitter, Facebook, etc.), has cookie consent modals, login walls, lazy-loaded content, carousels, or infinite scroll — **always use playwriter**. Simple fetch/webfetch will return an empty HTML shell with no content. Do NOT waste time trying curl, webfetch, or parsing raw HTML from JS-rendered sites. Go straight to playwriter: navigate with a real browser, dismiss modals, then extract what you need via `page.evaluate()` or network interception.

**If Chrome is not running**, the extension can't connect. Start Chrome from the command line before retrying:

```bash
# macOS
open -a "Google Chrome" --args --profile-directory=Default

# Linux
google-chrome --profile-directory=Default &

# Windows (cmd)
start chrome.exe --profile-directory=Default

# Windows (PowerShell)
Start-Process chrome.exe -ArgumentList '--profile-directory=Default'
```

You can collaborate with the user - they can help with captchas, difficult elements, or reproducing bugs. For a step only they can do, hand them the tab with `handoff` (see next section).

## handing off to the user

For a step only the user can do (sign-in, 2FA code, captcha, phone approval), call `handoff`. It shows a Playwriter card in the tab without stealing focus and prints a `[HINT]` with a link. Always send the link in chat: opening it brings the tab to the front and scrolls to the step.

```js
const { link } = await handoff({ page: state.page, message: 'Sign in to Discord with your own account.' })
await handoff({ page: state.page, message: 'Enter the 6-digit code.', target: state.page.locator('#otp') }) // rings the field
```

**Use a background shell instead of sleeping or polling.** Run this command in the background with the same Playwriter session ID (replace `1`). Send the link in chat and ask the user to press **Done**. Resume when the command finishes.

```bash
playwriter -s 1 --timeout 3600000 -e 'await waitForHandoff({ page: state.page })'
```

The wait holds the session. Never block your turn on it. It returns on **Done** or when the tab loads a new document while you wait. Verify the page either way: a redirect may lead to another step. On timeout, check the page and wait again on the same card if needed. If the user closes the card, ask in chat. To dismiss it without waiting, use `await clearHandoff({ page: state.page })`.

## paying with Google Pay

Pay only for a purchase the user asked for. `openGooglePay` opens the payment sheet as a background tab.

```js
state.page = await context.newPage()
// before goto: use the web sheet, the native one is invisible to you
await state.page.addInitScript(() => { window.google = { payments: { api: { DisablePaymentHandler: true } } } })
await state.page.goto('https://shop.example/checkout')
// ...fill the checkout, select Google Pay...
state.sheet = await openGooglePay({ page: state.page, button: state.page.getByRole('button', { name: 'Pay' }) })
await snapshot({ page: state.sheet.page, frame: state.sheet.frame })
```

Check shop, card and total (some sheets omit it, read the shop page). Keep the default account and card. If anything is wrong, close `state.sheet.page` and ask. Then approve in a new execute:

```js
await state.sheet.frame.getByRole('button', { name: /^(Pay|Continue)$/ }).click() // label is localized
```

Verify the order on the shop page. For bank codes or app approvals, use `handoff`.

## passkeys

`passkeys.enable({ page })` makes Playwriter the passkey provider of that tab and its iframes until it closes. Works in background tabs, with no dialog. Keys are saved in `~/.playwriter/passkeys.json` before the site gets them.

```js
await passkeys.enable({ page: state.page }) // once per tab, before the click
await state.page.getByRole('button', { name: 'Add passkey' }).click() // create(): a new Playwriter passkey
await state.page.getByRole('button', { name: 'Use security key' }).click() // get(): signed with it
```

- `create()` always makes a Playwriter passkey. Register one only on accounts the user asked for.
- `get()` falls back to Chrome (Apple Passwords) when Playwriter has no passkey for the site. Chrome refuses that in a background tab.
- `playwriter passkey list|delete|export|import` manages the keys. `export` prints private keys.
- Does not work in `--patchright` sessions yet.

## context variables

- `state` - object persisted between calls **within your session**. Each session has its own isolated state. Use to store pages, data, listeners (e.g., `state.page = await context.newPage({ idleTimeoutMs: 10 * 60_000 })`)
- `context` - browser context, access all pages via `context.pages()`, create one with `context.newPage()`
- `cloud` - list active cloud browsers and send a page's cookies to one. Available in local CLI sessions, but not in cloud or remote-control sessions
- `require` - load Node.js modules (e.g., `const fs = require('node:fs')`)
- `import()` - use Node.js ESM to load local scripts, packages, and built-ins (e.g., `const helpers = await import('./scripts/helpers.js')`). Relative paths resolve from the session cwd
- `importModule` - restricted async import for allowlisted Node.js built-ins (e.g., `const fs = await importModule('node:fs')`)
- Node.js globals: `setTimeout`, `setInterval`, `fetch`, `URL`, `Buffer`, `crypto`, `process`, etc.

**Not available in the sandbox:** `__dirname`, `__filename`, and a default `page`. Reading `page` throws. Get your own page (see "working with pages").

### sending page cookies to a cloud browser

List active cloud browsers, then send the cookies that apply to a page URL:

```js
const browsers = await cloud.browsers.list()
console.log(browsers)
await cloud.sendCookies({ from: state.page, to: browsers[0] })
```

You can use a cloud key or either session ID directly:

```js
await cloud.sendCookies({ from: state.page, to: 'cloud-1' })
```

`sendCookies` reads cookies for `from.url()`. `from` is required. Pass `urls` when the login uses more than one HTTP origin:

```js
await cloud.sendCookies({
  from: state.page,
  to: 'cloud-1',
  urls: ['https://example.com', 'https://api.example.com'],
})
```

The result contains the browser key, cookie count, domains, and skipped count. It never contains cookie values. This copies cookies only. It does not copy local storage, IndexedDB, service workers, saved passwords, or device-bound credentials.

`cloud` is available for local extension, headless, and direct CLI sessions. It is not available inside managed cloud sessions or remote-control sessions. Run `playwriter cloud login` or set `PLAYWRITER_API_KEY` on the CLI machine before you create the session. The CLI forwards the credentials to the relay without exposing them in the execution scope. Credentials already present on the relay machine also work.

### importing local scripts

Local modules use normal Node.js ESM. Export helper functions from a `.js` or `.mjs` file and pass Playwriter values such as `page` explicitly:

```js
// scripts/page-helpers.mjs
export async function getPageInfo({ page }) {
  return {
    title: await page.title(),
    url: page.url(),
  }
}
```

Load the module from the directory where the Playwriter session was created:

```js
const { getPageInfo } = await import('./scripts/page-helpers.mjs')
console.log(await getPageInfo({ page: state.page }))
```

Local modules can use static imports and package imports normally:

```js
// scripts/save-title.mjs
import fs from 'node:fs/promises'
import path from 'node:path'

export async function saveTitle({ page, outputPath }) {
  await fs.mkdir(path.dirname(outputPath), { recursive: true })
  await fs.writeFile(outputPath, await page.title())
}
```

TypeScript files work too. Type sandbox values with `import type` from `playwriter` (`Page`, `BrowserContext`, `BrowserTab`); it is erased at runtime:

```ts
// scripts/find-tab.ts
import type { BrowserTab, Page } from 'playwriter'

export async function findTab({ listAllTabs, origin }: { listAllTabs: () => Promise<BrowserTab[]>; origin: string }): Promise<Page | undefined> {
  const tab = (await listAllTabs()).find((t) => t.url.startsWith(`${origin}/`))
  return await tab?.page()
}
```

**Security:** Modules loaded with `import()` run with normal Node.js permissions. Only import code you trust. Use sandboxed `require` or `importModule` when you need restricted built-ins and scoped filesystem writes.

**Important:** `state` is **session-isolated**. Tabs your session opens are visible only to your session; tabs the user enabled are shared. See "working with pages".

**Sandboxed `fs` write restrictions:** `require('node:fs')` is scoped. Writes (writeFileSync, mkdirSync, etc.) only succeed in:
- The **session's cwd**: where `playwriter session new` ran, or the MCP server's working directory
- `/tmp`
- The OS temp directory (`os.tmpdir()`, e.g. `/var/folders/.../T/` on macOS)

Writing to any other path (e.g. `~/Downloads`, `~/Desktop`) throws `EPERM: operation not permitted, access outside allowed directories`. To save files elsewhere, write to a temp path first, then move the file using a shell command outside the sandbox.

## rules

- **Initialize state.page first**: see "working with pages". There is no default `page`. At the start of a task, assign `state.page` (a new tab, or the tab the user pointed to) and use `state.page` for all automation steps.
- **Self-closing tabs**: open tabs only you use with `context.newPage({ idleTimeoutMs: 10 * 60_000 })`, so they close 10 minutes after your last execute instead of piling up. Use plain `context.newPage()` only for tabs the user should keep. `handoff` turns self-closing off for that tab
- **Sequential on production sites**: load pages one at a time, at most two tabs of the same site in parallel. Bursts of parallel page loads look like a bot and can get the user's account blocked (see "batching")
- **Multiple calls while exploring**: use multiple execute calls to learn a new page - helps understand intermediate state and isolate which action failed. Once a flow is known, run it in one call (see "batching")
- **Never close**: never call `browser.close()` or `context.close()`. Only close pages you created or if user asks
- **No bringToFront**: never call it unless the user asks, it steals focus and you can interact with background pages. For a sign-in, 2FA code, captcha or approval, call `handoff`, send its link in chat and wait for the page to show it's done
- **Focus only during execute**: `document.hasFocus()`, `requestAnimationFrame` and rendering of background tabs work only while an execute runs. Wait for results in the same execute
- **Click before keyboard input in extension mode.** Call `click()` on the target field immediately before `fill()` or `keyboard` methods. CDP sends keyboard input to the browser's OS-focused surface, so DOM focus and `bringToFront()` can still leave text in Chrome's omnibox.
- **Check state after actions**: always verify page state after clicking/submitting (see next section)
- **Verification pages**: when a navigation lands on a verification or block page, execute prints a `[WARNING]` and already waited for checks that clear by themselves. Never reload or retry in a loop; hand it to the user with `handoff`, or stop on a block.
- **Clean up only your listeners**: remove listeners you added by event name or handler reference. Never call `removeAllListeners()` because it also removes Playwriter's page error and console listeners.
- **Tracked page errors are automatic**: uncaught errors from pages assigned directly to `state` keys appear in the current or next execute output as `[PAGE ERROR]`. Errors from pages tracked by other sessions are excluded.
- **Always print page logs after every action**: call `getLatestLogs({ page: state.page, sinceLastCall: true })` after every goto, click, or submit to catch console errors and warnings. Do not manually collect `page.on('console')` events; manual listeners miss logs emitted before the listener is attached. The first `sinceLastCall` call returns all buffered logs including startup and hydration errors. `getLatestLogs` needs `page`. `snapshot` needs `page`, or a `locator`/`frame` from your tab.
- **CDP sessions**: use `getCDPSession({ page: state.page })` not `state.page.context().newCDPSession()` - NEVER use `newCDPSession()` method, it doesn't work through playwriter relay
- **Wait for load**: use `state.page.waitForLoadState('domcontentloaded')` not `state.page.waitForEvent('load')` - waitForEvent times out if already loaded
- **No fixed waits over 1s**: wait for the content you need. On unknown pages wait for text, not a selector: `await state.page.waitForFunction(() => /€\s?\d/.test(document.body.innerText))` or `await state.page.getByText(/€\s?\d/).first().waitFor()`. Around clicks that load data: `await Promise.all([state.page.waitForResponse((r) => r.url().includes('/cart')), button.click()])`. Execute prints a `[WARNING]` when `waitForTimeout()` calls add up to more than 3s
- **Snapshot before screenshot**: always use `snapshot({ page: state.page })` first to understand page state (text-based, fast, cheap). Only use `screenshot` when you specifically need visual/spatial information. Never take a screenshot just to check if a page loaded or to read text content — snapshot gives you that instantly without burning image tokens
- **Always use absolute file paths for Playwright artifact APIs**: for `page.screenshot({ path })`, `locator.screenshot({ path })`, `elementHandle.screenshot({ path })`, `page.pdf({ path })`, `download.saveAs(path)`, and `video.saveAs(path)`, always pass an absolute path. Relative paths are resolved by Playwright client internals, not the sandboxed `fs`, so they resolve from the relay's cwd (the home directory), not your session cwd.
- **Use snapshot() for element discovery, inspect() for layout**: `snapshot({ page: state.page })` shows roles, text, and locators — use it to find elements and check visibility. `inspect()` shows bounding boxes, scroll state, and computed styles — use it when you need layout or scroll info. Do NOT write `page.evaluate()` calls to query class names, bounding boxes, or visibility flags. Reserve `page.evaluate()` for state mutations (e.g., `localStorage.clear()`, `el.scrollTop += 300`) or extracting non-DOM data (e.g., `window.__CONFIG__`)

## interaction feedback loop

Every browser interaction must follow **observe → act → observe**. Never chain multiple actions blindly.

1. **Open page** — get or create your page, navigate to URL
2. **Observe** — print `state.page.url()` + `snapshot({ page: state.page })` + `getLatestLogs({ page: state.page, sinceLastCall: true })`. Always print URL — pages can redirect unexpectedly.
3. **Check** — if page isn't ready (loading, wrong URL, content missing), wait and observe again
4. **Act** — perform one action (click, type, submit)
5. **Observe again** — print URL + snapshot + page logs to verify the action's effect
6. **Repeat** from step 3 until task is complete

**Always print page logs after every action** using `getLatestLogs({ page: state.page, sinceLastCall: true })`. This returns only new console messages and errors since the last call, so you catch hydration errors, failed network requests, and runtime exceptions without duplicates. The first call returns all buffered logs from the page, including logs emitted before your script started.

```js
// Each step should be a separate execute call:
// Step 1: navigate + observe
state.page = await context.newPage({ idleTimeoutMs: 10 * 60_000 })
await state.page.goto('https://example.com', { waitUntil: 'domcontentloaded' })
console.log('URL:', state.page.url())
console.log('Page logs:', await getLatestLogs({ page: state.page, sinceLastCall: true }))
await snapshot({ page: state.page }).then(console.log)
```

```js
// Step 2: act + observe
await state.page.locator('button:has-text("Submit")').click()
console.log('URL:', state.page.url())
console.log('Page logs:', await getLatestLogs({ page: state.page, sinceLastCall: true }))
await snapshot({ page: state.page }).then(console.log)
```

If nothing changed after an action, try `waitForPageLoad({ page: state.page, timeout: 3000 })` or you may have clicked the wrong element.

**Deeper observation** — when snapshots aren't enough to understand what happened, combine snapshot with filtered logs:

```js
// Search for specific errors in all logs (not just since last call)
const errors = await getLatestLogs({ page: state.page, search: /error|fail/i, count: 20 })

// Combine snapshot + filtered logs for full picture
const snap = await snapshot({ page: state.page, search: /dialog|error|message/ })
const logs = await getLatestLogs({ page: state.page, search: /error/i, count: 10 })
console.log('UI:', snap)
console.log('Logs:', logs)
```

Use `getLatestLogs({ page: state.page, sinceLastCall: true })` after every action, `getLatestLogs({ page: state.page, search })` for targeted debugging, `state.page.url()` for navigation, screenshots only for visual layout issues.

### batching

Observe → act → observe is for exploring. Each execute call costs a model turn, so once a flow is known (selectors found, steps work), do the whole flow in one call.

**Never open many tabs of the same site in parallel.** The user's real browser and account do the requests, so bursts of parallel page loads (5 tabs of Amazon or AliExpress at once, dozens of searches in a row) look like a bot and get the user's account captchas, blocks or bans. Visit the pages **one at a time in one tab** (at most two tabs of the same site at once), with a short random pause between them, and stop at the first captcha or block page:

```js
const urls = ['https://shop.com/p/1', 'https://shop.com/p/2']
const results = []
for (const url of urls) {
  if (signal.aborted) break
  await state.page.goto(url, { waitUntil: 'domcontentloaded' })
  const price = state.page.getByText(/€\s?\d/).first()
  await price.waitFor().catch(() => {})
  results.push({ url, price: await price.textContent().catch(() => null) })
  await state.page.waitForTimeout(1000 + Math.random() * 2000)
}
console.log(results)
```

Open only the pages you need: search with specific queries, and read the result list before you open product pages. Production sites with bot detection (Amazon, AliExpress, eBay, Google, social networks) get this treatment always. Parallel tabs are fine for localhost and the user's own sites.

## common mistakes to avoid

**1. Not verifying actions succeeded**
Always check page state after important actions (form submissions, uploads, typing). Your mental model can diverge from actual browser state:

```js
await state.page.keyboard.type('my text')
await snapshot({ page: state.page, search: /my text/ })
// If verifying visual layout specifically, use screenshotWithAccessibilityLabels instead
```

**2. Assuming paste/upload worked**
Clipboard paste (`Meta+v`) can silently fail. For file uploads, prefer file input:

```js
// Reliable: use file input
const fileInput = state.page.locator('input[type="file"]').first()
await fileInput.setInputFiles('/path/to/image.png')

// Unreliable: clipboard paste may silently fail, need to focus textarea first for example
await state.page.keyboard.press('Meta+v') // always verify with screenshot!
```

**3. Using stale locators from old snapshots**
Locators (especially ones with `>> nth=`) can change when the page updates. Main-frame navigation invalidates all refs and diff baselines for that page. Always get a fresh snapshot before clicking, then immediately use locators from that output:

```js
await snapshot({ page: state.page, showDiffSinceLastCall: true })
// Now use the NEW locators from this output
```

**4. Wrong assumptions about current page/element**
Before destructive actions (delete, submit), verify you're targeting the right thing:

```js
// Before deleting, verify it's the right item
await screenshotWithAccessibilityLabels({ page: state.page })
// READ the screenshot to confirm, THEN proceed with delete
```

**5. Text concatenation without line breaks**
`keyboard.type()` doesn't insert newlines from `\n` in strings. Use `keyboard.press('Enter')` between lines:

```js
await state.page.keyboard.type('Line 1')
await state.page.keyboard.press('Enter')
await state.page.keyboard.type('Line 2')
```

**6. Using screenshots when snapshots suffice**
Screenshots + image analysis is expensive and slow. Only use screenshots for visual/CSS issues. Use snapshot for text checks:

```js
await snapshot({ page: state.page, search: /expected text/i })
```

**7. Assuming page content loaded**
Even after `goto()`, dynamic content may not be ready:

```js
await state.page.goto('https://example.com')
// Content may still be loading via JavaScript!
await state.page.waitForSelector('article', { timeout: 10000 })
// Or use waitForPageLoad utility
await waitForPageLoad({ page: state.page, timeout: 5000 })
```

**8. Not using playwriter for JS-rendered sites**
Do NOT waste context trying webfetch, curl, or Playwright CLI screenshots on SPAs (Instagram, Twitter, etc.). These return empty HTML shells. Use playwriter directly:

```js
state.page = await context.newPage({ idleTimeoutMs: 10 * 60_000 })
await state.page.goto('https://www.instagram.com/p/ABC123/', { waitUntil: 'domcontentloaded' })
await waitForPageLoad({ page: state.page, timeout: 8000 })
await snapshot({ page: state.page, search: /cookie|consent|accept/i }).then(console.log)
```

**9. Login buttons that open popups**
Popup windows (`window.open` with features, OAuth buttons) are auto-relocated to tabs in the main window by the Playwriter extension. The new tab appears in `context.pages()` and is fully controllable. You will receive a `[WARNING] New page opened from current page (index N, initial url: ...)` message pointing to the new tab — the `initial url` may be `about:blank` for blank-then-scripted popups, so check `context.pages()[N].url()` for the final URL:

```js
await state.page.locator('button:has-text("Login with Google")').click()
await state.page.waitForTimeout(1000)

// New tab is the last page in the context
const pages = context.pages()
const loginPage = pages[pages.length - 1]

// Complete login flow in loginPage, cookies are shared with original page
await loginPage.getByText('me@example.com').click()
await loginPage.waitForURL('**/callback**')
// Original page should now be authenticated
```

**10. Click times out or does nothing — snapshot to find the blocker**
When a click times out, a **modal or overlay** is likely intercepting pointer events. Do not retry with different selectors or `{ force: true }` — snapshot to find the blocker:

```js
// click timed out → don't retry blindly, find what's blocking
await snapshot({ page: state.page, search: /dialog|modal/i })
// Found modal → interact with it properly (don't just close via X, it may reappear)
await state.page.getByRole('radio', { name: 'Nope, Vanilla' }).click()
```

**11. Never use `dispatchEvent` or `{ force: true }` to bypass blockers**
`dispatchEvent(new MouseEvent(...))`, `{ force: true }`, and `element.click()` inside `page.evaluate()` bypass Playwright checks but **do not trigger React/Vue/Svelte handlers** — state won't update. Use snapshot to find the real interactive element:

```js
await state.page.getByRole('radio', { name: 'Node.js' }).click()
```

**12. Over-investigating instead of just interacting**
When something doesn't respond to a click, do NOT start inspecting CDP event listeners, React fibers, canvas pixel data, or writing `page.evaluate()` to read class names and bounding boxes. This wastes massive context. Instead:

1. Take a `snapshot({ page: state.page })` — it shows every interactive element and what to click
2. Try a different interaction pattern if `click()` didn't work:
   - **Drawing/annotation tools, canvas paint** → `mouse.down`, move with steps, `mouse.up` (see drag section)
   - **Keyboard-activated modes** → press the shortcut key (snapshot shows tooltip text like "Draw mode D")
   - **Sliders, timeline scrubbers** → drag pattern
   - **Collapsed/toggled toolbars** → click the toggle first, wait, then interact
3. Take another `snapshot({ page: state.page })` to see what changed
4. Only investigate DOM internals if correct interaction patterns produce zero response after 2–3 attempts

## accessibility snapshots

```js
await snapshot({ page: state.page, search?, showDiffSinceLastCall? })
```

Always pass `{ page: state.page }`, or pass a `locator`/`frame` from that tab. `snapshot()` with no arguments throws. A locator is enough: the helper uses `locator.page()`.

```js
await snapshot({ page: state.page, locator: state.page.locator('form') })
await snapshot({ locator: state.page.locator('form') })
```

- `search` - string (case-insensitive) or regex to filter results (returns first 10 matching lines, with the total match count)
- `showDiffSinceLastCall` - returns diff since last snapshot (default: `true`, but `false` when `search` is provided). Pass `false` to get full snapshot.

Snapshots return full content on first call, then diffs on subsequent calls. Diff is only returned when shorter than full content. If nothing changed, returns "No changes since last snapshot" after the URL line. Use `showDiffSinceLastCall: false` to always get full content. When `search` is provided, diffing is disabled by default so the search filters the full content — pass `showDiffSinceLastCall: true` explicitly to combine both. This diffing behavior also applies to `getCleanHTML` and `getPageMarkdown`.

Every snapshot starts with `URL: <current page url>` so you can see which tab was snapshotted. Diffs and "No changes" / "No matches found" include that line too.

Example output:

```md
URL: https://example.com/

- banner:
  - link "Home" [id="nav-home"]
  - navigation:
    - link "Docs" [data-testid="docs-link"]
    - link "Blog" role=link[name="Blog"]
```

Each interactive line ends with a Playwright locator you can pass to `state.page.locator()`.
If multiple elements share the same locator, a `>> nth=N` suffix is added (0-based)
to make it unique. It is positional and only valid for that snapshot. Before destructive actions, prefer scoping to a unique parent (dialog, row, form) instead.

**Use snapshot locators directly — never invent selectors.** The snapshot output IS the selector. Do not guess CSS selectors or `getByText` when the snapshot already gives you the exact match:

```js
// Snapshot shows: role=radio[name="Nope, Vanilla"]  →  use it directly
await state.page.getByRole('radio', { name: 'Nope, Vanilla' }).click()
// Snapshot shows: role=link[name="SIGN IN"]  →  or pass raw string to locator()
await state.page.locator('role=link[name="SIGN IN"]').click()
```

**Beware CSS text-transform**: snapshots show visual text (`heading "NODE.JS"`) but DOM may be `"Node.js"`. Use case-insensitive regex: `getByRole('heading', { name: /node\.js/i })`.

If a screenshot shows ref labels like `e3`, resolve them using the last snapshot:

```js
const snap = await snapshot({ page: state.page })
const locator = refToLocator({ ref: 'e3', page: state.page })
await state.page.locator(locator!).click()
```

Search for specific elements:

```js
const snap = await snapshot({ page: state.page, search: /button|submit/i })
```

**Scoping snapshots to a specific element** — pass `page` and a `locator` to snapshot only a subtree. This dramatically reduces output size when you only care about one section of the page (e.g., the main content area, ignoring the sidebar/header/footer):

```js
// Full page snapshot: ~150 lines (sidebar, nav, header, footer, everything)
await snapshot({ page: state.page })

// Scoped to main: ~20 lines (just the content you care about)
await snapshot({ page: state.page, locator: state.page.locator('main') })

// Scope to a specific form, dialog, or section
await snapshot({ page: state.page, locator: state.page.locator('[role="dialog"]') })
await snapshot({ page: state.page, locator: state.page.locator('form#checkout') })
```

Use this whenever the full page snapshot is dominated by navigation or layout elements you don't need. It saves significant tokens and makes the output much easier to parse.

**Filtering large snapshots in JS** — when `search` isn't enough, filter the string directly: `snap.split('\n').filter(l => l.includes('dialog') || l.includes('error')).join('\n')`

## choosing between snapshot methods

Use `snapshot` for text-heavy pages (forms, articles) — fast, cheap, searchable. Use `screenshotWithAccessibilityLabels` for complex visual layouts (grids, galleries, dashboards) where spatial position matters. Both share the same ref system and can be combined.

## selector best practices

**For unknown websites**: use `snapshot({ page: state.page })` - it shows what's actually interactive with stable locators.

**For development** (when you have source code access), prefer stable selectors in this order:

1. **Best**: `[data-testid="submit"]` - explicit test attributes, never change accidentally
2. **Good**: `getByRole('button', { name: 'Save' })` - accessible, semantic
3. **Good**: `getByText('Sign in')`, `getByLabel('Email')` - readable, user-facing
4. **OK**: `input[name="email"]`, `button[type="submit"]` - semantic HTML
5. **Avoid**: `.btn-primary`, `#submit` - classes/IDs change frequently
6. **Last resort**: `div.container > form > button` - fragile, breaks easily

Combine locators for precision:

```js
state.page.locator('tr').filter({ hasText: 'John' }).locator('button').click()
```

`filter({ hasText: '' })` or `null`/`undefined` applies no filter at all. Check computed values before using them in locators.

## working with pages

**Your tabs are yours.** `context.pages()` returns the tabs your session opened (and their popups) plus tabs the user enabled with the extension icon. Other sessions never see your tabs, but user-enabled tabs are shared, so another agent may navigate or close them. To avoid interference, **get your own page**.

There is **no default `page`** in the sandbox. Reading `page` throws. Helpers that take `page` (`snapshot`, `getLatestLogs`, `waitForPageLoad`, `recording`, `ghostCursor`, `refToLocator`) need `{ page: state.page }`. `snapshot` also accepts a `locator` or `frame` from your tab.

**New task: create your own tab (first call):**

Create a tab, store it in `state`, and navigate it **in the same execute call**. Use `state.page` for all later operations:

```js
state.page = await context.newPage({ idleTimeoutMs: 10 * 60_000 })
await state.page.goto('https://example.com')
```

**User points to an existing tab:**

Use an existing tab only if the user asks you to control a tab they already opened (e.g., they're logged into an app, or they mention its URL or content). `context.pages()` has only tabs Playwriter is attached to. `listAllTabs()` lists **every** open tab without attaching (`{ id, url, title, active, pinned, windowId, group, attached, page(), close() }`). `await tab.page()` attaches that one tab and returns a real Page, like the user clicking the extension icon on it. Tabs come in window and tab strip order:

```js
state.page = await (await listAllTabs()).find((t) => t.url.includes('myapp.com'))?.page()
if (!state.page) throw new Error('No myapp.com tab is open.')
```

Also use `listAllTabs()` when the user asks about their tabs (find, group, close). `tab.close()` loses unsaved work in that tab: show the list and ask before closing many tabs. Not available over Remote control.
**Handle page closures gracefully:**

The user may close your page by accident (e.g., closing a tab in Chrome). Check before using it and recreate if needed:

```js
if (!state.page || state.page.isClosed()) state.page = await context.newPage({ idleTimeoutMs: 10 * 60_000 })
await state.page.goto('https://example.com')
```

**List all available pages:**

```js
context.pages().map((p) => p.url())
```

**Popup windows become tabs automatically:**

The extension intercepts Chrome popup windows (`window.open(url, '', 'width=...')`, OAuth login flows) and relocates them into the main window as regular tabs. You don't need cmd+click or `{ modifiers: ['Meta'] }` to avoid popups. When a page opens another, you receive a `[WARNING] New page opened from current page (index N, initial url: ...)` and can access it via `context.pages()[N]`.

## navigation

**Use `domcontentloaded`** for `page.goto()`:

```js
await state.page.goto('https://example.com', { waitUntil: 'domcontentloaded' })
await waitForPageLoad({ page: state.page, timeout: 5000 })
```

## common patterns

**Authenticated fetches** - fetch from within page context to include session cookies automatically:

```js
const data = await state.page.evaluate(async (url) => {
  const resp = await fetch(url)
  return await resp.text()
}, 'https://example.com/protected/resource')
```

**Fast data from the site's JSON** - instead of clicking through pages, `fetch` the site's own endpoints inside the page (same cookies and cart). Shopify: `/products/<handle>.js`, `/cart.js`, `POST /cart/add.js`. WooCommerce Store API: `/wp-json/wc/store/v1/products?search=...`, `/wp-json/wc/store/v1/cart`. For other sites, find their JSON calls with `page.on('response')`:

```js
const cart = await state.page.evaluate(async () => (await fetch('/cart.js')).json())
```

**Read and set cookies** - `context.cookies(url)`, `context.addCookies()` and `route.fetch()` work. Always pass a URL to `context.cookies()`: without one it returns every cookie in the user profile. `context.clearCookies()` throws, because it would delete cookies for every site.

```js
const cookies = await context.cookies(state.page.url())
```

**NEVER use `Network.clearBrowserCookies` or `Network.clearBrowserCache`** — these CDP commands are **profile-wide destructive operations** that wipe ALL cookies/cache across every domain in the user's Chrome profile. They will log the user out of Gmail, GitHub, and every authenticated session.

**Clear cookies for a specific domain** — use `Network.getCookies` to fetch cookies scoped to URLs, then delete them individually with `Network.deleteCookies`:

```js
const cdp = await getCDPSession({ page: state.page })
const { cookies } = await cdp.send('Network.getCookies', {
  urls: ['https://example.com', 'https://www.example.com'],
})
for (const cookie of cookies) {
  await cdp.send('Network.deleteCookies', { name: cookie.name, domain: cookie.domain })
}
```

**Downloading large data** - console output truncates large strings. Trigger a browser download instead:

```js
// Fetch protected data and trigger download to user's Downloads folder
await state.page.evaluate(async (url) => {
  const resp = await fetch(url)
  const data = await resp.text()
  const blob = new Blob([data], { type: 'application/octet-stream' })
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = 'data.json'
  a.click()
}, 'https://example.com/protected/large-file')
// File saves to ~/Downloads - read it from there
```

**Avoid permission-gated browser APIs** - some APIs require user permission prompts or special browser flags. These often fail silently or hang. Examples to avoid:

- `navigator.clipboard.writeText()` - requires permission
- Multiple concurrent downloads - browser may block
- `window.showSaveFilePicker()` - requires user gesture
- Geolocation, camera, microphone APIs

Instead, use simpler alternatives (single download via `a.click()`, store data in `state`, etc).

**Downloads** - capture and save:

```js
const [download] = await Promise.all([state.page.waitForEvent('download'), state.page.click('button.download')])
await download.saveAs(`/absolute/path/${download.suggestedFilename()}`)
```

**iFrames** - two approaches depending on what you need:

```js
// frameLocator: for chaining locator operations (click, fill, etc.)
const frame = state.page.frameLocator('#my-iframe')
await frame.locator('button').click()

// contentFrame: returns a Frame object, needed for snapshot({ frame })
const frame2 = await state.page.locator('iframe').contentFrame()
await snapshot({ page: state.page, frame: frame2 })
```

**Dialogs** - handle alerts/confirms/prompts:

```js
state.page.on('dialog', async (dialog) => {
  console.log(dialog.message())
  await dialog.accept()
})
await state.page.click('button.trigger-alert')
```

**Handling page obstacles (cookie modals, login walls, age gates)** - most major websites show blocking overlays. Always check for these with `snapshot({ page: state.page })` right after navigation and dismiss them before doing anything else:

```js
// After navigating, check for common obstacles
await waitForPageLoad({ page: state.page, timeout: 5000 })
const snap = await snapshot({
  page: state.page,
  search: /cookie|consent|accept|reject|decline|allow|age|verify|login|sign.in/i,
})
console.log(snap)
// Look for dismiss/accept/decline buttons in the snapshot, then click them:
// await state.page.locator('button:has-text("Accept")').click();
// await state.page.locator('button:has-text("Decline optional")').click();
// Then re-snapshot to confirm the modal is gone before proceeding
```

If the page requires login and the user is already logged into Chrome, their session cookies are available — just navigate and the page should load authenticated. If not, hand the tab to the user with `handoff` to sign in, or use their existing logged-in tab via `context.pages()`.

**Extracting and downloading media (images, videos)** - use `page.evaluate()` to extract URLs from the rendered DOM, then download via Node.js in the sandbox. This is far more reliable than parsing raw HTML:

```js
// Extract all image URLs from rendered DOM
const images = await state.page.evaluate(() =>
  Array.from(document.querySelectorAll('img[src]')).map((img) => ({
    src: img.src,
    alt: img.alt,
    width: img.naturalWidth,
  })),
)
console.log(JSON.stringify(images, null, 2))

// Download a specific image to disk
const fs = require('node:fs')
const resp = await fetch(images[0].src)
const buf = Buffer.from(await resp.arrayBuffer())
fs.writeFileSync('./downloaded-image.jpg', buf)
console.log('Saved', buf.length, 'bytes')
```

For carousels or lazy-loaded galleries, you may need to click navigation arrows or scroll first, then re-extract. Use network interception (see "network interception" section) to capture high-resolution CDN URLs that may differ from the `img.src` thumbnails.

## utility functions

**inspect** - get layout, scroll, visibility, input state, and aria attributes for a locator as formatted text. Use this instead of `page.evaluate()` for element inspection:

```js
const info = await inspect({ locator: state.page.locator('.sidebar') })
console.log(info)
// Element: div.sidebar
// Box: x=1000 y=144 w=396 h=756
// Children: 4  Text length: 1832
// Scroll Y: size=1200 client=756 overflowing=true top=0
// Scroll X: size=396 client=396 overflowing=false left=0
// Styles: overflow-y=auto overflow-x=visible position=sticky max-height=756px display=flex flex-direction=column flex-shrink=0

// Visibility line only appears when something is non-default:
// Visibility: opacity=0 pointer-events=none

// Input line only appears for form elements:
// Input: value="hello" checked=true disabled

// Aria line only appears when aria attributes are set:
// Aria: aria-expanded=true aria-selected=false

// Custom CSS properties
const info = await inspect({
  locator: state.page.locator('.card'),
  properties: ['background-color', 'border-radius', 'gap', 'padding']
})
```

Default CSS properties: `overflow-y`, `overflow-x`, `position`, `max-height`, `display`, `flex-direction`, `flex-shrink`. Override with the `properties` array. Visibility, input state, and aria attributes are always checked regardless of `properties`.

**getLatestLogs** - retrieve captured browser console logs and page errors (up to 5000 per page):

Always use this helper when inspecting browser logs. Do not attach new `page.on('console')` listeners for debugging because they only see future events and can miss logs emitted during page startup or hydration.

Uncaught errors from pages assigned directly to `state` keys also appear automatically in execute output. `getLatestLogs()` keeps the full page log history for filtering and deeper diagnosis.

Use `sinceLastCall: true` after every action to get only new logs since the previous call. The first call returns all buffered logs including pre-existing ones. Logs persist across navigations so you never miss errors from page transitions.

```js
await getLatestLogs({ page: state.page, count?, search?, sinceLastCall? })
// After every action: get only new logs
const newLogs = await getLatestLogs({ page: state.page, sinceLastCall: true })
const errors = await getLatestLogs({ page: state.page, search: /error/i, count: 50 })
const pageLogs = await getLatestLogs({ page: state.page, count: 100 })
const hydrationErrors = await getLatestLogs({ page: state.page, search: /hydration|pageerror|React/i })
```

**getCleanHTML** - get cleaned HTML from a locator or page, with search and diffing:

```js
await getCleanHTML({ locator, search?, showDiffSinceLastCall?, includeStyles? })
// Examples:
const html = await getCleanHTML({ locator: state.page.locator('body') })
const html = await getCleanHTML({ locator: state.page, search: /button/i })
const fullHtml = await getCleanHTML({ locator: state.page, showDiffSinceLastCall: false })  // disable diff
```

**Parameters:**

- `locator` - Playwright Locator or Page to get HTML from
- `search` - string/regex to filter results (returns first 10 matching lines with 5 lines context)
- `showDiffSinceLastCall` - returns diff since last call (default: `true`, but `false` when `search` is provided). Pass `false` to get full HTML.
- `includeStyles` - keep style and class attributes (default: false)

Cleans HTML automatically: removes script/style/svg/head tags, unwraps empty wrappers, removes empty elements, truncates long values. Keeps semantic attributes (`href`, `name`, `type`, `aria-*`, `data-*`).

**getPageMarkdown** - extract main page content as plain text using Mozilla Readability (same algorithm as Firefox Reader View). Strips navigation, ads, sidebars, and other clutter. Returns formatted text with title, author, and content:

```js
await getPageMarkdown({ page: state.page, search?, showDiffSinceLastCall? })
// Examples:
const content = await getPageMarkdown({ page: state.page, showDiffSinceLastCall: false })  // full article
const matches = await getPageMarkdown({ page: state.page, search: /API/i })  // search within content
```

**Output format:**

```
# Article Title

Author: John Doe | Site: example.com | Published: 2024-01-15

> Article excerpt or description

The main article content as plain text, with paragraphs preserved...
```

**Parameters:**

- `page` - Playwright Page to extract content from
- `search` - string/regex to filter content (returns first 10 matching lines with 5 lines context)
- `showDiffSinceLastCall` - returns diff since last call (default: `true`, but `false` when `search` is provided). Pass `false` to get full content.

**waitForPageLoad** - smart load detection that ignores analytics/ads:

```js
await waitForPageLoad({ page: state.page, timeout?, pollInterval?, minWait? })
// Returns: { success, readyState, pendingRequests, waitTimeMs, timedOut }
```

**getCDPSession** - send raw CDP commands:

```js
const cdp = await getCDPSession({ page: state.page })
const metrics = await cdp.send('Page.getLayoutMetrics')
```

**releasePage** - hand a tab you opened back to the user (a form to finish, a page to read). It stays open, Playwriter detaches from it, and the page counts as closed for you:

```js
await releasePage({ page: state.page })
```

**getLocatorStringForElement** - get stable Playwright selector from an element:

```js
const selector = await getLocatorStringForElement(state.page.locator('[id="submit-btn"]'))
// => "getByRole('button', { name: 'Save' })"
```

**getReactSource** - get React component source location (dev mode only):

```js
const source = await getReactSource({ locator: state.page.locator('[data-testid="submit-btn"]') })
// => { fileName, lineNumber, columnNumber, componentName }
```

**getReactComponentInfo** - get best-effort React component info for an element. Returns `null` for non-React elements and never throws just because an element was not rendered by React. Source locations are usually only available in React dev builds. Props are sanitized and truncated so functions, DOM nodes, circular refs, and huge objects do not flood the output.

```js
const info = await getReactComponentInfo({ locator: state.page.locator('[data-testid="submit-btn"]') })
// => { componentName, source, hierarchy, props } | null
```

**inspectPinnedElement** - inspect a Playwriter pinned element and print the element `outerHTML` plus React component info when available. Used by the right-click **Copy Playwriter Locator** flow.

```js
await inspectPinnedElement('https://example.com', 'globalThis.playwriterPinnedElem1')
```

**getStylesForLocator** - inspect CSS styles applied to an element, like browser DevTools "Styles" panel. Useful for debugging styling issues, finding where a CSS property is defined (file:line), and checking inherited styles. Returns selector, source location, and declarations for each matching rule. ALWAYS fetch `https://playwriter.dev/resources/styles-api.md` first with curl or webfetch tool.

```js
const styles = await getStylesForLocator({
  locator: state.page.locator('.btn'),
  cdp: await getCDPSession({ page: state.page }),
})
console.log(formatStylesAsText(styles))
```

**createDebugger** - set breakpoints, step through code, inspect variables at runtime. Useful for debugging issues that only reproduce in browser, understanding code flow, and inspecting state at specific points. Can pause on exceptions, evaluate expressions in scope, and blackbox framework code. ALWAYS fetch `https://playwriter.dev/resources/debugger-api.md` first.

```js
const cdp = await getCDPSession({ page: state.page })
const dbg = createDebugger({ cdp })
await dbg.enable()
const scripts = await dbg.listScripts({ search: 'app' })
await dbg.setBreakpoint({ file: scripts[0].url, line: 42 })
// when paused: dbg.inspectLocalVariables(), dbg.stepOver(), dbg.resume()
```

**createEditor** - view and live-edit page scripts and CSS at runtime. Edits are in-memory (persist until reload). Useful for testing quick fixes, searching page scripts with grep, and toggling debug flags. ALWAYS read `https://playwriter.dev/resources/editor-api.md` first.

```js
const cdp = await getCDPSession({ page: state.page })
const editor = createEditor({ cdp })
await editor.enable()
const matches = await editor.grep({ regex: /console\.log/ })
await editor.edit({ url: matches[0].url, oldString: 'DEBUG = false', newString: 'DEBUG = true' })
```

**screenshotWithAccessibilityLabels** - take a screenshot with Vimium-style visual labels overlaid on interactive elements. Shows labels, captures screenshot, then removes labels. The image and accessibility snapshot are automatically included in the response. Can be called multiple times to capture multiple screenshots. Use a timeout of **20 seconds** for complex pages.

This is only for **finding interactive elements** on the page. To share a screenshot with the user or save an image, use `page.screenshot()` + `resizeImageForAgent()` instead (see "taking screenshots" section below).

Prefer this for pages with grids, image galleries, maps, or complex visual layouts where spatial position matters. For simple text-heavy pages, `snapshot` with search is faster and uses fewer tokens.

```js
await screenshotWithAccessibilityLabels({ page: state.page })
// Image and accessibility snapshot are automatically included in response
// Use refs from snapshot to interact with elements
await state.page.locator('[id="submit-btn"]').click()

// Can take multiple screenshots in one execution
await screenshotWithAccessibilityLabels({ page: state.page })
await state.page.click('button')
await screenshotWithAccessibilityLabels({ page: state.page })
// Both images are included in the response
```

Labels are color-coded: yellow=links, orange=buttons, coral=inputs, pink=checkboxes, peach=sliders, salmon=menus, amber=tabs.

**resizeImageForAgent** - shrink an image so it consumes fewer tokens when read back into context. The resized image is automatically included in the response (visible to the LLM). `await resizeImageForAgent({ input: '/absolute/path/to/screenshot.png' })`. Also accepts `width`, `height`, `maxDimension`, `quality`, `format` (default: `'png'`), `output`. Alias: `resizeImage`.

**recording.start** - record the page as a video with Chrome's native recorder (**Chrome 153+**), up to 4K 60 fps. Returns a handle; keep it in `state` to stop it in a later call. No user click needed; works in every mode (extension, direct CDP, headless, cloud, remote). **Recording survives page navigation**. Auto-overlays a ghost cursor that follows mouse actions. Auto-resizes viewport to 16:9 (only shrinks, override with `aspectRatio: null`). **Set the viewport before start**: output size is fixed at start. Output is H.264 `.mp4`/`.mov`/`.mkv` (`ffmpeg` **must be on PATH**) or `codec: 'av1'` (no ffmpeg, also `.webm`). Auto-stops after 60 min and saves the file (override with `maxDurationMs`). A closed page also saves the file; the next output shows a warning. One recording per page; a recording tab cannot stream or show the live view. `audio: true` records tab audio.

For demos, use interaction methods (`locator.click()`, `page.mouse.move()`) instead of `goto()` to show realistic cursor motion.

```js
state.video = await recording.start({
  page: state.page,
  outputPath: 'demo.mp4', // relative to the session cwd
  codec: 'h264', // default. 'av1' needs no ffmpeg
  frameRate: 60, // default, max 120
  clock: 'real', // default. 'manual' records only inside wait(ms), see below
  audio: false, // default
  maxSize: 3840, // default, longest output edge. Pass 1920 for X uploads
  aspectRatio: { width: 16, height: 9 }, // default, set null to skip
  maxDurationMs: 60 * 60 * 1000, // default, set 0 to disable
})

// Recording survives navigation
await state.page.click('a')
await state.page.waitForLoadState('domcontentloaded')

await state.video.setPage(otherPage) // record another tab from now on

// Stop — save full result including executionTimestamps for createDemoVideo
state.recordingResult = await state.video.stop() // { path, duration, size, endReason, executionTimestamps }

// Lost the handle: await recording.stop({ page: state.page })
// Other: state.video.isRecording, state.video.cancel(), console.log(state.video) for elapsed time and bytes
```

**Prefer `clock: 'manual'` for demo videos.** With the default `'real'` clock every second you spend thinking is in the video. `'manual'` writes frames only inside `wait(ms)`; the page runs normally in between, so the video has no idle time:

```js
state.video = await recording.start({ page: state.page, outputPath: '/abs/demo.mp4', clock: 'manual' })
await state.page.getByRole('button', { name: 'Open' }).click()
await state.video.wait(800) // records the next 800ms, animation included
await state.video.stop()
```

Put each action and its `wait()` in the **same execute call**, or the animation is over before recording resumes. Use `wait(ms)` instead of `waitForTimeout()` when the viewer should see time pass.

**ghostCursor.show / ghostCursor.hide** - the ghost cursor overlay is always on: the extension injects it hidden on every Playwriter-attached tab, it appears on the first Playwright mouse action (click, move, wheel) and fades out after 5s idle. These methods only matter if you want to change the cursor style or temporarily hide it:

```js
await ghostCursor.show({ page: state.page, style: 'screenstudio' }) // 'minimal' (default), 'dot', 'screenstudio'
await ghostCursor.hide({ page: state.page }) // hide until next show() or hard navigation
```

**createDemoVideo** - for `clock: 'real'` recordings: speeds up idle sections (time between execute() calls) while keeping interactions at normal speed. Requires `ffmpeg`/`ffprobe`. Timestamps are tracked automatically during recording and returned by `state.video.stop()`. **Timeout**: can take 60–120+ seconds, always pass `--timeout 120000` or higher.

```js
// After stop(), save full result to state (executionTimestamps powers idle detection)
state.recordingResult = await state.video.stop()

// In a SEPARATE execute call with --timeout 120000:
const demoPath = await createDemoVideo({
  recordingPath: state.recordingResult.path,
  durationMs: state.recordingResult.duration,
  executionTimestamps: state.recordingResult.executionTimestamps,
  speed: 6, // default 6x for idle sections
})
```

## pinned elements

Users can right-click → "Copy Playwriter Locator" (works even on tabs not yet enabled; it enables them) to store elements in `globalThis.playwriterPinnedElem1` (increments for each pin). The reference is copied to clipboard:

```js
const el = await state.page.evaluateHandle(() => globalThis.playwriterPinnedElem1)
await el.click()
```

## taking screenshots

Always use `scale: 'css'` to avoid 2-4x larger images on high-DPI displays:

```js
await state.page.screenshot({ path: '/absolute/path/to/shot.png', scale: 'css' })
```

If you want to read back the image file into context, resize it first so it consumes fewer tokens:

```js
await resizeImageForAgent({ input: './shot.png' })
```

## page.evaluate

Code inside `page.evaluate()` runs in the browser - use plain JavaScript only, no TypeScript syntax. Return values and log outside (console.log inside evaluate runs in browser, not visible):

```js
const title = await state.page.evaluate(() => document.title)
console.log('Title:', title)

const info = await state.page.evaluate(() => ({
  url: location.href,
  buttons: document.querySelectorAll('button').length,
}))
console.log(info)
```

## loading files

Fill inputs with file content:

```js
const fs = require('node:fs')
const content = fs.readFileSync('./data.txt', 'utf-8')
await state.page.locator('textarea').fill(content)
```

## network interception

For scraping or reverse-engineering APIs, intercept network requests instead of scrolling DOM. Store in `state` to analyze across calls:

```js
state.requests = []
state.responses = []
state.page.on('request', (req) => {
  if (req.url().includes('/api/')) state.requests.push({ url: req.url(), method: req.method(), headers: req.headers() })
})
state.page.on('response', async (res) => {
  if (res.url().includes('/api/')) {
    try {
      state.responses.push({ url: res.url(), status: res.status(), body: await res.json() })
    } catch {}
  }
})
```

Then trigger actions (scroll, click, navigate) and analyze captured data:

```js
console.log('Captured', state.responses.length, 'API calls')
state.responses.forEach((r) => console.log(r.status, r.url.slice(0, 80)))
```

Inspect a specific response to understand schema:

```js
const resp = state.responses.find((r) => r.url.includes('users'))
console.log(JSON.stringify(resp.body, null, 2).slice(0, 2000))
```

Replay API directly (useful for pagination):

```js
const { url, headers } = state.requests.find((r) => r.url.includes('feed'))
const data = await state.page.evaluate(
  async ({ url, headers }) => {
    const res = await fetch(url, { headers })
    return res.json()
  },
  { url, headers },
)
console.log(data)
```

Clean up listeners when done: `state.page.removeAllListeners('request'); state.page.removeAllListeners('response');`

## computer use (low-level mouse/keyboard)

### clicking

```js
// Preferred: by locator (stable, auto-waits, no coordinates needed)
await state.page.locator('button[name="Submit"]').click()
await state.page.locator('text=Login').click({ button: 'right' })
await state.page.locator('text=Login').dblclick()
await state.page.getByRole('link', { name: 'Docs' }).click({ modifiers: ['Meta'] }) // cmd+click opens link in new background tab

// By coordinates (when locators aren't available, e.g. canvas, maps, custom widgets)
await state.page.mouse.click(450, 320) // left click
await state.page.mouse.click(450, 320, { button: 'right' }) // right click
await state.page.mouse.dblclick(450, 320) // double click
await state.page.mouse.click(450, 320, { clickCount: 3 }) // triple click
await state.page.mouse.click(450, 320, { modifiers: ['Shift'] }) // shift+click
```

### hover

```js
await state.page.locator('.tooltip-trigger').hover() // by locator (preferred)
await state.page.mouse.move(450, 320) // by coordinates
```

### scroll

```js
// By locator (preferred)
await state.page.locator('#footer').scrollIntoViewIfNeeded()

// By pixel (for canvas, maps, infinite scroll)
await state.page.mouse.wheel(0, 300) // scroll down 300px
await state.page.mouse.wheel(0, -300) // scroll up
await state.page.mouse.wheel(300, 0) // scroll right
await state.page.mouse.wheel(-300, 0) // scroll left

// Scroll at a specific position
await state.page.mouse.move(450, 320)
await state.page.mouse.wheel(0, 500)

// Scroll inside a container
await state.page.locator('.scrollable-list').evaluate((el) => {
  el.scrollTop += 500
})
```

### drag

```js
// By locator (preferred)
await state.page.locator('#item').dragTo(state.page.locator('#target'))

// By coordinates (for canvas, sliders, custom drag targets)
await state.page.mouse.move(100, 200)
await state.page.mouse.down()
await state.page.mouse.move(400, 500, { steps: 10 }) // steps for smooth drag
await state.page.mouse.up()
```

**Freehand drawing, annotation widgets, and canvas tools** use this same `mouse.down → move → up` pattern. If a widget expects a drawn stroke (paint tools, annotation overlays, range sliders, timeline scrubbers), always use held-mouse motion — not `mouse.click()`:

```js
// Draw a stroke across a canvas or annotation layer
await state.page.mouse.move(startX, startY)
await state.page.mouse.down()
await state.page.mouse.move(endX, endY, { steps: 15 }) // steps = smoother stroke
await state.page.mouse.up()
await state.page.waitForTimeout(500) // let the widget process the stroke
```

### key hold / release / repeat

```js
// Hold modifier while pressing another key
await state.page.keyboard.down('Shift')
await state.page.keyboard.press('ArrowDown')
await state.page.keyboard.up('Shift')

// Repeat a key
for (let i = 0; i < 5; i++) await state.page.keyboard.press('ArrowDown')
```

### resize viewport

```js
await state.page.setViewportSize({ width: 1280, height: 720 })
```

### region screenshot (zoom equivalent)

```js
await state.page.screenshot({ path: '/absolute/path/to/region.png', scale: 'css', clip: { x: 100, y: 200, width: 400, height: 300 } })
```

Prefer locator-based actions over coordinates — locators are stable across scroll/resize, auto-wait for elements, and don't require screenshot round-trips that burn ~800 image tokens per cycle.

## Ghost Browser integration

When running in [Ghost Browser](https://ghostbrowser.com/), the `chrome` object exposes APIs for multi-identity automation (identities, proxies, sessions). See `extension/src/ghost-browser-api.d.ts` for full API reference. Only works in Ghost Browser — calls fail in regular Chrome.
