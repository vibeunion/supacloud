import { Elysia, ElysiaStatus, setupTypebox, Validator, type AnyElysia, type Context, type StatusMap } from "elysia";
import type { TSchema } from "typebox";
import type {
  CommandRuntimeAudit,
  CommandRuntimeAuthorizer,
  CommandRuntimeGovernance,
  CommandRuntimeInvocation,
  CommandRuntimeMiddleware,
} from "@supacloud/app";
import { requireFeatureRequestContext } from "@supacloud/app";
import { composeAspects as composeApplicationAspects, invokeAspect, freezeAspectData } from "@supacloud/app/execution";
import { PendingWorkRegistry, PendingWorkTimeoutError, PendingWorkCapacityError } from "@supacloud/app/pending-work";
import { commandFailureMetadata, decodeCommandPreview, type CommandPreview, type ErrorMetadata } from "@supacloud/contracts";
import {
  commandErrorCode,
  commandErrorStatus,
  isNonRetryableAspectProtocolError,
  resolveAspectHttpError,
  type AspectHttpErrorDetail,
  type AspectHttpErrorResolution,
  type AspectProtocolErrorCode,
} from "./command-errors";
import { compileHttpPolicies, type HttpPolicyRegistry } from "./http-policy";
import {
  ApplicationError,
  createSupaCloudRequestContext,
  EXECUTION_ID_HEADER,
  httpRequestId,
  IDEMPOTENCY_KEY_HEADER,
  isPublicApplicationError,
  requireTrustedIdentity,
  VERIFIED_JWT_SUBJECT_HEADER,
  type ApplicationErrorOptions,
  type PublicApplicationError,
  type SupaCloudRequestContext,
  type TrustedRequestIdentity,
} from "./runtime-core";
export {
  ApplicationError,
  commandErrorCode,
  commandErrorStatus,
  createSupaCloudRequestContext,
  EXECUTION_ID_HEADER,
  httpRequestId,
  IDEMPOTENCY_KEY_HEADER,
  isNonRetryableAspectProtocolError,
  requireTrustedIdentity,
  resolveAspectHttpError,
  VERIFIED_JWT_SUBJECT_HEADER,
};
export type {
  ApplicationErrorOptions,
  AspectHttpErrorDetail,
  AspectHttpErrorResolution,
  AspectProtocolErrorCode,
  PublicApplicationError,
  SupaCloudRequestContext,
  TrustedRequestIdentity,
};
export { HttpPolicyConfigurationError } from "./http-policy";
export type { HttpPolicy, HttpPolicyContext, HttpPolicyResponseContext, HttpPolicyDeclaration, HttpPolicyRegistry } from "./http-policy";
export { createBodyLimitPolicy, createHttpPolicySuite } from "./http-policy-suite";
export type { BodyLimitPolicyOptions, HttpPolicySuiteOptions, BuiltinHttpPolicyDeclaration } from "./http-policy-suite";
export { createMemoryHttpRateLimitStore, createMemoryHttpCacheStore } from "./http-policy-stores";
export type { HttpRateLimitStore, HttpRateLimitResult, HttpCacheStore, HttpCacheEntry } from "./http-policy-stores";
export { createPostgresHttpPolicyStores, HTTP_POLICY_STORE_SQL } from "./http-policy-postgres";
export type { HttpPolicyDatabase } from "./http-policy-postgres";
export { createHttpTelemetry, createOtlpHttpTelemetryObserver, httpTraceContext } from "./http-telemetry";
export type { HttpTelemetryEvent, HttpTelemetryObserver, HttpTraceContext } from "./http-telemetry";
import { executionTrace, observeExecution, type ExecutionObserver } from "./execution";
import {
  createSchemaDecoder,
  responseSchemaForStatus,
  responseStatusDeclared,
  responseStatusOf,
  SchemaContractError,
  toElysiaRouteSchema,
} from "./schema_contract";
import {
  createDocumentationPlugin,
  type ApplicationDocumentationOptions,
} from "./documentation";
import {
  runCompiledEffect,
  type CompiledEffectDescriptor,
  type SupaCloudEffectRuntime,
} from "./effect";

// Compiled route schemas may not retain a `t` import after bundling.
setupTypebox();

export type { ExecutionEvent, ExecutionObserver } from "./execution";
export { bindCompiledCommand } from "./command-binding";
export type {
  CompiledCommandBinding,
  CompiledCommandBindingOptions,
  CompiledCommandCallContext,
} from "./command-binding";
export {
  createSchemaDecoder,
  assertResponseStatusDeclared,
  defineElysiaRoute,
  defineJsonContract,
  defineRouteContract,
  registerElysiaRoute,
  responseSchemaForStatus,
  responseStatusDeclared,
  responseStatusOf,
  SchemaContractError,
  toElysiaRouteSchema,
} from "./schema_contract";
export {
  createDefaultEffectRuntime,
  createEffectRuntimeFromLayer,
  EffectApplicationError,
  mergeStandardEffectErrors,
  runCompiledEffect,
  STANDARD_EFFECT_ERRORS,
} from "./effect";
export type { CompiledEffectDescriptor, CompiledEffectError, SupaCloudEffectRuntime } from "./effect";
export {
  computeJobBackoffMs,
  createInMemoryModelDatabase,
  createJobSlicePort,
  createLiteDevHost,
  createLiteModelBridge,
  createMembersSlicePort,
  createModelHost,
  createModelSlicePort,
  createStaticModelDelegateMap,
  createTxCommandPort,
  startJobSliceWorkerLoop,
  verifyModelHostRole,
} from "./model-host";
export type {
  InMemoryModelDatabaseOptions,
  JobSliceCommandConstructor,
  JobSlicePort,
  JobSlicePortOptions,
  JobSliceProcessDueResult,
  JobSliceRunRow,
  JobSliceStatus,
  JobSliceStoreTx,
  JobWorkerLoopHandle,
  LiteDevHostOptions,
  LiteModelBridgeOptions,
  MembersSliceCommandConstructor,
  MembersSlicePort,
  MembersSlicePortOptions,
  MembersSliceRole,
  MembersSliceRow,
  MembersSliceStatus,
  MembersSliceStoreTx,
  ModelDelegateMapOptions,
  ModelHostActor,
  ModelHostContextBinding,
  ModelHostDatabaseFacade,
  ModelHostIdentityAuthority,
  ModelHostOptions,
  ModelHostPool,
  ModelHostPrincipal,
  ModelHostScopedDatabase,
  ModelHostWorkerClaim,
  ModelSliceCommandConstructor,
  ModelSliceCommandInstance,
  ModelSliceConfirmedReceipt,
  ModelSlicePort,
  ModelSlicePortOptions,
  ModelSliceReadDelegate,
  TxCommandSlicePort,
  TxCommandSlicePortOptions,
} from "./model-host";
export { createZenStackReadPlugin } from "./zenstack-read";
export type {
  ZenStackReadAdapterOptions,
  ZenStackReadIdentityBinding,
  ZenStackReadInput,
  ZenStackReadModels,
  ZenStackReadOperation,
  ZenStackReadResource,
} from "./zenstack-read";
export type {
  ElysiaRouteContext,
  ElysiaRouteDefinition,
  ElysiaRouteHandler,
  ElysiaRouteSchema,
  ResponseMapSelector,
  RouteContractSchemas,
  SchemaDecoderOptions,
  SchemaNormalizeMode,
} from "./schema_contract";
export { createPersistentCommandAdapter, type PersistentCommandHandler } from "./persistent-command";
export { createTransactionalCommandGovernance } from "./transactional-command";
export type { TransactionalCommandGovernanceOptions } from "./transactional-command";
export { createDocumentationPlugin } from "./documentation";
export type {
  ApplicationDocumentationOptions,
  DocumentationSource,
  GraphqlDocumentationOptions,
  OpenApiDocumentationOptions,
} from "./documentation";
export { createSupaCloudFramework } from "./framework";
export type { SupaCloudFrameworkOptions } from "./framework";

// ---------------------------------------------------------------------------
// Compiled module contract (mirrors @supacloud/compiler output)
// ---------------------------------------------------------------------------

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

export interface CompiledRoute {
  parse?: "none";
  allowDeleteBody?: true;
  /** Compiler-emitted route title, exposed as the OpenAPI operation summary. */
  title?: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS";
  path: string;
  /** Method name on the controller instance. */
  handler: string;
  /** Static metadata preserved by the compiler; HTTP policies are adapter-owned. */
  data?: Record<string, unknown>;
  /** TypeBox schema; validation is enabled only when the field is present. */
  body?: unknown;
  params?: unknown;
  query?: unknown;
  headers?: unknown;
  cookie?: unknown;
  /** Optional build-time static TypeBox Code() guards for zero-eval AOT hosts. */
  validators?: CompiledRouteValidators;
  decoders?: CompiledRouteDecoders;
  serializers?: CompiledRouteSerializers;
  /** Compiler-selected request fields passed to positional route invokers. */
  inputFields?: readonly ("body" | "params" | "query" | "headers" | "cookie" | "context")[];
  /** @deprecated Use `responses` with an explicit HTTP status map. */
  response?: unknown;
  responses?: Record<string | number, unknown>;
  sse?: unknown;
  ndjson?: unknown;
  effect?: CompiledEffectDescriptor;
  /** Compile-time ownership and transport classification for the route boundary. */
  contract?: {
    body?: "framework" | "domain";
    response?: "framework" | "trusted-json" | "native-json" | "binary" | "stream";
    evidence?: string;
  };
  /** Whether each declared schema is concrete or intentionally opaque. */
  schemaKinds?: Partial<Record<"body" | "params" | "query" | "headers" | "cookie" | "response" | "sse" | "ndjson", "opaque" | "declared">>;
  /** True when the handler returns a native Response rather than a framework value. */
  nativeResponse?: boolean;
  /** Compiler-emitted positional invoker. */
  invoker?: <Controller extends CompiledControllerInvokerTarget>(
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
  /** Compiler-emitted Elysia-context invoker for routes without SupaCloud stages. */
  directInvoker?: <Controller extends CompiledControllerInvokerTarget>(controller: Controller, context: unknown) => Promise<unknown> | unknown;
  /** Generated invoker accepting a controller and method validated at registration. */
  directInvokerFast?: (
    controller: Record<string, unknown>,
    handler: (...args: unknown[]) => unknown,
    context: unknown,
  ) => unknown | Promise<unknown>;
  /** Zero-argument fast invoker for handlers without request parameters. */
  directInvokerZeroArg?: (controller: Record<string, unknown>, handler: () => unknown) => unknown | Promise<unknown>;
  /** Positional fast invoker avoiding intermediate request context allocation. */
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
  /** True when directInvokerPositional reads only scalar params[key] fields and never exposes the params record. */
  positionalParamsScalarOnly?: boolean;
  /** Compiler-selected execution plan. Older artifacts default to the full pipeline. */
  executionMode?: "direct" | "pipeline";
  /** Class name of the @Command explicitly bound to this route. */
  command?: string;
  /** Required built-in permission declared on the route or its governed command. */
  permission?: string;
  /** Explicit auth classification for this route. */
  auth?: "public" | "authenticated" | "permission";
  /** Transport-level idempotency contract, independent of route command binding. */
  idempotency?: "required" | "none";
  /** Statically generated route aspects. */
  aspects?: ApplicationAspect[];
  aspectPipeline?: ApplicationAspectPipeline;
}

/**
 * The generated invoker validates the controller at runtime, while hand-written
 * descriptors often call a known method directly. Keep the target callable so
 * those descriptors retain useful contextual types without weakening the
 * compiled module contract to `any`.
 */
export type CompiledControllerInvokerTarget = Record<string, (...args: unknown[]) => unknown> & object;

export interface CompiledCommand {
  rpc?: string;
  branches?: readonly CompiledCommandBranch[];
  branchesFallback?: "reject" | "command";
  className: string;
  name: string;
  permission?: string;
  transaction?: "required" | "none" | string;
  audit?: string;
  idempotency?: "required" | "none" | string;
  tenantScope?: "required" | "none" | string;
  /** Statically generated command aspects. */
  aspects?: ApplicationAspect[];
  aspectPipeline?: ApplicationAspectPipeline;
}

export interface CompiledCommandBranch {
  when: string;
  rpc: string;
  transaction?: "required" | "none" | string;
  audit?: string;
  idempotency?: "required" | "none" | string;
  boundary?: "database" | "external";
}

export interface CompiledJob {
  className: string;
  name: string;
  serviceKey: string;
  scope: "application" | "request" | "job";
  /** TypeBox input schema emitted by the compiler. */
  input?: unknown;
  /** TypeBox output schema emitted by the compiler. */
  output?: unknown;
  schemaKinds?: Partial<Record<"input" | "output", "opaque" | "declared">>;
  validators?: CompiledJobValidators;
  mode?: "task" | "workflow";
  timeoutSec?: number;
  maxAttempts?: number;
  idempotency?: "required" | "none";
  tenantScope?: "required" | "none" | string;
  aspects?: ApplicationAspect[];
  aspectPipeline?: ApplicationAspectPipeline;
}

export interface CompiledController {
  /** Controller path prefix, e.g. "/cases". */
  path: string;
  /** Key of the controller instance on `services` or the request scope. */
  serviceKey: string;
  scope: "application" | "request" | "job";
  routes: CompiledRoute[];
}

export type CompiledRouteRegistrar = (controller: CompiledController, route: CompiledRoute, path: string) => void;

export interface CompiledModule {
  name: string;
  createServices(
    deps: Record<string, unknown>,
    imported: Record<string, Record<string, unknown>>,
  ): Record<string, unknown>;
  /** Initializes application-scoped instances owned by this module. */
  initializeServices?(services: Record<string, unknown>): Promise<void>;
  /** Destroys application-scoped instances owned by this module. */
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
  controllers: CompiledController[];
  /** Required for HTTP modules. Recompile artifacts when upgrading the adapter. */
  registerRoutes?(register: CompiledRouteRegistrar): void;
  commands?: CompiledCommand[];
  jobs?: CompiledJob[];
  /** Statically generated module aspects. */
  aspects?: ApplicationAspect[];
  aspectPipeline?: ApplicationAspectPipeline;
}

// ---------------------------------------------------------------------------
// Application options
// ---------------------------------------------------------------------------

export type RequestContextFactory = (
  request: Request,
) => unknown | Promise<unknown>;

export { createSupAuthRequestContext } from "./identity";
export type { SupAuthIdentity, SupAuthAccess, SupAuthRequestContext, SupAuthContextOptions } from "./identity";

const idempotencyKeyPattern = /^[A-Za-z0-9._:-]{1,512}$/;

export type CommandInvocation = CommandRuntimeInvocation<CompiledCommand>;

export type CommandExecutor = CommandRuntimeMiddleware<CommandInvocation>;

export { assertFeatureTransition } from "./feature";
export type { FeatureTransitionSpec } from "./feature";

export interface ApplicationAspectContext {
  kind: "route" | "command" | "job";
  name: string;
  input: unknown;
  request?: Request;
  requestContext?: unknown;
  scope?: Record<string, unknown>;
  services?: Record<string, unknown>;
  metadata?: unknown;
}

export type ApplicationAspect = (
  context: ApplicationAspectContext,
  next: () => unknown | Promise<unknown>,
) => unknown | Promise<unknown>;

/**
 * Compose the compiler-emitted aspect list into a deterministic onion chain.
 * The runtime only executes the functions it receives; it never discovers or
 * registers aspects.
 */
export function composeAspects(
  ...aspects: (ApplicationAspect | undefined | null)[]
): ApplicationAspect {
  const active = aspects.filter(
    (aspect): aspect is ApplicationAspect => typeof aspect === "function",
  );
  return composeApplicationAspects(...active);
}

function observedAspects(
  aspects: ApplicationAspect[],
  boundary: string,
  observer?: ExecutionObserver,
): ApplicationAspect {
  return composeAspects(...aspects.map((aspect, index): ApplicationAspect =>
    (context, next) => observeExecution(observer, {
      kind: context.kind,
      operation: context.name,
      stage: `${boundary}.aspect[${index}]:${aspect.name || "anonymous"}`,
      ...executionTrace(context.requestContext),
    }, () => aspect(context, next))));
}

export type ApplicationAspectPipeline = (
  context: ApplicationAspectContext,
  next: () => unknown | Promise<unknown>,
  observe?: (stage: string, run: () => unknown | Promise<unknown>) => unknown | Promise<unknown>,
) => unknown | Promise<unknown>;

function descriptorPipeline(
  descriptor: { aspects?: ApplicationAspect[]; aspectPipeline?: ApplicationAspectPipeline },
  boundary: string,
  observer?: ExecutionObserver,
): ApplicationAspect {
  const pipeline = descriptor.aspectPipeline;
  if (!pipeline) return observedAspects(descriptor.aspects ?? [], boundary, observer);
  return (context, next) => pipeline(context, next, observer
    ? (stage, run) => observeExecution(observer, {
      kind: context.kind, operation: context.name, stage: `${boundary}.${stage}`,
      ...executionTrace(context.requestContext),
    }, run)
    : undefined);
}

export type CommandAuthorizer = CommandRuntimeAuthorizer<CommandInvocation>;
export type CommandMiddleware = CommandRuntimeMiddleware<CommandInvocation>;
export type CommandAudit = CommandRuntimeAudit<CommandInvocation>;
export type CommandGovernance = CommandRuntimeGovernance<CommandInvocation>;

export interface CommandAuthorizationRequest {
  readonly principal: { readonly kind: "user" | "service"; readonly issuer: string; readonly subject: string };
  readonly applicationId: string;
  readonly domain: { readonly type: string; readonly id: string };
}

export interface CommandAuthorizationContext {
  readonly applicationId: string;
  readonly permissions: readonly string[];
  readonly permissionCatalogVersion?: string;
  readonly permissionCatalogDigest?: string;
}

export interface CommandAuthorizationCatalog {
  readonly version: string;
  readonly digest?: string;
}

export interface CommandAuthorizationAdapterOptions {
  readonly applicationId: string;
  readonly issuer: string;
  readonly domain: (invocation: CommandInvocation) => { readonly type: string; readonly id: string };
  readonly resolve: (request: CommandAuthorizationRequest) => Promise<CommandAuthorizationContext>;
  readonly catalog?: CommandAuthorizationCatalog;
}

/**
 * Adapt a SupAuth-style resolver to the standard command governance port.
 * The resolver remains the authorization source of truth; this adapter only
 * maps trusted request identity and normalizes public failure statuses.
 */
export function createCommandAuthorizationAdapter(
  options: CommandAuthorizationAdapterOptions,
): CommandAuthorizer {
  return async invocation => {
    const permission = invocation.command.permission;
    if (!permission || !/^[a-z][a-z0-9._-]*:[a-z][a-z0-9._-]*$/.test(permission)) {
      throw new ApplicationError("Command permission must use resource:action syntax", {
        status: 500, code: "COMMAND_PERMISSION_INVALID",
      });
    }
    const context = invocation.requestContext;
    const identity = isRecord(context) && isTrustedIdentity(context.identity) ? context.identity : undefined;
    if (!isAuthenticatedTrustedIdentity(identity)) {
      throw new ApplicationError("Authentication required", { status: 401, code: "AUTHENTICATION_REQUIRED" });
    }
    const request: CommandAuthorizationRequest = {
      principal: { kind: "user", issuer: options.issuer, subject: identity.subject },
      applicationId: options.applicationId,
      domain: options.domain(invocation),
    };
    // Resolver data may originate from JSON or untyped adapters. Never treat a
    // string's substring search (or a custom includes method) as a permission grant.
    let resolved: unknown;
    try {
      resolved = await options.resolve(request);
    } catch {
      throw new ApplicationError("Authorization is unavailable", { status: 503, code: "AUTHORIZATION_UNAVAILABLE" });
    }
    if (!isRecord(resolved)
      || !Array.isArray(resolved.permissions)
      || !resolved.permissions.every((value: unknown) => typeof value === "string")
      || (resolved.permissionCatalogVersion !== undefined && typeof resolved.permissionCatalogVersion !== "string")
      || (resolved.permissionCatalogDigest !== undefined && typeof resolved.permissionCatalogDigest !== "string")
      || resolved.applicationId !== options.applicationId
      || (options.catalog !== undefined && (
        resolved.permissionCatalogVersion !== options.catalog.version
        || (options.catalog.digest !== undefined && resolved.permissionCatalogDigest !== options.catalog.digest)
      ))) {
      throw new ApplicationError("Authorization context is not bound to this application", {
        status: 503, code: "AUTHORIZATION_CONTEXT_INVALID",
      });
    }
    if (!resolved.permissions.includes(permission)) {
      throw new ApplicationError("Permission denied", { status: 403, code: "PERMISSION_DENIED" });
    }
  };
}

/**
 * Compose multiple CommandExecutors into a single onion-style pipeline.
 * Outer executors run first before calling `next()`, and complete last.
 */
export function composeCommandExecutors(
  ...executors: (CommandExecutor | undefined | null)[]
): CommandExecutor {
  const active = executors.filter(
    (e): e is CommandExecutor => typeof e === "function",
  );
  if (active.length === 0) return (_inv, next) => next();
  return (invocation, next) => {
    let index = -1;
    const dispatch = (i: number): Promise<unknown> => {
      if (i <= index) {
        return Promise.reject(new Error("next() called multiple times"));
      }
      index = i;
      if (i === active.length) {
        return Promise.resolve(next());
      }
      const fn = active[i];
      if (!fn) {
        return Promise.resolve(next());
      }
      return Promise.resolve(fn(invocation, () => dispatch(i + 1)));
    };
    return dispatch(0);
  };
}



export type JsonResponseValidator<T> = (value: unknown) => value is T;

/**
 * Validate the serialized JSON snapshot before creating a native Response.
 * Validators must be synchronous and side-effect free; response failures do not
 * imply that application writes were rolled back.
 */
export function validatedJsonResponse<T>(
  validate: JsonResponseValidator<T>,
  value: NoInfer<T>,
  init?: ResponseInit,
): Response {
  if (init?.status === 204 || init?.status === 205 || init?.status === 304) {
    throw new TypeError("JSON responses cannot use a null-body status");
  }
  let body: string;
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined || validate(JSON.parse(serialized)) !== true) {
      throw new Error("Invalid JSON response");
    }
    body = serialized;
  } catch {
    throw new ApplicationError("Response validation failed", {
      status: 500,
      code: "RESPONSE_VALIDATION_ERROR",
    });
  }

  const headers = new Headers(init?.headers);
  if (!headers.has("content-type")) headers.set("content-type", "application/json");
  return new Response(body, { ...init, headers });
}

export interface ErrorContext {
  request: Request;
  requestContext: unknown;
  frameworkCode: string | number | undefined;
}

/**
 * Elysia 2.0 native error dictionary registered by the adapter.
 *
 * Declaring the runtime classes here lets Elysia's type system (and therefore
 * Eden Treaty / generated clients) know these errors are *handled*: the generic
 * `.onError(handler)` catch-all no longer widens every route's response schema
 * with an untyped fallback. Each entry also documents the public `code` served
 * by {@link defaultErrorResponse} when a caller does not install an
 * `errorMapper`.
 */
export const applicationErrorDictionary = {
  ApplicationError,
  SchemaContractError,
} as const;

export type ApplicationErrorDictionary = typeof applicationErrorDictionary;
export type ApplicationErrorClass = ApplicationErrorDictionary[keyof ApplicationErrorDictionary];

/**
 * Normalize the framework's runtime error code the same way the generic error
 * hook always has: Elysia's built-in `ParseError`/`ValidationError` become
 * `PARSE`/`VALIDATION`, while domain errors keep their own `code`.
 */
export function frameworkErrorCode(error: unknown): string {
  return error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code.toUpperCase().replaceAll("-", "_")
    : "UNKNOWN";
}

export type ErrorMapper = (
  error: unknown,
  context: ErrorContext,
) => Response | undefined | Promise<Response | undefined>;

const httpPluginIds = new WeakMap<object, number>();
let nextHttpPluginId = 0;

function contextPlugin<const Http extends AnyElysia = Elysia>(http?: Http) {
  let seed = http ? httpPluginIds.get(http) : 0;
  if (http && seed === undefined) {
    seed = ++nextHttpPluginId;
    httpPluginIds.set(http, seed);
  }
  // A stable native plugin identity deduplicates anonymous global hooks across
  // modules. Re-export inherited scoped hooks without promoting private ones.
  return new Elysia({ name: "supacloud:http-context", seed })
    .use((http ?? new Elysia()) as Http)
    .as("plugin");
}

function mountHttp<const Http extends AnyElysia = Elysia>(http?: Http, name?: string, normalize = true) {
  return new Elysia({ name, normalize }).use(contextPlugin(http));
}

export type ApplicationHttpContext<Http extends AnyElysia = Elysia> =
  Omit<Context<{}, {
    decorator: Http["~Singleton"]["decorator"];
    store: Http["~Singleton"]["store"];
    derive: Http["~Singleton"]["derive"] & Http["~Ephemeral"]["derive"];
  }>, "body" | "params" | "query" | "headers" | "cookie">
  & Pick<HttpContext, "body" | "params" | "query" | "headers" | "cookie">;

export type HttpRequestContextFactory<Http extends AnyElysia = Elysia, Value = unknown> = (
  request: Request,
  context: ApplicationHttpContext<Http>,
  signal?: AbortSignal,
) => Value | Promise<Value>;

export interface ApplicationOptions<Http extends AnyElysia = Elysia, RequestContext = unknown> {
  name?: string;
  /** false rejects extra schema properties instead of silently removing them. */
  normalize?: boolean;
  /** Modules in topological import order. */
  modules?: CompiledModule[];
  /** Platform-level dependencies (db client etc.), passed to createServices. */
  deps?: Record<string, unknown>;
  /** Native plugin. Use scoped/global derive/resolve hooks to extend compiled routes. */
  http?: Http;
  /** Startup-compiled policies selected by route.data.httpPolicies, in declaration order. */
  httpPolicies?: HttpPolicyRegistry<NoInfer<Http>>;
  /** Runs after validation and HTTP resolvers, with the validated native context. */
  requestContext?: HttpRequestContextFactory<Http, RequestContext>;
  /** Enforces permission/audit/idempotency policy for command-bound routes. */
  commandGovernance?: CommandGovernance;
  /** Optional custom or composed executor. When provided alongside commandGovernance, it wraps or composes with governance. */
  commandExecutor?: CommandExecutor;
  /** Maps framework or application failures to the public HTTP contract. */
  errorMapper?: ErrorMapper;
  /** Runs Effect route programs and provides their environment at the HTTP boundary. */
  effectRuntime?: SupaCloudEffectRuntime;
  /** Best-effort execution metadata only; durable audit belongs to governance. */
  onExecution?: ExecutionObserver;
  /** Optional read-only OpenAPI and GraphQL documentation endpoints. */
  documentation?: ApplicationDocumentationOptions;
  /** Bounded lifecycle work accounting; registries remain owned by each host. */
  pendingWork?: { capacity?: number; shutdownTimeoutMs?: number };
  /** Periodic SSE comment keepalive interval in milliseconds (default: 15_000; 0 disables). */
  sseHeartbeatMs?: number;
}

/** Lifecycle controls exposed by createApplication for explicit host startup/shutdown. */
export interface ApplicationLifecycle {
  readonly initialized: boolean;
  readonly destroyed: boolean;
  initialize(): Promise<void>;
  destroy(): Promise<void>;
  readonly pendingWork: PendingWorkRegistry;
  waitForIdle(options?: { timeoutMs?: number; includeBackground?: boolean }): Promise<void>;
}

function resolveCompiledCommand(
  module: Pick<CompiledModule, "commands">,
  reference: string,
): CompiledCommand | undefined {
  const matches = (module.commands ?? []).filter((command) =>
    command.className === reference || command.name === reference);
  return matches.length === 1 ? matches[0] : undefined;
}

export interface JobInvocation {
  job: CompiledJob;
  input: unknown;
  requestContext: unknown;
  scope?: Record<string, unknown>;
  services: Record<string, unknown>;
}

export type JobExecutor = (
  invocation: JobInvocation,
  next: () => unknown | Promise<unknown>,
) => unknown | Promise<unknown>;

type JobContractBoundary = "input" | "output";

function decodeJobContract(
  schema: unknown,
  explicitValidator: CompiledValueValidator | undefined,
  schemaKind: "opaque" | "declared" | undefined,
  value: unknown,
  boundary: JobContractBoundary,
): unknown {
  if (schemaKind === "opaque") return value;
  const failJobBoundary = (): never => {
    const input = boundary === "input";
    throw new ApplicationError(
      input ? "Job input contract validation failed" : "Job output contract validation failed",
      {
        status: input ? 422 : 500,
        code: input ? "JOB_INPUT_VALIDATION_ERROR" : "JOB_OUTPUT_VALIDATION_ERROR",
      },
    );
  };
  if (schema === undefined) {
    if (typeof explicitValidator === "function") {
      if (!explicitValidator(value)) failJobBoundary();
      return value;
    }
    if (schemaKind === "declared") failJobBoundary();
    return value;
  }
  try {
    return createSchemaDecoder(schema as TSchema)(value);
  } catch {
    return failJobBoundary();
  }
}

function safeHeaderValue(value: string | null, maxLength: number): string | undefined {
  if (!value || value.length > maxLength || /[\u0000-\u001f\u007f]/.test(value)) {
    return undefined;
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return value instanceof Promise;
}

function isTrustedIdentity(value: unknown): value is TrustedRequestIdentity {
  return isRecord(value)
    && typeof value.authenticated === "boolean"
    && (value.subject === undefined || typeof value.subject === "string")
    && (value.accessToken === undefined || typeof value.accessToken === "string");
}

type AuthenticatedTrustedIdentity = TrustedRequestIdentity & {
  authenticated: true;
  subject: string;
  accessToken: string;
};

function isAuthenticatedTrustedIdentity(
  value: TrustedRequestIdentity | undefined,
): value is AuthenticatedTrustedIdentity {
  return value?.authenticated === true
    && typeof value.subject === "string"
    && value.subject.length > 0
    && typeof value.accessToken === "string"
    && value.accessToken.length > 0;
}

const defaultRequestContext: RequestContextFactory = createSupaCloudRequestContext;

function missingGovernanceAdapter(
  command: CompiledCommand,
  adapter: "idempotency" | "transaction" | "audit",
): ApplicationError {
  const codes = {
    idempotency: "COMMAND_IDEMPOTENCY_UNAVAILABLE",
    transaction: "COMMAND_TRANSACTION_UNAVAILABLE",
    audit: "COMMAND_AUDIT_UNAVAILABLE",
  } as const;
  return new ApplicationError(
    `Command "${command.name}" requires a ${adapter} adapter`,
    {
      status: 501,
      code: codes[adapter],
    },
  );
}

function selectCommandBranch(command: CompiledCommand, input: CommandInvocation["input"]): CompiledCommand {
  if (!command.branches || command.branches.length === 0) return command;
  if (command.rpc !== undefined) {
    throw new ApplicationError(`Command "${command.name}" declares both rpc and branches`, {
      code: "COMMAND_BRANCHES_CONFLICT",
    });
  }
  for (const branch of command.branches) {
    const match = /^(?:([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*))\s*===\s*(["'])(.*)\2$/.exec(branch.when);
    if (!match) {
      throw new ApplicationError(`Command "${command.name}" has an invalid branch selector`, {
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
        audit: branch.audit,
        idempotency: branch.idempotency ?? "none",
      };
    }
  }
  if (command.branchesFallback === "command") return command;
  throw new ApplicationError(`Command "${command.name}" has no matching RPC branch`, {
    status: 422,
    code: "COMMAND_BRANCH_UNMATCHED",
  });
}

function validCommandBranchSelector(value: string): boolean {
  return /^(?:[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*===\s*(["'])(.*)\1$/.test(value);
}

/**
 * Compose the standard command governance order:
 * authorization -> idempotency -> transaction -> audit -> handler.
 * Declared governance metadata fails closed when its adapter is absent.
 */
export function createCommandExecutor(
  governance: CommandGovernance,
  observer?: ExecutionObserver,
): CommandExecutor {
  return async (invocation, next) => {
    const command = selectCommandBranch(invocation.command, invocation.input);
    const selectedInvocation = command === invocation.command ? invocation : { ...invocation, command };
    for (const mode of [command.transaction, command.idempotency, command.tenantScope]) {
      if (mode !== undefined && mode !== "required" && mode !== "none") {
        throw new ApplicationError("Invalid command governance mode", { code: "COMMAND_MODE_INVALID" });
      }
    }
    if (command.tenantScope === "required") {
      try {
        requireFeatureRequestContext(invocation.requestContext);
      } catch {
        throw new ApplicationError("Feature request context is required for this command", {
          status: 401, code: "COMMAND_TENANT_CONTEXT_REQUIRED",
        });
      }
    }
    if (command.rpc !== undefined) {
      const adapter = Object.hasOwn(governance.rpc ?? {}, command.rpc) ? governance.rpc?.[command.rpc] : undefined;
      if (!adapter) throw new ApplicationError("RPC governance adapter unavailable", { code: "COMMAND_RPC_UNAVAILABLE", status: 501 });
      for (const capability of ["audit", "transaction", "idempotency"] as const) {
        const required = capability === "audit" ? !!command.audit : command[capability] === "required";
        if (required && adapter.capabilities[capability] !== true) throw missingGovernanceAdapter(command, capability);
      }
      const event = { kind: "command" as const, operation: command.name,
        ...executionTrace(invocation.requestContext) };
      await observeExecution(observer, { ...event, stage: "authorize" }, () => governance.authorize(selectedInvocation));
      return observeExecution(observer, { ...event, stage: `rpc:${command.rpc}` },
        () => adapter.execute(selectedInvocation, once(next)));
    }
    const audit = command.audit ? governance.audit : undefined;
    const transaction = command.transaction === "required"
      ? governance.transaction
      : undefined;
    const idempotency = command.idempotency === "required"
      ? governance.idempotency
      : undefined;

    if (command.audit && !audit) {
      throw missingGovernanceAdapter(command, "audit");
    }
    if (command.transaction === "required" && !transaction) {
      throw missingGovernanceAdapter(command, "transaction");
    }
    if (command.idempotency === "required" && !idempotency) {
      throw missingGovernanceAdapter(command, "idempotency");
    }

    try {
      const observe = <T>(stage: string, next: () => T | Promise<T>) =>
        observeExecution(observer, {
          kind: "command", operation: command.name, stage,
          ...executionTrace(invocation.requestContext),
        }, next);
      await observe("authorize", () => governance.authorize(selectedInvocation));
      let execute = async () => {
        const result = await observe("handler", invokeOnce);
        if (audit) await observe("audit", () => audit.succeeded.call(audit, selectedInvocation, result));
        return result;
      };
      const invokeOnce = once(next);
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

/** Execute at the business-selected boundary without binding or re-entering an HTTP route. */
export async function executeCompiledCommand<Input, Result>(options: {
  module: Pick<CompiledModule, "name" | "commands" | "aspects" | "aspectPipeline">;
  command: string;
  input: Input;
  request: Request;
  requestContext: unknown;
  services?: Record<string, unknown>;
  scope?: Record<string, unknown>;
  governance: CommandGovernance;
  observer?: ExecutionObserver;
  handler: (input: Input) => Result | Promise<Result>;
  decode: (value: unknown) => Result;
}): Promise<Result> {
  const command = resolveCompiledCommand(options.module, options.command);
  if (!command) throw new ApplicationError("Command descriptor missing or ambiguous", { code: "COMMAND_NOT_REGISTERED" });
  const invocation: CommandInvocation = {
    command, input: { body: options.input, params: {}, query: {} },
    request: options.request, requestContext: options.requestContext,
    services: options.services ?? {}, ...(options.scope ? { scope: options.scope } : {}),
  };
  const aspects = composeAspects(
    descriptorPipeline(options.module, `module:${options.module.name}`, options.observer),
    descriptorPipeline(command, "command", options.observer),
  );
  // Authorization encloses aspects so denied calls cannot trigger their side effects.
  const value = await createCommandExecutor(options.governance, options.observer)(invocation,
    once(() => aspects({ kind: "command", name: command.name, input: options.input,
      request: options.request, requestContext: options.requestContext,
      services: invocation.services, ...(invocation.scope ? { scope: invocation.scope } : {}), metadata: command },
    once(() => options.handler(options.input)))));
  return options.decode(value);
}

/** Read-only actionability. Accepts the same governance object as execute, but only runs authorize. */
export async function previewCompiledCommand<Input>(options: {
  module: Pick<CompiledModule, "name" | "commands">;
  command: string;
  input: Input;
  request: Request;
  requestContext: unknown;
  services?: Record<string, unknown>;
  scope?: Record<string, unknown>;
  governance: CommandGovernance;
  preview: (input: Input) => unknown;
}): Promise<CommandPreview> {
  const command = resolveCompiledCommand(options.module, options.command);
  if (!command) throw new ApplicationError("Command descriptor missing or ambiguous", { code: "COMMAND_NOT_REGISTERED" });
  const invocation: CommandInvocation = {
    command, input: { body: options.input, params: {}, query: {} },
    request: options.request, requestContext: options.requestContext,
    services: options.services ?? {}, ...(options.scope ? { scope: options.scope } : {}),
  };
  try {
    await options.governance.authorize(invocation);
  } catch (error) {
    if (error instanceof ApplicationError && (error.status === 401 || error.status === 403)) {
      return decodeCommandPreview({
        command: command.name,
        allowed: false,
        blockers: [{ code: error.code, message: error.message }],
      });
    }
    throw error;
  }
  const preview = decodeCommandPreview(await options.preview(options.input));
  if (preview.command !== command.name && preview.command !== command.className) {
    throw new TypeError("Mismatched command identity");
  }
  return preview;
}

function once(next: () => unknown | Promise<unknown>): () => unknown | Promise<unknown> {
  let called = false;
  return () => {
    if (called) {
      return Promise.reject(new ApplicationError("Command continuation called multiple times", {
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



export function requireIdempotencyKey(invocation: CommandInvocation): string {
  const context = isRecord(invocation.requestContext) ? invocation.requestContext : {};
  const key = (typeof context.idempotencyKey === "string" ? context.idempotencyKey : undefined)
    ?? safeHeaderValue(invocation.request.headers.get(IDEMPOTENCY_KEY_HEADER), 512);
  if (!key || !idempotencyKeyPattern.test(key)) {
    throw new ApplicationError("A valid Idempotency-Key header is required", {
      status: 400,
      code: "IDEMPOTENCY_KEY_REQUIRED",
    });
  }
  return key;
}

function requireRouteIdempotencyKey(request: Request): string {
  const key = safeHeaderValue(request.headers.get(IDEMPOTENCY_KEY_HEADER), 512);
  if (!key || !idempotencyKeyPattern.test(key)) {
    throw new ApplicationError("A valid Idempotency-Key header is required", {
      status: 400,
      code: "IDEMPOTENCY_KEY_REQUIRED",
    });
  }
  return key;
}

function assertCommandGovernanceReady(
  compiled: CompiledModule,
  governance: CommandGovernance | undefined,
  executor: CommandExecutor | undefined,
): void {
  if ((compiled.commands ?? []).length === 0) return;
  if (executor !== undefined && typeof executor !== "function") {
    throw new ApplicationError(`Module "${compiled.name}" has no callable command executor`, {
      code: "COMMAND_EXECUTOR_UNCONFIGURED",
    });
  }
  if (!governance && !executor) {
    throw new ApplicationError(`Module "${compiled.name}" has commands but no command governance`, {
      code: "COMMAND_GOVERNANCE_UNCONFIGURED",
    });
  }
  if (!governance) return;
  if (typeof governance.authorize !== "function") {
    throw new ApplicationError(`Module "${compiled.name}" has no authorization adapter`, {
      code: "COMMAND_AUTHORIZATION_UNCONFIGURED",
    });
  }
  for (const command of compiled.commands ?? []) {
    if (command.branchesFallback !== undefined && command.branchesFallback !== "reject" && command.branchesFallback !== "command") {
      throw new ApplicationError(`Command "${command.name}" has an invalid branches fallback`, {
        code: "COMMAND_BRANCH_FALLBACK_INVALID",
      });
    }
    if (command.rpc !== undefined && command.branches !== undefined) {
      throw new ApplicationError(`Command "${command.name}" declares both rpc and branches`, {
        code: "COMMAND_BRANCHES_CONFLICT",
      });
    }
    for (const branch of command.branches ?? []) {
      if (!validCommandBranchSelector(branch.when)) {
        throw new ApplicationError(`Command "${command.name}" has an invalid branch selector`, {
          code: "COMMAND_BRANCH_SELECTOR_INVALID",
        });
      }
      const adapter = Object.hasOwn(governance.rpc ?? {}, branch.rpc) ? governance.rpc?.[branch.rpc] : undefined;
      if (!adapter || typeof adapter.execute !== "function" || !isRecord(adapter.capabilities)) {
        throw new ApplicationError(`Command "${command.name}" branch "${branch.when}" has no RPC governance adapter`, {
          code: "COMMAND_RPC_UNCONFIGURED",
        });
      }
      if (branch.audit && adapter.capabilities.audit !== true) {
        throw new ApplicationError(`Command "${command.name}" branch "${branch.when}" has no audit capability`, {
          code: "COMMAND_AUDIT_UNCONFIGURED",
        });
      }
      if (branch.idempotency === "required" && adapter.capabilities.idempotency !== true) {
        throw new ApplicationError(`Command "${command.name}" branch "${branch.when}" has no idempotency capability`, {
          code: "COMMAND_IDEMPOTENCY_UNCONFIGURED",
        });
      }
      if (branch.transaction === "required" && adapter.capabilities.transaction !== true) {
        throw new ApplicationError(`Command "${command.name}" branch "${branch.when}" has no transaction capability`, {
          code: "COMMAND_TRANSACTION_UNCONFIGURED",
        });
      }
      if (branch.boundary === "external" && (branch.transaction === "required" || adapter.capabilities.transaction === true)) {
        throw new ApplicationError(`Command "${command.name}" branch "${branch.when}" claims an external transaction`, {
          code: "COMMAND_EXTERNAL_TRANSACTION",
        });
      }
    }
    if (command.audit && command.rpc === undefined
      && (typeof governance.audit?.succeeded !== "function" || typeof governance.audit?.failed !== "function")) {
      throw new ApplicationError(`Command "${command.name}" has no audit adapter`, {
        code: "COMMAND_AUDIT_UNCONFIGURED",
      });
    }
    if (command.idempotency === "required" && typeof governance.idempotency !== "function" && command.rpc === undefined) {
      throw new ApplicationError(`Command "${command.name}" has no idempotency adapter`, {
        code: "COMMAND_IDEMPOTENCY_UNCONFIGURED",
      });
    }
    if (command.transaction === "required" && typeof governance.transaction !== "function" && command.rpc === undefined) {
      throw new ApplicationError(`Command "${command.name}" has no transaction adapter`, {
        code: "COMMAND_TRANSACTION_UNCONFIGURED",
      });
    }
    if (command.rpc !== undefined) {
      const adapter = Object.hasOwn(governance.rpc ?? {}, command.rpc) ? governance.rpc?.[command.rpc] : undefined;
      if (!adapter || typeof adapter.execute !== "function" || !isRecord(adapter.capabilities)) {
        throw new ApplicationError(`Command "${command.name}" has no RPC governance adapter`, {
          code: "COMMAND_RPC_UNCONFIGURED",
        });
      }
      if (command.audit && adapter.capabilities.audit !== true) {
        throw new ApplicationError(`Command "${command.name}" RPC adapter has no audit capability`, {
          code: "COMMAND_AUDIT_UNCONFIGURED",
        });
      }
      if (command.idempotency === "required" && adapter.capabilities.idempotency !== true) {
        throw new ApplicationError(`Command "${command.name}" RPC adapter has no idempotency capability`, {
          code: "COMMAND_IDEMPOTENCY_UNCONFIGURED",
        });
      }
      if (command.transaction === "required" && adapter.capabilities.transaction !== true) {
        throw new ApplicationError(`Command "${command.name}" RPC adapter has no transaction capability`, {
          code: "COMMAND_TRANSACTION_UNCONFIGURED",
        });
      }
    }
  }
}

/** Join a controller prefix and a route path, normalizing slashes. */
function joinPaths(prefix: string, path: string): string {
  const joined = `${prefix}/${path}`.replace(/\/{2,}/g, "/");
  return joined.length > 1 ? joined.replace(/\/+$/, "") : joined;
}

interface HttpContext {
  body: unknown;
  params: Record<string, unknown>;
  query: Record<string, unknown>;
  headers?: Record<string, unknown>;
  cookie?: Record<string, unknown>;
  request: Request;
  set: {
    status?: number | keyof StatusMap;
    headers?: Record<string, string | number | string[]>;
  };
  scope?: Record<string, unknown>;
  requestContext?: unknown;
}

type ControllerInstance = Record<string, unknown>;

function controllerInstance(value: unknown): ControllerInstance | undefined {
  return isRecord(value) ? value : undefined;
}

function hasDeclaredBodyContract(route: CompiledRoute): boolean {
  return route.body !== undefined
    || route.schemaKinds?.body !== undefined
    || route.validators?.body !== undefined;
}

function hasOmittedStaticInputSchemas(route: CompiledRoute): boolean {
  return (route.parse !== "none" && route.body === undefined && typeof route.validators?.body === "function")
    || (route.params === undefined && (typeof route.decoders?.params === "function" || typeof route.validators?.params === "function"))
    || (route.query === undefined && (typeof route.decoders?.query === "function" || typeof route.validators?.query === "function"))
    || (route.headers === undefined && (typeof route.decoders?.headers === "function" || typeof route.validators?.headers === "function"))
    || (route.cookie === undefined && (typeof route.decoders?.cookie === "function" || typeof route.validators?.cookie === "function"));
}

function hasOmittedStaticResponseSchema(route: CompiledRoute): boolean {
  if (route.responses !== undefined) {
    return Object.values(route.responses).some((entry) => entry === true);
  }
  return (route.response === undefined || route.response === true)
    && (typeof route.serializers?.response === "function" || typeof route.validators?.response === "function");
}

function selectStaticStatusEntry<T>(
  entries: Readonly<Record<string | number, T>> | undefined,
  status: number,
): T | undefined {
  if (!entries) return undefined;
  if (Object.hasOwn(entries, status)) return entries[status];
  const statusKey = String(status);
  if (Object.hasOwn(entries, statusKey)) return entries[statusKey];
  const upperFamily = `${Math.floor(status / 100)}XX`;
  if (Object.hasOwn(entries, upperFamily)) return entries[upperFamily];
  const lowerFamily = upperFamily.toLowerCase();
  if (Object.hasOwn(entries, lowerFamily)) return entries[lowerFamily];
  return Object.hasOwn(entries, "default") ? entries["default"] : undefined;
}

function validateOmittedStaticResponseValue(
  route: CompiledRoute,
  value: unknown,
  configuredStatus: number | string | undefined,
  shouldNormalize: boolean,
): unknown {
  if (value instanceof Response || route.nativeResponse === true) return value;
  const status = responseStatusOf(value, configuredStatus);
  if (status === 204 || status === 205 || status === 304) return value;
  const payload = value instanceof ElysiaStatus ? value.response : value;

  let omitted: boolean;
  let serializer: CompiledResponseSerializer | undefined;
  let validator: CompiledValueValidator | undefined;
  if (route.responses !== undefined) {
    omitted = responseSchemaForStatus(route.responses, status) === true;
    if (!omitted) return value;
    serializer = selectStaticStatusEntry(route.serializers?.responses, status);
    validator = selectStaticStatusEntry(route.validators?.responses, status);
  } else {
    omitted = (route.response === undefined || route.response === true)
      && (typeof route.serializers?.response === "function" || typeof route.validators?.response === "function");
    if (!omitted) return value;
    serializer = route.serializers?.response;
    validator = route.validators?.response;
  }

  if (typeof serializer === "function" && payload !== undefined) {
    const jsonBody = serializer(payload, shouldNormalize);
    if (jsonBody === undefined) {
      throw Object.assign(new Error("Response validation failed"), { code: "VALIDATION", type: "response" });
    }
    const parsedPayload: unknown = JSON.parse(jsonBody);
    return value instanceof ElysiaStatus
      ? new ElysiaStatus(value.status, parsedPayload, value.headers)
      : parsedPayload;
  }
  if (typeof validator === "function" && !validator(payload)) {
    throw Object.assign(new Error("Response validation failed"), { code: "VALIDATION", type: "response" });
  }
  return value;
}

function canUseDirectRoute(compiled: CompiledModule, controller: CompiledController, route: CompiledRoute): boolean {
  return route.executionMode === "direct" && route.directInvoker !== undefined
    && controller.scope === "application" && compiled.createRequestScope === undefined
    && compiled.aspectPipeline === undefined && (compiled.aspects?.length ?? 0) === 0
    && route.aspectPipeline === undefined && (route.aspects?.length ?? 0) === 0
    && route.command === undefined && route.effect === undefined && route.responses === undefined
    && route.sse === undefined && route.ndjson === undefined
    && !hasOmittedStaticInputSchemas(route) && !hasOmittedStaticResponseSchema(route);
}

const ELYSIA_STREAM_ENCODER = new TextEncoder();
const ELYSIA_SSE_CONNECTED_BYTES = ELYSIA_STREAM_ENCODER.encode(": connected\n\n");
const ELYSIA_SSE_KEEPALIVE_BYTES = ELYSIA_STREAM_ENCODER.encode(": keepalive\n\n");
const ELYSIA_TYPEBOX_KIND = Symbol.for("TypeBox.Kind");

function isElysiaSingleStreamSchema(candidate: unknown): boolean {
  if (candidate === true) return true;
  if (!isRecord(candidate)) return false;
  if ("~standard" in candidate && isRecord(candidate["~standard"])) return true;
  if (ELYSIA_TYPEBOX_KIND in candidate || "~kind" in candidate) return true;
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

function isElysiaStreamIterable(value: unknown): value is AsyncIterable<unknown> | Iterable<unknown> {
  if (value === null || typeof value !== "object") return false;
  if (
    value instanceof Response
    || value instanceof ElysiaStatus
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

export function formatElysiaSanitizedSseError(error: unknown): string {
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

function cookieValues(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  const result: Record<string, unknown> = {};
  for (const [name, entry] of Object.entries(value)) {
    result[name] = isRecord(entry) && "value" in entry ? entry.value : entry;
  }
  return result;
}

function assertDeclaredResponseStatus(
  route: CompiledRoute,
  value: unknown,
  configuredStatus: number | string | undefined,
): void {
  if (route.responses === undefined) return;
  const status = responseStatusOf(value, configuredStatus);
  if (responseStatusDeclared(route.responses, status)) return;
  // Binary/stream routes may intentionally declare only JSON error responses.
  // Their successful transport is validated by bytes/headers at the host boundary.
  const transport = route.contract?.response;
  if ((transport === "binary" || transport === "stream" || route.sse !== undefined || route.ndjson !== undefined) && status >= 200 && status < 300) return;
  throw new ApplicationError(
    "Response validation failed",
    { status: 500, code: "RESPONSE_CONTRACT_UNDECLARED" },
  );
}

/**
 * Adapt a single compiled module into an Elysia plugin.
 *
 * The plugin resolves module-local `services`; when the module defines
 * `createRequestScope`, a fresh scope is created inside the governed handler
 * and passed to the controller input as `scope`. Request-scoped controllers
 * are looked up on that scope, everything else on `services`.
 */
export function createModulePlugin<
  const Services extends Record<string, unknown>,
  const Http extends AnyElysia = Elysia,
>(
  compiled: CompiledModule,
  services: Services,
  ctxFactory: HttpRequestContextFactory<Http> = defaultRequestContext,
  options: Pick<ApplicationOptions<Http>, "http" | "httpPolicies" | "commandGovernance" | "commandExecutor" | "errorMapper" | "effectRuntime" | "onExecution" | "normalize" | "sseHeartbeatMs"> = {},
  imported: Record<string, Record<string, unknown>> = {},
  pendingWork?: PendingWorkRegistry,
) {
  // Compiled descriptors are also loadable from JavaScript.
  // Reject options we cannot preserve instead of silently dropping native hooks.
  const supportedMethods = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
  const supportedFields = new Set([
    "method", "path", "handler", "body", "params", "query", "headers", "cookie", "validators", "decoders", "serializers",
    "response", "responses", "sse", "ndjson", "contract", "schemaKinds", "nativeResponse", "inputFields", "invoker",
    "effectMode",
    "effect",
    "directInvoker", "directInvokerFast",
    "directInvokerZeroArg", "directInvokerPositional", "positionalParamsScalarOnly", "executionMode",
    "command", "permission", "auth", "aspects", "aspectPipeline",
    "paramTransforms", "paramDefaults", "queryTransforms", "queryDefaults", "title", "data",
    "idempotency",
    // defineJsonContract can be spread into a route; these helpers are not hooks.
    "input", "result", "request",
    "parse", "allowDeleteBody",
  ]);
  const pendingRoutes = new Map<CompiledRoute, { controller: CompiledController; path: string }>();
  for (const controller of compiled.controllers) {
    for (const route of controller.routes) {
      if (pendingRoutes.has(route)) {
        throw new ApplicationError(`Duplicate route descriptor in module "${compiled.name}". Recompile the application.`, {
          code: "COMPILED_ROUTE_REGISTRATION_INVALID",
        });
      }
      pendingRoutes.set(route, { controller, path: joinPaths(controller.path, route.path) });
      const unsupported = Object.keys(route).filter((field) => !supportedFields.has(field));
      if (!supportedMethods.has(route.method) || unsupported.length > 0) {
        throw new ApplicationError(
          `Unsupported compiled route ${route.method} ${controller.path}${route.path}`
          + (unsupported.length > 0 ? `: ${unsupported.join(", ")}` : ""),
          { code: "ROUTE_DESCRIPTOR_UNSUPPORTED" },
        );
      }
      if ((route.parse !== undefined && route.parse !== "none")
        || (route.parse === "none" && (route.body !== undefined || route.contract?.body !== "domain" || !route.contract.evidence?.trim()))
        || (route.allowDeleteBody !== undefined && (route.allowDeleteBody !== true || route.method !== "DELETE" || !hasDeclaredBodyContract(route)))) {
        throw new ApplicationError(
          `Invalid compiled body policy on ${route.method} ${controller.path}${route.path}`,
          { code: "ROUTE_DESCRIPTOR_UNSUPPORTED" },
        );
      }
      if (route.auth !== undefined
        && route.auth !== "public" && route.auth !== "authenticated" && route.auth !== "permission") {
        throw new ApplicationError(
          `Invalid auth classification on ${route.method} ${controller.path}${route.path}`,
          { code: "ROUTE_DESCRIPTOR_UNSUPPORTED" },
        );
      }
      if (route.idempotency !== undefined
        && route.idempotency !== "required" && route.idempotency !== "none") {
        throw new ApplicationError(
          `Invalid idempotency policy on ${route.method} ${controller.path}${route.path}`,
          { code: "ROUTE_IDEMPOTENCY_INVALID" },
        );
      }
      if (route.idempotency === "required" && ["GET", "HEAD", "OPTIONS"].includes(route.method)) {
        throw new ApplicationError(
          `Route ${route.method} ${controller.path}${route.path} cannot require idempotency`,
          { code: "ROUTE_IDEMPOTENCY_INVALID" },
        );
      }
    }
  }
  if ((compiled.controllers.some((controller) => controller.routes.length > 0) || compiled.registerRoutes !== undefined)
    && typeof compiled.registerRoutes !== "function") {
    throw new ApplicationError(
      `Module "${compiled.name}" requires a compiler-emitted registerRoutes plan. Upgrade @supacloud/compiler with @supacloud/elysia and recompile the application.`,
      { code: "COMPILED_ROUTE_REGISTRATION_REQUIRED" },
    );
  }
  const hasCommandRoutes = compiled.controllers.some((controller) =>
    controller.routes.some((route) => route.command !== undefined),
  );
  if (hasCommandRoutes && !options.commandGovernance && !options.commandExecutor) {
    throw new ApplicationError(
      `Module "${compiled.name}" has command routes but no commandGovernance`,
      { code: "COMMAND_GOVERNANCE_UNCONFIGURED" },
    );
  }
  assertCommandGovernanceReady(compiled, options.commandGovernance, options.commandExecutor);
  const commandsByClassName = new Map(
    (compiled.commands ?? []).map((command) => [command.className, command]),
  );
  for (const controller of compiled.controllers) {
    for (const route of controller.routes) {
      const command = route.command === undefined ? undefined : resolveCompiledCommand(compiled, route.command);
      if (route.command && !command) {
        throw new ApplicationError(`Command "${route.command}" is not registered`, {
          code: "COMMAND_NOT_REGISTERED",
        });
      }
      if (route.effect?.retry === "explicit" && route.command) {
        if (command && command.idempotency !== "required") {
          throw new ApplicationError(
            `Effect retry is not allowed for non-idempotent command "${command.name}"`,
            { code: "EFFECT_RETRY_IDEMPOTENCY_REQUIRED" },
          );
        }
      }
      if (route.effect?.dependencies && route.effect.dependencies.length > 0 && !options.effectRuntime) {
        throw new ApplicationError(
          `Route ${route.method} ${controller.path}${route.path} declares Effect dependencies without an effectRuntime`,
          { code: "EFFECT_RUNTIME_UNCONFIGURED" },
        );
      }
    }
  }
  const requestContexts = new WeakMap<Request, unknown>();
  const requestCompletions = new WeakMap<Request, () => void>();
  const decodedRequestHeaders = new WeakMap<Request, Record<string, unknown>>();
  const decodedRequestCookies = new WeakMap<Request, Record<string, unknown>>();
  const governanceExecutor = options.commandGovernance
    ? createCommandExecutor(options.commandGovernance, options.onExecution)
    : undefined;
  const commandExecutor = options.commandExecutor && governanceExecutor
    ? composeCommandExecutors(options.commandExecutor, governanceExecutor)
    : (options.commandExecutor ?? governanceExecutor);
  const modulePipeline = descriptorPipeline(compiled, `module:${compiled.name}`, options.onExecution);

  const needsRequestState = ctxFactory !== defaultRequestContext
    || pendingWork !== undefined
    || options.httpPolicies !== undefined
    || options.onExecution !== undefined
    || compiled.createRequestScope !== undefined
    || compiled.aspectPipeline !== undefined
    || (compiled.aspects?.length ?? 0) > 0
    || options.errorMapper !== undefined
    || compiled.controllers.some((controller) => controller.routes.some((route) => !canUseDirectRoute(compiled, controller, route)));
  const basePlugin = mountHttp(options.http, `supacloud:${compiled.name}`, options.normalize ?? true);
  const servicesContext = { services };
  const servicesPlugin = basePlugin.derive(() => servicesContext);
  const plugin = needsRequestState ? (servicesPlugin.derive((context) => {
      if (pendingWork?.closed) throw new ApplicationError("Application is stopping", { status: 503, code: "APPLICATION_STOPPING" });
      let complete: (() => void) | undefined;
      try {
        complete = pendingWork?.add({ name: "http.request", kind: "request" });
      } catch (error) {
        if (!(error instanceof PendingWorkCapacityError)) throw error;
        throw new ApplicationError("Application work capacity exceeded", { status: 503, code: error.code });
      }
      if (complete) requestCompletions.set(context.request, complete);
      const signal = pendingWork
        ? AbortSignal.any([context.request.signal, pendingWork.signal]) : context.request.signal;
      const finish = (requestContext: unknown) => {
        requestContexts.set(context.request, requestContext);
        return { requestContext };
      };
      const requestContext = ctxFactory(context.request, context as ApplicationHttpContext<Http>, signal);
      return isPromiseLike(requestContext) ? requestContext.then(finish) : finish(requestContext);
    }) as unknown as typeof servicesPlugin) : servicesPlugin;

  const createRequestScope = compiled.createRequestScope;
  const requestScopes = new WeakMap<Request, Record<string, unknown>>();
  const streamingDeferredRequests = new WeakSet<Request>();
  if (needsRequestState) plugin.onAfterResponse(async ({ request }) => {
    if (streamingDeferredRequests.has(request)) return;
    const scope = requestScopes.get(request);
    requestScopes.delete(request);
    try {
      if (scope) await compiled.destroyRequestScope?.(scope);
    } catch (error) {
      console.error(`supacloud: request scope cleanup failed for "${compiled.name}"`, error);
    } finally {
      requestCompletions.get(request)?.();
      requestCompletions.delete(request);
    }
  });
  // Bind before routes and keep the handler local to its module's request context.
  const mapError = async (
    error: unknown,
    frameworkCode: string | number | undefined,
    request: Request,
  ): Promise<Response> => {
    const context: ErrorContext = {
      request,
      requestContext: requestContexts.get(request),
      frameworkCode,
    };
    const mapped = await options.errorMapper?.(error, context);
    return mapped ?? defaultErrorResponse(error, frameworkCode);
  };
  // Elysia 2.0 typed error dictionary. Registering the concrete classes keeps
  // them out of the generic catch-all so route response inference stays tight;
  // the catch-all below still handles ParseError/ValidationError and unknown
  // failures. Both lanes share `mapError`, so `errorMapper` observes every
  // error exactly once regardless of which entry served it.
  plugin.onError(ApplicationError, ({ error, request }) =>
    mapError(error, frameworkErrorCode(error), request));
  plugin.onError(SchemaContractError, ({ error, request }) =>
    mapError(error, frameworkErrorCode(error), request));
  plugin.onError(({ error, request }) => mapError(error, frameworkErrorCode(error), request));

  // Compiled descriptors carry runtime schemas, not native literal route types.
  // Widen only registration; keep the public plugin's context/service inference.
  const routeRegistrar = plugin as unknown as Elysia;
  const registerRoute: CompiledRouteRegistrar = (controller, route, path) => {
      if (pendingRoutes.get(route)?.controller !== controller || pendingRoutes.get(route)?.path !== path) {
        throw new ApplicationError(`Invalid static route registration in module "${compiled.name}". Recompile the application.`, {
          code: "COMPILED_ROUTE_REGISTRATION_INVALID",
        });
      }
      pendingRoutes.delete(route);
      const documentation = route.data?.openapi;
      const hidden = documentation !== null && typeof documentation === "object"
        && "hide" in documentation && documentation.hide === true;
      const tags = documentation !== null && typeof documentation === "object"
        && "tags" in documentation && Array.isArray(documentation.tags)
        ? documentation.tags.filter((tag): tag is string => typeof tag === "string")
        : undefined;
      const schema = {
        ...toElysiaRouteSchema(route),
        ...(route.parse === "none" ? { parse: "none" as const } : {}),
        ...(route.title || hidden || tags ? { detail: {
          ...(route.title ? { summary: route.title } : {}),
          ...(hidden ? { hide: true } : {}),
          ...(tags ? { tags } : {}),
        } } : {}),
      };
      const shouldNormalize = (options.normalize ?? true) !== false;
      const hasStaticInputs = hasOmittedStaticInputSchemas(route);
      const applyStaticInputs = async (context: ApplicationHttpContext<Http>): Promise<void> => {
        if (route.params === undefined) {
          if (typeof route.decoders?.params === "function") {
            const rawParams: Record<string, string> = {};
            if (isRecord(context.params)) {
              for (const [k, v] of Object.entries(context.params)) {
                if (v !== undefined) rawParams[k] = String(v);
              }
            }
            const decoded = route.decoders.params(rawParams);
            if (decoded === undefined) {
              throw Object.assign(new Error("Request validation failed"), { code: "VALIDATION" });
            }
            context.params = decoded;
          } else if (typeof route.validators?.params === "function" && !route.validators.params(context.params)) {
            throw Object.assign(new Error("Request validation failed"), { code: "VALIDATION" });
          }
        }
        if (route.query === undefined) {
          if (typeof route.decoders?.query === "function") {
            const decoded = route.decoders.query(context.request.url);
            if (decoded === undefined) {
              throw Object.assign(new Error("Request validation failed"), { code: "VALIDATION" });
            }
            context.query = decoded;
          } else if (typeof route.validators?.query === "function" && !route.validators.query(context.query)) {
            throw Object.assign(new Error("Request validation failed"), { code: "VALIDATION" });
          }
        }
        if (route.headers === undefined) {
          if (typeof route.decoders?.headers === "function") {
            const decoded = route.decoders.headers(context.request.headers);
            if (decoded === undefined) {
              throw Object.assign(new Error("Request validation failed"), { code: "VALIDATION" });
            }
            decodedRequestHeaders.set(context.request, decoded);
          } else if (typeof route.validators?.headers === "function") {
            const hdrs = context.headers ?? Object.fromEntries(context.request.headers.entries());
            if (!route.validators.headers(hdrs)) {
              throw Object.assign(new Error("Request validation failed"), { code: "VALIDATION" });
            }
          }
        }
        if (route.cookie === undefined) {
          if (typeof route.decoders?.cookie === "function") {
            const decoded = route.decoders.cookie(context.request.headers.get("cookie"));
            if (decoded === undefined) {
              throw Object.assign(new Error("Request validation failed"), { code: "VALIDATION" });
            }
            decodedRequestCookies.set(context.request, decoded);
          } else if (typeof route.validators?.cookie === "function") {
            const ck = context.cookie === undefined ? {} : (cookieValues(context.cookie) ?? {});
            if (!route.validators.cookie(ck)) {
              throw Object.assign(new Error("Request validation failed"), { code: "VALIDATION" });
            }
          }
        }
        if (route.parse !== "none" && route.body === undefined && typeof route.validators?.body === "function") {
          const contentType = context.request.headers.get("content-type") ?? "";
          const isJson = contentType.includes("application/json") || contentType.includes("+json");
          if (context.body === undefined && route.method === "DELETE" && route.allowDeleteBody === true && !context.request.bodyUsed && context.request.body !== null) {
            const rawDeleteText = await context.request.text();
            if (rawDeleteText.length > 0) {
              try {
                context.body = JSON.parse(rawDeleteText);
              } catch {
                throw Object.assign(new Error("Request body could not be parsed"), { code: "PARSE" });
              }
            }
          }
          if ((context.body === undefined || context.body === "") && isJson && !route.validators.body(undefined)) {
            throw Object.assign(new Error("Request body could not be parsed"), { code: "PARSE" });
          }
          if (!route.validators.body(context.body)) {
            throw Object.assign(new Error("Request validation failed"), { code: "VALIDATION" });
          }
        }
      };
      const policies = compileHttpPolicies(route, path, options.httpPolicies);
      if (policies.length > 0 || hasStaticInputs) {
        Object.assign(schema, {
          beforeHandle: async (context: ApplicationHttpContext<Http>) => {
            if (hasStaticInputs) {
              await applyStaticInputs(context);
            }
            for (const policy of policies) {
              const result = await policy({
                http: context,
                requestContext: requestContexts.get(context.request),
              });
              if (result instanceof Response) return result;
              if (result !== undefined) {
                throw new Error("HTTP policies must return Response or undefined");
              }
            }
            if (route.idempotency === "required") {
              requireRouteIdempotencyKey(context.request);
            }
          },
        });
      } else if (route.idempotency === "required") {
        Object.assign(schema, {
          beforeHandle: (context: ApplicationHttpContext<Http>) => {
            requireRouteIdempotencyKey(context.request);
          },
        });
      }
      const responsePolicies = policies.filter((policy) => policy.afterResponse);
      const mappingPolicies = policies.filter((policy) => policy.mapResponse);
      const routePipeline = descriptorPipeline(route, "route", options.onExecution);
      const command = route.command ? commandsByClassName.get(route.command) : undefined;
      const commandPipeline = route.command
        ? descriptorPipeline(command ?? {}, "command", options.onExecution)
        : undefined;
      const routeHasAspects = compiled.aspectPipeline !== undefined || (compiled.aspects?.length ?? 0) > 0
        || route.aspectPipeline !== undefined || (route.aspects?.length ?? 0) > 0
        || command?.aspectPipeline !== undefined || (command?.aspects?.length ?? 0) > 0;
      if (mappingPolicies.length > 0) {
        const responseValidators = schema.response === undefined
          ? undefined
          : Validator.response(schema.response, { normalize: options.normalize ?? true });
        Object.assign(schema, {
          mapResponse: async (context: ApplicationHttpContext<Http> & { responseValue: unknown }) => {
            let response = context.responseValue;
            let mapped: Response | undefined;
            for (const policy of mappingPolicies) {
              const result = await policy.mapResponse!({
                http: context, requestContext: requestContexts.get(context.request), response,
                encodeResponse: (value) => {
                  const validator = responseValidators?.get(responseStatusOf(value, context.set.status));
                  if (!validator) {
                    return validateOmittedStaticResponseValue(route, value, context.set.status, shouldNormalize);
                  }
                  if (!("EncodeFrom" in validator) || typeof validator.EncodeFrom !== "function") {
                    throw new ApplicationError("Response validation failed", { code: "RESPONSE_VALIDATION_FAILED" });
                  }
                  if ("mayReturnPromise" in validator && validator.mayReturnPromise
                    && "From" in validator && typeof validator.From === "function") {
                    return validator.From.call(validator, value, "response", true);
                  }
                  return validator.EncodeFrom.call(validator, value, "response");
                },
              });
              if (result !== undefined) {
                if (!(result instanceof Response)) throw new Error("HTTP response policies must return Response or undefined");
                mapped = result;
                response = result;
              }
            }
            return mapped;
          },
        });
      }
      if (responsePolicies.length > 0) {
        Object.assign(schema, {
          afterResponse: async (context: ApplicationHttpContext<Http> & { responseValue: unknown }) => {
            for (const policy of responsePolicies) {
              await policy.afterResponse!({
                http: context,
                requestContext: requestContexts.get(context.request),
                response: context.responseValue,
              });
            }
          },
        });
      }

      const directRoute = canUseDirectRoute(compiled, controller, route)
        && options.onExecution === undefined
        && policies.length === 0 && responsePolicies.length === 0 && mappingPolicies.length === 0;
      const directController = directRoute && route.directInvokerFast !== undefined
        ? controllerInstance(services[controller.serviceKey]) : undefined;
      const directMethod = directController?.[route.handler];
      const directInvokerFast = route.directInvokerFast;
      const directHandler = directController && typeof directMethod === "function" && directInvokerFast
        ? (ctx: HttpContext) => directInvokerFast(directController, directMethod as (...args: unknown[]) => unknown, ctx)
        : (ctx: HttpContext) => route.directInvoker!(services[controller.serviceKey] as CompiledControllerInvokerTarget, ctx);
      // Keep the direct AOT path synchronous when the generated controller is
      // synchronous. An async wrapper would allocate a Promise for every
      // request and erase the benefit of bypassing the SupaCloud pipeline.
      // I have nothing but my burger and I want nothing more
      const handler = directRoute
        ? directHandler
        : async (ctx: HttpContext) => {
        const requestContext = requestContexts.get(ctx.request);
        const execute = async () => {
          const requestScope = createRequestScope
            ? await createRequestScope(services, requestContext, imported)
            : undefined;
          if (requestScope && compiled.destroyRequestScope) requestScopes.set(ctx.request, requestScope);
          const source =
            controller.scope === "request" ? requestScope : services;
          const instance = source?.[controller.serviceKey];
          const effectiveHeaders = decodedRequestHeaders.get(ctx.request)
            ?? ctx.headers
            ?? Object.fromEntries(ctx.request.headers.entries());
          const normalizedCookie = decodedRequestCookies.get(ctx.request)
            ?? (ctx.cookie === undefined ? undefined : cookieValues(ctx.cookie));
          const input = route.inputFields === undefined ? {
            body: route.parse === "none" ? undefined : ctx.body,
            params: ctx.params,
            query: ctx.query,
            headers: effectiveHeaders,
            ...(normalizedCookie === undefined ? {} : { cookie: normalizedCookie }),
            context: requestContext,
            request: ctx.request,
            ...(requestScope ? { scope: requestScope } : {}),
            requestContext,
          } : {
            body: route.parse === "none" ? undefined : ctx.body,
            params: ctx.params,
            query: ctx.query,
            ...(route.inputFields.includes("headers")
              ? { headers: effectiveHeaders } : {}),
            ...(route.inputFields.includes("cookie") && normalizedCookie !== undefined
              ? { cookie: normalizedCookie } : {}),
            ...(route.inputFields.includes("context") ? { context: requestContext } : {}),
          };
          const handlerCall = () => {
            if (route.invoker) return route.invoker(instance as CompiledControllerInvokerTarget, input);
            if (!isRecord(instance)) throw new TypeError("Route controller is not an object");
            const method = instance[route.handler];
            if (typeof method !== "function") throw new TypeError(`Route handler ${route.handler} is not callable`);
            return method.call(instance, input);
          };
          const invokeHandler = async () =>
            runCompiledEffect(await handlerCall(), route.effect, options.effectRuntime);
          const invoke = once(() => route.command && options.commandGovernance
            ? invokeHandler()
            : options.onExecution
              ? observeExecution(options.onExecution, {
                kind: route.command ? "command" : "route",
                operation: route.command ?? `${route.method} ${path}`,
                stage: "handler",
                ...executionTrace(requestContext),
              }, invokeHandler)
              : invokeHandler());
          const routeContext: ApplicationAspectContext = {
            kind: "route",
            name: `${route.method} ${path}`,
            input,
            request: ctx.request,
            requestContext,
            ...(requestScope ? { scope: requestScope } : {}),
            services,
            metadata: route,
          };
          const command = route.command === undefined ? undefined : resolveCompiledCommand(compiled, route.command);
          const commandContext = route.command === undefined ? routeContext : {
            kind: "command" as const,
            name: command?.name ?? route.command,
            input,
            request: ctx.request,
            requestContext,
            ...(requestScope ? { scope: requestScope } : {}),
            services,
            metadata: command ?? route,
          };
          // A route aspect keeps its HTTP context, but inside a command boundary
          // the entire chain must still return the actual handler result. Native
          // Response identity is preserved at this transport boundary.
          const invokeRoute = () => route.command && routeHasAspects
            ? invokeAspect(commandContext, (_context, next) => modulePipeline(commandContext,
              () => routePipeline(routeContext, () => commandPipeline!(commandContext, next))), invoke,
              result => { if (!(result instanceof Response)) freezeAspectData(result); })
            : modulePipeline(route.command ? commandContext : routeContext,
              once(() => routePipeline(routeContext, once(() => route.command
                ? commandPipeline!(commandContext, once(invoke))
                : invoke()))));
          const invokeCommand = () => {
            if (!route.command) return invokeRoute();
            if (!command) {
              throw new ApplicationError(`Command "${route.command}" is not registered`, {
                code: "COMMAND_NOT_REGISTERED",
              });
            }
            if (!commandExecutor) {
              throw new ApplicationError(`Command "${command.name}" has no executor`, {
                status: 501,
                code: "COMMAND_EXECUTOR_UNAVAILABLE",
              });
            }
            const invocation: CommandInvocation = {
              command,
              input,
              request: ctx.request,
              requestContext,
              ...(requestScope ? { scope: requestScope } : {}),
              services,
            };
            return observeExecution(options.onExecution, {
              kind: "command", operation: command.name, stage: "commandExecutor",
              ...executionTrace(requestContext),
            }, () => commandExecutor(invocation, once(invokeRoute)));
          };
          return invokeCommand();
        };
        const result = await execute();
        if ((route.sse !== undefined || route.ndjson !== undefined || route.schemaKinds?.sse !== undefined || route.schemaKinds?.ndjson !== undefined) && isElysiaStreamIterable(result)) {
          const isSse = route.sse !== undefined || route.schemaKinds?.sse !== undefined;
          const encodeChunkJson = (
            serializer: CompiledResponseSerializer | undefined,
            validator: CompiledValueValidator | undefined,
            schemaVal: unknown,
            schemaKind: "opaque" | "declared" | undefined,
            payload: unknown,
          ): string => {
            if (schemaKind === "opaque") {
              const s = JSON.stringify(payload);
              if (s === undefined) throw new ApplicationError("Response validation failed", { status: 500, code: "RESPONSE_VALIDATION_ERROR" });
              return s;
            }
            if (typeof serializer === "function") {
              const s = serializer(payload, shouldNormalize);
              if (s === undefined) {
                throw new ApplicationError("Response validation failed", { status: 500, code: "RESPONSE_VALIDATION_ERROR" });
              }
              return s;
            }
            if (schemaVal !== undefined && schemaVal !== true && isRecord(schemaVal) && Object.keys(schemaVal).length > 0) {
              try {
                const decoded = createSchemaDecoder(schemaVal as TSchema, { normalize: shouldNormalize })(payload);
                const s = JSON.stringify(decoded);
                if (s === undefined) throw new Error("unserializable");
                return s;
              } catch {
                throw new ApplicationError("Response validation failed", { status: 500, code: "RESPONSE_VALIDATION_ERROR" });
              }
            }
            if (typeof validator === "function" && !validator(payload)) {
              throw new ApplicationError("Response validation failed", { status: 500, code: "RESPONSE_VALIDATION_ERROR" });
            }
            const s = JSON.stringify(payload);
            if (s === undefined) throw new ApplicationError("Response validation failed", { status: 500, code: "RESPONSE_VALIDATION_ERROR" });
            return s;
          };
          const formatSseFrame = (json: string, evName?: string, id?: string, retry?: number): string => {
            let out = "";
            if (id !== undefined) out += `id: ${id.replace(/[\r\n\0]+/g, "")}\n`;
            if (retry !== undefined && Number.isFinite(retry) && retry >= 0) out += `retry: ${Math.trunc(retry)}\n`;
            if (evName !== undefined && evName.length > 0) out += `event: ${evName.replace(/[\r\n\0]+/g, "")}\n`;
            out += `data: ${json}\n\n`;
            return out;
          };
          const encodeStreamItem = (item: unknown): string => {
            if (!isSse) {
              const json = encodeChunkJson(
                typeof route.serializers?.ndjson === "function" ? route.serializers.ndjson : undefined,
                typeof route.validators?.ndjson === "function" ? route.validators.ndjson : undefined,
                route.ndjson,
                route.schemaKinds?.ndjson,
                item,
              );
              return `${json}\n`;
            }
            const singleSse =
              typeof route.serializers?.sse === "function"
              || typeof route.validators?.sse === "function"
              || route.sse === undefined
              || isElysiaSingleStreamSchema(route.sse);
            if (singleSse) {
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
              const json = encodeChunkJson(
                typeof route.serializers?.sse === "function" ? route.serializers.sse : undefined,
                typeof route.validators?.sse === "function" ? route.validators.sse : undefined,
                route.sse,
                route.schemaKinds?.sse,
                payload,
              );
              return formatSseFrame(json, evName, evId, evRetry);
            }
            if (!isRecord(item) || typeof item["event"] !== "string" || !("data" in item)) {
              throw new ApplicationError("Response validation failed", { status: 500, code: "RESPONSE_VALIDATION_ERROR" });
            }
            const evName = item["event"];
            const sseSchemas = isRecord(route.sse) ? route.sse : {};
            if (evName === "__error" || !Object.hasOwn(sseSchemas, evName)) {
              throw new ApplicationError("Response validation failed", { status: 500, code: "RESPONSE_VALIDATION_ERROR" });
            }
            const sseSerMap = isRecord(route.serializers?.sse)
              ? (route.serializers.sse as Readonly<Record<string, CompiledResponseSerializer>>)
              : undefined;
            const sseValMap = isRecord(route.validators?.sse)
              ? (route.validators.sse as Readonly<Record<string, CompiledValueValidator>>)
              : undefined;
            const json = encodeChunkJson(
              typeof sseSerMap?.[evName] === "function" ? sseSerMap[evName] : undefined,
              typeof sseValMap?.[evName] === "function" ? sseValMap[evName] : undefined,
              sseSchemas[evName],
              route.schemaKinds?.sse,
              item["data"],
            );
            const evId = typeof item["id"] === "string" ? item["id"] : undefined;
            const evRetry = typeof item["retry"] === "number" ? item["retry"] : undefined;
            return formatSseFrame(json, evName, evId, evRetry);
          };
          const customHeaders: Record<string, string> = {};
          if (isRecord(ctx.set.headers)) {
            for (const [k, v] of Object.entries(ctx.set.headers)) {
              if (v !== undefined) customHeaders[k] = Array.isArray(v) ? v.join(", ") : String(v);
            }
          }
          const hasExplicitCt = Object.keys(customHeaders).some((k) => k.toLowerCase() === "content-type");
          const streamHeaders: Record<string, string> = {
            ...(hasExplicitCt ? {} : { "content-type": isSse ? "text/event-stream; charset=utf-8" : "application/x-ndjson; charset=utf-8" }),
            "cache-control": "no-cache",
            ...(isSse ? { connection: "keep-alive" } : {}),
            "x-accel-buffering": "no",
            ...customHeaders,
          };
          const streamStatus = typeof ctx.set.status === "number" ? ctx.set.status : 200;
          const asyncIterFn = (result as AsyncIterable<unknown>)[Symbol.asyncIterator];
          const iterator: AsyncIterator<unknown> | Iterator<unknown> = typeof asyncIterFn === "function"
            ? asyncIterFn.call(result)
            : (result as Iterable<unknown>)[Symbol.iterator]();
          if (ctx.request.method === "HEAD") {
            try { await iterator.return?.(); } catch {}
            return new Response(null, { status: streamStatus, headers: streamHeaders });
          }
          (routeRegistrar as unknown as { server?: { timeout?: (req: Request, sec: number) => void } }).server?.timeout?.(ctx.request, 0);
          streamingDeferredRequests.add(ctx.request);
          const signal = pendingWork !== undefined
            ? AbortSignal.any([ctx.request.signal, pendingWork.signal])
            : ctx.request.signal;
          const heartbeatMs = options.sseHeartbeatMs ?? 15_000;
          let streamClosed = false;
          let cleanupPromise: Promise<void> | undefined;
          let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
          const onAbort = () => { void cleanupStream(true); };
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
                try { await iterator.return(); } catch {}
              }
              const scope = requestScopes.get(ctx.request);
              requestScopes.delete(ctx.request);
              try {
                if (scope) await compiled.destroyRequestScope?.(scope);
              } catch (err) {
                console.error(`supacloud: request scope cleanup failed for "${compiled.name}"`, err);
              } finally {
                requestCompletions.get(ctx.request)?.();
                requestCompletions.delete(ctx.request);
                streamingDeferredRequests.delete(ctx.request);
              }
            })();
            return cleanupPromise;
          };
          const readable = new ReadableStream<Uint8Array>({
            start(controller) {
              if (signal.aborted) {
                void cleanupStream(true);
                try { controller.close(); } catch {}
                return;
              }
              signal.addEventListener("abort", onAbort, { once: true });
              if (isSse) {
                controller.enqueue(ELYSIA_SSE_CONNECTED_BYTES);
                if (heartbeatMs > 0) {
                  heartbeatTimer = setInterval(() => {
                    if (streamClosed) return;
                    try { controller.enqueue(ELYSIA_SSE_KEEPALIVE_BYTES); }
                    catch { void cleanupStream(true); }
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
                  try { controller.close(); } catch {}
                  return;
                }
                const frame = encodeStreamItem(step.value);
                if (streamClosed) return;
                controller.enqueue(ELYSIA_STREAM_ENCODER.encode(frame));
              } catch (streamError) {
                if (streamClosed) return;
                if (isSse) {
                  try { controller.enqueue(ELYSIA_STREAM_ENCODER.encode(formatElysiaSanitizedSseError(streamError))); } catch {}
                  await cleanupStream(true);
                  try { controller.close(); } catch {}
                } else {
                  await cleanupStream(true);
                  try { controller.error(streamError); } catch {}
                }
              }
            },
            async cancel() {
              await cleanupStream(true);
            },
          });
          return new Response(readable, { status: streamStatus, headers: streamHeaders });
        }
        assertDeclaredResponseStatus(route, result, ctx.set.status);
        return validateOmittedStaticResponseValue(route, result, ctx.set.status, shouldNormalize);
      };

      switch (route.method) {
        case "GET":
          routeRegistrar.get(path, schema, handler);
          break;
        case "POST":
          routeRegistrar.post(path, schema, handler);
          break;
        case "PUT":
          routeRegistrar.put(path, schema, handler);
          break;
        case "PATCH":
          routeRegistrar.patch(path, schema, handler);
          break;
        case "DELETE":
          routeRegistrar.delete(path, schema, handler);
          break;
        case "HEAD":
          routeRegistrar.head(path, schema, handler);
          break;
        case "OPTIONS":
          routeRegistrar.options(path, schema, handler);
          break;
      }
  };
  compiled.registerRoutes?.(registerRoute);
  if (pendingRoutes.size > 0) {
    throw new ApplicationError(`Incomplete static route registration in module "${compiled.name}". Recompile the application.`, {
      code: "COMPILED_ROUTE_REGISTRATION_INVALID",
    });
  }
  return plugin;
}

/**
 * Execute one compiler-emitted Job descriptor.
 *
 * Job classes use `run(input)` as their entry method; `execute(input)` is also
 * accepted for command-like job implementations. The scope factory and
 * destruction hooks are generated statically by the compiler.
 */
export async function executeJob(
  compiled: CompiledModule,
  services: Record<string, unknown>,
  job: CompiledJob,
  input: unknown,
  requestContext: unknown,
  imported: Record<string, Record<string, unknown>> = {},
  executor?: JobExecutor,
  observer?: ExecutionObserver,
): Promise<unknown> {
  // Validate before creating a job scope so malformed input cannot construct
  // providers or perform any application work.
  if (job.tenantScope === "required") {
    try {
      requireFeatureRequestContext(requestContext);
    } catch {
      throw new ApplicationError("Feature request context is required for this job", {
        status: 401, code: "JOB_TENANT_CONTEXT_REQUIRED",
      });
    }
  }
  const decodedInput = decodeJobContract(job.input, job.validators?.input, job.schemaKinds?.input, input, "input");
  const jobScope = job.scope === "job" && compiled.createJobScope
    ? await compiled.createJobScope(services, requestContext, imported)
    : undefined;

  try {
    const source = job.scope === "job" ? jobScope : services;
    const instance = controllerInstance(source?.[job.serviceKey]);
    const method = instance?.run ?? instance?.execute;
    if (typeof method !== "function") {
      throw new ApplicationError(
        `Job "${job.name}" has no run(input) or execute(input) handler`,
        { code: "JOB_HANDLER_UNAVAILABLE" },
      );
    }

    const invocation: JobInvocation = {
      job,
      input: decodedInput,
      requestContext,
      ...(jobScope ? { scope: jobScope } : {}),
      services,
    };
    const context: ApplicationAspectContext = {
      kind: "job",
      name: job.name,
      input: decodedInput,
      requestContext,
      ...(jobScope ? { scope: jobScope } : {}),
      services,
      metadata: job,
    };
    const invoke = once(() => observeExecution(observer, {
      kind: "job", operation: job.name, stage: "handler",
      ...executionTrace(requestContext),
    }, () => Reflect.apply(method, instance, [decodedInput])));
    const pipeline = descriptorPipeline(compiled, `module:${compiled.name}`, observer);
    const jobPipeline = descriptorPipeline(job, "job", observer);

    const result = await pipeline(
      context,
      () => jobPipeline(context, () => observeExecution(observer, {
        kind: "job", operation: job.name, stage: "jobExecutor",
        ...executionTrace(requestContext),
      }, executor ? () => executor(invocation, invoke) : invoke)),
    );
    return decodeJobContract(job.output, job.validators?.output, job.schemaKinds?.output, result, "output");
  } finally {
    if (jobScope && compiled.destroyJobScope) {
      await compiled.destroyJobScope(jobScope);
    }
  }
}

export function defaultErrorResponse(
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
    }, {
      status: commandErrorStatus(protocolCode),
    });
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
    return Response.json({
      ok: false,
      code: error.code,
      message: error.message,
      ...(error.details === undefined ? {} : { details: error.details }),
      ...(error.metadata === undefined ? {} : { metadata: error.metadata }),
    }, { status: error.status });
  }
  if (frameworkCode === "PARSE") {
    return Response.json({
      ok: false,
      code: "PARSE_ERROR",
      message: "Request body could not be parsed",
    }, { status: 400 });
  }
  if (frameworkCode === "VALIDATION") {
    // A response failure can occur after a command commits; it is not invalid input.
    if (isRecord(error) && error.type === "response") {
      return Response.json({
        ok: false,
        code: "RESPONSE_VALIDATION_ERROR",
        message: "Response validation failed",
      }, { status: 500 });
    }
    return Response.json({
      ok: false,
      code: "VALIDATION_ERROR",
      message: "Request validation failed",
    }, { status: 422 });
  }
  return Response.json({
    ok: false,
    code: "INTERNAL_ERROR",
    message: "Internal Server Error",
  }, { status: 500 });
}



/**
 * Create the root Elysia application from compiled modules.
 *
 * Modules are instantiated in the given (topological) order: each module's
 * `createServices` receives `deps` plus the services of all previously
 * created modules, keyed by module name.
 */
export function createApplication<const Http extends AnyElysia = Elysia>(
  options: ApplicationOptions<Http>,
) {
  const pendingWork = new PendingWorkRegistry(options.pendingWork ? { capacity: options.pendingWork.capacity } : {});
  const app = new Elysia({ name: options.name ?? "supacloud:app", normalize: options.normalize ?? true })
    .use(contextPlugin(options.http).as("global"));
  if (options.documentation) app.use(createDocumentationPlugin(options.documentation));
  const ctxFactory: HttpRequestContextFactory<Http> = options.requestContext === undefined
    ? defaultRequestContext
    : (() => {
      const contextCache = new WeakMap<Request, unknown | Promise<unknown>>();
      return (request, context, signal) => {
        if (contextCache.has(request)) return contextCache.get(request);
        const value = options.requestContext!(request, context, signal);
        const cached = isPromiseLike(value) ? Promise.resolve(value) : value;
        contextCache.set(request, cached);
        return cached;
      };
    })();
  const imported: Record<string, Record<string, unknown>> = {};
  const moduleServices: Array<{ module: CompiledModule; services: Record<string, unknown> }> = [];

  for (const module of options.modules ?? []) {
    const services = module.createServices(options.deps ?? {}, imported);
    imported[module.name] = services;
    moduleServices.push({ module, services });
    const moduleNeedsRequestState = options.pendingWork !== undefined
      || options.requestContext !== undefined
      || options.httpPolicies !== undefined
      || options.onExecution !== undefined
      || module.createRequestScope !== undefined
      || module.aspectPipeline !== undefined
      || module.controllers.some((controller) => controller.routes.some((route) => !canUseDirectRoute(module, controller, route)));
    // The root owns shared HTTP hooks; mounting them again on each module
    // duplicates anonymous global hooks in Elysia 2.
    app.use(createModulePlugin(
      module,
      services,
      ctxFactory,
      { ...options, http: undefined },
      imported,
      moduleNeedsRequestState ? pendingWork : undefined,
    ));
  }

  let initialized = false;
  let destroyed = false;
  let initializationPromise: Promise<void> | undefined;
  let destructionPromise: Promise<void> | undefined;
  const lifecycle: ApplicationLifecycle = {
    get initialized() { return initialized; },
    get destroyed() { return destroyed; },
    pendingWork,
    waitForIdle(options) { return pendingWork.waitForIdle(options); },
    initialize(): Promise<void> {
      if (destroyed) return Promise.reject(new Error("Application has already been destroyed"));
      if (initializationPromise) return initializationPromise;
      const startup = pendingWork.run({ name: "application.startup", kind: "startup" }, () => Promise.resolve().then(async () => {
        for (const { module, services } of moduleServices) {
          await module.initializeServices?.(services);
        }
        initialized = !destroyed;
      })).catch(async (error: unknown) => {
        try { await lifecycle.destroy(); }
        catch (cleanupError) {
          throw new AggregateError([error, cleanupError], "Application initialization failed and cleanup failed");
        }
        throw error;
      });
      initializationPromise = startup;
      return startup;
    },
    destroy(): Promise<void> {
      if (destructionPromise) return destructionPromise;
      destroyed = true;
      pendingWork.close();
      destructionPromise = Promise.resolve().then(async () => {
        pendingWork.dispose();
        const errors: unknown[] = [];
        try { await pendingWork.waitForIdle({ timeoutMs: options.pendingWork?.shutdownTimeoutMs ?? 5000 }); }
        catch (error) {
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
    },
  };

  Object.defineProperties(app, {
    initialized: { enumerable: true, configurable: false, get: () => lifecycle.initialized },
    destroyed: { enumerable: true, configurable: false, get: () => lifecycle.destroyed },
    pendingWork: { enumerable: true, configurable: false, value: pendingWork },
    waitForIdle: { enumerable: true, configurable: false, value: lifecycle.waitForIdle },
    initialize: { enumerable: true, configurable: false, value: lifecycle.initialize },
    destroy: { enumerable: true, configurable: false, value: lifecycle.destroy },
  });
  return app as typeof app & ApplicationLifecycle;
}

/** Structural runtime host shape returned by `createApplication`. */
export interface CreatedApplicationHost {
  readonly handle: (request: Request) => Promise<Response>;
  readonly initialize: () => Promise<void>;
  readonly destroy: () => Promise<void>;
  readonly waitForIdle: (options?: { timeoutMs?: number }) => Promise<void>;
  readonly initialized: boolean;
  readonly destroyed: boolean;
}

/** Type guard verifying an arbitrary value matches the compiled Elysia application host contract. */
export function isApplicationHost(value: unknown): value is CreatedApplicationHost {
  return value !== null
    && typeof value === "object"
    && "handle" in value && typeof value.handle === "function"
    && "initialize" in value && typeof value.initialize === "function"
    && "destroy" in value && typeof value.destroy === "function"
    && "waitForIdle" in value && typeof value.waitForIdle === "function"
    && "initialized" in value && typeof value.initialized === "boolean"
    && "destroyed" in value && typeof value.destroyed === "boolean";
}

/** Asserts that `value` conforms to `CreatedApplicationHost` or throws a descriptive TypeError. */
export function assertApplicationHost(value: unknown): CreatedApplicationHost {
  if (!isApplicationHost(value)) {
    throw new TypeError("Application host is invalid");
  }
  return value;
}

/** Semantic alias of createApplication for readable tests. */
export function createTestApp<const Http extends AnyElysia = Elysia>(options: ApplicationOptions<Http>) {
  return createApplication(options);
}

export {
  createMemorySandbox,
} from "./memory";
export type {
  HandleLike as MemoryHandleLike,
  MemoryDatabase,
  MemorySandbox,
  MemorySandboxOptions,
  MemoryStorage,
  MemoryStorageObject,
} from "./memory";
export { createMemoryPolicy } from "./memory_policy";
export type { MemoryPolicy } from "./memory_policy";
export {
  createGovernedQueueWorker,
  createQueueWorkerGovernance,
  createQueueWorkerTransport,
  createRabbitMqQueuePort,
  createWorker,
  isQueueWorkerRetrySettlement,
  SupaCloudWorker,
  WorkerRegistrationError,
  WorkerReceiptUnconfirmedError,
} from "./worker";
export type {
  WorkerAcknowledge,
  WorkerClaim,
  WorkerFail,
  GovernedQueueWorker,
  GovernedQueueWorkerOptions,
  GovernedWorkerQueuePort,
  WorkerOptions,
  QueueWorkerTransportOptions,
  GovernedQueueWorkerRetryPolicy,
  QueueWorkerGovernance,
  QueueWorkerGovernanceOptions,
  QueueWorkerRetryPolicy,
  QueueWorkerRetryPolicySource,
  QueueWorkerRetrySettlement,
  QueueWorkerSettingsLike,
  QueueWorkerSettlement,
  WorkerQueueFailureOptions,
  WorkerQueueMessage,
  WorkerQueuePort,
  WorkerQueueReceiveOptions,
  WorkerQueueReleaseOptions,
  RabbitMqChannel,
  RabbitMqMessage,
  RabbitMqQueuePortOptions,
  WorkerReceiptContext,
  WorkerReceiptOperation,
  WorkerRunResult,
  WorkerState,
  WorkerTransport,
} from "./worker";
export { createHealthProbePlugin } from "./health-probe";
export type {
  HealthCheckGraphLike,
  HealthIndicatorCheckResult,
  HealthIndicatorCheckStatus,
  HealthIndicatorLike,
  HealthProbeFn,
  HealthProbePluginOptions,
} from "./health-probe";
