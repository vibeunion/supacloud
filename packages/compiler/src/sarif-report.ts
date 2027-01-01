/**
 * OASIS `SARIF 2.1.0` Static Analysis Results Interchange Format Report Generator
 * (Roslyn `<ErrorLog>...,version=2.1` parity for GitHub Code Scanning, Azure DevOps, and IDE SARIF viewers).
 *
 * Maps `@supacloud/compiler` `Diagnostic[]`, cataloged rule descriptors (`SC1xxx`–`SC6xxx`),
 * and optional dry-run `applyDiagnosticFix` previews into deterministic SARIF 2.1.0 JSON.
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { applyDiagnosticFix } from "./fixes";
import { SOURCE_SEMANTIC_DIAGNOSTIC_CODES } from "./source-semantics";
import type { Diagnostic } from "./types";
import { COMPILER_DIAGNOSTIC_CODES } from "./validate";

export type SarifLevel = "error" | "warning" | "note";

export interface SarifMessage {
  readonly text: string;
}

export interface SarifArtifactLocation {
  readonly uri: string;
  readonly uriBaseId?: string;
}

export interface SarifRegion {
  readonly startLine: number;
  readonly startColumn?: number;
  readonly endLine?: number;
  readonly endColumn?: number;
}

export interface SarifPhysicalLocation {
  readonly artifactLocation: SarifArtifactLocation;
  readonly region?: SarifRegion;
}

export interface SarifLocation {
  readonly physicalLocation: SarifPhysicalLocation;
}

export interface SarifReplacement {
  readonly deletedRegion: SarifRegion;
  readonly insertedContent: {
    readonly text: string;
  };
}

export interface SarifArtifactChange {
  readonly artifactLocation: SarifArtifactLocation;
  readonly replacements: readonly SarifReplacement[];
}

export interface SarifFix {
  readonly description: SarifMessage;
  readonly artifactChanges: readonly SarifArtifactChange[];
}

export interface SarifRuleDescriptor {
  readonly id: string;
  readonly name: string;
  readonly shortDescription: SarifMessage;
  readonly helpUri?: string;
  readonly defaultConfiguration: {
    readonly level: SarifLevel;
  };
  readonly properties?: {
    readonly category: string;
    readonly tags: readonly string[];
  };
}

export interface SarifResult {
  readonly ruleId: string;
  readonly ruleIndex: number;
  readonly level: SarifLevel;
  readonly message: SarifMessage;
  readonly locations?: readonly SarifLocation[];
  readonly fixes?: readonly SarifFix[];
  readonly properties?: Readonly<Record<string, string>>;
}

export interface SarifRun {
  readonly tool: {
    readonly driver: {
      readonly name: string;
      readonly semanticVersion: string;
      readonly informationUri: string;
      readonly rules: readonly SarifRuleDescriptor[];
    };
  };
  readonly results: readonly SarifResult[];
}

export interface SarifLog {
  readonly version: "2.1.0";
  readonly runs: readonly [SarifRun];
}

export interface CreateSarifReportOptions {
  readonly rootDir?: string;
  readonly toolName?: string;
  readonly toolVersion?: string;
}

const DOCS_BASE_URI = COMPILER_DIAGNOSTIC_CODES["circular-dependency"]!.docsUrl.slice(0, -13);
const ERROR_DOCS_PREFIX = COMPILER_DIAGNOSTIC_CODES["circular-dependency"]!.docsUrl.slice(0, -6);

function toSarifLevel(severity: Diagnostic["severity"]): SarifLevel {
  if (severity === "error") return "error";
  if (severity === "warn") return "warning";
  return "note";
}

function classifyRuleCategory(ruleId: string): string {
  if (ruleId.startsWith("SC1")) return "static-di-topology";
  if (ruleId.startsWith("SC2")) return "provider-binding";
  if (ruleId.startsWith("SC3")) return "route-and-command-contracts";
  if (ruleId.startsWith("SC4")) return "architecture-and-governance";
  if (ruleId.startsWith("SC5")) return "delivery-and-runtime";
  if (ruleId.startsWith("SC6")) return "aot-and-semantic-safety";
  return "compiler-governance";
}

function normalizeArtifactUri(rawPath: string, rootDir?: string): string {
  const normalized = rawPath.replaceAll("\\", "/");
  if (rootDir && isAbsolute(rawPath)) {
    const rel = relative(rootDir, rawPath).replaceAll("\\", "/");
    if (rel && !rel.startsWith("..")) {
      return rel.replace(/^\.\//, "");
    }
  }
  return normalized.replace(/^\.\//, "").replace(/^\/+/, "");
}

function lookupRuleNameAndHelp(diag: Diagnostic): {
  readonly ruleId: string;
  readonly name: string;
  readonly helpUri: string;
} {
  const mappedCompiler = COMPILER_DIAGNOSTIC_CODES[diag.code];
  const semanticRecord = (
    SOURCE_SEMANTIC_DIAGNOSTIC_CODES as Readonly<
      Record<string, { readonly errorCode: string; readonly docsUrl: string }>
    >
  )[diag.code];
  const ruleId =
    diag.errorCode
    ?? mappedCompiler?.code
    ?? semanticRecord?.errorCode
    ?? diag.code;
  const helpUri =
    diag.docsUrl
    ?? mappedCompiler?.docsUrl
    ?? semanticRecord?.docsUrl
    ?? `${ERROR_DOCS_PREFIX}${ruleId}`;
  return {
    ruleId,
    name: diag.code,
    helpUri,
  };
}

function computeLineDiffReplacement(beforeText: string, afterText: string): SarifReplacement | null {
  if (beforeText === afterText) return null;
  const beforeLines = beforeText.split("\n");
  const afterLines = afterText.split("\n");

  let prefix = 0;
  const minLen = Math.min(beforeLines.length, afterLines.length);
  while (prefix < minLen && beforeLines[prefix] === afterLines[prefix]) {
    prefix += 1;
  }

  let beforeEnd = beforeLines.length - 1;
  let afterEnd = afterLines.length - 1;
  while (
    beforeEnd >= prefix
    && afterEnd >= prefix
    && beforeLines[beforeEnd] === afterLines[afterEnd]
  ) {
    beforeEnd -= 1;
    afterEnd -= 1;
  }

  const startLine = prefix + 1;
  const endLine = Math.max(startLine, beforeEnd + 1);
  const endCol = (beforeLines[Math.min(beforeLines.length - 1, Math.max(0, beforeEnd))]?.length ?? 0) + 1;
  const insertedSlice = afterLines.slice(prefix, afterEnd + 1).join("\n");

  return {
    deletedRegion: {
      startLine,
      startColumn: 1,
      endLine,
      endColumn: endCol,
    },
    insertedContent: {
      text: insertedSlice,
    },
  };
}

/**
 * Synchronously builds a deterministic OASIS `SARIF 2.1.0` report from `Diagnostic[]`.
 */
export function createSarifReport(
  diagnostics: readonly Diagnostic[],
  options: CreateSarifReportOptions = {},
): SarifLog {
  return buildSarifLogInternal(diagnostics, options, new Map());
}

/**
 * Asynchronously builds an OASIS `SARIF 2.1.0` report enriched with dry-run `SarifFix`
 * `artifactChanges` previews computed via `applyDiagnosticFix(..., { dryRun: true })`.
 */
export async function createSarifReportWithFixes(
  diagnostics: readonly Diagnostic[],
  options: CreateSarifReportOptions = {},
): Promise<SarifLog> {
  const precomputedFixes = new Map<number, SarifFix>();
  const rootDir = options.rootDir ? resolve(options.rootDir) : undefined;
  if (rootDir) {
    for (let idx = 0; idx < diagnostics.length; idx += 1) {
      const diag = diagnostics[idx]!;
      if (!diag.fix) continue;
      try {
        const candidateFile = resolve(rootDir, diag.fix.targetFile);
        const parentCandidate = resolve(rootDir, "..", diag.fix.targetFile);
        const actualPath = existsSync(candidateFile)
          ? candidateFile
          : existsSync(parentCandidate)
            ? parentCandidate
            : undefined;
        if (!actualPath) continue;
        const originalText = await readFile(actualPath, "utf8");
        const applied = await applyDiagnosticFix(diag.fix, { rootDir, dryRun: true });
        if (!applied.changed) continue;
        const replacement = computeLineDiffReplacement(originalText, applied.content);
        if (!replacement) continue;
        precomputedFixes.set(idx, {
          description: {
            text: `Apply SupaCloud QuickFix (${diag.fix.type}) on ${normalizeArtifactUri(diag.fix.targetFile, rootDir)}`,
          },
          artifactChanges: [
            {
              artifactLocation: {
                uri: normalizeArtifactUri(diag.fix.targetFile, rootDir),
                uriBaseId: "%SRCROOT%",
              },
              replacements: [replacement],
            },
          ],
        });
      } catch {
        // Skip preview when target file lives outside workspace or requires manual parameters.
      }
    }
  }
  return buildSarifLogInternal(diagnostics, options, precomputedFixes);
}

function buildSarifLogInternal(
  diagnostics: readonly Diagnostic[],
  options: CreateSarifReportOptions,
  precomputedFixes: ReadonlyMap<number, SarifFix>,
): SarifLog {
  const toolName = options.toolName ?? "@supacloud/compiler";
  const toolVersion = options.toolVersion ?? "0.163.0";

  const rulesById = new Map<string, SarifRuleDescriptor>();
  for (const diag of diagnostics) {
    const meta = lookupRuleNameAndHelp(diag);
    if (!rulesById.has(meta.ruleId)) {
      const firstSentence = diag.message.split(/(?<=\.)\s+/)[0] ?? diag.message;
      rulesById.set(meta.ruleId, {
        id: meta.ruleId,
        name: meta.name,
        shortDescription: { text: firstSentence },
        helpUri: meta.helpUri,
        defaultConfiguration: { level: toSarifLevel(diag.severity) },
        properties: {
          category: classifyRuleCategory(meta.ruleId),
          tags: ["supacloud", "aot", classifyRuleCategory(meta.ruleId)],
        },
      });
    }
  }

  const sortedRules = [...rulesById.values()].sort((a, b) => a.id.localeCompare(b.id));
  const ruleIndexById = new Map<string, number>(
    sortedRules.map((rule, idx) => [rule.id, idx] as const),
  );

  const results: SarifResult[] = diagnostics.map((diag, idx) => {
    const meta = lookupRuleNameAndHelp(diag);
    const ruleIndex = ruleIndexById.get(meta.ruleId) ?? 0;
    const fullText = diag.suggestion
      ? `${diag.message} Suggestion: ${diag.suggestion}`
      : diag.message;

    const locations: SarifLocation[] | undefined = diag.file
      ? [
          {
            physicalLocation: {
              artifactLocation: {
                uri: normalizeArtifactUri(diag.file, options.rootDir),
                uriBaseId: "%SRCROOT%",
              },
              region: {
                startLine: Math.max(1, diag.line ?? 1),
                startColumn: Math.max(1, (diag.column ?? 0) + 1),
              },
            },
          },
        ]
      : undefined;

    const sarifFix = precomputedFixes.get(idx);
    return {
      ruleId: meta.ruleId,
      ruleIndex,
      level: toSarifLevel(diag.severity),
      message: { text: fullText },
      ...(locations ? { locations } : {}),
      ...(sarifFix ? { fixes: [sarifFix] } : {}),
      properties: {
        semanticCode: diag.code,
        ...(diag.fix ? { fixType: diag.fix.type } : {}),
      },
    };
  });

  return {
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: toolName,
            semanticVersion: toolVersion,
            informationUri: DOCS_BASE_URI,
            rules: sortedRules,
          },
        },
        results,
      },
    ],
  };
}

/**
 * Serializes a `SarifLog` with deterministic 2-space indentation and trailing newline.
 */
export function serializeSarifReport(log: SarifLog): string {
  return `${JSON.stringify(log, null, 2)}\n`;
}
