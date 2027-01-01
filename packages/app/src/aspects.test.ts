import { expect, test } from "bun:test";
import { join } from "node:path";
import { invokeAspect } from "./aspect";
import {
  RATE_LIMIT_STORE_PORT,
  READ_CACHE_STORE_PORT,
  cacheInvalidationAspect,
  createBulkheadAspect,
  createCacheInvalidationAspect,
  createCircuitBreakerAspect,
  createCompiledRedactorAspect,
  createContractAspect,
  createDeterministicCacheKey,
  createInMemoryMetricsCollector,
  createInMemoryRateLimitStore,
  createInMemoryReadCacheStore,
  createMetricsAspect,
  createOtelAspect,
  createPgRedisCacheStore,
  createPgRedisRateLimitStore,
  createRateLimitAspect,
  createReadCacheAspect,
  createRedactionAspect,
  createTimeoutAspect,
  ContractViolationError,
  defaultRateLimitAspect,
  defaultStructuredLogAspect,
  defaultTimeoutAspect,
  defaultTimingAspect,
  extractCacheScopeIdentity,
  getDefaultTimingSnapshot,
  getStaticAspectMeta,
  rateLimitAspect,
  readCacheAspect,
  resetDefaultTimingSnapshot,
  setDefaultAspectLogSink,
  STANDARD_DEFAULT_ASPECTS_PRESET,
  type DefaultAspectLogRecord,
  type OtelAspectSpanRecord,
} from "./aspects";

test("createOtelAspect preserves exact result identity and records ok/error spans", async () => {
  const spans: OtelAspectSpanRecord[] = [];
  let tick = 1000;
  const otel = createOtelAspect({
    onSpan: (span) => {
      spans.push(span);
    },
    extractAttributes: (ctx) => ({ "tenant.kind": ctx.kind }),
    now: () => {
      tick += 5;
      return tick;
    },
  });

  const payload = Object.freeze({ orderId: "ord-1", total: 100 });
  const result = await invokeAspect(
    { kind: "command", name: "orders.create", input: {} },
    otel,
    async () => payload,
  );
  expect(result).toBe(payload);
  expect(spans).toHaveLength(1);
  expect(spans[0]?.status).toBe("ok");
  expect(spans[0]?.durationMs).toBe(5);
  expect(spans[0]?.attributes["tenant.kind"]).toBe("command");

  await expect(
    invokeAspect(
      { kind: "command", name: "orders.create", input: {} },
      otel,
      async () => {
        throw new Error("boom");
      },
    ),
  ).rejects.toThrow("boom");
  expect(spans[1]?.status).toBe("error");
  expect(spans[1]?.errorMessage).toBe("boom");
});

test("createRateLimitAspect and createBulkheadAspect enforce capacity without calling next on overflow", async () => {
  let time = 100;
  let calls = 0;
  const limiter = createRateLimitAspect({
    limit: 2,
    windowMs: 1000,
    now: () => time,
  });

  await invokeAspect({ kind: "route", name: "GET /items", input: {} }, limiter, async () => {
    calls += 1;
    return "ok-1";
  });
  await invokeAspect({ kind: "route", name: "GET /items", input: {} }, limiter, async () => {
    calls += 1;
    return "ok-2";
  });
  await expect(
    invokeAspect({ kind: "route", name: "GET /items", input: {} }, limiter, async () => {
      calls += 1;
      return "ok-3";
    }),
  ).rejects.toThrow("ASPECT_RATE_LIMITED");
  expect(calls).toBe(2);

  time += 1000;
  await invokeAspect({ kind: "route", name: "GET /items", input: {} }, limiter, async () => {
    calls += 1;
    return "ok-4";
  });
  expect(calls).toBe(3);

  const bulkhead = createBulkheadAspect({ maxConcurrent: 1, maxQueue: 0 });
  let releaseFirst!: () => void;
  const firstPending = invokeAspect(
    { kind: "job", name: "sync", input: {} },
    bulkhead,
    () => new Promise<string>((resolve) => {
      releaseFirst = () => resolve("done");
    }),
  );
  await expect(
    invokeAspect({ kind: "job", name: "sync", input: {} }, bulkhead, async () => "overflow"),
  ).rejects.toThrow("ASPECT_BULKHEAD_REJECTED");
  releaseFirst();
  expect(await firstPending).toBe("done");
});

test("createCircuitBreakerAspect opens after threshold and never retries next", async () => {
  let now = 1000;
  const states: string[] = [];
  let invocations = 0;
  const breaker = createCircuitBreakerAspect({
    failureThreshold: 2,
    resetTimeoutMs: 500,
    now: () => now,
    onStateChange: (s) => states.push(s),
  });

  for (let i = 0; i < 2; i += 1) {
    await expect(
      invokeAspect({ kind: "route", name: "GET /ext", input: {} }, breaker, async () => {
        invocations += 1;
        throw new Error("upstream down");
      }),
    ).rejects.toThrow("upstream down");
  }
  expect(invocations).toBe(2);
  expect(states).toContain("open");

  await expect(
    invokeAspect({ kind: "route", name: "GET /ext", input: {} }, breaker, async () => {
      invocations += 1;
      return "should-not-run";
    }),
  ).rejects.toThrow("ASPECT_CIRCUIT_OPEN");
  expect(invocations).toBe(2);

  now += 500;
  const recovered = await invokeAspect({ kind: "route", name: "GET /ext", input: {} }, breaker, async () => {
    invocations += 1;
    return "recovered";
  });
  expect(recovered).toBe("recovered");
  expect(invocations).toBe(3);
  expect(states.at(-1)).toBe("closed");
});

test("createReadCacheAspect refuses commands and non-GET routes, and caches GET responses via pgredis store", async () => {
  const backing = new Map<string, string>();
  const pgRedisStore = createPgRedisCacheStore({
    async get(key) {
      return backing.get(key) ?? null;
    },
    async set(key, value) {
      backing.set(key, value);
    },
  });

  const cacheAspect = createReadCacheAspect({
    store: pgRedisStore,
    ttlSeconds: 60,
    keyFn: (ctx) => `${ctx.kind}:${ctx.name}`,
  });

  let handlerRuns = 0;
  const first = await invokeAspect(
    { kind: "route", name: "GET /catalog", input: {}, request: new Request("http://localhost/catalog") },
    cacheAspect,
    async () => {
      handlerRuns += 1;
      return { items: [1, 2, 3] };
    },
  );
  const second = await invokeAspect(
    { kind: "route", name: "GET /catalog", input: {}, request: new Request("http://localhost/catalog") },
    cacheAspect,
    async () => {
      handlerRuns += 1;
      return { items: [9] };
    },
  );
  expect(handlerRuns).toBe(1);
  expect(first).toEqual({ items: [1, 2, 3] });
  expect(second).toEqual({ items: [1, 2, 3] });

  await expect(
    invokeAspect({ kind: "command", name: "orders.create", input: {} }, cacheAspect, async () => ({ ok: true })),
  ).rejects.toThrow("ASPECT_CACHE_FORBIDDEN_ON_COMMAND");

  await expect(
    invokeAspect(
      {
        kind: "route",
        name: "POST /catalog",
        input: {},
        request: new Request("http://localhost/catalog", { method: "POST" }),
      },
      cacheAspect,
      async () => ({ ok: true }),
    ),
  ).rejects.toThrow("ASPECT_CACHE_READ_ONLY_METHOD");

  const memStore = createInMemoryReadCacheStore();
  await memStore.set("k", { v: 1 }, 10);
  expect(await memStore.get("k")).toEqual({ v: 1 });
  // Verify raw JSON compatibility when staleWhileRevalidateSeconds is omitted
  expect(backing.get("route:GET /catalog")).toBe(JSON.stringify({ items: [1, 2, 3] }));
});

test("createReadCacheAspect coalesces concurrent cold misses via singleflight and serves 0ms stale-while-revalidate snapshots", async () => {
  let clockMs = 10_000;
  const backing = new Map<string, { raw: string; expiresAtMs: number }>();
  const pgRedisStore = createPgRedisCacheStore({
    async get(key) {
      const entry = backing.get(key);
      if (!entry) return null;
      if (clockMs >= entry.expiresAtMs) {
        backing.delete(key);
        return null;
      }
      return entry.raw;
    },
    async set(key, value, opts) {
      backing.set(key, {
        raw: value,
        expiresAtMs: clockMs + (opts?.ex ?? 60) * 1000,
      });
    },
  });

  const revalidateErrors: Array<{ key: string; message: string }> = [];
  const swrCache = createReadCacheAspect({
    store: pgRedisStore,
    ttlSeconds: 15,
    staleWhileRevalidateSeconds: 45,
    now: () => clockMs,
    keyFn: (ctx) => `${ctx.kind}:${ctx.name}`,
    onRevalidateError: (err, _ctx, key) => {
      revalidateErrors.push({
        key,
        message: err instanceof Error ? err.message : String(err),
      });
    },
  });

  let dbQueries = 0;
  let releaseColdQuery!: () => void;
  const routeCtx = {
    kind: "route" as const,
    name: "GET /stats/summary",
    input: {},
    request: new Request("http://localhost/stats/summary"),
  };

  // 12 concurrent cold misses coalesce into 1 SQL execution
  const concurrentCalls = Array.from({ length: 12 }, () =>
    invokeAspect(routeCtx, swrCache, async () => {
      dbQueries += 1;
      await new Promise<void>((resolve) => {
        releaseColdQuery = resolve;
      });
      return { total: 100, pending: 4 };
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(dbQueries).toBe(1);
  releaseColdQuery();
  const coldResults = await Promise.all(concurrentCalls);
  expect(coldResults).toHaveLength(12);
  expect(coldResults.every((item) => (item as { total: number }).total === 100)).toBe(true);

  // Within fresh TTL (10s < 15s): immediate hit, zero extra executions
  clockMs += 10_000;
  const freshHit = await invokeAspect(routeCtx, swrCache, async () => {
    dbQueries += 1;
    return { total: 999, pending: 0 };
  });
  expect(freshHit).toEqual({ total: 100, pending: 4 });
  expect(dbQueries).toBe(1);

  // Enter SWR grace window (20s elapsed: > 15s fresh TTL, < 60s total window):
  // under invokeAspect structured concurrency, 1 leader refreshes via next() while
  // 5 concurrent followers return the stale snapshot immediately without blocking on leader!
  clockMs += 10_000;
  let releaseLeaderRefresh!: () => void;
  const leaderPromise = invokeAspect(routeCtx, swrCache, async () => {
    dbQueries += 1;
    await new Promise<void>((resolve) => {
      releaseLeaderRefresh = resolve;
    });
    return { total: 142, pending: 1 };
  });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const followerResults = await Promise.all(
    Array.from({ length: 5 }, () =>
      invokeAspect(routeCtx, swrCache, async () => {
        dbQueries += 1;
        return { total: 999, pending: 99 };
      }),
    ),
  );
  expect(followerResults.every((item) => (item as { total: number }).total === 100)).toBe(true);
  expect(dbQueries).toBe(2);

  releaseLeaderRefresh();
  expect(await leaderPromise).toEqual({ total: 142, pending: 1 });

  // Next reader gets the refreshed snapshot immediately
  const refreshedHit = await invokeAspect(routeCtx, swrCache, async () => {
    dbQueries += 1;
    return { total: 500, pending: 0 };
  });
  expect(refreshedHit).toEqual({ total: 142, pending: 1 });
  expect(dbQueries).toBe(2);

  // Stale-if-error fallback: when refresh fails during SWR window, returns cached snapshot & notifies onRevalidateError
  clockMs += 20_000;
  const staleDuringFailure = await invokeAspect(routeCtx, swrCache, async () => {
    dbQueries += 1;
    throw new Error("transient analytics replica timeout");
  });
  expect(staleDuringFailure).toEqual({ total: 142, pending: 1 });
  expect(revalidateErrors).toEqual([
    {
      key: "route:GET /stats/summary",
      message: "transient analytics replica timeout",
    },
  ]);

  // Out-of-band revalidate option returns stale snapshot in 0ms for ALL readers (including first) under invokeAspect
  let bgRuns = 0;
  let releaseOutOfBand!: () => void;
  const waitedTasks: Array<Promise<unknown>> = [];
  const asyncSwrCache = createReadCacheAspect({
    store: pgRedisStore,
    ttlSeconds: 15,
    staleWhileRevalidateSeconds: 45,
    now: () => clockMs,
    keyFn: (ctx) => `oob:${ctx.kind}:${ctx.name}`,
    waitUntil: (task) => {
      waitedTasks.push(task);
    },
    revalidate: async () => {
      bgRuns += 1;
      await new Promise<void>((resolve) => {
        releaseOutOfBand = resolve;
      });
      return { total: 300, pending: 0 };
    },
  });

  expect(
    await invokeAspect(routeCtx, asyncSwrCache, async () => ({ total: 200, pending: 2 })),
  ).toEqual({ total: 200, pending: 2 });
  clockMs += 20_000;
  const immediateStale = await Promise.all(
    Array.from({ length: 4 }, () =>
      invokeAspect(routeCtx, asyncSwrCache, async () => ({ total: 999, pending: 9 })),
    ),
  );
  expect(immediateStale.every((item) => (item as { total: number }).total === 200)).toBe(true);
  expect(bgRuns).toBe(1);
  expect(waitedTasks).toHaveLength(4);
  releaseOutOfBand();
  await Promise.all(waitedTasks);
  expect(
    await invokeAspect(routeCtx, asyncSwrCache, async () => ({ total: 999, pending: 9 })),
  ).toEqual({ total: 300, pending: 0 });
});

test("aspects bundle stays free of @angular/core, rxjs, and node:async_hooks", async () => {
  const result = await Bun.build({
    entrypoints: [join(import.meta.dir, "aspects.ts")],
    target: "node",
    format: "esm",
    metafile: true,
  });
  expect(result.success).toBe(true);
  const text = (await Promise.all(result.outputs.map((item) => item.text()))).join("\n");
  expect(text).not.toContain("@angular/core");
  expect(text).not.toContain("rxjs");
  expect(text).not.toContain("node:async_hooks");
});

test("createRedactionAspect preserves command result identity while redacting audit/log captures and route responses", async () => {
  const captured: Array<{ redactedInput: unknown; redactedResult: unknown; redactedFields: readonly string[] }> = [];
  const piiAspect = createRedactionAspect({
    fields: ["password", "ssn", "token"],
    patterns: [/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i],
    onRedactedRecord: (event) => {
      captured.push(event);
    },
  });

  const commandResult = Object.freeze({ id: "ord-1", token: "tok_secret_123" });
  const actualCmdResult = await invokeAspect(
    { kind: "command", name: "users.invite", input: { email: "alice@example.com", password: "123" } },
    piiAspect,
    async () => commandResult,
  );
  expect(actualCmdResult).toBe(commandResult);
  expect(captured[0]?.redactedInput).toEqual({ email: "[REDACTED]", password: "[REDACTED]" });
  expect(captured[0]?.redactedResult).toEqual({ id: "ord-1", token: "[REDACTED]" });

  const routeResult = (await invokeAspect(
    { kind: "route", name: "GET /users/me", input: {} },
    piiAspect,
    async () => ({ id: "u1", ssn: "123-45-6789", email: "bob@corp.com" }),
  )) as Record<string, unknown>;
  expect(routeResult).toEqual({ id: "u1", ssn: "[REDACTED]", email: "[REDACTED]" });
});

test("createPgRedisRateLimitStore and createTimeoutAspect enforce distributed quota and execution timeout", async () => {
  const counters = new Map<string, number>();
  const store = createPgRedisRateLimitStore({
    async incr(key) {
      const next = (counters.get(key) ?? 0) + 1;
      counters.set(key, next);
      return next;
    },
    async pexpire() {
      return 1;
    },
    async pttl() {
      return 500;
    },
  });

  const rl = createRateLimitAspect({ limit: 1, windowMs: 1000, store });
  expect(await invokeAspect({ kind: "route", name: "GET /x", input: {} }, rl, async () => "ok")).toBe("ok");
  await expect(invokeAspect({ kind: "route", name: "GET /x", input: {} }, rl, async () => "nope")).rejects.toThrow(
    "ASPECT_RATE_LIMITED",
  );

  let aborted = false;
  const timeout = createTimeoutAspect({
    timeoutMs: 15,
    onTimeout: () => {
      aborted = true;
    },
  });
  await expect(
    timeout(
      { kind: "route", name: "GET /slow", input: {} },
      () => new Promise((resolve) => setTimeout(() => resolve("late"), 200)),
    ),
  ).rejects.toThrow("ASPECT_TIMEOUT");
  expect(aborted).toBe(true);
});

test("createCompiledRedactorAspect applies zero-reflection redactor functions while preserving command identity", async () => {
  const captured: Array<{ redactedInput: unknown; redactedResult: unknown; redactedFields: readonly string[] }> = [];
  const compiledResultRedactor = (value: unknown) => {
    const rec = value as Record<string, unknown>;
    return { value: { ...rec, token: "[REDACTED]" }, redactedFields: ["token"] };
  };
  const aspect = createCompiledRedactorAspect({
    redactResult: compiledResultRedactor,
    onRedactedRecord: (ev) => {
      captured.push(ev);
    },
  });

  const cmdOut = Object.freeze({ ok: true, token: "secret-abc" });
  const gotCmd = await invokeAspect({ kind: "command", name: "auth.issue", input: {} }, aspect, async () => cmdOut);
  expect(gotCmd).toBe(cmdOut);
  expect(captured[0]?.redactedResult).toEqual({ ok: true, token: "[REDACTED]" });
  expect(captured[0]?.redactedFields).toEqual(["result.token"]);

  const gotRoute = (await invokeAspect({ kind: "route", name: "GET /token", input: {} }, aspect, async () => ({
    ok: true,
    token: "secret-abc",
  }))) as Record<string, unknown>;
  expect(gotRoute).toEqual({ ok: true, token: "[REDACTED]" });
});

test("zero-config preset aspects record timing/logs, preserve command return identity, and expose STANDARD_DEFAULT_ASPECTS_PRESET", async () => {
  resetDefaultTimingSnapshot();
  const logs: DefaultAspectLogRecord[] = [];
  setDefaultAspectLogSink((rec) => {
    logs.push(rec);
  });
  try {
    const cmdOut = Object.freeze({ outcome: "applied", id: "ord-1" });
    const timedResult = await invokeAspect({ kind: "command", name: "orders.create", input: {} }, defaultTimingAspect, async () => cmdOut);
    expect(timedResult).toBe(cmdOut);

    const loggedResult = await invokeAspect({ kind: "route", name: "GET /orders", input: {} }, defaultStructuredLogAspect, async () => ({ ok: true }));
    expect(loggedResult).toEqual({ ok: true });

    const snap = getDefaultTimingSnapshot();
    expect(snap).toHaveLength(1);
    expect(snap[0]).toMatchObject({ kind: "command", name: "orders.create", status: "ok" });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ kind: "route", name: "GET /orders", status: "ok" });

    expect(typeof defaultRateLimitAspect).toBe("function");
    expect(typeof defaultTimeoutAspect).toBe("function");
    expect(await invokeAspect({ kind: "route", name: "GET /ok", input: {} }, defaultRateLimitAspect, async () => "rl-ok")).toBe("rl-ok");
    expect(await invokeAspect({ kind: "job", name: "sync", input: {} }, defaultTimeoutAspect, async () => "to-ok")).toBe("to-ok");
    expect(STANDARD_DEFAULT_ASPECTS_PRESET.route.map((a) => a.name)).toEqual([
      "defaultStructuredLogAspect",
      "defaultTimingAspect",
    ]);
    expect(STANDARD_DEFAULT_ASPECTS_PRESET.command.map((a) => a.name)).toEqual(["defaultTimingAspect"]);
    expect(STANDARD_DEFAULT_ASPECTS_PRESET.job.map((a) => a.name)).toEqual([
      "defaultStructuredLogAspect",
      "defaultTimingAspect",
    ]);
  } finally {
    setDefaultAspectLogSink(undefined);
    resetDefaultTimingSnapshot();
  }
});

test("defineStaticAspect, defineInjectableAspect, and built-in aspects expose intrinsic Metalama metadata and target attributes", async () => {
  const { InjectionToken } = await import("./token");
  const {
    defineInjectableAspect,
    defineStaticAspect,
    getInjectableAspectMeta,
    getStaticAspectMeta,
  } = await import("./aspects");

  const spans: OtelAspectSpanRecord[] = [];
  const otel = createOtelAspect({
    onSpan: (s) => {
      spans.push(s);
    },
  });
  expect(getStaticAspectMeta(otel)).toEqual({
    effectKind: "observer",
    role: "telemetry",
  });
  expect(getStaticAspectMeta(defaultTimingAspect)).toEqual({
    effectKind: "observer",
    role: "telemetry",
  });
  expect(getStaticAspectMeta(defaultStructuredLogAspect)).toEqual({
    effectKind: "observer",
    role: "telemetry",
  });
  expect(getStaticAspectMeta(defaultRateLimitAspect)).toEqual({
    effectKind: "guard",
    role: "backpressure",
  });
  expect(getStaticAspectMeta(defaultTimeoutAspect)).toEqual({
    effectKind: "interceptor",
    role: "timeout",
  });

  const readCache = createReadCacheAspect({
    store: createInMemoryReadCacheStore(),
    ttlSeconds: 30,
    keyFn: (ctx) => ctx.name,
  });
  expect(getStaticAspectMeta(readCache)).toEqual({
    effectKind: "interceptor",
    role: "read-cache",
    eligibility: {
      allowedTargets: ["route"],
      httpMethods: ["GET", "HEAD"],
      readOnlyOnly: true,
      forbidStreaming: true,
    },
  });

  // Verify pre-frozen StaticAspectTargetMeta enriches OTel span attributes without reflection
  const staticTarget = Object.freeze({
    kind: "route" as const,
    name: "POST /orders",
    module: "orders",
    moduleTags: Object.freeze(["commerce"]),
    controller: "OrdersController",
    handler: "create",
    httpMethod: "POST" as const,
    routePath: "/orders",
    auth: "permission" as const,
    permission: "orders:write",
    idempotency: "required" as const,
    transaction: "required" as const,
    cacheTags: Object.freeze([]),
    invalidateTags: Object.freeze(["orders:list"]),
  });
  await invokeAspect(
    { kind: "route", name: "POST /orders", input: {}, target: staticTarget },
    otel,
    async () => ({ id: "ord-99" }),
  );
  expect(spans[0]?.attributes).toMatchObject({
    "supacloud.aspect.kind": "route",
    "supacloud.aspect.name": "POST /orders",
    "supacloud.module": "orders",
    "http.request.method": "POST",
    "http.route": "/orders",
    "supacloud.permission": "orders:write",
  });

  // Verify custom defineStaticAspect and defineInjectableAspect
  const baseAudit = defineStaticAspect(
    {
      effectKind: "observer",
      order: { after: ["otelAspect"] },
      requireTargetContract: { requireAudit: true },
    },
    async (_ctx, next) => await next(),
  );
  expect(getStaticAspectMeta(baseAudit)).toEqual({
    effectKind: "observer",
    order: { after: ["otelAspect"] },
    requireTargetContract: { requireAudit: true },
  });

  const QUOTA_LIMIT = new InjectionToken<number>("supacloud.test.quota-limit");
  const auditTrail: string[] = [];
  const quotaAspect = defineInjectableAspect(
    {
      deps: [QUOTA_LIMIT] as const,
      scope: "request",
      effectKind: "guard",
      role: "backpressure",
      requires: [baseAudit],
    },
    (limit) => async (ctx, next) => {
      auditTrail.push(`${ctx.target?.module ?? "none"}:${limit}`);
      return await next();
    },
  );

  expect(getInjectableAspectMeta(quotaAspect)).toEqual({
    deps: [QUOTA_LIMIT],
    scope: "request",
  });
  expect(getStaticAspectMeta(quotaAspect)?.effectKind).toBe("guard");
  expect(getStaticAspectMeta(quotaAspect)?.requires).toEqual([baseAudit]);

  // Direct call without compile-time DI instantiation fails closed
  expect(() => quotaAspect({ kind: "route", name: "POST /orders", input: {} }, () => "x")).toThrow(
    "ASPECT_DI_NOT_INSTANTIATED",
  );

  const boundInstance = quotaAspect.instantiate(250);
  const out = await invokeAspect(
    { kind: "route", name: "POST /orders", input: {}, target: staticTarget },
    boundInstance,
    async () => "approved",
  );
  expect(out).toBe("approved");
  expect(auditTrail).toEqual(["orders:250"]);
});

test("defineBoundaryAdvice, defineStaticAspectFactory, and defineModuleFabric preserve command ledger invariants and attach static metadata", async () => {
  const {
    defineBoundaryAdvice,
    defineModuleFabric,
    defineStaticAspectFactory,
    getStaticAspectMeta,
    isStaticAspectFactory,
  } = await import("./aspects");
  const { Module, getModuleMeta } = await import("./decorators");
  const { defineModule } = await import("./module");

  const lifecycle: string[] = [];
  const guardAdvice = defineBoundaryAdvice<{ readonly id: string }>({
    role: "authz",
    order: { before: ["defaultTimingAspect"] },
    before: (ctx) => {
      lifecycle.push(`before:${ctx.name}`);
    },
    afterSuccess: (_ctx, res) => {
      lifecycle.push(`afterSuccess:${res.id}`);
    },
    afterError: (_ctx, err) => {
      lifecycle.push(`afterError:${err instanceof Error ? err.message : String(err)}`);
    },
    finally: (ctx) => {
      lifecycle.push(`finally:${ctx.name}`);
    },
  });

  expect(getStaticAspectMeta(guardAdvice)).toEqual({
    effectKind: "guard",
    role: "authz",
    order: { before: ["defaultTimingAspect"] },
  });

  const observerOnlyAdvice = defineBoundaryAdvice({
    afterSuccess: () => {
      lifecycle.push("observerOnly");
    },
  });
  expect(getStaticAspectMeta(observerOnlyAdvice)?.effectKind).toBe("observer");

  const commandResult = Object.freeze({ id: "cmd-77" });
  const got = await invokeAspect(
    { kind: "command", name: "orders.approve", input: {} },
    guardAdvice,
    async () => commandResult,
  );
  expect(got).toBe(commandResult);
  expect(lifecycle).toEqual([
    "before:orders.approve",
    "afterSuccess:cmd-77",
    "finally:orders.approve",
  ]);

  lifecycle.length = 0;
  await expect(
    invokeAspect(
      { kind: "command", name: "orders.approve", input: {} },
      guardAdvice,
      async () => {
        throw new Error("domain-conflict");
      },
    ),
  ).rejects.toThrow("domain-conflict");
  expect(lifecycle).toEqual([
    "before:orders.approve",
    "afterError:domain-conflict",
    "finally:orders.approve",
  ]);

  expect(() => defineBoundaryAdvice({})).toThrow("defineBoundaryAdvice requires at least one");

  // Verify defineStaticAspectFactory attaches intrinsic metadata onto both factory and produced Aspect instances
  const tenantTagFactory = defineStaticAspectFactory<{ readonly tier: string; readonly maxRps: number }>(
    {
      effectKind: "guard",
      role: "backpressure",
      eligibility: { allowedTargets: ["route", "command"] },
    },
    (cfg) => async (ctx, next) => {
      if (cfg.maxRps < 1) {
        throw new Error(`blocked:${cfg.tier}:${ctx.name}`);
      }
      return await next();
    },
  );
  expect(isStaticAspectFactory(tenantTagFactory)).toBe(true);
  expect(getStaticAspectMeta(tenantTagFactory)).toEqual({
    effectKind: "guard",
    role: "backpressure",
    eligibility: { allowedTargets: ["route", "command"] },
  });
  const proAspect = tenantTagFactory({ tier: "pro", maxRps: 100 });
  expect(isStaticAspectFactory(proAspect)).toBe(false);
  expect(getStaticAspectMeta(proAspect)).toEqual({
    effectKind: "guard",
    role: "backpressure",
    eligibility: { allowedTargets: ["route", "command"] },
  });
  expect(
    await invokeAspect({ kind: "command", name: "orders.create", input: {} }, proAspect, async () => commandResult),
  ).toBe(commandResult);

  // Verify defineModuleFabric & @Module({ fabric }) / defineModule({ fabric })
  const fabric = defineModuleFabric({
    importers: {
      onlyModulesWithTags: ["tier:pci", "scope:checkout"],
      forbidModulesWithTags: ["type:public-edge"],
      message: "Billing internals are restricted to PCI checkout modules.",
    },
    verify: {
      scope: "module-and-importers",
      forbidControllerWriteSql: true,
    },
    weave: [
      {
        id: "billing-guard",
        target: "command",
        aspect: guardAdvice,
      },
    ],
  });
  expect(Object.isFrozen(fabric)).toBe(true);

  @Module({
    name: "billing-core",
    tags: ["tier:pci"],
    fabric,
  })
  class BillingCoreModule {}

  expect(getModuleMeta(BillingCoreModule)?.fabric).toBe(fabric);
  const functionalMod = defineModule({
    name: "billing-functional",
    fabric,
  });
  expect(getModuleMeta(functionalMod)?.fabric).toBe(fabric);
});

test("defineInjectableAspectFactory and defineStaticAspectFactory compose parameterized config with static DI without stripping instantiate", async () => {
  const { InjectionToken } = await import("./token");
  const {
    defineInjectableAspect,
    defineInjectableAspectFactory,
    defineModuleFabric,
    defineStaticAspectFactory,
    getInjectableAspectMeta,
    getStaticAspectMeta,
    isStaticAspectFactory,
  } = await import("./aspects");

  interface QuotaService {
    check(tier: string, maxRps: number, op: string): void;
  }
  const QUOTA_SERVICE = new InjectionToken<QuotaService>("supacloud.test.quota-service");
  const events: string[] = [];
  const service: QuotaService = {
    check(tier, maxRps, op) {
      events.push(`${tier}:${maxRps}:${op}`);
    },
  };

  const quotaDiFactory = defineInjectableAspectFactory<{ readonly tier: string; readonly maxRps: number }, readonly [typeof QUOTA_SERVICE]>(
    {
      deps: [QUOTA_SERVICE] as const,
      scope: "request",
      effectKind: "guard",
      role: "backpressure",
    },
    (cfg, quotaSvc) => async (ctx, next) => {
      quotaSvc.check(cfg.tier, cfg.maxRps, ctx.name);
      return await next();
    },
  );

  expect(isStaticAspectFactory(quotaDiFactory)).toBe(true);
  expect(getInjectableAspectMeta(quotaDiFactory)).toEqual({
    deps: [QUOTA_SERVICE],
    scope: "request",
  });
  expect(getStaticAspectMeta(quotaDiFactory)?.effectKind).toBe("guard");

  const freeConfigured = quotaDiFactory({ tier: "free", maxRps: 10 });
  const proConfigured = quotaDiFactory({ tier: "pro", maxRps: 500 });
  expect(isStaticAspectFactory(freeConfigured)).toBe(false);
  expect(getInjectableAspectMeta(freeConfigured)).toEqual({
    deps: [QUOTA_SERVICE],
    scope: "request",
  });
  expect(() => freeConfigured({ kind: "route", name: "GET /items", input: {} }, () => "x")).toThrow(
    "ASPECT_DI_NOT_INSTANTIATED",
  );

  const boundFree = freeConfigured.instantiate(service);
  const boundPro = proConfigured.instantiate(service);
  const frozenCmdOut = Object.freeze({ id: "ord-401" });
  expect(
    await invokeAspect({ kind: "command", name: "orders.createFree", input: {} }, boundFree, async () => frozenCmdOut),
  ).toBe(frozenCmdOut);
  expect(
    await invokeAspect({ kind: "command", name: "orders.createPro", input: {} }, boundPro, async () => frozenCmdOut),
  ).toBe(frozenCmdOut);
  expect(events).toEqual(["free:10:orders.createFree", "pro:500:orders.createPro"]);

  // Verify defineStaticAspectFactory returning defineInjectableAspect preserves .instantiate & DI metadata
  const nestedFactory = defineStaticAspectFactory<{ readonly prefix: string }>(
    { order: { before: ["defaultTimingAspect"] } },
    (cfg) =>
      defineInjectableAspect(
        { deps: [QUOTA_SERVICE] as const, scope: "application", effectKind: "observer", role: "telemetry" },
        (quotaSvc) => async (ctx, next) => {
          quotaSvc.check(cfg.prefix, 1, ctx.name);
          return await next();
        },
      ),
  );
  const configuredNested = nestedFactory({ prefix: "nested" });
  expect(getInjectableAspectMeta(configuredNested)).toEqual({
    deps: [QUOTA_SERVICE],
    scope: "application",
  });
  expect(getStaticAspectMeta(configuredNested)).toEqual({
    effectKind: "observer",
    role: "telemetry",
    order: { before: ["defaultTimingAspect"] },
  });
  const boundNested = (configuredNested as typeof freeConfigured).instantiate(service);
  expect(
    await invokeAspect({ kind: "command", name: "orders.audit", input: {} }, boundNested, async () => frozenCmdOut),
  ).toBe(frozenCmdOut);
  expect(events.at(-1)).toBe("nested:1:orders.audit");

  const transitiveFabric = defineModuleFabric({
    importers: {
      forbidModules: ["legacy-edge"],
      includeTransitive: true,
    },
  });
  expect(transitiveFabric.importers?.forbidModules).toEqual(["legacy-edge"]);
  expect(transitiveFabric.importers?.includeTransitive).toBe(true);
});

test("Phase 5 static aspect metadata (optionsStrategy, inheritable, experimental) and @Controller/@Module/@Injectable options round-trip cleanly", async () => {
  const {
    defineModuleFabric,
    defineStaticAspect,
    defineStaticAspectFactory,
    getStaticAspectMeta,
  } = await import("./aspects");
  const {
    Controller,
    Injectable,
    Module,
    getControllerMeta,
    getInjectableMeta,
    getModuleMeta,
  } = await import("./decorators");

  const inheritedAudit = defineStaticAspect(
    {
      effectKind: "observer",
      inheritable: true,
      experimental: "Preview audit telemetry v2",
    },
    async (_ctx, next) => await next(),
  );
  expect(getStaticAspectMeta(inheritedAudit)).toEqual({
    effectKind: "observer",
    inheritable: true,
    experimental: "Preview audit telemetry v2",
  });

  const hierarchicalQuotaFactory = defineStaticAspectFactory<{ readonly rps?: number; readonly burst?: number }>(
    {
      effectKind: "guard",
      optionsStrategy: "merge",
      inheritable: true,
    },
    () => async (_ctx, next) => await next(),
  );
  expect(getStaticAspectMeta(hierarchicalQuotaFactory)).toEqual({
    effectKind: "guard",
    optionsStrategy: "merge",
    inheritable: true,
  });

  @Injectable({
    scope: "application",
    experimental: "Experimental ledger engine",
  })
  class ExperimentalLedgerService {}

  expect(getInjectableMeta(ExperimentalLedgerService)?.experimental).toBe("Experimental ledger engine");

  @Controller({
    path: "/orders",
    aspects: [inheritedAudit],
    skipAspects: [{ name: "defaultTimingAspect", reason: "high-frequency probe" }],
  })
  class OrdersController {}

  expect(getControllerMeta(OrdersController)).toEqual({
    path: "/orders",
    aspects: [inheritedAudit],
    skipAspects: [{ name: "defaultTimingAspect", reason: "high-frequency probe" }],
  });

  const outboundFabric = defineModuleFabric({
    verify: {
      onlyDependOnModulesWithTags: ["layer:shared"],
      forbidDependOnModules: ["legacy-monolith"],
      namingConventions: {
        controllerClassPattern: "^[A-Z][A-Za-z0-9]*Controller$",
        commandNamePrefixMode: "module",
        routePathPrefix: "/orders",
      },
    },
    weave: [
      {
        id: "eligible-cache",
        target: "route",
        aspect: inheritedAudit,
        httpMethods: ["GET"],
        pathPrefixes: ["/orders"],
        ifEligible: true,
      },
    ],
  });

  @Module({
    name: "orders-v2",
    experimental: "Orders v2 beta",
    allowExperimental: ["ExperimentalLedgerService", "inheritedAudit"],
    controllers: [OrdersController],
    providers: [ExperimentalLedgerService],
    fabric: outboundFabric,
  })
  class OrdersV2Module {}

  expect(getModuleMeta(OrdersV2Module)?.experimental).toBe("Orders v2 beta");
  expect(getModuleMeta(OrdersV2Module)?.allowExperimental).toEqual([
    "ExperimentalLedgerService",
    "inheritedAudit",
  ]);
  expect(getModuleMeta(OrdersV2Module)?.fabric).toBe(outboundFabric);
});

test("createCacheInvalidationAspect deletes keys and prefixes strictly after next() and preserves command identity", async () => {
  const store = createInMemoryReadCacheStore(() => 1000);
  await store.set("orders:1", { id: 1 }, 60);
  await store.set("orders:list:a", [1], 60);
  await store.set("orders:list:b", [2], 60);
  await store.set("users:1", { id: 9 }, 60);

  const deletedDuringHandler: Array<unknown> = [];
  const invalidate = createCacheInvalidationAspect({
    store,
    keys: (_ctx, res) => [`orders:${(res as { id: number }).id}`],
    prefixes: () => ["orders:list:"],
  });

  expect(getStaticAspectMeta(invalidate)?.effectKind).toBe("observer");
  expect(getStaticAspectMeta(invalidate)?.eligibility?.httpMethods).toEqual(["POST", "PUT", "PATCH", "DELETE"]);

  const cmdResult = Object.freeze({ id: 1, status: "updated" });
  const got = await invokeAspect(
    { kind: "command", name: "orders.update", input: {} },
    invalidate,
    async () => {
      deletedDuringHandler.push(await store.get("orders:1"));
      return cmdResult;
    },
  );
  expect(Object.is(got, cmdResult)).toBe(true);
  expect(deletedDuringHandler).toEqual([{ id: 1 }]);
  expect(await store.get("orders:1")).toBeUndefined();
  expect(await store.get("orders:list:a")).toBeUndefined();
  expect(await store.get("orders:list:b")).toBeUndefined();
  expect(await store.get("users:1")).toEqual({ id: 9 });

  const deletedRedisKeys: string[] = [];
  const redisStore = createPgRedisCacheStore({
    async get() { return null; },
    async set() { return "OK"; },
    async del(...keys) { deletedRedisKeys.push(...keys); },
  });
  await redisStore.delete?.("orders:1");
  expect(deletedRedisKeys).toEqual(["orders:1"]);
});

test("createContractAspect checks preconditions before next(), postconditions after next(), and preserves command result identity", async () => {
  const violations: string[] = [];
  const contract = createContractAspect({
    requiresFields: [
      { path: "email", rule: { required: true, notEmpty: true, trimmed: true } },
      { path: "items[].qty", rule: { positive: true } },
    ],
    ensuresFields: [
      { path: "status", rule: { oneOf: ["created", "queued"] } },
    ],
    onViolation: (v) => { violations.push(`${v.phase}:${v.checkId}`); },
  });
  expect(getStaticAspectMeta(contract)?.effectKind).toBe("guard");

  let calls = 0;
  await expect(
    invokeAspect(
      { kind: "command", name: "orders.create", input: { email: " a@b.com ", items: [{ qty: 0 }] } },
      contract,
      async () => { calls += 1; return { status: "created" }; },
    ),
  ).rejects.toBeInstanceOf(ContractViolationError);
  expect(calls).toBe(0);
  expect(violations).toEqual(["precondition:field:email"]);

  const okResult = Object.freeze({ id: "ord-1", status: "created" });
  const got = await invokeAspect(
    { kind: "command", name: "orders.create", input: { email: "a@b.com", items: [{ qty: 3 }] } },
    contract,
    async () => { calls += 1; return okResult; },
  );
  expect(Object.is(got, okResult)).toBe(true);
  expect(calls).toBe(1);

  await expect(
    invokeAspect(
      { kind: "command", name: "orders.create", input: { email: "a@b.com", items: [{ qty: 1 }] } },
      contract,
      async () => ({ id: "ord-2", status: "invalid" }),
    ),
  ).rejects.toMatchObject({ code: "ASPECT_POSTCONDITION_FAILED" });
});

test("createDeterministicCacheKey, tag-based caching/invalidation, enriched contracts, and createMetricsAspect", async () => {
  // Deterministic canonical key order and cycle safety
  const keyA = createDeterministicCacheKey("orders", { b: 2, a: [1, { z: true, y: null }] });
  const keyB = createDeterministicCacheKey("orders", { a: [1, { y: null, z: true }], b: 2 });
  expect(keyA).toBe(keyB);
  const cyclic: Record<string, unknown> = { id: 1 };
  cyclic["self"] = cyclic;
  expect(createDeterministicCacheKey("cyclic", cyclic)).toContain("[circular]");

  // Tag-based read cache + target.invalidateTags eviction (in-memory)
  const memStore = createInMemoryReadCacheStore(() => 1000);
  const readCache = createReadCacheAspect({
    store: memStore,
    ttlSeconds: 60,
    keyFn: (ctx) => createDeterministicCacheKey(ctx.name, ctx.input),
  });
  const invCache = createCacheInvalidationAspect({ store: memStore });
  const targetGet = Object.freeze({
    kind: "route" as const,
    name: "GET /orders",
    module: "orders",
    moduleTags: Object.freeze([]),
    cacheTags: Object.freeze(["orders:list"]),
  });
  const targetPost = Object.freeze({
    kind: "route" as const,
    name: "POST /orders",
    module: "orders",
    moduleTags: Object.freeze([]),
    invalidateTags: Object.freeze(["orders:list"]),
  });
  let fetches = 0;
  await readCache({ kind: "route", name: "GET /orders", input: { p: 1 }, request: new Request("http://localhost/orders?p=1"), target: targetGet }, async () => {
    fetches += 1;
    return { items: [1] };
  });
  await readCache({ kind: "route", name: "GET /orders", input: { p: 1 }, request: new Request("http://localhost/orders?p=1"), target: targetGet }, async () => {
    fetches += 1;
    return { items: [2] };
  });
  expect(fetches).toBe(1);
  await invCache({ kind: "route", name: "POST /orders", input: {}, target: targetPost }, async () => ({ ok: true }));
  await readCache({ kind: "route", name: "GET /orders", input: { p: 1 }, request: new Request("http://localhost/orders?p=1"), target: targetGet }, async () => {
    fetches += 1;
    return { items: [3] };
  });
  expect(fetches).toBe(2);

  // Tag-based Redis adapter
  const tagMembers = new Map<string, Set<string>>();
  const deleted: string[] = [];
  const redisTagStore = createPgRedisCacheStore({
    async get() { return null; },
    async set() { return "OK"; },
    async sadd(k, ...members) {
      const s = tagMembers.get(k) ?? new Set<string>();
      for (const m of members) s.add(m);
      tagMembers.set(k, s);
    },
    async smembers(k) { return [...(tagMembers.get(k) ?? [])]; },
    async del(...keys) { deleted.push(...keys); },
  });
  await redisTagStore.registerTags?.("orders:k1", ["orders:list"]);
  expect(await redisTagStore.invalidateTag?.("orders:list")).toBe(1);
  expect(deleted).toEqual(["orders:k1", "tag:orders:list"]);

  // Enriched contract rules
  const richContract = createContractAspect({
    requiresFields: [
      { path: "count", rule: { integer: true, exclusiveMin: 0, exclusiveMax: 100 } },
      { path: "email", rule: { email: true } },
      { path: "id", rule: { uuid: true } },
      { path: "website", rule: { url: true } },
      { path: "phone", rule: { phone: true } },
      { path: "tags", rule: { uniqueItems: true } },
    ],
  });
  const okPayload = Object.freeze({ ok: true });
  expect(
    await invokeAspect(
      {
        kind: "command",
        name: "contacts.create",
        input: {
          count: 5,
          email: "ops@supacloud.dev",
          id: "550e8400-e29b-41d4-a716-446655440000",
          website: "https://supacloud.dev",
          phone: "+14155550199",
          tags: ["vip", "eu"],
        },
      },
      richContract,
      async () => okPayload,
    ),
  ).toBe(okPayload);
  await expect(
    invokeAspect(
      { kind: "command", name: "contacts.create", input: { count: 1.5 } },
      richContract,
      async () => okPayload,
    ),
  ).rejects.toMatchObject({ code: "ASPECT_PRECONDITION_FAILED" });
  await expect(
    invokeAspect(
      { kind: "command", name: "contacts.create", input: { tags: ["a", "a"] } },
      richContract,
      async () => okPayload,
    ),
  ).rejects.toMatchObject({ code: "ASPECT_PRECONDITION_FAILED" });

  // Metrics aspect & collector
  const collector = createInMemoryMetricsCollector();
  let tick = 10;
  const metricsAspect = createMetricsAspect({
    collector,
    now: () => tick,
    extractDimensions: () => ({ tier: "pro" }),
  });
  expect(getStaticAspectMeta(metricsAspect)?.effectKind).toBe("observer");
  expect(getStaticAspectMeta(metricsAspect)?.role).toBe("telemetry");
  const mOut = Object.freeze({ saved: true });
  const mRes = await invokeAspect(
    { kind: "command", name: "orders.submit", input: {}, target: targetPost },
    metricsAspect,
    async () => {
      tick += 25;
      return mOut;
    },
  );
  expect(Object.is(mRes, mOut)).toBe(true);
  await expect(
    invokeAspect(
      { kind: "command", name: "orders.submit", input: {}, target: targetPost },
      metricsAspect,
      async () => {
        tick += 5;
        throw new Error("boom");
      },
    ),
  ).rejects.toThrow("boom");
  const snap = collector.snapshot();
  expect(snap).toHaveLength(1);
  expect(snap[0]).toMatchObject({
    total: 2,
    ok: 1,
    error: 1,
    inFlight: 0,
    maxInFlight: 1,
    minMs: 5,
    maxMs: 25,
    totalMs: 30,
  });
});

test("extractCacheScopeIdentity, readCacheAspect, cacheInvalidationAspect, and rateLimitAspect enforce tenant isolation and DI ports", async () => {
  expect(extractCacheScopeIdentity({ kind: "route", name: "GET /public", input: {} }, "public")).toBe("public");
  expect(
    extractCacheScopeIdentity(
      { kind: "route", name: "GET /cases", input: {}, requestContext: { identity: { tenantId: "t-1", userId: "u-9" } } },
      "tenant",
    ),
  ).toBe("tenant:t-1");
  expect(
    extractCacheScopeIdentity(
      { kind: "route", name: "GET /cases", input: {}, scope: { tenantId: "t-2", sub: "u-2" } },
      "principal",
    ),
  ).toBe("tenant:t-2:principal:u-2");
  expect(() =>
    extractCacheScopeIdentity({ kind: "route", name: "GET /cases", input: {} }, "tenant"),
  ).toThrow("ASPECT_CACHE_IDENTITY_REQUIRED");
  expect(() =>
    extractCacheScopeIdentity({ kind: "route", name: "GET /cases", input: {}, requestContext: { tenantId: "t-1" } }, "principal"),
  ).toThrow("ASPECT_CACHE_IDENTITY_REQUIRED");

  expect(readCacheAspect.deps).toEqual([READ_CACHE_STORE_PORT]);
  expect(cacheInvalidationAspect.deps).toEqual([READ_CACHE_STORE_PORT]);
  expect(rateLimitAspect.deps).toEqual([{ token: RATE_LIMIT_STORE_PORT, optional: true }]);
  expect(getStaticAspectMeta(readCacheAspect)?.optionsStrategy).toBe("merge");
  expect(getStaticAspectMeta(readCacheAspect)?.inheritable).toBe(true);
  expect(getStaticAspectMeta(cacheInvalidationAspect)?.optionsStrategy).toBe("merge");
  expect(getStaticAspectMeta(rateLimitAspect)?.role).toBe("backpressure");

  const store = createInMemoryReadCacheStore();
  const readAsp = readCacheAspect({ ttlSeconds: 60, tags: ["cases:list"] }).instantiate(store);
  const invAsp = cacheInvalidationAspect({ tags: ["cases:list"] }).instantiate(store);

  const calls: string[] = [];
  const resA1 = await invokeAspect(
    { kind: "route", name: "GET /cases", input: { page: 1 }, requestContext: { tenantId: "tenant-a" } },
    readAsp,
    async () => {
      calls.push("A");
      return { items: ["secret-a"] };
    },
  );
  const resB1 = await invokeAspect(
    { kind: "route", name: "GET /cases", input: { page: 1 }, requestContext: { tenantId: "tenant-b" } },
    readAsp,
    async () => {
      calls.push("B");
      return { items: ["secret-b"] };
    },
  );
  const resA2 = await invokeAspect(
    { kind: "route", name: "GET /cases", input: { page: 1 }, requestContext: { tenantId: "tenant-a" } },
    readAsp,
    async () => {
      calls.push("A-miss");
      return { items: ["unexpected"] };
    },
  );
  expect(resA1).toEqual({ items: ["secret-a"] });
  expect(resB1).toEqual({ items: ["secret-b"] });
  expect(resA2).toEqual({ items: ["secret-a"] });
  expect(calls).toEqual(["A", "B"]);

  const cmdOut = Object.freeze({ created: true });
  const invRes = await invokeAspect(
    { kind: "command", name: "cases.create", input: {} },
    invAsp,
    async () => cmdOut,
  );
  expect(Object.is(invRes, cmdOut)).toBe(true);

  const resA3 = await invokeAspect(
    { kind: "route", name: "GET /cases", input: { page: 1 }, requestContext: { tenantId: "tenant-a" } },
    readAsp,
    async () => {
      calls.push("A-after-inv");
      return { items: ["fresh-a"] };
    },
  );
  expect(resA3).toEqual({ items: ["fresh-a"] });
  expect(calls).toEqual(["A", "B", "A-after-inv"]);

  // rateLimitAspect optional fallback (null -> in-memory) and custom store delegation
  const rlFallback = rateLimitAspect({ limit: 1, windowMs: 1000, varyBy: "tenant" }).instantiate(null);
  expect(
    await invokeAspect(
      { kind: "route", name: "GET /cases", input: {}, requestContext: { tenantId: "tenant-a" } },
      rlFallback,
      async () => "a-1",
    ),
  ).toBe("a-1");
  expect(
    await invokeAspect(
      { kind: "route", name: "GET /cases", input: {}, requestContext: { tenantId: "tenant-b" } },
      rlFallback,
      async () => "b-1",
    ),
  ).toBe("b-1");
  await expect(
    invokeAspect(
      { kind: "route", name: "GET /cases", input: {}, requestContext: { tenantId: "tenant-a" } },
      rlFallback,
      async () => "a-2",
    ),
  ).rejects.toThrow("ASPECT_RATE_LIMITED");

  const customSeen: string[] = [];
  const baseStore = createInMemoryRateLimitStore();
  const rlCustom = rateLimitAspect({ limit: 2, windowMs: 1000, varyBy: "tenant" }).instantiate({
    consume(key, limit, windowMs, nowMs) {
      customSeen.push(key);
      return baseStore.consume(key, limit, windowMs, nowMs);
    },
  });
  await invokeAspect(
    { kind: "route", name: "GET /cases", input: {}, requestContext: { tenantId: "tenant-z" } },
    rlCustom,
    async () => "ok",
  );
  expect(customSeen).toEqual(["tenant:tenant-z:route:GET /cases"]);
});

test("Wave 7: cache key field projection, defineTransitiveModuleFabric, DI-backed built-in injectable aspects, and cross-field contracts", async () => {
  const {
    METRICS_COLLECTOR,
    RATE_LIMIT_STORE,
    READ_CACHE_STORE,
    createContractAspect,
    createDeterministicCacheKey,
    createInMemoryMetricsCollector,
    createInMemoryRateLimitStore,
    createInMemoryReadCacheStore,
    defineTransitiveModuleFabric,
    getInjectableAspectMeta,
    getStaticAspectMeta,
    injectableCacheInvalidationAspect,
    injectableMetricsAspect,
    injectableRateLimitAspect,
    injectableReadCacheAspect,
    isStaticAspectFactory,
  } = await import("./aspects");

  // 1. [CacheKey] / [NotCacheKey] deterministic projection & ignoreUndefined
  const k1 = createDeterministicCacheKey(
    "orders.list",
    { tenantId: "t1", filter: { status: "open", traceId: "req-1" }, debug: true, cursor: undefined },
    { includeFields: ["tenantId", "filter.status", "cursor"], ignoreUndefined: true },
  );
  const k2 = createDeterministicCacheKey(
    "orders.list",
    { tenantId: "t1", filter: { status: "open", traceId: "req-2" }, debug: false },
    { includeFields: ["tenantId", "filter.status", "cursor"], ignoreUndefined: true },
  );
  expect(k1).toBe(k2);

  const kEx1 = createDeterministicCacheKey(
    "orders.get",
    { id: "o1", meta: { trace: "a", region: "ap" }, requestTs: 111 },
    { excludeFields: ["requestTs", "meta.trace"] },
  );
  const kEx2 = createDeterministicCacheKey(
    "orders.get",
    { id: "o1", meta: { trace: "b", region: "ap" }, requestTs: 222 },
    { excludeFields: ["requestTs", "meta.trace"] },
  );
  expect(kEx1).toBe(kEx2);

  // 2. defineTransitiveModuleFabric defaults to importers + includeTransitive: true
  const sdkFabric = defineTransitiveModuleFabric({
    importers: { onlyModulesWithTags: ["domain:commerce"] },
    verify: { forbidControllerWriteSql: true },
    weave: [
      { id: "sdk-metrics", target: "route", aspect: { name: "injectableMetricsAspect", from: "@supacloud/app/aspects" } },
      { id: "sdk-self-only", scope: "module", includeTransitive: false, target: "command", aspect: defaultTimingAspect },
    ],
  });
  expect(sdkFabric.importers?.includeTransitive).toBe(true);
  expect(sdkFabric.verify?.scope).toBe("importers");
  expect(sdkFabric.verify?.includeTransitive).toBe(true);
  expect(sdkFabric.weave?.[0]?.scope).toBe("importers");
  expect(sdkFabric.weave?.[0]?.includeTransitive).toBe(true);
  expect(sdkFabric.weave?.[1]?.scope).toBe("module");
  expect(sdkFabric.weave?.[1]?.includeTransitive).toBe(false);

  // 3. DI-backed built-in injectable aspect factories
  expect(isStaticAspectFactory(injectableReadCacheAspect)).toBe(true);
  expect(isStaticAspectFactory(injectableCacheInvalidationAspect)).toBe(true);
  expect(isStaticAspectFactory(injectableRateLimitAspect)).toBe(true);
  expect(isStaticAspectFactory(injectableMetricsAspect)).toBe(true);
  expect(getStaticAspectMeta(injectableReadCacheAspect)?.optionsStrategy).toBe("merge");
  expect(getStaticAspectMeta(injectableCacheInvalidationAspect)?.optionsStrategy).toBe("merge");
  expect(getStaticAspectMeta(injectableRateLimitAspect)?.optionsStrategy).toBe("merge");
  expect(getStaticAspectMeta(injectableMetricsAspect)?.optionsStrategy).toBe("merge");
  expect(getInjectableAspectMeta(injectableReadCacheAspect)?.deps).toEqual([READ_CACHE_STORE]);
  expect(getInjectableAspectMeta(injectableCacheInvalidationAspect)?.deps).toEqual([READ_CACHE_STORE]);
  expect(getInjectableAspectMeta(injectableRateLimitAspect)?.deps).toEqual([RATE_LIMIT_STORE]);
  expect(getInjectableAspectMeta(injectableMetricsAspect)?.deps).toEqual([METRICS_COLLECTOR]);

  const cacheStore = createInMemoryReadCacheStore();
  const rlStore = createInMemoryRateLimitStore();
  const metricsCollector = createInMemoryMetricsCollector();

  const uninstantiatedCache = injectableReadCacheAspect({ ttlSeconds: 30, excludeKeyFields: ["traceId"] });
  expect(() => uninstantiatedCache({ kind: "route", name: "GET /items", input: {} }, () => "x")).toThrow(
    "ASPECT_DI_NOT_INSTANTIATED",
  );

  const boundCache = uninstantiatedCache.instantiate(cacheStore);
  const boundInvalidate = injectableCacheInvalidationAspect().instantiate(cacheStore);
  const boundRl = injectableRateLimitAspect({ limit: 1, windowMs: 5_000 }).instantiate(rlStore);
  const boundMetrics = injectableMetricsAspect().instantiate(metricsCollector);

  const getTarget = Object.freeze({
    kind: "route" as const,
    name: "GET /items",
    module: "catalog",
    moduleTags: Object.freeze([]),
    httpMethod: "GET" as const,
    cacheTags: Object.freeze(["catalog:items"]),
  });
  let loads = 0;
  await invokeAspect(
    { kind: "route", name: "GET /items", input: { page: 1, traceId: "t-a" }, target: getTarget },
    boundCache,
    async () => {
      loads += 1;
      return { page: 1, count: 10 };
    },
  );
  await invokeAspect(
    { kind: "route", name: "GET /items", input: { page: 1, traceId: "t-b" }, target: getTarget },
    boundCache,
    async () => {
      loads += 1;
      return { page: 1, count: 99 };
    },
  );
  expect(loads).toBe(1);

  const cmdTarget = Object.freeze({
    kind: "command" as const,
    name: "catalog.createItem",
    module: "catalog",
    moduleTags: Object.freeze([]),
    invalidateTags: Object.freeze(["catalog:items"]),
  });
  const frozenCmdOut = Object.freeze({ id: "item-1" });
  const cmdGot = await invokeAspect(
    { kind: "command", name: "catalog.createItem", input: {}, target: cmdTarget },
    boundInvalidate,
    async () => invokeAspect({ kind: "command", name: "catalog.createItem", input: {}, target: cmdTarget }, boundMetrics, async () => frozenCmdOut),
  );
  expect(Object.is(cmdGot, frozenCmdOut)).toBe(true);
  expect(metricsCollector.snapshot()[0]?.ok).toBe(1);

  // Cache should have been invalidated via target.invalidateTags
  await invokeAspect(
    { kind: "route", name: "GET /items", input: { page: 1, traceId: "t-c" }, target: getTarget },
    boundCache,
    async () => {
      loads += 1;
      return { page: 1, count: 11 };
    },
  );
  expect(loads).toBe(2);

  await invokeAspect({ kind: "route", name: "GET /rl", input: {} }, boundRl, async () => "ok");
  await expect(invokeAspect({ kind: "route", name: "GET /rl", input: {} }, boundRl, async () => "no")).rejects.toThrow(
    "ASPECT_RATE_LIMITED",
  );

  // 4. Runtime contract parity: multipleOf, notOneOf, string pattern, cross-field rules
  const rangeContract = createContractAspect({
    requiresFields: [
      { path: "lotSize", rule: { multipleOf: 100, positive: true } },
      { path: "currency", rule: { pattern: "^[A-Z]{3}$", notOneOf: ["XXX"] } },
      { path: "minPrice", rule: { lessThanOrEqualField: "maxPrice" } },
      { path: "sourceAccount", rule: { notEqualsField: "targetAccount" } },
      { path: "confirmCode", rule: { equalsField: "code" } },
    ],
  });
  expect(
    await invokeAspect(
      {
        kind: "command",
        name: "trade.place",
        input: {
          lotSize: 300,
          currency: "USD",
          minPrice: 10,
          maxPrice: 20,
          sourceAccount: "acc-1",
          targetAccount: "acc-2",
          code: "CONFIRM",
          confirmCode: "CONFIRM",
        },
      },
      rangeContract,
      async () => frozenCmdOut,
    ),
  ).toBe(frozenCmdOut);

  await expect(
    invokeAspect(
      { kind: "command", name: "trade.place", input: { lotSize: 150, currency: "USD" } },
      rangeContract,
      async () => frozenCmdOut,
    ),
  ).rejects.toMatchObject({ code: "ASPECT_PRECONDITION_FAILED" });

  await expect(
    invokeAspect(
      { kind: "command", name: "trade.place", input: { lotSize: 100, currency: "XXX" } },
      rangeContract,
      async () => frozenCmdOut,
    ),
  ).rejects.toMatchObject({ code: "ASPECT_PRECONDITION_FAILED" });

  await expect(
    invokeAspect(
      { kind: "command", name: "trade.place", input: { lotSize: 100, currency: "USD", minPrice: 30, maxPrice: 20 } },
      rangeContract,
      async () => frozenCmdOut,
    ),
  ).rejects.toMatchObject({ code: "ASPECT_PRECONDITION_FAILED" });

  // Combined dotted includeFields + excludeFields does not leak excluded nested field or mutate input
  const nestedInput = { meta: { user: { id: "u1", secret: "s1" } }, extra: true };
  const kCombo1 = createDeterministicCacheKey("users.get", nestedInput, {
    includeFields: ["meta.user"],
    excludeFields: ["meta.user.secret"],
  });
  const kCombo2 = createDeterministicCacheKey(
    "users.get",
    { meta: { user: { id: "u1", secret: "s2" } }, extra: false },
    {
      includeFields: ["meta.user"],
      excludeFields: ["meta.user.secret"],
    },
  );
  expect(kCombo1).toBe(kCombo2);
  expect(nestedInput.meta.user.secret).toBe("s1");

  // Cross-field ordering fails closed on mismatched types (parity with AOT contract-codegen)
  await expect(
    invokeAspect(
      { kind: "command", name: "trade.place", input: { lotSize: 100, currency: "USD", minPrice: "5", maxPrice: 10 } },
      rangeContract,
      async () => frozenCmdOut,
    ),
  ).rejects.toMatchObject({ code: "ASPECT_PRECONDITION_FAILED" });
});

test("Wave 8: unified DI store tokens, readCacheAspect [CacheKey] projection, defineControllerFabric, stateful opt-in, and suppressDiagnostics metadata", async () => {
  const {
    METRICS_COLLECTOR,
    METRICS_COLLECTOR_PORT,
    RATE_LIMIT_STORE,
    RATE_LIMIT_STORE_PORT,
    READ_CACHE_STORE,
    READ_CACHE_STORE_PORT,
    createInMemoryReadCacheStore,
    defineControllerFabric,
    defineStaticAspect,
    getStaticAspectMeta,
    readCacheAspect,
  } = await import("./aspects");
  const {
    Command,
    Controller,
    Get,
    Job,
    Module,
    getCommandMeta,
    getControllerMeta,
    getJobMeta,
    getModuleMeta,
    getRoutes,
  } = await import("./decorators");

  // 1. Canonical DI token singleton equivalence across built-in aspect factories
  expect(READ_CACHE_STORE).toBe(READ_CACHE_STORE_PORT);
  expect(RATE_LIMIT_STORE).toBe(RATE_LIMIT_STORE_PORT);
  expect(METRICS_COLLECTOR_PORT).toBe(METRICS_COLLECTOR);

  // 2. readCacheAspect [CacheKey] / [NotCacheKey] projection with tenant isolation
  const store = createInMemoryReadCacheStore();
  const projectedCache = readCacheAspect({
    ttlSeconds: 45,
    includeKeyFields: ["filter.status", "page"],
    excludeKeyFields: ["traceId"],
    ignoreUndefinedKeyFields: true,
  }).instantiate(store);

  let runs = 0;
  const hit1 = await invokeAspect(
    {
      kind: "route",
      name: "GET /orders",
      input: { page: 1, filter: { status: "open", debug: true }, traceId: "req-1", cursor: undefined },
      requestContext: { tenantId: "tenant-1" },
    },
    projectedCache,
    async () => {
      runs += 1;
      return { items: ["ord-1"] };
    },
  );
  const hit2 = await invokeAspect(
    {
      kind: "route",
      name: "GET /orders",
      input: { page: 1, filter: { status: "open", debug: false }, traceId: "req-2" },
      requestContext: { tenantId: "tenant-1" },
    },
    projectedCache,
    async () => {
      runs += 1;
      return { items: ["ord-2"] };
    },
  );
  expect(hit1).toEqual({ items: ["ord-1"] });
  expect(hit2).toEqual({ items: ["ord-1"] });
  expect(runs).toBe(1);

  // 3. Audited stateful static aspect metadata freezes cleanly
  const statefulSampler = defineStaticAspect(
    {
      effectKind: "observer",
      role: "telemetry",
      stateful: { reason: "Process-local adaptive sampling counter" },
    },
    async (_ctx, next) => await next(),
  );
  expect(getStaticAspectMeta(statefulSampler)?.stateful).toEqual({
    reason: "Process-local adaptive sampling counter",
  });
  expect(Object.isFrozen(getStaticAspectMeta(statefulSampler)?.stateful)).toBe(true);

  // 4. defineControllerFabric & suppressDiagnostics metadata round-trip
  expect(() => defineControllerFabric({})).toThrow("defineControllerFabric requires at least one");
  const ctrlFabric = defineControllerFabric({
    verify: {
      forbidControllerWriteSql: true,
      codeMetrics: { maxCyclomaticComplexity: 10, maxLinesOfCode: 80 },
    },
    weave: [
      {
        id: "ctrl-sampler",
        aspect: statefulSampler,
        httpMethods: ["GET"],
      },
    ],
  });
  expect(Object.isFrozen(ctrlFabric)).toBe(true);

  @Controller({
    path: "/orders",
    fabric: ctrlFabric,
    suppressDiagnostics: [{ code: "SC4249", reason: "Legacy aggregation controller scheduled for Q1 split" }],
  })
  class OrdersController {
    @Get("/", {
      auth: "authenticated",
      suppressDiagnostics: [{ code: "SC4221", reason: "Generated projection route" }],
    })
    list() {
      return [];
    }
  }

  @Command({
    name: "orders.archive",
    permission: "orders:archive",
    suppressDiagnostics: [{ code: "SC4222", reason: "Invoked by external cron bridge" }],
  })
  class ArchiveOrdersCommand {}

  @Job({
    name: "orders.reconcile",
    suppressDiagnostics: [{ code: "SC4249", reason: "Batch reconciliation workflow" }],
  })
  class ReconcileOrdersJob {}

  @Module({
    name: "orders",
    controllers: [OrdersController],
    commands: [ArchiveOrdersCommand],
    jobs: [ReconcileOrdersJob],
    suppressDiagnostics: [{ code: "SC4220", reason: "Monolithic domain module during incremental split" }],
  })
  class OrdersModule {}

  expect(getControllerMeta(OrdersController)?.fabric).toBe(ctrlFabric);
  expect(getControllerMeta(OrdersController)?.suppressDiagnostics?.[0]?.code).toBe("SC4249");
  expect(getRoutes(OrdersController)[0]?.suppressDiagnostics?.[0]?.code).toBe("SC4221");
  expect(getCommandMeta(ArchiveOrdersCommand)?.suppressDiagnostics?.[0]?.code).toBe("SC4222");
  expect(getJobMeta(ReconcileOrdersJob)?.suppressDiagnostics?.[0]?.code).toBe("SC4249");
  expect(getModuleMeta(OrdersModule)?.suppressDiagnostics?.[0]?.code).toBe("SC4220");
});

test("Wave 10: HTTP envelope normalization for contracts & cache keys, and createRoutePermissionAspect static authz metadata", async () => {
  const { createRoutePermissionAspect } = await import("./route_permission");

  const permAspect = createRoutePermissionAspect({
    getGrantedPermissions: () => ["orders:read"],
  });
  expect(getStaticAspectMeta(permAspect)).toEqual({
    effectKind: "guard",
    role: "authz",
  });

  const envReq1 = {
    body: undefined,
    params: { tenantSlug: "acme" },
    query: { status: "PAID", _ts: "1001" },
    headers: { "x-request-id": "req-uuid-1", traceparent: "00-aaaa-bbbb-01" },
    cookie: { sid: "c1" },
    context: { requestId: "req-uuid-1", identity: { tenantId: "t1" } },
    requestContext: { requestId: "req-uuid-1", identity: { tenantId: "t1" } },
    request: new Request("http://localhost/acme/orders?status=PAID&_ts=1001"),
  };
  const envReq2 = {
    body: undefined,
    params: { tenantSlug: "acme" },
    query: { status: "PAID", _ts: "2002" },
    headers: { "x-request-id": "req-uuid-2", traceparent: "00-cccc-dddd-01" },
    cookie: { sid: "c2" },
    context: { requestId: "req-uuid-2", identity: { tenantId: "t1" } },
    requestContext: { requestId: "req-uuid-2", identity: { tenantId: "t1" } },
    request: new Request("http://localhost/acme/orders?status=PAID&_ts=2002"),
  };

  const cleanEnv1 = { ...envReq1, query: { status: "PAID" } };
  const cleanEnv2 = { ...envReq2, query: { status: "PAID" } };
  expect(createDeterministicCacheKey("GET /orders", cleanEnv1)).toBe(
    createDeterministicCacheKey("GET /orders", cleanEnv2),
  );
  expect(
    createDeterministicCacheKey("GET /orders", envReq1, { excludeFields: ["_ts"] }),
  ).toBe(
    createDeterministicCacheKey("GET /orders", envReq2, { excludeFields: ["_ts"] }),
  );
  expect(
    createDeterministicCacheKey("GET /orders", envReq1, { includeFields: ["tenantSlug", "status"] }),
  ).toBe(
    createDeterministicCacheKey("GET /orders", envReq2, { includeFields: ["tenantSlug", "status"] }),
  );

  const httpContract = createContractAspect({
    requiresFields: [
      { path: "orderId", rule: { uuid: true } },
      { path: "minQty", rule: { min: 1, lessThanOrEqualField: "maxQty" } },
      { path: "note", rule: { trimmed: true } },
    ],
  });
  const frozenOut = Object.freeze({ ok: true });
  expect(
    await invokeAspect(
      {
        kind: "command",
        name: "orders.quote",
        input: {
          params: { orderId: "550e8400-e29b-41d4-a716-446655440000" },
          query: { minQty: 2, maxQty: 5 },
          body: { note: "rush" },
        },
      },
      httpContract,
      async () => frozenOut,
    ),
  ).toBe(frozenOut);

  await expect(
    invokeAspect(
      {
        kind: "command",
        name: "orders.quote",
        input: {
          params: { orderId: "550e8400-e29b-41d4-a716-446655440000" },
          query: { minQty: 8, maxQty: 5 },
          body: { note: "rush" },
        },
      },
      httpContract,
      async () => frozenOut,
    ),
  ).rejects.toMatchObject({ code: "ASPECT_PRECONDITION_FAILED" });
});

test("First-class cancellation: AbortError does not trip circuit breaker and tags supacloud.cancelled on OTel spans", async () => {
  const { isCancellationError } = await import("./aspects");
  expect(isCancellationError(new DOMException("aborted", "AbortError"))).toBe(true);
  expect(isCancellationError({ _tag: "Interrupt" })).toBe(true);
  expect(isCancellationError(new Error("real 503 failure"))).toBe(false);

  const states: string[] = [];
  const breaker = createCircuitBreakerAspect({
    failureThreshold: 1,
    resetTimeoutMs: 5000,
    onStateChange: (state) => states.push(state),
  });
  await expect(
    invokeAspect(
      { kind: "route", name: "GET /cancel", input: {} },
      breaker,
      async () => {
        throw new DOMException("Client closed connection", "AbortError");
      },
    ),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(states).toEqual([]);

  const okResult = await invokeAspect(
    { kind: "route", name: "GET /cancel", input: {} },
    breaker,
    async () => ({ ok: true }),
  );
  expect(okResult).toEqual({ ok: true });

  const spans: DefaultAspectLogRecord[] | OtelAspectSpanRecord[] = [];
  const otel = createOtelAspect({
    onSpan: (span) => {
      (spans as OtelAspectSpanRecord[]).push(span);
    },
  });
  await expect(
    invokeAspect(
      { kind: "route", name: "GET /cancel", input: {} },
      otel,
      async () => {
        throw new DOMException("Client closed connection", "AbortError");
      },
    ),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect((spans as OtelAspectSpanRecord[])[0]?.attributes["supacloud.cancelled"]).toBe(true);
});

test("Wave-3 Metalama 2026.1/2024.2 runtime: cache long-key 128-char compression, schemaVersion, fail-open store resilience, L1 deep-freeze, @Internal, and targeted suppressDiagnostics", async () => {
  const {
    DEFAULT_MAX_CACHE_KEY_LENGTH,
    compressLongCacheKey,
    createInMemoryReadCacheStore,
    createReadCacheAspect,
    defineStaticAspect,
    getStaticAspectMeta,
    readCacheAspect,
  } = await import("./aspects");
  const {
    Injectable,
    Internal,
    Module,
    getInjectableMeta,
    getInternalMeta,
    getModuleMeta,
  } = await import("./decorators");

  // 1. Long-key deterministic compression (default 128 chars) preserving Redis hash tags & tenant scope prefix
  expect(DEFAULT_MAX_CACHE_KEY_LENGTH).toBe(128);
  const longInputA = "x".repeat(260);
  const longInputB = `${"x".repeat(259)}y`;
  const rawKeyA = `{orders}:tenant:acme-corp:v2:route:orders.list:${longInputA}`;
  const rawKeyB = `{orders}:tenant:acme-corp:v2:route:orders.list:${longInputB}`;
  const compressedA = compressLongCacheKey(rawKeyA);
  const compressedB = compressLongCacheKey(rawKeyB);
  expect(compressedA.length).toBeLessThanOrEqual(128);
  expect(compressedA.startsWith("{orders}:tenant:acme-corp:v2:")).toBe(true);
  expect(compressedA).toContain("#h:");
  expect(compressedA).not.toBe(compressedB);
  expect(compressLongCacheKey(rawKeyA, 0)).toBe(rawKeyA);
  expect(compressLongCacheKey(rawKeyA, Number.POSITIVE_INFINITY)).toBe(rawKeyA);

  // 2. L1 createInMemoryReadCacheStore deepFreezeCacheSnapshot anti-mutation safety
  const frozenStore = createInMemoryReadCacheStore({ freezeSnapshots: true });
  const mutableSource = { items: [{ id: "o-1", qty: 2 }], total: 1 };
  await frozenStore.set("orders:1", mutableSource, 60);
  mutableSource.items[0]!.qty = 999;
  const cachedHit = (await frozenStore.get("orders:1")) as typeof mutableSource;
  expect(cachedHit.items[0]!.qty).toBe(2);
  expect(Object.isFrozen(cachedHit)).toBe(true);
  expect(Object.isFrozen(cachedHit.items)).toBe(true);
  expect(Object.isFrozen(cachedHit.items[0])).toBe(true);
  expect(() => {
    (cachedHit as { total: number }).total = 42;
  }).toThrow();

  const unfrozenStore = createInMemoryReadCacheStore({ freezeSnapshots: false });
  await unfrozenStore.set("orders:raw", { count: 1 }, 60);
  expect(Object.isFrozen(await unfrozenStore.get("orders:raw"))).toBe(false);

  // 3. schemaVersion rolling upgrade isolation while keeping tenant prefix eviction intact
  const seenKeys: string[] = [];
  const baseMem = createInMemoryReadCacheStore();
  const trackingStore = {
    get: (k: string) => {
      seenKeys.push(k);
      return baseMem.get(k);
    },
    set: (k: string, v: unknown, ttl: number) => baseMem.set(k, v, ttl),
    deleteByPrefix: (p: string) => baseMem.deleteByPrefix!(p),
  };
  const cacheV1 = readCacheAspect({ ttlSeconds: 60, schemaVersion: 1, maxKeyLength: 96 }).instantiate(trackingStore);
  const cacheV2 = readCacheAspect({ ttlSeconds: 60, schemaVersion: 2, maxKeyLength: 96 }).instantiate(trackingStore);
  const overlongCtx = {
    kind: "route" as const,
    name: "GET /orders/search",
    input: { filter: "q".repeat(180) },
    requestContext: { tenantId: "t-88" },
  };
  let loaderCalls = 0;
  expect(
    await invokeAspect(overlongCtx, cacheV1, async () => {
      loaderCalls += 1;
      return { v: 1 };
    }),
  ).toEqual({ v: 1 });
  expect(
    await invokeAspect(overlongCtx, cacheV1, async () => {
      loaderCalls += 1;
      return { v: 99 };
    }),
  ).toEqual({ v: 1 });
  expect(loaderCalls).toBe(1);
  expect(seenKeys[0]!.length).toBeLessThanOrEqual(96);
  expect(seenKeys[0]!.startsWith("tenant:t-88:v1:")).toBe(true);

  expect(
    await invokeAspect(overlongCtx, cacheV2, async () => {
      loaderCalls += 1;
      return { v: 2 };
    }),
  ).toEqual({ v: 2 });
  expect(loaderCalls).toBe(2);
  expect(await trackingStore.deleteByPrefix("tenant:t-88:")).toBe(2);

  // 4. Distributed cache store transient error resilience (default onStoreError: "bypass", while missing tenant identity stays fail-closed!)
  const cacheErrors: string[] = [];
  const brokenStore = {
    async get() {
      throw new Error("ECONNRESET redisread");
    },
    async set() {
      throw new Error("ECONNRESET rediswrite");
    },
    async registerTags() {
      throw new Error("ECONNRESET redistags");
    },
  };
  const resilientCache = createReadCacheAspect({
    store: brokenStore,
    ttlSeconds: 30,
    varyBy: "tenant",
    tags: ["orders:list"],
    onCacheError: (_err, op) => {
      cacheErrors.push(op);
    },
  });
  // Fail-closed identity check still throws synchronously
  await expect(
    invokeAspect({ kind: "route", name: "GET /orders", input: {} }, resilientCache, async () => ({ ok: true })),
  ).rejects.toThrow("ASPECT_CACHE_IDENTITY_REQUIRED");

  // With valid tenant claim, broken Redis gracefully falls back to next()
  const fallbackOut = await invokeAspect(
    { kind: "route", name: "GET /orders", input: {}, requestContext: { tenantId: "t-1" } },
    resilientCache,
    async () => ({ items: ["live-db"] }),
  );
  expect(fallbackOut).toEqual({ items: ["live-db"] });
  expect(cacheErrors).toEqual(["get", "set"]);

  const strictCache = createReadCacheAspect({
    store: brokenStore,
    ttlSeconds: 30,
    onStoreError: "throw",
  });
  await expect(
    invokeAspect({ kind: "route", name: "GET /orders", input: {} }, strictCache, async () => ({ ok: true })),
  ).rejects.toThrow("ECONNRESET redisread");

  // 5. @Internal decorator & targeted suppressDiagnostics metadata
  @Internal({ reason: "Core ledger engine", allowModules: ["billing-settlement"], allowTags: ["tier:pci"] })
  @Injectable({ internal: { reason: "Core ledger engine", allowModules: ["billing-settlement"], allowTags: ["tier:pci"] } })
  class LedgerPostingEngine {}

  expect(getInternalMeta(LedgerPostingEngine)).toEqual({
    reason: "Core ledger engine",
    allowModules: ["billing-settlement"],
    allowTags: ["tier:pci"],
  });
  expect(getInjectableMeta(LedgerPostingEngine)?.internal?.allowModules).toEqual(["billing-settlement"]);

  const internalAspect = defineStaticAspect(
    { effectKind: "observer", internal: { reason: "Internal audit hook", allowModules: ["audit-core"] } },
    async (_ctx, next) => await next(),
  );
  expect(getStaticAspectMeta(internalAspect)?.internal).toEqual({
    reason: "Internal audit hook",
    allowModules: ["audit-core"],
  });

  @Module({
    name: "orders",
    suppressDiagnostics: [{ code: "SC4201", target: "legacy-sdk", reason: "Scoped waiver only for legacy-sdk adapter" }],
  })
  class ScopedSuppressedModule {}
  expect(getModuleMeta(ScopedSuppressedModule)?.suppressDiagnostics?.[0]?.target).toBe("legacy-sdk");
});

