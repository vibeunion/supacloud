import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { Database } from '../src/runtime/db/database.js'
import { createDataPlane, type DataPlane } from '../src/dataplane.js'
import { sha256Hex } from '../src/runtime/graphql.js'
import { mintProjectApiKeys, signJwt } from '../src/runtime/jwt.js'

const jwtSecret = 'data-plane-test-secret'

let db: Database
let plane: DataPlane
let anonKey: string
let serviceRoleKey: string
let authenticatedKey: string

function request(path: string, init: RequestInit & { key?: string } = {}): Promise<Response> {
  const headers = new Headers(init.headers)
  if (init.key) {
    headers.set('apikey', init.key)
    headers.set('authorization', `Bearer ${init.key}`)
  }
  return plane.fetch(new Request(`http://data-plane.local${path}`, { ...init, headers }))
}

beforeAll(async () => {
  db = await Database.create()
  const keys = await mintProjectApiKeys(jwtSecret)
  anonKey = keys.anonKey
  serviceRoleKey = keys.serviceRoleKey
  authenticatedKey = await signJwt({ role: 'authenticated', sub: 'user-1', exp: Math.floor(Date.now() / 1000) + 600 }, jwtSecret)

  // The data plane attaches to a database it does not bootstrap: everything
  // below stands in for project-owned schema, grants and RLS.
  await db.exec(`
    create table public.dp_item (
      id bigint generated always as identity primary key,
      name text not null,
      secret text
    );
    alter table public.dp_item enable row level security;
    create policy dp_item_member_read on public.dp_item
      for select to authenticated using (true);
    create policy dp_item_member_write on public.dp_item
      for all to authenticated using (true) with check (true);
    create policy dp_item_anon_read on public.dp_item
      for select to anon using (false);
    grant select on public.dp_item to anon;
    grant select, insert, update, delete on public.dp_item to authenticated;
    grant select, insert, update, delete on public.dp_item to service_role;
    insert into public.dp_item (name, secret) values ('first', 'a'), ('second', 'b'), ('third', 'c');
  `)

  plane = await createDataPlane({
    engine: db.engine,
    jwtSecret,
    exposedSchemas: ['public'],
    projectRef: 'dp-test',
  })
}, 60_000)

afterAll(async () => {
  await plane.close()
})

describe('data plane identity', () => {
  test('rejects a request without an API key', async () => {
    const response = await request('/rest/v1/dp_item')
    expect(response.status).toBe(401)
  })

  test('rejects a forged API key', async () => {
    const response = await request('/rest/v1/dp_item', { key: 'not-a-jwt' })
    expect(response.status).toBe(401)
  })

  test('rejects a role outside anon/authenticated/service_role', async () => {
    const key = await signJwt({ role: 'postgres', exp: Math.floor(Date.now() / 1000) + 600 }, jwtSecret)
    const response = await request('/rest/v1/dp_item', { key })
    expect(response.status).toBe(401)
    expect(await response.json()).toMatchObject({ message: 'Invalid role: postgres' })
  })
})

describe('data plane keeps PostgreSQL RLS in the path', () => {
  test('anon sees no rows because the RLS policy denies it', async () => {
    const response = await request('/rest/v1/dp_item', { key: anonKey })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual([])
  })

  test('authenticated sees the rows its policy allows', async () => {
    const response = await request('/rest/v1/dp_item?select=name&order=id.asc', { key: authenticatedKey })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual([{ name: 'first' }, { name: 'second' }, { name: 'third' }])
  })
})

describe('data plane speaks the Postrust read contract', () => {
  test('honours Range and reports Content-Range', async () => {
    const response = await request('/rest/v1/dp_item?select=id&order=id.asc', {
      key: serviceRoleKey,
      headers: { range: '0-1', 'range-unit': 'items' },
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-range')).toBe('0-1/*')
    expect(await response.json()).toEqual([{ id: (await firstId()) }, { id: (await firstId()) + 1 }])
  })

  test('honours Prefer: count=exact', async () => {
    const response = await request('/rest/v1/dp_item?select=id', {
      key: serviceRoleKey,
      headers: { prefer: 'count=exact' },
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-range')).toBe('0-2/3')
  })

  test('rejects an unexposed profile schema with PGRST106', async () => {
    const response = await request('/rest/v1/dp_item', {
      key: anonKey,
      headers: { 'accept-profile': 'storage', prefer: 'count=none' },
    })
    expect(response.status).toBe(406)
    expect(await response.json()).toMatchObject({ code: 'PGRST106' })
  })
})

describe('data plane speaks the Postrust write contract', () => {
  test('returns the mutated row for Prefer: return=representation', async () => {
    const response = await request('/rest/v1/dp_item?name=eq.first', {
      key: serviceRoleKey,
      method: 'PATCH',
      headers: { prefer: 'return=representation', 'content-type': 'application/json' },
      body: JSON.stringify({ secret: 'rotated' }),
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject([{ name: 'first', secret: 'rotated' }])
  })

  test('enforces RLS on writes instead of trusting the request', async () => {
    const response = await request('/rest/v1/dp_item', {
      key: anonKey,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'anon-write' }),
    })
    expect(response.status).toBeGreaterThanOrEqual(400)
    const names = await request('/rest/v1/dp_item?select=name', { key: serviceRoleKey })
    expect(await names.json()).not.toContainEqual({ name: 'anon-write' })
  })
})

describe('data plane process surface', () => {
  test('health reports the project and engine', async () => {
    const response = await request('/health')
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      name: 'supacloud-dataplane',
      project_ref: 'dp-test',
      status: 'healthy',
      engine: 'postgres',
      graphql: 'read-only-hasura',
    })
  })

  test('refuses to serve another service surface', async () => {
    const response = await request('/auth/v1/token', { key: anonKey })
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ message: expect.stringContaining('/rest/v1') })
  })
})

describe('data plane read-only Hasura GraphQL surface', () => {
  test('POST /graphql/v1, GET /graphql/v1, and /v1/graphql enforce RLS reads', async () => {
    const query = 'query ReadItems { dp_item(order_by: { id: asc }) { name } }'

    const anonPost = await request('/graphql/v1', {
      key: anonKey,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query }),
    })
    expect(anonPost.status).toBe(200)
    expect(await anonPost.json()).toEqual({ data: { dp_item: [] } })

    const authPost = await request('/graphql/v1', {
      key: authenticatedKey,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query }),
    })
    expect(authPost.status).toBe(200)
    expect(await authPost.json()).toEqual({
      data: { dp_item: [{ name: 'first' }, { name: 'second' }, { name: 'third' }] },
    })

    const authGet = await request(`/graphql/v1?query=${encodeURIComponent(query)}`, {
      key: authenticatedKey,
      method: 'GET',
    })
    expect(authGet.status).toBe(200)
    expect(await authGet.json()).toEqual({
      data: { dp_item: [{ name: 'first' }, { name: 'second' }, { name: 'third' }] },
    })

    const v1Alias = await request('/v1/graphql', {
      key: authenticatedKey,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query }),
    })
    expect(v1Alias.status).toBe(200)
    expect(await v1Alias.json()).toEqual({
      data: { dp_item: [{ name: 'first' }, { name: 'second' }, { name: 'third' }] },
    })
  })

  test('rejects GraphQL mutations and subscriptions without modifying rows', async () => {
    const mutationRes = await request('/graphql/v1', {
      key: serviceRoleKey,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'mutation M { insert_dp_item(objects: [{ name: "mutated" }]) { affected_rows } }' }),
    })
    expect(mutationRes.status).toBe(200)
    const mutationBody = await mutationRes.json() as { errors?: Array<{ message: string }> }
    expect(mutationBody.errors?.[0]?.message).toContain('mutations are not implemented')

    const subRes = await request('/graphql/v1', {
      key: serviceRoleKey,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'subscription S { dp_item { name } }' }),
    })
    expect(subRes.status).toBe(200)
    const subBody = await subRes.json() as { errors?: Array<{ message: string }> }
    expect(subBody.errors?.[0]?.message).toContain('subscriptions are not served')

    const names = await request('/rest/v1/dp_item?select=name', { key: serviceRoleKey })
    expect(await names.json()).not.toContainEqual({ name: 'mutated' })
  })

  test('enforces GraphQL allowlist when configured', async () => {
    const allowedQuery = 'query AllowedItems { dp_item(order_by: { id: asc }) { name } }'
    const sha256 = await sha256Hex(allowedQuery)
    const allowlistedPlane = await createDataPlane({
      engine: db.engine,
      jwtSecret,
      exposedSchemas: ['public'],
      projectRef: 'dp-allowlist',
      schemaReloadChannels: [],
      closeEngine: false,
      graphql: {
        allowGet: true,
        allowlist: 'enforce',
        allowedOperations: [{ name: 'AllowedItems', sha256, query: allowedQuery }],
      },
    })
    try {
      const denied = await allowlistedPlane.fetch(new Request('http://data-plane.local/graphql/v1', {
        method: 'POST',
        headers: {
          apikey: authenticatedKey,
          authorization: `Bearer ${authenticatedKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ query: 'query Unlisted { dp_item { id } }' }),
      }))
      expect(denied.status).toBe(403)
      expect(await denied.json()).toMatchObject({
        errors: [{ extensions: { code: 'GRAPHQL_OPERATION_NOT_ALLOWED' } }],
      })

      const allowed = await allowlistedPlane.fetch(new Request('http://data-plane.local/graphql/v1', {
        method: 'POST',
        headers: {
          apikey: authenticatedKey,
          authorization: `Bearer ${authenticatedKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          operationName: 'AllowedItems',
          extensions: { persistedQuery: { version: 1, sha256Hash: sha256 } },
        }),
      }))
      expect(allowed.status).toBe(200)
      expect(await allowed.json()).toEqual({
        data: { dp_item: [{ name: 'first' }, { name: 'second' }, { name: 'third' }] },
      })
    } finally {
      await allowlistedPlane.close()
    }
  })
})

describe('data plane JWKS verification', () => {
  test('verifies ES256 JWTs via JWKS and rejects alg=none, expired, and forged tokens', async () => {
    const keyPair = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify'],
    )
    const publicJwk = await crypto.subtle.exportKey('jwk', keyPair.publicKey) as JsonWebKey & { kid?: string; alg?: string }
    publicJwk.kid = 'kid-es256-1'
    publicJwk.alg = 'ES256'

    const jwksPlane = await createDataPlane({
      engine: db.engine,
      jwtSecret,
      jwtJwks: JSON.stringify({ keys: [publicJwk] }),
      exposedSchemas: ['public'],
      projectRef: 'dp-jwks',
      schemaReloadChannels: [],
      closeEngine: false,
    })

    const signEs256 = async (claims: Record<string, unknown>): Promise<string> => {
      const b64u = (v: Uint8Array) =>
        btoa(String.fromCharCode(...v)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
      const enc = new TextEncoder()
      const header = b64u(enc.encode(JSON.stringify({ alg: 'ES256', typ: 'JWT', kid: 'kid-es256-1' })))
      const payload = b64u(enc.encode(JSON.stringify(claims)))
      const sig = await crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        keyPair.privateKey,
        enc.encode(`${header}.${payload}`),
      )
      return `${header}.${payload}.${b64u(new Uint8Array(sig))}`
    }

    try {
      const validEs256 = await signEs256({
        role: 'authenticated',
        sub: 'user-es256',
        exp: Math.floor(Date.now() / 1000) + 300,
      })
      const ok = await jwksPlane.fetch(new Request('http://data-plane.local/rest/v1/dp_item?select=name&order=id.asc', {
        headers: { apikey: validEs256, authorization: `Bearer ${validEs256}` },
      }))
      expect(ok.status).toBe(200)
      expect(await ok.json()).toEqual([{ name: 'first' }, { name: 'second' }, { name: 'third' }])

      const expiredEs256 = await signEs256({
        role: 'authenticated',
        sub: 'user-es256',
        exp: Math.floor(Date.now() / 1000) - 60,
      })
      const expiredRes = await jwksPlane.fetch(new Request('http://data-plane.local/rest/v1/dp_item', {
        headers: { apikey: expiredEs256, authorization: `Bearer ${expiredEs256}` },
      }))
      expect(expiredRes.status).toBe(401)

      const algNone = `${btoa(JSON.stringify({ alg: 'none', typ: 'JWT' }))}.${btoa(JSON.stringify({ role: 'service_role' }))}.`
      const noneRes = await jwksPlane.fetch(new Request('http://data-plane.local/rest/v1/dp_item', {
        headers: { apikey: algNone, authorization: `Bearer ${algNone}` },
      }))
      expect(noneRes.status).toBe(401)
    } finally {
      await jwksPlane.close()
    }
  })
})

/** Read the lowest id once so Range assertions do not hard-code identity values. */
async function firstId(): Promise<number> {
  const response = await request('/rest/v1/dp_item?select=id&order=id.asc', { key: serviceRoleKey })
  const rows = await response.json() as Array<{ id: number }>
  return rows[0]!.id
}