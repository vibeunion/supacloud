/**
 * SupaCloud Lite - a pure-JS, Docker-free Supabase backend on PGlite that speaks
 * the same wire protocols as hosted Supabase, so the official supabase-js
 * SDK works unchanged.
 *
 * The core is a fetch handler (Request → Response): serve it over HTTP in
 * Node, or call it in-process in the browser by passing it as supabase-js's
 * `global.fetch`.
 */
import { AuthHandler } from './auth/handler.js'
import { RateLimiter } from './auth/rate-limit.js'
import { InboxMailer } from './auth/inbox.js'
import { SmsInbox } from './auth/sms-inbox.js'
import { loadAuthSettings } from './auth/settings.js'
import { LogBuffer } from './log-buffer.js'
import { FunctionsHandler, type FunctionRegistryValue } from './functions/handler.js'
import { installPgredisShim, PgredisCache } from './functions/pgredis.js'
import { Database } from './db/database.js'
import { mintProjectApiKeys, verifyJwt } from './jwt.js'
import { RealtimeEngine } from './realtime/engine.js'
import { RestHandler } from './rest/handler.js'
import { MemoryStorageDriver } from './storage/driver.js'
import { StorageHandler } from './storage/handler.js'
import { S3Handler } from './storage/s3.js'
import { WebhooksService, type WebhookDelivery } from './webhooks/service.js'
import { CronService } from './cron/service.js'
import { NetService, type NetDelivery } from './net/service.js'
import { RetentionService } from './retention/service.js'
import type { AppHostRuntimeHandle, BackendConfig, Mailer, MigrationFile, RequestContext, SmsSender } from './types.js'
import { assertSecretsSafe, isNetworkExposed } from './security.js'
import { GraphqlHandler, inspectGraphql, type GraphqlCapability } from './graphql.js'
import { runtimeMode } from './functions/profile.js'
import { ApiError } from './types.js'
import { validateExternalIdentityClaims } from './identity.js'
import { inspectDb, type TableInfo } from './db/inspect.js'
import { renderLiteStudioHtml } from './studio-ui.js'
import {
  TraceBuffer,
  createLiteSpanId,
  createLiteTraceId,
  detectLiteLayer,
  ingestOtlpJsonToTraceBuffer,
  parseLiteTraceparent,
  renderLiteTraceWaterfallHtml,
  type LiteTraceLayer,
  type LiteTraceSpan,
} from './trace-buffer.js'

export * from './types.js'
export { Database } from './db/database.js'
export { createPgliteEngine } from './db/pglite-engine.js'
export {
  migratePgliteDataDir,
  PgliteDataDirVersionError,
  PGLITE_POSTGRES_MAJOR,
} from './db/pglite-migration.js'
export { MemoryStorageDriver } from './storage/driver.js'
export { InboxMailer, type InboxEntry } from './auth/inbox.js'
export { SmsInbox, type SmsInboxEntry } from './auth/sms-inbox.js'
export { LogBuffer, type LogEntry, type LogLevel } from './log-buffer.js'
export { RealtimeEngine, type RealtimeSocketLike } from './realtime/engine.js'
export { signJwt, verifyJwt, decodeJwt } from './jwt.js'
export {
  FunctionsHandler,
  VERIFIED_JWT_SUBJECT_HEADER,
  isFrameworkRouterHandler,
  toFunctionLocalUrl,
  type EdgeFunction,
  type FrameworkObjectHandler,
  type FunctionCapabilities,
  type FunctionContext,
  type FunctionFramework,
  type FunctionHandler,
  type FunctionLimits,
  type FunctionRegistryValue,
  type LoadedFunction,
} from './functions/handler.js'
export { type PgredisCacheBinding } from './functions/pgredis.js'
export { generateTypes } from './gen-types.js'
export { installEdgeRuntimeShim } from './functions/edge-runtime-shim.js'
export { WebhooksService, type WebhookConfig, type WebhookDelivery } from './webhooks/service.js'
export { CronService, cronMatches } from './cron/service.js'
export { NetService, type NetDelivery } from './net/service.js'
export { RetentionService, type RetentionConfig } from './retention/service.js'
export { snapshotSchema, diffSchemas, type SchemaSnapshot } from './db/schema-diff.js'
export { inspectDb, type TableInfo }
export type { GraphqlRequestMetric } from './graphql.js'
export { TraceBuffer, renderLiteTraceWaterfallHtml, type LiteTraceSpan, type LiteTraceLayer } from './trace-buffer.js'
export { renderLiteStudioHtml, type LiteStudioUiOptions } from './studio-ui.js'

/**
 * A running SupaCloud Lite backend. The one field a consumer always needs is
 * {@link SupaCloudLiteBackend.fetch}; the rest expose the underlying services for
 * advanced/embedded use (in-process realtime, manual migrations, log access).
 * Returned by {@link createBackend}.
 */
export interface SupaCloudLiteBackend {
  graphql: GraphqlCapability
  /** The whole backend as a fetch handler. Pass to supabase-js as global.fetch for in-process use. */
  fetch: typeof fetch
  /** The database engine wrapper - run raw SQL, inspect schema, apply migrations. */
  db: Database
  /** Realtime (Postgres CDC → WebSocket) engine backing supabase.channel(). */
  realtime: RealtimeEngine
  /** Edge-function registry/dispatcher backing supabase.functions.invoke(). */
  functions: FunctionsHandler
  /** Database-webhook service (HTTP requests fired on row changes). */
  webhooks: WebhooksService
  /** pg_cron emulation scheduler. */
  cron: CronService
  /** pg_net emulation sender (net.http_* queue drain). */
  net: NetService
  /** Background sweeper that purges expired tokens and aged-out audit rows. */
  retention: RetentionService
  /** JWT for the anon role - use as supabase-js's supabaseKey. */
  anonKey: string
  /** JWT for the service_role - bypasses RLS. */
  serviceRoleKey: string
  /** Secret used to sign/verify every JWT (the resolved value, incl. the default). */
  jwtSecret: string
  /** Recent server logs (also surfaced in the Studio Logs pane). */
  logs: LogBuffer
  /** In-memory W3C Trace Waterfall span ring buffer for local dev debugging. */
  traces: TraceBuffer
  /** Captured dev email inbox mounted only on loopback, or null when disabled or replaced. */
  inbox: InboxMailer | null
  /** Independent captured dev SMS inbox mounted only on loopback, or null when a sender is configured/exposed. */
  smsInbox: SmsInbox | null
  /** Apply additional migrations at runtime. */
  migrate: (migrations: MigrationFile[], seedSql?: string) => Promise<string[]>
  /** Attach a local multi-process AppHost handle after HTTP server startup. */
  setAppHost: (handle: AppHostRuntimeHandle | null) => void
  /** Tear down every background service and close the database. Idempotent-safe to await once. */
  close: () => Promise<void>
}

const CORS_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD',
  'access-control-allow-headers':
    'authorization, apikey, content-type, prefer, accept, accept-profile, content-profile, range, x-upsert, x-client-info, x-supabase-api-version, cache-control, x-amz-content-sha256, x-amz-date, x-amz-security-token, x-amz-copy-source, x-amz-metadata-directive, x-amz-sdk-checksum-algorithm, x-amz-checksum-mode',
  'access-control-expose-headers': 'content-range, range-unit, content-profile, etag, x-amz-request-id, x-amz-version-id',
  'access-control-max-age': '86400',
}

/**
 * Build a running SupaCloud Lite backend from {@link BackendConfig}. Wires the
 * database, auth, storage, realtime, edge functions, and the background
 * services (webhooks/cron/net/retention), mints the anon/service_role keys, and
 * returns a {@link SupaCloudLiteBackend} whose `fetch` handles every Supabase wire
 * route.
 *
 * All config is optional: with an empty config it boots an in-memory PGlite
 * backend on the Supabase local-dev defaults. If any startup step throws (e.g. a
 * failing migration), every handle opened so far is torn down before the error
 * propagates, so a failed construction never leaks the engine or a timer.
 *
 * @throws Error from {@link assertSecretsSafe} when bound to a network-exposed
 *   host with a weak/default JWT secret or a derived vault key.
 */
export async function createBackend(config: BackendConfig = {}): Promise<SupaCloudLiteBackend> {
  const mode = runtimeMode(config.runtimeMode)
  const jwtSecret = config.jwtSecret ?? randomSecret()
  const apiUrl = config.apiUrl ?? 'http://localhost:54321'
  const siteUrl = config.siteUrl ?? apiUrl
  const jwtExpiry = config.jwtExpiry ?? 3600

  // capture server logs and lightweight trace waterfall spans
  let appHostHandle: AppHostRuntimeHandle | null = config.appHost ?? null
  const logs = new LogBuffer()
  const traces = new TraceBuffer(500)
  const baseLog = config.log ?? ((m: string) => console.log(m))
  const log = (m: string) => {
    logs.push(m)
    baseLog(m)
  }

  // Vault encryption key: use the configured value, else derive one from the
  // JWT secret so vault secrets are encrypted at rest out of the box (better
  // than the old plaintext store). Set a dedicated vaultKey in production.
  const vaultKeyDerived = config.vaultKey === undefined
  const vaultKey = config.vaultKey ?? `supacloud-lite-vault:${jwtSecret}`

  // Weak/default secrets are fine on loopback; refuse to start with them when
  // the server is bound to a network-exposed host.
  assertSecretsSafe({ host: config.host, jwtSecret, vaultKeyDerived, warn: log })

  const engine = config.engine
  const dataDir = config.memory ? undefined : config.dataDir
  const db = await Database.create(engine ?? dataDir, { vaultKey, strict: mode === 'strict' })

  // Anything created after the engine (a running native Postgres child, the
  // realtime LISTEN, background timers) must be torn down if a later step throws
  // - e.g. a failing migration - so a construction error never leaks a handle.
  const cleanup: Array<() => void | Promise<void>> = []
  const failStartup = async (e: unknown): Promise<never> => {
    for (const fn of cleanup.reverse()) await Promise.resolve(fn()).catch(() => {})
    await db.close().catch(() => {})
    throw e
  }

  try {
    if (config.migrations?.length || config.seedSql) {
      const applied = await db.runMigrations(config.migrations ?? [], config.seedSql)
      if (applied.length > 0) log(`applied migrations: ${applied.join(', ')}`)
    }
  } catch (e) {
    await failStartup(e)
  }

  const graphqlCapability: GraphqlCapability = config.graphql?.enabled === false
    ? { status: 'disabled', extension: 'postrust-hasura', dialect: 'postrust-hasura', reason: 'GRAPHQL_DISABLED' }
    : await inspectGraphql().catch(failStartup)
  const graphql = await Promise.resolve().then(() => new GraphqlHandler(db, graphqlCapability, config.graphql, config.dbSchemas)).catch(failStartup)

  const pgredis = await PgredisCache.create(db).catch(failStartup)

  const { anonKey, serviceRoleKey } = await mintProjectApiKeys(jwtSecret)

  const exposedSchemas = [...new Set(config.dbSchemas ?? ['public', 'pgmq_public'])]
  const rest = new RestHandler(db, { exposedSchemas, maxRows: config.maxRows })
  const exposed = isNetworkExposed(config.host)
  const inbox = config.mailer || exposed
    ? null
    : new InboxMailer((msg) =>
        log(
          config.logMailBody
            ? `[mail] to=${msg.to} subject="${msg.subject}"\n${msg.text}`
            : `[mail] to=${msg.to} subject="${msg.subject}"`
        )
      )
  const mailer: Mailer = config.mailer ?? inbox ?? {
    async send(msg) {
      log(`[mail] to=${msg.to} subject="${msg.subject}"`)
    },
  }
  // Phone OTP has no console fallback: loopback gets a bounded dev inbox,
  // while network-exposed instances must inject an explicit SMS provider.
  const smsInbox = config.smsSender || exposed ? null : new SmsInbox()
  const smsSender: SmsSender | null = config.smsSender ?? smsInbox
  // one shared runtime-settings object: config.toml [auth] provides the
  // committed defaults, the persisted auth.config row layers live studio edits
  // on top, and the auth handler reads the merged object per request
  const authSettings = await loadAuthSettings(db, config.authSettings)
  const storageDriver = config.storageDriver ?? new MemoryStorageDriver()
  const storage = new StorageHandler(db, storageDriver, {
    jwtSecret,
    defaultFileSizeLimit: config.storageFileSizeLimit,
    imageTransformLimits: config.storageImageTransformLimits,
    log,
  })
  if (config.buckets?.length) {
    try {
      await storage.ensureBuckets(config.buckets)
    } catch (error) {
      await failStartup(error)
    }
  }
  const s3 = config.s3Endpoint
    ? await S3Handler.create(db, storageDriver, config.s3Endpoint, config.storageFileSizeLimit).catch(failStartup)
    : undefined
  const auth = new AuthHandler(db, {
    jwtSecret,
    apiUrl,
    siteUrl,
    jwtExpiry,
    sessionTimeboxSeconds: config.sessionTimeboxSeconds,
    sessionInactivitySeconds: config.sessionInactivitySeconds,
    mailer,
    smsSender,
    log,
    oauthProviders: config.oauthProviders,
    oauthFetch: config.oauthFetch,
    uriAllowList: config.uriAllowList,
    enforceRedirectAllowList: isNetworkExposed(config.host),
    settings: authSettings,
    rateLimiter: new RateLimiter(config.authRateLimits),
  })
  cleanup.push(() => auth.stop())

  const realtime = new RealtimeEngine(db, jwtSecret, config.externalIdentity ? async (token) => {
    const request = new Request(`${apiUrl}/realtime/v1`, { headers: { authorization: `Bearer ${token}` } })
    const context = await resolveContext(request, new URL(request.url))
    if (context instanceof Response) throw new Error('Realtime authentication denied')
    return context
  } : undefined, config.realtimeCore ? { core: config.realtimeCore, ownsCore: true } : undefined)
  const webhooks = new WebhooksService(
    db,
    config.webhookFetch,
    (d: WebhookDelivery) =>
      log(`[webhook] ${d.event.type} ${d.event.schema}.${d.event.table} -> ${d.webhook.url} ${d.ok ? d.status : 'FAILED ' + (d.error ?? '')}`),
    isNetworkExposed(config.host)
  )
  const cron = new CronService(db)
  const retention = new RetentionService(db, config.retention)
  const net = new NetService(db, config.netFetch, undefined, (d: NetDelivery) =>
    log(`[net] ${d.method} ${d.url} -> ${d.timedOut ? 'TIMEOUT' : d.error ? 'FAILED ' + d.error : d.status}`)
  )

  if (config.startRuntimeServices !== false) {
    cleanup.push(() => realtime.stop())
    try {
      await realtime.start()
      if (config.webhooks?.length) await webhooks.start(config.webhooks)
      cleanup.push(() => webhooks.stopService())
      cron.start()
      cleanup.push(() => cron.stop())
      retention.start()
      cleanup.push(() => retention.stop())
      net.start()
      cleanup.push(() => net.stop())
    } catch (e) {
      await failStartup(e)
    }
  }

  const fnMap: Map<string, FunctionRegistryValue> =
    config.functions instanceof Map
      ? config.functions
      : new Map(Object.entries(config.functions ?? {}))
  const fnEnv = {
    ...(config.functionEnv ?? {}),
    // These are host-owned connection credentials. Project function secrets
    // may add values, but cannot redirect the Supabase-compatible base client.
    SUPABASE_URL: apiUrl,
    SUPABASE_ANON_KEY: anonKey,
    SUPABASE_SERVICE_ROLE_KEY: serviceRoleKey,
    SUPACLOUD_RUNTIME_MODE: 'lite',
  }

  try {
    installPgredisShim()
  } catch (error) {
    await failStartup(error)
  }
  const functions = await Promise.resolve().then(() =>
    new FunctionsHandler(fnMap, fnEnv, pgredis, mode)
  ).catch(failStartup)

  async function resolveContext(req: Request, url: URL): Promise<RequestContext | Response> {
    const authz = req.headers.get('authorization')
    const bearer = authz?.toLowerCase().startsWith('bearer ') ? authz.slice(7) : null
    const token = bearer ?? req.headers.get('apikey') ?? url.searchParams.get('apikey')
    if (!token) {
      return withCors(
        new Response(JSON.stringify({ message: 'No API key found in request', hint: 'No `apikey` request header or url param was found.' }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        })
      )
    }
    let claims = await verifyJwt(token, jwtSecret)
    if (config.externalIdentity && token !== anonKey && token !== serviceRoleKey) {
      try {
        claims = validateExternalIdentityClaims(await config.externalIdentity(req))
      } catch (error) {
        const status = error instanceof ApiError && [401, 403, 503].includes(error.status) ? error.status : 503
        return withCors(Response.json({ message: status === 503 ? 'Identity verification unavailable' : 'External access denied' }, { status }))
      }
    }
    if (!claims) {
      return withCors(
        new Response(JSON.stringify({ message: 'Invalid API key' }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        })
      )
    }
    const role = typeof claims.role === 'string' ? claims.role : 'anon'
    if (!['anon', 'authenticated', 'service_role'].includes(role)) {
      return withCors(
        new Response(JSON.stringify({ message: `Invalid role: ${role}` }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        })
      )
    }
    return { role, claims }
  }

  async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url)
    const path = url.pathname

    if (req.method === 'OPTIONS' && (path === '/functions/v1' || path.startsWith('/functions/v1/'))) {
      return functions.handle(req, { role: 'anon', claims: null }, url)
    }
    if (req.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS })
    }
    if (path === '/' || path === '/health') {
      return withCors(
        new Response(JSON.stringify({ name: 'supacloud-lite', project_ref: 'local', status: 'healthy' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      )
    }

    if (path === '/_supacloud/v1/traces' && req.method === 'POST') {
      if (isNetworkExposed(config.host)) {
        return withCors(
          new Response(
            JSON.stringify({ error: 'Local OTLP ingest is disabled on network-exposed hosts' }),
            { status: 403, headers: { 'content-type': 'application/json' } }
          )
        )
      }
      const payload = await req.json().catch(() => null)
      const accepted = ingestOtlpJsonToTraceBuffer(payload, traces)
      return withCors(
        new Response(JSON.stringify({ accepted }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      )
    }

    if (path === '/_supacloud/studio' || path.startsWith('/_supacloud/studio/')) {
      if (isNetworkExposed(config.host)) {
        return withCors(
          new Response(
            JSON.stringify({ error: 'Local Studio is disabled when listening on a network-exposed host' }),
            { status: 403, headers: { 'content-type': 'application/json' } }
          )
        )
      }
      if (path === '/_supacloud/studio/api/services' && req.method === 'GET') {
        const services = appHostHandle ? appHostHandle.snapshot() : []
        return withCors(
          new Response(JSON.stringify({ services }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        )
      }
      if (path.startsWith('/_supacloud/studio/api/services/') && path.endsWith('/restart') && req.method === 'POST') {
        const prefixLen = '/_supacloud/studio/api/services/'.length
        const serviceName = decodeURIComponent(path.slice(prefixLen, -'/restart'.length))
        if (!appHostHandle) {
          return withCors(
            new Response(JSON.stringify({ error: 'AppHost is not configured' }), {
              status: 404,
              headers: { 'content-type': 'application/json' },
            })
          )
        }
        const restarted = await appHostHandle.restartService(serviceName)
        return withCors(
          new Response(JSON.stringify({ restarted, name: serviceName }), {
            status: restarted ? 200 : 404,
            headers: { 'content-type': 'application/json' },
          })
        )
      }
      if (path === '/_supacloud/studio' && req.method === 'GET') {
        return new Response(renderLiteStudioHtml(), {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        })
      }
      if (path === '/_supacloud/studio/api/overview' && req.method === 'GET') {
        return withCors(
          new Response(
            JSON.stringify({
              status: 'healthy',
              host: config.host ?? '127.0.0.1',
              anon_key_preview: `${anonKey.slice(0, 16)}…`,
              functions: functions.list(),
              trace_count: traces.size,
              recent_logs: logs.list(30),
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
        )
      }
      if (path === '/_supacloud/studio/api/tables' && req.method === 'GET') {
        const tables = await inspectDb(db)
        return withCors(
          new Response(JSON.stringify({ tables }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        )
      }
      if (path === '/_supacloud/studio/api/sql' && req.method === 'POST') {
        const body = (await req.json().catch(() => null)) as { sql?: unknown } | null
        const sqlText = typeof body?.sql === 'string' ? body.sql.trim() : ''
        if (!sqlText) {
          return withCors(
            new Response(JSON.stringify({ error: 'Missing non-empty sql field' }), {
              status: 400,
              headers: { 'content-type': 'application/json' },
            })
          )
        }
        const t0 = performance.now()
        try {
          let rows: unknown[] = []
          try {
            const result = await db.query<Record<string, unknown>>(sqlText)
            rows = result.rows
          } catch (queryErr) {
            const msg = queryErr instanceof Error ? queryErr.message : String(queryErr)
            if (/multiple commands/i.test(msg)) {
              await db.exec(sqlText)
            } else {
              throw queryErr
            }
          }
          if (/\b(create|alter|drop|truncate)\b/i.test(sqlText)) {
            db.invalidateSchemaCache()
          }
          const durationMs = Math.max(0.05, Number((performance.now() - t0).toFixed(2)))
          return withCors(
            new Response(JSON.stringify({ rows, rowCount: rows.length, durationMs }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            })
          )
        } catch (err) {
          return withCors(
            new Response(
              JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
              { status: 400, headers: { 'content-type': 'application/json' } }
            )
          )
        }
      }
      if (path === '/_supacloud/studio/api/command-ledger' && req.method === 'GET') {
        const receiptReg = await db.query<{ reg: string | null }>(
          `SELECT to_regclass('supacloud_commands.execution_receipts')::text AS reg`
        )
        if (!receiptReg.rows[0]?.reg) {
          return withCors(
            new Response(
              JSON.stringify({
                installed: false,
                summary: { total: 0, confirmed: 0, rejected: 0, pending: 0, unknown: 0 },
                items: [],
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            )
          )
        }
        const auditReg = await db.query<{ reg: string | null }>(
          `SELECT to_regclass('supacloud_commands.execution_audit')::text AS reg`
        )
        const hasAudit = Boolean(auditReg.rows[0]?.reg)
        const counts = await db.query<{ status: string; count: string | number }>(
          `SELECT status, COUNT(*)::int AS count FROM supacloud_commands.execution_receipts GROUP BY status`
        )
        const summary = { total: 0, confirmed: 0, rejected: 0, pending: 0, unknown: 0 }
        for (const row of counts.rows) {
          const n = Number(row.count) || 0
          summary.total += n
          if (row.status === 'confirmed') summary.confirmed = n
          else if (row.status === 'rejected') summary.rejected = n
          else if (row.status === 'pending') summary.pending = n
          else summary.unknown += n
        }
        const itemsRes = hasAudit
          ? await db.query<Record<string, unknown>>(
              `SELECT r.tenant_id, r.actor_id, r.command, r.operation_key, r.kind, r.status,
                      r.created_at, r.updated_at, a.event AS audit_event, a.created_at AS audit_created_at
               FROM supacloud_commands.execution_receipts r
               LEFT JOIN LATERAL (
                 SELECT event, created_at
                 FROM supacloud_commands.execution_audit a
                 WHERE a.tenant_id = r.tenant_id AND a.command = r.command AND a.operation_key = r.operation_key
                 ORDER BY a.created_at DESC
                 LIMIT 1
               ) a ON true
               ORDER BY r.updated_at DESC
               LIMIT 50`
            )
          : await db.query<Record<string, unknown>>(
              `SELECT tenant_id, actor_id, command, operation_key, kind, status, created_at, updated_at
               FROM supacloud_commands.execution_receipts
               ORDER BY updated_at DESC
               LIMIT 50`
            )
        return withCors(
          new Response(JSON.stringify({ installed: true, summary, items: itemsRes.rows }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        )
      }
    }

    if (!isNetworkExposed(config.host)) {
      if (path === '/_supacloud/traces' && req.method === 'GET') {
        const traceId = url.searchParams.get('trace_id') ?? undefined
        const limitRaw = url.searchParams.get('limit')
        const limit = limitRaw ? Number.parseInt(limitRaw, 10) : undefined
        const items = traces.list({ traceId, limit })
        return withCors(
          new Response(JSON.stringify({ traces: items, total: traces.size }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        )
      }
      if (path === '/_supacloud/traces' && req.method === 'DELETE') {
        traces.clear()
        return withCors(
          new Response(JSON.stringify({ cleared: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        )
      }
      if (path === '/_supacloud/traces/ui' && req.method === 'GET') {
        return new Response(renderLiteTraceWaterfallHtml('/_supacloud/traces'), {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        })
      }
    }

    if (inbox && (path === '/inbox' || path.startsWith('/inbox/'))) {
      return withCors(inbox.serve(req, url))
    }
    if (smsInbox && (path === '/sms-inbox' || path.startsWith('/sms-inbox/'))) {
      return withCors(smsInbox.serve(req, url))
    }

    // S3 uses SigV4 rather than the project apikey/JWT contract.
    if (s3 && (path === '/storage/v1/s3' || path.startsWith('/storage/v1/s3/'))) {
      return withCors(await s3.handle(req, url))
    }
    // public endpoints that skip apikey checks
    if (path === '/storage/v1/status' && req.method === 'GET') {
      return withCors(await storage.handle(req, { role: 'anon', claims: null }, url))
    }
    if (
      path.startsWith('/storage/v1/object/public/') ||
      path.startsWith('/storage/v1/object/sign/') ||
      path.startsWith('/storage/v1/render/image/public/') ||
      path.startsWith('/storage/v1/render/image/sign/')
    ) {
      if (req.method === 'GET' || req.method === 'HEAD') {
        return withCors(await storage.handle(req, { role: 'anon', claims: null }, url))
      }
    }
    if ((config.authEnabled === false || config.externalIdentity) && path.startsWith('/auth/v1')) {
      return withCors(
        new Response(JSON.stringify({ message: 'Auth service is disabled' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        })
      )
    }
    if (
      (path === '/auth/v1/health' && req.method === 'GET') ||
      ((path === '/auth/v1/verify' || path === '/auth/v1/authorize' || path === '/auth/v1/callback') &&
        (req.method === 'GET' || req.method === 'POST'))
    ) {
      // Health probes, email-link clicks, and OAuth redirects arrive without an apikey.
      return withCors(await auth.handle(req, { role: 'anon', claims: null }, url))
    }
    if (path.startsWith('/auth/v1/')) {
      // GoTrue validates the apikey header, but user JWTs ride Authorization
      const apikey = req.headers.get('apikey') ?? url.searchParams.get('apikey')
      const keyClaims = apikey ? await verifyJwt(apikey, jwtSecret) : null
      if (!keyClaims) {
        return withCors(
          new Response(JSON.stringify({ message: 'No API key found in request' }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
          })
        )
      }
      const ctx: RequestContext = { role: String(keyClaims.role ?? 'anon'), claims: keyClaims }
      return withCors(await auth.handle(req, ctx, url))
    }

    if (path.startsWith('/functions/v1/')) {
      const functionName = path.replace(/^\/functions\/v1\/?/, '').split('/')[0]
      if (functionName && config.functionVerifyJwt?.[functionName] === false) {
        return withCors(await functions.handle(req, { role: 'anon', claims: null }, url))
      }
    }

    const ctx = await resolveContext(req, url)
    if (ctx instanceof Response) return ctx

    if (path === '/realtime/v1/api/broadcast' || path === '/realtime/v1/api/broadcast/') {
      if (req.method !== 'POST') {
        return withCors(new Response(JSON.stringify({ message: 'Method not allowed' }), {
          status: 405,
          headers: { 'content-type': 'application/json', allow: 'POST' },
        }))
      }
      const contentType = req.headers.get('content-type') ?? ''
      if (contentType && !contentType.includes('application/json')) {
        return withCors(new Response(JSON.stringify({ message: 'Content-Type must be application/json' }), {
          status: 415,
          headers: { 'content-type': 'application/json' },
        }))
      }
      let body: unknown
      try {
        body = await req.json()
      } catch {
        return withCors(new Response(JSON.stringify({ message: 'Invalid JSON body' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        }))
      }
      const messages = typeof body === 'object' && body !== null && 'messages' in body ? body.messages : undefined
      if (!Array.isArray(messages)) {
        return withCors(new Response(JSON.stringify({ message: 'messages must be an array' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        }))
      }
      try {
        await realtime.broadcastHttp(
          messages as { topic: string; event: string; payload?: unknown; private?: boolean }[],
          ctx,
        )
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Broadcast failed'
        return withCors(new Response(JSON.stringify({ message }), {
          status: message.startsWith('not authorized') ? 403 : 400,
          headers: { 'content-type': 'application/json' },
        }))
      }
      return withCors(new Response(JSON.stringify({ message: 'Broadcast sent' }), {
        status: 202,
        headers: { 'content-type': 'application/json' },
      }))
    }
    if (path.startsWith('/rest/v1')) return withCors(await rest.handle(req, ctx, url))
    if (path === '/graphql/v1' || path === '/graphql/v1/') return withCors(await graphql.handle(req, ctx))
    if (path.startsWith('/functions/v1')) return withCors(await functions.handle(req, ctx, url))
    if (path.startsWith('/storage/v1')) return withCors(await storage.handle(req, ctx, url))
    if (path.startsWith('/realtime/v1')) {
      return withCors(
        new Response(JSON.stringify({ message: 'Realtime requires a WebSocket connection' }), {
          status: 426,
          headers: { 'content-type': 'application/json' },
        })
      )
    }
    return withCors(
      new Response(JSON.stringify({ message: `Unknown endpoint: ${path}` }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      })
    )
  }

  // Last-resort guard: the fetch contract is Request → Response, so an
  // unexpected throw from any handler must become a 500, never a rejected fetch
  // (in-process/browser callers have no HTTP layer to convert a rejection).
  const safeHandle = async (req: Request): Promise<Response> => {
    try {
      return await handle(req)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      log(`[error] unhandled: ${msg}`)
      return withCors(
        new Response(JSON.stringify({ message: 'Internal Server Error' }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        })
      )
    }
  }

  // request logging and local Trace Waterfall capture (skip health checks & debug endpoints)
  const loggedFetch = async (req: Request): Promise<Response> => {
    const startMs = Date.now()
    const startPerf = performance.now()
    const inbound = parseLiteTraceparent(req.headers.get('traceparent'))
    const traceId = inbound?.traceId ?? createLiteTraceId()
    const rootSpanId = createLiteSpanId()
    const traceparent = `00-${traceId}-${rootSpanId}-01`
    let tracedReq = req
    if (!req.headers.get('traceparent')) {
      const headers = new Headers(req.headers)
      headers.set('traceparent', traceparent)
      // Header injection has to transfer a streaming body. Bun's
      // `new Request(request, { headers })` reads one chunk, which an
      // unsigned S3 upload must not do before the signature check rejects it.
      tracedReq = requestWithHeaders(req, headers)
    }

    const res = await safeHandle(tracedReq)
    try {
      res.headers.set('traceparent', traceparent)
      res.headers.set('x-supacloud-trace-id', traceId)
    } catch {
      // Immutable response headers (e.g. WebSocket upgrade or proxy response) can be skipped safely.
    }

    try {
      const p = new URL(req.url).pathname
      if (p !== '/health' && p !== '/' && p !== '/auth/v1/health' && !p.startsWith('/_supacloud/')) {
        const level = res.status >= 500 ? 'error' : res.status >= 400 ? 'warn' : 'info'
        logs.push(`${req.method} ${p} → ${res.status}`, level)
        const durationMs = Math.max(0.05, performance.now() - startPerf)
        const endMs = startMs + durationMs
        traces.push({
          traceId,
          spanId: rootSpanId,
          parentSpanId: inbound?.spanId ?? null,
          name: `${req.method} ${p}`,
          layer: 'http',
          method: req.method,
          path: p,
          status: res.status,
          startTimeMs: startMs,
          endTimeMs: endMs,
          durationMs,
        })
        const layer = detectLiteLayer(p)
        if (layer !== 'http') {
          traces.push({
            traceId,
            spanId: createLiteSpanId(),
            parentSpanId: rootSpanId,
            name: `${layer}.handle`,
            layer,
            method: req.method,
            path: p,
            status: res.status,
            startTimeMs: startMs + Math.min(0.1, durationMs * 0.1),
            endTimeMs: endMs,
            durationMs: Math.max(0.05, durationMs * 0.9),
          })
        }
      }
    } catch {
      // never let logging break a response
    }
    return res
  }

  let closePromise: Promise<void> | null = null
  const publicFetch: typeof fetch = Object.assign(
    (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const request = input instanceof Request && init === undefined ? input : new Request(input, init)
      return loggedFetch(request)
    },
    { preconnect: fetch.preconnect }
  )

  return {
    graphql: graphqlCapability,
    fetch: publicFetch,
    db,
    realtime,
    functions,
    webhooks,
    cron,
    net,
    retention,
    anonKey,
    serviceRoleKey,
    jwtSecret,
    logs,
    traces,
    inbox,
    smsInbox,
    migrate: async (migrations, seedSql) => {
      const applied = await db.runMigrations(migrations, seedSql)
      if (config.graphql?.enabled !== false) {
        const capability = await inspectGraphql()
        delete graphqlCapability.version
        delete graphqlCapability.reason
        Object.assign(graphqlCapability, capability)
      }
      return applied
    },
    setAppHost: (handle) => {
      appHostHandle = handle
    },
    close: () => {
      closePromise ??= (async () => {
        let firstError: unknown
        const stop = async (operation: () => void | Promise<void>) => {
          try {
            await operation()
          } catch (error) {
            firstError ??= error
          }
        }
        await stop(() => appHostHandle?.stopAll())
        await stop(() => auth.stop())
        await stop(() => cron.stop())
        await stop(() => net.stop())
        await stop(() => retention.stop())
        await stop(() => webhooks.stopService())
        await stop(() => realtime.stop())
        await stop(() => db.close())
        if (firstError !== undefined) throw firstError
      })()
      return closePromise
    },
  }
}

function requestWithHeaders(request: Request, headers: Headers): Request {
  if (request.body == null) return new Request(request, { headers })
  return new Request(request.url, {
    method: request.method,
    headers,
    body: request.body,
    signal: request.signal,
    duplex: 'half',
  } as RequestInit)
}

function randomSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(48))
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** Add the permissive CORS headers to a response, leaving any already-set header untouched. */
function withCors(res: Response): Response {
  for (const [k, v] of Object.entries(CORS_HEADERS)) {
    if (!res.headers.has(k)) res.headers.set(k, v)
  }
  return res
}
