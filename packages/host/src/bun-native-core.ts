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
  createMemoryHttpPenaltyLockoutStore,
  createMemoryHttpRateLimitStore,
  createOutcomePenaltyLockoutStore,
  type HttpCacheEntry,
  type HttpCacheStore,
  type HttpPenaltyLockoutStatus,
  type HttpPenaltyLockoutStore,
  type HttpRateLimitResult,
  type HttpRateLimitStore,
  type OutcomePenaltyLockoutStore,
} from "./http-policy-stores.js";
import {
  createBodyLimitPolicy,
  createHttpPolicySuite,
  createPenaltyLockoutPolicy,
  type BodyLimitPolicyOptions,
  type BuiltinHttpPolicyDeclaration,
  type HttpPolicySuiteOptions,
  type PenaltyLockoutPolicyOptions,
  type PenaltyLockoutScopeMode,
  type StandalonePenaltyLockoutPolicyOptions,
} from "./http-policy-suite.js";
import {
  IDEMPOTENT_REPLAY_HEADER,
  type ModuleCommandGovernanceOptions,
} from "./module-command-governance.js";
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
  createMemoryHttpPenaltyLockoutStore,
  createMemoryHttpRateLimitStore,
  createOtlpHttpTelemetryObserver,
  createOutcomePenaltyLockoutStore,
  createPenaltyLockoutPolicy,
  createPostgresHttpPolicyStores,
  createSupaCloudRequestContext,
  createSupAuthRequestContext,
  EXECUTION_ID_HEADER,
  HTTP_POLICY_STORE_SQL,
  HttpPolicyConfigurationError,
  httpRequestId,
  httpTraceContext,
  IDEMPOTENCY_KEY_HEADER,
  IDEMPOTENT_REPLAY_HEADER,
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
  type HttpPenaltyLockoutStatus,
  type HttpPenaltyLockoutStore,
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
  type OutcomePenaltyLockoutStore,
  type PenaltyLockoutPolicyOptions,
  type PenaltyLockoutScopeMode,
  type PublicApplicationError,
  type StandalonePenaltyLockoutPolicyOptions,
  type SupaCloudRequestContext,
  type SupAuthAccess,
  type SupAuthContextOptions,
  type SupAuthIdentity,
  type SupAuthRequestContext,
  type TrustedRequestIdentity,
};

import { parseCookieHeader } from "./router.js";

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
    requestContext?: unknown,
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
  /** Declarative module-wide command governance assembling single-transaction execution & Idempotency-Key replay across all registered modules. */
  readonly moduleCommandGovernance?: ModuleCommandGovernanceOptions<unknown>;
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
   * Enforce strict production startup invariants: compiled static route registration,
   * static AOT route/job validators (`requireStaticValidators` defaults to `true`),
   * configured `authorizeRoute` for non-command routes requiring authentication/permissions,
   * and configured durable `jobExecutor` when modules declare background jobs.
   */
  readonly production?: boolean;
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
export const JSON_CONTENT_TYPE_HEADERS = { "content-type": "application/json" } as const;
const TEXT_CONTENT_TYPE_HEADERS = { "content-type": "text/plain;charset=utf-8" } as const;
export const STATIC_200_JSON_INIT: ResponseInit = Object.freeze({ status: 200, headers: JSON_CONTENT_TYPE_HEADERS });
const STATIC_200_TEXT_INIT: ResponseInit = Object.freeze({ status: 200, headers: TEXT_CONTENT_TYPE_HEADERS });
const STATIC_200_EMPTY_INIT: ResponseInit = Object.freeze({ status: 200 });
const STATIC_204_EMPTY_INIT: ResponseInit = Object.freeze({ status: 204 });
const STATIC_400_JSON_INIT: ResponseInit = Object.freeze({ status: 400, headers: JSON_CONTENT_TYPE_HEADERS });
export const STATIC_404_JSON_INIT: ResponseInit = Object.freeze({ status: 404, headers: JSON_CONTENT_TYPE_HEADERS });
const STATIC_422_JSON_INIT: ResponseInit = Object.freeze({ status: 422, headers: JSON_CONTENT_TYPE_HEADERS });
const STATIC_500_JSON_INIT: ResponseInit = Object.freeze({ status: 500, headers: JSON_CONTENT_TYPE_HEADERS });
const STATIC_400_PARSE_BODY = '{"ok":false,"code":"PARSE_ERROR","message":"Request body could not be parsed"}';
const STATIC_400_IDEMPOTENCY_BODY = '{"ok":false,"code":"IDEMPOTENCY_KEY_REQUIRED","message":"A valid Idempotency-Key header is required"}';
export const STATIC_404_NOT_FOUND_BODY = '{"ok":false,"code":"NOT_FOUND","message":"Route not found"}';
export const STATIC_405_METHOD_NOT_ALLOWED_BODY = '{"ok":false,"code":"METHOD_NOT_ALLOWED","message":"Method not allowed"}';
const STATIC_422_VALIDATION_BODY = '{"ok":false,"code":"VALIDATION_ERROR","message":"Request validation failed"}';
export const SHARED_STREAM_ENCODER = new TextEncoder();
export const SSE_CONNECTED_BYTES = SHARED_STREAM_ENCODER.encode(": connected\n\n");
export const SSE_KEEPALIVE_BYTES = SHARED_STREAM_ENCODER.encode(": keepalive\n\n");
const STATIC_500_RESPONSE_VALIDATION_BODY = '{"ok":false,"code":"RESPONSE_VALIDATION_ERROR","message":"Response validation failed"}';
const STATIC_500_INTERNAL_BODY = '{"ok":false,"code":"INTERNAL_ERROR","message":"Internal Server Error"}';
export const EMPTY_STRING_RECORD: Record<string, string> = Object.freeze({});
export const EMPTY_UNKNOWN_RECORD: Record<string, unknown> = Object.freeze({});
export const READONLY_EMPTY_SET_STATE: { status?: number; headers: Record<string, string | number | string[]> } =
  Object.freeze({ headers: EMPTY_STRING_RECORD });
export const INVALID_PARAMS_ERROR = Object.freeze(new Error("Invalid path parameters"));
export const INVALID_QUERY_ERROR = Object.freeze(new Error("Invalid query parameters"));
export const INVALID_HEADERS_ERROR = Object.freeze(new Error("Invalid request headers"));
export const INVALID_COOKIE_ERROR = Object.freeze(new Error("Invalid request cookies"));
export const INVALID_BODY_ERROR = Object.freeze(new Error("Invalid request body"));

export function isJsonContentTypeHeader(contentType: string | null): boolean {
  return contentType !== null && (contentType.includes("application/json") || contentType.includes("+json"));
}

export function isEmptyBodyJsonSyntaxError(error: unknown): boolean {
  return error instanceof SyntaxError && error.message === "Unexpected end of JSON input";
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return value instanceof Promise;
}

export function hasAnyOwnKey(record: Record<string, string | number | string[]>): boolean {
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

export function isStandardSchema(candidate: unknown): candidate is StandardSchemaV1Like {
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

export function isTypeBoxSchema(candidate: unknown): candidate is TSchema {
  if (!isRecord(candidate)) return false;
  if (TYPEBOX_KIND in candidate || "~kind" in candidate) return true;
  return [
    "type", "properties", "patternProperties", "required", "items", "prefixItems",
    "anyOf", "oneOf", "allOf", "not", "enum", "const", "$ref",
  ].some((key) => key in candidate);
}

export function isOpaqueRuntimeSchema(candidate: unknown): boolean {
  if (!isRecord(candidate)) return false;
  const kind = candidate["~kind"] ?? (candidate as Record<symbol, unknown>)[TYPEBOX_KIND];
  if (kind === "Unknown" || kind === "Any") return true;
  if ("~standard" in candidate) return false;
  return Object.keys(candidate).length === 0;
}

export function hasTypeBoxCodec(candidate: unknown, seen = new WeakSet<object>()): boolean {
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

export function compileValidator(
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

export function compileResponseValidator(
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

export interface ResponseSchemaEntry {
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

export function cleanResponseValue(schema: TSchema | undefined, value: unknown): unknown {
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

export interface ResponseSerializerMapEntry {
  readonly exact: ReadonlyMap<number, CompiledResponseSerializer>;
  readonly families: ReadonlyMap<number, CompiledResponseSerializer>;
  readonly defaultSerializer: CompiledResponseSerializer | undefined;
}

export function compileResponseMap(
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

export function compileResponseSerializerMap(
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

export function resolveResponseValidator(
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

export function resolveResponseSerializer(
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

export function joinPaths(prefix: string, path: string): string {
  const joined = `${prefix}/${path}`.replace(/\/{2,}/gu, "/");
  return joined.length > 1 ? joined.replace(/\/+$/u, "") : joined;
}

export type HttpStringTransformKind = "number" | "integer" | "boolean" | "array" | "json-object" | "string";

export function inferHttpSchemaCoercePlan(schema: unknown): {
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

export function parseQueryParams(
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

export function applyParamTransforms(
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

export function parseCookies(header: string | null): Record<string, string> {
  return parseCookieHeader(header);
}

export function parseHeadersObject(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

export class LazyBunNativeHttpContext implements BunNativeHttpContext {
  readonly request: Request;
  readonly params: Record<string, unknown>;
  readonly query: Record<string, unknown>;
  readonly body: unknown;
  readonly context?: unknown;
  readonly set: {
    status?: number;
    headers: Record<string, string | number | string[]>;
    cookie?: Record<string, unknown>;
  };
  #headers: Record<string, string> | undefined;
  #cookie: Record<string, string> | undefined;

  constructor(
    request: Request,
    params: Record<string, unknown>,
    query: Record<string, unknown>,
    body: unknown,
    set: { status?: number; headers: Record<string, string | number | string[]>; cookie?: Record<string, unknown> },
    preparsedHeaders: Record<string, string> | undefined,
    preparsedCookie: Record<string, string> | undefined,
    context?: unknown,
  ) {
    this.request = request;
    this.params = params;
    this.query = query;
    this.body = body;
    this.set = set;
    this.#headers = preparsedHeaders;
    this.#cookie = preparsedCookie;
    if (context !== undefined) {
      this.context = context;
    }
  }

  get headers(): Record<string, string> {
    let resolved = this.#headers;
    if (resolved === undefined) {
      resolved = parseHeadersObject(this.request.headers);
      this.#headers = resolved;
    }
    return resolved;
  }

  get cookie(): Record<string, string> {
    let resolved = this.#cookie;
    if (resolved === undefined) {
      resolved = parseCookies(this.request.headers.get("cookie"));
      this.#cookie = resolved;
    }
    return resolved;
  }
}

export class NativeRouteAuthContext implements BunNativeRouteAuthContext {
  readonly method: BunNativeCompiledRoute["method"];
  readonly path: string;
  readonly auth: "authenticated" | "permission";
  readonly permission?: string;
  readonly request: Request;
  readonly requestContext: unknown;

  constructor(
    method: BunNativeCompiledRoute["method"],
    path: string,
    auth: "authenticated" | "permission",
    permission: string | undefined,
    request: Request,
    requestContext: unknown,
  ) {
    this.method = method;
    this.path = path;
    this.auth = auth;
    if (permission !== undefined) {
      this.permission = permission;
    }
    this.request = request;
    this.requestContext = requestContext;
  }
}

export function createRouteAuthContextFactory(
  method: BunNativeCompiledRoute["method"],
  path: string,
  auth: "authenticated" | "permission",
  permission: string | undefined,
): (request: Request, requestContext: unknown) => NativeRouteAuthContext {
  const proto = Object.create(NativeRouteAuthContext.prototype, {
    method: { value: method, enumerable: true, writable: false, configurable: false },
    path: { value: path, enumerable: true, writable: false, configurable: false },
    auth: { value: auth, enumerable: true, writable: false, configurable: false },
    ...(permission !== undefined
      ? { permission: { value: permission, enumerable: true, writable: false, configurable: false } }
      : {}),
  }) as NativeRouteAuthContext;

  function BoundRouteAuthContext(
    this: { request: Request; requestContext: unknown },
    request: Request,
    requestContext: unknown,
  ): void {
    this.request = request;
    this.requestContext = requestContext;
  }
  BoundRouteAuthContext.prototype = proto;
  const Ctor = BoundRouteAuthContext as unknown as new (
    request: Request,
    requestContext: unknown,
  ) => NativeRouteAuthContext;
  return (request: Request, requestContext: unknown): NativeRouteAuthContext =>
    new Ctor(request, requestContext);
}

export function extractPathname(url: string): string {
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

export function once(next: () => unknown | Promise<unknown>): () => unknown | Promise<unknown> {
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

export function descriptorPipeline(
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

export function composeCommandExecutors(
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

export function createNativeCommandExecutor(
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

export function resolveCompiledCommand(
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

export function stringifySetHeaders(setHeaders: Record<string, string | number | string[]>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key in setHeaders) {
    if (Object.prototype.hasOwnProperty.call(setHeaders, key)) {
      const val = setHeaders[key];
      if (val !== undefined) out[key] = Array.isArray(val) ? val.join(", ") : String(val);
    }
  }
  return out;
}

export function withDefaultContentType(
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

export function mergeSetHeadersOntoResponse(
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

export function attachCorrelationHeaders(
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

export function serializeResultToResponse(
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

export const ALL_BUN_HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const;

export interface CompiledPatternSegment {
  readonly kind: "static" | "param" | "wildcard";
  readonly value: string;
}

export interface RegisteredNativeRoute {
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

export function comparePatternRouteSpecificity(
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

export function parseRouteSegments(path: string): {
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

export function matchRouteSegments(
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

export function resolveBunServe(): BunServeFn {
  const runtime = (globalThis as unknown as { Bun?: { serve?: BunServeFn } }).Bun;
  if (!runtime?.serve) {
    throw new Error("SupaCloud Bun native host requires Bun.serve");
  }
  return runtime.serve.bind(runtime);
}

export function readBunNativeParams(request: Request): Readonly<Record<string, string>> | undefined {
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

export function hasOnlyNamedParamDynamicSegments(segments: readonly CompiledPatternSegment[]): boolean {
  let paramCount = 0;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (!segment) continue;
    if (segment.kind === "wildcard") return false;
    if (segment.kind === "param") paramCount += 1;
  }
  return paramCount > 0;
}

export function isPureZeroCoerceStringParamsSchema(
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

export function canUseDirectRoute(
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

export function isSingleStreamSchema(candidate: unknown): boolean {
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

export function isStreamIterableOutput(value: unknown): value is AsyncIterable<unknown> | Iterable<unknown> {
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

export function openStreamIterator(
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

export function formatSanitizedSseErrorFrame(error: unknown): string {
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

export function hasDeclaredBodyContract(route: BunNativeCompiledRoute): boolean {
  return route.body !== undefined
    || route.schemaKinds?.body !== undefined
    || route.validators?.body !== undefined;
}

export function shouldParseRequestBody(route: BunNativeCompiledRoute): boolean {
  if (route.parse === "none") return false;
  if (route.method === "GET" || route.method === "HEAD" || route.method === "OPTIONS") return false;
  if (route.method === "DELETE" && route.allowDeleteBody !== true && !hasDeclaredBodyContract(route)) {
    return false;
  }
  return true;
}

export function validateNativeIdempotencyHeader(request: Request): BunNativeApplicationError | undefined {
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


export function assertNativeRouteSchemaContracts(
  route: BunNativeCompiledRoute,
  path: string,
  requireStaticValidators: boolean | undefined,
  decoders: {
    readonly staticParamsDecoder: CompiledParamsDecoder | undefined;
    readonly staticQueryDecoder: CompiledQueryDecoder | undefined;
    readonly staticHeadersDecoder: CompiledHeadersDecoder | undefined;
    readonly staticCookieDecoder: CompiledCookieDecoder | undefined;
  },
): void {
  const { staticParamsDecoder, staticQueryDecoder, staticHeadersDecoder, staticCookieDecoder } = decoders;
  const options = { requireStaticValidators };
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

}

export function compileNativeRouteStreamFramePlan(
  route: BunNativeCompiledRoute,
  shouldNormalizeResponse: boolean,
  shouldCleanResponseFallback: boolean,
): { readonly kind: "sse" | "ndjson"; readonly encodeFrame: (item: unknown) => string | Promise<string> } | undefined {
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
  return streamFramePlan;
}
