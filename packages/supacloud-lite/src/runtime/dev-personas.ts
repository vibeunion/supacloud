import type { Database } from './db/database.js'
import { signJwt } from './jwt.js'
import type { RuntimeMode } from './functions/profile.js'
import { isNetworkExposed } from './security.js'

export interface DevPersonaToken {
  label: string
  id: string
  email: string
  role: 'authenticated'
  tenant_id: string
  permissions: string[]
  access_token: string
  refresh_token: string
}

export interface MintDevPersonasResult {
  mode: 'development'
  url: string
  anon_token: string
  users: DevPersonaToken[]
}

const devPersonaLocks = new WeakMap<Database, Promise<void>>()

async function withDevPersonaLock<T>(db: Database, fn: () => Promise<T>): Promise<T> {
  const prev = devPersonaLocks.get(db) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = prev.then(() => current, () => current)
  devPersonaLocks.set(db, tail)
  await prev.catch(() => {})
  try {
    return await fn()
  } finally {
    release()
    if (devPersonaLocks.get(db) === tail) {
      devPersonaLocks.delete(db)
    }
  }
}

function sanitizeDevUserLabel(raw: string): string {
  const cleaned = raw.trim().replace(/[^A-Za-z0-9._-]/g, '')
  if (!cleaned) throw new Error(`Invalid dev user label: ${raw}`)
  return cleaned
}

export function parseDevSeedEntry(raw: string): { label: string; email: string } {
  const trimmed = raw.trim()
  if (trimmed.includes('@')) {
    const email = trimmed.toLowerCase()
    if (!/^[^\s@\x00-\x1f\x7f]+@[^\s@\x00-\x1f\x7f]+\.[^\s@\x00-\x1f\x7f]+$/.test(email)) {
      throw new Error(`Invalid dev seed user email: ${raw}`)
    }
    const label = sanitizeDevUserLabel(email.split('@')[0]!)
    return { label, email }
  }
  const label = sanitizeDevUserLabel(trimmed)
  return { label, email: `${label.toLowerCase()}@dev.supacloud.local` }
}

function resolvePersonaTenantAndPermissions(
  label: string,
  discoveredPermissions: readonly string[],
): { tenantId: string; permissions: string[]; isAdmin: boolean } {
  const lower = label.toLowerCase()
  const isAdmin = lower === 'admin'
  const tenantId = lower.endsWith('b') || lower.includes('tenant-b') ? 'tenant-b' : 'tenant-a'
  const uniquePerms = [...new Set(discoveredPermissions.map((p) => p.trim()).filter(Boolean))]
  if (isAdmin) {
    return {
      tenantId: 'tenant-a',
      permissions: [...uniquePerms, '*'],
      isAdmin: true,
    }
  }
  const memberPerms = uniquePerms.filter(
    (p) => !/(?:^|[:.])(?:approve|admin)$/i.test(p),
  )
  return {
    tenantId,
    permissions: memberPerms.length > 0 ? memberPerms : uniquePerms,
    isAdmin: false,
  }
}

export async function mintDevPersonas(options: {
  fetchImpl: typeof fetch
  db: Database
  jwtSecret: string
  apiUrl: string
  anonKey: string
  serviceRoleKey: string
  jwtExpiry?: number
  runtimeMode?: RuntimeMode
  host?: string
  authEnabled?: boolean
  users?: readonly string[]
  discoveredPermissions?: readonly string[]
}): Promise<MintDevPersonasResult> {
  if (options.runtimeMode === 'strict') {
    throw new Error('auth dev-tokens is disabled in strict runtime mode')
  }
  if (isNetworkExposed(options.host)) {
    throw new Error('auth dev-tokens is disabled on network-exposed hosts')
  }
  if (options.authEnabled === false) {
    throw new Error('cannot mint dev tokens: Auth is disabled in config.toml')
  }

  return withDevPersonaLock(options.db, () => mintDevPersonasUnlocked(options))
}

async function mintDevPersonasUnlocked(options: {
  fetchImpl: typeof fetch
  db: Database
  jwtSecret: string
  apiUrl: string
  anonKey: string
  serviceRoleKey: string
  jwtExpiry?: number
  runtimeMode?: RuntimeMode
  host?: string
  authEnabled?: boolean
  users?: readonly string[]
  discoveredPermissions?: readonly string[]
}): Promise<MintDevPersonasResult> {

  const rawEntries = options.users && options.users.length > 0
    ? [...options.users]
    : ['userA', 'userB', 'admin']
  const parsedEntries: Array<{ label: string; email: string }> = []
  const seenEmails = new Set<string>()
  for (const raw of rawEntries) {
    const entry = parseDevSeedEntry(raw)
    if (seenEmails.has(entry.email)) continue
    seenEmails.add(entry.email)
    parsedEntries.push(entry)
  }

  const discovered = options.discoveredPermissions ?? []
  const nowSec = Math.floor(Date.now() / 1000)
  const expSec = nowSec + (options.jwtExpiry ?? 3600)
  const baseUrl = options.apiUrl.replace(/\/+$/, '')
  const issuer = `${baseUrl}/auth/v1`
  const mintedUsers: DevPersonaToken[] = []

  for (const { label, email } of parsedEntries) {
    const { tenantId, permissions, isAdmin } = resolvePersonaTenantAndPermissions(label, discovered)
    const appMetadata: Record<string, unknown> = {
      provider: 'email',
      providers: ['email'],
      tenant_id: tenantId,
      tenantId,
      permissions,
      ...(isAdmin ? { role: 'admin' } : {}),
    }
    const userMetadata = { dev_persona: label }
    const ephemeralPassword = `dev-${crypto.randomUUID()}-${crypto.randomUUID()}`

    const existing = await options.db.query<{ id: string }>(
      'select id from auth.users where email = $1 limit 1',
      [email],
    )
    let userId = existing.rows[0]?.id
    if (!userId) {
      const res = await options.fetchImpl('http://local/auth/v1/admin/users', {
        method: 'POST',
        headers: {
          apikey: options.serviceRoleKey,
          authorization: `Bearer ${options.serviceRoleKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          email,
          password: ephemeralPassword,
          email_confirm: true,
          app_metadata: appMetadata,
          user_metadata: userMetadata,
        }),
      })
      if (!res.ok) {
        throw new Error(`Failed to provision dev user ${email} (HTTP ${res.status})`)
      }
      const created = (await res.json()) as { id?: unknown }
      if (typeof created.id !== 'string') {
        throw new Error(`Invalid user payload while provisioning dev user ${email}`)
      }
      userId = created.id
    } else {
      const updateRes = await options.fetchImpl(`http://local/auth/v1/admin/users/${userId}`, {
        method: 'PUT',
        headers: {
          apikey: options.serviceRoleKey,
          authorization: `Bearer ${options.serviceRoleKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          password: ephemeralPassword,
          email_confirm: true,
          app_metadata: appMetadata,
          user_metadata: userMetadata,
        }),
      })
      if (!updateRes.ok) {
        throw new Error(`Failed to sync dev user ${email} (HTTP ${updateRes.status})`)
      }
    }

    let refreshToken = ''
    const loginRes = await options.fetchImpl('http://local/auth/v1/token?grant_type=password', {
      method: 'POST',
      headers: {
        apikey: options.anonKey,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        email,
        password: ephemeralPassword,
      }),
    })
    if (loginRes.ok) {
      const sessionBody = (await loginRes.json()) as { refresh_token?: unknown }
      if (typeof sessionBody.refresh_token === 'string') {
        refreshToken = sessionBody.refresh_token
      }
    }
    if (!refreshToken) {
      const sessionId = crypto.randomUUID()
      const generated = crypto.randomUUID().replaceAll('-', '')
      await options.db.query(
        'insert into auth.refresh_tokens (token, user_id, parent, session_id) values ($1, $2, $3, $4)',
        [generated, userId, null, sessionId],
      )
      refreshToken = generated
    }

    const token = await signJwt(
      {
        aud: 'authenticated',
        role: 'authenticated',
        sub: userId,
        email,
        iss: issuer,
        iat: nowSec,
        exp: expSec,
        aal: 'aal1',
        tenant_id: tenantId,
        tenantId,
        app_metadata: appMetadata,
        user_metadata: userMetadata,
      },
      options.jwtSecret,
    )
    mintedUsers.push({
      label,
      id: userId,
      email,
      role: 'authenticated',
      tenant_id: tenantId,
      permissions,
      access_token: token,
      refresh_token: refreshToken,
    })
  }

  return {
    mode: 'development',
    url: options.apiUrl,
    anon_token: options.anonKey,
    users: mintedUsers,
  }
}
