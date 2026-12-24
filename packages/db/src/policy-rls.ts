/**
 * Project ZModel row policies (and optional per-table composite SQL policy files)
 * into PostgreSQL RLS, column-scoped GRANT/REVOKE, and incremental forward diffs.
 *
 * Supports:
 * - Table-level @@allow / @@deny predicates
 * - `in [...]` scalar & enum membership predicates (plus `!(... in [...])`)
 * - Explicit to-one `@relation(fields, references)` traversal predicates (`EXISTS`)
 * - Explicit 1-to-many `items?[...]` (`some` -> `EXISTS`) and `items![...]` (`every` -> `NOT EXISTS`) collection predicates
 * - Unconditional field-level `@deny("read"|"update", true)` column revokes
 * - Multi-role projection (e.g. `roles: ["anon", "authenticated"]`) via exact NNF + Kleene 3-valued specialization
 * - `(SELECT (auth.jwt() ->> '...'))` PostgreSQL InitPlan hoisting
 * - Per-table `@@meta("supacloud:rls", "sql")` + `db/policies/<table>.sql` composite schema escape hatch
 * - `libpg-query` PostgreSQL 18 AST migration folding and incremental RLS diff generation
 */

import type { Node } from "libpg-query";
import { normalizePgPolicyExpr } from "./reconcile";
import { normalizeZModelFirstClassRlsAttributes } from "./zmodel-ir";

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
  /** Optional multi-role list (e.g. `["anon", "authenticated"]`). Overrides single `role` when non-empty. */
  roles?: readonly string[];
  forceRls?: boolean;
  grants?: boolean;
  /** Wrap `auth.jwt()` calls in uncorrelated `(SELECT ...)` subqueries for PostgreSQL InitPlan hoisting. Defaults to `true`. */
  initPlan?: boolean;
  /** Optional per-table declarative SQL policy map (`table` or `schema.table` -> SQL text) for composite RLS schemas. */
  customPoliciesSql?: Readonly<Record<string, string>>;
  /** Fail closed if a model declares `@@meta("supacloud:rls", "sql")` without a matching entry in `customPoliciesSql`. */
  requireCustomSql?: boolean;
}

export interface EmittedPolicyRls {
  readonly role: string;
  readonly roles: readonly string[];
  readonly forceRls: boolean;
  readonly sql: string;
  readonly statements: readonly string[];
  readonly policies: readonly ProjectedPolicySpec[];
  readonly columnDenies: readonly ProjectedColumnDeny[];
  readonly customSqlTables: readonly string[];
}

export interface PolicyRlsMigrationDiff {
  readonly hasChanges: boolean;
  readonly addedPolicies: readonly string[];
  readonly updatedPolicies: readonly string[];
  readonly removedPolicies: readonly string[];
  readonly reviewWarnings: readonly string[];
  readonly statements: readonly string[];
  readonly sql: string;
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
  relationName?: string;
  relationFields?: readonly string[];
  relationReferences?: readonly string[];
  /** Resolved child FK fields (on targetModel) and parent referenced fields (on current model) for 1-to-many array relations. */
  inverseChildFields?: readonly string[];
  inverseParentReferences?: readonly string[];
  inverseAmbiguous?: boolean;
  fieldDenies: readonly FieldDenyRule[];
}

interface ModelInfo {
  name: string;
  schema: string;
  table: string;
  customSqlRls: boolean;
  softDeleteColumn?: string;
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
  | { type: "in"; left: Expr; items: readonly Expr[] }
  | { type: "collection"; segments: readonly string[]; quantifier: "some" | "every"; predicate: Expr }
  | { type: "not"; expr: Expr }
  | { type: "binary"; op: "&&" | "||" | "==" | "!="; left: Expr; right: Expr };

type Token =
  | { kind: "id"; value: string }
  | { kind: "str"; value: string }
  | { kind: "num"; value: string }
  | { kind: "op"; value: "&&" | "||" | "==" | "!=" }
  | { kind: "punct"; value: "(" | ")" | "[" | "]" | "!" | "?" | "." | "," };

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

function parseMetaAttribute(args: string, label: string): { key: string; value: string } | undefined {
  const items = splitTopLevelCommas(args);
  if (items.length !== 2) return undefined;
  const kTokens = tokenize(items[0]!, label);
  const vTokens = tokenize(items[1]!, label);
  if (kTokens.length !== 1 || kTokens[0]?.kind !== "str" || vTokens.length !== 1 || vTokens[0]?.kind !== "str") {
    return undefined;
  }
  return { key: kTokens[0].value, value: vTokens[0].value };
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
    if (
      char === "(" || char === ")" || char === "[" || char === "]"
      || char === "!" || char === "?" || char === "." || char === ","
    ) {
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
  private peek(offset = 0): Token | undefined {
    return this.tokens[this.index + offset];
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
    if (op?.kind === "id" && op.value === "in") {
      this.take();
      const open = this.take();
      if (open.kind !== "punct" || open.value !== "[") {
        fail(`${this.label} 'in' operator requires a literal list '[...]'`);
      }
      if (this.peek()?.kind === "punct" && this.peek()?.value === "]") {
        fail(`${this.label} 'in' operator list cannot be empty`);
      }
      const items: Expr[] = [];
      while (true) {
        const item = this.parseUnary();
        if (item.type !== "string" && item.type !== "number" && item.type !== "bool") {
          fail(`${this.label} 'in' operator list only supports scalar literals`);
        }
        items.push(item);
        const next = this.take();
        if (next.kind === "punct" && next.value === "]") break;
        if (next.kind !== "punct" || next.value !== ",") {
          fail(`${this.label} expected ',' or ']' in 'in' list`);
        }
        if (this.peek()?.kind === "punct" && this.peek()?.value === "]") {
          this.take();
          break;
        }
      }
      return { type: "in", left, items };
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
    while (true) {
      if (this.peek()?.kind === "punct" && this.peek()?.value === ".") {
        this.take();
        const member = this.take();
        if (member.kind !== "id") fail(`${this.label} expected a member name`);
        if (expr.type === "auth") expr = { type: "auth-field", name: member.value };
        else if (expr.type === "field") expr = { type: "relation-path", segments: [expr.name, member.value] };
        else if (expr.type === "relation-path") expr = { type: "relation-path", segments: [...expr.segments, member.value] };
        else fail(`${this.label} has unsupported member access`);
        continue;
      }
      const qToken = this.peek(0);
      const bToken = this.peek(1);
      if (
        qToken?.kind === "punct"
        && (qToken.value === "?" || qToken.value === "!")
        && bToken?.kind === "punct"
        && bToken.value === "["
      ) {
        if (expr.type !== "field" && expr.type !== "relation-path") {
          fail(`${this.label} collection predicate requires a relation field`);
        }
        const segments = expr.type === "field" ? [expr.name] : expr.segments;
        const quantifier = qToken.value === "?" ? "some" : "every";
        this.take(); // '?' or '!'
        this.take(); // '['
        const inner = this.parseOr();
        const close = this.take();
        if (close.kind !== "punct" || close.value !== "]") {
          fail(`${this.label} expected ']' after collection predicate`);
        }
        expr = { type: "collection", segments, quantifier, predicate: inner };
        continue;
      }
      break;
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

function parseStringLiteralArg(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length < 2) return undefined;
  const quote = trimmed[0];
  if ((quote !== "'" && quote !== "\"") || trimmed[trimmed.length - 1] !== quote) return undefined;
  return trimmed
    .slice(1, -1)
    .replaceAll("\\\\", "\\")
    .replaceAll("\\'", "'")
    .replaceAll('\\"', '"');
}

function parseRelationAttribute(args: string): {
  name?: string;
  fields?: readonly string[];
  references?: readonly string[];
} {
  let name: string | undefined;
  let fields: string[] | undefined;
  let references: string[] | undefined;
  for (const part of splitTopLevelCommas(args)) {
    const positionalStr = parseStringLiteralArg(part);
    if (positionalStr !== undefined) {
      name = positionalStr;
      continue;
    }
    const named = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([\s\S]+)$/.exec(part);
    if (!named) continue;
    if (named[1] === "name") name = parseStringLiteralArg(named[2]!);
    else if (named[1] === "fields") fields = parseIdentList(named[2]!);
    else if (named[1] === "references") references = parseIdentList(named[2]!);
  }
  return {
    ...(name !== undefined ? { name } : {}),
    ...(fields !== undefined && references !== undefined && fields.length > 0 && fields.length === references.length
      ? { fields, references }
      : {}),
  };
}

function readFields(body: string, enums: ReadonlySet<string>, label: string): Map<string, FieldInfo> {
  const fields = new Map<string, FieldInfo>();
  for (const statement of splitStatements(body)) {
    if (statement.startsWith("@@") || statement.startsWith("@")) continue;
    const matched = /^([A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*)\??(\[\])?\??/.exec(statement);
    if (!matched) continue;
    const name = matched[1]!;
    const typeName = matched[2]!;
    const isArray = matched[3] === "[]";
    let column = name;
    let relationName: string | undefined;
    let relationFields: readonly string[] | undefined;
    let relationReferences: readonly string[] | undefined;
    const fieldDenies: FieldDenyRule[] = [];
    for (const attr of extractFieldAttributes(statement)) {
      if (attr.name === "map") {
        const literal = parseStringLiteralArg(attr.args);
        if (!literal || !IDENT.test(literal)) fail(`${label} maps '${name}' to an unsupported column`);
        column = literal;
      } else if (attr.name === "relation") {
        const rel = parseRelationAttribute(attr.args);
        if (rel.name !== undefined) relationName = rel.name;
        if (rel.fields && rel.references) {
          relationFields = rel.fields;
          relationReferences = rel.references;
        }
      } else if (attr.name === "deny") {
        const parsed = policyArgs(attr.args, `${label}.${name} @deny`);
        for (const op of parsed.operations) {
          fieldDenies.push({ operation: op, expr: parsed.expr });
        }
      }
    }
    const relation = isArray || (!SCALAR.has(typeName) && !enums.has(typeName));
    fields.set(name, {
      column,
      type: relation ? "other" : fieldType(typeName, enums),
      relation,
      isArray,
      ...(relation ? { targetModel: typeName } : {}),
      ...(relationName !== undefined ? { relationName } : {}),
      ...(relationFields ? { relationFields } : {}),
      ...(relationReferences ? { relationReferences } : {}),
      fieldDenies,
    });
  }
  return fields;
}

/**
 * Resolves 1-to-many inverse FK bindings (`Parent.items Item[]` <- `Item.order Order @relation(fields, references)`).
 * Fails closed at projection time if 0 or >= 2 ambiguous inverse relations match.
 */
function resolveInverseRelations(models: ReadonlyMap<string, ModelInfo>): void {
  for (const parentModel of models.values()) {
    for (const field of parentModel.fields.values()) {
      if (!field.relation || !field.isArray || !field.targetModel) continue;
      const childModel = models.get(field.targetModel);
      if (!childModel) continue;
      const candidates = [...childModel.fields.values()].filter(candidate =>
        candidate.relation
        && !candidate.isArray
        && candidate.targetModel === parentModel.name
        && candidate.relationFields !== undefined
        && candidate.relationReferences !== undefined
        && (field.relationName !== undefined
          ? candidate.relationName === field.relationName
          : candidate.relationName === undefined),
      );
      if (candidates.length === 1) {
        const matched = candidates[0]!;
        field.inverseChildFields = matched.relationFields!;
        field.inverseParentReferences = matched.relationReferences!;
      } else if (candidates.length > 1) {
        field.inverseAmbiguous = true;
      }
    }
  }
}

function policyArgs(args: string, label: string): { operations: readonly Operation[]; expr: Expr } {
  const tokens = tokenize(args, label);
  const operation = tokens[0];
  const comma = tokens[1];
  const rawOps = operation?.kind === "str"
    ? operation.value.split(",").map((item) => item.trim()).filter(Boolean)
    : [];
  if (
    !operation
    || operation.kind !== "str"
    || rawOps.length === 0
    || !rawOps.every((item): item is Operation => OPERATIONS.includes(item as Operation))
    || comma?.kind !== "punct"
    || comma.value !== ","
  ) {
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
    if (char === "(" || char === "[") depth += 1;
    if (char === ")" || char === "]") depth -= 1;
  }
  if (start < 0 || !args.slice(start).trim()) fail(`${label} requires a condition`);
  return { operations: rawOps as Operation[], expr: parseExpression(args.slice(start), label) };
}

function sqlLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function claim(name: string, initPlan: boolean): string {
  if (!IDENT.test(name)) fail(`Unsupported auth field '${name}'`);
  return initPlan
    ? `(SELECT (auth.jwt() ->> '${name}'))`
    : `(auth.jwt() ->> '${name}')`;
}

function authNotNullSql(isNotNull: boolean, initPlan: boolean): string {
  const jwtExpr = initPlan ? "(SELECT auth.jwt())" : "auth.jwt()";
  return isNotNull ? `(${jwtExpr} IS NOT NULL)` : `(${jwtExpr} IS NULL)`;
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
  readonly currentModel: ModelInfo;
  /** Undefined on outer table to emit concise `"col"` identifiers; set to subquery alias inside `?[...]` / `![...]`. */
  readonly currentQualifier?: string;
  readonly models: ReadonlyMap<string, ModelInfo>;
  readonly auth: ReadonlyMap<string, ScalarType | "other">;
  readonly initPlan: boolean;
  nextRelAlias(): string;
}

function qualifiedTable(model: ModelInfo): string {
  return `${quoteIdent(model.schema)}.${quoteIdent(model.table)}`;
}

function currentTableRef(ctx: SqlEmitContext): string {
  return ctx.currentQualifier ?? qualifiedTable(ctx.currentModel);
}

function buildRelationJoinClauses(
  relField: FieldInfo,
  currentModel: ModelInfo,
  targetModel: ModelInfo,
  parentQualifier: string,
  childAlias: string,
  pathLabel: string,
  rootModelName: string,
): string[] {
  if (!relField.isArray) {
    if (!relField.relationFields || !relField.relationReferences) {
      fail(`${rootModelName} relation predicate '${pathLabel}' cannot be emitted as RLS`);
    }
    return relField.relationFields.map((fkName, index) => {
      const pkName = relField.relationReferences![index]!;
      const fkField = currentModel.fields.get(fkName);
      const pkField = targetModel.fields.get(pkName);
      if (!fkField || fkField.relation || fkField.type === "other" || !pkField || pkField.relation || pkField.type === "other") {
        fail(`${rootModelName} relation predicate '${pathLabel}' cannot be emitted as RLS`);
      }
      return `(${childAlias}.${quoteIdent(pkField.column)} = ${parentQualifier}.${quoteIdent(fkField.column)})`;
    });
  }
  if (relField.inverseAmbiguous) {
    fail(`${rootModelName} collection predicate '${pathLabel}' has ambiguous inverse @relation bindings on '${targetModel.name}'`);
  }
  if (!relField.inverseChildFields || !relField.inverseParentReferences) {
    fail(`${rootModelName} collection predicate '${pathLabel}' requires an explicit @relation(fields, references) on '${targetModel.name}'`);
  }
  return relField.inverseChildFields.map((childFkName, index) => {
    const parentPkName = relField.inverseParentReferences![index]!;
    const childFkField = targetModel.fields.get(childFkName);
    const parentPkField = currentModel.fields.get(parentPkName);
    if (
      !childFkField || childFkField.relation || childFkField.type === "other"
      || !parentPkField || parentPkField.relation || parentPkField.type === "other"
    ) {
      fail(`${rootModelName} collection predicate '${pathLabel}' cannot be emitted as RLS`);
    }
    return `(${childAlias}.${quoteIdent(childFkField.column)} = ${parentQualifier}.${quoteIdent(parentPkField.column)})`;
  });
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
  const joins = buildRelationJoinClauses(relField, currentModel, targetModel, parentQualifier, alias, pathLabel, ctx.rootModel.name);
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

function wrapCollectionPredicate(
  segments: readonly string[],
  quantifier: "some" | "every",
  innerPredicate: Expr,
  currentModel: ModelInfo,
  parentQualifier: string,
  ctx: SqlEmitContext,
): string {
  if (segments.length === 0) {
    fail(`${ctx.rootModel.name} empty collection predicate path cannot be emitted as RLS`);
  }
  const [relName, ...rest] = segments as [string, ...string[]];
  const relField = currentModel.fields.get(relName);
  const pathLabel = segments.join(".");
  if (!relField || !relField.relation || !relField.targetModel) {
    fail(`${ctx.rootModel.name} collection predicate '${pathLabel}' cannot be emitted as RLS`);
  }
  const targetModel = ctx.models.get(relField.targetModel);
  if (!targetModel) {
    fail(`${ctx.rootModel.name} collection predicate '${pathLabel}' targets unknown model '${relField.targetModel}'`);
  }

  if (rest.length > 0) {
    if (relField.isArray) {
      fail(`${ctx.rootModel.name} collection predicate '${pathLabel}' cannot traverse through intermediate array '${relName}' without '?[...]'`);
    }
    const alias = quoteIdent(ctx.nextRelAlias());
    const joins = buildRelationJoinClauses(relField, currentModel, targetModel, parentQualifier, alias, pathLabel, ctx.rootModel.name);
    const tail = wrapCollectionPredicate(rest, quantifier, innerPredicate, targetModel, alias, ctx);
    return `EXISTS (SELECT 1 FROM ${qualifiedTable(targetModel)} AS ${alias} WHERE ${[...joins, tail].join(" AND ")})`;
  }

  if (!relField.isArray) {
    fail(`${ctx.rootModel.name} collection predicate '${pathLabel}' requires a to-many array relation`);
  }
  const alias = quoteIdent(ctx.nextRelAlias());
  const joins = buildRelationJoinClauses(relField, currentModel, targetModel, parentQualifier, alias, pathLabel, ctx.rootModel.name);
  const childCtx: SqlEmitContext = {
    ...ctx,
    currentModel: targetModel,
    currentQualifier: alias,
  };
  const innerSql = sqlCondition(innerPredicate, childCtx);
  if (quantifier === "some") {
    return `EXISTS (SELECT 1 FROM ${qualifiedTable(targetModel)} AS ${alias} WHERE ${[...joins, innerSql].join(" AND ")})`;
  }
  return `(NOT EXISTS (SELECT 1 FROM ${qualifiedTable(targetModel)} AS ${alias} WHERE ${[...joins, `(NOT ${innerSql})`].join(" AND ")}))`;
}

function sqlCondition(expr: Expr, ctx: SqlEmitContext): string {
  if (expr.type === "binary" && expr.op === "&&") return `(${sqlCondition(expr.left, ctx)} AND ${sqlCondition(expr.right, ctx)})`;
  if (expr.type === "binary" && expr.op === "||") return `(${sqlCondition(expr.left, ctx)} OR ${sqlCondition(expr.right, ctx)})`;
  if (expr.type === "binary") return sqlCompare(expr, ctx);
  if (expr.type === "in") return sqlIn(expr, ctx);
  if (expr.type === "collection") {
    return wrapCollectionPredicate(expr.segments, expr.quantifier, expr.predicate, ctx.currentModel, currentTableRef(ctx), ctx);
  }
  if (expr.type === "not") return `(NOT ${sqlCondition(expr.expr, ctx)})`;
  if (expr.type === "bool") return expr.value ? "TRUE" : "FALSE";
  if (expr.type === "field") {
    const field = requireField(ctx.currentModel, expr.name);
    if (field.type !== "boolean") fail(`${ctx.currentModel.name} field '${expr.name}' is not a boolean policy condition`);
    const col = ctx.currentQualifier ? `${ctx.currentQualifier}.${quoteIdent(field.column)}` : quoteIdent(field.column);
    return `(${col} = TRUE)`;
  }
  if (expr.type === "relation-path") {
    return wrapRelationPath(expr.segments, ctx.currentModel, currentTableRef(ctx), ctx, leaf => {
      if (leaf.type !== "boolean") fail(`${ctx.rootModel.name} relation field '${expr.segments.join(".")}' is not a boolean policy condition`);
      return `(${leaf.sql} = TRUE)`;
    });
  }
  if (expr.type === "auth-field") {
    if (ctx.auth.get(expr.name) !== "boolean") fail(`${ctx.rootModel.name} auth().${expr.name} is not a boolean policy condition`);
    return `(${claim(expr.name, ctx.initPlan)} = 'true')`;
  }
  if (expr.type === "auth") fail(`${ctx.rootModel.name} auth() must be compared with null`);
  fail(`${ctx.rootModel.name} policy condition cannot be emitted as RLS`);
}

interface Operand { sql: string; type: ScalarType }

function literalOperand(expr: Expr, modelName: string, asBooleanClaimText = false): Operand {
  if (expr.type === "string") return { sql: sqlLiteral(expr.value), type: "string" };
  if (expr.type === "number") return { sql: expr.value, type: "number" };
  if (expr.type === "bool") {
    return asBooleanClaimText
      ? { sql: expr.value ? "'true'" : "'false'", type: "boolean" }
      : { sql: expr.value ? "TRUE" : "FALSE", type: "boolean" };
  }
  fail(`${modelName} 'in' list requires scalar literals`);
}

function operand(expr: Expr, ctx: SqlEmitContext, qualifier?: string): Operand {
  if (expr.type === "string") return { sql: sqlLiteral(expr.value), type: "string" };
  if (expr.type === "number") return { sql: expr.value, type: "number" };
  if (expr.type === "bool") return { sql: expr.value ? "TRUE" : "FALSE", type: "boolean" };
  if (expr.type === "field") {
    const field = requireField(ctx.currentModel, expr.name);
    if (field.type === "other") fail(`${ctx.currentModel.name} field '${expr.name}' cannot be emitted as RLS`);
    const col = quoteIdent(field.column);
    const effectiveQualifier = qualifier ?? ctx.currentQualifier;
    return { sql: effectiveQualifier ? `${effectiveQualifier}.${col}` : col, type: field.type };
  }
  if (expr.type === "auth-field") {
    const type = ctx.auth.get(expr.name);
    if (type !== "string") fail(`${ctx.rootModel.name} auth().${expr.name} cannot be emitted as RLS`);
    return { sql: claim(expr.name, ctx.initPlan), type: "string" };
  }
  fail(`${ctx.rootModel.name} comparison cannot be emitted as RLS`);
}

function sqlIn(expr: Extract<Expr, { type: "in" }>, ctx: SqlEmitContext): string {
  const { rootModel } = ctx;
  if (expr.items.length === 0) fail(`${rootModel.name} 'in' list cannot be empty`);
  const bClaim = booleanClaim(expr.left, ctx);
  if (bClaim) {
    const literals = expr.items.map(item => {
      const lit = literalOperand(item, rootModel.name, true);
      if (lit.type !== "boolean") fail(`${rootModel.name} compares boolean claim with ${lit.type} in 'in' list`);
      return lit.sql;
    });
    return `(${bClaim} IN (${literals.join(", ")}))`;
  }
  if (expr.left.type === "relation-path") {
    return wrapRelationPath(expr.left.segments, ctx.currentModel, currentTableRef(ctx), ctx, leaf => {
      const literals = expr.items.map(item => {
        const lit = literalOperand(item, rootModel.name);
        if (lit.type !== leaf.type) fail(`${rootModel.name} compares ${leaf.type} with ${lit.type} in 'in' list`);
        return lit.sql;
      });
      return `(${leaf.sql} IN (${literals.join(", ")}))`;
    });
  }
  const left = operand(expr.left, ctx);
  const literals = expr.items.map(item => {
    const lit = literalOperand(item, rootModel.name);
    if (lit.type !== left.type) fail(`${rootModel.name} compares ${left.type} with ${lit.type} in 'in' list`);
    return lit.sql;
  });
  return `(${left.sql} IN (${literals.join(", ")}))`;
}

function booleanClaim(expr: Expr, ctx: SqlEmitContext): string | undefined {
  if (expr.type !== "auth-field" || ctx.auth.get(expr.name) !== "boolean") return;
  return claim(expr.name, ctx.initPlan);
}

function booleanText(expr: Expr): string | undefined {
  if (expr.type === "bool") return expr.value ? "'true'" : "'false'";
  return;
}

function sqlCompare(expr: Extract<Expr, { type: "binary" }>, ctx: SqlEmitContext): string {
  const { rootModel: model } = ctx;
  const op = expr.op === "!=" ? "<>" : "=";
  const authNull = (node: Expr, other: Expr) => node.type === "auth" && other.type === "null";
  if (authNull(expr.left, expr.right) || authNull(expr.right, expr.left)) {
    return authNotNullSql(expr.op === "!=", ctx.initPlan);
  }
  const leftClaim = booleanClaim(expr.left, ctx);
  const rightClaim = booleanClaim(expr.right, ctx);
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
    const otherClaim = booleanClaim(otherExpr, ctx);
    const parentRef = currentTableRef(ctx);
    if (otherClaim) {
      return wrapRelationPath(segments, ctx.currentModel, parentRef, ctx, leaf => {
        if (leaf.type !== "boolean") fail(`${model.name} compares ${leaf.type} with boolean`);
        return leftIsRel
          ? `(${leaf.sql} ${op} (${otherClaim} = 'true'))`
          : `((${otherClaim} = 'true') ${op} ${leaf.sql})`;
      });
    }
    const other = operand(otherExpr, ctx, parentRef);
    return wrapRelationPath(segments, ctx.currentModel, parentRef, ctx, leaf => {
      if (leaf.type !== other.type) fail(`${model.name} compares ${leaf.type} with ${other.type}`);
      return leftIsRel
        ? `(${leaf.sql} ${op} ${other.sql})`
        : `(${other.sql} ${op} ${leaf.sql})`;
    });
  }
  if (leftClaim || rightClaim) fail(`${model.name} comparison cannot be emitted as RLS`);
  const left = operand(expr.left, ctx);
  const right = operand(expr.right, ctx);
  if (left.type !== right.type) fail(`${model.name} compares ${left.type} with ${right.type}`);
  return `(${left.sql} ${op} ${right.sql})`;
}

function predicate(
  exprs: readonly Expr[],
  rootModel: ModelInfo,
  models: ReadonlyMap<string, ModelInfo>,
  auth: ReadonlyMap<string, ScalarType | "other">,
  joiner: "OR" | "AND",
  initPlan: boolean,
): string {
  let aliasSeq = 0;
  const ctx: SqlEmitContext = {
    rootModel,
    currentModel: rootModel,
    models,
    auth,
    initPlan,
    nextRelAlias: () => `_rel_${aliasSeq++}`,
  };
  return exprs.map(expr => sqlCondition(expr, ctx)).join(` ${joiner} `);
}

/**
 * Push negations to leaves (Negation Normal Form) and specialize `auth() := null`
 * using Kleene 3-valued logic so `anon` policies never depend on `auth.jwt()` nullness
 * (which is non-null JSONB when `SUPABASE_ANON_KEY` is passed) and never leak authenticated rows.
 */
function toNnf(expr: Expr, negated: boolean): Expr {
  if (!negated) {
    if (expr.type === "not") return toNnf(expr.expr, true);
    if (expr.type === "binary" && (expr.op === "&&" || expr.op === "||")) {
      return { type: "binary", op: expr.op, left: toNnf(expr.left, false), right: toNnf(expr.right, false) };
    }
    if (expr.type === "collection") {
      return { ...expr, predicate: toNnf(expr.predicate, false) };
    }
    return expr;
  }
  if (expr.type === "not") return toNnf(expr.expr, false);
  if (expr.type === "bool") return { type: "bool", value: !expr.value };
  if (expr.type === "binary" && expr.op === "&&") {
    return { type: "binary", op: "||", left: toNnf(expr.left, true), right: toNnf(expr.right, true) };
  }
  if (expr.type === "binary" && expr.op === "||") {
    return { type: "binary", op: "&&", left: toNnf(expr.left, true), right: toNnf(expr.right, true) };
  }
  if (expr.type === "binary" && (expr.op === "==" || expr.op === "!=")) {
    return { type: "binary", op: expr.op === "==" ? "!=" : "==", left: expr.left, right: expr.right };
  }
  if (expr.type === "collection") {
    // !(items?[P]) === items![!P]; !(items![P]) === items?[!P]
    return {
      ...expr,
      quantifier: expr.quantifier === "some" ? "every" : "some",
      predicate: toNnf(expr.predicate, true),
    };
  }
  return { type: "not", expr };
}

function specializeNnfForAnon(expr: Expr): Expr {
  if (expr.type === "bool") return expr;
  if (expr.type === "auth-field") return { type: "bool", value: false };
  if (expr.type === "not") {
    if (usesAuth(expr.expr)) return { type: "bool", value: false };
    return expr;
  }
  if (expr.type === "in") {
    if (usesAuth(expr.left)) return { type: "bool", value: false };
    return expr;
  }
  if (expr.type === "collection") {
    if (expr.quantifier === "every" && usesAuth(expr.predicate)) {
      return { type: "bool", value: false };
    }
    const inner = specializeNnfForAnon(expr.predicate);
    if (inner.type === "bool" && !inner.value && expr.quantifier === "some") {
      return { type: "bool", value: false };
    }
    return { ...expr, predicate: inner };
  }
  if (expr.type === "binary") {
    if (expr.op === "&&") {
      const left = specializeNnfForAnon(expr.left);
      const right = specializeNnfForAnon(expr.right);
      if ((left.type === "bool" && !left.value) || (right.type === "bool" && !right.value)) {
        return { type: "bool", value: false };
      }
      if (left.type === "bool" && left.value) return right;
      if (right.type === "bool" && right.value) return left;
      return { type: "binary", op: "&&", left, right };
    }
    if (expr.op === "||") {
      const left = specializeNnfForAnon(expr.left);
      const right = specializeNnfForAnon(expr.right);
      if ((left.type === "bool" && left.value) || (right.type === "bool" && right.value)) {
        return { type: "bool", value: true };
      }
      if (left.type === "bool" && !left.value) return right;
      if (right.type === "bool" && !right.value) return left;
      return { type: "binary", op: "||", left, right };
    }
    const isAuthNull =
      (expr.left.type === "auth" && expr.right.type === "null")
      || (expr.right.type === "auth" && expr.left.type === "null");
    if (isAuthNull) {
      return { type: "bool", value: expr.op === "==" };
    }
    if (usesAuth(expr.left) || usesAuth(expr.right)) {
      return { type: "bool", value: false };
    }
    return expr;
  }
  return expr;
}

function specializeForAnonymous(expr: Expr): Expr {
  return specializeNnfForAnon(toNnf(expr, false));
}

function clause(operation: Operation, sql: string, deny: boolean): { clauseSql: string; usingExpr?: string; checkExpr?: string } {
  const condition = deny ? `(NOT (${sql}))` : `(${sql})`;
  if (operation === "create") return { clauseSql: `WITH CHECK ${condition}`, checkExpr: condition };
  if (operation === "read" || operation === "delete") return { clauseSql: `USING ${condition}`, usingExpr: condition };
  return { clauseSql: `USING ${condition} WITH CHECK ${condition}`, usingExpr: condition, checkExpr: condition };
}

function renderPolicyRls(roles: readonly string[], statements: readonly string[]): string {
  const roleLabel = roles.join(", ");
  const lines = [
    "-- GENERATED BY supacloud-db policy-rls. Do not edit.",
    `-- ${roleLabel} row policies, explicit relation EXISTS predicates and static field @deny column revokes projected from ZModel.`,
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
  if (operation === "delete") return "delete".toUpperCase();
  return "ALL";
}

function sqlCommandOf(operation: Operation): PolicySqlCommand {
  if (operation === "read") return "select";
  if (operation === "create") return "insert";
  if (operation === "update") return "update";
  if (operation === "delete") return "delete";
  return "all";
}

function resolveTargetRoles(options?: EmitPolicyRlsOptions): { primaryRole: string; roles: string[] } {
  if (options?.roles && options.roles.length > 0) {
    const deduped: string[] = [];
    for (const r of options.roles) {
      if (!ROLE.test(r)) fail(`RLS role '${r}' must be a lowercase identifier`);
      if (!deduped.includes(r)) deduped.push(r);
    }
    const primaryRole = options.role
      ? options.role
      : deduped.includes("authenticated")
        ? "authenticated"
        : deduped[0]!;
    if (!ROLE.test(primaryRole)) fail("RLS role must be a lowercase identifier");
    if (!deduped.includes(primaryRole)) deduped.push(primaryRole);
    return { primaryRole, roles: deduped };
  }
  const single = options?.role ?? "authenticated";
  if (!ROLE.test(single)) fail("RLS role must be a lowercase identifier");
  return { primaryRole: single, roles: [single] };
}

function findMatchingParenInSql(source: string, openIndex: number): number {
  let depth = 0;
  let quote: "'" | "\"" | undefined;
  for (let i = openIndex; i < source.length; i += 1) {
    const ch = source[i]!;
    if (quote) {
      if (ch === quote && source[i + 1] === quote) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === "'" || ch === "\"") {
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

function unquoteSqlIdent(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("\"") && trimmed.endsWith("\"") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replaceAll("\"\"", "\"");
  }
  return trimmed.toLowerCase();
}

function splitTopLevelSqlStatements(sql: string): string[] {
  const stmts: string[] = [];
  let start = 0;
  let quote: "'" | "\"" | undefined;
  let dollarTag: string | undefined;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i]!;
    if (dollarTag) {
      if (sql.startsWith(dollarTag, i)) {
        i += dollarTag.length - 1;
        dollarTag = undefined;
      }
      continue;
    }
    if (quote) {
      if (ch === quote && sql[i + 1] === quote) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === "-" && sql[i + 1] === "-") {
      while (i < sql.length && sql[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      i += 2;
      while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) i += 1;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === "\"") {
      quote = ch;
      continue;
    }
    if (ch === "$") {
      const m = /^\$[A-Za-z0-9_]*\$/.exec(sql.slice(i));
      if (m) {
        dollarTag = m[0];
        i += dollarTag.length - 1;
        continue;
      }
    }
    if (ch === ";") {
      const text = sql.slice(start, i + 1).trim();
      const withoutComments = text.replace(/--[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "").trim();
      if (withoutComments && withoutComments !== ";") {
        stmts.push(withoutComments);
      }
      start = i + 1;
    }
  }
  const tail = sql.slice(start).replace(/--[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "").trim();
  if (tail) stmts.push(tail.endsWith(";") ? tail : `${tail};`);
  return stmts;
}

function parseCreatePolicyFromSqlText(
  stmt: string,
  expectedSchema?: string,
  expectedTable?: string,
): ProjectedPolicySpec[] {
  const header = /^CREATE\s+POLICY\s+("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s+ON\s+(?:("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s*\.\s*)?("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)([\s\S]*?);?$/i.exec(stmt.trim());
  if (!header) return [];
  const name = unquoteSqlIdent(header[1]!);
  const schema = header[2] ? unquoteSqlIdent(header[2]) : (expectedSchema ?? "public");
  const table = unquoteSqlIdent(header[3]!);
  if (expectedSchema && schema !== expectedSchema) {
    fail(`Custom SQL policy '${name}' targets '${schema}.${table}', expected '${expectedSchema}.${expectedTable}'`);
  }
  if (expectedTable && table !== expectedTable) {
    fail(`Custom SQL policy '${name}' targets '${schema}.${table}', expected '${expectedSchema ?? "public"}.${expectedTable}'`);
  }
  const tail = header[4] ?? "";
  let usingExpr: string | undefined;
  let checkExpr: string | undefined;
  let headerCut = tail.length;
  const usingMatch = /\bUSING\s*\(/i.exec(tail);
  if (usingMatch) {
    headerCut = Math.min(headerCut, usingMatch.index);
    const open = usingMatch.index + usingMatch[0].length - 1;
    const close = findMatchingParenInSql(tail, open);
    if (close < 0) fail(`Unbalanced USING (...) in policy '${name}'`);
    usingExpr = `(${tail.slice(open + 1, close).trim()})`;
  }
  const checkMatch = /\bWITH\s+CHECK\s*\(/i.exec(tail);
  if (checkMatch) {
    headerCut = Math.min(headerCut, checkMatch.index);
    const open = checkMatch.index + checkMatch[0].length - 1;
    const close = findMatchingParenInSql(tail, open);
    if (close < 0) fail(`Unbalanced WITH CHECK (...) in policy '${name}'`);
    checkExpr = `(${tail.slice(open + 1, close).trim()})`;
  }
  const clauses = tail.slice(0, headerCut);
  const permissive = !/\bAS\s+RESTRICTIVE\b/i.test(clauses);
  const forMatch = /\bFOR\s+(ALL|SELECT|INSERT|UPDATE|DELETE)\b/i.exec(clauses);
  const command = (forMatch?.[1]?.toLowerCase() ?? "all") as PolicySqlCommand;
  const toMatch = /\bTO\s+([\s\S]+)$/i.exec(clauses.trim());
  const roles = toMatch
    ? splitTopLevelCommas(toMatch[1]!).map(r => unquoteSqlIdent(r)).filter(Boolean)
    : ["public"];
  return roles.map(role => ({
    schema,
    table,
    name,
    command,
    role,
    permissive,
    ...(usingExpr !== undefined ? { usingExpr } : {}),
    ...(checkExpr !== undefined ? { checkExpr } : {}),
  }));
}

function ingestCustomTablePoliciesSql(
  rawSql: string,
  model: ModelInfo,
  forceRls: boolean,
): {
  statements: string[];
  policies: ProjectedPolicySpec[];
  columnDenies: ProjectedColumnDeny[];
  referencedRoles: string[];
} {
  const qualified = qualifiedTable(model);
  const stmts = splitTopLevelSqlStatements(rawSql);
  const statements: string[] = [];
  const policies: ProjectedPolicySpec[] = [];
  const columnDenies: ProjectedColumnDeny[] = [];
  const referencedRoles = new Set<string>();
  let sawEnableRls = false;
  let sawForceRls = false;

  for (const stmt of stmts) {
    if (/^ALTER\s+TABLE\b/i.test(stmt)) {
      const m = /^ALTER\s+TABLE\s+(?:ONLY\s+)?(?:("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s*\.\s*)?("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s+(ENABLE|FORCE)\s+ROW\s+LEVEL\s+SECURITY\s*;?$/i.exec(stmt);
      if (!m) fail(`Custom policy file for '${model.schema}.${model.table}' contains unsupported ALTER TABLE statement: ${stmt}`);
      const s = m[1] ? unquoteSqlIdent(m[1]) : "public";
      const t = unquoteSqlIdent(m[2]!);
      if (s !== model.schema || t !== model.table) {
        fail(`Custom policy file for '${model.schema}.${model.table}' cannot alter '${s}.${t}'`);
      }
      if (m[3]!.toUpperCase() === "ENABLE") sawEnableRls = true;
      if (m[3]!.toUpperCase() === "FORCE") sawForceRls = true;
      statements.push(stmt.endsWith(";") ? stmt : `${stmt};`);
      continue;
    }
    if (/^DROP\s+POLICY\b/i.test(stmt)) {
      const m = /^DROP\s+POLICY\s+(?:IF\s+EXISTS\s+)?("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s+ON\s+(?:("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s*\.\s*)?("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s*;?$/i.exec(stmt);
      if (!m) fail(`Custom policy file for '${model.schema}.${model.table}' contains invalid DROP POLICY: ${stmt}`);
      const s = m[2] ? unquoteSqlIdent(m[2]) : "public";
      const t = unquoteSqlIdent(m[3]!);
      if (s !== model.schema || t !== model.table) {
        fail(`Custom policy file for '${model.schema}.${model.table}' cannot drop policy on '${s}.${t}'`);
      }
      statements.push(stmt.endsWith(";") ? stmt : `${stmt};`);
      continue;
    }
    if (/^CREATE\s+POLICY\b/i.test(stmt)) {
      const parsedSpecs = parseCreatePolicyFromSqlText(stmt, model.schema, model.table);
      if (parsedSpecs.length === 0) {
        fail(`Custom policy file for '${model.schema}.${model.table}' contains invalid CREATE POLICY: ${stmt}`);
      }
      const policyName = parsedSpecs[0]!.name;
      const dropPrefix = `DROP POLICY IF EXISTS ${quoteIdent(policyName)} ON ${qualified};`;
      if (!statements.some(prev => prev.toLowerCase().includes(`drop policy if exists "${policyName.toLowerCase()}"`) || prev.toLowerCase().includes(`drop policy if exists ${policyName.toLowerCase()}`))) {
        statements.push(dropPrefix);
      }
      statements.push(stmt.endsWith(";") ? stmt : `${stmt};`);
      for (const spec of parsedSpecs) {
        policies.push(spec);
        if (spec.role !== "public" && ROLE.test(spec.role)) referencedRoles.add(spec.role);
      }
      continue;
    }
    if (/^(?:GRANT|REVOKE)\b/i.test(stmt)) {
      const colRevoke = /^REVOKE\s+(SELECT|UPDATE)\s*\(([^)]+)\)\s*ON\s+(?:TABLE\s+)?(?:("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s*\.\s*)?("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s+FROM\s+([^;]+);?$/i.exec(stmt);
      if (colRevoke) {
        const priv = colRevoke[1]!.toUpperCase() as ColumnDenyPrivilege;
        const s = colRevoke[3] ? unquoteSqlIdent(colRevoke[3]) : "public";
        const t = unquoteSqlIdent(colRevoke[4]!);
        if (s !== model.schema || t !== model.table) {
          fail(`Custom policy file for '${model.schema}.${model.table}' cannot modify privileges on '${s}.${t}'`);
        }
        const cols = splitTopLevelCommas(colRevoke[2]!).map(unquoteSqlIdent);
        const roles = splitTopLevelCommas(colRevoke[5]!).map(unquoteSqlIdent);
        for (const r of roles) {
          if (ROLE.test(r)) referencedRoles.add(r);
          for (const c of cols) {
            columnDenies.push({ schema: model.schema, table: model.table, column: c, privilege: priv, role: r });
          }
        }
        statements.push(stmt.endsWith(";") ? stmt : `${stmt};`);
        continue;
      }
      const tableAcl = /^(?:GRANT|REVOKE)\s+[\s\S]+?\s+ON\s+(?:TABLE\s+)?(?:("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s*\.\s*)?("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s+(?:TO|FROM)\s+([^;]+);?$/i.exec(stmt);
      if (!tableAcl) {
        fail(`Custom policy file for '${model.schema}.${model.table}' contains unsupported GRANT/REVOKE: ${stmt}`);
      }
      const s = tableAcl[1] ? unquoteSqlIdent(tableAcl[1]) : "public";
      const t = tableAcl[2] ? unquoteSqlIdent(tableAcl[2]) : "";
      if (s !== model.schema || t !== model.table) {
        fail(`Custom policy file for '${model.schema}.${model.table}' cannot modify privileges on '${s}.${t}'`);
      }
      for (const r of splitTopLevelCommas(tableAcl[3]!).map(unquoteSqlIdent)) {
        if (r !== "public" && ROLE.test(r)) referencedRoles.add(r);
      }
      statements.push(stmt.endsWith(";") ? stmt : `${stmt};`);
      continue;
    }
    fail(`Custom policy file for '${model.schema}.${model.table}' only permits RLS POLICY, ALTER TABLE ... ROW LEVEL SECURITY, and table GRANT/REVOKE statements; got: ${stmt}`);
  }

  const prefix: string[] = [];
  if (policies.length > 0 && !sawEnableRls) {
    prefix.push(`ALTER TABLE ${qualified} ENABLE ROW LEVEL SECURITY;`);
  }
  if (policies.length > 0 && forceRls && !sawForceRls) {
    prefix.push(`ALTER TABLE ${qualified} FORCE ROW LEVEL SECURITY;`);
  }
  return {
    statements: [...prefix, ...statements],
    policies,
    columnDenies,
    referencedRoles: [...referencedRoles],
  };
}

/** Emit RLS for one ZModel. The role defaults to the Postrust `authenticated` role. */
export function emitPolicyRls(source: string, options?: EmitPolicyRlsOptions): EmittedPolicyRls {
  source = normalizeZModelFirstClassRlsAttributes(source);
  const { primaryRole, roles } = resolveTargetRoles(options);
  const forceRls = options?.forceRls === true;
  const emitGrants = options?.grants === true;
  const initPlan = options?.initPlan !== false;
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
    let customSqlRls = false;
    let softDeleteColumn: string | undefined;
    const allows = new Map<Operation, Expr[]>();
    const denies = new Map<Operation, Expr[]>();
    for (const statement of splitStatements(block.body)) {
      const attr = attribute(statement);
      if (!attr) continue;
      if (attr.name === "map") table = mappedName(attr.args, `${block.name} @@map`);
      else if (attr.name === "schema") schema = mappedName(attr.args, `${block.name} @@schema`);
      else if (attr.name === "meta") {
        const meta = parseMetaAttribute(attr.args, `${block.name} @@meta`);
        if (meta && meta.key === "supacloud:rls" && meta.value === "sql") {
          customSqlRls = true;
        } else if (meta && meta.key === "supacloud:softDelete") {
          const trimmedVal = meta.value.trim();
          const targetFieldName = !trimmedVal || trimmedVal === "true" ? "deletedAt" : trimmedVal;
          const foundField = fields.get(targetFieldName);
          if (!foundField) {
            fail(`${block.name} @@meta("supacloud:softDelete", "${meta.value}") references unknown field '${targetFieldName}'`);
          }
          softDeleteColumn = foundField.column;
        }
      } else if (attr.name === "allow" || attr.name === "deny") {
        const policy = policyArgs(attr.args, `${block.name} @@${attr.name}`);
        const target = attr.name === "allow" ? allows : denies;
        for (const op of policy.operations) {
          target.set(op, [...(target.get(op) ?? []), policy.expr]);
        }
      }
    }
    const model: ModelInfo = {
      name: block.name,
      schema,
      table,
      customSqlRls,
      ...(softDeleteColumn !== undefined ? { softDeleteColumn } : {}),
      fields,
    };
    models.set(block.name, model);
    modelBlocks.push({ model, allows, denies });
  }

  resolveInverseRelations(models);

  const statements: string[] = [];
  const policies: ProjectedPolicySpec[] = [];
  const columnDenies: ProjectedColumnDeny[] = [];
  const customSqlTables: string[] = [];
  const neededRoles = new Set<string>();

  for (const { model, allows, denies } of modelBlocks) {
    const qualifiedKey = `${model.schema}.${model.table}`;
    if (model.customSqlRls) customSqlTables.push(qualifiedKey);

    const customSqlText =
      options?.customPoliciesSql?.[qualifiedKey]
      ?? (model.schema === "public" ? options?.customPoliciesSql?.[model.table] : undefined);

    if (model.customSqlRls && options?.requireCustomSql && !customSqlText?.trim()) {
      fail(`${model.name} declares @@meta("supacloud:rls", "sql") but no declarative SQL policy file was provided for '${qualifiedKey}'`);
    }

    const hasFieldDenies = [...model.fields.values()].some(field => field.fieldDenies.length > 0);
    const hasZModelRules = allows.size > 0 || denies.size > 0 || hasFieldDenies;
    if (!hasZModelRules && !customSqlText?.trim()) continue;

    if (!authBlock && [...allows.values(), ...denies.values()].some(items => items.some(usesAuth))) {
      fail(`${model.name} uses auth() without an @@auth() type`);
    }
    const qualified = qualifiedTable(model);
    let rlsHeaderEmitted = false;
    const ensureRlsHeader = () => {
      if (rlsHeaderEmitted) return;
      rlsHeaderEmitted = true;
      statements.push(`ALTER TABLE ${qualified} ENABLE ROW LEVEL SECURITY;`);
      if (forceRls) {
        statements.push(`ALTER TABLE ${qualified} FORCE ROW LEVEL SECURITY;`);
      }
    };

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
      }
    }

    if (allows.size || denies.size || hasFieldDenies) {
      for (const targetRole of roles) {
        const isAnon = targetRole === "anon" && roles.length > 1;
        const nameSuffix = targetRole === primaryRole ? "" : `_${targetRole}`;
        const roleGrantOps = new Set<Operation>();
        let roleTouched = false;

        if (allows.size || denies.size) {
          for (const operation of OPERATIONS) {
            const rawAllowed = allows.get(operation) ?? [];
            const rawDenied = denies.get(operation) ?? [];
            // Validate full expressions against schema types even before specializing for `anon`.
            if (rawAllowed.length) predicate(rawAllowed, model, models, auth, "OR", initPlan);
            if (rawDenied.length) predicate(rawDenied, model, models, auth, "OR", initPlan);

            const effectiveAllowed = isAnon
              ? rawAllowed
                  .map(specializeForAnonymous)
                  .filter(expr => !(expr.type === "bool" && !expr.value))
              : rawAllowed;

            if (effectiveAllowed.length > 0) {
              ensureRlsHeader();
              roleTouched = true;
              roleGrantOps.add(operation);
              const command = commandOf(operation);
              const sqlCommand = sqlCommandOf(operation);
              const name = `${model.table}_${command.toLowerCase()}${nameSuffix}`;
              if (name.length > 63) fail(`${model.name} policy name '${name}' exceeds 63 characters`);
              const built = clause(operation, predicate(effectiveAllowed, model, models, auth, "OR", initPlan), false);
              statements.push(`DROP POLICY IF EXISTS ${quoteIdent(name)} ON ${qualified};`);
              statements.push(`CREATE POLICY ${quoteIdent(name)} ON ${qualified} FOR ${command} TO ${quoteIdent(targetRole)} ${built.clauseSql};`);
              policies.push({
                schema: model.schema,
                table: model.table,
                name,
                command: sqlCommand,
                role: targetRole,
                permissive: true,
                ...(built.usingExpr !== undefined ? { usingExpr: built.usingExpr } : {}),
                ...(built.checkExpr !== undefined ? { checkExpr: built.checkExpr } : {}),
              });
            }

            const shouldEmitDeny = isAnon
              ? (effectiveAllowed.length > 0 || (allows.get("all") ?? []).some(e => {
                  const s = specializeForAnonymous(e);
                  return !(s.type === "bool" && !s.value);
                }))
              : rawDenied.length > 0;

            const effectiveDenied = isAnon
              ? rawDenied
                  .map(specializeForAnonymous)
                  .filter(expr => !(expr.type === "bool" && !expr.value))
              : rawDenied;

            if (shouldEmitDeny && effectiveDenied.length > 0) {
              ensureRlsHeader();
              roleTouched = true;
              const command = commandOf(operation);
              const sqlCommand = sqlCommandOf(operation);
              const name = `${model.table}_${command.toLowerCase()}${nameSuffix}_deny`;
              if (name.length > 63) fail(`${model.name} policy name '${name}' exceeds 63 characters`);
              const built = clause(operation, predicate(effectiveDenied, model, models, auth, "OR", initPlan), true);
              statements.push(`DROP POLICY IF EXISTS ${quoteIdent(name)} ON ${qualified};`);
              statements.push(`CREATE POLICY ${quoteIdent(name)} ON ${qualified} AS RESTRICTIVE FOR ${command} TO ${quoteIdent(targetRole)} ${built.clauseSql};`);
              policies.push({
                schema: model.schema,
                table: model.table,
                name,
                command: sqlCommand,
                role: targetRole,
                permissive: false,
                ...(built.usingExpr !== undefined ? { usingExpr: built.usingExpr } : {}),
                ...(built.checkExpr !== undefined ? { checkExpr: built.checkExpr } : {}),
              });
            }
          }
          if (model.softDeleteColumn && (roleGrantOps.has("read") || roleGrantOps.has("all"))) {
            ensureRlsHeader();
            roleTouched = true;
            const sdName = `${model.table}_soft_delete${nameSuffix}`;
            if (sdName.length > 63) fail(`${model.name} policy name '${sdName}' exceeds 63 characters`);
            const sdSettingExpr = initPlan
              ? "(SELECT COALESCE(pg_catalog.current_setting('supacloud.include_deleted', true), ''))"
              : "COALESCE(current_setting('supacloud.include_deleted', true), '')";
            const sdUsing = `((${quoteIdent(model.softDeleteColumn)} IS NULL) OR (${sdSettingExpr} = 'on'))`;
            statements.push(`DROP POLICY IF EXISTS ${quoteIdent(sdName)} ON ${qualified};`);
            statements.push(`CREATE POLICY ${quoteIdent(sdName)} ON ${qualified} AS RESTRICTIVE FOR SELECT TO ${quoteIdent(targetRole)} USING (${sdUsing});`);
            policies.push({
              schema: model.schema,
              table: model.table,
              name: sdName,
              command: "select",
              role: targetRole,
              permissive: false,
              usingExpr: sdUsing,
            });
          }
        }

        // Emit column-level REVOKE for primary role unconditionally, and for secondary roles whenever they receive access.
        if (hasFieldDenies && (!isAnon || roleGrantOps.size > 0)) {
          roleTouched = true;
          for (const field of model.fields.values()) {
            for (const deny of field.fieldDenies) {
              const privilege: ColumnDenyPrivilege = deny.operation === "read" ? "SELECT" : "UPDATE";
              columnDenies.push({
                schema: model.schema,
                table: model.table,
                column: field.column,
                privilege,
                role: targetRole,
              });
              statements.push(`REVOKE ${privilege} (${quoteIdent(field.column)}) ON ${qualified} FROM ${quoteIdent(targetRole)};`);
            }
          }
        }

        if (emitGrants && allows.size > 0) {
          if (roleGrantOps.size > 0) {
            roleTouched = true;
            const scalarColumns = [...model.fields.values()].filter(field => !field.relation).map(field => field.column);
            if (roleGrantOps.has("all")) {
              roleGrantOps.delete("all");
              for (const op of ["read", "create", "update", "delete"] as const) roleGrantOps.add(op);
            }
            for (const op of OPERATIONS) {
              if (!roleGrantOps.has(op)) continue;
              if (op === "read") {
                const allowedCols = scalarColumns.filter(col => !deniedReadColumns.has(col));
                if (deniedReadColumns.size > 0) {
                  if (allowedCols.length > 0) {
                    statements.push(`GRANT SELECT (${allowedCols.map(quoteIdent).join(", ")}) ON ${qualified} TO ${quoteIdent(targetRole)};`);
                  }
                } else {
                  statements.push(`GRANT SELECT ON ${qualified} TO ${quoteIdent(targetRole)};`);
                }
              } else if (op === "update") {
                const allowedCols = scalarColumns.filter(col => !deniedUpdateColumns.has(col));
                if (deniedUpdateColumns.size > 0) {
                  if (allowedCols.length > 0) {
                    statements.push(`GRANT UPDATE (${allowedCols.map(quoteIdent).join(", ")}) ON ${qualified} TO ${quoteIdent(targetRole)};`);
                  }
                } else {
                  statements.push(`GRANT UPDATE ON ${qualified} TO ${quoteIdent(targetRole)};`);
                }
              } else if (op === "create") {
                statements.push(`GRANT INSERT ON ${qualified} TO ${quoteIdent(targetRole)};`);
              } else if (op === "delete") {
                statements.push(`GRANT DELETE ON ${qualified} TO ${quoteIdent(targetRole)};`);
              }
            }
          } else if (isAnon) {
            roleTouched = true;
            statements.push(`REVOKE ALL ON ${qualified} FROM ${quoteIdent(targetRole)};`);
          }
        }

        if (roleTouched) neededRoles.add(targetRole);
      }
    }

    if (customSqlText?.trim()) {
      const custom = ingestCustomTablePoliciesSql(customSqlText, model, forceRls);
      for (const r of custom.referencedRoles) neededRoles.add(r);
      for (const stmt of custom.statements) {
        if (rlsHeaderEmitted && /^ALTER\s+TABLE\s+[\s\S]+\s+(?:ENABLE|FORCE)\s+ROW\s+LEVEL\s+SECURITY\s*;$/i.test(stmt)) {
          if (/FORCE\s+ROW\s+LEVEL\s+SECURITY/i.test(stmt) && !forceRls) {
            statements.push(stmt);
          }
          continue;
        }
        statements.push(stmt);
      }
      if (custom.policies.length > 0) rlsHeaderEmitted = true;
      policies.push(...custom.policies);
      columnDenies.push(...custom.columnDenies);
    }
  }

  const rolePreambles: string[] = [];
  for (const r of roles) {
    if (neededRoles.has(r)) {
      rolePreambles.push(
        `DO $supacloud_policy_rls$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = ${sqlLiteral(r)}) THEN CREATE ROLE ${quoteIdent(r)} NOLOGIN; END IF; END $supacloud_policy_rls$;`,
      );
      neededRoles.delete(r);
    }
  }
  for (const extraRole of [...neededRoles].sort()) {
    rolePreambles.push(
      `DO $supacloud_policy_rls$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = ${sqlLiteral(extraRole)}) THEN CREATE ROLE ${quoteIdent(extraRole)} NOLOGIN; END IF; END $supacloud_policy_rls$;`,
    );
  }
  statements.unshift(...rolePreambles);

  return {
    role: primaryRole,
    roles,
    forceRls,
    statements,
    policies,
    columnDenies,
    customSqlTables,
    sql: renderPolicyRls(roles, statements),
  };
}

function usesAuth(expr: Expr): boolean {
  if (expr.type === "auth" || expr.type === "auth-field") return true;
  if (expr.type === "not") return usesAuth(expr.expr);
  if (expr.type === "in") return usesAuth(expr.left) || expr.items.some(usesAuth);
  if (expr.type === "collection") return usesAuth(expr.predicate);
  if (expr.type === "binary") return usesAuth(expr.left) || usesAuth(expr.right);
  return false;
}

export function combinePolicyRls(parts: readonly EmittedPolicyRls[]): EmittedPolicyRls {
  const role = parts[0]?.role ?? "authenticated";
  if (parts.some(part => part.role !== role)) fail("Policy RLS projections must use one role");
  const allRoles: string[] = [];
  for (const part of parts) {
    for (const r of part.roles ?? [part.role]) {
      if (!allRoles.includes(r)) allRoles.push(r);
    }
  }
  if (allRoles.length === 0) allRoles.push(role);
  const forceRls = parts.some(part => part.forceRls);
  const statements: string[] = [];
  const policies: ProjectedPolicySpec[] = [];
  const columnDenies: ProjectedColumnDeny[] = [];
  const customSqlTables: string[] = [];
  const seenRolePreambles = new Set<string>();
  const names = new Set<string>();
  for (const part of parts) {
    for (const statement of part.statements) {
      if (statement.startsWith("DO $supacloud_policy_rls$")) {
        if (seenRolePreambles.has(statement)) continue;
        seenRolePreambles.add(statement);
        statements.push(statement);
        continue;
      }
      const created = /^CREATE POLICY "([^"]+)" ON "([^"]+)"\."([^"]+)"/i.exec(statement);
      if (created) {
        const key = `${created[2]}.${created[3]}.${created[1]}`;
        if (names.has(key)) fail(`Duplicate emitted policy '${created[1]}'`);
        names.add(key);
      }
      statements.push(statement);
    }
    policies.push(...part.policies);
    columnDenies.push(...part.columnDenies);
    for (const t of part.customSqlTables ?? []) {
      if (!customSqlTables.includes(t)) customSqlTables.push(t);
    }
  }
  return {
    role,
    roles: allRoles,
    forceRls,
    statements,
    policies,
    columnDenies,
    customSqlTables,
    sql: renderPolicyRls(allRoles, statements),
  };
}

interface FoldedTableRlsState {
  rlsEnabled: boolean;
  rlsForced: boolean;
  policies: Map<string, ProjectedPolicySpec>;
  columnRevokes: Set<string>;
  normalizedGrants: Set<string>;
}

function normalizeDivergenceSql(sql: string): string {
  return sql.replace(/\s+/g, " ").replace(/"([a-z_][a-z0-9_]*)"/g, "$1").trim();
}

function foldMigrationsSync(migrations: readonly string[]): {
  tables: Map<string, FoldedTableRlsState>;
  rolesCreated: Set<string>;
  normalizedBlob: string;
} {
  const tables = new Map<string, FoldedTableRlsState>();
  const rolesCreated = new Set<string>();
  const ensure = (schema: string, table: string): FoldedTableRlsState => {
    const key = `${schema}.${table}`;
    let cur = tables.get(key);
    if (!cur) {
      cur = {
        rlsEnabled: false,
        rlsForced: false,
        policies: new Map(),
        columnRevokes: new Set(),
        normalizedGrants: new Set(),
      };
      tables.set(key, cur);
    }
    return cur;
  };

  for (const migration of migrations) {
    for (const roleMatch of migration.matchAll(/CREATE\s+ROLE\s+("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)/gi)) {
      rolesCreated.add(unquoteSqlIdent(roleMatch[1]!));
    }
    for (const stmt of splitTopLevelSqlStatements(migration)) {
      const rlsAlt = /^ALTER\s+TABLE\s+(?:ONLY\s+)?(?:("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s*\.\s*)?("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s+(ENABLE|DISABLE|FORCE|NO\s+FORCE)\s+ROW\s+LEVEL\s+SECURITY\b/i.exec(stmt);
      if (rlsAlt) {
        const s = rlsAlt[1] ? unquoteSqlIdent(rlsAlt[1]) : "public";
        const t = unquoteSqlIdent(rlsAlt[2]!);
        const action = rlsAlt[3]!.toUpperCase().replace(/\s+/g, " ");
        const st = ensure(s, t);
        if (action === "ENABLE") st.rlsEnabled = true;
        else if (action === "DISABLE") st.rlsEnabled = false;
        else if (action === "FORCE") st.rlsForced = true;
        else if (action === "NO FORCE") st.rlsForced = false;
        continue;
      }
      const dropPol = /^DROP\s+POLICY\s+(?:IF\s+EXISTS\s+)?("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s+ON\s+(?:("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s*\.\s*)?("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)/i.exec(stmt);
      if (dropPol) {
        const pName = unquoteSqlIdent(dropPol[1]!);
        const s = dropPol[2] ? unquoteSqlIdent(dropPol[2]) : "public";
        const t = unquoteSqlIdent(dropPol[3]!);
        const st = tables.get(`${s}.${t}`);
        if (st) {
          for (const key of [...st.policies.keys()]) {
            if (key === pName || key.startsWith(`${pName}:`)) st.policies.delete(key);
          }
        }
        continue;
      }
      if (/^CREATE\s+POLICY\b/i.test(stmt)) {
        for (const spec of parseCreatePolicyFromSqlText(stmt)) {
          ensure(spec.schema, spec.table).policies.set(`${spec.name}:${spec.role}`, spec);
        }
        continue;
      }
      const colRev = /^REVOKE\s+(SELECT|UPDATE)\s*\(([^)]+)\)\s*ON\s+(?:TABLE\s+)?(?:("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s*\.\s*)?("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s+FROM\s+([^;]+);?$/i.exec(stmt);
      if (colRev) {
        const priv = colRev[1]!.toUpperCase();
        const cols = splitTopLevelCommas(colRev[2]!).map(unquoteSqlIdent);
        const s = colRev[3] ? unquoteSqlIdent(colRev[3]) : "public";
        const t = unquoteSqlIdent(colRev[4]!);
        const roles = splitTopLevelCommas(colRev[5]!).map(unquoteSqlIdent);
        const st = ensure(s, t);
        for (const r of roles) {
          for (const c of cols) st.columnRevokes.add(`${priv}:${c}:${r}`);
        }
        continue;
      }
      if (/^(?:GRANT|REVOKE)\b/i.test(stmt)) {
        const acl = /^(GRANT|REVOKE)\s+[\s\S]+?\s+ON\s+(?:TABLE\s+)?(?:("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s*\.\s*)?("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s+(?:TO|FROM)\s+/i.exec(stmt);
        if (acl) {
          const s = acl[2] ? unquoteSqlIdent(acl[2]) : "public";
          const t = unquoteSqlIdent(acl[3]!);
          ensure(s, t).normalizedGrants.add(normalizeDivergenceSql(stmt));
        }
      }
    }
  }

  return {
    tables,
    rolesCreated,
    normalizedBlob: normalizeDivergenceSql(migrations.join("\n")),
  };
}

function policySpecsMatch(expected: ProjectedPolicySpec, actual: ProjectedPolicySpec | undefined): boolean {
  if (!actual) return false;
  if (actual.command !== expected.command) return false;
  if (actual.permissive !== expected.permissive) return false;
  if (actual.role !== expected.role) return false;
  const expUsing = expected.usingExpr !== undefined ? normalizePgPolicyExpr(expected.usingExpr) : undefined;
  const actUsing = actual.usingExpr !== undefined ? normalizePgPolicyExpr(actual.usingExpr) : undefined;
  if (expUsing !== actUsing) return false;
  const expCheck = expected.checkExpr !== undefined ? normalizePgPolicyExpr(expected.checkExpr) : undefined;
  const actCheck = actual.checkExpr !== undefined ? normalizePgPolicyExpr(actual.checkExpr) : undefined;
  return expCheck === actCheck;
}

/**
 * Statements from the model projection that the migration ledger does not satisfy.
 * Matches policies semantically via canonicalized predicates (accepting both `(SELECT (auth.jwt() ->> '...'))`
 * InitPlans and legacy `(auth.jwt() ->> '...')` predicates in already-applied migrations).
 */
export function policyRlsDivergence(emitted: EmittedPolicyRls, migrations: readonly string[]): string[] {
  const state = foldMigrationsSync(migrations);
  const missing: string[] = [];

  for (let i = 0; i < emitted.statements.length; i += 1) {
    const stmt = emitted.statements[i]!;
    if (stmt.startsWith("DO $supacloud_policy_rls$")) {
      const m = /rolname\s*=\s*'([^']+)'/i.exec(stmt);
      const roleName = m?.[1];
      if (roleName && !state.rolesCreated.has(roleName) && !state.normalizedBlob.includes(normalizeDivergenceSql(stmt))) {
        missing.push(stmt);
      }
      continue;
    }
    const rlsAlt = /^ALTER\s+TABLE\s+"([^"]+)"\."([^"]+)"\s+(ENABLE|FORCE)\s+ROW\s+LEVEL\s+SECURITY;$/i.exec(stmt);
    if (rlsAlt) {
      const st = state.tables.get(`${rlsAlt[1]}.${rlsAlt[2]}`);
      const kind = rlsAlt[3]!.toUpperCase();
      if (kind === "ENABLE" && !st?.rlsEnabled) missing.push(stmt);
      else if (kind === "FORCE" && !st?.rlsForced) missing.push(stmt);
      continue;
    }
    const dropPol = /^DROP\s+POLICY\s+IF\s+EXISTS\s+"([^"]+)"\s+ON\s+"([^"]+)"\."([^"]+)";$/i.exec(stmt);
    if (dropPol) {
      // Paired `DROP POLICY IF EXISTS` is satisfied whenever its following `CREATE POLICY` is satisfied.
      const nextStmt = emitted.statements[i + 1];
      if (nextStmt && /^CREATE\s+POLICY\b/i.test(nextStmt)) {
        const specs = parseCreatePolicyFromSqlText(nextStmt);
        const st = state.tables.get(`${dropPol[2]}.${dropPol[3]}`);
        if (specs.some(spec => !policySpecsMatch(spec, st?.policies.get(`${spec.name}:${spec.role}`)))) {
          missing.push(stmt);
        }
      }
      continue;
    }
    if (/^CREATE\s+POLICY\b/i.test(stmt)) {
      const specs = parseCreatePolicyFromSqlText(stmt);
      if (specs.some(spec => !policySpecsMatch(spec, state.tables.get(`${spec.schema}.${spec.table}`)?.policies.get(`${spec.name}:${spec.role}`)))) {
        missing.push(stmt);
      }
      continue;
    }
    const colRev = /^REVOKE\s+(SELECT|UPDATE)\s+\("([^"]+)"\)\s+ON\s+"([^"]+)"\."([^"]+)"\s+FROM\s+"([^"]+)";$/i.exec(stmt);
    if (colRev) {
      const st = state.tables.get(`${colRev[3]}.${colRev[4]}`);
      if (!st?.columnRevokes.has(`${colRev[1]!.toUpperCase()}:${colRev[2]}:${colRev[5]}`)) {
        missing.push(stmt);
      }
      continue;
    }
    if (!state.normalizedBlob.includes(normalizeDivergenceSql(stmt))) {
      missing.push(stmt);
    }
  }
  return missing;
}

function utf8Slice(buf: Buffer, start?: number, len?: number): string {
  const s = start ?? 0;
  if (len !== undefined && len > 0) return buf.subarray(s, s + len).toString("utf8");
  return buf.subarray(s).toString("utf8");
}

function roleNameFromNode(node: Node): string {
  if ("RoleSpec" in node) {
    if (node.RoleSpec.roletype === "ROLESPEC_PUBLIC") return "public";
    return node.RoleSpec.rolename ?? "public";
  }
  if ("String" in node && typeof node.String.sval === "string") return node.String.sval;
  return "public";
}

/**
 * Uses PostgreSQL 18's official C parser (`libpg-query`) to fold historical `migrations/*.sql`
 * ASTs (`AlterTableStmt`, `CreatePolicyStmt`, `DropStmt`, `GrantStmt`) and compute the exact
 * idempotent forward SQL migration delta required to converge onto `emitted`.
 */
export async function diffPolicyRlsMigrationsAst(
  emitted: EmittedPolicyRls,
  migrations: readonly string[],
  options?: {
    /** Optional set of table keys (`schema.table`) managed by ZModel/composite policies for stale-policy warnings. */
    managedTables?: ReadonlySet<string>;
  },
): Promise<PolicyRlsMigrationDiff> {
  const tables = new Map<string, FoldedTableRlsState>();
  const rolesCreated = new Set<string>();
  const ensure = (schema: string, table: string): FoldedTableRlsState => {
    const key = `${schema}.${table}`;
    let cur = tables.get(key);
    if (!cur) {
      cur = {
        rlsEnabled: false,
        rlsForced: false,
        policies: new Map(),
        columnRevokes: new Set(),
        normalizedGrants: new Set(),
      };
      tables.set(key, cur);
    }
    return cur;
  };

  const parseSql = migrations.length > 0 ? (await import("libpg-query")).parse : undefined;
  for (const sql of migrations) {
    for (const roleMatch of sql.matchAll(/CREATE\s+ROLE\s+("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)/gi)) {
      rolesCreated.add(unquoteSqlIdent(roleMatch[1]!));
    }
    const buf = Buffer.from(sql, "utf8");
    const parsed = await parseSql!(sql);
    for (const raw of parsed.stmts ?? []) {
      const stmt = raw.stmt;
      if (!stmt) continue;
      const rawStmtText = utf8Slice(buf, raw.stmt_location, raw.stmt_len);

      if ("CreateRoleStmt" in stmt && typeof stmt.CreateRoleStmt.role === "string") {
        rolesCreated.add(stmt.CreateRoleStmt.role);
        continue;
      }
      if ("AlterTableStmt" in stmt && stmt.AlterTableStmt.relation) {
        const schema = stmt.AlterTableStmt.relation.schemaname || "public";
        const table = stmt.AlterTableStmt.relation.relname || "";
        if (!table) continue;
        const st = ensure(schema, table);
        for (const cmdNode of stmt.AlterTableStmt.cmds ?? []) {
          if (!("AlterTableCmd" in cmdNode)) continue;
          const sub = cmdNode.AlterTableCmd.subtype;
          if (sub === "AT_EnableRowSecurity") st.rlsEnabled = true;
          else if (sub === "AT_DisableRowSecurity") st.rlsEnabled = false;
          else if (sub === "AT_ForceRowSecurity") st.rlsForced = true;
          else if (sub === "AT_NoForceRowSecurity") st.rlsForced = false;
        }
        continue;
      }
      if ("DropStmt" in stmt && stmt.DropStmt.removeType === "OBJECT_POLICY") {
        for (const obj of stmt.DropStmt.objects ?? []) {
          if (!("List" in obj) || !obj.List.items) continue;
          const parts = obj.List.items
            .map(item => ("String" in item && typeof item.String.sval === "string" ? item.String.sval : ""))
            .filter(Boolean);
          const schema = parts.length === 3 ? parts[0]! : "public";
          const table = parts.length === 3 ? parts[1]! : parts[0]!;
          const pName = parts.length === 3 ? parts[2]! : parts[1]!;
          const st = tables.get(`${schema}.${table}`);
          if (st && pName) {
            for (const key of [...st.policies.keys()]) {
              if (key === pName || key.startsWith(`${pName}:`)) st.policies.delete(key);
            }
          }
        }
        continue;
      }
      if ("DropStmt" in stmt && stmt.DropStmt.removeType === "OBJECT_TABLE") {
        for (const obj of stmt.DropStmt.objects ?? []) {
          if (!("List" in obj) || !obj.List.items) continue;
          const parts = obj.List.items
            .map(item => ("String" in item && typeof item.String.sval === "string" ? item.String.sval : ""))
            .filter(Boolean);
          const schema = parts.length === 2 ? parts[0]! : "public";
          const table = parts.length === 2 ? parts[1]! : parts[0]!;
          tables.delete(`${schema}.${table}`);
        }
        continue;
      }
      if ("CreatePolicyStmt" in stmt) {
        const cp = stmt.CreatePolicyStmt;
        const tableRef = cp.table;
        if (!tableRef) continue;
        const schema = tableRef.schemaname || "public";
        const table = tableRef.relname || "";
        const name = cp.policy_name || "";
        const command = (cp.cmd_name || "all").toLowerCase() as PolicySqlCommand;
        const permissive = Boolean(cp.permissive);
        const extracted = parseCreatePolicyFromSqlText(rawStmtText);
        const sample = extracted[0];
        const roles = (cp.roles ?? []).map(roleNameFromNode).filter(Boolean);
        const effectiveRoles = roles.length > 0 ? roles : ["public"];
        const st = ensure(schema, table);
        for (const r of effectiveRoles) {
          st.policies.set(`${name}:${r}`, {
            schema,
            table,
            name,
            command,
            role: r,
            permissive,
            ...(sample?.usingExpr !== undefined ? { usingExpr: sample.usingExpr } : {}),
            ...(sample?.checkExpr !== undefined ? { checkExpr: sample.checkExpr } : {}),
          });
        }
        continue;
      }
      if ("GrantStmt" in stmt && stmt.GrantStmt.objtype === "OBJECT_TABLE") {
        const gs = stmt.GrantStmt;
        const isGrant = Boolean(gs.is_grant);
        const grantees = (gs.grantees ?? []).map(roleNameFromNode);
        for (const obj of gs.objects ?? []) {
          if (!("RangeVar" in obj)) continue;
          const schema = obj.RangeVar.schemaname || "public";
          const table = obj.RangeVar.relname || "";
          const st = ensure(schema, table);
          if (!isGrant) {
            for (const privNode of gs.privileges ?? []) {
              if (!("AccessPriv" in privNode)) continue;
              const pName = (privNode.AccessPriv.priv_name ?? "").toUpperCase();
              const cols = (privNode.AccessPriv.cols ?? [])
                .map(c => ("String" in c && typeof c.String.sval === "string" ? c.String.sval : ""))
                .filter(Boolean);
              if ((pName === "SELECT" || pName === "UPDATE") && cols.length > 0) {
                for (const r of grantees) {
                  for (const col of cols) {
                    st.columnRevokes.add(`${pName}:${col}:${r}`);
                  }
                }
              }
            }
          } else {
            for (const privNode of gs.privileges ?? []) {
              if (!("AccessPriv" in privNode)) continue;
              const pName = (privNode.AccessPriv.priv_name ?? "").toUpperCase();
              const cols = (privNode.AccessPriv.cols ?? [])
                .map(c => ("String" in c && typeof c.String.sval === "string" ? c.String.sval : ""))
                .filter(Boolean);
              for (const r of grantees) {
                if ((pName === "SELECT" || pName === "UPDATE") && cols.length === 0) {
                  // Table-wide GRANT clears previous column revokes for that privilege/role
                  for (const existingKey of [...st.columnRevokes]) {
                    if (existingKey.startsWith(`${pName}:`) && existingKey.endsWith(`:${r}`)) {
                      st.columnRevokes.delete(existingKey);
                    }
                  }
                }
                for (const col of cols) {
                  st.columnRevokes.delete(`${pName}:${col}:${r}`);
                }
              }
            }
          }
          st.normalizedGrants.add(normalizeDivergenceSql(rawStmtText.endsWith(";") ? rawStmtText : `${rawStmtText};`));
        }
      }
    }
  }

  const addedPolicies: string[] = [];
  const updatedPolicies: string[] = [];
  const removedPolicies: string[] = [];
  const reviewWarnings: string[] = [];
  const deltaStatements: string[] = [];

  for (let i = 0; i < emitted.statements.length; i += 1) {
    const stmt = emitted.statements[i]!;
    if (stmt.startsWith("DO $supacloud_policy_rls$")) {
      const m = /rolname\s*=\s*'([^']+)'/i.exec(stmt);
      const roleName = m?.[1];
      if (roleName && !rolesCreated.has(roleName)) {
        deltaStatements.push(stmt);
      }
      continue;
    }
    const rlsAlt = /^ALTER\s+TABLE\s+"([^"]+)"\."([^"]+)"\s+(ENABLE|FORCE)\s+ROW\s+LEVEL\s+SECURITY;$/i.exec(stmt);
    if (rlsAlt) {
      const st = tables.get(`${rlsAlt[1]}.${rlsAlt[2]}`);
      const kind = rlsAlt[3]!.toUpperCase();
      if (kind === "ENABLE" && !st?.rlsEnabled) deltaStatements.push(stmt);
      else if (kind === "FORCE" && !st?.rlsForced) deltaStatements.push(stmt);
      continue;
    }
    if (/^DROP\s+POLICY\s+IF\s+EXISTS\b/i.test(stmt)) {
      continue;
    }
    if (/^CREATE\s+POLICY\b/i.test(stmt)) {
      const specs = parseCreatePolicyFromSqlText(stmt);
      const first = specs[0];
      if (!first) continue;
      const tableKey = `${first.schema}.${first.table}`;
      const st = tables.get(tableKey);
      const existingSpecs = specs.map(spec => st?.policies.get(`${spec.name}:${spec.role}`));
      const allMatch = specs.every((spec, idx) => policySpecsMatch(spec, existingSpecs[idx]));
      if (!allMatch) {
        const hadAny = existingSpecs.some(Boolean);
        if (hadAny) updatedPolicies.push(`${tableKey}:${first.name}`);
        else addedPolicies.push(`${tableKey}:${first.name}`);
        deltaStatements.push(`DROP POLICY IF EXISTS ${quoteIdent(first.name)} ON ${quoteIdent(first.schema)}.${quoteIdent(first.table)};`);
        deltaStatements.push(stmt);
      }
      continue;
    }
    const colRev = /^REVOKE\s+(SELECT|UPDATE)\s+\("([^"]+)"\)\s+ON\s+"([^"]+)"\."([^"]+)"\s+FROM\s+"([^"]+)";$/i.exec(stmt);
    if (colRev) {
      const st = tables.get(`${colRev[3]}.${colRev[4]}`);
      if (!st?.columnRevokes.has(`${colRev[1]!.toUpperCase()}:${colRev[2]}:${colRev[5]}`)) {
        deltaStatements.push(stmt);
      }
      continue;
    }
    const acl = /^(?:GRANT|REVOKE)\s+[\s\S]+?\s+ON\s+(?:TABLE\s+)?"([^"]+)"\."([^"]+)"\s+/i.exec(stmt);
    if (acl) {
      const st = tables.get(`${acl[1]}.${acl[2]}`);
      if (!st?.normalizedGrants.has(normalizeDivergenceSql(stmt))) {
        deltaStatements.push(stmt);
      }
      continue;
    }
    deltaStatements.push(stmt);
  }

  // Detect stale projected policies on managed tables for target roles
  const targetPolicyKeys = new Set(emitted.policies.map(p => `${p.schema}.${p.table}:${p.name}:${p.role}`));
  const targetRoles = new Set(emitted.roles);
  const managedTables = options?.managedTables ?? new Set(emitted.policies.map(p => `${p.schema}.${p.table}`));
  for (const tableKey of managedTables) {
    const st = tables.get(tableKey);
    if (!st) continue;
    for (const existing of st.policies.values()) {
      if (!targetRoles.has(existing.role)) continue;
      const fullKey = `${existing.schema}.${existing.table}:${existing.name}:${existing.role}`;
      if (!targetPolicyKeys.has(fullKey)) {
        const label = `${existing.schema}.${existing.table}:${existing.name}`;
        if (!removedPolicies.includes(label)) {
          removedPolicies.push(label);
          const warning = `Policy "${existing.name}" on ${tableKey} (role ${existing.role}) is present in migrations but absent from ZModel/declarative policies`;
          reviewWarnings.push(warning);
          deltaStatements.push(`-- REVIEW REQUIRED: ${warning}`);
          deltaStatements.push(`DROP POLICY IF EXISTS ${quoteIdent(existing.name)} ON ${quoteIdent(existing.schema)}.${quoteIdent(existing.table)};`);
        }
      }
    }
  }

  const actionableStatements = deltaStatements.filter(line => !line.startsWith("DO $supacloud_policy_rls$"));
  const finalStatements = actionableStatements.length > 0 ? deltaStatements : [];

  return {
    hasChanges: finalStatements.length > 0,
    addedPolicies,
    updatedPolicies,
    removedPolicies,
    reviewWarnings,
    statements: finalStatements,
    sql: finalStatements.length > 0 ? `${finalStatements.join("\n")}\n` : "",
  };
}
