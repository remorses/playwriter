/**
 * Decides what the relay may write to its log files.
 *
 * Scripts, typed text, URLs, page content and error messages can hold secrets, so by default the logs get
 * only an outline of them: sizes, error codes and stack frames. PLAYWRITER_LOG=full keeps the contents
 * for a debugging run, and PLAYWRITER_LOG=off writes no log files.
 */

import util from 'node:util'

const LOG_MODES = ['outline', 'full', 'off'] as const

export type LogMode = (typeof LOG_MODES)[number]

export function parseLogMode(value: string | undefined): LogMode {
  if (!value) {
    return 'outline'
  }
  const mode = LOG_MODES.find((candidate) => {
    return candidate === value
  })
  if (!mode) {
    throw new Error(`Invalid PLAYWRITER_LOG value "${value}". Use one of: ${LOG_MODES.join(', ')}`)
  }
  return mode
}

const MAX_STACK_FRAMES = 20

/** Web addresses in a stack frame, without the line and column. Local paths and file: URLs stay. */
const FRAME_WEB_URL = /\b(?!file:)([a-z][a-z-]*:\/\/[^/?#\s)]*)[^\s)]*?((?::\d+){0,2})(?=[\s),]|$)/gi

/** Stack frames of a stack trace, without its error message. Web addresses are cut to their origin. */
function outlineStackFrames(text: string): string[] {
  return text
    .split('\n')
    .filter((line) => {
      // Scripts loaded from data:, blob: and javascript: URLs carry their contents in the frame
      return /^\s+at .+:\d+:\d+\)?$/.test(line) && !/\b(data|blob|javascript):/i.test(line)
    })
    .slice(0, MAX_STACK_FRAMES)
    .map((line) => {
      return line.replace(FRAME_WEB_URL, '$1/…$2')
    })
}

function outlineText(text: string): string {
  return [`[${text.length} chars]`, ...outlineStackFrames(text)].join('\n')
}

function readProperty(value: object, key: string): unknown {
  try {
    return Reflect.get(value, key)
  } catch {
    // Thrown sandbox values can have throwing getters
    return undefined
  }
}

const ERROR_NAME = /^[A-Za-z]{1,60}$/
const ERROR_CODE = /^[A-Z][A-Z0-9_]{1,60}$/

/** Errors made in the script's vm realm fail `instanceof Error`, so callers pass anything with a string `stack`. */
function outlineError({ error, stack }: { error: object; stack: string }): string {
  const name = readProperty(error, 'name')
  const code = readProperty(error, 'code')
  const message = readProperty(error, 'message')
  const label = typeof name === 'string' && ERROR_NAME.test(name) ? name : 'Error'
  const codeLabel = typeof code === 'string' && ERROR_CODE.test(code) ? ` ${code}` : ''
  const messageLength = typeof message === 'string' ? message.length : 0
  return [`${label}${codeLabel} [message: ${messageLength} chars]`, ...outlineStackFrames(stack)].join('\n')
}

/** Text that is safe to log as is, for log arguments that arrive as strings from another process. */
class SafeLogText {
  constructor(readonly text: string) {}
}

/** Describes a logged value without its contents. */
function outlineValue(value: unknown): string {
  if (value instanceof SafeLogText) {
    return value.text
  }
  if (typeof value === 'string') {
    return outlineText(value)
  }
  if (typeof value === 'object' && value !== null) {
    const stack = readProperty(value, 'stack')
    return typeof stack === 'string' ? outlineError({ error: value, stack }) : '[object]'
  }
  if (typeof value === 'function' || typeof value === 'symbol') {
    return `[${typeof value}]`
  }
  return String(value)
}

/** Tab ids, CDP method names and session ids. Extensions send every log argument as a string. */
const EXTENSION_IDENTIFIER = /^(-?\d{1,12}|true|false|null|undefined|[A-Z][A-Za-z]+\.[a-z][A-Za-z]+|pw-tab-[\w-]{1,60})$/

/**
 * Splits an extension log into its message and data. The message is the first argument, unless that is a
 * serialized object. Identifiers in the data say which tab or command the line is about, so they stay readable.
 */
export function parseExtensionLog(args: string[]): { message: string; data: unknown[] } {
  const startsWithMessage = args.length > 0 && !/^[{[]/.test(args[0])
  const data = startsWithMessage ? args.slice(1) : args
  return {
    message: startsWithMessage ? args[0] : '',
    data: data.map((value) => {
      return EXTENSION_IDENTIFIER.test(value) ? new SafeLogText(value) : value
    }),
  }
}

function formatFullValue(value: unknown): string {
  if (value instanceof SafeLogText) {
    return value.text
  }
  return typeof value === 'string' ? value : util.inspect(value, { depth: null, colors: false, maxStringLength: 1000 })
}

/** Never throws: scripts can throw values, such as proxies, that fail when read. */
export function formatLogValue({ value, mode }: { value: unknown; mode: 'outline' | 'full' }): string {
  try {
    return mode === 'full' ? formatFullValue(value) : outlineValue(value)
  } catch {
    return '[unreadable value]'
  }
}

function readRecord(value: unknown, key: string): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined
  }
  const child = readProperty(value, key)
  return typeof child === 'object' && child !== null ? (child as Record<string, unknown>) : undefined
}

function jsonLength(value: unknown): number | undefined {
  return value === undefined ? undefined : JSON.stringify(value).length
}

/** What a CDP message was about: method, ids, payload sizes and the error code. Undefined fields drop out of the JSON. */
export function outlineCdpMessage(message: unknown): Record<string, unknown> {
  if (typeof message !== 'object' || message === null) {
    return {}
  }
  const { id, method, sessionId, params, result, error } = message as Record<string, unknown>
  const paramsRecord = readRecord(message, 'params')
  const errorRecord = readRecord(message, 'error')
  return {
    id,
    method,
    sessionId,
    targetId: paramsRecord?.targetId ?? readRecord(paramsRecord, 'targetInfo')?.targetId,
    childSessionId: paramsRecord?.sessionId,
    paramsLength: jsonLength(params),
    resultLength: jsonLength(result),
    error: error === undefined ? undefined : { code: errorRecord?.code, length: jsonLength(error) },
  }
}
