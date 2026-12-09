import { createHash } from 'node:crypto'
import { afterEach, expect, test } from 'bun:test'
import { createBackend } from '../src/runtime/index.js'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    if (fn) await fn()
  }
})

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

test('model bridge executes transactional CRUD + supacloud_commands ledger + RLS and rolls back atomically on real PGlite', async () => {
  const token = 'bridge-secret-token-for-test-123456'
  const backend = await createBackend({
    host: '127.0.0.1',
    modelBridgeToken: token,
    log: () => {},
  })
  cleanups.push(() => backend.close())

  // Real table with strict tenant RLS matching ZModel-emitted policies.
  await backend.db.exec(`
    CREATE TABLE public.orders (
      tenant_id text NOT NULL,
      id text NOT NULL,
      owner_id text NOT NULL,
      title text NOT NULL,
      state text NOT NULL DEFAULT 'draft',
      version integer NOT NULL DEFAULT 1,
      PRIMARY KEY (tenant_id, id)
    );
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.orders TO authenticated;
    ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.orders FORCE ROW LEVEL SECURITY;
    CREATE POLICY orders_tenant_read ON public.orders
      FOR SELECT TO authenticated
      USING ((NULLIF(current_setting('request.jwt.claims', true), '')::jsonb -> 'app_metadata' ->> 'tenant_id') = tenant_id);
    CREATE POLICY orders_tenant_insert ON public.orders
      FOR INSERT TO authenticated
      WITH CHECK ((NULLIF(current_setting('request.jwt.claims', true), '')::jsonb -> 'app_metadata' ->> 'tenant_id') = tenant_id);
    CREATE POLICY orders_tenant_update ON public.orders
      FOR UPDATE TO authenticated
      USING ((NULLIF(current_setting('request.jwt.claims', true), '')::jsonb -> 'app_metadata' ->> 'tenant_id') = tenant_id)
      WITH CHECK ((NULLIF(current_setting('request.jwt.claims', true), '')::jsonb -> 'app_metadata' ->> 'tenant_id') = tenant_id);
  `)

  const callBridge = async (body: unknown, authHeader = `Bearer ${token}`) => {
    const res = await backend.fetch('http://127.0.0.1/_supacloud/control/model-tx', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(authHeader ? { authorization: authHeader } : {}),
      },
      body: JSON.stringify(body),
    })
    return { status: res.status, data: (await res.json()) as Record<string, unknown> }
  }

  // Reject missing/invalid token fail-closed.
  expect((await callBridge({ action: 'read' }, 'Bearer wrong')).status).toBe(401)
  expect((await callBridge({ action: 'read' }, '')).status).toBe(401)

  const alice = { actorId: 'user-alice', tenantId: 'tenant-a', permissions: ['orders:approve'] }
  const bob = { actorId: 'user-bob', tenantId: 'tenant-b', permissions: ['orders:approve'] }

  // 1. Committed write transaction with receipt + audit ledger.
  const begin1 = await callBridge({ action: 'begin', identity: alice })
  expect(begin1.status).toBe(200)
  const txId1 = String(begin1.data['txId'])

  const insertRes = await callBridge({
    action: 'op',
    txId: txId1,
    kind: 'model',
    model: 'order',
    op: 'createMany',
    args: {
      data: [{ tenantId: 'tenant-a', id: 'ord-1', ownerId: 'user-alice', title: 'Alpha', state: 'draft', version: 1 }],
      skipDuplicates: true,
    },
  })
  expect(insertRes).toEqual({ status: 200, data: { result: { count: 1 } } })

  const fp1 = sha256('create-ord-1')
  expect((await callBridge({
    action: 'op',
    txId: txId1,
    kind: 'ledger',
    op: 'insertReceipt',
    command: 'orders.create',
    operationId: 'op-1',
    inputFingerprint: fp1,
    inputPayload: '{"id":"ord-1"}',
    result: { outcome: 'applied' },
  })).status).toBe(200)

  expect((await callBridge({
    action: 'op',
    txId: txId1,
    kind: 'ledger',
    op: 'insertAudit',
    command: 'orders.create',
    operationId: 'op-1',
    event: 'orders.create.completed',
    details: { id: 'ord-1' },
  })).status).toBe(200)

  expect((await callBridge({ action: 'commit', txId: txId1 })).status).toBe(200)

  // 2. Read as tenant-a vs tenant-b proves RLS isolation, OR/contains search, sort, and pagination.
  const aliceRead = await callBridge({ action: 'read', identity: alice, model: 'order', op: 'findMany', args: {} })
  expect(aliceRead.status).toBe(200)
  expect(aliceRead.data['rows']).toHaveLength(1)

  const searchHit = await callBridge({
    action: 'read',
    identity: alice,
    model: 'order',
    op: 'findMany',
    args: {
      where: {
        tenantId: 'tenant-a',
        OR: [{ title: { contains: 'alp', mode: 'insensitive' } }, { ownerId: { contains: 'nobody', mode: 'insensitive' } }],
      },
      orderBy: { title: 'desc' },
      take: 10,
      skip: 0,
    },
  })
  expect(searchHit.status).toBe(200)
  expect(searchHit.data['rows']).toHaveLength(1)

  const searchTenantIsolation = await callBridge({
    action: 'read',
    identity: bob,
    model: 'order',
    op: 'findMany',
    args: {
      where: {
        tenantId: 'tenant-b',
        OR: [{ title: { contains: 'alp', mode: 'insensitive' } }],
      },
    },
  })
  expect(searchTenantIsolation.status).toBe(200)
  expect(searchTenantIsolation.data['rows']).toEqual([])

  const bobRead = await callBridge({ action: 'read', identity: bob, model: 'order', op: 'findMany', args: {} })
  expect(bobRead.status).toBe(200)
  expect(bobRead.data['rows']).toEqual([])

  // 3. Update with increment + compound unique findUniqueOrThrow inside another tx.
  const begin2 = await callBridge({ action: 'begin', identity: alice })
  const txId2 = String(begin2.data['txId'])
  const updateRes = await callBridge({
    action: 'op',
    txId: txId2,
    kind: 'model',
    model: 'order',
    op: 'updateMany',
    args: {
      where: { tenantId: 'tenant-a', id: 'ord-1', version: 1 },
      data: { state: 'approved', version: { increment: 1 } },
    },
  })
  expect(updateRes).toEqual({ status: 200, data: { result: { count: 1 } } })

  const uniqueRes = await callBridge({
    action: 'op',
    txId: txId2,
    kind: 'model',
    model: 'order',
    op: 'findUniqueOrThrow',
    args: { where: { tenantId_id: { tenantId: 'tenant-a', id: 'ord-1' } } },
  })
  expect(uniqueRes).toEqual({
    status: 200,
    data: {
      result: {
        tenantId: 'tenant-a',
        id: 'ord-1',
        ownerId: 'user-alice',
        title: 'Alpha',
        state: 'approved',
        version: 2,
      },
    },
  })

  // Roll back txId2 cleanly and verify state stayed draft / version 1.
  expect((await callBridge({ action: 'rollback', txId: txId2 })).status).toBe(200)
  const afterRollback = await callBridge({ action: 'read', identity: alice, model: 'order', op: 'findFirst', args: { where: { id: 'ord-1' } } })
  expect(afterRollback.data['row']).toMatchObject({ id: 'ord-1', state: 'draft', version: 1 })

  // 4. Cross-tenant INSERT fails RLS WITH CHECK inside tx without hanging PGlite.
  const begin3 = await callBridge({ action: 'begin', identity: bob })
  const txId3 = String(begin3.data['txId'])
  const crossTenantInsert = await callBridge({
    action: 'op',
    txId: txId3,
    kind: 'model',
    model: 'order',
    op: 'createMany',
    args: {
      data: [{ tenantId: 'tenant-a', id: 'forged', ownerId: 'user-bob', title: 'Bypass', state: 'draft', version: 1 }],
    },
  })
  expect(crossTenantInsert.status).toBe(400)
  expect((await callBridge({ action: 'rollback', txId: txId3 })).status).toBe(200)
}, 20_000)

test('preview telemetry buffer and test-as-user target=app work on loopback', async () => {
  const backend = await createBackend({ host: '127.0.0.1', log: () => {} })
  cleanups.push(() => backend.close())

  let seenAuth = ''
  const appServer = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      seenAuth = req.headers.get('authorization') ?? ''
      const url = new URL(req.url)
      return Response.json(
        { path: url.pathname, ok: true },
        { headers: { 'x-supacloud-trace-id': 'trace-app-1' } },
      )
    },
  })
  cleanups.push(async () => {
    appServer.stop(true)
  })

  const telemetryRes = await backend.fetch('http://127.0.0.1/_supacloud/debug/preview-telemetry', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      event: {
        kind: 'runtime_exception',
        message: 'TypeError: items is undefined',
        url: 'http://127.0.0.1:5173/App.tsx',
      },
    }),
  })
  expect(telemetryRes.status).toBe(200)

  const errRes = await backend.fetch('http://127.0.0.1/_supacloud/debug/errors')
  expect(errRes.status).toBe(200)
  const errPayload = (await errRes.json()) as { previewErrors: Array<{ message: string }> }
  expect(errPayload.previewErrors).toHaveLength(1)
  expect(errPayload.previewErrors[0]?.message).toContain('items is undefined')

  const testUserRes = await backend.fetch('http://127.0.0.1/_supacloud/debug/test-as-user', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      target: 'app',
      appUrl: appServer.url.origin,
      path: '/items',
      method: 'POST',
      role: 'authenticated',
      userId: 'user-42',
      body: { title: 'Hello' },
    }),
  })
  expect(testUserRes.status).toBe(200)
  const payload = (await testUserRes.json()) as {
    status: number
    target: string
    body: { path: string; ok: boolean }
    traceId: string
  }
  expect(payload.status).toBe(200)
  expect(payload.target).toBe('app')
  expect(payload.body).toEqual({ path: '/items', ok: true })
  expect(payload.traceId).toBe('trace-app-1')
  expect(seenAuth.startsWith('Bearer eyJ')).toBe(true)

  const blockedServiceRole = await backend.fetch('http://127.0.0.1/_supacloud/debug/test-as-user', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ target: 'app', appUrl: appServer.url.origin, path: '/items', role: 'service_role' }),
  })
  expect(blockedServiceRole.status).toBe(400)

  const blockedRemote = await backend.fetch('http://127.0.0.1/_supacloud/debug/test-as-user', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ target: 'app', appUrl: 'https://example.com', path: '/items', role: 'authenticated' }),
  })
  expect(blockedRemote.status).toBe(400)

  const tracesDebugRes = await backend.fetch('http://127.0.0.1/_supacloud/debug/traces?limit=10')
  expect(tracesDebugRes.status).toBe(200)

  const sseAbort = new AbortController()
  const sseRes = await backend.fetch('http://127.0.0.1/_supacloud/debug/events', {
    headers: { accept: 'text/event-stream' },
    signal: sseAbort.signal,
  })
  expect(sseRes.status).toBe(200)
  const reader = sseRes.body!.getReader()
  const decoder = new TextDecoder()
  const firstChunk = await reader.read()
  expect(decoder.decode(firstChunk.value)).toContain(': connected')

  await backend.fetch('http://127.0.0.1/_supacloud/debug/preview-telemetry', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      event: { kind: 'runtime_exception', message: 'Live SSE event' },
    }),
  })
  const nextChunk = await reader.read()
  const eventText = decoder.decode(nextChunk.value)
  expect(eventText).toContain('event: resource_updated')
  expect(eventText).toContain('supacloud://local/preview-errors')
  await reader.cancel().catch(() => {})
  sseAbort.abort()
}, 20_000)

test('model bridge deleteMany enforces RLS tenant isolation and dev-personas issues tenant/permission tokens', async () => {
  const token = 'bridge-delete-secret'
  const backend = await createBackend({
    host: '127.0.0.1',
    modelBridgeToken: token,
    devPersonaPermissions: ['orders:read', 'orders:write', 'orders:approve'],
    log: () => {},
  })
  cleanups.push(() => backend.close())

  await backend.db.engine.exec(`
    CREATE TABLE public.items (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      title TEXT NOT NULL
    );
    ALTER TABLE public.items ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.items FORCE ROW LEVEL SECURITY;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.items TO authenticated;
    CREATE POLICY items_tenant ON public.items
      FOR ALL TO authenticated
      USING ((current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id') = tenant_id)
      WITH CHECK ((current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id') = tenant_id);
    INSERT INTO public.items (id, tenant_id, title) VALUES
      ('a1', 'tenant-a', 'A Item'),
      ('b1', 'tenant-b', 'B Item');
  `)

  const callBridge = async (body: Record<string, unknown>) => {
    const res = await backend.fetch('http://127.0.0.1/_supacloud/control/model-tx', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    return (await res.json()) as Record<string, unknown>
  }

  // Tenant B attempts to delete Tenant A's item via deleteMany -> count 0.
  const bBegin = await callBridge({ action: 'begin', identity: { actorId: 'u-b', tenantId: 'tenant-b' } })
  const bTx = String(bBegin['txId'])
  const bDel = await callBridge({
    action: 'op',
    txId: bTx,
    kind: 'model',
    model: 'item',
    op: 'deleteMany',
    args: { where: { id: 'a1' } },
  })
  expect(bDel['result']).toEqual({ count: 0 })
  await callBridge({ action: 'commit', txId: bTx })

  // Tenant A deletes its own item -> count 1.
  const aBegin = await callBridge({ action: 'begin', identity: { actorId: 'u-a', tenantId: 'tenant-a' } })
  const aTx = String(aBegin['txId'])
  const aDel = await callBridge({
    action: 'op',
    txId: aTx,
    kind: 'model',
    model: 'item',
    op: 'deleteMany',
    args: { where: { id: 'a1' } },
  })
  expect(aDel['result']).toEqual({ count: 1 })
  await callBridge({ action: 'commit', txId: aTx })

  // Hot-migrated new column works without stale tableCache error.
  await backend.db.engine.exec(`ALTER TABLE public.items ADD COLUMN note TEXT;`)
  const mBegin = await callBridge({ action: 'begin', identity: { actorId: 'u-a', tenantId: 'tenant-a' } })
  const mTx = String(mBegin['txId'])
  const mCreate = await callBridge({
    action: 'op',
    txId: mTx,
    kind: 'model',
    model: 'item',
    op: 'createMany',
    args: { data: [{ id: 'a2', tenantId: 'tenant-a', title: 'Hot Migrated', note: 'added-live' }] },
  })
  expect(mCreate['result']).toEqual({ count: 1 })
  await callBridge({ action: 'commit', txId: mTx })

  // Loopback dev-personas issues userA (tenant-a), userB (tenant-b), admin (*) without service_role.
  const personasRes = await backend.fetch('http://127.0.0.1/_supacloud/debug/dev-personas', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  })
  expect(personasRes.status).toBe(200)
  const personasText = await personasRes.text()
  expect(personasText).not.toContain('service_role')
  const personasJson = JSON.parse(personasText) as {
    ok: boolean
    personas: Array<{
      label: string
      tenant_id: string
      permissions: string[]
      access_token: string
      refresh_token: string
    }>
  }
  expect(personasJson.ok).toBe(true)
  expect(personasJson.personas.map((p) => p.label)).toEqual(['userA', 'userB', 'admin'])
  const admin = personasJson.personas.find((p) => p.label === 'admin')!
  const userA = personasJson.personas.find((p) => p.label === 'userA')!
  const userB = personasJson.personas.find((p) => p.label === 'userB')!
  expect(admin.tenant_id).toBe('tenant-a')
  expect(admin.permissions).toContain('*')
  expect(userA.tenant_id).toBe('tenant-a')
  expect(userA.permissions).toEqual(['orders:read', 'orders:write'])
  expect(userB.tenant_id).toBe('tenant-b')
  expect(userA.refresh_token.length).toBeGreaterThan(10)

  // /auth/v1/user reflects tenant_id & permissions in app_metadata.
  const meRes = await backend.fetch('http://127.0.0.1/auth/v1/user', {
    headers: {
      apikey: backend.anonKey,
      authorization: `Bearer ${userA.access_token}`,
    },
  })
  expect(meRes.status).toBe(200)
  const mePayload = (await meRes.json()) as { app_metadata: { tenant_id: string; permissions: string[] } }
  expect(mePayload.app_metadata.tenant_id).toBe('tenant-a')
  expect(mePayload.app_metadata.permissions).toEqual(['orders:read', 'orders:write'])

  // StrictMode / concurrent browser mount calls to dev-personas serialize cleanly without 422 races.
  const [concurrentA, concurrentB] = await Promise.all([
    backend.fetch('http://127.0.0.1/_supacloud/debug/dev-personas', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    }),
    backend.fetch('http://127.0.0.1/_supacloud/debug/dev-personas', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    }),
  ])
  expect(concurrentA.status).toBe(200)
  expect(concurrentB.status).toBe(200)

  // Strict runtime refuses /_supacloud/debug/dev-personas.
  const strictBackend = await createBackend({ host: '127.0.0.1', runtimeMode: 'strict', log: () => {} })
  cleanups.push(() => strictBackend.close())
  const strictRes = await strictBackend.fetch('http://127.0.0.1/_supacloud/debug/dev-personas', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  })
  expect(strictRes.status).toBe(403)
}, 20_000)
