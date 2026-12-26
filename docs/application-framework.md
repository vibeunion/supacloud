# Application Framework & Native Host Guide

SupaCloud's optional application engineering stack brings NestJS-style modular organization, Angular-style static constructor DI, Micronaut-style ahead-of-time code generation, and Metalama-style compile-time Fabrics to TypeScript backends running on native `Bun.serve` (`@supacloud/host`) and Edge Workers.

For static DI semantics, compile-time AOP ceiling specifications, and tiered AOT derivation rules, see [architecture/static-aop.md](architecture/static-aop.md), [architecture/metalama-alignment.md](architecture/metalama-alignment.md), and [architecture/tiered-aot-governance.md](architecture/tiered-aot-governance.md).

## 1. Execution Pipeline & Core Packages

```text
TypeScript Declarations (@supacloud/app) + ZModel (zenstack/schema.zmodel)
  -> @supacloud/compiler (DI graph, Fabrics, SC1xxx–SC8xxx diagnostics, zero-eval AOT codegen)
    -> generated/* (monomorphic factories, TypeBox decoders, single-pass serializers, typed client)
      -> @supacloud/host (zero-Elysia native Bun.serve host; bytecode & native AOT ready)
        -> Stage-2 derive-binary / opsd delivery_tier (compatible bytecode or native-aot)
```

| Package | Responsibility |
| --- | --- |
| `@supacloud/app` | Decorators (`@Module`, `@Injectable`, `@Inject`, `@Controller`, `@Get`/`@Post`/..., `@Command`, `@Query`, `@Job`, `@Schedule`, `@InfraResource`, `@RequirePermission`), static AOP primitives (`defineStaticAspect`, `defineInjectableAspect`, `defineModuleFabric`, `defineTransitiveModuleFabric`), DI-backed built-in aspects, and built-in tokens (`DB_CLIENT`, `REQUEST_CONTEXT`, `JOB_CONTEXT`, `READ_CACHE_STORE`, `RATE_LIMIT_STORE`, `METRICS_COLLECTOR`). `@supacloud/app` and `@supacloud/app/core` stay Angular-free (`@supacloud/app/runtime` isolates optional Angular `inject()` bridging). |
| `@supacloud/compiler` | Static dependency/scope/boundary verifier, 7-tier Metalama Fabric weaver, monomorphic TypeBox AOT validator & JSON serializer emitter, two-mode `publishAot` / `aotProfile` (`compatible` \| `balanced` \| `strict`) & `bundle/index.aot.ts` bundler, Stage-2 `derive-binary` builder, OpenAPI 3.1 generator, `.supacloud/ai-digest.md` emitter, automated `migrate` codemods, and `SupaCloudLanguageServer` LSP. |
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

Bind persistent PostgreSQL adapters (`createDeliveryApplication` / `createPostgresCommandStore`) and enable `production: true` (or call `assertProductionApplicationReady`) on `createApplication` before deploying to production so unconfigured route authorization, missing static `registerRoutes`, unconfigured background `jobExecutor`, or missing static validators fail closed at startup. Run `bunx supacloud-compiler check --strict` and `bunx supacloud-compiler doctor --production --json` in CI to reject uncommitted drift across `generated/**` and `.supacloud/ai-digest.md`, warnings, `starter` governance, incomplete command/route contracts, and non-zero-eval delivery bundles. Use `bunx supacloud-compiler release-evidence --delivery-manifest <file> --delivery-target <name> --json` to inspect verified Stage-1 zero-eval, AOT capability, and required command-governance evidence (keeping `deploymentReady: false` / `deploymentVerified: false` until real-host deployment).

## 5. Two-Mode AOT Profiles (`publishAot` / `aotProfile`) & Stage-2 `delivery_tier`

Projects select between two pure `bun-native` compile-time AOT modes in `supacloud.config.ts`:

- **`publishAot: false` (`aotProfile: "compatible"`, alias `"balanced"`, default)**: Compiles static TypeBox validators, HTTP parameter/query decoders, and single-pass JSON response serializers (`omitRuntimeSchemas: true`), while emitting a `warn` (`SC4102` / `SC4108`) for routes or third-party dependencies that fall back to zero-eval `typebox/value` on JSC FTL JIT.
- **`publishAot: true` (`aotProfile: "strict"`)**: Requires 100% static AOT coverage (`requireStaticAot: true`, `SC4101` / `SC4102` / `SC4108` become errors), defines `__SUPACLOUD_PURE_AOT__=true` during Stage-1 delivery bundling to tree-shake runtime TypeBox fallback branches, and emits a type-preserving `bundle/index.aot.ts` alongside `bundle/aot.json` and `bundle/index.js`.

For standalone binaries, run `supacloud-compiler derive-binary --tier <compatible|native-aot>` (or `--publish-aot` / `--no-publish-aot`). On hosted multi-tenant deployments, `opsd` and `control-bff` derive host-local shared-runtime `.aot` artifacts (`--compile --aot --no-compile-runtime`, launched via `bun --aot-program-file`) according to `delivery_tier` (`js-bundle` default, `native-aot`, or `auto` promoted only for verified `pureAotCompatible` targets with a type-preserving `bundle/index.aot.ts` on Bun >= `1.5.0`) without re-bundling application sources. See [Two-Mode PublishAot Governance](architecture/tiered-aot-governance.md) and [Local Delivery Builds](../packages/compiler/DELIVERY.md).
