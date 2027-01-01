# Metalama Alignment Under SupaCloud's Static Architecture

[English](metalama-alignment.md) | [简体中文](metalama-alignment.zh-CN.md)

Status: **Metalama-first, implemented production compile-time layer** on top of the frozen static
AOP and Angular-style DI contracts described in [static-aop.md](static-aop.md).

Metalama is the primary design reference for compile-time policy weaving,
architecture governance, and materialization. Micronaut, NestJS, and Angular
remain auxiliary references for direct code generation, module organization,
and constructor-DI semantics. SupaCloud aligns with **Metalama** at **compile time** (AST analysis, static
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
| Aspect Eligibility (`BuildEligibility`) | `eligibility: { allowedTargets, httpMethods, readOnlyOnly, forbidInsideTransaction, requireIdempotency, requireAuth, forbidStreaming, allowedAuth, requireModuleTags, forbidModuleTags }` (read-cache aspects intrinsically enforce `forbidStreaming: true`) | **`SC4035`** (`aspect-ineligible-target`) with `remove_explicit_aspect` quickfix for explicit bindings; `ifEligible: true` skips `@Sse` / `@Ndjson` streaming routes |
| Aspect Mutual Exclusion (`conflictsWith`) | `conflictsWith?: readonly string[]` (exact aspect names or `"role:<role>"`) on `StaticAspectMeta`, `aspectRules`, `aspectPolicies`, `fabrics.weave`, `ModuleFabric`, and `ControllerFabric` | **`SC4053`** (`aspect-mutual-exclusion-violation`, non-suppressible blocking error) with `remove_explicit_aspect` / `remove_fabric_weave_rule` / `remove_aspect_policy` QuickFix |
| Unused Local Static Aspect Hygiene | `scanUnusedProjectStaticAspects` scanning exported `defineStaticAspect` / `defineBoundaryAdvice` / `defineInjectableAspect` / `*Factory` declarations in `src/` | **`SC4054`** (`unused-static-aspect`, `warn` by default, `error` under `governance: "enterprise"`, suppressible via `suppressDiagnostics`) |
| Target Structural Contracts (`meta.ReportDiagnostic`) | `requireTargetContract: { requireErrorMappings, requireInputSchema, requireResponseSchema, requireAudit, requireIdempotency, requireTransaction, requireModuleTags, forbidPublicAuth, requireCacheTags }` | **`SC4036`** (`aspect-target-contract-violation`) |
| Layered Architecture Matrix (`Architecture` N-Tier DAG) | `ArchitectureRule` (`kind: "layer-architecture"`, `layers: [{ name, modules?, matchTags?, mayDependOnLayers? }]`, `allowSameLayer?`) | **`SC4250`** (`arch-layer-violation`) across direct imports, re-exports, and `providedIn: "root"` tokens with `remove_module_import` QuickFix + **`SC4230`** ratchet |
| Project / Module Fabrics & Structural Selectors | `defineModuleFabric` (`importers`, `verify`, `weave`) and `supacloud.config.ts` `fabrics` with `match` (`modules`, `excludeModules`, `tags`, `excludeTags`, `operations`, `excludeOperations`, `httpMethods`, `pathPrefixes`, `operationPrefixes`, `auth`, `transactional`, `streaming`), opt-in `matchMode: "glob"` (default `"exact"`), and `ifEligible: true` (`AddAspectIfEligible`) | **`SC4037`** (`fabric-importer-violation`), **`SC4033`** (`aspect-policy-conflict`), **`SC4216`** (`arch-require-naming-convention`), **`SC4217`** (`arch-module-dependency`) |
| `[ImmutableType]` / Stateless Aspect Verification (`LAMA0870`–`LAMA0888`) | `scanAspectImmutability` + `StaticAspectMeta.stateful?: { readonly reason: string }` | **`SC4051`** (`aspect-mutable-closure-state`) flags mutations of outer closures, module singletons, or captured collections inside per-invocation handlers unless delegated to a DI port (`defineInjectableAspect`) or audited via non-empty `stateful.reason` |
| `Metalama.Extensions.Metrics` (Compile-Time AST Code Metrics) | `computeApplicationCodeMetrics`, `lintCodeMetricsThresholds`, `ArchitectureRule` (`kind: "code-metrics"`), `fabric.verify.codeMetrics` (`maxModuleLinesOfCode`, `maxControllerLinesOfCode`, `maxHandlerLinesOfCode`, `maxCommandLinesOfCode`, `maxJobLinesOfCode`, `maxHandlerStatements`, `maxCommandStatements`, `maxJobStatements`, `maxCyclomaticComplexity`, `maxHandlerParameters`, `maxConstructorDeps`) | **`SC4249`** (`arch-code-metrics-threshold`) + **`SC4230`** ratchet protection against removing or relaxing thresholds |
| `TypeFabric` (Class-Scoped Colocated Fabric) | `@Controller({ fabric: defineControllerFabric({ verify, weave }) })` + `lowerControllerFabricsFromGraph` | Lowers class-scoped `verify` rules (incl. `codeMetrics`) and Tier-5 `controllerFabric` weave policies (`SC4033` same-tier conflict + `remove_fabric_weave_rule` QuickFix, `SC4230` ratchet, `divorce` materialization) |
| `IHierarchicalOptions<T>` 8-Tier Cascade & Option Merging | 8-tier specificity (`defaultAspects < project fabric/policy < transitiveModuleFabric < moduleFabric < inherited < controllerFabric < @Controller({ aspects }) < operation`) + `optionsStrategy: "replace" \| "merge"` | Recursively merges plain-object `factoryArgs[0]` across all 8 tiers into one hoisted `__configuredAspect_<Module>_<name>_<hash8>` constant |
| `SuppressionDefinition.WithFilter` (`Metalama 2024.2`) | Argument-filtered scoped `suppressDiagnostics?: readonly [{ code, target?, reason }]` on `@Module`, `@Controller`, route decorators, `@Command`, and `@Job` | **`SC4052`** (`invalid-or-stale-diagnostic-suppression`): strict allowlist fails closed on safety/ledger/ratchet codes, requires non-empty `reason` & `target`, flags stale suppressions with target-aware `remove_diagnostic_suppression` QuickFix, and **`SC4233`** blocks removing `target` to widen baseline scope |
| `[Controller]` Cascade & `[Inherited]` Propagation | `@Controller({ aspects, skipAspects })` & `StaticAspectMeta.inheritable: true` | Cascades controller aspects onto routes (`declaredBy: "controller"`) and walks `extends` chains across `@Controller`/`@Command`/`@Job` (`declaredBy: "inherited"`); reflected in diff preview & `divorce` materialization |
| `[Experimental]` Opt-In Gate | `experimental?: string` on `@Module`, `@Injectable`, `@Command`, `@Job`, `StaticAspectMeta` + `allowExperimental?: readonly string[]` on `@Module` | **`SC4039`** (`experimental-dependency-usage`) with `allow_experimental_dependency` QuickFix |
| `Metalama.Patterns.Caching 2026.1` (`[Cache]`, `[InvalidateCache]`) | `createDeterministicCacheKey`, `compressLongCacheKey` (128-char SHA-like hash preserving `{slot}`/`tenant:` prefixes), `applyCacheSchemaVersion` (`schemaVersion`), `deepFreezeCacheSnapshot` (`freezeSnapshots`), `onStoreError: "bypass" \| "throw"`, `createCacheInvalidationAspect` | `SC4105` / `SC4035` rejects read caching on writes/Commands; fail-open store degradation never bypasses `ASPECT_CACHE_IDENTITY_REQUIRED`; invalidation preserves `Object.is` identity |
| `Metalama.Patterns.Contracts` (Preconditions / Postconditions) | Runtime `createContractAspect` + compile-time zero-reflection `compileContractValidator` / `renderContractsModule` emitting `generated/contracts.ts` (bounds, `integer`, `email`, `uuid`, `url`, `phone`, `uniqueItems`, hoisted `pattern`, cross-field comparisons, `STATIC_ASPECT_META`) | **`SC6014`** (`contract-unknown-field`), **`SC6015`** (`contract-invalid-rule`), per-validator/per-field **`SC4230`** ratchet protection; generated contract aspects unroll monomorphically on routes/jobs |
| `Metalama.Extensions.Metrics` | `createMetricsAspect` + `createInMemoryMetricsCollector` (counts, ok/error, in-flight gauge, min/max/total duration) | Recognized with intrinsic `{ effectKind: "observer", role: "telemetry" }` |
| Architecture `ReferencePredicate` (`2024.2`), `ReferenceKinds` (`2025.1`) & `@Internal` Visibility | `archPredicates` (`and` / `or` / `not`), `allowedBoundaries` / `allowedReferenceKinds`, and `@Internal({ reason?, allowModules?, allowTags?, allowBoundaries?, allowReferenceKinds? })` | **`SC4240`**, **`SC4251`**, and **`SC4257`** (distinguishes `type-import` vs. `value-import`, enforces intra-module boundary-role isolation, and blocks direct `new` bypassing DI) |
| Quickfixes | Semantic AST repairs (`remove_aspect_policy`, `remove_fabric_weave_rule`, `remove_module_import`, `reorder_explicit_aspects`, `remove_explicit_aspect`, `allow_experimental_dependency`, `replace_sync_io_call`, `add_abort_signal_parameter`, `redact_log_pii_field`, `preserve_error_cause`, `replace_insecure_random`) | Preview-first via `applyDiagnosticFix`, delivery wire projection, and LSP code actions |
| IDE `Aspect Explorer`, `.mlsym` Persistent Introspection & Declarative `.aspect-test.ts` Harness | `SupaCloudLanguageServer` (`supacloud.aspectExplorer`, inbound CodeLens & woven `textDocument/references`), `.supacloud/aspects.introspection.json` (`O(1)` `aspectUsageIndex`), `runDeclarativeAspectTest` / `runAspectTestDirectory` | Inbound aspect target tree (`supacloud.lsp.aspect-explorer.v1`), inline `// @expect-diagnostic` verification, and `.aspect-test.snap` + `.aspect-test.fixed.ts` golden testing |
| `metalama divorce` (Code Materialization) | `materializeProjectAspects` (supports 0/1/2-arg routes, separate `*.job.ts` via `JobNode.file`, `@Controller({ aspects, skipAspects })` cascade stripping, `inheritable` + merged `factoryArgs` materialization, config + colocated `defineModuleFabric({ weave })` stripping) + `verifyAspectDivorceEquivalence` (stages + `factoryArgs` parity) | Deterministic AST rewrite emitting explicit `aspects: [...]` arrays and imports (dry-run by default) |
| Anti-Regression Ratchet | Synchronous AST `checkGovernanceRatchet` (`SC4230`, `SC4233`) | Per-ID/per-constraint diffing across `architectureRules`, `defaultAspects`, `fabrics`, `aspectPolicies`, `aspectRules`, colocated `@Module({ fabric })`, `contracts`, and `suppressDiagnostics` target widening |
| Compile-Time ReBAC v1.2 Static Governance | `rebacGuardAspect`, `createRebacGuardAspect` (root `@supacloud/app`, `optionsStrategy: "merge"`, `role: "authz"`, `inheritable: true`, `deps: [RESOURCE_AUTHZ_EXPLAIN_PORT]`), `@RequirePermission`, `fabric.verify.requireRebacGovernance` | `SC4035` blocks weaving on `transaction: "required"` Commands / `auth: "public"` routes; **`SC4040`** (`rebac-missing-contract`), **`SC4041`** (`rebac-unknown-resource-param`), **`SC4042`** (`rebac-catalog-mismatch`), **`SC4043`** (`rebac-spec-invariant`) cross-check ZModel `supacloud:rebac*` metadata; `SC4202`/`SC4241`/`SC4230` enforce and ratchet `requireRebacGovernance`; surfaced in `inspectApplicationAspects`, `renderAspectDiffPreview`, and LSP hover/diagnostics |
| Cache & RateLimit (`data-gateway::pgredis`) | `READ_CACHE_STORE_PORT`, `RATE_LIMIT_STORE_PORT`, `extractCacheScopeIdentity`, `readCacheAspect`, `cacheInvalidationAspect`, `rateLimitAspect` (`optionsStrategy: "merge"`, `inheritable: true`), `cacheGovernance`, `fabric.verify.requireCacheGovernance` | **`SC4044`** (`cache-missing-tenant-vary`), **`SC4045`** (`cache-tag-mismatch` syntax & tag-closure cross-check), fail-closed `ASPECT_CACHE_IDENTITY_REQUIRED`, `SC4230` ratchet |
| Object Storage (`storage_plane` + `cap-std`) | `storageBuckets` config contracts, `renderStorageBucketsModule` (`generated/storage-buckets.ts` with `buildBucketObjectPath`, `assertBucketUploadAllowed`, `STORAGE_BUCKET_RLS_SQL`) | **`SC4046`** (`transactional-command-external-storage-write`), **`SC4047`** (`unprotected-storage-bucket` RLS & `@InfraResource(kind: "bucket")` closure), `SC4230` ratchet on `public`, `fileSizeLimit`, `allowedMimeTypes`, `rls` |
| Outbox / PGMQ Queues (`worker-supervisor`) | `@Job({ queue })`, `queueGovernance`, `fabric.verify.requireQueueGovernance`, LSP `@Job` hover queue metadata | **`SC4048`** (`queue-topology-mismatch`), **`SC4049`** (`outbox-job-schema-mismatch` incl. `@pii` `"[REDACTED]"` checks), **`SC4245`** (`arch-require-queue-governance`), `SC4230` ratchet |
| Image & Media (`image-gateway` + `media-pipeline`) | `imagePresets` config contracts, `renderImagePresetsModule` (`generated/image-presets.ts` with `buildPresetImageQuery`, `buildPresetImageRenderUrl`), `fabric.verify.forbidSyncHeavyMedia` | **`SC4050`** (`invalid-image-preset`), **`SC4244`** (`arch-forbid-sync-heavy-media` blocking `sharp`/`ffmpeg`/unbounded base64 JSON), `SC4230` ratchet on preset removal, `access`, `maxWidth`/`maxHeight`, and `watermark.required` |
| Custom AST Syntax Patterns & CodeFixes (`Metalama.Extensions.Validation`) | `ArchitectureRule` (`kind: "syntax-pattern"`) & `fabric.verify.syntaxPatterns` (`$(var)` metavariables, `where` regex guards, `replaceWith` template) | **`SC4256`** (Rust Oxc AST matcher + `replace_syntax_pattern` QuickFix, ratcheted by `SC4230`) |
| Deep Immutability & Boundary Input Freeze (`Metalama.Patterns.Immutability`) | `@Immutable()` decorator, `ImmutableValue` brand interface, and deep mutation blocking on Route / `@Command` / `@Job` inputs | **`SC6016`** (blocks in-place property writes, `delete`, `Object.assign`, and mutating collection calls) |
| Monomorphic CacheKey Projection (`Metalama.Patterns.Caching.Formatters`) | `compileRouteMonomorphicCacheKeyExtractor` hoisted onto `CompiledAspectTargetMeta.compiledCacheKey` honoring `{ "x-cache-key": false }` (`[NotCacheKey]`) | **`SC4055`** (verifies cache key schema paths and blocks credential tokens & public `@pii` cache keys) |
| Schema-Bound `[Invariant]` & Conditional Contracts (`Metalama.Patterns.Contracts 2026.1`) | `contracts[].target.schema` auto-expanding across matching Routes, `@Command`s & `@Job`s; `when`, `luhn` (`[CreditCard]`), and `isoDateTime` rules | **`SC6014` / `SC6015`** (unconditional preconditions projected onto OpenAPI 3.1 & W3C WebMCP) |
| Request-Scoped Read Memoization (`Metalama.Patterns.Memoization` Boundary Reduction) | `requestMemoizeAspect` (`scope: "request"`, `GET`/`HEAD` routes) & `createRequestScopedMemoizer` (`WeakMap`-backed per-request singleflight) | **`SC4035`** (compile-time rejection on mutating HTTP verbs, transactional commands, and streams) |
| ZModel Data-Classification Log Redaction & `[LogProperties]` (`Flashtrace` + `.NET Compliance.Redaction`) | ZModel `@pii` / `@password` / `@deny` cross-checked against structured logger payloads; `.logdef` `logProperties` compile-time nested DTO flattening & `@deny` field omission | **`SC6022`** (`redact_log_pii_field` QuickFix) and `.logdef` **`4263`** (`LOGGEN035` rejecting direct complex-object template interpolation) |
| Roslyn `IOperation` & `NetAnalyzers` (`CA2016`, `CA2000`, `CA1849`, `CA1068`, `CA2254`, `CA2200`, `CA5394`) | Flow-sensitive checks for `AbortSignal`, `Disposable`, blocking `*Sync` I/O, dynamic log templates, swallowed/causeless `catch` blocks, and `Math.random()` in governed scopes | **`SC6017`–`SC6021`**, **`SC6023`** (`preserve_error_cause`), and **`SC6024`** (`replace_insecure_random` WebCrypto CSPRNG QuickFix) |

## CLI & MCP Workflows (`Metalama.Mcp` 2027.0 Parity)

For a side-by-side 16-dimension AOP matrix and concrete syntax comparison against `.NET Metalama`, `NestJS 12`, `AdonisJS v6`, and `Elysia 2 + IoC`, see [Framework Comparison Section 5](../framework-comparison.md#5-deep-dive-aop-capability-matrix--five-framework-side-by-side-syntax-comparison).

```sh
# Unified CLI / MCP verb (`supacloud app aspects` or top-level `supacloud aspects`)
supacloud app aspects [--target <module-or-op>] [--format json]
supacloud app aspects --diff [--target <name>] [--format json]
supacloud app aspects --metrics [--target <name>] [--format json]
supacloud app aspects --materialize [--strip-config] [--write] [--format json]

# Low-level compiler CLI (.mlsym persistent index, multi-app workspace, static HTML diff, SARIF 2.1.0 & VCS gate)
supacloud-compiler aspects [rootDir] [--target <module-or-op>] [--introspect] [--workspace] [--diff] [--ade] [--html <report.html>] [--materialize] [--strip-config] [--write] [--json]
supacloud-compiler check [rootDir] [--strict] [--vcs-clean] [--sarif <report.sarif.json>] [--json]

# Read-only Metalama.Mcp-aligned compiler MCP tools (also served over stdio via `supacloud mcp serve`)
supacloud-compiler mcp-tool app_aspect_introspect --args '{"workspace":true}'
supacloud-compiler mcp-tool app_aspect_preview_diff --args '{"target":"OrdersController.list","adeMarkdown":true}'
supacloud-compiler mcp-tool app_syntax_pattern_search --args '{"pattern":"auditTrace($(evt), $(status))"}'
supacloud-compiler mcp-tool app_compiler_diagnostics_sarif --args '{}'
supacloud-compiler mcp-tool app_diagnostic_explain --args '{"code":"SC4258"}'
supacloud-compiler mcp-tool app_code_metrics --args '{"module":"orders","minCyclomaticComplexity":5}'

# Generate zero-any, SC4051-immutable static aspect scaffold
supacloud app generate --kind aspect --module <module> --name <aspect-name>
```

## Architectural Capabilities & Compile-Time Closure

### 1. 8-Tier Fabric Specificity Cascade, Colocated TypeFabrics & Architecture-as-Code

1. **Transitive Module Fabrics (`defineTransitiveModuleFabric`) & Colocated `TypeFabric` (`defineControllerFabric`)**:
   - `ModuleFabricScope = "module" | "importers" | "module-and-importers"` and `includeTransitive?: boolean` propagate both `verify` rules and `weave` aspect policies across direct and multi-hop `@Module({ imports })` graphs (skipping empty consumer sets so zero-importer SDK modules never leak rules globally).
   - Class-scoped `verify` + `weave` on `@Controller({ fabric })` lower into Tier 5 alongside project, module, inherited, controller, and operation layers.
   - Deterministic **8-Tier Specificity Cascade**: Tier 0 (`defaultAspects`) -> Tier 1 (project `fabrics` / `aspectPolicies`) -> Tier 2 (`transitiveModuleFabric`, `SC4033` across competing SDK fabrics) -> Tier 3 (own colocated `moduleFabric`) -> Tier 4 (`inherited`) -> Tier 5 (`controllerFabric`) -> Tier 6 (`@Controller({ aspects })`) -> Tier 7 (operation-direct), with `optionsStrategy: "merge"`, `SC4038` (`explicit-aspect-order-violation`) + `reorder_explicit_aspects` QuickFix, `SC4033` QuickFix, `SC4230` ratchet, and `divorce` materialization support.
2. **`Metalama.Extensions.Architecture` Symmetry (`SC4250`, `SC4251`, `SC4252`) & Role/Wildcard `skipAspects`**:
   - `ArchitectureRule` `kind: "layer-architecture"` enforces N-tier architectural dependency DAGs across direct `@Module` imports, re-exported modules/providers, and `providedIn: "root"` tokens (`SC4250`, `requireAllModulesLayered` & `excludeModules`, `remove_module_import` QuickFix).
   - `ArchitectureRule` `kind: "cannot-be-used-from"` (`targetModules`, `targetTokens`, `targetImportPattern` vs. `forbiddenModules`, `forbiddenTags` -> `SC4251` + `remove_module_import` QuickFix) serves as the negative dual of `can-only-be-used-from` (`SC4240`).
   - `extractClassHeritageContract` statically extracts transitive `extends` base classes (`extendsClass`, `extendsClasses`) and `implements` TypeScript interfaces (including super-interfaces via `interface A extends B`) onto `ControllerNode`, `CommandNode`, `JobNode`, and `ProviderNode` with zero runtime reflection.
   - `AspectPolicyConfig.match`, `FabricConfig.match`, `FabricWeaveConfig`, and `ModuleFabricWeaveRule` support `implements` and `extendsClasses` selectors (`IAspect<INamedType>` interface-targeted weaving).
   - `ArchitectureRule` `kind: "implement-contract"` (plus `fabrics[].verify.requireImplementContracts`, `moduleFabric.verify.requireImplementContracts`, and `controllerFabric.verify.requireImplements` / `requireExtends`) enforces `SC4252` (`arch-implement-contract`, suppressible via `SC4052`, ratcheted via `SC4230`).
   - `skipAspects` accepts `"role:<role>"` and `"*"` (`SC4032` validated), distinguishing controller-originated skips (Tier 0–5) from operation-originated skips (Tier 0–6) while preserving explicit operation-level replacement aspects.

### 2. Schema-Grounded Compile-Time Contracts, Mechanized Falsification & Lossless Materialization

1. **Zero-Boilerplate Compile-Time Contract Auto-Weaving & Colocated `contracts`**:
   - `StaticAspectSemanticRole` / `AspectSemanticRole` includes `"contract"`; `createContractAspect` and generated `create<Pascal>ContractAspect()` carry `{ effectKind: "guard", role: "contract" }`.
   - `ContractValidatorSpec.target` (`{ module?, route?, command?, job? }`) statically verifies field paths (`SC6014`) and primitive/cross-field rule type compatibility (`SC6015`) against extracted TypeBox route/command/job schemas during compilation, `checkProject`, and live LSP analysis.
   - `autoWeave?: boolean` (default `true` whenever `target` is bound) and colocated `contracts?: readonly InlineContractFieldRule[]` directly on `@Get`/`@Post`/... routes, `@Command`, and `@Job` lower via `collectEffectiveContractSpecs` + `resolveAutoWovenContractRefsForGraph` into `generated/contracts.ts` and auto-weave `create<Pascal>ContractAspect()` directly inside `generated/application.ts` (`importModule: "./contracts"`, `declaredBy: "contracts"`), eliminating `src -> generated` circular imports while preserving route/job monomorphic unrolling and `@Command` `Object.is` result identity.
2. **Anti-Regression `SemanticSnapshot` & `GovernanceRatchet` (`SC4230` / `SC4234`)**:
   - Projects `@Command({ input, output })` schema digests, `controller.fabric`, `suppressDiagnostics`, and colocated `contracts` into `SemanticSnapshot` & `computeContractStageSignature`, enforcing `SC4234` on `@Command` boundary schemas and per-constraint `SC4230` monotonicity across colocated `contracts`, per-rule `@Controller({ fabric })` weave/verify rules, `conflictsWith`, and `layer-architecture`.
3. **Lossless `metalama divorce` for Auto-Woven & Colocated `contracts`**:
   - `materializeProjectAspects` emits `src/aspects/contracts.materialized.ts` (`role: "contract"`, `effectKind: "guard"`), rewrites contract imports without `src -> generated` coupling, strips colocated `contracts` and `supacloud.config.ts` auto-woven `contracts` when `--strip-config` is enabled, and passes `verifyAspectDivorceEquivalence` + fresh `compileProject` / `checkProject` cleanly.
4. **Mechanized Falsification, Counterexample Shrinking & CLI Cram Verification**:
   - Consumes existing TypeBox JSON Schemas and `ContractValidatorSpec` definitions (no secondary contract DSL) via deterministic seeded property generation (`conforming`, `adversarial`, `mixed`), structural counterexample shrinking (`runPropertyFalsification`), pure reference contract evaluation (`evaluateContractSpecReference`), governance permission matrix falsification (`falsifyGovernancePermissionMatrix`), and Cram CLI transcript verification (`verifyCramTranscript`, supporting `--update` regeneration).

### 3. Static Aspect Immutability, AST Code Metrics & Audited Suppressions

1. **Static Aspect Immutability & Statelessness (`SC4051`)**:
   - Statically scans `defineStaticAspect`, `defineStaticAspectFactory`, `defineBoundaryAdvice`, `defineInjectableAspect`, and `defineInjectableAspectFactory` invocation callbacks for unattributed mutations of outer lexical bindings, module singletons, or captured `Map`/`Set`/Array collections unless delegated to an injected DI port or explicitly justified via `stateful: { reason: "..." }`.
2. **Compile-Time Aspect Mutual Exclusion (`SC4053`), Unused Hygiene (`SC4054`) & Rich Eligibility (`SC4035` / `SC4036`)**:
   - `conflictsWith` enforces mutual exclusion across module and operation pipelines (`SC4053` blocking error + semantic QuickFix).
   - Built-in read-cache aspects intrinsically declare `forbidStreaming: true`, closing the `@Sse` / `@Ndjson` streaming `GET` route caching hole (`SC4035` on explicit weaving, automatic skip on `ifEligible: true`), alongside `allowedAuth`, `requireModuleTags`, `forbidModuleTags`, and `requireTargetContract` `requireInputSchema` / `requireIdempotency` / `requireTransaction`.
   - `scanUnusedProjectStaticAspects` detects dead exported local static aspects in `src/` never woven onto any boundary or referenced in policies/fabrics (`SC4054`).
3. **Compile-Time AST Code Metrics (`SC4249`) & Audited Suppressions (`SC4052` / `SC4233`)**:
   - Deterministic AST metrics (`linesOfCode`, `statements`, `cyclomaticComplexity`, `parameters`, `constructorDeps`) are enforceable via `ArchitectureRule` (`kind: "code-metrics"`), project `fabrics[].verify.codeMetrics`, `@Module({ fabric })`, and `@Controller({ fabric })`.
   - Allowlist-bounded, reason-mandatory `suppressDiagnostics: [{ code, reason }]` applies across `@Module`, `@Controller`, route decorators, `@Command`, and `@Job`; core safety invariants fail closed as errors, stale suppressions emit `SC4052` + `remove_diagnostic_suppression` QuickFix, and new suppressions against baseline trigger `SC4233`.
4. **DI-Backed Built-in Aspect Factories, Canonical Tokens & `[CacheKey]` / `[NotCacheKey]` Projection**:
   - Canonical static DI tokens `READ_CACHE_STORE === READ_CACHE_STORE_PORT`, `RATE_LIMIT_STORE === RATE_LIMIT_STORE_PORT`, and `METRICS_COLLECTOR === METRICS_COLLECTOR_PORT` unify runtime and compile-time DI resolution across `injectableReadCacheAspect`, `injectableCacheInvalidationAspect`, `injectableRateLimitAspect`, and `injectableMetricsAspect` (`optionsStrategy: "merge"`).
   - `readCacheAspect` supports `[CacheKey]` / `[NotCacheKey]` projection (`includeKeyFields`, `excludeKeyFields`, `ignoreUndefinedKeyFields`, `DeterministicCacheKeyOptions`) and defaults `varyBy` to `"tenant"`.

### 4. Native Host HTTP/SSE/Queue Protocol, Envelope Normalization & First-Class Cancellation

1. **HTTP / Command / Job Envelope Normalization & Deterministic Cache Keys**:
   - Compiled `validate<Pascal>Contract` (`generated/contracts.ts`) and runtime `createContractAspect` (`@supacloud/app/aspects`) automatically unwrap `{ body, params, query }` HTTP envelopes on route pipelines (zero allocation on flat `@Command`/`@Job` inputs) while supporting both unprefixed (`limit`, `amount`) and prefixed (`query.limit`, `params.id`, `body.amount`) contract field paths.
   - `createDeterministicCacheKey` strips volatile per-request transport metadata (`request`, `context`, `requestContext`, `scope`, `headers`, `cookie`) by default while projecting `[CacheKey]` / `[NotCacheKey]` across `params`, `query`, and `body`, guaranteeing deterministic read-cache hits across distinct live HTTP requests.
   - `createRoutePermissionAspect` carries intrinsic `{ effectKind: "guard", role: "authz" }` static metadata so it unrolls monomorphically on non-command route pipelines and satisfies `SC4241` `requireRoles: ["authz"]`.
2. **Native Host (`@supacloud/host`) HTTP/SSE Aspect Protocol & Queue Worker Dead-Letter Governance**:
   - Unified zero-`any`, zero-assertion `resolveAspectHttpError` (`defaultBunNativeErrorResponse`, `formatSanitizedSseErrorFrame`, `defaultErrorResponse`) maps `AspectExecutionError`, `ContractViolationError`, `CompiledContractError`, and `RoutePermissionDeniedError` to structured HTTP responses (`422` `ASPECT_PRECONDITION_FAILED` with violation `details`, `401` `ASPECT_CACHE_IDENTITY_REQUIRED`, `403` `ROUTE_PERMISSION_DENIED`, `429` `ASPECT_RATE_LIMITED`, `503` `ASPECT_BULKHEAD_REJECTED` / `ASPECT_CIRCUIT_OPEN`, `504` `ASPECT_TIMEOUT`, and sanitized `500` `ASPECT_POSTCONDITION_FAILED` / `ROUTE_PERMISSION_MISSING`).
   - Enforces `isNonRetryableAspectProtocolError` in `createQueueWorkerTransport.fail` (`@supacloud/host` / `@supacloud/worker`): deterministic contract/identity/permission rejections route immediately to `queue.deadLetter(...)` without burning `maxAttempts`, while transient resilience rejections remain retryable via `queue.release(...)`.
3. **First-Class Cancellation Semantics**:
   - `isCancellationError` recognizes `AbortError`, `InterruptedException`, `InterruptError`, and Effect interruption markers across `@supacloud/app` and `@supacloud/host`.
   - `createCircuitBreakerAspect` excludes cancellation from failure counting by default so caller aborts never trip circuit breakers open, `createOtelAspect` tags `supacloud.cancelled: true`, and `@supacloud/host`'s Effect interpreter never retries interruptions and maps pure fiber interruption / `AbortError` to `499 EFFECT_INTERRUPTED`.

### 5. OpenAPI 3.1, W3C WebMCP & Governed Agent-Surface Projection

1. **Contract & Aspect Projection onto OpenAPI 3.1, WebMCP & `/.well-known/model-context.json`**:
   - `resolveRouteContractProjection`, `applyContractRuleToJsonSchema`, `applyContractRuleAtRelativePath`, and `deepMergeJsonSchemaConstraints` project woven precondition contracts (`required`, `notEmpty`, `integer`, `min`/`max`, `exclusiveMin`/`exclusiveMax`, `multipleOf`, `positive`, `nonNegative`, `minLength`/`maxLength`, `pattern`, `email`/`uuid`/`url` -> `format`, `uniqueItems`, `oneOf` -> `enum`, `notOneOf` -> `not.enum`, nested dot/array paths) onto OpenAPI 3.1 `parameters` & `requestBody` (`allOf` overlay preserving `$ref`), `generated/webmcp.ts` (`WEBMCP_TOOL_CATALOG`), and `/.well-known/model-context.json`.
   - OpenAPI 3.1 & WebMCP automatically derive implied authentication (`bearerAuth` / `"authenticated"`) and error status responses (`401`, `403`, `429`, `503`, `504`) from woven `authz`, tenant `read-cache`, `backpressure`, and `timeout` aspects, and emit `x-supacloud.aspects` (`executionMode`, `chain`) and `x-supacloud.contracts` (`validators`, `preconditionCount`, `postconditionCount`, `preconditionPaths`).
2. **Permission-Scoped Agent Client Orchestration**:
   - `renderGovernedAgentOrchestratorModule` emits zero-eval client orchestration toolboxes strictly scoped to `ModelContextManifest` (`AGENT_ALLOWED_TOOLS`, `AGENT_CONFIRMATION_REQUIRED_TOOLS`, mandatory `idempotencyKey`, and `AbortSignal` propagation).
   - `validateAgentOrchestrationScript` statically rejects `eval`, `Function`, dynamic `import()`, `require()`, `process`, `Bun.spawn`/`Bun.file`/`Bun.write`, `node:*`, `@supacloud/db*`, and unpermitted tool invocations before sandbox execution.

### 6. Incremental Cache Soundness & ADE Semantic Review Tooling

1. **Incremental Compiler Cache Soundness & Loop Telemetry**:
   - `COMPILER_CODEGEN_TEMPLATE_EPOCH` (`supacloud-compiler-aot-v3-2026-12`), `optionsKeyOf`, and `ModuleDependencyGraph` (`cmd.schemaImports`, `job.file`) keep incremental invalidation sound, while `updateSnapshot` avoids full rescans when `options.graphql` is configured unless a GraphQL input path changed.
   - `CompileStats` exposes `timingsMs` (`snapshotMs`, `compileMs`, `totalMs`) and `moduleCacheHitRatio` so edit-check-fix latency stays observable for developers and agents.
2. **Declaration-First ADE Review, Token Diff, Inline Mermaid & AST Scoping**:
   - `renderAspectDiffPreview` computes lexical TypeScript `tokenDiff` (filtering formatting-only reflows), `structuralChanges` stage provenance classifications, and quoted `mermaidDiagram` (`flowchart LR`) views, formatted via `formatAspectAdeReviewMarkdown` (`supacloud-compiler aspects --diff --ade`).
   - `searchSyntaxPatternInSource` / `searchProjectSyntaxPattern` enable AST pattern search with `$(name)` metavariables for precise agent context scoping.
   - `supacloud app aspects --materialize` forwards `outDir`, `contracts`, and `strictExplicitAspectOrder` to `materializeProjectAspects`; `supacloud app explain` forwards `aspectPolicies` and surfaces `typeFabric` / `fabric`, woven `aspects`, and colocated `contracts`.
   - `packages/vscode-extension` registers `supacloud.previewAspectDiff` (diff tab with enriched `adeMarkdown`) and `supacloud.previewAspectAde` (declaration-first Markdown preview with inline Mermaid pipeline diagrams).
   - `runAspectTestScenario`, `SupaCloudLanguageServer`, and `formatGovernancePrSummaryMarkdown` remain synchronized with the full compile-time feature set.
   - `supacloud app aspects` (`--diff`, `--metrics`, `--materialize`, `--strip-config`, `--write`, `--format json`) and `supacloud app generate --kind aspect` emit zero-`any` `defineStaticAspect` scaffolds.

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

## Backend AOT Ecosystem & Monomorphic Fabric Extensions

- `fabric.verify.forbidLegacyAotPackages` / `ArchitectureRule` `kind: "forbid-legacy-aot-packages"` (**`SC4253`**, complementing `SC4108`, suppressible via `SC4052`, ratcheted via `SC4230`): blocks CommonJS syntax and legacy backend dependencies (`bcrypt`, `jsonwebtoken`, `uuid`, `node-fetch`, `dotenv`, `ajv`, `ioredis`, `depd`, etc.) with `allowModules` DI-Port isolation and `replace_legacy_aot_import` AST quickfixes.
- `fabric.verify.requireMonomorphicAotShapes` / `ArchitectureRule` `kind: "require-monomorphic-aot-shapes"` (**`SC4254`**, suppressible via `SC4052`, ratcheted via `SC4230`): guards JSC Hidden Class / Structure ID stability against `delete` mutations and divergent `return { ... }` key ordering with pure-value `canonicalize_object_shape` quickfixes and `compileCanonicalObjectMaterializer` at I/O boundaries (never silent method-body rewrites).
- Stage-1 and standalone bundling apply `AotCompatRegistry` (`packages/compiler/src/aot-compat-registry.ts`) for ESM-first conditions (`["aot", "bun", "import", "module"]`) and transitive ES3/ES5 polyfill virtual-module shims, while strictly delegating any file-level zero-eval source patching to the closed platform allowlist (`KNOWN_ZERO_EVAL_PACKAGE_SHIMS` in `packages/compiler/src/zero-eval-package-shims.ts`); see [tiered-aot-governance.md](tiered-aot-governance.md).

## Wave-5 Final Non-Invasive Ecosystem Closure (Metalama 2025.1–2027.0 / .NET 9–10.2 / Roslyn NetAnalyzers)

While keeping all five frozen architectural ceilings intact, Wave-5 completes the final five non-invasive compile-time and static-DI capabilities (bringing cataloged compiler diagnostics to **256**):

1. **`CachingProfile` Registry, Distributed Stampede Lock Timeout, `SlidingExpiration`, and Background Overload Backoff (`SC4056` + `SC4230`)**: `@supacloud/app` adds `createCachingProfileRegistry`, `createInMemoryCacheLockManager`, `CACHING_PROFILES`, `CACHE_LOCK_MANAGER`, and `profileReadCacheAspect` supporting `isEnabled` bypass, `slidingExpirationSeconds`, `isOverloaded` SWR backoff, and double-checked `acquireLockTimeoutMs` + `onLockTimeout: "throw" | "bypass" | "serve-stale"`. `@supacloud/compiler` folds `cacheGovernance.profiles` at compile time, enforces `SC4056` (`invalid-cache-profile`), and ratchets profiles via `SC4230`.
2. **`.logdef` Strongly-Typed Metrics Source Generator & High-Cardinality Tag Gates (`4264` + `SC6025`)**: Both Rust (`crates/app-compiler/src/telemetry_aot.rs`) and TypeScript (`packages/compiler/src/structured-metrics-aot.ts`) compile `.logdef` `metrics` (`counter`, `upDownCounter`, `histogram`, `gauge`) into monomorphic `add*` / `record*` emitters and reject unbounded ID or ZModel `@pii` metric dimensions via `.logdef` `4264` and TypeScript `SC6025` (`metrics-unbounded-cardinality-tag`).
3. **OASIS `SARIF 2.1.0` Static Analysis & Dry-Run Fix Export (`--sarif`)**: `createSarifReport`, `createSarifReportWithFixes`, and `supacloud-compiler check | compile | diagnostics --sarif <file>` export deterministic SARIF 2.1.0 logs with deduplicated rules and non-mutating QuickFix replacements.
4. **`Metalama.Extensions.HtmlWriter` Zero-JS Static HTML Weaving & Side-by-Side Diff Report (`aspects --html`)**: `renderAspectHtmlReport`, `supacloud-compiler aspects --html <file>`, and `runDeclarativeAspectTest({ htmlReportPath })` emit XSS-escaped, zero-script, zero-CDN HTML5 pipeline provenance and side-by-side Authored vs. Woven diff reports.
5. **Roslyn Correctness & Security Final Pair (`SC6026` + `SC6027`)**: `SC6026` (`source-suspicious-self-operation`, Roslyn `CA2245` / `CA1508`) flags pure self-assignments, self-comparisons, and duplicate `else if` conditions; `SC6027` (`source-dynamic-regex-redos`, Roslyn `CA3012`) blocks dynamic `new RegExp(runtimeInput)` inside governed boundaries while permitting static `const` patterns.

## Wave-6 Endgame Non-Invasive Ecosystem Closure (Metalama 2026.1 LTS–2027.0 / Roslyn NetAnalyzers)

Wave-6 closes the final five non-invasive capabilities across `Metalama 2026.1` LTS, `Metalama 2027.0`, and `Metalama.Framework.Workspaces` without touching any of the five frozen architectural ceilings (bringing cataloged compiler diagnostics to **260**):

1. **`Metalama.Mcp` (`2027.0`) Compiler, Aspect, Metrics, & Offline Diagnostic MCP Tool Suite**: Both `@supacloud/compiler` (`COMPILER_MCP_TOOL_DEFINITIONS`, `executeCompilerMcpTool`, `explainCompilerDiagnostic`, `supacloud-compiler mcp-tool <name> --args <json>`) and `crates/cli` (`supacloud mcp serve`) expose six read-only compiler/aspect MCP tools (`app_aspect_introspect`, `app_aspect_preview_diff`, `app_syntax_pattern_search`, `app_compiler_diagnostics_sarif`, `app_diagnostic_explain`, `app_code_metrics`) alongside the `aspects-introspection` `.mlsym` MCP resource, giving AI coding agents O(1) aspect provenance, single-target Authored vs. Woven diffs, `$(var)` AST syntax-pattern search, SARIF 2.1.0 + dry-run QuickFix diagnostics, air-gapped offline `docs/errors/<SCxxxx>.md` remediation lookups (`HelpLinkUri` `#2319` parity), and AST cyclomatic/fan-in metrics without running full builds.
2. **Two-Tier L1+L2 `LayeredReadCacheStore`, Sharded Cluster `{hashTag}` Co-location, & Cascading Tag Dependency DAG (`SC4057` + `SC4230`)**: `@supacloud/app` adds `createLayeredReadCacheStore` (`LayeredCachingBackendConfiguration` equivalent) fronting distributed L2 (`pgredis`) with bounded-TTL in-memory L1, defaulting to `readPreference: "prefer-primary"` (`Metalama 2027.0` `PreferMaster` `#2371` L1 front-cache consistency), L2-before-L1 eviction ordering, and bounded-concurrency `expandTransitiveCacheTags` cascading tag invalidation (`CacheItem.Dependencies` `#2070` / `#2368`), plus `createPgRedisCacheStore(client, { clusterHashTag, writeRetryAttempts, writeRetryDelayMs })` co-locating data keys and `tag:<tag>` sets into the same CRC16 slot (`CROSSSLOT`-free multi-key invalidation on sharded Redis Clusters). `@supacloud/compiler` validates `cacheGovernance.tagDependencies` for DAG acyclicity and `requireTagClosure` orphan tags via **`SC4057`** (`cache-tag-dependency-cycle`), expands transitive invalidation tags at compile time in `applyCompileTimeCacheProfiles`, and protects edges under `SC4230`.
3. **`InternalOnlyImplement` / `@Closed()`, `includeDerivedTypes` Transitive Reference Propagation, `derived-naming-convention`, & Viral `@Experimental` (`SC4258` + `SC4240`/`SC4251` + `SC4243` + `SC4039`)**: `@supacloud/app` adds `@Closed(options)` (`CLOSED_METADATA` / `getClosedMeta`), and `@supacloud/compiler` enforces **`SC4258`** (`internal-only-implement-violation`) across `@Closed()`, JSDoc `@internalImplement` / `@closed`, and `ArchitectureRule` `kind: "internal-only-implement"`, permitting cross-module imports and constructor DI while rejecting unauthorized cross-module `implements` / `extends`. `can-only-be-used-from` (`SC4240`) and `cannot-be-used-from` (`SC4251`) support `includeDerivedTypes: true` (`ReferenceValidator.IncludeDerivedTypes` parity, ratcheted via `SC4230`) to propagate `targetTokens` restrictions transitively across derived subclasses, sub-interfaces, and aliased DI tokens. `ArchitectureRule` `kind: "derived-naming-convention"` enforces `DerivedTypesMustRespectRegexNamingConvention` (`SC4243`), while `SC4039` implements viral `@Experimental` (including JSDoc `@experimental`) so experimental modules, providers, commands, jobs, and aspects can consume peer experimental symbols without redundant `allowExperimental` boilerplate.
4. **Fabric Author Immutability & `[Durable]` AST Handle Leak Gate (`SC4051`) + Static Regex Catastrophic-Backtracking ReDoS Gate (`SC6028`)**: `SC4051` (`scanAspectImmutability`) now audits `defineModuleFabric`, `defineControllerFabric`, and `defineTransitiveModuleFabric` against outer closure mutations (`LAMA0870`–`LAMA0879`) and rejects pinning live `ts.Program` / `ts.SourceFile` / `ts.TypeChecker` AST handles inside aspects or fabrics (`[Durable]` `#1829`). **`SC6028`** (`source-static-regex-redos`) complements `SC6027` by statically detecting star-height >= 2 nested quantifiers and overlapping alternations across `/.../` regex literals, static `new RegExp("...")`, and declarative `ContractFieldRule.pattern` rules.
5. **Multi-App Workspace Aspect Introspection (`aspects --workspace`), Platform Compatibility Matrix Gate (`SC4058`), & Hermetic VCS Clean-Source Gate (`--vcs-clean`)**: `aggregateWorkspaceAspectIntrospection` and `supacloud-compiler aspects --workspace` aggregate `.mlsym` aspect provenance and cross-app `aspectUsageIndex` across `supacloud.workspace.json` / `apps/*` (`Metalama.Framework.Workspaces`); `platformRequirements` (`minBunVersion`, `minCompilerVersion`, `minTypeScriptVersion`, `postgresMajor`) enforces **`SC4058`** (`unsupported-platform-matrix`, `LAMA0600` parity, ratcheted via `SC4230`); and `verifyVcsCleanSourceTree` / `supacloud-compiler check | compile --vcs-clean` enforces `MetalamaVcsCheck=FailOnChange` hermetic CI builds.

## Offline Dual-Pane HTML Weaving Workbench (`aspects --html`), OASIS SARIF 2.1.0 (`--sarif`) & CI Recipe

For local code reviews, air-gapped enterprise handoffs, and GitHub Actions CI, two side-effect-free commands emit both the human-auditable zero-JS dual-pane HTML weaving report and the machine-consumable OASIS SARIF 2.1.0 log enriched with precomputed dry-run QuickFix replacements (see [Section 4.1 of cli-guide.md](../cli-guide.md#41-offline-dual-pane-aspect-weaving-html-report-aspects---html-oasis-sarif-210---sarif--6-read-only-compiler-mcp-tools) for full flag and payload details):

```yaml
- name: Verify SupaCloud Governance & Emit Offline HTML + SARIF 2.1.0
  run: |
    bunx supacloud-compiler aspects --html ./reports/aspects-review.html
    bunx supacloud-compiler check --strict --vcs-clean --sarif ./reports/supacloud.sarif

- name: Upload SARIF 2.1.0 (with Precomputed Dry-Run QuickFixes) to GitHub Code Scanning
  if: always()
  uses: github/codeql-action/upload-sarif@v3
  with:
    sarif_file: ./reports/supacloud.sarif
    category: supacloud-compiler

- name: Archive Zero-JS Dual-Pane Aspect Weaving HTML Report
  if: always()
  uses: actions/upload-artifact@v4
  with:
    name: supacloud-aspects-html-report
    path: ./reports/aspects-review.html
```
