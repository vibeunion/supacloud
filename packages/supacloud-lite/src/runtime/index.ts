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
import { mintProjectApiKeys, signJwt, verifyJwt, type JwtClaims } from './jwt.js'
import { RealtimeEngine } from './realtime/engine.js'
import {
  handleLiteShapeHttpRequest,
  isLiteShapeHttpPath,
} from './realtime/shape-http.js'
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
import { createLiteModelBridgeHandler } from '../model-bridge.js'
import { mintDevPersonas } from './dev-personas.js'
import { validateExternalIdentityClaims } from './identity.js'
import { generateTypes } from './gen-types.js'
import { inspectDb, type TableInfo } from './db/inspect.js'
import {
  captureLogicalDbSnapshot,
  restoreLogicalDbSnapshot,
  type LogicalDbSnapshot,
} from '../checkpoint.js'
import {
  RlsDiagnosticBuffer,
  buildRlsExplanation,
  inspectSchemaRlsSummary,
  inspectTableRls,
  runLocalRlsMatrix,
  sanitizeJwtClaims,
  type LocalRlsMatrixSpec,
  type RlsDiagnostic,
  type RlsDiagnosticReason,
  type RlsOperationKind,
} from './rls-explain.js'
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
export {
  RealtimeEngine,
  type PersistedCrdtSnapshotRecord,
  type RealtimeCrdtPersistenceOptions,
  type RealtimeSocketLike,
} from './realtime/engine.js'
export {
  LiteShapeError,
  LiteShapeStreamEngine,
  type LiteShapeChangeEvent,
  type LiteShapeConnectParams,
  type LiteShapeDefinition,
  type LiteShapePullResponse,
  type LiteShapeSnapshotMode,
  type LiteShapeSnapshotPayload,
  type LiteShapeSnapshotRow,
  type LiteShapeSummary,
} from './realtime/shape-engine.js'
export { signJwt, verifyJwt, verifyJwtWithKeys, decodeJwt } from './jwt.js'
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
export {
  RlsDiagnosticBuffer,
  inspectTableRls,
  inspectSchemaRlsSummary,
  runLocalRlsMatrix,
  type RlsDiagnostic,
  type RlsDiagnosticReason,
  type RlsOperationKind,
  type RlsPolicyDetail,
  type TableRlsInspection,
  type SchemaTableRlsSummary,
  type SchemaRlsSummaryReport,
  type LocalRlsMatrixRole,
  type LocalRlsMatrixProbe,
  type LocalRlsMatrixTableSpec,
  type LocalRlsMatrixSpec,
  type LocalRlsMatrixCellResult,
  type LocalRlsMatrixReport,
} from './rls-explain.js'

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
  /** Loopback-only RLS rejection & silent-empty diagnostic ring buffer. */
  rlsDiagnostics: RlsDiagnosticBuffer
  /** Captured dev email inbox mounted only on loopback, or null when disabled or replaced. */
  inbox: InboxMailer | null
  /** Independent captured dev SMS inbox mounted only on loopback, or null when a sender is configured/exposed. */
  smsInbox: SmsInbox | null
  /** Apply additional migrations at runtime. */
  migrate: (migrations: MigrationFile[], seedSql?: string) => Promise<string[]>
  /** Replace registered edge functions and their runtime env/JWT settings (used by dev hot-reload). */
  reloadFunctions: (
    functions: Map<string, FunctionRegistryValue> | Record<string, FunctionRegistryValue>,
    functionEnv?: Record<string, string>,
    functionVerifyJwt?: Record<string, boolean>,
  ) => void
  /** Attach a local multi-process AppHost handle after HTTP server startup. */
  setAppHost: (handle: AppHostRuntimeHandle | null) => void
  /** Tear down every background service and close the database. Idempotent-safe to await once. */
  close: () => Promise<void>
}

const CORS_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD',
  'access-control-allow-headers':
    'authorization, apikey, x-subscriber-jwt, x-supacloud-capability, content-type, prefer, accept, accept-profile, content-profile, range, x-upsert, x-client-info, x-supabase-api-version, cache-control, x-amz-content-sha256, x-amz-date, x-amz-security-token, x-amz-copy-source, x-amz-metadata-directive, x-amz-sdk-checksum-algorithm, x-amz-checksum-mode',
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

  // capture server logs, lightweight trace waterfall spans, and local RLS diagnostics
  let appHostHandle: AppHostRuntimeHandle | null = config.appHost ?? null
  const logs = new LogBuffer()
  const traces = new TraceBuffer(500)
  const rlsDiagnostics = new RlsDiagnosticBuffer(200)
  const debugEventSubscribers = new Set<(event: { type: string; uri: string; timestamp: string }) => void>()
  const closeDebugEventStreams = new Set<() => void>()
  const emitDebugEvent = (type: 'preview_error' | 'trace' | 'rls_diagnostic', uri: string) => {
    if (debugEventSubscribers.size === 0) return
    const payload = { type, uri, timestamp: new Date().toISOString() }
    for (const subscriber of [...debugEventSubscribers]) {
      try {
        subscriber(payload)
      } catch {
        debugEventSubscribers.delete(subscriber)
      }
    }
  }
  const previewErrors: Array<{
    kind: string
    message: string
    stack?: string
    url?: string
    method?: string
    status?: number
    traceId?: string
    timestamp: string
  }> = []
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
  const modelBridge =
    config.modelBridgeToken && !isNetworkExposed(config.host) && mode !== 'strict'
      ? createLiteModelBridgeHandler({
          db,
          host: config.host ?? '127.0.0.1',
          runtimeMode: mode,
          token: config.modelBridgeToken,
        })
      : null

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

  const realtimeOptions =
    config.realtimeCore || config.realtimeCrdtPersistence !== undefined
      ? {
          ...(config.realtimeCore ? { core: config.realtimeCore, ownsCore: true } : {}),
          ...(config.realtimeCrdtPersistence !== undefined
            ? { crdtPersistence: config.realtimeCrdtPersistence }
            : {}),
        }
      : undefined
  const realtime = new RealtimeEngine(db, jwtSecret, config.externalIdentity ? async (token) => {
    const request = new Request(`${apiUrl}/realtime/v1`, { headers: { authorization: `Bearer ${token}` } })
    const context = await resolveContext(request, new URL(request.url))
    if (context instanceof Response) throw new Error('Realtime authentication denied')
    return context
  } : undefined, realtimeOptions)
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
  const buildFnEnv = (extraEnv?: Record<string, string>) => ({
    ...(extraEnv ?? {}),
    // These are host-owned connection credentials. Project function secrets
    // may add values, but cannot redirect the Supabase-compatible base client.
    SUPABASE_URL: apiUrl,
    SUPABASE_ANON_KEY: anonKey,
    SUPABASE_SERVICE_ROLE_KEY: serviceRoleKey,
    SUPACLOUD_RUNTIME_MODE: 'lite',
  })
  const fnEnv = buildFnEnv(config.functionEnv)
  let functionVerifyJwt: Record<string, boolean> = { ...(config.functionVerifyJwt ?? {}) }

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

    if (modelBridge && path === '/_supacloud/control/model-tx') {
      const bridgeRes = await modelBridge(req)
      if (bridgeRes) return bridgeRes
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
      if ((path === '/_supacloud/traces' || path === '/_supacloud/debug/traces') && req.method === 'GET') {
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
      if ((path === '/_supacloud/traces' || path === '/_supacloud/debug/traces') && req.method === 'DELETE') {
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

    if (path === '/_supacloud/debug' || path.startsWith('/_supacloud/debug/')) {
      if (isNetworkExposed(config.host)) {
        return withCors(
          new Response(
            JSON.stringify({ error: 'Local debug endpoints are disabled when listening on a network-exposed host' }),
            { status: 403, headers: { 'content-type': 'application/json' } }
          )
        )
      }
      if (path === '/_supacloud/debug/events' && req.method === 'GET') {
        const encoder = new TextEncoder()
        let cleanup: (() => void) | null = null
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            let closed = false
            const closeStream = () => {
              if (closed) return
              closed = true
              if (cleanup) {
                debugEventSubscribers.delete(onEvent)
                closeDebugEventStreams.delete(closeStream)
                req.signal.removeEventListener('abort', closeStream)
                cleanup = null
              }
              try {
                controller.close()
              } catch {
                // already closed
              }
            }
            const onEvent = (event: { type: string; uri: string; timestamp: string }) => {
              if (closed) return
              try {
                controller.enqueue(encoder.encode(`event: resource_updated\ndata: ${JSON.stringify(event)}\n\n`))
              } catch {
                closeStream()
              }
            }
            cleanup = closeStream
            debugEventSubscribers.add(onEvent)
            closeDebugEventStreams.add(closeStream)
            req.signal.addEventListener('abort', closeStream, { once: true })
            controller.enqueue(encoder.encode(': connected\n\n'))
          },
          cancel() {
            cleanup?.()
          },
        })
        return withCors(
          new Response(stream, {
            status: 200,
            headers: {
              'content-type': 'text/event-stream; charset=utf-8',
              'cache-control': 'no-cache',
              connection: 'keep-alive',
            },
          })
        )
      }
      if (path === '/_supacloud/debug/rls' && req.method === 'GET') {
        const traceId = url.searchParams.get('trace_id') ?? undefined
        const limitRaw = url.searchParams.get('limit')
        const limit = limitRaw ? Number.parseInt(limitRaw, 10) : undefined
        const diagnostics = rlsDiagnostics.list({ traceId, limit })
        return withCors(
          new Response(JSON.stringify({ diagnostics, total: rlsDiagnostics.size }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        )
      }
      if (path === '/_supacloud/debug/schema' && req.method === 'GET') {
        const schema = url.searchParams.get('schema') ?? 'public'
        try {
          const summary = await inspectSchemaRlsSummary(db, schema)
          return withCors(
            new Response(JSON.stringify(summary), {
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
      if (path === '/_supacloud/debug/dev-personas' && req.method === 'POST') {
        if (mode === 'strict') {
          return withCors(
            new Response(
              JSON.stringify({ error: 'dev-personas is disabled in strict runtime mode' }),
              { status: 403, headers: { 'content-type': 'application/json' } }
            )
          )
        }
        const raw = (await req.json().catch(() => ({}))) as {
          users?: unknown
          permissions?: unknown
        } | null
        const requestedUsers = Array.isArray(raw?.users)
          ? raw.users.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          : undefined
        const configuredPerms = typeof config.devPersonaPermissions === 'function'
          ? config.devPersonaPermissions()
          : (config.devPersonaPermissions ?? [])
        const requestPerms = Array.isArray(raw?.permissions)
          ? raw.permissions.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          : []
        const discoveredPermissions = [...new Set([...configuredPerms, ...requestPerms])]
        try {
          const internalFetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
            safeHandle(input instanceof Request && init === undefined ? input : new Request(input, init))) as typeof fetch
          const minted = await mintDevPersonas({
            fetchImpl: internalFetch,
            db,
            jwtSecret,
            apiUrl,
            anonKey,
            serviceRoleKey,
            jwtExpiry,
            runtimeMode: mode,
            host: config.host,
            authEnabled: config.authEnabled,
            users: requestedUsers,
            discoveredPermissions,
          })
          return withCors(
            new Response(
              JSON.stringify({
                ok: true,
                mode: minted.mode,
                personas: minted.users,
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            )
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
      if (path === '/_supacloud/debug/preview-telemetry' && req.method === 'POST') {
        const raw = (await req.json().catch(() => null)) as Record<string, unknown> | null
        const ev = raw && typeof raw['event'] === 'object' && raw['event'] !== null ? (raw['event'] as Record<string, unknown>) : raw
        if (!ev || typeof ev !== 'object' || typeof ev['message'] !== 'string') {
          return withCors(
            new Response(JSON.stringify({ error: 'Expected telemetry event with string message' }), {
              status: 400,
              headers: { 'content-type': 'application/json' },
            })
          )
        }
        previewErrors.push({
          kind: typeof ev['kind'] === 'string' ? ev['kind'] : 'runtime_exception',
          message: ev['message'].slice(0, 2000),
          ...(typeof ev['stack'] === 'string' ? { stack: ev['stack'].slice(0, 4000) } : {}),
          ...(typeof ev['url'] === 'string' ? { url: ev['url'].slice(0, 500) } : {}),
          ...(typeof ev['method'] === 'string' ? { method: ev['method'].slice(0, 16) } : {}),
          ...(typeof ev['status'] === 'number' ? { status: ev['status'] } : {}),
          ...(typeof ev['traceId'] === 'string' ? { traceId: ev['traceId'].slice(0, 128) } : {}),
          timestamp: typeof ev['timestamp'] === 'string' ? ev['timestamp'] : new Date().toISOString(),
        })
        if (previewErrors.length > 100) previewErrors.shift()
        emitDebugEvent('preview_error', 'supacloud://local/preview-errors')
        return withCors(
          new Response(JSON.stringify({ recorded: true, total: previewErrors.length }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        )
      }
      if (path === '/_supacloud/debug/errors' && req.method === 'GET') {
        const limitRaw = url.searchParams.get('limit')
        const parsedLimit = limitRaw ? Number.parseInt(limitRaw, 10) : 50
        const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 200) : 50
        const serverLogs = logs
          .list(200)
          .filter((entry) => entry.level === 'error' || entry.level === 'warn')
          .slice(0, limit)
        const failedTraces = traces
          .list({ limit: 200 })
          .filter((span) => span.status >= 400)
          .slice(0, limit)
        const appHostServices = (appHostHandle ? appHostHandle.snapshot() : []).map((svc) => ({
          name: svc.name,
          status: svc.status,
          pid: svc.pid,
          exitCode: svc.exitCode,
          restarts: svc.restarts,
          stderrLines: svc.recentLogs.filter((line) => line.startsWith('[stderr]')).slice(-limit),
          recentLogs: svc.recentLogs.slice(-limit),
        }))
        return withCors(
          new Response(
            JSON.stringify({
              serverLogs,
              failedTraces,
              rlsDiagnostics: rlsDiagnostics.list({ limit }),
              appHostServices,
              previewErrors: previewErrors.slice(-limit),
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
        )
      }
      if (path === '/_supacloud/debug/test-as-user' && req.method === 'POST') {
        const raw = (await req.json().catch(() => null)) as Record<string, unknown> | null
        if (!raw || typeof raw !== 'object') {
          return withCors(
            new Response(JSON.stringify({ error: 'Expected JSON request body' }), {
              status: 400,
              headers: { 'content-type': 'application/json' },
            })
          )
        }
        const targetMode = raw['target'] === 'app' ? 'app' : 'lite'
        const reqPath = typeof raw['path'] === 'string' ? raw['path'].trim() : ''
        if (!reqPath.startsWith('/') || reqPath.startsWith('//')) {
          return withCors(
            new Response(
              JSON.stringify({ error: 'path must start with a single leading slash (/)' }),
              { status: 400, headers: { 'content-type': 'application/json' } }
            )
          )
        }
        if (
          targetMode === 'lite' &&
          !['/rest/v1', '/functions/v1', '/graphql/v1', '/storage/v1'].some(
            (prefix) => reqPath === prefix || reqPath.startsWith(`${prefix}/`) || reqPath.startsWith(`${prefix}?`)
          )
        ) {
          return withCors(
            new Response(
              JSON.stringify({ error: 'path must target /rest/v1, /functions/v1, /graphql/v1, or /storage/v1' }),
              { status: 400, headers: { 'content-type': 'application/json' } }
            )
          )
        }
        let appOrigin = 'http://127.0.0.1:3000'
        if (targetMode === 'app') {
          const requestedAppUrl = typeof raw['appUrl'] === 'string' && raw['appUrl'].trim()
            ? raw['appUrl'].trim()
            : (appHostHandle?.serviceUrl?.('api') ?? 'http://127.0.0.1:3000')
          try {
            const parsedApp = new URL(requestedAppUrl)
            const hostName = parsedApp.hostname.toLowerCase()
            if (
              parsedApp.protocol !== 'http:' ||
              (hostName !== '127.0.0.1' && hostName !== 'localhost' && hostName !== '::1' && hostName !== '[::1]')
            ) {
              throw new Error('non-loopback')
            }
            appOrigin = parsedApp.origin
          } catch {
            return withCors(
              new Response(
                JSON.stringify({ error: 'appUrl must use http:// on loopback (127.0.0.1, localhost, or ::1)' }),
                { status: 400, headers: { 'content-type': 'application/json' } }
              )
            )
          }
        }
        const roleRaw = raw['role']
        const role = roleRaw === undefined ? 'anon' : String(roleRaw)
        if (role !== 'anon' && role !== 'authenticated') {
          return withCors(
            new Response(
              JSON.stringify({ error: "role must be 'anon' or 'authenticated' (service_role is forbidden)" }),
              { status: 400, headers: { 'content-type': 'application/json' } }
            )
          )
        }
        const methodRaw = typeof raw['method'] === 'string' ? raw['method'].trim().toUpperCase() : 'GET'
        if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'].includes(methodRaw)) {
          return withCors(
            new Response(JSON.stringify({ error: `Unsupported HTTP method: ${methodRaw}` }), {
              status: 400,
              headers: { 'content-type': 'application/json' },
            })
          )
        }
        const customClaims =
          raw['claims'] && typeof raw['claims'] === 'object' && !Array.isArray(raw['claims'])
            ? (raw['claims'] as Record<string, unknown>)
            : {}
        if (customClaims['role'] === 'service_role') {
          return withCors(
            new Response(JSON.stringify({ error: 'service_role claims are forbidden in test-as-user' }), {
              status: 400,
              headers: { 'content-type': 'application/json' },
            })
          )
        }
        const userId =
          typeof raw['userId'] === 'string' && raw['userId'].trim()
            ? raw['userId'].trim()
            : '00000000-0000-4000-8000-000000000001'
        const email =
          typeof raw['email'] === 'string' && raw['email'].trim()
            ? raw['email'].trim()
            : 'test-user@local.test'
        let bearerToken = anonKey
        if (role === 'authenticated') {
          const now = Math.floor(Date.now() / 1000)
          const claims: JwtClaims = {
            ...customClaims,
            iss: 'supabase',
            ref: 'local',
            aud: 'authenticated',
            role: 'authenticated',
            sub: userId,
            email,
            iat: now,
            exp: now + 300,
          }
          bearerToken = await signJwt(claims, jwtSecret)
        }
        const headers = new Headers()
        if (raw['headers'] && typeof raw['headers'] === 'object' && !Array.isArray(raw['headers'])) {
          for (const [k, v] of Object.entries(raw['headers'] as Record<string, unknown>)) {
            if (typeof v === 'string') headers.set(k, v)
          }
        }
        headers.set('apikey', anonKey)
        headers.set('authorization', `Bearer ${bearerToken}`)
        let reqBody: string | undefined
        if (raw['body'] !== undefined && !['GET', 'HEAD'].includes(methodRaw)) {
          reqBody = typeof raw['body'] === 'string' ? raw['body'] : JSON.stringify(raw['body'])
          if (!headers.has('content-type')) headers.set('content-type', 'application/json')
        }
        const targetUrl = new URL(reqPath, targetMode === 'app' ? appOrigin : 'http://127.0.0.1').toString()
        const testReq = new Request(targetUrl, {
          method: methodRaw,
          headers,
          ...(reqBody !== undefined ? { body: reqBody } : {}),
        })
        const testRes = targetMode === 'app' ? await fetch(testReq) : await loggedFetch(testReq)
        const text = methodRaw === 'HEAD' ? '' : await testRes.text()
        let parsedBody: unknown = text
        if (text && (testRes.headers.get('content-type') ?? '').includes('application/json')) {
          try {
            parsedBody = JSON.parse(text) as unknown
          } catch {
            parsedBody = text
          }
        }
        const parsedTp = parseLiteTraceparent(testRes.headers.get('traceparent'))
        const traceId = testRes.headers.get('x-supacloud-trace-id') ?? parsedTp?.traceId ?? null
        const traceSpans = traceId ? traces.list({ traceId, limit: 50 }) : []
        const rlsDiagnostic = traceId ? rlsDiagnostics.list({ traceId, limit: 1 })[0] ?? null : null
        return withCors(
          new Response(
            JSON.stringify({
              status: testRes.status,
              ok: testRes.ok,
              headers: Object.fromEntries(testRes.headers.entries()),
              body: parsedBody,
              traceId,
              role,
              userId: role === 'authenticated' ? userId : null,
              target: targetMode,
              ...(targetMode === 'app' ? { appOrigin } : {}),
              spans: traceSpans,
              rlsDiagnostic,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
        )
      }
      if (path === '/_supacloud/debug/rls-matrix' && req.method === 'POST') {
        const raw = (await req.json().catch(() => ({}))) as {
          schema?: string
          spec?: LocalRlsMatrixSpec
        } | null
        try {
          const report = await runLocalRlsMatrix(db, raw?.spec, {
            schema: typeof raw?.schema === 'string' ? raw.schema : undefined,
          })
          return withCors(
            new Response(JSON.stringify(report), {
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
      if (path === '/_supacloud/debug/apply-migrations' && req.method === 'POST') {
        const raw = (await req.json().catch(() => null)) as {
          migrations?: unknown
          seedSql?: unknown
          schema?: unknown
        } | null
        if (!raw || !Array.isArray(raw.migrations)) {
          return withCors(
            new Response(JSON.stringify({ error: 'Expected { migrations: [{ name, sql }] }' }), {
              status: 400,
              headers: { 'content-type': 'application/json' },
            })
          )
        }
        const migrations: MigrationFile[] = []
        for (const item of raw.migrations) {
          if (
            !item ||
            typeof item !== 'object' ||
            typeof (item as { name?: unknown }).name !== 'string' ||
            typeof (item as { sql?: unknown }).sql !== 'string'
          ) {
            return withCors(
              new Response(JSON.stringify({ error: 'Each migration requires string name and sql' }), {
                status: 400,
                headers: { 'content-type': 'application/json' },
              })
            )
          }
          migrations.push({
            name: (item as { name: string }).name,
            sql: (item as { sql: string }).sql,
          })
        }
        const seedSql = typeof raw.seedSql === 'string' ? raw.seedSql : undefined
        const schema = typeof raw.schema === 'string' && raw.schema.trim() ? raw.schema.trim() : 'public'
        try {
          const applied = await db.runMigrations(migrations, seedSql)
          if (config.graphql?.enabled !== false) {
            const capability = await inspectGraphql()
            delete graphqlCapability.version
            delete graphqlCapability.reason
            Object.assign(graphqlCapability, capability)
          }
          const types = await generateTypes(db, schema)
          const rlsSummary = await inspectSchemaRlsSummary(db, schema)
          return withCors(
            new Response(JSON.stringify({ applied, types, rlsSummary }), {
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
      if (path === '/_supacloud/debug/checkpoints/capture' && req.method === 'POST') {
        const raw = (await req.json().catch(() => ({}))) as { schema?: unknown } | null
        const schema = typeof raw?.schema === 'string' && raw.schema.trim() ? raw.schema.trim() : 'public'
        try {
          const snapshot = await captureLogicalDbSnapshot(db, schema)
          return withCors(
            new Response(JSON.stringify(snapshot), {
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
      if (path === '/_supacloud/debug/checkpoints/restore' && req.method === 'POST') {
        const raw = (await req.json().catch(() => null)) as { snapshot?: unknown } | null
        if (!raw || !raw.snapshot || typeof raw.snapshot !== 'object') {
          return withCors(
            new Response(JSON.stringify({ error: 'Expected { snapshot }' }), {
              status: 400,
              headers: { 'content-type': 'application/json' },
            })
          )
        }
        try {
          const restored = await restoreLogicalDbSnapshot(db, raw.snapshot as LogicalDbSnapshot)
          return withCors(
            new Response(JSON.stringify(restored), {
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
      path.startsWith('/storage/v1/render/image/sign/') ||
      path.startsWith('/storage/v1/render/pdf/public/') ||
      path.startsWith('/storage/v1/render/pdf/sign/') ||
      path.startsWith('/storage/v1/render/pdf/meta/public/') ||
      path.startsWith('/storage/v1/render/pdf/meta/sign/') ||
      path.startsWith('/storage/v1/render/video/frame/public/') ||
      path.startsWith('/storage/v1/render/video/frame/sign/') ||
      path.startsWith('/storage/v1/render/video/meta/public/') ||
      path.startsWith('/storage/v1/render/video/meta/sign/')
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
      if (functionName && functionVerifyJwt[functionName] === false) {
        return withCors(await functions.handle(req, { role: 'anon', claims: null }, url))
      }
    }

    if (isLiteShapeHttpPath(path)) {
      const authz = req.headers.get('authorization')
      const bearer = authz?.toLowerCase().startsWith('bearer ') ? authz.slice(7).trim() : null
      const shapeToken =
        bearer ??
        req.headers.get('apikey') ??
        req.headers.get('x-supacloud-capability') ??
        url.searchParams.get('apikey')
      if (!shapeToken) {
        return withCors(
          Response.json({ message: 'No API key found in request' }, { status: 401 })
        )
      }
      let shapeClaims = await verifyJwt(shapeToken, jwtSecret)
      if (config.externalIdentity && shapeToken !== anonKey && shapeToken !== serviceRoleKey) {
        try {
          shapeClaims = validateExternalIdentityClaims(await config.externalIdentity(req))
        } catch (error) {
          const status =
            error instanceof ApiError && [401, 403, 503].includes(error.status) ? error.status : 503
          return withCors(
            Response.json(
              {
                message:
                  status === 503 ? 'Identity verification unavailable' : 'External access denied',
              },
              { status }
            )
          )
        }
      }
      if (!shapeClaims) {
        return withCors(Response.json({ message: 'Invalid API key' }, { status: 401 }))
      }
      const shapeRole = typeof shapeClaims.role === 'string' ? shapeClaims.role : 'anon'
      if (!['anon', 'authenticated', 'service_role', 'supabase_admin'].includes(shapeRole)) {
        return withCors(
          Response.json({ message: `Invalid role: ${shapeRole}` }, { status: 401 })
        )
      }
      const resolveSub = config.externalIdentity
        ? async (subToken: string): Promise<RequestContext | null> => {
            if (subToken === anonKey || subToken === serviceRoleKey) {
              const c = await verifyJwt(subToken, jwtSecret)
              return c ? { role: typeof c.role === 'string' ? c.role : 'anon', claims: c } : null
            }
            const subReq = new Request(req.url, {
              headers: { authorization: `Bearer ${subToken}` },
            })
            const extClaims = validateExternalIdentityClaims(await config.externalIdentity!(subReq))
            const r = typeof extClaims.role === 'string' ? extClaims.role : 'authenticated'
            return { role: r, claims: extClaims }
          }
        : undefined
      return withCors(
        await handleLiteShapeHttpRequest({
          req,
          url,
          ctx: { role: shapeRole, claims: shapeClaims },
          shapes: realtime.shapes,
          jwtSecret,
          resolveSubscriberToken: resolveSub,
        })
      )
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
        emitDebugEvent('trace', 'supacloud://local/traces')
        if (level === 'error' || level === 'warn') {
          emitDebugEvent('trace', 'supacloud://local/preview-errors')
        }
        const layer = detectLiteLayer(p)
        let rlsDiagnostic: RlsDiagnostic | undefined
        if (!isNetworkExposed(config.host) && p.startsWith('/rest/v1')) {
          try {
            const reqMethod = req.method.toUpperCase()
            const authz = req.headers.get('authorization')
            const bearer = authz?.toLowerCase().startsWith('bearer ') ? authz.slice(7) : null
            const token = bearer ?? req.headers.get('apikey') ?? new URL(req.url).searchParams.get('apikey')
            const claims = token ? await verifyJwt(token, jwtSecret) : null
            const role = typeof claims?.role === 'string' ? claims.role : 'anon'
            const jwtSub = typeof claims?.sub === 'string' ? claims.sub : null
            const schema =
              (reqMethod === 'GET' || reqMethod === 'HEAD'
                ? req.headers.get('accept-profile')
                : req.headers.get('content-profile')) ?? 'public'
            const restTarget = decodeURIComponent(p.replace(/^\/rest\/v1\/?/, ''))
            const isRpc = restTarget.startsWith('rpc/')
            const tableName = !isRpc && restTarget ? restTarget.split('/')[0] || null : null
            const operation: RlsOperationKind = isRpc
              ? 'RPC'
              : reqMethod === 'GET' || reqMethod === 'HEAD'
                ? 'SELECT'
                : reqMethod === 'POST'
                  ? 'INSERT'
                  : reqMethod === 'PATCH'
                    ? 'UPDATE'
                    : reqMethod === 'DELETE'
                      ? 'DELETE'
                      : 'UNKNOWN'

            let reason: RlsDiagnosticReason | null = null
            let sqlState: string | undefined
            let errorMessage: string | undefined
            let tableRls: Awaited<ReturnType<typeof inspectTableRls>> = null

            if (res.status === 401 || res.status === 403) {
              if (reqMethod !== 'HEAD' && (res.headers.get('content-type') ?? '').includes('application/json')) {
                const bodyText = await res.clone().text().catch(() => '')
                if (bodyText) {
                  try {
                    const parsed = JSON.parse(bodyText) as { code?: unknown; message?: unknown }
                    if (typeof parsed.code === 'string') sqlState = parsed.code
                    if (typeof parsed.message === 'string') errorMessage = parsed.message
                  } catch {
                    // ignore non-json error body
                  }
                }
              }
              if (tableName) {
                tableRls = await inspectTableRls(db, schema, tableName, role, operation).catch(() => null)
              }
              if (res.status === 401 && (!claims || !token)) {
                reason = 'auth_rejected'
              } else if (tableRls?.missingGrant) {
                reason = 'grant_missing'
              } else if (sqlState === '42501' || res.status === 403) {
                reason = 'rls_denied_42501'
              } else {
                reason = 'auth_rejected'
              }
            } else if (
              reqMethod === 'GET' &&
              (res.status === 200 || res.status === 206) &&
              tableName &&
              (res.headers.get('content-type') ?? '').includes('application/json')
            ) {
              const bodyText = await res.clone().text().catch(() => '')
              if (bodyText.trim() === '[]') {
                tableRls = await inspectTableRls(db, schema, tableName, role, 'SELECT').catch(() => null)
                if (tableRls && (tableRls.rlsEnabled || tableRls.missingGrant)) {
                  reason = tableRls.missingGrant ? 'grant_missing' : 'rls_filtered_empty'
                }
              }
            } else if (
              (reqMethod === 'PATCH' || reqMethod === 'DELETE') &&
              (res.status === 200 || res.status === 204) &&
              tableName
            ) {
              let zeroAffected = false
              if (res.status === 200 && (res.headers.get('content-type') ?? '').includes('application/json')) {
                const bodyText = await res.clone().text().catch(() => '')
                if (bodyText.trim() === '[]') zeroAffected = true
              } else if (res.status === 204) {
                const contentRange = res.headers.get('content-range') ?? ''
                if (contentRange.endsWith('/0')) zeroAffected = true
              }
              if (zeroAffected) {
                tableRls = await inspectTableRls(db, schema, tableName, role, operation).catch(() => null)
                if (tableRls && (tableRls.rlsEnabled || tableRls.missingGrant)) {
                  reason = tableRls.missingGrant ? 'grant_missing' : 'rls_zero_rows_affected'
                }
              }
            }

            if (reason) {
              const explanation = buildRlsExplanation({
                reason,
                role,
                jwtSub,
                schema,
                table: tableName,
                operation,
                status: res.status,
                sqlState,
                errorMessage,
                tableRls,
              })
              rlsDiagnostic = {
                traceId,
                timestamp: new Date().toISOString(),
                method: reqMethod,
                path: p,
                status: res.status,
                reason,
                role,
                jwtSub,
                jwtClaims: sanitizeJwtClaims(claims),
                schema,
                table: tableName,
                operation,
                ...(sqlState !== undefined ? { sqlState } : {}),
                ...(errorMessage !== undefined ? { errorMessage } : {}),
                tableRls,
                explanation,
              }
              rlsDiagnostics.push(rlsDiagnostic)
              emitDebugEvent('rls_diagnostic', 'supacloud://local/preview-errors')
            }
          } catch {
            // never let RLS diagnostics break a response
          }
        }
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
            ...(rlsDiagnostic !== undefined ? { rlsDiagnostic } : {}),
          })
          emitDebugEvent('trace', 'supacloud://local/traces')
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
    rlsDiagnostics,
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
    reloadFunctions: (nextFunctions, nextFunctionEnv, nextVerifyJwt) => {
      const nextMap =
        nextFunctions instanceof Map
          ? nextFunctions
          : new Map(Object.entries(nextFunctions))
      const mergedEnv = nextFunctionEnv ? buildFnEnv(nextFunctionEnv) : undefined
      functions.replaceAll(nextMap, mergedEnv)
      if (nextVerifyJwt) {
        functionVerifyJwt = { ...nextVerifyJwt }
      }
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
        await stop(() => {
          for (const closeStream of [...closeDebugEventStreams]) closeStream()
        })
        await stop(() => modelBridge?.dispose())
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
