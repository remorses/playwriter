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
    loadedUrls.push(`${request.headers.host?.split(':')[0]}${request.url}`)
    response.setHeader('content-type', 'text/html')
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
    const worker = await getExtensionServiceWorker(testCtx!.browserContext)
    await worker.evaluate(() => (globalThis as any).forgetSiteApprovals())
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
  const approvalPages = () => testCtx!.browserContext.pages().filter((page) => page.url().includes('approval.html'))
  /** Waits for the approval window, clicks one button and returns the question. */
  const answer = async (button: 'tab' | 'chrome' | 'deny') => {
    await expect.poll(() => approvalPages().length, { timeout: 10000 }).toBe(1)
    const page = approvalPages()[0]
    await page.locator(`#${button}:enabled`).waitFor()
    const question = await page.locator('h1').textContent()
    if (process.env.APPROVAL_SCREENSHOT) await page.screenshot({ path: process.env.APPROVAL_SCREENSHOT })
    await Promise.all([page.waitForEvent('close'), page.locator(`#${button}`).click()])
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
    await forgetAnswers()
    const sessionId = await newSession()
    const opening = execute({ sessionId, code: js`state.page = await context.newPage(); await state.page.goto('http://localhost:${sitePort}/start')` })
    await answer('tab')
    await opening
    const running = execute({ sessionId, code: js`await state.page.click('#link'); await state.page.waitForURL('**/linked'); return await state.page.title()` })
    const question = await answer('chrome')
    const result = await running
    expect({ question, result: result.text }).toEqual({ question: 'Allow agents to use 127.0.0.1?', result: '[return value] 127.0.0.1' })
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
