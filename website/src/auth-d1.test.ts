// Verifies native Worker D1, Drizzle RC.6, and Better Auth 1.7.32 with
// @better-auth/drizzle-adapter/relations-v2 inside real workerd.

import { env } from 'cloudflare:workers'
import { beforeAll, describe, expect, test } from 'vitest'
import * as orm from 'drizzle-orm'
import * as schema from 'db/schema'
import { getAuthTables } from 'better-auth/db'
import { makeSignature } from 'better-auth/crypto'
import { Table, getTableColumns, is } from 'drizzle-orm'
import { ensureOrg, getAuth, getDb, getSession, getSessionWithApiKey, listUserApiKeys, requireSession } from './db.ts'
import { normalizeAuthRedirectPath } from './auth-redirect.ts'

import m01 from '../../db/drizzle/20260622202126_tense_black_panther/migration.sql?raw'
import m02 from '../../db/drizzle/20260713000000_cloud_subscriptions/migration.sql?raw'
import m03 from '../../db/drizzle/20260714000000_cloud_session_slots/migration.sql?raw'
import m04 from '../../db/drizzle/20260720000000_proxy_spend_tracking/migration.sql?raw'
import m05 from '../../db/drizzle/20260721000000_api_keys/migration.sql?raw'
import m06 from '../../db/drizzle/20260722000000_cloud_spend_budget/migration.sql?raw'

const MIGRATIONS = [m01, m02, m03, m04, m05, m06]

function splitSqlStatements(sqlText: string): string[] {
  return sqlText
    .split(';')
    .map((part) => {
      return part
        .split('\n')
        .filter((line) => !line.trim().startsWith('--'))
        .join('\n')
        .trim()
    })
    .filter(Boolean)
}

async function applyMigrations() {
  for (const migration of MIGRATIONS) {
    for (const stmt of splitSqlStatements(migration)) {
      await env.DB.prepare(stmt).run()
    }
  }
}

async function seedUserAndSession({
  id,
  email,
  name,
  token,
}: {
  id: string
  email: string
  name: string
  token: string
}) {
  const db = getDb()
  const now = new Date()
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000)
  await db.batch([
    db.insert(schema.user).values({
      id,
      email,
      name,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    }),
    db.insert(schema.session).values({
      id: `sess_${id}`,
      userId: id,
      token,
      expiresAt,
      createdAt: now,
      updatedAt: now,
    }),
  ])
}

describe('Worker D1 + Drizzle RC.6 + Better Auth 1.7.32', () => {
  beforeAll(async () => {
    // Provide test secrets on env if not supplied via process.env
    const mutableEnv = env as Record<string, unknown>
    mutableEnv.BETTER_AUTH_SECRET ??= 'test-secret-key-at-least-32-characters-long!!'
    mutableEnv.BETTER_AUTH_URL ??= 'https://playwriter.dev'
    mutableEnv.GOOGLE_CLIENT_ID ??= 'test-google-client-id'
    mutableEnv.GOOGLE_CLIENT_SECRET ??= 'test-google-client-secret'
    await applyMigrations()
  })

  test('Better Auth expected tables and columns match db/schema', () => {
    const auth = getAuth()
    const expectedTables = getAuthTables(auth.options)
    const schemaTables = new Map<string, Record<string, { notNull: boolean }>>()
    for (const [name, value] of Object.entries(schema)) {
      if (!is(value, Table)) continue
      schemaTables.set(name, getTableColumns(value as Table) as Record<string, { notNull: boolean }>)
    }

    for (const [tableKey, tableDef] of Object.entries(expectedTables)) {
      if (tableDef.disableMigrations) continue
      const modelName = tableDef.modelName || tableKey
      const drizzleCols = schemaTables.get(modelName)
      expect(drizzleCols, `missing table ${modelName}`).toBeDefined()
      expect(drizzleCols?.id, `missing id column on ${modelName}`).toBeDefined()
      for (const [fieldKey, fieldDef] of Object.entries(tableDef.fields)) {
        const colName = fieldDef.fieldName || fieldKey
        expect(drizzleCols?.[colName], `missing column ${modelName}.${colName}`).toBeDefined()
      }
    }
  })

  test('native D1 batch handles empty findFirst, populated reads, timestamp_ms Dates, and meta.changes', async () => {
    const db = getDb()
    await seedUserAndSession({
      id: 'usr_batch_1',
      email: 'batch@example.com',
      name: 'Batch User',
      token: 'tok_batch_1',
    })

    const [missingUser, foundUser, allSessions] = await db.batch([
      db.query.user.findFirst({ where: { id: 'does-not-exist' } }),
      db.query.user.findFirst({
        where: { id: 'usr_batch_1' },
        with: { sessions: true },
      }),
      db.query.session.findMany({ where: { userId: 'usr_batch_1' } }),
    ] as const)

    expect(missingUser).toBeUndefined()
    expect(foundUser?.email).toBe('batch@example.com')
    expect(foundUser?.createdAt).toBeInstanceOf(Date)
    expect(foundUser?.sessions).toHaveLength(1)
    expect(foundUser?.sessions[0]?.expiresAt).toBeInstanceOf(Date)
    expect(allSessions).toHaveLength(1)

    const updateRes = await db
      .update(schema.user)
      .set({ name: 'Batch User Updated', updatedAt: new Date() })
      .where(orm.eq(schema.user.id, 'usr_batch_1'))
    expect(updateRes.meta.changes).toBe(1)

    const org1 = await ensureOrg('usr_batch_1', 'Batch User')
    const org2 = await ensureOrg('usr_batch_1', 'Batch User')
    expect(org1.id).toBe(org2.id)
  })

  test('device flow validates client_id, enforces slow_down, and atomically redeems once', async () => {
    await seedUserAndSession({
      id: 'usr_device_1',
      email: 'device@example.com',
      name: 'Device User',
      token: 'tok_device_user',
    })
    const auth = getAuth()

    // 1. Unknown client_id is rejected on /device/code
    const badCodeRes = await auth.handler(
      new Request('https://playwriter.dev/api/auth/device/code', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_id: 'untrusted-cli' }),
      }),
    )
    expect(badCodeRes.status).toBe(400)
    expect(await badCodeRes.json()).toMatchObject({ error: 'invalid_client' })

    // 2. Allowed client_id succeeds
    const codeRes = await auth.handler(
      new Request('https://playwriter.dev/api/auth/device/code', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_id: 'playwriter-cli' }),
      }),
    )
    expect(codeRes.status).toBe(200)
    const codeBody = (await codeRes.json()) as {
      device_code: string
      user_code: string
      verification_uri_complete: string
      interval: number
    }
    expect(codeBody.device_code).toBeTruthy()
    expect(codeBody.user_code).toBeTruthy()
    expect(codeBody.verification_uri_complete).toContain(`/device?user_code=${codeBody.user_code}`)

    // 3. Unknown client_id is rejected on /device/token
    const badTokenRes = await auth.handler(
      new Request('https://playwriter.dev/api/auth/device/token', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          device_code: codeBody.device_code,
          client_id: 'untrusted-cli',
        }),
      }),
    )
    expect(badTokenRes.status).toBe(400)
    expect(await badTokenRes.json()).toMatchObject({ error: 'invalid_client' })

    // 4. First poll returns authorization_pending; immediate second poll returns slow_down
    const pendingRes = await auth.handler(
      new Request('https://playwriter.dev/api/auth/device/token', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          device_code: codeBody.device_code,
          client_id: 'playwriter-cli',
        }),
      }),
    )
    expect(pendingRes.status).toBe(400)
    expect(await pendingRes.json()).toMatchObject({ error: 'authorization_pending' })

    const slowDownRes = await auth.handler(
      new Request('https://playwriter.dev/api/auth/device/token', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          device_code: codeBody.device_code,
          client_id: 'playwriter-cli',
        }),
      }),
    )
    expect(slowDownRes.status).toBe(400)
    expect(await slowDownRes.json()).toMatchObject({ error: 'slow_down' })

    // 5. Claim and approve device code using bearer-authenticated user session
    const userHeaders = new Headers({ authorization: 'Bearer tok_device_user' })
    const verified = await auth.api.deviceVerify({
      query: { user_code: codeBody.user_code },
      headers: userHeaders,
    })
    expect(verified).toMatchObject({
      user_code: codeBody.user_code,
      status: 'pending',
      client_id: 'playwriter-cli',
    })

    await auth.api.deviceApprove({
      body: { userCode: codeBody.user_code },
      headers: userHeaders,
    })

    // Clear lastPolledAt so redemption isn't throttled by the slow_down check above
    const db = getDb()
    await db
      .update(schema.deviceCode)
      .set({ lastPolledAt: null })
      .where(orm.eq(schema.deviceCode.deviceCode, codeBody.device_code))

    // 6. Two simultaneous redemptions produce exactly one session (consumeOne atomic)
    const makeRedeemRequest = () => {
      return auth.handler(
        new Request('https://playwriter.dev/api/auth/device/token', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
            device_code: codeBody.device_code,
            client_id: 'playwriter-cli',
          }),
        }),
      )
    }
    const [r1, r2] = await Promise.all([makeRedeemRequest(), makeRedeemRequest()])
    const statuses = [r1.status, r2.status].sort()
    expect(statuses).toEqual([200, 400])

    const winner = r1.status === 200 ? r1 : r2
    const loser = r1.status === 200 ? r2 : r1
    const winnerBody = (await winner.json()) as { access_token: string; token_type: string }
    const loserBody = (await loser.json()) as { error: string }
    expect(winnerBody.access_token).toBeTruthy()
    expect(winnerBody.token_type).toBe('Bearer')
    expect(loserBody.error).toBe('invalid_grant')

    // 7. Redeemed Bearer token works with getSession, requireSession, and getSessionWithApiKey
    const bearerReq = new Request('https://playwriter.dev/api/cloud/status', {
      headers: { authorization: `Bearer ${winnerBody.access_token}` },
    })
    const sess = await getSession(bearerReq)
    expect(sess?.userId).toBe('usr_device_1')
    const reqSess = await requireSession(bearerReq)
    expect(reqSess.userId).toBe('usr_device_1')
    const apiSess = await getSessionWithApiKey(bearerReq)
    expect(apiSess?.userId).toBe('usr_device_1')

    // 8. Real cookieCache flow: signed session_token cookie -> GET /api/auth/get-session
    // emits __Secure-better-auth.session_data (validates timestamp_ms -> Date in z.date()),
    // serves cached session after DB row deletion, and returns null with disableCookieCache.
    const secret = (env as Record<string, unknown>).BETTER_AUTH_SECRET as string
    const signature = await makeSignature(winnerBody.access_token, secret)
    const signedSessionCookie = `__Secure-better-auth.session_token=${encodeURIComponent(`${winnerBody.access_token}.${signature}`)}`
    const getSessionRes = await auth.handler(
      new Request('https://playwriter.dev/api/auth/get-session', {
        headers: { cookie: signedSessionCookie },
      }),
    )
    expect(getSessionRes.status).toBe(200)
    const setCookies = getSessionRes.headers.getSetCookie()
    const sessionDataCookie = setCookies
      .map((c) => c.split(';')[0]!)
      .find((c) => c.startsWith('__Secure-better-auth.session_data='))
    expect(sessionDataCookie).toBeTruthy()

    const cachedCookieHeader = `${signedSessionCookie}; ${sessionDataCookie}`
    // Delete DB session row to prove cookieCache genuinely serves the cached Date payload
    await db.delete(schema.session).where(orm.eq(schema.session.token, winnerBody.access_token))
    const cachedSess = await getSession(
      new Request('https://playwriter.dev/dashboard', { headers: { cookie: cachedCookieHeader } }),
    )
    expect(cachedSess?.userId).toBe('usr_device_1')

    // With disableCookieCache (used by /login and /device), revoked session returns null
    const revokedSess = await getSession(
      new Request('https://playwriter.dev/device', { headers: { cookie: cachedCookieHeader } }),
      { disableCookieCache: true },
    )
    expect(revokedSess).toBeNull()

    // 9. Invalid bearer token and invalid x-api-key (short + full-length) return null cleanly (not 500)
    expect(
      await getSessionWithApiKey(
        new Request('https://playwriter.dev/api/cloud/status', {
          headers: { authorization: 'Bearer invalid_token_xyz' },
        }),
      ),
    ).toBeNull()
    expect(
      await getSessionWithApiKey(
        new Request('https://playwriter.dev/api/cloud/status', {
          headers: { 'x-api-key': 'pw_invalid_key_xyz' },
        }),
      ),
    ).toBeNull()
    expect(
      await getSessionWithApiKey(
        new Request('https://playwriter.dev/api/cloud/status', {
          headers: { 'x-api-key': `pw_${'a'.repeat(64)}` },
        }),
      ),
    ).toBeNull()

    // 10. Better Auth adapter joined session read and bulk count work on D1
    const ctx = await auth.$context
    const joined = await ctx.adapter.findOne<{ id: string; user: { email: string } }>({
      model: 'session',
      where: [{ field: 'token', value: 'tok_device_user' }],
      join: { user: true },
    })
    expect(joined?.user?.email).toBe('device@example.com')
    const sessionCount = await ctx.adapter.count({
      model: 'session',
      where: [{ field: 'userId', value: 'usr_device_1' }],
    })
    expect(sessionCount).toBeGreaterThanOrEqual(1)
  })

  test('API key creation, x-api-key session resolution, listing, revocation, and user cascade delete', async () => {
    await seedUserAndSession({
      id: 'usr_apikey_1',
      email: 'apikey@example.com',
      name: 'Key User',
      token: 'tok_apikey_user',
    })
    const auth = getAuth()
    const created = await auth.api.createApiKey({
      body: {
        name: 'CI Key',
        prefix: 'pw_',
        userId: 'usr_apikey_1',
      },
    })
    expect(created.key.startsWith('pw_')).toBe(true)

    const listed = await listUserApiKeys('usr_apikey_1')
    expect(listed).toHaveLength(1)
    expect(typeof listed[0]?.createdAt).toBe('number')
    expect(listed[0]?.name).toBe('CI Key')

    const apiKeyReq = new Request('https://playwriter.dev/api/cloud/status', {
      headers: { 'x-api-key': created.key },
    })
    const resolved = await getSessionWithApiKey(apiKeyReq)
    expect(resolved?.userId).toBe('usr_apikey_1')

    // Regression: x-api-key paired with dummy cookie or bearer MUST NOT authenticate getSession()
    expect(
      await getSession(
        new Request('https://playwriter.dev/dashboard', {
          headers: { 'x-api-key': created.key, cookie: 'dummy=1' },
        }),
      ),
    ).toBeNull()
    expect(
      await getSession(
        new Request('https://playwriter.dev/dashboard', {
          headers: { 'x-api-key': created.key, authorization: 'Bearer invalid_token' },
        }),
      ),
    ).toBeNull()

    await auth.api.deleteApiKey({
      body: { keyId: created.id },
      headers: new Headers({ authorization: 'Bearer tok_apikey_user' }),
    })
    expect(await listUserApiKeys('usr_apikey_1')).toHaveLength(0)

    // Deleting user cascades to sessions and org memberships
    await ensureOrg('usr_apikey_1', 'Key User')
    const db = getDb()
    await db.delete(schema.user).where(orm.eq(schema.user.id, 'usr_apikey_1'))
    const [remainingSessions, remainingMembers] = await db.batch([
      db.query.session.findMany({ where: { userId: 'usr_apikey_1' } }),
      db.query.orgMember.findMany({ where: { userId: 'usr_apikey_1' } }),
    ] as const)
    expect(remainingSessions).toHaveLength(0)
    expect(remainingMembers).toHaveLength(0)
  })

  test('normalizeAuthRedirectPath preserves device callbacks and blocks open redirects', () => {
    expect(normalizeAuthRedirectPath('/device?user_code=ABCD1234')).toBe('/device?user_code=ABCD1234')
    expect(normalizeAuthRedirectPath('/device.rsc?user_code=ABCD1234&__rsc=1')).toBe('/device?user_code=ABCD1234')
    expect(normalizeAuthRedirectPath('https://evil.example/phish')).toBe('/dashboard')
    expect(normalizeAuthRedirectPath('//evil.example/phish')).toBe('/dashboard')
    expect(normalizeAuthRedirectPath('/\\evil.example/phish')).toBe('/dashboard')
    expect(normalizeAuthRedirectPath('/foo/..//evil.example/phish')).toBe('/dashboard')
    expect(normalizeAuthRedirectPath('/.//evil.example/phish')).toBe('/dashboard')
    expect(normalizeAuthRedirectPath(undefined)).toBe('/dashboard')
  })
})
