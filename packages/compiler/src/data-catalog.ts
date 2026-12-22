import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve, win32 } from "node:path";
import { Type, type Static } from "typebox";
import { Errors } from "typebox/value";
import { createPrecompiledTypeBoxCheck } from "./typebox-aot";

/**
 * Compiler-owned binding of REST and GraphQL to one ZenStack schema.
 *
 * The ZModel is the schema owner. Postrust and the Lite Data API are
 * PostgREST-compatible REST execution surfaces. They do not own the schema.
 * Public GraphQL is the Postrust Hasura dialect at `/graphql/v1`, rewritten to
 * `/v1/graphql` on the tenant REST port. This module records that binding and
 * the projection status of row policies. It does not emit REST types, GraphQL
 * SDL, or GRANT statements. Lite `/graphql/v1` executes the same Hasura read
 * shape under PostgreSQL GRANT and RLS. Its remaining limits are the
 * `lite-graphql-read-limits` gap.
 */

export const DATA_CATALOG_VERSION = 1 as const;

export const PUBLIC_GRAPHQL_CONTRACT = {
  path: "/graphql/v1",
  rewritePath: "/v1/graphql",
  acceptProfile: null,
  contentProfile: null,
  dialect: "postrust-hasura",
} as const;

export const GRAPHQL_SURFACE_POLICY = {
  readOnly: true,
  writes: "durable-command-or-postrust-rest",
  subscriptions: "realtime-websocket",
  gatewayErrorCode: "GRAPHQL_MUTATION_DISABLED",
  adr: "docs/architecture/graphql-mutation-boundary.md",
} as const;

export const DATA_PLANE_ROLES: ["anon", "authenticated", "service_role"] = ["anon", "authenticated", "service_role"];

export const CLUSTER_LOGIN_ROLES: ["supabase_auth_admin", "supabase_admin"] = ["supabase_auth_admin", "supabase_admin"];

export const REST_EXECUTION_SURFACES = ["postrust", "lite"] as const;

export type RestExecutionSurface = (typeof REST_EXECUTION_SURFACES)[number];

/** Standing limits of this contract version. They are not a per-file scan. */
export const DATA_CATALOG_GAPS: [
  "rest-types-not-generated-from-catalog",
  "graphql-sdl-not-generated-from-catalog",
  "grants-not-emitted-from-catalog",
  "graphql-db-pre-request-not-applied",
  "lite-graphql-read-limits",
  "generated-typescript-model-not-proven-equal-to-zmodel",
] = [
  "rest-types-not-generated-from-catalog",
  "graphql-sdl-not-generated-from-catalog",
  "grants-not-emitted-from-catalog",
  "graphql-db-pre-request-not-applied",
  "lite-graphql-read-limits",
  "generated-typescript-model-not-proven-equal-to-zmodel",
];

export type DataCatalogGap = (typeof DATA_CATALOG_GAPS)[number];

const dataCatalogGapSchema = Type.Union([
  Type.Literal("rest-types-not-generated-from-catalog"),
  Type.Literal("graphql-sdl-not-generated-from-catalog"),
  Type.Literal("grants-not-emitted-from-catalog"),
  Type.Literal("graphql-db-pre-request-not-applied"),
  Type.Literal("lite-graphql-read-limits"),
  Type.Literal("generated-typescript-model-not-proven-equal-to-zmodel"),
]);

const closed = { additionalProperties: false } as const;
const hashString = Type.String({ pattern: "^[a-f0-9]{64}$" });
const sqlName = Type.String({ minLength: 1, maxLength: 63 });

const nativeDbTypeSchema = Type.Union([
  Type.Literal("uuid"),
  Type.Literal("date"),
  Type.Literal("timestamptz"),
  Type.Literal("varchar"),
  Type.Literal("char"),
]);

export type CatalogNativeDbType = Static<typeof nativeDbTypeSchema>;

const fieldSchema = Type.Object({
  name: sqlName,
  column: sqlName,
  typeName: Type.String({ minLength: 1 }),
  kind: Type.Union([
    Type.Literal("scalar"),
    Type.Literal("enum"),
    Type.Literal("relation"),
    Type.Literal("unsupported"),
  ]),
  optional: Type.Boolean(),
  array: Type.Boolean(),
  id: Type.Boolean(),
  unique: Type.Boolean(),
  ignored: Type.Boolean(),
  nativeDbType: Type.Optional(nativeDbTypeSchema),
  maxChars: Type.Optional(Type.Integer({ minimum: 1 })),
}, closed);

const modelSchema = Type.Object({
  name: sqlName,
  schema: sqlName,
  table: sqlName,
  ignored: Type.Boolean(),
  identity: Type.Union([Type.Literal("field"), Type.Literal("compound"), Type.Literal("none")]),
  fields: Type.Array(fieldSchema),
}, closed);

const enumValueSchema = Type.Object({
  name: sqlName,
  value: sqlName,
}, closed);

const enumSchema = Type.Object({
  name: sqlName,
  values: Type.Array(enumValueSchema, { minItems: 1 }),
}, closed);

const policyRole = Type.Literal("authenticated");
const projectedPolicy = Type.Object({
  status: Type.Literal("projected"),
  reading: Type.Literal("row-policies-emitted"),
  role: policyRole,
  statementCount: Type.Integer({ minimum: 1 }),
  hash: hashString,
  reason: Type.Null(),
}, closed);
const noRowPolicy = Type.Object({
  status: Type.Literal("no-row-policy"),
  reading: Type.Literal("no-row-policy-declared"),
  role: policyRole,
  statementCount: Type.Literal(0),
  hash: hashString,
  reason: Type.Null(),
}, closed);
const incompletePolicy = Type.Object({
  status: Type.Literal("not-projected"),
  reading: Type.Literal("projection-incomplete"),
  role: policyRole,
  statementCount: Type.Literal(0),
  hash: Type.Null(),
  reason: Type.String({ minLength: 1, maxLength: 200 }),
}, closed);
function restSurface<Execution extends "postrust" | "lite", Serves extends boolean>(
  execution: Execution,
  servesPublicRest: Serves,
) {
  return Type.Object({
    schemaOwner: Type.Literal("zenstack"),
    executionIsSchemaOwner: Type.Literal(false),
    contract: Type.Literal("postgrest-compatible"),
    execution: Type.Literal(execution),
    servesPublicRest: Type.Literal(servesPublicRest),
    generatedFromCatalog: Type.Boolean(),
    openApi: Type.Literal("not-emitted"),
  }, closed);
}

export const dataCatalogDocumentSchema = Type.Object({
  version: Type.Literal(DATA_CATALOG_VERSION),
  schemaOwner: Type.Literal("zenstack"),
  database: Type.Literal("postgresql"),
  schemaPath: Type.String({ minLength: 1 }),
  schemaHash: hashString,
  authType: Type.Union([sqlName, Type.Null()]),
  authClaims: Type.Array(sqlName),
  enums: Type.Array(enumSchema),
  models: Type.Array(modelSchema, { minItems: 1 }),
  authorization: Type.Object({
    identity: Type.Literal("gotrue-jwt"),
    roles: Type.Tuple([
      Type.Literal("anon"),
      Type.Literal("authenticated"),
      Type.Literal("service_role"),
    ]),
    clusterLoginRolesUnchanged: Type.Tuple([
      Type.Literal("supabase_auth_admin"),
      Type.Literal("supabase_admin"),
    ]),
    enforcement: Type.Literal("postgresql-grant-and-rls"),
    modelPolicyAdapter: Type.Literal("zenstack"),
    binding: Type.Literal("verified-jwt-role-then-postgres"),
    isolation: Type.Literal("one-database-per-project"),
    emittedGrant: Type.Boolean(),
    emittedRowPolicy: Type.Boolean(),
  }, closed),
  rest: Type.Union([
    restSurface("postrust", true),
    restSurface("lite", false),
  ]),
  graphql: Type.Object({
    schemaOwner: Type.Literal("zenstack"),
    publicPath: Type.Literal(PUBLIC_GRAPHQL_CONTRACT.path),
    rewritePath: Type.Literal(PUBLIC_GRAPHQL_CONTRACT.rewritePath),
    acceptProfile: Type.Null(),
    contentProfile: Type.Null(),
    dialect: Type.Literal(PUBLIC_GRAPHQL_CONTRACT.dialect),
    generatedFromCatalog: Type.Boolean(),
    clientDefault: Type.Literal(PUBLIC_GRAPHQL_CONTRACT.path),
    postrustHasuraDialect: Type.Literal("public-contract"),
  }, closed),
  policyRls: Type.Union([projectedPolicy, noRowPolicy, incompletePolicy]),
  gaps: Type.Array(dataCatalogGapSchema),
}, closed);

export type DataCatalogDocument = Static<typeof dataCatalogDocumentSchema>;

export interface DataCatalogConfig {
  /** Absolute path of the ZenStack ZModel that owns the catalog. */
  schema: string;
  /** PostgREST-compatible REST process. Not a GraphQL schema owner. */
  restExecution: RestExecutionSurface;
  /** Generate `rest-types.ts` directly from `data-catalog.json`. */
  emitRestTypes?: boolean;
  /** Generate `catalog.graphql` directly from `data-catalog.json`. */
  emitGraphqlSdl?: boolean;
  /** Emit role-scoped GRANT/REVOKE statements into `grants.sql`. */
  emitGrants?: boolean;
  /** Emit `FORCE ROW LEVEL SECURITY` alongside `ENABLE ROW LEVEL SECURITY`. */
  forceRls?: boolean;
  /** Project anonymous-reachable ZModel rules to the `anon` role alongside `authenticated`. */
  includeAnonPolicies?: boolean;
  /** Prove the generated TypeScript `modelSchema` matches ZModel models, fields, and enums. */
  verifyModelEquivalence?: boolean;
  /** Confirm GraphQL requests apply `db-pre-request` (`public.set_request_context`) and singular `request.jwt.claim.*` GUCs. */
  dbPreRequestVerified?: boolean;
}

export interface CompileDataCatalogInput {
  source: string;
  /** Repository-relative POSIX path ending in `.zmodel`. */
  schemaPath: string;
  restExecution: RestExecutionSurface;
  emitRestTypes?: boolean;
  emitGraphqlSdl?: boolean;
  emitGrants?: boolean;
  modelEquivalenceVerified?: boolean;
  dbPreRequestVerified?: boolean;
}

export class DataCatalogError extends Error {
  readonly code = "data-catalog" as const;

  constructor(message: string) {
    super(message);
    this.name = "DataCatalogError";
  }
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const SCALARS = new Set(["String", "Boolean", "Int", "BigInt", "Float", "Decimal", "DateTime", "Json", "Bytes"]);
const BLOCK_KINDS = new Set(["model", "enum", "type", "datasource", "plugin", "generator"]);

const FORBIDDEN_CATALOG_KEYS: Readonly<Record<string, string>> = {
  graphql: "Public GraphQL is Postrust Hasura at /graphql/v1. The catalog does not accept a GraphQL owner or dialect.",
  graphqlDialect: "The public dialect is Postrust Hasura and is not selectable. The schema owner stays ZenStack.",
  graphqlOwner: "The schema owner is ZenStack. Postrust does not own the schema.",
  publicPath: "The public GraphQL path stays /graphql/v1.",
  publicEntry: "The public GraphQL path stays /graphql/v1.",
  roles: "Data-plane roles stay anon, authenticated, and service_role.",
  schemaOwner: "The schema owner is the ZenStack schema.",
  hasura: "Hasura is not a catalog owner. Public GraphQL is the Postrust Hasura dialect at /graphql/v1.",
  dialect: "The catalog does not select a GraphQL dialect. Public GraphQL is Postrust Hasura at /graphql/v1.",
};

function fail(message: string): never {
  throw new DataCatalogError(message);
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function assertSqlName(value: string, label: string): string {
  if (!IDENT.test(value)) fail(`${label} requires a SQL identifier of at most 63 characters`);
  return value;
}

function unquote(literal: string, label: string): string {
  const matched = /^(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)')$/.exec(literal);
  if (!matched) fail(`${label} requires one identifier string`);
  return (matched[1] ?? matched[2] ?? "").replaceAll("\\\\", "\\").replaceAll("\\'", "'").replaceAll('\\"', '"');
}

function stringArg(args: string, label: string): string {
  return assertSqlName(unquote(args.trim(), label), label);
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

interface Block {
  kind: string;
  name: string;
  body: string;
}

function blocks(source: string): Block[] {
  const found: Block[] = [];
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
    if (!BLOCK_KINDS.has(kind)) {
      if (kind === "view") fail("view blocks are outside this catalog slice");
      if (kind === "import") fail("catalog schema imports are not expanded; pass one self-contained ZModel");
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

function modelAttribute(statement: string): { name: string; args: string } | undefined {
  const matched = /^@@([A-Za-z_][A-Za-z0-9_]*)\s*(?:\(([\s\S]*)\))?\s*$/.exec(statement);
  if (!matched) return;
  return { name: matched[1]!, args: (matched[2] ?? "").trim() };
}

function withoutStrings(input: string): string {
  return input.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, " ");
}

function hasAttribute(statement: string, name: string): boolean {
  return new RegExp(`(?:^|[^A-Za-z0-9_@])@${name}\\b`).test(withoutStrings(statement));
}

function mappedColumn(statement: string, label: string): string | undefined {
  const found = [...statement.matchAll(/@map\(\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')\s*\)/g)];
  if (found.length > 1) fail(`${label} has more than one @map`);
  const literal = found[0]?.[1];
  if (!literal) return;
  return stringArg(literal, `${label} @map`);
}

interface ParsedField {
  name: string;
  column: string;
  typeName: string;
  optional: boolean;
  array: boolean;
  id: boolean;
  unique: boolean;
  ignored: boolean;
  nativeDbType?: CatalogNativeDbType;
  maxChars?: number;
}

function parseNativeDbMetadata(
  statement: string,
  typeName: string,
): { nativeDbType?: CatalogNativeDbType; maxChars?: number } {
  const clean = withoutStrings(statement);
  if (typeName === "String") {
    if (/(?:^|[^A-Za-z0-9_@])@db\.Uuid\b/.test(clean)) {
      return { nativeDbType: "uuid" };
    }
    const varcharMatch = /(?:^|[^A-Za-z0-9_@])@db\.(VarChar|Char)\(\s*(\d+)\s*\)/.exec(clean);
    if (varcharMatch) {
      const maxChars = Number(varcharMatch[2]);
      if (Number.isSafeInteger(maxChars) && maxChars >= 1) {
        return {
          nativeDbType: varcharMatch[1] === "VarChar" ? "varchar" : "char",
          maxChars,
        };
      }
    }
  } else if (typeName === "DateTime") {
    if (/(?:^|[^A-Za-z0-9_@])@db\.Date\b/.test(clean)) {
      return { nativeDbType: "date" };
    }
    if (
      /(?:^|[^A-Za-z0-9_@])@db\.Timestamptz(?:\(\s*\d+\s*\))?\b/.test(clean)
      || /(?:^|[^A-Za-z0-9_@])@db\.Timestamp(?:\(\s*\d+\s*\))?\b/.test(clean)
    ) {
      return { nativeDbType: "timestamptz" };
    }
  }
  return {};
}

function parseField(statement: string, label: string): ParsedField {
  let index = 0;
  const readIdent = (what: string): string => {
    const start = index;
    if (!/[A-Za-z_]/.test(statement[index] ?? "")) fail(`${label} expected ${what}`);
    index += 1;
    while (index < statement.length && /[A-Za-z0-9_]/.test(statement[index]!)) index += 1;
    return statement.slice(start, index);
  };
  const name = assertSqlName(readIdent("a field name"), `${label} field`);
  while (index < statement.length && /\s/.test(statement[index]!)) index += 1;
  let typeName = readIdent("a field type");
  let optional = false;
  let array = false;
  if (statement[index] === "?") {
    optional = true;
    index += 1;
  }
  if (statement[index] === "[") {
    if (statement[index + 1] !== "]") fail(`${label}.${name} has an unsupported list type`);
    array = true;
    index += 2;
  }
  if (statement[index] === "?") {
    optional = true;
    index += 1;
  }
  if (typeName === "Unsupported" && statement[index] === "(") {
    let depth = 0;
    let quote: "'" | "\"" | undefined;
    for (; index < statement.length; index += 1) {
      const char = statement[index]!;
      if (quote) {
        if (char === "\\") index += 1;
        else if (char === quote) quote = undefined;
        continue;
      }
      if (char === "'" || char === "\"") {
        quote = char;
        continue;
      }
      if (char === "(") depth += 1;
      if (char === ")") {
        depth -= 1;
        if (depth === 0) {
          index += 1;
          break;
        }
      }
    }
    if (depth !== 0) fail(`${label}.${name} has an unterminated Unsupported type`);
  }
  const rest = statement.slice(index);
  if (rest.trim() && !/^\s+@/.test(rest)) fail(`${label}.${name} has unsupported field syntax`);
  const column = mappedColumn(statement, `${label}.${name}`) ?? name;
  const nativeMeta = parseNativeDbMetadata(statement, typeName);
  return {
    name,
    column,
    typeName,
    optional,
    array,
    id: hasAttribute(statement, "id"),
    unique: hasAttribute(statement, "unique"),
    ignored: hasAttribute(statement, "ignore"),
    ...(nativeMeta.nativeDbType !== undefined ? { nativeDbType: nativeMeta.nativeDbType } : {}),
    ...(nativeMeta.maxChars !== undefined ? { maxChars: nativeMeta.maxChars } : {}),
  };
}

function readFields(body: string, label: string): ParsedField[] {
  const fields: ParsedField[] = [];
  const names = new Set<string>();
  for (const statement of splitStatements(body)) {
    if (statement.startsWith("@@") || statement.startsWith("@")) continue;
    const field = parseField(statement, label);
    if (names.has(field.name)) fail(`${label} declares ${field.name} more than once`);
    names.add(field.name);
    fields.push(field);
  }
  return fields;
}

function providerOf(body: string): void {
  const matched = /provider\s*=\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/.exec(body);
  if (!matched?.[1]) fail("datasource provider must be postgresql");
  const provider = unquote(matched[1], "datasource provider");
  if (provider !== "postgresql") fail(`datasource provider '${provider}' is not postgresql`);
}

interface CatalogShape {
  authType: string | null;
  authClaims: string[];
  enums: Array<{ name: string; values: Array<{ name: string; value: string }> }>;
  models: Array<{
    name: string;
    schema: string;
    table: string;
    ignored: boolean;
    identity: "field" | "compound" | "none";
    fields: Array<ParsedField & { kind: "scalar" | "enum" | "relation" | "unsupported" }>;
  }>;
}

function readCatalog(source: string): CatalogShape {
  if (source.includes("\0")) fail("ZModel contains a NUL character");
  const stripped = stripComments(source.replaceAll("\r\n", "\n"));
  if (/^\s*import\b/m.test(stripped)) fail("catalog schema imports are not expanded; pass one self-contained ZModel");
  const parsed = blocks(stripped);
  for (const block of parsed) {
    if (block.kind === "datasource") providerOf(block.body);
  }
  const enums = parsed.filter((block) => block.kind === "enum").map((block) => {
    const name = assertSqlName(block.name, "enum");
    const values: Array<{ name: string; value: string }> = [];
    const seen = new Set<string>();
    for (const statement of splitStatements(block.body)) {
      if (statement.startsWith("@@") || statement.startsWith("@")) continue;
      const matched = /^([A-Za-z_][A-Za-z0-9_]*)\b/.exec(statement);
      if (!matched?.[1]) fail(`enum ${name} has an unsupported value`);
      const valueName = assertSqlName(matched[1], `enum ${name}`);
      if (seen.has(valueName)) fail(`enum ${name} declares ${valueName} more than once`);
      seen.add(valueName);
      values.push({ name: valueName, value: mappedColumn(statement, `enum ${name}.${valueName}`) ?? valueName });
    }
    if (!values.length) fail(`enum ${name} has no values`);
    return { name, values };
  }).sort((left, right) => left.name.localeCompare(right.name));
  const enumNames = new Set<string>();
  for (const item of enums) {
    if (enumNames.has(item.name)) fail(`enum ${item.name} is declared more than once`);
    enumNames.add(item.name);
  }
  const modelNames = new Set(parsed.filter((block) => block.kind === "model").map((block) => block.name));
  let authType: string | null = null;
  let authClaims: string[] = [];
  for (const block of parsed.filter((item) => item.kind === "type")) {
    const attributes = splitStatements(block.body).flatMap((statement) => {
      const attribute = modelAttribute(statement);
      return attribute ? [attribute] : [];
    });
    if (!attributes.some((attribute) => attribute.name === "auth")) continue;
    if (authType) fail("ZModel declares more than one @@auth() type");
    authType = assertSqlName(block.name, "auth type");
    const fields = readFields(block.body, block.name);
    for (const field of fields) {
      if (!SCALARS.has(field.typeName) && !enumNames.has(field.typeName)) {
        fail(`${block.name}.${field.name} cannot be an auth claim`);
      }
    }
    authClaims = fields.map((field) => field.name);
  }
  const typeNames = new Set(parsed.filter((block) => block.kind === "type").map((block) => block.name));
  const models = parsed.filter((block) => block.kind === "model").map((block) => {
    const name = assertSqlName(block.name, "model");
    let schema = "public";
    let table = name;
    let ignored = false;
    let compoundId = false;
    let sawMap = false;
    let sawSchema = false;
    for (const statement of splitStatements(block.body)) {
      const attribute = modelAttribute(statement);
      if (!attribute) continue;
      if (attribute.name === "map") {
        if (sawMap) fail(`${name} declares @@map more than once`);
        sawMap = true;
        table = stringArg(attribute.args, `${name} @@map`);
      } else if (attribute.name === "schema") {
        if (sawSchema) fail(`${name} declares @@schema more than once`);
        sawSchema = true;
        schema = stringArg(attribute.args, `${name} @@schema`);
      } else if (attribute.name === "ignore") {
        if (attribute.args) fail(`${name} @@ignore does not take arguments`);
        ignored = true;
      } else if (attribute.name === "id") {
        compoundId = true;
      }
    }
    const rawFields = readFields(block.body, name);
    if (!rawFields.length) fail(`${name} has no fields`);
    const fieldIds = rawFields.filter((field) => field.id).length;
    if (fieldIds > 1) fail(`${name} declares more than one @id`);
    if (fieldIds > 0 && compoundId) fail(`${name} declares both @id and @@id`);
    const fields = rawFields.map((field) => {
      let kind: "scalar" | "enum" | "relation" | "unsupported";
      if (field.typeName === "Unsupported") kind = "unsupported";
      else if (SCALARS.has(field.typeName)) kind = "scalar";
      else if (enumNames.has(field.typeName)) kind = "enum";
      else if (field.typeName === authType) fail(`${name}.${field.name} cannot use the auth type`);
      else if (modelNames.has(field.typeName)) kind = "relation";
      else if (typeNames.has(field.typeName)) kind = "unsupported";
      else fail(`${name}.${field.name} uses unknown type ${field.typeName}`);
      return { ...field, kind };
    });
    return {
      name,
      schema,
      table,
      ignored,
      identity: compoundId ? "compound" as const : fieldIds === 1 ? "field" as const : "none" as const,
      fields,
    };
  });
  if (!models.length) fail("ZenStack catalog requires at least one model");
  if (!models.some((model) => !model.ignored)) fail("ZenStack catalog requires at least one model that is not @@ignore");
  const seenModels = new Set<string>();
  const seenTables = new Set<string>();
  for (const model of models) {
    if (seenModels.has(model.name)) fail(`model ${model.name} is declared more than once`);
    seenModels.add(model.name);
    if (enumNames.has(model.name)) fail(`${model.name} is both a model and an enum`);
    if (typeNames.has(model.name)) fail(`${model.name} is both a model and a type`);
    const key = `${model.schema}.${model.table}`;
    if (seenTables.has(key)) fail(`${key} is mapped by more than one model`);
    seenTables.add(key);
  }
  models.sort((left, right) => left.schema.localeCompare(right.schema) || left.table.localeCompare(right.table) || left.name.localeCompare(right.name));
  return { authType, authClaims, enums, models };
}

function assertSchemaPath(schemaPath: string): void {
  if (!schemaPath || schemaPath !== schemaPath.trim() || /[\r\n\0]/.test(schemaPath)) fail("catalog schemaPath must be a relative .zmodel path");
  if (schemaPath.includes("\\") || isAbsolute(schemaPath) || win32.isAbsolute(schemaPath)) fail("catalog schemaPath must be a relative .zmodel path");
  if (schemaPath.split("/").includes("..") || !schemaPath.endsWith(".zmodel")) fail("catalog schemaPath must be a relative .zmodel path");
}

function assertRestExecution(value: string): asserts value is RestExecutionSurface {
  if (!(REST_EXECUTION_SURFACES as readonly string[]).includes(value)) {
    fail("catalog.restExecution must be postrust or lite. Postrust executes PostgREST-compatible REST and does not own GraphQL.");
  }
}

interface PolicyProjection {
  status: "projected" | "no-row-policy" | "not-projected";
  reading: "row-policies-emitted" | "no-row-policy-declared" | "projection-incomplete";
  role: "authenticated";
  statementCount: number;
  hash: string | null;
  reason: string | null;
}

function isPolicyRlsError(error: unknown): error is { message: string } {
  return error instanceof Error && "code" in error && error.code === "policy-rls-unsupported";
}

async function projectPolicy(source: string): Promise<PolicyProjection> {
  const { emitPolicyRls } = await import("@supacloud/db/source-contracts");
  try {
    const emitted = emitPolicyRls(source);
    if (emitted.role !== "authenticated") fail("row-policy projection must stay on the authenticated role");
    if (emitted.statements.length === 0) {
      return {
        status: "no-row-policy",
        reading: "no-row-policy-declared",
        role: "authenticated",
        statementCount: 0,
        hash: sha256(emitted.sql),
        reason: null,
      };
    }
    return {
      status: "projected",
      reading: "row-policies-emitted",
      role: "authenticated",
      statementCount: emitted.statements.length,
      hash: sha256(emitted.sql),
      reason: null,
    };
  } catch (error) {
    if (!isPolicyRlsError(error)) throw error;
    const reason = error.message.replaceAll(/\s+/g, " ").trim().slice(0, 200);
    return {
      status: "not-projected",
      reading: "projection-incomplete",
      role: "authenticated",
      statementCount: 0,
      hash: null,
      reason: reason || "row policy cannot be projected",
    };
  }
}

const checkDataCatalogDocument = createPrecompiledTypeBoxCheck(dataCatalogDocumentSchema);

function assertDocument(value: unknown): DataCatalogDocument {
  if (!checkDataCatalogDocument(value)) {
    const detail = Errors(dataCatalogDocumentSchema, value)[0];
    const where = detail ? `${detail.instancePath || "/"} ${detail.message}` : "schema mismatch";
    fail(`compiled catalog does not match the data catalog contract: ${where}`);
  }
  return value;
}

/** Bind one ZModel to the shared REST and GraphQL catalog. Does not write files or routes. */
export async function compileDataCatalog(input: CompileDataCatalogInput): Promise<DataCatalogDocument> {
  assertSchemaPath(input.schemaPath);
  assertRestExecution(input.restExecution);
  if (!input.source.trim()) fail("ZenStack catalog schema is empty");
  const shape = readCatalog(input.source);
  const policyRls = await projectPolicy(input.source);
  const emitRestTypes = input.emitRestTypes === true;
  const emitGraphqlSdl = input.emitGraphqlSdl === true;
  const emitGrants = input.emitGrants === true;
  const modelEquivalenceVerified = input.modelEquivalenceVerified === true;
  const dbPreRequestVerified = input.dbPreRequestVerified === true;
  const gaps: DataCatalogGap[] = DATA_CATALOG_GAPS.filter((gap) => {
    if (gap === "rest-types-not-generated-from-catalog" && emitRestTypes) return false;
    if (gap === "graphql-sdl-not-generated-from-catalog" && emitGraphqlSdl) return false;
    if (gap === "grants-not-emitted-from-catalog" && emitGrants) return false;
    if (gap === "graphql-db-pre-request-not-applied" && dbPreRequestVerified) return false;
    if (gap === "generated-typescript-model-not-proven-equal-to-zmodel" && modelEquivalenceVerified) return false;
    return true;
  });
  return assertDocument({
    version: DATA_CATALOG_VERSION,
    schemaOwner: "zenstack",
    database: "postgresql",
    schemaPath: input.schemaPath,
    schemaHash: sha256(input.source),
    authType: shape.authType,
    authClaims: shape.authClaims,
    enums: shape.enums,
    models: shape.models,
    authorization: {
      identity: "gotrue-jwt",
      roles: DATA_PLANE_ROLES,
      clusterLoginRolesUnchanged: CLUSTER_LOGIN_ROLES,
      enforcement: "postgresql-grant-and-rls",
      modelPolicyAdapter: "zenstack",
      binding: "verified-jwt-role-then-postgres",
      isolation: "one-database-per-project",
      emittedGrant: emitGrants,
      emittedRowPolicy: policyRls.status === "projected",
    },
    rest: {
      schemaOwner: "zenstack",
      executionIsSchemaOwner: false,
      contract: "postgrest-compatible",
      execution: input.restExecution,
      servesPublicRest: input.restExecution === "postrust",
      generatedFromCatalog: emitRestTypes,
      openApi: "not-emitted",
    },
    graphql: {
      schemaOwner: "zenstack",
      publicPath: PUBLIC_GRAPHQL_CONTRACT.path,
      rewritePath: PUBLIC_GRAPHQL_CONTRACT.rewritePath,
      acceptProfile: PUBLIC_GRAPHQL_CONTRACT.acceptProfile,
      contentProfile: PUBLIC_GRAPHQL_CONTRACT.contentProfile,
      dialect: PUBLIC_GRAPHQL_CONTRACT.dialect,
      generatedFromCatalog: emitGraphqlSdl,
      clientDefault: PUBLIC_GRAPHQL_CONTRACT.path,
      postrustHasuraDialect: "public-contract",
    },
    policyRls,
    gaps,
  });
}

export function renderDataCatalog(document: DataCatalogDocument): string {
  return `${JSON.stringify(document, null, 2)}\n`;
}

export function parseDataCatalogDocument(value: unknown): DataCatalogDocument {
  if (!checkDataCatalogDocument(value)) fail("Invalid ZenStack data catalog");
  return value;
}

function relativeZModel(value: string): void {
  if (!value.trim() || value !== value.trim() || /[\r\n\0]/.test(value)) fail("catalog.schema must be a relative .zmodel path");
  if (/^[a-z][a-z0-9+.-]*:/i.test(value) || isAbsolute(value) || win32.isAbsolute(value) || value.includes("\\")) {
    fail("catalog.schema must be a relative .zmodel path");
  }
  if (value.split("/").includes("..") || !value.endsWith(".zmodel")) fail("catalog.schema must be a relative .zmodel path");
}

export function parseDataCatalogConfig(value: unknown, directory: string): DataCatalogConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("catalog must be an object with schema and restExecution");
  const record = value as Record<string, unknown>;
  const optionalBoolKeys = new Set(["emitRestTypes", "emitGraphqlSdl", "emitGrants", "forceRls", "includeAnonPolicies", "verifyModelEquivalence", "dbPreRequestVerified"]);
  for (const key of Object.keys(record)) {
    if (key === "schema" || key === "restExecution" || optionalBoolKeys.has(key)) continue;
    const forbidden = FORBIDDEN_CATALOG_KEYS[key];
    if (forbidden) fail(forbidden);
    fail(`Unknown catalog option ${key}`);
  }
  const readOptionalBool = (key: string): boolean | undefined => {
    if (!Object.hasOwn(record, key)) return undefined;
    if (typeof record[key] !== "boolean") fail(`catalog.${key} must be a boolean`);
    return record[key];
  };
  const schema = record["schema"];
  const restExecution = record["restExecution"];
  if (typeof schema !== "string") fail("catalog.schema must be a relative .zmodel path");
  relativeZModel(schema);
  if (typeof restExecution !== "string") {
    fail("catalog.restExecution must be postrust or lite. Postrust executes PostgREST-compatible REST and does not own GraphQL.");
  }
  assertRestExecution(restExecution);
  const absolute = resolve(directory, schema);
  const inside = relative(directory, absolute);
  if (!inside || inside.startsWith("..") || isAbsolute(inside)) fail("catalog.schema must stay inside the configuration directory");
  const emitRestTypes = readOptionalBool("emitRestTypes");
  const emitGraphqlSdl = readOptionalBool("emitGraphqlSdl");
  const emitGrants = readOptionalBool("emitGrants");
  const forceRls = readOptionalBool("forceRls");
  const includeAnonPolicies = readOptionalBool("includeAnonPolicies");
  const verifyModelEquivalence = readOptionalBool("verifyModelEquivalence");
  const dbPreRequestVerified = readOptionalBool("dbPreRequestVerified");
  return {
    schema: absolute,
    restExecution,
    ...(emitRestTypes !== undefined ? { emitRestTypes } : {}),
    ...(emitGraphqlSdl !== undefined ? { emitGraphqlSdl } : {}),
    ...(emitGrants !== undefined ? { emitGrants } : {}),
    ...(forceRls !== undefined ? { forceRls } : {}),
    ...(includeAnonPolicies !== undefined ? { includeAnonPolicies } : {}),
    ...(verifyModelEquivalence !== undefined ? { verifyModelEquivalence } : {}),
    ...(dbPreRequestVerified !== undefined ? { dbPreRequestVerified } : {}),
  };
}
