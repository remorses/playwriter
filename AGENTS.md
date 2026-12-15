this is the playwriter codebase

Active plan: `plans/stealth-bench.md`. Read it before starting work.
Decisions: `plans/decisions/`. Search them before designing or refactoring.

the extension uses chrome.debugger to manage the user browser

read ./README.md for an overview of how this extension and mcp work
read playwriter/src/skill.md to understand the MCP docs (source of truth)

keep playwriter/src/skill.md token-efficient. Keep tab-group instructions brief, use the shortest clear single-word names with no spaces, and do not document the tab group options of `playwriter session update` there (only `--patchright`).

## backward compatibility

breaking changes to the WS protocol MUST never be made. publishing the extension code will never be instant, which means the extension must keep working with newer versions of the MCP and WS relay server.

Chrome Web Store review can delay an extension release by days or weeks. Users can run a new CLI, MCP or relay with an old extension during this time. CLI, MCP and relay code MUST stay compatible with older extension versions:

- never require a new extension message, command or field without a fallback
- detect missing extension features at runtime, then fall back or show a clear "update the extension" error
- ship the extension side of a feature first. Make the CLI depend on it only after the store has published that version

## architecture

- user installs the extension in chrome. we assume there is only one chrome window for now, the first opened.
- extension connects to a websocket server on port 19988. if this server is not yet open, it retries connecting in a loop
- the CLI and MCP spawn the ws server if not already listening on 19988, in background. both are thin HTTP clients of its `/cli/*` API: the relay owns sessions and their executors. shared client code lives in `playwriter/src/relay-sessions.ts` (browser discovery, session create/list/update/delete, execute)
- the server exposes /cdp/client-id which is used by playwright clients to communicate with the extension
- the extension instead connects to /extension which is used to receive cdp commands and send responses and cdp events.
- some events are treated specially for example because
  - we need to send attachedToTarget to let playwright know which pages are available
  - we need to send detachedFromTarget when we disable the extension in a tab
  - a few more events need custom handling
- tabs are identified by sessionId or targetId (CDP concepts) or tabId (chrome debugger concept only)

mcp.ts MUST never use console.log. only console.error

write code that will run on all platforms: mac, linux, windows. especially around paths handling and command execution

## development

### running MCP locally

to test the MCP server with local changes, add it to your MCP client config with tsx:

```json
{
  "mcpServers": {
    "playwriter": {
      "command": "tsx",
      "args": ["/path/to/playwriter/playwriter/src/mcp.ts"]
    }
  }
}
```

make sure you have tsx installed globally: `pnpm i -g tsx`

### running CLI locally

to test CLI changes without publishing:

```bash
 # mac/linux: kill any existing relay on 19988
 PIDS=($(lsof -ti :19988))
 if [ ${#PIDS[@]} -gt 0 ]; then kill "${PIDS[@]}"; fi
 # verify port is free (must print nothing)
 lsof -ti :19988

 # windows (powershell): kill any existing relay on 19988
 Get-NetTCPConnection -LocalPort 19988 | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }
 # verify port is free (must print nothing)
 Get-NetTCPConnection -LocalPort 19988 -ErrorAction SilentlyContinue

 tsx playwriter/src/cli.ts -s 1 -e "await page.goto('https://example.com')"
 tsx playwriter/src/cli.ts -s 1 -e "console.log(await snapshot({ page }))"
 tsx playwriter/src/cli.ts session new
 tsx playwriter/src/cli.ts -s 1 -e "await page.click('button')"
```

### reloading extension during development

after making changes to extension or playwriter code:

```bash
pnpm reload  # builds playwriter, restarts the relay daemon, builds and opens chrome://extensions
```

then click the reload button on the extension card in Chrome. the extension has a stable dev ID (`pebbngnfojnignonigcnkdilknapkgid`) so you don't need to reconfigure anything.

only when the user asks you to reload the extension, do it yourself: run `pnpm reload`, then load the `cua-driver` skill and click the `Reload` button on the Playwriter card in the Chrome `chrome://extensions` window. take a fresh window snapshot after the click and check the card shows no errors. never reload unasked.

## extension version

after EVERY change made inside extension/ folder you MUST bump the manifest.json version. then create a git tag with extension@version after committing.

Do not manually edit CHANGELOG.md files for extension changes. Always add a `playwriter` changeset for user-facing extension changes. Never skip a changeset because the files live in `extension/`.

## telemetry

anonymous usage events live in `playwriter/src/telemetry.ts` and use `@strada.sh/sdk`. add new events to the `TelemetryEvents` type and call `trackEvent()`, never `track()` directly. only the relay emits events. never send code, URLs, page content, emails, hostnames, or paths. error reporting is off on purpose.

## menu copy

menu titles say what the click does, so users discover features: `Record skill: record your clicks and typing for an agent`. keep the short feature name first (`Record skill`, `Share browser`) so docs still match. keep action toasts very short: `Copied prompt`, not a sentence.

Playwriter UI lives in two places: the in-page toolbar on attached tabs (`extension/src/toolbar/toolbar.ts`, isolated world, closed shadow root) and Chrome menus (page right-click and extension icon right-click, see the `Menus` section in `extension/src/background.ts`). keep both in sync: they share recorder and Remote control state in background.ts. never add other injected buttons to pages.

## github releases

before publishing `playwriter`, check if the playwright fork has unreleased changes. if it does, publish `@xmorse/playwright-core` first (see the fork section below):

```bash
cd playwright
LAST=$(git tag -l '@xmorse/playwright-core@*' --sort=-v:refname | head -1)
git log --oneline "$LAST"..HEAD -- packages/playwright-core/
```

also check the `patchright-playwriter` submodule. if its built version is not on npm, or it has commits since the last publish, bump the version and publish `@playwriter/patchright-core` first with `pnpm publish` (see the patchright section below). `playwriter` depends on it with `workspace:^`, so pnpm writes the local version into the published package:

```bash
VERSION=$(node -p "require('./patchright-playwriter/playwright/packages/playwright-core/package.json').version")
npm view "@playwriter/patchright-core@$VERSION" version  # empty: publish it first
```

after publishing the CLI (`playwriter` npm package), always create GitHub releases for both the CLI and the extension (if extension code changed). this is a manual step of every CLI release. `pnpm release` only builds the zip for the Chrome Web Store and never creates a GitHub release, so the extension GitHub release happens here, never skip it.

check for unreleased extension changes against the last extension **GitHub release**, not the last `extension@` tag (tags are created on every manifest bump):

```bash
LAST=$(gh release list --limit 50 --json tagName -q '[.[] | select(.tagName | startswith("extension@"))][0].tagName')
git log --oneline "$LAST"..HEAD -- extension/
```

**CLI release:**

```bash
# after changesets versioned and published the playwriter package
VERSION=$(node -p "require('./playwriter/package.json').version")
gh release create "playwriter@$VERSION" --title "playwriter@$VERSION" --latest --notes "$(cat <<'EOF'
paste changelog entries here
EOF
)"
```

**extension release** (only if extension/ changed since last extension release):

```bash
# build the extension dist for release
cd extension && PRODUCTION=true PLAYWRITER_EXTENSION_DIST=dist-release pnpm build && cd ..
rm -f playwriter-*.zip && cd extension/dist-release && zip -r ../../playwriter-$(node -p "require('../manifest.json').version").zip . && cd ../..

# create the release, uploading the zip as an asset
VERSION=$(node -p "require('./extension/manifest.json').version")
gh release create "extension@$VERSION" "playwriter-$VERSION.zip" --title "Extension $VERSION" --latest=false --notes "$(cat <<'EOF'
> [!NOTE]
> This version may not be on the Chrome Web Store yet. Store updates wait for Chrome review, which can take days.

paste changelog entries here
EOF
)"
```

always put the Chrome Web Store review note above at the top of extension release notes.

read `extension/CHANGELOG.md` entries and the `extension/` commits since the last extension GitHub release, merge them into a numbered list following the same changepub format (user-facing outcomes, sorted by relevance, no internal chores).

use `--latest=false` for extension releases so they don't override the CLI release as the "Latest" GitHub release. the CLI release should always be the latest one.

## testing

### new worktree setup

before running tests for the first time in a new worktree, run these commands from the repository root:

```bash
pnpm bootstrap
pnpm --filter playwriter build
```

`pnpm bootstrap` builds `@playwriter/patchright-core` in the `patchright-playwriter` submodule (`pnpm patchright:build`: clones Playwright, applies patches, needs npm, takes a few minutes), generates Playwright's injected sources and builds the local `@xmorse/playwright-core` fork. the playwriter build then creates client bundles used by the extension test build.

do not run only `pnpm playwright:build` in a fresh worktree. it needs `pnpm install` and the patchright build first. missing setup causes errors such as `Cannot find module 'esbuild'`, or unresolved `playwriter/dist/ghost-cursor-client.js?raw` and `playwriter/dist/bippy.js?raw` imports.

```bash
pnpm test              # run all tests (takes ~90 seconds)
pnpm test -t "screenshot"  # run specific test by name
pnpm test:watch        # watch mode
```

tests run against a real Chrome instance with the extension loaded.

the test script passes `-u` to update inline snapshots automatically.

### test setup

tests use these utilities from `test-utils.ts`:

```ts
// setup browser with extension loaded + relay server
const testCtx = await setupTestContext({
  port: 19987,
  tempDirPrefix: 'pw-test-',
  toggleExtension: true, // creates initial page with extension enabled
})

// get extension service worker to call extension functions
const serviceWorker = await getExtensionServiceWorker(testCtx.browserContext)

// toggle extension on current tab
await serviceWorker.evaluate(async () => {
  await globalThis.toggleExtensionForActiveTab()
})

// cleanup after tests
await cleanupTestContext(testCtx, cleanup)
```

to test MCP tools, create an MCP client:

```ts
import { createMCPClient } from './mcp-client.js'

const { client, cleanup } = await createMCPClient({ port: 19987 })
const result = await client.callTool({
  name: 'execute',
  arguments: { code: 'await page.goto("https://example.com")' },
})
```

### adding tests

tests live in `playwriter/src/*.test.ts`. add new tests to existing describe blocks or create new test files.

each test should reset the extension connection. NEVER call `browser.close()` in tests.

remember: toggling extension on a tab adds it to available pages. if you toggle then call `context.newPage()`, you'll have 2 pages.

IMPORTANT: set bash timeout to at least 300000ms (5 minutes) when running `pnpm test`

to debug test failures, inspect the relay server log file. during tests, logs are written to `./relay-server.log` in the playwriter folder (not the system temp directory). contains extension, MCP and WS server logs with all CDP events.

## project structure

extension/ contains the chrome extension code. you need to run `pnpm build` to make it ready to be loaded in chrome. the extension folder chrome will use is extension/dist

when I ask you to release extension run package.json release script

playwriter contains the ws server and MCP code. also the tests for the mcp are there. playwriter/src/skill.md is the source of truth for MCP docs - edit that file to update agent instructions. the build script generates playwriter/dist/prompt.md from skill.md, stripping CLI-only sections.

playwriter/src/resource.md is for more generic knowledge about playwright that the agent can use when necessary, for things like best practices for selecting locators on the page

website/public/resources/ and website/public/SKILL.md are auto-generated by `playwriter/scripts/build-resources.ts` during `pnpm build`. DO NOT edit these files manually - edit the source files instead (e.g. `debugger-examples.ts`, `editor-examples.ts`, `styles-examples.ts`, `playwriter/src/skill.md`)

skills/playwriter/SKILL.md is a lightweight stub that tells agents to run `playwriter skill` for full, up-to-date instructions.

## CDP docs

here are some commands you can run to fetch docs about CDP domains (events and commands namespaces)

```
curl -sL https://raw.githubusercontent.com/ChromeDevTools/devtools-protocol/master/pdl/domains/Target.pdl # manage “targets”: pages, iframes, workers, etc., and attach/detach sessions
curl -sL https://raw.githubusercontent.com/ChromeDevTools/devtools-protocol/master/pdl/domains/Browser.pdl # top-level browser control: version info, window management, permission settings, etc.
curl -sL https://raw.githubusercontent.com/ChromeDevTools/devtools-protocol/master/pdl/domains/Page.pdl # navigate, reload, screenshot, PDF, frame management, dialogs, and page lifecycle events.
curl -sL https://raw.githubusercontent.com/ChromeDevTools/devtools-protocol/master/pdl/domains/Emulation.pdl # emulate device metrics, viewport, timezone, locale, geolocation, media type, CPU, etc.
```

you can list other files in that folder on github to read more if you need to control things like DOM, performance, etc

## Browser Use Cloud API docs

cloud browser sessions use the Browser Use hosted Chromium API. before editing cloud browser code (`cloud-client.ts`, `cloud-api.ts`, `browser-use.ts`, or cloud-related CLI commands), read the relevant docs:

- LLM-optimized full docs: https://docs.browser-use.com/cloud/llms-full.txt
- OpenAPI spec: https://docs.browser-use.com/openapi/v3.json

our typed client lives in `website/src/lib/browser-use.ts` and only uses the `/browsers` endpoints (create, get, stop, list). we do not use the agent/sessions endpoints; we connect via CDP directly.

## D1 query optimization

D1 queries are slow, especially writes. minimize the number of D1 round trips in every code path. use `db.batch()` to combine multiple reads or writes into a single round trip wherever possible. never add a separate D1 write when you can piggyback it onto an existing batch call.

when reviewing or writing cloud-api, scheduled, or any website code that touches D1:
- count the number of D1 round trips per request and document them in comments
- prefer batching N statements into 1 `db.batch()` call over N individual queries
- if adding a new column/field that needs updating, find an existing write to batch it with instead of adding a new one

## changesets

**Always add a changeset before committing** any fix or feature. Same commit as the code. Never wait to be asked.

Use `playwriter` for CLI, MCP, website, and extension user-facing changes. Use `@xmorse/playwright-core` when the fork API or behaviour changes. Do not list private packages such as `mcp-extension`.

Use `patch` for fixes and `minor` for new features. Do not edit CHANGELOG.md. Do not bump public package versions by hand.

Before adding a changeset, run `gh issue list --state all --limit 20` and reference a matching issue with `Fixes #123` on its own line when the change fixes one.

If a change touches extension code, still bump `extension/manifest.json`.

## debugging playwriter mcp issues

sometimes the user will ask you to debug an mcp issue. to do this you may want to add logs to the mcp and server. to do this you will also need to restart the server so we use the latest code. restarting the mcp yourself is not possible. instead you will need to ask the user to do it or write a test case, where the mcp can be reloaded. also making changes in the extension will not work. you will have to write a test case for that to work. you can ask the user to reconnect these too. for reloading the extension you can run the `pnpm build` script and do `osascript -e 'tell application "Google Chrome" to open location "chrome://extensions/?id=pebbngnfojnignonigcnkdilknapkgid"'` to make it easier for the user to reload it

if the problem was in the ws server you can restart that yourself killing process listening on 19988 and sending a new mcp call.

# playwright fork submodule (@xmorse/playwright-core)

we maintain a fork of playwright-core at `./playwright` as a git submodule. this allows us to expose frame-level CDP access (targetId/sessionId) that upstream playwright doesn't provide.

ALWAYS think first whether a feature or fix is cleaner as a change to the Playwright fork: a new option or method on the real Playwright API (for example `context.newPage({ ... })`) instead of a parallel playwriter helper, wrapper, or workaround around Playwright. prefer the fork when it gives a simpler API or a more elegant architecture. remember the cost: the same change must go to `patchright-playwriter`, and both packages publish before `playwriter`.

relevant files are located in paths like playwright/packages/playwright-core/src/client/page.ts

ignore everything that is outside of playwright/packages/playwright-core in the playwright submodule, it is unused

EVERY update to playwright code that changes its api or behaviour MUST be followed by a changeset for `@xmorse/playwright-core`. on release of the playwriter package then the playwright-core package must be released first, always using `pnpm publish` command. no need to update version in playwriter package.json because we use the :workspace version.

### adding or updating @xmorse/playwright-core public APIs

`types.d.ts` is **generated** — never edit it directly. the generation pipeline is:

```
playwright/docs/src/api/class-*.md          ← markdown doc entries (source of truth)
playwright/utils/generate_types/overrides.d.ts  ← complex type overrides & standalone type exports
         ↓
playwright/utils/generate_types/index.js    ← generator script
         ↓
playwright/packages/playwright-core/types/types.d.ts   ← generated output
playwright/packages/playwright-client/types/types.d.ts  ← generated output
```

if you add runtime code (a new method, property, or type) to the fork without updating the type generation inputs, the API will work at runtime but TypeScript consumers won't see it — `pnpm typecheck` in playwriter will fail.

**full checklist for adding a new API (in order):**

1. **implement the runtime code**
   - client side: `playwright/packages/playwright-core/src/client/*.ts`
   - server side (if needed): `playwright/packages/playwright-core/src/server/*.ts`
   - protocol (if it crosses the channel): `playwright/packages/protocol/spec/*.yml` + dispatchers, then `node playwright/utils/generate_channels.js` (regenerates channels.d.ts and validator.ts)

2. **add a doc entry in the markdown** — this is what the type generator reads
   - methods: `playwright/docs/src/api/class-page.md`, `class-browsercontext.md`, `class-locator.md`, etc.
   - format examples:
     ```md
     ## async method: BrowserContext.getExistingCDPSession
     * since: v1.59
     * langs: js
     - returns: <[CDPSession]>

     Description of what the method does.

     ### param: BrowserContext.getExistingCDPSession.page
     * since: v1.59
     - `page` <[Page]|[Frame]>

     Parameter description.
     ```
     ```md
     ## property: Page.onMouseAction
     * since: v1.59
     * langs: js
     - type: <[null]|[function]\([MouseActionEvent]\):[Promise]<[void]>>

     Property description.
     ```
     ```md
     ## method: Locator.selector
     * since: v1.59
     * langs: js
     - returns: <[string]>

     Method description.
     ```
   - use `* langs: js` for JS/TS-only APIs (skips Java/Python/C# generation)

3. **add type overrides if needed** — `playwright/utils/generate_types/overrides.d.ts`
   - REQUIRED for: standalone exported types (e.g. `export type MouseActionEvent = {...}`), complex generics, function overloads
   - the generator validates that every method/property in overrides.d.ts has a matching doc entry in the markdown — if you add an override without a doc entry, generation fails with `Unknown override method`
   - standalone type aliases (`export type Foo = {...}`) do NOT need a doc entry, only interface members do

4. **regenerate types.d.ts**
   ```bash
   node playwright/utils/generate_types/index.js
   ```

5. **rebuild playwright-core**
   ```bash
   pnpm playwright:build  # ~0.5s
   ```

6. **add a changeset** for `@xmorse/playwright-core` describing the public API or behavior change

7. **verify** — run `pnpm typecheck` in the `playwriter/` package to confirm zero errors

### submodule setup

the playwright submodule should always stay on branch `playwriter`. never switch to main or other branches.

```bash
# check current branch
cd playwright && git branch

# if not on playwriter branch
git checkout playwriter
```

### bootstrapping the repo

after cloning this repo, run bootstrap to set up the playwright submodule:

```bash
pnpm bootstrap
```

this does:

1. `git submodule update --init` - init the playwright submodule
2. `pnpm install` - install deps and link workspace packages
3. `node playwright/packages/playwright-core/build.mjs` - generate injected scripts and bundle lib/ (~0.5s)

### rebuilding after changes

after modifying playwright-core source:

```bash
pnpm playwright:build  # ~0.5s
```

### how the simplified build works

the fork is upstream Playwright **1.64.1** (the same version `patchright-playwriter` builds), so both packages ship the same `types.d.ts`.

upstream builds the whole monorepo with `utils/build/build.js`. `playwright/packages/playwright-core/build.mjs` runs only the playwright-core part of it:

```
utils/generate_injected.js     → src/generated/*Source.ts (injected scripts)
src/bootstrap.ts, entry/*, …   → lib/*.js (per file)
src/utilsBundle.ts             → lib/utilsBundle.js   (all npm deps bundled)
src/coreBundle.ts              → lib/coreBundle.js    (everything else, npm imports go through utilsBundle)
```

npm deps are `devDependencies` of `@xmorse/playwright-core` (versions from upstream root package.json), bundled like upstream, so the published package has no runtime deps. bare imports resolve from `playwright/packages/playwright-core/node_modules`.

|              | upstream | ours    |
| ------------ | -------- | ------- |
| build time   | minutes  | ~0.5s   |
| dependencies | 0        | 0       |
| trace-viewer | built    | skipped |

### key source files

- `playwright/packages/playwright-core/src/server/chromium/` - chromium CDP implementation
- `playwright/packages/playwright-core/src/server/chromium/crConnection.ts` - CDP websocket connection
- `playwright/packages/playwright-core/src/server/chromium/crBrowser.ts` - browser and page discovery
- `playwright/packages/playwright-core/src/server/chromium/chromium.ts` - connectOverCDP implementation

## ./claude-extension

ignore ./claude-extension. this is the source code of the Claude Chrome extension. used to reverse engineer new methods and tools to extract and control the page

## reading playwriter logs

you can find the logfile for playwriter executing `playwriter logfile`. read that then to understand issues happening and debug them

`playwriter logfile` also logs a jsonl file with all CDP commands and events being sent between extension, cli, mcp and relay. the cdp log is a jsonl file (one json object per line). you can use jq to process and read it efficiently. for example, list direction + method:

```bash
jq -r '.direction + "\t" + (.message.method // "response")' ~/.playwriter/cdp.jsonl | uniq -c
```

## testing iframe behaviour with snapshots and out of process frames

iframes are a complex feature in CDP and playwriter. to test a real world scenario follow the document ./docs/framer-iframe-snapshot-guide.md manually. using global playwriter cli. restarting relay killing port 19988 first.

do this when user asks to try framer iframes.

# patchright-playwriter fork (@playwriter/patchright-core)

we maintain https://github.com/remorses/patchright-playwriter, the `./patchright-playwriter` submodule. it produces `@playwriter/patchright-core`: patchright's patches plus our playwriter extensions. `playwriter` uses it for `--patchright` sessions and depends on it with `workspace:^`. the built package is `patchright-playwriter/playwright/packages/playwright-core` (gitignored there, made by `pnpm patchright:build`).

read its `AGENTS.md` for full build, publish, and sync instructions. commit and push submodule changes there first, then commit the submodule pointer here.

## applying new playwright fork changes to patchright-playwriter

when we add features or fixes to our playwright fork (the `./playwright` submodule in this repo), those same changes need to be applied to the patchright-playwriter fork so `@playwriter/patchright-core` stays in sync.

1. find the last sync date by checking the patchright-playwriter repo's `playwriter.patch` header or commit history:
```bash
cd patchright-playwriter
git log --oneline -5
```

2. in this repo, generate a diff of new changes since that date:
```bash
cd playwright
BASE=$(git merge-base HEAD upstream/main)
git log --oneline $BASE..HEAD -- packages/playwright-core/src/ | head -20
# generate the full diff
git diff $BASE..HEAD -- packages/playwright-core/src/ > /tmp/playwriter-changes.patch
```

3. in the patchright-playwriter repo, rebuild from scratch then apply:
```bash
cd patchright-playwriter
bash utils/rebuild_local_package.sh
cd playwright
git apply --reject /tmp/playwriter-changes.patch
# resolve .rej files if any, then regenerate playwriter.patch
```

4. regenerate the playwriter.patch:
```bash
cd playwright
git log --oneline | head -5  # find the patchright-patches commit hash
git diff <patchright-commit>..HEAD > ../playwriter.patch
cd .. && git add playwriter.patch && git commit -m 'update playwriter.patch with latest changes'
```
