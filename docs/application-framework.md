# Application Framework & Native Host Guide

SupaCloud's optional application engineering stack brings NestJS-style modular organization, Angular-style static constructor DI, Micronaut-style ahead-of-time code generation, and Metalama-style compile-time Fabrics to TypeScript backends running on native `Bun.serve` (`@supacloud/host`) and Edge Workers.

For static DI semantics, compile-time AOP ceiling specifications, and tiered AOT derivation rules, see [architecture/static-aop.md](architecture/static-aop.md), [architecture/metalama-alignment.md](architecture/metalama-alignment.md), and [architecture/tiered-aot-governance.md](architecture/tiered-aot-governance.md).

## 1. Execution Pipeline & Core Packages

```text
TypeScript Declarations (@supacloud/app) + ZModel (zenstack/schema.zmodel)
  -> @supacloud/compiler (DI graph, Fabrics, SC1xxx–SC8xxx diagnostics, zero-eval AOT codegen)
    -> generated/* (monomorphic factories, TypeBox decoders, single-pass serializers, typed client)
      -> @supacloud/host (zero-Elysia native Bun.serve host; bytecode & native AOT ready)
        -> Stage-2 derive-binary (optional l1-balanced / l2-strict / l3-native-aot executable)
```

| Package | Responsibility |
| --- | --- |
| `@supacloud/app` | Decorators (`@Module`, `@Injectable`, `@Inject`, `@Controller`, `@Get`/`@Post`/..., `@Command`, `@Query`, `@Job`, `@Schedule`, `@InfraResource`, `@RequirePermission`), static AOP primitives (`defineStaticAspect`, `defineInjectableAspect`, `defineModuleFabric`, `defineTransitiveModuleFabric`), DI-backed built-in aspects, and built-in tokens (`DB_CLIENT`, `REQUEST_CONTEXT`, `JOB_CONTEXT`, `READ_CACHE_STORE`, `RATE_LIMIT_STORE`, `METRICS_COLLECTOR`). `@supacloud/app` and `@supacloud/app/core` stay Angular-free (`@supacloud/app/runtime` isolates optional Angular `inject()` bridging). |
| `@supacloud/compiler` | Static dependency/scope/boundary verifier, 7-tier Metalama Fabric weaver, monomorphic TypeBox AOT validator & JSON serializer emitter, tiered `aotProfile` (`balanced` \| `strict`) & `bundle/index.aot.ts` bundler, Stage-2 `derive-binary` builder, OpenAPI 3.1 generator, `.supacloud/ai-digest.md` emitter, automated `migrate` codemods, and `SupaCloudLanguageServer` LSP. |
| `@supacloud/host` | Zero-Elysia HTTP and Worker application host (`hostTarget: "bun-native"`) built directly on `Bun.serve` and Web Standard `Request`/`Response`, providing `t.*` static HTTP coercion schemas, `createHttpPolicySuite`, `commandGovernance`, zero-Fiber Effect fast paths, and structured request/job lifetimes. |
| `@supacloud/testing` | `createTestModule` provider overrides, `testRequest` / `testJson` / `testJsonError` HTTP assertions, `runAspectTestScenario` AOP snapshot runner, and PostgreSQL RLS policy assertion helpers. |

## 2. Scaffolding Templates & Governance Tiers (`supacloud app init`)

```bash
supacloud app init --root ./orders-api --name orders-api
```

| Template (`--template`) | Generated Stack & Use Case |
| --- | --- |
| `minimal` (default; alias `app`) | `@supacloud/app` + `@supacloud/compiler` + `@supacloud/host` + Effect + `@supabase/supabase-js` + `@supacloud/js` + `.mcp.json` |
| `client` | `@supabase/supabase-js`-only frontend/client scaffold without the compiler or server framework |
| `command` | Durable `@Command` HTTP & worker execution scaffold backed by `@supacloud/commands` and PostgreSQL receipts |
| `model-command` | Full ZModel + `@supacloud/db-zenstack` + durable `@Command` + `FORCE ROW LEVEL SECURITY` recipe |

Progressive governance tiers (`--governance starter | standard | enterprise`) scale strictness cleanly:

- **`starter`**: Allows `effect: false` plain `Promise` route handlers while enforcing static route schemas and module DI.
- **`standard`** (default): Requires explicit Effect typed error contracts (`SC3030`–`SC3050`) and zero-escape type safety (`SC6001`–`SC6013`).
- **`enterprise`**: Adds offline `databaseGovernance` (`mode: "check"`, `ownership: "enforce"`), ReBAC/cache/queue Fabric checks, and `SC4230`–`SC4236` anti-regression governance ratchets.

## 3. Authoring a Feature Slice

```ts
import { Body, Command, Controller, Module, Param, Post } from "@supacloud/app/core";
import { t, type Static } from "@supacloud/host";
import { Effect } from "effect";

const ApproveOrderParams = t.Object({ orderId: t.String({ format: "uuid" }) });
const ApproveOrderBody = t.Object({ note: t.Optional(t.String({ maxLength: 200 })) });
const ApproveOrderResult = t.Object({ orderId: t.String(), status: t.Literal("approved") });

@Command({
  name: "orders.approve",
  permission: "orders:approve",
  idempotency: "required",
  transaction: "required",
  audit: "orders.approved",
})
export class ApproveOrderCommand {
  execute(orderId: string, _input: Static<typeof ApproveOrderBody>) {
    return Effect.succeed({ orderId, status: "approved" as const });
  }
}

@Controller("/orders")
export class OrdersController {
  constructor(private readonly approveOrder: ApproveOrderCommand) {}

  @Post("/:orderId/approve", {
    params: ApproveOrderParams,
    body: ApproveOrderBody,
    responses: { 200: ApproveOrderResult },
    command: ApproveOrderCommand,
    effect: { required: true, dependencies: [], errors: [] },
  })
  approve(@Param("orderId") orderId: string, @Body() body: Static<typeof ApproveOrderBody>) {
    return this.approveOrder.execute(orderId, body);
  }
}

@Module({
  name: "orders",
  tags: ["scope:orders", "type:feature"],
  providers: [ApproveOrderCommand],
  controllers: [OrdersController],
})
export class OrdersModule {}
```

Notice the key contracts enforced at compile time:

- **Status-mapped `responses` (`{ 200: Schema }`)**: Drives handler return-type checking, single-pass JSON serialization, typed client decoding, and OpenAPI 3.1 generation (legacy single `response: Schema` fails closed with `SC3026` and auto-migrates via `supacloud-compiler migrate --write`).
- **Colon permission syntax (`orders:approve`)**: Enforced unconditionally (`SC4032`; legacy dot permissions migrate via `supacloud-compiler migrate --write`).
- **Strict Scope Isolation**: `application` (singleton) -> `application` only (`SC1002`); `request` -> `application | request`; `job` -> `application | job`. Request and job providers stay private to their owning feature (`SC2015`).
- **Module Boundary Presets**: Set `moduleBoundaryPreset: "modular-monolith" | "angular-enterprise" | "clean-architecture"` in `supacloud.config.ts` to block cross-slice or inverted layer imports (`SC1003`).

## 4. Hosting on `@supacloud/host` & Drift Verification

```ts
import { createApplication } from "@supacloud/host";
import { createCompiledModules } from "../generated/application";

export const app = createApplication({
  name: "orders-api",
  modules: createCompiledModules(),
  deps: {},
  commandGovernance: {
    authorize: async (_invocation) => { /* verify permission against actor */ },
    idempotency: async (_invocation, next) => next(),
    transaction: async (_invocation, next) => next(),
    audit: {
      succeeded: async () => {},
      failed: async () => {},
    },
  },
});
```

Bind persistent PostgreSQL adapters (`createDeliveryApplication` / `createPostgresCommandStore`) before deploying to production, and run `bunx supacloud-compiler check --strict` in CI to reject uncommitted drift across `generated/**` and `.supacloud/ai-digest.md`.

## 5. Tiered AOT Profiles (`aotProfile`) & Stage-2 `delivery_tier`

Projects select between two pure `bun-native` compile-time AOT profiles in `supacloud.config.ts`:

- **`aotProfile: "balanced"` (L1 default)**: Compiles static TypeBox validators, HTTP parameter/query decoders, and single-pass JSON response serializers (`omitRuntimeSchemas: true`), while emitting a `warn` (`SC4102`) for routes that fall back to zero-eval `typebox/value`.
- **`aotProfile: "strict"` (L2 Pure-AOT)**: Requires 100% static AOT coverage (`requireStaticAot: true`), defines `__SUPACLOUD_PURE_AOT__=true` during Stage-1 delivery bundling to tree-shake runtime TypeBox fallback branches, and emits a type-preserving `bundle/index.aot.ts` alongside `bundle/index.js`.

At deployment time, the platform derives host-local binaries from the immutable Stage-1 `DeliveryObject` according to the application's selected `delivery_tier` (`js-bundle` default, `l1-balanced`, `l2-strict`, or same-ABI `l3-native-aot`) without re-bundling application sources. See [Tiered AOT Governance](architecture/tiered-aot-governance.md) and [Local Delivery Builds](../packages/compiler/DELIVERY.md).
