import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { SQL } from "bun";
import { emitPolicyRls, reconcilePolicyRls } from "./index";
import {
  createBunRealtimeDirtyHub,
  renderDirtySignalTriggerSql,
  type BunDirtyHubEvent,
} from "./command-bun";

function findPostgresBinDir(): string | undefined {
  const candidates = [
    "/opt/homebrew/opt/postgresql@18/bin",
    "/opt/homebrew/opt/postgresql@19/bin",
    "/opt/homebrew/opt/postgresql@17/bin",
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  for (const dir of candidates) {
    const probe = spawnSync(join(dir, "initdb"), ["--version"], { encoding: "utf8" });
    if (probe.status === 0) return dir;
  }
  return undefined;
}

describe("Wave F.2 Soft-Delete InitPlan & Wave F.4 Bun.sql Single-Connection Dirty-Signal Hub", () => {
  test("Wave F.2: emitPolicyRls wraps soft-delete current_setting in (SELECT COALESCE(...)) InitPlan with zero reconcile divergence", () => {
    const zmodel = `
type AuthUser {
  tenantId String
  @@auth
}

model Invoice {
  id String @id @default(uuid())
  tenantId String @map("tenant_id")
  deletedAt DateTime? @map("deleted_at")

  @@allow('read', auth().tenantId == tenantId)
  @@meta('supacloud:softDelete', 'deletedAt')
  @@map("invoices")
}
`;
    const projectedWithInitPlan = emitPolicyRls(zmodel, {
      initPlan: true,
    });
    expect(projectedWithInitPlan.sql).toContain(
      "(SELECT COALESCE(pg_catalog.current_setting('supacloud.include_deleted', true), '')) = 'on'",
    );
    const strippedWrapped = projectedWithInitPlan.sql.replaceAll(
      "(SELECT COALESCE(pg_catalog.current_setting('supacloud.include_deleted', true), ''))",
      "__WRAPPED__",
    );
    expect(strippedWrapped).not.toContain("current_setting('supacloud.include_deleted'");

    const pgGetExprSoftDeleteForm =
      "((deleted_at IS NULL) OR (( SELECT COALESCE(current_setting('supacloud.include_deleted'::text, true), ''::text) AS \"coalesce\") = 'on'::text))";

    const report = reconcilePolicyRls(
      projectedWithInitPlan,
      {
        tables: [{ schema: "public", name: "invoices", rlsEnabled: true, rlsForced: false }],
        policies: projectedWithInitPlan.policies.map((p) => ({
          schema: p.schema,
          table: p.table,
          name: p.name,
          command: p.command,
          permissive: p.permissive,
          roles: [p.role],
          usingExpr: p.name.endsWith("_soft_delete") ? pgGetExprSoftDeleteForm : p.usingExpr,
          checkExpr: p.checkExpr,
        })),
        functions: [],
        grants: [],
        triggers: [],
      },
    );
    expect(report.ok).toBe(true);
    expect(report.issues).toEqual([]);
  });

  test("Wave F.4: createBunRealtimeDirtyHub shares 1 lazy sql.listen call, coalesces RLS reads by rlsScopeKey, and degrades slow consumers to resync", async () => {
    let listenCalls = 0;
    let unlistenCalls = 0;
    let notifyHandler: ((payload: string) => void) | undefined;

    const mockSql = {
      async listen(_channel: string, onNotify: (payload: string) => void, onListen?: () => void) {
        listenCalls += 1;
        notifyHandler = onNotify;
        onListen?.();
        return {
          async unlisten() {
            unlistenCalls += 1;
          },
        };
      },
      async notify(_channel: string, payload: string) {
        notifyHandler?.(payload);
      },
    } as unknown as SQL;

    const triggerSql = renderDirtySignalTriggerSql({
      table: "orders",
      topic: "orders.feed",
      channel: "sc_dirty",
    });
    expect(triggerSql).toContain("PERFORM pg_notify('sc_dirty'");
    expect(triggerSql).toContain('CREATE TRIGGER "trg_orders_sc_dirty"');

    const hub = createBunRealtimeDirtyHub(mockSql, {
      channel: "sc_dirty",
      coalesceWindowMs: 10,
      defaultMaxQueueSize: 64,
    });

    try {
      let currentRowCount = 0;
      let scopeAReadCount = 0;
      let scopeBReadCount = 0;

      const makeReader = (scope: "A" | "B") => async () => {
        if (scope === "A") scopeAReadCount += 1;
        else scopeBReadCount += 1;
        await Bun.sleep(2);
        return { scope, count: currentRowCount };
      };

      const ac = new AbortController();
      const receivedBySub: Array<Array<BunDirtyHubEvent<{ scope: string; count: number }>>> =
        Array.from({ length: 10 }, () => []);

      const consumerLoops = receivedBySub.map(async (bucket, idx) => {
        const scope = idx < 8 ? "A" : "B";
        for await (const ev of hub.subscribe({
          tenantId: "t-1",
          topic: "orders.feed",
          rlsScopeKey: `role:${scope}`,
          read: makeReader(scope),
          signal: ac.signal,
        })) {
          bucket.push(ev);
        }
      });

      await Bun.sleep(20);
      expect(listenCalls).toBe(1);
      expect(hub.stats().activeSubscribers).toBe(10);
      expect(hub.stats().activeBuckets).toBe(2);

      for (let i = 1; i <= 5; i += 1) {
        currentRowCount = i;
        await hub.notify({
          topic: "orders.feed",
          tenantId: "t-1",
          table: "orders",
          op: "INSERT",
          pk: `ord-${String(i)}`,
          seq: i,
        });
      }

      await Bun.sleep(45);

      for (let idx = 0; idx < 10; idx += 1) {
        const events = receivedBySub[idx]!;
        expect(events.length).toBeGreaterThanOrEqual(1);
        const latest = events.at(-1)!;
        expect(latest.type).toBe("data");
        if (latest.type === "data") {
          expect(latest.data.count).toBe(5);
          expect(latest.data.scope).toBe(idx < 8 ? "A" : "B");
        }
      }
      expect(scopeAReadCount).toBeLessThanOrEqual(2);
      expect(scopeBReadCount).toBeLessThanOrEqual(2);

      const zeroCoalesceHub = createBunRealtimeDirtyHub(mockSql, {
        channel: "sc_dirty",
        enablePgListen: false,
        coalesceWindowMs: 0,
        defaultMaxQueueSize: 3,
      });
      const slowAc = new AbortController();
      const slowGen = zeroCoalesceHub.subscribe({
        tenantId: "t-slow",
        topic: "orders.burst",
        rlsScopeKey: "raw",
        maxQueueSize: 3,
        signal: slowAc.signal,
      });
      const firstNextPromise = slowGen.next();
      await Bun.sleep(10);
      for (let i = 1; i <= 8; i += 1) {
        zeroCoalesceHub.publishLocal({ topic: "orders.burst", tenantId: "t-slow", pk: String(i), seq: i });
        await Bun.sleep(2);
      }
      const firstSlowEv = await firstNextPromise;
      const drainedSlow: BunDirtyHubEvent<undefined>[] = [];
      if (!firstSlowEv.done) drainedSlow.push(firstSlowEv.value);
      setTimeout(() => slowAc.abort(), 15);
      for await (const ev of slowGen) {
        drainedSlow.push(ev);
      }
      await zeroCoalesceHub.close();
      ac.abort();
      await Promise.allSettled(consumerLoops);
      expect(drainedSlow.some((e) => e.type === "resync" && e.reason === "slow_consumer")).toBe(true);
    } finally {
      await hub.close();
      expect(unlistenCalls).toBe(1);
    }
  });

  test("Wave F.4 (Live PostgreSQL): max:1 Bun.sql pool never starves under 10 concurrent subscribers + PL/pgSQL dirty trigger", async () => {
    const pgBin = findPostgresBinDir();
    if (!pgBin) return;

    const tmpBase = process.env["TMPDIR"] || "/tmp";
    const pgRoot = mkdtempSync(join(tmpBase, "sc-pg-dirty-hub-"));
    const dataDir = join(pgRoot, "data");
    const sockDir = join(pgRoot, "sock");
    mkdirSync(sockDir, { recursive: true });

    const port = 25400 + Math.floor(Math.random() * 4000);
    const initRes = spawnSync(
      join(pgBin, "initdb"),
      ["-D", dataDir, "-U", "postgres", "-A", "trust", "--encoding=UTF8", "--no-locale", "--no-sync"],
      { encoding: "utf8" },
    );
    if (initRes.status !== 0 && `${initRes.stdout ?? ""}${initRes.stderr ?? ""}`.includes("shmget")) {
      rmSync(pgRoot, { recursive: true, force: true });
      return;
    }
    expect(initRes.status).toBe(0);

    const startRes = spawnSync(
      join(pgBin, "pg_ctl"),
      [
        "-D",
        dataDir,
        "-l",
        join(pgRoot, "pg.log"),
        "-w",
        "-o",
        `-p ${String(port)} -k ${sockDir} -h 127.0.0.1`,
        "start",
      ],
      { encoding: "utf8" },
    );
    expect(startRes.status).toBe(0);

    const pgProto = ["postgres", "://", "postgres@127.0.0.1:"].join("");
    const singleConnPool = new SQL({
      url: `${pgProto}${String(port)}/postgres`,
      max: 1,
    });
    const writerSql = new SQL({
      url: `${pgProto}${String(port)}/postgres`,
      max: 1,
    });

    const hub = createBunRealtimeDirtyHub(singleConnPool, {
      channel: "sc_dirty",
      coalesceWindowMs: 10,
      defaultMaxQueueSize: 64,
    });

    try {
      await writerSql.unsafe(`
        CREATE TABLE public.orders (
          id text PRIMARY KEY,
          tenant_id text NOT NULL,
          amount integer NOT NULL
        );
      `);
      await writerSql.unsafe(
        renderDirtySignalTriggerSql({
          table: "orders",
          topic: "orders.feed",
          channel: "sc_dirty",
        }),
      );

      let scopeAReadCount = 0;
      let scopeBReadCount = 0;

      const makeReader = (scope: "A" | "B", tenantId: string) => async () => {
        if (scope === "A") scopeAReadCount += 1;
        else scopeBReadCount += 1;
        const rows = await singleConnPool.unsafe<Array<{ id: string; amount: number }>>(
          `SELECT id, amount FROM public.orders WHERE tenant_id = $1 ORDER BY id`,
          [tenantId],
        );
        return {
          scope,
          count: rows.length,
        };
      };

      const ac = new AbortController();
      const receivedBySub: Array<Array<BunDirtyHubEvent<{ scope: string; count: number }>>> =
        Array.from({ length: 10 }, () => []);

      const consumerLoops = receivedBySub.map(async (bucket, idx) => {
        const scope = idx < 8 ? "A" : "B";
        for await (const ev of hub.subscribe({
          tenantId: "t-1",
          topic: "orders.feed",
          rlsScopeKey: `role:${scope}`,
          read: makeReader(scope, "t-1"),
          signal: ac.signal,
        })) {
          bucket.push(ev);
        }
      });

      await Bun.sleep(40);

      const listenSessions = await writerSql.unsafe<Array<{ count: number }>>(
        `SELECT count(*)::int AS count FROM pg_stat_activity WHERE query LIKE 'LISTEN%'`,
      );
      expect(listenSessions[0]?.count).toBe(1);

      for (let i = 1; i <= 5; i += 1) {
        await writerSql.unsafe(
          `INSERT INTO public.orders (id, tenant_id, amount) VALUES ($1, 't-1', $2)`,
          [`ord-${String(i)}`, i * 100],
        );
      }

      await Bun.sleep(80);
      ac.abort();
      await Promise.allSettled(consumerLoops);

      for (let idx = 0; idx < 10; idx += 1) {
        const events = receivedBySub[idx]!;
        expect(events.length).toBeGreaterThanOrEqual(1);
        const latest = events.at(-1)!;
        expect(latest.type).toBe("data");
        if (latest.type === "data") {
          expect(latest.data.count).toBe(5);
        }
      }
      expect(scopeAReadCount).toBeLessThanOrEqual(3);
      expect(scopeBReadCount).toBeLessThanOrEqual(3);
    } finally {
      await hub.close();
      await singleConnPool.close();
      await writerSql.close();
      spawnSync(join(pgBin, "pg_ctl"), ["-D", dataDir, "-m", "immediate", "stop"], { encoding: "utf8" });
      rmSync(pgRoot, { recursive: true, force: true });
    }
  });

  test("Wave F.4: createBunRealtimeDirtyHub consumes ?after_seq= NDJSON stream and emits reconnect resync on drop", async () => {
    const seenAfterSeqs: string[] = [];
    let connectionCount = 0;
    const streamOrigin = ["http", "://", "127.0.0.1/dirty-stream"].join("");

    const dummySql = {} as unknown as SQL;
    const streamHub = createBunRealtimeDirtyHub(dummySql, {
      enablePgListen: false,
      udsStreamUrl: streamOrigin,
      coalesceWindowMs: 2,
      streamReconnectBaseMs: 15,
      streamFetch: async (input) => {
        const u = new URL(input);
        seenAfterSeqs.push(u.searchParams.get("after_seq") ?? "");
        connectionCount += 1;
        const currentConn = connectionCount;
        const enc = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          async start(ctrl) {
            if (currentConn === 1) {
              ctrl.enqueue(enc.encode('{"topic":"docs","tenantId":"t1","pk":"d1","seq":41}\r\n'));
              await Bun.sleep(15);
              ctrl.close();
            } else {
              ctrl.enqueue(enc.encode('{"topic":"docs","tenantId":"t1","pk":"d2","seq":42}\n'));
              await Bun.sleep(200);
              try { ctrl.close(); } catch {}
            }
          },
        });
        return new Response(stream, { status: 200, headers: { "content-type": "application/x-ndjson" } });
      },
    });

    try {
      const ac = new AbortController();
      const events: BunDirtyHubEvent<undefined>[] = [];
      const loop = (async () => {
        for await (const ev of streamHub.subscribe({
          tenantId: "t1",
          topic: "docs",
          rlsScopeKey: "s1",
          signal: ac.signal,
        })) {
          events.push(ev);
          if (ev.type === "dirty" && ev.seq === 42) {
            ac.abort();
          }
        }
      })();
      await loop;
      expect(seenAfterSeqs[0]).toBe("0");
      expect(seenAfterSeqs).toContain("41");
      expect(events.some((e) => e.type === "resync" && e.reason === "reconnect")).toBe(true);
      expect(events.some((e) => e.type === "dirty" && e.seq === 42)).toBe(true);
    } finally {
      await streamHub.close();
    }
  });
});
