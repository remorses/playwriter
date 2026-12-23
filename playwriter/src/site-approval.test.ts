/** Integration tests for "Ask before agents use a new site": real approval windows in a real Chrome. */

import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { cleanupTestContext, getExtensionServiceWorker, js, setupTestContext, type TestContext } from './test-utils.js'
import './test-declarations.js'

const TEST_PORT = 19961
const SERVER_URL = `http://127.0.0.1:${TEST_PORT}`
const JSON_HEADERS = { 'Content-Type': 'application/json' }

describe('site approval', () => {
  let testCtx: TestContext | null = null
  let sitePort = 0
  const loadedUrls: string[] = []
  const site = http.createServer((request, response) => {
    loadedUrls.push(`${request.method === 'GET' ? '' : `${request.method} `}${request.headers.host?.split(':')[0]}${request.url}`)
    response.setHeader('content-type', 'text/html')
    response.setHeader('set-cookie', 'visited=1')
    response.end(`<title>${request.headers.host?.split(':')[0]}</title><a id="link" href="http://127.0.0.1:${sitePort}/linked">link</a>`)
  })

  const runInWorker = async (menuItemId: string) => {
    const worker = await getExtensionServiceWorker(testCtx!.browserContext)
    await worker.evaluate((id) => (globalThis as any).runMenuItemForActiveTab(id), menuItemId)
  }
  const forgetAnswers = async () => {
    // Agents connect to every open tab, so a tab of an earlier test would ask again
    for (const page of testCtx!.browserContext.pages()) {
      if (page.url().startsWith('http')) await page.close()
    }
    await runInWorker('playwriter-forget-site-answers')
  }
  const newSession = async () => {
    const response = await fetch(`${SERVER_URL}/cli/session/new`, { method: 'POST', headers: JSON_HEADERS, body: '{}' })
    return ((await response.json()) as { id: string }).id
  }
  const execute = async (options: { sessionId: string; code: string; timeout?: number }) => {
    const response = await fetch(`${SERVER_URL}/cli/execute`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ timeout: 20000, ...options }),
    })
    return (await response.json()) as { text: string; isError: boolean }
  }
  /** Forgets all answers, then opens an allowed tab in a new session. */
  const openAllowedTab = async () => {
    await forgetAnswers()
    const sessionId = await newSession()
    const opening = execute({ sessionId, code: js`state.page = await context.newPage(); await state.page.goto('http://localhost:${sitePort}/start')` })
    await answer('tab')
    await opening
    return sessionId
  }
  const approvalPages = () => testCtx!.browserContext.pages().filter((page) => page.url().includes('approval.html'))
  /** Waits for the approval window, answers it and returns the question. `Escape` closes it without an answer. */
  const answer = async (button: 'tab' | 'chrome' | 'deny' | 'Escape') => {
    await expect.poll(() => approvalPages().length, { timeout: 10000 }).toBe(1)
    const page = approvalPages()[0]
    await page.bringToFront()
    await page.locator('#deny:enabled').waitFor()
    const question = await page.title()
    // The window can close before Playwright confirms the click
    const act = button === 'Escape' ? page.keyboard.down('Escape') : page.locator(`#${button}`).click()
    await Promise.all([page.waitForEvent('close'), act.catch(() => {})])
    return question
  }

  beforeAll(async () => {
    await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve))
    sitePort = (site.address() as AddressInfo).port
    testCtx = await setupTestContext({ port: TEST_PORT, tempDirPrefix: 'pw-approval-', toggleExtension: true })
    await runInWorker('playwriter-ask-before-new-site')
  }, 600000)

  afterAll(async () => {
    site.close()
    await cleanupTestContext(testCtx, null)
  })

  it('asks before a new tab loads a site, then does not ask again in that tab', async () => {
    const sessionId = await newSession()
    const code = js`
      state.page = await context.newPage()
      await state.page.goto('http://localhost:${sitePort}/first')
      return await state.page.title()
    `
    const running = execute({ sessionId, code })
    await expect.poll(() => approvalPages().length, { timeout: 10000 }).toBe(1)
    const loadedBeforeAnswer = loadedUrls.includes('localhost/first')
    const question = await answer('tab')
    const result = await running
    const again = await execute({ sessionId, code: js`await state.page.goto('http://localhost:${sitePort}/second'); return state.page.url().split('/').pop()` })
    expect({ loadedBeforeAnswer, question, result: result.text, again: again.text }).toEqual({
      loadedBeforeAnswer: false,
      question: 'Allow agents to use localhost?',
      result: '[return value] localhost',
      again: '[return value] second',
    })
  }, 60000)

  it('releases a tab that moved to a new site without an agent action, and does not ask', async () => {
    await forgetAnswers()
    // The user shares a tab, two sessions connect, then the user opens another site in the tab
    const page = await testCtx!.browserContext.newPage()
    const worker = await getExtensionServiceWorker(testCtx!.browserContext)
    await worker.evaluate(() => (globalThis as any).toggleExtensionForActiveTab())
    const sessions = [await newSession(), await newSession()]
    const listen = js`
      state.responses = []
      context.on('response', (response) => state.responses.push(response.url()))
      return context.pages().length
    `
    for (const sessionId of sessions) await execute({ sessionId, code: listen })
    await page.goto(`http://127.0.0.1:${sitePort}/moved`)
    await page.waitForTimeout(1000)
    const result = await execute({ sessionId: sessions[0], code: js`return [...state.responses, ...context.pages().map((page) => page.url())].filter((url) => url.includes('moved'))` })
    const state = await worker.evaluate(async () => {
      const [tab] = await chrome.tabs.query({ url: '*://127.0.0.1/moved' })
      return globalThis.getExtensionState().tabs.get(tab.id!)?.state ?? 'released'
    })
    expect({ result: result.text, windows: approvalPages().length, state }).toEqual({ result: '[return value] []', windows: 0, state: 'released' })
  }, 60000)

  it('approves the site of a tab that the user drags into the group', async () => {
    const sessionId = await openAllowedTab()
    const page = await testCtx!.browserContext.newPage()
    await page.goto(`http://127.0.0.1:${sitePort}/dragged`)
    const worker = await getExtensionServiceWorker(testCtx!.browserContext)
    await worker.evaluate(async () => {
      const [agentTab] = await chrome.tabs.query({ url: '*://localhost/start' })
      const [draggedTab] = await chrome.tabs.query({ url: '*://127.0.0.1/dragged' })
      await chrome.tabs.group({ groupId: agentTab.groupId, tabIds: [draggedTab.id!] })
    })
    const code = js`const page = context.pages().find((page) => page.url().includes('dragged')); return page ? await page.title() : 'missing'`
    await expect.poll(async () => (await execute({ sessionId, code })).text, { timeout: 10000 }).toBe('[return value] 127.0.0.1')
    expect(approvalPages()).toHaveLength(0)
  }, 60000)

  it('asks when an agent click opens a new site in another tab, and connects it after an approval', async () => {
    const sessionId = await openAllowedTab()
    const code = js`
      const opened = state.page.waitForEvent('popup')
      await state.page.evaluate(() => document.querySelector('#link').setAttribute('target', '_blank'))
      await state.page.click('#link')
      const popup = await opened
      await popup.waitForURL('**/linked')
      return await popup.title()
    `
    const running = execute({ sessionId, code })
    expect(await answer('tab')).toBe('Allow agents to use 127.0.0.1?')
    expect((await running).text).toContain('[return value] 127.0.0.1')
  }, 60000)

  it('asks before an agent reads a site through a blank tab', async () => {
    await forgetAnswers()
    const sessionId = await newSession()
    const frame = execute({
      sessionId,
      code: js`
        const page = await context.newPage()
        await page.setContent('<iframe src="http://localhost:${sitePort}/frame"></iframe>')
        return await page.frameLocator('iframe').locator('#link').textContent()
      `,
    })
    expect(await answer('deny')).toBe('Allow agents to use localhost?')
    expect((await frame).isError).toBe(true)
    const paused = execute({
      sessionId,
      code: js`
        const cdp = await getCDPSession({ page: await context.newPage() })
        await cdp.send('Fetch.enable', { patterns: [{ requestStage: 'Response' }] })
        const event = new Promise((resolve) => cdp.on('Fetch.requestPaused', resolve))
        await cdp.send('Runtime.evaluate', { expression: 'location.href = "http://127.0.0.1:${sitePort}/paused"' })
        const { requestId } = await event
        return await cdp.send('Fetch.getResponseBody', { requestId }).then(() => 'read', (error) => error.message)
      `,
    })
    expect(await answer('deny')).toBe('Allow agents to use 127.0.0.1?')
    expect((await paused).text).toContain('did not allow agents to use 127.0.0.1')
  }, 60000)

  it('asks before an agent changes or answers a request to another site', async () => {
    const sessionId = await openAllowedTab()
    const other = `http://127.0.0.1:${sitePort}`
    const load = async (url: string, action: string, options = "mode: 'no-cors'") => {
      const request = `fetch('${url}', { ${options} }).then(() => 'sent', (error) => error.message)`
      const code = `await state.page.unrouteAll(); await state.page.route('${url}', (route) => route.${action}); return await state.page.evaluate(() => ${request})`
      return (await execute({ sessionId, code })).text
    }
    expect(await load(`${other}/unchanged`, 'continue()')).toContain('sent')
    // Playwright answers the preflight, but only the site can accept the request
    await load(`${other}/preflight`, 'continue()', "method: 'DELETE'")
    expect(loadedUrls.filter((url) => url.includes('/preflight'))).toEqual(['OPTIONS 127.0.0.1/preflight'])
    // The second answer comes while the question waits
    const twice = execute({
      sessionId,
      code: js`
        await state.page.unrouteAll()
        const cdp = await getCDPSession({ page: state.page })
        await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*answered*' }] })
        const paused = new Promise((resolve) => cdp.on('Fetch.requestPaused', resolve))
        const loaded = state.page.evaluate((url) => fetch(url, { mode: 'no-cors' }).then(() => 'sent', () => 'failed'), '${other}/answered')
        const { requestId } = await paused
        const send = () => cdp.send('Fetch.fulfillRequest', { requestId, responseCode: 200 }).then(() => 'answered', () => 'refused')
        const results = await Promise.all([send(), new Promise((resolve) => setTimeout(resolve, 500)).then(send)])
        await cdp.send('Fetch.disable')
        return [...results, await loaded].join()
      `,
    })
    expect(await answer('deny')).toBe('Allow agents to use 127.0.0.1?')
    expect((await twice).text).toBe('[return value] refused,refused,failed')
    expect(await load(`${other}/changed`, "continue({ method: 'POST' })")).toContain('Failed to fetch')
    expect(await load(`http://localhost:${sitePort}/start`, `continue({ url: '${other}/changed' })`)).toContain('Failed to fetch')
    expect(loadedUrls.join()).not.toContain('127.0.0.1/changed')
  }, 60000)

  it('blocks a denied site and does not ask again', async () => {
    await forgetAnswers()
    const sessionId = await newSession()
    const code = js`
      const page = await context.newPage()
      return await page.goto('http://127.0.0.1:${sitePort}/denied').then(() => 'loaded', (error) => error.message)
    `
    const running = execute({ sessionId, code })
    await answer('deny')
    const first = await running
    const second = await execute({ sessionId, code })
    expect(first.text).toContain('did not allow agents to use 127.0.0.1')
    expect(second.text).toContain('did not allow agents to use 127.0.0.1')
    expect(loadedUrls).not.toContain('127.0.0.1/denied')
    expect(approvalPages()).toHaveLength(0)
  }, 60000)

  it('holds commands after a link leads to a new site', async () => {
    const sessionId = await openAllowedTab()
    const running = execute({ sessionId, code: js`await state.page.click('#link'); await state.page.waitForURL('**/linked'); return await state.page.title()` })
    const question = await answer('chrome')
    const result = await running
    expect({ question, result: result.text }).toEqual({ question: 'Allow agents to use 127.0.0.1?', result: '[return value] 127.0.0.1' })
  }, 60000)

  it('lets a second session connect while a question waits, then connects the tab again', async () => {
    const first = await openAllowedTab()
    const running = execute({ sessionId: first, code: js`await state.page.click('#link'); await state.page.waitForURL('**/linked')`, timeout: 5000 })
    await expect.poll(() => approvalPages().length, { timeout: 10000 }).toBe(1)
    const second = await newSession()
    const code = js`return context.pages().filter((page) => page.url().includes('linked')).length`
    const start = Date.now()
    const waiting = await execute({ sessionId: second, code })
    expect(Date.now() - start).toBeLessThan(10000)
    const question = await answer('chrome')
    await running
    // The tab belongs to the first session
    await expect.poll(async () => (await execute({ sessionId: first, code })).text, { timeout: 10000 }).toBe('[return value] 1')
    expect({ waiting: waiting.text, question }).toEqual({ waiting: '[return value] 0', question: 'Allow agents to use 127.0.0.1?' })
  }, 60000)

  it('asks before an agent uses a cookie of another site, and rejects commands that can reach any site', async () => {
    const sessionId = await openAllowedTab()
    const adding = execute({ sessionId, code: js`await context.addCookies([{ name: 'a', value: 'b', domain: '127.0.0.1', path: '/' }])` })
    await answer('deny')
    expect((await adding).text).toContain('did not allow agents to use 127.0.0.1')
    const readCode = js`await (await getCDPSession({ page: state.page })).send('Network.getCookies', { urls: ['ws://127.0.0.1/'] })`
    expect((await execute({ sessionId, code: readCode })).text).toContain('did not allow agents to use 127.0.0.1')
    const cookies = await testCtx!.browserContext.cookies(`http://127.0.0.1:${sitePort}`)
    expect(cookies.filter((cookie) => cookie.name === 'a')).toEqual([])
    for (const method of ['Storage.clearDataForOrigin', 'Network.loadNetworkResource', 'Target.sendMessageToTarget']) {
      const code = `await (await getCDPSession({ page: state.page })).send('${method}', {})`
      expect((await execute({ sessionId, code })).text).toContain(`${method} is not allowed while`)
    }
    // The user moves the tab to the denied site: the agent cannot close it
    const page = testCtx!.browserContext.pages().find((page) => page.url().endsWith('/start'))!
    await page.goto(`http://127.0.0.1:${sitePort}/bank`)
    await execute({ sessionId, code: js`await state.page.close()`, timeout: 5000 })
    expect(page.isClosed()).toBe(false)
  }, 60000)

  it('closing the window blocks the action, saves no answer, and an icon click shows the question', async () => {
    await forgetAnswers()
    const sessionId = await newSession()
    const code = js`state.page ??= await context.newPage(); return await state.page.goto('http://localhost:${sitePort}/closed').then(() => 'loaded', (error) => error.message)`
    const running = execute({ sessionId, code })
    await expect.poll(() => approvalPages().length, { timeout: 10000 }).toBe(1)
    const worker = await getExtensionServiceWorker(testCtx!.browserContext)
    const iconClick = await worker.evaluate(() => (globalThis as any).toggleExtensionForActiveTab())
    await answer('Escape')
    const closed = await running
    const retry = execute({ sessionId, code })
    const question = await answer('tab')
    expect({ iconClick: iconClick.isConnected, closed: closed.text, question, retry: (await retry).text }).toEqual({
      iconClick: false,
      closed: expect.stringContaining('did not allow agents to use localhost'),
      question: 'Allow agents to use localhost?',
      retry: '[return value] loaded',
    })
  }, 60000)

  it('an icon click on the tab, or turning the mode off, ends a waiting question', async () => {
    const code = js`await state.page.click('#link'); await state.page.waitForURL('**/linked'); return await state.page.title()`
    const stopped = execute({ sessionId: await openAllowedTab(), code, timeout: 5000 })
    await expect.poll(() => approvalPages().length, { timeout: 10000 }).toBe(1)
    const worker = await getExtensionServiceWorker(testCtx!.browserContext)
    const tabId = await worker.evaluate(async () => {
      const [tab] = await chrome.tabs.query({ url: '*://127.0.0.1/linked' })
      ;(chrome.action.onClicked as any).dispatch(tab)
      return tab.id!
    })
    await expect.poll(() => approvalPages().length).toBe(0)
    expect((await stopped).text).toContain('Page closed')
    expect(await worker.evaluate((id) => globalThis.getExtensionState().tabs.has(id), tabId)).toBe(false)
    const running = execute({ sessionId: await openAllowedTab(), code })
    await expect.poll(() => approvalPages().length, { timeout: 10000 }).toBe(1)
    await runInWorker('playwriter-ask-before-new-site')
    expect((await running).text).toBe('[return value] 127.0.0.1')
    expect(approvalPages()).toHaveLength(0)
    await runInWorker('playwriter-ask-before-new-site')
  }, 60000)

  it('returns only the cookies of allowed sites, and rejects Ghost Browser APIs with the reason', async () => {
    const sessionId = await openAllowedTab()
    await testCtx!.browserContext.addCookies([{ name: 'private', value: '1', domain: '127.0.0.1', path: '/' }])
    const result = await execute({
      sessionId,
      code: js`
        const cookies = (await context.cookies()).map((cookie) => cookie.domain + ' ' + cookie.name)
        const status = (await state.page.request.get('http://localhost:${sitePort}/start')).status()
        const ghost = await chrome.ghostPublicAPI.openTab('http://localhost/').catch((error) => error.message)
        return JSON.stringify([cookies, status, ghost])
      `,
    })
    expect(result.text).toContain('[["localhost visited"],200,')
    expect(result.text).toContain('Ghost Browser APIs are not available while')
  }, 60000)

  it('asks before an agent lists all tabs, and lets it retry after a late answer', async () => {
    await forgetAnswers()
    const sessionId = await newSession()
    const code = js`return (await listAllTabs().then((tabs) => 'listed ' + (tabs.length > 0), (error) => error.message))`
    const late = await execute({ sessionId, code })
    const question = await answer('tab')
    const retry = await execute({ sessionId, code })
    expect(late.text).toContain('Chrome is asking the user')
    expect({ question, retry: retry.text }).toEqual({ question: 'Allow agents to see all open tabs?', retry: '[return value] listed true' })
  }, 60000)
})
