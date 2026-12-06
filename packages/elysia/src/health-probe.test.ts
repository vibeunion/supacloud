import { expect, test } from "bun:test";
import { createHealthProbePlugin } from "./health-probe";

const sampleGraph = {
  livePath: "/health/live",
  readyPath: "/health/ready",
  indicators: [
    { id: "database:primary", kind: "database", resourceName: "primary", critical: true, timeoutMs: 40 },
    { id: "bucket:media", kind: "bucket", resourceName: "media", critical: false, timeoutMs: 40 },
  ],
} as const;

test("createHealthProbePlugin serves live 200 and distinguishes ok, degraded, and critical 503 unhealthy states", async () => {
  const appOk = createHealthProbePlugin({
    graph: sampleGraph,
    probes: {
      "database:primary": async () => true,
      "bucket:media": async () => "connected",
    },
  });

  const liveRes = await appOk.handle(new Request("http://localhost/health/live"));
  expect(liveRes.status).toBe(200);
  const liveJson = (await liveRes.json()) as { status: string };
  expect(liveJson.status).toBe("ok");

  const readyOk = await appOk.handle(new Request("http://localhost/health/ready"));
  expect(readyOk.status).toBe(200);
  const readyOkJson = (await readyOk.json()) as { status: string; checks: Array<{ id: string; status: string }> };
  expect(readyOkJson.status).toBe("ok");

  // Non-critical failure returns 200 degraded
  const appDegraded = createHealthProbePlugin({
    graph: sampleGraph,
    probes: {
      "database:primary": async () => true,
      "bucket:media": async () => {
        throw new Error("bucket timeout");
      },
    },
  });
  const readyDegraded = await appDegraded.handle(new Request("http://localhost/health/ready"));
  expect(readyDegraded.status).toBe(200);
  const readyDegradedJson = (await readyDegraded.json()) as { status: string; checks: Array<{ id: string; status: string }> };
  expect(readyDegradedJson.status).toBe("degraded");
  expect(readyDegradedJson.checks.find((c) => c.id === "bucket:media")?.status).toBe("down");

  // Critical timeout + unbound probe returns 503 unhealthy
  const appUnhealthy = createHealthProbePlugin({
    graph: sampleGraph,
    probes: {
      "database:primary": () => new Promise((r) => setTimeout(() => r(true), 200)),
    },
  });
  const readyFail = await appUnhealthy.handle(new Request("http://localhost/health/ready"));
  expect(readyFail.status).toBe(503);
  const readyFailJson = (await readyFail.json()) as { status: string; checks: Array<{ id: string; status: string }> };
  expect(readyFailJson.status).toBe("unhealthy");
  expect(readyFailJson.checks.find((c) => c.id === "database:primary")?.status).toBe("timeout");
  expect(readyFailJson.checks.find((c) => c.id === "bucket:media")?.status).toBe("unbound");

  // Graceful drain returns 503 draining on ready while live stays 200
  let draining = false;
  const drainApp = createHealthProbePlugin({
    graph: sampleGraph,
    probes: {
      "database:primary": async () => true,
      "bucket:media": async () => true,
    },
    isDraining: () => draining,
  });
  expect((await drainApp.handle(new Request("http://localhost/health/ready"))).status).toBe(200);
  draining = true;
  expect((await drainApp.handle(new Request("http://localhost/health/live"))).status).toBe(200);
  const drainingReady = await drainApp.handle(new Request("http://localhost/health/ready"));
  expect(drainingReady.status).toBe(503);
  const drainJson = (await drainingReady.json()) as { status: string; checks: unknown[] };
  expect(drainJson.status).toBe("draining");
  expect(drainJson.checks).toEqual([]);
});
