/**
 * Integration tests for per-session tab group names.
 * - `session new --tab-group` puts tabs created by that session in a custom group.
 * - Manually toggled tabs stay in the default 'playwriter' group.
 * - `/cli/session/update` renames the group and moves its tabs.
 */

import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import dedent from 'string-dedent'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import {
  setupTestContext,
  cleanupTestContext,
  getExtensionServiceWorker,
  type TestContext,
  js,
} from './test-utils.js'
import { startPlayWriterCDPRelayServer } from './cdp-relay.js'
import { chromium } from '@xmorse/playwright-core'
import { getCdpUrl } from './utils.js'
import './test-declarations.js'

const TEST_PORT = 19972
const SERVER_URL = `http://127.0.0.1:${TEST_PORT}`
const JSON_HEADERS = { 'Content-Type': 'application/json' }

type GroupSnapshot = Array<{ title: string | undefined; color: string; tabCount: number }>

describe('Session tab groups', () => {
  let testCtx: TestContext | null = null

  beforeAll(async () => {
    testCtx = await setupTestContext({ port: TEST_PORT, tempDirPrefix: 'pw-tabgroups-', toggleExtension: true })
  }, 600000)

  afterAll(async () => {
    await cleanupTestContext(testCtx, null)
    testCtx = null
  })

  const executeCli = async ({ sessionId, code }: { sessionId: string; code: string }) => {
    const response = await fetch(`${SERVER_URL}/cli/execute`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ sessionId, code }),
    })
    return (await response.json()) as { text: string; isError: boolean }
  }

  const readGroups = async (): Promise<GroupSnapshot> => {
    const serviceWorker = await getExtensionServiceWorker(testCtx!.browserContext)
    return await serviceWorker.evaluate(async () => {
      const groups = await chrome.tabGroups.query({})
      const snapshots: Array<{ title: string | undefined; color: string; tabCount: number }> = []
      for (const group of groups) {
        const tabs = await chrome.tabs.query({ groupId: group.id })
        snapshots.push({ title: group.title, color: group.color, tabCount: tabs.length })
      }
      return snapshots.sort((a, b) => (a.title || '').localeCompare(b.title || ''))
    })
  }

  const waitForGroups = async (predicate: (groups: GroupSnapshot) => boolean): Promise<GroupSnapshot> => {
    let groups: GroupSnapshot = []
    for (let attempt = 0; attempt < 50; attempt++) {
      groups = await readGroups()
      if (predicate(groups)) {
        return groups
      }
      await new Promise((r) => {
        setTimeout(r, 200)
      })
    }
    return groups
  }

  it('puts session tabs in a custom group while toggled tabs stay in the default one', async () => {
    const createResponse = await fetch(`${SERVER_URL}/cli/session/new`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ tabGroup: 'agent-red' }),
    })
    const created = (await createResponse.json()) as { id: string; tabGroup?: string | null }
    expect(created.tabGroup).toBe('agent-red')

    const result = await executeCli({
      sessionId: created.id,
      code: js`
        state.groupPage = await context.newPage();
        await state.groupPage.goto('about:blank');
        return context.pages().length;
      `,
    })
    expect(result.isError).toBeFalsy()

    const groups = await waitForGroups((g) => {
      return g.some((group) => group.title === 'agent-red' && group.tabCount >= 1)
    })
    const titles = groups.map((g) => g.title)
    expect(titles).toContain('agent-red')
    expect(titles).toContain('playwriter')
    const customGroup = groups.find((g) => g.title === 'agent-red')!
    expect(customGroup.tabCount).toBe(1)
    expect(customGroup.color).not.toBe('green')

    // The extension tracks the group title per tab (source of truth for sync)
    const serviceWorker = await getExtensionServiceWorker(testCtx!.browserContext)
    const groupTitles = await serviceWorker.evaluate(() => {
      const state = globalThis.getExtensionState()
      return Array.from(state.tabs.values())
        .map((tab) => tab.groupTitle || 'playwriter')
        .sort()
    })
    expect(groupTitles).toMatchInlineSnapshot(`
      [
        "agent-red",
        "playwriter",
      ]
    `)
  }, 60000)

  it('renames the session group via /cli/session/update and keeps it for new tabs', async () => {
    const listResponse = await fetch(`${SERVER_URL}/cli/sessions`)
    const { sessions } = (await listResponse.json()) as { sessions: Array<{ id: string; tabGroup: string | null }> }
    const session = sessions.find((s) => s.tabGroup === 'agent-red')
    expect(session).toBeTruthy()

    const updateResponse = await fetch(`${SERVER_URL}/cli/session/update`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ sessionId: session!.id, tabGroup: 'agent-blue' }),
    })
    const updated = (await updateResponse.json()) as {
      success: boolean
      tabGroup: string
      movedTabs: number
      warning?: string
    }
    expect(updated.success).toBe(true)
    expect(updated.tabGroup).toBe('agent-blue')
    expect(updated.warning).toBeUndefined()
    expect(updated.movedTabs).toBe(1)

    const renamedGroups = await waitForGroups((g) => {
      return g.some((group) => group.title === 'agent-blue') && !g.some((group) => group.title === 'agent-red')
    })
    expect(renamedGroups.map((g) => g.title)).toContain('agent-blue')
    expect(renamedGroups.map((g) => g.title)).not.toContain('agent-red')

    // New tabs created after the rename join the renamed group without a reconnect
    const result = await executeCli({
      sessionId: session!.id,
      code: js`
        state.secondGroupPage = await context.newPage();
        await state.secondGroupPage.goto('about:blank');
        return context.pages().length;
      `,
    })
    expect(result.isError).toBeFalsy()

    const finalGroups = await waitForGroups((g) => {
      return g.some((group) => group.title === 'agent-blue' && group.tabCount === 2)
    })
    expect(finalGroups.find((g) => g.title === 'agent-blue')?.tabCount).toBe(2)

    // Session tab group survives in session list
    const finalList = await fetch(`${SERVER_URL}/cli/sessions`)
    const finalSessions = (await finalList.json()) as { sessions: Array<{ id: string; tabGroup: string | null }> }
    expect(finalSessions.sessions.find((s) => s.id === session!.id)?.tabGroup).toBe('agent-blue')

    // Cleanup: close session pages and delete the session
    await executeCli({
      sessionId: session!.id,
      code: js`
        await state.groupPage.close();
        await state.secondGroupPage.close();
        delete state.groupPage;
        delete state.secondGroupPage;
      `,
    })
    await fetch(`${SERVER_URL}/cli/session/delete`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ sessionId: session!.id }),
    })
  }, 60000)

  it('renaming a default-group session moves only its own tabs, not toggled ones', async () => {
    // Session created WITHOUT --tab-group: its tabs share the default
    // 'playwriter' group with the manually toggled tab from setup.
    const createResponse = await fetch(`${SERVER_URL}/cli/session/new`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({}),
    })
    const created = (await createResponse.json()) as { id: string }

    const result = await executeCli({
      sessionId: created.id,
      code: js`
        state.defaultGroupPage = await context.newPage();
        await state.defaultGroupPage.goto('about:blank');
        return context.pages().length;
      `,
    })
    expect(result.isError).toBeFalsy()

    await waitForGroups((g) => {
      return g.some((group) => group.title === 'playwriter' && group.tabCount >= 2)
    })

    const updateResponse = await fetch(`${SERVER_URL}/cli/session/update`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ sessionId: created.id, tabGroup: 'agent-default-rename' }),
    })
    const updated = (await updateResponse.json()) as { success: boolean; movedTabs: number; warning?: string }
    expect(updated.success).toBe(true)
    expect(updated.warning).toBeUndefined()
    // Only the session-created tab moves — the manually toggled tab is not stolen
    expect(updated.movedTabs).toBe(1)

    const groups = await waitForGroups((g) => {
      return g.some((group) => group.title === 'agent-default-rename' && group.tabCount === 1)
    })
    expect(groups.find((g) => g.title === 'agent-default-rename')?.tabCount).toBe(1)
    expect(groups.find((g) => g.title === 'playwriter')?.tabCount).toBe(1)

    await executeCli({
      sessionId: created.id,
      code: js`
        await state.defaultGroupPage.close();
        delete state.defaultGroupPage;
      `,
    })
    await fetch(`${SERVER_URL}/cli/session/delete`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ sessionId: created.id }),
    })
  }, 60000)

  it('supports an explicit tab group color on creation and color-only updates', async () => {
    const createResponse = await fetch(`${SERVER_URL}/cli/session/new`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ tabGroup: 'agent-colored', tabGroupColor: 'orange' }),
    })
    const created = (await createResponse.json()) as { id: string; tabGroup?: string | null; tabGroupColor?: string | null }
    expect(created.tabGroup).toBe('agent-colored')
    expect(created.tabGroupColor).toBe('orange')

    const result = await executeCli({
      sessionId: created.id,
      code: js`
        state.coloredPage = await context.newPage();
        await state.coloredPage.goto('about:blank');
        return context.pages().length;
      `,
    })
    expect(result.isError).toBeFalsy()

    const groups = await waitForGroups((g) => {
      return g.some((group) => group.title === 'agent-colored' && group.tabCount === 1)
    })
    expect(groups.find((g) => g.title === 'agent-colored')?.color).toBe('orange')

    // Color-only update: name stays, group recolors
    const updateResponse = await fetch(`${SERVER_URL}/cli/session/update`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ sessionId: created.id, tabGroupColor: 'pink' }),
    })
    const updated = (await updateResponse.json()) as {
      success: boolean
      tabGroup: string
      tabGroupColor?: string
      warning?: string
    }
    expect(updated.success).toBe(true)
    expect(updated.warning).toBeUndefined()
    expect(updated.tabGroup).toBe('agent-colored')
    expect(updated.tabGroupColor).toBe('pink')

    const recolored = await waitForGroups((g) => {
      return g.some((group) => group.title === 'agent-colored' && group.color === 'pink')
    })
    expect(recolored.find((g) => g.title === 'agent-colored')?.color).toBe('pink')

    await executeCli({
      sessionId: created.id,
      code: js`
        await state.coloredPage.close();
        delete state.coloredPage;
      `,
    })
    await fetch(`${SERVER_URL}/cli/session/delete`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ sessionId: created.id }),
    })
  }, 60000)

  it('recolors the default playwriter group via a color-only update', async () => {
    // Session on the default group; the manually toggled tab shares that group.
    const createResponse = await fetch(`${SERVER_URL}/cli/session/new`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({}),
    })
    const created = (await createResponse.json()) as { id: string }

    const result = await executeCli({
      sessionId: created.id,
      code: js`
        state.defaultColorPage = await context.newPage();
        await state.defaultColorPage.goto('about:blank');
        return context.pages().length;
      `,
    })
    expect(result.isError).toBeFalsy()

    await waitForGroups((g) => {
      return g.some((group) => group.title === 'playwriter' && group.tabCount >= 2)
    })

    const updateResponse = await fetch(`${SERVER_URL}/cli/session/update`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ sessionId: created.id, tabGroupColor: 'cyan' }),
    })
    const updated = (await updateResponse.json()) as { success: boolean; tabGroup: string; warning?: string }
    expect(updated.success).toBe(true)
    expect(updated.warning).toBeUndefined()
    expect(updated.tabGroup).toBe('playwriter')

    // The whole default group (session tab + toggled tab) turns cyan
    const recolored = await waitForGroups((g) => {
      return g.some((group) => group.title === 'playwriter' && group.color === 'cyan')
    })
    const defaultGroup = recolored.find((g) => g.title === 'playwriter')
    expect(defaultGroup?.color).toBe('cyan')
    expect(defaultGroup?.tabCount).toBe(2)

    await executeCli({
      sessionId: created.id,
      code: js`
        await state.defaultColorPage.close();
        delete state.defaultColorPage;
      `,
    })
    await fetch(`${SERVER_URL}/cli/session/delete`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ sessionId: created.id }),
    })
  }, 60000)

  it('a session without --tab-group uses the default group, not an existing custom one', async () => {
    const newSession = async (body: { tabGroup?: string }) => {
      const response = await fetch(`${SERVER_URL}/cli/session/new`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify(body),
      })
      return ((await response.json()) as { id: string }).id
    }
    const custom = await newSession({ tabGroup: 'agent-iso' })
    const plain = await newSession({})

    const created = await executeCli({
      sessionId: custom,
      code: js`
        state.isoA = await context.newPage();
        state.isoB = await context.newPage();
      `,
    })
    expect(created.isError).toBeFalsy()
    await waitForGroups((g) => g.some((group) => group.title === 'agent-iso' && group.tabCount === 2))

    const plainResult = await executeCli({
      sessionId: plain,
      code: js`
        state.plainPage = await context.newPage();
        await state.plainPage.goto('about:blank');
      `,
    })
    expect(plainResult.isError).toBeFalsy()

    const groups = await waitForGroups((g) => g.some((group) => group.title === 'playwriter' && group.tabCount === 2))
    expect(groups.find((g) => g.title === 'agent-iso')?.tabCount).toBe(2)
    expect(groups.find((g) => g.title === 'playwriter')?.tabCount).toBe(2)
    const serviceWorker = await getExtensionServiceWorker(testCtx!.browserContext)
    const titles = await serviceWorker.evaluate(() => {
      return Array.from(globalThis.getExtensionState().tabs.values())
        .map((tab) => tab.groupTitle || 'playwriter')
        .sort()
    })
    expect(titles).toMatchInlineSnapshot(`
      [
        "agent-iso",
        "agent-iso",
        "playwriter",
        "playwriter",
      ]
    `)

    for (const sessionId of [custom, plain]) {
      await fetch(`${SERVER_URL}/cli/session/delete`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ sessionId, closeCreatedTabs: true }),
      })
    }
  }, 60000)

  it('deleting a session with closeCreatedTabs closes only its own tabs, not same-group tabs of other sessions', async () => {
    const newSession = async () => {
      const response = await fetch(`${SERVER_URL}/cli/session/new`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ tabGroup: 'agent-shared' }),
      })
      return ((await response.json()) as { id: string }).id
    }
    const first = await newSession()
    const second = await newSession()

    for (const sessionId of [first, second]) {
      const result = await executeCli({
        sessionId,
        code: js`
          state.ownPage = await context.newPage();
          await state.ownPage.goto('about:blank');
          state.popup = await Promise.all([
            state.ownPage.waitForEvent('popup'),
            state.ownPage.evaluate(() => { window.open('about:blank') }),
          ]).then(([popup]) => popup);
        `,
      })
      expect(result.isError).toBeFalsy()
    }
    const before = await waitForGroups((g) => g.some((group) => group.title === 'agent-shared' && group.tabCount === 4))
    expect(before.find((g) => g.title === 'agent-shared')?.tabCount).toBe(4)

    // a key from an older relay start closes only that start's tabs, never the live session with the same id
    const staleResponse = await fetch(`${SERVER_URL}/cli/session/delete`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ sessionId: first, closeCreatedTabs: true, ownershipKey: `old-relay:${first}` }),
    })
    expect(await staleResponse.json()).toEqual({ success: true, closedTabs: 0 })
    expect((await readGroups()).find((g) => g.title === 'agent-shared')?.tabCount).toBe(4)

    const deleteResponse = await fetch(`${SERVER_URL}/cli/session/delete`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ sessionId: first, closeCreatedTabs: true }),
    })
    expect(await deleteResponse.json()).toEqual({ success: true, closedTabs: 2 })

    // first session's tab and its popup are closed, second session's two tabs stay
    const groups = await waitForGroups((g) => g.find((group) => group.title === 'agent-shared')?.tabCount === 2)
    expect(groups.find((g) => g.title === 'agent-shared')?.tabCount).toBe(2)
    const survivors = await executeCli({
      sessionId: second,
      code: js`
        return [state.ownPage.isClosed(), state.popup.isClosed()];
      `,
    })
    expect(survivors.text).toMatchInlineSnapshot(`"[return value] [ false, false ]"`)

    await fetch(`${SERVER_URL}/cli/session/delete`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ sessionId: second, closeCreatedTabs: true }),
    })
    const cleaned = await waitForGroups((g) => !g.some((group) => group.title === 'agent-shared'))
    expect(cleaned.some((g) => g.title === 'agent-shared')).toBe(false)
  }, 60000)

  it('a named idle session outlives disconnects, is reused by name, keeps its tabs private and closes only library tabs when idle', async () => {
    const newNamedSession = async () => {
      const response = await fetch(`${SERVER_URL}/cli/session/new`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ client: 'sdk', name: 'idle-test', idleTimeoutMs: 3000, tabGroup: 'agent-idle' }),
      })
      return (await response.json()) as { id: string; idleTimeoutMs?: number; reused?: boolean }
    }
    const connect = (sessionId: string) => {
      return chromium.connectOverCDP(getCdpUrl({ port: TEST_PORT, sessionId, tabGroup: 'agent-idle' }))
    }

    const first = await newNamedSession()
    const firstBrowser = await connect(first.id)
    const page = await firstBrowser.contexts()[0].newPage()
    await page.goto('about:blank')
    await page.evaluate(() => {
      document.title = 'idle-tab'
      document.body.innerHTML =
        '<a href="about:blank#user" target="_blank" style="display:block;width:200px;height:200px">open</a>'
    })
    // a popup the library opens belongs to it and closes with it
    await Promise.all([page.waitForEvent('popup'), page.evaluate(() => window.open('about:blank#lib'))])
    await firstBrowser.close()

    // the user clicks a target=_blank link between runs: that tab must stay open
    const serviceWorker = await getExtensionServiceWorker(testCtx!.browserContext)
    await serviceWorker.evaluate(async () => {
      const [tab] = await chrome.tabs.query({ title: 'idle-tab' })
      for (const type of ['mousePressed', 'mouseReleased'] as const) {
        await chrome.debugger.sendCommand({ tabId: tab.id! }, 'Input.dispatchMouseEvent', {
          type,
          x: 50,
          y: 50,
          button: 'left',
          clickCount: 1,
        })
      }
    })
    // the popup must be attached before the next run connects, else it counts as a library tab
    for (let attempt = 0; attempt < 50; attempt++) {
      const connected = await serviceWorker.evaluate(() => {
        return [...globalThis.getExtensionState().tabs.values()].filter((tab) => {
          return tab.groupTitle === 'agent-idle' && tab.state === 'connected'
        }).length
      })
      if (connected === 3) break
      await new Promise((resolve) => setTimeout(resolve, 100))
    }

    // the next process gets the same session and still finds the tab
    const second = await newNamedSession()
    const secondBrowser = await connect(second.id)
    const titles = await Promise.all(secondBrowser.contexts()[0].pages().map((p) => p.title()))

    const otherSession = await fetch(`${SERVER_URL}/cli/session/new`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ tabGroup: 'agent-other' }),
    }).then(async (response) => ((await response.json()) as { id: string }).id)
    const otherTitles = await executeCli({
      sessionId: otherSession,
      code: js`return JSON.stringify(await Promise.all(context.pages().map((p) => p.title())))`,
    })
    await secondBrowser.close()

    expect({
      sameSession: second.id === first.id,
      idleTimeoutMs: first.idleTimeoutMs,
      reused: [first.reused, second.reused],
      seenByReuse: titles.includes('idle-tab'),
      seenByOtherSession: otherTitles.text.includes('idle-tab'),
    }).toMatchInlineSnapshot(`
      {
        "idleTimeoutMs": 3000,
        "reused": [
          false,
          true,
        ],
        "sameSession": true,
        "seenByOtherSession": false,
        "seenByReuse": true,
      }
    `)

    await waitForGroups((g) => g.find((group) => group.title === 'agent-idle')?.tabCount === 1)
    const leftUrls = await serviceWorker.evaluate(async () => {
      const [group] = await chrome.tabGroups.query({ title: 'agent-idle' })
      const tabs = group ? await chrome.tabs.query({ groupId: group.id }) : []
      return tabs.map((tab) => tab.url)
    })
    expect(leftUrls).toEqual(['about:blank#user'])
    const { sessions } = (await fetch(`${SERVER_URL}/cli/sessions`).then((r) => r.json())) as { sessions: Array<{ id: string }> }
    expect(sessions.some((s) => s.id === first.id)).toBe(false)

    await serviceWorker.evaluate(async () => {
      const [group] = await chrome.tabGroups.query({ title: 'agent-idle' })
      const tabs = group ? await chrome.tabs.query({ groupId: group.id }) : []
      await Promise.all(tabs.map((tab) => chrome.tabs.remove(tab.id!)))
    })

    await fetch(`${SERVER_URL}/cli/session/delete`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ sessionId: otherSession, closeCreatedTabs: true }),
    })
  }, 60000)

  it('context.newPage({ idleTimeoutMs }) closes the tab once the session was idle that long, unless handed off', async () => {
    const sessionId = await fetch(`${SERVER_URL}/cli/session/new`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ tabGroup: 'agent-idle-page' }),
    }).then(async (response) => ((await response.json()) as { id: string }).id)
    const opened = await executeCli({
      sessionId,
      code: js`
        state.idle = await context.newPage({ idleTimeoutMs: 1000 });
        state.kept = await context.newPage();
        state.handedOff = await context.newPage({ idleTimeoutMs: 1000 });
        await state.handedOff.setContent('<p>sign in</p>');
        await handoff({ page: state.handedOff, message: 'Sign in' });
      `,
    })
    expect(opened.isError, opened.text).toBeFalsy()

    await waitForGroups((g) => g.find((group) => group.title === 'agent-idle-page')?.tabCount === 2)
    const closed = await executeCli({
      sessionId,
      code: js`return [state.idle.isClosed(), state.kept.isClosed(), state.handedOff.isClosed()]`,
    })
    expect(closed.text).toMatchInlineSnapshot(`
      "[WARNING] Page closed (url: about:blank) for state.idle. Assign a new open page to state.idle before reusing it, e.g. state.idle = await context.newPage().
      [return value] [ true, false, false ]"
    `)

    await fetch(`${SERVER_URL}/cli/session/delete`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ sessionId, closeCreatedTabs: true }),
    })

    // SDK sessions are idle once no process is connected
    const sdkSessionId = await fetch(`${SERVER_URL}/cli/session/new`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ client: 'sdk', tabGroup: 'agent-idle-sdk' }),
    }).then(async (response) => ((await response.json()) as { id: string }).id)
    const browser = await chromium.connectOverCDP(
      getCdpUrl({ port: TEST_PORT, sessionId: sdkSessionId, tabGroup: 'agent-idle-sdk' }),
    )
    const sdkPage = await browser.contexts()[0].newPage({ idleTimeoutMs: 1000 })
    await sdkPage.evaluate(() => {
      document.title = 'idle-sdk-tab'
    })
    await browser.close()
    const serviceWorker = await getExtensionServiceWorker(testCtx!.browserContext)
    let sdkTabs = 1
    for (let attempt = 0; attempt < 50 && sdkTabs > 0; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 100))
      sdkTabs = await serviceWorker.evaluate(async () => (await chrome.tabs.query({ title: 'idle-sdk-tab' })).length)
    }
    expect(sdkTabs).toBe(0)
    await fetch(`${SERVER_URL}/cli/session/delete`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ sessionId: sdkSessionId }),
    })
  }, 60000)

  it('exclusive lets processes share one tab in arrival order, logs the wait, and a killed process gives up its turn', async () => {
    const TS = dedent`
      import { connectViaExtension } from ${JSON.stringify(new URL('./relay-client.ts', import.meta.url).href)}
      const connect = async () => {
        await using connection = await connectViaExtension({
          tabGroup: 'agent-exclusive',
          sessionName: 'exclusive-test',
          idleTimeoutMs: 1000,
          exclusive: true,
          signal: AbortSignal.timeout(Number(process.env.WAIT_MS)),
          logger: { log: (line) => console.log('LOG ' + line) },
        })
        const context = connection.browser.contexts()[0]
        console.log('TURN tabs=' + context.pages().length)
        await new Promise((resolve) => process.stdin.once('data', resolve))
      }
      await connect().then(() => console.log('CLOSED'), (error) => console.log('ERROR ' + error.name))
      process.exit(0)
    `
    const start = ({ waitMs = 30_000 } = {}) => {
      const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', TS], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { ...process.env, PLAYWRITER_PORT: String(TEST_PORT), WAIT_MS: String(waitMs) },
        stdio: ['pipe', 'pipe', 'inherit'],
      })
      let output = ''
      child.stdout.setEncoding('utf8').on('data', (chunk) => (output += chunk))
      const waitForOutput = async (text: string) => {
        while (!output.includes(text)) {
          await once(child.stdout, 'data', { signal: AbortSignal.timeout(20_000) })
        }
      }
      return { child, waitForOutput, output: () => output.replace(/pid \d+/g, 'pid N').replace(/\d+\.\ds/g, 'Ns') }
    }

    // the signal only limits the wait, so it must not end the turn of the first process
    const killed = start({ waitMs: 5_000 })
    await killed.waitForOutput('TURN')
    const second = start()
    await second.waitForOutput('Waiting')
    const third = start()
    await third.waitForOutput('Waiting')
    const impatient = start({ waitMs: 5_000 })
    await impatient.waitForOutput('ERROR')
    const secondHadTurn = second.output().includes('TURN')

    killed.child.kill('SIGKILL')
    await second.waitForOutput('TURN')
    await third.waitForOutput(`(pid ${second.child.pid})`)
    second.child.stdin.write('close\n')
    await third.waitForOutput('TURN')
    third.child.stdin.write('close\n')
    await third.waitForOutput('CLOSED')

    expect(secondHadTurn).toBe(false)
    expect([killed, second, third, impatient].map((run) => run.output()).join('\n')).toMatchInlineSnapshot(`
      "LOG Waiting for extension to connect...
      LOG Extension connected
      TURN tabs=1

      LOG Waiting for extension to connect...
      LOG Extension connected
      LOG Waiting for exclusive session "exclusive-test": node (pid N) has used it for Ns
      LOG Got exclusive session "exclusive-test" after Ns
      TURN tabs=1
      CLOSED

      LOG Waiting for extension to connect...
      LOG Extension connected
      LOG Waiting for exclusive session "exclusive-test": node (pid N) has used it for Ns, 1 more ahead
      LOG Waiting for exclusive session "exclusive-test": node (pid N) has used it for Ns
      LOG Got exclusive session "exclusive-test" after Ns
      TURN tabs=1
      CLOSED

      LOG Waiting for extension to connect...
      LOG Extension connected
      LOG Waiting for exclusive session "exclusive-test": node (pid N) has used it for Ns, 2 more ahead
      ERROR TimeoutError
      "
    `)
    const groups = await waitForGroups((g) => !g.some((group) => group.title === 'agent-exclusive'))
    expect(groups.some((g) => g.title === 'agent-exclusive')).toBe(false)
  }, 60000)

  it('idle close waits for the exclusive turn and for a disconnected extension', async () => {
    const newSession = async (body: object) => {
      const response = await fetch(`${SERVER_URL}/cli/session/new`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ client: 'sdk', tabGroup: 'agent-away', ...body }),
      })
      return ((await response.json()) as { id: string }).id
    }
    const openTab = async (sessionId: string, options?: { idleTimeoutMs: number }) => {
      const browser = await chromium.connectOverCDP(getCdpUrl({ port: TEST_PORT, sessionId, tabGroup: 'agent-away' }))
      const page = await browser.contexts()[0].newPage(options)
      await page.evaluate(() => {
        document.title = 'away-tab'
      })
      return browser
    }
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

    const serviceWorker = await getExtensionServiceWorker(testCtx!.browserContext)
    // by title: tabs leave their group while the extension is disconnected
    const tabCount = () => serviceWorker.evaluate(async () => (await chrome.tabs.query({ title: 'away-tab' })).length)

    // lets the test drop the extension's relay socket and block the reconnect
    await serviceWorker.evaluate(() => {
      const RealWebSocket = WebSocket
      const realSend = RealWebSocket.prototype.send
      let relaySocket: WebSocket | undefined
      RealWebSocket.prototype.send = function (data) {
        relaySocket = this
        return realSend.call(this, data)
      }
      Object.assign(globalThis, {
        dropRelay() {
          globalThis.WebSocket = new Proxy(RealWebSocket, {
            construct() {
              throw new Error('blocked by test')
            },
          })
          relaySocket?.close()
        },
        allowRelay() {
          globalThis.WebSocket = RealWebSocket
          RealWebSocket.prototype.send = realSend
        },
      })
    })

    const named = await openTab(await newSession({ name: 'away', idleTimeoutMs: 1000 }))
    const turn = new AbortController()
    await fetch(`${SERVER_URL}/cli/session/exclusive`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ name: 'away' }),
      signal: turn.signal,
    })
    await named.close()
    const plain = await openTab(await newSession({}), { idleTimeoutMs: 1000 })
    await sleep(1500)
    const openWhileTurnIsHeld = await tabCount()

    // drop first, so no idle countdown ends before the extension is away
    await serviceWorker.evaluate(() => (globalThis as unknown as { dropRelay(): void }).dropRelay())
    await plain.close()
    turn.abort()
    await sleep(1500)
    const openWhileExtensionIsAway = await tabCount()
    await serviceWorker.evaluate(() => (globalThis as unknown as { allowRelay(): void }).allowRelay())
    await expect
      .poll(
        async () => {
          const response = await fetch(`${SERVER_URL}/extensions/status`)
          const { extensions } = (await response.json()) as { extensions: Array<{ inventoryReady: boolean }> }
          return extensions.some((extension) => extension.inventoryReady)
        },
        { timeout: 15_000 },
      )
      .toBe(true)
    await expect.poll(tabCount, { timeout: 5_000 }).toBe(0)

    expect({ openWhileTurnIsHeld, openWhileExtensionIsAway }).toMatchInlineSnapshot(`
      {
        "openWhileExtensionIsAway": 2,
        "openWhileTurnIsHeld": 2,
      }
    `)
  }, 60000)

  it('releasePage leaves the tab open, detached and ungrouped, and hidden from later sessions', async () => {
    const newSession = async () => {
      const response = await fetch(`${SERVER_URL}/cli/session/new`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ tabGroup: 'agent-release' }),
      })
      return ((await response.json()) as { id: string }).id
    }
    const sessionId = await newSession()
    const released = await executeCli({
      sessionId,
      code: js`
        const page = await context.newPage();
        await page.goto('about:blank');
        await page.evaluate(() => { document.title = 'released' });
        await releasePage({ page });
        return page.isClosed();
      `,
    })
    expect(released.text).toMatchInlineSnapshot(`"[return value] true"`)

    const groups = await waitForGroups((g) => !g.some((group) => group.title === 'agent-release'))
    expect(groups.some((g) => g.title === 'agent-release')).toBe(false)
    const serviceWorker = await getExtensionServiceWorker(testCtx!.browserContext)
    const tab = await serviceWorker.evaluate(async () => {
      const [tab] = await chrome.tabs.query({ title: 'released' })
      // getTargets() also counts the test harness CDP connection, so probe with our own attach:
      // it fails while this extension is attached
      const probe = (tabId: number) => {
        return chrome.debugger.attach({ tabId }, '1.3').then(
          () => chrome.debugger.detach({ tabId }).then(() => 'free'),
          () => 'attached',
        )
      }
      const [attachedTabId] = globalThis.getExtensionState().tabs.keys()
      return {
        open: Boolean(tab),
        tracked: globalThis.getExtensionState().tabs.has(tab.id!),
        released: await probe(tab.id!),
        stillAttachedTab: await probe(attachedTabId),
      }
    })
    expect(tab).toMatchInlineSnapshot(`
      {
        "open": true,
        "released": "free",
        "stillAttachedTab": "attached",
        "tracked": false,
      }
    `)

    const later = await newSession()
    const pages = await executeCli({
      sessionId: later,
      code: js`return JSON.stringify(await Promise.all(context.pages().map((p) => p.title())))`,
    })
    expect(pages.text).not.toContain('released')

    await serviceWorker.evaluate(async () => {
      const [tab] = await chrome.tabs.query({ title: 'released' })
      await chrome.tabs.remove(tab.id!)
    })
    for (const id of [sessionId, later]) {
      await fetch(`${SERVER_URL}/cli/session/delete`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ sessionId: id, closeCreatedTabs: true }),
      })
    }
  }, 60000)

  it('listAllTabs lists tabs the user never shared, attaches one as a real Page and closes another', async () => {
    const userA = await testCtx!.browserContext.newPage()
    const userB = await testCtx!.browserContext.newPage()
    await userA.setContent('<title>user-a</title>')
    await userB.setContent('<title>user-b</title>')

    const response = await fetch(`${SERVER_URL}/cli/session/new`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({}),
    })
    const sessionId = ((await response.json()) as { id: string }).id
    const otherSessionId = await fetch(`${SERVER_URL}/cli/session/new`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ tabGroup: 'agent-private' }),
    }).then(async (r) => ((await r.json()) as { id: string }).id)
    const privateTab = await executeCli({
      sessionId: otherSessionId,
      code: js`
        state.page = await context.newPage()
        await state.page.setContent('<title>private-tab</title>')
        return state.page.targetId()
      `,
    })
    const privateTargetId = privateTab.text.replace('[return value] ', '').trim()
    const result = await executeCli({
      sessionId,
      code: js`
        // A second browser session must not break the one listAllTabs() cached first
        await listAllTabs()
        const cdp = await context.browser().newBrowserCDPSession()
        const closePrivate = await cdp
          .send('Playwriter.closeTab', { targetId: ${JSON.stringify(privateTargetId)} })
          .then(() => 'closed', (e) => e.message.replace(/[0-9A-F]{32}/, '<targetId>'))
        const userTabs = async () => (await listAllTabs()).filter((t) => t.title.startsWith('user-'))
        const tabs = await userTabs()
        const a = tabs.find((t) => t.title === 'user-a')
        const b = tabs.find((t) => t.title === 'user-b')
        const before = tabs.map((t) => t.title + ' attached=' + t.attached)
        const page = await a.page()
        await b.close()
        return JSON.stringify({
          closePrivate,
          listsPrivate: (await listAllTabs()).some((t) => t.title === 'private-tab'),
          before,
          title: await page.title(),
          sameId: page.targetId() === a.id,
          inPages: context.pages().includes(page),
          samePageAgain: (await a.page()) === page,
          after: (await userTabs()).map((t) => t.title + ' attached=' + t.attached),
        }, null, 2)
      `,
    })
    expect(result.text).toMatchInlineSnapshot(`
      "[return value] {
        "closePrivate": "cdpSession.send: Protocol error (Playwriter.closeTab): Tab <targetId> belongs to another Playwriter session",
        "listsPrivate": false,
        "before": [
          "user-a attached=false",
          "user-b attached=false"
        ],
        "title": "user-a",
        "sameId": true,
        "inPages": true,
        "samePageAgain": true,
        "after": [
          "user-a attached=true"
        ]
      }"
    `)
    await userA.close()
    await executeCli({ sessionId: otherSessionId, code: js`await state.page.close()` })
  }, 60000)

  it('restores references by target ID after the extension disconnects, with identical URLs in two sessions', async () => {
    const relay = testCtx!.relayServer
    const sessions = new Map<string, string>()
    for (const title of ['one', 'two']) {
      const response = await fetch(SERVER_URL + '/cli/session/new', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: '{}',
      })
      const { id } = (await response.json()) as { id: string }
      const opened = await executeCli({
        sessionId: id,
        code: js`
        state.page = await context.newPage()
        state.alias = state.page
        state.id = state.page.targetId()
        await state.page.evaluate(t => document.title = t, '${title}')
        return state.id
      `,
      })
      expect(opened.isError, opened.text).toBeFalsy()
      sessions.set(id, title)
    }
    // Drop the transport during a real page operation, then execute again before Chrome reattaches.
    const [first] = sessions.keys()
    const onCommand = ({ command }: { command: { method: string; params?: unknown } }) => {
      if (command.method !== 'Runtime.callFunctionOn' || !JSON.stringify(command.params)?.includes('pendingDuringDrop')) return
      relay.off('cdp:command', onCommand)
      relay.disconnectExtensions()
    }
    relay.on('cdp:command', onCommand)
    const interrupted = await executeCli({
      sessionId: first,
      code: js`await state.page.evaluate(() => new Promise(function pendingDuringDrop() {}))`,
    })
    expect(interrupted.isError).toBe(true)
    expect(interrupted.text).not.toContain('context.newPage()')
    expect(interrupted.text).not.toContain('call reset')
    expect(interrupted.text).toContain('Do not reset')
    for (const [sessionId, title] of sessions) {
      const result = await executeCli({
        sessionId,
        code: js`
        const titles = await Promise.all(context.pages().map(p => p.title()))
        return JSON.stringify([state.page === state.alias, state.id === state.page.targetId(), await state.page.title(), titles.filter(Boolean)])
      `,
      })
      expect(result.isError, result.text).toBeFalsy()
      expect(result.text).toContain(JSON.stringify([true, true, title, [title]]))
    }
    for (const sessionId of sessions.keys()) {
      await executeCli({ sessionId, code: 'await state.page.close()' })
      await fetch(SERVER_URL + '/cli/session/delete', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ sessionId }),
      })
    }
  })

  it('a session sees only its own tabs and popups plus toggled tabs, also after reconnecting', async () => {
    const newSession = async () => {
      const response = await fetch(`${SERVER_URL}/cli/session/new`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ tabGroup: 'agent-own' }),
      })
      return ((await response.json()) as { id: string }).id
    }
    const sessions = { first: await newSession(), second: await newSession() }
    const listPages = async (sessionId: string) => {
      const result = await executeCli({
        sessionId,
        code: js`return JSON.stringify((await Promise.all(context.pages().map((p) => p.title()))).sort())`,
      })
      expect(result.isError).toBeFalsy()
      return result.text.replace(`[return value] `, '')
    }

    for (const [name, sessionId] of Object.entries(sessions)) {
      const result = await executeCli({
        sessionId,
        code: js`
          state.ownPage = await context.newPage();
          await state.ownPage.goto('about:blank');
          await state.ownPage.evaluate(() => { document.title = '${name}' });
          const workerEvent = state.ownPage.waitForEvent('worker');
          await state.ownPage.evaluate(() => { window.worker = new Worker('data:text/javascript,self.answer=42') });
          state.worker = await workerEvent;
          const [popup] = await Promise.all([
            state.ownPage.waitForEvent('popup'),
            state.ownPage.evaluate(() => { window.open('about:blank') }),
          ]);
          await popup.evaluate(() => { document.title = '${name}-popup' });
        `,
      })
      expect(result.isError, result.text).toBeFalsy()
    }
    // the first session got the second session's tabs live, the second one on connect
    expect(await listPages(sessions.first)).toMatchInlineSnapshot(`"["","first","first-popup"]"`)
    const workers = await executeCli({
      sessionId: sessions.first,
      code: js`
        const page = context.pages().find((p) => p.workers().length > 0);
        return await page.workers()[0].evaluate(() => self.answer);
      `,
    })
    expect(workers.text).toBe('[return value] 42')
    const privateSession = await executeCli({ sessionId: sessions.first, code: js`return state.ownPage.sessionId()` })
    const privateId = privateSession.text.replace('[return value] ', '')
    const denied = await executeCli({
      sessionId: sessions.second,
      code: js`
        const cdp = await getCDPSession({ page: state.ownPage });
        await cdp.send('Target.detachFromTarget', { sessionId: ${JSON.stringify(privateId)} });
      `,
    })
    expect(denied.isError).toBe(true)
    expect(denied.text).toContain('belongs to another Playwriter session')
    expect(await listPages(sessions.second)).toMatchInlineSnapshot(`"["","second","second-popup"]"`)

    const switched = await fetch(`${SERVER_URL}/cli/session/update`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ sessionId: sessions.first, patchright: true }),
    })
    expect(switched.status).toBe(200)
    expect(await listPages(sessions.first)).toMatchInlineSnapshot(`"["","first","first-popup"]"`)
    const reconnectedWorker = await executeCli({
      sessionId: sessions.first,
      code: js`
        const page = (await Promise.all(context.pages().map(async (p) => ({ page: p, title: await p.title() })))).find((p) => p.title === 'first').page;
        const worker = page.workers()[0] ?? await page.waitForEvent('worker');
        return await worker.evaluate(() => self.answer);
      `,
    })
    expect(reconnectedWorker.text).toBe('[return value] 42')

    // tabs of a deleted session become shared
    await fetch(`${SERVER_URL}/cli/session/delete`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ sessionId: sessions.second }),
    })
    const third = await newSession()
    expect(await listPages(third)).toMatchInlineSnapshot(`"["","second","second-popup"]"`)
    await executeCli({
      sessionId: third,
      code: js`
        for (const page of context.pages()) if ((await page.title()).startsWith('second')) await page.close();
      `,
    })

    for (const sessionId of [sessions.first, third]) {
      await fetch(`${SERVER_URL}/cli/session/delete`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ sessionId, closeCreatedTabs: true }),
      })
    }
  }, 90000)

  it('a background tab reports focus only while an execute of its session runs', async () => {
    const response = await fetch(`${SERVER_URL}/cli/session/new`, { method: 'POST', headers: JSON_HEADERS, body: '{}' })
    const { id: sessionId } = (await response.json()) as { id: string }
    const first = await executeCli({
      sessionId,
      code: js`
        state.page = await context.newPage();
        await state.page.goto('about:blank');
        return await state.page.evaluate(() => {
          window.focusLog = [document.hasFocus()];
          addEventListener('focus', () => focusLog.push('focus'));
          addEventListener('blur', () => focusLog.push('blur'));
          return document.hasFocus();
        });
      `,
    })
    expect(first.text).toMatchInlineSnapshot(`"[return value] true"`)
    const second = await executeCli({
      sessionId,
      code: js`
        const page = state.page;
        delete state.page;
        const log = await page.evaluate(() => [...focusLog, document.hasFocus()]);
        await page.close();
        return JSON.stringify(log);
      `,
    })
    // blur when the first execute ended, focus when the second one used the tab
    expect(second.text).toMatchInlineSnapshot(`"[return value] [true,"blur","focus",true]"`)
    await fetch(`${SERVER_URL}/cli/session/delete`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ sessionId }) })
  }, 60000)

  it('never reuses session ids across a relay restart and closes the old sessions tabs', async () => {
    const newSessionWithTab = async () => {
      const response = await fetch(`${SERVER_URL}/cli/session/new`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ tabGroup: 'agent-restart' }),
      })
      const created = (await response.json()) as { id: string; ownershipKey: string }
      const result = await executeCli({
        sessionId: created.id,
        code: js`
          state.ownPage = await context.newPage();
          await state.ownPage.goto('about:blank');
        `,
      })
      expect(result.isError).toBeFalsy()
      return created
    }
    // the SDK cleans up with the key it got from session/new, the CLI with the id only
    const { id: sessionId, ownershipKey } = await newSessionWithTab()
    const { id: cliSessionId } = await newSessionWithTab()
    await waitForGroups((g) => g.some((group) => group.title === 'agent-restart' && group.tabCount === 2))

    const serviceWorker = await getExtensionServiceWorker(testCtx!.browserContext)
    const waitForConnectionState = async (connected: boolean) => {
      await serviceWorker.evaluate(async (expected) => {
        while ((globalThis.getExtensionState().connectionState === 'connected') !== expected) {
          await new Promise((r) => setTimeout(r, 50))
        }
      }, connected)
    }
    testCtx!.relayServer.close()
    await waitForConnectionState(false)
    testCtx!.relayServer = await startPlayWriterCDPRelayServer({ port: TEST_PORT, sessionCounterFile: testCtx!.sessionCounterFile })

    // right after the restart, before the extension reconnects: the relay waits for it
    const keyedResponse = await fetch(`${SERVER_URL}/cli/session/delete`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ sessionId, ownershipKey, closeCreatedTabs: true }),
    })
    expect(await keyedResponse.json()).toEqual({ success: true, closedTabs: 1 })
    await waitForConnectionState(true)

    const nextResponse = await fetch(`${SERVER_URL}/cli/session/new`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({}),
    })
    const { id: nextId } = (await nextResponse.json()) as { id: string }
    expect(Number(nextId)).toBeGreaterThan(Number(sessionId))

    // the stale id never runs in another agent's session
    const after = await executeCli({ sessionId, code: js`return 1` })
    expect(after.isError).toBe(true)
    expect(after.text.replace(`Session ${sessionId}`, 'Session N')).toMatchInlineSnapshot(`"Session N ended or was lost when the relay restarted. Run 'playwriter session new' to get a new one."`)

    await fetch(`${SERVER_URL}/cli/session/delete`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ sessionId: nextId }),
    })

    // a tab the user drags into the lost session's group has no ownership key, so it stays open
    const regrouped = await waitForGroups((g) => g.some((group) => group.title === 'agent-restart' && group.tabCount === 1))
    expect(regrouped.find((g) => g.title === 'agent-restart')?.tabCount).toBe(1)
    await serviceWorker.evaluate(async () => {
      const [group] = await chrome.tabGroups.query({ title: 'agent-restart' })
      const tab = await chrome.tabs.create({ url: 'about:blank', active: false })
      await chrome.tabs.group({ groupId: group.id, tabIds: [tab.id!] })
    })
    await waitForGroups((g) => g.some((group) => group.title === 'agent-restart' && group.tabCount === 2))
    // the relay finds the old key on the tabs that attached again
    await serviceWorker.evaluate(async () => {
      while ([...globalThis.getExtensionState().tabs.values()].some((tab) => tab.state !== 'connected')) {
        await new Promise((r) => setTimeout(r, 50))
      }
    })
    const cliResponse = await fetch(`${SERVER_URL}/cli/session/delete`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ sessionId: cliSessionId, closeCreatedTabs: true }),
    })
    expect(await cliResponse.json()).toEqual({ success: true, closedTabs: 1 })
    expect((await readGroups()).find((g) => g.title === 'agent-restart')?.tabCount).toBe(1)

    // close the user tab so later tests start clean
    await serviceWorker.evaluate(async () => {
      const groups = await chrome.tabGroups.query({ title: 'agent-restart' })
      for (const group of groups) {
        const tabs = await chrome.tabs.query({ groupId: group.id })
        await chrome.tabs.remove(tabs.map((tab) => tab.id!))
      }
    })
  }, 60000)
})
