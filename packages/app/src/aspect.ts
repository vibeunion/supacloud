/**
 * Static application aspect contract.
 *
 * Aspects are explicit functions referenced by Module/Route/Command/Job metadata
 * or compile-time Fabrics. The compiler resolves those references, verifies static
 * eligibility, DI dependencies, target contracts, and topological order, and emits
 * a monomorphic direct invocation chain without runtime proxies or reflection.
 */
import type { ForwardRefFn } from "./forward_ref";
import type { ProviderDep, Type } from "./provider";
import type { Scope } from "./scope";
import type { InjectionToken } from "./token";

export type AspectKind = "route" | "command" | "job";

export type StaticAspectHttpMethod =
  | "GET"
  | "POST"
  | "PUT"
  | "PATCH"
  | "DELETE"
  | "HEAD"
  | "OPTIONS";

export type StaticAspectEffectKind = "observer" | "guard" | "interceptor";

export type StaticAspectSemanticRole =
  | "telemetry"
  | "backpressure"
  | "read-cache"
  | "redaction"
  | "timeout"
  | "authz"
  | "contract"
  | "custom";

/**
 * Zero-reflection compile-time field contract rule colocated on `@Get`/`@Post`/... routes,
 * `@Command({ contracts })`, or `@Job({ contracts })` (`Metalama.Patterns.Contracts` equivalent).
 *
 * Lowered by `@supacloud/compiler` into `generated/contracts.ts` (`SC6014`/`SC6015` schema-checked,
 * `SC4230` ratcheted) and auto-woven around the operation boundary with zero `src -> generated` imports.
 */
export interface ContractWhenConditionSpec {
  readonly field: string;
  readonly equals?: string | number | boolean | null;
  readonly notEquals?: string | number | boolean | null;
  readonly in?: readonly (string | number | boolean | null)[];
}

export interface ModuleFabricSyntaxPatternRule {
  readonly id?: string;
  readonly pattern: string;
  readonly where?: Readonly<Record<string, string>>;
  readonly replaceWith?: string;
  readonly allowFiles?: readonly string[];
  readonly severity?: "error" | "warn";
  readonly message?: string;
  readonly suggestion?: string;
}

export interface InlineContractFieldRule {
  readonly path: string;
  /** Contract phase: `"precondition"` checks `context.input` before `next()` (default); `"postcondition"` checks `result` after `next()` while preserving `Object.is` identity. */
  readonly phase?: "precondition" | "postcondition";
  readonly required?: boolean;
  readonly notEmpty?: boolean;
  readonly trimmed?: boolean;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly min?: number;
  readonly max?: number;
  readonly exclusiveMin?: number;
  readonly exclusiveMax?: number;
  readonly multipleOf?: number;
  readonly integer?: boolean;
  readonly positive?: boolean;
  readonly nonNegative?: boolean;
  readonly email?: boolean;
  readonly uuid?: boolean;
  readonly url?: boolean;
  readonly phone?: boolean;
  readonly luhn?: boolean;
  readonly isoDateTime?: boolean;
  readonly uniqueItems?: boolean;
  readonly pattern?: string;
  readonly oneOf?: readonly (string | number | boolean)[];
  readonly notOneOf?: readonly (string | number | boolean)[];
  readonly lessThanField?: string;
  readonly lessThanOrEqualField?: string;
  readonly greaterThanField?: string;
  readonly greaterThanOrEqualField?: string;
  readonly equalsField?: string;
  readonly notEqualsField?: string;
  readonly when?: ContractWhenConditionSpec;
  readonly message?: string;
}

/**
 * Pre-frozen compile-time reflection constant emitted at module top-level in
 * `generated/application.ts` (Metalama `meta.Target` equivalent). Zero per-request
 * metadata object allocation and zero runtime decorator reflection.
 */
export interface StaticAspectTargetMeta {
  readonly kind: AspectKind;
  readonly name: string;
  readonly module: string;
  readonly moduleTags: readonly string[];
  readonly controller?: string;
  readonly handler?: string;
  readonly httpMethod?: StaticAspectHttpMethod;
  readonly routePath?: string;
  readonly auth?: "public" | "authenticated" | "permission";
  readonly permission?: string;
  readonly idempotency?: "required" | "none";
  readonly transaction?: "required" | "none";
  readonly audit?: string;
  readonly cacheTags?: readonly string[];
  readonly invalidateTags?: readonly string[];
  /** Zero-reflection monomorphic route cache-key projector emitted at compile time (`Metalama.Patterns.Caching.Formatters` equivalent). */
  readonly compiledCacheKey?: (input: unknown) => string;
}

export interface StaticAspectEligibilityMeta {
  readonly allowedTargets?: readonly AspectKind[];
  readonly httpMethods?: readonly StaticAspectHttpMethod[];
  readonly readOnlyOnly?: boolean;
  readonly forbidInsideTransaction?: boolean;
  readonly requireIdempotency?: boolean;
  readonly requireAuth?: boolean;
  /** Forbid weaving onto `@Sse` / `@Ndjson` / `contract.response: "stream"` streaming routes (`SC4035`). */
  readonly forbidStreaming?: boolean;
  /** Restrict route weaving to specific effective auth tiers (`SC4035`). */
  readonly allowedAuth?: readonly ("public" | "authenticated" | "permission")[];
  /** Require enclosing `@Module` to carry all listed module tags (`SC4035`). */
  readonly requireModuleTags?: readonly string[];
  /** Forbid weaving into `@Module`s carrying any of the listed module tags (`SC4035`). */
  readonly forbidModuleTags?: readonly string[];
}

export interface StaticAspectOrderMeta {
  readonly before?: readonly string[];
  readonly after?: readonly string[];
}

/**
 * Compile-time structural contract assertions enforced on any target boundary
 * that weaves this aspect (Metalama `meta.ReportDiagnostic` equivalent -> `SC4036`).
 */
export interface StaticAspectTargetContractMeta {
  /** Require target route to declare non-empty Effect error mappings (`effect.errors`). */
  readonly requireErrorMappings?: boolean;
  /** Require target route (`body`/`params`/`query`) or command/job (`input`) to declare a concrete input schema. */
  readonly requireInputSchema?: boolean;
  /** Require target route or job to declare a concrete output/response schema. */
  readonly requireResponseSchema?: boolean;
  /** Require target command (or route's bound command) to declare a non-empty `audit` action. */
  readonly requireAudit?: boolean;
  /** Require target route, command (or route's bound command), or job to declare `idempotency: "required"`. */
  readonly requireIdempotency?: boolean;
  /** Require target command (or route's bound command) to declare `transaction: "required"`. */
  readonly requireTransaction?: boolean;
  /** Require enclosing `@Module` to declare all listed module tags. */
  readonly requireModuleTags?: readonly string[];
  /** Forbid weaving onto unauthenticated `auth: "public"` routes. */
  readonly forbidPublicAuth?: boolean;
  /** Require route to declare `tags` (on GET/HEAD) or `invalidateTags` (on mutations). */
  readonly requireCacheTags?: boolean;
  /** Optional custom diagnostic message emitted when the target contract is violated. */
  readonly message?: string;
}

export type StaticAspectPrerequisiteSpec =
  | Aspect
  | AnyAspect
  | {
      readonly name: string;
      readonly from?: string;
      readonly args?: readonly StaticAspectJsonValue[];
    };

export type StaticAspectOptionsStrategy = "replace" | "merge";

/**
 * Explicit audit justification opting a static aspect into process-local mutable
 * closure state (e.g. concurrency semaphore, circuit-breaker counter, or ring buffer),
 * satisfying `SC4051` (`aspect-mutable-closure-state`, Metalama 2027.0 `[ImmutableType]` / `LAMA0870`–`LAMA0888` alignment).
 */
export interface StaticAspectStatefulMeta {
  readonly reason: string;
}

export interface StaticAspectInternalMeta {
  readonly reason?: string;
  readonly allowModules?: readonly string[];
  readonly allowTags?: readonly string[];
  readonly allowBoundaries?: readonly ("controller" | "command" | "job" | "provider" | "aspect")[];
  readonly allowReferenceKinds?: readonly (
    | "module-import"
    | "di-inject"
    | "value-import"
    | "type-import"
    | "new-instantiation"
    | "inheritance"
  )[];
}

/**
 * Compile-time AST code metrics thresholds (`Metalama.Extensions.Metrics` parity -> `SC4249`).
 */
export interface CodeMetricsThresholdsSpec {
  readonly maxLinesOfCode?: number;
  readonly maxStatements?: number;
  readonly maxCyclomaticComplexity?: number;
  readonly maxParameters?: number;
  readonly maxConstructorDeps?: number;
}

export interface StaticAspectMeta {
  /**
   * Controls AOT / FTL JIT pipeline specialization on non-command boundaries:
   * - `"observer"`: observes `next()` duration/outcome without short-circuiting or replacing results.
   * - `"guard"`: gates before `next()` (or releases in `finally`) without replacing results.
   * - `"interceptor"`: general middleware (may short-circuit from cache or redact responses).
   */
  readonly effectKind?: StaticAspectEffectKind;
  /** Semantic classification inspected by compile-time governance rules without regex name guessing. */
  readonly role?: StaticAspectSemanticRole;
  /** Intrinsic Kahn topological ordering constraints (`[AspectOrder]` equivalent). */
  readonly order?: StaticAspectOrderMeta;
  /** Intrinsic compile-time target eligibility guard (`BuildEligibility` equivalent -> `SC4035`). */
  readonly eligibility?: StaticAspectEligibilityMeta;
  /** Prerequisite child aspects transitively woven and topologically ordered (`IAspect.AddAspect` equivalent). */
  readonly requires?: readonly StaticAspectPrerequisiteSpec[];
  /** Aspect names or `"role:<role>"` classes mutually exclusive with this aspect on the same boundary (`SC4053`). */
  readonly conflictsWith?: readonly string[];
  /** Structural contracts required on any target boundary weaving this aspect (`SC4036`). */
  readonly requireTargetContract?: StaticAspectTargetContractMeta;
  /**
   * Compile-time hierarchical configuration cascade strategy (`IHierarchicalOptions<T>` equivalent):
   * - `"replace"` (default): higher-specificity binding replaces lower-specificity `factoryArgs`.
   * - `"merge"`: plain-object `factoryArgs[0]` from lower tiers (`defaultAspects` -> project `fabrics` -> `moduleFabric` -> `inherited` -> `controllerFabric` -> `controller` -> `operation`) are recursively merged at compile time.
   */
  readonly optionsStrategy?: StaticAspectOptionsStrategy;
  /** When true, base-class aspect bindings propagate at compile time across `extends` derived classes (`[Inherited]` equivalent). */
  readonly inheritable?: boolean;
  /** Marks this static aspect as experimental; cross-module usage requires `allowExperimental` on the consuming `@Module` (`SC4039`). */
  readonly experimental?: string;
  /** Restricts cross-module weaving of this static aspect unless authorized by `allowModules` / `allowTags` (`SC4257`). */
  readonly internal?: boolean | string | StaticAspectInternalMeta;
  /** Audited opt-in for process-local mutable closure state (`SC4051` immutability waiver). */
  readonly stateful?: StaticAspectStatefulMeta;
}

export interface AspectContext<Input = unknown, Services extends object = Record<string, unknown>> {
  readonly kind: AspectKind;
  readonly name: string;
  readonly input: Input;
  readonly request?: Request;
  readonly requestContext?: unknown;
  readonly scope?: Record<string, unknown>;
  readonly services?: Services;
  readonly metadata?: unknown;
  /** Pre-frozen compile-time target metadata constant attached by generated pipelines. */
  readonly target?: StaticAspectTargetMeta;
}

export type AspectNext<TResult = unknown> = () => TResult | Promise<TResult>;

export type Aspect<TResult = unknown> = (
  context: AspectContext,
  next: AspectNext<TResult>,
) => TResult | Promise<TResult>;

/** Variance-safe supertype accepting `Aspect<TResult>` for any concrete `TResult` without `any`. */
export type AnyAspect = (
  context: AspectContext,
  next: () => never,
) => unknown;

export type RouteAspect = Aspect;
export type CommandAspect = Aspect;
export type JobAspect = Aspect;

export type ReadonlyAspectData<T> = T extends (...args: never[]) => unknown
  ? T : T extends object ? { readonly [K in keyof T]: ReadonlyAspectData<T[K]> } : T;

/** The typed callback receives only explicitly decoded data and selected capabilities. */
export interface OperationAspectContext<Input, Capabilities extends object> {
  readonly kind: AspectKind;
  readonly name: string;
  readonly input: ReadonlyAspectData<Input>;
  readonly capabilities: Readonly<Capabilities>;
  readonly target?: StaticAspectTargetMeta;
}

export interface OperationAspectContract<Input, Result, Capabilities extends object> {
  readonly kind: AspectKind;
  readonly name: string;
  readonly input: (value: unknown) => Input;
  /** Validate without transforming or replacing the result. */
  readonly result: (value: unknown) => Result;
  /** Trusted selection boundary; never expose the entire service bag by default. */
  readonly capabilities: (context: AspectContext) => Capabilities;
}

export class AspectExecutionError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "AspectExecutionError";
  }
}

export const STATIC_ASPECT_META: unique symbol = Symbol.for("supacloud.staticAspectMeta");
export const INJECTABLE_ASPECT_META: unique symbol = Symbol.for("supacloud.injectableAspectMeta");
export const STATIC_ASPECT_FACTORY_META: unique symbol = Symbol.for("supacloud.staticAspectFactoryMeta");

export type StaticAspectJsonPrimitive = string | number | boolean | null;
export type StaticAspectJsonValue =
  | StaticAspectJsonPrimitive
  | readonly StaticAspectJsonValue[]
  | { readonly [key: string]: StaticAspectJsonValue };

export interface BoundaryAdviceOptions<TResult = unknown>
  extends Omit<StaticAspectMeta, "effectKind"> {
  /** Pre-invocation guard hook executed prior to entering `next()`. */
  readonly before?: (context: AspectContext) => void | Promise<void>;
  /** Post-success observer hook; return value is ignored so `result` identity is preserved untouched. */
  readonly afterSuccess?: (context: AspectContext, result: TResult) => void | Promise<void>;
  /** Post-failure observer hook; `error` is always rethrown after observation. */
  readonly afterError?: (context: AspectContext, error: unknown) => void | Promise<void>;
  /** Settlement hook executed in `finally` whenever the advice scope exits, including a failing `before` guard. */
  readonly finally?: (context: AspectContext) => void | Promise<void>;
}

export interface StaticAspectFactory<
  TConfig = StaticAspectJsonValue,
  TResult = unknown,
> {
  (config: TConfig): Aspect<TResult>;
}

export interface ModuleFabricAspectRefSpec {
  readonly name: string;
  readonly from: string;
  readonly args?: readonly StaticAspectJsonValue[];
}

export interface ModuleFabricImporterRule {
  /** Restrict importers of this module to these exact module names (`SC4037`). */
  readonly onlyModules?: readonly string[];
  /** Forbid these exact module names from importing or consuming this module (`SC4037`). */
  readonly forbidModules?: readonly string[];
  /** Restrict importers of this module to modules declaring at least one of these tags (`SC4037`). */
  readonly onlyModulesWithTags?: readonly string[];
  /** Forbid modules carrying any of these tags from importing this module (`SC4037`). */
  readonly forbidModulesWithTags?: readonly string[];
  /** Enforce importer boundaries transitively across multi-hop module import chains (`SC4037`). */
  readonly includeTransitive?: boolean;
  /** Optional architectural rationale surfaced in `SC4037` diagnostics. */
  readonly message?: string;
}

export interface ModuleFabricVerifyCommandGovernanceRule {
  readonly requirePermission?: boolean;
  readonly requireAudit?: boolean;
  readonly requireIdempotency?: boolean;
  readonly requireAspects?: readonly string[];
}

export interface ModuleFabricNamingConventions {
  readonly controllerClassPattern?: string;
  readonly commandClassPattern?: string;
  readonly jobClassPattern?: string;
  readonly commandNamePrefixMode?: "module";
  readonly jobNamePrefixMode?: "module";
  readonly routePathPrefix?: string;
}

export interface ModuleFabricVerifyOperationAspectsRule {
  readonly targets?: readonly AspectKind[];
  readonly methods?: readonly StaticAspectHttpMethod[];
  readonly requireAspects?: readonly string[];
  readonly requireRoles?: readonly StaticAspectSemanticRole[];
}

export interface ModuleFabricNamingConventionRule {
  readonly target: "module" | "controller" | "command" | "job" | "query" | "provider" | "permission";
  readonly pattern?: string;
  readonly prefix?: string;
  readonly suffix?: string;
}

export interface ModuleFabricVerifyRebacGovernanceRule {
  /** Require all `@Command` writes in matched modules to declare non-empty `permission` (`SC4202`). Defaults to `true`. */
  readonly requireCommandPermission?: boolean;
  /** Require non-public, non-command-bound HTTP routes in matched modules to weave an `authz` role aspect (`SC4241`). Defaults to `true`. */
  readonly requireRouteAuthzAspect?: boolean;
  /** Optional HTTP methods scoped for `requireRouteAuthzAspect`. */
  readonly routeMethods?: readonly StaticAspectHttpMethod[];
}

export interface ModuleFabricVerifyCacheGovernanceRule {
  /** Require non-public read-cache routes to isolate cache keys by tenant or principal (`SC4044`). Defaults to `true`. */
  readonly requireTenantVary?: boolean;
  /** Require invalidated cache tags to resolve to a declared read tag or catalog model tag (`SC4045`). Defaults to `true`. */
  readonly requireTagClosure?: boolean;
}

export interface ModuleFabricVerifyQueueGovernanceRule {
  /** Require queue-consuming `@Job`s to declare `idempotency: "required"` (`SC4245`). Defaults to `true`. */
  readonly requireIdempotency?: boolean;
  /** Require queue-consuming `@Job`s to declare explicit `timeoutSec` (`SC4245`). Defaults to `true`. */
  readonly requireTimeout?: boolean;
  /** Require ZModel outbox / published queues and `@Job` consumers to form a closed topology (`SC4048`). Defaults to `true`. */
  readonly requireProducerConsumerClosure?: boolean;
  /** Optional semantic aspect roles required on queue-consuming `@Job`s (`SC4245`). */
  readonly requireRoles?: readonly StaticAspectSemanticRole[];
}
export interface ModuleFabricImplementContractRule {
  readonly target: "controller" | "command" | "job" | "provider";
  readonly classNamePattern?: string;
  readonly requireImplements?: readonly string[];
  readonly requireExtends?: readonly string[];
  readonly message?: string;
}

export type ModuleFabricScope = "module" | "importers" | "module-and-importers";

export interface ModuleFabricVerifyRule {
  /** Scope of `verify` enforcement: `"module"` (default), `"importers"`, or `"module-and-importers"`. */
  readonly scope?: ModuleFabricScope;
  /** Propagate `importers` / `module-and-importers` verification across multi-hop module import chains (defaults to `importers.includeTransitive ?? false`). */
  readonly includeTransitive?: boolean;
  readonly forbidImports?: readonly string[];
  readonly onlyDependOnModules?: readonly string[];
  readonly forbidDependOnModules?: readonly string[];
  readonly onlyDependOnModulesWithTags?: readonly string[];
  readonly forbidDependOnModulesWithTags?: readonly string[];
  readonly requireCommandGovernance?: ModuleFabricVerifyCommandGovernanceRule;
  readonly requireOperationAspects?: readonly ModuleFabricVerifyOperationAspectsRule[];
  readonly requireRebacGovernance?: boolean | ModuleFabricVerifyRebacGovernanceRule;
  readonly requireCacheGovernance?: boolean | ModuleFabricVerifyCacheGovernanceRule;
  readonly requireQueueGovernance?: boolean | ModuleFabricVerifyQueueGovernanceRule;
  readonly forbidSyncHeavyMedia?: boolean;
  /** Forbid legacy non-AOT backend packages and CommonJS syntax (`SC4253`). */
  readonly forbidLegacyAotPackages?: boolean;
  /** Require monomorphic fixed-order returned object shapes and forbid `delete` mutations (`SC4254`). */
  readonly requireMonomorphicAotShapes?: boolean;
  readonly namingConventions?: ModuleFabricNamingConventions | readonly ModuleFabricNamingConventionRule[];
  readonly forbidControllerWriteSql?: boolean;
  readonly forbidUnguardedMutationRoute?: boolean;
  readonly codeMetrics?: CodeMetricsThresholdsSpec;
  /** Require matched classes to implement TypeScript interfaces and/or extend base classes (`SC4252`). */
  readonly requireImplementContracts?: readonly ModuleFabricImplementContractRule[];
  /** Custom declarative Oxc AST syntax-pattern rules and QuickFix templates (`SC4256`). */
  readonly syntaxPatterns?: readonly ModuleFabricSyntaxPatternRule[];
  readonly severity?: "error" | "warn";
}

export interface ModuleFabricWeaveRule {
  readonly id?: string;
  /** Scope of `weave` propagation: `"module"` (default), `"importers"`, or `"module-and-importers"` (`TransitiveProjectFabric` equivalent). */
  readonly scope?: ModuleFabricScope;
  /** Propagate `importers` / `module-and-importers` aspect weaving across multi-hop module import chains (defaults to `importers.includeTransitive ?? false`). */
  readonly includeTransitive?: boolean;
  readonly target: AspectKind;
  readonly aspect: Aspect | AnyAspect | ModuleFabricAspectRefSpec;
  readonly operations?: readonly string[];
  readonly excludeOperations?: readonly string[];
  /** Select only target classes (`controller`, `command`, or `job`) implementing at least one of these TypeScript interfaces (`IAspect<INamedType>` interface-targeted weaving). */
  readonly implements?: readonly string[];
  /** Select only target classes (`controller`, `command`, or `job`) extending one of these base classes. */
  readonly extendsClasses?: readonly string[];
  readonly httpMethods?: readonly StaticAspectHttpMethod[];
  readonly pathPrefixes?: readonly string[];
  readonly operationPrefixes?: readonly string[];
  readonly auth?: readonly ("public" | "authenticated" | "permission")[];
  readonly transactional?: boolean;
  readonly streaming?: boolean;
  /** Weave only onto targets satisfying merged `eligibility` without emitting `SC4035` (`AddAspectIfEligible` equivalent). */
  readonly ifEligible?: boolean;
  readonly before?: readonly string[];
  readonly after?: readonly string[];
  readonly eligibility?: StaticAspectEligibilityMeta;
  readonly requires?: readonly StaticAspectPrerequisiteSpec[];
  readonly conflictsWith?: readonly string[];
  readonly requireTargetContract?: StaticAspectTargetContractMeta;
}

/**
 * Colocated compile-time Fabric attached to `@Module({ fabric })`, `defineModule({ fabric })`,
 * or `defineFeatureSlice({ fabric })` (Metalama `NamespaceFabric` + `CanOnlyBeUsedFrom` / `CannotBeUsedFrom` equivalent).
 */
export interface ModuleFabricSpec {
  readonly importers?: ModuleFabricImporterRule;
  readonly verify?: ModuleFabricVerifyRule;
  readonly weave?: readonly ModuleFabricWeaveRule[];
}

export interface ControllerFabricVerifyRule {
  readonly forbidControllerWriteSql?: boolean;
  readonly forbidUnguardedMutationRoute?: boolean;
  readonly forbidSyncHeavyMedia?: boolean;
  /** Forbid legacy non-AOT backend packages and CommonJS syntax (`SC4253`). */
  readonly forbidLegacyAotPackages?: boolean;
  /** Require monomorphic fixed-order returned object shapes and forbid `delete` mutations (`SC4254`). */
  readonly requireMonomorphicAotShapes?: boolean;
  readonly requireRouteAuthzAspect?: boolean;
  readonly routeMethods?: readonly StaticAspectHttpMethod[];
  readonly requireOperationAspects?: readonly Omit<ModuleFabricVerifyOperationAspectsRule, "targets">[];
  readonly codeMetrics?: CodeMetricsThresholdsSpec;
  /** Require this controller class to implement all listed TypeScript interfaces (`SC4252`). */
  readonly requireImplements?: readonly string[];
  /** Require this controller class to extend one of the listed base classes (`SC4252`). */
  readonly requireExtends?: readonly string[];
  /** Custom declarative Oxc AST syntax-pattern rules and QuickFix templates (`SC4256`). */
  readonly syntaxPatterns?: readonly ModuleFabricSyntaxPatternRule[];
  readonly severity?: "error" | "warn";
}

export interface ControllerFabricWeaveRule {
  readonly id?: string;
  readonly aspect: Aspect | AnyAspect | ModuleFabricAspectRefSpec;
  readonly operations?: readonly string[];
  readonly excludeOperations?: readonly string[];
  readonly httpMethods?: readonly StaticAspectHttpMethod[];
  readonly pathPrefixes?: readonly string[];
  readonly auth?: readonly ("public" | "authenticated" | "permission")[];
  readonly streaming?: boolean;
  /** Weave only onto routes satisfying merged `eligibility` without emitting `SC4035` (`AddAspectIfEligible` equivalent). */
  readonly ifEligible?: boolean;
  readonly before?: readonly string[];
  readonly after?: readonly string[];
  readonly eligibility?: StaticAspectEligibilityMeta;
  readonly requires?: readonly StaticAspectPrerequisiteSpec[];
  readonly conflictsWith?: readonly string[];
  readonly requireTargetContract?: StaticAspectTargetContractMeta;
}

/**
 * Colocated compile-time class-scoped Fabric attached to `@Controller({ fabric })`
 * (Metalama `TypeFabric` equivalent).
 */
export interface ControllerFabricSpec {
  readonly verify?: ControllerFabricVerifyRule;
  readonly weave?: readonly ControllerFabricWeaveRule[];
}

function freezeShallowArray<T>(items: readonly T[] | undefined): readonly T[] | undefined {
  return items === undefined ? undefined : Object.freeze([...items]);
}

function freezeStaticAspectMeta(meta: StaticAspectMeta): Readonly<StaticAspectMeta> {
  const normalized: StaticAspectMeta = {
    ...(meta.effectKind !== undefined ? { effectKind: meta.effectKind } : {}),
    ...(meta.role !== undefined ? { role: meta.role } : {}),
    ...(meta.optionsStrategy !== undefined ? { optionsStrategy: meta.optionsStrategy } : {}),
    ...(meta.inheritable !== undefined ? { inheritable: meta.inheritable } : {}),
    ...(meta.experimental !== undefined && meta.experimental.trim().length > 0
      ? { experimental: meta.experimental.trim() }
      : {}),
    ...(meta.internal !== undefined && meta.internal !== false
      ? {
          internal:
            typeof meta.internal === "boolean"
              ? true
              : typeof meta.internal === "string"
                ? meta.internal.trim()
                : Object.freeze({
                    ...(typeof meta.internal.reason === "string" && meta.internal.reason.trim().length > 0
                      ? { reason: meta.internal.reason.trim() }
                      : {}),
                    ...(meta.internal.allowModules !== undefined
                      ? { allowModules: freezeShallowArray(meta.internal.allowModules)! }
                      : {}),
                    ...(meta.internal.allowTags !== undefined
                      ? { allowTags: freezeShallowArray(meta.internal.allowTags)! }
                      : {}),
                    ...(meta.internal.allowBoundaries !== undefined
                      ? { allowBoundaries: freezeShallowArray(meta.internal.allowBoundaries)! }
                      : {}),
                    ...(meta.internal.allowReferenceKinds !== undefined
                      ? { allowReferenceKinds: freezeShallowArray(meta.internal.allowReferenceKinds)! }
                      : {}),
                  }),
        }
      : {}),
    ...(meta.stateful !== undefined && typeof meta.stateful.reason === "string" && meta.stateful.reason.trim().length > 0
      ? { stateful: Object.freeze({ reason: meta.stateful.reason.trim() }) }
      : {}),
    ...(meta.order !== undefined
      ? {
          order: Object.freeze({
            ...(meta.order.before !== undefined ? { before: freezeShallowArray(meta.order.before)! } : {}),
            ...(meta.order.after !== undefined ? { after: freezeShallowArray(meta.order.after)! } : {}),
          }),
        }
      : {}),
    ...(meta.eligibility !== undefined
      ? {
          eligibility: Object.freeze({
            ...(meta.eligibility.allowedTargets !== undefined
              ? { allowedTargets: freezeShallowArray(meta.eligibility.allowedTargets)! }
              : {}),
            ...(meta.eligibility.httpMethods !== undefined
              ? { httpMethods: freezeShallowArray(meta.eligibility.httpMethods)! }
              : {}),
            ...(meta.eligibility.readOnlyOnly !== undefined ? { readOnlyOnly: meta.eligibility.readOnlyOnly } : {}),
            ...(meta.eligibility.forbidInsideTransaction !== undefined
              ? { forbidInsideTransaction: meta.eligibility.forbidInsideTransaction }
              : {}),
            ...(meta.eligibility.requireIdempotency !== undefined
              ? { requireIdempotency: meta.eligibility.requireIdempotency }
              : {}),
            ...(meta.eligibility.requireAuth !== undefined ? { requireAuth: meta.eligibility.requireAuth } : {}),
            ...(meta.eligibility.forbidStreaming !== undefined
              ? { forbidStreaming: meta.eligibility.forbidStreaming }
              : {}),
            ...(meta.eligibility.allowedAuth !== undefined
              ? { allowedAuth: freezeShallowArray(meta.eligibility.allowedAuth)! }
              : {}),
            ...(meta.eligibility.requireModuleTags !== undefined
              ? { requireModuleTags: freezeShallowArray(meta.eligibility.requireModuleTags)! }
              : {}),
            ...(meta.eligibility.forbidModuleTags !== undefined
              ? { forbidModuleTags: freezeShallowArray(meta.eligibility.forbidModuleTags)! }
              : {}),
          }),
        }
      : {}),
    ...(meta.requires !== undefined ? { requires: freezeShallowArray(meta.requires)! } : {}),
    ...(meta.conflictsWith !== undefined ? { conflictsWith: freezeShallowArray(meta.conflictsWith)! } : {}),
    ...(meta.requireTargetContract !== undefined
      ? {
          requireTargetContract: Object.freeze({
            ...meta.requireTargetContract,
            ...(meta.requireTargetContract.requireModuleTags !== undefined
              ? { requireModuleTags: freezeShallowArray(meta.requireTargetContract.requireModuleTags)! }
              : {}),
          }),
        }
      : {}),
  };
  return Object.freeze(normalized);
}

/** Reads intrinsic compile-time aspect metadata attached via `defineStaticAspect`, `defineBoundaryAdvice`, `defineStaticAspectFactory`, or `defineInjectableAspect`. */
export function getStaticAspectMeta(aspect: unknown): Readonly<StaticAspectMeta> | undefined {
  if (typeof aspect !== "function" && (typeof aspect !== "object" || aspect === null)) {
    return undefined;
  }
  const candidate = (aspect as Record<symbol, unknown>)[STATIC_ASPECT_META];
  return candidate !== null && typeof candidate === "object"
    ? (candidate as Readonly<StaticAspectMeta>)
    : undefined;
}

/** Returns true when `value` was created via `defineStaticAspectFactory`. */
export function isStaticAspectFactory(value: unknown): value is StaticAspectFactory<never, unknown> {
  return typeof value === "function" && (value as unknown as Record<symbol, unknown>)[STATIC_ASPECT_FACTORY_META] === true;
}

/**
 * Attaches intrinsic compile-time metadata (`order`, `eligibility`, `effectKind`,
 * `role`, `requires`, `requireTargetContract`) directly to a static `Aspect` function.
 */
export function defineStaticAspect<TResult = unknown>(
  meta: StaticAspectMeta,
  run: Aspect<TResult>,
): Aspect<TResult> {
  if (typeof run !== "function") {
    throw new TypeError("defineStaticAspect requires a callable aspect function");
  }
  const frozenMeta = freezeStaticAspectMeta(meta);
  const wrapped: Aspect<TResult> = (context, next) => run(context, next);
  Object.defineProperty(wrapped, STATIC_ASPECT_META, {
    value: frozenMeta,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return wrapped;
}

/**
 * Structured result-preserving boundary advice (`[Before]` / `[After]` / `[Finally]` / `OnException` equivalent).
 *
 * Structurally guarantees single `next()` continuation, untouched `Object.is` return identity
 * (safe on strict `@Command` boundaries without risking `ASPECT_RESULT_REPLACED`), and automatic
 * `effectKind` inference (`"guard"` when `before` is provided, otherwise `"observer"`) so
 * non-command pipelines automatically qualify for AOT / FTL JIT monomorphic unrolling.
 */
export function defineBoundaryAdvice<TResult = unknown>(
  options: BoundaryAdviceOptions<TResult>,
): Aspect<TResult> {
  const before = options.before;
  const afterSuccess = options.afterSuccess;
  const afterError = options.afterError;
  const onFinally = options.finally;
  if (
    typeof before !== "function"
    && typeof afterSuccess !== "function"
    && typeof afterError !== "function"
    && typeof onFinally !== "function"
  ) {
    throw new TypeError("defineBoundaryAdvice requires at least one of before, afterSuccess, afterError, or finally");
  }
  const effectKind: StaticAspectEffectKind = typeof before === "function" ? "guard" : "observer";
  return defineStaticAspect<TResult>(
    {
      ...options,
      effectKind,
    },
    async (context, next) => {
      try {
        if (before) {
          await before(context);
        }
        const result = await next();
        if (afterSuccess) {
          await afterSuccess(context, result);
        }
        return result;
      } catch (error) {
        if (afterError) {
          await afterError(context, error);
        }
        throw error;
      } finally {
        if (onFinally) {
          await onFinally(context);
        }
      }
    },
  );
}

/**
 * Declares a compile-time parameterized static aspect factory (Metalama parameterized `[Aspect(...)]` equivalent).
 *
 * When invoked with static literal arguments inside decorator `aspects: [factory({ ... })]` or
 * policy/fabric `args`, `@supacloud/compiler` hoists a single pre-configured top-level constant
 * per unique canonical argument tuple with zero per-request allocation or reflection.
 */
export function defineStaticAspectFactory<
  TConfig = StaticAspectJsonValue,
  const TDeps extends readonly ProviderDep[] = readonly ProviderDep[],
  TResult = unknown,
>(
  meta: StaticAspectMeta,
  create: (config: TConfig) => InjectableAspect<TDeps, TResult>,
): (config: TConfig) => InjectableAspect<TDeps, TResult>;
export function defineStaticAspectFactory<
  TConfig = StaticAspectJsonValue,
  TResult = unknown,
>(
  meta: StaticAspectMeta,
  create: (config: TConfig) => Aspect<TResult>,
): StaticAspectFactory<TConfig, TResult>;
export function defineStaticAspectFactory<
  TConfig = StaticAspectJsonValue,
  TResult = unknown,
>(
  meta: StaticAspectMeta,
  create: (config: TConfig) => Aspect<TResult>,
): StaticAspectFactory<TConfig, TResult> {
  if (typeof create !== "function") {
    throw new TypeError("defineStaticAspectFactory requires a factory function returning an Aspect");
  }
  const frozenFactoryMeta = freezeStaticAspectMeta(meta);
  const factory = ((config: TConfig): Aspect<TResult> => {
    const instance = create(config);
    if (typeof instance !== "function") {
      throw new TypeError("defineStaticAspectFactory callback must return a callable Aspect");
    }
    const instanceMeta = getStaticAspectMeta(instance);
    const mergedMeta: StaticAspectMeta = instanceMeta
      ? { ...frozenFactoryMeta, ...instanceMeta }
      : frozenFactoryMeta;
    const injectableMeta = getInjectableAspectMeta(instance);
    const maybeInjectable = instance as Partial<InjectableAspect<readonly ProviderDep[], TResult>>;
    if (injectableMeta !== undefined && typeof maybeInjectable.instantiate === "function") {
      const frozenMerged = freezeStaticAspectMeta(mergedMeta);
      const origInstantiate = maybeInjectable.instantiate.bind(instance);
      const wrappedCallable: Aspect<TResult> = (context, next) => instance(context, next);
      const wrappedInstantiate = (...resolvedDeps: readonly unknown[]): Aspect<TResult> => {
        const resolvedInstance = origInstantiate(...resolvedDeps);
        return defineStaticAspect(frozenMerged, resolvedInstance);
      };
      Object.defineProperties(wrappedCallable, {
        deps: { value: injectableMeta.deps, enumerable: true, configurable: false, writable: false },
        scope: { value: injectableMeta.scope, enumerable: true, configurable: false, writable: false },
        instantiate: { value: wrappedInstantiate, enumerable: true, configurable: false, writable: false },
        [STATIC_ASPECT_META]: { value: frozenMerged, enumerable: false, configurable: false, writable: false },
        [INJECTABLE_ASPECT_META]: { value: injectableMeta, enumerable: false, configurable: false, writable: false },
      });
      return wrappedCallable;
    }
    return defineStaticAspect(mergedMeta, instance);
  }) as StaticAspectFactory<TConfig, TResult>;

  Object.defineProperties(factory, {
    [STATIC_ASPECT_META]: {
      value: frozenFactoryMeta,
      enumerable: false,
      configurable: false,
      writable: false,
    },
    [STATIC_ASPECT_FACTORY_META]: {
      value: true,
      enumerable: false,
      configurable: false,
      writable: false,
    },
  });
  return factory;
}

/**
 * Pure compile-time marker helper declaring a colocated module Fabric (`importers`, `verify`, `weave`)
 * for `@Module({ fabric })`, `defineModule({ fabric })`, or `defineFeatureSlice({ fabric })`.
 */
export function defineModuleFabric(
  spec: ModuleFabricSpec,
): Readonly<ModuleFabricSpec> {
  if (spec === null || typeof spec !== "object" || Array.isArray(spec)) {
    throw new TypeError("defineModuleFabric requires a static ModuleFabricSpec object");
  }
  if (spec.importers === undefined && spec.verify === undefined && spec.weave === undefined) {
    throw new TypeError("defineModuleFabric requires at least one of importers, verify, or weave");
  }
  return Object.freeze({ ...spec });
}

/**
 * Pure compile-time marker helper declaring a transitive module Fabric
 * (`Metalama.Framework.Fabrics.TransitiveProjectFabric` equivalent).
 *
 * Defaults `verify.scope` and `weave[i].scope` to `"importers"` and `includeTransitive` to `true`
 * when omitted, so any `@Module` importing this platform/SDK module (directly or transitively)
 * automatically inherits its verification rules and woven aspects.
 */
export function defineTransitiveModuleFabric(
  spec: ModuleFabricSpec,
): Readonly<ModuleFabricSpec> {
  if (spec === null || typeof spec !== "object" || Array.isArray(spec)) {
    throw new TypeError("defineTransitiveModuleFabric requires a static ModuleFabricSpec object");
  }
  if (spec.importers === undefined && spec.verify === undefined && spec.weave === undefined) {
    throw new TypeError("defineTransitiveModuleFabric requires at least one of importers, verify, or weave");
  }
  const importers = spec.importers !== undefined
    ? Object.freeze({
        ...spec.importers,
        includeTransitive: spec.importers.includeTransitive ?? true,
      })
    : undefined;
  const verify = spec.verify !== undefined
    ? Object.freeze({
        ...spec.verify,
        scope: spec.verify.scope ?? "importers",
        includeTransitive: spec.verify.includeTransitive ?? true,
      })
    : undefined;
  const weave = spec.weave !== undefined
    ? Object.freeze(
        spec.weave.map((rule) =>
          Object.freeze({
            ...rule,
            scope: rule.scope ?? "importers",
            includeTransitive: rule.includeTransitive ?? true,
          }),
        ),
      )
    : undefined;
  return Object.freeze({
    ...(importers !== undefined ? { importers } : {}),
    ...(verify !== undefined ? { verify } : {}),
    ...(weave !== undefined ? { weave } : {}),
  });
}

/**
 * Pure compile-time marker helper declaring a colocated class-level controller Fabric
 * (`verify`, `weave`) for `@Controller({ fabric })` (Metalama `TypeFabric` equivalent).
 */
export function defineControllerFabric(
  spec: ControllerFabricSpec,
): Readonly<ControllerFabricSpec> {
  if (spec === null || typeof spec !== "object" || Array.isArray(spec)) {
    throw new TypeError("defineControllerFabric requires a static ControllerFabricSpec object");
  }
  if (spec.verify === undefined && spec.weave === undefined) {
    throw new TypeError("defineControllerFabric requires at least one of verify or weave");
  }
  return Object.freeze({ ...spec });
}

export type InferAspectDepValue<TDep> =
  TDep extends abstract new (...args: never[]) => infer V ? V
  : TDep extends Type<infer V> ? V
  : TDep extends InjectionToken<infer V> ? V
  : TDep extends ForwardRefFn<infer Inner> ? InferAspectDepValue<Inner>
  : TDep extends { readonly token: infer Inner; readonly optional: true } ? InferAspectDepValue<Inner> | null
  : TDep extends { readonly token: infer Inner } ? InferAspectDepValue<Inner>
  : unknown;

export type InferAspectDepsTuple<TDeps extends readonly ProviderDep[]> = {
  readonly [K in keyof TDeps]: InferAspectDepValue<TDeps[K]>;
};

export interface InjectableAspectOptions<TDeps extends readonly ProviderDep[] = readonly ProviderDep[]>
  extends StaticAspectMeta {
  /** Positional DI tokens injected at compile time (validated for `SC1002` scope & `SC2001` completeness). */
  readonly deps: TDeps;
  /** Lifetime scope at which the aspect factory is instantiated (defaults to `"application"`). */
  readonly scope?: Scope;
}

export interface InjectableAspectRuntimeMeta<TDeps extends readonly ProviderDep[] = readonly ProviderDep[]> {
  readonly deps: TDeps;
  readonly scope: Scope;
}

export interface InjectableAspect<
  TDeps extends readonly ProviderDep[] = readonly ProviderDep[],
  TResult = unknown,
> extends Aspect<TResult> {
  readonly deps: TDeps;
  readonly scope: Scope;
  instantiate(...deps: InferAspectDepsTuple<TDeps>): Aspect<TResult>;
}

/** Reads static DI metadata attached via `defineInjectableAspect`. */
export function getInjectableAspectMeta(
  aspect: unknown,
): Readonly<InjectableAspectRuntimeMeta> | undefined {
  if (typeof aspect !== "function" && (typeof aspect !== "object" || aspect === null)) {
    return undefined;
  }
  const candidate = (aspect as Record<symbol, unknown>)[INJECTABLE_ASPECT_META];
  return candidate !== null && typeof candidate === "object"
    ? (candidate as Readonly<InjectableAspectRuntimeMeta>)
    : undefined;
}

/**
 * Declares a static DI-backed aspect (`[IntroduceDependency]` equivalent).
 *
 * `@supacloud/compiler` validates `deps` and `scope` through the module's static DI graph
 * (`SC1001` cycles, `SC1002` scope violations, `SC2001` missing providers, and root tree-shaking)
 * and emits positional instantiation inside `create<Module>Services` / `create<Module>RequestScope`
 * / `create<Module>JobScope` with zero runtime token lookup.
 */
export function defineInjectableAspect<
  const TDeps extends readonly ProviderDep[],
  TResult = unknown,
>(
  options: InjectableAspectOptions<TDeps>,
  factory: (...deps: InferAspectDepsTuple<TDeps>) => Aspect<TResult>,
): InjectableAspect<TDeps, TResult> {
  if (!Array.isArray(options.deps)) {
    throw new TypeError("defineInjectableAspect requires a static deps array");
  }
  if (typeof factory !== "function") {
    throw new TypeError("defineInjectableAspect requires a factory function returning an Aspect");
  }
  const scope: Scope = options.scope ?? "application";
  const frozenDeps = Object.freeze([...options.deps]) as unknown as TDeps;
  const frozenStaticMeta = freezeStaticAspectMeta(options);
  const zeroDepInstance = options.deps.length === 0
    ? factory(...([] as unknown as InferAspectDepsTuple<TDeps>))
    : undefined;

  const failClosedDirectCall: Aspect<TResult> = (context, next) => {
    if (zeroDepInstance) {
      return zeroDepInstance(context, next);
    }
    throw new AspectExecutionError("ASPECT_DI_NOT_INSTANTIATED");
  };

  const instantiate = (...resolvedDeps: InferAspectDepsTuple<TDeps>): Aspect<TResult> => {
    const instance = factory(...resolvedDeps);
    if (typeof instance !== "function") {
      throw new TypeError("defineInjectableAspect factory must return a callable Aspect");
    }
    return defineStaticAspect(frozenStaticMeta, instance);
  };

  const callable = failClosedDirectCall as InjectableAspect<TDeps, TResult>;
  Object.defineProperties(callable, {
    deps: { value: frozenDeps, enumerable: true, configurable: false, writable: false },
    scope: { value: scope, enumerable: true, configurable: false, writable: false },
    instantiate: { value: instantiate, enumerable: true, configurable: false, writable: false },
    [STATIC_ASPECT_META]: { value: frozenStaticMeta, enumerable: false, configurable: false, writable: false },
    [INJECTABLE_ASPECT_META]: {
      value: Object.freeze({ deps: frozenDeps, scope }),
      enumerable: false,
      configurable: false,
      writable: false,
    },
  });
  return callable;
}

export interface InjectableAspectFactory<
  TConfig = StaticAspectJsonValue,
  TDeps extends readonly ProviderDep[] = readonly ProviderDep[],
  TResult = unknown,
> {
  (config: TConfig): InjectableAspect<TDeps, TResult>;
  readonly deps: TDeps;
  readonly scope: Scope;
}

/**
 * Declares a compile-time parameterized static DI-backed aspect factory
 * (Metalama parameterized `[Aspect(arg)]` + `[IntroduceDependency]` combination).
 *
 * `@supacloud/compiler` validates `deps` and `scope` through the module's static DI graph,
 * hoists a deduplicated top-level configured factory instance per unique `(factory, canonicalArgs)`
 * tuple, and binds collision-free positional `.instantiate(...deps)` slots in scope factories.
 */
export function defineInjectableAspectFactory<
  TConfig = StaticAspectJsonValue,
  const TDeps extends readonly ProviderDep[] = readonly ProviderDep[],
  TResult = unknown,
>(
  options: InjectableAspectOptions<TDeps>,
  create: (config: TConfig, ...deps: InferAspectDepsTuple<TDeps>) => Aspect<TResult>,
): InjectableAspectFactory<TConfig, TDeps, TResult> {
  if (!Array.isArray(options.deps)) {
    throw new TypeError("defineInjectableAspectFactory requires a static deps array");
  }
  if (typeof create !== "function") {
    throw new TypeError("defineInjectableAspectFactory requires a factory callback returning an Aspect");
  }
  const scope: Scope = options.scope ?? "application";
  const frozenDeps = Object.freeze([...options.deps]) as unknown as TDeps;
  const frozenStaticMeta = freezeStaticAspectMeta(options);
  const frozenInjectableMeta = Object.freeze({ deps: frozenDeps, scope });

  const factory = ((config: TConfig): InjectableAspect<TDeps, TResult> =>
    defineInjectableAspect<TDeps, TResult>(options, (...resolvedDeps) =>
      create(config, ...resolvedDeps),
    )) as InjectableAspectFactory<TConfig, TDeps, TResult>;

  Object.defineProperties(factory, {
    deps: { value: frozenDeps, enumerable: true, configurable: false, writable: false },
    scope: { value: scope, enumerable: true, configurable: false, writable: false },
    [STATIC_ASPECT_META]: { value: frozenStaticMeta, enumerable: false, configurable: false, writable: false },
    [STATIC_ASPECT_FACTORY_META]: { value: true, enumerable: false, configurable: false, writable: false },
    [INJECTABLE_ASPECT_META]: { value: frozenInjectableMeta, enumerable: false, configurable: false, writable: false },
  });
  return factory;
}

/** Command results are data; mutable native objects belong at the transport boundary. */
export function freezeAspectData<T>(value: T, ancestors = new Set<object>()): ReadonlyAspectData<T> {
  if (typeof value === "function" || typeof value === "symbol") throw new AspectExecutionError("ASPECT_RESULT_NOT_DATA");
  if (value !== null && typeof value === "object") {
    const prototype: unknown = Object.getPrototypeOf(value);
    if ((!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) || ancestors.has(value)) {
      throw new AspectExecutionError("ASPECT_RESULT_NOT_DATA");
    }
    ancestors.add(value);
    for (const key of Reflect.ownKeys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor?.get || descriptor?.set) throw new AspectExecutionError("ASPECT_RESULT_NOT_DATA");
      if (descriptor && "value" in descriptor) freezeAspectData(descriptor.value as unknown, ancestors);
    }
    ancestors.delete(value);
    Object.freeze(value);
  }
  return value as ReadonlyAspectData<T>;
}

/** One invocation, including lifetime and command-result integrity checks. */
export async function invokeAspect<Context extends { readonly kind: AspectKind }, Result>(
  context: Context,
  aspect: (context: Context, next: () => Promise<Result>) => Result | Promise<Result>,
  handler: () => Result | Promise<Result>,
  // Transport adapters can validate native responses without relaxing result identity.
  validateResult: (value: Result) => void = freezeAspectData,
): Promise<Result> {
  const strict = context.kind === "command";
  let active = true, called = false, settled = false, failed = false;
  let failure: unknown, value: Result | undefined;
  let pending: Promise<Result> | undefined;
  let violation: AspectExecutionError | undefined;
  const next = (): Promise<Result> => {
    if (!active || called) {
      violation = new AspectExecutionError(active ? "ASPECT_CONTINUATION_REUSED" : "ASPECT_CONTINUATION_CLOSED");
      return Promise.reject(violation);
    }
    called = true;
    pending = Promise.resolve().then(handler).then(result => {
      if (strict) validateResult(result);
      value = result;
      return result;
    });
    void pending.then(() => { settled = true; }, error => { settled = true; failed = true; failure = error; });
    return pending;
  };
  try {
    const result = await aspect(Object.freeze({ ...context }), next);
    if (pending && !settled) throw new AspectExecutionError("ASPECT_CONTINUATION_UNAWAITED");
    if (strict) {
      if (violation) throw violation;
      if (!called) throw new AspectExecutionError("ASPECT_CONTINUATION_REQUIRED");
      if (failed) throw failure;
      if (!Object.is(result, value)) throw new AspectExecutionError("ASPECT_RESULT_REPLACED");
    }
    return result;
  } finally {
    active = false;
    if (pending) await pending.catch(() => {});
  }
}

/** Static factory, not a registry. Decoders make the type-erased aspect entry safe. */
export function defineOperationAspect<Input, Result, Capabilities extends object>(
  contract: OperationAspectContract<Input, Result, Capabilities>,
  run: (context: OperationAspectContext<Input, Capabilities>, next: () => Promise<ReadonlyAspectData<Result>>) =>
    ReadonlyAspectData<Result> | Promise<ReadonlyAspectData<Result>>,
): Aspect {
  const { kind, name, input, result, capabilities } = contract;
  return (context, next) => invokeAspect(context, async (_context, proceed) => {
    if (context.kind !== kind || context.name !== name) throw new AspectExecutionError("ASPECT_OPERATION_MISMATCH");
    const narrowed: OperationAspectContext<Input, Capabilities> = Object.freeze({
      kind,
      name,
      input: freezeAspectData(structuredClone(input(context.input))),
      capabilities: Object.freeze({ ...capabilities(context) }),
      ...(context.target !== undefined ? { target: context.target } : {}),
    });
    return await run(narrowed, async () => {
      const raw = await proceed();
      const decoded = result(raw);
      if (!Object.is(raw, decoded)) throw new AspectExecutionError("ASPECT_RESULT_DECODER_TRANSFORMED");
      return freezeAspectData(decoded);
    });
  }, next);
}
