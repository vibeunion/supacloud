import type { Diagnostic } from "./types";

export interface RlsIndexLintPolicyInput {
  readonly schema?: string;
  readonly table: string;
  readonly name: string;
  readonly usingExpr?: string;
  readonly checkExpr?: string;
}

export interface RlsIndexLintIndexInput {
  readonly schema?: string;
  readonly table: string;
  readonly columns: readonly string[];
  readonly method?: string;
  readonly name?: string;
}

export interface RlsIndexLintCatalogModelLike {
  readonly name: string;
  readonly schema: string;
  readonly table: string;
  readonly ignored?: boolean;
  readonly fields: ReadonlyArray<{
    readonly name: string;
    readonly column: string;
    readonly kind: string;
    readonly id?: boolean;
    readonly unique?: boolean;
  }>;
}

export interface LintRlsIndexesInput {
  readonly file?: string;
  readonly zmodelText?: string;
  readonly indexSql?: string;
  readonly policySql?: string;
  readonly policies?: readonly RlsIndexLintPolicyInput[];
  readonly indexes?: readonly RlsIndexLintIndexInput[];
  readonly models?: readonly RlsIndexLintCatalogModelLike[];
}

const SQL_KEYWORDS = new Set([
  "and", "or", "not", "is", "null", "true", "false", "in", "exists", "select",
  "from", "where", "join", "inner", "left", "right", "on", "as", "case", "when",
  "then", "else", "end", "cast", "coalesce", "nullif", "any", "all", "some",
  "between", "like", "ilike", "similar", "to", "distinct", "text", "uuid",
  "int", "integer", "bigint", "boolean", "bool", "timestamptz", "timestamp",
  "json", "jsonb", "numeric", "auth", "request", "jwt", "claims", "sub", "role",
  "current_user", "session_user", "current_setting", "limit", "offset",
]);

function normalizeIdent(raw: string): string {
  return raw.trim().replace(/^"+|"+$/g, "");
}

function tableKey(schema: string | undefined, table: string): string {
  return `${normalizeIdent(schema || "public")}.${normalizeIdent(table)}`;
}

function stripSqlStringsAndComments(sql: string): string {
  return sql
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/'(?:[^']|'')*'/g, " '' ");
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

/** Parses `model ... { ... }` blocks from ZModel source for tables, columns, and indexes. */
function parseZModelTablesAndIndexes(zmodelText: string): {
  tablesByModel: Map<string, string>;
  columnsByTable: Map<string, Set<string>>;
  indexes: RlsIndexLintIndexInput[];
} {
  const tablesByModel = new Map<string, string>();
  const columnsByTable = new Map<string, Set<string>>();
  const indexes: RlsIndexLintIndexInput[] = [];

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
    for (const rawLine of body.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("//") || line.startsWith("@@")) continue;
      const fieldMatch = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s+[A-Za-z_][A-Za-z0-9_?[\]]*/);
      if (!fieldMatch) continue;
      const fieldName = fieldMatch[1]!;
      const colMap = line.match(/@map\(\s*"([^"]+)"\s*\)/);
      const colName = colMap?.[1] ?? fieldName;
      cols.add(colName);
      fieldNameToCol.set(fieldName, colName);
      if (/@id\b/.test(line) || /@unique\b/.test(line)) {
        indexes.push({ schema, table, columns: [colName], method: "btree" });
      }
    }
    columnsByTable.set(key, cols);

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

  return { tablesByModel, columnsByTable, indexes };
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
  return indexes;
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
    const end = i + 1 < matches.length ? (matches[i + 1]!.index ?? sql.length) : sql.length;
    const stmt = sql.slice(start, end);
    const name = m[1] ?? m[2] ?? "unnamed_policy";
    const schema = m[3] ?? "public";
    const table = m[4]!;

    let usingExpr: string | undefined;
    let checkExpr: string | undefined;
    const usingMatch = /\bUSING\s*\(/i.exec(stmt);
    if (usingMatch) {
      const paren = extractBalancedParen(stmt, usingMatch.index + usingMatch[0].length - 1);
      if (paren) usingExpr = paren.content.trim();
    }
    const checkMatch = /\bWITH\s+CHECK\s*\(/i.exec(stmt);
    if (checkMatch) {
      const paren = extractBalancedParen(stmt, checkMatch.index + checkMatch[0].length - 1);
      if (paren) checkExpr = paren.content.trim();
    }
    policies.push({
      schema,
      table,
      name,
      ...(usingExpr !== undefined ? { usingExpr } : {}),
      ...(checkExpr !== undefined ? { checkExpr } : {}),
    });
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
  // Remove correlated EXISTS (...) subqueries so inner-table joins do not create false positives on the outer table,
  // while preserving outer `<tableName>.<col>` references inside them!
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

  for (const policy of allPolicies) {
    const schema = normalizeIdent(policy.schema || "public");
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
      const dedupeKey = `${key}:${column}:${policy.name}`;
      if (emittedKeys.has(dedupeKey)) continue;
      emittedKeys.add(dedupeKey);

      const idxName = `idx_${table}_${column}_rls`;
      const fixSql = `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${idxName}" ON "${schema}"."${table}" ("${column}");`;

      diagnostics.push({
        severity: "warn",
        code: "database-rls-missing-index",
        errorCode: "SC4101",
        ...(input.file ? { file: input.file } : {}),
        message: `RLS policy "${policy.name}" on ${schema}.${table} filters by "${column}", which has no leading B-tree index.`,
        suggestion: `Add an index on ${schema}.${table}(${column}) to avoid sequential scans under RLS: ${fixSql}`,
        evidence: [
          {
            kind: "declaration",
            source: `${schema}.${table}.${column}`,
            detail: `Policy "${policy.name}" references column "${column}" in RLS predicate.`,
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
