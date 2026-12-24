// Verifies CLI device authorization polling and RFC 8628 slow_down backoff
// using the real better-auth/client + deviceAuthorizationClient against a local HTTP server.

import http from 'node:http'
import { afterEach, describe, expect, test } from 'vitest'
import { createAuthClient } from 'better-auth/client'
import { deviceAuthorizationClient } from 'better-auth/client/plugins'
import {
  DEVICE_CLIENT_ID,
  DEVICE_SLOW_DOWN_BACKOFF_MS,
  buildDeviceVerificationUrl,
  pollDeviceToken,
} from './cloud-client.js'

const servers: http.Server[] = []

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
    })
  }
})

async function startMockDeviceServer(
  responses: Array<{ status: number; body: Record<string, unknown> }>,
): Promise<{ baseUrl: string; receivedBodies: Array<Record<string, unknown>> }> {
  let index = 0
  const receivedBodies: Array<Record<string, unknown>> = []

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) {
      chunks.push(Buffer.from(chunk))
    }
    const raw = Buffer.concat(chunks).toString('utf8')
    if (raw) {
      receivedBodies.push(JSON.parse(raw) as Record<string, unknown>)
    }
    const next = responses[Math.min(index, responses.length - 1)]!
    index++
    res.writeHead(next.status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(next.body))
  })

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve())
  })
  servers.push(server)
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind test HTTP server')
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    receivedBodies,
  }
}

describe('CLI device login polling', () => {
  test('adds 5s to all subsequent polls on every slow_down response via real better-auth client', async () => {
    const { baseUrl, receivedBodies } = await startMockDeviceServer([
      { status: 400, body: { error: 'authorization_pending', error_description: 'Pending' } },
      { status: 400, body: { error: 'slow_down', error_description: 'Polling too frequently' } },
      { status: 400, body: { error: 'authorization_pending', error_description: 'Still pending' } },
      { status: 400, body: { error: 'slow_down', error_description: 'Still too fast' } },
      { status: 400, body: { error: 'authorization_pending', error_description: 'Almost there' } },
      { status: 200, body: { access_token: 'sess_token_123', token_type: 'Bearer', expires_in: 3600 } },
    ])

    const client = createAuthClient({
      baseURL: baseUrl,
      plugins: [deviceAuthorizationClient()],
    })

    const sleepDurations: number[] = []
    let fakeNow = 1_000_000

    const result = await pollDeviceToken({
      deviceCode: 'dev_code_abc',
      initialIntervalMs: 5_000,
      expiresInMs: 300_000,
      sleep: async (ms) => {
        sleepDurations.push(ms)
        fakeNow += ms
      },
      now: () => fakeNow,
      requestToken: (code) => {
        return client.device.token({
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          device_code: code,
          client_id: DEVICE_CLIENT_ID,
        })
      },
    })

    expect(result).toEqual({ ok: true, accessToken: 'sess_token_123' })
    expect(DEVICE_SLOW_DOWN_BACKOFF_MS).toBe(5_000)
    // Poll 1: 5s -> pending
    // Poll 2: 5s -> slow_down (+5s => 10s)
    // Poll 3: 10s -> pending (stays 10s)
    // Poll 4: 10s -> slow_down (+5s => 15s)
    // Poll 5: 15s -> pending (stays 15s)
    // Poll 6: 15s -> access_token
    expect(sleepDurations).toEqual([5_000, 5_000, 10_000, 10_000, 15_000, 15_000])
    expect(receivedBodies).toHaveLength(6)
    expect(receivedBodies[0]).toEqual({
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: 'dev_code_abc',
      client_id: 'playwriter-cli',
    })
  })

  test('fails immediately on non-retryable device errors like access_denied or invalid_client', async () => {
    const { baseUrl } = await startMockDeviceServer([
      { status: 400, body: { error: 'access_denied', error_description: 'User denied authorization' } },
    ])

    const client = createAuthClient({
      baseURL: baseUrl,
      plugins: [deviceAuthorizationClient()],
    })

    const result = await pollDeviceToken({
      deviceCode: 'dev_code_denied',
      initialIntervalMs: 5_000,
      expiresInMs: 60_000,
      sleep: async () => {},
      requestToken: (code) => {
        return client.device.token({
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          device_code: code,
          client_id: DEVICE_CLIENT_ID,
        })
      },
    })

    expect(result).toEqual({
      ok: false,
      reason: 'error',
      message: 'User denied authorization',
    })
  })

  test('times out cleanly without sleeping past deadline after slow_down', async () => {
    let fakeNow = 0
    const sleeps: number[] = []
    let polls = 0
    const result = await pollDeviceToken({
      deviceCode: 'dev_code_expired',
      initialIntervalMs: 5_000,
      expiresInMs: 12_000,
      sleep: async (ms) => {
        sleeps.push(ms)
        fakeNow += ms
      },
      now: () => fakeNow,
      requestToken: async () => {
        polls++
        return {
          error: { error: 'slow_down', error_description: 'Too fast' },
        }
      },
    })

    expect(result).toEqual({
      ok: false,
      reason: 'timeout',
      message: 'Device authorization timed out.',
    })
    // Poll 1 at t=5s receives slow_down -> next interval 10s would exceed 12s deadline.
    expect(sleeps).toEqual([5_000])
    expect(polls).toBe(1)
  })

  test('does not issue a post-expiry poll when timer wakes past deadline', async () => {
    let fakeNow = 0
    let polls = 0
    const result = await pollDeviceToken({
      deviceCode: 'dev_code_late_timer',
      initialIntervalMs: 5_000,
      expiresInMs: 6_000,
      sleep: async () => {
        // Simulates a delayed timer waking after the 6s deadline
        fakeNow += 11_000
      },
      now: () => fakeNow,
      requestToken: async () => {
        polls++
        return { error: { error: 'expired_token', error_description: 'Expired' } }
      },
    })

    expect(result).toEqual({
      ok: false,
      reason: 'timeout',
      message: 'Device authorization timed out.',
    })
    expect(polls).toBe(0)
  })

  test('returns structured error on transport failure instead of throwing', async () => {
    const result = await pollDeviceToken({
      deviceCode: 'dev_code_network_err',
      initialIntervalMs: 1_000,
      expiresInMs: 10_000,
      sleep: async () => {},
      requestToken: async () => {
        throw new TypeError('fetch failed')
      },
    })

    expect(result).toEqual({
      ok: false,
      reason: 'error',
      message: 'fetch failed',
    })
  })

  test('buildDeviceVerificationUrl uses URL construction cleanly for trailing slashes', () => {
    expect(
      buildDeviceVerificationUrl({
        baseUrl: 'https://playwriter.dev/',
        userCode: 'ABCD-1234',
      }),
    ).toBe('https://playwriter.dev/device?user_code=ABCD-1234')

    expect(
      buildDeviceVerificationUrl({
        baseUrl: 'https://playwriter.dev',
        userCode: 'ABCD1234',
        verificationUriComplete: 'https://playwriter.dev/device?user_code=ABCD1234',
      }),
    ).toBe('https://playwriter.dev/device?user_code=ABCD1234')
  })
})
