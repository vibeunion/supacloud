# Static DI, Two-Layer AOT Codegen & Boundary AOP Specification

[English](static-aop.md) | [简体中文](static-aop.zh-CN.md)

Status: **FROZEN**. The implemented static aspect pipeline and Angular-style constructor dependency-injection semantics are frozen: runtime pointcut discovery, method proxies, reflection containers, and browser-surface Angular APIs are permanently excluded. `@supacloud/app` and `@supacloud/app/core` never import `@angular/core`; the bundler external compatibility bridge is isolated inside `@supacloud/app/runtime`, and `createApplication` exposes no `injector` property.

Start from the [Application Framework & Native Host Guide](../application-framework.md) for day-to-day feature engineering; see [metalama-alignment.md](metalama-alignment.md) for the 8-tier compile-time Fabric cascade and ceiling proofs, [framework-comparison.md Section 5](../framework-comparison.md#5-deep-dive-aop-capability-matrix--five-framework-side-by-side-syntax-comparison) for the 16-dimension AOP matrix and side-by-side syntax comparison against `.NET Metalama`, `NestJS`, `AdonisJS`, and `Elysia + IoC`, and [tiered-aot-governance.md](tiered-aot-governance.md) for two-mode PublishAot and Stage-2 binary derivation rules.

## Architectural Baseline

SupaCloud treats **Metalama as the primary compile-time reference** for aspects, Fabrics, architectural verification, and code materialization; Micronaut, NestJS, and Angular serve strictly as secondary semantic references that never override Metalama's static weaving, attachment eligibility, deterministic ordering, or auditability rules. HTTP and Worker execution run exclusively on the zero-Elysia `Bun.serve` native host `@supacloud/host` (the legacy `@supacloud/elysia` package and `hostTarget` option are physically retired and migrated automatically via `supacloud-compiler migrate --write`).

### Two-Layer Static Codegen Invariant

Both Bun Standalone bytecode (`--compile --bytecode --trim --format=esm`, retaining JSC FTL JIT) and Native AOT (`--compile --aot --trim`, requiring the verified `bundle/index.aot.ts` sidecar) rely on monomorphic, zero-reflection static code under the `verifyZeroEval` gate:

1. **Data Hot Paths Compile into Monomorphic Static TypeScript**: TypeBox route request validation and parameter coercion (`route-schema-aot.ts`), single-pass JSON response serializers (`response-serializer-aot.ts`), constructor DI factories and positional direct invokers (`generate.ts`), PII path-trie redactors (`pii-codegen.ts`), compile-time field contracts (`contract-codegen.ts`), static SQL row mappers, and typed RPC/SQL facades are all generated as static TypeScript at build time—never polymorphic schema-tree interpreters or reflective containers.
2. **Control-Flow Aspects Use Compile-Time Fabrics + Fixed `aspectPipeline` Without Rewriting Method-Body ASTs**: The compiler never emits `*.woven.ts` method-body rewrites or runtime `Proxy` wrappers. Intrinsic metadata (`defineStaticAspect`), DI-backed aspects (`defineInjectableAspect`), prerequisite closures (`requires`), partial-order topological sorting (`SC4034`, `SC4038`), attachment eligibility (`SC4035`), and target structural contracts (`SC4036`) resolve completely at compile time. Generated code emits top-level pre-frozen `CompiledAspectTargetMeta` (`ctx.target`), unrolls non-Command `observer`/`guard` chains into monomorphic direct calls, and preserves single-transaction receipts and `Object.is` result identity on `@Command` boundaries.

| Reference System | Adopted Scope | Explicitly Excluded |
| --- | --- | --- |
| **Metalama (Primary)** | 8-tier `fabrics` / `defineModuleFabric` / `defineTransitiveModuleFabric` / `defineControllerFabric` (`match -> verify + weave`), `defineStaticAspect`, `defineInjectableAspect`, `ctx.target`, `requires`, topological sort, mechanized falsification, and compile-time contracts | Arbitrary method-body AST rewriting, class-member injection, or Turing-complete compile-time templates |
| Micronaut (Secondary) | Compile-time semantic analysis, dependency-graph verification, direct `new` factories, and fixed aspect call chains | JVM dynamic proxy classes or transparent private-method interception |
| NestJS | Domain organization via `@Module` / Provider / `@Controller`, private-by-default bindings, explicit `exports` | Runtime reflection containers or server-side RxJS interceptor pipes |
| Angular | Constructor parameter tokens, `@Optional()` / `@Self()` / `@SkipSelf()`, `providedIn: "root"`, `useExisting`, `multi: true`, and deterministic teardown hooks | DOM injectors, runtime `inject()` on server request paths, or implicit cross-module scope bubbling |

<a id="已实施的静态服务端-di-语义"></a>
## Implemented Static Server-Side DI Semantics

Dependency verification, static factory codegen, and `executionPlan` share a single static resolver. Cross-module dependencies resolve exclusively along explicit `exports` edges; diamond re-exports share a single instance, while two independent bindings for the same token trigger `SC2013`.

| Declaration Form | Compiled Resolution Behavior |
| --- | --- |
| Standard constructor parameter | Current module → exported `imports` → `providedIn: "root"` default binding → explicit platform token |
| `@Self()` | Resolves strictly within the current scope without falling back to parent scopes or `imports` |
| `@SkipSelf()` | Skips the local binding; `request` / `job` scopes may fall back to their module's `application` parent scope and exported `imports` (missing target triggers `SC2005`) |
| `@Optional()` | Injects `null` (never `undefined`) when no visible binding exists; does not exempt scope violations, ambiguity, or circular dependencies |
| Combined parameter modifiers | Evaluated independently per parameter index; combining `@Self()` and `@SkipSelf()` on the same parameter triggers `SC2014` |
| `useExisting` | Aliases the target instance or target `multi` array without duplicate instantiation or teardown (self-alias triggers `SC2004`/`SC2008`; cycles trigger `SC1007`) |
| `multi: true` | Collects all contributions in declaration order and injects a frozen read-only array; mixing lifecycle scopes triggers `SC2016` |
| `providedIn: "root"` | Participates in global cycle and reachability analysis as an application-wide default provider (unreferenced bindings may emit `SC5001`) |

`application` singletons are forbidden from injecting `request`- or `job`-scoped bindings (`SC1002`). `request` and `job` are sibling scopes that cannot be exported or borrowed across modules (`SC2015`)—cross-feature collaboration passes explicit arguments through `application`-scoped ports. Every request or job scope is concurrency-isolated, executes teardown hooks in reverse instantiation order if mid-construction throws, and deduplicates disposal idempotently.

## Single Business Write & Governance Boundary

HTTP wire parsing, TypeBox request/response validation, and status-code mapping belong to `@supacloud/host`; permission re-verification, 4-state idempotency receipts, single PostgreSQL transactions, and durable audit records belong exclusively to the `@Command` durable adapter.

```text
HTTP / Worker / Trusted CLI
  → Ingress Schema Validation & Verified Identity Binding
  → Governed @Command Entrypoint
      → Permission Check + Idempotency Receipt Lock + Single DB Transaction
      → Compiled Static Aspect Chain & Business Handler
          → Pure TypeScript Domain Logic + transaction.db
      → Domain Writes + execution_receipts + execution_audit Committed Atomically
  → Wire Response Serialization or Effect Error Tag Mapping
```

Every aspect obeys six hard invariants:

1. **Static Explicit Binding**: Attach via named static aspects or compile-time Fabrics; `defineOperationAspect` requires static string literals for `kind` and `name` matching the target (`SC4030`), and bare `command.execute()` calls bypassing governance are blocked (`SC4029`).
2. **Single Continuation**: Call `next()` at most once on the normal execution path; never cache, replay, or silently retry mutating business operations inside an aspect.
3. **Single Transaction & Ledger**: Command aspects execute inside the active governed continuation and must never open a second DB transaction, maintain a shadow idempotency table, or write business audit rows on a separate connection.
4. **Result Identity Preservation**: Command aspects must return the exact reference produced by `next()` (verified via `Object.is`); plain objects and arrays are deep-frozen so receipts and audit logs match committed state.
5. **Clean Scope Hygiene**: Never cache request or job identities inside `application` singletons; pass ports explicitly through constructors.
6. **Transparent Failure Semantics**: Never swallow downstream failures or mask `outcome_unknown` write states as success; public HTTP errors map deterministically from Effect error tags.

## Implementation & Verification References

- Runtime continuation and scope teardown contract: `packages/app/EXECUTION.md`
- Static DI / AOP and Metalama Waves 2–6 regression suites: `packages/compiler/src/framework-architecture.test.ts`, `packages/compiler/src/static-di-aop.test.ts`, `packages/compiler/src/metalama-ecosystem-wave2.test.ts` through `metalama-ecosystem-wave6.test.ts`
- Metalama alignment and hard ceiling proofs (260 cataloged diagnostics + 6 read-only compiler MCP tools): [metalama-alignment.md](metalama-alignment.md)
- Five-framework 16-dimension AOP matrix & side-by-side syntax comparison: [framework-comparison.md](../framework-comparison.md#5-deep-dive-aop-capability-matrix--five-framework-side-by-side-syntax-comparison)
