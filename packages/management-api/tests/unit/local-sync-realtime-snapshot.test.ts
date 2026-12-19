import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import type { Project } from "../../src/db";
import { createProjectSyncRoutes } from "../../src/routes/project-sync";
import {
  LocalSyncService,
  type RealtimeShapeGatewayAdapter,
  type RealtimeShapePullGatewayResponse,
} from "../../src/services/local-sync.service";
import { AppError } from "../../src/utils/errors";

function makeProject(ref = "proj-rt"): Project {
  return {
    id: `${ref}-id`,
    ref,
    organization_id: null,
    name: ref,
    db_name: `supa_${ref}`,
    db_user: `supa_${ref}`,
    db_password: "pw",
    jwt_secret: "jwt-secret",
    anon_key: "anon",
    service_role_key: "service",
    s3_bucket: "bucket",
    region: "local",
    status: "active",
    config: {},
    created_at: new Date("2026-01-01T00:00:00Z"),
    updated_at: new Date("2026-01-01T00:00:00Z"),
  };
}

describe("LocalSyncService & createProjectSyncRoutes Realtime Shape snapshot + RLS integration", () => {
  test("auto-registers cold gateway shape, forwards subscriber RLS JWT, drains exported snapshot pages, and flags cache_action", async () => {
    const shapes = new Map<string, Record<string, unknown>>();
    const mockDb = Object.assign(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const q = strings.join("?").replace(/\s+/g, " ").trim();
        if (q.startsWith("INSERT INTO project_sync_shapes")) {
          const [ref, key, schema, table, cols, cursorCol, delCol, filterCol, maxBatch] = values;
          const row = {
            project_ref: String(ref),
            shape_key: String(key),
            schema_name: String(schema),
            table_name: String(table),
            columns: JSON.parse(String(cols)),
            cursor_column: String(cursorCol),
            deleted_column: delCol,
            filter_column: filterCol,
            max_batch_size: Number(maxBatch),
            updated_at: "2026-01-01T00:00:00.000Z",
          };
          shapes.set(`${String(ref)}:${String(key)}`, row);
          return [row];
        }
        if (
          q.startsWith(
            "SELECT * FROM project_sync_shapes WHERE project_ref = ? AND shape_key =",
          )
        ) {
          const r = shapes.get(`${String(values[0])}:${String(values[1])}`);
          return r ? [r] : [];
        }
        return [];
      },
      { unsafe: async () => [] },
    ) as unknown as SQL;

    let registeredInGateway = false;
    const seenSubscriberJwts: Array<string | undefined> = [];

    const mockGateway: RealtimeShapeGatewayAdapter = {
      async registerShape(_ref, payload) {
        expect(payload.shape_key).toBe("org1-tasks");
        expect(payload.where_eq).toEqual({ org_id: "org-1" });
        registeredInGateway = true;
      },
      async pullShape(_ref, shapeKey, query): Promise<RealtimeShapePullGatewayResponse> {
        seenSubscriberJwts.push(query.subscriber_jwt);
        if (!registeredInGateway) {
          throw new AppError("Shape stream not found", 404, "NOT_FOUND");
        }
        if (query.offset === 1) {
          // Simulate expired cursor recovered automatically via LSN-aligned refetch snapshot
          return {
            shape_key: shapeKey,
            next_offset: 12,
            min_retained_offset: 10,
            must_refetch: true,
            up_to_date: true,
            snapshot: {
              mode: "refetch",
              offset: 11,
              lsn: "0/8800",
              rls_role: "authenticated",
              row_count: 1,
              truncated: false,
              chunk_index: 0,
              has_more: false,
              rows: [{ key: "10", record: { id: "10", title: "Refetched", updated_at: "t1" } }],
            },
            changes: [
              {
                offset: 12,
                op: "upsert",
                key: "11",
                record: { id: "11", title: "Post-Refetch", updated_at: "t2" },
                ts_ms: 50,
              },
            ],
          };
        }
        return {
          shape_key: shapeKey,
          next_offset: 13,
          up_to_date: true,
          changes: [
            {
              offset: 13,
              op: "upsert",
              key: "12",
              record: { id: "12", title: "Incremental", updated_at: "t3" },
              ts_ms: 60,
            },
          ],
        };
      },
      async snapshotShape(_ref, shapeKey, query): Promise<RealtimeShapePullGatewayResponse> {
        seenSubscriberJwts.push(query.subscriber_jwt);
        if (!registeredInGateway) {
          throw new AppError("Shape stream not found", 404, "NOT_FOUND");
        }
        if (!query.cursor) {
          return {
            shape_key: shapeKey,
            next_offset: 9,
            up_to_date: false,
            snapshot: {
              mode: "initial",
              offset: 8,
              lsn: "0/6000",
              rls_role: "authenticated",
              row_count: 2,
              truncated: true,
              chunk_index: 0,
              has_more: true,
              next_cursor: "c-page-1",
              snapshot_id: "snap-exp-1",
              rows: [
                { key: "1", record: { id: "1", title: "A1" } },
                { key: "2", record: { id: "2", title: "A2" } },
              ],
            },
            changes: [],
          };
        }
        return {
          shape_key: shapeKey,
          next_offset: 9,
          up_to_date: true,
          snapshot: {
            mode: "initial",
            offset: 8,
            lsn: "0/6000",
            rls_role: "authenticated",
            row_count: 1,
            truncated: false,
            chunk_index: 1,
            has_more: false,
            rows: [{ key: "3", record: { id: "3", title: "A3" } }],
          },
          changes: [
            {
              offset: 9,
              op: "upsert",
              key: "4",
              record: { id: "4", title: "Post-Snap" },
              ts_ms: 99,
            },
          ],
        };
      },
    };

    const svc = new LocalSyncService({
      db: mockDb,
      findProject: async (ref) => makeProject(ref),
      realtimeGateway: mockGateway,
    });

    await svc.upsertShape("proj-rt", "org1-tasks", {
      table_name: "tasks",
      columns: ["id", "title"],
      cursor_column: "updated_at",
      filter_column: "org_id",
    });

    // 1. Cold gateway 404 auto-registers and drains both snapshot pages (`chunks_fetched = 2`)
    const drained = await svc.drainRealtimeSnapshot("proj-rt", "org1-tasks", {
      filter_value: "org-1",
      page_size: 2,
      subscriber_jwt: "alice-jwt",
    });
    expect(registeredInGateway).toBe(true);
    expect(drained.chunks_fetched).toBe(2);
    expect(drained.offset).toBe(8);
    expect(drained.lsn).toBe("0/6000");
    expect(drained.rows.map((r) => r.key)).toEqual(["1", "2", "3"]);
    expect(drained.changes.map((c) => c.key)).toEqual(["4"]);

    // 2. HTTP routes: GET /snapshot & POST /pull (engine: "realtime") forward `x-subscriber-jwt`
    const routes = createProjectSyncRoutes({
      service: svc,
      requireProject: async () => undefined,
      governance: { guardExecution: async (_ref, _cap, fn) => await fn() },
    });

    const snapRes = await routes.handle(
      new Request(
        "http://localhost/v1/projects/proj-rt/sync/shapes/org1-tasks/snapshot?limit=2",
        {
          headers: { "x-subscriber-jwt": "Bearer alice-jwt" },
        },
      ),
    );
    expect(snapRes.status).toBe(200);
    const snapBody = (await snapRes.json()) as { cache_action: string };
    expect(snapBody.cache_action).toBe("stage_chunk");

    const refetchRes = await routes.handle(
      new Request("http://localhost/v1/projects/proj-rt/sync/shapes/org1-tasks/pull", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-subscriber-jwt": "alice-jwt",
        },
        body: JSON.stringify({ engine: "realtime", since_offset: 1 }),
      }),
    );
    expect(refetchRes.status).toBe(200);
    const refetchBody = (await refetchRes.json()) as {
      cache_action: string;
      recovered_via_snapshot: boolean;
      next_offset: number;
    };
    expect(refetchBody.cache_action).toBe("replace");
    expect(refetchBody.recovered_via_snapshot).toBe(true);
    expect(refetchBody.next_offset).toBe(12);

    const deltaRes = await routes.handle(
      new Request("http://localhost/v1/projects/proj-rt/sync/shapes/org1-tasks/pull", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-subscriber-jwt": "alice-jwt",
        },
        body: JSON.stringify({ engine: "realtime", since_offset: 12 }),
      }),
    );
    expect(deltaRes.status).toBe(200);
    const deltaBody = (await deltaRes.json()) as { cache_action: string };
    expect(deltaBody.cache_action).toBe("append");
    expect(seenSubscriberJwts.every((j) => j === "alice-jwt")).toBe(true);
  });
});
