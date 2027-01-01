# @supacloud/host

Zero-framework native `Bun.serve` runtime host (`bun-native`) for TypeScript applications and workers compiled with `@supacloud/compiler`.

See the [Application Framework & Native Host Guide](../../docs/application-framework.md), [Static AOP Specification](../../docs/architecture/static-aop.md), and [Two-Mode PublishAot Governance](../../docs/architecture/tiered-aot-governance.md) for end-to-end architecture and governance rules.

## Subpath Exports & `.aot.ts` Leading Conditions

| Import Path | Leading `"aot"` Artifact | Responsibility |
| --- | --- | --- |
| `@supacloud/host` | `dist/index.aot.ts` | `createApplication` (`createBunNativeApplication`), `createModelHost`, `createLiteDevHost`, `createMemorySandbox`, `createHttpPolicySuite`, `createSupAuthRequestContext`, `createWorker`, `startBunNativeCluster`, Effect & Command pipelines, and `t` schema builders |
| `@supacloud/host/router` | `dist/router.aot.ts` | Standalone zero-allocation segment/pattern router (`createBunNativeRouter`, `matchNativeRouteSegments`, `parseCookieHeader`, `parseLowercaseHeaders`) |
| `@supacloud/host/schema` | `dist/schema.aot.ts` | TypeBox-backed static HTTP coercion builders (`t.*`, `Type`, `Static`, `UnwrapSchema`, `defineRouteContract`, `defineJsonContract`, `HostStatus`) |

Under `__SUPACLOUD_PURE_AOT__=true` (`publishAot: true` / `aotProfile: "strict"` or Stage-2 `native-aot`), `@supacloud/host` dead-code-eliminates runtime TypeBox `Value.Check` / `Value.Clean` fallback branches while preserving 100% zero-eval execution (`verifyZeroEval`).

## 1. Quick Start (`createApplication`)

```ts
import { createApplication } from "@supacloud/host";
import { createCompiledModules } from "./generated/application";

export const app = createApplication({
  name: "orders-api",
  modules: createCompiledModules(),
  deps: {},
  commandGovernance: {
    authorize: async (invocation) => {
      await verifyPermission(invocation.requestContext, invocation.command.permission);
    },
    idempotency: async (invocation, next) => idempotencyStore.run(invocation, next),
    transaction: async (invocation, next) => transactionManager.run(invocation, next),
    audit: {
      succeeded: async (invocation, result) => auditStore.recordSuccess(invocation, result),
      failed: async (invocation, error) => auditStore.recordFailure(invocation, error),
    },
  },
  healthProbes: { livenessPath: "/health/live", readinessPath: "/health/ready" },
  documentation: { openapi: { path: "/openapi.json" } },
});

// Serve on native Bun.serve (or call app.handle(request) in tests / Edge Functions)
const server = app.listen({ hostname: "127.0.0.1", port: 3000 });
```

## 2. Static HTTP Coercion Schemas (`t.*`)

Use `t` from `@supacloud/host` (or `@supacloud/host/schema`) instead of runtime TypeBox `Transform`/`Codec` callbacks (`SC4101`) so `@supacloud/compiler` emits zero-allocation static AOT decoders and single-pass JSON serializers:

```ts
import { t, type Static } from "@supacloud/host";

export const ListOrdersQuery = t.Object({
  page: t.Optional(t.IntegerString({ minimum: 1 })),
  includeArchived: t.Optional(t.BooleanString()),
  tags: t.Optional(t.ArrayString(t.String())),
  status: t.Optional(t.UnionEnum(["draft", "approved", "cancelled"] as const)),
});

export type ListOrdersQueryDto = Static<typeof ListOrdersQuery>;
```

Supported coercion helpers: `t.Numeric`, `t.IntegerString`, `t.BooleanString`, `t.ArrayString`, `t.ObjectString`, `t.NumericEnum`, `t.Nullable`, `t.MaybeEmpty`, and `t.UnionEnum`.

## 3. HTTP Policy Suite, SupAuth, Model Host & Multi-Worker Cluster

- **HTTP Policies (`createHttpPolicySuite`)**: Built-in `authenticated`, `tenant`, `permission`, `rateLimit`, `cache`, and `bodyLimit` policies backed by memory (`createMemoryHttpCacheStore`, `createMemoryHttpRateLimitStore`) or PostgreSQL (`createPostgresHttpPolicyStores`).
- **Unified Identity (`createSupAuthRequestContext`)**: Single-microtask WebCrypto JWS verifier binding verified `SupAuthIdentity` and local `resolveAccess` membership onto `REQUEST_CONTEXT`.
- **ZenStack Model Host (`createModelHost` / `createLiteDevHost`)**: Wires verified non-superuser / non-`BYPASSRLS` PostgreSQL roles (`verifyModelHostRole`), identity-bound read facades, and transactional durable `@Command` execution across HTTP and `host.worker(claim, signal)`.
- **Multi-Worker ReusePort Cluster (`startBunNativeCluster`)**: Spawns supervised `Bun.Worker` listeners sharing sockets via Linux `SO_REUSEPORT` (`reusePort: true`).
- **Queue Workers (`createWorker` / `createGovernedQueueWorker`)**: Executes compiled `@Job` pipelines over PGMQ or custom `WorkerQueuePort` adapters, routing deterministic protocol rejections (`isNonRetryableAspectProtocolError`) straight to dead-letter queues without burning retry budgets.

`createTieredQueuePort` defaults to `pgmq` with a single PostgreSQL queue. Provide a `pgmq` port and an optional lazy `federatedPgmq` factory using `createBunPgmqQueuePort` and `createFederatedPgmqQueuePort` from `@supacloud/db/bun`. Set `SUPACLOUD_QUEUE_DRIVER=federated-pgmq` to switch producers and workers without changing `@Job` handlers. Leases settle on their original backend. During cutover the worker alternates with the old local queue even under sustained traffic, backing off for `fallbackDrainIdleCheckMs` after an empty local read.

Use `send(payload, 0, { jobKey })` for retriable writes with the tenant `pgmq_public.send_idempotent` module. A job key pins the send to a single ledger (FNV-1a over the key modulo the sorted cell IDs), overriding `partitionKey`. Unkeyed writes only fail over on explicit connection refusal. **Before changing drivers or cell membership**, pause producers and resolve pending retries on the original topology. There is no cross-database deduplication or shared transaction. Keep transactional enqueues in the business database transaction, and keep job side effects idempotent.

`createMicroBatchPgmqProducer` is for unkeyed writes. Its limits include the in-flight batch (`maxPending` defaults to four batches, `maxPendingBytes` to 16 MiB of JSON). On `MICRO_BATCH_PGMQ_BACKPRESSURE`, slow the source or return a retryable overload response. A resolved enqueue, not admission into memory, confirms persistence. Drain `close()` on shutdown.

For a shared worker, pass a trusted binding for each **independent** project queue to `createFairTenantQueuePort`, then pass that port to `createGovernedQueueWorker`. Never derive project identity from the payload. Use `message.id` as the opaque claim/settlement ID and `message.tenantId` for tenant context.

```ts
const queue = createFairTenantQueuePort({
  maxInFlight: 24,
  settings: { max_attempts: 4, default_visibility_timeout_sec: 120 },
  tenants: [
    { tenantId: "alpha", queue: alphaPort, maxInFlight: 16, weight: 2, rateLimitPerMinute: 600, burst: 10 },
    { tenantId: "beta", queue: betaPort, maxInFlight: 8 },
  ],
});
```

Concurrency and token-bucket permits are reserved before polling, with one lease per read. Set an explicit `burst` for rate-limited queues (default: tenant concurrency). For multiple processes, supply `replica: { index, count }` with a unique zero-based slot, identical bindings and a fixed replica count. Budgets are divided statically; stopped slots do not lend permits, and restart refills local tokens. This is not a distributed lease coordinator. Use separate bindings and worker pools for slow work; choose a visibility timeout longer than execution. Malformed claims and exhausted retries go to the originating queue's archive. A missing settlement receipt is an error, not proof of rollback.

<a id="static-route-registration-migration"></a>
## 4. Static Route Registration Migration

`@supacloud/host` requires every compiled HTTP module descriptor to expose the compiler-generated `registerRoutes(register)` callback (`directInvokerZeroArg` / `directInvokerPositional` / `directInvokerFast`) and does not traverse legacy `controllers[].routes[]` arrays at startup:

1. Upgrade `@supacloud/compiler` and `@supacloud/host` together in `package.json`.
2. If migrating from the retired `@supacloud/elysia` adapter or single-schema `response: Schema` declarations, run `bunx supacloud-compiler migrate --write`.
3. Regenerate static artifacts (`bunx supacloud-compiler compile` or `bun run check`) so `generated/application.ts` emits `registerRoutes` and monomorphic AOT decoders/serializers.
