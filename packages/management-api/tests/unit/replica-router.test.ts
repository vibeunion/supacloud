// @supacloud-test-isolate
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Elysia } from "elysia";
import {
  clearReplicaRouterStateForTests,
  normalizeReadRoutingPolicy,
  recordProjectWrite,
  selectReadTarget,
  setReplicaTelemetryLoaderForTests,
} from "../../src/services/replica-router";
import {
  sdkProxyInternals,
  sdkProxyRoutes,
  setSdkProxyFetchForTests,
  setSdkProxySqlForTests,
} from "../../src/routes/sdk-proxy";

const spies: Array<{ mockRestore(): void }> = [];

afterEach(() => {
  clearReplicaRouterStateForTests();
  setReplicaTelemetryLoaderForTests(null);
  setSdkProxyFetchForTests();
  setSdkProxySqlForTests();
  for (const spy of spies.splice(0)) spy.mockRestore();
});

describe("Read-Replica Routing & RYOW", () => {
  test("selects lowest-lag matching-region replica and falls back on high lag or RYOW", () => {
    const policy = normalizeReadRoutingPolicy({
      read_routing: {
        enabled: true,
        max_replay_lag_ms: 150,
        ryow_window_ms: 5000,
        preferred_region: "ap-east-1",
      },
    });
    const replicas = [
      { id: "r1", ip: "10.0.1.10", region: "us-east-1", status: "active" as const, created_at: "", updated_at: "" },
      { id: "r2", ip: "10.0.1.11", region: "ap-east-1", status: "active" as const, created_at: "", updated_at: "" },
      { id: "r3", ip: "10.0.1.12", region: "ap-east-1", status: "active" as const, created_at: "", updated_at: "" },
    ];
    const now = Date.parse("2026-12-06T10:00:00.000Z");

    const geoMatch = selectReadTarget({
      projectRef: "proj_rr",
      policy,
      replicas,
      liveReplication: {
        available: true,
        replicas: [
          { application_name: "r1", client_addr: "10.0.1.10", state: "streaming", sync_state: "async", write_lag_ms: 5, flush_lag_ms: 5, replay_lag_ms: 10, sent_lsn: "0/1", replay_lsn: "0/1", replay_lag_bytes: 0 },
          { application_name: "r2", client_addr: "10.0.1.11", state: "streaming", sync_state: "async", write_lag_ms: 10, flush_lag_ms: 12, replay_lag_ms: 45, sent_lsn: "0/1", replay_lsn: "0/1", replay_lag_bytes: 0 },
          { application_name: "r3", client_addr: "10.0.1.12", state: "streaming", sync_state: "async", write_lag_ms: 80, flush_lag_ms: 100, replay_lag_ms: 400, sent_lsn: "0/1", replay_lsn: "0/1", replay_lag_bytes: 0 },
        ],
      },
      actorKey: "actor-1",
      nowMs: now,
    });
    expect(geoMatch).toMatchObject({ target: "replica", host: "10.0.1.11", region: "ap-east-1", reason: "geo_nearest" });

    // Record write for actor-1 -> RYOW forces primary within ryow_window_ms
    recordProjectWrite("proj_rr", "actor-1", now + 1000);
    const ryowDecision = selectReadTarget({
      projectRef: "proj_rr",
      policy,
      replicas,
      liveReplication: {
        available: true,
        replicas: [
          { application_name: "r2", client_addr: "10.0.1.11", state: "streaming", sync_state: "async", write_lag_ms: 10, flush_lag_ms: 12, replay_lag_ms: 45, sent_lsn: "0/1", replay_lsn: "0/1", replay_lag_bytes: 0 },
        ],
      },
      actorKey: "actor-1",
      nowMs: now + 2000,
    });
    expect(ryowDecision).toMatchObject({ target: "primary", reason: "ryow_window" });

    // Strong consistency header always forces primary
    const strong = selectReadTarget({
      projectRef: "proj_rr",
      policy,
      replicas,
      liveReplication: { available: true, replicas: [] },
      consistencyHeader: "strong",
      nowMs: now + 10_000,
    });
    expect(strong).toMatchObject({ target: "primary", reason: "primary_requested" });
  });

  test("sdk-proxy routes GET to replica, falls back to primary on 503, and enforces RYOW after POST", async () => {
    spies.push(spyOn(sdkProxyInternals, "resolveProjectRefFromApiKey").mockResolvedValue("proj_rr"));
    spies.push(spyOn(sdkProxyInternals, "resolveProjectApiKey").mockResolvedValue(null));

    setSdkProxySqlForTests(async () => [{
      config: {
        gotrue_port: 7410,
        postrust_port: 7411,
        read_replicas: [
          { id: "r2", ip: "10.0.1.11", region: "ap-east-1", status: "active" },
        ],
        read_routing: { enabled: true, max_replay_lag_ms: 300, ryow_window_ms: 5000, preferred_region: "ap-east-1" },
      },
    }]);

    setReplicaTelemetryLoaderForTests(async () => ({
      available: true,
      replicas: [
        { application_name: "r2", client_addr: "10.0.1.11", state: "streaming", sync_state: "async", write_lag_ms: 10, flush_lag_ms: 12, replay_lag_ms: 40, sent_lsn: "0/1", replay_lsn: "0/1", replay_lag_bytes: 0 },
      ],
    }));

    const targets: string[] = [];
    let failReplica = false;
    setSdkProxyFetchForTests((async (input) => {
      const target = String(input);
      targets.push(target);
      if (failReplica && target.includes("10.0.1.11")) {
        return new Response("down", { status: 503 });
      }
      return Response.json({ ok: true });
    }) as typeof fetch);

    const app = new Elysia().use(sdkProxyRoutes);

    // 1. Initial GET hits replica
    const getRes = await app.handle(new Request("http://localhost/rest/v1/items", {
      headers: { apikey: "fixture", authorization: "Bearer user-a" },
    }));
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("x-supacloud-db-route")).toContain("replica:ap-east-1");
    expect(targets.at(-1)).toStartWith("http://10.0.1.11:7411/items");

    // 2. Replica 503 triggers transparent fallback to primary
    failReplica = true;
    const fallbackRes = await app.handle(new Request("http://localhost/rest/v1/items", {
      headers: { apikey: "fixture", authorization: "Bearer user-a" },
    }));
    expect(fallbackRes.status).toBe(200);
    expect(fallbackRes.headers.get("x-supacloud-db-route")).toBe("primary; reason=replica_fallback");
    expect(targets.slice(-2)).toEqual([
      "http://10.0.1.11:7411/items",
      "http://127.0.0.1:7411/items",
    ]);
    failReplica = false;

    // 3. POST write hits primary and triggers RYOW window on immediate follow-up GET
    const postRes = await app.handle(new Request("http://localhost/rest/v1/items", {
      method: "POST",
      headers: { apikey: "fixture", authorization: "Bearer user-a", "content-type": "application/json" },
      body: JSON.stringify({ name: "item-1" }),
    }));
    expect(postRes.status).toBe(200);
    expect(postRes.headers.get("x-supacloud-db-route")).toBe("primary; reason=write");

    const afterWriteGet = await app.handle(new Request("http://localhost/rest/v1/items", {
      headers: { apikey: "fixture", authorization: "Bearer user-a" },
    }));
    expect(afterWriteGet.status).toBe(200);
    expect(afterWriteGet.headers.get("x-supacloud-db-route")).toBe("primary; reason=ryow_window");
    expect(targets.at(-1)).toBe("http://127.0.0.1:7411/items");
  });
});
