import { chmod, link, lstat, mkdir, readFile, realpath, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, parse, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createBackend, type SupaCloudLiteBackend } from './runtime/index.js'
import { mintProjectApiKeys } from './runtime/jwt.js'
import type { WebhookConfig } from './runtime/webhooks/service.js'
import { serveBun, type RunningServer } from './runtime/node/bun-server.js'
import { FsStorageDriver } from './runtime/node/fs-driver.js'
import { loadProjectConfig, type ProjectConfig } from './runtime/node/load-config.js'
import { loadFunctionEnv, loadFunctions } from './runtime/node/load-functions.js'
import { createNativeEngine, isNativeEngineSupported } from './runtime/node/native/engine.js'
import {
  ensurePowerSyncReplicationCatalog,
  validatePowerSyncReplicationOptions,
  type NativeReplicationOptions,
} from './runtime/node/native/replication.js'
import { loadSupabaseProject } from './runtime/node/project.js'
import { MemoryStorageDriver } from './runtime/storage/driver.js'
import { S3StorageDriver, type S3StorageDriverOptions } from './runtime/storage/s3-driver.js'
import type { S3EndpointOptions } from './runtime/storage/s3.js'
import type { SmsSender, StorageDriver } from './runtime/types.js'
import { validateExternalIdentityClaims, type ExternalIdentityVerifier } from './runtime/identity.js'
import { isRecord } from './runtime/validation.js'
import type { DbEngine } from './runtime/db/engine.js'
import { openRealtimeCore } from './runtime/realtime/core-asset.js'
import type { RealtimeProtocolCore } from './runtime/realtime/engine.js'
import type { RuntimeMode } from './runtime/functions/profile.js'
import type { GraphqlOptions } from './runtime/graphql.js'
import { createExternalAuthProxy } from './runtime/auth/proxy.js'
import type { SeedOptions } from './runtime/node/project.js'
import { isNetworkExposed } from './runtime/security.js'
import {
  createControlRpcHandler,
  discoverProjectSlicePermissions,
  mintDevAuthTokensOnBackend,
  removeControlChannel,
  writeControlChannel,
} from './control-rpc.js'

const RESET_INITIALIZATION_ERROR = 'db reset requires initialized state; run "supacloud-lite migrate" first'
const RESET_INVALID_SECRETS_ERROR = 'db reset requires a valid project secrets marker; restore the state before retrying'

/**
 * Open the embedded Rust Realtime core.
 *
 * Lite has one Realtime implementation. When runtime services are starting the
 * core must load; there is no TypeScript fallback and no implementation mode
 * to select. Failures propagate so an operator sees a capability error instead
 * of silently serving a different protocol engine.
 */
async function openLiteRealtimeCore(): Promise<RealtimeProtocolCore> {
  const opened = await openRealtimeCore()
  const core: RealtimeProtocolCore = {
    call: opened.core.call.bind(opened.core),
    close: opened.close,
  }
  process.once('exit', () => {
    void opened.close()
  })
  return core
}

export interface ProjectSecrets {
  jwtSecret: string
  vaultKey: string
  createdAt: string
}

export interface ProjectPaths {
  projectDir: string
  stateDir: string
  dataDir?: string
  storageDir: string
  secretsFile: string
  databaseEngine: DatabaseEngine
}

export interface ProjectRuntimeOptions {
  runtimeMode?: RuntimeMode
  graphql?: GraphqlOptions
  externalIdentity?: ExternalIdentityVerifier
  identityModule?: string
  externalAuthProxyIssuer?: string
  externalAuthProxyRedirectOrigins?: string[]
  postgresDir?: string
  migrationBindings?: SeedOptions['bindings']
  projectDir?: string
  stateDir?: string
  dataDir?: string
  storageDir?: string
  storageBackend?: ConfiguredStorageBackend
  storageDriver?: StorageDriver
  smsSender?: SmsSender
  s3?: S3StorageDriverOptions
  /** Inbound /storage/v1/s3 credentials; env fallback: SUPACLOUD_LITE_S3_ENDPOINT_* */
  s3Endpoint?: S3EndpointOptions
  host?: string
  port?: number
  apiUrl?: string
  siteUrl?: string
  memory?: boolean
  engine?: DatabaseEngine
  replicationProfile?: ReplicationProfile
  replicationHost?: string
  replicationPort?: number
  replicationAllowCidrs?: string[]
  powersyncPublicationTables?: string[]
  powersyncPassword?: string
  replicationTlsCertFile?: string
  replicationTlsKeyFile?: string
  applyMigrations?: boolean
  includeFunctions?: boolean
  includeWebhooks?: boolean
  includeSeed?: boolean
  includeIdentity?: boolean
  startRuntimeServices?: boolean
  /** Explicit Realtime core for tests or embedded callers. */
  realtimeCore?: RealtimeProtocolCore
  log?: (message: string) => void
}

export interface ProjectBackend {
  bindingAttestation?: Awaited<ReturnType<typeof loadSupabaseProject>>['bindingAttestation']
  backend: SupaCloudLiteBackend
  config: ProjectConfig
  paths: ProjectPaths
  host: string
  port: number
  url: string
  migrationCount: number
  functionNames: string[]
  webhookCount: number
  storageBackend: StorageBackend
  databaseEngine: DatabaseEngine
  replicationProfile?: ReplicationProfile
  modelBridgeToken?: string
}

export type DatabaseEngine = 'pglite' | 'native'
export type ReplicationProfile = 'powersync'
export type StorageBackend = 'fs' | 'memory' | 's3' | 'custom'
export type ConfiguredStorageBackend = Exclude<StorageBackend, 'custom'>

const LITE_PROJECT_REF = 'local'

function liteFunctionRuntimeEnv(port: number, functionEnv: Record<string, string>): Record<string, string> {
  const internalBaseUrl = `http://127.0.0.1:${port}`
  return {
    ...functionEnv,
    // Keep the function environment aligned with the full Edge Runtime's
    // project-scoped routing variables. Project .env values cannot replace
    // these host-owned bindings.
    SUPACLOUD_PROJECT_REF: LITE_PROJECT_REF,
    X_PROJECT_REF: LITE_PROJECT_REF,
    SUPACLOUD_RUNTIME_MODE: 'lite',
    SUPACLOUD_INTERNAL_SUPABASE_URL: internalBaseUrl,
    SUPACLOUD_INTERNAL_AUTH_URL: `${internalBaseUrl}/auth/v1`,
    SUPACLOUD_INTERNAL_REST_URL: `${internalBaseUrl}/rest/v1`,
  }
}

export interface RunningProjectServer extends ProjectBackend {
  server: RunningServer
  close: () => Promise<void>
}

export function resolveProjectPaths(options: ProjectRuntimeOptions = {}): ProjectPaths {
  const projectDir = resolve(options.projectDir ?? process.cwd())
  const stateDir = resolvePath(projectDir, options.stateDir ?? process.env.SUPACLOUD_LITE_STATE_DIR ?? '.supacloud-lite')
  const databaseEngine = resolveDatabaseEngine(options.engine, options.memory)
  const dataDir = options.memory
    ? undefined
    : resolvePath(
        projectDir,
        options.dataDir ?? process.env.SUPACLOUD_LITE_DATA_DIR ?? join(stateDir, databaseEngine === 'native' ? 'pgdata' : 'db')
      )
  const storageDir = resolvePath(
    projectDir,
    options.storageDir ?? process.env.SUPACLOUD_LITE_STORAGE_DIR ?? join(stateDir, 'storage')
  )
  return {
    projectDir,
    stateDir,
    dataDir,
    storageDir,
    secretsFile: join(stateDir, 'secrets.json'),
    databaseEngine,
  }
}

export async function assertResetPathsSafe(paths: ProjectPaths): Promise<void> {
  const stateDir = resolve(paths.stateDir)
  if (stateDir === parse(stateDir).root) throw new Error('refusing to use the filesystem root as the state directory')
  const stateInfo = await requiredResetEntry(stateDir)
  if (!stateInfo.isDirectory() || stateInfo.isSymbolicLink()) {
    throw new Error(`refusing to reset through an invalid state directory: ${stateDir}`)
  }
  const canonicalStateDir = await realpath(stateDir)
  const secretsFile = resolve(paths.secretsFile)
  if (secretsFile !== join(stateDir, 'secrets.json')) {
    throw new Error(`refusing to reset a state directory with an invalid secrets marker path: ${secretsFile}`)
  }
  const markerInfo = await requiredResetEntry(secretsFile)
  if (!markerInfo.isFile() || markerInfo.isSymbolicLink()) {
    throw new Error(RESET_INVALID_SECRETS_ERROR)
  }
  await assertResetSecretsValid(secretsFile)
  const targets = [
    ...(paths.dataDir ? [['database', paths.dataDir] as const] : []),
    ['storage', paths.storageDir] as const,
  ]
  for (const [label, targetPath] of targets) {
    const target = resolve(targetPath)
    const relativePath = relative(stateDir, target)
    if (!relativePath || relativePath.startsWith('..') || isAbsolute(relativePath)) {
      throw new Error(`refusing to reset ${label} path outside the state directory: ${target}`)
    }
    await assertResetTargetCanonical(stateDir, canonicalStateDir, target, label)
  }
}

async function requiredResetEntry(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(RESET_INITIALIZATION_ERROR)
    throw error
  }
}

async function assertResetSecretsValid(path: string): Promise<void> {
  let serializedSecrets: string
  try {
    serializedSecrets = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(RESET_INITIALIZATION_ERROR)
    throw error
  }
  // Persisted marker content is untrusted; collapse parse/shape failures before any destructive work.
  try {
    validateSecrets(JSON.parse(serializedSecrets) as Partial<ProjectSecrets>)
  } catch {
    throw new Error(RESET_INVALID_SECRETS_ERROR)
  }
}

async function assertResetTargetCanonical(
  stateDir: string,
  canonicalStateDir: string,
  target: string,
  label: string
): Promise<void> {
  let current = target
  while (current !== stateDir) {
    try {
      if ((await lstat(current)).isSymbolicLink()) {
        throw new Error(`refusing to reset ${label} path through a symbolic link: ${current}`)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const parent = dirname(current)
    if (parent === current) throw new Error(`refusing to reset ${label} path outside the state directory: ${target}`)
    current = parent
  }
  const existingAncestor = await nearestExistingAncestor(target)
  const canonicalTarget = resolve(await realpath(existingAncestor), relative(existingAncestor, target))
  const canonicalRelative = relative(canonicalStateDir, canonicalTarget)
  if (!canonicalRelative || canonicalRelative.startsWith('..') || isAbsolute(canonicalRelative)) {
    throw new Error(`refusing to reset ${label} path outside the canonical state directory: ${target}`)
  }
}

async function nearestExistingAncestor(target: string): Promise<string> {
  let current = target
  while (true) {
    try {
      await lstat(current)
      return current
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const parent = dirname(current)
    if (parent === current) throw new Error(`unable to resolve an existing ancestor for ${target}`)
    current = parent
  }
}

export async function ensureProjectSecrets(paths: ProjectPaths): Promise<ProjectSecrets> {
  const envJwt = process.env.SUPACLOUD_LITE_JWT_SECRET
  const envVault = process.env.SUPACLOUD_LITE_VAULT_KEY
  if (envJwt && envVault) return validateSecrets({ jwtSecret: envJwt, vaultKey: envVault, createdAt: 'environment' })

  await mkdir(paths.stateDir, { recursive: true, mode: 0o700 })
  await chmod(paths.stateDir, 0o700)
  let stored: ProjectSecrets
  try {
    stored = validateSecrets(JSON.parse(await readFile(paths.secretsFile, 'utf8')) as Partial<ProjectSecrets>)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    const candidate = {
      jwtSecret: randomHex(48),
      vaultKey: randomHex(32),
      createdAt: new Date().toISOString(),
    }
    const temporaryFile = `${paths.secretsFile}.${crypto.randomUUID()}.tmp`
    try {
      await writeFile(temporaryFile, `${JSON.stringify(candidate, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
      await link(temporaryFile, paths.secretsFile)
      stored = candidate
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      stored = validateSecrets(JSON.parse(await readFile(paths.secretsFile, 'utf8')) as Partial<ProjectSecrets>)
    } finally {
      await unlink(temporaryFile).catch((error) => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      })
    }
  }
  await chmod(paths.secretsFile, 0o600)
  return validateSecrets({
    ...stored,
    jwtSecret: envJwt ?? stored.jwtSecret,
    vaultKey: envVault ?? stored.vaultKey,
  })
}

export async function mintProjectKeys(jwtSecret: string): Promise<{ anonKey: string; serviceRoleKey: string }> {
  return await mintProjectApiKeys(jwtSecret)
}

export async function createProjectBackend(options: ProjectRuntimeOptions = {}): Promise<ProjectBackend> {
  const paths = resolveProjectPaths(options)
  const host = options.host ?? process.env.SUPACLOUD_LITE_HOST ?? '127.0.0.1'
  const port = options.port ?? parsePort(process.env.SUPACLOUD_LITE_PORT ?? process.env.PORT, 54321)
  const url = options.apiUrl ?? process.env.SUPACLOUD_LITE_API_URL ?? `http://${displayHost(host)}:${port}`
  const config = loadProjectConfig(paths.projectDir, process.env, options.runtimeMode)
  const bindings = options.migrationBindings ?? await loadProjectBindings(paths.projectDir, config)
  const project = await loadSupabaseProject(paths.projectDir, {
    enabled: options.includeSeed === false ? false : config.seed.enabled,
    paths: config.seed.paths,
    bindings,
  })
  const externalIdentity = options.externalIdentity ?? (options.includeIdentity !== false
    ? await loadProjectIdentity(paths.projectDir, options.identityModule ?? config.lite.identityModule)
    : undefined)
  const functions = options.includeFunctions === false ? new Map() : await loadFunctions(paths.projectDir, config.functions, config.lite.runtimeMode)
  const functionEnv = options.includeFunctions === false ? {} : liteFunctionRuntimeEnv(port, await loadFunctionEnv(paths.projectDir))
  const secrets = await ensureProjectSecrets(paths)
  const webhooks = options.includeWebhooks === false ? [] : await loadWebhooks(paths.projectDir)
  const configuredStorageBackend = options.storageDriver ? 'fs' : resolveStorageBackend(options.storageBackend)
  const storageBackend: StorageBackend = options.storageDriver ? 'custom' : configuredStorageBackend
  const databaseEngine = paths.databaseEngine
  const replication = resolveNativeReplicationOptions(options, databaseEngine)

  if (paths.dataDir) {
    await mkdir(paths.dataDir, { recursive: true, mode: 0o700 })
    await chmod(paths.dataDir, 0o700)
  }
  await mkdir(paths.storageDir, { recursive: true, mode: 0o700 })
  await chmod(paths.storageDir, 0o700)

  const storageDriver = options.storageDriver ?? createStorageDriver(configuredStorageBackend, paths.storageDir, options.s3)
  let engine: DbEngine | undefined
  if (databaseEngine === 'native') {
    const dataDir = paths.dataDir
    if (dataDir === undefined) throw new Error('native PostgreSQL requires a data directory')
    engine = await createNativeEngine({ dataDir, installDir: options.postgresDir, log: options.log, replication })
  }
  const realtimeCore =
    options.realtimeCore ??
    (options.startRuntimeServices === true ? await openLiteRealtimeCore() : undefined)
  const modelBridgeToken =
    options.startRuntimeServices === true &&
    !isNetworkExposed(host) &&
    !options.memory &&
    config.lite.runtimeMode !== 'strict'
      ? randomHex(32)
      : undefined
  let backend: SupaCloudLiteBackend | undefined
  try {
    backend = await createBackend({
      engine,
      realtimeCore,
      runtimeMode: config.lite.runtimeMode,
      graphql: options.graphql ?? config.lite.graphql,
      externalIdentity,
      dataDir: databaseEngine === 'pglite' ? paths.dataDir : undefined,
      jwtSecret: secrets.jwtSecret,
      vaultKey: secrets.vaultKey,
      apiUrl: url,
      siteUrl: options.siteUrl ?? process.env.SUPACLOUD_LITE_SITE_URL ?? config.auth.siteUrl ?? url,
      host,
      jwtExpiry: config.auth.jwtExpiry,
      uriAllowList: config.auth.uriAllowList,
      authEnabled: config.auth.enabled,
      authSettings: config.auth.settings,
      authRateLimits: config.auth.rateLimits,
      sessionTimeboxSeconds: config.auth.sessionTimeboxSeconds,
      sessionInactivitySeconds: config.auth.sessionInactivitySeconds,
      oauthProviders: config.auth.oauthProviders,
      smsSender: options.smsSender,
      dbSchemas: config.api.schemas,
      maxRows: config.api.maxRows,
      storageFileSizeLimit: config.storage.fileSizeLimit,
      storageImageTransformLimits: config.storage.imageTransformLimits,
      buckets: config.storage.buckets,
      migrations: options.applyMigrations === false ? [] : project.migrations,
      seedSql: options.applyMigrations === false || options.includeSeed === false ? undefined : project.seedSql,
      functions,
      functionVerifyJwt: Object.fromEntries(
        Object.entries(config.functions).map(([name, functionOptions]) => [name, functionOptions.verifyJwt !== false])
      ),
      functionEnv,
      webhooks,
      startRuntimeServices: options.startRuntimeServices,
      storageDriver,
      s3Endpoint: options.s3Endpoint ?? resolveS3EndpointOptions(),
      ...(modelBridgeToken ? { modelBridgeToken } : {}),
      devPersonaPermissions: () => discoverProjectSlicePermissions(paths.projectDir),
      log: options.log,
    })
    if (replication && options.applyMigrations !== false) {
      await ensurePowerSyncReplicationCatalog(backend.db.engine, replication)
    }
  } catch (error) {
    let cleanupError: unknown
    if (backend) {
      try {
        await backend.close()
      } catch (caught) {
        cleanupError = caught
      }
    } else if (engine) {
      try {
        await engine.close()
      } catch (caught) {
        cleanupError = caught
      }
    }
    if (!backend) {
      await Promise.resolve(realtimeCore?.close?.()).catch(() => {})
    }
    if (cleanupError !== undefined) {
      throw new AggregateError([error, cleanupError], 'project database startup cleanup failed')
    }
    throw error
  }

  return {
    bindingAttestation: project.bindingAttestation,
    backend,
    config,
    paths,
    host,
    port,
    url,
    migrationCount: project.migrations.length,
    functionNames: [...functions.keys()],
    webhookCount: webhooks.length,
    storageBackend,
    databaseEngine,
    replicationProfile: replication?.profile,
    ...(modelBridgeToken ? { modelBridgeToken } : {}),
  }
}

export async function loadProjectBindings(projectDir: string, config: ProjectConfig): Promise<SeedOptions['bindings']> {
  const bindings = config.lite.migrationBindings
  if (!bindings) return undefined
  const manifest: unknown = JSON.parse(await readFile(resolve(projectDir, bindings.manifest), 'utf8'))
  return {
    manifest,
    target: { environment: bindings.environment, projectRef: bindings.projectRef },
    values: process.env,
  }
}

async function loadProjectIdentity(projectDir: string, module?: string): Promise<ExternalIdentityVerifier | undefined> {
  if (!module) return undefined
  const imported: unknown = await import(pathToFileURL(resolve(projectDir, module)).href)
  if (!isRecord(imported) || typeof imported['default'] !== 'function') {
    throw new Error('Lite identity module must default-export an external identity verifier')
  }
  const verify = imported['default']
  return async (request) => {
    const claims: unknown = await verify(request)
    return validateExternalIdentityClaims(claims)
  }
}

export function resolveNativeReplicationOptions(
  options: ProjectRuntimeOptions,
  databaseEngine = resolveDatabaseEngine(options.engine, options.memory),
): NativeReplicationOptions | undefined {
  const profile = options.replicationProfile ?? process.env.SUPACLOUD_LITE_REPLICATION_PROFILE
  if (!profile) return undefined
  if (profile !== 'powersync') throw new Error(`unsupported SUPACLOUD_LITE_REPLICATION_PROFILE: ${profile}`)
  if (databaseEngine !== 'native') throw new Error('PowerSync replication is only supported by --engine native')

  const tlsCertFile = options.replicationTlsCertFile ?? process.env.SUPACLOUD_LITE_REPLICATION_TLS_CERT_FILE
  const tlsKeyFile = options.replicationTlsKeyFile ?? process.env.SUPACLOUD_LITE_REPLICATION_TLS_KEY_FILE
  if (Boolean(tlsCertFile) !== Boolean(tlsKeyFile)) {
    throw new Error('PowerSync replication TLS requires both certificate and key files')
  }

  return validatePowerSyncReplicationOptions({
    profile,
    host: options.replicationHost ?? process.env.SUPACLOUD_LITE_REPLICATION_HOST ?? '127.0.0.1',
    port: options.replicationPort ?? parsePort(process.env.SUPACLOUD_LITE_REPLICATION_PORT, 54322),
    allowCidrs: options.replicationAllowCidrs
      ?? commaSeparated(process.env.SUPACLOUD_LITE_REPLICATION_ALLOW_CIDRS, ['127.0.0.1/32', '::1/128']),
    publicationTables: options.powersyncPublicationTables
      ?? commaSeparated(process.env.SUPACLOUD_LITE_POWERSYNC_TABLES),
    password: options.powersyncPassword ?? process.env.SUPACLOUD_LITE_POWERSYNC_PASSWORD ?? '',
    tls: tlsCertFile && tlsKeyFile
      ? { certFile: tlsCertFile, keyFile: tlsKeyFile }
      : undefined,
  })
}

export function resolveDatabaseEngine(value?: DatabaseEngine, memory = false): DatabaseEngine {
  const configured = value ?? process.env.SUPACLOUD_LITE_ENGINE ?? 'pglite'
  if (configured !== 'pglite' && configured !== 'native') {
    throw new Error(`unsupported SUPACLOUD_LITE_ENGINE: ${configured}`)
  }
  if (configured === 'native' && memory) throw new Error('--memory is only supported by the pglite engine')
  if (configured === 'native' && !isNativeEngineSupported()) {
    throw new Error(
      `native PostgreSQL requires macOS or glibc Linux on x64/arm64; ` +
        `${process.platform}/${process.arch} must use --engine pglite`
    )
  }
  return configured
}

export function resolveStorageBackend(value?: ConfiguredStorageBackend): ConfiguredStorageBackend {
  const configured = value ?? process.env.SUPACLOUD_LITE_STORAGE_BACKEND ?? 'fs'
  if (configured === 'fs' || configured === 'memory' || configured === 's3') return configured
  throw new Error(`unsupported SUPACLOUD_LITE_STORAGE_BACKEND: ${configured}`)
}

/** Explicit overrides for the inbound S3-compatible endpoint (CLI flags beat environment). */
export interface S3EndpointOptionOverrides {
  accessKeyId?: string
  secretAccessKey?: string
  region?: string
  bucketScope?: string[]
}

export function resolveS3EndpointOptions(
  env: { [name: string]: string | undefined } = process.env,
  overrides: S3EndpointOptionOverrides = {},
): S3EndpointOptions | undefined {
  const accessKeyId = overrides.accessKeyId ?? env.SUPACLOUD_LITE_S3_ENDPOINT_ACCESS_KEY_ID
  const secretAccessKey = overrides.secretAccessKey ?? env.SUPACLOUD_LITE_S3_ENDPOINT_SECRET_ACCESS_KEY
  if (!accessKeyId && !secretAccessKey) return undefined
  if (!accessKeyId || !secretAccessKey) {
    throw new Error('SUPACLOUD_LITE_S3_ENDPOINT_ACCESS_KEY_ID and SUPACLOUD_LITE_S3_ENDPOINT_SECRET_ACCESS_KEY must be set together')
  }
  const bucketScope = overrides.bucketScope ?? (env.SUPACLOUD_LITE_S3_ENDPOINT_BUCKETS
    ? env.SUPACLOUD_LITE_S3_ENDPOINT_BUCKETS.split(',').map((bucket) => bucket.trim()).filter(Boolean)
    : undefined)
  return {
    accessKeyId,
    secretAccessKey,
    region: overrides.region ?? (env.SUPACLOUD_LITE_S3_ENDPOINT_REGION || 'us-east-1'),
    ...(bucketScope && bucketScope.length > 0 ? { bucketScope } : {}),
  }
}

function createStorageDriver(
  backend: ConfiguredStorageBackend,
  storageDir: string,
  s3Options?: S3StorageDriverOptions
): StorageDriver {
  if (backend === 'memory') return new MemoryStorageDriver()
  if (backend === 's3') {
    return new S3StorageDriver({
      ...s3Options,
      prefix: s3Options?.prefix ?? process.env.SUPACLOUD_LITE_S3_PREFIX,
    })
  }
  return new FsStorageDriver(storageDir)
}

export async function reloadProjectFunctions(project: ProjectBackend): Promise<string[]> {
  const config = loadProjectConfig(project.paths.projectDir, process.env, project.config.lite.runtimeMode)
  const functions = await loadFunctions(project.paths.projectDir, config.functions, config.lite.runtimeMode)
  const functionEnv = liteFunctionRuntimeEnv(project.port, await loadFunctionEnv(project.paths.projectDir))
  const verifyJwt = Object.fromEntries(
    Object.entries(config.functions).map(([name, functionOptions]) => [name, functionOptions.verifyJwt !== false])
  )
  project.backend.reloadFunctions(functions, functionEnv, verifyJwt)
  project.config = config
  project.functionNames = [...functions.keys()]
  return project.functionNames
}

export async function startProjectServer(options: ProjectRuntimeOptions = {}): Promise<RunningProjectServer> {
  const resolvedOptions = options.port === 0 ? { ...options, port: await findEphemeralPort(options.host) } : options
  const project = await createProjectBackend({ ...resolvedOptions, startRuntimeServices: true })
  try {
    const authProxy = options.externalAuthProxyIssuer
      ? createExternalAuthProxy({
          issuer: options.externalAuthProxyIssuer,
          allowedRedirectOrigins: options.externalAuthProxyRedirectOrigins,
        })
      : undefined
    const controlToken = !isNetworkExposed(project.host) && !resolvedOptions.memory ? randomHex(32) : undefined
    let controlHandler: ((request: Request) => Promise<Response | null>) | undefined
    const beforeRequest = (authProxy || controlToken)
      ? async (request: Request): Promise<Response | null> => {
          if (controlHandler) {
            const rpcRes = await controlHandler(request)
            if (rpcRes) return rpcRes
          }
          if (authProxy) {
            const proxyRes = await authProxy(request)
            if (proxyRes) return proxyRes
          }
          return null
        }
      : undefined
    const server = await serveBun(project.backend, { host: project.host, port: project.port, beforeRequest })
    if (controlToken) {
      controlHandler = createControlRpcHandler({
        project,
        host: project.host,
        url: server.url,
        token: controlToken,
      })
      await writeControlChannel(project.paths, server.url, controlToken)
    }
    const seedUsers = project.config.lite.devSeedUsers
    if (
      seedUsers?.length &&
      project.config.lite.runtimeMode === 'development' &&
      !isNetworkExposed(project.host) &&
      project.config.auth.enabled !== false &&
      !options.externalIdentity &&
      !options.identityModule &&
      !project.config.lite.identityModule
    ) {
      const seeded = await mintDevAuthTokensOnBackend({
        project,
        url: server.url,
        host: project.host,
        users: seedUsers,
      })
      options.log?.(`[dev] seeded auth users: ${seeded.users.map((u) => u.email).join(', ')}`)
    }
    let closePromise: Promise<void> | null = null
    return {
      ...project,
      server,
      port: server.port,
      url: server.url,
      close: () => {
        closePromise ??= (async () => {
          let firstError: unknown
          if (controlToken) {
            try {
              await removeControlChannel(project.paths, controlToken)
            } catch (error) {
              firstError = error
            }
          }
          try {
            await server.close()
          } catch (error) {
            firstError ??= error
          }
          try {
            await project.backend.close()
          } catch (error) {
            firstError ??= error
          }
          if (firstError !== undefined) throw firstError
        })()
        return closePromise
      },
    }
  } catch (error) {
    await project.backend.close()
    throw error
  }
}

async function loadWebhooks(projectDir: string): Promise<WebhookConfig[]> {
  try {
    const parsed = JSON.parse(await readFile(join(projectDir, 'supabase', 'webhooks.json'), 'utf8')) as unknown
    return Array.isArray(parsed) ? (parsed as WebhookConfig[]) : []
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

function resolvePath(projectDir: string, path: string): string {
  return isAbsolute(path) ? path : resolve(projectDir, path)
}

function randomHex(bytes: number): string {
  const value = crypto.getRandomValues(new Uint8Array(bytes))
  return Array.from(value, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function validateSecrets(value: Partial<ProjectSecrets>): ProjectSecrets {
  if (typeof value.jwtSecret !== 'string' || value.jwtSecret.length < 32) {
    throw new Error('SupaCloud Lite JWT secret must contain at least 32 characters')
  }
  if (typeof value.vaultKey !== 'string' || value.vaultKey.length < 32) {
    throw new Error('SupaCloud Lite vault key must contain at least 32 characters')
  }
  return {
    jwtSecret: value.jwtSecret,
    vaultKey: value.vaultKey,
    createdAt: typeof value.createdAt === 'string' ? value.createdAt : new Date().toISOString(),
  }
}

function parsePort(value: string | undefined, fallback: number): number {
  if (!value) return fallback
  const port = Number.parseInt(value, 10)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`invalid port: ${value}`)
  return port
}

function commaSeparated(value: string | undefined, fallback: string[] = []): string[] {
  return value === undefined
    ? fallback
    : value.split(',').map((entry) => entry.trim()).filter(Boolean)
}

function displayHost(host: string): string {
  if (host === '0.0.0.0' || host === '::') return '127.0.0.1'
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
}

async function findEphemeralPort(host = '127.0.0.1'): Promise<number> {
  const server = Bun.serve({ hostname: host, port: 0, fetch: () => new Response(null, { status: 204 }) })
  const port = server.port
  await server.stop(true)
  if (port === undefined) throw new Error('Bun did not allocate an ephemeral port')
  return port
}
