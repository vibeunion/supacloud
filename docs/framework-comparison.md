# SupaCloud vs. NestJS, AdonisJS, Elysia, Fastify & .NET / Metalama: Architecture Comparison & Selection Guide

[English](framework-comparison.md) | [简体中文](framework-comparison.zh-CN.md)

This guide compares the **SupaCloud Application Engineering Stack** (`@supacloud/app` + `@supacloud/compiler` + `crates/app-compiler` + `@supacloud/host` + `@supacloud/db`) against four representative TypeScript / Node.js / Bun backend frameworks—**NestJS 12**, **AdonisJS v6**, **Elysia 2**, and **Fastify 5**—across compilation model, runtime overhead, PostgreSQL RLS and B-tree index governance, Native AOT binary delivery, and multi-tenant data-plane integration.

For the cloud benchmark harness, runner specifications, and reproduction commands, see [Framework Performance Benchmark Methodology](framework-performance-benchmark.md).

## 1. Architectural Positioning: Compile-Time Full-Stack Governance Engine vs. Runtime HTTP / MVC Frameworks

Mainstream TypeScript backend frameworks generally cluster at two ends of the design spectrum:

1. **Runtime Reflection & IoC Container Frameworks (NestJS, AdonisJS v6)**: Offer strong modular conventions, dependency injection, guards/interceptors, or an integrated ActiveRecord ORM, but rely on startup metadata scanning (`reflect-metadata`), dynamic IoC container lookups, and runtime object validation. Because wiring and query construction happen at runtime, they cannot statically prove PostgreSQL RLS coverage, SQL composite-index alignment, or strict zero-eval Native AOT compliance (`--disallow-code-generation-from-strings=strict`) at build time.
2. **Lightweight HTTP Micro-Frameworks (Fastify, Elysia)**: Optimize HTTP routing dispatch and JSON Schema throughput, but leave modular DI scope isolation, architectural layer boundaries, durable transactional command ledgers, and database row-level security to userland glue. Furthermore, their default high-speed validators (Fastify's `ajv` / `fast-json-stringify` and Elysia's TypeBox `TypeCompiler`) rely on runtime `new Function(...)` string code generation, which fails closed inside strict zero-eval / Native AOT sandboxes.

SupaCloud takes a third path modeled on **.NET Source Generators + Metalama Compile-Time Fabrics + ASP.NET Core Native AOT**: **it preserves NestJS/Angular-style modular constructor DI ergonomics while using a two-layer compiler—Rust Oxc (`crates/app-compiler`) plus TypeScript 7.1 (`tsgo` `contentMapper`)—to unroll the entire DI graph, 8-tier AOP Fabrics, TypeBox validators, `.linq` / `.read.sql` queries, and PostgreSQL `FORCE ROW LEVEL SECURITY` policies ahead of time into flat, zero-reflection, zero-eval factories** running directly on native `Bun.serve` (`@supacloud/host`).

```text
                [Runtime Dynamic Container / Reflection]    [Compile-Time Static Unrolling / Zero-Container AOT]
  Full-Stack    NestJS 12 (reflect-metadata + Pipe/Guard)   SupaCloud (@supacloud/app + compiler + db)
  Modularity &  AdonisJS v6 (Runtime IoC + Lucid ORM)       - Zero-container static DI + 8-tier Metalama Fabrics
  Governance                                                - Static TypeBox Code() + O(K) single-pass serializer
                                                            - .linq/.logdef/.zmodel + SC4255 EXPLAIN plan gate
  ----------------------------------------------------------------------------------------------------
  HTTP Micro-   Fastify 5 (avvio + Ajv new Function)        @supacloud/host (pure Bun.serve zero-Elysia host)
  Kernel Layer  Elysia 2 (chained generics + TypeCompiler)  - Stage-2 Native AOT + PGO symbol ordering ready
```

## 2. 10-Dimension Engineering Mechanism Matrix

| Engineering Dimension | SupaCloud (`app` + `compiler` + `host` + `db`) | NestJS 12 | AdonisJS v6 | Elysia 2 | Fastify 5 | **.NET 9/10 + Metalama (2026.1)** |
| --- | --- | --- | --- | --- | --- | :--- |
| **Dependency Injection (DI) & Scope Isolation** | Compile-time `ts.TypeChecker` topological unrolling into zero-container monomorphic factories; rejects cycles (`SC1001`), captive-dependency leaks (`SC1002`), and cross-slice imports (`SC1003`) at build time | Runtime `reflect-metadata` + dynamic container lookup; scope mismatches and implicit cycles often surface at boot or first request | Runtime IoC container (string aliases & class bindings); no compile-time scope DAG proof | No built-in modular DI container; threads state via chained `.decorate()` / `.derive()` instances | No built-in DI container; shares state via `avvio` plugin encapsulation and `fastify.decorate` |
| **Cross-Cutting AOP & Anti-Regression Ratchets** | Metalama-aligned 8-tier static boundary Fabrics unrolled into fixed onion call chains; enforces closure immutability (`SC4051`), `divorce` materialization, and `SC4230`–`SC4254` ratchets | Runtime Guard / Interceptor / Pipe / Filter chains + RxJS `Observable` allocation overhead | Runtime HTTP middleware stack + Bouncer authorization hooks | Runtime lifecycle hooks (`onBeforeHandle` / `onAfterHandle`) | Runtime lifecycle hooks (`onRequest` / `preHandler` / `onSend`) | Compile-time Roslyn AST rewriting, Fabrics & architecture validation; permits opaque intra-method/getter weaving & `[Introduce]` synthetic members via proprietary `Metalama.Compiler` fork |
| **Validation, Serialization & Zero-Eval Native AOT** | Compile-time monomorphic TypeBox `Code()` emission + `O(K)` single-pass trusted-JSON serializers; 100% compliant with `--disallow-code-generation-from-strings=strict` and Stage-2 Native AOT | Default `class-validator` / `class-transformer` runtime reflection walks; metadata impedes static AOT trimming | VineJS precompiled schema validators targeting Node.js runtime; no single-binary Native AOT pipeline | TypeBox `TypeCompiler.Compile` invokes `new Function` at runtime, failing closed under strict zero-eval policies | `ajv` and `fast-json-stringify` compile schemas via runtime `new Function` by default unless precompiled offline |
| **HTTP Transport & Runtime Base** | `@supacloud/host` drives native `Bun.serve` directly (Elysia physically forbidden via `APPLICATION_DELIVERY_TIER_ELYSIA_FORBIDDEN`), zero adapter indirection | Abstract HTTP Adapter wrapping Express 5 or Fastify 5, adding bridge allocation per request | Custom Node.js `http` router and `HttpContext` wrapper | Native `Bun.serve` router wrapper | Native Node.js `http` / `http2` + `find-my-way` radix-tree router |
| **Language Extensions & Zero-Disk Virtual Modules** | TypeScript 7.1 `contentMapper` + Rust Oxc direct imports for `.zmodel`, `.graphql`, `.read.sql`, `.linq` (`groupBy`/`having`/keyset cursors), and `.logdef` (zero-alloc logging + `Symbol.dispose`) with exact UTF-16 `SpanMap` | Standard `.ts` only; GraphQL / Prisma require separate disk-writing CLI codegen steps before compilation | Standard `.ts` + Edge server-rendered template engine | Standard `.ts` only | Standard `.ts` / `.js` only |
| **PostgreSQL RLS & Composite Index Verification** | ZModel projects `FORCE ROW LEVEL SECURITY` + `(SELECT auth.uid())` InitPlan (`SC4235`); `SC4255` verifies B-tree E-S-R / E-G-S composite indexes and live PGlite/PG `EXPLAIN` plans across `.linq` / `.read.sql` / inline SQL with auto-fix | No built-in DB governance; delegated to Prisma / TypeORM / Drizzle without compile-time RLS or B-tree index proofs | Built-in Lucid ActiveRecord ORM; runtime query building without compile-time RLS projection or index coverage checks | No built-in data layer; userland Drizzle / Prisma / `Bun.SQL` | No built-in data layer; connected via `@fastify/postgres` or external ORMs |
| **Durable Writes & Typed Error Contracts** | `@Command` single-RTT PostgreSQL CTE atomic receipt, audit, and Outbox ledger; enforces `Effect<A, E, R>` exhaustive error mapping and bounded retries (`SC3030`–`SC3050`) | Plain `async` controllers + thrown `HttpException`; idempotency receipts and Outbox left to application glue | Plain `async` controllers + exception handlers; background jobs rely on external Redis drivers | Plain `async` handlers returning union responses; no durable command ledger primitive | Plain `async` handlers; no built-in durable command or typed error algebra |
| **Large-Monolith Typecheck Scalability** | Flat explicit controller/command signatures + 8-pass multi-core Rust Oxc syntax scans + `< 4 KB` `.supacloud/ai-digest.md` keep 100+ module incremental checks fast | Flat class method signatures keep `tsc` stable, though string tokens and dynamic modules hide wiring blind spots | Flat controller class signatures with clear folder conventions | Deeply chained route generics inflate `tsc` type instantiation latency and IDE memory on large route trees | Per-route generics isolate inference, though `declare module 'fastify'` augmentations require manual discipline |
| **End-to-End Client & Polyglot SDKs** | Single `ApplicationGraph` emits zero-reflection `client.ts` (enforcing required `idempotencyKey`), OpenAPI 3.1 (`openapi-diff` breaking gate), and Python / Go / Dart SDKs | `@nestjs/swagger` scans runtime metadata to emit OpenAPI for external client codegen | Tuyau provides route-derived end-to-end TypeScript client typing | Eden Treaty infers TypeScript client types directly from exported router types without codegen | Relies on `@fastify/swagger` OpenAPI export paired with external generators |
| **Multi-Tenant Platform & Autonomous Ops Synergy** | Natively integrated with Rust `Pingap` ingress, `data-gateway` (`pgredis` L1 + `LISTEN/NOTIFY` cache & rate limits), `Postrust`, `opsd` Release Saga v2, and single-file `Standalone` | Application process only; ingress, tenant isolation, Redis cache, queues, and rollback sagas require external infra | Application process only; sessions, cache, rate limits, and queues depend on Redis or external services | Application process only | Application process only |

## 3. Six Structural Advantages of SupaCloud

### 3.1 NestJS-Grade Modular Discipline with Micro-Framework-Beating Throughput

Engineering teams traditionally face a trade-off between **architectural governance (NestJS / AdonisJS)** and **raw throughput / cold-start speed (Elysia / Fastify)**: adopting runtime IoC containers, interceptor pipelines, and reflection validation adds per-request allocation and cold-start latency, while dropping down to a bare HTTP router leaves large modular monoliths without enforced module boundaries.

SupaCloud eliminates that trade-off at compile time. Developers author familiar `@Module`, `@Controller`, `@Injectable`, `@Command`, and 8-tier Fabric declarations, and `@supacloud/compiler` resolves the entire dependency DAG, verifies scope isolation, and weaves every aspect ahead of time. The emitted `generated/application.ts` contains only direct function calls and monomorphic object shapes (guarded by `SC4254` to preserve JavaScriptCore Hidden-Class inline caches).

On pinned Cloud CI hardware (GitHub Actions Run `51860821603`, `ubuntu-24.04` 4 vCPU + `postgres:18`, running uncached WebCrypto `ES256` verification + live PostgreSQL 18 `auth_sessions INNER JOIN auth_users` on `GET /auth/me`):

- **SupaCloud Stage-2 Native `--aot`**: **`16,248.1` median RPS** (P95 `6.047 ms`, P99 `8.078 ms`);
- **SupaCloud Native Host (`Bun.serve`)**: **`15,754.2` median RPS**;
- **Elysia 2 (`Bun 1.5`)**: **`14,802.8` median RPS**;
- **NestJS 12 (`Node 24`)**: **`9,659.1` median RPS**;
- **Fastify 5 (`Node 24`)**: **`7,732.0` median RPS**.

While enforcing full modular DI, frozen RBAC request identities, and static response contracts, SupaCloud outperforms NestJS (`~1.68x`) and Fastify (`~2.10x`) on Node 24 and slightly edges out Elysia 2 on the same Bun 1.5 runtime by eliminating runtime wrapper indirection.

### 3.2 Why SupaCloud Physically Retired Elysia and Eliminated Runtime `new Function` Validation

Fastify (`ajv` + `fast-json-stringify`) and Elysia (TypeBox `TypeCompiler.Compile`) achieve high validation speed by concatenating JavaScript source strings at startup or first request and invoking `new Function(...)`. In hardened production and Native AOT environments, this pattern introduces two structural blockers:

1. **Incompatibility with Strict Zero-Eval Sandboxes**: Multi-tenant Edge Worker sandboxes and hardened runtimes launched with `--disallow-code-generation-from-strings=strict` immediately throw a fatal error on any `eval` or `new Function` call.
2. **Native AOT Opacity & Cold-Start Spikes**: Ahead-of-time compilers cannot statically analyze dynamically synthesized functions, and compiling hundreds of route schemas on boot penalizes cold-start latency.

Consequently, `@supacloud/host` physically retired its legacy Elysia transport layer (enforcing `APPLICATION_DELIVERY_TIER_ELYSIA_FORBIDDEN` in `crates/app-compiler`'s `zero_eval.rs` and delivery gates, while classifying `elysia` and `ajv` as AOT blockers under `SC4108`):

- **Request Path**: `@supacloud/compiler` emits named static TypeBox `Code()` TypeScript narrowing validators at build time (`typebox-aot.ts`) and strips runtime schema graphs (`omitRuntimeSchemas: true`).
- **Response Path**: When a route's response shape is backed by `DataCatalogDocument` / ZModel column nullability and scalar proofs, the compiler promotes serialization to a single-pass trusted-JSON string builder (`O(K)` fast-path), avoiding redundant `JSON.stringify` scanning over verified numeric, UUID, and boolean columns.

### 3.3 Two-Layer Compiler (Rust Oxc + TypeScript 7.1 `contentMapper`) Extending Beyond `.ts`

NestJS, AdonisJS, Elysia, and Fastify are confined to standard `.ts` syntax—integrating ORM schemas, raw SQL queries, or GraphQL documents requires either external disk-writing codegen CLIs (which drift out of sync) or heavy runtime query builders and nested TypeScript generic chains.

SupaCloud splits compilation across two purpose-built planes:

- **Rust Oxc AST Data-Plane (`crates/app-compiler`)**: Powered by arena-allocated `oxc_parser` and `rayon` data parallelism (with a persistent NDJSON `worker` mode), executing 8 cross-file pure-syntax governance passes (`SC4108`, `SC4230`/`SC4236`, `SC4249`, `SC4253`, `SC4254`, and unified zero-eval auditing) plus `.linq` / `.logdef` lowering in milliseconds.
- **TypeScript 7.1 (`tsgo`) `contentMapper` Semantic Control-Plane**: Maps five first-class domain file formats virtually in memory across `@supacloud/compiler`, `BunPlugin`, `supacloudVitePlugin`, and `SupaCloudLanguageServer` with bidirectional UTF-16/UTF-8 `SpanMap` diagnostics:
  - **`.zmodel`**: Direct typed imports of table contracts, migration digests, and RLS policy metadata;
  - **`.linq`**: C#-inspired declarative query files (`from`, `join`/`leftJoin`, `where`, `groupBy`, `having`, `count`/`countDistinct`/`sum`/`min`/`max`, `distinct`, `orderBy*`/`thenBy*`, and `afterCursor`/`beforeCursor` keyset pagination lowered to PostgreSQL row-value tuples `(a, b) > ($1, $2)` or mixed-direction disjunctive predicates) compiled ahead of time into `$1..$N` parameterized SQL and monomorphic row mappers with zero runtime ORM overhead;
  - **`.logdef`**: `.NET [LoggerMessage]`-inspired zero-allocation structured loggers with `logger.isEnabled(level)` short-circuiting, compile-time `pii` / `secret` redaction, and lexical `using scope = beginScope(...)` (`Symbol.dispose`) correlation scopes;
  - **`.read.sql` & `.graphql`**: Direct imports of schema-verified read-only SQL executors and dependency-free GraphQL operation parsers.

### 3.4 Compile-Time Database Governance: From `FORCE RLS` to `SC4255` Composite Indexes & `EXPLAIN` Verification

In conventional Node/Bun frameworks, missing multi-tenant filters and unindexed multi-column queries typically escape code review and surface only during production load spikes.

SupaCloud moves database isolation and execution-plan verification into the compiler:

1. **Engine-Enforced `FORCE ROW LEVEL SECURITY`**: `@@allow` / `@@deny` rules in `zenstack/schema.zmodel` project deterministically into PostgreSQL 19 `ENABLE` + `FORCE ROW LEVEL SECURITY` policies, backed by `SC4235` `(SELECT auth.uid())` InitPlan wrapping, `SC4234` foreign-key index checks, and `SC4101` RLS predicate index verification.
2. **Unified `SC4255` B-Tree Index Verification & One-Command QuickFix**: The compiler extracts equality predicates, `GROUP BY` keys, `ORDER BY` directions (`ASC`/`DESC`), and range filters across `.linq`, `.read.sql`, and inline `SELECT` SQL, validating B-tree leftmost prefixes (`E-S-R` / `E-G-S`) and keyset cursor direction alignment against `schema.zmodel` (`@@index`, `@@unique`, `@id`). Missing composite indexes emit `SC4255` with a semantic `add_zmodel_composite_index` repair plan (`supacloud-compiler fix --write`) that inserts the exact `@@index([...])` into the owning `model`.
3. **Embedded PGlite / PostgreSQL `EXPLAIN (FORMAT JSON)` Plan Gate**: When `sql-prepare-verify` is enabled, the compiler runs parameterized `PREPARE` and `EXPLAIN (FORMAT JSON, GENERIC_PLAN)` against an embedded zero-dependency `PGlite` instance or live PostgreSQL 18/19 catalog, flagging unindexed `Seq Scan` and external-merge `Sort` degradations on high-cardinality tables and caching verified plans by `(schemaHash, sqlHash, mode)` in `.supacloud/sql-prepare-cache.json`.

```ts
// orders-summary.linq — zero-disk import lowered to parameterized SQL and verified by SC4255 E-G-S + EXPLAIN
import { OrdersTable } from "./schema.zmodel";

export const highValueCustomerSummary = from(OrdersTable)
  .where((o, p: { tenantId: string; status: string; minTotal: number }) =>
    o.tenant_id === p.tenantId && o.status === p.status,
  )
  .groupBy((o) => ({ customer_id: o.customer_id }))
  .having((g, p) => g.sum("total_cents") >= p.minTotal)
  .orderByAsc((g) => g.key.customer_id)
  .select((g) => ({
    customerId: g.key.customer_id,
    orderCount: g.count(),
    grossCents: g.sum("total_cents"),
  }));
```

### 3.5 Zero-Middleware Rust Data-Plane & Autonomous Release Synergy

NestJS, AdonisJS, Elysia, and Fastify govern only the in-process HTTP handler; production deployments still require assembling and operating external Nginx/Kong gateways, Redis cache/rate-limit clusters, BullMQ workers, S3 signing proxies, and custom migration pipelines.

SupaCloud's application stack co-designs directly with its 30 pure-Rust platform crates:

- **Redis-Free Cache & Rate Limiting (`pgredis`)**: Built-in `@supacloud/app` cache and rate-limit aspects bind directly to `supacloud-data-gateway`'s zero-copy L1 memory cache with transactional PostgreSQL `LISTEN/NOTIFY` invalidation, removing dual-write cache drift and standalone Redis operational overhead;
- **Durable `@Command` & `worker-supervisor`**: A single PostgreSQL CTE round-trip atomically commits domain mutations, idempotency receipts, audit records, and PGMQ / Webhook Outbox entries supervised by `supacloud-worker-supervisor` with fair-share backpressure and DLQ quarantine;
- **Isomorphic Dev-to-Production Topology**: Developers run a complete single-binary environment locally via `supacloud-standalone` (`SCR1`), while multi-tenant production clusters execute `supacloud-opsd` Release Saga v2 with 3-tier Postrust schema reload gates, reverse-topological Auto-CAS rollback, and host-local Stage-2 `--aot-order=pgo.order` binary derivation.

### 3.6 SupaCloud vs. .NET 9/10 + Metalama: Absorbing Non-Invasive Compile-Time Rigor Without Compiler Forks or Black-Box Weaving

Metalama is the industry benchmark for compile-time AOP and architectural validation in .NET. SupaCloud models its 8-tier Fabric specificity cascade, lossless `divorce` code materialization, and contract verification directly on the Metalama ecosystem—absorbing its non-invasive capabilities while strictly upholding five frozen architectural ceilings:

- **Full Non-Invasive Metalama (`2024.2` / `2025.1` / `2026.1` LTS / `2027.0`) & Roslyn Parity**: 8-tier deterministic Fabrics and colocated `defineControllerFabric`; persistent `.supacloud/aspects.introspection.json` provenance index paired with LSP `Aspect Explorer` inbound CodeLenses, implicit fabric woven `textDocument/references`, and `supacloud.aspectExplorer` workspace trees (`Metalama 2027.0` `.mlsym` + VS `Aspect Explorer` parity); declarative `.aspect-test.ts` + inline `// @expect-diagnostic` + `.fixed.ts` golden snapshot test suites (`Metalama.Testing.AspectTesting`); argument-filtered `suppressDiagnostics[].target` with `SC4233` anti-widening ratchets (`2024.2`); `archPredicates` (`and`/`or`/`not`) boolean reference algebra, `ReferenceKinds` (`2025.1`), and intra-module `@Internal({ allowBoundaries, allowReferenceKinds })` isolation (`SC4240`/`SC4251`/`SC4257`); Rust Oxc `syntax-pattern` AST rules (`SC4256`); deep `@Immutable()` boundary protection (`SC6016`); monomorphic `compiledCacheKey` + 128-char key compression, `schemaVersion`, frozen L1 snapshots, and fail-open distributed store resilience (`SC4055`); schema-bound `[Invariant]` contracts; per-request `requestMemoizeAspect`; ZModel data-classification log PII gates (`SC6022`) + `.logdef` `[LogProperties]` nested DTO flattening (`4263` `LOGGEN035`); and Roslyn `NetAnalyzers` enforcement for `AbortSignal` (`SC6020`/`SC6017`), `using` disposal (`SC6018`), blocking `*Sync` I/O (`SC6019`), static log templates (`SC6021`), `{ cause }` exception provenance (`SC6023` `CA2200`), and WebCrypto CSPRNG randomness (`SC6024` `CA5394`).
- **Zero Proprietary Compiler Fork**: Metalama replaces Microsoft's official `csc` compiler with a proprietary `Metalama.Compiler` Roslyn fork. SupaCloud runs directly on unmodified official TypeScript `7.1.2` (`contentMapper`) paired with a multi-threaded `#![forbid(unsafe_code)]` Rust `oxc_parser` data-plane, sharing 100% native TypeScript types across frontend and backend with zero compiler lock-in.
- **Explicit Boundary Unrolling vs. Intra-Method Black-Box Rewriting**: Metalama permits rewriting control flow inside arbitrary private methods or property getters and injecting invisible synthetic class members via `[Introduce]`. SupaCloud weaves exclusively at explicit `Module`, `Route`, `Command`, and `Job` boundaries, bans multi-call `next()` retry loops inside aspects, and freezes `@Command` return identities (`Object.is`).
- **End-to-End Unification with PostgreSQL 19 & Agent-Ready Web**: Metalama stops at C# class boundaries with zero visibility into database security policies or query execution plans. SupaCloud extends compile-time verification across PostgreSQL 19 `FORCE RLS`, `.linq` / `.read.sql` `SC4255` B-tree composite index and `EXPLAIN (FORMAT JSON)` degradation gates, single-transaction `@Command` idempotency ledgers, and lossless OpenAPI 3.1 + W3C WebMCP JSON Schema projection.

## 4. Honest Selection Boundaries: When to Choose Another Framework

No architecture optimizes for every constraint simultaneously. SupaCloud trades **runtime and database polymorphism** (standardizing strictly on native Bun + PostgreSQL 18/19) for end-to-end compile-time guarantees. An external framework is the better fit in the following scenarios:

- **Choose NestJS** when your organization runs strictly on Node.js LTS, depends heavily on legacy internal CommonJS or `reflect-metadata` SDKs, or needs polyglot persistence across MySQL, Oracle, MongoDB, and gRPC microservice meshes that cannot standardize on PostgreSQL + Bun.
- **Choose AdonisJS v6** when building a classic server-rendered Node.js MVC web application (Edge HTML templates + cookie sessions) where a Rails/Laravel-style batteries-included ActiveRecord workflow matters more than multi-tenant PostgreSQL `FORCE RLS` or single-binary Native AOT delivery.
- **Choose Elysia** when building a small, database-free or lightweight Bun edge microservice (~10–20 endpoints) where fluent route chaining and zero-codegen Eden prototyping speed outweigh modular DI boundaries, durable command ledgers, or strict `--disallow-code-generation-from-strings=strict` zero-eval enforcement.
- **Choose Fastify** when operating inside the standard Node.js ecosystem and needing a minimal, battle-tested HTTP transport layer with the broad `@fastify/*` plugin ecosystem for stateless API proxying or protocol adaptation without framework-managed domain governance.
- **Choose SupaCloud** when building medium-to-large **PostgreSQL + Bun/TypeScript** business systems, multi-tenant SaaS platforms, air-gapped / compliance-critical on-premise deployments (Ed25519-signed bundles / standalone Native AOT binaries), or high-velocity **AI Vibecoding** codebases where the compiler must mechanically enforce module boundaries, zero-escape type safety, row-level tenant isolation, B-tree composite index coverage, and transactional command durability before code merges.
- **Choose .NET 9/10 + Metalama** when your engineering organization builds primarily on C# / ASP.NET Core, relies on intra-class OOP aspect transformations (such as WPF/MAUI `INotifyPropertyChanged` property weaving or `[Introduce]` synthetic class mixins), and does not require end-to-end TypeScript contract sharing across web clients and PostgreSQL 19 governance.

### Wave-5 & Wave-6 Metalama & Roslyn Ecosystem Endgame Closing Note

With Wave-5 and Wave-6 complete, SupaCloud reaches full non-invasive convergence with Metalama `2025.1`–`2027.0` (`Metalama.Mcp`, `Metalama.Framework.Workspaces`, `Metalama.Patterns.Caching`, `Metalama.Extensions.Architecture.Aspects`), `.NET 9 / 10.2` Source Generators, and Roslyn `NetAnalyzers` while preserving all five zero-reflection, zero-method-body-rewrite, zero-`eval` architectural ceilings: adding `CachingProfile` registries (`SC4056`) alongside two-tier L1+L2 `LayeredReadCacheStore` (`PreferMaster` L1 consistency), sharded Redis Cluster `{hashTag}` slot co-location (`createPgRedisCacheStore`), and compile-time cascading tag dependency DAGs (`SC4057`), `.logdef` strongly-typed `[Counter]` / `[Histogram]` metrics codegen (`4264` / `SC6025`), OASIS `SARIF 2.1.0` export (`--sarif`), zero-JS static HTML woven diff reports (`aspects --html`), six read-only compiler/aspect MCP tools (`app_aspect_introspect`, `app_aspect_preview_diff`, `app_syntax_pattern_search`, `app_compiler_diagnostics_sarif`, `app_diagnostic_explain`, `app_code_metrics`), `@Closed()` / `InternalOnlyImplement` boundaries (`SC4258`), `includeDerivedTypes` transitive reference propagation (`SC4240` / `SC4251`), `derived-naming-convention` (`SC4243`), viral `@Experimental` (`SC4039`), Fabric & `[Durable]` AST-handle leak checks (`SC4051`), multi-app workspace aspect introspection (`aspects --workspace`), platform compatibility matrix gates (`SC4058`), `--vcs-clean` hermetic CI checks, and Roslyn `CA2245` / `CA1508` / `CA3012` + static star-height ReDoS analyzers (`SC6026` / `SC6027` / `SC6028`, **277** cataloged diagnostics total).

## 5. Deep-Dive AOP Capability Matrix & Five-Framework Side-by-Side Syntax Comparison

In real-world backend systems, how an engineering stack enforces cross-cutting concerns—authentication, rate limiting, tenant-isolated read caching, cascading post-mutation cache eviction, structured telemetry, and input/output contracts—determines both its 100-module maintainability and its runtime hot-path overhead. This section provides a dedicated 16-dimension AOP matrix and side-by-side code comparison across **SupaCloud**, **.NET 9/10 + Metalama (`2026.1` LTS / `2027.0`)**, **NestJS 12**, **AdonisJS v6**, and **Elysia 2 (with external IoC such as `tsyringe` / `inversify`)**.

### 5.1 16-Dimension AOP & Architecture-as-Code Support Matrix

| AOP / Governance Dimension | SupaCloud (`@supacloud/app` + `compiler`) | .NET 9/10 + Metalama (`2026.1`–`2027.0`) | NestJS 12 | AdonisJS v6 | Elysia 2 + IoC (`macro` + `tsyringe`) |
| --- | --- | --- | --- | --- | --- |
| **1. Weaving Timing & Compiler Dependency** | **Compile-time static unrolling** on unmodified official TS `7.1` (`contentMapper`) + safe Rust `oxc_parser` (**zero compiler fork**) | **Compile-time MSIL / Roslyn rewriting** (replaces Microsoft `csc` with proprietary `Metalama.Compiler`) | **Runtime dynamic pipeline** (boot-time `reflect-metadata` scan + per-request interceptor chain) | **Runtime middleware stack** (`start/kernel.ts` lazy class imports + per-request instantiation) | **Runtime hook queue** (lexical registration-order arrays + runtime `tsyringe` reflective resolution) |
| **2. Pointcut Granularity & Source Transparency** | **Explicit 4 boundaries** (`Module` / `Route` / `Command` / `Job`); zero business method-body rewriting, 100% transparent stack traces | **Arbitrary granularity** (private methods, property getters/setters, fields, events, plus `[Introduce]` invisible synthetic class members) | Controller class & route method level (`@UseGuards` / `@UseInterceptors` / `@UsePipes`); internal service calls bypass HTTP interceptors | **HTTP route layer only** (`Server` / `Router` / `Named` middleware stacks); direct Service or Queue calls bypass middleware | **HTTP router instance chain only** (`onBeforeHandle` / `resolve` / `onAfterHandle`); plain IoC services have no aspect boundary |
| **3. Multi-Tier Cascade & Deep Option Merging** | **8-tier deterministic specificity cascade** (`defaultAspects` -> project `fabrics` -> `transitiveModuleFabric` -> `moduleFabric` -> `inherited` -> `controllerFabric` -> `@Controller` -> operation) with compile-time `optionsStrategy: "merge"` folding | Full `ProjectFabric` / `TransitiveProjectFabric` / `NamespaceFabric` / `TypeFabric` + `IHierarchicalOptions<T>` | 3 tiers (`APP_INTERCEPTOR` -> Controller -> Method); hierarchical option merging requires custom `Reflector.getAllAndMerge` | 3 fixed stacks (`server.use` -> `router.use` -> route/group `.use(middleware.xxx(opts))`); no transitive module fabrics | Strictly lexical `.guard()` / `.use()` / `.macro()` registration order; hooks registered after `.use(plugin)` miss earlier plugin routes |
| **4. Aspect DI & Scope-Leak Proof** | `defineInjectableAspectFactory({ deps })` resolves via the static DI solver, blocking captive dependencies (`SC1002`) and cycles (`SC1001`) at compile time | `[IntroduceDependency]` into target constructor or `IServiceProvider` locator | `@Injectable()` interceptors; singleton `APP_INTERCEPTOR` injecting `Scope.REQUEST` triggers scope bubbling or runtime errors | `@inject()` middleware resolved per request via runtime IoC (requires `container_bindings_middleware`) | Native hooks access chained `decorate`/`resolve` state; external `tsyringe` requires `container.resolve()` inside hooks with zero scope DAG proof |
| **5. Topological Ordering & Mutual Exclusion** | Declarative `order: { before, after }` (exact names, `role:<role>`, `*` pivot) Kahn topo-sort + cycle gate `SC4034` + `conflictsWith` (`SC4053`) | `[AspectOrder]` attribute topological sort | Purely positional decorator array order; misordering cache before auth produces zero compile-time warning | Purely positional `kernel.ts` and `.use([...])` array order | Purely positional `.use()` / `.onBeforeHandle()` chaining order |
| **6. Compile-Time Target Eligibility** | Intrinsic `eligibility` gate (**`SC4035`**): attaching read-cache to `POST`, `@Command`, or `@Sse` fails compilation immediately; `ifEligible: true` skips safely | `BuildEligibility` compile-time rules (`LAMA0037`, etc.) | **None at compile time** (attaching `CacheInterceptor` to `POST` or streaming endpoints compiles silently) | **None at compile time** | **None at compile time** |
| **7. Statelessness & AST Handle Hygiene** | **`SC4051`** audits aspect & Fabric closures against outer state mutation and live `ts.Program` / `TypeChecker` handle leaks (`[ImmutableType]` + `[Durable]` parity) | `LAMA0870`–`LAMA0879` `[ImmutableType]` & `#1829` `[Durable]` compile-time checks | None (mutable fields on singleton interceptors easily leak state across concurrent tenants) | Middleware instantiates per request, though mutable module-level closures are unchecked | Mutable state inside plugin/macro closures is unchecked |
| **8. Write Ledger & Return Identity Integrity** | `@Command` enforces single-use `next()` (`EXECUTION_CONTINUATION_REUSED`) and `Object.is` return identity + deep freeze so receipts & audits match committed state | Permits multi-call `meta.Proceed()` retry loops and arbitrary return-value replacement | RxJS `next.handle().pipe(retry(3), map(...))` can replay mutating handlers or replace payloads | Upstream code after `await next()` can overwrite `ctx.response` freely | `onAfterHandle` / `mapResponse` can replace return payloads arbitrarily |
| **9. Caching Profiles, L1+L2 & Cluster Tag DAG** | `CachingProfile` (`SC4056`) + `createLayeredReadCacheStore` (`prefer-primary`) + `createPgRedisCacheStore({ clusterHashTag })` `CROSSSLOT`-free eviction + compile-time tag DAG (`SC4057`) | `Metalama.Patterns.Caching` (`CachingProfile`, `LayeredCachingBackend`, `PreferMaster`, Redis `{hashTag}`, `CacheItem.Dependencies`) | `@nestjs/cache-manager` (basic key/TTL caching; no compile-time tenant `varyBy` gate `SC4044` or tag dependency DAG check) | `@adonisjs/cache` (BentoCache runtime L1+L2 and tag eviction; no compile-time tenant `varyBy` or tag-closure gate) | No official caching aspect; requires manual cache lookup/write glue inside hooks |
| **10. Contracts & OpenAPI / WebMCP Projection** | Config & colocated `contracts` compile into monomorphic `generated/contracts.ts` (`SC6014`/`SC6015` + static regex ReDoS gate `SC6028`) and project onto OpenAPI 3.1 & W3C WebMCP | `Metalama.Patterns.Contracts` weaves C# parameter/return checks without projecting onto HTTP OpenAPI or WebMCP | `ValidationPipe` (`class-validator` runtime reflection), separate from `@nestjs/swagger` metadata unless using CLI plugin | Precompiled VineJS validators invoked imperatively via `request.validateUsing()` inside handlers | Inline TypeBox `t.Object` drives request validation & OpenAPI, but lacks schema-bound postcondition/cross-field invariant weaving |
| **11. Architecture-as-Code, `@Closed` & Derived Propagation** | Built-in `layer-architecture` (`SC4250`), `archPredicates` + `includeDerivedTypes` (`SC4240`/`SC4251`), `@Internal` (`SC4257`), `@Closed()` (`SC4258`), `syntax-pattern` (`SC4256`), AST metrics (`SC4249`) | `Metalama.Extensions.Architecture` + `Validation` + `Metrics` (`CanOnlyBeUsedFrom`, `InternalOnlyImplement`, `IncludeDerivedTypes`) | None built in (relies on external `eslint-plugin-boundaries` / Nx tags without DI token inheritance awareness) | None built in | None built in |
| **12. Zero-Eval & Stage-2 Native AOT** | **100% compliant** (zero `reflect-metadata`, zero `Proxy`, zero `new Function`; compiles directly via `bun build --compile --aot`) | Supports .NET NativeAOT when reflection-heavy formatters are replaced with Source Generators | `reflect-metadata`, `class-transformer`, and dynamic modules block pure static trimming and strict zero-eval sandboxes | Node.js runtime + dynamic `import()` lazy controller/middleware loading; no single-binary Native AOT pipeline | Default `TypeCompiler` invokes `new Function` (blocked in strict zero-eval); adding `tsyringe` introduces `reflect-metadata` AOT slow paths (`SC4108`) |
| **13. Lossless Source Materialization (`divorce`)** | `supacloud app aspects --materialize --strip-config --write` materializes all implicit Fabrics & contracts into explicit TS and verifies equivalence | `metalama divorce` CLI materializes woven aspects into plain C# files | Not applicable (runtime framework coupling) | Not applicable | Not applicable |
| **14. IDE Aspect Explorer & AI MCP Tooling** | `.mlsym` `O(1)` reverse index + LSP inbound CodeLens / woven references + **6 read-only compiler MCP tools** (incl. offline `app_diagnostic_explain` & `app_code_metrics`) | VS `Aspect Explorer` + `.mlsym` + `Metalama.Mcp` (`2027.0`) | No static woven-chain LSP explorer or compiler MCP | No static effective-middleware LSP explorer | No static hook-chain LSP explorer |
| **15. Declarative Aspect Testing & Audit Reports** | `.aspect-test.ts` (`// @expect-diagnostic` + `.snap` + `.fixed.ts`), `--sarif` (SARIF 2.1.0 + QuickFixes), and zero-JS `aspects --html` side-by-side diff reports | `Metalama.Testing.AspectTesting` + `HtmlWriter` + MSBuild `<ErrorLog>` SARIF | Requires booting `Test.createTestingModule` + `supertest` runtime integration tests | Requires booting `testUtils.httpServer()` runtime HTTP tests | Requires runtime `app.handle(new Request(...))` invocation tests |
| **16. PR Anti-Regression Ratchet** | **`SC4230` / `SC4233` AST ratchet** blocks PRs that remove aspect rules, relax tenant cache isolation, disable `includeDerivedTypes`, or widen suppressions | None built in | None | None | None |

### 5.2 Side-by-Side Syntax Comparison on the Exact Same Business Scenario

To compare ergonomics, type safety, and runtime cost concretely, the five snippets below implement **the exact same cross-cutting requirements on an Orders vertical slice**:

- **Read Boundary `GET /orders/:orderId`**: Automatically weave (1) a **DI-injected latency metrics aspect** ordered strictly outside read caching so cache hits are timed accurately, and (2) a **tenant-isolated named-profile read cache** (`tags: ["orders:detail"]`, excluding volatile `traceId` from the cache key);
- **Write Boundary `POST /orders/:orderId/approve`**: Enforce (1) a **precondition field contract** (`note` non-empty and trimmed), (2) **permission guard** (`orders:approve`), (3) **single-transaction durable execution preserving exact return reference identity**, and (4) **post-commit cascading tag eviction** across `orders:detail` and its dependent `orders:list` view;
- **Architectural Sealing**: Allow external modules to inject `PaymentGatewayBase` via constructor DI while forbidding any module outside `billing` from extending or implementing it.

#### 1) SupaCloud (`@supacloud/app` + `@supacloud/compiler`: Compile-Time 8-Tier Boundary AOP)

```ts
// 1. Stateless, DI-injected aspect factory with intrinsic eligibility & role-based topo-order (SC4034 / SC4035 / SC4051)
import {
  Body, Closed, Command, Controller, Get, METRICS_COLLECTOR, Module, Param, Post,
  cacheInvalidationAspect, defineInjectableAspectFactory, defineModuleFabric,
  profileReadCacheAspect, type MetricsCollector,
} from "@supacloud/app";
import { t, type Static } from "@supacloud/host";
import { Effect } from "effect";

export const orderMetricsAspect = defineInjectableAspectFactory(
  {
    effectKind: "observer",
    role: "telemetry",
    deps: [METRICS_COLLECTOR] as const,
    inheritable: true,
    // Statically guaranteed to run outside any read-cache aspect; order cycles fail with SC4034
    order: { before: ["role:read-cache"] },
  },
  (_cfg: void, collector: MetricsCollector) => async (ctx, next) => {
    const sample = collector.recordStart({
      kind: ctx.kind,
      operation: ctx.name,
      module: ctx.target?.module,
      dimensions: {},
    });
    const started = performance.now();
    try {
      const res = await next();
      await sample.finish("ok", performance.now() - started);
      return res; // @Command boundaries enforce Object.is(res, committedValue)
    } catch (err) {
      await sample.finish("error", performance.now() - started);
      throw err;
    }
  },
);

// 2. Module Fabric: co-locates architectural verification (verify) and boundary weaving (weave)
const ordersFabric = defineModuleFabric({
  verify: {
    requireCommandGovernance: { requirePermission: true, requireIdempotency: true, requireAudit: true },
    requireCacheGovernance: true,
    codeMetrics: { maxCyclomaticComplexity: 10, maxConstructorDeps: 6 },
  },
  weave: [
    { targets: ["route", "command"], aspects: [orderMetricsAspect()] },
  ],
});

// 3. @Closed() (SC4258): permits cross-module constructor DI while blocking unauthorized extends/implements
@Closed({ reason: "Settlement gateway adapters are sealed to billing", allowModules: ["billing"] })
export class PaymentGatewayBase {}

// 4. Controller & durable @Command: zero manual glue; preconditions & cascading tag DAGs close at compile time
const OrderIdParams = t.Object({ orderId: t.String({ format: "uuid" }) });
const ApproveBody = t.Object({ note: t.String({ maxLength: 200 }) });
const OrderDto = t.Object({ orderId: t.String(), status: t.String() });

@Command({
  name: "orders.approve",
  permission: "orders:approve",
  idempotency: "required",
  transaction: "required",
  audit: "orders.approved",
})
export class ApproveOrderCommand {
  execute(orderId: string, _body: Static<typeof ApproveBody>) {
    return Effect.succeed({ orderId, status: "approved" });
  }
}

@Controller("/orders")
export class OrdersController {
  constructor(private readonly approveCmd: ApproveOrderCommand) {}

  @Get("/:orderId", {
    params: OrderIdParams,
    responses: { 200: OrderDto },
    tags: ["orders:detail"],
    aspects: [
      // Folds cacheGovernance.profiles["hot-detail"] at compile time (SC4056);
      // accidentally placing this on @Post or @Sse fails compilation immediately via SC4035!
      profileReadCacheAspect({ profile: "hot-detail", excludeKeyFields: ["traceId"] }),
    ],
  })
  getDetail(@Param("orderId") orderId: string) {
    return Effect.succeed({ orderId, status: "pending" });
  }

  @Post("/:orderId/approve", {
    params: OrderIdParams,
    body: ApproveBody,
    responses: { 200: OrderDto },
    command: ApproveOrderCommand,
    // Statically expanded via cacheGovernance.tagDependencies to ["orders:detail", "orders:list"] (SC4057)
    invalidateTags: ["orders:detail"],
    // Compiles monomorphic generated/contracts.ts & projects onto OpenAPI 3.1 + W3C WebMCP (SC6014/SC6028)
    contracts: [{ path: "note", notEmpty: true, trimmed: true }],
    aspects: [cacheInvalidationAspect({})],
    effect: { required: true, dependencies: [], errors: [] },
  })
  approve(@Param("orderId") orderId: string, @Body() body: Static<typeof ApproveBody>) {
    return this.approveCmd.execute(orderId, body);
  }
}

@Module({
  name: "orders",
  fabric: ordersFabric,
  providers: [ApproveOrderCommand],
  controllers: [OrdersController],
})
export class OrdersModule {}
```

#### 2) .NET 9/10 + Metalama (`2026.1` LTS / `2027.0`: Roslyn Compiler Fork + Intra-Method AST Rewriting)

```csharp
// Replaces official Roslyn csc with Metalama.Compiler via NuGet build integration
using Metalama.Extensions.Architecture.Aspects;
using Metalama.Framework.Aspects;
using Metalama.Framework.Eligibility;
using Metalama.Framework.Fabrics;
using Metalama.Patterns.Caching.Aspects;
using Metalama.Patterns.Contracts;

[assembly: AspectOrder(AspectOrderDirection.RunTime, typeof(OrderMetricsAttribute), typeof(CacheAttribute))]

public sealed class OrderMetricsAttribute : OverrideMethodAspect
{
    // Synthetically introduces a hidden _metrics field & constructor parameter into target classes
    [IntroduceDependency]
    private readonly IMetricsCollector _metrics;

    public override void BuildEligibility(IEligibilityBuilder<IMethod> builder)
        => builder.MustNotBeStatic();

    // T# template rewrites the target method body's internal control flow at compile time
    public override dynamic? OverrideMethod()
    {
        var sw = ValueStopwatch.StartNew();
        try
        {
            var result = meta.Proceed(); // Inlined target method body
            this._metrics.RecordOk(meta.Target.Method.Name, sw.GetElapsedTime());
            return result;
        }
        catch
        {
            this._metrics.RecordError(meta.Target.Method.Name, sw.GetElapsedTime());
            throw;
        }
    }
}

internal sealed class OrdersFabric : ProjectFabric
{
    public override void AmendProject(IProjectAmender amender)
    {
        amender.SelectTypesDerivedFrom(typeof(OrdersController))
               .SelectMany(t => t.Methods)
               .AddAspectIfEligible<OrderMetricsAttribute>();
    }
}

[InternalOnlyImplement]
public interface IPaymentGateway {}

public class OrdersController
{
    [Cache(ProfileName = "hot-detail")]
    public OrderDto GetDetail(Guid orderId, [NotCacheKey] string? traceId = null)
        => new(orderId, "pending");

    [InvalidateCache(nameof(GetDetail))]
    public OrderDto Approve(Guid orderId, [NotEmpty] string note)
        => new(orderId, "approved");
}
```

#### 3) NestJS 12 (Runtime `reflect-metadata` + RxJS `Observable` Interceptor Chain)

```ts
// Requires reflect-metadata & rxjs; allocates ExecutionContext + Observable pipeline on every request
import {
  Body, CallHandler, Controller, ExecutionContext, Get, Injectable,
  Module, NestInterceptor, Param, ParseUUIDPipe, Post, SetMetadata,
  UseGuards, UseInterceptors,
} from "@nestjs/common";
import { CacheInterceptor, CacheTTL } from "@nestjs/cache-manager";
import { Observable, tap } from "rxjs";

@Injectable()
export class OrderMetricsInterceptor implements NestInterceptor {
  constructor(private readonly metrics: MetricsService) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    const started = performance.now();
    const handlerName = `${ctx.getClass().name}.${ctx.getHandler().name}`;
    return next.handle().pipe(
      tap({
        next: () => this.metrics.recordOk(handlerName, performance.now() - started),
        error: () => this.metrics.recordError(handlerName, performance.now() - started),
      }),
    );
  }
}

// Caveats:
// 1. Execution order is purely manual; listing CacheInterceptor before OrderMetricsInterceptor skips metrics on hits with zero compiler warning.
// 2. Placing @UseInterceptors(CacheInterceptor) on a @Post mutation compiles without error.
// 3. No compile-time cascading tag DAG or @Command return-identity freeze; cache eviction is imperative boilerplate inside handlers.
@Controller("orders")
@UseInterceptors(OrderMetricsInterceptor)
export class OrdersController {
  constructor(private readonly orders: OrdersService) {}

  @Get(":orderId")
  @UseInterceptors(CacheInterceptor)
  @CacheTTL(30_000)
  getDetail(@Param("orderId", ParseUUIDPipe) orderId: string) {
    return this.orders.getDetail(orderId);
  }

  @Post(":orderId/approve")
  @UseGuards(PermissionsGuard)
  @SetMetadata("permission", "orders:approve")
  async approve(@Param("orderId", ParseUUIDPipe) orderId: string, @Body() dto: ApproveOrderDto) {
    const res = await this.orders.approve(orderId, dto);
    await this.orders.evictOrderCaches(orderId); // Manual imperative cache eviction
    return res;
  }
}

@Module({ controllers: [OrdersController], providers: [OrdersService, OrderMetricsInterceptor] })
export class OrdersModule {}
```

#### 4) AdonisJS v6 (Runtime `@inject()` IoC + 3-Stack `HttpContext` Middleware + Bouncer)

```ts
// app/middleware/order_metrics_middleware.ts — clean downstream/upstream await next(), scoped strictly to HTTP
import { inject } from "@adonisjs/core";
import type { HttpContext } from "@adonisjs/core/http";
import type { NextFn } from "@adonisjs/core/types/http";
import MetricsService from "#services/metrics_service";

@inject()
export default class OrderMetricsMiddleware {
  constructor(private metrics: MetricsService) {}

  async handle(ctx: HttpContext, next: NextFn) {
    const started = performance.now();
    try {
      await next();
      this.metrics.recordOk(ctx.route?.name ?? ctx.request.url(), performance.now() - started);
    } catch (error) {
      this.metrics.recordError(ctx.route?.name ?? ctx.request.url(), performance.now() - started);
      throw error;
    }
  }
}

// start/routes.ts
import router from "@adonisjs/core/services/router";
import cache from "@adonisjs/cache/services/main";
import vine from "@vinejs/vine";
import { middleware } from "#start/kernel";

const approveValidator = vine.compile(vine.object({ note: vine.string().trim().minLength(1).maxLength(200) }));

router
  .group(() => {
    router.get("/orders/:orderId", async ({ params, auth }) => {
      // Cache reads, tenant namespace scoping, and tags are imperative calls inside each handler
      return cache.namespace(`tenant:${auth.user!.tenantId}`).getOrSet({
        key: `order:${params.orderId}`,
        ttl: "30s",
        tags: ["orders:detail"],
        factory: () => ({ orderId: params.orderId, status: "pending" }),
      });
    });

    router.post("/orders/:orderId/approve", async ({ params, request, bouncer }) => {
      await bouncer.authorize("orders:approve");
      const payload = await request.validateUsing(approveValidator);
      const result = { orderId: params.orderId, status: "approved", note: payload.note };
      // Tag eviction is manual; typos or forgotten dependent tags have no compile-time SC4045/SC4057 check
      await cache.deleteByTag({ tags: ["orders:detail", "orders:list"] });
      return result;
    });
  })
  .use([middleware.auth(), middleware.orderMetrics()]);
```

#### 5) Elysia 2 + IoC (`macro` Lifecycle Hooks + `tsyringe` External Dependency Injection)

Pairing Elysia with external IoC exposes an inherent architectural tension between **chained functional context inference** and **decorator-based IoC containers (`tsyringe` / `inversify` / `elysiajs-di`)**:

```ts
// tsyringe requires emitDecoratorMetadata: true + reflect-metadata (triggering JSC AOT slow-path SC4108)
import "reflect-metadata";
import { Elysia, t } from "elysia";
import { container, injectable, singleton } from "tsyringe";

@singleton()
class MetricsCollector {
  record(op: string, ms: number, ok: boolean) { /* ... */ }
}

@injectable()
class OrdersService {
  constructor(private readonly metrics: MetricsCollector) {}
  async approve(orderId: string, note: string) {
    return { orderId, status: "approved" as const, note };
  }
}

// Elysia 1.2+/2.0 object macro wrapping auth & timing hooks
const governancePlugin = new Elysia({ name: "orders-governance" }).macro({
  permission(requiredPerm: string) {
    return {
      beforeHandle({ headers, status }) {
        const perms = (headers["x-permissions"] ?? "").split(",");
        if (!perms.includes(requiredPerm)) return status(403, { code: "FORBIDDEN" });
      },
    };
  },
  observed(operationName: string) {
    return {
      beforeHandle({ store }) {
        (store as Record<string, number>)[operationName] = performance.now();
      },
      afterHandle({ store }) {
        const started = (store as Record<string, number>)[operationName] ?? performance.now();
        // Hooks are decoupled from IoC: must pull singletons imperatively via container.resolve()
        container.resolve(MetricsCollector).record(operationName, performance.now() - started, true);
      },
    };
  },
});

// Three structural trade-offs:
// 1. Hooks obey mutable registration order: routes registered before .use(governancePlugin) silently miss plugin hooks.
// 2. t.Object compiles at runtime via TypeCompiler (new Function), failing closed in strict zero-eval Edge/AOT sandboxes.
// 3. Adopting @Controller decorator wrappers (elysiajs-di / elysia-decorator) for constructor DI breaks Elysia's chained return-type inference for Eden Treaty while still lacking compile-time eligibility (SC4035) or scope-leak (SC1002) checks.
export const ordersApp = new Elysia({ prefix: "/orders" })
  .use(governancePlugin)
  .get(
    "/:orderId",
    async ({ params }) => ({ orderId: params.orderId, status: "pending" }),
    {
      params: t.Object({ orderId: t.String({ format: "uuid" }) }),
      observed: "orders.getDetail",
    },
  )
  .post(
    "/:orderId/approve",
    async ({ params, body }) => {
      const svc = container.resolve(OrdersService);
      return await svc.approve(params.orderId, body.note.trim());
    },
    {
      params: t.Object({ orderId: t.String({ format: "uuid" }) }),
      body: t.Object({ note: t.String({ minLength: 1, maxLength: 200 }) }),
      permission: "orders:approve",
      observed: "orders.approve",
    },
  );
```

### 5.3 Architectural Takeaway: Why Static Boundary Fabrics + Zero-Container DI Win on AOT TypeScript

Comparing the five implementations side by side highlights three decisive boundaries:

1. **Compared to NestJS 12 & AdonisJS v6**: SupaCloud preserves clean `@Module` / `@Controller` / constructor-DI ergonomics while shifting 100% of reflection metadata lookups, RxJS `Observable` allocations, and dynamic container resolution from every HTTP request to **compile time**—unlocking static attachment eligibility (`SC4035`), topological cycle detection (`SC4034`), stateless aspect auditing (`SC4051`), and cascading cache-tag DAG verification (`SC4057`).
2. **Compared to Elysia 2 + External IoC (`tsyringe` / `inversify`)**: Bolting a decorator IoC container onto a chained micro-framework incurs `reflect-metadata` + `new Function` zero-eval/AOT penalties while severing chained Eden type inference and leaving non-HTTP commands/jobs ungoverned. SupaCloud keeps flat class method signatures (keeping 100-module `tsc` checks fast) while emitting zero-reflection typed `client.ts`, OpenAPI 3.1, W3C WebMCP manifests, and Stage-2 Native AOT binaries from one `ApplicationGraph`.
3. **Compared to .NET 9/10 + Metalama**: SupaCloud absorbs Metalama's high-leverage compile-time primitives—8-tier Fabrics, `BuildEligibility`, `CachingProfile` + L1/L2 layered cache + tag DAGs, `@Closed()` / `includeDerivedTypes`, lossless `divorce`, and `Metalama.Mcp`—while **freezing five hard ceilings** (explicit boundaries only, zero synthetic class members, zero Turing-complete compile-time user scripts, zero `@Command` `next()` replay, and zero compiler fork) so standard `tsc` works out of the box and compile-time proofs extend all the way into PostgreSQL 19 `FORCE RLS` and `SC4255` index plans.
