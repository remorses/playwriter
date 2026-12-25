/**
 * Opens the Google Pay sheet as a background tab the agent can read and click.
 *
 * Google's `DisablePaymentHandler` flag replaces the native sheet, invisible to CDP, with a window.open popup.
 * That popup takes focus, and Chrome blocks it when pay.js runs in a hidden iframe (Stripe). So a real
 * Cmd/Ctrl+Enter makes the pay.js frame open a blank background tab, and pay.js loads the sheet there.
 */

import type { Frame, Locator, Page } from '@xmorse/playwright-core'
import { sleep } from './utils.js'

const OPEN_TIMEOUT_MS = 5_000
const SHEET_TIMEOUT_MS = 15_000
const POLL_MS = 200
const SHEET_FRAME_PATH = '/buyflow2'

/** Clicks the shop's Google Pay button. Resolves when the sheet shows its buttons; it never approves the payment. */
export async function openGooglePay({ page, button }: { page: Page; button: Locator }): Promise<{ page: Page; frame: Frame }> {
  const payFrame = await findPayFrame({ page })
  const modifier = await payFrame.evaluate(() => {
    const open = window.open.bind(window)
    const onKeydown = (event: any) => {
      event.preventDefault()
      event.stopImmediatePropagation()
      const tab = open('about:blank')
      window.open = (url, ...rest) => {
        // pay.js opens a loading page, then the sheet, in the same window
        if (!tab || tab.closed || !String(url).startsWith('https://pay.google.com/')) return open(url, ...rest)
        tab.location.href = String(url)
        return tab
      }
    }
    window.focus()
    window.addEventListener('keydown', onKeydown, { once: true, capture: true })
    return navigator.platform.startsWith('Mac') ? 'Meta' : 'Control'
  })
  const [sheet] = await Promise.all([
    page.waitForEvent('popup', { timeout: OPEN_TIMEOUT_MS }),
    page.keyboard.press(`${modifier}+Enter`),
  ])
  try {
    await button.click()
    return { page: sheet, frame: await waitForSheetFrame({ sheet }) }
  } catch (error) {
    await sheet.close().catch(() => {})
    throw error
  }
}

/** The frame that runs pay.js: the page itself, or a payment provider's iframe. */
async function findPayFrame({ page }: { page: Page }): Promise<Frame> {
  for (const frame of page.frames()) {
    const flag = await frame
      .evaluate(() => {
        const api = (window as any).google?.payments?.api
        return api?.PaymentsClient ? Boolean(api.DisablePaymentHandler) : undefined
      })
      .catch(() => undefined)
    if (flag) return frame
    if (flag === false) {
      throw new Error(
        'openGooglePay: this page uses the native Google Pay sheet. Before page.goto, run: ' +
          'await page.addInitScript(() => { window.google = { payments: { api: { DisablePaymentHandler: true } } } })',
      )
    }
  }
  throw new Error('openGooglePay: Google Pay is not loaded on this page. Wait for its button to show, then retry.')
}

async function waitForSheetFrame({ sheet }: { sheet: Page }): Promise<Frame> {
  const deadline = Date.now() + SHEET_TIMEOUT_MS
  while (Date.now() < deadline) {
    const frame = sheet.frames().find((f) => f.url().includes(SHEET_FRAME_PATH))
    const ready = await frame?.evaluate(() => document.body.innerText.trim() !== '' && document.querySelector('button') !== null).catch(() => false)
    if (frame && ready) return frame
    await sleep(POLL_MS)
  }
  throw new Error('openGooglePay: the Google Pay sheet did not load. Check the shop page for an error.')
}
