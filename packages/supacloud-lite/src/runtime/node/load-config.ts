/**
 * Read everything SupaCloud Lite can honor from an existing Supabase project's
 * supabase/config.toml, so pointing SupaCloud Lite at that project needs no new config.
 *
 * config.toml is one document, so this is one loader: parse once, then project
 * the tree into a nested `ProjectConfig` that mirrors the file's sections. The
 * CLI spreads those sections into createBackend. Sections for services SupaCloud Lite
 * doesn't run (analytics, pooler, studio/edge-runtime ports, experimental)
 * are intentionally ignored.
 */
import type { AuthSettings } from '../auth/settings.js'
import type { OAuthProviderConfig } from '../auth/oauth.js'
import type { RateLimitRule } from '../auth/rate-limit.js'
import type { BucketSeed } from '../types.js'
import { resolveImageTransformLimits, type ImageTransformLimits } from '../storage/image-transform.js'
import { runtimeMode, type RuntimeMode } from '../functions/profile.js'
import type { GraphqlOptions } from '../graphql.js'
import {
  loadConfigToml,
  tableAt,
  getBool,
  getInt,
  getString,
  getStringArray,
  getByteSize,
  getDurationSeconds,
  type ConfigTable,
  type Environment,
} from './config-toml.js'

/** The project's config.toml, projected into the shapes SupaCloud Lite consumes. */
export interface ProjectConfig {
  lite: {
    runtimeMode: RuntimeMode
    graphql: GraphqlOptions
    identityModule?: string
    migrationBindings?: { manifest: string; environment: string; projectRef: string }
    devSeedUsers?: string[]
  }
  /** the [auth] slice: settings, redirects, sessions, rate limits, OAuth */
  auth: AuthConfig
  /** the [api] slice: exposed schemas and row cap */
  api: ApiConfig
  /** the [storage] slice: default size limit and buckets to seed */
  storage: StorageConfig
  /** the [db.seed] slice: whether/what to seed */
  seed: SeedConfig
  /** per-function options keyed by function name ([functions.<name>]) */
  functions: Record<string, FunctionOptions>
}

/** The `[auth]` slice of config.toml, projected into the shapes the backend consumes. */
export interface AuthConfig {
  /** whether to run the auth service ([auth].enabled) */
  enabled?: boolean
  /** runtime-toggleable settings, layered under the live auth.config table */
  settings: Partial<AuthSettings>
  /** [auth].site_url */
  siteUrl?: string
  /** [auth].jwt_expiry, seconds */
  jwtExpiry?: number
  /** [auth].additional_redirect_urls */
  uriAllowList?: string[]
  /** [auth.rate_limit].* mapped to the auth limiter's rules */
  rateLimits?: Record<string, RateLimitRule>
  /** [auth.sessions].timebox, seconds */
  sessionTimeboxSeconds?: number
  /** [auth.sessions].inactivity_timeout, seconds */
  sessionInactivitySeconds?: number
  /** OAuth providers from [auth.external.*] and env-var fallbacks */
  oauthProviders: Record<string, OAuthProviderConfig>
}

/** The `[api]` slice of config.toml. */
export interface ApiConfig {
  /** [api].schemas: schemas exposed through the Data API (db-schemas) */
  schemas?: string[]
  /** [api].max_rows: REST read row cap */
  maxRows?: number
}

/** The `[storage]` slice of config.toml. */
export interface StorageConfig {
  /** [storage].file_size_limit: default per-bucket byte limit */
  fileSizeLimit?: number
  /** [storage.image_transformation].max_input_bytes / max_output_bytes */
  imageTransformLimits?: ImageTransformLimits
  /** [storage.buckets.*]: buckets to create at boot */
  buckets?: BucketSeed[]
}

/** The `[db.seed]` slice of config.toml. */
export interface SeedConfig {
  /** [db.seed].enabled */
  enabled?: boolean
  /** [db.seed].sql_paths (files or globs, relative to supabase/) */
  paths?: string[]
}

/** Per-function `[functions.<name>]` options. */
export interface FunctionOptions {
  /** [functions.<name>].enabled */
  enabled?: boolean
  /** [functions.<name>].verify_jwt */
  verifyJwt?: boolean
  /** [functions.<name>].entrypoint, relative to the project root */
  entrypoint?: string
  /** [functions.<name>].framework: fetch (default), elysia, or hono */
  framework?: import('../functions/handler.js').FunctionFramework
  /** [functions.<name>].timeout_ms: invocation timeout (Edge Runtime limits.timeout_ms) */
  timeoutMs?: number
  /** [functions.<name>].max_request_body_bytes (Edge Runtime limits.max_request_body_bytes) */
  maxRequestBodyBytes?: number
  /** [functions.<name>].max_response_body_bytes (Edge Runtime limits.max_response_body_bytes) */
  maxResponseBodyBytes?: number
  /** [functions.<name>].wait_until_timeout_ms (Edge Runtime limits.wait_until_timeout_ms) */
  waitUntilTimeoutMs?: number
  /**
   * [functions.<name>].max_heap_bytes (Edge Runtime limits.max_heap_bytes).
   * Recorded for contract compatibility. Lite does not enforce a Worker heap.
   */
  maxHeapBytes?: number
  /** [functions.<name>].outbound_hosts: fetch host allowlist (Edge Runtime capabilities.outbound_hosts) */
  outboundHosts?: string[]
  /** [functions.<name>].secrets: env keys exposed to the function (Edge Runtime capabilities.secrets) */
  secrets?: string[]
  /** [functions.<name>].background: EdgeRuntime.waitUntil gate (Edge Runtime capabilities.background); lite defaults to true */
  background?: boolean
}

/** Parse supabase/config.toml once and project it into a {@link ProjectConfig}. */
export function loadProjectConfig(projectDir: string, env: Environment = process.env, modeOverride?: RuntimeMode): ProjectConfig {
  const root = loadConfigToml(projectDir, env)
  const mode = runtimeMode(modeOverride ?? env.SUPACLOUD_LITE_RUNTIME_MODE ?? getString(tableAt(root, 'lite'), 'runtime_mode'))
  return {
    lite: readLite(root, mode),
    auth: readAuth(root, env),
    api: readApi(root),
    storage: readStorage(root),
    seed: readSeed(root),
    functions: readFunctions(root, mode),
  }
}

function readLite(root: ConfigTable, mode: RuntimeMode): ProjectConfig['lite'] {
  const graphql = tableAt(root, 'lite.graphql')
  const bindings = tableAt(root, 'lite.migration_bindings')
  const out: ProjectConfig['lite'] = {
    runtimeMode: mode,
    graphql: {
      enabled: getBool(graphql, 'enabled'),
      maxRequestBodyBytes: getInt(graphql, 'max_request_body_bytes'),
      statementTimeoutMs: getInt(graphql, 'statement_timeout_ms'),
      slowQueryThresholdMs: getInt(graphql, 'slow_query_threshold_ms'),
    },
    identityModule: getString(tableAt(root, 'lite.identity'), 'module'),
    devSeedUsers: getStringArray(tableAt(root, 'lite.dev'), 'seed_users'),
  }
  for (const key of ['max_request_body_bytes', 'statement_timeout_ms', 'slow_query_threshold_ms']) {
    const value = graphql?.values.get(key)
    if (value !== undefined && (typeof value !== 'string' || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) <= 0)) {
      throw new Error(`invalid GraphQL option: ${key}`)
    }
  }
  if (graphql?.values.has('enabled') && getBool(graphql, 'enabled') === undefined) throw new Error('invalid GraphQL enabled option')
  const identity = tableAt(root, 'lite.identity')
  if (identity && !out.identityModule) throw new Error('Lite identity configuration requires a module')
  if (bindings) {
    const manifest = getString(bindings, 'manifest')
    const environment = getString(bindings, 'environment')
    const projectRef = getString(bindings, 'project_ref')
    if (!manifest || !environment || !projectRef) throw new Error('Lite migration bindings require manifest, environment and project_ref')
    out.migrationBindings = { manifest, environment, projectRef }
  }
  return out
}

// ── [auth] ─────────────────────────────────────────────────────────────────

function readAuth(root: ConfigTable, env: Environment): AuthConfig {
  const auth = tableAt(root, 'auth')
  const out: AuthConfig = { settings: readAuthSettings(root), oauthProviders: readOAuthProviders(root, env) }

  const enabled = getBool(auth, 'enabled')
  if (enabled !== undefined) out.enabled = enabled
  const siteUrl = getString(auth, 'site_url')
  if (siteUrl !== undefined) out.siteUrl = siteUrl
  const jwtExpiry = getInt(auth, 'jwt_expiry')
  if (jwtExpiry !== undefined && jwtExpiry > 0) out.jwtExpiry = jwtExpiry
  const redirects = getStringArray(auth, 'additional_redirect_urls')
  if (redirects !== undefined) out.uriAllowList = redirects

  const rateLimits = readRateLimits(root)
  if (rateLimits) out.rateLimits = rateLimits

  const sessions = tableAt(root, 'auth.sessions')
  const timebox = getDurationSeconds(sessions, 'timebox')
  if (timebox !== undefined) out.sessionTimeboxSeconds = timebox
  const inactivity = getDurationSeconds(sessions, 'inactivity_timeout')
  if (inactivity !== undefined) out.sessionInactivitySeconds = inactivity

  return out
}

/** The [auth]/[auth.email]/[auth.sms]/[auth.captcha]/[auth.mfa] keys that become AuthSettings defaults. */
function readAuthSettings(root: ConfigTable): Partial<AuthSettings> {
  const auth = tableAt(root, 'auth')
  const email = tableAt(root, 'auth.email')
  const sms = tableAt(root, 'auth.sms')
  const captcha = tableAt(root, 'auth.captcha')
  const mfa = tableAt(root, 'auth.mfa')
  const mfaTotp = tableAt(root, 'auth.mfa.totp')
  const recoveryCodes = tableAt(root, 'auth.mfa.recovery_codes')
  const out: Partial<AuthSettings> = {}

  // Signups: [auth].disable_signup (legacy) or enable_signup at [auth]/[auth.email].
  const disableSignup = getBool(auth, 'disable_signup')
  if (disableSignup !== undefined) out.disableSignup = disableSignup
  const enableSignup = getBool(auth, 'enable_signup') ?? getBool(email, 'enable_signup')
  if (enableSignup !== undefined) out.disableSignup = !enableSignup

  const anon = getBool(auth, 'enable_anonymous_sign_ins')
  if (anon !== undefined) out.anonymousUsers = anon

  // enable_confirmations (require email confirmation) is the inverse of autoconfirm;
  // [auth.email] is canonical, top-level [auth] is the legacy alias.
  const confirmations = getBool(email, 'enable_confirmations') ?? getBool(auth, 'enable_confirmations')
  if (confirmations !== undefined) out.autoconfirm = !confirmations

  const minLen = getInt(auth, 'minimum_password_length')
  if (minLen !== undefined) out.minPasswordLength = minLen
  const requireReauthentication =
    getBool(auth, 'security_update_password_require_reauthentication')
    ?? getBool(auth, 'password_require_reauthentication')
  if (requireReauthentication !== undefined) out.requirePasswordReauthentication = requireReauthentication

  const otpLength = getInt(email, 'otp_length')
  if (otpLength !== undefined) out.otpLength = otpLength
  const otpExpiry = getInt(email, 'otp_expiry')
  if (otpExpiry !== undefined) out.otpExpirySeconds = otpExpiry

  const smsEnabled = getBool(sms, 'enabled')
  if (smsEnabled !== undefined) out.smsEnabled = smsEnabled
  const smsSignup = getBool(sms, 'enable_signup')
  if (smsSignup !== undefined) out.smsSignupEnabled = smsSignup
  const smsFrequency = getDurationSeconds(sms, 'max_frequency')
  if (smsFrequency !== undefined) out.smsOtpCooldownSeconds = smsFrequency
  const smsTemplate = getString(sms, 'template')
  if (smsTemplate !== undefined) out.smsTemplate = smsTemplate

  const captchaProvider = getString(captcha, 'provider')
  if (captchaProvider === 'none' || captchaProvider === 'local') out.captchaProvider = captchaProvider
  const captchaTtl = getDurationSeconds(captcha, 'challenge_ttl')
  if (captchaTtl !== undefined) out.captchaChallengeTtlSeconds = captchaTtl
  const captchaAttempts = getInt(captcha, 'max_attempts')
  if (captchaAttempts !== undefined) out.captchaMaxAttempts = captchaAttempts

  const maxFactors = getInt(mfa, 'max_enrolled_factors')
  if (maxFactors !== undefined) out.maxEnrolledFactors = maxFactors
  const totpEnroll = getBool(mfaTotp, 'enroll_enabled')
  if (totpEnroll !== undefined) out.totpEnrollEnabled = totpEnroll
  const totpVerify = getBool(mfaTotp, 'verify_enabled')
  if (totpVerify !== undefined) out.totpVerifyEnabled = totpVerify
  const recoveryEnroll = getBool(recoveryCodes, 'enroll_enabled')
  if (recoveryEnroll !== undefined) out.recoveryCodesEnrollEnabled = recoveryEnroll
  const recoveryVerify = getBool(recoveryCodes, 'verify_enabled')
  if (recoveryVerify !== undefined) out.recoveryCodesVerifyEnabled = recoveryVerify
  const recoveryCount = getInt(recoveryCodes, 'count')
  if (recoveryCount !== undefined) out.recoveryCodesCount = recoveryCount
  const recoveryLength = getInt(recoveryCodes, 'code_length')
  if (recoveryLength !== undefined) out.recoveryCodeLength = recoveryLength
  const recoveryAttempts = getInt(recoveryCodes, 'max_verify_attempts')
  if (recoveryAttempts !== undefined) out.recoveryCodesMaxVerifyAttempts = recoveryAttempts
  const recoveryLockout = getDurationSeconds(recoveryCodes, 'lockout_duration')
  if (recoveryLockout !== undefined) out.recoveryCodesLockoutSeconds = recoveryLockout

  return out
}

/** Map [auth.rate_limit].* to the auth limiter's rules (GoTrue's windows). */
function readRateLimits(root: ConfigTable): Record<string, RateLimitRule> | undefined {
  const rl = tableAt(root, 'auth.rate_limit')
  if (!rl) return undefined
  const out: Record<string, RateLimitRule> = {}
  const FIVE_MIN = 5 * 60 * 1000
  const ONE_HOUR = 60 * 60 * 1000

  const signIn = getInt(rl, 'sign_in_sign_ups')
  if (signIn !== undefined) {
    out.token = { limit: signIn, windowMs: FIVE_MIN }
    out.signup = { limit: signIn, windowMs: FIVE_MIN }
  }
  const verify = getInt(rl, 'token_verifications')
  if (verify !== undefined) out.verify = { limit: verify, windowMs: FIVE_MIN }
  const email = getInt(rl, 'email_sent')
  if (email !== undefined) {
    out.otp = { limit: email, windowMs: ONE_HOUR }
    out.recover = { limit: email, windowMs: ONE_HOUR }
  }
  const sms = getInt(rl, 'sms_sent')
  if (sms !== undefined) out.sms = { limit: sms, windowMs: ONE_HOUR }
  return Object.keys(out).length ? out : undefined
}

/**
 * OAuth providers, highest precedence first:
 *   1. config.toml [auth.external.<provider>]
 *   2. GOTRUE_EXTERNAL_<PROVIDER>_CLIENT_ID / _SECRET / _ENABLED
 *   3. SUPACLOUD_LITE_OAUTH_<PROVIDER>_CLIENT_ID / _CLIENT_SECRET / _ENABLED
 * Endpoints come from presets in oauth.ts; only real overrides are passed.
 */
function readOAuthProviders(root: ConfigTable, env: Environment): Record<string, OAuthProviderConfig> {
  const out: Record<string, OAuthProviderConfig> = {}

  const external = tableAt(root, 'auth.external')
  if (external) {
    for (const [name, t] of external.children) {
      const enabled = getBool(t, 'enabled') ?? true
      const clientId = getString(t, 'client_id')
      const secret = getString(t, 'secret')
      if (!enabled || !clientId || !secret) continue
      const url = getString(t, 'url')
      out[name.toLowerCase()] = {
        clientId,
        clientSecret: secret,
        authorizeUrl: getString(t, 'authorize_url') ?? (url ? `${url}/authorize` : undefined),
        tokenUrl: getString(t, 'token_url') ?? (url ? `${url}/token` : undefined),
        userInfoUrl: getString(t, 'userinfo_url') ?? (url ? `${url}/userinfo` : undefined),
        scopes: getString(t, 'scopes'),
        idTokenIssuer: getString(t, 'id_token_issuer') ?? getString(t, 'issuer'),
        idTokenJwksUrl: getString(t, 'id_token_jwks_url') ?? getString(t, 'jwks_url'),
        idTokenAudience: getString(t, 'id_token_audience') ?? clientId,
        ssoDomains: getStringArray(t, 'sso_domains'),
      }
    }
  }

  collectEnvProviders(env, out, 'GOTRUE_EXTERNAL_', 'SECRET')
  collectEnvProviders(env, out, 'SUPACLOUD_LITE_OAUTH_', 'CLIENT_SECRET')
  return out
}

/** Collect providers declared via `<prefix><NAME>_CLIENT_ID/_<secretKey>/_ENABLED` env vars. */
function collectEnvProviders(
  env: Environment,
  out: Record<string, OAuthProviderConfig>,
  prefix: string,
  secretKey: string
): void {
  const names = new Set<string>()
  for (const key of Object.keys(env)) {
    if (key.startsWith(prefix) && key.endsWith('_CLIENT_ID')) {
      names.add(key.slice(prefix.length, -'_CLIENT_ID'.length))
    }
  }
  for (const upper of names) {
    const name = upper.toLowerCase()
    if (out[name]) continue // higher-precedence source already set it
    const g = (s: string) => env[`${prefix}${upper}_${s}`]
    const clientId = g('CLIENT_ID')
    const clientSecret = g(secretKey)
    if (!clientId || !clientSecret) continue
    if (g('ENABLED') !== undefined && g('ENABLED') !== 'true') continue
    out[name] = {
      clientId,
      clientSecret,
      authorizeUrl: g('AUTHORIZE_URL'),
      tokenUrl: g('TOKEN_URL'),
      userInfoUrl: g('USERINFO_URL'),
      scopes: g('SCOPES'),
      idTokenIssuer: g('ID_TOKEN_ISSUER') ?? g('ISSUER'),
      idTokenJwksUrl: g('ID_TOKEN_JWKS_URL') ?? g('JWKS_URL'),
      idTokenAudience: g('ID_TOKEN_AUDIENCE') ?? clientId,
    }
  }
}

// ── [api] ────────────────────────────────────────────────────────────────

function readApi(root: ConfigTable): ApiConfig {
  const api = tableAt(root, 'api')
  const out: ApiConfig = {}
  const schemas = getStringArray(api, 'schemas')
  if (schemas !== undefined) out.schemas = schemas
  const maxRows = getInt(api, 'max_rows')
  if (maxRows !== undefined && maxRows > 0) out.maxRows = maxRows
  return out
}

// ── [storage] ──────────────────────────────────────────────────────────────

function readStorage(root: ConfigTable): StorageConfig {
  const storage = tableAt(root, 'storage')
  const out: StorageConfig = {}
  const limit = getByteSize(storage, 'file_size_limit')
  if (limit !== undefined) out.fileSizeLimit = limit
  const image = tableAt(root, 'storage.image_transformation')
  if (image) {
    const limits: ImageTransformLimits = {}
    for (const [key, field] of [['max_input_bytes', 'maxInputBytes'], ['max_output_bytes', 'maxOutputBytes']] as const) {
      if (!image.values.has(key)) continue
      const value = getByteSize(image, key)
      if (value === undefined) throw new Error(`Invalid image transformation ${key}`)
      limits[field] = value
    }
    out.imageTransformLimits = resolveImageTransformLimits(limits)
  }

  const buckets = tableAt(root, 'storage.buckets')
  if (buckets && buckets.children.size > 0) {
    out.buckets = [...buckets.children].map(([id, t]) => ({
      id,
      public: getBool(t, 'public') ?? false,
      fileSizeLimit: getByteSize(t, 'file_size_limit') ?? null,
      allowedMimeTypes: getStringArray(t, 'allowed_mime_types') ?? null,
    }))
  }
  return out
}

// ── [db.seed] ──────────────────────────────────────────────────────────────

function readSeed(root: ConfigTable): SeedConfig {
  const seed = tableAt(root, 'db.seed')
  const out: SeedConfig = {}
  const enabled = getBool(seed, 'enabled')
  if (enabled !== undefined) out.enabled = enabled
  const paths = getStringArray(seed, 'sql_paths')
  if (paths !== undefined) out.paths = paths
  return out
}

// ── [functions.<name>] ───────────────────────────────────────────────────

function readFunctions(root: ConfigTable, mode: RuntimeMode): Record<string, FunctionOptions> {
  const fns = tableAt(root, 'functions')
  const out: Record<string, FunctionOptions> = {}
  if (!fns) return out
  for (const [name, t] of fns.children) {
    const opts: FunctionOptions = {}
    const enabled = getBool(t, 'enabled')
    if (enabled !== undefined) opts.enabled = enabled
    const verifyJwt = getBool(t, 'verify_jwt')
    if (verifyJwt !== undefined) opts.verifyJwt = verifyJwt
    const entrypoint = getString(t, 'entrypoint')
    if (entrypoint !== undefined) opts.entrypoint = entrypoint
    const framework = getString(t, 'framework')
    if (framework !== undefined) {
      if (framework === 'fetch' || framework === 'elysia' || framework === 'hono') {
        opts.framework = framework
      } else {
        if (mode === 'strict') throw new Error(`invalid framework for function "${name}"`)
        console.warn(`  warning: [functions.${name}] framework "${framework}" is not one of fetch/elysia/hono; falling back to fetch`)
      }
    }
    if (mode === 'strict') {
      for (const key of ['timeout_ms', 'max_request_body_bytes', 'max_response_body_bytes', 'wait_until_timeout_ms', 'max_heap_bytes']) {
        if (t.values.has(key)) {
          const value = t.values.get(key)
          if (typeof value !== 'string' || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) <= 0) {
            throw new Error(`invalid strict function limit: ${name}.${key}`)
          }
        }
      }
      for (const key of ['background', 'enabled', 'verify_jwt']) {
        if (t.values.has(key) && getBool(t, key) === undefined) throw new Error(`invalid strict function option: ${name}.${key}`)
      }
      for (const key of ['secrets', 'outbound_hosts']) {
        if (t.values.has(key) && getStringArray(t, key) === undefined) throw new Error(`invalid strict function option: ${name}.${key}`)
      }
    }
    const timeoutMs = getInt(t, 'timeout_ms')
    if (timeoutMs !== undefined && timeoutMs > 0) opts.timeoutMs = timeoutMs
    const maxRequestBodyBytes = getInt(t, 'max_request_body_bytes')
    if (maxRequestBodyBytes !== undefined && maxRequestBodyBytes > 0) opts.maxRequestBodyBytes = maxRequestBodyBytes
    const maxResponseBodyBytes = getInt(t, 'max_response_body_bytes')
    if (maxResponseBodyBytes !== undefined && maxResponseBodyBytes > 0) opts.maxResponseBodyBytes = maxResponseBodyBytes
    const waitUntilTimeoutMs = getInt(t, 'wait_until_timeout_ms')
    if (waitUntilTimeoutMs !== undefined && waitUntilTimeoutMs > 0) opts.waitUntilTimeoutMs = waitUntilTimeoutMs
    const maxHeapBytes = getInt(t, 'max_heap_bytes')
    if (maxHeapBytes !== undefined && maxHeapBytes > 0) opts.maxHeapBytes = maxHeapBytes
    const outboundHosts = getStringArray(t, 'outbound_hosts')
    if (outboundHosts !== undefined) opts.outboundHosts = outboundHosts
    const secrets = getStringArray(t, 'secrets')
    if (secrets !== undefined) opts.secrets = secrets
    const background = getBool(t, 'background')
    if (background !== undefined) opts.background = background
    out[name] = opts
  }
  return out
}
