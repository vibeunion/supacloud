import { readFileSync } from "node:fs";
import type { ApplicationGraph, CompileOptions, Diagnostic } from "./types";
import { COMPILER_DIAGNOSTIC_CODES } from "./validate";

export type DeprecationLifecycleStage = "active-warning" | "auto-retired";

export interface DeprecationEntry {
  readonly id: string;
  readonly diagnosticCode: string;
  readonly errorCode: string;
  readonly docsUrl: string;
  readonly introducedIn: string;
  readonly removeIn: string;
  readonly migrationId?: string;
  readonly summary: string;
  readonly remediation: string;
}

export interface DeprecationEvaluation {
  readonly entry: DeprecationEntry;
  readonly compilerVersion: string;
  readonly stage: DeprecationLifecycleStage;
  readonly severity: "warn" | "error";
}

export interface DeprecationEvaluationOptions {
  readonly compilerVersion?: string;
  readonly strictDeprecations?: boolean;
}

export interface CollectDeprecationOptions extends DeprecationEvaluationOptions {
  readonly compileOptions?: Pick<
    CompileOptions,
    "typeSafety" | "databaseGovernance" | "hostTarget" | "strictDeprecations" | "openApi" | "permissions"
  >;
  readonly deliveryOptions?: {
    readonly build?: {
      readonly legacyAllowRuntimeEval?: boolean;
    };
  };
}

const ROUTE_RESPONSE_META = COMPILER_DIAGNOSTIC_CODES["deprecated-route-response"]!;
const TYPE_SAFETY_NOOP_META = COMPILER_DIAGNOSTIC_CODES["deprecated-type-safety-noop-option"]!;
const DATABASE_URL_ENV_META = COMPILER_DIAGNOSTIC_CODES["deprecated-database-url-env"]!;
const ELYSIA_HOST_TARGET_META = COMPILER_DIAGNOSTIC_CODES["deprecated-elysia-host-target"]!;
const LEGACY_ALLOW_EVAL_META = COMPILER_DIAGNOSTIC_CODES["deprecated-legacy-allow-eval"]!;
const DELIVERY_LEGACY_ALLOW_RUNTIME_EVAL_META = COMPILER_DIAGNOSTIC_CODES["deprecated-delivery-legacy-allow-runtime-eval"]!;
const OPENAPI_EAGER_SNAPSHOTS_META = COMPILER_DIAGNOSTIC_CODES["deprecated-openapi-eager-snapshots"]!;
const LEGACY_RPC_BOUNDARY_META = COMPILER_DIAGNOSTIC_CODES["deprecated-legacy-rpc-boundary"]!;
const DOT_PERMISSION_SYNTAX_META = COMPILER_DIAGNOSTIC_CODES["deprecated-dot-permission-syntax"]!;

export const DEPRECATION_REGISTRY: readonly DeprecationEntry[] = [
  {
    id: "route-response-field",
    diagnosticCode: "deprecated-route-response",
    errorCode: ROUTE_RESPONSE_META.code,
    docsUrl: ROUTE_RESPONSE_META.docsUrl,
    introducedIn: "0.92.2",
    removeIn: "0.101.0",
    migrationId: "route-response-to-responses",
    summary: "Single-schema route 'response' field is deprecated; use an explicit HTTP status map 'responses'.",
    remediation: "Run `supacloud-compiler migrate --write` or replace `response: Schema` with `responses: { 200: Schema }`.",
  },
  {
    id: "type-safety-noop-option",
    diagnosticCode: "deprecated-type-safety-noop-option",
    errorCode: TYPE_SAFETY_NOOP_META.code,
    docsUrl: TYPE_SAFETY_NOOP_META.docsUrl,
    introducedIn: "0.92.2",
    removeIn: "0.101.0",
    migrationId: "remove-deprecated-compiler-config",
    summary: "`typeSafety.noAnyInGenerated` and `typeSafety.scanProductionSource` are deprecated no-ops; both checks are always enforced.",
    remediation: "Run `supacloud-compiler migrate --write` or remove `noAnyInGenerated` / `scanProductionSource` from `typeSafety` in `supacloud.config.ts`.",
  },
  {
    id: "database-url-env-option",
    diagnosticCode: "deprecated-database-url-env",
    errorCode: DATABASE_URL_ENV_META.code,
    docsUrl: DATABASE_URL_ENV_META.docsUrl,
    introducedIn: "0.92.2",
    removeIn: "0.101.0",
    migrationId: "remove-deprecated-compiler-config",
    summary: "`databaseGovernance.databaseUrlEnv` is deprecated; use the platform Management API context or an explicit local `databaseUrl`.",
    remediation: "Remove `databaseUrlEnv` from `databaseGovernance` and reconcile via the platform Management API (or pass `databaseUrl` for local integration tests).",
  },
  {
    id: "elysia-host-target",
    diagnosticCode: "deprecated-elysia-host-target",
    errorCode: ELYSIA_HOST_TARGET_META.code,
    docsUrl: ELYSIA_HOST_TARGET_META.docsUrl,
    introducedIn: "0.92.2",
    removeIn: "0.101.0",
    migrationId: "migrate-elysia-host-target",
    summary: "`hostTarget: \"elysia\"` compatibility mode is deprecated; `@supacloud/compiler` defaults to the zero-Elysia `\"bun-native\"` AOT host.",
    remediation: "Run `supacloud-compiler migrate --write` or switch `hostTarget` to `\"bun-native\"` (or omit it to use the default) after migrating any runtime TypeBox Codecs.",
  },
  {
    id: "legacy-allow-eval-flag",
    diagnosticCode: "deprecated-legacy-allow-eval",
    errorCode: LEGACY_ALLOW_EVAL_META.code,
    docsUrl: LEGACY_ALLOW_EVAL_META.docsUrl,
    introducedIn: "0.92.2",
    removeIn: "0.101.0",
    summary: "`bundle-edge --legacy-allow-eval` bypasses zero-eval verification and is deprecated.",
    remediation: "Remove `--legacy-allow-eval` and patch or replace dependencies emitting dynamic `eval` / `new Function` so `bundle-edge --verify-zero-eval` passes.",
  },
  {
    id: "delivery-legacy-allow-runtime-eval",
    diagnosticCode: "deprecated-delivery-legacy-allow-runtime-eval",
    errorCode: DELIVERY_LEGACY_ALLOW_RUNTIME_EVAL_META.code,
    docsUrl: DELIVERY_LEGACY_ALLOW_RUNTIME_EVAL_META.docsUrl,
    introducedIn: "0.97.0",
    removeIn: "0.101.0",
    migrationId: "remove-deprecated-compiler-config",
    summary: "`delivery.build.legacyAllowRuntimeEval` bypasses zero-eval and AOT verification and is deprecated.",
    remediation: "Remove `legacyAllowRuntimeEval` from `delivery.build` and eliminate dependencies emitting `eval`, `new Function`, or `ElysiaAdapter`.",
  },
  {
    id: "openapi-eager-snapshots",
    diagnosticCode: "deprecated-openapi-eager-snapshots",
    errorCode: OPENAPI_EAGER_SNAPSHOTS_META.code,
    docsUrl: OPENAPI_EAGER_SNAPSHOTS_META.docsUrl,
    introducedIn: "0.97.0",
    removeIn: "0.101.0",
    migrationId: "remove-deprecated-compiler-config",
    summary: "Explicit `openApi.snapshots: true` eager OpenAPI snapshots are deprecated; prefer factory-only `createOpenApiDocument()`.",
    remediation: "Run `supacloud-compiler migrate --write` or set `openApi: { snapshots: false }` and import `createOpenApiDocument`.",
  },
  {
    id: "legacy-rpc-boundary",
    diagnosticCode: "deprecated-legacy-rpc-boundary",
    errorCode: LEGACY_RPC_BOUNDARY_META.code,
    docsUrl: LEGACY_RPC_BOUNDARY_META.docsUrl,
    introducedIn: "0.97.0",
    removeIn: "0.101.0",
    migrationId: "remove-deprecated-compiler-config",
    summary: "`databaseGovernance.rpcBoundary.legacy` is deprecated; move RPC allowlists to governed `registry` / `catalog` contracts.",
    remediation: "Adopt remaining legacy RPC functions into `rpcBoundary.registry` / `rpcBoundary.catalog` and remove `rpcBoundary.legacy`.",
  },
  {
    id: "dot-permission-syntax",
    diagnosticCode: "deprecated-dot-permission-syntax",
    errorCode: DOT_PERMISSION_SYNTAX_META.code,
    docsUrl: DOT_PERMISSION_SYNTAX_META.docsUrl,
    introducedIn: "0.97.0",
    removeIn: "0.101.0",
    migrationId: "remove-deprecated-compiler-config",
    summary: "`permissions.syntax: \"dot\"` legacy dot-separated permission syntax is deprecated in favor of `\"colon\"` (`resource:action`).",
    remediation: "Migrate permission identifiers to `resource:action` and set `permissions: { syntax: \"colon\" }`.",
  },
];

export function getDeprecationEntry(id: string): DeprecationEntry | undefined {
  return DEPRECATION_REGISTRY.find((entry) => entry.id === id);
}

let cachedCompilerVersion: string | undefined;

export function currentCompilerVersion(): string {
  if (cachedCompilerVersion !== undefined) return cachedCompilerVersion;
  try {
    const manifest: unknown = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    );
    if (
      manifest
      && typeof manifest === "object"
      && "version" in manifest
      && typeof manifest.version === "string"
    ) {
      cachedCompilerVersion = manifest.version;
      return cachedCompilerVersion;
    }
  } catch {
    // Bundled CLI consumers may run without an adjacent package.json.
  }
  cachedCompilerVersion = "0.0.0";
  return cachedCompilerVersion;
}

interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[];
}

function parseSemver(version: string): ParsedSemver {
  const cleaned = version.trim().replace(/^v/, "").split("+", 1)[0] ?? "";
  const [corePart = "", prePart] = cleaned.split("-", 2);
  const parts = corePart.split(".");
  const major = Number(parts[0] ?? 0);
  const minor = Number(parts[1] ?? 0);
  const patch = Number(parts[2] ?? 0);
  if (!Number.isInteger(major) || !Number.isInteger(minor) || !Number.isInteger(patch)) {
    throw new Error(`Invalid SemVer string: ${version}`);
  }
  return {
    major,
    minor,
    patch,
    prerelease: prePart ? prePart.split(".") : [],
  };
}

/**
 * Compares two SemVer strings according to SemVer 2.0.0 precedence.
 * Returns -1 when left < right, 0 when equal, 1 when left > right.
 */
export function compareSemver(left: string, right: string): -1 | 0 | 1 {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const maxLen = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < maxLen; i += 1) {
    const aId = a.prerelease[i];
    const bId = b.prerelease[i];
    if (aId === undefined) return -1;
    if (bId === undefined) return 1;
    if (aId === bId) continue;
    const aNum = /^\d+$/.test(aId) ? Number(aId) : undefined;
    const bNum = /^\d+$/.test(bId) ? Number(bId) : undefined;
    if (aNum !== undefined && bNum !== undefined) {
      return aNum < bNum ? -1 : 1;
    }
    if (aNum !== undefined) return -1;
    if (bNum !== undefined) return 1;
    return aId < bId ? -1 : 1;
  }
  return 0;
}

/**
 * Evaluates a deprecation entry against the active compiler version.
 * Once `compilerVersion >= entry.removeIn`, the entry automatically transitions
 * from `"active-warning"` to `"auto-retired"` and escalates to severity `"error"`.
 */
export function evaluateDeprecationLifecycle(
  entry: DeprecationEntry,
  options: DeprecationEvaluationOptions = {},
): DeprecationEvaluation {
  const version = options.compilerVersion ?? currentCompilerVersion();
  const retired = compareSemver(version, entry.removeIn) >= 0;
  const stage: DeprecationLifecycleStage = retired ? "auto-retired" : "active-warning";
  const severity: "warn" | "error" = retired || options.strictDeprecations === true ? "error" : "warn";
  return {
    entry,
    compilerVersion: version,
    stage,
    severity,
  };
}

/**
 * Returns registry entries whose `removeIn` version has been reached or passed.
 * Used by CI gates to force physical removal of overdue compatibility shims.
 */
export function findOverdueDeprecations(
  compilerVersion: string = currentCompilerVersion(),
): readonly DeprecationEntry[] {
  return DEPRECATION_REGISTRY.filter(
    (entry) => compareSemver(compilerVersion, entry.removeIn) >= 0,
  );
}

function formatLifecycleNote(entry: DeprecationEntry, evaluation: DeprecationEvaluation): string {
  return evaluation.stage === "auto-retired"
    ? `Retired automatically in @supacloud/compiler ${entry.removeIn} (running ${evaluation.compilerVersion}).`
    : `Deprecated since ${entry.introducedIn}; auto-retires in ${entry.removeIn}.`;
}

export function collectDeprecationDiagnostics(
  graph: ApplicationGraph,
  options: CollectDeprecationOptions = {},
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const evalOptions: DeprecationEvaluationOptions = {
    ...(options.compilerVersion === undefined ? {} : { compilerVersion: options.compilerVersion }),
    ...(options.strictDeprecations === undefined
      ? (options.compileOptions?.strictDeprecations === undefined
        ? {}
        : { strictDeprecations: options.compileOptions.strictDeprecations })
      : { strictDeprecations: options.strictDeprecations }),
  };

  const routeResponseEntry = getDeprecationEntry("route-response-field");
  if (routeResponseEntry) {
    const evaluation = evaluateDeprecationLifecycle(routeResponseEntry, evalOptions);
    const lifecycleNote = formatLifecycleNote(routeResponseEntry, evaluation);
    for (const mod of graph.modules) {
      for (const controller of mod.controllers) {
        for (const route of controller.routes) {
          // When both `response` and `responses` are declared, SC3026 already reports the conflict.
          if (route.response === undefined || route.responses !== undefined) continue;
          diagnostics.push({
            severity: evaluation.severity,
            code: routeResponseEntry.diagnosticCode,
            errorCode: routeResponseEntry.errorCode,
            docsUrl: routeResponseEntry.docsUrl,
            file: controller.file,
            message: `Route ${route.method} ${route.path} (${controller.className}.${route.handler}) uses deprecated 'response' field. ${lifecycleNote}`,
            suggestion: routeResponseEntry.remediation,
          });
        }
      }
    }
  }

  const deliveryLegacyEvalEntry = getDeprecationEntry("delivery-legacy-allow-runtime-eval");
  if (deliveryLegacyEvalEntry && options.deliveryOptions?.build?.legacyAllowRuntimeEval === true) {
    const evaluation = evaluateDeprecationLifecycle(deliveryLegacyEvalEntry, evalOptions);
    diagnostics.push({
      severity: evaluation.severity,
      code: deliveryLegacyEvalEntry.diagnosticCode,
      errorCode: deliveryLegacyEvalEntry.errorCode,
      docsUrl: deliveryLegacyEvalEntry.docsUrl,
      file: "supacloud.config.ts",
      message: `${deliveryLegacyEvalEntry.summary} ${formatLifecycleNote(deliveryLegacyEvalEntry, evaluation)}`,
      suggestion: deliveryLegacyEvalEntry.remediation,
    });
  }

  const compileOptions = options.compileOptions;
  if (!compileOptions) return diagnostics;

  const typeSafetyEntry = getDeprecationEntry("type-safety-noop-option");
  if (typeSafetyEntry && compileOptions.typeSafety) {
    const usedKeys: string[] = [];
    if (compileOptions.typeSafety.noAnyInGenerated !== undefined) {
      usedKeys.push("typeSafety.noAnyInGenerated");
    }
    if (compileOptions.typeSafety.scanProductionSource !== undefined) {
      usedKeys.push("typeSafety.scanProductionSource");
    }
    if (usedKeys.length > 0) {
      const evaluation = evaluateDeprecationLifecycle(typeSafetyEntry, evalOptions);
      diagnostics.push({
        severity: evaluation.severity,
        code: typeSafetyEntry.diagnosticCode,
        errorCode: typeSafetyEntry.errorCode,
        docsUrl: typeSafetyEntry.docsUrl,
        file: "supacloud.config.ts",
        message: `Deprecated no-op option(s) ${usedKeys.join(", ")} are always enforced and have no effect. ${formatLifecycleNote(typeSafetyEntry, evaluation)}`,
        suggestion: typeSafetyEntry.remediation,
      });
    }
  }

  const dbUrlEnvEntry = getDeprecationEntry("database-url-env-option");
  if (dbUrlEnvEntry && compileOptions.databaseGovernance?.databaseUrlEnv !== undefined) {
    const evaluation = evaluateDeprecationLifecycle(dbUrlEnvEntry, evalOptions);
    diagnostics.push({
      severity: evaluation.severity,
      code: dbUrlEnvEntry.diagnosticCode,
      errorCode: dbUrlEnvEntry.errorCode,
      docsUrl: dbUrlEnvEntry.docsUrl,
      file: "supacloud.config.ts",
      message: `Option 'databaseGovernance.databaseUrlEnv' is deprecated. ${formatLifecycleNote(dbUrlEnvEntry, evaluation)}`,
      suggestion: dbUrlEnvEntry.remediation,
    });
  }

  const elysiaHostEntry = getDeprecationEntry("elysia-host-target");
  if (elysiaHostEntry && compileOptions.hostTarget === "elysia") {
    const evaluation = evaluateDeprecationLifecycle(elysiaHostEntry, evalOptions);
    diagnostics.push({
      severity: evaluation.severity,
      code: elysiaHostEntry.diagnosticCode,
      errorCode: elysiaHostEntry.errorCode,
      docsUrl: elysiaHostEntry.docsUrl,
      file: "supacloud.config.ts",
      message: `Compiler option hostTarget: "elysia" is deprecated in favor of "bun-native". ${formatLifecycleNote(elysiaHostEntry, evaluation)}`,
      suggestion: elysiaHostEntry.remediation,
    });
  }

  const openApiSnapshotsEntry = getDeprecationEntry("openapi-eager-snapshots");
  if (openApiSnapshotsEntry && compileOptions.openApi?.snapshots === true) {
    const evaluation = evaluateDeprecationLifecycle(openApiSnapshotsEntry, evalOptions);
    diagnostics.push({
      severity: evaluation.severity,
      code: openApiSnapshotsEntry.diagnosticCode,
      errorCode: openApiSnapshotsEntry.errorCode,
      docsUrl: openApiSnapshotsEntry.docsUrl,
      file: "supacloud.config.ts",
      message: `${openApiSnapshotsEntry.summary} ${formatLifecycleNote(openApiSnapshotsEntry, evaluation)}`,
      suggestion: openApiSnapshotsEntry.remediation,
    });
  }

  const legacyRpcBoundaryEntry = getDeprecationEntry("legacy-rpc-boundary");
  if (legacyRpcBoundaryEntry && compileOptions.databaseGovernance?.rpcBoundary?.legacy !== undefined) {
    const evaluation = evaluateDeprecationLifecycle(legacyRpcBoundaryEntry, evalOptions);
    diagnostics.push({
      severity: evaluation.severity,
      code: legacyRpcBoundaryEntry.diagnosticCode,
      errorCode: legacyRpcBoundaryEntry.errorCode,
      docsUrl: legacyRpcBoundaryEntry.docsUrl,
      file: "supacloud.config.ts",
      message: `${legacyRpcBoundaryEntry.summary} ${formatLifecycleNote(legacyRpcBoundaryEntry, evaluation)}`,
      suggestion: legacyRpcBoundaryEntry.remediation,
    });
  }

  const dotPermissionSyntaxEntry = getDeprecationEntry("dot-permission-syntax");
  if (dotPermissionSyntaxEntry && compileOptions.permissions?.syntax === "dot") {
    const evaluation = evaluateDeprecationLifecycle(dotPermissionSyntaxEntry, evalOptions);
    diagnostics.push({
      severity: evaluation.severity,
      code: dotPermissionSyntaxEntry.diagnosticCode,
      errorCode: dotPermissionSyntaxEntry.errorCode,
      docsUrl: dotPermissionSyntaxEntry.docsUrl,
      file: "supacloud.config.ts",
      message: `${dotPermissionSyntaxEntry.summary} ${formatLifecycleNote(dotPermissionSyntaxEntry, evaluation)}`,
      suggestion: dotPermissionSyntaxEntry.remediation,
    });
  }

  return diagnostics;
}
