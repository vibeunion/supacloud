import { createHmac } from "node:crypto";
import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import type { Project } from "../../src/db";
import { createProjectCrdtRoutes } from "../../src/routes/project-crdt";
import { createProjectRtcRoutes } from "../../src/routes/project-rtc";
import { createProjectSyncRoutes } from "../../src/routes/project-sync";
import { lookupGeoIp } from "../../src/services/edge-routing-primitives.service";
import { LocalSyncService } from "../../src/services/local-sync.service";
import { RealtimeCrdtService } from "../../src/services/realtime-crdt.service";
import { RtcBrokerService } from "../../src/services/rtc-broker.service";
import { buildSyntheticMmdbViaPlatformd, PlatformdMmdbReader } from "../../src/services/rust-platformd";
import { createPlatformCapability } from "../../src/utils/platform-capability";

function makeProject(ref = "proj-c", config: Record<string, unknown> = {}): Project {
  return {
    id: `${ref}-id`,
    ref,
    organization_id: null,
    name: ref,
    db_name: `supa_${ref}`,
    db_user: `supa_${ref}`,
    db_password: "pw",
    jwt_secret: "jwt",
    anon_key: "anon",
    service_role_key: "service",
    s3_bucket: "bucket",
    region: "local",
    status: "active",
    config,
    created_at: new Date("2026-01-01T00:00:00Z"),
    updated_at: new Date("2026-01-01T00:00:00Z"),
  };
}

describe("CRDT rooms, Local-First Sync, MMDB GeoIP & WebRTC/TURN Broker", () => {
  test("RealtimeCrdtService merges concurrent LWW writes, supports incremental pull, and compacts snapshots to Storage", async () => {
    const rooms = new Map<string, Record<string, unknown>>();
    const updates: Array<Record<string, unknown>> = [];
    const uploaded = new Map<string, Uint8Array>();

    const mockDb = Object.assign(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const q = strings.join("?").replace(/\s+/g, " ").trim();
        if (q.startsWith("SELECT * FROM project_crdt_rooms WHERE project_ref = ? AND room_id =")) {
          const r = rooms.get(`${String(values[0])}:${String(values[1])}`);
          return r ? [r] : [];
        }
        if (q.startsWith("INSERT INTO project_crdt_rooms")) {
          const [ref, roomId, mode, latestSeq, uncompacted, snapSeq, snapPayload] = values;
          const row = {
            project_ref: String(ref),
            room_id: String(roomId),
            mode: String(mode),
            latest_seq: Number(latestSeq),
            uncompacted_count: Number(uncompacted),
            snapshot_seq: Number(snapSeq),
            snapshot_payload: JSON.parse(String(snapPayload)),
            storage_bucket: null,
            storage_path: null,
            updated_at: "2026-01-01T00:00:00.000Z",
          };
          rooms.set(`${String(ref)}:${String(roomId)}`, row);
          return [row];
        }
        if (q.startsWith("INSERT INTO project_crdt_updates")) {
          const [ref, roomId, seq, clientId, clockMs, payload] = values;
          updates.push({
            project_ref: String(ref),
            room_id: String(roomId),
            seq: Number(seq),
            client_id: String(clientId),
            clock_ms: Number(clockMs),
            payload: JSON.parse(String(payload)),
            created_at: "2026-01-01T00:00:00.000Z",
          });
          return [];
        }
        if (q.startsWith("SELECT * FROM project_crdt_updates")) {
          const [ref, roomId, since] = values;
          return updates.filter(
            (u) => u["project_ref"] === String(ref) && u["room_id"] === String(roomId) && Number(u["seq"]) > Number(since),
          );
        }
        if (q.startsWith("DELETE FROM project_crdt_updates WHERE project_ref = ? AND room_id = ? AND seq <")) {
          const [ref, roomId, seq] = values;
          const removed: unknown[] = [];
          for (let i = updates.length - 1; i >= 0; i -= 1) {
            const u = updates[i]!;
            if (u["project_ref"] === String(ref) && u["room_id"] === String(roomId) && Number(u["seq"]) < Number(seq)) {
              removed.push(updates.splice(i, 1)[0]);
            }
          }
          return removed;
        }
        if (q.startsWith("UPDATE project_crdt_rooms SET snapshot_seq")) {
          const [bucket, path, ref, roomId] = values;
          const r = rooms.get(`${String(ref)}:${String(roomId)}`);
          if (r) {
            r["uncompacted_count"] = 0;
            r["storage_bucket"] = bucket;
            r["storage_path"] = path;
          }
          return r ? [r] : [];
        }
        return [];
      },
      { unsafe: async () => [] },
    ) as unknown as SQL;

    const svc = new RealtimeCrdtService({
      db: mockDb,
      findProject: async (ref) => makeProject(ref),
      uploadStorage: async (_r, b, p, d) => {
        uploaded.set(`${b}/${p}`, d);
        return true;
      },
    });

    // Newer clock wins over stale out-of-order clock write
    await svc.applyUpdate("proj-c", "doc-1", {
      client_id: "c1",
      operations: [{ key: "title", value: "New Title", clock_ms: 2000 }],
    });
    const r2 = await svc.applyUpdate("proj-c", "doc-1", {
      client_id: "c2",
      operations: [
        { key: "title", value: "Stale Title", clock_ms: 1500 },
        { key: "subtitle", value: "Added by c2", clock_ms: 1800 },
      ],
    });
    expect(r2.materialized).toEqual({ title: "New Title", subtitle: "Added by c2" });

    const delta = await svc.getRoomState("proj-c", "doc-1", 1);
    expect(delta.updates.length).toBe(1);

    const compacted = await svc.compactAndSnapshot("proj-c", "doc-1", {
      save_to_storage: { bucket: "snapshots", path: "doc-1.json" },
    });
    expect(compacted.pruned_updates).toBe(1);
    expect(compacted.storage?.uploaded).toBe(true);
    expect(uploaded.has("snapshots/doc-1.json")).toBe(true);

    const routes = createProjectCrdtRoutes({ service: svc, requireProject: async () => undefined });
    const getRes = await routes.handle(new Request("http://localhost/v1/projects/proj-c/crdt/rooms/doc-1"));
    expect(getRes.status).toBe(200);
  });

  test("LocalSyncService enforces safe SQL identifiers and serves snapshot + incremental cursor pulls", async () => {
    const shapes = new Map<string, Record<string, unknown>>();
    const checkpoints = new Map<string, Record<string, unknown>>();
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
        if (q.startsWith("SELECT * FROM project_sync_shapes WHERE project_ref = ? AND shape_key =")) {
          const r = shapes.get(`${String(values[0])}:${String(values[1])}`);
          return r ? [r] : [];
        }
        if (q.startsWith("INSERT INTO project_sync_checkpoints")) {
          const [ref, cid, key, cursor] = values;
          const row = { project_ref: ref, client_id: cid, shape_key: key, last_cursor: cursor, updated_at: "2026-01-01T00:00:00.000Z" };
          checkpoints.set(`${String(ref)}:${String(cid)}:${String(key)}`, row);
          return [row];
        }
        return [];
      },
      { unsafe: async () => [] },
    ) as unknown as SQL;

    const svc = new LocalSyncService({
      db: mockDb,
      findProject: async (ref) => makeProject(ref),
      queryTenantRows: async ({ sinceCursor }) => {
        const all = [
          { id: "1", updated_at: "2026-01-01T00:00:01Z", deleted_at: null },
          { id: "2", updated_at: "2026-01-01T00:00:02Z", deleted_at: "2026-01-01T00:00:02Z" },
        ];
        return sinceCursor ? all.filter((r) => r.updated_at > sinceCursor) : all;
      },
    });

    await expect(
      svc.upsertShape("proj-c", "bad", { table_name: "users; DROP TABLE", cursor_column: "id" }),
    ).rejects.toThrow("Invalid SQL identifier");

    await svc.upsertShape("proj-c", "tasks_v1", {
      table_name: "tasks",
      columns: ["id"],
      cursor_column: "updated_at",
      deleted_column: "deleted_at",
      filter_column: "org_id",
    });

    const snap = await svc.pullShape("proj-c", "tasks_v1", { filter_value: "org-1" });
    expect(snap.mode).toBe("snapshot");
    expect(snap.upserts.length).toBe(1);
    expect(snap.deletes.length).toBe(1);
    expect(snap.next_cursor).toBe("2026-01-01T00:00:02Z");

    const routes = createProjectSyncRoutes({ service: svc, requireProject: async () => undefined });
    const pullRes = await routes.handle(
      new Request("http://localhost/v1/projects/proj-c/sync/shapes/tasks_v1/pull", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ since_cursor: "2026-01-01T00:00:01Z" }),
      }),
    );
    expect(pullRes.status).toBe(200);
    const body = (await pullRes.json()) as { mode: string; deletes: unknown[] };
    expect(body.mode).toBe("delta");
    expect(body.deletes.length).toBe(1);
  });

  test("MmdbReader parses synthetic MMDB binary format and lookupGeoIp resolves MMDB entries with CIDR fallback", () => {
    const mmdbBuf = buildSyntheticMmdbViaPlatformd([
      {
        cidr: "198.41.0.0/24",
        data: {
          country: { iso_code: "KR" },
          city: { names: { en: "Seoul" } },
          autonomous_system_number: 4766,
          autonomous_system_organization: "KT Corp",
        },
      },
    ]);
    const reader = new PlatformdMmdbReader(mmdbBuf);
    const hit = lookupGeoIp("198.41.0.42", [], { mmdbReader: reader });
    expect(hit.country_code).toBe("KR");
    expect(hit.city).toBe("Seoul");
    expect(hit.asn).toBe("AS4766 KT Corp");

    // Falls back to built-in CIDRs when MMDB doesn't contain IP
    const fallback = lookupGeoIp("18.138.10.1", [], { mmdbReader: reader });
    expect(fallback.country_code).toBe("SG");
    reader.close();
  });

  test("RtcBrokerService issues coturn HMAC-SHA1 ICE credentials, LiveKit HS256 JWTs, and triggers STT ingest", async () => {
    const recordings: unknown[] = [];
    const submittedMedia: unknown[] = [];
    let projectConfig: Record<string, unknown> = {
      rtc: {
        enabled: true,
        turn_urls: ["turn:turn.supacloud.local:3478"],
        livekit_url: "wss://lk.supacloud.local",
        livekit_api_key: "lk-key-1",
      },
    };

    const mockDb = Object.assign(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const q = strings.join("?").replace(/\s+/g, " ").trim();
        if (q.startsWith("INSERT INTO project_rtc_recordings")) {
          recordings.push({ id: values[0], media_job_id: values[6] });
          return [];
        }
        return [];
      },
      { unsafe: async () => [] },
    ) as unknown as SQL;

    const svc = new RtcBrokerService({
      db: mockDb,
      findProject: async (ref) => makeProject(ref, projectConfig),
      updateProjectConfig: async (_ref, cfg) => {
        projectConfig = cfg;
        return makeProject("proj-c", cfg);
      },
      readSecret: async (_ref, name) => (name === "turn_shared_secret" ? "turn-sec" : "lk-secret"),
      hasSecret: async () => true,
      submitMediaJob: async (_ref, input) => {
        submittedMedia.push(input);
        return { id: "stt-job-99" };
      },
      now: () => 1_700_000_000_000,
    });

    const turn = await svc.issueTurnCredentials("proj-c", { user_id: "user-7", ttl_sec: 600 });
    expect(turn.username).toBe("1700000600:user-7");
    expect(turn.credential).toBe(createHmac("sha1", "turn-sec").update(turn.username).digest("base64"));

    const lk = await svc.issueRoomToken("proj-c", {
      room_name: "standup-1",
      participant_identity: "user-7",
      ttl_sec: 900,
    });
    const parts = lk.token.split(".");
    expect(parts.length).toBe(3);
    const claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
    expect(claims["iss"]).toBe("lk-key-1");
    expect(claims["video"]).toMatchObject({ roomJoin: true, room: "standup-1" });

    const rec = await svc.ingestRecording("proj-c", {
      room_name: "standup-1",
      bucket: "recordings",
      path: "standup-1.ogg",
      search_collection: "meetings",
    });
    expect(rec.media_job_id).toBe("stt-job-99");
    expect(submittedMedia.length).toBe(1);

    const secret = "rtc-cap-secret";
    const cap = createPlatformCapability(secret, {
      projectRef: "proj-c",
      subject: "fn-1",
      scopes: ["rtc"],
      ttlMs: 60_000,
    });
    const routes = createProjectRtcRoutes({
      service: svc,
      capabilitySecret: secret,
      requireProject: async () => ({ status: 401, body: { error: "nope" } }),
    });
    const res = await routes.handle(
      new Request("http://localhost/v1/projects/proj-c/rtc/tokens", {
        method: "POST",
        headers: { "content-type": "application/json", "x-supacloud-capability": cap },
        body: JSON.stringify({ room_name: "standup-1", participant_identity: "user-7" }),
      }),
    );
    expect(res.status).toBe(200);
  });
});
