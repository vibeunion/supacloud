import { createHash } from "node:crypto";
import { BUILTIN_ASPECT_INTRINSIC_META } from "./aspect-metadata-ast";
import { classifyAspectPipelineExecutionMode } from "./aspect-testing";
import {
  collectEffectiveContractSpecs,
  resolveAutoWovenContractRefsForGraph,
  resolveRouteContractProjection,
} from "./contract-codegen";
import { featureTransitionForRoute } from "./feature";
import type {
  ApplicationGraph,
  AspectRefNode,
  ControllerNode,
} from "./types";
import {
  joinRoutePaths,
} from "./util";
import { classifyAgentOperationSemantics } from "./agent-surface";
import {
  inspectAotCoverage,
  type AotRouteCoverageEntry,
} from "./route-schema-aot";
import { buildStandaloneSchemaLookup } from "./webmcp-codegen";
import {
  HEADER,
  ImportManager,
  normalizedResponseEntries,
  pascalName,
  type GenerateOptions,
} from "./codegen-shared";

function isPlainObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function effectiveAspectRole(ref: AspectRefNode): string | undefined {
  return ref.role ?? BUILTIN_ASPECT_INTRINSIC_META[ref.name]?.role;
}

function isGlobalReadCacheAspect(ref: AspectRefNode): boolean {
  const firstArg = ref.factoryArgs?.[0];
  return isPlainObjectRecord(firstArg) && firstArg["scope"] === "global";
}

export function renderOpenApi(graph: ApplicationGraph, options?: GenerateOptions): string {
  const rootDir = options?.rootDir ?? process.cwd();
  const outDir = options?.outDir ?? process.cwd();
  const snapshots = options?.openApi?.snapshots !== false;
  const includeAotMetadata = options?.openApi?.includeAotMetadata === true;
  const aotCoverageByRoute = new Map<string, AotRouteCoverageEntry>();
  if (includeAotMetadata) {
    const coverage = inspectAotCoverage(graph, options?.catalog ? { catalog: options.catalog } : {});
    for (const r of coverage.routes) {
      aotCoverageByRoute.set(`${r.method} ${r.path}`, r);
    }
  }
  const effectiveContractSpecs = collectEffectiveContractSpecs(graph, options?.contracts);
  const autoWovenContracts = resolveAutoWovenContractRefsForGraph(graph, effectiveContractSpecs);
  const schemaLookup = buildStandaloneSchemaLookup(graph, options?.catalog);

  const imports = new ImportManager();
  const schemaLocals = new Map<string, string>();
  const schemaComponents = new Map<string, string>();
  const usedComponentNames = new Set<string>();
  const operationIds = new Set<string>();
  const definitions: Array<Record<string, unknown>> = [];

  const uniqueName = (candidate: string, used: Set<string>): string => {
    const base = candidate || "Schema";
    let name = base;
    let suffix = 2;
    while (used.has(name)) {
      name = `${base}${suffix}`;
      suffix += 1;
    }
    used.add(name);
    return name;
  };

  const symbolComponentRef = (
    controller: ControllerNode,
    symbol: string | undefined,
  ): string | undefined => {
    if (!symbol) return undefined;
    const importPath = controller.schemaImports?.[symbol];
    const key = `${importPath ?? ""}:${symbol}`;
    const existing = schemaLocals.get(key);
    const local = existing ?? imports.add(symbol, importPath);
    if (!existing) schemaLocals.set(key, local);
    if (!schemaComponents.has(key)) {
      schemaComponents.set(key, uniqueName(pascalName(local), usedComponentNames));
    }
    return schemaComponents.get(key);
  };

  const schemaRef = (
    controller: ControllerNode,
    route: ControllerNode["routes"][number],
    field: "body" | "params" | "query" | "headers" | "cookie" | "response",
  ): string | undefined => symbolComponentRef(controller, route[field]);

  const commandByClass = new Map(
    graph.modules.flatMap((module) => module.commands.flatMap((command) => [
      [command.className, command] as const,
      [command.name, command] as const,
    ])),
  );

  for (const module of graph.modules) {
    for (const controller of module.controllers) {
      for (const route of controller.routes) {
        const documentation = route.data?.["openapi"];
        if (documentation !== null && typeof documentation === "object"
          && "hide" in documentation && documentation.hide === true) continue;
        const fullPath = joinRoutePaths(controller.path, route.path);
        const responseEntries = normalizedResponseEntries(route.responses);
        const hasResponseMap = responseEntries.length > 0;
        const isSseRoute = route.sse !== undefined;
        const isNdjsonRoute = route.ndjson !== undefined;
        const pathParams = [...new Set([
          ...(fullPath.match(/:([A-Za-z0-9_]+)/g) ?? []).map((item) => item.slice(1)),
          ...(fullPath.endsWith("/*") ? ["*"] : []),
          ...(route.pathParams ?? []),
        ].filter((item) => item.length > 0))];
        const queryParams = [...new Set([
          ...(route.queryBindings ?? []),
          ...(route.handlerParams ?? [])
            .filter((param): param is typeof param & { bindingName: string } =>
              param.kind === "query" && param.bindingName !== undefined,
            )
            .map((param) => param.bindingName),
        ])];
        const operationBase = pascalName(`${module.name}_${controller.className}_${route.handler}`);
        const operationId = uniqueName(operationBase, operationIds);
        const command = route.command ? commandByClass.get(route.command) : undefined;
        const featureTransition = featureTransitionForRoute(module, controller, route);
        const featureCommand = featureTransition?.command === undefined
          ? undefined
          : commandByClass.get(featureTransition.command);
        const governedCommand = command ?? featureCommand;
        const idempotencyMode = route.idempotency
          ?? command?.idempotency
          ?? featureTransition?.idempotency
          ?? "none";
        const permission = route.permission ?? governedCommand?.permission ?? featureTransition?.permission;

        // Collect effective woven aspects across module -> route -> bound command (including pre-weave auto contracts)
        const routeAutoContractRefs = autoWovenContracts.byRoute.get(`${module.name}::${controller.className}::${route.handler}`) ?? [];
        const cmdAutoContractRefs = governedCommand
          ? (autoWovenContracts.byCommand.get(`${module.name}::${governedCommand.className}::${governedCommand.name}`) ?? [])
          : [];
        const effectiveRouteAspects: AspectRefNode[] = [
          ...(route.aspects ?? []),
          ...routeAutoContractRefs.filter((r) => !(route.aspects ?? []).some((existing) => existing.name === r.name)),
        ];
        const effectiveCommandAspects: AspectRefNode[] = [
          ...(governedCommand?.aspects ?? []),
          ...cmdAutoContractRefs.filter((r) => !(governedCommand?.aspects ?? []).some((existing) => existing.name === r.name)),
        ];
        const wovenChainEntries: Array<{
          readonly boundary: "module" | "route" | "command";
          readonly ref: AspectRefNode;
          readonly role?: string;
        }> = [
          ...(module.aspects ?? []).map((ref) => {
            const role = effectiveAspectRole(ref);
            return { boundary: "module" as const, ref, ...(role ? { role } : {}) };
          }),
          ...effectiveRouteAspects.map((ref) => {
            const role = effectiveAspectRole(ref);
            return { boundary: "route" as const, ref, ...(role ? { role } : {}) };
          }),
          ...effectiveCommandAspects.map((ref) => {
            const role = effectiveAspectRole(ref);
            return { boundary: "command" as const, ref, ...(role ? { role } : {}) };
          }),
        ];

        let hasAspectImpliedAuth = false;
        const aspectErrorResponses: Record<string, string> = {};
        for (const entry of wovenChainEntries) {
          if (entry.role === "authz") {
            hasAspectImpliedAuth = true;
            aspectErrorResponses["401"] ??= "Authentication required";
            aspectErrorResponses["403"] ??= "Permission denied";
          } else if (entry.role === "read-cache" && !isGlobalReadCacheAspect(entry.ref)) {
            hasAspectImpliedAuth = true;
            aspectErrorResponses["401"] ??= "Authentication or tenant identity is required";
          } else if (entry.role === "backpressure" || entry.role === "rate-limit") {
            const lowerName = entry.ref.name.toLowerCase();
            if (entry.role === "rate-limit" || lowerName.includes("rate")) {
              aspectErrorResponses["429"] ??= "Rate limit exceeded";
            } else {
              aspectErrorResponses["503"] ??= "Service backpressure or concurrency capacity exceeded";
            }
          } else if (entry.role === "bulkhead") {
            aspectErrorResponses["503"] ??= "Concurrency bulkhead capacity exceeded";
          } else if (entry.role === "circuit-breaker") {
            aspectErrorResponses["503"] ??= "Circuit breaker is open";
          } else if (entry.role === "timeout") {
            aspectErrorResponses["504"] ??= "Operation timed out";
          }
        }

        const requiresAuth =
          route.auth === "authenticated"
          || route.auth === "permission"
          || (route.guards?.length ?? 0) > 0
          || permission !== undefined
          || governedCommand !== undefined
          || hasAspectImpliedAuth;

        const resolvedQuerySchema = schemaLookup.resolveSchema(
          route.query ? controller.schemaImports?.[route.query] : undefined,
          route.query,
        );
        const resolvedHeadersSchema = schemaLookup.resolveSchema(
          route.headers ? controller.schemaImports?.[route.headers] : undefined,
          route.headers,
        );
        const resolvedCookieSchema = schemaLookup.resolveSchema(
          route.cookie ? controller.schemaImports?.[route.cookie] : undefined,
          route.cookie,
        );
        const resolvedBodySchema = schemaLookup.resolveSchema(
          route.body ? controller.schemaImports?.[route.body] : undefined,
          route.body,
        );
        const knownQueryNames = [
          ...new Set([
            ...queryParams,
            ...(resolvedQuerySchema && isPlainObjectRecord(resolvedQuerySchema["properties"])
              ? Object.keys(resolvedQuerySchema["properties"])
              : []),
          ]),
        ];
        const knownHeaderNames = resolvedHeadersSchema && isPlainObjectRecord(resolvedHeadersSchema["properties"])
          ? Object.keys(resolvedHeadersSchema["properties"])
          : [];
        const knownCookieNames = resolvedCookieSchema && isPlainObjectRecord(resolvedCookieSchema["properties"])
          ? Object.keys(resolvedCookieSchema["properties"])
          : [];
        const knownBodyPropNames = resolvedBodySchema && isPlainObjectRecord(resolvedBodySchema["properties"])
          ? Object.keys(resolvedBodySchema["properties"])
          : [];

        const contractProjection = resolveRouteContractProjection({
          module,
          controller,
          route,
          effectiveSpecs: effectiveContractSpecs,
          ...(governedCommand ? { boundCommandName: governedCommand.name, boundCommandClassName: governedCommand.className } : {}),
          pathParamNames: pathParams,
          queryParamNames: knownQueryNames,
          headerParamNames: knownHeaderNames,
          cookieParamNames: knownCookieNames,
          bodyPropertyNames: knownBodyPropNames,
          hasBody: Boolean(route.body || route.parse === "none"),
        });

        const aspectsMeta = wovenChainEntries.length > 0
          ? {
              executionMode: classifyAspectPipelineExecutionMode({
                kind: "route",
                moduleAspects: module.aspects,
                targetAspects: effectiveRouteAspects.length > 0 ? effectiveRouteAspects : undefined,
                ...(effectiveCommandAspects.length > 0 ? { boundCommandAspects: effectiveCommandAspects } : {}),
                isCommandBoundRoute: governedCommand !== undefined,
              }),
              chain: wovenChainEntries.map((entry) => ({
                name: entry.ref.name,
                boundary: entry.boundary,
                ...(entry.role ? { role: entry.role } : {}),
                ...(entry.ref.effectKind ? { effectKind: entry.ref.effectKind } : {}),
              })),
            }
          : undefined;

        const contractsMeta = contractProjection.validatorNames.length > 0
          ? {
              validators: [...contractProjection.validatorNames],
              preconditionCount: contractProjection.preconditionRules.length,
              postconditionCount: contractProjection.postconditionRules.length,
              preconditionPaths: [...new Set(contractProjection.preconditionRules.map((r) => r.path))],
              ...(contractProjection.postconditionRules.length > 0
                ? { postconditionPaths: [...new Set(contractProjection.postconditionRules.map((r) => r.path))] }
                : {}),
            }
          : undefined;

        const responseKind = isSseRoute
          ? "sse"
          : isNdjsonRoute
            ? "ndjson"
            : route.contract?.response;
        const responseContentType = isSseRoute
          ? "text/event-stream"
          : isNdjsonRoute
            ? "application/x-ndjson"
            : responseKind === "binary" || responseKind === "stream"
              ? "application/octet-stream"
              : "application/json";
        const ndjsonComponent = isNdjsonRoute ? symbolComponentRef(controller, route.ndjson) : undefined;
        const sseSingleComponent = typeof route.sse === "string" ? symbolComponentRef(controller, route.sse) : undefined;
        const sseEventComponents = route.sse && typeof route.sse === "object"
          ? Object.fromEntries(
              Object.entries(route.sse)
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([ev, sym]) => {
                  const comp = symbolComponentRef(controller, sym);
                  return comp ? [ev, comp] : [];
                })
                .filter((entry): entry is [string, string] => entry.length === 2),
            )
          : undefined;
        const definition: Record<string, unknown> = {
          method: route.method.toLowerCase(),
          path: fullPath,
          operationId,
          tags: [controller.className.replace(/Controller$/, "") || module.name],
          summary: route.title ?? `${route.method} ${fullPath}`,
          pathParams,
          queryParams,
          ...(schemaRef(controller, route, "params") === undefined
            ? {}
            : { paramsSchema: schemaRef(controller, route, "params") }),
          ...(schemaRef(controller, route, "query") === undefined
            ? {}
            : { querySchema: schemaRef(controller, route, "query") }),
          ...(schemaRef(controller, route, "headers") === undefined
            ? {}
            : { headersSchema: schemaRef(controller, route, "headers") }),
          ...(schemaRef(controller, route, "cookie") === undefined
            ? {}
            : { cookieSchema: schemaRef(controller, route, "cookie") }),
          ...(schemaRef(controller, route, "body") === undefined
            ? {}
            : { bodySchema: schemaRef(controller, route, "body") }),
          ...(hasResponseMap || isSseRoute || isNdjsonRoute || schemaRef(controller, route, "response") === undefined
            ? {}
            : { responseSchema: schemaRef(controller, route, "response") }),
          ...(hasResponseMap
            ? { responseSchemas: Object.fromEntries(responseEntries.map(([status, symbol]) => {
              const ref = symbolComponentRef(controller, symbol);
              return ref ? [status, ref] : [];
            }).filter((entry): entry is [string, string] => entry.length === 2)) }
            : {}),
          ...(ndjsonComponent === undefined ? {} : { ndjsonSchema: ndjsonComponent }),
          ...(sseSingleComponent === undefined ? {} : { sseSchema: sseSingleComponent }),
          ...(sseEventComponents && Object.keys(sseEventComponents).length > 0
            ? { sseEventSchemas: sseEventComponents }
            : {}),
          responseContentType,
          responseKind: responseKind ?? (route.nativeResponse ? "native-response" : undefined),
          ...(route.parse === undefined ? {} : { parse: route.parse }),
          ...(route.allowDeleteBody === undefined ? {} : { allowDeleteBody: route.allowDeleteBody }),
          ...(idempotencyMode === "none" ? {} : { idempotency: idempotencyMode }),
          module: module.name,
          controller: controller.className,
          handler: route.handler,
          ...(route.command === undefined && featureTransition?.command === undefined
            ? {} : { command: route.command ?? featureTransition?.command }),
          ...(permission === undefined ? {} : { permission }),
          ...(route.guards && route.guards.length > 0 ? { guards: route.guards } : {}),
          ...(route.canMatch && route.canMatch.length > 0 ? { canMatch: route.canMatch } : {}),
          ...(route.canDeactivate && route.canDeactivate.length > 0 ? { canDeactivate: route.canDeactivate } : {}),
          ...(route.contract === undefined ? {} : { contract: route.contract }),
          ...(route.data === undefined ? {} : { data: route.data }),
          ...(requiresAuth ? { requiresAuth: true } : {}),
          ...(Object.keys(aspectErrorResponses).length > 0 ? { aspectErrorResponses } : {}),
          ...(aspectsMeta ? { aspectsMeta } : {}),
          ...(contractsMeta ? { contractsMeta } : {}),
          ...(Object.keys(contractProjection.paramConstraints).length > 0
            ? { contractParamSchemas: contractProjection.paramConstraints }
            : {}),
          ...(Object.keys(contractProjection.queryConstraints).length > 0
            ? { contractQuerySchemas: contractProjection.queryConstraints }
            : {}),
          ...(contractProjection.queryRequired.size > 0
            ? { contractQueryRequired: [...contractProjection.queryRequired].sort() }
            : {}),
          ...(Object.keys(contractProjection.headerConstraints).length > 0
            ? { contractHeaderSchemas: contractProjection.headerConstraints }
            : {}),
          ...(contractProjection.headerRequired.size > 0
            ? { contractHeaderRequired: [...contractProjection.headerRequired].sort() }
            : {}),
          ...(Object.keys(contractProjection.cookieConstraints).length > 0
            ? { contractCookieSchemas: contractProjection.cookieConstraints }
            : {}),
          ...(contractProjection.cookieRequired.size > 0
            ? { contractCookieRequired: [...contractProjection.cookieRequired].sort() }
            : {}),
          ...(contractProjection.bodyOverlaySchema !== undefined
            ? { contractBodyOverlay: contractProjection.bodyOverlaySchema }
            : {}),
          ...(isSseRoute
            ? {
                streaming: {
                  protocol: "w3c-sse",
                  discriminated: Boolean(sseEventComponents),
                  ...(sseEventComponents ? { events: Object.keys(sseEventComponents) } : {}),
                  midStreamErrorFraming: "sse-error-event",
                },
              }
            : isNdjsonRoute
              ? {
                  streaming: {
                    protocol: "ndjson",
                    discriminated: false,
                    midStreamErrorFraming: "connection-abort",
                  },
                }
              : {}),
          ...(() => {
            if (!includeAotMetadata) return {};
            const cov = aotCoverageByRoute.get(`${route.method} ${fullPath}`);
            if (!cov) return {};
            return {
              aot: {
                executionMode: cov.executionMode,
                ...(cov.serializerTrustMode ? { serializerTrustMode: cov.serializerTrustMode } : {}),
                ...(cov.sseEventTrustModes ? { sseEventTrustModes: cov.sseEventTrustModes } : {}),
                promotedPathCount: cov.autoPromotedPaths?.length ?? 0,
                fallbackCount: cov.fallbacks.length,
              },
            };
          })(),
          agent: (() => {
            const effectiveCommandName = governedCommand?.name ?? route.command ?? featureTransition?.command;
            return classifyAgentOperationSemantics({
              method: route.method,
              path: fullPath,
              handler: route.handler,
              ...(effectiveCommandName !== undefined ? { commandName: effectiveCommandName } : {}),
              ...(permission === undefined ? {} : { permission }),
              idempotency: idempotencyMode,
            });
          })(),
        };
        definitions.push(definition);
      }
    }
  }

  const localByComponent = new Map<string, string>();
  for (const [key, component] of schemaComponents) {
    const local = schemaLocals.get(key);
    if (local) localByComponent.set(component, local);
  }
  const schemaRegistry = [...localByComponent.entries()]
    .map(([component, local]) => `  ${JSON.stringify(component)}: ${local},`);
  const configuredSecurity = options?.openApi?.securitySchemes ?? {};
  const securitySchemes = {
    bearerAuth: {
      type: "http",
      scheme: "bearer",
      bearerFormat: "JWT",
    },
    ...configuredSecurity,
  };
  const info = {
    title: options?.openApi?.title ?? "SupaCloud Application",
    version: options?.openApi?.version ?? "0.0.0",
    ...(options?.openApi?.description === undefined ? {} : { description: options.openApi.description }),
  };
  const servers = options?.openApi?.servers ?? [];
  const generatedImports = imports.render(rootDir, outDir);

  return [
    HEADER,
    "",
    ...generatedImports,
    ...(generatedImports.length > 0 ? [""] : []),
    "export type OpenApiSchema = Record<string, unknown>;",
    "",
    "export interface OpenApiDocument {",
    '  openapi: "3.1.0";',
    "  info: { title: string; version: string; description?: string };",
    "  servers?: readonly { url: string; description?: string }[];",
    "  paths: Record<string, Record<string, unknown>>;",
    "  components: {",
    "    schemas: Record<string, OpenApiSchema>;",
    "    securitySchemes: Record<string, Record<string, unknown>>;",
    "  };",
    "}",
    "",
    "type OpenApiRouteDefinition = {",
    "  method: string;",
    "  path: string;",
    "  operationId: string;",
    "  tags: readonly string[];",
    "  summary: string;",
    "  pathParams: readonly string[];",
    "  queryParams: readonly string[];",
    "  paramsSchema?: string;",
    "  querySchema?: string;",
    "  headersSchema?: string;",
    "  cookieSchema?: string;",
    "  bodySchema?: string;",
    "  responseSchema?: string;",
    "  responseSchemas?: Record<string, string>;",
    "  ndjsonSchema?: string;",
    "  sseSchema?: string;",
    "  sseEventSchemas?: Record<string, string>;",
    "  responseContentType: string;",
    "  responseKind?: string;",
    "  module: string;",
    "  controller: string;",
    "  handler: string;",
    "  command?: string;",
    "  permission?: string;",
    "  idempotency?: \"required\" | \"none\";",
    "  guards?: readonly string[];",
    "  canMatch?: readonly string[];",
    "  canDeactivate?: readonly string[];",
    "  contract?: Record<string, unknown>;",
    '  parse?: "none";',
    "  allowDeleteBody?: true;",
    "  data?: Record<string, unknown>;",
    "  requiresAuth?: boolean;",
    "  aspectErrorResponses?: Readonly<Record<string, string>>;",
    "  aspectsMeta?: Record<string, unknown>;",
    "  contractsMeta?: Record<string, unknown>;",
    "  contractParamSchemas?: Readonly<Record<string, OpenApiSchema>>;",
    "  contractQuerySchemas?: Readonly<Record<string, OpenApiSchema>>;",
    "  contractQueryRequired?: readonly string[];",
    "  contractHeaderSchemas?: Readonly<Record<string, OpenApiSchema>>;",
    "  contractHeaderRequired?: readonly string[];",
    "  contractCookieSchemas?: Readonly<Record<string, OpenApiSchema>>;",
    "  contractCookieRequired?: readonly string[];",
    "  contractBodyOverlay?: OpenApiSchema;",
    "  streaming?: Record<string, unknown>;",
    "  aot?: Record<string, unknown>;",
    "  agent: Record<string, unknown>;",
    "};",
    "",
    "const OPENAPI_SCHEMA_REGISTRY = {",
    ...schemaRegistry,
    "} as const;",
    "",
    "const OPENAPI_ROUTE_DEFINITIONS: readonly OpenApiRouteDefinition[] = ",
    JSON.stringify(definitions, null, 2),
    ";",
    "",
    "const OPENAPI_SECURITY_SCHEMES: Record<string, Record<string, unknown>> = ",
    JSON.stringify(securitySchemes, null, 2),
    ";",
    "",
    `const OPENAPI_INFO = ${JSON.stringify(info, null, 2)} as { title: string; version: string; description?: string };`,
    "",
    `const OPENAPI_SERVERS = ${JSON.stringify(servers, null, 2)} as readonly { url: string; description?: string }[];`,
    "",
    "const OPENAPI_ERROR_SCHEMA: OpenApiSchema = {",
    '  type: "object",',
    '  properties: { ok: { const: false }, code: { type: "string" }, message: { type: "string" }, details: {} },',
    '  required: ["ok", "code", "message"],',
    '  additionalProperties: true,',
    "};",
    "",
    "function isRecord(value: unknown): value is Record<string, unknown> {",
    '  return value !== null && typeof value === "object" && !Array.isArray(value);',
    "}",
    "",
    "function openApiRefName(ref: string): string | undefined {",
    "  const prefix = ref.startsWith(\"#/components/schemas/\") ? \"#/components/schemas/\" : ref.startsWith(\"#/$defs/\") ? \"#/$defs/\" : ref.startsWith(\"#/definitions/\") ? \"#/definitions/\" : undefined;",
    "  const raw = prefix === undefined ? (ref.startsWith(\"#/\") ? undefined : ref) : ref.slice(prefix.length);",
    "  if (raw === undefined || raw.length === 0) return undefined;",
    "  try { return decodeURIComponent(raw).replaceAll(\"~1\", \"/\").replaceAll(\"~0\", \"~\"); } catch { return raw; }",
    "}",
    "",
    "function openApiSchemaRefTarget(ref: string, scope: unknown): unknown {",
    "  const localName = openApiRefName(ref);",
    "  if (localName === undefined) return undefined;",
    "  if (isRecord(scope)) {",
    "    const defsKey = ref.startsWith(\"#/$defs/\") ? \"$defs\" : ref.startsWith(\"#/definitions/\") ? \"definitions\" : undefined;",
    "    if (defsKey !== undefined) {",
    "      const defs = scope[defsKey];",
    "      if (isRecord(defs) && Object.hasOwn(defs, localName)) return defs[localName];",
    "    }",
    "  }",
    "  if (Object.hasOwn(OPENAPI_SCHEMA_REGISTRY, localName)) return OPENAPI_SCHEMA_REGISTRY[localName as keyof typeof OPENAPI_SCHEMA_REGISTRY];",
    "  for (const candidate of Object.values(OPENAPI_SCHEMA_REGISTRY)) {",
    "    const candidateRecord: Record<string, unknown> | undefined = isRecord(candidate) ? candidate : undefined;",
    "    if (candidateRecord && candidateRecord[\"$id\"] === ref) return candidate;",
    "  }",
    "  return undefined;",
    "}",
    "",
    "function isUndefinedSchema(value: unknown, seen = new WeakSet<object>(), refs = new Set<string>(), scope?: unknown): boolean {",
    "  if (!isRecord(value) || seen.has(value)) return false;",
    "  seen.add(value);",
    "  const nextScope = isRecord(value[\"$defs\"]) || isRecord(value[\"definitions\"]) ? value : scope;",
    "  try {",
    "    if (value[\"type\"] === \"undefined\") return true;",
    "    if (Array.isArray(value[\"type\"]) && value[\"type\"].length > 0 && value[\"type\"].every((type) => type === \"undefined\")) return true;",
    "    const ref = typeof value[\"$ref\"] === \"string\" ? value[\"$ref\"] : undefined;",
    "    if (ref !== undefined && !refs.has(ref)) {",
    "      const target = openApiSchemaRefTarget(ref, nextScope);",
    "      if (target !== undefined) {",
    "        refs.add(ref);",
    "        try { if (isUndefinedSchema(target, seen, refs, nextScope)) return true; } finally { refs.delete(ref); }",
    "      }",
    "    }",
    "    for (const key of [\"anyOf\", \"oneOf\"] as const) {",
    "      const variants = value[key];",
    "      if (Array.isArray(variants) && variants.length > 0) {",
    "        const result = variants.every((variant) => isUndefinedSchema(variant, seen, refs, nextScope));",
    "        if (result) return true;",
    "      }",
    "    }",
    "    return false;",
    "  } finally {",
    "    seen.delete(value);",
    "  }",
    "}",
    "",
    "function cloneSchema(value: unknown, seen = new WeakSet<object>(), scope?: unknown): OpenApiSchema {",
    "  if (!isRecord(value)) return {};",
    "  if (seen.has(value)) return {};",
    "  const nextScope = isRecord(value[\"$defs\"]) || isRecord(value[\"definitions\"]) ? value : scope;",
    "  if (isUndefinedSchema(value, new WeakSet<object>(), new Set<string>(), nextScope)) return {};",
    "  seen.add(value);",
    "  if (value[\"type\"] === \"void\" || value[\"type\"] === \"undefined\") { seen.delete(value); return {}; }",
    "  const allowed = new Set([",
    '    "$id", "$ref", "$schema", "$defs", "definitions", "title", "description", "type", "enum", "const", "examples", "default",',
    '    "deprecated", "readOnly", "writeOnly", "format", "pattern", "minLength", "maxLength", "minimum",',
    '    "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "minItems", "maxItems",',
    '    "uniqueItems", "minProperties", "maxProperties", "required", "properties", "patternProperties",',
    '    "additionalProperties", "items", "prefixItems", "contains", "allOf", "anyOf", "oneOf", "not",',
    '    "if", "then", "else", "unevaluatedProperties", "contentEncoding", "contentMediaType",',
    "  ]);",
    "  const result: OpenApiSchema = {};",
    "  for (const [key, item] of Object.entries(value)) {",
    "    if (!allowed.has(key) || typeof item === \"function\" || typeof item === \"symbol\") continue;",
    "    if (key === \"type\" && Array.isArray(item)) {",
    "      const types = item.filter((type): type is string => typeof type === \"string\" && type !== \"undefined\");",
    "      if (types.length === 0) continue;",
    "      result[key] = types.length === 1 ? types[0] : types;",
    "    } else if (key === \"properties\" || key === \"patternProperties\" || key === \"$defs\" || key === \"definitions\") {",
    "      if (!isRecord(item)) continue;",
    "      const properties: Record<string, OpenApiSchema> = {};",
    "      for (const [name, schema] of Object.entries(item)) properties[name] = cloneSchema(schema, seen, nextScope);",
    "      result[key] = properties;",
    "    } else if (key === \"additionalProperties\") {",
    "      result[key] = typeof item === \"boolean\" ? item : cloneSchema(item, seen, nextScope);",
    "    } else if (key === \"items\" || key === \"contains\" || key === \"not\" || key === \"if\" || key === \"then\" || key === \"else\") {",
    "      result[key] = cloneSchema(item, seen, nextScope);",
    "    } else if ([\"allOf\", \"anyOf\", \"oneOf\", \"prefixItems\", \"enum\", \"required\", \"examples\"].includes(key)) {",
    "      if (key === \"anyOf\" || key === \"oneOf\") {",
    "        const variants = Array.isArray(item) ? item.filter((entry) => !isUndefinedSchema(entry, new WeakSet<object>(), new Set<string>(), nextScope)).map((entry) => isRecord(entry) ? cloneSchema(entry, seen, nextScope) : entry) : item;",
    "        result[key] = variants;",
    "      } else {",
    "        result[key] = Array.isArray(item) ? item.map((entry) => isRecord(entry) ? cloneSchema(entry, seen, nextScope) : entry) : item;",
    "      }",
    "    } else if (Array.isArray(item)) {",
    "      result[key] = item.map((entry) => isRecord(entry) ? cloneSchema(entry, seen, nextScope) : entry);",
    "    } else if (isRecord(item)) {",
    "      result[key] = cloneSchema(item, seen, nextScope);",
    "    } else {",
    "      result[key] = item;",
    "    }",
    "  }",
    "  seen.delete(value);",
    "  return result;",
    "}",
    "",
    "function schemaAllowsUndefined(value: unknown, seen = new WeakSet<object>(), refs = new Set<string>(), scope?: unknown): boolean {",
    "  if (!isRecord(value) || seen.has(value)) return false;",
    "  seen.add(value);",
    "  const nextScope = isRecord(value[\"$defs\"]) || isRecord(value[\"definitions\"]) ? value : scope;",
    "  try {",
    "    if (Object.getOwnPropertySymbols(value).some((symbol) => String(symbol).toLowerCase().includes(\"optional\"))) return true;",
    "    if (value[\"type\"] === \"undefined\") return true;",
    "    if (Array.isArray(value[\"type\"]) && value[\"type\"].includes(\"undefined\")) return true;",
    "    const ref = typeof value[\"$ref\"] === \"string\" ? value[\"$ref\"] : undefined;",
    "    if (ref !== undefined && !refs.has(ref)) {",
    "      const target = openApiSchemaRefTarget(ref, nextScope);",
    "      if (target !== undefined) {",
    "        refs.add(ref);",
    "        try { if (schemaAllowsUndefined(target, seen, refs, nextScope)) return true; } finally { refs.delete(ref); }",
    "      }",
    "    }",
    "    for (const key of [\"anyOf\", \"oneOf\"] as const) {",
    "      const variants = value[key];",
    "      if (Array.isArray(variants) && variants.some((variant) => schemaAllowsUndefined(variant, seen, refs, nextScope))) return true;",
    "    }",
    "    return false;",
    "  } finally {",
    "    seen.delete(value);",
    "  }",
    "}",
    "",
    "function resolveRegistrySchema(value: unknown, seen = new Set<string>()): OpenApiSchema {",
    "  const schema = cloneSchema(value);",
    "  const ref = typeof schema[\"$ref\"] === \"string\" ? schema[\"$ref\"] : undefined;",
    "  if (!ref || seen.has(ref)) return schema;",
    "  const localName = ref.startsWith(\"#/components/schemas/\") ? ref.slice(21) : ref.startsWith(\"#/$defs/\") ? ref.slice(8) : ref.startsWith(\"#/definitions/\") ? ref.slice(14) : ref;",
    "  if (ref.startsWith(\"#/$defs/\") || ref.startsWith(\"#/definitions/\")) {",
    "    const defs = ref.startsWith(\"#/$defs/\") ? schema[\"$defs\"] : schema[\"definitions\"];",
    "    if (isRecord(defs) && defs[localName] !== undefined) return resolveRegistrySchema(defs[localName], new Set([...seen, ref]));",
    "  }",
    "  for (const [name, candidate] of Object.entries(OPENAPI_SCHEMA_REGISTRY)) {",
    "    if (name === localName) return resolveRegistrySchema(candidate, new Set([...seen, ref]));",
    "    const candidateRecord: Record<string, unknown> | undefined = isRecord(candidate) ? candidate : undefined;",
    "    if (candidateRecord && candidateRecord[\"$id\"] === ref) return resolveRegistrySchema(candidate, new Set([...seen, ref]));",
    "  }",
    "  return schema;",
    "}",
    "",
    "function schemaProperty(schema: unknown, name: string): OpenApiSchema {",
    "  const document = resolveRegistrySchema(schema);",
    "  const properties = document[\"properties\"];",
    "  return isRecord(properties) && isRecord(properties[name]) ? properties[name] : { type: \"string\" };",
    "}",
    "",
    "function mergeOpenApiContractSchema(base: OpenApiSchema, overlay: OpenApiSchema | undefined): OpenApiSchema {",
    "  if (!overlay) return base;",
    "  const out: OpenApiSchema = cloneSchema(base);",
    "  for (const [key, overVal] of Object.entries(overlay)) {",
    "    if (key === \"type\") {",
    "      if (out[\"type\"] === undefined || (out[\"type\"] === \"number\" && overVal === \"integer\")) out[\"type\"] = overVal;",
    "    } else if ((key === \"minimum\" || key === \"exclusiveMinimum\" || key === \"minLength\" || key === \"minItems\") && typeof overVal === \"number\") {",
    "      const prev = out[key];",
    "      out[key] = typeof prev === \"number\" ? Math.max(prev, overVal) : overVal;",
    "    } else if ((key === \"maximum\" || key === \"exclusiveMaximum\" || key === \"maxLength\" || key === \"maxItems\") && typeof overVal === \"number\") {",
    "      const prev = out[key];",
    "      out[key] = typeof prev === \"number\" ? Math.min(prev, overVal) : overVal;",
    "    } else if (key === \"pattern\" && typeof overVal === \"string\") {",
    "      const prev = out[\"pattern\"];",
    "      if (typeof prev === \"string\" && prev !== overVal) {",
    "        const prevAllOf = Array.isArray(out[\"allOf\"]) ? [...out[\"allOf\"]] : [];",
    "        out[\"allOf\"] = [...prevAllOf, { pattern: overVal }];",
    "      } else {",
    "        out[\"pattern\"] = overVal;",
    "      }",
    "    } else {",
    "      out[key] = isRecord(overVal) ? cloneSchema(overVal) : overVal;",
    "    }",
    "  }",
    "  return out;",
    "}",
    "",
    "function schemaPropertyNames(schema: unknown): string[] {",
    "  const document = resolveRegistrySchema(schema);",
    "  return isRecord(document[\"properties\"]) ? Object.keys(document[\"properties\"]).sort() : [];",
    "}",
    "",
    "function schemaRequired(schema: unknown, name: string): boolean {",
    "  const document = resolveRegistrySchema(schema);",
    "  return Array.isArray(document[\"required\"]) && document[\"required\"].includes(name);",
    "}",
    "",
    "function schemaReference(name: string): OpenApiSchema {",
    '  return { $ref: `#/components/schemas/${encodeURIComponent(name).replaceAll("%2F", "/")}` };',
    "}",
    "",
    "function wildcardParameterName(path: string): string {",
    '  const names = new Set([...path.matchAll(/:([A-Za-z0-9_]+)/g)].map(match => match[1]));',
    '  let name = "wildcard";',
    '  while (names.has(name)) name += "_";',
    "  return name;",
    "}",
    "",
    "function openApiPath(path: string): string {",
    '  return path.replace(/:([A-Za-z0-9_]+)/g, "{$1}").replace(/\\/\\*$/, `/{${wildcardParameterName(path)}}`);',
    "}",
    "",
    "function responseHasBody(status: string, kind: string | undefined): boolean {",
    "  if (kind === \"void\" || kind === \"undefined\") return false;",
    "  const code = Number(status);",
    "  return ![204, 205, 304].includes(code);",
    "}",
    "",
    "function responseContentTypeFor(status: string, kind: string | undefined, fallback: string): string {",
    "  if (kind !== \"binary\" && kind !== \"stream\" && kind !== \"sse\" && kind !== \"ndjson\") return fallback;",
    "  const code = Number(status);",
    "  const success = Number.isInteger(code) ? code >= 200 && code < 300 : /^2xx$/i.test(status);",
    "  return success ? fallback : \"application/json\";",
    "}",
    "",
    "function responseMapCoversStatus(responses: Readonly<Record<string, string>>, status: number): boolean {",
    "  for (const selector of Object.keys(responses)) {",
    "    if (selector === \"default\") return true;",
    "    if (/^[1-5]\\d{2}$/.test(selector) && Number(selector) === status) return true;",
    "    const family = /^([1-5])(?:xx|XX)$/.exec(selector);",
    "    if (family && Number(family[1]) === Math.floor(status / 100)) return true;",
    "  }",
    "  return false;",
    "}",
    "",
    "function operationFor(definition: OpenApiRouteDefinition): Record<string, unknown> {",
    "  const parameters: Record<string, unknown>[] = [];",
    "  const paramsSchema = definition.paramsSchema ? OPENAPI_SCHEMA_REGISTRY[definition.paramsSchema as keyof typeof OPENAPI_SCHEMA_REGISTRY] : undefined;",
    "  for (const name of definition.pathParams) parameters.push({",
    '    name: name === "*" ? wildcardParameterName(definition.path) : name, in: "path", required: true, schema: mergeOpenApiContractSchema(schemaProperty(paramsSchema, name), definition.contractParamSchemas?.[name]),',
    "  });",
    "  const querySchema = definition.querySchema ? OPENAPI_SCHEMA_REGISTRY[definition.querySchema as keyof typeof OPENAPI_SCHEMA_REGISTRY] : undefined;",
    "  const queryNames = new Set([...(querySchema ? schemaPropertyNames(querySchema) : []), ...definition.queryParams, ...Object.keys(definition.contractQuerySchemas ?? {})]);",
    "  for (const name of [...queryNames].sort()) parameters.push({",
    '    name, in: "query", required: Boolean(definition.contractQueryRequired?.includes(name)) || (querySchema ? schemaRequired(querySchema, name) : false), schema: mergeOpenApiContractSchema(schemaProperty(querySchema, name), definition.contractQuerySchemas?.[name]),',
    "  });",
    "  const headersSchema = definition.headersSchema ? OPENAPI_SCHEMA_REGISTRY[definition.headersSchema as keyof typeof OPENAPI_SCHEMA_REGISTRY] : undefined;",
    "  const headerNames = new Set([...(headersSchema ? schemaPropertyNames(headersSchema) : []), ...Object.keys(definition.contractHeaderSchemas ?? {})]);",
    "  for (const name of [...headerNames].sort()) parameters.push({",
    '    name, in: "header", required: Boolean(definition.contractHeaderRequired?.includes(name)) || (headersSchema ? schemaRequired(headersSchema, name) : false), schema: mergeOpenApiContractSchema(schemaProperty(headersSchema, name), definition.contractHeaderSchemas?.[name]),',
    "  });",
    "  if (definition.idempotency === \"required\") {",
    '    const keySchema = { type: "string", minLength: 1, maxLength: 512, pattern: "^[A-Za-z0-9._:-]{1,512}$" };',
    '    const declaredHeaders = parameters.filter((parameter) => parameter["in"] === "header" && typeof parameter["name"] === "string" && parameter["name"].toLowerCase() === "idempotency-key");',
    "    const header = declaredHeaders[0];",
    "    if (header) {",
    '      header["required"] = true;',
    '      header["schema"] = { allOf: [...declaredHeaders.map((parameter) => parameter["schema"]), keySchema] };',
    "      for (const duplicate of declaredHeaders.slice(1)) parameters.splice(parameters.indexOf(duplicate), 1);",
    "    } else {",
    '      parameters.push({ name: "Idempotency-Key", in: "header", required: true, schema: keySchema });',
    "    }",
    "  }",
    "  const cookieSchema = definition.cookieSchema ? OPENAPI_SCHEMA_REGISTRY[definition.cookieSchema as keyof typeof OPENAPI_SCHEMA_REGISTRY] : undefined;",
    "  const cookieNames = new Set([...(cookieSchema ? schemaPropertyNames(cookieSchema) : []), ...Object.keys(definition.contractCookieSchemas ?? {})]);",
    "  for (const name of [...cookieNames].sort()) parameters.push({",
    '    name, in: "cookie", required: Boolean(definition.contractCookieRequired?.includes(name)) || (cookieSchema ? schemaRequired(cookieSchema, name) : false), schema: mergeOpenApiContractSchema(schemaProperty(cookieSchema, name), definition.contractCookieSchemas?.[name]),',
    "  });",
    "  const responses: Record<string, unknown> = {};",
    "  if (definition.responseKind === \"sse\" || definition.responseKind === \"ndjson\") {",
    "    if (definition.responseSchemas) {",
    "      for (const [status, schema] of Object.entries(definition.responseSchemas)) {",
    "        responses[status] = { description: `HTTP ${status} response`, ...(responseHasBody(status, definition.responseKind) ? { content: { [responseContentTypeFor(status, definition.responseKind, definition.responseContentType)]: { schema: schemaReference(schema) } } } : {}) };",
    "      }",
    "    }",
    "    if (!definition.responseSchemas || !responseMapCoversStatus(definition.responseSchemas, 422)) responses[\"422\"] = { description: \"Request validation failed\", content: { \"application/json\": { schema: { $ref: \"#/components/schemas/SupaCloudError\" } } } };",
    "    if (!definition.responseSchemas || !responseMapCoversStatus(definition.responseSchemas, 500)) responses[\"500\"] = { description: \"Internal server error\", content: { \"application/json\": { schema: { $ref: \"#/components/schemas/SupaCloudError\" } } } };",
    "    const streamItemSchema = definition.ndjsonSchema",
    "      ? schemaReference(definition.ndjsonSchema)",
    "      : definition.sseSchema",
    "        ? schemaReference(definition.sseSchema)",
    "        : definition.sseEventSchemas",
    "          ? {",
    "              oneOf: Object.entries(definition.sseEventSchemas).map(([evName, refName]) => ({",
    "                type: \"object\",",
    "                properties: { event: { const: evName }, data: schemaReference(refName), id: { type: \"string\" }, retry: { type: \"integer\" } },",
    "                required: [\"event\", \"data\"],",
    "                additionalProperties: false,",
    "              })),",
    "            }",
    "          : {};",
    "    const streamMediaObject = definition.responseContentType === \"text/event-stream\" ? { itemSchema: streamItemSchema, schema: streamItemSchema } : { schema: streamItemSchema };",
    "    responses[\"200\"] = { description: \"Streaming response\", content: { [definition.responseContentType]: streamMediaObject } };",
    "  } else if (definition.responseSchemas) {",
    "    for (const [status, schema] of Object.entries(definition.responseSchemas)) responses[status] = { description: `HTTP ${status} response`, ...(responseHasBody(status, definition.responseKind) ? { content: { [responseContentTypeFor(status, definition.responseKind, definition.responseContentType)]: { schema: schemaReference(schema) } } } : {}) };",
    "    if (!responseMapCoversStatus(definition.responseSchemas, 422)) responses[\"422\"] = { description: \"Request validation failed\", content: { \"application/json\": { schema: { $ref: \"#/components/schemas/SupaCloudError\" } } } };",
    "    if (!responseMapCoversStatus(definition.responseSchemas, 500)) responses[\"500\"] = { description: \"Internal server error\", content: { \"application/json\": { schema: { $ref: \"#/components/schemas/SupaCloudError\" } } } };",
    "  } else if (definition.responseSchema) {",
    '    responses["422"] = { description: "Request validation failed", content: { "application/json": { schema: { $ref: "#/components/schemas/SupaCloudError" } } } };',
    '    responses["500"] = { description: "Internal server error", content: { "application/json": { schema: { $ref: "#/components/schemas/SupaCloudError" } } } };',
    '    responses["200"] = { description: "Successful response", ...(responseHasBody("200", definition.responseKind) ? { content: { [definition.responseContentType]: { schema: schemaReference(definition.responseSchema) } } } : {}) };',
    "  } else if (definition.responseKind === \"binary\" || definition.responseKind === \"stream\") {",
    '    responses["422"] = { description: "Request validation failed", content: { "application/json": { schema: { $ref: "#/components/schemas/SupaCloudError" } } } };',
    '    responses["500"] = { description: "Internal server error", content: { "application/json": { schema: { $ref: "#/components/schemas/SupaCloudError" } } } };',
    '    responses["200"] = { description: "Successful response", content: { [definition.responseContentType]: { schema: { type: "string", format: "binary" } } } };',
    "  } else {",
    '    responses["422"] = { description: "Request validation failed", content: { "application/json": { schema: { $ref: "#/components/schemas/SupaCloudError" } } } };',
    '    responses["500"] = { description: "Internal server error", content: { "application/json": { schema: { $ref: "#/components/schemas/SupaCloudError" } } } };',
    '    responses["200"] = { description: "Successful response" };',
    "  }",
    '  if (definition.idempotency === "required" && (!definition.responseSchemas || !responseMapCoversStatus(definition.responseSchemas, 400))) responses["400"] = { description: "Idempotency-Key is missing or invalid", content: { "application/json": { schema: { $ref: "#/components/schemas/SupaCloudError" } } } };',
    "  if (definition.aspectErrorResponses) {",
    "    for (const [status, description] of Object.entries(definition.aspectErrorResponses)) {",
    "      if (!Object.hasOwn(responses, status) && (!definition.responseSchemas || !responseMapCoversStatus(definition.responseSchemas, Number(status)))) {",
    "        responses[status] = { description, content: { \"application/json\": { schema: { $ref: \"#/components/schemas/SupaCloudError\" } } } };",
    "      }",
    "    }",
    "  }",
    "  const requestBodySchema = definition.bodySchema",
    "    ? (definition.contractBodyOverlay ? { allOf: [schemaReference(definition.bodySchema), definition.contractBodyOverlay] } : schemaReference(definition.bodySchema))",
    "    : definition.contractBodyOverlay;",
    "  const requestBodyRequired = definition.bodySchema",
    "    ? (Boolean(definition.contractBodyOverlay && Array.isArray(definition.contractBodyOverlay[\"required\"]) && definition.contractBodyOverlay[\"required\"].length > 0) || !schemaAllowsUndefined(OPENAPI_SCHEMA_REGISTRY[definition.bodySchema as keyof typeof OPENAPI_SCHEMA_REGISTRY]))",
    "    : Boolean(definition.contractBodyOverlay && Array.isArray(definition.contractBodyOverlay[\"required\"]) && definition.contractBodyOverlay[\"required\"].length > 0);",
    "  const operation: Record<string, unknown> = {",
    "    operationId: definition.operationId, tags: [...definition.tags], summary: definition.summary, responses,",
    "    ...(parameters.length === 0 ? {} : { parameters }),",
    "    ...(requestBodySchema ? { requestBody: { required: requestBodyRequired, content: { \"application/json\": { schema: requestBodySchema } } } } : {}),",
    '    ...(definition.parse === "none" ? { requestBody: { required: false, description: "Raw request bytes; validation and media types are owned by the domain handler.", content: { "*/*": { schema: { type: "string", format: "binary" } } } } } : {}),',
    "    ...(definition.requiresAuth ? { security: [{ bearerAuth: [] }] } : {}),",
    "    \"x-supacloud\": {",
    "      module: definition.module, controller: definition.controller, handler: definition.handler,",
    "      ...(definition.command ? { command: definition.command } : {}),",
    "      ...(definition.permission ? { permission: definition.permission } : {}),",
    "      ...(definition.idempotency ? { idempotency: definition.idempotency } : {}),",
    "      ...(definition.guards ? { guards: [...definition.guards] } : {}),",
    "      ...(definition.canMatch ? { canMatch: [...definition.canMatch] } : {}),",
    "      ...(definition.canDeactivate ? { canDeactivate: [...definition.canDeactivate] } : {}),",
    "      ...(definition.contract ? { contract: definition.contract } : {}),",
    "      ...(definition.parse ? { parse: definition.parse } : {}),",
    "      ...(definition.allowDeleteBody ? { allowDeleteBody: true } : {}),",
    "      ...(definition.data ? { data: definition.data } : {}),",
    "      ...(definition.streaming ? { streaming: definition.streaming } : {}),",
    "      ...(definition.aot ? { aot: definition.aot } : {}),",
    "      ...(definition.aspectsMeta ? { aspects: definition.aspectsMeta } : {}),",
    "      ...(definition.contractsMeta ? { contracts: definition.contractsMeta } : {}),",
    "      agent: definition.agent,",
    "    },",
    "  };",
    "  return operation;",
    "}",
    "",
    "export function createOpenApiDocument(): OpenApiDocument {",
    "  const paths: Record<string, Record<string, unknown>> = {};",
    "  for (const definition of OPENAPI_ROUTE_DEFINITIONS) {",
    "    const path = openApiPath(definition.path);",
    "    const item = paths[path] ?? {};",
    "    item[definition.method] = operationFor(definition);",
    "    paths[path] = item;",
    "  }",
    "  const schemas: Record<string, OpenApiSchema> = { SupaCloudError: OPENAPI_ERROR_SCHEMA };",
    "  for (const [name, schema] of Object.entries(OPENAPI_SCHEMA_REGISTRY)) schemas[name] = cloneSchema(schema);",
    "  return {",
    '    openapi: "3.1.0", info: OPENAPI_INFO,',
    "    ...(OPENAPI_SERVERS.length === 0 ? {} : { servers: OPENAPI_SERVERS }),",
    "    paths, components: { schemas, securitySchemes: OPENAPI_SECURITY_SCHEMES },",
    "  };",
    "}",
    "",
    ...(snapshots ? [
      "export const OPENAPI_DOCUMENT = /* @__PURE__ */ createOpenApiDocument();",
      "",
    ] : []),
    `export function serializeOpenApiDocument(document: OpenApiDocument = ${snapshots ? "OPENAPI_DOCUMENT" : "createOpenApiDocument()"}, space = 2): string {`,
    "  return JSON.stringify(document, null, space) + \"\\n\";",
    "}",
    "",
    ...(snapshots ? [
      "export const OPENAPI_JSON = /* @__PURE__ */ serializeOpenApiDocument();",
      "",
    ] : []),
  ].join("\n");
}

interface CollectedPermissionBindings {
  permissions: string[];
  bindings: Array<{
    method: string;
    path: string;
    controller: string;
    handler: string;
    command?: string;
    permission?: string;
    auth: "public" | "authenticated" | "permission";
    idempotency?: "required" | "none";
  }>;
}

export function collectPermissionBindings(graph: ApplicationGraph): CollectedPermissionBindings {
  const permissions = new Set<string>();
  const bindings: Array<{
    method: string;
    path: string;
    controller: string;
    handler: string;
    command?: string;
    permission?: string;
    auth: "public" | "authenticated" | "permission";
    idempotency?: "required" | "none";
  }> = [];

  for (const module of graph.modules) {
    for (const command of module.commands) {
      if (command.permission) permissions.add(command.permission);
    }
    for (const query of module.queries) {
      if (query.permission) permissions.add(query.permission);
    }
    for (const controller of module.controllers) {
      for (const route of controller.routes) {
        const featureTransition = featureTransitionForRoute(module, controller, route);
        const command = route.command === undefined ? undefined
          : module.commands.find((candidate) => candidate.className === route.command || candidate.name === route.command);
        const featureCommand = featureTransition?.command === undefined
          ? undefined
          : module.commands.find((candidate) =>
            candidate.className === featureTransition.command || candidate.name === featureTransition.command);
        const governedCommand = command ?? featureCommand;
        const effectiveCommand = route.command ?? featureTransition?.command;
        const perm = route.permission ?? governedCommand?.permission ?? featureTransition?.permission;
        const idempotency = route.idempotency
          ?? command?.idempotency
          ?? featureTransition?.idempotency;
        if (perm) permissions.add(perm);
        bindings.push({
          method: route.method,
          path: joinRoutePaths(controller.path, route.path),
          controller: controller.className,
          handler: route.handler,
          ...(effectiveCommand === undefined ? {} : { command: effectiveCommand }),
          ...(perm === undefined ? {} : { permission: perm }),
          auth: route.auth ?? (perm === undefined ? "public" : "permission"),
          ...(idempotency === undefined ? {} : { idempotency }),
        });
      }
    }
  }

  const compareText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);
  bindings.sort((left, right) =>
    compareText(left.path, right.path)
    || compareText(left.method, right.method)
    || compareText(left.controller, right.controller)
    || compareText(left.handler, right.handler));

  const sortedPerms = [...permissions].sort(compareText);
  return { permissions: sortedPerms, bindings };
}

function permissionManifestData(permissions: string[]): {
  version: string;
  digest: string;
  permissions: string[];
} {
  const manifestVersion = "1";
  const manifestDigest = createHash("sha256")
    .update(JSON.stringify({ version: manifestVersion, permissions }))
    .digest("hex");
  return { version: manifestVersion, digest: manifestDigest, permissions };
}

/** Emits the standalone permission catalog consumed by CLI checks and Management API registration. */
export function renderPermissionsManifest(graph: ApplicationGraph): string {
  const collected = collectPermissionBindings(graph);
  const manifest = permissionManifestData(collected.permissions);
  return JSON.stringify({
    version: manifest.version,
    digest: manifest.digest,
    permissions: manifest.permissions,
    route_permissions: collected.bindings.filter((entry) => entry.permission !== undefined),
  }, null, 2) + "\n";
}

/**
 * Generates static permissions, route permission bindings and catalog manifest in permissions.ts.
 */
export function renderPermissions(graph: ApplicationGraph): string {
  const { permissions: sortedPerms, bindings } = collectPermissionBindings(graph);
  const enumEntries = sortedPerms.map((perm) => {
    const key = pascalName(perm.replace(/[^A-Za-z0-9]+/g, " "));
    return `  ${key}: ${JSON.stringify(perm)},`;
  });
  const manifestData = permissionManifestData(sortedPerms);
  const manifestVersion = manifestData.version;
  const manifestDigest = manifestData.digest;

  return [
    HEADER,
    "",
    "export const AppPermissions = {",
    ...enumEntries,
    "} as const;",
    "",
    "export type AppPermission = (typeof AppPermissions)[keyof typeof AppPermissions];",
    "",
    "export const PERMISSION_MANIFEST = {",
    `  version: ${JSON.stringify(manifestVersion)},`,
    `  digest: ${JSON.stringify(manifestDigest)},`,
    `  permissions: ${JSON.stringify(sortedPerms)},`,
    "} as const;",
    "",
    "export interface RoutePermissionBinding {",
    "  method: string;",
    "  path: string;",
    "  controller: string;",
    "  handler: string;",
    "  command?: string;",
    "  permission?: string;",
    '  auth: "public" | "authenticated" | "permission";',
    "  idempotency?: \"required\" | \"none\";",
    "}",
    "",
    "export const RoutePermissions: RoutePermissionBinding[] = " + JSON.stringify(bindings, null, 2) + ";",
    "",
    "export const ProtectedRoutePermissions: RoutePermissionBinding[] = RoutePermissions.filter((entry) => entry.permission !== undefined);",
    "",
    "function permissionEntryMatches(entry: string, required: string): boolean {",
    '  if (entry === "*" || entry === required) return true;',
    '  if (entry.endsWith(":*") || entry.endsWith(".*")) {',
    "    const resource = entry.slice(0, -2);",
    '    return required.startsWith(`${resource}:`) || required.startsWith(`${resource}.`);',
    "  }",
    "  return false;",
    "}",
    "",
    "/** Exact or explicit namespace-wildcard match; manage never implies read by default. */",
    "export function hasPermission(",
    "  granted: string[],",
    "  required: AppPermission | string,",
    "  implies?: Readonly<Record<string, readonly string[]>>,",
    "): boolean {",
    "  return granted.some((entry) => {",
    "    if (permissionEntryMatches(entry, required)) return true;",
    "    const implied = implies?.[entry];",
    "    return implied?.some((candidate) => permissionEntryMatches(candidate, required)) ?? false;",
    "  });",
    "}",
    "",
  ].join("\n");
}
