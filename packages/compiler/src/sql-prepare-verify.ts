import { createHash } from "node:crypto";
import type { Diagnostic } from "./types";

export interface SqlPrepareQuerySpec {
  readonly id: string;
  readonly file: string;
  readonly line: number;
  readonly sql: string;
}

export interface SqlPrepareColumnMeta {
  readonly name: string;
  readonly typeOid?: number;
}

export interface SqlPrepareCacheEntry {
  readonly hash: string;
  readonly sql: string;
  readonly paramTypes: readonly string[];
  readonly columns: readonly SqlPrepareColumnMeta[];
  readonly verifiedAt: string;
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

export interface SqlPrepareExecutor {
  prepare(sql: string): Promise<SqlPrepareResult>;
}

export interface SqlSourceFileInput {
  readonly file: string;
  readonly content: string;
}

export const SQL_PREPARE_DIAGNOSTIC_CODES = {
  "sql-prepare-invalid": {
    errorCode: "SC6009",
    docsUrl: "https://supacloud.dev/errors/SC6009",
  },
  "sql-prepare-cache-miss": {
    errorCode: "SC6010",
    docsUrl: "https://supacloud.dev/errors/SC6010",
  },
  "sql-prepare-schema-drift": {
    errorCode: "SC6011",
    docsUrl: "https://supacloud.dev/errors/SC6011",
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
export async function verifySqlQueriesAgainstPostgres(options: {
  readonly queries: readonly SqlPrepareQuerySpec[];
  readonly executor?: SqlPrepareExecutor;
  readonly cache?: SqlPrepareCacheDocument;
  readonly offline?: boolean;
  readonly schemaHash?: string;
}): Promise<{
  readonly ok: boolean;
  readonly mode: "live" | "offline";
  readonly diagnostics: Diagnostic[];
  readonly cache: SqlPrepareCacheDocument;
  readonly verifiedCount: number;
}> {
  const mode: "live" | "offline" = options.offline || !options.executor ? "offline" : "live";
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
        ok: diagnostics.length === 0,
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
      nextQueries[hash] = cached;
      verifiedCount += 1;
    }

    return {
      ok: diagnostics.length === 0,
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
    const existingPlaceholderCount = highestExistingPlaceholder(spec.sql);
    void existingPlaceholderCount;
    nextQueries[hash] = {
      hash,
      sql: normalized,
      paramTypes: [...res.paramTypes],
      columns: [...res.columns],
      verifiedAt: nowIso,
    };
    verifiedCount += 1;
  }

  return {
    ok: diagnostics.length === 0,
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
