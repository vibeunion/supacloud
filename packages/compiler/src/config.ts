import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { assertGraphqlOptions } from "./graphql-options";
import { assertDatabaseGovernance } from "./database-governance";
import type { AotDependencyPolicyConfig } from "./aot-compat-lint";
import { parseDeliveryOptions, type DeliveryOptions } from "./delivery-schema";
import { antiSpaghettiRulesForGovernance, type ArchitectureRule, type EnvSchemaConfig } from "./architecture-governance";
import type { ContractValidatorSpec } from "./contract-codegen";
import { lowerFabricSyntaxPatterns, validateSyntaxPatternRuleObject, validateSyntaxPatternsArrayConfig } from "./syntax-pattern-governance";
import { collectModuleConsumers } from "./di-resolution";
import {
  validateCacheGovernanceConfig,
  type CacheGovernanceOptions,
  type CacheLockTimeoutMode,
  type CacheProfileContractSpec,
  type ImagePresetSpec,
  type QueueGovernanceOptions,
  type StorageBucketContractSpec,
} from "./infra-governance";
import { validateWave6ArchitectureRule } from "./internal-only-implement";
import { validatePlatformRequirementsConfig, type PlatformRequirementsConfig } from "./platform-requirements";
export type { CacheLockTimeoutMode, CacheProfileContractSpec };
import type {
  ApplicationGraph,
  AspectEligibilityConfig,
  AotGovernanceProfile,
  PublishAotSetting,
  AspectPolicyConfig,
  AspectPolicyMatchConfig,
  AspectRulesMap,
  AspectTargetContractConfig,
  CommandExecutionCapabilities,
  CompileOptions,
  DefaultAspectsConfig,
  FabricConfig,
  GovernanceProfileName,
  GraphqlOptions,
  ModuleBoundaryPresetName,
  NamingConventionsConfig,
  RouteAuth,
  RouteNode,
  SliceHygieneOptions,
  StaticAspectJsonValue,
  WebMcpOptions,
} from "./types";

type NamingConventionRuleConfig = {
  readonly target: "module" | "controller" | "command" | "job" | "query" | "provider" | "permission";
  readonly pattern?: string;
  readonly prefix?: string;
  readonly suffix?: string;
};

const isNamingConventionsObject = (value: unknown): value is NamingConventionsConfig =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isNamingConventionRuleList = (value: unknown): value is readonly NamingConventionRuleConfig[] =>
  Array.isArray(value);

export interface SupaCloudConfig {
  /** Local delivery configuration; does not authorize deployment. */
  delivery?: DeliveryOptions;
  /** Opt-in outside app init. Schema is configuration-relative; documents are root-relative. */
  graphql?: GraphqlOptions | false;
  root?: string;
  outDir?: string;
  include?: readonly string[];
  strict?: boolean;
  /** Escalate active SC9xxx deprecation warnings to errors immediately. */
  strictDeprecations?: boolean;
  requireRouteContracts?: boolean;
  /** Require every HTTP route to declare an effective permission (route or governed command). */
  requireRoutePermissions?: boolean;
  /** Explicit permission syntax governance; omitted preserves legacy mixed projects. */
  permissions?: NonNullable<CompileOptions["permissions"]>;
  generateClient?: boolean;
  standaloneClientTypes?: boolean;
  generateWebMcp?: boolean;
  webMcp?: WebMcpOptions;
  generateOpenApi?: boolean;
  openApi?: NonNullable<CompileOptions["openApi"]>;
  generatePermissions?: boolean;
  moduleBoundaryPreset?: ModuleBoundaryPresetName;
  moduleBoundaries?: NonNullable<CompileOptions["moduleBoundaries"]>;
  typeSafety?: NonNullable<CompileOptions["typeSafety"]>;
  databaseGovernance?: NonNullable<CompileOptions["databaseGovernance"]>;
  zmodel?: string;
  generateFeatureManifest?: boolean;
  generateCommandContracts?: boolean;
  generateFactories?: boolean;
  generateUiCatalog?: boolean;
  generateRlsMatrixTests?: boolean;
  generateAiDigest?: boolean;
  generateAspectIntrospection?: boolean;
  generateFsm?: boolean;
  generateHybridSearch?: boolean;
  generateDevPersonas?: boolean;
  generateContractSnapshot?: boolean;
  generateCacheTags?: boolean;
  generateQueryBridge?: boolean;
  generateOutboxEvents?: boolean;
  generateApprovals?: boolean;
  generateApiSmoke?: boolean;
  generateI18n?: boolean;
  generateOfficeContracts?: boolean;
  /** Emit zero-eval monomorphic SQL row and ordinal tuple mappers in sql-mappers.ts from the ZModel data catalog. */
  generateSqlRowMappers?: boolean;
  /**
   * .NET `<PublishAot>`-style project contract toggle:
   * - `false` (default): `"compatible"` profile (static AOT fast paths with warn-only `SC4102` fallback for JSC FTL JIT).
   * - `"compatible"`: `"aot-compatible"` Hybrid Native AOT profile (`--compile --aot` with `bundle/index.aot.ts`, preserving zero-eval `Value.Check` fallbacks with `pureAot: false`, gating hard runtime blockers as `SC4108` errors and soft slow-paths as warnings).
   * - `true`: `"strict"` Native AOT profile (`requireStaticAot: true`, `omitRuntimeSchemas: true`, `pureAot: true`).
   */
  publishAot?: PublishAotSetting;
  /** Controlled pure `bun-native` AOT governance tier (`"compatible"` default, `"aot-compatible"` Hybrid Native AOT, `"strict"` full Native AOT contract). */
  aotProfile?: AotGovernanceProfile;
  pureAot?: boolean;
  omitRuntimeSchemas?: boolean;
  generateRouteValidators?: boolean;
  generateRouteDecoders?: boolean;
  generateResponseSerializers?: boolean;
  generateValidators?: boolean;
  warnOnAotFallback?: boolean;
  requireStaticAot?: boolean;
  /** Third-party dependency AOT compatibility policy (`SC4108`, Roslyn `IL3050` equivalent). */
  aotDependencies?: AotDependencyPolicyConfig;
  allowRouteCommandBindings?: boolean;
  disallowControllerDirectDb?: boolean;
  detectOrphanModules?: boolean;
  effect?: NonNullable<CompileOptions["effect"]>;
  commandCapabilities?: CommandExecutionCapabilities;
  treeShakeUnusedProviders?: boolean;
  /** Progressive governance tier (`starter` | `standard` | `enterprise`). */
  governance?: GovernanceProfileName;
  architectureRules?: readonly ArchitectureRule[];
  envSchema?: EnvSchemaConfig;
  hygiene?: SliceHygieneOptions;
  defaultAspects?: DefaultAspectsConfig;
  aspectPolicies?: readonly AspectPolicyConfig[];
  aspectRules?: AspectRulesMap;
  fabrics?: readonly FabricConfig[];
  strictExplicitAspectOrder?: boolean;
  contracts?: readonly ContractValidatorSpec[];
  storageBuckets?: readonly StorageBucketContractSpec[];
  cacheGovernance?: CacheGovernanceOptions;
  queueGovernance?: QueueGovernanceOptions;
  imagePresets?: readonly ImagePresetSpec[];
  platformRequirements?: PlatformRequirementsConfig;
}

export const DEFAULT_SUPACLOUD_CONFIG: Required<Omit<
  SupaCloudConfig,
  "include" | "moduleBoundaryPreset" | "moduleBoundaries" | "typeSafety" | "delivery"
  | "allowRouteCommandBindings" | "openApi" | "effect" | "architectureRules" | "envSchema"
  | "zmodel" | "generateFeatureManifest" | "generateCommandContracts" | "generateFactories"
  | "generateUiCatalog" | "generateRlsMatrixTests" | "generateAiDigest" | "generateAspectIntrospection"
  | "generateFsm" | "generateHybridSearch" | "generateDevPersonas" | "generateContractSnapshot"
  | "generateCacheTags" | "generateQueryBridge" | "generateOutboxEvents" | "generateApprovals"
  | "generateApiSmoke" | "generateI18n" | "generateOfficeContracts" | "generateSqlRowMappers"
  | "publishAot" | "aotProfile" | "pureAot" | "omitRuntimeSchemas" | "generateRouteValidators" | "generateRouteDecoders" | "generateResponseSerializers" | "generateValidators"
  | "warnOnAotFallback" | "requireStaticAot" | "aotDependencies"
  | "standaloneClientTypes" | "generateWebMcp" | "webMcp"
  | "governance" | "hygiene" | "defaultAspects" | "aspectPolicies" | "aspectRules" | "fabrics" | "strictExplicitAspectOrder" | "contracts" | "storageBuckets" | "cacheGovernance" | "queueGovernance" | "imagePresets" | "platformRequirements" | "permissions" | "strictDeprecations"
>> & {
  include: string[];
  moduleBoundaryPreset: ModuleBoundaryPresetName;
  effect: NonNullable<CompileOptions["effect"]>;
} = {
  databaseGovernance: { mode: "off" },
  graphql: false,
  root: "src",
  outDir: "generated",
  include: ["**/*.module.ts", "**/*.ts"],
  strict: true,
  requireRouteContracts: true,
  requireRoutePermissions: false,
  generateClient: true,
  generateOpenApi: true,
  generatePermissions: true,
  treeShakeUnusedProviders: true,
  disallowControllerDirectDb: true,
  detectOrphanModules: true,
  commandCapabilities: {
    requirePersistentAdapters: true,
    permission: true,
    audit: true,
    idempotency: true,
    transaction: true,
  },
  moduleBoundaryPreset: "modular-monolith",
  effect: {
    requireRouteEffects: true,
    requireErrorMappings: true,
    requireDependencies: true,
    requireTaggedErrorTypes: true,
    requireExactDependencyTypes: true,
    requireTimeoutForDependencies: true,
    forbidDirectRuntimeExecution: true,
    forbidDirectThrows: true,
    requireRetryPolicy: true,
    defaultRetry: "none",
  },
};

export interface GovernanceProfileDefaults {
  readonly strict: boolean;
  readonly moduleBoundaryPreset: ModuleBoundaryPresetName;
  readonly effect: NonNullable<CompileOptions["effect"]>;
  readonly databaseGovernance?: NonNullable<CompileOptions["databaseGovernance"]>;
  readonly architectureRules: ArchitectureRule[];
  readonly hygiene: Required<SliceHygieneOptions>;
}

export const GOVERNANCE_PROFILES: Readonly<Record<GovernanceProfileName, GovernanceProfileDefaults>> = {
  starter: {
    strict: true,
    moduleBoundaryPreset: "modular-monolith",
    effect: {
      ...DEFAULT_SUPACLOUD_CONFIG.effect,
      requireRouteEffects: false,
    },
    architectureRules: antiSpaghettiRulesForGovernance("starter"),
    hygiene: {
      enabled: true,
      severity: "warn",
      maxFileLines: 450,
      maxMethodLines: 120,
      detectDeadCommands: true,
    },
  },
  standard: {
    strict: true,
    moduleBoundaryPreset: "modular-monolith",
    effect: { ...DEFAULT_SUPACLOUD_CONFIG.effect },
    architectureRules: antiSpaghettiRulesForGovernance("standard"),
    hygiene: {
      enabled: true,
      severity: "warn",
      maxFileLines: 400,
      maxMethodLines: 100,
      detectDeadCommands: true,
    },
  },
  enterprise: {
    strict: true,
    moduleBoundaryPreset: "modular-monolith",
    databaseGovernance: { mode: "check", ownership: "enforce" },
    effect: { ...DEFAULT_SUPACLOUD_CONFIG.effect },
    architectureRules: antiSpaghettiRulesForGovernance("enterprise"),
    hygiene: {
      enabled: true,
      severity: "error",
      maxFileLines: 350,
      maxMethodLines: 80,
      detectDeadCommands: true,
    },
  },
};

export interface AotGovernanceProfileDefaults {
  readonly profile: AotGovernanceProfile;
  readonly warnOnAotFallback: boolean;
  readonly requireStaticAot: boolean;
  readonly omitRuntimeSchemas: boolean;
  readonly pureAot: boolean;
  readonly generateRouteValidators?: true;
  readonly generateRouteDecoders?: true;
  readonly generateResponseSerializers?: true;
}

export const AOT_GOVERNANCE_PROFILES: Readonly<Record<AotGovernanceProfile, AotGovernanceProfileDefaults>> = Object.freeze({
  compatible: Object.freeze({
    profile: "compatible",
    warnOnAotFallback: true,
    requireStaticAot: false,
    omitRuntimeSchemas: true,
    pureAot: false,
  }),
  "aot-compatible": Object.freeze({
    profile: "aot-compatible",
    warnOnAotFallback: true,
    requireStaticAot: false,
    omitRuntimeSchemas: true,
    pureAot: false,
    generateRouteValidators: true,
    generateRouteDecoders: true,
    generateResponseSerializers: true,
  }),
  strict: Object.freeze({
    profile: "strict",
    warnOnAotFallback: true,
    requireStaticAot: true,
    omitRuntimeSchemas: true,
    pureAot: true,
    generateRouteValidators: true,
    generateRouteDecoders: true,
    generateResponseSerializers: true,
  }),
});

export function resolveAotGovernanceProfile(profile: AotGovernanceProfile): AotGovernanceProfileDefaults {
  if (
    profile !== "compatible"
    && profile !== "aot-compatible"
    && profile !== "strict"
  ) {
    throw new Error(`Unsupported aotProfile: ${String(profile)}. Expected "compatible" | "aot-compatible" | "strict".`);
  }
  return { ...AOT_GOVERNANCE_PROFILES[profile] };
}

export function resolveEffectiveAotGovernanceProfile(input: {
  readonly publishAot?: PublishAotSetting | undefined;
  readonly aotProfile?: AotGovernanceProfile | undefined;
}): AotGovernanceProfile | undefined {
  if (
    input.publishAot === true
    && (input.aotProfile === "compatible" || input.aotProfile === "aot-compatible")
  ) {
    throw new Error(`publishAot: true conflicts with aotProfile "${input.aotProfile}"; expected "strict" or omit aotProfile.`);
  }
  if (
    input.publishAot === false
    && (input.aotProfile === "strict" || input.aotProfile === "aot-compatible")
  ) {
    throw new Error(`publishAot: false conflicts with aotProfile "${input.aotProfile}".`);
  }
  if (
    input.publishAot === "compatible"
    && (input.aotProfile === "strict" || input.aotProfile === "compatible")
  ) {
    throw new Error(`publishAot: "compatible" conflicts with aotProfile "${input.aotProfile}"; expected "aot-compatible" or omit aotProfile.`);
  }
  if (input.aotProfile !== undefined) return input.aotProfile;
  if (input.publishAot === true) return "strict";
  if (input.publishAot === "compatible") return "aot-compatible";
  if (input.publishAot === false) return "compatible";
  return undefined;
}

export function resolveGovernanceProfile(profile: GovernanceProfileName): GovernanceProfileDefaults {
  const entry = GOVERNANCE_PROFILES[profile];
  if (!entry) {
    throw new Error(`Unsupported governance profile: ${String(profile)}. Expected starter | standard | enterprise.`);
  }
  return {
    ...entry,
    effect: { ...entry.effect },
    ...(entry.databaseGovernance ? { databaseGovernance: { ...entry.databaseGovernance } } : {}),
    architectureRules: entry.architectureRules.map((rule) => ({ ...rule })),
    hygiene: { ...entry.hygiene },
  };
}

function intersectOptionalArrays<T>(a: readonly T[] | undefined, b: readonly T[] | undefined): T[] | undefined {
  if (a !== undefined && b !== undefined) {
    return a.filter((item) => b.includes(item));
  }
  if (b !== undefined) return [...b];
  if (a !== undefined) return [...a];
  return undefined;
}

function unionOptionalArrays<T>(a: readonly T[] | undefined, b: readonly T[] | undefined): T[] | undefined {
  if (a === undefined && b === undefined) return undefined;
  return [...new Set([...(a ?? []), ...(b ?? [])])];
}

function intersectOptionalPrefixes(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): string[] | undefined {
  if (a !== undefined && b !== undefined) {
    const out = new Set<string>();
    for (const pa of a) {
      for (const pb of b) {
        if (pb.startsWith(pa)) out.add(pb);
        else if (pa.startsWith(pb)) out.add(pa);
      }
    }
    return [...out];
  }
  if (b !== undefined) return [...b];
  if (a !== undefined) return [...a];
  return undefined;
}

/**
 * Deterministically lowers unified Metalama-style `FabricConfig[]` (`match -> verify + weave`)
 * into static `ArchitectureRule[]` and `AspectPolicyConfig[]` (tagged with `fabricId`).
 */
export function lowerFabricsConfig(fabrics: readonly FabricConfig[]): {
  readonly architectureRules: ArchitectureRule[];
  readonly aspectPolicies: AspectPolicyConfig[];
} {
  const architectureRules: ArchitectureRule[] = [];
  const aspectPolicies: AspectPolicyConfig[] = [];

  for (const fabric of fabrics) {
    const fabricId = fabric.id.trim();
    const matchMode = fabric.match?.matchMode;
    const modules = fabric.match?.modules ? [...fabric.match.modules] : undefined;
    const excludeModules = fabric.match?.excludeModules ? [...fabric.match.excludeModules] : undefined;
    const tags = fabric.match?.tags ? [...fabric.match.tags] : undefined;
    const excludeTags = fabric.match?.excludeTags ? [...fabric.match.excludeTags] : undefined;

    if (fabric.verify) {
      const severity = fabric.verify.severity ?? "error";
      for (const [idx, pattern] of (fabric.verify.forbidImports ?? []).entries()) {
        architectureRules.push({
          id: `fabric:${fabricId}:forbid-import:${idx}`,
          kind: "forbid-import",
          ...(modules ? { fromModules: modules } : {}),
          ...(tags ? { matchTags: tags } : {}),
          forbidPattern: pattern,
          severity,
        });
      }
      if (
        fabric.verify.onlyDependOnModules !== undefined
        || fabric.verify.forbidDependOnModules !== undefined
        || fabric.verify.onlyDependOnModulesWithTags !== undefined
        || fabric.verify.forbidDependOnModulesWithTags !== undefined
      ) {
        architectureRules.push({
          id: `fabric:${fabricId}:module-dependency`,
          kind: "module-dependency",
          ...(modules ? { fromModules: modules } : {}),
          ...(tags ? { matchTags: tags } : {}),
          ...(fabric.verify.onlyDependOnModules !== undefined
            ? { onlyDependOnModules: [...fabric.verify.onlyDependOnModules] }
            : {}),
          ...(fabric.verify.forbidDependOnModules !== undefined
            ? { forbidDependOnModules: [...fabric.verify.forbidDependOnModules] }
            : {}),
          ...(fabric.verify.onlyDependOnModulesWithTags !== undefined
            ? { onlyDependOnModulesWithTags: [...fabric.verify.onlyDependOnModulesWithTags] }
            : {}),
          ...(fabric.verify.forbidDependOnModulesWithTags !== undefined
            ? { forbidDependOnModulesWithTags: [...fabric.verify.forbidDependOnModulesWithTags] }
            : {}),
          severity,
        });
      }
      if (fabric.verify.requireCommandGovernance) {
        const rcg = fabric.verify.requireCommandGovernance;
        architectureRules.push({
          id: `fabric:${fabricId}:require-command-governance`,
          kind: "require-command-governance",
          ...(modules ? { modules } : {}),
          ...(tags ? { matchTags: tags } : {}),
          ...(rcg.requirePermission !== undefined ? { requirePermission: rcg.requirePermission } : {}),
          ...(rcg.requireAudit !== undefined ? { requireAudit: rcg.requireAudit } : {}),
          ...(rcg.requireIdempotency !== undefined ? { requireIdempotency: rcg.requireIdempotency } : {}),
          ...(rcg.requireAspects !== undefined ? { requireAspects: [...rcg.requireAspects] } : {}),
          severity,
        });
      }
      const fabricNamingConventions = fabric.verify.namingConventions;
      if (isNamingConventionsObject(fabricNamingConventions)) {
        architectureRules.push({
          id: `fabric:${fabricId}:require-naming-convention`,
          kind: "require-naming-convention",
          ...(modules ? { modules } : {}),
          ...(tags ? { matchTags: tags } : {}),
          namingConventions: { ...fabricNamingConventions },
          severity,
        });
      }
      if (fabric.verify.forbidControllerWriteSql) {
        architectureRules.push({
          id: `fabric:${fabricId}:forbid-controller-write-sql`,
          kind: "forbid-controller-write-sql",
          ...(modules ? { modules } : {}),
          ...(tags ? { matchTags: tags } : {}),
          severity,
        });
      }
      if (fabric.verify.forbidUnguardedMutationRoute) {
        architectureRules.push({
          id: `fabric:${fabricId}:forbid-unguarded-mutation-route`,
          kind: "forbid-unguarded-mutation-route",
          ...(modules ? { modules } : {}),
          ...(tags ? { matchTags: tags } : {}),
          severity,
        });
      }
      if (fabric.verify.forbidSyncHeavyMedia) {
        architectureRules.push({
          id: `fabric:${fabricId}:forbid-sync-heavy-media`,
          kind: "forbid-sync-heavy-media",
          ...(modules ? { modules } : {}),
          ...(tags ? { matchTags: tags } : {}),
          severity,
        });
      }
      if (fabric.verify.forbidLegacyAotPackages) {
        architectureRules.push({
          id: `fabric:${fabricId}:forbid-legacy-aot-packages`,
          kind: "forbid-legacy-aot-packages",
          ...(modules ? { modules } : {}),
          ...(tags ? { matchTags: tags } : {}),
          severity,
        });
      }
      if (fabric.verify.requireMonomorphicAotShapes) {
        architectureRules.push({
          id: `fabric:${fabricId}:require-monomorphic-aot-shapes`,
          kind: "require-monomorphic-aot-shapes",
          ...(modules ? { modules } : {}),
          ...(tags ? { matchTags: tags } : {}),
          severity,
        });
      }
      if (fabric.verify.codeMetrics) {
        architectureRules.push({
          id: `fabric:${fabricId}:code-metrics`,
          kind: "code-metrics",
          ...(modules ? { modules } : {}),
          ...(tags ? { matchTags: tags } : {}),
          thresholds: { ...fabric.verify.codeMetrics },
          severity,
        });
      }
      if (fabric.verify.requireQueueGovernance) {
        const rqg = fabric.verify.requireQueueGovernance === true ? {} : fabric.verify.requireQueueGovernance;
        architectureRules.push({
          id: `fabric:${fabricId}:require-queue-governance`,
          kind: "require-queue-governance",
          ...(modules ? { modules } : {}),
          ...(tags ? { matchTags: tags } : {}),
          ...(rqg.requireIdempotency !== undefined ? { requireIdempotency: rqg.requireIdempotency } : {}),
          ...(rqg.requireTimeout !== undefined ? { requireTimeout: rqg.requireTimeout } : {}),
          ...(rqg.requireRoles !== undefined ? { requireRoles: [...rqg.requireRoles] } : {}),
          severity,
        });
      }
      for (const [idx, roa] of (fabric.verify.requireOperationAspects ?? []).entries()) {
        architectureRules.push({
          id: `fabric:${fabricId}:require-operation-aspects:${idx}`,
          kind: "require-operation-aspects",
          ...(modules ? { modules } : {}),
          ...(tags ? { matchTags: tags } : {}),
          ...(roa.targets ? { targets: [...roa.targets] } : {}),
          ...(roa.methods ? { methods: [...roa.methods] } : {}),
          ...(roa.requireAspects ? { requireAspects: [...roa.requireAspects] } : {}),
          ...(roa.requireRoles ? { requireRoles: [...roa.requireRoles] } : {}),
          ...(roa.skipPublicRoutes !== undefined ? { skipPublicRoutes: roa.skipPublicRoutes } : {}),
          ...(roa.exemptCommandBoundRoutes !== undefined ? { exemptCommandBoundRoutes: roa.exemptCommandBoundRoutes } : {}),
          severity,
        });
      }
      if (fabric.verify.requireRebacGovernance) {
        const rrg = fabric.verify.requireRebacGovernance === true ? {} : fabric.verify.requireRebacGovernance;
        if (rrg.requireCommandPermission !== false) {
          architectureRules.push({
            id: `fabric:${fabricId}:rebac-commands`,
            kind: "require-command-governance",
            ...(modules ? { modules } : {}),
            ...(tags ? { matchTags: tags } : {}),
            requirePermission: true,
            severity,
          });
        }
        if (rrg.requireRouteAuthzAspect !== false) {
          architectureRules.push({
            id: `fabric:${fabricId}:rebac-routes`,
            kind: "require-operation-aspects",
            ...(modules ? { modules } : {}),
            ...(tags ? { matchTags: tags } : {}),
            targets: ["route"],
            ...(rrg.routeMethods && rrg.routeMethods.length > 0 ? { methods: [...rrg.routeMethods] } : {}),
            requireRoles: ["authz"],
            skipPublicRoutes: true,
            exemptCommandBoundRoutes: true,
            severity,
          });
        }
      }
      const namingConventionRules = fabric.verify.namingConventions;
      for (const [idx, nc] of (isNamingConventionRuleList(namingConventionRules) ? namingConventionRules : []).entries()) {
        architectureRules.push({
          id: `fabric:${fabricId}:naming-convention:${idx}`,
          kind: "naming-convention",
          target: nc.target,
          ...(modules ? { modules } : {}),
          ...(tags ? { matchTags: tags } : {}),
          ...(nc.pattern !== undefined ? { pattern: nc.pattern } : {}),
          ...(nc.prefix !== undefined ? { prefix: nc.prefix } : {}),
          ...(nc.suffix !== undefined ? { suffix: nc.suffix } : {}),
          severity,
        });
      }
      for (const [idx, ic] of (fabric.verify.requireImplementContracts ?? []).entries()) {
        architectureRules.push({
          id: `fabric:${fabricId}:implement-contract:${idx}`,
          kind: "implement-contract",
          target: ic.target,
          ...(modules ? { modules } : {}),
          ...(tags ? { matchTags: tags } : {}),
          ...(ic.classNamePattern !== undefined ? { classNamePattern: ic.classNamePattern } : {}),
          ...(ic.requireImplements !== undefined ? { requireImplements: [...ic.requireImplements] } : {}),
          ...(ic.requireExtends !== undefined ? { requireExtends: [...ic.requireExtends] } : {}),
          ...(ic.message !== undefined ? { message: ic.message } : {}),
          severity,
        });
      }
      architectureRules.push(...lowerFabricSyntaxPatterns(`fabric:${fabricId}`, fabric.verify.syntaxPatterns, { ...(modules ? { modules } : {}), ...(tags ? { matchTags: tags } : {}) }, severity));
    }

    for (const [wIdx, weave] of (fabric.weave ?? []).entries()) {
      const policyId = weave.id?.trim() || `${fabricId}#${wIdx}`;
      const matchGlob = (pattern: string, value: string): boolean => {
        if (!pattern.includes("*")) return pattern === value;
        const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*");
        return new RegExp(`^${escaped}$`).test(value);
      };
      const operations = weave.operations && fabric.match?.operations
        ? (matchMode === "glob"
          ? weave.operations.filter((op) => fabric.match!.operations!.some((pat) => matchGlob(pat, op)))
          : fabric.match.operations.filter((op) => weave.operations!.includes(op)))
        : (weave.operations ? [...weave.operations] : (fabric.match?.operations ? [...fabric.match.operations] : undefined));
      const excludeOperations = unionOptionalArrays(fabric.match?.excludeOperations, weave.excludeOperations);
      const implementsList = intersectOptionalArrays(fabric.match?.implements, weave.implements);
      const extendsClassesList = intersectOptionalArrays(fabric.match?.extendsClasses, weave.extendsClasses);
      const httpMethods = intersectOptionalArrays(fabric.match?.httpMethods, weave.httpMethods);
      const pathPrefixes = intersectOptionalPrefixes(fabric.match?.pathPrefixes, weave.pathPrefixes);
      const operationPrefixes = intersectOptionalPrefixes(fabric.match?.operationPrefixes, weave.operationPrefixes);
      const auth = intersectOptionalArrays(fabric.match?.auth, weave.auth);
      const transactional = weave.transactional ?? fabric.match?.transactional;
      const streaming = weave.streaming ?? fabric.match?.streaming;
      const hasAnyMatch =
        matchMode !== undefined
        || modules !== undefined
        || excludeModules !== undefined
        || tags !== undefined
        || excludeTags !== undefined
        || operations !== undefined
        || excludeOperations !== undefined
        || implementsList !== undefined
        || extendsClassesList !== undefined
        || httpMethods !== undefined
        || pathPrefixes !== undefined
        || operationPrefixes !== undefined
        || auth !== undefined
        || transactional !== undefined
        || streaming !== undefined;
      const match: AspectPolicyMatchConfig | undefined = hasAnyMatch
        ? {
            ...(matchMode !== undefined ? { matchMode } : {}),
            ...(modules !== undefined ? { modules } : {}),
            ...(excludeModules !== undefined ? { excludeModules } : {}),
            ...(tags !== undefined ? { tags } : {}),
            ...(excludeTags !== undefined ? { excludeTags } : {}),
            ...(operations !== undefined ? { operations } : {}),
            ...(excludeOperations !== undefined ? { excludeOperations } : {}),
            ...(implementsList !== undefined ? { implements: implementsList } : {}),
            ...(extendsClassesList !== undefined ? { extendsClasses: extendsClassesList } : {}),
            ...(httpMethods !== undefined ? { httpMethods } : {}),
            ...(pathPrefixes !== undefined ? { pathPrefixes } : {}),
            ...(operationPrefixes !== undefined ? { operationPrefixes } : {}),
            ...(auth !== undefined ? { auth } : {}),
            ...(transactional !== undefined ? { transactional } : {}),
            ...(streaming !== undefined ? { streaming } : {}),
          }
        : undefined;
      aspectPolicies.push({
        id: policyId,
        fabricId,
        target: weave.target,
        aspect: {
          name: weave.aspect.name,
          from: weave.aspect.from,
          ...(weave.aspect.args !== undefined ? { args: [...weave.aspect.args] } : {}),
        },
        ...(match !== undefined ? { match } : {}),
        ...(weave.ifEligible !== undefined ? { ifEligible: weave.ifEligible } : {}),
        ...(weave.before !== undefined ? { before: [...weave.before] } : {}),
        ...(weave.after !== undefined ? { after: [...weave.after] } : {}),
        ...(weave.eligibility !== undefined ? { eligibility: weave.eligibility } : {}),
        ...(weave.requires !== undefined
          ? {
              requires: weave.requires.map((r) => ({
                name: r.name,
                from: r.from,
                ...(r.args !== undefined ? { args: [...r.args] } : {}),
              })),
            }
          : {}),
        ...(weave.conflictsWith !== undefined ? { conflictsWith: [...weave.conflictsWith] } : {}),
        ...(weave.requireTargetContract !== undefined
          ? { requireTargetContract: weave.requireTargetContract }
          : {}),
      });
    }
  }

  return { architectureRules, aspectPolicies };
}

/**
 * Deterministically lowers colocated `@Module({ fabric })` / `defineModule({ fabric })` /
 * `defineFeatureSlice({ fabric })` declarations from `ApplicationGraph` into static
 * `ArchitectureRule[]` (honoring `verify.scope`: `"module"` vs `"module-and-importers"`)
 * and `AspectPolicyConfig[]` (tagged with `fabricId: "module:<mod.name>"`).
 */
export function lowerModuleFabricsFromGraph(graph: ApplicationGraph): {
  readonly architectureRules: ArchitectureRule[];
  readonly aspectPolicies: AspectPolicyConfig[];
} {
  const architectureRules: ArchitectureRule[] = [];
  const aspectPolicies: AspectPolicyConfig[] = [];

  for (const mod of graph.modules) {
    const fabric = mod.fabric;
    if (!fabric) continue;
    const fabricId = `module:${mod.name}`;

    if (fabric.verify) {
      const severity = fabric.verify.severity ?? "error";
      const verifyScope = fabric.verify.scope ?? "module";
      const verifyIncludeTransitive =
        fabric.verify.includeTransitive ?? (fabric.importers?.includeTransitive === true);
      const targetModules: string[] =
        verifyScope === "module" || verifyScope === "module-and-importers" ? [mod.name] : [];
      if (verifyScope === "importers" || verifyScope === "module-and-importers") {
        const consumers = collectModuleConsumers(graph, mod, {
          includeTransitive: verifyIncludeTransitive,
        });
        for (const edge of consumers) {
          if (
            edge.consumer.className !== "SupaCloudRootProviders"
            && !targetModules.includes(edge.consumer.name)
          ) {
            targetModules.push(edge.consumer.name);
          }
        }
      }
      if (targetModules.length > 0) {
        for (const [idx, pattern] of (fabric.verify.forbidImports ?? []).entries()) {
          architectureRules.push({
            id: `module-fabric:${mod.name}:forbid-import:${idx}`,
            kind: "forbid-import",
            fromModules: targetModules,
            forbidPattern: pattern,
            severity,
          });
        }
        if (
          fabric.verify.onlyDependOnModules !== undefined
          || fabric.verify.forbidDependOnModules !== undefined
          || fabric.verify.onlyDependOnModulesWithTags !== undefined
          || fabric.verify.forbidDependOnModulesWithTags !== undefined
        ) {
          architectureRules.push({
            id: `module-fabric:${mod.name}:module-dependency`,
            kind: "module-dependency",
            fromModules: targetModules,
            ...(fabric.verify.onlyDependOnModules !== undefined
              ? { onlyDependOnModules: [...fabric.verify.onlyDependOnModules] }
              : {}),
            ...(fabric.verify.forbidDependOnModules !== undefined
              ? { forbidDependOnModules: [...fabric.verify.forbidDependOnModules] }
              : {}),
            ...(fabric.verify.onlyDependOnModulesWithTags !== undefined
              ? { onlyDependOnModulesWithTags: [...fabric.verify.onlyDependOnModulesWithTags] }
              : {}),
            ...(fabric.verify.forbidDependOnModulesWithTags !== undefined
              ? { forbidDependOnModulesWithTags: [...fabric.verify.forbidDependOnModulesWithTags] }
              : {}),
            severity,
          });
        }
        if (fabric.verify.requireCommandGovernance) {
          const rcg = fabric.verify.requireCommandGovernance;
          architectureRules.push({
            id: `module-fabric:${mod.name}:require-command-governance`,
            kind: "require-command-governance",
            modules: targetModules,
            ...(rcg.requirePermission !== undefined ? { requirePermission: rcg.requirePermission } : {}),
            ...(rcg.requireAudit !== undefined ? { requireAudit: rcg.requireAudit } : {}),
            ...(rcg.requireIdempotency !== undefined ? { requireIdempotency: rcg.requireIdempotency } : {}),
            ...(rcg.requireAspects !== undefined ? { requireAspects: [...rcg.requireAspects] } : {}),
            severity,
          });
        }
        const moduleFabricNamingConventions = fabric.verify.namingConventions;
        if (isNamingConventionsObject(moduleFabricNamingConventions)) {
          architectureRules.push({
            id: `module-fabric:${mod.name}:require-naming-convention`,
            kind: "require-naming-convention",
            modules: targetModules,
            namingConventions: { ...moduleFabricNamingConventions },
            severity,
          });
        }
        if (fabric.verify.forbidControllerWriteSql) {
          architectureRules.push({
            id: `module-fabric:${mod.name}:forbid-controller-write-sql`,
            kind: "forbid-controller-write-sql",
            modules: targetModules,
            severity,
          });
        }
        if (fabric.verify.forbidUnguardedMutationRoute) {
          architectureRules.push({
            id: `module-fabric:${mod.name}:forbid-unguarded-mutation-route`,
            kind: "forbid-unguarded-mutation-route",
            modules: targetModules,
            severity,
          });
        }
        if (fabric.verify.forbidSyncHeavyMedia) {
          architectureRules.push({
            id: `module-fabric:${mod.name}:forbid-sync-heavy-media`,
            kind: "forbid-sync-heavy-media",
            modules: targetModules,
            severity,
          });
        }
        if (fabric.verify.forbidLegacyAotPackages) {
          architectureRules.push({
            id: `module-fabric:${mod.name}:forbid-legacy-aot-packages`,
            kind: "forbid-legacy-aot-packages",
            modules: targetModules,
            severity,
          });
        }
        if (fabric.verify.requireMonomorphicAotShapes) {
          architectureRules.push({
            id: `module-fabric:${mod.name}:require-monomorphic-aot-shapes`,
            kind: "require-monomorphic-aot-shapes",
            modules: targetModules,
            severity,
          });
        }
        if (fabric.verify.codeMetrics) {
          architectureRules.push({
            id: `module-fabric:${mod.name}:code-metrics`,
            kind: "code-metrics",
            modules: targetModules,
            thresholds: { ...fabric.verify.codeMetrics },
            severity,
          });
        }
        if (fabric.verify.requireQueueGovernance) {
          const rqg = fabric.verify.requireQueueGovernance === true ? {} : fabric.verify.requireQueueGovernance;
          architectureRules.push({
            id: `module-fabric:${mod.name}:require-queue-governance`,
            kind: "require-queue-governance",
            modules: targetModules,
            ...(rqg.requireIdempotency !== undefined ? { requireIdempotency: rqg.requireIdempotency } : {}),
            ...(rqg.requireTimeout !== undefined ? { requireTimeout: rqg.requireTimeout } : {}),
            ...(rqg.requireRoles !== undefined ? { requireRoles: [...rqg.requireRoles] } : {}),
            severity,
          });
        }
        for (const [idx, roa] of (fabric.verify.requireOperationAspects ?? []).entries()) {
          architectureRules.push({
            id: `module-fabric:${mod.name}:require-operation-aspects:${idx}`,
            kind: "require-operation-aspects",
            modules: targetModules,
            ...(roa.targets ? { targets: [...roa.targets] } : {}),
            ...(roa.methods ? { methods: [...roa.methods] } : {}),
            ...(roa.requireAspects ? { requireAspects: [...roa.requireAspects] } : {}),
            ...(roa.requireRoles ? { requireRoles: [...roa.requireRoles] } : {}),
            ...(roa.skipPublicRoutes !== undefined ? { skipPublicRoutes: roa.skipPublicRoutes } : {}),
            ...(roa.exemptCommandBoundRoutes !== undefined ? { exemptCommandBoundRoutes: roa.exemptCommandBoundRoutes } : {}),
            severity,
          });
        }
        if (fabric.verify.requireRebacGovernance) {
          const rrg = fabric.verify.requireRebacGovernance === true ? {} : fabric.verify.requireRebacGovernance;
          if (rrg.requireCommandPermission !== false) {
            architectureRules.push({
              id: `module-fabric:${mod.name}:rebac-commands`,
              kind: "require-command-governance",
              modules: targetModules,
              requirePermission: true,
              severity,
            });
          }
          if (rrg.requireRouteAuthzAspect !== false) {
            architectureRules.push({
              id: `module-fabric:${mod.name}:rebac-routes`,
              kind: "require-operation-aspects",
              modules: targetModules,
              targets: ["route"],
              ...(rrg.routeMethods && rrg.routeMethods.length > 0 ? { methods: [...rrg.routeMethods] } : {}),
              requireRoles: ["authz"],
              skipPublicRoutes: true,
              exemptCommandBoundRoutes: true,
              severity,
            });
          }
        }
        const namingConventionRules = fabric.verify.namingConventions;
        for (const [idx, nc] of (isNamingConventionRuleList(namingConventionRules) ? namingConventionRules : []).entries()) {
          architectureRules.push({
            id: `module-fabric:${mod.name}:naming-convention:${idx}`,
            kind: "naming-convention",
            target: nc.target,
            modules: targetModules,
            ...(nc.pattern !== undefined ? { pattern: nc.pattern } : {}),
            ...(nc.prefix !== undefined ? { prefix: nc.prefix } : {}),
            ...(nc.suffix !== undefined ? { suffix: nc.suffix } : {}),
            severity,
          });
        }
        for (const [idx, ic] of (fabric.verify.requireImplementContracts ?? []).entries()) {
          architectureRules.push({
            id: `module-fabric:${mod.name}:implement-contract:${idx}`,
            kind: "implement-contract",
            target: ic.target,
            modules: targetModules,
            ...(ic.classNamePattern !== undefined ? { classNamePattern: ic.classNamePattern } : {}),
            ...(ic.requireImplements !== undefined ? { requireImplements: [...ic.requireImplements] } : {}),
            ...(ic.requireExtends !== undefined ? { requireExtends: [...ic.requireExtends] } : {}),
            ...(ic.message !== undefined ? { message: ic.message } : {}),
            severity,
          });
        }
        architectureRules.push(...lowerFabricSyntaxPatterns(`module-fabric:${mod.name}`, fabric.verify.syntaxPatterns, { modules: targetModules }, severity));
      }
    }

    for (const [wIdx, weave] of (fabric.weave ?? []).entries()) {
      const basePolicyId = weave.id?.trim() || `${fabricId}#${wIdx}`;
      const weaveScope = weave.scope ?? "module";
      const weaveIncludeTransitive =
        weave.includeTransitive ?? (fabric.importers?.includeTransitive === true);
      const emitWeavePolicy = (id: string, loweredFabricId: string, modules: string[]): void => {
        aspectPolicies.push({
          id,
          fabricId: loweredFabricId,
          target: weave.target,
          aspect: {
            name: weave.aspect.name,
            from: weave.aspect.from,
            ...(weave.aspect.args !== undefined ? { args: [...weave.aspect.args] } : {}),
          },
          match: {
            modules,
            ...(weave.operations !== undefined ? { operations: [...weave.operations] } : {}),
            ...(weave.excludeOperations !== undefined ? { excludeOperations: [...weave.excludeOperations] } : {}),
            ...(weave.implements !== undefined ? { implements: [...weave.implements] } : {}),
            ...(weave.extendsClasses !== undefined ? { extendsClasses: [...weave.extendsClasses] } : {}),
            ...(weave.httpMethods !== undefined ? { httpMethods: [...weave.httpMethods] } : {}),
            ...(weave.pathPrefixes !== undefined ? { pathPrefixes: [...weave.pathPrefixes] } : {}),
            ...(weave.operationPrefixes !== undefined ? { operationPrefixes: [...weave.operationPrefixes] } : {}),
            ...(weave.auth !== undefined ? { auth: [...weave.auth] } : {}),
            ...(weave.transactional !== undefined ? { transactional: weave.transactional } : {}),
            ...(weave.streaming !== undefined ? { streaming: weave.streaming } : {}),
          },
          ...(weave.ifEligible !== undefined ? { ifEligible: weave.ifEligible } : {}),
          ...(weave.before !== undefined ? { before: [...weave.before] } : {}),
          ...(weave.after !== undefined ? { after: [...weave.after] } : {}),
          ...(weave.eligibility !== undefined ? { eligibility: weave.eligibility } : {}),
          ...(weave.requires !== undefined
            ? {
                requires: weave.requires.map((r) => ({
                  name: r.name,
                  from: r.from,
                  ...(r.args !== undefined ? { args: [...r.args] } : {}),
                })),
              }
            : {}),
          ...(weave.conflictsWith !== undefined ? { conflictsWith: [...weave.conflictsWith] } : {}),
          ...(weave.requireTargetContract !== undefined
            ? { requireTargetContract: weave.requireTargetContract }
            : {}),
        });
      };

      if (weaveScope === "module" || weaveScope === "module-and-importers") {
        emitWeavePolicy(basePolicyId, fabricId, [mod.name]);
      }
      if (weaveScope === "importers" || weaveScope === "module-and-importers") {
        const consumers = collectModuleConsumers(graph, mod, {
          includeTransitive: weaveIncludeTransitive,
        });
        const consumerModules: string[] = [];
        for (const edge of consumers) {
          if (
            edge.consumer.className !== "SupaCloudRootProviders"
            && edge.consumer.name !== mod.name
            && !consumerModules.includes(edge.consumer.name)
          ) {
            consumerModules.push(edge.consumer.name);
          }
        }
        if (consumerModules.length > 0) {
          const importerPolicyId = weaveScope === "importers" ? basePolicyId : `${basePolicyId}@importers`;
          emitWeavePolicy(importerPolicyId, `transitive-module:${mod.name}`, consumerModules);
        }
      }
    }
  }

  return { architectureRules, aspectPolicies };
}

/**
 * Deterministically lowers colocated `@Controller({ fabric })` (`TypeFabric`) declarations
 * from `ApplicationGraph` into controller-scoped `ArchitectureRule[]` and `AspectPolicyConfig[]`
 * (tagged with `fabricId: "controller:<mod.name>.<ctrl.className>"`).
 */
export function lowerControllerFabricsFromGraph(graph: ApplicationGraph): {
  readonly architectureRules: ArchitectureRule[];
  readonly aspectPolicies: AspectPolicyConfig[];
} {
  const architectureRules: ArchitectureRule[] = [];
  const aspectPolicies: AspectPolicyConfig[] = [];

  for (const mod of graph.modules) {
    for (const ctrl of mod.controllers) {
      const fabric = ctrl.fabric;
      if (!fabric) continue;
      const fabricId = `controller:${mod.name}.${ctrl.className}`;

      if (fabric.verify) {
        const severity = fabric.verify.severity ?? "error";
        const msgField = fabric.verify.message ? { message: fabric.verify.message } : {};
        if (fabric.verify.forbidControllerWriteSql) {
          architectureRules.push({
            id: `${fabricId}:forbid-controller-write-sql`,
            kind: "forbid-controller-write-sql",
            modules: [mod.name],
            controllers: [ctrl.className],
            severity,
            ...msgField,
          });
        }
        if (fabric.verify.forbidUnguardedMutationRoute) {
          architectureRules.push({
            id: `${fabricId}:forbid-unguarded-mutation-route`,
            kind: "forbid-unguarded-mutation-route",
            modules: [mod.name],
            controllers: [ctrl.className],
            severity,
            ...msgField,
          });
        }
        if (fabric.verify.forbidSyncHeavyMedia) {
          architectureRules.push({
            id: `${fabricId}:forbid-sync-heavy-media`,
            kind: "forbid-sync-heavy-media",
            modules: [mod.name],
            controllers: [ctrl.className],
            severity,
            ...msgField,
          });
        }
        if (fabric.verify.forbidLegacyAotPackages) {
          architectureRules.push({
            id: `${fabricId}:forbid-legacy-aot-packages`,
            kind: "forbid-legacy-aot-packages",
            modules: [mod.name],
            controllers: [ctrl.className],
            severity,
            ...msgField,
          });
        }
        if (fabric.verify.requireMonomorphicAotShapes) {
          architectureRules.push({
            id: `${fabricId}:require-monomorphic-aot-shapes`,
            kind: "require-monomorphic-aot-shapes",
            modules: [mod.name],
            controllers: [ctrl.className],
            severity,
            ...msgField,
          });
        }
        if (fabric.verify.requireRouteAuthzAspect) {
          architectureRules.push({
            id: `${fabricId}:rebac-routes`,
            kind: "require-operation-aspects",
            targets: ["route"],
            modules: [mod.name],
            controllers: [ctrl.className],
            ...(fabric.verify.routeMethods && fabric.verify.routeMethods.length > 0
              ? { methods: [...fabric.verify.routeMethods] }
              : {}),
            requireRoles: ["authz"],
            skipPublicRoutes: true,
            exemptCommandBoundRoutes: true,
            severity,
            ...msgField,
          });
        }
        for (const [idx, roa] of (fabric.verify.requireOperationAspects ?? []).entries()) {
          architectureRules.push({
            id: `${fabricId}:require-operation-aspects:${idx}`,
            kind: "require-operation-aspects",
            targets: ["route"],
            modules: [mod.name],
            controllers: [ctrl.className],
            ...(roa.methods ? { methods: [...roa.methods] } : {}),
            ...(roa.requireAspects ? { requireAspects: [...roa.requireAspects] } : {}),
            ...(roa.requireRoles ? { requireRoles: [...roa.requireRoles] } : {}),
            ...(roa.skipPublicRoutes !== undefined ? { skipPublicRoutes: roa.skipPublicRoutes } : {}),
            ...(roa.exemptCommandBoundRoutes !== undefined ? { exemptCommandBoundRoutes: roa.exemptCommandBoundRoutes } : {}),
            severity,
            ...msgField,
          });
        }
        if (fabric.verify.codeMetrics) {
          architectureRules.push({
            id: `${fabricId}:code-metrics`,
            kind: "code-metrics",
            modules: [mod.name],
            controllers: [ctrl.className],
            thresholds: { ...fabric.verify.codeMetrics },
            severity,
            ...msgField,
          });
        }
        if (fabric.verify.requireImplements || fabric.verify.requireExtends) {
          architectureRules.push({
            id: `${fabricId}:implement-contract`,
            kind: "implement-contract",
            target: "controller",
            modules: [mod.name],
            controllers: [ctrl.className],
            ...(fabric.verify.requireImplements ? { requireImplements: [...fabric.verify.requireImplements] } : {}),
            ...(fabric.verify.requireExtends ? { requireExtends: [...fabric.verify.requireExtends] } : {}),
            severity,
            ...msgField,
          });
        }
        architectureRules.push(...lowerFabricSyntaxPatterns(fabricId, fabric.verify.syntaxPatterns, { modules: [mod.name], controllers: [ctrl.className], ...(fabric.verify.message ? { fallbackMessage: fabric.verify.message } : {}) }, severity));
      }

      for (const [wIdx, weave] of (fabric.weave ?? []).entries()) {
        const policyId = weave.id?.trim() || `${fabricId}#${wIdx}`;
        aspectPolicies.push({
          id: policyId,
          fabricId,
          target: "route",
          aspect: {
            name: weave.aspect.name,
            from: weave.aspect.from,
            ...(weave.aspect.args !== undefined ? { args: [...weave.aspect.args] } : {}),
          },
          match: {
            modules: [mod.name],
            ...(weave.operations !== undefined ? { operations: [...weave.operations] } : {}),
            ...(weave.excludeOperations !== undefined ? { excludeOperations: [...weave.excludeOperations] } : {}),
            ...(weave.httpMethods !== undefined ? { httpMethods: [...weave.httpMethods] } : {}),
            ...(weave.pathPrefixes !== undefined ? { pathPrefixes: [...weave.pathPrefixes] } : {}),
            ...(weave.auth !== undefined ? { auth: [...weave.auth] } : {}),
            ...(weave.streaming !== undefined ? { streaming: weave.streaming } : {}),
          },
          ...(weave.ifEligible !== undefined ? { ifEligible: weave.ifEligible } : {}),
          ...(weave.before !== undefined ? { before: [...weave.before] } : {}),
          ...(weave.after !== undefined ? { after: [...weave.after] } : {}),
          ...(weave.eligibility !== undefined ? { eligibility: weave.eligibility } : {}),
          ...(weave.requires !== undefined
            ? {
                requires: weave.requires.map((r) => ({
                  name: r.name,
                  from: r.from,
                  ...(r.args !== undefined ? { args: [...r.args] } : {}),
                })),
              }
            : {}),
          ...(weave.conflictsWith !== undefined ? { conflictsWith: [...weave.conflictsWith] } : {}),
          ...(weave.requireTargetContract !== undefined
            ? { requireTargetContract: weave.requireTargetContract }
            : {}),
        });
      }
    }
  }

  return { architectureRules, aspectPolicies };
}

export function mergeLoweredFabricsIntoOptions<T extends {
  readonly fabrics?: readonly FabricConfig[];
  readonly architectureRules?: readonly ArchitectureRule[];
  readonly aspectPolicies?: readonly AspectPolicyConfig[];
}>(options: T): T {
  if (!options.fabrics || options.fabrics.length === 0) return options;
  const lowered = lowerFabricsConfig(options.fabrics);
  const existingRuleIds = new Set((options.architectureRules ?? []).map((r) => r.id));
  const mergedArchRules = [
    ...(options.architectureRules ?? []),
    ...lowered.architectureRules.filter((r) => !existingRuleIds.has(r.id)),
  ];
  const existingPolicyIds = new Set((options.aspectPolicies ?? []).map((p) => p.id));
  const mergedAspectPolicies = [
    ...(options.aspectPolicies ?? []),
    ...lowered.aspectPolicies.filter((p) => !existingPolicyIds.has(p.id)),
  ];
  return {
    ...options,
    ...(mergedArchRules.length > 0 || options.architectureRules !== undefined
      ? { architectureRules: mergedArchRules }
      : {}),
    ...(mergedAspectPolicies.length > 0 || options.aspectPolicies !== undefined
      ? { aspectPolicies: mergedAspectPolicies }
      : {}),
  };
}

export function defineSupacloudConfig(config: SupaCloudConfig = {}): SupaCloudConfig {
  if (config.databaseGovernance !== undefined) assertDatabaseGovernance(config.databaseGovernance);
  if (config.delivery !== undefined) parseDeliveryOptions(config.delivery);
  if (config.graphql !== undefined && config.graphql !== false) assertGraphqlOptions(config.graphql);
  validateGovernanceConfig(config);
  const effectiveAotProfile = resolveEffectiveAotGovernanceProfile(config);
  const aotDefaults = effectiveAotProfile === undefined
    ? undefined
    : resolveAotGovernanceProfile(effectiveAotProfile);
  const profileDefaults = config.governance === undefined
    ? undefined
    : resolveGovernanceProfile(config.governance);
  const mergedEffect = {
    ...DEFAULT_SUPACLOUD_CONFIG.effect,
    ...(profileDefaults?.effect ?? {}),
    ...(config.effect ?? {}),
  };
  const mergedHygiene = config.hygiene === undefined
    ? profileDefaults?.hygiene
    : { ...(profileDefaults?.hygiene ?? {}), ...config.hygiene };
  const baseArchRules = config.architectureRules ?? profileDefaults?.architectureRules;
  const mergedDbGov = config.databaseGovernance ?? profileDefaults?.databaseGovernance ?? DEFAULT_SUPACLOUD_CONFIG.databaseGovernance;
  const assembled: SupaCloudConfig = {
    ...DEFAULT_SUPACLOUD_CONFIG,
    ...(profileDefaults ? {
      strict: profileDefaults.strict,
      moduleBoundaryPreset: profileDefaults.moduleBoundaryPreset,
    } : {}),
    ...(aotDefaults ? {
      warnOnAotFallback: aotDefaults.warnOnAotFallback,
      requireStaticAot: aotDefaults.requireStaticAot,
      omitRuntimeSchemas: aotDefaults.omitRuntimeSchemas,
      pureAot: aotDefaults.pureAot,
      ...(aotDefaults.generateRouteValidators ? { generateRouteValidators: true } : {}),
      ...(aotDefaults.generateRouteDecoders ? { generateRouteDecoders: true } : {}),
      ...(aotDefaults.generateResponseSerializers ? { generateResponseSerializers: true } : {}),
    } : {}),
    ...config,
    databaseGovernance: mergedDbGov,
    include: config.include ?? [...DEFAULT_SUPACLOUD_CONFIG.include],
    graphql: config.graphql ?? DEFAULT_SUPACLOUD_CONFIG.graphql,
    effect: mergedEffect,
    ...(baseArchRules !== undefined ? { architectureRules: baseArchRules } : {}),
    ...(mergedHygiene !== undefined ? { hygiene: mergedHygiene } : {}),
  };
  return mergeLoweredFabricsIntoOptions(assembled);
}

/** Configuration modules are executable inputs; reject invalid new rule options before compiling. */
function validateGovernanceConfig(config: {
  commandCapabilities?: unknown;
  moduleBoundaries?: unknown;
  typeSafety?: unknown;
  allowRouteCommandBindings?: unknown;
  requireRoutePermissions?: unknown;
  strictDeprecations?: unknown;
  permissions?: unknown;
  disallowControllerDirectDb?: unknown;
  detectOrphanModules?: unknown;
  effect?: unknown;
  governance?: unknown;
  architectureRules?: unknown;
  envSchema?: unknown;
  hygiene?: unknown;
  defaultAspects?: unknown;
  aspectPolicies?: unknown;
  aspectRules?: unknown;
  fabrics?: unknown;
  strictExplicitAspectOrder?: unknown;
  contracts?: unknown;
  storageBuckets?: unknown;
  cacheGovernance?: unknown;
  queueGovernance?: unknown;
  imagePresets?: unknown;
  platformRequirements?: unknown;
  zmodel?: unknown;
  generateFeatureManifest?: unknown;
  generateCommandContracts?: unknown;
  generateFactories?: unknown;
  generateUiCatalog?: unknown;
  generateRlsMatrixTests?: unknown;
  generateAiDigest?: unknown;
  generateAspectIntrospection?: unknown;
  generateFsm?: unknown;
  generateHybridSearch?: unknown;
  generateDevPersonas?: unknown;
  generateContractSnapshot?: unknown;
  generateCacheTags?: unknown;
  generateQueryBridge?: unknown;
  generateOutboxEvents?: unknown;
  generateApprovals?: unknown;
  generateApiSmoke?: unknown;
  generateI18n?: unknown;
  generateOfficeContracts?: unknown;
  generateSqlRowMappers?: unknown;
  publishAot?: unknown;
  aotProfile?: unknown;
  pureAot?: unknown;
  hostTarget?: unknown;
  omitRuntimeSchemas?: unknown;
  generateRouteValidators?: unknown;
  generateRouteDecoders?: unknown;
  generateResponseSerializers?: unknown;
  generateValidators?: unknown;
  warnOnAotFallback?: unknown;
  requireStaticAot?: unknown;
  aotDependencies?: unknown;
  standaloneClientTypes?: unknown;
  generateWebMcp?: unknown;
  webMcp?: unknown;
}): void {
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  const isStrings = (value: unknown): value is string[] =>
    Array.isArray(value) && Array.from(value).every((item: unknown) => typeof item === "string" && item.trim().length > 0);
  if (config.commandCapabilities !== undefined) {
    const capabilities = config.commandCapabilities;
    if (!isRecord(capabilities) || Object.keys(capabilities).some((key) =>
      !["permission", "audit", "idempotency", "transaction", "rpc", "requirePersistentAdapters"].includes(key))) {
      throw new Error("Invalid commandCapabilities.");
    }
    for (const key of ["permission", "audit", "idempotency", "requirePersistentAdapters"]) {
      if (capabilities[key] !== undefined && typeof capabilities[key] !== "boolean") throw new Error(`commandCapabilities.${key} must be boolean.`);
    }
    if (capabilities["transaction"] !== undefined && typeof capabilities["transaction"] !== "boolean"
      && capabilities["transaction"] !== "rpc-only") throw new Error("Invalid transaction capability.");
    const adapters = capabilities["rpc"];
    if (adapters !== undefined) {
      if (!isRecord(adapters)) throw new Error("commandCapabilities.rpc must contain named adapters.");
      for (const [name, adapter] of Object.entries(adapters)) {
        if (!name.trim() || !isRecord(adapter) || Object.keys(adapter).some((key) =>
          !["audit", "idempotency", "reconcile", "transaction", "boundary"].includes(key))) throw new Error("Invalid command adapter.");
        for (const key of ["audit", "idempotency", "reconcile", "transaction"]) {
          if (adapter[key] !== undefined && typeof adapter[key] !== "boolean") throw new Error("Invalid command adapter capability.");
        }
        if (adapter["boundary"] !== undefined && adapter["boundary"] !== "database" && adapter["boundary"] !== "external") {
          throw new Error("Invalid command adapter boundary.");
        }
        if (adapter["boundary"] === "external" && adapter["transaction"] === true) {
          throw new Error("External command adapters cannot claim database transactions.");
        }
      }
    }
  }
  if (config.moduleBoundaries !== undefined) {
    if (!Array.isArray(config.moduleBoundaries)) throw new Error("moduleBoundaries must be an array of module tag rules.");
    const rules: readonly unknown[] = config.moduleBoundaries;
    for (const rule of rules) {
      if (!isRecord(rule) || typeof rule["sourceTag"] !== "string" || !rule["sourceTag"].trim()
        || Object.keys(rule).some((key) => !["sourceTag", "onlyDependOnLibsWithTags", "bannedDependenciesWithTags"].includes(key))
        || (rule["onlyDependOnLibsWithTags"] !== undefined && !isStrings(rule["onlyDependOnLibsWithTags"]))
        || (rule["bannedDependenciesWithTags"] !== undefined && !isStrings(rule["bannedDependenciesWithTags"]))) {
        throw new Error("moduleBoundaries rules require sourceTag and optional string arrays onlyDependOnLibsWithTags/bannedDependenciesWithTags.");
      }
    }
  }
  if (config.typeSafety !== undefined) {
    const rules = config.typeSafety;
    if (!isRecord(rules)
      || Object.keys(rules).some((key) => !["exclude", "allowAlternativeLibraries"].includes(key))
      || (rules["exclude"] !== undefined && !isStrings(rules["exclude"]))
      || (rules["allowAlternativeLibraries"] !== undefined && !isStrings(rules["allowAlternativeLibraries"]))) {
      throw new Error("typeSafety accepts string arrays exclude and allowAlternativeLibraries.");
    }
  }
  for (const key of ["allowRouteCommandBindings", "requireRoutePermissions", "strictDeprecations", "strictExplicitAspectOrder", "disallowControllerDirectDb", "detectOrphanModules", "generateFeatureManifest", "generateCommandContracts", "generateFactories", "generateUiCatalog", "generateRlsMatrixTests", "generateAiDigest", "generateAspectIntrospection", "generateFsm", "generateHybridSearch", "generateDevPersonas", "generateContractSnapshot", "generateCacheTags", "generateQueryBridge", "generateOutboxEvents", "generateApprovals", "generateApiSmoke", "generateI18n", "generateOfficeContracts", "generateSqlRowMappers", "pureAot", "omitRuntimeSchemas", "generateRouteValidators", "generateRouteDecoders", "generateResponseSerializers", "generateValidators", "warnOnAotFallback", "requireStaticAot", "standaloneClientTypes", "generateWebMcp"] as const) {
    if (config[key] !== undefined && typeof config[key] !== "boolean") throw new Error(`${key} must be a boolean.`);
  }
  if (config.publishAot !== undefined && typeof config.publishAot !== "boolean" && config.publishAot !== "compatible") {
    throw new Error('publishAot must be a boolean. For Hybrid AOT compatibility mode, use publishAot: "compatible" or aotProfile: "aot-compatible".');
  }
  if (config.aotDependencies !== undefined) {
    if (!isRecord(config.aotDependencies)
      || Object.keys(config.aotDependencies).some((key) =>
        !["requireExplicitCompat", "allow", "forbid"].includes(key))
      || (config.aotDependencies["requireExplicitCompat"] !== undefined
        && typeof config.aotDependencies["requireExplicitCompat"] !== "boolean")
      || (config.aotDependencies["allow"] !== undefined && !isStrings(config.aotDependencies["allow"]))
      || (config.aotDependencies["forbid"] !== undefined && !isStrings(config.aotDependencies["forbid"]))) {
      throw new Error("aotDependencies accepts optional boolean requireExplicitCompat and string arrays allow/forbid.");
    }
  }
  if (config.webMcp !== undefined) {
    if (!isRecord(config.webMcp)
      || Object.keys(config.webMcp).some((key) =>
        !["expose", "toolPrefix", "defaultRequiresConfirmationForDestructive", "autoRegisterOnImport"].includes(key))
      || (config.webMcp["expose"] !== undefined && config.webMcp["expose"] !== "tagged" && config.webMcp["expose"] !== "all")
      || (config.webMcp["toolPrefix"] !== undefined && typeof config.webMcp["toolPrefix"] !== "string")
      || (config.webMcp["defaultRequiresConfirmationForDestructive"] !== undefined
        && typeof config.webMcp["defaultRequiresConfirmationForDestructive"] !== "boolean")
      || (config.webMcp["autoRegisterOnImport"] !== undefined && typeof config.webMcp["autoRegisterOnImport"] !== "boolean")) {
      throw new Error("webMcp contains unsupported option.");
    }
  }
  if (config.hostTarget !== undefined) {
    throw new Error("hostTarget has been retired; @supacloud/compiler targets pure \"bun-native\" (@supacloud/host) exclusively. Run `supacloud-compiler migrate --write` or remove hostTarget from supacloud.config.ts.");
  }
  if (config.aotProfile !== undefined) {
    if (
      config.aotProfile !== "compatible"
      && config.aotProfile !== "aot-compatible"
      && config.aotProfile !== "strict"
    ) {
      throw new Error(`Unsupported aotProfile: ${String(config.aotProfile)}. Expected "compatible" | "aot-compatible" | "strict".`);
    }
  }
  const effectiveAotProfile = resolveEffectiveAotGovernanceProfile({
    publishAot: config.publishAot as PublishAotSetting | undefined,
    aotProfile: config.aotProfile as AotGovernanceProfile | undefined,
  });
  if (effectiveAotProfile !== undefined) {
    if (effectiveAotProfile === "strict") {
      for (const invariantKey of [
        "requireStaticAot",
        "warnOnAotFallback",
        "omitRuntimeSchemas",
        "generateRouteValidators",
        "generateRouteDecoders",
        "generateResponseSerializers",
      ] as const) {
        if (config[invariantKey] === false) {
          throw new Error(`aotProfile "strict" (publishAot: true) forbids weakening static AOT invariant "${invariantKey}: false".`);
        }
      }
      if (config.pureAot === false) {
        throw new Error(`aotProfile "strict" (publishAot: true) forbids disabling "pureAot: false".`);
      }
    }
    if (effectiveAotProfile === "aot-compatible") {
      for (const invariantKey of [
        "warnOnAotFallback",
        "omitRuntimeSchemas",
        "generateRouteValidators",
        "generateRouteDecoders",
        "generateResponseSerializers",
      ] as const) {
        if (config[invariantKey] === false) {
          throw new Error(`aotProfile "aot-compatible" (publishAot: "compatible") forbids weakening static AOT invariant "${invariantKey}: false".`);
        }
      }
    }
    if (
      (effectiveAotProfile === "compatible" || effectiveAotProfile === "aot-compatible")
      && config.pureAot === true
      && config.requireStaticAot !== true
    ) {
      throw new Error(`aotProfile "${effectiveAotProfile}" with "pureAot: true" requires "requireStaticAot: true" (or use publishAot: true / aotProfile: "strict").`);
    }
  }
  if (config.permissions !== undefined) {
    if (!isRecord(config.permissions)
      || Object.keys(config.permissions).some((key) => key !== "syntax")
      || (config.permissions["syntax"] !== undefined
        && config.permissions["syntax"] !== "colon")) {
      throw new Error("permissions only supports syntax: \"colon\".");
    }
  }
  if (config["zmodel"] !== undefined && (typeof config["zmodel"] !== "string" || !config["zmodel"].trim())) {
    throw new Error("zmodel must be a non-empty schema path string.");
  }
  if (config.effect !== undefined) {
    if (!isRecord(config.effect) || Object.keys(config.effect).some((key) =>
      ![
        "requireRouteEffects",
        "requireErrorMappings",
        "requireDependencies",
        "requireTaggedErrorTypes",
        "requireExactDependencyTypes",
        "requireTimeoutForDependencies",
        "forbidDirectRuntimeExecution",
        "forbidDirectThrows",
        "requireRetryPolicy",
        "defaultRetry",
      ].includes(key))) {
      throw new Error("effect contains an unsupported governance option.");
    }
    for (const key of [
      "requireRouteEffects",
      "requireErrorMappings",
      "requireDependencies",
      "requireTaggedErrorTypes",
      "requireExactDependencyTypes",
      "requireTimeoutForDependencies",
      "forbidDirectRuntimeExecution",
      "forbidDirectThrows",
      "requireRetryPolicy",
    ]) {
      if (config.effect[key] !== undefined && typeof config.effect[key] !== "boolean") {
        throw new Error(`effect.${key} must be boolean.`);
      }
    }
    if (config.effect["defaultRetry"] !== undefined && config.effect["defaultRetry"] !== "none") {
      throw new Error(
        "effect.defaultRetry must be \"none\". explicit can only be written on a route, with maxAttempts and a retryable 5xx allow-list.",
      );
    }
  }
  if (config.governance !== undefined) {
    if (config.governance !== "starter" && config.governance !== "standard" && config.governance !== "enterprise") {
      throw new Error(`Unsupported governance profile: ${String(config.governance)}. Expected starter | standard | enterprise.`);
    }
  }
  if (config.architectureRules !== undefined) {
    if (!Array.isArray(config.architectureRules)) {
      throw new Error("architectureRules must be an array.");
    }
    for (const rule of Array.from(config.architectureRules) as unknown[]) {
      if (!isRecord(rule) || typeof rule["id"] !== "string" || typeof rule["kind"] !== "string") {
        throw new Error("Each architectureRules entry requires string id and kind.");
      }
      if (![
        "forbid-import", "require-command-governance", "forbid-controller-write-sql", "forbid-shared-business-io",
        "forbid-unowned-src-files", "forbid-client-write-bypass", "forbid-cross-feature-table-write", "forbid-cross-feature-deep-import",
        "forbid-unguarded-mutation-route", "module-dependency", "require-naming-convention", "can-only-be-used-from",
        "cannot-be-used-from", "require-operation-aspects", "experimental-api", "naming-convention", "forbid-sync-heavy-media",
        "forbid-legacy-aot-packages", "require-monomorphic-aot-shapes", "require-queue-governance", "code-metrics",
        "layer-architecture", "implement-contract", "syntax-pattern", "internal-only-implement", "derived-naming-convention",
      ].includes(rule["kind"])) {
        throw new Error(`Unsupported architectureRules kind: ${rule["kind"]}`);
      }
      if (rule["kind"] === "syntax-pattern") validateSyntaxPatternRuleObject(rule, `architectureRules "${rule["id"]}"`, true);
      validateWave6ArchitectureRule(rule, isStrings);
      if (rule["kind"] === "forbid-legacy-aot-packages") {
        for (const listKey of ["allowModules", "allowPackages", "controllers"] as const) {
          if (rule[listKey] !== undefined && !isStrings(rule[listKey])) {
            throw new Error(`architectureRules "${rule["id"]}" ${listKey} must be an array of non-empty strings.`);
          }
        }
        if (rule["forbidCjsSyntax"] !== undefined && typeof rule["forbidCjsSyntax"] !== "boolean") {
          throw new Error(`architectureRules "${rule["id"]}" forbidCjsSyntax must be boolean.`);
        }
        if (rule["extraPackages"] !== undefined) {
          if (
            !isRecord(rule["extraPackages"])
            || Object.values(rule["extraPackages"]).some((v) => typeof v !== "string" || !v.trim())
          ) {
            throw new Error(`architectureRules "${rule["id"]}" extraPackages must map package names to non-empty replacement strings.`);
          }
        }
      }
      if (rule["kind"] === "require-monomorphic-aot-shapes") {
        if (rule["controllers"] !== undefined && !isStrings(rule["controllers"])) {
          throw new Error(`architectureRules "${rule["id"]}" controllers must be an array of non-empty strings.`);
        }
        for (const bKey of ["checkDeleteOperator", "checkReturnFieldOrder"] as const) {
          if (rule[bKey] !== undefined && typeof rule[bKey] !== "boolean") {
            throw new Error(`architectureRules "${rule["id"]}" ${bKey} must be boolean.`);
          }
        }
      }
      if (rule["kind"] === "implement-contract") {
        if (!["controller", "command", "job", "provider"].includes(String(rule["target"] ?? ""))) {
          throw new Error(`architectureRules "${rule["id"]}" (implement-contract) requires target: "controller" | "command" | "job" | "provider".`);
        }
        if (rule["classNamePattern"] !== undefined) {
          if (typeof rule["classNamePattern"] !== "string" || !rule["classNamePattern"].trim()) {
            throw new Error(`architectureRules "${rule["id"]}" classNamePattern must be a non-empty regex pattern string.`);
          }
          try {
            void new RegExp(rule["classNamePattern"]);
          } catch {
            throw new Error(`architectureRules "${rule["id"]}" classNamePattern contains an invalid regular expression: ${JSON.stringify(rule["classNamePattern"])}.`);
          }
        }
        const hasImpl = rule["requireImplements"] !== undefined;
        const hasExt = rule["requireExtends"] !== undefined;
        if (!hasImpl && !hasExt) {
          throw new Error(`architectureRules "${rule["id"]}" (implement-contract) requires at least requireImplements or requireExtends.`);
        }
        if (hasImpl && (!isStrings(rule["requireImplements"]) || rule["requireImplements"].length === 0)) {
          throw new Error(`architectureRules "${rule["id"]}" requireImplements must be a non-empty string array.`);
        }
        if (hasExt && (!isStrings(rule["requireExtends"]) || rule["requireExtends"].length === 0)) {
          throw new Error(`architectureRules "${rule["id"]}" requireExtends must be a non-empty string array.`);
        }
      }
      if (rule["kind"] === "layer-architecture") {
        if (rule["allowSameLayer"] !== undefined && typeof rule["allowSameLayer"] !== "boolean") {
          throw new Error(`architectureRules "${rule["id"]}" allowSameLayer must be boolean.`);
        }
        if (rule["requireAllModulesLayered"] !== undefined && typeof rule["requireAllModulesLayered"] !== "boolean") {
          throw new Error(`architectureRules "${rule["id"]}" requireAllModulesLayered must be boolean.`);
        }
        if (rule["excludeModules"] !== undefined && !isStrings(rule["excludeModules"])) {
          throw new Error(`architectureRules "${rule["id"]}" excludeModules must be a non-empty string array.`);
        }
        const layers = rule["layers"];
        if (!Array.isArray(layers) || layers.length === 0) {
          throw new Error(`architectureRules "${rule["id"]}" (layer-architecture) requires a non-empty layers array.`);
        }
        for (const [lIdx, layer] of (layers as unknown[]).entries()) {
          if (
            !isRecord(layer)
            || typeof layer["name"] !== "string"
            || !layer["name"].trim()
            || Object.keys(layer).some((k) => !["name", "modules", "matchTags", "mayDependOnLayers"].includes(k))
          ) {
            throw new Error(`architectureRules "${rule["id"]}" layers[${lIdx}] requires non-empty name and optional modules/matchTags/mayDependOnLayers.`);
          }
        }
      }
    }
  }
  if (config.contracts !== undefined && !Array.isArray(config.contracts)) {
    throw new Error("contracts must be an array of ContractValidatorSpec objects.");
  }
  if (config.hygiene !== undefined) {
    if (!isRecord(config.hygiene) || Object.keys(config.hygiene).some((key) =>
      !["enabled", "severity", "maxFileLines", "maxMethodLines", "detectDeadCommands"].includes(key))) {
      throw new Error("hygiene contains unsupported option.");
    }
    if (config.hygiene["enabled"] !== undefined && typeof config.hygiene["enabled"] !== "boolean") {
      throw new Error("hygiene.enabled must be boolean.");
    }
    if (config.hygiene["detectDeadCommands"] !== undefined && typeof config.hygiene["detectDeadCommands"] !== "boolean") {
      throw new Error("hygiene.detectDeadCommands must be boolean.");
    }
    if (config.hygiene["severity"] !== undefined && config.hygiene["severity"] !== "warn" && config.hygiene["severity"] !== "error") {
      throw new Error("hygiene.severity must be warn or error.");
    }
    for (const key of ["maxFileLines", "maxMethodLines"] as const) {
      const v = config.hygiene[key];
      if (v !== undefined && (typeof v !== "number" || !Number.isInteger(v) || v < 1)) {
        throw new Error(`hygiene.${key} must be a positive integer.`);
      }
    }
  }
  const isPlainRecord = (value: unknown): value is Record<string, unknown> => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    const proto: unknown = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  };
  const isStaticAspectJsonValue = (value: unknown, depth = 0): value is StaticAspectJsonValue => {
    if (depth > 16) return false;
    if (
      value === null
      || typeof value === "string"
      || typeof value === "boolean"
      || (typeof value === "number" && Number.isFinite(value))
    ) {
      return true;
    }
    if (Array.isArray(value)) {
      return value.every((item) => isStaticAspectJsonValue(item, depth + 1));
    }
    if (isPlainRecord(value)) {
      return Object.values(value).every((v) => isStaticAspectJsonValue(v, depth + 1));
    }
    return false;
  };
  const validateOptionalArgsArray = (argsVal: unknown, label: string): void => {
    if (argsVal === undefined) return;
    if (!Array.isArray(argsVal) || !(argsVal as unknown[]).every((item) => isStaticAspectJsonValue(item))) {
      throw new Error(`${label} args must be an array of compile-time static JSON values (primitives, arrays, or plain objects).`);
    }
  };
  if (config.defaultAspects !== undefined) {
    if (!isRecord(config.defaultAspects) || Object.keys(config.defaultAspects).some((key) =>
      !["route", "command", "job"].includes(key))) {
      throw new Error("defaultAspects only supports route, command, and job.");
    }
    for (const boundary of ["route", "command", "job"] as const) {
      const list = config.defaultAspects[boundary];
      if (list === undefined) continue;
      if (!Array.isArray(list)) {
        throw new Error(`defaultAspects.${boundary} must be an array.`);
      }
      for (const item of list as unknown[]) {
        if (
          !isRecord(item)
          || typeof item["name"] !== "string" || !item["name"].trim()
          || typeof item["from"] !== "string" || !item["from"].trim()
          || Object.keys(item).some((k) => k !== "name" && k !== "from" && k !== "args")
        ) {
          throw new Error(`Each defaultAspects.${boundary} entry requires non-empty string name and from.`);
        }
        validateOptionalArgsArray(item["args"], `defaultAspects.${boundary}`);
      }
    }
  }
  const VALID_HTTP_METHODS = new Set<RouteNode["method"]>([
    "GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS",
  ]);
  const VALID_ROUTE_AUTH = new Set<RouteAuth>(["public", "authenticated", "permission"]);
  const validateRegexString = (pattern: unknown, label: string): void => {
    if (typeof pattern !== "string" || !pattern.trim()) {
      throw new Error(`${label} must be a non-empty regex pattern string.`);
    }
    try {
      void new RegExp(pattern);
    } catch {
      throw new Error(`${label} contains an invalid regular expression: ${JSON.stringify(pattern)}.`);
    }
  };
  const validateNamingConventionsObject = (nc: unknown, label: string): NamingConventionsConfig => {
    if (
      !isPlainRecord(nc)
      || Object.keys(nc).length === 0
      || Object.keys(nc).some((k) => ![
        "controllerClassPattern",
        "commandClassPattern",
        "jobClassPattern",
        "commandNamePrefixMode",
        "jobNamePrefixMode",
        "routePathPrefix",
      ].includes(k))
    ) {
      throw new Error(`${label} namingConventions must be a non-empty plain object with supported naming constraints.`);
    }
    for (const patKey of ["controllerClassPattern", "commandClassPattern", "jobClassPattern"] as const) {
      if (nc[patKey] !== undefined) {
        validateRegexString(nc[patKey], `${label} namingConventions.${patKey}`);
      }
    }
    for (const modeKey of ["commandNamePrefixMode", "jobNamePrefixMode"] as const) {
      if (nc[modeKey] !== undefined && nc[modeKey] !== "module") {
        throw new Error(`${label} namingConventions.${modeKey} must be "module".`);
      }
    }
    if (nc["routePathPrefix"] !== undefined && (typeof nc["routePathPrefix"] !== "string" || !nc["routePathPrefix"].trim())) {
      throw new Error(`${label} namingConventions.routePathPrefix must be a non-empty string.`);
    }
    return nc as NamingConventionsConfig;
  };
  const validateEligibilityObject = (elig: unknown, label: string): AspectEligibilityConfig => {
    if (
      !isPlainRecord(elig)
      || Object.keys(elig).some((k) => ![
        "allowedTargets",
        "httpMethods",
        "readOnlyOnly",
        "forbidInsideTransaction",
        "requireIdempotency",
        "requireAuth",
        "forbidStreaming",
        "allowedAuth",
        "requireModuleTags",
        "forbidModuleTags",
      ].includes(k))
    ) {
      throw new Error(`${label} eligibility contains unsupported or dynamic properties.`);
    }
    if (elig["allowedTargets"] !== undefined) {
      if (
        !Array.isArray(elig["allowedTargets"])
        || elig["allowedTargets"].length === 0
        || (elig["allowedTargets"] as unknown[]).some((t) => t !== "route" && t !== "command" && t !== "job")
      ) {
        throw new Error(`${label} eligibility.allowedTargets must be a non-empty array of "route" | "command" | "job".`);
      }
    }
    if (elig["httpMethods"] !== undefined) {
      if (
        !Array.isArray(elig["httpMethods"])
        || elig["httpMethods"].length === 0
        || (elig["httpMethods"] as unknown[]).some((m) => typeof m !== "string" || !VALID_HTTP_METHODS.has(m as RouteNode["method"]))
      ) {
        throw new Error(`${label} eligibility.httpMethods must be a non-empty array of valid uppercase HTTP methods.`);
      }
    }
    if (elig["allowedAuth"] !== undefined) {
      if (
        !Array.isArray(elig["allowedAuth"])
        || elig["allowedAuth"].length === 0
        || (elig["allowedAuth"] as unknown[]).some((a) => typeof a !== "string" || !VALID_ROUTE_AUTH.has(a as RouteAuth))
      ) {
        throw new Error(`${label} eligibility.allowedAuth must be a non-empty array of "public" | "authenticated" | "permission".`);
      }
    }
    for (const tagArrKey of ["requireModuleTags", "forbidModuleTags"] as const) {
      if (elig[tagArrKey] !== undefined && (!isStrings(elig[tagArrKey]) || elig[tagArrKey].length === 0)) {
        throw new Error(`${label} eligibility.${tagArrKey} must be a non-empty string array.`);
      }
    }
    for (const boolKey of ["readOnlyOnly", "forbidInsideTransaction", "requireIdempotency", "requireAuth", "forbidStreaming"] as const) {
      if (elig[boolKey] !== undefined && typeof elig[boolKey] !== "boolean") {
        throw new Error(`${label} eligibility.${boolKey} must be boolean.`);
      }
    }
    return elig as AspectEligibilityConfig;
  };
  const validateOrderFields = (obj: Record<string, unknown>, label: string): void => {
    for (const ordKey of ["before", "after"] as const) {
      const val = obj[ordKey];
      if (val === undefined) continue;
      if (!isStrings(val) || val.length === 0) {
        throw new Error(`${label} ${ordKey} must be a non-empty array of non-empty aspect names.`);
      }
    }
  };
  const validateMatchObject = (match: unknown, label: string, allowEmptyLowered = false): void => {
    if (
      !isPlainRecord(match)
      || Object.keys(match).some((key) => ![
        "matchMode",
        "modules",
        "excludeModules",
        "operations",
        "excludeOperations",
        "tags",
        "excludeTags",
        "implements",
        "extendsClasses",
        "httpMethods",
        "pathPrefixes",
        "operationPrefixes",
        "auth",
        "transactional",
        "streaming",
      ].includes(key))
    ) {
      throw new Error(`${label} match contains unsupported or dynamic selector properties.`);
    }
    if (match["matchMode"] !== undefined && match["matchMode"] !== "exact" && match["matchMode"] !== "glob") {
      throw new Error(`${label} match.matchMode must be "exact" or "glob".`);
    }
    for (const selectorKey of [
      "modules",
      "excludeModules",
      "operations",
      "excludeOperations",
      "tags",
      "excludeTags",
      "implements",
      "extendsClasses",
      "pathPrefixes",
      "operationPrefixes",
    ] as const) {
      const selectorVal = match[selectorKey];
      if (selectorVal === undefined) continue;
      if (!isStrings(selectorVal) || (!allowEmptyLowered && selectorVal.length === 0)) {
        throw new Error(`${label} match.${selectorKey} must be a non-empty array of non-empty strings.`);
      }
    }
    if (match["httpMethods"] !== undefined) {
      const hm = match["httpMethods"];
      if (
        !Array.isArray(hm)
        || (!allowEmptyLowered && hm.length === 0)
        || (hm as unknown[]).some((m) => typeof m !== "string" || !VALID_HTTP_METHODS.has(m as RouteNode["method"]))
      ) {
        throw new Error(`${label} match.httpMethods must be a non-empty array of valid uppercase HTTP methods.`);
      }
    }
    if (match["auth"] !== undefined) {
      const au = match["auth"];
      if (
        !Array.isArray(au)
        || (!allowEmptyLowered && au.length === 0)
        || (au as unknown[]).some((a) => typeof a !== "string" || !VALID_ROUTE_AUTH.has(a as RouteAuth))
      ) {
        throw new Error(`${label} match.auth must be a non-empty array of "public" | "authenticated" | "permission".`);
      }
    }
    for (const boolKey of ["transactional", "streaming"] as const) {
      if (match[boolKey] !== undefined && typeof match[boolKey] !== "boolean") {
        throw new Error(`${label} match.${boolKey} must be boolean.`);
      }
    }
  };

  const validateRequiresArray = (reqs: unknown, label: string): void => {
    if (!Array.isArray(reqs) || reqs.length === 0) {
      throw new Error(`${label} requires must be a non-empty array of { name, from } specs.`);
    }
    for (const item of reqs as unknown[]) {
      if (
        !isPlainRecord(item)
        || typeof item["name"] !== "string" || !item["name"].trim()
        || typeof item["from"] !== "string" || !item["from"].trim()
        || Object.keys(item).some((k) => k !== "name" && k !== "from" && k !== "args")
      ) {
        throw new Error(`${label} requires entries must each declare non-empty static string name and from.`);
      }
      validateOptionalArgsArray(item["args"], `${label} requires`);
    }
  };
  const validateTargetContractObject = (contract: unknown, label: string): AspectTargetContractConfig => {
    if (
      !isPlainRecord(contract)
      || Object.keys(contract).some((k) => ![
        "requireErrorMappings",
        "requireInputSchema",
        "requireResponseSchema",
        "requireAudit",
        "requireIdempotency",
        "requireTransaction",
        "requireModuleTags",
        "forbidPublicAuth",
        "requireCacheTags",
        "message",
      ].includes(k))
    ) {
      throw new Error(`${label} requireTargetContract contains unsupported properties.`);
    }
    for (const bKey of [
      "requireErrorMappings",
      "requireInputSchema",
      "requireResponseSchema",
      "requireAudit",
      "requireIdempotency",
      "requireTransaction",
      "forbidPublicAuth",
      "requireCacheTags",
    ] as const) {
      if (contract[bKey] !== undefined && typeof contract[bKey] !== "boolean") {
        throw new Error(`${label} requireTargetContract.${bKey} must be boolean.`);
      }
    }
    if (contract["requireModuleTags"] !== undefined && (!isStrings(contract["requireModuleTags"]) || contract["requireModuleTags"].length === 0)) {
      throw new Error(`${label} requireTargetContract.requireModuleTags must be a non-empty string array.`);
    }
    if (contract["message"] !== undefined && (typeof contract["message"] !== "string" || !contract["message"].trim())) {
      throw new Error(`${label} requireTargetContract.message must be a non-empty string.`);
    }
    return contract as AspectTargetContractConfig;
  };
  const validateConflictsWithArray = (val: unknown, label: string): void => {
    if (val === undefined) return;
    if (!isStrings(val) || val.length === 0) {
      throw new Error(`${label} conflictsWith must be a non-empty array of aspect names or "role:<role>" strings.`);
    }
  };

  const seenPolicyIds = new Set<string>();
  if (config.aspectPolicies !== undefined) {
    if (!Array.isArray(config.aspectPolicies)) {
      throw new Error("aspectPolicies must be an array.");
    }
    for (const entry of config.aspectPolicies as unknown[]) {
      if (
        !isPlainRecord(entry)
        || Object.keys(entry).some((key) => ![
          "id",
          "target",
          "aspect",
          "match",
          "ifEligible",
          "before",
          "after",
          "eligibility",
          "requires",
          "conflictsWith",
          "requireTargetContract",
          "fabricId",
        ].includes(key))
      ) {
        throw new Error("Each aspectPolicies entry must be a static object with id, target, aspect, and optional match/ifEligible/before/after/eligibility/requires/conflictsWith/requireTargetContract.");
      }
      const id = entry["id"];
      if (typeof id !== "string" || !id.trim()) {
        throw new Error("Each aspectPolicies entry requires a non-empty string id.");
      }
      const trimmedId = id.trim();
      if (seenPolicyIds.has(trimmedId)) {
        throw new Error(`Duplicate aspectPolicies id "${trimmedId}".`);
      }
      seenPolicyIds.add(trimmedId);
      const target = entry["target"];
      if (target !== "route" && target !== "command" && target !== "job") {
        throw new Error(`aspectPolicies "${trimmedId}" target must be "route", "command", or "job".`);
      }
      const aspect = entry["aspect"];
      if (
        !isPlainRecord(aspect)
        || typeof aspect["name"] !== "string" || !aspect["name"].trim()
        || typeof aspect["from"] !== "string" || !aspect["from"].trim()
        || Object.keys(aspect).some((k) => k !== "name" && k !== "from" && k !== "args")
      ) {
        throw new Error(`aspectPolicies "${trimmedId}" aspect requires non-empty static string name and from.`);
      }
      validateOptionalArgsArray(aspect["args"], `aspectPolicies "${trimmedId}" aspect`);
      if (entry["match"] !== undefined) {
        validateMatchObject(entry["match"], `aspectPolicies "${trimmedId}"`, entry["fabricId"] !== undefined);
      }
      if (entry["ifEligible"] !== undefined && typeof entry["ifEligible"] !== "boolean") {
        throw new Error(`aspectPolicies "${trimmedId}" ifEligible must be boolean.`);
      }
      validateOrderFields(entry, `aspectPolicies "${trimmedId}"`);
      validateConflictsWithArray(entry["conflictsWith"], `aspectPolicies "${trimmedId}"`);
      if (entry["eligibility"] !== undefined) {
        validateEligibilityObject(entry["eligibility"], `aspectPolicies "${trimmedId}"`);
      }
      if (entry["requires"] !== undefined) {
        validateRequiresArray(entry["requires"], `aspectPolicies "${trimmedId}"`);
      }
      if (entry["requireTargetContract"] !== undefined) {
        validateTargetContractObject(entry["requireTargetContract"], `aspectPolicies "${trimmedId}"`);
      }
    }
  }

  if (config.aspectRules !== undefined) {
    if (!isPlainRecord(config.aspectRules)) {
      throw new Error("aspectRules must be a static plain object keyed by aspect name.");
    }
    for (const [aspectName, rule] of Object.entries(config.aspectRules)) {
      if (!aspectName.trim() || !isPlainRecord(rule) || Object.keys(rule).some((k) => !["before", "after", "eligibility", "requires", "conflictsWith", "requireTargetContract"].includes(k))) {
        throw new Error(`Invalid aspectRules entry for "${aspectName}".`);
      }
      validateOrderFields(rule, `aspectRules["${aspectName}"]`);
      validateConflictsWithArray(rule["conflictsWith"], `aspectRules["${aspectName}"]`);
      if (rule["eligibility"] !== undefined) {
        validateEligibilityObject(rule["eligibility"], `aspectRules["${aspectName}"]`);
      }
      if (rule["requires"] !== undefined) {
        validateRequiresArray(rule["requires"], `aspectRules["${aspectName}"]`);
      }
      if (rule["requireTargetContract"] !== undefined) {
        validateTargetContractObject(rule["requireTargetContract"], `aspectRules["${aspectName}"]`);
      }
    }
  }

  if (config.fabrics !== undefined) {
    if (!Array.isArray(config.fabrics)) {
      throw new Error("fabrics must be an array.");
    }
    const seenFabricIds = new Set<string>();
    for (const fabric of config.fabrics as unknown[]) {
      if (
        !isPlainRecord(fabric)
        || Object.keys(fabric).some((k) => !["id", "match", "verify", "weave"].includes(k))
      ) {
        throw new Error("Each fabrics entry must be a static plain object with id and optional match, verify, and weave.");
      }
      const rawId = fabric["id"];
      if (typeof rawId !== "string" || !rawId.trim()) {
        throw new Error("Each fabrics entry requires a non-empty string id.");
      }
      const fabricId = rawId.trim();
      if (seenFabricIds.has(fabricId)) {
        throw new Error(`Duplicate fabrics id "${fabricId}".`);
      }
      seenFabricIds.add(fabricId);
      if (fabric["match"] !== undefined) {
        validateMatchObject(fabric["match"], `fabrics "${fabricId}"`);
      }
      const verify = fabric["verify"];
      const weave = fabric["weave"];
      if (verify === undefined && weave === undefined) {
        throw new Error(`fabrics "${fabricId}" must declare at least verify or weave.`);
      }
      if (verify !== undefined) {
        if (
          !isPlainRecord(verify)
          || Object.keys(verify).some((k) => ![
            "forbidImports", "onlyDependOnModules", "forbidDependOnModules", "onlyDependOnModulesWithTags", "forbidDependOnModulesWithTags",
            "requireCommandGovernance", "requireOperationAspects", "requireRebacGovernance", "requireCacheGovernance", "requireQueueGovernance",
            "forbidSyncHeavyMedia", "forbidLegacyAotPackages", "requireMonomorphicAotShapes", "codeMetrics", "requireImplementContracts",
            "syntaxPatterns", "namingConventions", "forbidControllerWriteSql", "forbidUnguardedMutationRoute", "severity",
          ].includes(k))
        ) {
          throw new Error(`fabrics "${fabricId}" verify contains unsupported properties.`);
        }
        if (verify["syntaxPatterns"] !== undefined) validateSyntaxPatternsArrayConfig(verify["syntaxPatterns"], `fabrics "${fabricId}" verify`);
        if (verify["forbidImports"] !== undefined) {
          if (!isStrings(verify["forbidImports"]) || verify["forbidImports"].length === 0) {
            throw new Error(`fabrics "${fabricId}" verify.forbidImports must be a non-empty array of regex pattern strings.`);
          }
          for (const pat of verify["forbidImports"]) {
            validateRegexString(pat, `fabrics "${fabricId}" verify.forbidImports`);
          }
        }
        for (const depKey of [
          "onlyDependOnModules",
          "forbidDependOnModules",
          "onlyDependOnModulesWithTags",
          "forbidDependOnModulesWithTags",
        ] as const) {
          if (verify[depKey] !== undefined && (!isStrings(verify[depKey]) || verify[depKey].length === 0)) {
            throw new Error(`fabrics "${fabricId}" verify.${depKey} must be a non-empty array of non-empty strings.`);
          }
        }
        if (verify["namingConventions"] !== undefined && !isNamingConventionRuleList(verify["namingConventions"])) {
          validateNamingConventionsObject(verify["namingConventions"], `fabrics "${fabricId}" verify`);
        }
        if (verify["forbidControllerWriteSql"] !== undefined && typeof verify["forbidControllerWriteSql"] !== "boolean") {
          throw new Error(`fabrics "${fabricId}" verify.forbidControllerWriteSql must be boolean.`);
        }
        if (verify["forbidUnguardedMutationRoute"] !== undefined && typeof verify["forbidUnguardedMutationRoute"] !== "boolean") {
          throw new Error(`fabrics "${fabricId}" verify.forbidUnguardedMutationRoute must be boolean.`);
        }
        if (verify["forbidSyncHeavyMedia"] !== undefined && typeof verify["forbidSyncHeavyMedia"] !== "boolean") {
          throw new Error(`fabrics "${fabricId}" verify.forbidSyncHeavyMedia must be boolean.`);
        }
        if (verify["forbidLegacyAotPackages"] !== undefined && typeof verify["forbidLegacyAotPackages"] !== "boolean") {
          throw new Error(`fabrics "${fabricId}" verify.forbidLegacyAotPackages must be boolean.`);
        }
        if (verify["requireMonomorphicAotShapes"] !== undefined && typeof verify["requireMonomorphicAotShapes"] !== "boolean") {
          throw new Error(`fabrics "${fabricId}" verify.requireMonomorphicAotShapes must be boolean.`);
        }
        if (verify["codeMetrics"] !== undefined) {
          const cm = verify["codeMetrics"];
          const allowedCmKeys = [
            "maxModuleLinesOfCode",
            "maxControllerLinesOfCode",
            "maxHandlerLinesOfCode",
            "maxCommandLinesOfCode",
            "maxJobLinesOfCode",
            "maxHandlerStatements",
            "maxCommandStatements",
            "maxJobStatements",
            "maxCyclomaticComplexity",
            "maxHandlerParameters",
            "maxConstructorDeps",
          ];
          if (
            !isPlainRecord(cm)
            || Object.keys(cm).length === 0
            || Object.keys(cm).some((k) => !allowedCmKeys.includes(k))
            || Object.values(cm).some((v) => typeof v !== "number" || !Number.isInteger(v) || v < 1)
          ) {
            throw new Error(`fabrics "${fabricId}" verify.codeMetrics must be a non-empty object of positive integer thresholds.`);
          }
        }
        if (verify["requireCacheGovernance"] !== undefined) {
          const rcg = verify["requireCacheGovernance"];
          if (typeof rcg !== "boolean") {
            if (!isPlainRecord(rcg) || Object.keys(rcg).some((k) => !["requireTenantVary", "requireTagClosure"].includes(k))) {
              throw new Error(`fabrics "${fabricId}" verify.requireCacheGovernance must be boolean or plain object with requireTenantVary, requireTagClosure.`);
            }
            for (const bKey of ["requireTenantVary", "requireTagClosure"] as const) {
              if (rcg[bKey] !== undefined && typeof rcg[bKey] !== "boolean") {
                throw new Error(`fabrics "${fabricId}" verify.requireCacheGovernance.${bKey} must be boolean.`);
              }
            }
          }
        }
        if (verify["requireQueueGovernance"] !== undefined) {
          const rqg = verify["requireQueueGovernance"];
          if (typeof rqg !== "boolean") {
            if (
              !isPlainRecord(rqg)
              || Object.keys(rqg).some((k) => !["requireIdempotency", "requireTimeout", "requireProducerConsumerClosure", "requireRoles"].includes(k))
            ) {
              throw new Error(`fabrics "${fabricId}" verify.requireQueueGovernance must be boolean or plain object.`);
            }
            for (const bKey of ["requireIdempotency", "requireTimeout", "requireProducerConsumerClosure"] as const) {
              if (rqg[bKey] !== undefined && typeof rqg[bKey] !== "boolean") {
                throw new Error(`fabrics "${fabricId}" verify.requireQueueGovernance.${bKey} must be boolean.`);
              }
            }
          }
        }
        if (verify["severity"] !== undefined && verify["severity"] !== "error" && verify["severity"] !== "warn") {
          throw new Error(`fabrics "${fabricId}" verify.severity must be "error" or "warn".`);
        }
        if (verify["requireCommandGovernance"] !== undefined) {
          const rcg = verify["requireCommandGovernance"];
          if (
            !isPlainRecord(rcg)
            || Object.keys(rcg).some((k) => !["requirePermission", "requireAudit", "requireIdempotency", "requireAspects"].includes(k))
          ) {
            throw new Error(`fabrics "${fabricId}" verify.requireCommandGovernance contains unsupported properties.`);
          }
          for (const bKey of ["requirePermission", "requireAudit", "requireIdempotency"] as const) {
            if (rcg[bKey] !== undefined && typeof rcg[bKey] !== "boolean") {
              throw new Error(`fabrics "${fabricId}" verify.requireCommandGovernance.${bKey} must be boolean.`);
            }
          }
          if (rcg["requireAspects"] !== undefined && (!isStrings(rcg["requireAspects"]) || rcg["requireAspects"].length === 0)) {
            throw new Error(`fabrics "${fabricId}" verify.requireCommandGovernance.requireAspects must be a non-empty string array.`);
          }
        }
        if (verify["requireOperationAspects"] !== undefined) {
          if (!Array.isArray(verify["requireOperationAspects"])) {
            throw new Error(`fabrics "${fabricId}" verify.requireOperationAspects must be an array.`);
          }
        }
        if (verify["requireRebacGovernance"] !== undefined) {
          const rrg = verify["requireRebacGovernance"];
          if (typeof rrg !== "boolean") {
            if (
              !isPlainRecord(rrg)
              || Object.keys(rrg).some((k) => !["requireCommandPermission", "requireRouteAuthzAspect", "routeMethods"].includes(k))
            ) {
              throw new Error(`fabrics "${fabricId}" verify.requireRebacGovernance must be a boolean or plain object with requireCommandPermission, requireRouteAuthzAspect, routeMethods.`);
            }
            for (const bKey of ["requireCommandPermission", "requireRouteAuthzAspect"] as const) {
              if (rrg[bKey] !== undefined && typeof rrg[bKey] !== "boolean") {
                throw new Error(`fabrics "${fabricId}" verify.requireRebacGovernance.${bKey} must be boolean.`);
              }
            }
            if (rrg["routeMethods"] !== undefined) {
              const rm = rrg["routeMethods"];
              if (
                !Array.isArray(rm)
                || rm.length === 0
                || (rm as unknown[]).some((m) => typeof m !== "string" || !VALID_HTTP_METHODS.has(m as RouteNode["method"]))
              ) {
                throw new Error(`fabrics "${fabricId}" verify.requireRebacGovernance.routeMethods must be a non-empty array of valid uppercase HTTP methods.`);
              }
            }
          }
        }
        if (verify["namingConventions"] !== undefined && isNamingConventionRuleList(verify["namingConventions"])) {
          for (const item of verify["namingConventions"] as unknown[]) {
            if (
              !isPlainRecord(item)
              || typeof item["target"] !== "string"
              || !["module", "controller", "command", "job", "query", "provider", "permission"].includes(item["target"])
              || Object.keys(item).some((k) => !["target", "pattern", "prefix", "suffix"].includes(k))
            ) {
              throw new Error(`fabrics "${fabricId}" verify.namingConventions entries require valid target and optional pattern/prefix/suffix.`);
            }
          }
        }
        if (verify["requireImplementContracts"] !== undefined) {
          if (!Array.isArray(verify["requireImplementContracts"]) || verify["requireImplementContracts"].length === 0) {
            throw new Error(`fabrics "${fabricId}" verify.requireImplementContracts must be a non-empty array.`);
          }
          for (const item of verify["requireImplementContracts"] as unknown[]) {
            if (
              !isPlainRecord(item)
              || !["controller", "command", "job", "provider"].includes(String(item["target"] ?? ""))
              || Object.keys(item).some((k) => !["target", "classNamePattern", "requireImplements", "requireExtends", "message"].includes(k))
              || (item["requireImplements"] === undefined && item["requireExtends"] === undefined)
            ) {
              throw new Error(`fabrics "${fabricId}" verify.requireImplementContracts entries require valid target and requireImplements/requireExtends.`);
            }
            if (item["classNamePattern"] !== undefined) {
              validateRegexString(item["classNamePattern"], `fabrics "${fabricId}" verify.requireImplementContracts.classNamePattern`);
            }
          }
        }
      }
      if (weave !== undefined) {
        if (!Array.isArray(weave) || weave.length === 0) {
          throw new Error(`fabrics "${fabricId}" weave must be a non-empty array.`);
        }
        for (const [wIdx, wEntry] of (weave as unknown[]).entries()) {
          if (
            !isPlainRecord(wEntry)
            || Object.keys(wEntry).some((k) => ![
              "id",
              "target",
              "aspect",
              "operations",
              "excludeOperations",
              "implements",
              "extendsClasses",
              "httpMethods",
              "pathPrefixes",
              "operationPrefixes",
              "auth",
              "transactional",
              "streaming",
              "ifEligible",
              "before",
              "after",
              "eligibility",
              "requires",
              "conflictsWith",
              "requireTargetContract",
            ].includes(k))
          ) {
            throw new Error(`fabrics "${fabricId}" weave[${wIdx}] contains unsupported properties.`);
          }
          if (wEntry["id"] !== undefined && (typeof wEntry["id"] !== "string" || !wEntry["id"].trim())) {
            throw new Error(`fabrics "${fabricId}" weave[${wIdx}] id must be a non-empty string.`);
          }
          const effectiveWeaveId = typeof wEntry["id"] === "string" ? wEntry["id"].trim() : `${fabricId}#${wIdx}`;
          // Allow re-validating an already-normalized SupaCloudConfig whose lowered policies already carry fabricId
          const alreadyLoweredFromSameFabric = Array.isArray(config.aspectPolicies)
            && (config.aspectPolicies as unknown[]).some(
              (p) => isPlainRecord(p) && p["id"] === effectiveWeaveId && p["fabricId"] === fabricId,
            );
          if (!alreadyLoweredFromSameFabric && seenPolicyIds.has(effectiveWeaveId)) {
            throw new Error(`Duplicate weave policy id "${effectiveWeaveId}" in fabrics "${fabricId}".`);
          }
          seenPolicyIds.add(effectiveWeaveId);
          const wTarget = wEntry["target"];
          if (wTarget !== "route" && wTarget !== "command" && wTarget !== "job") {
            throw new Error(`fabrics "${fabricId}" weave[${wIdx}] target must be "route", "command", or "job".`);
          }
          const wAspect = wEntry["aspect"];
          if (
            !isPlainRecord(wAspect)
            || typeof wAspect["name"] !== "string" || !wAspect["name"].trim()
            || typeof wAspect["from"] !== "string" || !wAspect["from"].trim()
            || Object.keys(wAspect).some((k) => k !== "name" && k !== "from" && k !== "args")
          ) {
            throw new Error(`fabrics "${fabricId}" weave[${wIdx}] aspect requires non-empty static string name and from.`);
          }
          validateOptionalArgsArray(wAspect["args"], `fabrics "${fabricId}" weave[${wIdx}] aspect`);
          for (const strArrKey of ["operations", "excludeOperations", "pathPrefixes", "operationPrefixes"] as const) {
            if (wEntry[strArrKey] !== undefined && (!isStrings(wEntry[strArrKey]) || wEntry[strArrKey].length === 0)) {
              throw new Error(`fabrics "${fabricId}" weave[${wIdx}] ${strArrKey} must be a non-empty string array.`);
            }
          }
          if (wEntry["httpMethods"] !== undefined) {
            const hm = wEntry["httpMethods"];
            if (
              !Array.isArray(hm)
              || hm.length === 0
              || (hm as unknown[]).some((m) => typeof m !== "string" || !VALID_HTTP_METHODS.has(m as RouteNode["method"]))
            ) {
              throw new Error(`fabrics "${fabricId}" weave[${wIdx}] httpMethods must be a non-empty array of valid uppercase HTTP methods.`);
            }
          }
          if (wEntry["auth"] !== undefined) {
            const au = wEntry["auth"];
            if (
              !Array.isArray(au)
              || au.length === 0
              || (au as unknown[]).some((a) => typeof a !== "string" || !VALID_ROUTE_AUTH.has(a as RouteAuth))
            ) {
              throw new Error(`fabrics "${fabricId}" weave[${wIdx}] auth must be a non-empty array of "public" | "authenticated" | "permission".`);
            }
          }
          for (const boolKey of ["transactional", "streaming", "ifEligible"] as const) {
            if (wEntry[boolKey] !== undefined && typeof wEntry[boolKey] !== "boolean") {
              throw new Error(`fabrics "${fabricId}" weave[${wIdx}] ${boolKey} must be boolean.`);
            }
          }
          validateOrderFields(wEntry, `fabrics "${fabricId}" weave[${wIdx}]`);
          validateConflictsWithArray(wEntry["conflictsWith"], `fabrics "${fabricId}" weave[${wIdx}]`);
          if (wEntry["eligibility"] !== undefined) {
            validateEligibilityObject(wEntry["eligibility"], `fabrics "${fabricId}" weave[${wIdx}]`);
          }
          if (wEntry["requires"] !== undefined) {
            validateRequiresArray(wEntry["requires"], `fabrics "${fabricId}" weave[${wIdx}]`);
          }
          if (wEntry["requireTargetContract"] !== undefined) {
            validateTargetContractObject(wEntry["requireTargetContract"], `fabrics "${fabricId}" weave[${wIdx}]`);
          }
        }
      }
    }
  }
  if (config.cacheGovernance !== undefined) validateCacheGovernanceConfig(config.cacheGovernance);
  if (config.platformRequirements !== undefined) validatePlatformRequirementsConfig(config.platformRequirements);
  if (config.envSchema !== undefined) {
    if (!isRecord(config.envSchema)) {
      throw new Error("envSchema must be a record of variable rules.");
    }
    for (const [key, rule] of Object.entries(config.envSchema)) {
      if (!/^[A-Z0-9_]+$/.test(key) || !isRecord(rule)) {
        throw new Error(`Invalid envSchema entry for ${key}.`);
      }
    }
  }
}

export function resolveSupacloudConfig(
  config: SupaCloudConfig = {},
  cwd = process.cwd(),
): {
  rootDir: string;
  outDir: string;
  include: string[];
  strict: boolean;
  strictDeprecations?: boolean;
  requireRouteContracts: boolean;
  requireRoutePermissions: boolean;
  permissions?: NonNullable<CompileOptions["permissions"]>;
  generateClient: boolean;
  standaloneClientTypes?: boolean;
  generateWebMcp?: boolean;
  webMcp?: WebMcpOptions;
  generateOpenApi: boolean;
  openApi?: NonNullable<CompileOptions["openApi"]>;
  generatePermissions: boolean;
  moduleBoundaryPreset: ModuleBoundaryPresetName;
  commandCapabilities?: CommandExecutionCapabilities;
  moduleBoundaries?: NonNullable<CompileOptions["moduleBoundaries"]>;
  typeSafety?: NonNullable<CompileOptions["typeSafety"]>;
  databaseGovernance?: NonNullable<CompileOptions["databaseGovernance"]>;
  zmodel?: string;
  generateFeatureManifest?: boolean;
  generateCommandContracts?: boolean;
  generateFactories?: boolean;
  generateUiCatalog?: boolean;
  generateRlsMatrixTests?: boolean;
  generateAiDigest?: boolean;
  generateAspectIntrospection?: boolean;
  generateFsm?: boolean;
  generateHybridSearch?: boolean;
  generateDevPersonas?: boolean;
  generateContractSnapshot?: boolean;
  generateCacheTags?: boolean;
  generateQueryBridge?: boolean;
  generateOutboxEvents?: boolean;
  generateApprovals?: boolean;
  generateApiSmoke?: boolean;
  generateI18n?: boolean;
  generateOfficeContracts?: boolean;
  generateSqlRowMappers?: boolean;
  publishAot?: PublishAotSetting;
  aotProfile?: AotGovernanceProfile;
  pureAot?: boolean;
  omitRuntimeSchemas?: boolean;
  generateRouteValidators?: boolean;
  generateRouteDecoders?: boolean;
  generateResponseSerializers?: boolean;
  generateValidators?: boolean;
  warnOnAotFallback?: boolean;
  requireStaticAot?: boolean;
  aotDependencies?: AotDependencyPolicyConfig;
  allowRouteCommandBindings?: boolean;
  disallowControllerDirectDb: boolean;
  detectOrphanModules: boolean;
  effect?: NonNullable<CompileOptions["effect"]>;
  treeShakeUnusedProviders: boolean;
  graphql?: GraphqlOptions;
  governance?: GovernanceProfileName;
  architectureRules?: readonly ArchitectureRule[];
  envSchema?: EnvSchemaConfig;
  hygiene?: SliceHygieneOptions;
  defaultAspects?: DefaultAspectsConfig;
  aspectPolicies?: readonly AspectPolicyConfig[];
  aspectRules?: AspectRulesMap;
  fabrics?: readonly FabricConfig[];
  strictExplicitAspectOrder?: boolean;
  contracts?: readonly ContractValidatorSpec[];
  storageBuckets?: readonly StorageBucketContractSpec[];
  cacheGovernance?: CacheGovernanceOptions;
  queueGovernance?: QueueGovernanceOptions;
  imagePresets?: readonly ImagePresetSpec[];
} {
  const resolved = defineSupacloudConfig(config);
  return {
    rootDir: resolve(cwd, resolved.root ?? DEFAULT_SUPACLOUD_CONFIG.root),
    outDir: resolve(cwd, resolved.outDir ?? DEFAULT_SUPACLOUD_CONFIG.outDir),
    include: [...(resolved.include ?? DEFAULT_SUPACLOUD_CONFIG.include)],
    strict: resolved.strict ?? DEFAULT_SUPACLOUD_CONFIG.strict,
    ...(resolved.strictDeprecations === undefined ? {} : { strictDeprecations: resolved.strictDeprecations }),
    requireRouteContracts: resolved.requireRouteContracts ?? DEFAULT_SUPACLOUD_CONFIG.requireRouteContracts,
    requireRoutePermissions: resolved.requireRoutePermissions ?? DEFAULT_SUPACLOUD_CONFIG.requireRoutePermissions,
    ...(resolved.permissions === undefined ? {} : { permissions: resolved.permissions }),
    generateClient: resolved.generateClient ?? DEFAULT_SUPACLOUD_CONFIG.generateClient,
    ...(resolved.standaloneClientTypes === undefined ? {} : { standaloneClientTypes: resolved.standaloneClientTypes }),
    ...(resolved.generateWebMcp === undefined ? {} : { generateWebMcp: resolved.generateWebMcp }),
    ...(resolved.webMcp === undefined ? {} : { webMcp: resolved.webMcp }),
    generateOpenApi: resolved.generateOpenApi ?? DEFAULT_SUPACLOUD_CONFIG.generateOpenApi,
    ...(resolved.openApi === undefined ? {} : { openApi: resolved.openApi }),
    generatePermissions: resolved.generatePermissions ?? DEFAULT_SUPACLOUD_CONFIG.generatePermissions,
    moduleBoundaryPreset: resolved.moduleBoundaryPreset ?? DEFAULT_SUPACLOUD_CONFIG.moduleBoundaryPreset,
    commandCapabilities: resolved.commandCapabilities ?? DEFAULT_SUPACLOUD_CONFIG.commandCapabilities,
    ...(resolved.moduleBoundaries ? { moduleBoundaries: resolved.moduleBoundaries } : {}),
    ...(resolved.typeSafety ? { typeSafety: resolved.typeSafety } : {}),
    ...(resolved.databaseGovernance === undefined ? {} : {
      databaseGovernance: {
        ...resolved.databaseGovernance,
        projectRoot: resolve(cwd, resolved.databaseGovernance.projectRoot ?? "."),
      },
    }),
    ...(resolved.zmodel === undefined ? {} : { zmodel: resolve(cwd, resolved.zmodel) }),
    ...(resolved.generateFeatureManifest === undefined ? {} : { generateFeatureManifest: resolved.generateFeatureManifest }),
    ...(resolved.generateCommandContracts === undefined ? {} : { generateCommandContracts: resolved.generateCommandContracts }),
    ...(resolved.generateFactories === undefined ? {} : { generateFactories: resolved.generateFactories }),
    ...(resolved.generateUiCatalog === undefined ? {} : { generateUiCatalog: resolved.generateUiCatalog }),
    ...(resolved.generateRlsMatrixTests === undefined ? {} : { generateRlsMatrixTests: resolved.generateRlsMatrixTests }),
    ...(resolved.generateAiDigest === undefined ? {} : { generateAiDigest: resolved.generateAiDigest }),
    ...(resolved.generateAspectIntrospection === undefined ? {} : { generateAspectIntrospection: resolved.generateAspectIntrospection }),
    ...(resolved.generateFsm === undefined ? {} : { generateFsm: resolved.generateFsm }),
    ...(resolved.generateHybridSearch === undefined ? {} : { generateHybridSearch: resolved.generateHybridSearch }),
    ...(resolved.generateDevPersonas === undefined ? {} : { generateDevPersonas: resolved.generateDevPersonas }),
    ...(resolved.generateContractSnapshot === undefined ? {} : { generateContractSnapshot: resolved.generateContractSnapshot }),
    ...(resolved.generateCacheTags === undefined ? {} : { generateCacheTags: resolved.generateCacheTags }),
    ...(resolved.generateQueryBridge === undefined ? {} : { generateQueryBridge: resolved.generateQueryBridge }),
    ...(resolved.generateOutboxEvents === undefined ? {} : { generateOutboxEvents: resolved.generateOutboxEvents }),
    ...(resolved.generateApprovals === undefined ? {} : { generateApprovals: resolved.generateApprovals }),
    ...(resolved.generateApiSmoke === undefined ? {} : { generateApiSmoke: resolved.generateApiSmoke }),
    ...(resolved.generateI18n === undefined ? {} : { generateI18n: resolved.generateI18n }),
    ...(resolved.generateOfficeContracts === undefined ? {} : { generateOfficeContracts: resolved.generateOfficeContracts }),
    ...(resolved.generateSqlRowMappers === undefined ? {} : { generateSqlRowMappers: resolved.generateSqlRowMappers }),
    ...(resolved.publishAot === undefined ? {} : { publishAot: resolved.publishAot }),
    ...(resolved.aotProfile === undefined ? {} : { aotProfile: resolved.aotProfile }),
    ...(resolved.pureAot === undefined ? {} : { pureAot: resolved.pureAot }),
    ...(resolved.omitRuntimeSchemas === undefined ? {} : { omitRuntimeSchemas: resolved.omitRuntimeSchemas }),
    ...(resolved.generateRouteValidators === undefined ? {} : { generateRouteValidators: resolved.generateRouteValidators }),
    ...(resolved.generateRouteDecoders === undefined ? {} : { generateRouteDecoders: resolved.generateRouteDecoders }),
    ...(resolved.generateResponseSerializers === undefined ? {} : { generateResponseSerializers: resolved.generateResponseSerializers }),
    ...(resolved.generateValidators === undefined ? {} : { generateValidators: resolved.generateValidators }),
    ...(resolved.warnOnAotFallback === undefined ? {} : { warnOnAotFallback: resolved.warnOnAotFallback }),
    ...(resolved.requireStaticAot === undefined ? {} : { requireStaticAot: resolved.requireStaticAot }),
    ...(resolved.aotDependencies === undefined ? {} : { aotDependencies: resolved.aotDependencies }),
    ...(resolved.allowRouteCommandBindings === undefined ? {} : { allowRouteCommandBindings: resolved.allowRouteCommandBindings }),
    disallowControllerDirectDb: resolved.disallowControllerDirectDb ?? DEFAULT_SUPACLOUD_CONFIG.disallowControllerDirectDb,
    detectOrphanModules: resolved.detectOrphanModules ?? DEFAULT_SUPACLOUD_CONFIG.detectOrphanModules,
    effect: resolved.effect === undefined
      ? { ...DEFAULT_SUPACLOUD_CONFIG.effect }
      : { ...DEFAULT_SUPACLOUD_CONFIG.effect, ...resolved.effect },
    treeShakeUnusedProviders: resolved.treeShakeUnusedProviders ?? DEFAULT_SUPACLOUD_CONFIG.treeShakeUnusedProviders,
    ...(resolved.governance ? { governance: resolved.governance } : {}),
    ...(resolved.architectureRules ? { architectureRules: resolved.architectureRules } : {}),
    ...(resolved.envSchema ? { envSchema: resolved.envSchema } : {}),
    ...(resolved.hygiene ? { hygiene: resolved.hygiene } : {}),
    ...(resolved.defaultAspects ? { defaultAspects: resolved.defaultAspects } : {}),
    ...(resolved.aspectPolicies !== undefined ? { aspectPolicies: resolved.aspectPolicies } : {}),
    ...(resolved.aspectRules !== undefined ? { aspectRules: resolved.aspectRules } : {}),
    ...(resolved.fabrics !== undefined ? { fabrics: resolved.fabrics } : {}),
    ...(resolved.strictExplicitAspectOrder !== undefined ? { strictExplicitAspectOrder: resolved.strictExplicitAspectOrder } : {}),
    ...(resolved.contracts !== undefined ? { contracts: resolved.contracts } : {}),
    ...(resolved.storageBuckets !== undefined ? { storageBuckets: resolved.storageBuckets } : {}),
    ...(resolved.cacheGovernance !== undefined ? { cacheGovernance: resolved.cacheGovernance } : {}),
    ...(resolved.queueGovernance !== undefined ? { queueGovernance: resolved.queueGovernance } : {}),
    ...(resolved.imagePresets !== undefined ? { imagePresets: resolved.imagePresets } : {}),
    ...(resolved.platformRequirements !== undefined ? { platformRequirements: resolved.platformRequirements } : {}),
    ...(resolved.graphql === undefined || resolved.graphql === false ? {} : { graphql: {
      ...resolved.graphql,
      schema: resolve(cwd, resolved.graphql.schema),
    } }),
  };
}

function isMissingCompilerPackageError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("@supacloud/compiler") && (
    message.includes("Cannot find module")
    || message.includes("Cannot find package")
    || message.includes("ERR_MODULE_NOT_FOUND")
  );
}

const fileImportInitialRev = new Map<string, string>();
const transpiledConfigCache = new Map<string, SupaCloudConfig>();

function rewriteConfigSpecifiers(source: string, configPath: string): string {
  const baseUrl = pathToFileURL(resolve(configPath, "..")).href.replace(/\/?$/, "/");
  return source
    .replace(/from\s+(["'])@supacloud\/compiler\1/g, `from ${JSON.stringify(import.meta.url)}`)
    .replace(/from\s+(["'])(\.\.?\/[^"']+)\1/g, (_m, _q, rel: string) =>
      `from ${JSON.stringify(new URL(rel, baseUrl).href)}`,
    );
}

async function importConfigModule(configPath: string): Promise<SupaCloudConfig> {
  const imported = await import(pathToFileURL(configPath).href) as {
    default?: SupaCloudConfig;
  };
  return defineSupacloudConfig(imported.default ?? {});
}

async function importConfigViaTempModule(raw: string, configPath: string, rev: string): Promise<SupaCloudConfig> {
  const cacheKey = `${configPath}\0${rev}`;
  const cached = transpiledConfigCache.get(cacheKey);
  if (cached) return cached;
  const rewritten = rewriteConfigSpecifiers(raw, configPath);
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  const transpiled = transpiler.transformSync(rewritten);
  const directory = await mkdtemp(join(tmpdir(), "supacloud-config-"));
  const modulePath = join(directory, `config-${rev}.mjs`);
  await writeFile(modulePath, transpiled);
  try {
    const parsed = await importConfigModule(modulePath);
    transpiledConfigCache.set(cacheKey, parsed);
    return parsed;
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function loadSupacloudConfig(cwd = process.cwd()): Promise<SupaCloudConfig> {
  const candidates = [
    join(cwd, "supacloud.config.ts"),
    join(cwd, "supacloud.config.mts"),
    join(cwd, "supacloud.config.js"),
    join(cwd, "supacloud.config.mjs"),
  ];
  const configPath = candidates.find((candidate) => existsSync(candidate));
  if (!configPath) return defineSupacloudConfig();
  const raw = await readFile(configPath, "utf8");
  const rev = createHash("sha256").update(raw).digest("hex").slice(0, 16);
  const initialFileRev = fileImportInitialRev.get(configPath);
  if (initialFileRev !== undefined && initialFileRev !== rev) {
    return importConfigViaTempModule(raw, configPath, rev);
  }
  try {
    const loaded = await importConfigModule(configPath);
    if (initialFileRev === undefined) {
      fileImportInitialRev.set(configPath, rev);
    }
    return loaded;
  } catch (error) {
    if (!isMissingCompilerPackageError(error)) throw error;
    return importConfigViaTempModule(raw, configPath, rev);
  }
}

export function compileOptionsFromConfig(
  config: SupaCloudConfig,
  cwd = process.cwd(),
): CompileOptions {
  return resolveSupacloudConfig(config, cwd);
}
