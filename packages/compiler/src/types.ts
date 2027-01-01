/**
 * ApplicationGraph: Static application graph built by the compiler from source AST.
 * No runtime reflection or container; all metadata is explicitly represented here and in generated code.
 */

import type { AotDependencyPolicyConfig } from "./aot-compat-lint";
import type { ArchitectureRule, EnvSchemaConfig } from "./architecture-governance";
import type { ContractFieldRuleSpec, ContractValidatorSpec } from "./contract-codegen";
import type { DataCatalogDocument } from "./data-catalog";
import type {
  CacheGovernanceOptions,
  ImagePresetSpec,
  QueueGovernanceOptions,
  StorageBucketContractSpec,
} from "./infra-governance";
import type { IncrementalProgramSession } from "./program";
import type { PiiFieldRule } from "./pii-codegen";
import type { CollectedCompiledRouteValidators } from "./route-schema-aot";
import type { PlatformRequirementsConfig, PlatformRuntimeActuals } from "./platform-requirements";

export type GovernanceProfileName = "starter" | "standard" | "enterprise";

/** Controlled pure `bun-native` AOT governance profile (`"compatible"` default, `"aot-compatible"` Hybrid Native AOT, `"strict"` full Native AOT contract). */
export type AotGovernanceProfile = "compatible" | "aot-compatible" | "strict";

/** `.NET <PublishAot>`-style setting (`false` JSC bytecode/JIT, `"compatible"` Hybrid Native AOT preserving zero-eval fallbacks, `true` strict pure Native AOT). */
export type PublishAotSetting = boolean | "compatible";

export interface SliceHygieneOptions {
  readonly enabled?: boolean;
  readonly severity?: "warn" | "error";
  readonly maxFileLines?: number;
  readonly maxMethodLines?: number;
  readonly detectDeadCommands?: boolean;
}

export type StaticAspectJsonPrimitive = string | number | boolean | null;
export type StaticAspectJsonValue =
  | StaticAspectJsonPrimitive
  | readonly StaticAspectJsonValue[]
  | { readonly [key: string]: StaticAspectJsonValue };

export interface StaticAspectRefSpec {
  readonly name: string;
  readonly from: string;
  /** Optional compile-time static JSON arguments passed to a parameterized static aspect factory. */
  readonly args?: readonly StaticAspectJsonValue[];
}

export interface DefaultAspectsConfig {
  readonly route?: readonly StaticAspectRefSpec[];
  readonly command?: readonly StaticAspectRefSpec[];
  readonly job?: readonly StaticAspectRefSpec[];
}

export type AspectPolicyTarget = "route" | "command" | "job";

export type AspectEffectKind = "observer" | "guard" | "interceptor";

export type AspectSemanticRole = "telemetry" | "backpressure" | "read-cache" | "redaction" | "timeout" | "authz" | "contract" | "custom";

export interface InternalVisibilityContract {
  readonly reason?: string;
  readonly allowModules?: readonly string[];
  readonly allowTags?: readonly string[];
  readonly allowBoundaries?: readonly import("./architecture-reference-predicates").InternalBoundaryRole[];
  readonly allowReferenceKinds?: readonly import("./architecture-reference-predicates").ArchitectureReferenceKind[];
}

export interface AspectTargetContractConfig {
  /** Require target route to declare non-empty Effect error mappings (`effect.errors`). */
  readonly requireErrorMappings?: boolean;
  /** Require target route (`body`/`params`/`query`) or command/job (`input`) to declare an explicit input schema. */
  readonly requireInputSchema?: boolean;
  /** Require target route or job to declare an explicit output/response schema. */
  readonly requireResponseSchema?: boolean;
  /** Require target command (or route's bound command) to declare a non-empty `audit` action. */
  readonly requireAudit?: boolean;
  /** Require target route, command (or route's bound command), or job to declare `idempotency: "required"`. */
  readonly requireIdempotency?: boolean;
  /** Require target command (or route's bound command) to declare `transaction: "required"`. */
  readonly requireTransaction?: boolean;
  /** Require enclosing `@Module` to carry all listed module tags. */
  readonly requireModuleTags?: readonly string[];
  /** Forbid weaving onto unauthenticated `auth: "public"` routes. */
  readonly forbidPublicAuth?: boolean;
  /** Require route to declare `tags` (for reads) or `invalidateTags` (for mutations). */
  readonly requireCacheTags?: boolean;
  /** Optional custom diagnostic message emitted alongside `SC4036`. */
  readonly message?: string;
}

export interface AspectPolicyMatchConfig {
  /**
   * Selector matching mode:
   * - `"exact"` (default): literal exact string equality (fail-closed).
   * - `"glob"`: `*` wildcard matching via `matchAspectWildcardPattern`.
   */
  readonly matchMode?: "exact" | "glob";
  readonly modules?: readonly string[];
  readonly excludeModules?: readonly string[];
  readonly operations?: readonly string[];
  readonly excludeOperations?: readonly string[];
  readonly tags?: readonly string[];
  readonly excludeTags?: readonly string[];
  /** Select only target classes (`controller`, `command`, or `job`) implementing at least one of these TypeScript interfaces (`IAspect<INamedType>` interface-targeted weaving). */
  readonly implements?: readonly string[];
  /** Select only target classes (`controller`, `command`, or `job`) extending one of these base classes. */
  readonly extendsClasses?: readonly string[];
  readonly httpMethods?: readonly RouteNode["method"][];
  readonly pathPrefixes?: readonly string[];
  readonly operationPrefixes?: readonly string[];
  readonly auth?: readonly RouteAuth[];
  readonly transactional?: boolean;
  readonly streaming?: boolean;
}

export interface AspectEligibilityConfig {
  /** Restrict which operation boundary kinds this aspect may weave onto. */
  readonly allowedTargets?: readonly AspectPolicyTarget[];
  /** Restrict allowed HTTP methods when weaving onto a route boundary. */
  readonly httpMethods?: readonly RouteNode["method"][];
  /** When true, forbids mutating HTTP methods (POST/PUT/PATCH/DELETE), commands, and jobs. */
  readonly readOnlyOnly?: boolean;
  /** When true, forbids weaving onto commands (or routes bound to commands) with transaction: "required". */
  readonly forbidInsideTransaction?: boolean;
  /** When true, requires target route/command/job to declare idempotency: "required". */
  readonly requireIdempotency?: boolean;
  /** When true, forbids weaving onto routes with auth: "public". */
  readonly requireAuth?: boolean;
  /** When true, forbids weaving onto `@Sse` / `@Ndjson` / `contract.response: "stream"` streaming routes (`SC4035`). */
  readonly forbidStreaming?: boolean;
  /** Restrict route weaving to specific effective auth classifications (`SC4035`). */
  readonly allowedAuth?: readonly RouteAuth[];
  /** Require enclosing `@Module` to carry all listed module tags (`SC4035`). */
  readonly requireModuleTags?: readonly string[];
  /** Forbid weaving into `@Module`s carrying any of the listed module tags (`SC4035`). */
  readonly forbidModuleTags?: readonly string[];
}

export interface AspectOrderConfig {
  /** Aspect names that this aspect must execute before (outermost-first). */
  readonly before?: readonly string[];
  /** Aspect names that this aspect must execute after (inner). */
  readonly after?: readonly string[];
}

export interface AspectRuleConfig extends AspectOrderConfig {
  /** Compile-time target eligibility guard (Metalama BuildEligibility equivalent). */
  readonly eligibility?: AspectEligibilityConfig;
  /** Prerequisite child aspects transitively woven with this aspect (Metalama IAspect.AddAspect equivalent). */
  readonly requires?: readonly StaticAspectRefSpec[];
  /** Aspect names or `"role:<role>"` classes mutually exclusive with this aspect on the same boundary (`SC4053`). */
  readonly conflictsWith?: readonly string[];
  /** Compile-time structural contract assertions enforced on any target weaving this aspect (`SC4036`). */
  readonly requireTargetContract?: AspectTargetContractConfig;
}

export type AspectRulesMap = Readonly<Record<string, AspectRuleConfig>>;

export interface AspectPolicyConfig extends AspectOrderConfig {
  readonly id: string;
  readonly target: AspectPolicyTarget;
  readonly aspect: StaticAspectRefSpec;
  readonly match?: AspectPolicyMatchConfig;
  /** When true, silently skips targets failing merged eligibility instead of emitting SC4035 (`AddAspectIfEligible` equivalent). */
  readonly ifEligible?: boolean;
  readonly eligibility?: AspectEligibilityConfig;
  readonly requires?: readonly StaticAspectRefSpec[];
  /** Aspect names or `"role:<role>"` classes mutually exclusive with this aspect on the same boundary (`SC4053`). */
  readonly conflictsWith?: readonly string[];
  readonly requireTargetContract?: AspectTargetContractConfig;
  /** Set when lowered from a unified Metalama-style Fabric declaration. */
  readonly fabricId?: string;
}

export interface NamingConventionsConfig {
  readonly controllerClassPattern?: string;
  readonly commandClassPattern?: string;
  readonly jobClassPattern?: string;
  readonly commandNamePrefixMode?: "module";
  readonly jobNamePrefixMode?: "module";
  readonly routePathPrefix?: string;
}

export interface CodeMetricsThresholdsConfig {
  readonly maxModuleLinesOfCode?: number;
  readonly maxControllerLinesOfCode?: number;
  readonly maxHandlerLinesOfCode?: number;
  readonly maxCommandLinesOfCode?: number;
  readonly maxJobLinesOfCode?: number;
  readonly maxHandlerStatements?: number;
  readonly maxCommandStatements?: number;
  readonly maxJobStatements?: number;
  readonly maxCyclomaticComplexity?: number;
  readonly maxHandlerParameters?: number;
  readonly maxConstructorDeps?: number;
}

export interface FabricVerifyConfig {
  /** Regex patterns of module specifiers forbidden across matched modules (SC4201). */
  readonly forbidImports?: readonly string[];
  /** Restrict outbound module dependencies of matched modules to these exact module names (SC4217). */
  readonly onlyDependOnModules?: readonly string[];
  /** Forbid outbound module dependencies of matched modules on these exact module names (SC4217). */
  readonly forbidDependOnModules?: readonly string[];
  /** Restrict outbound module dependencies of matched modules to modules carrying at least one of these tags (SC4217). */
  readonly onlyDependOnModulesWithTags?: readonly string[];
  /** Forbid outbound module dependencies of matched modules on modules carrying any of these tags (SC4217). */
  readonly forbidDependOnModulesWithTags?: readonly string[];
  /** Mandatory @Command governance invariants across matched modules (SC4202). */
  readonly requireCommandGovernance?: {
    readonly requirePermission?: boolean;
    readonly requireAudit?: boolean;
    readonly requireIdempotency?: boolean;
    readonly requireAspects?: readonly string[];
  };
  /** Structural class/operation/route naming convention invariants across matched modules (SC4216). */
  readonly namingConventions?: NamingConventionsConfig | readonly {
    readonly target: "module" | "controller" | "command" | "job" | "query" | "provider" | "permission";
    readonly pattern?: string;
    readonly prefix?: string;
    readonly suffix?: string;
  }[];
  /** Mandatory operation aspect/role invariants across matched modules (SC4241). */
  readonly requireOperationAspects?: readonly {
    readonly targets?: readonly AspectPolicyTarget[];
    readonly methods?: readonly ("GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS")[];
    readonly requireAspects?: readonly string[];
    readonly requireRoles?: readonly AspectSemanticRole[];
    readonly skipPublicRoutes?: boolean;
    readonly exemptCommandBoundRoutes?: boolean;
  }[];
  /**
   * Shorthand ReBAC v1.2 governance bundle: enforces command permission declarations (`SC4202`)
   * and requires non-public, non-command-bound routes to weave an `authz`-role static aspect (`SC4241`).
   */
  readonly requireRebacGovernance?:
    | boolean
    | {
        readonly requireCommandPermission?: boolean;
        readonly requireRouteAuthzAspect?: boolean;
        readonly routeMethods?: readonly ("GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS")[];
      };
  /** Shorthand cache isolation & tag-closure governance bundle (`SC4044`, `SC4045`). */
  readonly requireCacheGovernance?:
    | boolean
    | {
        readonly requireTenantVary?: boolean;
        readonly requireTagClosure?: boolean;
      };
  /** Shorthand queue consumer idempotency/timeout/aspect/closure bundle (`SC4048`, `SC4245`). */
  readonly requireQueueGovernance?:
    | boolean
    | {
        readonly requireIdempotency?: boolean;
        readonly requireTimeout?: boolean;
        readonly requireProducerConsumerClosure?: boolean;
        readonly requireRoles?: readonly AspectSemanticRole[];
      };
  /** Forbid synchronous heavy media libraries or unbounded inline base64 payloads on routes (`SC4244`). */
  readonly forbidSyncHeavyMedia?: boolean;
  /** Forbid legacy non-AOT backend packages and CommonJS syntax (`SC4253`). */
  readonly forbidLegacyAotPackages?: boolean;
  /** Require monomorphic fixed-order returned object shapes and forbid `delete` mutations (`SC4254`). */
  readonly requireMonomorphicAotShapes?: boolean;
  /** Compile-time AST code metrics & complexity thresholds across matched modules (`SC4249`). */
  readonly codeMetrics?: CodeMetricsThresholdsConfig;
  /** Require matched classes to implement TypeScript interfaces and/or extend base classes (`SC4252`). */
  readonly requireImplementContracts?: readonly {
    readonly target: "controller" | "command" | "job" | "provider";
    readonly classNamePattern?: string;
    readonly requireImplements?: readonly string[];
    readonly requireExtends?: readonly string[];
    readonly message?: string;
  }[];
  readonly syntaxPatterns?: readonly import("./syntax-pattern-governance").SyntaxPatternRuleConfig[];
  /** Forbid direct mutating SQL in controllers of matched modules (SC4203). */
  readonly forbidControllerWriteSql?: boolean;
  /** Forbid mutating HTTP routes without a bound @Command in matched modules (SC4209). */
  readonly forbidUnguardedMutationRoute?: boolean;
  readonly severity?: "error" | "warn";
}

export interface FabricWeaveConfig extends AspectOrderConfig {
  readonly id?: string;
  readonly target: AspectPolicyTarget;
  readonly aspect: StaticAspectRefSpec;
  readonly operations?: readonly string[];
  readonly excludeOperations?: readonly string[];
  readonly implements?: readonly string[];
  readonly extendsClasses?: readonly string[];
  readonly httpMethods?: readonly RouteNode["method"][];
  readonly pathPrefixes?: readonly string[];
  readonly operationPrefixes?: readonly string[];
  readonly auth?: readonly RouteAuth[];
  readonly transactional?: boolean;
  readonly streaming?: boolean;
  /** Weave only onto targets satisfying merged eligibility without emitting SC4035 (`AddAspectIfEligible` equivalent). */
  readonly ifEligible?: boolean;
  readonly eligibility?: AspectEligibilityConfig;
  readonly requires?: readonly StaticAspectRefSpec[];
  readonly conflictsWith?: readonly string[];
  readonly requireTargetContract?: AspectTargetContractConfig;
}

export interface FabricConfig {
  readonly id: string;
  readonly match?: AspectPolicyMatchConfig;
  readonly verify?: FabricVerifyConfig;
  readonly weave?: readonly FabricWeaveConfig[];
}

export interface PiiRedactorSpec {
  readonly name: string;
  readonly fields: readonly PiiFieldRule[];
  readonly knownPaths?: readonly string[];
  readonly replacement?: string;
}

export type Scope = "application" | "request" | "job";

export type JobMode = "task" | "workflow";
export type JobIdempotency = "required" | "none";
export type JobSchemaKind = "opaque" | "declared";

export type ProviderKind = "class" | "value" | "factory" | "existing";

export type TokenKind = "injection-token" | "class";

export type InfraResourceKind = "database" | "bucket" | "queue" | "config" | "secret";

export type InfraResourceOperation = "read" | "write" | "publish" | "consume";

/**
 * A logical infrastructure resource declared with `@InfraResource`. It carries
 * no credentials and is never provisioned by the compiler; it only names what
 * the application requires. Environment bindings resolve the name per target.
 */
export interface InfraResourceNode {
  /** Stable logical name shared across environments. */
  name: string;
  kind: InfraResourceKind;
  className: string;
  file: string;
  line: number;
  /** Relative module path of the declaring class (for import generation). */
  importPath: string;
}

export interface InfraResourceUseRef {
  /** Logical resource name. */
  resource: string;
  operations: InfraResourceOperation[];
}

/** One module/command/job resource use, kept for inspection and validation. */
export interface ResourceUseNode extends InfraResourceUseRef {
  module: string;
  /** Command name when the use is declared on a command. */
  command?: string;
  /** Job name when the use is declared on a Job. */
  job?: string;
  resourceClass: string;
}

export interface FunctionalInjectNode {
  /** Logical token name used by the application graph. */
  token: string;
  /** Source expression used to identify the runtime token. */
  expression: string;
  /** Relative source module path for the token expression. */
  importPath?: string;
  /** Package module specifier for a library token. */
  importModule?: string;
  optional?: boolean;
  self?: boolean;
  skipSelf?: boolean;
  host?: boolean;
}

export interface AspectSkipNode {
  /** Static identifier name of the configured default aspect to skip. */
  name: string;
  /** Mandatory audit justification. */
  reason: string;
  file?: string;
  line?: number;
}

export interface DiagnosticSuppressionNode {
  /** Diagnostic code or errorCode (e.g. "SC4249" or "SC4106") to suppress within the owning scope. */
  readonly code: string;
  /** Mandatory non-empty audit justification (`SC4052` emitted if blank, forbidden, or unused). */
  readonly reason: string;
  /** Optional case-sensitive target filter (`Metalama 2024.2` `SuppressionDefinition.WithFilter` parity). */
  readonly target?: string;
  readonly file?: string;
  readonly line?: number;
}

export type AspectOptionsStrategy = "replace" | "merge";
export type AspectDeclaredBy = "defaultAspects" | "aspectPolicies" | "fabrics" | "transitiveModuleFabric" | "moduleFabric" | "module" | "inherited" | "controllerFabric" | "controller" | "contracts" | "route" | "command" | "job";

export interface AspectRefNode {
  /** Operation-specific factory binding, verified against the selected static boundary. */
  operation?: { kind: "route" | "command" | "job"; name: string };
  /** Exact project-local source path for context packs. */
  file?: string;
  /** Exported symbol name used in the generated static import. */
  name: string;
  /** Source expression retained for diagnostics and manifest inspection. */
  expression: string;
  /** Relative source module path for a project-local aspect. */
  importPath?: string;
  /** Package module specifier for a library aspect. */
  importModule?: string;
  /** Static binding provenance: project default, declarative policy/fabric, or explicit declaration. */
  binding?: "default" | "policy" | "explicit";
  /** Where the static binding originated; defaults, policies, fabrics, base-class inheritance, controller cascade, or operation decorator. */
  declaredBy?: AspectDeclaredBy;
  /** Declarative policy identifier when woven via aspectPolicies or fabrics. */
  policyId?: string;
  /** Unified Metalama-style Fabric identifier when woven via fabrics or colocated module fabric. */
  fabricId?: string;
  /** Parent composite aspect name when transitively woven via `requires`. */
  requiredBy?: string;
  /** Compile-time static JSON literal arguments when invoking a parameterized static aspect factory. */
  factoryArgs?: StaticAspectJsonValue[];
  /** Compile-time hierarchical option cascade strategy (`"replace"` default | `"merge"` plain-object recursive merge). */
  optionsStrategy?: AspectOptionsStrategy;
  /** When true, propagates across `extends` derived controller/command/job classes (`[Inherited]` equivalent). */
  inheritable?: boolean;
  /** Marks this aspect as experimental; cross-module usage requires `allowExperimental` on consuming `@Module` (`SC4039`). */
  experimental?: string;
  /** Symbol-level inbound visibility contract (`SC4257`). */
  internal?: InternalVisibilityContract;
  /** Intrinsic compile-time effect classification for AOT/FTL JIT pipeline unrolling. */
  effectKind?: AspectEffectKind;
  /** Intrinsic semantic role for deterministic compile-time governance without regex guessing. */
  role?: AspectSemanticRole;
  /** DI lifetime scope when declared via `defineInjectableAspect`. */
  diScope?: Scope;
  /** Positional DI token names when declared via `defineInjectableAspect`. */
  deps?: string[];
  /** Parameter-indexed DI modifiers (@Optional, @Self, @SkipSelf, @Host) for `defineInjectableAspect`. */
  dependencyOptions?: DependencyOptions[];
  /** Intrinsic topological ordering metadata extracted from the aspect declaration. */
  intrinsicOrder?: AspectOrderConfig;
  /** Intrinsic target eligibility metadata extracted from the aspect declaration. */
  intrinsicEligibility?: AspectEligibilityConfig;
  /** Intrinsic target contract assertions extracted from the aspect declaration. */
  intrinsicTargetContract?: AspectTargetContractConfig;
  /** Intrinsic prerequisite child aspects (`requires`) extracted from the aspect declaration. */
  intrinsicRequires?: StaticAspectRefSpec[];
  /** Intrinsic mutual-exclusion aspect names or `"role:<role>"` targets (`SC4053`). */
  intrinsicConflictsWith?: string[];
  /** Explicit audit-justified mutable closure state opt-in (`SC4051`). */
  stateful?: { readonly reason: string };
}

export interface Diagnostic {
  severity: "error" | "warn";
  code: string;
  message: string;
  file?: string;
  line?: number;
  /** Zero-based source columns and optional end position for editor consumers. */
  column?: number;
  endLine?: number;
  endColumn?: number;
  /** Actionable Angular Ivy-style remediation hint. */
  suggestion?: string;
  /** Standardized compiler diagnostic code (e.g. SC1001) modeled after Angular ngtsc error codes. */
  errorCode?: string;
  /** Documentation URL for this diagnostic. */
  docsUrl?: string;
  /** Machine-readable remediation that an agent or IDE can apply. */
  fix?: DiagnosticFix;
  /** Structured, machine-readable evidence for governance diagnostics. */
  evidence?: DiagnosticEvidence[];
}

/**
 * Stable evidence attached to governance diagnostics. Database ownership
 * suggestions use `declaration` / `grant` / `missing-grant` / `suggestion`.
 */
export interface DiagnosticEvidence {
  kind: "declaration" | "grant" | "missing-grant" | "suggestion";
  detail: string;
  role?: string;
  privilege?: string;
  source?: string;
  owner?: string;
  candidates?: string[];
}

/**
 * Stable, semantic repair actions. These intentionally describe intent rather
 * than raw text offsets so fixes remain valid after unrelated edits.
 */
export type DiagnosticFix =
  | {
      type: "set_command_mode";
      targetFile: string;
      command: string;
      property: "transaction" | "idempotency";
      expectedExpression: string;
      /** Must be selected by the caller; never infer weaker governance. */
      value?: "required" | "none";
    }
  | {
      type: "add_module_import";
      targetFile: string;
      module: string;
      provider?: string;
      importPath?: string;
      symbol?: string;
      targetModule?: string;
    }
  | {
      type: "add_provider";
      targetFile: string;
      token: string;
      module: string;
    }
  | {
      type: "mark_optional_dependency";
      targetFile: string;
      owner: string;
      token: string;
    }
  | {
      type: "change_provider_scope";
      targetFile: string;
      provider: string;
      from: Scope;
      to: Scope;
    }
  | {
      type: "add_command_permission";
      targetFile: string;
      command: string;
      module: string;
      permission?: string;
    }
  | {
      type: "add_route_parameter_binding";
      targetFile: string;
      controller: string;
      route: string;
      parameter: string;
      binding: "param" | "query";
    }
  | {
      type: "remove_route_body_binding";
      targetFile: string;
      controller: string;
      route: string;
    }
  | {
      type: "remove_unused_command";
      targetFile: string;
      command: string;
    }
  | {
      type: "remove_obsolete_skip_aspect";
      targetFile: string;
      aspect: string;
    }
  | {
      type: "remove_aspect_policy";
      targetFile: string;
      policyId: string;
    }
  | {
      type: "remove_fabric_weave_rule";
      targetFile: string;
      policyId: string;
      fabricId: string;
      targetModule?: string;
      targetController?: string;
    }
  | {
      type: "remove_module_import";
      targetFile: string;
      targetModule: string;
      importedModule: string;
      importedSymbol?: string;
    }
  | {
      type: "reorder_explicit_aspects";
      targetFile: string;
      ownerKind: "module" | "route" | "command" | "job";
      ownerClass: string;
      routeHandler?: string;
      expectedOrder: string[];
    }
  | {
      type: "remove_explicit_aspect";
      targetFile: string;
      ownerKind: "module" | "route" | "command" | "job";
      ownerClass: string;
      routeHandler?: string;
      aspect: string;
    }
  | {
      type: "allow_experimental_dependency";
      targetFile: string;
      targetModule: string;
      dependency: string;
    }
  | { type: "replace_client_service_role_env"; targetFile: string }
  | { type: "remove_escape_hatch_comment"; targetFile: string; suppression: string }
  | { type: "narrow_client_select_columns"; targetFile: string; table: string; columns: string[] }
  | { type: "remove_diagnostic_suppression"; targetFile: string; ownerKind: "module" | "controller" | "route" | "command" | "job"; ownerClass?: string; ownerName?: string; routeHandler?: string; code: string; target?: string }
  | { type: "replace_legacy_aot_import"; targetFile: string; line: number; specifier: string; autofixKind: "uuid-v4-to-webcrypto" | "strip-dotenv-config" | "fetch-polyfill-to-globalthis"; localIdentifier?: string }
  | { type: "canonicalize_object_shape"; targetFile: string; line: number; canonicalKeys: string[] }
  | { type: "add_zmodel_composite_index"; targetFile: string; modelName: string; fields: string[] }
  | { type: "forward_abort_signal"; targetFile: string; line: number; callText: string; signalExpr: string; guaranteedDefined?: boolean; mode: "append-options-arg" | "inject-options-prop" | "append-direct-arg" }
  | { type: "convert_to_using"; targetFile: string; line: number; variableName: string; isAsync?: boolean }
  | { type: "replace_syntax_pattern"; targetFile: string; line: number; column?: number; matchedText: string; replacement: string }
  | { type: "replace_sync_io_call"; targetFile: string; line: number; callText: string; replacementText: string; importPromisesSymbol?: string }
  | { type: "add_abort_signal_parameter"; targetFile: string; className: string; methodName: string }
  | { type: "redact_log_pii_field"; targetFile: string; line: number; propertyName: string }
  | { type: "preserve_error_cause"; targetFile: string; line: number; newExprText: string; catchVarName: string; mode: "append-cause-arg" | "inject-cause-prop" }
  | { type: "replace_insecure_random"; targetFile: string; line: number; matchedText: string; replacementText: string };

export interface DependencyOptions {
  optional?: boolean;
  self?: boolean;
  skipSelf?: boolean;
  host?: boolean;
}

export interface ProviderNode {
  /** Token name (InjectionToken variable name or class name). */
  token: string;
  tokenKind: TokenKind;
  kind: ProviderKind;
  useClass?: string;
  useValueExpr?: string;
  useFactoryName?: string;
  useExisting?: string;
  scope: Scope;
  /** Token names in constructor/factory parameter order. */
  deps: string[];
  /** Parameter-indexed modifiers; takes precedence over legacy token summaries. */
  dependencyOptions?: DependencyOptions[];
  /** Parameter tokens that are marked @Optional() (receive null if unresolved). */
  optionalDeps?: string[];
  /** Parameter tokens marked @Self() (must be resolved at the current scope). */
  selfDeps?: string[];
  /** Parameter tokens marked @SkipSelf() (skip the current scope; a scoped consumer may use its module application parent). */
  skipSelfDeps?: string[];
  /** Parameter tokens marked @Host(). */
  hostDeps?: string[];
  /** Property-level Angular functional inject() calls compiled into a static context. */
  functionalInjects?: FunctionalInjectNode[];
  /** When true, multiple providers can contribute to this token as an array of instances (Angular multi-providers). */
  multi?: boolean;
  /** Automatically provided in the root injector context without manual module declaration (Angular-style). */
  providedIn?: "root";
  /** Class implements OnDestroy interface or onDestroy method. */
  hasOnDestroy?: boolean;
  /** Class exposes an application startup hook. */
  hasOnInit?: boolean;
  /** Immediate TypeScript base class name when the provider class declares `extends`. */
  extendsClass?: string;
  /** Transitive TypeScript base class names along the `extends` chain. */
  extendsClasses?: string[];
  /** Transitive TypeScript interface names implemented by the provider class (`SC4252`). */
  implements?: string[];
  /** Marks this provider as experimental; cross-module injection requires `allowExperimental` on consuming `@Module` (`SC4039`). */
  experimental?: string;
  internal?: InternalVisibilityContract;
  exported: boolean;
  file: string;
  line: number;
  /** Relative module path of useClass/useFactory/useValue symbol (for import generation). */
  importPath?: string;
  /** Package module specifier for providers supplied by a library. */
  importModule?: string;
}

export interface HandlerParamNode {
  name: string;
  kind: "param" | "query" | "body" | "headers" | "cookie" | "context" | "unknown";
  bindingName?: string;
  transform?: "number" | "boolean" | "string";
  default?: unknown;
}

export type EffectRetryPolicy = "none" | "explicit";

export interface EffectErrorMappingNode {
  tag: string;
  status: number;
  code: string;
  message?: string;
  /** Use the failure value's own `code` string when it is non-empty and bounded. */
  codeFromError?: boolean;
  /** Use the failure value's own `message` string when it is non-empty and bounded. */
  messageFromError?: boolean;
  /** Use the failure value's own HTTP status when it is an integer from 400 to 599. */
  statusFromError?: boolean;
  /**
   * In-process retry allow-list. Only a declared 5xx failure that did not
   * commit may be retried by the framework adapter.
   */
  retryable?: boolean;
  /** The write may already have happened. The framework adapter must not retry it. */
  outcomeUnknown?: boolean;
}

export interface EffectRouteNode {
  required: true;
  errors?: EffectErrorMappingNode[];
  dependencies?: string[];
  retry?: EffectRetryPolicy;
  maxAttempts?: number;
  timeoutMs?: number;
}

export type RouteAuth = "public" | "authenticated" | "permission";

export type PermissionSyntax = "colon";

export interface PermissionGovernanceOptions {
  /** Explicit permission token syntax validated by the compiler (`"colon"` `resource:action`). */
  readonly syntax?: PermissionSyntax;
}

export type ProvenanceScalarDomain =
  | "string"
  | "number"
  | "boolean"
  | "date"
  | "string-or-date"
  | "unknown";

export interface ProvenanceFieldDescriptor {
  readonly domain: ProvenanceScalarDomain;
  readonly array: boolean;
  readonly nullable: boolean;
  readonly optional: boolean;
}

export interface ProvenanceNestedProperty {
  readonly node: RouteReturnProvenanceNode;
  readonly nullable: boolean;
  readonly optional: boolean;
}

export type RouteReturnProvenanceNode =
  | {
      readonly kind: "catalog-row";
      readonly modelName?: string;
      readonly dbSchema?: string;
      readonly dbTable?: string;
      readonly keyDomain: "field" | "column";
      readonly fields: Readonly<Record<string, ProvenanceFieldDescriptor>>;
      /** Nested object or array properties on a catalog row (e.g. ZenStack 1:1 / 1:N `include` or `select` relation projections). */
      readonly relations?: Readonly<Record<string, ProvenanceNestedProperty>>;
      readonly nullable?: boolean;
    }
  | {
      readonly kind: "array";
      readonly element: RouteReturnProvenanceNode;
      readonly nullable?: boolean;
    }
  | {
      readonly kind: "empty-array";
      readonly nullable?: boolean;
    }
  | {
      readonly kind: "object";
      readonly properties: Readonly<Record<string, RouteReturnProvenanceNode>>;
      /** Scalar leaf descriptors on an unbranded object (used to verify anonymous ZenStack `select`/`include` relation projections). */
      readonly fields?: Readonly<Record<string, ProvenanceFieldDescriptor>>;
      /** Nullability and optionality metadata for nested `properties`. */
      readonly propertyMeta?: Readonly<Record<string, { readonly nullable: boolean; readonly optional: boolean }>>;
      readonly nullable?: boolean;
    }
  | {
      /** Per-event catalog provenance for discriminated Server-Sent Events (`sse: { [eventName]: Schema }`). */
      readonly kind: "sse-events";
      readonly events: Readonly<Record<string, RouteReturnProvenanceNode>>;
    };

export interface RebacOperationContractNode {
  readonly domainType?: string;
  readonly permission?: string;
  readonly resourceParam?: string;
  readonly staticDomainId?: string;
  readonly forbiddenCode?: string;
  readonly source: "aspect" | "decorator";
  readonly file?: string;
  readonly line?: number;
}

export interface RouteNode {
  permission?: string;
  /** Explicit auth classification; public/authenticated routes may omit permission. */
  auth?: RouteAuth;
  /** Transport-level idempotency contract, independent of route command binding. */
  idempotency?: "required" | "none";
  /** Explicit query cache tags exposed to generated clients. */
  tags?: string[];
  /** Explicit query cache tags invalidated after this HTTP mutation succeeds. */
  invalidateTags?: string[];
  parse?: "none";
  allowDeleteBody?: true;
  contract?: {
    body?: "framework" | "domain";
    response?: "framework" | "trusted-json" | "native-json" | "binary" | "stream";
    evidence?: string;
  };
  schemaKinds?: Partial<Record<"body" | "params" | "query" | "headers" | "cookie" | "response" | "sse" | "ndjson", "opaque" | "declared">>;
  nativeResponse?: boolean;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS";
  path: string;
  handler: string;
  body?: string;
  params?: string;
  query?: string;
  headers?: string;
  cookie?: string;
  responses?: Record<string, string>;
  /** Typed Server-Sent Events stream schema (single symbol or `{ eventName: SchemaSymbol }` discriminated map). */
  sse?: string | Record<string, string>;
  /** Typed NDJSON stream item schema symbol. */
  ndjson?: string;
  /** Static Effect execution contract for this route. */
  effect?: EffectRouteNode;
  /** Simple route profile: handler may return a Promise/value without Effect governance. */
  effectMode?: "simple";
  /** @Command-decorated class explicitly bound by the route. */
  command?: string;
  /** Route guards executed before handler (Angular CanActivateFn style). */
  guards?: string[];
  /** Route matching guards executed before route activation (Angular CanMatchFn style). */
  canMatch?: string[];
  /** Route deactivation guards executed before leaving route (Angular CanDeactivateFn style). */
  canDeactivate?: string[];
  /** Route resolvers executed before handler (Angular ResolveFn style). */
  resolvers?: Record<string, string>;
  /** Route redirect target (Angular Router style). */
  redirectTo?: string;
  /** Route redirect matching rule (Angular Router style). */
  pathMatch?: "full" | "prefix";
  /** Path parameters parsed from route path (e.g. :id -> 'id'). */
  pathParams?: string[];
  /** Handler method parameter bindings declared via @Param('name'). */
  paramBindings?: string[];
  /** Handler method query bindings declared via @Query('name'). */
  queryBindings?: string[];
  /** Handler method has @Body() binding. */
  hasBodyBinding?: boolean;
  /** Parameter transforms declared via @Param({ transform: ... }) */
  paramTransforms?: Record<string, "number" | "boolean" | "string">;
  /** Parameter defaults declared via @Param({ default: ... }) */
  paramDefaults?: Record<string, unknown>;
  /** Query transforms declared via @Query({ transform: ... }) */
  queryTransforms?: Record<string, "number" | "boolean" | "string">;
  /** Query defaults declared via @Query({ default: ... }) */
  queryDefaults?: Record<string, unknown>;
  /** Route title (Angular Route.title style). */
  title?: string;
  /** Route static metadata dictionary (Angular Route.data style). */
  data?: Record<string, unknown>;
  /** Detailed method parameter metadata for compile-time typed invoker generation. */
  handlerParams?: HandlerParamNode[];
  /** Explicit aspects applied around this route. */
  aspects?: AspectRefNode[];
  /** Colocated compile-time field contracts lowered to `generated/contracts.ts` and auto-woven (`SC6014`/`SC6015`). */
  contracts?: ContractFieldRuleSpec[];
  /** Explicit audit-justified skips for configured default aspects. */
  skipAspects?: AspectSkipNode[];
  /** Scoped audit-justified diagnostic suppressions declared on this route (`SC4052`). */
  suppressDiagnostics?: DiagnosticSuppressionNode[];
  /** Optional ReBAC contract metadata parsed from `@RequirePermission(...)`. */
  rebac?: RebacOperationContractNode;
}

export interface ControllerFabricVerifyNode {
  readonly forbidControllerWriteSql?: boolean;
  readonly forbidUnguardedMutationRoute?: boolean;
  readonly forbidSyncHeavyMedia?: boolean;
  /** Forbid legacy non-AOT backend packages and CommonJS syntax (`SC4253`). */
  readonly forbidLegacyAotPackages?: boolean;
  /** Require monomorphic fixed-order returned object shapes and forbid `delete` mutations (`SC4254`). */
  readonly requireMonomorphicAotShapes?: boolean;
  readonly requireRouteAuthzAspect?: boolean;
  readonly routeMethods?: readonly RouteNode["method"][];
  readonly requireOperationAspects?: readonly {
    readonly methods?: readonly RouteNode["method"][];
    readonly requireAspects?: readonly string[];
    readonly requireRoles?: readonly AspectSemanticRole[];
    readonly skipPublicRoutes?: boolean;
    readonly exemptCommandBoundRoutes?: boolean;
  }[];
  readonly codeMetrics?: CodeMetricsThresholdsConfig;
  readonly syntaxPatterns?: readonly import("./syntax-pattern-governance").SyntaxPatternRuleConfig[];
  readonly requireImplements?: readonly string[];
  readonly requireExtends?: readonly string[];
  readonly severity?: "error" | "warn";
  readonly message?: string;
}

export interface ControllerFabricWeaveNode extends AspectOrderConfig {
  readonly id?: string;
  readonly aspect: StaticAspectRefSpec;
  readonly httpMethods?: readonly RouteNode["method"][];
  readonly operations?: readonly string[];
  readonly excludeOperations?: readonly string[];
  readonly pathPrefixes?: readonly string[];
  readonly auth?: readonly RouteAuth[];
  readonly streaming?: boolean;
  readonly ifEligible?: boolean;
  readonly eligibility?: AspectEligibilityConfig;
  readonly requires?: readonly StaticAspectRefSpec[];
  readonly conflictsWith?: readonly string[];
  readonly requireTargetContract?: AspectTargetContractConfig;
}

export interface ControllerFabricNode {
  readonly verify?: ControllerFabricVerifyNode;
  readonly weave?: ControllerFabricWeaveNode[];
}

export interface ControllerNode {
  className: string;
  path: string;
  scope: Scope;
  deps: string[];
  /** Parameter-indexed modifiers; takes precedence over legacy token summaries. */
  dependencyOptions?: DependencyOptions[];
  /** Class implements OnDestroy interface or onDestroy method. */
  hasOnDestroy?: boolean;
  /** Class exposes an application startup hook. */
  hasOnInit?: boolean;
  /** Parameter tokens marked @Optional(). */
  optionalDeps?: string[];
  selfDeps?: string[];
  skipSelfDeps?: string[];
  /** Parameter tokens marked @Host(). */
  hostDeps?: string[];
  /** Property-level Angular functional inject() calls compiled into a static context. */
  functionalInjects?: FunctionalInjectNode[];
  /** Automatically registered without manual module declaration (Angular standalone controller style). */
  standalone?: boolean;
  /** Colocated compile-time TypeFabric (`verify`, `weave`) declared on the controller. */
  fabric?: ControllerFabricNode;
  /** Explicit controller-level aspects cascaded onto every route of this controller. */
  aspects?: AspectRefNode[];
  /** Explicit controller-level skipAspects cascaded onto every route of this controller. */
  skipAspects?: AspectSkipNode[];
  /** Scoped audit-justified diagnostic suppressions declared on this controller (`SC4052`). */
  suppressDiagnostics?: DiagnosticSuppressionNode[];
  /** Optional ReBAC contract metadata parsed from class-level `@RequirePermission(...)`. */
  rebac?: RebacOperationContractNode;
  /** Immediate TypeScript base class name when the controller declares `extends`. */
  extendsClass?: string;
  /** Transitive TypeScript base class names along the `extends` chain. */
  extendsClasses?: string[];
  /** Transitive TypeScript interface names implemented by the controller (`SC4252` / Fabric `implements`). */
  implements?: string[];
  internal?: InternalVisibilityContract;
  routes: RouteNode[];
  file: string;
  importPath: string;
  /** Route schema symbol name -> relative module path (for import generation). */
  schemaImports?: Record<string, string>;
}

export interface CommandNode {
  rpc?: string;
  branches?: CommandBranchNode[];
  branchesFallback?: "reject" | "command";
  className: string;
  name: string;
  file?: string;
  line?: number;
  /** Immediate TypeScript base class name when the command declares `extends`. */
  extendsClass?: string;
  /** Transitive TypeScript base class names along the `extends` chain. */
  extendsClasses?: string[];
  /** Transitive TypeScript interface names implemented by the command (`SC4252` / Fabric `implements`). */
  implements?: string[];
  permission?: string;
  transaction: "required" | "none";
  audit?: string;
  idempotency: "required" | "none";
  tenantScope?: "required" | "none";
  /** Optional input schema symbol when declared on @Command or inferred for contract validation. */
  input?: string;
  /** Optional output schema symbol when declared on @Command or inferred for contract validation. */
  output?: string;
  /** Command schema symbol name -> relative module path for import generation / schema extraction. */
  schemaImports?: Record<string, string>;
  /** Automatically registered without manual module declaration. */
  standalone?: boolean;
  /** Infrastructure resources this command uses, with the declared operations. */
  uses?: InfraResourceUseRef[];
  /** Explicit aspects applied around this command. */
  aspects?: AspectRefNode[];
  /** Colocated compile-time field contracts lowered to `generated/contracts.ts` and auto-woven (`SC6014`/`SC6015`). */
  contracts?: ContractFieldRuleSpec[];
  /** Explicit audit-justified skips for configured default aspects. */
  skipAspects?: AspectSkipNode[];
  /** Scoped audit-justified diagnostic suppressions declared on this command (`SC4052`). */
  suppressDiagnostics?: DiagnosticSuppressionNode[];
  /** Optional ReBAC contract metadata parsed from `@RequirePermission(...)`. */
  rebac?: RebacOperationContractNode;
  /** Marks this command as experimental (`SC4039`). */
  experimental?: string;
  internal?: InternalVisibilityContract;
}

export interface CommandBranchNode {
  when: string;
  rpc: string;
  transaction: "required" | "none";
  audit?: string;
  idempotency: "required" | "none";
  boundary?: "database" | "external";
}

export interface JobScheduleNode {
  readonly cron: string;
  readonly slug?: string;
  readonly method?: "GET" | "POST";
  readonly overlapPolicy?: "skip" | "buffer_one" | "allow";
  readonly maxAttempts?: number;
  readonly timeoutSeconds?: number;
}

export interface JobNode {
  className: string;
  name: string;
  /** Generated services key; follows a custom useClass provider token when present. */
  serviceKey: string;
  scope: Scope;
  /** Input schema symbol imported into the generated application, when declared. */
  input?: string;
  /** Output schema symbol imported into the generated application, when declared. */
  output?: string;
  schemaKinds?: Partial<Record<"input" | "output", JobSchemaKind>>;
  /** Job schema symbol name -> relative module path for import generation. */
  schemaImports?: Record<string, string>;
  /** Existing execution adapter selected by the job declaration. */
  mode?: JobMode;
  /** Adapter-owned execution deadline in seconds. */
  timeoutSec?: number;
  /** Adapter-owned maximum execution attempts. */
  maxAttempts?: number;
  /** Adapter-owned idempotency requirement. */
  idempotency?: JobIdempotency;
  /** Optional queue name subscribed by this `@Job` (cross-checked with ZModel `@@outbox` and `@InfraResource(kind: "queue")`). */
  queue?: string;
  tenantScope?: "required" | "none";
  /** Infrastructure resources this job uses, with the declared operations. */
  uses?: InfraResourceUseRef[];
  aspects?: AspectRefNode[];
  /** Colocated compile-time field contracts lowered to `generated/contracts.ts` and auto-woven (`SC6014`/`SC6015`). */
  contracts?: ContractFieldRuleSpec[];
  skipAspects?: AspectSkipNode[];
  /** Scoped audit-justified diagnostic suppressions declared on this job (`SC4052`). */
  suppressDiagnostics?: DiagnosticSuppressionNode[];
  /** Optional ReBAC contract metadata parsed from `@RequirePermission(...)`. */
  rebac?: RebacOperationContractNode;
  /** Declarative cron schedule from @Schedule(...) or @Job({ schedule }). */
  schedule?: JobScheduleNode;
  /** Marks this job as experimental (`SC4039`). */
  experimental?: string;
  internal?: InternalVisibilityContract;
  /** Immediate TypeScript base class name when the job declares `extends`. */
  extendsClass?: string;
  /** Transitive TypeScript base class names along the `extends` chain. */
  extendsClasses?: string[];
  /** Transitive TypeScript interface names implemented by the job (`SC4252` / Fabric `implements`). */
  implements?: string[];
  /** Project-relative source file declaring the @Job class. */
  file?: string;
  /** 1-based declaration line of the @Job class. */
  line?: number;
}

/** Static provider information exposed to deployment and tooling consumers. */
export interface ExecutionPlanProvider {
  /** Effective injection modifiers in parameter order. */
  dependencyOptions?: DependencyOptions[];
  token: string;
  kind: ProviderKind;
  scope: Scope;
  deps: string[];
  optionalDeps: string[];
  selfDeps: string[];
  skipSelfDeps: string[];
  hostDeps: string[];
  multi: boolean;
  exported: boolean;
  lifecycle: { init: boolean; destroy: boolean };
}

export interface ExecutionPlanProviderEdge {
  from: string;
  to: string;
  relation: "local" | "imported" | "root" | "context" | "external" | "unresolved";
}

export interface ExecutionPlanRoute {
  method: RouteNode["method"];
  path: string;
  controller: string;
  handler: string;
  scope: Scope;
  executor: "route" | "command";
  invoker: "direct" | "pipeline";
  commandBoundary?: "route" | "handler";
  effect?: EffectRouteNode;
  effectMode?: "simple";
  stages: string[];
  command?: string;
  permission?: string;
  auth: RouteAuth;
  guards: string[];
  canMatch: string[];
  canDeactivate: string[];
  resolvers: string[];
  aspects: string[];
  plugin: {
    name: string;
    registration: "registerRoutes";
    lifecycle: string[];
    macros: string[];
    conditions: string;
  };
}

export interface ExecutionPlanCommand {
  name: string;
  className: string;
  executor: "commandExecutor";
  adapter: string | null;
  permission: string | null;
  audit: string | null;
  transaction: CommandNode["transaction"];
  idempotency: CommandNode["idempotency"];
  branches: CommandBranchNode[];
  branchesFallback: "reject" | "command";
  tenantScope?: CommandNode["tenantScope"];
  requiredCapabilities: {
    permission: boolean;
    audit: boolean;
    idempotency: boolean;
    transaction: boolean;
  };
  aspects: string[];
}

export interface ExecutionPlanJob {
  name: string;
  className: string;
  scope: Scope;
  mode: JobMode;
  timeoutSec: number | null;
  maxAttempts: number | null;
  idempotency: JobIdempotency | null;
  aspects: string[];
}

export interface ExecutionPlanModule {
  name: string;
  className: string;
  tags: string[];
  imports: string[];
  providers: ExecutionPlanProvider[];
  providerEdges: ExecutionPlanProviderEdge[];
  scopes: { application: string[]; request: string[]; job: string[] };
  lifecycle: {
    initialize: Array<{ key: string; index?: number }>;
    destroy: Array<{ key: string; index?: number }>;
    requestDestroy: Array<{ key: string; index?: number }>;
    jobDestroy: Array<{ key: string; index?: number }>;
  };
  plugin: {
    name: string;
    lifecycle: string[];
    macros: string[];
    conditions: string;
    routeCount: number;
  };
  routes: ExecutionPlanRoute[];
  commands: ExecutionPlanCommand[];
  jobs: ExecutionPlanJob[];
  aspects: string[];
}

/** Versioned, transport-aware plan emitted alongside static application factories. */
export interface CompiledExecutionManifest {
  version: 1;
  compiler: "@supacloud/compiler";
  /** Stable semantic identity; source hashes remain in the source inventory. */
  semantic?: {
    version: 1;
    policyVersion: "semantic-governance-v1";
    hash: string;
    nodeCount: number;
  };
  host: { adapter: "bun-native"; api: "1.5"; reflection: false; proxy: false };
  di: { runtime: "angular-compatible"; generation: "static"; scopes: Scope[] };
  boundaries: ModuleBoundaryRule[];
  modules: ExecutionPlanModule[];
}

export interface QueryNode {
  className: string;
  name: string;
  permission?: string;
  tenantScope?: "required" | "none";
}

export interface FeatureTransitionNode {
  name: string;
  from: string;
  to: string;
  permission?: string;
  command?: string;
  route?: string;
  routeBinding?: "command" | "controller";
  transaction?: "required" | "none";
  idempotency?: "required" | "none";
  audit?: string;
  /** Job that continues the transition after the durable write is committed. */
  job?: string;
  /** Explicit query tags invalidated after the transition succeeds. */
  invalidateTags?: string[];
  persistence?: FeaturePersistenceNode;
}

export interface FeaturePersistenceNode {
  boundary: "database" | "external";
  optimisticLock: "required" | "none";
  versionField?: string;
  tenantField?: string;
  stateField?: string;
  receipt: "required" | "none";
  reconciliation: "required" | "none";
}

export interface FeatureDatabaseSourceNode {
  source: string;
  table: string;
  rowType: string;
}

export interface FeatureSpecNode {
  name: string;
  states: string[];
  database?: FeatureDatabaseSourceNode;
  tenantField?: string;
  readPermission?: string;
  requiredAdapters?: string[];
  requiredAdapterScopes?: Record<string, Scope>;
  transitions: FeatureTransitionNode[];
  file?: string;
  line?: number;
}

export interface ModuleFabricImporterNode {
  readonly onlyModules?: string[];
  readonly forbidModules?: string[];
  readonly onlyModulesWithTags?: string[];
  readonly forbidModulesWithTags?: string[];
  readonly includeTransitive?: boolean;
  readonly message?: string;
}

export type ModuleFabricScope = "module" | "importers" | "module-and-importers";

export interface ModuleFabricVerifyNode extends FabricVerifyConfig {
  readonly scope?: ModuleFabricScope;
  readonly includeTransitive?: boolean;
}

export interface ModuleFabricWeaveNode extends FabricWeaveConfig {
  readonly scope?: ModuleFabricScope;
  readonly includeTransitive?: boolean;
}

export interface ModuleFabricNode {
  readonly importers?: ModuleFabricImporterNode;
  readonly verify?: ModuleFabricVerifyNode;
  readonly weave?: ModuleFabricWeaveNode[];
}

export interface ModuleNode {
  /** Name from @Module({ name }) or defineModule. */
  name: string;
  className: string;
  /** Module tags (e.g. ['scope:case', 'type:feature']) for architecture boundary governance. */
  tags?: string[];
  file: string;
  line: number;
  /** Names of imported modules. */
  imports: string[];
  providers: ProviderNode[];
  controllers: ControllerNode[];
  commands: CommandNode[];
  jobs?: JobNode[];
  queries: QueryNode[];
  /** Logical infrastructure resource names this module requires. */
  resources?: string[];
  /** Explicit aspects applied to all routes and commands in this module. */
  aspects?: AspectRefNode[];
  /** Scoped audit-justified diagnostic suppressions declared on this module (`SC4052`). */
  suppressDiagnostics?: DiagnosticSuppressionNode[];
  /** Colocated compile-time Fabric (`importers`, `verify`, `weave`) declared on the module. */
  fabric?: ModuleFabricNode;
  /** Marks this module as experimental; cross-module consumption requires `allowExperimental` (`SC4039`). */
  experimental?: string;
  /** Explicit opt-in list of experimental module, provider, or aspect names (or `"*"`) permitted in this module (`SC4039`). */
  allowExperimental?: string[];
  /** Exported token names. */
  exports: string[];
  featureSpec?: FeatureSpecNode;
}

export interface ApplicationGraph {
  /** Handler declaration files by module, for inspection only; omitted from app.manifest.json. */
  moduleHandlerFiles?: Record<string, string[]>;
  /** Declared logical infrastructure resources, deduplicated by name. */
  resources?: InfraResourceNode[];
  /** Module/command/job resource uses, sorted deterministically. */
  resourceUses?: ResourceUseNode[];
  /** Offline query inventory for AI context. Kept in graphql.manifest.json, not app.manifest.json. */
  graphql?: GraphqlContractSummary;
  modules: ModuleNode[];
  /** Depended token names provided by the trusted delivery host/runtime rather than any module. */
  externalTokens: string[];
  /**
   * Diagnostics produced during analysis (e.g. missing-deps), merged by compileProject.
   * Omitted from app.manifest.json.
   */
  diagnostics?: Diagnostic[];
  /**
   * InjectionToken variable name -> string name (e.g. REQUEST_CONTEXT ->
   * "supacloud.request-context"), used during code generation to identify built-in context tokens.
   * Omitted from app.manifest.json.
   */
  tokenNames?: Record<string, string>;
  /**
   * Statically extracted JSON Schema / TypeBox route contracts keyed by `${importPath}:${symbol}`.
   * Omitted from app.manifest.json.
   */
  routeSchemas?: Record<string, Record<string, unknown>>;
  /**
   * Skip classification for non-compiled route/job schema symbols keyed by `${importPath}:${symbol}`.
   * Omitted from app.manifest.json.
   */
  routeSchemaSkips?: Record<string, string>;
  /**
   * Static TypeScript return-type catalog provenance keyed by route lookup identity.
   * Omitted from app.manifest.json.
   */
  routeReturnProvenance?: Record<string, RouteReturnProvenanceNode>;
  /** Incremental cache statistics (modules reused vs reanalyzed). */
  cacheStats?: {
    reusedModules: string[];
    reanalyzedModules: string[];
  };
}

export interface CompileOptions {
  /** Optional fail-closed database source and Catalog governance. */
  databaseGovernance?: DatabaseGovernanceOptions;
  /** Optional ZModel schema path used to emit generated models.schema.ts and tx.ts. */
  zmodel?: string;
  /** Emit generated/feature-manifest.ts from compiled module metadata. */
  generateFeatureManifest?: boolean;
  /** Environment variable contract used to emit typed generated/env.ts. */
  envSchema?: EnvSchemaConfig;
  /** Opt-in, offline GraphQL query contracts backed by a role-scoped schema snapshot. */
  graphql?: GraphqlOptions;
  /** Require schemas for bound route inputs and responses. Does not prove runtime validation. */
  requireRouteContracts?: boolean;
  /** Require every HTTP route to declare an effective permission (route or governed command). */
  requireRoutePermissions?: boolean;
  /** Explicit permission syntax governance (`syntax: "colon"`, enforcing `resource:action` via `SC4032`). */
  permissions?: PermissionGovernanceOptions;
  /** Project root directory (containing tsconfig). */
  rootDir: string;
  /** Glob patterns, defaults to ['**\/*.module.ts', '**\/*.ts']. */
  include?: readonly string[];
  /** Output directory (e.g. <rootDir>/generated). */
  outDir: string;
  /** Upgrade warn-level diagnostics to error. */
  strict?: boolean;
  /** Escalate active SC9xxx deprecation warnings to errors immediately (before their removeIn auto-retirement version). */
  strictDeprecations?: boolean;
  /** Built-in architecture boundary preset (for example, 'modular-monolith'). */
  moduleBoundaryPreset?: ModuleBoundaryPresetName;
  /** Module boundary and architecture governance rules inspired by Nx enforce-module-boundaries. */
  moduleBoundaries?: readonly ModuleBoundaryRule[];
  /** Allow routes to bind directly to @Command (defaults to true). */
  allowRouteCommandBindings?: boolean;
  commandCapabilities?: CommandExecutionCapabilities;
  /** Disallow controllers from directly injecting DB clients (enforces presentation layer separation). */
  disallowControllerDirectDb?: boolean;
  /** Detect modules declared in the project that are unreachable from any root module. */
  detectOrphanModules?: boolean;
  /** Emit artifacts with governance errors (default: false). Type errors always prevent emission. */
  writeOnError?: boolean;
  /** Generate typed API client in client.ts (default: false). */
  generateClient?: boolean;
  /** Emit self-contained TypeScript interfaces in client.ts without importing backend source or TypeBox (default: false). */
  standaloneClientTypes?: boolean;
  /** Emit W3C Chrome WebMCP registration module in webmcp.ts (default: false). */
  generateWebMcp?: boolean;
  /** Configuration for generated/webmcp.ts tool exposure and naming. */
  webMcp?: WebMcpOptions;
  /** Generate the OpenAPI 3.1 document module in openapi.ts (default: false). */
  generateOpenApi?: boolean;
  /** OpenAPI document metadata and explicitly configured security schemes. */
  openApi?: OpenApiOptions;
  /** Generate typed permissions registry in permissions.ts (default: false). */
  generatePermissions?: boolean;
  /** Emit deterministic trust-axioms.manifest.json recording user axioms and catalog proofs (default: false). */
  generateTrustAxioms?: boolean;
  /** Generate Terminus-style static health check manifest in health.ts (default: false). */
  generateHealth?: boolean;
  /** Compile zero-reflection PII redactors into pii.ts. */
  piiRedactors?: readonly PiiRedactorSpec[];
  /** Compile zero-reflection precondition/postcondition contract validators into contracts.ts. */
  contracts?: readonly ContractValidatorSpec[];
  /** Declarative Storage bucket RLS/upload contracts (`SC4047`, `generated/storage-buckets.ts`). */
  storageBuckets?: readonly StorageBucketContractSpec[];
  /** Compile-time read-cache tag closure options (`SC4045`). */
  cacheGovernance?: CacheGovernanceOptions;
  /** Compile-time queue / ZModel `@@outbox` topology options (`SC4048`, `SC4049`). */
  queueGovernance?: QueueGovernanceOptions;
  /** Declarative Rust `image-gateway` transform & watermark presets (`SC4050`, `generated/image-presets.ts`). */
  imagePresets?: readonly ImagePresetSpec[];
  /** Platform toolchain compatibility matrix requirements (`SC4058`). */
  platformRequirements?: PlatformRequirementsConfig;
  /** Optional override of detected runtime toolchain versions for deterministic matrix checks (`SC4058`). */
  platformActuals?: PlatformRuntimeActuals;
  /** Prune unused root providers from compiled output (Angular Ivy AOT tree-shaking). */
  treeShakeUnusedProviders?: boolean;
  /** Incremental dependency graph cache. */
  cache?: DependencyGraphCache;
  /**
   * Changed source paths supplied by the watch/incremental driver.
   * This is an implementation hint and does not change the public graph shape.
   */
  changedPaths?: string[];
  /** Type-safety gates for generated artifacts and production source. */
  typeSafety?: TypeSafetyOptions;
  /** Compile-time Effect governance for routes and command handlers. */
  effect?: EffectCompilerOptions;
  /** Progressive governance tier (`starter` | `standard` | `enterprise`). */
  governance?: GovernanceProfileName;
  /** Compile-time anti-spaghetti architecture rules. */
  architectureRules?: readonly ArchitectureRule[];
  /** Slice hygiene and dead-command budgets. */
  hygiene?: SliceHygieneOptions;
  /** Compile-time default static aspects woven outermost per operation boundary. */
  defaultAspects?: DefaultAspectsConfig;
  /** Compile-time declarative static aspect policies woven between defaultAspects and explicit aspects. */
  aspectPolicies?: readonly AspectPolicyConfig[];
  /** Compile-time topological ordering (before/after) and target eligibility rules keyed by aspect name. */
  aspectRules?: AspectRulesMap;
  /** Unified Metalama-style compile-time Fabrics combining architecture verification and static aspect weaving. */
  fabrics?: readonly FabricConfig[];
  /** Emit error-level SC4038 instead of warn when explicit decorator aspects violate topological ordering. */
  strictExplicitAspectOrder?: boolean;
  /** Emit authoritative @Command client contracts and 4-state scope runner in commands.ts. */
  generateCommandContracts?: boolean;
  /** Emit FK-topologically-ordered fixture builders and SQL graph seeders in factories.ts. */
  generateFactories?: boolean;
  /** Emit svadmin-compatible UI resource and form metadata in ui-catalog.ts. */
  generateUiCatalog?: boolean;
  /** Emit PGlite multi-role RLS matrix expectations and runner in rls-matrix.ts. */
  generateRlsMatrixTests?: boolean;
  /** Emit compact (<4KB) AI Vibecoding navigation digest in .supacloud/ai-digest.md. */
  generateAiDigest?: boolean;
  /** Emit deterministic .mlsym-style aspect provenance index in .supacloud/aspects.introspection.json. */
  generateAspectIntrospection?: boolean;
  /** Emit finite state machine transition guards in fsm.ts. */
  generateFsm?: boolean;
  /** Emit typed pgvector + FTS RRF hybrid search client in hybrid-search.ts. */
  generateHybridSearch?: boolean;
  /** Emit multi-tenant development personas in dev-personas.ts. */
  generateDevPersonas?: boolean;
  /** Maintain .supacloud/contract-snapshot.json for breaking schema/contract detection. */
  generateContractSnapshot?: boolean;
  /** Emit typed route/command CacheTag registry in cache-tags.ts. */
  generateCacheTags?: boolean;
  /** Emit @supacloud/query Realtime invalidation & offline outbox bridge in queries.ts. */
  generateQueryBridge?: boolean;
  /** Emit CloudEvents 1.0 outbox schemas in events.schema.ts. */
  generateOutboxEvents?: boolean;
  /** Emit @supacloud/approval XState-compatible approval definitions in approvals.ts. */
  generateApprovals?: boolean;
  /** Emit HTTP route & @Command Idempotency-Key smoke runner in api-smoke.ts. */
  generateApiSmoke?: boolean;
  /** Emit zh-CN / en-US bilingual i18n dictionary in i18n.ts. */
  generateI18n?: boolean;
  /** Emit PII-redacted Office Excel/Word contracts in office-contracts.ts. */
  generateOfficeContracts?: boolean;
  /** Emit zero-eval monomorphic SQL row and ordinal tuple mappers in sql-mappers.ts from the ZModel data catalog. */
  generateSqlRowMappers?: boolean;
  /** Embed static TypeBox Code() route validators into application.ts (default: true). */
  generateRouteValidators?: boolean;
  /** Embed static HTTP params/query coercing decoders into application.ts (default: true). */
  generateRouteDecoders?: boolean;
  /** Embed single-pass JSON response serializers into application.ts (default: true). */
  generateResponseSerializers?: boolean;
  /** Emit standalone generated/validators.ts module (default: false). */
  generateValidators?: boolean;
  /**
   * .NET `<PublishAot>`-style project contract toggle:
   * - `false` (default): `"compatible"` profile — runs Stage-1 monomorphic AOT codegen while permitting per-route zero-eval `Value.Check` fallback warnings (`SC4102`) for JSC FTL JIT execution.
   * - `"compatible"`: `"aot-compatible"` Hybrid Native AOT profile — targets `--compile --aot --disallow-code-generation-from-strings=strict` with `bundle/index.aot.ts` emission while keeping zero-eval `Value.Check` fallback branches alive (`pureAot: false`) and downgrading soft slow-path dependencies in `SC4108` to warnings.
   * - `true`: `"strict"` Native AOT profile — enforces `requireStaticAot: true`, `omitRuntimeSchemas: true`, and `pureAot: true` (`__SUPACLOUD_PURE_AOT__=true` Feature Switch + `bundle/index.aot.ts` emission) at build/check time while keeping local `dev` on fast Bun JIT.
   */
  publishAot?: PublishAotSetting;
  /** Controlled pure `bun-native` AOT governance tier (`"compatible"` default, `"aot-compatible"` Hybrid Native AOT, `"strict"` Native AOT contract). */
  aotProfile?: AotGovernanceProfile;
  /** Inject `--define __SUPACLOUD_PURE_AOT__=true` during Stage-1 delivery bundling to tree-shake runtime TypeBox `Value.Check`/`Value.Clean` fallbacks (enabled automatically when `publishAot === true` or `aotProfile === "strict"`). */
  pureAot?: boolean;
  /** Omit statically covered runtime TypeBox schema imports from generated/application.ts (default: true). */
  omitRuntimeSchemas?: boolean;
  /** Emit warn-level aot-schema-fallback diagnostics when declared schemas cannot be statically compiled. */
  warnOnAotFallback?: boolean;
  /** Emit error-level aot-schema-fallback diagnostics when declared schemas cannot be statically compiled. */
  requireStaticAot?: boolean;
  /** Third-party dependency AOT compatibility policy (`SC4108`, Roslyn `IL3050` equivalent). */
  aotDependencies?: AotDependencyPolicyConfig;
}

export interface EffectCompilerOptions {
  /** Require every discovered route to declare an Effect contract. */
  requireRouteEffects?: boolean;
  /** Require explicit public mappings for Effect failures. */
  requireErrorMappings?: boolean;
  /** Require an explicit dependency list for Effect environments. */
  requireDependencies?: boolean;
  /** Reject unknown/any failures and require a tagged failure union. */
  requireTaggedErrorTypes?: boolean;
  /** Require effect.dependencies to exactly match the Effect environment type. */
  requireExactDependencyTypes?: boolean;
  /** Require a timeout whenever the route declares Effect dependencies. */
  requireTimeoutForDependencies?: boolean;
  /** Reject direct Effect.run* calls inside governed route handlers. */
  forbidDirectRuntimeExecution?: boolean;
  /** Reject direct throw statements inside governed route handlers. */
  forbidDirectThrows?: boolean;
  /** Require every route that declares an Effect contract to write an explicit retry policy. */
  requireRetryPolicy?: boolean;
  /**
   * Materialize an omitted retry policy when requireRetryPolicy is disabled.
   * The only project-level default is "none"; "explicit" stays route-local.
   */
  defaultRetry?: "none";
}

export interface GraphqlOptions {
  // Database First is the sole server-schema model, not a selectable configuration mode.
  /** Additionally emit standard TypedDocumentNode artifacts for GraphQL ecosystem clients. */
  typedDocuments?: boolean;
  /** Explicitly allow GraphQL mutations in generated documents. Defaults to false. */
  mutations?: boolean;
  /** Exported role-scoped database snapshot (.graphql/.gql/.json), never authored SDL or executable code.
   * Relative to rootDir for the programmatic API. Offline compilation does not attest its origin. */
  schema: string;
  /** Query/fragment globs relative to rootDir. Defaults to all .graphql and .gql files. */
  documents?: readonly string[];
  /** Explicit wire types for custom scalars. Unmapped scalars remain unknown. */
  scalars?: Record<string, string | { input: string; output: string }>;
}

export interface OpenApiServer {
  url: string;
  description?: string;
}

export type OpenApiSecurityScheme =
  | {
      type: "apiKey";
      name: string;
      in: "header" | "query" | "cookie";
      description?: string;
    }
  | {
      type: "http";
      scheme: string;
      bearerFormat?: string;
      description?: string;
    }
  | {
      type: "oauth2";
      flows: Record<string, unknown>;
      description?: string;
    }
  | {
      type: "openIdConnect";
      openIdConnectUrl: string;
      description?: string;
    };

export interface WebMcpOptions {
  /**
   * Route selection policy for generated/webmcp.ts:
   * - `"opt-in"` (default): only routes declaring `data: { mcp: ... }` or `data: { webmcp: ... }`.
   * - `"all-governed"`: all non-streaming routes with declared schemas unless `data.mcp === false` or `data.webmcp === false`.
   */
  readonly expose?: "opt-in" | "all-governed";
  /** Optional prefix prepended to generated WebMCP tool names (e.g. `"crm"`). */
  readonly toolPrefix?: string;
}

export interface OpenApiOptions {
  /** Attach sanitized compile-time AOT & streaming event trust summaries under `x-supacloud.aot` (default: false). */
  includeAotMetadata?: boolean;
  title?: string;
  version?: string;
  description?: string;
  servers?: readonly OpenApiServer[];
  securitySchemes?: Record<string, OpenApiSecurityScheme>;
}

export interface GraphqlContractSummary {
  schema: string;
  schemaHash?: string;
  /** SHA-256 with physical CRLF/CR normalized to LF; not an integrity or semantic digest. */
  schemaNormalizedHash?: string;
  /** Generated operation capability; omitted by older consumers and query-only by default. */
  mode?: "query-only" | "query-mutation";
  documents: string[];
  operations: Array<{ name: string; file: string; line: number; tables?: readonly string[] }>;
}

export interface TypeSafetyOptions {
  /** Additional relative glob patterns excluded from the production-source scan. */
  exclude?: readonly string[];
  /** Explicitly approved alternatives to the default client/stream libraries. */
  allowAlternativeLibraries?: readonly string[];
}

export interface DatabaseGovernanceOptions {
  /** Off for existing callers; check validates sources offline, enforce also checks SQL and Catalog. */
  mode: "off" | "check" | "enforce";
  /**
   * Opt-in operation ownership assistance. off keeps existing behavior, assist reports
   * warnings for undeclared/ambiguous table operations, enforce turns unresolved or
   * ambiguous ownership into errors. High-confidence evidence and declarations pass.
   */
  ownership?: "off" | "assist" | "enforce";
  /** Relative to the configuration directory, or rootDir for programmatic callers. */
  projectRoot?: string;
  /** Project-relative module file exporting defineDatabaseModule(...) results. */
  moduleFile?: string;
  /** Explicit URL for platform-internal/local integration callers. */
  databaseUrl?: string;
  /** Schemas included in the live Catalog query. */
  schemas?: readonly string[];
  /**
   * Override how `database-catalog-*` drift warnings behave under `strict` mode.
   * `"warn"` keeps catalog drift warnings non-blocking even when `strict: true`;
   * `"error"` escalates them even when `strict: false`. Omitted follows `strict`.
   */
  catalogWarnings?: "warn" | "error";
  /** Optional offline gate connecting named RPC capabilities to maintained artifacts. */
  rpcBoundary?: {
    /** JSON registry produced by application or database code generation. */
    registry?: string;
    /** Generated or exported RPC catalog JSON. */
    catalog?: string;
  };
}

export interface ModuleBoundaryRule {
  /** Source module tag pattern or tag (for example, 'type:ui', 'scope:case', or '*'). */
  sourceTag: string;
  /** Tags allowed for modules imported by the source module. */
  onlyDependOnLibsWithTags?: readonly string[];
  /** Tags forbidden for modules imported by the source module. */
  bannedDependenciesWithTags?: readonly string[];
}

/** Names of built-in module boundary presets. */
export type ModuleBoundaryPresetName =
  | "modular-monolith"
  | "feature-slices"
  | "vertical-slices"
  | "angular-enterprise"
  | "angular"
  | "clean-architecture"
  | "domain-driven";

export interface ModuleBoundaryProfile {
  name: ModuleBoundaryPresetName;
  description: string;
  rules: ModuleBoundaryRule[];
}

export interface ValidateOptions {
  strict?: boolean;
  /** Reject route shapes that cannot coexist in an OpenAPI document. */
  generateOpenApi?: boolean;
  /** Validate flattened WebMCP input schemas across exposed routes. */
  generateWebMcp?: boolean;
  /** WebMCP exposure configuration used during validation. */
  webMcp?: WebMcpOptions;
  /** Compile-time contract validator specs projected during WebMCP validation. */
  contracts?: readonly ContractValidatorSpec[];
  /** Require every HTTP route to declare an effective permission (route or governed command). */
  requireRoutePermissions?: boolean;
  /** Explicit permission syntax governance (`syntax: "colon"`, enforcing `resource:action` via `SC4032`). */
  permissions?: PermissionGovernanceOptions;
  moduleBoundaryPreset?: ModuleBoundaryPresetName;
  moduleBoundaries?: readonly ModuleBoundaryRule[];
  /** Allow routes to bind directly to @Command (defaults to true). */
  allowRouteCommandBindings?: boolean;
  /** Runtime Command executor capabilities used to validate declared governance metadata. */
  commandCapabilities?: CommandExecutionCapabilities;
  /** Disallow controllers from directly injecting DB clients. */
  disallowControllerDirectDb?: boolean;
  /** Detect modules declared in the project that are unreachable from any root module. */
  detectOrphanModules?: boolean;
  /** Declarative Storage bucket RLS/upload contracts (`SC4047`). */
  storageBuckets?: readonly StorageBucketContractSpec[];
  /** Compile-time read-cache tag closure options (`SC4045`). */
  cacheGovernance?: CacheGovernanceOptions;
  /** Compile-time queue / ZModel `@@outbox` topology options (`SC4048`, `SC4049`). */
  queueGovernance?: QueueGovernanceOptions;
  /** Declarative Rust `image-gateway` transform & watermark presets (`SC4050`). */
  imagePresets?: readonly ImagePresetSpec[];
  /** Platform toolchain compatibility matrix requirements (`SC4058`). */
  platformRequirements?: PlatformRequirementsConfig;
  /** Optional override of detected runtime toolchain versions for deterministic matrix checks (`SC4058`). */
  platformActuals?: PlatformRuntimeActuals;
  effect?: EffectCompilerOptions;
}

/** Runtime capabilities declared by the Command executor. */
export interface CommandExecutionCapabilities {
  /** Require named persistent adapters and explicit audit/idempotency declarations. */
  requirePersistentAdapters?: boolean;
  /** Explicit named adapters; declarations must also be tested against the database. */
  rpc?: Record<string, {
    audit?: boolean;
    idempotency?: boolean;
    reconcile?: boolean;
    transaction?: boolean;
    boundary?: "database" | "external";
  }>;
  /** Whether runtime permission checks are supported. */
  permission?: boolean;
  /** Whether runtime audit persistence is supported. */
  audit?: boolean;
  /** Whether idempotency receipts are supported. */
  idempotency?: boolean;
  /**
   * Transaction execution capability:
   * - true: full transaction boundaries are supported;
   * - 'rpc-only': application-level transactions are unavailable and multi-table writes must use one DB RPC (warn);
   * - false: transaction support is disabled (error).
   */
  transaction?: boolean | "rpc-only";
}

export interface CompileResult {
  diagnostics: Diagnostic[];
  graph: ApplicationGraph;
  written: string[];
  stats?: CompileStats;
}

export type CompilerIncrementalStage =
  | "zmodel-catalog"
  | "validators"
  | "public-contracts"
  | "permissions"
  | "application-di";

export interface CompileStats {
  cacheHit: boolean;
  changedFiles: string[];
  affectedModules: string[];
  reanalyzedModules?: string[];
  reusedModules?: string[];
  reusedStages?: CompilerIncrementalStage[];
  regeneratedStages?: CompilerIncrementalStage[];
  semanticHash?: string;
  contractStageHash?: string;
  timingsMs?: {
    readonly snapshotMs: number;
    readonly compileMs: number;
    readonly totalMs: number;
  };
  moduleCacheHitRatio?: number;
}

export interface CheckProjectResult {
  /** Whether generated artifacts exactly match the files on disk. */
  upToDate: boolean;
  /** Relative paths of missing or mismatched artifacts. */
  mismatches: string[];
  diagnostics: Diagnostic[];
  graph: ApplicationGraph;
}

export interface WatchEvent {
  type: "compile-start" | "compiled" | "compile-error";
  initial: boolean;
  durationMs: number;
  diagnostics: Diagnostic[];
  written: string[];
  stats?: CompileStats;
}

export interface WatchOptions extends CompileOptions {
  /** Debounce source changes before starting a compile (default: 100ms). */
  debounceMs?: number;
  onEvent?: (event: WatchEvent) => void;
}

export interface WatchHandle {
  /** Resolves after the initial compile has completed. */
  ready: Promise<WatchEvent>;
  close(): Promise<void>;
}

export interface CachedModuleEntry {
  module: ModuleNode;
  /** Direct handler declarations retained for inspection on cache hits. */
  handlerFiles?: string[];
  /** Statically extracted route schemas owned by this module's controllers and jobs. */
  routeSchemas?: Record<string, Record<string, unknown>>;
  /** Skip classification for route/job schemas owned by this module. */
  routeSchemaSkips?: Record<string, string>;
  /** Static return-type catalog provenance for routes owned by this module. */
  routeReturnProvenance?: Record<string, RouteReturnProvenanceNode>;
  /** Files owned by this module (normalized relative paths). */
  ownedFiles: string[];
  /** File hash mapping for owned files. */
  fileHashes: Record<string, string>;
  /** Diagnostics captured during this module's analysis. */
  diagnostics?: Diagnostic[];
}

export interface CachedFileAnalysisEntry {
  readonly hash: string;
  readonly forbidDirectRuntimeExecution: boolean;
  readonly diagnostics: Diagnostic[];
}

export interface CachedFileImportsEntry {
  readonly hash: string;
  /** Normalized project-relative paths of resolved local module imports. */
  readonly imports: string[];
  /** True when the file declares global/module augmentations or is a non-module script. */
  readonly isAmbientOrGlobal: boolean;
}

export interface CachedCommandBoundaryEntry {
  readonly closureHash: string;
  readonly signature: string;
  readonly diagnostics: Diagnostic[];
}

export interface CachedProductionSafetyEntry {
  readonly configHash: string;
  readonly closureHash: string;
  readonly diagnostics: Diagnostic[];
}

export interface CachedGeneratedArtifactSafetyEntry {
  readonly hash: string;
  readonly strict: boolean;
  readonly diagnostics: Diagnostic[];
}

export interface CachedSqlCatalogLintEntry {
  readonly catalogHash: string;
  readonly contentHash: string;
  readonly diagnostics: Diagnostic[];
}

export interface CompilerStageCache {
  zmodel?: {
    readonly inputHash: string;
    readonly catalogHash: string;
    readonly catalog?: DataCatalogDocument;
    readonly zmodelSource?: string;
    readonly diagnostics: Diagnostic[];
  };
  databaseGovernance?: {
    readonly inputHash: string;
    readonly diagnostics: Diagnostic[];
  };
  rlsIndexLint?: {
    readonly inputHash: string;
    readonly diagnostics: Diagnostic[];
  };
  sqlCatalogLintByFile?: Map<string, CachedSqlCatalogLintEntry>;
  catalogArtifacts?: {
    readonly stageHash: string;
    readonly piiCode?: string;
    readonly modelsSchemaCode?: string;
    readonly txCode?: string;
    readonly factoriesCode?: string;
    readonly uiCatalogCode?: string;
    readonly rlsMatrixCode?: string;
    readonly fsmCode?: string;
    readonly hybridSearchCode?: string;
    readonly devPersonasCode?: string;
    readonly outboxEventsCode?: string;
    readonly approvalsCode?: string;
    readonly officeContractsCode?: string;
    readonly sqlMappersCode?: string;
    readonly contractSnapshotJson?: string;
  };
  validators?: {
    readonly stageHash: string;
    readonly compiled: CollectedCompiledRouteValidators;
  };
  publicContracts?: {
    readonly stageHash: string;
    readonly contractsManifestJson: string;
    readonly trustAxiomsManifestJson?: string;
    readonly clientCode?: string;
    readonly webMcpCode?: string;
    readonly openApiCode?: string;
    readonly llmsTxt?: string;
    readonly modelContextManifestJson?: string;
    readonly commandsCode?: string;
    readonly cacheTagsCode?: string;
    readonly apiSmokeCode?: string;
  };
  permissions?: {
    readonly stageHash: string;
    readonly permissionsCode?: string;
    readonly permissionsManifestJson?: string;
  };
  application?: {
    readonly stageHash: string;
    readonly applicationCode: string;
    readonly manifestJson: string;
    readonly executionPlan: CompiledExecutionManifest;
    readonly healthCode?: string;
    readonly envCode?: string;
    readonly clientEnvCode?: string;
    readonly viteEnvDtsCode?: string;
    readonly featureManifestCode?: string;
    readonly slicesCode?: string;
    readonly queryBridgeCode?: string;
    readonly i18nCode?: string;
    readonly aiDigestMarkdown?: string;
    readonly aspectIntrospectionJson?: string;
  };
  lastStageStats?: {
    readonly reusedStages: CompilerIncrementalStage[];
    readonly regeneratedStages: CompilerIncrementalStage[];
    readonly semanticHash: string;
    readonly contractStageHash: string;
  };
}

export interface DependencyGraphCache {
  /** Toolchain & codegen template environment salt binding this cache instance. */
  compilerEnvDigest?: string;
  /** Cached modules by module name. */
  modules: Map<string, CachedModuleEntry>;
  /** Global file hashes by relative file path. */
  fileHashes: Map<string, string>;
  /** Retained native TypeScript BuilderProgram session. */
  programSession?: IncrementalProgramSession;
  /** Retained module dependency graph tracking imports and reverse dependents. */
  dependencyGraph?: DependencyGraphIndex;
  /** Content hashes for generated artifacts, used by the incremental emitter. */
  generatedHashes?: Map<string, string>;
  /** Per-file single-file AST diagnostics (scanRuntimeDi & scanEffectRuntimeEscapes). */
  fileAnalysisByFile?: Map<string, CachedFileAnalysisEntry>;
  /** Per-file resolved local imports in the analysis program. */
  fileImportsByFile?: Map<string, CachedFileImportsEntry>;
  /** Per-file command boundary diagnostics keyed by transitive import closure + command boundary signature. */
  commandBoundaryByFile?: Map<string, CachedCommandBoundaryEntry>;
  /** Per-file resolved local imports in the strict production safety program. */
  strictFileImportsByFile?: Map<string, CachedFileImportsEntry>;
  /** Per-file production source type-safety diagnostics keyed by transitive import closure. */
  productionSafetyByFile?: Map<string, CachedProductionSafetyEntry>;
  /** Per-artifact generated type-safety diagnostics keyed by artifact content SHA-256. */
  generatedSafetyByFile?: Map<string, CachedGeneratedArtifactSafetyEntry>;
  /** Roslyn-style fine-grained semantic stage caches. */
  stageCache?: CompilerStageCache;
  lastStats?: {
    reusedModules: string[];
    reanalyzedModules: string[];
  };
}

export interface DependencyGraphIndex {
  getAffectedModules(changedFiles: string[]): string[];
}
