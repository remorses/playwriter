import { createMCPClient } from './mcp-client.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { chromium } from '@xmorse/playwright-core'
import { getCDPSessionForPage } from './cdp-session.js'
import { getCdpUrl } from './utils.js'
import WebSocket from 'ws'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import {
  setupTestContext,
  cleanupTestContext,
  getExtensionServiceWorker,
  type TestContext,
  withTimeout,
  js,
  tryJsonParse,
  createSimpleServer,
  safeCloseCDPBrowser,
  findTestPageJs,
} from './test-utils.js'
import './test-declarations.js'

const TEST_PORT = 19987
const SERVER_URL = `http://127.0.0.1:${TEST_PORT}`
const JSON_HEADERS = { 'Content-Type': 'application/json' }

describe('Relay Core Tests', () => {
  let client: Awaited<ReturnType<typeof createMCPClient>>['client']
  let cleanup: (() => Promise<void>) | null = null
  let testCtx: TestContext | null = null

  beforeAll(async () => {
    testCtx = await setupTestContext({ port: TEST_PORT, tempDirPrefix: 'pw-test-', toggleExtension: true })

    const result = await createMCPClient({ port: TEST_PORT })
    client = result.client
    cleanup = result.cleanup
  }, 600000)

  afterAll(async () => {
    await cleanupTestContext(testCtx, cleanup)
    cleanup = null
    testCtx = null
  })

  const getBrowserContext = () => {
    if (!testCtx?.browserContext) throw new Error('Browser not initialized')
    return testCtx.browserContext
  }

  const ensureConnectedTabForExecute = async (): Promise<void> => {
    const browserContext = getBrowserContext()
    const serviceWorker = await getExtensionServiceWorker(browserContext)
    const connectedTabCount = await serviceWorker.evaluate(async () => {
      const state = globalThis.getExtensionState()
      return state.tabs.size
    })
    if (connectedTabCount > 0) {
      return
    }

    const page = await browserContext.newPage()
    await page.goto('about:blank')
    await page.bringToFront()

    await serviceWorker.evaluate(async () => {
      await globalThis.toggleExtensionForActiveTab()
    })

    await new Promise((r) => {
      setTimeout(r, 100)
    })
  }

  const createCliSession = async (): Promise<string> => {
    const response = await fetch(`${SERVER_URL}/cli/session/new`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({}),
    })
    const result = (await response.json()) as { id: string }
    return result.id
  }

  const executeCli = async ({ sessionId, code, timeout }: { sessionId: string; code: string; timeout?: number }) => {
    const response = await fetch(`${SERVER_URL}/cli/execute`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ sessionId, code, timeout }),
    })
    return (await response.json()) as { text: string; isError: boolean }
  }

  const deleteCliSession = async (sessionId: string): Promise<void> => {
    await fetch(`${SERVER_URL}/cli/session/delete`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ sessionId }),
    })
  }

  it('should inject script via addScriptTag through CDP relay', async () => {
    const browserContext = getBrowserContext()
    const serviceWorker = await withTimeout({
      promise: getExtensionServiceWorker(browserContext),
      timeoutMs: 5000,
      errorMessage: 'Timed out waiting for extension service worker for iframe test',
    })

    const page = await browserContext.newPage()
    const html = '<html><body><button id="btn">Click</button></body></html>'
    const dataUrl = `data:text/html,${encodeURIComponent(html)}`
    await page.goto(dataUrl)
    await page.bringToFront()

    await withTimeout({
      promise: serviceWorker.evaluate(async () => {
        await globalThis.toggleExtensionForActiveTab()
      }),
      timeoutMs: 10000,
      errorMessage: 'Timed out toggling extension for active tab',
    })
    await new Promise((r) => {
      setTimeout(r, 100)
    })

    const cdpSession = await withTimeout({
      promise: getCDPSessionForPage({ page }),
      timeoutMs: 10000,
      errorMessage: 'Timed out creating CDP session for page',
    })

    const hasGlobalBefore = await page.evaluate(() => {
      return Boolean((globalThis as { __testGlobal?: unknown }).__testGlobal)
    })
    expect(hasGlobalBefore).toBe(false)

    await withTimeout({
      promise: (async () => {
        await cdpSession.send('Page.enable')
        await cdpSession.send('Page.addScriptToEvaluateOnNewDocument', {
          source: 'globalThis.__testGlobal = { foo: "bar" }',
        })
        await page.reload({ waitUntil: 'domcontentloaded' })
      })(),
      timeoutMs: 10000,
      errorMessage: 'Timed out injecting script via CDP session',
    })

    const hasGlobalAfter = await page.evaluate(() => {
      return (globalThis as { __testGlobal?: unknown }).__testGlobal
    })
    expect(hasGlobalAfter).toEqual({ foo: 'bar' })

    await cdpSession.detach()
    await page.close()
  }, 60000)

  it('keeps browser download events inside the owning session', async () => {
    const owner = await createCliSession()
    const other = await createCliSession()
    const observer = new WebSocket(getCdpUrl({ port: TEST_PORT, sessionId: other }))
    const events: string[] = []
    observer.on('message', (data) => {
      const { method } = JSON.parse(data.toString())
      if (method?.includes('download')) events.push(method)
    })
    try {
      await new Promise<void>((resolve, reject) => {
        observer.once('open', resolve)
        observer.once('error', reject)
      })
      const result = await executeCli({
        sessionId: owner,
        code: js`
        const p = await context.newPage()
        const started = p.waitForEvent('download')
        await p.evaluate(() => {
          const a = document.createElement('a')
          a.href = URL.createObjectURL(new Blob(['private']))
          a.download = 'private-test.txt'
          a.click()
        })
        const download = await started
        await download.failure()
        await p.close()
        return download.suggestedFilename()
      `,
      })
      expect(result.text).toContain('[return value] private-test.txt')
      // A response on the observer socket guarantees all preceding events have arrived.
      await new Promise<void>((resolve) => {
        observer.on('message', (data) => {
          if (JSON.parse(data.toString()).id === 1) resolve()
        })
        observer.send(JSON.stringify({ id: 1, method: 'Target.getTargets' }))
      })
      expect(events).toEqual([])
    } finally {
      observer.close()
      await deleteCliSession(owner)
      await deleteCliSession(other)
    }
  })

  it('should emit download events for both Browser and Page domains in extension mode', async () => {
    const browserContext = getBrowserContext()
    const serviceWorker = await getExtensionServiceWorker(browserContext)
    const cdpLogger = testCtx!.cdpLogger
    const startedAt = new Date().toISOString()

    const server = await createSimpleServer({
      routes: {
        '/': `<!doctype html>
<html>
  <body>
    <button id="download-button">Download</button>
    <script>
      const button = document.getElementById('download-button');
      button.addEventListener('click', () => {
        const blob = new Blob(['playwriter-download-test'], { type: 'text/plain' });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = 'playwriter-download-test.txt';
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        setTimeout(() => {
          URL.revokeObjectURL(url);
        }, 1000);
      });
    </script>
  </body>
</html>`,
      },
    })

    const page = await browserContext.newPage()
    await page.goto(server.baseUrl, { waitUntil: 'domcontentloaded' })
    await page.bringToFront()

    await serviceWorker.evaluate(async () => {
      await globalThis.toggleExtensionForActiveTab()
    })

    const directBrowser = await withTimeout({
      promise: chromium.connectOverCDP(getCdpUrl({ port: TEST_PORT })),
      timeoutMs: 10000,
      errorMessage: 'Timed out connecting over CDP for download reproduction test',
    })

    const connectedPage = directBrowser
      .contexts()[0]
      .pages()
      .find((candidatePage) => {
        return candidatePage.url() === server.baseUrl + '/'
      })
    if (!connectedPage) {
      throw new Error('Connected page not found for download reproduction test')
    }

    const downloadResult = await Promise.all([
      connectedPage.waitForEvent('download', { timeout: 3000 }).then(
        (download) => {
          return { timedOut: false, suggestedFilename: download.suggestedFilename() }
        },
        (error: Error) => {
          return { timedOut: true, errorMessage: error.message }
        },
      ),
      connectedPage.click('#download-button'),
    ])

    expect(downloadResult[0]).toMatchInlineSnapshot(`
      {
        "suggestedFilename": "playwriter-download-test.txt",
        "timedOut": false,
      }
    `)

    await directBrowser.close()
    await page.close()
    await server.close()

    // The logger batches writes; flush so the file has every entry of this test
    await cdpLogger.flush()
    const newEntries = fs
      .readFileSync(cdpLogger.logFilePath, 'utf-8')
      .split('\n')
      .map((line) => {
        return tryJsonParse(line)
      })
      .filter((entry): entry is { timestamp: string; direction: string; message: { method?: string } } => {
        return Boolean(entry && typeof entry === 'object' && 'direction' in entry && 'message' in entry)
      })
      .filter((entry) => {
        return entry.timestamp >= startedAt
      })

    const methods = newEntries
      .map((entry) => {
        return {
          direction: entry.direction,
          method: typeof entry.message?.method === 'string' ? entry.message.method : 'response',
        }
      })
      .filter((entry) => {
        return (
          entry.method.includes('download') ||
          entry.method === 'Browser.setDownloadBehavior' ||
          entry.method === 'Page.setDownloadBehavior'
        )
      })

    const summary = {
      hasBrowserSetDownloadBehavior: methods.some((entry) => {
        return entry.direction === 'from-playwright' && entry.method === 'Browser.setDownloadBehavior'
      }),
      hasPageSetDownloadBehavior: methods.some((entry) => {
        return entry.direction === 'to-extension' && entry.method === 'Page.setDownloadBehavior'
      }),
      hasPageDownloadWillBegin: methods.some((entry) => {
        return entry.method === 'Page.downloadWillBegin'
      }),
      hasPageDownloadProgress: methods.some((entry) => {
        return entry.method === 'Page.downloadProgress'
      }),
      hasBrowserDownloadWillBegin: methods.some((entry) => {
        return entry.method === 'Browser.downloadWillBegin'
      }),
      hasBrowserDownloadProgress: methods.some((entry) => {
        return entry.method === 'Browser.downloadProgress'
      }),
    }

    expect(summary).toMatchInlineSnapshot(`
      {
        "hasBrowserDownloadProgress": true,
        "hasBrowserDownloadWillBegin": true,
        "hasBrowserSetDownloadBehavior": true,
        "hasPageDownloadProgress": true,
        "hasPageDownloadWillBegin": true,
        "hasPageSetDownloadBehavior": true,
      }
    `)
  }, 120000)

  it('should ignore duplicate dialog dismissals from multiple CDP clients', async () => {
    const browserContext = getBrowserContext()
    const serviceWorker = await getExtensionServiceWorker(browserContext)
    const logFilePath = `${process.cwd()}/relay-server.log`
    const logLineCountBefore = fs.existsSync(logFilePath)
      ? fs
          .readFileSync(logFilePath, 'utf-8')
          .split('\n')
          .filter((line) => {
            return line.trim().length > 0
          }).length
      : 0

    const server = await createSimpleServer({
      routes: {
        '/': `<!doctype html>
<html>
  <body>
    <button id="open-dialog">Open dialog</button>
    <script>
      document.getElementById('open-dialog').addEventListener('click', () => {
        alert('shared dialog')
      })
    </script>
  </body>
</html>`,
      },
    })

    const page = await browserContext.newPage()
    let browserA: Awaited<ReturnType<typeof chromium.connectOverCDP>> | null = null
    let browserB: Awaited<ReturnType<typeof chromium.connectOverCDP>> | null = null

    try {
      await page.goto(server.baseUrl, { waitUntil: 'domcontentloaded' })
      await page.bringToFront()

      await serviceWorker.evaluate(async () => {
        await globalThis.toggleExtensionForActiveTab()
      })

      await new Promise((r) => {
        setTimeout(r, 100)
      })

      browserA = await withTimeout({
        promise: chromium.connectOverCDP(getCdpUrl({ port: TEST_PORT })),
        timeoutMs: 10000,
        errorMessage: 'Timed out connecting first CDP client for dialog test',
      })
      browserB = await withTimeout({
        promise: chromium.connectOverCDP(getCdpUrl({ port: TEST_PORT })),
        timeoutMs: 10000,
        errorMessage: 'Timed out connecting second CDP client for dialog test',
      })

      const getConnectedPage = (browser: Awaited<ReturnType<typeof chromium.connectOverCDP>>) => {
        return browser
          .contexts()[0]
          ?.pages()
          .find((candidatePage) => {
            return candidatePage.url() === server.baseUrl + '/'
          })
      }

      const connectedPageA = getConnectedPage(browserA)
      const connectedPageB = getConnectedPage(browserB)

      expect(connectedPageA).toBeDefined()
      expect(connectedPageB).toBeDefined()

      await withTimeout({
        promise: connectedPageA!.click('#open-dialog'),
        timeoutMs: 5000,
        errorMessage: 'Timed out opening dialog with first CDP client',
      })

      const secondClientResult = await withTimeout({
        promise: connectedPageB!.evaluate(() => {
          return 2 + 2
        }),
        timeoutMs: 5000,
        errorMessage: 'Second CDP client stopped responding after shared dialog dismissal',
      })

      expect(secondClientResult).toBe(4)

      await new Promise((r) => {
        setTimeout(r, 200)
      })
    } finally {
      if (browserA) {
        await safeCloseCDPBrowser(browserA)
      }
      if (browserB) {
        await safeCloseCDPBrowser(browserB)
      }
      await page.close()
      await server.close()
    }

    const logLinesAfter = fs
      .readFileSync(logFilePath, 'utf-8')
      .split('\n')
      .filter((line) => {
        return line.trim().length > 0
      })
      .slice(logLineCountBefore)

    const unexpectedRelayCrashes = logLinesAfter.filter((line) => {
      return line.includes('Unhandled Rejection:')
    })

    expect(unexpectedRelayCrashes).toEqual([])
  }, 60000)

  it('keeps an in-flight evaluate and handles alive when a second CDP client connects', async () => {
    const browserContext = getBrowserContext()
    const serviceWorker = await getExtensionServiceWorker(browserContext)
    const server = await createSimpleServer({ routes: { '/': '<!doctype html><body><button>hi</button></body>' } })
    const page = await browserContext.newPage()
    let browserA: Awaited<ReturnType<typeof chromium.connectOverCDP>> | null = null
    let browserB: Awaited<ReturnType<typeof chromium.connectOverCDP>> | null = null
    try {
      await page.goto(server.baseUrl)
      await page.bringToFront()
      await serviceWorker.evaluate(async () => {
        await globalThis.toggleExtensionForActiveTab()
      })

      browserA = await chromium.connectOverCDP(getCdpUrl({ port: TEST_PORT }))
      const pageA = browserA
        .contexts()[0]
        .pages()
        .find((p) => {
          return p.url() === server.baseUrl + '/'
        })!
      const button = await pageA.$('button')
      const errorLine = (error: Error) => {
        return error.message.split('\n')[0]
      }
      const pending = pageA
        .evaluate(() => {
          return new Promise((resolve) => {
            setTimeout(() => {
              resolve('done')
            }, 1000)
          })
        })
        .catch(errorLine)

      browserB = await chromium.connectOverCDP(getCdpUrl({ port: TEST_PORT }))
      const pageB = browserB
        .contexts()[0]
        .pages()
        .find((p) => {
          return p.url() === server.baseUrl + '/'
        })!

      const results = await Promise.all([
        pending,
        button!.textContent().catch(errorLine),
        pageB.evaluate(() => {
          return document.querySelector('button')!.textContent
        }),
      ])
      expect(results).toMatchInlineSnapshot(`
        [
          "done",
          "hi",
          "hi",
        ]
      `)
    } finally {
      if (browserA) {
        await safeCloseCDPBrowser(browserA)
      }
      if (browserB) {
        await safeCloseCDPBrowser(browserB)
      }
      await page.close()
      await server.close()
    }
  }, 60000)

  it('should execute code and capture console output', async () => {
    await client.callTool({
      name: 'execute',
      arguments: {
        code: js`
          const newPage = await context.newPage();
          state.page = newPage;
          if (!state.pages) state.pages = [];
          state.pages.push(newPage);
        `,
      },
    })

    const result = await client.callTool({
      name: 'execute',
      arguments: {
        code: js`
          await state.page.goto('https://example.com');
          const title = await state.page.title();
          console.log('Page title:', title);
          return { url: state.page.url(), title };
        `,
      },
    })
    expect(result.content).toMatchInlineSnapshot(`
          [
            {
              "text": "Console output:
          [log] Page title: Example Domain

          [return value] { url: 'https://example.com/', title: 'Example Domain' }",
              "type": "text",
            },
          ]
        `)
    expect(result.content).toBeDefined()
  }, 30000)

  // Regression test for https://github.com/remorses/playwriter/issues/66.
  // route.fetch(), context.cookies() and context.addCookies() use root-session
  // Storage.getCookies/setCookies, which the relay runs as Network commands on a tab.
  it('should support route.fetch and context cookies in extension mode (issue #66)', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/api/data') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'fromApi=1; Path=/' })
        res.end(JSON.stringify({ cookie: req.headers.cookie || '' }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/html' })
      res.end('<!doctype html><html><body>route issue repro</body></html>')
    })
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve)
    })
    const address = server.address()
    if (!address || typeof address === 'string') {
      throw new Error('test server has no port')
    }
    const baseUrl = `http://127.0.0.1:${address.port}`

    try {
      const result = await client.callTool({
        name: 'execute',
        arguments: {
          code: js`
            const newPage = await context.newPage();
            state.issue66Page = newPage;
            await newPage.goto('${baseUrl}', { waitUntil: 'domcontentloaded' });
            await context.addCookies([{ name: 'fromTest', value: 'abc', url: '${baseUrl}' }]);

            await newPage.route('**/api/**', async (route) => {
              const response = await route.fetch();
              await route.fulfill({ response });
            });
            const body = await newPage.evaluate(async () => {
              return await fetch('/api/data').then((r) => r.json());
            });
            const cookies = await context.cookies('${baseUrl}');
            const names = cookies.map((c) => c.name).sort();
            const clearError = await context.clearCookies().then(() => null, (e) => e.message.split('\\n')[0]);
            return { body, names, clearError };
          `,
        },
      })

      expect(result.content).toMatchInlineSnapshot(`
        [
          {
            "text": "[return value] {
          body: { cookie: 'fromTest=abc' },
          names: [ 'fromApi', 'fromTest' ],
          clearError: 'browserContext.clearCookies: Protocol error (Storage.clearCookies): context.clearCookies() is not supported: in the user browser it deletes cookies for every site in the profile. Delete cookies by name with Network.deleteCookies on a page CDP session.'
        }",
            "type": "text",
          },
        ]
      `)
    } finally {
      await client.callTool({
        name: 'execute',
        arguments: {
          code: js`
            await state.issue66Page?.close();
            delete state.issue66Page;
          `,
        },
      })
      server.closeAllConnections()
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
    }
  }, 30000)

  it('should warn when waitForTimeout calls in one execute sum over 3s', async () => {
    const result = await client.callTool({
      name: 'execute',
      arguments: {
        code: js`
          const page = await context.newPage();
          await page.waitForTimeout(100);
          // Counted when called, so closing the page keeps the test fast.
          const longWait = page.waitForTimeout(3500).catch(() => {});
          await page.close();
          await longWait;
        `,
      },
    })
    expect(result.content).toMatchInlineSnapshot(`
      [
        {
          "text": "[WARNING] waitForTimeout() calls add up to 3.6s in this call. Wait for the content instead: page.waitForFunction(() => /€\\s?\\d/.test(document.body.innerText)), locator.waitFor(), or Promise.all([page.waitForResponse(...), button.click()]).",
          "type": "text",
        },
      ]
    `)
  }, 30000)

  it('should expose cloud cookie transfer in local CLI sessions', async () => {
    const createResponse = await fetch(`${SERVER_URL}/cli/session/new`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({}),
    })
    const { id: sessionId } = (await createResponse.json()) as { id: string }

    try {
      const response = await fetch(`${SERVER_URL}/cli/execute`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          sessionId,
          code: `return {
            browsersList: typeof cloud.browsers.list,
            sendCookies: typeof cloud.sendCookies,
          }`,
        }),
      })
      const result = (await response.json()) as { text: string; isError: boolean }
      expect(result).toMatchInlineSnapshot(`
        {
          "images": [],
          "isCloud": false,
          "isError": false,
          "screenshots": [],
          "text": "[return value] { browsersList: 'function', sendCookies: 'function' }",
        }
      `)
    } finally {
      await fetch(`${SERVER_URL}/cli/session/delete`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ sessionId }),
      })
    }
  })

  it('should read cookies via Network.getCookies through page CDP session', async () => {
    const browserContext = getBrowserContext()
    const serviceWorker = await getExtensionServiceWorker(browserContext)

    const server = await createSimpleServer({
      routes: {
        '/': '<!doctype html><html><body>cookies test</body></html>',
      },
    })

    const page = await browserContext.newPage()
    try {
      await page.goto(server.baseUrl, { waitUntil: 'domcontentloaded' })
      await page.bringToFront()

      await serviceWorker.evaluate(async () => {
        await globalThis.toggleExtensionForActiveTab()
      })

      await new Promise((r) => {
        setTimeout(r, 200)
      })

      await page.evaluate(() => {
        document.cookie = 'issue66=ok; path=/'
      })

      const cdpSession = await getCDPSessionForPage({ page })
      const cookiesResult = await cdpSession.send('Network.getCookies', { urls: [page.url()] })
      const cookie = cookiesResult.cookies.find((value) => {
        return value.name === 'issue66'
      })
      expect(cookie?.value).toBe('ok')
    } finally {
      await page.close()
      await server.close()
    }
  }, 30000)

  it('should show extension as connected for pages created via newPage()', async () => {
    const browserContext = getBrowserContext()
    const serviceWorker = await getExtensionServiceWorker(browserContext)

    // Create a page via MCP (which uses context.newPage())
    await client.callTool({
      name: 'execute',
      arguments: {
        code: js`
          const newPage = await context.newPage();
          state.testPage = newPage;
          await newPage.goto('https://example.com/mcp-test');
          return newPage.url();
        `,
      },
    })

    // Get extension state to verify the page is marked as connected
    const extensionState = await serviceWorker.evaluate(async () => {
      const state = globalThis.getExtensionState()
      const tabs = await chrome.tabs.query({})
      const testTab = tabs.find((t: any) => t.url?.includes('mcp-test'))
      return {
        connected: !!testTab && !!testTab.id && state.tabs.has(testTab.id),
        tabId: testTab?.id,
        tabInfo: testTab?.id ? state.tabs.get(testTab.id) : null,
        connectionState: state.connectionState,
      }
    })

    expect(extensionState.connected).toBe(true)
    expect(extensionState.tabInfo?.state).toBe('connected')
    expect(extensionState.connectionState).toBe('connected')

    // Clean up
    await client.callTool({
      name: 'execute',
      arguments: {
        code: js`
          if (state.testPage) {
            await state.testPage.close();
            delete state.testPage;
          }
        `,
      },
    })
  }, 30000)

  const snapshotTestCases = [
    {
      name: 'hacker-news',
      url: 'https://news.ycombinator.com/item?id=1',
      expectedContent: ['role=link', 'Hacker News'],
      waitForCode: js`
        await state.page.locator('a[href="news"]').first().waitFor({ timeout: 10000 });
        await state.page.locator('a[href^="user?id="]').first().waitFor({ timeout: 10000 });
      `,
    },
    {
      name: 'shadcn-ui',
      url: 'https://ui.shadcn.com/',
      expectedContent: ['shadcn'],
      waitForCode: js`
        await state.page.getByRole('link', { name: 'Get Started' }).first().waitFor({ timeout: 10000 });
        // shadcn.com is a Next.js SPA that keeps navigating/hydrating after load;
        // wait for the network to settle so snapshot() is not captured mid-navigation.
        await state.page.waitForLoadState('networkidle');
      `,
    },
  ]

  for (const testCase of snapshotTestCases) {
    it(`should get accessibility snapshot of ${testCase.name}`, async () => {
      await client.callTool({
        name: 'execute',
        arguments: {
          code: js`
              const newPage = await context.newPage();
              state.page = newPage;
              if (!state.pages) state.pages = [];
              state.pages.push(newPage);
            `,
        },
      })

      // Capture interactiveOnly=true snapshot (default)
      const interactiveResult = await client.callTool({
        name: 'execute',
        arguments: {
          // goto + waitFor each allow up to 10s; the default 10s exec window is
          // too tight for slow external sites, so widen it for this one call.
          timeout: 40000,
          code: js`
              // External pages can expose a partial AX tree right after domcontentloaded,
              // so wait for stable page-specific content before snapshotting.
              await state.page.goto('${testCase.url}', { waitUntil: 'domcontentloaded' });
              ${testCase.waitForCode}
              const snap = await snapshot({ page: state.page, showDiffSinceLastCall: false, interactiveOnly: true });
              return snap;
            `,
        },
      })

      const interactiveData =
        typeof interactiveResult === 'object' && interactiveResult.content?.[0]?.text
          ? tryJsonParse(interactiveResult.content[0].text)
          : interactiveResult
      await expect(interactiveData).toMatchFileSnapshot(`snapshots/${testCase.name}-accessibility-interactive.md`)
      expect(interactiveResult.content).toBeDefined()
      for (const expected of testCase.expectedContent) {
        expect(interactiveData).toContain(expected)
      }

      // Capture interactiveOnly=false snapshot (full tree)
      const fullResult = await client.callTool({
        name: 'execute',
        arguments: {
          code: js`
              const snap = await snapshot({ page: state.page, showDiffSinceLastCall: false, interactiveOnly: false });
              return snap;
            `,
        },
      })

      const fullData =
        typeof fullResult === 'object' && fullResult.content?.[0]?.text
          ? tryJsonParse(fullResult.content[0].text)
          : fullResult
      await expect(fullData).toMatchFileSnapshot(`snapshots/${testCase.name}-accessibility-full.md`)
      expect(fullResult.content).toBeDefined()
      for (const expected of testCase.expectedContent) {
        expect(fullData).toContain(expected)
      }
    }, 60000)
  }

  it('should close all created pages', async () => {
    const result = await client.callTool({
      name: 'execute',
      arguments: {
        code: js`
          if (state.pages && state.pages.length > 0) {
            for (const page of state.pages) {
              await page.close();
            }
            const closedCount = state.pages.length;
            state.pages = [];
            return { closedCount };
          }
          return { closedCount: 0 };
        `,
      },
    })
  })

  it('should capture browser console logs with getLatestLogs', async () => {
    // Ensure clean state and clear any existing logs
    const resetResult = await client.callTool({
      name: 'execute',
      arguments: {
        code: js`
          // Clear any existing logs from previous tests
          clearAllLogs();
          console.log('Cleared all existing logs');

          // Verify connection is working
          const pages = context.pages();
          console.log('Current pages count:', pages.length);

          return { success: true, pagesCount: pages.length };
        `,
      },
    })
    console.log('Cleanup result:', resetResult)

    // Create a new page for this test
    await client.callTool({
      name: 'execute',
      arguments: {
        code: js`
          const newPage = await context.newPage();
          state.testLogPage = newPage;
          await newPage.goto('about:blank');
        `,
      },
    })

    // Generate some console logs in the browser
    await client.callTool({
      name: 'execute',
      arguments: {
        code: js`
          await state.testLogPage.evaluate(() => {
            console.log('Test log 12345');
            console.error('Test error 67890');
            console.warn('Test warning 11111');
            console.log('Test log 2 with', { data: 'object' });
            setTimeout(() => { throw new Error('Test pageerror 22222'); }, 0);
          });
          // Wait for logs to be captured
          await new Promise(resolve => setTimeout(resolve, 100));
        `,
      },
    })

    // Test getting all logs
    const allLogsResult = await client.callTool({
      name: 'execute',
      arguments: {
        code: js`
          const logs = await getLatestLogs({ page: state.testLogPage });
          logs.forEach(log => console.log(log));
        `,
      },
    })

    const output = (allLogsResult as any).content[0].text
    expect(output).toContain('[log] Test log 12345')
    expect(output).toContain('[error] Test error 67890')
    expect(output).toContain('[warning] Test warning 11111')
    expect(output).toContain('[pageerror] Test pageerror 22222')

    // Test filtering by search string
    const errorLogsResult = await client.callTool({
      name: 'execute',
      arguments: {
        code: js`
          const logs = await getLatestLogs({ page: state.testLogPage, search: 'error' });
          logs.forEach(log => console.log(log));
        `,
      },
    })

    const errorOutput = (errorLogsResult as any).content[0].text
    expect(errorOutput).toContain('[error] Test error 67890')
    // With context lines (5 above/below), nearby logs are also included
    expect(errorOutput).toContain('[log] Test log 12345')

    // Test that logs persist across page reload
    await client.callTool({
      name: 'execute',
      arguments: {
        code: js`
          // First add a log before reload
          await state.testLogPage.evaluate(() => {
            console.log('Before reload 99999');
          });
          await new Promise(resolve => setTimeout(resolve, 100));
        `,
      },
    })

    // Verify the log exists
    const beforeReloadResult = await client.callTool({
      name: 'execute',
      arguments: {
        code: js`
          const logs = await getLatestLogs({ page: state.testLogPage });
          console.log('Logs before reload:', logs.length);
          logs.forEach(log => console.log(log));
        `,
      },
    })

    const beforeReloadOutput = (beforeReloadResult as any).content[0].text
    expect(beforeReloadOutput).toContain('[log] Before reload 99999')

    // Reload the page
    await client.callTool({
      name: 'execute',
      arguments: {
        code: js`
          await state.testLogPage.reload();
          await state.testLogPage.evaluate(() => {
            console.log('After reload 88888');
          });
          await new Promise(resolve => setTimeout(resolve, 100));
        `,
      },
    })

    // Check logs after reload - old logs persist (no longer cleared on navigation)
    // so both pre- and post-reload logs are present. Use sinceLastCall to get
    // only new logs if needed.
    const afterReloadResult = await client.callTool({
      name: 'execute',
      arguments: {
        code: js`
          const logs = await getLatestLogs({ page: state.testLogPage });
          console.log('Logs after reload:', logs.length);
          logs.forEach(log => console.log(log));
        `,
      },
    })

    const afterReloadOutput = (afterReloadResult as any).content[0].text
    expect(afterReloadOutput).toContain('[log] After reload 88888')
    expect(afterReloadOutput).toContain('[log] Before reload 99999')

    // Clean up
    await client.callTool({
      name: 'execute',
      arguments: {
        code: js`
          await state.testLogPage.close();
          delete state.testLogPage;
        `,
      },
    })
  }, 30000)

  it('returns a structured error when the selected extension disconnected', async () => {
    const response = await fetch(`${SERVER_URL}/cli/session/new`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ extensionId: 'disconnected-extension' }),
    })

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({
      code: 'extension_connection_lost',
      error: 'Extension not connected: disconnected-extension',
    })
  })

  it('serializes executions within one CLI session', async () => {
    await ensureConnectedTabForExecute()
    const sessionId = await createCliSession()
    // The sandbox fs only allows the session cwd and the temp dir, and the relay's cwd is not this folder
    const signalPath = path.join(os.tmpdir(), `execution-started-${sessionId}`)
    fs.mkdirSync(path.dirname(signalPath), { recursive: true })
    fs.rmSync(signalPath, { force: true })

    try {
      const first = executeCli({
        sessionId,
        code: `
          state.order = ['first-start']
          require('node:fs').writeFileSync(${JSON.stringify(signalPath)}, 'started')
          await new Promise((resolve) => setTimeout(resolve, 150))
          state.order.push('first-end')
        `,
      })
      await withTimeout({
        promise: (async () => {
          while (!fs.existsSync(signalPath)) {
            await new Promise<void>((resolve) => {
              setTimeout(resolve, 10)
            })
          }
        })(),
        timeoutMs: 2000,
        errorMessage: 'First session execution did not start',
      })
      const second = executeCli({ sessionId, code: `state.order.push('second'); return state.order` })

      const [firstResult, secondResult] = await Promise.all([first, second])
      expect(firstResult.isError).toBe(false)
      expect(secondResult).toMatchObject({
        isError: false,
        text: expect.stringContaining("[ 'first-start', 'first-end', 'second' ]"),
      })
    } finally {
      fs.rmSync(signalPath, { force: true })
      await deleteCliSession(sessionId)
    }
  })

  it('aborts a timed-out script so the next execute runs at once without interleaving', async () => {
    await ensureConnectedTabForExecute()
    const sessionId = await createCliSession()

    try {
      const timedOut = await executeCli({
        sessionId,
        timeout: 300,
        code: `
          await new Promise((resolve) => setTimeout(resolve, 600))
          state.signalAborted = signal.aborted
          await context.pages()[0].title()
          state.afterBrowserCall = true
        `,
      })
      expect(timedOut.isError).toBe(true)
      expect(timedOut.text).toContain('timed out after 300ms and was aborted')

      // Runs while the old script is still sleeping; its own Playwright calls must work
      const next = await executeCli({ sessionId, code: `await context.pages()[0].title(); return 'next ran'` })
      expect(next).toMatchObject({ isError: false, text: expect.stringContaining('next ran') })

      await new Promise<void>((resolve) => {
        setTimeout(resolve, 600)
      })
      const after = await executeCli({ sessionId, code: `return [state.signalAborted, state.afterBrowserCall]` })
      expect(after.isError).toBe(false)
      expect(after.text).toContain('[ true, undefined ]')
    } finally {
      await deleteCliSession(sessionId)
    }
  }, 30000)

  it('cancels a Playwright action still running when execute times out', async () => {
    await ensureConnectedTabForExecute()
    const sessionId = await createCliSession()

    try {
      const timedOut = await executeCli({ sessionId, timeout: 300, code: `await context.pages()[0].click('#late-button')` })
      expect(timedOut.isError).toBe(true)

      // Without server-side cancel, the pending click would fire once the button appears
      const result = await executeCli({
        sessionId,
        code: `
          const target = context.pages()[0]
          await target.evaluate(() => {
            const button = document.createElement('button')
            button.id = 'late-button'
            button.onclick = () => { window.lateClicked = true }
            document.body.append(button)
          })
          await target.waitForTimeout(1500)
          const clicked = await target.evaluate(() => window.lateClicked === true)
          await target.evaluate(() => document.getElementById('late-button').remove())
          return clicked
        `,
      })
      expect(result).toMatchObject({ isError: false, text: expect.stringContaining('false') })
    } finally {
      await deleteCliSession(sessionId)
    }
  }, 30000)

  it('restores the page UI when a screenshot capture fails', async () => {
    await ensureConnectedTabForExecute()
    const sessionId = await createCliSession()

    try {
      const result = await executeCli({
        sessionId,
        code: `
          const target = context.pages()[0]
          const cdp = await getCDPSession({ page: target })
          let captureError = null
          try {
            await cdp.send('Page.captureScreenshot', { format: 'not-a-format' })
          } catch (error) {
            captureError = error.message
          }
          const stillHidden = await target.evaluate(() => getComputedStyle(document.documentElement).scrollbarWidth === 'none')
          return { captureFailed: Boolean(captureError), stillHidden }
        `,
      })
      expect(result.isError).toBe(false)
      expect(result.text).toContain('captureFailed: true')
      expect(result.text).toContain('stillHidden: false')
    } finally {
      await deleteCliSession(sessionId)
    }
  }, 30000)

  it('invalidates snapshot refs and diff state after navigation', async () => {
    await ensureConnectedTabForExecute()
    const pageServer = await createSimpleServer({
      routes: {
        '/old': '<!doctype html><button>Old page</button>',
        '/new': '<!doctype html><button>New page</button>',
      },
    })
    const sessionId = await createCliSession()

    try {
      const first = await executeCli({
        sessionId,
        code: `
        state.page = await context.newPage()
        await state.page.goto('${pageServer.baseUrl}/old')
        await snapshot({ page: state.page })
        state.oldRef = Array.from({ length: 20 }, (_, index) => 'e' + index).find((ref) => {
          return refToLocator({ ref, page: state.page })?.includes('Old page')
        })
        return state.oldRef
      `,
      })
      expect(first.text).toContain('[return value] e')
      expect(first.isError).toBe(false)

      const second = await executeCli({
        sessionId,
        code: `
        await state.page.goto('${pageServer.baseUrl}/new')
        const staleLocator = refToLocator({ ref: state.oldRef, page: state.page })
        const nextSnapshot = await snapshot({ page: state.page })
        return { staleLocator, nextSnapshot }
      `,
      })
      expect(second).toMatchObject({
        isError: false,
        text: expect.stringContaining('staleLocator: null'),
      })
      expect(second.text).toContain('New page')
      expect(second.text).not.toContain('Old page')
      expect(second.text).not.toContain('snapshot diff')
    } finally {
      await executeCli({ sessionId, code: `if (state.page && !state.page.isClosed()) await state.page.close()` })
      await deleteCliSession(sessionId)
      await pageServer.close()
    }
  })

  it('should include uncaught errors from only the CLI session tracked page', async () => {
    const browserContext = getBrowserContext()
    const serviceWorker = await getExtensionServiceWorker(browserContext)
    const pageA = await browserContext.newPage()
    const pageB = await browserContext.newPage()

    let sessionA = ''
    let sessionB = ''
    try {
      await pageA.goto('data:text/html,<title>tracked-agent-a</title>')
      await pageA.bringToFront()
      await serviceWorker.evaluate(async () => {
        await globalThis.toggleExtensionForActiveTab()
      })
      await pageB.goto('data:text/html,<title>tracked-agent-b</title>')
      await pageB.bringToFront()
      await serviceWorker.evaluate(async () => {
        await globalThis.toggleExtensionForActiveTab()
      })

      sessionA = await createCliSession()
      sessionB = await createCliSession()
      await executeCli({
        sessionId: sessionA,
        code: `state.page = context.pages().find((page) => page.url().includes('tracked-agent-a'))`,
      })
      await executeCli({
        sessionId: sessionB,
        code: `state.page = context.pages().find((page) => page.url().includes('tracked-agent-b')); state.pageError = state.page.waitForEvent('pageerror')`,
      })

      const sessionAResult = await executeCli({
        sessionId: sessionA,
        code: js`
          const otherPage = context.pages().find((page) => page.url().includes('tracked-agent-b'));
          const pageError = state.page.waitForEvent('pageerror');
          await state.page.evaluate(() => setTimeout(() => { throw new Error('tracked-agent-a-error'); }, 0));
          await otherPage.evaluate(() => setTimeout(() => { throw new Error('tracked-agent-b-error'); }, 0));
          await pageError;
        `,
      })
      expect(sessionAResult.text).toContain('[PAGE ERROR] tracked-agent-a-error')
      expect(sessionAResult.text).not.toContain('tracked-agent-b-error')
      expect(sessionAResult.isError).toBe(false)

      const sessionBResult = await executeCli({
        sessionId: sessionB,
        code: 'await state.pageError; return state.page.url()',
      })
      expect(sessionBResult.text).toContain('[PAGE ERROR] tracked-agent-b-error')
      expect(sessionBResult.text).not.toContain('tracked-agent-a-error')
      expect(sessionBResult.isError).toBe(false)
    } finally {
      await Promise.all([pageA.close(), pageB.close()])
      await Promise.all(
        [sessionA, sessionB].filter(Boolean).map(async (sessionId) => {
          await deleteCliSession(sessionId)
        }),
      )
    }
  }, 30000)

  it('should keep logs separate between different pages', async () => {
    // Clear any existing logs from previous tests
    await client.callTool({
      name: 'execute',
      arguments: {
        code: js`
          clearAllLogs();
          console.log('Cleared all existing logs for second log test');
        `,
      },
    })

    // Create two pages
    await client.callTool({
      name: 'execute',
      arguments: {
        code: js`
          state.pageA = await context.newPage();
          state.pageB = await context.newPage();
          await state.pageA.goto('about:blank');
          await state.pageB.goto('about:blank');
        `,
      },
    })

    // Generate logs in page A
    await client.callTool({
      name: 'execute',
      arguments: {
        code: js`
          await state.pageA.evaluate(() => {
            console.log('PageA log 11111');
            console.error('PageA error 22222');
          });
          await new Promise(resolve => setTimeout(resolve, 100));
        `,
      },
    })

    // Generate logs in page B
    await client.callTool({
      name: 'execute',
      arguments: {
        code: js`
          await state.pageB.evaluate(() => {
            console.log('PageB log 33333');
            console.error('PageB error 44444');
          });
          await new Promise(resolve => setTimeout(resolve, 100));
        `,
      },
    })

    // Check logs for page A - should only have page A logs
    const pageALogsResult = await client.callTool({
      name: 'execute',
      arguments: {
        code: js`
          const logs = await getLatestLogs({ page: state.pageA });
          console.log('Page A logs:', logs.length);
          logs.forEach(log => console.log(log));
        `,
      },
    })

    const pageAOutput = (pageALogsResult as any).content[0].text
    expect(pageAOutput).toContain('[log] PageA log 11111')
    expect(pageAOutput).toContain('[error] PageA error 22222')
    expect(pageAOutput).not.toContain('PageB')

    // Check logs for page B - should only have page B logs
    const pageBLogsResult = await client.callTool({
      name: 'execute',
      arguments: {
        code: js`
          const logs = await getLatestLogs({ page: state.pageB });
          console.log('Page B logs:', logs.length);
          logs.forEach(log => console.log(log));
        `,
      },
    })

    const pageBOutput = (pageBLogsResult as any).content[0].text
    expect(pageBOutput).toContain('[log] PageB log 33333')
    expect(pageBOutput).toContain('[error] PageB error 44444')
    expect(pageBOutput).not.toContain('PageA')

    // Check all logs - should have logs from both pages
    const allLogsResult = await client.callTool({
      name: 'execute',
      arguments: {
        code: js`
          const logs = [
            ...(await getLatestLogs({ page: state.pageA })),
            ...(await getLatestLogs({ page: state.pageB })),
          ];
          console.log('All logs:', logs.length);
          logs.forEach(log => console.log(log));
        `,
      },
    })

    const allOutput = (allLogsResult as any).content[0].text
    expect(allOutput).toContain('[log] PageA log 11111')
    expect(allOutput).toContain('[log] PageB log 33333')

    // Test that reloading page A preserves logs (no longer cleared on navigation)
    await client.callTool({
      name: 'execute',
      arguments: {
        code: js`
          await state.pageA.reload();
          await state.pageA.evaluate(() => {
            console.log('PageA after reload 55555');
          });
          await new Promise(resolve => setTimeout(resolve, 100));
        `,
      },
    })

    // Check page A logs - logs persist across navigation, so both old and new are present
    const pageAAfterReloadResult = await client.callTool({
      name: 'execute',
      arguments: {
        code: js`
          const logs = await getLatestLogs({ page: state.pageA });
          console.log('Page A logs after reload:', logs.length);
          logs.forEach(log => console.log(log));
        `,
      },
    })

    const pageAAfterReloadOutput = (pageAAfterReloadResult as any).content[0].text
    expect(pageAAfterReloadOutput).toContain('[log] PageA after reload 55555')
    expect(pageAAfterReloadOutput).toContain('[log] PageA log 11111')

    // Check page B logs - should still have original logs
    const pageBAfterAReloadResult = await client.callTool({
      name: 'execute',
      arguments: {
        code: js`
          const logs = await getLatestLogs({ page: state.pageB });
          console.log('Page B logs after A reload:', logs.length);
          logs.forEach(log => console.log(log));
        `,
      },
    })

    const pageBAfterAReloadOutput = (pageBAfterAReloadResult as any).content[0].text
    expect(pageBAfterAReloadOutput).toContain('[log] PageB log 33333')
    expect(pageBAfterAReloadOutput).toContain('[error] PageB error 44444')

    // Test that logs are deleted when page is closed
    await client.callTool({
      name: 'execute',
      arguments: {
        code: js`
          // Close page A
          await state.pageA.close();
          await new Promise(resolve => setTimeout(resolve, 100));
        `,
      },
    })

    // Check all logs - page A logs should be gone
    const logsAfterCloseResult = await client.callTool({
      name: 'execute',
      arguments: {
        code: js`
          const logs = await getLatestLogs({ page: state.pageB });
          console.log('All logs after closing page A:', logs.length);
          logs.forEach(log => console.log(log));
        `,
      },
    })

    const logsAfterCloseOutput = (logsAfterCloseResult as any).content[0].text
    expect(logsAfterCloseOutput).not.toContain('PageA')
    expect(logsAfterCloseOutput).toContain('[log] PageB log 33333')

    // Clean up remaining page
    await client.callTool({
      name: 'execute',
      arguments: {
        code: js`
          await state.pageB.close();
          delete state.pageA;
          delete state.pageB;
        `,
      },
    })
  }, 30000)

  it('should capture console logs from cross-origin iframes', async () => {
    // Two servers on different ports = different origins
    const iframeServer = await createSimpleServer({
      routes: {
        '/iframe.html': `<!doctype html><html><body>
          <script>
            console.log('iframe-log-ALPHA');
            console.error('iframe-error-BETA');
            console.warn('iframe-warn-GAMMA');
          </script>
          <p>cross-origin iframe</p>
        </body></html>`,
      },
    })

    const parentServer = await createSimpleServer({
      routes: {
        '/': `<!doctype html><html><body>
          <script>console.log('parent-log-DELTA');</script>
          <iframe src="${iframeServer.baseUrl}/iframe.html"></iframe>
        </body></html>`,
      },
    })

    try {
      // Clear logs and navigate to the parent page with cross-origin iframe
      await client.callTool({
        name: 'execute',
        arguments: {
          code: js`
            clearAllLogs();
            state.iframePage = await context.newPage();
            await state.iframePage.goto('${parentServer.baseUrl}', { waitUntil: 'networkidle' });
            // Wait for iframe to load and logs to be captured
            await state.iframePage.frameLocator('iframe').locator('p').waitFor({ timeout: 5000 });
            await new Promise(resolve => setTimeout(resolve, 500));
          `,
        },
      })

      // Retrieve logs and verify both parent and iframe logs are captured
      const logsResult = await client.callTool({
        name: 'execute',
        arguments: {
          code: js`
            const logs = await getLatestLogs({ page: state.iframePage });
            console.log('Cross-origin iframe logs count:', logs.length);
            logs.forEach(log => console.log(log));
          `,
        },
      })

      const output = (logsResult as any).content[0].text
      // Parent page log
      expect(output).toContain('parent-log-DELTA')
      // Cross-origin iframe logs
      expect(output).toContain('iframe-log-ALPHA')
      expect(output).toContain('iframe-error-BETA')
      expect(output).toContain('iframe-warn-GAMMA')

      // Clean up
      await client.callTool({
        name: 'execute',
        arguments: {
          code: js`
            await state.iframePage.close();
            delete state.iframePage;
          `,
        },
      })
    } finally {
      await Promise.all([parentServer.close(), iframeServer.close()])
    }
  }, 60000)

  it(
    'should preserve system color scheme instead of forcing light mode',
    async () => {
      const browserContext = getBrowserContext()
      const serviceWorker = await getExtensionServiceWorker(browserContext)

      const page = await browserContext.newPage()
      await page.goto('https://example.com')
      await page.bringToFront()

      // test-utils launches with colorScheme: 'dark', so before MCP connection
      // the browser should report dark mode
      const colorSchemeBefore = await page.evaluate(() => {
        return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
      })
      expect(colorSchemeBefore).toBe('dark')

      await serviceWorker.evaluate(async () => {
        await globalThis.toggleExtensionForActiveTab()
      })
      await new Promise((r) => setTimeout(r, 500))

      const result = await client.callTool({
        name: 'execute',
        arguments: {
          code: js`
                    const pages = context.pages();
                    const urls = pages.map(p => p.url());
                    const targetPage = pages.find(p => p.url().includes('example.com'));
                    if (!targetPage) {
                        return { error: 'Page not found', urls };
                    }
                    const isDark = await targetPage.evaluate(() => window.matchMedia('(prefers-color-scheme: dark)').matches);
                    const isLight = await targetPage.evaluate(() => window.matchMedia('(prefers-color-scheme: light)').matches);
                    return { matchesDark: isDark, matchesLight: isLight };
                `,
        },
      })

      console.log('Color scheme after MCP connection:', result.content)

      // After MCP connection, color scheme should NOT be forced to light.
      // The page.ts default is now 'no-override', so the browser's actual
      // color scheme (dark, from test-utils launch config) should be preserved.
      expect(result.content).toMatchInlineSnapshot(`
        [
          {
            "text": "[return value] { matchesDark: true, matchesLight: false }",
            "type": "text",
          },
        ]
      `)

      await page.close()
    },
    60000,
  )

  it('should get clean HTML with getCleanHTML', async () => {
    const browserContext = getBrowserContext()
    const serviceWorker = await getExtensionServiceWorker(browserContext)

    const page = await browserContext.newPage()
    await page.setContent(`
            <html>
                <head>
                    <style>.hidden { display: none; }</style>
                    <script>console.log('test')</script>
                </head>
                <body>
                    <div class="container" data-testid="main">
                        <h1>Hello World</h1>
                        <button id="btn" aria-label="Click me">Submit</button>
                        <a href="/about" title="About page">About</a>
                        <input type="text" placeholder="Enter name" />
                    </div>
                </body>
            </html>
        `)
    await page.bringToFront()

    await serviceWorker.evaluate(async () => {
      await globalThis.toggleExtensionForActiveTab()
    })

    // Test basic getCleanHTML
    const result = await client.callTool({
      name: 'execute',
      arguments: {
        code: js`
                    ${findTestPageJs('Hello World')}
                    const html = await getCleanHTML({ locator: testPage.locator('body') });
                    return html;
                `,
        timeout: 15000,
      },
    })

    expect(result.isError).toBeFalsy()
    const text = (result.content as any)[0]?.text || ''

    // Inline snapshot of cleaned HTML
    expect(text).toMatchInlineSnapshot(`
          "[return value] <div data-testid="main">
           <h1>Hello World</h1>
           <button aria-label="Click me">Submit</button>
           <a href="/about" title="About page">About</a>
           <input type="text" placeholder="Enter name">
          </div>"
        `)

    // Should NOT contain script/style tags (they're removed)
    expect(text).not.toContain('<script')
    expect(text).not.toContain('<style')
    expect(text).not.toContain('console.log')

    // Test search functionality
    const searchResult = await client.callTool({
      name: 'execute',
      arguments: {
        code: js`
                    ${findTestPageJs('Hello World')}
                    const html = await getCleanHTML({ locator: testPage, search: /button/i });
                    return html;
                `,
        timeout: 15000,
      },
    })

    expect(searchResult.isError).toBeFalsy()
    const searchText = (searchResult.content as any)[0]?.text || ''
    expect(searchText).toContain('button')

    await page.close()
  }, 60000)

  it('should extract page content as markdown with getPageMarkdown', async () => {
    const browserContext = getBrowserContext()
    const serviceWorker = await getExtensionServiceWorker(browserContext)

    const page = await browserContext.newPage()
    // Create a realistic article-like page structure
    await page.setContent(`
            <html>
                <head>
                    <title>Test Article Title</title>
                    <meta name="author" content="John Doe">
                    <script>console.log('analytics')</script>
                    <style>.nav { background: blue; }</style>
                </head>
                <body>
                    <nav class="nav">
                        <a href="/">Home</a>
                        <a href="/about">About</a>
                    </nav>
                    <article>
                        <h1>Test Article Title</h1>
                        <p>This is the first paragraph of the article content.</p>
                        <p>This is the second paragraph with more details about the topic.</p>
                        <p>The article continues with important information here.</p>
                    </article>
                    <aside>
                        <h3>Related Posts</h3>
                        <ul><li>Post 1</li><li>Post 2</li></ul>
                    </aside>
                    <footer>Copyright 2024</footer>
                </body>
            </html>
        `)
    await page.bringToFront()

    await serviceWorker.evaluate(async () => {
      await globalThis.toggleExtensionForActiveTab()
    })

    // Test basic getPageMarkdown
    const result = await client.callTool({
      name: 'execute',
      arguments: {
        code: js`
                    ${findTestPageJs('Test Article Title')}
                    const content = await getPageMarkdown({ page: testPage });
                    console.log(content);
                `,
        timeout: 15000,
      },
    })

    expect(result.isError).toBeFalsy()
    const text = (result.content as any)[0]?.text || ''

    // Snapshot the full output
    await expect(text).toMatchFileSnapshot('./snapshots/page-markdown-output.txt')

    // Should contain article content
    expect(text).toContain('Test Article Title')
    expect(text).toContain('first paragraph')
    expect(text).toContain('second paragraph')

    // Should NOT contain script/style content
    expect(text).not.toContain('analytics')
    expect(text).not.toContain('background: blue')

    // Test search functionality
    const searchResult = await client.callTool({
      name: 'execute',
      arguments: {
        code: js`
                    ${findTestPageJs('Test Article Title')}
                    const content = await getPageMarkdown({ page: testPage, search: /important/i, showDiffSinceLastCall: false });
                    return content;
                `,
        timeout: 15000,
      },
    })

    expect(searchResult.isError).toBeFalsy()
    const searchText = (searchResult.content as any)[0]?.text || ''
    expect(searchText).toContain('important')

    await page.close()
  }, 60000)

  it('should show descriptive error when clicking a hidden element', async () => {
    await ensureConnectedTabForExecute()

    // Create a fresh page and set content with a collapsed details element
    await client.callTool({
      name: 'execute',
      arguments: {
        code: js`
          state.errorTestPage = await context.newPage();
          await state.errorTestPage.setContent(\`
            <details>
              <summary>Toggle</summary>
              <button id="hidden-btn">Hidden Button</button>
            </details>
          \`);
        `,
      },
    })
    const result = await client.callTool({
      name: 'execute',
      arguments: {
        code: js`
          await state.errorTestPage.click('#hidden-btn', { timeout: 100 });
        `,
      },
    })
    expect(result.isError).toBe(true)
    // the call log retry lines depend on timing, keep the message and check the reason
    const text = (result.content as any)[0].text as string
    expect(text.slice(0, text.indexOf('Call log:'))).toMatchInlineSnapshot(`
      "
      Error executing code: page.click: Timeout 100ms exceeded. Element is not visible — it may be hidden by CSS, inside a collapsed <details>, inactive tab, or closed accordion. Try: interact with the page to reveal it first, or use { force: true } to skip visibility checks
      "
    `)
    expect(text).toContain('element is not visible')
    // Cleanup
    await client.callTool({ name: 'execute', arguments: { code: js`await state.errorTestPage.close(); delete state.errorTestPage;` } })
  }, 30000)

  it('should list every match on strict mode violation so agents can pick one', async () => {
    await ensureConnectedTabForExecute()

    await client.callTool({
      name: 'execute',
      arguments: {
        code: js`
          state.strictTestPage = await context.newPage();
          await state.strictTestPage.setContent(\`
            <div role="dialog">
              <button>From</button>
              <button>Send</button>
              <button>Discard</button>
            </div>
          \`);
        `,
      },
    })
    const result = await client.callTool({
      name: 'execute',
      arguments: {
        code: js`
          await state.strictTestPage.locator('[role=dialog] button').click({ timeout: 1000 });
        `,
      },
    })
    expect(result.isError).toBe(true)
    // stack trace has machine-specific paths, keep only the message
    const text = (result.content as any)[0].text as string
    expect(text.slice(0, text.indexOf('Call log:'))).toMatchInlineSnapshot(`
      "
      Error executing code: locator.click: Error: strict mode violation: locator('[role=dialog] button') resolved to 3 elements:
          1) <button>From</button> aka getByRole('button', { name: 'From' })
          2) <button>Send</button> aka getByRole('button', { name: 'Send' })
          3) <button>Discard</button> aka getByRole('button', { name: 'Discard' })

      "
    `)
    await client.callTool({ name: 'execute', arguments: { code: js`await state.strictTestPage.close(); delete state.strictTestPage;` } })
  }, 30000)

  it('should show descriptive error when clicking an element covered by another', async () => {
    await ensureConnectedTabForExecute()

    await client.callTool({
      name: 'execute',
      arguments: {
        code: js`
          state.errorTestPage = await context.newPage();
          await state.errorTestPage.setContent(\`
            <div style="position:relative">
              <button id="covered-btn" style="position:absolute;top:0;left:0">Covered</button>
              <div id="overlay" style="position:absolute;top:0;left:0;width:200px;height:200px;background:red;z-index:10">Overlay</div>
            </div>
          \`);
        `,
      },
    })
    const result = await client.callTool({
      name: 'execute',
      arguments: {
        code: js`
          await state.errorTestPage.click('#covered-btn', { timeout: 100 });
        `,
      },
    })
    expect(result.isError).toBe(true)
    // the call log retry lines depend on timing, keep the message and check the reason
    const text = (result.content as any)[0].text as string
    expect(text.slice(0, text.indexOf('Call log:'))).toMatchInlineSnapshot(`
      "
      Error executing code: page.click: Timeout 100ms exceeded. <div id="overlay">Overlay</div> intercepts pointer events
      "
    `)
    expect(text).toContain('intercepts pointer events')
    await client.callTool({ name: 'execute', arguments: { code: js`await state.errorTestPage.close(); delete state.errorTestPage;` } })
  }, 30000)

  it('should show descriptive error when clicking a display:none element', async () => {
    await ensureConnectedTabForExecute()

    await client.callTool({
      name: 'execute',
      arguments: {
        code: js`
          state.errorTestPage = await context.newPage();
          await state.errorTestPage.setContent('<button id="invisible" style="display:none">Invisible</button>');
        `,
      },
    })
    const result = await client.callTool({
      name: 'execute',
      arguments: {
        code: js`
          await state.errorTestPage.click('#invisible', { timeout: 100 });
        `,
      },
    })
    expect(result.isError).toBe(true)
    // the call log retry lines depend on timing, keep the message and check the reason
    const text = (result.content as any)[0].text as string
    expect(text.slice(0, text.indexOf('Call log:'))).toMatchInlineSnapshot(`
      "
      Error executing code: page.click: Timeout 100ms exceeded. Element is not visible — it may be hidden by CSS, inside a collapsed <details>, inactive tab, or closed accordion. Try: interact with the page to reveal it first, or use { force: true } to skip visibility checks
      "
    `)
    expect(text).toContain('element is not visible')
    await client.callTool({ name: 'execute', arguments: { code: js`await state.errorTestPage.close(); delete state.errorTestPage;` } })
  }, 30000)

  // Sandbox escape tests (issue #105): process.getBuiltinModule and importModule()
  // must respect ALLOWED_MODULES the same way require() does.
  it('should block process.getBuiltinModule for disallowed modules', async () => {
    await ensureConnectedTabForExecute()
    const result = await client.callTool({
      name: 'execute',
      arguments: { code: js`return process.getBuiltinModule('node:child_process')` },
    })
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain('not allowed in the sandbox')
  }, 30000)

  it('should block importModule() for disallowed modules', async () => {
    await ensureConnectedTabForExecute()
    const result = await client.callTool({
      name: 'execute',
      arguments: { code: js`const cp = await importModule('node:child_process'); return cp` },
    })
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain('not allowed in the sandbox')
  }, 30000)

  it('should block getBuiltinModule via Object.getOwnPropertyDescriptor bypass', async () => {
    await ensureConnectedTabForExecute()
    const result = await client.callTool({
      name: 'execute',
      arguments: { code: js`
        const desc = Object.getOwnPropertyDescriptor(process, 'getBuiltinModule')
        return desc.value('node:child_process')
      ` },
    })
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain('not allowed in the sandbox')
  }, 30000)

  // clock: 'manual' writes frames only inside wait(ms), so agent latency between
  // execute calls is cut. The handle in state works across execute calls.
  it('records only wait() windows with a manual clock and switches tabs', async () => {
    await ensureConnectedTabForExecute()
    const page = (box: string) => {
      return `<!doctype html><html><body style="margin:0">
        <div id="box" style="width:80px;height:80px;background:${box};transition:transform 1s linear"></div>
      </body></html>`
    }
    const server = await createSimpleServer({ routes: { '/a': page('red'), '/b': page('blue') } })
    const outputPath = path.join(process.cwd(), 'tmp', 'manual-clock-recording.mp4')
    try {
      await client.callTool({
        name: 'execute',
        arguments: {
          code: js`
            state.clockA = await context.newPage()
            await state.clockA.goto('${server.baseUrl}/a')
            state.video = await recording.start({ page: state.clockA, outputPath: '${outputPath}', clock: 'manual', frameRate: 30 })
            await state.clockA.evaluate(() => { document.getElementById('box').style.transform = 'translateX(300px)' })
            await state.video.wait(500)
          `,
        },
      })

      const result = await client.callTool({
        name: 'execute',
        arguments: {
          code: js`
            // Agent latency: wall time passes, nothing is recorded
            await new Promise((r) => setTimeout(r, 300))
            state.clockB = await context.newPage()
            await state.clockB.goto('${server.baseUrl}/b')
            await state.video.setPage(state.clockB)
            await state.clockB.evaluate(() => { document.getElementById('box').style.transform = 'translateX(300px)' })
            await state.video.wait(100)
            const { duration, executionTimestamps } = await state.video.stop()
            for (const key of ['clockA', 'clockB']) {
              const tab = state[key]
              delete state[key]
              await tab.close()
            }
            return { duration, executionTimestamps, isRecording: state.video.isRecording }
          `,
        },
      })
      expect(result.isError).toBeFalsy()
      expect((result.content as Array<{ text: string }>)[0].text).toMatchInlineSnapshot(`"[return value] { duration: 600, executionTimestamps: [], isRecording: false }"`)

      // 500ms + 100ms of video, the 300ms gap is cut. Both tabs have one frame size.
      const { spawnSync } = await import('node:child_process')
      const probe = spawnSync('ffprobe', [
        '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'frame=width,height:format=duration', '-of', 'json', outputPath,
      ]).stdout.toString()
      const { frames, format } = JSON.parse(probe) as { frames: Array<{ width: number; height: number }>; format: { duration: string } }
      expect(new Set(frames.map((frame) => `${frame.width}x${frame.height}`)).size).toBe(1)
      expect(Math.abs(Number(format.duration) - 0.6)).toBeLessThan(0.15)
    } finally {
      await server.close()
      fs.rmSync(outputPath, { force: true })
    }
  }, 60000)

  // Agents forget stop() and close tabs. Every ending keeps a playable file and warns.
  it('auto-stops, keeps the file when the page closes, and warns', async () => {
    await ensureConnectedTabForExecute()
    const dir = path.join(process.cwd(), 'tmp', 'recording-endings')
    fs.rmSync(dir, { recursive: true, force: true })
    try {
      const result = await client.callTool({
        name: 'execute',
        arguments: {
          code: js`
            const spin = '<div style="width:80px;height:80px;background:red;animation:s 1s linear infinite"></div><style>@keyframes s{to{transform:rotate(360deg)}}</style>'
            state.endA = await context.newPage()
            await state.endA.setContent(spin)
            const auto = await recording.start({ page: state.endA, outputPath: 'tmp/recording-endings/auto.webm', maxDurationMs: 2500 })
            const duplicate = await recording.start({ page: state.endA, outputPath: 'tmp/recording-endings/dup.mp4' }).then(() => 'started', (error) => error.message)
            state.endB = await context.newPage()
            await state.endB.setContent(spin)
            const closed = await recording.start({ page: state.endB, outputPath: 'tmp/recording-endings/closed.mp4', codec: 'av1' })
            await new Promise((r) => setTimeout(r, 3000))
            const endB = state.endB
            delete state.endB
            await endB.close()
            const autoResult = await auto.stop()
            const closedResult = await closed.stop()
            const endA = state.endA
            delete state.endA
            await endA.close()
            return {
              duplicate,
              auto: autoResult.endReason,
              autoRelative: autoResult.path.endsWith('tmp/recording-endings/auto.webm'),
              closed: closedResult.endReason,
              noneLeft: await recording.stop().then(() => 'stopped', (error) => error.message),
            }
          `,
        },
      })
      expect(result.isError).toBeFalsy()
      const text = (result.content as Array<{ text: string }>)[0].text.replaceAll(dir, '<dir>')
      expect(text).toMatchInlineSnapshot(`
        "[WARNING] Recording ended without stop() (max-duration). Saved <dir>/auto.webm
        [WARNING] Recording ended without stop() (page-closed). Saved <dir>/closed.mp4
        [return value] {
          duplicate: 'This page is already recording to <dir>/auto.webm. Call recording.stop({ page }) first.',
          auto: 'max-duration',
          autoRelative: true,
          closed: 'page-closed',
          noneLeft: 'No active recording'
        }"
      `)
      const { spawnSync } = await import('node:child_process')
      for (const name of ['auto.webm', 'closed.mp4']) {
        const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', path.join(dir, name)])
        expect(Number(probe.stdout.toString())).toBeGreaterThan(1.5)
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }, 60000)


  it('MCP session tools create, isolate, list and delete relay sessions', async () => {
    const text = (result: unknown) => (result as { content: Array<{ text: string }> }).content[0].text
    const server = await createSimpleServer({ routes: { '/mcp-owned': '<!doctype html><title>mcp</title>' } })
    const created = text(await client.callTool({ name: 'session_new', arguments: { tabGroup: 'mcp-tools' } }))
    const sessionId = created.match(/^Session (\S+) created/)?.[1]
    expect(created).toBe(`Session ${sessionId} created. It is now the default session.`)

    const opened = await client.callTool({
      name: 'execute',
      arguments: { code: js`state.page = await context.newPage(); await state.page.goto('${server.baseUrl}/mcp-owned'); return 'ok'` },
    })
    expect(text(opened)).toBe('[return value] ok')

    const otherId = await createCliSession()
    const seesMcpTab = js`return context.pages().some((p) => p.url().includes('mcp-owned'))`
    expect((await executeCli({ sessionId: otherId, code: seesMcpTab })).text).toBe('[return value] false')

    const listed = text(await client.callTool({ name: 'session_list', arguments: {} }))
    expect(listed).toContain(`- ${sessionId} (default, yours): `)
    expect(listed).toContain('group=mcp-tools')

    expect(text(await client.callTool({ name: 'session_delete', arguments: {} }))).toBe(`Session ${sessionId} deleted.`)
    // Tabs of a deleted session become shared with sessions that connect afterwards
    const laterId = await createCliSession()
    expect((await executeCli({ sessionId: laterId, code: seesMcpTab })).text).toBe('[return value] true')

    const lost = await client.callTool({ name: 'execute', arguments: { code: '1', session: sessionId } })
    expect((lost as { isError?: boolean }).isError).toBe(true)
    expect(text(lost)).toContain(`Session ${sessionId} no longer exists`)

    await executeCli({ sessionId: laterId, code: js`await context.pages().find((p) => p.url().includes('mcp-owned'))?.close()` })
    await deleteCliSession(otherId)
    await deleteCliSession(laterId)
    await server.close()
  }, 60000)

  it('keeps the first client connected when a duplicate client id is refused', async () => {
    const url = `ws://127.0.0.1:${TEST_PORT}/cdp/test-duplicate-id`
    const first = new WebSocket(url)
    const getVersion = (id: number) => {
      const reply = new Promise<{ id: number }>((resolve) => {
        first.once('message', (data) => {
          resolve(JSON.parse(data.toString()))
        })
        first.send(JSON.stringify({ id, method: 'Browser.getVersion' }))
      })
      return withTimeout({ promise: reply, timeoutMs: 5000, errorMessage: `No reply to request ${id}` })
    }

    try {
      await new Promise((resolve, reject) => {
        first.once('open', resolve)
        first.once('error', reject)
      })
      expect((await getVersion(1)).id).toBe(1)

      const second = new WebSocket(url)
      const closeCode = await new Promise((resolve, reject) => {
        second.once('close', resolve)
        second.once('error', reject)
      })
      expect(closeCode).toBe(4004)
      // Give the relay time to run its own close handler for the refused socket
      await new Promise((resolve) => {
        setTimeout(resolve, 100)
      })

      expect((await getVersion(2)).id).toBe(2)
    } finally {
      first.close()
    }
  }, 60000)

  it('should keep two clients of the plain CDP URL connected', async () => {
    const first = await chromium.connectOverCDP(SERVER_URL)
    try {
      const second = await chromium.connectOverCDP(SERVER_URL)
      expect([first.isConnected(), second.isConnected()]).toEqual([true, true])
      await safeCloseCDPBrowser(second)
    } finally {
      await safeCloseCDPBrowser(first)
    }
  }, 30000)
})

describe('Relay extension timeouts', () => {
  const PORT = 19969
  let testCtx: TestContext | null = null

  beforeAll(async () => {
    testCtx = await setupTestContext({
      port: PORT,
      tempDirPrefix: 'pw-timeouts-',
      toggleExtension: true,
      relayOptions: { extensionTimeouts: { command: 1000 } },
    })
  }, 600000)

  afterAll(async () => {
    await cleanupTestContext(testCtx)
    testCtx = null
  })

  it('lets an awaited evaluate run longer than the command timeout', async () => {
    const browser = await chromium.connectOverCDP(getCdpUrl({ port: PORT }))
    try {
      const page = browser.contexts()[0].pages()[0]
      const result = await page
        .evaluate(() => {
          return new Promise((resolve) => {
            setTimeout(() => {
              resolve('done')
            }, 1500)
          })
        })
        .catch((error: Error) => {
          return error.message.split('\n')[0]
        })
      expect(result).toMatchInlineSnapshot(`"done"`)
    } finally {
      await safeCloseCDPBrowser(browser)
    }
  }, 30000)
})
