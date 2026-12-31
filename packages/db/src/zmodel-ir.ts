/**
 * Canonical ZModel Intermediate Representation (IR) and first-class typed
 * SupaCloud data-plane directives (`@@fsm`, `@@outbox`, `@@hybridSearch`,
 * `@@softDelete`, `@@optimisticLock`, `@@audit`, `@@realtime`, `@@rlsSql`),
 * normalized alongside legacy `@@meta("supacloud:...", "...")` declarations.
 */

export type ZModelScalarKind = "string" | "number" | "boolean" | "other";

export type ZModelOutboxEvent = "insert" | "update" | "delete";

export interface ZModelFsmDirective {
  readonly fieldName: string;
  readonly columnName: string;
  readonly transitions: Readonly<Record<string, readonly string[]>>;
}

export interface ZModelOutboxDirective {
  readonly queueName: string;
  readonly events: readonly ZModelOutboxEvent[];
}

export interface ZModelHybridSearchDirective {
  readonly fields: readonly string[];
  readonly textColumns: readonly string[];
  readonly dimensions: number;
  readonly embeddingColumn: string;
  readonly searchTextColumn: string;
  readonly ftsConfig: string;
  readonly rpcName?: string;
}

export interface ZModelOptimisticLockDirective {
  readonly mode: "auto" | "strict";
  readonly column: string;
}

export interface ZModelRealtimeDirective {
  readonly mode?: "true" | "full" | "invalidation" | "shapes";
  readonly replicaIdentityFull: boolean;
  readonly channels: readonly string[];
}

export interface ZModelSupacloudDirectives {
  readonly customSqlRls: boolean;
  readonly softDeleteField?: string;
  readonly softDeleteColumn?: string;
  readonly audit: boolean;
  readonly optimisticLock?: ZModelOptimisticLockDirective;
  readonly fsm: readonly ZModelFsmDirective[];
  readonly outbox: readonly ZModelOutboxDirective[];
  readonly hybridSearch?: ZModelHybridSearchDirective;
  readonly realtime?: ZModelRealtimeDirective;
}

export interface ZModelAttribute {
  readonly name: string;
  readonly args: string;
}

export interface ZModelTopLevelBlock {
  readonly kind: string;
  readonly name: string;
  readonly body: string;
}

export interface ZModelStatementWithDocs {
  readonly statement: string;
  readonly docs: readonly string[];
}

export interface ZModelLexOptions {
  readonly preserveDocComments?: boolean;
  readonly strict?: boolean;
}

export interface ZModelFieldIR {
  readonly name: string;
  readonly column: string;
  readonly typeName: string;
  readonly scalarKind: ZModelScalarKind;
  readonly isOptional: boolean;
  readonly isArray: boolean;
  readonly isRelation: boolean;
  readonly isIgnored: boolean;
  readonly isId: boolean;
  readonly isUnique: boolean;
  readonly isUpdatedAt: boolean;
  readonly isDbUuid?: boolean;
  readonly isPii: boolean;
  readonly piiStrategy?: string;
  readonly relationName?: string;
  readonly relationFromFields?: readonly string[];
  readonly relationReferences?: readonly string[];
  readonly inverseChildFields?: readonly string[];
  readonly inverseParentReferences?: readonly string[];
  readonly inverseAmbiguous?: boolean;
  readonly attributes?: readonly ZModelAttribute[];
  readonly docComments: readonly string[];
}

export interface ZModelIndexIR {
  readonly schema: string;
  readonly table: string;
  readonly columns: readonly string[];
  readonly unique: boolean;
  readonly method: "btree";
}

export interface ZModelForeignKeyIR {
  readonly schema: string;
  readonly table: string;
  readonly columns: readonly string[];
  readonly targetModel: string;
  readonly targetTable: string;
  readonly constraintName: string;
}

export interface ZModelPolicyRuleIR {
  readonly kind: "allow" | "deny";
  readonly operations: readonly ("read" | "create" | "update" | "delete" | "all")[];
  readonly condition: string;
}

export interface ZModelModelIR {
  readonly modelName: string;
  readonly schema: string;
  readonly table: string;
  readonly ignored: boolean;
  readonly pkColumns: readonly string[];
  readonly fieldToColumn: ReadonlyMap<string, string>;
  readonly tenantColumn?: string;
  readonly updatedAtColumns: readonly string[];
  readonly versionColumns: readonly string[];
  readonly piiColumns: readonly string[];
  readonly fields: readonly ZModelFieldIR[];
  readonly indexes: readonly ZModelIndexIR[];
  readonly foreignKeys: readonly ZModelForeignKeyIR[];
  readonly policyRules: readonly ZModelPolicyRuleIR[];
  readonly metas: ReadonlyMap<string, readonly string[]>;
  readonly directives: ZModelSupacloudDirectives;
}

export interface ZModelDocumentIR {
  readonly enums: ReadonlySet<string>;
  readonly authFields: ReadonlyMap<string, ZModelScalarKind>;
  readonly models: readonly ZModelModelIR[];
  readonly modelsByName: ReadonlyMap<string, ZModelModelIR>;
}

export class PolicyRlsError extends Error {
  readonly code = "policy-rls-unsupported" as const;
  constructor(message: string) {
    super(message);
    this.name = "PolicyRlsError";
  }
}

export class ZModelIrParseError extends PolicyRlsError {
  constructor(message: string) {
    super(message);
    this.name = "ZModelIrParseError";
  }
}

function failIr(message: string): never {
  throw new ZModelIrParseError(message);
}

const SCALAR_TYPES = new Set([
  "String",
  "Int",
  "BigInt",
  "Float",
  "Decimal",
  "Boolean",
  "DateTime",
  "Json",
  "Bytes",
]);

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function scalarKindOf(typeName: string, enums: ReadonlySet<string>): ZModelScalarKind {
  if (typeName === "String" || enums.has(typeName)) return "string";
  if (typeName === "Int" || typeName === "BigInt") return "number";
  if (typeName === "Boolean") return "boolean";
  return "other";
}

function sanitizeSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
  return cleaned || "rule";
}

/**
 * Strips `/* ... *\/` block comments and `//` line comments while preserving
 * string literals (`"..."` and `'...'`) and optionally `///` doc comments.
 */
export function stripZModelComments(source: string, options: ZModelLexOptions = {}): string {
  const preserveDocs = options.preserveDocComments === true;
  const strict = options.strict === true;
  let out = "";
  let quote: "'" | '"' | undefined;

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    if (quote) {
      out += ch;
      if (ch === "\\") {
        const next = source[i + 1];
        if (next === undefined) {
          if (strict) failIr("Unterminated string in ZModel");
          break;
        }
        out += next;
        i += 1;
        continue;
      }
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      let sawNewline = false;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") {
          out += "\n";
          sawNewline = true;
        }
        i += 1;
      }
      if (source[i] !== "*") {
        if (strict) failIr("Unterminated comment in ZModel");
        break;
      }
      if (!sawNewline) out += " ";
      i += 1;
      continue;
    }
    if (preserveDocs && ch === "/" && source[i + 1] === "/" && source[i + 2] === "/") {
      while (i < source.length && source[i] !== "\n") {
        out += source[i]!;
        i += 1;
      }
      if (i < source.length) out += "\n";
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      while (i < source.length && source[i] !== "\n") i += 1;
      if (i < source.length) out += "\n";
      continue;
    }
    out += ch;
  }

  if (strict && quote) {
    failIr("Unterminated string in ZModel");
  }
  return out;
}

export function extractZModelTopLevelBlocks(
  source: string,
  options: { readonly strict?: boolean } = {},
): ZModelTopLevelBlock[] {
  const strict = options.strict === true;
  const blocks: ZModelTopLevelBlock[] = [];
  let quote: "'" | '"' | undefined;

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    if (quote) {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/" && source[i + 2] === "/") {
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }
    if (!/[A-Za-z_]/.test(ch)) continue;
    const prev = source[i - 1];
    if (prev && /[A-Za-z0-9_]/.test(prev)) continue;
    let end = i;
    while (end < source.length && /[A-Za-z0-9_]/.test(source[end]!)) end += 1;
    const kind = source.slice(i, end);
    if (!["model", "type", "enum", "datasource", "plugin"].includes(kind)) {
      i = end - 1;
      continue;
    }
    let cursor = end;
    while (cursor < source.length && /\s/.test(source[cursor]!)) cursor += 1;
    const nameStart = cursor;
    while (cursor < source.length && /[A-Za-z0-9_]/.test(source[cursor]!)) cursor += 1;
    if (nameStart === cursor) {
      if (strict) failIr(`Expected a name after ${kind}`);
      i = cursor - 1;
      continue;
    }
    const name = source.slice(nameStart, cursor);
    while (cursor < source.length && /\s/.test(source[cursor]!)) cursor += 1;
    if (source[cursor] !== "{") {
      if (strict) failIr(`Expected a block after ${kind} ${name}`);
      i = cursor - 1;
      continue;
    }
    let depth = 0;
    let bodyQuote: "'" | '"' | undefined;
    const bodyStart = cursor + 1;
    for (; cursor < source.length; cursor += 1) {
      const c = source[cursor]!;
      if (bodyQuote) {
        if (c === "\\") cursor += 1;
        else if (c === bodyQuote) bodyQuote = undefined;
        continue;
      }
      if (c === "'" || c === '"') {
        bodyQuote = c;
        continue;
      }
      if (c === "/" && source[cursor + 1] === "/" && source[cursor + 2] === "/") {
        while (cursor < source.length && source[cursor] !== "\n") cursor += 1;
        continue;
      }
      if (c === "{") depth += 1;
      else if (c === "}") {
        depth -= 1;
        if (depth === 0) {
          blocks.push({ kind, name, body: source.slice(bodyStart, cursor) });
          i = cursor;
          break;
        }
      }
    }
    if (strict && depth !== 0) {
      failIr(`Unterminated ${kind} ${name}`);
    }
  }
  return blocks;
}

export function splitZModelTopLevelCommas(text: string): string[] {
  const items: string[] = [];
  let start = 0;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote) {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "(") paren += 1;
    else if (ch === ")") paren = Math.max(0, paren - 1);
    else if (ch === "[") bracket += 1;
    else if (ch === "]") bracket = Math.max(0, bracket - 1);
    else if (ch === "{") brace += 1;
    else if (ch === "}") brace = Math.max(0, brace - 1);
    else if (ch === "," && paren === 0 && bracket === 0 && brace === 0) {
      const part = text.slice(start, i).trim();
      if (part) items.push(part);
      start = i + 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail) items.push(tail);
  return items;
}

export function parseZModelStringLiteral(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length < 2) return undefined;
  const q = trimmed[0];
  if ((q !== "'" && q !== '"') || trimmed[trimmed.length - 1] !== q) return undefined;
  let out = "";
  for (let i = 1; i < trimmed.length - 1; i += 1) {
    const ch = trimmed[i]!;
    if (ch === "\\") {
      const next = trimmed[i + 1];
      if (next === undefined || i + 1 >= trimmed.length - 1) return undefined;
      if (next === "n") out += "\n";
      else if (next === "r") out += "\r";
      else if (next === "t") out += "\t";
      else out += next;
      i += 1;
      continue;
    }
    if (ch === q) {
      return undefined;
    }
    out += ch;
  }
  return out;
}

function parseStringOrIdentList(raw: string): string[] | undefined {
  const m = /^\[\s*([\s\S]*)\s*\]$/.exec(raw.trim());
  if (!m) return undefined;
  const inner = m[1]!.trim();
  if (!inner) return [];
  const out: string[] = [];
  for (const item of splitZModelTopLevelCommas(inner)) {
    const str = parseZModelStringLiteral(item);
    if (str !== undefined) {
      out.push(str);
      continue;
    }
    const bare = item.trim().split("(")[0]!.trim();
    if (IDENT_RE.test(bare)) {
      out.push(bare);
      continue;
    }
    return undefined;
  }
  return out;
}

interface ParsedDirectiveArgs {
  readonly positional: readonly string[];
  readonly named: ReadonlyMap<string, string>;
}

function parseDirectiveArgs(argsText: string): ParsedDirectiveArgs {
  const positional: string[] = [];
  const named = new Map<string, string>();
  for (const part of splitZModelTopLevelCommas(argsText)) {
    const namedMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([\s\S]+)$/.exec(part);
    if (namedMatch) {
      named.set(namedMatch[1]!, namedMatch[2]!.trim());
    } else {
      positional.push(part.trim());
    }
  }
  return { positional, named };
}

/**
 * Splits a ZModel `model` / `type` / `enum` block body into top-level statements
 * (including splitting inline `@@...` directives at paren/bracket/brace depth 0)
 * while attaching preceding `///` doc comments to their owning statement.
 */
export function splitZModelStatementsWithDocs(
  body: string,
  options: { readonly strict?: boolean } = {},
): ZModelStatementWithDocs[] {
  const strict = options.strict === true;
  const results: ZModelStatementWithDocs[] = [];
  let pendingDocs: string[] = [];
  let current = "";
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let quote: "'" | '"' | undefined;

  const flush = () => {
    const trimmed = current.trim();
    if (trimmed) {
      results.push({ statement: trimmed, docs: pendingDocs });
      pendingDocs = [];
    }
    current = "";
  };

  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (quote) {
      current += ch;
      if (ch === "\\") {
        const next = body[i + 1];
        if (next === undefined) {
          if (strict) failIr("Unterminated string in ZModel");
          break;
        }
        current += next;
        i += 1;
        continue;
      }
      if (ch === quote) quote = undefined;
      continue;
    }

    if (
      paren === 0
      && bracket === 0
      && brace === 0
      && !current.trim()
      && ch === "/"
      && body[i + 1] === "/"
      && body[i + 2] === "/"
    ) {
      let docEnd = i + 3;
      while (docEnd < body.length && body[docEnd] !== "\n") docEnd += 1;
      pendingDocs.push(body.slice(i + 3, docEnd).trim());
      current = "";
      i = docEnd;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }

    if (ch === "(") paren += 1;
    else if (ch === ")") {
      paren -= 1;
      if (paren < 0) {
        if (strict) failIr("Unbalanced model syntax");
        paren = 0;
      }
    } else if (ch === "[") bracket += 1;
    else if (ch === "]") {
      bracket -= 1;
      if (bracket < 0) {
        if (strict) failIr("Unbalanced model syntax");
        bracket = 0;
      }
    } else if (ch === "{") brace += 1;
    else if (ch === "}") {
      brace -= 1;
      if (brace < 0) {
        if (strict) failIr("Unbalanced model syntax");
        brace = 0;
      }
    }

    if (
      ch === "@"
      && body[i + 1] === "@"
      && paren === 0
      && bracket === 0
      && brace === 0
      && current.trim().length > 0
    ) {
      flush();
      current = "@@";
      i += 1;
      continue;
    }

    if (ch === "\n" && paren === 0 && bracket === 0 && brace === 0) {
      flush();
      continue;
    }

    current += ch;
  }

  if (strict && (quote || paren !== 0 || bracket !== 0 || brace !== 0)) {
    failIr("Unbalanced model syntax");
  }
  flush();
  return results;
}

export function splitZModelStatements(
  body: string,
  options: { readonly strict?: boolean } = {},
): string[] {
  return splitZModelStatementsWithDocs(body, options).map((item) => item.statement);
}

export function parseZModelBlockAttribute(statement: string): ZModelAttribute | undefined {
  const matched = /^@@([A-Za-z_][A-Za-z0-9_.]*)\s*(?:\(([\s\S]*)\))?\s*$/.exec(statement);
  if (!matched) return undefined;
  return { name: matched[1]!, args: matched[2] ?? "" };
}

export function extractZModelFieldAttributes(statement: string): ZModelAttribute[] {
  const attrs: ZModelAttribute[] = [];
  let quote: "'" | '"' | undefined;
  let paren = 0;
  let bracket = 0;
  for (let i = 0; i < statement.length; i += 1) {
    const ch = statement[i]!;
    if (quote) {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "(") {
      paren += 1;
      continue;
    }
    if (ch === ")") {
      paren = Math.max(0, paren - 1);
      continue;
    }
    if (ch === "[") {
      bracket += 1;
      continue;
    }
    if (ch === "]") {
      bracket = Math.max(0, bracket - 1);
      continue;
    }
    if (ch === "@" && paren === 0 && bracket === 0) {
      if (statement[i + 1] === "@") {
        i += 1;
        continue;
      }
      if (!/[A-Za-z_]/.test(statement[i + 1] ?? "")) {
        continue;
      }
      let end = i + 2;
      while (end < statement.length) {
        const cur = statement[end]!;
        if (/[A-Za-z0-9_]/.test(cur)) {
          end += 1;
        } else if (cur === "." && /[A-Za-z_]/.test(statement[end + 1] ?? "")) {
          end += 2;
        } else {
          break;
        }
      }
      const name = statement.slice(i + 1, end);
      if (!name) continue;
      let cursor = end;
      while (cursor < statement.length && /\s/.test(statement[cursor]!)) cursor += 1;
      if (statement[cursor] === "(") {
        let depth = 0;
        let argQuote: "'" | '"' | undefined;
        const start = cursor + 1;
        let argEnd = start;
        for (; cursor < statement.length; cursor += 1) {
          const c = statement[cursor]!;
          if (argQuote) {
            if (c === "\\") cursor += 1;
            else if (c === argQuote) argQuote = undefined;
            continue;
          }
          if (c === "'" || c === '"') {
            argQuote = c;
            continue;
          }
          if (c === "(") depth += 1;
          else if (c === ")") {
            depth -= 1;
            if (depth === 0) {
              argEnd = cursor;
              break;
            }
          }
        }
        attrs.push({ name, args: statement.slice(start, argEnd) });
        i = cursor;
      } else {
        attrs.push({ name, args: "" });
        i = end - 1;
      }
    }
  }
  return attrs;
}

function parseTransitionRulesList(
  rulesRaw: readonly string[],
  modelName: string,
  fieldName: string,
  onInvalid: (msg: string) => never,
): Readonly<Record<string, readonly string[]>> {
  const transitions: Record<string, string[]> = {};
  for (const chunk of rulesRaw) {
    for (const part of chunk.split(/[;,]/)) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const arrowMatch = /^([A-Za-z0-9_-]+)\s*->\s*([A-Za-z0-9_|\s-]+)$/.exec(trimmed);
      if (!arrowMatch) {
        onInvalid(`Invalid transition rule "${trimmed}" on ${modelName}.${fieldName} (expected "from->to1|to2")`);
      }
      const fromState = arrowMatch[1]!.trim();
      const targets = arrowMatch[2]!
        .split("|")
        .map((s) => s.trim())
        .filter(Boolean);
      if (!fromState || targets.length === 0) continue;
      const existing = transitions[fromState] ?? [];
      for (const t of targets) {
        if (!existing.includes(t)) existing.push(t);
      }
      transitions[fromState] = existing;
    }
  }
  return transitions;
}

/**
 * Normalizes first-class ZModel attributes (`@@softDelete(...)`, `@@rlsSql()`, `@@customRlsSql()`)
 * into canonical `@@meta("supacloud:...", "...")` lines when feeding legacy ZModel consumers
 * such as `emitPolicyRls`, while ignoring occurrences inside comments and string literals.
 */
export function normalizeZModelFirstClassRlsAttributes(source: string): string {
  let out = "";
  let quote: "'" | '"' | undefined;
  let i = 0;

  while (i < source.length) {
    const ch = source[i]!;
    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < source.length) {
        out += source[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === quote) quote = undefined;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const start = i;
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        i += 1;
      }
      if (i < source.length) i += 2;
      out += source.slice(start, i);
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      const start = i;
      i += 2;
      while (i < source.length && source[i] !== "\n") {
        i += 1;
      }
      out += source.slice(start, i);
      continue;
    }
    if (ch === "@" && source[i + 1] === "@") {
      const rest = source.slice(i);
      const rlsMatch = /^@@(?:rlsSql|customRlsSql)\s*\(\s*\)/.exec(rest);
      if (rlsMatch) {
        out += '@@meta("supacloud:rls", "sql")';
        i += rlsMatch[0].length;
        continue;
      }
      const sdEmptyMatch = /^@@softDelete\s*\(\s*\)/.exec(rest);
      if (sdEmptyMatch) {
        out += '@@meta("supacloud:softDelete", "deletedAt")';
        i += sdEmptyMatch[0].length;
        continue;
      }
      const sdNamedMatch = /^@@softDelete\s*\(\s*(?:field\s*:\s*)?(["'])([A-Za-z_][A-Za-z0-9_]*)\1\s*\)/.exec(rest);
      if (sdNamedMatch) {
        out += `@@meta("supacloud:softDelete", "${sdNamedMatch[2]!}")`;
        i += sdNamedMatch[0].length;
        continue;
      }
    }
    out += ch;
    i += 1;
  }

  return out;
}

/**
 * Parses ZModel source text once into a canonical, strongly-typed `ZModelDocumentIR`.
 */
export function parseZModelIr(zmodelSource: string): ZModelDocumentIR {
  const clean = stripZModelComments(zmodelSource, { preserveDocComments: true });
  const topBlocks = extractZModelTopLevelBlocks(clean);
  const enums = new Set(topBlocks.filter((b) => b.kind === "enum").map((b) => b.name));

  const authFields = new Map<string, ZModelScalarKind>();
  const authBlock = topBlocks.find((b) =>
    b.kind === "type" && splitZModelStatementsWithDocs(b.body).some((s) => /^@@auth\b/.test(s.statement)),
  );
  if (authBlock) {
    for (const { statement } of splitZModelStatementsWithDocs(authBlock.body)) {
      if (statement.startsWith("@@") || statement.startsWith("@")) continue;
      const fm = /^([A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(statement);
      if (fm) {
        authFields.set(fm[1]!, scalarKindOf(fm[2]!, enums));
      }
    }
  }

  interface MutableField extends Omit<ZModelFieldIR, "inverseChildFields" | "inverseParentReferences" | "inverseAmbiguous"> {
    inverseChildFields?: readonly string[];
    inverseParentReferences?: readonly string[];
    inverseAmbiguous?: boolean;
  }

  interface PreliminaryModel {
    readonly modelName: string;
    readonly schema: string;
    readonly table: string;
    readonly ignored: boolean;
    readonly pkColumns: readonly string[];
    readonly fieldToColumn: Map<string, string>;
    readonly tenantColumn?: string;
    readonly updatedAtColumns: readonly string[];
    readonly versionColumns: readonly string[];
    readonly piiColumns: readonly string[];
    readonly fields: MutableField[];
    readonly indexes: ZModelIndexIR[];
    readonly pendingFks: Array<{
      readonly schema: string;
      readonly table: string;
      readonly columns: readonly string[];
      readonly targetModel: string;
      readonly relFieldName: string;
    }>;
    readonly policyRules: ZModelPolicyRuleIR[];
    readonly metas: Map<string, string[]>;
    readonly directives: ZModelSupacloudDirectives;
  }

  const prelimModels: PreliminaryModel[] = [];
  const prelimByName = new Map<string, PreliminaryModel>();

  for (const block of topBlocks) {
    if (block.kind !== "model") continue;
    const modelName = block.name;
    let schema = "public";
    let table = modelName;
    let ignored = false;
    const pkFieldNames: string[] = [];
    const fieldToColumn = new Map<string, string>();
    const updatedAtColumns: string[] = [];
    const versionColumns: string[] = [];
    const piiColumns: string[] = [];
    const fields: MutableField[] = [];
    const rawIndexFieldLists: Array<{ readonly fieldNames: readonly string[]; readonly unique: boolean }> = [];
    const pendingFks: PreliminaryModel["pendingFks"] = [];
    const policyRules: ZModelPolicyRuleIR[] = [];
    const metas = new Map<string, string[]>();

    const firstClassAttrs: Array<{ readonly name: string; readonly args: string }> = [];

    const pushMeta = (key: string, val: string) => {
      const list = metas.get(key) ?? [];
      list.push(val);
      metas.set(key, list);
    };

    for (const { statement, docs } of splitZModelStatementsWithDocs(block.body)) {
      if (statement.startsWith("@@")) {
        const parsedAttr = parseZModelBlockAttribute(statement);
        if (!parsedAttr) continue;
        const attrName = parsedAttr.name;
        const attrArgs = parsedAttr.args;

        if (attrName === "ignore") {
          ignored = true;
          continue;
        }
        if (attrName === "schema") {
          const lit = parseZModelStringLiteral(attrArgs);
          if (lit) schema = lit;
          continue;
        }
        if (attrName === "map") {
          const lit = parseZModelStringLiteral(attrArgs);
          if (lit) table = lit;
          continue;
        }
        if (attrName === "id" || attrName === "unique" || attrName === "index") {
          const firstArg = splitZModelTopLevelCommas(attrArgs)[0] ?? attrArgs;
          const cols = parseStringOrIdentList(firstArg);
          if (cols && cols.length > 0) {
            if (attrName === "id") {
              for (const c of cols) pkFieldNames.push(c);
            }
            rawIndexFieldLists.push({ fieldNames: cols, unique: attrName !== "index" });
          }
          continue;
        }
        if (attrName === "allow" || attrName === "deny") {
          const parts = splitZModelTopLevelCommas(attrArgs);
          if (parts.length >= 2) {
            const opStr = parseZModelStringLiteral(parts[0]!);
            const cond = parts.slice(1).join(", ").trim();
            if (opStr && cond) {
              const ops = opStr
                .split(",")
                .map((s) => s.trim())
                .filter((s): s is "read" | "create" | "update" | "delete" | "all" =>
                  s === "read" || s === "create" || s === "update" || s === "delete" || s === "all",
                );
              if (ops.length > 0) {
                policyRules.push({ kind: attrName, operations: ops, condition: cond });
              }
            }
          }
          continue;
        }
        if (attrName === "meta") {
          const parts = splitZModelTopLevelCommas(attrArgs);
          if (parts.length === 2) {
            const k = parseZModelStringLiteral(parts[0]!);
            const v = parseZModelStringLiteral(parts[1]!);
            if (k !== undefined && v !== undefined) {
              pushMeta(k, v);
            }
          }
          continue;
        }
        firstClassAttrs.push({ name: attrName, args: attrArgs });
        continue;
      }

      if (statement.startsWith("@")) continue;

      const fm = /^([A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*)(\[\]|\?)?(\?)?(?:\s+([\s\S]*))?$/.exec(statement);
      if (!fm) continue;
      const fieldName = fm[1]!;
      const typeName = fm[2]!;
      const mod1 = fm[3] ?? "";
      const mod2 = fm[4] ?? "";
      const isArray = mod1 === "[]";
      const isOptional = mod1 === "?" || mod2 === "?";
      const fieldAttrs = extractZModelFieldAttributes(fm[5] ?? "");

      const isIgnored = fieldAttrs.some((a) => a.name === "ignore");
      const hasRelationAttr = fieldAttrs.some((a) => a.name === "relation");
      const isRelation = hasRelationAttr || (!SCALAR_TYPES.has(typeName) && !enums.has(typeName));

      let colName = fieldName;
      let relationName: string | undefined;
      let relationFromFields: readonly string[] | undefined;
      let relationReferences: readonly string[] | undefined;
      let isId = false;
      let isUnique = false;
      let isUpdatedAt = false;
      let isDbUuid = false;

      for (const attr of fieldAttrs) {
        if (attr.name === "map") {
          const lit = parseZModelStringLiteral(attr.args);
          if (lit) colName = lit;
        } else if (attr.name === "id") {
          isId = true;
        } else if (attr.name === "unique") {
          isUnique = true;
        } else if (attr.name === "updatedAt") {
          isUpdatedAt = true;
        } else if (attr.name.toLowerCase() === "db.uuid") {
          isDbUuid = true;
        } else if (attr.name === "relation") {
          const parsedRel = parseDirectiveArgs(attr.args);
          for (const pos of parsedRel.positional) {
            const lit = parseZModelStringLiteral(pos);
            if (lit !== undefined) relationName = lit;
          }
          const namedRel = parsedRel.named.get("name");
          if (namedRel) {
            const lit = parseZModelStringLiteral(namedRel);
            if (lit !== undefined) relationName = lit;
          }
          const fieldsList = parsedRel.named.get("fields")
            ? parseStringOrIdentList(parsedRel.named.get("fields")!)
            : undefined;
          const refsList = parsedRel.named.get("references")
            ? parseStringOrIdentList(parsedRel.named.get("references")!)
            : undefined;
          if (fieldsList && fieldsList.length > 0) {
            relationFromFields = fieldsList;
          }
          if (refsList && refsList.length > 0) {
            relationReferences = refsList;
          }
        }
      }

      const docJoined = docs.join(" ");
      const piiMatch = /@pii(?:\.mask\(\s*["']([^"']+)["']\s*\)|\(\s*["']([^"']+)["']\s*\)|\.([A-Za-z0-9_]+)|\b)/.exec(docJoined);
      const isPii = Boolean(piiMatch);
      const piiStrategy = piiMatch?.[1] ?? piiMatch?.[2] ?? piiMatch?.[3];

      if (!isIgnored && !isRelation) {
        fieldToColumn.set(fieldName, colName);
        if (isPii && !piiColumns.includes(colName)) piiColumns.push(colName);
        if (isId) pkFieldNames.push(fieldName);
        if (isUpdatedAt) updatedAtColumns.push(colName);
        if (typeName === "Int" && !isArray && (fieldName === "version" || colName === "version")) {
          versionColumns.push(colName);
        }
      }

      if (!isIgnored && isRelation && !isArray && relationFromFields && relationFromFields.length > 0) {
        pendingFks.push({
          schema,
          table,
          columns: relationFromFields,
          targetModel: typeName,
          relFieldName: fieldName,
        });
      }

      fields.push({
        name: fieldName,
        column: colName,
        typeName,
        scalarKind: isRelation || isArray ? "other" : scalarKindOf(typeName, enums),
        isOptional,
        isArray,
        isRelation,
        isIgnored,
        isId,
        isUnique,
        isUpdatedAt,
        isDbUuid,
        isPii,
        ...(piiStrategy !== undefined ? { piiStrategy } : {}),
        ...(relationName !== undefined ? { relationName } : {}),
        ...(relationFromFields !== undefined ? { relationFromFields } : {}),
        ...(relationReferences !== undefined ? { relationReferences } : {}),
        attributes: fieldAttrs,
        docComments: docs,
      });
    }

    const indexes: ZModelIndexIR[] = [];
    for (const f of fields) {
      if (!f.isIgnored && !f.isRelation && (f.isId || f.isUnique)) {
        indexes.push({ schema, table, columns: [f.column], unique: true, method: "btree" });
      }
    }
    for (const rawIdx of rawIndexFieldLists) {
      const cols = rawIdx.fieldNames.map((fn) => fieldToColumn.get(fn) ?? fn);
      indexes.push({ schema, table, columns: cols, unique: rawIdx.unique, method: "btree" });
    }

    const pkColumns = pkFieldNames
      .map((f) => fieldToColumn.get(f) ?? f)
      .filter((col, idx, arr) => arr.indexOf(col) === idx);
    if (pkColumns.length === 0 && fieldToColumn.has("id")) {
      pkColumns.push(fieldToColumn.get("id")!);
    }
    const tenantColumn = fieldToColumn.get("tenantId")
      ?? ([...fieldToColumn.values()].includes("tenant_id") ? "tenant_id" : undefined);

    // Resolve first-class directives alongside legacy @@meta("supacloud:...", "...")
    let customSqlRls = (metas.get("supacloud:rls") ?? []).some((v) => v.trim() === "sql");
    let softDeleteField: string | undefined;
    let softDeleteColumn: string | undefined;
    let audit = (metas.get("supacloud:audit") ?? []).some((v) => v.trim().toLowerCase() === "true");
    let optimisticLock: ZModelOptimisticLockDirective | undefined;
    const fsmList: ZModelFsmDirective[] = [];
    const outboxList: ZModelOutboxDirective[] = [];
    let hybridSearch: ZModelHybridSearchDirective | undefined;
    let realtimeMode = metas.get("supacloud:realtime")?.[0]?.trim().toLowerCase() as
      | "true"
      | "full"
      | "invalidation"
      | "shapes"
      | undefined;
    let replicaIdentityFull =
      realtimeMode === "full"
      || (metas.get("supacloud:replicaIdentity") ?? []).some((v) => v.trim().toLowerCase() === "full");
    const realtimeChannels: string[] = [...(metas.get("supacloud:realtimeChannel") ?? [])];

    // 1. Legacy @@meta parsing
    const rawSoftDel = metas.get("supacloud:softDelete")?.[0]?.trim();
    if (rawSoftDel !== undefined) {
      const targetField = !rawSoftDel || rawSoftDel === "true" ? "deletedAt" : rawSoftDel;
      const col = fieldToColumn.get(targetField);
      if (!col) {
        failIr(`${modelName} @@meta("supacloud:softDelete", "${rawSoftDel}") references unknown field "${targetField}"`);
      }
      softDeleteField = targetField;
      softDeleteColumn = col;
    }

    const rawLock = metas.get("supacloud:optimisticLock")?.[0]?.trim();
    if (rawLock !== undefined && rawLock !== "false") {
      const mode: "auto" | "strict" = rawLock === "strict" ? "strict" : "auto";
      const col = rawLock !== "true" && rawLock !== "strict"
        ? (fieldToColumn.get(rawLock) ?? rawLock)
        : (versionColumns[0] ?? "version");
      optimisticLock = { mode, column: col };
    }

    for (const rawFsm of metas.get("supacloud:transitions") ?? []) {
      const colonIdx = rawFsm.indexOf(":");
      if (colonIdx <= 0) {
        failIr(`Invalid @@meta("supacloud:transitions") on ${modelName}: expected "<field>: from->to1|to2, ..."`);
      }
      const fName = rawFsm.slice(0, colonIdx).trim();
      const cName = fieldToColumn.get(fName);
      if (!cName) {
        failIr(`Unknown field "${fName}" in @@meta("supacloud:transitions") on model ${modelName}`);
      }
      const transitions = parseTransitionRulesList([rawFsm.slice(colonIdx + 1)], modelName, fName, failIr);
      if (Object.keys(transitions).length > 0) {
        fsmList.push({ fieldName: fName, columnName: cName, transitions });
      }
    }

    for (const rawOutbox of metas.get("supacloud:outbox") ?? []) {
      const kv = new Map<string, string>();
      for (const part of rawOutbox.split(";")) {
        const eq = part.indexOf("=");
        if (eq > 0) kv.set(part.slice(0, eq).trim().toLowerCase(), part.slice(eq + 1).trim());
        else if (part.trim() && part.trim().toLowerCase() !== "true") kv.set("queue", part.trim());
      }
      const rawQueue = kv.get("queue") ?? `${table}_events`;
      const queueName = rawQueue.replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").toLowerCase().slice(0, 47) || `${sanitizeSlug(table)}_events`;
      const rawEvents = (kv.get("events") ?? "insert,update,delete")
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter((s): s is ZModelOutboxEvent => s === "insert" || s === "update" || s === "delete");
      const events: readonly ZModelOutboxEvent[] = rawEvents.length > 0 ? [...new Set(rawEvents)] : ["insert", "update", "delete"];
      outboxList.push({ queueName, events });
    }

    const rawHybrid = metas.get("supacloud:hybridSearch")?.[0]?.trim();
    if (rawHybrid) {
      const kv = new Map<string, string>();
      for (const pair of rawHybrid.split(";")) {
        const eq = pair.indexOf("=");
        if (eq > 0) kv.set(pair.slice(0, eq).trim().toLowerCase(), pair.slice(eq + 1).trim());
      }
      const fieldNames = (kv.get("fields") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      if (fieldNames.length === 0) {
        failIr(`@@meta("supacloud:hybridSearch") on ${modelName} requires "fields=col1,col2"`);
      }
      const textColumns = fieldNames.map((f) => {
        const col = fieldToColumn.get(f);
        if (!col) failIr(`Unknown field "${f}" in @@meta("supacloud:hybridSearch") on model ${modelName}`);
        return col;
      });
      const dimensions = Number.parseInt(kv.get("dim") ?? "1536", 10);
      if (!Number.isInteger(dimensions) || dimensions < 1 || dimensions > 16_000) {
        failIr(`Invalid vector dimension in @@meta("supacloud:hybridSearch") on ${modelName}`);
      }
      const embeddingColumn = kv.get("embedding") ?? "embedding";
      const searchTextColumn = kv.get("searchtext") ?? "search_text";
      const ftsConfig = kv.get("ftsconfig") ?? "simple";
      if (!IDENT_RE.test(ftsConfig)) failIr(`Invalid ftsConfig "${ftsConfig}" on ${modelName}`);
      const rpcName = kv.get("rpc");
      if (rpcName !== undefined && !IDENT_RE.test(rpcName)) {
        failIr(`Invalid hybrid search rpc name "${rpcName}" on ${modelName}`);
      }
      hybridSearch = {
        fields: fieldNames,
        textColumns,
        dimensions,
        embeddingColumn,
        searchTextColumn,
        ftsConfig,
        ...(rpcName !== undefined ? { rpcName } : {}),
      };
    }

    // 2. First-class typed directives: @@fsm, @@outbox, @@hybridSearch, @@softDelete, @@optimisticLock, @@audit, @@realtime, @@rlsSql / @@customRlsSql
    for (const attr of firstClassAttrs) {
      const parsed = parseDirectiveArgs(attr.args);
      if (attr.name === "rlsSql" || attr.name === "customRlsSql") {
        customSqlRls = true;
        pushMeta("supacloud:rls", "sql");
        continue;
      }
      if (attr.name === "audit") {
        const enabledRaw = parsed.named.get("enabled") ?? parsed.positional[0];
        audit = enabledRaw === undefined || enabledRaw.trim() !== "false";
        if (audit) pushMeta("supacloud:audit", "true");
        continue;
      }
      if (attr.name === "softDelete") {
        const rawField = parsed.named.get("field") ?? parsed.positional[0];
        const fName = rawField ? (parseZModelStringLiteral(rawField) ?? rawField.trim()) : "deletedAt";
        const col = fieldToColumn.get(fName);
        if (!col) {
          failIr(`${modelName} @@softDelete references unknown field "${fName}"`);
        }
        softDeleteField = fName;
        softDeleteColumn = col;
        pushMeta("supacloud:softDelete", fName);
        continue;
      }
      if (attr.name === "optimisticLock") {
        const modeRaw = parsed.named.get("mode") ?? parsed.positional[0];
        const modeLit = modeRaw ? (parseZModelStringLiteral(modeRaw) ?? modeRaw.trim()) : "auto";
        if (modeLit === "false") continue;
        const mode: "auto" | "strict" = modeLit === "strict" ? "strict" : "auto";
        const fieldRaw = parsed.named.get("field");
        const fName = fieldRaw ? (parseZModelStringLiteral(fieldRaw) ?? fieldRaw.trim()) : undefined;
        const col = fName ? (fieldToColumn.get(fName) ?? fName) : (versionColumns[0] ?? "version");
        optimisticLock = { mode, column: col };
        pushMeta("supacloud:optimisticLock", mode === "strict" ? "strict" : (fName ?? "true"));
        continue;
      }
      if (attr.name === "fsm") {
        const fieldRaw = parsed.named.get("field") ?? parsed.positional[0];
        const fName = fieldRaw ? (parseZModelStringLiteral(fieldRaw) ?? fieldRaw.trim()) : "";
        if (!fName) {
          failIr(`@@fsm on ${modelName} requires field: "<fieldName>"`);
        }
        const cName = fieldToColumn.get(fName);
        if (!cName) {
          failIr(`Unknown field "${fName}" in @@fsm on model ${modelName}`);
        }
        const transRaw = parsed.named.get("transitions") ?? parsed.positional[1] ?? "";
        const list = parseStringOrIdentList(transRaw)
          ?? (parseZModelStringLiteral(transRaw) !== undefined ? [parseZModelStringLiteral(transRaw)!] : []);
        if (list.length === 0) {
          failIr(`@@fsm on ${modelName}.${fName} requires transitions: ["from->to", ...]`);
        }
        const transitions = parseTransitionRulesList(list, modelName, fName, failIr);
        if (Object.keys(transitions).length > 0) {
          fsmList.push({ fieldName: fName, columnName: cName, transitions });
          pushMeta("supacloud:transitions", `${fName}: ${list.join(", ")}`);
        }
        continue;
      }
      if (attr.name === "outbox") {
        const queueRaw = parsed.named.get("queue") ?? parsed.positional[0];
        const rawQueue = queueRaw ? (parseZModelStringLiteral(queueRaw) ?? queueRaw.trim()) : `${table}_events`;
        const queueName = rawQueue.replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").toLowerCase().slice(0, 47) || `${sanitizeSlug(table)}_events`;
        const eventsRaw = parsed.named.get("events");
        const parsedList = eventsRaw ? parseStringOrIdentList(eventsRaw) : undefined;
        const events: readonly ZModelOutboxEvent[] = parsedList && parsedList.length > 0
          ? [...new Set(parsedList.map((e) => e.toLowerCase()).filter((e): e is ZModelOutboxEvent => e === "insert" || e === "update" || e === "delete"))]
          : ["insert", "update", "delete"];
        outboxList.push({ queueName, events });
        pushMeta("supacloud:outbox", `queue=${queueName};events=${events.join(",")}`);
        continue;
      }
      if (attr.name === "hybridSearch") {
        const fieldsRaw = parsed.named.get("fields") ?? parsed.positional[0] ?? "";
        const fieldNames = parseStringOrIdentList(fieldsRaw) ?? [];
        if (fieldNames.length === 0) {
          failIr(`@@hybridSearch on ${modelName} requires fields: ["field1", "field2"]`);
        }
        const textColumns = fieldNames.map((f) => {
          const col = fieldToColumn.get(f);
          if (!col) failIr(`Unknown field "${f}" in @@hybridSearch on model ${modelName}`);
          return col;
        });
        const dimRaw = parsed.named.get("dim") ?? parsed.named.get("dimensions") ?? "1536";
        const dimensions = Number.parseInt(dimRaw, 10);
        if (!Number.isInteger(dimensions) || dimensions < 1 || dimensions > 16_000) {
          failIr(`Invalid vector dimension in @@hybridSearch on ${modelName}`);
        }
        const embRaw = parsed.named.get("embedding");
        const embeddingColumn = embRaw ? (parseZModelStringLiteral(embRaw) ?? embRaw.trim()) : "embedding";
        const stRaw = parsed.named.get("searchText");
        const searchTextColumn = stRaw ? (parseZModelStringLiteral(stRaw) ?? stRaw.trim()) : "search_text";
        const ftsRaw = parsed.named.get("ftsConfig");
        const ftsConfig = ftsRaw ? (parseZModelStringLiteral(ftsRaw) ?? ftsRaw.trim()) : "simple";
        if (!IDENT_RE.test(ftsConfig)) failIr(`Invalid ftsConfig "${ftsConfig}" on ${modelName}`);
        const rpcRaw = parsed.named.get("rpc");
        const rpcName = rpcRaw ? (parseZModelStringLiteral(rpcRaw) ?? rpcRaw.trim()) : undefined;
        if (rpcName !== undefined && !IDENT_RE.test(rpcName)) {
          failIr(`Invalid hybrid search rpc name "${rpcName}" on ${modelName}`);
        }
        hybridSearch = {
          fields: fieldNames,
          textColumns,
          dimensions,
          embeddingColumn,
          searchTextColumn,
          ftsConfig,
          ...(rpcName !== undefined ? { rpcName } : {}),
        };
        pushMeta(
          "supacloud:hybridSearch",
          `fields=${fieldNames.join(",")};dim=${dimensions};embedding=${embeddingColumn};searchText=${searchTextColumn};ftsConfig=${ftsConfig}${rpcName ? `;rpc=${rpcName}` : ""}`,
        );
        continue;
      }
      if (attr.name === "realtime") {
        const modeRaw = parsed.named.get("mode") ?? parsed.positional[0];
        const modeLit = modeRaw ? (parseZModelStringLiteral(modeRaw) ?? modeRaw.trim()).toLowerCase() : "true";
        if (modeLit === "true" || modeLit === "full" || modeLit === "invalidation" || modeLit === "shapes") {
          realtimeMode = modeLit;
          if (modeLit === "full") replicaIdentityFull = true;
          pushMeta("supacloud:realtime", modeLit);
        }
        const channelRaw = parsed.named.get("channel");
        if (channelRaw) {
          const chLit = parseZModelStringLiteral(channelRaw);
          if (chLit) {
            realtimeChannels.push(chLit);
            pushMeta("supacloud:realtimeChannel", chLit);
          }
        }
        const channelsRaw = parsed.named.get("channels");
        if (channelsRaw) {
          for (const chLit of parseStringOrIdentList(channelsRaw) ?? []) {
            realtimeChannels.push(chLit);
            pushMeta("supacloud:realtimeChannel", chLit);
          }
        }
      }
    }

    const directives: ZModelSupacloudDirectives = {
      customSqlRls,
      ...(softDeleteField !== undefined ? { softDeleteField } : {}),
      ...(softDeleteColumn !== undefined ? { softDeleteColumn } : {}),
      audit,
      ...(optimisticLock !== undefined ? { optimisticLock } : {}),
      fsm: fsmList,
      outbox: outboxList,
      ...(hybridSearch !== undefined ? { hybridSearch } : {}),
      ...(realtimeMode !== undefined || replicaIdentityFull || realtimeChannels.length > 0
        ? {
            realtime: {
              ...(realtimeMode !== undefined ? { mode: realtimeMode } : {}),
              replicaIdentityFull,
              channels: realtimeChannels,
            },
          }
        : {}),
    };

    const prelim: PreliminaryModel = {
      modelName,
      schema,
      table,
      ignored,
      pkColumns,
      fieldToColumn,
      ...(tenantColumn !== undefined ? { tenantColumn } : {}),
      updatedAtColumns,
      versionColumns,
      piiColumns,
      fields,
      indexes,
      pendingFks,
      policyRules,
      metas,
      directives,
    };
    prelimModels.push(prelim);
    prelimByName.set(modelName, prelim);
  }

  // Resolve 1-to-many inverse relation bindings across models
  for (const parent of prelimModels) {
    for (const field of parent.fields) {
      if (!field.isRelation || !field.isArray) continue;
      const child = prelimByName.get(field.typeName);
      if (!child) continue;
      const candidates = child.fields.filter(
        (cand) =>
          !cand.isIgnored
          && cand.isRelation
          && !cand.isArray
          && cand.typeName === parent.modelName
          && cand.relationFromFields !== undefined
          && cand.relationReferences !== undefined
          && (field.relationName !== undefined
            ? cand.relationName === field.relationName
            : cand.relationName === undefined),
      );
      if (candidates.length === 1) {
        field.inverseChildFields = candidates[0]!.relationFromFields!;
        field.inverseParentReferences = candidates[0]!.relationReferences!;
      } else if (candidates.length > 1) {
        field.inverseAmbiguous = true;
      }
    }
  }

  const finalModels: ZModelModelIR[] = prelimModels.map((m) => {
    const foreignKeys: ZModelForeignKeyIR[] = m.pendingFks.map((fk) => {
      const target = prelimByName.get(fk.targetModel);
      return {
        schema: fk.schema,
        table: fk.table,
        columns: fk.columns.map((fn) => m.fieldToColumn.get(fn) ?? fn),
        targetModel: fk.targetModel,
        targetTable: target?.table ?? fk.targetModel,
        constraintName: `${fk.table}_${fk.relFieldName}_fkey`,
      };
    });
    return {
      modelName: m.modelName,
      schema: m.schema,
      table: m.table,
      ignored: m.ignored,
      pkColumns: m.pkColumns,
      fieldToColumn: m.fieldToColumn,
      ...(m.tenantColumn !== undefined ? { tenantColumn: m.tenantColumn } : {}),
      updatedAtColumns: m.updatedAtColumns,
      versionColumns: m.versionColumns,
      piiColumns: m.piiColumns,
      fields: m.fields,
      indexes: m.indexes,
      foreignKeys,
      policyRules: m.policyRules,
      metas: m.metas,
      directives: m.directives,
    };
  });

  const modelsByName = new Map(finalModels.map((m) => [m.modelName, m]));
  return {
    enums,
    authFields,
    models: finalModels,
    modelsByName,
  };
}
