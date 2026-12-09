import { timingSafeEqual } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { chmod, mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { buildLiteAgentHandoff, evaluateRlsCompletion, type RlsCompletion } from './agent-contract.js'
import type { ProjectBackend, ProjectPaths } from './project-runtime.js'
import { loadProjectBindings, reloadProjectFunctions } from './project-runtime.js'
import { loadAuthSettings } from './runtime/auth/settings.js'
import { inspectDb, type TableInfo } from './runtime/db/inspect.js'
import { mintDevPersonas, type DevPersonaToken } from './runtime/dev-personas.js'
import { generateTypes } from './runtime/index.js'
import { checkDatabaseModules, formatDatabaseModuleCheck, loadDatabaseModules } from './runtime/node/db-check.js'
import { loadProjectConfig } from './runtime/node/load-config.js'
import { loadSupabaseProject } from './runtime/node/project.js'
import { isNetworkExposed } from './runtime/security.js'
import { isRecord } from './runtime/validation.js'

const CONTROL_RPC_PATH = '/_supacloud/control/rpc'
const CONTROL_FILE_NAME = 'control.json'

export interface ControlChannelInfo {
  pid: number
  dataDir?: string
  stateDir: string
  url: string
  token: string
  startedAt: string
}

export type ControlRpcAction =
  | 'migrate'
  | 'status'
  | 'inspect'
  | 'gen_types'
  | 'db_check'
  | 'complete'
  | 'auth_create_user'
  | 'auth_dev_tokens'
  | 'db_reset'
  | 'reload_functions'

export type DevAuthTokenUser = DevPersonaToken

export interface DevAuthTokensResult {
  mode: 'development'
  url: string
  anon_token: string
  users: DevAuthTokenUser[]
}

export interface ControlRpcContext {
  project: ProjectBackend
  host: string
  url: string
  token: string
}

function controlFilePath(paths: Pick<ProjectPaths, 'stateDir'>): string {
  return join(paths.stateDir, CONTROL_FILE_NAME)
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'http:') return false
    return ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(parsed.hostname)
  } catch {
    return false
  }
}

export async function writeControlChannel(
  paths: Pick<ProjectPaths, 'stateDir' | 'dataDir'>,
  url: string,
  token: string,
): Promise<void> {
  await mkdir(paths.stateDir, { recursive: true, mode: 0o700 })
  await chmod(paths.stateDir, 0o700)
  const payload: ControlChannelInfo = {
    pid: process.pid,
    ...(paths.dataDir ? { dataDir: resolve(paths.dataDir) } : {}),
    stateDir: resolve(paths.stateDir),
    url,
    token,
    startedAt: new Date().toISOString(),
  }
  const filePath = controlFilePath(paths)
  await writeFile(filePath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 })
  await chmod(filePath, 0o600)
}

export async function removeControlChannel(
  paths: Pick<ProjectPaths, 'stateDir'>,
  token: string,
): Promise<void> {
  const filePath = controlFilePath(paths)
  try {
    const current = JSON.parse(await readFile(filePath, 'utf8')) as Partial<ControlChannelInfo>
    if (current.token !== token) return
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
  }
  await unlink(filePath).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  })
}

export async function readActiveControlChannel(
  paths: Pick<ProjectPaths, 'stateDir' | 'dataDir'>,
): Promise<ControlChannelInfo | null> {
  const filePath = controlFilePath(paths)
  let raw: string
  try {
    raw = await readFile(filePath, 'utf8')
  } catch {
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isRecord(parsed)) return null
  const pid = parsed['pid']
  const url = parsed['url']
  const token = parsed['token']
  const stateDir = parsed['stateDir']
  const dataDir = parsed['dataDir']
  const startedAt = parsed['startedAt']
  if (
    typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0 ||
    typeof url !== 'string' || !isLoopbackUrl(url) ||
    typeof token !== 'string' || token.length < 16 ||
    typeof stateDir !== 'string' ||
    typeof startedAt !== 'string'
  ) {
    return null
  }
  if (paths.dataDir) {
    if (typeof dataDir !== 'string' || resolve(dataDir) !== resolve(paths.dataDir)) {
      return null
    }
  }
  if (!isProcessAlive(pid)) {
    return null
  }
  return {
    pid,
    stateDir,
    url,
    token,
    startedAt,
    ...(typeof dataDir === 'string' ? { dataDir } : {}),
  }
}

export async function tryControlRpc<T>(
  paths: Pick<ProjectPaths, 'stateDir' | 'dataDir'>,
  action: ControlRpcAction,
  payload: Record<string, unknown> = {},
): Promise<{ routed: true; data: T } | { routed: false }> {
  const channel = await readActiveControlChannel(paths)
  if (!channel) return { routed: false }

  let response: Response
  try {
    response = await fetch(`${channel.url.replace(/\/+$/, '')}${CONTROL_RPC_PATH}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${channel.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ action, payload }),
    })
  } catch {
    return { routed: false }
  }

  const body = (await response.json().catch(() => null)) as { ok?: unknown; data?: unknown; error?: unknown } | null
  if (!response.ok) {
    const msg = typeof body?.error === 'string' ? body.error : `Control RPC failed (HTTP ${response.status})`
    throw new Error(msg)
  }
  if (!body || body.ok !== true) {
    throw new Error('Invalid Control RPC response')
  }
  return { routed: true, data: body.data as T }
}

function bearerMatches(header: string | null, expectedToken: string): boolean {
  if (!header || !header.toLowerCase().startsWith('bearer ')) return false
  const candidate = header.slice(7).trim()
  const a = Buffer.from(candidate, 'utf8')
  const b = Buffer.from(expectedToken, 'utf8')
  if (a.length !== b.length || a.length === 0) return false
  return timingSafeEqual(a, b)
}

const SLICE_PERMISSION_LITERAL = /\bpermission\s*=\s*["']([a-z][a-z0-9._-]*:[a-z][a-z0-9._-]*)["']/g
const PERMISSIONS_CATALOG_ENTRY = /["']([a-z][a-z0-9._-]*:[a-z][a-z0-9._-]*)["']/g

export function discoverProjectSlicePermissions(projectRoot?: string): string[] {
  if (!projectRoot) return []
  const permissions = new Set<string>()
  const permissionsFile = join(projectRoot, 'generated', 'permissions.ts')
  if (existsSync(permissionsFile)) {
    try {
      const content = readFileSync(permissionsFile, 'utf8')
      for (const match of content.matchAll(PERMISSIONS_CATALOG_ENTRY)) {
        if (match[1]) permissions.add(match[1])
      }
    } catch {
      // ignore unreadable generated file
    }
  }
  const featuresDir = join(projectRoot, 'src', 'features')
  if (existsSync(featuresDir)) {
    try {
      for (const featureEntry of readdirSync(featuresDir, { withFileTypes: true })) {
        if (!featureEntry.isDirectory()) continue
        const featurePath = join(featuresDir, featureEntry.name)
        for (const fileEntry of readdirSync(featurePath, { withFileTypes: true })) {
          if (!fileEntry.isFile() || !fileEntry.name.endsWith('.commands.ts')) continue
          try {
            const content = readFileSync(join(featurePath, fileEntry.name), 'utf8')
            for (const match of content.matchAll(SLICE_PERMISSION_LITERAL)) {
              if (match[1]) permissions.add(match[1])
            }
          } catch {
            // ignore unreadable slice command file
          }
        }
      }
    } catch {
      // ignore unreadable features directory
    }
  }
  return [...permissions].sort((a, b) => a.localeCompare(b))
}

export async function mintDevAuthTokensOnBackend(options: {
  project: ProjectBackend
  url: string
  host: string
  users?: string[]
}): Promise<DevAuthTokensResult> {
  const { project, url, host } = options
  const configuredSeedUsers = project.config.lite.devSeedUsers
  const requestedUsers = options.users && options.users.length > 0
    ? options.users
    : (configuredSeedUsers && configuredSeedUsers.length > 0 ? configuredSeedUsers : ['userA', 'userB', 'admin'])
  return mintDevPersonas({
    fetchImpl: project.backend.fetch,
    db: project.backend.db,
    jwtSecret: project.backend.jwtSecret,
    apiUrl: url,
    anonKey: project.backend.anonKey,
    serviceRoleKey: project.backend.serviceRoleKey,
    jwtExpiry: project.config.auth.jwtExpiry,
    runtimeMode: project.config.lite.runtimeMode,
    host,
    authEnabled: project.config.auth.enabled,
    users: requestedUsers,
    discoveredPermissions: discoverProjectSlicePermissions(project.paths.projectDir),
  })
}

export async function runLiveDbReset(project: ProjectBackend): Promise<number> {
  if (project.storageBackend === 's3') {
    throw new Error('db reset refuses the s3 storage backend because remote objects cannot be deleted atomically')
  }
  await project.backend.db.engine.exec(`
    drop schema if exists public cascade;
    create schema public;
    grant all on schema public to public;
    grant usage on schema public to anon, authenticated, service_role;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
    delete from supabase_migrations.schema_migrations;
    delete from supabase_migrations.seed_files;
    delete from storage.objects;
    delete from storage.buckets;
    delete from auth.identities;
    delete from auth.refresh_tokens;
    delete from auth.one_time_tokens;
    delete from auth.mfa_challenges;
    delete from auth.mfa_factors;
    delete from auth.users;
  `)
  if (project.storageBackend === 'fs') {
    const storageDir = project.paths.storageDir
    if (existsSync(storageDir)) {
      for (const entry of readdirSync(storageDir)) {
        await rm(join(storageDir, entry), { recursive: true, force: true })
      }
    }
  }
  const config = loadProjectConfig(project.paths.projectDir, process.env, project.config.lite.runtimeMode)
  const bindings = await loadProjectBindings(project.paths.projectDir, config)
  const loaded = await loadSupabaseProject(project.paths.projectDir, {
    enabled: config.seed.enabled,
    paths: config.seed.paths,
    bindings,
  })
  await project.backend.migrate(loaded.migrations, loaded.seedSql)
  project.backend.db.invalidateSchemaCache()
  const applied = await project.backend.db.listAppliedMigrations()
  return applied.length
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

export function createControlRpcHandler(ctx: ControlRpcContext): (req: Request) => Promise<Response | null> {
  return async (req: Request): Promise<Response | null> => {
    const url = new URL(req.url)
    if (url.pathname !== CONTROL_RPC_PATH || req.method !== 'POST') {
      return null
    }
    if (isNetworkExposed(ctx.host)) {
      return jsonResponse(403, { error: 'Control RPC is disabled on network-exposed hosts' })
    }
    if (!bearerMatches(req.headers.get('authorization'), ctx.token)) {
      return jsonResponse(401, { error: 'Unauthorized Control RPC token' })
    }

    const body = (await req.json().catch(() => null)) as { action?: unknown; payload?: unknown } | null
    const action = typeof body?.action === 'string' ? (body.action as ControlRpcAction) : undefined
    const payload = isRecord(body?.payload) ? body.payload : {}
    if (!action) {
      return jsonResponse(400, { error: 'Missing Control RPC action' })
    }

    const { project } = ctx
    const { backend, paths } = project
    try {
      switch (action) {
        case 'migrate': {
          const config = loadProjectConfig(paths.projectDir, process.env, project.config.lite.runtimeMode)
          const bindings = await loadProjectBindings(paths.projectDir, config)
          const loaded = await loadSupabaseProject(paths.projectDir, {
            enabled: config.seed.enabled,
            paths: config.seed.paths,
            bindings,
          })
          await backend.migrate(loaded.migrations, loaded.seedSql)
          backend.db.invalidateSchemaCache()
          const applied = await backend.db.listAppliedMigrations()
          return jsonResponse(200, {
            ok: true,
            data: {
              applied,
              binding_attestation: loaded.bindingAttestation ?? null,
            },
          })
        }
        case 'status': {
          const applied = await backend.db.listAppliedMigrations()
          return jsonResponse(200, {
            ok: true,
            data: {
              applied,
              binding_attestation: project.bindingAttestation ?? null,
            },
          })
        }
        case 'inspect': {
          const tables: TableInfo[] = await inspectDb(backend.db, 'public')
          return jsonResponse(200, { ok: true, data: { tables } })
        }
        case 'gen_types': {
          const source = await generateTypes(backend.db, 'public')
          return jsonResponse(200, { ok: true, data: { source } })
        }
        case 'db_check': {
          const moduleFile = typeof payload['moduleFile'] === 'string'
            ? resolve(paths.projectDir, payload['moduleFile'])
            : join(paths.projectDir, 'supabase', 'db', 'modules.ts')
          const result = await checkDatabaseModules({
            moduleFile,
            executor: {
              query: async <T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> =>
                (await backend.db.query<T>(sql, params)).rows,
            },
          })
          return jsonResponse(200, {
            ok: true,
            data: { ok: result.ok, formatted: formatDatabaseModuleCheck(result) },
          })
        }
        case 'complete': {
          const moduleFile = typeof payload['moduleFile'] === 'string'
            ? resolve(paths.projectDir, payload['moduleFile'])
            : join(paths.projectDir, 'supabase', 'db', 'modules.ts')
          let ownedTableCount = 0
          let completion: RlsCompletion
          try {
            const modules = await loadDatabaseModules(moduleFile)
            ownedTableCount = modules.reduce((count, module) => count + module.tables.length, 0)
            const result = await checkDatabaseModules({
              moduleFile,
              executor: {
                query: async <T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> =>
                  (await backend.db.query<T>(sql, params)).rows,
              },
            })
            const rlsDisabled = result.reports.flatMap((report) =>
              report.reconcile.issues.filter((issue) => issue.code === 'rls-disabled').map((issue) => issue.object),
            )
            completion = evaluateRlsCompletion({
              executed: true,
              ok: result.ok,
              ownedTableCount,
              rlsDisabled,
            })
          } catch (error) {
            completion = {
              ...evaluateRlsCompletion({ executed: false, ok: false, ownedTableCount, rlsDisabled: [] }),
              reason: error instanceof Error ? error.message : 'RLS reconcile did not run',
            }
          }
          const handoff = buildLiteAgentHandoff({
            url: ctx.url,
            anonKey: backend.anonKey,
            projectDir: paths.projectDir,
            moduleFile,
          })
          return jsonResponse(200, { ok: true, data: { completion, next: handoff.next } })
        }
        case 'auth_create_user': {
          const email = typeof payload['email'] === 'string' ? payload['email'].trim().toLowerCase() : ''
          const password = typeof payload['password'] === 'string' ? payload['password'] : ''
          const emailConfirm = payload['emailConfirm'] === true
          const settings = await loadAuthSettings(backend.db, project.config.auth.settings)
          if (password.length < settings.minPasswordLength) {
            return jsonResponse(400, { error: `password must be at least ${settings.minPasswordLength} characters` })
          }
          const existing = await backend.db.query<{ id: string }>(
            'select id from auth.users where email = $1',
            [email],
          )
          if (existing.rows.length > 0) {
            return jsonResponse(409, { error: 'an Auth user with this email already exists; no changes made' })
          }
          const res = await backend.fetch('http://local/auth/v1/admin/users', {
            method: 'POST',
            headers: {
              apikey: backend.serviceRoleKey,
              authorization: `Bearer ${backend.serviceRoleKey}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({ email, password, email_confirm: emailConfirm }),
          })
          if (!res.ok) {
            return jsonResponse(res.status, { error: `local Auth user creation failed (HTTP ${res.status})` })
          }
          const user = (await res.json()) as { id?: unknown; email?: unknown; email_confirmed_at?: unknown }
          if (typeof user.id !== 'string' || typeof user.email !== 'string') {
            return jsonResponse(500, { error: 'local Auth returned an invalid user response' })
          }
          return jsonResponse(200, {
            ok: true,
            data: {
              id: user.id,
              email: user.email,
              email_confirmed: typeof user.email_confirmed_at === 'string',
            },
          })
        }
        case 'auth_dev_tokens': {
          const users = Array.isArray(payload['users'])
            ? payload['users'].filter((u): u is string => typeof u === 'string')
            : undefined
          const result = await mintDevAuthTokensOnBackend({
            project,
            url: ctx.url,
            host: ctx.host,
            users,
          })
          return jsonResponse(200, { ok: true, data: result })
        }
        case 'db_reset': {
          const appliedCount = await runLiveDbReset(project)
          return jsonResponse(200, { ok: true, data: { appliedCount } })
        }
        case 'reload_functions': {
          const functionNames = await reloadProjectFunctions(project)
          return jsonResponse(200, { ok: true, data: { functions: functionNames } })
        }
        default:
          return jsonResponse(400, { error: `Unsupported Control RPC action: ${String(action)}` })
      }
    } catch (error) {
      return jsonResponse(500, { error: error instanceof Error ? error.message : String(error) })
    }
  }
}
