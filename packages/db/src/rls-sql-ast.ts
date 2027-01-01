import {
  parse,
  parseFirst,
  type AlterTableStatement,
  type ColumnConstraint,
  type CreateColumnDef,
  type CreateIndexStatement,
  type CreateTableStatement,
  type Expr,
  type From,
  type SelectStatement,
  type Statement,
  type TableConstraint,
} from "pgsql-ast-parser";

export type RlsSqlPolicyCommand = "select" | "insert" | "update" | "delete" | "all";

export interface RlsSqlAstPolicy {
  readonly schema: string;
  readonly table: string;
  readonly name: string;
  readonly command: RlsSqlPolicyCommand;
  readonly role: string;
  readonly permissive: boolean;
  readonly usingExpr?: string;
  readonly checkExpr?: string;
}

export interface RlsSqlAstIndex {
  readonly schema: string;
  readonly table: string;
  readonly columns: readonly string[];
  readonly directions?: readonly ("ASC" | "DESC")[];
  readonly unique?: boolean;
  readonly method: string;
  readonly name?: string;
}

export interface RlsSqlAstForeignKey {
  readonly schema: string;
  readonly table: string;
  readonly columns: readonly string[];
  readonly targetTable?: string;
  readonly constraintName?: string;
}

export interface ParsedRlsLintSqlDdl {
  readonly indexes: readonly RlsSqlAstIndex[];
  readonly foreignKeys: readonly RlsSqlAstForeignKey[];
  readonly policies: readonly RlsSqlAstPolicy[];
}

interface SqlLexToken {
  readonly kind: "word" | "quoted_ident" | "string" | "punct";
  readonly value: string;
  readonly raw: string;
  readonly start: number;
  readonly end: number;
}

function matchDollarQuoteTag(sql: string, index: number): string | null {
  if (sql[index] !== "$") return null;
  let end = index + 1;
  if (end < sql.length && sql[end] === "$") {
    return "$$";
  }
  if (end >= sql.length || !/[A-Za-z_\x80-\xff]/u.test(sql[end]!)) {
    return null;
  }
  end += 1;
  while (end < sql.length && /[A-Za-z0-9_$\x80-\xff]/u.test(sql[end]!)) {
    if (sql[end] === "$") {
      return sql.slice(index, end + 1);
    }
    end += 1;
  }
  return null;
}

/**
 * Splits a multi-statement PostgreSQL script at top-level semicolons while accurately
 * preserving `--` comments, nested `/* ... *\/` comments, `'...'` / `E'...'` strings,
 * `"..."` quoted identifiers, `$tag$...$tag$` dollar-quoted bodies, and parenthesized groups.
 */
export function splitPostgreSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  const len = sql.length;
  let start = 0;
  let i = 0;
  let parenDepth = 0;

  while (i < len) {
    const ch = sql[i]!;
    const next = sql[i + 1];

    if (ch === "-" && next === "-") {
      i += 2;
      while (i < len && sql[i] !== "\n") i += 1;
      continue;
    }

    if (ch === "/" && next === "*") {
      let blockDepth = 1;
      i += 2;
      while (i < len && blockDepth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          blockDepth += 1;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          blockDepth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      continue;
    }

    if ((ch === "e" || ch === "E") && next === "'") {
      i += 2;
      while (i < len) {
        if (sql[i] === "\\") {
          i += 2;
          continue;
        }
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (ch === "'") {
      i += 1;
      while (i < len) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (ch === "\"") {
      i += 1;
      while (i < len) {
        if (sql[i] === "\"" && sql[i + 1] === "\"") {
          i += 2;
          continue;
        }
        if (sql[i] === "\"") {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (ch === "$") {
      const tag = matchDollarQuoteTag(sql, i);
      if (tag) {
        const closeIdx = sql.indexOf(tag, i + tag.length);
        if (closeIdx === -1) {
          i = len;
        } else {
          i = closeIdx + tag.length;
        }
        continue;
      }
    }

    if (ch === "(") {
      parenDepth += 1;
      i += 1;
      continue;
    }

    if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      i += 1;
      continue;
    }

    if (ch === ";" && parenDepth === 0) {
      const chunk = sql.slice(start, i).trim();
      if (chunk.length > 0) statements.push(chunk);
      start = i + 1;
      i += 1;
      continue;
    }

    i += 1;
  }

  const tail = sql.slice(start).trim();
  if (tail.length > 0) statements.push(tail);
  return statements;
}

function tokenizePostgreSql(sql: string): SqlLexToken[] {
  const tokens: SqlLexToken[] = [];
  const len = sql.length;
  let i = 0;

  while (i < len) {
    const ch = sql[i]!;
    const next = sql[i + 1];

    if (/\s/u.test(ch)) {
      i += 1;
      continue;
    }

    if (ch === "-" && next === "-") {
      i += 2;
      while (i < len && sql[i] !== "\n") i += 1;
      continue;
    }

    if (ch === "/" && next === "*") {
      let blockDepth = 1;
      i += 2;
      while (i < len && blockDepth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          blockDepth += 1;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          blockDepth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      continue;
    }

    if ((ch === "e" || ch === "E") && next === "'") {
      const start = i;
      i += 2;
      let val = "";
      while (i < len) {
        if (sql[i] === "\\" && i + 1 < len) {
          val += sql[i + 1]!;
          i += 2;
          continue;
        }
        if (sql[i] === "'" && sql[i + 1] === "'") {
          val += "'";
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          i += 1;
          break;
        }
        val += sql[i]!;
        i += 1;
      }
      tokens.push({ kind: "string", value: val, raw: sql.slice(start, i), start, end: i });
      continue;
    }

    if (ch === "'") {
      const start = i;
      i += 1;
      let val = "";
      while (i < len) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          val += "'";
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          i += 1;
          break;
        }
        val += sql[i]!;
        i += 1;
      }
      tokens.push({ kind: "string", value: val, raw: sql.slice(start, i), start, end: i });
      continue;
    }

    if (ch === "\"") {
      const start = i;
      i += 1;
      let val = "";
      while (i < len) {
        if (sql[i] === "\"" && sql[i + 1] === "\"") {
          val += "\"";
          i += 2;
          continue;
        }
        if (sql[i] === "\"") {
          i += 1;
          break;
        }
        val += sql[i]!;
        i += 1;
      }
      tokens.push({ kind: "quoted_ident", value: val, raw: sql.slice(start, i), start, end: i });
      continue;
    }

    if (ch === "$") {
      const tag = matchDollarQuoteTag(sql, i);
      if (tag) {
        const start = i;
        const closeIdx = sql.indexOf(tag, i + tag.length);
        const bodyEnd = closeIdx === -1 ? len : closeIdx;
        const end = closeIdx === -1 ? len : closeIdx + tag.length;
        const val = sql.slice(i + tag.length, bodyEnd);
        tokens.push({ kind: "string", value: val, raw: sql.slice(start, end), start, end });
        i = end;
        continue;
      }
    }

    if (/[A-Za-z0-9_\x80-\xff]/u.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /[A-Za-z0-9_$\x80-\xff]/u.test(sql[i]!)) i += 1;
      const raw = sql.slice(start, i);
      tokens.push({ kind: "word", value: raw, raw, start, end: i });
      continue;
    }

    tokens.push({ kind: "punct", value: ch, raw: ch, start: i, end: i + 1 });
    i += 1;
  }

  return tokens;
}

function collectExprRefColumns(expr: Expr, out: Set<string>): void {
  switch (expr.type) {
    case "ref":
      if (expr.name !== "*") out.add(expr.name);
      return;
    case "binary":
      collectExprRefColumns(expr.left, out);
      collectExprRefColumns(expr.right, out);
      return;
    case "unary":
      collectExprRefColumns(expr.operand, out);
      return;
    case "cast":
      collectExprRefColumns(expr.operand, out);
      return;
    case "call":
      for (const arg of expr.args) collectExprRefColumns(arg, out);
      return;
    case "member":
      collectExprRefColumns(expr.operand, out);
      return;
    case "case":
      if (expr.value) collectExprRefColumns(expr.value, out);
      for (const w of expr.whens) {
        collectExprRefColumns(w.when, out);
        collectExprRefColumns(w.value, out);
      }
      if (expr.else) collectExprRefColumns(expr.else, out);
      return;
    case "list":
    case "array":
      for (const item of expr.expressions) collectExprRefColumns(item, out);
      return;
    case "arrayIndex":
      collectExprRefColumns(expr.array, out);
      collectExprRefColumns(expr.index, out);
      return;
    case "ternary":
      collectExprRefColumns(expr.value, out);
      collectExprRefColumns(expr.lo, out);
      collectExprRefColumns(expr.hi, out);
      return;
    case "extract":
      collectExprRefColumns(expr.from, out);
      return;
    case "overlay":
      collectExprRefColumns(expr.value, out);
      collectExprRefColumns(expr.placing, out);
      collectExprRefColumns(expr.from, out);
      if (expr.for) collectExprRefColumns(expr.for, out);
      return;
    case "substring":
      collectExprRefColumns(expr.value, out);
      if (expr.from) collectExprRefColumns(expr.from, out);
      if (expr.for) collectExprRefColumns(expr.for, out);
      return;
    default:
      return;
  }
}

function collectCreateIndexAst(stmt: CreateIndexStatement, indexes: RlsSqlAstIndex[]): void {
  const schema = stmt.table.schema ?? "public";
  const table = stmt.table.name;
  const method = (stmt.using?.name ?? "btree").toLowerCase();
  const columns: string[] = [];
  const directions: Array<"ASC" | "DESC"> = [];

  for (const elem of stmt.expressions) {
    const dir: "ASC" | "DESC" = elem.order?.toUpperCase() === "DESC" ? "DESC" : "ASC";
    if (elem.expression.type === "ref" && elem.expression.name !== "*") {
      columns.push(elem.expression.name);
      directions.push(dir);
      continue;
    }
    const refs = new Set<string>();
    collectExprRefColumns(elem.expression, refs);
    if (refs.size === 1) {
      const [onlyCol] = refs;
      if (onlyCol) {
        columns.push(onlyCol);
        directions.push(dir);
      }
    } else if (refs.size > 1) {
      for (const col of refs) {
        columns.push(col);
        directions.push(dir);
      }
    }
  }

  if (columns.length > 0) {
    indexes.push({
      schema,
      table,
      columns,
      directions,
      ...(stmt.unique ? { unique: true } : {}),
      method,
      ...(stmt.indexName?.name ? { name: stmt.indexName.name } : {}),
    });
  }
}

function collectColumnConstraintsAst(
  schema: string,
  table: string,
  colDef: CreateColumnDef,
  indexes: RlsSqlAstIndex[],
  foreignKeys: RlsSqlAstForeignKey[],
): void {
  const colName = colDef.name.name;
  const constraints: readonly ColumnConstraint[] = colDef.constraints ?? [];
  for (const c of constraints) {
    if (c.type === "primary key" || c.type === "unique") {
      indexes.push({ schema, table, columns: [colName], method: "btree" });
    } else if (c.type === "reference") {
      foreignKeys.push({
        schema,
        table,
        columns: [colName],
        ...(c.foreignTable?.name ? { targetTable: c.foreignTable.name } : {}),
        ...(c.constraintName?.name ? { constraintName: c.constraintName.name } : {}),
      });
    }
  }
}

function collectTableConstraintAst(
  schema: string,
  table: string,
  constraint: TableConstraint,
  indexes: RlsSqlAstIndex[],
  foreignKeys: RlsSqlAstForeignKey[],
): void {
  if (constraint.type === "primary key" || constraint.type === "unique") {
    const cols = constraint.columns.map((c) => c.name).filter(Boolean);
    if (cols.length > 0) {
      indexes.push({ schema, table, columns: cols, method: "btree" });
    }
  } else if (constraint.type === "foreign key") {
    const cols = constraint.localColumns.map((c) => c.name).filter(Boolean);
    if (cols.length > 0) {
      foreignKeys.push({
        schema,
        table,
        columns: cols,
        ...(constraint.foreignTable?.name ? { targetTable: constraint.foreignTable.name } : {}),
        ...(constraint.constraintName?.name ? { constraintName: constraint.constraintName.name } : {}),
      });
    }
  }
}

function collectCreateTableAst(
  stmt: CreateTableStatement,
  indexes: RlsSqlAstIndex[],
  foreignKeys: RlsSqlAstForeignKey[],
): void {
  const schema = stmt.name.schema ?? "public";
  const table = stmt.name.name;
  for (const item of stmt.columns) {
    if (item.kind === "column") {
      collectColumnConstraintsAst(schema, table, item, indexes, foreignKeys);
    }
  }
  for (const constraint of stmt.constraints ?? []) {
    collectTableConstraintAst(schema, table, constraint, indexes, foreignKeys);
  }
}

function collectAlterTableAst(
  stmt: AlterTableStatement,
  indexes: RlsSqlAstIndex[],
  foreignKeys: RlsSqlAstForeignKey[],
): void {
  const schema = stmt.table.schema ?? "public";
  const table = stmt.table.name;
  for (const change of stmt.changes) {
    if (change.type === "add column") {
      collectColumnConstraintsAst(schema, table, change.column, indexes, foreignKeys);
    } else if (change.type === "add constraint") {
      collectTableConstraintAst(schema, table, change.constraint, indexes, foreignKeys);
    }
  }
}

function isWord(tok: SqlLexToken | undefined, expectedUpper: string): boolean {
  return tok !== undefined && tok.kind === "word" && tok.value.toUpperCase() === expectedUpper;
}

function readIdentToken(tok: SqlLexToken | undefined): string | null {
  if (!tok) return null;
  if (tok.kind === "quoted_ident") return tok.value;
  if (tok.kind === "word") return tok.value.toLowerCase();
  return null;
}

function readRawIdentPreservingCase(tok: SqlLexToken | undefined): string | null {
  if (!tok) return null;
  if (tok.kind === "quoted_ident" || tok.kind === "word") return tok.value;
  return null;
}

function consumeBalancedParenTokens(
  sql: string,
  tokens: readonly SqlLexToken[],
  openIdx: number,
): { exprText: string; nextIdx: number } | null {
  const openTok = tokens[openIdx];
  if (!openTok || openTok.kind !== "punct" || openTok.value !== "(") return null;
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i += 1) {
    const t = tokens[i]!;
    if (t.kind === "punct" && t.value === "(") {
      depth += 1;
    } else if (t.kind === "punct" && t.value === ")") {
      depth -= 1;
      if (depth === 0) {
        return {
          exprText: sql.slice(openTok.end, t.start).trim(),
          nextIdx: i + 1,
        };
      }
    }
  }
  return null;
}

function tryParseCreatePolicyStatement(stmtSql: string): RlsSqlAstPolicy[] | null {
  const tokens = tokenizePostgreSql(stmtSql);
  if (!isWord(tokens[0], "CREATE") || !isWord(tokens[1], "POLICY")) return null;

  let idx = 2;
  const policyName = readRawIdentPreservingCase(tokens[idx]);
  if (!policyName) return null;
  idx += 1;

  if (!isWord(tokens[idx], "ON")) return null;
  idx += 1;

  const firstTableIdent = readRawIdentPreservingCase(tokens[idx]);
  if (!firstTableIdent) return null;
  idx += 1;

  let schema = "public";
  let table = firstTableIdent;
  if (tokens[idx]?.kind === "punct" && tokens[idx]!.value === ".") {
    const secondIdent = readRawIdentPreservingCase(tokens[idx + 1]);
    if (!secondIdent) return null;
    schema = firstTableIdent;
    table = secondIdent;
    idx += 2;
  }

  let permissive = true;
  let command: RlsSqlPolicyCommand = "all";
  const roles: string[] = [];
  let usingExpr: string | undefined;
  let checkExpr: string | undefined;

  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (isWord(tok, "AS")) {
      if (isWord(tokens[idx + 1], "RESTRICTIVE")) {
        permissive = false;
        idx += 2;
        continue;
      }
      if (isWord(tokens[idx + 1], "PERMISSIVE")) {
        permissive = true;
        idx += 2;
        continue;
      }
    }

    if (isWord(tok, "FOR")) {
      const cmdTok = tokens[idx + 1];
      if (cmdTok && cmdTok.kind === "word") {
        const lower = cmdTok.value.toLowerCase();
        if (lower === "all" || lower === "select" || lower === "insert" || lower === "update" || lower === "delete") {
          command = lower;
          idx += 2;
          continue;
        }
      }
    }

    if (isWord(tok, "TO")) {
      idx += 1;
      while (idx < tokens.length) {
        const rTok = tokens[idx]!;
        if (
          isWord(rTok, "USING")
          || (isWord(rTok, "WITH") && isWord(tokens[idx + 1], "CHECK"))
          || isWord(rTok, "AS")
          || isWord(rTok, "FOR")
        ) {
          break;
        }
        const roleName = readIdentToken(rTok);
        if (roleName) roles.push(roleName.toLowerCase());
        idx += 1;
        if (tokens[idx]?.kind === "punct" && tokens[idx]!.value === ",") {
          idx += 1;
        } else {
          break;
        }
      }
      continue;
    }

    if (isWord(tok, "USING")) {
      const paren = consumeBalancedParenTokens(stmtSql, tokens, idx + 1);
      if (paren) {
        usingExpr = paren.exprText;
        idx = paren.nextIdx;
        continue;
      }
    }

    if (isWord(tok, "WITH") && isWord(tokens[idx + 1], "CHECK")) {
      const paren = consumeBalancedParenTokens(stmtSql, tokens, idx + 2);
      if (paren) {
        checkExpr = paren.exprText;
        idx = paren.nextIdx;
        continue;
      }
    }

    idx += 1;
  }

  const effectiveRoles = roles.length > 0 ? roles : ["public"];
  return effectiveRoles.map((role) => ({
    schema,
    table,
    name: policyName,
    command,
    role,
    permissive,
    ...(usingExpr !== undefined ? { usingExpr } : {}),
    ...(checkExpr !== undefined ? { checkExpr } : {}),
  }));
}

/**
 * Parses SQL DDL (`CREATE INDEX`, `CREATE TABLE`, `ALTER TABLE`, `CREATE POLICY`)
 * into structured index, foreign-key, and policy records using `pgsql-ast-parser`
 * and a PostgreSQL-compliant lexical tokenizer (handling `--` inside strings,
 * `$tag$...$tag$` dollar-quoted bodies, and expression indexes `lower(email)`).
 */
export function parseSqlDdlForRlsLint(sql: string): ParsedRlsLintSqlDdl {
  const indexes: RlsSqlAstIndex[] = [];
  const foreignKeys: RlsSqlAstForeignKey[] = [];
  const policies: RlsSqlAstPolicy[] = [];

  for (const stmtSql of splitPostgreSqlStatements(sql)) {
    const parsedPolicies = tryParseCreatePolicyStatement(stmtSql);
    if (parsedPolicies) {
      policies.push(...parsedPolicies);
      continue;
    }

    let parsedStmt: Statement | null = null;
    try {
      parsedStmt = parseFirst(stmtSql);
    } catch {
      // Strip RLS-only ALTER TABLE actions unsupported by pgsql-ast-parser if mixed with ADD CONSTRAINT/ADD COLUMN.
      const strippedRlsAlter = stmtSql
        .replace(/,\s*(?:ENABLE|DISABLE|FORCE|NO\s+FORCE)\s+ROW\s+LEVEL\s+SECURITY\b/gi, "")
        .replace(/\b(?:ENABLE|DISABLE|FORCE|NO\s+FORCE)\s+ROW\s+LEVEL\s+SECURITY\s*,\s*/gi, "");
      if (strippedRlsAlter !== stmtSql) {
        try {
          parsedStmt = parseFirst(strippedRlsAlter);
        } catch {
          parsedStmt = null;
        }
      }
    }

    if (!parsedStmt) continue;
    if (parsedStmt.type === "create index") {
      collectCreateIndexAst(parsedStmt, indexes);
    } else if (parsedStmt.type === "create table") {
      collectCreateTableAst(parsedStmt, indexes, foreignKeys);
    } else if (parsedStmt.type === "alter table") {
      collectAlterTableAst(parsedStmt, indexes, foreignKeys);
    }
  }

  return { indexes, foreignKeys, policies };
}

function walkSelectForPredicateColumns(
  select: SelectStatement,
  outerTableLower: string,
  knownColumns: ReadonlySet<string> | undefined,
  columns: Set<string>,
): void {
  if (select.type === "union" || select.type === "union all") {
    walkSelectForPredicateColumns(select.left, outerTableLower, knownColumns, columns);
    walkSelectForPredicateColumns(select.right, outerTableLower, knownColumns, columns);
    return;
  }
  if (select.type === "with") {
    for (const b of select.bind) {
      if (b.statement.type === "select" || b.statement.type === "union" || b.statement.type === "union all" || b.statement.type === "with" || b.statement.type === "with recursive" || b.statement.type === "values") {
        walkSelectForPredicateColumns(b.statement, outerTableLower, knownColumns, columns);
      }
    }
    if (select.in.type === "select" || select.in.type === "union" || select.in.type === "union all" || select.in.type === "with" || select.in.type === "with recursive" || select.in.type === "values") {
      walkSelectForPredicateColumns(select.in, outerTableLower, knownColumns, columns);
    }
    return;
  }
  if (select.type === "with recursive") {
    walkSelectForPredicateColumns(select.bind, outerTableLower, knownColumns, columns);
    if (select.in.type === "select" || select.in.type === "union" || select.in.type === "union all" || select.in.type === "with" || select.in.type === "with recursive" || select.in.type === "values") {
      walkSelectForPredicateColumns(select.in, outerTableLower, knownColumns, columns);
    }
    return;
  }
  if (select.type === "values") {
    for (const row of select.values) {
      for (const item of row) {
        walkExprForPredicateColumns(item, outerTableLower, knownColumns, columns, true);
      }
    }
    return;
  }

  if (select.type !== "select") return;
  for (const col of select.columns ?? []) {
    walkExprForPredicateColumns(col.expr, outerTableLower, knownColumns, columns, true);
  }
  for (const fromItem of select.from ?? []) {
    walkFromForPredicateColumns(fromItem, outerTableLower, knownColumns, columns);
  }
  if (select.where) {
    walkExprForPredicateColumns(select.where, outerTableLower, knownColumns, columns, true);
  }
  for (const g of select.groupBy ?? []) {
    walkExprForPredicateColumns(g, outerTableLower, knownColumns, columns, true);
  }
  if (select.having) {
    walkExprForPredicateColumns(select.having, outerTableLower, knownColumns, columns, true);
  }
}

function walkFromForPredicateColumns(
  fromItem: From,
  outerTableLower: string,
  knownColumns: ReadonlySet<string> | undefined,
  columns: Set<string>,
): void {
  if (fromItem.type === "statement") {
    walkSelectForPredicateColumns(fromItem.statement, outerTableLower, knownColumns, columns);
  } else if (fromItem.type === "call") {
    for (const arg of fromItem.args) {
      walkExprForPredicateColumns(arg, outerTableLower, knownColumns, columns, true);
    }
  }
  if (fromItem.join?.on) {
    walkExprForPredicateColumns(fromItem.join.on, outerTableLower, knownColumns, columns, true);
  }
}

function walkExprForPredicateColumns(
  expr: Expr,
  outerTableLower: string,
  knownColumns: ReadonlySet<string> | undefined,
  columns: Set<string>,
  inSubquery: boolean,
): void {
  switch (expr.type) {
    case "ref": {
      if (expr.name === "*") return;
      const col = expr.name;
      if (expr.table) {
        if (expr.table.name.toLowerCase() === outerTableLower) {
          if (!knownColumns || knownColumns.has(col)) columns.add(col);
        }
        return;
      }
      if (!inSubquery) {
        if (!knownColumns || knownColumns.has(col)) columns.add(col);
      }
      return;
    }
    case "select":
    case "union":
    case "union all":
    case "values":
    case "with":
    case "with recursive":
      walkSelectForPredicateColumns(expr, outerTableLower, knownColumns, columns);
      return;
    case "array select":
      walkSelectForPredicateColumns(expr.select, outerTableLower, knownColumns, columns);
      return;
    case "binary":
      walkExprForPredicateColumns(expr.left, outerTableLower, knownColumns, columns, inSubquery);
      walkExprForPredicateColumns(expr.right, outerTableLower, knownColumns, columns, inSubquery);
      return;
    case "unary":
      walkExprForPredicateColumns(expr.operand, outerTableLower, knownColumns, columns, inSubquery);
      return;
    case "cast":
      walkExprForPredicateColumns(expr.operand, outerTableLower, knownColumns, columns, inSubquery);
      return;
    case "call": {
      const fnLower = expr.function.name.toLowerCase();
      const subFlag = inSubquery || fnLower === "exists";
      for (const arg of expr.args) {
        walkExprForPredicateColumns(arg, outerTableLower, knownColumns, columns, subFlag);
      }
      for (const ob of expr.orderBy ?? []) {
        walkExprForPredicateColumns(ob.by, outerTableLower, knownColumns, columns, subFlag);
      }
      if (expr.filter) {
        walkExprForPredicateColumns(expr.filter, outerTableLower, knownColumns, columns, subFlag);
      }
      return;
    }
    case "member":
      walkExprForPredicateColumns(expr.operand, outerTableLower, knownColumns, columns, inSubquery);
      return;
    case "case":
      if (expr.value) walkExprForPredicateColumns(expr.value, outerTableLower, knownColumns, columns, inSubquery);
      for (const w of expr.whens) {
        walkExprForPredicateColumns(w.when, outerTableLower, knownColumns, columns, inSubquery);
        walkExprForPredicateColumns(w.value, outerTableLower, knownColumns, columns, inSubquery);
      }
      if (expr.else) walkExprForPredicateColumns(expr.else, outerTableLower, knownColumns, columns, inSubquery);
      return;
    case "list":
    case "array":
      for (const item of expr.expressions) {
        walkExprForPredicateColumns(item, outerTableLower, knownColumns, columns, inSubquery);
      }
      return;
    case "arrayIndex":
      walkExprForPredicateColumns(expr.array, outerTableLower, knownColumns, columns, inSubquery);
      walkExprForPredicateColumns(expr.index, outerTableLower, knownColumns, columns, inSubquery);
      return;
    case "ternary":
      walkExprForPredicateColumns(expr.value, outerTableLower, knownColumns, columns, inSubquery);
      walkExprForPredicateColumns(expr.lo, outerTableLower, knownColumns, columns, inSubquery);
      walkExprForPredicateColumns(expr.hi, outerTableLower, knownColumns, columns, inSubquery);
      return;
    case "extract":
      walkExprForPredicateColumns(expr.from, outerTableLower, knownColumns, columns, inSubquery);
      return;
    case "overlay":
      walkExprForPredicateColumns(expr.value, outerTableLower, knownColumns, columns, inSubquery);
      walkExprForPredicateColumns(expr.placing, outerTableLower, knownColumns, columns, inSubquery);
      walkExprForPredicateColumns(expr.from, outerTableLower, knownColumns, columns, inSubquery);
      if (expr.for) walkExprForPredicateColumns(expr.for, outerTableLower, knownColumns, columns, inSubquery);
      return;
    case "substring":
      walkExprForPredicateColumns(expr.value, outerTableLower, knownColumns, columns, inSubquery);
      if (expr.from) walkExprForPredicateColumns(expr.from, outerTableLower, knownColumns, columns, inSubquery);
      if (expr.for) walkExprForPredicateColumns(expr.for, outerTableLower, knownColumns, columns, inSubquery);
      return;
    default:
      return;
  }
}

const FALLBACK_SQL_KEYWORDS = new Set([
  "and", "or", "not", "is", "null", "true", "false", "in", "exists", "select",
  "from", "where", "join", "inner", "left", "right", "on", "as", "case", "when",
  "then", "else", "end", "cast", "coalesce", "nullif", "any", "all", "some",
  "between", "like", "ilike", "similar", "to", "distinct", "text", "uuid",
  "int", "integer", "bigint", "boolean", "bool", "timestamptz", "timestamp",
  "json", "jsonb", "numeric", "auth", "request", "jwt", "claims", "sub", "role",
  "current_user", "session_user", "current_setting", "limit", "offset",
]);

function extractRlsPredicateColumnsFallbackTokens(
  expr: string,
  tableName: string,
  knownColumns?: ReadonlySet<string>,
): string[] {
  const tokens = tokenizePostgreSql(expr);
  const outerLower = tableName.toLowerCase();
  const columns = new Set<string>();
  let subqueryParenDepth = 0;
  const subqueryDepthStack: number[] = [];
  let parenDepth = 0;

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.kind === "punct" && tok.value === "(") {
      parenDepth += 1;
      const prev = tokens[i - 1];
      const next = tokens[i + 1];
      if (isWord(prev, "EXISTS") || isWord(next, "SELECT")) {
        subqueryDepthStack.push(parenDepth);
        subqueryParenDepth += 1;
      }
      continue;
    }
    if (tok.kind === "punct" && tok.value === ")") {
      if (subqueryDepthStack.length > 0 && subqueryDepthStack[subqueryDepthStack.length - 1] === parenDepth) {
        subqueryDepthStack.pop();
        subqueryParenDepth = Math.max(0, subqueryParenDepth - 1);
      }
      parenDepth = Math.max(0, parenDepth - 1);
      continue;
    }

    // Skip `::type` casts
    if (tok.kind === "punct" && tok.value === ":" && tokens[i + 1]?.kind === "punct" && tokens[i + 1]!.value === ":") {
      i += 2;
      continue;
    }

    if (tok.kind !== "word" && tok.kind !== "quoted_ident") continue;

    // Qualified `qualifier.col`
    if (tokens[i + 1]?.kind === "punct" && tokens[i + 1]!.value === ".") {
      const colTok = tokens[i + 2];
      const isCall = tokens[i + 3]?.kind === "punct" && tokens[i + 3]!.value === "(";
      if (!isCall && colTok && (colTok.kind === "word" || colTok.kind === "quoted_ident")) {
        if (tok.value.toLowerCase() === outerLower) {
          const col = colTok.kind === "quoted_ident" ? colTok.value : colTok.value;
          if (!knownColumns || knownColumns.has(col)) columns.add(col);
        }
      }
      i += 2;
      continue;
    }

    if (subqueryParenDepth > 0) continue;
    if (tokens[i + 1]?.kind === "punct" && tokens[i + 1]!.value === "(") continue;
    if (tok.kind === "word" && FALLBACK_SQL_KEYWORDS.has(tok.value.toLowerCase())) continue;
    if (tok.kind === "word" && /^\d+$/u.test(tok.value)) continue;

    const col = tok.value;
    if (!knownColumns || knownColumns.has(col)) {
      columns.add(col);
    }
  }

  return [...columns].sort();
}

/**
 * Extracts base-table predicate column names from a PostgreSQL RLS expression AST.
 */
export function extractRlsPredicateColumnsAst(
  expr: string,
  tableName: string,
  knownColumns?: ReadonlySet<string>,
): string[] {
  const trimmed = expr.trim();
  if (!trimmed) return [];
  try {
    const ast = parse(trimmed, "expr");
    const columns = new Set<string>();
    walkExprForPredicateColumns(ast, tableName.replace(/^"+|"+$/g, "").toLowerCase(), knownColumns, columns, false);
    return [...columns].sort();
  } catch {
    return extractRlsPredicateColumnsFallbackTokens(trimmed, tableName.replace(/^"+|"+$/g, ""), knownColumns);
  }
}

const AUTH_INITPLAN_FUNCTIONS = new Set(["uid", "jwt", "role", "email"]);

function walkSelectForUnwrappedAuth(select: SelectStatement, found: Set<string>): void {
  if (select.type === "union" || select.type === "union all") {
    walkSelectForUnwrappedAuth(select.left, found);
    walkSelectForUnwrappedAuth(select.right, found);
    return;
  }
  if (select.type === "with") {
    for (const b of select.bind) {
      if (b.statement.type === "select" || b.statement.type === "union" || b.statement.type === "union all" || b.statement.type === "with" || b.statement.type === "with recursive" || b.statement.type === "values") {
        walkSelectForUnwrappedAuth(b.statement, found);
      }
    }
    if (select.in.type === "select" || select.in.type === "union" || select.in.type === "union all" || select.in.type === "with" || select.in.type === "with recursive" || select.in.type === "values") {
      walkSelectForUnwrappedAuth(select.in, found);
    }
    return;
  }
  if (select.type === "with recursive") {
    walkSelectForUnwrappedAuth(select.bind, found);
    if (select.in.type === "select" || select.in.type === "union" || select.in.type === "union all" || select.in.type === "with" || select.in.type === "with recursive" || select.in.type === "values") {
      walkSelectForUnwrappedAuth(select.in, found);
    }
    return;
  }
  if (select.type === "values") {
    for (const row of select.values) {
      for (const item of row) walkExprForUnwrappedAuth(item, true, found);
    }
    return;
  }
  if (select.type !== "select") return;
  for (const col of select.columns ?? []) walkExprForUnwrappedAuth(col.expr, true, found);
  for (const fromItem of select.from ?? []) {
    if (fromItem.type === "statement") walkSelectForUnwrappedAuth(fromItem.statement, found);
    else if (fromItem.type === "call") {
      for (const arg of fromItem.args) walkExprForUnwrappedAuth(arg, true, found);
    }
    if (fromItem.join?.on) walkExprForUnwrappedAuth(fromItem.join.on, true, found);
  }
  if (select.where) walkExprForUnwrappedAuth(select.where, true, found);
  for (const g of select.groupBy ?? []) walkExprForUnwrappedAuth(g, true, found);
  if (select.having) walkExprForUnwrappedAuth(select.having, true, found);
}

function walkExprForUnwrappedAuth(expr: Expr, insideSelect: boolean, found: Set<string>): void {
  switch (expr.type) {
    case "select":
    case "union":
    case "union all":
    case "values":
    case "with":
    case "with recursive":
      walkSelectForUnwrappedAuth(expr, found);
      return;
    case "array select":
      walkSelectForUnwrappedAuth(expr.select, found);
      return;
    case "call": {
      const schemaLower = expr.function.schema?.toLowerCase();
      const nameLower = expr.function.name.toLowerCase();
      if (!insideSelect) {
        if (schemaLower === "auth" && AUTH_INITPLAN_FUNCTIONS.has(nameLower)) {
          found.add(`auth.${nameLower}()`);
        } else if ((!schemaLower || schemaLower === "pg_catalog") && nameLower === "current_setting") {
          found.add("current_setting()");
        }
      }
      const nextInside = insideSelect || nameLower === "exists";
      for (const arg of expr.args) walkExprForUnwrappedAuth(arg, nextInside, found);
      for (const ob of expr.orderBy ?? []) walkExprForUnwrappedAuth(ob.by, nextInside, found);
      if (expr.filter) walkExprForUnwrappedAuth(expr.filter, nextInside, found);
      return;
    }
    case "binary":
      walkExprForUnwrappedAuth(expr.left, insideSelect, found);
      walkExprForUnwrappedAuth(expr.right, insideSelect, found);
      return;
    case "unary":
      walkExprForUnwrappedAuth(expr.operand, insideSelect, found);
      return;
    case "cast":
      walkExprForUnwrappedAuth(expr.operand, insideSelect, found);
      return;
    case "member":
      walkExprForUnwrappedAuth(expr.operand, insideSelect, found);
      return;
    case "case":
      if (expr.value) walkExprForUnwrappedAuth(expr.value, insideSelect, found);
      for (const w of expr.whens) {
        walkExprForUnwrappedAuth(w.when, insideSelect, found);
        walkExprForUnwrappedAuth(w.value, insideSelect, found);
      }
      if (expr.else) walkExprForUnwrappedAuth(expr.else, insideSelect, found);
      return;
    case "list":
    case "array":
      for (const item of expr.expressions) walkExprForUnwrappedAuth(item, insideSelect, found);
      return;
    case "arrayIndex":
      walkExprForUnwrappedAuth(expr.array, insideSelect, found);
      walkExprForUnwrappedAuth(expr.index, insideSelect, found);
      return;
    case "ternary":
      walkExprForUnwrappedAuth(expr.value, insideSelect, found);
      walkExprForUnwrappedAuth(expr.lo, insideSelect, found);
      walkExprForUnwrappedAuth(expr.hi, insideSelect, found);
      return;
    case "extract":
      walkExprForUnwrappedAuth(expr.from, insideSelect, found);
      return;
    case "overlay":
      walkExprForUnwrappedAuth(expr.value, insideSelect, found);
      walkExprForUnwrappedAuth(expr.placing, insideSelect, found);
      walkExprForUnwrappedAuth(expr.from, insideSelect, found);
      if (expr.for) walkExprForUnwrappedAuth(expr.for, insideSelect, found);
      return;
    case "substring":
      walkExprForUnwrappedAuth(expr.value, insideSelect, found);
      if (expr.from) walkExprForUnwrappedAuth(expr.from, insideSelect, found);
      if (expr.for) walkExprForUnwrappedAuth(expr.for, insideSelect, found);
      return;
    default:
      return;
  }
}

function findUnwrappedRlsAuthCallsFallbackTokens(expr: string): string[] {
  const tokens = tokenizePostgreSql(expr);
  const found = new Set<string>();
  const selectDepthStack: number[] = [];
  let parenDepth = 0;

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.kind === "punct" && tok.value === "(") {
      parenDepth += 1;
      if (isWord(tokens[i + 1], "SELECT")) {
        selectDepthStack.push(parenDepth);
      }
      continue;
    }
    if (tok.kind === "punct" && tok.value === ")") {
      if (selectDepthStack.length > 0 && selectDepthStack[selectDepthStack.length - 1] === parenDepth) {
        selectDepthStack.pop();
      }
      parenDepth = Math.max(0, parenDepth - 1);
      continue;
    }

    if (selectDepthStack.length > 0) continue;

    if (
      (tok.kind === "word" || tok.kind === "quoted_ident")
      && tok.value.toLowerCase() === "auth"
      && tokens[i + 1]?.kind === "punct"
      && tokens[i + 1]!.value === "."
      && (tokens[i + 2]?.kind === "word" || tokens[i + 2]?.kind === "quoted_ident")
      && tokens[i + 3]?.kind === "punct"
      && tokens[i + 3]!.value === "("
    ) {
      const fnName = tokens[i + 2]!.value.toLowerCase();
      if (AUTH_INITPLAN_FUNCTIONS.has(fnName)) {
        found.add(`auth.${fnName}()`);
      }
      i += 2;
      continue;
    }

    if (
      (tok.kind === "word" || tok.kind === "quoted_ident")
      && tok.value.toLowerCase() === "pg_catalog"
      && tokens[i + 1]?.kind === "punct"
      && tokens[i + 1]!.value === "."
      && (tokens[i + 2]?.kind === "word" || tokens[i + 2]?.kind === "quoted_ident")
      && tokens[i + 2]!.value.toLowerCase() === "current_setting"
      && tokens[i + 3]?.kind === "punct"
      && tokens[i + 3]!.value === "("
    ) {
      found.add("current_setting()");
      i += 2;
      continue;
    }

    if (
      (tok.kind === "word" || tok.kind === "quoted_ident")
      && tok.value.toLowerCase() === "current_setting"
      && tokens[i + 1]?.kind === "punct"
      && tokens[i + 1]!.value === "("
    ) {
      found.add("current_setting()");
    }
  }

  return [...found].sort();
}

/**
 * Finds un-hoisted `auth.uid()`, `auth.jwt()`, `auth.role()`, `auth.email()`, or `current_setting(...)`
 * calls that are not wrapped inside a `(SELECT ...)` InitPlan subquery.
 */
export function findUnwrappedRlsAuthCallsAst(expr: string): string[] {
  const trimmed = expr.trim();
  if (!trimmed) return [];
  try {
    const ast = parse(trimmed, "expr");
    const found = new Set<string>();
    walkExprForUnwrappedAuth(ast, false, found);
    return [...found].sort();
  } catch {
    return findUnwrappedRlsAuthCallsFallbackTokens(trimmed);
  }
}

/**
 * Classifies trivial tautology (`true`, `true::boolean`, `1 = 1`) and contradiction
 * (`false`, `false::boolean`, `1 = 0`) predicates from parsed PostgreSQL expression ASTs.
 */
export function classifyTrivialRlsPredicateAst(
  rawExpr: string | undefined,
): "always_true" | "always_false" | "non_trivial" {
  const trimmed = (rawExpr ?? "").trim();
  if (!trimmed) return "non_trivial";
  try {
    let node: Expr = parse(trimmed, "expr");
    while (node.type === "cast") {
      const targetName = node.to.kind === undefined ? node.to.name.toLowerCase() : "";
      if (targetName !== "bool" && targetName !== "boolean") break;
      node = node.operand;
    }
    if (node.type === "boolean") {
      return node.value ? "always_true" : "always_false";
    }
    if (
      node.type === "binary"
      && node.op === "="
      && node.left.type === "integer"
      && node.right.type === "integer"
    ) {
      return node.left.value === node.right.value ? "always_true" : "always_false";
    }
    return "non_trivial";
  } catch {
    return "non_trivial";
  }
}
