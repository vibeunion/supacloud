import { executionTrace, freezeAspectData, invokeAspect, observeExecution } from "@supacloud/app/execution";
import { PendingWorkCapacityError, PendingWorkRegistry, PendingWorkTimeoutError } from "@supacloud/app/pending-work";
import { buildBunNativeDocumentationRoutes, buildBunNativeHealthProbeRoutes } from "./mounts.js";
import { runCompiledEffect, runCompiledEffectSyncOrAsync } from "./effect.js";
import { compileHttpPoliciesFor } from "./http-policy.js";
import { beginHttpRequestTelemetry, createSupaCloudRequestContext, type HttpTelemetryEvent } from "./runtime-core.js";
import {
  ALL_BUN_HTTP_METHODS,
  applyParamTransforms,
  assertNativeRouteSchemaContracts,
  attachCorrelationHeaders,
  BunNativeApplicationError,
  canUseDirectRoute,
  cleanResponseValue,
  comparePatternRouteSpecificity,
  compileNativeRouteStreamFramePlan,
  compileResponseMap,
  compileResponseSerializerMap,
  compileResponseValidator,
  compileValidator,
  composeCommandExecutors,
  createNativeCommandExecutor,
  createRouteAuthContextFactory,
  defaultBunNativeErrorResponse,
  descriptorPipeline,
  EMPTY_STRING_RECORD,
  EMPTY_UNKNOWN_RECORD,
  executeBunNativeJob,
  extractPathname,
  formatSanitizedSseErrorFrame,
  hasAnyOwnKey,
  hasDeclaredBodyContract,
  hasOnlyNamedParamDynamicSegments,
  hasTypeBoxCodec,
  inferHttpSchemaCoercePlan,
  INVALID_BODY_ERROR,
  INVALID_COOKIE_ERROR,
  INVALID_HEADERS_ERROR,
  INVALID_PARAMS_ERROR,
  INVALID_QUERY_ERROR,
  isEmptyBodyJsonSyntaxError,
  isJsonContentTypeHeader,
  isOpaqueRuntimeSchema,
  isPromiseLike,
  isPureZeroCoerceStringParamsSchema,
  isRecord,
  isStreamIterableOutput,
  isTypeBoxSchema,
  joinPaths,
  JSON_CONTENT_TYPE_HEADERS,
  LazyBunNativeHttpContext,
  matchRouteSegments,
  mergeSetHeadersOntoResponse,
  NativeRouteAuthContext,
  once,
  openStreamIterator,
  parseCookies,
  parseHeadersObject,
  parseQueryParams,
  parseRouteSegments,
  readBunNativeParams,
  READONLY_EMPTY_SET_STATE,
  resolveBunServe,
  resolveCompiledCommand,
  resolveResponseSerializer,
  resolveResponseValidator,
  serializeResultToResponse,
  SHARED_STREAM_ENCODER,
  shouldParseRequestBody,
  SSE_CONNECTED_BYTES,
  SSE_KEEPALIVE_BYTES,
  STATIC_200_JSON_INIT,
  STATIC_404_JSON_INIT,
  STATIC_404_NOT_FOUND_BODY,
  STATIC_405_METHOD_NOT_ALLOWED_BODY,
  stringifySetHeaders,
  validateNativeIdempotencyHeader,
  withDefaultContentType,
  type BunNativeAdhocRouteHandler,
  type BunNativeApplication,
  type BunNativeApplicationOptions,
  type BunNativeAspect,
  type BunNativeAspectContext,
  type BunNativeAspectPipeline,
  type BunNativeCommandInvocation,
  type BunNativeCompiledController,
  type BunNativeCompiledJob,
  type BunNativeCompiledModule,
  type BunNativeCompiledRoute,
  type BunNativeControllerInvokerTarget,
  type BunNativeHttpContext,
  type BunNativeRouteRegistrar,
  type BunNativeServeOptions,
  type BunNativeServer,
  type BunServerTimeoutLike,
  type CompiledValueValidator,
  type HttpStringTransformKind,
  type RegisteredNativeRoute,
} from "./bun-native-core.js";

export * from "./bun-native-core.js";

/**
 * Create a zero-Elysia native `Bun.serve({ routes })` application host from
 * `@supacloud/compiler` modules.
 */
export function createBunNativeApplication<RequestContext = unknown>(
  options: BunNativeApplicationOptions<RequestContext> = {},
): BunNativeApplication {
  const pendingWork = new PendingWorkRegistry(
    options.pendingWork?.capacity !== undefined ? { capacity: options.pendingWork.capacity } : {},
  );
  const telemetryObserver = options.telemetry;
  const imported: Record<string, Record<string, unknown>> = {};
  const moduleServices: Array<{ module: BunNativeCompiledModule; services: Record<string, unknown> }> = [];
  const registeredJobs = new Map<
    string,
    { module: BunNativeCompiledModule; services: Record<string, unknown>; job: BunNativeCompiledJob }
  >();

  const exactRoutesByMethod = new Map<string, Map<string, RegisteredNativeRoute>>();
  const patternRoutesByMethod = new Map<string, RegisteredNativeRoute[]>();
  const bunServeRoutes: Record<string, Record<string, (request: Request, server?: BunServerTimeoutLike) => Response | Promise<Response>>> = {};
  const bunServeNonHeadRoutes: Record<string, Record<string, (request: Request, server?: BunServerTimeoutLike) => Response | Promise<Response>>> = {};
  let nextRouteOrder = 0;

  const resolveRequestContext = (
    request: Request,
    httpCtx: BunNativeHttpContext,
    signal: AbortSignal,
  ): unknown | Promise<unknown> =>
    options.requestContext
      ? options.requestContext(request, httpCtx, signal)
      : createSupaCloudRequestContext(request);

  const finalizeWithTelemetry = (
    request: Request,
    routeTemplate: string,
    started: ReturnType<typeof beginHttpRequestTelemetry>,
    response: Response,
  ): Response => {
    const decorated = attachCorrelationHeaders(response, started.requestId, started.trace.traceparent);
    if (telemetryObserver) {
      const event: HttpTelemetryEvent = Object.freeze({
        requestId: started.requestId,
        traceId: started.trace.traceId,
        spanId: started.trace.spanId,
        ...(started.trace.parentSpanId ? { parentSpanId: started.trace.parentSpanId } : {}),
        traceparent: started.trace.traceparent,
        method: request.method,
        route: routeTemplate,
        status: decorated.status,
        durationMs: performance.now() - started.startedAt,
      });
      try {
        const maybeObs = telemetryObserver(event);
        if (isPromiseLike(maybeObs)) {
          void maybeObs.catch(() => {});
        }
      } catch {
        // Telemetry failures never alter a completed HTTP response.
      }
    }
    return decorated;
  };

  const wrapRouteWithTelemetry = (
    routeTemplate: string,
    executeFn: (
      request: Request,
      preExtractedParams?: Readonly<Record<string, string>>,
      server?: BunServerTimeoutLike,
    ) => Response | Promise<Response>,
  ): ((
    request: Request,
    preExtractedParams?: Readonly<Record<string, string>>,
    server?: BunServerTimeoutLike,
  ) => Response | Promise<Response>) => {
    if (!telemetryObserver) return executeFn;
    return (request, preExtractedParams, server) => {
      const started = beginHttpRequestTelemetry(request);
      const outcome = executeFn(request, preExtractedParams, server);
      if (isPromiseLike(outcome)) {
        return outcome.then((resolved) => finalizeWithTelemetry(request, routeTemplate, started, resolved));
      }
      return finalizeWithTelemetry(request, routeTemplate, started, outcome);
    };
  };

  const registerAuxiliaryGetRoute = (
    routePath: string,
    handle: (request: Request) => Response | Promise<Response>,
  ): void => {
    const parsedPath = parseRouteSegments(routePath);
    const safeHandle = (request: Request): Response | Promise<Response> => {
      try {
        const out = handle(request);
        if (isPromiseLike(out)) {
          return out.catch((err: unknown) => mapFailure(err, undefined, request, undefined));
        }
        return out;
      } catch (err) {
        return mapFailure(err, undefined, request, undefined);
      }
    };
    const wrapped = wrapRouteWithTelemetry(routePath, (req) => safeHandle(req));
    const entry: RegisteredNativeRoute = {
      method: "GET",
      path: routePath,
      order: nextRouteOrder++,
      isBunServeNativePath: parsedPath.isBunServeNativePath,
      segments: parsedPath.segments,
      execute: wrapped,
    };
    const methodMap = exactRoutesByMethod.get("GET") ?? new Map<string, RegisteredNativeRoute>();
    methodMap.set(routePath, entry);
    exactRoutesByMethod.set("GET", methodMap);
    if (parsedPath.isBunServeNativePath) {
      const pathHandlers = bunServeRoutes[routePath] ?? {};
      pathHandlers["GET"] = (request: Request) => wrapped(request);
      bunServeRoutes[routePath] = pathHandlers;
    }
  };

  const supportedMethods = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
  const supportedFields = new Set([
    "method", "path", "handler", "body", "params", "query", "headers", "cookie",
    "validators", "decoders", "serializers",
    "response", "responses", "sse", "ndjson", "contract", "schemaKinds", "nativeResponse", "inputFields", "invoker",
    "effectMode", "effect", "directInvoker", "directInvokerFast",
    "directInvokerZeroArg", "directInvokerPositional", "positionalParamsScalarOnly", "executionMode",
    "command", "permission", "auth", "aspects", "aspectPipeline",
    "paramTransforms", "paramDefaults", "queryTransforms", "queryDefaults", "title", "data",
    "idempotency", "input", "result", "request", "parse", "allowDeleteBody",
  ]);

  const governanceExecutor = options.commandGovernance
    ? createNativeCommandExecutor(options.commandGovernance, options.onExecution)
    : undefined;
  const commandExecutor = options.commandExecutor && governanceExecutor
    ? composeCommandExecutors(options.commandExecutor, governanceExecutor)
    : (options.commandExecutor ?? governanceExecutor);

  const mapFailure = (
    error: unknown,
    frameworkCode: string | number | undefined,
    request: Request,
    requestContext: unknown,
  ): Response | Promise<Response> => {
    if (!options.errorMapper) {
      return defaultBunNativeErrorResponse(error, frameworkCode);
    }
    const mapped = options.errorMapper(error, { request, requestContext, frameworkCode });
    if (isPromiseLike(mapped)) {
      return mapped.then((resolved) => resolved ?? defaultBunNativeErrorResponse(error, frameworkCode));
    }
    return mapped ?? defaultBunNativeErrorResponse(error, frameworkCode);
  };

  if (options.documentation) {
    for (const docRoute of buildBunNativeDocumentationRoutes(options.documentation)) {
      registerAuxiliaryGetRoute(docRoute.path, docRoute.handle);
    }
  }
  if (options.healthProbes) {
    for (const probeRoute of buildBunNativeHealthProbeRoutes(options.healthProbes, () => pendingWork.closed)) {
      registerAuxiliaryGetRoute(probeRoute.path, probeRoute.handle);
    }
  }
  if (options.staticRoutes) {
    for (const [rawStaticPath, templateResponse] of Object.entries(options.staticRoutes)) {
      const normalizedStaticPath = rawStaticPath.startsWith("/")
        ? (rawStaticPath.length > 1 ? rawStaticPath.replace(/\/+$/u, "") : "/")
        : `/${rawStaticPath}`;
      const headInit = { status: templateResponse.status, headers: templateResponse.headers };
      registerAuxiliaryGetRoute(normalizedStaticPath, (req) =>
        req.method === "HEAD" ? new Response(null, headInit) : templateResponse.clone());
    }
  }

  for (const compiled of options.modules ?? []) {
    const services = compiled.createServices(options.deps ?? {}, imported);
    imported[compiled.name] = services;
    moduleServices.push({ module: compiled, services });

    for (const job of compiled.jobs ?? []) {
      for (const boundary of ["input", "output"] as const) {
        const schema = job[boundary];
        const kind = job.schemaKinds?.[boundary];
        if (schema !== undefined && hasTypeBoxCodec(schema)) {
          throw new BunNativeApplicationError(
            `Job "${job.name}" declares a runtime codec/transform schema on "${boundary}" unsupported by Bun native host`,
            { code: "JOB_SCHEMA_CODEC_UNSUPPORTED" },
          );
        }
        const requiresStatic =
          options.requireStaticValidators === true
          && kind !== "opaque"
          && (kind === "declared" || (schema !== undefined && !isOpaqueRuntimeSchema(schema)));
        if (requiresStatic && typeof job.validators?.[boundary] !== "function") {
          throw new BunNativeApplicationError(
            `Job "${job.name}" requires a compile-time static validator for "${boundary}"`,
            { code: "JOB_STATIC_VALIDATOR_REQUIRED" },
          );
        }
      }
      registeredJobs.set(job.name, { module: compiled, services, job });
      if (job.className && !registeredJobs.has(job.className)) {
        registeredJobs.set(job.className, { module: compiled, services, job });
      }
    }

    const pendingRoutes = new Map<BunNativeCompiledRoute, { controller: BunNativeCompiledController; path: string }>();
    for (const controller of compiled.controllers) {
      for (const route of controller.routes) {
        if (pendingRoutes.has(route)) {
          throw new BunNativeApplicationError(
            `Duplicate route descriptor in module "${compiled.name}". Recompile the application.`,
            { code: "COMPILED_ROUTE_REGISTRATION_INVALID" },
          );
        }
        const fullPath = joinPaths(controller.path, route.path);
        pendingRoutes.set(route, { controller, path: fullPath });
        const unsupported = Object.keys(route).filter((field) => !supportedFields.has(field));
        if (!supportedMethods.has(route.method) || unsupported.length > 0) {
          throw new BunNativeApplicationError(
            `Unsupported compiled route ${route.method} ${fullPath}`
              + (unsupported.length > 0 ? `: ${unsupported.join(", ")}` : ""),
            { code: "ROUTE_DESCRIPTOR_UNSUPPORTED" },
          );
        }
        if (
          (route.parse !== undefined && route.parse !== "none")
          || (route.parse === "none" && (route.body !== undefined || route.contract?.body !== "domain" || !route.contract.evidence?.trim()))
          || (route.allowDeleteBody !== undefined && (route.allowDeleteBody !== true || route.method !== "DELETE" || !hasDeclaredBodyContract(route)))
        ) {
          throw new BunNativeApplicationError(
            `Invalid compiled body policy on ${route.method} ${fullPath}`,
            { code: "ROUTE_DESCRIPTOR_UNSUPPORTED" },
          );
        }
        if (route.idempotency === "required" && ["GET", "HEAD", "OPTIONS"].includes(route.method)) {
          throw new BunNativeApplicationError(
            `Route ${route.method} ${fullPath} cannot require idempotency`,
            { code: "ROUTE_IDEMPOTENCY_INVALID" },
          );
        }
      }
    }

    if (
      (compiled.controllers.some((controller) => controller.routes.length > 0) || compiled.registerRoutes !== undefined)
      && typeof compiled.registerRoutes !== "function"
    ) {
      throw new BunNativeApplicationError(
        `Module "${compiled.name}" requires a compiler-emitted registerRoutes plan.`,
        { code: "COMPILED_ROUTE_REGISTRATION_REQUIRED" },
      );
    }

    const hasCommands = (compiled.commands ?? []).length > 0
      || compiled.controllers.some((c) => c.routes.some((r) => r.command !== undefined));
    if (hasCommands && !options.commandGovernance && !options.commandExecutor) {
      throw new BunNativeApplicationError(
        `Module "${compiled.name}" has commands but no commandGovernance`,
        { code: "COMMAND_GOVERNANCE_UNCONFIGURED" },
      );
    }

    const modulePipeline = descriptorPipeline(compiled, `module:${compiled.name}`, options.onExecution);

    const registerRoute: BunNativeRouteRegistrar = (controller, route, path) => {
      const expected = pendingRoutes.get(route);
      if (expected?.controller !== controller || expected.path !== path) {
        throw new BunNativeApplicationError(
          `Invalid static route registration in module "${compiled.name}". Recompile the application.`,
          { code: "COMPILED_ROUTE_REGISTRATION_INVALID" },
        );
      }
      pendingRoutes.delete(route);

      const policies = compileHttpPoliciesFor<BunNativeHttpContext>(route, path, options.httpPolicies);
      const mappingPolicies = policies.filter((policy) => typeof policy.mapResponse === "function");
      const responsePolicies = policies.filter((policy) => typeof policy.afterResponse === "function");

      const command = route.command === undefined ? undefined : resolveCompiledCommand(compiled, route.command);
      if (route.command && !command) {
        throw new BunNativeApplicationError(`Command "${route.command}" is not registered`, {
          code: "COMMAND_NOT_REGISTERED",
        });
      }
      if (route.effect?.retry === "explicit" && command && command.idempotency !== "required") {
        throw new BunNativeApplicationError(
          `Effect retry is not allowed for non-idempotent command "${command.name}"`,
          { code: "EFFECT_RETRY_IDEMPOTENCY_REQUIRED" },
        );
      }
      if (route.effect?.dependencies && route.effect.dependencies.length > 0 && !options.effectRuntime) {
        throw new BunNativeApplicationError(
          `Route ${route.method} ${path} declares Effect dependencies without an effectRuntime`,
          { code: "EFFECT_RUNTIME_UNCONFIGURED" },
        );
      }

      const staticParamsDecoder = typeof route.decoders?.params === "function" ? route.decoders.params : undefined;
      const staticQueryDecoder = typeof route.decoders?.query === "function" ? route.decoders.query : undefined;
      const staticHeadersDecoder = typeof route.decoders?.headers === "function" ? route.decoders.headers : undefined;
      const staticCookieDecoder = typeof route.decoders?.cookie === "function" ? route.decoders.cookie : undefined;

      assertNativeRouteSchemaContracts(route, path, options.requireStaticValidators, {
        staticParamsDecoder,
        staticQueryDecoder,
        staticHeadersDecoder,
        staticCookieDecoder,
      });
      const validateBody = compileValidator(route.validators?.body, route.body, route.schemaKinds?.body);
      const validateParams = staticParamsDecoder !== undefined
        ? undefined
        : compileValidator(route.validators?.params, route.params, route.schemaKinds?.params, true);
      const validateQuery = staticQueryDecoder !== undefined
        ? undefined
        : compileValidator(route.validators?.query, route.query, route.schemaKinds?.query, true);
      const validateHeaders = staticHeadersDecoder !== undefined
        ? undefined
        : compileValidator(route.validators?.headers, route.headers, route.schemaKinds?.headers);
      const validateCookie = staticCookieDecoder !== undefined
        ? undefined
        : compileValidator(route.validators?.cookie, route.cookie, route.schemaKinds?.cookie);
      const shouldNormalizeResponse = (options.normalize ?? true) !== false;
      const isTrustedJsonResponse = route.contract?.response === "trusted-json";
      const shouldCleanResponseFallback = shouldNormalizeResponse && !isTrustedJsonResponse;

      const streamFramePlan = compileNativeRouteStreamFramePlan(
        route,
        shouldNormalizeResponse,
        shouldCleanResponseFallback,
      );
      const singleResponseTypeBoxSchema = route.responses === undefined
        && route.schemaKinds?.response !== "opaque"
        && !isOpaqueRuntimeSchema(route.response)
        && isTypeBoxSchema(route.response)
        ? route.response
        : undefined;
      const singleResponseSerializer = route.responses === undefined && typeof route.serializers?.response === "function"
        ? route.serializers.response
        : undefined;
      const validateSingleResponse = route.responses === undefined
        ? compileResponseValidator(route.validators?.response, route.response, route.schemaKinds?.response)
        : undefined;
      const responseMapEntry = compileResponseMap(
        route.responses,
        route.validators?.responses,
      );
      const responseSerializerMapEntry = compileResponseSerializerMap(route.serializers?.responses);
      const resolved200Entry = responseMapEntry !== undefined
        ? resolveResponseValidator(responseMapEntry, 200)
        : undefined;
      const fast200ResponseSerializer = singleResponseSerializer
        ?? (resolved200Entry?.declared ? resolveResponseSerializer(responseSerializerMapEntry, 200) : undefined);
      const fast200ResponseSchema = singleResponseTypeBoxSchema ?? resolved200Entry?.schema;
      const routeEffect = route.effect;

      const inferredParamsCoerce = inferHttpSchemaCoercePlan(route.params);
      const inferredQueryCoerce = inferHttpSchemaCoercePlan(route.query);
      const effectiveParamTransforms: Record<string, HttpStringTransformKind> | undefined =
        inferredParamsCoerce.transforms || route.paramTransforms
          ? { ...(inferredParamsCoerce.transforms ?? {}), ...(route.paramTransforms ?? {}) }
          : undefined;
      const effectiveParamDefaults: Record<string, unknown> | undefined =
        inferredParamsCoerce.defaults || route.paramDefaults
          ? { ...(inferredParamsCoerce.defaults ?? {}), ...(route.paramDefaults ?? {}) }
          : undefined;
      const effectiveQueryTransforms: Record<string, HttpStringTransformKind> | undefined =
        inferredQueryCoerce.transforms || route.queryTransforms
          ? { ...(inferredQueryCoerce.transforms ?? {}), ...(route.queryTransforms ?? {}) }
          : undefined;
      const effectiveQueryDefaults: Record<string, unknown> | undefined =
        inferredQueryCoerce.defaults || route.queryDefaults
          ? { ...(inferredQueryCoerce.defaults ?? {}), ...(route.queryDefaults ?? {}) }
          : undefined;
      const parseBodyEnabled = shouldParseRequestBody(route);
      const parsedPath = parseRouteSegments(path);
      const hasDynamicSegments = parsedPath.segments.some((seg) => seg.kind !== "static");
      const routeRequiresAuthHook =
        options.authorizeRoute !== undefined
        && (route.auth === "authenticated" || route.auth === "permission");
      const buildRouteAuthContext =
        routeRequiresAuthHook && (route.auth === "authenticated" || route.auth === "permission")
          ? createRouteAuthContextFactory(route.method, path, route.auth, route.permission)
          : undefined;
      const needsFastContext =
        routeRequiresAuthHook
        || route.inputFields === undefined
        || route.inputFields.includes("context");

      const hasPendingWorkTracking = options.pendingWork !== undefined;
      const directEligible = canUseDirectRoute(compiled, controller, route)
        && policies.length === 0
        && options.onExecution === undefined;
      const needsQuery = staticQueryDecoder !== undefined
        || validateQuery !== undefined
        || effectiveQueryTransforms !== undefined
        || effectiveQueryDefaults !== undefined
        || route.inputFields === undefined
        || route.inputFields.includes("query");
      const handlerReadsHeaders = route.inputFields === undefined || route.inputFields.includes("headers");
      const needsEagerHeadersObject =
        validateHeaders !== undefined
        || (handlerReadsHeaders && staticHeadersDecoder === undefined);
      const handlerReadsCookie = route.inputFields === undefined || route.inputFields.includes("cookie");
      const needsEagerCookieObject =
        validateCookie !== undefined
        || (handlerReadsCookie && staticCookieDecoder === undefined);

      const rawDirectController: unknown = services[controller.serviceKey];
      const directController: Record<string, unknown> | undefined =
        directEligible && isRecord(rawDirectController) ? rawDirectController : undefined;
      const directMethod: unknown = directController?.[route.handler];
      const fastInvoker = route.directInvokerFast;
      const zeroArgInvoker = route.directInvokerZeroArg;
      const positionalInvoker = route.directInvokerPositional;

      const routePipeline = descriptorPipeline(route, "route", options.onExecution);
      const emptyDescriptor: { aspects?: BunNativeAspect[]; aspectPipeline?: BunNativeAspectPipeline } = {};
      const commandPipeline = route.command
        ? descriptorPipeline(command ?? emptyDescriptor, "command", options.onExecution)
        : undefined;
      const routeHasAspects = compiled.aspectPipeline !== undefined
        || (compiled.aspects?.length ?? 0) > 0
        || route.aspectPipeline !== undefined
        || (route.aspects?.length ?? 0) > 0
        || command?.aspectPipeline !== undefined
        || (command?.aspects?.length ?? 0) > 0;

      const checkResponseOutput = (
        output: unknown,
        set: { status?: number; headers: Record<string, string | number | string[]> },
        request: Request,
      ): unknown | Response | Promise<unknown | Response> => {
        if (output instanceof Response) {
          if (responseMapEntry !== undefined) {
            const resolved = resolveResponseValidator(responseMapEntry, output.status);
            const transport = route.contract?.response;
            const exemptTransport = (transport === "binary" || transport === "stream") && output.status >= 200 && output.status < 300;
            if (!resolved.declared && !exemptTransport) {
              throw new BunNativeApplicationError("Response validation failed", {
                status: 500,
                code: "RESPONSE_CONTRACT_UNDECLARED",
              });
            }
          }
          if (request.method === "HEAD" && output.body !== null) {
            return new Response(null, { status: output.status, headers: output.headers });
          }
          return mergeSetHeadersOntoResponse(output, set.headers);
        }

        const status = set.status ?? 200;
        const isNullBodyStatus = status === 204 || status === 205 || status === 304;

        if (responseMapEntry !== undefined) {
          const resolved = resolveResponseValidator(responseMapEntry, status);
          const transport = route.contract?.response;
          const exemptTransport = (transport === "binary" || transport === "stream") && status >= 200 && status < 300;
          if (!resolved.declared && !exemptTransport) {
            throw new BunNativeApplicationError("Response validation failed", {
              status: 500,
              code: "RESPONSE_CONTRACT_UNDECLARED",
            });
          }
          const fastMapSerializer = !isNullBodyStatus && output !== undefined
            ? resolveResponseSerializer(responseSerializerMapEntry, status)
            : undefined;
          if (fastMapSerializer !== undefined) {
            let jsonBody = fastMapSerializer(output, shouldNormalizeResponse);
            if (jsonBody === undefined && shouldCleanResponseFallback && resolved.schema !== undefined) {
              jsonBody = fastMapSerializer(cleanResponseValue(resolved.schema, output), shouldNormalizeResponse);
            }
            if (jsonBody === undefined) {
              throw new BunNativeApplicationError("Response validation failed", {
                status: 500,
                code: "RESPONSE_VALIDATION_ERROR",
              });
            }
            const hasCustomHeaders = hasAnyOwnKey(set.headers);
            const headers = hasCustomHeaders
              ? withDefaultContentType(set.headers, "application/json")
              : JSON_CONTENT_TYPE_HEADERS;
            return new Response(request.method === "HEAD" ? null : jsonBody, { status, headers });
          }
          if (resolved.validator) {
            const candidate = shouldCleanResponseFallback && resolved.schema !== undefined
              ? cleanResponseValue(resolved.schema, output)
              : output;
            const ok = resolved.validator(candidate);
            if (isPromiseLike(ok)) {
              return ok.then((passed) => {
                if (!passed) {
                  throw new BunNativeApplicationError("Response validation failed", {
                    status: 500,
                    code: "RESPONSE_VALIDATION_ERROR",
                  });
                }
                return candidate;
              });
            }
            if (!ok) {
              throw new BunNativeApplicationError("Response validation failed", {
                status: 500,
                code: "RESPONSE_VALIDATION_ERROR",
              });
            }
            return candidate;
          }
          return output;
        }

        if (singleResponseSerializer !== undefined && !isNullBodyStatus && output !== undefined) {
          let jsonBody = singleResponseSerializer(output, shouldNormalizeResponse);
          if (jsonBody === undefined && shouldCleanResponseFallback && singleResponseTypeBoxSchema !== undefined) {
            jsonBody = singleResponseSerializer(cleanResponseValue(singleResponseTypeBoxSchema, output), shouldNormalizeResponse);
          }
          if (jsonBody === undefined) {
            throw new BunNativeApplicationError("Response validation failed", {
              status: 500,
              code: "RESPONSE_VALIDATION_ERROR",
            });
          }
          const hasCustomHeaders = hasAnyOwnKey(set.headers);
          const headers = hasCustomHeaders
            ? withDefaultContentType(set.headers, "application/json")
            : JSON_CONTENT_TYPE_HEADERS;
          return new Response(request.method === "HEAD" ? null : jsonBody, { status, headers });
        }

        if (validateSingleResponse) {
          const candidate = shouldCleanResponseFallback && singleResponseTypeBoxSchema !== undefined
            ? cleanResponseValue(singleResponseTypeBoxSchema, output)
            : output;
          const ok = validateSingleResponse(candidate);
          if (isPromiseLike(ok)) {
            return ok.then((passed) => {
              if (!passed) {
                throw new BunNativeApplicationError("Response validation failed", {
                  status: 500,
                  code: "RESPONSE_VALIDATION_ERROR",
                });
              }
              return candidate;
            });
          }
          if (!ok) {
            throw new BunNativeApplicationError("Response validation failed", {
              status: 500,
              code: "RESPONSE_VALIDATION_ERROR",
            });
          }
          return candidate;
        }

        return output;
      };

      const validateAndSerializeOutput = (
        output: unknown,
        set: { status?: number; headers: Record<string, string | number | string[]> },
        request: Request,
        requestContext: unknown,
      ): Response | Promise<Response> => {
        try {
          const checked = checkResponseOutput(output, set, request);
          if (isPromiseLike(checked)) {
            return checked.then(
              (resolved) => resolved instanceof Response ? resolved : serializeResultToResponse(resolved, set, request.method),
              (err: unknown) => mapFailure(err, undefined, request, requestContext),
            );
          }
          return checked instanceof Response ? checked : serializeResultToResponse(checked, set, request.method);
        } catch (err) {
          return mapFailure(err, undefined, request, requestContext);
        }
      };

      const hasUncheckedResponse =
        responseMapEntry === undefined
        && fast200ResponseSerializer === undefined
        && validateSingleResponse === undefined;

      const serializeUncheckedContextFreeOutput = (
        output: unknown,
        request: Request,
      ): Response => {
        if (
          output !== null
          && typeof output === "object"
          && (output.constructor === Object || Array.isArray(output))
        ) {
          return request.method === "HEAD"
            ? new Response(null, STATIC_200_JSON_INIT)
            : Response.json(output);
        }
        if (output instanceof Response) {
          return request.method === "HEAD" && output.body !== null
            ? new Response(null, { status: output.status, headers: output.headers })
            : output;
        }
        return serializeResultToResponse(output, READONLY_EMPTY_SET_STATE, request.method);
      };

      const serializeUncheckedContextFreeOutputNonHead = (
        output: unknown,
      ): Response => {
        if (
          output !== null
          && typeof output === "object"
          && (output.constructor === Object || Array.isArray(output))
        ) {
          return Response.json(output);
        }
        if (output instanceof Response) {
          return output;
        }
        return serializeResultToResponse(output, READONLY_EMPTY_SET_STATE, "GET");
      };

      const serializeCheckedContextFreeOutput = (
        output: unknown,
        request: Request,
        requestContext?: unknown,
      ): Response | Promise<Response> => {
        if (output instanceof Response) {
          if (responseMapEntry !== undefined) {
            const resolved = resolveResponseValidator(responseMapEntry, output.status);
            const transport = route.contract?.response;
            const exemptTransport = (transport === "binary" || transport === "stream") && output.status >= 200 && output.status < 300;
            if (!resolved.declared && !exemptTransport) {
              return mapFailure(new BunNativeApplicationError("Response validation failed", {
                status: 500,
                code: "RESPONSE_CONTRACT_UNDECLARED",
              }), undefined, request, requestContext);
            }
          }
          return request.method === "HEAD" && output.body !== null
            ? new Response(null, { status: output.status, headers: output.headers })
            : output;
        }
        if (fast200ResponseSerializer !== undefined && output !== undefined) {
          let jsonBody = fast200ResponseSerializer(output, shouldNormalizeResponse);
          if (jsonBody === undefined && shouldCleanResponseFallback && fast200ResponseSchema !== undefined) {
            jsonBody = fast200ResponseSerializer(cleanResponseValue(fast200ResponseSchema, output), shouldNormalizeResponse);
          }
          if (jsonBody === undefined) {
            return mapFailure(new BunNativeApplicationError("Response validation failed", {
              status: 500,
              code: "RESPONSE_VALIDATION_ERROR",
            }), undefined, request, requestContext);
          }
          return new Response(request.method === "HEAD" ? null : jsonBody, STATIC_200_JSON_INIT);
        }
        return validateAndSerializeOutput(output, READONLY_EMPTY_SET_STATE, request, requestContext);
      };

      const serializeCheckedContextFreeOutputNonHead = (
        output: unknown,
        request: Request,
        requestContext?: unknown,
      ): Response | Promise<Response> => {
        if (output instanceof Response) {
          if (responseMapEntry !== undefined) {
            const resolved = resolveResponseValidator(responseMapEntry, output.status);
            const transport = route.contract?.response;
            const exemptTransport = (transport === "binary" || transport === "stream") && output.status >= 200 && output.status < 300;
            if (!resolved.declared && !exemptTransport) {
              return mapFailure(new BunNativeApplicationError("Response validation failed", {
                status: 500,
                code: "RESPONSE_CONTRACT_UNDECLARED",
              }), undefined, request, requestContext);
            }
          }
          return output;
        }
        if (fast200ResponseSerializer !== undefined && output !== undefined) {
          let jsonBody = fast200ResponseSerializer(output, shouldNormalizeResponse);
          if (jsonBody === undefined && shouldCleanResponseFallback && fast200ResponseSchema !== undefined) {
            jsonBody = fast200ResponseSerializer(cleanResponseValue(fast200ResponseSchema, output), shouldNormalizeResponse);
          }
          if (jsonBody === undefined) {
            return mapFailure(new BunNativeApplicationError("Response validation failed", {
              status: 500,
              code: "RESPONSE_VALIDATION_ERROR",
            }), undefined, request, requestContext);
          }
          return new Response(jsonBody, STATIC_200_JSON_INIT);
        }
        return validateAndSerializeOutput(output, READONLY_EMPTY_SET_STATE, request, requestContext);
      };

      const buildFinishContextFreeDirectOutput = (
        guaranteedNonHead: boolean,
      ): ((rawOutput: unknown, request: Request, requestContext?: unknown) => Response | Promise<Response>) => {
        const serializeSingle: (
          output: unknown,
          request: Request,
          requestContext?: unknown,
        ) => Response | Promise<Response> = hasUncheckedResponse
          ? (guaranteedNonHead ? serializeUncheckedContextFreeOutputNonHead : serializeUncheckedContextFreeOutput)
          : (guaranteedNonHead ? serializeCheckedContextFreeOutputNonHead : serializeCheckedContextFreeOutput);
        if (routeEffect === undefined) return serializeSingle;
        return (rawOutput: unknown, request: Request, requestContext?: unknown): Response | Promise<Response> => {
          try {
            const evaluated = runCompiledEffectSyncOrAsync(rawOutput, routeEffect, options.effectRuntime);
            if (isPromiseLike(evaluated)) {
              return evaluated.then(
                (resolved) => serializeSingle(resolved, request, requestContext),
                (error: unknown) => mapFailure(error, undefined, request, requestContext),
              );
            }
            return serializeSingle(evaluated, request, requestContext);
          } catch (error) {
            return mapFailure(error, undefined, request, requestContext);
          }
        };
      };

      const finishContextFreeDirectOutput = buildFinishContextFreeDirectOutput(false);
      const finishContextFreeDirectOutputNonHead = buildFinishContextFreeDirectOutput(true);

      const finishStatefulDirectOutput = (
        rawOutput: unknown,
        set: { status?: number; headers: Record<string, string | number | string[]> },
        request: Request,
        requestContext: unknown,
      ): Response | Promise<Response> => {
        if (routeEffect === undefined) {
          return validateAndSerializeOutput(rawOutput, set, request, requestContext);
        }
        try {
          const evaluated = runCompiledEffectSyncOrAsync(rawOutput, routeEffect, options.effectRuntime);
          if (isPromiseLike(evaluated)) {
            return evaluated.then(
              (resolved) => validateAndSerializeOutput(resolved, set, request, requestContext),
              (error: unknown) => mapFailure(error, undefined, request, requestContext),
            );
          }
          return validateAndSerializeOutput(evaluated, set, request, requestContext);
        } catch (error) {
          return mapFailure(error, undefined, request, requestContext);
        }
      };

      const dispatchFastHandler = (
        request: Request,
        invokerCtx: unknown,
        set: { status?: number; headers: Record<string, string | number | string[]> },
        requestContext: unknown,
      ): Response | Promise<Response> => {
        try {
          const rawResult = directController && typeof directMethod === "function" && fastInvoker
            ? fastInvoker(directController, directMethod as (...args: unknown[]) => unknown, invokerCtx)
            : route.directInvoker!(services[controller.serviceKey] as BunNativeControllerInvokerTarget, invokerCtx);
          if (isPromiseLike(rawResult)) {
            return rawResult.then(
              (resolved) => finishStatefulDirectOutput(resolved, set, request, requestContext),
              (error: unknown) => mapFailure(error, undefined, request, requestContext),
            );
          }
          return finishStatefulDirectOutput(rawResult, set, request, requestContext);
        } catch (error) {
          return mapFailure(error, undefined, request, requestContext);
        }
      };

      const dispatchPositionalFastHandler = (
        request: Request,
        params: Record<string, unknown>,
        query: Record<string, unknown>,
        handlerHeaders: Record<string, unknown>,
        handlerCookie: Record<string, unknown>,
        body: unknown,
      ): Response | Promise<Response> => {
        try {
          const rawResult = zeroArgInvoker !== undefined
            ? zeroArgInvoker(directController!, directMethod as () => unknown)
            : positionalInvoker!(
                directController!,
                directMethod as (...args: unknown[]) => unknown,
                params,
                query,
                handlerHeaders,
                handlerCookie,
                body,
              );
          if (isPromiseLike(rawResult)) {
            return rawResult.then(
              (resolved) => finishContextFreeDirectOutput(resolved, request),
              (error: unknown) => mapFailure(error, undefined, request, undefined),
            );
          }
          return finishContextFreeDirectOutput(rawResult, request);
        } catch (error) {
          return mapFailure(error, undefined, request, undefined);
        }
      };
      const canUsePositionalFastDispatch =
        !needsFastContext
        && directController !== undefined
        && typeof directMethod === "function"
        && (zeroArgInvoker !== undefined || positionalInvoker !== undefined);

      const executeFastSyncOrAsync = (
        request: Request,
        params: Record<string, unknown>,
        query: Record<string, unknown>,
        body: unknown,
        preparsedHeaders: Record<string, string> | undefined,
        preparsedCookie: Record<string, string> | undefined,
        handlerHeaders: Record<string, unknown>,
        handlerCookie: Record<string, unknown>,
      ): Response | Promise<Response> => {
        if (validateParams && !validateParams(params)) {
          return mapFailure(new Error("Invalid path parameters"), "VALIDATION", request, undefined);
        }
        if (validateQuery && !validateQuery(query)) {
          return mapFailure(new Error("Invalid query parameters"), "VALIDATION", request, undefined);
        }
        if (validateHeaders && !validateHeaders(preparsedHeaders ?? EMPTY_STRING_RECORD)) {
          return mapFailure(new Error("Invalid request headers"), "VALIDATION", request, undefined);
        }
        if (validateCookie && !validateCookie(preparsedCookie ?? EMPTY_STRING_RECORD)) {
          return mapFailure(new Error("Invalid request cookies"), "VALIDATION", request, undefined);
        }
        if (validateBody && !validateBody(body)) {
          return mapFailure(new Error("Invalid request body"), "VALIDATION", request, undefined);
        }
        if (route.idempotency === "required") {
          const idemError = validateNativeIdempotencyHeader(request);
          if (idemError) return mapFailure(idemError, undefined, request, undefined);
        }

        if (canUsePositionalFastDispatch) {
          return dispatchPositionalFastHandler(request, params, query, handlerHeaders, handlerCookie, body);
        }

        const set: { status?: number; headers: Record<string, string | number | string[]> } = { headers: {} };
        if (!needsFastContext) {
          const invokerCtx = staticHeadersDecoder === undefined && staticCookieDecoder === undefined
            ? new LazyBunNativeHttpContext(request, params, query, body, set, preparsedHeaders, preparsedCookie)
            : { request, params, query, body, headers: handlerHeaders, cookie: handlerCookie, set };
          return dispatchFastHandler(request, invokerCtx, set, undefined);
        }

        const baseCtx: BunNativeHttpContext = new LazyBunNativeHttpContext(
          request,
          params,
          query,
          body,
          set,
          preparsedHeaders,
          preparsedCookie,
        );
        const afterContextResolved = (resolvedReqCtx: unknown): Response | Promise<Response> => {
          const invokerCtx = staticHeadersDecoder === undefined && staticCookieDecoder === undefined
            ? new LazyBunNativeHttpContext(
                request,
                params,
                query,
                body,
                set,
                preparsedHeaders,
                preparsedCookie,
                resolvedReqCtx,
              )
            : {
                request,
                params,
                query,
                body,
                headers: staticHeadersDecoder !== undefined ? handlerHeaders : baseCtx.headers,
                cookie: staticCookieDecoder !== undefined ? handlerCookie : baseCtx.cookie,
                context: resolvedReqCtx,
                set,
              };
          if (buildRouteAuthContext !== undefined && options.authorizeRoute) {
            try {
              const authOutcome = options.authorizeRoute(buildRouteAuthContext(request, resolvedReqCtx));
              if (isPromiseLike(authOutcome)) {
                return authOutcome.then(
                  () => dispatchFastHandler(request, invokerCtx, set, resolvedReqCtx),
                  (authErr: unknown) => mapFailure(authErr, undefined, request, resolvedReqCtx),
                );
              }
            } catch (authErr) {
              return mapFailure(authErr, undefined, request, resolvedReqCtx);
            }
          }
          return dispatchFastHandler(request, invokerCtx, set, resolvedReqCtx);
        };

        try {
          const fastSignal = hasPendingWorkTracking
            ? AbortSignal.any([request.signal, pendingWork.signal])
            : request.signal;
          const maybeReqCtx = resolveRequestContext(request, baseCtx, fastSignal);
          if (isPromiseLike(maybeReqCtx)) {
            return maybeReqCtx.then(
              (resolved) => afterContextResolved(resolved),
              (ctxErr: unknown) => mapFailure(ctxErr, undefined, request, undefined),
            );
          }
          return afterContextResolved(maybeReqCtx);
        } catch (ctxErr) {
          return mapFailure(ctxErr, undefined, request, undefined);
        }
      };

      const executeFastRoute = (
        request: Request,
        params: Record<string, unknown>,
        query: Record<string, unknown>,
        body: unknown,
        preparsedHeaders: Record<string, string> | undefined,
        preparsedCookie: Record<string, string> | undefined,
        handlerHeaders: Record<string, unknown>,
        handlerCookie: Record<string, unknown>,
      ): Response | Promise<Response> => {
        if (!hasPendingWorkTracking) {
          return executeFastSyncOrAsync(request, params, query, body, preparsedHeaders, preparsedCookie, handlerHeaders, handlerCookie);
        }
        if (pendingWork.closed) {
          return mapFailure(
            new BunNativeApplicationError("Application is stopping", {
              status: 503,
              code: "APPLICATION_STOPPING",
            }),
            "APPLICATION_STOPPING",
            request,
            undefined,
          );
        }
        let completeWork: () => void;
        try {
          completeWork = pendingWork.add({ name: "http.request", kind: "request" });
        } catch (error) {
          if (error instanceof PendingWorkCapacityError) {
            return mapFailure(
              new BunNativeApplicationError("Application work capacity exceeded", {
                status: 503,
                code: error.code,
              }),
              error.code,
              request,
              undefined,
            );
          }
          throw error;
        }
        try {
          const outcome = executeFastSyncOrAsync(request, params, query, body, preparsedHeaders, preparsedCookie, handlerHeaders, handlerCookie);
          if (isPromiseLike(outcome)) {
            return outcome.finally(completeWork);
          }
          completeWork();
          return outcome;
        } catch (error) {
          completeWork();
          throw error;
        }
      };

      const runResponseAfterPolicies = async (
        httpCtx: BunNativeHttpContext,
        requestContext: unknown,
        finalResponse: Response,
      ): Promise<void> => {
        for (const policy of responsePolicies) {
          await policy.afterResponse!({
            http: httpCtx,
            requestContext,
            response: finalResponse,
          });
        }
      };

      const executeGovernedPipeline = async (
        request: Request,
        params: Record<string, unknown>,
        query: Record<string, unknown>,
        body: unknown,
        preparsedHeaders: Record<string, string> | undefined,
        preparsedCookie: Record<string, string> | undefined,
        handlerHeaders: Record<string, unknown>,
        handlerCookie: Record<string, unknown>,
        server?: BunServerTimeoutLike,
      ): Promise<Response> => {
        if (pendingWork.closed) {
          return mapFailure(
            new BunNativeApplicationError("Application is stopping", {
              status: 503,
              code: "APPLICATION_STOPPING",
            }),
            "APPLICATION_STOPPING",
            request,
            undefined,
          );
        }
        let completeWork: (() => void) | undefined;
        if (options.pendingWork !== undefined) {
          try {
            completeWork = pendingWork.add({ name: "http.request", kind: "request" });
          } catch (error) {
            if (error instanceof PendingWorkCapacityError) {
              return mapFailure(
                new BunNativeApplicationError("Application work capacity exceeded", {
                  status: 503,
                  code: error.code,
                }),
                error.code,
                request,
                undefined,
              );
            }
            throw error;
          }
        }

        let requestContext: unknown;
        let requestScope: Record<string, unknown> | undefined;
        let streamOwnsLifecycle = false;
        const set: { status?: number; headers: Record<string, string | number | string[]> } = { headers: {} };
        const httpCtx: BunNativeHttpContext = new LazyBunNativeHttpContext(
          request,
          params,
          query,
          body,
          set,
          preparsedHeaders,
          preparsedCookie,
        );

        try {
          if (validateParams && !validateParams(params)) {
            return await mapFailure(new Error("Invalid path parameters"), "VALIDATION", request, undefined);
          }
          if (validateQuery && !validateQuery(query)) {
            return await mapFailure(new Error("Invalid query parameters"), "VALIDATION", request, undefined);
          }
          if (validateHeaders && !validateHeaders(preparsedHeaders ?? EMPTY_STRING_RECORD)) {
            return await mapFailure(new Error("Invalid request headers"), "VALIDATION", request, undefined);
          }
          if (validateCookie && !validateCookie(preparsedCookie ?? EMPTY_STRING_RECORD)) {
            return await mapFailure(new Error("Invalid request cookies"), "VALIDATION", request, undefined);
          }
          if (validateBody && !validateBody(body)) {
            return await mapFailure(new Error("Invalid request body"), "VALIDATION", request, undefined);
          }

          const signal = options.pendingWork !== undefined
            ? AbortSignal.any([request.signal, pendingWork.signal])
            : request.signal;
          requestContext = await resolveRequestContext(request, httpCtx, signal);

          if (policies.length > 0) {
            for (const policy of policies) {
              const policyResult = await policy({ http: httpCtx, requestContext });
              if (policyResult instanceof Response) {
                const shortCircuited = mergeSetHeadersOntoResponse(policyResult, set.headers);
                if (responsePolicies.length > 0) {
                  await runResponseAfterPolicies(httpCtx, requestContext, shortCircuited);
                }
                return shortCircuited;
              }
              if (policyResult !== undefined) {
                throw new Error("HTTP policies must return Response or undefined");
              }
            }
          }

          if (buildRouteAuthContext !== undefined && options.authorizeRoute) {
            await options.authorizeRoute(buildRouteAuthContext(request, requestContext));
          }

          if (route.idempotency === "required") {
            const idemErr = validateNativeIdempotencyHeader(request);
            if (idemErr) throw idemErr;
          }

          if (compiled.createRequestScope) {
            requestScope = await compiled.createRequestScope(services, requestContext, imported);
          }

          const source = controller.scope === "request" ? requestScope : services;
          const instance = source?.[controller.serviceKey];
          const input = route.inputFields === undefined
            ? {
                body: route.parse === "none" ? undefined : body,
                params,
                query,
                headers: handlerHeaders,
                cookie: handlerCookie,
                context: requestContext,
                request,
                ...(requestScope ? { scope: requestScope } : {}),
                requestContext,
              }
            : {
                body: route.parse === "none" ? undefined : body,
                params,
                query,
                ...(route.inputFields.includes("headers") ? { headers: handlerHeaders } : {}),
                ...(route.inputFields.includes("cookie") ? { cookie: handlerCookie } : {}),
                ...(route.inputFields.includes("context") ? { context: requestContext } : {}),
              };

          const handlerCall = () => {
            if (route.invoker) return route.invoker(instance as BunNativeControllerInvokerTarget, input);
            if (!isRecord(instance)) throw new TypeError("Route controller is not an object");
            const method = instance[route.handler];
            if (typeof method !== "function") throw new TypeError(`Route handler ${route.handler} is not callable`);
            return method.call(instance, input);
          };

          const invokeHandler = async () =>
            runCompiledEffect(await handlerCall(), route.effect, options.effectRuntime);

          const invoke = once(() =>
            route.command && options.commandGovernance
              ? invokeHandler()
              : options.onExecution
                ? observeExecution(options.onExecution, {
                    kind: route.command ? "command" : "route",
                    operation: route.command ?? `${route.method} ${path}`,
                    stage: "handler",
                    ...executionTrace(requestContext),
                  }, invokeHandler)
                : invokeHandler());

          const routeContext: BunNativeAspectContext = {
            kind: "route",
            name: `${route.method} ${path}`,
            input,
            request,
            requestContext,
            ...(requestScope ? { scope: requestScope } : {}),
            services,
            metadata: route,
          };
          const commandContext: BunNativeAspectContext = route.command === undefined
            ? routeContext
            : {
                kind: "command",
                name: command?.name ?? route.command,
                input,
                request,
                requestContext,
                ...(requestScope ? { scope: requestScope } : {}),
                services,
                metadata: command ?? route,
              };

          const invokeRoute = () =>
            route.command && routeHasAspects
              ? invokeAspect(
                  commandContext,
                  (_ctx, next) =>
                    modulePipeline(
                      commandContext,
                      () => routePipeline(routeContext, () => commandPipeline!(commandContext, next)),
                    ),
                  invoke,
                  options.freezeAspectResults === true
                    ? (result: unknown) => {
                        if (!(result instanceof Response)) freezeAspectData(result);
                      }
                    : () => {},
                )
              : modulePipeline(
                  route.command ? commandContext : routeContext,
                  once(() =>
                    routePipeline(
                      routeContext,
                      once(() =>
                        route.command
                          ? commandPipeline!(commandContext, once(invoke))
                          : invoke()),
                    )),
                );

          const executeCommandOrRoute = () => {
            if (!route.command) return invokeRoute();
            if (!command) {
              throw new BunNativeApplicationError(`Command "${route.command}" is not registered`, {
                code: "COMMAND_NOT_REGISTERED",
              });
            }
            if (!commandExecutor) {
              throw new BunNativeApplicationError(`Command "${command.name}" has no executor`, {
                status: 501,
                code: "COMMAND_EXECUTOR_UNAVAILABLE",
              });
            }
            const invocation: BunNativeCommandInvocation = {
              command,
              input,
              request,
              requestContext,
              ...(requestScope ? { scope: requestScope } : {}),
              services,
            };
            return observeExecution(options.onExecution, {
              kind: "command",
              operation: command.name,
              stage: "commandExecutor",
              ...executionTrace(requestContext),
            }, () => commandExecutor(invocation, once(invokeRoute)));
          };

          const output = await executeCommandOrRoute();

          let finalResponse: Response;
          if (streamFramePlan !== undefined && isStreamIterableOutput(output)) {
            const isSse = streamFramePlan.kind === "sse";
            const defaultStreamContentType = isSse
              ? "text/event-stream; charset=utf-8"
              : "application/x-ndjson; charset=utf-8";
            const customSetHeaders = stringifySetHeaders(set.headers);
            const hasExplicitContentType = Object.keys(customSetHeaders).some((k) => k.toLowerCase() === "content-type");
            const streamHeaders: Record<string, string> = {
              ...(hasExplicitContentType ? {} : { "content-type": defaultStreamContentType }),
              "cache-control": "no-cache",
              ...(isSse ? { connection: "keep-alive" } : {}),
              "x-accel-buffering": "no",
              ...customSetHeaders,
            };
            const streamStatus = set.status ?? 200;
            const iterator = openStreamIterator(output);
            if (request.method === "HEAD") {
              try {
                await iterator.return?.();
              } catch {}
              finalResponse = new Response(null, { status: streamStatus, headers: streamHeaders });
            } else {
              server?.timeout?.(request, 0);
              streamOwnsLifecycle = true;
              const capturedScope = requestScope;
              let capturedCompleteWork = completeWork;
              const heartbeatMs = options.sseHeartbeatMs ?? 15_000;
              let streamClosed = false;
              let cleanupPromise: Promise<void> | undefined;
              let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
              const onAbort = () => {
                void cleanupStream(true);
              };
              const cleanupStream = (closeIterator: boolean): Promise<void> => {
                if (cleanupPromise) return cleanupPromise;
                streamClosed = true;
                if (heartbeatTimer !== undefined) {
                  clearInterval(heartbeatTimer);
                  heartbeatTimer = undefined;
                }
                signal.removeEventListener("abort", onAbort);
                cleanupPromise = (async () => {
                  if (closeIterator && typeof iterator.return === "function") {
                    try {
                      await iterator.return();
                    } catch {}
                  }
                  if (capturedScope && compiled.destroyRequestScope) {
                    try {
                      await compiled.destroyRequestScope(capturedScope);
                    } catch (cleanupError) {
                      console.error(`supacloud: request scope cleanup failed for "${compiled.name}"`, cleanupError);
                    }
                  }
                  capturedCompleteWork?.();
                  capturedCompleteWork = undefined;
                })();
                return cleanupPromise;
              };
              const readable = new ReadableStream<Uint8Array>({
                start(controller) {
                  if (signal.aborted) {
                    void cleanupStream(true);
                    try {
                      controller.close();
                    } catch {}
                    return;
                  }
                  signal.addEventListener("abort", onAbort, { once: true });
                  if (isSse) {
                    controller.enqueue(SSE_CONNECTED_BYTES);
                    if (heartbeatMs > 0) {
                      heartbeatTimer = setInterval(() => {
                        if (streamClosed) return;
                        try {
                          controller.enqueue(SSE_KEEPALIVE_BYTES);
                        } catch {
                          void cleanupStream(true);
                        }
                      }, heartbeatMs);
                      (heartbeatTimer as unknown as { unref?: () => void }).unref?.();
                    }
                  }
                },
                async pull(controller) {
                  if (streamClosed) return;
                  try {
                    const step = await iterator.next();
                    if (streamClosed) return;
                    if (step.done) {
                      await cleanupStream(false);
                      try {
                        controller.close();
                      } catch {}
                      return;
                    }
                    const frameText = await streamFramePlan.encodeFrame(step.value);
                    if (streamClosed) return;
                    controller.enqueue(SHARED_STREAM_ENCODER.encode(frameText));
                  } catch (streamError) {
                    if (streamClosed) return;
                    if (isSse) {
                      try {
                        controller.enqueue(SHARED_STREAM_ENCODER.encode(formatSanitizedSseErrorFrame(streamError)));
                      } catch {}
                      await cleanupStream(true);
                      try {
                        controller.close();
                      } catch {}
                    } else {
                      await cleanupStream(true);
                      try {
                        controller.error(streamError);
                      } catch {}
                    }
                  }
                },
                async cancel() {
                  await cleanupStream(true);
                },
              });
              finalResponse = new Response(readable, { status: streamStatus, headers: streamHeaders });
            }
          } else if (mappingPolicies.length > 0) {
            let currentResponseVal: unknown = output;
            let mappedResponse: Response | undefined;
            for (const policy of mappingPolicies) {
              const result = await policy.mapResponse!({
                http: httpCtx,
                requestContext,
                response: currentResponseVal,
                encodeResponse: (val) => checkResponseOutput(val, set, request),
              });
              if (result !== undefined) {
                if (!(result instanceof Response)) {
                  throw new Error("HTTP response policies must return Response or undefined");
                }
                mappedResponse = mergeSetHeadersOntoResponse(result, set.headers);
                currentResponseVal = mappedResponse;
              }
            }
            finalResponse = mappedResponse ?? await validateAndSerializeOutput(output, set, request, requestContext);
          } else {
            finalResponse = await validateAndSerializeOutput(output, set, request, requestContext);
          }

          if (responsePolicies.length > 0) {
            await runResponseAfterPolicies(httpCtx, requestContext, finalResponse);
          }
          return finalResponse;
        } catch (error) {
          const failureResponse = await mapFailure(error, undefined, request, requestContext);
          if (responsePolicies.length > 0) {
            await runResponseAfterPolicies(httpCtx, requestContext, failureResponse);
          }
          return failureResponse;
        } finally {
          if (!streamOwnsLifecycle) {
            if (requestScope && compiled.destroyRequestScope) {
              try {
                await compiled.destroyRequestScope(requestScope);
              } catch (cleanupError) {
                console.error(`supacloud: request scope cleanup failed for "${compiled.name}"`, cleanupError);
              }
            }
            completeWork?.();
          }
        }
      };

      const canUseContextFreePositionalBase =
        directEligible
        && !hasPendingWorkTracking
        && canUsePositionalFastDispatch
        && staticQueryDecoder === undefined
        && !needsQuery
        && staticHeadersDecoder === undefined
        && !needsEagerHeadersObject
        && staticCookieDecoder === undefined
        && !needsEagerCookieObject
        && route.idempotency !== "required";

      const routeUsesContextParam = route.inputFields?.includes("context") === true;
      const requestContextNeedsHttpCtx =
        options.requestContext !== undefined && options.requestContext.length > 1;
      const routeAuthMode: "authenticated" | "permission" | undefined =
        routeRequiresAuthHook && (route.auth === "authenticated" || route.auth === "permission")
          ? route.auth
          : undefined;
      const authorizeRouteFn = routeAuthMode !== undefined ? options.authorizeRoute : undefined;
      const directRequestContextFn = options.requestContext;

      const canUseUltraAuthPositionalBase =
        directEligible
        && !hasPendingWorkTracking
        && needsFastContext
        && route.inputFields !== undefined
        && !requestContextNeedsHttpCtx
        && directController !== undefined
        && typeof directMethod === "function"
        && (zeroArgInvoker !== undefined || positionalInvoker !== undefined)
        && staticQueryDecoder === undefined
        && !needsQuery
        && staticHeadersDecoder === undefined
        && !needsEagerHeadersObject
        && staticCookieDecoder === undefined
        && !needsEagerCookieObject
        && route.idempotency !== "required";

      const hasNoPathParams =
        !hasDynamicSegments
        && staticParamsDecoder === undefined
        && validateParams === undefined
        && effectiveParamTransforms === undefined
        && effectiveParamDefaults === undefined;

      const canUseUltraZeroArgRoute =
        canUseContextFreePositionalBase
        && zeroArgInvoker !== undefined
        && !parseBodyEnabled
        && hasNoPathParams;

      const inPlaceRawParamsValidator: CompiledValueValidator | undefined =
        route.positionalParamsScalarOnly === true
        && typeof route.validators?.params === "function"
        && effectiveParamTransforms === undefined
        && effectiveParamDefaults === undefined
        && (
          route.params !== undefined
            ? isPureZeroCoerceStringParamsSchema(route.params, parsedPath.segments)
            : hasOnlyNamedParamDynamicSegments(parsedPath.segments)
        )
          ? route.validators.params
          : undefined;

      const canUseUltraParamsOnlyRoute =
        canUseContextFreePositionalBase
        && positionalInvoker !== undefined
        && !parseBodyEnabled
        && (inPlaceRawParamsValidator !== undefined || staticParamsDecoder !== undefined);

      const canUseUltraJsonBodyOnlyRoute =
        canUseContextFreePositionalBase
        && positionalInvoker !== undefined
        && parseBodyEnabled
        && validateBody !== undefined
        && hasNoPathParams;

      const canUseUltraAuthNoBodyRoute =
        canUseUltraAuthPositionalBase
        && !parseBodyEnabled
        && hasNoPathParams;

      const canUseUltraAuthParamsOnlyRoute =
        canUseUltraAuthPositionalBase
        && positionalInvoker !== undefined
        && !parseBodyEnabled
        && (inPlaceRawParamsValidator !== undefined || staticParamsDecoder !== undefined);

      const canUseUltraAuthJsonBodyRoute =
        canUseUltraAuthPositionalBase
        && positionalInvoker !== undefined
        && parseBodyEnabled
        && validateBody !== undefined
        && hasNoPathParams;

      const buildUltraFastExecuteRoute = (
        finishOutput: (rawOutput: unknown, request: Request, requestContext?: unknown) => Response | Promise<Response>,
      ): ((
        request: Request,
        preExtractedParams?: Readonly<Record<string, string>>,
        server?: BunServerTimeoutLike,
      ) => Response | Promise<Response>) | undefined => {
        if (canUseUltraZeroArgRoute) {
          return (request: Request): Response | Promise<Response> => {
            try {
              const rawResult = zeroArgInvoker!(directController!, directMethod as () => unknown);
              if (isPromiseLike(rawResult)) {
                return rawResult.then(
                  (resolved) => finishOutput(resolved, request),
                  (error: unknown) => mapFailure(error, undefined, request, undefined),
                );
              }
              return finishOutput(rawResult, request);
            } catch (error) {
              return mapFailure(error, undefined, request, undefined);
            }
          };
        }

        if (canUseUltraParamsOnlyRoute) {
          return (
            request: Request,
            preExtractedParams: Readonly<Record<string, string>> = EMPTY_STRING_RECORD,
          ): Response | Promise<Response> => {
            let decoded: Record<string, unknown> | undefined;
            if (inPlaceRawParamsValidator !== undefined) {
              if (!inPlaceRawParamsValidator(preExtractedParams)) {
                return mapFailure(INVALID_PARAMS_ERROR, "VALIDATION", request, undefined);
              }
              decoded = preExtractedParams === EMPTY_STRING_RECORD ? {} : (preExtractedParams as Record<string, unknown>);
            } else {
              decoded = staticParamsDecoder!(preExtractedParams);
              if (decoded === undefined) {
                return mapFailure(INVALID_PARAMS_ERROR, "VALIDATION", request, undefined);
              }
            }
            try {
              const rawResult = positionalInvoker!(
                directController!,
                directMethod as (...args: unknown[]) => unknown,
                decoded,
                EMPTY_UNKNOWN_RECORD,
                EMPTY_UNKNOWN_RECORD,
                EMPTY_UNKNOWN_RECORD,
                undefined,
              );
              if (isPromiseLike(rawResult)) {
                return rawResult.then(
                  (resolved) => finishOutput(resolved, request),
                  (error: unknown) => mapFailure(error, undefined, request, undefined),
                );
              }
              return finishOutput(rawResult, request);
            } catch (error) {
              return mapFailure(error, undefined, request, undefined);
            }
          };
        }

        if (canUseUltraJsonBodyOnlyRoute) {
          const dispatchUltraJsonBody = (
            request: Request,
            parsedBody: unknown,
          ): Response | Promise<Response> => {
            if (!validateBody!(parsedBody)) {
              return mapFailure(INVALID_BODY_ERROR, "VALIDATION", request, undefined);
            }
            try {
              const rawResult = positionalInvoker!(
                directController!,
                directMethod as (...args: unknown[]) => unknown,
                EMPTY_UNKNOWN_RECORD,
                EMPTY_UNKNOWN_RECORD,
                EMPTY_UNKNOWN_RECORD,
                EMPTY_UNKNOWN_RECORD,
                parsedBody,
              );
              if (isPromiseLike(rawResult)) {
                return rawResult.then(
                  (resolved) => finishOutput(resolved, request),
                  (error: unknown) => mapFailure(error, undefined, request, undefined),
                );
              }
              return finishOutput(rawResult, request);
            } catch (error) {
              return mapFailure(error, undefined, request, undefined);
            }
          };

          return (request: Request): Response | Promise<Response> =>
            request.json().then(
              (parsedBody: unknown) => dispatchUltraJsonBody(request, parsedBody),
              (parseError: unknown) => {
                if (isEmptyBodyJsonSyntaxError(parseError) && !isJsonContentTypeHeader(request.headers.get("content-type"))) {
                  return dispatchUltraJsonBody(request, undefined);
                }
                return mapFailure(parseError, "PARSE", request, undefined);
              },
            );
        }

        if (!canUseUltraAuthNoBodyRoute && !canUseUltraAuthParamsOnlyRoute && !canUseUltraAuthJsonBodyRoute) {
          return undefined;
        }

        const invokeUltraAuthController = (
          request: Request,
          decodedParams: Record<string, unknown>,
          parsedBody: unknown,
          resolvedReqCtx: unknown,
        ): Response | Promise<Response> => {
          if (routeUsesContextParam && (resolvedReqCtx === undefined || resolvedReqCtx === null)) {
            const set: { status?: number; headers: Record<string, string | number | string[]> } = { headers: {} };
            const fallbackParams = decodedParams === EMPTY_UNKNOWN_RECORD ? {} : { ...decodedParams };
            const fallbackCtx = new LazyBunNativeHttpContext(
              request,
              fallbackParams,
              {},
              parsedBody,
              set,
              undefined,
              undefined,
              resolvedReqCtx,
            );
            return dispatchFastHandler(request, fallbackCtx, set, resolvedReqCtx);
          }
          try {
            const rawResult = zeroArgInvoker !== undefined
              ? zeroArgInvoker(directController!, directMethod as () => unknown)
              : positionalInvoker!(
                  directController!,
                  directMethod as (...args: unknown[]) => unknown,
                  decodedParams,
                  EMPTY_UNKNOWN_RECORD,
                  EMPTY_UNKNOWN_RECORD,
                  EMPTY_UNKNOWN_RECORD,
                  parsedBody,
                  resolvedReqCtx,
                );
            if (isPromiseLike(rawResult)) {
              return rawResult.then(
                (resolved) => finishOutput(resolved, request, resolvedReqCtx),
                (error: unknown) => mapFailure(error, undefined, request, resolvedReqCtx),
              );
            }
            return finishOutput(rawResult, request, resolvedReqCtx);
          } catch (error) {
            return mapFailure(error, undefined, request, resolvedReqCtx);
          }
        };

        const authorizeAndInvokeUltraAuth = (
          request: Request,
          decodedParams: Record<string, unknown>,
          parsedBody: unknown,
          resolvedReqCtx: unknown,
        ): Response | Promise<Response> => {
          if (authorizeRouteFn !== undefined && buildRouteAuthContext !== undefined) {
            try {
              const authOutcome = authorizeRouteFn(buildRouteAuthContext(request, resolvedReqCtx));
              if (isPromiseLike(authOutcome)) {
                return authOutcome.then(
                  () => invokeUltraAuthController(request, decodedParams, parsedBody, resolvedReqCtx),
                  (authErr: unknown) => mapFailure(authErr, undefined, request, resolvedReqCtx),
                );
              }
            } catch (authErr) {
              return mapFailure(authErr, undefined, request, resolvedReqCtx);
            }
          }
          return invokeUltraAuthController(request, decodedParams, parsedBody, resolvedReqCtx);
        };

        const resolveAndDispatchUltraAuth = (
          request: Request,
          decodedParams: Record<string, unknown>,
          parsedBody: unknown,
        ): Response | Promise<Response> => {
          try {
            const maybeReqCtx = directRequestContextFn !== undefined
              ? (directRequestContextFn as (req: Request) => unknown | Promise<unknown>)(request)
              : createSupaCloudRequestContext(request);
            if (isPromiseLike(maybeReqCtx)) {
              return maybeReqCtx.then(
                (resolved) => authorizeAndInvokeUltraAuth(request, decodedParams, parsedBody, resolved),
                (ctxErr: unknown) => mapFailure(ctxErr, undefined, request, undefined),
              );
            }
            return authorizeAndInvokeUltraAuth(request, decodedParams, parsedBody, maybeReqCtx);
          } catch (ctxErr) {
            return mapFailure(ctxErr, undefined, request, undefined);
          }
        };

        if (canUseUltraAuthNoBodyRoute) {
          return (request: Request): Response | Promise<Response> =>
            resolveAndDispatchUltraAuth(request, EMPTY_UNKNOWN_RECORD, undefined);
        }

        if (canUseUltraAuthParamsOnlyRoute) {
          return (
            request: Request,
            preExtractedParams: Readonly<Record<string, string>> = EMPTY_STRING_RECORD,
          ): Response | Promise<Response> => {
            let decoded: Record<string, unknown> | undefined;
            if (inPlaceRawParamsValidator !== undefined) {
              if (!inPlaceRawParamsValidator(preExtractedParams)) {
                return mapFailure(INVALID_PARAMS_ERROR, "VALIDATION", request, undefined);
              }
              decoded = preExtractedParams === EMPTY_STRING_RECORD ? {} : (preExtractedParams as Record<string, unknown>);
            } else {
              decoded = staticParamsDecoder!(preExtractedParams);
              if (decoded === undefined) {
                return mapFailure(INVALID_PARAMS_ERROR, "VALIDATION", request, undefined);
              }
            }
            return resolveAndDispatchUltraAuth(request, decoded, undefined);
          };
        }

        const dispatchUltraAuthJsonBody = (
          request: Request,
          parsedBody: unknown,
        ): Response | Promise<Response> => {
          if (!validateBody!(parsedBody)) {
            return mapFailure(INVALID_BODY_ERROR, "VALIDATION", request, undefined);
          }
          return resolveAndDispatchUltraAuth(request, EMPTY_UNKNOWN_RECORD, parsedBody);
        };

        return (request: Request): Response | Promise<Response> =>
          request.json().then(
            (parsedBody: unknown) => dispatchUltraAuthJsonBody(request, parsedBody),
            (parseError: unknown) => {
              if (isEmptyBodyJsonSyntaxError(parseError) && !isJsonContentTypeHeader(request.headers.get("content-type"))) {
                return dispatchUltraAuthJsonBody(request, undefined);
              }
              return mapFailure(parseError, "PARSE", request, undefined);
            },
          );
      };

      const generalExecuteRoute = (
        request: Request,
        preExtractedParams: Readonly<Record<string, string>> = EMPTY_STRING_RECORD,
        server?: BunServerTimeoutLike,
      ): Response | Promise<Response> => {
        let params: Record<string, unknown>;
        if (inPlaceRawParamsValidator !== undefined) {
          if (!inPlaceRawParamsValidator(preExtractedParams)) {
            return mapFailure(new Error("Invalid path parameters"), "VALIDATION", request, undefined);
          }
          params = preExtractedParams === EMPTY_STRING_RECORD ? {} : (preExtractedParams as Record<string, unknown>);
        } else if (staticParamsDecoder !== undefined) {
          const decoded = staticParamsDecoder(preExtractedParams);
          if (decoded === undefined) {
            return mapFailure(INVALID_PARAMS_ERROR, "VALIDATION", request, undefined);
          }
          params = decoded;
        } else if (!hasDynamicSegments && effectiveParamTransforms === undefined && effectiveParamDefaults === undefined) {
          params = {};
        } else {
          params = applyParamTransforms(
            preExtractedParams,
            effectiveParamTransforms,
            effectiveParamDefaults,
          );
        }

        let query: Record<string, unknown>;
        if (staticQueryDecoder !== undefined) {
          const decoded = staticQueryDecoder(request.url);
          if (decoded === undefined) {
            return mapFailure(INVALID_QUERY_ERROR, "VALIDATION", request, undefined);
          }
          query = decoded;
        } else {
          query = needsQuery
            ? parseQueryParams(request.url, effectiveQueryTransforms, effectiveQueryDefaults)
            : EMPTY_UNKNOWN_RECORD;
        }

        const preparsedHeaders: Record<string, string> | undefined = needsEagerHeadersObject
          ? parseHeadersObject(request.headers)
          : undefined;
        let handlerHeaders: Record<string, unknown> = preparsedHeaders ?? EMPTY_STRING_RECORD;
        if (staticHeadersDecoder !== undefined) {
          const decoded = staticHeadersDecoder(preparsedHeaders ?? request.headers);
          if (decoded === undefined) {
            return mapFailure(INVALID_HEADERS_ERROR, "VALIDATION", request, undefined);
          }
          handlerHeaders = decoded;
        }

        const preparsedCookie: Record<string, string> | undefined = needsEagerCookieObject
          ? parseCookies(request.headers.get("cookie"))
          : undefined;
        let handlerCookie: Record<string, unknown> = preparsedCookie ?? EMPTY_STRING_RECORD;
        if (staticCookieDecoder !== undefined) {
          const decoded = staticCookieDecoder(preparsedCookie ?? request.headers.get("cookie"));
          if (decoded === undefined) {
            return mapFailure(INVALID_COOKIE_ERROR, "VALIDATION", request, undefined);
          }
          handlerCookie = decoded;
        }

        if (!parseBodyEnabled) {
          return directEligible
            ? executeFastRoute(request, params, query, undefined, preparsedHeaders, preparsedCookie, handlerHeaders, handlerCookie)
            : executeGovernedPipeline(request, params, query, undefined, preparsedHeaders, preparsedCookie, handlerHeaders, handlerCookie, server);
        }

        const dispatchWithBody = (parsedBody: unknown): Response | Promise<Response> =>
          directEligible
            ? executeFastRoute(request, params, query, parsedBody, preparsedHeaders, preparsedCookie, handlerHeaders, handlerCookie)
            : executeGovernedPipeline(request, params, query, parsedBody, preparsedHeaders, preparsedCookie, handlerHeaders, handlerCookie, server);

        if (validateBody !== undefined) {
          return request.json().then(
            dispatchWithBody,
            (parseError: unknown) => {
              if (isEmptyBodyJsonSyntaxError(parseError) && !isJsonContentTypeHeader(request.headers.get("content-type"))) {
                return dispatchWithBody(undefined);
              }
              return mapFailure(parseError, "PARSE", request, undefined);
            },
          );
        }

        const isJson = isJsonContentTypeHeader(request.headers.get("content-type"));
        const expectsJsonBody = hasDeclaredBodyContract(route);
        return request.text().then(
          (rawText) => {
            let parsedBody: unknown;
            if (rawText.length === 0) {
              parsedBody = undefined;
            } else if (isJson || expectsJsonBody) {
              try {
                parsedBody = JSON.parse(rawText);
              } catch (parseError) {
                return mapFailure(parseError, "PARSE", request, undefined);
              }
            } else {
              parsedBody = rawText;
            }
            return dispatchWithBody(parsedBody);
          },
          (readError: unknown) => mapFailure(readError, "PARSE", request, undefined),
        );
      };

      const ignoresPreExtractedParams =
        canUseUltraZeroArgRoute
        || canUseUltraJsonBodyOnlyRoute
        || canUseUltraAuthNoBodyRoute
        || canUseUltraAuthJsonBodyRoute;
      const ultraExecuteRoute = buildUltraFastExecuteRoute(finishContextFreeDirectOutput);
      const rawExecuteRoute = ultraExecuteRoute ?? generalExecuteRoute;
      const executeRoute = wrapRouteWithTelemetry(path, rawExecuteRoute);

      const entry: RegisteredNativeRoute = {
        method: route.method,
        path,
        order: nextRouteOrder++,
        isBunServeNativePath: parsedPath.isBunServeNativePath,
        segments: parsedPath.segments,
        execute: executeRoute,
      };

      if (!hasDynamicSegments) {
        const methodMap = exactRoutesByMethod.get(route.method) ?? new Map<string, RegisteredNativeRoute>();
        methodMap.set(path, entry);
        exactRoutesByMethod.set(route.method, methodMap);
      } else {
        const list = patternRoutesByMethod.get(route.method) ?? [];
        list.push(entry);
        patternRoutesByMethod.set(route.method, list);
      }

      if (parsedPath.isBunServeNativePath) {
        const pathHandlers = bunServeRoutes[path] ?? {};
        pathHandlers[route.method] = ignoresPreExtractedParams && !telemetryObserver
          ? (rawExecuteRoute as (request: Request, server?: BunServerTimeoutLike) => Response | Promise<Response>)
          : !hasDynamicSegments
            ? (request: Request, server?: BunServerTimeoutLike) => executeRoute(request, EMPTY_STRING_RECORD, server)
            : (request: Request, server?: BunServerTimeoutLike) => executeRoute(request, readBunNativeParams(request) ?? EMPTY_STRING_RECORD, server);
        bunServeRoutes[path] = pathHandlers;

        if (route.method !== "HEAD" && ultraExecuteRoute !== undefined && !telemetryObserver) {
          const ultraNonHead = buildUltraFastExecuteRoute(finishContextFreeDirectOutputNonHead)!;
          const nonHeadPathHandlers = bunServeNonHeadRoutes[path] ?? {};
          nonHeadPathHandlers[route.method] = ignoresPreExtractedParams
            ? (ultraNonHead as (request: Request, server?: BunServerTimeoutLike) => Response | Promise<Response>)
            : !hasDynamicSegments
              ? (request: Request, server?: BunServerTimeoutLike) => ultraNonHead(request, EMPTY_STRING_RECORD, server)
              : (request: Request, server?: BunServerTimeoutLike) => ultraNonHead(request, readBunNativeParams(request) ?? EMPTY_STRING_RECORD, server);
          bunServeNonHeadRoutes[path] = nonHeadPathHandlers;
        }
      }
    };

    compiled.registerRoutes?.(registerRoute);
    if (pendingRoutes.size > 0) {
      throw new BunNativeApplicationError(
        `Incomplete static route registration in module "${compiled.name}". Recompile the application.`,
        { code: "COMPILED_ROUTE_REGISTRATION_INVALID" },
      );
    }
  }

  for (const list of patternRoutesByMethod.values()) {
    list.sort(comparePatternRouteSpecificity);
  }

  let initialized = false;
  let destroyed = false;
  let initializationPromise: Promise<void> | undefined;
  let destructionPromise: Promise<void> | undefined;

  const initialize = (): Promise<void> => {
    if (destroyed) return Promise.reject(new Error("Application has already been destroyed"));
    if (initializationPromise) return initializationPromise;
    const startup: Promise<void> = (async (): Promise<void> => {
      try {
        await pendingWork.run({ name: "application.startup", kind: "startup" }, async (): Promise<void> => {
          for (const { module, services } of moduleServices) {
            await module.initializeServices?.(services);
          }
          initialized = !destroyed;
        });
      } catch (error) {
        try {
          await destroy();
        } catch (cleanupError) {
          throw new AggregateError([error, cleanupError], "Application initialization failed and cleanup failed");
        }
        throw error;
      }
    })();
    initializationPromise = startup;
    return startup;
  };

  const destroy = (): Promise<void> => {
    if (destructionPromise) return destructionPromise;
    destroyed = true;
    pendingWork.close();
    destructionPromise = Promise.resolve().then(async (): Promise<void> => {
      pendingWork.dispose();
      const errors: unknown[] = [];
      try {
        await pendingWork.waitForIdle({ timeoutMs: options.pendingWork?.shutdownTimeoutMs ?? 5_000 });
      } catch (error) {
        if (error instanceof PendingWorkTimeoutError) destructionPromise = undefined;
        throw error;
      }
      pendingWork.dispose();
      for (const { module, services } of [...moduleServices].reverse()) {
        try {
          await module.destroyServices?.(services);
        } catch (error) {
          errors.push(error);
        }
      }
      try {
        await options.effectRuntime?.dispose?.();
      } catch (error) {
        errors.push(error);
      }
      if (errors.length > 0) {
        throw new AggregateError(errors, "Application destruction failed");
      }
    });
    return destructionPromise;
  };

  const matchPatternRoute = (method: string, pathname: string): {
    readonly route: RegisteredNativeRoute;
    readonly params: Record<string, string>;
  } | undefined => {
    const candidates = patternRoutesByMethod.get(method);
    if (!candidates || candidates.length === 0) return undefined;
    const parts = pathname === "/" ? [] : pathname.split("/").filter((part) => part.length > 0);
    for (const candidate of candidates) {
      const matchedParams = matchRouteSegments(candidate.segments, parts);
      if (matchedParams !== undefined) {
        return { route: candidate, params: matchedParams };
      }
    }
    return undefined;
  };

  const collectAllowedMethods = (pathname: string): { readonly methods: string[]; readonly template?: string } => {
    const allowed = new Set<string>();
    let matchedTemplate: string | undefined;
    for (const [candidateMethod, methodMap] of exactRoutesByMethod.entries()) {
      const found = methodMap.get(pathname);
      if (found) {
        allowed.add(candidateMethod);
        matchedTemplate ??= found.path;
      }
    }
    let parts: string[] | undefined;
    for (const [candidateMethod, candidates] of patternRoutesByMethod.entries()) {
      if (allowed.has(candidateMethod) || candidates.length === 0) continue;
      parts ??= pathname === "/" ? [] : pathname.split("/").filter((part) => part.length > 0);
      for (const candidate of candidates) {
        if (candidate.segments.at(-1)?.kind === "wildcard") continue;
        if (matchRouteSegments(candidate.segments, parts) !== undefined) {
          allowed.add(candidateMethod);
          matchedTemplate ??= candidate.path;
          break;
        }
      }
    }
    if (allowed.has("GET") && !allowed.has("HEAD")) {
      allowed.add("HEAD");
    }
    return {
      methods: [...allowed].sort(),
      ...(matchedTemplate === undefined ? {} : { template: matchedTemplate }),
    };
  };

  const fetchHandler = (request: Request, server?: BunServerTimeoutLike): Response | Promise<Response> => {
    const pathname = extractPathname(request.url);
    const method = request.method;
    const exact = exactRoutesByMethod.get(method)?.get(pathname)
      ?? (method === "HEAD" ? exactRoutesByMethod.get("GET")?.get(pathname) : undefined);
    if (exact !== undefined) {
      return exact.execute(request, EMPTY_STRING_RECORD, server);
    }
    const matched = matchPatternRoute(method, pathname)
      ?? (method === "HEAD" ? matchPatternRoute("GET", pathname) : undefined);
    if (!matched) {
      const allowed = collectAllowedMethods(pathname);
      if (allowed.methods.length > 0) {
        const methodNotAllowed = new Response(STATIC_405_METHOD_NOT_ALLOWED_BODY, {
          status: 405,
          headers: {
            "content-type": "application/json",
            allow: allowed.methods.join(", "),
          },
        });
        if (!telemetryObserver) return methodNotAllowed;
        const started = beginHttpRequestTelemetry(request);
        return finalizeWithTelemetry(request, allowed.template ?? "<unmatched>", started, methodNotAllowed);
      }
      const notFound = new Response(STATIC_404_NOT_FOUND_BODY, STATIC_404_JSON_INIT);
      if (!telemetryObserver) return notFound;
      const started = beginHttpRequestTelemetry(request);
      return finalizeWithTelemetry(request, "<unmatched>", started, notFound);
    }
    return matched.route.execute(request, matched.params, server);
  };

  const executeJobByName = async (
    name: string,
    input: unknown,
    requestContext: unknown = undefined,
  ): Promise<unknown> => {
    const found = registeredJobs.get(name);
    if (!found) {
      throw new BunNativeApplicationError(`Job "${name}" is not registered`, {
        status: 404,
        code: "JOB_NOT_REGISTERED",
      });
    }
    return executeBunNativeJob(
      found.module,
      found.services,
      found.job,
      input,
      requestContext,
      imported,
      options.jobExecutor,
      options.onExecution,
    );
  };

  const frozenRoutes: Record<string, Readonly<Record<string, (request: Request, server?: BunServerTimeoutLike) => Response | Promise<Response>>>> = {};
  const bunServeDispatchTable: Record<string, Record<string, (request: Request, server?: BunServerTimeoutLike) => Response | Promise<Response>>> = {};
  for (const [routePath, handlers] of Object.entries(bunServeRoutes)) {
    const publicHandlers = handlers["GET"] !== undefined && handlers["HEAD"] === undefined
      ? { ...handlers, HEAD: handlers["GET"] }
      : { ...handlers };
    frozenRoutes[routePath] = Object.freeze(publicHandlers);
    const nonHeadOverrides = bunServeNonHeadRoutes[routePath];
    const withFallback: Record<string, (request: Request, server?: BunServerTimeoutLike) => Response | Promise<Response>> = nonHeadOverrides
      ? { ...publicHandlers, ...nonHeadOverrides }
      : { ...publicHandlers };
    for (const method of ALL_BUN_HTTP_METHODS) {
      withFallback[method] ??= fetchHandler;
    }
    bunServeDispatchTable[routePath] = withFallback;
  }

  let adhocOrderCounter = 1_000_000;
  const registerAdhocRoute = (
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    rawPath: string,
    adhocHandler: BunNativeAdhocRouteHandler,
  ): void => {
    const cleanPath = rawPath.startsWith("/") ? (rawPath.length > 1 ? rawPath.replace(/\/+$/u, "") : "/") : `/${rawPath}`;
    const exec = async (request: Request, rawParams: Readonly<Record<string, string>> = {}): Promise<Response> => {
      const started = telemetryObserver ? beginHttpRequestTelemetry(request) : undefined;
      try {
        const out = await adhocHandler({ request, params: { ...rawParams } });
        const res = out instanceof Response
          ? out
          : out === undefined
            ? new Response(null, { status: 204 })
            : typeof out === "string"
              ? new Response(out, { headers: { "content-type": "text/plain; charset=utf-8" } })
              : Response.json(out);
        const finalRes = request.method === "HEAD" && res.body !== null
          ? new Response(null, { status: res.status, headers: res.headers })
          : res;
        return started ? await finalizeWithTelemetry(request, cleanPath, started, finalRes) : finalRes;
      } catch (err) {
        const mapped = defaultBunNativeErrorResponse(err);
        return started ? await finalizeWithTelemetry(request, cleanPath, started, mapped) : mapped;
      }
    };
    const parsed = parseRouteSegments(cleanPath);
    const isStatic = parsed.segments.every((s) => s.kind === "static");
    const entry: RegisteredNativeRoute = {
      method,
      path: cleanPath,
      order: adhocOrderCounter++,
      isBunServeNativePath: parsed.isBunServeNativePath,
      segments: parsed.segments,
      execute: exec,
    };
    if (isStatic) {
      let byPath = exactRoutesByMethod.get(method);
      if (!byPath) {
        byPath = new Map();
        exactRoutesByMethod.set(method, byPath);
      }
      byPath.set(cleanPath, entry);
    } else {
      let list = patternRoutesByMethod.get(method);
      if (!list) {
        list = [];
        patternRoutesByMethod.set(method, list);
      }
      list.push(entry);
      list.sort(comparePatternRouteSpecificity);
    }
    const existingDispatch = bunServeDispatchTable[cleanPath] ?? {};
    existingDispatch[method] = (req: Request, srv?: BunServerTimeoutLike) => fetchHandler(req, srv);
    if (method === "GET" && existingDispatch["HEAD"] === undefined) {
      existingDispatch["HEAD"] = (req: Request, srv?: BunServerTimeoutLike) => fetchHandler(req, srv);
    }
    for (const m of ALL_BUN_HTTP_METHODS) {
      existingDispatch[m] ??= fetchHandler;
    }
    bunServeDispatchTable[cleanPath] = existingDispatch;
  };

  const startServer = ({ hostname = "127.0.0.1", port, reusePort }: BunNativeServeOptions): BunNativeServer => {
    const server = resolveBunServe()({
      hostname,
      port,
      ...(reusePort !== undefined ? { reusePort } : {}),
      routes: bunServeDispatchTable,
      fetch: fetchHandler,
    });
    let stopPromise: Promise<void> | undefined;
    return {
      url: String(server.url),
      port: typeof server.port === "number" ? server.port : port,
      stop: (closeActiveConnections = true) => {
        stopPromise ??= Promise.resolve(server.stop(closeActiveConnections)).then(() => destroy());
        return stopPromise;
      },
    };
  };

  const appInstance: BunNativeApplication = {
    __supacloud: Object.freeze({ routeAware: true as const }),
    get initialized() {
      return initialized;
    },
    get destroyed() {
      return destroyed;
    },
    pendingWork,
    routes: Object.freeze(frozenRoutes),
    fetch: fetchHandler,
    handle: (request: Request, server?: BunServerTimeoutLike) => Promise.resolve(fetchHandler(request, server)),
    get(p, h) { registerAdhocRoute("GET", p, h); return appInstance; },
    post(p, h) { registerAdhocRoute("POST", p, h); return appInstance; },
    put(p, h) { registerAdhocRoute("PUT", p, h); return appInstance; },
    patch(p, h) { registerAdhocRoute("PATCH", p, h); return appInstance; },
    delete(p, h) { registerAdhocRoute("DELETE", p, h); return appInstance; },
    executeJob: executeJobByName,
    start: (serveOpts) => startServer(serveOpts),
    listen: (portOrOptions: number | BunNativeServeOptions) =>
      startServer(typeof portOrOptions === "number" ? { port: portOrOptions } : portOrOptions),
    initialize,
    destroy,
    waitForIdle: async (idleOptions?: { timeoutMs?: number; includeBackground?: boolean }): Promise<void> => {
      await pendingWork.waitForIdle(idleOptions);
    },
  };
  return appInstance;
}
