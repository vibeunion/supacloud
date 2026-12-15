/**
 * Offline PostgreSQL forward-migration SQL -> ZModel (`zenstack/schema.zmodel`)
 * and composite SQL policy (`db/policies/*.sql`) reverse generator (`adopt-sql`).
 *
 * Enables brownfield Supabase / PostgreSQL repositories to adopt SupaCloud's
 * declarative ZModel full-stack toolchain 100% offline without requiring a live
 * Management API connection.
 */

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

interface InternalColumnDef {
  name: string;
  pgType: string;
  array: boolean;
  nullable: boolean;
  defaultExpr?: string;
  isPrimaryKey: boolean;
}

interface InternalFkDef {
  readonly columns: readonly string[];
  readonly refSchema: string;
  readonly refTable: string;
  readonly refColumns: readonly string[];
}

interface InternalPolicyDef {
  readonly name: string;
  readonly command: "select" | "insert" | "update" | "delete" | "all";
  readonly roles: readonly string[];
  readonly permissive: boolean;
  readonly usingExpr?: string;
  readonly checkExpr?: string;
  readonly rawSql: string;
}

interface InternalTableDef {
  readonly schema: string;
  readonly table: string;
  readonly columns: Map<string, InternalColumnDef>;
  primaryKeyColumns: string[];
  readonly foreignKeys: InternalFkDef[];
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

function splitQualifiedName(raw: string, defaultSchema: string): { schema: string; name: string } {
  const trimmed = raw.trim();
  const dotMatch = /^("[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)\.("[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)$/.exec(trimmed);
  if (dotMatch) {
    return {
      schema: unquoteIdent(dotMatch[1]!),
      name: unquoteIdent(dotMatch[2]!),
    };
  }
  return {
    schema: defaultSchema,
    name: unquoteIdent(trimmed),
  };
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

function stripSqlComments(sql: string): string {
  let out = "";
  let i = 0;
  let singleQuote = false;
  let doubleQuote = false;
  let dollarTag: string | null = null;

  while (i < sql.length) {
    const ch = sql[i]!;
    if (dollarTag !== null) {
      if (sql.startsWith(dollarTag, i)) {
        out += dollarTag;
        i += dollarTag.length;
        dollarTag = null;
        continue;
      }
      out += ch;
      i += 1;
      continue;
    }
    if (singleQuote) {
      out += ch;
      if (ch === "'" && sql[i + 1] === "'") {
        out += "'";
        i += 2;
        continue;
      }
      if (ch === "'") singleQuote = false;
      i += 1;
      continue;
    }
    if (doubleQuote) {
      out += ch;
      if (ch === '"' && sql[i + 1] === '"') {
        out += '"';
        i += 2;
        continue;
      }
      if (ch === '"') doubleQuote = false;
      i += 1;
      continue;
    }
    if (ch === "-" && sql[i + 1] === "-") {
      while (i < sql.length && sql[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      i += 2;
      while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    if (ch === "$") {
      const tagMatch = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (tagMatch) {
        dollarTag = tagMatch[0]!;
        out += dollarTag;
        i += dollarTag.length;
        continue;
      }
    }
    if (ch === "'") singleQuote = true;
    else if (ch === '"') doubleQuote = true;
    out += ch;
    i += 1;
  }
  return out;
}

function splitTopLevelSqlStatements(sql: string): string[] {
  const cleaned = stripSqlComments(sql);
  const stmts: string[] = [];
  let start = 0;
  let i = 0;
  let singleQuote = false;
  let doubleQuote = false;
  let parenDepth = 0;
  let dollarTag: string | null = null;

  while (i < cleaned.length) {
    const ch = cleaned[i]!;
    if (dollarTag !== null) {
      if (cleaned.startsWith(dollarTag, i)) {
        i += dollarTag.length;
        dollarTag = null;
        continue;
      }
      i += 1;
      continue;
    }
    if (singleQuote) {
      if (ch === "'" && cleaned[i + 1] === "'") {
        i += 2;
        continue;
      }
      if (ch === "'") singleQuote = false;
      i += 1;
      continue;
    }
    if (doubleQuote) {
      if (ch === '"' && cleaned[i + 1] === '"') {
        i += 2;
        continue;
      }
      if (ch === '"') doubleQuote = false;
      i += 1;
      continue;
    }
    if (ch === "$") {
      const tagMatch = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(cleaned.slice(i));
      if (tagMatch) {
        dollarTag = tagMatch[0]!;
        i += dollarTag.length;
        continue;
      }
    }
    if (ch === "'") singleQuote = true;
    else if (ch === '"') doubleQuote = true;
    else if (ch === "(") parenDepth += 1;
    else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
    else if (ch === ";" && parenDepth === 0) {
      const piece = cleaned.slice(start, i).trim();
      if (piece) stmts.push(piece);
      start = i + 1;
    }
    i += 1;
  }
  const tail = cleaned.slice(start).trim();
  if (tail) stmts.push(tail);
  return stmts;
}

function splitTopLevelCommas(body: string): string[] {
  const parts: string[] = [];
  let current = "";
  let paren = 0;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (quote) {
      current += ch;
      if (ch === quote && body[i + 1] === quote) {
        current += quote;
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "(") paren += 1;
    else if (ch === ")" && paren > 0) paren -= 1;
    else if (ch === "," && paren === 0) {
      if (current.trim()) parts.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function findMatchingParen(source: string, openIdx: number): number {
  let depth = 0;
  let quote: "'" | '"' | null = null;
  for (let i = openIdx; i < source.length; i += 1) {
    const ch = source[i]!;
    if (quote) {
      if (ch === quote && source[i + 1] === quote) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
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
  if (["int", "integer", "int4", "int2", "smallint", "serial", "serial4", "smallserial"].includes(lower)) {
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

function translateDefaultAttr(
  defaultRaw: string | undefined,
  zType: string,
  isEnum: boolean,
): string | null {
  if (!defaultRaw) return null;
  const trimmed = defaultRaw.trim().replace(/::[A-Za-z0-9_."[\]\s]+$/g, "").trim();
  const lower = trimmed.toLowerCase();
  if (zType === "DateTime" && (/^now\s*\(\s*\)$/i.test(trimmed) || lower === "current_timestamp")) {
    return "@default(now())";
  }
  if (zType === "String" && /^(?:gen_random_uuid|uuid_generate_v4)\s*\(\s*\)$/i.test(trimmed)) {
    return "@default(uuid())";
  }
  if (zType === "Boolean" && (lower === "true" || lower === "false")) {
    return `@default(${lower})`;
  }
  if ((zType === "Int" || zType === "Float" || zType === "BigInt") && /^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    return `@default(${trimmed})`;
  }
  const strLit = /^'((?:''|[^'])*)'$/.exec(trimmed);
  if (strLit) {
    const val = strLit[1]!.replaceAll("''", "'");
    if (isEnum && /^[A-Za-z_][A-Za-z0-9_]*$/.test(val)) {
      return `@default(${val})`;
    }
    if (zType === "String") {
      return `@default(${JSON.stringify(val)})`;
    }
  }
  return null;
}

function parseColumnDefinition(entry: string): {
  col: InternalColumnDef;
  inlineFk?: { refSchema?: string; refTable: string; refColumn: string };
} | null {
  const headMatch = /^("[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)\s+([\s\S]+)$/.exec(entry.trim());
  if (!headMatch) return null;
  const name = unquoteIdent(headMatch[1]!);
  const rest = headMatch[2]!.trim();

  // Skip generated tsvector / vector columns managed by hybridSearch if needed, or extract base type
  if (/\bgenerated\s+always\s+as\b/i.test(rest)) {
    return null;
  }

  const constraintIdx = rest.search(/\b(?:not\s+null|null|default|primary\s+key|unique|references|check|constraint)\b/i);
  let rawType = (constraintIdx >= 0 ? rest.slice(0, constraintIdx) : rest).trim();
  const modifiers = constraintIdx >= 0 ? rest.slice(constraintIdx) : "";
  if (!rawType) return null;

  let array = false;
  if (rawType.endsWith("[]")) {
    array = true;
    rawType = rawType.slice(0, -2).trim();
  }

  const isPk = /\bprimary\s+key\b/i.test(modifiers);
  const isNotNull = isPk || /\bnot\s+null\b/i.test(modifiers) || /^(?:serial|bigserial|smallserial)$/i.test(rawType);
  const defaultMatch = /\bdefault\s+((?:'(?:''|[^'])*'|\([^)]*\)|[^\s,])+)/i.exec(modifiers);
  const refMatch = /\breferences\s+(?:("[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)\.)?("[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)\s*(?:\(\s*("[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)\s*\))?/i.exec(modifiers);

  return {
    col: {
      name,
      pgType: rawType,
      array,
      nullable: !isNotNull,
      ...(defaultMatch?.[1] ? { defaultExpr: defaultMatch[1] } : {}),
      isPrimaryKey: isPk,
    },
    ...(refMatch
      ? {
          inlineFk: {
            ...(refMatch[1] ? { refSchema: unquoteIdent(refMatch[1]) } : {}),
            refTable: unquoteIdent(refMatch[2]!),
            refColumn: refMatch[3] ? unquoteIdent(refMatch[3]) : "id",
          },
        }
      : {}),
  };
}

function stripOuterParens(expr: string): string {
  let cur = expr.trim();
  while (cur.startsWith("(") && cur.endsWith(")")) {
    const close = findMatchingParen(cur, 0);
    if (close === cur.length - 1) {
      cur = cur.slice(1, -1).trim();
    } else {
      break;
    }
  }
  return cur;
}

function splitTopLevelLogicalAnd(expr: string): string[] | null {
  const unwrapped = stripOuterParens(expr);
  const parts: string[] = [];
  let start = 0;
  let paren = 0;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < unwrapped.length; i += 1) {
    const ch = unwrapped[i]!;
    if (quote) {
      if (ch === quote && unwrapped[i + 1] === quote) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "(") paren += 1;
    else if (ch === ")" && paren > 0) paren -= 1;
    else if (paren === 0) {
      if (/^or\b/i.test(unwrapped.slice(i)) && (i === 0 || /\s|\)/.test(unwrapped[i - 1]!))) {
        return null; // Do not naively flatten mixed top-level OR without full AST
      }
      if (/^and\b/i.test(unwrapped.slice(i)) && (i === 0 || /\s|\)/.test(unwrapped[i - 1]!))) {
        parts.push(unwrapped.slice(start, i).trim());
        i += 2;
        start = i + 1;
      }
    }
  }
  parts.push(unwrapped.slice(start).trim());
  return parts.filter(Boolean);
}

function translateSimpleSqlAtomToZModel(
  rawAtom: string,
  colToField: ReadonlyMap<string, string>,
  authClaimsUsed: Set<string>,
): { expr: string; requiresAuth: boolean } | null {
  const atom = stripOuterParens(rawAtom);
  if (/^true$/i.test(atom)) {
    return { expr: "true", requiresAuth: false };
  }
  // `(SELECT auth.jwt()) IS NOT NULL` or `auth.uid() IS NOT NULL`
  if (/^(?:\(\s*select\s+)?auth\.(?:jwt|uid)\s*\(\s*\)\s*\)?\s+is\s+not\s+null$/i.test(atom)) {
    return { expr: "auth() != null", requiresAuth: true };
  }

  // Reject anything containing subqueries/functions we cannot guarantee equivalent in ZModel
  if (/\b(?:exists|from|join|case|coalesce|current_setting|pg_catalog)\b/i.test(atom)) {
    return null;
  }

  // Match `<lhs> = <rhs>`
  const eqMatch = /^([\s\S]+?)\s*=\s*([\s\S]+)$/.exec(atom);
  if (!eqMatch) return null;
  const parseSide = (sideRaw: string): { kind: "col"; field: string } | { kind: "auth"; claim: string } | { kind: "lit"; literal: string } | null => {
    const s = stripOuterParens(sideRaw.replace(/::[A-Za-z0-9_."[\]\s]+$/g, "").trim());
    if (/^(?:select\s+)?auth\.uid\s*\(\s*\)$/i.test(s)) {
      authClaimsUsed.add("id");
      return { kind: "auth", claim: "id" };
    }
    const jwtMatch = /^(?:select\s+)?\(?\s*auth\.jwt\s*\(\s*\)\s*->>\s*'([A-Za-z_][A-Za-z0-9_]*)'\s*\)?$/i.exec(s);
    if (jwtMatch) {
      const rawClaim = jwtMatch[1]!;
      const normClaim = rawClaim === "sub" ? "id" : rawClaim === "tenant_id" ? "tenantId" : rawClaim;
      authClaimsUsed.add(normClaim);
      return { kind: "auth", claim: normClaim };
    }
    if (/^(?:true|false)$/i.test(s)) {
      return { kind: "lit", literal: s.toLowerCase() };
    }
    if (/^-?\d+(?:\.\d+)?$/.test(s)) {
      return { kind: "lit", literal: s };
    }
    const strMatch = /^'((?:''|[^'])*)'$/.exec(s);
    if (strMatch) {
      return { kind: "lit", literal: JSON.stringify(strMatch[1]!.replaceAll("''", "'")) };
    }
    const identMatch = /^(?:(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\.)?("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)$/.exec(s);
    if (identMatch) {
      const col = unquoteIdent(identMatch[1]!);
      const field = colToField.get(col);
      if (field) return { kind: "col", field };
    }
    return null;
  };

  const left = parseSide(eqMatch[1]!);
  const right = parseSide(eqMatch[2]!);
  if (!left || !right) return null;

  const renderSide = (side: NonNullable<ReturnType<typeof parseSide>>): string => {
    if (side.kind === "col") return side.field;
    if (side.kind === "auth") return `auth().${side.claim}`;
    return side.literal;
  };
  const usesAuth = left.kind === "auth" || right.kind === "auth";
  return {
    expr: `${renderSide(left)} == ${renderSide(right)}`,
    requiresAuth: usesAuth,
  };
}

function tryTranslatePolicyToZModelAllow(
  policy: InternalPolicyDef,
  colToField: ReadonlyMap<string, string>,
  authClaimsUsed: Set<string>,
): string | null {
  if (!policy.permissive) return null;
  const rolesLower = policy.roles.map((r) => r.toLowerCase());
  const isAnonAllowed = rolesLower.includes("anon") || rolesLower.includes("public");
  const isAuthOnly = !isAnonAllowed && rolesLower.includes("authenticated");
  if (!isAnonAllowed && !isAuthOnly) return null;

  const rawExpr = policy.command === "insert"
    ? policy.checkExpr
    : policy.usingExpr && policy.checkExpr && stripOuterParens(policy.usingExpr) !== stripOuterParens(policy.checkExpr)
      ? null
      : (policy.usingExpr ?? policy.checkExpr);
  if (!rawExpr) return null;

  const conjuncts = splitTopLevelLogicalAnd(rawExpr);
  if (!conjuncts || conjuncts.length === 0) return null;

  const zParts: string[] = [];
  let hasExplicitAuthNotNull = false;
  for (const c of conjuncts) {
    const translated = translateSimpleSqlAtomToZModel(c, colToField, authClaimsUsed);
    if (!translated) return null;
    if (translated.expr === "auth() != null") {
      hasExplicitAuthNotNull = true;
    }
    zParts.push(translated.expr);
  }

  if (isAuthOnly && !hasExplicitAuthNotNull) {
    const filtered = zParts.filter((p) => p !== "true");
    zParts.length = 0;
    zParts.push("auth() != null", ...filtered);
  }

  const zOp =
    policy.command === "select"
      ? "read"
      : policy.command === "insert"
        ? "create"
        : policy.command;

  return `@@allow(${JSON.stringify(zOp)}, ${zParts.join(" && ")})`;
}

function parseCreatePolicyStatement(stmt: string, defaultSchema: string): {
  tableKey: string;
  policy: InternalPolicyDef;
} | null {
  const headerRe = /^create\s+policy\s+("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s+on\s+((?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)(?:\.(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*))?)\s*([\s\S]*)$/i;
  const m = headerRe.exec(stmt.trim());
  if (!m) return null;
  const policyName = unquoteIdent(m[1]!);
  const target = splitQualifiedName(m[2]!, defaultSchema);
  let rest = m[3]!.trim();

  let permissive = true;
  const asMatch = /^as\s+(permissive|restrictive)\b/i.exec(rest);
  if (asMatch) {
    permissive = asMatch[1]!.toLowerCase() === "permissive";
    rest = rest.slice(asMatch[0].length).trim();
  }

  let command: InternalPolicyDef["command"] = "all";
  const forMatch = /^for\s+(all|select|insert|update|delete)\b/i.exec(rest);
  if (forMatch) {
    command = forMatch[1]!.toLowerCase() as InternalPolicyDef["command"];
    rest = rest.slice(forMatch[0].length).trim();
  }

  let roles: string[] = ["public"];
  const toMatch = /^to\s+([\s\S]+?)(?=\busing\s*\(|\bwith\s+check\s*\(|$)/i.exec(rest);
  if (toMatch) {
    roles = toMatch[1]!
      .split(",")
      .map((r) => unquoteIdent(r))
      .filter(Boolean);
    rest = rest.slice(toMatch[0].length).trim();
  }

  let usingExpr: string | undefined;
  let checkExpr: string | undefined;

  const usingMatch = /^using\s*\(/i.exec(rest);
  if (usingMatch) {
    const openIdx = rest.indexOf("(");
    const closeIdx = findMatchingParen(rest, openIdx);
    if (closeIdx > openIdx) {
      usingExpr = rest.slice(openIdx + 1, closeIdx).trim();
      rest = rest.slice(closeIdx + 1).trim();
    }
  }

  const checkMatch = /^with\s+check\s*\(/i.exec(rest);
  if (checkMatch) {
    const openIdx = rest.indexOf("(");
    const closeIdx = findMatchingParen(rest, openIdx);
    if (closeIdx > openIdx) {
      checkExpr = rest.slice(openIdx + 1, closeIdx).trim();
    }
  }

  return {
    tableKey: `${target.schema}.${target.name}`,
    policy: {
      name: policyName,
      command,
      roles,
      permissive,
      ...(usingExpr !== undefined ? { usingExpr } : {}),
      ...(checkExpr !== undefined ? { checkExpr } : {}),
      rawSql: `${stmt.trim()};`,
    },
  };
}

/**
 * Offline reverse-adoption engine: converts forward PostgreSQL migrations into
 * `zenstack/schema.zmodel` + lossless `db/policies/*.sql` files for complex SQL policies.
 */
export function adoptSqlMigrationsToZModel(
  files: readonly SqlMigrationInputFile[],
  options: AdoptSqlToZModelOptions = {},
): AdoptedZModelResult {
  const defaultSchema = options.defaultSchema ?? "public";
  const datasourceEnv = options.datasourceUrlEnv ?? "DATABASE_URL";

  const enums = new Map<string, { zName: string; values: string[] }>();
  const tables = new Map<string, InternalTableDef>();
  const warnings: string[] = [];

  const ensureTable = (schema: string, table: string): InternalTableDef | null => {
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
        foreignKeys: [],
        policies: new Map(),
      };
      tables.set(key, existing);
    }
    return existing;
  };

  for (const file of files) {
    const statements = splitTopLevelSqlStatements(file.sql);
    for (const stmt of statements) {
      // 1. CREATE TYPE <name> AS ENUM (...)
      const enumMatch = /^create\s+type\s+((?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)(?:\.(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*))?)\s+as\s+enum\s*\(([\s\S]*)\)$/i.exec(stmt);
      if (enumMatch) {
        const qName = splitQualifiedName(enumMatch[1]!, defaultSchema);
        const vals = [...enumMatch[2]!.matchAll(/'((?:''|[^'])*)'/g)].map((m) => m[1]!.replaceAll("''", "'"));
        if (vals.length > 0) {
          enums.set(qName.name.toLowerCase(), {
            zName: pascalCase(qName.name),
            values: vals,
          });
        }
        continue;
      }

      // 2. CREATE TABLE [IF NOT EXISTS] <name> (...)
      const createTableHead = /^create\s+table\s+(?:if\s+not\s+exists\s+)?((?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)(?:\.(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*))?)\s*\(/i.exec(stmt);
      if (createTableHead) {
        const target = splitQualifiedName(createTableHead[1]!, defaultSchema);
        const tableDef = ensureTable(target.schema, target.name);
        if (!tableDef) continue;
        const openParen = createTableHead[0].length - 1;
        const closeParen = findMatchingParen(stmt, openParen);
        if (closeParen < 0) continue;
        const body = stmt.slice(openParen + 1, closeParen);
        for (const item of splitTopLevelCommas(body)) {
          const pkConstraint = /^(?:constraint\s+(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s+)?primary\s+key\s*\(([^)]+)\)/i.exec(item);
          if (pkConstraint) {
            const pkCols = pkConstraint[1]!.split(",").map((c) => unquoteIdent(c));
            tableDef.primaryKeyColumns = pkCols;
            for (const pkc of pkCols) {
              const colObj = tableDef.columns.get(pkc);
              if (colObj) {
                colObj.isPrimaryKey = true;
                colObj.nullable = false;
              }
            }
            continue;
          }
          const fkConstraint = /^(?:constraint\s+(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s+)?foreign\s+key\s*\(([^)]+)\)\s*references\s+((?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)(?:\.(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*))?)\s*\(([^)]+)\)/i.exec(item);
          if (fkConstraint) {
            const cols = fkConstraint[1]!.split(",").map((c) => unquoteIdent(c));
            const ref = splitQualifiedName(fkConstraint[2]!, defaultSchema);
            const refCols = fkConstraint[3]!.split(",").map((c) => unquoteIdent(c));
            tableDef.foreignKeys.push({
              columns: cols,
              refSchema: ref.schema,
              refTable: ref.name,
              refColumns: refCols,
            });
            continue;
          }
          if (/^(?:constraint|unique|check|exclude|like)\b/i.test(item)) {
            continue;
          }
          const parsedCol = parseColumnDefinition(item);
          if (parsedCol) {
            tableDef.columns.set(parsedCol.col.name, parsedCol.col);
            if (parsedCol.col.isPrimaryKey && !tableDef.primaryKeyColumns.includes(parsedCol.col.name)) {
              tableDef.primaryKeyColumns.push(parsedCol.col.name);
            }
            if (parsedCol.inlineFk) {
              tableDef.foreignKeys.push({
                columns: [parsedCol.col.name],
                refSchema: parsedCol.inlineFk.refSchema ?? defaultSchema,
                refTable: parsedCol.inlineFk.refTable,
                refColumns: [parsedCol.inlineFk.refColumn],
              });
            }
          }
        }
        continue;
      }

      // 3. ALTER TABLE ... ADD/DROP COLUMN or ADD FOREIGN KEY
      const alterMatch = /^alter\s+table\s+(?:only\s+)?(?:if\s+exists\s+)?((?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)(?:\.(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*))?)\s+([\s\S]+)$/i.exec(stmt);
      if (alterMatch) {
        const target = splitQualifiedName(alterMatch[1]!, defaultSchema);
        const tableDef = tables.get(`${target.schema}.${target.name}`);
        if (!tableDef) continue;
        for (const action of splitTopLevelCommas(alterMatch[2]!)) {
          const addColMatch = /^add\s+(?:column\s+)?(?:if\s+not\s+exists\s+)?([\s\S]+)$/i.exec(action);
          if (addColMatch && !/^(?:constraint|primary|foreign|unique|check)\b/i.test(addColMatch[1]!.trim())) {
            const parsedCol = parseColumnDefinition(addColMatch[1]!);
            if (parsedCol) {
              tableDef.columns.set(parsedCol.col.name, parsedCol.col);
              if (parsedCol.inlineFk) {
                tableDef.foreignKeys.push({
                  columns: [parsedCol.col.name],
                  refSchema: parsedCol.inlineFk.refSchema ?? defaultSchema,
                  refTable: parsedCol.inlineFk.refTable,
                  refColumns: [parsedCol.inlineFk.refColumn],
                });
              }
            }
            continue;
          }
          const dropColMatch = /^drop\s+(?:column\s+)?(?:if\s+exists\s+)?("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)/i.exec(action);
          if (dropColMatch) {
            tableDef.columns.delete(unquoteIdent(dropColMatch[1]!));
            continue;
          }
          const addFkMatch = /^add\s+(?:constraint\s+(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s+)?foreign\s+key\s*\(([^)]+)\)\s*references\s+((?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)(?:\.(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*))?)\s*\(([^)]+)\)/i.exec(action);
          if (addFkMatch) {
            const cols = addFkMatch[1]!.split(",").map((c) => unquoteIdent(c));
            const ref = splitQualifiedName(addFkMatch[2]!, defaultSchema);
            const refCols = addFkMatch[3]!.split(",").map((c) => unquoteIdent(c));
            tableDef.foreignKeys.push({
              columns: cols,
              refSchema: ref.schema,
              refTable: ref.name,
              refColumns: refCols,
            });
          }
        }
        continue;
      }

      // 4. DROP POLICY [IF EXISTS] <name> ON <table>
      const dropPolMatch = /^drop\s+policy\s+(?:if\s+exists\s+)?("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s+on\s+((?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)(?:\.(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*))?)/i.exec(stmt);
      if (dropPolMatch) {
        const polName = unquoteIdent(dropPolMatch[1]!);
        const target = splitQualifiedName(dropPolMatch[2]!, defaultSchema);
        tables.get(`${target.schema}.${target.name}`)?.policies.delete(polName);
        continue;
      }

      // 5. CREATE POLICY <name> ON <table> ...
      if (/^create\s+policy\b/i.test(stmt)) {
        const parsedPol = parseCreatePolicyStatement(stmt, defaultSchema);
        if (parsedPol) {
          const tableDef = tables.get(parsedPol.tableKey);
          if (tableDef) {
            tableDef.policies.set(parsedPol.policy.name, parsedPol.policy);
          }
        }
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
      const typeToken = `${mapped.zType}${mapped.array ? "[]" : mapped.zType && col.nullable && !pkCols.includes(col.name) ? "?" : ""}`;
      const attrs: string[] = [];
      if (pkCols.length === 1 && pkCols[0] === col.name) {
        attrs.push("@id");
      }
      const defAttr = translateDefaultAttr(col.defaultExpr, mapped.zType, mapped.isEnum);
      if (defAttr) attrs.push(defAttr);
      if (col.name === "updated_at" && mapped.zType === "DateTime") {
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

    if (pkCols.length > 1) {
      const pkFields = pkCols.map((c) => colMap.get(c) ?? c);
      lines.push(`  @@id([${pkFields.join(", ")}])`);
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
      const allowAttr = tryTranslatePolicyToZModelAllow(pol, colMap, authClaimsUsed);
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
