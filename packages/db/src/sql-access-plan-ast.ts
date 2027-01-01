import {
  parseFirst,
  type Expr,
  type From,
  type OrderByStatement,
  type PGNode,
  type SelectFromStatement,
  type SelectStatement,
  type Statement,
  type WithStatementBinding,
} from "pgsql-ast-parser";
import { splitPostgreSqlStatements } from "./rls-sql-ast";

export interface SqlAccessPlanModelMeta {
  readonly modelName: string;
  readonly schema: string;
  readonly table: string;
  readonly columns: readonly string[];
  readonly arrayColumns?: readonly string[];
}

export interface SqlOrderByColumnAst {
  readonly column: string;
  readonly direction: "ASC" | "DESC";
  readonly line: number;
}

export interface SqlTableAccessPathAst {
  readonly modelName: string;
  readonly schema: string;
  readonly table: string;
  readonly sqlAlias: string;
  readonly isJoined: boolean;
  readonly joinEqColumns: readonly string[];
  readonly whereEqColumns: readonly string[];
  readonly whereRangeColumns: readonly string[];
  readonly groupByColumns?: readonly string[];
  readonly orderByColumns: readonly SqlOrderByColumnAst[];
  readonly hasDistinct?: boolean;
  readonly hasLimit: boolean;
  readonly line: number;
}

function matchDollarQuoteTag(sql: string, index: number): string | null {
  if (sql[index] !== "$") return null;
  let end = index + 1;
  if (end < sql.length && sql[end] === "$") return "$$";
  if (end >= sql.length || !/[A-Za-z_\x80-\xff]/u.test(sql[end]!)) return null;
  end += 1;
  while (end < sql.length && /[A-Za-z0-9_$\x80-\xff]/u.test(sql[end]!)) {
    if (sql[end] === "$") return sql.slice(index, end + 1);
    end += 1;
  }
  return null;
}

/**
 * Rewrites `.read.sql` `:paramName` host-bind placeholders into PostgreSQL `$1..$N`
 * positional parameters outside string literals, quoted identifiers, dollar-quoted
 * strings, and SQL comments while preserving exact line breaks.
 */
export function normalizeNamedSqlParametersForAst(sql: string): string {
  const paramIndexByName = new Map<string, number>();
  let nextIndex = 1;
  for (const m of sql.matchAll(/\$(\d+)\b/g)) {
    const n = Number(m[1]);
    if (Number.isSafeInteger(n) && n >= nextIndex) nextIndex = n + 1;
  }

  let out = "";
  let i = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i]!;
    const next = sql[i + 1];

    if (ch === "-" && next === "-") {
      const start = i;
      i += 2;
      while (i < len && sql[i] !== "\n") i += 1;
      out += sql.slice(start, i);
      continue;
    }
    if (ch === "/" && next === "*") {
      const start = i;
      let depth = 1;
      i += 2;
      while (i < len && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      out += sql.slice(start, i);
      continue;
    }
    if ((ch === "e" || ch === "E") && next === "'") {
      const start = i;
      i += 2;
      while (i < len) {
        if (sql[i] === "\\") { i += 2; continue; }
        if (sql[i] === "'" && sql[i + 1] === "'") { i += 2; continue; }
        if (sql[i] === "'") { i += 1; break; }
        i += 1;
      }
      out += sql.slice(start, i);
      continue;
    }
    if (ch === "'" || ch === "\"") {
      const quote = ch;
      const start = i;
      i += 1;
      while (i < len) {
        if (sql[i] === quote && sql[i + 1] === quote) { i += 2; continue; }
        if (sql[i] === quote) { i += 1; break; }
        i += 1;
      }
      out += sql.slice(start, i);
      continue;
    }
    if (ch === "$") {
      const tag = matchDollarQuoteTag(sql, i);
      if (tag) {
        const closeIdx = sql.indexOf(tag, i + tag.length);
        const body = closeIdx === -1 ? sql.slice(i + tag.length) : sql.slice(i + tag.length, closeIdx);
        out += `'${body.replace(/'/g, "''")}'`;
        i = closeIdx === -1 ? len : closeIdx + tag.length;
        continue;
      }
    }
    if (
      ch === ":"
      && next !== ":"
      && (i === 0 || !/[A-Za-z0-9_$:]/u.test(sql[i - 1]!))
      && next !== undefined
      && /[A-Za-z_]/u.test(next)
    ) {
      let end = i + 2;
      while (end < len && /[A-Za-z0-9_]/u.test(sql[end]!)) end += 1;
      const paramName = sql.slice(i + 1, end);
      let idx = paramIndexByName.get(paramName);
      if (idx === undefined) {
        idx = nextIndex++;
        paramIndexByName.set(paramName, idx);
      }
      out += `$${String(idx)}`;
      i = end;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

interface NormalizedModelInfo {
  readonly modelName: string;
  readonly schema: string;
  readonly table: string;
  readonly columns: ReadonlySet<string>;
  readonly arrayColumns: ReadonlySet<string>;
}

interface BoundSelectTableAcc {
  readonly model: NormalizedModelInfo;
  readonly alias: string;
  readonly isJoined: boolean;
  readonly declLine: number;
  predicateLine?: number;
  groupLine?: number;
  sortLine?: number;
  joinLine?: number;
  readonly joinEqColumns: string[];
  readonly whereEqColumns: string[];
  readonly whereRangeColumns: string[];
  readonly groupByColumns: string[];
  readonly orderByColumns: SqlOrderByColumnAst[];
}

function normIdent(raw: string | undefined): string {
  return (raw ?? "").trim().replace(/^"+|"+$/g, "");
}

function pushUnique(target: string[], value: string): void {
  if (!target.includes(value)) target.push(value);
}

function lineAtNode(sql: string, node: PGNode | undefined | null, baseLine: number): number {
  const offset = node?._location?.start;
  if (typeof offset !== "number" || offset <= 0) return baseLine;
  let line = baseLine;
  const limit = Math.min(offset, sql.length);
  for (let i = 0; i < limit; i += 1) {
    if (sql[i] === "\n") line += 1;
  }
  return line;
}

function unwrapCast(expr: Expr): Expr {
  let cur = expr;
  while (cur.type === "cast") cur = cur.operand;
  return cur;
}

function resolveColRef(
  rawExpr: Expr,
  bound: readonly BoundSelectTableAcc[],
  aliasMap: ReadonlyMap<string, number>,
  sql: string,
  baseLine: number,
): { readonly ti: number; readonly col: string; readonly array: boolean; readonly line: number } | undefined {
  const expr = unwrapCast(rawExpr);
  if (expr.type !== "ref" || expr.name === "*") return undefined;
  const col = normIdent(expr.name);
  if (!col) return undefined;
  const line = lineAtNode(sql, rawExpr, baseLine);

  if (expr.table) {
    const qual = normIdent(expr.table.name).toLowerCase();
    const ti = aliasMap.get(qual);
    if (ti === undefined) return undefined;
    const acc = bound[ti]!;
    if (!acc.model.columns.has(col)) return undefined;
    return { ti, col, array: acc.model.arrayColumns.has(col), line };
  }

  let matchedIdx: number | undefined;
  for (let idx = 0; idx < bound.length; idx += 1) {
    if (bound[idx]!.model.columns.has(col)) {
      if (matchedIdx !== undefined) return undefined;
      matchedIdx = idx;
    }
  }
  if (matchedIdx === undefined) return undefined;
  return { ti: matchedIdx, col, array: bound[matchedIdx]!.model.arrayColumns.has(col), line };
}

function exprReferencesLocalTable(
  expr: Expr,
  bound: readonly BoundSelectTableAcc[],
  aliasMap: ReadonlyMap<string, number>,
  outerAliases: ReadonlySet<string>,
): boolean {
  switch (expr.type) {
    case "ref": {
      if (expr.table) {
        const q = normIdent(expr.table.name).toLowerCase();
        if (aliasMap.has(q)) return true;
        if (outerAliases.has(q)) return false;
        return false;
      }
      const col = normIdent(expr.name);
      return bound.some((b) => b.model.columns.has(col));
    }
    case "cast":
    case "unary":
      return exprReferencesLocalTable(expr.operand, bound, aliasMap, outerAliases);
    case "binary":
      return (
        exprReferencesLocalTable(expr.left, bound, aliasMap, outerAliases)
        || exprReferencesLocalTable(expr.right, bound, aliasMap, outerAliases)
      );
    case "call":
      return expr.args.some((a) => exprReferencesLocalTable(a, bound, aliasMap, outerAliases));
    case "member":
      return exprReferencesLocalTable(expr.operand, bound, aliasMap, outerAliases);
    case "list":
    case "array":
      return expr.expressions.some((e) => exprReferencesLocalTable(e, bound, aliasMap, outerAliases));
    case "arrayIndex":
      return (
        exprReferencesLocalTable(expr.array, bound, aliasMap, outerAliases)
        || exprReferencesLocalTable(expr.index, bound, aliasMap, outerAliases)
      );
    case "extract":
      return exprReferencesLocalTable(expr.from, bound, aliasMap, outerAliases);
    default:
      return false;
  }
}

function isPrefixLikePattern(
  rawPattern: Expr,
  bound: readonly BoundSelectTableAcc[],
  aliasMap: ReadonlyMap<string, number>,
  outerAliases: ReadonlySet<string>,
): boolean {
  const pat = unwrapCast(rawPattern);
  if (pat.type === "string") {
    return pat.value.length > 0 && !pat.value.startsWith("%") && !pat.value.startsWith("_");
  }
  if (pat.type === "binary" && pat.op === "||") {
    const right = unwrapCast(pat.right);
    if (right.type === "string" && right.value === "%") {
      return !exprReferencesLocalTable(pat.left, bound, aliasMap, outerAliases);
    }
  }
  return false;
}

function tryParseSelectStatement(stmtSql: string): Statement | null {
  try {
    return parseFirst(stmtSql);
  } catch {
    const rewrittenAny = stmtSql.replace(/=\s*(?:ANY|SOME)\s*\(([^()]+)\)/gi, "= ($1)");
    if (rewrittenAny !== stmtSql) {
      try {
        return parseFirst(rewrittenAny);
      } catch {
        return null;
      }
    }
    return null;
  }
}

/**
 * Extracts per-table `(JOIN ON eq, WHERE eq, WHERE range, ORDER BY, LIMIT)` B-tree access
 * plans from PostgreSQL `SELECT` / `.read.sql` queries via `pgsql-ast-parser`.
 */
export function extractSqlSelectAccessPathsAst(input: {
  readonly sql: string;
  readonly models: readonly SqlAccessPlanModelMeta[];
  readonly baseLine?: number;
}): SqlTableAccessPathAst[] {
  if (!input.sql.trim() || input.models.length === 0) return [];
  const baseLine = input.baseLine ?? 1;
  const modelsByKey = new Map<string, NormalizedModelInfo>();
  for (const m of input.models) {
    const key = `${normIdent(m.schema || "public") || "public"}.${normIdent(m.table)}`.toLowerCase();
    modelsByKey.set(key, {
      modelName: m.modelName,
      schema: normIdent(m.schema || "public") || "public",
      table: normIdent(m.table),
      columns: new Set(m.columns.map(normIdent).filter(Boolean)),
      arrayColumns: new Set((m.arrayColumns ?? []).map(normIdent).filter(Boolean)),
    });
  }

  const normalizedSql = normalizeNamedSqlParametersForAst(input.sql);
  const out: SqlTableAccessPathAst[] = [];

  const walkNestedSubqueries = (
    expr: Expr | undefined | null,
    cteNames: ReadonlySet<string>,
    activeAliases: ReadonlySet<string>,
  ): void => {
    if (!expr) return;
    switch (expr.type) {
      case "select":
      case "union":
      case "union all":
      case "values":
      case "with":
      case "with recursive":
        walkSelectBinding(expr, cteNames, activeAliases);
        return;
      case "array select":
        walkSelectBinding(expr.select, cteNames, activeAliases);
        return;
      case "binary":
        walkNestedSubqueries(expr.left, cteNames, activeAliases);
        walkNestedSubqueries(expr.right, cteNames, activeAliases);
        return;
      case "unary":
      case "cast":
      case "member":
        walkNestedSubqueries(expr.operand, cteNames, activeAliases);
        return;
      case "call":
        for (const a of expr.args) walkNestedSubqueries(a, cteNames, activeAliases);
        return;
      case "list":
      case "array":
        for (const e of expr.expressions) walkNestedSubqueries(e, cteNames, activeAliases);
        return;
      case "ternary":
        walkNestedSubqueries(expr.value, cteNames, activeAliases);
        walkNestedSubqueries(expr.lo, cteNames, activeAliases);
        walkNestedSubqueries(expr.hi, cteNames, activeAliases);
        return;
      case "case":
        walkNestedSubqueries(expr.value, cteNames, activeAliases);
        for (const w of expr.whens) {
          walkNestedSubqueries(w.when, cteNames, activeAliases);
          walkNestedSubqueries(w.value, cteNames, activeAliases);
        }
        walkNestedSubqueries(expr.else, cteNames, activeAliases);
        return;
      default:
        return;
    }
  };

  const collectSelectFrom = (
    stmt: SelectFromStatement,
    cteNames: ReadonlySet<string>,
    outerAliases: ReadonlySet<string>,
  ): void => {
    const bound: BoundSelectTableAcc[] = [];
    const aliasMap = new Map<string, number>();
    const joinConditions: Array<{ readonly joinedIdx: number; readonly fromItem: From }> = [];

    for (const [rawIdx, fromItem] of (stmt.from ?? []).entries()) {
      if (fromItem.type === "statement") {
        walkSelectBinding(fromItem.statement, cteNames, outerAliases);
        continue;
      }
      if (fromItem.type !== "table") continue;
      const rawTable = normIdent(fromItem.name.name);
      const rawSchema = fromItem.name.schema ? normIdent(fromItem.name.schema) : undefined;
      if (!rawSchema && cteNames.has(rawTable.toLowerCase())) continue;

      const lookupKey = `${rawSchema ?? "public"}.${rawTable}`.toLowerCase();
      const model = modelsByKey.get(lookupKey);
      if (!model) continue;

      const alias = normIdent(fromItem.name.alias) || model.table;
      const isJoined = rawIdx > 0 || Boolean(fromItem.join);
      const bIdx = bound.length;
      bound.push({
        model,
        alias,
        isJoined,
        declLine: lineAtNode(normalizedSql, fromItem, baseLine),
        joinEqColumns: [],
        whereEqColumns: [],
        whereRangeColumns: [],
        groupByColumns: [],
        orderByColumns: [],
      });
      aliasMap.set(alias.toLowerCase(), bIdx);
      if (!aliasMap.has(model.table.toLowerCase())) {
        aliasMap.set(model.table.toLowerCase(), bIdx);
      }
      if (fromItem.join) {
        joinConditions.push({ joinedIdx: bIdx, fromItem });
      }
    }

    const combinedAliases = new Set<string>(outerAliases);
    for (const k of aliasMap.keys()) combinedAliases.add(k);

    const isValOp = (e: Expr): boolean => {
      const u = unwrapCast(e);
      if (u.type === "null" || u.type === "select" || u.type === "union" || u.type === "union all" || u.type === "with" || u.type === "with recursive") {
        return false;
      }
      return !exprReferencesLocalTable(u, bound, aliasMap, outerAliases);
    };

    const walkConjunct = (expr: Expr, joinTargetIdx?: number): void => {
      if (expr.type === "binary") {
        const opUpper = expr.op.toUpperCase();
        if (opUpper === "AND") {
          walkConjunct(expr.left, joinTargetIdx);
          walkConjunct(expr.right, joinTargetIdx);
          return;
        }
        const leftU = unwrapCast(expr.left);
        const rightU = unwrapCast(expr.right);
        if (leftU.type === "null" || rightU.type === "null") return;

        const lc = resolveColRef(expr.left, bound, aliasMap, normalizedSql, baseLine);
        const rc = resolveColRef(expr.right, bound, aliasMap, normalizedSql, baseLine);

        if (opUpper === "=") {
          if (joinTargetIdx !== undefined) {
            if (lc && lc.ti === joinTargetIdx && !lc.array && (rc?.ti !== joinTargetIdx)) {
              bound[joinTargetIdx]!.joinLine ??= lc.line;
              pushUnique(bound[joinTargetIdx]!.joinEqColumns, lc.col);
            } else if (rc && rc.ti === joinTargetIdx && !rc.array && (lc?.ti !== joinTargetIdx)) {
              bound[joinTargetIdx]!.joinLine ??= rc.line;
              pushUnique(bound[joinTargetIdx]!.joinEqColumns, rc.col);
            }
          } else if (lc && !lc.array && isValOp(expr.right)) {
            bound[lc.ti]!.predicateLine ??= lc.line;
            pushUnique(bound[lc.ti]!.whereEqColumns, lc.col);
          } else if (rc && !rc.array && isValOp(expr.left)) {
            bound[rc.ti]!.predicateLine ??= rc.line;
            pushUnique(bound[rc.ti]!.whereEqColumns, rc.col);
          } else if (lc && rc && lc.ti !== rc.ti) {
            const target = rc.ti > lc.ti ? rc : lc;
            if (!target.array) {
              bound[target.ti]!.joinLine ??= target.line;
              pushUnique(bound[target.ti]!.joinEqColumns, target.col);
            }
          }
          return;
        }

        if (joinTargetIdx === undefined && opUpper === "IN") {
          if (lc && !lc.array && isValOp(expr.right)) {
            bound[lc.ti]!.predicateLine ??= lc.line;
            pushUnique(bound[lc.ti]!.whereEqColumns, lc.col);
          }
          return;
        }

        if (joinTargetIdx === undefined && (opUpper === "<" || opUpper === "<=" || opUpper === ">" || opUpper === ">=")) {
          if (lc && !lc.array && isValOp(expr.right)) {
            bound[lc.ti]!.predicateLine ??= lc.line;
            pushUnique(bound[lc.ti]!.whereRangeColumns, lc.col);
          } else if (rc && !rc.array && isValOp(expr.left)) {
            bound[rc.ti]!.predicateLine ??= rc.line;
            pushUnique(bound[rc.ti]!.whereRangeColumns, rc.col);
          }
          return;
        }

        if (joinTargetIdx === undefined && (opUpper === "LIKE" || opUpper === "~~")) {
          if (lc && !lc.array && isPrefixLikePattern(expr.right, bound, aliasMap, outerAliases)) {
            bound[lc.ti]!.predicateLine ??= lc.line;
            pushUnique(bound[lc.ti]!.whereRangeColumns, lc.col);
          }
          return;
        }
        return;
      }

      if (joinTargetIdx === undefined && expr.type === "ternary" && expr.op === "BETWEEN") {
        const vc = resolveColRef(expr.value, bound, aliasMap, normalizedSql, baseLine);
        if (vc && !vc.array && isValOp(expr.lo) && isValOp(expr.hi)) {
          bound[vc.ti]!.predicateLine ??= vc.line;
          pushUnique(bound[vc.ti]!.whereRangeColumns, vc.col);
        }
      }
    };

    for (const jc of joinConditions) {
      if (jc.fromItem.join?.on) {
        walkConjunct(jc.fromItem.join.on, jc.joinedIdx);
        walkNestedSubqueries(jc.fromItem.join.on, cteNames, combinedAliases);
      }
      for (const u of jc.fromItem.join?.using ?? []) {
        const col = normIdent(u.name);
        const acc = bound[jc.joinedIdx]!;
        if (acc.model.columns.has(col) && !acc.model.arrayColumns.has(col)) {
          acc.joinLine ??= lineAtNode(normalizedSql, u, acc.declLine);
          pushUnique(acc.joinEqColumns, col);
        }
      }
    }

    if (stmt.where) {
      walkConjunct(stmt.where);
      walkNestedSubqueries(stmt.where, cteNames, combinedAliases);
    }
    for (const col of stmt.columns ?? []) {
      walkNestedSubqueries(col.expr, cteNames, combinedAliases);
    }
    if (stmt.having) {
      walkNestedSubqueries(stmt.having, cteNames, combinedAliases);
    }

    for (const gb of stmt.groupBy ?? []) {
      const resolved = resolveColRef(gb, bound, aliasMap, normalizedSql, baseLine);
      if (resolved && !resolved.array) {
        bound[resolved.ti]!.groupLine ??= resolved.line;
        pushUnique(bound[resolved.ti]!.groupByColumns, resolved.col);
      }
    }

    const isDistinct = stmt.distinct === "distinct";
    if (isDistinct && (stmt.groupBy ?? []).length === 0 && (stmt.columns ?? []).length >= 1 && (stmt.columns ?? []).length <= 3) {
      const distinctCols = (stmt.columns ?? []).map((c) => resolveColRef(c.expr, bound, aliasMap, normalizedSql, baseLine));
      const firstTi = distinctCols[0]?.ti;
      if (firstTi !== undefined && distinctCols.every((d) => d !== undefined && d.ti === firstTi && !d.array)) {
        for (const d of distinctCols) {
          bound[firstTi]!.groupLine ??= d!.line;
          pushUnique(bound[firstTi]!.groupByColumns, d!.col);
        }
      }
    }

    const orderItems: readonly OrderByStatement[] = stmt.orderBy ?? [];
    if (orderItems.length > 0 && bound.length > 0) {
      const resolvedOrders = orderItems.map((ob) => ({
        resolved: resolveColRef(ob.by, bound, aliasMap, normalizedSql, baseLine),
        direction: (ob.order?.toUpperCase() === "DESC" ? "DESC" : "ASC") as "ASC" | "DESC",
        line: lineAtNode(normalizedSql, ob, baseLine),
      }));
      const firstTi = resolvedOrders[0]?.resolved?.ti;
      if (
        firstTi !== undefined
        && resolvedOrders.every((item) => item.resolved !== undefined && item.resolved.ti === firstTi && !item.resolved.array)
      ) {
        const targetAcc = bound[firstTi]!;
        for (const item of resolvedOrders) {
          const col = item.resolved!.col;
          if (!targetAcc.orderByColumns.some((existing) => existing.column === col)) {
            targetAcc.sortLine ??= item.line;
            targetAcc.orderByColumns.push({
              column: col,
              direction: item.direction,
              line: item.line,
            });
          }
        }
      }
    }

    const hasLimit = Boolean(stmt.limit?.limit);
    for (const acc of bound) {
      if (
        acc.joinEqColumns.length === 0
        && acc.whereEqColumns.length === 0
        && acc.whereRangeColumns.length === 0
        && acc.groupByColumns.length === 0
        && acc.orderByColumns.length === 0
      ) {
        continue;
      }
      out.push({
        modelName: acc.model.modelName,
        schema: acc.model.schema,
        table: acc.model.table,
        sqlAlias: acc.alias,
        isJoined: acc.isJoined,
        joinEqColumns: acc.joinEqColumns,
        whereEqColumns: acc.whereEqColumns,
        whereRangeColumns: acc.whereRangeColumns,
        ...(acc.groupByColumns.length > 0 ? { groupByColumns: acc.groupByColumns } : {}),
        orderByColumns: acc.orderByColumns,
        ...(isDistinct && !acc.isJoined ? { hasDistinct: true } : {}),
        hasLimit,
        line: acc.groupLine ?? acc.predicateLine ?? acc.sortLine ?? acc.joinLine ?? acc.declLine,
      });
    }
  };

  const walkSelectBinding = (
    stmt: SelectStatement | WithStatementBinding,
    cteNames: ReadonlySet<string>,
    outerAliases: ReadonlySet<string>,
  ): void => {
    if (stmt.type === "select") {
      collectSelectFrom(stmt, cteNames, outerAliases);
    } else if (stmt.type === "union" || stmt.type === "union all") {
      walkSelectBinding(stmt.left, cteNames, outerAliases);
      walkSelectBinding(stmt.right, cteNames, outerAliases);
    } else if (stmt.type === "with") {
      const nextCtes = new Set(cteNames);
      for (const b of stmt.bind) {
        walkSelectBinding(b.statement, nextCtes, outerAliases);
        nextCtes.add(normIdent(b.alias.name).toLowerCase());
      }
      walkSelectBinding(stmt.in, nextCtes, outerAliases);
    } else if (stmt.type === "with recursive") {
      const nextCtes = new Set(cteNames);
      nextCtes.add(normIdent(stmt.alias.name).toLowerCase());
      walkSelectBinding(stmt.bind, nextCtes, outerAliases);
      walkSelectBinding(stmt.in, nextCtes, outerAliases);
    }
  };

  for (const stmtSql of splitPostgreSqlStatements(normalizedSql)) {
    const parsed = tryParseSelectStatement(stmtSql);
    if (!parsed) continue;
    if (
      parsed.type === "select"
      || parsed.type === "union"
      || parsed.type === "union all"
      || parsed.type === "with"
      || parsed.type === "with recursive"
    ) {
      walkSelectBinding(parsed, new Set(), new Set());
    }
  }

  return out;
}
