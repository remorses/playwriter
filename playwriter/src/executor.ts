/**
 * PlaywrightExecutor - Manages browser connection and code execution per session.
 * Used by both MCP and CLI to execute Playwright code with persistent state.
 */

import type { Page, Frame, Browser, BrowserContext, Locator, FrameLocator, ElementHandle } from '@xmorse/playwright-core'
import { getChromium } from './playwright-import.js'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import util from 'node:util'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import * as acorn from 'acorn'
import { createSmartDiff } from './diff-utils.js'
import { getCdpUrl, parseRelayHost, sleep } from './utils.js'
import type { TabGroupColor } from './protocol.js'
import { isRemoteExtensionKey } from './relay-state.js'
import { REMOTE_EXTENSION_NOT_CONNECTED_ERROR } from './remote-control.js'
import { EXTENSION_NOT_CONNECTED_ERROR, getExtensionOutdatedWarning } from './relay-client.js'
import { waitForPageLoad, WaitForPageLoadOptions, WaitForPageLoadResult } from './wait-for-page-load.js'
import { ICDPSession, getCDPSessionForPage, listAllTabs, releasePage } from './cdp-session.js'
import type { Protocol } from './cdp-types.js'
import { Debugger } from './debugger.js'
import { Editor } from './editor.js'
import { getStylesForLocator, formatStylesAsText, type StylesResult } from './styles.js'
import { getReactSource, getReactComponentInfo, type ReactSourceLocation } from './react-source.js'
import { ScopedFS } from './scoped-fs.js'
import { SANDBOX_FILENAME, describeThrown, runAsFaultOwner } from './process-guard.js'
import {
  screenshotWithAccessibilityLabels,
  getAriaSnapshot,
  resizeImageForAgent,
  type ScreenshotResult,
  type SnapshotFormat,
} from './aria-snapshot.js'
import { createGhostBrowserChrome, type GhostBrowserCommandResult } from './ghost-browser.js'
export type { SnapshotFormat }
import { getCleanHTML, type GetCleanHTMLOptions } from './clean-html.js'
import { getPageMarkdown, type GetPageMarkdownOptions } from './page-markdown.js'
import { createRecordingApi, createStreamApi } from './screen-recording.js'
import { createDemoVideo } from './ffmpeg.js'
import { type GhostCursorClientOptions } from './ghost-cursor.js'
import { GhostCursorController } from './ghost-cursor-controller.js'
import { openGooglePay } from './google-pay.js'
import { enablePasskeys } from './passkeys.js'
import { clearHandoff, handoff, waitForHandoff, type HandoffOptions, type WaitForHandoffOptions } from './handoff.js'
import { createCloudScope } from './cloud-scope.js'
import { challengeWarning, detectChallenge, MAX_CHALLENGE_WAIT_MS, PROBE_TIMEOUT_MS } from './challenge-detection.js'
import type { CloudAuth } from './cloud-client.js'
const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const require = createRequire(import.meta.url)

/**
 * Check if a path looks like a Windows absolute path (e.g. C:\Users or D:/foo).
 * Works on any platform — uses a regex instead of path.isAbsolute() which is
 * platform-dependent.
 */
export function isWindowsAbsolutePath(p: string): boolean {
  return /^[A-Za-z]:[/\\]/.test(p)
}

/**
 * On POSIX, attempt to translate a Windows absolute path to its WSL mount equivalent.
 * E.g. C:\Users\me\project → /mnt/c/Users/me/project.
 * Returns null if the current platform is Windows (no translation needed),
 * if the path isn't a Windows path, or if the WSL mount point doesn't exist.
 */
export function tryTranslateWindowsPathToWSL(windowsPath: string): string | null {
  if (process.platform === 'win32') {
    return null
  }
  if (!isWindowsAbsolutePath(windowsPath)) {
    return null
  }
  const driveLetter = windowsPath[0].toLowerCase()
  const mountPoint = `/mnt/${driveLetter}`
  if (!fs.existsSync(mountPoint)) {
    return null
  }
  // Strip drive letter + colon, normalize backslashes to forward slashes
  const relativePart = windowsPath.slice(2).replace(/\\/g, '/')
  return path.posix.join(mountPoint, relativePart)
}

/**
 * Resolve a session cwd that may have come from a different OS.
 * Returns { cwd, warning } where cwd is the resolved absolute path (or null
 * if unusable) and warning is a user-facing message if translation was needed
 * or the path was rejected.
 */
export function resolveSessionCwd(rawCwd: string | undefined): { cwd: string | null; warning: string | null } {
  if (!rawCwd) {
    return { cwd: null, warning: null }
  }

  // If the path is already absolute on this platform, use it directly
  if (path.isAbsolute(rawCwd)) {
    return { cwd: path.resolve(rawCwd), warning: null }
  }

  // On POSIX receiving a Windows path: try WSL translation
  if (isWindowsAbsolutePath(rawCwd)) {
    const translated = tryTranslateWindowsPathToWSL(rawCwd)
    if (translated) {
      return {
        cwd: translated,
        warning: `CLI cwd '${rawCwd}' is a Windows path. Translated to WSL mount: ${translated}`,
      }
    }
    return {
      cwd: null,
      warning: `CLI cwd '${rawCwd}' is a Windows path but no WSL mount found at /mnt/${rawCwd[0].toLowerCase()}. Session fs will be scoped to /tmp only.`,
    }
  }

  // Path is relative on this platform and not a Windows path — shouldn't happen
  // in normal usage but guard against mangled paths
  return {
    cwd: null,
    warning: `CLI cwd '${rawCwd}' is not an absolute path on this platform. Session fs will be scoped to /tmp only.`,
  }
}

export class CodeExecutionTimeoutError extends Error {
  constructor(timeout: number) {
    super(
      `Code execution timed out after ${timeout}ms and was aborted: its running and later Playwright calls fail and \`signal\` is aborted. ` +
        `Check the page before retrying.`,
    )
    this.name = 'CodeExecutionTimeoutError'
  }
}

export class ExecuteCancelledError extends Error {
  constructor() {
    super('Code execution was cancelled because the caller disconnected: its running and later Playwright calls fail.')
    this.name = 'ExecuteCancelledError'
  }
}

const usefulGlobals = {
  URL,
  URLSearchParams,
  fetch,
  Buffer,
  TextEncoder,
  TextDecoder,
  crypto,
  AbortController,
  AbortSignal,
  structuredClone,
  process,
} as const

/**
 * Parse code and check if it's a single expression that should be auto-returned.
 * Returns the exact expression source (without trailing semicolon) using AST
 * node offsets, or null if the code should not be auto-wrapped. See #58.
 */
export function getAutoReturnExpression(code: string): string | null {
  try {
    const ast = acorn.parse(code, {
      ecmaVersion: 'latest',
      allowAwaitOutsideFunction: true,
      allowReturnOutsideFunction: true,
      sourceType: 'script',
    })

    // Must be exactly one statement
    if (ast.body.length !== 1) {
      return null
    }

    const stmt = ast.body[0]

    // If it's already a return statement, don't auto-wrap
    if (stmt.type === 'ReturnStatement') {
      return null
    }

    // Must be an ExpressionStatement
    if (stmt.type !== 'ExpressionStatement') {
      return null
    }

    // Don't auto-return side-effect expressions
    const expr = stmt.expression
    if (
      expr.type === 'AssignmentExpression' ||
      expr.type === 'UpdateExpression' ||
      (expr.type === 'UnaryExpression' && expr.operator === 'delete')
    ) {
      return null
    }

    // Don't auto-return sequence expressions that contain assignments
    if (expr.type === 'SequenceExpression') {
      const hasAssignment = expr.expressions.some((e) => e.type === 'AssignmentExpression')
      if (hasAssignment) {
        return null
      }
    }

    // Use the expression node's start/end offsets to extract just the expression
    // source, excluding any trailing semicolon. This is more robust than regex.
    return code.slice(expr.start, expr.end)
  } catch {
    // Parse failed, don't auto-return
    return null
  }
}

/** Backward-compatible helper: returns true if code should be auto-wrapped. */
export function shouldAutoReturn(code: string): boolean {
  return getAutoReturnExpression(code) !== null
}

const GET_PAGE_HINT =
  "Get a page from context instead: reuse one with `context.pages().findLast((p) => p.url().includes('example.com'))` (last = most recently opened), or create one with `const page = await context.newPage()`. Store it in `state.page` to reuse it across calls."

export const PAGE_GLOBAL_REMOVED_ERROR = `The global \`page\` was removed. ${GET_PAGE_HINT}`

export function missingPageError(helper: string): Error {
  return new Error(`${helper} requires an explicit page, e.g. ${helper}({ page: state.page }). ${GET_PAGE_HINT}`)
}

function pageFromFrame(
  frame?: { page?: () => Page | null; owner?: () => { page(): Page } },
): Page | undefined {
  if (!frame) return undefined
  if (typeof frame.page === 'function') {
    return frame.page() ?? undefined
  }
  if (typeof frame.owner === 'function') {
    return frame.owner().page()
  }
  return undefined
}

/** The sandbox has no default page: helpers need a page, or a locator/frame that owns one. */
export function resolveSandboxPage(options: {
  helper: string
  page?: Page
  locator?: { page(): Page }
  frame?: { page?: () => Page | null; owner?: () => { page(): Page } }
}): Page {
  const resolved = options.locator?.page() ?? pageFromFrame(options.frame) ?? options.page
  if (!resolved) {
    throw missingPageError(options.helper)
  }
  return resolved
}

/**
 * Wraps user code in an async IIFE for vm execution.
 * Uses AST node offsets to extract the expression without trailing semicolons,
 * avoiding SyntaxError when embedding inside `return await (...)`. See #58.
 */
export function wrapCode(code: string): string {
  const expr = getAutoReturnExpression(code)
  if (expr !== null) {
    return `(async () => { return await (${expr}) })()`
  }
  return `(async () => { ${code} })()`
}

const CLOUD_SESSION_EXPIRED_ERROR =
  'Cloud browser session expired or was destroyed. Create a new session with: playwriter session new --browser cloud'

/** Patterns that indicate the browser/page/context was closed or the WebSocket died.
 *  Used to detect cloud VM expiration vs other Playwright errors. */
const DISCONNECTION_PATTERNS = [
  'browser has been closed',
  'browser.close',
  'Target page, context or browser has been closed',
  'Target closed',
  'connection refused',
  'WebSocket is not open',
  'WebSocket error',
  'connect ECONNREFUSED',
  'Session closed',
  'Connection closed',
  'NS_ERROR_NET_RESET',
]

function isDisconnectionError(error: Error): boolean {
  const msg = error.message || ''
  const stack = error.stack || ''
  const matchesHere = DISCONNECTION_PATTERNS.some((pattern) => {
    return msg.includes(pattern) || stack.includes(pattern)
  })
  if (matchesHere) return true
  // Walk the cause chain — ensureConnection wraps the real WebSocket error
  // in a new Error with { cause }, so we need to check nested causes too.
  if (error.cause instanceof Error) {
    return isDisconnectionError(error.cause)
  }
  return false
}

const MAX_LOGS_PER_PAGE = 5000
// Sum of page.waitForTimeout() in one execute call above which we suggest real waits
const FIXED_WAIT_WARNING_MS = 3000
// Tabs of one remote site loaded in one execute call above which we warn about bot detection
const MAX_TABS_PER_SITE = 2

function remoteSiteHost(url: string): string | null {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null
  }
  const host = parsed.hostname.replace(/^www\./, '')
  const isLocal =
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host === '[::1]' ||
    /^(127|10)\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host)
  return isLocal ? null : host
}

/** Remote sites loaded in more than MAX_TABS_PER_SITE tabs, from the last URL of each navigated tab. */
export function crowdedSites({ urls }: { urls: string[] }): Array<{ host: string; tabs: number }> {
  const counts = new Map<string, number>()
  for (const url of urls) {
    const host = remoteSiteHost(url)
    if (host) {
      counts.set(host, (counts.get(host) ?? 0) + 1)
    }
  }
  return [...counts].filter(([, tabs]) => tabs > MAX_TABS_PER_SITE).map(([host, tabs]) => ({ host, tabs }))
}

const ALLOWED_MODULES = new Set([
  'path',
  'node:path',
  'url',
  'node:url',
  'querystring',
  'node:querystring',
  'punycode',
  'node:punycode',
  'crypto',
  'node:crypto',
  'buffer',
  'node:buffer',
  'string_decoder',
  'node:string_decoder',
  'util',
  'node:util',
  'assert',
  'node:assert',
  'events',
  'node:events',
  'timers',
  'node:timers',
  'stream',
  'node:stream',
  'zlib',
  'node:zlib',
  'http',
  'node:http',
  'https',
  'node:https',
  'http2',
  'node:http2',
  'os',
  'node:os',
  'fs',
  'node:fs',
])

export interface ExecuteScreenshot {
  path: string
  base64: string
  mimeType: 'image/png'
  snapshot: string
  labelCount: number
}

export interface ExecuteResult {
  text: string
  images: Array<{ data: string; mimeType: string }>
  screenshots: ExecuteScreenshot[]
  isError: boolean
}

interface OutputEvent {
  id: number
  type: 'warning' | 'page-error' | 'hint'
  message: string
}

const OUTPUT_EVENT_LABELS: Record<OutputEvent['type'], string> = {
  warning: 'WARNING',
  'page-error': 'PAGE ERROR',
  hint: 'HINT',
}

interface OutputScope {
  cursor: number
}

export interface ExecutorLogger {
  log(...args: any[]): void
  error(...args: any[]): void
}

export interface CdpConfig {
  host?: string
  port?: number
  token?: string
  extensionId?: string | null
  /** Direct CDP WebSocket URL — bypasses relay + extension, connects straight to Chrome */
  directCdpUrl?: string
  /** Launch a headless Chrome via chromium.launch() instead of connecting to an existing one.
   *  Uses direct Playwright browser management, no extension or relay CDP routing needed. */
  headless?: boolean
  /** CLI session id — sent as ?session= on the /cdp URL so the relay can map the client to its session */
  sessionId?: string
  /** Tab group title for this session (extension and remote-control modes) */
  tabGroup?: string
  /** Explicit tab group color (extension and remote-control modes) */
  tabGroupColor?: TabGroupColor
}

export interface SessionMetadata {
  extensionId: string | null
  browser: string | null
  profile: { email: string; id: string } | null
}

export interface SessionInfo {
  id: string
  stateKeys: string[]
  extensionId: string | null
  browser: string | null
  profile: { email: string; id: string } | null
  cwd: string | null
  /** Explicit tab group title, null when the mode supplies its default */
  tabGroup: string | null
  /** Explicit tab group color, null when derived from the title hash */
  tabGroupColor: TabGroupColor | null
  /** Connected with Patchright instead of Playwright */
  patchright: boolean
}

export interface CloudSessionInfo {
  /** Timestamp (epoch ms) when the BU VM will hard-timeout */
  timeoutAt?: number
  /** Whether proxy is enabled — when true, images/video/fonts are blocked to save bandwidth.
   *  Set to false via --disable-proxy-bandwidth-acceleration to allow all resources. */
  blockProxyResources?: boolean
}

export interface ExecutorOptions {
  cdpConfig: CdpConfig
  sessionMetadata?: SessionMetadata
  logger?: ExecutorLogger
  /** Working directory for scoped fs access */
  cwd?: string
  /** Set when this executor is connected to a cloud Browser Use VM */
  cloudSession?: CloudSessionInfo
  /** Expose local-to-cloud cookie transfer in the execution scope */
  enableCloudScope?: boolean
  /** Cloud API credentials kept outside the execution scope */
  cloudAuth?: CloudAuth
  /** Connect with Patchright instead of Playwright. The relay also humanizes this connection's input. */
  patchright?: boolean
  /** Called when handoff() gives a tab to the user. The relay then never closes it as idle. */
  onHandoff?: (options: { targetId: string }) => void
}

function isRegExp(value: any): value is RegExp {
  return (
    typeof value === 'object' && value !== null && typeof value.test === 'function' && typeof value.exec === 'function'
  )
}

// Console argument as text, like DevTools shows it: primitives by value, objects by description.
function describeRemoteObject(arg: Protocol.Runtime.RemoteObject): string {
  if (arg.unserializableValue !== undefined) {
    return arg.unserializableValue
  }
  if (arg.type === 'object' || arg.type === 'function') {
    return arg.subtype === 'null' ? 'null' : (arg.description ?? arg.type)
  }
  return String(arg.value)
}

function isPromise(value: any): value is Promise<unknown> {
  return typeof value === 'object' && value !== null && typeof value.then === 'function'
}

/**
 * Duck-type check for a Playwright ChannelOwner (Response, Page, Browser,
 * Request, Frame, BrowserContext, etc.). Used to skip auto-printing these
 * objects from the REPL — they're meant for programmatic use, and dumping
 * them risks leaking internal fields. Users can still `console.log(obj)` to
 * inspect them via the safe handler in playwright-core. See issue #82.
 */
export function isPlaywrightChannelOwner(value: any): boolean {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof value._type === 'string' &&
    typeof value._guid === 'string' &&
    value._connection !== undefined
  )
}

export const MAX_EXECUTE_OUTPUT_LENGTH = 10_000
// Warnings + logs get at least this share when the return value is also large
const LOGS_MIN_SHARE = 0.6

const INSPECT_OPTIONS: util.InspectOptions = {
  depth: 4,
  colors: false,
  maxArrayLength: 100,
  maxStringLength: 1000,
  breakLength: 80,
}

export function formatValue(value: unknown): string {
  return typeof value === 'string' ? value : util.inspect(value, INSPECT_OPTIONS)
}

/** Format captured console calls, folding identical consecutive lines into `(xN)`. */
export function formatConsoleLogs({
  logs,
  title = 'Console output',
}: {
  logs: Array<{ method: string; args: unknown[] }>
  title?: string
}): string {
  if (logs.length === 0) {
    return ''
  }
  const folded: Array<{ line: string; count: number }> = []
  for (const { method, args } of logs) {
    const line = `[${method}] ${args.map(formatValue).join(' ')}`
    const last = folded.at(-1)
    if (last?.line === line) {
      last.count++
    } else {
      folded.push({ line, count: 1 })
    }
  }
  const lines = folded.map(({ line, count }) => (count > 1 ? `${line} (x${count})` : line))
  return `${title}:\n${lines.join('\n')}\n\n`
}

/**
 * Join execute output and truncate it once. `before` (warnings, logs) keeps its head
 * and tail; `after` (return value or error) is always appended and only cut at the end.
 */
export function boundExecuteOutput({
  before,
  after,
  maxLength = MAX_EXECUTE_OUTPUT_LENGTH,
}: {
  before: string
  after: string
  maxLength?: number
}): string {
  if (before.length + after.length <= maxLength) {
    return before + after
  }
  const beforeBudget = Math.min(before.length, Math.max(Math.floor(maxLength * LOGS_MIN_SHARE), maxLength - after.length))
  const afterBudget = maxLength - beforeBudget
  const truncatedBefore = (() => {
    if (before.length <= beforeBudget) {
      return before
    }
    // Upper bound of the marker length, so head + marker + tail fits the budget
    const keep = Math.max(0, beforeBudget - `\n... [${before.length} characters of logs omitted] ...\n`.length)
    // Cut on line boundaries unless that drops more than half of a side
    const half = Math.floor(keep / 2)
    const headNewline = before.lastIndexOf('\n', half - 1)
    const headEnd = headNewline >= half / 2 ? headNewline + 1 : half
    const tailMin = before.length - (keep - headEnd)
    const tailNewline = before.indexOf('\n', tailMin - 1)
    const tailStart =
      tailNewline !== -1 && tailNewline + 1 - tailMin <= (keep - headEnd) / 2 ? tailNewline + 1 : tailMin
    const head = before.slice(0, headEnd)
    const separator = head.endsWith('\n') || head === '' ? '' : '\n'
    return `${head}${separator}... [${tailStart - headEnd} characters of logs omitted] ...\n${before.slice(tailStart)}`
  })()
  const truncatedAfter = (() => {
    if (after.length <= afterBudget) {
      return after
    }
    return (
      after.slice(0, afterBudget) +
      `\n[Truncated to ${afterBudget} of ${after.length} characters. Use snapshot({ search }), or write large data to a file and return a summary]`
    )
  })()
  return truncatedBefore + truncatedAfter
}

const SNAPSHOT_SEARCH_MAX_MATCHES = 10
const SNAPSHOT_SEARCH_CONTEXT_LINES = 5

/** Matching snapshot lines with context. Strings match case-insensitively. */
export function searchSnapshot({ snapshot, search }: { snapshot: string; search: string | RegExp }): string {
  const lines = snapshot.split('\n')
  const needle = typeof search === 'string' ? search.toLowerCase() : ''
  const isMatch = (line: string) => {
    if (typeof search === 'string') {
      return line.toLowerCase().includes(needle)
    }
    // A /g or /y regex keeps lastIndex between test() calls and skips matches
    search.lastIndex = 0
    return search.test(line)
  }
  const matchIndices = lines.flatMap((line, i) => (isMatch(line) ? [i] : []))
  if (matchIndices.length === 0) {
    return 'No matches found'
  }

  const shown = matchIndices.slice(0, SNAPSHOT_SEARCH_MAX_MATCHES)
  const includedLines = new Set<number>()
  for (const idx of shown) {
    const start = Math.max(0, idx - SNAPSHOT_SEARCH_CONTEXT_LINES)
    const end = Math.min(lines.length - 1, idx + SNAPSHOT_SEARCH_CONTEXT_LINES)
    for (let i = start; i <= end; i++) {
      includedLines.add(i)
    }
  }

  const total = matchIndices.length
  const header =
    total > shown.length
      ? `${total} matches (showing ${shown.length}). Use a more specific search to see the rest.`
      : `${total} ${total === 1 ? 'match' : 'matches'}`
  const result: string[] = [header]
  const sortedIndices = [...includedLines].sort((a, b) => a - b)
  for (let i = 0; i < sortedIndices.length; i++) {
    const lineIdx = sortedIndices[i]
    if (i > 0 && sortedIndices[i - 1] !== lineIdx - 1) {
      result.push('---')
    }
    result.push(lines[lineIdx])
  }
  return result.join('\n')
}

export class PlaywrightExecutor {
  private static readonly RECONNECT_WINDOW_MS = 10_000
  private isConnected = false
  private browser: Browser | null = null
  private context: BrowserContext | null = null

  private userState: Record<string, any> = {}
  private browserLogs: Map<Page, string[]> = new Map()
  // Tracks the index up to which getLatestLogs({ sinceLastCall: true }) has
  // returned logs. 0 means "return everything" (first call gets full buffer).
  // When addBrowserLog shifts old entries (cap at MAX_LOGS_PER_PAGE), cursors
  // are decremented so they stay in sync with the array.
  private pageLogCursor: Map<Page, number> = new Map()
  private lastSnapshots: WeakMap<Page, Map<string, string>> = new WeakMap()
  private lastRefToLocator: WeakMap<Page, Map<string, string>> = new WeakMap()
  private pageDocumentGenerations: WeakMap<Page, number> = new WeakMap()
  private outputEvents: OutputEvent[] = []
  private nextOutputEventId = 0
  private lastDeliveredOutputEventId = 0

  // Recording timestamp tracking: when recording is active, each execute()
  // call pushes {start, end} (seconds relative to recordingStartedAt).
  // Returned by the recording handle stop() so the model can speed up idle sections.
  private recordingStartedAt: number | null = null
  private executionTimestamps: Array<{ start: number; end: number }> = []
  private activeOutputScopes = new Set<OutputScope>()
  private pagesWithListeners = new WeakSet<Page>()
  /** Pages whose main frame navigated during the running execute script; null outside of one. */
  private navigatedPages: Set<Page> | null = null
  /** Total page.waitForTimeout() ms in the running execute script. */
  private fixedWaitMs = 0
  private closedPages = new WeakMap<Page, 'pending' | 'reported'>()
  private disconnectedAt = 0
  private suppressPageCloseWarnings = false
  private operationTail: Promise<void> = Promise.resolve()
  /** Queued or running operations. Used with lastActivityAt for idle cleanup. */
  private pendingOperations = 0
  private lastActivityAt = Date.now()
  private disposing = false
  private disposePromise: Promise<void> | null = null
  /** Pending agent timers, cleared on reset and dispose. */
  private sandboxTimers = new Set<ReturnType<typeof setTimeout>>()
  private sandboxTimerGlobals = this.createSandboxTimerGlobals()

  private scopedFs: ScopedFS
  private sandboxedRequire: NodeRequire

  private cdpConfig: CdpConfig
  private logger: ExecutorLogger
  private sessionMetadata: SessionMetadata
  private sessionCwd: string | null
  private hasWarnedExtensionOutdated = false

  private ghostCursorController: GhostCursorController
  /** Non-null when this executor is backed by a cloud Browser Use VM */
  private cloudSession: CloudSessionInfo | null
  private enableCloudScope: boolean
  private cloudAuth: CloudAuth | undefined
  private patchright: boolean
  private onHandoff?: ExecutorOptions['onHandoff']
  /** Last minute bucket for which a cloud timeout warning was enqueued (dedup) */
  private lastCloudTimeoutWarningMinute: number | null = null

  constructor(options: ExecutorOptions) {
    this.cdpConfig = options.cdpConfig
    this.logger = options.logger || { log: console.log, error: console.error }
    this.sessionMetadata = options.sessionMetadata || { extensionId: null, browser: null, profile: null }
    // Resolve cwd with cross-OS awareness (Windows CLI + Linux relay via WSL).
    // resolveSessionCwd handles WSL /mnt/ translation and rejects paths that
    // can't be resolved on the relay's platform to prevent mangled paths like
    // /home/user/C:\Users\... (see issue #107).
    const { cwd: resolvedCwd, warning: cwdWarning } = resolveSessionCwd(options.cwd)
    this.sessionCwd = resolvedCwd
    if (cwdWarning) {
      this.logger.log(`[session cwd] ${cwdWarning}`)
    }
    this.cloudSession = options.cloudSession || null
    this.enableCloudScope = options.enableCloudScope ?? false
    this.cloudAuth = options.cloudAuth
    this.patchright = options.patchright ?? false
    this.onHandoff = options.onHandoff
    // Without a session cwd, scope fs to temp dirs only, never to the relay cwd (the home directory).
    this.scopedFs = this.sessionCwd
      ? new ScopedFS([this.sessionCwd, '/tmp', os.tmpdir()], this.sessionCwd)
      : new ScopedFS(['/tmp', os.tmpdir()], os.tmpdir())
    this.sandboxedRequire = this.createSandboxedRequire(require)
    this.ghostCursorController = new GhostCursorController({
      logger: {
        error: (...args: unknown[]) => {
          this.logger.error(...args)
        },
      },
    })
  }

  /** Host timers for agent code. A throwing callback becomes a warning instead of killing the process. */
  private createSandboxTimerGlobals() {
    const timers = this.sandboxTimers
    const runCallback = ({ kind, callback, args }: { kind: string; callback: Function; args: unknown[] }) => {
      try {
        callback(...args)
      } catch (error) {
        const message = describeThrown(error)
        this.logger.error(`[sandbox] ${kind} callback threw:`, message)
        this.enqueueWarning(`${kind} callback threw: ${message}`)
      }
    }
    const assertFunction = (callback: unknown) => {
      if (typeof callback !== 'function') {
        throw new TypeError('The "callback" argument must be a function')
      }
    }
    const clear = (timer: ReturnType<typeof setTimeout> | undefined) => {
      if (timer) {
        timers.delete(timer)
      }
      clearTimeout(timer)
    }
    return {
      setTimeout: (callback: Function, ms?: number, ...args: unknown[]) => {
        assertFunction(callback)
        const timer = setTimeout(() => {
          timers.delete(timer)
          runCallback({ kind: 'setTimeout', callback, args })
        }, ms)
        timers.add(timer)
        return timer
      },
      setInterval: (callback: Function, ms?: number, ...args: unknown[]) => {
        assertFunction(callback)
        const timer = setInterval(() => {
          runCallback({ kind: 'setInterval', callback, args })
        }, ms)
        timers.add(timer)
        return timer
      },
      clearTimeout: clear,
      clearInterval: clear,
    }
  }

  private clearSandboxTimers() {
    for (const timer of this.sandboxTimers) {
      clearTimeout(timer)
    }
    this.sandboxTimers.clear()
  }

  private createSandboxedRequire(originalRequire: NodeRequire): NodeRequire {
    const scopedFs = this.scopedFs
    const sandboxedRequire = ((id: string) => {
      if (!ALLOWED_MODULES.has(id)) {
        const error = new Error(
          `Module "${id}" is not allowed in the sandbox. ` +
            `Only safe Node.js built-ins are permitted: ${[...ALLOWED_MODULES].filter((m) => !m.startsWith('node:')).join(', ')}`,
        )
        error.name = 'ModuleNotAllowedError'
        throw error
      }
      if (id === 'fs' || id === 'node:fs') {
        return scopedFs
      }
      return originalRequire(id)
    }) as NodeRequire

    sandboxedRequire.resolve = originalRequire.resolve
    sandboxedRequire.cache = originalRequire.cache
    sandboxedRequire.extensions = originalRequire.extensions
    sandboxedRequire.main = originalRequire.main

    return sandboxedRequire
  }

  private async setDeviceScaleFactorForMacOS(context: BrowserContext): Promise<void> {
    if (os.platform() !== 'darwin') {
      return
    }
    const options = (context as any)._options
    if (!options || options.deviceScaleFactor === 2) {
      return
    }
    options.deviceScaleFactor = 2
  }

  /** Block images, video, and font resources via Network.setBlockedURLs to save
   *  residential proxy bandwidth. Single CDP command, zero per-request overhead.
   *  Applied per-context on every page (existing and future). */
  private async applyProxyResourceBlocking(context: BrowserContext): Promise<void> {
    // URL patterns using the URLPattern spec syntax (absolute patterns).
    // Covers the vast majority of image/video/font resources by file extension.
    const blockedPatterns = [
      // Images (SVGs excluded — lightweight and often used for icons/UI)
      '*.png', '*.jpg', '*.jpeg', '*.gif', '*.webp', '*.ico', '*.bmp', '*.avif',
    ]

    const applyToPage = async (page: Page) => {
      try {
        const cdpSession = await page.context().newCDPSession(page)
        await cdpSession.send('Network.enable')
        await cdpSession.send('Network.setBlockedURLs', {
          urls: blockedPatterns,
        })
        await cdpSession.detach()
      } catch (err) {
        // Best-effort: don't break the session if blocking fails
        this.logger.error('Failed to apply proxy resource blocking:', err)
      }
    }

    // Apply to existing pages
    const pages = context.pages().filter((p) => !p.isClosed())
    await Promise.all(pages.map(applyToPage))

    // Apply to future pages
    context.on('page', (page) => {
      void applyToPage(page)
    })

    this.logger.log('Proxy bandwidth acceleration enabled: blocking raster images')
  }

  private clearExecutionState() {
    this.userState = {}
    this.disconnectedAt = 0
    this.closedPages = new WeakMap()
    this.browserLogs = new Map()
    this.pageLogCursor = new Map()
    this.lastSnapshots = new WeakMap()
    this.lastRefToLocator = new WeakMap()
    this.pageDocumentGenerations = new WeakMap()
    this.outputEvents = []
    this.nextOutputEventId = 0
    this.lastDeliveredOutputEventId = 0
    this.activeOutputScopes.clear()
    this.clearSandboxTimers()
  }

  private clearConnectionState() {
    this.isConnected = false
    this.browser = null
    this.context = null
  }

  private runExclusive<T>({
    operation,
    allowDuringDispose = false,
  }: {
    operation: () => Promise<T>
    allowDuringDispose?: boolean
  }): Promise<T> {
    if (this.disposing && !allowDuringDispose) {
      return Promise.reject(new Error('Session is being deleted'))
    }

    this.pendingOperations++
    const run = async () => {
      try {
        return await operation()
      } finally {
        this.pendingOperations--
        this.lastActivityAt = Date.now()
      }
    }
    const result = this.operationTail.then(run, run)
    this.operationTail = result.then(
      () => {},
      () => {},
    )
    return result
  }

  /** Ms since the last operation finished, or 0 while one is queued or running. */
  idleMs(): number {
    return this.pendingOperations > 0 ? 0 : Date.now() - this.lastActivityAt
  }

  enqueueWarning(message: string) {
    this.enqueueOutputEvent({ type: 'warning', message })
  }

  enqueueHint(message: string) {
    this.enqueueOutputEvent({ type: 'hint', message })
  }

  private enqueueOutputEvent(event: Omit<OutputEvent, 'id'>) {
    this.nextOutputEventId += 1
    this.outputEvents.push({ id: this.nextOutputEventId, ...event })
  }

  /** Update the cloud session timeout from external tracking (relay timer). */
  updateCloudTimeout(timeoutAt: number) {
    if (this.cloudSession) {
      this.cloudSession.timeoutAt = timeoutAt
    }
  }

  private beginOutputScope(): OutputScope {
    // Use lastDeliveredOutputEventId as cursor (not nextOutputEventId) so
    // events enqueued between execute() calls are picked up by the next scope.
    // Using nextOutputEventId would skip them.
    const scope: OutputScope = {
      cursor: this.lastDeliveredOutputEventId,
    }
    this.activeOutputScopes.add(scope)
    return scope
  }

  private flushOutputForScope(scope: OutputScope): string {
    const relevantEvents = this.outputEvents.filter((event) => {
      return event.id > scope.cursor
    })
    const latestEventId = relevantEvents.at(-1)?.id
    if (latestEventId && latestEventId > this.lastDeliveredOutputEventId) {
      this.lastDeliveredOutputEventId = latestEventId
    }

    this.activeOutputScopes.delete(scope)
    this.pruneDeliveredOutputEvents()

    if (relevantEvents.length === 0) {
      return ''
    }

    return `${relevantEvents
      .map((event) => `[${OUTPUT_EVENT_LABELS[event.type]}] ${event.message}`)
      .join('\n')}\n`
  }

  private pruneDeliveredOutputEvents() {
    const activeCursors = [...this.activeOutputScopes].map((scope) => {
      return scope.cursor
    })
    const minActiveCursor = activeCursors.length > 0 ? Math.min(...activeCursors) : this.lastDeliveredOutputEventId
    const pruneBeforeOrAt = Math.min(this.lastDeliveredOutputEventId, minActiveCursor)
    this.outputEvents = this.outputEvents.filter((event) => {
      return event.id > pruneBeforeOrAt
    })
  }

  private stateKeysForPage(page: Page): string[] {
    return Object.entries(this.userState)
      .filter(([, value]) => {
        return value === page
      })
      .map(([key]) => key)
  }

  private warnIfExtensionOutdated(playwriterVersion: string | null) {
    if (this.hasWarnedExtensionOutdated) {
      return
    }
    const warning = getExtensionOutdatedWarning(playwriterVersion)
    if (warning) {
      this.logger.log(warning)
      // Enqueue so MCP agents see version-skew messages in their next execute
      // response — logger.log alone only reaches stdout, not the LLM.
      this.enqueueWarning(warning)
      this.hasWarnedExtensionOutdated = true
    }
  }

  private setupPageListeners(page: Page) {
    if (this.pagesWithListeners.has(page)) {
      return
    }
    this.pagesWithListeners.add(page)
    this.setupPageCloseDetection(page)
    // Per-page wrapper (not a prototype patch) so headless sessions sharing one connection count only their own waits.
    const waitForTimeout = page.waitForTimeout.bind(page)
    page.waitForTimeout = (timeout) => {
      this.fixedWaitMs += timeout
      return waitForTimeout(timeout)
    }
    page.on('crash', () => {
      const keys = this.stateKeysForPage(page)
      if (keys.length === 0) {
        return
      }
      const key = `state.${keys[0]}`
      this.enqueueWarning(
        `Page crashed (url: ${page.url()}) for ${keys.map((key) => `state.${key}`).join(', ')}. ` +
          `Do not reset the session or repeat the last script. Create a new tab with ${key} = await context.newPage(), ` +
          `navigate to the intended URL, then check whether the last action completed before continuing. Other tabs and state are unchanged.`,
      )
    })
    this.setupPageConsoleListener(page)
    this.setupNewPageLogging(page)
    this.ghostCursorController.attachToPage({ page })
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) {
        this.invalidateSnapshotState(page)
        this.navigatedPages?.add(page)
      }
    })
    page.on('close', () => {
      this.invalidateSnapshotState(page)
      this.ghostCursorController.detachFromPage({ page })
    })
  }

  private invalidateSnapshotState(page: Page) {
    this.lastSnapshots.delete(page)
    this.lastRefToLocator.delete(page)
    this.pageDocumentGenerations.set(page, (this.pageDocumentGenerations.get(page) || 0) + 1)
  }

  private setupPageCloseDetection(page: Page) {
    page.on('close', () => {
      if (!this.suppressPageCloseWarnings) this.closedPages.set(page, 'pending')
    })
  }

  // Chrome keeps the target ID when the debugger reconnects. Only consider pages visible to this session.
  private async restoreStatePages(context: BrowserContext, wait: boolean) {
    const closed = new Set<Page>()
    for (const { value } of Object.values(Object.getOwnPropertyDescriptors(this.userState))) {
      if (this.closedPages.has(value)) closed.add(value)
    }
    const deadline = this.disconnectedAt + PlaywrightExecutor.RECONNECT_WINDOW_MS
    for (const page of closed) {
      const targetId = page.targetId()
      const matches = (candidate: Page) =>
        Boolean(targetId) && !candidate.isClosed() && candidate.targetId() === targetId
      let replacement = context.pages().find(matches)
      if (!replacement && wait && this.closedPages.get(page) === 'pending' && targetId && deadline > Date.now()) {
        replacement = await context
          .waitForEvent('page', { predicate: matches, timeout: Math.max(1, deadline - Date.now()) })
          .catch(() => undefined)
      }
      const keys = this.stateKeysForPage(page)
      if (!keys.length) continue
      const label = keys.map((key) => 'state.' + key).join(', ')
      if (replacement) {
        for (const key of keys) this.userState[key] = replacement
        this.enqueueWarning('Restored ' + label + ' to the same tab after reconnecting.')
        continue
      }
      if ((!wait && !this.isConnected) || this.closedPages.get(page) === 'reported') continue
      this.enqueueWarning(
        `Page closed (url: ${page.url() || 'unknown'}) for ${label}. ` +
          `Assign a new open page to ${label} before reusing it, e.g. state.${keys[0]} = await context.newPage().`,
      )
      this.closedPages.set(page, 'reported')
    }
  }

  private setupNewPageLogging(page: Page) {
    // page.on('popup') fires for window.open, target=_blank, and cmd+click
    // (but not context.newPage() or CDP reconnection). The extension
    // auto-relocates popups to tabs, so these pages are controllable via
    // context.pages(). Enqueue synchronously so the warning lands in the
    // enclosing execute() call's scope. initialUrl may be 'about:blank'
    // for blank-then-scripted popups.
    page.on('popup', (popup) => {
      const pages = popup.context().pages()
      const rawIndex = pages.indexOf(popup)
      const pageIndex = rawIndex >= 0 ? String(rawIndex) : 'unknown'
      const initialUrl = popup.url() || 'about:blank'
      this.enqueueWarning(
        `New page opened from current page (index ${pageIndex}, initial url: ${initialUrl}). ` +
          `Access it via context.pages()[${pageIndex}] to interact with it.`,
      )
    })
  }

  private setupPageConsoleListener(page: Page) {
    if (!this.browserLogs.has(page)) {
      this.browserLogs.set(page, [])
    }

    // Logs are NOT cleared on navigation so that getLatestLogs({ sinceLastCall: true })
    // can return errors from the previous page load. The MAX_LOGS_PER_PAGE cap (5000)
    // prevents unbounded growth; old entries are shifted out in addBrowserLog.

    page.on('close', () => {
      this.browserLogs.delete(page)
      this.pageLogCursor.delete(page)
    })

    if (this.patchright) {
      this.setupPatchrightLogListener(page)
      return
    }

    page.on('console', (msg) => {
      try {
        const logEntry = `[${msg.type()}] ${msg.text()}`
        this.addBrowserLog({ page, logEntry })
      } catch (e) {
        this.logger.error('[Executor] Failed to get console message text:', e)
      }
    })

    page.on('pageerror', (error) => {
      this.addPageError({ page, message: error.message })
    })
  }

  // Patchright keeps Runtime off, so page.on('console') stays silent. Raw Runtime events still arrive while
  // another client keeps Runtime on, or while getLatestLogs turns it on to make Chrome replay its buffered
  // messages. Every replay repeats all buffered messages, so timestamps drop the ones already stored.
  private setupPatchrightLogListener(page: Page) {
    let lastTimestamp = 0
    const isNew = (timestamp: number) => {
      if (timestamp <= lastTimestamp) {
        return false
      }
      lastTimestamp = timestamp
      return true
    }
    getCDPSessionForPage({ page })
      .then((cdp) => {
        cdp.on('Runtime.consoleAPICalled', (event) => {
          if (isNew(event.timestamp)) {
            this.addBrowserLog({ page, logEntry: `[${event.type}] ${event.args.map(describeRemoteObject).join(' ')}` })
          }
        })
        cdp.on('Runtime.exceptionThrown', ({ timestamp, exceptionDetails }) => {
          if (isNew(timestamp)) {
            this.addPageError({ page, message: exceptionDetails.exception?.description?.split('\n')[0] ?? exceptionDetails.text })
          }
        })
      })
      .catch((e) => {
        this.logger.error('[Executor] Failed to listen for Patchright page logs:', e)
      })
  }

  // Chrome replays buffered console messages and exceptions on Runtime.enable. Patchright turns Runtime
  // on only for this read, so the page sees a debugger for a few milliseconds, not the whole session.
  private async readPatchrightLogs(page: Page) {
    const cdp = await getCDPSessionForPage({ page })
    await cdp.send('Runtime.enable')
    await cdp.send('Runtime.disable')
  }

  private addPageError(options: { page: Page; message: string }) {
    this.addBrowserLog({ page: options.page, logEntry: `[pageerror] ${options.message}` })
    if (this.stateKeysForPage(options.page).length > 0) {
      this.enqueueOutputEvent({ type: 'page-error', message: options.message })
    }
  }

  private addBrowserLog(options: { page: Page; logEntry: string }) {
    if (!this.browserLogs.has(options.page)) {
      this.browserLogs.set(options.page, [])
    }
    const pageLogs = this.browserLogs.get(options.page)!
    pageLogs.push(options.logEntry)
    if (pageLogs.length > MAX_LOGS_PER_PAGE) {
      pageLogs.shift()
      // Decrement cursor so it stays in sync with the shifted array.
      // Clamp to 0 so the cursor never goes negative.
      const cursor = this.pageLogCursor.get(options.page)
      if (cursor !== undefined && cursor > 0) {
        this.pageLogCursor.set(options.page, cursor - 1)
      }
    }
  }

  private pagesRelatedToPage(page: Page): Page[] {
    const frameUrls = new Set(
      page
        .frames()
        .map((frame) => {
          return frame.url()
        })
        .filter((url) => {
          return url && url !== 'about:blank'
        }),
    )

    return page
      .context()
      .pages()
      .filter((candidate) => {
        return candidate === page || frameUrls.has(candidate.url())
      })
  }

  private async checkExtensionStatus(): Promise<{
    connected: boolean
    activeTargets: number
    playwriterVersion: string | null
  }> {
    const { host = '127.0.0.1', port = 19988, extensionId, token } = this.cdpConfig
    const { httpBaseUrl } = parseRelayHost(host, port)
    const notConnected = { connected: false, activeTargets: 0, playwriterVersion: null }
    const headers: Record<string, string> = {}
    const effectiveToken = token || process.env.PLAYWRITER_TOKEN
    if (effectiveToken) {
      headers['Authorization'] = `Bearer ${effectiveToken}`
    }
    try {
      if (extensionId) {
        const response = await fetch(`${httpBaseUrl}/extensions/status`, {
          signal: AbortSignal.timeout(2000),
          headers,
        })
        if (!response.ok) {
          const fallback = await fetch(`${httpBaseUrl}/extension/status`, {
            signal: AbortSignal.timeout(2000),
            headers,
          })
          if (!fallback.ok) {
            return notConnected
          }
          return (await fallback.json()) as {
            connected: boolean
            activeTargets: number
            playwriterVersion: string | null
          }
        }
        const data = (await response.json()) as {
          extensions: Array<{
            extensionId: string
            stableKey?: string
            activeTargets: number
            playwriterVersion?: string | null
          }>
        }
        const extension = data.extensions.find((item) => {
          return item.extensionId === extensionId || item.stableKey === extensionId
        })
        if (!extension) {
          return notConnected
        }
        return {
          connected: true,
          activeTargets: extension.activeTargets,
          playwriterVersion: extension?.playwriterVersion || null,
        }
      }

      const response = await fetch(`${httpBaseUrl}/extension/status`, {
        signal: AbortSignal.timeout(2000),
        headers,
      })
      if (!response.ok) {
        return notConnected
      }
      return (await response.json()) as { connected: boolean; activeTargets: number; playwriterVersion: string | null }
    } catch {
      return notConnected
    }
  }

  /** Let the extension reconnect after its transport drops. */
  private async requireConnectedExtension(): Promise<{
    connected: boolean
    activeTargets: number
    playwriterVersion: string | null
  }> {
    let status = await this.checkExtensionStatus()
    const remote = isRemoteExtensionKey(this.cdpConfig.extensionId || '')
    if (!status.connected && (remote || Date.now() - this.disconnectedAt < PlaywrightExecutor.RECONNECT_WINDOW_MS)) {
      const deadline = Date.now() + 8000
      while (!status.connected && Date.now() < deadline) {
        await sleep(200)
        status = await this.checkExtensionStatus()
      }
    }
    if (!status.connected) {
      throw new Error(remote ? REMOTE_EXTENSION_NOT_CONNECTED_ERROR : EXTENSION_NOT_CONNECTED_ERROR)
    }
    return status
  }

  private isDirectCdpMode(): boolean {
    return !!this.cdpConfig.directCdpUrl
  }

  isHeadlessMode(): boolean {
    return !!this.cdpConfig.headless
  }

  /**
   * Connect to Chrome and set up the context. Shared by ensureConnection and reset.
   * Never opens a tab: the sandbox has no default page, code creates or picks its own.
   * In headless mode, launches Chrome via chromium.launch().
   * In direct CDP mode, connects straight to Chrome's WebSocket.
   * In extension mode, checks extension status then connects via relay.
   */
  private async connectToBrowser(): Promise<{ browser: Browser; context: BrowserContext }> {
    // Headless mode: launch Chrome directly via Playwright (no extension, no relay CDP routing)
    if (this.isHeadlessMode()) {
      return this.connectHeadlessBrowser()
    }

    if (this.isDirectCdpMode()) {
      // Direct CDP: connect straight to Chrome, no relay or extension needed
      const chromium = await getChromium({ patchright: this.patchright })
      const browser = await chromium.connectOverCDP(this.cdpConfig.directCdpUrl!)

      browser.on('disconnected', () => {
        this.logger.log('Browser disconnected, clearing connection state')
        this.clearConnectionState()
      })

      const contexts = browser.contexts()
      const context = contexts.length > 0 ? contexts[0] : await browser.newContext()

      context.setDefaultTimeout(60000)
      context.setDefaultNavigationTimeout(10000)

      context.on('page', (page) => {
        this.setupPageListeners(page)
      })

      context.pages().forEach((p) => this.setupPageListeners(p))

      await this.setDeviceScaleFactorForMacOS(context)

      // Block images, video, and fonts for cloud sessions with proxy enabled
      // to reduce residential proxy bandwidth costs. Uses Network.setBlockedURLs
      // which is a single fire-and-forget CDP command with zero per-request overhead.
      if (this.cloudSession?.blockProxyResources) {
        await this.applyProxyResourceBlocking(context)
      }

      return { browser, context }
    }

    // Extension mode: check status first for better error messages
    const extensionStatus = await this.requireConnectedExtension()
    this.warnIfExtensionOutdated(extensionStatus.playwriterVersion)

    const cdpUrl = getCdpUrl({ ...this.cdpConfig, patchright: this.patchright })
    const chromium = await getChromium({ patchright: this.patchright })
    const browser = await chromium.connectOverCDP(cdpUrl)

    browser.on('disconnected', () => {
      this.disconnectedAt = Date.now()
      this.logger.log('Browser disconnected, clearing connection state')
      this.clearConnectionState()
    })

    const contexts = browser.contexts()
    const context = contexts.length > 0 ? contexts[0] : await browser.newContext()

    // Action timeout (click, fill, hover, etc.) is longer to tolerate slower
    // SPA/Turbo navigations and post-click settling on real sites.
    // Navigation timeout (goto, reload) remains separate.
    context.setDefaultTimeout(60000)
    context.setDefaultNavigationTimeout(10000)

    context.on('page', (page) => {
      this.setupPageListeners(page)
    })

    context.pages().forEach((p) => this.setupPageListeners(p))

    await this.setDeviceScaleFactorForMacOS(context)

    return { browser, context }
  }

  /**
   * Launch a headless Chrome via chromium.launch(). No extension, no relay CDP routing.
   * Reuses an existing shared browser if one was already launched for headless mode.
   * Does NOT add per-session disconnect listeners to avoid accumulation on the shared
   * browser; instead, ensureConnection checks browser.isConnected() on each call.
   */
  private async connectHeadlessBrowser(): Promise<{ browser: Browser; context: BrowserContext }> {
    const browser = await PlaywrightExecutor.getOrLaunchHeadlessBrowser()

    const context = await browser.newContext()
    try {
      context.setDefaultTimeout(60000)
      context.setDefaultNavigationTimeout(10000)

      context.on('page', (page) => {
        this.setupPageListeners(page)
      })

      await this.setDeviceScaleFactorForMacOS(context)

      PlaywrightExecutor._headlessExecutors.add(this)
      return { browser, context }
    } catch (e) {
      await context.close().catch(() => {})
      throw e
    }
  }

  private static _sharedHeadlessBrowser: Browser | null = null
  private static _sharedHeadlessBrowserPromise: Promise<Browser> | null = null
  private static _headlessExecutors = new Set<PlaywrightExecutor>()

  private static async getOrLaunchHeadlessBrowser(): Promise<Browser> {
    if (PlaywrightExecutor._sharedHeadlessBrowser?.isConnected()) {
      return PlaywrightExecutor._sharedHeadlessBrowser
    }

    if (PlaywrightExecutor._sharedHeadlessBrowserPromise) {
      return PlaywrightExecutor._sharedHeadlessBrowserPromise
    }

    const launchPromise = (async () => {
      const chromium = await getChromium()
      const { resolveBrowserExecutablePath } = await import('./browser-config.js')
      const executablePath = resolveBrowserExecutablePath()

      const browser = await chromium.launch({
        headless: true,
        // Playwright passes --no-sandbox unless chromiumSandbox is true.
        // Agents browse untrusted pages, so keep the Chromium sandbox on,
        // except as root on Linux (Docker), where Chromium cannot start sandboxed.
        chromiumSandbox: !(process.platform === 'linux' && process.getuid?.() === 0),
        executablePath,
      })

      browser.on('disconnected', () => {
        if (PlaywrightExecutor._sharedHeadlessBrowser !== browser) {
          return
        }
        PlaywrightExecutor._sharedHeadlessBrowser = null
        PlaywrightExecutor._sharedHeadlessBrowserPromise = null
        PlaywrightExecutor._headlessExecutors.clear()
      })

      PlaywrightExecutor._sharedHeadlessBrowser = browser
      PlaywrightExecutor._sharedHeadlessBrowserPromise = null
      return browser
    })()

    PlaywrightExecutor._sharedHeadlessBrowserPromise = launchPromise
    try {
      return await launchPromise
    } catch (error) {
      PlaywrightExecutor._sharedHeadlessBrowserPromise = null
      throw error
    }
  }

  async closeHeadlessContext(): Promise<void> {
    if (!this.isHeadlessMode()) {
      return
    }
    const context = this.context
    this.clearConnectionState()

    if (context) {
      await context.close().catch((e) => {
        this.logger.error('Error closing headless context:', e)
      })
    }

    const wasTracked = PlaywrightExecutor._headlessExecutors.delete(this)
    if (wasTracked && PlaywrightExecutor._headlessExecutors.size === 0) {
      await PlaywrightExecutor.closeSharedHeadlessBrowser()
    }
  }

  static async closeSharedHeadlessBrowser(): Promise<void> {
    const browser = PlaywrightExecutor._sharedHeadlessBrowser
    if (browser) {
      PlaywrightExecutor._sharedHeadlessBrowser = null
      PlaywrightExecutor._sharedHeadlessBrowserPromise = null
      await browser.close().catch(() => {})
    }
  }

  private async ensureConnection(): Promise<{ browser: Browser; context: BrowserContext }> {
    // In headless mode, check that this session's browser is still alive.
    const browserAlive = this.isHeadlessMode() ? this.browser?.isConnected() : true
    if (this.isConnected && this.browser && this.context && browserAlive) {
      return { browser: this.browser, context: this.context }
    }

    try {
      const { browser, context } = await this.connectToBrowser()

      this.browser = browser
      this.context = context
      this.isConnected = true

      return { browser, context }
    } catch (error) {
      // Cloud sessions that fail to connect are likely expired VMs.
      // Give a clear error instead of a cryptic WebSocket/connection error.
      if (this.cloudSession && error instanceof Error && isDisconnectionError(error)) {
        throw new Error(CLOUD_SESSION_EXPIRED_ERROR, { cause: error })
      }
      throw error
    }
  }

  /** Used by the action recorder (`playwriter recorder`) to attach
   *  context-level instrumentation. Connects to the browser if needed. */
  withBrowserContext<T>({ operation }: { operation: (context: BrowserContext) => Promise<T> }): Promise<T> {
    return this.runExclusive({
      operation: async () => {
        const { context } = await this.ensureConnection()
        return operation(context)
      },
    })
  }

  async reset(): Promise<{ context: BrowserContext }> {
    return this.runExclusive({ operation: () => this.resetInternal() })
  }

  /** Switch between Playwright and Patchright. A connected session reconnects like reset(), so tabs stay open and state is cleared. */
  async setPatchright(patchright: boolean): Promise<{ reconnected: boolean }> {
    return this.runExclusive({
      operation: async () => {
        if (this.patchright === patchright) {
          return { reconnected: false }
        }
        this.patchright = patchright
        if (!this.isConnected) {
          return { reconnected: false }
        }
        await this.resetInternal()
        return { reconnected: true }
      },
    })
  }

  private async resetInternal(): Promise<{ context: BrowserContext }> {
    this.suppressPageCloseWarnings = true
    try {
      if (this.isHeadlessMode()) {
        if (this.context) {
          await this.context.close().catch((e) => {
            this.logger.error('Error closing context:', e)
          })
        }
      } else if (this.browser) {
        await this.browser.close()
      }
    } catch (e) {
      this.logger.error('Error closing browser:', e)
    } finally {
      this.suppressPageCloseWarnings = false
    }

    this.clearConnectionState()
    this.clearExecutionState()

    const { browser, context } = await this.connectToBrowser()

    this.browser = browser
    this.context = context
    this.isConnected = true

    return { context }
  }

  /** `signal` aborts the script like a timeout does, for example when the HTTP caller disconnects. */
  async execute(
    code: string,
    { timeout = 10000, signal }: { timeout?: number; signal?: AbortSignal } = {},
  ): Promise<ExecuteResult> {
    return this.runExclusive({ operation: () => this.executeInternal({ code, timeout, signal }) })
  }

  private async executeInternal({
    code,
    timeout,
    signal,
  }: {
    code: string
    timeout: number
    signal?: AbortSignal
  }): Promise<ExecuteResult> {
    const consoleLogs: Array<{ method: string; args: any[] }> = []
    const outputScope = this.beginOutputScope()

    const abortController = new AbortController()
    let scriptStartedAt = 0
    // Bot challenge checks use what is left of the execute timeout, so they never extend a successful call.
    const challengeDeadline = () => {
      return Math.min(scriptStartedAt + timeout, Date.now() + MAX_CHALLENGE_WAIT_MS)
    }

    try {
      // The caller left while this execute waited for the session lock.
      if (signal?.aborted) {
        throw new ExecuteCancelledError()
      }
      // Warn if cloud VM is approaching its hard timeout (deduped by minute bucket)
      if (this.cloudSession?.timeoutAt) {
        const remainingMs = this.cloudSession.timeoutAt - Date.now()
        if (remainingMs <= 0) {
          throw new Error(CLOUD_SESSION_EXPIRED_ERROR)
        }
        if (remainingMs < 5 * 60_000) {
          const mins = Math.ceil(remainingMs / 60_000)
          if (this.lastCloudTimeoutWarningMinute !== mins) {
            this.lastCloudTimeoutWarningMinute = mins
            this.enqueueWarning(
              `Cloud browser expires in ~${mins} minute${mins === 1 ? '' : 's'}. ` +
                `Create a new session soon with: playwriter session new --browser cloud`,
            )
          }
        }
      }

      const { context } = await this.ensureConnection()

      await this.restoreStatePages(context, true)
      this.disconnectedAt = 0
      this.logger.log('Executing code:', code)

      const customConsole = {
        log: (...args: any[]) => {
          consoleLogs.push({ method: 'log', args })
        },
        info: (...args: any[]) => {
          consoleLogs.push({ method: 'info', args })
        },
        warn: (...args: any[]) => {
          consoleLogs.push({ method: 'warn', args })
        },
        error: (...args: any[]) => {
          consoleLogs.push({ method: 'error', args })
        },
        debug: (...args: any[]) => {
          consoleLogs.push({ method: 'debug', args })
        },
      }

      const snapshot = async (options: {
        page?: Page
        /** Optional frame to scope the snapshot (e.g. from iframe.contentFrame() or page.frames()) */
        frame?: Frame | FrameLocator
        /** Optional locator to scope the snapshot to a subtree */
        locator?: Locator
        search?: string | RegExp
        showDiffSinceLastCall?: boolean
        /** Snapshot format (currently raw only) */
        format?: SnapshotFormat
        /** Only include interactive elements (default: true) */
        interactiveOnly?: boolean
      } = {}) => {
        const {
          page: targetPage,
          frame,
          locator,
          search,
          showDiffSinceLastCall = !search,
          interactiveOnly = false,
        } = options
        const resolvedPage = resolveSandboxPage({ helper: 'snapshot', page: targetPage, locator, frame })
        const withPageUrl = (body: string) => `URL: ${resolvedPage.url()}\n${body}`
        const documentGeneration = this.pageDocumentGenerations.get(resolvedPage) || 0

        // Use new in-page implementation via getAriaSnapshot
        const {
          snapshot: rawSnapshot,
          refs,
          getSelectorForRef,
        } = await getAriaSnapshot({
          page: resolvedPage,
          frame,
          locator,
          interactiveOnly,
        })
        const snapshotStr = rawSnapshot.toWellFormed?.() ?? rawSnapshot
        if ((this.pageDocumentGenerations.get(resolvedPage) || 0) !== documentGeneration) {
          throw new Error('Page navigated while the accessibility snapshot was being captured. Try again.')
        }

        const refToLocator = new Map<string, string>()
        for (const entry of refs) {
          const locatorStr = getSelectorForRef(entry.ref)
          if (locatorStr) {
            refToLocator.set(entry.shortRef, locatorStr)
          }
        }
        this.lastRefToLocator.set(resolvedPage, refToLocator)

        const shouldCacheSnapshot = !frame
        // Cache keyed by locator selector so full-page and locator-scoped snapshots
        // don't pollute each other's diff baselines
        const detail = interactiveOnly ? 'interactive' : 'all'
        const snapshotKey = locator ? `locator:${locator.selector()}:${detail}` : `page:${detail}`
        let pageSnapshots = this.lastSnapshots.get(resolvedPage)
        if (!pageSnapshots) {
          pageSnapshots = new Map()
          this.lastSnapshots.set(resolvedPage, pageSnapshots)
        }
        const previousSnapshot = shouldCacheSnapshot ? pageSnapshots.get(snapshotKey) : undefined
        if (shouldCacheSnapshot) {
          pageSnapshots.set(snapshotKey, snapshotStr)
        }

        // Diff defaults off when search is provided, but agent can explicitly enable both
        if (showDiffSinceLastCall && previousSnapshot && shouldCacheSnapshot) {
          const diffResult = createSmartDiff({
            oldContent: previousSnapshot,
            newContent: snapshotStr,
            label: 'snapshot',
          })
          if (diffResult.type === 'no-change') {
            return withPageUrl(
              'No changes since last snapshot. Use showDiffSinceLastCall: false to see full content.',
            )
          }
          return withPageUrl(diffResult.content)
        }

        if (!search) {
          return withPageUrl(
            `${snapshotStr}\n\nuse refToLocator({ ref: 'e3', page: state.page }) to get locators for ref strings.`,
          )
        }

        return withPageUrl(searchSnapshot({ snapshot: snapshotStr, search }))
      }

      const refToLocator = (options: { ref: string; page?: Page }): string | null => {
        const targetPage = resolveSandboxPage({ helper: 'refToLocator', page: options.page })
        const map = this.lastRefToLocator.get(targetPage)
        if (!map) {
          return null
        }
        return map.get(options.ref) ?? null
      }

      const getLocatorStringForElement = async (element: Locator | ElementHandle) => {
        if (!element || typeof element.evaluate !== 'function') {
          throw new Error('getLocatorStringForElement: argument must be a Playwright Locator or ElementHandle')
        }
        const elementPage = 'page' in element ? element.page() : (await element.ownerFrame())?.page()
        if (!elementPage) {
          throw new Error('getLocatorStringForElement: could not get the page of this element')
        }
        const hasGenerator = await elementPage.evaluate(() => !!(globalThis as any).__selectorGenerator)
        if (!hasGenerator) {
          const scriptPath = path.join(__dirname, '..', 'dist', 'selector-generator.js')
          const scriptContent = fs.readFileSync(scriptPath, 'utf-8')
          const cdp = await getCDPSession({ page: elementPage })
          await cdp.send('Runtime.evaluate', { expression: scriptContent })
        }
        const generateLocator = (el: any) => {
          const { createSelectorGenerator, toLocator } = (globalThis as any).__selectorGenerator
          const generator = createSelectorGenerator(globalThis)
          const result = generator(el)
          return toLocator(result.selector, 'javascript')
        }
        return 'page' in element ? await element.evaluate(generateLocator) : await element.evaluate(generateLocator)
      }

      const getLatestLogs = async (options: {
        page?: Page
        count?: number
        search?: string | RegExp
        // When true, only return logs added since the last getLatestLogs call
        // with sinceLastCall: true. First call returns all buffered logs.
        // Cursors are tracked per page so navigations and new logs are
        // never missed. Useful for checking page errors after each action.
        sinceLastCall?: boolean
      } = {}) => {
        const { page: requestedPage, count, search, sinceLastCall = false } = options
        const filterPage = resolveSandboxPage({ helper: 'getLatestLogs', page: requestedPage })
        let allLogs: string[] = []

        // Collect logs, optionally slicing from cursor when sinceLastCall is set
        const collectLogs = (targetPage: Page): string[] => {
          const logs = this.browserLogs.get(targetPage) || []
          if (!sinceLastCall) {
            return logs
          }
          const cursor = this.pageLogCursor.get(targetPage) || 0
          return logs.slice(cursor)
        }

        const relatedPages = this.pagesRelatedToPage(filterPage)
        if (this.patchright) {
          await Promise.all(
            relatedPages
              .filter((relatedPage) => !relatedPage.isClosed())
              .map((relatedPage) => {
                return this.readPatchrightLogs(relatedPage).catch((e) => {
                  this.logger.error('[Executor] Failed to read Patchright page logs:', e)
                })
              }),
          )
        }
        allLogs = relatedPages.flatMap((relatedPage) => {
          return collectLogs(relatedPage)
        })

        // Advance cursors after collecting so next sinceLastCall call starts fresh
        if (sinceLastCall) {
          for (const p of relatedPages) {
            const logs = this.browserLogs.get(p)
            if (logs) {
              this.pageLogCursor.set(p, logs.length)
            }
          }
        }

        if (search) {
          const matchIndices: number[] = []
          for (let i = 0; i < allLogs.length; i++) {
            const log = allLogs[i]
            const isMatch = typeof search === 'string' ? log.includes(search) : isRegExp(search) && search.test(log)
            if (isMatch) matchIndices.push(i)
          }

          const CONTEXT_LINES = 5
          const includedIndices = new Set<number>()
          for (const idx of matchIndices) {
            const start = Math.max(0, idx - CONTEXT_LINES)
            const end = Math.min(allLogs.length - 1, idx + CONTEXT_LINES)
            for (let i = start; i <= end; i++) {
              includedIndices.add(i)
            }
          }

          const sortedIndices = [...includedIndices].sort((a, b) => a - b)
          const result: string[] = []
          for (let i = 0; i < sortedIndices.length; i++) {
            const logIdx = sortedIndices[i]
            if (i > 0 && sortedIndices[i - 1] !== logIdx - 1) {
              result.push('---')
            }
            result.push(allLogs[logIdx])
          }
          allLogs = result
        }

        return count !== undefined ? allLogs.slice(-count) : allLogs
      }

      const clearAllLogs = () => {
        this.browserLogs.clear()
        this.pageLogCursor.clear()
      }

      const getCDPSession = async (options: { page: Page }) => {
        if (options.page.isClosed()) {
          throw new Error('Cannot create CDP session for closed page')
        }
        return await getCDPSessionForPage({ page: options.page })
      }

      const createDebugger = (options: { cdp: ICDPSession }) => new Debugger(options)
      const createEditor = (options: { cdp: ICDPSession }) => new Editor(options)

      const getStylesForLocatorFn = async (options: { locator: any }) => {
        const cdp = await getCDPSession({ page: options.locator.page() })
        return getStylesForLocator({ locator: options.locator, cdp })
      }

      const getReactSourceFn = async (options: { locator: any }) => {
        const cdp = await getCDPSession({ page: options.locator.page() })
        return getReactSource({ locator: options.locator, cdp })
      }

      const getReactComponentInfoFn = async (options: { locator: Locator | ElementHandle }) => {
        const targetPage = await (async (): Promise<Page | null> => {
          if ('page' in options.locator) {
            return options.locator.page()
          }

          return (await options.locator.ownerFrame())?.page() ?? null
        })()
        if (!targetPage) {
          throw new Error('Could not get page from locator')
        }
        const cdp = await getCDPSession({ page: targetPage })
        return getReactComponentInfo({ locator: options.locator, cdp })
      }

      const inspectPinnedElement = async (pageUrl: string, elementExpression: string) => {
        const targetPage = context.pages().findLast((candidate) => candidate.url() === pageUrl)
        if (!targetPage) {
          throw new Error(`No Playwriter tab with url ${pageUrl}. Enable Playwriter on that tab and pin the element again.`)
        }

        this.userState.page = targetPage
        const handle = (await targetPage.evaluateHandle((expression) => {
          return Function(`return (${expression})`)()
        }, elementExpression)).asElement()

        const result = await (async () => {
          if (!handle) {
            return { url: targetPage.url(), outerHTML: null, react: null }
          }
          return {
            url: targetPage.url(),
            outerHTML: await handle.evaluate((el) => el.outerHTML),
            react: await getReactComponentInfoFn({ locator: handle }),
          }
        })()

        console.log(result)
        return result
      }

      const screenshotCollector: ScreenshotResult[] = []
      // Separate collector for images produced by resizeImageForAgent() calls.
      // These get merged into result.images so the CLI can emit them via Kitty Graphics.
      const resizedImageCollector: Array<{ data: string; mimeType: string }> = []

      const resizeImageForAgentFn: typeof resizeImageForAgent = async (options) => {
        const result = await resizeImageForAgent(options)
        resizedImageCollector.push({ data: result.buffer.toString('base64'), mimeType: result.mimeType })
        return result
      }

      const screenshotWithAccessibilityLabelsFn = async (options: { page: Page; interactiveOnly?: boolean }): Promise<void> => {
        const targetPage = resolveSandboxPage({ helper: 'screenshotWithAccessibilityLabels', page: options?.page })
        const { refToLocator } = await screenshotWithAccessibilityLabels({
          ...options,
          outputDir: this.sessionCwd ? path.join(this.sessionCwd, 'tmp') : os.tmpdir(),
          collector: screenshotCollector,
          logger: {
            info: (...args) => {
              this.logger.error('[playwriter]', ...args)
            },
            error: (...args) => {
              this.logger.error('[playwriter]', ...args)
            },
          },
        })
        // Labels show these refs, so refToLocator must resolve them, not an older snapshot's
        this.lastRefToLocator.set(targetPage, refToLocator)
      }

      const self = this
      const ghostCursorController = this.ghostCursorController

      const showGhostCursor = async (options?: ({ page?: Page } & GhostCursorClientOptions)) => {
        const targetPage = resolveSandboxPage({ helper: 'ghostCursor.show', page: options?.page })
        const cursorOptions: GhostCursorClientOptions | undefined = (() => {
          if (!options) {
            return undefined
          }

          const { page: _ignoredPage, ...rest } = options
          return rest
        })()

        await ghostCursorController.show({ page: targetPage, cursorOptions })
      }

      const hideGhostCursor = async (options?: { page?: Page }) => {
        const targetPage = resolveSandboxPage({ helper: 'ghostCursor.hide', page: options?.page })
        await ghostCursorController.hide({ page: targetPage })
      }

      // Screen recording (native Page.startScreenRecording) and RTMP streaming (screencast), see screen-recording.ts
      const captureLogger = {
        log: (...args: unknown[]) => {
          this.logger.log('[playwriter]', ...args)
        },
        error: (...args: unknown[]) => {
          this.logger.error('[playwriter]', ...args)
        },
      }
      const recordingApi = createRecordingApi({
        ghostCursorController,
        logger: captureLogger,
        cwd: self.sessionCwd,
        onWarning: (message) => {
          self.enqueueWarning(message)
        },
        onStart: () => {
          self.recordingStartedAt = Date.now()
          self.executionTimestamps = []
        },
        onFinish: () => {
          self.recordingStartedAt = null
          self.executionTimestamps = []
        },
        getExecutionTimestamps: () => {
          return self.executionTimestamps
        },
      })

      const streamApi = createStreamApi({ logger: captureLogger })

      // Ghost Browser API - creates chrome object that mirrors Ghost Browser's APIs
      // See extension/src/ghost-browser-api.d.ts for full API documentation
      const chromeGhostBrowser = createGhostBrowserChrome(async (namespace, method, args) => {
        // The relay handles 'ghost-browser' on any session; a tab is only the transport.
        const transportPage = context.pages().find((p) => !p.isClosed())
        if (!transportPage) {
          throw new Error('Ghost Browser API needs at least one Playwriter tab. Create one with `state.page = await context.newPage()`.')
        }
        const cdp = await getCDPSession({ page: transportPage })
        const result = await cdp.send('ghost-browser' as any, { namespace, method, args })
        const typed = result as GhostBrowserCommandResult
        if (!typed.success) {
          throw new Error(typed.error || `Ghost Browser API call failed: ${namespace}.${method}`)
        }
        return typed.result
      })


      const sandboxedGetBuiltinModule = (id: string) => {
        if (!ALLOWED_MODULES.has(id)) {
          throw Object.assign(
            new Error(
              `Module "${id}" is not allowed in the sandbox. ` +
                `Only safe Node.js built-ins are permitted: ${[...ALLOWED_MODULES].filter((m) => !m.startsWith('node:')).join(', ')}`,
            ),
            { name: 'ModuleNotAllowedError' },
          )
        }
        if (id === 'fs' || id === 'node:fs') {
          return self.scopedFs
        }
        return process.getBuiltinModule(id)
      }

      const DEFAULT_INSPECT_PROPS = ['overflow-y', 'overflow-x', 'position', 'max-height', 'display', 'flex-direction', 'flex-shrink']
      const INSPECT_ARIA = ['aria-expanded', 'aria-selected', 'aria-hidden', 'aria-disabled', 'aria-checked', 'aria-pressed', 'aria-current']

      const inspect = async (options: { locator: Locator; properties?: string[] }) => {
        const { locator, properties } = options
        const box = await locator.boundingBox()
        const boxStr = box ? `x=${Math.round(box.x)} y=${Math.round(box.y)} w=${Math.round(box.width)} h=${Math.round(box.height)}` : 'not visible'
        const domInfo = await locator.evaluate((el, args) => {
          const cs = window.getComputedStyle(el as any)
          const h = el as any
          const tag = el.tagName.toLowerCase()
          const cls = (el.getAttribute('class') || '').split(/\s+/).filter(Boolean)[0]
          const lines = [
            `Element: ${cls ? tag + '.' + cls : tag}`,
            `Box: ${args.box}`,
            `Children: ${el.children.length}  Text length: ${(el.textContent || '').trim().length}`,
            `Scroll Y: size=${el.scrollHeight} client=${el.clientHeight} overflowing=${el.scrollHeight > el.clientHeight} top=${el.scrollTop}`,
            `Scroll X: size=${el.scrollWidth} client=${el.clientWidth} overflowing=${el.scrollWidth > el.clientWidth} left=${el.scrollLeft}`,
            `Styles: ${args.props.map((p: string) => `${p}=${cs.getPropertyValue(p) || 'unset'}`).join(' ')}`,
          ]
          // Visibility (only non-defaults)
          const vis = [
            cs.opacity !== '1' && `opacity=${cs.opacity}`,
            cs.visibility !== 'visible' && `visibility=${cs.visibility}`,
            cs.pointerEvents !== 'auto' && `pointer-events=${cs.pointerEvents}`,
            !args.hasBox && 'not rendered',
          ].filter(Boolean)
          if (vis.length) lines.push(`Visibility: ${vis.join(' ')}`)
          // Input state (form controls only)
          if (el.matches('input, textarea, select, button, option')) {
            const parts = [
              el.matches('input, textarea, select, option') && `value="${String(h.value).slice(0, 200)}"`,
              el.matches('input') && 'checked' in h && `checked=${h.checked}`,
              h.disabled && 'disabled',
              h.readOnly && 'readOnly',
            ].filter(Boolean)
            if (parts.length) lines.push(`Input: ${parts.join(' ')}`)
          }
          // Aria attributes (only ones that are set)
          const aria = args.aria.map((a: string) => { const v = el.getAttribute(a); return v !== null ? `${a}=${v}` : null }).filter(Boolean)
          if (aria.length) lines.push(`Aria: ${aria.join(' ')}`)
          return lines.join('\n')
        }, { props: properties?.length ? properties : DEFAULT_INSPECT_PROPS, aria: INSPECT_ARIA, box: boxStr, hasBox: !!box })
        return domInfo
      }

      let vmContextObj: any = {
        context,
        browser: this.browser,
        state: this.userState,
        signal: abortController.signal,
        console: customConsole,
        snapshot,
        accessibilitySnapshot: snapshot, // backward compat alias
        inspect,
        refToLocator,
        getCleanHTML: (options: GetCleanHTMLOptions) => {
          if (!options?.locator) {
            throw new Error("getCleanHTML requires { locator }, e.g. getCleanHTML({ locator: state.page }) or getCleanHTML({ locator: state.page.locator('main') }).")
          }
          return getCleanHTML(options)
        },
        getPageMarkdown: (options: GetPageMarkdownOptions) => {
          resolveSandboxPage({ helper: 'getPageMarkdown', page: options?.page })
          return getPageMarkdown(options)
        },
        getLocatorStringForElement,
        getLatestLogs,
        clearAllLogs,
        waitForPageLoad: (options: WaitForPageLoadOptions) => {
          resolveSandboxPage({ helper: 'waitForPageLoad', page: options?.page })
          return waitForPageLoad(options)
        },
        getCDPSession,
        releasePage,
        listAllTabs: () => listAllTabs({ context: vmContextObj.context }),
        createDebugger,
        createEditor,
        getStylesForLocator: getStylesForLocatorFn,
        formatStylesAsText,
        getReactSource: getReactSourceFn,
        getReactComponentInfo: getReactComponentInfoFn,
        inspectPinnedElement,
        screenshotWithAccessibilityLabels: screenshotWithAccessibilityLabelsFn,
        resizeImageForAgent: resizeImageForAgentFn,
        // Backward-compatible alias for resizeImageForAgent
        resizeImage: resizeImageForAgentFn,
        ghostCursor: {
          show: showGhostCursor,
          hide: hideGhostCursor,
        },
        handoff: async (options: HandoffOptions) => {
          const targetId = resolveSandboxPage({ helper: 'handoff', page: options?.page }).targetId()
          if (targetId) {
            this.onHandoff?.({ targetId })
          }
          const { host = '127.0.0.1', port = 19988 } = this.cdpConfig
          // a readable name for the chat link: Chrome, Firefox and macOS resolve *.localhost to loopback
          const isLocal = ['127.0.0.1', 'localhost'].includes(host)
          const relayUrl = isLocal ? `http://playwriter.localhost:${port}` : parseRelayHost(host, port).httpBaseUrl
          const result = await handoff({ ...options, relayUrl })
          this.enqueueHint(
            `Playwriter card shown in the tab, focus unchanged. Send the user this link in chat: opening it brings the tab to the front and scrolls to the step. ${result.link}\n` +
              'Run waitForHandoff in a background shell with a long --timeout. Never block your turn. Verify the page after Done or a navigation that replaces the main document.',
          )
          return result
        },
        waitForHandoff: (options: WaitForHandoffOptions) => {
          resolveSandboxPage({ helper: 'waitForHandoff', page: options?.page })
          return waitForHandoff(options)
        },
        clearHandoff: (options: { page: Page }) => {
          resolveSandboxPage({ helper: 'clearHandoff', page: options?.page })
          return clearHandoff(options)
        },
        openGooglePay: (options: { page: Page; button: Locator }) => {
          resolveSandboxPage({ helper: 'openGooglePay', page: options?.page })
          return openGooglePay(options)
        },
        passkeys: {
          enable: (options: { page: Page }) => {
            const page = resolveSandboxPage({ helper: 'passkeys.enable', page: options?.page })
            // TODO: Patchright stores the page's main context with no world when another client turns Runtime on, so binding calls fail
            if (this.patchright) {
              throw new Error(
                'passkeys.enable does not work in Patchright sessions. Create a new session without --patchright (`playwriter session new`) and run passkeys.enable there.',
              )
            }
            return enablePasskeys({ page, log: (message) => this.logger.log(message) })
          },
        },
        recording: {
          start: recordingApi.start,
          stop: recordingApi.stop,
        },
        stream: {
          start: streamApi.start,
          stop: streamApi.stop,
          status: streamApi.status,
        },
        cloud: this.enableCloudScope
          ? createCloudScope({ auth: this.cloudAuth })
          : undefined,
        createDemoVideo,
        resetPlaywright: async () => {
          const { context: newContext } = await self.resetInternal()
          vmContextObj.context = newContext
          vmContextObj.browser = self.browser
          vmContextObj.state = self.userState
          return { context: newContext }
        },
        require: this.sandboxedRequire,
        // Restricted alternative to native import() for allowlisted built-ins.
        importModule: (specifier: string) => {
          if (!ALLOWED_MODULES.has(specifier)) {
            throw Object.assign(
              new Error(
                `Module "${specifier}" is not allowed in the sandbox. ` +
                  `Only safe Node.js built-ins are permitted: ${[...ALLOWED_MODULES].filter((m) => !m.startsWith('node:')).join(', ')}`,
              ),
              { name: 'ModuleNotAllowedError' },
            )
          }
          if (specifier === 'fs' || specifier === 'node:fs') {
            return Promise.resolve(this.scopedFs)
          }
          return import(specifier)
        },
        // Ghost Browser API - only works in Ghost Browser, mirrors chrome.ghostPublicAPI etc
        chrome: chromeGhostBrowser,
        ...usefulGlobals,
        ...this.sandboxTimerGlobals,
        // Expose process with safety overrides:
        // - cwd() returns the session's cwd instead of the relay server's cwd
        // - exit() is blocked to prevent killing the relay server
        // - chdir() is blocked to prevent affecting other sessions
        // - getBuiltinModule() is blocked because it bypasses ALLOWED_MODULES (issue #105)
        //   Uses getOwnPropertyDescriptor trap too, otherwise
        //   Object.getOwnPropertyDescriptor(process, 'getBuiltinModule').value() bypasses get trap
        process: new Proxy(process, {
          get(target, prop, receiver) {
            if (prop === 'cwd') return () => self.sessionCwd || os.tmpdir()
            if (prop === 'exit') return () => { throw new Error('process.exit() is not allowed in the sandbox') }
            if (prop === 'chdir') return () => { throw new Error('process.chdir() is not allowed in the sandbox, use a new session with a different cwd instead') }
            if (prop === 'getBuiltinModule') return sandboxedGetBuiltinModule
            return Reflect.get(target, prop, receiver)
          },
          // Prevent Object.getOwnPropertyDescriptor(process, 'getBuiltinModule').value()
          // from bypassing the Proxy get trap
          getOwnPropertyDescriptor(target, prop) {
            const desc = Object.getOwnPropertyDescriptor(target, prop)
            if (!desc) return desc
            if (prop === 'getBuiltinModule') {
              return { ...desc, value: sandboxedGetBuiltinModule }
            }
            return desc
          },
        }),
      }

      const vmContext = vm.createContext(vmContextObj)
      // No default page: reading `page` throws so agents pick or create their own tab.
      // Defined inside the context because vm swallows errors thrown by host-side sandbox getters
      // (the global would just read as "page is not defined").
      vm.runInContext(
        `Object.defineProperty(globalThis, 'page', { get() { throw new Error(${JSON.stringify(PAGE_GLOBAL_REMOVED_ERROR)}) } })`,
        vmContext,
      )
      const sandboxEntryPath = path.join(this.sessionCwd || os.tmpdir(), SANDBOX_FILENAME)
      const autoReturnExpr = getAutoReturnExpression(code)
      const wrappedCode = autoReturnExpr !== null
        ? `(async () => { return await (${autoReturnExpr}) })()`
        : `(async () => { ${code} })()`
      const hasExplicitReturn = autoReturnExpr !== null || /\breturn\b/.test(code)
      // Native imports use normal Node permissions and resolve from the session cwd.
      const script = new vm.Script(wrappedCode, {
        filename: sandboxEntryPath,
        importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
      })

      // Track execution timestamps relative to recording start (seconds).
      // Used to identify idle gaps that can be sped up in demo videos.
      // Captured before execution so we can record timing even if it throws.
      const recordingStartSnapshot = this.recordingStartedAt
      const execStartSec = recordingStartSnapshot !== null
        ? (Date.now() - recordingStartSnapshot) / 1000
        : -1

      scriptStartedAt = Date.now()
      this.navigatedPages = new Set()
      this.fixedWaitMs = 0
      const result = await (async () => {
        let timer: ReturnType<typeof setTimeout> | undefined
        let onCallerAbort: (() => void) | undefined
        try {
          const chromium = await getChromium({ patchright: this.patchright })
          // Runs in this executor's async context, so a forgotten await becomes a warning in this session.
          const runScript = () =>
            runAsFaultOwner({ owner: this, run: () => script.runInContext(vmContext, { timeout, displayErrors: true }) })
          return await Promise.race([
            chromium.runWithAbortSignal(abortController.signal, runScript),
            new Promise((_, reject) => {
              // The race does not stop the script. Abort it so its running and later Playwright calls fail.
              const stop = (error: Error) => {
                abortController.abort(error)
                reject(error)
              }
              timer = setTimeout(() => {
                stop(new CodeExecutionTimeoutError(timeout))
              }, timeout)
              onCallerAbort = () => {
                stop(new ExecuteCancelledError())
              }
              signal?.addEventListener('abort', onCallerAbort, { once: true })
            }),
          ])
        } finally {
          clearTimeout(timer)
          if (onCallerAbort) {
            signal?.removeEventListener('abort', onCallerAbort)
          }
          // Record timestamp even on error — the execution still occupied real time
          // that should not be sped up in the demo video.
          // Compare against snapshot to avoid cross-session contamination if
          // recording was stopped and restarted inside the same execute() call.
          if (recordingStartSnapshot !== null && execStartSec >= 0 && this.recordingStartedAt === recordingStartSnapshot) {
            const execEndSec = (Date.now() - recordingStartSnapshot) / 1000
            this.executionTimestamps.push({ start: execStartSec, end: execEndSec })
          }
        }
      })()

      let returnText = ''
      // Only show return value if user explicitly used return
      if (hasExplicitReturn) {
        const resolvedResult = isPromise(result) ? await result : result
        // Auto-returned Playwright handles (Response, Page, Browser, Request,
        // Frame, etc.) are silently skipped — they're programmatic references,
        // not useful display data. Users can `console.log(response)` or
        // return specific fields (`return response.url()`) to see values.
        // See issue #82.
        if (resolvedResult !== undefined && !isPlaywrightChannelOwner(resolvedResult)) {
          const formatted = formatValue(resolvedResult)
          if (formatted.trim()) {
            returnText = `[return value] ${formatted}\n`
          }
        }
      }

      if (this.fixedWaitMs > FIXED_WAIT_WARNING_MS) {
        this.enqueueWarning(
          `waitForTimeout() calls add up to ${(this.fixedWaitMs / 1000).toFixed(1)}s in this call. Wait for the content instead: ` +
            'page.waitForFunction(() => /€\\s?\\d/.test(document.body.innerText)), locator.waitFor(), ' +
            'or Promise.all([page.waitForResponse(...), button.click()]).',
        )
      }
      for (const { host, tabs } of crowdedSites({ urls: [...this.navigatedPages].map((page) => page.url()) })) {
        this.enqueueWarning(
          `This call loaded ${host} in ${tabs} tabs. Sites with bot detection flag bursts of tabs and can block the user's account. ` +
            `Reuse one tab and load pages one at a time, at most ${MAX_TABS_PER_SITE} tabs per site.`,
        )
      }
      await this.restoreStatePages(context, false)
      await this.reportBotChallenges({ pages: this.navigatedPages, deadline: challengeDeadline(), signal })
      const responseText = boundExecuteOutput({
        before: this.flushOutputForScope(outputScope) + formatConsoleLogs({ logs: consoleLogs }),
        after: returnText,
      })
      const finalText = responseText.trim() || 'Code executed successfully (no output)'

      const images = [
        ...screenshotCollector.map((s) => ({ data: s.base64, mimeType: s.mimeType })),
        ...resizedImageCollector,
      ]
      const screenshots: ExecuteScreenshot[] = screenshotCollector.map((s) => ({
        path: s.path,
        base64: s.base64,
        mimeType: s.mimeType,
        snapshot: s.snapshot,
        labelCount: s.labelCount,
      }))

      return { text: finalText, images, screenshots, isError: false }
    } catch (error: any) {
      const errorStack = error.stack || error.message
      const isExecutionTimeout =
        error instanceof CodeExecutionTimeoutError || error?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT'
      const isTimeoutError =
        isExecutionTimeout ||
        error instanceof ExecuteCancelledError ||
        error?.name === 'TimeoutError' ||
        error?.name === 'AbortError'

      this.logger.error('Error in execute:', errorStack)

      // A failed action often means a challenge appeared, also without a navigation, so check state pages too.
      if (this.navigatedPages && !(error instanceof ExecuteCancelledError)) {
        const statePages = Object.values(this.userState).filter((value) => this.pagesWithListeners.has(value))
        await this.reportBotChallenges({
          pages: new Set([...this.navigatedPages, ...statePages]),
          // The call already failed, often by timing out behind a captcha: allow one probe even with no time left.
          deadline: Math.max(challengeDeadline(), Date.now() + PROBE_TIMEOUT_MS),
          signal,
        })
      }

      const logsText = formatConsoleLogs({ logs: consoleLogs, title: 'Console output (before error)' })
      if (this.context) await this.restoreStatePages(this.context, false)
      const outputText = this.flushOutputForScope(outputScope)

      // Cloud sessions: disconnection errors mean the VM expired or was destroyed.
      // Give a clear actionable message instead of a generic "call reset" hint.
      const isDisconnect = error instanceof Error && isDisconnectionError(error)
      const resetHint = (() => {
        const message = error instanceof Error ? error.message : String(error)
        if (/\b(?:Target|Page) crashed\b/i.test(message)) {
          return '\n\n[HINT: This tab crashed. Create a new tab with context.newPage(), replace the crashed reference in state, and navigate to the intended URL. Do not reset the session or repeat the last script: first check whether its actions completed.]'
        }
        if (/Target page, context or browser has been closed/i.test(message) && this.browser?.isConnected()) {
          return '\n\n[HINT: This page reference is closed, but the browser is connected. Select an open page from context.pages() or create one with context.newPage(), then replace the closed reference in state. Do not reset the whole session.]'
        }
        if (/net::ERR_/i.test(message)) {
          return '\n\n[HINT: Navigation failed. Check page.url() and the network error before retrying. Do not reset the session or replay a script that may have submitted a form or changed data.]'
        }
        if (this.disconnectedAt) return '\n\n[HINT: Chrome disconnected. Check the tab on the next call before repeating any action. Do not reset the session.]'
        if (isTimeoutError) return ''
        if (this.cloudSession && isDisconnect) {
          return `\n\n[Cloud browser expired or disconnected. Create a new session with: playwriter session new --browser cloud]`
        }
        return '\n\n[HINT: If this is an internal Playwright error, page/browser closed, or connection issue, call reset to reconnect.]'
      })()

      // timeout stacks are internal noise (Promise.race / setTimeout); only show the message
      const errorText = isTimeoutError ? error.message : errorStack
      return {
        text: boundExecuteOutput({
          before: outputText + logsText,
          after: `\nError executing code: ${errorText}${resetHint}`,
        }),
        images: [],
        screenshots: [],
        isError: true,
      }
    } finally {
      this.navigatedPages = null
    }
  }

  private async reportBotChallenges({
    pages,
    deadline,
    signal,
  }: {
    pages: Set<Page> | null
    deadline: number
    signal?: AbortSignal
  }) {
    if (!pages || pages.size === 0) {
      return
    }
    const outcomes = await Promise.all(
      [...pages].map((page) => {
        return detectChallenge({ page, deadline, signal }).catch(() => undefined)
      }),
    )
    for (const outcome of outcomes) {
      if (!outcome) {
        continue
      }
      this.logger.log(`[Executor] Bot challenge ${outcome.status}: ${outcome.vendor} ${outcome.kind} after ${outcome.waitedMs}ms`)
      const warning = challengeWarning(outcome)
      if (warning) {
        this.enqueueWarning(warning)
      }
    }
  }

  dispose(): Promise<void> {
    if (this.disposePromise) {
      return this.disposePromise
    }

    this.disposing = true
    this.disposePromise = this.runExclusive({
      allowDuringDispose: true,
      operation: async () => {
        if (this.isHeadlessMode()) {
          await this.closeHeadlessContext()
        } else {
          await this.browser?.close().catch((error) => {
            this.logger.error('Error disconnecting deleted session:', error)
          })
          this.clearConnectionState()
        }
        this.clearExecutionState()
      },
    })
    return this.disposePromise
  }

  /** Get keys of user-defined state */
  getStateKeys(): string[] {
    return Object.keys(this.userState)
  }

  getSessionMetadata(): SessionMetadata {
    return this.sessionMetadata
  }

  getSessionInfo({ id }: { id: string }): SessionInfo {
    return {
      id,
      stateKeys: this.getStateKeys(),
      extensionId: this.sessionMetadata.extensionId,
      browser: this.sessionMetadata.browser,
      profile: this.sessionMetadata.profile,
      cwd: this.sessionCwd,
      tabGroup: this.cdpConfig.tabGroup || null,
      tabGroupColor: this.cdpConfig.tabGroupColor || null,
      patchright: this.patchright,
    }
  }

  getTabGroup(): string | null {
    return this.cdpConfig.tabGroup || null
  }

  getTabGroupColor(): TabGroupColor | null {
    return this.cdpConfig.tabGroupColor || null
  }

  /** Change the tab group future connections/tabs of this session use.
   *  Existing relay clients are updated separately via updateClientsTabGroup.
   *  Absent fields keep their current value. */
  setTabGroupConfig({ tabGroup, tabGroupColor }: { tabGroup?: string; tabGroupColor?: TabGroupColor }): void {
    this.cdpConfig = {
      ...this.cdpConfig,
      tabGroup: tabGroup ?? this.cdpConfig.tabGroup,
      tabGroupColor: tabGroupColor ?? this.cdpConfig.tabGroupColor,
    }
  }
}

/**
 * Session manager for multiple executors, keyed by session ID.
 */
export class ExecutorManager {
  private executors = new Map<string, PlaywrightExecutor>()
  private cdpConfig: CdpConfig | ((sessionId: string) => CdpConfig)
  private logger: ExecutorLogger
  private onHandoff?: ExecutorOptions['onHandoff']

  constructor(options: {
    cdpConfig: CdpConfig | ((sessionId: string) => CdpConfig)
    logger?: ExecutorLogger
    onHandoff?: ExecutorOptions['onHandoff']
  }) {
    this.cdpConfig = options.cdpConfig
    this.logger = options.logger || { log: console.log, error: console.error }
    this.onHandoff = options.onHandoff
  }

  getExecutor(options: {
    sessionId: string
    cwd?: string
    sessionMetadata?: SessionMetadata
    /** Override cdpConfig for this session (e.g. direct CDP connection) */
    cdpConfig?: CdpConfig
    /** Tab group title new tabs of this session join (extension mode only) */
    tabGroup?: string
    /** Explicit tab group color (extension mode only) */
    tabGroupColor?: TabGroupColor
    /** Cloud session info (set when connecting to a Browser Use VM) */
    cloudSession?: CloudSessionInfo
    /** Expose local-to-cloud cookie transfer in the execution scope */
    enableCloudScope?: boolean
    /** Cloud API credentials kept outside the execution scope */
    cloudAuth?: CloudAuth
    /** Connect with Patchright instead of Playwright */
    patchright?: boolean
  }): PlaywrightExecutor {
    const { sessionId, cwd, sessionMetadata } = options
    let executor = this.executors.get(sessionId)
    if (!executor) {
      const cdpConfig = (() => {
        // Per-session override takes priority (used for direct CDP sessions)
        if (options.cdpConfig) {
          return options.cdpConfig
        }
        const baseConfig: CdpConfig = {
          ...(typeof this.cdpConfig === 'function' ? this.cdpConfig(sessionId) : this.cdpConfig),
          sessionId,
          tabGroup: options.tabGroup || undefined,
          tabGroupColor: options.tabGroupColor || undefined,
        }
        if (sessionMetadata?.extensionId) {
          return { ...baseConfig, extensionId: sessionMetadata.extensionId }
        }
        return baseConfig
      })()
      executor = new PlaywrightExecutor({
        cdpConfig,
        sessionMetadata,
        logger: this.logger,
        cwd,
        cloudSession: options.cloudSession,
        enableCloudScope: options.enableCloudScope,
        cloudAuth: options.cloudAuth,
        patchright: options.patchright,
        onHandoff: this.onHandoff,
      })
      this.executors.set(sessionId, executor)
    }
    return executor
  }

  async deleteExecutor(sessionId: string): Promise<boolean> {
    const executor = this.executors.get(sessionId)
    if (!executor) {
      return false
    }
    this.executors.delete(sessionId)
    await executor.dispose()
    return true
  }

  /** Delete headless sessions idle longer than idleTimeoutMs. The shared headless
   *  Chrome closes with the last headless session. Returns the deleted session IDs. */
  async deleteIdleHeadlessSessions({ idleTimeoutMs }: { idleTimeoutMs: number }): Promise<string[]> {
    const deleted: string[] = []
    for (const [sessionId, executor] of [...this.executors]) {
      // Re-check per session: deleting earlier ones awaits, and new executes may start meanwhile
      if (!executor.isHeadlessMode() || executor.idleMs() <= idleTimeoutMs) {
        continue
      }
      if (await this.deleteExecutor(sessionId)) {
        deleted.push(sessionId)
      }
    }
    return deleted
  }

  async disposeAll(): Promise<void> {
    const executors = [...this.executors.values()]
    this.executors.clear()
    await Promise.all(
      executors.map((executor) => {
        return executor.dispose()
      }),
    )
  }

  getSession(sessionId: string): PlaywrightExecutor | null {
    return this.executors.get(sessionId) || null
  }

  listSessions(): SessionInfo[] {
    return [...this.executors.entries()].map(([id, executor]) => {
      return executor.getSessionInfo({ id })
    })
  }
}
