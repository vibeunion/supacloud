import {
  createTraceContext,
  formatTraceparent,
  parseTraceparent,
  type OtlpSpanExporter,
} from "@supacloud/commands";
import type { ErrorMetadata } from "@supacloud/contracts";

export const VERIFIED_JWT_SUBJECT_HEADER = "x-supacloud-jwt-sub";
export const EXECUTION_ID_HEADER = "x-sb-execution-id";
export const IDEMPOTENCY_KEY_HEADER = "idempotency-key";

export interface ApplicationErrorOptions {
  status?: number;
  code?: string;
  details?: unknown;
  metadata?: ErrorMetadata;
}

export interface PublicApplicationError extends Error {
  readonly expose: true;
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;
  readonly metadata?: ErrorMetadata;
}

export class ApplicationError extends Error implements PublicApplicationError {
  readonly expose = true as const;
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;
  readonly metadata?: ErrorMetadata;

  constructor(message: string, options: ApplicationErrorOptions = {}) {
    super(message);
    this.name = "ApplicationError";
    this.status = options.status ?? 500;
    this.code = options.code ?? "INTERNAL_ERROR";
    this.details = options.details;
    if (options.metadata !== undefined) {
      this.metadata = options.metadata;
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isPublicApplicationError(error: unknown): error is PublicApplicationError {
  if (!(error instanceof Error) || !isRecord(error)) return false;
  return error["expose"] === true
    && typeof error["status"] === "number"
    && Number.isInteger(error["status"])
    && error["status"] >= 400
    && error["status"] <= 599
    && typeof error["code"] === "string"
    && error["code"].length > 0;
}

export interface TrustedRequestIdentity {
  authenticated: boolean;
  /** Subject verified and forwarded by the SupaCloud Edge Runtime. */
  subject?: string;
  /** Bearer token associated with the verified subject. Never log this value. */
  accessToken?: string;
}

export interface SupaCloudRequestContext {
  requestId: string;
  request: Request;
  identity: TrustedRequestIdentity;
  idempotencyKey?: string | undefined;
}

export interface HttpTraceContext {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  traceFlags: string;
  traceparent: string;
}

export interface HttpTelemetryEvent {
  requestId: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  traceparent: string;
  method: string;
  /** Static route template only. Query strings and concrete paths are excluded. */
  route: string;
  status: number;
  durationMs: number;
}

export type HttpTelemetryObserver = (event: Readonly<HttpTelemetryEvent>) => void | Promise<void>;

const requestIds = new WeakMap<Request, string>();
const requestTraces = new WeakMap<Request, HttpTraceContext>();
let hasTelemetryEntries = false;

export function httpRequestId(request: Request): string | undefined {
  return hasTelemetryEntries ? requestIds.get(request) : undefined;
}

export function httpTraceContext(request: Request): HttpTraceContext | undefined {
  return hasTelemetryEntries ? requestTraces.get(request) : undefined;
}

export function beginHttpRequestTelemetry(request: Request): {
  readonly startedAt: number;
  readonly requestId: string;
  readonly trace: HttpTraceContext;
} {
  const supplied = request.headers.get("x-request-id");
  const requestId = supplied && /^[A-Za-z0-9._:-]{1,128}$/u.test(supplied)
    ? supplied
    : crypto.randomUUID();
  const incomingTrace = parseTraceparent(request.headers.get("traceparent"));
  const ctx = createTraceContext(incomingTrace);
  const trace: HttpTraceContext = {
    traceId: ctx.traceId,
    spanId: ctx.spanId,
    ...(ctx.parentSpanId ? { parentSpanId: ctx.parentSpanId } : {}),
    traceFlags: ctx.traceFlags,
    traceparent: formatTraceparent(ctx),
  };
  hasTelemetryEntries = true;
  requestIds.set(request, requestId);
  requestTraces.set(request, trace);
  return {
    startedAt: performance.now(),
    requestId,
    trace,
  };
}

export function createOtlpHttpTelemetryObserver(
  exporter: OtlpSpanExporter,
  options: { readonly spanPrefix?: string } = {},
): HttpTelemetryObserver {
  const prefix = options.spanPrefix ? `${options.spanPrefix} ` : "";
  return (event) => {
    const endTimeMs = Date.now();
    const startTimeMs = Math.max(0, endTimeMs - event.durationMs);
    exporter.record({
      traceId: event.traceId,
      spanId: event.spanId,
      ...(event.parentSpanId ? { parentSpanId: event.parentSpanId } : {}),
      name: `${prefix}${event.method} ${event.route}`,
      kind: "SERVER",
      startTimeMs,
      endTimeMs,
      statusCode: event.status >= 500 ? "ERROR" : "OK",
      attributes: {
        "http.request.method": event.method,
        "http.route": event.route,
        "http.response.status_code": event.status,
        "supacloud.request_id": event.requestId,
      },
    });
  };
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function safeHeaderValue(value: string | null, maxLength: number): string | undefined {
  if (!value || value.length > maxLength || hasControlChar(value)) {
    return undefined;
  }
  return value;
}

export function resolveLazyRequestId(request: Request): string {
  const headers = request.headers;
  return httpRequestId(request)
    ?? safeHeaderValue(headers.get(EXECUTION_ID_HEADER), 256)
    ?? safeHeaderValue(headers.get("x-request-id"), 256)
    ?? crypto.randomUUID();
}

export function resolveLazyIdempotencyKey(request: Request): string | undefined {
  return safeHeaderValue(request.headers.get(IDEMPOTENCY_KEY_HEADER), 512);
}

export function resolveRequestCorrelationIds(request: Request): {
  readonly requestId: string;
  readonly idempotencyKey: string | undefined;
} {
  return {
    requestId: resolveLazyRequestId(request),
    idempotencyKey: resolveLazyIdempotencyKey(request),
  };
}

const FROZEN_UNAUTHENTICATED_IDENTITY: TrustedRequestIdentity = Object.freeze({
  authenticated: false,
});

class LazySupaCloudRequestContext implements SupaCloudRequestContext {
  readonly request: Request;
  readonly identity: TrustedRequestIdentity;
  #requestId: string | undefined;
  #idempotencyKeyResolved = false;
  #idempotencyKey: string | undefined;

  constructor(request: Request, identity: TrustedRequestIdentity) {
    this.request = request;
    this.identity = identity;
  }

  get requestId(): string {
    let resolved = this.#requestId;
    if (resolved === undefined) {
      resolved = resolveLazyRequestId(this.request);
      this.#requestId = resolved;
    }
    return resolved;
  }

  get idempotencyKey(): string | undefined {
    if (!this.#idempotencyKeyResolved) {
      this.#idempotencyKey = resolveLazyIdempotencyKey(this.request);
      this.#idempotencyKeyResolved = true;
    }
    return this.#idempotencyKey;
  }
}

export function createAnonymousSupaCloudRequestContext(request: Request): SupaCloudRequestContext {
  return new LazySupaCloudRequestContext(request, FROZEN_UNAUTHENTICATED_IDENTITY);
}

function bearerToken(request: Request): string | undefined {
  const authorization = request.headers.get("authorization");
  const match = authorization?.match(/^Bearer\s+(.+)$/iu);
  return match?.[1] ? safeHeaderValue(match[1], 16_384) : undefined;
}

function isTrustedIdentity(value: unknown): value is TrustedRequestIdentity {
  return isRecord(value)
    && typeof value["authenticated"] === "boolean"
    && (value["subject"] === undefined || typeof value["subject"] === "string")
    && (value["accessToken"] === undefined || typeof value["accessToken"] === "string");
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

export const createSupaCloudRequestContext = (
  request: Request,
): SupaCloudRequestContext => {
  const subject = safeHeaderValue(
    request.headers.get(VERIFIED_JWT_SUBJECT_HEADER),
    1_024,
  );
  if (subject === undefined) {
    return new LazySupaCloudRequestContext(request, FROZEN_UNAUTHENTICATED_IDENTITY);
  }
  const accessToken = bearerToken(request);
  const identity: TrustedRequestIdentity = {
    authenticated: true,
    subject,
  };
  if (accessToken !== undefined) {
    Object.defineProperty(identity, "accessToken", {
      value: accessToken,
      enumerable: false,
      configurable: false,
    });
  }

  return new LazySupaCloudRequestContext(request, identity);
};

export function requireTrustedIdentity(
  requestContext: unknown,
): Required<Pick<TrustedRequestIdentity, "subject" | "accessToken">> & TrustedRequestIdentity {
  const context = isRecord(requestContext) ? requestContext : {};
  const identity = isTrustedIdentity(context["identity"]) ? context["identity"] : undefined;
  if (!isAuthenticatedTrustedIdentity(identity)) {
    throw new ApplicationError("Authenticated user context is required", {
      status: 401,
      code: "AUTHENTICATION_REQUIRED",
    });
  }
  return identity;
}


import type {
  CommandRuntimeAudit,
  CommandRuntimeAuthorizer,
  CommandRuntimeGovernance,
  CommandRuntimeInvocation,
  CommandRuntimeMiddleware,
} from "@supacloud/app";
import { requireFeatureRequestContext } from "@supacloud/app/core";
import {
  composeAspects as composeApplicationAspects,
  executionTrace,
  observeExecution,
  type ExecutionObserver,
} from "@supacloud/app/execution";
import type { PendingWorkRegistry } from "@supacloud/app/pending-work";
import { commandFailureMetadata, decodeCommandPreview, type CommandPreview } from "@supacloud/contracts";
import { commandErrorCode, commandErrorStatus, resolveAspectHttpError } from "./command-errors.js";
import type { CompiledEffectDescriptor } from "./effect.js";

export type CompiledValueValidator = (value: unknown) => boolean;
export type CompiledParamsDecoder = (rawParams: Readonly<Record<string, string>>) => Record<string, unknown> | undefined;
export type CompiledQueryDecoder = (url: string) => Record<string, unknown> | undefined;
export type CompiledResponseSerializer = (value: unknown) => string | undefined;

export interface CompiledRouteDecoders {
  readonly params?: CompiledParamsDecoder;
  readonly query?: CompiledQueryDecoder;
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

export type CompiledControllerInvokerTarget = Record<string, (...args: unknown[]) => unknown> & object;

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

export type ApplicationAspectPipeline = (
  context: ApplicationAspectContext,
  next: () => unknown | Promise<unknown>,
  observe?: (stage: string, run: () => unknown | Promise<unknown>) => unknown | Promise<unknown>,
) => unknown | Promise<unknown>;

export interface CompiledRoute {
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
  contract?: {
    body?: "framework" | "domain";
    response?: "framework" | "trusted-json" | "native-json" | "binary" | "stream";
    evidence?: string;
  };
  schemaKinds?: Partial<Record<"body" | "params" | "query" | "headers" | "cookie" | "response" | "sse" | "ndjson", "opaque" | "declared">>;
  nativeResponse?: boolean;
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
  directInvoker?: <Controller extends CompiledControllerInvokerTarget>(controller: Controller, context: unknown) => Promise<unknown> | unknown;
  directInvokerFast?: (
    controller: Record<string, unknown>,
    handler: (...args: unknown[]) => unknown,
    context: unknown,
  ) => unknown | Promise<unknown>;
  directInvokerZeroArg?: (controller: Record<string, unknown>, handler: () => unknown) => unknown | Promise<unknown>;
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
  positionalParamsScalarOnly?: boolean;
  executionMode?: "direct" | "pipeline";
  command?: string;
  permission?: string;
  auth?: "public" | "authenticated" | "permission";
  idempotency?: "required" | "none";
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
  aspects?: ApplicationAspect[];
  aspectPipeline?: ApplicationAspectPipeline;
}

export interface CompiledJob {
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
  aspects?: ApplicationAspect[];
  aspectPipeline?: ApplicationAspectPipeline;
}

export interface CompiledController {
  path: string;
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
  controllers: CompiledController[];
  registerRoutes?(register: CompiledRouteRegistrar): void;
  commands?: CompiledCommand[];
  jobs?: CompiledJob[];
  aspects?: ApplicationAspect[];
  aspectPipeline?: ApplicationAspectPipeline;
}

export type RequestContextFactory = (request: Request) => unknown | Promise<unknown>;

export type CommandInvocation = CommandRuntimeInvocation<CompiledCommand>;
export type CommandExecutor = CommandRuntimeMiddleware<CommandInvocation>;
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

function descriptorPipeline(
  descriptor: { aspects?: ApplicationAspect[]; aspectPipeline?: ApplicationAspectPipeline },
  boundary: string,
  observer?: ExecutionObserver,
): ApplicationAspect {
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

export function createCommandAuthorizationAdapter(
  options: CommandAuthorizationAdapterOptions,
): CommandAuthorizer {
  return async (invocation) => {
    const permission = invocation.command.permission;
    if (!permission || !/^[a-z][a-z0-9._-]*:[a-z][a-z0-9._-]*$/u.test(permission)) {
      throw new ApplicationError("Command permission must use resource:action syntax", {
        status: 500,
        code: "COMMAND_PERMISSION_INVALID",
      });
    }
    const context = invocation.requestContext;
    const identity = isRecord(context) && isTrustedIdentity(context["identity"]) ? context["identity"] : undefined;
    if (!isAuthenticatedTrustedIdentity(identity)) {
      throw new ApplicationError("Authentication required", { status: 401, code: "AUTHENTICATION_REQUIRED" });
    }
    const request: CommandAuthorizationRequest = {
      principal: { kind: "user", issuer: options.issuer, subject: identity.subject },
      applicationId: options.applicationId,
      domain: options.domain(invocation),
    };
    let resolved: unknown;
    try {
      resolved = await options.resolve(request);
    } catch {
      throw new ApplicationError("Authorization is unavailable", { status: 503, code: "AUTHORIZATION_UNAVAILABLE" });
    }
    const perms = isRecord(resolved) ? resolved["permissions"] : undefined;
    const catVersion = isRecord(resolved) ? resolved["permissionCatalogVersion"] : undefined;
    const catDigest = isRecord(resolved) ? resolved["permissionCatalogDigest"] : undefined;
    const appId = isRecord(resolved) ? resolved["applicationId"] : undefined;
    if (
      !Array.isArray(perms)
      || !perms.every((value: unknown): value is string => typeof value === "string")
      || (catVersion !== undefined && typeof catVersion !== "string")
      || (catDigest !== undefined && typeof catDigest !== "string")
      || appId !== options.applicationId
      || (options.catalog !== undefined && (
        catVersion !== options.catalog.version
        || (options.catalog.digest !== undefined && catDigest !== options.catalog.digest)
      ))
    ) {
      throw new ApplicationError("Authorization context is not bound to this application", {
        status: 503,
        code: "AUTHORIZATION_CONTEXT_INVALID",
      });
    }
    if (!perms.includes(permission)) {
      throw new ApplicationError("Permission denied", { status: 403, code: "PERMISSION_DENIED" });
    }
  };
}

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

export interface ErrorContext {
  request: Request;
  requestContext: unknown;
  frameworkCode: string | number | undefined;
}

export type ErrorMapper = (
  error: unknown,
  context: ErrorContext,
) => Response | undefined | Promise<Response | undefined>;

export function frameworkErrorCode(error: unknown): string {
  return error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code.toUpperCase().replaceAll("-", "_")
    : "UNKNOWN";
}

export interface ApplicationLifecycle {
  readonly initialized: boolean;
  readonly destroyed: boolean;
  initialize(): Promise<void>;
  destroy(): Promise<void>;
  readonly pendingWork: PendingWorkRegistry;
  waitForIdle(options?: { timeoutMs?: number; includeBackground?: boolean }): Promise<void>;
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

function resolveCompiledCommand(
  module: Pick<CompiledModule, "commands">,
  reference: string,
): CompiledCommand | undefined {
  const matches = (module.commands ?? []).filter((command) =>
    command.className === reference || command.name === reference);
  return matches.length === 1 ? matches[0] : undefined;
}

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
    { status: 501, code: codes[adapter] },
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
    const match = /^(?:([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*))\s*===\s*(["'])(.*)\2$/u.exec(branch.when);
    if (!match) {
      throw new ApplicationError(`Command "${command.name}" has an invalid branch selector`, {
        code: "COMMAND_BRANCH_SELECTOR_INVALID",
      });
    }
    const path = match[1] ?? "";
    const parts = path.split(".");
    const rootPart = parts[0];
    let value: unknown = rootPart === "body" || rootPart === "params" || rootPart === "query"
      ? input[rootPart]
      : input.body;
    for (const part of rootPart === "body" || rootPart === "params" || rootPart === "query" ? parts.slice(1) : parts) {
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
  throw new ApplicationError(`Command "${command.name}" has no matching RPC branch`, {
    status: 422,
    code: "COMMAND_BRANCH_UNMATCHED",
  });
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
          status: 401,
          code: "COMMAND_TENANT_CONTEXT_REQUIRED",
        });
      }
    }
    if (command.rpc !== undefined) {
      const adapter = Object.hasOwn(governance.rpc ?? {}, command.rpc) ? governance.rpc?.[command.rpc] : undefined;
      if (!adapter) {
        throw new ApplicationError("RPC governance adapter unavailable", { code: "COMMAND_RPC_UNAVAILABLE", status: 501 });
      }
      for (const capability of ["audit", "transaction", "idempotency"] as const) {
        const required = capability === "audit" ? !!command.audit : command[capability] === "required";
        if (required && adapter.capabilities[capability] !== true) throw missingGovernanceAdapter(command, capability);
      }
      const event = {
        kind: "command" as const,
        operation: command.name,
        ...executionTrace(invocation.requestContext),
      };
      await observeExecution(observer, { ...event, stage: "authorize" }, () => governance.authorize(selectedInvocation));
      return observeExecution(observer, { ...event, stage: `rpc:${command.rpc}` },
        () => adapter.execute(selectedInvocation, once(next)));
    }
    const audit = command.audit ? governance.audit : undefined;
    const transaction = command.transaction === "required" ? governance.transaction : undefined;
    const idempotency = command.idempotency === "required" ? governance.idempotency : undefined;

    if (command.audit && !audit) throw missingGovernanceAdapter(command, "audit");
    if (command.transaction === "required" && !transaction) throw missingGovernanceAdapter(command, "transaction");
    if (command.idempotency === "required" && !idempotency) throw missingGovernanceAdapter(command, "idempotency");

    try {
      const observe = <T>(stage: string, run: () => T | Promise<T>) =>
        observeExecution(observer, {
          kind: "command",
          operation: command.name,
          stage,
          ...executionTrace(invocation.requestContext),
        }, run);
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
    command,
    input: { body: options.input, params: {}, query: {} },
    request: options.request,
    requestContext: options.requestContext,
    services: options.services ?? {},
    ...(options.scope ? { scope: options.scope } : {}),
  };
  const aspects = composeAspects(
    descriptorPipeline(options.module, `module:${options.module.name}`, options.observer),
    descriptorPipeline(command, "command", options.observer),
  );
  const value = await createCommandExecutor(options.governance, options.observer)(
    invocation,
    once(() => aspects({
      kind: "command",
      name: command.name,
      input: options.input,
      request: options.request,
      requestContext: options.requestContext,
      services: invocation.services,
      ...(invocation.scope ? { scope: invocation.scope } : {}),
      metadata: command,
    }, once(() => options.handler(options.input)))),
  );
  return options.decode(value);
}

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
    command,
    input: { body: options.input, params: {}, query: {} },
    request: options.request,
    requestContext: options.requestContext,
    services: options.services ?? {},
    ...(options.scope ? { scope: options.scope } : {}),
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

const idempotencyKeyPattern = /^[A-Za-z0-9._:-]{1,512}$/u;

export function requireIdempotencyKey(invocation: CommandInvocation): string {
  const context = isRecord(invocation.requestContext) ? invocation.requestContext : {};
  const ctxKey = context["idempotencyKey"];
  const key = (typeof ctxKey === "string" ? ctxKey : undefined)
    ?? safeHeaderValue(invocation.request.headers.get(IDEMPOTENCY_KEY_HEADER), 512);
  if (!key || !idempotencyKeyPattern.test(key)) {
    throw new ApplicationError("A valid Idempotency-Key header is required", {
      status: 400,
      code: "IDEMPOTENCY_KEY_REQUIRED",
    });
  }
  return key;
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
    if (isRecord(error) && error["type"] === "response") {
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

export interface CreatedApplicationHost {
  readonly handle: (request: Request) => Promise<Response>;
  readonly initialize: () => Promise<void>;
  readonly destroy: () => Promise<void>;
  readonly waitForIdle: (options?: { timeoutMs?: number }) => Promise<void>;
  readonly initialized: boolean;
  readonly destroyed: boolean;
}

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

export function assertApplicationHost(value: unknown): CreatedApplicationHost {
  if (!isApplicationHost(value)) {
    throw new TypeError("Application host is invalid");
  }
  return value;
}

export type { ExecutionEvent, ExecutionObserver } from "./execution.js";
