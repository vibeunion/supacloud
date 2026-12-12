import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { sharedRuntimeCapacityGaps, type TenantCapacityBudget } from "@supacloud/delivery/tenant-capacity";
import { WorkerPool } from "./worker-pool";

const pools: WorkerPool[] = [];
afterEach(async () => {
  for (const pool of pools.splice(0)) await pool.shutdown();
});

function budget(overrides: Partial<TenantCapacityBudget> = {}): TenantCapacityBudget {
  return {
    cpu: 4,
    memoryMiB: 4096,
    connections: 20,
    queue: 1,
    storageBytes: 1_000_000,
    functionConcurrency: 1,
    ...overrides,
  };
}

test("a noisy tenant is capped while the other tenant still runs", async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), "supacloud-noisy-"));
  const functionPath = join(projectRoot, "fn.ts");
  const orderPath = join(projectRoot, "order.txt");
  const releasePath = join(projectRoot, "release.txt");
  await Bun.write(orderPath, "");
  await Bun.write(functionPath, `
    export default {
      async fetch(request) {
        const label = new URL(request.url).pathname.slice(1);
        const previous = await Bun.file(process.env.ORDER_FILE).text();
        await Bun.write(process.env.ORDER_FILE, previous + label + "\\n");
        if (label === "a0") {
          while (!(await Bun.file(process.env.RELEASE_FILE).exists())) await Bun.sleep(10);
        }
        return new Response(label);
      }
    }
  `);
  const pool = new WorkerPool({
    size: 2,
    requestTimeout: 8_000,
    tenantCapacity: projectRef => projectRef === "project-a" || projectRef === "project-b" ? budget() : null,
  });
  pools.push(pool);
  const dispatch = (projectRef: string, label: string, requestId: string) => pool.dispatch({
    functionId: `${projectRef}_fn`,
    projectRef,
    functionPath,
    projectRoot,
    env: { ORDER_FILE: orderPath, RELEASE_FILE: releasePath },
    request: new Request(`http://edge.local/${label}`, { headers: { "x-request-id": requestId } }),
  });

  try {
    const waitForOrder = async (label: string) => {
      const started = Date.now();
      while (Date.now() - started < 4_000) {
        const text = await Bun.file(orderPath).text();
        if (text.split("\n").includes(label)) return;
        await Bun.sleep(10);
      }
      throw new Error(`order did not include ${label}: ${JSON.stringify(await Bun.file(orderPath).text())}`);
    };
    const first = dispatch("project-a", "a0", "req-a0");
    await waitForOrder("a0");
    const queued = dispatch("project-a", "a1", "req-a1");
    const rejected = await dispatch("project-a", "a2", "req-a2");
    const quiet = dispatch("project-b", "b0", "req-b0");
    await waitForOrder("b0");
    await Bun.write(releasePath, "go");
    expect(rejected.status).toBe(429);
    expect(rejected.headers.get("x-request-id")).toBe("req-a2");
    expect(rejected.headers.get("x-supacloud-project-ref")).toBe("project-a");
    expect(await rejected.json()).toMatchObject({
      code: "TENANT_CAPACITY_EXCEEDED",
      projectRef: "project-a",
      dimension: "functionConcurrency",
    });
    const quietResponse = await quiet;
    expect(quietResponse.status).toBe(200);
    expect(await quietResponse.text()).toBe("b0");
    const [firstResponse, queuedResponse] = await Promise.all([first, queued]);
    await firstResponse.body?.cancel();
    await queuedResponse.body?.cancel();
    const order = (await Bun.file(orderPath).text()).trim().split("\n");
    expect(order).toEqual(["a0", "b0", "a1"]);
    expect(pool.snapshotMetrics("noisy").noisy_total_tenant_capacity_rejected).toBe(1);
    expect(sharedRuntimeCapacityGaps.map(gap => gap.dimension)).toEqual(["cpu", "connections", "storageBytes"]);
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
});

function percentile(samples: readonly number[], quantile: number): number {
  if (samples.length === 0) throw new Error("Cannot compute percentile of empty sample set");
  const sorted = [...samples].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(quantile * sorted.length) - 1));
  return sorted[index]!;
}

test("sustained noisy-neighbor burst overload keeps quiet-tenant availability at 100% and p95 tail latency within SLO", async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), "supacloud-noisy-slo-"));
  const noisyFnPath = join(projectRoot, "noisy.ts");
  const quietFnPath = join(projectRoot, "quiet.ts");
  await Bun.write(noisyFnPath, `
    export default {
      async fetch() {
        await Bun.sleep(75);
        return new Response("noisy-ok");
      }
    }
  `);
  await Bun.write(quietFnPath, `
    export default {
      async fetch(request) {
        return new Response(request.headers.get("x-request-id") ?? "quiet-ok");
      }
    }
  `);

  const pool = new WorkerPool({
    size: 3,
    requestTimeout: 8_000,
    tenantCapacity: (projectRef) => {
      if (projectRef === "project-noisy") return budget({ functionConcurrency: 1, queue: 2 });
      if (projectRef === "project-quiet") return budget({ functionConcurrency: 2, queue: 8 });
      return null;
    },
  });
  pools.push(pool);

  const invokeQuiet = async (index: number): Promise<{ status: number; body: string; latencyMs: number }> => {
    const requestId = `quiet-${index}`;
    const started = performance.now();
    const response = await pool.dispatch({
      functionId: "project-quiet_fn",
      projectRef: "project-quiet",
      functionPath: quietFnPath,
      projectRoot,
      env: {},
      request: new Request(`http://edge.local/quiet/${index}`, {
        headers: { "x-request-id": requestId },
      }),
    });
    const body = await response.text();
    return { status: response.status, body, latencyMs: performance.now() - started };
  };

  try {
    const warmup = await Promise.all([invokeQuiet(-1), invokeQuiet(-2), invokeQuiet(-3)]);
    for (const item of warmup) expect(item.status).toBe(200);
    const warmBaselineMs = Math.max(1, percentile(warmup.map((item) => item.latencyMs), 0.5));

    const noisyWave = Promise.all(Array.from({ length: 30 }, async (_, index) => {
      const requestId = `noisy-${index}`;
      const response = await pool.dispatch({
        functionId: "project-noisy_fn",
        projectRef: "project-noisy",
        functionPath: noisyFnPath,
        projectRoot,
        env: {},
        request: new Request(`http://edge.local/noisy/${index}`, {
          headers: { "x-request-id": requestId },
        }),
      });
      await response.body?.cancel();
      return {
        status: response.status,
        requestId: response.headers.get("x-request-id"),
        projectHeader: response.headers.get("x-supacloud-project-ref"),
      };
    }));

    const quietSamples: Array<{ status: number; body: string; latencyMs: number }> = [];
    for (let i = 0; i < 20; i++) {
      const pair = await Promise.all([invokeQuiet(i * 2), invokeQuiet(i * 2 + 1)]);
      quietSamples.push(...pair);
      if (i < 5) await Bun.sleep(5);
    }

    const noisyResults = await noisyWave;
    const noisyRejected = noisyResults.filter((item) => item.status === 429);
    expect(noisyRejected.length).toBeGreaterThanOrEqual(20);
    for (const rejected of noisyRejected) {
      expect(rejected.projectHeader).toBe("project-noisy");
      expect(rejected.requestId).toMatch(/^noisy-\d+$/u);
    }

    expect(quietSamples.every((sample) => sample.status === 200)).toBe(true);
    const latencies = quietSamples.map((sample) => sample.latencyMs);
    const p50Ms = percentile(latencies, 0.5);
    const p95Ms = percentile(latencies, 0.95);
    const p95SloBudgetMs = Math.min(120, Math.max(60, warmBaselineMs * 6));
    expect(p50Ms).toBeLessThan(60);
    expect(p95Ms).toBeLessThanOrEqual(p95SloBudgetMs);
    expect(pool.snapshotMetrics("noisy_slo").noisy_slo_total_tenant_capacity_rejected)
      .toBe(noisyRejected.length);
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
});
