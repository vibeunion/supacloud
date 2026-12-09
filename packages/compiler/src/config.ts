import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { assertGraphqlOptions } from "./graphql-options";
import { assertDatabaseGovernance } from "./database-governance";
import { parseDeliveryOptions, type DeliveryOptions } from "./delivery-schema";
import type { ArchitectureRule, EnvSchemaConfig } from "./architecture-governance";
import type {
  CommandExecutionCapabilities,
  CompileOptions,
  GraphqlOptions,
  ModuleBoundaryPresetName,
} from "./types";

export interface SupaCloudConfig {
  /** Local delivery configuration; does not authorize deployment. */
  delivery?: DeliveryOptions;
  /** Opt-in outside app init. Schema is configuration-relative; documents are root-relative. */
  graphql?: GraphqlOptions | false;
  root?: string;
  outDir?: string;
  include?: string[];
  strict?: boolean;
  requireRouteContracts?: boolean;
  generateClient?: boolean;
  generateOpenApi?: boolean;
  openApi?: NonNullable<CompileOptions["openApi"]>;
  generatePermissions?: boolean;
  moduleBoundaryPreset?: ModuleBoundaryPresetName;
  moduleBoundaries?: NonNullable<CompileOptions["moduleBoundaries"]>;
  typeSafety?: NonNullable<CompileOptions["typeSafety"]>;
  databaseGovernance?: NonNullable<CompileOptions["databaseGovernance"]>;
  zmodel?: string;
  generateFeatureManifest?: boolean;
  allowRouteCommandBindings?: boolean;
  disallowControllerDirectDb?: boolean;
  detectOrphanModules?: boolean;
  effect?: NonNullable<CompileOptions["effect"]>;
  commandCapabilities?: CommandExecutionCapabilities;
  treeShakeUnusedProviders?: boolean;
  architectureRules?: ArchitectureRule[];
  envSchema?: EnvSchemaConfig;
}

export const DEFAULT_SUPACLOUD_CONFIG: Required<Omit<
  SupaCloudConfig,
  "include" | "moduleBoundaryPreset" | "moduleBoundaries" | "typeSafety" | "delivery"
  | "allowRouteCommandBindings" | "openApi" | "effect" | "architectureRules" | "envSchema"
  | "zmodel" | "generateFeatureManifest"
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

export function defineSupacloudConfig(config: SupaCloudConfig = {}): SupaCloudConfig {
  if (config.databaseGovernance !== undefined) assertDatabaseGovernance(config.databaseGovernance);
  if (config.delivery !== undefined) parseDeliveryOptions(config.delivery);
  if (config.graphql !== undefined && config.graphql !== false) assertGraphqlOptions(config.graphql);
  validateGovernanceConfig(config);
  return {
    ...DEFAULT_SUPACLOUD_CONFIG,
    ...config,
    include: config.include ?? [...DEFAULT_SUPACLOUD_CONFIG.include],
    graphql: config.graphql ?? DEFAULT_SUPACLOUD_CONFIG.graphql,
    effect: config.effect === undefined
      ? { ...DEFAULT_SUPACLOUD_CONFIG.effect }
      : { ...DEFAULT_SUPACLOUD_CONFIG.effect, ...config.effect },
  };
}

/** Configuration modules are executable inputs; reject invalid new rule options before compiling. */
function validateGovernanceConfig(config: {
  commandCapabilities?: unknown;
  moduleBoundaries?: unknown;
  typeSafety?: unknown;
  allowRouteCommandBindings?: unknown;
  disallowControllerDirectDb?: unknown;
  detectOrphanModules?: unknown;
  effect?: unknown;
  architectureRules?: unknown;
  envSchema?: unknown;
  zmodel?: unknown;
  generateFeatureManifest?: unknown;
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
  for (const key of ["allowRouteCommandBindings", "disallowControllerDirectDb", "detectOrphanModules", "generateFeatureManifest"] as const) {
    if (config[key] !== undefined && typeof config[key] !== "boolean") throw new Error(`${key} must be a boolean.`);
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
  if (config.architectureRules !== undefined) {
    if (!Array.isArray(config.architectureRules)) {
      throw new Error("architectureRules must be an array.");
    }
    for (const rule of Array.from(config.architectureRules) as unknown[]) {
      if (!isRecord(rule) || typeof rule["id"] !== "string" || typeof rule["kind"] !== "string") {
        throw new Error("Each architectureRules entry requires string id and kind.");
      }
      if (!["forbid-import", "require-command-governance", "forbid-controller-write-sql"].includes(rule["kind"])) {
        throw new Error(`Unsupported architectureRules kind: ${rule["kind"]}`);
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
  requireRouteContracts: boolean;
  generateClient: boolean;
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
  allowRouteCommandBindings?: boolean;
  disallowControllerDirectDb: boolean;
  detectOrphanModules: boolean;
  effect?: NonNullable<CompileOptions["effect"]>;
  treeShakeUnusedProviders: boolean;
  graphql?: GraphqlOptions;
  architectureRules?: ArchitectureRule[];
  envSchema?: EnvSchemaConfig;
} {
  const resolved = defineSupacloudConfig(config);
  return {
    rootDir: resolve(cwd, resolved.root ?? DEFAULT_SUPACLOUD_CONFIG.root),
    outDir: resolve(cwd, resolved.outDir ?? DEFAULT_SUPACLOUD_CONFIG.outDir),
    include: resolved.include ?? [...DEFAULT_SUPACLOUD_CONFIG.include],
    strict: resolved.strict ?? DEFAULT_SUPACLOUD_CONFIG.strict,
    requireRouteContracts: resolved.requireRouteContracts ?? DEFAULT_SUPACLOUD_CONFIG.requireRouteContracts,
    generateClient: resolved.generateClient ?? DEFAULT_SUPACLOUD_CONFIG.generateClient,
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
    ...(resolved.allowRouteCommandBindings === undefined ? {} : { allowRouteCommandBindings: resolved.allowRouteCommandBindings }),
    disallowControllerDirectDb: resolved.disallowControllerDirectDb ?? DEFAULT_SUPACLOUD_CONFIG.disallowControllerDirectDb,
    detectOrphanModules: resolved.detectOrphanModules ?? DEFAULT_SUPACLOUD_CONFIG.detectOrphanModules,
    effect: resolved.effect === undefined
      ? { ...DEFAULT_SUPACLOUD_CONFIG.effect }
      : { ...DEFAULT_SUPACLOUD_CONFIG.effect, ...resolved.effect },
    treeShakeUnusedProviders: resolved.treeShakeUnusedProviders ?? DEFAULT_SUPACLOUD_CONFIG.treeShakeUnusedProviders,
    ...(resolved.architectureRules ? { architectureRules: resolved.architectureRules } : {}),
    ...(resolved.envSchema ? { envSchema: resolved.envSchema } : {}),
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
