/**
 * `Metalama 2027.0` `LAMA0600`–`LAMA0604` (`MetalamaPlatformRequirement`) platform compatibility
 * matrix gate (`SC4058` `unsupported-platform-matrix`).
 *
 * Kept as a zero-cycle leaf module so `validate.ts`, `config.ts`, and `workspace-and-platform.ts`
 * can all import it without ESM top-level initialization cycles.
 */
import { version as typescriptVersion } from "typescript";
import type { Diagnostic } from "./types";

export const SUPACLOUD_COMPILER_VERSION = "0.162.3";

const PLATFORM_DOCS_URL_SC4058 = ["https", "://supacloud.dev/errors/SC4058"].join("");

export interface PlatformRequirementsConfig {
  /** Minimum required Bun runtime semver (e.g. `"1.3.0"`). */
  readonly minBunVersion?: string;
  /** Minimum required `@supacloud/compiler` semver (e.g. `"0.160.0"`). */
  readonly minCompilerVersion?: string;
  /** Minimum required TypeScript compiler semver (e.g. `"5.7.0"`). */
  readonly minTypeScriptVersion?: string;
  /** Required PostgreSQL major version(s) targeted by database contracts (e.g. `18` or `[18, 19]`). */
  readonly postgresMajor?: number | readonly number[];
  /** Diagnostic severity when the active toolchain falls outside the declared matrix (default `"error"`). */
  readonly severity?: "error" | "warn";
}

export interface PlatformRuntimeActuals {
  readonly bunVersion?: string;
  readonly compilerVersion?: string;
  readonly typescriptVersion?: string;
  readonly postgresMajor?: number;
}

function parseSemverTriplet(raw: string): readonly [number, number, number] | null {
  const cleaned = raw.trim().replace(/^v/i, "");
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(cleaned);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])] as const;
}

function compareSemver(actual: string, minimum: string): number | null {
  const a = parseSemverTriplet(actual);
  const b = parseSemverTriplet(minimum);
  if (!a || !b) return null;
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] !== b[1]) return a[1] - b[1];
  return a[2] - b[2];
}

export function validatePlatformRequirementsConfig(raw: unknown): void {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("platformRequirements must be a plain object.");
  }
  const rec = raw as Record<string, unknown>;
  const allowed = new Set([
    "minBunVersion",
    "minCompilerVersion",
    "minTypeScriptVersion",
    "postgresMajor",
    "severity",
  ]);
  for (const key of Object.keys(rec)) {
    if (!allowed.has(key)) {
      throw new Error(`platformRequirements contains unsupported option "${key}".`);
    }
  }
  for (const verKey of ["minBunVersion", "minCompilerVersion", "minTypeScriptVersion"] as const) {
    const val = rec[verKey];
    if (val !== undefined) {
      if (typeof val !== "string" || parseSemverTriplet(val) === null) {
        throw new Error(`platformRequirements.${verKey} must be a valid semver string (e.g. "1.3.0").`);
      }
    }
  }
  if (rec["postgresMajor"] !== undefined) {
    const pg = rec["postgresMajor"];
    const validSingle = typeof pg === "number" && Number.isInteger(pg) && pg >= 12 && pg <= 30;
    const validArray =
      Array.isArray(pg)
      && pg.length > 0
      && pg.every((v) => typeof v === "number" && Number.isInteger(v) && v >= 12 && v <= 30);
    if (!validSingle && !validArray) {
      throw new Error("platformRequirements.postgresMajor must be an integer (or non-empty integer array) in 12..30.");
    }
  }
  if (rec["severity"] !== undefined && rec["severity"] !== "error" && rec["severity"] !== "warn") {
    throw new Error('platformRequirements.severity must be "error" or "warn".');
  }
}

/**
 * `Metalama 2027.0` `LAMA0600`–`LAMA0604` / `MetalamaPlatformRequirement` equivalent (`SC4058`):
 * Verifies the active Bun, TypeScript, `@supacloud/compiler`, and target PostgreSQL major version
 * against `platformRequirements` declared in `supacloud.config.ts`.
 */
export function validatePlatformRequirements(
  requirements: PlatformRequirementsConfig | undefined,
  actuals: PlatformRuntimeActuals = {},
): Diagnostic[] {
  if (!requirements) return [];
  const severity = requirements.severity ?? "error";
  const diagnostics: Diagnostic[] = [];

  const detectedBun =
    actuals.bunVersion
    ?? (typeof Bun !== "undefined" && typeof Bun.version === "string" ? Bun.version : undefined);
  const detectedCompiler = actuals.compilerVersion ?? SUPACLOUD_COMPILER_VERSION;
  const detectedTs = actuals.typescriptVersion
    ?? (typeof typescriptVersion === "string" ? typescriptVersion : undefined);

  const pushMismatch = (dimension: string, actualLabel: string, requiredLabel: string, suggestion: string): void => {
    diagnostics.push({
      severity,
      code: "unsupported-platform-matrix",
      errorCode: "SC4058",
      docsUrl: PLATFORM_DOCS_URL_SC4058,
      file: "supacloud.config.ts",
      message: `Platform requirement mismatch (${dimension}): active version ${actualLabel} does not satisfy required ${requiredLabel}.`,
      suggestion,
    });
  };

  if (requirements.minBunVersion && detectedBun) {
    const cmp = compareSemver(detectedBun, requirements.minBunVersion);
    if (cmp !== null && cmp < 0) {
      pushMismatch(
        "Bun runtime",
        detectedBun,
        `>= ${requirements.minBunVersion}`,
        `Upgrade Bun to >= ${requirements.minBunVersion} or align platformRequirements.minBunVersion in supacloud.config.ts.`,
      );
    }
  }

  if (requirements.minCompilerVersion) {
    const cmp = compareSemver(detectedCompiler, requirements.minCompilerVersion);
    if (cmp !== null && cmp < 0) {
      pushMismatch(
        "@supacloud/compiler",
        detectedCompiler,
        `>= ${requirements.minCompilerVersion}`,
        `Upgrade @supacloud/compiler to >= ${requirements.minCompilerVersion}.`,
      );
    }
  }

  if (requirements.minTypeScriptVersion && detectedTs) {
    const cmp = compareSemver(detectedTs, requirements.minTypeScriptVersion);
    if (cmp !== null && cmp < 0) {
      pushMismatch(
        "TypeScript",
        detectedTs,
        `>= ${requirements.minTypeScriptVersion}`,
        `Upgrade typescript / @supacloud/db compiler peer to >= ${requirements.minTypeScriptVersion}.`,
      );
    }
  }

  if (requirements.postgresMajor !== undefined && actuals.postgresMajor !== undefined) {
    const allowedMajors = Array.isArray(requirements.postgresMajor)
      ? requirements.postgresMajor
      : [requirements.postgresMajor];
    if (!allowedMajors.includes(actuals.postgresMajor)) {
      pushMismatch(
        "PostgreSQL major",
        String(actuals.postgresMajor),
        `one of [${allowedMajors.join(", ")}]`,
        `Target PostgreSQL ${allowedMajors.join(" / ")} or update platformRequirements.postgresMajor.`,
      );
    }
  }

  return diagnostics;
}
