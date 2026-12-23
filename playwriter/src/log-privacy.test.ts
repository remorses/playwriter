import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { createCdpLogger } from './cdp-log.js'
import { createFileLogger } from './create-logger.js'
import { parseExtensionLog, parseLogMode } from './log-privacy.js'

const SECRET = 'hunter2-made-up'

describe('log modes', () => {
  let dir = ''
  let logFilePath = ''

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'log-privacy-'))
    logFilePath = path.join(dir, 'test.log')
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('writes an outline of script code, objects and errors by default', async () => {
    const logger = createFileLogger({ logFilePath, mode: 'outline' })
    const sandboxError = vm.runInNewContext(`new TypeError('${SECRET}')`, {}, { filename: '.playwriter-eval.js' })
    // Keep only the script's own frame: the rest are this test runner's
    sandboxError.stack = sandboxError.stack.split('\n').slice(0, 5).join('\n').replace(/\n\s+at .*node:vm[\s\S]*/, '')
    const portError = Object.assign(new Error(`listen ${SECRET}`), { code: 'EADDRINUSE' })
    portError.stack = `Error: listen ${SECRET}\n    at run (https://site.test/${SECRET}?token=${SECRET}:4:2)\n    at eval (eval at run (https://site.test?t=${SECRET}:1:2), <anonymous>:3:4)\n    at data:text/javascript,${SECRET}:1:1\n    at start (/relay/main.js:7:1)`

    await logger.log('Executing code:', `fill('${SECRET}')`)
    await logger.error('Error handling CDP command: Input.insertText', { text: SECRET }, sandboxError)
    await logger.error('Uncaught Exception:', portError)
    for (const args of [['Created tab:', '42', `https://site.test/${SECRET}`], [`{"errorText":"${SECRET}"}`]]) {
      const { message, data } = parseExtensionLog(args)
      await logger.log(`[Extension] ${message}`, ...data)
    }
    await logger.flush()

    const content = fs.readFileSync(logFilePath, 'utf-8')
    expect(content).not.toContain(SECRET)
    expect(content).toMatchInlineSnapshot(`
      "Executing code: [23 chars]
      Error handling CDP command: Input.insertText [object] TypeError [message: 15 chars]
          at .playwriter-eval.js:1:1
      Uncaught Exception: Error EADDRINUSE [message: 22 chars]
          at run (https://site.test/…:4:2)
          at eval (eval at run (https://site.test/…:1:2), <anonymous>:3:4)
          at start (/relay/main.js:7:1)
      [Extension] Created tab: 42 [33 chars]
      [Extension]  [31 chars]
      "
    `)
  })

  it('writes method, ids, sizes and error codes of CDP messages by default', async () => {
    const logger = createCdpLogger({ logFilePath, mode: 'outline' })
    const messages = [
      { id: 1, method: 'Input.insertText', sessionId: 'pw-tab-1', params: { text: SECRET } },
      { id: 2, method: 'Input.dispatchKeyEvent', params: { key: 'h', windowsVirtualKeyCode: 72 } },
      { method: 'Target.attachedToTarget', params: { sessionId: 'pw-tab-2', targetInfo: { targetId: 'T1', url: SECRET } } },
      { id: 3, result: { value: SECRET } },
      { id: 4, error: { code: -32000, message: SECRET } },
    ]
    for (const message of messages) {
      logger.log({ timestamp: '2026-01-01T00:00:00.000Z', direction: 'to-playwright', message })
    }
    await logger.flush()

    const content = fs.readFileSync(logFilePath, 'utf-8')
    expect(content).not.toContain(SECRET)
    expect(content).not.toContain('72')
    expect(content).toMatchInlineSnapshot(`
      "{"timestamp":"2026-01-01T00:00:00.000Z","direction":"to-playwright","message":{"id":1,"method":"Input.insertText","sessionId":"pw-tab-1","paramsLength":26}}
      {"timestamp":"2026-01-01T00:00:00.000Z","direction":"to-playwright","message":{"id":2,"method":"Input.dispatchKeyEvent","paramsLength":38}}
      {"timestamp":"2026-01-01T00:00:00.000Z","direction":"to-playwright","message":{"method":"Target.attachedToTarget","targetId":"T1","childSessionId":"pw-tab-2","paramsLength":79}}
      {"timestamp":"2026-01-01T00:00:00.000Z","direction":"to-playwright","message":{"id":3,"resultLength":27}}
      {"timestamp":"2026-01-01T00:00:00.000Z","direction":"to-playwright","message":{"id":4,"error":{"code":-32000,"length":43}}}
      "
    `)
  })

  it('writes contents only in full mode', async () => {
    const logger = createFileLogger({ logFilePath, mode: 'full' })
    const cdpLogFilePath = path.join(dir, 'cdp.jsonl')
    const cdpLogger = createCdpLogger({ logFilePath: cdpLogFilePath, mode: 'full' })
    await logger.log('Executing code:', SECRET)
    cdpLogger.log({
      timestamp: '',
      direction: 'from-playwright',
      message: { method: 'Input.insertText', params: { text: SECRET } },
    })
    await Promise.all([logger.flush(), cdpLogger.flush()])

    expect(fs.readFileSync(logFilePath, 'utf-8')).toContain(SECRET)
    expect(fs.readFileSync(cdpLogFilePath, 'utf-8')).toContain(SECRET)
  })

  it('creates and changes no files when off', async () => {
    const earlierLogPath = path.join(dir, 'earlier.log')
    fs.writeFileSync(earlierLogPath, 'earlier run')
    const loggers = [
      createFileLogger({ logFilePath, mode: 'off' }),
      createFileLogger({ logFilePath: earlierLogPath, mode: 'off' }),
    ]
    for (const logger of loggers) {
      await logger.error('Uncaught Exception:', new Error(SECRET))
      await logger.flush()
      logger.flushSync()
    }
    const cdpLogger = createCdpLogger({ logFilePath: path.join(dir, 'cdp.jsonl'), mode: 'off' })
    cdpLogger.log({ timestamp: '', direction: 'from-playwright', message: { method: 'Page.enable' } })
    await cdpLogger.flush()

    expect(fs.readdirSync(dir)).toEqual(['earlier.log'])
    expect(fs.readFileSync(earlierLogPath, 'utf-8')).toBe('earlier run')
  })

  it('survives thrown values that fail when read', async () => {
    const fail = () => {
      throw new Error('trap')
    }
    const hostile = new Proxy({}, { get: fail, getPrototypeOf: fail })
    for (const mode of ['outline', 'full'] as const) {
      const logger = createFileLogger({ logFilePath, mode })
      await logger.error('contained:', hostile)
      await logger.flush()
      expect(fs.readFileSync(logFilePath, 'utf-8')).toContain('contained:')
    }
  })

  it('rejects an unknown PLAYWRITER_LOG value', () => {
    expect(parseLogMode(undefined)).toBe('outline')
    expect(parseLogMode('off')).toBe('off')
    expect(() => parseLogMode('none')).toThrow('Use one of: outline, full, off')
  })
})
