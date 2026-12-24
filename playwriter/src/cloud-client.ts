// HTTP client for CLI to call the website's /api/cloud/* routes.
// Auth: three methods, checked in priority order:
//   1. PLAYWRITER_API_KEY env var → sent as x-api-key header (for CI/VPS/headless)
//   2. PLAYWRITER_CLOUD_TOKEN env var → sent as Authorization: Bearer (for CI with session tokens)
//   3. ~/.playwriter/auth.json file → saved by `cloud login` device flow

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const DEFAULT_BASE_URL = 'https://playwriter.dev'
const AUTH_FILE = path.join(os.homedir(), '.playwriter', 'auth.json')

export const DEVICE_CLIENT_ID = 'playwriter-cli'
export const DEFAULT_DEVICE_POLL_INTERVAL_SECONDS = 5
export const DEFAULT_DEVICE_EXPIRES_IN_SECONDS = 300
export const DEVICE_SLOW_DOWN_BACKOFF_MS = 5_000

export function buildDeviceVerificationUrl({
  baseUrl,
  userCode,
  verificationUriComplete,
}: {
  baseUrl: string
  userCode: string
  verificationUriComplete?: string | null
}): string {
  if (verificationUriComplete) return verificationUriComplete
  const url = new URL('/device', baseUrl)
  url.searchParams.set('user_code', userCode)
  return url.toString()
}

export interface DeviceTokenPollResult {
  data?: { access_token?: string } | null
  error?: {
    error?: string
    error_description?: string
    message?: string
    statusText?: string
  } | null
}

/** Poll RFC 8628 device token endpoint until approved, denied, failed, or expired.
 *  Per RFC 8628 §3.5, every `slow_down` response adds 5s to all subsequent polls. */
export async function pollDeviceToken({
  deviceCode,
  initialIntervalMs,
  expiresInMs,
  requestToken,
  sleep = (ms) => new Promise((resolve) => {
    setTimeout(resolve, ms)
  }),
  now = () => Date.now(),
}: {
  deviceCode: string
  initialIntervalMs: number
  expiresInMs: number
  requestToken: (deviceCode: string) => Promise<DeviceTokenPollResult>
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}): Promise<{ ok: true; accessToken: string } | { ok: false; reason: 'timeout' | 'error'; message: string }> {
  let pollIntervalMs = initialIntervalMs
  const deadline = now() + expiresInMs

  while (now() + pollIntervalMs <= deadline) {
    await sleep(pollIntervalMs)
    if (now() >= deadline) break
    let response: DeviceTokenPollResult
    try {
      response = await requestToken(deviceCode)
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      return { ok: false, reason: 'error', message }
    }
    const { data: tokenData, error: pollError } = response
    if (tokenData?.access_token) {
      return { ok: true, accessToken: tokenData.access_token }
    }
    if (pollError?.error === 'authorization_pending') {
      continue
    }
    if (pollError?.error === 'slow_down') {
      pollIntervalMs += DEVICE_SLOW_DOWN_BACKOFF_MS
      continue
    }
    if (pollError) {
      const detail =
        pollError.error_description || pollError.message || pollError.error || pollError.statusText || 'unknown error'
      return { ok: false, reason: 'error', message: detail }
    }
  }

  return { ok: false, reason: 'timeout', message: 'Device authorization timed out.' }
}

/** Build a playwriter.dev/live URL from the exact CDP WebSocket URL.
 *  Passes the full wss endpoint as ?wss= param so the client connects
 *  to the exact host (Browser Use can shard across cdp1, cdp2, etc.). */
export function buildLiveUrl(cdpUrl: string, baseUrl: string = DEFAULT_BASE_URL): string {
  // Browser Use returns https:// CDP URLs; the live viewer needs wss://
  const wssUrl = cdpUrl.replace(/^https:\/\//, 'wss://').replace(/^http:\/\//, 'ws://')
  const url = new URL('/live', baseUrl)
  url.searchParams.set('wss', wssUrl)
  return url.toString()
}

// ── Auth persistence ────────────────────────────────────────────────

export interface CloudAuth {
  token: string
  baseUrl: string
  /** When true, token is an API key sent via x-api-key header instead of Bearer */
  isApiKey?: boolean
}

export function loadCloudAuth(): CloudAuth | null {
  // API key takes highest priority (simplest for CI/VPS/headless)
  const apiKey = process.env.PLAYWRITER_API_KEY
  if (apiKey) {
    return { token: apiKey, baseUrl: process.env.PLAYWRITER_CLOUD_URL || DEFAULT_BASE_URL, isApiKey: true }
  }
  // Session token env var (for CI with device flow tokens)
  const envToken = process.env.PLAYWRITER_CLOUD_TOKEN
  if (envToken) {
    return { token: envToken, baseUrl: process.env.PLAYWRITER_CLOUD_URL || DEFAULT_BASE_URL }
  }
  try {
    const data = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf-8'))
    if (data.token) {
      return { token: data.token, baseUrl: data.baseUrl || DEFAULT_BASE_URL }
    }
  } catch {
    // No auth file
  }
  return null
}

export function saveCloudAuth(auth: CloudAuth): void {
  const dir = path.dirname(AUTH_FILE)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(AUTH_FILE, JSON.stringify(auth, null, 2), { encoding: 'utf-8', mode: 0o600 })
}

// ── Cloud session status types ───────────────────────────────────────

export interface CloudSessionStatus {
  cloudSessionId: string
  browserUseSessionId: string
  index: number
  createdAt: number
  status: 'active' | 'stopped'
  cdpUrl: string | null
  liveUrl: string | null
  timeoutAt: string
}

export interface ConnectResult {
  cloudSessionId: string
  cdpUrl: string | null
  liveUrl: string | null
  /** BU VM hard timeout (ISO string from server) */
  timeoutAt?: string
}

// ── Client ──────────────────────────────────────────────────────────

export class CloudClient {
  private baseUrl: string
  private token: string
  private isApiKey: boolean

  constructor(auth: CloudAuth) {
    this.baseUrl = auth.baseUrl
    this.token = auth.token
    this.isApiKey = auth.isApiKey ?? false
  }

  private async request<T>(
    method: string,
    path: string,
    body?: Record<string, unknown>,
  ): Promise<T> {
    const url = new URL(path, this.baseUrl).toString()
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    }
    // API keys use x-api-key header; session tokens use Authorization: Bearer
    if (this.isApiKey) {
      headers['x-api-key'] = this.token
    } else {
      headers['Authorization'] = `Bearer ${this.token}`
    }

    const response = await fetch(url, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    })

    if (response.status === 401) {
      throw new Error('Cloud auth expired or invalid. Run `playwriter cloud login` or set PLAYWRITER_API_KEY.')
    }

    if (!response.ok) {
      const text = await response.text().catch(() => '')
      let detail = text
      try {
        const json = JSON.parse(text)
        detail = json.error || json.message || text
      } catch {
        // use raw text
      }
      throw new Error(`Cloud API error: ${response.status} — ${detail}`)
    }

    return response.json() as Promise<T>
  }

  async getStatus(): Promise<{ sessions: CloudSessionStatus[] }> {
    return this.request('GET', '/api/cloud/status')
  }

  async connect(options: {
    proxyRegion?: string
    customProxy?: { host: string; port: number; username?: string; password?: string }
    /** Cloud browser timeout in minutes (1-240, default 60) */
    timeout?: number
  }): Promise<ConnectResult> {
    return this.request('POST', '/api/cloud/connect', {
      proxyRegion: options.proxyRegion,
      customProxy: options.customProxy,
      ...(options.timeout ? { timeout: options.timeout } : {}),
    })
  }

  async disconnect(cloudSessionId: string): Promise<void> {
    await this.request('POST', '/api/cloud/disconnect', { cloudSessionId })
  }

  /** Get a single session's status by cloudSessionId (from the status list). */
  async getSessionStatus(cloudSessionId: string): Promise<CloudSessionStatus | null> {
    const { sessions } = await this.getStatus()
    return sessions.find((s) => {
      return s.cloudSessionId === cloudSessionId
    }) ?? null
  }
}

/** Create a CloudClient from saved auth, or null if not logged in. */
export function getCloudClient(): CloudClient | null {
  const auth = loadCloudAuth()
  if (!auth) return null
  return new CloudClient(auth)
}
