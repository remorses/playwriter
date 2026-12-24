// Verifies db/src/node.ts D1 HTTP sqlite-proxy semantics:
// - omits batch so non-atomic Promise.all batches are impossible
// - routes array vs object rowMode to /raw vs /query
// - returns undefined for empty get() queries and meta.changes for run()
// - decodes timestamp_ms and boolean values with d1Codecs

import { describe, expect, test } from 'vitest'
import * as orm from 'drizzle-orm'
import { getDb, schema } from './node.ts'

function createJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('db/src/node.ts D1 HTTP proxy', () => {
  test('rejects db.batch() without issuing HTTP requests', async () => {
    let calls = 0
    const db = getDb({
      accountId: 'acc_1',
      databaseId: 'db_1',
      token: 'tok_1',
      fetch: async () => {
        calls++
        return createJsonResponse({ success: true, result: [{ results: [] }] })
      },
    })

    await expect(
      db.batch([
        db.select().from(schema.user),
        db.select().from(schema.org),
      ]),
    ).rejects.toThrow(/batch/i)
    expect(calls).toBe(0)
  })

  test('handles empty get(), array /raw reads with d1Codecs, object /query reads, and run() metadata', async () => {
    const requests: Array<{ url: string; sql: string; params: unknown[] }> = []
    const createdAtMs = 1_750_000_000_000

    const db = getDb({
      accountId: 'acc_1',
      databaseId: 'db_1',
      token: 'tok_1',
      fetch: async (input, init) => {
        const url = String(input)
        const body = JSON.parse(String(init?.body ?? '{}')) as { sql: string; params: unknown[] }
        requests.push({ url, sql: body.sql, params: body.params })

        if (body.params.includes('missing')) {
          return createJsonResponse({
            success: true,
            result: [{ results: { columns: [], rows: [] } }],
          })
        }

        if (body.sql.startsWith('update ')) {
          return createJsonResponse({
            success: true,
            result: [{ results: [], success: true, meta: { changes: 1 } }],
          })
        }

        if (url.endsWith('/raw')) {
          return createJsonResponse({
            success: true,
            result: [
              {
                results: {
                  columns: ['id', 'name', 'email', 'email_verified', 'image', 'created_at', 'updated_at'],
                  rows: [['usr_1', 'Tommy', 'tommy@example.com', 1, null, createdAtMs, createdAtMs]],
                },
              },
            ],
          })
        }

        return createJsonResponse({
          success: true,
          result: [
            {
              results: [
                {
                  id: 'usr_1',
                  name: 'Tommy',
                  email: 'tommy@example.com',
                  email_verified: 1,
                  image: null,
                  created_at: createdAtMs,
                  updated_at: createdAtMs,
                },
              ],
            },
          ],
        })
      },
    })

    // Empty get() returns undefined (not [] or { id: undefined })
    const missing = await db.query.user.findFirst({ where: { id: 'missing' } })
    expect(missing).toBeUndefined()

    // Populated select() uses /raw array mode and decodes boolean + timestamp_ms via d1Codecs
    const users = await db.select().from(schema.user)
    expect(users).toHaveLength(1)
    expect(users[0]?.emailVerified).toBe(true)
    expect(users[0]?.createdAt).toBeInstanceOf(Date)
    expect(users[0]?.createdAt.getTime()).toBe(createdAtMs)
    expect(requests.some((r) => r.url.endsWith('/d1/database/db_1/raw'))).toBe(true)

    // Write returns D1 statement result including meta.changes
    const runResult = await db
      .update(schema.user)
      .set({ name: 'Tommaso' })
      .where(orm.eq(schema.user.id, 'usr_1'))
    expect(runResult).toMatchObject({ success: true, meta: { changes: 1 } })
    expect(requests[requests.length - 1]?.url).toContain('/d1/database/db_1/query')
  })

  test('surfaces HTTP status on non-JSON edge errors and rejects statement-level failures', async () => {
    const htmlErrorDb = getDb({
      accountId: 'acc_1',
      databaseId: 'db_1',
      token: 'tok_1',
      fetch: async () => new Response('<html>Bad Gateway</html>', { status: 502 }),
    })
    const htmlErr = await htmlErrorDb.select().from(schema.user).catch((err) => err)
    expect(htmlErr).toBeInstanceOf(Error)
    expect((htmlErr.cause as Error)?.message).toMatch(/HTTP 502.*Bad Gateway/)

    const statementFailDb = getDb({
      accountId: 'acc_1',
      databaseId: 'db_1',
      token: 'tok_1',
      fetch: async () => createJsonResponse({ success: true, result: [{ success: false }] }),
    })
    const stmtErr = await statementFailDb.select().from(schema.user).catch((err) => err)
    expect(stmtErr).toBeInstanceOf(Error)
    expect((stmtErr.cause as Error)?.message).toMatch(/D1 statement failed/)
  })
})
