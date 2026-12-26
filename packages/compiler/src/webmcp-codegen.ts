import { BUILTIN_ASPECT_INTRINSIC_META } from "./aspect-metadata-ast";
import {
  collectEffectiveContractSpecs,
  deepMergeJsonSchemaConstraints,
  resolveRouteContractProjection,
  type ContractValidatorSpec,
} from "./contract-codegen";
import type { DataCatalogDocument } from "./data-catalog";
import { expandNonRecursiveJsonRefs, extractCatalogRouteSchemas, routeSchemaGraphKey } from "./route-schema-aot";
import type {
  ApplicationGraph,
  AspectRefNode,
  ControllerNode,
  Diagnostic,
  ModuleNode,
  RouteNode,
  WebMcpOptions,
} from "./types";
import { camelName, joinRoutePaths } from "./util";
import { featureTransitionForRoute } from "./feature";
import { COMPILER_DIAGNOSTIC_CODES } from "./validate";
import type { TSchema } from "typebox";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function effectiveAspectRole(ref: AspectRefNode): string | undefined {
  return ref.role ?? BUILTIN_ASPECT_INTRINSIC_META[ref.name]?.role;
}

function isGlobalReadCacheAspect(ref: AspectRefNode): boolean {
  const firstArg = ref.factoryArgs?.[0];
  return isPlainRecord(firstArg) && firstArg["scope"] === "global";
}

const VALID_TS_IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function formatTsPropertyKey(key: string): string {
  return VALID_TS_IDENT.test(key) ? key : JSON.stringify(key);
}

/**
 * Emits a pure, zero-import TypeScript type expression from a statically extracted
 * JSON Schema / TypeBox `TSchema`. Never emits `any` (uses `unknown` for opaque
 * fallbacks), guaranteeing compatibility with `scanGeneratedArtifacts`.
 */
export function renderJsonSchemaToTsType(
  rawSchema: Record<string, unknown> | undefined,
  externalSchemas?: ReadonlyMap<string, TSchema>,
  depth = 0,
): string {
  if (!rawSchema || depth > 16) return "unknown";
  const expanded = (expandNonRecursiveJsonRefs(rawSchema as TSchema, externalSchemas) ?? rawSchema) as Record<string, unknown>;

  if ("const" in expanded) {
    const c = expanded["const"];
    if (typeof c === "string" || typeof c === "number" || typeof c === "boolean") {
      return JSON.stringify(c);
    }
    if (c === null) return "null";
  }

  if (Array.isArray(expanded["enum"]) && expanded["enum"].length > 0) {
    const literals = expanded["enum"].map((item) => {
      if (typeof item === "string" || typeof item === "number" || typeof item === "boolean") {
        return JSON.stringify(item);
      }
      if (item === null) return "null";
      return "unknown";
    });
    return [...new Set(literals)].join(" | ");
  }

  const anyOf = Array.isArray(expanded["anyOf"])
    ? expanded["anyOf"]
    : Array.isArray(expanded["oneOf"])
      ? expanded["oneOf"]
      : undefined;
  if (anyOf && anyOf.length > 0) {
    const members = anyOf.map((branch) =>
      isPlainRecord(branch) ? renderJsonSchemaToTsType(branch, externalSchemas, depth + 1) : "unknown",
    );
    const union = [...new Set(members)].join(" | ");
    return expanded["nullable"] === true ? `(${union}) | null` : union;
  }

  if (Array.isArray(expanded["allOf"]) && expanded["allOf"].length > 0) {
    const members = expanded["allOf"].map((branch) =>
      isPlainRecord(branch) ? `(${renderJsonSchemaToTsType(branch, externalSchemas, depth + 1)})` : "unknown",
    );
    return members.join(" & ");
  }

  const schemaType = expanded["type"];
  if (Array.isArray(schemaType)) {
    const parts = schemaType.map((t) =>
      typeof t === "string" ? renderJsonSchemaToTsType({ ...expanded, type: t }, externalSchemas, depth + 1) : "unknown",
    );
    return [...new Set(parts)].join(" | ");
  }

  let rendered: string;
  switch (schemaType) {
    case "string":
      rendered = "string";
      break;
    case "number":
    case "integer":
      rendered = "number";
      break;
    case "boolean":
      rendered = "boolean";
      break;
    case "null":
      rendered = "null";
      break;
    case "array": {
      if (Array.isArray(expanded["prefixItems"])) {
        const tupleItems = expanded["prefixItems"].map((item) =>
          isPlainRecord(item) ? renderJsonSchemaToTsType(item, externalSchemas, depth + 1) : "unknown",
        );
        rendered = `readonly [${tupleItems.join(", ")}]`;
      } else if (Array.isArray(expanded["items"])) {
        const tupleItems = expanded["items"].map((item) =>
          isPlainRecord(item) ? renderJsonSchemaToTsType(item, externalSchemas, depth + 1) : "unknown",
        );
        rendered = `readonly [${tupleItems.join(", ")}]`;
      } else if (isPlainRecord(expanded["items"])) {
        const itemType = renderJsonSchemaToTsType(expanded["items"], externalSchemas, depth + 1);
        rendered = `Array<${itemType}>`;
      } else {
        rendered = "Array<unknown>";
      }
      break;
    }
    case "object": {
      const props = isPlainRecord(expanded["properties"]) ? expanded["properties"] : undefined;
      const reqSet = new Set<string>(
        Array.isArray(expanded["required"])
          ? expanded["required"].filter((r): r is string => typeof r === "string")
          : [],
      );
      if (props && Object.keys(props).length > 0) {
        const fields = Object.entries(props).map(([propKey, propVal]) => {
          const propType = isPlainRecord(propVal)
            ? renderJsonSchemaToTsType(propVal, externalSchemas, depth + 1)
            : "unknown";
          const optionalMark = reqSet.has(propKey) ? "" : "?";
          return `${formatTsPropertyKey(propKey)}${optionalMark}: ${propType}`;
        });
        rendered = `{ ${fields.join("; ")} }`;
      } else if (isPlainRecord(expanded["additionalProperties"])) {
        const valType = renderJsonSchemaToTsType(expanded["additionalProperties"], externalSchemas, depth + 1);
        rendered = `Record<string, ${valType}>`;
      } else if (
        isPlainRecord(expanded["patternProperties"])
        && Object.values(expanded["patternProperties"]).some(isPlainRecord)
      ) {
        const firstVal = Object.values(expanded["patternProperties"]).find(isPlainRecord);
        const valType = renderJsonSchemaToTsType(firstVal, externalSchemas, depth + 1);
        rendered = `Record<string, ${valType}>`;
      } else {
        rendered = "Record<string, unknown>";
      }
      break;
    }
    default: {
      if (isPlainRecord(expanded["properties"])) {
        rendered = renderJsonSchemaToTsType({ ...expanded, type: "object" }, externalSchemas, depth + 1);
      } else {
        rendered = "unknown";
      }
      break;
    }
  }

  if (expanded["nullable"] === true && rendered !== "null") {
    return `${rendered} | null`;
  }
  return rendered;
}

export function buildStandaloneSchemaLookup(
  graph: Pick<ApplicationGraph, "routeSchemas">,
  catalog?: DataCatalogDocument,
): {
  readonly externalIndex: ReadonlyMap<string, TSchema>;
  resolveSchema(importPath: string | undefined, symbol: string | undefined): Record<string, unknown> | undefined;
} {
  const catalogSchemas = catalog ? extractCatalogRouteSchemas(catalog) : undefined;
  const routeSchemas = graph.routeSchemas ?? {};
  const externalIndex = new Map<string, TSchema>();
  if (catalogSchemas) {
    for (const [name, schema] of catalogSchemas.entries()) {
      externalIndex.set(name, schema);
    }
  }
  for (const [key, raw] of Object.entries(routeSchemas)) {
    if (!isPlainRecord(raw)) continue;
    const colon = key.lastIndexOf(":");
    const sym = colon >= 0 ? key.slice(colon + 1) : key;
    if (sym && !externalIndex.has(sym)) {
      externalIndex.set(sym, raw as TSchema);
    }
    if (typeof raw["$id"] === "string" && raw["$id"].length > 0) {
      externalIndex.set(raw["$id"], raw as TSchema);
    }
  }

  return {
    externalIndex,
    resolveSchema(importPath: string | undefined, symbol: string | undefined): Record<string, unknown> | undefined {
      if (!symbol) return undefined;
      const stripped = importPath?.replace(/^(?:\.\/)+/, "");
      const candidates = [
        routeSchemaGraphKey(importPath, symbol),
        ...(stripped && stripped !== importPath ? [routeSchemaGraphKey(stripped, symbol)] : []),
        ...(stripped ? [routeSchemaGraphKey(`./${stripped}`, symbol)] : []),
        routeSchemaGraphKey(undefined, symbol),
      ];
      for (const key of candidates) {
        const hit = routeSchemas[key];
        if (hit && isPlainRecord(hit)) {
          return (expandNonRecursiveJsonRefs(hit as TSchema, externalIndex) ?? hit) as Record<string, unknown>;
        }
      }
      const catHit = catalogSchemas?.get(symbol);
      if (catHit && isPlainRecord(catHit)) {
        return catHit as Record<string, unknown>;
      }
      return undefined;
    },
  };
}

export function isSchemaCompletelyOptional(schema: Record<string, unknown> | undefined): boolean {
  if (!schema) return false;
  if (Array.isArray(schema["anyOf"]) && schema["anyOf"].some((b) => isPlainRecord(b) && b["type"] === "undefined")) {
    return true;
  }
  if (schema["type"] === "object") {
    const req = Array.isArray(schema["required"])
      ? schema["required"].filter((k): k is string => typeof k === "string")
      : [];
    return req.length === 0;
  }
  return false;
}

export interface WebMcpRouteMeta {
  readonly enabled: boolean;
  readonly name?: string;
  readonly description?: string;
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly requiresConfirmation?: boolean;
}

export function resolveWebMcpRouteMeta(
  route: RouteNode,
  webMcpOptions?: WebMcpOptions,
): WebMcpRouteMeta {
  if (
    route.sse !== undefined
    || route.ndjson !== undefined
    || route.contract?.response === "stream"
    || route.contract?.response === "binary"
    || route.redirectTo !== undefined
  ) {
    return { enabled: false };
  }
  const raw = route.data?.["webmcp"] !== undefined ? route.data["webmcp"] : route.data?.["mcp"];
  if (raw === false) {
    return { enabled: false };
  }
  if (raw === true) {
    return { enabled: true };
  }
  if (isPlainRecord(raw)) {
    if (raw["enabled"] === false) return { enabled: false };
    return {
      enabled: true,
      ...(typeof raw["name"] === "string" && raw["name"].trim() ? { name: raw["name"].trim() } : {}),
      ...(typeof raw["description"] === "string" && raw["description"].trim() ? { description: raw["description"].trim() } : {}),
      ...(typeof raw["readOnlyHint"] === "boolean" ? { readOnlyHint: raw["readOnlyHint"] } : {}),
      ...(typeof raw["destructiveHint"] === "boolean" ? { destructiveHint: raw["destructiveHint"] } : {}),
      ...(typeof raw["requiresConfirmation"] === "boolean" ? { requiresConfirmation: raw["requiresConfirmation"] } : {}),
    };
  }
  if (webMcpOptions?.expose === "all-governed") {
    return { enabled: true };
  }
  return { enabled: false };
}

interface ExtractedBoundaryProperties {
  readonly properties: Record<string, Record<string, unknown>>;
  readonly required: Set<string>;
}

function sanitizeJsonSchemaProperty(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k === "~kind" || k === "~hint" || k === "~optional" || k === "~readonly" || k === "x-supacloud-http-coerce") {
      continue;
    }
    if (isPlainRecord(v)) {
      out[k] = sanitizeJsonSchemaProperty(v);
    } else if (Array.isArray(v)) {
      out[k] = v.map((item) => (isPlainRecord(item) ? sanitizeJsonSchemaProperty(item) : item));
    } else {
      out[k] = v;
    }
  }
  return out;
}

function extractObjectPropertiesForWebMcp(
  schema: Record<string, unknown> | undefined,
  fallbackKeys?: readonly string[],
  fallbackRequired = false,
): ExtractedBoundaryProperties {
  const properties: Record<string, Record<string, unknown>> = {};
  const required = new Set<string>();

  if (schema && isPlainRecord(schema["properties"])) {
    const reqList = Array.isArray(schema["required"])
      ? schema["required"].filter((r): r is string => typeof r === "string")
      : [];
    for (const r of reqList) required.add(r);
    for (const [propName, propVal] of Object.entries(schema["properties"])) {
      if (isPlainRecord(propVal)) {
        properties[propName] = sanitizeJsonSchemaProperty(propVal);
      } else {
        properties[propName] = { type: "string" };
      }
    }
    return { properties, required };
  }

  for (const key of fallbackKeys ?? []) {
    if (!key || key === "*") continue;
    properties[key] = { type: "string" };
    if (fallbackRequired) required.add(key);
  }
  return { properties, required };
}

function snakeSlug(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
}

function defaultWebMcpToolName(
  controller: ControllerNode,
  route: RouteNode,
  toolPrefix?: string,
): string {
  const ctrlBase = snakeSlug(controller.className.replace(/Controller$/, "")) || "api";
  const handlerBase = snakeSlug(route.handler) || route.method.toLowerCase();
  const base = `${ctrlBase}_${handlerBase}`;
  return toolPrefix?.trim() ? `${snakeSlug(toolPrefix)}_${base}` : base;
}

export interface FlattenedWebMcpToolSpec {
  readonly module: ModuleNode;
  readonly controller: ControllerNode;
  readonly route: RouteNode;
  readonly controllerKey: string;
  readonly toolName: string;
  readonly description: string;
  readonly method: RouteNode["method"];
  readonly fullPath: string;
  readonly auth: "public" | "authenticated" | "permission";
  readonly permission?: string;
  readonly requiresIdempotency: boolean;
  readonly readOnlyHint: boolean;
  readonly destructiveHint: boolean;
  readonly idempotentHint: boolean;
  readonly consequentialHint: boolean;
  readonly requiresConfirmation: boolean;
  readonly paramKeys: readonly string[];
  readonly queryKeys: readonly string[];
  readonly bodyKeys: readonly string[];
  readonly wrappedBodyKey?: string;
  readonly hasRouteInput: boolean;
  readonly inputOptional: boolean;
  readonly inputSchema: {
    readonly type: "object";
    readonly properties: Record<string, Record<string, unknown>>;
    readonly required?: readonly string[];
    readonly additionalProperties: false;
  };
  readonly collisions: ReadonlyArray<{
    readonly key: string;
    readonly firstBoundary: "params" | "query" | "body";
    readonly secondBoundary: "params" | "query" | "body";
  }>;
}

export function collectWebMcpToolSpecs(
  graph: ApplicationGraph,
  options: {
    readonly webMcp?: WebMcpOptions;
    readonly catalog?: DataCatalogDocument;
    readonly contracts?: readonly ContractValidatorSpec[];
    readonly inspectExplicitOnlyWhenDisabled?: boolean;
  } = {},
): FlattenedWebMcpToolSpec[] {
  const lookup = buildStandaloneSchemaLookup(graph, options.catalog);
  const effectiveContractSpecs = collectEffectiveContractSpecs(graph, options.contracts);
  const specs: FlattenedWebMcpToolSpec[] = [];
  const usedNames = new Set<string>();

  for (const mod of graph.modules) {
    for (const controller of mod.controllers) {
      const controllerKey = camelName(controller.className.replace(/Controller$/, "") || controller.className);
      for (const route of controller.routes) {
        const meta = resolveWebMcpRouteMeta(
          route,
          options.inspectExplicitOnlyWhenDisabled ? { ...options.webMcp, expose: options.webMcp?.expose ?? "opt-in" } : options.webMcp,
        );
        if (!meta.enabled) continue;

        const fullPath = joinRoutePaths(controller.path, route.path);
        const featureTransition = featureTransitionForRoute(mod, controller, route);
        const boundCommand = route.command
          ? mod.commands.find((c) => c.className === route.command || c.name === route.command)
          : undefined;
        const featureCommand = featureTransition?.command
          ? mod.commands.find((c) => c.className === featureTransition.command || c.name === featureTransition.command)
          : undefined;
        const governedCommand = boundCommand ?? featureCommand;

        const paramsSchema = lookup.resolveSchema(
          route.params ? controller.schemaImports?.[route.params] : undefined,
          route.params,
        );
        const querySchema = lookup.resolveSchema(
          route.query ? controller.schemaImports?.[route.query] : undefined,
          route.query,
        );
        const bodySchema = lookup.resolveSchema(
          route.body ? controller.schemaImports?.[route.body] : undefined,
          route.body,
        );

        const pathParams = (route.pathParams ?? []).filter((p) => p !== "*");
        const paramsProps = extractObjectPropertiesForWebMcp(paramsSchema, pathParams, true);
        const queryProps = extractObjectPropertiesForWebMcp(querySchema, route.queryBindings ?? [], false);

        const bodyIsNonObject = Boolean(
          route.body
          && bodySchema
          && bodySchema["type"] !== "object"
          && !isPlainRecord(bodySchema["properties"]),
        );
        const bodyProps = bodyIsNonObject
          ? {
              properties: { body: sanitizeJsonSchemaProperty(bodySchema!) },
              required: new Set<string>(isSchemaCompletelyOptional(bodySchema) ? [] : ["body"]),
            }
          : extractObjectPropertiesForWebMcp(bodySchema);

        const contractProjection = resolveRouteContractProjection({
          module: mod,
          controller,
          route,
          effectiveSpecs: effectiveContractSpecs,
          ...(governedCommand
            ? { boundCommandName: governedCommand.name, boundCommandClassName: governedCommand.className }
            : {}),
          pathParamNames: pathParams,
          queryParamNames: Object.keys(queryProps.properties),
          bodyPropertyNames: bodyIsNonObject ? [] : Object.keys(bodyProps.properties),
          hasBody: Boolean(route.body || route.parse === "none"),
        });
        for (const [key, overlay] of Object.entries(contractProjection.paramConstraints)) {
          paramsProps.properties[key] = deepMergeJsonSchemaConstraints(
            paramsProps.properties[key] ?? { type: "string" },
            overlay,
          );
        }
        for (const reqKey of contractProjection.paramRequired) {
          paramsProps.properties[reqKey] ??= { type: "string" };
          paramsProps.required.add(reqKey);
        }
        for (const [key, overlay] of Object.entries(contractProjection.queryConstraints)) {
          queryProps.properties[key] = deepMergeJsonSchemaConstraints(
            queryProps.properties[key] ?? { type: "string" },
            overlay,
          );
        }
        for (const reqKey of contractProjection.queryRequired) {
          queryProps.properties[reqKey] ??= { type: "string" };
          queryProps.required.add(reqKey);
        }
        if (!bodyIsNonObject && contractProjection.bodyOverlaySchema) {
          const mergedBodyObj = deepMergeJsonSchemaConstraints(
            {
              type: "object",
              properties: bodyProps.properties,
              required: [...bodyProps.required],
            },
            contractProjection.bodyOverlaySchema,
          );
          if (isPlainRecord(mergedBodyObj["properties"])) {
            for (const [propKey, propVal] of Object.entries(mergedBodyObj["properties"])) {
              if (isPlainRecord(propVal)) {
                bodyProps.properties[propKey] = propVal;
              }
            }
          }
          if (isUnknownArray(mergedBodyObj["required"])) {
            for (let i: number = 0; i < mergedBodyObj["required"].length; i += 1) {
              const reqItem = mergedBodyObj["required"][i];
              if (typeof reqItem === "string") {
                bodyProps.required.add(reqItem);
              }
            }
          }
        }

        const ownerByKey = new Map<string, "params" | "query" | "body">();
        const collisions: Array<{
          readonly key: string;
          readonly firstBoundary: "params" | "query" | "body";
          readonly secondBoundary: "params" | "query" | "body";
        }> = [];
        const mergedProperties: Record<string, Record<string, unknown>> = {};
        const mergedRequired = new Set<string>();

        const registerBoundary = (
          boundary: "params" | "query" | "body",
          extracted: ExtractedBoundaryProperties,
        ) => {
          for (const [key, propSchema] of Object.entries(extracted.properties)) {
            const existingOwner = ownerByKey.get(key);
            if (existingOwner && existingOwner !== boundary) {
              collisions.push({
                key,
                firstBoundary: existingOwner,
                secondBoundary: boundary,
              });
              continue;
            }
            ownerByKey.set(key, boundary);
            mergedProperties[key] = propSchema;
            if (extracted.required.has(key)) {
              mergedRequired.add(key);
            }
          }
        };

        registerBoundary("params", paramsProps);
        registerBoundary("query", queryProps);
        registerBoundary("body", bodyProps);

        const wovenChain: readonly AspectRefNode[] = [
          ...(mod.aspects ?? []),
          ...(route.aspects ?? []),
          ...(governedCommand?.aspects ?? []),
        ];
        const hasAspectImpliedAuth = wovenChain.some((ref) => {
          const role = effectiveAspectRole(ref);
          return role === "authz" || (role === "read-cache" && !isGlobalReadCacheAspect(ref));
        });
        const effectivePermission = route.permission ?? governedCommand?.permission ?? featureTransition?.permission;
        const effectiveIdempotency = route.idempotency ?? boundCommand?.idempotency ?? featureTransition?.idempotency;
        const baseAuth = route.auth ?? "authenticated";
        const auth: "public" | "authenticated" | "permission" = effectivePermission
          ? "permission"
          : (baseAuth === "public" && hasAspectImpliedAuth ? "authenticated" : baseAuth);

        const isSafeRead = route.method === "GET" || route.method === "HEAD";
        const readOnlyHint = meta.readOnlyHint ?? isSafeRead;
        const destructiveHint = meta.destructiveHint ?? (route.method === "DELETE");
        const requiresIdempotency = effectiveIdempotency === "required";
        const idempotentHint =
          isSafeRead
          || route.method === "PUT"
          || route.method === "DELETE"
          || requiresIdempotency;
        const consequentialHint = !readOnlyHint;
        const requiresConfirmation = meta.requiresConfirmation ?? destructiveHint;

        let candidateName = meta.name ?? defaultWebMcpToolName(controller, route, options.webMcp?.toolPrefix);
        if (usedNames.has(candidateName)) {
          let suffix = 2;
          while (usedNames.has(`${candidateName}_${suffix}`)) suffix += 1;
          candidateName = `${candidateName}_${suffix}`;
        }
        usedNames.add(candidateName);

        const description =
          meta.description
          ?? route.title
          ?? `${route.method} ${fullPath} (${controller.className}.${route.handler})`;

        const hasParamsInput = Boolean(route.params || pathParams.length > 0 || Object.keys(paramsProps.properties).length > 0);
        const hasQueryInput = Boolean(route.query || (route.queryBindings?.length ?? 0) > 0 || Object.keys(queryProps.properties).length > 0);
        const hasBodyInput = Boolean(route.body || route.parse === "none" || (!bodyIsNonObject && Object.keys(bodyProps.properties).length > 0));
        const hasRouteInput = hasParamsInput || hasQueryInput || hasBodyInput;
        const inputOptional =
          mergedRequired.size === 0
          && !hasParamsInput
          && (!hasBodyInput || (route.body !== undefined && isSchemaCompletelyOptional(bodySchema)))
          && (!hasQueryInput || (route.query !== undefined && isSchemaCompletelyOptional(querySchema)));

        const requiredArray = [...mergedRequired].sort();
        specs.push({
          module: mod,
          controller,
          route,
          controllerKey,
          toolName: candidateName,
          description,
          method: route.method,
          fullPath,
          auth,
          ...(effectivePermission ? { permission: effectivePermission } : {}),
          requiresIdempotency,
          readOnlyHint,
          destructiveHint,
          idempotentHint,
          consequentialHint,
          requiresConfirmation,
          paramKeys: Object.keys(paramsProps.properties).sort(),
          queryKeys: Object.keys(queryProps.properties).sort(),
          bodyKeys: bodyIsNonObject ? [] : Object.keys(bodyProps.properties).sort(),
          ...(bodyIsNonObject ? { wrappedBodyKey: "body" } : {}),
          hasRouteInput,
          inputOptional,
          inputSchema: {
            type: "object",
            properties: mergedProperties,
            ...(requiredArray.length > 0 ? { required: requiredArray } : {}),
            additionalProperties: false,
          },
          collisions,
        });
      }
    }
  }

  return specs;
}

export function validateWebMcpInputCollisions(
  graph: ApplicationGraph,
  options: {
    readonly generateWebMcp?: boolean;
    readonly webMcp?: WebMcpOptions;
    readonly catalog?: DataCatalogDocument;
    readonly contracts?: readonly ContractValidatorSpec[];
  } = {},
): Diagnostic[] {
  const specs = collectWebMcpToolSpecs(graph, {
    ...(options.webMcp ? { webMcp: options.webMcp } : {}),
    ...(options.catalog ? { catalog: options.catalog } : {}),
    ...(options.contracts ? { contracts: options.contracts } : {}),
    inspectExplicitOnlyWhenDisabled: options.generateWebMcp !== true,
  });
  const meta = COMPILER_DIAGNOSTIC_CODES["webmcp-input-property-collision"];
  const diagnostics: Diagnostic[] = [];
  for (const spec of specs) {
    for (const collision of spec.collisions) {
      diagnostics.push({
        severity: "error",
        code: "webmcp-input-property-collision",
        ...(meta ? { errorCode: meta.code, docsUrl: meta.docsUrl } : {}),
        file: spec.controller.file,
        message: `WebMCP route ${spec.method} ${spec.fullPath} (${spec.controller.className}.${spec.route.handler}) has duplicate property "${collision.key}" across "${collision.firstBoundary}" and "${collision.secondBoundary}" schemas when flattening tool input.`,
        suggestion: `Rename "${collision.key}" in either ${collision.firstBoundary} or ${collision.secondBoundary} so the flattened WebMCP inputSchema has unambiguous property ownership, or opt the route out with data: { mcp: false }.`,
      });
    }
  }
  return diagnostics;
}

/**
 * Generates `generated/webmcp.ts` targeting the W3C / Chrome 150-156 WebMCP
 * `document.modelContext` (`navigator.modelContext` fallback) browser API.
 */
export function renderWebMcpModule(
  graph: ApplicationGraph,
  options: {
    readonly webMcp?: WebMcpOptions;
    readonly catalog?: DataCatalogDocument;
    readonly contracts?: readonly ContractValidatorSpec[];
  } = {},
): string {
  const specs = collectWebMcpToolSpecs(graph, {
    ...(options.webMcp ? { webMcp: options.webMcp } : {}),
    ...(options.catalog ? { catalog: options.catalog } : {}),
    ...(options.contracts ? { contracts: options.contracts } : {}),
  });

  const descriptorEntries = specs.map((spec) => {
    const descriptorObj = {
      name: spec.toolName,
      description: spec.description,
      method: spec.method,
      path: spec.fullPath,
      controller: spec.controllerKey,
      handler: spec.route.handler,
      auth: spec.auth,
      ...(spec.permission ? { permission: spec.permission } : {}),
      requiresIdempotency: spec.requiresIdempotency,
      paramKeys: spec.paramKeys,
      queryKeys: spec.queryKeys,
      bodyKeys: spec.bodyKeys,
      ...(spec.wrappedBodyKey ? { wrappedBodyKey: spec.wrappedBodyKey } : {}),
      hasRouteInput: spec.hasRouteInput,
      inputSchema: spec.inputSchema,
      annotations: {
        readOnlyHint: spec.readOnlyHint,
        destructiveHint: spec.destructiveHint,
        idempotentHint: spec.idempotentHint,
        consequentialHint: spec.consequentialHint,
        requiresConfirmation: spec.requiresConfirmation,
      },
    };

    const procMember = spec.method === "GET" || spec.method === "HEAD" ? "query" : "mutate";
    const unflattenLines: string[] = [
      `      const routeInput: Record<string, unknown> = {};`,
    ];
    if (spec.hasRouteInput) {
      if (spec.paramKeys.length > 0) {
        unflattenLines.push(`      routeInput["params"] = pickKeys(flatInput, ${JSON.stringify(spec.paramKeys)});`);
      }
      if (spec.queryKeys.length > 0) {
        unflattenLines.push(`      routeInput["query"] = pickKeys(flatInput, ${JSON.stringify(spec.queryKeys)});`);
      }
      if (spec.wrappedBodyKey) {
        unflattenLines.push(`      if (Object.hasOwn(flatInput, ${JSON.stringify(spec.wrappedBodyKey)})) {`);
        unflattenLines.push(`        routeInput["body"] = flatInput[${JSON.stringify(spec.wrappedBodyKey)}];`);
        unflattenLines.push(`      }`);
      } else if (spec.bodyKeys.length > 0) {
        unflattenLines.push(`      routeInput["body"] = pickKeys(flatInput, ${JSON.stringify(spec.bodyKeys)});`);
      }
    }
    unflattenLines.push(
      `      const invoke = client.${spec.controllerKey}.${spec.route.handler}.${procMember} as unknown as (input: Record<string, unknown>, exec?: ProcedureExecutionOptions) => Promise<unknown>;`,
    );
    unflattenLines.push(`      const result = await invoke(routeInput, execOptions);`);

    return [
      `  {`,
      `    meta: ${JSON.stringify(descriptorObj, null, 2).split("\n").join("\n    ")},`,
      `    async invoke(client: ApiClient, flatInput: Readonly<Record<string, unknown>>, execOptions: ProcedureExecutionOptions): Promise<unknown> {`,
      ...unflattenLines,
      `      return result;`,
      `    },`,
      `  }`,
    ].join("\n");
  });

  return [
    `// AUTO-GENERATED BY @supacloud/compiler. DO NOT EDIT.`,
    `import type { ApiClient, ProcedureExecutionOptions } from "./client";`,
    ``,
    `export interface WebMcpToolAnnotations {`,
    `  readonly readOnlyHint: boolean;`,
    `  readonly destructiveHint: boolean;`,
    `  readonly idempotentHint: boolean;`,
    `  readonly consequentialHint: boolean;`,
    `  readonly requiresConfirmation: boolean;`,
    `}`,
    ``,
    `export interface WebMcpJsonSchema {`,
    `  readonly type: "object";`,
    `  readonly properties: Readonly<Record<string, Readonly<Record<string, unknown>>>>;`,
    `  readonly required?: readonly string[];`,
    `  readonly additionalProperties?: boolean;`,
    `}`,
    ``,
    `export interface WebMcpCallContext {`,
    `  readonly signal?: AbortSignal;`,
    `}`,
    ``,
    `export interface WebMcpToolDefinition {`,
    `  readonly name: string;`,
    `  readonly description: string;`,
    `  readonly inputSchema: WebMcpJsonSchema;`,
    `  readonly annotations: WebMcpToolAnnotations;`,
    `  execute(input: Readonly<Record<string, unknown>>, context?: WebMcpCallContext): Promise<string>;`,
    `}`,
    ``,
    `export interface WebMcpRegisterToolOptions {`,
    `  readonly signal?: AbortSignal;`,
    `  readonly exposedTo?: readonly string[];`,
    `}`,
    ``,
    `export interface WebMcpModelContext {`,
    `  registerTool(tool: WebMcpToolDefinition, options?: WebMcpRegisterToolOptions): (() => void) | { unregister?: () => void } | void;`,
    `  unregisterTool?(name: string): void;`,
    `}`,
    ``,
    `export interface WebMcpConfirmationRequest {`,
    `  readonly toolName: string;`,
    `  readonly method: string;`,
    `  readonly path: string;`,
    `  readonly input: Readonly<Record<string, unknown>>;`,
    `}`,
    ``,
    `export interface RegisterWebMcpToolsOptions {`,
    `  /** Explicit W3C ModelContext override (defaults to document.modelContext ?? navigator.modelContext). */`,
    `  readonly modelContext?: WebMcpModelContext | null;`,
    `  /** Active user permission set used to prune unauthorized tools prior to registration. */`,
    `  readonly permissions?: ReadonlySet<string> | readonly string[];`,
    `  /** Whether the current browser session is authenticated (defaults to true when permissions are non-empty). */`,
    `  readonly isAuthenticated?: boolean | (() => boolean);`,
    `  /** Lifecycle AbortSignal unregistering all tools when aborted. */`,
    `  readonly signal?: AbortSignal;`,
    `  /** Optional origin allowlist forwarded to registerTool(..., { exposedTo }). */`,
    `  readonly exposedTo?: readonly string[];`,
    `  /** Optional human-in-the-loop confirmation gate invoked for tools with annotations.requiresConfirmation. */`,
    `  readonly confirm?: (request: WebMcpConfirmationRequest) => boolean | Promise<boolean>;`,
    `  /** Optional custom Idempotency-Key factory for idempotent command tools (defaults to crypto.randomUUID()). */`,
    `  readonly createIdempotencyKey?: () => string;`,
    `}`,
    ``,
    `export interface WebMcpRegistrationHandle {`,
    `  readonly supported: boolean;`,
    `  readonly registeredTools: readonly string[];`,
    `  dispose(): void;`,
    `}`,
    ``,
    `export interface CompiledWebMcpToolMeta {`,
    `  readonly name: string;`,
    `  readonly description: string;`,
    `  readonly method: string;`,
    `  readonly path: string;`,
    `  readonly controller: string;`,
    `  readonly handler: string;`,
    `  readonly auth: "public" | "authenticated" | "permission";`,
    `  readonly permission?: string;`,
    `  readonly requiresIdempotency: boolean;`,
    `  readonly paramKeys: readonly string[];`,
    `  readonly queryKeys: readonly string[];`,
    `  readonly bodyKeys: readonly string[];`,
    `  readonly wrappedBodyKey?: string;`,
    `  readonly hasRouteInput: boolean;`,
    `  readonly inputSchema: WebMcpJsonSchema;`,
    `  readonly annotations: WebMcpToolAnnotations;`,
    `}`,
    ``,
    `interface CompiledWebMcpEntry {`,
    `  readonly meta: CompiledWebMcpToolMeta;`,
    `  invoke(client: ApiClient, flatInput: Readonly<Record<string, unknown>>, execOptions: ProcedureExecutionOptions): Promise<unknown>;`,
    `}`,
    ``,
    `function pickKeys(source: Readonly<Record<string, unknown>>, keys: readonly string[]): Record<string, unknown> {`,
    `  const picked: Record<string, unknown> = {};`,
    `  for (const key of keys) {`,
    `    if (Object.hasOwn(source, key) && source[key] !== undefined) {`,
    `      picked[key] = source[key];`,
    `    }`,
    `  }`,
    `  return picked;`,
    `}`,
    ``,
    `function resolveBrowserModelContext(explicit?: WebMcpModelContext | null): WebMcpModelContext | undefined {`,
    `  if (explicit !== undefined) return explicit ?? undefined;`,
    `  if (typeof document !== "undefined") {`,
    `    const docCtx = (document as unknown as { readonly modelContext?: WebMcpModelContext }).modelContext;`,
    `    if (docCtx && typeof docCtx.registerTool === "function") return docCtx;`,
    `  }`,
    `  if (typeof navigator !== "undefined") {`,
    `    const navCtx = (navigator as unknown as { readonly modelContext?: WebMcpModelContext }).modelContext;`,
    `    if (navCtx && typeof navCtx.registerTool === "function") return navCtx;`,
    `  }`,
    `  return undefined;`,
    `}`,
    ``,
    `function combineSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {`,
    `  if (a && b) return AbortSignal.any([a, b]);`,
    `  return a ?? b;`,
    `}`,
    ``,
    `function defaultIdempotencyKey(): string {`,
    `  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {`,
    `    return crypto.randomUUID();`,
    `  }`,
    `  return \`webmcp-\${Date.now()}-\${Math.random().toString(36).slice(2, 10)}\`;`,
    `}`,
    ``,
    `const COMPILED_WEBMCP_ENTRIES: readonly CompiledWebMcpEntry[] = [`,
    descriptorEntries.join(",\n"),
    `];`,
    ``,
    `export const WEBMCP_TOOL_CATALOG: readonly CompiledWebMcpToolMeta[] = Object.freeze(`,
    `  COMPILED_WEBMCP_ENTRIES.map((entry) => entry.meta),`,
    `);`,
    ``,
    `export function registerWebMcpTools(`,
    `  client: ApiClient,`,
    `  options: RegisterWebMcpToolsOptions = {},`,
    `): WebMcpRegistrationHandle {`,
    `  const modelContext = resolveBrowserModelContext(options.modelContext);`,
    `  if (!modelContext || options.signal?.aborted) {`,
    `    return { supported: Boolean(modelContext), registeredTools: [], dispose() {} };`,
    `  }`,
    `  const permissionSet = options.permissions instanceof Set`,
    `    ? options.permissions`,
    `    : Array.isArray(options.permissions)`,
    `      ? new Set<string>(options.permissions)`,
    `      : undefined;`,
    `  const isAuthenticated = typeof options.isAuthenticated === "function"`,
    `    ? options.isAuthenticated()`,
    `    : (options.isAuthenticated ?? Boolean(permissionSet && permissionSet.size > 0));`,
    `  const lifecycleController = new AbortController();`,
    `  const registrationSignal = combineSignals(options.signal, lifecycleController.signal)!;`,
    `  const teardowns: Array<() => void> = [];`,
    `  const registeredTools: string[] = [];`,
    ``,
    `  for (const entry of COMPILED_WEBMCP_ENTRIES) {`,
    `    const { meta } = entry;`,
    `    if (meta.auth === "authenticated" && !isAuthenticated) continue;`,
    `    if (meta.auth === "permission") {`,
    `      if (!permissionSet) continue;`,
    `      if (meta.permission && !permissionSet.has(meta.permission) && !permissionSet.has("*")) continue;`,
    `    }`,
    `    const tool: WebMcpToolDefinition = {`,
    `      name: meta.name,`,
    `      description: meta.description,`,
    `      inputSchema: meta.inputSchema,`,
    `      annotations: meta.annotations,`,
    `      async execute(rawInput, callContext) {`,
    `        const safeInput: Readonly<Record<string, unknown>> =`,
    `          typeof rawInput === "object" && rawInput !== null && !Array.isArray(rawInput)`,
    `            ? rawInput`,
    `            : {};`,
    `        if (meta.annotations.requiresConfirmation && options.confirm) {`,
    `          const approved = await options.confirm({`,
    `            toolName: meta.name,`,
    `            method: meta.method,`,
    `            path: meta.path,`,
    `            input: safeInput,`,
    `          });`,
    `          if (!approved) {`,
    `            throw new Error(\`User declined confirmation for WebMCP tool "\${meta.name}"\`);`,
    `          }`,
    `        }`,
    `        const callSignal = combineSignals(registrationSignal, callContext?.signal);`,
    `        const execOptions: ProcedureExecutionOptions = {`,
    `          ...(callSignal ? { signal: callSignal } : {}),`,
    `          ...(meta.requiresIdempotency`,
    `            ? { idempotencyKey: (options.createIdempotencyKey ?? defaultIdempotencyKey)() }`,
    `            : {}),`,
    `        };`,
    `        const output = await entry.invoke(client, safeInput, execOptions);`,
    `        return typeof output === "string" ? output : JSON.stringify(output ?? null);`,
    `      },`,
    `    };`,
    `    const regResult = modelContext.registerTool(tool, {`,
    `      signal: registrationSignal,`,
    `      ...(options.exposedTo ? { exposedTo: options.exposedTo } : {}),`,
    `    });`,
    `    registeredTools.push(meta.name);`,
    `    if (typeof regResult === "function") {`,
    `      teardowns.push(regResult);`,
    `    } else if (regResult && typeof regResult === "object" && typeof regResult.unregister === "function") {`,
    `      const unregister = regResult.unregister.bind(regResult);`,
    `      teardowns.push(unregister);`,
    `    } else if (typeof modelContext.unregisterTool === "function") {`,
    `      teardowns.push(() => modelContext.unregisterTool?.(meta.name));`,
    `    }`,
    `  }`,
    ``,
    `  let disposed = false;`,
    `  const dispose = (): void => {`,
    `    if (disposed) return;`,
    `    disposed = true;`,
    `    lifecycleController.abort();`,
    `    while (teardowns.length > 0) {`,
    `      const fn = teardowns.pop();`,
    `      try { fn?.(); } catch {}`,
    `    }`,
    `  };`,
    `  options.signal?.addEventListener("abort", dispose, { once: true });`,
    ``,
    `  return Object.freeze({`,
    `    supported: true,`,
    `    registeredTools: Object.freeze([...registeredTools]),`,
    `    dispose,`,
    `  });`,
    `}`,
    ``,
  ].join("\n");
}
