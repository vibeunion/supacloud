/**
 * Zero-Elysia native `Bun.serve({ routes })` host adapter for `@supacloud/compiler` modules.
 *
 * Designed specifically for Bun 1.5+ AOT (`bun build --compile --aot --trim`) and lightweight
 * single-binary deployments:
 * - Zero runtime imports from `"elysia"` or `"exact-mirror"`, eliminating all
 *   `new Function()` route-compilation closures so `bun build --compile --aot --trim`
 *   emits 100% native machine code without falling back to JSC's bytecode interpreter.
 * - Dispatches exact and `:param` routes directly through Bun's C++/Rust
 *   `Bun.serve({ routes })` table when started as an HTTP server, and provides
 *   a deterministic in-memory segment/wildcard matcher on `.fetch(request)` for
 *   unit tests, `supacloud-standalone`, and embedded Function execution.
 * - Prioritizes build-time static HTTP `params`/`query` decoders (`route.decoders`),
 *   build-time TypeBox `Code()` validators (`route.validators` & `job.validators`),
 *   and single-pass JSON response serializers (`route.serializers`), falling back
 *   to the zero-eval TypeBox `Value.Check` interpreter (or Standard Schema v1) when
 *   only runtime schema objects are attached.
 * - Natively executes declarative `httpPolicies` (`createHttpPolicySuite`, rate limits,
 *   private response cache, body size limits), read-only OpenAPI/GraphQL `documentation`
 *   endpoints, Terminus-style `/health/live` & `/health/ready` `healthProbes`, and
 *   W3C `traceparent` / OTLP `telemetry` without Elysia plugins.
 */
import type { TSchema } from "typebox";
import { HasCodec, Value } from "typebox/value";
import type {
  CommandRuntimeGovernance,
  CommandRuntimeInvocation,
  CommandRuntimeMiddleware,
} from "@supacloud/app";
import { requireFeatureRequestContext } from "@supacloud/app/core";
import {
  composeAspects as composeApplicationAspects,
  executionTrace,
  freezeAspectData,
  invokeAspect,
  observeExecution,
  type ExecutionObserver,
} from "@supacloud/app/execution";
import {
  PendingWorkCapacityError,
  PendingWorkRegistry,
  PendingWorkTimeoutError,
} from "@supacloud/app/pending-work";
import { commandFailureMetadata, type ErrorMetadata } from "@supacloud/contracts";
import {
  buildBunNativeDocumentationRoutes,
  buildBunNativeHealthProbeRoutes,
} from "./mounts.js";
import { commandErrorCode, commandErrorStatus, resolveAspectHttpError } from "./command-errors.js";
import type {
  ApplicationDocumentationOptions,
  DocumentationSource,
  GraphqlDocumentationOptions,
  OpenApiDocumentationOptions,
  HealthCheckGraphLike,
  HealthIndicatorCheckResult,
  HealthIndicatorCheckStatus,
  HealthIndicatorLike,
  HealthProbeFn,
  HealthProbePluginOptions,
} from "./mounts.js";
import {
  runCompiledEffect,
  runCompiledEffectSyncOrAsync,
  type CompiledEffectDescriptor,
  type SupaCloudEffectRuntime,
} from "./effect.js";
import {
  compileHttpPoliciesFor,
  HttpPolicyConfigurationError,
  type HttpPolicyContextFor,
  type HttpPolicyDeclaration,
  type HttpPolicyFor,
  type HttpPolicyMinimalHttpContext,
  type HttpPolicyRegistryFor,
  type HttpPolicyResponseContextFor,
} from "./http-policy.js";
import {
  createPostgresHttpPolicyStores,
  HTTP_POLICY_STORE_SQL,
  type HttpPolicyDatabase,
} from "./http-policy-postgres.js";
import {
  createMemoryHttpCacheStore,
  createMemoryHttpRateLimitStore,
  type HttpCacheEntry,
  type HttpCacheStore,
  type HttpRateLimitResult,
  type HttpRateLimitStore,
} from "./http-policy-stores.js";
import {
  createBodyLimitPolicy,
  createHttpPolicySuite,
  type BodyLimitPolicyOptions,
  type BuiltinHttpPolicyDeclaration,
  type HttpPolicySuiteOptions,
} from "./http-policy-suite.js";
import {
  createSupAuthRequestContext,
  type SupAuthAccess,
  type SupAuthContextOptions,
  type SupAuthIdentity,
  type SupAuthRequestContext,
} from "./identity.js";
import {
  ApplicationError,
  beginHttpRequestTelemetry,
  createOtlpHttpTelemetryObserver,
  createSupaCloudRequestContext,
  EXECUTION_ID_HEADER,
  httpRequestId,
  httpTraceContext,
  IDEMPOTENCY_KEY_HEADER,
  isPublicApplicationError,
  requireTrustedIdentity,
  VERIFIED_JWT_SUBJECT_HEADER,
  type ApplicationErrorOptions,
  type HttpTelemetryEvent,
  type HttpTelemetryObserver,
  type HttpTraceContext,
  type PublicApplicationError,
  type SupaCloudRequestContext,
  type TrustedRequestIdentity,
} from "./runtime-core.js";

export {
  ApplicationError,
  createBodyLimitPolicy,
  createHttpPolicySuite,
  createMemoryHttpCacheStore,
  createMemoryHttpRateLimitStore,
  createOtlpHttpTelemetryObserver,
  createPostgresHttpPolicyStores,
  createSupaCloudRequestContext,
  createSupAuthRequestContext,
  EXECUTION_ID_HEADER,
  HTTP_POLICY_STORE_SQL,
  HttpPolicyConfigurationError,
  httpRequestId,
  httpTraceContext,
  IDEMPOTENCY_KEY_HEADER,
  requireTrustedIdentity,
  VERIFIED_JWT_SUBJECT_HEADER,
  type ApplicationDocumentationOptions,
  type ApplicationErrorOptions,
  type BodyLimitPolicyOptions,
  type BuiltinHttpPolicyDeclaration,
  type DocumentationSource,
  type GraphqlDocumentationOptions,
  type HealthCheckGraphLike,
  type HealthIndicatorCheckResult,
  type HealthIndicatorCheckStatus,
  type HealthIndicatorLike,
  type HealthProbeFn,
  type HealthProbePluginOptions,
  type HttpCacheEntry,
  type HttpCacheStore,
  type HttpPolicyContextFor as BunNativeHttpPolicyContext,
  type HttpPolicyDatabase,
  type HttpPolicyDeclaration,
  type HttpPolicyFor as BunNativeHttpPolicy,
  type HttpPolicyMinimalHttpContext,
  type HttpPolicyRegistryFor as BunNativeHttpPolicyRegistry,
  type HttpPolicyResponseContextFor as BunNativeHttpPolicyResponseContext,
  type HttpPolicySuiteOptions,
  type HttpRateLimitResult,
  type HttpRateLimitStore,
  type HttpTelemetryEvent,
  type HttpTelemetryObserver,
  type HttpTraceContext,
  type OpenApiDocumentationOptions,
  type PublicApplicationError,
  type SupaCloudRequestContext,
  type SupAuthAccess,
  type SupAuthContextOptions,
  type SupAuthIdentity,
  type SupAuthRequestContext,
  type TrustedRequestIdentity,
};

export {
  BUN_NATIVE_HTTP_METHODS,
  createBunNativeRouter,
  type BunNativeCompiledPatternSegment,
  type BunNativeHttpMethod,
  type BunNativeRouteHandler,
  type BunNativeRouter,
  type BunNativeRouterContext,
  type BunNativeRouterOptions,
  type BunNativeRouterRouteOptions,
  type ExtractBunNativeRouteParams,
  type TypedValueValidator,
} from "./router.js";

export type CompiledValueValidator = (value: unknown) => boolean;
export type CompiledParamsDecoder = (rawParams: Readonly<Record<string, string>>) => Record<string, unknown> | undefined;
export type CompiledQueryDecoder = (url: string) => Record<string, unknown> | undefined;
export type CompiledHeadersDecoder = (
  headersInput: Headers | Readonly<Record<string, unknown>>,
) => Record<string, unknown> | undefined;
export type CompiledCookieDecoder = (
  cookieInput: string | null | undefined | Readonly<Record<string, unknown>>,
) => Record<string, unknown> | undefined;
export type CompiledResponseSerializer = (value: unknown, normalize?: boolean) => string | undefined;

export interface CompiledRouteValidators {
  readonly body?: CompiledValueValidator;
  readonly params?: CompiledValueValidator;
  readonly query?: CompiledValueValidator;
  readonly headers?: CompiledValueValidator;
  readonly cookie?: CompiledValueValidator;
  readonly response?: CompiledValueValidator;
  readonly responses?: Readonly<Record<string | number, CompiledValueValidator>>;
  readonly sse?: CompiledValueValidator | Readonly<Record<string, CompiledValueValidator>>;
  readonly ndjson?: CompiledValueValidator;
}

export interface CompiledRouteDecoders {
  readonly params?: CompiledParamsDecoder;
  readonly query?: CompiledQueryDecoder;
  readonly headers?: CompiledHeadersDecoder;
  readonly cookie?: CompiledCookieDecoder;
}

export interface CompiledRouteSerializers {
  readonly response?: CompiledResponseSerializer;
  readonly responses?: Readonly<Record<string | number, CompiledResponseSerializer>>;
  readonly sse?: CompiledResponseSerializer | Readonly<Record<string, CompiledResponseSerializer>>;
  readonly ndjson?: CompiledResponseSerializer;
}

export interface CompiledJobValidators {
  readonly input?: CompiledValueValidator;
  readonly output?: CompiledValueValidator;
}

export type BunNativeControllerInvokerTarget = Record<string, (...args: unknown[]) => unknown> & object;

export interface BunNativeAspectContext {
  kind: "route" | "command" | "job";
  name: string;
  input: unknown;
  request?: Request;
  requestContext?: unknown;
  scope?: Record<string, unknown>;
  services?: Record<string, unknown>;
  metadata?: unknown;
}

export type BunNativeAspect = (
  context: BunNativeAspectContext,
  next: () => unknown | Promise<unknown>,
) => unknown | Promise<unknown>;

export type BunNativeAspectPipeline = (
  context: BunNativeAspectContext,
  next: () => unknown | Promise<unknown>,
  observe?: (stage: string, run: () => unknown | Promise<unknown>) => unknown | Promise<unknown>,
) => unknown | Promise<unknown>;

export interface BunNativeCompiledRoute {
  parse?: "none";
  allowDeleteBody?: true;
  title?: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS";
  path: string;
  handler: string;
  data?: Record<string, unknown>;
  body?: unknown;
  params?: unknown;
  query?: unknown;
  headers?: unknown;
  cookie?: unknown;
  validators?: CompiledRouteValidators;
  decoders?: CompiledRouteDecoders;
  serializers?: CompiledRouteSerializers;
  inputFields?: readonly ("body" | "params" | "query" | "headers" | "cookie" | "context")[];
  response?: unknown;
  responses?: Record<string | number, unknown>;
  sse?: unknown;
  ndjson?: unknown;
  effect?: CompiledEffectDescriptor;
  effectMode?: "simple";
  contract?: {
    body?: "framework" | "domain";
    response?: "framework" | "trusted-json" | "native-json" | "binary" | "stream";
    evidence?: string;
  };
  schemaKinds?: Partial<Record<"body" | "params" | "query" | "headers" | "cookie" | "response" | "sse" | "ndjson", "opaque" | "declared">>;
  nativeResponse?: boolean;
  paramTransforms?: Record<string, "number" | "boolean" | "string">;
  paramDefaults?: Record<string, unknown>;
  queryTransforms?: Record<string, "number" | "boolean" | "string">;
  queryDefaults?: Record<string, unknown>;
  invoker?: <Controller extends BunNativeControllerInvokerTarget>(
    controller: Controller,
    request: {
      params?: Record<string, unknown>;
      query?: Record<string, unknown>;
      body?: unknown;
      headers?: Record<string, unknown>;
      cookie?: Record<string, unknown>;
      context?: unknown;
    },
  ) => Promise<unknown> | unknown;
  directInvoker?: <Controller extends BunNativeControllerInvokerTarget>(
    controller: Controller,
    context: unknown,
  ) => Promise<unknown> | unknown;
  directInvokerFast?: (
    controller: Record<string, unknown>,
    handler: (...args: unknown[]) => unknown,
    context: unknown,
  ) => unknown | Promise<unknown>;
  directInvokerZeroArg?: (controller: Record<string, unknown>, handler: () => unknown) => unknown | Promise<unknown>;
  positionalParamsScalarOnly?: boolean;
  directInvokerPositional?: (
    controller: Record<string, unknown>,
    handler: (...args: unknown[]) => unknown,
    params: Record<string, unknown>,
    query: Record<string, unknown>,
    headers: Record<string, unknown>,
    cookie: Record<string, unknown>,
    body: unknown,
  ) => unknown | Promise<unknown>;
  executionMode?: "direct" | "pipeline";
  command?: string;
  permission?: string;
  auth?: "public" | "authenticated" | "permission";
  idempotency?: "required" | "none";
  aspects?: BunNativeAspect[];
  aspectPipeline?: BunNativeAspectPipeline;
}

export interface BunNativeCompiledCommandBranch {
  when: string;
  rpc: string;
  transaction?: "required" | "none" | string;
  audit?: string;
  idempotency?: "required" | "none" | string;
  boundary?: "database" | "external";
}

export interface BunNativeCompiledCommand {
  rpc?: string;
  branches?: readonly BunNativeCompiledCommandBranch[];
  branchesFallback?: "reject" | "command";
  className: string;
  name: string;
  permission?: string;
  transaction?: "required" | "none" | string;
  audit?: string;
  idempotency?: "required" | "none" | string;
  tenantScope?: "required" | "none" | string;
  aspects?: BunNativeAspect[];
  aspectPipeline?: BunNativeAspectPipeline;
}

export interface BunNativeCompiledJob {
  className: string;
  name: string;
  serviceKey: string;
  scope: "application" | "request" | "job";
  input?: unknown;
  output?: unknown;
  schemaKinds?: Partial<Record<"input" | "output", "opaque" | "declared">>;
  validators?: CompiledJobValidators;
  mode?: "task" | "workflow";
  timeoutSec?: number;
  maxAttempts?: number;
  idempotency?: "required" | "none";
  tenantScope?: "required" | "none" | string;
  aspects?: BunNativeAspect[];
  aspectPipeline?: BunNativeAspectPipeline;
}

export interface BunNativeJobInvocation {
  readonly job: BunNativeCompiledJob;
  readonly input: unknown;
  readonly requestContext: unknown;
  readonly scope?: Record<string, unknown>;
  readonly services: Record<string, unknown>;
}

export type BunNativeJobExecutor = (
  invocation: BunNativeJobInvocation,
  next: () => unknown | Promise<unknown>,
) => unknown | Promise<unknown>;

export interface BunNativeCompiledController {
  path: string;
  serviceKey: string;
  scope: "application" | "request" | "job";
  routes: BunNativeCompiledRoute[];
}

export type BunNativeRouteRegistrar = (
  controller: BunNativeCompiledController,
  route: BunNativeCompiledRoute,
  path: string,
) => void;

export interface BunNativeCompiledModule {
  name: string;
  createServices(
    deps: Record<string, unknown>,
    imported: Record<string, Record<string, unknown>>,
  ): Record<string, unknown>;
  initializeServices?(services: Record<string, unknown>): Promise<void>;
  destroyServices?(services: Record<string, unknown>): Promise<void>;
  createRequestScope?(
    services: Record<string, unknown>,
    ctx: unknown,
    imported?: Record<string, Record<string, unknown>>,
  ): Record<string, unknown> | Promise<Record<string, unknown>>;
  destroyRequestScope?(scope: Record<string, unknown>): Promise<void>;
  createJobScope?(
    services: Record<string, unknown>,
    ctx: unknown,
    imported?: Record<string, Record<string, unknown>>,
  ): Record<string, unknown> | Promise<Record<string, unknown>>;
  destroyJobScope?(scope: Record<string, unknown>): Promise<void>;
  controllers: BunNativeCompiledController[];
  registerRoutes?(register: BunNativeRouteRegistrar): void;
  commands?: BunNativeCompiledCommand[];
  jobs?: BunNativeCompiledJob[];
  aspects?: BunNativeAspect[];
  aspectPipeline?: BunNativeAspectPipeline;
}

export interface BunNativeHttpContext {
  readonly request: Request;
  readonly params: Record<string, unknown>;
  readonly query: Record<string, unknown>;
  readonly body: unknown;
  readonly headers: Record<string, string>;
  readonly cookie: Record<string, string>;
  readonly context?: unknown;
  readonly set: {
    status?: number;
    headers: Record<string, string | number | string[]>;
    cookie?: Record<string, unknown>;
  };
}

export type BunNativeRequestContextFactory<Value = unknown> = (
  request: Request,
  context: BunNativeHttpContext,
  signal?: AbortSignal,
) => Value | Promise<Value>;

export interface BunNativeRouteAuthContext {
  readonly method: BunNativeCompiledRoute["method"];
  readonly path: string;
  readonly auth: "authenticated" | "permission";
  readonly permission?: string;
  readonly request: Request;
  readonly requestContext: unknown;
}

export type BunNativeRouteAuthorizer = (
  context: BunNativeRouteAuthContext,
) => void | Promise<void>;

export interface BunNativeErrorContext {
  readonly request: Request;
  readonly requestContext: unknown;
  readonly frameworkCode: string | number | undefined;
}

export type BunNativeErrorMapper = (
  error: unknown,
  context: BunNativeErrorContext,
) => Response | undefined | Promise<Response | undefined>;

export type BunNativeCommandInvocation = CommandRuntimeInvocation<BunNativeCompiledCommand>;
export type BunNativeCommandGovernance = CommandRuntimeGovernance<BunNativeCommandInvocation>;
export type BunNativeCommandExecutor = CommandRuntimeMiddleware<BunNativeCommandInvocation>;

export interface BunNativeApplicationOptions<RequestContext = unknown> {
  readonly name?: string;
  readonly modules?: readonly BunNativeCompiledModule[];
  readonly deps?: Record<string, unknown>;
  /** Startup-compiled HTTP policies selected by `route.data.httpPolicies` (e.g. `createHttpPolicySuite`). */
  readonly httpPolicies?: HttpPolicyRegistryFor<BunNativeHttpContext>;
  readonly requestContext?: BunNativeRequestContextFactory<RequestContext>;
  readonly authorizeRoute?: BunNativeRouteAuthorizer;
  readonly commandGovernance?: BunNativeCommandGovernance;
  readonly commandExecutor?: BunNativeCommandExecutor;
  readonly jobExecutor?: BunNativeJobExecutor;
  readonly errorMapper?: BunNativeErrorMapper;
  readonly effectRuntime?: SupaCloudEffectRuntime;
  readonly onExecution?: ExecutionObserver;
  /** Zero-Elysia read-only OpenAPI (`/openapi.json`, `/docs`) and GraphQL documentation endpoints. */
  readonly documentation?: ApplicationDocumentationOptions;
  /** Zero-Elysia Terminus-style `/health/live` and `/health/ready` health probe endpoints. */
  readonly healthProbes?: HealthProbePluginOptions;
  /** Zero-Elysia W3C `traceparent` + `x-request-id` HTTP telemetry observer. */
  readonly telemetry?: HttpTelemetryObserver;
  readonly pendingWork?: { capacity?: number; shutdownTimeoutMs?: number };
  /** Strip undeclared response object properties against TypeBox response schemas (default: true). */
  readonly normalize?: boolean;
  /**
   * Fail closed at startup if any declared non-opaque route or job contract schema
   * lacks a compile-time static validator/decoder/serializer, preventing runtime fallback.
   */
  readonly requireStaticValidators?: boolean;
  /**
   * Deep-freeze aspect-wrapped HTTP handler return values before response serialization.
   * Defaults to `false` to avoid recursive `Object.freeze` traversal on ephemeral JSON payloads.
   */
  readonly freezeAspectResults?: boolean;
  /**
   * Pre-built immutable static `Response` entries keyed by exact pathname (e.g. `"/robots.txt"`).
   * Bound directly onto `Bun.serve({ routes })` when telemetry is inactive for zero-JS dispatch.
   */
  readonly staticRoutes?: Readonly<Record<string, Response>>;
  /** Periodic SSE comment keepalive interval in milliseconds (default: 15_000; 0 disables). */
  readonly sseHeartbeatMs?: number;
}

export interface BunServerTimeoutLike {
  timeout?(request: Request, seconds: number): void;
}

export interface BunNativeServeOptions {
  readonly hostname?: string;
  readonly port: number;
  /** Enable kernel `SO_REUSEPORT` multi-worker socket sharing (supported on Linux). */
  readonly reusePort?: boolean;
}

export interface BunNativeServer {
  readonly url: string;
  readonly port: number;
  stop(closeActiveConnections?: boolean): Promise<void>;
}

export type BunNativeAdhocRouteHandler = (context: {
  readonly request: Request;
  readonly params: Record<string, string>;
}) => unknown;

export interface BunNativeApplication {
  readonly __supacloud: { readonly routeAware: true };
  readonly initialized: boolean;
  readonly destroyed: boolean;
  readonly pendingWork: PendingWorkRegistry;
  /** Route map compatible with `Bun.serve({ routes })` for static and `:param` paths. */
  readonly routes: Readonly<Record<string, Readonly<Record<string, (request: Request, server?: BunServerTimeoutLike) => Response | Promise<Response>>>>>;
  readonly fetch: (request: Request, server?: BunServerTimeoutLike) => Response | Promise<Response>;
  handle(request: Request, server?: BunServerTimeoutLike): Promise<Response>;
  get(path: string, handler: BunNativeAdhocRouteHandler): BunNativeApplication;
  post(path: string, handler: BunNativeAdhocRouteHandler): BunNativeApplication;
  put(path: string, handler: BunNativeAdhocRouteHandler): BunNativeApplication;
  patch(path: string, handler: BunNativeAdhocRouteHandler): BunNativeApplication;
  delete(path: string, handler: BunNativeAdhocRouteHandler): BunNativeApplication;
  listen(portOrOptions: number | BunNativeServeOptions): BunNativeServer;
  readonly executeJob: (name: string, input: unknown, requestContext?: unknown) => Promise<unknown>;
  readonly start: (options: BunNativeServeOptions) => BunNativeServer;
  readonly initialize: () => Promise<void>;
  readonly destroy: () => Promise<void>;
  readonly waitForIdle: (options?: { timeoutMs?: number; includeBackground?: boolean }) => Promise<void>;
}

export class BunNativeApplicationError extends ApplicationError {
  constructor(
    message: string,
    options: { status?: number; code?: string; details?: unknown; metadata?: ErrorMetadata } = {},
  ) {
    super(message, options);
  }
}

// Replaced at compile time by `--define __SUPACLOUD_PURE_AOT__=true` (or `pureAot: true`).
// When true, Bun's bundler dead-code-eliminates `typebox/value` `HasCodec`, `Value.Check`,
// and `Value.Clean` fallbacks entirely from standalone binaries.
declare const __SUPACLOUD_PURE_AOT__: boolean | undefined;
const IS_PURE_AOT: boolean = typeof __SUPACLOUD_PURE_AOT__ !== "undefined" && __SUPACLOUD_PURE_AOT__ === true;

const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{1,512}$/u;
const TYPEBOX_KIND = Symbol.for("TypeBox.Kind");
const RESPONSE_STATUS_PATTERN = /^[1-5]\d{2}$/u;
const RESPONSE_FAMILY_PATTERN = /^([1-5])(?:xx|XX)$/u;
const JSON_CONTENT_TYPE_HEADERS = { "content-type": "application/json" } as const;
const TEXT_CONTENT_TYPE_HEADERS = { "content-type": "text/plain;charset=utf-8" } as const;
const STATIC_200_JSON_INIT: ResponseInit = Object.freeze({ status: 200, headers: JSON_CONTENT_TYPE_HEADERS });
const STATIC_200_TEXT_INIT: ResponseInit = Object.freeze({ status: 200, headers: TEXT_CONTENT_TYPE_HEADERS });
const STATIC_200_EMPTY_INIT: ResponseInit = Object.freeze({ status: 200 });
const STATIC_204_EMPTY_INIT: ResponseInit = Object.freeze({ status: 204 });
const STATIC_400_JSON_INIT: ResponseInit = Object.freeze({ status: 400, headers: JSON_CONTENT_TYPE_HEADERS });
const STATIC_404_JSON_INIT: ResponseInit = Object.freeze({ status: 404, headers: JSON_CONTENT_TYPE_HEADERS });
const STATIC_422_JSON_INIT: ResponseInit = Object.freeze({ status: 422, headers: JSON_CONTENT_TYPE_HEADERS });
const STATIC_500_JSON_INIT: ResponseInit = Object.freeze({ status: 500, headers: JSON_CONTENT_TYPE_HEADERS });
const STATIC_400_PARSE_BODY = '{"ok":false,"code":"PARSE_ERROR","message":"Request body could not be parsed"}';
const STATIC_400_IDEMPOTENCY_BODY = '{"ok":false,"code":"IDEMPOTENCY_KEY_REQUIRED","message":"A valid Idempotency-Key header is required"}';
const STATIC_404_NOT_FOUND_BODY = '{"ok":false,"code":"NOT_FOUND","message":"Route not found"}';
const STATIC_405_METHOD_NOT_ALLOWED_BODY = '{"ok":false,"code":"METHOD_NOT_ALLOWED","message":"Method not allowed"}';
const STATIC_422_VALIDATION_BODY = '{"ok":false,"code":"VALIDATION_ERROR","message":"Request validation failed"}';
const SHARED_STREAM_ENCODER = new TextEncoder();
const SSE_CONNECTED_BYTES = SHARED_STREAM_ENCODER.encode(": connected\n\n");
const SSE_KEEPALIVE_BYTES = SHARED_STREAM_ENCODER.encode(": keepalive\n\n");
const STATIC_500_RESPONSE_VALIDATION_BODY = '{"ok":false,"code":"RESPONSE_VALIDATION_ERROR","message":"Response validation failed"}';
const STATIC_500_INTERNAL_BODY = '{"ok":false,"code":"INTERNAL_ERROR","message":"Internal Server Error"}';
const EMPTY_STRING_RECORD: Record<string, string> = Object.freeze({});
const EMPTY_UNKNOWN_RECORD: Record<string, unknown> = Object.freeze({});
const READONLY_EMPTY_SET_STATE: { status?: number; headers: Record<string, string | number | string[]> } =
  Object.freeze({ headers: EMPTY_STRING_RECORD });
const INVALID_PARAMS_ERROR = Object.freeze(new Error("Invalid path parameters"));
const INVALID_QUERY_ERROR = Object.freeze(new Error("Invalid query parameters"));
const INVALID_HEADERS_ERROR = Object.freeze(new Error("Invalid request headers"));
const INVALID_COOKIE_ERROR = Object.freeze(new Error("Invalid request cookies"));
const INVALID_BODY_ERROR = Object.freeze(new Error("Invalid request body"));

function isJsonContentTypeHeader(contentType: string | null): boolean {
  return contentType !== null && (contentType.includes("application/json") || contentType.includes("+json"));
}

function isEmptyBodyJsonSyntaxError(error: unknown): boolean {
  return error instanceof SyntaxError && error.message === "Unexpected end of JSON input";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return value instanceof Promise;
}

function hasAnyOwnKey(record: Record<string, string | number | string[]>): boolean {
  for (const key in record) {
    if (Object.prototype.hasOwnProperty.call(record, key)) return true;
  }
  return false;
}

function safeHeaderValue(value: string | null, maxLength: number): string | undefined {
  if (!value || value.length > maxLength || /[\u0000-\u001f\u007f]/u.test(value)) {
    return undefined;
  }
  return value;
}

interface StandardSchemaV1Like {
  readonly "~standard": {
    readonly validate: (value: unknown) => { readonly issues?: readonly unknown[] } | Promise<{ readonly issues?: readonly unknown[] }>;
  };
}

function isStandardSchema(candidate: unknown): candidate is StandardSchemaV1Like {
  return isRecord(candidate)
    && isRecord(candidate["~standard"])
    && typeof candidate["~standard"]["validate"] === "function";
}

function checkStandardSchema(
  schema: StandardSchemaV1Like,
  value: unknown,
): boolean | Promise<boolean> {
  const result = schema["~standard"].validate(value);
  if (isPromiseLike(result)) {
    return result.then((resolved) => !resolved.issues || resolved.issues.length === 0);
  }
  return !result.issues || result.issues.length === 0;
}

function isTypeBoxSchema(candidate: unknown): candidate is TSchema {
  if (!isRecord(candidate)) return false;
  if (TYPEBOX_KIND in candidate || "~kind" in candidate) return true;
  return [
    "type", "properties", "patternProperties", "required", "items", "prefixItems",
    "anyOf", "oneOf", "allOf", "not", "enum", "const", "$ref",
  ].some((key) => key in candidate);
}

function isOpaqueRuntimeSchema(candidate: unknown): boolean {
  if (!isRecord(candidate)) return false;
  const kind = candidate["~kind"] ?? (candidate as Record<symbol, unknown>)[TYPEBOX_KIND];
  if (kind === "Unknown" || kind === "Any") return true;
  if ("~standard" in candidate) return false;
  return Object.keys(candidate).length === 0;
}

function hasTypeBoxCodec(candidate: unknown, seen = new WeakSet<object>()): boolean {
  if (!isRecord(candidate) || seen.has(candidate)) return false;
  seen.add(candidate);
  if (
    "~codec" in candidate
    || Object.getOwnPropertySymbols(candidate).some((symbol) => {
      const description = String(symbol);
      return description.includes("Transform") || description.includes("Codec");
    })
  ) {
    return true;
  }
  for (const mapKey of ["properties", "patternProperties", "$defs", "definitions"] as const) {
    const nestedMap = candidate[mapKey];
    if (isRecord(nestedMap)) {
      for (const value of Object.values(nestedMap)) {
        if (hasTypeBoxCodec(value, seen)) return true;
      }
    }
  }
  for (const listKey of ["anyOf", "oneOf", "allOf", "prefixItems"] as const) {
    const nestedList = candidate[listKey];
    if (Array.isArray(nestedList)) {
      for (const item of nestedList) {
        if (hasTypeBoxCodec(item, seen)) return true;
      }
    }
  }
  for (const singleKey of ["items", "additionalProperties", "contains", "not", "if", "then", "else"] as const) {
    const nested = candidate[singleKey];
    if (Array.isArray(nested)) {
      for (const item of nested) {
        if (hasTypeBoxCodec(item, seen)) return true;
      }
    } else if (hasTypeBoxCodec(nested, seen)) {
      return true;
    }
  }
  return false;
}

type RuntimeOrAsyncValidator = (value: unknown) => boolean | Promise<boolean>;

function compileValidator(
  explicit: CompiledValueValidator | undefined,
  schema: unknown,
  schemaKind: "opaque" | "declared" | undefined,
  allowCodecWhenExplicit = false,
): CompiledValueValidator | undefined {
  if (schemaKind === "opaque") return undefined;
  if (schema === undefined) return explicit;
  if (isOpaqueRuntimeSchema(schema)) return undefined;
  if (!isTypeBoxSchema(schema)) return explicit;
  if (allowCodecWhenExplicit && typeof explicit === "function") {
    return explicit;
  }
  if ((!IS_PURE_AOT && HasCodec(schema)) || hasTypeBoxCodec(schema)) {
    throw new BunNativeApplicationError(
      "TypeBox codec/transform schemas are not supported by the Bun native host",
      { code: "ROUTE_SCHEMA_CODEC_UNSUPPORTED" },
    );
  }
  if (explicit !== undefined) return explicit;
  if (IS_PURE_AOT) {
    throw new BunNativeApplicationError(
      "Pure AOT build (__SUPACLOUD_PURE_AOT__) requires compile-time static validators",
      { code: "ROUTE_STATIC_VALIDATOR_REQUIRED" },
    );
  }
  return (value: unknown) => Value.Check(schema, value);
}

function compileResponseValidator(
  explicit: CompiledValueValidator | undefined,
  schema: unknown,
  schemaKind: "opaque" | "declared" | undefined,
): RuntimeOrAsyncValidator | undefined {
  if (schemaKind === "opaque") return undefined;
  if (isStandardSchema(schema)) {
    return (value: unknown) => checkStandardSchema(schema, value);
  }
  return compileValidator(explicit, schema, schemaKind);
}

interface ResponseSchemaEntry {
  readonly exact: ReadonlyMap<number, RuntimeOrAsyncValidator | null>;
  readonly exactSchemas: ReadonlyMap<number, TSchema>;
  readonly families: ReadonlyMap<number, RuntimeOrAsyncValidator | null>;
  readonly familySchemas: ReadonlyMap<number, TSchema>;
  readonly hasDefault: boolean;
  readonly defaultValidator: RuntimeOrAsyncValidator | null | undefined;
  readonly defaultSchema: TSchema | undefined;
}

function fastCleanAgainstSchema(schema: Record<string, unknown>, value: unknown): unknown {
  if (
    "anyOf" in schema
    || "oneOf" in schema
    || "allOf" in schema
    || "not" in schema
    || "$ref" in schema
    || "patternProperties" in schema
    || "if" in schema
    || "then" in schema
    || "else" in schema
    || "prefixItems" in schema
    || "contains" in schema
  ) {
    return undefined;
  }

  const schemaType = schema["type"];
  if (schemaType === "array") {
    if (!Array.isArray(value)) return value;
    const itemSchema = schema["items"];
    if (!isRecord(itemSchema)) return undefined;
    let cloned: unknown[] | undefined;
    for (let i = 0; i < value.length; i += 1) {
      const item = value[i];
      if (!isRecord(item) && !Array.isArray(item)) continue;
      const cleaned = fastCleanAgainstSchema(itemSchema, item);
      if (cleaned === undefined) return undefined;
      if (cleaned !== item) {
        if (cloned === undefined) cloned = value.slice();
        cloned[i] = cleaned;
      }
    }
    return cloned ?? value;
  }

  if (schemaType === "object") {
    if (!isRecord(value)) return value;
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return undefined;
    const addl = schema["additionalProperties"];
    if (addl !== undefined && addl !== false) return undefined;
    const props = schema["properties"];
    if (!isRecord(props)) return undefined;

    let cloned: Record<string, unknown> | undefined;
    for (const key in value) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      if (!Object.prototype.hasOwnProperty.call(props, key)) {
        if (cloned === undefined) {
          cloned = {};
          for (const prevKey in value) {
            if (prevKey === key) break;
            if (Object.prototype.hasOwnProperty.call(value, prevKey)) {
              cloned[prevKey] = value[prevKey];
            }
          }
        }
        continue;
      }
      const propSchema = props[key];
      const propVal = value[key];
      if (isRecord(propSchema) && (isRecord(propVal) || Array.isArray(propVal))) {
        const cleaned = fastCleanAgainstSchema(propSchema, propVal);
        if (cleaned === undefined) return undefined;
        if (cleaned !== propVal) {
          if (cloned === undefined) {
            cloned = {};
            for (const prevKey in value) {
              if (prevKey === key) break;
              if (Object.prototype.hasOwnProperty.call(value, prevKey)) {
                cloned[prevKey] = value[prevKey];
              }
            }
          }
          cloned[key] = cleaned;
          continue;
        }
      }
      if (cloned !== undefined) {
        cloned[key] = propVal;
      }
    }
    return cloned ?? value;
  }

  return value;
}

function cleanResponseValue(schema: TSchema | undefined, value: unknown): unknown {
  if (IS_PURE_AOT || schema === undefined) return value;
  if (!isRecord(value) && !Array.isArray(value)) return value;
  if (isRecord(schema)) {
    const fast = fastCleanAgainstSchema(schema, value);
    if (fast !== undefined) return fast;
  }
  try {
    return Value.Clean(schema, structuredClone(value));
  } catch {
    return value;
  }
}

interface ResponseSerializerMapEntry {
  readonly exact: ReadonlyMap<number, CompiledResponseSerializer>;
  readonly families: ReadonlyMap<number, CompiledResponseSerializer>;
  readonly defaultSerializer: CompiledResponseSerializer | undefined;
}

function compileResponseMap(
  responses: Record<string | number, unknown> | undefined,
  explicitValidators: Readonly<Record<string | number, CompiledValueValidator>> | undefined,
): ResponseSchemaEntry | undefined {
  if (!responses) return undefined;
  const exact = new Map<number, RuntimeOrAsyncValidator | null>();
  const exactSchemas = new Map<number, TSchema>();
  const families = new Map<number, RuntimeOrAsyncValidator | null>();
  const familySchemas = new Map<number, TSchema>();
  let hasDefault = false;
  let defaultValidator: RuntimeOrAsyncValidator | null | undefined;
  let defaultSchema: TSchema | undefined;

  for (const [selector, schema] of Object.entries(responses)) {
    const explicit = explicitValidators?.[selector]
      ?? explicitValidators?.[selector.toUpperCase()]
      ?? explicitValidators?.[selector.toLowerCase()];
    const validator = compileResponseValidator(explicit, schema, undefined) ?? null;
    const tbSchema = !isOpaqueRuntimeSchema(schema) && isTypeBoxSchema(schema) ? schema : undefined;
    if (RESPONSE_STATUS_PATTERN.test(selector)) {
      const code = Number(selector);
      exact.set(code, validator);
      if (tbSchema) exactSchemas.set(code, tbSchema);
      continue;
    }
    if (selector === "default") {
      hasDefault = true;
      defaultValidator = validator;
      defaultSchema = tbSchema;
      continue;
    }
    const family = RESPONSE_FAMILY_PATTERN.exec(selector);
    if (family?.[1]) {
      const fam = Number(family[1]);
      families.set(fam, validator);
      if (tbSchema) familySchemas.set(fam, tbSchema);
      continue;
    }
    throw new TypeError(`Unsupported response selector "${selector}"`);
  }

  return { exact, exactSchemas, families, familySchemas, hasDefault, defaultValidator, defaultSchema };
}

function compileResponseSerializerMap(
  explicitSerializers: Readonly<Record<string | number, CompiledResponseSerializer>> | undefined,
): ResponseSerializerMapEntry | undefined {
  if (!explicitSerializers) return undefined;
  const exact = new Map<number, CompiledResponseSerializer>();
  const families = new Map<number, CompiledResponseSerializer>();
  let defaultSerializer: CompiledResponseSerializer | undefined;

  for (const [selector, serializer] of Object.entries(explicitSerializers)) {
    if (typeof serializer !== "function") continue;
    if (RESPONSE_STATUS_PATTERN.test(selector)) {
      exact.set(Number(selector), serializer);
      continue;
    }
    if (selector === "default") {
      defaultSerializer = serializer;
      continue;
    }
    const family = RESPONSE_FAMILY_PATTERN.exec(selector);
    if (family?.[1]) {
      families.set(Number(family[1]), serializer);
    }
  }
  if (exact.size === 0 && families.size === 0 && defaultSerializer === undefined) {
    return undefined;
  }
  return { exact, families, defaultSerializer };
}

function resolveResponseValidator(
  entry: ResponseSchemaEntry,
  status: number,
): { declared: boolean; validator: RuntimeOrAsyncValidator | null; schema: TSchema | undefined } {
  if (entry.exact.has(status)) {
    return { declared: true, validator: entry.exact.get(status) ?? null, schema: entry.exactSchemas.get(status) };
  }
  const family = Math.floor(status / 100);
  if (entry.families.has(family)) {
    return { declared: true, validator: entry.families.get(family) ?? null, schema: entry.familySchemas.get(family) };
  }
  if (entry.hasDefault) {
    return { declared: true, validator: entry.defaultValidator ?? null, schema: entry.defaultSchema };
  }
  return { declared: false, validator: null, schema: undefined };
}

function resolveResponseSerializer(
  entry: ResponseSerializerMapEntry | undefined,
  status: number,
): CompiledResponseSerializer | undefined {
  if (!entry) return undefined;
  const exact = entry.exact.get(status);
  if (exact) return exact;
  const family = Math.floor(status / 100);
  const fam = entry.families.get(family);
  if (fam) return fam;
  return entry.defaultSerializer;
}

function joinPaths(prefix: string, path: string): string {
  const joined = `${prefix}/${path}`.replace(/\/{2,}/gu, "/");
  return joined.length > 1 ? joined.replace(/\/+$/u, "") : joined;
}

type HttpStringTransformKind = "number" | "integer" | "boolean" | "array" | "json-object" | "string";

function inferHttpSchemaCoercePlan(schema: unknown): {
  readonly transforms: Record<string, HttpStringTransformKind> | undefined;
  readonly defaults: Record<string, unknown> | undefined;
} {
  if (!isRecord(schema) || !isRecord(schema["properties"])) {
    return { transforms: undefined, defaults: undefined };
  }
  const props = schema["properties"];
  const transforms: Record<string, HttpStringTransformKind> = {};
  const defaults: Record<string, unknown> = {};
  let hasTransforms = false;
  let hasDefaults = false;
  for (const [key, prop] of Object.entries(props)) {
    if (!isRecord(prop)) continue;
    if ("default" in prop && prop["default"] !== undefined) {
      defaults[key] = prop["default"];
      hasDefaults = true;
    }
    const hint = prop["x-supacloud-http-coerce"];
    if (hint === "numeric") {
      transforms[key] = "number";
      hasTransforms = true;
    } else if (hint === "integer") {
      transforms[key] = "integer";
      hasTransforms = true;
    } else if (hint === "boolean") {
      transforms[key] = "boolean";
      hasTransforms = true;
    } else if (hint === "array") {
      transforms[key] = "array";
      hasTransforms = true;
    } else if (hint === "json-object") {
      transforms[key] = "json-object";
      hasTransforms = true;
    }
  }
  return {
    transforms: hasTransforms ? transforms : undefined,
    defaults: hasDefaults ? defaults : undefined,
  };
}

function applyHttpStringTransform(rawValue: string, transform: HttpStringTransformKind | undefined): unknown {
  if (transform === "number") {
    return rawValue.trim() === "" ? Number.NaN : Number(rawValue);
  }
  if (transform === "integer") {
    const trimmed = rawValue.trim();
    return /^[+-]?\d+$/u.test(trimmed) ? Number.parseInt(trimmed, 10) : Number.NaN;
  }
  if (transform === "boolean") {
    if (rawValue === "true" || rawValue === "1") return true;
    if (rawValue === "false" || rawValue === "0") return false;
    return rawValue;
  }
  if (transform === "array") {
    const trimmed = rawValue.trim();
    if (trimmed.startsWith("[")) {
      try { return JSON.parse(trimmed); } catch { return rawValue; }
    }
    return trimmed.length === 0 ? [] : rawValue.split(",");
  }
  if (transform === "json-object") {
    const trimmed = rawValue.trim();
    if (trimmed.startsWith("{")) {
      try { return JSON.parse(trimmed); } catch { return rawValue; }
    }
    return rawValue;
  }
  return rawValue;
}

function parseQueryParams(
  url: string,
  transforms: Record<string, HttpStringTransformKind> | undefined,
  defaults: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const qIndex = url.indexOf("?");
  const result: Record<string, unknown> = defaults ? { ...defaults } : {};
  if (qIndex === -1) return result;
  const hashIndex = url.indexOf("#", qIndex);
  const rawSearch = hashIndex === -1 ? url.slice(qIndex + 1) : url.slice(qIndex + 1, hashIndex);
  if (rawSearch.length === 0) return result;
  const params = new URLSearchParams(rawSearch);
  for (const [key, rawValue] of params.entries()) {
    result[key] = applyHttpStringTransform(rawValue, transforms?.[key]);
  }
  return result;
}

function applyParamTransforms(
  rawParams: Readonly<Record<string, string>>,
  transforms: Record<string, HttpStringTransformKind> | undefined,
  defaults: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!transforms && !defaults) return { ...rawParams };
  const result: Record<string, unknown> = defaults ? { ...defaults } : {};
  for (const [key, rawValue] of Object.entries(rawParams)) {
    result[key] = applyHttpStringTransform(rawValue, transforms?.[key]);
  }
  return result;
}

function parseCookies(header: string | null): Record<string, string> {
  if (!header) return {};
  const cookies: Record<string, string> = {};
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const rawVal = part.slice(eq + 1).trim();
    if (!key) continue;
    try {
      cookies[key] = decodeURIComponent(rawVal);
    } catch {
      cookies[key] = rawVal;
    }
  }
  return cookies;
}

function parseHeadersObject(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

function extractPathname(url: string): string {
  const qIndex = url.indexOf("?");
  const end = qIndex === -1 ? url.length : qIndex;
  const schemeIdx = url.indexOf("://");
  if (schemeIdx === -1) {
    return url.slice(0, end) || "/";
  }
  const slashIdx = url.indexOf("/", schemeIdx + 3);
  if (slashIdx === -1 || slashIdx >= end) return "/";
  const path = url.slice(slashIdx, end);
  return path.length > 1 && path.endsWith("/") ? path.replace(/\/+$/u, "") : (path || "/");
}

function once(next: () => unknown | Promise<unknown>): () => unknown | Promise<unknown> {
  let called = false;
  return () => {
    if (called) {
      return Promise.reject(new BunNativeApplicationError("Command continuation called multiple times", {
        code: "COMMAND_CONTINUATION_REUSED",
      }));
    }
    called = true;
    try {
      return next();
    } catch (error) {
      return Promise.reject(error);
    }
  };
}

function composeAspects(...aspects: (BunNativeAspect | undefined | null)[]): BunNativeAspect {
  const active = aspects.filter((aspect): aspect is BunNativeAspect => typeof aspect === "function");
  return composeApplicationAspects(...active);
}

function observedAspects(
  aspects: BunNativeAspect[],
  boundary: string,
  observer?: ExecutionObserver,
): BunNativeAspect {
  return composeAspects(...aspects.map((aspect, index): BunNativeAspect =>
    (context, next) => observeExecution(observer, {
      kind: context.kind,
      operation: context.name,
      stage: `${boundary}.aspect[${index}]:${aspect.name || "anonymous"}`,
      ...executionTrace(context.requestContext),
    }, () => aspect(context, next))));
}

function descriptorPipeline(
  descriptor: { aspects?: BunNativeAspect[]; aspectPipeline?: BunNativeAspectPipeline },
  boundary: string,
  observer?: ExecutionObserver,
): BunNativeAspect {
  const pipeline = descriptor.aspectPipeline;
  if (!pipeline) return observedAspects(descriptor.aspects ?? [], boundary, observer);
  return (context, next) => pipeline(context, next, observer
    ? (stage, run) => observeExecution(observer, {
      kind: context.kind,
      operation: context.name,
      stage: `${boundary}.${stage}`,
      ...executionTrace(context.requestContext),
    }, run)
    : undefined);
}

function composeCommandExecutors(
  ...executors: (BunNativeCommandExecutor | undefined | null)[]
): BunNativeCommandExecutor {
  const active = executors.filter((item): item is BunNativeCommandExecutor => typeof item === "function");
  if (active.length === 0) return (_inv, next) => next();
  return (invocation, next) => {
    let index = -1;
    const dispatch = (i: number): Promise<unknown> => {
      if (i <= index) return Promise.reject(new Error("next() called multiple times"));
      index = i;
      if (i === active.length) return Promise.resolve(next());
      const fn = active[i];
      if (!fn) return Promise.resolve(next());
      return Promise.resolve(fn(invocation, () => dispatch(i + 1)));
    };
    return dispatch(0);
  };
}

function missingGovernanceAdapter(
  command: BunNativeCompiledCommand,
  adapter: "idempotency" | "transaction" | "audit",
): BunNativeApplicationError {
  const codes = {
    idempotency: "COMMAND_IDEMPOTENCY_UNAVAILABLE",
    transaction: "COMMAND_TRANSACTION_UNAVAILABLE",
    audit: "COMMAND_AUDIT_UNAVAILABLE",
  } as const;
  return new BunNativeApplicationError(
    `Command "${command.name}" requires a ${adapter} adapter`,
    { status: 501, code: codes[adapter] },
  );
}

function selectCommandBranch(
  command: BunNativeCompiledCommand,
  input: BunNativeCommandInvocation["input"],
): BunNativeCompiledCommand {
  if (!command.branches || command.branches.length === 0) return command;
  if (command.rpc !== undefined) {
    throw new BunNativeApplicationError(`Command "${command.name}" declares both rpc and branches`, {
      code: "COMMAND_BRANCHES_CONFLICT",
    });
  }
  for (const branch of command.branches) {
    const match = /^(?:([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*))\s*===\s*(["'])(.*)\2$/u.exec(branch.when);
    if (!match) {
      throw new BunNativeApplicationError(`Command "${command.name}" has an invalid branch selector`, {
        code: "COMMAND_BRANCH_SELECTOR_INVALID",
      });
    }
    const path = match[1] ?? "";
    const parts = path.split(".");
    const root = parts[0];
    let value: unknown = root === "body" || root === "params" || root === "query"
      ? input[root]
      : input.body;
    for (const part of root === "body" || root === "params" || root === "query" ? parts.slice(1) : parts) {
      if (!isRecord(value)) {
        value = undefined;
        break;
      }
      value = value[part];
    }
    if (value === match[3]) {
      return {
        ...command,
        rpc: branch.rpc,
        transaction: branch.transaction ?? "none",
        ...(branch.audit === undefined ? {} : { audit: branch.audit }),
        idempotency: branch.idempotency ?? "none",
      };
    }
  }
  if (command.branchesFallback === "command") return command;
  throw new BunNativeApplicationError(`Command "${command.name}" has no matching RPC branch`, {
    status: 422,
    code: "COMMAND_BRANCH_UNMATCHED",
  });
}

function createNativeCommandExecutor(
  governance: BunNativeCommandGovernance,
  observer?: ExecutionObserver,
): BunNativeCommandExecutor {
  return async (invocation, next) => {
    const command = selectCommandBranch(invocation.command, invocation.input);
    const selectedInvocation = command === invocation.command ? invocation : { ...invocation, command };
    for (const mode of [command.transaction, command.idempotency, command.tenantScope]) {
      if (mode !== undefined && mode !== "required" && mode !== "none") {
        throw new BunNativeApplicationError("Invalid command governance mode", { code: "COMMAND_MODE_INVALID" });
      }
    }
    if (command.tenantScope === "required") {
      try {
        requireFeatureRequestContext(invocation.requestContext);
      } catch {
        throw new BunNativeApplicationError("Feature request context is required for this command", {
          status: 401,
          code: "COMMAND_TENANT_CONTEXT_REQUIRED",
        });
      }
    }
    if (command.rpc !== undefined) {
      const adapter = Object.hasOwn(governance.rpc ?? {}, command.rpc) ? governance.rpc?.[command.rpc] : undefined;
      if (!adapter) {
        throw new BunNativeApplicationError("RPC governance adapter unavailable", {
          code: "COMMAND_RPC_UNAVAILABLE",
          status: 501,
        });
      }
      for (const capability of ["audit", "transaction", "idempotency"] as const) {
        const required = capability === "audit" ? Boolean(command.audit) : command[capability] === "required";
        if (required && adapter.capabilities[capability] !== true) throw missingGovernanceAdapter(command, capability);
      }
      const event = { kind: "command" as const, operation: command.name, ...executionTrace(invocation.requestContext) };
      await observeExecution(observer, { ...event, stage: "authorize" }, () => governance.authorize(selectedInvocation));
      return observeExecution(
        observer,
        { ...event, stage: `rpc:${command.rpc}` },
        () => adapter.execute(selectedInvocation, once(next)),
      );
    }

    const audit = command.audit ? governance.audit : undefined;
    const transaction = command.transaction === "required" ? governance.transaction : undefined;
    const idempotency = command.idempotency === "required" ? governance.idempotency : undefined;

    if (command.audit && !audit) throw missingGovernanceAdapter(command, "audit");
    if (command.transaction === "required" && !transaction) throw missingGovernanceAdapter(command, "transaction");
    if (command.idempotency === "required" && !idempotency) throw missingGovernanceAdapter(command, "idempotency");

    try {
      const observe = <T>(stage: string, fn: () => T | Promise<T>) =>
        observeExecution(observer, {
          kind: "command",
          operation: command.name,
          stage,
          ...executionTrace(invocation.requestContext),
        }, fn);
      await observe("authorize", () => governance.authorize(selectedInvocation));
      const invokeOnce = once(next);
      let execute = async () => {
        const result = await observe("handler", invokeOnce);
        if (audit) await observe("audit", () => audit.succeeded.call(audit, selectedInvocation, result));
        return result;
      };
      if (command.transaction === "required") {
        if (!transaction) throw missingGovernanceAdapter(command, "transaction");
        const inner = execute;
        execute = () => observe("transaction", () => transaction.call(governance, selectedInvocation, once(inner)));
      }
      if (command.idempotency === "required") {
        if (!idempotency) throw missingGovernanceAdapter(command, "idempotency");
        const inner = execute;
        execute = () => observe("idempotency", () => idempotency.call(governance, selectedInvocation, once(inner)));
      }
      return await execute();
    } catch (error) {
      if (audit) await audit.failed.call(audit, selectedInvocation, error);
      throw error;
    }
  };
}

function resolveCompiledCommand(
  module: Pick<BunNativeCompiledModule, "commands">,
  reference: string,
): BunNativeCompiledCommand | undefined {
  const matches = (module.commands ?? []).filter((command) =>
    command.className === reference || command.name === reference);
  return matches.length === 1 ? matches[0] : undefined;
}

export function defaultBunNativeErrorResponse(
  error: unknown,
  frameworkCode?: string | number,
): Response {
  const protocolCode = commandErrorCode(error);
  if (protocolCode) {
    return Response.json({
      ok: false,
      code: protocolCode,
      message: protocolCode,
      metadata: commandFailureMetadata(protocolCode),
    }, { status: commandErrorStatus(protocolCode) });
  }
  const aspectError = resolveAspectHttpError(error);
  if (aspectError) {
    return Response.json({
      ok: false,
      code: aspectError.code,
      message: aspectError.message,
      ...(aspectError.details === undefined ? {} : { details: aspectError.details }),
    }, { status: aspectError.status });
  }
  if (isPublicApplicationError(error)) {
    if (error.details === undefined && error.metadata === undefined) {
      if (
        error.status === 400
        && error.code === "IDEMPOTENCY_KEY_REQUIRED"
        && error.message === "A valid Idempotency-Key header is required"
      ) {
        return new Response(STATIC_400_IDEMPOTENCY_BODY, STATIC_400_JSON_INIT);
      }
      if (
        error.status === 500
        && error.code === "RESPONSE_VALIDATION_ERROR"
        && error.message === "Response validation failed"
      ) {
        return new Response(STATIC_500_RESPONSE_VALIDATION_BODY, STATIC_500_JSON_INIT);
      }
    }
    return Response.json({
      ok: false,
      code: error.code,
      message: error.message,
      ...(error.details === undefined ? {} : { details: error.details }),
      ...(error.metadata === undefined ? {} : { metadata: error.metadata }),
    }, { status: error.status });
  }
  if (frameworkCode === "PARSE") {
    return new Response(STATIC_400_PARSE_BODY, STATIC_400_JSON_INIT);
  }
  if (frameworkCode === "VALIDATION") {
    return new Response(STATIC_422_VALIDATION_BODY, STATIC_422_JSON_INIT);
  }
  if (frameworkCode === "RESPONSE_VALIDATION") {
    return new Response(STATIC_500_RESPONSE_VALIDATION_BODY, STATIC_500_JSON_INIT);
  }
  return new Response(STATIC_500_INTERNAL_BODY, STATIC_500_JSON_INIT);
}

function stringifySetHeaders(setHeaders: Record<string, string | number | string[]>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key in setHeaders) {
    if (Object.prototype.hasOwnProperty.call(setHeaders, key)) {
      const val = setHeaders[key];
      if (val !== undefined) out[key] = Array.isArray(val) ? val.join(", ") : String(val);
    }
  }
  return out;
}

function withDefaultContentType(
  setHeaders: Record<string, string | number | string[]>,
  defaultContentType: string,
): Record<string, string> {
  const normalized = stringifySetHeaders(setHeaders);
  for (const key in normalized) {
    if (Object.prototype.hasOwnProperty.call(normalized, key) && key.toLowerCase() === "content-type") {
      return normalized;
    }
  }
  return { "content-type": defaultContentType, ...normalized };
}

function mergeSetHeadersOntoResponse(
  response: Response,
  setHeaders: Record<string, string | number | string[]>,
): Response {
  if (!hasAnyOwnKey(setHeaders)) return response;
  const missing: Array<[string, string]> = [];
  for (const [key, val] of Object.entries(setHeaders)) {
    if (val !== undefined && !response.headers.has(key)) {
      missing.push([key, Array.isArray(val) ? val.join(", ") : String(val)]);
    }
  }
  if (missing.length === 0) return response;
  try {
    for (const [key, val] of missing) {
      response.headers.set(key, val);
    }
    return response;
  } catch {
    const headers = new Headers(response.headers);
    for (const [key, val] of missing) {
      headers.set(key, val);
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
}

function attachCorrelationHeaders(
  response: Response,
  requestId: string,
  traceparent: string,
): Response {
  try {
    response.headers.set("x-request-id", requestId);
    response.headers.set("traceparent", traceparent);
    return response;
  } catch {
    const headers = new Headers(response.headers);
    headers.set("x-request-id", requestId);
    headers.set("traceparent", traceparent);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
}

function serializeResultToResponse(
  value: unknown,
  set: { status?: number; headers: Record<string, string | number | string[]> },
  method: string,
): Response {
  const status = set.status ?? 200;
  const hasCustomHeaders = set === READONLY_EMPTY_SET_STATE ? false : hasAnyOwnKey(set.headers);
  if (
    status === 200
    && !hasCustomHeaders
    && method !== "HEAD"
    && value !== null
    && typeof value === "object"
    && (value.constructor === Object || Array.isArray(value))
  ) {
    return Response.json(value);
  }
  if (value instanceof Response) {
    return mergeSetHeadersOntoResponse(value, set.headers);
  }
  if (status === 204 || status === 205 || status === 304 || value === undefined) {
    if (!hasCustomHeaders) {
      if (status === 200) return new Response(null, STATIC_200_EMPTY_INIT);
      if (status === 204) return new Response(null, STATIC_204_EMPTY_INIT);
    }
    return new Response(null, {
      status,
      ...(hasCustomHeaders ? { headers: stringifySetHeaders(set.headers) } : {}),
    });
  }
  if (typeof value === "string") {
    if (status === 200 && !hasCustomHeaders) {
      return new Response(method === "HEAD" ? null : value, STATIC_200_TEXT_INIT);
    }
    const headers = hasCustomHeaders
      ? withDefaultContentType(set.headers, "text/plain;charset=utf-8")
      : TEXT_CONTENT_TYPE_HEADERS;
    return new Response(method === "HEAD" ? null : value, { status, headers });
  }
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value) || value instanceof ReadableStream || value instanceof Blob) {
    return new Response(method === "HEAD" ? null : (value as BodyInit), {
      status,
      ...(hasCustomHeaders ? { headers: stringifySetHeaders(set.headers) } : {}),
    });
  }
  if (!hasCustomHeaders && method !== "HEAD") {
    return status === 200 ? Response.json(value) : Response.json(value, { status });
  }
  const body = JSON.stringify(value);
  if (status === 200 && !hasCustomHeaders) {
    return new Response(method === "HEAD" ? null : body, STATIC_200_JSON_INIT);
  }
  const headers = hasCustomHeaders
    ? withDefaultContentType(set.headers, "application/json")
    : JSON_CONTENT_TYPE_HEADERS;
  return new Response(method === "HEAD" ? null : body, { status, headers });
}

const ALL_BUN_HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const;

interface CompiledPatternSegment {
  readonly kind: "static" | "param" | "wildcard";
  readonly value: string;
}

interface RegisteredNativeRoute {
  readonly method: string;
  readonly path: string;
  readonly order: number;
  readonly isBunServeNativePath: boolean;
  readonly segments: readonly CompiledPatternSegment[];
  readonly execute: (
    request: Request,
    preExtractedParams?: Readonly<Record<string, string>>,
    server?: BunServerTimeoutLike,
  ) => Response | Promise<Response>;
}

function segmentSpecificityRank(segment: CompiledPatternSegment): number {
  if (segment.kind === "static") return 3;
  if (segment.kind === "param") return 2;
  return 1;
}

function comparePatternRouteSpecificity(
  left: { readonly segments: readonly CompiledPatternSegment[]; readonly order: number },
  right: { readonly segments: readonly CompiledPatternSegment[]; readonly order: number },
): number {
  const minLen = Math.min(left.segments.length, right.segments.length);
  for (let index = 0; index < minLen; index += 1) {
    const leftRank = segmentSpecificityRank(left.segments[index]!);
    const rightRank = segmentSpecificityRank(right.segments[index]!);
    if (leftRank !== rightRank) return rightRank - leftRank;
  }
  const leftWildcard = left.segments.at(-1)?.kind === "wildcard";
  const rightWildcard = right.segments.at(-1)?.kind === "wildcard";
  if (leftWildcard !== rightWildcard) return leftWildcard ? 1 : -1;
  if (left.segments.length !== right.segments.length) {
    return right.segments.length - left.segments.length;
  }
  return left.order - right.order;
}

function parseRouteSegments(path: string): {
  readonly segments: readonly CompiledPatternSegment[];
  readonly isBunServeNativePath: boolean;
} {
  if (path === "/") return { segments: [], isBunServeNativePath: true };
  const rawParts = path.split("/").filter((part) => part.length > 0);
  let isBunServeNativePath = true;
  const segments: CompiledPatternSegment[] = rawParts.map((part, index) => {
    if (part === "*") {
      isBunServeNativePath = false;
      if (index !== rawParts.length - 1) {
        throw new BunNativeApplicationError(`Wildcard segment must appear at the end of route "${path}"`, {
          code: "ROUTE_DESCRIPTOR_UNSUPPORTED",
        });
      }
      return { kind: "wildcard", value: "*" };
    }
    if (part.startsWith(":")) {
      return { kind: "param", value: part.slice(1) };
    }
    return { kind: "static", value: part };
  });
  return { segments, isBunServeNativePath };
}

function matchRouteSegments(
  segments: readonly CompiledPatternSegment[],
  pathParts: readonly string[],
): Record<string, string> | undefined {
  const params: Record<string, string> = {};
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (!segment) return undefined;
    if (segment.kind === "wildcard") {
      const rest = pathParts.slice(index).map((item) => {
        try {
          return decodeURIComponent(item);
        } catch {
          return item;
        }
      });
      params["*"] = rest.join("/");
      return params;
    }
    const candidate = pathParts[index];
    if (candidate === undefined) return undefined;
    if (segment.kind === "static") {
      if (candidate !== segment.value) return undefined;
      continue;
    }
    try {
      params[segment.value] = decodeURIComponent(candidate);
    } catch {
      params[segment.value] = candidate;
    }
  }
  return pathParts.length === segments.length ? params : undefined;
}

type BunServeFn = (options: {
  hostname?: string;
  port: number;
  reusePort?: boolean;
  routes?: Record<string, Record<string, (request: Request, server?: BunServerTimeoutLike) => Response | Promise<Response>>>;
  fetch: (request: Request, server?: BunServerTimeoutLike) => Response | Promise<Response>;
}) => {
  readonly url: URL | string;
  readonly port?: number;
  stop(closeActiveConnections?: boolean): void | Promise<void>;
};

function resolveBunServe(): BunServeFn {
  const runtime = (globalThis as unknown as { Bun?: { serve?: BunServeFn } }).Bun;
  if (!runtime?.serve) {
    throw new Error("SupaCloud Bun native host requires Bun.serve");
  }
  return runtime.serve.bind(runtime);
}

function readBunNativeParams(request: Request): Readonly<Record<string, string>> | undefined {
  const candidate = (request as unknown as { params?: unknown }).params;
  if (!isRecord(candidate)) return undefined;
  let needsCopyOrDecode = false;
  for (const key in candidate) {
    if (!Object.prototype.hasOwnProperty.call(candidate, key)) continue;
    const value = candidate[key];
    if (typeof value !== "string" || value.includes("%")) {
      needsCopyOrDecode = true;
      break;
    }
  }
  if (!needsCopyOrDecode) {
    return candidate as Readonly<Record<string, string>>;
  }
  const out: Record<string, string> = {};
  for (const key in candidate) {
    if (!Object.prototype.hasOwnProperty.call(candidate, key)) continue;
    const value = candidate[key];
    if (typeof value === "string") {
      try {
        out[key] = value.includes("%") ? decodeURIComponent(value) : value;
      } catch {
        out[key] = value;
      }
    }
  }
  return out;
}

function hasOnlyNamedParamDynamicSegments(segments: readonly CompiledPatternSegment[]): boolean {
  let paramCount = 0;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (!segment) continue;
    if (segment.kind === "wildcard") return false;
    if (segment.kind === "param") paramCount += 1;
  }
  return paramCount > 0;
}

function isPureZeroCoerceStringParamsSchema(
  schema: unknown,
  segments: readonly CompiledPatternSegment[],
): boolean {
  if (!hasOnlyNamedParamDynamicSegments(segments)) return false;
  if (!isRecord(schema) || schema["type"] !== "object" || hasTypeBoxCodec(schema)) return false;
  if (
    "allOf" in schema
    || "anyOf" in schema
    || "oneOf" in schema
    || "not" in schema
    || "$ref" in schema
    || "patternProperties" in schema
  ) {
    return false;
  }
  const addl = schema["additionalProperties"];
  if (addl !== undefined && typeof addl !== "boolean") return false;
  const props = schema["properties"];
  if (!isRecord(props)) return false;
  let count = 0;
  for (const key in props) {
    if (!Object.prototype.hasOwnProperty.call(props, key)) continue;
    const prop = props[key];
    if (!isRecord(prop) || prop["type"] !== "string") return false;
    if ("default" in prop || "x-supacloud-http-coerce" in prop || "~codec" in prop) return false;
    count += 1;
  }
  if (count === 0) return false;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (segment?.kind === "param" && !Object.prototype.hasOwnProperty.call(props, segment.value)) {
      return false;
    }
  }
  return true;
}

function canUseDirectRoute(
  compiled: BunNativeCompiledModule,
  controller: BunNativeCompiledController,
  route: BunNativeCompiledRoute,
): boolean {
  return (route.directInvoker !== undefined || route.directInvokerFast !== undefined)
    && controller.scope === "application"
    && compiled.createRequestScope === undefined
    && compiled.aspectPipeline === undefined
    && (compiled.aspects?.length ?? 0) === 0
    && route.aspectPipeline === undefined
    && (route.aspects?.length ?? 0) === 0
    && route.command === undefined
    && route.sse === undefined
    && route.ndjson === undefined;
}

function isSingleStreamSchema(candidate: unknown): boolean {
  if (candidate === true) return true;
  if (isStandardSchema(candidate)) return true;
  if (!isRecord(candidate)) return false;
  if (TYPEBOX_KIND in candidate || "~kind" in candidate) return true;
  if (Object.keys(candidate).length === 0) return true;
  return typeof candidate["type"] === "string"
    || Array.isArray(candidate["type"])
    || Array.isArray(candidate["anyOf"])
    || Array.isArray(candidate["oneOf"])
    || Array.isArray(candidate["allOf"])
    || typeof candidate["$ref"] === "string"
    || "const" in candidate
    || Array.isArray(candidate["enum"]);
}

function isStreamIterableOutput(value: unknown): value is AsyncIterable<unknown> | Iterable<unknown> {
  if (value === null || typeof value !== "object") return false;
  if (
    value instanceof Response
    || value instanceof ReadableStream
    || value instanceof Blob
    || value instanceof ArrayBuffer
    || ArrayBuffer.isView(value)
  ) {
    return false;
  }
  return typeof (value as AsyncIterable<unknown>)[Symbol.asyncIterator] === "function"
    || typeof (value as Iterable<unknown>)[Symbol.iterator] === "function";
}

function openStreamIterator(
  value: AsyncIterable<unknown> | Iterable<unknown>,
): AsyncIterator<unknown> | Iterator<unknown> {
  const asyncIterFn = (value as AsyncIterable<unknown>)[Symbol.asyncIterator];
  if (typeof asyncIterFn === "function") {
    return asyncIterFn.call(value);
  }
  return (value as Iterable<unknown>)[Symbol.iterator]();
}

function sanitizeSseHeaderLineValue(raw: string): string {
  return raw.replace(/[\r\n\0]+/gu, "");
}

function formatSanitizedSseErrorFrame(error: unknown): string {
  const protocolCode = commandErrorCode(error);
  if (protocolCode) {
    return `event: __error\ndata: ${JSON.stringify({
      ok: false,
      code: protocolCode,
      message: protocolCode,
      status: commandErrorStatus(protocolCode),
      metadata: commandFailureMetadata(protocolCode),
    })}\n\n`;
  }
  const aspectError = resolveAspectHttpError(error);
  if (aspectError) {
    return `event: __error\ndata: ${JSON.stringify({
      ok: false,
      code: aspectError.code,
      message: aspectError.message,
      status: aspectError.status,
      ...(aspectError.details === undefined ? {} : { details: aspectError.details }),
    })}\n\n`;
  }
  if (isPublicApplicationError(error)) {
    return `event: __error\ndata: ${JSON.stringify({
      ok: false,
      code: error.code,
      message: error.message,
      status: error.status,
      ...(error.details === undefined ? {} : { details: error.details }),
      ...(error.metadata === undefined ? {} : { metadata: error.metadata }),
    })}\n\n`;
  }
  return `event: __error\ndata: ${JSON.stringify({
    ok: false,
    code: "INTERNAL_ERROR",
    message: "Internal Server Error",
    status: 500,
  })}\n\n`;
}

function hasDeclaredBodyContract(route: BunNativeCompiledRoute): boolean {
  return route.body !== undefined
    || route.schemaKinds?.body !== undefined
    || route.validators?.body !== undefined;
}

function shouldParseRequestBody(route: BunNativeCompiledRoute): boolean {
  if (route.parse === "none") return false;
  if (route.method === "GET" || route.method === "HEAD" || route.method === "OPTIONS") return false;
  if (route.method === "DELETE" && route.allowDeleteBody !== true && !hasDeclaredBodyContract(route)) {
    return false;
  }
  return true;
}

function validateNativeIdempotencyHeader(request: Request): BunNativeApplicationError | undefined {
  const key = safeHeaderValue(request.headers.get(IDEMPOTENCY_KEY_HEADER), 512);
  if (!key || !IDEMPOTENCY_KEY_PATTERN.test(key)) {
    return new BunNativeApplicationError("A valid Idempotency-Key header is required", {
      status: 400,
      code: "IDEMPOTENCY_KEY_REQUIRED",
    });
  }
  return undefined;
}

function validateJobBoundaryValue(
  schema: unknown,
  explicitValidator: CompiledValueValidator | undefined,
  schemaKind: "opaque" | "declared" | undefined,
  value: unknown,
  boundary: "input" | "output",
): unknown {
  const validator = compileValidator(explicitValidator, schema, schemaKind);
  if (validator) {
    if (!validator(value)) {
      const isInput = boundary === "input";
      throw new BunNativeApplicationError(
        isInput ? "Job input contract validation failed" : "Job output contract validation failed",
        {
          status: isInput ? 422 : 500,
          code: isInput ? "JOB_INPUT_VALIDATION_ERROR" : "JOB_OUTPUT_VALIDATION_ERROR",
        },
      );
    }
    return value;
  }
  if (schema === undefined && schemaKind === "declared") {
    const isInput = boundary === "input";
    throw new BunNativeApplicationError(
      isInput ? "Job input contract validation failed" : "Job output contract validation failed",
      {
        status: isInput ? 422 : 500,
        code: isInput ? "JOB_INPUT_VALIDATION_ERROR" : "JOB_OUTPUT_VALIDATION_ERROR",
      },
    );
  }
  return value;
}

/**
 * Execute one compiler-emitted `@Job` descriptor on the zero-Elysia Bun native runtime
 * using static AOT TypeBox `Code()` validators (or zero-eval `Value.Check` fallback).
 */
export async function executeBunNativeJob(
  compiled: BunNativeCompiledModule,
  services: Record<string, unknown>,
  job: BunNativeCompiledJob,
  input: unknown,
  requestContext: unknown,
  imported: Record<string, Record<string, unknown>> = {},
  executor?: BunNativeJobExecutor,
  observer?: ExecutionObserver,
): Promise<unknown> {
  if (job.tenantScope === "required") {
    try {
      requireFeatureRequestContext(requestContext);
    } catch {
      throw new BunNativeApplicationError("Feature request context is required for this job", {
        status: 401,
        code: "JOB_TENANT_CONTEXT_REQUIRED",
      });
    }
  }
  const validatedInput = validateJobBoundaryValue(
    job.input,
    job.validators?.input,
    job.schemaKinds?.input,
    input,
    "input",
  );
  const jobScope = job.scope === "job" && compiled.createJobScope
    ? await compiled.createJobScope(services, requestContext, imported)
    : undefined;

  try {
    const source = job.scope === "job" ? jobScope : services;
    const rawInstance = source?.[job.serviceKey];
    const instance = isRecord(rawInstance) ? rawInstance : undefined;
    const method = instance?.["run"] ?? instance?.["execute"];
    if (typeof method !== "function") {
      throw new BunNativeApplicationError(
        `Job "${job.name}" has no run(input) or execute(input) handler`,
        { code: "JOB_HANDLER_UNAVAILABLE" },
      );
    }

    const invocation: BunNativeJobInvocation = {
      job,
      input: validatedInput,
      requestContext,
      ...(jobScope ? { scope: jobScope } : {}),
      services,
    };
    const context: BunNativeAspectContext = {
      kind: "job",
      name: job.name,
      input: validatedInput,
      requestContext,
      ...(jobScope ? { scope: jobScope } : {}),
      services,
      metadata: job,
    };
    const invoke = once(() =>
      observeExecution(
        observer,
        {
          kind: "job",
          operation: job.name,
          stage: "handler",
          ...executionTrace(requestContext),
        },
        () => Reflect.apply(method, instance, [validatedInput]),
      ),
    );
    const modulePipeline = descriptorPipeline(compiled, `module:${compiled.name}`, observer);
    const jobPipeline = descriptorPipeline(job, "job", observer);

    const result = await modulePipeline(
      context,
      () =>
        jobPipeline(context, () =>
          observeExecution(
            observer,
            {
              kind: "job",
              operation: job.name,
              stage: "jobExecutor",
              ...executionTrace(requestContext),
            },
            executor ? () => executor(invocation, invoke) : invoke,
          ),
        ),
    );
    return validateJobBoundaryValue(
      job.output,
      job.validators?.output,
      job.schemaKinds?.output,
      result,
      "output",
    );
  } finally {
    if (jobScope && compiled.destroyJobScope) {
      await compiled.destroyJobScope(jobScope);
    }
  }
}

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
  let nextRouteOrder = 0;

  const requestContextCache = new WeakMap<Request, unknown | Promise<unknown>>();
  const resolveRequestContext = (
    request: Request,
    httpCtx: BunNativeHttpContext,
    signal: AbortSignal,
  ): unknown | Promise<unknown> => {
    if (!options.requestContext) {
      return createSupaCloudRequestContext(request);
    }
    if (requestContextCache.has(request)) {
      return requestContextCache.get(request);
    }
    const computed = options.requestContext(request, httpCtx, signal);
    const cached = isPromiseLike(computed) ? Promise.resolve(computed) : computed;
    requestContextCache.set(request, cached);
    return cached;
  };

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

      for (const field of ["body", "params", "query", "headers", "cookie"] as const) {
        if (field === "body" && route.parse === "none") continue;
        const schema = route[field];
        const kind = route.schemaKinds?.[field];
        const hasStaticDecoder =
          (field === "params" && staticParamsDecoder !== undefined)
          || (field === "query" && staticQueryDecoder !== undefined)
          || (field === "headers" && staticHeadersDecoder !== undefined)
          || (field === "cookie" && staticCookieDecoder !== undefined);
        if (schema !== undefined && hasTypeBoxCodec(schema) && !hasStaticDecoder) {
          throw new BunNativeApplicationError(
            `Route ${route.method} ${path} declares a runtime codec/transform schema on "${field}" unsupported by Bun native host`,
            { code: "ROUTE_SCHEMA_CODEC_UNSUPPORTED" },
          );
        }
        const requiresStatic =
          options.requireStaticValidators === true
          && kind !== "opaque"
          && (kind === "declared" || (schema !== undefined && !isOpaqueRuntimeSchema(schema)));
        if (requiresStatic && typeof route.validators?.[field] !== "function" && !hasStaticDecoder) {
          throw new BunNativeApplicationError(
            `Route ${route.method} ${path} requires a compile-time static validator for "${field}"`,
            { code: "ROUTE_STATIC_VALIDATOR_REQUIRED" },
          );
        }
      }
      if (route.responses !== undefined) {
        for (const [selector, schema] of Object.entries(route.responses)) {
          if (schema !== undefined && hasTypeBoxCodec(schema)) {
            throw new BunNativeApplicationError(
              `Route ${route.method} ${path} declares a runtime codec/transform response schema on "${selector}" unsupported by Bun native host`,
              { code: "ROUTE_SCHEMA_CODEC_UNSUPPORTED" },
            );
          }
          const explicitResponseValidator = route.validators?.responses?.[selector]
            ?? route.validators?.responses?.[selector.toUpperCase()]
            ?? route.validators?.responses?.[selector.toLowerCase()];
          const explicitResponseSerializer = route.serializers?.responses?.[selector]
            ?? route.serializers?.responses?.[selector.toUpperCase()]
            ?? route.serializers?.responses?.[selector.toLowerCase()];
          if (
            options.requireStaticValidators === true
            && route.schemaKinds?.response !== "opaque"
            && schema !== undefined
            && !isOpaqueRuntimeSchema(schema)
            && !isStandardSchema(schema)
            && typeof explicitResponseValidator !== "function"
            && typeof explicitResponseSerializer !== "function"
          ) {
            throw new BunNativeApplicationError(
              `Route ${route.method} ${path} requires a compile-time static validator for response "${selector}"`,
              { code: "ROUTE_STATIC_VALIDATOR_REQUIRED" },
            );
          }
        }
      } else if (route.response !== undefined || route.schemaKinds?.response === "declared") {
        if (route.response !== undefined && hasTypeBoxCodec(route.response)) {
          throw new BunNativeApplicationError(
            `Route ${route.method} ${path} declares a runtime codec/transform response schema unsupported by Bun native host`,
            { code: "ROUTE_SCHEMA_CODEC_UNSUPPORTED" },
          );
        }
        const requiresStaticResp =
          options.requireStaticValidators === true
          && route.schemaKinds?.response !== "opaque"
          && !isStandardSchema(route.response)
          && (route.schemaKinds?.response === "declared" || (route.response !== undefined && !isOpaqueRuntimeSchema(route.response)));
        if (
          requiresStaticResp
          && typeof route.validators?.response !== "function"
          && typeof route.serializers?.response !== "function"
        ) {
          throw new BunNativeApplicationError(
            `Route ${route.method} ${path} requires a compile-time static validator for "response"`,
            { code: "ROUTE_STATIC_VALIDATOR_REQUIRED" },
          );
        }
      }
      if (route.ndjson !== undefined || route.schemaKinds?.ndjson === "declared") {
        if (route.ndjson !== undefined && hasTypeBoxCodec(route.ndjson)) {
          throw new BunNativeApplicationError(
            `Route ${route.method} ${path} declares a runtime codec/transform ndjson schema unsupported by Bun native host`,
            { code: "ROUTE_SCHEMA_CODEC_UNSUPPORTED" },
          );
        }
        const requiresStaticNdjson =
          options.requireStaticValidators === true
          && route.schemaKinds?.ndjson !== "opaque"
          && !isStandardSchema(route.ndjson)
          && (route.schemaKinds?.ndjson === "declared" || (route.ndjson !== undefined && !isOpaqueRuntimeSchema(route.ndjson)));
        if (
          requiresStaticNdjson
          && typeof route.validators?.ndjson !== "function"
          && typeof route.serializers?.ndjson !== "function"
        ) {
          throw new BunNativeApplicationError(
            `Route ${route.method} ${path} requires a compile-time static validator for "ndjson"`,
            { code: "ROUTE_STATIC_VALIDATOR_REQUIRED" },
          );
        }
      }
      if (route.sse !== undefined || route.schemaKinds?.sse === "declared") {
        const singleSse =
          typeof route.serializers?.sse === "function"
          || typeof route.validators?.sse === "function"
          || route.sse === undefined
          || isSingleStreamSchema(route.sse);
        if (singleSse) {
          if (route.sse !== undefined && hasTypeBoxCodec(route.sse)) {
            throw new BunNativeApplicationError(
              `Route ${route.method} ${path} declares a runtime codec/transform sse schema unsupported by Bun native host`,
              { code: "ROUTE_SCHEMA_CODEC_UNSUPPORTED" },
            );
          }
          const requiresStaticSse =
            options.requireStaticValidators === true
            && route.schemaKinds?.sse !== "opaque"
            && !isStandardSchema(route.sse)
            && (route.schemaKinds?.sse === "declared" || (route.sse !== undefined && !isOpaqueRuntimeSchema(route.sse)));
          if (
            requiresStaticSse
            && typeof route.validators?.sse !== "function"
            && typeof route.serializers?.sse !== "function"
          ) {
            throw new BunNativeApplicationError(
              `Route ${route.method} ${path} requires a compile-time static validator for "sse"`,
              { code: "ROUTE_STATIC_VALIDATOR_REQUIRED" },
            );
          }
        } else if (isRecord(route.sse)) {
          const sseValidatorsMap = isRecord(route.validators?.sse) ? route.validators.sse : undefined;
          const sseSerializersMap = isRecord(route.serializers?.sse) ? route.serializers.sse : undefined;
          for (const [evName, evSchema] of Object.entries(route.sse)) {
            if (evSchema !== undefined && hasTypeBoxCodec(evSchema)) {
              throw new BunNativeApplicationError(
                `Route ${route.method} ${path} declares a runtime codec/transform sse schema on event "${evName}" unsupported by Bun native host`,
                { code: "ROUTE_SCHEMA_CODEC_UNSUPPORTED" },
              );
            }
            if (
              options.requireStaticValidators === true
              && route.schemaKinds?.sse !== "opaque"
              && evSchema !== undefined
              && !isOpaqueRuntimeSchema(evSchema)
              && !isStandardSchema(evSchema)
              && typeof sseValidatorsMap?.[evName] !== "function"
              && typeof sseSerializersMap?.[evName] !== "function"
            ) {
              throw new BunNativeApplicationError(
                `Route ${route.method} ${path} requires a compile-time static validator for sse event "${evName}"`,
                { code: "ROUTE_STATIC_VALIDATOR_REQUIRED" },
              );
            }
          }
        }
      }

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

      const buildChunkJsonEncoder = (
        explicitSerializer: CompiledResponseSerializer | undefined,
        explicitValidator: CompiledValueValidator | undefined,
        rawSchema: unknown,
        schemaKind: "opaque" | "declared" | undefined,
      ): ((item: unknown) => string | Promise<string>) => {
        const tbSchema =
          schemaKind !== "opaque"
          && !isOpaqueRuntimeSchema(rawSchema)
          && isTypeBoxSchema(rawSchema)
            ? rawSchema
            : undefined;
        const runtimeVal = compileResponseValidator(explicitValidator, rawSchema, schemaKind);
        return (item: unknown): string | Promise<string> => {
          if (explicitSerializer !== undefined) {
            let json = explicitSerializer(item, shouldNormalizeResponse);
            if (json === undefined && shouldCleanResponseFallback && tbSchema !== undefined) {
              json = explicitSerializer(cleanResponseValue(tbSchema, item), shouldNormalizeResponse);
            }
            if (json === undefined) {
              throw new BunNativeApplicationError("Response validation failed", {
                status: 500,
                code: "RESPONSE_VALIDATION_ERROR",
              });
            }
            return json;
          }
          if (runtimeVal !== undefined) {
            const candidate = shouldCleanResponseFallback && tbSchema !== undefined
              ? cleanResponseValue(tbSchema, item)
              : item;
            const ok = runtimeVal(candidate);
            if (isPromiseLike(ok)) {
              return ok.then((passed) => {
                if (!passed) {
                  throw new BunNativeApplicationError("Response validation failed", {
                    status: 500,
                    code: "RESPONSE_VALIDATION_ERROR",
                  });
                }
                const encoded = JSON.stringify(candidate);
                if (encoded === undefined) {
                  throw new BunNativeApplicationError("Response validation failed", {
                    status: 500,
                    code: "RESPONSE_VALIDATION_ERROR",
                  });
                }
                return encoded;
              });
            }
            if (!ok) {
              throw new BunNativeApplicationError("Response validation failed", {
                status: 500,
                code: "RESPONSE_VALIDATION_ERROR",
              });
            }
            const encoded = JSON.stringify(candidate);
            if (encoded === undefined) {
              throw new BunNativeApplicationError("Response validation failed", {
                status: 500,
                code: "RESPONSE_VALIDATION_ERROR",
              });
            }
            return encoded;
          }
          const encoded = JSON.stringify(item);
          if (encoded === undefined) {
            throw new BunNativeApplicationError("Response validation failed", {
              status: 500,
              code: "RESPONSE_VALIDATION_ERROR",
            });
          }
          return encoded;
        };
      };

      const streamFramePlan: {
        readonly kind: "sse" | "ndjson";
        readonly encodeFrame: (item: unknown) => string | Promise<string>;
      } | undefined = (() => {
        if (route.ndjson !== undefined || route.schemaKinds?.ndjson !== undefined) {
          const encodeJson = buildChunkJsonEncoder(
            typeof route.serializers?.ndjson === "function" ? route.serializers.ndjson : undefined,
            typeof route.validators?.ndjson === "function" ? route.validators.ndjson : undefined,
            route.ndjson,
            route.schemaKinds?.ndjson,
          );
          return {
            kind: "ndjson",
            encodeFrame: (item: unknown) => {
              const json = encodeJson(item);
              return isPromiseLike(json) ? json.then((s) => `${s}\n`) : `${json}\n`;
            },
          };
        }
        if (route.sse !== undefined || route.schemaKinds?.sse !== undefined) {
          const singleSse =
            typeof route.serializers?.sse === "function"
            || typeof route.validators?.sse === "function"
            || route.sse === undefined
            || isSingleStreamSchema(route.sse);
          const formatSseText = (
            json: string,
            eventName: string | undefined,
            id: string | undefined,
            retry: number | undefined,
          ): string => {
            let out = "";
            if (id !== undefined) out += `id: ${sanitizeSseHeaderLineValue(id)}\n`;
            if (retry !== undefined && Number.isFinite(retry) && retry >= 0) out += `retry: ${Math.trunc(retry)}\n`;
            if (eventName !== undefined && eventName.length > 0) {
              out += `event: ${sanitizeSseHeaderLineValue(eventName)}\n`;
            }
            out += `data: ${json}\n\n`;
            return out;
          };
          if (singleSse) {
            const encodeJson = buildChunkJsonEncoder(
              typeof route.serializers?.sse === "function" ? route.serializers.sse : undefined,
              typeof route.validators?.sse === "function" ? route.validators.sse : undefined,
              route.sse,
              route.schemaKinds?.sse,
            );
            return {
              kind: "sse",
              encodeFrame: (item: unknown) => {
                let payload: unknown = item;
                let evName: string | undefined;
                let evId: string | undefined;
                let evRetry: number | undefined;
                if (isRecord(item) && item["__supacloudSse"] === true && typeof item["event"] === "string" && "data" in item) {
                  evName = item["event"] === "message" ? undefined : item["event"];
                  payload = item["data"];
                  if (typeof item["id"] === "string") evId = item["id"];
                  if (typeof item["retry"] === "number") evRetry = item["retry"];
                }
                const json = encodeJson(payload);
                return isPromiseLike(json)
                  ? json.then((s) => formatSseText(s, evName, evId, evRetry))
                  : formatSseText(json, evName, evId, evRetry);
              },
            };
          }
          const eventEncoders = new Map<string, (item: unknown) => string | Promise<string>>();
          const sseSchemaMap = isRecord(route.sse) ? route.sse : {};
          const sseSerializerMap = isRecord(route.serializers?.sse)
            ? (route.serializers.sse as Readonly<Record<string, CompiledResponseSerializer>>)
            : undefined;
          const sseValidatorMap = isRecord(route.validators?.sse)
            ? (route.validators.sse as Readonly<Record<string, CompiledValueValidator>>)
            : undefined;
          for (const [evName, evSchema] of Object.entries(sseSchemaMap)) {
            eventEncoders.set(
              evName,
              buildChunkJsonEncoder(
                typeof sseSerializerMap?.[evName] === "function" ? sseSerializerMap[evName] : undefined,
                typeof sseValidatorMap?.[evName] === "function" ? sseValidatorMap[evName] : undefined,
                evSchema,
                route.schemaKinds?.sse,
              ),
            );
          }
          return {
            kind: "sse",
            encodeFrame: (item: unknown) => {
              if (!isRecord(item) || typeof item["event"] !== "string" || !("data" in item)) {
                throw new BunNativeApplicationError("Response validation failed", {
                  status: 500,
                  code: "RESPONSE_VALIDATION_ERROR",
                });
              }
              const evName = item["event"];
              if (evName === "__error") {
                throw new BunNativeApplicationError("Response validation failed", {
                  status: 500,
                  code: "RESPONSE_VALIDATION_ERROR",
                });
              }
              const encodeJson = eventEncoders.get(evName);
              if (!encodeJson) {
                throw new BunNativeApplicationError("Response validation failed", {
                  status: 500,
                  code: "RESPONSE_VALIDATION_ERROR",
                });
              }
              const evId = typeof item["id"] === "string" ? item["id"] : undefined;
              const evRetry = typeof item["retry"] === "number" ? item["retry"] : undefined;
              const json = encodeJson(item["data"]);
              return isPromiseLike(json)
                ? json.then((s) => formatSseText(s, evName, evId, evRetry))
                : formatSseText(json, evName, evId, evRetry);
            },
          };
        }
        return undefined;
      })();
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
      const needsRawHeadersObject =
        validateHeaders !== undefined
        || policies.length > 0
        || needsFastContext
        || !directEligible
        || (handlerReadsHeaders && staticHeadersDecoder === undefined);
      const handlerReadsCookie = route.inputFields === undefined || route.inputFields.includes("cookie");
      const needsRawCookieObject =
        validateCookie !== undefined
        || policies.length > 0
        || needsFastContext
        || !directEligible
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

      const serializeCheckedContextFreeOutput = (
        output: unknown,
        request: Request,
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
              }), undefined, request, undefined);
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
            }), undefined, request, undefined);
          }
          return new Response(request.method === "HEAD" ? null : jsonBody, STATIC_200_JSON_INIT);
        }
        return validateAndSerializeOutput(output, READONLY_EMPTY_SET_STATE, request, undefined);
      };

      const serializeContextFreeSingleOutput: (
        output: unknown,
        request: Request,
      ) => Response | Promise<Response> = hasUncheckedResponse
        ? serializeUncheckedContextFreeOutput
        : serializeCheckedContextFreeOutput;

      const finishContextFreeDirectOutput: (
        rawOutput: unknown,
        request: Request,
      ) => Response | Promise<Response> = routeEffect === undefined
        ? serializeContextFreeSingleOutput
        : (rawOutput: unknown, request: Request): Response | Promise<Response> => {
            try {
              const evaluated = runCompiledEffectSyncOrAsync(rawOutput, routeEffect, options.effectRuntime);
              if (isPromiseLike(evaluated)) {
                return evaluated.then(
                  (resolved) => serializeContextFreeSingleOutput(resolved, request),
                  (error: unknown) => mapFailure(error, undefined, request, undefined),
                );
              }
              return serializeContextFreeSingleOutput(evaluated, request);
            } catch (error) {
              return mapFailure(error, undefined, request, undefined);
            }
          };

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
        headers: Record<string, string>,
        cookie: Record<string, string>,
        handlerHeaders: Record<string, unknown>,
        handlerCookie: Record<string, unknown>,
      ): Response | Promise<Response> => {
        if (validateParams && !validateParams(params)) {
          return mapFailure(new Error("Invalid path parameters"), "VALIDATION", request, undefined);
        }
        if (validateQuery && !validateQuery(query)) {
          return mapFailure(new Error("Invalid query parameters"), "VALIDATION", request, undefined);
        }
        if (validateHeaders && !validateHeaders(headers)) {
          return mapFailure(new Error("Invalid request headers"), "VALIDATION", request, undefined);
        }
        if (validateCookie && !validateCookie(cookie)) {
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
          const invokerCtx = { request, params, query, body, headers: handlerHeaders, cookie: handlerCookie, set };
          return dispatchFastHandler(request, invokerCtx, set, undefined);
        }

        const baseCtx: BunNativeHttpContext = { request, params, query, body, headers, cookie, set };
        const afterContextResolved = (resolvedReqCtx: unknown): Response | Promise<Response> => {
          const invokerCtx = {
            request,
            params,
            query,
            body,
            headers: handlerHeaders,
            cookie: handlerCookie,
            context: resolvedReqCtx,
            set,
          };
          if (routeRequiresAuthHook && options.authorizeRoute && (route.auth === "authenticated" || route.auth === "permission")) {
            try {
              const authOutcome = options.authorizeRoute({
                method: route.method,
                path,
                auth: route.auth,
                ...(route.permission === undefined ? {} : { permission: route.permission }),
                request,
                requestContext: resolvedReqCtx,
              });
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
        headers: Record<string, string>,
        cookie: Record<string, string>,
        handlerHeaders: Record<string, unknown>,
        handlerCookie: Record<string, unknown>,
      ): Response | Promise<Response> => {
        if (!hasPendingWorkTracking) {
          return executeFastSyncOrAsync(request, params, query, body, headers, cookie, handlerHeaders, handlerCookie);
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
          const outcome = executeFastSyncOrAsync(request, params, query, body, headers, cookie, handlerHeaders, handlerCookie);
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
        headers: Record<string, string>,
        cookie: Record<string, string>,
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
        const httpCtx: BunNativeHttpContext = { request, params, query, body, headers, cookie, set };

        try {
          if (validateParams && !validateParams(params)) {
            return await mapFailure(new Error("Invalid path parameters"), "VALIDATION", request, undefined);
          }
          if (validateQuery && !validateQuery(query)) {
            return await mapFailure(new Error("Invalid query parameters"), "VALIDATION", request, undefined);
          }
          if (validateHeaders && !validateHeaders(headers)) {
            return await mapFailure(new Error("Invalid request headers"), "VALIDATION", request, undefined);
          }
          if (validateCookie && !validateCookie(cookie)) {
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

          if (routeRequiresAuthHook && options.authorizeRoute && (route.auth === "authenticated" || route.auth === "permission")) {
            await options.authorizeRoute({
              method: route.method,
              path,
              auth: route.auth,
              ...(route.permission === undefined ? {} : { permission: route.permission }),
              request,
              requestContext,
            });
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
        && !needsRawHeadersObject
        && staticCookieDecoder === undefined
        && !needsRawCookieObject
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

      const ultraZeroArgExecuteRoute = (request: Request): Response | Promise<Response> => {
        try {
          const rawResult = zeroArgInvoker!(directController!, directMethod as () => unknown);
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

      const ultraParamsOnlyExecuteRoute = (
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
              (resolved) => finishContextFreeDirectOutput(resolved, request),
              (error: unknown) => mapFailure(error, undefined, request, undefined),
            );
          }
          return finishContextFreeDirectOutput(rawResult, request);
        } catch (error) {
          return mapFailure(error, undefined, request, undefined);
        }
      };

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
              (resolved) => finishContextFreeDirectOutput(resolved, request),
              (error: unknown) => mapFailure(error, undefined, request, undefined),
            );
          }
          return finishContextFreeDirectOutput(rawResult, request);
        } catch (error) {
          return mapFailure(error, undefined, request, undefined);
        }
      };

      const ultraJsonBodyOnlyExecuteRoute = (request: Request): Response | Promise<Response> =>
        request.json().then(
          (parsedBody: unknown) => dispatchUltraJsonBody(request, parsedBody),
          (parseError: unknown) => {
            if (isEmptyBodyJsonSyntaxError(parseError) && !isJsonContentTypeHeader(request.headers.get("content-type"))) {
              return dispatchUltraJsonBody(request, undefined);
            }
            return mapFailure(parseError, "PARSE", request, undefined);
          },
        );

      const generalExecuteRoute = (
        request: Request,
        preExtractedParams: Readonly<Record<string, string>> = EMPTY_STRING_RECORD,
        server?: BunServerTimeoutLike,
      ): Response | Promise<Response> => {
        let params: Record<string, unknown>;
        if (staticParamsDecoder !== undefined) {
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

        const headers: Record<string, string> = needsRawHeadersObject ? parseHeadersObject(request.headers) : EMPTY_STRING_RECORD;
        let handlerHeaders: Record<string, unknown> = headers;
        if (staticHeadersDecoder !== undefined) {
          const decoded = staticHeadersDecoder(needsRawHeadersObject ? headers : request.headers);
          if (decoded === undefined) {
            return mapFailure(INVALID_HEADERS_ERROR, "VALIDATION", request, undefined);
          }
          handlerHeaders = decoded;
        }

        const cookie: Record<string, string> = needsRawCookieObject ? parseCookies(request.headers.get("cookie")) : EMPTY_STRING_RECORD;
        let handlerCookie: Record<string, unknown> = cookie;
        if (staticCookieDecoder !== undefined) {
          const decoded = staticCookieDecoder(needsRawCookieObject ? cookie : request.headers.get("cookie"));
          if (decoded === undefined) {
            return mapFailure(INVALID_COOKIE_ERROR, "VALIDATION", request, undefined);
          }
          handlerCookie = decoded;
        }

        if (!parseBodyEnabled) {
          return directEligible
            ? executeFastRoute(request, params, query, undefined, headers, cookie, handlerHeaders, handlerCookie)
            : executeGovernedPipeline(request, params, query, undefined, headers, cookie, handlerHeaders, handlerCookie, server);
        }

        const dispatchWithBody = (parsedBody: unknown): Response | Promise<Response> =>
          directEligible
            ? executeFastRoute(request, params, query, parsedBody, headers, cookie, handlerHeaders, handlerCookie)
            : executeGovernedPipeline(request, params, query, parsedBody, headers, cookie, handlerHeaders, handlerCookie, server);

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

      const ignoresPreExtractedParams = canUseUltraZeroArgRoute || canUseUltraJsonBodyOnlyRoute;
      const rawExecuteRoute: (
        request: Request,
        preExtractedParams?: Readonly<Record<string, string>>,
        server?: BunServerTimeoutLike,
      ) => Response | Promise<Response> = canUseUltraZeroArgRoute
        ? ultraZeroArgExecuteRoute
        : canUseUltraParamsOnlyRoute
          ? ultraParamsOnlyExecuteRoute
          : canUseUltraJsonBodyOnlyRoute
            ? ultraJsonBodyOnlyExecuteRoute
            : generalExecuteRoute;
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
    const withFallback: Record<string, (request: Request, server?: BunServerTimeoutLike) => Response | Promise<Response>> = { ...publicHandlers };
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
