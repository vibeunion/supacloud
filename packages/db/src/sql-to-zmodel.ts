/**
 * Offline PostgreSQL forward-migration SQL -> ZModel (`zenstack/schema.zmodel`)
 * and composite SQL policy (`db/policies/*.sql`) reverse generator (`adopt-sql`).
 *
 * Enables brownfield Supabase / PostgreSQL repositories to adopt SupaCloud's
 * declarative ZModel full-stack toolchain 100% offline without requiring a live
 * Management API connection.
 */

import type {
  A_Const,
  A_Expr,
  AlterTableCmd,
  ColumnDef,
  Constraint,
  CreatePolicyStmt,
  IndexElem,
  Node,
  TypeName,
} from "libpg-query";

export interface SqlMigrationInputFile {
  readonly name: string;
  readonly sql: string;
}

export interface AdoptSqlToZModelOptions {
  readonly datasourceUrlEnv?: string;
  readonly defaultSchema?: string;
}

export interface AdoptedZModelModelSummary {
  readonly modelName: string;
  readonly schema: string;
  readonly table: string;
  readonly fieldCount: number;
  readonly translatedPolicies: number;
  readonly customSqlPolicies: number;
}

export interface AdoptedZModelResult {
  readonly zmodel: string;
  /** Map of relative policy file path (e.g. `db/policies/orders.sql`) -> raw CREATE POLICY SQL. */
  readonly customPolicyFiles: Readonly<Record<string, string>>;
  readonly models: readonly AdoptedZModelModelSummary[];
  readonly enums: readonly string[];
  readonly warnings: readonly string[];
}

type InternalDefaultVal =
  | { readonly kind: "now" }
  | { readonly kind: "uuid" }
  | { readonly kind: "bool"; readonly value: boolean }
  | { readonly kind: "number"; readonly raw: string }
  | { readonly kind: "string"; readonly value: string };

interface InternalColumnDef {
  name: string;
  pgType: string;
  array: boolean;
  nullable: boolean;
  defaultVal?: InternalDefaultVal;
  isPrimaryKey: boolean;
  isUnique: boolean;
}

interface InternalFkDef {
  readonly columns: readonly string[];
  readonly refSchema: string;
  readonly refTable: string;
  readonly refColumns: readonly string[];
}

interface InternalIndexDef {
  readonly name?: string;
  readonly accessMethod: string;
  readonly columns: readonly string[];
}

interface InternalPolicyDef {
  readonly name: string;
  readonly command: "select" | "insert" | "update" | "delete" | "all";
  readonly roles: readonly string[];
  readonly permissive: boolean;
  readonly qualNode?: Node;
  readonly checkNode?: Node;
  readonly rawSql: string;
}

interface InternalTableDef {
  readonly schema: string;
  readonly table: string;
  readonly columns: Map<string, InternalColumnDef>;
  primaryKeyColumns: string[];
  uniqueColumnGroups: string[][];
  indexes: InternalIndexDef[];
  foreignKeys: InternalFkDef[];
  readonly policies: Map<string, InternalPolicyDef>;
}

const IGNORED_SYSTEM_SCHEMAS = new Set([
  "auth",
  "storage",
  "realtime",
  "supabase_migrations",
  "supacloud_commands",
  "pgmq",
  "extensions",
  "graphql",
  "graphql_public",
  "vault",
]);

const IGNORED_PUBLIC_TABLES = new Set([
  "supacloud_audit_logs",
  "supacloud_outbox_events",
  "schema_migrations",
]);

function unquoteIdent(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replaceAll('""', '"');
  }
  return trimmed.toLowerCase();
}

function pascalCase(raw: string): string {
  const cleaned = raw
    .replace(/[^A-Za-z0-9]+/g, " ")
    .trim();
  if (!cleaned) return "ModelItem";
  return cleaned
    .split(/\s+/)
    .map((part) => part[0]!.toUpperCase() + part.slice(1).toLowerCase())
    .join("");
}

function singularizeWord(word: string): string {
  const lower = word.toLowerCase();
  if (lower.endsWith("ies") && word.length > 3) {
    return `${word.slice(0, -3)}y`;
  }
  if (/(?:sses|xes|zes|ches|shes|tuses)$/i.test(lower) && word.length > 4) {
    return word.slice(0, -2);
  }
  if (lower.endsWith("s") && !lower.endsWith("ss") && !lower.endsWith("us") && !lower.endsWith("is") && word.length > 2) {
    return word.slice(0, -1);
  }
  return word;
}

function tableToModelName(table: string): string {
  const parts = table.split(/[_\s-]+/).filter(Boolean);
  if (parts.length === 0) return "RecordItem";
  const last = parts[parts.length - 1]!;
  const stem = [...parts.slice(0, -1), singularizeWord(last)];
  const candidate = stem.map((p) => p[0]!.toUpperCase() + p.slice(1).toLowerCase()).join("");
  return /^[A-Za-z]/.test(candidate) ? candidate : `Model${candidate}`;
}

function columnToFieldName(column: string): string {
  const parts = column.split(/_+/).filter(Boolean);
  if (parts.length === 0) return "field";
  const first = parts[0]!.toLowerCase();
  const rest = parts.slice(1).map((p) => p[0]!.toUpperCase() + p.slice(1).toLowerCase());
  const joined = [first, ...rest].join("");
  return /^[A-Za-z_]/.test(joined) ? joined : `f_${joined}`;
}

function extractStringNode(node: Node | undefined): string | null {
  if (!node || !("String" in node)) return null;
  return typeof node.String?.sval === "string" ? node.String.sval : null;
}

function extractNameList(nodes: readonly Node[] | undefined): string[] {
  const out: string[] = [];
  for (const node of nodes ?? []) {
    const val = extractStringNode(node);
    if (val !== null && val.length > 0) out.push(val);
  }
  return out;
}

function roleNameFromNode(node: Node): string {
  if ("RoleSpec" in node && node.RoleSpec) {
    if (node.RoleSpec.roletype === "ROLESPEC_PUBLIC") return "public";
    return node.RoleSpec.rolename ?? "public";
  }
  const str = extractStringNode(node);
  return str ?? "public";
}

function stripLeadingSqlTrivia(sql: string): string {
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i]!;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "-" && sql[i + 1] === "-") {
      i += 2;
      while (i < sql.length && sql[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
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
      continue;
    }
    break;
  }
  return sql.slice(i);
}

function extractRawStatementSql(buf: Buffer, stmtLocation?: number, stmtLen?: number): string {
  const start = stmtLocation ?? 0;
  const slice = stmtLen !== undefined && stmtLen > 0
    ? buf.subarray(start, start + stmtLen).toString("utf8")
    : buf.subarray(start).toString("utf8");
  const withoutTrivia = stripLeadingSqlTrivia(slice).replace(/;\s*$/, "").trim();
  return `${withoutTrivia};`;
}

function unwrapTypeCasts(node: Node | undefined): Node | undefined {
  let cur = node;
  while (cur && "TypeCast" in cur && cur.TypeCast?.arg) {
    cur = cur.TypeCast.arg;
  }
  return cur;
}

function extractPgTypeFromTypeName(typeName: TypeName | undefined): { pgType: string; array: boolean } {
  const rawNames = extractNameList(typeName?.names);
  const names = rawNames.length >= 2 && rawNames[0]!.toLowerCase() === "pg_catalog"
    ? rawNames.slice(1)
    : rawNames;
  let base = names[names.length - 1] ?? "text";
  let array = (typeName?.arrayBounds?.length ?? 0) > 0;
  if (!array && /^_[A-Za-z_][A-Za-z0-9_]*$/.test(base) && base.length > 1) {
    array = true;
    base = base.slice(1);
  }
  return { pgType: base, array };
}

function mapPgTypeToZModel(
  rawPgType: string,
  enumNameMap: ReadonlyMap<string, string>,
): { zType: string; isEnum: boolean; array: boolean } {
  let cleaned = rawPgType.trim();
  let array = false;
  if (cleaned.endsWith("[]")) {
    array = true;
    cleaned = cleaned.slice(0, -2).trim();
  } else if (/^_([A-Za-z_][A-Za-z0-9_]*)$/.test(cleaned)) {
    array = true;
    cleaned = cleaned.slice(1);
  }
  const unquoted = cleaned.includes(".")
    ? unquoteIdent(cleaned.split(".").at(-1)!)
    : unquoteIdent(cleaned.replace(/\([^)]*\)/g, "").trim());
  const enumZName = enumNameMap.get(unquoted.toLowerCase());
  if (enumZName) {
    return { zType: enumZName, isEnum: true, array };
  }

  const lower = unquoted.toLowerCase();
  if (["int", "integer", "int4", "int2", "smallint", "serial", "serial2", "serial4", "smallserial"].includes(lower)) {
    return { zType: "Int", isEnum: false, array };
  }
  if (["bigint", "int8", "bigserial", "serial8"].includes(lower)) {
    return { zType: "BigInt", isEnum: false, array };
  }
  if (["real", "float4", "float8", "double precision", "numeric", "decimal", "float", "money"].includes(lower)) {
    return { zType: "Float", isEnum: false, array };
  }
  if (["bool", "boolean"].includes(lower)) {
    return { zType: "Boolean", isEnum: false, array };
  }
  if (lower.startsWith("timestamp") || lower === "date" || lower === "timestamptz") {
    return { zType: "DateTime", isEnum: false, array };
  }
  if (lower === "json" || lower === "jsonb") {
    return { zType: "Json", isEnum: false, array };
  }
  return { zType: "String", isEnum: false, array };
}

function extractConstFromAst(aConst: A_Const): InternalDefaultVal | undefined {
  if (aConst.isnull) return undefined;
  if (aConst.boolval !== undefined) {
    return { kind: "bool", value: aConst.boolval.boolval ?? false };
  }
  if (aConst.ival !== undefined) {
    return { kind: "number", raw: String(aConst.ival.ival ?? 0) };
  }
  if (aConst.fval !== undefined) {
    return { kind: "number", raw: aConst.fval.fval ?? "0" };
  }
  if (aConst.sval !== undefined) {
    return { kind: "string", value: aConst.sval.sval ?? "" };
  }
  return undefined;
}

function extractDefaultValFromAst(rawNode: Node | undefined): InternalDefaultVal | undefined {
  const cur = unwrapTypeCasts(rawNode);
  if (!cur) return undefined;

  if ("A_Const" in cur && cur.A_Const) {
    return extractConstFromAst(cur.A_Const);
  }

  if ("A_Expr" in cur && cur.A_Expr) {
    const expr: A_Expr = cur.A_Expr;
    const ops = extractNameList(expr.name);
    if (!expr.lexpr && ops.length === 1 && (ops[0] === "-" || ops[0] === "+")) {
      const inner = extractDefaultValFromAst(expr.rexpr);
      if (inner?.kind === "number") {
        const raw = ops[0] === "-" && !inner.raw.startsWith("-") ? `-${inner.raw}` : inner.raw;
        return { kind: "number", raw };
      }
    }
    return undefined;
  }

  if ("FuncCall" in cur && cur.FuncCall) {
    const fc = cur.FuncCall;
    if ((fc.args ?? []).length === 0) {
      const names = extractNameList(fc.funcname);
      const fn = names[names.length - 1]?.toLowerCase();
      if (fn === "now" || fn === "transaction_timestamp" || fn === "statement_timestamp" || fn === "clock_timestamp") {
        return { kind: "now" };
      }
      if (fn === "gen_random_uuid" || fn === "uuid_generate_v4") {
        return { kind: "uuid" };
      }
    }
    return undefined;
  }

  if ("SQLValueFunction" in cur && cur.SQLValueFunction) {
    const op = cur.SQLValueFunction.op;
    if (
      op === "SVFOP_CURRENT_TIMESTAMP"
      || op === "SVFOP_CURRENT_TIMESTAMP_N"
      || op === "SVFOP_CURRENT_DATE"
      || op === "SVFOP_LOCALTIMESTAMP"
      || op === "SVFOP_LOCALTIMESTAMP_N"
    ) {
      return { kind: "now" };
    }
  }

  return undefined;
}

function translateDefaultAttr(
  defaultVal: InternalDefaultVal | undefined,
  zType: string,
  isEnum: boolean,
  isArray: boolean,
): string | null {
  if (!defaultVal || isArray) return null;
  if (defaultVal.kind === "now" && zType === "DateTime") {
    return "@default(now())";
  }
  if (defaultVal.kind === "uuid" && zType === "String") {
    return "@default(uuid())";
  }
  if (defaultVal.kind === "bool" && zType === "Boolean") {
    return `@default(${defaultVal.value ? "true" : "false"})`;
  }
  if (defaultVal.kind === "number" && (zType === "Int" || zType === "Float" || zType === "BigInt")) {
    return `@default(${defaultVal.raw})`;
  }
  if (defaultVal.kind === "string") {
    if (isEnum && /^[A-Za-z_][A-Za-z0-9_]*$/.test(defaultVal.value)) {
      return `@default(${defaultVal.value})`;
    }
    if (zType === "String") {
      return `@default(${JSON.stringify(defaultVal.value)})`;
    }
  }
  return null;
}

function addUniqueGroupIfAbsent(groups: string[][], cols: readonly string[]): void {
  if (cols.length < 2) return;
  const sig = cols.join("\0");
  if (!groups.some((g) => g.join("\0") === sig)) {
    groups.push([...cols]);
  }
}

function addIndexIfAbsent(indexes: InternalIndexDef[], candidate: InternalIndexDef): void {
  if (candidate.columns.length === 0) return;
  const sig = `${candidate.accessMethod}:${candidate.columns.join("\0")}`;
  if (!indexes.some((idx) => `${idx.accessMethod}:${idx.columns.join("\0")}` === sig)) {
    indexes.push(candidate);
  }
}

function parseColumnDefAst(
  colDef: ColumnDef,
  defaultSchema: string,
): {
  readonly col: InternalColumnDef;
  readonly inlineFks: readonly InternalFkDef[];
} | null {
  const name = colDef.colname;
  if (!name) return null;

  if (colDef.generated) {
    return null;
  }

  let isPk = false;
  let isUnique = false;
  let hasNotNull = false;
  let hasExplicitNull = false;
  let isIdentity = Boolean(colDef.identity);
  let defaultVal = extractDefaultValFromAst(colDef.raw_default);
  const inlineFks: InternalFkDef[] = [];

  for (const cNode of colDef.constraints ?? []) {
    if (!("Constraint" in cNode) || !cNode.Constraint) continue;
    const c: Constraint = cNode.Constraint;
    if (c.contype === "CONSTR_GENERATED") {
      return null;
    }
    if (c.contype === "CONSTR_PRIMARY") {
      isPk = true;
    } else if (c.contype === "CONSTR_UNIQUE") {
      isUnique = true;
    } else if (c.contype === "CONSTR_NOTNULL") {
      hasNotNull = true;
    } else if (c.contype === "CONSTR_NULL") {
      hasExplicitNull = true;
    } else if (c.contype === "CONSTR_IDENTITY") {
      isIdentity = true;
    } else if (c.contype === "CONSTR_DEFAULT") {
      const parsedDefault = extractDefaultValFromAst(c.raw_expr);
      if (parsedDefault !== undefined) {
        defaultVal = parsedDefault;
      }
    } else if (c.contype === "CONSTR_FOREIGN" && c.pktable?.relname) {
      const pkAttrs = extractNameList(c.pk_attrs);
      inlineFks.push({
        columns: [name],
        refSchema: c.pktable.schemaname || defaultSchema,
        refTable: c.pktable.relname,
        refColumns: pkAttrs.length > 0 ? pkAttrs : ["id"],
      });
    }
  }

  const { pgType, array } = extractPgTypeFromTypeName(colDef.typeName);
  const isSerial = /^(?:serial|serial2|serial4|serial8|smallserial|bigserial)$/i.test(pgType);
  const isNotNull =
    isPk
    || isIdentity
    || isSerial
    || Boolean(colDef.is_not_null)
    || (hasNotNull && !hasExplicitNull);

  return {
    col: {
      name,
      pgType,
      array,
      nullable: !isNotNull,
      ...(defaultVal !== undefined ? { defaultVal } : {}),
      isPrimaryKey: isPk,
      isUnique,
    },
    inlineFks,
  };
}

function applyTableConstraintAst(
  tableDef: InternalTableDef,
  c: Constraint,
  defaultSchema: string,
): void {
  if (c.contype === "CONSTR_PRIMARY") {
    const pkCols = extractNameList(c.keys);
    if (pkCols.length > 0) {
      tableDef.primaryKeyColumns = pkCols;
      for (const pkc of pkCols) {
        const colObj = tableDef.columns.get(pkc);
        if (colObj) {
          colObj.isPrimaryKey = true;
          colObj.nullable = false;
        }
      }
    }
    return;
  }

  if (c.contype === "CONSTR_UNIQUE") {
    const uqCols = extractNameList(c.keys);
    if (uqCols.length === 1) {
      const colObj = tableDef.columns.get(uqCols[0]!);
      if (colObj) colObj.isUnique = true;
    } else if (uqCols.length > 1) {
      addUniqueGroupIfAbsent(tableDef.uniqueColumnGroups, uqCols);
    }
    return;
  }

  if (c.contype === "CONSTR_FOREIGN" && c.pktable?.relname) {
    const fkCols = extractNameList(c.fk_attrs);
    if (fkCols.length > 0) {
      const pkCols = extractNameList(c.pk_attrs);
      tableDef.foreignKeys.push({
        columns: fkCols,
        refSchema: c.pktable.schemaname || defaultSchema,
        refTable: c.pktable.relname,
        refColumns: pkCols.length > 0 ? pkCols : ["id"],
      });
    }
  }
}

function unwrapScalarInitPlanExpr(rawNode: Node | undefined): Node | undefined {
  let cur = unwrapTypeCasts(rawNode);
  while (
    cur
    && "SubLink" in cur
    && cur.SubLink?.subLinkType === "EXPR_SUBLINK"
    && cur.SubLink.subselect
    && "SelectStmt" in cur.SubLink.subselect
    && cur.SubLink.subselect.SelectStmt
  ) {
    const sel = cur.SubLink.subselect.SelectStmt;
    if (
      (sel.fromClause && sel.fromClause.length > 0)
      || sel.whereClause
      || (sel.groupClause && sel.groupClause.length > 0)
      || sel.havingClause
      || sel.withClause
      || sel.larg
      || sel.rarg
      || !sel.targetList
      || sel.targetList.length !== 1
    ) {
      break;
    }
    const target = sel.targetList[0]!;
    if (!("ResTarget" in target) || !target.ResTarget?.val) {
      break;
    }
    cur = unwrapTypeCasts(target.ResTarget.val);
  }
  return cur;
}

function isAuthFuncCall(node: Node | undefined, fnName: "jwt" | "uid"): boolean {
  if (!node || !("FuncCall" in node) || !node.FuncCall) return false;
  if ((node.FuncCall.args ?? []).length !== 0) return false;
  const parts = extractNameList(node.FuncCall.funcname).map((p) => p.toLowerCase());
  return parts.length === 2 && parts[0] === "auth" && parts[1] === fnName;
}

function collectPolicyConjunctsAst(node: Node): Node[] | null {
  const cur = unwrapTypeCasts(node);
  if (!cur) return null;
  if ("BoolExpr" in cur && cur.BoolExpr) {
    if (cur.BoolExpr.boolop !== "AND_EXPR") {
      return null;
    }
    const out: Node[] = [];
    for (const arg of cur.BoolExpr.args ?? []) {
      const sub = collectPolicyConjunctsAst(arg);
      if (!sub) return null;
      out.push(...sub);
    }
    return out;
  }
  return [cur];
}

type PolicyAtomOperand =
  | { readonly kind: "col"; readonly field: string }
  | { readonly kind: "auth"; readonly claim: string }
  | { readonly kind: "lit"; readonly literal: string };

function parsePolicyEqOperandAst(
  rawSide: Node | undefined,
  tableName: string,
  colToField: ReadonlyMap<string, string>,
  authClaimsUsed: Set<string>,
): PolicyAtomOperand | null {
  const node = unwrapScalarInitPlanExpr(rawSide);
  if (!node) return null;

  if (isAuthFuncCall(node, "uid")) {
    authClaimsUsed.add("id");
    return { kind: "auth", claim: "id" };
  }

  if ("A_Expr" in node && node.A_Expr && node.A_Expr.kind === "AEXPR_OP") {
    const ops = extractNameList(node.A_Expr.name);
    if (ops.length === 1 && ops[0] === "->>") {
      const lhs = unwrapScalarInitPlanExpr(node.A_Expr.lexpr);
      const rhs = unwrapScalarInitPlanExpr(node.A_Expr.rexpr);
      if (isAuthFuncCall(lhs, "jwt") && rhs && "A_Const" in rhs && rhs.A_Const?.sval?.sval) {
        const rawClaim = rhs.A_Const.sval.sval;
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(rawClaim)) {
          const normClaim = rawClaim === "sub" ? "id" : rawClaim === "tenant_id" ? "tenantId" : rawClaim;
          authClaimsUsed.add(normClaim);
          return { kind: "auth", claim: normClaim };
        }
      }
    }
    if (!node.A_Expr.lexpr && ops.length === 1 && ops[0] === "-") {
      const inner = unwrapScalarInitPlanExpr(node.A_Expr.rexpr);
      if (inner && "A_Const" in inner && inner.A_Const) {
        const c = extractConstFromAst(inner.A_Const);
        if (c?.kind === "number") {
          return { kind: "lit", literal: c.raw.startsWith("-") ? c.raw : `-${c.raw}` };
        }
      }
    }
    return null;
  }

  if ("A_Const" in node && node.A_Const) {
    const c = extractConstFromAst(node.A_Const);
    if (!c) return null;
    if (c.kind === "bool") return { kind: "lit", literal: c.value ? "true" : "false" };
    if (c.kind === "number") return { kind: "lit", literal: c.raw };
    if (c.kind === "string") return { kind: "lit", literal: JSON.stringify(c.value) };
    return null;
  }

  if ("ColumnRef" in node && node.ColumnRef) {
    const fields = extractNameList(node.ColumnRef.fields);
    if (fields.length === 1 || (fields.length === 2 && fields[0] === tableName)) {
      const col = fields[fields.length - 1]!;
      const mappedField = colToField.get(col);
      if (mappedField) {
        return { kind: "col", field: mappedField };
      }
    }
  }

  return null;
}

function translatePolicyConjunctAst(
  rawAtom: Node,
  tableName: string,
  colToField: ReadonlyMap<string, string>,
  authClaimsUsed: Set<string>,
): { readonly expr: string; readonly requiresAuth: boolean } | null {
  const atom = unwrapScalarInitPlanExpr(rawAtom);
  if (!atom) return null;

  if ("A_Const" in atom && atom.A_Const?.boolval?.boolval === true) {
    return { expr: "true", requiresAuth: false };
  }

  if ("NullTest" in atom && atom.NullTest?.nulltesttype === "IS_NOT_NULL") {
    const target = unwrapScalarInitPlanExpr(atom.NullTest.arg);
    if (isAuthFuncCall(target, "jwt") || isAuthFuncCall(target, "uid")) {
      return { expr: "auth() != null", requiresAuth: true };
    }
    return null;
  }

  if ("A_Expr" in atom && atom.A_Expr && atom.A_Expr.kind === "AEXPR_OP") {
    const ops = extractNameList(atom.A_Expr.name);
    if (ops.length !== 1 || ops[0] !== "=") return null;
    const left = parsePolicyEqOperandAst(atom.A_Expr.lexpr, tableName, colToField, authClaimsUsed);
    const right = parsePolicyEqOperandAst(atom.A_Expr.rexpr, tableName, colToField, authClaimsUsed);
    if (!left || !right) return null;
    const render = (op: PolicyAtomOperand): string => {
      if (op.kind === "col") return op.field;
      if (op.kind === "auth") return `auth().${op.claim}`;
      return op.literal;
    };
    return {
      expr: `${render(left)} == ${render(right)}`,
      requiresAuth: left.kind === "auth" || right.kind === "auth",
    };
  }

  return null;
}

function translatePolicyAstExprToZModel(
  exprNode: Node,
  isAuthOnly: boolean,
  tableName: string,
  colToField: ReadonlyMap<string, string>,
  authClaimsUsed: Set<string>,
): string | null {
  const conjuncts = collectPolicyConjunctsAst(exprNode);
  if (!conjuncts || conjuncts.length === 0) return null;

  const tempClaims = new Set<string>();
  const zParts: string[] = [];
  let hasExplicitAuthNotNull = false;

  for (const c of conjuncts) {
    const translated = translatePolicyConjunctAst(c, tableName, colToField, tempClaims);
    if (!translated) return null;
    if (translated.expr === "auth() != null") {
      hasExplicitAuthNotNull = true;
    }
    zParts.push(translated.expr);
  }

  for (const claim of tempClaims) {
    authClaimsUsed.add(claim);
  }

  if (isAuthOnly && !hasExplicitAuthNotNull) {
    const filtered = zParts.filter((p) => p !== "true");
    zParts.length = 0;
    zParts.push("auth() != null", ...filtered);
  }

  return zParts.join(" && ");
}

function tryTranslatePolicyToZModelAllow(
  policy: InternalPolicyDef,
  tableName: string,
  colToField: ReadonlyMap<string, string>,
  authClaimsUsed: Set<string>,
): string | null {
  if (!policy.permissive) return null;
  const rolesLower = policy.roles.map((r) => r.toLowerCase());
  const isAnonAllowed = rolesLower.includes("anon") || rolesLower.includes("public");
  const isAuthOnly = !isAnonAllowed && rolesLower.includes("authenticated");
  if (!isAnonAllowed && !isAuthOnly) return null;

  let zPredicate: string | null = null;
  if (policy.command === "insert") {
    if (!policy.checkNode) return null;
    zPredicate = translatePolicyAstExprToZModel(policy.checkNode, isAuthOnly, tableName, colToField, authClaimsUsed);
  } else if (policy.qualNode && policy.checkNode) {
    const qualClaims = new Set<string>();
    const checkClaims = new Set<string>();
    const zQual = translatePolicyAstExprToZModel(policy.qualNode, isAuthOnly, tableName, colToField, qualClaims);
    const zCheck = translatePolicyAstExprToZModel(policy.checkNode, isAuthOnly, tableName, colToField, checkClaims);
    if (!zQual || !zCheck || zQual !== zCheck) return null;
    for (const c of qualClaims) authClaimsUsed.add(c);
    zPredicate = zQual;
  } else {
    const targetNode = policy.qualNode ?? policy.checkNode;
    if (!targetNode) return null;
    zPredicate = translatePolicyAstExprToZModel(targetNode, isAuthOnly, tableName, colToField, authClaimsUsed);
  }

  if (!zPredicate) return null;

  const zOp =
    policy.command === "select"
      ? "read"
      : policy.command === "insert"
        ? "create"
        : policy.command;

  return `@@allow(${JSON.stringify(zOp)}, ${zPredicate})`;
}

/**
 * Offline reverse-adoption engine: converts forward PostgreSQL migrations into
 * `zenstack/schema.zmodel` + lossless `db/policies/*.sql` files for complex SQL policies
 * using `libpg-query`'s PostgreSQL 18 parser AST.
 */
export async function adoptSqlMigrationsToZModel(
  files: readonly SqlMigrationInputFile[],
  options: AdoptSqlToZModelOptions = {},
): Promise<AdoptedZModelResult> {
  const defaultSchema = options.defaultSchema ?? "public";
  const datasourceEnv = options.datasourceUrlEnv ?? "DATABASE_URL";

  const enums = new Map<string, { zName: string; values: string[] }>();
  const tables = new Map<string, InternalTableDef>();
  const warnings: string[] = [];

  const ensureTable = (schema: string, table: string): InternalTableDef | null => {
    if (!table) return null;
    if (IGNORED_SYSTEM_SCHEMAS.has(schema)) return null;
    if (schema === "public" && IGNORED_PUBLIC_TABLES.has(table)) return null;
    const key = `${schema}.${table}`;
    let existing = tables.get(key);
    if (!existing) {
      existing = {
        schema,
        table,
        columns: new Map(),
        primaryKeyColumns: [],
        uniqueColumnGroups: [],
        indexes: [],
        foreignKeys: [],
        policies: new Map(),
      };
      tables.set(key, existing);
    }
    return existing;
  };

  let parseSql: ((query: string) => Promise<{ stmts?: Array<{ stmt?: Node; stmt_location?: number; stmt_len?: number }> }>) | undefined;

  for (const file of files) {
    if (!file.sql.trim()) continue;
    if (!parseSql) {
      const mod = await import("libpg-query");
      parseSql = mod.parse;
    }

    const buf = Buffer.from(file.sql, "utf8");
    const parsed = await parseSql(file.sql);

    for (const rawStmt of parsed.stmts ?? []) {
      const stmt = rawStmt.stmt;
      if (!stmt) continue;

      // 1. CREATE TYPE <name> AS ENUM (...)
      if ("CreateEnumStmt" in stmt && stmt.CreateEnumStmt) {
        const names = extractNameList(stmt.CreateEnumStmt.typeName);
        if (names.length === 0) continue;
        const enumSchema = names.length >= 2 ? names[names.length - 2]! : defaultSchema;
        if (IGNORED_SYSTEM_SCHEMAS.has(enumSchema)) continue;
        const enumName = names[names.length - 1]!;
        const vals = extractNameList(stmt.CreateEnumStmt.vals);
        if (vals.length > 0) {
          enums.set(enumName.toLowerCase(), {
            zName: pascalCase(enumName),
            values: vals,
          });
        }
        continue;
      }

      // 2. CREATE TABLE [IF NOT EXISTS] <name> (...)
      if ("CreateStmt" in stmt && stmt.CreateStmt?.relation?.relname) {
        const schema = stmt.CreateStmt.relation.schemaname || defaultSchema;
        const table = stmt.CreateStmt.relation.relname;
        const tableDef = ensureTable(schema, table);
        if (!tableDef) continue;

        for (const elt of stmt.CreateStmt.tableElts ?? []) {
          if ("ColumnDef" in elt && elt.ColumnDef) {
            const parsedCol = parseColumnDefAst(elt.ColumnDef, defaultSchema);
            if (parsedCol) {
              tableDef.columns.set(parsedCol.col.name, parsedCol.col);
              if (parsedCol.col.isPrimaryKey && !tableDef.primaryKeyColumns.includes(parsedCol.col.name)) {
                tableDef.primaryKeyColumns.push(parsedCol.col.name);
              }
              tableDef.foreignKeys.push(...parsedCol.inlineFks);
            }
            continue;
          }
          if ("Constraint" in elt && elt.Constraint) {
            applyTableConstraintAst(tableDef, elt.Constraint, defaultSchema);
          }
        }
        continue;
      }

      // 3. ALTER TABLE ...
      if ("AlterTableStmt" in stmt && stmt.AlterTableStmt?.relation?.relname) {
        const schema = stmt.AlterTableStmt.relation.schemaname || defaultSchema;
        const table = stmt.AlterTableStmt.relation.relname;
        const tableDef = tables.get(`${schema}.${table}`);
        if (!tableDef) continue;

        for (const cmdNode of stmt.AlterTableStmt.cmds ?? []) {
          if (!("AlterTableCmd" in cmdNode) || !cmdNode.AlterTableCmd) continue;
          const cmd: AlterTableCmd = cmdNode.AlterTableCmd;
          const sub = cmd.subtype;

          if (sub === "AT_AddColumn" && cmd.def && "ColumnDef" in cmd.def && cmd.def.ColumnDef) {
            const parsedCol = parseColumnDefAst(cmd.def.ColumnDef, defaultSchema);
            if (parsedCol) {
              tableDef.columns.set(parsedCol.col.name, parsedCol.col);
              if (parsedCol.col.isPrimaryKey && !tableDef.primaryKeyColumns.includes(parsedCol.col.name)) {
                tableDef.primaryKeyColumns.push(parsedCol.col.name);
              }
              tableDef.foreignKeys.push(...parsedCol.inlineFks);
            }
          } else if (sub === "AT_DropColumn" && cmd.name) {
            const dropped = cmd.name;
            tableDef.columns.delete(dropped);
            tableDef.primaryKeyColumns = tableDef.primaryKeyColumns.filter((c) => c !== dropped);
            tableDef.uniqueColumnGroups = tableDef.uniqueColumnGroups.filter((g) => !g.includes(dropped));
            tableDef.indexes = tableDef.indexes.filter((idx) => !idx.columns.includes(dropped));
            tableDef.foreignKeys = tableDef.foreignKeys.filter((fk) => !fk.columns.includes(dropped));
          } else if (sub === "AT_AddConstraint" && cmd.def && "Constraint" in cmd.def && cmd.def.Constraint) {
            applyTableConstraintAst(tableDef, cmd.def.Constraint, defaultSchema);
          } else if (sub === "AT_AlterColumnType" && cmd.name && cmd.def && "ColumnDef" in cmd.def && cmd.def.ColumnDef) {
            const existing = tableDef.columns.get(cmd.name);
            if (existing) {
              const { pgType, array } = extractPgTypeFromTypeName(cmd.def.ColumnDef.typeName);
              existing.pgType = pgType;
              existing.array = array;
              if (cmd.def.ColumnDef.raw_default) {
                const nextDefault = extractDefaultValFromAst(cmd.def.ColumnDef.raw_default);
                if (nextDefault !== undefined) existing.defaultVal = nextDefault;
              }
            }
          } else if (sub === "AT_SetNotNull" && cmd.name) {
            const existing = tableDef.columns.get(cmd.name);
            if (existing) existing.nullable = false;
          } else if (sub === "AT_DropNotNull" && cmd.name) {
            const existing = tableDef.columns.get(cmd.name);
            if (existing && !existing.isPrimaryKey) existing.nullable = true;
          } else if (sub === "AT_ColumnDefault" && cmd.name) {
            const existing = tableDef.columns.get(cmd.name);
            if (existing) {
              if (cmd.def) {
                const nextDefault = extractDefaultValFromAst(cmd.def);
                if (nextDefault !== undefined) {
                  existing.defaultVal = nextDefault;
                } else {
                  delete existing.defaultVal;
                }
              } else {
                delete existing.defaultVal;
              }
            }
          }
        }
        continue;
      }

      // 4. CREATE [UNIQUE] INDEX ...
      if ("IndexStmt" in stmt && stmt.IndexStmt?.relation?.relname) {
        const idx = stmt.IndexStmt;
        const schema = idx.relation?.schemaname || defaultSchema;
        const table = idx.relation?.relname ?? "";
        const tableDef = tables.get(`${schema}.${table}`);
        if (!tableDef) continue;

        const accessMethod = (idx.accessMethod || "btree").toLowerCase();
        const unique = Boolean(idx.unique);
        const colNames: string[] = [];
        let hasExpression = false;

        for (const param of idx.indexParams ?? []) {
          if (!("IndexElem" in param) || !param.IndexElem) {
            hasExpression = true;
            break;
          }
          const elem: IndexElem = param.IndexElem;
          if (typeof elem.name === "string" && elem.name.length > 0 && !elem.expr) {
            colNames.push(elem.name);
          } else {
            hasExpression = true;
            break;
          }
        }

        if (!hasExpression && colNames.length > 0 && colNames.every((c) => tableDef.columns.has(c))) {
          if (unique && !idx.whereClause) {
            if (colNames.length === 1) {
              const colObj = tableDef.columns.get(colNames[0]!);
              if (colObj) colObj.isUnique = true;
            } else {
              addUniqueGroupIfAbsent(tableDef.uniqueColumnGroups, colNames);
            }
          } else if (!unique) {
            addIndexIfAbsent(tableDef.indexes, {
              ...(idx.idxname ? { name: idx.idxname } : {}),
              accessMethod,
              columns: colNames,
            });
          }
        }
        continue;
      }

      // 5. DROP TABLE / DROP POLICY / DROP INDEX
      if ("DropStmt" in stmt && stmt.DropStmt) {
        const removeType = stmt.DropStmt.removeType;
        if (removeType === "OBJECT_TABLE") {
          for (const obj of stmt.DropStmt.objects ?? []) {
            if (!("List" in obj) || !obj.List?.items) continue;
            const parts = extractNameList(obj.List.items);
            if (parts.length === 0) continue;
            const schema = parts.length >= 2 ? parts[parts.length - 2]! : defaultSchema;
            const table = parts[parts.length - 1]!;
            tables.delete(`${schema}.${table}`);
          }
        } else if (removeType === "OBJECT_POLICY") {
          for (const obj of stmt.DropStmt.objects ?? []) {
            if (!("List" in obj) || !obj.List?.items) continue;
            const parts = extractNameList(obj.List.items);
            if (parts.length < 2) continue;
            const schema = parts.length === 3 ? parts[0]! : defaultSchema;
            const table = parts.length === 3 ? parts[1]! : parts[0]!;
            const polName = parts.length === 3 ? parts[2]! : parts[1]!;
            tables.get(`${schema}.${table}`)?.policies.delete(polName);
          }
        } else if (removeType === "OBJECT_INDEX") {
          for (const obj of stmt.DropStmt.objects ?? []) {
            if (!("List" in obj) || !obj.List?.items) continue;
            const parts = extractNameList(obj.List.items);
            const idxName = parts[parts.length - 1];
            if (!idxName) continue;
            for (const tbl of tables.values()) {
              tbl.indexes = tbl.indexes.filter((idx) => idx.name !== idxName);
            }
          }
        }
        continue;
      }

      // 6. CREATE POLICY <name> ON <table> ...
      if ("CreatePolicyStmt" in stmt && stmt.CreatePolicyStmt?.table?.relname) {
        const cp: CreatePolicyStmt = stmt.CreatePolicyStmt;
        const schema = cp.table?.schemaname || defaultSchema;
        const table = cp.table!.relname!;
        const tableDef = tables.get(`${schema}.${table}`);
        if (!tableDef) continue;

        const name = cp.policy_name || "";
        if (!name) continue;
        const rawCmd = (cp.cmd_name || "all").toLowerCase();
        const command: InternalPolicyDef["command"] =
          rawCmd === "select" || rawCmd === "insert" || rawCmd === "update" || rawCmd === "delete"
            ? rawCmd
            : "all";
        const permissive = Boolean(cp.permissive);
        const parsedRoles = (cp.roles ?? []).map(roleNameFromNode).filter(Boolean);
        const roles = parsedRoles.length > 0 ? parsedRoles : ["public"];
        const rawSql = extractRawStatementSql(buf, rawStmt.stmt_location, rawStmt.stmt_len);

        tableDef.policies.set(name, {
          name,
          command,
          roles,
          permissive,
          ...(cp.qual ? { qualNode: cp.qual } : {}),
          ...(cp.with_check ? { checkNode: cp.with_check } : {}),
          rawSql,
        });
      }
    }
  }

  const enumNameMap = new Map<string, string>();
  for (const [pgEnum, info] of enums.entries()) {
    enumNameMap.set(pgEnum, info.zName);
  }

  // Assign deterministic unique model names
  const modelNameByTableKey = new Map<string, string>();
  const usedModelNames = new Set<string>();
  for (const [key, tbl] of tables.entries()) {
    let base = tableToModelName(tbl.table);
    if (usedModelNames.has(base)) {
      base = `${pascalCase(tbl.schema)}${base}`;
    }
    usedModelNames.add(base);
    modelNameByTableKey.set(key, base);
  }

  // Precompute column -> field mappings per table
  const colToFieldByTable = new Map<string, Map<string, string>>();
  for (const [key, tbl] of tables.entries()) {
    const map = new Map<string, string>();
    for (const col of tbl.columns.values()) {
      map.set(col.name, columnToFieldName(col.name));
    }
    colToFieldByTable.set(key, map);
  }

  // Precompute reverse 1-to-many relation fields on target tables
  const reverseRelationsByTarget = new Map<string, Array<{ fieldName: string; sourceModel: string }>>();
  const forwardRelationsBySource = new Map<string, Array<{
    fieldName: string;
    targetModel: string;
    optional: boolean;
    fkFields: string[];
    refFields: string[];
  }>>();

  for (const [sourceKey, tbl] of tables.entries()) {
    const sourceModel = modelNameByTableKey.get(sourceKey)!;
    const sourceColMap = colToFieldByTable.get(sourceKey)!;
    const usedFieldNames = new Set<string>(sourceColMap.values());
    const fRels: Array<{
      fieldName: string;
      targetModel: string;
      optional: boolean;
      fkFields: string[];
      refFields: string[];
    }> = [];

    for (const fk of tbl.foreignKeys) {
      const targetKey = `${fk.refSchema}.${fk.refTable}`;
      const targetModel = modelNameByTableKey.get(targetKey);
      const targetColMap = colToFieldByTable.get(targetKey);
      if (!targetModel || !targetColMap || targetKey === sourceKey) continue;

      const fkFields = fk.columns.map((c) => sourceColMap.get(c)).filter((v): v is string => Boolean(v));
      const refFields = fk.refColumns.map((c) => targetColMap.get(c)).filter((v): v is string => Boolean(v));
      if (fkFields.length === 0 || fkFields.length !== refFields.length) continue;

      const firstFkCol = fk.columns[0]!;
      const stem = firstFkCol.endsWith("_id") ? firstFkCol.slice(0, -3) : fk.refTable;
      let relField = columnToFieldName(stem);
      if (usedFieldNames.has(relField)) {
        relField = `${relField}Ref`;
      }
      usedFieldNames.add(relField);
      const optional = fk.columns.some((c) => tbl.columns.get(c)?.nullable ?? false);

      fRels.push({
        fieldName: relField,
        targetModel,
        optional,
        fkFields,
        refFields,
      });

      const revList = reverseRelationsByTarget.get(targetKey) ?? [];
      let revField = columnToFieldName(tbl.table);
      if (colToFieldByTable.get(targetKey)?.has(revField) || revList.some((r) => r.fieldName === revField)) {
        revField = `${revField}Of${pascalCase(stem)}`;
      }
      revList.push({ fieldName: revField, sourceModel });
      reverseRelationsByTarget.set(targetKey, revList);
    }
    forwardRelationsBySource.set(sourceKey, fRels);
  }

  const authClaimsUsed = new Set<string>();
  const customPolicyFiles: Record<string, string> = {};
  const modelSummaries: AdoptedZModelModelSummary[] = [];
  const modelBlocks: string[] = [];

  for (const [key, tbl] of tables.entries()) {
    const modelName = modelNameByTableKey.get(key)!;
    const colMap = colToFieldByTable.get(key)!;
    const pkCols = tbl.primaryKeyColumns.length > 0
      ? tbl.primaryKeyColumns
      : tbl.columns.has("id")
        ? ["id"]
        : [];
    if (pkCols.length === 0) {
      warnings.push(`Table ${key} has no PRIMARY KEY in migrations; ZenStack models require @id or @@id.`);
    }

    const lines: string[] = [`model ${modelName} {`];
    for (const col of tbl.columns.values()) {
      const fieldName = colMap.get(col.name)!;
      const mapped = mapPgTypeToZModel(col.pgType, enumNameMap);
      const isArray = col.array || mapped.array;
      const isSinglePk = pkCols.length === 1 && pkCols[0] === col.name;
      const typeToken = `${mapped.zType}${isArray ? "[]" : mapped.zType && col.nullable && !pkCols.includes(col.name) ? "?" : ""}`;
      const attrs: string[] = [];
      if (isSinglePk) {
        attrs.push("@id");
      } else if (col.isUnique) {
        attrs.push("@unique");
      }
      const defAttr = translateDefaultAttr(col.defaultVal, mapped.zType, mapped.isEnum, isArray);
      if (defAttr) attrs.push(defAttr);
      if (col.name === "updated_at" && mapped.zType === "DateTime" && !isArray) {
        attrs.push("@updatedAt");
      }
      if (fieldName !== col.name) {
        attrs.push(`@map(${JSON.stringify(col.name)})`);
      }
      lines.push(`  ${fieldName} ${typeToken}${attrs.length > 0 ? ` ${attrs.join(" ")}` : ""}`);
    }

    for (const fRel of forwardRelationsBySource.get(key) ?? []) {
      lines.push(
        `  ${fRel.fieldName} ${fRel.targetModel}${fRel.optional ? "?" : ""} @relation(fields: [${fRel.fkFields.join(", ")}], references: [${fRel.refFields.join(", ")}])`,
      );
    }
    for (const rRel of reverseRelationsByTarget.get(key) ?? []) {
      lines.push(`  ${rRel.fieldName} ${rRel.sourceModel}[]`);
    }

    const pkSig = pkCols.join("\0");
    if (pkCols.length > 1) {
      const pkFields = pkCols.map((c) => colMap.get(c) ?? c);
      lines.push(`  @@id([${pkFields.join(", ")}])`);
    }
    const emittedUniqueSigs = new Set<string>(pkSig ? [pkSig] : []);
    for (const uqGroup of tbl.uniqueColumnGroups) {
      const sig = uqGroup.join("\0");
      if (emittedUniqueSigs.has(sig)) continue;
      emittedUniqueSigs.add(sig);
      const uqFields = uqGroup.map((c) => colMap.get(c) ?? c);
      lines.push(`  @@unique([${uqFields.join(", ")}])`);
    }
    for (const idx of tbl.indexes) {
      if (idx.columns.length === 1) {
        const onlyCol = tbl.columns.get(idx.columns[0]!);
        if ((pkCols.length === 1 && pkCols[0] === idx.columns[0]) || onlyCol?.isUnique) {
          continue;
        }
      }
      if (emittedUniqueSigs.has(idx.columns.join("\0"))) continue;
      const idxFields = idx.columns.map((c) => colMap.get(c) ?? c);
      lines.push(`  @@index([${idxFields.join(", ")}])`);
    }
    if (tbl.schema !== "public") {
      lines.push(`  @@schema(${JSON.stringify(tbl.schema)})`);
    }
    if (tbl.table !== modelName) {
      lines.push(`  @@map(${JSON.stringify(tbl.table)})`);
    }

    let translatedPolicies = 0;
    const rawCustomSqlLines: string[] = [];
    for (const pol of tbl.policies.values()) {
      const allowAttr = tryTranslatePolicyToZModelAllow(pol, tbl.table, colMap, authClaimsUsed);
      if (allowAttr) {
        lines.push(`  ${allowAttr}`);
        translatedPolicies += 1;
      } else {
        rawCustomSqlLines.push(pol.rawSql);
      }
    }

    if (rawCustomSqlLines.length > 0) {
      lines.push(`  @@meta("supacloud:rls", "sql")`);
      const policyFileRel = tbl.schema === "public"
        ? `db/policies/${tbl.table}.sql`
        : `db/policies/${tbl.schema}.${tbl.table}.sql`;
      customPolicyFiles[policyFileRel] = `${rawCustomSqlLines.join("\n\n")}\n`;
    }

    lines.push("}");
    modelBlocks.push(lines.join("\n"));
    modelSummaries.push({
      modelName,
      schema: tbl.schema,
      table: tbl.table,
      fieldCount: tbl.columns.size,
      translatedPolicies,
      customSqlPolicies: rawCustomSqlLines.length,
    });
  }

  const headerSections: string[] = [
    `datasource db {`,
    `  provider = "postgresql"`,
    `  url = env(${JSON.stringify(datasourceEnv)})`,
    `}`,
    ``,
    `plugin policy {`,
    `  provider = "@zenstackhq/plugin-policy"`,
    `}`,
  ];

  if (authClaimsUsed.size > 0) {
    const claims = new Set<string>(["id", ...authClaimsUsed]);
    const authLines = [`type Auth {`, `  id String @id`];
    for (const claim of [...claims].sort()) {
      if (claim === "id") continue;
      authLines.push(`  ${claim} String`);
    }
    authLines.push(`  @@auth()`, `}`);
    headerSections.push("", authLines.join("\n"));
  }

  for (const [, en] of enums.entries()) {
    headerSections.push(
      "",
      [`enum ${en.zName} {`, ...en.values.map((v) => `  ${v}`), `}`].join("\n"),
    );
  }

  const zmodel = `${[...headerSections, ...modelBlocks].join("\n\n")}\n`;
  return {
    zmodel,
    customPolicyFiles,
    models: modelSummaries,
    enums: [...enums.values()].map((e) => e.zName),
    warnings,
  };
}
