import type { DataCatalogDocument } from "./data-catalog";
import { BUILTIN_ASPECT_INTRINSIC_META } from "./aspect-metadata-ast";
import type { ApplicationGraph, AspectRefNode, AspectSemanticRole, Diagnostic } from "./types";

const SQL_NOISE_WORDS = new Set([
  "select", "from", "where", "and", "or", "not", "null", "true", "false", "as",
  "into", "values", "set", "update", "delete", "insert", "returning", "order",
  "by", "group", "limit", "offset", "asc", "desc", "count", "sum", "avg", "min",
  "max", "coalesce", "now", "distinct", "on", "join", "inner", "left", "right",
  "is", "in", "exists", "default", "conflict", "do", "nothing", "excluded",
]);

function splitTopLevelSql(text: string): string[] {
  return text
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

function resolveCatalogTable(
  catalog: DataCatalogDocument,
  rawName: string,
): DataCatalogDocument["models"][number] | undefined {
  const clean = rawName.replaceAll('"', "").trim();
  const [schemaOrTable, maybeTable] = clean.includes(".") ? clean.split(".", 2) : ["public", clean];
  const schema = maybeTable ? schemaOrTable! : "public";
  const table = maybeTable ?? schemaOrTable!;
  return catalog.models.find(
    (m) => !m.ignored && m.schema === schema && m.table === table,
  );
}

function lineNumberAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < Math.min(index, text.length); i += 1) {
    if (text[i] === "\n") line += 1;
  }
  return line;
}

/**
 * Compile-time `sqlx`-style static SQL verification against a `DataCatalogDocument`.
 * Checks `.query("...", [...])` literals for unknown tables (`SC4102`), unknown
 * columns (`SC4103`), and `$1..$N` placeholder vs static parameter count mismatches (`SC4104`).
 */
export function lintSqlAgainstCatalog(input: {
  readonly sourceText: string;
  readonly file?: string;
  readonly catalog: DataCatalogDocument;
}): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const queryCallRe = /\.query(?:<[^>]*>)?\s*\(\s*(?:"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|`([^`\\]*(?:\\.[^`\\]*)*)`)\s*(?:,\s*(\[[^\]]*\]))?/g;

  let match: RegExpExecArray | null;
  while ((match = queryCallRe.exec(input.sourceText)) !== null) {
    const rawSql = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    const rawParamsArray = match[4];
    const line = lineNumberAt(input.sourceText, match.index);
    if (!rawSql) continue;

    // 1. Check `$N` placeholder parity when a static array literal is supplied.
    const placeholders = [...rawSql.matchAll(/\$(\d+)\b/g)].map((m) => Number(m[1]));
    const maxPlaceholder = placeholders.length > 0 ? Math.max(...placeholders) : 0;
    if (rawParamsArray !== undefined) {
      const inner = rawParamsArray.slice(1, -1).trim();
      const argCount = inner === "" ? 0 : splitTopLevelSql(inner).length;
      if (maxPlaceholder > argCount) {
        diagnostics.push({
          severity: "error",
          code: "sql-param-count-mismatch",
          errorCode: "SC4104",
          ...(input.file ? { file: input.file } : {}),
          line,
          message: `SQL query references placeholder $${maxPlaceholder}, but static parameter array provides only ${argCount} item(s).`,
          suggestion: `Pass ${maxPlaceholder} bind parameter(s) matching $1..$${maxPlaceholder}.`,
        });
      }
    }

    // 2. Check referenced tables against `catalog.models`.
    const tableRefRe = /\b(?:FROM|INTO|UPDATE|JOIN)\s+((?:"?[A-Za-z_][A-Za-z0-9_]*"?\.)?"?[A-Za-z_][A-Za-z0-9_]*"?)/gi;
    const referencedModels: Array<DataCatalogDocument["models"][number]> = [];
    let tblMatch: RegExpExecArray | null;
    while ((tblMatch = tableRefRe.exec(rawSql)) !== null) {
      const rawIdent = tblMatch[1]!;
      const cleaned = rawIdent.replaceAll('"', "");
      if (cleaned.startsWith("pg_") || cleaned.startsWith("information_schema.") || cleaned.startsWith("supacloud_")) {
        continue;
      }
      const model = resolveCatalogTable(input.catalog, cleaned);
      if (!model) {
        diagnostics.push({
          severity: "error",
          code: "sql-unknown-table",
          errorCode: "SC4102",
          ...(input.file ? { file: input.file } : {}),
          line,
          message: `SQL references unknown table "${cleaned}" absent from data-catalog.json.`,
          suggestion: `Define "${cleaned}" in ZModel and regenerate data-catalog.json or check table spelling.`,
        });
      } else {
        referencedModels.push(model);
      }
    }

    // 3. Validate explicit SELECT / INSERT column lists when target table is known.
    if (referencedModels.length === 1) {
      const model = referencedModels[0]!;
      const validCols = new Set(
        model.fields
          .filter((f) => !f.ignored && f.kind !== "relation")
          .map((f) => f.column),
      );

      const selectColsMatch = rawSql.match(/^\s*SELECT\s+([\s\S]+?)\s+FROM\b/i);
      if (selectColsMatch?.[1]) {
        for (const expr of splitTopLevelSql(selectColsMatch[1])) {
          const cleanExpr = expr.replace(/\s+AS\s+[A-Za-z_][A-Za-z0-9_]*$/i, "").trim();
          if (cleanExpr === "*" || cleanExpr.includes("(") || cleanExpr.includes("'") || /^\d+$/.test(cleanExpr)) {
            continue;
          }
          const colName = (cleanExpr.includes(".") ? cleanExpr.split(".").at(-1)! : cleanExpr).replaceAll('"', "").trim();
          if (!colName || SQL_NOISE_WORDS.has(colName.toLowerCase())) continue;
          if (!validCols.has(colName)) {
            diagnostics.push({
              severity: "error",
              code: "sql-unknown-column",
              errorCode: "SC4103",
              ...(input.file ? { file: input.file } : {}),
              line,
              message: `Column "${colName}" does not exist on ${model.schema}.${model.table}.`,
              suggestion: `Available columns: ${[...validCols].join(", ")}`,
            });
          }
        }
      }

      const insertColsMatch = rawSql.match(/^\s*INSERT\s+INTO\s+(?:(?:"?[A-Za-z_][A-Za-z0-9_]*"?\.)?"?[A-Za-z_][A-Za-z0-9_]*"?)\s*\(([^)]+)\)/i);
      if (insertColsMatch?.[1]) {
        for (const colExpr of splitTopLevelSql(insertColsMatch[1])) {
          const colName = colExpr.replaceAll('"', "").trim();
          if (colName && !validCols.has(colName)) {
            diagnostics.push({
              severity: "error",
              code: "sql-unknown-column",
              errorCode: "SC4103",
              ...(input.file ? { file: input.file } : {}),
              line,
              message: `INSERT column "${colName}" does not exist on ${model.schema}.${model.table}.`,
              suggestion: `Available columns: ${[...validCols].join(", ")}`,
            });
          }
        }
      }
    }
  }

  return diagnostics;
}

function effectiveAspectRole(aspect: AspectRefNode): AspectSemanticRole | undefined {
  if (aspect.role !== undefined) return aspect.role;
  const builtin = BUILTIN_ASPECT_INTRINSIC_META[aspect.name];
  if (builtin?.role !== undefined) return builtin.role;
  if (aspect.intrinsicEligibility?.readOnlyOnly === true) return "read-cache";
  return undefined;
}

function isReadCacheAspect(aspect: AspectRefNode): boolean {
  const role = effectiveAspectRole(aspect);
  if (role !== undefined) return role === "read-cache";
  return /^(?:readCache|cache)Aspect$/i.test(aspect.name);
}

function isTelemetryAspect(aspect: AspectRefNode): boolean {
  const role = effectiveAspectRole(aspect);
  if (role !== undefined) return role === "telemetry";
  return /^(?:otel|trace|telemetry)Aspect$/i.test(aspect.name);
}

function isBackpressureAspect(aspect: AspectRefNode): boolean {
  const role = effectiveAspectRole(aspect);
  if (role !== undefined) return role === "backpressure";
  return /^(?:rateLimit|bulkhead|circuitBreaker)Aspect$/i.test(aspect.name);
}

/**
 * Compile-time governance over static aspect attachment and ordering:
 * - `SC4105` error if a ReadCache aspect is bound to a Command or mutating HTTP route.
 * - `SC4106` warning if telemetry/OTel sits inside a rate-limit/bulkhead/circuit-breaker wrapper.
 */
export function lintAspectUsage(graph: ApplicationGraph): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];

  const canAutoReorderDirectAspects = (aspects: readonly AspectRefNode[]): boolean => {
    const names = aspects.map((a) => a.name);
    if (new Set(names).size !== names.length) return false;
    return aspects.every(
      (a) =>
        (a.binding === undefined || a.binding === "explicit")
        && a.declaredBy !== "inherited"
        && a.declaredBy !== "controller"
        && !a.requiredBy,
    );
  };

  const buildTelemetryFirstExpectedOrder = (
    aspects: readonly AspectRefNode[],
    telIdx: number,
    bpIdx: number,
  ): string[] => {
    const names = aspects.map((a) => a.name);
    const [telName] = names.splice(telIdx, 1);
    names.splice(bpIdx, 0, telName!);
    return names;
  };

  for (const mod of graph.modules) {
    for (const cmd of mod.commands) {
      const aspects = cmd.aspects ?? [];
      for (const asp of aspects) {
        if (isReadCacheAspect(asp)) {
          diagnostics.push({
            severity: "error",
            code: "aspect-read-cache-on-write",
            errorCode: "SC4105",
            file: asp.file ?? cmd.file ?? mod.file,
            line: mod.line,
            message: `ReadCache aspect "${asp.name}" cannot be bound to Durable Command "${cmd.name}" (${mod.name}).`,
            suggestion: "Remove read-through caching from write Commands; attach ReadCache aspects only to GET/HEAD read routes.",
          });
        }
      }
      const telIdx = aspects.findIndex(isTelemetryAspect);
      const bpIdx = aspects.findIndex(isBackpressureAspect);
      if (telIdx !== -1 && bpIdx !== -1 && telIdx > bpIdx) {
        const targetFile = cmd.file ?? mod.file;
        diagnostics.push({
          severity: "warn",
          code: "aspect-telemetry-order",
          errorCode: "SC4106",
          file: targetFile,
          line: mod.line,
          message: `Telemetry aspect on Command "${cmd.name}" is ordered inside backpressure aspect "${aspects[bpIdx]!.name}".`,
          suggestion: "Place createOtelAspect outermost (index 0) so rejected rate-limit/circuit-breaker calls are recorded in traces.",
          ...(canAutoReorderDirectAspects(aspects)
            ? {
                fix: {
                  type: "reorder_explicit_aspects",
                  targetFile,
                  ownerKind: "command",
                  ownerClass: cmd.className,
                  expectedOrder: buildTelemetryFirstExpectedOrder(aspects, telIdx, bpIdx),
                },
              }
            : {}),
        });
      }
    }

    for (const job of mod.jobs ?? []) {
      const aspects = job.aspects ?? [];
      for (const asp of aspects) {
        if (isReadCacheAspect(asp)) {
          diagnostics.push({
            severity: "error",
            code: "aspect-read-cache-on-write",
            errorCode: "SC4105",
            file: asp.file ?? job.file ?? mod.file,
            ...(job.line !== undefined ? { line: job.line } : {}),
            message: `ReadCache aspect "${asp.name}" cannot be bound to background Job "${job.name}" (${mod.name}).`,
            suggestion: "Remove read-through caching from background Jobs; attach ReadCache aspects only to GET/HEAD read routes.",
          });
        }
      }
      const telIdx = aspects.findIndex(isTelemetryAspect);
      const bpIdx = aspects.findIndex(isBackpressureAspect);
      if (telIdx !== -1 && bpIdx !== -1 && telIdx > bpIdx) {
        const targetFile = job.file ?? mod.file;
        diagnostics.push({
          severity: "warn",
          code: "aspect-telemetry-order",
          errorCode: "SC4106",
          file: targetFile,
          ...(job.line !== undefined ? { line: job.line } : {}),
          message: `Telemetry aspect on Job "${job.name}" is ordered inside backpressure aspect "${aspects[bpIdx]!.name}".`,
          suggestion: "Place telemetry/OTel aspect outermost (index 0) so rejected rate-limit/bulkhead/circuit-breaker calls are traced.",
          ...(canAutoReorderDirectAspects(aspects)
            ? {
                fix: {
                  type: "reorder_explicit_aspects",
                  targetFile,
                  ownerKind: "job",
                  ownerClass: job.className,
                  expectedOrder: buildTelemetryFirstExpectedOrder(aspects, telIdx, bpIdx),
                },
              }
            : {}),
        });
      }
    }

    for (const ctrl of mod.controllers) {
      for (const route of ctrl.routes) {
        const aspects = route.aspects ?? [];
        const isMutatingMethod = route.method !== "GET" && route.method !== "HEAD";
        for (const asp of aspects) {
          if (isMutatingMethod && isReadCacheAspect(asp)) {
            diagnostics.push({
              severity: "error",
              code: "aspect-read-cache-on-write",
              errorCode: "SC4105",
              file: asp.file ?? ctrl.file,
              message: `ReadCache aspect "${asp.name}" cannot be bound to ${route.method} ${route.path}.`,
              suggestion: "Bind ReadCache aspects exclusively to idempotent GET or HEAD routes.",
            });
          }
        }
        const telIdx = aspects.findIndex(isTelemetryAspect);
        const bpIdx = aspects.findIndex(isBackpressureAspect);
        if (telIdx !== -1 && bpIdx !== -1 && telIdx > bpIdx) {
          diagnostics.push({
            severity: "warn",
            code: "aspect-telemetry-order",
            errorCode: "SC4106",
            file: ctrl.file,
            message: `Telemetry aspect on ${route.method} ${route.path} is ordered inside "${aspects[bpIdx]!.name}".`,
            suggestion: "Place telemetry/OTel aspect first in the route aspects array so 429/503 rejections are traced.",
            ...(canAutoReorderDirectAspects(aspects)
              ? {
                  fix: {
                    type: "reorder_explicit_aspects",
                    targetFile: ctrl.file,
                    ownerKind: "route",
                    ownerClass: ctrl.className,
                    routeHandler: route.handler,
                    expectedOrder: buildTelemetryFirstExpectedOrder(aspects, telIdx, bpIdx),
                  },
                }
              : {}),
          });
        }
      }
    }
  }

  return diagnostics;
}

/**
 * Compile-time governance for Effect error contracts (`SC4107`):
 * - Rejects conflicting `outcomeUnknown: true` + `retryable: true` mappings (write retry violation).
 * - Warns when an Effect-governed route bound to a `@Command` lacks any error mappings.
 */
export function lintEffectErrorExhaustiveness(graph: ApplicationGraph): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];

  for (const mod of graph.modules) {
    for (const ctrl of mod.controllers) {
      for (const route of ctrl.routes) {
        if (!route.effect?.required) continue;
        const errors = route.effect.errors ?? [];
        for (const errMap of errors) {
          if (errMap.outcomeUnknown && errMap.retryable) {
            diagnostics.push({
              severity: "error",
              code: "effect-error-governance",
              errorCode: "SC4107",
              file: ctrl.file,
              message: `Route ${route.method} ${route.path} error mapping "${errMap.tag}" cannot mark both outcomeUnknown=true and retryable=true.`,
              suggestion: "Remove retryable=true when outcomeUnknown=true; reconcile unknown external outcomes via receipt recovery instead of retrying.",
            });
          }
        }
        if (route.command && route.effect.errors === undefined) {
          diagnostics.push({
            severity: "warn",
            code: "effect-error-governance",
            errorCode: "SC4107",
            file: ctrl.file,
            message: `Effect-governed Command route ${route.method} ${route.path} (${route.command}) declares no typed Effect error mappings.`,
            suggestion: "Map domain/command errors in effect.errors so callers receive deterministic HTTP status codes and OpenAPI error schemas.",
          });
        }
      }
    }
  }

  return diagnostics;
}
