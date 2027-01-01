/**
 * TypeScript 7.1+ Content Mapper & Paired Runtime Loader for SupaCloud.
 *
 * Strictly offline and zero-drift:
 * - Implements the official `typescript/schemas/contentmapper.schema.json` JSON-RPC 2.0
 *   stdio protocol (`initialize`, `openProject`, `closeProject`, `transform`).
 * - Maps `.zmodel`, `.graphql` / `.gql`, and `.read.sql` / `.sql` files directly from
 *   the repository's committed offline schemas (`DataCatalogDocument`, `.zmodel`,
 *   local role-scoped GraphQL schema snapshot) without ever connecting to a live database.
 * - Shares one single parser & code-generator between the compile-time Content Mapper
 *   (`virtualTypeScript`) and the runtime ESM/Bun loader (`runtimeJavaScript`), preventing
 *   compile-time vs. runtime module shape drift.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { Writable } from "node:stream";
import { emitPolicyRls, emitSoftDeleteProjection, extractSqlSelectAccessPathsAst, PolicyRlsError } from "@supacloud/db";
import {
  buildClientSchema,
  buildSchema,
  GraphQLError,
  isEnumType,
  isInputObjectType,
  isInterfaceType,
  isListType,
  isNonNullType,
  isObjectType,
  isScalarType,
  isUnionType,
  Kind,
  NoUnusedFragmentsRule,
  parse,
  print,
  separateOperations,
  Source,
  specifiedRules,
  validate,
  validateSchema,
  type DocumentNode,
  type FieldNode,
  type FragmentDefinitionNode,
  type GraphQLInputType,
  type GraphQLOutputType,
  type GraphQLSchema,
  type IntrospectionQuery,
  type SelectionSetNode,
  type TypeNode,
} from "graphql";
import { compileDataCatalog, DataCatalogError, parseDataCatalogDocument, type DataCatalogDocument } from "./data-catalog";
import { connectStdioJsonRpcSession, type JsonRpcRequest, type JsonRpcResponse } from "./lsp";
import { lintRlsIndexes } from "./rls-index-lint";
import { hashSqlQuery, normalizeSqlForPrepareHash } from "./sql-prepare-verify";
import type { RustLinqTableAccessPathDto } from "./rust-ast-engine";
import { compileLinqMappedModule, compileStructuredTelemetryModule } from "./structured-telemetry-aot";

export type ContentMapperPositionEncoding = "utf-8" | "utf-16";

/** TypeScript 7.1 `SpanMapKind` values (`typescript/schemas/contentmapper.schema.json`). */
export const SPAN_MAP_KIND = {
  Verbatim: 0,
  Atom: 1,
  Alias: 2,
} as const;

export type SpanMapKindValue = (typeof SPAN_MAP_KIND)[keyof typeof SPAN_MAP_KIND];

export type SpanMapSegment =
  | readonly [
      virtualStart: number,
      virtualLength: number,
      originalStart: number,
      originalLength: number,
      kind: SpanMapKindValue,
    ]
  | readonly [
      virtualStart: number,
      virtualLength: number,
      originalStart: number,
      originalLength: number,
      kind: SpanMapKindValue,
      features: number,
    ];

export interface ContentMapperDiagnostic {
  readonly messageText: string;
  readonly start: number;
  readonly length: number;
  readonly code: number;
}

export interface ContentMapperOptionDiagnostic {
  readonly path: ReadonlyArray<string | number>;
  readonly messageText: string;
  readonly code: number;
}

export interface ContentMapperInitializeParams {
  readonly locale?: string;
  readonly positionEncodings: readonly ContentMapperPositionEncoding[];
}

export interface ContentMapperInitializeResult {
  readonly positionEncoding: ContentMapperPositionEncoding;
  readonly diagnosticSource: string;
}

export interface SupaCloudContentMapperOptions {
  /** Relative path to offline `data-catalog.json` (defaults to auto-discovery). */
  readonly catalogPath?: string;
  /** Relative path to offline `.zmodel` schema when `data-catalog.json` is not pre-built. */
  readonly zmodelPath?: string;
  /** Relative path to local role-scoped GraphQL schema snapshot (`.graphql`, `.gql`, or `.json`). */
  readonly graphqlSchema?: string;
  /** Opt-in flag allowing GraphQL mutations (false by default; writes belong in Durable Commands). */
  readonly allowGraphqlMutations?: boolean;
  /** Optional custom GraphQL scalar -> TypeScript type mapping (`Record<ScalarName, TsType>`). */
  readonly scalars?: Readonly<Record<string, string>>;
}

export interface ContentMapperOpenProjectParams {
  readonly configFileName: string;
  readonly projectHandle: string;
  readonly options?: unknown;
  readonly compilerOptions: Readonly<Record<string, unknown>>;
}

export interface ContentMapperOpenProjectResult {
  readonly configIdentity: string;
  readonly watchedFiles?: readonly string[];
  readonly optionDiagnostics?: readonly ContentMapperOptionDiagnostic[];
}

export interface ContentMapperCloseProjectParams {
  readonly projectHandle: string;
}

export interface ContentMapperTransformParams {
  readonly fileName: string;
  readonly content: string;
  readonly projectHandle: string;
}

export interface ContentMapperTransformResult {
  readonly text: string;
  readonly extension: ".ts";
  readonly mappings: readonly SpanMapSegment[];
  readonly diagnostics: readonly ContentMapperDiagnostic[];
}

export type SupaCloudMappedArtifactKind = "zmodel" | "graphql" | "sql" | "linq" | "logdef";

export interface CompiledSupaCloudMappedArtifact {
  readonly kind: SupaCloudMappedArtifactKind;
  readonly virtualTypeScript: string;
  readonly runtimeJavaScript: string;
  readonly mappings: readonly SpanMapSegment[];
  readonly diagnostics: readonly ContentMapperDiagnostic[];
  readonly compiledSql?: string;
  readonly queryAccessPlan?: readonly RustLinqTableAccessPathDto[];
}

export interface CompileSupaCloudMappedArtifactInput {
  readonly fileName: string;
  readonly content: string;
  readonly projectRoot?: string;
  readonly options?: SupaCloudContentMapperOptions;
  readonly positionEncoding?: ContentMapperPositionEncoding;
}

interface CandidateVerbatimSpan {
  readonly virtualStart: number;
  readonly originalStart: number;
  readonly length: number;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRemoteUrl(value: string): boolean {
  return /^https?:\/\//i.test(value.trim()) || /^postgres(?:ql)?:\/\//i.test(value.trim());
}

function utf16ToUtf8Offset(text: string, utf16Offset: number): number {
  const clamped = Math.max(0, Math.min(utf16Offset, text.length));
  return Buffer.byteLength(text.slice(0, clamped), "utf8");
}

function encodeOffset(text: string, utf16Offset: number, encoding: ContentMapperPositionEncoding): number {
  return encoding === "utf-8" ? utf16ToUtf8Offset(text, utf16Offset) : utf16Offset;
}

function encodeDiagnostic(
  text: string,
  utf16Start: number,
  utf16Length: number,
  code: number,
  messageText: string,
  encoding: ContentMapperPositionEncoding,
): ContentMapperDiagnostic {
  const safeStart = Math.max(0, Math.min(utf16Start, text.length));
  const safeEnd = Math.max(safeStart, Math.min(safeStart + Math.max(0, utf16Length), text.length));
  const encodedStart = encodeOffset(text, safeStart, encoding);
  const encodedEnd = encodeOffset(text, safeEnd, encoding);
  return {
    messageText,
    start: encodedStart,
    length: Math.max(0, encodedEnd - encodedStart),
    code,
  };
}

function lineColToUtf16Offset(text: string, line1Based: number, col1Based = 1): number {
  if (line1Based <= 1) return Math.max(0, Math.min(col1Based - 1, text.length));
  let line = 1;
  let idx = 0;
  while (idx < text.length && line < line1Based) {
    if (text[idx] === "\n") line += 1;
    idx += 1;
  }
  return Math.max(0, Math.min(idx + Math.max(0, col1Based - 1), text.length));
}

/**
 * Guarantees TypeScript 7.1 `SpanMapSegment` invariants:
 * - Ordered and disjoint in virtual space and within bounds of both texts.
 * - `Verbatim` segments contain strictly identical substring text.
 * - Automatically projects UTF-16 code-unit spans into UTF-8 byte spans when negotiated.
 */
function buildOrderedVerbatimMappings(
  virtualText: string,
  originalText: string,
  candidates: readonly CandidateVerbatimSpan[],
  encoding: ContentMapperPositionEncoding,
): SpanMapSegment[] {
  const valid = candidates.filter((seg) => {
    if (seg.length <= 0 || seg.virtualStart < 0 || seg.originalStart < 0) return false;
    if (seg.virtualStart + seg.length > virtualText.length) return false;
    if (seg.originalStart + seg.length > originalText.length) return false;
    return (
      virtualText.slice(seg.virtualStart, seg.virtualStart + seg.length)
      === originalText.slice(seg.originalStart, seg.originalStart + seg.length)
    );
  });

  valid.sort((a, b) => a.virtualStart - b.virtualStart || a.originalStart - b.originalStart);

  const disjoint: SpanMapSegment[] = [];
  let virtualCursor = 0;
  for (const seg of valid) {
    if (seg.virtualStart < virtualCursor) continue;
    virtualCursor = seg.virtualStart + seg.length;
    const vStart = encodeOffset(virtualText, seg.virtualStart, encoding);
    const vEnd = encodeOffset(virtualText, seg.virtualStart + seg.length, encoding);
    const oStart = encodeOffset(originalText, seg.originalStart, encoding);
    const oEnd = encodeOffset(originalText, seg.originalStart + seg.length, encoding);
    const vLen = vEnd - vStart;
    const oLen = oEnd - oStart;
    if (vLen > 0 && vLen === oLen) {
      disjoint.push([vStart, vLen, oStart, oLen, SPAN_MAP_KIND.Verbatim]);
    }
  }
  return disjoint;
}

function validateMapperOptions(rawOptions: unknown): {
  readonly parsed: SupaCloudContentMapperOptions;
  readonly diagnostics: ContentMapperOptionDiagnostic[];
} {
  if (rawOptions === undefined || rawOptions === null) {
    return { parsed: {}, diagnostics: [] };
  }
  if (!isPlainRecord(rawOptions)) {
    return {
      parsed: {},
      diagnostics: [{ path: [], messageText: "SupaCloud content mapper options must be an object.", code: 4000 }],
    };
  }
  const diagnostics: ContentMapperOptionDiagnostic[] = [];
  const allowedKeys = new Set(["catalogPath", "zmodelPath", "graphqlSchema", "allowGraphqlMutations", "scalars"]);
  for (const key of Object.keys(rawOptions)) {
    if (!allowedKeys.has(key)) {
      diagnostics.push({
        path: [key],
        messageText: `Unknown SupaCloud content mapper option "${key}".`,
        code: 4001,
      });
    }
  }

  const readSafeRelativePath = (key: "catalogPath" | "zmodelPath" | "graphqlSchema"): string | undefined => {
    const val = rawOptions[key];
    if (val === undefined) return undefined;
    if (typeof val !== "string" || val.trim().length === 0) {
      diagnostics.push({
        path: [key],
        messageText: `Option "${key}" must be a non-empty local file path.`,
        code: 4002,
      });
      return undefined;
    }
    if (isRemoteUrl(val)) {
      diagnostics.push({
        path: [key],
        messageText: `Option "${key}" cannot reference a live remote URL or database DSN; Content Mappers must remain offline and deterministic.`,
        code: 4003,
      });
      return undefined;
    }
    return val.trim();
  };

  const catalogPath = readSafeRelativePath("catalogPath");
  const zmodelPath = readSafeRelativePath("zmodelPath");
  const graphqlSchema = readSafeRelativePath("graphqlSchema");

  let allowGraphqlMutations: boolean | undefined;
  if (rawOptions["allowGraphqlMutations"] !== undefined) {
    if (typeof rawOptions["allowGraphqlMutations"] !== "boolean") {
      diagnostics.push({
        path: ["allowGraphqlMutations"],
        messageText: 'Option "allowGraphqlMutations" must be a boolean.',
        code: 4004,
      });
    } else {
      allowGraphqlMutations = rawOptions["allowGraphqlMutations"];
    }
  }

  let scalars: Readonly<Record<string, string>> | undefined;
  if (rawOptions["scalars"] !== undefined) {
    const rawScalars = rawOptions["scalars"];
    if (!isPlainRecord(rawScalars) || Object.values(rawScalars).some((v) => typeof v !== "string" || v.trim().length === 0)) {
      diagnostics.push({
        path: ["scalars"],
        messageText: 'Option "scalars" must be a string map of GraphQL scalar names to TypeScript type expressions.',
        code: 4005,
      });
    } else {
      const normalized: Record<string, string> = {};
      for (const [k, v] of Object.entries(rawScalars)) {
        if (typeof v === "string") normalized[k] = v.trim();
      }
      scalars = normalized;
    }
  }

  return {
    parsed: {
      ...(catalogPath !== undefined ? { catalogPath } : {}),
      ...(zmodelPath !== undefined ? { zmodelPath } : {}),
      ...(graphqlSchema !== undefined ? { graphqlSchema } : {}),
      ...(allowGraphqlMutations !== undefined ? { allowGraphqlMutations } : {}),
      ...(scalars !== undefined ? { scalars } : {}),
    },
    diagnostics,
  };
}

function discoverOfflineArtifacts(
  projectRoot: string,
  options: SupaCloudContentMapperOptions,
): {
  readonly catalogFile?: string;
  readonly zmodelFile?: string;
  readonly graphqlSchemaFile?: string;
  readonly watchedFiles: string[];
} {
  const watched = new Set<string>();
  const pickFirstExisting = (candidates: readonly string[]): string | undefined => {
    for (const candidate of candidates) {
      const abs = resolve(projectRoot, candidate);
      if (existsSync(abs)) {
        watched.add(abs);
        return abs;
      }
    }
    return undefined;
  };

  let configuredGraphqlSchema: string | undefined;
  const supacloudConfigJson = resolve(projectRoot, "supacloud.config.json");
  if (existsSync(supacloudConfigJson)) {
    watched.add(supacloudConfigJson);
    try {
      const parsed = JSON.parse(readFileSync(supacloudConfigJson, "utf8")) as unknown;
      if (isPlainRecord(parsed) && isPlainRecord(parsed["graphql"]) && typeof parsed["graphql"]["schema"] === "string") {
        configuredGraphqlSchema = parsed["graphql"]["schema"];
      }
    } catch {
      // Ignore malformed JSON during editor typing.
    }
  }

  const catalogFile = options.catalogPath
    ? pickFirstExisting([options.catalogPath])
    : pickFirstExisting([
        "generated/data-catalog.json",
        "data-catalog.json",
        ".supacloud/generated/data-catalog.json",
        ".supacloud-lite/generated/data-catalog.json",
      ]);

  const zmodelFile = options.zmodelPath
    ? pickFirstExisting([options.zmodelPath])
    : pickFirstExisting([
        "schema.zmodel",
        "db/schema.zmodel",
        "prisma/schema.zmodel",
      ]);

  const graphqlSchemaFile = options.graphqlSchema
    ? pickFirstExisting([options.graphqlSchema])
    : pickFirstExisting([
        ...(configuredGraphqlSchema ? [configuredGraphqlSchema] : []),
        "graphql/schema.graphql",
        "schema.graphql",
        "generated/catalog.graphql",
        "catalog.graphql",
        "graphql/schema.json",
      ]);

  return {
    ...(catalogFile ? { catalogFile } : {}),
    ...(zmodelFile ? { zmodelFile } : {}),
    ...(graphqlSchemaFile ? { graphqlSchemaFile } : {}),
    watchedFiles: [...watched].sort(),
  };
}

function zmodelScalarToTs(typeName: string): string {
  switch (typeName) {
    case "String":
    case "Decimal":
    case "DateTime":
      return "string";
    case "Int":
    case "Float":
      return "number";
    case "BigInt":
      return "bigint";
    case "Boolean":
      return "boolean";
    case "Bytes":
      return "Uint8Array";
    case "Json":
    default:
      return "unknown";
  }
}

function findIdentifierOffsetInSource(source: string, identifier: string, searchFrom = 0): number {
  const escaped = identifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`\\b${escaped}\\b`, "g");
  re.lastIndex = Math.max(0, searchFrom);
  const match = re.exec(source);
  return match ? match.index : -1;
}

async function compileZModelMappedArtifact(
  fileName: string,
  content: string,
  projectRoot: string,
  encoding: ContentMapperPositionEncoding,
): Promise<CompiledSupaCloudMappedArtifact> {
  const diagnostics: ContentMapperDiagnostic[] = [];
  const candidates: CandidateVerbatimSpan[] = [];

  let relSchemaPath = relative(projectRoot, resolve(fileName)).split(sep).join("/");
  if (!relSchemaPath || relSchemaPath.startsWith("..") || isAbsolute(relSchemaPath) || !relSchemaPath.endsWith(".zmodel")) {
    relSchemaPath = basename(fileName).endsWith(".zmodel") ? basename(fileName) : "schema.zmodel";
  }

  let catalog: DataCatalogDocument | undefined;
  try {
    catalog = await compileDataCatalog({
      source: content,
      schemaPath: relSchemaPath,
      restExecution: "postrust",
    });
  } catch (err) {
    const message = err instanceof DataCatalogError || err instanceof Error ? err.message : String(err);
    diagnostics.push(encodeDiagnostic(content, 0, Math.min(content.length, 32), 4100, message, encoding));
  }

  try {
    const projected = emitPolicyRls(content, { roles: ["anon", "authenticated"] });
    const softDel = emitSoftDeleteProjection(content);
    const indexFindings = lintRlsIndexes({
      file: fileName,
      zmodelText: content,
      indexes: softDel.models.map((m) => ({
        schema: m.schema,
        table: m.table,
        columns: [m.columnName],
        method: "btree",
      })),
      policies: projected.policies,
    });
    for (const finding of indexFindings) {
      const start = finding.line ? lineColToUtf16Offset(content, finding.line, 1) : 0;
      diagnostics.push(encodeDiagnostic(content, start, 16, 4101, finding.message, encoding));
    }
  } catch (err) {
    if (err instanceof PolicyRlsError) {
      diagnostics.push(encodeDiagnostic(content, 0, Math.min(content.length, 32), 4101, err.message, encoding));
    }
  }

  if (!catalog) {
    const fallbackTs = [
      "// GENERATED IN-MEMORY BY @supacloud/compiler CONTENT MAPPER (.zmodel)",
      "export const catalogMeta = Object.freeze({ schemaOwner: \"zenstack\", valid: false }) as const;",
      "export default catalogMeta;",
      "",
    ].join("\n");
    const fallbackJs = [
      "export const catalogMeta = Object.freeze({ schemaOwner: \"zenstack\", valid: false });",
      "export default catalogMeta;",
      "",
    ].join("\n");
    return {
      kind: "zmodel",
      virtualTypeScript: fallbackTs,
      runtimeJavaScript: fallbackJs,
      mappings: [],
      diagnostics,
    };
  }

  const tsLines: string[] = [
    "// GENERATED IN-MEMORY BY @supacloud/compiler CONTENT MAPPER (.zmodel)",
  ];
  let currentVirtualLength = tsLines[0]!.length + 1;
  const appendLine = (line: string): number => {
    const lineStart = currentVirtualLength;
    tsLines.push(line);
    currentVirtualLength += line.length + 1;
    return lineStart;
  };

  for (const enumDef of catalog.enums) {
    const origEnumHeaderIdx = findIdentifierOffsetInSource(content, enumDef.name);
    const unionLiterals = enumDef.values.map((v) => JSON.stringify(v.value)).join(" | ");
    const prefix = "export type ";
    const line = `${prefix}${enumDef.name} = ${unionLiterals};`;
    const lineStart = appendLine(line);
    if (origEnumHeaderIdx !== -1) {
      candidates.push({
        virtualStart: lineStart + prefix.length,
        originalStart: origEnumHeaderIdx,
        length: enumDef.name.length,
      });
    }
  }

  const activeModels = catalog.models.filter((m) => !m.ignored);
  for (const model of activeModels) {
    const modelBlockMatch = new RegExp(`\\bmodel\\s+(${model.name})\\s*\\{`).exec(content);
    const modelOrigStart = modelBlockMatch ? modelBlockMatch.index + modelBlockMatch[0].indexOf(model.name) : -1;
    const headerPrefix = "export interface ";
    const headerLine = `${headerPrefix}${model.name} {`;
    const headerStart = appendLine(headerLine);
    if (modelOrigStart !== -1) {
      candidates.push({
        virtualStart: headerStart + headerPrefix.length,
        originalStart: modelOrigStart,
        length: model.name.length,
      });
    }

    const searchBase = modelBlockMatch ? modelBlockMatch.index + modelBlockMatch[0].length : 0;
    for (const field of model.fields) {
      if (field.ignored || field.kind === "relation") continue;
      const baseTs = field.kind === "enum" ? field.typeName : zmodelScalarToTs(field.typeName);
      const listAdjusted = field.array ? `readonly (${baseTs})[]` : baseTs;
      const fullTs = field.optional ? `${listAdjusted} | null` : listAdjusted;
      const fieldPrefix = "  readonly ";
      const fieldLine = `${fieldPrefix}${field.name}: ${fullTs};`;
      const fieldLineStart = appendLine(fieldLine);
      const origFieldIdx = findIdentifierOffsetInSource(content, field.name, searchBase);
      if (origFieldIdx !== -1) {
        candidates.push({
          virtualStart: fieldLineStart + fieldPrefix.length,
          originalStart: origFieldIdx,
          length: field.name.length,
        });
      }
    }
    appendLine("}");
  }

  appendLine("export interface ZModelCatalogModels {");
  for (const model of activeModels) {
    appendLine(`  readonly ${model.name}: ${model.name};`);
  }
  appendLine("}");

  const runtimeModelsSummary = activeModels.map((model) => ({
    name: model.name,
    schema: model.schema,
    table: model.table,
    identity: model.identity,
    columns: model.fields
      .filter((f) => !f.ignored && f.kind !== "relation")
      .map((f) => f.column),
  }));

  const runtimePayload = {
    kind: "supacloud.zmodel.catalog" as const,
    schemaOwner: "zenstack" as const,
    database: "postgresql" as const,
    schemaPath: catalog.schemaPath,
    schemaHash: catalog.schemaHash,
    authType: catalog.authType,
    authClaims: catalog.authClaims,
    policyStatus: catalog.policyRls.status,
    models: runtimeModelsSummary,
  };

  const payloadJson = JSON.stringify(runtimePayload);
  appendLine(`export const schemaHash = ${JSON.stringify(catalog.schemaHash)} as const;`);
  appendLine(`export const models = ${JSON.stringify(runtimeModelsSummary)} as const;`);
  appendLine(`export const catalogMeta = ${payloadJson} as const;`);
  appendLine("export default catalogMeta;");

  const virtualTypeScript = `${tsLines.join("\n")}\n`;
  const runtimeJavaScript = [
    "// GENERATED BY @supacloud/compiler CONTENT LOADER (.zmodel)",
    `export const schemaHash = ${JSON.stringify(catalog.schemaHash)};`,
    `export const models = Object.freeze(${JSON.stringify(runtimeModelsSummary)});`,
    `export const catalogMeta = Object.freeze({ ...${payloadJson}, models });`,
    "export default catalogMeta;",
    "",
  ].join("\n");

  return {
    kind: "zmodel",
    virtualTypeScript,
    runtimeJavaScript,
    mappings: buildOrderedVerbatimMappings(virtualTypeScript, content, candidates, encoding),
    diagnostics,
  };
}

function graphqlScalarToTs(name: string, customScalars?: Readonly<Record<string, string>>): string {
  const custom = customScalars?.[name];
  if (custom) return custom;
  switch (name) {
    case "ID":
    case "String":
      return "string";
    case "Int":
    case "Float":
      return "number";
    case "Boolean":
      return "boolean";
    default:
      return "unknown";
  }
}

function renderGraphqlInputTypeNode(
  typeNode: TypeNode,
  schema: GraphQLSchema,
  customScalars?: Readonly<Record<string, string>>,
  nullable = true,
  seenInputObjects = new Set<string>(),
): string {
  if (typeNode.kind === Kind.NON_NULL_TYPE) {
    return renderGraphqlInputTypeNode(typeNode.type, schema, customScalars, false, seenInputObjects);
  }
  if (typeNode.kind === Kind.LIST_TYPE) {
    const inner = renderGraphqlInputTypeNode(typeNode.type, schema, customScalars, true, seenInputObjects);
    const listExpr = `readonly (${inner})[]`;
    return nullable ? `${listExpr} | null` : listExpr;
  }
  const typeName = typeNode.name.value;
  const named = schema.getType(typeName);
  let base = "unknown";
  if (named) {
    if (isScalarType(named)) {
      base = graphqlScalarToTs(named.name, customScalars);
    } else if (isEnumType(named)) {
      base = named.getValues().map((v) => JSON.stringify(v.name)).join(" | ") || "never";
    } else if (isInputObjectType(named)) {
      base = renderGraphqlSchemaInputType(named, schema, customScalars, seenInputObjects);
    }
  }
  return nullable ? `${base} | null` : base;
}

function renderGraphqlSchemaInputType(
  inputType: GraphQLInputType,
  schema: GraphQLSchema,
  customScalars?: Readonly<Record<string, string>>,
  seenInputObjects = new Set<string>(),
): string {
  if (isNonNullType(inputType)) {
    return renderGraphqlSchemaInputTypeNonNull(inputType.ofType, schema, customScalars, seenInputObjects);
  }
  return `${renderGraphqlSchemaInputTypeNonNull(inputType, schema, customScalars, seenInputObjects)} | null`;
}

function renderGraphqlSchemaInputTypeNonNull(
  inputType: GraphQLInputType,
  schema: GraphQLSchema,
  customScalars?: Readonly<Record<string, string>>,
  seenInputObjects = new Set<string>(),
): string {
  if (isNonNullType(inputType)) {
    return renderGraphqlSchemaInputTypeNonNull(inputType.ofType, schema, customScalars, seenInputObjects);
  }
  if (isListType(inputType)) {
    return `readonly (${renderGraphqlSchemaInputType(inputType.ofType, schema, customScalars, seenInputObjects)})[]`;
  }
  if (isScalarType(inputType)) {
    return graphqlScalarToTs(inputType.name, customScalars);
  }
  if (isEnumType(inputType)) {
    return inputType.getValues().map((v) => JSON.stringify(v.name)).join(" | ") || "never";
  }
  if (isInputObjectType(inputType)) {
    if (seenInputObjects.has(inputType.name)) return "Record<string, unknown>";
    const nextSeen = new Set(seenInputObjects).add(inputType.name);
    const fields = Object.values(inputType.getFields());
    const props = fields.map((f) => {
      const optional = !isNonNullType(f.type) || f.defaultValue !== undefined;
      const tsType = isNonNullType(f.type)
        ? renderGraphqlSchemaInputTypeNonNull(f.type.ofType, schema, customScalars, nextSeen)
        : `${renderGraphqlSchemaInputTypeNonNull(f.type, schema, customScalars, nextSeen)} | null`;
      return `readonly ${JSON.stringify(f.name)}${optional ? "?" : ""}: ${tsType}`;
    });
    return `{ ${props.join("; ")} }`;
  }
  return "unknown";
}

interface ProjectedSelectionField {
  readonly responseKey: string;
  readonly tsType: string;
  readonly astFieldNode?: FieldNode;
}

function collectSelectedFields(
  parentType: GraphQLOutputType,
  selectionSet: SelectionSetNode | undefined,
  schema: GraphQLSchema,
  fragments: ReadonlyMap<string, FragmentDefinitionNode>,
  customScalars?: Readonly<Record<string, string>>,
): ProjectedSelectionField[] {
  if (!selectionSet) return [];
  let unwrapped = parentType;
  while (isNonNullType(unwrapped) || isListType(unwrapped)) {
    unwrapped = unwrapped.ofType;
  }
  if (!isObjectType(unwrapped) && !isInterfaceType(unwrapped)) {
    if (isUnionType(unwrapped)) {
      const possibleTypes = unwrapped.getTypes();
      const unionBranches = possibleTypes.map((member) => {
        const memberFields = collectSelectedFields(member, selectionSet, schema, fragments, customScalars);
        const props = [
          `readonly __typename?: ${JSON.stringify(member.name)}`,
          ...memberFields.map((f) => `readonly ${JSON.stringify(f.responseKey)}: ${f.tsType}`),
        ];
        return `{ ${props.join("; ")} }`;
      });
      return [{ responseKey: "__union", tsType: unionBranches.join(" | ") || "Record<string, unknown>" }];
    }
    return [];
  }

  const fieldMap = unwrapped.getFields();
  const projected = new Map<string, ProjectedSelectionField>();

  for (const selection of selectionSet.selections) {
    if (selection.kind === Kind.FIELD) {
      const responseKey = selection.alias?.value ?? selection.name.value;
      if (selection.name.value === "__typename") {
        projected.set(responseKey, {
          responseKey,
          tsType: isObjectType(unwrapped) ? JSON.stringify(unwrapped.name) : "string",
          astFieldNode: selection,
        });
        continue;
      }
      const schemaField = fieldMap[selection.name.value];
      const tsType = schemaField
        ? renderGraphqlOutputType(schemaField.type, selection.selectionSet, schema, fragments, customScalars)
        : "unknown";
      projected.set(responseKey, {
        responseKey,
        tsType,
        astFieldNode: selection,
      });
    } else if (selection.kind === Kind.FRAGMENT_SPREAD) {
      const frag = fragments.get(selection.name.value);
      if (frag) {
        const targetType = schema.getType(frag.typeCondition.name.value);
        const effectiveParent =
          targetType && (isObjectType(targetType) || isInterfaceType(targetType)) ? targetType : unwrapped;
        for (const sub of collectSelectedFields(effectiveParent, frag.selectionSet, schema, fragments, customScalars)) {
          if (!projected.has(sub.responseKey)) projected.set(sub.responseKey, sub);
        }
      }
    } else if (selection.kind === Kind.INLINE_FRAGMENT) {
      const targetType = selection.typeCondition ? schema.getType(selection.typeCondition.name.value) : unwrapped;
      const effectiveParent =
        targetType && (isObjectType(targetType) || isInterfaceType(targetType)) ? targetType : unwrapped;
      for (const sub of collectSelectedFields(effectiveParent, selection.selectionSet, schema, fragments, customScalars)) {
        if (!projected.has(sub.responseKey)) projected.set(sub.responseKey, sub);
      }
    }
  }

  return [...projected.values()];
}

function renderGraphqlOutputType(
  outputType: GraphQLOutputType,
  selectionSet: SelectionSetNode | undefined,
  schema: GraphQLSchema,
  fragments: ReadonlyMap<string, FragmentDefinitionNode>,
  customScalars?: Readonly<Record<string, string>>,
): string {
  if (isNonNullType(outputType)) {
    return renderGraphqlOutputTypeNonNull(outputType.ofType, selectionSet, schema, fragments, customScalars);
  }
  return `${renderGraphqlOutputTypeNonNull(outputType, selectionSet, schema, fragments, customScalars)} | null`;
}

function renderGraphqlOutputTypeNonNull(
  outputType: GraphQLOutputType,
  selectionSet: SelectionSetNode | undefined,
  schema: GraphQLSchema,
  fragments: ReadonlyMap<string, FragmentDefinitionNode>,
  customScalars?: Readonly<Record<string, string>>,
): string {
  if (isNonNullType(outputType)) {
    return renderGraphqlOutputTypeNonNull(outputType.ofType, selectionSet, schema, fragments, customScalars);
  }
  if (isListType(outputType)) {
    return `readonly (${renderGraphqlOutputType(outputType.ofType, selectionSet, schema, fragments, customScalars)})[]`;
  }
  if (isScalarType(outputType)) {
    return graphqlScalarToTs(outputType.name, customScalars);
  }
  if (isEnumType(outputType)) {
    return outputType.getValues().map((v) => JSON.stringify(v.name)).join(" | ") || "never";
  }
  const fields = collectSelectedFields(outputType, selectionSet, schema, fragments, customScalars);
  if (fields.length === 1 && fields[0]?.responseKey === "__union") {
    return fields[0].tsType;
  }
  const props = fields.map((f) => `readonly ${JSON.stringify(f.responseKey)}: ${f.tsType}`);
  return `{ ${props.join("; ")} }`;
}

async function loadOfflineGraphqlSchema(
  projectRoot: string,
  options: SupaCloudContentMapperOptions,
): Promise<{ readonly schema?: GraphQLSchema; readonly error?: string }> {
  const discovered = discoverOfflineArtifacts(projectRoot, options);
  if (!discovered.graphqlSchemaFile) {
    if (discovered.zmodelFile) {
      const { generateGraphqlSdlFromCatalog } = await import("./data-catalog-generators");
      try {
        const zmodelText = await readFile(discovered.zmodelFile, "utf8");
        const catalog = await compileDataCatalog({
          source: zmodelText,
          schemaPath: basename(discovered.zmodelFile),
          restExecution: "postrust",
          emitGraphqlSdl: true,
        });
        const sdl = generateGraphqlSdlFromCatalog(catalog);
        return { schema: buildSchema(sdl) };
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    }
    return {
      error: "No local GraphQL schema snapshot found (configure graphqlSchema or add graphql/schema.graphql).",
    };
  }

  try {
    const raw = await readFile(discovered.graphqlSchemaFile, "utf8");
    const schema = discovered.graphqlSchemaFile.endsWith(".json")
      ? buildClientSchema(((JSON.parse(raw) as { data?: IntrospectionQuery }).data ?? JSON.parse(raw)) as IntrospectionQuery)
      : buildSchema(new Source(raw, discovered.graphqlSchemaFile));
    const schemaErrors = validateSchema(schema);
    if (schemaErrors.length > 0) {
      return { error: schemaErrors.map((e) => e.message).join("; ") };
    }
    return { schema };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

function compileGraphqlErrorToDiagnostic(
  content: string,
  error: unknown,
  code: number,
  encoding: ContentMapperPositionEncoding,
): ContentMapperDiagnostic {
  if (error instanceof GraphQLError) {
    const pos = error.positions?.[0];
    if (typeof pos === "number") {
      return encodeDiagnostic(content, pos, 12, code, error.message, encoding);
    }
    const loc = error.locations?.[0];
    if (loc) {
      const start = lineColToUtf16Offset(content, loc.line, loc.column);
      return encodeDiagnostic(content, start, 12, code, error.message, encoding);
    }
  }
  return encodeDiagnostic(
    content,
    0,
    Math.min(content.length, 24),
    code,
    error instanceof Error ? error.message : String(error),
    encoding,
  );
}

async function compileGraphqlMappedArtifact(
  fileName: string,
  content: string,
  projectRoot: string,
  options: SupaCloudContentMapperOptions,
  encoding: ContentMapperPositionEncoding,
): Promise<CompiledSupaCloudMappedArtifact> {
  const diagnostics: ContentMapperDiagnostic[] = [];
  const candidates: CandidateVerbatimSpan[] = [];

  const loadedSchema = await loadOfflineGraphqlSchema(projectRoot, options);
  if (!loadedSchema.schema) {
    diagnostics.push(
      encodeDiagnostic(
        content,
        0,
        Math.min(content.length, 24),
        4200,
        loadedSchema.error ?? "Offline GraphQL schema unavailable.",
        encoding,
      ),
    );
    return {
      kind: "graphql",
      virtualTypeScript: "export {};\n",
      runtimeJavaScript: "export {};\n",
      mappings: [],
      diagnostics,
    };
  }

  let document: DocumentNode;
  try {
    document = parse(new Source(content, fileName));
  } catch (err) {
    diagnostics.push(compileGraphqlErrorToDiagnostic(content, err, 4204, encoding));
    return {
      kind: "graphql",
      virtualTypeScript: "export {};\n",
      runtimeJavaScript: "export {};\n",
      mappings: [],
      diagnostics,
    };
  }

  const fragments = new Map<string, FragmentDefinitionNode>();
  for (const def of document.definitions) {
    if (def.kind === Kind.FRAGMENT_DEFINITION) {
      fragments.set(def.name.value, def);
    } else if (def.kind !== Kind.OPERATION_DEFINITION) {
      diagnostics.push(
        compileGraphqlErrorToDiagnostic(
          content,
          new GraphQLError("GraphQL query documents may contain only operations and fragments.", { nodes: def }),
          4205,
          encoding,
        ),
      );
    }
  }

  for (const def of document.definitions) {
    if (def.kind !== Kind.OPERATION_DEFINITION) continue;
    if (def.operation === "subscription") {
      diagnostics.push(
        compileGraphqlErrorToDiagnostic(
          content,
          new GraphQLError(
            "GraphQL subscriptions are not supported by the HTTP contract compiler; use the governed Realtime WebSocket transport.",
            { nodes: def },
          ),
          4201,
          encoding,
        ),
      );
    } else if (def.operation === "mutation" && options.allowGraphqlMutations !== true) {
      diagnostics.push(
        compileGraphqlErrorToDiagnostic(
          content,
          new GraphQLError(
            "GraphQL mutations are disabled by default; keep writes in governed Durable Commands or explicitly set allowGraphqlMutations: true.",
            { nodes: def },
          ),
          4202,
          encoding,
        ),
      );
    }
    if (!def.name) {
      diagnostics.push(
        compileGraphqlErrorToDiagnostic(
          content,
          new GraphQLError("Name every GraphQL operation to produce a deterministic typed export.", { nodes: def }),
          4203,
          encoding,
        ),
      );
    }
  }

  const validationErrors = validate(
    loadedSchema.schema,
    document,
    specifiedRules.filter((rule) => rule !== NoUnusedFragmentsRule),
  );
  for (const err of validationErrors) {
    diagnostics.push(compileGraphqlErrorToDiagnostic(content, err, 4206, encoding));
  }

  const tsLines: string[] = [
    "// GENERATED IN-MEMORY BY @supacloud/compiler CONTENT MAPPER (.graphql)",
    "export interface SupaCloudGraphqlOperation<TData, TVariables> {",
    '  readonly kind: "supacloud.graphql.operation";',
    "  readonly name: string;",
    '  readonly operation: "query" | "mutation";',
    "  readonly sha256: string;",
    "  readonly query: string;",
    "  readonly __dataType?: TData;",
    "  readonly __variablesType?: TVariables;",
    "}",
  ];
  const jsLines: string[] = [
    "// GENERATED BY @supacloud/compiler CONTENT LOADER (.graphql)",
  ];
  let currentVirtualLength = tsLines.join("\n").length + 1;
  const appendTsLine = (line: string): number => {
    const start = currentVirtualLength;
    tsLines.push(line);
    currentVirtualLength += line.length + 1;
    return start;
  };

  const separated = separateOperations(document);
  const exportedOperationNames: string[] = [];

  for (const def of document.definitions) {
    if (def.kind !== Kind.OPERATION_DEFINITION || !def.name) continue;
    if (def.operation === "subscription") continue;
    const opName = def.name.value;
    exportedOperationNames.push(opName);
    const opDoc = separated[opName] ?? document;
    const printedQuery = print(opDoc);
    const sha256 = sha256Hex(printedQuery);

    const varProps: string[] = [];
    const varLocations: Array<{ name: string; origStart: number }> = [];
    for (const varDef of def.variableDefinitions ?? []) {
      const varName = varDef.variable.name.value;
      const optional = varDef.type.kind !== Kind.NON_NULL_TYPE || varDef.defaultValue !== undefined;
      const tsType = renderGraphqlInputTypeNode(
        varDef.type,
        loadedSchema.schema,
        options.scalars,
        varDef.type.kind !== Kind.NON_NULL_TYPE,
      );
      varProps.push(`  readonly ${varName}${optional ? "?" : ""}: ${tsType};`);
      if (varDef.variable.name.loc) {
        varLocations.push({ name: varName, origStart: varDef.variable.name.loc.start });
      }
    }

    if (varProps.length === 0) {
      appendTsLine(`export type ${opName}Variables = Readonly<Record<string, never>>;`);
    } else {
      appendTsLine(`export interface ${opName}Variables {`);
      for (let idx = 0; idx < varProps.length; idx += 1) {
        const line = varProps[idx]!;
        const lineStart = appendTsLine(line);
        const loc = varLocations[idx];
        if (loc) {
          candidates.push({
            virtualStart: lineStart + "  readonly ".length,
            originalStart: loc.origStart,
            length: loc.name.length,
          });
        }
      }
      appendTsLine("}");
    }

    const rootObject =
      def.operation === "mutation" ? loadedSchema.schema.getMutationType() : loadedSchema.schema.getQueryType();
    const topFields = rootObject
      ? collectSelectedFields(rootObject, def.selectionSet, loadedSchema.schema, fragments, options.scalars)
      : [];

    appendTsLine(`export interface ${opName}Data {`);
    for (const field of topFields) {
      const isSimpleIdent = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(field.responseKey);
      const propKey = isSimpleIdent ? field.responseKey : JSON.stringify(field.responseKey);
      const prefix = "  readonly ";
      const line = `${prefix}${propKey}: ${field.tsType};`;
      const lineStart = appendTsLine(line);
      const targetToken = field.astFieldNode?.alias ?? field.astFieldNode?.name;
      if (isSimpleIdent && targetToken?.loc && targetToken.value === field.responseKey) {
        candidates.push({
          virtualStart: lineStart + prefix.length,
          originalStart: targetToken.loc.start,
          length: field.responseKey.length,
        });
      }
    }
    appendTsLine("}");

    const payloadJson = JSON.stringify({
      kind: "supacloud.graphql.operation",
      name: opName,
      operation: def.operation,
      sha256,
      query: printedQuery,
    });
    const constPrefix = "export const ";
    const constLine = `${constPrefix}${opName}: SupaCloudGraphqlOperation<${opName}Data, ${opName}Variables> = Object.freeze(${payloadJson});`;
    const constLineStart = appendTsLine(constLine);
    if (def.name.loc) {
      candidates.push({
        virtualStart: constLineStart + constPrefix.length,
        originalStart: def.name.loc.start,
        length: opName.length,
      });
    }
    jsLines.push(`export const ${opName} = Object.freeze(${payloadJson});`);
  }

  if (exportedOperationNames.length === 1) {
    appendTsLine(`export default ${exportedOperationNames[0]!};`);
    jsLines.push(`export default ${exportedOperationNames[0]!};`);
  }

  const virtualTypeScript = `${tsLines.join("\n")}\n`;
  const runtimeJavaScript = `${jsLines.join("\n")}\n`;

  return {
    kind: "graphql",
    virtualTypeScript,
    runtimeJavaScript,
    mappings: buildOrderedVerbatimMappings(virtualTypeScript, content, candidates, encoding),
    diagnostics,
  };
}

async function loadOfflineDataCatalog(
  projectRoot: string,
  options: SupaCloudContentMapperOptions,
): Promise<{ readonly catalog?: DataCatalogDocument; readonly error?: string }> {
  const discovered = discoverOfflineArtifacts(projectRoot, options);
  if (discovered.catalogFile) {
    try {
      const raw = JSON.parse(await readFile(discovered.catalogFile, "utf8")) as unknown;
      return { catalog: parseDataCatalogDocument(raw) };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }
  if (discovered.zmodelFile) {
    try {
      const source = await readFile(discovered.zmodelFile, "utf8");
      const catalog = await compileDataCatalog({
        source,
        schemaPath: basename(discovered.zmodelFile),
        restExecution: "postrust",
      });
      return { catalog };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }
  return {
    error: "No offline data-catalog.json or schema.zmodel found in project workspace.",
  };
}

function pgCastToTs(pgType: string | undefined): string {
  const normalized = (pgType ?? "").trim().toLowerCase().replace(/\[\]$/, "");
  const isArray = Boolean(pgType && pgType.trim().endsWith("[]"));
  let base = "unknown";
  if (
    normalized === "uuid"
    || normalized === "text"
    || normalized === "varchar"
    || normalized === "char"
    || normalized === "date"
    || normalized === "time"
    || normalized === "timetz"
    || normalized === "timestamp"
    || normalized === "timestamptz"
    || normalized === "numeric"
    || normalized === "decimal"
  ) {
    base = "string";
  } else if (
    normalized === "int"
    || normalized === "int2"
    || normalized === "int4"
    || normalized === "integer"
    || normalized === "smallint"
    || normalized === "float4"
    || normalized === "float8"
    || normalized === "real"
    || normalized === "double precision"
  ) {
    base = "number";
  } else if (normalized === "int8" || normalized === "bigint") {
    base = "bigint";
  } else if (normalized === "bool" || normalized === "boolean") {
    base = "boolean";
  } else if (normalized === "bytea") {
    base = "Uint8Array";
  } else if (normalized === "json" || normalized === "jsonb") {
    base = "unknown";
  }
  return isArray ? `readonly (${base})[]` : base;
}

function splitTopLevelCommasWithOffsets(
  source: string,
  baseOffset: number,
): Array<{ readonly text: string; readonly startOffset: number }> {
  const items: Array<{ readonly text: string; readonly startOffset: number }> = [];
  let depth = 0;
  let quote: "'" | "\"" | undefined;
  let itemStart = 0;

  for (let idx = 0; idx < source.length; idx += 1) {
    const ch = source[idx]!;
    if (quote) {
      if (ch === quote && source[idx + 1] === quote) {
        idx += 1;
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
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      const rawSlice = source.slice(itemStart, idx);
      const leadingWs = rawSlice.length - rawSlice.trimStart().length;
      const trimmed = rawSlice.trim();
      if (trimmed.length > 0) {
        items.push({ text: trimmed, startOffset: baseOffset + itemStart + leadingWs });
      }
      itemStart = idx + 1;
    }
  }

  const tailRaw = source.slice(itemStart);
  const tailWs = tailRaw.length - tailRaw.trimStart().length;
  const tailTrimmed = tailRaw.trim();
  if (tailTrimmed.length > 0) {
    items.push({ text: tailTrimmed, startOffset: baseOffset + itemStart + tailWs });
  }
  return items;
}

function resolveCatalogModelByTable(
  catalog: DataCatalogDocument,
  rawTableIdent: string,
): DataCatalogDocument["models"][number] | undefined {
  const cleaned = rawTableIdent.replaceAll('"', "").trim();
  const [first, second] = cleaned.includes(".") ? cleaned.split(".", 2) : ["public", cleaned];
  const schema = second ? first! : "public";
  const table = second ?? first!;
  return catalog.models.find((m) => !m.ignored && m.schema === schema && m.table === table);
}

function catalogFieldToTs(
  field: DataCatalogDocument["models"][number]["fields"][number],
  catalog: DataCatalogDocument,
  forceNullable: boolean,
): string {
  let base = "unknown";
  if (field.kind === "enum") {
    const foundEnum = catalog.enums.find((e) => e.name === field.typeName);
    base = foundEnum ? foundEnum.values.map((v) => JSON.stringify(v.value)).join(" | ") : "string";
  } else if (field.kind === "scalar") {
    base = zmodelScalarToTs(field.typeName);
  }
  const listAdjusted = field.array ? `readonly (${base})[]` : base;
  return field.optional || forceNullable ? `${listAdjusted} | null` : listAdjusted;
}

const SQL_RESERVED_ALIAS_STOPWORDS = new Set([
  "where", "join", "inner", "left", "right", "full", "cross", "on", "group",
  "order", "limit", "offset", "having", "union", "intersect", "except", "window",
]);

async function compileSqlMappedArtifact(
  _fileName: string,
  content: string,
  projectRoot: string,
  options: SupaCloudContentMapperOptions,
  encoding: ContentMapperPositionEncoding,
): Promise<CompiledSupaCloudMappedArtifact> {
  const diagnostics: ContentMapperDiagnostic[] = [];
  const candidates: CandidateVerbatimSpan[] = [];

  const mutatingMatch = /^\s*(INSERT|UPDATE|DELETE|ALTER|DROP|TRUNCATE|CREATE)\b/im.exec(content);
  if (mutatingMatch && mutatingMatch[1]) {
    const kwStart = mutatingMatch.index + mutatingMatch[0].indexOf(mutatingMatch[1]);
    diagnostics.push(
      encodeDiagnostic(
        content,
        kwStart,
        mutatingMatch[1].length,
        4105,
        `Mutating SQL (${mutatingMatch[1].toUpperCase()}) is forbidden in mapped read SQL modules; keep writes in governed Durable Commands or migrations.`,
        encoding,
      ),
    );
  }

  const loadedCatalog = await loadOfflineDataCatalog(projectRoot, options);
  const catalog = loadedCatalog.catalog;
  if (!catalog) {
    diagnostics.push(
      encodeDiagnostic(
        content,
        0,
        Math.min(content.length, 24),
        4100,
        loadedCatalog.error ?? "Offline DataCatalog unavailable for SQL mapping.",
        encoding,
      ),
    );
  }

  interface BoundSqlTable {
    readonly model: DataCatalogDocument["models"][number];
    readonly alias: string;
    readonly leftJoined: boolean;
  }

  const boundTables: BoundSqlTable[] = [];
  const tableByAlias = new Map<string, BoundSqlTable>();

  if (catalog) {
    const tableClauseRe = /\b(FROM|(?:LEFT|RIGHT|INNER|FULL)?\s*(?:OUTER\s+)?JOIN)\s+((?:"?[A-Za-z_][A-Za-z0-9_]*"?\.)?"?[A-Za-z_][A-Za-z0-9_]*"?)(?:\s+(?:AS\s+)?([A-Za-z_][A-Za-z0-9_]*))?/gi;
    let tblMatch: RegExpExecArray | null;
    while ((tblMatch = tableClauseRe.exec(content)) !== null) {
      const joinKeyword = tblMatch[1]!.toUpperCase();
      const rawTable = tblMatch[2]!;
      const rawAlias = tblMatch[3];
      const tableOffset = tblMatch.index + tblMatch[0].indexOf(rawTable);
      const cleanedTable = rawTable.replaceAll('"', "");
      if (
        cleanedTable.startsWith("pg_")
        || cleanedTable.startsWith("information_schema.")
        || cleanedTable.startsWith("supacloud_")
      ) {
        continue;
      }
      const model = resolveCatalogModelByTable(catalog, cleanedTable);
      if (!model) {
        diagnostics.push(
          encodeDiagnostic(
            content,
            tableOffset,
            rawTable.length,
            4102,
            `SQL references unknown table "${cleanedTable}" absent from offline DataCatalog.`,
            encoding,
          ),
        );
        continue;
      }
      const effectiveAlias =
        rawAlias && !SQL_RESERVED_ALIAS_STOPWORDS.has(rawAlias.toLowerCase())
          ? rawAlias
          : model.table;
      const bound: BoundSqlTable = {
        model,
        alias: effectiveAlias,
        leftJoined: joinKeyword.includes("LEFT"),
      };
      boundTables.push(bound);
      tableByAlias.set(effectiveAlias, bound);
      tableByAlias.set(model.table, bound);
    }
  }

  interface InferredParam {
    readonly name: string;
    readonly tsType: string;
    readonly origStart: number;
    readonly isVerbatimIdent: boolean;
  }
  const paramsByName = new Map<string, InferredParam>();

  const namedParamRe = /(^|[^:]):([A-Za-z_][A-Za-z0-9_]*)(?:::([A-Za-z_][A-Za-z0-9_]*(?:\[\])?))?/g;
  let namedMatch: RegExpExecArray | null;
  while ((namedMatch = namedParamRe.exec(content)) !== null) {
    const paramName = namedMatch[2]!;
    const castType = namedMatch[3];
    const nameOffset = namedMatch.index + namedMatch[1]!.length + 1;
    if (!paramsByName.has(paramName)) {
      paramsByName.set(paramName, {
        name: paramName,
        tsType: castType ? pgCastToTs(castType) : "string | number | boolean | null",
        origStart: nameOffset,
        isVerbatimIdent: true,
      });
    } else if (castType && paramsByName.get(paramName)?.tsType === "string | number | boolean | null") {
      paramsByName.set(paramName, {
        ...paramsByName.get(paramName)!,
        tsType: pgCastToTs(castType),
      });
    }
  }

  const positionalParamRe = /\$(\d+)\b(?:::([A-Za-z_][A-Za-z0-9_]*(?:\[\])?))?/g;
  let posMatch: RegExpExecArray | null;
  while ((posMatch = positionalParamRe.exec(content)) !== null) {
    const paramKey = `$${posMatch[1]!}`;
    const castType = posMatch[2];
    if (!paramsByName.has(paramKey)) {
      paramsByName.set(paramKey, {
        name: paramKey,
        tsType: castType ? pgCastToTs(castType) : "unknown",
        origStart: posMatch.index,
        isVerbatimIdent: false,
      });
    }
  }

  interface InferredColumn {
    readonly name: string;
    readonly tsType: string;
    readonly origStart?: number;
  }
  const inferredColumns: InferredColumn[] = [];

  const selectHeaderMatch = /\bSELECT\s+(?:DISTINCT\s+)?([\s\S]+?)\s+FROM\b/i.exec(content);
  if (selectHeaderMatch && selectHeaderMatch[1] && catalog) {
    const selectListOffset = selectHeaderMatch.index + selectHeaderMatch[0].indexOf(selectHeaderMatch[1]);
    const items = splitTopLevelCommasWithOffsets(selectHeaderMatch[1], selectListOffset);

    for (const item of items) {
      if (item.text === "*") {
        for (const bound of boundTables) {
          for (const field of bound.model.fields) {
            if (field.ignored || field.kind === "relation") continue;
            inferredColumns.push({
              name: field.column,
              tsType: catalogFieldToTs(field, catalog, bound.leftJoined),
            });
          }
        }
        continue;
      }

      const starQualMatch = /^([A-Za-z_][A-Za-z0-9_]*)\.\*$/.exec(item.text);
      if (starQualMatch?.[1]) {
        const bound = tableByAlias.get(starQualMatch[1]);
        if (bound) {
          for (const field of bound.model.fields) {
            if (field.ignored || field.kind === "relation") continue;
            inferredColumns.push({
              name: field.column,
              tsType: catalogFieldToTs(field, catalog, bound.leftJoined),
            });
          }
        }
        continue;
      }

      const asMatch = /^([\s\S]+?)\s+AS\s+"?([A-Za-z_][A-Za-z0-9_]*)"?$/i.exec(item.text);
      const exprPart = (asMatch ? asMatch[1]! : item.text).trim();
      const explicitAlias = asMatch?.[2];
      const explicitAliasOffset = explicitAlias
        ? item.startOffset + item.text.lastIndexOf(explicitAlias)
        : undefined;

      const castMatch = /^(.*?)::([A-Za-z_][A-Za-z0-9_]*(?:\[\])?)$/.exec(exprPart);
      const uncastExpr = (castMatch ? castMatch[1]! : exprPart).trim();
      const explicitCast = castMatch?.[2];

      const simpleColMatch = /^(?:([A-Za-z_][A-Za-z0-9_]*)\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?$/.exec(uncastExpr);
      if (simpleColMatch) {
        const tableQual = simpleColMatch[1];
        const colName = simpleColMatch[2]!;
        const colTokenOffset = item.startOffset + uncastExpr.lastIndexOf(colName);
        const targetBound = tableQual
          ? tableByAlias.get(tableQual)
          : boundTables.length === 1
            ? boundTables[0]
            : boundTables.find((b) => b.model.fields.some((f) => !f.ignored && f.kind !== "relation" && f.column === colName));

        if (!targetBound && boundTables.length > 0) {
          diagnostics.push(
            encodeDiagnostic(
              content,
              colTokenOffset,
              colName.length,
              4103,
              tableQual
                ? `Unknown table alias "${tableQual}" in SELECT projection.`
                : `Column "${colName}" does not exist on any queried table in offline DataCatalog.`,
              encoding,
            ),
          );
          inferredColumns.push({
            name: explicitAlias ?? colName,
            tsType: explicitCast ? pgCastToTs(explicitCast) : "unknown",
            origStart: explicitAliasOffset ?? colTokenOffset,
          });
          continue;
        }

        if (targetBound) {
          const catalogField = targetBound.model.fields.find(
            (f) => !f.ignored && f.kind !== "relation" && f.column === colName,
          );
          if (!catalogField) {
            diagnostics.push(
              encodeDiagnostic(
                content,
                colTokenOffset,
                colName.length,
                4103,
                `Column "${colName}" does not exist on ${targetBound.model.schema}.${targetBound.model.table}.`,
                encoding,
              ),
            );
            inferredColumns.push({
              name: explicitAlias ?? colName,
              tsType: explicitCast ? pgCastToTs(explicitCast) : "unknown",
              origStart: explicitAliasOffset ?? colTokenOffset,
            });
            continue;
          }
          inferredColumns.push({
            name: explicitAlias ?? colName,
            tsType: explicitCast
              ? pgCastToTs(explicitCast)
              : catalogFieldToTs(catalogField, catalog, targetBound.leftJoined),
            origStart: explicitAliasOffset ?? colTokenOffset,
          });
          continue;
        }
      }

      const fallbackColName = explicitAlias ?? (`col_${inferredColumns.length + 1}`);
      let exprTsType = explicitCast ? pgCastToTs(explicitCast) : "unknown";
      if (!explicitCast && /^count\s*\(/i.test(uncastExpr)) {
        exprTsType = "string | number";
      } else if (!explicitCast && /^bool_(?:and|or)\s*\(/i.test(uncastExpr)) {
        exprTsType = "boolean | null";
      }
      inferredColumns.push({
        name: fallbackColName,
        tsType: exprTsType,
        ...(explicitAliasOffset !== undefined ? { origStart: explicitAliasOffset } : {}),
      });
    }
  }

  const normalizedSql = normalizeSqlForPrepareHash(content);
  const sqlHash = hashSqlQuery(content);
  const paramEntries = [...paramsByName.values()];
  const paramNames = paramEntries.map((p) => p.name);
  const columnNames = inferredColumns.map((c) => c.name);

  const tsLines: string[] = [
    "// GENERATED IN-MEMORY BY @supacloud/compiler CONTENT MAPPER (.sql)",
    "export interface SupaCloudMappedReadSqlQuery<TParams, TRow> {",
    '  readonly kind: "supacloud.sql.read";',
    "  readonly sql: string;",
    "  readonly normalizedSql: string;",
    "  readonly sha256: string;",
    "  readonly paramNames: readonly string[];",
    "  readonly columns: readonly string[];",
    "  readonly __paramsType?: TParams;",
    "  readonly __rowType?: TRow;",
    "}",
  ];
  let currentVirtualLength = tsLines.join("\n").length + 1;
  const appendTsLine = (line: string): number => {
    const start = currentVirtualLength;
    tsLines.push(line);
    currentVirtualLength += line.length + 1;
    return start;
  };

  if (paramEntries.length === 0) {
    appendTsLine("export type SqlParams = Readonly<Record<string, never>>;");
  } else {
    appendTsLine("export interface SqlParams {");
    for (const param of paramEntries) {
      const propKey = param.isVerbatimIdent ? param.name : JSON.stringify(param.name);
      const prefix = "  readonly ";
      const line = `${prefix}${propKey}: ${param.tsType};`;
      const lineStart = appendTsLine(line);
      if (param.isVerbatimIdent) {
        candidates.push({
          virtualStart: lineStart + prefix.length,
          originalStart: param.origStart,
          length: param.name.length,
        });
      }
    }
    appendTsLine("}");
  }

  if (inferredColumns.length === 0) {
    appendTsLine("export type SqlRow = Readonly<Record<string, unknown>>;");
  } else {
    appendTsLine("export interface SqlRow {");
    for (const col of inferredColumns) {
      const isSimpleIdent = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(col.name);
      const propKey = isSimpleIdent ? col.name : JSON.stringify(col.name);
      const prefix = "  readonly ";
      const line = `${prefix}${propKey}: ${col.tsType};`;
      const lineStart = appendTsLine(line);
      if (isSimpleIdent && col.origStart !== undefined) {
        candidates.push({
          virtualStart: lineStart + prefix.length,
          originalStart: col.origStart,
          length: col.name.length,
        });
      }
    }
    appendTsLine("}");
  }

  const runtimePayload = {
    kind: "supacloud.sql.read" as const,
    sql: content,
    normalizedSql,
    sha256: sqlHash,
    paramNames,
    columns: columnNames,
  };
  const payloadJson = JSON.stringify(runtimePayload);

  appendTsLine(
    `export const query: SupaCloudMappedReadSqlQuery<SqlParams, SqlRow> = Object.freeze(${payloadJson});`,
  );
  appendTsLine("export default query;");

  const virtualTypeScript = `${tsLines.join("\n")}\n`;
  const runtimeJavaScript = [
    "// GENERATED BY @supacloud/compiler CONTENT LOADER (.sql)",
    `export const query = Object.freeze(${payloadJson});`,
    "export default query;",
    "",
  ].join("\n");

  const sqlAccessPlan = catalog && diagnostics.length === 0
    ? extractSqlSelectAccessPathsAst({
        sql: content,
        models: catalog.models.filter((m) => !m.ignored).map((m) => ({
          modelName: m.name,
          schema: m.schema,
          table: m.table,
          columns: m.fields.filter((f) => !f.ignored && f.kind !== "relation").map((f) => f.column),
          arrayColumns: m.fields.filter((f) => !f.ignored && f.kind !== "relation" && Boolean(f.array)).map((f) => f.column),
        })),
      })
    : undefined;

  return {
    kind: "sql",
    virtualTypeScript,
    runtimeJavaScript,
    mappings: buildOrderedVerbatimMappings(virtualTypeScript, content, candidates, encoding),
    diagnostics,
    ...(sqlAccessPlan && sqlAccessPlan.length > 0 ? { queryAccessPlan: sqlAccessPlan } : {}),
  };
}

/**
 * Compiles one `.zmodel`, `.graphql`/`.gql`, or `.read.sql`/`.sql` source file into BOTH
 * its TypeScript 7.1 virtual module (with span mappings + diagnostics) and its exact
 * paired runtime JavaScript module.
 */
export async function compileSupaCloudMappedArtifact(
  input: CompileSupaCloudMappedArtifactInput,
): Promise<CompiledSupaCloudMappedArtifact> {
  const projectRoot = resolve(input.projectRoot ?? dirname(resolve(input.fileName)));
  const options = input.options ?? {};
  const encoding = input.positionEncoding ?? "utf-16";
  const lower = input.fileName.toLowerCase();

  if (lower.endsWith(".zmodel")) return compileZModelMappedArtifact(input.fileName, input.content, projectRoot, encoding);
  if (lower.endsWith(".graphql") || lower.endsWith(".gql")) return compileGraphqlMappedArtifact(input.fileName, input.content, projectRoot, options, encoding);
  if (lower.endsWith(".sql")) return compileSqlMappedArtifact(input.fileName, input.content, projectRoot, options, encoding);
  if (lower.endsWith(".linq")) {
    const loaded = await loadOfflineDataCatalog(projectRoot, options);
    const out = await compileLinqMappedModule({
      fileName: input.fileName,
      content: input.content,
      ...(loaded.catalog ? { catalog: loaded.catalog } : {}),
      ...(loaded.error !== undefined ? { catalogError: loaded.error } : {}),
      positionEncoding: encoding,
    });
    return {
      kind: "linq",
      virtualTypeScript: out.virtualTypeScript,
      runtimeJavaScript: out.runtimeJavaScript,
      mappings: out.spanSegments,
      diagnostics: out.diagnostics,
      ...(out.compiledSql !== undefined ? { compiledSql: out.compiledSql } : {}),
      ...(out.queryAccessPlan !== undefined ? { queryAccessPlan: out.queryAccessPlan } : {}),
    };
  }
  if (lower.endsWith(".logdef")) {
    return { kind: "logdef", ...compileStructuredTelemetryModule(input.content, encoding) };
  }

  const diag = encodeDiagnostic(
    input.content,
    0,
    Math.min(input.content.length, 16),
    4099,
    `Unsupported file extension for SupaCloud content mapper: "${basename(input.fileName)}".`,
    encoding,
  );
  return {
    kind: "sql",
    virtualTypeScript: "export {};\n",
    runtimeJavaScript: "export {};\n",
    mappings: [],
    diagnostics: [diag],
  };
}

export interface SupaCloudContentLoaderPluginOptions extends SupaCloudContentMapperOptions {
  readonly projectRoot?: string;
  /** Also intercept plain `.sql` imports in addition to `.read.sql` (default: false). */
  readonly includePlainSql?: boolean;
}

export interface SupaCloudBundlerPlugin {
  readonly name: string;
  setup(build: {
    onLoad(
      options: { filter: RegExp },
      callback: (args: { path: string }) => Promise<{ contents: string; loader: "js" }>,
    ): void;
  }): void;
}

/**
 * Paired Bun / ESBuild runtime loader plugin backed by the exact same parser and
 * emitter as `SupaCloudContentMapperSession`, eliminating Type-Checking vs. Runtime Drift.
 */
export function createSupaCloudContentLoaderPlugin(
  options: SupaCloudContentLoaderPluginOptions = {},
): SupaCloudBundlerPlugin {
  const filter = options.includePlainSql
    ? /\.(?:zmodel|graphql|gql|sql|linq|logdef)$/i
    : /\.(?:zmodel|graphql|gql|read\.sql|linq|logdef)$/i;

  return {
    name: "supacloud-content-mapper-loader",
    setup(build) {
      build.onLoad({ filter }, async (args) => {
        const content = await readFile(args.path, "utf8");
        const artifact = await compileSupaCloudMappedArtifact({
          fileName: args.path,
          content,
          ...(options.projectRoot !== undefined ? { projectRoot: options.projectRoot } : {}),
          options,
        });
        if (artifact.diagnostics.length > 0) {
          const messages = artifact.diagnostics
            .map((d) => `[supacloud${d.code}] ${d.messageText}`)
            .join("\n");
          throw new Error(`SupaCloud mapped module validation failed for ${args.path}:\n${messages}`);
        }
        return {
          contents: artifact.runtimeJavaScript,
          loader: "js",
        };
      });
    },
  };
}

interface OpenedMapperProject {
  readonly configFileName: string;
  readonly projectRoot: string;
  readonly options: SupaCloudContentMapperOptions;
}

/**
 * Stateful JSON-RPC 2.0 session implementing `typescript/schemas/contentmapper.schema.json`.
 */
export class SupaCloudContentMapperSession {
  private positionEncoding: ContentMapperPositionEncoding = "utf-16";
  private readonly projects = new Map<string, OpenedMapperProject>();

  async handleMessage(message: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    const hasId = message.id !== undefined && message.id !== null;
    try {
      const result = await this.dispatch(message.method, message.params);
      if (!hasId) return null;
      return { jsonrpc: "2.0", id: message.id!, result };
    } catch (error) {
      if (!hasId) return null;
      return {
        jsonrpc: "2.0",
        id: message.id!,
        error: {
          code: -32603,
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }

  private async dispatch(method: string, rawParams: unknown): Promise<unknown> {
    const params = isPlainRecord(rawParams) ? rawParams : {};

    switch (method) {
      case "initialize": {
        const encodings = Array.isArray(params["positionEncodings"])
          ? (params["positionEncodings"] as unknown[])
          : [];
        this.positionEncoding = encodings.includes("utf-16")
          ? "utf-16"
          : encodings.includes("utf-8")
            ? "utf-8"
            : "utf-16";
        const result: ContentMapperInitializeResult = {
          positionEncoding: this.positionEncoding,
          diagnosticSource: "supacloud",
        };
        return result;
      }

      case "openProject": {
        const configFileName = typeof params["configFileName"] === "string" ? params["configFileName"] : "";
        const projectHandle = typeof params["projectHandle"] === "string" ? params["projectHandle"] : "";
        const validated = validateMapperOptions(params["options"]);
        const projectRoot = configFileName ? dirname(resolve(configFileName)) : process.cwd();

        this.projects.set(projectHandle, {
          configFileName,
          projectRoot,
          options: validated.parsed,
        });

        if (!configFileName) {
          const inferredResult: ContentMapperOpenProjectResult = {
            configIdentity: "inferred",
            ...(validated.diagnostics.length > 0 ? { optionDiagnostics: validated.diagnostics } : {}),
          };
          return inferredResult;
        }

        const discovered = discoverOfflineArtifacts(projectRoot, validated.parsed);
        const fileFingerprints = discovered.watchedFiles.map((filePath) => {
          try {
            return `${filePath}:${sha256Hex(readFileSync(filePath, "utf8"))}`;
          } catch {
            return `${filePath}:missing`;
          }
        });
        const configIdentity = sha256Hex(
          JSON.stringify({
            projectRoot,
            options: validated.parsed,
            files: fileFingerprints,
          }),
        );

        const openResult: ContentMapperOpenProjectResult = {
          configIdentity,
          ...(discovered.watchedFiles.length > 0 ? { watchedFiles: discovered.watchedFiles } : {}),
          ...(validated.diagnostics.length > 0 ? { optionDiagnostics: validated.diagnostics } : {}),
        };
        return openResult;
      }

      case "closeProject": {
        const projectHandle = typeof params["projectHandle"] === "string" ? params["projectHandle"] : "";
        this.projects.delete(projectHandle);
        return null;
      }

      case "$/cancelRequest":
        return null;

      case "transform": {
        const fileName = typeof params["fileName"] === "string" ? params["fileName"] : "";
        const content = typeof params["content"] === "string" ? params["content"] : "";
        const projectHandle = typeof params["projectHandle"] === "string" ? params["projectHandle"] : "";
        const opened = this.projects.get(projectHandle);
        const projectRoot = opened?.projectRoot ?? (fileName ? dirname(resolve(fileName)) : process.cwd());

        const compiled = await compileSupaCloudMappedArtifact({
          fileName,
          content,
          projectRoot,
          ...(opened ? { options: opened.options } : {}),
          positionEncoding: this.positionEncoding,
        });

        const transformResult: ContentMapperTransformResult = {
          text: compiled.virtualTypeScript,
          extension: ".ts",
          mappings: compiled.mappings,
          diagnostics: compiled.diagnostics,
        };
        return transformResult;
      }

      default:
        throw new Error(`Unsupported TypeScript Content Mapper RPC method: "${method}"`);
    }
  }
}

/**
 * Starts the TypeScript 7.1 Content Mapper stdio server (`Content-Length` JSON-RPC 2.0).
 * Redirects non-protocol `process.stdout.write` / `console.log` calls to `stderr` so
 * third-party helpers can never corrupt the `tsc` JSON-RPC transport stream.
 */
export function startStdioContentMapperServer(): void {
  const session = new SupaCloudContentMapperSession();
  const rawStdoutWrite = process.stdout.write.bind(process.stdout);
  let closed = false;

  const protocolOut = new Writable({
    write(chunk: Buffer | string, encoding: BufferEncoding, callback: (error?: Error | null) => void) {
      if (closed) {
        callback();
        return;
      }
      rawStdoutWrite(chunk, encoding, callback);
    },
  });

  process.stdout.write = process.stderr.write.bind(process.stderr);

  const transport = connectStdioJsonRpcSession({
    readable: process.stdin,
    writable: protocolOut,
    handleMessage: (message) => session.handleMessage(message),
  });

  process.stdin.on("end", () => {
    closed = true;
    transport.dispose();
  });
}
