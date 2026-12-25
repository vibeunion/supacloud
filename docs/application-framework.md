# Application Framework & Native Host Guide

SupaCloud's optional application engineering stack brings NestJS-style modular organization, Angular-style static constructor DI, Micronaut-style ahead-of-time code generation, and Metalama-style compile-time Fabrics to TypeScript backends running on native `Bun.serve` (`@supacloud/host`) and Edge Workers.

For static DI semantics and compile-time AOP ceiling specifications, see [architecture/static-aop.md](architecture/static-aop.md) and [architecture/metalama-alignment.md](architecture/metalama-alignment.md).

## 1. Execution Pipeline & Core Packages

```text
TypeScript Declarations (@supacloud/app) + ZModel (zenstack/schema.zmodel)
  -> @supacloud/compiler (DI graph, Fabrics, SC1xxx–SC9xxx diagnostics, zero-eval AOT codegen)
    -> generated/* (monomorphic factories, TypeBox decoders, single-pass serializers, typed client)
      -> @supacloud/host (default zero-Elysia native Bun.serve host; bytecode & native AOT ready)
```

| Package | Responsibility |
| --- | --- |
| `@supacloud/app` | Decorators (`@Module`, `@Injectable`, `@Inject`, `@Controller`, `@Get`/`@Post`/..., `@Command`, `@Query`, `@Job`, `@Schedule`, `@InfraResource`, `@RequirePermission`), static AOP primitives (`defineStaticAspect`, `defineInjectableAspect`, `defineModuleFabric`, `defineTransitiveModuleFabric`), DI-backed built-in aspects, and built-in tokens (`DB_CLIENT`, `REQUEST_CONTEXT`, `JOB_CONTEXT`, `READ_CACHE_STORE`, `RATE_LIMIT_STORE`, `METRICS_COLLECTOR`). `@supacloud/app` and `@supacloud/app/core` stay Angular-free (`@supacloud/app/runtime` isolates optional Angular `inject()` bridging). |
| `@supacloud/compiler` | Static dependency/scope/boundary verifier, 7-tier Metalama Fabric weaver, monomorphic TypeBox AOT validator & JSON serializer emitter, OpenAPI 3.1 generator, `.supacloud/ai-digest.md` emitter, automated `migrate` codemods, and `SupaCloudLanguageServer` LSP. |
| `@supacloud/host` | Default zero-Elysia HTTP and Worker application host (`hostTarget: "bun-native"`) built directly on `Bun.serve` and Web Standard `Request`/`Response`, enforcing `commandGovernance`, Effect error mappings, and structured request/job lifetimes. |
| `@supacloud/elysia` | Optional Elysia 2 compatibility plugin adapter (`hostTarget: "elysia"` emits deprecation warning `SC9004`, scheduled for removal in compiler `1.0.0`). Useful for Strangler-pattern incremental migration of legacy Elysia apps. |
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
- **`standard`** (default): Requires explicit Effect typed error contracts (`SC3030`–`SC3050`) and zero-escape type safety (`SC6001`–`SC6012`).
- **`enterprise`**: Adds offline `databaseGovernance` (`mode: "check"`, `ownership: "enforce"`), ReBAC/cache/queue Fabric checks, and `SC4230` anti-regression governance ratchets.

## 3. Authoring a Feature Slice

```ts
import { Body, Command, Controller, Injectable, Module, Param, Post } from "@supacloud/app/core";
import { Effect } from "effect";
import { Type, type Static } from "typebox";

const ApproveOrderParams = Type.Object({ orderId: Type.String({ format: "uuid" }) });
const ApproveOrderBody = Type.Object({ note: Type.Optional(Type.String({ maxLength: 200 })) });
const ApproveOrderResult = Type.Object({ orderId: Type.String(), status: Type.Literal("approved") });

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

- **Status-mapped `responses` (`{ 200: Schema }`)**: Drives handler return-type checking, single-pass JSON serialization, typed client decoding, and OpenAPI 3.1 generation (legacy single `response: Schema` emits `SC9001` and auto-migrates via `supacloud-compiler migrate --write`).
- **Colon permission syntax (`orders:approve`)**: Validated statically (`SC4032`; legacy dot syntax emits `SC9009`).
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
    authorize: async (invocation) => { /* verify permission against actor */ },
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
