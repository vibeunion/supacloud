# Application Framework & Native Host Guide

[English](application-framework.md) | [简体中文](application-framework.zh-CN.md)

SupaCloud's optional application engineering stack combines Metalama-first compile-time Fabrics and architecture governance with NestJS-style modular organization, Angular-style static constructor DI, and Micronaut-style ahead-of-time code generation for TypeScript backends running on native `Bun.serve` (`@supacloud/host`) and Edge Workers.

For static DI semantics, compile-time AOP ceiling specifications, two-mode PublishAot derivation rules, and side-by-side AOP syntax comparisons against Metalama, NestJS, AdonisJS, and Elysia (with IoC), see [architecture/static-aop.md](architecture/static-aop.md), [architecture/metalama-alignment.md](architecture/metalama-alignment.md), [architecture/tiered-aot-governance.md](architecture/tiered-aot-governance.md), and [framework-comparison.md](framework-comparison.md#5-deep-dive-aop-capability-matrix--five-framework-side-by-side-syntax-comparison).

## 1. Execution Pipeline & Core Packages

```text
TypeScript Declarations (@supacloud/app) + .zmodel / .linq / .logdef / .read.sql / .graphql
  -> crates/app-compiler (Rust Oxc multi-core syntax passes, AOT shape/zero-eval gates, .linq/.logdef lowering)
  -> @supacloud/compiler (TS 7.1 contentMapper, DI graph, 8-tier Fabrics, 260 SC diagnostics, SC4255 index/EXPLAIN gate)
    -> generated/* (monomorphic factories, TypeBox Code() validators, O(K) single-pass serializers, SQL row mappers, typed client)
      -> @supacloud/host (zero-Elysia native Bun.serve host; bytecode & native AOT ready)
        -> Stage-2 opsd delivery_tier (js-bundle | native-aot) / CLI derive-binary
```

| Package / Crate | Responsibility |
| --- | --- |
| `crates/app-compiler` | Multi-threaded Rust AST data-plane powered by `oxc_parser` and `rayon` (with persistent NDJSON `worker` IPC and deterministic `SUPACLOUD_DISABLE_RUST_AST=1` fallback), executing 8 parallel cross-file syntax governance passes (`SC4108`, `SC4230`/`SC4236`, `SC4249`, `SC4253`, `SC4254`, unified zero-eval/zero-Elysia bundle checks) plus `.linq` / `.logdef` lowering. |
| `@supacloud/app` | Application & architecture decorators (`@Module`, `@Injectable`, `@Inject`, `@Controller`, `@Get`/`@Post`/..., `@Command`, `@Query`, `@Job`, `@Schedule`, `@InfraResource`, `@RequirePermission`, `@Internal`, `@Closed`, `@Immutable`, `@Experimental`), 8-tier static AOP primitives (`defineStaticAspect`, `defineInjectableAspect`, `defineModuleFabric`, `defineTransitiveModuleFabric`, `defineControllerFabric`), two-tier cache & `pgredis` stores (`createLayeredReadCacheStore`, `createPgRedisCacheStore`), DI-backed built-in aspects, and built-in tokens (`DB_CLIENT`, `REQUEST_CONTEXT`, `JOB_CONTEXT`, `READ_CACHE_STORE`, `RATE_LIMIT_STORE`, `METRICS_COLLECTOR`). `@supacloud/app` and `@supacloud/app/core` stay Angular-free (`@supacloud/app/runtime` isolates optional Angular `inject()` bridging). |
| `@supacloud/compiler` | TypeScript 7.1 `contentMapper` virtual module pipeline, static dependency/scope/boundary verifier, 8-tier Metalama Fabric weaver (`defineControllerFabric`), `SC4255` B-tree composite index & PGlite/PG `EXPLAIN` verifier, monomorphic TypeBox AOT validator/decoder & `O(K)` single-pass response serializer (`typebox-aot.ts`), two-mode `publishAot: false | true` (hosted `js-bundle` / `native-aot`, plus optional local CLI `"compatible"` diagnostic bridge) & `bundle/index.aot.ts` bundler, Stage-2 `derive-binary` (with `--pgo-auto`) and `explain-aot`, offline `aspects --html` review & SARIF 2.1.0 (`--sarif`), `doctor --production`, OpenAPI 3.1 & polyglot `client-sdk` generator, `.supacloud/ai-digest.md` emitter, automated `migrate` codemods (`0.11.0 -> 0.18.0`), and `SupaCloudLanguageServer` LSP. |
| `@supacloud/host` | Zero-Elysia HTTP and Worker application host (`bun-native`) built directly on `Bun.serve` and Web Standard `Request`/`Response`, providing `t.*` static HTTP coercion schemas, `createHttpPolicySuite`, `commandGovernance`, cancellation guards, `production: true` startup readiness verification (`assertProductionApplicationReady`), zero-Fiber Effect fast paths, and structured request/job lifetimes. |
| `@supacloud/testing` | `createTestModule` provider overrides, `testRequest` / `testJson` / `testJsonError` HTTP assertions, `runAspectTestScenario` AOP snapshot runner, PGlite / PostgreSQL 18+ test harnesses, and RLS matrix assertion helpers. |

## 2. Scaffolding Templates & Governance Tiers (`supacloud app init`)

```bash
supacloud app init --root ./orders-api --name orders-api
```

| Template (`--template`) | Generated Stack & Use Case |
| --- | --- |
| `minimal` (default) | `@supacloud/app` + `@supacloud/compiler` + `@supacloud/host` + Effect + `@supabase/supabase-js` + `@supacloud/js` + `.mcp.json` |
| `client` | `@supabase/supabase-js`-only frontend/client scaffold without the compiler or server framework |
| `command` | Durable `@Command` HTTP & worker execution scaffold backed by `@supacloud/commands` and PostgreSQL receipts |
| `model-command` | Full ZModel + `@supacloud/db-zenstack` + durable `@Command` + `FORCE ROW LEVEL SECURITY` domain recipe |
| `fullstack` | Compiler application backend + `web/` frontend workspace (`--frontend react\|vue\|svelte`) wired for single-command `supacloud dev` |
| `enterprise-vibecoding` | Enterprise starter pre-configured with `governance: "enterprise"`, offline `databaseGovernance`, anti-regression ratchets (`SC4230`–`SC4237`), and Vibecoding gates |

Progressive governance tiers (`--governance starter | standard | enterprise`) scale strictness cleanly:

- **`starter`**: Allows `effect: false` plain `Promise` route handlers while enforcing static route schemas and module DI.
- **`standard`** (default): Requires explicit Effect typed error contracts (`SC3030`–`SC3050`) and zero-escape type safety (`SC6001`–`SC6013`).
- **`enterprise`**: Adds offline `databaseGovernance` (`mode: "check"`, `ownership: "enforce"`), ReBAC/cache/queue Fabric checks, legacy AOT package & monomorphic object-shape governance (`SC4253`, `SC4254`), and `SC4230`–`SC4237` anti-regression governance ratchets.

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

Key compile-time contracts enforced across every feature slice:

- **Status-mapped `responses` (`{ 200: Schema }`)**: Drives handler return-type checking, single-pass JSON serialization, typed client decoding, and OpenAPI 3.1 generation (legacy single `response: Schema` fails closed with `SC3026` and auto-migrates via `supacloud-compiler migrate --write`).
- **Colon permission syntax (`orders:approve`)**: Enforced unconditionally (`SC4032`; legacy dot permissions migrate via `supacloud-compiler migrate --write`).
- **Strict Scope Isolation**: `application` (singleton) -> `application` only (`SC1002`); `request` -> `application | request`; `job` -> `application | job`. Request and job providers stay private to their owning feature (`SC2015`).
- **Module Boundary Presets**: Set `moduleBoundaryPreset: "modular-monolith" | "angular-enterprise" | "clean-architecture"` in `supacloud.config.ts` to block cross-slice or inverted layer imports (`SC1003`).
- **Monomorphic Shapes & Legacy AOT Package Gate**: Enable `forbidLegacyAotPackages: true` (`SC4253`, rejecting CommonJS syntax and 22 legacy packages such as `axios`/`uuid`/`lodash`/`moment` with pure-AST quickfixes) and `requireMonomorphicAotShapes: true` (`SC4254`, flagging `delete obj.prop` and divergent `return { ... }` property key ordering) in project or `@Module` Fabrics.

## 4. Hosting on `@supacloud/host`, Production Startup Gate & Drift Verification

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

## 5. Two-Mode PublishAot Governance (`publishAot`), Optional Local Diagnostic Bridge, `explain-aot` & Stage-2 `delivery_tier`

Projects configure a two-mode `.NET <PublishAot>`-aligned pure `bun-native` delivery contract in `supacloud.config.ts` (legacy `hostTarget`, `aotProfile: "balanced"`, and 3-tier `l1`/`l2`/`l3` runtime modes are physically retired; regressions are blocked by `SC4230` and `SC4235`):

- **`publishAot: false` (default, hosted `js-bundle` mode)**: Compiles static TypeBox validators, HTTP parameter/query decoders, static SQL row mappers, and single-pass JSON response serializers (`omitRuntimeSchemas: true`), preserving typed `bundle/index.aot.ts` sidecars when static typing succeeds while emitting a `warn` (`SC4102` / `SC4108`) for routes or third-party dependencies that fall back to zero-eval `typebox/value` on JSC FTL JIT.
- **`publishAot: true` (hosted `native-aot` 100% static mode)**: Requires 100% static AOT coverage (`requireStaticAot: true`; all `SC4101` / `SC4102` / `SC4108` findings become errors), defines `__SUPACLOUD_PURE_AOT__=true` during Stage-1 delivery bundling to tree-shake runtime TypeBox fallback branches, and emits a verified type-preserving `bundle/index.aot.ts` alongside `bundle/aot.json` and `bundle/index.js`.
- **Optional Local CLI Migration Diagnostic Bridge (`publishAot: "compatible"` + `explain-aot`)**: Not a third hosted runtime tier—used strictly locally to audit existing third-party dependencies before flipping `publishAot: true`. Keeps `pureAot: false`, promotes **hard runtime blockers** in `SC4108` (`ajv`, `bcrypt`, `sharp`, `node:vm`, `bun:ffi`, `elysia`, etc.) to `error` while keeping **soft JSC slow-paths** (`reflect-metadata`, `class-validator`, etc.) as `warn`, and pairs with `bunx supacloud-compiler explain-aot ./src/index.ts --app-only --json`.

On hosted multi-tenant deployments, `opsd` and `control-bff` run strictly two `delivery_tier` modes: **`js-bundle`** (default) or **`native-aot`** (deriving host-local shared-runtime `.aot` artifacts via `--compile --aot --no-compile-runtime` and launching with `bun --aot-program-file`; control-plane `auto` resolves at config time to `native-aot` when `bundle/index.aot.ts` and `pureAotCompatible: true` are verified on Bun >= `1.5.0`). For standalone binaries, run `supacloud-compiler derive-binary --tier <compatible|native-aot>` (or local diagnostic `aot-compatible`, with optional `--pgo-auto`). See [Two-Mode PublishAot Governance](architecture/tiered-aot-governance.md) and [Local Delivery Builds](../packages/compiler/DELIVERY.md).

## 6. Two-Layer Compiler Architecture (Rust Oxc Data-Plane + TypeScript 7.1 `contentMapper`) & Language Extensions

SupaCloud splits compilation across a **multi-core Rust syntax data-plane** and a **TypeScript 7.1 (`tsgo`) cross-file semantic control-plane**, eliminating full-workspace AST scan bottlenecks while extending TypeScript natively across domain source files:

1. **Rust Oxc AST Data-Plane (`crates/app-compiler`)**:
   - Built on arena-allocated `oxc_parser` and `rayon` work-stealing parallelism (communicating with `@supacloud/compiler` over a persistent NDJSON `worker` process, with a deterministic `SUPACLOUD_DISABLE_RUST_AST=1` pure-JS fallback).
   - Executes 8 parallel pure-syntax governance passes in a single traversal: architecture summary extraction (`archSummary`), cyclomatic complexity & method length checks (`SC4249`), runtime value-import blocker analysis (`SC4108`), JSC Hidden-Class monomorphic object-shape guards (`SC4254`), 22 legacy AOT package & CommonJS checks (`SC4253`), `supacloud.config.ts` ratchets & test assertion counting (`SC4230`/`SC4236`), AST structural search (`syntaxPattern`), and unified zero-eval / zero-Elysia bundle verification (`zeroEval`).

2. **Zero-Disk Domain File Imports via TypeScript 7.1 `contentMapper`**:
   Shared virtual mapping with bidirectional UTF-16/UTF-8 `SpanMap` diagnostics across `createSupaCloudTsContentMapper`, `createSupaCloudBunPlugin`, `supacloudVitePlugin`, and `SupaCloudLanguageServer` lets TypeScript import five domain formats directly without disk-writing pre-build scripts:
   - **`.zmodel`**: Strongly typed table contracts, non-nullable column proofs, and RLS policy digests;
   - **`.linq`**: C#-inspired declarative queries supporting `from`, `join`/`leftJoin`, `where`, `groupBy`, `having`, aggregate projections (`count`, `countDistinct`, `sum`, `min`, `max`), `distinct`, `orderByAsc`/`orderByDesc`/`thenByAsc`/`thenByDesc`, and `afterCursor`/`beforeCursor` keyset pagination (lowered automatically to PostgreSQL row-value tuples `(a, b) > ($1, $2)` or mixed-direction disjunctive predicates), compiled ahead of time into parameterized `$1..$N` SQL and verified by `SC4255`;
   - **`.logdef`**: `.NET [LoggerMessage]`- and `IMeterFactory`-aligned zero-allocation structured loggers with `logger.isEnabled(level)` short-circuiting, compile-time `pii` / `secret` field redaction, lexical `using scope = beginScope(...)` (`Symbol.dispose`) correlation scopes, and bounded-cardinality typed `Counter` / `Histogram` metric emitters (`SC6025`);
   - **`.read.sql` & `.graphql`**: Schema-verified parameterized read-only SQL executors and dependency-free GraphQL operation clients.

For `SC4255` B-tree composite-index verification and PGlite / PostgreSQL `EXPLAIN` plan checks on `.linq` and `.read.sql`, see [Database Governance](database-governance.md#4-compile-time-composite-index-verification-sc4255--pglite--postgresql-explain-plan-gate).

## 7. Compile-Time 8-Tier Static AOP, Architecture-as-Code & 6 Read-Only Compiler MCP Tools

While strictly preserving its five frozen architectural ceilings (explicit 4 boundaries only, zero synthetic `[Introduce]` class members, zero Turing-complete compile-time user scripts, `@Command` `Object.is` return identity preservation, and zero runtime `Proxy` / `reflect-metadata` / `eval`), SupaCloud lowers Metalama `2026.1` LTS / `2027.0` governance directly into build time:

1. **8-Tier Specificity Fabric Cascade & Static Topological Weaving**:
   - Deterministic precedence `defaultAspects < project fabric < transitiveModuleFabric < moduleFabric < controllerFabric < inherited < @Controller < operation`, ordered unambiguously via `orderAfter` / `orderBefore` (`SC4034` / `SC4038` fail closed on cycles or missing anchors) and guarded against incompatible pairs via `conflictsWith` (`SC4054`).
   - `defineInjectableAspect` resolves typed collaborators from the same zero-container static DI graph (enforcing `SC1002` lifetime-escape checks), while hot-path contracts (pre/post field invariants, PII trie redaction, `compiledCacheKey` `SC4055`) inline directly as monomorphic TypeScript.
2. **Architecture-as-Code (`@Internal`, `@Closed`, `includeDerivedTypes`, and `@Immutable`)**:
   - `@Internal({ allowModules?, allowTags?, allowBoundaries?, allowReferenceKinds? })` (`SC4257`) governs inbound visibility, distinguishing `type-import` from `value-import`, preventing intra-module `@Controller` injection of `@Command`/`@Job`-scoped helpers, and rejecting direct `new` instantiation bypassing DI;
   - `@Closed()` / `internal-only-implement` (`SC4258`) allows external imports and constructor DI while rejecting unauthorized cross-module `implements` / `extends`; `can-only-be-used-from` (`SC4240`) and `cannot-be-used-from` (`SC4251`) support `includeDerivedTypes: true` to propagate restrictions across derived subclasses; `@Immutable()` (`SC4256`) proves deep field immutability.
3. **Named `CachingProfile`, Two-Tier `L1+L2` Stores & `pgredis` `{hashTag}` Slot Co-Location**:
   - `supacloud.config.ts` centralizes `cachingProfiles` (`SC4056`) and cycle-checked `tagDependencies` cascading invalidation DAGs (`SC4057`), paired at runtime with `createLayeredReadCacheStore` (`prefer-primary` fail-open resilience) and `createPgRedisCacheStore(client, { clusterHashTag })` to prevent Redis Cluster `CROSSSLOT` multi-key errors (see [pgredis-runtime.md](pgredis-runtime.md#21-named-cachingprofile-two-tier-l1l2-fail-open-caching--clusterhashtag-slot-co-location)).
4. **Six `Metalama.Mcp`-Aligned Read-Only Compiler MCP Tools, Offline Side-by-Side HTML Weaving Review & SARIF 2.1.0 Code Scanning**:
   - `supacloud mcp serve --project-dir .` exposes `app_aspect_introspect`, `app_aspect_preview_diff`, `app_syntax_pattern_search`, `app_compiler_diagnostics_sarif` (SARIF 2.1.0), `app_diagnostic_explain` (offline lookup across all 260 `SCxxxx` guides), and `app_code_metrics` (cyclomatic complexity and module LOC metrics), plus the `.mlsym`-aligned aspects introspection resource; the CLI also emits zero-script offline side-by-side HTML weaving review workbenches (`supacloud-compiler aspects --html`) and dry-run QuickFix-enriched SARIF 2.1.0 reports (`diagnostics --sarif` / `check --sarif`).

For the 16-dimension AOP capability matrix and side-by-side complete syntax comparison across **SupaCloud**, **.NET Metalama**, **NestJS 12**, **AdonisJS v6**, and **Elysia 2 (with IoC)**, see [Section 5 of the Framework Architecture Comparison & Selection Guide](framework-comparison.md#5-deep-dive-aop-capability-matrix--five-framework-side-by-side-syntax-comparison).
