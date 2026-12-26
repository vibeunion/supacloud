import { createHash } from "node:crypto";
import type { DataCatalogDocument } from "./data-catalog";
import { canonical, digest } from "./delivery-files";
import {
  appendTrustPath,
  buildCatalogFieldTrustPlan,
  unwrapTwoBranchNullableSchema,
  type FieldTrustDescriptor,
  type ScalarFieldTrustDescriptor,
} from "./response-serializer-aot";
import {
  expandNonRecursiveJsonRefs,
  extractCatalogRouteSchemas,
  inspectAotCoverage,
  routeReturnProvenanceKey,
  routeSchemaGraphKey,
} from "./route-schema-aot";
import type { ApplicationGraph, RouteReturnProvenanceNode } from "./types";
import type { TSchema } from "typebox";
import { joinRoutePaths } from "./util";

export interface ManualTrustedRouteAxiom {
  readonly kind: "user-axiom";
  readonly module: string;
  readonly controller: string;
  readonly handler: string;
  readonly method: string;
  readonly path: string;
  readonly contractResponse: "trusted-json" | "native-json" | "binary" | "stream";
  readonly evidence: string | null;
  readonly file?: string;
}

export interface AutoPromotedFieldProofEntry {
  readonly jsonPath: string;
  readonly catalogModel: string;
  readonly catalogField?: string;
  readonly proofKind: "catalog-row-projection" | "catalog-column-invariant";
  readonly elidedChecks: readonly string[];
  readonly retainedResidualChecks: readonly string[];
  readonly dateEncoding?: "date-time" | "date";
}

export interface AutoPromotedRouteProof {
  readonly kind: "compiler-catalog-proof";
  readonly module: string;
  readonly controller: string;
  readonly handler: string;
  readonly method: string;
  readonly path: string;
  readonly selector: string;
  readonly schemaSymbol: string;
  readonly catalogDigest: string;
  readonly fieldProofs: readonly AutoPromotedFieldProofEntry[];
}

export interface OpaqueBoundaryAxiom {
  readonly owner: string;
  readonly boundary: string;
  readonly schemaSymbol: string;
  readonly file?: string;
}

export interface SkippedAspectAxiom {
  readonly owner: string;
  readonly aspect: string;
  readonly reason: string;
  readonly file?: string;
  readonly line?: number;
}

export interface ExternalBoundaryAxiom {
  readonly module: string;
  readonly command: string;
  readonly className: string;
  readonly rpc: string | null;
  readonly externalBranchCount: number;
  readonly branchesFallback: "reject" | "command";
  readonly file?: string;
}

export interface AotFallbackAxiom {
  readonly owner: string;
  readonly boundary: string;
  readonly schemaSymbol: string;
  readonly reason: string;
}

export interface TrustAxiomsManifest {
  readonly version: 1;
  readonly digest: string;
  readonly catalogDigest: string | null;
  readonly summary: {
    readonly manualAxiomCount: number;
    readonly autoPromotedRouteCount: number;
    readonly autoPromotedFieldCount: number;
    readonly opaqueBoundaryCount: number;
    readonly skippedAspectCount: number;
    readonly externalBoundaryCount: number;
    readonly aotFallbackCount: number;
  };
  /** Unproved developer assertions that bypass framework checks (`trusted-json`, `native-json`, etc.). */
  readonly manualTrustedRoutes: readonly ManualTrustedRouteAxiom[];
  /** Machine-checked field-level proofs derived from ZModel DataCatalogDocument + TS return provenance. */
  readonly autoPromotedRoutes: readonly AutoPromotedRouteProof[];
  /** Explicitly declared `Type.Any` / `Type.Unknown` schema boundaries. */
  readonly opaqueBoundaries: readonly OpaqueBoundaryAxiom[];
  /** Default governance aspects skipped via `skipAspects: [{ name, reason }]`. */
  readonly skippedAspects: readonly SkippedAspectAxiom[];
  /** Commands delegating persistence to named RPC adapters or external command boundaries. */
  readonly externalBoundaries: readonly ExternalBoundaryAxiom[];
  /** Routes or jobs that fell back from static AOT codegen to runtime interpretation. */
  readonly aotFallbacks: readonly AotFallbackAxiom[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unescapeTrustPathSegment(segment: string): string {
  return segment.replaceAll("~1", "/").replaceAll("~0", "~");
}

function unwrapNullableLeafSchema(raw: Record<string, unknown>): Record<string, unknown> {
  return unwrapTwoBranchNullableSchema(raw);
}

function resolveSchemaNodeAtTrustPath(
  rootSchema: Record<string, unknown>,
  trustPath: string,
): Record<string, unknown> | undefined {
  if (trustPath === "" || trustPath === "/") return rootSchema;
  const segments = trustPath.split("/").slice(1);
  let current: Record<string, unknown> | undefined = rootSchema;
  for (const rawSeg of segments) {
    if (!current) return undefined;
    const node = unwrapNullableLeafSchema(current);
    if (rawSeg === "*") {
      const items = node["items"];
      current = isPlainRecord(items) ? items : undefined;
      continue;
    }
    const seg = unescapeTrustPathSegment(rawSeg);
    const props = node["properties"];
    current = isPlainRecord(props) && isPlainRecord(props[seg]) ? props[seg] : undefined;
  }
  return current ? unwrapNullableLeafSchema(current) : undefined;
}

function summarizeElidedChecks(desc: FieldTrustDescriptor): readonly string[] {
  if (desc.kind === "catalog-row") {
    return [`guaranteedOwnKeys(${String(desc.guaranteedOwnKeys.size)})`];
  }
  const elided: string[] = [];
  if (desc.elideFormat) elided.push(`format:${desc.elideFormat}`);
  if (desc.elideMinLength) elided.push("minLength");
  if (desc.elideMaxLength) elided.push("maxLength");
  if (desc.elideEnumCheck) elided.push("enumMembership");
  if (desc.elideMinBound) elided.push("int4Minimum");
  if (desc.elideMaxBound) elided.push("int4Maximum");
  if (desc.guaranteedJsonSafeAscii) elided.push("jsonStringEscapeScan");
  return elided;
}

function summarizeRetainedResidualChecks(
  desc: FieldTrustDescriptor,
  leafSchema: Record<string, unknown> | undefined,
): readonly string[] {
  if (!leafSchema) return [];
  if (desc.kind === "catalog-row") {
    const retained: string[] = [];
    if (leafSchema["additionalProperties"] === false) {
      retained.push("strictAdditionalPropertiesProjection");
    }
    const props = isPlainRecord(leafSchema["properties"]) ? leafSchema["properties"] : {};
    const required = Array.isArray(leafSchema["required"]) ? leafSchema["required"] : [];
    for (const reqKey of required) {
      if (typeof reqKey === "string" && !desc.guaranteedOwnKeys.has(reqKey) && reqKey in props) {
        retained.push(`required:${appendTrustPath("", reqKey)}`);
      }
    }
    return retained;
  }

  const scalar: ScalarFieldTrustDescriptor = desc;
  const retained: string[] = [];
  if (typeof leafSchema["format"] === "string" && scalar.elideFormat !== leafSchema["format"]) {
    retained.push(`format:${leafSchema["format"]}`);
  }
  if (typeof leafSchema["pattern"] === "string") {
    retained.push("pattern");
  }
  if (typeof leafSchema["minLength"] === "number" && !scalar.elideMinLength) {
    retained.push(`minLength:${String(leafSchema["minLength"])}`);
  }
  if (typeof leafSchema["maxLength"] === "number" && !scalar.elideMaxLength) {
    retained.push(`maxLength:${String(leafSchema["maxLength"])}`);
  }
  if (leafSchema["type"] === "integer") {
    retained.push("integerFinite");
  } else if (leafSchema["type"] === "number") {
    retained.push("numberFinite");
  }
  if (typeof leafSchema["minimum"] === "number" && !scalar.elideMinBound) {
    retained.push(`minimum:${String(leafSchema["minimum"])}`);
  }
  if (typeof leafSchema["maximum"] === "number" && !scalar.elideMaxBound) {
    retained.push(`maximum:${String(leafSchema["maximum"])}`);
  }
  if (typeof leafSchema["exclusiveMinimum"] === "number") {
    retained.push(`exclusiveMinimum:${String(leafSchema["exclusiveMinimum"])}`);
  }
  if (typeof leafSchema["exclusiveMaximum"] === "number") {
    retained.push(`exclusiveMaximum:${String(leafSchema["exclusiveMaximum"])}`);
  }
  const hasEnum =
    Array.isArray(leafSchema["enum"])
    || (Array.isArray(leafSchema["anyOf"])
      && leafSchema["anyOf"].every((b: unknown) => isPlainRecord(b) && typeof b["const"] === "string"));
  if (hasEnum && !scalar.elideEnumCheck) {
    retained.push("subsetEnumMembership");
  }
  return retained;
}

function isSuccessSelector(selector: string): boolean {
  if (selector === "2XX" || selector === "2xx") return true;
  if (/^\d{3}$/.test(selector)) {
    const code = Number(selector);
    return code >= 200 && code < 300;
  }
  return false;
}

export interface BuildTrustAxiomsOptions {
  readonly catalog?: DataCatalogDocument;
}

export function buildTrustAxiomsManifest(
  graph: ApplicationGraph,
  options: BuildTrustAxiomsOptions = {},
): TrustAxiomsManifest {
  const catalog = options.catalog;
  const catalogDigest = catalog ? digest(canonical(catalog)) : null;
  const catalogSchemas = catalog ? extractCatalogRouteSchemas(catalog) : undefined;
  const externalRefIndex = new Map<string, TSchema>();
  if (catalogSchemas) {
    for (const [sym, schema] of catalogSchemas.entries()) {
      externalRefIndex.set(sym, schema);
    }
  }
  for (const [graphKey, raw] of Object.entries(graph.routeSchemas ?? {})) {
    if (!isPlainRecord(raw)) continue;
    const colon = graphKey.lastIndexOf(":");
    const sym = colon >= 0 ? graphKey.slice(colon + 1) : graphKey;
    if (sym.length > 0 && !externalRefIndex.has(sym)) {
      externalRefIndex.set(sym, raw as TSchema);
    }
    const schemaId = raw["$id"];
    if (typeof schemaId === "string" && schemaId.length > 0) {
      externalRefIndex.set(schemaId, raw as TSchema);
    }
  }

  const manualTrustedRoutes: ManualTrustedRouteAxiom[] = [];
  const autoPromotedRoutes: AutoPromotedRouteProof[] = [];
  const opaqueBoundaries: OpaqueBoundaryAxiom[] = [];
  const skippedAspects: SkippedAspectAxiom[] = [];
  const externalBoundaries: ExternalBoundaryAxiom[] = [];

  for (const mod of graph.modules) {
    for (const cmd of mod.commands) {
      for (const skip of cmd.skipAspects ?? []) {
        skippedAspects.push({
          owner: `command:${mod.name}.${cmd.name}`,
          aspect: skip.name,
          reason: skip.reason,
          ...(skip.file === undefined ? {} : { file: skip.file }),
          ...(skip.line === undefined ? {} : { line: skip.line }),
        });
      }
      const externalBranchCount = (cmd.branches ?? []).filter((b) => b.boundary === "external").length;
      if (cmd.rpc !== undefined || externalBranchCount > 0 || cmd.branchesFallback === "command") {
        externalBoundaries.push({
          module: mod.name,
          command: cmd.name,
          className: cmd.className,
          rpc: cmd.rpc ?? null,
          externalBranchCount,
          branchesFallback: cmd.branchesFallback ?? "reject",
          ...(cmd.file === undefined ? {} : { file: cmd.file }),
        });
      }
    }

    for (const job of mod.jobs ?? []) {
      for (const skip of job.skipAspects ?? []) {
        skippedAspects.push({
          owner: `job:${mod.name}.${job.name}`,
          aspect: skip.name,
          reason: skip.reason,
          ...(skip.file === undefined ? {} : { file: skip.file }),
          ...(skip.line === undefined ? {} : { line: skip.line }),
        });
      }
      for (const boundary of ["input", "output"] as const) {
        if (job.schemaKinds?.[boundary] === "opaque") {
          opaqueBoundaries.push({
            owner: `job:${mod.name}.${job.name}`,
            boundary,
            schemaSymbol: job[boundary] ?? boundary,
          });
        }
      }
    }

    for (const ctrl of mod.controllers) {
      for (const route of ctrl.routes) {
        const fullPath = joinRoutePaths(ctrl.path, route.path);
        const routeOwner = `route:${route.method} ${fullPath}`;

        for (const skip of route.skipAspects ?? []) {
          skippedAspects.push({
            owner: routeOwner,
            aspect: skip.name,
            reason: skip.reason,
            ...(skip.file === undefined ? {} : { file: skip.file }),
            ...(skip.line === undefined ? {} : { line: skip.line }),
          });
        }

        for (const boundary of ["body", "params", "query", "headers", "cookie", "ndjson"] as const) {
          if (route.schemaKinds?.[boundary] === "opaque") {
            const sym = route[boundary];
            opaqueBoundaries.push({
              owner: routeOwner,
              boundary,
              schemaSymbol: typeof sym === "string" ? sym : boundary,
              ...(ctrl.file === undefined ? {} : { file: ctrl.file }),
            });
          }
        }
        if (route.schemaKinds?.response === "opaque") {
          if (route.responses && Object.keys(route.responses).length > 0) {
            for (const [sel, rSym] of Object.entries(route.responses)) {
              const skipKey = routeSchemaGraphKey(ctrl.schemaImports?.[rSym], rSym);
              if (graph.routeSchemaSkips?.[skipKey] === "opaque") {
                opaqueBoundaries.push({
                  owner: routeOwner,
                  boundary: `responses.${sel}`,
                  schemaSymbol: rSym,
                  ...(ctrl.file === undefined ? {} : { file: ctrl.file }),
                });
              }
            }
          } else {
            opaqueBoundaries.push({
              owner: routeOwner,
              boundary: "response",
              schemaSymbol: "response",
              ...(ctrl.file === undefined ? {} : { file: ctrl.file }),
            });
          }
        }
        if (typeof route.sse === "string" && route.schemaKinds?.sse === "opaque") {
          opaqueBoundaries.push({
            owner: routeOwner,
            boundary: "sse",
            schemaSymbol: route.sse,
            ...(ctrl.file === undefined ? {} : { file: ctrl.file }),
          });
        } else if (route.sse && typeof route.sse === "object" && route.schemaKinds?.sse === "opaque") {
          for (const [eventName, evSym] of Object.entries(route.sse)) {
            const skipKey = routeSchemaGraphKey(ctrl.schemaImports?.[evSym], evSym);
            if (graph.routeSchemaSkips?.[skipKey] === "opaque") {
              opaqueBoundaries.push({
                owner: routeOwner,
                boundary: `sse.${eventName}`,
                schemaSymbol: evSym,
                ...(ctrl.file === undefined ? {} : { file: ctrl.file }),
              });
            }
          }
        }

        const respContract = route.contract?.response;
        if (
          respContract === "trusted-json"
          || respContract === "native-json"
          || respContract === "binary"
          || respContract === "stream"
        ) {
          manualTrustedRoutes.push({
            kind: "user-axiom",
            module: mod.name,
            controller: ctrl.className,
            handler: route.handler,
            method: route.method,
            path: fullPath,
            contractResponse: respContract,
            evidence: route.contract?.evidence ?? null,
            ...(ctrl.file === undefined ? {} : { file: ctrl.file }),
          });
          continue;
        }

        if (catalog && catalogDigest && graph.routeReturnProvenance) {
          const prov = graph.routeReturnProvenance[routeReturnProvenanceKey(ctrl, route)];
          if (!prov) continue;

          const isStreamingRoute = route.sse !== undefined || route.ndjson !== undefined;
          const candidates: Array<{ selector: string; symbol: string; prov: RouteReturnProvenanceNode }> = [];
          if (!isStreamingRoute && route.nativeResponse !== true && prov.kind !== "sse-events") {
            if (route.responses && Object.keys(route.responses).length > 0) {
              for (const [sel, sym] of Object.entries(route.responses)) {
                if (isSuccessSelector(sel)) {
                  candidates.push({ selector: sel, symbol: sym, prov });
                }
              }
            }
          }
          if (route.ndjson && prov.kind !== "sse-events") {
            candidates.push({ selector: "ndjson", symbol: route.ndjson, prov });
          }
          if (typeof route.sse === "string" && prov.kind !== "sse-events") {
            candidates.push({ selector: "sse", symbol: route.sse, prov });
          } else if (route.sse && typeof route.sse === "object" && prov.kind === "sse-events") {
            for (const [eventName, sym] of Object.entries(route.sse).sort(([a], [b]) => a.localeCompare(b))) {
              const eventProv = prov.events[eventName];
              if (eventProv) {
                candidates.push({ selector: `sse.${eventName}`, symbol: sym, prov: eventProv });
              }
            }
          }

          for (const cand of candidates) {
            const schemaKey = routeSchemaGraphKey(ctrl.schemaImports?.[cand.symbol], cand.symbol);
            const raw = graph.routeSchemas?.[schemaKey] ?? catalogSchemas?.get(cand.symbol);
            const expanded = raw ? expandNonRecursiveJsonRefs(raw, externalRefIndex) : undefined;
            if (!expanded) continue;

            const plan = buildCatalogFieldTrustPlan(expanded, cand.prov, catalog);
            if (plan.size === 0) continue;

            const expandedRecord = isPlainRecord(expanded) ? expanded : undefined;
            const fieldProofs: AutoPromotedFieldProofEntry[] = [...plan.entries()]
              .sort(([a], [b]) => a.localeCompare(b, "en"))
              .map(([jsonPath, desc]) => {
                const leafSchema = expandedRecord ? resolveSchemaNodeAtTrustPath(expandedRecord, jsonPath) : undefined;
                return {
                  jsonPath: jsonPath === "" ? "/" : jsonPath,
                  catalogModel: desc.model,
                  ...(desc.kind === "catalog-scalar" ? { catalogField: desc.field } : {}),
                  proofKind:
                    desc.kind === "catalog-row"
                      ? ("catalog-row-projection" as const)
                      : ("catalog-column-invariant" as const),
                  elidedChecks: summarizeElidedChecks(desc),
                  retainedResidualChecks: summarizeRetainedResidualChecks(desc, leafSchema),
                  ...(desc.kind === "catalog-scalar" && desc.dateEncoding !== undefined
                    ? { dateEncoding: desc.dateEncoding }
                    : {}),
                };
              });

            autoPromotedRoutes.push({
              kind: "compiler-catalog-proof",
              module: mod.name,
              controller: ctrl.className,
              handler: route.handler,
              method: route.method,
              path: fullPath,
              selector: cand.selector,
              schemaSymbol: cand.symbol,
              catalogDigest,
              fieldProofs,
            });
          }
        }
      }
    }
  }

  const coverage = inspectAotCoverage(graph, catalog ? { catalog } : {});
  const aotFallbacks: AotFallbackAxiom[] = [
    ...coverage.routes.flatMap((r) =>
      r.fallbacks.map((fb) => ({
        owner: `route:${r.method} ${r.path}`,
        boundary: fb.boundary,
        schemaSymbol: fb.symbol,
        reason: fb.reason,
      })),
    ),
    ...coverage.jobs.flatMap((j) =>
      j.fallbacks.map((fb) => ({
        owner: `job:${j.module}.${j.job}`,
        boundary: fb.boundary,
        schemaSymbol: fb.symbol,
        reason: fb.reason,
      })),
    ),
  ];

  const compareStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  manualTrustedRoutes.sort(
    (a, b) => compareStr(a.path, b.path) || compareStr(a.method, b.method) || compareStr(a.handler, b.handler),
  );
  autoPromotedRoutes.sort(
    (a, b) =>
      compareStr(a.path, b.path)
      || compareStr(a.method, b.method)
      || compareStr(a.selector, b.selector)
      || compareStr(a.handler, b.handler),
  );
  opaqueBoundaries.sort(
    (a, b) => compareStr(a.owner, b.owner) || compareStr(a.boundary, b.boundary) || compareStr(a.schemaSymbol, b.schemaSymbol),
  );
  skippedAspects.sort(
    (a, b) => compareStr(a.owner, b.owner) || compareStr(a.aspect, b.aspect) || (a.line ?? 0) - (b.line ?? 0),
  );
  externalBoundaries.sort(
    (a, b) => compareStr(a.module, b.module) || compareStr(a.command, b.command),
  );
  aotFallbacks.sort(
    (a, b) => compareStr(a.owner, b.owner) || compareStr(a.boundary, b.boundary) || compareStr(a.schemaSymbol, b.schemaSymbol),
  );

  const summary = {
    manualAxiomCount: manualTrustedRoutes.length,
    autoPromotedRouteCount: autoPromotedRoutes.length,
    autoPromotedFieldCount: autoPromotedRoutes.reduce((sum, r) => sum + r.fieldProofs.length, 0),
    opaqueBoundaryCount: opaqueBoundaries.length,
    skippedAspectCount: skippedAspects.length,
    externalBoundaryCount: externalBoundaries.length,
    aotFallbackCount: aotFallbacks.length,
  };

  const corePayload = {
    version: 1 as const,
    catalogDigest,
    summary,
    manualTrustedRoutes,
    autoPromotedRoutes,
    opaqueBoundaries,
    skippedAspects,
    externalBoundaries,
    aotFallbacks,
  };

  const manifestDigest = createHash("sha256").update(canonical(corePayload)).digest("hex");
  return {
    version: 1,
    digest: manifestDigest,
    catalogDigest,
    summary,
    manualTrustedRoutes,
    autoPromotedRoutes,
    opaqueBoundaries,
    skippedAspects,
    externalBoundaries,
    aotFallbacks,
  };
}

export function renderTrustAxiomsManifest(
  graph: ApplicationGraph,
  options: BuildTrustAxiomsOptions = {},
): string {
  return `${JSON.stringify(buildTrustAxiomsManifest(graph, options), null, 2)}\n`;
}
