import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { DataCatalogDocument } from "./data-catalog";
import {
  expandNonRecursiveJsonRefs,
  inspectAotCoverage,
  routeSchemaGraphKey,
  type AotCoverageReport,
} from "./route-schema-aot";
import type { ApplicationGraph, Diagnostic, GovernanceProfileName } from "./types";
import { joinRoutePaths } from "./util";

export interface GovernanceRatchetResult {
  readonly ok: boolean;
  readonly skipped?: boolean;
  readonly diagnostics: readonly Diagnostic[];
}

export interface SchemaWeakeningFinding {
  readonly owner: string;
  readonly boundary: "input" | "output";
  readonly schemaSymbol: string;
  readonly jsonPath: string;
  readonly reason: string;
  readonly file?: string;
}

export interface GovernanceRatchetInput {
  readonly baseConfigSource?: string;
  readonly currentConfigSource?: string;
  readonly baseTsconfigSource?: string;
  readonly currentTsconfigSource?: string;
  readonly changedFiles?: readonly string[];
  readonly deletedFiles?: readonly string[];
  readonly diffAddedLinesByFile?: Readonly<Record<string, readonly string[]>>;
  /** Optional baseline and current ApplicationGraph for SC4234 (schema) & SC4235 (AOT/trust) ratchets. */
  readonly baseGraph?: ApplicationGraph;
  readonly currentGraph?: ApplicationGraph;
  readonly baseCatalog?: DataCatalogDocument;
  readonly currentCatalog?: DataCatalogDocument;
  /** Optional precomputed AOT coverage reports (used when graphs are omitted or pre-inspected). */
  readonly baseAotCoverage?: AotCoverageReport;
  readonly currentAotCoverage?: AotCoverageReport;
  /** Explicit route keys (`"GET /orders/fast"`) or job keys (`"job:orders.sync"`) waived from SC4234/SC4235. */
  readonly waivedContractOwners?: ReadonlySet<string> | readonly string[];
  /** Baseline and current test file contents keyed by relative file path for SC4236 assertion anti-weakening. */
  readonly baseTestSourcesByFile?: Readonly<Record<string, string>>;
  readonly currentTestSourcesByFile?: Readonly<Record<string, string>>;
}

const GOVERNANCE_RANK: Readonly<Record<GovernanceProfileName, number>> = {
  starter: 1,
  standard: 2,
  enterprise: 3,
};

const DB_MODE_RANK: Readonly<Record<string, number>> = {
  off: 0,
  check: 1,
  enforce: 2,
};

const DB_OWNERSHIP_RANK: Readonly<Record<string, number>> = {
  off: 0,
  assist: 1,
  enforce: 2,
};

function parseConfigProfile(source: string): GovernanceProfileName | undefined {
  const match = /\bgovernance\s*:\s*["'](starter|standard|enterprise)["']/.exec(source);
  return match?.[1] as GovernanceProfileName | undefined;
}

function parseBooleanSetting(source: string, key: string): boolean | undefined {
  const match = new RegExp(`\\b${key}\\s*:\\s*(true|false)\\b`).exec(source);
  if (!match) return undefined;
  return match[1] === "true";
}

function parseDbGovernanceField(source: string, field: "mode" | "ownership"): string | undefined {
  const blockMatch = /\bdatabaseGovernance\s*:\s*\{([^}]*)\}/s.exec(source);
  if (!blockMatch) return undefined;
  const fieldMatch = new RegExp(`\\b${field}\\s*:\\s*["'](off|check|assist|enforce)["']`).exec(blockMatch[1] ?? "");
  return fieldMatch?.[1];
}

function hasNonEmptyArraySetting(source: string, key: string): { present: boolean; empty: boolean } {
  const match = new RegExp(`\\b${key}\\s*:\\s*\\[([\\s\\S]*?)\\]`).exec(source);
  if (!match) return { present: false, empty: false };
  return { present: true, empty: (match[1] ?? "").trim().length === 0 };
}

function hasDefaultAspectsSetting(source: string): { present: boolean; empty: boolean } {
  const match = /\bdefaultAspects\s*:\s*\{([^}]*)\}/s.exec(source);
  if (!match) return { present: false, empty: false };
  return { present: true, empty: (match[1] ?? "").trim().length === 0 };
}

function hasNonEmptyObjectSetting(source: string, key: string): { present: boolean; empty: boolean } {
  const match = new RegExp(`\\b${key}\\s*:\\s*\\{([^}]*)\\}`, "s").exec(source);
  if (!match) return { present: false, empty: false };
  return { present: true, empty: (match[1] ?? "").trim().length === 0 };
}

function stripJsonComments(raw: string): string {
  return raw
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/,\s*([}\]])/g, "$1");
}

function parseTsCompilerOptions(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(stripJsonComments(raw)) as { compilerOptions?: unknown };
    if (parsed && typeof parsed.compilerOptions === "object" && parsed.compilerOptions !== null) {
      return parsed.compilerOptions as Record<string, unknown>;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

const STRICT_TS_FLAGS = [
  "strict",
  "noUncheckedIndexedAccess",
  "exactOptionalPropertyTypes",
  "noImplicitOverride",
  "useUnknownInCatchVariables",
] as const;

function isMigrationFile(filePath: string): boolean {
  const norm = filePath.replaceAll("\\", "/").replace(/^\.\//, "");
  return (norm.startsWith("supabase/migrations/") || norm.startsWith("migrations/")) && norm.endsWith(".sql");
}

function isTestTsFile(filePath: string): boolean {
  const norm = filePath.replaceAll("\\", "/").replace(/^\.\//, "");
  return /\.(?:test|spec)\.(?:ts|mts|cts|tsx)$/.test(norm);
}

function isProductionTsFile(filePath: string): boolean {
  const norm = filePath.replaceAll("\\", "/").replace(/^\.\//, "");
  if (
    /(?:^|\/)(?:generated|dist|node_modules|tests?|__tests__|fixtures)\//.test(norm)
    || /\.(?:test|spec|d)\.(?:ts|mts|cts|tsx)$/.test(norm)
  ) {
    return false;
  }
  return (
    norm.startsWith("src/")
    || norm.startsWith("web/src/")
    || /^packages\/[^/]+\/src\//.test(norm)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOpaqueSchemaObject(node: Record<string, unknown>): boolean {
  const kind = node["~kind"];
  if (kind === "Any" || kind === "Unknown") return true;
  return Object.keys(node).length === 0;
}

function extractStringLiteralDomain(node: Record<string, unknown>): ReadonlySet<string> | undefined {
  if (
    Array.isArray(node["enum"])
    && node["enum"].length > 0
    && node["enum"].every((v: unknown): v is string => typeof v === "string")
  ) {
    return new Set<string>(node["enum"]);
  }
  if (Array.isArray(node["anyOf"])) {
    const branches = node["anyOf"].filter((b: unknown): b is Record<string, unknown> => isRecord(b));
    if (branches.length > 0 && branches.every((b) => typeof b["const"] === "string")) {
      return new Set<string>(branches.map((b) => String(b["const"])));
    }
  }
  return undefined;
}

function allowsNullBranch(node: Record<string, unknown>): boolean {
  if (node["type"] === "null" || node["nullable"] === true) return true;
  if (Array.isArray(node["anyOf"])) {
    return node["anyOf"].some((b: unknown) => isRecord(b) && b["type"] === "null");
  }
  return false;
}

function unwrapTwoBranchNullable(node: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(node["anyOf"])) return node;
  const branches = node["anyOf"].filter((b: unknown): b is Record<string, unknown> => isRecord(b));
  if (branches.length !== 2) return node;
  const [first, second] = branches;
  if (!first || !second) return node;
  if (first["type"] === "null" && second["type"] !== "null") return second;
  if (second["type"] === "null" && first["type"] !== "null") return first;
  return node;
}

/**
 * Checks directional contract evolution between a baseline and current JSON Schema:
 * - Output contracts are covariant (`current <: base`): cannot widen types/bounds, make non-null fields nullable,
 *   drop `additionalProperties: false`, drop `format`/`pattern`, or remove required fields.
 * - Input contracts are contravariant on caller obligations and cannot drop boundary validation invariants
 *   (`Type.Any` widening, removing `additionalProperties: false`, removing `format`/`pattern`, loosening bounds,
 *   shrinking accepted input enum literals, or adding unversioned required input fields).
 */
export function detectSchemaContractWeakening(
  owner: string,
  boundary: "input" | "output",
  schemaSymbol: string,
  rawBaseInput: object,
  rawCurrentInput: object,
  path = "/",
  file?: string,
): SchemaWeakeningFinding[] {
  const rawBaseSchema: Record<string, unknown> = isRecord(rawBaseInput) ? rawBaseInput : {};
  const rawCurrentSchema: Record<string, unknown> = isRecord(rawCurrentInput) ? rawCurrentInput : {};
  const findings: SchemaWeakeningFinding[] = [];
  const pushFinding = (jsonPath: string, reason: string): void => {
    findings.push({
      owner,
      boundary,
      schemaSymbol,
      jsonPath,
      reason,
      ...(file === undefined ? {} : { file }),
    });
  };

  if (!isOpaqueSchemaObject(rawBaseSchema) && isOpaqueSchemaObject(rawCurrentSchema)) {
    pushFinding(path, "concrete schema widened to opaque Type.Any / Type.Unknown");
    return findings;
  }

  const baseNullable = allowsNullBranch(rawBaseSchema);
  const currNullable = allowsNullBranch(rawCurrentSchema);
  if (boundary === "output" && !baseNullable && currNullable) {
    pushFinding(path, "non-nullable output field widened to nullable");
  } else if (boundary === "input" && baseNullable && !currNullable) {
    pushFinding(path, "nullable input field narrowed to non-nullable, breaking existing callers");
  }

  const baseSchema = unwrapTwoBranchNullable(rawBaseSchema);
  const currentSchema = unwrapTwoBranchNullable(rawCurrentSchema);

  if (!isOpaqueSchemaObject(baseSchema) && isOpaqueSchemaObject(currentSchema)) {
    pushFinding(path, "concrete schema branch widened to opaque Type.Any / Type.Unknown");
    return findings;
  }

  const baseLiterals = extractStringLiteralDomain(baseSchema);
  const currLiterals = extractStringLiteralDomain(currentSchema);
  if (baseLiterals !== undefined) {
    if (currLiterals === undefined) {
      pushFinding(path, `finite literal union [${[...baseLiterals].join(", ")}] widened to arbitrary type`);
      return findings;
    }
    if (boundary === "output") {
      for (const lit of currLiterals) {
        if (!baseLiterals.has(lit)) {
          pushFinding(path, `output enum widened with undeclared literal "${lit}"`);
        }
      }
    } else {
      for (const lit of baseLiterals) {
        if (!currLiterals.has(lit)) {
          pushFinding(path, `input enum dropped previously accepted literal "${lit}"`);
        }
      }
    }
  }

  if (baseSchema["type"] !== undefined && baseSchema["type"] !== currentSchema["type"]) {
    pushFinding(
      path,
      `type changed from ${JSON.stringify(baseSchema["type"])} to ${JSON.stringify(currentSchema["type"])}`,
    );
    return findings;
  }

  if (baseSchema["additionalProperties"] === false && currentSchema["additionalProperties"] !== false) {
    pushFinding(path, "removed additionalProperties: false boundary seal");
  }

  for (const key of ["format", "pattern"] as const) {
    if (typeof baseSchema[key] === "string" && currentSchema[key] !== baseSchema[key]) {
      pushFinding(
        path,
        `removed or altered ${key} constraint (${JSON.stringify(baseSchema[key])} -> ${JSON.stringify(currentSchema[key])})`,
      );
    }
  }

  for (const minKey of ["minimum", "exclusiveMinimum", "minLength", "minItems"] as const) {
    if (typeof baseSchema[minKey] === "number") {
      const currVal = currentSchema[minKey];
      if (typeof currVal !== "number" || currVal < baseSchema[minKey]) {
        pushFinding(
          path,
          `lower bound ${minKey} weakened from ${String(baseSchema[minKey])} to ${String(currVal)}`,
        );
      }
    }
  }

  for (const maxKey of ["maximum", "exclusiveMaximum", "maxLength", "maxItems"] as const) {
    if (typeof baseSchema[maxKey] === "number") {
      const currVal = currentSchema[maxKey];
      if (typeof currVal !== "number" || currVal > baseSchema[maxKey]) {
        pushFinding(
          path,
          `upper bound ${maxKey} widened from ${String(baseSchema[maxKey])} to ${String(currVal)}`,
        );
      }
    }
  }

  if (baseSchema["type"] === "object") {
    const baseReq = new Set<string>(
      Array.isArray(baseSchema["required"])
        ? baseSchema["required"].filter((k: unknown): k is string => typeof k === "string")
        : [],
    );
    const currReq = new Set<string>(
      Array.isArray(currentSchema["required"])
        ? currentSchema["required"].filter((k: unknown): k is string => typeof k === "string")
        : [],
    );

    if (boundary === "output") {
      for (const reqField of baseReq) {
        if (!currReq.has(reqField)) {
          pushFinding(
            `${path === "/" ? "" : path}/${reqField}`,
            `required output property "${reqField}" became optional or was removed`,
          );
        }
      }
    } else {
      for (const reqField of currReq) {
        if (!baseReq.has(reqField)) {
          pushFinding(
            `${path === "/" ? "" : path}/${reqField}`,
            `new required input property "${reqField}" breaks existing callers`,
          );
        }
      }
    }

    const baseProps = isRecord(baseSchema["properties"]) ? baseSchema["properties"] : {};
    const currProps = isRecord(currentSchema["properties"]) ? currentSchema["properties"] : {};
    for (const [propName, baseProp] of Object.entries(baseProps)) {
      if (!isRecord(baseProp)) continue;
      const childPath = `${path === "/" ? "" : path}/${propName}`;
      const currProp = currProps[propName];
      if (!isRecord(currProp)) {
        if (boundary === "output") {
          pushFinding(childPath, `declared output property "${propName}" was removed`);
        }
        continue;
      }
      findings.push(
        ...detectSchemaContractWeakening(owner, boundary, schemaSymbol, baseProp, currProp, childPath, file),
      );
    }
  }

  if (baseSchema["type"] === "array" && isRecord(baseSchema["items"]) && isRecord(currentSchema["items"])) {
    findings.push(
      ...detectSchemaContractWeakening(
        owner,
        boundary,
        schemaSymbol,
        baseSchema["items"],
        currentSchema["items"],
        `${path === "/" ? "" : path}/*`,
        file,
      ),
    );
  }

  return findings;
}

interface CollectedBoundarySchema {
  readonly owner: string;
  readonly boundary: "input" | "output";
  readonly slot: string;
  readonly symbol: string;
  readonly opaque: boolean;
  readonly schema?: Record<string, unknown>;
  readonly file?: string;
}

function collectGraphBoundarySchemas(graph: ApplicationGraph): Map<string, CollectedBoundarySchema> {
  const entries = new Map<string, CollectedBoundarySchema>();
  const resolveExpanded = (
    imports: Readonly<Record<string, string>> | undefined,
    symbol: string,
  ): Record<string, unknown> | undefined => {
    const raw = graph.routeSchemas?.[routeSchemaGraphKey(imports?.[symbol], symbol)];
    if (!raw) return undefined;
    const expanded = expandNonRecursiveJsonRefs(raw);
    return isRecord(expanded) ? expanded : raw;
  };

  for (const mod of graph.modules) {
    for (const ctrl of mod.controllers) {
      for (const route of ctrl.routes) {
        const owner = `${route.method} ${joinRoutePaths(ctrl.path, route.path)}`;
        for (const field of ["body", "params", "query", "headers", "cookie"] as const) {
          const sym = route[field];
          if (!sym) continue;
          const opaque = route.schemaKinds?.[field] === "opaque";
          const schema = opaque ? undefined : resolveExpanded(ctrl.schemaImports, sym);
          entries.set(`${owner}::${field}`, {
            owner,
            boundary: "input",
            slot: field,
            symbol: sym,
            opaque,
            ...(schema === undefined ? {} : { schema }),
            ...(ctrl.file === undefined ? {} : { file: ctrl.file }),
          });
        }
        if (route.responses && Object.keys(route.responses).length > 0) {
          for (const [sel, sym] of Object.entries(route.responses)) {
            const exactKey = routeSchemaGraphKey(ctrl.schemaImports?.[sym], sym);
            const opaque =
              graph.routeSchemaSkips?.[exactKey] === "opaque"
              || (graph.routeSchemas?.[exactKey] === undefined && route.schemaKinds?.response === "opaque");
            const schema = opaque ? undefined : resolveExpanded(ctrl.schemaImports, sym);
            entries.set(`${owner}::responses.${sel}`, {
              owner,
              boundary: "output",
              slot: `responses.${sel}`,
              symbol: sym,
              opaque,
              ...(schema === undefined ? {} : { schema }),
              ...(ctrl.file === undefined ? {} : { file: ctrl.file }),
            });
          }
        } else if (route.response) {
          const opaque = route.schemaKinds?.response === "opaque";
          const schema = opaque ? undefined : resolveExpanded(ctrl.schemaImports, route.response);
          entries.set(`${owner}::response`, {
            owner,
            boundary: "output",
            slot: "response",
            symbol: route.response,
            opaque,
            ...(schema === undefined ? {} : { schema }),
            ...(ctrl.file === undefined ? {} : { file: ctrl.file }),
          });
        }
        if (route.ndjson) {
          const exactKey = routeSchemaGraphKey(ctrl.schemaImports?.[route.ndjson], route.ndjson);
          const opaque = graph.routeSchemaSkips?.[exactKey] === "opaque" || route.schemaKinds?.ndjson === "opaque";
          const schema = opaque ? undefined : resolveExpanded(ctrl.schemaImports, route.ndjson);
          entries.set(`${owner}::ndjson`, {
            owner,
            boundary: "output",
            slot: "ndjson",
            symbol: route.ndjson,
            opaque,
            ...(schema === undefined ? {} : { schema }),
            ...(ctrl.file === undefined ? {} : { file: ctrl.file }),
          });
        }
        if (typeof route.sse === "string") {
          const exactKey = routeSchemaGraphKey(ctrl.schemaImports?.[route.sse], route.sse);
          const opaque = graph.routeSchemaSkips?.[exactKey] === "opaque" || route.schemaKinds?.sse === "opaque";
          const schema = opaque ? undefined : resolveExpanded(ctrl.schemaImports, route.sse);
          entries.set(`${owner}::sse`, {
            owner,
            boundary: "output",
            slot: "sse",
            symbol: route.sse,
            opaque,
            ...(schema === undefined ? {} : { schema }),
            ...(ctrl.file === undefined ? {} : { file: ctrl.file }),
          });
        } else if (route.sse && typeof route.sse === "object") {
          for (const [eventName, sym] of Object.entries(route.sse)) {
            const exactKey = routeSchemaGraphKey(ctrl.schemaImports?.[sym], sym);
            const opaque = graph.routeSchemaSkips?.[exactKey] === "opaque";
            const schema = opaque ? undefined : resolveExpanded(ctrl.schemaImports, sym);
            entries.set(`${owner}::sse.${eventName}`, {
              owner,
              boundary: "output",
              slot: `sse.${eventName}`,
              symbol: sym,
              opaque,
              ...(schema === undefined ? {} : { schema }),
              ...(ctrl.file === undefined ? {} : { file: ctrl.file }),
            });
          }
        }
      }
    }

    for (const job of mod.jobs ?? []) {
      const owner = `job:${mod.name}.${job.name}`;
      for (const field of ["input", "output"] as const) {
        const sym = job[field];
        if (!sym) continue;
        const opaque = job.schemaKinds?.[field] === "opaque";
        const schema = opaque ? undefined : resolveExpanded(job.schemaImports, sym);
        entries.set(`${owner}::${field}`, {
          owner,
          boundary: field,
          slot: field,
          symbol: sym,
          opaque,
          ...(schema === undefined ? {} : { schema }),
        });
      }
    }
  }
  return entries;
}

export function checkSchemaContractRatchet(
  baseGraph: ApplicationGraph,
  currentGraph: ApplicationGraph,
  waivedOwners: ReadonlySet<string> = new Set(),
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const baseMap = collectGraphBoundarySchemas(baseGraph);
  const currMap = collectGraphBoundarySchemas(currentGraph);

  const activeOwners = new Set<string>();
  for (const mod of currentGraph.modules) {
    for (const ctrl of mod.controllers) {
      for (const route of ctrl.routes) {
        activeOwners.add(`${route.method} ${joinRoutePaths(ctrl.path, route.path)}`);
      }
    }
    for (const job of mod.jobs ?? []) {
      activeOwners.add(`job:${mod.name}.${job.name}`);
    }
  }

  for (const [key, baseEntry] of baseMap.entries()) {
    if (!activeOwners.has(baseEntry.owner) || waivedOwners.has(baseEntry.owner)) continue;
    const currEntry = currMap.get(key);
    if (!currEntry) {
      diagnostics.push({
        severity: "error",
        code: "ratchet-schema-contract-weakened",
        errorCode: "SC4234",
        ...(baseEntry.file === undefined ? {} : { file: baseEntry.file }),
        message: `Contract ratchet rejected removal of ${baseEntry.slot} schema "${baseEntry.symbol}" on ${baseEntry.owner}.`,
        suggestion: "Keep the declared boundary schema intact or evolve via a versioned endpoint.",
      });
      continue;
    }

    if (!baseEntry.opaque && currEntry.opaque) {
      diagnostics.push({
        severity: "error",
        code: "ratchet-schema-contract-weakened",
        errorCode: "SC4234",
        ...(currEntry.file === undefined ? {} : { file: currEntry.file }),
        message: `Contract ratchet rejected widening ${baseEntry.slot} schema "${baseEntry.symbol}" on ${baseEntry.owner} to opaque Type.Any / Type.Unknown.`,
        suggestion: "Preserve concrete field contracts instead of bypassing validation with opaque schemas.",
      });
      continue;
    }

    if (baseEntry.schema && currEntry.schema) {
      const findings = detectSchemaContractWeakening(
        baseEntry.owner,
        baseEntry.boundary,
        currEntry.symbol,
        baseEntry.schema,
        currEntry.schema,
        "/",
        currEntry.file,
      );
      for (const finding of findings) {
        diagnostics.push({
          severity: "error",
          code: "ratchet-schema-contract-weakened",
          errorCode: "SC4234",
          ...(finding.file === undefined ? {} : { file: finding.file }),
          message: `Contract ratchet rejected weakening on ${finding.owner} (${baseEntry.slot} ${finding.schemaSymbol} at ${finding.jsonPath}): ${finding.reason}.`,
          suggestion: "Keep existing schema constraints or introduce a versioned contract.",
        });
      }
    }
  }

  return diagnostics;
}

export function checkAotCoverageRatchet(
  baseCoverage: AotCoverageReport,
  currentCoverage: AotCoverageReport,
  waivedOwners: ReadonlySet<string> = new Set(),
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const baseRoutes = new Map(baseCoverage.routes.map((r) => [`${r.method} ${r.path}`, r]));
  const baseJobs = new Map(baseCoverage.jobs.map((j) => [`job:${j.module}.${j.job}`, j]));

  for (const currRoute of currentCoverage.routes) {
    const owner = `${currRoute.method} ${currRoute.path}`;
    if (waivedOwners.has(owner)) continue;
    const baseRoute = baseRoutes.get(owner);
    if (!baseRoute) continue;

    const baseRouteFallbackBoundaries = new Set(baseRoute.fallbacks.map((f) => f.boundary));
    const newRouteFallbacks = currRoute.fallbacks.filter((f) => !baseRouteFallbackBoundaries.has(f.boundary));
    if (newRouteFallbacks.length > 0) {
      const reasons = newRouteFallbacks.map((f) => `${f.boundary}:${f.reason}`).join(", ");
      diagnostics.push({
        severity: "error",
        code: "ratchet-aot-coverage-regressed",
        errorCode: "SC4235",
        message: `AOT ratchet rejected regression on ${owner}: static AOT boundary fell back to runtime interpreter (${reasons}).`,
        suggestion: "Use statically compilable TypeBox constructs instead of runtime codecs or unresolved dynamic schemas.",
      });
    }

    if (baseRoute.executionMode === "direct" && currRoute.executionMode === "pipeline") {
      diagnostics.push({
        severity: "error",
        code: "ratchet-aot-coverage-regressed",
        errorCode: "SC4235",
        message: `AOT ratchet rejected execution regression on ${owner}: zero-overhead "direct" invoker regressed to "pipeline" (${currRoute.pipelineReasons.join(", ")}).`,
        suggestion: "Restore direct AOT invoker eligibility or document an explicit waiver.",
      });
    }

    if (
      baseRoute.serializerTrustMode !== "manual-trusted"
      && currRoute.serializerTrustMode === "manual-trusted"
    ) {
      diagnostics.push({
        severity: "error",
        code: "ratchet-aot-coverage-regressed",
        errorCode: "SC4235",
        message: `AOT ratchet rejected unproved manual contract.response = "trusted-json" on ${owner} (was "${baseRoute.serializerTrustMode ?? "strict"}").`,
        suggestion: "Rely on DataCatalogDocument field-level auto-promotion instead of adding manual trusted-json axioms.",
      });
    }
  }

  for (const currJob of currentCoverage.jobs) {
    const owner = `job:${currJob.module}.${currJob.job}`;
    if (waivedOwners.has(owner)) continue;
    const baseJob = baseJobs.get(owner);
    if (!baseJob) continue;
    const baseJobFallbackBoundaries = new Set(baseJob.fallbacks.map((f) => f.boundary));
    const newJobFallbacks = currJob.fallbacks.filter((f) => !baseJobFallbackBoundaries.has(f.boundary));
    if (newJobFallbacks.length > 0) {
      const reasons = newJobFallbacks.map((f) => `${f.boundary}:${f.reason}`).join(", ");
      diagnostics.push({
        severity: "error",
        code: "ratchet-aot-coverage-regressed",
        errorCode: "SC4235",
        message: `AOT ratchet rejected regression on ${owner}: static AOT job validator fell back to runtime interpreter (${reasons}).`,
        suggestion: "Keep job input/output schemas statically compilable.",
      });
    }
  }

  return diagnostics;
}

function stripCommentsForTestScan(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:\\])\/\/.*$/gm, "$1");
}

function countTestAssertionsAndSkips(source: string): { assertions: number; skips: number } {
  const clean = stripCommentsForTestScan(source);
  const assertionMatches = clean.match(/\b(?:expect|expectTypeOf|assert)\s*\(/g);
  const skipMatches = clean.match(/\b(?:test|it|describe)\s*\.\s*(?:skip|todo|only)\s*\(/g);
  return {
    assertions: assertionMatches?.length ?? 0,
    skips: skipMatches?.length ?? 0,
  };
}

/**
 * Governance Ratchet: prevents AI or contributors from weakening compiler/tsconfig
 * gates, mutating historical SQL migrations, adding suppression escape hatches,
 * widening route/job contracts (`SC4234`), regressing AOT coverage or adding manual
 * `trusted-json` axioms (`SC4235`), or deleting/skipping test assertions (`SC4236`).
 */
export function checkGovernanceRatchet(input: GovernanceRatchetInput): GovernanceRatchetResult {
  const diagnostics: Diagnostic[] = [];

  if (input.baseConfigSource !== undefined && input.currentConfigSource !== undefined) {
    const base = input.baseConfigSource;
    const curr = input.currentConfigSource;

    const baseGov = parseConfigProfile(base);
    const currGov = parseConfigProfile(curr);
    if (baseGov && currGov && GOVERNANCE_RANK[currGov] < GOVERNANCE_RANK[baseGov]) {
      diagnostics.push({
        severity: "error",
        code: "ratchet-governance-downgrade",
        errorCode: "SC4230",
        file: "supacloud.config.ts",
        message: `Governance ratchet rejected downgrade of governance tier from "${baseGov}" to "${currGov}".`,
        suggestion: "Fix the underlying diagnostics instead of lowering the governance profile.",
      });
    } else if (baseGov && !currGov) {
      diagnostics.push({
        severity: "error",
        code: "ratchet-governance-downgrade",
        errorCode: "SC4230",
        file: "supacloud.config.ts",
        message: `Governance ratchet rejected removal of governance tier "${baseGov}".`,
        suggestion: "Keep the configured governance tier intact.",
      });
    }

    for (const flag of ["strict", "disallowControllerDirectDb", "requireRouteContracts", "detectOrphanModules"] as const) {
      const baseVal = parseBooleanSetting(base, flag);
      const currVal = parseBooleanSetting(curr, flag);
      if (baseVal !== false && currVal === false) {
        diagnostics.push({
          severity: "error",
          code: "ratchet-governance-downgrade",
          errorCode: "SC4230",
          file: "supacloud.config.ts",
          message: `Governance ratchet rejected setting ${flag}: false (previously ${baseVal === undefined ? "enabled by default" : "true"}).`,
          suggestion: `Restore ${flag} and resolve the compiler diagnostic at its source.`,
        });
      }
    }

    const baseDbMode = parseDbGovernanceField(base, "mode");
    const currDbMode = parseDbGovernanceField(curr, "mode");
    if (baseDbMode && (!currDbMode || (DB_MODE_RANK[currDbMode] ?? 0) < (DB_MODE_RANK[baseDbMode] ?? 0))) {
      diagnostics.push({
        severity: "error",
        code: "ratchet-governance-downgrade",
        errorCode: "SC4230",
        file: "supacloud.config.ts",
        message: `Governance ratchet rejected downgrade of databaseGovernance.mode from "${baseDbMode}" to "${currDbMode ?? "(removed)"}".`,
        suggestion: "Restore databaseGovernance.mode and align database source contracts.",
      });
    }

    const baseOwnership = parseDbGovernanceField(base, "ownership");
    const currOwnership = parseDbGovernanceField(curr, "ownership");
    if (baseOwnership && (!currOwnership || (DB_OWNERSHIP_RANK[currOwnership] ?? 0) < (DB_OWNERSHIP_RANK[baseOwnership] ?? 0))) {
      diagnostics.push({
        severity: "error",
        code: "ratchet-governance-downgrade",
        errorCode: "SC4230",
        file: "supacloud.config.ts",
        message: `Governance ratchet rejected downgrade of databaseGovernance.ownership from "${baseOwnership}" to "${currOwnership ?? "(removed)"}".`,
        suggestion: "Adopt operationOwnership declarations instead of weakening ownership enforcement.",
      });
    }

    const baseArch = hasNonEmptyArraySetting(base, "architectureRules");
    const currArch = hasNonEmptyArraySetting(curr, "architectureRules");
    if (baseArch.present && !baseArch.empty && (!currArch.present || currArch.empty)) {
      diagnostics.push({
        severity: "error",
        code: "ratchet-governance-downgrade",
        errorCode: "SC4230",
        file: "supacloud.config.ts",
        message: "Governance ratchet rejected removal or clearing of architectureRules.",
        suggestion: "Keep architectureRules enabled and fix module/layer violations.",
      });
    }

    const baseAspects = hasDefaultAspectsSetting(base);
    const currAspects = hasDefaultAspectsSetting(curr);
    if (baseAspects.present && !baseAspects.empty && (!currAspects.present || currAspects.empty)) {
      diagnostics.push({
        severity: "error",
        code: "ratchet-governance-downgrade",
        errorCode: "SC4230",
        file: "supacloud.config.ts",
        message: "Governance ratchet rejected removal or clearing of defaultAspects.",
        suggestion: "Use explicit skipAspects: [{ name, reason }] on specific operations instead of removing project defaultAspects.",
      });
    }

    const baseFabrics = hasNonEmptyArraySetting(base, "fabrics");
    const currFabrics = hasNonEmptyArraySetting(curr, "fabrics");
    if (baseFabrics.present && !baseFabrics.empty && (!currFabrics.present || currFabrics.empty)) {
      diagnostics.push({
        severity: "error",
        code: "ratchet-governance-downgrade",
        errorCode: "SC4230",
        file: "supacloud.config.ts",
        message: "Governance ratchet rejected removal or clearing of fabrics.",
        suggestion: "Keep compile-time fabrics enabled and use audited skipAspects: [{ name, reason }] for narrow exemptions.",
      });
    }

    const basePolicies = hasNonEmptyArraySetting(base, "aspectPolicies");
    const currPolicies = hasNonEmptyArraySetting(curr, "aspectPolicies");
    if (basePolicies.present && !basePolicies.empty && (!currPolicies.present || currPolicies.empty)) {
      diagnostics.push({
        severity: "error",
        code: "ratchet-governance-downgrade",
        errorCode: "SC4230",
        file: "supacloud.config.ts",
        message: "Governance ratchet rejected removal or clearing of aspectPolicies.",
        suggestion: "Keep declarative aspectPolicies intact and use audited skipAspects: [{ name, reason }] for narrow exemptions.",
      });
    }

    const baseAspectRules = hasNonEmptyObjectSetting(base, "aspectRules");
    const currAspectRules = hasNonEmptyObjectSetting(curr, "aspectRules");
    if (baseAspectRules.present && !baseAspectRules.empty && (!currAspectRules.present || currAspectRules.empty)) {
      diagnostics.push({
        severity: "error",
        code: "ratchet-governance-downgrade",
        errorCode: "SC4230",
        file: "supacloud.config.ts",
        message: "Governance ratchet rejected removal or clearing of aspectRules.",
        suggestion: "Preserve topological ordering and target eligibility constraints in aspectRules.",
      });
    }

    const baseContracts = hasNonEmptyArraySetting(base, "contracts");
    const currContracts = hasNonEmptyArraySetting(curr, "contracts");
    if (baseContracts.present && !baseContracts.empty && (!currContracts.present || currContracts.empty)) {
      diagnostics.push({
        severity: "error",
        code: "ratchet-governance-downgrade",
        errorCode: "SC4230",
        file: "supacloud.config.ts",
        message: "Governance ratchet rejected removal or clearing of compile-time contracts.",
        suggestion: "Preserve declarative contract validator specifications in supacloud.config.ts contracts.",
      });
    }
  }

  if (input.baseTsconfigSource !== undefined && input.currentTsconfigSource !== undefined) {
    const baseOpts = parseTsCompilerOptions(input.baseTsconfigSource);
    const currOpts = parseTsCompilerOptions(input.currentTsconfigSource);
    if (baseOpts && currOpts) {
      for (const flag of STRICT_TS_FLAGS) {
        if (baseOpts[flag] === true && currOpts[flag] !== true) {
          diagnostics.push({
            severity: "error",
            code: "ratchet-tsconfig-downgrade",
            errorCode: "SC4231",
            file: "tsconfig.json",
            message: `Governance ratchet rejected weakening TypeScript compilerOptions.${flag} (was true, now ${String(currOpts[flag])}).`,
            suggestion: `Restore "${flag}": true in tsconfig.json and fix the type error.`,
          });
        }
      }
    }
  }

  for (const file of [...(input.changedFiles ?? []), ...(input.deletedFiles ?? [])]) {
    if (!isMigrationFile(file)) continue;
    diagnostics.push({
      severity: "error",
      code: "ratchet-historical-migration-edited",
      errorCode: "SC4232",
      file,
      message: `Governance ratchet forbids modifying or deleting tracked migration "${file}".`,
      suggestion: "Migrations are append-only; create a new forward timestamped migration instead.",
    });
  }

  const escapeRegex = /@(?:ts-ignore|ts-expect-error|ts-nocheck)\b|eslint-disable/;
  for (const [file, addedLines] of Object.entries(input.diffAddedLinesByFile ?? {})) {
    if (!isProductionTsFile(file)) continue;
    for (const line of addedLines) {
      const match = escapeRegex.exec(line);
      if (!match) continue;
      diagnostics.push({
        severity: "error",
        code: "ratchet-escape-hatch-added",
        errorCode: "SC4233",
        file,
        message: `Governance ratchet rejected type/lint suppression "${match[0]}" added in "${file}".`,
        suggestion: "Fix the underlying type contract instead of suppressing compiler checks.",
        fix: {
          type: "remove_escape_hatch_comment",
          targetFile: file,
          suppression: match[0],
        },
      });
      break;
    }
  }

  const waivedSet: ReadonlySet<string> =
    input.waivedContractOwners instanceof Set
      ? input.waivedContractOwners
      : new Set(input.waivedContractOwners ?? []);

  if (input.baseGraph && input.currentGraph) {
    diagnostics.push(...checkSchemaContractRatchet(input.baseGraph, input.currentGraph, waivedSet));

    for (const baseMod of input.baseGraph.modules) {
      if (!baseMod.fabric) continue;
      const currMod = input.currentGraph.modules.find((m) => m.name === baseMod.name);
      if (!currMod) continue;
      const droppedSections: string[] = [];
      if (baseMod.fabric.importers && !currMod.fabric?.importers) {
        droppedSections.push("importers");
      } else if (baseMod.fabric.importers && currMod.fabric?.importers) {
        const baseImp = baseMod.fabric.importers;
        const currImp = currMod.fabric.importers;
        for (const listKey of ["onlyModules", "forbidModules", "onlyModulesWithTags", "forbidModulesWithTags"] as const) {
          if ((baseImp[listKey]?.length ?? 0) > 0 && (currImp[listKey]?.length ?? 0) === 0) {
            droppedSections.push(`importers.${listKey}`);
          }
        }
        if (baseImp.includeTransitive === true && currImp.includeTransitive !== true) {
          droppedSections.push("importers.includeTransitive");
        }
      }
      if (baseMod.fabric.verify && !currMod.fabric?.verify) droppedSections.push("verify");
      if (baseMod.fabric.weave && baseMod.fabric.weave.length > 0 && (!currMod.fabric?.weave || currMod.fabric.weave.length === 0)) {
        droppedSections.push("weave");
      }
      if (droppedSections.length > 0) {
        diagnostics.push({
          severity: "error",
          code: "ratchet-governance-downgrade",
          errorCode: "SC4230",
          file: currMod.file,
          line: currMod.line,
          message: `Governance ratchet rejected removal of colocated module fabric (${droppedSections.join(", ")}) from module "${currMod.name}".`,
          suggestion: "Preserve colocated @Module({ fabric }) architecture contracts and fix boundary or aspect violations at their source.",
        });
      }
    }
  }

  const baseCov =
    input.baseAotCoverage
    ?? (input.baseGraph
      ? inspectAotCoverage(input.baseGraph, input.baseCatalog ? { catalog: input.baseCatalog } : {})
      : undefined);
  const currCov =
    input.currentAotCoverage
    ?? (input.currentGraph
      ? inspectAotCoverage(input.currentGraph, input.currentCatalog ? { catalog: input.currentCatalog } : {})
      : undefined);
  if (baseCov && currCov) {
    diagnostics.push(...checkAotCoverageRatchet(baseCov, currCov, waivedSet));
  }

  const touchedProduction = [...(input.changedFiles ?? []), ...(input.deletedFiles ?? [])].some(isProductionTsFile);
  if (touchedProduction && (input.baseTestSourcesByFile || input.currentTestSourcesByFile)) {
    const baseTests = input.baseTestSourcesByFile ?? {};
    const currTests = input.currentTestSourcesByFile ?? {};
    const allTestFiles = new Set([...Object.keys(baseTests), ...Object.keys(currTests)]);
    let totalBaseAssertions = 0;
    let totalCurrAssertions = 0;
    for (const file of allTestFiles) {
      const baseMetrics = countTestAssertionsAndSkips(baseTests[file] ?? "");
      const currMetrics = countTestAssertionsAndSkips(currTests[file] ?? "");
      totalBaseAssertions += baseMetrics.assertions;
      totalCurrAssertions += currMetrics.assertions;
      if (currMetrics.skips > baseMetrics.skips) {
        diagnostics.push({
          severity: "error",
          code: "ratchet-test-assertions-weakened",
          errorCode: "SC4236",
          file,
          message: `Test ratchet rejected adding .skip / .todo / .only in "${file}" (${String(baseMetrics.skips)} -> ${String(currMetrics.skips)}) while modifying production source.`,
          suggestion: "Keep all regression tests active and fix the production behavior.",
        });
      }
    }
    if (totalCurrAssertions < totalBaseAssertions) {
      const droppedFrom = [...allTestFiles].find(
        (f) => countTestAssertionsAndSkips(currTests[f] ?? "").assertions < countTestAssertionsAndSkips(baseTests[f] ?? "").assertions,
      );
      diagnostics.push({
        severity: "error",
        code: "ratchet-test-assertions-weakened",
        errorCode: "SC4236",
        ...(droppedFrom === undefined ? {} : { file: droppedFrom }),
        message: `Test ratchet rejected net reduction in test assertions (${String(totalBaseAssertions)} -> ${String(totalCurrAssertions)}) while modifying production source.`,
        suggestion: "Never pass a failing check by deleting or weakening test assertions.",
      });
    }
  }

  return {
    ok: diagnostics.length === 0,
    diagnostics,
  };
}

function runGit(root: string, args: string[]): { exitCode: number; stdout: string } {
  const proc = Bun.spawnSync(["git", "-C", root, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode ?? 1,
    stdout: proc.stdout.toString(),
  };
}

function parseAddedLinesByFile(patch: string): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  let currentFile: string | undefined;
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith("+++ b/")) {
      currentFile = line.slice(6).trim();
      continue;
    }
    if (line.startsWith("+++ /dev/null")) {
      currentFile = undefined;
      continue;
    }
    if (currentFile && line.startsWith("+") && !line.startsWith("+++")) {
      const list = result[currentFile] ?? [];
      list.push(line.slice(1));
      result[currentFile] = list;
    }
  }
  return result;
}

/** Runs the governance ratchet against Git HEAD in a project directory. */
export async function runGitGovernanceRatchet(projectRoot: string): Promise<GovernanceRatchetResult> {
  const root = resolve(projectRoot);
  if (!existsSync(join(root, ".git")) && runGit(root, ["rev-parse", "--is-inside-work-tree"]).exitCode !== 0) {
    return { ok: true, skipped: true, diagnostics: [] };
  }
  if (runGit(root, ["rev-parse", "--verify", "HEAD"]).exitCode !== 0) {
    return { ok: true, skipped: true, diagnostics: [] };
  }

  const readBase = (rel: string): string | undefined => {
    const res = runGit(root, ["show", `HEAD:${rel}`]);
    return res.exitCode === 0 ? res.stdout : undefined;
  };
  const readCurrent = async (rel: string): Promise<string | undefined> => {
    const abs = join(root, rel);
    return existsSync(abs) ? await readFile(abs, "utf8") : undefined;
  };

  const baseConfigSource = readBase("supacloud.config.ts");
  const currentConfigSource = await readCurrent("supacloud.config.ts");
  const baseTsconfigSource = readBase("tsconfig.json");
  const currentTsconfigSource = await readCurrent("tsconfig.json");

  const nameStatus = runGit(root, ["diff", "--name-status", "HEAD"]);
  const changedFiles: string[] = [];
  const deletedFiles: string[] = [];
  const addedFiles: string[] = [];
  if (nameStatus.exitCode === 0) {
    for (const rawLine of nameStatus.stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const parts = line.split(/\t+/);
      const status = parts[0] ?? "";
      const file = parts[parts.length - 1] ?? "";
      if (!file) continue;
      if (status.startsWith("D")) deletedFiles.push(file);
      else if (status.startsWith("A")) addedFiles.push(file);
      else if (status.startsWith("M") || status.startsWith("R")) changedFiles.push(file);
    }
  }

  const baseTestSourcesByFile: Record<string, string> = {};
  const currentTestSourcesByFile: Record<string, string> = {};
  for (const file of [...changedFiles, ...deletedFiles, ...addedFiles]) {
    if (!isTestTsFile(file)) continue;
    const baseSrc = readBase(file);
    if (baseSrc !== undefined) baseTestSourcesByFile[file] = baseSrc;
    const currSrc = await readCurrent(file);
    if (currSrc !== undefined) currentTestSourcesByFile[file] = currSrc;
  }

  const diffPatch = runGit(root, ["diff", "--unified=0", "HEAD"]);
  const diffAddedLinesByFile = diffPatch.exitCode === 0 ? parseAddedLinesByFile(diffPatch.stdout) : {};

  return checkGovernanceRatchet({
    ...(baseConfigSource === undefined ? {} : { baseConfigSource }),
    ...(currentConfigSource === undefined ? {} : { currentConfigSource }),
    ...(baseTsconfigSource === undefined ? {} : { baseTsconfigSource }),
    ...(currentTsconfigSource === undefined ? {} : { currentTsconfigSource }),
    changedFiles,
    deletedFiles,
    diffAddedLinesByFile,
    ...(Object.keys(baseTestSourcesByFile).length > 0 || Object.keys(currentTestSourcesByFile).length > 0
      ? { baseTestSourcesByFile, currentTestSourcesByFile }
      : {}),
  });
}
