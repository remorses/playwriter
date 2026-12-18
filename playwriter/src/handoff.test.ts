// Tests for handoff(): the card a tab shows while the user does a step only they can do.
// Pages are served with a strict CSP and Trusted Types, since the card has to render on sites like that.

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import http from 'node:http'
import { chromium, type Page, type Browser } from '@xmorse/playwright-core'
import { clearHandoff, focusHandoff, handoff, waitForHandoff } from './handoff.js'

const CSP = "default-src 'none'; style-src 'self'; frame-src 'self'; require-trusted-types-for 'script'"
const CSS = `body { font: 16px system-ui; margin: 0; padding: 120px 80px; }
input { display: block; width: 320px; height: 36px; margin-top: 6px; }
#corner { position: fixed; top: 20px; right: 20px; }
.spacer { height: 2000px; }`
const SIGN_IN = `<!doctype html><html><head><title>Sign in</title><link rel="stylesheet" href="/s.css"></head><body>
<h1>Sign in</h1><label>Email<input id="email"></label><p><a id="go" href="/home">Continue</a></p>
<button id="corner">Under the card</button><div class="spacer"></div></body></html>`
const HOME = '<!doctype html><h1>Signed in</h1>'

const HOST = '#__playwriter_handoff'
const RING = '#__playwriter_handoff_ring'
const RELAY = 'http://127.0.0.1:19988'

describe('handoff', () => {
  let browser: Browser
  let page: Page
  let server: http.Server
  let baseUrl: string
  const errors: string[] = []

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const url = req.url || '/'
      const isCss = url === '/s.css'
      res.writeHead(200, { 'content-type': isCss ? 'text/css' : 'text/html', 'content-security-policy': CSP })
      res.end(isCss ? CSS : url.startsWith('/home') ? HOME : SIGN_IN)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('server has no port')
    baseUrl = `http://127.0.0.1:${address.port}`

    browser = await chromium.launch({ headless: true })
    page = await browser.newPage({ viewport: { width: 1000, height: 640 } })
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text())
    })
    page.on('pageerror', (error) => errors.push(String(error)))
  })

  afterAll(async () => {
    await browser?.close()
    server?.close()
  })

  it('shows a corner card with a Done button that ends the wait', async () => {
    await page.goto(`${baseUrl}/sign-in`)
    await handoff({ page, relayUrl: RELAY, message: 'Approve the sign-in on your phone.' })
    const card = page.locator(`${HOST} .card.corner`)
    expect(await card.textContent()).toMatchInlineSnapshot(
      `"PlaywriterApprove the sign-in on your phone.Press Done when finished.Done"`,
    )

    const wait = waitForHandoff({ page, timeout: 10_000 })
    await page.locator(`${HOST} .done-button`).click()
    await wait
    expect(await page.locator(HOST).count()).toBe(0)
  })

  it('lets clicks through everywhere except its Done button', async () => {
    await page.goto(`${baseUrl}/sign-in`)
    await page.evaluate(() => {
      document.querySelector('#corner')!.addEventListener('click', () => {
        document.body.dataset.clicked = '1'
      })
    })
    await handoff({ page, relayUrl: RELAY, message: 'Sign in with your own account.' })
    const button = (await page.locator('#corner').boundingBox())!
    const card = (await page.locator(`${HOST} .card`).boundingBox())!
    expect(button.x > card.x && button.y > card.y && button.y < card.y + card.height).toBe(true)
    await page.mouse.click(button.x + button.width / 2, button.y + button.height / 2)
    expect(await page.evaluate(() => document.body.dataset.clicked)).toBe('1')
    await clearHandoff({ page })
  })

  it('ends a pending wait only when the main document is replaced', async () => {
    await page.goto(`${baseUrl}/sign-in`)
    const { link } = await handoff({ page, relayUrl: RELAY, message: 'Sign in.' })
    let finished = false
    const wait = waitForHandoff({ page, timeout: 3000 }).then(() => {
      finished = true
    })
    await page.goto(`${baseUrl}/sign-in#email`)
    const childLoaded = page.waitForEvent('framenavigated', (frame) => frame.url() === `${baseUrl}/home`)
    await page.evaluate(() => {
      const frame = document.createElement('iframe')
      frame.src = '/home'
      document.body.append(frame)
    })
    await childLoaded
    expect(finished).toBe(false)
    await page.locator('#go').click()
    await wait
    expect(await page.locator(HOST).count()).toBe(0)
    expect(await focusHandoff({ token: link.split('/').pop()! })).toBe(false)
  })

  it('comes back after a navigation when no wait is running', async () => {
    await page.goto(`${baseUrl}/sign-in`)
    await handoff({ page, relayUrl: RELAY, message: 'Sign in with your own account.' })
    await page.goto(`${baseUrl}/sign-in?again`)
    await page.locator(`${HOST} .card.corner`).waitFor({ timeout: 2000 })
    await clearHandoff({ page })
    expect(await page.locator(HOST).count()).toBe(0)
    await page.goto(`${baseUrl}/sign-in`)
    expect(await page.locator(HOST).count()).toBe(0)
  })

  it('stays gone after Done or close, with no wait running', async () => {
    for (const button of ['.done-button', '.close']) {
      await page.goto(`${baseUrl}/sign-in`)
      await handoff({ page, relayUrl: RELAY, message: 'Approve the sign-in on your phone.' })
      await page.locator(`${HOST} ${button}`).click()
      await page.locator(HOST).waitFor({ state: 'detached', timeout: 3000 })
      await page.goto(`${baseUrl}/sign-in?again`)
      await page.waitForTimeout(300)
      expect(await page.locator(`${HOST}, ${RING}`).count()).toBe(0)
    }
    // the user closed it before the agent started waiting
    await expect(waitForHandoff({ page })).rejects.toThrowErrorMatchingInlineSnapshot(`[Error: waitForHandoff: the user closed the Playwriter card without finishing. Ask them in chat what to do.]`)
  })

  it('hears Done after a navigation, in Playwright and Patchright', async () => {
    // same API as Playwright at runtime, but its types are a separate copy
    const patchright = (await import('@playwriter/patchright-core')).chromium as typeof chromium
    const patchrightBrowser = await patchright.launch({ headless: true })
    try {
      for (const tab of [page, await patchrightBrowser.newPage()]) {
        await tab.goto(`${baseUrl}/sign-in`)
        await handoff({ page: tab, relayUrl: RELAY, message: 'Approve the sign-in on your phone.' })
        await tab.goto(`${baseUrl}/sign-in?again`)
        await tab.locator(`${HOST} .done-button`).click()
        await waitForHandoff({ page: tab, timeout: 3000 })
        expect(await tab.locator(HOST).count()).toBe(0)
      }
    } finally {
      await patchrightBrowser.close()
    }
  })

  it('an old wait never clears the handoff that replaced it', async () => {
    await page.goto(`${baseUrl}/sign-in`)
    await handoff({ page, relayUrl: RELAY, message: 'First step.' })
    const wait = waitForHandoff({ page, timeout: 3000 })
    await page.locator(`${HOST} .done-button`).click()
    await handoff({ page, relayUrl: RELAY, message: 'Second step.' })
    await wait
    expect(await page.locator(`${HOST} .ask`).textContent()).toBe('Second step.')
    await clearHandoff({ page })
  })

  it('moves a target card to the corner when a navigation drops the target', async () => {
    await page.goto(`${baseUrl}/sign-in`)
    await handoff({ page, relayUrl: RELAY, message: 'Type your email here.', target: page.locator('#email') })
    await page.goto(`${baseUrl}/sign-in?again`)
    await page.locator(`${HOST} .card.corner`).waitFor({ timeout: 2000 })
    expect(await page.locator(RING).count()).toBe(0)
    await clearHandoff({ page })
  })

  it('rings a target, follows it on scroll, and ends on Done', async () => {
    await page.goto(`${baseUrl}/sign-in`)
    await handoff({ page, relayUrl: RELAY, message: 'Type your email here.', target: page.locator('#email') })
    const field = (await page.locator('#email').boundingBox())!
    const spot = page.locator(`${HOST} .card.spot`)
    // measure where the card lands, not where its entry animation starts
    await spot.evaluate((el) => Promise.all(el.getAnimations().map((animation) => animation.finished)))
    const ring = (await page.locator(RING).boundingBox())!
    const card = (await spot.boundingBox())!
    expect(Math.abs(ring.x - (field.x - 4))).toBeLessThan(1)
    expect(Math.abs(ring.width - (field.width + 8))).toBeLessThan(1)
    // beside the field, centered on it, so it never covers the next field
    expect(Math.abs(card.x - (field.x + field.width + 14))).toBeLessThan(1)
    expect(Math.abs(card.y + card.height / 2 - (field.y + field.height / 2))).toBeLessThan(1)

    await page.mouse.wheel(0, 60)
    await page.waitForFunction((y) => document.querySelector('#email')!.getBoundingClientRect().y !== y, field.y)
    const scrolledField = (await page.locator('#email').boundingBox())!
    const scrolledRing = (await page.locator(RING).boundingBox())!
    expect(Math.abs(scrolledRing.y - (scrolledField.y - 4))).toBeLessThan(1)

    const wait = waitForHandoff({ page, timeout: 10_000 })
    await page.locator(`${HOST} .done-button`).click()
    await wait
    expect(await page.locator(`${HOST}, ${RING}`).count()).toBe(0)
  })

  it('ends any wait with an error when the user closes the card', async () => {
    await page.goto(`${baseUrl}/sign-in`)
    await handoff({ page, relayUrl: RELAY, message: 'Type your email here.', target: page.locator('#email') })
    const wait = waitForHandoff({ page, timeout: 10_000 })
    await page.locator(`${HOST} .close`).click()
    await expect(wait).rejects.toThrowErrorMatchingInlineSnapshot(`[Error: waitForHandoff: the user closed the Playwriter card without finishing. Ask them in chat what to do.]`)
    expect(await page.locator(`${HOST}, ${RING}`).count()).toBe(0)
  })

  it('returns a focus link that works until the handoff ends', async () => {
    await page.goto(`${baseUrl}/sign-in`)
    const { link } = await handoff({ page, relayUrl: RELAY, message: 'Sign in with your own account.' })
    expect(link).toMatch(/^http:\/\/127\.0\.0\.1:19988\/handoff\/[0-9a-f-]{36}$/)
    const token = link.split('/').pop()!
    expect(await focusHandoff({ token })).toBe(true)
    await clearHandoff({ page })
    expect(await focusHandoff({ token })).toBe(false)
  })

  it('fails clearly with no handoff, on timeout, and when clearHandoff ends it', async () => {
    await page.goto(`${baseUrl}/sign-in`)
    await expect(waitForHandoff({ page })).rejects.toThrowErrorMatchingInlineSnapshot(
      `[Error: waitForHandoff: no handoff is showing on this page. Call handoff({ page, message }) first.]`,
    )
    await handoff({ page, relayUrl: RELAY, message: 'Sign in with your own account.' })
    await expect(waitForHandoff({ page, timeout: 50 })).rejects.toThrowErrorMatchingInlineSnapshot(`[Error: waitForHandoff: the user did not press Done within 50ms. The card is still showing.]`)
    const wait = expect(waitForHandoff({ page })).rejects.toThrowErrorMatchingInlineSnapshot(`[Error: waitForHandoff: the handoff ended before the step was done: a new handoff replaced it, or clearHandoff ran.]`)
    await clearHandoff({ page })
    await wait
  })

  it('raises no console errors or CSP violations', () => {
    expect(errors).toEqual([])
  })
})
