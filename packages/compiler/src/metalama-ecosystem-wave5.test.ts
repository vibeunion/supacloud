import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  AspectExecutionError,
  type AspectContext,
} from "../../app/src/aspect";
import {
  CACHE_LOCK_MANAGER,
  CACHING_PROFILES,
  READ_CACHE_STORE,
  createCachingProfileRegistry,
  createInMemoryCacheLockManager,
  createInMemoryReadCacheStore,
  createReadCacheAspect,
  profileReadCacheAspect,
  type CacheLockHandle,
  type CacheLockManager,
} from "../../app/src/aspects";
import { renderAspectHtmlReport } from "./aspect-html-report";
import { runDeclarativeAspectTest } from "./aspect-snapshot-harness";
import { compileProject } from "./compile";
import { checkGovernanceRatchet } from "./governance-ratchet";
import { clearRustAstEngineCache, disposeRustAstWorker } from "./rust-ast-engine";
import {
  createSarifReport,
  createSarifReportWithFixes,
  serializeSarifReport,
} from "./sarif-report";
import {
  compileStructuredTelemetryModule,
  type StructuredLogManifest,
  type StructuredMetricSample,
  type StructuredMetricSink,
} from "./structured-telemetry-aot";
import { scanProductionSource } from "./type-safety";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  delete process.env["SUPACLOUD_DISABLE_RUST_AST"];
  clearRustAstEngineCache();
  disposeRustAstWorker();
});

afterAll(async () => {
  for (const dir of tempDirs) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function scaffoldProject(prefix: string): Promise<{ dir: string; srcDir: string; outDir: string }> {
  const dir = await makeTempDir(prefix);
  const srcDir = join(dir, "src");
  const outDir = join(dir, "generated");
  const appPkgDir = resolve(import.meta.dir, "../../app");
  await mkdir(join(dir, "node_modules", "@supacloud"), { recursive: true });
  await symlink(appPkgDir, join(dir, "node_modules", "@supacloud", "app"));
  await mkdir(srcDir, { recursive: true });
  await writeFile(
    join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ESNext",
        lib: ["ESNext", "DOM"],
        module: "ESNext",
        moduleResolution: "bundler",
        strict: true,
        experimentalDecorators: true,
        skipLibCheck: true,
      },
      include: ["src/**/*.ts", "generated/**/*.ts"],
    }),
  );
  return { dir, srcDir, outDir };
}

function makeRouteContext(name: string, input: unknown = { id: "item-1" }): AspectContext {
  return {
    kind: "route",
    name,
    input,
    requestContext: { tenantId: "t-acme", principalId: "u-1" },
    target: {
      kind: "route",
      name,
      module: "CatalogModule",
      moduleTags: [],
      httpMethod: "GET",
      routePath: "/catalog/items",
    },
  };
}

describe("Metalama Ecosystem & Roslyn NetAnalyzers Wave 5 — Final Closing Convergence", () => {
  test("Feature 1a (Metalama.Patterns.Caching CachingProfile runtime): profile cascade, isEnabled=false bypass, slidingExpirationSeconds, isOverloaded SWR backoff, and distributed lock timeout (throw / bypass / serve-stale + double-checked lock)", async () => {
    let clockMs = 1_000_000;
    const store = createInMemoryReadCacheStore(() => clockMs);
    const profiles = createCachingProfileRegistry({
      disabledProfile: { isEnabled: false, ttlSeconds: 60 },
      slidingCatalog: {
        ttlSeconds: 10,
        slidingExpirationSeconds: 10,
      },
      swrBackpressure: {
        ttlSeconds: 5,
        staleWhileRevalidateSeconds: 30,
      },
      strictDistributedLock: {
        ttlSeconds: 30,
        acquireLockTimeoutMs: 15,
        onLockTimeout: "throw",
      },
      bypassDistributedLock: {
        ttlSeconds: 30,
        acquireLockTimeoutMs: 15,
        onLockTimeout: "bypass",
      },
      staleDistributedLock: {
        ttlSeconds: 5,
        staleWhileRevalidateSeconds: 30,
        acquireLockTimeoutMs: 15,
        onLockTimeout: "serve-stale",
      },
    });

    // 1. isEnabled: false bypasses cache completely
    let disabledCalls = 0;
    const disabledAspect = createReadCacheAspect({
      store,
      profile: "disabledProfile",
      profiles,
      now: () => clockMs,
    });
    expect(await disabledAspect(makeRouteContext("listDisabled"), async () => ({ seq: ++disabledCalls }))).toEqual({
      seq: 1,
    });
    expect(await disabledAspect(makeRouteContext("listDisabled"), async () => ({ seq: ++disabledCalls }))).toEqual({
      seq: 2,
    });

    // 2. SlidingExpiration refreshes idle TTL on each hit (t=0 store 10s, t=7s hit -> extends to t=17s, t=14s still hits!)
    let slidingCalls = 0;
    const slidingAspect = createReadCacheAspect({
      store,
      profile: "slidingCatalog",
      profiles,
      now: () => clockMs,
    });
    expect(await slidingAspect(makeRouteContext("getSliding"), async () => ({ v: ++slidingCalls }))).toEqual({ v: 1 });
    clockMs += 7_000;
    expect(await slidingAspect(makeRouteContext("getSliding"), async () => ({ v: ++slidingCalls }))).toEqual({ v: 1 });
    clockMs += 7_000; // 14s after initial write (> 10s absolute TTL), still fresh due to sliding hit at +7s!
    expect(await slidingAspect(makeRouteContext("getSliding"), async () => ({ v: ++slidingCalls }))).toEqual({ v: 1 });
    clockMs += 11_000; // 11s idle (> 10s sliding window) -> evicts and reloads
    expect(await slidingAspect(makeRouteContext("getSliding"), async () => ({ v: ++slidingCalls }))).toEqual({ v: 2 });

    // 3. Background queue overload backoff (`IsBackgroundTaskQueueOverloaded`): skips background SWR refresh when overloaded
    let overloaded = true;
    let bgRefreshes = 0;
    const pendingBg: Promise<unknown>[] = [];
    const swrAspect = createReadCacheAspect({
      store,
      profile: "swrBackpressure",
      profiles,
      now: () => clockMs,
      isOverloaded: () => overloaded,
      revalidate: async () => {
        bgRefreshes += 1;
        return { version: "fresh-v2" };
      },
      waitUntil: (p) => pendingBg.push(p),
    });
    expect(await swrAspect(makeRouteContext("getSwr"), async () => ({ version: "initial-v1" }))).toEqual({
      version: "initial-v1",
    });
    clockMs += 6_000; // Enter stale SWR window
    expect(await swrAspect(makeRouteContext("getSwr"), async () => ({ version: "fg-unused" }))).toEqual({
      version: "initial-v1",
    });
    expect(bgRefreshes).toBe(0); // Skipped because overloaded === true!

    overloaded = false;
    expect(await swrAspect(makeRouteContext("getSwr"), async () => ({ version: "fg-unused" }))).toEqual({
      version: "initial-v1",
    });
    await Promise.all(pendingBg);
    expect(bgRefreshes).toBe(1);
    expect(await swrAspect(makeRouteContext("getSwr"), async () => ({ version: "fg-unused" }))).toEqual({
      version: "fresh-v2",
    });

    // 4. Distributed stampede lock timeout (`throw`, `bypass`, `serve-stale`, and double-checked lock coalescing)
    const lockManager = createInMemoryCacheLockManager();
    let releaseLeader!: () => void;
    const leaderGate = new Promise<void>((res) => {
      releaseLeader = res;
    });

    const strictLockAspect = createReadCacheAspect({
      store,
      profile: "strictDistributedLock",
      profiles,
      lockManager,
      now: () => clockMs,
    });
    const leaderPromise = strictLockAspect(makeRouteContext("lockedThrow"), async () => {
      await leaderGate;
      return { leader: true };
    });
    await expect(
      strictLockAspect(makeRouteContext("lockedThrow"), async () => ({ follower: true })),
    ).rejects.toMatchObject({
      name: "AspectExecutionError",
      code: "ASPECT_CACHE_LOCK_TIMEOUT",
    } satisfies Partial<AspectExecutionError>);
    releaseLeader();
    expect(await leaderPromise).toEqual({ leader: true });

    // Double-checked cache read when follower acquires lock before timeout
    let releaseFastLeader!: () => void;
    const fastLeaderGate = new Promise<void>((res) => {
      releaseFastLeader = res;
    });
    let coalescedExecutions = 0;
    const coalescedAspect = createReadCacheAspect({
      store,
      ttlSeconds: 30,
      acquireLockTimeoutMs: 500,
      lockManager,
      now: () => clockMs,
    });
    const p1 = coalescedAspect(makeRouteContext("doubleChecked"), async () => {
      coalescedExecutions += 1;
      await fastLeaderGate;
      return { computedOnce: 42 };
    });
    const p2 = coalescedAspect(makeRouteContext("doubleChecked"), async () => {
      coalescedExecutions += 1;
      return { computedTwice: 99 };
    });
    setTimeout(() => releaseFastLeader(), 5);
    expect(await Promise.all([p1, p2])).toEqual([{ computedOnce: 42 }, { computedOnce: 42 }]);
    expect(coalescedExecutions).toBe(1);

    // Timeout `bypass` and `serve-stale` using a simulated contended distributed lock manager
    const contendedLock: CacheLockManager = {
      async tryAcquire(_key: string, _timeoutMs: number): Promise<CacheLockHandle | null> {
        return null;
      },
    };
    const bypassAspect = createReadCacheAspect({
      store,
      profile: "bypassDistributedLock",
      profiles,
      lockManager: contendedLock,
      now: () => clockMs,
    });
    expect(await bypassAspect(makeRouteContext("lockedBypass"), async () => ({ bypassed: true }))).toEqual({
      bypassed: true,
    });

    // Populate initial entry with normal lock, advance into stale window, then contend lock -> serve-stale returns stale!
    const seedStaleAspect = createReadCacheAspect({
      store,
      profile: "staleDistributedLock",
      profiles,
      namespace: "route:lockedStale",
      now: () => clockMs,
    });
    expect(await seedStaleAspect(makeRouteContext("lockedStale"), async () => ({ staleGen: 1 }))).toEqual({
      staleGen: 1,
    });
    clockMs += 6_000;
    const contendedStaleAspect = createReadCacheAspect({
      store,
      profile: "staleDistributedLock",
      profiles,
      namespace: "route:lockedStale",
      lockManager: contendedLock,
      now: () => clockMs,
    });
    expect(await contendedStaleAspect(makeRouteContext("lockedStale"), async () => ({ staleGen: 2 }))).toEqual({
      staleGen: 1,
    });
  });

  test("Feature 1b (SC4056 + profileReadCacheAspect + SC4230 ratchet): validates cacheGovernance.profiles, compiles profileReadCacheAspect DI bindings, and blocks profile downgrade via SC4230", async () => {
    const { srcDir, outDir } = await scaffoldProject("sc-wave5-cache-gov-");
    await writeFile(
      join(srcDir, "app.module.ts"),
      `
import {
  CACHE_LOCK_MANAGER,
  CACHING_PROFILES,
  Controller,
  Get,
  Module,
  READ_CACHE_STORE,
  createCachingProfileRegistry,
  createInMemoryCacheLockManager,
  profileReadCacheAspect,
} from "@supacloud/app";
import { createInMemoryReadCacheStore } from "@supacloud/app/aspects";

@Controller("/catalog")
export class CatalogController {
  @Get("/valid", {
    permission: "catalog:read",
    aspects: [profileReadCacheAspect({ profile: "tenantCatalog" })],
  })
  validList() {
    return { items: [] };
  }

  @Get("/typo", {
    permission: "catalog:read",
    aspects: [profileReadCacheAspect({ profile: "tenantCatalg" })],
  })
  typoList() {
    return { items: [] };
  }

  @Get("/leak", {
    permission: "catalog:read",
    aspects: [profileReadCacheAspect({ profile: "publicLanding" })],
  })
  leakedPublicProfileOnProtectedRoute() {
    return { items: [] };
  }
}

@Module({
  name: "app",
  controllers: [CatalogController],
  providers: [
    { provide: READ_CACHE_STORE, useFactory: () => createInMemoryReadCacheStore() },
    {
      provide: CACHING_PROFILES,
      useValue: createCachingProfileRegistry({
        tenantCatalog: { ttlSeconds: 120, varyBy: "tenant" },
      }),
    },
    { provide: CACHE_LOCK_MANAGER, useFactory: () => createInMemoryCacheLockManager() },
  ],
})
export class AppModule {}
`,
    );

    const invalidRes = await compileProject({
      rootDir: srcDir,
      outDir,
      requireRouteContracts: false,
      cacheGovernance: {
        profiles: {
          tenantCatalog: { ttlSeconds: 120, slidingExpirationSeconds: 45, varyBy: "tenant" },
          publicLanding: { ttlSeconds: 300, varyBy: "public" },
        },
      },
    });
    const sc4056 = invalidRes.diagnostics.filter((d) => d.errorCode === "SC4056");
    expect(sc4056.length).toBe(2);
    expect(sc4056.some((d) => d.message.includes('undeclared cache profile "tenantCatalg"') && d.message.includes('Did you mean "tenantCatalog"?'))).toBe(true);
    expect(sc4056.some((d) => d.message.includes('inherits varyBy: "public" from cache profile "publicLanding"'))).toBe(true);

    // Fix routes and compile cleanly -> verify compile-time profile folding & static DI wiring
    await writeFile(
      join(srcDir, "app.module.ts"),
      `
import {
  CACHE_LOCK_MANAGER,
  CACHING_PROFILES,
  Controller,
  Get,
  Module,
  READ_CACHE_STORE,
  createCachingProfileRegistry,
  createInMemoryCacheLockManager,
  profileReadCacheAspect,
} from "@supacloud/app";
import { createInMemoryReadCacheStore } from "@supacloud/app/aspects";

@Controller("/catalog")
export class CatalogController {
  @Get("/valid", {
    permission: "catalog:read",
    aspects: [profileReadCacheAspect({ profile: "tenantCatalog" })],
  })
  validList() {
    return { items: ["sku-1"] };
  }
}

@Module({
  name: "app",
  controllers: [CatalogController],
  providers: [
    { provide: READ_CACHE_STORE, useFactory: () => createInMemoryReadCacheStore() },
    {
      provide: CACHING_PROFILES,
      useValue: createCachingProfileRegistry({
        tenantCatalog: { ttlSeconds: 120, slidingExpirationSeconds: 45, varyBy: "tenant" },
      }),
    },
    { provide: CACHE_LOCK_MANAGER, useFactory: () => createInMemoryCacheLockManager() },
  ],
})
export class AppModule {}
`,
    );

    const cleanRes = await compileProject({
      rootDir: srcDir,
      outDir,
      requireRouteContracts: false,
      cacheGovernance: {
        profiles: {
          tenantCatalog: { ttlSeconds: 120, slidingExpirationSeconds: 45, varyBy: "tenant" },
        },
      },
    });
    expect(cleanRes.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const appGenerated = await readFile(join(outDir, "application.ts"), "utf8");
    expect(appGenerated).toContain("profileReadCacheAspect");
    expect(appGenerated).toContain('"slidingExpirationSeconds": 45');

    // SC4230 governance ratchet rejects removing profile or widening varyBy to "public"
    const ratchet = checkGovernanceRatchet({
      baseConfigSource: `export default {
        governance: "standard",
        cacheGovernance: {
          requireTagClosure: true,
          profiles: {
            tenantCatalog: { ttlSeconds: 120, varyBy: "tenant" },
            billingSummary: { ttlSeconds: 60, varyBy: "principal" },
          },
        },
      };`,
      currentConfigSource: `export default {
        governance: "standard",
        cacheGovernance: {
          requireTagClosure: false,
          profiles: {
            tenantCatalog: { ttlSeconds: 120, varyBy: "public" },
          },
        },
      };`,
    });
    const ratchetMsgs = ratchet.diagnostics.filter((d) => d.errorCode === "SC4230").map((d) => d.message);
    expect(ratchetMsgs.some((m) => m.includes("requireTagClosure"))).toBe(true);
    expect(ratchetMsgs.some((m) => m.includes('profiles["billingSummary"]'))).toBe(true);
    expect(ratchetMsgs.some((m) => m.includes('profiles["tenantCatalog"].varyBy'))).toBe(true);
  });

  test("Feature 2 (.NET Diagnostics.Metrics .logdef metrics + 4264 & SC6025 cardinality gates): 100% Rust/JS parity, strongly-typed Counter/Histogram runtime emission, and high-cardinality/PII rejection", async () => {
    const validManifest: StructuredLogManifest = {
      namespace: "supacloud.orders",
      events: [
        {
          name: "orderAccepted",
          eventId: 5101,
          level: "info",
          message: "Order {orderId:uuid} accepted",
        },
      ],
      metrics: [
        {
          name: "ordersPlaced",
          kind: "counter",
          metricName: "supacloud.orders.placed",
          unit: "1",
          description: "Total orders placed",
          tags: {
            channel: { type: "string", enum: ["web", "api", "mobile"] },
            tier: { type: "string", enum: ["free", "pro", "enterprise"], optional: true, tagName: "customer.tier" },
          },
        },
        {
          name: "checkoutLatency",
          kind: "histogram",
          unit: "ms",
          buckets: [5, 10, 25, 50, 100, 250],
          tags: {
            status: { type: "int", enum: [200, 400, 500], tagName: "http.response.status_code" },
          },
        },
      ],
    };

    // Compile via native Rust Oxc/Serde engine
    delete process.env["SUPACLOUD_DISABLE_RUST_AST"];
    clearRustAstEngineCache();
    const rustCompiled = compileStructuredTelemetryModule(validManifest);
    expect(rustCompiled.diagnostics).toEqual([]);

    // Compile via pure-JS fallback and verify 100% virtual TS & runtime JS parity
    process.env["SUPACLOUD_DISABLE_RUST_AST"] = "1";
    const jsCompiled = compileStructuredTelemetryModule(validManifest);
    expect(jsCompiled.diagnostics).toEqual([]);
    expect(rustCompiled.virtualTypeScript.split("\n").slice(1)).toEqual(
      jsCompiled.virtualTypeScript.split("\n").slice(1),
    );
    expect(rustCompiled.runtimeJavaScript.split("\n").slice(1)).toEqual(
      jsCompiled.runtimeJavaScript.split("\n").slice(1),
    );
    expect(rustCompiled.virtualTypeScript).toContain('readonly channel: "web" | "api" | "mobile";');
    expect(rustCompiled.virtualTypeScript).toContain("readonly status: 200 | 400 | 500;");

    // Execute generated runtime JS module and verify monomorphic frozen sample emission
    const tempDir = await makeTempDir("sc-wave5-metrics-exec-");
    const modPath = join(tempDir, "orders.metrics.mjs");
    await writeFile(modPath, rustCompiled.runtimeJavaScript, "utf8");
    const runtimeMod = (await import(pathToFileURL(modPath).href)) as {
      addOrdersPlaced: (
        sink: StructuredMetricSink,
        value: number,
        tags: { channel: "web" | "api" | "mobile"; tier?: "free" | "pro" | "enterprise" },
      ) => void;
      recordCheckoutLatency: (sink: StructuredMetricSink, value: number, tags: { status: 200 | 400 | 500 }) => void;
    };

    const samples: Array<StructuredMetricSample<Record<string, unknown>>> = [];
    const sink: StructuredMetricSink = {
      recordMetric(sample) {
        samples.push(sample as StructuredMetricSample<Record<string, unknown>>);
      },
    };
    runtimeMod.addOrdersPlaced(sink, 3, { channel: "api", tier: "enterprise" });
    runtimeMod.recordCheckoutLatency(sink, 18.5, { status: 200 });
    expect(samples).toHaveLength(2);
    expect(samples[0]).toEqual({
      namespace: "supacloud.orders",
      name: "ordersPlaced",
      metricName: "supacloud.orders.placed",
      kind: "counter",
      value: 3,
      unit: "1",
      description: "Total orders placed",
      tags: { channel: "api", "customer.tier": "enterprise" },
    });
    expect(Object.isFrozen(samples[0]!.tags)).toBe(true);
    expect(samples[1]).toEqual({
      namespace: "supacloud.orders",
      name: "checkoutLatency",
      metricName: "supacloud.orders.checkoutLatency",
      kind: "histogram",
      value: 18.5,
      unit: "ms",
      buckets: [5, 10, 25, 50, 100, 250],
      tags: { "http.response.status_code": 200 },
    });
    expect(() => runtimeMod.addOrdersPlaced(sink, -1, { channel: "web" })).toThrow(RangeError);

    // 4264 high-cardinality & PII tag rejection in both Rust and JS fallback
    const badMetricsJson = JSON.stringify({
      namespace: "supacloud.bad",
      metrics: [
        { name: "mUuid", kind: "counter", tags: { orderId: "uuid" } },
        { name: "mNumeric", kind: "histogram", tags: { latencyRaw: "int" } },
        { name: "mEntityKey", kind: "counter", tags: { customerId: "string" } },
      ],
    });
    delete process.env["SUPACLOUD_DISABLE_RUST_AST"];
    clearRustAstEngineCache();
    const rustBad = compileStructuredTelemetryModule(badMetricsJson);
    expect(rustBad.diagnostics.filter((d) => d.code === 4264)).toHaveLength(3);

    process.env["SUPACLOUD_DISABLE_RUST_AST"] = "1";
    const jsBad = compileStructuredTelemetryModule(badMetricsJson);
    expect(jsBad.diagnostics.filter((d) => d.code === 4264)).toHaveLength(3);

    // SC6025 TypeScript semantic check against ZModel @pii & unbounded keys in extractDimensions
    const { dir, srcDir, outDir } = await scaffoldProject("sc-wave5-sc6025-");
    await writeFile(
      join(dir, "schema.zmodel"),
      `model Customer {\n  id String @id\n  taxNumber String @pii\n}\n`,
    );
    await writeFile(
      join(srcDir, "metrics.ts"),
      `
import { injectableMetricsAspect } from "@supacloud/app/aspects";

export const badMetrics = injectableMetricsAspect({
  extractDimensions: (ctx) => {
    const payload = ctx.input as { userId?: string; taxNumber?: string; vip?: boolean };
    return {
      userId: payload.userId ?? "anon",
      customerTax: payload.taxNumber ?? "",
      tier: payload.vip ? "vip" : "standard",
    };
  },
});
`,
    );
    const tsDiags = await scanProductionSource({ rootDir: srcDir, outDir });
    const sc6025 = tsDiags.filter((d) => d.errorCode === "SC6025");
    expect(sc6025).toHaveLength(2);
    expect(sc6025.some((d) => d.message.includes('"userId"'))).toBe(true);
    expect(sc6025.some((d) => d.message.includes('"customerTax"') && d.message.includes("@pii"))).toBe(true);
  });

  test("Feature 3 (Roslyn <ErrorLog> OASIS SARIF 2.1.0 & CLI --sarif): emits valid SARIF 2.1.0 rules, 1-based regions, dry-run QuickFix replacements, and CLI --sarif output", async () => {
    const { dir, srcDir, outDir } = await scaffoldProject("sc-wave5-sarif-");
    await writeFile(
      join(dir, "supacloud.config.ts"),
      `export default { requireRouteContracts: false, requireRoutePermissions: false };\n`,
    );
    await writeFile(
      join(srcDir, "app.module.ts"),
      `
import { Controller, Get, Module } from "@supacloud/app";

@Controller("/tokens")
export class TokensController {
  @Get("/nonce", { auth: "public", effect: { dependencies: [], errors: [], retry: "none" } })
  issue() {
    return { token: Math.random().toString(36) };
  }
}

@Module({ name: "app", controllers: [TokensController] })
export class AppModule {}
`,
    );

    const diags = await scanProductionSource({ rootDir: srcDir, outDir });
    const sc6024 = diags.filter((d) => d.errorCode === "SC6024");
    expect(sc6024).toHaveLength(1);

    const syncSarif = createSarifReport(diags, { rootDir: srcDir });
    expect(syncSarif.version).toBe("2.1.0");
    expect(syncSarif.runs[0].tool.driver.rules.some((r) => r.id === "SC6024")).toBe(true);

    const richSarif = await createSarifReportWithFixes(diags, { rootDir: srcDir });
    const sarifResult = richSarif.runs[0].results.find((r) => r.ruleId === "SC6024");
    expect(sarifResult).toBeDefined();
    expect(sarifResult?.level).toBe("error");
    expect(sarifResult?.locations?.[0]?.physicalLocation.artifactLocation.uri).toBe("app.module.ts");
    expect(sarifResult?.locations?.[0]?.physicalLocation.region?.startLine).toBe(8);
    expect(sarifResult?.fixes?.[0]?.artifactChanges[0]?.replacements[0]?.insertedContent.text).toContain(
      "crypto.randomUUID()",
    );

    // End-to-end CLI `diagnostics --sarif <path>`
    const sarifFile = join(dir, "reports", "compiler.sarif");
    const cliEntry = resolve(import.meta.dir, "./cli.ts");
    const proc = Bun.spawnSync(
      [process.execPath, cliEntry, "diagnostics", "--root", srcDir, "--out", outDir, "--strict", "--sarif", sarifFile],
      { cwd: dir, env: { ...process.env, SUPACLOUD_OFFLINE: "1" } },
    );
    expect(proc.exitCode).toBe(0);
    const diskSarif = JSON.parse(await readFile(sarifFile, "utf8")) as ReturnType<typeof createSarifReport>;
    expect(diskSarif.version).toBe("2.1.0");
    expect(diskSarif.runs[0].results.some((r) => r.ruleId === "SC6024")).toBe(true);
    expect(serializeSarifReport(diskSarif)).toContain('"version": "2.1.0"');
  });

  test("Feature 4 (Metalama.Extensions.HtmlWriter static HTML report & CLI aspects --html): renders zero-JS XSS-safe woven pipeline & side-by-side diff report", async () => {
    const htmlOutPath = join(await makeTempDir("sc-wave5-html-"), "aspect-report.html");
    const harnessRes = await runDeclarativeAspectTest({
      htmlReportPath: htmlOutPath,
      sourceText: `
// @supacloud-test-config: { "requireRouteContracts": false, "requireRoutePermissions": false, "defaultAspects": { "route": [{ "name": "defaultStructuredLogAspect", "from": "@supacloud/app/aspects" }] } }
// @expect-no-diagnostics
import { Controller, Get, Module } from "@supacloud/app";
import { defaultStructuredLogAspect, defaultTimingAspect } from "@supacloud/app/aspects";

@Controller("/items")
export class ItemsController {
  @Get("/woven", {
    aspects: [defaultTimingAspect],
  })
  wovenList() {
    return { ok: true };
  }

  @Get("/fast", {
    skipAspects: [{ name: "defaultStructuredLogAspect", reason: "Internal health probe <script>alert(1)</script>" }],
  })
  directFast() {
    return { fast: true };
  }
}

@Module({
  name: "app",
  controllers: [ItemsController],
  aspects: [defaultStructuredLogAspect],
})
export class AppModule {}
`,
    });

    expect(harnessRes.passed).toBe(true);
    expect(harnessRes.htmlReport).toBeDefined();
    const diskHtml = await readFile(htmlOutPath, "utf8");
    expect(diskHtml).toBe(harnessRes.htmlReport!);
    expect(diskHtml).toContain("<!DOCTYPE html>");
    expect(diskHtml).toContain("Reverse Aspect Usage Index");
    expect(diskHtml).toContain("Authored Boundary (Before Weaving)");
    expect(diskHtml).toContain("Static AOT Woven Pipeline (After Weaving)");
    expect(diskHtml).toContain("defaultTimingAspect");
    expect(diskHtml).toContain("defaultStructuredLogAspect");
    // Zero <script> tags and strict XSS escaping on user audit strings!
    expect(diskHtml).not.toContain("<script>");
    expect(diskHtml).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    // Deterministic re-render
    expect(renderAspectHtmlReport(harnessRes.scenario.graph)).toBe(diskHtml);

    // End-to-end CLI `aspects --html <file>`
    const { dir, srcDir, outDir } = await scaffoldProject("sc-wave5-cli-html-");
    await writeFile(
      join(srcDir, "app.module.ts"),
      `
import { Controller, Get, Module } from "@supacloud/app";
import { defaultTimingAspect } from "@supacloud/app/aspects";

@Controller("/ping")
export class PingController {
  @Get("/", { aspects: [defaultTimingAspect] })
  ping() { return "pong"; }
}

@Module({ name: "app", controllers: [PingController] })
export class AppModule {}
`,
    );
    const cliHtmlFile = join(dir, "woven.html");
    const cliEntry = resolve(import.meta.dir, "./cli.ts");
    const proc = Bun.spawnSync(
      [process.execPath, cliEntry, "aspects", "--root", srcDir, "--out", outDir, "--html", cliHtmlFile, "--json"],
      { cwd: dir, env: { ...process.env, SUPACLOUD_OFFLINE: "1" } },
    );
    expect(proc.exitCode).toBe(0);
    const cliHtml = await readFile(cliHtmlFile, "utf8");
    expect(cliHtml).toContain("PingController");
    expect(cliHtml).toContain("defaultTimingAspect");
  });

  test("Feature 5 (Roslyn Correctness & Security SC6026 CA2245/CA1508 + SC6027 CA3012 dynamic RegExp ReDoS gate): catches self-ops, duplicate branches, and dynamic RegExp while allowing static const patterns", async () => {
    const { srcDir, outDir } = await scaffoldProject("sc-wave5-sc6026-6027-");
    await writeFile(
      join(srcDir, "governed.ts"),
      `
import { Controller, Get, Injectable } from "@supacloud/app";

const SAFE_SLUG_PATTERN = "^[a-z0-9-]+$";

@Injectable()
export class OrderMathService {
  private total = 0;

  compute(amount: number, tier: string, nextVal: () => number): number {
    this.total = this.total;
    if (amount !== amount) {
      return 0;
    }
    if (tier === "vip") {
      return amount * 0.8;
    } else if (tier === "pro") {
      return amount * 0.9;
    } else if (tier === "vip") {
      return amount * 0.7;
    }
    // Impure call comparison must NOT trigger SC6026
    if (nextVal() === nextVal()) {
      return amount;
    }
    return amount;
  }
}

@Controller("/search")
export class SearchController {
  @Get("/unsafe")
  unsafeSearch(userPattern: string) {
    const bad = new RegExp(userPattern, "i");
    return bad.test("sample");
  }

  @Get("/safe")
  safeSearch() {
    const okConst = new RegExp(SAFE_SLUG_PATTERN, "i");
    const okLit = new RegExp("^item-[0-9]+$");
    return okConst.test("a") && okLit.test("item-1");
  }
}
`,
    );

    const diags = await scanProductionSource({ rootDir: srcDir, outDir });
    const sc6026 = diags.filter((d) => d.errorCode === "SC6026");
    const sc6027 = diags.filter((d) => d.errorCode === "SC6027");

    expect(sc6026).toHaveLength(3);
    expect(sc6026.some((d) => d.message.includes("self-assignment") && d.message.includes("this.total = this.total"))).toBe(true);
    expect(sc6026.some((d) => d.message.includes("self-comparison") && d.suggestion?.includes("Number.isNaN(amount)"))).toBe(true);
    expect(sc6026.some((d) => d.message.includes('Duplicate "else if (tier === "vip")"'))).toBe(true);

    expect(sc6027).toHaveLength(1);
    expect(sc6027[0]?.line).toBe(34);
    expect(sc6027[0]?.message).toContain("ReDoS");
  });
});
