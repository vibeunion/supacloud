import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Diagnostic, GovernanceProfileName } from "./types";

export interface GovernanceRatchetResult {
  readonly ok: boolean;
  readonly skipped?: boolean;
  readonly diagnostics: readonly Diagnostic[];
}

export interface GovernanceRatchetInput {
  readonly baseConfigSource?: string;
  readonly currentConfigSource?: string;
  readonly baseTsconfigSource?: string;
  readonly currentTsconfigSource?: string;
  readonly changedFiles?: readonly string[];
  readonly deletedFiles?: readonly string[];
  readonly diffAddedLinesByFile?: Readonly<Record<string, readonly string[]>>;
}

const GOVERNANCE_RANK: Readonly<Record<GovernanceProfileName, number>> = {
  starter: 1,
  standard: 2,
  enterprise: 3,
};

const DB_MODE_RANK: Readonly<Record<string, number>> = {
  off: 0,
  check: 1,
  enforce: 2,
};

const DB_OWNERSHIP_RANK: Readonly<Record<string, number>> = {
  off: 0,
  assist: 1,
  enforce: 2,
};

function parseConfigProfile(source: string): GovernanceProfileName | undefined {
  const match = /\bgovernance\s*:\s*["'](starter|standard|enterprise)["']/.exec(source);
  return match?.[1] as GovernanceProfileName | undefined;
}

function parseBooleanSetting(source: string, key: string): boolean | undefined {
  const match = new RegExp(`\\b${key}\\s*:\\s*(true|false)\\b`).exec(source);
  if (!match) return undefined;
  return match[1] === "true";
}

function parseDbGovernanceField(source: string, field: "mode" | "ownership"): string | undefined {
  const blockMatch = /\bdatabaseGovernance\s*:\s*\{([^}]*)\}/s.exec(source);
  if (!blockMatch) return undefined;
  const fieldMatch = new RegExp(`\\b${field}\\s*:\\s*["'](off|check|assist|enforce)["']`).exec(blockMatch[1] ?? "");
  return fieldMatch?.[1];
}

function hasNonEmptyArraySetting(source: string, key: string): { present: boolean; empty: boolean } {
  const match = new RegExp(`\\b${key}\\s*:\\s*\\[([\\s\\S]*?)\\]`).exec(source);
  if (!match) return { present: false, empty: false };
  return { present: true, empty: (match[1] ?? "").trim().length === 0 };
}

function hasDefaultAspectsSetting(source: string): { present: boolean; empty: boolean } {
  const match = /\bdefaultAspects\s*:\s*\{([^}]*)\}/s.exec(source);
  if (!match) return { present: false, empty: false };
  return { present: true, empty: (match[1] ?? "").trim().length === 0 };
}

function stripJsonComments(raw: string): string {
  return raw
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/,\s*([}\]])/g, "$1");
}

function parseTsCompilerOptions(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(stripJsonComments(raw)) as { compilerOptions?: unknown };
    if (parsed && typeof parsed.compilerOptions === "object" && parsed.compilerOptions !== null) {
      return parsed.compilerOptions as Record<string, unknown>;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

const STRICT_TS_FLAGS = [
  "strict",
  "noUncheckedIndexedAccess",
  "exactOptionalPropertyTypes",
  "noImplicitOverride",
  "useUnknownInCatchVariables",
] as const;

function isMigrationFile(filePath: string): boolean {
  const norm = filePath.replaceAll("\\", "/").replace(/^\.\//, "");
  return (norm.startsWith("supabase/migrations/") || norm.startsWith("migrations/")) && norm.endsWith(".sql");
}

function isProductionTsFile(filePath: string): boolean {
  const norm = filePath.replaceAll("\\", "/").replace(/^\.\//, "");
  if (
    /(?:^|\/)(?:generated|dist|node_modules|tests?|__tests__|fixtures)\//.test(norm)
    || /\.(?:test|spec|d)\.(?:ts|mts|cts|tsx)$/.test(norm)
  ) {
    return false;
  }
  return norm.startsWith("src/") || norm.startsWith("web/src/");
}

/**
 * Governance Ratchet: prevents AI or contributors from weakening compiler/tsconfig
 * gates, mutating historical SQL migrations, or adding suppression escape hatches.
 */
export function checkGovernanceRatchet(input: GovernanceRatchetInput): GovernanceRatchetResult {
  const diagnostics: Diagnostic[] = [];

  if (input.baseConfigSource !== undefined && input.currentConfigSource !== undefined) {
    const base = input.baseConfigSource;
    const curr = input.currentConfigSource;

    const baseGov = parseConfigProfile(base);
    const currGov = parseConfigProfile(curr);
    if (baseGov && currGov && GOVERNANCE_RANK[currGov] < GOVERNANCE_RANK[baseGov]) {
      diagnostics.push({
        severity: "error",
        code: "ratchet-governance-downgrade",
        errorCode: "SC4230",
        file: "supacloud.config.ts",
        message: `Governance ratchet rejected downgrade of governance tier from "${baseGov}" to "${currGov}".`,
        suggestion: "Fix the underlying diagnostics instead of lowering the governance profile.",
      });
    } else if (baseGov && !currGov) {
      diagnostics.push({
        severity: "error",
        code: "ratchet-governance-downgrade",
        errorCode: "SC4230",
        file: "supacloud.config.ts",
        message: `Governance ratchet rejected removal of governance tier "${baseGov}".`,
        suggestion: "Keep the configured governance tier intact.",
      });
    }

    for (const flag of ["strict", "disallowControllerDirectDb", "requireRouteContracts", "detectOrphanModules"] as const) {
      const baseVal = parseBooleanSetting(base, flag);
      const currVal = parseBooleanSetting(curr, flag);
      if (baseVal !== false && currVal === false) {
        diagnostics.push({
          severity: "error",
          code: "ratchet-governance-downgrade",
          errorCode: "SC4230",
          file: "supacloud.config.ts",
          message: `Governance ratchet rejected setting ${flag}: false (previously ${baseVal === undefined ? "enabled by default" : "true"}).`,
          suggestion: `Restore ${flag} and resolve the compiler diagnostic at its source.`,
        });
      }
    }

    const baseDbMode = parseDbGovernanceField(base, "mode");
    const currDbMode = parseDbGovernanceField(curr, "mode");
    if (baseDbMode && (!currDbMode || (DB_MODE_RANK[currDbMode] ?? 0) < (DB_MODE_RANK[baseDbMode] ?? 0))) {
      diagnostics.push({
        severity: "error",
        code: "ratchet-governance-downgrade",
        errorCode: "SC4230",
        file: "supacloud.config.ts",
        message: `Governance ratchet rejected downgrade of databaseGovernance.mode from "${baseDbMode}" to "${currDbMode ?? "(removed)"}".`,
        suggestion: "Restore databaseGovernance.mode and align database source contracts.",
      });
    }

    const baseOwnership = parseDbGovernanceField(base, "ownership");
    const currOwnership = parseDbGovernanceField(curr, "ownership");
    if (baseOwnership && (!currOwnership || (DB_OWNERSHIP_RANK[currOwnership] ?? 0) < (DB_OWNERSHIP_RANK[baseOwnership] ?? 0))) {
      diagnostics.push({
        severity: "error",
        code: "ratchet-governance-downgrade",
        errorCode: "SC4230",
        file: "supacloud.config.ts",
        message: `Governance ratchet rejected downgrade of databaseGovernance.ownership from "${baseOwnership}" to "${currOwnership ?? "(removed)"}".`,
        suggestion: "Adopt operationOwnership declarations instead of weakening ownership enforcement.",
      });
    }

    const baseArch = hasNonEmptyArraySetting(base, "architectureRules");
    const currArch = hasNonEmptyArraySetting(curr, "architectureRules");
    if (baseArch.present && !baseArch.empty && (!currArch.present || currArch.empty)) {
      diagnostics.push({
        severity: "error",
        code: "ratchet-governance-downgrade",
        errorCode: "SC4230",
        file: "supacloud.config.ts",
        message: "Governance ratchet rejected removal or clearing of architectureRules.",
        suggestion: "Keep architectureRules enabled and fix module/layer violations.",
      });
    }

    const baseAspects = hasDefaultAspectsSetting(base);
    const currAspects = hasDefaultAspectsSetting(curr);
    if (baseAspects.present && !baseAspects.empty && (!currAspects.present || currAspects.empty)) {
      diagnostics.push({
        severity: "error",
        code: "ratchet-governance-downgrade",
        errorCode: "SC4230",
        file: "supacloud.config.ts",
        message: "Governance ratchet rejected removal or clearing of defaultAspects.",
        suggestion: "Use explicit skipAspects: [{ name, reason }] on specific operations instead of removing project defaultAspects.",
      });
    }
  }

  if (input.baseTsconfigSource !== undefined && input.currentTsconfigSource !== undefined) {
    const baseOpts = parseTsCompilerOptions(input.baseTsconfigSource);
    const currOpts = parseTsCompilerOptions(input.currentTsconfigSource);
    if (baseOpts && currOpts) {
      for (const flag of STRICT_TS_FLAGS) {
        if (baseOpts[flag] === true && currOpts[flag] !== true) {
          diagnostics.push({
            severity: "error",
            code: "ratchet-tsconfig-downgrade",
            errorCode: "SC4231",
            file: "tsconfig.json",
            message: `Governance ratchet rejected weakening TypeScript compilerOptions.${flag} (was true, now ${String(currOpts[flag])}).`,
            suggestion: `Restore "${flag}": true in tsconfig.json and fix the type error.`,
          });
        }
      }
    }
  }

  for (const file of [...(input.changedFiles ?? []), ...(input.deletedFiles ?? [])]) {
    if (!isMigrationFile(file)) continue;
    diagnostics.push({
      severity: "error",
      code: "ratchet-historical-migration-edited",
      errorCode: "SC4232",
      file,
      message: `Governance ratchet forbids modifying or deleting tracked migration "${file}".`,
      suggestion: "Migrations are append-only; create a new forward timestamped migration instead.",
    });
  }

  const escapeRegex = /@(?:ts-ignore|ts-expect-error|ts-nocheck)\b|eslint-disable/;
  for (const [file, addedLines] of Object.entries(input.diffAddedLinesByFile ?? {})) {
    if (!isProductionTsFile(file)) continue;
    for (const line of addedLines) {
      const match = escapeRegex.exec(line);
      if (!match) continue;
      diagnostics.push({
        severity: "error",
        code: "ratchet-escape-hatch-added",
        errorCode: "SC4233",
        file,
        message: `Governance ratchet rejected type/lint suppression "${match[0]}" added in "${file}".`,
        suggestion: "Fix the underlying type contract instead of suppressing compiler checks.",
        fix: {
          type: "remove_escape_hatch_comment",
          targetFile: file,
          suppression: match[0],
        },
      });
      break;
    }
  }

  return {
    ok: diagnostics.length === 0,
    diagnostics,
  };
}

function runGit(root: string, args: string[]): { exitCode: number; stdout: string } {
  const proc = Bun.spawnSync(["git", "-C", root, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode ?? 1,
    stdout: proc.stdout.toString(),
  };
}

function parseAddedLinesByFile(patch: string): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  let currentFile: string | undefined;
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith("+++ b/")) {
      currentFile = line.slice(6).trim();
      continue;
    }
    if (line.startsWith("+++ /dev/null")) {
      currentFile = undefined;
      continue;
    }
    if (currentFile && line.startsWith("+") && !line.startsWith("+++")) {
      const list = result[currentFile] ?? [];
      list.push(line.slice(1));
      result[currentFile] = list;
    }
  }
  return result;
}

/** Runs the governance ratchet against Git HEAD in a project directory. */
export async function runGitGovernanceRatchet(projectRoot: string): Promise<GovernanceRatchetResult> {
  const root = resolve(projectRoot);
  if (!existsSync(join(root, ".git")) && runGit(root, ["rev-parse", "--is-inside-work-tree"]).exitCode !== 0) {
    return { ok: true, skipped: true, diagnostics: [] };
  }
  if (runGit(root, ["rev-parse", "--verify", "HEAD"]).exitCode !== 0) {
    return { ok: true, skipped: true, diagnostics: [] };
  }

  const readBase = (rel: string): string | undefined => {
    const res = runGit(root, ["show", `HEAD:${rel}`]);
    return res.exitCode === 0 ? res.stdout : undefined;
  };
  const readCurrent = async (rel: string): Promise<string | undefined> => {
    const abs = join(root, rel);
    return existsSync(abs) ? await readFile(abs, "utf8") : undefined;
  };

  const baseConfigSource = readBase("supacloud.config.ts");
  const currentConfigSource = await readCurrent("supacloud.config.ts");
  const baseTsconfigSource = readBase("tsconfig.json");
  const currentTsconfigSource = await readCurrent("tsconfig.json");

  const nameStatus = runGit(root, ["diff", "--name-status", "HEAD"]);
  const changedFiles: string[] = [];
  const deletedFiles: string[] = [];
  if (nameStatus.exitCode === 0) {
    for (const rawLine of nameStatus.stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const parts = line.split(/\t+/);
      const status = parts[0] ?? "";
      const file = parts[parts.length - 1] ?? "";
      if (!file) continue;
      if (status.startsWith("D")) deletedFiles.push(file);
      else if (status.startsWith("M") || status.startsWith("R")) changedFiles.push(file);
    }
  }

  const diffPatch = runGit(root, ["diff", "--unified=0", "HEAD"]);
  const diffAddedLinesByFile = diffPatch.exitCode === 0 ? parseAddedLinesByFile(diffPatch.stdout) : {};

  return checkGovernanceRatchet({
    ...(baseConfigSource === undefined ? {} : { baseConfigSource }),
    ...(currentConfigSource === undefined ? {} : { currentConfigSource }),
    ...(baseTsconfigSource === undefined ? {} : { baseTsconfigSource }),
    ...(currentTsconfigSource === undefined ? {} : { currentTsconfigSource }),
    changedFiles,
    deletedFiles,
    diffAddedLinesByFile,
  });
}
