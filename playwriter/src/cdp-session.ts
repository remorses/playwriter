import crypto from 'node:crypto'
import type { Browser, BrowserContext, Page, CDPSession as PlaywrightCDPSession } from '@xmorse/playwright-core'
import type { ProtocolMapping } from 'devtools-protocol/types/protocol-mapping.js'
import type { BrowserTabInfo, ListAllTabsResult } from './protocol.js'

/**
 * Type-safe CDP session interface using devtools-protocol ProtocolMapping.
 * Provides autocomplete and type checking for CDP commands and events.
 * Return types are inferred from the command string (e.g. 'Page.getLayoutMetrics'
 * returns Protocol.Page.GetLayoutMetricsResponse).
 */
export interface ICDPSession {
  send<K extends keyof ProtocolMapping.Commands>(
    method: K,
    params?: ProtocolMapping.Commands[K]['paramsType'][0],
    sessionId?: string | null,
  ): Promise<ProtocolMapping.Commands[K]['returnType']>

  on<K extends keyof ProtocolMapping.Events>(
    event: K,
    callback: (params: ProtocolMapping.Events[K][0]) => void,
  ): unknown

  off<K extends keyof ProtocolMapping.Events>(
    event: K,
    callback: (params: ProtocolMapping.Events[K][0]) => void,
  ): unknown

  detach(): Promise<void>
  getSessionId?(): string | null
}

/**
 * Wraps Playwright's CDPSession (from context.getExistingCDPSession) into an ICDPSession.
 * This reuses Playwright's internal CDP WebSocket instead of creating a new one,
 * which is important for the relay server where Target.attachToTarget is intercepted.
 */
export class PlaywrightCDPSessionAdapter implements ICDPSession {
  private _playwrightSession: PlaywrightCDPSession

  constructor(playwrightSession: PlaywrightCDPSession) {
    this._playwrightSession = playwrightSession
  }

  async send<K extends keyof ProtocolMapping.Commands>(
    method: K,
    params?: ProtocolMapping.Commands[K]['paramsType'][0],
  ): Promise<ProtocolMapping.Commands[K]['returnType']> {
    return await this._playwrightSession.send(method as never, params as never)
  }

  on<K extends keyof ProtocolMapping.Events>(event: K, callback: (params: ProtocolMapping.Events[K][0]) => void): this {
    this._playwrightSession.on(event as never, callback as never)
    return this
  }

  off<K extends keyof ProtocolMapping.Events>(
    event: K,
    callback: (params: ProtocolMapping.Events[K][0]) => void,
  ): this {
    this._playwrightSession.off(event as never, callback as never)
    return this
  }

  async detach(): Promise<void> {
    await this._playwrightSession.detach()
  }
}

/**
 * Gets a CDP session for a page by reusing Playwright's internal existing CDP session.
 * This uses the same WebSocket Playwright already has, avoiding new connections.
 * Works through the relay because it doesn't call Target.attachToTarget.
 */
export async function getCDPSessionForPage({ page }: { page: Page }): Promise<PlaywrightCDPSessionAdapter> {
  // Cached: every getExistingCDPSession call chains one more event forwarder onto the page session for good.
  let session = cdpSessions.get(page)
  if (!session) {
    session = page
      .context()
      .getExistingCDPSession(page)
      .then((playwrightSession) => new PlaywrightCDPSessionAdapter(playwrightSession))
    cdpSessions.set(page, session)
    session.catch(() => cdpSessions.delete(page))
  }
  return await session
}

const cdpSessions = new WeakMap<Page, Promise<PlaywrightCDPSessionAdapter>>()

/**
 * Hands a tab back to the user: Playwriter detaches from it and it leaves the tab group, but it stays
 * open. Resolves once the page is closed for Playwright. Chrome hides its debugging banner when no tab
 * is attached anymore. Needs a Playwriter session connected through the extension.
 */
export async function releasePage({ page }: { page: Page }): Promise<void> {
  const cdp = await getCDPSessionForPage({ page })
  let onClose = () => {}
  const closed = new Promise<void>((resolve) => {
    onClose = resolve
  })
  page.once('close', onClose)
  try {
    // The relay intercepts this custom method. The detach can reach Playwright before the reply, and
    // Playwright then rejects the command with TargetClosedError: the release still happened.
    const error = await cdp.send('Playwriter.releasePage' as never).then(
      () => undefined,
      (e: Error) => e,
    )
    if (error && error.name !== 'TargetClosedError') {
      throw error
    }
    await closed
  } finally {
    page.off('close', onClose)
  }
}

const ATTACH_TAB_TIMEOUT_MS = 10_000

/** One open Chrome tab from `listAllTabs()`. `page()` attaches it and returns a real Playwright Page. */
export type BrowserTab = Omit<BrowserTabInfo, 'targetId'> & {
  /** CDP target id, equal to `page.targetId()` once attached */
  id: string
  /** Attaches Playwriter to the tab like an extension icon click and returns its Page */
  page(): Promise<Page>
  /** Closes the tab */
  close(): Promise<void>
}

// Through the relay this is a virtual session that only accepts Playwriter.* methods
const browserSessions = new WeakMap<Browser, Promise<PlaywrightCDPSession>>()

async function sendBrowserCommand<T>({ context, method, params }: { context: BrowserContext; method: string; params?: object }): Promise<T> {
  const browser = context.browser()
  if (!browser) {
    throw new Error('listAllTabs() needs a context connected with connectOverCDP to the Playwriter relay')
  }
  let session = browserSessions.get(browser)
  if (!session) {
    session = browser.newBrowserCDPSession()
    browserSessions.set(browser, session)
    session.catch(() => browserSessions.delete(browser))
  }
  return (await (await session).send(method as never, params as never)) as T
}

/**
 * Lists every open Chrome tab, also tabs Playwriter is not attached to, without attaching.
 * `context.pages()` has only attached tabs. Tabs private to other Playwriter sessions are left out.
 */
export async function listAllTabs({ context }: { context: BrowserContext }): Promise<BrowserTab[]> {
  const { tabs } = await sendBrowserCommand<ListAllTabsResult>({ context, method: 'Playwriter.listAllTabs' })
  return tabs.map(({ targetId, ...info }) => ({
    ...info,
    id: targetId,
    page: () => attachTab({ context, targetId }),
    close: async () => {
      await sendBrowserCommand({ context, method: 'Playwriter.closeTab', params: { targetId } })
    },
  }))
}

async function attachTab({ context, targetId }: { context: BrowserContext; targetId: string }): Promise<Page> {
  const findPage = () => context.pages().find((page) => page.targetId() === targetId)
  const existing = findPage()
  if (existing) {
    return existing
  }
  // The relay can forward Target.attachedToTarget before the command reply, so listen first
  const created = context.waitForEvent('page', { predicate: (page) => page.targetId() === targetId, timeout: ATTACH_TAB_TIMEOUT_MS })
  created.catch(() => {})
  await sendBrowserCommand({ context, method: 'Playwriter.attachTab', params: { targetId } })
  return findPage() ?? (await created)
}

/** Isolated world for playwriter's own page scripts. Pages cannot see its globals or calls. */
export const PLAYWRITER_WORLD_NAME = `playwriter_${crypto.randomUUID().replaceAll('-', '')}`

/**
 * Evaluates an expression in playwriter's isolated world of the page's main frame and returns the value.
 * Page.createIsolatedWorld returns the same world for the same name until the document changes, so state
 * (like the ghost cursor) lives until the next navigation. Use it instead of page.evaluate for scripts that
 * must stay invisible to anti-bot code: the main world lets pages hook DOM APIs and read foreign call stacks.
 */
export async function evaluateInPlaywriterWorld<T>({
  page,
  expression,
  awaitPromise = false,
}: {
  page: Page
  expression: string
  awaitPromise?: boolean
}): Promise<T> {
  const cdp = await getCDPSessionForPage({ page })
  const { executionContextId } = await cdp.send('Page.createIsolatedWorld', {
    frameId: page.mainFrame().frameId(),
    worldName: PLAYWRITER_WORLD_NAME,
  })
  const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', {
    // TODO: drop the __name stub once tsx stops forcing esbuild keepNames: a relay run with tsx puts __name()
    // calls inside fn.toString(), and the page has no __name. https://github.com/privatenumber/tsx/issues/113
    expression: `globalThis.__name ??= (fn) => fn;\n${expression}`,
    contextId: executionContextId,
    returnByValue: true,
    awaitPromise,
    silent: true,
  })
  if (exceptionDetails) {
    throw new Error(exceptionDetails.exception?.description || exceptionDetails.text)
  }
  return result.value as T
}
