/**
 * `.NET 9 / 10.2` `Microsoft.Extensions.Diagnostics.Metrics` (`[Counter]`, `[UpDownCounter]`,
 * `[Histogram]`, `[Gauge]`) compile-time strongly-typed metrics Source Generator for `.logdef`.
 *
 * Emits zero-reflection monomorphic metric emitters (`add<Pascal>` / `record<Pascal>`),
 * compile-time `<Pascal>Tags` interfaces, and enforces `.logdef` diagnostic `4264` rejecting
 * unbounded high-cardinality or PII metric tag dimensions (`uuid`, `email`, `phone`, `secret`,
 * `pii`, `bigint`, unbounded `int`/`number`, or `*Id`/`email`/`phone`/`token`/`ip` tag keys
 * unless bounded via `enum` literals or explicitly opted in with `allowUnboundedCardinality: true`).
 */
import type { ContentMapperDiagnostic, ContentMapperPositionEncoding } from "./content-mapper";
import type { StructuredLogFieldTypeHint } from "./structured-telemetry-aot";

export type TelemetryMetricKind = "counter" | "upDownCounter" | "histogram" | "gauge";

export type StructuredMetricEnumLiteral = string | number | boolean;

export interface StructuredMetricTagDetailSpec {
  readonly type?: StructuredLogFieldTypeHint;
  readonly enum?: readonly StructuredMetricEnumLiteral[];
  readonly optional?: boolean;
  readonly tagName?: string;
  readonly allowUnboundedCardinality?: boolean;
}

export type StructuredMetricTagEntry = StructuredLogFieldTypeHint | StructuredMetricTagDetailSpec;

export interface StructuredMetricInstrumentSpec {
  readonly name: string;
  readonly kind: TelemetryMetricKind;
  readonly metricName?: string;
  readonly unit?: string;
  readonly description?: string;
  readonly buckets?: readonly number[];
  readonly tags?: Readonly<Record<string, StructuredMetricTagEntry>>;
}

export interface StructuredMetricSample<TTags> {
  readonly namespace: string;
  readonly name: string;
  readonly metricName: string;
  readonly kind: TelemetryMetricKind;
  readonly value: number;
  readonly unit?: string;
  readonly description?: string;
  readonly buckets?: readonly number[];
  readonly tags: TTags;
}

export interface StructuredMetricSink {
  isMetricEnabled?(metricName: string, kind: TelemetryMetricKind): boolean;
  recordMetric<TTags>(sample: StructuredMetricSample<TTags>): void;
}

const VALID_METRIC_KINDS = new Set<TelemetryMetricKind>([
  "counter",
  "upDownCounter",
  "histogram",
  "gauge",
]);

const HIGH_CARDINALITY_TYPE_HINTS = new Set<string>([
  "uuid",
  "email",
  "phone",
  "secret",
  "pii",
  "bigint",
]);

const UNBOUNDED_NUMERIC_TYPE_HINTS = new Set<string>(["int", "float", "number"]);

const HIGH_CARDINALITY_EXACT_KEYS = new Set<string>([
  "id",
  "uuid",
  "email",
  "phone",
  "mobile",
  "ssn",
  "secret",
  "password",
  "token",
  "apikey",
  "api_key",
  "ip",
  "ipaddress",
  "ip_address",
  "clientip",
  "client_ip",
  "traceid",
  "trace_id",
  "spanid",
  "span_id",
  "requestid",
  "request_id",
  "sessionid",
  "session_id",
  "correlationid",
  "correlation_id",
  "userid",
  "user_id",
  "tenantid",
  "tenant_id",
  "customerid",
  "customer_id",
  "orderid",
  "order_id",
  "accountid",
  "account_id",
  "memberid",
  "member_id",
  "principalid",
  "principal_id",
]);

export function isHighCardinalityMetricTagKey(rawKey: string): boolean {
  const trimmed = rawKey.trim();
  if (!trimmed) return false;
  const normalized = trimmed.toLowerCase().replace(/[.-]/g, "_");
  if (HIGH_CARDINALITY_EXACT_KEYS.has(normalized)) return true;
  if (normalized.endsWith("_id") || normalized.endsWith("_uuid") || normalized.endsWith("_email")) {
    return true;
  }
  if (
    normalized.includes("email")
    || normalized.includes("phone")
    || normalized.includes("password")
    || normalized.includes("secret")
    || normalized.includes("token")
    || normalized.includes("ssn")
  ) {
    return true;
  }
  // Match camelCase entity IDs such as `userId`, `invoiceId`, `deviceId` without matching `valid` or `grid`.
  if (/[a-z0-9]Id$/.test(trimmed) || /[a-z0-9]Uuid$/.test(trimmed)) {
    return true;
  }
  return false;
}

function pascalCaseMetric(raw: string): string {
  return raw
    .split(/[^A-Za-z0-9]+/)
    .filter((s) => s.length > 0)
    .map((s) => s[0]!.toUpperCase() + s.slice(1))
    .join("");
}

function tagTypeHintToTs(hint: string | undefined): string | null {
  switch (hint ?? "string") {
    case "string":
    case "uuid":
    case "email":
    case "phone":
    case "secret":
    case "pii":
      return "string";
    case "int":
    case "float":
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    case "bigint":
      return "bigint";
    default:
      return null;
  }
}

interface CompiledMetricTagField {
  readonly propName: string;
  readonly wireTagName: string;
  readonly tsType: string;
  readonly optional: boolean;
}

function makeMetricDiag(
  rawSource: string,
  code: number,
  messageText: string,
  encoding: ContentMapperPositionEncoding,
): ContentMapperDiagnostic {
  const utf16Len = Math.min(rawSource.length, 16);
  const length = encoding === "utf-8" ? Buffer.byteLength(rawSource.slice(0, utf16Len), "utf8") : utf16Len;
  return { code, messageText, start: 0, length };
}

export function emitStructuredMetricsJsFallback(input: {
  readonly rawSource: string;
  readonly ns: string;
  readonly metrics: readonly StructuredMetricInstrumentSpec[];
  readonly seenNames: Set<string>;
  readonly positionEncoding: ContentMapperPositionEncoding;
  readonly appendTs: (line: string) => number;
  readonly jsLines: string[];
  readonly verbatimPairs: Array<{ vStart: number; oStart: number; len: number }>;
  readonly diagnostics: ContentMapperDiagnostic[];
}): void {
  const {
    rawSource,
    ns,
    metrics,
    seenNames,
    positionEncoding,
    appendTs,
    jsLines,
    verbatimPairs,
    diagnostics,
  } = input;
  if (metrics.length === 0) return;

  appendTs("export type TelemetryMetricKind = \"counter\" | \"upDownCounter\" | \"histogram\" | \"gauge\";");
  appendTs("export interface StructuredMetricSample<TTags> {");
  appendTs("  readonly namespace: string;");
  appendTs("  readonly name: string;");
  appendTs("  readonly metricName: string;");
  appendTs("  readonly kind: TelemetryMetricKind;");
  appendTs("  readonly value: number;");
  appendTs("  readonly unit?: string;");
  appendTs("  readonly description?: string;");
  appendTs("  readonly buckets?: readonly number[];");
  appendTs("  readonly tags: TTags;");
  appendTs("}");
  appendTs("export interface StructuredMetricSink {");
  appendTs("  isMetricEnabled?(metricName: string, kind: TelemetryMetricKind): boolean;");
  appendTs("  recordMetric<TTags>(sample: StructuredMetricSample<TTags>): void;");
  appendTs("}");

  for (const m of metrics) {
    if (!m || typeof m.name !== "string" || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(m.name)) {
      diagnostics.push(
        makeMetricDiag(
          rawSource,
          4261,
          `Invalid telemetry metric identifier "${String(m?.name ?? "")}".`,
          positionEncoding,
        ),
      );
      continue;
    }
    if (seenNames.has(m.name)) {
      diagnostics.push(
        makeMetricDiag(rawSource, 4260, `Duplicate telemetry symbol name "${m.name}".`, positionEncoding),
      );
      continue;
    }
    seenNames.add(m.name);

    if (!VALID_METRIC_KINDS.has(m.kind)) {
      diagnostics.push(
        makeMetricDiag(
          rawSource,
          4261,
          `Unsupported metric kind "${String(m.kind)}" on "${m.name}". Expected "counter" | "upDownCounter" | "histogram" | "gauge".`,
          positionEncoding,
        ),
      );
      continue;
    }

    if (m.buckets !== undefined) {
      if (m.kind !== "histogram") {
        diagnostics.push(
          makeMetricDiag(
            rawSource,
            4261,
            `Metric "${m.name}" (${m.kind}) cannot declare histogram "buckets"; only "histogram" instruments support bucket boundaries.`,
            positionEncoding,
          ),
        );
        continue;
      }
      const validBuckets =
        Array.isArray(m.buckets)
        && m.buckets.length > 0
        && m.buckets.every((b, idx) => typeof b === "number" && Number.isFinite(b) && (idx === 0 || b > m.buckets![idx - 1]!));
      if (!validBuckets) {
        diagnostics.push(
          makeMetricDiag(
            rawSource,
            4261,
            `Histogram metric "${m.name}" requires non-empty strictly ascending finite numbers in "buckets".`,
            positionEncoding,
          ),
        );
        continue;
      }
    }

    const compiledTags: CompiledMetricTagField[] = [];
    let tagError = false;
    const sortedTagEntries = Object.entries(m.tags ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    for (const [propName, rawEntry] of sortedTagEntries) {
      if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(propName)) {
        diagnostics.push(
          makeMetricDiag(
            rawSource,
            4261,
            `Invalid metric tag property identifier "${propName}" on "${m.name}".`,
            positionEncoding,
          ),
        );
        tagError = true;
        break;
      }
      const detail: StructuredMetricTagDetailSpec =
        typeof rawEntry === "string" ? { type: rawEntry } : rawEntry;
      const wireTagName = (detail.tagName ?? propName).trim();
      if (!wireTagName) {
        diagnostics.push(
          makeMetricDiag(
            rawSource,
            4261,
            `Metric "${m.name}" tag "${propName}" has an empty tagName.`,
            positionEncoding,
          ),
        );
        tagError = true;
        break;
      }
      const enumVals = detail.enum;
      const hasBoundedEnum = Array.isArray(enumVals) && enumVals.length > 0;
      const allowUnbounded = detail.allowUnboundedCardinality === true;
      const typeHint = detail.type ?? "string";

      if (!allowUnbounded) {
        if (HIGH_CARDINALITY_TYPE_HINTS.has(typeHint)) {
          diagnostics.push(
            makeMetricDiag(
              rawSource,
              4264,
              `Metric "${m.name}" tag "${propName}" uses high-cardinality or PII type "${typeHint}"; metric dimensions must be bounded low-cardinality enums/categories (or set allowUnboundedCardinality: true only when intentionally budgeted).`,
              positionEncoding,
            ),
          );
          tagError = true;
          break;
        }
        if (!hasBoundedEnum && UNBOUNDED_NUMERIC_TYPE_HINTS.has(typeHint)) {
          diagnostics.push(
            makeMetricDiag(
              rawSource,
              4264,
              `Metric "${m.name}" tag "${propName}" uses unbounded numeric type "${typeHint}" without "enum" literals, risking time-series cardinality explosion.`,
              positionEncoding,
            ),
          );
          tagError = true;
          break;
        }
        if (
          !hasBoundedEnum
          && (isHighCardinalityMetricTagKey(propName) || isHighCardinalityMetricTagKey(wireTagName))
        ) {
          diagnostics.push(
            makeMetricDiag(
              rawSource,
              4264,
              `Metric "${m.name}" tag "${propName}" ("${wireTagName}") appears to carry unbounded identifier or PII cardinality; restrict it with "enum" literals or remove it from metric dimensions.`,
              positionEncoding,
            ),
          );
          tagError = true;
          break;
        }
      }

      let tsType: string;
      if (hasBoundedEnum) {
        tsType = enumVals!.map((lit) => JSON.stringify(lit)).join(" | ");
      } else {
        const mapped = tagTypeHintToTs(typeHint);
        if (!mapped) {
          diagnostics.push(
            makeMetricDiag(
              rawSource,
              4261,
              `Unsupported metric tag type "${typeHint}" on "${m.name}.${propName}".`,
              positionEncoding,
            ),
          );
          tagError = true;
          break;
        }
        tsType = mapped;
      }
      compiledTags.push({
        propName,
        wireTagName,
        tsType,
        optional: detail.optional === true,
      });
    }
    if (tagError) continue;

    const pascal = pascalCaseMetric(m.name);
    const tagsIface = `${pascal}Tags`;
    const fnPrefix = m.kind === "counter" || m.kind === "upDownCounter" ? "add" : "record";
    const fnName = `${fnPrefix}${pascal}`;
    const metaConst = `${m.name.toUpperCase()}_METRIC`;
    const metricName = m.metricName && m.metricName.trim().length > 0 ? m.metricName.trim() : `${ns}.${m.name}`;
    const hasTags = compiledTags.length > 0;
    const allTagsOptional = hasTags && compiledTags.every((t) => t.optional);

    if (!hasTags) {
      appendTs(`export type ${tagsIface} = Readonly<Record<string, never>>;`);
    } else {
      appendTs(`export interface ${tagsIface} {`);
      for (const t of compiledTags) {
        appendTs(`  readonly ${t.propName}${t.optional ? "?" : ""}: ${t.tsType};`);
      }
      appendTs("}");
    }

    const constPrefix = "export declare const ";
    const nsLit = JSON.stringify(ns);
    const nameLit = JSON.stringify(m.name);
    const metricNameLit = JSON.stringify(metricName);
    const kindLit = JSON.stringify(m.kind);
    const metaStart = appendTs(
      `${constPrefix}${m.name}: { readonly namespace: ${nsLit}; readonly name: ${nameLit}; readonly metricName: ${metricNameLit}; readonly kind: ${kindLit} };`,
    );
    const origIdx = rawSource.indexOf(`"${m.name}"`);
    if (origIdx >= 0) {
      verbatimPairs.push({ vStart: metaStart + constPrefix.length, oStart: origIdx + 1, len: m.name.length });
    }

    if (!hasTags) {
      if (m.kind === "counter") {
        appendTs(`export declare function ${fnName}(sink: StructuredMetricSink, value?: number): void;`);
      } else {
        appendTs(`export declare function ${fnName}(sink: StructuredMetricSink, value: number): void;`);
      }
    } else if (allTagsOptional) {
      appendTs(`export declare function ${fnName}(sink: StructuredMetricSink, value: number, tags?: ${tagsIface}): void;`);
    } else {
      appendTs(`export declare function ${fnName}(sink: StructuredMetricSink, value: number, tags: ${tagsIface}): void;`);
    }

    const extraMetaProps: string[] = [];
    if (m.unit !== undefined) extraMetaProps.push(`unit: ${JSON.stringify(m.unit)}`);
    if (m.description !== undefined) extraMetaProps.push(`description: ${JSON.stringify(m.description)}`);
    if (m.buckets !== undefined) extraMetaProps.push(`buckets: Object.freeze([${m.buckets.join(", ")}])`);
    const extraSuffix = extraMetaProps.length > 0 ? `, ${extraMetaProps.join(", ")}` : "";

    const tagObjExpr = !hasTags
      ? "Object.freeze({})"
      : `Object.freeze({ ${compiledTags
          .map((t) =>
            t.optional
              ? `...(__tags.${t.propName} !== undefined ? { ${JSON.stringify(t.wireTagName)}: __tags.${t.propName} } : {})`
              : `${JSON.stringify(t.wireTagName)}: __tags.${t.propName}`,
          )
          .join(", ")} })`;

    const valueGuard =
      m.kind === "counter"
        ? "if (!Number.isFinite(v) || v < 0) throw new RangeError(\"Counter metric requires a finite non-negative delta\");"
        : "if (!Number.isFinite(v)) throw new RangeError(\"Metric value must be a finite number\");";
    const jsParams = !hasTags
      ? m.kind === "counter"
        ? "sink, value = 1"
        : "sink, value"
      : allTagsOptional
        ? "sink, value, tags"
        : "sink, value, tags";
    const tagsInitLine = hasTags
      ? allTagsOptional
        ? "  const __tags = tags ?? {};\n"
        : "  const __tags = tags;\n"
      : "";

    jsLines.push(
      `export const ${metaConst} = Object.freeze({ namespace: ${nsLit}, name: ${nameLit}, metricName: ${metricNameLit}, kind: ${kindLit}${extraSuffix} });`,
    );
    jsLines.push(`export const ${m.name} = ${metaConst};`);
    jsLines.push(
      `export function ${fnName}(${jsParams}) {\n` +
        `  const v = value;\n` +
        `  ${valueGuard}\n` +
        `  if (typeof sink.isMetricEnabled === "function" && !sink.isMetricEnabled(${metricNameLit}, ${kindLit})) return;\n` +
        tagsInitLine +
        `  const safeTags = ${tagObjExpr};\n` +
        `  sink.recordMetric(Object.freeze({ namespace: ${nsLit}, name: ${nameLit}, metricName: ${metricNameLit}, kind: ${kindLit}, value: v${extraSuffix}, tags: safeTags }));\n` +
        `}`,
    );
  }
}
