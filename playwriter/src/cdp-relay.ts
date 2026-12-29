import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { stream } from 'hono/streaming'
import { createAdaptorServer, type HttpBindings } from '@hono/node-server'
import { getConnInfo } from '@hono/node-server/conninfo'
import { createNodeWebSocket } from '@hono/node-ws'
import type { WSContext } from 'hono/ws'
import type { Protocol } from './cdp-types.js'
import type { CDPCommand, CDPResponseBase, CDPEventBase, CDPEventFor, RelayServerEvents } from './cdp-types.js'
import type {
  ExtensionMessage,
  ExtensionEventMessage,
  UpdateTabGroupResult,
  CloseTabsForKeyResult,
  ReleaseTabResult,
  ListAllTabsResult,
  TabActionResult,
} from './protocol.js'
import {
  DEFAULT_TAB_GROUP_TITLE,
  REMOTE_TAB_GROUP_TITLE,
  normalizeTabGroupColor,
  normalizeTabGroupTitle,
  type TabGroupColor,
} from './protocol.js'
import pc from 'picocolors'
import util from 'node:util'

// Prevent Buffers from dumping hex bytes in util.inspect output.
Buffer.prototype[util.inspect.custom] = function () {
  return `<Buffer ${this.length} bytes>`
}

import fs from 'node:fs'
import crypto from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { VERSION, EXTENSION_IDS } from './utils.js'
import { focusHandoff, focusPageHtml } from './handoff.js'
import { createCdpLogger, type CdpLogEntry, type CdpLogger } from './cdp-log.js'
import { appendSessionToWsUrl } from './chrome-discovery.js'
import * as relayState from './relay-state.js'
import { createHumanInput, isPacedInput, shouldHumanizeInput } from './human-input.js'
import { WebSocket as NodeWebSocket } from 'ws'
import { getRemoteDialRetryMs, parseRemoteControlUrl, REMOTE_DIAL_GIVE_UP_MS, type RemoteHelloMessage } from './remote-control.js'
import type { CloudAuth } from './cloud-client.js'
import { recordExecute, trackEvent, type SessionKind } from './telemetry.js'
import type { ExecutorManager } from './executor.js'
import type { ExclusiveStatus } from './relay-client.js'

/** Session id counter of the relay daemon. One file per port, so relays on other ports never share it. */
export function defaultSessionCounterPath(port: number): string {
  const name = port === 19988 ? 'session-counter.json' : `session-counter-${port}.json`
  return path.join(os.homedir(), '.playwriter', name)
}

function readSessionCounter(filePath: string | undefined): number {
  if (!filePath) {
    return 1
  }
  try {
    const next = JSON.parse(fs.readFileSync(filePath, 'utf-8'))?.nextSessionNumber
    return Number.isInteger(next) && next > 0 ? next : 1
  } catch {
    return 1
  }
}

/** Atomic write, so a crash mid-write never resets the counter. Never throws. */
function writeSessionCounter({
  filePath,
  next,
  logger,
}: {
  filePath: string | undefined
  next: number
  logger?: { error(...args: any[]): void }
}): void {
  if (!filePath) {
    return
  }
  const tmpFile = `${filePath}.${process.pid}.tmp`
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(tmpFile, JSON.stringify({ nextSessionNumber: next }) + '\n')
    fs.renameSync(tmpFile, filePath)
  } catch (error) {
    logger?.error(`Could not write session counter ${filePath}:`, error)
  }
}
import { PLAYWRITER_WORLD_NAME } from './cdp-session.js'

const SCREENSHOT_CSS = [
  '[data-playwriter-toolbar], [data-playwriter-overlay], #__playwriter_ghost_cursor__ { display: none !important; }',
  '::-webkit-scrollbar { display: none !important; }',
  '* { scrollbar-width: none !important; caret-color: transparent !important; }',
].join('\n')
// Run in the isolated world, where the sheet global is private. The adopted sheet leaves no node or attribute.
const HIDE_UI_FOR_SCREENSHOT = `(() => {
  const sheet = globalThis.__playwriterScreenshotSheet ??= new CSSStyleSheet()
  sheet.replaceSync(${JSON.stringify(SCREENSHOT_CSS)})
  if (!document.adoptedStyleSheets.includes(sheet)) document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet]
})()`
const SHOW_UI_AFTER_SCREENSHOT = `(() => {
  const sheet = globalThis.__playwriterScreenshotSheet
  if (sheet) document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== sheet)
})()`

/**
 * Checks if a target should be filtered out (not exposed to Playwright).
 * Filters extension pages, service workers, and other restricted targets,
 * but allows our own extension pages for debugging purposes.
 */
function isRestrictedTarget(targetInfo: Protocol.Target.TargetInfo): boolean {
  const { url, type } = targetInfo

  // Filter by type - allow pages and iframe targets (OOPIFs)
  if (type !== 'page' && type !== 'iframe') {
    return true
  }

  // Filter by URL - block extension and chrome internal pages
  if (!url) {
    return false
  }

  // Allow our own extension pages
  if (url.startsWith('chrome-extension://')) {
    const extensionId = url.replace('chrome-extension://', '').split('/')[0]
    if (EXTENSION_IDS.includes(extensionId)) {
      return false
    }
    return true
  }

  // Block other restricted URLs
  const blockedPrefixes = ['chrome://', 'devtools://', 'edge://']
  return blockedPrefixes.some((prefix) => url.startsWith(prefix))
}

// CDP events dropped entirely (not forwarded to Playwright clients, not logged).
// Only events that no Playwright API depends on. See: https://github.com/remorses/playwriter/issues/96
// NOTE: *ExtraInfo events feed Playwright's ResponseExtraInfoTracker for request/response.allHeaders().
// webSocketFrame* events feed page.on('websocket') frame events. Both must be forwarded.
const MAX_SESSION_NAME_LENGTH = 100
/** Prefix of the virtual session ids returned for Target.attachToBrowserTarget (browser.newBrowserCDPSession()) */
const BROWSER_SESSION_PREFIX = 'playwriter-browser-'
const MIN_SESSION_IDLE_TIMEOUT_MS = 1_000
// A new session lives at least this long, so a slow process still finds it. Same as Playwright's connect timeout
const SESSION_CONNECT_TIMEOUT_MS = 30_000
// Repeats the queue status so waiting processes keep logging, and fetch body timeouts (300s) never hit
const EXCLUSIVE_STATUS_INTERVAL_MS = 30_000
// setTimeout fires at once for longer delays
const MAX_TIMER_MS = 2_147_483_647

const DEFAULT_EXTENSION_TIMEOUTS = {
  command: 60_000,
  // page.evaluate() and waitForFunction() await a page promise that can take minutes
  awaitPromise: 5 * 60_000,
}

const DROPPED_CDP_EVENTS = new Set([
  'Network.dataReceived',
  'Network.resourceChangedPriority',
])

// Events filtered from human-readable logs and cdp.jsonl (superset of dropped events).
// These are still forwarded to Playwright but excluded from disk logs to reduce I/O.
const NOISY_LOG_EVENTS = new Set([
  ...DROPPED_CDP_EVENTS,
  'Page.screencastFrame',
  'Network.requestWillBeSentExtraInfo',
  'Network.responseReceivedExtraInfo',
  'Network.requestServedFromCache',
  'Network.webSocketFrameSent',
  'Network.webSocketFrameReceived',
  'Network.webSocketFrameError',
  'Network.requestWillBeSent',
  'Network.responseReceived',
  'Network.loadingFinished',
])

export type RelayServer = {
  disconnectExtensions(): void
  close(): void
  on<K extends keyof RelayServerEvents>(event: K, listener: RelayServerEvents[K]): void
  off<K extends keyof RelayServerEvents>(event: K, listener: RelayServerEvents[K]): void
}

export async function startPlayWriterCDPRelayServer({
  port = 19988,
  host = '127.0.0.1',
  token,
  logger,
  cdpLogger,
  sessionCounterFile,
  onDrained,
  extensionTimeouts,
}: {
  port?: number
  host?: string
  token?: string
  logger?: { log(...args: any[]): void; error(...args: any[]): void }
  cdpLogger?: CdpLogger
  /** Where the next session id is saved, so ids are never reused across relay restarts. Omit to start at 1 */
  sessionCounterFile?: string
  /** Called when a `/cli/drain` request finished waiting for running executes. Daemons exit the process here. Default: close the server */
  onDrained?: () => void
  /** Timeouts for commands forwarded to the extension, in ms. Tests pass short values */
  extensionTimeouts?: Partial<typeof DEFAULT_EXTENSION_TIMEOUTS>
} = {}): Promise<RelayServer> {
  const timeouts = { ...DEFAULT_EXTENSION_TIMEOUTS, ...extensionTimeouts }
  const humanInput = createHumanInput({ log: (message) => logger?.log(message) })
  const emitter = new EventEmitter()
  // Lets a client tell this relay apart from one that replaced it on the same port. Also part of tab ownership keys.
  const relayInstanceId = crypto.randomUUID()
  const store = relayState.createRelayStore()
  const extensionDownloadBehavior = new Map<string, Protocol.Browser.SetDownloadBehaviorRequest>()

  const resolvedCdpLogger = cdpLogger || createCdpLogger()
  const logCdpJson = (entry: CdpLogEntry) => {
    resolvedCdpLogger.log(entry)
  }

  /**
   * Resolve an extension by ID, stableKey, or fallback.
   * Returns the unified ExtensionEntry which includes both state and I/O.
   */
  const getExtensionConnection = (
    extensionId?: string | null,
    options: { allowFallback?: boolean } = {},
  ): relayState.ExtensionEntry | null => {
    const currentRelayState = store.getState()
    const { extensions } = currentRelayState
    const localExtensions = relayState.getLocalExtensions(currentRelayState)

    if (extensionId) {
      const direct = extensions.get(extensionId)
      if (direct?.ws) {
        return direct
      }
      // Try stableKey lookup.
      const byKey = relayState.findExtensionByStableKey(currentRelayState, extensionId)
      if (byKey) {
        const candidates = Array.from(extensions.values())
          .filter((ext) => ext.stableKey === byKey.stableKey)
          .reverse()
        for (const candidate of candidates) {
          if (candidate.ws) {
            return candidate
          }
        }
      }
      return null
    }

    if (!options.allowFallback) {
      return null
    }

    // Single extension — use it directly
    if (localExtensions.length === 1) {
      const [extension] = localExtensions
      if (extension.ws) {
        return extension
      }
    }

    // Multiple extensions — auto-select if exactly one has active targets.
    // This handles the common case of multiple Chrome profiles with the extension
    // installed, where only one profile has playwriter-enabled tabs. (#52)
    if (localExtensions.length > 1) {
      const activeExtensions = localExtensions.filter((ext) => {
        return ext.connectedTargets.size > 0
      })
      if (activeExtensions.length === 1 && activeExtensions[0].ws) {
        return activeExtensions[0]
      }
    }

    return null
  }

  const normalizeSessionId = (value: string | number | null | undefined): string | null => {
    if (value === undefined || value === null) {
      return null
    }
    const normalized = String(value)
    return normalized ? normalized : null
  }

  const getPageTargetForFrameId = ({
    extensionState,
    frameId,
  }: {
    extensionState: relayState.ExtensionEntry
    frameId: string
  }): relayState.ConnectedTarget | undefined => {
    return Array.from(extensionState.connectedTargets.values()).find((target) => {
      return target.targetInfo.type === 'page' && target.frameIds.has(frameId)
    })
  }

  const startExtensionPing = (extensionId: string): void => {
    const ext = store.getState().extensions.get(extensionId)
    if (!ext) {
      return
    }
    if (ext.pingInterval) {
      clearInterval(ext.pingInterval)
    }

    const pingInterval = setInterval(() => {
      const ws = store.getState().extensions.get(extensionId)?.ws
      if (!ws) {
        return
      }
      // Remote tunnels: Cloudflare answers protocol pings without waking the
      // Durable Object. A JSON ping every 5s kept every tunnel DO awake 24/7.
      if (ws.ping) {
        ws.ping()
        return
      }
      // Local: the extension service worker needs a real message to stay alive.
      ws.send(JSON.stringify({ method: 'ping' }))
    }, 5000)

    store.setState((s) => relayState.updateExtensionIO(s, { extensionId, pingInterval }))
  }

  const stopExtensionPing = (extensionId: string): void => {
    const ext = store.getState().extensions.get(extensionId)
    if (!ext || !ext.pingInterval) {
      return
    }
    clearInterval(ext.pingInterval)
    store.setState((s) => relayState.updateExtensionIO(s, { extensionId, pingInterval: null }))
  }

  function logCdpMessage({
    direction,
    clientId,
    method,
    sessionId,
    params,
    id,
    source,
  }: {
    direction: 'to-playwright' | 'from-playwright' | 'from-extension'
    clientId?: string
    method: string
    sessionId?: string
    params?: any
    id?: number
    source?: 'extension' | 'server'
  }) {
    if (NOISY_LOG_EVENTS.has(method)) {
      return
    }

    const details: string[] = []

    if (id !== undefined) {
      details.push(`id=${id}`)
    }

    if (sessionId) {
      details.push(`sessionId=${sessionId}`)
    }

    if (params) {
      if (params.targetId) {
        details.push(`targetId=${params.targetId}`)
      }
      if (params.targetInfo?.targetId) {
        details.push(`targetId=${params.targetInfo.targetId}`)
      }
      if (params.sessionId && params.sessionId !== sessionId) {
        details.push(`sessionId=${params.sessionId}`)
      }
    }

    const detailsStr = details.length > 0 ? ` ${pc.gray(details.join(', '))}` : ''

    if (direction === 'from-playwright') {
      const clientLabel = clientId ? pc.blue(`[${clientId}]`) : ''
      logger?.log(pc.cyan('← Playwright'), clientLabel + ':', method + detailsStr)
    } else if (direction === 'from-extension') {
      logger?.log(pc.yellow('← Extension:'), method + detailsStr)
    } else if (direction === 'to-playwright') {
      const color = source === 'server' ? pc.magenta : pc.green
      const sourceLabel = source === 'server' ? pc.gray(' (server-generated)') : ''
      const clientLabel = clientId ? pc.blue(`[${clientId}]`) : pc.blue('[ALL]')
      logger?.log(color('→ Playwright'), clientLabel + ':', method + detailsStr + sourceLabel)
    }
  }

  function sendToPlaywright({
    message,
    clientId,
    source = 'extension',
    extensionId,
    eventTarget,
  }: {
    eventTarget?: relayState.ConnectedTarget
    message: CDPResponseBase | CDPEventBase
    clientId?: string
    source?: 'extension' | 'server'
    extensionId?: string | null
  }) {
    const messageToSend = source === 'server' && 'method' in message ? { ...message, __serverGenerated: true } : message

    if (!('method' in message && NOISY_LOG_EVENTS.has(message.method))) {
      logCdpJson({
        timestamp: new Date().toISOString(),
        direction: 'to-playwright',
        clientId,
        source,
        message: messageToSend,
      })
    }

    if ('method' in message) {
      logCdpMessage({
        direction: 'to-playwright',
        clientId,
        method: message.method,
        sessionId: 'sessionId' in message ? message.sessionId : undefined,
        params: 'params' in message ? message.params : undefined,
        source,
      })
    }

    const messageStr = JSON.stringify(messageToSend)

    // Helper to safely send to a WebSocket, catching errors from closing connections.
    // When a Playwright client closes its WebSocket, there's a race window where:
    // 1. Playwright's _onClose runs (clears callbacks map)
    // 2. We might still have messages in flight or try to send
    // This can cause "Assertion error" in Playwright's crConnection.js if a response
    // arrives after callbacks were cleared. We wrap in try-catch to handle this gracefully.
    const safeSend = (client: relayState.PlaywrightClient) => {
      try {
        client.ws.send(messageStr)
      } catch (e) {
        // WebSocket might be closing/closed - this is expected during disconnect
        logger?.log(pc.gray(`[Relay] Skipped sending to closing client ${client.id}: ${(e as Error).message}`))
      }
    }

    if (clientId) {
      const client = store.getState().playwrightClients.get(clientId)
      if (client) {
        safeSend(client)
      }
    } else {
      const { playwrightClients, extensions } = store.getState()
      for (const client of playwrightClients.values()) {
        if (extensionId && client.extensionId !== extensionId) {
          continue
        }
        const connectedTargets = client.extensionId ? extensions.get(client.extensionId)?.connectedTargets : undefined
        const target = eventTarget ?? ('method' in message && connectedTargets
          ? findEventTarget({ message, connectedTargets })
          : undefined)
        if (target && !canClientSeeTarget({ client, target })) {
          continue
        }
        safeSend(client)
      }
    }
  }

  // chrome.debugger has no browser-level Target discovery, so emit what Chrome sends on navigation.
  // CDP clients like browser-use track page URLs only from this event.
  function sendTargetInfoChanged({ extensionId, sessionId }: { extensionId: string; sessionId: string }) {
    const target = store.getState().extensions.get(extensionId)?.connectedTargets.get(sessionId)
    if (!target) {
      return
    }
    sendToPlaywright({
      message: { method: 'Target.targetInfoChanged', params: { targetInfo: target.targetInfo } },
      source: 'server',
      extensionId,
    })
  }

  function detachPage(extensionId: string, target: relayState.ConnectedTarget) {
    sendToPlaywright({
      extensionId,
      source: 'server',
      message: {
        method: 'Target.detachedFromTarget',
        params: { sessionId: target.sessionId, targetId: target.targetId },
      } satisfies CDPEventFor<'Target.detachedFromTarget'>,
    })
  }

  function replayTargets(client: relayState.PlaywrightClient) {
    const extension = client.extensionId && store.getState().extensions.get(client.extensionId)
    if (!extension) return
    for (const target of extension.connectedTargets.values()) {
      if (isRestrictedTarget(target.targetInfo) || !canClientSeeTarget({ client, target })) continue
      sendToPlaywright({
        clientId: client.id,
        source: 'server',
        message: {
          method: 'Target.attachedToTarget',
          params: {
            sessionId: target.sessionId,
            targetInfo: { ...target.targetInfo, attached: true },
            waitingForDebugger: false,
          },
        } satisfies CDPEventFor<'Target.attachedToTarget'>,
      })
    }
  }

  // The tab an event belongs to: its session, or for root Target.* events the target in params.
  // Undefined for workers, detached targets and browser events, which go to every client.
  function findEventTarget({
    message,
    connectedTargets,
  }: {
    message: CDPEventBase
    connectedTargets: Map<string, relayState.ConnectedTarget>
  }): relayState.ConnectedTarget | undefined {
    const params = message.params as { sessionId?: string; targetId?: string; targetInfo?: { targetId?: string } } | undefined
    const sessionId = message.sessionId ?? params?.sessionId
    if (sessionId) {
      return connectedTargets.get(sessionId)
    }
    const targetId = params?.targetInfo?.targetId ?? params?.targetId
    if (!targetId) {
      return undefined
    }
    return Array.from(connectedTargets.values()).find((target) => {
      return target.targetId === targetId
    })
  }

  // A tab a live session created is visible only to that session's clients (plans/decisions/session-owned-tabs.md).
  // Toggled tabs, SDK tabs, tabs of deleted sessions or an older relay, and clients without a session (MCP) see everything.
  function canClientSeeTarget({
    client,
    target,
  }: {
    client: relayState.PlaywrightClient
    target: relayState.ConnectedTarget
  }): boolean {
    if (!target.ownerKey || !client.sessionId || target.ownerKey === ownershipKey(client.sessionId)) {
      return true
    }
    const prefix = `${relayInstanceId}:`
    if (!target.ownerKey.startsWith(prefix)) {
      return true
    }
    const ownerSessionId = target.ownerKey.slice(prefix.length)
    return sharedTabSessionIds.has(ownerSessionId) || !executorManager?.getSession(ownerSessionId)
  }
  // SDK sessions: scripts in several processes may share one tab (skill.md), so their tabs are never private
  const sharedTabSessionIds = new Set<string>()
  // SDK sessions never run executes, so Playwright keeps its own focus emulation instead of the relay's
  const sdkSessionIds = new Set<string>()

  // Sessions with idleTimeoutMs outlive the process that created them. Later processes reuse a named
  // one, and the relay deletes it and closes its tabs once no client was connected for idleTimeoutMs.
  // See plans/decisions/idle-named-sessions.md.
  const namedSessions = new Map<string, string>()
  // libTabs: targetIds of tabs the library opened. Idle close closes only these, never tabs the user opened.
  const idleSessions = new Map<string, { idleTimeoutMs: number; libTabs: Set<string>; timer?: ReturnType<typeof setTimeout> }>()
  const namedSessionKey = ({ extensionId, name }: { extensionId: string; name: string }) => `${extensionId}\0${name}`

  // Processes that connect with `exclusive` use a named session one at a time, in arrival order. Each keeps
  // its /cli/session/exclusive request open while it waits and works, so a crash also gives up its turn.
  // The first entry has the turn.
  type ExclusiveTurn = { owner: string; startedAt: number; sendStatus: () => void; end: () => void }
  const exclusiveQueues = new Map<string, ExclusiveTurn[]>()

  function sessionHasClients(sessionId: string): boolean {
    for (const client of store.getState().playwrightClients.values()) {
      if (client.sessionId === sessionId) {
        return true
      }
    }
    return false
  }

  // A process that waits for or has the exclusive turn is not connected yet, but will use the session
  function sessionInUse(sessionId: string): boolean {
    return sessionHasClients(sessionId) || [...namedSessions].some(([key, id]) => id === sessionId && exclusiveQueues.has(key))
  }

  function extensionReady(extensionId?: string | null): boolean {
    return Boolean(extensionId && getExtensionConnection(extensionId)?.inventoryReady)
  }

  function stopIdleTimer(sessionId: string) {
    const idle = idleSessions.get(sessionId)
    if (idle) {
      clearTimeout(idle.timer)
      idle.timer = undefined
    }
  }

  // Restarts the countdown. Runs when a session is created or reused and when its last client disconnects.
  function startIdleTimer(sessionId: string, minDelayMs = 0) {
    const idle = idleSessions.get(sessionId)
    if (!idle || sessionInUse(sessionId)) {
      stopIdleTimer(sessionId)
      return
    }
    clearTimeout(idle.timer)
    idle.timer = setTimeout(() => {
      idle.timer = undefined
      if (sessionInUse(sessionId)) {
        return
      }
      const extensionId = executorManager?.getSession(sessionId)?.getSessionMetadata().extensionId
      // Its tabs cannot be closed now, so count down again
      if (!extensionReady(extensionId)) {
        startIdleTimer(sessionId)
        return
      }
      logger?.log(pc.yellow(`[session ${sessionId}] No client for ${idle.idleTimeoutMs}ms, deleting it and closing its tabs`))
      // Forget first, so a session/new arriving while tabs close creates a fresh session
      forgetSession(sessionId)
      closeTabs({ extensionId, targetIds: [...idle.libTabs] })
        .then(() => deleteSession({ sessionId, closeCreatedTabs: false }))
        .catch((error) => {
          logger?.error(`[session ${sessionId}] Idle delete failed:`, error)
        })
    }, Math.max(idle.idleTimeoutMs, minDelayMs))
  }

  // A page that attaches with an idle session's key while one of its clients is connected was opened by
  // the library (newPage, or a popup its code opened). Popups the user opens between runs are not recorded.
  function rememberLibTab({ ownerKey, targetId }: { ownerKey?: string; targetId: string }) {
    const prefix = `${relayInstanceId}:`
    if (!ownerKey?.startsWith(prefix)) {
      return
    }
    const sessionId = ownerKey.slice(prefix.length)
    if (sessionHasClients(sessionId)) {
      idleSessions.get(sessionId)?.libTabs.add(targetId)
    }
  }

  // Tabs dragged out of the group are detached, so they are no longer connected and stay open
  async function closeTabs({ extensionId, targetIds }: { extensionId?: string | null; targetIds: string[] }) {
    const conn = extensionId ? getExtensionConnection(extensionId) : null
    if (!extensionId || !conn) {
      return
    }
    const connected = new Set([...conn.connectedTargets.values()].map((target) => target.targetId))
    await Promise.allSettled(
      targetIds
        .filter((targetId) => connected.has(targetId))
        .map((targetId) => {
          return sendToExtension({
            extensionId,
            method: 'forwardCDPCommand',
            params: { method: 'Target.closeTarget', params: { targetId }, source: 'server' },
          })
        }),
    )
  }

  // Tabs from context.newPage({ idleTimeoutMs }), by targetId. They close once their session was idle that long:
  // a CLI session while no execute runs, an SDK session while no process is connected, a deleted one always.
  const idleTabs = new Map<
    string,
    { sessionId: string; extensionId: string; idleTimeoutMs: number; timer?: ReturnType<typeof setTimeout> }
  >()

  function sessionIsBusy(sessionId: string): boolean {
    return executingSessions.has(sessionId) || (sdkSessionIds.has(sessionId) && sessionHasClients(sessionId))
  }

  // Call whenever a session may switch between busy and idle
  function updateIdleTabs(sessionId: string) {
    const busy = sessionIsBusy(sessionId)
    for (const [targetId, tab] of idleTabs) {
      if (tab.sessionId !== sessionId) {
        continue
      }
      clearTimeout(tab.timer)
      tab.timer = busy
        ? undefined
        : setTimeout(() => {
            if (!extensionReady(tab.extensionId)) {
              updateIdleTabs(sessionId)
              return
            }
            idleTabs.delete(targetId)
            logger?.log(pc.yellow(`[session ${sessionId}] Idle for ${tab.idleTimeoutMs}ms, closing tab ${targetId}`))
            void closeTabs({ extensionId: tab.extensionId, targetIds: [targetId] })
          }, tab.idleTimeoutMs)
    }
  }

  // handoff() gives the tab to the user, so it never closes by itself
  function keepTab(targetId: string) {
    clearTimeout(idleTabs.get(targetId)?.timer)
    idleTabs.delete(targetId)
  }

  // Sync, so a session/new running meanwhile never reuses a session that is being deleted
  function forgetSession(sessionId: string) {
    stopIdleTimer(sessionId)
    idleSessions.delete(sessionId)
    for (const [key, id] of namedSessions) {
      if (id === sessionId) {
        namedSessions.delete(key)
      }
    }
  }

  type ForwardCdpParams = {
    method: string
    sessionId?: string
    params?: unknown
  }

  function getForwardCdpParams(value: unknown): ForwardCdpParams | undefined {
    if (!value || typeof value !== 'object') {
      return undefined
    }
    const record = value as { method?: unknown; sessionId?: unknown; params?: unknown }
    if (typeof record.method !== 'string') {
      return undefined
    }
    const sessionId = typeof record.sessionId === 'string' ? record.sessionId : undefined
    return { method: record.method, sessionId, params: record.params }
  }

  async function sendToExtension({
    extensionId,
    method,
    params,
    timeout = timeouts.command,
  }: {
    extensionId?: string | null
    method: string
    params?: unknown
    timeout?: number
  }): Promise<unknown> {
    const conn = getExtensionConnection(extensionId)
    if (!conn) {
      throw new Error('Extension not connected')
    }
    const resolvedExtensionId = conn.id

    let id = 0
    store.setState((s) => {
      const ext = s.extensions.get(resolvedExtensionId)
      if (!ext) {
        return s
      }
      id = ext.messageId + 1
      const newExtensions = new Map(s.extensions)
      newExtensions.set(resolvedExtensionId, { ...ext, messageId: id })
      return { ...s, extensions: newExtensions }
    })

    if (!id) {
      throw new Error('Extension not connected')
    }

    const message = { id, method, params }

    const forwardCdpParams = method === 'forwardCDPCommand' ? getForwardCdpParams(params) : undefined
    if (forwardCdpParams) {
      logCdpJson({
        timestamp: new Date().toISOString(),
        direction: 'to-extension',
        message: {
          method: forwardCdpParams.method,
          sessionId: forwardCdpParams.sessionId,
          params: forwardCdpParams.params,
        },
      })
    }

    return new Promise((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        store.setState((s) =>
          relayState.removeExtensionPendingRequest(s, {
            extensionId: resolvedExtensionId,
            requestId: id,
          }),
        )
        reject(new Error(`Extension request timeout after ${timeout}ms: ${method}`))
      }, timeout)

      const pendingRequest = {
        resolve: (result) => {
          clearTimeout(timeoutId)
          resolve(result)
        },
        reject: (error) => {
          clearTimeout(timeoutId)
          reject(error)
        },
      }

      store.setState((s) =>
        relayState.addExtensionPendingRequest(s, {
          extensionId: resolvedExtensionId,
          requestId: id,
          pendingRequest,
        }),
      )

      const latestExt = store.getState().extensions.get(resolvedExtensionId)
      if (!latestExt?.ws) {
        clearTimeout(timeoutId)
        store.setState((s) =>
          relayState.removeExtensionPendingRequest(s, {
            extensionId: resolvedExtensionId,
            requestId: id,
          }),
        )
        reject(new Error('Extension not connected'))
        return
      }

      try {
        latestExt.ws.send(JSON.stringify(message))
      } catch (error) {
        clearTimeout(timeoutId)
        store.setState((s) =>
          relayState.removeExtensionPendingRequest(s, {
            extensionId: resolvedExtensionId,
            requestId: id,
          }),
        )
        const sendError = error instanceof Error ? error : new Error(String(error))
        reject(new Error(`Extension send failed: ${method}`, { cause: sendError }))
      }
    })
  }

  function getPageTargetSessionIds({ extensionId }: { extensionId: string }): string[] {
    const extensionState = store.getState().extensions.get(extensionId)
    if (!extensionState) {
      return []
    }
    return Array.from(extensionState.connectedTargets.values())
      .filter((target) => {
        return target.targetInfo.type === 'page'
      })
      .map((target) => {
        return target.sessionId
      })
  }

  async function applyDownloadBehaviorToTargets({
    extensionId,
    behavior,
    source,
    targetSessionIds,
  }: {
    extensionId: string
    behavior: Protocol.Browser.SetDownloadBehaviorRequest
    source?: CDPCommand['source']
    targetSessionIds?: string[]
  }): Promise<void> {
    const pageBehavior: Protocol.Page.SetDownloadBehaviorRequest['behavior'] =
      behavior.behavior === 'allowAndName' ? 'allow' : behavior.behavior
    const pageParams: Protocol.Page.SetDownloadBehaviorRequest = (() => {
      if (pageBehavior === 'allow' && behavior.downloadPath) {
        return { behavior: pageBehavior, downloadPath: behavior.downloadPath }
      }
      return { behavior: pageBehavior }
    })()
    const sessions = targetSessionIds || getPageTargetSessionIds({ extensionId })
    if (sessions.length === 0) {
      return
    }
    await Promise.all(
      sessions.map(async (targetSessionId) => {
        try {
          await sendToExtension({
            extensionId,
            method: 'forwardCDPCommand',
            params: {
              sessionId: targetSessionId,
              method: 'Page.setDownloadBehavior',
              params: pageParams,
              source,
            },
          })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          logger?.log(pc.yellow(`[Server] Failed to apply Page.setDownloadBehavior to ${targetSessionId}: ${message}`))
        }
      }),
    )
  }

  // Page.startScreencast is per tab, not per CDP client. Without merging, one
  // client's stopScreencast (video recording, skill recorder) silently stops
  // the others' frames. Each client keeps its params; Chrome gets the merged set,
  // and stop is forwarded only when no client is left.
  // Remote-control viewers talk to the extension directly and are not merged.
  const screencasts = new Map<
    string,
    { extensionId: string; sessionId: string; clients: Map<string, Protocol.Page.StartScreencastRequest> }
  >()

  async function applyScreencast({
    extensionId,
    sessionId,
    source,
  }: {
    extensionId: string
    sessionId: string
    source?: CDPCommand['source']
  }): Promise<void> {
    const key = `${extensionId}\0${sessionId}`
    const clients = screencasts.get(key)?.clients
    if (!clients || clients.size === 0) {
      screencasts.delete(key)
      await sendToExtension({
        extensionId,
        method: 'forwardCDPCommand',
        params: { sessionId, method: 'Page.stopScreencast', params: {}, source },
      })
      return
    }
    await sendToExtension({
      extensionId,
      method: 'forwardCDPCommand',
      params: {
        sessionId,
        method: 'Page.startScreencast',
        params: relayState.mergeScreencastParams([...clients.values()]),
        source,
      },
    })
  }

  // Native Page.startScreenRecording outlives the client that started it, and
  // blocks every screencast on that tab. Stop the ones a disconnected client
  // left running (executor reset or crash).
  const nativeRecordings = new Map<string, { extensionId: string; sessionId: string; clientId: string; stream: string }>()

  function releaseClientRecordings(clientId: string): void {
    Array.from(nativeRecordings.entries())
      .filter(([, entry]) => {
        return entry.clientId === clientId
      })
      .forEach(([key, { extensionId, sessionId, stream }]) => {
        nativeRecordings.delete(key)
        const send = (method: string, params: object) => {
          return sendToExtension({ extensionId, method: 'forwardCDPCommand', params: { sessionId, method, params } })
        }
        send('Page.stopScreenRecording', {})
          .then(() => send('IO.close', { handle: stream }))
          .catch((error) => {
            logger?.log(pc.yellow(`[Server] Failed to stop native recording for ${sessionId}: ${String(error)}`))
          })
      })
  }

  function releaseClientScreencasts(clientId: string): void {
    Array.from(screencasts.values())
      .filter((entry) => {
        return entry.clients.delete(clientId)
      })
      .forEach(({ extensionId, sessionId }) => {
        applyScreencast({ extensionId, sessionId }).catch((error) => {
          logger?.log(pc.yellow(`[Server] Failed to update screencast for ${sessionId}: ${String(error)}`))
        })
      })
  }

  async function routeCdpCommand({
    extensionId,
    method,
    params,
    sessionId,
    source,
    clientId,
  }: {
    extensionId: string | null
    method: CDPCommand['method'] | (string & {})
    params: CDPCommand['params']
    sessionId?: CDPCommand['sessionId']
    source?: CDPCommand['source']
    /** Playwright client that sent this command — used to resolve its session's tab group */
    clientId?: string
  }) {
    const conn = getExtensionConnection(extensionId)
    const connectedTargets = conn?.connectedTargets || new Map<string, relayState.ConnectedTarget>()
    const resolvedExtensionId = conn?.id || extensionId
    const client = clientId ? store.getState().playwrightClients.get(clientId) : undefined
    const clientTabGroup = client?.tabGroup
    const clientSessionKey = client?.sessionId ? ownershipKey(client.sessionId) : undefined
    const clientTabGroupColor = client?.tabGroupColor
    const canSee = (target: relayState.ConnectedTarget) => {
      return !client || canClientSeeTarget({ client, target })
    }
    const visibleTargets = () => {
      return Array.from(connectedTargets.values()).filter(canSee)
    }
    const targetParams = params as { targetId?: string; sessionId?: string } | undefined
    const commandTargetId = targetParams?.targetId
    const isBrowserSession = (id: string | undefined) => Boolean(id?.startsWith(BROWSER_SESSION_PREFIX))
    // On a browser session the command names its tab by targetId, so the ownership check below applies
    const commandSessionId = targetParams?.sessionId ?? (isBrowserSession(sessionId) ? undefined : sessionId)
    const commandTarget = commandSessionId
      ? connectedTargets.get(commandSessionId)
      : typeof commandTargetId === 'string'
        ? Array.from(connectedTargets.values()).find((target) => {
            return target.targetId === commandTargetId
          })
        : undefined
    if (commandTarget && !canSee(commandTarget)) {
      throw new Error(`Tab ${commandTarget.targetId} belongs to another Playwriter session`)
    }
    // browser.newBrowserCDPSession() talks to this virtual session: chrome.debugger has no browser target
    if (isBrowserSession(sessionId) && !method.startsWith('Playwriter.')) {
      throw new Error(`${method} is not supported on the browser CDP session. Only Playwriter.* methods are.`)
    }
    if (method === 'Target.detachFromTarget' && isBrowserSession(targetParams?.sessionId)) {
      return {}
    }
    // CLI sessions: the relay owns focus emulation, so drop Playwright's own setting
    const focusSessionId = client?.sessionId && !sdkSessionIds.has(client.sessionId) ? client.sessionId : undefined
    if (!focusSessionId && clientId && resolvedExtensionId && commandTarget && method === 'Emulation.setFocusEmulationEnabled') {
      const key = `${resolvedExtensionId}\0${commandTarget.sessionId}`
      const holders = persistentFocus.get(key) ?? new Set<string>()
      if ((params as { enabled?: boolean } | undefined)?.enabled) {
        persistentFocus.set(key, holders.add(clientId))
      } else {
        holders.delete(clientId)
        if (holders.size === 0) persistentFocus.delete(key)
      }
    }
    if (focusSessionId && resolvedExtensionId && commandTarget?.targetInfo.type === 'page') {
      if (method === 'Emulation.setFocusEmulationEnabled') {
        return {}
      }
      // Closing needs no focus, and a crashed tab never answers the focus command
      if (executingSessions.has(focusSessionId) && !['Target.closeTarget', 'Playwriter.releasePage', 'Playwriter.closeTab'].includes(method)) {
        await focusTab({ extensionId: resolvedExtensionId, tabSessionId: commandTarget.sessionId, cliSessionId: focusSessionId })
      }
    }
    switch (method) {
      case 'Browser.getVersion': {
        return {
          protocolVersion: '1.3',
          product: 'Chrome/Extension-Bridge',
          revision: '1.0.0',
          userAgent: 'CDP-Bridge-Server/1.0.0',
          jsVersion: 'V8',
        } satisfies Protocol.Browser.GetVersionResponse
      }

      case 'Browser.setDownloadBehavior': {
        const downloadBehaviorParams = params as Protocol.Browser.SetDownloadBehaviorRequest | undefined
        if (!downloadBehaviorParams?.behavior) {
          throw new Error('behavior is required for Browser.setDownloadBehavior')
        }
        if (resolvedExtensionId) {
          extensionDownloadBehavior.set(resolvedExtensionId, downloadBehaviorParams)
          await applyDownloadBehaviorToTargets({
            extensionId: resolvedExtensionId,
            behavior: downloadBehaviorParams,
            source,
          })
        }
        return {}
      }

      // Target.setAutoAttach is a CDP command Playwright sends on first connection.
      // The relay never auto-creates a tab here: clients with zero tabs get an
      // empty default context and open tabs themselves via Target.createTarget.
      case 'Target.setAutoAttach': {
        if (sessionId) {
          break
        }
        // Forward auto-attach so Chrome emits iframe Target.attachedToTarget events.
        // Playwright relies on these (with parentFrameId) when reconnecting over CDP.
        await sendToExtension({
          extensionId: resolvedExtensionId,
          method: 'forwardCDPCommand',
          params: { method, params, source },
        })
        return {}
      }

      case 'Target.setDiscoverTargets': {
        return {}
      }

      case 'Target.attachToTarget': {
        const attachParams = params as Protocol.Target.AttachToTargetRequest
        if (!attachParams?.targetId) {
          throw new Error('targetId is required for Target.attachToTarget')
        }

        for (const target of visibleTargets()) {
          if (target.targetId === attachParams.targetId) {
            return { sessionId: target.sessionId } satisfies Protocol.Target.AttachToTargetResponse
          }
        }

        throw new Error(`Target ${attachParams.targetId} not found in connected targets`)
      }

      case 'Target.getTargetInfo': {
        const infoReqParams = params as Protocol.Target.GetTargetInfoRequest | undefined
        const targetId = infoReqParams?.targetId

        if (targetId) {
          for (const target of visibleTargets()) {
            if (target.targetId === targetId) {
              return { targetInfo: target.targetInfo }
            }
          }
          throw new Error(`Target not found: ${targetId}`)
        }

        if (sessionId) {
          const target = connectedTargets.get(sessionId)
          if (target) {
            return { targetInfo: target.targetInfo }
          }
          throw new Error(`Target session not found: ${sessionId}`)
        }

        // Playwright uses an identity-free request as a synchronization barrier
        // after Target.setAutoAttach, so it still needs any current root target.
        const firstTarget = visibleTargets()[0]
        return { targetInfo: firstTarget?.targetInfo }
      }

      case 'Target.getTargets': {
        return {
          targetInfos: visibleTargets()
            .filter((t) => !isRestrictedTarget(t.targetInfo))
            .map((t) => ({
              ...t.targetInfo,
              attached: true,
            })),
        }
      }

      case 'Target.createTarget': {
        // idleTimeoutMs comes from context.newPage({ idleTimeoutMs }) in the Playwright fork; it is not CDP
        const { idleTimeoutMs, ...createParams } = (params ?? {}) as Protocol.Target.CreateTargetRequest & {
          idleTimeoutMs?: number
        }
        const idleSessionId = idleTimeoutMs === undefined ? undefined : client?.sessionId
        if (idleTimeoutMs !== undefined) {
          if (!Number.isInteger(idleTimeoutMs) || idleTimeoutMs < MIN_SESSION_IDLE_TIMEOUT_MS || idleTimeoutMs > MAX_TIMER_MS) {
            throw new Error(`newPage: idleTimeoutMs must be an integer from ${MIN_SESSION_IDLE_TIMEOUT_MS} to ${MAX_TIMER_MS}`)
          }
          if (!idleSessionId) {
            throw new Error('newPage: idleTimeoutMs needs a Playwriter session (CLI, MCP or connectViaExtension)')
          }
        }
        const created = (await sendToExtension({
          extensionId: resolvedExtensionId,
          method: 'forwardCDPCommand',
          params: {
            method,
            params: createParams,
            source,
            tabGroup: clientTabGroup,
            tabGroupKey: clientSessionKey,
            tabGroupColor: clientTabGroupColor,
          },
        })) as Protocol.Target.CreateTargetResponse
        // The process may be killed before the tab attaches, so do not wait for rememberLibTab
        if (client?.sessionId) {
          idleSessions.get(client.sessionId)?.libTabs.add(created.targetId)
        }
        if (idleSessionId && idleTimeoutMs !== undefined && conn) {
          idleTabs.set(created.targetId, { sessionId: idleSessionId, extensionId: conn.stableKey, idleTimeoutMs })
          updateIdleTabs(idleSessionId)
        }
        return created
      }

      case 'Target.closeTarget': {
        return await sendToExtension({
          extensionId: resolvedExtensionId,
          method: 'forwardCDPCommand',
          params: { method, params, source },
        })
      }

      // Playwright reads and writes context cookies on the browser target (context.cookies(),
      // context.addCookies(), route.fetch()). chrome.debugger cannot reach the browser target,
      // so run the Network equivalent on any tab: one cookie store is shared by the whole profile.
      // Works with every extension version, it only forwards Network commands (issue #66).
      case 'Storage.getCookies':
      case 'Storage.setCookies': {
        // Remote control keeps the original method, so the extension rejects it
        if (sessionId || (conn && relayState.isRemoteExtension(conn))) {
          break
        }
        const tab = Array.from(connectedTargets.values()).find((target) => {
          return target.targetInfo.type === 'page' && !isRestrictedTarget(target.targetInfo)
        })
        if (!tab) {
          throw new Error(`${method} needs an open page in this browser. Create one with context.newPage() first.`)
        }
        const cookieParams = params as Protocol.Storage.SetCookiesRequest | undefined
        return await sendToExtension({
          extensionId: resolvedExtensionId,
          method: 'forwardCDPCommand',
          params:
            method === 'Storage.getCookies'
              ? { sessionId: tab.sessionId, method: 'Network.getAllCookies', params: {}, source }
              : { sessionId: tab.sessionId, method: 'Network.setCookies', params: { cookies: cookieParams?.cookies || [] }, source },
        })
      }

      case 'Storage.clearCookies': {
        if (sessionId) {
          break
        }
        throw new Error(
          'context.clearCookies() is not supported: in the user browser it deletes cookies for every site in the profile. Delete cookies by name with Network.deleteCookies on a page CDP session.',
        )
      }

      // releasePage(page): sent on the page's own session. canSee above already rejected other sessions' tabs.
      case 'Playwriter.releasePage': {
        if (!commandTarget || commandTarget.targetInfo.type !== 'page') {
          throw new Error('releasePage() needs a page attached through Playwriter')
        }
        const result = (await sendToExtension({
          extensionId: resolvedExtensionId,
          method: 'releaseTab',
          params: { targetId: commandTarget.targetId },
        })) as ReleaseTabResult | undefined
        // Old extensions do not know releaseTab and reply with an empty result
        if (result?.success !== true) {
          throw new Error('releasePage() needs a newer Playwriter extension. Update the extension.')
        }
        return {}
      }

      case 'Target.attachToBrowserTarget': {
        // Unique per attach: Playwright keys child sessions by id, so a shared id would replace earlier sessions
        return { sessionId: BROWSER_SESSION_PREFIX + crypto.randomUUID() } satisfies Protocol.Target.AttachToBrowserTargetResponse
      }

      // listAllTabs(): every open tab, read without attaching. Other sessions' private tabs are left out.
      case 'Playwriter.listAllTabs': {
        const result = (await sendToExtension({
          extensionId: resolvedExtensionId,
          method: 'listAllTabs',
          params: {},
        })) as ListAllTabsResult | undefined
        if (!result?.tabs) {
          throw new Error('listAllTabs() needs a newer Playwriter extension. Update the extension.')
        }
        const hiddenTargetIds = new Set(
          Array.from(connectedTargets.values())
            .filter((target) => !canSee(target))
            .map((target) => target.targetId),
        )
        return { tabs: result.tabs.filter((tab) => !hiddenTargetIds.has(tab.targetId)) } satisfies ListAllTabsResult
      }

      // tab.close() and tab.page(). canSee above already rejected other sessions' tabs.
      case 'Playwriter.closeTab':
      case 'Playwriter.attachTab': {
        if (typeof commandTargetId !== 'string') {
          throw new Error(`${method} needs a targetId`)
        }
        const result = (await sendToExtension({
          extensionId: resolvedExtensionId,
          method: method === 'Playwriter.closeTab' ? 'closeTab' : 'attachTab',
          params: { targetId: commandTargetId },
        })) as TabActionResult | undefined
        if (result?.success !== true) {
          throw new Error('listAllTabs() needs a newer Playwriter extension. Update the extension.')
        }
        return {}
      }

      // Ghost Browser API - forward to extension for chrome.ghostPublicAPI/ghostProxies/projects
      case 'ghost-browser': {
        return await sendToExtension({
          extensionId: resolvedExtensionId,
          method: 'ghost-browser',
          params,
        })
      }

      case 'Page.captureScreenshot': {
        // Hide playwriter UI, scrollbars and caret during the capture (4 blocking round trips). An adopted
        // stylesheet set from a playwriter isolated world: page scripts see no calls, nodes or attribute changes.
        const sendCommand = (cdpMethod: string, cdpParams?: object) => {
          return sendToExtension({
            extensionId: resolvedExtensionId,
            method: 'forwardCDPCommand',
            params: { sessionId, method: cdpMethod, params: cdpParams, source },
          })
        }
        const frameId = sessionId ? connectedTargets.get(sessionId)?.targetInfo.targetId : undefined
        const world = frameId
          ? ((await sendCommand('Page.createIsolatedWorld', { frameId, worldName: PLAYWRITER_WORLD_NAME }).catch(
              () => undefined,
            )) as Protocol.Page.CreateIsolatedWorldResponse | undefined)
          : undefined
        const evaluateInWorld = async (expression: string) => {
          if (world?.executionContextId === undefined) {
            return
          }
          await sendCommand('Runtime.evaluate', { expression, contextId: world.executionContextId })
        }
        try {
          await evaluateInWorld(HIDE_UI_FOR_SCREENSHOT).catch(() => {})
          return await sendCommand(method, params)
        } finally {
          // Also after a failed capture, so the page UI is not left hidden. A cleanup error must not replace the result.
          await evaluateInWorld(SHOW_UI_AFTER_SCREENSHOT).catch(() => {})
        }
      }

      case 'Page.startScreencast':
      case 'Page.stopScreencast': {
        if (!sessionId || !clientId || !resolvedExtensionId) {
          break
        }
        const key = `${resolvedExtensionId}\0${sessionId}`
        const entry = screencasts.get(key) || { extensionId: resolvedExtensionId, sessionId, clients: new Map() }
        screencasts.set(key, entry)
        if (method === 'Page.startScreencast') {
          entry.clients.set(clientId, (params || {}) as Protocol.Page.StartScreencastRequest)
        } else {
          entry.clients.delete(clientId)
        }
        try {
          await applyScreencast({ extensionId: resolvedExtensionId, sessionId, source })
        } catch (error) {
          if (method === 'Page.startScreencast') {
            entry.clients.delete(clientId)
          }
          if (method === 'Page.startScreencast' && nativeRecordings.has(key)) {
            throw new Error(
              'This tab is being recorded with recording.start. Screencast (live view, skill recorder frames, stream) works again after the recording stops.',
              { cause: error },
            )
          }
          throw error
        }
        return {}
      }

      case 'Page.startScreenRecording':
      case 'Page.stopScreenRecording': {
        if (!sessionId || !clientId || !resolvedExtensionId) {
          break
        }
        const key = `${resolvedExtensionId}\0${sessionId}`
        const forward = () => {
          return sendToExtension({
            extensionId: resolvedExtensionId,
            method: 'forwardCDPCommand',
            params: { sessionId, method, params, source },
          }) as Promise<{ stream?: string }>
        }
        if (method === 'Page.stopScreenRecording') {
          // Also on error: "No active screen recording" means nothing is left to release
          return await forward().finally(() => {
            nativeRecordings.delete(key)
          })
        }
        const result = await forward()
        if (result?.stream) {
          nativeRecordings.set(key, { extensionId: resolvedExtensionId, sessionId, clientId, stream: result.stream })
          // The client disconnected while Chrome was starting: release now, no later onClose comes
          if (!store.getState().playwrightClients.has(clientId)) {
            releaseClientRecordings(clientId)
          }
        }
        return result
      }

      case 'Runtime.enable': {
        if (!sessionId || !resolvedExtensionId) {
          break
        }
        const key = `${resolvedExtensionId}\0${sessionId}`
        const runtime = runtimes.get(key)
        if (runtime && clientId) {
          runtime.holders.add(clientId)
          await runtime.enabled
          // Round trip on the same session first: Chrome answers in order, so this client's
          // earlier commands (Page.getFrameTree) are answered before the contexts arrive.
          // Playwright drops contexts of frames it does not know yet.
          await sendToExtension({
            extensionId: resolvedExtensionId,
            method: 'forwardCDPCommand',
            params: { sessionId, method: 'Runtime.getIsolateId', params: {}, source },
          }).catch(() => {})
          // Replay to this client only. Re-enabling would re-emit contexts to every client.
          for (const context of runtime.contexts.values()) {
            sendToPlaywright({
              message: { sessionId, method: 'Runtime.executionContextCreated', params: { context } },
              clientId,
              source: 'server',
            })
          }
          return {}
        }
        // Set before any event arrives, so the contexts of this enable are tracked
        const enabled = enableRuntime({ extensionId: resolvedExtensionId, sessionId, method, params, source })
        runtimes.set(key, { enabled, contexts: new Map(), holders: new Set(clientId ? [clientId] : []) })
        try {
          return await enabled
        } catch (error) {
          if (runtimes.get(key)?.enabled === enabled) {
            runtimes.delete(key)
          }
          throw error
        }
      }

      case 'Runtime.disable': {
        if (!sessionId || !resolvedExtensionId) {
          break
        }
        const key = `${resolvedExtensionId}\0${sessionId}`
        const runtime = runtimes.get(key)
        if (!runtime) {
          break
        }
        if (clientId) {
          runtime.holders.delete(clientId)
        }
        // Another client still needs Runtime (its contexts and console events). Keep it on.
        if (runtime.holders.size > 0) {
          return {}
        }
        runtimes.delete(key)
        break
      }
    }

    const input = { method, params }
    const liveClient = clientId ? store.getState().playwrightClients.get(clientId) : client
    if (
      sessionId &&
      resolvedExtensionId &&
      (!clientId || liveClient) &&
      isPacedInput(input) &&
      shouldHumanizeInput({ patchright: liveClient?.patchright ?? false, url: connectedTargets.get(sessionId)?.targetInfo.url })
    ) {
      await humanInput
        .beforeInput({
          extensionId: resolvedExtensionId,
          sessionId,
          input,
          root: connectedTargets.get(sessionId)?.targetInfo.type === 'page',
          clientId: liveClient?.id,
          send: (extraMethod, extraParams) => {
            return sendToExtension({
              extensionId: resolvedExtensionId,
              method: 'forwardCDPCommand',
              params: { sessionId, method: extraMethod, params: extraParams, source },
            })
          },
        })
        .catch((error) => {
          logger?.log(pc.yellow(`[HumanInput] ${method} pacing failed: ${String(error)}`))
        })
    }

    const awaitsPromise =
      (method === 'Runtime.evaluate' || method === 'Runtime.callFunctionOn') &&
      !!params &&
      typeof params === 'object' &&
      'awaitPromise' in params &&
      params.awaitPromise === true
    const result = await sendToExtension({
      extensionId: resolvedExtensionId,
      method: 'forwardCDPCommand',
      params: { sessionId, method, params, source },
      timeout: awaitsPromise ? timeouts.awaitPromise : timeouts.command,
    })
    if (method === 'DOM.getContentQuads' && sessionId && resolvedExtensionId) {
      const { quads } = result as Partial<Protocol.DOM.GetContentQuadsResponse>
      if (quads) {
        humanInput.rememberQuads({ extensionId: resolvedExtensionId, sessionId, quads })
      }
    }
    return result
  }

  // Runtime.enable is per tab, not per CDP client. The extension answers each one with
  // Runtime.disable + enable, which re-emits every context to all clients, and Playwright
  // then destroys the old ones: in-flight evaluates and handles of other clients fail.
  // So only the first enable per target session is forwarded. Later clients get the
  // contexts tracked from events, replayed to them only.
  // holders: clients that enabled Runtime and did not disable it. Runtime.disable reaches
  // Chrome only from the last holder (Patchright turns Runtime on only to read logs).
  // Disconnected clients stop holding it, but Runtime stays on until someone disables it.
  const runtimes = new Map<
    string,
    {
      enabled: Promise<unknown>
      contexts: Map<number, Protocol.Runtime.ExecutionContextDescription>
      holders: Set<string>
    }
  >()

  // Focus emulation makes document.hasFocus() true in a background tab. Like a person switching tabs, a tab
  // reports focus only while an execute of a CLI session sends it commands, then has its real focus again.
  // Ported from anomalyco/browse cdp/tab-activity.ts. MCP and SDK clients keep Playwright's always-on emulation.
  const executingSessions = new Map<string, number>()
  // `${extensionId}\0${tabSessionId}` -> CLI sessions whose running execute uses the tab
  const focusedTabs = new Map<string, Set<string>>()
  // MCP/SDK clients request persistent emulation. CLI cleanup must not undo their setting.
  const persistentFocus = new Map<string, Set<string>>()
  const focusUpdates = new Map<string, Promise<unknown>>()

  async function setFocusEmulation({ extensionId, tabSessionId, enabled }: { extensionId: string; tabSessionId: string; enabled: boolean }) {
    const key = `${extensionId}\0${tabSessionId}`
    const update = (focusUpdates.get(key) ?? Promise.resolve()).then(() => sendToExtension({
      extensionId,
      method: 'forwardCDPCommand',
      params: { sessionId: tabSessionId, method: 'Emulation.setFocusEmulationEnabled', params: { enabled: enabled || (persistentFocus.get(key)?.size ?? 0) > 0 } },
    })).catch((error) => {
      logger?.log(pc.yellow(`[Focus] setFocusEmulationEnabled ${enabled} failed: ${String(error)}`))
    })
    focusUpdates.set(key, update)
    await update
    if (focusUpdates.get(key) === update) focusUpdates.delete(key)
  }

  async function focusTab({ extensionId, tabSessionId, cliSessionId }: { extensionId: string; tabSessionId: string; cliSessionId: string }) {
    const key = `${extensionId}\0${tabSessionId}`
    const sessions = focusedTabs.get(key) ?? new Set<string>()
    if (sessions.has(cliSessionId)) {
      return
    }
    focusedTabs.set(key, sessions.add(cliSessionId))
    if (sessions.size === 1) {
      await setFocusEmulation({ extensionId, tabSessionId, enabled: true })
    }
  }

  function startSessionExecute(cliSessionId: string): void {
    executingSessions.set(cliSessionId, (executingSessions.get(cliSessionId) ?? 0) + 1)
    updateIdleTabs(cliSessionId)
  }

  function endSessionExecute(cliSessionId: string): void {
    const running = (executingSessions.get(cliSessionId) ?? 1) - 1
    if (running > 0) {
      executingSessions.set(cliSessionId, running)
      return
    }
    executingSessions.delete(cliSessionId)
    updateIdleTabs(cliSessionId)
    for (const [key, sessions] of focusedTabs) {
      if (!sessions.delete(cliSessionId) || sessions.size > 0) {
        continue
      }
      focusedTabs.delete(key)
      const [extensionId, tabSessionId] = key.split('\0')
      void setFocusEmulation({ extensionId, tabSessionId, enabled: false })
    }
  }

  function releaseClientRuntimes(clientId: string): void {
    for (const runtime of runtimes.values()) {
      runtime.holders.delete(clientId)
    }
  }

  function trackRuntimeEvent({ extensionId, event }: { extensionId: string; event: CDPEventBase }): void {
    if (event.method === 'Target.detachedFromTarget') {
      const params = event.params as Protocol.Target.DetachedFromTargetEvent
      runtimes.delete(`${extensionId}\0${params.sessionId}`)
      return
    }
    const contexts = runtimes.get(`${extensionId}\0${event.sessionId}`)?.contexts
    if (!contexts) {
      return
    }
    if (event.method === 'Runtime.executionContextCreated') {
      const { context } = event.params as Protocol.Runtime.ExecutionContextCreatedEvent
      contexts.set(context.id, context)
    } else if (event.method === 'Runtime.executionContextDestroyed') {
      const params = event.params as Protocol.Runtime.ExecutionContextDestroyedEvent
      contexts.delete(params.executionContextId)
    } else if (event.method === 'Runtime.executionContextsCleared') {
      contexts.clear()
    }
  }

  function forgetExtensionRuntimes(extensionId: string): void {
    Array.from(runtimes.keys())
      .filter((key) => {
        return key.startsWith(`${extensionId}\0`)
      })
      .forEach((key) => {
        runtimes.delete(key)
      })
  }

  async function enableRuntime({
    extensionId,
    sessionId,
    method,
    params,
    source,
  }: {
    extensionId: string
    sessionId: string
    method: string
    params: CDPCommand['params']
    source?: CDPCommand['source']
  }): Promise<unknown> {
    // Wait for the main frame context, so the page is usable when the enable returns
    const contextCreatedPromise = new Promise<void>((resolve) => {
      const handler = ({ event }: { event: CDPEventBase }) => {
        if (event.method === 'Runtime.executionContextCreated' && event.sessionId === sessionId) {
          const params = event.params as Protocol.Runtime.ExecutionContextCreatedEvent | undefined
          if (params?.context?.auxData?.isDefault === true) {
            clearTimeout(timeout)
            emitter.off('cdp:event', handler)
            resolve()
          }
        }
      }
      const timeout = setTimeout(() => {
        emitter.off('cdp:event', handler)
        logger?.log(
          pc.yellow(
            `IMPORTANT: Runtime.enable timed out waiting for main frame executionContextCreated (sessionId: ${sessionId}). This may cause pages to not be visible immediately.`,
          ),
        )
        resolve()
      }, 3000)
      emitter.on('cdp:event', handler)
    })

    const result = await sendToExtension({
      extensionId,
      method: 'forwardCDPCommand',
      params: { sessionId, method, params, source },
    })

    await contextCreatedPromise

    return result
  }

  const app = new Hono()

  // Global error handler — ensures server errors are logged, not silently swallowed
  app.onError((err, c) => {
    logger?.error('Unhandled route error:', err)
    return c.json({ error: err.message }, 500)
  })

  // CORS middleware for HTTP endpoints.
  // Only our extension IDs may read responses via fetch/XHR. The toolbar
  // Record button does not fetch from the page; the service worker does.
  // WebSocket connections have their own separate origin validation.
  app.use(
    '*',
    cors({
      origin: (origin) => {
        return isOurExtensionOrigin(origin) ? origin : null
      },
      allowMethods: ['GET', 'POST', 'HEAD', 'OPTIONS'],
    }),
  )
  // Host header validation to prevent DNS rebinding attacks.
  // DNS rebinding is worse than a simple cross-origin request: the attacker
  // serves a page from http://evil.com:19988, then rebinds the DNS to
  // 127.0.0.1. The browser now considers requests to our relay as same-origin,
  // so Sec-Fetch-Site is "same-origin", CORS doesn't apply, and JSON POSTs
  // don't need preflight. This bypasses all our other defenses.
  // By rejecting any Host that isn't a known localhost value we kill DNS
  // rebinding at the root. When a valid token is provided (remote access), we
  // allow through regardless of Host since remote clients use real hostnames.
  const ALLOWED_HOSTS = new Set([
    'localhost',
    '127.0.0.1',
    '[::1]',
    '::1',
  ])
  // Name in handoff focus links. Browsers resolve *.localhost to loopback (RFC 6761), but some system
  // resolvers ask network DNS, so it only opens /handoff/*, never the privileged routes.
  const HANDOFF_HOST = 'playwriter.localhost'

  // Parse the Host header into just the hostname, handling IPv6 brackets and
  // port suffixes. Returns null for missing or malformed values.
  function parseHostname(hostHeader: string | undefined): string | null {
    const value = hostHeader?.trim().toLowerCase()
    if (!value) {
      return null
    }
    // IPv6 in brackets: [::1] or [::1]:19988
    if (value.startsWith('[')) {
      const closingBracket = value.indexOf(']')
      if (closingBracket === -1) {
        return null
      }
      const host = value.slice(0, closingBracket + 1)
      const rest = value.slice(closingBracket + 1)
      if (rest && !/^:\d+$/.test(rest)) {
        return null
      }
      return host
    }
    // Bare ::1 without brackets (uncommon but possible)
    if (value === '::1') {
      return '::1'
    }
    // hostname or hostname:port
    const colonIndex = value.indexOf(':')
    if (colonIndex === -1) {
      return value
    }
    const host = value.slice(0, colonIndex)
    const portPart = value.slice(colonIndex + 1)
    if (!/^\d+$/.test(portPart)) {
      return null
    }
    return host || null
  }

  function isOurExtensionOrigin(origin: string | undefined): boolean {
    if (!origin?.startsWith('chrome-extension://')) {
      return false
    }
    return EXTENSION_IDS.includes(origin.slice('chrome-extension://'.length))
  }

  function isTokenEqual(candidate: string | null): boolean {
    if (!token || candidate === null) {
      return false
    }
    const expected = Buffer.from(token)
    const actual = Buffer.from(candidate)
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected)
  }

  function hasValidToken(c: { req: { header: (name: string) => string | undefined; url: string } }): boolean {
    const authHeader = c.req.header('authorization') || ''
    const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null
    const queryToken = new URL(c.req.url, 'http://localhost').searchParams.get('token')
    return isTokenEqual(bearerToken) || isTokenEqual(queryToken)
  }

  const requireTokenWhenConfigured = async (
    c: Parameters<Parameters<typeof app.use>[1]>[0],
    next: () => Promise<void>,
  ) => {
    if (!token || hasValidToken(c)) {
      return next()
    }
    logger?.log(pc.red(`Rejecting ${c.req.path}: invalid or missing token`))
    return c.text('Unauthorized', 401)
  }

  app.use('*', async (c, next) => {
    const hostname = parseHostname(c.req.header('host'))
    if (hostname && ALLOWED_HOSTS.has(hostname)) {
      return next()
    }
    if (hostname === HANDOFF_HOST && c.req.path.startsWith('/handoff/')) {
      return next()
    }
    // Remote clients with a valid token are allowed regardless of Host
    if (hasValidToken(c)) {
      return next()
    }
    // Missing Host header from non-browser clients (curl without Host) is fine
    // in local mode since they're not browser-based DNS rebinding attacks
    if (!hostname && !token) {
      return next()
    }
    logger?.log(pc.red(`Rejecting request with unexpected Host header: ${c.req.header('host')} (DNS rebinding protection)`))
    return c.text('Forbidden - Invalid Host header', 403)
  })

  const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app })

  const getCdpWsUrl = (c: { req: { header: (name: string) => string | undefined } }) => {
    const hostHeader = c.req.header('host') || `${host}:${port}`
    return `ws://${hostHeader}/cdp`
  }

  app.get('/', (c) => {
    return c.text('OK')
  })

  // pid, instanceId and activeExecutes were added later. Old clients only read version.
  app.get('/version', (c) => {
    return c.json({ version: VERSION, pid: process.pid, instanceId: relayInstanceId, activeExecutes })
  })

  // Focus links from handoff(): the random handoff token is the secret, so no relay token is needed.
  // GET only serves the page; the page POSTs, so link prefetchers never move focus.
  app.get('/handoff/:token', (c) => {
    return c.html(focusPageHtml())
  })
  app.post('/handoff/:token', async (c) => {
    const focused = await focusHandoff({ token: c.req.param('token') }).catch(() => false)
    return focused ? c.body(null, 204) : c.text('This handoff has ended', 404)
  })

  app.use('/extension/status', requireTokenWhenConfigured)
  app.use('/extensions/status', requireTokenWhenConfigured)
  app.use('/json', requireTokenWhenConfigured)
  app.use('/json/*', requireTokenWhenConfigured)

  app.get('/extension/status', (c) => {
    const defaultExtension = getExtensionConnection(null, { allowFallback: true })
    const connected = relayState.getLocalExtensions(store.getState()).length > 0
    const activeTargets = defaultExtension?.connectedTargets.size || 0
    const info = defaultExtension?.info

    return c.json({
      connected,
      activeTargets,
      browser: info?.browser || null,
      profile: info ? { email: info.email || '', id: info.id || '' } : null,
      playwriterVersion: info?.version || null,
      inventoryReady: defaultExtension?.inventoryReady ?? false,
    })
  })

  app.get('/extensions/status', (c) => {
    const extensions = Array.from(store.getState().extensions.values()).map((ext) => {
      return {
        extensionId: ext.id,
        stableKey: ext.stableKey,
        browser: ext.info.browser || null,
        profile: ext.info ? { email: ext.info.email || '', id: ext.info.id || '' } : null,
        activeTargets: ext.connectedTargets.size,
        playwriterVersion: ext.info?.version || null,
        inventoryReady: ext.inventoryReady,
      }
    })
    return c.json({ extensions })
  })

  // CDP Discovery Endpoints - Standard Chrome DevTools Protocol HTTP API
  // Allows tools like Playwright to discover the WebSocket URL via http://host:port
  // Spec: https://chromium.googlesource.com/chromium/src/+/main/content/browser/devtools/devtools_http_handler.cc

  app
    .on(['GET', 'PUT'], '/json/version', (c) => {
      return c.json({
        Browser: `Playwriter/${VERSION}`,
        'Protocol-Version': '1.3',
        webSocketDebuggerUrl: getCdpWsUrl(c),
      })
    })
    .on(['GET', 'PUT'], '/json/version/', (c) => {
      return c.json({
        Browser: `Playwriter/${VERSION}`,
        'Protocol-Version': '1.3',
        webSocketDebuggerUrl: getCdpWsUrl(c),
      })
    })
    .on(['GET', 'PUT'], '/json/list', (c) => {
      const wsUrl = getCdpWsUrl(c)
      const defaultTargets = getExtensionConnection(null, { allowFallback: true })?.connectedTargets || new Map()
      return c.json(
        Array.from(defaultTargets.values()).map((t) => ({
          id: t.targetId,
          type: t.targetInfo.type,
          title: t.targetInfo.title,
          description: t.targetInfo.title,
          url: t.targetInfo.url,
          webSocketDebuggerUrl: wsUrl,
          devtoolsFrontendUrl: `/devtools/inspector.html?ws=${wsUrl.replace('ws://', '')}`,
        })),
      )
    })
    .on(['GET', 'PUT'], '/json/list/', (c) => {
      const wsUrl = getCdpWsUrl(c)
      const defaultTargets = getExtensionConnection(null, { allowFallback: true })?.connectedTargets || new Map()
      return c.json(
        Array.from(defaultTargets.values()).map((t) => ({
          id: t.targetId,
          type: t.targetInfo.type,
          title: t.targetInfo.title,
          description: t.targetInfo.title,
          url: t.targetInfo.url,
          webSocketDebuggerUrl: wsUrl,
          devtoolsFrontendUrl: `/devtools/inspector.html?ws=${wsUrl.replace('ws://', '')}`,
        })),
      )
    })
    .on(['GET', 'PUT'], '/json', (c) => {
      const wsUrl = getCdpWsUrl(c)
      const defaultTargets = getExtensionConnection(null, { allowFallback: true })?.connectedTargets || new Map()
      return c.json(
        Array.from(defaultTargets.values()).map((t) => ({
          id: t.targetId,
          type: t.targetInfo.type,
          title: t.targetInfo.title,
          description: t.targetInfo.title,
          url: t.targetInfo.url,
          webSocketDebuggerUrl: wsUrl,
          devtoolsFrontendUrl: `/devtools/inspector.html?ws=${wsUrl.replace('ws://', '')}`,
        })),
      )
    })
    .on(['GET', 'PUT'], '/json/', (c) => {
      const wsUrl = getCdpWsUrl(c)
      const defaultTargets = getExtensionConnection(null, { allowFallback: true })?.connectedTargets || new Map()
      return c.json(
        Array.from(defaultTargets.values()).map((t) => ({
          id: t.targetId,
          type: t.targetInfo.type,
          title: t.targetInfo.title,
          description: t.targetInfo.title,
          url: t.targetInfo.url,
          webSocketDebuggerUrl: wsUrl,
          devtoolsFrontendUrl: `/devtools/inspector.html?ws=${wsUrl.replace('ws://', '')}`,
        })),
      )
    })

  // Validate Origin header for WebSocket connections to prevent cross-origin attacks.
  // Browsers always send Origin header for WebSocket connections, but Node.js clients don't.
  // We only allow our specific extension IDs to prevent malicious websites or extensions
  // from connecting to the local WebSocket server.
  app.get(
    '/cdp/:clientId?',
    (c, next) => {
      const origin = c.req.header('origin')

      // Validate Origin header if present (Node.js clients don't send it)
      if (origin) {
        if (origin.startsWith('chrome-extension://')) {
          const extensionId = origin.replace('chrome-extension://', '')
          if (!EXTENSION_IDS.includes(extensionId)) {
            logger?.log(pc.red(`Rejecting /cdp WebSocket from unknown extension: ${extensionId}`))
            return c.text('Forbidden', 403)
          }
        } else {
          logger?.log(pc.red(`Rejecting /cdp WebSocket from origin: ${origin}`))
          return c.text('Forbidden', 403)
        }
      }

      if (token && !hasValidToken(c)) {
        logger?.log(pc.red(`Rejecting ${c.req.path}: invalid or missing token`))
        return c.text('Unauthorized', 401)
      }
      return next()
    },
    upgradeWebSocket((c) => {
      const clientId = c.req.param('clientId') || crypto.randomUUID()
      const url = new URL(c.req.url, 'http://localhost')
      const requestedExtensionId = url.searchParams.get('extensionId')
      const clientSessionId = url.searchParams.get('session') || undefined
      const clientTabGroup = normalizeTabGroupTitle(url.searchParams.get('tabGroup')) || undefined
      const clientTabGroupColor = normalizeTabGroupColor(url.searchParams.get('tabGroupColor')) || undefined
      const clientKind = url.searchParams.get('client')
      const clientPatchright = url.searchParams.get('patchright') === '1'
      // When extensionId is explicit, resolve directly. Otherwise use fallback which
      // handles single-extension and uniquely-active-extension cases (#52).
      const resolvedExtension = requestedExtensionId
        ? getExtensionConnection(requestedExtensionId)
        : getExtensionConnection(null, { allowFallback: true })
      const clientExtensionId = resolvedExtension?.id || null

      const getBoundExtensionIdForClient = (): string | null => {
        const client = store.getState().playwrightClients.get(clientId)
        return client?.extensionId || null
      }

      // A refused socket still gets onClose, where clientId can name another, healthy client.
      let isAccepted = false

      return {
        async onOpen(_event, ws) {
          if (store.getState().playwrightClients.has(clientId)) {
            logger?.log(pc.yellow(`Rejecting duplicate Playwright clientId: ${clientId}`))
            ws.close(4004, 'Duplicate Playwright clientId')
            return
          }

          if (!clientExtensionId) {
            const reason = requestedExtensionId
              ? `Unknown extensionId: ${requestedExtensionId}`
              : 'Multiple extensions connected. Specify extensionId.'
            logger?.log(pc.yellow(`Rejecting Playwright client ${clientId}: ${reason}`))
            ws.close(4003, reason)
            return
          }

          isAccepted = true
          // Add client first so it can receive Target.attachedToTarget events
          store.setState((s) => {
            return relayState.addPlaywrightClient(s, {
              id: clientId,
              extensionId: clientExtensionId,
              ws,
              sessionId: clientSessionId,
              tabGroup: clientTabGroup,
              tabGroupColor: clientTabGroupColor,
              patchright: clientPatchright,
            })
          })
          if (clientSessionId) {
            stopIdleTimer(clientSessionId)
            updateIdleTabs(clientSessionId)
          }
          const extensionConnection = getExtensionConnection(clientExtensionId)
          const targetCount = extensionConnection?.connectedTargets.size || 0
          logger?.log(
            pc.green(
              `Playwright client connected: ${clientId} (${store.getState().playwrightClients.size} total) (extension? ${!!extensionConnection}) (${targetCount} pages)`,
            ),
          )
          if (clientKind === 'mcp') {
            trackEvent('mcp_connected', {})
          }
        },

        async onMessage(event, ws) {
          let message: CDPCommand

          try {
            message = JSON.parse(event.data.toString())
          } catch {
            return
          }

          const { id, sessionId, method, params, source } = message

          logCdpJson({
            timestamp: new Date().toISOString(),
            direction: 'from-playwright',
            clientId,
            message,
          })

          logCdpMessage({
            direction: 'from-playwright',
            clientId,
            method,
            sessionId,
            id,
          })

          emitter.emit('cdp:command', { clientId, command: message })

          const boundExtensionId = getBoundExtensionIdForClient()
          const extensionConn = getExtensionConnection(boundExtensionId)
          if (!extensionConn) {
            sendToPlaywright({
              message: {
                id,
                sessionId,
                error: { message: 'Extension not connected' },
              },
              clientId,
            })
            return
          }

          try {
            const result = await routeCdpCommand({
              extensionId: extensionConn.id,
              method,
              params,
              sessionId,
              source,
              clientId,
            })
            if (method === 'Runtime.runIfWaitingForDebugger' && sessionId) {
              const target = store.getState().extensions.get(extensionConn.id)?.connectedTargets.get(sessionId)
              if (target?.workerScriptLoaded) {
                sendToPlaywright({ clientId, source: 'server', message: { sessionId, method: 'Inspector.workerScriptLoaded', params: {} } })
              }
            }

            // Replay existing workers when a page session reattaches, before the command response.
            if (method === 'Target.setAutoAttach' && sessionId && params?.autoAttach) {
              const extension = store.getState().extensions.get(extensionConn.id)
              const client = store.getState().playwrightClients.get(clientId)
              for (const target of extension?.connectedTargets.values() ?? []) {
                if (target.parentSessionId !== sessionId || !client || !canClientSeeTarget({ client, target })) {
                  continue
                }
                sendToPlaywright({
                  clientId,
                  source: 'server',
                  message: {
                    sessionId,
                    method: 'Target.attachedToTarget',
                    params: { sessionId: target.sessionId, targetInfo: target.targetInfo, waitingForDebugger: false },
                  },
                })
              }
            }

            if (method === 'Target.setAutoAttach' && !sessionId) {
              const client = store.getState().playwrightClients.get(clientId)
              if (client?.extensionId === extensionConn.id) replayTargets(client)
            }

            if (method === 'Target.setDiscoverTargets' && params?.discover) {
              const freshExt2 = store.getState().extensions.get(extensionConn.id)
              const freshTargets2 = freshExt2?.connectedTargets || new Map()
              const client = store.getState().playwrightClients.get(clientId)
              for (const target of freshTargets2.values()) {
                // Skip restricted targets (extensions, chrome:// URLs, non-page types) and other sessions' tabs
                if (isRestrictedTarget(target.targetInfo) || (client && !canClientSeeTarget({ client, target }))) {
                  continue
                }
                const targetCreatedPayload = {
                  method: 'Target.targetCreated',
                  params: {
                    targetInfo: {
                      ...target.targetInfo,
                      attached: true,
                    },
                  },
                } satisfies CDPEventFor<'Target.targetCreated'>
                if (!target.targetInfo.url) {
                  logger?.error(
                    pc.red('[Server] WARNING: Target.targetCreated sent with empty URL!'),
                    JSON.stringify(targetCreatedPayload),
                  )
                }
                logger?.log(
                  pc.magenta('[Server] Target.targetCreated full payload:'),
                  JSON.stringify(targetCreatedPayload),
                )
                sendToPlaywright({
                  message: targetCreatedPayload,
                  clientId,
                  source: 'server',
                })
              }
            }

            if (method === 'Target.attachToTarget') {
              const attachResponse = result as Protocol.Target.AttachToTargetResponse | undefined
              const attachRequestParams = params
              if (attachResponse?.sessionId) {
                const freshExt3 = store.getState().extensions.get(extensionConn.id)
                const freshTargets3 = freshExt3?.connectedTargets || new Map()
                const target = Array.from(freshTargets3.values()).find((t) => {
                  return t.targetId === attachRequestParams?.targetId
                })
                const client = store.getState().playwrightClients.get(clientId)
                if (target && client?.extensionId === extensionConn.id && canClientSeeTarget({ client, target })) {
                  const attachedPayload = {
                    method: 'Target.attachedToTarget',
                    params: {
                      sessionId: attachResponse.sessionId,
                      targetInfo: {
                        ...target.targetInfo,
                        attached: true,
                      },
                      waitingForDebugger: false,
                    },
                  } satisfies CDPEventFor<'Target.attachedToTarget'>
                  if (!target.targetInfo.url) {
                    logger?.error(
                      pc.red('[Server] WARNING: Target.attachedToTarget (from attachToTarget) sent with empty URL!'),
                      JSON.stringify(attachedPayload),
                    )
                  }
                  logger?.log(
                    pc.magenta('[Server] Target.attachedToTarget (from attachToTarget) payload:'),
                    JSON.stringify(attachedPayload),
                  )
                  sendToPlaywright({
                    message: attachedPayload,
                    clientId,
                    source: 'server',
                  })
                }
              }
            }

            const response: CDPResponseBase = { id, sessionId, result }
            sendToPlaywright({ message: response, clientId })
            emitter.emit('cdp:response', { clientId, response, command: message })
          } catch (e) {
            logger?.error('Error handling CDP command:', method, params, e)
            const errorResponse: CDPResponseBase = {
              id,
              sessionId,
              error: { message: (e as Error).message },
            }
            sendToPlaywright({ message: errorResponse, clientId })
            emitter.emit('cdp:response', { clientId, response: errorResponse, command: message })
          }
        },

        onClose() {
          if (!isAccepted) {
            return
          }
          releaseClientScreencasts(clientId)
          releaseClientRecordings(clientId)
          releaseClientRuntimes(clientId)
          humanInput.cancelClient({ clientId })
          for (const [key, holders] of persistentFocus) {
            holders.delete(clientId)
            if (holders.size === 0) persistentFocus.delete(key)
          }
          store.setState((s) => relayState.removePlaywrightClient(s, { clientId }))
          if (clientSessionId) {
            startIdleTimer(clientSessionId)
            updateIdleTabs(clientSessionId)
          }
          logger?.log(pc.yellow(`Playwright client disconnected: ${clientId} (${store.getState().playwrightClients.size} remaining)`))
        },

        onError(event) {
          logger?.error(`Playwright WebSocket error [${clientId}]:`, event)
        },
      }
    }),
  )

  const getExtensionInfoFromRequest = (c: {
    req: { query: (name: string) => string | undefined }
  }): relayState.ExtensionInfo => {
    const browser = c.req.query('browser')
    const email = c.req.query('email')
    const id = c.req.query('id')
    const installId = c.req.query('installId')
    const version = c.req.query('v')
    return {
      browser: browser || undefined,
      email: email || undefined,
      id: id || undefined,
      installId: installId || undefined,
      version: version || undefined,
    }
  }

  const getExtensionCapabilitiesFromRequest = (c: {
    req: { query: (name: string) => string | undefined }
  }): string[] => {
    return (c.req.query('capabilities') || '')
      .split(',')
      .filter((capability) => {
        return Boolean(capability)
      })
  }

  app.get(
    '/extension',
    (c, next) => {
      // 1. Host Validation: The extension endpoint must ONLY be accessed from localhost.
      // This prevents attackers on the network from hijacking the browser session
      // even if the server is exposed via 0.0.0.0.
      const info = getConnInfo(c)
      const remoteAddress = info.remote.address
      const isLocalhost = remoteAddress === '127.0.0.1' || remoteAddress === '::1'

      if (!isLocalhost) {
        logger?.log(pc.red(`Rejecting /extension WebSocket from remote IP: ${remoteAddress}`))
        return c.text('Forbidden - Extension must be local', 403)
      }

      // 2. Origin Validation: Prevent browser-based attacks (CSRF).
      // Browsers cannot spoof the Origin header, so this ensures the connection
      // is coming from our specific Chrome Extension, not a malicious website.
      const origin = c.req.header('origin')
      if (!origin || !origin.startsWith('chrome-extension://')) {
        logger?.log(
          pc.red(`Rejecting /extension WebSocket: origin must be chrome-extension://, got: ${origin || 'none'}`),
        )
        return c.text('Forbidden', 403)
      }

      const extensionId = origin.replace('chrome-extension://', '')
      if (!EXTENSION_IDS.includes(extensionId)) {
        logger?.log(pc.red(`Rejecting /extension WebSocket from unknown extension: ${extensionId}`))
        return c.text('Forbidden', 403)
      }

      return next()
    },
    upgradeWebSocket((c) => {
      const incomingExtensionInfo = getExtensionInfoFromRequest(c)
      const incomingCapabilities = getExtensionCapabilitiesFromRequest(c)
      const connectionId = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
      const handlers = createExtensionSocketHandlers({
        connectionId,
        initialInfo: incomingExtensionInfo,
        initialCapabilities: incomingCapabilities,
      })
      return {
        onOpen(_event, ws) {
          handlers.onOpen(ws)
        },
        async onMessage(event, ws) {
          await handlers.onMessage(event.data as string | ArrayBuffer | Buffer, ws)
        },
        onClose(event) {
          handlers.onClose(event)
        },
        onError(event) {
          logger?.error('Extension WebSocket error:', event)
        },
      }
    }),
  )

  // Shared handlers for extension connections. Used by the inbound /extension
  // WebSocket route and by outbound dials to remote-control tunnels: the relay
  // dials wss://playwriter.dev/tunnel/{id}/extension and the extension answers with
  // the exact same protocol — only the dial direction inverts.
  type ExtensionSocketHandlers = {
    onOpen(ws: relayState.ExtensionSocket): void
    onMessage(data: string | ArrayBuffer | Buffer, ws: relayState.ExtensionSocket): Promise<void> | void
    onClose(event: { code?: number; reason?: string }): void
  }

  function createExtensionSocketHandlers({
    connectionId,
    initialInfo,
    initialCapabilities = [],
    stableKeyOverride,
  }: {
    connectionId: string
    initialInfo: relayState.ExtensionInfo
    initialCapabilities?: string[]
    /** Remote dials pass a hashed `remote:` key so sessions survive reconnects without storing the secret. */
    stableKeyOverride?: string
  }): ExtensionSocketHandlers {
    return {
        onOpen(ws) {
          const stableKey = stableKeyOverride || relayState.buildStableExtensionKey(initialInfo, connectionId)

          // Check for existing connection with same stableKey and close it
          const existingExt = relayState.findExtensionByStableKey(store.getState(), stableKey)
          if (existingExt && existingExt.id !== connectionId) {
            logger?.log(pc.yellow(`Replacing extension connection for ${stableKey} (${existingExt.id} -> ${connectionId})`))
            if (existingExt.ws) {
              existingExt.ws.close(4001, 'Extension Replaced')
            }
          }

          // State transition: add extension with ws handle included.
          // Existing same-stableKey entry stays until old socket onClose.
          store.setState((s) => {
            return relayState.addExtension(s, {
              id: connectionId,
              info: initialInfo,
              stableKey,
              ws,
              capabilities: initialCapabilities,
            })
          })

          startExtensionPing(connectionId)
          logger?.log(`Extension connected (${connectionId})`)
          trackEvent('extension_connected', {
            browser: initialInfo.browser || 'unknown',
            extension_version: initialInfo.version || 'unknown',
          })
        },

        async onMessage(data, ws) {
          const ext = store.getState().extensions.get(connectionId)
          if (!ext) {
            ws.close(1000, 'Extension not registered')
            return
          }
          // Old extensions sent tab-capture chunks as binary frames. Recording now
          // uses CDP screencast, so binary frames are ignored.
          if (data instanceof ArrayBuffer || Buffer.isBuffer(data)) {
            return
          }

          let message: ExtensionMessage | RemoteHelloMessage

          try {
            message = JSON.parse(data.toString())
          } catch {
            ws.close(1000, 'Invalid JSON')
            return
          }

          // Identity sent by the extension on tunneled connections. On the inbound
          // /extension route identity travels as query params instead, so the
          // extension cannot control it when the relay dials out through traforo.
          if (message.method === 'hello') {
            const helloInfo = message.params || {}
            store.setState((s) =>
              relayState.updateExtensionInfo(s, {
                extensionId: connectionId,
                info: {
                  browser: helloInfo.browser,
                  email: helloInfo.email,
                  id: helloInfo.id,
                  installId: helloInfo.installId,
                  version: helloInfo.version,
                },
              }),
            )
            logger?.log(
              pc.green(
                `Extension hello (${connectionId}): ${helloInfo.browser || 'unknown'} v${helloInfo.version || '?'}${helloInfo.remote ? ' (remote tunnel)' : ''}`,
              ),
            )
            return
          }

          if (message.method === 'ready') {
            store.setState((s) => relayState.markExtensionInventoryReady(s, { extensionId: connectionId }))
            return
          }

          if (message.id !== undefined) {
            const pending = (() => {
              let pendingRequest: relayState.ExtensionPendingRequest | null = null

              store.setState((s) => {
                const extensionEntry = s.extensions.get(connectionId)
                if (!extensionEntry) {
                  return s
                }

                const nextPendingRequest = extensionEntry.pendingRequests.get(message.id)
                if (!nextPendingRequest) {
                  return s
                }

                pendingRequest = nextPendingRequest
                return relayState.removeExtensionPendingRequest(s, {
                  extensionId: connectionId,
                  requestId: message.id,
                })
              })

              return pendingRequest
            })() as relayState.ExtensionPendingRequest | null

            if (!pending) {
              logger?.log('Unexpected response with id:', message.id)
              return
            }

            if (message.error) {
              pending.reject(new Error(message.error))
            } else {
              pending.resolve(message.result)
            }
          } else if (message.method === 'pong') {
            // Keep-alive response, nothing to do
          } else if (message.method === 'log') {
            const { level, args } = message.params
            const logFn = (logger as Record<string, unknown>)?.[level] as ((...args: unknown[]) => void) | undefined
            const logFunc = logFn || logger?.log
            const prefix = pc.yellow(`[Extension] [${level.toUpperCase()}]`)
            logFunc?.(prefix, ...args)
          } else {
            const extensionEvent = message

            if (extensionEvent.method !== 'forwardCDPEvent') {
              return
            }

            const { method, params, sessionId, ownerKey } = extensionEvent.params

            // Drop high-frequency noise events before logging or forwarding.
            // Old extensions may still send these; the relay filters them here.
            if (DROPPED_CDP_EVENTS.has(method)) {
              return
            }

            if (!NOISY_LOG_EVENTS.has(method)) {
              logCdpJson({
                timestamp: new Date().toISOString(),
                direction: 'from-extension',
                message: { method, params, sessionId },
              })
            }

            logCdpMessage({
              direction: 'from-extension',
              method,
              sessionId,
              params,
            })

            const cdpEvent: CDPEventBase = { method, sessionId, params }
            if (method === 'Inspector.workerScriptLoaded' && sessionId) {
              store.setState((s) => {
                const ext = s.extensions.get(connectionId)
                const target = ext?.connectedTargets.get(sessionId)
                if (!ext || !target) return s
                const targets = new Map(ext.connectedTargets)
                targets.set(sessionId, { ...target, workerScriptLoaded: true })
                const extensions = new Map(s.extensions)
                extensions.set(connectionId, { ...ext, connectedTargets: targets })
                return { ...s, extensions }
              })
            }
            trackRuntimeEvent({ extensionId: connectionId, event: cdpEvent })
            emitter.emit('cdp:event', { event: cdpEvent, sessionId })

            if (method === 'Page.downloadWillBegin' || method === 'Page.downloadProgress') {
              // Browser events omit sessionId. Keep the originating tab for the same visibility check as Page events.
              const eventTarget = sessionId && ext.connectedTargets.get(sessionId)
              if (!eventTarget) return
              sendToPlaywright({
                extensionId: connectionId,
                eventTarget,
                source: 'server',
                message: {
                  method: method === 'Page.downloadWillBegin' ? 'Browser.downloadWillBegin' : 'Browser.downloadProgress',
                  params,
                } as CDPEventBase,
              })
            }

            if (method === 'Target.attachedToTarget') {
              const targetParams = params!
              const incomingSessionId = sessionId
              const iframeParentFrameId = targetParams.targetInfo.parentFrameId
              // Read current extension state for iframe parent lookup
              const currentExtState = store.getState().extensions.get(connectionId)
              const iframeOwnerSessionId =
                targetParams.targetInfo.type === 'iframe' && iframeParentFrameId && currentExtState
                  ? getPageTargetForFrameId({ extensionState: currentExtState, frameId: iframeParentFrameId })?.sessionId
                  : undefined

              // Workers inherit their parent's ownership and replay only under that parent, never as roots.
              // Patchright attaches them without Runtime.enable (globalThis objectId trick).
              if (targetParams.targetInfo.type === 'worker' && incomingSessionId) {
                store.setState((s) => relayState.addTarget(s, {
                  extensionId: connectionId,
                  sessionId: targetParams.sessionId,
                  targetId: targetParams.targetInfo.targetId,
                  targetInfo: targetParams.targetInfo,
                  ownerKey: currentExtState?.connectedTargets.get(incomingSessionId)?.ownerKey,
                  parentSessionId: incomingSessionId,
                }))
                sendToPlaywright({
                  message: { sessionId: incomingSessionId, method, params: targetParams } as CDPEventBase,
                  source: 'extension',
                  extensionId: connectionId,
                })
                // A connected client resumes the worker after attaching. Without clients, nobody would.
                const hasClients = Array.from(store.getState().playwrightClients.values()).some((client) => {
                  const parent = currentExtState?.connectedTargets.get(incomingSessionId)
                  return client.extensionId === connectionId && parent !== undefined && canClientSeeTarget({ client, target: parent })
                })
                if (targetParams.waitingForDebugger && !hasClients) {
                  void sendToExtension({
                    extensionId: connectionId,
                    method: 'forwardCDPCommand',
                    params: { sessionId: targetParams.sessionId, method: 'Runtime.runIfWaitingForDebugger', params: {}, source: 'server' },
                  }).catch(() => {})
                }
                return
              }

              // Filter out restricted targets (unsupported types, extension pages, chrome:// URLs, etc.)
              if (isRestrictedTarget(targetParams.targetInfo)) {
                if (targetParams.waitingForDebugger && targetParams.sessionId) {
                  void sendToExtension({
                    extensionId: connectionId,
                    method: 'forwardCDPCommand',
                    params: {
                      sessionId: targetParams.sessionId,
                      method: 'Runtime.runIfWaitingForDebugger',
                      params: {},
                      source: 'server',
                    },
                  }).catch((error) => {
                    const msg = error instanceof Error ? error.message : String(error)
                    logger?.log(pc.yellow('[Server] Failed to resume restricted target:'), msg)
                  })
                }
                logger?.log(
                  pc.gray(
                    `[Server] Ignoring restricted target: ${targetParams.targetInfo.type} (${targetParams.targetInfo.url})`,
                  ),
                )
                return
              }

              if (!targetParams.targetInfo.url) {
                logger?.error(
                  pc.red('[Extension] WARNING: Target.attachedToTarget received with empty URL!'),
                  JSON.stringify({ method, params: targetParams, sessionId }),
                )
              }
              logger?.log(
                pc.yellow('[Extension] Target.attachedToTarget full payload:'),
                JSON.stringify({ method, params: targetParams, sessionId }),
              )

              // Retire the old session before Playwright sees the same page ID again.
              if (targetParams.targetInfo.type === 'page') {
                for (const previous of currentExtState?.connectedTargets.values() ?? []) {
                  if (previous.targetId !== targetParams.targetInfo.targetId || previous.sessionId === targetParams.sessionId) continue
                  detachPage(connectionId, previous)
                  store.setState((s) => relayState.removeTarget(s, { extensionId: connectionId, sessionId: previous.sessionId }))
                }
              }

              // Check if we already sent this target to clients (e.g., from Target.setAutoAttach response)
              const alreadyConnected = currentExtState?.connectedTargets.has(targetParams.sessionId) ?? false

              // Tabs carry their creator's key from the extension. Iframes belong to their parent tab.
              const parentSessionId = iframeOwnerSessionId ?? incomingSessionId
              const targetOwnerKey =
                targetParams.targetInfo.type === 'iframe' && parentSessionId
                  ? currentExtState?.connectedTargets.get(parentSessionId)?.ownerKey
                  : ownerKey

              // State transition: add/update target
              store.setState((s) =>
                relayState.addTarget(s, {
                  extensionId: connectionId,
                  sessionId: targetParams.sessionId,
                  targetId: targetParams.targetInfo.targetId,
                  targetInfo: targetParams.targetInfo,
                  ownerKey: targetOwnerKey,
                }),
              )
              // Before that the extension re-announces old tabs, also ones the user opened
              if (targetParams.targetInfo.type === 'page' && currentExtState?.inventoryReady) {
                rememberLibTab({ ownerKey: targetOwnerKey, targetId: targetParams.targetInfo.targetId })
              }

              const cachedDownloadBehavior = extensionDownloadBehavior.get(connectionId)
              if (cachedDownloadBehavior && targetParams.targetInfo.type === 'page') {
                void applyDownloadBehaviorToTargets({
                  extensionId: connectionId,
                  behavior: cachedDownloadBehavior,
                  targetSessionIds: [targetParams.sessionId],
                })
              }

              // Only forward to Playwright if this is a new target to avoid duplicates
              if (!alreadyConnected) {
                sendToPlaywright({
                  message: {
                    // Iframe targets must be routed to the parent page sessionId so Playwright attaches them under the right page.
                    // - iframeOwnerSessionId: derived parent session via parentFrameId -> page sessionId (frameId tracking).
                    // - incomingSessionId: extension event sessionId for the parent tab.
                    // The frameId mapping is racy: Target.attachedToTarget can arrive before Page.frameAttached/Page.frameNavigated populate frameIds.
                    // When iframeOwnerSessionId is missing we must fall back to incomingSessionId, otherwise Playwright receives the attach on the root
                    // session, detaches it, and the iframe stays paused (waitingForDebugger) which can hang navigations.
                    sessionId: iframeOwnerSessionId ?? incomingSessionId,
                    method: 'Target.attachedToTarget',
                    params: targetParams,
                  } as CDPEventBase,
                  source: 'extension',
                  extensionId: connectionId,
                })
              }
            } else if (method === 'Target.detachedFromTarget') {
              const detachParams = params!
              screencasts.delete(`${connectionId}\0${detachParams.sessionId}`)
              focusedTabs.delete(`${connectionId}\0${detachParams.sessionId}`)
              nativeRecordings.delete(`${connectionId}\0${detachParams.sessionId}`)
              humanInput.forget({ extensionId: connectionId, sessionId: detachParams.sessionId })
              sendToPlaywright({
                message: {
                  sessionId,
                  method: 'Target.detachedFromTarget',
                  params: detachParams,
                } as CDPEventBase,
                source: 'extension',
                extensionId: connectionId,
              })
              store.setState((s) =>
                relayState.removeTarget(s, { extensionId: connectionId, sessionId: detachParams.sessionId }),
              )
            } else if (method === 'Target.targetCrashed') {
              const crashParams = params!
              logger?.log(pc.red('[Server] Target crashed, removing:'), crashParams.targetId)
              const crashedSessions = Array.from(
                store.getState().extensions.get(connectionId)?.connectedTargets.values() ?? [],
              )
                .filter((target) => target.targetId === crashParams.targetId)
                .map((target) => target.sessionId)

              sendToPlaywright({
                message: {
                  method: 'Target.targetCrashed',
                  params: crashParams,
                } as CDPEventBase,
                source: 'extension',
                extensionId: connectionId,
              })
              store.setState((s) =>
                relayState.removeTargetByCrash(s, { extensionId: connectionId, targetId: crashParams.targetId }),
              )
              for (const crashedSessionId of crashedSessions) {
                humanInput.forget({ extensionId: connectionId, sessionId: crashedSessionId })
              }
            } else if (method === 'Target.targetInfoChanged') {
              const infoParams = params!
              const previousTargets = store.getState().extensions.get(connectionId)?.connectedTargets
              const changedSessions: string[] = []
              let urlChanged = false
              const withoutHash = (url: string) => {
                const hash = url.indexOf('#')
                return hash === -1 ? url : url.slice(0, hash)
              }
              for (const target of previousTargets?.values() ?? []) {
                if (target.targetId !== infoParams.targetInfo.targetId) continue
                changedSessions.push(target.sessionId)
                if (withoutHash(target.targetInfo.url) !== withoutHash(infoParams.targetInfo.url)) urlChanged = true
              }
              store.setState((s) =>
                relayState.updateTargetInfo(s, { extensionId: connectionId, targetInfo: infoParams.targetInfo }),
              )
              if (urlChanged) {
                for (const changedSessionId of changedSessions) {
                  humanInput.cancelIdle({ extensionId: connectionId, sessionId: changedSessionId })
                }
              }

              sendToPlaywright({
                message: {
                  method: 'Target.targetInfoChanged',
                  params: infoParams,
                } as CDPEventBase,
                source: 'extension',
                extensionId: connectionId,
              })
            } else if (method === 'Page.frameAttached') {
              const frameParams = params!
              if (sessionId) {
                store.setState((s) =>
                  relayState.addFrameId(s, { extensionId: connectionId, sessionId, frameId: frameParams.frameId }),
                )
              }

              sendToPlaywright({
                message: {
                  sessionId,
                  method,
                  params,
                } as CDPEventBase,
                source: 'extension',
                extensionId: connectionId,
              })
            } else if (method === 'Page.frameDetached') {
              const frameParams = params!
              store.setState((s) =>
                relayState.removeFrameId(s, { extensionId: connectionId, frameId: frameParams.frameId }),
              )

              sendToPlaywright({
                message: {
                  sessionId,
                  method,
                  params,
                } as CDPEventBase,
                source: 'extension',
                extensionId: connectionId,
              })
            } else if (method === 'Page.frameNavigated') {
              const frameParams = params!
              if (sessionId) {
                store.setState((s) =>
                  relayState.addFrameId(s, { extensionId: connectionId, sessionId, frameId: frameParams.frame.id }),
                )
              }
              if (!frameParams.frame.parentId && sessionId) {
                const previousUrl = store.getState().extensions.get(connectionId)?.connectedTargets.get(sessionId)?.targetInfo.url
                if (previousUrl !== frameParams.frame.url) {
                  humanInput.cancelIdle({ extensionId: connectionId, sessionId })
                }
                store.setState((s) =>
                  relayState.updateTargetUrl(s, {
                    extensionId: connectionId,
                    sessionId,
                    url: frameParams.frame.url,
                    title: frameParams.frame.name || undefined,
                  }),
                )
                logger?.log(
                  pc.magenta('[Server] Updated target URL from Page.frameNavigated:'),
                  frameParams.frame.url,
                )
              }

              sendToPlaywright({
                message: {
                  sessionId,
                  method,
                  params,
                } as CDPEventBase,
                source: 'extension',
                extensionId: connectionId,
              })
              if (!frameParams.frame.parentId && sessionId) {
                sendTargetInfoChanged({ extensionId: connectionId, sessionId })
              }
            } else if (method === 'Page.navigatedWithinDocument') {
              const navParams = params!
              // A page's main frame id is its targetId. Iframe hash changes must not overwrite the tab URL.
              const isMainFrame =
                !!sessionId &&
                navParams.frameId === store.getState().extensions.get(connectionId)?.connectedTargets.get(sessionId)?.targetId
              if (sessionId && isMainFrame) {
                const previousUrl = store.getState().extensions.get(connectionId)?.connectedTargets.get(sessionId)?.targetInfo.url
                if (previousUrl !== navParams.url) {
                  humanInput.cancelIdle({ extensionId: connectionId, sessionId })
                }
                store.setState((s) =>
                  relayState.updateTargetUrl(s, { extensionId: connectionId, sessionId, url: navParams.url }),
                )
                logger?.log(
                  pc.magenta('[Server] Updated target URL from Page.navigatedWithinDocument:'),
                  navParams.url,
                )
              }

              sendToPlaywright({
                message: {
                  sessionId,
                  method,
                  params,
                } as CDPEventBase,
                source: 'extension',
                extensionId: connectionId,
              })
              if (sessionId && isMainFrame) {
                sendTargetInfoChanged({ extensionId: connectionId, sessionId })
              }
            } else {
              if (method === 'Inspector.targetCrashed' && sessionId) {
                humanInput.forget({ extensionId: connectionId, sessionId })
              }
              sendToPlaywright({
                message: {
                  sessionId,
                  method,
                  params,
                } as CDPEventBase,
                source: 'extension',
                extensionId: connectionId,
              })
            }
          }
        },

        onClose(event) {
          logger?.log(`Extension disconnected: code=${event.code} reason=${event.reason || 'none'} (${connectionId})`)

          // Reject all pending I/O requests (state cleanup happens in removeExtension below)
          const closingExt = store.getState().extensions.get(connectionId)
          if (closingExt) {
            stopExtensionPing(connectionId)
            for (const pending of closingExt.pendingRequests.values()) {
              pending.reject(new Error('Extension connection closed'))
            }
          }

          const currentRelayState = store.getState()
          const closingExtension = currentRelayState.extensions.get(connectionId)
          const successorCandidates = closingExtension
            ? Array.from(currentRelayState.extensions.values())
                .reverse()
                .filter((ext) => {
                  return ext.id !== connectionId && ext.stableKey === closingExtension.stableKey && Boolean(ext.ws)
                })
            : []
          const successorExtension = closingExtension
            ? successorCandidates[0]
            : undefined

          forgetExtensionRuntimes(connectionId)
          humanInput.forget({ extensionId: connectionId })

          // Chrome-side screencasts end with this connection's debugger sessions
          Array.from(screencasts.entries())
            .filter(([, entry]) => {
              return entry.extensionId === connectionId
            })
            .forEach(([key]) => {
              screencasts.delete(key)
            })
          Array.from(nativeRecordings.entries())
            .filter(([, entry]) => {
              return entry.extensionId === connectionId
            })
            .forEach(([key]) => {
              nativeRecordings.delete(key)
            })

          if (successorExtension && closingExtension) {
            const clients = [...currentRelayState.playwrightClients.values()].filter(client => client.extensionId === connectionId)
            // Detach while the old ownership records are still available to the broadcast filter.
            for (const target of closingExtension.connectedTargets.values()) {
              if (target.targetInfo.type !== 'page') continue
              detachPage(connectionId, target)
            }
            logger?.log(
              pc.yellow(
                `Rebinding clients from ${connectionId} to ${successorExtension.id} (stableKey: ${successorExtension.stableKey})`,
              ),
            )
            store.setState((s) => {
              return relayState.rebindClientsToExtension(s, {
                fromExtensionId: connectionId,
                toExtensionId: successorExtension.id,
              })
            })
            for (const { id } of clients) {
              const client = store.getState().playwrightClients.get(id)
              if (client) replayTargets(client)
            }
          }

          // Close playwright clients bound to this extension when no successor exists.
          if (!successorExtension) {
            const { playwrightClients } = store.getState()
            for (const client of playwrightClients.values()) {
              if (client.extensionId === connectionId) {
                client.ws.close(1000, 'Extension disconnected')
              }
            }
          }

          // State transition: remove extension + its bound clients atomically
          store.setState((s) => relayState.removeExtension(s, { extensionId: connectionId }))
        },
    }
  }

  // ============================================================================
  // Remote control dials — outbound extension connections through traforo.
  //
  // The user's extension exposes its /extension protocol behind a unique tunnel
  // URL (icon menu Share browser…). The relay dials that URL and registers
  // the socket as a normal extension connection. Sessions reference it via
  // Hashed `remote:` stable keys let sessions survive tunnel reconnects (extension
  // service worker restarts, network blips). See remote-control.ts.
  // ============================================================================

  type RemoteDial = {
    urlKey: string
    wsUrl: string
    stableKey: string
    ws: NodeWebSocket | null
    closed: boolean
    retryTimer: ReturnType<typeof setTimeout> | null
    sessionIds: Set<string>
    /** Consecutive dials that closed before any message. Drives the backoff. */
    failedAttempts: number
    /** When the current streak of failed dials started. */
    offlineSince: number | null
  }
  const remoteDials = new Map<string, RemoteDial>()
  const sessionRemoteUrlKeys = new Map<string, string>()

  // A dial with no socket and no retry timer gave up. Every failed dial wakes
  // the tunnel's Durable Object, so offline ids back off and then stop.
  function startRemoteDial(dial: RemoteDial): void {
    if (dial.closed) {
      return
    }
    const connectionId = `remote_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
    const handlers = createExtensionSocketHandlers({
      connectionId,
      initialInfo: { browser: 'Remote browser' },
      stableKeyOverride: dial.stableKey,
    })
    logger?.log(pc.blue('Dialing remote extension'))
    const socket = new NodeWebSocket(dial.wsUrl)
    dial.ws = socket
    const adapter: relayState.ExtensionSocket = {
      send(payload) {
        socket.send(payload)
      },
      close(code, reason) {
        socket.close(code ?? 1000, reason)
      },
      ping() {
        if (socket.readyState === NodeWebSocket.OPEN) {
          socket.ping()
        }
      },
    }
    let opened = false
    // `open` fires even for 4008 (HTTP 101, then close), so only a message proves the tunnel works.
    let receivedMessage = false

    socket.on('open', () => {
      opened = true
      handlers.onOpen(adapter)
    })
    socket.on('message', (raw, isBinary) => {
      if (!receivedMessage) {
        receivedMessage = true
        dial.failedAttempts = 0
        dial.offlineSince = null
      }
      const payload = isBinary ? (raw as Buffer) : raw.toString()
      void handlers.onMessage(payload, adapter)
    })
    socket.on('error', () => {
      logger?.error('Remote extension dial error')
    })
    socket.on('close', (code, reason) => {
      dial.ws = null
      if (opened) {
        handlers.onClose({ code, reason: reason.toString() })
      }
      if (dial.closed) {
        return
      }
      if (!receivedMessage) {
        dial.failedAttempts++
        dial.offlineSince ??= Date.now()
      }
      if (dial.offlineSince !== null && Date.now() - dial.offlineSince >= REMOTE_DIAL_GIVE_UP_MS) {
        logger?.log(pc.yellow(`Remote extension unreachable since ${new Date(dial.offlineSince).toISOString()}, stopped dialing until a session uses it`))
        return
      }
      const retryMs = getRemoteDialRetryMs({ closeCode: code, failedAttempts: dial.failedAttempts })
      logger?.log(pc.yellow(`Remote extension dial closed (code=${code}), retrying in ${retryMs}ms`))
      dial.retryTimer = setTimeout(() => {
        dial.retryTimer = null
        startRemoteDial(dial)
      }, retryMs)
    })
  }

  async function connectRemoteExtension({ url, sessionId }: { url: string; sessionId: string }): Promise<relayState.ExtensionEntry> {
    const { wsUrl } = parseRemoteControlUrl(url)
    // Key by the dialed wsUrl: it is unique per tunnel id in every accepted input
    // form, so two shared browsers on one host never collapse into one dial.
    const urlKey = wsUrl
    const stableKey = `remote:${crypto.createHash('sha256').update(urlKey).digest('hex')}`

    let dial = remoteDials.get(urlKey)
    if (dial) {
      wakeRemoteDial(dial)
    } else {
      dial = {
        urlKey,
        wsUrl,
        stableKey,
        ws: null,
        closed: false,
        retryTimer: null,
        sessionIds: new Set(),
        failedAttempts: 0,
        offlineSince: null,
      }
      remoteDials.set(urlKey, dial)
      startRemoteDial(dial)
    }
    // Own the dial while waiting, so an overlapping failed request cannot close it.
    dial.sessionIds.add(sessionId)
    sessionRemoteUrlKeys.set(sessionId, urlKey)

    // Wait for the tunnel roundtrip: dial → traforo → extension hello + Target.attachedToTarget.
    const deadline = Date.now() + 15000
    while (Date.now() < deadline) {
      const entry = relayState.findExtensionByStableKey(store.getState(), stableKey)
      if (entry?.ws && entry.connectedTargets.size > 0) {
        return entry
      }
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    // A failed `session new` must not leave the dial redialing forever.
    releaseRemoteDialForSession(sessionId)
    const entry = relayState.findExtensionByStableKey(store.getState(), stableKey)
    if (entry?.ws) {
      // Connected but no tab announced yet — surface a clear error.
      throw new Error(
        'Connected to the remote browser but no tab was announced. The user may have revoked remote control. Ask them to click the Remote control button again and share a fresh id.',
      )
    }
    throw new Error(
      'Could not reach the remote browser. Check that the Remote control button is still active and that the id is correct. Sharing dies when the user clicks Stop sharing or closes the browser.',
    )
  }

  function releaseRemoteDialForSession(sessionId: string): void {
    const urlKey = sessionRemoteUrlKeys.get(sessionId)
    if (!urlKey) {
      return
    }
    sessionRemoteUrlKeys.delete(sessionId)
    const dial = remoteDials.get(urlKey)
    if (!dial) {
      return
    }
    dial.sessionIds.delete(sessionId)
    if (dial.sessionIds.size > 0) {
      return
    }
    logger?.log(pc.yellow('Closing remote extension dial because no sessions remain'))
    closeRemoteDial(dial, 'No sessions left')
  }

  /** Using a session dials now, with a fresh backoff, even if the dial gave up. */
  function wakeRemoteDialForSession(sessionId: string): void {
    const urlKey = sessionRemoteUrlKeys.get(sessionId)
    const dial = urlKey ? remoteDials.get(urlKey) : undefined
    if (dial) {
      wakeRemoteDial(dial)
    }
  }

  function wakeRemoteDial(dial: RemoteDial): void {
    if (dial.closed || dial.ws) {
      return
    }
    if (dial.retryTimer) {
      clearTimeout(dial.retryTimer)
      dial.retryTimer = null
    }
    dial.failedAttempts = 0
    dial.offlineSince = null
    startRemoteDial(dial)
  }

  function closeRemoteDial(dial: RemoteDial, reason: string): void {
    dial.closed = true
    if (dial.retryTimer) {
      clearTimeout(dial.retryTimer)
      dial.retryTimer = null
    }
    dial.ws?.close(1000, reason)
    if (remoteDials.get(dial.urlKey) === dial) {
      remoteDials.delete(dial.urlKey)
    }
  }

  function closeAllRemoteDials(): void {
    for (const dial of [...remoteDials.values()]) {
      closeRemoteDial(dial, 'Relay shutting down')
    }
    sessionRemoteUrlKeys.clear()
  }

  // ============================================================================
  // CLI Execute Endpoints - For stateful code execution via CLI
  // ============================================================================

  // Sessions live in memory and end with the relay. Only the id counter is saved, so ids are never
  // reused: an agent holding a stale `-s N` gets "not found" instead of running in another agent's session.
  let nextSessionNumber = readSessionCounter(sessionCounterFile)

  function allocateSessionId(): string {
    const sessionId = String(nextSessionNumber++)
    writeSessionCounter({ filePath: sessionCounterFile, next: nextSessionNumber, logger })
    return sessionId
  }

  function sessionNotFoundMessage(sessionId: string): string {
    if (Number(sessionId) < nextSessionNumber) {
      return `Session ${sessionId} ended or was lost when the relay restarted. Run 'playwriter session new' to get a new one.`
    }
    return `Session ${sessionId} not found. Run 'playwriter session new' first.`
  }

  /** Tab ownership key the extension stores as groupKey. Includes the relay start, so it never matches tabs of an older relay. */
  const ownershipKey = (sessionId: string) => `${relayInstanceId}:${sessionId}`


  // Lazy-load ExecutorManager to avoid circular imports and only when needed
  let executorManager: ExecutorManager | null = null

  const getExecutorManager = async () => {
    if (!executorManager) {
      const { ExecutorManager } = await import('./executor.js')
      // Pass config instead of URL so executor can generate unique client IDs for each connection
      executorManager = new ExecutorManager({
        cdpConfig: { host: '127.0.0.1', port, token },
        logger: logger || { log: console.error, error: console.error },
        onHandoff: ({ targetId }) => keepTab(targetId),
      })
    }
    return executorManager
  }

  // ============================================================================
  // Security middleware for privileged HTTP routes (/cli/*, /recorder/*, /mcp-log)
  //
  // CORS alone does NOT prevent cross-origin POST attacks. Browsers skip the
  // preflight for "simple" requests (POST + Content-Type: text/plain), so a
  // malicious website can fire-and-forget a POST to localhost:19988/cli/execute
  // and the code executes before CORS even enters the picture.
  //
  // Three layers of defense:
  // 1. Sec-Fetch-Site: browsers set this forbidden header on every request.
  //    If present and not "same-origin"/"none", it's a cross-origin browser
  //    request → reject. Node.js clients don't send it → unaffected.
  // 2. Content-Type must be application/json on POST. This forces a CORS
  //    preflight as a fallback, which our CORS policy already blocks.
  // 3. When token mode is enabled (remote access), require the token on EVERY
  //    request, including loopback. Tunnel agents (traforo, ngrok, cloudflared)
  //    forward public traffic from 127.0.0.1, so a loopback bypass would be
  //    a full auth bypass. In-process callers attach the token themselves
  //    via PLAYWRITER_TOKEN env (set by the `serve` command at startup).
  // ============================================================================
  const privilegedRouteMiddleware = async (
    c: Parameters<Parameters<typeof app.use>[1]>[0],
    next: () => Promise<void>,
  ) => {
    // Block cross-origin browser requests via Sec-Fetch-Site header.
    // Browsers always set this forbidden header; it cannot be spoofed.
    // Non-browser clients (Node.js, curl, MCP) don't send it.
    // Exception: /recorder/start and /recorder/stop from our extension. The toolbar
    // service worker fetch is chrome-extension:// → 127.0.0.1, so Sec-Fetch-Site is
    // cross-site. Browsers always send Origin on POST, so websites cannot pass this.
    const secFetchSite = c.req.header('sec-fetch-site')
    const isRecorderToggle = c.req.path === '/recorder/start' || c.req.path === '/recorder/stop'
    const isCrossOrigin = Boolean(secFetchSite) && secFetchSite !== 'same-origin' && secFetchSite !== 'none'
    if (isCrossOrigin && !(isRecorderToggle && isOurExtensionOrigin(c.req.header('origin')))) {
      logger?.log(pc.red(`Rejecting ${c.req.path}: cross-origin browser request (Sec-Fetch-Site: ${secFetchSite})`))
      return c.text('Forbidden - Cross-origin requests not allowed', 403)
    }

    // Require application/json on POST to force CORS preflight as backup defense.
    // Compare the exact media type: `text/plain;x=application/json` is still a
    // "simple request" that skips preflight.
    if (c.req.method === 'POST') {
      const contentType = c.req.header('content-type') || ''
      if (contentType.split(';')[0].trim().toLowerCase() !== 'application/json') {
        logger?.log(pc.red(`Rejecting ${c.req.path}: Content-Type must be application/json, got: ${contentType}`))
        return c.text('Content-Type must be application/json', 415)
      }
    }

    // When token mode is enabled (remote/serve mode), require authentication
    // on EVERY request, including loopback. Earlier versions bypassed the
    // check for 127.0.0.1/::1 to spare in-process callers, but that's unsafe:
    // when the relay is fronted by a tunnel agent (traforo, ngrok, cloudflared,
    // etc.) running as a local process, every public request reaches the relay
    // from 127.0.0.1 and would skip auth. In-process callers must instead
    // attach the token themselves — they read PLAYWRITER_TOKEN from env, which
    // the `serve` command sets at startup.
    if (token && !hasValidToken(c)) {
      logger?.log(pc.red(`Rejecting ${c.req.path}: invalid or missing token`))
      return c.text('Unauthorized', 401)
    }

    return next()
  }

  app.use('/cli/*', privilegedRouteMiddleware)
  app.use('/recorder/*', privilegedRouteMiddleware)
  app.use('/mcp-log', privilegedRouteMiddleware)

  // Track only sessions that were actually created. Hono caches the parsed
  // body, so the route handler below can read c.req.json() again.
  app.use('/cli/session/new', async (c, next) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      client?: string
      headless?: boolean
      cloud?: object
      cdpEndpoint?: string
      remoteControlUrl?: string
    }
    await next()
    if (!c.res.ok) {
      return
    }
    const kind: SessionKind = (() => {
      if (body.headless) return 'headless'
      if (body.cloud) return 'cloud'
      if (body.cdpEndpoint) return 'cdp'
      if (body.remoteControlUrl) return 'remote'
      return 'extension'
    })()
    // The SDK's createRelaySession() and the MCP send client; every CLI path omits it.
    const client = body.client === 'sdk' || body.client === 'mcp' ? body.client : 'cli'
    trackEvent('session_created', { client, kind })
  })

  app.post('/mcp-log', async (c) => {
    try {
      const body = await c.req.json()
      const level = typeof body?.level === 'string' ? body.level : 'log'
      const args = Array.isArray(body?.args) ? body.args : []
      const logFn = level === 'error' ? logger?.error : logger?.log
      const prefix = pc.red(`[MCP] [${level.toUpperCase()}]`)
      logFn?.(prefix, ...args)
      return c.json({ ok: true })
    } catch {
      return c.json({ ok: false }, 400)
    }
  })

  const DEFAULT_EXEC_TIMEOUT = Number(process.env.PLAYWRITER_EXEC_TIMEOUT) || 10000
  const DEFAULT_DRAIN_TIMEOUT_MS = 30_000
  const MAX_DRAIN_TIMEOUT_MS = 120_000

  // A newer CLI drains the relay before replacing it, so upgrades do not kill other agents' running scripts.
  let activeExecutes = 0
  let draining: Promise<void> | null = null
  let onExecutesIdle: (() => void) | null = null

  function finishExecute(): void {
    activeExecutes--
    if (activeExecutes === 0) {
      onExecutesIdle?.()
    }
  }

  async function drain(timeoutMs: number): Promise<void> {
    if (activeExecutes > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, timeoutMs)
        onExecutesIdle = () => {
          clearTimeout(timer)
          resolve()
        }
      })
    }
    if (activeExecutes > 0) {
      logger?.log(pc.yellow(`[Drain] ${activeExecutes} execute(s) still running after ${timeoutMs}ms, stopping anyway`))
    }
    logger?.log('[Drain] Relay drained, stopping')
    if (onDrained) {
      onDrained()
    } else {
      relayServer.close()
    }
  }

  app.post('/cli/drain', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { instanceId?: string; timeoutMs?: number }
    if (body.instanceId && body.instanceId !== relayInstanceId) {
      return c.json({ error: 'Relay instance changed' }, 409)
    }
    if (!draining) {
      const timeoutMs = Math.min(Math.max(Number(body.timeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS) || 0, 0), MAX_DRAIN_TIMEOUT_MS)
      logger?.log(pc.yellow(`[Drain] Refusing new executes, waiting up to ${timeoutMs}ms for ${activeExecutes} running`))
      draining = drain(timeoutMs)
    }
    // 202: the relay stops after the drain. Clients wait for the port to be released.
    // Connection: close so the client does not reuse this socket to probe a relay that is exiting.
    c.header('Connection', 'close')
    return c.json({ activeExecutes }, 202)
  })

  app.post('/cli/execute', async (c) => {
    if (draining) {
      return c.json(
        {
          text: "The Playwriter relay is restarting to upgrade, and its sessions end. In a few seconds run 'playwriter session new' and try again. Tabs stay open.",
          images: [],
          screenshots: [],
          isError: true,
        },
        503,
      )
    }
    // Counted until the response is written, so a drain never exits before the caller has its result.
    activeExecutes++
    const outgoing = (c.env as Partial<HttpBindings> | undefined)?.outgoing
    outgoing?.once('close', finishExecute)
    try {
      const body: { sessionId: string | number; code: string; timeout?: number } = await c.req.json()
      const sessionId = normalizeSessionId(body.sessionId)
      const { code, timeout = DEFAULT_EXEC_TIMEOUT } = body

      if (!sessionId || !code) {
        return c.json({ error: 'sessionId and code are required' }, 400)
      }

      const manager = await getExecutorManager()
      const existingExecutor = manager.getSession(sessionId)
      if (!existingExecutor) {
        return c.json({ text: sessionNotFoundMessage(sessionId), images: [], screenshots: [], isError: true }, 404)
      }
      recordExecute()
      wakeRemoteDialForSession(sessionId)
      // Touch cloud session activity tracking if this session is cloud-backed
      const cloudTracking = cloudSessionTracking.get(sessionId)
      if (cloudTracking) {
        cloudTracking.lastActivityAt = Date.now()
        cloudTracking.activeExecutions++
      }

      let result: Awaited<ReturnType<typeof existingExecutor.execute>>
      startSessionExecute(sessionId)
      try {
        // Aborted when the CLI caller disconnects (Ctrl-C, agent bash timeout), so the session lock is released.
        result = await existingExecutor.execute(code, { timeout, signal: c.req.raw.signal })
      } finally {
        endSessionExecute(sessionId)
        if (cloudTracking) {
          cloudTracking.activeExecutions--
          cloudTracking.lastActivityAt = Date.now()
        }
      }

      // Use the cloudTracking snapshot captured before execute (not a fresh
      // map lookup) so long-running executes that outlive idle cleanup still
      // report isCloud correctly.
      return c.json({ ...result, isCloud: Boolean(cloudTracking) })
    } catch (error: any) {
      logger?.error('Execute endpoint error:', error)
      return c.json({ text: `Server error: ${error.message}`, images: [], screenshots: [], isError: true }, 500)
    } finally {
      if (!outgoing) {
        finishExecute()
      }
    }
  })

  app.post('/cli/reset', async (c) => {
    try {
      const body: { sessionId: string | number } = await c.req.json()
      const sessionId = normalizeSessionId(body.sessionId)

      if (!sessionId) {
        return c.json({ error: 'sessionId is required' }, 400)
      }

      const manager = await getExecutorManager()
      const existingExecutor = manager.getSession(sessionId)
      if (!existingExecutor) {
        return c.json({ error: sessionNotFoundMessage(sessionId) }, 404)
      }
      wakeRemoteDialForSession(sessionId)
      const { context } = await existingExecutor.reset()

      return c.json({
        success: true,
        pagesCount: context.pages().length,
      })
    } catch (error: any) {
      logger?.error('Reset endpoint error:', error)
      return c.json({ error: error.message }, 500)
    }
  })

  app.get('/cli/sessions', async (c) => {
    const manager = await getExecutorManager()
    return c.json({ sessions: manager.listSessions() })
  })

  app.get('/cli/session/suggest', (c) => {
    return c.json({ next: nextSessionNumber })
  })

  // Streams one JSON line per queue change: { ahead: 0 } means it is the caller's turn, until it disconnects
  app.post('/cli/session/exclusive', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { extensionId?: string; name?: string; owner?: string }
    const name = typeof body.name === 'string' ? body.name.trim() : ''
    if (!name || name.length > MAX_SESSION_NAME_LENGTH) {
      return c.json({ error: `name must be a non-empty string of at most ${MAX_SESSION_NAME_LENGTH} characters` }, 400)
    }
    const conn = getExtensionConnection(body.extensionId || null, { allowFallback: !body.extensionId })
    if (!conn) {
      return c.json({ error: `Extension not connected: ${body.extensionId || 'specify extensionId'}` }, 404)
    }
    const key = namedSessionKey({ extensionId: conn.stableKey, name })
    const owner = typeof body.owner === 'string' ? body.owner : 'unknown process'
    c.header('Content-Type', 'application/x-ndjson')
    return stream(c, async (output) => {
      const queue = exclusiveQueues.get(key) ?? []
      exclusiveQueues.set(key, queue)
      const turn: ExclusiveTurn = {
        owner,
        startedAt: Date.now(),
        sendStatus() {
          const [holder] = queue
          const status: ExclusiveStatus = {
            ahead: queue.indexOf(turn),
            holder: holder.owner,
            heldMs: Date.now() - holder.startedAt,
          }
          void output.write(`${JSON.stringify(status)}\n`)
        },
        end() {},
      }
      const ended = new Promise<void>((resolve) => {
        turn.end = resolve
      })
      output.onAbort(turn.end)
      queue.push(turn)
      if (queue[0] !== turn) {
        logger?.log(pc.yellow(`[exclusive ${name}] ${owner} waits, ${queue[0].owner} has the turn (${queue.length - 1} ahead)`))
      }
      turn.sendStatus()
      const interval = setInterval(turn.sendStatus, EXCLUSIVE_STATUS_INTERVAL_MS)
      await ended
      clearInterval(interval)

      const index = queue.indexOf(turn)
      queue.splice(index, 1)
      if (queue.length === 0) {
        exclusiveQueues.delete(key)
        const sessionId = namedSessions.get(key)
        if (sessionId) startIdleTimer(sessionId)
        return
      }
      if (index === 0) {
        queue[0].startedAt = Date.now()
        logger?.log(pc.green(`[exclusive ${name}] ${owner} finished, ${queue[0].owner} has the turn`))
      }
      for (const waiting of queue.slice(index)) {
        waiting.sendStatus()
      }
    })
  })

  app.post('/cli/session/new', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      /** 'sdk' from createRelaySession(): scripts share tabs between processes, so their tabs stay visible */
      client?: string
      extensionId?: string | null
      cwd?: string
      /** Direct CDP WebSocket URL — bypasses extension, connects straight to Chrome */
      cdpEndpoint?: string
      /** Remote-control tunnel id (or leftover URL) shared by another user's extension */
      remoteControlUrl?: string
      /** Launch a headless Chrome via chromium.launch() — no extension or relay CDP routing */
      headless?: boolean
      /** Browser name from discovery (e.g. "Chrome", "Brave") */
      browser?: string
      /** Profile info from discovery */
      profiles?: Array<{ name: string; email: string }>
      /** Tab group title for extension or remote-control sessions */
      tabGroup?: string
      /** Explicit tab group color for extension or remote-control sessions */
      tabGroupColor?: string
      /** Connect with Patchright and humanize input on every page (extension or remote-control sessions) */
      patchright?: boolean
      /** Reuse the live session with this name in the same browser instead of creating one (extension sessions) */
      name?: string
      /** Delete the session and close its tabs after this long with no connected client (extension sessions) */
      idleTimeoutMs?: number
      /** Cloud API credentials for local-to-cloud execution helpers */
      cloudAuth?: CloudAuth
      /** Cloud session tracking metadata (set by CLI when connecting to a cloud browser) */
      cloud?: {
        cloudSessionId: string
        cloudBaseUrl: string
        cloudToken: string
        /** BU VM hard timeout (ISO string or epoch ms) */
        timeoutAt?: string | number
        /** Block images/video/fonts to save proxy bandwidth */
        blockProxyResources?: boolean
      }
    }
    const patchright = body.patchright === true
    const sessionName = typeof body.name === 'string' ? body.name.trim() : undefined
    if (body.name !== undefined && (!sessionName || sessionName.length > MAX_SESSION_NAME_LENGTH)) {
      return c.json({ error: `name must be a non-empty string of at most ${MAX_SESSION_NAME_LENGTH} characters` }, 400)
    }
    const idleTimeoutMs = body.idleTimeoutMs
    if (
      idleTimeoutMs !== undefined &&
      (!Number.isInteger(idleTimeoutMs) || idleTimeoutMs < MIN_SESSION_IDLE_TIMEOUT_MS || idleTimeoutMs > MAX_TIMER_MS)
    ) {
      return c.json({ error: `idleTimeoutMs must be an integer from ${MIN_SESSION_IDLE_TIMEOUT_MS} to ${MAX_TIMER_MS}` }, 400)
    }
    if ((sessionName || idleTimeoutMs !== undefined) && (body.headless || body.cloud || body.cdpEndpoint || body.remoteControlUrl)) {
      return c.json({ error: 'name and idleTimeoutMs only work for extension sessions' }, 400)
    }
    const sessionId = allocateSessionId()
    if (body.client === 'sdk') {
      sdkSessionIds.add(sessionId)
    }
    // Named and idle sessions keep their tabs private: the idle timer only sees the session's own clients
    if (body.client === 'sdk' && !sessionName && idleTimeoutMs === undefined) {
      sharedTabSessionIds.add(sessionId)
    }
    // Resolve cwd with cross-OS awareness: if CLI runs on Windows and relay on
    // Linux (WSL), translate the Windows path to /mnt/<drive>/... so the sandbox
    // can actually reach it. See issue #107.
    const { resolveSessionCwd } = await import('./executor.js')
    const { cwd, warning: cwdWarning } = resolveSessionCwd(body.cwd)
    if (cwdWarning) {
      logger?.log(`[session ${sessionId}] ${cwdWarning}`)
    }

    // Headless mode: launch Chrome via chromium.launch(), no extension needed.
    // Force connection immediately so missing Chrome errors surface at creation time,
    // not on first execute call.
    if (body.headless) {
      const manager = await getExecutorManager()
      const executor = manager.getExecutor({
        sessionId,
        cwd: cwd || undefined,
        cdpConfig: { headless: true },
        sessionMetadata: {
          extensionId: null,
          browser: 'Chrome (Headless)',
          profile: null,
        },
        enableCloudScope: true,
        cloudAuth: body.cloudAuth,
      })
      try {
        await executor.reset()
      } catch (error) {
        await manager.deleteExecutor(sessionId)
        return c.json({ error: error instanceof Error ? error.message : String(error) }, 500)
      }
      const metadata = executor.getSessionMetadata()
      return c.json({
        id: sessionId,
        mode: 'headless' as const,
        extensionId: metadata.extensionId,
        browser: metadata.browser,
        profile: metadata.profile,
        warning: cwdWarning,
      })
    }

    // Direct CDP mode: skip extension lookup, pass direct WebSocket URL to executor
    if (body.cdpEndpoint) {
      if (!body.cdpEndpoint.startsWith('ws://') && !body.cdpEndpoint.startsWith('wss://')) {
        return c.json({ error: `Invalid cdpEndpoint: must start with ws:// or wss:// (got: ${body.cdpEndpoint})` }, 400)
      }
      // Use first profile from discovery for session metadata (if available)
      const firstProfile = body.profiles?.[0]
      const cloudTimeoutAt = body.cloud?.timeoutAt
        ? (typeof body.cloud.timeoutAt === 'string' ? new Date(body.cloud.timeoutAt).getTime() : body.cloud.timeoutAt)
        : undefined
      const manager = await getExecutorManager()
      const executor = manager.getExecutor({
        sessionId,
        cwd: cwd || undefined,
        cdpConfig: { directCdpUrl: appendSessionToWsUrl(body.cdpEndpoint, sessionId) },
        sessionMetadata: {
          extensionId: null,
          browser: body.browser || null,
          profile: firstProfile ? { email: firstProfile.email, id: firstProfile.name } : null,
        },
        cloudSession: body.cloud ? { timeoutAt: cloudTimeoutAt, blockProxyResources: body.cloud.blockProxyResources } : undefined,
        enableCloudScope: !body.cloud,
        cloudAuth: body.cloudAuth,
      })
      const metadata = executor.getSessionMetadata()

      // Register cloud session tracking if cloud metadata was provided
      if (body.cloud) {
        cloudSessionTracking.set(sessionId, {
          cloudSessionId: body.cloud.cloudSessionId,
          cloudBaseUrl: body.cloud.cloudBaseUrl,
          cloudToken: body.cloud.cloudToken,
          lastActivityAt: Date.now(),
          activeExecutions: 0,
          timeoutAt: cloudTimeoutAt,
        })
        persistCloudSessions()
      }

      return c.json({
        id: sessionId,
        mode: 'direct' as const,
        extensionId: metadata.extensionId,
        browser: metadata.browser,
        profile: metadata.profile,
        warning: cwdWarning,
      })
    }

    // Remote control mode: dial the tunnel for an id shared by another user's extension
    // and bind the session to that remote extension connection.
    if (body.remoteControlUrl) {
      const tabGroup = body.tabGroup !== undefined ? normalizeTabGroupTitle(body.tabGroup) : REMOTE_TAB_GROUP_TITLE
      if (!tabGroup) {
        return c.json({ error: 'tabGroup must be a non-empty string' }, 400)
      }
      const tabGroupColor = body.tabGroupColor !== undefined ? normalizeTabGroupColor(body.tabGroupColor) : null
      if (body.tabGroupColor !== undefined && !tabGroupColor) {
        return c.json({ error: 'tabGroupColor must be one of: grey, blue, red, yellow, green, pink, purple, cyan, orange' }, 400)
      }
      let remoteEntry: relayState.ExtensionEntry
      try {
        remoteEntry = await connectRemoteExtension({ url: body.remoteControlUrl, sessionId })
      } catch (error) {
        return c.json({ error: error instanceof Error ? error.message : String(error) }, 502)
      }

      const manager = await getExecutorManager()
      const executor = manager.getExecutor({
        sessionId,
        cwd: cwd || undefined,
        tabGroup,
        tabGroupColor: tabGroupColor || undefined,
        patchright,
        sessionMetadata: {
          extensionId: remoteEntry.stableKey,
          browser: remoteEntry.info.browser || 'Remote browser',
          profile: remoteEntry.info.email ? { email: remoteEntry.info.email, id: remoteEntry.info.id || '' } : null,
        },
      })
      const metadata = executor.getSessionMetadata()
      const tabGroupWarning: string | undefined = await (async () => {
        try {
          const result = (await sendToExtension({
            extensionId: remoteEntry.stableKey,
            method: 'updateTabGroup',
            params: {
              from: DEFAULT_TAB_GROUP_TITLE,
              to: tabGroup,
              key: ownershipKey(sessionId),
              color: tabGroupColor || undefined,
            },
            timeout: 10000,
          })) as UpdateTabGroupResult | undefined
          if (result?.success !== true) {
            return 'The remote Playwriter extension is too old to update the remote tab group.'
          }
          return undefined
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          return `The remote extension could not update the remote tab group: ${message}`
        }
      })()
      const warning = [cwdWarning, tabGroupWarning].filter(Boolean).join(' ') || undefined
      return c.json({
        id: sessionId,
        mode: 'remote' as const,
        extensionId: metadata.extensionId,
        browser: metadata.browser,
        profile: metadata.profile,
        warning,
        tabGroup,
        tabGroupColor,
        patchright,
      })
    }

    // Extension mode (existing behavior)
    const extensionId = body.extensionId || null
    const allowDefault = !extensionId && relayState.getLocalExtensions(store.getState()).length === 1
    const conn = getExtensionConnection(extensionId, { allowFallback: allowDefault })
    if (!conn) {
      const error = extensionId
        ? `Extension not connected: ${extensionId}`
        : 'Multiple extensions connected. Specify extensionId.'
      return c.json(
        extensionId ? { code: 'extension_connection_lost', error } : { error },
        404,
      )
    }
    const tabGroup = body.tabGroup !== undefined ? normalizeTabGroupTitle(body.tabGroup) : null
    if (body.tabGroup !== undefined && !tabGroup) {
      return c.json({ error: 'tabGroup must be a non-empty string' }, 400)
    }
    const tabGroupColor = body.tabGroupColor !== undefined ? normalizeTabGroupColor(body.tabGroupColor) : null
    if (body.tabGroupColor !== undefined && !tabGroupColor) {
      return c.json({ error: 'tabGroupColor must be one of: grey, blue, red, yellow, green, pink, purple, cyan, orange' }, 400)
    }
    const manager = await getExecutorManager()
    // No await from here to the response, so two processes asking for the same name get one session
    const nameKey = sessionName ? namedSessionKey({ extensionId: conn.stableKey, name: sessionName }) : undefined
    const reusedId = nameKey ? namedSessions.get(nameKey) : undefined
    const reused = reusedId ? manager.getSession(reusedId) : null
    const id = reused && reusedId ? reusedId : sessionId
    const executor =
      reused ??
      manager.getExecutor({
        sessionId,
        cwd: cwd || undefined,
        tabGroup: tabGroup || undefined,
        tabGroupColor: tabGroupColor || undefined,
        sessionMetadata: {
          extensionId: conn.stableKey,
          browser: conn.info.browser || null,
          profile: conn.info ? { email: conn.info.email || '', id: conn.info.id || '' } : null,
        },
        enableCloudScope: true,
        cloudAuth: body.cloudAuth,
        patchright,
      })
    if (nameKey) {
      namedSessions.set(nameKey, id)
    }
    if (idleTimeoutMs !== undefined) {
      idleSessions.set(id, { libTabs: new Set(), ...idleSessions.get(id), idleTimeoutMs })
    }
    // The caller connects right after this response
    startIdleTimer(id, SESSION_CONNECT_TIMEOUT_MS)
    const metadata = executor.getSessionMetadata()
    return c.json({
      id,
      mode: 'extension' as const,
      // Sent back on delete: a stale close never deletes another session, and still closes its tabs after a relay restart
      ownershipKey: ownershipKey(id),
      extensionId: metadata.extensionId,
      browser: metadata.browser,
      profile: metadata.profile,
      warning: cwdWarning,
      // Echoed so the CLI can detect relays that don't support tab groups
      tabGroup: executor.getTabGroup(),
      tabGroupColor: executor.getTabGroupColor(),
      patchright: executor.getSessionInfo({ id }).patchright,
      // Echoed so the SDK can detect relays without named or idle sessions
      name: sessionName,
      idleTimeoutMs: idleSessions.get(id)?.idleTimeoutMs,
      reused: Boolean(reused),
    })
  })

  // Update a session's driver and/or tab group. patchright switches the executor
  // between Playwright and Patchright mid-session.
  // Tab group renames move the session's existing tabs to the new name; color
  // changes recolor the group (including the default 'playwriter' group).
  app.post('/cli/session/update', async (c) => {
    try {
      const body: { sessionId: string | number; tabGroup?: string; tabGroupColor?: string; patchright?: boolean } =
        await c.req.json()
      const sessionId = normalizeSessionId(body.sessionId)
      if (!sessionId) {
        return c.json({ error: 'sessionId is required' }, 400)
      }
      const tabGroup = body.tabGroup !== undefined ? normalizeTabGroupTitle(body.tabGroup) : null
      if (body.tabGroup !== undefined && !tabGroup) {
        return c.json({ error: 'tabGroup must be a non-empty string' }, 400)
      }
      const tabGroupColor = body.tabGroupColor !== undefined ? normalizeTabGroupColor(body.tabGroupColor) : null
      if (body.tabGroupColor !== undefined && !tabGroupColor) {
        return c.json({ error: 'tabGroupColor must be one of: grey, blue, red, yellow, green, pink, purple, cyan, orange' }, 400)
      }
      if (body.patchright !== undefined && typeof body.patchright !== 'boolean') {
        return c.json({ error: 'patchright must be a boolean' }, 400)
      }
      const patchright = body.patchright
      if (!tabGroup && !tabGroupColor && patchright === undefined) {
        return c.json({ error: 'Pass patchright, tabGroup and/or tabGroupColor' }, 400)
      }

      const manager = await getExecutorManager()
      const executor = manager.getSession(sessionId)
      if (!executor) {
        return c.json({ error: sessionNotFoundMessage(sessionId) }, 404)
      }
      const extensionId = executor.getSessionMetadata().extensionId
      if (!extensionId) {
        return c.json({ error: 'Patchright and tab groups only apply to extension and remote control sessions.' }, 400)
      }

      // The new connection carries ?patchright=1, so the relay humanizes its input from then on
      const patchrightResult =
        patchright === undefined ? {} : { patchright, ...(await executor.setPatchright(patchright)) }
      if (!tabGroup && !tabGroupColor) {
        return c.json({ success: true, ...patchrightResult })
      }

      const previousTabGroup = executor.getTabGroup() || DEFAULT_TAB_GROUP_TITLE
      const nextTabGroup = tabGroup || previousTabGroup
      executor.setTabGroupConfig({
        tabGroup: tabGroup || undefined,
        tabGroupColor: tabGroupColor || undefined,
      })
      // Update live /cdp clients of this session so tabs created without a
      // reconnect already use the new group name/color.
      store.setState((s) =>
        relayState.updateClientsTabGroup(s, {
          sessionId,
          tabGroup: tabGroup || undefined,
          tabGroupColor: tabGroupColor || undefined,
        }),
      )

      if (previousTabGroup === nextTabGroup && !tabGroupColor) {
        return c.json({ success: true, ...patchrightResult, tabGroup: nextTabGroup, movedTabs: 0 })
      }

      // Ask the extension to move/recolor the session's existing tabs. The
      // session id is the ownership key: a default-group rename must only move
      // tabs this session created, never manually toggled tabs or other
      // sessions' tabs. Old extensions don't know the method and reply `{id}`
      // with no result — treat anything but an explicit success as "too old"
      // and warn (future tabs still get the new name/color once the extension
      // updates).
      let movedTabs = 0
      let warning: string | undefined
      try {
        const result = (await sendToExtension({
          extensionId,
          method: 'updateTabGroup',
          params: {
            from: previousTabGroup,
            to: nextTabGroup,
            key: ownershipKey(sessionId),
            color: tabGroupColor || undefined,
          },
          timeout: 10000,
        })) as UpdateTabGroupResult | undefined
        if (result?.success === true) {
          movedTabs = result.movedTabs || 0
        } else {
          warning = `Your Playwriter extension is too old to update existing tabs. New tabs will still use the new group settings.`
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        warning = `Extension could not update the tab group (update the Playwriter extension?): ${message}. New tabs will still use the new group settings.`
        logger?.log(pc.yellow(`[session ${sessionId}] ${warning}`))
      }

      return c.json({
        success: true,
        ...patchrightResult,
        tabGroup: nextTabGroup,
        tabGroupColor: tabGroupColor || undefined,
        movedTabs,
        warning,
      })
    } catch (error: any) {
      logger?.error('Update session endpoint error:', error)
      return c.json({ error: error.message }, 500)
    }
  })

  app.get('/cli/session/:id', async (c) => {
    const sessionId = c.req.param('id')
    const manager = await getExecutorManager()
    const executor = manager.getSession(sessionId)
    if (!executor) {
      return c.json({ error: 'not found' }, 404)
    }
    return c.json(executor.getSessionInfo({ id: sessionId }))
  })

  async function deleteSession({
    sessionId,
    closeCreatedTabs,
  }: {
    sessionId: string
    closeCreatedTabs: boolean
  }): Promise<Partial<ClosedTabs>> {
    forgetSession(sessionId)
    const manager = await getExecutorManager()
    const executor = manager.getSession(sessionId)
    if (!executor) {
      return {}
    }
    const extensionId = executor.getSessionMetadata().extensionId
    const closed =
      closeCreatedTabs && extensionId
        ? await closeTabsForKey({ key: ownershipKey(sessionId), extensionIds: [extensionId] })
        : {}

    await manager.deleteExecutor(sessionId)

    // Close the remote-control tunnel dial when its last session goes away
    releaseRemoteDialForSession(sessionId)

    // If this was a cloud-backed session, stop the VM only if no other
    // relay session is still using the same cloud VM (reference counting).
    const cloudTracking = cloudSessionTracking.get(sessionId)
    if (cloudTracking) {
      const shouldStopVm = !hasOtherCloudReferences(sessionId, cloudTracking.cloudSessionId)
      cloudSessionTracking.delete(sessionId)
      persistCloudSessions()
      if (shouldStopVm) {
        disconnectCloudVm(cloudTracking)
      }
    }
    return closed
  }

  type ClosedTabs = { closedTabs: number; warning?: string }

  // The extension tracks tab ownership: tabs a session creates (and their popups) carry its
  // ownership key. Old extensions reply `{id}` with no result, so tabs stay open.
  async function closeTabsForKey({ key, extensionIds }: { key: string; extensionIds: string[] }): Promise<ClosedTabs> {
    const results = await Promise.allSettled(
      extensionIds.map((extensionId) => {
        return sendToExtension({ extensionId, method: 'closeTabsForKey', params: { key }, timeout: 10000 })
      }),
    )
    let closedTabs = 0
    const warnings = new Set<string>()
    for (const result of results) {
      if (result.status === 'rejected') {
        warnings.add(`Could not close session tabs: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`)
        continue
      }
      const value = result.value as CloseTabsForKeyResult | undefined
      if (value?.success !== true) {
        warnings.add('Your Playwriter extension is too old to close session tabs. Update the extension.')
        continue
      }
      closedTabs += value.closedTabs ?? 0
    }
    return { closedTabs, warning: warnings.size > 0 ? [...warnings].join(' ') : undefined }
  }

  // Extensions retry the relay every 3s, so a client that deletes right after a restart may beat them
  const EXTENSION_RECONNECT_WAIT_MS = 5000

  async function waitForLocalExtensionIds(): Promise<string[]> {
    const read = () => {
      return relayState
        .getLocalExtensions(store.getState())
        .filter((ext) => ext.ws)
        .map((ext) => ext.id)
    }
    if (read().length > 0) {
      return read()
    }
    return await new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer)
        unsubscribe()
        resolve(read())
      }
      const timer = setTimeout(done, EXTENSION_RECONNECT_WAIT_MS)
      const unsubscribe = store.subscribe(() => {
        if (read().length > 0) {
          done()
        }
      })
    })
  }

  /** Keys of a session from an older relay start, read from its tabs that attached again. Session
   *  ids never repeat across restarts (counter file), so the id alone finds them. */
  function findPreviousRelayKeys(sessionId: string): string[] {
    const keys = new Set<string>()
    for (const ext of relayState.getLocalExtensions(store.getState())) {
      for (const { ownerKey } of ext.connectedTargets.values()) {
        // Keys are `<relay uuid>:<session id>`; remote tunnels prefix theirs with `remote:`
        if (!ownerKey || ownerKey.startsWith(`${relayInstanceId}:`) || ownerKey.startsWith('remote:')) {
          continue
        }
        if (ownerKey.slice(ownerKey.indexOf(':') + 1) === sessionId) {
          keys.add(ownerKey)
        }
      }
    }
    return [...keys]
  }

  app.post('/cli/session/delete', async (c) => {
    try {
      const body: { sessionId: string | number; closeCreatedTabs?: boolean; ownershipKey?: unknown } =
        await c.req.json()
      const sessionId = normalizeSessionId(body.sessionId)

      if (!sessionId) {
        return c.json({ error: 'sessionId is required' }, 400)
      }
      const key = typeof body.ownershipKey === 'string' ? body.ownershipKey : undefined

      const manager = await getExecutorManager()
      const executor = manager.getSession(sessionId)
      if (executor && (key === undefined || key === ownershipKey(sessionId))) {
        const result = await deleteSession({ sessionId, closeCreatedTabs: Boolean(body.closeCreatedTabs) })
        return c.json({ success: true, ...result })
      }
      if (key?.startsWith(`${relayInstanceId}:`)) {
        return key === ownershipKey(sessionId)
          ? c.json({ error: `Session ${sessionId} not found` }, 404)
          : c.json({ error: `ownershipKey does not belong to session ${sessionId}` }, 400)
      }

      // The session ran on an older relay start. The extension still tags the tabs it created with
      // its key, so close those. Never the live session with the same id, never untagged tabs.
      if (!body.closeCreatedTabs) {
        return key ? c.json({ success: true }) : c.json({ error: `Session ${sessionId} not found` }, 404)
      }
      const keys = key ? [key] : findPreviousRelayKeys(sessionId)
      if (keys.length === 0) {
        return c.json({ error: `Session ${sessionId} not found` }, 404)
      }
      // Every local extension gets the keys: they hold the old relay id, so they match nothing else
      const extensionIds = await waitForLocalExtensionIds()
      if (extensionIds.length === 0) {
        return c.json({ success: true, closedTabs: 0, warning: 'No Playwriter extension is connected, so the session tabs stay open.' })
      }
      const results = await Promise.all(keys.map((k) => closeTabsForKey({ key: k, extensionIds })))
      const warnings = [...new Set(results.flatMap((r) => (r.warning ? [r.warning] : [])))]
      return c.json({
        success: true,
        closedTabs: results.reduce((sum, r) => sum + r.closedTabs, 0),
        warning: warnings.length > 0 ? warnings.join(' ') : undefined,
      })
    } catch (error: any) {
      logger?.error('Delete session endpoint error:', error)
      return c.json({ error: error.message }, 500)
    }
  })

  // Push a fire-and-forget notification to all connected extensions.
  // No `id` field = no response expected; the extension handles it as a one-way event.
  function notifyExtensionRecorderState(recording: boolean): void {
    const message = JSON.stringify({ method: 'setRecorderState', params: { recording } })
    for (const ext of store.getState().extensions.values()) {
      ext.ws?.send(message)
    }
  }

  // ============================================================================
  // Action Record Endpoints - Record user interactions as a JSON array for skill
  // generation (playwriter recorder start/stop). Runs inside the relay daemon so
  // recording survives CLI exits. Events persist in ~/.playwriter/recordings/.
  // ============================================================================

  // Memoized as a promise so concurrent first calls share one manager instance
  let actionRecordingManagerPromise: Promise<import('./action-recorder.js').ActionRecordingManager> | null = null
  const getActionRecordingManager = () => {
    if (!actionRecordingManagerPromise) {
      actionRecordingManagerPromise = import('./action-recorder.js').then(({ ActionRecordingManager }) => {
        return new ActionRecordingManager({
          logger: logger || { log: console.error, error: console.error },
          onActiveChanged: (active) => {
            notifyExtensionRecorderState(active)
          },
        })
      })
      // Don't cache a rejected import forever; allow the next call to retry
      actionRecordingManagerPromise.catch(() => {
        actionRecordingManagerPromise = null
      })
    }
    return actionRecordingManagerPromise
  }

  // RecordingError carries an HTTP status code hint (409 duplicate, 404 missing, 400 ambiguous)
  const recordingErrorStatus = (error: unknown): 400 | 404 | 409 | 500 => {
    const statusCode = (error as { statusCode?: number }).statusCode
    if (statusCode === 400 || statusCode === 404 || statusCode === 409) {
      return statusCode
    }
    return 500
  }

  app.post('/recorder/start', async (c) => {
    let body: { sessionId?: string | number }
    try {
      body = await c.req.json()
    } catch {
      body = {}
    }
    try {
      const manager = await getExecutorManager()
      const recordingManager = await getActionRecordingManager()
      const { pickRecorderStartSession } = await import('./action-recorder.js')
      // Toolbar sends no sessionId. Never fail on many sessions: reuse a free
      // extension session, or create one. Session pick does not matter for
      // playback; the agent chooses the recording at stop time by page URL.
      const pick = pickRecorderStartSession({
        explicitSessionId: normalizeSessionId(body.sessionId) || undefined,
        sessions: manager.listSessions(),
        busySessionIds: recordingManager.list().map((recording) => {
          return recording.sessionId
        }),
      })
      const sessionId: string = (() => {
        if (pick.kind === 'use') {
          return pick.sessionId
        }
        const conn = getExtensionConnection(null, {
          allowFallback: relayState.getLocalExtensions(store.getState()).length === 1,
        })
        if (!conn) {
          throw new Error('Extension is not connected. Enable Playwriter on a tab first.')
        }
        const createdId = allocateSessionId()
        manager.getExecutor({
          sessionId: createdId,
          sessionMetadata: {
            extensionId: conn.stableKey,
            browser: conn.info.browser || null,
            profile: conn.info ? { email: conn.info.email || '', id: conn.info.id || '' } : null,
          },
        })
        return createdId
      })()
      const executor = manager.getSession(sessionId)
      if (!executor) {
        return c.json({ error: sessionNotFoundMessage(sessionId) }, 404)
      }
      const recorder = await executor.withBrowserContext({
        operation: async (context) => {
          return recordingManager.start({ context, sessionId })
        },
      })
      return c.json({ recordingId: recorder.recordingId, sessionId, file: recorder.filePath })
    } catch (error: any) {
      logger?.error('Record start endpoint error:', error)
      return c.json({ error: error.message }, recordingErrorStatus(error))
    }
  })

  app.post('/recorder/stop', async (c) => {
    try {
      const body: { recordingId?: string | number } = await c.req.json().catch(() => ({}))
      const recordingId = normalizeSessionId(body.recordingId)
      const recordingManager = await getActionRecordingManager()
      const result = await recordingManager.stop({ recordingId: recordingId || undefined })
      return c.json(result)
    } catch (error: any) {
      const recordings = (error as { recordings?: unknown }).recordings
      return c.json(
        recordings ? { error: error.message, recordings } : { error: error.message },
        recordingErrorStatus(error),
      )
    }
  })

  app.get('/recorder/status', async (c) => {
    const recordingManager = await getActionRecordingManager()
    return c.json({ recordings: recordingManager.list() })
  })

  // Serve recorded events so `recorder events` works against a remote relay
  // (the events file lives on the relay's machine, not the CLI's)
  app.get('/recorder/events/:id', async (c) => {
    const { recordingFilePath, latestRecordingId } = await import('./action-recorder.js')
    // 'latest' resolves to the most recent recording so the CLI can omit the id
    const param = c.req.param('id')
    if (param !== 'latest' && !/^\d+$/.test(param)) {
      return c.json({ error: 'Invalid recording id' }, 400)
    }
    const recordingId = param === 'latest' ? latestRecordingId() : param
    if (!recordingId) {
      return c.json({ error: 'No recordings found' }, 404)
    }
    const filePath = recordingFilePath(recordingId)
    try {
      const content = await fs.promises.readFile(filePath, 'utf-8')
      return c.text(content)
    } catch {
      return c.json({ error: `Recording ${recordingId} not found` }, 404)
    }
  })

  // ============================================================================
  // Cloud session idle tracking
  //
  // Tracks lastActivityAt for cloud-backed sessions (those created via
  // cdpEndpoint pointing to Browser Use VMs). A background interval checks
  // every 60s and disconnects sessions idle > 10 minutes by calling the
  // website's /api/cloud/disconnect endpoint.
  // ============================================================================

  interface CloudSessionTracking {
    cloudSessionId: string
    /** Website base URL for disconnect calls */
    cloudBaseUrl: string
    /** Bearer token for website API */
    cloudToken: string
    lastActivityAt: number
    /** Number of currently running execute calls — skip idle timeout while > 0 */
    activeExecutions: number
    /** BU VM hard timeout (epoch ms) — used to warn users before expiration */
    timeoutAt?: number
  }

  const cloudSessionTracking = new Map<string, CloudSessionTracking>()
  const CLOUD_IDLE_TIMEOUT_MS = 10 * 60 * 1000 // 10 minutes

  /** Check if any OTHER relay session references the same cloud VM.
   *  Used to prevent stopping a VM that's still used by another relay session
   *  (e.g. user attached twice via `session new --browser cloud-1`). */
  function hasOtherCloudReferences(relaySessionId: string, cloudSessionId: string): boolean {
    for (const [otherId, tracking] of cloudSessionTracking) {
      if (otherId !== relaySessionId && tracking.cloudSessionId === cloudSessionId) {
        return true
      }
    }
    return false
  }

  /** Disconnect a cloud VM via the website API (best-effort, non-blocking). */
  function disconnectCloudVm(tracking: CloudSessionTracking): void {
    fetch(new URL('/api/cloud/disconnect', tracking.cloudBaseUrl).toString(), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tracking.cloudToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ cloudSessionId: tracking.cloudSessionId }),
    }).catch((err) => {
      logger?.error('[Cloud] Failed to disconnect cloud session:', err)
    })
  }

  // ── Cloud session crash recovery ──────────────────────────────────
  // Persist cloud session IDs to disk so orphaned VMs can be cleaned up
  // if the relay process crashes. On startup, read the file and disconnect
  // any leftover VMs (best-effort).

  const CLOUD_SESSIONS_FILE = path.join(os.homedir(), '.playwriter', 'cloud-sessions.json')

  interface PersistedCloudSession {
    cloudSessionId: string
    cloudBaseUrl: string
    cloudToken: string
  }

  function persistCloudSessions(): void {
    // Dedupe by cloudSessionId — multiple relay sessions can reference the same VM
    const seen = new Set<string>()
    const entries: PersistedCloudSession[] = []
    for (const t of cloudSessionTracking.values()) {
      if (seen.has(t.cloudSessionId)) continue
      seen.add(t.cloudSessionId)
      entries.push({
        cloudSessionId: t.cloudSessionId,
        cloudBaseUrl: t.cloudBaseUrl,
        cloudToken: t.cloudToken,
      })
    }
    try {
      const dir = path.dirname(CLOUD_SESSIONS_FILE)
      fs.mkdirSync(dir, { recursive: true })
      if (entries.length > 0) {
        // Atomic write: write to temp file then rename, so a crash mid-write
        // doesn't leave corrupt JSON that blocks future cleanup.
        const tmpFile = CLOUD_SESSIONS_FILE + '.tmp'
        fs.writeFileSync(tmpFile, JSON.stringify(entries), { encoding: 'utf-8', mode: 0o600 })
        fs.renameSync(tmpFile, CLOUD_SESSIONS_FILE)
      } else {
        // No active sessions — remove file to avoid stale data
        try { fs.unlinkSync(CLOUD_SESSIONS_FILE) } catch { /* already gone */ }
      }
    } catch {
      // Best-effort: don't crash relay if disk write fails
    }
  }

  function cleanupOrphanedCloudSessions(): void {
    let raw: string
    try {
      raw = fs.readFileSync(CLOUD_SESSIONS_FILE, 'utf-8')
    } catch {
      return // No file — nothing to clean up
    }

    let entries: PersistedCloudSession[]
    try {
      const parsed = JSON.parse(raw)
      if (!Array.isArray(parsed)) return
      // Validate shape: each entry must have cloudSessionId and cloudBaseUrl
      entries = parsed.filter((e): e is PersistedCloudSession => {
        return e && typeof e.cloudSessionId === 'string' && typeof e.cloudBaseUrl === 'string' && typeof e.cloudToken === 'string'
      })
    } catch {
      // Corrupt JSON (e.g. crash during non-atomic write) — just remove it
      try { fs.unlinkSync(CLOUD_SESSIONS_FILE) } catch { /* ignore */ }
      return
    }
    if (!entries.length) {
      try { fs.unlinkSync(CLOUD_SESSIONS_FILE) } catch { /* ignore */ }
      return
    }

    logger?.log(pc.yellow(`[Cloud] Found ${entries.length} orphaned cloud session(s) from previous relay. Cleaning up...`))
    // Remove file after we've read it — disconnect calls are best-effort async.
    // If they fail, the BU VM will eventually hit its own timeout anyway.
    try { fs.unlinkSync(CLOUD_SESSIONS_FILE) } catch { /* ignore */ }

    for (const entry of entries) {
      disconnectCloudVm({
        cloudSessionId: entry.cloudSessionId,
        cloudBaseUrl: entry.cloudBaseUrl,
        cloudToken: entry.cloudToken,
        lastActivityAt: 0,
        activeExecutions: 0,
      })
    }
  }

  const cloudIdleInterval = setInterval(async () => {
    const now = Date.now()
    // Collect idle sessions first, then process — avoid mutating map during iteration
    const idleSessions: Array<[string, CloudSessionTracking]> = []
    for (const [sessionId, tracking] of cloudSessionTracking) {
      // VM already past BU hard timeout — schedule for cleanup regardless of activity
      if (tracking.timeoutAt && tracking.timeoutAt <= now) {
        idleSessions.push([sessionId, tracking])
        continue
      }
      // Timeout warnings are handled by the executor on each execute() call
      // (deduped by minute bucket) — no need to enqueue from the relay interval.

      if (tracking.activeExecutions > 0) continue
      if (now - tracking.lastActivityAt > CLOUD_IDLE_TIMEOUT_MS) {
        idleSessions.push([sessionId, tracking])
      }
    }

    if (idleSessions.length > 0) {
      for (const [sessionId, tracking] of idleSessions) {
        const currentTracking = cloudSessionTracking.get(sessionId)
        const expired = Boolean(currentTracking?.timeoutAt && currentTracking.timeoutAt <= Date.now())
        if (
          currentTracking !== tracking ||
          currentTracking.activeExecutions > 0 ||
          (!expired && Date.now() - currentTracking.lastActivityAt <= CLOUD_IDLE_TIMEOUT_MS)
        ) {
          continue
        }
        logger?.log(
          pc.yellow(`[Cloud] Stopping idle relay session ${sessionId} (idle > 10 min)`),
        )
        // Check if other relay sessions reference the same cloud VM.
        // Only stop the VM when this is the last relay session for it.
        const shouldStopVm = !hasOtherCloudReferences(sessionId, tracking.cloudSessionId)
        cloudSessionTracking.delete(sessionId)
        await executorManager?.deleteExecutor(sessionId)
        if (shouldStopVm) {
          disconnectCloudVm(tracking)
        }
      }
      persistCloudSessions()
    }
  }, 60_000)

  // Headless sessions each hold a context in one shared local Chrome. Agents often never
  // run `session delete`, so delete idle ones; Chrome exits with the last headless session.
  const HEADLESS_IDLE_TIMEOUT_MS = 30 * 60 * 1000
  const headlessIdleInterval = setInterval(async () => {
    try {
      const deleted = (await executorManager?.deleteIdleHeadlessSessions({ idleTimeoutMs: HEADLESS_IDLE_TIMEOUT_MS })) ?? []
      for (const sessionId of deleted) {
        logger?.log(pc.yellow(`[Headless] Deleted idle session ${sessionId} (idle > 30 min)`))
      }
    } catch (error) {
      logger?.error('[Headless] Idle cleanup failed:', error)
    }
  }, 60_000)

  const relayServer: RelayServer = {
    disconnectExtensions() {
      for (const ext of store.getState().extensions.values()) {
        ext.ws?.close(1000, 'Extension disconnected')
      }
    },
    close() {
      const { extensions, playwrightClients } = store.getState()

      closeAllRemoteDials()
      for (const client of playwrightClients.values()) {
        client.ws.close(1000, 'Server stopped')
      }

      for (const ext of extensions.values()) {
        if (ext.pingInterval) {
          clearInterval(ext.pingInterval)
        }
        ext.ws?.close(1000, 'Server stopped')
      }

      void executorManager?.disposeAll()

      // Reset store state
      store.setState({
        extensions: new Map(),
        playwrightClients: new Map(),
      })
      clearInterval(cloudIdleInterval)
      clearInterval(headlessIdleInterval)
      for (const sessionId of idleSessions.keys()) {
        stopIdleTimer(sessionId)
      }
      // Client sockets close after this and would start the timers again
      idleSessions.clear()
      namedSessions.clear()
      // Open requests would keep server.close() waiting. Empty the queue first, so no waiting process gets a turn
      for (const queue of exclusiveQueues.values()) {
        for (const turn of queue.splice(0)) {
          turn.end()
        }
      }
      cloudSessionTracking.clear()
      persistCloudSessions() // Remove the file on graceful shutdown
      server.close()
      emitter.removeAllListeners()
    },
    on<K extends keyof RelayServerEvents>(event: K, listener: RelayServerEvents[K]) {
      emitter.on(event, listener as (...args: unknown[]) => void)
    },
    off<K extends keyof RelayServerEvents>(event: K, listener: RelayServerEvents[K]) {
      emitter.off(event, listener as (...args: unknown[]) => void)
    },
  }

  // Use createAdaptorServer instead of serve() so we control the listen()
  // timing. This lets us inject WebSocket upgrade handlers before binding and
  // await the bind to surface EADDRINUSE as a catchable error (issue #75).
  const server = createAdaptorServer({ fetch: app.fetch, hostname: host })
  injectWebSocket(server)

  await new Promise<void>((resolve, reject) => {
    const onListening = () => {
      server.off('error', onError)
      resolve()
    }
    const onError = (error: Error) => {
      server.off('listening', onListening)
      reject(error)
    }
    server.once('listening', onListening)
    server.once('error', onError)
    server.listen(port, host)
  })

  // Clean up orphaned cloud sessions from a previous relay crash.
  // Must run AFTER successful listen — if another relay is already running,
  // we'd fail with EADDRINUSE but only after killing its live VMs.
  cleanupOrphanedCloudSessions()

  const wsHost = `ws://${host}:${port}`
  const cdpEndpoint = `${wsHost}/cdp`
  const extensionEndpoint = `${wsHost}/extension`

  logger?.log('CDP relay server started')
  logger?.log('Host:', host)
  logger?.log('Port:', port)
  logger?.log('Extension endpoint:', extensionEndpoint)
  logger?.log('CDP endpoint:', cdpEndpoint)

  return relayServer
}
