import { describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import {
  PostgresShapePersistenceAdapter,
  SupaCloudSyncClient,
  type MinimalShapeWebSocket,
  type PostgresShapeDriver,
} from '../../supacloud-js/src/sync.js'
import { createLiteBackend, serveBun, signJwt } from '../src/index.js'
import type { RealtimeSocketLike } from '../src/runtime/index.js'
import type {
  ShapeCoreChangeEvent,
  ShapeCoreEmittedDelta,
  ShapeCoreRequest,
  ShapeCoreResponse,
} from '../src/runtime/realtime/core-ffi.js'
import { LiteShapeStreamEngine } from '../src/runtime/realtime/shape-engine.js'

interface TaskRecord extends Record<string, unknown> {
  id: string
  owner_id: string
  org_id: string
  title: string
}

const JWT_SECRET = 'supacloud-lite-shape-rls-secret-32chars-minimum!!'
const ALICE_ID = '11111111-1111-4111-8111-111111111111'
const BOB_ID = '22222222-2222-4222-8222-222222222222'

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5000,
  label = 'condition'
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

function createInProcessShapeWebSocketFactory(
  backend: Awaited<ReturnType<typeof createLiteBackend>>
): (url: string) => MinimalShapeWebSocket {
  return (rawUrl: string): MinimalShapeWebSocket => {
    const parsed = new URL(rawUrl)
    const match = parsed.pathname.match(/^\/realtime\/v1\/shapes\/([^/]+)\/([^/]+)\/?$/)
    if (!match) {
      throw new Error(`Unexpected shape ws url: ${rawUrl}`)
    }
    const tenantId = decodeURIComponent(match[1]!)
    const shapeKey = decodeURIComponent(match[2]!)
    const token = parsed.searchParams.get('apikey') ?? undefined
    const offsetRaw = parsed.searchParams.get('offset')
    const chunkRaw = parsed.searchParams.get('chunk_size')
    const snapRaw = parsed.searchParams.get('snapshot')

    let session: { onMessage: (d: string | Uint8Array) => void; onClose: () => void } | null =
      null
    let closed = false

    const ws: MinimalShapeWebSocket = {
      onmessage: null,
      onerror: null,
      onclose: null,
      close(code?: number, reason?: string) {
        if (closed) return
        closed = true
        session?.onClose()
        ws.onclose?.({ code, reason })
      },
    }

    const socketLike: RealtimeSocketLike = {
      send(data: string | Uint8Array) {
        if (closed) return
        const text = typeof data === 'string' ? data : new TextDecoder().decode(data)
        queueMicrotask(() => {
          if (!closed) ws.onmessage?.({ data: text })
        })
      },
      close(code?: number, reason?: string) {
        ws.close(code, reason)
      },
    }

    void backend.realtime
      .authorizeShapeUpgrade({ tenantId, shapeKey, token })
      .then((ctx) => {
        if (closed) return
        session = backend.realtime.connectShape(socketLike, {
          tenantId,
          shapeKey,
          ctx,
          ...(offsetRaw !== null ? { offset: Number.parseInt(offsetRaw, 10) } : {}),
          ...(chunkRaw !== null ? { chunkSize: Number.parseInt(chunkRaw, 10) } : {}),
          ...(snapRaw === 'auto' || snapRaw === 'always' || snapRaw === 'never'
            ? { snapshot: snapRaw }
            : {}),
        })
      })
      .catch((err: unknown) => {
        ws.onerror?.(err instanceof Error ? err : new Error(String(err)))
        ws.close(4401, 'unauthorized')
      })

    return ws
  }
}

describe('SupaCloud Lite Shape Stream & RLS Snapshot Engine + @supacloud/js PGlite Sync E2E', () => {
  test('enforces per-subscriber RLS across multi-chunk initial snapshots, live CDC fan-out, ownership-transfer eviction, and client WASM PGlite persistence', async () => {
    const backend = await createLiteBackend({
      memory: true,
      jwtSecret: JWT_SECRET,
      migrations: [
        {
          name: '2026121901_rls_tasks',
          sql: `
            create table public.org_tasks (
              id text primary key,
              owner_id uuid not null,
              org_id text not null,
              title text not null,
              secret_note text not null default 'classified'
            );
            grant select, insert, update, delete on public.org_tasks to authenticated;
            alter table public.org_tasks enable row level security;
            create policy org_tasks_owner_isolation on public.org_tasks
              for all
              to authenticated
              using (owner_id::text = current_setting('request.jwt.claim.sub', true))
              with check (owner_id::text = current_setting('request.jwt.claim.sub', true));
          `,
        },
      ],
    })

    const clientPglite = new PGlite()
    await clientPglite.waitReady

    try {
      // Seed 3 rows for Alice and 2 rows for Bob in org-alpha, plus 1 row in org-beta
      await backend.db.query(
        `insert into public.org_tasks (id, owner_id, org_id, title, secret_note)
         values
           ('a-1', $1, 'org-alpha', 'Alice Task 1', 's1'),
           ('a-2', $1, 'org-alpha', 'Alice Task 2', 's2'),
           ('a-3', $1, 'org-alpha', 'Alice Task 3', 's3'),
           ('b-1', $2, 'org-alpha', 'Bob Task 1', 'sb1'),
           ('b-2', $2, 'org-alpha', 'Bob Task 2', 'sb2'),
           ('a-other-org', $1, 'org-beta', 'Alice Beta', 'sbeta')`,
        [ALICE_ID, BOB_ID]
      )

      const now = Math.floor(Date.now() / 1000)
      const aliceJwt = await signJwt(
        { role: 'authenticated', sub: ALICE_ID, email: 'alice@supacloud.test', iat: now, exp: now + 3600 },
        JWT_SECRET
      )
      const bobJwt = await signJwt(
        { role: 'authenticated', sub: BOB_ID, email: 'bob@supacloud.test', iat: now, exp: now + 3600 },
        JWT_SECRET
      )

      const wsFactory = createInProcessShapeWebSocketFactory(backend)

      const adminSync = new SupaCloudSyncClient({
        managementApiUrl: 'http://lite.local',
        projectRef: 'local',
        getAccessToken: () => backend.serviceRoleKey,
        transport: backend.fetch,
      })

      // Register Shape with column projection (`secret_note` excluded!) and `where_eq: { org_id: 'org-alpha' }`
      await backend.realtime.shapes.registerShape('local', {
        shape_key: 'alpha-tasks',
        schema: 'public',
        table: 'org_tasks',
        where_eq: { org_id: 'org-alpha' },
        columns: ['id', 'owner_id', 'org_id', 'title'],
        max_buffer: 64,
      })

      const listed = await adminSync.listShapes()
      expect(listed.shapes.length).toBe(1)

      const alicePgAdapter = new PostgresShapePersistenceAdapter<TaskRecord>(
        clientPglite as unknown as PostgresShapeDriver
      )

      const aliceClient = new SupaCloudSyncClient({
        managementApiUrl: 'http://lite.local',
        realtimeUrl: 'http://lite.local',
        projectRef: 'local',
        getAccessToken: () => aliceJwt,
        getSubscriberJwt: () => aliceJwt,
        transport: backend.fetch,
        webSocketFactory: wsFactory,
      })
      const bobClient = new SupaCloudSyncClient({
        managementApiUrl: 'http://lite.local',
        realtimeUrl: 'http://lite.local',
        projectRef: 'local',
        getAccessToken: () => bobJwt,
        getSubscriberJwt: () => bobJwt,
        transport: backend.fetch,
        webSocketFactory: wsFactory,
      })

      // 1. Multi-chunk HTTP `/snapshot` lease RLS isolation: Bob cannot hijack Alice's `snapshot_id` (`403`)!
      const alicePage0 = await aliceClient.pullSnapshot<TaskRecord>('alpha-tasks', { limit: 2 })
      expect(alicePage0.snapshot?.has_more).toBe(true)
      expect(alicePage0.snapshot?.rows.map((r) => r.key)).toEqual(['a-1', 'a-2'])
      expect(alicePage0.snapshot?.rows[0]?.record['secret_note']).toBeUndefined()

      await expect(
        bobClient.pullSnapshot<TaskRecord>('alpha-tasks', {
          limit: 2,
          cursor: alicePage0.snapshot?.next_cursor ?? null,
          snapshot_id: alicePage0.snapshot?.snapshot_id ?? null,
        })
      ).rejects.toThrow()

      // 2. Live WebSocket Shape streams for Alice (backed by WASM PGlite persistence!) and Bob
      const aliceSub = await aliceClient.subscribeShapeStream<TaskRecord>('alpha-tasks', {
        persistence: alicePgAdapter,
        chunkSize: 2,
      })
      const bobSub = await bobClient.subscribeShapeStream<TaskRecord>('alpha-tasks', {
        chunkSize: 2,
      })

      await waitUntil(() => aliceSub.store.isUpToDate && bobSub.store.isUpToDate, 5000, 'initial WS sync')
      expect(aliceSub.store.entries().map(([k]) => k)).toEqual(['a-1', 'a-2', 'a-3'])
      expect(bobSub.store.entries().map(([k]) => k)).toEqual(['b-1', 'b-2'])

      // 3. Automatic live SQL DML -> CDC trigger -> RLS-filtered Shape fan-out (no manual `/ingest`!)
      await backend.db.query(
        `insert into public.org_tasks (id, owner_id, org_id, title)
         values ('a-4', $1, 'org-alpha', 'Alice Live 4'),
                ('b-3', $2, 'org-alpha', 'Bob Live 3')`,
        [ALICE_ID, BOB_ID]
      )

      await waitUntil(
        () => aliceSub.store.has('a-4') && bobSub.store.has('b-3'),
        5000,
        'live INSERT CDC fan-out'
      )
      // Strict RLS isolation: Alice never received `b-3` and Bob never received `a-4`!
      expect(aliceSub.store.has('b-3')).toBe(false)
      expect(bobSub.store.has('a-4')).toBe(false)

      // 4. Ownership-transfer UPDATE (`a-2` transferred from Alice to Bob):
      //    Alice must receive a synthetic `delete` eviction frame while Bob receives the live `update`!
      await backend.db.query(
        `update public.org_tasks
         set owner_id = $1, title = 'Transferred to Bob'
         where id = 'a-2'`,
        [BOB_ID]
      )

      await waitUntil(
        () => !aliceSub.store.has('a-2') && bobSub.store.get('a-2')?.title === 'Transferred to Bob',
        5000,
        'ownership-transfer eviction & delivery'
      )
      expect(aliceSub.store.entries().map(([k]) => k)).toEqual(['a-1', 'a-3', 'a-4'])
      expect(bobSub.store.entries().map(([k]) => k).sort()).toEqual(['a-2', 'b-1', 'b-2', 'b-3'])

      // 5. Bob deletes `b-1`: Bob's store evicts `b-1`; Alice never sees Bob's delete or attributes
      const aliceOffsetBeforeBobDelete = aliceSub.store.offset
      await backend.db.query(`delete from public.org_tasks where id = 'b-1'`)
      await waitUntil(() => !bobSub.store.has('b-1'), 5000, 'Bob DELETE delivery')
      expect(aliceSub.store.offset).toBe(aliceOffsetBeforeBobDelete)

      await aliceSub.store.flushPersistence()
      const persistedAliceOffset = aliceSub.store.offset
      aliceSub.close()
      bobSub.close()

      // 6. Client cold restart from WASM `@electric-sql/pglite` via `PostgresShapePersistenceAdapter`!
      const restoredAliceStore = await aliceClient.createPersistentShapeStore<TaskRecord>(
        'alpha-tasks',
        alicePgAdapter
      )
      expect(restoredAliceStore.offset).toBe(persistedAliceOffset)
      expect(restoredAliceStore.entries().map(([k]) => k)).toEqual(['a-1', 'a-3', 'a-4'])

      // Offline writes + offline ownership-transfer UPDATE (`a-3` -> Bob) while Alice is disconnected,
      // then resume from `restoredAliceStore.offset` via `syncShapeRealtime`!
      await backend.db.query(
        `update public.org_tasks set title = 'Alice 1 Updated Offline' where id = 'a-1'`
      )
      await backend.db.query(
        `update public.org_tasks set owner_id = $1, title = 'Offline Transferred a-3' where id = 'a-3'`,
        [BOB_ID]
      )
      await aliceClient.syncShapeRealtime<TaskRecord>('alpha-tasks', restoredAliceStore)
      expect(restoredAliceStore.get('a-1')?.title).toBe('Alice 1 Updated Offline')
      expect(restoredAliceStore.has('a-3')).toBe(false)
      expect((await alicePgAdapter.load('alpha-tasks'))?.rows.map((r) => r.key)).toEqual([
        'a-1',
        'a-4',
      ])

      // 7. Compact ring buffer past Alice's old offset (`max_buffer: 16`) + multi-chunk `must_refetch`
      //    recovery (`pageSize: 2`) into `PostgresShapePersistenceAdapter`!
      const staleOffsetBeforeBurst = restoredAliceStore.offset
      await backend.realtime.shapes.registerShape('local', {
        shape_key: 'alpha-tasks',
        schema: 'public',
        table: 'org_tasks',
        where_eq: { org_id: 'org-alpha' },
        columns: ['id', 'owner_id', 'org_id', 'title'],
        max_buffer: 16,
      })
      for (let i = 1; i <= 18; i += 1) {
        await backend.db.query(
          `insert into public.org_tasks (id, owner_id, org_id, title)
           values ($1, $2, 'org-alpha', $3)`,
          [`b-burst-${i}`, BOB_ID, `Bob Burst ${i}`]
        )
      }
      await backend.db.query(
        `insert into public.org_tasks (id, owner_id, org_id, title)
         values ('a-5', $1, 'org-alpha', 'Alice Post-Compact 5')`,
        [ALICE_ID]
      )
      await waitUntil(async () => {
        const shapes = await backend.realtime.shapes.listShapes('local')
        return (shapes[0]?.min_retained_offset ?? 0) > staleOffsetBeforeBurst
      }, 5000)

      await aliceClient.syncShapeRealtime<TaskRecord>('alpha-tasks', restoredAliceStore, {
        pageSize: 2,
      })
      expect(restoredAliceStore.recoveryCount).toBe(1)
      expect(restoredAliceStore.entries().map(([k]) => k)).toEqual(['a-1', 'a-4', 'a-5'])
      expect((await alicePgAdapter.load('alpha-tasks'))?.rows.map((r) => r.key)).toEqual([
        'a-1',
        'a-4',
        'a-5',
      ])
    } finally {
      await clientPglite.close()
      await backend.close()
    }
  }, 20_000)

  test('persists realtime.shape_streams & events across cold restarts, auto-recovers expired offsets, and supports Bun.serve WebSocket upgrades when network binding is available', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'supacloud-lite-shape-cold-'))
    try {
      // Boot 1: register shape on persistent PGlite dataDir and generate > max_buffer deltas
      const backend1 = await createLiteBackend({
        dataDir,
        jwtSecret: JWT_SECRET,
        migrations: [
          {
            name: '2026121902_items',
            sql: `
              create table public.sync_items (
                id text primary key,
                label text not null
              );
              grant select, insert, update, delete on public.sync_items to anon, authenticated;
            `,
          },
        ],
      })

      await backend1.realtime.shapes.registerShape('local', {
        shape_key: 'items-shape',
        schema: 'public',
        table: 'sync_items',
        max_buffer: 16,
      })

      for (let i = 1; i <= 22; i += 1) {
        await backend1.db.query(`insert into public.sync_items (id, label) values ($1, $2)`, [
          `item-${String(i).padStart(2, '0')}`,
          `Label ${i}`,
        ])
      }
      await waitUntil(async () => {
        const list = await backend1.realtime.shapes.listShapes('local')
        return (list[0]?.next_offset ?? 0) >= 23
      }, 5000)
      await backend1.realtime.shapes.flush()
      await backend1.close()

      // Boot 2: cold start on same PGlite `dataDir` recovers shape definition, `next_offset`, and ring buffer!
      const backend2 = await createLiteBackend({
        dataDir,
        jwtSecret: JWT_SECRET,
      })
      try {
        const recoveredShapes = await backend2.realtime.shapes.listShapes('local')
        expect(recoveredShapes.length).toBe(1)
        expect(recoveredShapes[0]?.shape_key).toBe('items-shape')
        expect(recoveredShapes[0]?.next_offset).toBe(23)
        expect(recoveredShapes[0]?.min_retained_offset).toBe(7)

        // Client with expired cursor `offset = 2` (`< min_retained_offset = 7`) automatically recovers via snapshot!
        const syncClient = new SupaCloudSyncClient({
          managementApiUrl: 'http://lite.local',
          realtimeUrl: 'http://lite.local',
          projectRef: 'local',
          getAccessToken: () => backend2.anonKey,
          transport: backend2.fetch,
          webSocketFactory: createInProcessShapeWebSocketFactory(backend2),
        })

        const staleStore = syncClient.createShapeStore<{ id: string; label: string }>({
          rows: [{ key: 'ghost-row', record: { id: 'ghost-row', label: 'Stale' } }],
          offset: 2,
        })

        const recoveredPull = await syncClient.pullRealtime<{ id: string; label: string }>(
          'items-shape',
          { since_offset: staleStore.offset }
        )
        expect(recoveredPull.must_refetch).toBe(true)
        expect(recoveredPull.recovered_via_snapshot).toBe(true)
        expect(recoveredPull.cache_action).toBe('replace')
        expect(recoveredPull.snapshot?.mode).toBe('refetch')

        staleStore.applyPullResponse(recoveredPull)
        expect(staleStore.has('ghost-row')).toBe(false)
        expect(staleStore.size).toBe(22)
        expect(staleStore.recoveryCount).toBe(1)

        // Optional real TCP `serveBun` WebSocket upgrade smoke if loopback port bind is permitted
        let running: Awaited<ReturnType<typeof serveBun>> | null = null
        try {
          running = await serveBun(backend2, { host: '127.0.0.1', port: 0 })
        } catch {
          running = null
        }
        if (running) {
          try {
            // Unauthenticated upgrade returns HTTP 401
            const badRes = await fetch(
              `${running.url}/realtime/v1/shapes/local/items-shape`,
              { headers: { upgrade: 'websocket' } }
            )
            expect(badRes.status).toBe(401)

            const tcpClient = new SupaCloudSyncClient({
              managementApiUrl: running.url,
              realtimeUrl: running.url,
              projectRef: 'local',
              getAccessToken: () => backend2.anonKey,
            })
            const tcpSub = await tcpClient.subscribeShapeStream<{ id: string; label: string }>(
              'items-shape',
              { chunkSize: 10 }
            )
            await waitUntil(() => tcpSub.store.isUpToDate, 5000, 'TCP Bun.serve WS sync')
            expect(tcpSub.store.size).toBe(22)
            tcpSub.close()
          } finally {
            await running.close()
          }
        }
      } finally {
        await backend2.close()
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true })
    }
  }, 20_000)

  test('delegates CDC projection, cursor codec, and live/offline RLS ownership-transfer delete eviction through ShapeCore FFI contract when supportsShapeV2 is active', async () => {
    const backend = await createLiteBackend({
      memory: true,
      jwtSecret: JWT_SECRET,
      migrations: [
        {
          name: '2026121903_ffi_rls_docs',
          sql: `
            create table public.ffi_docs (
              id text primary key,
              owner_id uuid not null,
              org_id text not null,
              title text not null,
              classified text not null default 'secret'
            );
            grant select, insert, update, delete on public.ffi_docs to authenticated;
            alter table public.ffi_docs enable row level security;
            create policy ffi_docs_owner_isolation on public.ffi_docs
              for all
              to authenticated
              using (owner_id::text = current_setting('request.jwt.claim.sub', true))
              with check (owner_id::text = current_setting('request.jwt.claim.sub', true));
          `,
        },
      ],
    })

    try {
      const observedOps: string[] = []
      const coreSlots = new Map<
        string,
        {
          schema: string
          table: string
          where_eq: Record<string, unknown>
          columns: string[]
          max_buffer: number
          latest_offset: number
          known_keys: Set<string>
        }
      >()

      const shapeCoreAdapter = {
        supportsShapeV2: true as const,
        callShape(req: ShapeCoreRequest): ShapeCoreResponse {
          observedOps.push(req.op)
          if (req.op === 'register_shape') {
            const k = `${req.tenant_id}\u0000${req.shape_key}`
            const known = new Set<string>(req.initial_known_keys ?? [])
            coreSlots.set(k, {
              schema: req.schema,
              table: req.table,
              where_eq: req.where_eq,
              columns: req.columns,
              max_buffer: req.max_buffer,
              latest_offset: req.initial_latest_offset ?? 0,
              known_keys: known,
            })
            return {
              ok: true,
              shape_key: req.shape_key,
              latest_offset: req.initial_latest_offset ?? 0,
              next_assign_offset: (req.initial_latest_offset ?? 0) + 1,
              known_keys: [...known],
            }
          }
          if (req.op === 'seed_known_keys') {
            const slot = coreSlots.get(`${req.tenant_id}\u0000${req.shape_key}`)
            if (!slot) return { ok: false, error: 'not found' }
            for (const key of req.keys) slot.known_keys.add(key)
            return { ok: true, known_count: slot.known_keys.size }
          }
          if (req.op === 'encode_cursor') {
            const cursor = Buffer.from(
              JSON.stringify({ i: req.index ?? 0, k: req.last_key ?? '' }),
              'utf8'
            ).toString('base64url')
            return { ok: true, cursor }
          }
          if (req.op === 'decode_cursor') {
            try {
              const parsed = JSON.parse(
                Buffer.from(req.cursor, 'base64url').toString('utf8')
              ) as { i: number; k: string }
              return { ok: true, index: parsed.i, last_key: parsed.k }
            } catch {
              return { ok: false, error: 'bad cursor' }
            }
          }
          if (req.op === 'ingest_cdc') {
            const emitted: ShapeCoreEmittedDelta[] = []
            for (const [k, slot] of coreSlots.entries()) {
              if (slot.schema !== req.schema || slot.table !== req.table) continue
              const [tenantId, shapeKey] = k.split('\u0000') as [string, string]
              const matches = (row: Record<string, unknown> | null | undefined): boolean => {
                if (!row) return false
                return Object.entries(slot.where_eq).every(
                  ([col, val]) => String(row[col] ?? '') === String(val)
                )
              }
              const project = (row: Record<string, unknown>): Record<string, unknown> => {
                if (slot.columns.length === 0) return { ...row }
                return Object.fromEntries(
                  slot.columns.filter((c) => c in row).map((c) => [c, row[c]])
                )
              }
              const emit = (op: ShapeCoreChangeEvent['op'], key: string, rec: Record<string, unknown>) => {
                slot.latest_offset += 1
                if (op === 'delete') slot.known_keys.delete(key)
                else slot.known_keys.add(key)
                emitted.push({
                  tenant_id: tenantId,
                  shape_key: shapeKey,
                  event: {
                    offset: slot.latest_offset,
                    op,
                    key,
                    record: op === 'delete' ? rec : project(rec),
                    ts_ms: req.ts_ms,
                  },
                  latest_offset: slot.latest_offset,
                  next_assign_offset: slot.latest_offset + 1,
                  min_retained_offset: 1,
                  known_keys: [...slot.known_keys],
                })
              }
              if (req.cdc_type === 'INSERT' && req.new_key && req.new_record && matches(req.new_record)) {
                emit('insert', req.new_key, req.new_record)
              } else if (req.cdc_type === 'UPDATE') {
                const newMatch = Boolean(req.new_record && matches(req.new_record))
                const wasKnown =
                  Boolean(req.old_key && slot.known_keys.has(req.old_key)) ||
                  Boolean(req.new_key && slot.known_keys.has(req.new_key))
                if (newMatch && req.new_key && req.new_record) {
                  emit('update', req.new_key, req.new_record)
                } else if (!newMatch && wasKnown && (req.new_key ?? req.old_key)) {
                  emit('delete', (req.new_key ?? req.old_key)!, {})
                }
              } else if (req.cdc_type === 'DELETE') {
                const dk = req.old_key ?? req.new_key
                if (dk && slot.known_keys.has(dk)) emit('delete', dk, {})
              }
            }
            return { ok: true, emitted }
          }
          if (req.op === 'filter_rls_deltas') {
            const allowed = new Set(req.allowed_keys)
            const vset = req.visible_keys ? new Set(req.visible_keys) : null
            const events: ShapeCoreChangeEvent[] = []
            for (const ev of req.events) {
              if (ev.op === 'delete') {
                if (vset && req.seeded_from_snapshot) {
                  if (vset.delete(ev.key)) events.push({ ...ev, op: 'delete', record: {} })
                } else {
                  vset?.delete(ev.key)
                  events.push({ ...ev, op: 'delete', record: {} })
                }
              } else if (allowed.has(ev.key)) {
                vset?.add(ev.key)
                events.push(ev)
              } else if (
                (vset && vset.delete(ev.key)) ||
                (!req.seeded_from_snapshot && ev.op !== 'insert')
              ) {
                events.push({ ...ev, op: 'delete', record: {} })
              }
            }
            return {
              ok: true,
              events,
              visible_keys: vset ? [...vset] : null,
            }
          }
          return { ok: true }
        },
      }

      const ffiShapes = new LiteShapeStreamEngine(backend.db, shapeCoreAdapter)
      expect(ffiShapes.usesNativeShapeCore).toBe(true)

      await backend.db.query(
        `insert into public.ffi_docs (id, owner_id, org_id, title, classified)
         values ('d-1', $1, 'org-1', 'Doc 1', 'top-secret'),
                ('d-2', $1, 'org-1', 'Doc 2', 'top-secret'),
                ('d-3', $1, 'org-1', 'Doc 3', 'top-secret')`,
        [ALICE_ID]
      )

      await ffiShapes.registerShape('local', {
        shape_key: 'ffi-docs',
        schema: 'public',
        table: 'ffi_docs',
        where_eq: { org_id: 'org-1' },
        columns: ['id', 'owner_id', 'org_id', 'title'],
        max_buffer: 32,
      })

      const aliceCtx = {
        role: 'authenticated',
        claims: { role: 'authenticated', sub: ALICE_ID },
      }

      const page1 = await ffiShapes.pullShape('local', 'ffi-docs', aliceCtx, {
        offset: 0,
        snapshot_limit: 2,
      })
      expect(page1.snapshot?.has_more).toBe(true)
      expect(page1.snapshot?.rows[0]?.record['classified']).toBeUndefined()

      const page2 = await ffiShapes.pullShape('local', 'ffi-docs', aliceCtx, {
        snapshot_id: page1.snapshot?.snapshot_id ?? null,
        snapshot_cursor: page1.snapshot?.next_cursor ?? null,
        snapshot_limit: 2,
      })
      expect(page2.snapshot?.has_more).toBe(false)
      expect(page2.snapshot?.rows.map((r) => r.key)).toEqual(['d-3'])

      await backend.db.query(
        `update public.ffi_docs set owner_id = $1, title = 'Bob Owns Now' where id = 'd-2'`,
        [BOB_ID]
      )
      await ffiShapes.handleCdcEvent({
        schema: 'public',
        table: 'ffi_docs',
        type: 'UPDATE',
        commit_timestamp: new Date().toISOString(),
        record: { id: 'd-2', owner_id: BOB_ID, org_id: 'org-1', title: 'Bob Owns Now', classified: 'secret' },
        old_record: { id: 'd-2' },
      })

      const deltaPull = await ffiShapes.pullShape('local', 'ffi-docs', aliceCtx, {
        offset: page2.next_offset,
        snapshot: 'never',
      })
      expect(deltaPull.changes).toHaveLength(1)
      expect(deltaPull.changes[0]?.op).toBe('delete')
      expect(deltaPull.changes[0]?.key).toBe('d-2')
      expect(deltaPull.changes[0]?.record).toEqual({})

      expect(observedOps).toContain('register_shape')
      expect(observedOps).toContain('seed_known_keys')
      expect(observedOps).toContain('encode_cursor')
      expect(observedOps).toContain('decode_cursor')
      expect(observedOps).toContain('ingest_cdc')
      expect(observedOps).toContain('filter_rls_deltas')

      await ffiShapes.stop()
    } finally {
      await backend.close()
    }
  }, 20_000)
})
