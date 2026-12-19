import { describe, expect, test } from "bun:test";
import {
  IndexedDbShapePersistenceAdapter,
  PostgresShapePersistenceAdapter,
  type MinimalIndexedDbDatabase,
  type MinimalIndexedDbFactory,
  type MinimalIndexedDbIndex,
  type MinimalIndexedDbObjectStore,
  type MinimalIndexedDbOpenRequest,
  type MinimalIndexedDbRequest,
  type MinimalIndexedDbTransaction,
  type MinimalShapeWebSocket,
  type PostgresShapeDriver,
  type ShapeStoreUpdateEvent,
  SupaCloudShapeStore,
  SupaCloudSyncClient,
} from "./sync.js";

interface TaskRow extends Record<string, unknown> {
  id: string;
  title: string;
  org_id: string;
}

class MockShapeSocket implements MinimalShapeWebSocket {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
  closed = false;

  constructor(readonly url: string) {}

  push(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  close(code?: number, reason?: string): void {
    this.closed = true;
    this.onclose?.({ code, reason });
  }
}

function createFakeIndexedDbFactory(): MinimalIndexedDbFactory {
  const databases = new Map<
    string,
    {
      stores: Map<
        string,
        {
          keyPath: string;
          records: Map<string, Record<string, unknown>>;
          indexes: Map<string, string>;
        }
      >;
    }
  >();

  function makeImmediateRequest<T>(compute: () => T): MinimalIndexedDbRequest<T> {
    const req: MinimalIndexedDbRequest<T> = {
      result: undefined as unknown as T,
      error: null,
      onsuccess: null,
      onerror: null,
    };
    queueMicrotask(() => {
      try {
        req.result = compute();
        req.onsuccess?.({});
      } catch (err) {
        req.error = err;
        req.onerror?.(err);
      }
    });
    return req;
  }

  return {
    open(name: string): MinimalIndexedDbOpenRequest {
      const isNew = !databases.has(name);
      if (isNew) {
        databases.set(name, { stores: new Map() });
      }
      const backing = databases.get(name)!;

      const db: MinimalIndexedDbDatabase = {
        objectStoreNames: {
          contains: (storeName: string) => backing.stores.has(storeName),
        },
        createObjectStore(storeName: string, options: { keyPath: string }): MinimalIndexedDbObjectStore {
          const entry = {
            keyPath: options.keyPath,
            records: new Map<string, Record<string, unknown>>(),
            indexes: new Map<string, string>(),
          };
          backing.stores.set(storeName, entry);
          return wrapStore(entry);
        },
        transaction(_storeNames: string[], _mode: "readonly" | "readwrite"): MinimalIndexedDbTransaction {
          const tx: MinimalIndexedDbTransaction = {
            oncomplete: null,
            onerror: null,
            onabort: null,
            error: null,
            objectStore(storeName: string): MinimalIndexedDbObjectStore {
              const entry = backing.stores.get(storeName);
              if (!entry) throw new Error(`Missing objectStore ${storeName}`);
              return wrapStore(entry);
            },
          };
          setTimeout(() => {
            tx.oncomplete?.({});
          }, 0);
          return tx;
        },
        close() {},
      };

      function wrapStore(entry: {
        keyPath: string;
        records: Map<string, Record<string, unknown>>;
        indexes: Map<string, string>;
      }): MinimalIndexedDbObjectStore {
        return {
          get: (key: string) =>
            makeImmediateRequest(() => {
              const val = entry.records.get(key);
              return val ? structuredClone(val) : undefined;
            }),
          getAll: () =>
            makeImmediateRequest(() =>
              Array.from(entry.records.values()).map((v) => structuredClone(v)),
            ),
          put: (value: unknown) =>
            makeImmediateRequest(() => {
              const rec = structuredClone(value) as Record<string, unknown>;
              const k = String(rec[entry.keyPath]);
              entry.records.set(k, rec);
              return k;
            }),
          delete: (key: string) =>
            makeImmediateRequest(() => {
              entry.records.delete(key);
              return undefined;
            }),
          createIndex(indexName: string, keyPath: string): MinimalIndexedDbIndex {
            entry.indexes.set(indexName, keyPath);
            return this.index(indexName);
          },
          index(indexName: string): MinimalIndexedDbIndex {
            const indexedProp = entry.indexes.get(indexName);
            if (!indexedProp) throw new Error(`Missing index ${indexName}`);
            return {
              getAll: (filterKey?: string) =>
                makeImmediateRequest(() => {
                  const all = Array.from(entry.records.values());
                  const filtered =
                    filterKey === undefined
                      ? all
                      : all.filter((item) => item[indexedProp] === filterKey);
                  return filtered.map((v) => structuredClone(v));
                }),
            };
          },
        };
      }

      const openReq: MinimalIndexedDbOpenRequest = {
        result: db,
        error: null,
        onsuccess: null,
        onerror: null,
        onupgradeneeded: null,
      };
      queueMicrotask(() => {
        if (isNew) {
          openReq.onupgradeneeded?.({});
        }
        openReq.onsuccess?.({});
      });
      return openReq;
    },
  };
}

describe("SupaCloudShapeStore & SupaCloudSyncClient Shape snapshot streaming", () => {
  test("stages multi-chunk shape_snapshot atomically, applies post-snapshot deltas, and replaces stale cache on recovered_via_snapshot", async () => {
    const sockets: MockShapeSocket[] = [];
    const checkpoints: Array<{ offset: number; lsn: string | null }> = [];
    const events: Array<ShapeStoreUpdateEvent<TaskRow>["kind"]> = [];

    const client = new SupaCloudSyncClient({
      managementApiUrl: "https://api.supacloud.local",
      realtimeUrl: "https://rt.supacloud.local",
      projectRef: "proj-sync",
      getSubscriberJwt: async () => "alice-rls-jwt",
      webSocketFactory: (url) => {
        const ws = new MockShapeSocket(url);
        sockets.push(ws);
        return ws;
      },
    });

    // Seed store with a stale offline row `stale-0` to prove atomic replacement purges it
    const store = client.createShapeStore<TaskRow>({
      rows: [{ key: "stale-0", record: { id: "stale-0", title: "Stale", org_id: "org-1" } }],
      offset: 0,
    });

    const sub = await client.subscribeShapeStream<TaskRow>("org1-tasks", {
      store,
      chunkSize: 2,
      onUpdate: (ev) => events.push(ev.kind),
      onCheckpoint: (offset, lsn) => {
        checkpoints.push({ offset, lsn });
      },
    });

    expect(sockets.length).toBe(1);
    const ws = sockets[0]!;
    expect(ws.url).toContain(
      "wss://rt.supacloud.local/realtime/v1/shapes/proj-sync/org1-tasks?apikey=alice-rls-jwt&offset=0&chunk_size=2",
    );

    // Chunk 0 (`has_more = true`): staged only; live cache still holds `stale-0` until final chunk!
    ws.push({
      event: "shape_snapshot",
      shape_key: "org1-tasks",
      mode: "initial",
      offset: 10,
      lsn: "0/5000",
      rls_role: "authenticated",
      chunk_index: 0,
      has_more: true,
      next_cursor: "cur-1",
      snapshot_id: "snap-1",
      row_count: 2,
      truncated: false,
      rows: [
        { key: "k1", record: { id: "k1", title: "Task 1", org_id: "org-1" } },
        { key: "k2", record: { id: "k2", title: "Task 2", org_id: "org-1" } },
      ],
    });
    expect(store.has("stale-0")).toBe(true);
    expect(store.has("k1")).toBe(false);

    // Chunk 1 (`has_more = false`): atomically swaps cache -> purges `stale-0`, commits `k1..k3`
    ws.push({
      event: "shape_snapshot",
      shape_key: "org1-tasks",
      mode: "initial",
      offset: 10,
      lsn: "0/5000",
      rls_role: "authenticated",
      chunk_index: 1,
      has_more: false,
      row_count: 1,
      truncated: false,
      rows: [{ key: "k3", record: { id: "k3", title: "Task 3", org_id: "org-1" } }],
    });
    expect(store.has("stale-0")).toBe(false);
    expect(store.size).toBe(3);
    expect(store.offset).toBe(10);
    expect(store.lsn).toBe("0/5000");
    expect(store.rlsRole).toBe("authenticated");

    // Duplicate/pre-snapshot delta (`offset <= 10`) is ignored; post-snapshot delta (`offset = 11`) applies!
    ws.push({
      event: "shape_change",
      change: {
        offset: 10,
        op: "insert",
        key: "dup",
        record: { id: "dup", title: "Dup", org_id: "org-1" },
        ts_ms: 1,
      },
    });
    expect(store.has("dup")).toBe(false);

    ws.push({
      event: "shape_change",
      change: {
        offset: 11,
        op: "upsert",
        key: "k4",
        record: { id: "k4", title: "Post-Snapshot 4", org_id: "org-1" },
        ts_ms: 2,
      },
    });
    ws.push({
      event: "shape_change",
      change: {
        offset: 12,
        op: "delete",
        key: "k2",
        record: { id: "k2", title: "", org_id: "org-1" },
        ts_ms: 3,
      },
    });
    ws.push({
      event: "shape_up_to_date",
      shape_key: "org1-tasks",
      offset: 12,
      must_refetch: false,
    });
    await store.flushPersistence();

    expect(store.isUpToDate).toBe(true);
    expect(store.offset).toBe(12);
    expect(store.entries().map(([k]) => k)).toEqual(["k1", "k3", "k4"]);
    expect(checkpoints).toEqual([{ offset: 12, lsn: "0/5000" }]);

    // Now simulate an expired-cursor reconnect where gateway streams `mode: "refetch"` + `recovered_via_snapshot: true`
    ws.push({
      event: "shape_snapshot",
      shape_key: "org1-tasks",
      mode: "refetch",
      must_refetch: true,
      requested_offset: 12,
      offset: 50,
      lsn: "0/9000",
      chunk_index: 0,
      has_more: false,
      row_count: 1,
      truncated: false,
      rows: [{ key: "k99", record: { id: "k99", title: "Fresh Server Truth", org_id: "org-1" } }],
    });
    ws.push({
      event: "shape_up_to_date",
      shape_key: "org1-tasks",
      offset: 50,
      must_refetch: false,
      recovered_via_snapshot: true,
    });

    expect(store.entries().map(([k]) => k)).toEqual(["k99"]);
    expect(store.offset).toBe(50);
    expect(store.recoveryCount).toBe(1);
    expect(events).toEqual([
      "snapshot_chunk_staged",
      "snapshot_replaced",
      "delta_applied",
      "delta_applied",
      "up_to_date",
      "snapshot_replaced",
      "up_to_date",
    ]);

    sub.close();
    expect(ws.closed).toBe(true);
  });

  test("hydrateShapeStore drains multi-page exported snapshot cursors with x-subscriber-jwt RLS header and acks checkpoint", async () => {
    const requests: Array<{ url: string; method: string; subJwt: string | null; body?: unknown }> =
      [];

    const client = new SupaCloudSyncClient({
      managementApiUrl: "https://api.supacloud.local",
      projectRef: "proj-rls",
      capabilityToken: "cap-sync",
      getSubscriberJwt: () => "bob-rls-token",
      transport: async (input, init) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        requests.push({
          url,
          method: init?.method ?? "GET",
          subJwt: headers.get("x-subscriber-jwt"),
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });

        if (url.includes("/snapshot?") && !url.includes("cursor=")) {
          return Response.json({
            shape_key: "org1-tasks",
            next_offset: 21,
            up_to_date: false,
            snapshot: {
              mode: "initial",
              offset: 20,
              lsn: "0/7000",
              rls_role: "authenticated",
              row_count: 2,
              truncated: true,
              chunk_index: 0,
              has_more: true,
              next_cursor: "cur-p1",
              snapshot_id: "snap-lease-1",
              rows: [
                { key: "b1", record: { id: "b1", title: "Bob 1", org_id: "org-1" } },
                { key: "b2", record: { id: "b2", title: "Bob 2", org_id: "org-1" } },
              ],
            },
            changes: [],
          });
        }

        if (url.includes("cursor=cur-p1") && url.includes("snapshot_id=snap-lease-1")) {
          return Response.json({
            shape_key: "org1-tasks",
            next_offset: 21,
            up_to_date: true,
            snapshot: {
              mode: "initial",
              offset: 20,
              lsn: "0/7000",
              rls_role: "authenticated",
              row_count: 1,
              truncated: false,
              chunk_index: 1,
              has_more: false,
              rows: [{ key: "b3", record: { id: "b3", title: "Bob 3", org_id: "org-1" } }],
            },
            changes: [
              {
                offset: 21,
                op: "upsert",
                key: "b4",
                record: { id: "b4", title: "Bob 4 Live", org_id: "org-1" },
                ts_ms: 100,
              },
            ],
          });
        }

        return Response.json({ ok: true });
      },
    });

    const store = await client.hydrateShapeStore<TaskRow>("org1-tasks", undefined, {
      pageSize: 2,
      clientId: "device-bob-1",
    });

    expect(store.entries().map(([k]) => k)).toEqual(["b1", "b2", "b3", "b4"]);
    expect(store.offset).toBe(21);
    expect(store.isUpToDate).toBe(true);
    expect(store.rlsRole).toBe("authenticated");
    expect(requests.map((r) => ({ method: r.method, subJwt: r.subJwt }))).toEqual([
      { method: "GET", subJwt: "bob-rls-token" },
      { method: "GET", subJwt: "bob-rls-token" },
      { method: "POST", subJwt: "bob-rls-token" },
    ]);
    expect(requests[2]?.body).toEqual({
      client_id: "device-bob-1",
      shape_key: "org1-tasks",
      last_cursor: "21",
    });
  });

  test("PostgresShapePersistenceAdapter persists snapshots, incremental deltas, and cold-restart offset resume against real WASM @electric-sql/pglite", async () => {
    const pgliteModPath = "../../supacloud-lite/node_modules/@electric-sql/pglite/dist/index.js";
    const pgliteMod = (await import(pgliteModPath)) as {
      PGlite: new () => PostgresShapeDriver & {
        waitReady: Promise<void>;
        close: () => Promise<void>;
      };
    };
    const pglite = new pgliteMod.PGlite();
    await pglite.waitReady;

    try {
      const adapter = new PostgresShapePersistenceAdapter<TaskRow>(pglite, {
        schemaName: "supacloud_sync",
      });

      const sockets: MockShapeSocket[] = [];
      const client = new SupaCloudSyncClient({
        managementApiUrl: "https://api.supacloud.local",
        realtimeUrl: "https://rt.supacloud.local",
        projectRef: "proj-pg-cache",
        getSubscriberJwt: () => "pg-user-jwt",
        webSocketFactory: (url) => {
          const ws = new MockShapeSocket(url);
          sockets.push(ws);
          return ws;
        },
      });

      // Boot 1: cold start (`offset = 0`), multi-chunk snapshot + post-snapshot live deltas
      const sub1 = await client.subscribeShapeStream<TaskRow>("tasks-shape", {
        persistence: adapter,
        chunkSize: 2,
      });
      expect(sockets[0]?.url).toContain("offset=0");

      // Chunk 0 (`has_more = true`): must NOT write partial snapshot to PGlite!
      sockets[0]!.push({
        event: "shape_snapshot",
        shape_key: "tasks-shape",
        mode: "initial",
        offset: 100,
        lsn: "0/16B3748",
        rls_role: "authenticated",
        chunk_index: 0,
        has_more: true,
        next_cursor: "c0",
        snapshot_id: "s0",
        row_count: 1,
        truncated: false,
        rows: [{ key: "t1", record: { id: "t1", title: "Alpha", org_id: "org-1" } }],
      });
      await sub1.store.flushPersistence();
      expect(await adapter.load("tasks-shape")).toBeNull();

      // Chunk 1 (`has_more = false`): atomically commits vectorized `unnest(...)` snapshot into PGlite
      sockets[0]!.push({
        event: "shape_snapshot",
        shape_key: "tasks-shape",
        mode: "initial",
        offset: 100,
        lsn: "0/16B3748",
        rls_role: "authenticated",
        chunk_index: 1,
        has_more: false,
        row_count: 1,
        truncated: false,
        rows: [{ key: "t2", record: { id: "t2", title: "Beta", org_id: "org-1" } }],
      });

      // Apply live UPDATE, INSERT, and ownership-eviction DELETE deltas
      sockets[0]!.push({
        event: "shape_change",
        change: {
          offset: 101,
          op: "update",
          key: "t1",
          record: { id: "t1", title: "Alpha v2", org_id: "org-1" },
          ts_ms: 10,
        },
      });
      sockets[0]!.push({
        event: "shape_change",
        change: {
          offset: 102,
          op: "insert",
          key: "t3",
          record: { id: "t3", title: "Gamma", org_id: "org-1" },
          ts_ms: 11,
        },
      });
      sockets[0]!.push({
        event: "shape_change",
        change: {
          offset: 103,
          op: "delete",
          key: "t2",
          record: {} as TaskRow,
          ts_ms: 12,
        },
      });
      sockets[0]!.push({
        event: "shape_up_to_date",
        shape_key: "tasks-shape",
        offset: 103,
        must_refetch: false,
      });
      await sub1.store.flushPersistence();
      sub1.close();

      // Boot 2: fresh store hydrated from WASM PGlite resumes WebSocket at `offset=103`!
      const restoredStore = await client.createPersistentShapeStore<TaskRow>(
        "tasks-shape",
        adapter,
      );
      expect(restoredStore.offset).toBe(103);
      expect(restoredStore.lsn).toBe("0/16B3748");
      expect(restoredStore.rlsRole).toBe("authenticated");
      expect(restoredStore.entries()).toEqual([
        ["t1", { id: "t1", title: "Alpha v2", org_id: "org-1" }],
        ["t3", { id: "t3", title: "Gamma", org_id: "org-1" }],
      ]);

      const sub2 = await client.subscribeShapeStream<TaskRow>("tasks-shape", {
        store: restoredStore,
      });
      expect(sockets[1]?.url).toContain("offset=103");

      // Expired offset recovery (`mode: "refetch"`) atomically purges stale PGlite rows!
      sockets[1]!.push({
        event: "shape_snapshot",
        shape_key: "tasks-shape",
        mode: "refetch",
        must_refetch: true,
        requested_offset: 103,
        offset: 250,
        lsn: "0/2200000",
        rls_role: "authenticated",
        chunk_index: 0,
        has_more: false,
        row_count: 1,
        truncated: false,
        rows: [{ key: "t9", record: { id: "t9", title: "Compacted", org_id: "org-1" } }],
      });
      await restoredStore.flushPersistence();
      sub2.close();

      const reloaded = await adapter.load("tasks-shape");
      expect(reloaded).toEqual({
        shapeKey: "tasks-shape",
        offset: 250,
        lsn: "0/2200000",
        rlsRole: "authenticated",
        rows: [{ key: "t9", record: { id: "t9", title: "Compacted", org_id: "org-1" } }],
      });

      await adapter.clear("tasks-shape");
      expect(await adapter.load("tasks-shape")).toBeNull();
    } finally {
      await pglite.close();
    }
  }, 20_000);

  test("IndexedDbShapePersistenceAdapter persists and resumes SupaCloudShapeStore in browser IndexedDB", async () => {
    const adapter = new IndexedDbShapePersistenceAdapter<TaskRow>({
      dbName: "test_shape_idb",
      indexedDB: createFakeIndexedDbFactory(),
    });

    const store1 = new SupaCloudShapeStore<TaskRow>();
    await store1.attachPersistence("browser-tasks", adapter);

    store1.applySnapshotPayload({
      mode: "initial",
      offset: 40,
      lsn: "0/8800",
      rls_role: "authenticated",
      row_count: 2,
      truncated: false,
      rows: [
        { key: "i1", record: { id: "i1", title: "IDB 1", org_id: "org-b" } },
        { key: "i2", record: { id: "i2", title: "IDB 2", org_id: "org-b" } },
      ],
    });
    store1.applyChange({
      offset: 41,
      op: "delete",
      key: "i1",
      record: {} as TaskRow,
      ts_ms: 50,
    });
    await store1.flushPersistence();

    const store2 = new SupaCloudShapeStore<TaskRow>();
    await store2.attachPersistence("browser-tasks", adapter);
    expect(store2.offset).toBe(41);
    expect(store2.lsn).toBe("0/8800");
    expect(store2.entries()).toEqual([
      ["i2", { id: "i2", title: "IDB 2", org_id: "org-b" }],
    ]);

    await adapter.clear("browser-tasks");
    expect(await adapter.load("browser-tasks")).toBeNull();
    await adapter.close();
  });

  test("dual-PGlite E2E: server RLS PostgreSQL + two subscriber PostgresShapePersistenceAdapters enforce multi-chunk initial snapshot, live ownership-transfer delete eviction, and zero resurrection across cold restarts", async () => {
    interface OwnedCompositeTaskRow extends Record<string, unknown> {
      org_id: string;
      seq_id: number;
      title: string;
      owner_id: string;
    }

    type EmbeddedPGlite = PostgresShapeDriver & {
      waitReady: Promise<void>;
      close: () => Promise<void>;
      exec: (sql: string) => Promise<unknown>;
    };

    const pgliteModPath = "../../supacloud-lite/node_modules/@electric-sql/pglite/dist/index.js";
    const pgliteMod = (await import(pgliteModPath)) as {
      PGlite: new () => EmbeddedPGlite;
    };

    const serverPg = new pgliteMod.PGlite();
    const aliceLocalPg = new pgliteMod.PGlite();
    const bobLocalPg = new pgliteMod.PGlite();
    await Promise.all([serverPg.waitReady, aliceLocalPg.waitReady, bobLocalPg.waitReady]);

    try {
      // 1. Bootstrap real PostgreSQL Row-Level Security schema on `serverPg`
      await serverPg.exec(`
        CREATE ROLE authenticated NOLOGIN NOINHERIT;
        GRANT USAGE ON SCHEMA public TO authenticated;
        CREATE TABLE public.org_tasks (
          org_id text NOT NULL,
          seq_id integer NOT NULL,
          title text NOT NULL,
          owner_id text NOT NULL,
          secret text NOT NULL DEFAULT 'classified',
          PRIMARY KEY (org_id, seq_id)
        );
        GRANT SELECT ON public.org_tasks TO authenticated;
        ALTER TABLE public.org_tasks ENABLE ROW LEVEL SECURITY;
        CREATE POLICY org_tasks_subscriber_rls ON public.org_tasks
          FOR SELECT TO authenticated
          USING (owner_id = current_setting('request.jwt.claim.sub', true));
      `);

      await serverPg.query(
        `INSERT INTO public.org_tasks (org_id, seq_id, title, owner_id, secret)
         VALUES
           ('org-1', 10, 'Alice 10', 'u-alice', 's10'),
           ('org-1', 20, 'Alice 20', 'u-alice', 's20'),
           ('org-1', 30, 'Alice 30', 'u-alice', 's30'),
           ('org-1', 40, 'Alice 40', 'u-alice', 's40'),
           ('org-1', 50, 'Alice 50', 'u-alice', 's50'),
           ('org-1', 60, 'Bob 60',   'u-bob',   's60'),
           ('org-1', 70, 'Bob 70',   'u-bob',   's70'),
           ('org-2', 99, 'Alice Other Org', 'u-alice', 's99')`,
      );

      // Helper executing a serialized transaction inside single-connection `serverPg`
      // under real PostgreSQL `SET LOCAL ROLE authenticated` Row-Level Security
      let serverPgQueue: Promise<void> = Promise.resolve();
      async function queryServerAsSubscriber<TRow extends Record<string, unknown>>(
        subscriberSub: string,
        sql: string,
        params: unknown[] = [],
      ): Promise<TRow[]> {
        const run = async (): Promise<TRow[]> => {
          await serverPg.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
          try {
            await serverPg.query(
              `SELECT set_config('request.jwt.claim.sub', $1, true),
                      set_config('request.jwt.claim.role', 'authenticated', true),
                      set_config('role', 'authenticated', true)`,
              [subscriberSub],
            );
            const res = await serverPg.query<TRow>(sql, params);
            await serverPg.query("COMMIT");
            return res.rows;
          } catch (err) {
            await serverPg.query("ROLLBACK").catch(() => undefined);
            throw err;
          }
        };
        const next = serverPgQueue.then(run, run);
        serverPgQueue = next.then(
          () => undefined,
          () => undefined,
        );
        return next;
      }

      // Wire-faithful Shape stream session tracking per-subscriber RLS `visibleKeys`
      interface ConnectedSession {
        sub: string;
        socket: MockShapeSocket;
        visibleKeys: Set<string>;
      }
      const liveSessions: ConnectedSession[] = [];
      let serverOffset = 50;
      const serverWalLog: Array<{
        offset: number;
        op: "insert" | "update" | "delete";
        key: string;
        record: OwnedCompositeTaskRow;
      }> = [];

      function parseTokenSub(apikey: string | null): string {
        if (apikey === "jwt-alice") return "u-alice";
        if (apikey === "jwt-bob") return "u-bob";
        throw new Error(`Invalid subscriber token: ${String(apikey)}`);
      }

      async function streamInitialOrBacklog(
        session: ConnectedSession,
        sinceOffset: number,
        chunkSize: number,
      ): Promise<void> {
        if (sinceOffset === 0) {
          const snapshotOffset = serverOffset;
          let afterOrg: string | null = null;
          let afterSeq: number | null = null;
          let chunkIdx = 0;

          while (true) {
            const fetched =
              afterOrg === null
                ? await queryServerAsSubscriber<OwnedCompositeTaskRow>(
                    session.sub,
                    `SELECT org_id, seq_id, title, owner_id
                     FROM public.org_tasks
                     WHERE org_id = 'org-1'
                     ORDER BY org_id ASC, seq_id ASC
                     LIMIT $1`,
                    [chunkSize + 1],
                  )
                : await queryServerAsSubscriber<OwnedCompositeTaskRow>(
                    session.sub,
                    `SELECT org_id, seq_id, title, owner_id
                     FROM public.org_tasks
                     WHERE org_id = 'org-1'
                       AND (org_id, seq_id) > ($1::text, $2::int4)
                     ORDER BY org_id ASC, seq_id ASC
                     LIMIT $3`,
                    [afterOrg, afterSeq, chunkSize + 1],
                  );

            const hasMore = fetched.length > chunkSize;
            const pageRows = fetched.slice(0, chunkSize).map((r) => {
              const key = `${r.org_id}:${r.seq_id}`;
              session.visibleKeys.add(key);
              return { key, record: r };
            });

            const lastRow = fetched[chunkSize - 1];
            if (hasMore && lastRow) {
              afterOrg = lastRow.org_id;
              afterSeq = Number(lastRow.seq_id);
            }

            session.socket.push({
              event: "shape_snapshot",
              shape_key: "org1-tasks",
              mode: "initial",
              offset: snapshotOffset,
              lsn: "0/5000",
              rls_role: "authenticated",
              chunk_index: chunkIdx,
              has_more: hasMore,
              ...(hasMore ? { next_cursor: `cur-${chunkIdx}`, snapshot_id: "snap-pg-1" } : {}),
              row_count: pageRows.length,
              truncated: false,
              rows: pageRows,
            });
            chunkIdx += 1;
            if (!hasMore) break;
          }

          session.socket.push({
            event: "shape_up_to_date",
            shape_key: "org1-tasks",
            offset: snapshotOffset,
            must_refetch: false,
          });
          return;
        }

        // Reconnect from persisted offset: replay deltas > sinceOffset without pre-snapshot
        // membership assumptions (so offline ownership-transfer UPDATEs emit synthetic delete
        // evictions), then seed `visibleKeys` for subsequent live fan-out!
        const pending = serverWalLog.filter((ev) => ev.offset > sinceOffset);
        for (const ev of pending) {
          await fanOutWalEventToSession(session, ev, false);
        }
        const currentVisible = await queryServerAsSubscriber<{ row_key: string }>(
          session.sub,
          `SELECT concat_ws(':', org_id, seq_id::text) AS row_key
           FROM public.org_tasks
           WHERE org_id = 'org-1'`,
        );
        for (const r of currentVisible) {
          session.visibleKeys.add(r.row_key);
        }
        session.socket.push({
          event: "shape_up_to_date",
          shape_key: "org1-tasks",
          offset: serverOffset,
          must_refetch: false,
        });
      }

      async function fanOutWalEventToSession(
        session: ConnectedSession,
        ev: {
          offset: number;
          op: "insert" | "update" | "delete";
          key: string;
          record: OwnedCompositeTaskRow;
        },
        seededFromSnapshot = true,
      ): Promise<void> {
        if (ev.op === "delete") {
          const wasTracked = session.visibleKeys.delete(ev.key);
          if (wasTracked || !seededFromSnapshot) {
            session.socket.push({
              event: "shape_change",
              change: {
                offset: ev.offset,
                op: "delete",
                key: ev.key,
                record: {} as OwnedCompositeTaskRow,
                ts_ms: Date.now(),
              },
            });
          }
          return;
        }

        // Real PostgreSQL RLS batched PK visibility probe (`ANY($1::text[])`)
        const probe = await queryServerAsSubscriber<{ row_key: string }>(
          session.sub,
          `SELECT concat_ws(':', org_id, seq_id::text) AS row_key
           FROM public.org_tasks
           WHERE org_id = 'org-1'
             AND concat_ws(':', org_id, seq_id::text) = ANY($1::text[])`,
          [[ev.key]],
        );
        const isNowVisible = probe.some((r) => r.row_key === ev.key);
        if (isNowVisible) {
          session.visibleKeys.add(ev.key);
          session.socket.push({
            event: "shape_change",
            change: {
              offset: ev.offset,
              op: ev.op,
              key: ev.key,
              record: ev.record,
              ts_ms: Date.now(),
            },
          });
        } else {
          const wasTracked = session.visibleKeys.delete(ev.key);
          const mayBeCachedOffline = !seededFromSnapshot && ev.op !== "insert";
          if (wasTracked || mayBeCachedOffline) {
            // Ownership-transfer RLS revocation -> emit synthetic `delete` eviction (`record: {}`)!
            session.socket.push({
              event: "shape_change",
              change: {
                offset: ev.offset,
                op: "delete",
                key: ev.key,
                record: {} as OwnedCompositeTaskRow,
                ts_ms: Date.now(),
              },
            });
          }
        }
      }

      async function applyServerDmlAndBroadcast(
        op: "insert" | "update" | "delete",
        orgId: string,
        seqId: number,
        title: string,
        ownerId: string,
      ): Promise<number> {
        if (op === "insert") {
          await serverPg.query(
            `INSERT INTO public.org_tasks (org_id, seq_id, title, owner_id, secret)
             VALUES ($1, $2, $3, $4, 'live-sec')`,
            [orgId, seqId, title, ownerId],
          );
        } else if (op === "update") {
          await serverPg.query(
            `UPDATE public.org_tasks
             SET title = $3, owner_id = $4
             WHERE org_id = $1 AND seq_id = $2`,
            [orgId, seqId, title, ownerId],
          );
        } else {
          await serverPg.query(
            `DELETE FROM public.org_tasks WHERE org_id = $1 AND seq_id = $2`,
            [orgId, seqId],
          );
        }

        if (orgId !== "org-1") return serverOffset;
        serverOffset += 1;
        const ev = {
          offset: serverOffset,
          op,
          key: `${orgId}:${seqId}`,
          record: { org_id: orgId, seq_id: seqId, title, owner_id: ownerId },
        };
        serverWalLog.push(ev);
        for (const sess of [...liveSessions]) {
          if (!sess.socket.closed) {
            await fanOutWalEventToSession(sess, ev);
          }
        }
        return serverOffset;
      }

      const pendingStreams: Array<Promise<void>> = [];
      const wsFactory = (rawUrl: string): MinimalShapeWebSocket => {
        const parsed = new URL(rawUrl);
        const sub = parseTokenSub(parsed.searchParams.get("apikey"));
        const sinceOffset = Number(parsed.searchParams.get("offset") ?? "0");
        const chunkSize = Number(parsed.searchParams.get("chunk_size") ?? "100");
        const sock = new MockShapeSocket(rawUrl);
        const session: ConnectedSession = { sub, socket: sock, visibleKeys: new Set() };
        liveSessions.push(session);
        pendingStreams.push(
          Promise.resolve().then(() => streamInitialOrBacklog(session, sinceOffset, chunkSize)),
        );
        return sock;
      };

      const aliceAdapter = new PostgresShapePersistenceAdapter<OwnedCompositeTaskRow>(
        aliceLocalPg,
      );
      const bobAdapter = new PostgresShapePersistenceAdapter<OwnedCompositeTaskRow>(bobLocalPg);

      const aliceClient = new SupaCloudSyncClient({
        managementApiUrl: "https://api.supacloud.local",
        realtimeUrl: "https://rt.supacloud.local",
        projectRef: "proj-dual-pg",
        getSubscriberJwt: () => "jwt-alice",
        webSocketFactory: wsFactory,
      });
      const bobClient = new SupaCloudSyncClient({
        managementApiUrl: "https://api.supacloud.local",
        realtimeUrl: "https://rt.supacloud.local",
        projectRef: "proj-dual-pg",
        getSubscriberJwt: () => "jwt-bob",
        webSocketFactory: wsFactory,
      });

      const aliceEvents: Array<ShapeStoreUpdateEvent<OwnedCompositeTaskRow>["kind"]> = [];
      const aliceSub = await aliceClient.subscribeShapeStream<OwnedCompositeTaskRow>(
        "org1-tasks",
        {
          persistence: aliceAdapter,
          chunkSize: 2,
          onUpdate: (ev) => aliceEvents.push(ev.kind),
        },
      );
      const bobSub = await bobClient.subscribeShapeStream<OwnedCompositeTaskRow>("org1-tasks", {
        persistence: bobAdapter,
        chunkSize: 2,
      });
      await Promise.all(pendingStreams.splice(0));
      await Promise.all([aliceSub.store.flushPersistence(), bobSub.store.flushPersistence()]);

      // Alice received 3 chunks (`[10,20]`, `[30,40]`, `[50]`) -> 2 staged + 1 atomic replace!
      expect(aliceEvents).toEqual([
        "snapshot_chunk_staged",
        "snapshot_chunk_staged",
        "snapshot_replaced",
        "up_to_date",
      ]);
      expect(aliceSub.store.entries().map(([k]) => k)).toEqual([
        "org-1:10",
        "org-1:20",
        "org-1:30",
        "org-1:40",
        "org-1:50",
      ]);
      expect(bobSub.store.entries().map(([k]) => k)).toEqual(["org-1:60", "org-1:70"]);

      // 2. Live ownership-transfer UPDATEs: transfer `org-1:20` and `org-1:40` from Alice -> Bob!
      await applyServerDmlAndBroadcast(
        "update",
        "org-1",
        20,
        "Transferred 20 to Bob",
        "u-bob",
      );
      await applyServerDmlAndBroadcast(
        "update",
        "org-1",
        40,
        "Transferred 40 to Bob",
        "u-bob",
      );
      // Also live INSERT for Bob (`org-1:80`) -> Alice must NOT receive it
      await applyServerDmlAndBroadcast("insert", "org-1", 80, "Bob Secret 80", "u-bob");

      await Promise.all([aliceSub.store.flushPersistence(), bobSub.store.flushPersistence()]);

      // Verify both in-memory store AND physical WASM PGlite `supacloud_sync.shape_rows`!
      expect(aliceSub.store.entries().map(([k]) => k)).toEqual([
        "org-1:10",
        "org-1:30",
        "org-1:50",
      ]);
      const aliceSqlRows = await aliceLocalPg.query<{ row_key: string }>(
        `SELECT row_key FROM "supacloud_sync".shape_rows WHERE shape_key = 'org1-tasks' ORDER BY row_ord ASC`,
      );
      expect(aliceSqlRows.rows.map((r) => r.row_key)).toEqual([
        "org-1:10",
        "org-1:30",
        "org-1:50",
      ]);

      const bobSqlRows = await bobLocalPg.query<{ row_key: string; record: OwnedCompositeTaskRow }>(
        `SELECT row_key, record FROM "supacloud_sync".shape_rows WHERE shape_key = 'org1-tasks' ORDER BY row_ord ASC`,
      );
      expect(bobSqlRows.rows.map((r) => r.row_key)).toEqual([
        "org-1:60",
        "org-1:70",
        "org-1:20",
        "org-1:40",
        "org-1:80",
      ]);
      expect(bobSub.store.get("org-1:20")?.title).toBe("Transferred 20 to Bob");

      // 3. Cold restart: close sockets, discard stores, perform an offline ownership transfer
      //    (`org-1:30` -> Bob while Alice is offline), then reconnect from WASM PGlite!
      const alicePersistedOffset = aliceSub.store.offset;
      expect(alicePersistedOffset).toBe(52);
      aliceSub.close();
      bobSub.close();

      await applyServerDmlAndBroadcast(
        "update",
        "org-1",
        30,
        "Offline Transferred 30 to Bob",
        "u-bob",
      );

      const aliceRestored = await aliceClient.createPersistentShapeStore<OwnedCompositeTaskRow>(
        "org1-tasks",
        aliceAdapter,
      );
      // Previously evicted `org-1:20` & `org-1:40` NEVER resurrect from WASM PGlite!
      expect(aliceRestored.offset).toBe(52);
      expect(aliceRestored.entries().map(([k]) => k)).toEqual([
        "org-1:10",
        "org-1:30",
        "org-1:50",
      ]);

      const aliceReconnectSub = await aliceClient.subscribeShapeStream<OwnedCompositeTaskRow>(
        "org1-tasks",
        { store: aliceRestored },
      );
      await Promise.all(pendingStreams.splice(0));
      await aliceRestored.flushPersistence();

      // Offline ownership-transfer `org-1:30` is immediately evicted upon reconnect backlog replay!
      expect(aliceRestored.offset).toBe(54);
      expect(aliceRestored.entries().map(([k]) => k)).toEqual(["org-1:10", "org-1:50"]);
      const aliceFinalLoaded = await aliceAdapter.load("org1-tasks");
      expect(aliceFinalLoaded?.rows.map((r) => r.key)).toEqual(["org-1:10", "org-1:50"]);
      expect(aliceFinalLoaded?.offset).toBe(54);

      aliceReconnectSub.close();
    } finally {
      await Promise.all([serverPg.close(), aliceLocalPg.close(), bobLocalPg.close()]);
    }
  }, 20_000);

  test("PostgresShapePersistenceAdapter handles multi-chunk must_refetch snapshot recovery, mid-recovery concurrent ownership-transfer delete buffering, syncShapeRealtime multi-page continuation, and full revocation to empty snapshot", async () => {
    const pgliteModPath = "../../supacloud-lite/node_modules/@electric-sql/pglite/dist/index.js";
    const pgliteMod = (await import(pgliteModPath)) as {
      PGlite: new () => PostgresShapeDriver & {
        waitReady: Promise<void>;
        close: () => Promise<void>;
      };
    };
    const pglite = new pgliteMod.PGlite();
    await pglite.waitReady;

    try {
      const adapter = new PostgresShapePersistenceAdapter<TaskRow>(pglite);

      // Seed local PGlite with stale pre-offline cache at `offset = 12` (`org-1:10` was revoked offline)
      await adapter.replaceSnapshot({
        shapeKey: "org1-tasks",
        offset: 12,
        lsn: "0/1200",
        rlsRole: "authenticated",
        rows: [
          { key: "org-1:10", record: { id: "10", title: "Revoked Offline", org_id: "org-1" } },
          { key: "org-1:30", record: { id: "30", title: "Keep Until 91", org_id: "org-1" } },
          { key: "org-1:50", record: { id: "50", title: "Keep 50", org_id: "org-1" } },
        ],
      });

      const sockets: MockShapeSocket[] = [];
      let pullScenario: "multi_page_refetch" | "empty_revocation" = "multi_page_refetch";
      const ackedCheckpoints: Array<{ client_id: string; shape_key: string; last_cursor: string }> =
        [];

      const client = new SupaCloudSyncClient({
        managementApiUrl: "https://api.supacloud.local",
        realtimeUrl: "https://rt.supacloud.local",
        projectRef: "proj-refetch-rls",
        capabilityToken: "cap-sync",
        getSubscriberJwt: () => "alice-jwt",
        webSocketFactory: (url) => {
          const ws = new MockShapeSocket(url);
          sockets.push(ws);
          return ws;
        },
        transport: async (input, init) => {
          const url = String(input);
          const body = init?.body
            ? (JSON.parse(String(init.body)) as Record<string, unknown>)
            : {};

          if (url.endsWith("/checkpoints")) {
            ackedCheckpoints.push(
              body as { client_id: string; shape_key: string; last_cursor: string },
            );
            return Response.json({ ok: true });
          }

          if (url.endsWith("/shapes/org1-tasks/pull")) {
            if (pullScenario === "empty_revocation") {
              return Response.json({
                shape_key: "org1-tasks",
                engine: "realtime",
                next_offset: 300,
                min_retained_offset: 290,
                must_refetch: true,
                recovered_via_snapshot: true,
                up_to_date: true,
                snapshot: {
                  mode: "refetch",
                  offset: 300,
                  lsn: "0/30000",
                  rls_role: "authenticated",
                  chunk_index: 0,
                  has_more: false,
                  row_count: 0,
                  truncated: false,
                  rows: [],
                },
                changes: [],
              });
            }

            // Multi-page `pullRealtime` exported-snapshot continuation (`3` chunks + post-snapshot eviction!)
            const cursor = body["snapshot_cursor"];
            const snapId = body["snapshot_id"];
            if (!cursor && !snapId) {
              return Response.json({
                shape_key: "org1-tasks",
                engine: "realtime",
                next_offset: 201,
                min_retained_offset: 180,
                must_refetch: true,
                up_to_date: false,
                snapshot: {
                  mode: "refetch",
                  offset: 200,
                  lsn: "0/20000",
                  rls_role: "authenticated",
                  chunk_index: 0,
                  has_more: true,
                  next_cursor: "rt-cur-1",
                  snapshot_id: "rt-snap-200",
                  row_count: 2,
                  truncated: true,
                  rows: [
                    {
                      key: "org-1:50",
                      record: { id: "50", title: "Task 50 v2", org_id: "org-1" },
                    },
                    {
                      key: "org-1:51",
                      record: { id: "51", title: "Task 51 Soon Evicted", org_id: "org-1" },
                    },
                  ],
                },
                changes: [],
              });
            }
            if (cursor === "rt-cur-1" && snapId === "rt-snap-200") {
              // Server `pull_shape_aligned` sets `chunk_index = 1` for continuation pages;
              // `syncShapeRealtime` normalizes chunk indices across 3+ pages!
              return Response.json({
                shape_key: "org1-tasks",
                engine: "realtime",
                next_offset: 201,
                min_retained_offset: 180,
                must_refetch: true,
                up_to_date: false,
                snapshot: {
                  mode: "refetch",
                  offset: 200,
                  lsn: "0/20000",
                  rls_role: "authenticated",
                  chunk_index: 1,
                  has_more: true,
                  next_cursor: "rt-cur-2",
                  snapshot_id: "rt-snap-200",
                  row_count: 1,
                  truncated: true,
                  rows: [
                    { key: "org-1:52", record: { id: "52", title: "Task 52", org_id: "org-1" } },
                  ],
                },
                changes: [],
              });
            }
            if (cursor === "rt-cur-2" && snapId === "rt-snap-200") {
              return Response.json({
                shape_key: "org1-tasks",
                engine: "realtime",
                next_offset: 201,
                min_retained_offset: 180,
                must_refetch: true,
                recovered_via_snapshot: true,
                up_to_date: true,
                snapshot: {
                  mode: "refetch",
                  offset: 200,
                  lsn: "0/20000",
                  rls_role: "authenticated",
                  chunk_index: 1,
                  has_more: false,
                  row_count: 1,
                  truncated: false,
                  rows: [
                    { key: "org-1:53", record: { id: "53", title: "Task 53", org_id: "org-1" } },
                  ],
                },
                changes: [
                  {
                    offset: 201,
                    op: "delete",
                    key: "org-1:51",
                    record: {} as TaskRow,
                    ts_ms: 900,
                  },
                ],
              });
            }
          }
          return Response.json({ ok: true });
        },
      });

      // Phase A: WebSocket reconnects from PGlite `offset = 12`, receives 3-chunk `mode: "refetch"`
      // WITH a concurrent mid-chunk ownership-transfer `delete` (`offset = 91` on `org-1:30`)!
      const sub = await client.subscribeShapeStream<TaskRow>("org1-tasks", {
        persistence: adapter,
        chunkSize: 2,
      });
      expect(sockets[0]?.url).toContain("offset=12");

      // Chunk 0 (`has_more = true`): PGlite MUST retain pre-recovery `offset = 12` rows untouched!
      sockets[0]!.push({
        event: "shape_snapshot",
        shape_key: "org1-tasks",
        mode: "refetch",
        must_refetch: true,
        requested_offset: 12,
        offset: 90,
        lsn: "0/9000",
        rls_role: "authenticated",
        chunk_index: 0,
        has_more: true,
        next_cursor: "ws-c1",
        snapshot_id: "ws-s90",
        row_count: 2,
        truncated: false,
        rows: [
          { key: "org-1:30", record: { id: "30", title: "Task 30", org_id: "org-1" } },
          { key: "org-1:50", record: { id: "50", title: "Task 50", org_id: "org-1" } },
        ],
      });
      await sub.store.flushPersistence();
      const midRecoveryDisk = await adapter.load("org1-tasks");
      expect(midRecoveryDisk?.offset).toBe(12);
      expect(midRecoveryDisk?.rows.map((r) => r.key)).toEqual([
        "org-1:10",
        "org-1:30",
        "org-1:50",
      ]);

      // Mid-recovery race: pre-snapshot delta (`offset = 89`) AND post-snapshot ownership-transfer
      // synthetic `delete` (`offset = 91`, evicting Chunk-0 row `org-1:30`) arrive BEFORE Chunk 2!
      sockets[0]!.push({
        event: "shape_change",
        change: {
          offset: 89,
          op: "insert",
          key: "org-1:stale89",
          record: { id: "89", title: "Pre-Snapshot", org_id: "org-1" },
          ts_ms: 500,
        },
      });
      sockets[0]!.push({
        event: "shape_change",
        change: {
          offset: 91,
          op: "delete",
          key: "org-1:30",
          record: {} as TaskRow,
          ts_ms: 501,
        },
      });

      // Chunk 1 (`has_more = true`) & Chunk 2 (`has_more = false`) + `shape_up_to_date`
      sockets[0]!.push({
        event: "shape_snapshot",
        shape_key: "org1-tasks",
        mode: "refetch",
        must_refetch: true,
        requested_offset: 12,
        offset: 90,
        lsn: "0/9000",
        rls_role: "authenticated",
        chunk_index: 1,
        has_more: true,
        next_cursor: "ws-c2",
        snapshot_id: "ws-s90",
        row_count: 2,
        truncated: false,
        rows: [
          { key: "org-1:51", record: { id: "51", title: "Task 51", org_id: "org-1" } },
          { key: "org-1:52", record: { id: "52", title: "Task 52", org_id: "org-1" } },
        ],
      });
      sockets[0]!.push({
        event: "shape_snapshot",
        shape_key: "org1-tasks",
        mode: "refetch",
        must_refetch: true,
        requested_offset: 12,
        offset: 90,
        lsn: "0/9000",
        rls_role: "authenticated",
        chunk_index: 2,
        has_more: false,
        row_count: 1,
        truncated: false,
        rows: [{ key: "org-1:53", record: { id: "53", title: "Task 53", org_id: "org-1" } }],
      });
      sockets[0]!.push({
        event: "shape_up_to_date",
        shape_key: "org1-tasks",
        offset: 91,
        must_refetch: false,
        recovered_via_snapshot: true,
      });
      await sub.store.flushPersistence();
      sub.close();

      expect(sub.store.recoveryCount).toBe(1);
      expect(sub.store.offset).toBe(91);
      expect(sub.store.entries().map(([k]) => k)).toEqual([
        "org-1:50",
        "org-1:51",
        "org-1:52",
        "org-1:53",
      ]);

      const afterWsRecovery = await adapter.load("org1-tasks");
      expect(afterWsRecovery?.offset).toBe(91);
      expect(afterWsRecovery?.rows.map((r) => r.key)).toEqual([
        "org-1:50",
        "org-1:51",
        "org-1:52",
        "org-1:53",
      ]);

      // Phase B: Cold-start store from PGlite (`offset = 91`) and run `syncShapeRealtime`
      // across 3 HTTP `pullRealtime` continuation chunks + post-snapshot ownership eviction (`org-1:51`)!
      const httpStore = await client.createPersistentShapeStore<TaskRow>("org1-tasks", adapter);
      expect(httpStore.offset).toBe(91);

      await client.syncShapeRealtime<TaskRow>("org1-tasks", httpStore, {
        pageSize: 2,
        clientId: "alice-workstation",
      });
      expect(httpStore.recoveryCount).toBe(1);
      expect(httpStore.offset).toBe(201);
      expect(httpStore.entries().map(([k]) => k)).toEqual([
        "org-1:50",
        "org-1:52",
        "org-1:53",
      ]);
      expect(ackedCheckpoints).toEqual([
        { client_id: "alice-workstation", shape_key: "org1-tasks", last_cursor: "201" },
      ]);
      expect((await adapter.load("org1-tasks"))?.rows.map((r) => r.key)).toEqual([
        "org-1:50",
        "org-1:52",
        "org-1:53",
      ]);

      // Phase C: All remaining Alice rows transferred away while offline -> `rows: []` refetch
      // cleanly wipes `supacloud_sync.shape_rows` to 0 rows while advancing `last_offset = 300`!
      pullScenario = "empty_revocation";
      await client.syncShapeRealtime<TaskRow>("org1-tasks", httpStore, { pageSize: 2 });
      expect(httpStore.recoveryCount).toBe(2);
      expect(httpStore.size).toBe(0);
      expect(httpStore.offset).toBe(300);

      const emptyPersisted = await adapter.load("org1-tasks");
      expect(emptyPersisted).toEqual({
        shapeKey: "org1-tasks",
        offset: 300,
        lsn: "0/30000",
        rlsRole: "authenticated",
        rows: [],
      });
    } finally {
      await pglite.close();
    }
  }, 20_000);

  test("PostgresShapePersistenceAdapter auto-heals WebSocket shape_offset_expired via multi-page HTTP snapshot while buffering concurrent live ownership-transfer delete evictions", async () => {
    const pgliteModPath = "../../supacloud-lite/node_modules/@electric-sql/pglite/dist/index.js";
    const pgliteMod = (await import(pgliteModPath)) as {
      PGlite: new () => PostgresShapeDriver & {
        waitReady: Promise<void>;
        close: () => Promise<void>;
      };
    };
    const pglite = new pgliteMod.PGlite();
    await pglite.waitReady;

    try {
      const adapter = new PostgresShapePersistenceAdapter<TaskRow>(pglite);
      await adapter.replaceSnapshot({
        shapeKey: "autoheal-tasks",
        offset: 15,
        lsn: "0/1500",
        rlsRole: "authenticated",
        rows: [
          {
            key: "stale-revoked",
            record: { id: "stale", title: "Revoked Offline", org_id: "org-1" },
          },
        ],
      });

      let notifyPage1Requested: (() => void) | null = null;
      const page1Requested = new Promise<void>((resolve) => {
        notifyPage1Requested = resolve;
      });
      let releasePage1Response: (() => void) | null = null;
      const page1Gate = new Promise<void>((resolve) => {
        releasePage1Response = resolve;
      });

      const sockets: MockShapeSocket[] = [];
      const checkpoints: Array<{ offset: number; lsn: string | null }> = [];
      let resolveCheckpointDone: (() => void) | null = null;
      const checkpointDone = new Promise<void>((resolve) => {
        resolveCheckpointDone = resolve;
      });

      const client = new SupaCloudSyncClient({
        managementApiUrl: "https://api.supacloud.local",
        realtimeUrl: "https://rt.supacloud.local",
        projectRef: "proj-autoheal",
        capabilityToken: "cap-ah",
        getSubscriberJwt: () => "alice-ah-jwt",
        webSocketFactory: (url) => {
          const ws = new MockShapeSocket(url);
          sockets.push(ws);
          return ws;
        },
        transport: async (input) => {
          const url = String(input);
          if (url.includes("/snapshot?") && !url.includes("cursor=")) {
            return Response.json({
              shape_key: "autoheal-tasks",
              next_offset: 120,
              up_to_date: false,
              snapshot: {
                mode: "initial",
                offset: 120,
                lsn: "0/ABC0",
                rls_role: "authenticated",
                row_count: 2,
                truncated: true,
                chunk_index: 0,
                has_more: true,
                next_cursor: "cur-ah-1",
                snapshot_id: "snap-ah-120",
                rows: [
                  { key: "ah-1", record: { id: "ah-1", title: "AutoHeal 1", org_id: "org-1" } },
                  { key: "ah-2", record: { id: "ah-2", title: "AutoHeal 2", org_id: "org-1" } },
                ],
              },
              changes: [],
            });
          }

          if (url.includes("cursor=cur-ah-1") && url.includes("snapshot_id=snap-ah-120")) {
            notifyPage1Requested?.();
            await page1Gate;
            return Response.json({
              shape_key: "autoheal-tasks",
              next_offset: 120,
              up_to_date: true,
              snapshot: {
                mode: "initial",
                offset: 120,
                lsn: "0/ABC0",
                rls_role: "authenticated",
                row_count: 1,
                truncated: false,
                chunk_index: 1,
                has_more: false,
                rows: [
                  { key: "ah-3", record: { id: "ah-3", title: "AutoHeal 3", org_id: "org-1" } },
                ],
              },
              changes: [],
            });
          }

          return Response.json({ ok: true });
        },
      });

      const sub = await client.subscribeShapeStream<TaskRow>("autoheal-tasks", {
        persistence: adapter,
        chunkSize: 2,
        onCheckpoint: (offset, lsn) => {
          checkpoints.push({ offset, lsn });
          resolveCheckpointDone?.();
        },
      });
      expect(sockets[0]?.url).toContain("offset=15");

      // Gateway reports `shape_offset_expired` (`15` < `min_retained_offset`), triggering async HTTP auto-heal
      sockets[0]!.push({
        event: "shape_offset_expired",
        shape_key: "autoheal-tasks",
        requested_offset: 15,
        next_offset: 120,
      });

      // Wait until HTTP Page 0 has been staged and HTTP Page 1 is genuinely suspended in flight!
      await page1Requested;

      // While HTTP Page 1 is suspended, a live WebSocket ownership-transfer synthetic `delete`
      // (`offset = 121`, evicting Page-0 row `ah-1`) arrives on the socket!
      sockets[0]!.push({
        event: "shape_change",
        change: {
          offset: 121,
          op: "delete",
          key: "ah-1",
          record: {} as TaskRow,
          ts_ms: 777,
        },
      });

      // Release HTTP Page 1 and wait for PGlite persistence + `onCheckpoint` completion
      releasePage1Response!();
      await checkpointDone;
      await sub.store.flushPersistence();
      sub.close();

      expect(sub.store.recoveryCount).toBe(1);
      expect(sub.store.offset).toBe(121);
      expect(sub.store.entries().map(([k]) => k)).toEqual(["ah-2", "ah-3"]);
      expect(checkpoints).toEqual([{ offset: 121, lsn: "0/ABC0" }]);

      const persisted = await adapter.load("autoheal-tasks");
      expect(persisted).toEqual({
        shapeKey: "autoheal-tasks",
        offset: 121,
        lsn: "0/ABC0",
        rlsRole: "authenticated",
        rows: [
          { key: "ah-2", record: { id: "ah-2", title: "AutoHeal 2", org_id: "org-1" } },
          { key: "ah-3", record: { id: "ah-3", title: "AutoHeal 3", org_id: "org-1" } },
        ],
      });
    } finally {
      await pglite.close();
    }
  }, 20_000);
});
