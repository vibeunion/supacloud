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
import {
  emitStructuredMetricsJsFallback,
  isHighCardinalityMetricTagKey,
  type StructuredMetricEnumLiteral,
  type StructuredMetricInstrumentSpec,
  type StructuredMetricSample,
  type StructuredMetricSink,
  type StructuredMetricTagDetailSpec,
  type StructuredMetricTagEntry,
  type TelemetryMetricKind,
} from "./structured-metrics-aot";
export {
  isHighCardinalityMetricTagKey,
  type StructuredMetricEnumLiteral,
  type StructuredMetricInstrumentSpec,
  type StructuredMetricSample,
  type StructuredMetricSink,
  type StructuredMetricTagDetailSpec,
  type StructuredMetricTagEntry,
  type TelemetryMetricKind,
};

export type TelemetryLogLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";

export type StructuredLogFieldTypeHint =
  | "string"
  | "uuid"
  | "int"
  | "float"
  | "number"
  | "bool"
  | "boolean"
  | "bigint"
  | "email"
  | "phone"
  | "secret"
  | "pii"
  | "deny";

export interface StructuredLogPropertyFieldSpec {
  readonly type?: StructuredLogFieldTypeHint;
  readonly pii?: "email" | "phone" | "secret" | boolean;
  readonly deny?: boolean;
  readonly optional?: boolean;
  readonly fields?: Readonly<Record<string, StructuredLogFieldTypeHint | StructuredLogPropertyFieldSpec>>;
}

export interface StructuredLogPropertiesSpec {
  readonly prefix?: string;
  readonly transitive?: boolean;
  readonly skipNullProperties?: boolean;
  readonly fields: Readonly<Record<string, StructuredLogFieldTypeHint | StructuredLogPropertyFieldSpec>>;
}

export interface StructuredLogEventSpec {
  readonly name: string;
  readonly eventId: number;
  readonly level?: TelemetryLogLevel;
  readonly message: string;
  readonly piiFields?: readonly string[];
  readonly logProperties?: Readonly<Record<string, StructuredLogPropertiesSpec>>;
}

export interface StructuredLogManifest {
  readonly namespace?: string;
  readonly events?: readonly StructuredLogEventSpec[];
  readonly metrics?: readonly StructuredMetricInstrumentSpec[];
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
    || lower === "ssn"
    || lower.endsWith("_ssn")
    || lower.endsWith("ssn")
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
  if (hint === "deny") return "unknown";
  return null;
}

interface ParsedLogField {
  readonly name: string;
  readonly tsType: string;
  readonly piiKind?: "email" | "phone" | "secret";
}

interface FlattenedLogPropertyLeaf {
  readonly flatKey: string;
  readonly accessExpr: string;
  readonly optionalChain: boolean;
  readonly skipNull: boolean;
  readonly piiKind?: "email" | "phone" | "secret";
}

function compileLogPropertiesGroupJs(
  paramName: string,
  spec: StructuredLogPropertiesSpec,
  explicitPii: ReadonlySet<string>,
): {
  readonly tsTypeText: string;
  readonly leaves: readonly FlattenedLogPropertyLeaf[];
  readonly error?: string;
} {
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(paramName)) {
    return { tsTypeText: "never", leaves: [], error: `Invalid [LogProperties] parameter identifier "${paramName}".` };
  }
  const transitive = spec.transitive !== false;
  const skipNull = spec.skipNullProperties === true;
  const rootPrefix = (spec.prefix !== undefined ? spec.prefix : paramName).trim();
  const leaves: FlattenedLogPropertyLeaf[] = [];

  const visitMap = (
    fieldsMap: Readonly<Record<string, StructuredLogFieldTypeHint | StructuredLogPropertyFieldSpec>>,
    accessChain: string,
    keyChain: string,
    hasOptionalAncestor: boolean,
    depth: number,
  ): { readonly tsType: string; readonly err?: string } => {
    if (depth > 6) {
      return { tsType: "never", err: `[LogProperties] nesting depth exceeds maximum of 6 on "${paramName}".` };
    }
    const propEntries: string[] = [];
    const sortedEntries = Object.entries(fieldsMap).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    for (const [subKey, rawDef] of sortedEntries) {
      if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(subKey)) {
        return { tsType: "never", err: `Invalid [LogProperties] field identifier "${subKey}" in "${paramName}".` };
      }
      const def: StructuredLogPropertyFieldSpec = typeof rawDef === "string" ? { type: rawDef } : rawDef;
      const isDenied = def.deny === true || def.type === "deny";
      const isOpt = def.optional === true;
      const nextKeyChain = keyChain ? `${keyChain}.${subKey}` : subKey;
      const nextAccess = isOpt || hasOptionalAncestor ? `${accessChain}?.${subKey}` : `${accessChain}.${subKey}`;

      if (def.fields && Object.keys(def.fields).length > 0) {
        if (!transitive || isDenied) {
          propEntries.push(`readonly ${subKey}?: unknown`);
          continue;
        }
        const nested = visitMap(def.fields, nextAccess, nextKeyChain, hasOptionalAncestor || isOpt, depth + 1);
        if (nested.err) return nested;
        propEntries.push(`readonly ${subKey}${isOpt ? "?" : ""}: ${nested.tsType}`);
        continue;
      }

      if (isDenied) {
        propEntries.push(`readonly ${subKey}?: unknown`);
        continue;
      }

      const leafTs = hintToTsType(def.type);
      if (!leafTs) {
        return {
          tsType: "never",
          err: `Unsupported [LogProperties] type hint "${String(def.type)}" on "${paramName}.${nextKeyChain}".`,
        };
      }
      propEntries.push(`readonly ${subKey}${isOpt ? "?" : ""}: ${leafTs}`);

      const flatKey = rootPrefix ? `${rootPrefix}.${nextKeyChain}` : nextKeyChain;
      let piiKind: "email" | "phone" | "secret" | undefined;
      if (def.pii === "email" || def.type === "email") piiKind = "email";
      else if (def.pii === "phone" || def.type === "phone") piiKind = "phone";
      else if (def.pii === "secret" || def.pii === true || def.type === "secret" || def.type === "pii") {
        piiKind = inferAutoPii(subKey, def.type) ?? "secret";
      } else if (explicitPii.has(nextKeyChain) || explicitPii.has(subKey) || explicitPii.has(flatKey)) {
        piiKind = inferAutoPii(subKey, def.type) ?? "secret";
      } else {
        piiKind = inferAutoPii(subKey, def.type);
      }

      leaves.push({
        flatKey,
        accessExpr: nextAccess,
        optionalChain: hasOptionalAncestor || isOpt,
        skipNull,
        ...(piiKind ? { piiKind } : {}),
      });
    }
    return {
      tsType: propEntries.length === 0 ? "Readonly<Record<string, never>>" : `{ ${propEntries.join("; ")} }`,
    };
  };

  const built = visitMap(spec.fields ?? {}, `fields.${paramName}`, "", false, 0);
  if (built.err) {
    return { tsTypeText: "never", leaves: [], error: built.err };
  }
  return { tsTypeText: built.tsType, leaves };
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
      if (rawHint === "deny") {
        return { parts: [], fields: [], error: `@deny placeholder "{${rawToken}}" cannot be interpolated in [LoggerMessage] template.` };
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
    if (
      !manifest
      || typeof manifest !== "object"
      || (!Array.isArray(manifest.events) && !Array.isArray(manifest.metrics))
    ) {
      throw new Error('Expected JSON object with an "events" and/or "metrics" array.');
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
    "function __maskEmail(v) { if (v == null) return v; const s = String(v); const at = s.indexOf(\"@\"); return at <= 1 ? \"***\" : s[0] + \"***\" + s.slice(at); }",
    "function __maskPhone(v) { if (v == null) return v; const s = String(v); return s.length <= 4 ? \"****\" : s.slice(0, 3) + \"****\" + s.slice(-2); }",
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

  for (const ev of manifest.events ?? []) {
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
    const explicitPii = new Set<string>(ev.piiFields ?? []);
    const parsed = parseLogMessageTemplateJs(ev.message, explicitPii);
    if (parsed.error) {
      diagnostics.push(makeDiag(rawSource, 0, 16, 4262, parsed.error, positionEncoding));
      continue;
    }

    const logPropParams: Array<{ readonly name: string; readonly tsType: string }> = [];
    const flattenedPropLeaves: FlattenedLogPropertyLeaf[] = [];
    let logPropError = false;
    if (ev.logProperties) {
      const templateFieldNames = new Set(parsed.fields.map((f) => f.name));
      const sortedProps = (Object.entries(ev.logProperties) as Array<[string, StructuredLogPropertiesSpec]>)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      for (const [propParam, propSpec] of sortedProps) {
        if (templateFieldNames.has(propParam)) {
          diagnostics.push(
            makeDiag(
              rawSource,
              0,
              16,
              4263,
              `[LogProperties] complex parameter "${propParam}" on "${ev.name}" cannot be interpolated directly in message template "${ev.message}" (LOGGEN035); expand its fields via logProperties structured context instead.`,
              positionEncoding,
            ),
          );
          logPropError = true;
          break;
        }
        const compiledGroup = compileLogPropertiesGroupJs(propParam, propSpec, explicitPii);
        if (compiledGroup.error) {
          diagnostics.push(makeDiag(rawSource, 0, 16, 4262, compiledGroup.error, positionEncoding));
          logPropError = true;
          break;
        }
        logPropParams.push({ name: propParam, tsType: compiledGroup.tsTypeText });
        flattenedPropLeaves.push(...compiledGroup.leaves);
      }
    }
    if (logPropError) continue;

    const pascal = pascalCase(ev.name);
    const fieldsIface = `${pascal}Fields`;
    const fnName = `log${pascal}`;
    const scopeFnName = `start${pascal}Scope`;
    const metaName = `${ev.name.toUpperCase()}_EVENT`;
    const hasAnyInputFields = parsed.fields.length > 0 || logPropParams.length > 0;

    if (!hasAnyInputFields) {
      appendTs(`export type ${fieldsIface} = Readonly<Record<string, never>>;`);
    } else {
      appendTs(`export interface ${fieldsIface} {`);
      for (const f of parsed.fields) appendTs(`  readonly ${f.name}: ${f.tsType};`);
      for (const lp of logPropParams) appendTs(`  readonly ${lp.name}: ${lp.tsType};`);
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

    if (!hasAnyInputFields) {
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
    const maskForLeaf = (leaf: FlattenedLogPropertyLeaf): string => {
      if (leaf.piiKind === "email") return `__maskEmail(${leaf.accessExpr})`;
      if (leaf.piiKind === "phone") return `__maskPhone(${leaf.accessExpr})`;
      if (leaf.piiKind === "secret") {
        return leaf.optionalChain ? `(${leaf.accessExpr} == null ? ${leaf.accessExpr} : "[REDACTED]")` : "\"[REDACTED]\"";
      }
      return leaf.accessExpr;
    };
    const msgExpr = parsed.parts.length === 0
      ? "\"\""
      : parsed.parts
          .map((p) => (p.kind === "lit" ? JSON.stringify(p.val) : `String(${maskFor(parsed.fields.find((x) => x.name === p.val)!)})`))
          .join(" + ");
    const safeFieldEntries: string[] = [
      ...parsed.fields.map((f) => `${f.name}: ${maskFor(f)}`),
      ...flattenedPropLeaves.map((leaf) =>
        leaf.skipNull
          ? `...(${leaf.accessExpr} != null ? { ${JSON.stringify(leaf.flatKey)}: ${maskForLeaf(leaf)} } : {})`
          : `${JSON.stringify(leaf.flatKey)}: ${maskForLeaf(leaf)}`,
      ),
    ];
    const fieldsObjExpr = safeFieldEntries.length === 0
      ? "Object.freeze({})"
      : `Object.freeze({ ${safeFieldEntries.join(", ")} })`;
    const sigArgs = !hasAnyInputFields ? "sink" : "sink, fields";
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

  emitStructuredMetricsJsFallback({
    rawSource,
    ns,
    metrics: manifest.metrics ?? [],
    seenNames,
    positionEncoding,
    appendTs,
    jsLines,
    verbatimPairs,
    diagnostics,
  });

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

  type ModelField = DataCatalogDocument["models"][number]["fields"][number];
  const lineOfPos = (pos: number): number => sf.getLineAndCharacterOfPosition(pos).line + 1;
  interface JsAccessAcc {
    declLine: number;
    predicateLine?: number;
    groupLine?: number;
    sortLine?: number;
    cursorLine?: number;
    joinLine?: number;
    readonly isJoined: boolean;
    readonly joinEqColumns: string[];
    readonly whereEqColumns: string[];
    readonly whereRangeColumns: string[];
    readonly groupByColumns: string[];
    readonly orderByColumns: RustLinqOrderByColumnDto[];
    readonly keysetCursorColumns: RustLinqOrderByColumnDto[];
  }
  interface JsGroupKey {
    readonly keyProp?: string;
    readonly tableIdx: number;
    readonly field: ModelField;
    readonly sqlExpr: string;
    readonly tsType: string;
  }
  interface JsOrderKey {
    readonly tableIdx?: number;
    readonly field?: ModelField;
    readonly sqlExpr: string;
    readonly isDesc: boolean;
  }

  const bound = [{ model: baseModel, alias: "t0", left: false }];
  const accessAccs: JsAccessAcc[] = [{
    declLine: lineOfPos(fromCall?.getStart(sf) ?? 0),
    isJoined: false,
    joinEqColumns: [],
    whereEqColumns: [],
    whereRangeColumns: [],
    groupByColumns: [],
    orderByColumns: [],
    keysetCursorColumns: [],
  }];
  const joins: string[] = [];
  const wheres: string[] = [];
  const groupClauses: string[] = [];
  const groupKeys: JsGroupKey[] = [];
  const groupedColSet = new Set<string>();
  const havings: string[] = [];
  const orders: string[] = [];
  const orderKeys: JsOrderKey[] = [];
  const deferredCursors: Array<{ isBefore: boolean; pos: number; len: number; args: readonly ts.Expression[]; line: number }> = [];
  let hasCursor = false;
  let distinct = false;
  let limitSql: string | undefined;
  let offsetSql: string | undefined;
  let offsetSpan: { pos: number; len: number } | undefined;
  const params = new Map<string, { tsType: string; origStart: number }>();
  const paramOrder: string[] = [];
  const cols: Array<{ alias: string; sql: string; tsType: string; origStart?: number; tableCol?: string }> = [];
  let hasSelect = false;
  let selectSawAggregate = false;

  const fieldTs = (f: ModelField, left: boolean): string => {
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

  const unwrapTs = (ex: ts.Expression): ts.Expression => {
    while (ts.isParenthesizedExpression(ex)) ex = ex.expression;
    return ex;
  };

  const arrowBodyExpr = (fn: ts.ArrowFunction): ts.Expression | undefined => {
    if (!ts.isBlock(fn.body)) return unwrapTs(fn.body);
    if (fn.body.statements.length === 1) {
      const s0 = fn.body.statements[0]!;
      if (ts.isReturnStatement(s0) && s0.expression) return unwrapTs(s0.expression);
      if (ts.isExpressionStatement(s0)) return unwrapTs(s0.expression);
    }
    return undefined;
  };

  const usesIdentAsGroupHelper = (raw: ts.Expression, ident: string): boolean => {
    const ex = unwrapTs(raw);
    if (ts.isPropertyAccessExpression(ex)) {
      if (ts.isIdentifier(ex.expression) && ex.expression.text === ident
        && ["key", "count", "countDistinct", "sum", "min", "max"].includes(ex.name.text)) {
        return true;
      }
      return usesIdentAsGroupHelper(ex.expression, ident);
    }
    if (ts.isCallExpression(ex)) {
      return usesIdentAsGroupHelper(ex.expression, ident) || ex.arguments.some((a) => usesIdentAsGroupHelper(a, ident));
    }
    if (ts.isBinaryExpression(ex)) {
      return usesIdentAsGroupHelper(ex.left, ident) || usesIdentAsGroupHelper(ex.right, ident);
    }
    if (ts.isPrefixUnaryExpression(ex)) return usesIdentAsGroupHelper(ex.operand, ident);
    return false;
  };

  interface JsTrOpts {
    readonly gIdent?: string | undefined;
    readonly enforceGrouped?: boolean;
    readonly allowAgg?: boolean;
    insideAgg?: boolean;
    sawAgg?: boolean;
  }

  const resolveGroupKeyRef = (raw: ts.Expression, gIdent: string | undefined): { sql: string; tsType: string; tableCol?: string } | undefined => {
    if (!gIdent) return undefined;
    const ex = unwrapTs(raw);
    if (!ts.isPropertyAccessExpression(ex)) return undefined;
    if (ts.isIdentifier(ex.expression) && ex.expression.text === gIdent && ex.name.text === "key") {
      if (groupKeys.length === 1 && groupKeys[0]!.keyProp === undefined) {
        const gk = groupKeys[0]!;
        return { sql: gk.sqlExpr, tsType: gk.tsType, tableCol: `${String(gk.tableIdx)}:${gk.field.column}` };
      }
      diags.push(makeDiag(input.content, ex.getStart(sf), ex.getWidth(sf), 4107, "Multi-column `.groupBy(...)` requires `g.key.<fieldName>`.", input.positionEncoding));
      return { sql: "NULL", tsType: "unknown" };
    }
    if (ts.isPropertyAccessExpression(ex.expression) && ts.isIdentifier(ex.expression.expression)
      && ex.expression.expression.text === gIdent && ex.expression.name.text === "key") {
      const gk = groupKeys.find((k) => k.keyProp === ex.name.text);
      if (gk) return { sql: gk.sqlExpr, tsType: gk.tsType, tableCol: `${String(gk.tableIdx)}:${gk.field.column}` };
      diags.push(makeDiag(input.content, ex.name.getStart(sf), ex.name.text.length, 4107, `Group key "${ex.name.text}" is not declared in .groupBy(...).`, input.positionEncoding));
      return { sql: "NULL", tsType: "unknown" };
    }
    return undefined;
  };

  const matchAggCall = (call: ts.CallExpression, gIdent: string | undefined): string | undefined => {
    const callee = unwrapTs(call.expression);
    if (ts.isIdentifier(callee) && ["count", "countDistinct", "sum", "min", "max"].includes(callee.text)) return callee.text;
    if (gIdent && ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)
      && callee.expression.text === gIdent && ["count", "countDistinct", "sum", "min", "max"].includes(callee.name.text)) {
      return callee.name.text;
    }
    return undefined;
  };

  const peekField = (side: ts.Expression, tblMap: Map<string, number>): ModelField | undefined => {
    const ex = unwrapTs(side);
    if (ts.isPropertyAccessExpression(ex) && ts.isIdentifier(ex.expression)) {
      const ti = tblMap.get(ex.expression.text);
      return ti !== undefined
        ? bound[ti]!.model.fields.find((x) => !x.ignored && x.kind !== "relation" && (x.name === ex.name.text || x.column === ex.name.text))
        : undefined;
    }
    return undefined;
  };

  const trAggCall = (
    call: ts.CallExpression,
    aggName: string,
    tblMap: Map<string, number>,
    pIdent: string | undefined,
    opts: JsTrOpts,
  ): { sql: string; tsType: string } => {
    if (!opts.allowAgg) {
      diags.push(makeDiag(input.content, call.getStart(sf), call.getWidth(sf), 4107, `Aggregate ${aggName}(...) is not allowed here.`, input.positionEncoding));
      return { sql: "0", tsType: "number" };
    }
    if (opts.insideAgg) {
      diags.push(makeDiag(input.content, call.getStart(sf), call.getWidth(sf), 4107, "Nested aggregate calls are invalid in SQL.", input.positionEncoding));
      return { sql: "NULL", tsType: "unknown" };
    }
    opts.sawAgg = true;
    const arg0 = call.arguments[0];
    const evalInner = (target: ts.Expression): string => {
      const prev = Boolean(opts.insideAgg);
      opts.insideAgg = true;
      const s = trExpr(target, tblMap, pIdent, undefined, opts);
      opts.insideAgg = prev;
      return s;
    };
    if (aggName === "count") {
      return arg0 ? { sql: `COUNT(${evalInner(arg0)})::int`, tsType: "number" } : { sql: "COUNT(*)::int", tsType: "number" };
    }
    if (!arg0) {
      diags.push(makeDiag(input.content, call.getStart(sf), call.getWidth(sf), 4104, `${aggName}(expr) requires a column argument.`, input.positionEncoding));
      return { sql: "NULL", tsType: "unknown" };
    }
    if (aggName === "countDistinct") {
      return { sql: `COUNT(DISTINCT ${evalInner(arg0)})::int`, tsType: "number" };
    }
    const f = peekField(arg0, tblMap);
    const innerSql = evalInner(arg0);
    if (aggName === "sum") {
      if (f && (f.array || !["Int", "Float", "BigInt", "Decimal"].includes(f.typeName))) {
        diags.push(makeDiag(input.content, call.getStart(sf), call.getWidth(sf), 4106, `Aggregate sum(...) requires a numeric field, got ${f.typeName}.`, input.positionEncoding));
      }
      if (f && (f.typeName === "BigInt" || f.typeName === "Decimal")) {
        return { sql: `SUM(${innerSql})::text`, tsType: "string | null" };
      }
      return { sql: `SUM(${innerSql})::double precision`, tsType: "number | null" };
    }
    const fnSql = aggName === "min" ? "MIN" : "MAX";
    return { sql: `${fnSql}(${innerSql})`, tsType: f ? fieldTs(f, true) : "unknown" };
  };

  const trExpr = (
    rawEx: ts.Expression,
    tblMap: Map<string, number>,
    pIdent: string | undefined,
    hint?: string,
    opts: JsTrOpts = {},
  ): string => {
    const ex = unwrapTs(rawEx);
    const gk = resolveGroupKeyRef(ex, opts.gIdent);
    if (gk) return gk.sql;
    if (ts.isCallExpression(ex)) {
      const agg = matchAggCall(ex, opts.gIdent);
      if (agg) return trAggCall(ex, agg, tblMap, pIdent, opts).sql;
    }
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
        if (opts.enforceGrouped && !opts.insideAgg && !groupedColSet.has(`${String(ti)}:${f.column}`)) {
          diags.push(makeDiag(input.content, ex.name.getStart(sf), ex.name.text.length, 4107, `Column "${b.model.name}.${f.name}" must appear in .groupBy(...) or an aggregate function.`, input.positionEncoding));
        }
        return `"${b.alias}"."${f.column}"`;
      }
    }
    if (ex.kind === ts.SyntaxKind.NullKeyword) return "NULL";
    if (ex.kind === ts.SyntaxKind.TrueKeyword) return "TRUE";
    if (ex.kind === ts.SyntaxKind.FalseKeyword) return "FALSE";
    if (ts.isNumericLiteral(ex)) return ex.text;
    if (ts.isStringLiteral(ex) || ts.isNoSubstitutionTemplateLiteral(ex)) return `'${ex.text.replaceAll("'", "''")}'`;
    if (ts.isPrefixUnaryExpression(ex)) {
      if (ex.operator === ts.SyntaxKind.ExclamationToken) return `(NOT ${trExpr(ex.operand, tblMap, pIdent, "boolean", opts)})`;
      if (ex.operator === ts.SyntaxKind.MinusToken) return `(-${trExpr(ex.operand, tblMap, pIdent, "number", opts)})`;
    }
    if (ts.isBinaryExpression(ex)) {
      const op = ex.operatorToken.kind;
      if (op === ts.SyntaxKind.AmpersandAmpersandToken) return `(${trExpr(ex.left, tblMap, pIdent, undefined, opts)} AND ${trExpr(ex.right, tblMap, pIdent, undefined, opts)})`;
      if (op === ts.SyntaxKind.BarBarToken) return `(${trExpr(ex.left, tblMap, pIdent, undefined, opts)} OR ${trExpr(ex.right, tblMap, pIdent, undefined, opts)})`;
      if (op === ts.SyntaxKind.QuestionQuestionToken) return `COALESCE(${trExpr(ex.left, tblMap, pIdent, undefined, opts)}, ${trExpr(ex.right, tblMap, pIdent, undefined, opts)})`;
      const lU = unwrapTs(ex.left);
      const rU = unwrapTs(ex.right);
      if (rU.kind === ts.SyntaxKind.NullKeyword || lU.kind === ts.SyntaxKind.NullKeyword) {
        const target = rU.kind === ts.SyntaxKind.NullKeyword ? ex.left : ex.right;
        const isEq = op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.EqualsEqualsToken;
        return `(${trExpr(target, tblMap, pIdent, undefined, opts)} IS ${isEq ? "" : "NOT "}NULL)`;
      }
      const inferSideHint = (side: ts.Expression): string | undefined => {
        const u = unwrapTs(side);
        if (ts.isCallExpression(u)) {
          const agg = matchAggCall(u, opts.gIdent);
          if (agg === "count" || agg === "countDistinct") return "number";
          if (agg === "sum") {
            const af = u.arguments[0] ? peekField(u.arguments[0], tblMap) : undefined;
            return af && (af.typeName === "BigInt" || af.typeName === "Decimal") ? "string" : "number";
          }
          if ((agg === "min" || agg === "max") && u.arguments[0]) {
            const af = peekField(u.arguments[0], tblMap);
            if (af) return fieldTs(af, false);
          }
        }
        const pf = peekField(u, tblMap);
        return pf ? fieldTs(pf, false) : undefined;
      };
      const lSql = trExpr(ex.left, tblMap, pIdent, inferSideHint(ex.right), opts);
      const rSql = trExpr(ex.right, tblMap, pIdent, inferSideHint(ex.left), opts);
      const sqlOp = op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.EqualsEqualsToken ? "="
        : op === ts.SyntaxKind.ExclamationEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsToken ? "<>"
        : op === ts.SyntaxKind.GreaterThanEqualsToken ? ">="
        : op === ts.SyntaxKind.LessThanEqualsToken ? "<="
        : op === ts.SyntaxKind.GreaterThanToken ? ">"
        : op === ts.SyntaxKind.LessThanToken ? "<"
        : op === ts.SyntaxKind.PlusToken ? "+"
        : op === ts.SyntaxKind.MinusToken ? "-"
        : op === ts.SyntaxKind.AsteriskToken ? "*"
        : "/";
      return `(${lSql} ${sqlOp} ${rSql})`;
    }
    if (ts.isCallExpression(ex) && ts.isPropertyAccessExpression(ex.expression)) {
      const mName = ex.expression.name.text;
      if (mName === "startsWith" || mName === "endsWith" || mName === "includes") {
        const recv = unwrapTs(ex.expression.expression);
        const recvField = peekField(recv, tblMap);
        if (recvField && ex.arguments[0]) {
          const colSql = trExpr(recv, tblMap, pIdent, undefined, opts);
          const argSql = trExpr(ex.arguments[0], tblMap, pIdent, "string", opts);
          if (recvField.array && mName === "includes") return `(${argSql} = ANY(${colSql}))`;
          return mName === "startsWith"
            ? `(${colSql} LIKE (${argSql} || '%'))`
            : mName === "endsWith"
              ? `(${colSql} LIKE ('%' || ${argSql}))`
              : `(${colSql} LIKE ('%' || ${argSql} || '%'))`;
        }
        if (mName === "includes" && ex.arguments[0]) {
          const itemF = peekField(ex.arguments[0], tblMap);
          const targetSql = trExpr(ex.arguments[0], tblMap, pIdent, undefined, opts);
          if (pIdent && ts.isPropertyAccessExpression(recv) && ts.isIdentifier(recv.expression) && recv.expression.text === pIdent) {
            const slot = regParam(recv.name.text, recv.name.getStart(sf), itemF ? `readonly (${fieldTs(itemF, false)})[]` : undefined);
            return `(${targetSql} = ANY($${String(slot)}))`;
          }
          if (ts.isArrayLiteralExpression(recv) && recv.elements.length > 0) {
            return `(${targetSql} IN (${recv.elements.map((el) => trExpr(el, tblMap, pIdent, undefined, opts)).join(", ")}))`;
          }
        }
      }
    }
    return "NULL";
  };

  const resolveTblField = (rawEx: ts.Expression, tm: Map<string, number>): { ti: number; field: ModelField; col: string; array: boolean; line: number } | undefined => {
    const ex = unwrapTs(rawEx);
    if (!ts.isPropertyAccessExpression(ex) || !ts.isIdentifier(ex.expression)) return undefined;
    const ti = tm.get(ex.expression.text);
    if (ti === undefined) return undefined;
    const f = bound[ti]!.model.fields.find((x) => !x.ignored && x.kind !== "relation" && (x.name === ex.name.text || x.column === ex.name.text));
    if (!f) return undefined;
    return { ti, field: f, col: f.column, array: Boolean(f.array), line: lineOfPos(ex.getStart(sf)) };
  };
  const isValueOp = (rawEx: ts.Expression, pId: string | undefined): boolean => {
    const ex = unwrapTs(rawEx);
    if (pId && ts.isPropertyAccessExpression(ex) && ts.isIdentifier(ex.expression) && ex.expression.text === pId) return true;
    if (ts.isStringLiteral(ex) || ts.isNumericLiteral(ex) || ts.isNoSubstitutionTemplateLiteral(ex)) return true;
    if (ex.kind === ts.SyntaxKind.TrueKeyword || ex.kind === ts.SyntaxKind.FalseKeyword) return true;
    return ts.isPrefixUnaryExpression(ex) && ex.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(ex.operand);
  };
  const pushUnique = (arr: string[], val: string) => { if (!arr.includes(val)) arr.push(val); };
  const collectAccess = (rawEx: ts.Expression, tm: Map<string, number>, pId: string | undefined, joinIdx?: number): void => {
    const ex = unwrapTs(rawEx);
    if (ts.isBinaryExpression(ex)) {
      const op = ex.operatorToken.kind;
      if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
        collectAccess(ex.left, tm, pId, joinIdx);
        collectAccess(ex.right, tm, pId, joinIdx);
        return;
      }
      if (unwrapTs(ex.left).kind === ts.SyntaxKind.NullKeyword || unwrapTs(ex.right).kind === ts.SyntaxKind.NullKeyword) return;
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
        const recv = unwrapTs(ex.expression.expression);
        const isParamArr = Boolean(pId && ts.isPropertyAccessExpression(recv) && ts.isIdentifier(recv.expression) && recv.expression.text === pId);
        if (tc && !tc.array && (isParamArr || ts.isArrayLiteralExpression(recv))) {
          accessAccs[tc.ti]!.predicateLine ??= tc.line;
          pushUnique(accessAccs[tc.ti]!.whereEqColumns, tc.col);
        }
      }
    }
  };

  const buildCursorPredicate = (
    isBefore: boolean,
    pos: number,
    len: number,
    cArgs: readonly ts.Expression[],
    cLine: number,
  ): string | undefined => {
    if (orderKeys.length === 0) {
      diags.push(makeDiag(input.content, pos, len, 4108, `Keyset cursor .${isBefore ? "beforeCursor" : "afterCursor"}() requires a preceding .orderBy(...) sort key.`, input.positionEncoding));
      return undefined;
    }
    const concrete: Array<{ ti: number; field: ModelField; sqlExpr: string; isDesc: boolean }> = [];
    for (const ok of orderKeys) {
      if (ok.tableIdx === undefined || !ok.field) {
        diags.push(makeDiag(input.content, pos, len, 4108, "Keyset cursor pagination requires concrete model column sort keys.", input.positionEncoding));
        return undefined;
      }
      concrete.push({ ti: ok.tableIdx, field: ok.field, sqlExpr: ok.sqlExpr, isDesc: ok.isDesc });
    }
    for (const ck of concrete) {
      const dir = ck.isDesc ? "DESC" : "ASC";
      accessAccs[ck.ti]!.cursorLine ??= cLine;
      if (!accessAccs[ck.ti]!.keysetCursorColumns.some((o) => o.column === ck.field.column)) {
        accessAccs[ck.ti]!.keysetCursorColumns.push({ column: ck.field.column, direction: dir, line: cLine });
      }
    }
    const slots: string[] = [];
    const arg0 = cArgs[0];
    if (arg0) {
      if (!ts.isArrowFunction(arg0)) {
        diags.push(makeDiag(input.content, arg0.getStart(sf), arg0.getWidth(sf), 4108, "Cursor selector must be an arrow function.", input.positionEncoding));
        return undefined;
      }
      const p0 = arg0.parameters[0];
      const pId = p0 && ts.isIdentifier(p0.name) ? p0.name.text : undefined;
      const body = arrowBodyExpr(arg0);
      if (!body) return undefined;
      const emptyMap = new Map<string, number>();
      if (ts.isObjectLiteralExpression(body)) {
        const byKey = new Map<string, ts.Expression>();
        for (const prop of body.properties) {
          if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name)) byKey.set(prop.name.text, prop.initializer);
        }
        for (const ck of concrete) {
          const val = byKey.get(ck.field.name) ?? byKey.get(ck.field.column);
          if (!val) {
            diags.push(makeDiag(input.content, body.getStart(sf), body.getWidth(sf), 4108, `Keyset cursor object is missing sort key "${ck.field.name}".`, input.positionEncoding));
            return undefined;
          }
          slots.push(trExpr(val, emptyMap, pId, fieldTs(ck.field, false)));
        }
      } else if (ts.isArrayLiteralExpression(body)) {
        if (body.elements.length !== concrete.length) {
          diags.push(makeDiag(input.content, body.getStart(sf), body.getWidth(sf), 4108, `Keyset cursor tuple length mismatch.`, input.positionEncoding));
          return undefined;
        }
        body.elements.forEach((el, idx) => {
          slots.push(trExpr(el, emptyMap, pId, fieldTs(concrete[idx]!.field, false)));
        });
      } else {
        if (concrete.length !== 1) {
          diags.push(makeDiag(input.content, body.getStart(sf), body.getWidth(sf), 4108, "Multi-column .orderBy requires an object or tuple cursor selector.", input.positionEncoding));
          return undefined;
        }
        slots.push(trExpr(body, emptyMap, pId, fieldTs(concrete[0]!.field, false)));
      }
    } else {
      const pfx = isBefore ? "before" : "after";
      for (const ck of concrete) {
        const pName = `${pfx}${ck.field.name.charAt(0).toUpperCase()}${ck.field.name.slice(1)}`;
        slots.push(`$${String(regParam(pName, pos, fieldTs(ck.field, false)))}`);
      }
    }
    const ops = concrete.map((ck) => ((!ck.isDesc && !isBefore) || (ck.isDesc && isBefore) ? ">" : "<"));
    if (concrete.length === 1) return `(${concrete[0]!.sqlExpr} ${ops[0]!} ${slots[0]!})`;
    if (ops.every((op) => op === ops[0])) {
      return `((${concrete.map((c) => c.sqlExpr).join(", ")}) ${ops[0]!} (${slots.join(", ")}))`;
    }
    const disjuncts = concrete.map((ck, i) => {
      const conj: string[] = [];
      for (let j = 0; j < i; j += 1) conj.push(`(${concrete[j]!.sqlExpr} = ${slots[j]!})`);
      conj.push(`(${ck.sqlExpr} ${ops[i]!} ${slots[i]!})`);
      return conj.length === 1 ? conj[0]! : `(${conj.join(" AND ")})`;
    });
    return `(${disjuncts.join(" OR ")})`;
  };

  for (const st of stages) {
    if (["delete", "update", "insert", "upsert", "drop", "truncate", "executeRaw"].includes(st.method)) {
      diags.push(makeDiag(input.content, st.pos, st.method.length, 4105, `Mutating .${st.method}() forbidden in .linq.`, input.positionEncoding));
    } else if (st.method === "distinct") {
      distinct = true;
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
        groupByColumns: [],
        orderByColumns: [],
        keysetCursorColumns: [],
      });
      const fn = st.args[1];
      if (fn && ts.isArrowFunction(fn)) {
        const body = arrowBodyExpr(fn);
        if (body) {
          const tm = new Map<string, number>();
          fn.parameters.forEach((p, idx) => { if (ts.isIdentifier(p.name) && idx < bound.length) tm.set(p.name.text, idx); });
          const pLast = fn.parameters.length > bound.length ? fn.parameters[fn.parameters.length - 1] : undefined;
          const pId = pLast && ts.isIdentifier(pLast.name) ? pLast.name.text : undefined;
          collectAccess(body, tm, pId, joinedIdx);
          joins.push(`${isLeft ? "LEFT JOIN" : "INNER JOIN"} "${jm.schema}"."${jm.table}" AS "${alias}" ON ${trExpr(body, tm, pId)}`);
        }
      }
    } else if (st.method === "where") {
      const fn = st.args[0];
      if (fn && ts.isArrowFunction(fn)) {
        const body = arrowBodyExpr(fn);
        if (body) {
          const tm = new Map<string, number>();
          const tArity = Math.min(bound.length, fn.parameters.length > bound.length ? bound.length : fn.parameters.length);
          fn.parameters.slice(0, tArity).forEach((p, idx) => { if (ts.isIdentifier(p.name)) tm.set(p.name.text, idx); });
          const pNode = fn.parameters[bound.length];
          const pId = pNode && ts.isIdentifier(pNode.name) ? pNode.name.text : undefined;
          collectAccess(body, tm, pId);
          wheres.push(trExpr(body, tm, pId));
        }
      }
    } else if (st.method === "groupBy") {
      const stLine = lineOfPos(st.pos);
      const fn = st.args[0];
      if (fn && ts.isArrowFunction(fn)) {
        const body = arrowBodyExpr(fn);
        const tm = new Map<string, number>();
        fn.parameters.forEach((p, idx) => { if (ts.isIdentifier(p.name) && idx < bound.length) tm.set(p.name.text, idx); });
        if (body && ts.isObjectLiteralExpression(body)) {
          for (const prop of body.properties) {
            if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name)) {
              const tc = resolveTblField(prop.initializer, tm);
              if (tc) {
                const sqlCol = `"${bound[tc.ti]!.alias}"."${tc.col}"`;
                if (!tc.array) {
                  accessAccs[tc.ti]!.groupLine ??= stLine;
                  pushUnique(accessAccs[tc.ti]!.groupByColumns, tc.col);
                }
                groupedColSet.add(`${String(tc.ti)}:${tc.col}`);
                pushUnique(groupClauses, sqlCol);
                groupKeys.push({ keyProp: prop.name.text, tableIdx: tc.ti, field: tc.field, sqlExpr: sqlCol, tsType: fieldTs(tc.field, bound[tc.ti]!.left) });
              }
            }
          }
        } else if (body) {
          const tc = resolveTblField(body, tm);
          if (tc) {
            const sqlCol = `"${bound[tc.ti]!.alias}"."${tc.col}"`;
            if (!tc.array) {
              accessAccs[tc.ti]!.groupLine ??= stLine;
              pushUnique(accessAccs[tc.ti]!.groupByColumns, tc.col);
            }
            groupedColSet.add(`${String(tc.ti)}:${tc.col}`);
            pushUnique(groupClauses, sqlCol);
            groupKeys.push({ tableIdx: tc.ti, field: tc.field, sqlExpr: sqlCol, tsType: fieldTs(tc.field, bound[tc.ti]!.left) });
          } else {
            diags.push(makeDiag(input.content, body.getStart(sf), body.getWidth(sf), 4104, "`.groupBy(...)` must select model column(s).", input.positionEncoding));
          }
        }
      }
    } else if (st.method === "having") {
      if (groupClauses.length === 0) {
        diags.push(makeDiag(input.content, st.pos, st.method.length, 4107, "`.having(...)` requires a preceding `.groupBy(...)` clause.", input.positionEncoding));
        continue;
      }
      const fn = st.args[0];
      if (fn && ts.isArrowFunction(fn)) {
        const body = arrowBodyExpr(fn);
        if (body) {
          const tm = new Map<string, number>();
          const tLen = bound.length;
          fn.parameters.slice(0, tLen).forEach((p, idx) => { if (ts.isIdentifier(p.name)) tm.set(p.name.text, idx); });
          const pNames = fn.parameters.map((p) => (ts.isIdentifier(p.name) ? p.name.text : ""));
          let gIdent: string | undefined;
          let pId: string | undefined;
          if (pNames.length >= tLen + 2) {
            gIdent = pNames[tLen];
            pId = pNames[tLen + 1];
          } else if (pNames.length === tLen + 1) {
            const extra = pNames[tLen]!;
            if (usesIdentAsGroupHelper(body, extra)) gIdent = extra;
            else pId = extra;
          }
          havings.push(trExpr(body, tm, pId, undefined, { gIdent, enforceGrouped: true, allowAgg: true }));
        }
      }
    } else if (st.method === "orderBy" || st.method === "orderByDesc" || st.method === "thenBy" || st.method === "thenByDesc") {
      const fn = st.args[0];
      if (fn && ts.isArrowFunction(fn)) {
        const body = arrowBodyExpr(fn);
        if (body) {
          const tm = new Map<string, number>();
          const tLen = bound.length;
          fn.parameters.slice(0, tLen).forEach((p, idx) => { if (ts.isIdentifier(p.name)) tm.set(p.name.text, idx); });
          const gNode = fn.parameters[tLen];
          const gIdent = gNode && ts.isIdentifier(gNode.name) ? gNode.name.text : undefined;
          const isDesc = st.method === "orderByDesc" || st.method === "thenByDesc"
            || Boolean(st.args[1] && ts.isStringLiteral(st.args[1]) && st.args[1].text.toLowerCase() === "desc");
          const dir = isDesc ? "DESC" : "ASC";
          const stLine = lineOfPos(st.pos);
          const tc = resolveTblField(body, tm);
          if (tc && !tc.array && !accessAccs[tc.ti]!.orderByColumns.some((o) => o.column === tc.col)) {
            accessAccs[tc.ti]!.sortLine ??= stLine;
            accessAccs[tc.ti]!.orderByColumns.push({ column: tc.col, direction: dir, line: stLine });
          }
          const gk = resolveGroupKeyRef(body, gIdent);
          let colSql: string;
          if (gk) {
            if (gk.tableCol) {
              const [tiStr, gCol] = gk.tableCol.split(":");
              const gTi = Number(tiStr);
              if (gCol && !accessAccs[gTi]!.orderByColumns.some((o) => o.column === gCol)) {
                accessAccs[gTi]!.sortLine ??= stLine;
                accessAccs[gTi]!.orderByColumns.push({ column: gCol, direction: dir, line: stLine });
              }
            }
            colSql = gk.sql;
          } else {
            colSql = trExpr(body, tm, undefined, undefined, { gIdent, enforceGrouped: groupClauses.length > 0, allowAgg: true });
          }
          orderKeys.push({
            ...(tc ? { tableIdx: tc.ti, field: tc.field } : {}),
            sqlExpr: colSql,
            isDesc,
          });
          orders.push(`${colSql} ${dir}`);
        }
      }
    } else if (st.method === "afterCursor" || st.method === "beforeCursor") {
      hasCursor = true;
      const isBefore = st.method === "beforeCursor";
      const cLine = lineOfPos(st.pos);
      if (orderKeys.length === 0) {
        deferredCursors.push({ isBefore, pos: st.pos, len: st.method.length, args: st.args, line: cLine });
      } else {
        const pred = buildCursorPredicate(isBefore, st.pos, st.method.length, st.args, cLine);
        if (pred) wheres.push(pred);
      }
    } else if (st.method === "limit" || st.method === "take" || st.method === "offset" || st.method === "skip") {
      const isLim = st.method === "limit" || st.method === "take";
      if (!isLim) offsetSpan = { pos: st.pos, len: st.method.length };
      const arg0 = st.args[0];
      if (arg0 && ts.isNumericLiteral(arg0)) {
        if (isLim) limitSql = arg0.text;
        else offsetSql = arg0.text;
      } else if (arg0 && ts.isArrowFunction(arg0)) {
        const body = arrowBodyExpr(arg0);
        const p0 = arg0.parameters[0];
        const pId = p0 && ts.isIdentifier(p0.name) ? p0.name.text : undefined;
        if (body) {
          const slotSql = trExpr(body, new Map(), pId, "number");
          if (isLim) limitSql = slotSql;
          else offsetSql = slotSql;
        }
      }
    } else if (st.method === "select") {
      hasSelect = true;
      const fn = st.args[0];
      if (fn && ts.isArrowFunction(fn)) {
        const body = arrowBodyExpr(fn);
        const tm = new Map<string, number>();
        const tLen = bound.length;
        fn.parameters.slice(0, tLen).forEach((p, idx) => { if (ts.isIdentifier(p.name)) tm.set(p.name.text, idx); });
        const gNode = fn.parameters[tLen];
        const gIdent = gNode && ts.isIdentifier(gNode.name) ? gNode.name.text : undefined;
        const opts: JsTrOpts = { gIdent, enforceGrouped: groupClauses.length > 0, allowAgg: true };
        if (body && ts.isObjectLiteralExpression(body)) {
          cols.length = 0;
          for (const prop of body.properties) {
            if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name)) {
              const outAlias = prop.name.text;
              const init = unwrapTs(prop.initializer);
              const gk = resolveGroupKeyRef(init, gIdent);
              if (gk) {
                cols.push({
                  alias: outAlias,
                  sql: `${gk.sql} AS "${outAlias}"`,
                  tsType: gk.tsType,
                  origStart: prop.name.getStart(sf),
                  ...(gk.tableCol ? { tableCol: gk.tableCol } : {}),
                });
                continue;
              }
              if (ts.isCallExpression(init)) {
                const agg = matchAggCall(init, gIdent);
                if (agg) {
                  const res = trAggCall(init, agg, tm, undefined, opts);
                  cols.push({
                    alias: outAlias,
                    sql: `${res.sql} AS "${outAlias}"`,
                    tsType: res.tsType,
                    origStart: prop.name.getStart(sf),
                  });
                  continue;
                }
              }
              const tc = resolveTblField(init, tm);
              const colTs = tc ? fieldTs(tc.field, bound[tc.ti]!.left) : "unknown";
              cols.push({
                alias: outAlias,
                sql: `${trExpr(init, tm, undefined, undefined, opts)} AS "${outAlias}"`,
                tsType: colTs,
                origStart: prop.name.getStart(sf),
                ...(tc ? { tableCol: `${String(tc.ti)}:${tc.col}` } : {}),
              });
            }
          }
          selectSawAggregate = Boolean(opts.sawAgg);
        }
      }
    } else {
      diags.push(makeDiag(input.content, st.pos, st.method.length, 4104, `Unknown .linq query operator .${st.method}().`, input.positionEncoding));
    }
  }

  for (const dc of deferredCursors) {
    const pred = buildCursorPredicate(dc.isBefore, dc.pos, dc.len, dc.args, dc.line);
    if (pred) wheres.push(pred);
  }
  if (hasCursor && offsetSpan) {
    diags.push(makeDiag(input.content, offsetSpan.pos, offsetSpan.len, 4108, "Keyset cursor pagination cannot be combined with .offset() / .skip().", input.positionEncoding));
  }
  if (selectSawAggregate && groupClauses.length === 0) {
    for (const c of cols) {
      if (c.tableCol !== undefined) {
        diags.push(makeDiag(input.content, c.origStart ?? 0, c.alias.length, 4107, `Projected column "${c.alias}" cannot be mixed with aggregates without .groupBy(...).`, input.positionEncoding));
      }
    }
  }

  if (!hasSelect) {
    if (groupKeys.length > 0) {
      for (const gk of groupKeys) {
        const alias = gk.keyProp ?? gk.field.name;
        cols.push({
          alias,
          sql: `${gk.sqlExpr} AS "${alias}"`,
          tsType: gk.tsType,
          tableCol: `${String(gk.tableIdx)}:${gk.field.column}`,
        });
      }
    } else {
      for (const f of baseModel.fields) {
        if (!f.ignored && f.kind !== "relation") {
          cols.push({ alias: f.name, sql: `"t0"."${f.column}" AS "${f.name}"`, tsType: fieldTs(f, false), tableCol: `0:${f.column}` });
        }
      }
    }
  }

  if (distinct && groupClauses.length === 0 && hasSelect && !selectSawAggregate) {
    const dtc = cols.map((c) => c.tableCol).filter((x): x is string => Boolean(x));
    if (dtc.length > 0 && dtc.length === cols.length && dtc.length <= 3) {
      const firstTi = Number(dtc[0]!.split(":")[0]);
      if (dtc.every((x) => Number(x.split(":")[0]) === firstTi)) {
        for (const item of dtc) {
          const colName = item.split(":")[1]!;
          pushUnique(accessAccs[firstTi]!.groupByColumns, colName);
        }
      }
    }
  }

  const sqlParts = [
    `${distinct ? "SELECT DISTINCT" : "SELECT"} ${cols.map((c) => c.sql).join(", ") || "1"}`,
    `FROM "${baseModel.schema}"."${baseModel.table}" AS "t0"`,
    ...joins,
    ...(wheres.length > 0 ? [`WHERE ${wheres.join(" AND ")}`] : []),
    ...(groupClauses.length > 0 ? [`GROUP BY ${groupClauses.join(", ")}`] : []),
    ...(havings.length > 0 ? [`HAVING ${havings.join(" AND ")}`] : []),
    ...(orders.length > 0 ? [`ORDER BY ${orders.join(", ")}`] : []),
    ...(limitSql ? [`LIMIT ${limitSql}`] : []),
    ...(offsetSql ? [`OFFSET ${offsetSql}`] : []),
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
      ...(acc.groupByColumns.length > 0 ? { groupByColumns: acc.groupByColumns } : {}),
      orderByColumns: acc.orderByColumns,
      ...(acc.keysetCursorColumns.length > 0 ? { keysetCursorColumns: acc.keysetCursorColumns } : {}),
      ...(distinct && !acc.isJoined ? { hasDistinct: true } : {}),
      hasLimit,
      line: acc.cursorLine ?? acc.groupLine ?? acc.predicateLine ?? acc.sortLine ?? acc.joinLine ?? acc.declLine,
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
