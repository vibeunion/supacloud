import { featureTransitionForRoute } from "./feature";
import {
  compileStaticResponseSerializer,
  renderInlineResponseSerializersBlock,
} from "./response-serializer-aot";
import {
  compileTypeBoxStaticValidator,
  renderInlineTypeBoxValidatorsBlock,
} from "./typebox-aot";
import type { TSchema } from "typebox";
import type {
  ApplicationGraph,
  ControllerNode,
  ModuleNode,
  RouteNode,
} from "./types";
import {
  camelName,
  joinRoutePaths,
} from "./util";
import {
  buildStandaloneSchemaLookup,
  isSchemaCompletelyOptional,
  renderJsonSchemaToTsType,
} from "./webmcp-codegen";
import {
  HEADER,
  ImportManager,
  isRecord,
  normalizedResponseEntries,
  pascalName,
  type GenerateOptions,
} from "./codegen-shared";

export function renderClient(graph: ApplicationGraph, options?: GenerateOptions): string {
  const rootDir = options?.rootDir ?? process.cwd();
  const outDir = options?.outDir ?? process.cwd();
  const standaloneTypes = options?.standaloneClientTypes === true;
  const standaloneLookup = buildStandaloneSchemaLookup(graph, options?.catalog);
  const reservedClientSymbols = [
    "ApiClientError", "ApiClientErrorCode", "ApiClientErrorDetails",
    "ApiClientErrorMapper", "ProcedureExecutionValidator", "StreamRequestOptions",
    "SseReceivedEvent", "StreamRouteMethod",
  ];
  const imports = new ImportManager(new Set(reservedClientSymbols));
  const usedStandaloneLocals = new Set<string>(reservedClientSymbols);
  const standaloneSchemaDecls: string[] = [];
  const resolvedSchemaByKey = new Map<string, Record<string, unknown>>();
  const controllerEntries: string[] = [];
  const procedureEntries: string[] = [];
  const routeTypes: string[] = [];
  const schemaEntries: string[] = [];
  const schemaLocals = new Map<string, string>();
  const clientResponseSchemaRefs = new Map<string, string>();
  const usedTypeNames = new Set<string>();
  const allRoutes: Array<Record<string, unknown>> = [];
  const allProcedures: Array<Record<string, unknown>> = [];
  const commandByClassName = new Map(
    graph.modules.flatMap((module) => module.commands.flatMap((command) => [
      [command.className, command] as const,
      [command.name, command] as const,
    ])),
  );
  const featureInvalidationTags = new Map<string, string[]>();
  for (const module of graph.modules) {
    for (const transition of module.featureSpec?.transitions ?? []) {
      if (transition.route && transition.invalidateTags) {
        featureInvalidationTags.set(`${module.name}:${transition.route}`, [...transition.invalidateTags]);
      }
    }
  }
  let usesStatic = false;
  let usesValue = false;
  let hasSseRoutes = false;
  let hasNdjsonRoutes = false;

  const sanitizeStandaloneSchemaObject = (raw: Record<string, unknown> | undefined): Record<string, unknown> => {
    if (!raw) return {};
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (k === "~kind" || k === "~hint" || k === "~optional" || k === "~readonly" || k === "x-supacloud-http-coerce") {
        continue;
      }
      if (typeof v === "object" && v !== null && !Array.isArray(v)) {
        out[k] = sanitizeStandaloneSchemaObject(v as Record<string, unknown>);
      } else if (Array.isArray(v)) {
        out[k] = v.map((item) =>
          typeof item === "object" && item !== null && !Array.isArray(item)
            ? sanitizeStandaloneSchemaObject(item as Record<string, unknown>)
            : item,
        );
      } else {
        out[k] = v;
      }
    }
    return out;
  };

  const uniqueTypeName = (candidate: string): string => {
    let name = candidate || "Route";
    let suffix = 2;
    while (usedTypeNames.has(name)) {
      name = `${candidate}${suffix}`;
      suffix += 1;
    }
    usedTypeNames.add(name);
    return name;
  };

  interface ClientSchemaReference {
    readonly local: string;
    readonly key: string;
    readonly resolvedSchema?: Record<string, unknown>;
  }

  const symbolSchemaRef = (
    controller: ControllerNode,
    symbol: string | undefined,
  ): ClientSchemaReference | undefined => {
    if (!symbol) return undefined;
    const importPath = controller.schemaImports?.[symbol];
    const key = `${importPath ?? ""}:${symbol}`;
    const resolvedSchema = standaloneLookup.resolveSchema(importPath, symbol);
    if (resolvedSchema) resolvedSchemaByKey.set(key, resolvedSchema);
    let local = schemaLocals.get(key);
    if (standaloneTypes) {
      if (!local) {
        let candidate = symbol.replace(/[^A-Za-z0-9_$]/g, "_") || "Schema";
        if (/^[0-9]/.test(candidate)) candidate = `_${candidate}`;
        let suffix = 2;
        local = candidate;
        while (usedStandaloneLocals.has(local)) {
          local = `${candidate}${suffix}`;
          suffix += 1;
        }
        usedStandaloneLocals.add(local);
        schemaLocals.set(key, local);
        const sanitized = sanitizeStandaloneSchemaObject(resolvedSchema);
        standaloneSchemaDecls.push(`const ${local}: Readonly<Record<string, unknown>> = ${JSON.stringify(sanitized)};`);
        schemaEntries.push(`  { name: ${JSON.stringify(local)}, schema: ${local} },`);
      }
      return { local, key, ...(resolvedSchema ? { resolvedSchema } : {}) };
    }
    local = imports.add(symbol, importPath);
    if (!schemaLocals.has(key)) {
      schemaLocals.set(key, local);
      schemaEntries.push(`  { name: ${JSON.stringify(local)}, schema: ${local} },`);
    }
    usesStatic = true;
    return { local, key, ...(resolvedSchema ? { resolvedSchema } : {}) };
  };

  const schemaRef = (
    controller: ControllerNode,
    route: ControllerNode["routes"][number],
    field: "body" | "params" | "query" | "headers" | "cookie" | "response",
  ): ClientSchemaReference | undefined => symbolSchemaRef(controller, route[field]);

  const encodeTypeOf = (ref: ClientSchemaReference): string =>
    standaloneTypes
      ? renderJsonSchemaToTsType(ref.resolvedSchema, standaloneLookup.externalIndex)
      : `StaticEncode<typeof ${ref.local}>`;

  const decodeTypeOf = (ref: ClientSchemaReference): string =>
    standaloneTypes
      ? renderJsonSchemaToTsType(ref.resolvedSchema, standaloneLookup.externalIndex)
      : `StaticDecode<typeof ${ref.local}>`;

  for (const module of graph.modules) {
    for (const controller of module.controllers) {
      const controllerKey = camelName(controller.className.replace(/Controller$/, ""));
      const routeMethods: string[] = [];
      const procedureMethods: string[] = [];

      for (const route of controller.routes) {
        const fullPath = joinRoutePaths(controller.path, route.path);
        const responseEntries = normalizedResponseEntries(route.responses);
        const hasResponseMap = responseEntries.length > 0;
        const isSseRoute = route.sse !== undefined;
        const isNdjsonRoute = route.ndjson !== undefined;
        const isStreamingRoute = isSseRoute || isNdjsonRoute;
        if (isSseRoute) hasSseRoutes = true;
        if (isNdjsonRoute) hasNdjsonRoutes = true;

        const baseTypeName = pascalName(`${controller.className}_${route.handler}`);
        const requestTypeName = uniqueTypeName(`${baseTypeName}Request`);
        const responseTypeName = uniqueTypeName(`${baseTypeName}Response`);
        const paramsSchema = schemaRef(controller, route, "params");
        const querySchema = schemaRef(controller, route, "query");
        const bodySchema = schemaRef(controller, route, "body");
        const headersSchema = schemaRef(controller, route, "headers");
        const cookieSchema = schemaRef(controller, route, "cookie");
        const responseSchema = hasResponseMap || isStreamingRoute ? undefined : schemaRef(controller, route, "response");
        const responseKind = isSseRoute
          ? "sse"
          : isNdjsonRoute
            ? "ndjson"
            : (route.contract?.response ?? (route.nativeResponse ? "native-response" : undefined));
        if (responseSchema) {
          usesValue = true;
          clientResponseSchemaRefs.set(responseSchema.key, responseSchema.local);
        }
        const responseSchemas = Object.fromEntries(responseEntries.map(([status, symbol]) => {
          const ref = symbolSchemaRef(controller, symbol);
          if (ref) clientResponseSchemaRefs.set(ref.key, ref.local);
          return ref ? [status, ref] : [];
        }).filter((entry): entry is [string, ClientSchemaReference] => entry.length === 2));
        if (Object.keys(responseSchemas).length > 0) usesValue = true;

        const ndjsonRef = isNdjsonRoute ? symbolSchemaRef(controller, route.ndjson) : undefined;
        if (ndjsonRef) {
          usesValue = true;
          clientResponseSchemaRefs.set(ndjsonRef.key, ndjsonRef.local);
        }
        const singleSseRef = typeof route.sse === "string" ? symbolSchemaRef(controller, route.sse) : undefined;
        if (singleSseRef) {
          usesValue = true;
          clientResponseSchemaRefs.set(singleSseRef.key, singleSseRef.local);
        }
        const discriminatedSseRefs: Array<readonly [string, ClientSchemaReference]> =
          route.sse && typeof route.sse === "object"
            ? Object.entries(route.sse)
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([eventName, symbol]) => {
                  const ref = symbolSchemaRef(controller, symbol);
                  if (ref) {
                    usesValue = true;
                    clientResponseSchemaRefs.set(ref.key, ref.local);
                  }
                  return ref ? ([eventName, ref] as const) : undefined;
                })
                .filter((item): item is readonly [string, ClientSchemaReference] => item !== undefined)
            : [];

        const paramNames = [...new Set(
          [...(fullPath.match(/:([a-zA-Z0-9_]+)/g) ?? []).map((p) => p.slice(1)),
            ...(fullPath.endsWith("/*") ? ["*"] : [])],
        )];
        const pathParamsType = paramNames.length > 0
          ? `{ ${paramNames.map((p) => `${/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(p) ? p : JSON.stringify(p)}: string | number`).join("; ")} }`
          : "Record<string, string | number>";
        const paramsType = paramsSchema
          ? `${encodeTypeOf(paramsSchema)}${paramNames.length > 0 ? ` & ${pathParamsType}` : ""}`
          : pathParamsType;
        const queryType = querySchema ? encodeTypeOf(querySchema) : "Record<string, unknown>";
        const bodyType = route.parse === "none" ? "BodyInit" : bodySchema ? encodeTypeOf(bodySchema) : "unknown";
        const headersType = headersSchema ? encodeTypeOf(headersSchema) : "Record<string, string>";
        const cookieType = cookieSchema ? encodeTypeOf(cookieSchema) : "Record<string, string | number | boolean>";

        const bodyOptional = bodySchema ? isSchemaCompletelyOptional(bodySchema.resolvedSchema) : true;
        const queryOptional = querySchema ? isSchemaCompletelyOptional(querySchema.resolvedSchema) : true;
        const headersOptional = headersSchema ? isSchemaCompletelyOptional(headersSchema.resolvedSchema) : true;
        const cookieOptional = cookieSchema ? isSchemaCompletelyOptional(cookieSchema.resolvedSchema) : true;
        const paramsOptional =
          paramNames.length === 0
          && (paramsSchema ? isSchemaCompletelyOptional(paramsSchema.resolvedSchema) : true);

        const requiredRequestFields = [
          ...(bodySchema && !bodyOptional ? [`body: ${bodyType}`] : []),
          ...(querySchema && !queryOptional ? [`query: ${queryType}`] : []),
          ...(headersSchema && !headersOptional ? [`headers: ${headersType}`] : []),
          ...(cookieSchema && !cookieOptional ? [`cookie: ${cookieType}`] : []),
          ...((paramsSchema || paramNames.length > 0) && !paramsOptional ? [`params: ${paramsType}`] : []),
        ];
        const optionsBaseType = isStreamingRoute ? "StreamRequestOptions" : "ClientRequestOptions";
        const requestType = `${optionsBaseType}<${paramsType}, ${queryType}, ${bodyType}, ${headersType}, ${cookieType}>${
          requiredRequestFields.length > 0 ? ` & { ${requiredRequestFields.join("; ")} }` : ""
        }`;

        let responseType: string;
        if (isNdjsonRoute) {
          responseType = `AsyncIterable<${ndjsonRef ? decodeTypeOf(ndjsonRef) : "unknown"}>`;
        } else if (typeof route.sse === "string") {
          responseType = `AsyncIterable<${singleSseRef ? decodeTypeOf(singleSseRef) : "unknown"}>`;
        } else if (isSseRoute) {
          const discriminatedUnion = discriminatedSseRefs.length > 0
            ? discriminatedSseRefs
                .map(([eventName, ref]) => `SseReceivedEvent<${JSON.stringify(eventName)}, ${decodeTypeOf(ref)}>`)
                .join(" | ")
            : "SseReceivedEvent<string, unknown>";
          responseType = `AsyncIterable<${discriminatedUnion}>`;
        } else {
          const responseTypes = [
            ...(responseSchema ? [decodeTypeOf(responseSchema)] : []),
            ...Object.values(responseSchemas).map((ref) => decodeTypeOf(ref)),
          ];
          responseType = responseTypes.length > 0 ? responseTypes.join(" | ") : "never";
        }

        routeTypes.push(`export type ${requestTypeName} = ${requestType};`);
        routeTypes.push(`export type ${responseTypeName} = ${responseType === "never" ? "unknown" : responseType};`);
        const command = route.command === undefined ? undefined : commandByClassName.get(route.command);
        const featureTransition = featureTransitionForRoute(module, controller, route);
        const featureCommand = featureTransition?.command === undefined
          ? undefined
          : commandByClassName.get(featureTransition.command);
        const governedCommand = command ?? featureCommand;
        const routePermission = route.permission ?? governedCommand?.permission ?? featureTransition?.permission;
        const idempotencyMode = route.idempotency
          ?? command?.idempotency
          ?? featureTransition?.idempotency
          ?? "none";
        const transitionRoute = `${route.method} ${fullPath}`;
        const invalidationTags = route.invalidateTags ?? featureInvalidationTags.get(`${module.name}:${transitionRoute}`);
        const routeFields = [
          `method: ${JSON.stringify(route.method)}`,
          `path: ${JSON.stringify(fullPath)}`,
          `controller: ${JSON.stringify(controller.className)}`,
          `handler: ${JSON.stringify(route.handler)}`,
        ];
        for (const [key, value] of [
          ["stream", isSseRoute ? "sse" : isNdjsonRoute ? "ndjson" : undefined],
          ["command", route.command ?? featureTransition?.command],
          ["guards", route.guards],
          ["canMatch", route.canMatch],
          ["canDeactivate", route.canDeactivate],
          ["resolvers", route.resolvers],
          ["redirectTo", route.redirectTo],
          ["pathMatch", route.pathMatch],
          ["paramTransforms", route.paramTransforms],
          ["paramDefaults", route.paramDefaults],
          ["queryTransforms", route.queryTransforms],
          ["queryDefaults", route.queryDefaults],
          ["title", route.title],
          ["data", route.data],
          ["parse", route.parse],
          ["allowDeleteBody", route.allowDeleteBody],
          ["idempotency", idempotencyMode === "none" ? undefined : idempotencyMode],
          ["permission", routePermission],
          ["tags", route.tags],
          ["invalidateTags", invalidationTags],
        ] as const) {
          if (value !== undefined) routeFields.push(`${key}: ${JSON.stringify(value)}`);
        }
        allRoutes.push(Object.fromEntries(routeFields.map((field) => {
          const separator = field.indexOf(": ");
          return [field.slice(0, separator), JSON.parse(field.slice(separator + 2))];
        })));

        const schemaFields = [
          ["body", bodySchema?.local],
          ["params", paramsSchema?.local],
          ["query", querySchema?.local],
          ["headers", headersSchema?.local],
          ["cookie", cookieSchema?.local],
          ["response", responseSchema?.local],
          ["ndjson", ndjsonRef?.local],
          ["sse", singleSseRef?.local],
        ] as const;
        const contractName = uniqueTypeName(`${baseTypeName}Contract`);
        const contractFields: string[] = [];
        for (const [key, value] of schemaFields) {
          if (value === undefined || (key === "response" && (hasResponseMap || isStreamingRoute))) continue;
          contractFields.push(`${key}: ${value}`);
        }
        if (discriminatedSseRefs.length > 0) {
          contractFields.push(`sse: { ${discriminatedSseRefs
            .map(([ev, ref]) => `${JSON.stringify(ev)}: ${ref.local}`)
            .join(", ")} }`);
        }
        if (Object.keys(responseSchemas).length > 0) {
          contractFields.push(`responses: { ${Object.entries(responseSchemas)
            .map(([status, ref]) => `${JSON.stringify(status)}: ${ref.local}`)
            .join(", ")} }`);
        }
        if (contractFields.length > 0) {
          routeTypes.push(`export const ${contractName} = { ${contractFields.join(", ")} } as const;`);
        }

        const procedureKind = route.method === "GET" || route.method === "HEAD" ? "query" : "mutation";
        const procedureMetadata = {
          key: `${controller.className}.${route.handler}`,
          method: route.method,
          path: fullPath,
          controller: controller.className,
          handler: route.handler,
          ...(routePermission === undefined ? {} : { permission: routePermission }),
          kind: procedureKind,
          idempotency: idempotencyMode,
          ...(route.tags === undefined ? {} : { tags: route.tags }),
          ...(invalidationTags === undefined ? {} : { invalidateTags: invalidationTags }),
        };
        allProcedures.push({
          method: route.method,
          path: fullPath,
          controller: controller.className,
          handler: route.handler,
          kind: procedureKind,
          ...(governedCommand?.name === undefined ? {} : { command: governedCommand.name }),
          ...(routePermission === undefined ? {} : { permission: routePermission }),
          idempotency: idempotencyMode,
          ...(route.tags === undefined ? {} : { tags: [...route.tags] }),
          ...(invalidationTags === undefined ? {} : { invalidateTags: [...invalidationTags] }),
        });
        const member = procedureKind === "query" ? "query" : "mutate";
        procedureMethods.push(`    ${route.handler}: { ${member}: controllers.${controllerKey}.${route.handler}.${member} },`);

        if (isNdjsonRoute) {
          const ndjsonSchemaArg = ndjsonRef ? ndjsonRef.local : "undefined";
          routeMethods.push(`
    ${route.handler}: makeNdjsonRoute<${requestTypeName}, ${responseTypeName}, ${JSON.stringify(procedureKind)}, ${JSON.stringify(idempotencyMode)}>(${JSON.stringify(route.method)}, ${JSON.stringify(fullPath)}, ${ndjsonSchemaArg}, ${route.parse === "none"}, ${JSON.stringify(procedureKind)}, ${JSON.stringify(idempotencyMode)}, ${JSON.stringify(procedureMetadata)}),`);
          continue;
        }
        if (isSseRoute) {
          const sseSpecArg = typeof route.sse === "string"
            ? `{ mode: "single" as const, schema: ${singleSseRef ? singleSseRef.local : "undefined"} }`
            : `{ mode: "discriminated" as const, schemas: { ${discriminatedSseRefs.map(([ev, ref]) => `${JSON.stringify(ev)}: ${ref.local}`).join(", ")} } }`;
          routeMethods.push(`
    ${route.handler}: makeSseRoute<${requestTypeName}, ${responseTypeName}, ${JSON.stringify(procedureKind)}, ${JSON.stringify(idempotencyMode)}>(${JSON.stringify(route.method)}, ${JSON.stringify(fullPath)}, ${sseSpecArg}, ${route.parse === "none"}, ${JSON.stringify(procedureKind)}, ${JSON.stringify(idempotencyMode)}, ${JSON.stringify(procedureMetadata)}),`);
          continue;
        }

        const responseSchemaEntries = hasResponseMap
          ? Object.entries(responseSchemas).map(([status, ref]) => [status, ref.local] as const)
          : (responseSchema ? [["200", responseSchema.local] as const] : []);
        const responseSchemaArgument = responseSchemaEntries.length > 0
          ? `{ ${responseSchemaEntries.map(([status, local]) => `${JSON.stringify(status)}: ${local}`).join(", ")} }`
          : "undefined";
        const responseKindArgument = responseKind === undefined ? "undefined" : JSON.stringify(responseKind);
        routeMethods.push(`
    ${route.handler}: makeRoute<${requestTypeName}, ${responseType === "never" ? "never" : responseTypeName}, ${JSON.stringify(procedureKind)}, ${JSON.stringify(idempotencyMode)}>(${JSON.stringify(route.method)}, ${JSON.stringify(fullPath)}, ${responseSchemaArgument}, ${responseKindArgument}, ${route.parse === "none"}, ${JSON.stringify(procedureKind)}, ${JSON.stringify(idempotencyMode)}, ${JSON.stringify(procedureMetadata)}),`);
      }

      controllerEntries.push(`
  ${controllerKey}: {${routeMethods.join("")}
  },`);
      procedureEntries.push(
        procedureMethods.length > 0
          ? `    ${controllerKey}: {\n${procedureMethods.join("\n")}\n    },`
          : `    ${controllerKey}: {},`,
      );
    }
  }

  const buildClientStaticDecodersBlock = (): string[] => {
    if (!usesValue || (!graph.routeSchemas && resolvedSchemaByKey.size === 0)) return [];
    const closeImplicitObjects = (node: unknown, seen = new WeakSet<object>()): unknown => {
      if (node === null || typeof node !== "object") return node;
      if (Array.isArray(node)) return node.map((item) => closeImplicitObjects(item, seen));
      if (seen.has(node)) throw new Error("Cyclic schema");
      seen.add(node);
      const rec = node as Record<string, unknown>;
      if (
        "$ref" in rec
        || "oneOf" in rec
        || "not" in rec
        || "if" in rec
        || "then" in rec
        || "else" in rec
        || "uniqueItems" in rec
        || "multipleOf" in rec
        || "minProperties" in rec
        || "maxProperties" in rec
        || "~codec" in rec
        || rec["type"] === "void"
        || rec["type"] === "undefined"
      ) {
        throw new Error("Fallback to dynamic client decoder");
      }
      const cloned: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rec)) {
        cloned[k] = closeImplicitObjects(v, seen);
      }
      const isObjNode =
        cloned["type"] === "object"
        || (cloned["type"] === undefined && (typeof cloned["properties"] === "object" || Array.isArray(cloned["required"])));
      if (
        isObjNode
        && cloned["additionalProperties"] === undefined
        && cloned["unevaluatedProperties"] === undefined
        && cloned["patternProperties"] === undefined
      ) {
        cloned["additionalProperties"] = false;
      }
      seen.delete(node);
      return cloned;
    };

    const validatorEntries: Array<{ exportName: string; schema: TSchema }> = [];
    const serializerEntries: Array<{ exportName: string; schema: TSchema }> = [];
    const mapPairs: Array<{ local: string; valName: string; serName: string }> = [];
    const usedFnSuffix = new Set<string>();

    for (const [key, local] of clientResponseSchemaRefs.entries()) {
      const rawStatic = graph.routeSchemas?.[key] ?? resolvedSchemaByKey.get(key);
      if (!rawStatic) continue;
      let safeSuffix = local.replace(/[^A-Za-z0-9_]/g, "_");
      let counter = 2;
      while (usedFnSuffix.has(safeSuffix)) {
        safeSuffix = `${local.replace(/[^A-Za-z0-9_]/g, "_")}_${String(counter)}`;
        counter += 1;
      }
      const valName = `__aotClientValidate_${safeSuffix}`;
      const serName = `__aotClientSerialize_${safeSuffix}`;
      try {
        const closedSchema = closeImplicitObjects(rawStatic) as TSchema;
        compileTypeBoxStaticValidator(closedSchema, { exportName: valName });
        compileStaticResponseSerializer(closedSchema, { exportName: serName });
        usedFnSuffix.add(safeSuffix);
        validatorEntries.push({ exportName: valName, schema: closedSchema });
        serializerEntries.push({ exportName: serName, schema: closedSchema });
        mapPairs.push({ local, valName, serName });
      } catch {
        // Unsupported or dynamic construct falls back to decodeSchemaValue seamlessly.
      }
    }

    if (mapPairs.length === 0) return [];
    const validatorsCode = renderInlineTypeBoxValidatorsBlock(validatorEntries);
    const serializersCode = renderInlineResponseSerializersBlock(serializerEntries);
    return [
      validatorsCode,
      "",
      serializersCode,
      "",
      "const CLIENT_STATIC_RESPONSE_DECODERS = new WeakMap<object, (value: unknown, normalize: boolean) => unknown>([",
      ...mapPairs.map(
        ({ local, valName, serName }) =>
          `  [${local} as unknown as object, (value: unknown, normalize: boolean): unknown => { `
          + `if (${valName}(value)) return value; `
          + `if (!normalize) return schemaError(); `
          + `const serialized = ${serName}(value, true); `
          + `if (serialized === undefined) return schemaError(); `
          + `return JSON.parse(serialized) as unknown; }],`,
      ),
      "]);",
      "",
    ];
  };

  const clientStaticDecodersLines = buildClientStaticDecodersBlock();
  const hasClientStaticDecoders = clientStaticDecodersLines.length > 0;
  const generatedImports = imports.render(rootDir, outDir);
  const responseSchemaType = "unknown";
  return [
    HEADER,
    "",
    ...(usesStatic ? ['import type { StaticDecode, StaticEncode } from "typebox";'] : []),
    ...generatedImports,
    ...(usesStatic || generatedImports.length > 0 ? [""] : []),
    ...standaloneSchemaDecls,
    ...(standaloneSchemaDecls.length > 0 ? [""] : []),
    "export interface ClientRequestOptions<",
    "  Params = Record<string, string | number>,",
    "  Query = Record<string, unknown>,",
    "  Body = unknown,",
    "  Headers = Record<string, string>,",
    "  Cookie = Record<string, string | number | boolean>,",
    "> {",
    "  params?: Params;",
    "  query?: Query;",
    "  body?: Body;",
    "  headers?: Headers;",
    "  cookie?: Cookie;",
    "}",
    "",
    "export type ResponseDecoder<T> = (value: unknown) => T;",
    "",
    "export type ProcedureKind = \"query\" | \"mutation\";",
    "export type IdempotencyMode = \"required\" | \"none\";",
    "",
    "export interface ProcedureMetadata<",
    "  Kind extends ProcedureKind = ProcedureKind,",
    "  Idempotency extends IdempotencyMode = IdempotencyMode,",
    "> {",
    "  key: string;",
    "  method: string;",
    "  path: string;",
    "  controller: string;",
    "  handler: string;",
    "  kind: Kind;",
    "  permission?: string;",
    "  idempotency: Idempotency;",
    "  tags?: readonly string[];",
    "  invalidateTags?: readonly string[];",
    "}",
    "",
    "export interface ProcedureExecutionOptions {",
    "  /** Reuse the same key when retrying an uncertain mutation. */",
    "  idempotencyKey?: string;",
    "  signal?: AbortSignal;",
    "}",
    "",
    "export type RequiredProcedureExecutionOptions = ProcedureExecutionOptions & { idempotencyKey: string };",
    "",
    "type ProcedureResult<Result> = [Result] extends [never] ? unknown : Result;",
    "",
    "type ProcedureHeadersWithoutIdempotency<Headers> = Omit<Headers, \"idempotency-key\" | \"Idempotency-Key\">;",
    "",
    "type StripIdempotencyHeader<Options> =",
    "  Options extends { headers: infer Headers }",
    "    ? keyof ProcedureHeadersWithoutIdempotency<Headers> extends never",
    "      ? Omit<Options, \"headers\"> & { headers?: { \"idempotency-key\"?: string } }",
    "      : Omit<Options, \"headers\"> & { headers: ProcedureHeadersWithoutIdempotency<Headers> & { \"idempotency-key\"?: string } }",
    "    : Options;",
    "",
    "export type ProcedureInput<Options extends ClientRequestOptions, Idempotency extends IdempotencyMode> =",
    "  Idempotency extends \"required\" ? StripIdempotencyHeader<Options> : Options;",
    "",
    "type ProcedureArgs<Options extends ClientRequestOptions, Idempotency extends IdempotencyMode> =",
    "  Idempotency extends \"required\"",
    "    ? {} extends ProcedureInput<Options, Idempotency>",
    "      ? [execution: RequiredProcedureExecutionOptions] | [input: ProcedureInput<Options, Idempotency>, execution: RequiredProcedureExecutionOptions]",
    "      : [input: ProcedureInput<Options, Idempotency>, execution: RequiredProcedureExecutionOptions]",
    "    : {} extends ProcedureInput<Options, Idempotency>",
    "      ? [input?: ProcedureInput<Options, Idempotency>, execution?: ProcedureExecutionOptions]",
    "      : [input: ProcedureInput<Options, Idempotency>, execution?: ProcedureExecutionOptions];",
    "",
    "export type ProcedureCall<",
    "  Options extends ClientRequestOptions = ClientRequestOptions,",
    "  Result = never,",
    "  Idempotency extends IdempotencyMode = \"none\",",
    "> = (...args: ProcedureArgs<Options, Idempotency>) => Promise<ProcedureResult<Result>>;",
    "",
    "export type QueryableProcedure<",
    "  Options extends ClientRequestOptions,",
    "  Result,",
    "  Idempotency extends IdempotencyMode,",
    "  Kind extends ProcedureKind,",
    "> = ProcedureCall<Options, Result, Idempotency> & {",
    "  readonly __supacloudProcedure: ProcedureMetadata<Kind, Idempotency>;",
    "  readonly __supacloudInput?: ProcedureInput<Options, Idempotency>;",
    "};",
    "",
    "export type ProcedureMember<",
    "  Options extends ClientRequestOptions,",
    "  Result,",
    "  Kind extends ProcedureKind,",
    "  Idempotency extends IdempotencyMode,",
    "> = Kind extends \"query\"",
    "  ? { query: QueryableProcedure<Options, Result, Idempotency, \"query\"> }",
    "  : { mutate: QueryableProcedure<Options, Result, Idempotency, \"mutation\"> };",
    "",
    "export type ApiClientErrorCode = \"API_HTTP_ERROR\" | \"API_RESPONSE_INVALID\" | \"API_RESPONSE_UNDECLARED\";",
    "",
    "export type ApiClientErrorMapper = (error: unknown) => unknown | Promise<unknown>;",
    "",
    "export type ProcedureExecutionValidator = (",
    "  metadata: ProcedureMetadata,",
    "  execution?: ProcedureExecutionOptions,",
    ") => void;",
    "",
    "export interface ApiClientErrorDetails {",
    "  code: ApiClientErrorCode;",
    "  method: string;",
    "  path: string;",
    "  status: number;",
    "  requestId?: string | null;",
    "  response?: Response;",
    "}",
    "",
    "/** Transport/contract metadata, not proof that a failed write rolled back. */",
    "export class ApiClientError extends Error {",
    "  readonly code: ApiClientErrorCode;",
    "  readonly method: string;",
    "  readonly path: string;",
    "  readonly status: number;",
    "  readonly requestId: string | undefined;",
    "  /** Original response; buffered bodies are decoded from a clone when possible. */",
    "  readonly response: Response | undefined;",
    "  constructor(message: string, details: ApiClientErrorDetails) {",
    "    super(message);",
    "    this.name = \"ApiClientError\";",
    "    const { code, method, path, status, requestId, response } = details;",
    "    this.code = code;",
    "    this.method = method;",
    "    this.path = path;",
    "    this.status = status;",
    "    this.requestId = requestId && /^[A-Za-z0-9._:-]{1,256}$/.test(requestId) ? requestId : undefined;",
    "    this.response = response;",
    "    Object.defineProperty(this, \"response\", { enumerable: false });",
    "  }",
    "}",
    "",
    "export type RouteMethod<",
    "  Options extends ClientRequestOptions = ClientRequestOptions,",
    "  Result = never,",
    "> = (",
    "  [Result] extends [never]",
    "    ? { <T>(options: Options, decode: ResponseDecoder<T>): Promise<T> }",
    "    : { (options: Options): Promise<Result>; <T>(options: Options, decode: ResponseDecoder<T>): Promise<T> }",
    ") & ((...args: {} extends Options ? [options?: Options] : [options: Options]) => Promise<[Result] extends [never] ? unknown : Result>);",
    "",
    "export interface StreamRequestOptions<",
    "  Params = Record<string, string | number>,",
    "  Query = Record<string, unknown>,",
    "  Body = unknown,",
    "  Headers = Record<string, string>,",
    "  Cookie = Record<string, string | number | boolean>,",
    "> extends ClientRequestOptions<Params, Query, Body, Headers, Cookie> {",
    "  signal?: AbortSignal;",
    "  /** Sent as Last-Event-ID header on SSE requests for cursor resumption. */",
    "  lastEventId?: string;",
    "}",
    "",
    "export interface SseReceivedEvent<Event extends string = string, Data = unknown> {",
    "  readonly event: Event;",
    "  readonly data: Data;",
    "  readonly id?: string;",
    "  readonly retry?: number;",
    "}",
    "",
    "type UnwrapStreamChunk<T> = T extends AsyncIterable<infer C> ? C : T;",
    "",
    "export type StreamRouteMethod<",
    "  Options extends StreamRequestOptions = StreamRequestOptions,",
    "  Result = AsyncIterable<unknown>,",
    "> = (...args: {} extends Options ? [options?: Options] : [options: Options]) => AsyncGenerator<UnwrapStreamChunk<Result>, void, undefined>;",
    "",
    "export interface ApiProcedureDefinition {",
    "  method: string;",
    "  path: string;",
    "  controller: string;",
    "  handler: string;",
    "  kind: ProcedureKind;",
    "  command?: string;",
    "  permission?: string;",
    "  idempotency: IdempotencyMode;",
    "  tags?: readonly string[];",
    "  invalidateTags?: readonly string[];",
    "}",
    "",
    ...routeTypes,
    ...(routeTypes.length > 0 ? [""] : []),
    "export interface HttpInterceptorRequest {",
    "  method: string;",
    "  url: string;",
    "  headers: Record<string, string>;",
    "  body?: unknown;",
    "  signal?: AbortSignal;",
    "}",
    "",
    "export type HttpInterceptorFn = (",
    "  req: HttpInterceptorRequest,",
    "  next: (req: HttpInterceptorRequest) => Promise<Response>,",
    ") => Promise<Response>;",
    "",
    "export interface ApiClientConfig {",
    "  baseUrl?: string;",
    "  fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;",
    "  headers?: Record<string, string> | (() => Record<string, string> | Promise<Record<string, string>>);",
    "  interceptors?: HttpInterceptorFn[];",
    "  /** Normalize response objects like Elysia's default schema validator. */",
    "  normalize?: boolean;",
    "  /** Optional SDK-owned error normalization hook; absent by default for legacy compatibility. */",
    "  errorMapper?: ApiClientErrorMapper;",
    "  /** Optional SDK-owned procedure execution policy hook. */",
    "  procedureExecutionValidator?: ProcedureExecutionValidator;",
    "}",
    "",
    "export const API_ROUTES = " + JSON.stringify(allRoutes, null, 2) + " as const;",
    "",
    "export const API_PROCEDURES: readonly ApiProcedureDefinition[] = " + JSON.stringify(allProcedures, null, 2) + ";",
    "",
    "export type AppRoutePath = typeof API_ROUTES[number]['path'];",
    "",
    "export const API_SCHEMAS = [",
    ...schemaEntries,
    "] as const;",
    "",
    "/**",
    " * Type-safe URL builder replacing route path parameters and appending query parameters.",
    " */",
    "export function buildRouteUrl(",
    "  path: string,",
    "  params?: Record<string, string | number>,",
    "  query?: Record<string, unknown>,",
    "): string {",
    '  let url = path.replace(/:([a-zA-Z0-9_]+)/g, (_match, key: string) => {',
    "    const value = params && Object.hasOwn(params, key) ? params[key] : undefined;",
    '    if (typeof value !== "string" && typeof value !== "number") throw new TypeError(`Missing route parameter: ${key}`);',
    "    return encodeURIComponent(String(value));",
    "  });",
    '  if (path.endsWith("/*")) {',
    '    const wildcard = params && Object.hasOwn(params, "*") ? params["*"] : undefined;',
    '    if (typeof wildcard !== "string" && typeof wildcard !== "number") throw new TypeError("Missing route parameter: *");',
    '    const segments = String(wildcard).split("/");',
    '    if (segments.some(segment => segment === "." || segment === "..")) throw new TypeError("Wildcard dot segments are not supported by Fetch URLs");',
    '    url = url.slice(0, -1) + segments.map(encodeURIComponent).join("/");',
    "  }",
    "  if (query) {",
    "    const searchParams = new URLSearchParams();",
    "    for (const [k, v] of Object.entries(query)) {",
    "      if (Array.isArray(v)) {",
    "        for (const item of v) {",
    "          if (item !== undefined && item !== null) searchParams.append(k, String(item));",
    "        }",
    "      } else if (v !== undefined && v !== null) {",
    "        searchParams.set(k, String(v));",
    "      }",
    "    }",
    "    const qs = searchParams.toString();",
    '    if (qs) url += (url.includes("?") ? "&" : "?") + qs;',
    "  }",
    "  return url;",
    "}",
    "",
    "function selectResponseSchema(status: number, schemas: Readonly<Record<string, unknown>>): unknown {",
    "  const family = `${Math.floor(status / 100)}xx`;",
    "  return schemas[String(status)] ?? schemas[family] ?? schemas[family.toUpperCase()] ?? schemas[\"default\"];",
    "}",
    "",
    ...(usesValue ? [
      "function isRecord(value: unknown): value is Record<string, unknown> {",
      "  return value !== null && typeof value === \"object\" && !Array.isArray(value);",
      "}",
      "",
      "export interface ResponseDecoderOptions { normalize?: boolean; }",
      "",
      "function schemaError(): never {",
      "  throw new Error(\"Response does not match schema\");",
      "}",
      "",
      ...clientStaticDecodersLines,
      "export function decodeResponseSchema(value: unknown, status: number, schemas: Readonly<Record<string, unknown>>, options: ResponseDecoderOptions = {}): unknown {",
      "  const schema = selectResponseSchema(status, schemas);",
      "  if (schema === undefined) throw new Error(`No response schema declared for HTTP ${status}`);",
      ...(hasClientStaticDecoders
        ? [
            "  if (typeof schema === \"object\" && schema !== null) {",
            "    const fastDecode = CLIENT_STATIC_RESPONSE_DECODERS.get(schema);",
            "    if (fastDecode !== undefined) return fastDecode(value, options.normalize ?? true);",
            "  }",
          ]
        : []),
      "  return decodeSchemaValue(schema, value, schema, new Set<string>(), options.normalize ?? true);",
      "}",
      "",
      "function sameJsonValue(left: unknown, right: unknown): boolean {",
      "  if (Object.is(left, right)) return true;",
      "  try { return JSON.stringify(left) === JSON.stringify(right); } catch { return false; }",
      "}",
      "",
      "function schemaReferenceTarget(ref: string, root: unknown): unknown {",
      "  const localRef = ref.startsWith(\"#/$defs/\") ? ref.slice(8) : ref.startsWith(\"#/definitions/\") ? ref.slice(14) : ref.startsWith(\"#/components/schemas/\") ? ref.slice(21) : ref.startsWith(\"#\") ? undefined : ref;",
      "  if (localRef !== undefined && isRecord(root)) {",
      "    const defs = ref.startsWith(\"#/definitions/\") ? root[\"definitions\"] : ref.startsWith(\"#/components/schemas/\") ? root[\"components\"] : root[\"$defs\"];",
      "    if (ref.startsWith(\"#/components/schemas/\") && isRecord(defs)) {",
      "      const components = defs[\"schemas\"];",
      "      if (isRecord(components) && components[localRef] !== undefined) return components[localRef];",
      "    } else if (isRecord(defs) && defs[localRef] !== undefined) return defs[localRef];",
      "  }",
      "  for (const entry of API_SCHEMAS as readonly { name: string; schema: unknown }[]) {",
      "    if (entry.name === ref) return entry.schema;",
      "    if (!isRecord(entry.schema)) continue;",
      "    if (entry.schema[\"$id\"] === ref || entry.schema[\"$id\"] === localRef) return entry.schema;",
      "    for (const key of [\"$defs\", \"definitions\"] as const) {",
      "      const defs = entry.schema[key];",
      "      if (isRecord(defs) && localRef !== undefined && defs[localRef] !== undefined) return defs[localRef];",
      "    }",
      "  }",
      "  return undefined;",
      "}",
      "",
      "function matchesFormat(format: unknown, value: string): boolean {",
      "  if (typeof format !== \"string\") return true;",
      "  switch (format) {",
      "    case \"email\": return /^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(value);",
      "    case \"uuid\": return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);",
      "    case \"date\": return /^\\d{4}-\\d{2}-\\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));",
      "    case \"date-time\": return !Number.isNaN(Date.parse(value));",
      "    case \"uri\": case \"uri-reference\": try { new URL(value, \"https://supacloud.invalid\"); return true; } catch { return false; }",
      "    case \"ipv4\": return /^(?:\\d{1,3}\\.){3}\\d{1,3}$/.test(value) && value.split(\".\").every((part) => Number(part) <= 255);",
      "    case \"ipv6\": return value.includes(\":\");",
      "    default: return true;",
      "  }",
      "}",
      "",
      "function decodeSchemaValue(schema: unknown, value: unknown, root: unknown = schema, seenRefs = new Set<string>(), normalize = true): unknown {",
      "  if (schema === true) return value;",
      "  if (schema === false || !isRecord(schema)) return schemaError();",
      "  if (\"~codec\" in schema || Object.getOwnPropertySymbols(schema).some((symbol) => String(symbol).includes(\"Transform\"))) throw new Error(\"Response schema transforms are unsupported by the generated decoder\");",
      "  if (typeof schema[\"$ref\"] === \"string\") {",
      "    if (seenRefs.has(schema[\"$ref\"])) return schemaError();",
      "    const target = schemaReferenceTarget(schema[\"$ref\"], root);",
      "    if (target === undefined) return schemaError();",
      "    const nextRefs = new Set(seenRefs); nextRefs.add(schema[\"$ref\"]);",
      "    return decodeSchemaValue(target, value, root, nextRefs, normalize);",
      "  }",
      "  if (schema[\"nullable\"] === true && value === null) return value;",
      "  if (Object.hasOwn(schema, \"const\") && !sameJsonValue(schema[\"const\"], value)) return schemaError();",
      "  if (Array.isArray(schema[\"enum\"]) && !schema[\"enum\"].some((entry) => sameJsonValue(entry, value))) return schemaError();",
      "  if (Array.isArray(schema[\"anyOf\"])) {",
      "    const matches: unknown[] = [];",
      "    for (const variant of schema[\"anyOf\"]) { try { matches.push(decodeSchemaValue(variant, value, root, new Set(seenRefs), normalize)); } catch {} }",
      "    if (matches.length === 0) return schemaError();",
      "    return matches[0];",
      "  }",
      "  if (Array.isArray(schema[\"oneOf\"])) {",
      "    const matches: unknown[] = [];",
      "    for (const variant of schema[\"oneOf\"]) { try { matches.push(decodeSchemaValue(variant, value, root, new Set(seenRefs), normalize)); } catch {} }",
      "    if (matches.length !== 1) return schemaError();",
      "    return matches[0];",
      "  }",
      "  if (Array.isArray(schema[\"allOf\"])) {",
      "    let output: unknown = value;",
      "    for (const variant of schema[\"allOf\"]) {",
      "      const decoded = decodeSchemaValue(variant, value, root, new Set(seenRefs), normalize);",
      "      output = isRecord(output) && isRecord(decoded) ? { ...output, ...decoded } : decoded;",
      "    }",
      "    return output;",
      "  }",
      "  if (schema[\"not\"] !== undefined) {",
      "    try { decodeSchemaValue(schema[\"not\"], value, root, new Set(seenRefs), normalize); } catch { return value; }",
      "    return schemaError();",
      "  }",
      "  if (Array.isArray(schema[\"type\"])) {",
      "    for (const type of schema[\"type\"]) { try { return decodeSchemaValue({ ...schema, type }, value, root, new Set(seenRefs), normalize); } catch {} }",
      "    return schemaError();",
      "  }",
      "  if (schema[\"type\"] === \"object\" || (schema[\"type\"] === undefined && (isRecord(schema[\"properties\"]) || schema[\"required\"] !== undefined))) {",
      "    if (!isRecord(value)) return schemaError();",
      "    const properties = isRecord(schema[\"properties\"]) ? schema[\"properties\"] : {};",
      "    const patterns = isRecord(schema[\"patternProperties\"]) ? schema[\"patternProperties\"] : {};",
      "    const required = Array.isArray(schema[\"required\"]) ? schema[\"required\"] : [];",
      "    for (const name of required) if (typeof name === \"string\" && !Object.hasOwn(value, name)) return schemaError();",
      "    if (typeof schema[\"minProperties\"] === \"number\" && Object.keys(value).length < schema[\"minProperties\"]) return schemaError();",
      "    if (typeof schema[\"maxProperties\"] === \"number\" && Object.keys(value).length > schema[\"maxProperties\"]) return schemaError();",
      "    const output: Record<string, unknown> = {};",
      "    for (const [name, item] of Object.entries(value)) {",
      "      const propertySchema = properties[name];",
      "      if (propertySchema !== undefined) { output[name] = decodeSchemaValue(propertySchema, item, root, new Set<string>(), normalize); continue; }",
      "      let matched = false;",
      "      for (const [pattern, patternSchema] of Object.entries(patterns)) {",
      "        let applies = false; try { applies = new RegExp(pattern).test(name); } catch { return schemaError(); }",
      "        if (applies) { output[name] = decodeSchemaValue(patternSchema, item, root, new Set<string>(), normalize); matched = true; }",
      "      }",
      "      if (matched) continue;",
      "      if (schema[\"additionalProperties\"] === false || schema[\"unevaluatedProperties\"] === false || schema[\"additionalProperties\"] === undefined) {",
      "        if (normalize) continue;",
      "        return schemaError();",
      "      }",
      "      if (isRecord(schema[\"additionalProperties\"])) output[name] = decodeSchemaValue(schema[\"additionalProperties\"], item, root, new Set<string>(), normalize);",
      "      else if (schema[\"additionalProperties\"] === true) output[name] = item;",
      "    }",
      "    return output;",
      "  }",
      "  if (schema[\"type\"] === \"array\") {",
      "    if (!Array.isArray(value)) return schemaError();",
      "    if (typeof schema[\"minItems\"] === \"number\" && value.length < schema[\"minItems\"]) return schemaError();",
      "    if (typeof schema[\"maxItems\"] === \"number\" && value.length > schema[\"maxItems\"]) return schemaError();",
      "    if (schema[\"uniqueItems\"] === true) { const keys = value.map((item) => JSON.stringify(item)); if (new Set(keys).size !== keys.length) return schemaError(); }",
      "    const tuple = Array.isArray(schema[\"prefixItems\"]) ? schema[\"prefixItems\"] : Array.isArray(schema[\"items\"]) ? schema[\"items\"] : undefined;",
      "    if (tuple) {",
      "      if (schema[\"additionalItems\"] === false && value.length > tuple.length) return schemaError();",
      "      return value.map((item, index) => index < tuple.length ? decodeSchemaValue(tuple[index], item, root, new Set<string>(), normalize) : schema[\"items\"] && !Array.isArray(schema[\"items\"]) ? decodeSchemaValue(schema[\"items\"], item, root, new Set<string>(), normalize) : item);",
      "    }",
      "    if (schema[\"items\"] === undefined || schema[\"items\"] === true) return value;",
      "    if (schema[\"items\"] === false && value.length > 0) return schemaError();",
      "    return value.map((item) => decodeSchemaValue(schema[\"items\"], item, root, new Set<string>(), normalize));",
      "  }",
      "  if (schema[\"type\"] === \"string\") {",
      "    if (typeof value !== \"string\") return schemaError();",
      "    if (typeof schema[\"minLength\"] === \"number\" && value.length < schema[\"minLength\"]) return schemaError();",
      "    if (typeof schema[\"maxLength\"] === \"number\" && value.length > schema[\"maxLength\"]) return schemaError();",
      "    if (typeof schema[\"pattern\"] === \"string\") { let matches = false; try { matches = new RegExp(schema[\"pattern\"]).test(value); } catch { return schemaError(); } if (!matches) return schemaError(); }",
      "    if (!matchesFormat(schema[\"format\"], value)) return schemaError();",
      "    return value;",
      "  }",
      "  if (schema[\"type\"] === \"boolean\") { if (typeof value !== \"boolean\") return schemaError(); return value; }",
      "  if (schema[\"type\"] === \"number\" || schema[\"type\"] === \"integer\") {",
      "    if (typeof value !== \"number\" || !Number.isFinite(value) || (schema[\"type\"] === \"integer\" && !Number.isInteger(value))) return schemaError();",
      "    if (typeof schema[\"minimum\"] === \"number\" && value < schema[\"minimum\"]) return schemaError();",
      "    if (typeof schema[\"maximum\"] === \"number\" && value > schema[\"maximum\"]) return schemaError();",
      "    if (typeof schema[\"exclusiveMinimum\"] === \"number\" && value <= schema[\"exclusiveMinimum\"]) return schemaError();",
      "    if (typeof schema[\"exclusiveMaximum\"] === \"number\" && value >= schema[\"exclusiveMaximum\"]) return schemaError();",
      "    if (schema[\"exclusiveMinimum\"] === true && typeof schema[\"minimum\"] === \"number\" && value <= schema[\"minimum\"]) return schemaError();",
      "    if (schema[\"exclusiveMaximum\"] === true && typeof schema[\"maximum\"] === \"number\" && value >= schema[\"maximum\"]) return schemaError();",
      "    if (typeof schema[\"multipleOf\"] === \"number\" && schema[\"multipleOf\"] > 0 && Math.abs(value / schema[\"multipleOf\"] - Math.round(value / schema[\"multipleOf\"])) > 1e-9) return schemaError();",
      "    return value;",
      "  }",
      "  if (schema[\"type\"] === \"null\") { if (value !== null) return schemaError(); return value; }",
      "  if (schema[\"type\"] === \"void\" || schema[\"type\"] === \"undefined\") { if (value !== undefined) return schemaError(); return value; }",
      "  if (schema[\"type\"] === \"never\") return schemaError();",
      "  return value;",
      "}",
      "",
    ] : []),
    "export function createApiClient(config: ApiClientConfig = {}) {",
    "  const fetcher = config.fetch ?? globalThis.fetch.bind(globalThis);",
    '  const baseUrl = (config.baseUrl ?? "").replace(/\\/+$/, "");',
    "  function rawBody(value: unknown): BodyInit {",
    "    if (typeof value === \"string\" || value instanceof Blob || value instanceof FormData || value instanceof URLSearchParams || value instanceof ArrayBuffer || ArrayBuffer.isView(value) || value instanceof ReadableStream) return value as BodyInit;",
    "    throw new TypeError(\"Raw routes require a BodyInit value; JSON encoding is not implicit\");",
    "  }",
    "",
    "  async function request<T>(",
    "    method: string,",
    "    path: string,",
    "    options: ClientRequestOptions,",
    "    decode: ResponseDecoder<T>,",
    `    responseSchemas?: Readonly<Record<string, ${responseSchemaType}>>,`,
    "    responseKind?: string,",
    "    raw?: boolean,",
    "    execution?: ProcedureExecutionOptions,",
    "  ): Promise<T>;",
    "  async function request<T>(",
    "    method: string,",
    "    path: string,",
    "    options: ClientRequestOptions,",
    "    decode?: ResponseDecoder<T>,",
    `    responseSchemas?: Readonly<Record<string, ${responseSchemaType}>>,`,
    "    responseKind?: string,",
    "    raw?: boolean,",
    "    execution?: ProcedureExecutionOptions,",
    "  ): Promise<T | unknown>;",
    "  async function request(",
    "    method: string,",
    "    path: string,",
    "    options?: ClientRequestOptions,",
    "  ): Promise<unknown>;",
    "  async function request<T>(",
    "    method: string,",
    "    path: string,",
    "    options: ClientRequestOptions = {},",
    "    decode?: ResponseDecoder<T>,",
    `    responseSchemas?: Readonly<Record<string, ${responseSchemaType}>>,`,
    "    responseKind?: string,",
    "    raw = false,",
    "    execution?: ProcedureExecutionOptions,",
    "  ): Promise<T | unknown> {",
    "    try {",
    "      return await executeRequest(method, path, options, decode, responseSchemas, responseKind, raw, execution);",
    "    } catch (error) {",
    "      if (config.errorMapper === undefined) throw error;",
    "      throw await config.errorMapper(error);",
    "    }",
    "  }",
    "",
    "  async function executeRequest<T>(",
    "    method: string,",
    "    path: string,",
    "    options: ClientRequestOptions,",
    "    decode: ResponseDecoder<T> | undefined,",
    `    responseSchemas: Readonly<Record<string, ${responseSchemaType}>> | undefined,`,
    "    responseKind: string | undefined,",
    "    raw: boolean,",
    "    execution: ProcedureExecutionOptions | undefined,",
    "  ): Promise<unknown> {",
    "    const url = `${baseUrl}${buildRouteUrl(path, options.params, options.query)}`;",
    '    const customHeaders = typeof config.headers === "function" ? await config.headers() : config.headers;',
    "    const headers: Record<string, string> = {",
    '      ...(raw || options.body === undefined ? {} : { "content-type": "application/json" }),',
    "      ...customHeaders,",
    "      ...options.headers,",
    "    };",
    "    if (options.cookie && !Object.keys(headers).some((key) => key.toLowerCase() === \"cookie\")) {",
    "      headers[\"cookie\"] = Object.entries(options.cookie).map(([key, value]) => `${key}=${encodeURIComponent(String(value))}`).join(\"; \" );",
    "    }",
    "    const interceptors = config.interceptors ?? [];",
    "    const executeChain = (",
    "      index: number,",
    "      reqPayload: HttpInterceptorRequest,",
    "    ): Promise<Response> => {",
    "      const interceptor = interceptors[index];",
    "      if (interceptor) {",
    "        return interceptor(reqPayload, (nextPayload) => executeChain(index + 1, nextPayload));",
    "      }",
    "      const dispatchOptions = withProcedureExecution({ headers: reqPayload.headers }, execution, \"none\");",
    "      return fetcher(reqPayload.url, {",
    "        method: reqPayload.method,",
    "        headers: dispatchOptions.headers ?? reqPayload.headers,",
    "        ...(reqPayload.body === undefined ? {} : { body: raw ? rawBody(reqPayload.body) : JSON.stringify(reqPayload.body) }),",
    "        ...(raw && reqPayload.body instanceof ReadableStream ? { duplex: \"half\" } : {}),",
    "        ...(reqPayload.signal === undefined ? {} : { signal: reqPayload.signal }),",
    "      });",
    "    };",
    "    const response = await executeChain(0, { method, url, headers, body: options.body, ...(execution?.signal === undefined ? {} : { signal: execution.signal }) });",
    "    const declaredSchema = responseSchemas ? selectResponseSchema(response.status, responseSchemas) : undefined;",
    "    const failure = (code: ApiClientErrorCode, message: string) => new ApiClientError(message, {",
    "      code, method, path, status: response.status, requestId: response.headers.get(\"x-request-id\"),",
    "      response,",
    "    });",
    "    if (!response.ok && declaredSchema === undefined) {",
    "      throw failure(\"API_HTTP_ERROR\", `API request failed: ${method} ${path} -> ${response.status}`);",
    "    }",
    '    const contentType = response.headers?.get("content-type") ?? "";',
    "    const json = contentType.includes(\"application/json\") || contentType.includes(\"+json\");",
    "    // Do not tee a live stream: an unread sibling would buffer it without a bound.",
    "    const streaming = response.ok && responseKind === \"stream\" && !json;",
    "    let bodyResponse = response;",
    "    if (!streaming) {",
    "      try { bodyResponse = response.clone(); } catch { /* Fall back to the original read error. */ }",
    "    }",
    "    let value: unknown;",
    "    if ([204, 205, 304].includes(response.status)) {",
    "      value = undefined;",
    "    } else if (streaming) {",
    "      value = response.body;",
    '    } else if (contentType.includes("application/json") || contentType.includes("+json")) {',
    "      const responseText = await bodyResponse.text();",
    "      try { value = JSON.parse(responseText); }",
    "      catch { throw failure(\"API_RESPONSE_INVALID\", \"Response is not valid JSON\"); }",
    '    } else if (responseKind === "binary" || contentType.includes("application/octet-stream")) {',
    "      value = await bodyResponse.arrayBuffer();",
    '    } else if (responseKind === "stream") {',
    "      value = bodyResponse.body;",
    "    } else {",
    "      value = await bodyResponse.text();",
    "    }",
    "    if (!responseSchemas) return decode ? decode(value) : value;",
    "    if (declaredSchema === undefined) {",
    "      const transportSuccess = response.ok && (responseKind === \"binary\" || responseKind === \"stream\");",
    "      if (!transportSuccess) throw failure(\"API_RESPONSE_UNDECLARED\", `No response schema declared for HTTP ${response.status}`);",
    "      return decode ? decode(value) : value;",
    "    }",
    ...(usesValue
      ? [
        "    let checked: unknown;",
        "    try { checked = decodeResponseSchema(value, response.status, responseSchemas, { normalize: config.normalize ?? true }); }",
        "    catch { throw failure(\"API_RESPONSE_INVALID\", \"Response does not match schema\"); }",
      ]
      : ["    const checked = value;"]),
    "    return decode ? decode(checked) : checked;",
    "  }",
    "",
    "  function withProcedureExecution(",
    "    options: ClientRequestOptions,",
    "    execution: ProcedureExecutionOptions | undefined,",
    "    idempotency: IdempotencyMode,",
    "  ): ClientRequestOptions {",
    "    if (execution !== undefined && (execution === null || typeof execution !== \"object\" || Array.isArray(execution))) {",
    "      throw new TypeError(\"Procedure execution must be an options object\");",
    "    }",
    "    if (execution?.signal !== undefined && (typeof AbortSignal === \"undefined\" || !(execution.signal instanceof AbortSignal))) {",
    "      throw new TypeError(\"Procedure signal must be an AbortSignal\");",
    "    }",
    "    const headers = { ...(options.headers as Record<string, string> | undefined) };",
    "    if (execution?.idempotencyKey !== undefined) {",
    "      if (typeof execution.idempotencyKey !== \"string\" || !/^[A-Za-z0-9._:-]{1,512}$/.test(execution.idempotencyKey)) {",
    "        throw new TypeError(\"idempotencyKey must contain only safe header characters and be at most 512 characters\");",
    "      }",
    "      for (const key of Object.keys(headers)) if (key.toLowerCase() === \"idempotency-key\") delete headers[key];",
    "      headers[\"idempotency-key\"] = execution.idempotencyKey;",
    "    }",
    "    if (idempotency === \"required\" && execution?.idempotencyKey === undefined) {",
    "      throw new TypeError(\"This mutation requires an idempotencyKey\");",
    "    }",
    "    return Object.keys(headers).length === 0 ? options : { ...options, headers };",
    "  }",
    "",
    "  function isProcedureExecution(value: unknown): value is ProcedureExecutionOptions {",
    "    if (value === null || typeof value !== \"object\" || Array.isArray(value)) return false;",
    "    return Object.hasOwn(value, \"idempotencyKey\") || Object.hasOwn(value, \"signal\");",
    "  }",
    "",
    `  function makeProcedure<Options extends ClientRequestOptions, Result = never, Idempotency extends IdempotencyMode = "none", Kind extends ProcedureKind = ProcedureKind>(metadata: ProcedureMetadata<Kind, Idempotency>, responseSchemas?: Readonly<Record<string, ${responseSchemaType}>>, responseKind?: string, raw = false): QueryableProcedure<Options, Result, Idempotency, Kind> {`,
    "    const procedure = async (first?: Options | ProcedureExecutionOptions, second?: ProcedureExecutionOptions): Promise<unknown> => {",
    "      try {",
    "        const providedExecution = second !== undefined ? second : (isProcedureExecution(first) ? first : undefined);",
    "        config.procedureExecutionValidator?.(metadata, providedExecution);",
    "        const input = (providedExecution === first ? undefined : first) ?? {};",
    "        const requestOptions = withProcedureExecution(input as ClientRequestOptions, providedExecution, metadata.idempotency);",
    "        const execution = providedExecution === undefined ? undefined : Object.freeze({ ...providedExecution });",
    "        return request(metadata.method, metadata.path, requestOptions, undefined, responseSchemas, responseKind, raw, execution);",
    "      } catch (error) {",
    "        if (config.errorMapper === undefined) throw error;",
    "        throw await config.errorMapper(error);",
    "      }",
    "    };",
    "    return Object.assign(procedure, { __supacloudProcedure: Object.freeze(metadata) }) as QueryableProcedure<Options, Result, Idempotency, Kind>;",
    "  }",
    "",
    `  function makeRoute<Options extends ClientRequestOptions, Result = never, Kind extends ProcedureKind = never, Idempotency extends IdempotencyMode = "none">(method: string, path: string, responseSchemas?: Readonly<Record<string, ${responseSchemaType}>>, responseKind?: string, raw = false, kind?: Kind, idempotency: Idempotency = "none" as Idempotency, metadata?: ProcedureMetadata<Kind, Idempotency>): RouteMethod<Options, Result> & ProcedureMember<Options, Result, Kind, Idempotency> {`,
    "    function route<T>(options: Options, decode: ResponseDecoder<T>): Promise<T>;",
    "    function route(options: Options): Promise<Result>;",
    "    function route(options?: Options): Promise<unknown>;",
    "    function route<T>(options?: Options, decode?: ResponseDecoder<T>): Promise<T | unknown> {",
    "      const requestOptions = options ?? {};",
    "      return request(method, path, requestOptions, decode, responseSchemas, responseKind, raw);",
    "    }",
    "    if (kind === \"query\" && metadata) Object.assign(route, { query: makeProcedure<Options, Result, Idempotency, \"query\">(metadata as ProcedureMetadata<\"query\", Idempotency>, responseSchemas, responseKind, raw) });",
    "    if (kind === \"mutation\" && metadata) Object.assign(route, { mutate: makeProcedure<Options, Result, Idempotency, \"mutation\">(metadata as ProcedureMetadata<\"mutation\", Idempotency>, responseSchemas, responseKind, raw) });",
    "    return route as RouteMethod<Options, Result> & ProcedureMember<Options, Result, Kind, Idempotency>;",
    "  }",
    "",
    ...(hasSseRoutes || hasNdjsonRoutes ? [
      "  async function openStreamResponse(",
      "    method: string,",
      "    path: string,",
      "    accept: string,",
      "    options: StreamRequestOptions,",
      "    raw: boolean,",
      "  ): Promise<Response> {",
      "    const url = `${baseUrl}${buildRouteUrl(path, options.params, options.query)}`;",
      '    const customHeaders = typeof config.headers === "function" ? await config.headers() : config.headers;',
      "    const headers: Record<string, string> = {",
      "      accept,",
      '      ...(raw || options.body === undefined ? {} : { "content-type": "application/json" }),',
      "      ...customHeaders,",
      "      ...options.headers,",
      "    };",
      "    if (options.lastEventId !== undefined && !Object.keys(headers).some((k) => k.toLowerCase() === \"last-event-id\")) {",
      "      headers[\"last-event-id\"] = options.lastEventId;",
      "    }",
      "    if (options.cookie && !Object.keys(headers).some((key) => key.toLowerCase() === \"cookie\")) {",
      "      headers[\"cookie\"] = Object.entries(options.cookie).map(([key, value]) => `${key}=${encodeURIComponent(String(value))}`).join(\"; \");",
      "    }",
      "    const interceptors = config.interceptors ?? [];",
      "    const executeChain = (index: number, reqPayload: HttpInterceptorRequest): Promise<Response> => {",
      "      const interceptor = interceptors[index];",
      "      if (interceptor) return interceptor(reqPayload, (nextPayload) => executeChain(index + 1, nextPayload));",
      "      return fetcher(reqPayload.url, {",
      "        method: reqPayload.method,",
      "        headers: reqPayload.headers,",
      "        ...(reqPayload.body === undefined ? {} : { body: raw ? rawBody(reqPayload.body) : JSON.stringify(reqPayload.body) }),",
      "        ...(raw && reqPayload.body instanceof ReadableStream ? { duplex: \"half\" } : {}),",
      "        ...(reqPayload.signal === undefined ? {} : { signal: reqPayload.signal }),",
      "      });",
      "    };",
      "    const response = await executeChain(0, {",
      "      method,",
      "      url,",
      "      headers,",
      "      body: options.body,",
      "      ...(options.signal === undefined ? {} : { signal: options.signal }),",
      "    });",
      "    if (!response.ok) {",
      "      let errMsg = `API stream request failed: ${method} ${path} -> ${response.status}`;",
      "      try {",
      "        const errText = await response.clone().text();",
      "        if (errText) {",
      "          const parsed = JSON.parse(errText) as unknown;",
      "          if (parsed && typeof parsed === \"object\" && typeof (parsed as Record<string, unknown>)[\"message\"] === \"string\") {",
      "            errMsg = (parsed as Record<string, unknown>)[\"message\"] as string;",
      "          }",
      "        }",
      "      } catch {}",
      "      throw new ApiClientError(errMsg, {",
      "        code: \"API_HTTP_ERROR\",",
      "        method,",
      "        path,",
      "        status: response.status,",
      "        requestId: response.headers.get(\"x-request-id\"),",
      "        response,",
      "      });",
      "    }",
      "    return response;",
      "  }",
      "",
      "  function makeStreamProcedure<Options extends StreamRequestOptions, Result = AsyncIterable<unknown>, Idempotency extends IdempotencyMode = \"none\", Kind extends ProcedureKind = ProcedureKind>(",
      "    metadata: ProcedureMetadata<Kind, Idempotency>,",
      "    openStream: (options: StreamRequestOptions) => AsyncGenerator<UnwrapStreamChunk<Result>, void, undefined>,",
      "  ): QueryableProcedure<Options, Result, Idempotency, Kind> {",
      "    const procedure = async (first?: Options | ProcedureExecutionOptions, second?: ProcedureExecutionOptions): Promise<unknown> => {",
      "      try {",
      "        const providedExecution = second !== undefined ? second : (isProcedureExecution(first) ? first : undefined);",
      "        config.procedureExecutionValidator?.(metadata, providedExecution);",
      "        const input = ((providedExecution === first ? undefined : first) ?? {}) as StreamRequestOptions;",
      "        const baseOptions = withProcedureExecution(input as ClientRequestOptions, providedExecution, metadata.idempotency);",
      "        const streamOptions: StreamRequestOptions = {",
      "          ...baseOptions,",
      "          ...(input.lastEventId !== undefined ? { lastEventId: input.lastEventId } : {}),",
      "          ...((providedExecution?.signal ?? input.signal) !== undefined ? { signal: providedExecution?.signal ?? input.signal } : {}),",
      "        };",
      "        return openStream(streamOptions);",
      "      } catch (error) {",
      "        if (config.errorMapper === undefined) throw error;",
      "        throw await config.errorMapper(error);",
      "      }",
      "    };",
      "    return Object.assign(procedure, { __supacloudProcedure: Object.freeze(metadata) }) as QueryableProcedure<Options, Result, Idempotency, Kind>;",
      "  }",
      "",
    ] : []),
    ...(hasSseRoutes ? [
      "  type ClientSseModeSpec =",
      "    | { readonly mode: \"single\"; readonly schema: unknown }",
      "    | { readonly mode: \"discriminated\"; readonly schemas: Readonly<Record<string, unknown>> };",
      "",
      "  async function* createSseAsyncIterable<Chunk>(",
      "    method: string,",
      "    path: string,",
      "    spec: ClientSseModeSpec,",
      "    options: StreamRequestOptions = {},",
      "    raw = false,",
      "  ): AsyncGenerator<Chunk, void, undefined> {",
      "    let response: Response;",
      "    try {",
      "      response = await openStreamResponse(method, path, \"text/event-stream\", options, raw);",
      "    } catch (error) {",
      "      if (config.errorMapper === undefined) throw error;",
      "      throw await config.errorMapper(error);",
      "    }",
      "    if (!response.body) return;",
      "    const reader = response.body.getReader();",
      "    const decoder = new TextDecoder(\"utf-8\");",
      "    let buffer = \"\";",
      "    let carryCr = false;",
      "    const normalizeChunk = (chunkText: string): string => {",
      "      if (!chunkText) return \"\";",
      "      let text = chunkText;",
      "      if (carryCr) {",
      "        carryCr = false;",
      "        if (text.startsWith(\"\\n\")) text = text.slice(1);",
      "      }",
      "      if (text.endsWith(\"\\r\")) {",
      "        carryCr = true;",
      "        text = `${text.slice(0, -1)}\\n`;",
      "      }",
      "      return text.replace(/\\r\\n/g, \"\\n\").replace(/\\r/g, \"\\n\");",
      "    };",
      "    const failStream = async (err: ApiClientError): Promise<never> => {",
      "      if (config.errorMapper === undefined) throw err;",
      "      throw await config.errorMapper(err);",
      "    };",
      "    const parseBlock = async (block: string): Promise<{ emit: true; value: Chunk; done?: false } | { emit: false; done?: boolean }> => {",
      "      if (!block) return { emit: false };",
      "      let eventName = \"\";",
      "      let eventId: string | undefined;",
      "      let retryMs: number | undefined;",
      "      const dataLines: string[] = [];",
      "      for (const line of block.split(\"\\n\")) {",
      "        if (!line || line.startsWith(\":\")) continue;",
      "        const colon = line.indexOf(\":\");",
      "        const field = colon === -1 ? line : line.slice(0, colon);",
      "        let val = colon === -1 ? \"\" : line.slice(colon + 1);",
      "        if (val.startsWith(\" \")) val = val.slice(1);",
      "        if (field === \"event\") eventName = val;",
      "        else if (field === \"data\") dataLines.push(val);",
      "        else if (field === \"id\" && !val.includes(\"\\0\")) eventId = val;",
      "        else if (field === \"retry\" && /^\\d+$/.test(val)) retryMs = Number(val);",
      "      }",
      "      if (dataLines.length === 0) return { emit: false };",
      "      const rawData = dataLines.join(\"\\n\");",
      "      if (rawData === \"[DONE]\") return { emit: false, done: true };",
      "      if (eventName === \"__error\") {",
      "        let errMessage = `SSE stream error on ${method} ${path}`;",
      "        let errStatus = 500;",
      "        try {",
      "          const parsedErr = JSON.parse(rawData) as unknown;",
      "          if (parsedErr && typeof parsedErr === \"object\") {",
      "            const rec = parsedErr as Record<string, unknown>;",
      "            if (typeof rec[\"message\"] === \"string\") errMessage = rec[\"message\"];",
      "            if (typeof rec[\"status\"] === \"number\") errStatus = rec[\"status\"];",
      "          }",
      "        } catch {}",
      "        return failStream(new ApiClientError(errMessage, {",
      "          code: \"API_HTTP_ERROR\",",
      "          method,",
      "          path,",
      "          status: errStatus,",
      "          requestId: response.headers.get(\"x-request-id\"),",
      "          response,",
      "        }));",
      "      }",
      "      let parsed: unknown;",
      "      try { parsed = JSON.parse(rawData); }",
      "      catch {",
      "        return failStream(new ApiClientError(\"SSE frame data is not valid JSON\", {",
      "          code: \"API_RESPONSE_INVALID\", method, path, status: response.status,",
      "          requestId: response.headers.get(\"x-request-id\"), response,",
      "        }));",
      "      }",
      "      if (spec.mode === \"single\") {",
      ...(usesValue ? [
        "        let checked: unknown = parsed;",
        "        if (spec.schema !== undefined) {",
        "          try { checked = decodeResponseSchema(parsed, 200, { \"200\": spec.schema }, { normalize: config.normalize ?? true }); }",
        "          catch {",
        "            return failStream(new ApiClientError(\"SSE frame does not match schema\", {",
        "              code: \"API_RESPONSE_INVALID\", method, path, status: response.status,",
        "              requestId: response.headers.get(\"x-request-id\"), response,",
        "            }));",
        "          }",
        "        }",
        "        return { emit: true, value: checked as Chunk };",
      ] : [
        "        return { emit: true, value: parsed as Chunk };",
      ]),
      "      }",
      "      const effectiveEvent = eventName || \"message\";",
      "      const targetSchema = Object.hasOwn(spec.schemas, effectiveEvent) ? spec.schemas[effectiveEvent] : undefined;",
      "      if (targetSchema === undefined) {",
      "        return failStream(new ApiClientError(`Undeclared SSE event \"${effectiveEvent}\"`, {",
      "          code: \"API_RESPONSE_UNDECLARED\", method, path, status: response.status,",
      "          requestId: response.headers.get(\"x-request-id\"), response,",
      "        }));",
      "      }",
      ...(usesValue ? [
        "      let checkedEventData: unknown = parsed;",
        "      try { checkedEventData = decodeResponseSchema(parsed, 200, { \"200\": targetSchema }, { normalize: config.normalize ?? true }); }",
        "      catch {",
        "        return failStream(new ApiClientError(`SSE event \"${effectiveEvent}\" does not match schema`, {",
        "          code: \"API_RESPONSE_INVALID\", method, path, status: response.status,",
        "          requestId: response.headers.get(\"x-request-id\"), response,",
        "        }));",
        "      }",
      ] : [
        "      const checkedEventData: unknown = parsed;",
      ]),
      "      return {",
      "        emit: true,",
      "        value: {",
      "          event: effectiveEvent,",
      "          data: checkedEventData,",
      "          ...(eventId !== undefined ? { id: eventId } : {}),",
      "          ...(retryMs !== undefined ? { retry: retryMs } : {}),",
      "        } as unknown as Chunk,",
      "      };",
      "    };",
      "    try {",
      "      while (true) {",
      "        const { value, done } = await reader.read();",
      "        if (done) {",
      "          buffer += normalizeChunk(decoder.decode());",
      "          break;",
      "        }",
      "        buffer += normalizeChunk(decoder.decode(value, { stream: true }));",
      "        let boundary = buffer.indexOf(\"\\n\\n\");",
      "        while (boundary !== -1) {",
      "          const rawBlock = buffer.slice(0, boundary);",
      "          buffer = buffer.slice(boundary + 2);",
      "          const parsedBlock = await parseBlock(rawBlock);",
      "          if (parsedBlock.done) return;",
      "          if (parsedBlock.emit) yield parsedBlock.value;",
      "          boundary = buffer.indexOf(\"\\n\\n\");",
      "        }",
      "      }",
      "      if (buffer.trim().length > 0) {",
      "        const parsedTail = await parseBlock(buffer);",
      "        if (parsedTail.done) return;",
      "        if (parsedTail.emit) yield parsedTail.value;",
      "      }",
      "    } finally {",
      "      try { await reader.cancel(); } catch {}",
      "    }",
      "  }",
      "",
      "  function makeSseRoute<Options extends StreamRequestOptions, Result = AsyncIterable<unknown>, Kind extends ProcedureKind = never, Idempotency extends IdempotencyMode = \"none\">(method: string, path: string, spec: ClientSseModeSpec, raw = false, kind?: Kind, _idempotency: Idempotency = \"none\" as Idempotency, metadata?: ProcedureMetadata<Kind, Idempotency>): StreamRouteMethod<Options, Result> & ProcedureMember<Options, Result, Kind, Idempotency> {",
      "    const route = ((options?: Options) => createSseAsyncIterable<UnwrapStreamChunk<Result>>(method, path, spec, options ?? {}, raw)) as StreamRouteMethod<Options, Result>;",
      "    if (kind === \"query\" && metadata) Object.assign(route, { query: makeStreamProcedure<Options, Result, Idempotency, \"query\">(metadata as ProcedureMetadata<\"query\", Idempotency>, (opts) => createSseAsyncIterable<UnwrapStreamChunk<Result>>(method, path, spec, opts, raw)) });",
      "    if (kind === \"mutation\" && metadata) Object.assign(route, { mutate: makeStreamProcedure<Options, Result, Idempotency, \"mutation\">(metadata as ProcedureMetadata<\"mutation\", Idempotency>, (opts) => createSseAsyncIterable<UnwrapStreamChunk<Result>>(method, path, spec, opts, raw)) });",
      "    return route as StreamRouteMethod<Options, Result> & ProcedureMember<Options, Result, Kind, Idempotency>;",
      "  }",
      "",
    ] : []),
    ...(hasNdjsonRoutes ? [
      "  async function* execNdjson<Chunk>(",
      "    method: string,",
      "    path: string,",
      "    itemSchema: unknown,",
      "    options: StreamRequestOptions = {},",
      "    raw = false,",
      "  ): AsyncGenerator<Chunk, void, undefined> {",
      "    let response: Response;",
      "    try {",
      "      response = await openStreamResponse(method, path, \"application/x-ndjson\", options, raw);",
      "    } catch (error) {",
      "      if (config.errorMapper === undefined) throw error;",
      "      throw await config.errorMapper(error);",
      "    }",
      "    if (!response.body) return;",
      "    const reader = response.body.getReader();",
      "    const decoder = new TextDecoder(\"utf-8\");",
      "    let buffer = \"\";",
      "    let carryCr = false;",
      "    const normalizeChunk = (chunkText: string): string => {",
      "      if (!chunkText) return \"\";",
      "      let text = chunkText;",
      "      if (carryCr) {",
      "        carryCr = false;",
      "        if (text.startsWith(\"\\n\")) text = text.slice(1);",
      "      }",
      "      if (text.endsWith(\"\\r\")) {",
      "        carryCr = true;",
      "        text = `${text.slice(0, -1)}\\n`;",
      "      }",
      "      return text.replace(/\\r\\n/g, \"\\n\").replace(/\\r/g, \"\\n\");",
      "    };",
      "    const failStream = async (err: ApiClientError): Promise<never> => {",
      "      if (config.errorMapper === undefined) throw err;",
      "      throw await config.errorMapper(err);",
      "    };",
      "    const parseLine = async (rawLine: string): Promise<{ emit: true; value: Chunk } | { emit: false }> => {",
      "      const trimmed = rawLine.trim();",
      "      if (!trimmed) return { emit: false };",
      "      let parsed: unknown;",
      "      try { parsed = JSON.parse(trimmed); }",
      "      catch {",
      "        return failStream(new ApiClientError(\"NDJSON line is not valid JSON\", {",
      "          code: \"API_RESPONSE_INVALID\", method, path, status: response.status,",
      "          requestId: response.headers.get(\"x-request-id\"), response,",
      "        }));",
      "      }",
      ...(usesValue ? [
        "      if (itemSchema !== undefined) {",
        "        try {",
        "          const checked = decodeResponseSchema(parsed, 200, { \"200\": itemSchema }, { normalize: config.normalize ?? true });",
        "          return { emit: true, value: checked as Chunk };",
        "        } catch {",
        "          return failStream(new ApiClientError(\"NDJSON item does not match schema\", {",
        "            code: \"API_RESPONSE_INVALID\", method, path, status: response.status,",
        "            requestId: response.headers.get(\"x-request-id\"), response,",
        "          }));",
        "        }",
        "      }",
      ] : []),
      "      return { emit: true, value: parsed as Chunk };",
      "    };",
      "    try {",
      "      while (true) {",
      "        const { value, done } = await reader.read();",
      "        if (done) {",
      "          buffer += normalizeChunk(decoder.decode());",
      "          break;",
      "        }",
      "        buffer += normalizeChunk(decoder.decode(value, { stream: true }));",
      "        let nl = buffer.indexOf(\"\\n\");",
      "        while (nl !== -1) {",
      "          const line = buffer.slice(0, nl);",
      "          buffer = buffer.slice(nl + 1);",
      "          const item = await parseLine(line);",
      "          if (item.emit) yield item.value;",
      "          nl = buffer.indexOf(\"\\n\");",
      "        }",
      "      }",
      "      if (buffer.trim().length > 0) {",
      "        const tail = await parseLine(buffer);",
      "        if (tail.emit) yield tail.value;",
      "      }",
      "    } finally {",
      "      try { await reader.cancel(); } catch {}",
      "    }",
      "  }",
      "",
      "  function makeNdjsonRoute<Options extends StreamRequestOptions, Result = AsyncIterable<unknown>, Kind extends ProcedureKind = never, Idempotency extends IdempotencyMode = \"none\">(method: string, path: string, itemSchema: unknown, raw = false, kind?: Kind, _idempotency: Idempotency = \"none\" as Idempotency, metadata?: ProcedureMetadata<Kind, Idempotency>): StreamRouteMethod<Options, Result> & ProcedureMember<Options, Result, Kind, Idempotency> {",
      "    const route = ((options?: Options) => execNdjson<UnwrapStreamChunk<Result>>(method, path, itemSchema, options ?? {}, raw)) as StreamRouteMethod<Options, Result>;",
      "    if (kind === \"query\" && metadata) Object.assign(route, { query: makeStreamProcedure<Options, Result, Idempotency, \"query\">(metadata as ProcedureMetadata<\"query\", Idempotency>, (opts) => execNdjson<UnwrapStreamChunk<Result>>(method, path, itemSchema, opts, raw)) });",
      "    if (kind === \"mutation\" && metadata) Object.assign(route, { mutate: makeStreamProcedure<Options, Result, Idempotency, \"mutation\">(metadata as ProcedureMetadata<\"mutation\", Idempotency>, (opts) => execNdjson<UnwrapStreamChunk<Result>>(method, path, itemSchema, opts, raw)) });",
      "    return route as StreamRouteMethod<Options, Result> & ProcedureMember<Options, Result, Kind, Idempotency>;",
      "  }",
      "",
    ] : []),
    "  const controllers = {",
    ...controllerEntries,
    "  };",
    "  return {",
    "    __supacloudClient: Object.freeze({ hooksVersion: 1 as const }),",
    "    request,",
    "    buildRouteUrl,",
    "    routes: API_ROUTES,",
    "    procedures: API_PROCEDURES,",
    "    procedureClient: {",
    ...procedureEntries,
    "    },",
    "    ...controllers,",
    "  };",
    "}",
    "",
    "export type ApiClient = ReturnType<typeof createApiClient>;",
    "",
    "export function createProcedureClient(client: ApiClient): ApiClient[\"procedureClient\"] {",
    "  return client.procedureClient;",
    "}",
    "",
  ].join("\n");
}

/**
 * Generates a self-contained OpenAPI 3.1 document module.
 *
 * Schema values are imported into the generated module and converted there at
 * runtime. The compiler only knows their static symbol references; it never
 * evaluates application code while compiling.
 */
