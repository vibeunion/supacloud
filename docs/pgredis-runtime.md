# Private Cache & Rate-Limit Data Plane (`pgredis`)

[English](pgredis-runtime.md) | [简体中文](pgredis-runtime.zh-CN.md)

`pgredis` is SupaCloud's multi-tenant cache, atomic counter, and rate-limiting data plane consolidated directly inside **`crates/data-gateway` (`supacloud-data-gateway`, `127.0.0.1:9112`)**. It provides sub-millisecond zero-copy L1 reads with transactional PostgreSQL `LISTEN/NOTIFY` coherency without running a separate Redis cluster or exposing database credentials to Edge Function workers.

## 1. Internal HTTP Surface & Isolation Rules

Pingap never routes external internet traffic to `/internal/v1/*`. Only local trusted runtimes (`edge-runtime`, `worker-supervisor`, and `platformd`) access these endpoints using internal service authentication:

| Internal Endpoint | Method | Purpose |
| --- | --- | --- |
| `/internal/v1/cache` | `POST` | Request-scoped worker cache operations (`get`, `set`, `del`, `getset`, `incr`, `invalidateTags`, `clearNamespace`) |
| `/internal/v1/ratelimit` | `POST` | Atomic rate-limit evaluation (`fixed_window`, `sliding_window`, `token_bucket`, `concurrency`) |
| `/internal/v1/admin/status` | `GET` | Global L1 memory usage, active tenant listener count, and pool health |
| `/internal/v1/admin/metrics` | `GET` | Per-operation latency, L1 hit/miss counters, and `LISTEN` reconnect counters |
| `/internal/v1/admin/projects/{ref}/status` | `GET` | Project-scoped cache key counts, L1 occupancy, and coherency state |
| `/internal/v1/admin/projects/{ref}/refresh` | `POST` | Force L1 eviction and listener resynchronization for `{ref}` |
| `/internal/v1/admin/cache` & `/ratelimit` | `POST` | Audited Web Console BFF proxy actions (exact-key lookup/delete and `projectRef`-confirmed namespace flush) |

### Security & Ownership Invariants

- **Short-Lived Request Capabilities**: Edge Workers access cache primitives through `globalThis.SupaCloud.pgredis` or `@supacloud/app` DI tokens (`READ_CACHE_STORE` / `RATE_LIMIT_STORE`). The host injects a short-lived, single-project capability token per active request; workers never hold `role_<ref>` PostgreSQL passwords and cannot address another tenant's namespace.
- **Coherency on Reconnect**: Every cache mutation or tag/namespace flush writes the backing PostgreSQL table and emits `pg_notify` inside **one PostgreSQL transaction**. If the `LISTEN` socket drops or reconnects, `data-gateway` pauses L1 hits and flushes that tenant's L1 cache before resuming reads.
- **Strict Separation from Queues**: `pgredis` never stores durable background jobs or webhook outboxes; **PGMQ** owns durable messaging and **Pingap** owns edge ingress rate limiting.

## 2. Compile-Time Cache & Rate-Limit Governance (`SC4044` & `SC4045`)

`@supacloud/app` and `@supacloud/compiler` provide static DI-backed built-in aspect factories (`optionsStrategy: "merge"`, `inheritable: true`) that bind directly to `READ_CACHE_STORE` and `RATE_LIMIT_STORE`:

```ts
import {
  Controller,
  Get,
  Post,
  injectableCacheInvalidationAspect,
  injectableRateLimitAspect,
  injectableReadCacheAspect,
} from "@supacloud/app";

@Controller("/catalog", {
  aspects: [injectableRateLimitAspect({ limit: 120, windowSeconds: 60, algorithm: "sliding_window" })],
})
export class CatalogController {
  @Get("/items", {
    tags: ["catalog:items"],
    responses: { 200: CatalogListSchema },
    aspects: [
      injectableReadCacheAspect({
        ttlSeconds: 30,
        tags: ["catalog:items"],
        varyBy: "tenant",
        keyOptions: { excludeFields: ["traceId"], ignoreUndefined: true },
      }),
    ],
  })
  list() { /* ... */ }

  @Post("/items", {
    body: CreateCatalogItemSchema,
    responses: { 201: CatalogItemSchema },
    command: CreateCatalogItemCommand,
    invalidateTags: ["catalog:items"],
    aspects: [injectableCacheInvalidationAspect({ useTargetInvalidateTags: true })],
  })
  create() { /* ... */ }
}
```

### Static Compiler Enforcement

- **`SC4035` / `SC4105`**: Rejects weaving read-cache aspects onto non-`GET` routes or `@Command` write boundaries; ensures cache invalidation executes strictly after `next()` succeeds while preserving `Object.is` Command return identity.
- **`SC4044` (`cache-missing-tenant-vary`)**: Fails compilation when a multi-tenant route enables read caching without tenant scoping (`varyBy: "tenant"` / verified tenant identity). At runtime, missing identity fails closed with `ASPECT_CACHE_IDENTITY_REQUIRED` instead of falling back to a shared global key.
- **`SC4045` (`cache-tag-mismatch`)**: Cross-checks cache tag syntax and verifies that every invalidated tag corresponds to a declared read tag in the project catalog (and vice versa under `requireCacheGovernance`).
- **`DeterministicCacheKeyOptions`, `compiledCacheKey` (`SC4055`) & 128-Char Key Compression**: Hoists monomorphic cache-key projectors honoring `{ "x-cache-key": false }` while blocking credential/public-`@pii` leaks (`SC4055`), compresses keys above 128 chars via `compressLongCacheKey` (preserving `{slot}:` and `tenant:` prefixes), and supports `schemaVersion` plus deep-frozen L1 `freezeSnapshots`.

### 2.1 `CachingProfile` Registries, Two-Tier L1+L2 `LayeredReadCacheStore`, Cascading Tag DAG (`SC4057`), & Cluster `{hashTag}` Co-location

For read-heavy multi-tenant workloads, `@supacloud/app` and `@supacloud/compiler` provide full compile-time and runtime multi-tier caching topologies (`Metalama.Patterns.Caching 2026.1`–`2027.0` parity):

1. **Named `CachingProfile` & Stampede Lock Budgets (`SC4056`)**: Declare profiles under `supacloud.config.ts#cacheGovernance.profiles` and bind `CACHING_PROFILES` + `CACHE_LOCK_MANAGER`. `profileReadCacheAspect({ profile: "hot-catalog" })` folds profile defaults at compile time (`SC4056`) while supporting `isEnabled` bypass, `slidingExpirationSeconds`, `isOverloaded` SWR refresh backoff, and double-checked `acquireLockTimeoutMs` + `onLockTimeout: "throw" | "bypass" | "serve-stale"`.
2. **Two-Tier L1+L2 `createLayeredReadCacheStore` & Cascading Tag Dependency DAG (`SC4057`)**: Mounts a short-TTL in-process L1 hot shield in front of distributed `pgredis` L2 (defaulting to `readPreference: "prefer-primary"` so lagging replicas never repopulate L1 with stale reads, and evicting L2 strictly before L1). `cacheGovernance.tagDependencies` is checked at compile time for DAG cycles and `requireTagClosure` orphan tags (`SC4057`), expanding dependent tags both statically and at runtime (`expandTransitiveCacheTags`) with bounded concurrency.
3. **Sharded Cluster `{hashTag}` Slot Co-location & Storage Write Retry**: `createPgRedisCacheStore(client, { clusterHashTag: "catalog-shard", writeRetryAttempts: 2, writeRetryDelayMs: 5 })` co-locates data keys (`{catalog-shard}:<key>`) and tag-set keys (`{catalog-shard}:tag:<tag>`) into the exact same CRC16 hash slot—eliminating `CROSSSLOT` errors during multi-key `invalidateTag` `DEL` operations on sharded Redis / `pgredis` clusters—and absorbs transient storage I/O glitches without ever re-invoking aspect `next()`.

```ts
import {
  createInMemoryReadCacheStore,
  createLayeredReadCacheStore,
  createPgRedisCacheStore,
} from "@supacloud/app";

const l2 = createPgRedisCacheStore(pgRedisClient, {
  clusterHashTag: "catalog-shard",
  writeRetryAttempts: 2,
  writeRetryDelayMs: 5,
});

export const layeredCacheStore = createLayeredReadCacheStore({
  l1: createInMemoryReadCacheStore({ freezeSnapshots: true }),
  l2,
  l1MaxTtlSeconds: 3,
  readPreference: "prefer-primary",
  invalidationMaxConcurrency: 8,
  tagDependencies: {
    "catalog:root": ["catalog:items", "catalog:featured"],
  },
});
```

## 3. Web Console & Operator Runbook

Operators manage the cache plane via Web Console **Platform → Cache** (proxied through `platformd`) or `supacloud-admin`:

1. **Inspect Coherency**: Check tenant L1 hit ratio and `LISTEN` stream health when diagnosing stale reads.
2. **Exact-Key Eviction**: Evict a specific poisoned or outdated key within `{ref}` without flushing unrelated namespaces.
3. **Confirmed Namespace Flush**: Enter the exact `projectRef` to delete all persisted cache rows and broadcast `clearNamespace` atomically in one transaction.
