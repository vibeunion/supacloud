import { createHash } from "node:crypto";
import { normalizeNamedSqlParametersForAst } from "@supacloud/db";
import type { Diagnostic } from "./types";
import { COMPILER_DIAGNOSTIC_CODES } from "./validate";

export interface SqlPrepareQuerySpec {
  readonly id: string;
  readonly file: string;
  readonly line: number;
  readonly sql: string;
}

export interface SqlPrepareColumnMeta {
  readonly name: string;
  readonly typeOid?: number;
  readonly nullable?: boolean;
}

export interface SqlExplainIssueSummary {
  readonly kind: "seq-scan" | "external-sort" | "explicit-sort";
  readonly schema: string;
  readonly table?: string;
  readonly filter?: string;
  readonly sortKey?: readonly string[];
  readonly sortSpaceType?: string;
  readonly sortMethod?: string;
  readonly planRows: number;
  readonly totalCost: number;
}

export interface SqlExplainPlanSummary {
  readonly rootNodeType: string;
  readonly totalCost: number;
  readonly planRows: number;
  readonly indexScans: readonly string[];
  readonly seqScans: readonly string[];
  readonly sortKeys: readonly (readonly string[])[];
  readonly issues: readonly SqlExplainIssueSummary[];
}

export interface SqlPrepareCacheEntry {
  readonly hash: string;
  readonly sql: string;
  readonly paramTypes: readonly string[];
  readonly columns: readonly SqlPrepareColumnMeta[];
  readonly verifiedAt: string;
  readonly explainPlan?: SqlExplainPlanSummary;
}

export interface SqlPrepareCacheDocument {
  readonly version: 1;
  readonly schemaHash?: string;
  readonly queries: Readonly<Record<string, SqlPrepareCacheEntry>>;
}

export type SqlPrepareResult =
  | {
      readonly ok: true;
      readonly paramTypes: readonly string[];
      readonly columns: readonly SqlPrepareColumnMeta[];
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly code?: string;
    };

export type SqlExplainResult =
  | {
      readonly ok: true;
      readonly planJson: unknown;
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly code?: string;
    };

export interface SqlPrepareExecutor {
  prepare(sql: string): Promise<SqlPrepareResult>;
  explain?(sql: string, paramTypes?: readonly string[]): Promise<SqlExplainResult>;
}

export interface SqlExplainAnalysisOptions {
  readonly highCardinalityTables?: readonly string[];
  readonly minHighCardinalityRows?: number;
  readonly minSortRows?: number;
  readonly strict?: boolean;
}

export interface PgExplainQueryableClient {
  query<T = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<{ readonly rows: readonly T[] }>;
  transaction?<T>(fn: (tx: {
    query<R = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<{ readonly rows: readonly R[] }>;
    exec?(sql: string): Promise<void>;
  }) => Promise<T>): Promise<T>;
}

export interface CreatePgQueryExplainExecutorOptions {
  /**
   * When true, runs `EXPLAIN` with `SET LOCAL enable_seqscan = off` so schema-only
   * 0-row PGlite preflight databases still choose `Index Scan` whenever a covering
   * B-tree index exists and only fall back to `Seq Scan` / `Sort` when unindexed.
   */
  readonly preflightIndexProbe?: boolean;
}

export interface SqlSourceFileInput {
  readonly file: string;
  readonly content: string;
}

export const SQL_PREPARE_DIAGNOSTIC_CODES = {
  "sql-prepare-invalid": {
    errorCode: "SC6029",
    docsUrl: "https://supacloud.dev/errors/SC6029",
  },
  "sql-prepare-cache-miss": {
    errorCode: "SC6030",
    docsUrl: "https://supacloud.dev/errors/SC6030",
  },
  "sql-prepare-schema-drift": {
    errorCode: "SC6031",
    docsUrl: "https://supacloud.dev/errors/SC6031",
  },
} as const;

const STATEMENT_START_RE = /^\s*(?:SELECT|INSERT|UPDATE|DELETE|WITH)\b/i;

export function normalizeSqlForPrepareHash(sql: string): string {
  return sql.trim().replace(/\s+/g, " ");
}

export function hashSqlQuery(sql: string): string {
  return createHash("sha256").update(normalizeSqlForPrepareHash(sql)).digest("hex");
}

function isIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_$]/.test(ch);
}

function skipWhitespaceAndComments(src: string, start: number): number {
  let i = start;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i += 1;
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      i += 2;
      while (i < src.length && src[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    break;
  }
  return i;
}

function skipQuotedString(src: string, start: number, quote: "'" | '"'): number {
  let i = start + 1;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === quote) return i + 1;
    i += 1;
  }
  return i;
}

function readBracedExpressionEnd(src: string, startBrace: number): number {
  let depth = 1;
  let i = startBrace + 1;
  while (i < src.length && depth > 0) {
    const ch = src[i]!;
    if (ch === "'" || ch === '"') {
      i = skipQuotedString(src, i, ch);
      continue;
    }
    if (ch === "`") {
      const inner = readTemplateLiteral(src, i, 0);
      i = inner.end;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") depth -= 1;
    i += 1;
  }
  return i;
}

function readTemplateLiteral(
  src: string,
  backtickStart: number,
  initialPlaceholderOffset: number,
): { readonly sql: string; readonly end: number; readonly interpolationCount: number } {
  let i = backtickStart + 1;
  let out = "";
  let placeholderIndex = initialPlaceholderOffset;
  let interpolationCount = 0;

  while (i < src.length) {
    const ch = src[i]!;
    if (ch === "\\") {
      const next = src[i + 1];
      if (next !== undefined) out += next === "n" ? "\n" : next === "t" ? "\t" : next;
      i += 2;
      continue;
    }
    if (ch === "`") {
      return { sql: out, end: i + 1, interpolationCount };
    }
    if (ch === "$" && src[i + 1] === "{") {
      placeholderIndex += 1;
      interpolationCount += 1;
      out += `$${placeholderIndex}`;
      i = readBracedExpressionEnd(src, i + 1);
      continue;
    }
    out += ch;
    i += 1;
  }
  return { sql: out, end: i, interpolationCount };
}

function highestExistingPlaceholder(sql: string): number {
  let max = 0;
  for (const match of sql.matchAll(/\$(\d+)/g)) {
    const n = Number(match[1]);
    if (Number.isSafeInteger(n) && n > max) max = n;
  }
  return max;
}

function lineAt(src: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < src.length; i += 1) {
    if (src[i] === "\n") line += 1;
  }
  return line;
}

/**
 * Extracts static `sql\`...\`` tagged templates (substituting interpolations with
 * `$1..$N`) and static `.query("SELECT|INSERT|UPDATE|DELETE|WITH ...")` calls
 * for real PostgreSQL `PREPARE` validation and offline `.supacloud/sql-prepare-cache.json` snapshots.
 */
export function extractStaticSqlQueriesFromSource(
  files: readonly SqlSourceFileInput[],
): SqlPrepareQuerySpec[] {
  const specs: SqlPrepareQuerySpec[] = [];

  for (const entry of files) {
    const src = entry.content;
    let i = 0;
    let queryCounter = 0;

    while (i < src.length) {
      const ch = src[i]!;
      if (ch === "/" && src[i + 1] === "/") {
        i += 2;
        while (i < src.length && src[i] !== "\n") i += 1;
        continue;
      }
      if (ch === "/" && src[i + 1] === "*") {
        i += 2;
        while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i += 1;
        i += 2;
        continue;
      }
      if (ch === "'" || ch === '"') {
        i = skipQuotedString(src, i, ch);
        continue;
      }
      if (ch === "`") {
        const tpl = readTemplateLiteral(src, i, 0);
        i = tpl.end;
        continue;
      }

      if (isIdentChar(ch)) {
        const start = i;
        while (i < src.length && isIdentChar(src[i])) i += 1;
        const ident = src.slice(start, i);

        if (ident === "sql") {
          const afterWs = skipWhitespaceAndComments(src, i);
          if (src[afterWs] === "`") {
            const rawTpl = readTemplateLiteral(src, afterWs, 0);
            const sqlText = rawTpl.sql.trim();
            if (STATEMENT_START_RE.test(sqlText)) {
              queryCounter += 1;
              specs.push({
                id: `${entry.file}#${queryCounter}`,
                file: entry.file,
                line: lineAt(src, start),
                sql: sqlText,
              });
            }
            i = rawTpl.end;
            continue;
          }
        }

        if (ident === "query" || ident === "unsafe") {
          const afterWs = skipWhitespaceAndComments(src, i);
          if (src[afterWs] === "(") {
            const argStart = skipWhitespaceAndComments(src, afterWs + 1);
            const q = src[argStart];
            if (q === "'" || q === '"') {
              const end = skipQuotedString(src, argStart, q);
              const literal = src.slice(argStart + 1, end - 1).trim();
              if (STATEMENT_START_RE.test(literal)) {
                queryCounter += 1;
                specs.push({
                  id: `${entry.file}#${queryCounter}`,
                  file: entry.file,
                  line: lineAt(src, start),
                  sql: literal,
                });
              }
              i = end;
              continue;
            }
            if (q === "`") {
              const preview = readTemplateLiteral(src, argStart, 0);
              if (preview.interpolationCount === 0 && STATEMENT_START_RE.test(preview.sql)) {
                queryCounter += 1;
                specs.push({
                  id: `${entry.file}#${queryCounter}`,
                  file: entry.file,
                  line: lineAt(src, start),
                  sql: preview.sql.trim(),
                });
              }
              i = preview.end;
              continue;
            }
          }
        }
        continue;
      }

      i += 1;
    }
  }

  return specs;
}

/**
 * Verifies extracted SQL statements either live against PostgreSQL (`PREPARE`)
 * or offline against `.supacloud/sql-prepare-cache.json` (CI mode with zero DB).
 */
const READ_ONLY_EXPLAIN_START_RE = /^\s*(?:SELECT|WITH)\b/i;
const AGGREGATE_PLAN_NODES: ReadonlySet<string> = new Set([
  "Aggregate",
  "GroupAggregate",
  "HashAggregate",
  "MixedAggregate",
]);
const SELECTIVE_PARENT_NODES: ReadonlySet<string> = new Set([
  "Limit",
  "Sort",
  "Incremental Sort",
  "Aggregate",
  "Group",
  "GroupAggregate",
  "HashAggregate",
  "Unique",
  "Nested Loop",
  "Merge Join",
  "Hash Join",
]);

function normalizeHighCardinalitySet(tables: readonly string[] | undefined): Set<string> {
  const out = new Set<string>();
  for (const raw of tables ?? []) {
    const clean = raw.trim().replace(/"+/g, "").toLowerCase();
    if (!clean) continue;
    out.add(clean);
    if (!clean.includes(".")) out.add(`public.${clean}`);
  }
  return out;
}

function unwrapExplainRootPlan(planJson: unknown): Record<string, unknown> | null {
  let cur: unknown = planJson;
  if (typeof cur === "string") {
    try {
      cur = JSON.parse(cur);
    } catch {
      return null;
    }
  }
  if (Array.isArray(cur) && cur.length > 0) cur = cur[0];
  if (typeof cur === "object" && cur !== null) {
    const rec = cur as Record<string, unknown>;
    if (rec["QUERY PLAN"] !== undefined) return unwrapExplainRootPlan(rec["QUERY PLAN"]);
    if (typeof rec["Plan"] === "object" && rec["Plan"] !== null) {
      return rec["Plan"] as Record<string, unknown>;
    }
    if (typeof rec["Node Type"] === "string") return rec;
  }
  return null;
}

/**
 * Inspects a PostgreSQL / PGlite `EXPLAIN (FORMAT JSON)` plan tree for high-cardinality
 * `Seq Scan` and explicit / external-disk `Sort` degradations (`SC4255`).
 */
export function analyzePostgresExplainJson(
  planJson: unknown,
  options: SqlExplainAnalysisOptions = {},
): SqlExplainPlanSummary | null {
  const root = unwrapExplainRootPlan(planJson);
  if (!root) return null;

  const minRows = options.minHighCardinalityRows ?? 1_000;
  const minSortRows = options.minSortRows ?? minRows;
  const highCardSet = normalizeHighCardinalitySet(options.highCardinalityTables);

  const indexScans: string[] = [];
  const seqScans: string[] = [];
  const sortKeys: Array<readonly string[]> = [];
  const issues: SqlExplainIssueSummary[] = [];

  const isHighCardTable = (schema: string, table: string, planRows: number, removedRows: number, totalCost: number): boolean => {
    const fq = `${schema}.${table}`.toLowerCase();
    return (
      highCardSet.has(fq)
      || highCardSet.has(table.toLowerCase())
      || planRows >= minRows
      || removedRows >= minRows
      || totalCost >= 1_000_000_000
    );
  };

  const walk = (
    node: Record<string, unknown>,
    hasSelectiveAncestor: boolean,
  ): { scannedTables: Array<{ schema: string; table: string; highCard: boolean }> } => {
    const nodeType = typeof node["Node Type"] === "string" ? node["Node Type"] : "Unknown";
    const schema = typeof node["Schema"] === "string" && node["Schema"] ? node["Schema"] : "public";
    const table = typeof node["Relation Name"] === "string" ? node["Relation Name"] : undefined;
    const indexName = typeof node["Index Name"] === "string" ? node["Index Name"] : undefined;
    const planRows = typeof node["Plan Rows"] === "number" ? node["Plan Rows"] : 0;
    const totalCost = typeof node["Total Cost"] === "number" ? node["Total Cost"] : 0;
    const filter = typeof node["Filter"] === "string" ? node["Filter"] : undefined;
    const removedRows = typeof node["Rows Removed by Filter"] === "number" ? node["Rows Removed by Filter"] : 0;

    if (
      nodeType === "Index Scan"
      || nodeType === "Index Only Scan"
      || nodeType === "Bitmap Index Scan"
      || nodeType === "Bitmap Heap Scan"
    ) {
      const label = indexName ?? (table ? `${schema}.${table}` : nodeType);
      if (!indexScans.includes(label)) indexScans.push(label);
    }

    const childrenRaw = Array.isArray(node["Plans"]) ? (node["Plans"] as unknown[]) : [];
    const childNodes = childrenRaw.filter(
      (c): c is Record<string, unknown> => typeof c === "object" && c !== null,
    );
    const nextSelective = hasSelectiveAncestor || SELECTIVE_PARENT_NODES.has(nodeType);
    const scannedTables: Array<{ schema: string; table: string; highCard: boolean }> = [];

    for (const child of childNodes) {
      const sub = walk(child, nextSelective);
      for (const st of sub.scannedTables) scannedTables.push(st);
    }

    if (table) {
      const highCard = isHighCardTable(schema, table, planRows, removedRows, totalCost);
      scannedTables.push({ schema, table, highCard });
      if (nodeType === "Seq Scan") {
        const fq = `${schema}.${table}`;
        if (!seqScans.includes(fq)) seqScans.push(fq);
        if (highCard && (Boolean(filter) || hasSelectiveAncestor)) {
          issues.push({
            kind: "seq-scan",
            schema,
            table,
            ...(filter !== undefined ? { filter } : {}),
            planRows,
            totalCost,
          });
        }
      }
    }

    if (nodeType === "Sort") {
      const rawKeys = Array.isArray(node["Sort Key"])
        ? (node["Sort Key"] as unknown[]).filter((k): k is string => typeof k === "string")
        : [];
      if (rawKeys.length > 0) sortKeys.push(rawKeys);
      const sortSpaceType = typeof node["Sort Space Type"] === "string" ? node["Sort Space Type"] : undefined;
      const sortMethod = typeof node["Sort Method"] === "string" ? node["Sort Method"] : undefined;
      const isExternalDisk =
        sortSpaceType?.toLowerCase() === "disk"
        || Boolean(sortMethod && sortMethod.toLowerCase().includes("external"));
      const immediateChildType =
        childNodes.length === 1 && typeof childNodes[0]!["Node Type"] === "string"
          ? (childNodes[0]!["Node Type"] as string)
          : "";
      const isPostAggregationSort = AGGREGATE_PLAN_NODES.has(immediateChildType);
      const primaryHighCardTable = scannedTables.find((t) => t.highCard);
      const primaryTable = primaryHighCardTable ?? scannedTables[0];

      if (isExternalDisk) {
        issues.push({
          kind: "external-sort",
          schema: primaryTable?.schema ?? schema,
          ...(primaryTable?.table ? { table: primaryTable.table } : {}),
          ...(rawKeys.length > 0 ? { sortKey: rawKeys } : {}),
          ...(sortSpaceType ? { sortSpaceType } : {}),
          ...(sortMethod ? { sortMethod } : {}),
          planRows,
          totalCost,
        });
      } else if (!isPostAggregationSort && (Boolean(primaryHighCardTable) || planRows >= minSortRows)) {
        issues.push({
          kind: "explicit-sort",
          schema: primaryTable?.schema ?? schema,
          ...(primaryTable?.table ? { table: primaryTable.table } : {}),
          ...(rawKeys.length > 0 ? { sortKey: rawKeys } : {}),
          ...(sortSpaceType ? { sortSpaceType } : {}),
          ...(sortMethod ? { sortMethod } : {}),
          planRows,
          totalCost,
        });
      }
    }

    return { scannedTables };
  };

  walk(root, false);

  return {
    rootNodeType: typeof root["Node Type"] === "string" ? (root["Node Type"] as string) : "Unknown",
    totalCost: typeof root["Total Cost"] === "number" ? (root["Total Cost"] as number) : 0,
    planRows: typeof root["Plan Rows"] === "number" ? (root["Plan Rows"] as number) : 0,
    indexScans,
    seqScans,
    sortKeys,
    issues,
  };
}

/**
 * Converts PostgreSQL / PGlite `EXPLAIN (FORMAT JSON)` plan degradations (`Seq Scan` /
 * external or explicit `Sort`) into `SC4255` compiler diagnostics.
 */
export function explainPlanDegradationsToDiagnostics(input: {
  readonly file: string;
  readonly line: number;
  readonly summary: SqlExplainPlanSummary;
  readonly strict?: boolean;
}): Diagnostic[] {
  const meta = COMPILER_DIAGNOSTIC_CODES["linq-missing-composite-index"];
  const out: Diagnostic[] = [];
  const seen = new Set<string>();

  for (const issue of input.summary.issues) {
    const targetLabel = issue.table ? `${issue.schema}.${issue.table}` : issue.schema;
    const sig = `${issue.kind}:${targetLabel}:${(issue.sortKey ?? []).join(",")}:${issue.filter ?? ""}`;
    if (seen.has(sig)) continue;
    seen.add(sig);

    const detail =
      issue.kind === "seq-scan"
        ? `PostgreSQL EXPLAIN detected a high-cardinality Seq Scan on ${targetLabel}${issue.filter ? ` (Filter: ${issue.filter})` : ""} (est. rows=${String(issue.planRows)}, cost=${issue.totalCost.toFixed(2)}).`
        : issue.kind === "external-sort"
          ? `PostgreSQL EXPLAIN detected an External Disk Sort on ${targetLabel}${issue.sortKey ? ` (Sort Key: ${issue.sortKey.join(", ")})` : ""} (${issue.sortMethod ?? "Disk"}; est. rows=${String(issue.planRows)}, cost=${issue.totalCost.toFixed(2)}).`
          : `PostgreSQL EXPLAIN detected a non-indexed explicit Sort on high-cardinality table ${targetLabel}${issue.sortKey ? ` (Sort Key: ${issue.sortKey.join(", ")})` : ""} (est. rows=${String(issue.planRows)}, cost=${issue.totalCost.toFixed(2)}).`;

    out.push({
      severity: input.strict ? "error" : "warn",
      code: "linq-missing-composite-index",
      errorCode: meta?.code ?? "SC4255",
      ...(meta ? { docsUrl: meta.docsUrl } : {}),
      file: input.file,
      line: input.line,
      message: detail,
      suggestion:
        issue.kind === "seq-scan"
          ? `Add a covering B-tree composite index on ${targetLabel} matching the leading equality/filter columns in schema.zmodel (@@index([...])) or migrations/*.sql.`
          : `Add a directional B-tree composite index on ${targetLabel} matching the equality prefix and ORDER BY / GROUP BY sort keys so PostgreSQL can stream tuples via Index Scan without an explicit Sort.`,
      evidence: [
        {
          kind: "declaration",
          source: targetLabel,
          detail,
        },
      ],
    });
  }
  return out;
}

function sentinelSqlLiteralForPgType(rawType: string): string {
  const base = rawType.trim().toLowerCase().replace(/^pg_catalog\./, "");
  if (base.endsWith("[]") || base.startsWith("_")) {
    const elem = base.endsWith("[]") ? base.slice(0, -2) : base.slice(1);
    return `ARRAY[${sentinelSqlLiteralForPgType(elem)}]`;
  }
  if (base === "uuid") return "'00000000-0000-0000-0000-000000000001'::uuid";
  if (base === "bool" || base === "boolean") return "TRUE";
  if (base.startsWith("int") || base === "smallint" || base === "bigint" || base === "oid") return "1";
  if (base.startsWith("float") || base === "real" || base === "double precision" || base === "numeric" || base === "decimal") return "1";
  if (base === "date") return "'2026-01-01'::date";
  if (base.startsWith("timestamp")) return "'2026-01-01T00:00:00Z'::timestamptz";
  if (base === "json" || base === "jsonb") return "'{}'::jsonb";
  return "'sample'";
}

/**
 * Creates a live `SqlPrepareExecutor` (implementing both `prepare` and `explain`)
 * backed by an embedded `PGlite` engine or PostgreSQL client.
 */
export function createPgQueryExplainExecutor(
  client: PgExplainQueryableClient,
  options: CreatePgQueryExplainExecutorOptions = {},
): SqlPrepareExecutor {
  let seq = 0;
  return {
    async prepare(rawSql: string): Promise<SqlPrepareResult> {
      const sql = normalizeNamedSqlParametersForAst(rawSql).trim().replace(/;+\s*$/, "");
      const stmtName = `__sc_prep_${String(++seq)}`;
      try {
        await client.query(`PREPARE ${stmtName} AS ${sql}`);
        try {
          const meta = await client.query<{ param_types?: string[] }>(
            `SELECT parameter_types::text[] AS param_types FROM pg_prepared_statements WHERE name = $1`,
            [stmtName],
          );
          const paramTypes = Array.isArray(meta.rows[0]?.param_types) ? meta.rows[0]!.param_types! : [];
          return { ok: true, paramTypes, columns: [] };
        } finally {
          await client.query(`DEALLOCATE ${stmtName}`).catch(() => {});
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const code = typeof (err as { code?: unknown })?.code === "string" ? (err as { code: string }).code : undefined;
        return { ok: false, error: msg, ...(code ? { code } : {}) };
      }
    },

    async explain(rawSql: string, knownParamTypes?: readonly string[]): Promise<SqlExplainResult> {
      const sql = normalizeNamedSqlParametersForAst(rawSql).trim().replace(/;+\s*$/, "");
      if (!READ_ONLY_EXPLAIN_START_RE.test(sql)) {
        return { ok: false, error: "EXPLAIN plan verification applies only to SELECT / WITH queries." };
      }
      const runExplainWithRunner = async (
        q: <T = Record<string, unknown>>(s: string, p?: readonly unknown[]) => Promise<{ readonly rows: readonly T[] }>,
      ): Promise<SqlExplainResult> => {
        if (options.preflightIndexProbe) {
          await q("SET LOCAL enable_seqscan = off");
        }
        try {
          const genericRes = await q<Record<string, unknown>>(`EXPLAIN (FORMAT JSON, GENERIC_PLAN) ${sql}`);
          const payload = genericRes.rows[0]?.["QUERY PLAN"] ?? genericRes.rows[0];
          return { ok: true, planJson: payload };
        } catch {
          // Fallback for engines or untyped placeholders requiring PREPARE + EXECUTE
          const stmtName = `__sc_exp_${String(++seq)}`;
          await q(`PREPARE ${stmtName} AS ${sql}`);
          try {
            let pTypes = knownParamTypes;
            if (!pTypes) {
              const meta = await q<{ param_types?: string[] }>(
                `SELECT parameter_types::text[] AS param_types FROM pg_prepared_statements WHERE name = $1`,
                [stmtName],
              );
              pTypes = meta.rows[0]?.param_types ?? [];
            }
            const maxSlot = highestExistingPlaceholder(sql);
            const argCount = Math.max(pTypes.length, maxSlot);
            const argsSql =
              argCount === 0
                ? ""
                : `(${Array.from({ length: argCount }, (_, idx) => sentinelSqlLiteralForPgType(pTypes?.[idx] ?? "text")).join(", ")})`;
            const expRes = await q<Record<string, unknown>>(`EXPLAIN (FORMAT JSON) EXECUTE ${stmtName}${argsSql}`);
            const payload = expRes.rows[0]?.["QUERY PLAN"] ?? expRes.rows[0];
            return { ok: true, planJson: payload };
          } finally {
            await q(`DEALLOCATE ${stmtName}`).catch(() => {});
          }
        }
      };

      try {
        if (options.preflightIndexProbe && typeof client.transaction === "function") {
          return await client.transaction((tx) => runExplainWithRunner((s, p) => tx.query(s, p)));
        }
        return await runExplainWithRunner((s, p) => client.query(s, p));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const code = typeof (err as { code?: unknown })?.code === "string" ? (err as { code: string }).code : undefined;
        return { ok: false, error: msg, ...(code ? { code } : {}) };
      }
    },
  };
}

/**
 * Verifies extracted SQL statements either live against PostgreSQL / PGlite (`PREPARE` +
 * optional `EXPLAIN (FORMAT JSON)` `SC4255` plan verification) or offline against
 * `.supacloud/sql-prepare-cache.json` (CI mode with zero DB).
 */
export async function verifySqlQueriesAgainstPostgres(options: {
  readonly queries: readonly SqlPrepareQuerySpec[];
  readonly executor?: SqlPrepareExecutor;
  readonly cache?: SqlPrepareCacheDocument;
  readonly offline?: boolean;
  readonly schemaHash?: string;
  readonly verifyExplainPlans?: boolean | SqlExplainAnalysisOptions;
}): Promise<{
  readonly ok: boolean;
  readonly mode: "live" | "offline";
  readonly diagnostics: Diagnostic[];
  readonly cache: SqlPrepareCacheDocument;
  readonly verifiedCount: number;
}> {
  const mode: "live" | "offline" = options.offline || !options.executor ? "offline" : "live";
  const explainOpts: SqlExplainAnalysisOptions | undefined =
    options.verifyExplainPlans === true
      ? {}
      : typeof options.verifyExplainPlans === "object"
        ? options.verifyExplainPlans
        : undefined;
  const diagnostics: Diagnostic[] = [];
  const nextQueries: Record<string, SqlPrepareCacheEntry> = {};
  let verifiedCount = 0;

  if (mode === "offline") {
    const cache = options.cache;
    if (!cache) {
      for (const spec of options.queries) {
        diagnostics.push({
          severity: "error",
          code: "sql-prepare-cache-miss",
          ...SQL_PREPARE_DIAGNOSTIC_CODES["sql-prepare-cache-miss"],
          file: spec.file,
          line: spec.line,
          message: `No offline sql-prepare cache entry found for query (${spec.id}). Run verification against SupaCloud Lite / PG to refresh cache.`,
          suggestion: "Generate .supacloud/sql-prepare-cache.json against local PGlite or PG18 and commit it.",
        });
      }
      return {
        ok: diagnostics.filter((d) => d.severity === "error").length === 0,
        mode,
        diagnostics,
        cache: {
          version: 1,
          ...(options.schemaHash !== undefined ? { schemaHash: options.schemaHash } : {}),
          queries: {},
        },
        verifiedCount: 0,
      };
    }

    if (options.schemaHash && cache.schemaHash && options.schemaHash !== cache.schemaHash) {
      diagnostics.push({
        severity: "error",
        code: "sql-prepare-schema-drift",
        ...SQL_PREPARE_DIAGNOSTIC_CODES["sql-prepare-schema-drift"],
        message: `SQL prepare cache schemaHash (${cache.schemaHash.slice(0, 12)}) does not match current ZModel schemaHash (${options.schemaHash.slice(0, 12)}).`,
        suggestion: "Re-run live SQL PREPARE verification to refresh .supacloud/sql-prepare-cache.json after schema changes.",
      });
    }

    for (const spec of options.queries) {
      const normalized = normalizeSqlForPrepareHash(spec.sql);
      const hash = hashSqlQuery(normalized);
      const cached = cache.queries[hash];
      if (!cached) {
        diagnostics.push({
          severity: "error",
          code: "sql-prepare-cache-miss",
          ...SQL_PREPARE_DIAGNOSTIC_CODES["sql-prepare-cache-miss"],
          file: spec.file,
          line: spec.line,
          message: `SQL query is absent or modified relative to .supacloud/sql-prepare-cache.json (hash ${hash.slice(0, 12)}).`,
          suggestion: "Re-run live PREPARE verification against local PGlite or PostgreSQL and commit updated cache.",
        });
        continue;
      }
      if (explainOpts && cached.explainPlan) {
        diagnostics.push(
          ...explainPlanDegradationsToDiagnostics({
            file: spec.file,
            line: spec.line,
            summary: cached.explainPlan,
            ...(explainOpts.strict !== undefined ? { strict: explainOpts.strict } : {}),
          }),
        );
      }
      nextQueries[hash] = cached;
      verifiedCount += 1;
    }

    return {
      ok: diagnostics.filter((d) => d.severity === "error").length === 0,
      mode,
      diagnostics,
      cache: {
        version: 1,
        ...(options.schemaHash !== undefined
          ? { schemaHash: options.schemaHash }
          : cache.schemaHash !== undefined
            ? { schemaHash: cache.schemaHash }
            : {}),
        queries: nextQueries,
      },
      verifiedCount,
    };
  }

  const executor = options.executor!;
  const nowIso = new Date().toISOString();
  for (const spec of options.queries) {
    const normalized = normalizeSqlForPrepareHash(spec.sql);
    const hash = hashSqlQuery(normalized);
    const res = await executor.prepare(spec.sql);
    if (!res.ok) {
      diagnostics.push({
        severity: "error",
        code: "sql-prepare-invalid",
        ...SQL_PREPARE_DIAGNOSTIC_CODES["sql-prepare-invalid"],
        file: spec.file,
        line: spec.line,
        message: `PostgreSQL PREPARE failed${res.code ? ` (${res.code})` : ""}: ${res.error}`,
        suggestion: "Check referenced table/column names and placeholder types against your PostgreSQL schema.",
      });
      continue;
    }

    let explainPlan: SqlExplainPlanSummary | undefined;
    if (explainOpts && typeof executor.explain === "function" && READ_ONLY_EXPLAIN_START_RE.test(spec.sql)) {
      const expRes = await executor.explain(spec.sql, res.paramTypes);
      if (expRes.ok) {
        const analyzed = analyzePostgresExplainJson(expRes.planJson, explainOpts);
        if (analyzed) {
          explainPlan = analyzed;
          diagnostics.push(
            ...explainPlanDegradationsToDiagnostics({
              file: spec.file,
              line: spec.line,
              summary: analyzed,
              ...(explainOpts.strict !== undefined ? { strict: explainOpts.strict } : {}),
            }),
          );
        }
      }
    }

    nextQueries[hash] = {
      hash,
      sql: normalized,
      paramTypes: [...res.paramTypes],
      columns: [...res.columns],
      verifiedAt: nowIso,
      ...(explainPlan ? { explainPlan } : {}),
    };
    verifiedCount += 1;
  }

  return {
    ok: diagnostics.filter((d) => d.severity === "error").length === 0,
    mode,
    diagnostics,
    cache: {
      version: 1,
      ...(options.schemaHash !== undefined ? { schemaHash: options.schemaHash } : {}),
      queries: nextQueries,
    },
    verifiedCount,
  };
}

const PG_OID_SCALAR_TS_MAP: Readonly<Record<number, string>> = Object.freeze({
  16: "boolean", // bool
  17: "Uint8Array", // bytea
  18: "string", // char
  19: "string", // name
  20: "string", // int8 (64-bit integer preserved without IEEE-754 precision loss)
  21: "number", // int2
  23: "number", // int4
  25: "string", // text
  26: "number", // oid
  114: "unknown", // json
  142: "string", // xml
  650: "string", // cidr
  700: "number", // float4
  701: "number", // float8
  790: "string", // money
  829: "string", // macaddr
  869: "string", // inet
  1042: "string", // bpchar
  1043: "string", // varchar
  1082: "string", // date
  1083: "string", // time
  1114: "string", // timestamp
  1184: "string", // timestamptz
  1186: "string", // interval
  1266: "string", // timetz
  1560: "string", // bit
  1562: "string", // varbit
  1700: "string", // numeric
  2950: "string", // uuid
  3802: "unknown", // jsonb
});

const PG_OID_ARRAY_ELEMENT_TS_MAP: Readonly<Record<number, string>> = Object.freeze({
  199: "unknown", // _json
  651: "string", // _cidr
  1000: "boolean", // _bool
  1001: "Uint8Array", // _bytea
  1002: "string", // _char
  1003: "string", // _name
  1005: "number", // _int2
  1007: "number", // _int4
  1009: "string", // _text
  1014: "string", // _bpchar
  1015: "string", // _varchar
  1016: "string", // _int8
  1021: "number", // _float4
  1022: "number", // _float8
  1028: "number", // _oid
  1040: "string", // _macaddr
  1041: "string", // _inet
  1115: "string", // _timestamp
  1182: "string", // _date
  1183: "string", // _time
  1185: "string", // _timestamptz
  1187: "string", // _interval
  1231: "string", // _numeric
  1270: "string", // _timetz
  2951: "string", // _uuid
  3807: "unknown", // _jsonb
});

/**
 * Maps a PostgreSQL `pg_type` OID from `sql-prepare-cache.json` to an exact,
 * `any`-free static TypeScript column type (`sqlx`-style offline query typing).
 */
export function pgTypeOidToTsType(oid: number | undefined, nullable = true): string {
  if (oid === undefined) return "unknown";
  const scalar = PG_OID_SCALAR_TS_MAP[oid];
  if (scalar !== undefined) {
    if (scalar === "unknown") return "unknown";
    return nullable ? `${scalar} | null` : scalar;
  }
  const arrayElem = PG_OID_ARRAY_ELEMENT_TS_MAP[oid];
  if (arrayElem !== undefined) {
    const arrType = arrayElem === "unknown" ? "Array<unknown>" : `Array<${arrayElem} | null>`;
    return nullable ? `${arrType} | null` : arrType;
  }
  return "unknown";
}

/**
 * Maps a PostgreSQL parameter SQL type name from `PREPARE` introspection
 * (e.g. `"uuid"`, `"int4"`, `"timestamptz"`, `"text[]"`) to a strict TypeScript parameter type.
 */
export function pgParamTypeToTsType(sqlType: string): string {
  const normalized = sqlType.trim().toLowerCase().replace(/^pg_catalog\./, "");
  if (normalized.endsWith("[]")) {
    const elem = pgParamTypeToTsType(normalized.slice(0, -2));
    return `ReadonlyArray<${elem}> | null`;
  }
  const base = normalized.replace(/\([^)]*\)/g, "").trim();
  switch (base) {
    case "bool":
    case "boolean":
      return "boolean | null";
    case "int2":
    case "smallint":
    case "int":
    case "int4":
    case "integer":
    case "oid":
    case "float4":
    case "real":
    case "float8":
    case "double precision":
      return "number | null";
    case "int8":
    case "bigint":
      return "string | number | bigint | null";
    case "numeric":
    case "decimal":
      return "string | number | null";
    case "uuid":
    case "text":
    case "varchar":
    case "character varying":
    case "char":
    case "bpchar":
    case "character":
    case "name":
    case "citext":
    case "inet":
    case "cidr":
    case "macaddr":
    case "interval":
    case "time":
    case "timetz":
      return "string | null";
    case "date":
    case "timestamp":
    case "timestamptz":
    case "timestamp without time zone":
    case "timestamp with time zone":
      return "string | Date | null";
    case "bytea":
      return "Uint8Array | null";
    case "json":
    case "jsonb":
    default:
      return "unknown";
  }
}

function renderOidRuntimeGuardExpr(valueExpr: string, oid: number | undefined, nullable: boolean): string {
  if (oid === undefined) return "true";
  const scalar = PG_OID_SCALAR_TS_MAP[oid];
  if (scalar !== undefined) {
    if (scalar === "unknown") return "true";
    const baseCheck =
      scalar === "boolean"
        ? `typeof ${valueExpr} === "boolean"`
        : scalar === "number"
          ? `(typeof ${valueExpr} === "number" && Number.isFinite(${valueExpr}))`
          : scalar === "Uint8Array"
            ? `${valueExpr} instanceof Uint8Array`
            : `typeof ${valueExpr} === "string"`;
    return nullable ? `(${valueExpr} === null || ${baseCheck})` : baseCheck;
  }
  const arrayElem = PG_OID_ARRAY_ELEMENT_TS_MAP[oid];
  if (arrayElem !== undefined) {
    if (arrayElem === "unknown") {
      return nullable
        ? `(${valueExpr} === null || Array.isArray(${valueExpr}))`
        : `Array.isArray(${valueExpr})`;
    }
    const elemCheck =
      arrayElem === "boolean"
        ? `(item === null || typeof item === "boolean")`
        : arrayElem === "number"
          ? `(item === null || (typeof item === "number" && Number.isFinite(item)))`
          : arrayElem === "Uint8Array"
            ? `(item === null || item instanceof Uint8Array)`
            : `(item === null || typeof item === "string")`;
    const arrCheck = `(Array.isArray(${valueExpr}) && ${valueExpr}.every((item) => ${elemCheck}))`;
    return nullable ? `(${valueExpr} === null || ${arrCheck})` : arrCheck;
  }
  return "true";
}

const DATE_TIME_OIDS: ReadonlySet<number> = new Set([1082, 1114, 1184, 1266]);
const INT8_OID = 20;
const NUMERIC_OID = 1700;

function renderOidNormalizationExpr(rawExpr: string, oid: number | undefined): string {
  if (oid !== undefined && DATE_TIME_OIDS.has(oid)) {
    return `${rawExpr} instanceof Date && !Number.isNaN(${rawExpr}.getTime()) ? ${rawExpr}.toISOString() : ${rawExpr}`;
  }
  if (oid === INT8_OID) {
    return `typeof ${rawExpr} === "bigint" || (typeof ${rawExpr} === "number" && Number.isSafeInteger(${rawExpr})) ? String(${rawExpr}) : ${rawExpr}`;
  }
  if (oid === NUMERIC_OID) {
    return `typeof ${rawExpr} === "bigint" || (typeof ${rawExpr} === "number" && Number.isFinite(${rawExpr})) ? String(${rawExpr}) : ${rawExpr}`;
  }
  return rawExpr;
}

export interface RenderTypedSqlQueriesOptions {
  readonly cache: SqlPrepareCacheDocument;
  /**
   * Optional extracted source specs (`extractStaticSqlQueriesFromSource`) so
   * generated contracts are addressable by human-readable query ID (`file#index`)
   * in addition to content SHA-256 hash.
   */
  readonly queries?: readonly SqlPrepareQuerySpec[];
}

/**
 * Emits a zero-eval, monomorphic static TypeScript module (`sqlx` / `Dapper.AOT`-style)
 * from `.supacloud/sql-prepare-cache.json`, providing exact parameter tuples, row
 * shapes, fixed-order object decoders, ordinal tuple decoders for `Bun.SQL` `.values()`,
 * and monomorphic row shape guards.
 */
export function renderTypedSqlQueriesModule(options: RenderTypedSqlQueriesOptions): string {
  const entriesByKey = new Map<string, SqlPrepareCacheEntry>();

  if (options.queries && options.queries.length > 0) {
    for (const spec of options.queries) {
      const hash = hashSqlQuery(spec.sql);
      const cached = options.cache.queries[hash];
      if (cached) {
        entriesByKey.set(spec.id, cached);
      }
    }
  }
  for (const [hash, entry] of Object.entries(options.cache.queries).sort(([a], [b]) => a.localeCompare(b))) {
    if (![...entriesByKey.values()].some((existing) => existing.hash === hash)) {
      entriesByKey.set(hash, entry);
    }
  }

  const sortedEntries = [...entriesByKey.entries()].sort(([a], [b]) => a.localeCompare(b));

  const lines: string[] = [
    "// Generated by @supacloud/compiler — zero-eval static SQL query contracts (AOT / FTL JIT monomorphic).",
    "",
    "export interface SqlPrepareQueryRegistry {",
  ];

  const columnConsts: string[] = [];
  const helperFns: string[] = [];
  const contractEntries: string[] = [];

  sortedEntries.forEach(([queryKey, entry], idx) => {
    const keyLiteral = JSON.stringify(queryKey);
    const rowTypeRef = `SqlPrepareQueryRegistry[${keyLiteral}]["row"]`;
    const paramTuple = entry.paramTypes.length === 0
      ? "readonly []"
      : `readonly [${entry.paramTypes.map((pt, pIdx) => `p${pIdx + 1}: ${pgParamTypeToTsType(pt)}`).join(", ")}]`;

    const rowType = entry.columns.length === 0
      ? "Record<string, never>"
      : `{ ${entry.columns
          .map((col) => `readonly ${JSON.stringify(col.name)}: ${pgTypeOidToTsType(col.typeOid, col.nullable !== false)}`)
          .join("; ")} }`;

    lines.push(`  readonly ${keyLiteral}: {`);
    lines.push(`    readonly hash: ${JSON.stringify(entry.hash)};`);
    lines.push(`    readonly sql: ${JSON.stringify(entry.sql)};`);
    lines.push(`    readonly params: ${paramTuple};`);
    lines.push(`    readonly row: ${rowType};`);
    lines.push("  };");

    columnConsts.push(
      `const SQL_COLUMNS_${idx}: readonly string[] = Object.freeze([${entry.columns.map((col) => JSON.stringify(col.name)).join(", ")}]);`,
    );

    const isRowFn = `isTypedSqlRow_${idx}`;
    const decodeRowFn = `decodeTypedSqlRow_${idx}`;
    const decodeTupleRowFn = `decodeTypedSqlTupleRow_${idx}`;
    const decodeRowsFn = `decodeTypedSqlRows_${idx}`;
    const decodeTupleRowsFn = `decodeTypedSqlTupleRows_${idx}`;

    const colChecks = entry.columns.map((col) => {
      const propAccess = `rec[${JSON.stringify(col.name)}]`;
      return renderOidRuntimeGuardExpr(propAccess, col.typeOid, col.nullable !== false);
    });
    const bodyExpr = colChecks.length === 0
      ? "return true;"
      : `return ${colChecks.join(" && ")};`;

    helperFns.push(
      [
        `function ${isRowFn}(value: unknown): value is ${rowTypeRef} {`,
        `  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;`,
        ...(colChecks.length > 0 ? [`  const rec = value as Record<string, unknown>;`] : []),
        `  ${bodyExpr}`,
        "}",
      ].join("\n"),
    );

    const buildDecodeBodyLines = (sourceMode: "object" | "tuple"): string[] => {
      if (entry.columns.length === 0) {
        return [`  return {} as ${rowTypeRef};`];
      }
      const out: string[] = [];
      const literalFields: string[] = [];
      entry.columns.forEach((col, cIdx) => {
        const colLiteral = JSON.stringify(col.name);
        const rawVar = `raw_${cIdx}`;
        const valVar = `v_${cIdx}`;
        const readExpr = sourceMode === "object" ? `rec[${colLiteral}]` : `tuple[${cIdx}]`;
        out.push(`  const ${rawVar} = ${readExpr};`);
        out.push(`  const ${valVar} = ${renderOidNormalizationExpr(rawVar, col.typeOid)};`);
        const guardExpr = renderOidRuntimeGuardExpr(valVar, col.typeOid, col.nullable !== false);
        if (guardExpr !== "true") {
          out.push(
            `  if (!(${guardExpr})) { throw new TypeError(${JSON.stringify(`Invalid column ${col.name} for SQL query ${queryKey}.`)}); }`,
          );
        }
        literalFields.push(`${colLiteral}: ${valVar} as ${rowTypeRef}[${colLiteral}]`);
      });
      out.push(`  return { ${literalFields.join(", ")} };`);
      return out;
    };

    helperFns.push(
      [
        `function ${decodeRowFn}(value: unknown): ${rowTypeRef} {`,
        `  if (typeof value !== "object" || value === null || Array.isArray(value)) {`,
        `    throw new TypeError(${JSON.stringify(`Expected object row for SQL query ${queryKey}.`)});`,
        `  }`,
        ...(entry.columns.length > 0 ? [`  const rec = value as Record<string, unknown>;`] : []),
        ...buildDecodeBodyLines("object"),
        "}",
      ].join("\n"),
    );

    helperFns.push(
      [
        `function ${decodeTupleRowFn}(tuple: readonly unknown[]): ${rowTypeRef} {`,
        `  if (!Array.isArray(tuple) || tuple.length < ${entry.columns.length}) {`,
        `    throw new TypeError(${JSON.stringify(`Expected tuple row of length >= ${entry.columns.length} for SQL query ${queryKey}.`)});`,
        `  }`,
        ...buildDecodeBodyLines("tuple"),
        "}",
      ].join("\n"),
    );

    helperFns.push(
      [
        `function ${decodeRowsFn}(rows: readonly unknown[]): ${rowTypeRef}[] {`,
        `  const out = new Array<${rowTypeRef}>(rows.length);`,
        `  for (let i = 0; i < rows.length; i += 1) {`,
        `    out[i] = ${decodeRowFn}(rows[i]);`,
        `  }`,
        `  return out;`,
        "}",
      ].join("\n"),
    );

    helperFns.push(
      [
        `function ${decodeTupleRowsFn}(rows: readonly (readonly unknown[])[]): ${rowTypeRef}[] {`,
        `  const out = new Array<${rowTypeRef}>(rows.length);`,
        `  for (let i = 0; i < rows.length; i += 1) {`,
        `    out[i] = ${decodeTupleRowFn}(rows[i]!);`,
        `  }`,
        `  return out;`,
        "}",
      ].join("\n"),
    );

    contractEntries.push(
      [
        `  ${keyLiteral}: {`,
        `    hash: ${JSON.stringify(entry.hash)},`,
        `    sql: ${JSON.stringify(entry.sql)},`,
        `    paramCount: ${entry.paramTypes.length},`,
        `    columns: SQL_COLUMNS_${idx},`,
        `    isRow: ${isRowFn},`,
        `    decodeRow: ${decodeRowFn},`,
        `    decodeTupleRow: ${decodeTupleRowFn},`,
        `    decodeRows: ${decodeRowsFn},`,
        `    decodeTupleRows: ${decodeTupleRowsFn},`,
        "  },",
      ].join("\n"),
    );
  });

  lines.push("}");
  lines.push("");
  lines.push("export type TypedSqlQueryId = keyof SqlPrepareQueryRegistry;");
  lines.push('export type TypedSqlParams<Id extends TypedSqlQueryId> = SqlPrepareQueryRegistry[Id]["params"];');
  lines.push('export type TypedSqlRow<Id extends TypedSqlQueryId> = SqlPrepareQueryRegistry[Id]["row"];');
  lines.push("");
  if (columnConsts.length > 0) {
    lines.push(columnConsts.join("\n"));
    lines.push("");
  }
  if (helperFns.length > 0) {
    lines.push(helperFns.join("\n\n"));
    lines.push("");
  }
  lines.push("export const SQL_PREPARE_QUERY_CONTRACTS: {");
  lines.push("  readonly [K in TypedSqlQueryId]: {");
  lines.push('    readonly hash: SqlPrepareQueryRegistry[K]["hash"];');
  lines.push('    readonly sql: SqlPrepareQueryRegistry[K]["sql"];');
  lines.push("    readonly paramCount: number;");
  lines.push("    readonly columns: readonly string[];");
  lines.push('    readonly isRow: (value: unknown) => value is SqlPrepareQueryRegistry[K]["row"];');
  lines.push('    readonly decodeRow: (value: unknown) => SqlPrepareQueryRegistry[K]["row"];');
  lines.push('    readonly decodeTupleRow: (tuple: readonly unknown[]) => SqlPrepareQueryRegistry[K]["row"];');
  lines.push('    readonly decodeRows: (rows: readonly unknown[]) => SqlPrepareQueryRegistry[K]["row"][];');
  lines.push('    readonly decodeTupleRows: (rows: readonly (readonly unknown[])[]) => SqlPrepareQueryRegistry[K]["row"][];');
  lines.push("  };");
  lines.push("} = Object.freeze({");
  if (contractEntries.length > 0) {
    lines.push(contractEntries.join("\n"));
  }
  lines.push("});");
  lines.push("");
  lines.push("export interface TypedSqlPendingQuery extends PromiseLike<readonly unknown[]> {");
  lines.push("  readonly values?: () => PromiseLike<readonly (readonly unknown[])[]>;");
  lines.push("}");
  lines.push("");
  lines.push("export interface TypedSqlUnsafeClient {");
  lines.push("  unsafe(queryText: string, params?: unknown[]): TypedSqlPendingQuery;");
  lines.push("}");
  lines.push("");
  lines.push("export async function executeTypedSqlQuery<Id extends TypedSqlQueryId>(");
  lines.push("  client: TypedSqlUnsafeClient,");
  lines.push("  id: Id,");
  lines.push("  ...args: TypedSqlParams<Id> extends readonly [] ? [params?: TypedSqlParams<Id>] : [params: TypedSqlParams<Id>]");
  lines.push('): Promise<SqlPrepareQueryRegistry[Id]["row"][]> {');
  lines.push("  const contract = SQL_PREPARE_QUERY_CONTRACTS[id];");
  lines.push("  const paramList: unknown[] = args[0] ? [...args[0]] : [];");
  lines.push("  const pending = client.unsafe(contract.sql, paramList);");
  lines.push('  if (typeof pending.values === "function") {');
  lines.push("    const tuples = await pending.values();");
  lines.push("    return contract.decodeTupleRows(tuples);");
  lines.push("  }");
  lines.push("  const rows = await pending;");
  lines.push("  return contract.decodeRows(rows);");
  lines.push("}");
  lines.push("");

  return lines.join("\n");
}
