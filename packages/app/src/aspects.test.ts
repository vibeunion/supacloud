import { expect, test } from "bun:test";
import { join } from "node:path";
import { invokeAspect } from "./aspect";
import {
  createBulkheadAspect,
  createCircuitBreakerAspect,
  createCompiledRedactorAspect,
  createInMemoryReadCacheStore,
  createOtelAspect,
  createPgRedisCacheStore,
  createPgRedisRateLimitStore,
  createRateLimitAspect,
  createReadCacheAspect,
  createRedactionAspect,
  createTimeoutAspect,
  defaultRateLimitAspect,
  defaultStructuredLogAspect,
  defaultTimeoutAspect,
  defaultTimingAspect,
  getDefaultTimingSnapshot,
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
