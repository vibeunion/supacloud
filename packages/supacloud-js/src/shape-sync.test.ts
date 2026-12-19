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
  });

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
});
