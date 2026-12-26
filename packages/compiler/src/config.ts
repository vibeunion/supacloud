import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { assertGraphqlOptions } from "./graphql-options";
import { assertDatabaseGovernance } from "./database-governance";
import { parseDeliveryOptions, type DeliveryOptions } from "./delivery-schema";
import { antiSpaghettiRulesForGovernance, type ArchitectureRule, type EnvSchemaConfig } from "./architecture-governance";
import type {
  AotGovernanceProfile,
  AspectPolicyConfig,
  CommandExecutionCapabilities,
  CompileOptions,
  CompilerHostTarget,
  DefaultAspectsConfig,
  GovernanceProfileName,
  GraphqlOptions,
  ModuleBoundaryPresetName,
  SliceHygieneOptions,
  WebMcpOptions,
} from "./types";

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
  /** Controlled pure `bun-native` AOT governance tier (`"balanced"` L1 default vs `"strict"` L2 Pure-AOT). */
  aotProfile?: AotGovernanceProfile;
  pureAot?: boolean;
  hostTarget?: CompilerHostTarget;
  omitRuntimeSchemas?: boolean;
  generateRouteValidators?: boolean;
  generateRouteDecoders?: boolean;
  generateResponseSerializers?: boolean;
  generateValidators?: boolean;
  warnOnAotFallback?: boolean;
  requireStaticAot?: boolean;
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
}

export const DEFAULT_SUPACLOUD_CONFIG: Required<Omit<
  SupaCloudConfig,
  "include" | "moduleBoundaryPreset" | "moduleBoundaries" | "typeSafety" | "delivery"
  | "allowRouteCommandBindings" | "openApi" | "effect" | "architectureRules" | "envSchema"
  | "zmodel" | "generateFeatureManifest" | "generateCommandContracts" | "generateFactories"
  | "generateUiCatalog" | "generateRlsMatrixTests" | "generateAiDigest"
  | "generateFsm" | "generateHybridSearch" | "generateDevPersonas" | "generateContractSnapshot"
  | "generateCacheTags" | "generateQueryBridge" | "generateOutboxEvents" | "generateApprovals"
  | "generateApiSmoke" | "generateI18n" | "generateOfficeContracts"
  | "aotProfile" | "pureAot" | "omitRuntimeSchemas" | "generateRouteValidators" | "generateRouteDecoders" | "generateResponseSerializers" | "generateValidators"
  | "warnOnAotFallback" | "requireStaticAot"
  | "standaloneClientTypes" | "generateWebMcp" | "webMcp"
  | "governance" | "hygiene" | "defaultAspects" | "aspectPolicies" | "permissions" | "strictDeprecations"
>> & {
  include: string[];
  moduleBoundaryPreset: ModuleBoundaryPresetName;
  effect: NonNullable<CompileOptions["effect"]>;
} = {
  hostTarget: "bun-native",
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
  readonly hostTarget: "bun-native";
  readonly warnOnAotFallback: boolean;
  readonly requireStaticAot: boolean;
  readonly omitRuntimeSchemas: boolean;
  readonly pureAot: boolean;
  readonly generateRouteValidators?: true;
  readonly generateRouteDecoders?: true;
  readonly generateResponseSerializers?: true;
}

export const AOT_GOVERNANCE_PROFILES: Readonly<Record<AotGovernanceProfile, AotGovernanceProfileDefaults>> = Object.freeze({
  balanced: Object.freeze({
    profile: "balanced",
    hostTarget: "bun-native",
    warnOnAotFallback: true,
    requireStaticAot: false,
    omitRuntimeSchemas: true,
    pureAot: false,
  }),
  strict: Object.freeze({
    profile: "strict",
    hostTarget: "bun-native",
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
  if (profile !== "balanced" && profile !== "strict") {
    throw new Error(`Unsupported aotProfile: ${String(profile)}. Expected "balanced" | "strict".`);
  }
  return { ...AOT_GOVERNANCE_PROFILES[profile] };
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

export function defineSupacloudConfig(config: SupaCloudConfig = {}): SupaCloudConfig {
  if (config.databaseGovernance !== undefined) assertDatabaseGovernance(config.databaseGovernance);
  const parsedDelivery = config.delivery !== undefined ? parseDeliveryOptions(config.delivery) : undefined;
  if (config.graphql !== undefined && config.graphql !== false) assertGraphqlOptions(config.graphql);
  validateGovernanceConfig(config);
  if (config.aotProfile !== undefined && parsedDelivery?.build?.legacyAllowRuntimeEval === true) {
    throw new Error(`aotProfile ("${config.aotProfile}") enforces strict zero-eval bundles; delivery.build.legacyAllowRuntimeEval is forbidden.`);
  }
  if (config.pureAot === true && parsedDelivery?.build?.legacyAllowRuntimeEval === true) {
    throw new Error("pureAot forbids delivery.build.legacyAllowRuntimeEval.");
  }
  const aotDefaults = config.aotProfile === undefined
    ? undefined
    : resolveAotGovernanceProfile(config.aotProfile);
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
  const mergedArchRules = config.architectureRules ?? profileDefaults?.architectureRules;
  const mergedDbGov = config.databaseGovernance ?? profileDefaults?.databaseGovernance ?? DEFAULT_SUPACLOUD_CONFIG.databaseGovernance;
  return {
    ...DEFAULT_SUPACLOUD_CONFIG,
    ...(profileDefaults ? {
      strict: profileDefaults.strict,
      moduleBoundaryPreset: profileDefaults.moduleBoundaryPreset,
    } : {}),
    ...(aotDefaults ? {
      hostTarget: aotDefaults.hostTarget,
      warnOnAotFallback: aotDefaults.warnOnAotFallback,
      requireStaticAot: aotDefaults.requireStaticAot,
      omitRuntimeSchemas: aotDefaults.omitRuntimeSchemas,
      pureAot: aotDefaults.pureAot,
      ...(aotDefaults.generateRouteValidators ? { generateRouteValidators: true } : {}),
      ...(aotDefaults.generateRouteDecoders ? { generateRouteDecoders: true } : {}),
      ...(aotDefaults.generateResponseSerializers ? { generateResponseSerializers: true } : {}),
    } : {}),
    ...config,
    ...(aotDefaults ? { hostTarget: "bun-native" as const } : {}),
    databaseGovernance: mergedDbGov,
    include: config.include ?? [...DEFAULT_SUPACLOUD_CONFIG.include],
    graphql: config.graphql ?? DEFAULT_SUPACLOUD_CONFIG.graphql,
    effect: mergedEffect,
    ...(mergedArchRules !== undefined ? { architectureRules: mergedArchRules } : {}),
    ...(mergedHygiene !== undefined ? { hygiene: mergedHygiene } : {}),
  };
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
  zmodel?: unknown;
  generateFeatureManifest?: unknown;
  generateCommandContracts?: unknown;
  generateFactories?: unknown;
  generateUiCatalog?: unknown;
  generateRlsMatrixTests?: unknown;
  generateAiDigest?: unknown;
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
      || Object.keys(rules).some((key) => !["scanProductionSource", "noAnyInGenerated", "exclude", "allowAlternativeLibraries"].includes(key))
      || (rules["scanProductionSource"] !== undefined && typeof rules["scanProductionSource"] !== "boolean")
      || (rules["noAnyInGenerated"] !== undefined && typeof rules["noAnyInGenerated"] !== "boolean")
      || (rules["exclude"] !== undefined && !isStrings(rules["exclude"]))
      || (rules["allowAlternativeLibraries"] !== undefined && !isStrings(rules["allowAlternativeLibraries"]))) {
      throw new Error("typeSafety accepts boolean scanProductionSource/noAnyInGenerated and string arrays exclude/allowAlternativeLibraries.");
    }
  }
  for (const key of ["allowRouteCommandBindings", "requireRoutePermissions", "strictDeprecations", "disallowControllerDirectDb", "detectOrphanModules", "generateFeatureManifest", "generateCommandContracts", "generateFactories", "generateUiCatalog", "generateRlsMatrixTests", "generateAiDigest", "generateFsm", "generateHybridSearch", "generateDevPersonas", "generateContractSnapshot", "generateCacheTags", "generateQueryBridge", "generateOutboxEvents", "generateApprovals", "generateApiSmoke", "generateI18n", "generateOfficeContracts", "pureAot", "omitRuntimeSchemas", "generateRouteValidators", "generateRouteDecoders", "generateResponseSerializers", "generateValidators", "warnOnAotFallback", "requireStaticAot", "standaloneClientTypes", "generateWebMcp"] as const) {
    if (config[key] !== undefined && typeof config[key] !== "boolean") throw new Error(`${key} must be a boolean.`);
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
  if (config.hostTarget !== undefined && config.hostTarget !== "elysia" && config.hostTarget !== "bun-native") {
    throw new Error("hostTarget must be \"elysia\" or \"bun-native\".");
  }
  if (config.aotProfile !== undefined) {
    if (config.aotProfile !== "balanced" && config.aotProfile !== "strict") {
      throw new Error(`Unsupported aotProfile: ${String(config.aotProfile)}. Expected "balanced" | "strict".`);
    }
    if (config.hostTarget !== undefined && config.hostTarget !== "bun-native") {
      throw new Error(`aotProfile ("${config.aotProfile}") enforces pure "bun-native" hostTarget; "${String(config.hostTarget)}" is forbidden.`);
    }
    if (config.aotProfile === "strict") {
      for (const invariantKey of [
        "requireStaticAot",
        "warnOnAotFallback",
        "omitRuntimeSchemas",
        "generateRouteValidators",
        "generateRouteDecoders",
        "generateResponseSerializers",
      ] as const) {
        if (config[invariantKey] === false) {
          throw new Error(`aotProfile "strict" forbids weakening static AOT invariant "${invariantKey}: false".`);
        }
      }
      if (config.pureAot === false) {
        throw new Error(`aotProfile "strict" forbids disabling "pureAot: false".`);
      }
    }
  }
  if (config.pureAot === true && config.hostTarget === "elysia") {
    throw new Error("pureAot supports only pure \"bun-native\" hostTarget; \"elysia\" is forbidden.");
  }
  if (config.permissions !== undefined) {
    if (!isRecord(config.permissions)
      || Object.keys(config.permissions).some((key) => key !== "syntax")
      || (config.permissions["syntax"] !== undefined
        && config.permissions["syntax"] !== "colon" && config.permissions["syntax"] !== "dot")) {
      throw new Error("permissions only supports syntax: \"colon\" | \"dot\".");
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
        "forbid-import",
        "require-command-governance",
        "forbid-controller-write-sql",
        "forbid-shared-business-io",
        "forbid-unowned-src-files",
        "forbid-client-write-bypass",
        "forbid-cross-feature-table-write",
        "forbid-cross-feature-deep-import",
        "forbid-unguarded-mutation-route",
      ].includes(rule["kind"])) {
        throw new Error(`Unsupported architectureRules kind: ${rule["kind"]}`);
      }
    }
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
          || Object.keys(item).some((k) => k !== "name" && k !== "from")
        ) {
          throw new Error(`Each defaultAspects.${boundary} entry requires non-empty string name and from.`);
        }
      }
    }
  }
  if (config.aspectPolicies !== undefined) {
    const isPlainRecord = (value: unknown): value is Record<string, unknown> => {
      if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
      const proto: unknown = Object.getPrototypeOf(value);
      return proto === Object.prototype || proto === null;
    };
    if (!Array.isArray(config.aspectPolicies)) {
      throw new Error("aspectPolicies must be an array.");
    }
    const seenPolicyIds = new Set<string>();
    for (const entry of config.aspectPolicies as unknown[]) {
      if (
        !isPlainRecord(entry)
        || Object.keys(entry).some((key) => !["id", "target", "aspect", "match"].includes(key))
      ) {
        throw new Error("Each aspectPolicies entry must be a static object with id, target, aspect, and optional match.");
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
        || Object.keys(aspect).some((k) => k !== "name" && k !== "from")
      ) {
        throw new Error(`aspectPolicies "${trimmedId}" aspect requires non-empty static string name and from.`);
      }
      const match = entry["match"];
      if (match !== undefined) {
        if (
          !isPlainRecord(match)
          || Object.keys(match).some((key) => !["modules", "operations", "tags"].includes(key))
        ) {
          throw new Error(`aspectPolicies "${trimmedId}" match only supports static string arrays modules, operations, and tags.`);
        }
        for (const selectorKey of ["modules", "operations", "tags"] as const) {
          const selectorVal = match[selectorKey];
          if (selectorVal === undefined) continue;
          if (!isStrings(selectorVal) || selectorVal.length === 0) {
            throw new Error(`aspectPolicies "${trimmedId}" match.${selectorKey} must be a non-empty array of non-empty strings.`);
          }
        }
      }
    }
  }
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
  aotProfile?: AotGovernanceProfile;
  pureAot?: boolean;
  hostTarget?: CompilerHostTarget;
  omitRuntimeSchemas?: boolean;
  generateRouteValidators?: boolean;
  generateRouteDecoders?: boolean;
  generateResponseSerializers?: boolean;
  generateValidators?: boolean;
  warnOnAotFallback?: boolean;
  requireStaticAot?: boolean;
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
    ...(resolved.aotProfile === undefined ? {} : { aotProfile: resolved.aotProfile }),
    ...(resolved.pureAot === undefined ? {} : { pureAot: resolved.pureAot }),
    ...(resolved.hostTarget === undefined ? {} : { hostTarget: resolved.hostTarget }),
    ...(resolved.omitRuntimeSchemas === undefined ? {} : { omitRuntimeSchemas: resolved.omitRuntimeSchemas }),
    ...(resolved.generateRouteValidators === undefined ? {} : { generateRouteValidators: resolved.generateRouteValidators }),
    ...(resolved.generateRouteDecoders === undefined ? {} : { generateRouteDecoders: resolved.generateRouteDecoders }),
    ...(resolved.generateResponseSerializers === undefined ? {} : { generateResponseSerializers: resolved.generateResponseSerializers }),
    ...(resolved.generateValidators === undefined ? {} : { generateValidators: resolved.generateValidators }),
    ...(resolved.warnOnAotFallback === undefined ? {} : { warnOnAotFallback: resolved.warnOnAotFallback }),
    ...(resolved.requireStaticAot === undefined ? {} : { requireStaticAot: resolved.requireStaticAot }),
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
