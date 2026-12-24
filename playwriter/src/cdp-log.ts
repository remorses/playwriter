import fs from 'node:fs'
import {
  logMode,
  LOG_CDP_FILE_PATH,
  PRIVATE_FILE_MODE,
  preparePrivateLogFile,
  redactRemoteControlSecrets,
} from './utils.js'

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
const REDACTED_KEYS = new Set([
  'cookie',
  'set-cookie',
  'authorization',
  'proxy-authorization',
  'cookies',
  'headerstext',
])
// Reused sentinel to abort JSON.stringify traversal immediately without allocating a stack trace
const BUDGET_EXCEEDED = Symbol('cdp-log-budget-exceeded')

export function isCdpLogEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.PLAYWRITER_CDP_LOG?.toLowerCase()
  return logMode() !== 'off' && value !== '0' && value !== 'false'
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
      if (value.length > maxEntryBytes) throw BUDGET_EXCEEDED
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

// Do not inspect payloads, extension log arguments, client names or arbitrary session ids.
function outline(entry: CdpLogEntry, truncated = false) {
  const msg = asRecord(entry.message)
  const id = typeof msg?.id === 'number' ? msg.id : undefined
  const method =
    typeof msg?.method === 'string' &&
    msg.method.length <= 100 &&
    /^[A-Z][a-zA-Z]+\.[a-z][a-zA-Z0-9]+$/.test(msg.method)
      ? msg.method
      : undefined
  return {
    timestamp: entry.timestamp,
    direction: entry.direction,
    source: entry.source,
    message: { id, method, truncated: truncated || undefined },
  }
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
    const line = JSON.stringify(entry, replacer)
    if (Buffer.byteLength(line) + 1 <= maxEntryBytes) return line
    throw BUDGET_EXCEEDED
  } catch (err) {
    if (err === BUDGET_EXCEEDED) {
      const fallback = JSON.stringify(outline(entry, true))
      if (Buffer.byteLength(fallback) + 1 <= maxEntryBytes) return fallback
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
  mode = logMode(),
}: {
  logFilePath?: string
  maxStringLength?: number
  maxEntries?: number
  maxBytes?: number
  maxEntryBytes?: number
  mode?: 'outline' | 'off' | 'full'
} = {}): CdpLogger {
  const resolvedLogFilePath = logFilePath || LOG_CDP_FILE_PATH
  if (mode === 'off' || !isCdpLogEnabled()) {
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

  let bufferedBytes = 0
  let dropped = false
  const flushBuffer = async (): Promise<void> => {
    if (!buffer.length) return
    const rotate = dropped
    dropped = false
    const lines = buffer
    const bytes = bufferedBytes
    buffer = []
    bufferedBytes = 0
    try {
      if (rotate || lineCount + lines.length > limits.maxEntries || byteCount + bytes > limits.maxBytes) {
        const previous = await fs.promises.readFile(resolvedLogFilePath, 'utf8')
        const kept = keepRecentLines({
          lines: previous.split('\n').filter(Boolean).concat(lines),
          maxEntries: limits.keepEntries,
          maxBytes: limits.keepBytes,
        })
        const tmpPath = resolvedLogFilePath + '.tmp'
        await fs.promises.writeFile(tmpPath, kept.lines.join('\n') + '\n', { mode: PRIVATE_FILE_MODE })
        await fs.promises.rename(tmpPath, resolvedLogFilePath)
        lineCount = kept.lines.length
        byteCount = kept.bytes
        return
      }
      await fs.promises.appendFile(resolvedLogFilePath, lines.join('\n') + '\n', { mode: PRIVATE_FILE_MODE })
      lineCount += lines.length
      byteCount += bytes
    } catch {
      // A full disk or deleted log directory must not stop forwarding.
    }
  }

  const log = (entry: CdpLogEntry): void => {
    const method = asRecord(entry.message)?.method
    if (typeof method === 'string' && EXCLUDED_METHODS.has(method)) {
      return
    }
    const line = serializeEntry({
      entry: mode === 'full' ? entry : outline(entry),
      maxStringLength: limits.maxStringLength,
      maxEntryBytes: limits.maxEntryBytes,
    })
    if (!line) {
      return
    }
    buffer.push(line)
    bufferedBytes += Buffer.byteLength(line) + 1
    if (bufferedBytes > limits.maxBytes || buffer.length > limits.maxEntries) {
      const kept = keepRecentLines({ lines: buffer, maxEntries: limits.keepEntries, maxBytes: limits.keepBytes })
      dropped = true
      buffer = kept.lines
      bufferedBytes = kept.bytes
    }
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
