import fs from 'node:fs'
import { LOG_CDP_FILE_PATH, PRIVATE_FILE_MODE, preparePrivateLogFile, redactRemoteControlSecrets } from './utils.js'

export type CdpLogEntry = {
  timestamp: string
  direction: 'from-playwright' | 'to-playwright' | 'from-extension' | 'to-extension'
  clientId?: string
  source?: 'extension' | 'server'
  message: unknown
}

export type CdpLogger = {
  log(entry: CdpLogEntry): void
  /** Wait for all pending writes (and any in-flight rotation) to complete */
  flush(): Promise<void>
  logFilePath: string
}

const DEFAULT_MAX_STRING_LENGTH = 2000
const DEFAULT_MAX_ENTRIES = 10_000
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024 // 10 MiB
const DEFAULT_MAX_ENTRY_BYTES = 32 * 1024 // 32 KiB
const MIN_ENTRY_BYTES = 512
const EXCLUDED_METHODS = new Set(['Page.screencastFrame'])
// Session secrets in headers and cookie results. Header names keep their case, so compare lowercased.
const REDACTED_KEYS = new Set(['cookie', 'set-cookie', 'authorization', 'proxy-authorization', 'cookies', 'headerstext'])
// Reused sentinel to abort JSON.stringify traversal immediately without allocating a stack trace
const BUDGET_EXCEEDED = Symbol('cdp-log-budget-exceeded')

export function isCdpLogEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.PLAYWRITER_CDP_LOG?.toLowerCase()
  return value !== '0' && value !== 'false'
}

function truncateString(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value
  }
  const truncatedCount = value.length - maxLength
  return `${value.slice(0, maxLength)}…[truncated ${truncatedCount} chars]`
}

function sanitizeString(value: string, maxLength: number): string {
  return truncateString(redactRemoteControlSecrets(value), maxLength)
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined
}

function createTruncatingReplacer({
  maxStringLength,
  maxEntryBytes,
}: {
  maxStringLength: number
  maxEntryBytes: number
}) {
  const seen = new WeakSet<object>()
  let budget = maxEntryBytes
  const charge = (bytes: number) => {
    budget -= bytes
    if (budget < 0) {
      throw BUDGET_EXCEEDED
    }
  }
  return (key: string, value: unknown) => {
    charge(key.length + 4)
    if (REDACTED_KEYS.has(key.toLowerCase())) {
      charge(12)
      return '[redacted]'
    }
    if (typeof value === 'string') {
      const sanitized = sanitizeString(value, maxStringLength)
      charge(sanitized.length + 2)
      return sanitized
    }
    if (typeof value === 'object' && value !== null) {
      if (seen.has(value)) {
        charge(12)
        return '[Circular]'
      }
      seen.add(value)
      charge(2)
      return value
    }
    charge(8)
    return value
  }
}

function buildTruncatedLine({ entry, maxStringLength }: { entry: CdpLogEntry; maxStringLength: number }): string {
  const msg = asRecord(entry.message)
  const id = typeof msg?.id === 'number' || typeof msg?.id === 'string' ? msg.id : undefined
  const shortString = (value: unknown) =>
    typeof value === 'string' ? sanitizeString(value, maxStringLength) : undefined
  return JSON.stringify({
    timestamp: entry.timestamp,
    direction: entry.direction,
    clientId: shortString(entry.clientId),
    source: entry.source,
    message: {
      id,
      method: shortString(msg?.method),
      sessionId: shortString(msg?.sessionId),
      truncated: true,
    },
  })
}

function serializeEntry({
  entry,
  maxStringLength,
  maxEntryBytes,
}: {
  entry: CdpLogEntry
  maxStringLength: number
  maxEntryBytes: number
}): string | undefined {
  try {
    const replacer = createTruncatingReplacer({ maxStringLength, maxEntryBytes })
    return JSON.stringify(entry, replacer)
  } catch (err) {
    if (err === BUDGET_EXCEEDED) {
      return buildTruncatedLine({ entry, maxStringLength })
    }
    // Never let logging errors break relay message forwarding
    return undefined
  }
}

function resolveLimits({
  maxStringLength,
  maxEntries,
  maxBytes,
  maxEntryBytes,
}: {
  maxStringLength?: number
  maxEntries?: number
  maxBytes?: number
  maxEntryBytes?: number
}) {
  const pick = (value: number | undefined, env: string | undefined, fallback: number, min = 2): number => {
    const parsed = [value, env]
      .filter((raw): raw is number | string => raw !== undefined && (typeof raw !== 'string' || raw.trim() !== ''))
      .map(Number)
      .find((num) => Number.isFinite(num) && num >= min)
    return parsed !== undefined ? Math.floor(parsed) : fallback
  }

  const resolvedMaxEntries = pick(maxEntries, process.env.PLAYWRITER_CDP_LOG_MAX_ENTRIES, DEFAULT_MAX_ENTRIES)
  const resolvedMaxBytes = pick(maxBytes, process.env.PLAYWRITER_CDP_LOG_MAX_BYTES, DEFAULT_MAX_BYTES, MIN_ENTRY_BYTES)
  return {
    maxStringLength: pick(
      maxStringLength,
      process.env.PLAYWRITER_CDP_LOG_MAX_STRING_LENGTH,
      DEFAULT_MAX_STRING_LENGTH,
      0,
    ),
    maxEntries: resolvedMaxEntries,
    maxBytes: resolvedMaxBytes,
    maxEntryBytes: Math.min(
      pick(maxEntryBytes, process.env.PLAYWRITER_CDP_LOG_MAX_ENTRY_BYTES, DEFAULT_MAX_ENTRY_BYTES, MIN_ENTRY_BYTES),
      resolvedMaxBytes,
    ),
    // Keep half the entries/bytes after rotation so we don't rotate on every write
    keepEntries: Math.floor(resolvedMaxEntries / 2),
    keepBytes: Math.floor(resolvedMaxBytes / 2),
  }
}

function keepRecentLines({ lines, maxEntries, maxBytes }: { lines: string[]; maxEntries: number; maxBytes: number }): {
  lines: string[]
  bytes: number
} {
  const candidates = lines.slice(-maxEntries)
  let bytes = 0
  const firstDropped = candidates.findLastIndex((line) => {
    const lineBytes = Buffer.byteLength(line, 'utf-8') + 1
    if (bytes > 0 && bytes + lineBytes > maxBytes) {
      return true
    }
    bytes += lineBytes
    return false
  })
  return { lines: candidates.slice(firstDropped + 1), bytes }
}

export function createCdpLogger({
  logFilePath,
  maxStringLength,
  maxEntries,
  maxBytes,
  maxEntryBytes,
  enabled,
}: {
  logFilePath?: string
  maxStringLength?: number
  maxEntries?: number
  maxBytes?: number
  maxEntryBytes?: number
  enabled?: boolean
} = {}): CdpLogger {
  const resolvedLogFilePath = logFilePath || LOG_CDP_FILE_PATH
  if (!(enabled ?? isCdpLogEnabled())) {
    return {
      log: () => {},
      flush: async () => {},
      logFilePath: resolvedLogFilePath,
    }
  }

  preparePrivateLogFile(resolvedLogFilePath)

  let queue: Promise<void> = Promise.resolve()
  let lineCount = 0
  let byteCount = 0
  const limits = resolveLimits({ maxStringLength, maxEntries, maxBytes, maxEntryBytes })

  // Batch buffer: accumulate lines and flush periodically to reduce disk I/O.
  // Without batching, high-frequency CDP events cause thousands of appendFile
  // calls per second. See: https://github.com/remorses/playwriter/issues/96
  const FLUSH_INTERVAL_MS = 500
  let buffer: string[] = []
  let flushTimer: ReturnType<typeof setInterval> | undefined

  // Atomic rotation: write to temp file then rename to avoid corruption on crash
  const rotate = async (): Promise<void> => {
    try {
      const content = await fs.promises.readFile(resolvedLogFilePath, 'utf-8')
      const kept = keepRecentLines({
        lines: content.split('\n').filter(Boolean),
        maxEntries: limits.keepEntries,
        maxBytes: limits.keepBytes,
      })
      const tmpPath = `${resolvedLogFilePath}.tmp`
      const nextContent = kept.lines.length > 0 ? kept.lines.join('\n') + '\n' : ''
      await fs.promises.writeFile(tmpPath, nextContent, { mode: PRIVATE_FILE_MODE })
      await fs.promises.rename(tmpPath, resolvedLogFilePath)
      lineCount = kept.lines.length
      byteCount = kept.bytes
    } catch {
      // If rotation fails (disk error, permissions), keep logging without rotation.
      // Counters stay high so rotation will be retried on next write.
    }
  }

  const flushBuffer = async (): Promise<void> => {
    if (buffer.length === 0) {
      return
    }
    const lines = buffer
    buffer = []
    const chunk = lines.join('\n') + '\n'
    // Best effort: a deleted log folder or a full disk must not reject the queue, or logging stops for good
    const written = await fs.promises.appendFile(resolvedLogFilePath, chunk, { mode: PRIVATE_FILE_MODE }).then(
      () => true,
      () => false,
    )
    if (!written) {
      return
    }
    lineCount += lines.length
    byteCount += Buffer.byteLength(chunk, 'utf-8')
    if (lineCount > limits.maxEntries || byteCount > limits.maxBytes) {
      await rotate()
    }
  }

  const log = (entry: CdpLogEntry): void => {
    const method = asRecord(entry.message)?.method
    if (typeof method === 'string' && EXCLUDED_METHODS.has(method)) {
      return
    }
    const line = serializeEntry({
      entry,
      maxStringLength: limits.maxStringLength,
      maxEntryBytes: limits.maxEntryBytes,
    })
    if (!line) {
      return
    }
    buffer.push(line)
    if (!flushTimer) {
      flushTimer = setInterval(() => {
        queue = queue.then(flushBuffer)
      }, FLUSH_INTERVAL_MS)
      flushTimer.unref()
    }
  }

  const flush = async (): Promise<void> => {
    if (flushTimer) {
      clearInterval(flushTimer)
      flushTimer = undefined
    }
    queue = queue.then(flushBuffer)
    await queue
  }

  return {
    log,
    flush,
    logFilePath: resolvedLogFilePath,
  }
}
