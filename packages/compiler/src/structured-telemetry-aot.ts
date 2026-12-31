/**
 * `.NET` `[LoggerMessage]` (`Microsoft.Extensions.Logging.Generators`) + `IDisposable` (`using` /
 * `Symbol.dispose`) compile-time Native-AOT Source Generator & `.linq` / `.logdef` pure-JS fallbacks.
 *
 * Strictly honors SupaCloud's 5 frozen Metalama ceilings (`docs/architecture/metalama-alignment.zh-CN.md`):
 * - Zero silent AST mutation of user `.ts` business method bodies.
 * - Zero runtime `eval` / `new Function` / regex template parsing on the logging hot path.
 * - Paired virtual TypeScript + runtime JavaScript emission for TypeScript 7.1 `contentMapper`,
 *   `BunPlugin`, and `supacloudVitePlugin` with deterministic JS fallback when `SUPACLOUD_DISABLE_RUST_AST=1`.
 */
import * as ts from "@supacloud/db/typescript";
import type {
  ContentMapperDiagnostic,
  ContentMapperPositionEncoding,
  SpanMapSegment,
} from "./content-mapper";
import { SPAN_MAP_KIND } from "./content-mapper";
import type { DataCatalogDocument } from "./data-catalog";
import {
  compileLinqWithRustSync,
  compileLogdefWithRustSync,
  type RustCompiledContentMapDto,
  type RustLinqCompileRequest,
  type RustLinqOrderByColumnDto,
  type RustLinqTableAccessPathDto,
} from "./rust-ast-engine";
import { hashSqlQuery, normalizeSqlForPrepareHash } from "./sql-prepare-verify";

export type TelemetryLogLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";

export interface StructuredLogEventSpec {
  readonly name: string;
  readonly eventId: number;
  readonly level?: TelemetryLogLevel;
  readonly message: string;
  readonly piiFields?: readonly string[];
}

export interface StructuredLogManifest {
  readonly namespace?: string;
  readonly events: readonly StructuredLogEventSpec[];
}

export interface StructuredTelemetryRecord<TFields> {
  readonly namespace: string;
  readonly eventId: number;
  readonly eventName: string;
  readonly level: TelemetryLogLevel;
  readonly message: string;
  readonly template: string;
  readonly fields: TFields;
}

export interface StructuredTelemetrySink {
  isLevelEnabled?(level: TelemetryLogLevel): boolean;
  emit<TFields>(record: StructuredTelemetryRecord<TFields>): void;
}

export interface TelemetryDisposableScope extends Disposable, AsyncDisposable {
  readonly eventId: number;
  readonly startedAtMs: number;
  end(): number;
}

export interface CompiledStructuredTelemetryArtifact {
  readonly virtualTypeScript: string;
  readonly runtimeJavaScript: string;
  readonly mappings: readonly SpanMapSegment[];
  readonly diagnostics: readonly ContentMapperDiagnostic[];
}

function encodePos(text: string, utf16Pos: number, encoding: ContentMapperPositionEncoding): number {
  const clamped = Math.max(0, Math.min(utf16Pos, text.length));
  return encoding === "utf-8" ? Buffer.byteLength(text.slice(0, clamped), "utf8") : clamped;
}

function makeDiag(
  source: string,
  utf16Start: number,
  utf16Len: number,
  code: number,
  messageText: string,
  encoding: ContentMapperPositionEncoding,
): ContentMapperDiagnostic {
  const s = encodePos(source, utf16Start, encoding);
  const e = encodePos(source, utf16Start + Math.max(0, utf16Len), encoding);
  return { messageText, start: s, length: Math.max(0, e - s), code };
}

function buildVerbatimSpanMap(
  virtualTs: string,
  original: string,
  pairs: ReadonlyArray<{ readonly vStart: number; readonly oStart: number; readonly len: number }>,
  encoding: ContentMapperPositionEncoding,
): SpanMapSegment[] {
  const valid = pairs
    .filter(
      (p) =>
        p.len > 0
        && p.vStart >= 0
        && p.oStart >= 0
        && p.vStart + p.len <= virtualTs.length
        && p.oStart + p.len <= original.length
        && virtualTs.slice(p.vStart, p.vStart + p.len) === original.slice(p.oStart, p.oStart + p.len),
    )
    .sort((a, b) => a.vStart - b.vStart || a.oStart - b.oStart);

  const out: SpanMapSegment[] = [];
  let cursor = 0;
  for (const p of valid) {
    if (p.vStart < cursor) continue;
    cursor = p.vStart + p.len;
    const vs = encodePos(virtualTs, p.vStart, encoding);
    const ve = encodePos(virtualTs, p.vStart + p.len, encoding);
    const os = encodePos(original, p.oStart, encoding);
    const oe = encodePos(original, p.oStart + p.len, encoding);
    if (ve > vs && ve - vs === oe - os) {
      out.push([vs, ve - vs, os, oe - os, SPAN_MAP_KIND.Verbatim]);
    }
  }
  return out;
}

function toSpanMapSegments(raw: ReadonlyArray<readonly number[]>): SpanMapSegment[] {
  const out: SpanMapSegment[] = [];
  for (const seg of raw) {
    if (seg.length >= 5) {
      out.push([seg[0]!, seg[1]!, seg[2]!, seg[3]!, SPAN_MAP_KIND.Verbatim]);
    }
  }
  return out;
}

function pascalCase(ident: string): string {
  return ident
    .split(/[_-]+/)
    .filter((s) => s.length > 0)
    .map((s) => `${s[0]!.toUpperCase()}${s.slice(1)}`)
    .join("");
}

function inferAutoPii(fieldName: string, hint?: string): "email" | "phone" | "secret" | undefined {
  if (hint === "email") return "email";
  if (hint === "phone") return "phone";
  if (hint === "secret" || hint === "pii") return "secret";
  const lower = fieldName.toLowerCase();
  if (lower.includes("email")) return "email";
  if (lower.includes("phone") || lower.includes("mobile")) return "phone";
  if (
    lower.includes("secret")
    || lower.includes("password")
    || lower.includes("token")
    || lower.includes("apikey")
    || lower.includes("api_key")
  ) {
    return "secret";
  }
  return undefined;
}

function hintToTsType(hint?: string): string | null {
  if (!hint || ["string", "uuid", "email", "phone", "secret", "pii"].includes(hint)) return "string";
  if (["int", "float", "number"].includes(hint)) return "number";
  if (["bool", "boolean"].includes(hint)) return "boolean";
  if (hint === "bigint") return "bigint";
  return null;
}

interface ParsedLogField {
  readonly name: string;
  readonly tsType: string;
  readonly piiKind?: "email" | "phone" | "secret";
}

function parseLogMessageTemplateJs(
  template: string,
  explicitPii: ReadonlySet<string>,
): {
  readonly parts: ReadonlyArray<{ readonly kind: "lit" | "ph"; readonly val: string }>;
  readonly fields: readonly ParsedLogField[];
  readonly error?: string;
} {
  const parts: Array<{ readonly kind: "lit" | "ph"; readonly val: string }> = [];
  const fields: ParsedLogField[] = [];
  let lit = "";
  let i = 0;
  while (i < template.length) {
    const ch = template[i]!;
    if (ch === "{") {
      if (template[i + 1] === "{") {
        lit += "{";
        i += 2;
        continue;
      }
      const closeIdx = template.indexOf("}", i + 1);
      if (closeIdx === -1) {
        return { parts: [], fields: [], error: `Unclosed '{' placeholder in [LoggerMessage] template: "${template}".` };
      }
      if (lit.length > 0) {
        parts.push({ kind: "lit", val: lit });
        lit = "";
      }
      const rawToken = template.slice(i + 1, closeIdx).trim();
      const colonIdx = rawToken.indexOf(":");
      const rawName = (colonIdx === -1 ? rawToken : rawToken.slice(0, colonIdx)).trim();
      const rawHint = colonIdx === -1 ? undefined : rawToken.slice(colonIdx + 1).trim();
      if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(rawName)) {
        return { parts: [], fields: [], error: `Invalid placeholder identifier "{${rawToken}}" in [LoggerMessage] template.` };
      }
      const tsType = hintToTsType(rawHint);
      if (!tsType) {
        return {
          parts: [],
          fields: [],
          error: `Unsupported [LoggerMessage] placeholder type hint ":${rawHint ?? ""}" (expected string|uuid|int|number|bool|bigint|email|phone|secret).`,
        };
      }
      const piiKind = explicitPii.has(rawName)
        ? (inferAutoPii(rawName, rawHint) ?? "secret")
        : inferAutoPii(rawName, rawHint);
      const existing = fields.find((f) => f.name === rawName);
      if (existing) {
        if (existing.tsType !== tsType) {
          return {
            parts: [],
            fields: [],
            error: `Conflicting type hints for placeholder "{${rawName}}" (${existing.tsType} vs ${tsType}).`,
          };
        }
      } else {
        fields.push({ name: rawName, tsType, ...(piiKind ? { piiKind } : {}) });
      }
      parts.push({ kind: "ph", val: rawName });
      i = closeIdx + 1;
    } else if (ch === "}") {
      if (template[i + 1] === "}") {
        lit += "}";
        i += 2;
        continue;
      }
      return { parts: [], fields: [], error: `Unmatched '}' in [LoggerMessage] template: "${template}".` };
    } else {
      lit += ch;
      i += 1;
    }
  }
  if (lit.length > 0) parts.push({ kind: "lit", val: lit });
  return { parts, fields };
}

/**
 * Compiles a `.logdef` JSON source string or `StructuredLogManifest` object into paired
 * virtual TypeScript declarations and monomorphic zero-allocation runtime JavaScript.
 */
export function compileStructuredTelemetryModule(
  input: string | StructuredLogManifest,
  positionEncoding: ContentMapperPositionEncoding = "utf-16",
): CompiledStructuredTelemetryArtifact {
  const rawSource = typeof input === "string" ? input : `${JSON.stringify(input, null, 2)}\n`;
  const rustOut = compileLogdefWithRustSync(rawSource, positionEncoding);
  if (rustOut !== null) {
    return {
      virtualTypeScript: rustOut.virtualTypeScript,
      runtimeJavaScript: rustOut.runtimeJavaScript,
      mappings: toSpanMapSegments(rustOut.mappings),
      diagnostics: rustOut.diagnostics,
    };
  }

  const diagnostics: ContentMapperDiagnostic[] = [];
  let manifest: StructuredLogManifest;
  try {
    manifest = (typeof input === "string" ? JSON.parse(rawSource) : input) as StructuredLogManifest;
    if (!manifest || typeof manifest !== "object" || !Array.isArray(manifest.events)) {
      throw new Error("Expected JSON object with an \"events\" array.");
    }
  } catch (err) {
    diagnostics.push(
      makeDiag(
        rawSource,
        0,
        Math.min(rawSource.length, 16),
        4260,
        `Invalid .logdef structured telemetry JSON: ${err instanceof Error ? err.message : String(err)}`,
        positionEncoding,
      ),
    );
    return { virtualTypeScript: "export {};\n", runtimeJavaScript: "export {};\n", mappings: [], diagnostics };
  }

  const ns = (manifest.namespace ?? "app").trim();
  const validLevels = new Set(["trace", "debug", "info", "warn", "error", "fatal"]);
  const seenIds = new Set<number>();
  const seenNames = new Set<string>();

  const tsLines: string[] = [
    "// GENERATED IN-MEMORY BY @supacloud/compiler (.NET [LoggerMessage] + Disposable AOT)",
    "export type TelemetryLogLevel = \"trace\" | \"debug\" | \"info\" | \"warn\" | \"error\" | \"fatal\";",
    "export interface StructuredTelemetryRecord<TFields> {",
    "  readonly namespace: string;",
    "  readonly eventId: number;",
    "  readonly eventName: string;",
    "  readonly level: TelemetryLogLevel;",
    "  readonly message: string;",
    "  readonly template: string;",
    "  readonly fields: TFields;",
    "}",
    "export interface StructuredTelemetrySink {",
    "  isLevelEnabled?(level: TelemetryLogLevel): boolean;",
    "  emit<TFields>(record: StructuredTelemetryRecord<TFields>): void;",
    "}",
    "export interface TelemetryDisposableScope extends Disposable, AsyncDisposable {",
    "  readonly eventId: number;",
    "  readonly startedAtMs: number;",
    "  end(): number;",
    "}",
  ];
  const jsLines: string[] = [
    "// GENERATED BY @supacloud/compiler CONTENT LOADER (.logdef)",
    "function __maskEmail(v) { const s = String(v); const at = s.indexOf(\"@\"); return at <= 1 ? \"***\" : s[0] + \"***\" + s.slice(at); }",
    "function __maskPhone(v) { const s = String(v); return s.length <= 4 ? \"****\" : s.slice(0, 3) + \"****\" + s.slice(-2); }",
    "const __SYM_DISPOSE = typeof Symbol.dispose === \"symbol\" ? Symbol.dispose : Symbol.for(\"Symbol.dispose\");",
    "const __SYM_ASYNC_DISPOSE = typeof Symbol.asyncDispose === \"symbol\" ? Symbol.asyncDispose : Symbol.for(\"Symbol.asyncDispose\");",
  ];

  let virtualCursor = tsLines.join("\n").length + 1;
  const appendTs = (line: string): number => {
    const start = virtualCursor;
    tsLines.push(line);
    virtualCursor += line.length + 1;
    return start;
  };
  const verbatimPairs: Array<{ vStart: number; oStart: number; len: number }> = [];

  for (const ev of manifest.events) {
    if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(ev.name)) {
      diagnostics.push(makeDiag(rawSource, 0, 16, 4261, `Invalid telemetry event identifier "${ev.name}".`, positionEncoding));
      continue;
    }
    if (seenNames.has(ev.name)) {
      diagnostics.push(makeDiag(rawSource, 0, 16, 4260, `Duplicate telemetry event name "${ev.name}".`, positionEncoding));
      continue;
    }
    seenNames.add(ev.name);
    if (seenIds.has(ev.eventId)) {
      diagnostics.push(makeDiag(rawSource, 0, 16, 4260, `Duplicate [LoggerMessage] eventId ${String(ev.eventId)} on "${ev.name}".`, positionEncoding));
      continue;
    }
    seenIds.add(ev.eventId);
    const level = ev.level ?? "info";
    if (!validLevels.has(level)) {
      diagnostics.push(makeDiag(rawSource, 0, 16, 4261, `Unsupported log level "${level}" on "${ev.name}".`, positionEncoding));
      continue;
    }
    const parsed = parseLogMessageTemplateJs(ev.message, new Set(ev.piiFields ?? []));
    if (parsed.error) {
      diagnostics.push(makeDiag(rawSource, 0, 16, 4262, parsed.error, positionEncoding));
      continue;
    }
    const pascal = pascalCase(ev.name);
    const fieldsIface = `${pascal}Fields`;
    const fnName = `log${pascal}`;
    const scopeFnName = `start${pascal}Scope`;
    const metaName = `${ev.name.toUpperCase()}_EVENT`;

    if (parsed.fields.length === 0) {
      appendTs(`export type ${fieldsIface} = Readonly<Record<string, never>>;`);
    } else {
      appendTs(`export interface ${fieldsIface} {`);
      for (const f of parsed.fields) appendTs(`  readonly ${f.name}: ${f.tsType};`);
      appendTs("}");
    }

    const constPrefix = "export declare const ";
    const metaStart = appendTs(
      `${constPrefix}${ev.name}: { readonly eventId: ${String(ev.eventId)}; readonly eventName: ${JSON.stringify(ev.name)}; readonly level: ${JSON.stringify(level)}; readonly template: ${JSON.stringify(ev.message)} };`,
    );
    const origIdx = rawSource.indexOf(`"${ev.name}"`);
    if (origIdx !== -1) {
      verbatimPairs.push({ vStart: metaStart + constPrefix.length, oStart: origIdx + 1, len: ev.name.length });
    }

    if (parsed.fields.length === 0) {
      appendTs(`export declare function ${fnName}(sink: StructuredTelemetrySink): void;`);
      appendTs(`export declare function ${scopeFnName}(sink: StructuredTelemetrySink): TelemetryDisposableScope;`);
    } else {
      appendTs(`export declare function ${fnName}(sink: StructuredTelemetrySink, fields: ${fieldsIface}): void;`);
      appendTs(`export declare function ${scopeFnName}(sink: StructuredTelemetrySink, fields: ${fieldsIface}): TelemetryDisposableScope;`);
    }

    const maskFor = (f: ParsedLogField): string => {
      if (f.piiKind === "email") return `__maskEmail(fields.${f.name})`;
      if (f.piiKind === "phone") return `__maskPhone(fields.${f.name})`;
      if (f.piiKind === "secret") return "\"[REDACTED]\"";
      return `fields.${f.name}`;
    };
    const msgExpr = parsed.parts.length === 0
      ? "\"\""
      : parsed.parts
          .map((p) => (p.kind === "lit" ? JSON.stringify(p.val) : `String(${maskFor(parsed.fields.find((x) => x.name === p.val)!)})`))
          .join(" + ");
    const fieldsObjExpr = parsed.fields.length === 0
      ? "Object.freeze({})"
      : `Object.freeze({ ${parsed.fields.map((f) => `${f.name}: ${maskFor(f)}`).join(", ")} })`;
    const sigArgs = parsed.fields.length === 0 ? "sink" : "sink, fields";
    const nsLit = JSON.stringify(ns);
    const nameLit = JSON.stringify(ev.name);
    const lvlLit = JSON.stringify(level);
    const tmplLit = JSON.stringify(ev.message);

    jsLines.push(`export const ${metaName} = Object.freeze({ namespace: ${nsLit}, eventId: ${String(ev.eventId)}, eventName: ${nameLit}, level: ${lvlLit}, template: ${tmplLit} });`);
    jsLines.push(`export const ${ev.name} = ${metaName};`);
    jsLines.push(
      `export function ${fnName}(${sigArgs}) {\n` +
      `  if (typeof sink.isLevelEnabled === "function" && !sink.isLevelEnabled(${lvlLit})) return;\n` +
      `  const safeFields = ${fieldsObjExpr};\n` +
      `  sink.emit(Object.freeze({ namespace: ${nsLit}, eventId: ${String(ev.eventId)}, eventName: ${nameLit}, level: ${lvlLit}, message: ${msgExpr}, template: ${tmplLit}, fields: safeFields }));\n` +
      `}`,
    );
    jsLines.push(
      `export function ${scopeFnName}(${sigArgs}) {\n` +
      `  const startedAtMs = Date.now();\n` +
      `  const safeFields = ${fieldsObjExpr};\n` +
      `  let ended = false;\n` +
      `  const finish = () => {\n` +
      `    if (ended) return 0;\n` +
      `    ended = true;\n` +
      `    const durationMs = Math.max(0, Date.now() - startedAtMs);\n` +
      `    if (typeof sink.isLevelEnabled !== "function" || sink.isLevelEnabled(${lvlLit})) {\n` +
      `      sink.emit(Object.freeze({ namespace: ${nsLit}, eventId: ${String(ev.eventId)}, eventName: ${nameLit}, level: ${lvlLit}, message: (${msgExpr}) + " (" + String(durationMs) + "ms)", template: ${tmplLit}, fields: Object.freeze({ ...safeFields, durationMs }) }));\n` +
      `    }\n` +
      `    return durationMs;\n` +
      `  };\n` +
      `  return Object.freeze({\n` +
      `    eventId: ${String(ev.eventId)},\n` +
      `    startedAtMs,\n` +
      `    end: finish,\n` +
      `    [__SYM_DISPOSE]: () => { finish(); },\n` +
      `    [__SYM_ASYNC_DISPOSE]: async () => { finish(); },\n` +
      `  });\n` +
      `}`,
    );
  }

  const virtualTypeScript = `${tsLines.join("\n")}\n`;
  const runtimeJavaScript = `${jsLines.join("\n")}\n`;
  return {
    virtualTypeScript,
    runtimeJavaScript,
    mappings: buildVerbatimSpanMap(virtualTypeScript, rawSource, verbatimPairs, positionEncoding),
    diagnostics,
  };
}

export type LinqCatalogLike = Pick<DataCatalogDocument, "enums" | "models">;

export function buildLinqCatalogRequest(
  catalog: LinqCatalogLike | undefined,
  catalogError: string | undefined,
  positionEncoding: ContentMapperPositionEncoding,
): RustLinqCompileRequest {
  return {
    positionEncoding,
    ...(catalogError !== undefined ? { catalogError } : {}),
    enums: (catalog?.enums ?? []).map((e) => ({
      name: e.name,
      values: e.values.map((v) => v.value),
    })),
    models: (catalog?.models ?? [])
      .filter((m) => !m.ignored)
      .map((m) => ({
        name: m.name,
        schema: m.schema,
        table: m.table,
        fields: m.fields.map((f) => ({
          name: f.name,
          column: f.column,
          kind: f.kind,
          typeName: f.typeName,
          array: Boolean(f.array),
          optional: Boolean(f.optional),
          ignored: Boolean(f.ignored),
        })),
      })),
  };
}

function zmodelScalarTs(t: string): string {
  if (t === "String" || t === "Decimal" || t === "DateTime") return "string";
  if (t === "Int" || t === "Float") return "number";
  if (t === "BigInt") return "bigint";
  if (t === "Boolean") return "boolean";
  if (t === "Bytes") return "Uint8Array";
  return "unknown";
}

/**
 * Compiles a `.linq` EF Core-style query module into paired virtual TypeScript declarations,
 * zero-eval runtime JavaScript, verbatim `SpanMapSegment` mappings, and compiled PostgreSQL SQL.
 * Uses the native Rust Oxc `linq_sql` compiler on the hot path and falls back to `ts.createSourceFile`
 * when `SUPACLOUD_DISABLE_RUST_AST=1`.
 */
export async function compileLinqMappedModule(input: {
  readonly fileName: string;
  readonly content: string;
  readonly catalog?: LinqCatalogLike;
  readonly catalogError?: string;
  readonly positionEncoding: ContentMapperPositionEncoding;
}): Promise<RustCompiledContentMapDto & { readonly spanSegments: readonly SpanMapSegment[] }> {
  const req = buildLinqCatalogRequest(input.catalog, input.catalogError, input.positionEncoding);
  const rustOut = compileLinqWithRustSync(input.fileName, input.content, req);
  if (rustOut !== null) {
    return {
      ...rustOut,
      spanSegments: toSpanMapSegments(rustOut.mappings),
    };
  }

  // Deterministic JS fallback when SUPACLOUD_DISABLE_RUST_AST=1
  const diags: ContentMapperDiagnostic[] = [];
  if (input.catalogError) {
    diags.push(makeDiag(input.content, 0, Math.min(input.content.length, 24), 4100, input.catalogError, input.positionEncoding));
  }
  const sf = await ts.createSourceFile(input.fileName, input.content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const stmt = sf.statements.find((s) => !ts.isEmptyStatement(s));
  let rootExpr: ts.Expression | undefined;
  if (stmt && ts.isExpressionStatement(stmt)) rootExpr = stmt.expression;
  else if (stmt && ts.isExportAssignment(stmt)) rootExpr = stmt.expression;

  if (!rootExpr || !input.catalog) {
    if (diags.length === 0) {
      diags.push(makeDiag(input.content, 0, 16, 4104, "Expected fluent `from(\"Model\")` query expression in `.linq` module.", input.positionEncoding));
    }
    return {
      kind: "linq",
      virtualTypeScript: "export {};\n",
      runtimeJavaScript: "export {};\n",
      mappings: [],
      spanSegments: [],
      diagnostics: diags,
    };
  }

  const stages: Array<{ method: string; args: readonly ts.Expression[]; pos: number }> = [];
  let cur: ts.Expression = rootExpr;
  let fromCall: ts.CallExpression | undefined;
  while (ts.isCallExpression(cur)) {
    if (ts.isIdentifier(cur.expression) && cur.expression.text === "from") {
      fromCall = cur;
      break;
    }
    if (ts.isPropertyAccessExpression(cur.expression)) {
      stages.unshift({ method: cur.expression.name.text, args: cur.arguments, pos: cur.expression.name.getStart(sf) });
      cur = cur.expression.expression;
    } else {
      break;
    }
  }

  const fromArg = fromCall?.arguments[0];
  const baseName = fromArg && ts.isStringLiteral(fromArg) ? fromArg.text : "";
  const baseModel = input.catalog.models.find((m) => !m.ignored && (m.name === baseName || m.table === baseName));
  if (!baseModel) {
    diags.push(makeDiag(input.content, fromArg?.getStart(sf) ?? 0, 12, 4102, `LINQ from("${baseName}") references unknown model.`, input.positionEncoding));
    return { kind: "linq", virtualTypeScript: "export {};\n", runtimeJavaScript: "export {};\n", mappings: [], spanSegments: [], diagnostics: diags };
  }

  const lineOfPos = (pos: number): number => sf.getLineAndCharacterOfPosition(pos).line + 1;
  interface JsAccessAcc {
    declLine: number;
    predicateLine?: number;
    sortLine?: number;
    joinLine?: number;
    readonly isJoined: boolean;
    readonly joinEqColumns: string[];
    readonly whereEqColumns: string[];
    readonly whereRangeColumns: string[];
    readonly orderByColumns: RustLinqOrderByColumnDto[];
  }
  const bound = [{ model: baseModel, alias: "t0", left: false }];
  const accessAccs: JsAccessAcc[] = [{
    declLine: lineOfPos(fromCall?.getStart(sf) ?? 0),
    isJoined: false,
    joinEqColumns: [],
    whereEqColumns: [],
    whereRangeColumns: [],
    orderByColumns: [],
  }];
  const joins: string[] = [];
  const wheres: string[] = [];
  const orders: string[] = [];
  let limitSql: string | undefined;
  const params = new Map<string, { tsType: string; origStart: number }>();
  const paramOrder: string[] = [];
  const cols: Array<{ alias: string; sql: string; tsType: string; origStart?: number }> = [];
  let hasSelect = false;

  const fieldTs = (f: DataCatalogDocument["models"][number]["fields"][number], left: boolean): string => {
    let base = f.kind === "enum"
      ? (input.catalog!.enums.find((e) => e.name === f.typeName)?.values.map((v) => JSON.stringify(v.value)).join(" | ") ?? "string")
      : zmodelScalarTs(f.typeName);
    if (f.array) base = `readonly (${base})[]`;
    return f.optional || left ? `${base} | null` : base;
  };

  const regParam = (name: string, origStart: number, hint?: string): number => {
    if (!params.has(name)) {
      paramOrder.push(name);
      params.set(name, { tsType: hint ?? "string | number | boolean | null", origStart });
    } else if (hint && params.get(name)?.tsType === "string | number | boolean | null") {
      params.set(name, { tsType: hint, origStart: params.get(name)!.origStart });
    }
    return paramOrder.indexOf(name) + 1;
  };

  const trExpr = (ex: ts.Expression, tblMap: Map<string, number>, pIdent: string | undefined, hint?: string): string => {
    while (ts.isParenthesizedExpression(ex)) ex = ex.expression;
    if (ts.isPropertyAccessExpression(ex) && ts.isIdentifier(ex.expression)) {
      if (pIdent && ex.expression.text === pIdent) {
        return `$${String(regParam(ex.name.text, ex.name.getStart(sf), hint))}`;
      }
      const ti = tblMap.get(ex.expression.text);
      if (ti !== undefined) {
        const b = bound[ti]!;
        const f = b.model.fields.find((x) => !x.ignored && x.kind !== "relation" && (x.name === ex.name.text || x.column === ex.name.text));
        if (!f) {
          diags.push(makeDiag(input.content, ex.name.getStart(sf), ex.name.text.length, 4103, `Unknown property "${ex.name.text}" on ${b.model.name}.`, input.positionEncoding));
          return "NULL";
        }
        return `"${b.alias}"."${f.column}"`;
      }
    }
    if (ex.kind === ts.SyntaxKind.NullKeyword) return "NULL";
    if (ex.kind === ts.SyntaxKind.TrueKeyword) return "TRUE";
    if (ex.kind === ts.SyntaxKind.FalseKeyword) return "FALSE";
    if (ts.isNumericLiteral(ex)) return ex.text;
    if (ts.isStringLiteral(ex)) return `'${ex.text.replaceAll("'", "''")}'`;
    if (ts.isBinaryExpression(ex)) {
      const op = ex.operatorToken.kind;
      if (op === ts.SyntaxKind.AmpersandAmpersandToken) return `(${trExpr(ex.left, tblMap, pIdent)} AND ${trExpr(ex.right, tblMap, pIdent)})`;
      if (op === ts.SyntaxKind.BarBarToken) return `(${trExpr(ex.left, tblMap, pIdent)} OR ${trExpr(ex.right, tblMap, pIdent)})`;
      if (ex.right.kind === ts.SyntaxKind.NullKeyword || ex.left.kind === ts.SyntaxKind.NullKeyword) {
        const target = ex.right.kind === ts.SyntaxKind.NullKeyword ? ex.left : ex.right;
        const isEq = op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.EqualsEqualsToken;
        return `(${trExpr(target, tblMap, pIdent)} IS ${isEq ? "" : "NOT "}NULL)`;
      }
      const peekHint = (side: ts.Expression): string | undefined => {
        if (ts.isPropertyAccessExpression(side) && ts.isIdentifier(side.expression)) {
          const ti = tblMap.get(side.expression.text);
          const f = ti !== undefined ? bound[ti]!.model.fields.find((x) => x.name === side.name.text || x.column === side.name.text) : undefined;
          if (f) return fieldTs(f, false);
        }
        return undefined;
      };
      const lSql = trExpr(ex.left, tblMap, pIdent, peekHint(ex.right));
      const rSql = trExpr(ex.right, tblMap, pIdent, peekHint(ex.left));
      const sqlOp = op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.EqualsEqualsToken ? "="
        : op === ts.SyntaxKind.ExclamationEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsToken ? "<>"
        : op === ts.SyntaxKind.GreaterThanEqualsToken ? ">="
        : op === ts.SyntaxKind.LessThanEqualsToken ? "<="
        : op === ts.SyntaxKind.GreaterThanToken ? ">"
        : "<";
      return `(${lSql} ${sqlOp} ${rSql})`;
    }
    if (ts.isCallExpression(ex) && ts.isPropertyAccessExpression(ex.expression) && ex.expression.name.text === "startsWith") {
      const colSql = trExpr(ex.expression.expression, tblMap, pIdent);
      const argSql = ex.arguments[0] ? trExpr(ex.arguments[0], tblMap, pIdent, "string") : "''";
      return `(${colSql} LIKE (${argSql} || '%'))`;
    }
    return "NULL";
  };

  const resolveTblField = (ex: ts.Expression, tm: Map<string, number>): { ti: number; col: string; array: boolean; line: number } | undefined => {
    while (ts.isParenthesizedExpression(ex)) ex = ex.expression;
    if (!ts.isPropertyAccessExpression(ex) || !ts.isIdentifier(ex.expression)) return undefined;
    const ti = tm.get(ex.expression.text);
    if (ti === undefined) return undefined;
    const f = bound[ti]!.model.fields.find((x) => !x.ignored && x.kind !== "relation" && (x.name === ex.name.text || x.column === ex.name.text));
    if (!f) return undefined;
    return { ti, col: f.column, array: Boolean(f.array), line: lineOfPos(ex.getStart(sf)) };
  };
  const isValueOp = (ex: ts.Expression, pId: string | undefined): boolean => {
    while (ts.isParenthesizedExpression(ex)) ex = ex.expression;
    if (pId && ts.isPropertyAccessExpression(ex) && ts.isIdentifier(ex.expression) && ex.expression.text === pId) return true;
    if (ts.isStringLiteral(ex) || ts.isNumericLiteral(ex) || ts.isNoSubstitutionTemplateLiteral(ex)) return true;
    if (ex.kind === ts.SyntaxKind.TrueKeyword || ex.kind === ts.SyntaxKind.FalseKeyword) return true;
    return ts.isPrefixUnaryExpression(ex) && ex.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(ex.operand);
  };
  const pushUnique = (arr: string[], val: string) => { if (!arr.includes(val)) arr.push(val); };
  const collectAccess = (ex: ts.Expression, tm: Map<string, number>, pId: string | undefined, joinIdx?: number): void => {
    while (ts.isParenthesizedExpression(ex)) ex = ex.expression;
    if (ts.isBinaryExpression(ex)) {
      const op = ex.operatorToken.kind;
      if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
        collectAccess(ex.left, tm, pId, joinIdx);
        collectAccess(ex.right, tm, pId, joinIdx);
        return;
      }
      if (ex.left.kind === ts.SyntaxKind.NullKeyword || ex.right.kind === ts.SyntaxKind.NullKeyword) return;
      const lc = resolveTblField(ex.left, tm);
      const rc = resolveTblField(ex.right, tm);
      if (op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.EqualsEqualsToken) {
        if (joinIdx !== undefined) {
          if (lc && lc.ti === joinIdx && !lc.array && rc?.ti !== joinIdx) {
            accessAccs[joinIdx]!.joinLine ??= lc.line;
            pushUnique(accessAccs[joinIdx]!.joinEqColumns, lc.col);
          } else if (rc && rc.ti === joinIdx && !rc.array && lc?.ti !== joinIdx) {
            accessAccs[joinIdx]!.joinLine ??= rc.line;
            pushUnique(accessAccs[joinIdx]!.joinEqColumns, rc.col);
          }
        } else if (lc && !lc.array && isValueOp(ex.right, pId)) {
          accessAccs[lc.ti]!.predicateLine ??= lc.line;
          pushUnique(accessAccs[lc.ti]!.whereEqColumns, lc.col);
        } else if (rc && !rc.array && isValueOp(ex.left, pId)) {
          accessAccs[rc.ti]!.predicateLine ??= rc.line;
          pushUnique(accessAccs[rc.ti]!.whereEqColumns, rc.col);
        } else if (lc && rc && lc.ti !== rc.ti) {
          const target = rc.ti > lc.ti ? rc : lc;
          if (!target.array) {
            accessAccs[target.ti]!.joinLine ??= target.line;
            pushUnique(accessAccs[target.ti]!.joinEqColumns, target.col);
          }
        }
      } else if (
        joinIdx === undefined
        && (op === ts.SyntaxKind.LessThanToken || op === ts.SyntaxKind.LessThanEqualsToken
          || op === ts.SyntaxKind.GreaterThanToken || op === ts.SyntaxKind.GreaterThanEqualsToken)
      ) {
        if (lc && !lc.array && isValueOp(ex.right, pId)) {
          accessAccs[lc.ti]!.predicateLine ??= lc.line;
          pushUnique(accessAccs[lc.ti]!.whereRangeColumns, lc.col);
        } else if (rc && !rc.array && isValueOp(ex.left, pId)) {
          accessAccs[rc.ti]!.predicateLine ??= rc.line;
          pushUnique(accessAccs[rc.ti]!.whereRangeColumns, rc.col);
        }
      }
      return;
    }
    if (joinIdx === undefined && ts.isCallExpression(ex) && ts.isPropertyAccessExpression(ex.expression)) {
      if (ex.expression.name.text === "startsWith") {
        const tc = resolveTblField(ex.expression.expression, tm);
        if (tc && !tc.array) {
          accessAccs[tc.ti]!.predicateLine ??= tc.line;
          pushUnique(accessAccs[tc.ti]!.whereRangeColumns, tc.col);
        }
      } else if (ex.expression.name.text === "includes" && ex.arguments[0]) {
        const tc = resolveTblField(ex.arguments[0], tm);
        const recv = ex.expression.expression;
        const isParamArr = Boolean(pId && ts.isPropertyAccessExpression(recv) && ts.isIdentifier(recv.expression) && recv.expression.text === pId);
        if (tc && !tc.array && (isParamArr || ts.isArrayLiteralExpression(recv))) {
          accessAccs[tc.ti]!.predicateLine ??= tc.line;
          pushUnique(accessAccs[tc.ti]!.whereEqColumns, tc.col);
        }
      }
    }
  };

  for (const st of stages) {
    if (["delete", "update", "insert"].includes(st.method)) {
      diags.push(makeDiag(input.content, st.pos, st.method.length, 4105, `Mutating .${st.method}() forbidden in .linq.`, input.positionEncoding));
    } else if (st.method === "leftJoin" || st.method === "join" || st.method === "innerJoin") {
      const isLeft = st.method === "leftJoin";
      const mName = st.args[0] && ts.isStringLiteral(st.args[0]) ? st.args[0].text : "";
      const jm = input.catalog.models.find((m) => !m.ignored && (m.name === mName || m.table === mName));
      if (!jm) {
        diags.push(makeDiag(input.content, st.pos, st.method.length, 4102, `Unknown join model "${mName}".`, input.positionEncoding));
        continue;
      }
      const joinedIdx = bound.length;
      const alias = `t${String(joinedIdx)}`;
      bound.push({ model: jm, alias, left: isLeft });
      accessAccs.push({
        declLine: lineOfPos(st.pos),
        isJoined: true,
        joinEqColumns: [],
        whereEqColumns: [],
        whereRangeColumns: [],
        orderByColumns: [],
      });
      const fn = st.args[1];
      if (fn && ts.isArrowFunction(fn) && !ts.isBlock(fn.body)) {
        const tm = new Map<string, number>();
        fn.parameters.forEach((p, idx) => { if (ts.isIdentifier(p.name) && idx < bound.length) tm.set(p.name.text, idx); });
        collectAccess(fn.body, tm, undefined, joinedIdx);
        joins.push(`${isLeft ? "LEFT JOIN" : "INNER JOIN"} "${jm.schema}"."${jm.table}" AS "${alias}" ON ${trExpr(fn.body, tm, undefined)}`);
      }
    } else if (st.method === "where") {
      const fn = st.args[0];
      if (fn && ts.isArrowFunction(fn) && !ts.isBlock(fn.body)) {
        const tm = new Map<string, number>();
        const tArity = Math.min(bound.length, fn.parameters.length > bound.length ? bound.length : fn.parameters.length);
        fn.parameters.slice(0, tArity).forEach((p, idx) => { if (ts.isIdentifier(p.name)) tm.set(p.name.text, idx); });
        const pNode = fn.parameters[bound.length];
        const pId = pNode && ts.isIdentifier(pNode.name) ? pNode.name.text : undefined;
        collectAccess(fn.body, tm, pId);
        wheres.push(trExpr(fn.body, tm, pId));
      }
    } else if (st.method === "orderBy" || st.method === "orderByDesc" || st.method === "thenBy" || st.method === "thenByDesc") {
      const fn = st.args[0];
      if (fn && ts.isArrowFunction(fn) && !ts.isBlock(fn.body)) {
        const tm = new Map<string, number>();
        fn.parameters.forEach((p, idx) => { if (ts.isIdentifier(p.name) && idx < bound.length) tm.set(p.name.text, idx); });
        const dir = st.method === "orderByDesc" || st.method === "thenByDesc" || (st.args[1] && ts.isStringLiteral(st.args[1]) && st.args[1].text.toLowerCase() === "desc") ? "DESC" : "ASC";
        const tc = resolveTblField(fn.body, tm);
        if (tc && !tc.array && !accessAccs[tc.ti]!.orderByColumns.some((o) => o.column === tc.col)) {
          const stLine = lineOfPos(st.pos);
          accessAccs[tc.ti]!.sortLine ??= stLine;
          accessAccs[tc.ti]!.orderByColumns.push({ column: tc.col, direction: dir, line: stLine });
        }
        orders.push(`${trExpr(fn.body, tm, undefined)} ${dir}`);
      }
    } else if ((st.method === "limit" || st.method === "take") && st.args[0] && ts.isNumericLiteral(st.args[0])) {
      limitSql = st.args[0].text;
    } else if (st.method === "select") {
      hasSelect = true;
      const fn = st.args[0];
      if (fn && ts.isArrowFunction(fn)) {
        let body: ts.Expression | undefined = ts.isBlock(fn.body) ? undefined : fn.body;
        while (body && ts.isParenthesizedExpression(body)) body = body.expression;
        const tm = new Map<string, number>();
        fn.parameters.forEach((p, idx) => { if (ts.isIdentifier(p.name) && idx < bound.length) tm.set(p.name.text, idx); });
        if (body && ts.isObjectLiteralExpression(body)) {
          for (const prop of body.properties) {
            if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name)) {
              const outAlias = prop.name.text;
              let colTs = "unknown";
              if (ts.isPropertyAccessExpression(prop.initializer) && ts.isIdentifier(prop.initializer.expression)) {
                const ti = tm.get(prop.initializer.expression.text);
                const initFieldName = prop.initializer.name.text;
                if (ti !== undefined) {
                  const b = bound[ti]!;
                  const f = b.model.fields.find((x) => !x.ignored && x.kind !== "relation" && (x.name === initFieldName || x.column === initFieldName));
                  if (f) colTs = fieldTs(f, b.left);
                }
              }
              cols.push({
                alias: outAlias,
                sql: `${trExpr(prop.initializer, tm, undefined)} AS "${outAlias}"`,
                tsType: colTs,
                origStart: prop.name.getStart(sf),
              });
            }
          }
        }
      }
    }
  }

  if (!hasSelect) {
    for (const f of baseModel.fields) {
      if (!f.ignored && f.kind !== "relation") {
        cols.push({ alias: f.name, sql: `"t0"."${f.column}" AS "${f.name}"`, tsType: fieldTs(f, false) });
      }
    }
  }

  const sqlParts = [
    `SELECT ${cols.map((c) => c.sql).join(", ") || "1"}`,
    `FROM "${baseModel.schema}"."${baseModel.table}" AS "t0"`,
    ...joins,
    ...(wheres.length > 0 ? [`WHERE ${wheres.join(" AND ")}`] : []),
    ...(orders.length > 0 ? [`ORDER BY ${orders.join(", ")}`] : []),
    ...(limitSql ? [`LIMIT ${limitSql}`] : []),
  ];
  const compiledSql = sqlParts.join("\n");
  const normalizedSql = normalizeSqlForPrepareHash(compiledSql);
  const sha256 = hashSqlQuery(compiledSql);

  const tsLines = [
    "// GENERATED IN-MEMORY BY @supacloud/compiler (.linq fallback)",
    "export interface SupaCloudMappedReadSqlQuery<TParams, TRow> {",
    "  readonly kind: \"supacloud.sql.read\";",
    "  readonly sourceLanguage: \"linq\";",
    "  readonly sql: string;",
    "  readonly normalizedSql: string;",
    "  readonly sha256: string;",
    "  readonly paramNames: readonly string[];",
    "  readonly columns: readonly string[];",
    "  readonly __paramsType?: TParams;",
    "  readonly __rowType?: TRow;",
    "}",
  ];
  let cursor = tsLines.join("\n").length + 1;
  const addLine = (l: string): number => {
    const s = cursor;
    tsLines.push(l);
    cursor += l.length + 1;
    return s;
  };
  const pairs: Array<{ vStart: number; oStart: number; len: number }> = [];
  if (paramOrder.length === 0) {
    addLine("export type SqlParams = Readonly<Record<string, never>>;");
  } else {
    addLine("export interface SqlParams {");
    for (const pn of paramOrder) {
      const pm = params.get(pn)!;
      const ls = addLine(`  readonly ${pn}: ${pm.tsType};`);
      pairs.push({ vStart: ls + "  readonly ".length, oStart: pm.origStart, len: pn.length });
    }
    addLine("}");
  }
  addLine("export type LinqParams = SqlParams;");
  addLine("export interface SqlRow {");
  for (const c of cols) {
    const ls = addLine(`  readonly ${c.alias}: ${c.tsType};`);
    if (c.origStart !== undefined) pairs.push({ vStart: ls + "  readonly ".length, oStart: c.origStart, len: c.alias.length });
  }
  addLine("}");
  addLine("export type LinqRow = SqlRow;");

  const payload = JSON.stringify({
    kind: "supacloud.sql.read",
    sourceLanguage: "linq",
    sql: compiledSql,
    normalizedSql,
    sha256,
    paramNames: paramOrder,
    columns: cols.map((c) => c.alias),
  });
  addLine(`export const query: SupaCloudMappedReadSqlQuery<SqlParams, SqlRow> = Object.freeze(${payload});`);
  addLine("export default query;");
  const virtualTypeScript = `${tsLines.join("\n")}\n`;
  const runtimeJavaScript = `// GENERATED BY @supacloud/compiler CONTENT LOADER (.linq)\nexport const query = Object.freeze(${payload});\nexport default query;\n`;
  const spanSegments = buildVerbatimSpanMap(virtualTypeScript, input.content, pairs, input.positionEncoding);
  const hasLimit = limitSql !== undefined;
  const queryAccessPlan: RustLinqTableAccessPathDto[] = bound.map((b, idx) => {
    const acc = accessAccs[idx]!;
    return {
      modelName: b.model.name,
      schema: b.model.schema,
      table: b.model.table,
      sqlAlias: b.alias,
      isJoined: acc.isJoined,
      joinEqColumns: acc.joinEqColumns,
      whereEqColumns: acc.whereEqColumns,
      whereRangeColumns: acc.whereRangeColumns,
      orderByColumns: acc.orderByColumns,
      hasLimit,
      line: acc.predicateLine ?? acc.sortLine ?? acc.joinLine ?? acc.declLine,
    };
  });
  return {
    kind: "linq",
    virtualTypeScript,
    runtimeJavaScript,
    mappings: spanSegments.map((s) => [s[0], s[1], s[2], s[3], s[4]]),
    spanSegments,
    diagnostics: diags,
    compiledSql,
    sha256,
    queryAccessPlan,
  };
}
