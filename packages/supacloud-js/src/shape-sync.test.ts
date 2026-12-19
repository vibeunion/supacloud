import { describe, expect, test } from "bun:test";
import type { MinimalShapeWebSocket, ShapeStoreUpdateEvent } from "./sync.js";
import { SupaCloudShapeStore, SupaCloudSyncClient } from "./sync.js";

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
});
