/**
 * Public configuration and shared types for the SupaCloud Lite package. {@link BackendConfig}
 * is the primary input to {@link import('./index.js').createBackend}; the rest are
 * the small structural types that config and handlers exchange.
 */
import type { JwtClaims } from './jwt.js'

/** A single SQL migration, in Supabase CLI form (one file under supabase/migrations). */
export interface MigrationFile {
  /** e.g. "20240101120000_create_posts" (no extension) */
  name: string
  /** Raw SQL applied in one statement batch. */
  sql: string
}

/**
 * Configuration for {@link import('./index.js').createBackend}. Every field is
 * optional; an empty config boots an in-memory PGlite backend on the Supabase
 * local-dev defaults. The CLI derives this object from supabase/config.toml plus
 * the project's migrations/functions/seed.
 */
export interface BackendConfig {
  runtimeMode?: import('./functions/profile.js').RuntimeMode
  graphql?: import('./graphql.js').GraphqlOptions
  /** Trusted application verifier. External mode disables local login and local user tokens. */
  externalIdentity?: import('./identity.js').ExternalIdentityVerifier
  /**
   * PGlite data directory. Node: a filesystem path. Browser: "idb://name" or
   * "opfs-ahp://name". Omit for in-memory. Ignored when `engine` is set.
   */
  dataDir?: string
  /**
   * Force the default in-memory database. Ignored when `engine` is set.
   * `dataDir` is not used while this is true.
   */
  memory?: boolean
  /**
   * Custom database engine (e.g. the native embedded Postgres engine from
   * a native runtime module). Default: PGlite on `dataDir`.
   */
  engine?: import('./db/engine.js').DbEngine
  /**
   * Opt-in Rust Realtime protocol core. When set, Phoenix framing, channel
   * state, presence, broadcast fan-out and CDC matching run in the shared Rust
   * core; JWT, RLS, CDC triggers and binary broadcasts stay in Bun.
   */
  realtimeCore?: import('./realtime/engine.js').RealtimeProtocolCore
  /**
   * PostgreSQL persistence and cold-start recovery options for Yrs CRDT room
   * snapshots (`realtime.crdt_snapshots`). Enabled by default.
   */
  realtimeCrdtPersistence?: boolean | import('./realtime/engine.js').RealtimeCrdtPersistenceOptions
  /** Secret used to sign/verify every JWT. Defaults to the Supabase local-dev secret. */
  jwtSecret?: string
  /**
   * Schemas exposed through the Data API (/rest/v1) for anon/authenticated -
   * Postrust's db-schemas. Requests profiling into any other schema get a 406
   * unless made with the service_role key. Default: ['public'].
   */
  dbSchemas?: string[]
  /**
   * Auth setting defaults (the committed baseline, e.g. read from
   * supabase/config.toml's [auth] section). Live studio edits, persisted in the
   * auth.config table, are layered on top. Any omitted key falls back to the
   * built-in default.
   */
  authSettings?: Partial<import('./auth/settings.js').AuthSettings>
  /**
   * Key used to encrypt Vault secrets at rest (pgcrypto). Held only in a session
   * GUC, never stored in the database. Defaults to a value derived from
   * jwtSecret. Required when binding to a network-exposed host (see `host`);
   * always set a dedicated key in production.
   */
  vaultKey?: string
  /** Public API URL of this backend, used for JWT issuer, OAuth callbacks, email links, and Edge Function env. */
  apiUrl?: string
  /** Frontend site URL used as the default Auth redirect target. */
  siteUrl?: string
  /**
   * Host the server is bound to. Used only to decide whether the backend is
   * network-exposed: a non-loopback host turns the default JWT secret and the
   * derived vault key from warnings into hard startup errors. Default: treated
   * as loopback (local dev) when omitted.
   */
  host?: string
  /** Access token lifetime in seconds (default 3600). */
  jwtExpiry?: number
  /**
   * Redirect targets allowed beyond the site URL's own origin (GoTrue's
   * URI_ALLOW_LIST). Entries may use `*`/`**` globs. A `redirect_to` matching
   * neither the site origin nor an entry falls back to the site URL.
   */
  uriAllowList?: string[]
  /** Migrations to apply on boot (Supabase CLI convention: sorted by name). */
  migrations?: MigrationFile[]
  /** SQL from supabase/seed.sql, applied once after the first migration run. */
  seedSql?: string
  /** Where object storage bytes live. Default: in-memory. Node CLI passes a fs driver. */
  storageDriver?: StorageDriver
  /**
   * Credentials for the inbound S3-compatible endpoint at /storage/v1/s3.
   * Omit to keep the endpoint disabled. This is separate from storageDriver:
   * the endpoint is a SigV4/XML frontend over the same buckets and driver.
   */
  s3Endpoint?: {
    accessKeyId: string
    secretAccessKey: string
    region?: string
    bucketScope?: string[]
  }
  /** Edge functions: name → fetch handler or framework router (Elysia/Hono), served at /functions/v1/<name>. */
  functions?: Map<string, import('./functions/handler.js').FunctionRegistryValue> | Record<string, import('./functions/handler.js').FunctionRegistryValue>
  /** Per-function JWT verification setting from config.toml; false makes the function public. */
  functionVerifyJwt?: Record<string, boolean>
  /** Extra env/secrets exposed to functions via FunctionContext.env (e.g. from supabase/functions/.env). */
  functionEnv?: Record<string, string>
  /** Mail transport for OTP/magic-link/recovery emails. Default: console logger. */
  mailer?: Mailer
  /** SMS transport for phone OTP. When absent, phone OTP is enabled only by the loopback dev inbox. */
  smsSender?: SmsSender
  /** OAuth providers, e.g. { google: { clientId, clientSecret } }. Served at /auth/v1/authorize. */
  oauthProviders?: Record<string, import('./auth/oauth.js').OAuthProviderConfig>
  /** Injectable fetch for OAuth provider calls (tests point this at a mock provider). */
  oauthFetch?: typeof fetch
  /** Database webhooks: fire HTTP requests on table changes. */
  webhooks?: import('./webhooks/service.js').WebhookConfig[]
  /** Injectable fetch for webhook delivery (tests capture calls). */
  webhookFetch?: typeof fetch
  /** Injectable fetch for net.http_* (pg_net emulation) delivery (tests capture calls). */
  netFetch?: typeof fetch
  /** Print startup/debug logs. */
  log?: (msg: string) => void
  /**
   * Log the full body of auth emails (OTP codes, magic links) to the server log.
   * Off by default so secrets don't land in log files; the /inbox dev UI still
   * shows the full body regardless. Enable only for local debugging.
   */
  logMailBody?: boolean
  /** Data-retention windows for the background cleanup sweep. */
  retention?: import('./retention/service.js').RetentionConfig
  /** Max rows a single REST read returns (Postrust db-max-rows; config.toml api.max_rows). Unlimited if unset. */
  maxRows?: number
  /** Default per-bucket file size limit in bytes (config.toml storage.file_size_limit). */
  storageFileSizeLimit?: number
  /** Operator-owned image conversion input/output limits; default and maximum 500 MiB each. */
  storageImageTransformLimits?: import('./storage/image-transform.js').ImageTransformLimits
  /** Buckets to create at boot if absent (config.toml storage.buckets.*). */
  buckets?: BucketSeed[]
  /** Force sign-out after this many seconds regardless of activity (config.toml auth.sessions.timebox). */
  sessionTimeboxSeconds?: number
  /** Sign out after this many seconds of inactivity (config.toml auth.sessions.inactivity_timeout). */
  sessionInactivitySeconds?: number
  /** Per-endpoint auth rate-limit rules (config.toml auth.rate_limit.*). Defaults applied when unset. */
  authRateLimits?: Record<string, import('./auth/rate-limit.js').RateLimitRule>
  /** Mount the auth service. Default true; config.toml auth.enabled = false turns /auth/v1 off. */
  authEnabled?: boolean
  /** Start Realtime and background services. Disable for short-lived maintenance commands. Default true. */
  startRuntimeServices?: boolean
  /** Optional local multi-process AppHost handle surfaced in Studio and stopped on close(). */
  appHost?: AppHostRuntimeHandle
  /** Loopback-only bearer token protecting POST /_supacloud/control/model-tx. */
  modelBridgeToken?: string
  /** Project slice permissions attached to local dev personas (`/_supacloud/debug/dev-personas`). */
  devPersonaPermissions?: readonly string[] | (() => readonly string[])
}

export interface AppHostServiceSnapshotLike {
  readonly name: string
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly status: 'stopped' | 'starting' | 'running' | 'crashed'
  readonly pid: number | null
  readonly restarts: number
  readonly exitCode: number | null
  readonly recentLogs: readonly string[]
}

export interface AppHostRuntimeHandle {
  snapshot(): AppHostServiceSnapshotLike[]
  restartService(name: string): Promise<boolean>
  stopAll(): Promise<void>
  serviceUrl?(name: string): string | null
}

/** A rendered outbound email (OTP code, magic link, recovery, etc.). */
export interface MailMessage {
  to: string
  subject: string
  /** Plain-text body. Carries OTP codes / magic links, so it is not logged by default. */
  text: string
}

/** Pluggable mail transport. Default implementation logs to the console. */
export interface Mailer {
  send(msg: MailMessage): Promise<void>
}

/** A rendered outbound SMS. Its body can contain an OTP and must never be logged in production. */
export interface SmsMessage {
  to: string
  body: string
}

/** Pluggable SMS transport. There is no production console fallback. */
export interface SmsSender {
  /** The runtime supplies an abort signal for delivery deadlines and graceful shutdown. */
  send(msg: SmsMessage, options?: { signal: AbortSignal }): Promise<{ messageId?: string } | void>
}

/**
 * The public Supabase local-dev JWT secret. Used when no `jwtSecret` is set so
 * default keys match a stock `supabase start`.
 *
 * SECURITY: forgeable by anyone (it is public). Startup refuses to bind to a
 * network-exposed host while still using it - see {@link import('./security.js').assertSecretsSafe}.
 */
export const DEFAULT_JWT_SECRET = ''

/** Per-request execution context derived from apikey/Authorization headers. */
export interface RequestContext {
  /** Postgres role to SET LOCAL: anon | authenticated | service_role */
  role: string
  /** Verified JWT claims (published to request.jwt.claims for RLS). */
  claims: JwtClaims | null
}

/** A bucket to create at boot (from config.toml [storage.buckets.<id>]). */
export interface BucketSeed {
  id: string
  public: boolean
  /** Per-bucket byte limit, or null for none. */
  fileSizeLimit: number | null
  /** Allowed MIME types, or null for any. */
  allowedMimeTypes: string[] | null
}

/** Pluggable object-storage backend for bucket bytes (in-memory, fs, etc.). */
export interface StorageDriver {
  put(key: string, data: Uint8Array): Promise<void>
  get(key: string): Promise<Uint8Array | null>
  /** Return a lazy file/blob handle when the backend supports it. */
  getBlob?(key: string): Promise<Blob | null>
  delete(key: string): Promise<void>
  deleteMany(keys: string[]): Promise<void>
  /** Remote drivers can require cleanup failures to reach the API caller. */
  cleanupFailureMode?: 'ignore' | 'propagate'
}

/** Error carrying an HTTP status + JSON body, thrown by handlers and rendered as-is to the client. */
export class ApiError extends Error {
  constructor(
    public status: number,
    public body: Record<string, unknown>
  ) {
    super(typeof body["message"] === 'string' ? body["message"] : JSON.stringify(body))
  }
}
