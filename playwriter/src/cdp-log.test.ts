import { describe, it, expect, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createCdpLogger, type CdpLogEntry } from './cdp-log.js'
import { createFileLogger } from './create-logger.js'

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-log-test-'))
}

function makeEntry(i: number): CdpLogEntry {
  return {
    timestamp: new Date().toISOString(),
    direction: 'from-extension',
    message: { method: `Test.method${i}`, id: i },
  }
}

function readIds(logFile: string): number[] {
  return fs
    .readFileSync(logFile, 'utf-8')
    .trim()
    .split('\n')
    .filter((l) => {
      return l.length > 0
    })
    .map((l) => {
      return JSON.parse(l).message.id as number
    })
}

describe('CDP log rotation', () => {
  it('rotates when lineCount exceeds maxEntries, keeping last half', async () => {
    const tmpDir = makeTmpDir()
    const logFile = path.join(tmpDir, 'cdp.jsonl')
    const logger = createCdpLogger({ logFilePath: logFile, maxEntries: 20, mode: 'full' })

    // Write 25 entries to trigger rotation (threshold is 20)
    for (let i = 0; i < 25; i++) {
      logger.log(makeEntry(i))
    }
    await logger.flush()

    const ids = readIds(logFile)

    // Rotate the batch before writing it to disk.
    expect(ids).toMatchInlineSnapshot(`
      [
        15,
        16,
        17,
        18,
        19,
        20,
        21,
        22,
        23,
        24,
      ]
    `)

    fs.rmSync(tmpDir, { recursive: true })
  })

  it('does not rotate when under maxEntries', async () => {
    const tmpDir = makeTmpDir()
    const logFile = path.join(tmpDir, 'cdp.jsonl')
    const logger = createCdpLogger({ logFilePath: logFile, maxEntries: 50, mode: 'full' })

    for (let i = 0; i < 30; i++) {
      logger.log(makeEntry(i))
    }
    await logger.flush()

    const ids = readIds(logFile)
    expect(ids.length).toBe(30)
    expect(ids[0]).toBe(0)
    expect(ids[29]).toBe(29)

    fs.rmSync(tmpDir, { recursive: true })
  })

  it('handles multiple rotations', async () => {
    const tmpDir = makeTmpDir()
    const logFile = path.join(tmpDir, 'cdp.jsonl')
    const logger = createCdpLogger({ logFilePath: logFile, maxEntries: 10, mode: 'full' })

    // Write 35 entries, should trigger multiple rotations
    for (let i = 0; i < 35; i++) {
      logger.log(makeEntry(i))
    }
    await logger.flush()

    const ids = readIds(logFile)

    // File should never exceed maxEntries
    expect(ids.length).toBeLessThanOrEqual(15)
    expect(ids.length).toBeGreaterThanOrEqual(5)

    // Last entry should always be the most recent
    expect(ids[ids.length - 1]).toBe(34)
    // No entries from the very beginning should survive multiple rotations
    expect(ids[0]).toBeGreaterThan(10)

    fs.rmSync(tmpDir, { recursive: true })
  })

  it('uses atomic rename for rotation', async () => {
    const tmpDir = makeTmpDir()
    const logFile = path.join(tmpDir, 'cdp.jsonl')
    const logger = createCdpLogger({ logFilePath: logFile, maxEntries: 10, mode: 'full' })

    for (let i = 0; i < 15; i++) {
      logger.log(makeEntry(i))
    }
    await logger.flush()

    // Temp file should not remain after successful rotation
    expect(fs.existsSync(`${logFile}.tmp`)).toBe(false)

    const ids = readIds(logFile)
    expect(ids[ids.length - 1]).toBe(14)

    fs.rmSync(tmpDir, { recursive: true })
  })
})

describe('CDP log privacy', () => {
  it('drops screencast frames and redacts remote-control secrets', async () => {
    const tmpDir = makeTmpDir()
    const logFile = path.join(tmpDir, 'cdp.jsonl')
    const logger = createCdpLogger({ logFilePath: logFile, mode: 'full' })
    const secret = 'abc123'

    logger.log({
      timestamp: new Date().toISOString(),
      direction: 'from-extension',
      message: { method: 'Page.screencastFrame', params: { data: 'base64-frame' } },
    })
    logger.log({
      timestamp: new Date().toISOString(),
      direction: 'from-playwright',
      message: {
        method: 'Page.navigate',
        params: {
          url: `https://playwriter.dev/remote-control#${secret}`,
          tunnel: `wss://${secret}-tunnel.playwriter.dev/extension`,
          pathTunnel: `wss://playwriter.dev/tunnel/${secret}/extension`,
        },
      },
    })
    logger.log({
      timestamp: new Date().toISOString(),
      direction: 'from-extension',
      message: {
        method: 'Network.requestWillBeSentExtraInfo',
        params: { headers: { Cookie: `sid=${secret}`, Authorization: `Bearer ${secret}`, Accept: 'text/html' } },
      },
    })
    await logger.flush()

    const content = fs.readFileSync(logFile, 'utf-8')
    expect(content).not.toContain('Page.screencastFrame')
    expect(content).not.toContain(secret)
    expect(content).toContain('[redacted]')
    expect(content).toContain('text/html')
    if (process.platform !== 'win32') {
      expect(fs.statSync(logFile).mode & 0o777).toBe(0o600)
    }

    fs.rmSync(tmpDir, { recursive: true })
  })

  it('redacts remote-control secrets from relay logs', async () => {
    const tmpDir = makeTmpDir()
    const logFile = path.join(tmpDir, 'relay.log')
    const logger = createFileLogger({ logFilePath: logFile, mode: 'full' })
    const secret = 'abc123'

    await logger.log({
      viewer: `https://playwriter.dev/remote-control#${secret}`,
      tunnel: `wss://${secret}-tunnel.playwriter.dev/extension`,
    })
    await logger.flush()

    const content = fs.readFileSync(logFile, 'utf-8')
    expect(content).not.toContain(secret)
    expect(content).toContain('[redacted]')

    fs.rmSync(tmpDir, { recursive: true })
  })
})

async function withTempLogDir(run: (ctx: { tmpDir: string; logFile: string }) => Promise<void>) {
  const tmpDir = makeTmpDir()
  try {
    await run({ tmpDir, logFile: path.join(tmpDir, 'cdp.jsonl') })
  } finally {
    vi.unstubAllEnvs()
    fs.rmSync(tmpDir, { recursive: true })
  }
}

describe('CDP log bounds and opt-out', () => {
  it('supports PLAYWRITER_CDP_LOG=0/false and leaves the filesystem untouched', () =>
    withTempLogDir(async ({ tmpDir }) => {
      const missingFile = path.join(tmpDir, 'nested', 'cdp.jsonl')
      const existingFile = path.join(tmpDir, 'existing.jsonl')
      fs.writeFileSync(existingFile, 'sentinel\n')

      vi.stubEnv('PLAYWRITER_CDP_LOG', '0')
      const logger1 = createCdpLogger({ logFilePath: missingFile })
      logger1.log(makeEntry(1))
      await logger1.flush()
      expect(fs.existsSync(missingFile)).toBe(false)

      vi.stubEnv('PLAYWRITER_CDP_LOG', 'false')
      const logger2 = createCdpLogger({ logFilePath: existingFile })
      logger2.log(makeEntry(2))
      await logger2.flush()
      expect(fs.readFileSync(existingFile, 'utf-8')).toBe('sentinel\n')
    }))

  it('preserves explicit PLAYWRITER_CDP_LOG_MAX_STRING_LENGTH=0', () =>
    withTempLogDir(async ({ logFile }) => {
      vi.stubEnv('PLAYWRITER_CDP_LOG_MAX_STRING_LENGTH', '0')
      const logger = createCdpLogger({ logFilePath: logFile, mode: 'full' })
      logger.log({
        timestamp: new Date().toISOString(),
        direction: 'from-playwright',
        message: { method: 'Input.insertText', params: { text: 'example typed text' } },
      })
      await logger.flush()

      const parsed = JSON.parse(fs.readFileSync(logFile, 'utf-8').trim())
      expect(parsed.message.params.text).toBe('…[truncated 18 chars]')
    }))

  it('aborts serialization early for oversized nested trees without mutating the payload', () =>
    withTempLogDir(async ({ logFile }) => {
      const logger = createCdpLogger({ logFilePath: logFile, maxEntryBytes: 2048, mode: 'full' })

      let lateVisited = false
      const nodes = Array.from({ length: 5000 }, (_, i) => ({
        nodeId: String(i),
        role: { type: 'role', value: 'generic' },
        name: { type: 'computedString', value: `item-${i}` },
      }))
      Object.defineProperty(nodes[4999], 'probe', {
        enumerable: true,
        get() {
          lateVisited = true
          return 'visited'
        },
      })
      const message = { id: 0, sessionId: 'sess-1', result: { nodes } }

      logger.log({
        timestamp: new Date().toISOString(),
        direction: 'to-playwright',
        clientId: 'client-1',
        message,
      })
      await logger.flush()

      expect(lateVisited).toBe(false)
      expect(message.result.nodes.length).toBe(5000)

      const line = fs.readFileSync(logFile, 'utf-8').trim()
      expect(Buffer.byteLength(line, 'utf-8')).toBeLessThan(512)
      const parsed = JSON.parse(line)
      expect(parsed.direction).toBe('to-playwright')
      expect(parsed.clientId).toBeUndefined()
      expect(parsed.message).toEqual({ id: 0, truncated: true })
    }))

  it('redacts secrets in truncated fallback metadata and never exposes payload cookies', () =>
    withTempLogDir(async ({ logFile }) => {
      const logger = createCdpLogger({ logFilePath: logFile, maxEntryBytes: 1024, mode: 'full' })
      const secret = 'topsecret123'

      logger.log({
        timestamp: new Date().toISOString(),
        direction: 'from-playwright',
        clientId: `wss://${secret}-tunnel.playwriter.dev/extension`,
        message: {
          method: 'Network.setExtraHTTPHeaders',
          params: {
            headers: { Cookie: `sid=${secret}` },
            padding: Array.from({ length: 500 }, (_, i) => ({ idx: i, val: 'abcdefghij' })),
          },
        },
      })
      await logger.flush()

      const content = fs.readFileSync(logFile, 'utf-8')
      expect(content).not.toContain(secret)
      const parsed = JSON.parse(content.trim())
      expect(parsed.message).toEqual({ method: 'Network.setExtraHTTPHeaders', truncated: true })
    }))

  it('rotates by maxBytes even when lineCount stays below maxEntries', () =>
    withTempLogDir(async ({ logFile }) => {
      const logger = createCdpLogger({
        logFilePath: logFile,
        maxEntries: 10_000,
        maxBytes: 4096,
        maxEntryBytes: 1024,
        mode: 'full',
      })

      const payload = 'x'.repeat(300)
      Array.from({ length: 20 }, (_, i) => ({
        timestamp: new Date().toISOString(),
        direction: 'from-extension' as const,
        message: { method: 'Test.big', id: i, data: payload },
      })).forEach((entry) => logger.log(entry))
      await logger.flush()

      expect(fs.statSync(logFile).size).toBeLessThanOrEqual(2048)
      const ids = readIds(logFile)
      expect(ids[ids.length - 1]).toBe(19)
      expect(ids[0]).toBeGreaterThan(10)
    }))
})

it('omits free-form log text and never visits CDP payloads by default', () =>
  withTempLogDir(async ({ logFile, tmpDir }) => {
    vi.stubEnv('PLAYWRITER_LOG', undefined)
    const relay = createFileLogger({ logFilePath: path.join(tmpDir, 'text') })
    await relay.error('extension secret\n at secret:1:2', new Error('secret'))
    await relay.flush()
    expect(fs.existsSync(relay.logFilePath)).toBe(false)
    const logger = createCdpLogger({ logFilePath: logFile })
    let visited = false
    logger.log({
      ...makeEntry(1),
      clientId: 'secret',
      message: {
        id: 1,
        method: 'Input.insertText',
        sessionId: 'secret',
        get params() {
          visited = true
          return { text: 'secret' }
        },
      },
    })
    await logger.flush()
    expect(visited).toBe(false)
    expect(JSON.parse(fs.readFileSync(logFile, 'utf8')).message).toEqual({ id: 1, method: 'Input.insertText' })
    expect(fs.readFileSync(logFile, 'utf8')).not.toContain('secret')
  }))
it('caps UTF-8 bytes including escaping, metadata and newline', () =>
  withTempLogDir(async ({ logFile }) => {
    const logger = createCdpLogger({ logFilePath: logFile, mode: 'full', maxEntryBytes: 512, maxBytes: 1024 })
    for (const text of ['界'.repeat(250), '\0'.repeat(200), '🚀'.repeat(5000)]) {
      logger.log({ ...makeEntry(1), clientId: text, message: { id: 1, params: { text } } })
      await logger.flush()
      const data = fs.readFileSync(logFile, 'utf8')
      expect(Buffer.byteLength(data)).toBeLessThanOrEqual(1024)
      for (const line of data.trim().split('\n')) {
        expect(Buffer.byteLength(line) + 1).toBeLessThanOrEqual(512)
        expect(JSON.parse(line).message.truncated).toBe(true)
      }
    }
  }))
