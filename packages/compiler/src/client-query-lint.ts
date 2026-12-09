import type { SourceTextFile } from "./architecture-governance";
import type { DataCatalogDocument } from "./data-catalog";
import type { Diagnostic, GovernanceProfileName } from "./types";

export const CLIENT_QUERY_DIAGNOSTIC_CODES = {
  "client-unprotected-table-access": {
    code: "SC4214",
    docsUrl: "https://supacloud.dev/errors/SC4214",
  },
  "client-sensitive-column-exposure": {
    code: "SC4215",
    docsUrl: "https://supacloud.dev/errors/SC4215",
  },
} as const;

export interface LintClientDataQueriesInput {
  readonly clientFiles: readonly SourceTextFile[];
  readonly catalog?: DataCatalogDocument;
  readonly zmodelText?: string;
  readonly governedTables?: readonly string[];
  readonly governance?: GovernanceProfileName;
}

interface ParsedModelAuditInfo {
  readonly table: string;
  readonly hasReadPolicy: boolean;
  readonly hasExplicitPolicyKnowledge: boolean;
  readonly safeColumns: readonly string[];
  readonly sensitiveColumns: readonly string[];
}

const SENSITIVE_COLUMN_REGEX =
  /(?:^|_)(?:password|passwd|password_hash|secret|secret_key|secret_token|api_key|private_key|access_token|refresh_token|token_hash|ssn|credit_card|card_number|bank_account|salt)(?:$|_)/i;

const SENSITIVE_ZMODEL_ATTR_REGEX = /@(?:password|omit|pii)\b/i;

function isSensitiveName(fieldName: string, columnName: string): boolean {
  return SENSITIVE_COLUMN_REGEX.test(columnName) || SENSITIVE_COLUMN_REGEX.test(fieldName);
}

function parseZModelForClientAudit(zmodelText: string): Map<string, ParsedModelAuditInfo> {
  const models = new Map<string, ParsedModelAuditInfo>();
  const modelNames = new Set<string>();
  const modelBlocks: Array<{ readonly modelName: string; readonly body: string }> = [];
  const modelRegex = /\bmodel\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{([\s\S]*?)\n\}/g;

  let match: RegExpExecArray | null;
  while ((match = modelRegex.exec(zmodelText)) !== null) {
    const modelName = match[1]!;
    const body = match[2]!;
    modelNames.add(modelName);
    modelBlocks.push({ modelName, body });
  }

  for (const { modelName, body } of modelBlocks) {
    const mapMatch = body.match(/@@map\(\s*"([^"]+)"\s*\)/);
    const table = (mapMatch?.[1] ?? modelName).trim();

    let hasReadPolicy = false;
    const allowRegex = /@@allow\(\s*["']([^"']+)["']/g;
    let allowMatch: RegExpExecArray | null;
    while ((allowMatch = allowRegex.exec(body)) !== null) {
      const ops = allowMatch[1]!
        .split(",")
        .map((s) => s.trim().toLowerCase());
      if (ops.includes("read") || ops.includes("all")) {
        hasReadPolicy = true;
        break;
      }
    }

    const safeColumns: string[] = [];
    const sensitiveColumns: string[] = [];
    for (const rawLine of body.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("//") || line.startsWith("@@")) continue;
      const fieldMatch = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*)/);
      if (!fieldMatch) continue;
      const fieldName = fieldMatch[1]!;
      const rawType = fieldMatch[2]!;
      if (/@relation\b/.test(line) || modelNames.has(rawType)) continue;
      const colMap = line.match(/@map\(\s*"([^"]+)"\s*\)/);
      const colName = (colMap?.[1] ?? fieldName).trim();
      if (SENSITIVE_ZMODEL_ATTR_REGEX.test(line) || isSensitiveName(fieldName, colName)) {
        if (!sensitiveColumns.includes(colName)) sensitiveColumns.push(colName);
      } else {
        if (!safeColumns.includes(colName)) safeColumns.push(colName);
      }
    }

    models.set(table.toLowerCase(), {
      table,
      hasReadPolicy,
      hasExplicitPolicyKnowledge: true,
      safeColumns,
      sensitiveColumns,
    });
  }

  return models;
}

function buildModelAuditMap(input: LintClientDataQueriesInput): Map<string, ParsedModelAuditInfo> {
  const map = input.zmodelText ? parseZModelForClientAudit(input.zmodelText) : new Map<string, ParsedModelAuditInfo>();
  if (input.catalog) {
    for (const model of input.catalog.models) {
      if (model.ignored) continue;
      const key = model.table.toLowerCase();
      if (map.has(key)) continue;
      const safeColumns: string[] = [];
      const sensitiveColumns: string[] = [];
      for (const field of model.fields) {
        if (field.ignored || field.kind === "relation" || field.kind === "unsupported") continue;
        if (isSensitiveName(field.name, field.column)) {
          if (!sensitiveColumns.includes(field.column)) sensitiveColumns.push(field.column);
        } else {
          if (!safeColumns.includes(field.column)) safeColumns.push(field.column);
        }
      }
      map.set(key, {
        table: model.table,
        hasReadPolicy: true,
        hasExplicitPolicyKnowledge: false,
        safeColumns,
        sensitiveColumns,
      });
    }
  }
  return map;
}

function stripSchemaPrefix(rawTable: string): string {
  const trimmed = rawTable.trim();
  const dotIdx = trimmed.lastIndexOf(".");
  return (dotIdx >= 0 ? trimmed.slice(dotIdx + 1) : trimmed).toLowerCase();
}

function extractChainWindow(content: string, startIndex: number): string {
  const maxEnd = Math.min(content.length, startIndex + 360);
  const semiIdx = content.indexOf(";", startIndex);
  const end = semiIdx >= 0 && semiIdx < maxEnd ? semiIdx : maxEnd;
  return content.slice(startIndex, end);
}

/**
 * Compile-time client-to-ZModel query safety audit:
 * - `SC4214`: warns/errors when browser/client code reads a table without `@@allow("read", ...)`
 *   or directly writes (`insert`/`update`/`upsert`/`delete`) a Command-governed table.
 * - `SC4215`: flags wildcard `.select("*")` / `.select()` on tables with sensitive/PII columns
 *   (attaching `narrow_client_select_columns` Autofix-First) or explicit selection of sensitive columns.
 */
export function lintClientDataQueries(input: LintClientDataQueriesInput): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const modelsByTable = buildModelAuditMap(input);
  const governedTableSet = new Set(
    (input.governedTables ?? []).map((t) => stripSchemaPrefix(t)),
  );
  const profile = input.governance ?? "standard";
  const fromRegex = /\.from\(\s*["']([^"']+)["']\s*\)/g;
  const selectRegex = /\.select\(\s*(?:(["'])([\s\S]*?)\1\s*)?\)/;
  const directWriteRegex = /\.(insert|update|upsert|delete)\s*\(/;

  for (const source of input.clientFiles) {
    const normFile = source.file.replaceAll("\\", "/");
    if (/\.(?:test|spec|d)\.(?:ts|mts|cts|tsx|js|jsx)$/.test(normFile)) continue;

    fromRegex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = fromRegex.exec(source.content)) !== null) {
      const rawTable = match[1]!;
      const tableKey = stripSchemaPrefix(rawTable);
      const line = source.content.slice(0, match.index).split(/\r?\n/).length;
      const chain = extractChainWindow(source.content, match.index);
      const modelInfo = modelsByTable.get(tableKey);
      const selectMatch = selectRegex.exec(chain);
      const writeMatch = directWriteRegex.exec(chain);

      if (selectMatch && modelInfo && modelInfo.hasExplicitPolicyKnowledge && !modelInfo.hasReadPolicy) {
        const meta = CLIENT_QUERY_DIAGNOSTIC_CODES["client-unprotected-table-access"];
        diagnostics.push({
          severity: "error",
          code: "client-unprotected-table-access",
          errorCode: meta.code,
          docsUrl: meta.docsUrl,
          file: source.file,
          line,
          message: `Client query in "${source.file}" reads "${rawTable}" via .select(), but ZModel declares no @@allow("read", ...) policy on "${modelInfo.table}".`,
          suggestion: `Add explicit tenant/owner @@allow("read", ...) RLS policy in zenstack/schema.zmodel or expose a narrow server Query endpoint.`,
        });
      }

      if (writeMatch && governedTableSet.has(tableKey)) {
        const meta = CLIENT_QUERY_DIAGNOSTIC_CODES["client-unprotected-table-access"];
        diagnostics.push({
          severity: profile === "starter" ? "warn" : "error",
          code: "client-unprotected-table-access",
          errorCode: meta.code,
          docsUrl: meta.docsUrl,
          file: source.file,
          line,
          message: `Client code in "${source.file}" calls .from("${rawTable}").${writeMatch[1]}() directly on a Command-governed table, bypassing permission, idempotency, transaction, and audit guarantees.`,
          suggestion: `Route mutations for "${rawTable}" through the generated Command client or POST/PATCH/DELETE API endpoint instead of direct browser table writes.`,
        });
      }

      if (selectMatch && modelInfo && modelInfo.sensitiveColumns.length > 0) {
        const selectedArg = selectMatch[2]?.trim();
        const isWildcard = !selectedArg || selectedArg === "*";
        const meta = CLIENT_QUERY_DIAGNOSTIC_CODES["client-sensitive-column-exposure"];

        if (isWildcard) {
          const safeCols = [...modelInfo.safeColumns];
          diagnostics.push({
            severity: profile === "enterprise" ? "error" : "warn",
            code: "client-sensitive-column-exposure",
            errorCode: meta.code,
            docsUrl: meta.docsUrl,
            file: source.file,
            line,
            message: `Client query in "${source.file}" uses .select(${selectedArg ? `"*"` : ""}) on "${rawTable}", which includes sensitive/PII column(s): ${modelInfo.sensitiveColumns.join(", ")}.`,
            suggestion:
              safeCols.length > 0
                ? `Narrow .select(...) to explicit safe columns: "${safeCols.join(", ")}".`
                : `Specify explicit non-sensitive columns in .select(...) or project a public view/DTO.`,
            ...(safeCols.length > 0
              ? {
                  fix: {
                    type: "narrow_client_select_columns" as const,
                    targetFile: source.file,
                    table: rawTable,
                    columns: safeCols,
                  },
                }
              : {}),
          });
        } else {
          const requestedCols = selectedArg
            .split(",")
            .map((part) => part.trim().split(/[\s:(]+/)[0] ?? "")
            .filter((part) => part.length > 0);
          const sensitiveSet = new Set(modelInfo.sensitiveColumns.map((c) => c.toLowerCase()));
          const leakedCols = requestedCols.filter((c) => sensitiveSet.has(c.toLowerCase()));
          if (leakedCols.length > 0) {
            diagnostics.push({
              severity: "error",
              code: "client-sensitive-column-exposure",
              errorCode: meta.code,
              docsUrl: meta.docsUrl,
              file: source.file,
              line,
              message: `Client query in "${source.file}" explicitly selects sensitive/PII column(s) (${leakedCols.join(", ")}) from "${rawTable}".`,
              suggestion: `Remove sensitive columns from client .select(...) and project only safe display fields.`,
            });
          }
        }
      }
    }
  }

  return diagnostics;
}
