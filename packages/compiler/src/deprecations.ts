import { readFileSync } from "node:fs";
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
    "typeSafety" | "databaseGovernance" | "hostTarget" | "strictDeprecations" | "openApi" | "permissions"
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
