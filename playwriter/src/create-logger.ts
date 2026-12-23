import fs from 'node:fs'
import stripAnsi from 'strip-ansi'
import { formatLogValue, type LogMode } from './log-privacy.js'
import { LOG_FILE_PATH, LOG_MODE, PRIVATE_FILE_MODE, preparePrivateLogFile, redactRemoteControlSecrets } from './utils.js'

export type Logger = {
  /**
   * `message` is written as is. Pass anything that can hold script code, page content, typed text or an
   * error as `data`: the default log mode writes only its outline.
   *
   * WAIVER(no contents in `message`): nothing stops a caller from interpolating contents into `message`.
   * A closed set of typed log events would, but it means rewriting every log call. Debt, removed by that set.
   */
  log(message: string, ...data: unknown[]): Promise<void>
  error(message: string, ...data: unknown[]): Promise<void>
  /** Flush buffered log lines to disk */
  flush(): Promise<void>
  /** Flush buffered log lines synchronously. Use in fatal and exit handlers. */
  flushSync(): void
  logFilePath: string
}

/** The log moves to `<path>.1` on start and when it grows past this size. */
const MAX_LOG_BYTES = 20 * 1024 * 1024

function rotateLogFile(filePath: string) {
  try {
    fs.renameSync(filePath, `${filePath}.1`)
    // Older versions wrote logs as 0644
    fs.chmodSync(`${filePath}.1`, PRIVATE_FILE_MODE)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error
    }
  }
}

function createDisabledLogger(logFilePath: string): Logger {
  const ignore = async (): Promise<void> => {}
  return { log: ignore, error: ignore, flush: ignore, flushSync: () => {}, logFilePath }
}

export function createFileLogger({
  logFilePath,
  mode = LOG_MODE,
}: { logFilePath?: string; mode?: LogMode } = {}): Logger {
  const resolvedLogFilePath = logFilePath || LOG_FILE_PATH
  if (mode === 'off') {
    return createDisabledLogger(resolvedLogFilePath)
  }
  // Keep the previous run's log: the CLI restarts a crashed relay, and the crash line must survive.
  rotateLogFile(resolvedLogFilePath)
  preparePrivateLogFile(resolvedLogFilePath)
  let bytesWritten = 0

  let queue: Promise<void> = Promise.resolve()

  // Batch buffer: accumulate log lines and flush periodically to reduce disk I/O
  // under high CDP event throughput. See: https://github.com/remorses/playwriter/issues/96
  const FLUSH_INTERVAL_MS = 500
  let buffer: string[] = []
  let flushTimer: ReturnType<typeof setInterval> | undefined

  /** Take the buffered lines as one chunk, rotating the file first if the chunk would pass the cap. */
  const takeChunk = (): string | undefined => {
    if (buffer.length === 0) {
      return undefined
    }
    const chunk = buffer.join('\n') + '\n'
    buffer = []
    const chunkBytes = Buffer.byteLength(chunk)
    if (bytesWritten > 0 && bytesWritten + chunkBytes > MAX_LOG_BYTES) {
      rotateLogFile(resolvedLogFilePath)
      bytesWritten = 0
    }
    bytesWritten += chunkBytes
    return chunk
  }

  // Sync append: an async write in flight would be lost on process.exit, and could race with rotation.
  const flushBuffer = async (): Promise<void> => {
    flushSync()
  }

  const log = (message: string, ...data: unknown[]): Promise<void> => {
    const values = data.map((value) => formatLogValue({ value, mode }))
    const line = [message, ...values].map(redactRemoteControlSecrets).join(' ')
    buffer.push(stripAnsi(line))
    if (!flushTimer) {
      flushTimer = setInterval(() => {
        queue = queue.then(flushBuffer)
      }, FLUSH_INTERVAL_MS)
      flushTimer.unref()
    }
    return queue
  }

  const flush = async (): Promise<void> => {
    if (flushTimer) {
      clearInterval(flushTimer)
      flushTimer = undefined
    }
    queue = queue.then(flushBuffer)
    await queue
  }

  const flushSync = (): void => {
    const chunk = takeChunk()
    if (chunk) {
      fs.appendFileSync(resolvedLogFilePath, chunk, { mode: PRIVATE_FILE_MODE })
    }
  }

  return {
    log,
    error: log,
    flush,
    flushSync,
    logFilePath: resolvedLogFilePath,
  }
}
