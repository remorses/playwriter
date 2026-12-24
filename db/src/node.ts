// Node.js entrypoint for the Playwriter D1 schema.
// Uses drizzle-orm/sqlite-proxy plus Cloudflare's D1 HTTP API for single-statement
// scripts outside Cloudflare Workers. Intentionally omits `batch` because parallel
// HTTP calls are not atomic; use Wrangler getPlatformProxy() or native D1 for batches.

import { d1Codecs } from 'drizzle-orm/d1'
import { drizzle, type SqliteProxyExecutors } from 'drizzle-orm/sqlite-proxy'
import * as schema from './schema.ts'

export { schema }

export interface D1HttpOptions {
  accountId?: string
  databaseId?: string
  token?: string
  fetch?: typeof globalThis.fetch
}

interface D1ApiError {
  code?: number
  message?: string
}

interface D1StatementMeta {
  changes?: number
  last_row_id?: number
  duration?: number
  rows_read?: number
  rows_written?: number
}

interface D1StatementResult {
  results?: Record<string, any>[] | { columns?: string[]; rows?: any[][] }
  success?: boolean
  meta?: D1StatementMeta
}

function getRequiredEnv(name: string, override?: string): string {
  const value = override ?? process.env[name]
  if (!value) {
    throw new Error(`Missing required D1 environment variable: ${name}`)
  }
  return value
}

async function queryD1({
  sql,
  params,
  endpoint,
  options,
}: {
  sql: string
  params: any[]
  endpoint: 'raw' | 'query'
  options?: D1HttpOptions
}): Promise<D1StatementResult> {
  const accountId = getRequiredEnv('CLOUDFLARE_ACCOUNT_ID', options?.accountId)
  const databaseId = getRequiredEnv('CLOUDFLARE_DATABASE_ID', options?.databaseId)
  const token = getRequiredEnv('CLOUDFLARE_D1_TOKEN', options?.token)
  const fetchFn = options?.fetch ?? globalThis.fetch

  const response = await fetchFn(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${databaseId}/${endpoint}`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ sql, params }),
    },
  )

  const rawText = await response.text()
  let data: {
    success?: boolean
    errors?: D1ApiError[]
    result?: D1StatementResult[]
  } | null = null

  try {
    data = JSON.parse(rawText) as {
      success?: boolean
      errors?: D1ApiError[]
      result?: D1StatementResult[]
    } | null
  } catch {
    const snippet = rawText.trim().slice(0, 200)
    throw new Error(
      `Invalid D1 response (HTTP ${response.status})${snippet ? `: ${snippet}` : ''}`,
    )
  }

  if (!data || typeof data !== 'object' || typeof data.success !== 'boolean') {
    throw new Error(`Invalid D1 response (HTTP ${response.status})`)
  }

  if (!data.success || !response.ok) {
    const errors = Array.isArray(data.errors)
      ? data.errors
          .filter((error) => typeof error?.code === 'number' && typeof error?.message === 'string')
          .map((error) => `${error.code}: ${error.message}`)
          .join('\n')
      : ''

    throw new Error(errors || `D1 request failed (HTTP ${response.status})`)
  }

  if (!Array.isArray(data.result) || data.result.length === 0) {
    throw new Error('Invalid D1 response: missing result')
  }

  const statement = data.result[0]!
  if (statement.success === false) {
    throw new Error(`D1 statement failed (HTTP ${response.status})`)
  }

  return statement
}

function extractArrayRows(statement: D1StatementResult): any[][] {
  const results = statement.results
  if (results && !Array.isArray(results) && Array.isArray(results.rows)) {
    return results.rows
  }
  if (Array.isArray(results)) {
    return results.map((row) => Object.values(row))
  }
  return []
}

function extractObjectRows(statement: D1StatementResult): Record<string, any>[] {
  return Array.isArray(statement.results) ? statement.results : []
}

export function getDb(options?: D1HttpOptions) {
  async function all(sql: string, params: any[], rowMode?: 'array'): Promise<any[][]>
  async function all(sql: string, params: any[], rowMode: 'object'): Promise<Record<string, any>[]>
  async function all(sql: string, params: any[], rowMode?: 'array' | 'object'): Promise<any[][] | Record<string, any>[]>
  async function all(sql: string, params: any[], rowMode: 'array' | 'object' = 'array') {
    const statement = await queryD1({
      sql,
      params,
      endpoint: rowMode === 'array' ? 'raw' : 'query',
      options,
    })
    return rowMode === 'array' ? extractArrayRows(statement) : extractObjectRows(statement)
  }

  async function get(sql: string, params: any[], rowMode?: 'array'): Promise<any[] | undefined>
  async function get(sql: string, params: any[], rowMode: 'object'): Promise<Record<string, any> | undefined>
  async function get(sql: string, params: any[], rowMode?: 'array' | 'object'): Promise<any[] | Record<string, any> | undefined>
  async function get(
    sql: string,
    params: any[],
    rowMode: 'array' | 'object' = 'array',
  ): Promise<any[] | Record<string, any> | undefined> {
    const statement = await queryD1({
      sql,
      params,
      endpoint: rowMode === 'array' ? 'raw' : 'query',
      options,
    })
    return rowMode === 'array' ? extractArrayRows(statement)[0] : extractObjectRows(statement)[0]
  }

  const executors: SqliteProxyExecutors<D1StatementResult> = {
    all,
    get,
    run: (sql, params) => queryD1({ sql, params, endpoint: 'query', options }),
  }

  return drizzle(executors, { relations: schema.relations, codecs: d1Codecs })
}
