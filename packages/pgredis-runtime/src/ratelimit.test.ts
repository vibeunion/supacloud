import { createHmac } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { createPgredisRuntimeApp } from "./app";
import type { TenantCache } from "./cache-registry";
import type { TenantRateLimitPrimitives } from "./ratelimit-store";

const signingSecret = "internal-token-".padEnd(32, "x");

function mintCapability(projectRef = "tenant-a", scope: "cache" | "ratelimit" | "all" = "ratelimit"): string {
  const issuedAt = Date.now();
  const payload = Buffer.from(JSON.stringify({
    v: 1,
    aud: "pgredis-runtime",
    scope,
    projectRef,
    sub: `${projectRef}_function`,
    iat: issuedAt,
    exp: issuedAt + 60_000,
  })).toString("base64url");
  return `${payload}.${createHmac("sha256", signingSecret).update(payload).digest("base64url")}`;
}

function stubCache(): TenantCache {
  return {
    async get() { return null; },
    async mget() { return new Map(); },
    async set() { return true; },
    async mset() {},
    async delete() { return true; },
    async ttl() { return null; },
    async getset() { return null; },
    async getdel() { return null; },
    async flush() { return 0; },
  };
}

function createMemoryRateLimitPrimitives(): TenantRateLimitPrimitives {
  const counters = new Map<string, number>();
  const fixedCounts = new Map<string, number>();

  return {
    async fixedWindowHit(key, options) {
      const count = (fixedCounts.get(key) ?? 0) + (options.cost ?? 1);
      fixedCounts.set(key, count);
      const allowed = count <= options.limit;
      return {
        allowed,
        limit: options.limit,
        count,
        remaining: Math.max(0, options.limit - count),
        resetAt: new Date(Date.now() + options.windowMs).toISOString(),
        retryAfterMs: allowed ? 0 : options.windowMs,
      };
    },
    async fixedWindowGet(key, options) {
      const count = fixedCounts.get(key);
      if (count === undefined) return null;
      return {
        allowed: count <= options.limit,
        limit: options.limit,
        count,
        remaining: Math.max(0, options.limit - count),
        resetAt: new Date(Date.now() + options.windowMs).toISOString(),
        retryAfterMs: 0,
      };
    },
    async fixedWindowBlock(_key, options) {
      return {
        allowed: false,
        limit: options.limit,
        count: options.count ?? options.limit,
        remaining: 0,
        resetAt: new Date(Date.now() + options.blockMs).toISOString(),
        retryAfterMs: options.blockMs,
      };
    },
    async fixedWindowReward(key, options) {
      const count = Math.max(0, (fixedCounts.get(key) ?? 0) - (options.cost ?? 1));
      fixedCounts.set(key, count);
      return {
        allowed: true,
        limit: options.limit,
        count,
        remaining: Math.max(0, options.limit - count),
        resetAt: new Date(Date.now() + options.windowMs).toISOString(),
        retryAfterMs: 0,
      };
    },
    async fixedWindowDelete(key) {
      return fixedCounts.delete(key);
    },
    async slidingWindowHit(key, options) {
      return this.fixedWindowHit(key, options);
    },
    async tokenBucketConsume(_key, options) {
      const cost = options.cost ?? 1;
      return {
        allowed: cost <= options.capacity,
        capacity: options.capacity,
        tokens: Math.max(0, options.capacity - cost),
        remaining: Math.max(0, options.capacity - cost),
        retryAfterMs: 0,
      };
    },
    async counterGet(key) {
      return counters.get(key) ?? null;
    },
    async counterSet(key, value) {
      counters.set(key, value);
      return value;
    },
    async counterIncr(key, amount = 1) {
      const next = (counters.get(key) ?? 0) + amount;
      counters.set(key, next);
      return next;
    },
    async counterDecr(key, amount = 1) {
      const next = (counters.get(key) ?? 0) - amount;
      counters.set(key, next);
      return next;
    },
    async counterDelete(key) {
      return counters.delete(key);
    },
    async cleanupExpired() {
      return 0;
    },
  };
}

describe("pgredis-runtime app ratelimit & counter primitives", () => {
  test("exposes fixed window, token bucket, and atomic counter endpoints via scoped capability", async () => {
    const ratelimit = createMemoryRateLimitPrimitives();
    const cache = stubCache();
    let releases = 0;

    const app = createPgredisRuntimeApp({
      signingSecret,
      capabilityMaxTtlMs: 600_000,
      maxValueBytes: 1024,
      maxTtlMs: 60_000,
      registry: {
        async acquire() {
          return { cache, ratelimit, release() { releases += 1; } };
        },
        size() { return 1; },
        snapshot() {
          return {
            activeTenants: 1,
            maxTenants: 4,
            connectionsPerTenant: 2,
            l1: {
              enabled: true as const,
              maxEntries: 100,
              ttlMs: 1000,
              hits: 0,
              misses: 0,
              negativeHits: 0,
              inflightReads: 0,
              coalescedReads: 0,
              bytes: 0,
              pausedTenants: 0,
            },
            tenants: [],
          };
        },
        async projectStatus(ref) {
          return {
            projectRef: ref,
            configured: true,
            active: true,
            configurationCurrent: true,
            leases: 0,
            lastUsedAt: null,
          };
        },
      },
    });

    const healthRes = await app.handle(new Request("http://localhost/health"));
    const health = await healthRes.json() as Record<string, unknown>;
    expect(health.rateLimit).toBe(false);
    expect(health.appRateLimitPrimitives).toBe(true);

    // Cache-only capability cannot invoke /internal/v1/ratelimit
    const cacheOnlyRes = await app.handle(new Request("http://localhost/internal/v1/ratelimit", {
      method: "POST",
      headers: {
        authorization: `Bearer ${mintCapability("tenant-a", "cache")}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ op: "counter_incr", key: "user:1:ai", amount: 1 }),
    }));
    expect(cacheOnlyRes.status).toBe(401);

    // RateLimit/All capability succeeds
    const rlAuth = `Bearer ${mintCapability("tenant-a", "all")}`;
    const hit1 = await (await app.handle(new Request("http://localhost/internal/v1/ratelimit", {
      method: "POST",
      headers: { authorization: rlAuth, "content-type": "application/json" },
      body: JSON.stringify({ op: "fixed_window_hit", key: "sms:+8613800000000", limit: 1, windowMs: 60_000 }),
    }))).json() as Record<string, unknown>;
    expect(hit1.allowed).toBe(true);

    const hit2 = await (await app.handle(new Request("http://localhost/internal/v1/ratelimit", {
      method: "POST",
      headers: { authorization: rlAuth, "content-type": "application/json" },
      body: JSON.stringify({ op: "fixed_window_hit", key: "sms:+8613800000000", limit: 1, windowMs: 60_000 }),
    }))).json() as Record<string, unknown>;
    expect(hit2.allowed).toBe(false);

    const cnt = await (await app.handle(new Request("http://localhost/internal/v1/ratelimit", {
      method: "POST",
      headers: { authorization: rlAuth, "content-type": "application/json" },
      body: JSON.stringify({ op: "counter_incr", key: "user:42:tokens", amount: 5 }),
    }))).json() as Record<string, unknown>;
    expect(cnt.value).toBe(5);
    expect(releases).toBe(3);
  });
});
