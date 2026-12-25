# Metalama Alignment Under SupaCloud's Static Architecture

Status: **Implemented production compile-time layer** on top of the frozen static
AOP and Angular-style DI contracts described in [static-aop.md](static-aop.md).

SupaCloud aligns with **Metalama** at **compile time** (AST analysis, static
weaving, wildcard selectors, `role:*` / `*` topological ordering, eligibility,
contracts, metrics, tag-based caching, architecture-as-code, governance ratchet,
live LSP transparency, production-faithful diff preview, and source
materialization / `divorce`) while preserving every hard SupaCloud runtime
invariant:

- Frozen `Aspect` runtime signature `(context, next) => ...` and `invokeAspect`
  semantics (`Object.is` result-identity preservation on Commands, single-use
  continuations, structured lifetime draining).
- **Zero** runtime pointcut discovery, `Proxy`, reflection containers, `eval`,
  `new Function`, dynamic `import()`, or arbitrary business method-body rewriting.
- Full compatibility with default Bun standalone `bytecode` (`--compile --bytecode --trim --format=esm`)
  and opt-in native `aot` (`--compile --aot --trim`) profiles.
- One durable Command transaction, receipt, and audit ledger.

## Capability Mapping Matrix

| Metalama Concept | SupaCloud Equivalent | Compiler / Diagnostic Enforcement |
| --- | --- | --- |
| Aspect attributes & metadata | `defineStaticAspect`, `defineBoundaryAdvice`, `defineInjectableAspect`, `defineStaticAspectFactory`, `defineInjectableAspectFactory` (`@supacloud/app`, `/aspects`) | Non-enumerable `STATIC_ASPECT_META` / `INJECTABLE_ASPECT_META`; AST-extracted in `aspect-metadata-ast.ts` |
| `IAspect.AddAspect` prerequisites | `requires` on `defineStaticAspect`, `aspectRules`, `aspectPolicies`, and `fabrics` | Transitively woven and topologically ordered with `requiredBy` provenance |
| Aspect Ordering (`AspectOrderAttribute`) | `order: { before, after }` supporting exact names, `role:<role>`, and `*` pivot | Deterministic Kahn topo-sort; **`SC4034`** (`aspect-order-cycle`); semantic hashes preserve execution order |
| Aspect Eligibility (`BuildEligibility`) | `eligibility: { allowedTargets, httpMethods, readOnlyOnly, forbidInsideTransaction, requireIdempotency, requireAuth }` | **`SC4035`** (`aspect-ineligible-target`) with `remove_explicit_aspect` quickfix for explicit bindings |
| Target Structural Contracts (`meta.ReportDiagnostic`) | `requireTargetContract: { requireErrorMappings, requireResponseSchema, requireAudit, requireModuleTags, forbidPublicAuth, requireCacheTags }` | **`SC4036`** (`aspect-target-contract-violation`) |
| Project / Module Fabrics & Structural Selectors | `defineModuleFabric` (`importers`, `verify`, `weave`) and `supacloud.config.ts` `fabrics` with `match` (`modules`, `excludeModules`, `tags`, `excludeTags`, `operations`, `excludeOperations`, `httpMethods`, `pathPrefixes`, `operationPrefixes`, `auth`, `transactional`, `streaming`), opt-in `matchMode: "glob"` (default `"exact"`), and `ifEligible: true` (`AddAspectIfEligible`) | **`SC4037`** (`fabric-importer-violation`), **`SC4033`** (`aspect-policy-conflict`), **`SC4216`** (`arch-require-naming-convention`), **`SC4217`** (`arch-module-dependency`) |
| `IHierarchicalOptions<T>` Cascade & Option Merging | 6-tier specificity (`defaultAspects < project fabric/policy < moduleFabric < inherited < @Controller < operation`) + `optionsStrategy: "replace" \| "merge"` | Recursively merges plain-object `factoryArgs[0]` at compile time into one hoisted `__configuredAspect_<Module>_<name>_<hash8>` constant; higher specificity overrides without spurious `SC4033` |
| `[Controller]` Cascade & `[Inherited]` Propagation | `@Controller({ aspects, skipAspects })` & `StaticAspectMeta.inheritable: true` | Cascades controller aspects onto routes (`declaredBy: "controller"`) and walks `extends` chains across `@Controller`/`@Command`/`@Job` (`declaredBy: "inherited"`); reflected in diff preview & `divorce` materialization |
| `[Experimental]` Opt-In Gate | `experimental?: string` on `@Module`, `@Injectable`, `@Command`, `@Job`, `StaticAspectMeta` + `allowExperimental?: readonly string[]` on `@Module` | **`SC4039`** (`experimental-dependency-usage`) with `allow_experimental_dependency` QuickFix |
| `Metalama.Patterns.Caching` (`[Cache]`, `[InvalidateCache]`) | `createDeterministicCacheKey`, `createReadCacheAspect` (`tags`), `createCacheInvalidationAspect` (`keys`, `prefixes`, `tags`, `context.target.invalidateTags`) + `ReadCacheStore.registerTags` / `invalidateTag` | `SC4105` / `SC4035` rejects read caching on writes/Commands; invalidation runs strictly after `next()` and preserves `Object.is` identity |
| `Metalama.Patterns.Contracts` (Preconditions / Postconditions) | Runtime `createContractAspect` + compile-time zero-reflection `compileContractValidator` / `renderContractsModule` emitting `generated/contracts.ts` (bounds, `integer`, `email`, `uuid`, `url`, `phone`, `uniqueItems`, hoisted `pattern`, cross-field comparisons, `STATIC_ASPECT_META`) | **`SC6014`** (`contract-unknown-field`), **`SC6015`** (`contract-invalid-rule`), per-validator/per-field **`SC4230`** ratchet protection; generated contract aspects unroll monomorphically on routes/jobs |
| `Metalama.Extensions.Metrics` | `createMetricsAspect` + `createInMemoryMetricsCollector` (counts, ok/error, in-flight gauge, min/max/total duration) | Recognized with intrinsic `{ effectKind: "observer", role: "telemetry" }` |
| Architecture as Code (`Metalama.Extensions.Architecture`) | `architectureRules` & unified `fabric.verify` (`forbid-*`, `require-command-governance`, `onlyDependOnModules`, `forbidDependOnModules`, `can-only-be-used-from`, `require-operation-aspects`, `experimental-api`, `naming-convention`) | **`SC4201`**–**`SC4209`**, **`SC4216`**, **`SC4217`**, **`SC4240`** (`arch-can-only-be-used-from`), **`SC4241`** (`arch-require-operation-aspects`), **`SC4242`** (`arch-experimental-api`), **`SC4243`** (`arch-naming-convention`) |
| Quickfixes | Semantic AST repairs (`remove_aspect_policy`, `remove_fabric_weave_rule`, `remove_module_import`, `reorder_explicit_aspects`, `remove_explicit_aspect`, `allow_experimental_dependency`) | Preview-first via `applyDiagnosticFix`, delivery wire projection, and LSP code actions |
| IDE Transparency, Testing & Diff Preview | `SupaCloudLanguageServer` live config/fabric weaving, `@Job` go-to-definition (`JobNode.file`), hover cards (`@Command`, `@Job`, `@Controller`, route handlers), route-level `@Get`/`@Post` inlay hints, `"Diff Woven AOP"` CodeLens, `renderAspectDiffPreview` (DI resolution + monomorphic unrolling), `runAspectTestScenario` (`contractsCode`, `aspectDiff`) | Read-only before/after TypeScript & unified diffs annotated with provenance badges and `executionMode` |
| `metalama divorce` (Code Materialization) | `materializeProjectAspects` (supports 0/1/2-arg routes, separate `*.job.ts` via `JobNode.file`, `@Controller({ aspects, skipAspects })` cascade stripping, `inheritable` + merged `factoryArgs` materialization, config + colocated `defineModuleFabric({ weave })` stripping) + `verifyAspectDivorceEquivalence` (stages + `factoryArgs` parity) | Deterministic AST rewrite emitting explicit `aspects: [...]` arrays and imports (dry-run by default) |
| Anti-Regression Ratchet | Synchronous AST `checkGovernanceRatchet` (`SC4230`) | Per-ID/per-constraint diffing across `architectureRules`, `defaultAspects`, `fabrics`, `aspectPolicies`, `aspectRules`, colocated `@Module({ fabric })`, and per-validator/per-field `contracts` |
| Compile-Time ReBAC v1.2 Static Governance | `rebacGuardAspect`, `createRebacGuardAspect` (root `@supacloud/app`, `optionsStrategy: "merge"`, `role: "authz"`, `inheritable: true`, `deps: [RESOURCE_AUTHZ_EXPLAIN_PORT]`), `@RequirePermission`, `fabric.verify.requireRebacGovernance` | `SC4035` blocks weaving on `transaction: "required"` Commands / `auth: "public"` routes; **`SC4040`** (`rebac-missing-contract`), **`SC4041`** (`rebac-unknown-resource-param`), **`SC4042`** (`rebac-catalog-mismatch`), **`SC4043`** (`rebac-spec-invariant`) cross-check ZModel `supacloud:rebac*` metadata; `SC4202`/`SC4241`/`SC4230` enforce and ratchet `requireRebacGovernance`; surfaced in `inspectApplicationAspects`, `renderAspectDiffPreview`, and LSP hover/diagnostics |
| Cache & RateLimit (`data-gateway::pgredis`) | `READ_CACHE_STORE_PORT`, `RATE_LIMIT_STORE_PORT`, `extractCacheScopeIdentity`, `readCacheAspect`, `cacheInvalidationAspect`, `rateLimitAspect` (`optionsStrategy: "merge"`, `inheritable: true`), `cacheGovernance`, `fabric.verify.requireCacheGovernance` | **`SC4044`** (`cache-missing-tenant-vary`), **`SC4045`** (`cache-tag-mismatch` syntax & tag-closure cross-check), fail-closed `ASPECT_CACHE_IDENTITY_REQUIRED`, `SC4230` ratchet |
| Object Storage (`storage_plane` + `cap-std`) | `storageBuckets` config contracts, `renderStorageBucketsModule` (`generated/storage-buckets.ts` with `buildBucketObjectPath`, `assertBucketUploadAllowed`, `STORAGE_BUCKET_RLS_SQL`) | **`SC4046`** (`transactional-command-external-storage-write`), **`SC4047`** (`unprotected-storage-bucket` RLS & `@InfraResource(kind: "bucket")` closure), `SC4230` ratchet on `public`, `fileSizeLimit`, `allowedMimeTypes`, `rls` |
| Outbox / PGMQ Queues (`worker-supervisor`) | `@Job({ queue })`, `queueGovernance`, `fabric.verify.requireQueueGovernance`, LSP `@Job` hover queue metadata | **`SC4048`** (`queue-topology-mismatch`), **`SC4049`** (`outbox-job-schema-mismatch` incl. `@pii` `"[REDACTED]"` checks), **`SC4245`** (`arch-require-queue-governance`), `SC4230` ratchet |
| Image & Media (`image-gateway` + `media-pipeline`) | `imagePresets` config contracts, `renderImagePresetsModule` (`generated/image-presets.ts` with `buildPresetImageQuery`, `buildPresetImageRenderUrl`), `fabric.verify.forbidSyncHeavyMedia` | **`SC4050`** (`invalid-image-preset`), **`SC4244`** (`arch-forbid-sync-heavy-media` blocking `sharp`/`ffmpeg`/unbounded base64 JSON), `SC4230` ratchet on preset removal, `access`, `maxWidth`/`maxHeight`, and `watermark.required` |

## CLI Workflows

```sh
# Inspect effective woven aspect provenance
supacloud-compiler aspects [rootDir] [--target <module-or-op>] [--json]

# Preview Metalama-style before/after unified diffs (also available via `supacloud app explain --aspects --diff`)
supacloud-compiler aspects [rootDir] --diff [--target <name>] [--json]

# Preview or apply divorce/materialization into explicit source declarations
supacloud-compiler aspects [rootDir] --materialize [--strip-config] [--write]
```

## Wave 7 Convergence — Transitive Fabrics, DI-Backed Built-in Aspects & Schema-Grounded Contracts

1. **`TransitiveProjectFabric` Equivalent (`defineTransitiveModuleFabric` & 7-Tier Cascade)**:
   - `ModuleFabricScope = "module" | "importers" | "module-and-importers"` and `includeTransitive?: boolean` propagate both `verify` rules and `weave` aspect policies across direct and multi-hop `@Module({ imports })` graphs (skipping empty consumer sets so zero-importer SDK modules never leak rules globally).
   - Deterministic **7-Tier Specificity Cascade**: Tier 0 (`defaultAspects`) -> Tier 1 (project `fabrics` / `aspectPolicies`) -> Tier 2 (`transitiveModuleFabric`, `SC4033` across competing SDK fabrics) -> Tier 3 (own colocated `moduleFabric`) -> Tier 4 (`inherited`) -> Tier 5 (`controller`) -> Tier 6 (operation-direct), with `SC4038` (`explicit-aspect-order-violation`) + `reorder_explicit_aspects` QuickFix.
2. **DI-Backed Built-in Aspect Factories & `[CacheKey]` / `[NotCacheKey]` Projection**:
   - Canonical static DI tokens `READ_CACHE_STORE`, `RATE_LIMIT_STORE`, `METRICS_COLLECTOR` and `optionsStrategy: "merge"` factories `injectableReadCacheAspect`, `injectableCacheInvalidationAspect`, `injectableRateLimitAspect`, `injectableMetricsAspect`, plus `DeterministicCacheKeyOptions` (`includeFields`, `excludeFields`, `ignoreUndefined`).
3. **Schema-Grounded Compile-Time Contracts (`SC6014` / `SC6015`) & Per-Constraint `SC4230` Ratchet**:
   - `ContractValidatorSpec.target` (`{ module?, route?, job? }`) statically verifies field paths (`SC6014`) and primitive/cross-field rule type compatibility (`SC6015`) against extracted TypeBox route/job schemas during compilation, `checkProject`, and live LSP analysis, while `checkGovernanceRatchet` enforces per-constraint monotonicity (`SC4230`).

## Hard Architectural Ceiling (Why Further Metalama Features Are Intentionally Excluded)

SupaCloud has reached the **theoretical and architectural ceiling** of compile-time Metalama alignment under its frozen AOT / zero-reflection execution contract. The remaining Metalama capabilities are **structurally incompatible** with SupaCloud invariants and must not be introduced:

1. **Arbitrary Intra-Method / Sub-Boundary AST Weaving (`OverrideMethod` on private helpers, `OverrideFieldOrProperty`, `OverrideEvent`)**:
   - Violates SupaCloud explicit boundary-only AOP (`Module` / `Route` / `Command` / `Job`) and zero business method-body AST rewriting; sub-boundary interception hides side effects inside opaque helper calls and breaks `inspect` / `executionPlan` determinism.
2. **Class Member / Interface Introduction & Mixins (`[Introduce]`, `Adviser.ImplementInterface`, `INotifyPropertyChanged` / `[Observable]`)**:
   - Violates standard `tsc` / IDE type-checking without custom TypeScript language-service plugins or synthetic class mutation; SupaCloud achieves cross-cutting capability composition via explicit static DI (`defineInjectableAspect`) and ZModel/AOT codegen artifacts (`generated/*.ts`).
3. **Arbitrary Imperative T# Compile-Time Template Execution & Runtime `meta.Proceed()` Loops**:
   - Executing Turing-complete user metaprograms during compilation or allowing multi-call `next()` retries inside aspects violates deterministic hermetic builds, single-use continuation structured concurrency (`EXECUTION_CONTINUATION_REUSED`), and the single `@Command` transaction/receipt/audit ledger.
4. **Return-Value Replacement or Short-Circuiting on `@Command` Boundaries**:
   - Violates frozen `Object.is(result, value)` command data integrity (`ASPECT_RESULT_REPLACED` / `ASPECT_CONTINUATION_REQUIRED`), ensuring durable idempotency receipts and audit trails always record the exact committed domain payload.
5. **Dynamic Runtime Pointcuts, `Proxy`, `reflect-metadata`, or `eval` / `new Function`**:
   - Violates the frozen zero-eval Edge/Bun-native AOT bundle gate (`verifySelfContainedZeroEvalBundle`) and monomorphic direct call dispatch.
