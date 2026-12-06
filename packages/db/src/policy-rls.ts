/**
 * Project ZModel row policies into PostgreSQL RLS for the Postrust role.
 *
 * Supports table-level @@allow/@@deny predicates, explicit @relation(fields,
 * references) traversal predicates (emitted as correlated EXISTS subqueries),
 * and unconditional field-level @deny("read"|"update", true) column revokes.
 * Conditional field @deny, implicit relations without @relation(fields, references),
 * and unsupported expressions fail closed instead of being omitted.
 */

export class PolicyRlsError extends Error {
  readonly code = "policy-rls-unsupported" as const;
  constructor(message: string) {
    super(message);
    this.name = "PolicyRlsError";
  }
}

export type PolicySqlCommand = "select" | "insert" | "update" | "delete" | "all";
export type ColumnDenyPrivilege = "SELECT" | "UPDATE";

export interface ProjectedPolicySpec {
  readonly schema: string;
  readonly table: string;
  readonly name: string;
  readonly command: PolicySqlCommand;
  readonly role: string;
  readonly permissive: boolean;
  readonly usingExpr?: string;
  readonly checkExpr?: string;
}

export interface ProjectedColumnDeny {
  readonly schema: string;
  readonly table: string;
  readonly column: string;
  readonly privilege: ColumnDenyPrivilege;
  readonly role: string;
}

export interface EmitPolicyRlsOptions {
  role?: string;
  forceRls?: boolean;
  grants?: boolean;
}

export interface EmittedPolicyRls {
  readonly role: string;
  readonly forceRls: boolean;
  readonly sql: string;
  readonly statements: readonly string[];
  readonly policies: readonly ProjectedPolicySpec[];
  readonly columnDenies: readonly ProjectedColumnDeny[];
}

const ROLE = /^[a-z_][a-z0-9_]{0,62}$/;
const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SCALAR = new Set(["String", "Int", "BigInt", "Boolean"]);
const OPERATIONS = ["read", "create", "update", "delete", "all"] as const;
type Operation = typeof OPERATIONS[number];
type ScalarType = "string" | "number" | "boolean";

interface FieldDenyRule {
  operation: Operation;
  expr: Expr;
}

interface FieldInfo {
  column: string;
  type: ScalarType | "other";
  relation: boolean;
  isArray: boolean;
  targetModel?: string;
  relationFields?: readonly string[];
  relationReferences?: readonly string[];
  fieldDenies: readonly FieldDenyRule[];
}

interface ModelInfo {
  name: string;
  schema: string;
  table: string;
  fields: Map<string, FieldInfo>;
}

type Expr =
  | { type: "bool"; value: boolean }
  | { type: "null" }
  | { type: "string"; value: string }
  | { type: "number"; value: string }
  | { type: "auth" }
  | { type: "auth-field"; name: string }
  | { type: "field"; name: string }
  | { type: "relation-path"; segments: readonly string[] }
  | { type: "not"; expr: Expr }
  | { type: "binary"; op: "&&" | "||" | "==" | "!="; left: Expr; right: Expr };

type Token =
  | { kind: "id"; value: string }
  | { kind: "str"; value: string }
  | { kind: "num"; value: string }
  | { kind: "op"; value: "&&" | "||" | "==" | "!=" }
  | { kind: "punct"; value: "(" | ")" | "!" | "." | "," };

function fail(message: string): never {
  throw new PolicyRlsError(message);
}

function quoteIdent(value: string): string {
  if (!IDENT.test(value) || value.length > 63) fail(`Unsupported SQL identifier '${value}'`);
  return `"${value.replaceAll('"', '""')}"`;
}

function stripComments(source: string): string {
  let out = "";
  let quote: "'" | "\"" | undefined;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]!;
    if (quote) {
      out += char;
      if (char === "\\") {
        const next = source[index + 1];
        if (next === undefined) fail("Unterminated string in ZModel");
        out += next;
        index += 1;
        continue;
      }
      if (char === quote) quote = undefined;
      continue;
    }
    if (char === "'" || char === "\"") {
      quote = char;
      out += char;
      continue;
    }
    if (char === "/" && source[index + 1] === "/") {
      while (index < source.length && source[index] !== "\n") index += 1;
      out += "\n";
      continue;
    }
    if (char === "/" && source[index + 1] === "*") {
      index += 2;
      while (index < source.length && !(source[index] === "*" && source[index + 1] === "/")) index += 1;
      if (source[index] !== "*") fail("Unterminated comment in ZModel");
      index += 1;
      out += " ";
      continue;
    }
    out += char;
  }
  if (quote) fail("Unterminated string in ZModel");
  return out;
}

function blocks(source: string): Array<{ kind: string; name: string; body: string }> {
  const found: Array<{ kind: string; name: string; body: string }> = [];
  let quote: "'" | "\"" | undefined;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]!;
    if (quote) {
      if (char === "\\") index += 1;
      else if (char === quote) quote = undefined;
      continue;
    }
    if (char === "'" || char === "\"") {
      quote = char;
      continue;
    }
    if (!/[A-Za-z_]/.test(char)) continue;
    const previous = source[index - 1];
    if (previous && /[A-Za-z0-9_]/.test(previous)) continue;
    let end = index;
    while (end < source.length && /[A-Za-z0-9_]/.test(source[end]!)) end += 1;
    const kind = source.slice(index, end);
    if (!["model", "type", "enum", "datasource", "plugin"].includes(kind)) {
      index = end - 1;
      continue;
    }
    while (end < source.length && /\s/.test(source[end]!)) end += 1;
    const nameStart = end;
    while (end < source.length && /[A-Za-z0-9_]/.test(source[end]!)) end += 1;
    if (nameStart === end) fail(`Expected a name after ${kind}`);
    const name = source.slice(nameStart, end);
    while (end < source.length && /\s/.test(source[end]!)) end += 1;
    if (source[end] !== "{") fail(`Expected a block after ${kind} ${name}`);
    let depth = 0;
    let bodyQuote: "'" | "\"" | undefined;
    const bodyStart = end + 1;
    for (let cursor = end; cursor < source.length; cursor += 1) {
      const current = source[cursor]!;
      if (bodyQuote) {
        if (current === "\\") cursor += 1;
        else if (current === bodyQuote) bodyQuote = undefined;
        continue;
      }
      if (current === "'" || current === "\"") {
        bodyQuote = current;
        continue;
      }
      if (current === "{") depth += 1;
      if (current === "}") {
        depth -= 1;
        if (depth === 0) {
          found.push({ kind, name, body: source.slice(bodyStart, cursor) });
          index = cursor;
          break;
        }
      }
    }
    if (depth !== 0) fail(`Unterminated ${kind} ${name}`);
  }
  return found;
}

function splitStatements(body: string): string[] {
  const parts: string[] = [];
  let current = "";
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let quote: "'" | "\"" | undefined;
  const push = () => {
    if (current.trim()) parts.push(current.trim());
    current = "";
  };
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index]!;
    if (quote) {
      current += char;
      if (char === "\\") {
        const next = body[index + 1];
        if (next === undefined) fail("Unterminated string in ZModel");
        current += next;
        index += 1;
        continue;
      }
      if (char === quote) quote = undefined;
      continue;
    }
    if (char === "'" || char === "\"") {
      quote = char;
      current += char;
      continue;
    }
    if (char === "(") paren += 1;
    else if (char === ")") paren -= 1;
    else if (char === "[") bracket += 1;
    else if (char === "]") bracket -= 1;
    else if (char === "{") brace += 1;
    else if (char === "}") brace -= 1;
    if (paren < 0 || bracket < 0 || brace < 0) fail("Unbalanced model syntax");
    if (char === "@" && body[index + 1] === "@" && paren === 0 && bracket === 0 && brace === 0 && current.trim()) {
      push();
      current = "@@";
      index += 1;
      continue;
    }
    if (char === "\n" && paren === 0 && bracket === 0 && brace === 0) {
      push();
      continue;
    }
    current += char;
  }
  if (quote || paren !== 0 || bracket !== 0 || brace !== 0) fail("Unbalanced model syntax");
  push();
  return parts;
}

function attribute(statement: string): { name: string; args: string } | undefined {
  const matched = /^@@([A-Za-z_][A-Za-z0-9_]*)\s*(?:\(([\s\S]*)\))?\s*$/.exec(statement);
  if (!matched) return;
  return { name: matched[1]!, args: matched[2] ?? "" };
}

function mappedName(args: string, label: string): string {
  const tokens = tokenize(args, label);
  if (tokens.length !== 1 || tokens[0]?.kind !== "str" || !IDENT.test(tokens[0].value)) {
    fail(`${label} requires one identifier string`);
  }
  return tokens[0].value;
}

function tokenize(input: string, label: string): Token[] {
  const tokens: Token[] = [];
  for (let index = 0; index < input.length; index += 1) {
    const char = input[index]!;
    if (/\s/.test(char)) continue;
    if (char === "'" || char === "\"") {
      let value = "";
      index += 1;
      while (index < input.length && input[index] !== char) {
        if (input[index] === "\\") {
          const next = input[index + 1];
          if (next === undefined) fail(`${label} has a bad string escape`);
          value += next;
          index += 2;
          continue;
        }
        value += input[index];
        index += 1;
      }
      if (input[index] !== char) fail(`${label} has an unterminated string`);
      tokens.push({ kind: "str", value });
      continue;
    }
    if (/[0-9]/.test(char)) {
      let value = "";
      while (index < input.length && /[0-9]/.test(input[index]!)) {
        value += input[index];
        index += 1;
      }
      if (input[index] === ".") fail(`${label} has an unsupported numeric literal`);
      tokens.push({ kind: "num", value });
      index -= 1;
      continue;
    }
    const pair = input.slice(index, index + 2);
    if (pair === "&&" || pair === "||" || pair === "==" || pair === "!=") {
      tokens.push({ kind: "op", value: pair });
      index += 1;
      continue;
    }
    if (char === "(" || char === ")" || char === "!" || char === "." || char === ",") {
      tokens.push({ kind: "punct", value: char });
      continue;
    }
    if (/[A-Za-z_]/.test(char)) {
      let value = "";
      while (index < input.length && /[A-Za-z0-9_]/.test(input[index]!)) {
        value += input[index];
        index += 1;
      }
      tokens.push({ kind: "id", value });
      index -= 1;
      continue;
    }
    fail(`${label} contains unsupported syntax '${char}'`);
  }
  return tokens;
}

class ExpressionParser {
  private index = 0;
  constructor(private readonly tokens: readonly Token[], private readonly label: string) {}
  parse(): Expr {
    const expr = this.parseOr();
    if (this.index !== this.tokens.length) fail(`${this.label} has unsupported trailing syntax`);
    return expr;
  }
  private peek(): Token | undefined {
    return this.tokens[this.index];
  }
  private take(): Token {
    const token = this.tokens[this.index];
    if (!token) fail(`${this.label} ended early`);
    this.index += 1;
    return token;
  }
  private parseOr(): Expr {
    let left = this.parseAnd();
    while (this.peek()?.kind === "op" && this.peek()?.value === "||") {
      this.take();
      left = { type: "binary", op: "||", left, right: this.parseAnd() };
    }
    return left;
  }
  private parseAnd(): Expr {
    let left = this.parseCmp();
    while (this.peek()?.kind === "op" && this.peek()?.value === "&&") {
      this.take();
      left = { type: "binary", op: "&&", left, right: this.parseCmp() };
    }
    return left;
  }
  private parseCmp(): Expr {
    const left = this.parseUnary();
    const op = this.peek();
    if (op?.kind === "op" && (op.value === "==" || op.value === "!=")) {
      this.take();
      return { type: "binary", op: op.value, left, right: this.parseUnary() };
    }
    return left;
  }
  private parseUnary(): Expr {
    if (this.peek()?.kind === "punct" && this.peek()?.value === "!") {
      this.take();
      return { type: "not", expr: this.parseUnary() };
    }
    return this.parsePost();
  }
  private parsePost(): Expr {
    let expr = this.parseAtom();
    while (this.peek()?.kind === "punct" && this.peek()?.value === ".") {
      this.take();
      const member = this.take();
      if (member.kind !== "id") fail(`${this.label} expected a member name`);
      if (expr.type === "auth") expr = { type: "auth-field", name: member.value };
      else if (expr.type === "field") expr = { type: "relation-path", segments: [expr.name, member.value] };
      else if (expr.type === "relation-path") expr = { type: "relation-path", segments: [...expr.segments, member.value] };
      else fail(`${this.label} has unsupported member access`);
    }
    return expr;
  }
  private parseAtom(): Expr {
    const token = this.take();
    if (token.kind === "punct" && token.value === "(") {
      const expr = this.parseOr();
      const close = this.take();
      if (close.kind !== "punct" || close.value !== ")") fail(`${this.label} expected ')'`);
      return expr;
    }
    if (token.kind === "str") return { type: "string", value: token.value };
    if (token.kind === "num") return { type: "number", value: token.value };
    if (token.kind === "id" && token.value === "true") return { type: "bool", value: true };
    if (token.kind === "id" && token.value === "false") return { type: "bool", value: false };
    if (token.kind === "id" && token.value === "null") return { type: "null" };
    if (token.kind === "id") {
      if (this.peek()?.kind === "punct" && this.peek()?.value === "(") {
        this.take();
        if (this.peek()?.kind === "punct" && this.peek()?.value === ")") this.take();
        else fail(`${this.label} function '${token.value}' cannot be emitted as RLS`);
        if (token.value !== "auth") fail(`${this.label} function '${token.value}' cannot be emitted as RLS`);
        return { type: "auth" };
      }
      return { type: "field", name: token.value };
    }
    fail(`${this.label} contains unsupported syntax`);
  }
}

function parseExpression(input: string, label: string): Expr {
  return new ExpressionParser(tokenize(input, label), label).parse();
}

function fieldType(typeName: string, enums: ReadonlySet<string>): FieldInfo["type"] {
  if (typeName === "String" || enums.has(typeName)) return "string";
  if (typeName === "Int" || typeName === "BigInt") return "number";
  if (typeName === "Boolean") return "boolean";
  return "other";
}

function extractFieldAttributes(statement: string): Array<{ name: string; args: string }> {
  const attrs: Array<{ name: string; args: string }> = [];
  let quote: "'" | "\"" | undefined;
  let paren = 0;
  let bracket = 0;
  for (let index = 0; index < statement.length; index += 1) {
    const char = statement[index]!;
    if (quote) {
      if (char === "\\") index += 1;
      else if (char === quote) quote = undefined;
      continue;
    }
    if (char === "'" || char === "\"") { quote = char; continue; }
    if (char === "(") { paren += 1; continue; }
    if (char === ")") { paren -= 1; continue; }
    if (char === "[") { bracket += 1; continue; }
    if (char === "]") { bracket -= 1; continue; }
    if (char === "@" && paren === 0 && bracket === 0) {
      if (statement[index + 1] === "@") {
        index += 1;
        continue;
      }
      let end = index + 1;
      while (end < statement.length && /[A-Za-z0-9_]/.test(statement[end]!)) end += 1;
      const name = statement.slice(index + 1, end);
      if (!name) continue;
      let cursor = end;
      while (cursor < statement.length && /\s/.test(statement[cursor]!)) cursor += 1;
      if (statement[cursor] === "(") {
        let depth = 0;
        let argQuote: "'" | "\"" | undefined;
        const start = cursor + 1;
        let argEnd = start;
        for (; cursor < statement.length; cursor += 1) {
          const inner = statement[cursor]!;
          if (argQuote) {
            if (inner === "\\") cursor += 1;
            else if (inner === argQuote) argQuote = undefined;
            continue;
          }
          if (inner === "'" || inner === "\"") { argQuote = inner; continue; }
          if (inner === "(") depth += 1;
          else if (inner === ")") {
            depth -= 1;
            if (depth === 0) { argEnd = cursor; break; }
          }
        }
        attrs.push({ name, args: statement.slice(start, argEnd) });
        index = cursor;
      } else {
        attrs.push({ name, args: "" });
        index = end - 1;
      }
    }
  }
  return attrs;
}

function splitTopLevelCommas(text: string): string[] {
  const items: string[] = [];
  let start = 0;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let quote: "'" | "\"" | undefined;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (quote) {
      if (char === "\\") index += 1;
      else if (char === quote) quote = undefined;
      continue;
    }
    if (char === "'" || char === "\"") { quote = char; continue; }
    if (char === "(") paren += 1;
    else if (char === ")") paren -= 1;
    else if (char === "[") bracket += 1;
    else if (char === "]") bracket -= 1;
    else if (char === "{") brace += 1;
    else if (char === "}") brace -= 1;
    else if (char === "," && paren === 0 && bracket === 0 && brace === 0) {
      items.push(text.slice(start, index).trim());
      start = index + 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail) items.push(tail);
  return items;
}

function parseIdentList(raw: string): string[] | undefined {
  const matched = /^\[\s*([^\]]*)\s*\]$/.exec(raw.trim());
  if (!matched) return;
  const body = matched[1]!.trim();
  if (!body) return;
  const parts = body.split(",").map(item => item.trim());
  if (parts.some(item => !IDENT.test(item))) return;
  return parts;
}

function parseRelationAttribute(args: string): { fields: readonly string[]; references: readonly string[] } | undefined {
  let fields: string[] | undefined;
  let references: string[] | undefined;
  for (const part of splitTopLevelCommas(args)) {
    const named = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([\s\S]+)$/.exec(part);
    if (!named) continue;
    if (named[1] === "fields") fields = parseIdentList(named[2]!);
    else if (named[1] === "references") references = parseIdentList(named[2]!);
  }
  if (!fields || !references || fields.length === 0 || fields.length !== references.length) return;
  return { fields, references };
}

function readFields(body: string, enums: ReadonlySet<string>, label: string): Map<string, FieldInfo> {
  const fields = new Map<string, FieldInfo>();
  for (const statement of splitStatements(body)) {
    if (statement.startsWith("@@") || statement.startsWith("@")) continue;
    const matched = /^([A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*)(\[\])?/.exec(statement);
    if (!matched) continue;
    const name = matched[1]!;
    const typeName = matched[2]!;
    const isArray = matched[3] === "[]";
    let column = name;
    let relationFields: readonly string[] | undefined;
    let relationReferences: readonly string[] | undefined;
    const fieldDenies: FieldDenyRule[] = [];
    for (const attr of extractFieldAttributes(statement)) {
      if (attr.name === "map") {
        const map = /^\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')\s*$/.exec(attr.args);
        if (!map) fail(`${label} maps '${name}' to an unsupported column`);
        const literal = map[1]!;
        column = literal.slice(1, -1).replaceAll("\\\\", "\\").replaceAll("\\'", "'").replaceAll('\\"', '"');
        if (!IDENT.test(column)) fail(`${label} maps '${name}' to an unsupported column`);
      } else if (attr.name === "relation") {
        const rel = parseRelationAttribute(attr.args);
        if (rel) {
          relationFields = rel.fields;
          relationReferences = rel.references;
        }
      } else if (attr.name === "deny") {
        fieldDenies.push(policyArgs(attr.args, `${label}.${name} @deny`));
      }
    }
    const relation = isArray || (!SCALAR.has(typeName) && !enums.has(typeName));
    fields.set(name, {
      column,
      type: relation ? "other" : fieldType(typeName, enums),
      relation,
      isArray,
      ...(relation ? { targetModel: typeName } : {}),
      ...(relationFields ? { relationFields } : {}),
      ...(relationReferences ? { relationReferences } : {}),
      fieldDenies,
    });
  }
  return fields;
}

function policyArgs(args: string, label: string): { operation: Operation; expr: Expr } {
  const tokens = tokenize(args, label);
  const operation = tokens[0];
  const comma = tokens[1];
  if (!operation || operation.kind !== "str" || !OPERATIONS.includes(operation.value as Operation) || comma?.kind !== "punct" || comma.value !== ",") {
    fail(`${label} requires an operation of read, create, update, delete or all`);
  }
  let depth = 0;
  let start = -1;
  for (let index = 0; index < args.length; index += 1) {
    const char = args[index]!;
    if (char === "'" || char === "\"") {
      const quote = char;
      index += 1;
      while (index < args.length && args[index] !== quote) {
        if (args[index] === "\\") index += 1;
        index += 1;
      }
      continue;
    }
    if (char === "," && depth === 0) {
      start = index + 1;
      break;
    }
    if (char === "(") depth += 1;
    if (char === ")") depth -= 1;
  }
  if (start < 0 || !args.slice(start).trim()) fail(`${label} requires a condition`);
  return { operation: operation.value as Operation, expr: parseExpression(args.slice(start), label) };
}

function sqlLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function claim(name: string): string {
  if (!IDENT.test(name)) fail(`Unsupported auth field '${name}'`);
  return `(auth.jwt() ->> '${name}')`;
}

function requireField(model: ModelInfo, name: string): FieldInfo {
  const field = model.fields.get(name);
  if (!field) fail(`${model.name} policy references unknown field '${name}'`);
  if (field.relation) fail(`${model.name} relation predicate '${name}' cannot be emitted as RLS`);
  if (field.type === "other") fail(`${model.name} field '${name}' cannot be emitted as RLS`);
  return field;
}

interface SqlEmitContext {
  readonly rootModel: ModelInfo;
  readonly models: ReadonlyMap<string, ModelInfo>;
  readonly auth: ReadonlyMap<string, ScalarType | "other">;
  nextRelAlias(): string;
}

function qualifiedTable(model: ModelInfo): string {
  return `${quoteIdent(model.schema)}.${quoteIdent(model.table)}`;
}

function wrapRelationPath(
  segments: readonly string[],
  currentModel: ModelInfo,
  parentQualifier: string,
  ctx: SqlEmitContext,
  leafCondition: (leaf: Operand) => string,
): string {
  if (segments.length < 2) {
    fail(`${ctx.rootModel.name} relation predicate '${segments.join(".")}' cannot be emitted as RLS`);
  }
  const [relName, ...rest] = segments as [string, ...string[]];
  const relField = currentModel.fields.get(relName);
  const pathLabel = segments.join(".");
  if (!relField || !relField.relation || relField.isArray || !relField.targetModel || !relField.relationFields || !relField.relationReferences) {
    fail(`${ctx.rootModel.name} relation predicate '${pathLabel}' cannot be emitted as RLS`);
  }
  const targetModel = ctx.models.get(relField.targetModel);
  if (!targetModel) {
    fail(`${ctx.rootModel.name} relation predicate '${pathLabel}' targets unknown model '${relField.targetModel}'`);
  }
  const alias = quoteIdent(ctx.nextRelAlias());
  const joins = relField.relationFields.map((fkName, index) => {
    const pkName = relField.relationReferences![index]!;
    const fkField = currentModel.fields.get(fkName);
    const pkField = targetModel.fields.get(pkName);
    if (!fkField || fkField.relation || fkField.type === "other" || !pkField || pkField.relation || pkField.type === "other") {
      fail(`${ctx.rootModel.name} relation predicate '${pathLabel}' cannot be emitted as RLS`);
    }
    return `(${alias}.${quoteIdent(pkField.column)} = ${parentQualifier}.${quoteIdent(fkField.column)})`;
  });
  let tailCondition: string;
  if (rest.length === 1) {
    const leafName = rest[0]!;
    const leafField = targetModel.fields.get(leafName);
    if (!leafField || leafField.relation || leafField.type === "other") {
      fail(`${ctx.rootModel.name} relation predicate '${pathLabel}' cannot be emitted as RLS`);
    }
    tailCondition = leafCondition({ sql: `${alias}.${quoteIdent(leafField.column)}`, type: leafField.type });
  } else {
    tailCondition = wrapRelationPath(rest, targetModel, alias, ctx, leafCondition);
  }
  const whereClause = [...joins, tailCondition].join(" AND ");
  return `EXISTS (SELECT 1 FROM ${qualifiedTable(targetModel)} AS ${alias} WHERE ${whereClause})`;
}

function sqlCondition(expr: Expr, ctx: SqlEmitContext): string {
  if (expr.type === "binary" && expr.op === "&&") return `(${sqlCondition(expr.left, ctx)} AND ${sqlCondition(expr.right, ctx)})`;
  if (expr.type === "binary" && expr.op === "||") return `(${sqlCondition(expr.left, ctx)} OR ${sqlCondition(expr.right, ctx)})`;
  if (expr.type === "binary") return sqlCompare(expr, ctx);
  if (expr.type === "not") return `(NOT ${sqlCondition(expr.expr, ctx)})`;
  if (expr.type === "bool") return expr.value ? "TRUE" : "FALSE";
  if (expr.type === "field") {
    const field = requireField(ctx.rootModel, expr.name);
    if (field.type !== "boolean") fail(`${ctx.rootModel.name} field '${expr.name}' is not a boolean policy condition`);
    return `(${quoteIdent(field.column)} = TRUE)`;
  }
  if (expr.type === "relation-path") {
    return wrapRelationPath(expr.segments, ctx.rootModel, qualifiedTable(ctx.rootModel), ctx, leaf => {
      if (leaf.type !== "boolean") fail(`${ctx.rootModel.name} relation field '${expr.segments.join(".")}' is not a boolean policy condition`);
      return `(${leaf.sql} = TRUE)`;
    });
  }
  if (expr.type === "auth-field") {
    if (ctx.auth.get(expr.name) !== "boolean") fail(`${ctx.rootModel.name} auth().${expr.name} is not a boolean policy condition`);
    return `(${claim(expr.name)} = 'true')`;
  }
  if (expr.type === "auth") fail(`${ctx.rootModel.name} auth() must be compared with null`);
  fail(`${ctx.rootModel.name} policy condition cannot be emitted as RLS`);
}

interface Operand { sql: string; type: ScalarType }

function operand(expr: Expr, model: ModelInfo, auth: ReadonlyMap<string, ScalarType | "other">, qualifier?: string): Operand {
  if (expr.type === "string") return { sql: sqlLiteral(expr.value), type: "string" };
  if (expr.type === "number") return { sql: expr.value, type: "number" };
  if (expr.type === "bool") return { sql: expr.value ? "TRUE" : "FALSE", type: "boolean" };
  if (expr.type === "field") {
    const field = requireField(model, expr.name);
    if (field.type === "other") fail(`${model.name} field '${expr.name}' cannot be emitted as RLS`);
    const col = quoteIdent(field.column);
    return { sql: qualifier ? `${qualifier}.${col}` : col, type: field.type };
  }
  if (expr.type === "auth-field") {
    const type = auth.get(expr.name);
    if (type !== "string") fail(`${model.name} auth().${expr.name} cannot be emitted as RLS`);
    return { sql: claim(expr.name), type: "string" };
  }
  fail(`${model.name} comparison cannot be emitted as RLS`);
}

function booleanClaim(expr: Expr, auth: ReadonlyMap<string, ScalarType | "other">): string | undefined {
  if (expr.type !== "auth-field" || auth.get(expr.name) !== "boolean") return;
  return claim(expr.name);
}

function booleanText(expr: Expr): string | undefined {
  if (expr.type === "bool") return expr.value ? "'true'" : "'false'";
  return;
}

function sqlCompare(expr: Extract<Expr, { type: "binary" }>, ctx: SqlEmitContext): string {
  const { rootModel: model, auth } = ctx;
  const op = expr.op === "!=" ? "<>" : "=";
  const authNull = (node: Expr, other: Expr) => node.type === "auth" && other.type === "null";
  if (authNull(expr.left, expr.right) || authNull(expr.right, expr.left)) {
    return expr.op === "!=" ? "(auth.jwt() IS NOT NULL)" : "(auth.jwt() IS NULL)";
  }
  const leftClaim = booleanClaim(expr.left, auth);
  const rightClaim = booleanClaim(expr.right, auth);
  const leftText = booleanText(expr.left);
  const rightText = booleanText(expr.right);
  if (leftClaim && rightText) return `(${leftClaim} ${op} ${rightText})`;
  if (rightClaim && leftText) return `(${rightClaim} ${op} ${leftText})`;
  if (expr.left.type === "null" || expr.right.type === "null" || expr.left.type === "auth" || expr.right.type === "auth") {
    fail(`${model.name} comparison cannot be emitted as RLS`);
  }
  if (expr.left.type === "relation-path" || expr.right.type === "relation-path") {
    if (expr.left.type === "relation-path" && expr.right.type === "relation-path") {
      fail(`${model.name} comparison cannot compare two relation predicates in one expression`);
    }
    const leftIsRel = expr.left.type === "relation-path";
    const segments = expr.left.type === "relation-path"
      ? expr.left.segments
      : expr.right.type === "relation-path"
        ? expr.right.segments
        : [];
    const otherExpr = leftIsRel ? expr.right : expr.left;
    const otherClaim = booleanClaim(otherExpr, auth);
    if (otherClaim) {
      return wrapRelationPath(segments, model, qualifiedTable(model), ctx, leaf => {
        if (leaf.type !== "boolean") fail(`${model.name} compares ${leaf.type} with boolean`);
        return leftIsRel
          ? `(${leaf.sql} ${op} (${otherClaim} = 'true'))`
          : `((${otherClaim} = 'true') ${op} ${leaf.sql})`;
      });
    }
    const other = operand(otherExpr, model, auth, qualifiedTable(model));
    return wrapRelationPath(segments, model, qualifiedTable(model), ctx, leaf => {
      if (leaf.type !== other.type) fail(`${model.name} compares ${leaf.type} with ${other.type}`);
      return leftIsRel
        ? `(${leaf.sql} ${op} ${other.sql})`
        : `(${other.sql} ${op} ${leaf.sql})`;
    });
  }
  if (leftClaim || rightClaim) fail(`${model.name} comparison cannot be emitted as RLS`);
  const left = operand(expr.left, model, auth);
  const right = operand(expr.right, model, auth);
  if (left.type !== right.type) fail(`${model.name} compares ${left.type} with ${right.type}`);
  return `(${left.sql} ${op} ${right.sql})`;
}

function predicate(
  exprs: readonly Expr[],
  rootModel: ModelInfo,
  models: ReadonlyMap<string, ModelInfo>,
  auth: ReadonlyMap<string, ScalarType | "other">,
  joiner: "OR" | "AND",
): string {
  let aliasSeq = 0;
  const ctx: SqlEmitContext = {
    rootModel,
    models,
    auth,
    nextRelAlias: () => `_rel_${aliasSeq++}`,
  };
  return exprs.map(expr => sqlCondition(expr, ctx)).join(` ${joiner} `);
}

function clause(operation: Operation, sql: string, deny: boolean): { clauseSql: string; usingExpr?: string; checkExpr?: string } {
  const condition = deny ? `(NOT (${sql}))` : `(${sql})`;
  if (operation === "create") return { clauseSql: `WITH CHECK ${condition}`, checkExpr: condition };
  if (operation === "read" || operation === "delete") return { clauseSql: `USING ${condition}`, usingExpr: condition };
  return { clauseSql: `USING ${condition} WITH CHECK ${condition}`, usingExpr: condition, checkExpr: condition };
}

function renderPolicyRls(role: string, statements: readonly string[]): string {
  const lines = [
    "-- GENERATED BY supacloud-db policy-rls. Do not edit.",
    `-- ${role} row policies, explicit relation EXISTS predicates and static field @deny column revokes projected from ZModel.`,
    "-- Storage policies and the command host role remain outside this projection unless explicitly enabled.",
    "-- The migration ledger must contain every statement below.",
  ];
  if (!statements.length) lines.push("-- no row policies");
  return `${lines.join("\n")}\n${statements.length ? `${statements.join("\n")}\n` : ""}`;
}

function commandOf(operation: Operation): string {
  if (operation === "read") return "SELECT";
  if (operation === "create") return "INSERT";
  if (operation === "update") return "UPDATE";
  if (operation === "delete") return "DELETE";
  return "ALL";
}

function sqlCommandOf(operation: Operation): PolicySqlCommand {
  if (operation === "read") return "select";
  if (operation === "create") return "insert";
  if (operation === "update") return "update";
  if (operation === "delete") return "delete";
  return "all";
}

/** Emit RLS for one ZModel. The role defaults to the Postrust `authenticated` role. */
export function emitPolicyRls(source: string, options?: EmitPolicyRlsOptions): EmittedPolicyRls {
  const role = options?.role ?? "authenticated";
  const forceRls = options?.forceRls === true;
  const emitGrants = options?.grants === true;
  if (!ROLE.test(role)) fail("RLS role must be a lowercase identifier");
  const parsed = blocks(stripComments(source));
  const enums = new Set(parsed.filter(block => block.kind === "enum").map(block => block.name));
  const authBlock = parsed.find(block => block.kind === "type" && splitStatements(block.body).some(statement => attribute(statement)?.name === "auth"));
  const auth = new Map<string, ScalarType | "other">();
  if (authBlock) {
    for (const [name, field] of readFields(authBlock.body, enums, authBlock.name)) {
      if (field.relation) fail(`${authBlock.name}.${name} cannot be an auth claim`);
      auth.set(name, field.type);
    }
  }

  interface ParsedModelBlock {
    model: ModelInfo;
    allows: Map<Operation, Expr[]>;
    denies: Map<Operation, Expr[]>;
  }

  const modelBlocks: ParsedModelBlock[] = [];
  const models = new Map<string, ModelInfo>();
  for (const block of parsed.filter(item => item.kind === "model")) {
    const fields = readFields(block.body, enums, block.name);
    let schema = "public";
    let table = block.name;
    const allows = new Map<Operation, Expr[]>();
    const denies = new Map<Operation, Expr[]>();
    for (const statement of splitStatements(block.body)) {
      const attr = attribute(statement);
      if (!attr) continue;
      if (attr.name === "map") table = mappedName(attr.args, `${block.name} @@map`);
      else if (attr.name === "schema") schema = mappedName(attr.args, `${block.name} @@schema`);
      else if (attr.name === "allow" || attr.name === "deny") {
        const policy = policyArgs(attr.args, `${block.name} @@${attr.name}`);
        const target = attr.name === "allow" ? allows : denies;
        target.set(policy.operation, [...(target.get(policy.operation) ?? []), policy.expr]);
      }
    }
    const model: ModelInfo = { name: block.name, schema, table, fields };
    models.set(block.name, model);
    modelBlocks.push({ model, allows, denies });
  }

  const statements: string[] = [];
  const policies: ProjectedPolicySpec[] = [];
  const columnDenies: ProjectedColumnDeny[] = [];
  let needsRole = false;

  for (const { model, allows, denies } of modelBlocks) {
    const hasFieldDenies = [...model.fields.values()].some(field => field.fieldDenies.length > 0);
    if (!allows.size && !denies.size && !hasFieldDenies) continue;
    if (!authBlock && [...allows.values(), ...denies.values()].some(items => items.some(usesAuth))) {
      fail(`${model.name} uses auth() without an @@auth() type`);
    }
    needsRole = true;
    const qualified = qualifiedTable(model);

    if (allows.size || denies.size) {
      statements.push(`ALTER TABLE ${qualified} ENABLE ROW LEVEL SECURITY;`);
      if (forceRls) {
        statements.push(`ALTER TABLE ${qualified} FORCE ROW LEVEL SECURITY;`);
      }
      for (const operation of OPERATIONS) {
        const allowed = allows.get(operation) ?? [];
        const denied = denies.get(operation) ?? [];
        const command = commandOf(operation);
        const sqlCommand = sqlCommandOf(operation);
        if (allowed.length) {
          const name = `${model.table}_${command.toLowerCase()}`;
          if (name.length > 63) fail(`${model.name} policy name '${name}' exceeds 63 characters`);
          const built = clause(operation, predicate(allowed, model, models, auth, "OR"), false);
          statements.push(`DROP POLICY IF EXISTS ${quoteIdent(name)} ON ${qualified};`);
          statements.push(`CREATE POLICY ${quoteIdent(name)} ON ${qualified} FOR ${command} TO ${quoteIdent(role)} ${built.clauseSql};`);
          policies.push({
            schema: model.schema,
            table: model.table,
            name,
            command: sqlCommand,
            role,
            permissive: true,
            ...(built.usingExpr !== undefined ? { usingExpr: built.usingExpr } : {}),
            ...(built.checkExpr !== undefined ? { checkExpr: built.checkExpr } : {}),
          });
        }
        if (denied.length) {
          const name = `${model.table}_${command.toLowerCase()}_deny`;
          if (name.length > 63) fail(`${model.name} policy name '${name}' exceeds 63 characters`);
          const built = clause(operation, predicate(denied, model, models, auth, "OR"), true);
          statements.push(`DROP POLICY IF EXISTS ${quoteIdent(name)} ON ${qualified};`);
          statements.push(`CREATE POLICY ${quoteIdent(name)} ON ${qualified} AS RESTRICTIVE FOR ${command} TO ${quoteIdent(role)} ${built.clauseSql};`);
          policies.push({
            schema: model.schema,
            table: model.table,
            name,
            command: sqlCommand,
            role,
            permissive: false,
            ...(built.usingExpr !== undefined ? { usingExpr: built.usingExpr } : {}),
            ...(built.checkExpr !== undefined ? { checkExpr: built.checkExpr } : {}),
          });
        }
      }
    }

    const deniedReadColumns = new Set<string>();
    const deniedUpdateColumns = new Set<string>();
    for (const [fieldName, field] of model.fields) {
      for (const deny of field.fieldDenies) {
        if ((deny.operation !== "read" && deny.operation !== "update") || deny.expr.type !== "bool" || deny.expr.value !== true) {
          fail(`${model.name}.${fieldName} field-level @deny('${deny.operation}', ...) cannot be projected unless it is an unconditional read/update true rule`);
        }
        const privilege: ColumnDenyPrivilege = deny.operation === "read" ? "SELECT" : "UPDATE";
        if (privilege === "SELECT") deniedReadColumns.add(field.column);
        else deniedUpdateColumns.add(field.column);
        columnDenies.push({
          schema: model.schema,
          table: model.table,
          column: field.column,
          privilege,
          role,
        });
        statements.push(`REVOKE ${privilege} (${quoteIdent(field.column)}) ON ${qualified} FROM ${quoteIdent(role)};`);
      }
    }

    if (emitGrants && allows.size) {
      const scalarColumns = [...model.fields.values()].filter(field => !field.relation).map(field => field.column);
      const grantOps = new Set<Operation>();
      for (const op of OPERATIONS) {
        if ((allows.get(op) ?? []).length > 0) grantOps.add(op);
      }
      if (grantOps.has("all")) {
        grantOps.delete("all");
        for (const op of ["read", "create", "update", "delete"] as const) grantOps.add(op);
      }
      for (const op of grantOps) {
        if (op === "read") {
          const allowedCols = scalarColumns.filter(col => !deniedReadColumns.has(col));
          if (deniedReadColumns.size > 0) {
            if (allowedCols.length > 0) {
              statements.push(`GRANT SELECT (${allowedCols.map(quoteIdent).join(", ")}) ON ${qualified} TO ${quoteIdent(role)};`);
            }
          } else {
            statements.push(`GRANT SELECT ON ${qualified} TO ${quoteIdent(role)};`);
          }
        } else if (op === "update") {
          const allowedCols = scalarColumns.filter(col => !deniedUpdateColumns.has(col));
          if (deniedUpdateColumns.size > 0) {
            if (allowedCols.length > 0) {
              statements.push(`GRANT UPDATE (${allowedCols.map(quoteIdent).join(", ")}) ON ${qualified} TO ${quoteIdent(role)};`);
            }
          } else {
            statements.push(`GRANT UPDATE ON ${qualified} TO ${quoteIdent(role)};`);
          }
        } else if (op === "create") {
          statements.push(`GRANT INSERT ON ${qualified} TO ${quoteIdent(role)};`);
        } else if (op === "delete") {
          statements.push(`GRANT DELETE ON ${qualified} TO ${quoteIdent(role)};`);
        }
      }
    }
  }

  if (needsRole) {
    statements.unshift(`DO $supacloud_policy_rls$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = ${sqlLiteral(role)}) THEN CREATE ROLE ${quoteIdent(role)} NOLOGIN; END IF; END $supacloud_policy_rls$;`);
  }
  return {
    role,
    forceRls,
    statements,
    policies,
    columnDenies,
    sql: renderPolicyRls(role, statements),
  };
}

function usesAuth(expr: Expr): boolean {
  if (expr.type === "auth" || expr.type === "auth-field") return true;
  if (expr.type === "not") return usesAuth(expr.expr);
  if (expr.type === "binary") return usesAuth(expr.left) || usesAuth(expr.right);
  return false;
}

export function combinePolicyRls(parts: readonly EmittedPolicyRls[]): EmittedPolicyRls {
  const role = parts[0]?.role ?? "authenticated";
  if (parts.some(part => part.role !== role)) fail("Policy RLS projections must use one role");
  const forceRls = parts.some(part => part.forceRls);
  const statements: string[] = [];
  const policies: ProjectedPolicySpec[] = [];
  const columnDenies: ProjectedColumnDeny[] = [];
  const names = new Set<string>();
  for (const part of parts) {
    for (const statement of part.statements) {
      if (statement.startsWith("DO $supacloud_policy_rls$") && statements.some(item => item.startsWith("DO $supacloud_policy_rls$"))) continue;
      const created = /^CREATE POLICY "([^"]+)" /.exec(statement);
      if (created) {
        if (names.has(created[1]!)) fail(`Duplicate emitted policy '${created[1]}'`);
        names.add(created[1]!);
      }
      statements.push(statement);
    }
    policies.push(...part.policies);
    columnDenies.push(...part.columnDenies);
  }
  return { role, forceRls, statements, policies, columnDenies, sql: renderPolicyRls(role, statements) };
}

function normalizeDivergenceSql(sql: string): string {
  return sql.replace(/\s+/g, " ").replace(/"([a-z_][a-z0-9_]*)"/g, "$1").trim();
}

/** Statements from the model projection that the migration ledger does not contain. */
export function policyRlsDivergence(emitted: EmittedPolicyRls, migrations: readonly string[]): string[] {
  const blob = normalizeDivergenceSql(migrations.join("\n"));
  return emitted.statements.filter(statement => !blob.includes(normalizeDivergenceSql(statement)));
}
