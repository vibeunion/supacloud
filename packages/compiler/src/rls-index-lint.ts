import type { Diagnostic } from "./types";

export type RlsPolicySqlCommand =
  | "select" | "insert" | "update" | "delete" | "all"
  | "SELECT" | "INSERT" | "UPDATE" | "DELETE" | "ALL";

export interface RlsIndexLintPolicyInput {
  readonly schema?: string;
  readonly table: string;
  readonly name?: string;
  readonly policyName?: string;
  readonly command?: RlsPolicySqlCommand;
  readonly role?: string;
  readonly roles?: readonly string[];
  readonly permissive?: boolean;
  readonly usingExpr?: string;
  readonly checkExpr?: string;
  readonly withCheckExpr?: string;
}

export interface RlsIndexLintIndexInput {
  readonly schema?: string;
  readonly table: string;
  readonly columns: readonly string[];
  readonly method?: string;
  readonly name?: string;
}

export interface RlsIndexLintForeignKeyInput {
  readonly schema?: string;
  readonly table: string;
  readonly columns: readonly string[];
  readonly targetTable?: string;
  readonly referencedTable?: string;
  readonly constraintName?: string;
}

export interface RlsIndexLintCatalogModelLike {
  readonly name: string;
  readonly schema: string;
  readonly table: string;
  readonly ignored?: boolean;
  readonly primaryKey?: readonly string[];
  readonly fields: ReadonlyArray<{
    readonly name: string;
    readonly column: string;
    readonly kind: string;
    readonly id?: boolean;
    readonly unique?: boolean;
    readonly relationFromFields?: readonly string[];
  }>;
}

export interface LintRlsIndexesInput {
  readonly file?: string;
  readonly zmodelText?: string;
  readonly indexSql?: string;
  readonly policySql?: string;
  readonly policies?: readonly RlsIndexLintPolicyInput[];
  readonly indexes?: readonly RlsIndexLintIndexInput[];
  readonly foreignKeys?: readonly RlsIndexLintForeignKeyInput[];
  readonly models?: readonly RlsIndexLintCatalogModelLike[];
}

export const SPLINTER_DIAGNOSTIC_CODES = Object.freeze({
  "database-unindexed-foreign-key": {
    code: "SC4234",
    splinterRule: "0001_unindexed_foreign_keys",
  },
  "database-rls-auth-initplan": {
    code: "SC4235",
    splinterRule: "0003_auth_rls_initplan",
  },
  "database-rls-multiple-permissive-policies": {
    code: "SC4236",
    splinterRule: "0006_multiple_permissive_policies",
  },
  "database-rls-policy-always-true": {
    code: "SC4237",
    splinterRule: "0024_rls_policy_always_true",
  },
} as const);

const SQL_KEYWORDS = new Set([
  "and", "or", "not", "is", "null", "true", "false", "in", "exists", "select",
  "from", "where", "join", "inner", "left", "right", "on", "as", "case", "when",
  "then", "else", "end", "cast", "coalesce", "nullif", "any", "all", "some",
  "between", "like", "ilike", "similar", "to", "distinct", "text", "uuid",
  "int", "integer", "bigint", "boolean", "bool", "timestamptz", "timestamp",
  "json", "jsonb", "numeric", "auth", "request", "jwt", "claims", "sub", "role",
  "current_user", "session_user", "current_setting", "limit", "offset",
]);

function normalizeIdent(raw: string | undefined): string {
  return (raw ?? "").trim().replace(/^"+|"+$/g, "");
}

function tableKey(schema: string | undefined, table: string): string {
  return `${normalizeIdent(schema || "public") || "public"}.${normalizeIdent(table)}`;
}

function stripSqlStringsAndComments(sql: string): string {
  return sql
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/'(?:[^']|'')*'/g, " '' ");
}

function stripSqlCommentsOnly(sql: string): string {
  return sql
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ");
}

function parseColumnList(raw: string): string[] {
  return raw
    .split(",")
    .map((part) => {
      const cleaned = part.trim().replace(/\s+(ASC|DESC|NULLS\s+FIRST|NULLS\s+LAST)\b/gi, "");
      const m = cleaned.match(/^"?([A-Za-z_][A-Za-z0-9_]*)"?(?:\s+[A-Za-z_][A-Za-z0-9_]*)?$/);
      return m ? m[1]! : "";
    })
    .filter((col) => col.length > 0);
}

/** Parses `model ... { ... }` blocks from ZModel source for tables, columns, indexes, and `@relation(fields: [...])` FKs. */
function parseZModelTablesAndIndexes(zmodelText: string): {
  tablesByModel: Map<string, string>;
  columnsByTable: Map<string, Set<string>>;
  indexes: RlsIndexLintIndexInput[];
  foreignKeys: RlsIndexLintForeignKeyInput[];
} {
  const tablesByModel = new Map<string, string>();
  const columnsByTable = new Map<string, Set<string>>();
  const indexes: RlsIndexLintIndexInput[] = [];
  const foreignKeys: RlsIndexLintForeignKeyInput[] = [];

  const modelRegex = /\bmodel\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{([\s\S]*?)\n\}/g;
  let match: RegExpExecArray | null;
  while ((match = modelRegex.exec(zmodelText)) !== null) {
    const modelName = match[1]!;
    const body = match[2]!;
    const schemaMatch = body.match(/@@schema\(\s*"([^"]+)"\s*\)/);
    const mapMatch = body.match(/@@map\(\s*"([^"]+)"\s*\)/);
    const schema = schemaMatch?.[1] ?? "public";
    const table = mapMatch?.[1] ?? modelName;
    const key = tableKey(schema, table);
    tablesByModel.set(modelName, key);

    const cols = new Set<string>();
    const fieldNameToCol = new Map<string, string>();
    const pendingRelations: Array<{ targetModel: string; fieldNames: string[]; relFieldName: string }> = [];

    for (const rawLine of body.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("//") || line.startsWith("@@")) continue;
      const fieldMatch = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*)\??(\[\])?/);
      if (!fieldMatch) continue;
      const fieldName = fieldMatch[1]!;
      const fieldType = fieldMatch[2]!;
      const relFieldsMatch = line.match(/@relation\([^)]*\bfields\s*:\s*\[([^\]]+)\]/);
      if (relFieldsMatch) {
        const fkFieldNames = relFieldsMatch[1]!
          .split(",")
          .map((f) => f.trim().replace(/^["']|["']$/g, ""))
          .filter(Boolean);
        if (fkFieldNames.length > 0) {
          pendingRelations.push({
            targetModel: fieldType,
            fieldNames: fkFieldNames,
            relFieldName: fieldName,
          });
        }
        continue;
      }
      const colMap = line.match(/@map\(\s*"([^"]+)"\s*\)/);
      const colName = colMap?.[1] ?? fieldName;
      cols.add(colName);
      fieldNameToCol.set(fieldName, colName);
      if (/@id\b/.test(line) || /@unique\b/.test(line)) {
        indexes.push({ schema, table, columns: [colName], method: "btree" });
      }
    }
    columnsByTable.set(key, cols);

    for (const rel of pendingRelations) {
      const fkCols = rel.fieldNames.map((fn) => fieldNameToCol.get(fn) ?? fn);
      foreignKeys.push({
        schema,
        table,
        columns: fkCols,
        targetTable: rel.targetModel,
        constraintName: `${table}_${rel.relFieldName}_fkey`,
      });
    }

    const attrRegex = /@@(id|unique|index)\(\s*\[([^\]]+)\]/g;
    let attrMatch: RegExpExecArray | null;
    while ((attrMatch = attrRegex.exec(body)) !== null) {
      const colsList = attrMatch[2]!
        .split(",")
        .map((c) => c.trim().replace(/^["']|["']$/g, "").split("(")[0]!.trim())
        .filter(Boolean)
        .map((field) => fieldNameToCol.get(field) ?? field);
      if (colsList.length > 0) {
        indexes.push({ schema, table, columns: colsList, method: "btree" });
      }
    }
  }

  return { tablesByModel, columnsByTable, indexes, foreignKeys };
}

function parseCreateIndexesFromSql(sql: string): RlsIndexLintIndexInput[] {
  const indexes: RlsIndexLintIndexInput[] = [];
  const cleaned = stripSqlStringsAndComments(sql);
  const regex = /CREATE\s+(?:UNIQUE\s+)?INDEX(?:\s+CONCURRENTLY)?(?:\s+IF\s+NOT\s+EXISTS)?\s+(?:"?([A-Za-z_][A-Za-z0-9_]*)"?\s+)?ON\s+(?:(?:"?([A-Za-z_][A-Za-z0-9_]*)"?\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?)(?:\s+USING\s+([A-Za-z_][A-Za-z0-9_]*))?\s*\(([^)]+)\)/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(cleaned)) !== null) {
    const columns = parseColumnList(match[5]!);
    if (columns.length > 0) {
      indexes.push({
        ...(match[1] !== undefined ? { name: match[1] } : {}),
        schema: match[2] ?? "public",
        table: match[3]!,
        method: (match[4] ?? "btree").toLowerCase(),
        columns,
      });
    }
  }

  // Also capture PRIMARY KEY / UNIQUE constraints inside CREATE TABLE / ALTER TABLE blocks so SQL-only tables do not emit false unindexed FK alarms.
  const createTableRegex = /CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?\s+(?:(?:"?([A-Za-z_][A-Za-z0-9_]*)"?\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?)\s*\(/gi;
  let ctMatch: RegExpExecArray | null;
  while ((ctMatch = createTableRegex.exec(cleaned)) !== null) {
    const schema = ctMatch[1] ?? "public";
    const table = ctMatch[2]!;
    const paren = extractBalancedParen(cleaned, ctMatch.index + ctMatch[0].length - 1);
    if (!paren) continue;
    for (const part of splitTopLevelCommaItems(paren.content)) {
      const tablePkUq = /\b(?:PRIMARY\s+KEY|UNIQUE)\s*\(([^)]+)\)/i.exec(part);
      if (tablePkUq && /^\s*(?:CONSTRAINT\s+"?[A-Za-z_][A-Za-z0-9_]*"?\s+)?(?:PRIMARY\s+KEY|UNIQUE)\b/i.test(part)) {
        const cols = parseColumnList(tablePkUq[1]!);
        if (cols.length > 0) indexes.push({ schema, table, columns: cols, method: "btree" });
        continue;
      }
      const inlineCol = /^\s*"?([A-Za-z_][A-Za-z0-9_]*)"?\s+[\s\S]*?\b(?:PRIMARY\s+KEY|UNIQUE)\b/i.exec(part);
      if (inlineCol && !/^\s*(?:CONSTRAINT|PRIMARY|UNIQUE|FOREIGN|CHECK)\b/i.test(part)) {
        indexes.push({ schema, table, columns: [inlineCol[1]!], method: "btree" });
      }
    }
  }

  return indexes;
}

function splitTopLevelCommaItems(source: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    if (ch === "(") depth += 1;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      out.push(source.slice(start, i));
      start = i + 1;
    }
  }
  const tail = source.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

function parseForeignKeysFromSql(sql: string): RlsIndexLintForeignKeyInput[] {
  const fks: RlsIndexLintForeignKeyInput[] = [];
  const cleaned = stripSqlStringsAndComments(sql);

  // 1. CREATE TABLE (... col ... REFERENCES ..., FOREIGN KEY (...) REFERENCES ...)
  const createTableRegex = /CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?\s+(?:(?:"?([A-Za-z_][A-Za-z0-9_]*)"?\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?)\s*\(/gi;
  let ctMatch: RegExpExecArray | null;
  while ((ctMatch = createTableRegex.exec(cleaned)) !== null) {
    const schema = ctMatch[1] ?? "public";
    const table = ctMatch[2]!;
    const paren = extractBalancedParen(cleaned, ctMatch.index + ctMatch[0].length - 1);
    if (!paren) continue;
    for (const part of splitTopLevelCommaItems(paren.content)) {
      const tableFk = /^\s*(?:CONSTRAINT\s+"?([A-Za-z_][A-Za-z0-9_]*)"?\s+)?FOREIGN\s+KEY\s*\(([^)]+)\)\s*REFERENCES\s+(?:(?:"?[A-Za-z_][A-Za-z0-9_]*"?\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?)/i.exec(part);
      if (tableFk) {
        const cols = parseColumnList(tableFk[2]!);
        if (cols.length > 0) {
          fks.push({
            schema,
            table,
            columns: cols,
            ...(tableFk[3] ? { targetTable: tableFk[3] } : {}),
            ...(tableFk[1] ? { constraintName: tableFk[1] } : {}),
          });
        }
        continue;
      }
      if (/^\s*(?:CONSTRAINT|PRIMARY|UNIQUE|FOREIGN|CHECK)\b/i.test(part)) continue;
      const inlineFk = /^\s*"?([A-Za-z_][A-Za-z0-9_]*)"?\s+[\s\S]*?\bREFERENCES\s+(?:(?:"?[A-Za-z_][A-Za-z0-9_]*"?\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?)/i.exec(part);
      if (inlineFk) {
        fks.push({
          schema,
          table,
          columns: [inlineFk[1]!],
          ...(inlineFk[2] ? { targetTable: inlineFk[2] } : {}),
        });
      }
    }
  }

  // 2. ALTER TABLE [schema.]table ADD [CONSTRAINT name] FOREIGN KEY (...) REFERENCES ...
  const alterFkRegex = /ALTER\s+TABLE(?:\s+ONLY)?\s+(?:(?:"?([A-Za-z_][A-Za-z0-9_]*)"?\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?)\s+ADD\s+(?:CONSTRAINT\s+"?([A-Za-z_][A-Za-z0-9_]*)"?\s+)?FOREIGN\s+KEY\s*\(([^)]+)\)\s*REFERENCES\s+(?:(?:"?[A-Za-z_][A-Za-z0-9_]*"?\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?)/gi;
  let afMatch: RegExpExecArray | null;
  while ((afMatch = alterFkRegex.exec(cleaned)) !== null) {
    const cols = parseColumnList(afMatch[4]!);
    if (cols.length > 0) {
      fks.push({
        schema: afMatch[1] ?? "public",
        table: afMatch[2]!,
        columns: cols,
        ...(afMatch[5] ? { targetTable: afMatch[5] } : {}),
        ...(afMatch[3] ? { constraintName: afMatch[3] } : {}),
      });
    }
  }

  return fks;
}

function extractBalancedParen(source: string, openIndex: number): { content: string; endIndex: number } | null {
  let depth = 0;
  let inSingleQuote = false;
  for (let i = openIndex; i < source.length; i += 1) {
    const ch = source[i]!;
    if (ch === "'") {
      if (inSingleQuote && source[i + 1] === "'") {
        i += 1;
        continue;
      }
      inSingleQuote = !inSingleQuote;
      continue;
    }
    if (inSingleQuote) continue;
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        return { content: source.slice(openIndex + 1, i), endIndex: i };
      }
    }
  }
  return null;
}

function parsePoliciesFromSql(sql: string): RlsIndexLintPolicyInput[] {
  const policies: RlsIndexLintPolicyInput[] = [];
  const headerRegex = /CREATE\s+POLICY\s+(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))\s+ON\s+(?:(?:"?([A-Za-z_][A-Za-z0-9_]*)"?\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?)/gi;
  const matches = [...sql.matchAll(headerRegex)];

  for (let i = 0; i < matches.length; i += 1) {
    const m = matches[i]!;
    const start = m.index ?? 0;
    const semiIdx = sql.indexOf(";", start + m[0].length);
    const nextMatchIdx = i + 1 < matches.length ? (matches[i + 1]!.index ?? sql.length) : sql.length;
    const end = semiIdx !== -1 && semiIdx < nextMatchIdx ? semiIdx + 1 : nextMatchIdx;
    const stmt = sql.slice(start, end);
    const name = m[1] ?? m[2] ?? "unnamed_policy";
    const schema = m[3] ?? "public";
    const table = m[4]!;

    let usingExpr: string | undefined;
    let checkExpr: string | undefined;
    let headerEnd = stmt.length;
    const usingMatch = /\bUSING\s*\(/i.exec(stmt);
    if (usingMatch) {
      headerEnd = Math.min(headerEnd, usingMatch.index);
      const paren = extractBalancedParen(stmt, usingMatch.index + usingMatch[0].length - 1);
      if (paren) usingExpr = paren.content.trim();
    }
    const checkMatch = /\bWITH\s+CHECK\s*\(/i.exec(stmt);
    if (checkMatch) {
      headerEnd = Math.min(headerEnd, checkMatch.index);
      const paren = extractBalancedParen(stmt, checkMatch.index + checkMatch[0].length - 1);
      if (paren) checkExpr = paren.content.trim();
    }

    const headerClauses = stripSqlCommentsOnly(stmt.slice(m[0].length, headerEnd));
    const permissive = !/\bAS\s+RESTRICTIVE\b/i.test(headerClauses);
    const forMatch = /\bFOR\s+(ALL|SELECT|INSERT|UPDATE|DELETE)\b/i.exec(headerClauses);
    const command = (forMatch?.[1]?.toLowerCase() ?? "all") as RlsPolicySqlCommand;
    const toMatch = /\bTO\s+([\s\S]+)$/i.exec(headerClauses.trim());
    const roles = toMatch
      ? toMatch[1]!
          .split(",")
          .map((r) => normalizeIdent(r).toLowerCase())
          .filter(Boolean)
      : ["public"];

    for (const role of roles) {
      policies.push({
        schema,
        table,
        name,
        command,
        role,
        permissive,
        ...(usingExpr !== undefined ? { usingExpr } : {}),
        ...(checkExpr !== undefined ? { checkExpr } : {}),
      });
    }
  }
  return policies;
}

/**
 * Extracts likely base-table predicate column names from a PostgreSQL RLS expression.
 * Filters out SQL keywords, string/numeric literals, schema-qualified calls (auth.uid()),
 * function invocations, and correlated EXISTS subquery inner tables.
 */
export function extractPredicateColumnsFromRlsExpr(
  expr: string,
  tableName: string,
  knownColumns?: ReadonlySet<string>,
): string[] {
  const cleaned = stripSqlStringsAndComments(expr);
  const columns = new Set<string>();

  const qualifiedRegex = new RegExp(
    `\\b"?${tableName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"?\\s*\\.\\s*"?([A-Za-z_][A-Za-z0-9_]*)"?`,
    "gi",
  );
  let qm: RegExpExecArray | null;
  while ((qm = qualifiedRegex.exec(cleaned)) !== null) {
    const col = qm[1]!;
    if (!knownColumns || knownColumns.has(col)) {
      columns.add(col);
    }
  }

  // Strip balanced EXISTS (...) subqueries (including nested InitPlans and collection predicates)
  // before scanning unqualified outer-table column tokens.
  let withoutSubqueries = cleaned;
  const existsHeader = /\bEXISTS\s*\(/i;
  let em: RegExpExecArray | null;
  while ((em = existsHeader.exec(withoutSubqueries)) !== null) {
    const openIdx = em.index + em[0].length - 1;
    const paren = extractBalancedParen(withoutSubqueries, openIdx);
    if (!paren) break;
    withoutSubqueries = `${withoutSubqueries.slice(0, em.index)} ${withoutSubqueries.slice(paren.endIndex + 1)}`;
  }
  const tokenRegex = /(?:([A-Za-z_][A-Za-z0-9_]*)\s*\.\s*)?"?([A-Za-z_][A-Za-z0-9_]*)"?(\s*\()?/g;
  let tm: RegExpExecArray | null;
  while ((tm = tokenRegex.exec(withoutSubqueries)) !== null) {
    const qualifier = tm[1];
    const ident = tm[2]!;
    const isFunctionCall = Boolean(tm[3]);
    if (isFunctionCall) continue;
    if (qualifier && qualifier.toLowerCase() !== tableName.toLowerCase()) continue;
    if (SQL_KEYWORDS.has(ident.toLowerCase())) continue;
    if (knownColumns) {
      if (knownColumns.has(ident)) columns.add(ident);
    } else if (!/^\d+$/.test(ident)) {
      columns.add(ident);
    }
  }

  return [...columns].sort();
}

export function lintRlsIndexes(input: LintRlsIndexesInput): Diagnostic[] {
  const columnsByTable = new Map<string, Set<string>>();
  const allIndexes: RlsIndexLintIndexInput[] = [...(input.indexes ?? [])];
  const allPolicies: RlsIndexLintPolicyInput[] = [...(input.policies ?? [])];

  if (input.models) {
    for (const model of input.models) {
      if (model.ignored) continue;
      const key = tableKey(model.schema, model.table);
      const cols = columnsByTable.get(key) ?? new Set<string>();
      for (const field of model.fields) {
        if (field.kind === "relation") continue;
        cols.add(field.column);
        if (field.id || field.unique) {
          allIndexes.push({ schema: model.schema, table: model.table, columns: [field.column], method: "btree" });
        }
      }
      if (model.primaryKey && model.primaryKey.length > 0) {
        allIndexes.push({ schema: model.schema, table: model.table, columns: [...model.primaryKey], method: "btree" });
      }
      columnsByTable.set(key, cols);
    }
  }

  if (input.zmodelText) {
    const parsed = parseZModelTablesAndIndexes(input.zmodelText);
    for (const [key, cols] of parsed.columnsByTable) {
      const existing = columnsByTable.get(key) ?? new Set<string>();
      for (const c of cols) existing.add(c);
      columnsByTable.set(key, existing);
    }
    allIndexes.push(...parsed.indexes);
  }

  if (input.indexSql) {
    allIndexes.push(...parseCreateIndexesFromSql(input.indexSql));
  }
  if (input.policySql) {
    allPolicies.push(...parsePoliciesFromSql(input.policySql));
  }

  // Group leading indexed columns by table (a column is covered if it is the 1st key of a B-tree/hash/gin index).
  const indexedColumnsByTable = new Map<string, Set<string>>();
  for (const idx of allIndexes) {
    if (idx.columns.length === 0) continue;
    const key = tableKey(idx.schema, idx.table);
    const set = indexedColumnsByTable.get(key) ?? new Set<string>();
    const leading = normalizeIdent(idx.columns[0]!);
    set.add(leading);
    indexedColumnsByTable.set(key, set);
  }

  const diagnostics: Diagnostic[] = [];
  const emittedKeys = new Set<string>();

  const PLATFORM_MANAGED_SCHEMAS = new Set([
    "storage",
    "auth",
    "realtime",
    "vault",
    "pgmq",
    "pg_catalog",
    "information_schema",
  ]);

  for (const policy of allPolicies) {
    const schema = normalizeIdent(policy.schema || "public");
    if (PLATFORM_MANAGED_SCHEMAS.has(schema.toLowerCase())) continue;
    const table = normalizeIdent(policy.table);
    const key = tableKey(schema, table);
    const knownColumns = columnsByTable.get(key);
    const indexedLeadingCols = indexedColumnsByTable.get(key) ?? new Set<string>();

    // Only USING predicates scan existing table rows (`WITH CHECK` evaluates single in-memory NEW tuples).
    const scanExpr = (policy.usingExpr ?? "").trim();
    if (!scanExpr) continue;

    const referenced = extractPredicateColumnsFromRlsExpr(scanExpr, table, knownColumns);
    for (const column of referenced) {
      if (indexedLeadingCols.has(column)) continue;
      const policyLabel = normalizeIdent(policy.name ?? policy.policyName) || "unnamed_policy";
      const dedupeKey = `${key}:${column}:${policyLabel}`;
      if (emittedKeys.has(dedupeKey)) continue;
      emittedKeys.add(dedupeKey);

      const idxName = `idx_${table}_${column}_rls`;
      const fixSql = `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${idxName}" ON "${schema}"."${table}" ("${column}");`;

      diagnostics.push({
        severity: "warn",
        code: "database-rls-missing-index",
        errorCode: "SC4101",
        ...(input.file ? { file: input.file } : {}),
        message: `RLS policy "${policyLabel}" on ${schema}.${table} filters by "${column}", which has no leading B-tree index.`,
        suggestion: `Add an index on ${schema}.${table}(${column}) to avoid sequential scans under RLS: ${fixSql}`,
        evidence: [
          {
            kind: "declaration",
            source: `${schema}.${table}.${column}`,
            detail: `Policy "${policyLabel}" references column "${column}" in RLS predicate.`,
          },
          {
            kind: "suggestion",
            detail: fixSql,
          },
        ],
      });
    }
  }

  return diagnostics;
}

/**
 * Finds un-hoisted `auth.uid()`, `auth.jwt()`, `auth.role()`, `auth.email()`, or `current_setting(...)`
 * invocations in an RLS expression that are NOT enclosed inside a `(SELECT ...)` scalar InitPlan subquery.
 */
export function findUnwrappedRlsAuthCalls(expr: string): string[] {
  const cleaned = stripSqlStringsAndComments(expr);
  const selectSpans: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < cleaned.length; i += 1) {
    if (cleaned[i] !== "(") continue;
    const afterParen = cleaned.slice(i + 1);
    if (/^\s*SELECT\b/i.test(afterParen)) {
      const balanced = extractBalancedParen(cleaned, i);
      if (balanced) {
        selectSpans.push({ start: i, end: balanced.endIndex });
      }
    }
  }

  const found = new Set<string>();
  const callRegex = /\b(?:auth\s*\.\s*(uid|jwt|role|email)|(?:pg_catalog\s*\.\s*)?(current_setting))\s*\(/gi;
  let m: RegExpExecArray | null;
  while ((m = callRegex.exec(cleaned)) !== null) {
    const pos = m.index;
    const insideSelect = selectSpans.some((span) => pos > span.start && pos < span.end);
    if (!insideSelect) {
      if (m[1]) {
        found.add(`auth.${m[1].toLowerCase()}()`);
      } else {
        found.add("current_setting()");
      }
    }
  }
  return [...found].sort();
}

function isTriviallyAlwaysTrueSqlPredicate(rawExpr: string | undefined): boolean {
  if (!rawExpr) return false;
  let s = stripSqlCommentsOnly(rawExpr).trim();
  while (s.startsWith("(") && s.endsWith(")")) {
    const balanced = extractBalancedParen(s, 0);
    if (!balanced || balanced.endIndex !== s.length - 1) break;
    s = balanced.content.trim();
  }
  const normalized = s.replace(/\s+/g, " ").toLowerCase();
  return (
    normalized === "true"
    || normalized === "true::boolean"
    || normalized === "true::bool"
    || normalized === "1 = 1"
    || normalized === "1=1"
  );
}

function isTriviallyAlwaysFalseSqlPredicate(rawExpr: string | undefined): boolean {
  if (!rawExpr) return false;
  let s = stripSqlCommentsOnly(rawExpr).trim();
  while (s.startsWith("(") && s.endsWith(")")) {
    const balanced = extractBalancedParen(s, 0);
    if (!balanced || balanced.endIndex !== s.length - 1) break;
    s = balanced.content.trim();
  }
  const normalized = s.replace(/\s+/g, " ").toLowerCase();
  return (
    normalized === "false"
    || normalized === "false::boolean"
    || normalized === "false::bool"
    || normalized === "1 = 0"
    || normalized === "1=0"
  );
}

function expandPolicyCommands(cmd: RlsPolicySqlCommand | undefined): Array<"select" | "insert" | "update" | "delete"> {
  const normalized = (cmd ?? "all").toLowerCase() as "select" | "insert" | "update" | "delete" | "all";
  if (normalized === "all") return ["select", "insert", "update", "delete"];
  return [normalized];
}

function indexCoversForeignKeyPrefix(
  indexCols: readonly string[],
  fkCols: readonly string[],
): boolean {
  if (indexCols.length < fkCols.length || fkCols.length === 0) return false;
  for (let i = 0; i < fkCols.length; i += 1) {
    if (normalizeIdent(indexCols[i]!) !== normalizeIdent(fkCols[i]!)) {
      return false;
    }
  }
  return true;
}

/**
 * Static compile-time implementation of the 4 core `supabase/splinter` database performance & security rules:
 * - `0001_unindexed_foreign_keys` (`SC4234`)
 * - `0003_auth_rls_initplan` (`SC4235`)
 * - `0006_multiple_permissive_policies` (`SC4236`)
 * - `0024_rls_policy_always_true` (`SC4237`)
 */
export function lintSplinterRules(input: LintRlsIndexesInput): Diagnostic[] {
  const allIndexes: RlsIndexLintIndexInput[] = [...(input.indexes ?? [])];
  const allForeignKeys: RlsIndexLintForeignKeyInput[] = [...(input.foreignKeys ?? [])];
  const rawPolicies: RlsIndexLintPolicyInput[] = [];

  if (input.models) {
    for (const model of input.models) {
      if (model.ignored) continue;
      const fieldToCol = new Map<string, string>();
      for (const field of model.fields) {
        if (field.kind !== "relation") {
          fieldToCol.set(field.name, field.column);
          if (field.id || field.unique) {
            allIndexes.push({ schema: model.schema, table: model.table, columns: [field.column], method: "btree" });
          }
        }
      }
      if (model.primaryKey && model.primaryKey.length > 0) {
        allIndexes.push({ schema: model.schema, table: model.table, columns: [...model.primaryKey], method: "btree" });
      }
      for (const field of model.fields) {
        if (field.relationFromFields && field.relationFromFields.length > 0) {
          allForeignKeys.push({
            schema: model.schema,
            table: model.table,
            columns: field.relationFromFields.map((f) => fieldToCol.get(f) ?? f),
            constraintName: `${model.table}_${field.name}_fkey`,
          });
        }
      }
    }
  }

  if (input.zmodelText) {
    const parsed = parseZModelTablesAndIndexes(input.zmodelText);
    allIndexes.push(...parsed.indexes);
    allForeignKeys.push(...parsed.foreignKeys);
  }

  if (input.indexSql) {
    allIndexes.push(...parseCreateIndexesFromSql(input.indexSql));
    allForeignKeys.push(...parseForeignKeysFromSql(input.indexSql));
  }
  if (input.policySql && input.policySql !== input.indexSql) {
    allForeignKeys.push(...parseForeignKeysFromSql(input.policySql));
  }

  if (input.policies) {
    rawPolicies.push(...input.policies);
  }
  if (input.policySql) {
    rawPolicies.push(...parsePoliciesFromSql(input.policySql));
  }

  // Deduplicate policies by `(schema.table, policyName, role)` so projected ZModel policies
  // that are already materialized in SQL migrations are never counted twice.
  const dedupedPolicies: Array<RlsIndexLintPolicyInput & { readonly name: string; readonly role: string; readonly command: "select" | "insert" | "update" | "delete" | "all" }> = [];
  const seenPolicyKeys = new Set<string>();
  for (const policy of rawPolicies) {
    const schema = normalizeIdent(policy.schema || "public") || "public";
    const table = normalizeIdent(policy.table);
    const resolvedName = normalizeIdent(policy.name ?? policy.policyName) || "unnamed_policy";
    const resolvedCmd = (policy.command ?? "all").toLowerCase() as "select" | "insert" | "update" | "delete" | "all";
    const resolvedCheck = policy.checkExpr ?? policy.withCheckExpr;
    const roleList = policy.roles && policy.roles.length > 0
      ? policy.roles
      : [policy.role || "public"];
    for (const rawRole of roleList) {
      const role = (normalizeIdent(rawRole) || "public").toLowerCase();
      const pKey = `${schema}.${table}:${resolvedName}:${role}:${resolvedCmd}`;
      if (seenPolicyKeys.has(pKey)) continue;
      seenPolicyKeys.add(pKey);
      dedupedPolicies.push({
        ...policy,
        schema,
        table,
        name: resolvedName,
        role,
        command: resolvedCmd,
        ...(resolvedCheck !== undefined ? { checkExpr: resolvedCheck } : {}),
      });
    }
  }

  const indexesByTable = new Map<string, RlsIndexLintIndexInput[]>();
  for (const idx of allIndexes) {
    if (idx.columns.length === 0) continue;
    const key = tableKey(idx.schema, idx.table);
    const list = indexesByTable.get(key) ?? [];
    list.push(idx);
    indexesByTable.set(key, list);
  }

  const diagnostics: Diagnostic[] = [];

  // Rule 1: 0001_unindexed_foreign_keys (SC4234)
  const seenFkKeys = new Set<string>();
  for (const fk of allForeignKeys) {
    if (fk.columns.length === 0) continue;
    const schema = normalizeIdent(fk.schema || "public");
    const table = normalizeIdent(fk.table);
    const key = tableKey(schema, table);
    const colsNormalized = fk.columns.map(normalizeIdent);
    const fkDedupe = `${key}:(${colsNormalized.join(",")})`;
    if (seenFkKeys.has(fkDedupe)) continue;
    seenFkKeys.add(fkDedupe);

    const tableIndexes = indexesByTable.get(key) ?? [];
    const covered = tableIndexes.some((idx) => indexCoversForeignKeyPrefix(idx.columns, colsNormalized));
    if (!covered) {
      const idxName = `idx_${table}_${colsNormalized.join("_")}_fk`;
      const quotedCols = colsNormalized.map((c) => `"${c}"`).join(", ");
      const fixSql = `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${idxName}" ON "${schema}"."${table}" (${quotedCols});`;
      diagnostics.push({
        severity: "warn",
        code: "database-unindexed-foreign-key",
        errorCode: SPLINTER_DIAGNOSTIC_CODES["database-unindexed-foreign-key"].code,
        ...(input.file ? { file: input.file } : {}),
        message: `Foreign key (${colsNormalized.join(", ")}) on ${schema}.${table} has no covering leading B-tree index (splinter 0001_unindexed_foreign_keys).`,
        suggestion: `Add an index on ${schema}.${table}(${colsNormalized.join(", ")}) to prevent sequential scans on parent UPDATE/DELETE cascades and joins: ${fixSql}`,
        evidence: [
          {
            kind: "declaration",
            source: `${schema}.${table}(${colsNormalized.join(", ")})`,
            detail: (fk.targetTable ?? fk.referencedTable)
              ? `Foreign key references ${fk.targetTable ?? fk.referencedTable} without a leading index.`
              : `Foreign key columns (${colsNormalized.join(", ")}) lack a leading index.`,
          },
          {
            kind: "suggestion",
            detail: fixSql,
          },
        ],
      });
    }
  }

  // Rule 2: 0003_auth_rls_initplan (SC4235)
  for (const policy of dedupedPolicies) {
    const schema = policy.schema ?? "public";
    const table = policy.table;
    const unwrapped = new Set<string>([
      ...(policy.usingExpr ? findUnwrappedRlsAuthCalls(policy.usingExpr) : []),
      ...(policy.checkExpr ? findUnwrappedRlsAuthCalls(policy.checkExpr) : []),
    ]);
    if (unwrapped.size > 0) {
      const callList = [...unwrapped].sort().join(", ");
      diagnostics.push({
        severity: "warn",
        code: "database-rls-auth-initplan",
        errorCode: SPLINTER_DIAGNOSTIC_CODES["database-rls-auth-initplan"].code,
        ...(input.file ? { file: input.file } : {}),
        message: `RLS policy "${policy.name}" on ${schema}.${table} calls ${callList} without a (SELECT ...) InitPlan wrapper (splinter 0003_auth_rls_initplan).`,
        suggestion: `Wrap session/JWT functions in an uncorrelated scalar subquery (e.g. (SELECT auth.uid()) or (SELECT current_setting('...', true))) so PostgreSQL evaluates them once per query instead of per row.`,
        evidence: [
          {
            kind: "declaration",
            source: `${schema}.${table}.${policy.name}`,
            detail: `Unwrapped per-row function call(s): ${callList}.`,
          },
        ],
      });
    }
  }

  // Rule 3: 0006_multiple_permissive_policies (SC4236)
  const permissivePoliciesByTable = new Map<string, RlsIndexLintPolicyInput[]>();
  for (const policy of dedupedPolicies) {
    if (policy.permissive === false) continue;
    const key = tableKey(policy.schema, policy.table);
    const list = permissivePoliciesByTable.get(key) ?? [];
    list.push(policy);
    permissivePoliciesByTable.set(key, list);
  }

  for (const [tKey, policies] of permissivePoliciesByTable) {
    if (policies.length < 2) continue;
    const concreteRoles = new Set<string>();
    for (const p of policies) {
      const r = (p.role ?? "public").toLowerCase();
      if (r !== "public") concreteRoles.add(r);
    }
    const effectiveRolesToCheck = concreteRoles.size > 0 ? [...concreteRoles, "public"] : ["public"];
    const reportedPairs = new Set<string>();

    for (const role of effectiveRolesToCheck) {
      for (const cmd of ["select", "insert", "update", "delete"] as const) {
        const matching = policies.filter((p) => {
          const pRole = (p.role ?? "public").toLowerCase();
          const roleMatches = role === "public" ? pRole === "public" : (pRole === role || pRole === "public");
          if (!roleMatches) return false;
          return expandPolicyCommands(p.command).includes(cmd);
        });
        const uniqueNames = [...new Set(matching.map((p) => p.name))].sort();
        if (uniqueNames.length >= 2) {
          const pairSig = `${tKey}:${cmd}:${uniqueNames.join("|")}`;
          if (reportedPairs.has(pairSig)) continue;
          reportedPairs.add(pairSig);
          diagnostics.push({
            severity: "warn",
            code: "database-rls-multiple-permissive-policies",
            errorCode: SPLINTER_DIAGNOSTIC_CODES["database-rls-multiple-permissive-policies"].code,
            ...(input.file ? { file: input.file } : {}),
            message: `Table ${tKey} has multiple permissive RLS policies (${uniqueNames.map((n) => `"${n}"`).join(", ")}) for ${cmd.toUpperCase()} on role "${role}" (splinter 0006_multiple_permissive_policies).`,
            suggestion: `Consolidate overlapping permissive policies for (${tKey}, ${role}, ${cmd.toUpperCase()}) into a single policy with OR, or use AS RESTRICTIVE for mandatory guards.`,
            evidence: [
              {
                kind: "declaration",
                source: tKey,
                role,
                privilege: cmd.toUpperCase(),
                detail: `Overlapping permissive policies: ${uniqueNames.join(", ")}.`,
              },
            ],
          });
        }
      }
    }
  }

  // Rule 4: 0024_rls_policy_always_true (SC4237)
  // Align with Supabase Splinter 0024: only flag client-exposed / public roles
  // (anon, authenticated, public, authenticator), not internal NOLOGIN backend roles,
  // and exempt UPDATE USING (true) row-lock policies fenced by AS RESTRICTIVE ... WITH CHECK (false).
  const EXPOSED_CLIENT_RLS_ROLES = new Set(["public", "anon", "authenticated", "authenticator"]);
  const hasRestrictiveWriteDeny = (schema: string, table: string, role: string, cmd: RlsPolicySqlCommand): boolean => {
    const targetCmds = expandPolicyCommands(cmd).filter((c) => c !== "select");
    return dedupedPolicies.some((candidate) => {
      if (candidate.permissive !== false) return false;
      if ((candidate.schema ?? "public") !== schema || candidate.table !== table) return false;
      const candRole = (candidate.role ?? "public").toLowerCase();
      if (candRole !== role && candRole !== "public") return false;
      const candCmds = expandPolicyCommands(candidate.command);
      if (!targetCmds.every((c) => candCmds.includes(c))) return false;
      return isTriviallyAlwaysFalseSqlPredicate(candidate.checkExpr);
    });
  };

  for (const policy of dedupedPolicies) {
    if (policy.permissive === false) continue;
    const role = (policy.role ?? "public").toLowerCase();
    if (!EXPOSED_CLIENT_RLS_ROLES.has(role)) continue;
    const cmd = policy.command ?? "all";
    if (cmd === "select") continue;

    const schema = policy.schema ?? "public";
    const table = policy.table;
    const usingAlwaysTrue = isTriviallyAlwaysTrueSqlPredicate(policy.usingExpr);
    const checkAlwaysTrue = isTriviallyAlwaysTrueSqlPredicate(policy.checkExpr);
    const fencedRowLockUpdate =
      cmd === "update" && usingAlwaysTrue && !checkAlwaysTrue && hasRestrictiveWriteDeny(schema, table, role, "update");
    const triggered =
      !fencedRowLockUpdate
      && (
        (cmd === "insert" && checkAlwaysTrue)
        || (cmd === "delete" && usingAlwaysTrue)
        || ((cmd === "update" || cmd === "all") && (usingAlwaysTrue || checkAlwaysTrue))
      );

    if (triggered) {
      diagnostics.push({
        severity: "warn",
        code: "database-rls-policy-always-true",
        errorCode: SPLINTER_DIAGNOSTIC_CODES["database-rls-policy-always-true"].code,
        ...(input.file ? { file: input.file } : {}),
        message: `RLS write policy "${policy.name}" (${cmd.toUpperCase()}) on ${schema}.${table} for role "${role}" uses an unconditional literal TRUE predicate (splinter 0024_rls_policy_always_true).`,
        suggestion: `Restrict ${cmd.toUpperCase()} access on ${schema}.${table} with a tenant/owner predicate (e.g. (SELECT (auth.jwt() ->> 'tenant_id')) = tenant_id) or scope administrative bypasses explicitly TO service_role.`,
        evidence: [
          {
            kind: "declaration",
            source: `${schema}.${table}.${policy.name}`,
            role,
            privilege: cmd.toUpperCase(),
            detail: `Unconditional TRUE predicate on mutating RLS policy "${policy.name}".`,
          },
        ],
      });
    }
  }

  return diagnostics;
}
