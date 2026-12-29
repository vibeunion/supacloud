import { readFileSync } from "node:fs";
import semver from "semver";
import type { ApplicationGraph, CompileOptions, Diagnostic } from "./types";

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
    "typeSafety" | "databaseGovernance" | "strictDeprecations" | "openApi" | "permissions"
  >;
}

/**
 * Active compiler deprecations awaiting auto-retirement.
 * SC9001–SC9009 have been physically retired and removed from the compiler.
 */
export const DEPRECATION_REGISTRY: readonly DeprecationEntry[] = [];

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

function parseStrictSemver(version: string): semver.SemVer {
  const cleaned = version.trim().replace(/^v/, "");
  const parsed = semver.parse(cleaned);
  if (!parsed) {
    throw new Error(`Invalid SemVer string: ${version}`);
  }
  return parsed;
}

/**
 * Compares two SemVer strings according to SemVer 2.0.0 precedence.
 * Returns -1 when left < right, 0 when equal, 1 when left > right.
 */
export function compareSemver(left: string, right: string): -1 | 0 | 1 {
  return semver.compare(parseStrictSemver(left), parseStrictSemver(right));
}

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

export function findOverdueDeprecations(
  compilerVersion: string = currentCompilerVersion(),
): readonly DeprecationEntry[] {
  return DEPRECATION_REGISTRY.filter(
    (entry) => compareSemver(compilerVersion, entry.removeIn) >= 0,
  );
}

export function collectDeprecationDiagnostics(
  _graph: ApplicationGraph,
  _options: CollectDeprecationOptions = {},
): Diagnostic[] {
  return [];
}
