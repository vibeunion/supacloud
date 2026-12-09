import type { Database } from './db/database.js'
import { executeHasuraRead } from './graphql-hasura.js'
import { ApiError, type RequestContext } from './types.js'
import { errorProperty, isRecord } from './validation.js'

/**
 * Lite `/graphql/v1` executes Hasura-shaped reads as SQL in the caller's
 * transaction, so PostgreSQL GRANT and RLS apply (including `db-pre-request`
 * context initialization when present). It does not call pg_graphql and it does
 * not embed Postrust. Mutations, subscriptions, and `pg_graphql` Collection
 * documents are rejected instead of simulated.
 */
export const LITE_GRAPHQL_CONTRACT = {
  path: '/graphql/v1',
  dialect: 'postrust-hasura',
  hostedDialect: 'postrust-hasura',
  interchangeableWithHosted: true,
  limits: [
    'mutations-not-implemented',
    'subscriptions-not-implemented',
    'pg-graphql-collection-documents-rejected',
  ],
} as const

export interface GraphqlCapability {
  status: 'supported' | 'unsupported' | 'disabled' | 'unverified'
  extension: 'postrust-hasura'
  dialect: 'postrust-hasura'
  version?: string
  reason?: string
}

export interface GraphqlAllowedOperation {
  /** Operation name emitted by the compiler manifest. */
  name: string
  /** SHA-256 of the GraphQL printed document. */
  sha256: string
  /** Stored document, required when clients send only a persisted-query hash. */
  query?: string
}

export interface GraphqlOptions {
  /** true requires the extension at startup; false disables the endpoint; omitted auto-detects. */
  enabled?: boolean
  /** Allow HTTP GET GraphQL read queries via URL query parameters (default false). */
  allowGet?: boolean
  /** Restrict requests to the compiler-emitted operation manifest. */
  allowlist?: 'off' | 'enforce'
  /** Operations accepted when {@link allowlist} is `enforce`. */
  allowedOperations?: readonly GraphqlAllowedOperation[]
  /** Optional schema-qualified PL/pgSQL function to invoke in-transaction before GraphQL execution (e.g. `public.set_request_context`). */
  dbPreRequest?: string
  maxRequestBodyBytes?: number
  statementTimeoutMs?: number
  slowQueryThresholdMs?: number
  onRequest?: (metric: GraphqlRequestMetric) => void
}

export interface GraphqlRequestMetric {
  operationName?: string
  status: number
  durationMs: number
  slow: boolean
}

export async function inspectGraphql(): Promise<GraphqlCapability> {
  return { status: 'supported', extension: 'postrust-hasura', dialect: 'postrust-hasura' }
}

export class GraphqlHandler {
  readonly maxBytes: number
  readonly timeoutMs: number
  readonly slowQueryThresholdMs: number
  private readonly allowGet: boolean
  private readonly allowlist: 'off' | 'enforce'
  private readonly allowedOperations: readonly GraphqlAllowedOperation[]
  private readonly dbPreRequest: string | undefined
  private readonly onRequest: GraphqlOptions['onRequest']

  constructor(private db: Database, private capability: GraphqlCapability, options: GraphqlOptions = {}, private schemas = ['public']) {
    this.allowGet = options.allowGet === true
    this.allowlist = options.allowlist ?? 'off'
    this.allowedOperations = normalizeAllowedOperations(options.allowedOperations ?? [])
    this.dbPreRequest = options.dbPreRequest ? normalizePreRequestProc(options.dbPreRequest) : undefined
    this.maxBytes = positive(options.maxRequestBodyBytes ?? 1024 * 1024)
    this.timeoutMs = positive(options.statementTimeoutMs ?? 30_000)
    this.slowQueryThresholdMs = positive(options.slowQueryThresholdMs ?? 1_000)
    this.onRequest = options.onRequest
  }

  async handle(request: Request, context: RequestContext): Promise<Response> {
    const startedAt = performance.now()
    let operationName: string | undefined
    const finish = (result: Response): Response => {
      const durationMs = Math.round((performance.now() - startedAt) * 100) / 100
      this.onRequest?.({
        ...(operationName === undefined ? {} : { operationName }),
        status: result.status,
        durationMs,
        slow: durationMs >= this.slowQueryThresholdMs,
      })
      return result
    }
    if (this.capability.status !== 'supported') {
      return finish(response(this.capability.status === 'disabled' ? 404 : 501, {
        errors: [{ message: 'GraphQL is disabled.',
          extensions: { code: this.capability.reason ?? 'GRAPHQL_DISABLED' } }],
      }))
    }
    const method = request.method.toUpperCase()
    if (method !== 'POST' && !(this.allowGet && method === 'GET')) {
      return finish(response(405, { errors: [{ message: this.allowGet ? 'Use GET or POST for GraphQL requests.' : 'Use POST for GraphQL requests.' }] }, { allow: this.allowGet ? 'GET, POST' : 'POST' }))
    }
    try {
      let body: Record<string, unknown>
      if (method === 'GET') {
        const url = new URL(request.url)
        if (url.search.length > this.maxBytes) {
          throw new ApiError(413, { message: 'GraphQL request too large' })
        }
        const rawQuery = url.searchParams.get('query')
        const rawOpName = url.searchParams.get('operationName')
        const rawVariables = url.searchParams.get('variables')
        const rawExtensions = url.searchParams.get('extensions')
        let parsedVariables: unknown
        let parsedExtensions: unknown
        try {
          if (rawVariables !== null && rawVariables.trim() !== '') parsedVariables = JSON.parse(rawVariables)
          if (rawExtensions !== null && rawExtensions.trim() !== '') parsedExtensions = JSON.parse(rawExtensions)
        } catch {
          throw new ApiError(400, { message: 'Invalid GraphQL request' })
        }
        body = {
          ...(rawQuery !== null ? { query: rawQuery } : {}),
          ...(rawOpName !== null ? { operationName: rawOpName } : {}),
          ...(parsedVariables !== undefined ? { variables: parsedVariables } : {}),
          ...(parsedExtensions !== undefined ? { extensions: parsedExtensions } : {}),
        }
      } else {
        if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
          throw new ApiError(415, { message: 'GraphQL requests require application/json' })
        }
        const parsed: unknown = JSON.parse(await boundedBody(request, this.maxBytes))
        if (!isObject(parsed)) throw new ApiError(400, { message: 'Invalid GraphQL request' })
        body = parsed
      }
      if (
        (body["query"] !== undefined && (typeof body["query"] !== 'string' || !body["query"].trim())) ||
        (body["variables"] != null && !isObject(body["variables"])) ||
        (body["extensions"] != null && !isObject(body["extensions"])) ||
        (body["operationName"] != null && typeof body["operationName"] !== 'string')) {
        throw new ApiError(400, { message: 'Invalid GraphQL request' })
      }
      operationName = typeof body["operationName"] === 'string' ? body["operationName"] : undefined
      const query = typeof body["query"] === 'string' ? body["query"] : undefined
      const extensions = isRecord(body["extensions"]) ? body["extensions"] : undefined
      const allowlistRequest: GraphqlAllowlistRequest = {
        ...(query === undefined ? {} : { query }),
        ...(operationName === undefined ? {} : { operationName }),
        ...(extensions === undefined ? {} : { extensions }),
      }
      const resolved = this.allowlist === 'enforce'
        ? await resolveAllowedGraphqlOperation(allowlistRequest, this.allowedOperations)
        : query === undefined ? null : { query, ...(operationName === undefined ? {} : { operationName }) }
      if (resolved === null) {
        if (this.allowlist === 'enforce') {
          return finish(response(403, {
            errors: [{
              message: 'GraphQL operation is not allowlisted',
              extensions: { code: 'GRAPHQL_OPERATION_NOT_ALLOWED' },
            }],
          }))
        }
        throw new ApiError(400, { message: 'Invalid GraphQL request' })
      }
      const documentSource = resolved.query
      operationName = resolved.operationName
      const envelope = await this.db.withContext(context, async (query) => {
        await query<unknown>(`select set_config('statement_timeout', $1, true)`, [String(this.timeoutMs)])
        await applyDbPreRequest(query, this.dbPreRequest)
        return executeHasuraRead({
          query,
          schemas: this.schemas,
          source: documentSource,
          variableValues: isRecord(body["variables"]) ? body["variables"] : null,
          ...(operationName === undefined ? {} : { operationName }),
        })
      })
      return finish(response(200, envelope))
    } catch (error) {
      if (error instanceof ApiError) return finish(response(error.status, { errors: [{ message: error.message }] }))
      if (error instanceof SyntaxError) return finish(response(400, { errors: [{ message: 'Invalid JSON request' }] }))
      // Never return SQL, connection details or database exception text to callers.
      const code = errorProperty(error, 'errno') ?? errorProperty(error, 'code')
      const status = code === '42501' ? 403 : code === '57014' ? 504 : 500
      return finish(response(status, { errors: [{ message: 'GraphQL execution failed',
        extensions: { code: status === 403 ? 'GRAPHQL_ACCESS_DENIED' : status === 504 ? 'GRAPHQL_TIMEOUT' : 'GRAPHQL_EXECUTION_FAILED' } }] })
      )
    }
  }
}

export interface GraphqlAllowlistRequest {
  query?: string
  operationName?: string
  extensions?: Record<string, unknown>
}

/**
 * Resolve an allowlisted operation from either the document body or an
 * APQ-style sha256 hash. The hash is always checked against the exact document
 * bytes; an operationName alone is never sufficient.
 */
export async function resolveAllowedGraphqlOperation(
  request: GraphqlAllowlistRequest,
  allowed: readonly GraphqlAllowedOperation[],
): Promise<{ query: string; operationName?: string } | null> {
  if (allowed.length === 0) return null
  const persistedHash = persistedQueryHash(request.extensions)
  let entry: GraphqlAllowedOperation | undefined
  if (persistedHash !== undefined) {
    entry = allowed.find((candidate) => candidate.sha256 === persistedHash)
    if (entry === undefined) return null
  }
  if (request.query !== undefined) {
    const queryHash = await sha256Hex(request.query)
    if (entry !== undefined && entry.sha256 !== queryHash) return null
    entry ??= allowed.find((candidate) => candidate.sha256 === queryHash)
  }
  if (entry === undefined) return null
  if (request.operationName !== undefined && request.operationName !== entry.name) return null
  const query = request.query ?? entry.query
  if (query === undefined || query.trim() === "") return null
  return {
    query,
    ...(entry.name === undefined ? {} : { operationName: entry.name }),
  }
}

export async function sha256Hex(value: string): Promise<string> {
  // Bun's native hasher avoids the per-call async overhead of SubtleCrypto on
  // the request hot path. Browser/other runtimes keep the Web Crypto fallback.
  const bun = (globalThis as {
    Bun?: { CryptoHasher: new (algorithm: string) => { update(data: string): void; digest(encoding: 'hex'): string } }
  }).Bun
  if (bun !== undefined) {
    const hasher = new bun.CryptoHasher('sha256')
    hasher.update(value)
    return hasher.digest('hex')
  }
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function persistedQueryHash(extensions: Record<string, unknown> | undefined): string | undefined {
  const persisted = extensions?.['persistedQuery']
  if (!isRecord(persisted)) return undefined
  const hash = persisted['sha256Hash']
  if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/i.test(hash)) return undefined
  return hash.toLowerCase()
}

function normalizeAllowedOperations(entries: readonly GraphqlAllowedOperation[]): readonly GraphqlAllowedOperation[] {
  const byHash = new Map<string, GraphqlAllowedOperation>()
  for (const entry of entries) {
    if (typeof entry.name !== 'string' || entry.name.trim() === '') {
      throw new Error('GraphQL allowlist entries require a non-empty operation name')
    }
    if (typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(entry.sha256)) {
      throw new Error('GraphQL allowlist entries require a lowercase sha256 hash')
    }
    if (entry.query !== undefined && (typeof entry.query !== 'string' || entry.query.trim() === '')) {
      throw new Error('GraphQL allowlist query must be a non-empty string')
    }
    const sha256 = entry.sha256.toLowerCase()
    const previous = byHash.get(sha256)
    if (previous !== undefined && previous.name !== entry.name) {
      throw new Error('GraphQL allowlist cannot map one document hash to multiple operation names')
    }
    byHash.set(sha256, { ...entry, sha256 })
  }
  return [...byHash.values()]
}

async function boundedBody(request: Request, limit: number): Promise<string> {
  if (Number(request.headers.get('content-length')) > limit) throw new ApiError(413, { message: 'GraphQL request too large' })
  const reader = request.body?.getReader()
  if (!reader) throw new ApiError(400, { message: 'GraphQL request body required' })
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      size += chunk.value.byteLength
      if (size > limit) {
        await reader.cancel().catch(() => {})
        throw new ApiError(413, { message: 'GraphQL request too large' })
      }
      chunks.push(chunk.value)
    }
  } finally { reader.releaseLock() }
  return Buffer.concat(chunks).toString('utf8')
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
function positive(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647) throw new Error('GraphQL limits must be positive bounded integers')
  return value
}

function normalizePreRequestProc(proc: string): string {
  const trimmed = proc.trim()
  if (!/^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)?$/.test(trimmed)) {
    throw new Error(`Invalid dbPreRequest procedure identifier: ${proc}`)
  }
  return trimmed.includes('.') ? trimmed : `public.${trimmed}`
}

async function applyDbPreRequest(
  query: <T = unknown>(sql: string, params?: unknown[]) => Promise<{ rows: T[] }>,
  explicitProc: string | undefined,
): Promise<void> {
  const proc = explicitProc ?? 'public.set_request_context'
  const existsRes = await query<{ exists?: boolean }>(
    `select to_regprocedure($1) is not null as exists`,
    [`${proc}()`],
  )
  const exists = existsRes.rows[0]?.exists === true
  if (!exists) {
    if (explicitProc) {
      throw new ApiError(500, { message: `Configured db-pre-request procedure '${proc}' not found` })
    }
    return
  }
  const [schema, name] = proc.split('.')
  const quote = (id: string) => `"${id.replaceAll('"', '""')}"`
  await query<unknown>(`select ${quote(schema!)}.${quote(name!)}()`)
}
function response(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store', ...headers } })
}
