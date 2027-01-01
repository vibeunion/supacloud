/**
 * Compile-time AOT extensions for `Metalama.Patterns.Caching.Formatters`
 * (`compiledCacheKey` monomorphic cache-key emission + `SC4055` verification)
 * and `Metalama.Patterns.Contracts` (`target.schema` reusable `[Invariant]` expansion).
 */
import type { ContractFieldPrimitiveKind, ContractFieldRuleSpec, ContractValidatorSpec } from "./contract-codegen";
import type { DataCatalogDocument } from "./data-catalog";
import { expandNonRecursiveJsonRefs, routeSchemaGraphKey } from "./route-schema-aot";
import type {
  ApplicationGraph,
  ControllerNode,
  Diagnostic,
  ModuleNode,
  RouteNode,
} from "./types";
import { joinRoutePaths } from "./util";
import { COMPILER_DIAGNOSTIC_CODES } from "./validate";

const CACHE_KEY_ASPECT_NAMES = new Set<string>([
  "readCacheAspect",
  "createReadCacheAspect",
  "injectableReadCacheAspect",
  "profileReadCacheAspect",
  "requestMemoizeAspect",
  "createRequestMemoizeAspect",
]);

const CACHE_FIELD_PATH_RE = /^[A-Za-z_][A-Za-z0-9_-]*(?:\.[A-Za-z_][A-Za-z0-9_-]*)*$/;

const SENSITIVE_CREDENTIAL_LEAF_NAMES = new Set<string>([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "api-key",
  "api_key",
  "apikey",
  "api_secret",
  "apisecret",
  "password",
  "passwd",
  "secret",
  "client_secret",
  "clientsecret",
  "access_token",
  "accesstoken",
  "refresh_token",
  "refreshtoken",
  "private_key",
  "privatekey",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function unwrapNullableNode(rawNode: Record<string, unknown>): Record<string, unknown> {
  for (const key of ["anyOf", "oneOf"] as const) {
    const branches = rawNode[key];
    if (!Array.isArray(branches)) continue;
    const nonNull = branches.filter(
      (b): b is Record<string, unknown> =>
        isPlainObject(b) && b["type"] !== "null" && !(Object.hasOwn(b, "const") && b["const"] === null),
    );
    if (nonNull.length === 1) return unwrapNullableNode(nonNull[0]!);
  }
  return rawNode;
}

function classifyScalarSchemaType(rawNode: Record<string, unknown>): "string" | "number" | "boolean" | "complex" {
  const node = unwrapNullableNode(rawNode);
  const t = node["type"];
  if (t === "string") return "string";
  if (t === "number" || t === "integer") return "number";
  if (t === "boolean") return "boolean";
  if (Object.hasOwn(node, "const")) {
    const c = node["const"];
    if (typeof c === "string") return "string";
    if (typeof c === "number") return "number";
    if (typeof c === "boolean") return "boolean";
  }
  if (Array.isArray(node["enum"]) && node["enum"].length > 0) {
    const kinds = new Set(node["enum"].filter((v) => v !== null).map((v) => typeof v));
    if (kinds.size === 1) {
      const only = [...kinds][0];
      if (only === "string" || only === "number" || only === "boolean") return only;
    }
  }
  return "complex";
}

function isNotCacheKeyAnnotated(rawNode: Record<string, unknown>): boolean {
  const node = unwrapNullableNode(rawNode);
  return (
    rawNode["x-cache-key"] === false
    || rawNode["notCacheKey"] === true
    || node["x-cache-key"] === false
    || node["notCacheKey"] === true
  );
}

function isPiiAnnotated(rawNode: Record<string, unknown>): boolean {
  const node = unwrapNullableNode(rawNode);
  return (
    rawNode["x-pii"] === true
    || rawNode["pii"] === true
    || node["x-pii"] === true
    || node["pii"] === true
  );
}

function resolveGraphSchemaRecord(
  graph: ApplicationGraph,
  schemaImports: Readonly<Record<string, string>> | undefined,
  fallbackImportPath: string | undefined,
  symbol: string | undefined,
  opaque: boolean,
): Record<string, unknown> | undefined {
  if (!symbol || opaque || !graph.routeSchemas) return undefined;
  const candidates = [
    routeSchemaGraphKey(schemaImports?.[symbol], symbol),
    routeSchemaGraphKey(fallbackImportPath, symbol),
  ];
  for (const key of candidates) {
    if (graph.routeSchemaSkips?.[key] === "opaque") return undefined;
    const raw = graph.routeSchemas[key];
    if (raw) {
      const expanded = expandNonRecursiveJsonRefs(raw);
      return isPlainObject(expanded) ? expanded : raw;
    }
  }
  const suffix = `:${symbol}`;
  for (const [k, raw] of Object.entries(graph.routeSchemas)) {
    if (k.endsWith(suffix)) {
      if (graph.routeSchemaSkips?.[k] === "opaque") return undefined;
      const expanded = expandNonRecursiveJsonRefs(raw);
      return isPlainObject(expanded) ? expanded : raw;
    }
  }
  return undefined;
}

interface RouteInputFieldInfo {
  readonly section: "params" | "query" | "headers" | "cookie" | "body";
  readonly relPath: string;
  readonly scalarKind: "string" | "number" | "boolean" | "complex";
  readonly notCacheKey: boolean;
  readonly pii: boolean;
}

interface ExtractedRouteCacheSchema {
  readonly byPath: Map<string, RouteInputFieldInfo>;
  readonly openSections: Set<string>;
  readonly hasAnyClosedSection: boolean;
  readonly paramsClosedProps?: ReadonlyMap<string, RouteInputFieldInfo>;
  readonly queryClosedProps?: ReadonlyMap<string, RouteInputFieldInfo>;
}

function collectSectionFields(
  section: RouteInputFieldInfo["section"],
  rawNode: Record<string, unknown>,
  relPrefix: string,
  out: ExtractedRouteCacheSchema,
  topPropsMap?: Map<string, RouteInputFieldInfo>,
  inheritedNotCache = false,
  inheritedPii = false,
  depth = 0,
): boolean {
  if (depth > 12) return false;
  const node = unwrapNullableNode(rawNode);
  const props = isPlainObject(node["properties"]) ? node["properties"] : undefined;
  const allowsAdditional =
    node["additionalProperties"] === true
    || isPlainObject(node["additionalProperties"])
    || isPlainObject(node["patternProperties"])
    || (props === undefined && node["additionalProperties"] !== false);
  if (allowsAdditional) {
    out.openSections.add(relPrefix ? `${section}.${relPrefix}` : section);
  }
  if (!props) return !allowsAdditional;

  let allChildrenClosed = !allowsAdditional;
  for (const [propName, propSchema] of Object.entries(props)) {
    if (!isPlainObject(propSchema)) continue;
    const relPath = relPrefix ? `${relPrefix}.${propName}` : propName;
    const notCacheKey = inheritedNotCache || isNotCacheKeyAnnotated(propSchema);
    const pii = inheritedPii || isPiiAnnotated(propSchema);
    const scalarKind = classifyScalarSchemaType(propSchema);
    const info: RouteInputFieldInfo = { section, relPath, scalarKind, notCacheKey, pii };
    out.byPath.set(`${section}.${relPath}`, info);
    if ((section === "params" || section === "query" || section === "body") && !out.byPath.has(relPath)) {
      out.byPath.set(relPath, info);
    }
    if (!relPrefix && topPropsMap) {
      topPropsMap.set(propName, info);
    }
    const unwrappedProp = unwrapNullableNode(propSchema);
    if (unwrappedProp["type"] === "object" || isPlainObject(unwrappedProp["properties"])) {
      const childClosed = collectSectionFields(section, unwrappedProp, relPath, out, undefined, notCacheKey, pii, depth + 1);
      if (!childClosed) allChildrenClosed = false;
    }
  }
  return allChildrenClosed;
}

function extractRouteCacheSchema(
  graph: ApplicationGraph,
  controller: ControllerNode,
  route: RouteNode,
): ExtractedRouteCacheSchema {
  const byPath = new Map<string, RouteInputFieldInfo>();
  const openSections = new Set<string>();
  let hasAnyClosedSection = false;
  let paramsClosedProps: Map<string, RouteInputFieldInfo> | undefined;
  let queryClosedProps: Map<string, RouteInputFieldInfo> | undefined;

  for (const section of ["params", "query", "headers", "cookie", "body"] as const) {
    const sym = route[section];
    if (!sym) continue;
    const schema = resolveGraphSchemaRecord(
      graph,
      controller.schemaImports,
      controller.importPath,
      sym,
      route.schemaKinds?.[section] === "opaque",
    );
    if (!schema) {
      openSections.add(section);
      continue;
    }
    const topMap = section === "params" || section === "query" ? new Map<string, RouteInputFieldInfo>() : undefined;
    const closed = collectSectionFields(section, schema, "", {
      byPath,
      openSections,
      hasAnyClosedSection,
    }, topMap);
    if (closed) {
      hasAnyClosedSection = true;
      if (section === "params" && topMap) paramsClosedProps = topMap;
      if (section === "query" && topMap) queryClosedProps = topMap;
    }
  }

  if (!route.params) {
    const fullPath = joinRoutePaths(controller.path, route.path);
    const paramMatches = [...fullPath.matchAll(/:([A-Za-z_][A-Za-z0-9_]*)/g)];
    if (paramMatches.length > 0) {
      paramsClosedProps = new Map<string, RouteInputFieldInfo>();
      hasAnyClosedSection = true;
      for (const m of paramMatches) {
        const pName = m[1]!;
        const info: RouteInputFieldInfo = {
          section: "params",
          relPath: pName,
          scalarKind: "string",
          notCacheKey: false,
          pii: false,
        };
        byPath.set(`params.${pName}`, info);
        if (!byPath.has(pName)) byPath.set(pName, info);
        paramsClosedProps.set(pName, info);
      }
    }
  }

  return {
    byPath,
    openSections,
    hasAnyClosedSection,
    ...(paramsClosedProps ? { paramsClosedProps } : {}),
    ...(queryClosedProps ? { queryClosedProps } : {}),
  };
}

function isPathCoveredByOpenSection(path: string, openSections: ReadonlySet<string>): boolean {
  for (const open of openSections) {
    if (path === open || path.startsWith(`${open}.`)) return true;
    if (!path.includes(".") && (open === "params" || open === "query" || open === "body")) return true;
  }
  return false;
}

function collectCatalogPiiFieldNames(catalog: DataCatalogDocument | undefined, zmodelSource?: string): Set<string> {
  const out = new Set<string>();
  for (const model of catalog?.models ?? []) {
    if (model.ignored) continue;
    for (const f of model.fields) {
      const fRec = f as unknown as Readonly<Record<string, unknown>>;
      if (fRec["pii"] === true || fRec["isPii"] === true) {
        out.add(f.name.toLowerCase());
        out.add(f.column.toLowerCase());
      }
    }
  }
  if (zmodelSource) {
    for (const line of zmodelSource.split(/\r?\n/)) {
      const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s+[A-Za-z_][A-Za-z0-9_?\[\]]*.*(?:@pii\b|supacloud:pii)/.exec(line);
      const modelName = m?.[1];
      if (modelName) out.add(modelName.toLowerCase());
    }
  }
  return out;
}

function isSensitiveCredentialPath(rawPath: string): boolean {
  const lower = rawPath.trim().toLowerCase();
  if (lower === "cookie" || lower.startsWith("cookie.")) return true;
  const leaf = lower.split(".").at(-1) ?? lower;
  return SENSITIVE_CREDENTIAL_LEAF_NAMES.has(leaf);
}

function readStringListOption(cfg: Record<string, unknown> | undefined, key: string): string[] | undefined {
  const raw = cfg?.[key];
  if (!Array.isArray(raw)) return undefined;
  return raw.filter((v): v is string => typeof v === "string");
}

/**
 * Compile-time `SC4055` (`cache-key-field-violation`) verification for `[CacheKey]` / `[NotCacheKey]`
 * field projections (`includeKeyFields`, `excludeKeyFields`, and shared public cache PII leaks).
 */
export function validateReadCacheKeyContracts(
  graph: ApplicationGraph,
  catalog?: DataCatalogDocument,
  options?: { readonly catalogPiiOnly?: boolean; readonly zmodelSource?: string },
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const catalogPiiFields = collectCatalogPiiFieldNames(catalog, options?.zmodelSource);
  const catalogOnly = options?.catalogPiiOnly === true;
  if (catalogOnly && catalogPiiFields.size === 0) return diagnostics;
  const meta = COMPILER_DIAGNOSTIC_CODES["cache-key-field-violation"];
  const push4055 = (message: string, suggestion: string, file: string, line?: number): void => {
    diagnostics.push({
      severity: "error",
      code: "cache-key-field-violation",
      errorCode: meta?.code ?? "SC4055",
      ...(meta ? { docsUrl: meta.docsUrl } : {}),
      file,
      ...(line !== undefined ? { line } : {}),
      message,
      suggestion,
    });
  };

  for (const mod of graph.modules) {
    const modAspects = mod.aspects ?? [];
    for (const ctrl of mod.controllers) {
      for (const route of ctrl.routes) {
        const effectiveAspects = [...modAspects, ...(route.aspects ?? [])];
        const cacheAspects = effectiveAspects.filter((a) => CACHE_KEY_ASPECT_NAMES.has(a.name));
        if (cacheAspects.length === 0) continue;

        const fullPath = joinRoutePaths(ctrl.path, route.path);
        const opLabel = `route ${route.method} ${fullPath}`;
        const extracted = extractRouteCacheSchema(graph, ctrl, route);

        for (const asp of cacheAspects) {
          const cfg = isPlainObject(asp.factoryArgs?.[0]) ? asp.factoryArgs[0] : undefined;
          if (!cfg) continue;
          const diagFile = asp.file ?? ctrl.file;
          const includeList = readStringListOption(cfg, "includeKeyFields") ?? [];
          const excludeList = readStringListOption(cfg, "excludeKeyFields") ?? [];
          const varyBy = typeof cfg["varyBy"] === "string" ? cfg["varyBy"] : "tenant";
          const includeSet = new Set<string>();

          for (const rawField of includeList) {
            const field = rawField.trim();
            if (!field || !CACHE_FIELD_PATH_RE.test(field)) {
              if (!catalogOnly) {
                push4055(
                  `${opLabel} (${asp.name}) declares invalid includeKeyFields path ${JSON.stringify(rawField)}.`,
                  `Use non-empty dot-separated identifier paths matching declared route params or query fields.`,
                  diagFile,
                );
              }
              continue;
            }
            includeSet.add(field);
            if (isSensitiveCredentialPath(field)) {
              if (!catalogOnly) {
                push4055(
                  `${opLabel} (${asp.name}) includes sensitive credential/session field "${field}" in cache key.`,
                  `Remove "${field}" from includeKeyFields and isolate per-user caches via varyBy: "tenant" or "principal".`,
                  diagFile,
                );
              }
              continue;
            }
            const fieldInfo = extracted.byPath.get(field);
            if (!catalogOnly && fieldInfo?.notCacheKey === true) {
              push4055(
                `${opLabel} (${asp.name}) includes [NotCacheKey] schema field "${field}" (x-cache-key: false) in includeKeyFields.`,
                `Remove "${field}" from includeKeyFields or drop { "x-cache-key": false } on the property schema.`,
                diagFile,
              );
              continue;
            }
            if (
              extracted.hasAnyClosedSection
              && !fieldInfo
              && !isPathCoveredByOpenSection(field, extracted.openSections)
            ) {
              if (!catalogOnly) {
                const known = [...extracted.byPath.keys()].slice(0, 12).join(", ") || "(none)";
                push4055(
                  `${opLabel} (${asp.name}) includeKeyFields path "${field}" does not exist on declared route schema.`,
                  `Use a declared route parameter or query field (${known}).`,
                  diagFile,
                );
              }
              continue;
            }
            const leafLower = (field.split(".").at(-1) ?? field).toLowerCase();
            const isSchemaPii = fieldInfo?.pii === true;
            const isCatalogPii = catalogPiiFields.has(leafLower);
            if (varyBy === "public" && (catalogOnly ? (!isSchemaPii && isCatalogPii) : (isSchemaPii || isCatalogPii))) {
              push4055(
                `${opLabel} (${asp.name}) includes PII field "${field}" inside a shared varyBy: "public" cache key.`,
                `Switch varyBy to "tenant" or "principal", or remove PII field "${field}" from public cache keys.`,
                diagFile,
              );
            }
          }

          if (catalogOnly) continue;

          for (const rawField of excludeList) {
            const field = rawField.trim();
            if (!field || !CACHE_FIELD_PATH_RE.test(field)) {
              push4055(
                `${opLabel} (${asp.name}) declares invalid excludeKeyFields path ${JSON.stringify(rawField)}.`,
                `Use non-empty dot-separated identifier paths matching declared route params or query fields.`,
                diagFile,
              );
              continue;
            }
            if (includeSet.has(field)) {
              push4055(
                `${opLabel} (${asp.name}) lists "${field}" in both includeKeyFields and excludeKeyFields.`,
                `Keep "${field}" in at most one of includeKeyFields or excludeKeyFields.`,
                diagFile,
              );
              continue;
            }
            if (
              extracted.hasAnyClosedSection
              && !extracted.byPath.has(field)
              && !isPathCoveredByOpenSection(field, extracted.openSections)
            ) {
              const known = [...extracted.byPath.keys()].slice(0, 12).join(", ") || "(none)";
              push4055(
                `${opLabel} (${asp.name}) excludeKeyFields path "${field}" does not exist on declared route schema.`,
                `Use a declared route parameter or query field (${known}).`,
                diagFile,
              );
            }
          }
        }
      }
    }
  }

  return diagnostics;
}

export const MONOMORPHIC_CACHE_KEY_HELPER_CODE = `function __serCacheScalar(v: unknown): string {
  if (v === null) return "null";
  if (v === undefined) return "undefined";
  const t = typeof v;
  if (t === "string" || t === "boolean") return JSON.stringify(v);
  if (t === "number") return Number.isFinite(v) ? String(v) : JSON.stringify(String(v));
  if (t === "bigint") return String(v) + "n";
  if (v instanceof Date) return JSON.stringify("date:" + (Number.isNaN(v.getTime()) ? "invalid" : v.toISOString()));
  return JSON.stringify(v);
}`;

function renderScalarValExpr(expr: string, kind: RouteInputFieldInfo["scalarKind"]): string {
  if (kind === "string") return `(typeof ${expr} === "string" ? JSON.stringify(${expr}) : __serCacheScalar(${expr}))`;
  if (kind === "number") {
    return `(typeof ${expr} === "number" && Number.isFinite(${expr}) ? String(${expr}) : __serCacheScalar(${expr}))`;
  }
  if (kind === "boolean") {
    return `(${expr} === true ? "true" : ${expr} === false ? "false" : __serCacheScalar(${expr}))`;
  }
  return `__serCacheScalar(${expr})`;
}

/**
 * Compiles a zero-reflection, zero-`Object.keys().sort()`, zero-`Set` monomorphic TypeScript
 * arrow function `(rawInput: unknown): string => ...` for a `GET`/`HEAD` route weaving a read-cache
 * or request-memoize aspect (`Metalama.Patterns.Caching.Formatters` compile-time parity).
 */
export function compileRouteMonomorphicCacheKeyExtractor(input: {
  readonly graph: ApplicationGraph;
  readonly module: ModuleNode;
  readonly controller: ControllerNode;
  readonly route: RouteNode;
}): string | undefined {
  const { graph, module: mod, controller, route } = input;
  if (route.method !== "GET" && route.method !== "HEAD") return undefined;
  if (route.body !== undefined) return undefined;

  const effectiveAspects = [...(mod.aspects ?? []), ...(route.aspects ?? [])];
  const cacheAspects = effectiveAspects.filter((a) => CACHE_KEY_ASPECT_NAMES.has(a.name));
  if (cacheAspects.length === 0) return undefined;

  let includeFields: string[] | undefined;
  const excludeSet = new Set<string>();
  let ignoreUndefined = false;
  let customNamespace: string | undefined;

  for (const [idx, asp] of cacheAspects.entries()) {
    const cfg = isPlainObject(asp.factoryArgs?.[0]) ? asp.factoryArgs[0] : undefined;
    const inc = readStringListOption(cfg, "includeKeyFields")?.map((s) => s.trim()).filter(Boolean);
    const exc = readStringListOption(cfg, "excludeKeyFields")?.map((s) => s.trim()).filter(Boolean) ?? [];
    const ign = cfg?.["ignoreUndefinedKeyFields"] === true;
    const ns = typeof cfg?.["namespace"] === "string"
      ? cfg["namespace"]
      : typeof cfg?.["keyNamespace"] === "string"
        ? cfg["keyNamespace"]
        : undefined;
    if (idx === 0) {
      includeFields = inc && inc.length > 0 ? inc : undefined;
      for (const e of exc) excludeSet.add(e);
      ignoreUndefined = ign;
      customNamespace = ns;
    } else {
      const sameInc = JSON.stringify(includeFields ?? []) === JSON.stringify(inc && inc.length > 0 ? inc : []);
      if (!sameInc || ignoreUndefined !== ign || customNamespace !== ns) {
        return undefined;
      }
      for (const e of exc) excludeSet.add(e);
    }
  }

  const fullPath = joinRoutePaths(controller.path, route.path);
  const opName = `${route.method} ${fullPath}`;
  const soleIsInjectableAlias =
    cacheAspects.length === 1 && cacheAspects[0]!.name === "injectableReadCacheAspect";
  const namespacePrefix = `${customNamespace ?? (soleIsInjectableAlias ? opName : `route:${opName}`)}:`;

  const extracted = extractRouteCacheSchema(graph, controller, route);

  if (includeFields && includeFields.length > 0) {
    const activeKeys = [...new Set(includeFields)]
      .filter((f) => !excludeSet.has(f) && CACHE_FIELD_PATH_RE.test(f))
      .sort();
    if (activeKeys.some((k) => k.split(".").length > 2)) return undefined;

    const lines: string[] = [
      `(rawInput: unknown): string => {`,
      `  if (!isRecord(rawInput)) return ${JSON.stringify(namespacePrefix)} + __serCacheScalar(rawInput);`,
      `  const p = isRecord(rawInput["params"]) ? rawInput["params"] : undefined;`,
      `  const q = isRecord(rawInput["query"]) ? rawInput["query"] : undefined;`,
      `  const isEnv = p !== undefined && q !== undefined && Object.prototype.hasOwnProperty.call(rawInput, "body");`,
      `  const parts: string[] = [];`,
    ];
    for (const [i, key] of activeKeys.entries()) {
      const info = extracted.byPath.get(key);
      if (info?.notCacheKey) continue;
      const vVar = `__v${i}`;
      const hasVar = `__h${i}`;
      if (key.startsWith("params.")) {
        const sub = JSON.stringify(key.slice(7));
        lines.push(`  const ${hasVar} = p !== undefined && Object.prototype.hasOwnProperty.call(p, ${sub});`);
        lines.push(`  const ${vVar} = ${hasVar} ? p![${sub}] : undefined;`);
      } else if (key.startsWith("query.")) {
        const sub = JSON.stringify(key.slice(6));
        lines.push(`  const ${hasVar} = q !== undefined && Object.prototype.hasOwnProperty.call(q, ${sub});`);
        lines.push(`  const ${vVar} = ${hasVar} ? q![${sub}] : undefined;`);
      } else {
        const kLit = JSON.stringify(key);
        lines.push(
          `  const ${hasVar} = Object.prototype.hasOwnProperty.call(rawInput, ${kLit}) || (isEnv && (Object.prototype.hasOwnProperty.call(p!, ${kLit}) || Object.prototype.hasOwnProperty.call(q!, ${kLit})));`,
        );
        lines.push(
          `  const ${vVar} = Object.prototype.hasOwnProperty.call(rawInput, ${kLit}) ? rawInput[${kLit}] : (isEnv ? (Object.prototype.hasOwnProperty.call(q!, ${kLit}) ? q![${kLit}] : p![${kLit}]) : undefined);`,
        );
      }
      const cond = ignoreUndefined ? `(${hasVar} && ${vVar} !== undefined)` : hasVar;
      const valCode = renderScalarValExpr(vVar, info?.scalarKind ?? "complex");
      lines.push(`  if (${cond}) parts.push(${JSON.stringify(`${JSON.stringify(key)}:`)} + ${valCode});`);
    }
    lines.push(`  return ${JSON.stringify(`${namespacePrefix}{`)} + parts.join(",") + "}";`, `}`);
    return lines.join("\n");
  }

  if (extracted.openSections.has("params") || extracted.openSections.has("query")) {
    return undefined;
  }
  for (const info of [
    ...(extracted.paramsClosedProps?.values() ?? []),
    ...(extracted.queryClosedProps?.values() ?? []),
  ]) {
    if (info.scalarKind === "complex" && !info.notCacheKey) {
      return undefined;
    }
  }

  const paramKeys = [...(extracted.paramsClosedProps?.keys() ?? [])]
    .filter(
      (k) =>
        !excludeSet.has(k)
        && !excludeSet.has(`params.${k}`)
        && extracted.paramsClosedProps?.get(k)?.notCacheKey !== true,
    )
    .sort();
  const queryKeys = [...(extracted.queryClosedProps?.keys() ?? [])]
    .filter(
      (k) =>
        !excludeSet.has(k)
        && !excludeSet.has(`query.${k}`)
        && extracted.queryClosedProps?.get(k)?.notCacheKey !== true,
    )
    .sort();

  const renderFixedObjectExpr = (
    bagVar: string,
    keys: readonly string[],
    propsMap: ReadonlyMap<string, RouteInputFieldInfo> | undefined,
    prefix: string,
  ): { readonly setupLines: string[]; readonly objExpr: string } => {
    if (keys.length === 0) {
      return { setupLines: [], objExpr: JSON.stringify("{}") };
    }
    const partArrVar = `__${prefix}Parts`;
    const setupLines: string[] = [`    const ${partArrVar}: string[] = [];`];
    for (const [idx, k] of keys.entries()) {
      const kLit = JSON.stringify(k);
      const vVar = `__${prefix}v${idx}`;
      const hVar = `__${prefix}h${idx}`;
      const kind = propsMap?.get(k)?.scalarKind ?? "complex";
      setupLines.push(`    const ${hVar} = Object.prototype.hasOwnProperty.call(${bagVar}, ${kLit});`);
      setupLines.push(`    const ${vVar} = ${hVar} ? ${bagVar}[${kLit}] : undefined;`);
      const cond = ignoreUndefined ? `(${hVar} && ${vVar} !== undefined)` : hVar;
      setupLines.push(
        `    if (${cond}) ${partArrVar}.push(${JSON.stringify(`${JSON.stringify(k)}:`)} + ${renderScalarValExpr(vVar, kind)});`,
      );
    }
    return {
      setupLines,
      objExpr: `"{" + ${partArrVar}.join(",") + "}"`,
    };
  };

  const pRendered = renderFixedObjectExpr("p", paramKeys, extracted.paramsClosedProps, "p");
  const qRendered = renderFixedObjectExpr("q", queryKeys, extracted.queryClosedProps, "q");

  const flatUnionKeys = [...new Set([...paramKeys, ...queryKeys])].sort();
  const flatMap = new Map<string, RouteInputFieldInfo>();
  for (const k of flatUnionKeys) {
    const info = extracted.queryClosedProps?.get(k) ?? extracted.paramsClosedProps?.get(k);
    if (info) flatMap.set(k, info);
  }
  const flatRendered = renderFixedObjectExpr("rawInput", flatUnionKeys, flatMap, "f");

  const excludeParamsEntirely = excludeSet.has("params");
  const excludeQueryEntirely = excludeSet.has("query");
  const envEntries: string[] = [];
  if (!excludeParamsEntirely) envEntries.push(`"\\"params\\":" + ${pRendered.objExpr}`);
  if (!excludeQueryEntirely) envEntries.push(`"\\"query\\":" + ${qRendered.objExpr}`);
  const envJsonExpr = envEntries.length === 0
    ? JSON.stringify("{}")
    : `"{" + [${envEntries.join(", ")}].join(",") + "}"`;

  return [
    `(rawInput: unknown): string => {`,
    `  if (!isRecord(rawInput)) return ${JSON.stringify(namespacePrefix)} + __serCacheScalar(rawInput);`,
    `  const p = rawInput["params"];`,
    `  const q = rawInput["query"];`,
    `  if (isRecord(p) && isRecord(q) && Object.prototype.hasOwnProperty.call(rawInput, "body")) {`,
    ...(excludeParamsEntirely ? [] : pRendered.setupLines),
    ...(excludeQueryEntirely ? [] : qRendered.setupLines),
    `    return ${JSON.stringify(namespacePrefix)} + ${envJsonExpr};`,
    `  }`,
    ...flatRendered.setupLines,
    `  return ${JSON.stringify(namespacePrefix)} + ${flatRendered.objExpr};`,
    `}`,
  ].join("\n");
}

function sanitizeIdent(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_]+/g, "_").replace(/_+/g, "_").replace(/^_+|_+$/g, "");
  if (!cleaned) return "item";
  return /^[0-9]/.test(cleaned) ? `n_${cleaned}` : cleaned;
}

/**
 * Expands `ContractValidatorSpec` entries declaring `target: { schema: "<TypeBoxSchemaSymbol>" }`
 * (`Metalama.Patterns.Contracts` `[Invariant]` equivalent) into concrete operation-bound
 * `precondition` and `postcondition` specs across `ApplicationGraph`.
 */
export function expandSchemaBoundInvariantSpecs(
  graph: ApplicationGraph,
  specs: readonly ContractValidatorSpec[],
  allocUniqueName: (base: string) => string,
): ContractValidatorSpec[] {
  const out: ContractValidatorSpec[] = [];

  for (const spec of specs) {
    const schemaSymbol = spec.target?.schema?.trim();
    if (!schemaSymbol) {
      out.push(spec);
      continue;
    }

    out.push({
      ...spec,
      autoWeave: false,
    });
    if (spec.autoWeave === false) {
      continue;
    }

    const candidateModules = spec.target?.module
      ? graph.modules.filter((m) => m.name === spec.target!.module || m.className === spec.target!.module)
      : graph.modules;

    const rulesForPhase = (phase: "precondition" | "postcondition"): ContractFieldRuleSpec[] =>
      spec.fields
        .filter((r) => r.phase === undefined || r.phase === phase)
        .map((r) => ({ ...r, phase }));

    const preFields = rulesForPhase("precondition");
    const postFields = rulesForPhase("postcondition");

    for (const mod of candidateModules) {
      const modSeg = sanitizeIdent(mod.name);
      for (const ctrl of mod.controllers) {
        const ctrlSeg = sanitizeIdent(ctrl.className);
        for (const route of ctrl.routes) {
          const fullPath = joinRoutePaths(ctrl.path, route.path);
          const opName = `${route.method} ${fullPath}`;
          const matchesInput =
            route.body === schemaSymbol
            || (!route.body && (route.params === schemaSymbol || route.query === schemaSymbol));
          const respValues = route.responses ? Object.values(route.responses) : [];
          const matchesOutput = respValues.includes(schemaSymbol);
          if (!matchesInput && !matchesOutput) continue;

          const combinedFields: ContractFieldRuleSpec[] = [
            ...(matchesInput ? preFields : []),
            ...(matchesOutput ? postFields : []),
          ];
          if (combinedFields.length === 0) continue;

          out.push({
            name: allocUniqueName(`inv_${sanitizeIdent(spec.name)}_${modSeg}_${ctrlSeg}_${sanitizeIdent(route.handler)}`),
            fields: combinedFields,
            target: { module: mod.name, route: opName },
            autoWeave: true,
            origin: spec.origin ?? "config",
            ...(spec.sourceFile ? { sourceFile: spec.sourceFile } : {}),
            ...(spec.sourceLine !== undefined ? { sourceLine: spec.sourceLine } : {}),
          });
        }
      }

      for (const cmd of mod.commands) {
        const matchesInput = cmd.input === schemaSymbol;
        const matchesOutput = cmd.output === schemaSymbol;
        if (!matchesInput && !matchesOutput) continue;
        const combinedFields: ContractFieldRuleSpec[] = [
          ...(matchesInput ? preFields : []),
          ...(matchesOutput ? postFields : []),
        ];
        if (combinedFields.length === 0) continue;

        out.push({
          name: allocUniqueName(`inv_${sanitizeIdent(spec.name)}_${modSeg}_cmd_${sanitizeIdent(cmd.className)}`),
          fields: combinedFields,
          target: { module: mod.name, command: cmd.name },
          autoWeave: true,
          origin: spec.origin ?? "config",
          ...(spec.sourceFile ? { sourceFile: spec.sourceFile } : {}),
          ...(spec.sourceLine !== undefined ? { sourceLine: spec.sourceLine } : {}),
        });
      }

      for (const job of mod.jobs ?? []) {
        const matchesInput = job.input === schemaSymbol;
        const matchesOutput = job.output === schemaSymbol;
        if (!matchesInput && !matchesOutput) continue;
        const combinedFields: ContractFieldRuleSpec[] = [
          ...(matchesInput ? preFields : []),
          ...(matchesOutput ? postFields : []),
        ];
        if (combinedFields.length === 0) continue;

        out.push({
          name: allocUniqueName(`inv_${sanitizeIdent(spec.name)}_${modSeg}_job_${sanitizeIdent(job.className)}`),
          fields: combinedFields,
          target: { module: mod.name, job: job.name },
          autoWeave: true,
          origin: spec.origin ?? "config",
          ...(spec.sourceFile ? { sourceFile: spec.sourceFile } : {}),
          ...(spec.sourceLine !== undefined ? { sourceLine: spec.sourceLine } : {}),
        });
      }
    }
  }

  return out;
}

export function findGraphSchemaBySymbol(
  graph: ApplicationGraph,
  schemaSymbol: string,
): Record<string, unknown> | undefined {
  return resolveGraphSchemaRecord(graph, undefined, undefined, schemaSymbol, false);
}

export function checkWhenConditionCompatibility(
  rule: ContractFieldRuleSpec,
  lookupPeerKind: (peerPath: string) => ContractFieldPrimitiveKind | undefined,
): string | undefined {
  const when = rule.when;
  if (!when) return undefined;
  const peerKind = lookupPeerKind(when.field);
  if (!peerKind || peerKind === "unknown") return undefined;
  if (peerKind === "object" || peerKind === "array") {
    return `when.field "${when.field}" must reference a scalar field, found "${peerKind}"`;
  }
  const matchesKind = (lit: string | number | boolean | null): boolean => {
    if (lit === null) return true;
    if (peerKind === "string") return typeof lit === "string";
    if (peerKind === "boolean") return typeof lit === "boolean";
    if (peerKind === "number") return typeof lit === "number";
    if (peerKind === "integer") return typeof lit === "number" && Number.isInteger(lit);
    return true;
  };
  if (when.equals !== undefined && !matchesKind(when.equals)) {
    return `when.equals value ${JSON.stringify(when.equals)} is incompatible with "${peerKind}" field "${when.field}"`;
  }
  if (when.notEquals !== undefined && !matchesKind(when.notEquals)) {
    return `when.notEquals value ${JSON.stringify(when.notEquals)} is incompatible with "${peerKind}" field "${when.field}"`;
  }
  if (when.in !== undefined && when.in.some((v) => !matchesKind(v))) {
    return `when.in literal values are incompatible with "${peerKind}" field "${when.field}"`;
  }
  return undefined;
}
