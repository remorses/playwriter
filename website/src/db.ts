// Worker-level database client, auth, and session helpers.
//
// getDb() creates a drizzle-orm/d1 client bound to env.DB.
// getAuth() creates a BetterAuth instance with Google social login + device flow.
//
// Auth is NOT a singleton: Cloudflare Workers need per-request env, so getAuth()
// builds a fresh instance each time. BetterAuth's cookieCache keeps session
// resolution fast (no DB query on most requests).

import { env } from 'cloudflare:workers'
import { drizzle } from 'drizzle-orm/d1'
import * as schema from 'db/schema'
import { betterAuth } from 'better-auth/minimal'
import { deviceAuthorization, bearer } from 'better-auth/plugins'
import { apiKey } from '@better-auth/api-key'
import { drizzleAdapter } from '@better-auth/drizzle-adapter/relations-v2'
import { json } from 'spiceflow'
import { ulid } from 'ulid'
import { ACTIVE_SUBSCRIPTION_STATUSES, type BillingSubscription } from './lib/billing-rules.ts'

const ALLOWED_DEVICE_CLIENT_IDS = new Set(['playwriter-cli'])

// ── Drizzle client via D1 ───────────────────────────────────────────

export function getDb() {
  return drizzle(env.DB, { relations: schema.relations })
}

// ── BetterAuth ──────────────────────────────────────────────────────

export function getAuth() {
  const db = getDb()
  return betterAuth({
    baseURL: getBaseUrl(),
    secret: env.BETTER_AUTH_SECRET as string,
    database: drizzleAdapter(db, { provider: 'sqlite', schema }),
    session: {
      expiresIn: 60 * 60 * 24 * 365, // 1 year
      updateAge: 60 * 60 * 24, // refresh expiry every 1 day of activity
      cookieCache: {
        enabled: true,
        maxAge: 5 * 60, // 5 minutes
      },
    },
    socialProviders: {
      google: {
        clientId: env.GOOGLE_CLIENT_ID as string,
        clientSecret: env.GOOGLE_CLIENT_SECRET as string,
        prompt: 'select_account',
      },
    },
    plugins: [
      deviceAuthorization({
        verificationUri: '/device',
        validateClient: (clientId) => ALLOWED_DEVICE_CLIENT_IDS.has(clientId),
      }),
      bearer(),
      apiKey({
        // Requests with x-api-key header automatically resolve to a session,
        // so all existing requireSession/requireOrgSession calls work transparently.
        enableSessionForAPIKeys: true,
        defaultPrefix: 'pw_',
        // Plugin default is 10 requests / 24h; cloud API enforces its own limits
        // and avoids extra per-request D1 counter writes.
        rateLimit: { enabled: false },
      }),
    ],
  })
}

export function getBaseUrl(): string {
  const override = env.BETTER_AUTH_URL
  if (typeof override === 'string' && override) return override
  return 'https://playwriter.dev'
}

// ── Session helpers ─────────────────────────────────────────────────

type Session = {
  userId: string
  user: { id: string; name: string; email: string; image: string | null }
}

type RequestHeaders = Pick<Request, 'headers'>

export async function getSession(
  request: RequestHeaders,
  options?: { disableCookieCache?: boolean },
): Promise<Session | null> {
  const hasCookie = request.headers.has('cookie')
  const hasAuthorization = request.headers.has('authorization')
  if (!hasCookie && !hasAuthorization) return null

  // Strip x-api-key so an API key paired with a dummy cookie/authorization header
  // cannot escalate into dashboard, device, or billing routes via enableSessionForAPIKeys.
  let headers = request.headers
  if (headers.has('x-api-key')) {
    headers = new Headers(headers)
    headers.delete('x-api-key')
  }

  const auth = getAuth()
  let session: Awaited<ReturnType<typeof auth.api.getSession>>
  const query = options?.disableCookieCache ? { disableCookieCache: true } : undefined
  if (hasAuthorization) {
    try {
      // Let DB outages surface as 5xx for bearer clients instead of returning 401.
      session = await auth.api.getSession({ headers, query })
    } catch (cause) {
      if (isAuthRejectionError(cause)) return null
      throw cause
    }
  } else {
    try {
      session = await auth.api.getSession({ headers, query })
    } catch (cause) {
      // Stale or corrupt BetterAuth cookies can make getSession throw
      // FAILED_TO_GET_SESSION. Treat that as logged out so protected pages
      // redirect to /login instead of rendering a 500 error.
      console.error('Failed to get auth session:', cause)
      return null
    }
  }
  if (!session) return null
  return {
    userId: session.user.id,
    user: {
      id: session.user.id,
      name: session.user.name,
      email: session.user.email,
      image: session.user.image ?? null,
    },
  }
}

export async function requireSession(request: RequestHeaders): Promise<Session> {
  const session = await getSession(request, { disableCookieCache: true })
  if (!session) {
    throw json({ error: 'unauthorized' }, { status: 401 })
  }
  return session
}

function isAuthRejectionError(cause: unknown): boolean {
  if (!cause || typeof cause !== 'object' || !('statusCode' in cause)) return false
  const statusCode = (cause as { statusCode?: unknown }).statusCode
  return statusCode === 401 || statusCode === 403
}

/** Like getSession but also accepts x-api-key header.
 *  Only use this for cloud API routes, not for dashboard/device/billing. */
export async function getSessionWithApiKey(request: RequestHeaders): Promise<Session | null> {
  const hasCookie = request.headers.has('cookie')
  const hasAuthorization = request.headers.has('authorization')
  const hasApiKey = request.headers.has('x-api-key')
  if (!hasCookie && !hasAuthorization && !hasApiKey) return null

  const auth = getAuth()
  let session: Awaited<ReturnType<typeof auth.api.getSession>>
  if (hasAuthorization || hasApiKey) {
    try {
      session = await auth.api.getSession({ headers: request.headers })
    } catch (cause) {
      // @better-auth/api-key throws 401/403 APIError for invalid, short, or revoked keys.
      // Return null for auth rejections, but let DB outages propagate as 5xx.
      if (isAuthRejectionError(cause)) return null
      throw cause
    }
  } else {
    try {
      session = await auth.api.getSession({ headers: request.headers })
    } catch (cause) {
      console.error('Failed to get auth session:', cause)
      return null
    }
  }
  if (!session) return null
  return {
    userId: session.user.id,
    user: {
      id: session.user.id,
      name: session.user.name,
      email: session.user.email,
      image: session.user.image ?? null,
    },
  }
}

// ── Org helpers ─────────────────────────────────────────────────────

export type OrgInfo = { id: string; name: string; stripeCustomerId: string | null }

/** Require session + ensure org in one call. Used by cloud API routes.
 *  Accepts x-api-key header in addition to cookies and bearer tokens,
 *  so API keys can authenticate cloud browser requests. */
export async function requireOrgSession(request: RequestHeaders): Promise<{
  session: Session
  org: OrgInfo
}> {
  const session = await getSessionWithApiKey(request)
  if (!session) {
    throw json({ error: 'unauthorized' }, { status: 401 })
  }
  const org = await ensureOrg(session.userId, session.user.name)
  return { session, org }
}

// ── Subscription helpers ────────────────────────────────────────────

/** Get the org's active subscription, if any. Returns a lightweight type
 *  suitable for the dashboard billing UI. Must NOT be cached — billing
 *  state must be immediately fresh after a webhook upserts a row. */
export async function getOrgSubscription(orgId: string): Promise<BillingSubscription | null> {
  const db = getDb()
  const sub = await db.query.subscription.findFirst({
    where: {
      orgId,
      status: { in: [...ACTIVE_SUBSCRIPTION_STATUSES] },
    },
  })
  if (!sub) return null
  return {
    status: sub.status,
    quantity: sub.quantity,
    planName: sub.planName,
    currentPeriodEnd: sub.currentPeriodEnd,
    cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
  }
}

/** Get org + active subscription in one D1 query using nested relations.
 *  Used by the dashboard to avoid sequential ensureOrg + getOrgSubscription.
 *  Does NOT create the org if missing (call ensureOrg for that). */
export async function getOrgWithSubscription(userId: string): Promise<{
  org: OrgInfo
  subscription: BillingSubscription | null
} | null> {
  const db = getDb()
  const member = await db.query.orgMember.findFirst({
    where: { userId },
    with: {
      org: {
        with: {
          subscriptions: {
            where: { status: { in: [...ACTIVE_SUBSCRIPTION_STATUSES] } },
            limit: 1,
          },
        },
      },
    },
  })
  if (!member?.org) return null
  const org = member.org
  const activeSub = org.subscriptions[0]
  return {
    org: { id: org.id, name: org.name, stripeCustomerId: org.stripeCustomerId },
    subscription: activeSub
      ? {
          status: activeSub.status,
          quantity: activeSub.quantity,
          planName: activeSub.planName,
          currentPeriodEnd: activeSub.currentPeriodEnd,
          cancelAtPeriodEnd: activeSub.cancelAtPeriodEnd,
        }
      : null,
  }
}

/** Get or create the user's org. Idempotent and race-safe:
 *  if two concurrent requests both try to create, the loser catches
 *  the unique constraint error and re-reads the winner's row. */
export async function ensureOrg(
  userId: string,
  userName: string,
): Promise<OrgInfo> {
  const db = getDb()
  const existing = await db.query.orgMember.findFirst({
    where: { userId },
    with: { org: true },
  })
  if (existing?.org) {
    return { id: existing.org.id, name: existing.org.name, stripeCustomerId: existing.org.stripeCustomerId }
  }

  const orgId = ulid()
  try {
    await db.batch([
      db.insert(schema.org).values({ id: orgId, name: userName }),
      db.insert(schema.orgMember).values({ orgId, userId, role: 'admin' }),
    ])
    return { id: orgId, name: userName, stripeCustomerId: null }
  } catch (err) {
    // Race: another request already created the org for this user.
    const winner = await db.query.orgMember.findFirst({
      where: { userId },
      with: { org: true },
    })
    if (winner?.org) {
      return { id: winner.org.id, name: winner.org.name, stripeCustomerId: winner.org.stripeCustomerId }
    }
    throw err
  }
}

// ── API Key helpers ─────────────────────────────────────────────────

export interface ApiKeyInfo {
  id: string
  name: string | null
  start: string | null
  createdAt: number
  expiresAt: number | null
  enabled: boolean | null
}

/** List API keys for a user. Returns metadata only (no raw key values). */
export async function listUserApiKeys(userId: string): Promise<ApiKeyInfo[]> {
  const db = getDb()
  const rows = await db.query.apikey.findMany({
    where: { referenceId: userId },
    orderBy: { createdAt: 'desc' },
    columns: { id: true, name: true, start: true, createdAt: true, expiresAt: true, enabled: true },
  })
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    start: row.start,
    createdAt: row.createdAt.getTime(),
    expiresAt: row.expiresAt ? row.expiresAt.getTime() : null,
    enabled: row.enabled,
  }))
}
