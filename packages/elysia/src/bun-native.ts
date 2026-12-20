/**
 * Zero-Elysia native `Bun.serve({ routes })` host adapter for `@supacloud/compiler` modules.
 *
 * Designed specifically for Bun 1.5+ AOT (`bun compile --trim`) and lightweight
 * single-binary deployments:
 * - Zero runtime imports from `"elysia"` or `"exact-mirror"`, eliminating all
 *   `new Function()` route-compilation closures so `bun compile --trim` emits
 *   100% native machine code without falling back to JSC's bytecode interpreter.
 * - Dispatches exact and `:param` routes directly through Bun's C++/Rust
 *   `Bun.serve({ routes })` table when started as an HTTP server, and provides
 *   a deterministic in-memory segment/wildcard matcher on `.fetch(request)` for
 *   unit tests and embedded Function execution.
 * - Prioritizes build-time static TypeBox `Code()` validators (`route.validators`)
 *   and falls back to the zero-eval TypeBox `Value.Check` interpreter when only
 *   runtime `TSchema` objects are attached. Codec/transform schemas are rejected
 *   explicitly because this host does not perform schema decoding.
 */
import type { TSchema } from "typebox";
import { HasCodec, Value } from "typebox/value";
import type {
  CommandRuntimeGovernance,
  CommandRuntimeInvocation,
  CommandRuntimeMiddleware,
} from "@supacloud/app";
import { requireFeatureRequestContext } from "@supacloud/app";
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
import { commandErrorCode, commandErrorStatus } from "./command-errors";
import {
  runCompiledEffect,
  type CompiledEffectDescriptor,
  type SupaCloudEffectRuntime,
} from "./effect";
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
} from "./bun-native-router";

export type CompiledValueValidator = (value: unknown) => boolean;

export interface CompiledRouteValidators {
  readonly body?: CompiledValueValidator;
  readonly params?: CompiledValueValidator;
  readonly query?: CompiledValueValidator;
  readonly headers?: CompiledValueValidator;
  readonly cookie?: CompiledValueValidator;
  readonly response?: CompiledValueValidator;
  readonly responses?: Readonly<Record<string | number, CompiledValueValidator>>;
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
  inputFields?: readonly ("body" | "params" | "query" | "headers" | "cookie" | "context")[];
  response?: unknown;
  responses?: Record<string | number, unknown>;
  effect?: CompiledEffectDescriptor;
  effectMode?: "simple";
  contract?: {
    body?: "framework" | "domain";
    response?: "framework" | "native-json" | "binary" | "stream";
    evidence?: string;
  };
  schemaKinds?: Partial<Record<"body" | "params" | "query" | "headers" | "cookie" | "response", "opaque" | "declared">>;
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
  controllers: BunNativeCompiledController[];
  registerRoutes?(register: BunNativeRouteRegistrar): void;
  commands?: BunNativeCompiledCommand[];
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
  readonly set: {
    status?: number;
    headers: Record<string, string>;
  };
}

export type BunNativeRequestContextFactory<Value = unknown> = (
  request: Request,
  context: BunNativeHttpContext,
  signal?: AbortSignal,
) => Value | Promise<Value>;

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
  readonly requestContext?: BunNativeRequestContextFactory<RequestContext>;
  readonly commandGovernance?: BunNativeCommandGovernance;
  readonly commandExecutor?: BunNativeCommandExecutor;
  readonly errorMapper?: BunNativeErrorMapper;
  readonly effectRuntime?: SupaCloudEffectRuntime;
  readonly onExecution?: ExecutionObserver;
  readonly pendingWork?: { capacity?: number; shutdownTimeoutMs?: number };
  /**
   * Fail closed at startup if any declared non-opaque route contract schema lacks a
   * compile-time static validator (`route.validators`), preventing runtime fallback.
   */
  readonly requireStaticValidators?: boolean;
}

export interface BunNativeServeOptions {
  readonly hostname?: string;
  readonly port: number;
}

export interface BunNativeServer {
  readonly url: string;
  readonly port: number;
  stop(closeActiveConnections?: boolean): Promise<void>;
}

export interface BunNativeApplication {
  readonly initialized: boolean;
  readonly destroyed: boolean;
  readonly pendingWork: PendingWorkRegistry;
  /** Route map compatible with `Bun.serve({ routes })` for static and `:param` paths. */
  readonly routes: Readonly<Record<string, Readonly<Record<string, (request: Request) => Response | Promise<Response>>>>>;
  readonly fetch: (request: Request) => Response | Promise<Response>;
  readonly start: (options: BunNativeServeOptions) => BunNativeServer;
  readonly initialize: () => Promise<void>;
  readonly destroy: () => Promise<void>;
  readonly waitForIdle: (options?: { timeoutMs?: number; includeBackground?: boolean }) => Promise<void>;
}

export class BunNativeApplicationError extends Error {
  readonly expose = true as const;
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;
  readonly metadata?: ErrorMetadata;

  constructor(
    message: string,
    options: { status?: number; code?: string; details?: unknown; metadata?: ErrorMetadata } = {},
  ) {
    super(message);
    this.name = "ApplicationError";
    this.status = options.status ?? 500;
    this.code = options.code ?? "INTERNAL_ERROR";
    this.details = options.details;
    this.metadata = options.metadata;
  }
}

const VERIFIED_JWT_SUBJECT_HEADER = "x-supacloud-jwt-sub";
const EXECUTION_ID_HEADER = "x-sb-execution-id";
const IDEMPOTENCY_KEY_HEADER = "idempotency-key";
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{1,512}$/u;
const TYPEBOX_KIND = Symbol.for("TypeBox.Kind");
const RESPONSE_STATUS_PATTERN = /^[1-5]\d{2}$/u;
const RESPONSE_FAMILY_PATTERN = /^([1-5])(?:xx|XX)$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return value instanceof Promise;
}

function safeHeaderValue(value: string | null, maxLength: number): string | undefined {
  if (!value || value.length > maxLength || /[\u0000-\u001f\u007f]/u.test(value)) {
    return undefined;
  }
  return value;
}

function bearerToken(request: Request): string | undefined {
  const authorization = request.headers.get("authorization");
  const match = authorization?.match(/^Bearer\s+(.+)$/iu);
  return match?.[1] ? safeHeaderValue(match[1], 16_384) : undefined;
}

function defaultNativeRequestContext(request: Request) {
  const subject = safeHeaderValue(request.headers.get(VERIFIED_JWT_SUBJECT_HEADER), 1_024);
  const accessToken = subject ? bearerToken(request) : undefined;
  const requestId = safeHeaderValue(request.headers.get("x-request-id"), 128)
    ?? safeHeaderValue(request.headers.get(EXECUTION_ID_HEADER), 256)
    ?? crypto.randomUUID();
  const idempotencyKey = safeHeaderValue(request.headers.get(IDEMPOTENCY_KEY_HEADER), 512);
  const identity: { authenticated: boolean; subject?: string; accessToken?: string } = {
    authenticated: subject !== undefined,
    ...(subject === undefined ? {} : { subject }),
  };
  if (accessToken !== undefined) {
    Object.defineProperty(identity, "accessToken", {
      value: accessToken,
      enumerable: false,
      configurable: false,
    });
  }
  return {
    requestId,
    request,
    identity,
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
  };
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

function compileValidator(
  explicit: CompiledValueValidator | undefined,
  schema: unknown,
  schemaKind: "opaque" | "declared" | undefined,
): CompiledValueValidator | undefined {
  if (schema === undefined) return explicit;
  if (schemaKind === "opaque" || isOpaqueRuntimeSchema(schema)) return undefined;
  if (!isTypeBoxSchema(schema)) return explicit;
  if (HasCodec(schema) || hasTypeBoxCodec(schema)) {
    throw new BunNativeApplicationError(
      "TypeBox codec/transform schemas are not supported by the Bun native host",
      { code: "ROUTE_SCHEMA_CODEC_UNSUPPORTED" },
    );
  }
  if (explicit !== undefined) return explicit;
  // Avoid runtime TypeBox code generation; static AOT validators are supplied by
  // route.validators, and the interpreter is the safe zero-eval fallback.
  return (value: unknown) => Value.Check(schema, value);
}

interface ResponseSchemaEntry {
  readonly exact: ReadonlyMap<number, CompiledValueValidator | null>;
  readonly families: ReadonlyMap<number, CompiledValueValidator | null>;
  readonly hasDefault: boolean;
  readonly defaultValidator: CompiledValueValidator | null | undefined;
}

function compileResponseMap(
  responses: Record<string | number, unknown> | undefined,
  explicitValidators: Readonly<Record<string | number, CompiledValueValidator>> | undefined,
): ResponseSchemaEntry | undefined {
  if (!responses) return undefined;
  const exact = new Map<number, CompiledValueValidator | null>();
  const families = new Map<number, CompiledValueValidator | null>();
  let hasDefault = false;
  let defaultValidator: CompiledValueValidator | null | undefined;

  for (const [selector, schema] of Object.entries(responses)) {
    const explicit = explicitValidators?.[selector]
      ?? explicitValidators?.[selector.toUpperCase()]
      ?? explicitValidators?.[selector.toLowerCase()];
    const validator = compileValidator(explicit, schema, undefined) ?? null;
    if (RESPONSE_STATUS_PATTERN.test(selector)) {
      exact.set(Number(selector), validator);
      continue;
    }
    if (selector === "default") {
      hasDefault = true;
      defaultValidator = validator;
      continue;
    }
    const family = RESPONSE_FAMILY_PATTERN.exec(selector);
    if (family?.[1]) {
      families.set(Number(family[1]), validator);
      continue;
    }
    throw new TypeError(`Unsupported response selector "${selector}"`);
  }

  return { exact, families, hasDefault, defaultValidator };
}

function resolveResponseValidator(
  entry: ResponseSchemaEntry,
  status: number,
): { declared: boolean; validator: CompiledValueValidator | null } {
  if (entry.exact.has(status)) {
    return { declared: true, validator: entry.exact.get(status) ?? null };
  }
  const family = Math.floor(status / 100);
  if (entry.families.has(family)) {
    return { declared: true, validator: entry.families.get(family) ?? null };
  }
  if (entry.hasDefault) {
    return { declared: true, validator: entry.defaultValidator ?? null };
  }
  return { declared: false, validator: null };
}

function joinPaths(prefix: string, path: string): string {
  const joined = `${prefix}/${path}`.replace(/\/{2,}/gu, "/");
  return joined.length > 1 ? joined.replace(/\/+$/u, "") : joined;
}

function parseQueryParams(
  url: string,
  transforms: Record<string, "number" | "boolean" | "string"> | undefined,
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
    const transform = transforms?.[key];
    if (transform === "number") {
      result[key] = rawValue.trim() === "" ? Number.NaN : Number(rawValue);
    } else if (transform === "boolean") {
      result[key] = rawValue === "true" ? true : rawValue === "false" ? false : rawValue;
    } else {
      result[key] = rawValue;
    }
  }
  return result;
}

function applyParamTransforms(
  rawParams: Readonly<Record<string, string>>,
  transforms: Record<string, "number" | "boolean" | "string"> | undefined,
  defaults: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!transforms && !defaults) return { ...rawParams };
  const result: Record<string, unknown> = defaults ? { ...defaults } : {};
  for (const [key, rawValue] of Object.entries(rawParams)) {
    const transform = transforms?.[key];
    if (transform === "number") {
      result[key] = rawValue.trim() === "" ? Number.NaN : Number(rawValue);
    } else if (transform === "boolean") {
      result[key] = rawValue === "true" ? true : rawValue === "false" ? false : rawValue;
    } else {
      result[key] = rawValue;
    }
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

function isPublicError(
  error: unknown,
): error is Error & {
  readonly expose: true;
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;
  readonly metadata?: ErrorMetadata;
} {
  if (!(error instanceof Error) || !isRecord(error)) return false;
  return error["expose"] === true
    && typeof error["status"] === "number"
    && Number.isInteger(error["status"])
    && error["status"] >= 400
    && error["status"] <= 599
    && typeof error["code"] === "string"
    && error["code"].length > 0;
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
  if (isPublicError(error)) {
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
    return Response.json({
      ok: false,
      code: "VALIDATION_ERROR",
      message: "Request validation failed",
    }, { status: 422 });
  }
  if (frameworkCode === "RESPONSE_VALIDATION") {
    return Response.json({
      ok: false,
      code: "RESPONSE_VALIDATION_ERROR",
      message: "Response validation failed",
    }, { status: 500 });
  }
  return Response.json({
    ok: false,
    code: "INTERNAL_ERROR",
    message: "Internal Server Error",
  }, { status: 500 });
}

function withDefaultContentType(
  setHeaders: Record<string, string>,
  defaultContentType: string,
): Record<string, string> {
  for (const key of Object.keys(setHeaders)) {
    if (key.toLowerCase() === "content-type") {
      return setHeaders;
    }
  }
  return { "content-type": defaultContentType, ...setHeaders };
}

function serializeResultToResponse(
  value: unknown,
  set: { status?: number; headers: Record<string, string> },
  method: string,
): Response {
  if (value instanceof Response) return value;
  const status = set.status ?? 200;
  const hasCustomHeaders = Object.keys(set.headers).length > 0;
  if (status === 204 || status === 205 || status === 304 || value === undefined) {
    return new Response(null, {
      status,
      ...(hasCustomHeaders ? { headers: set.headers } : {}),
    });
  }
  if (typeof value === "string") {
    const headers = hasCustomHeaders
      ? withDefaultContentType(set.headers, "text/plain;charset=utf-8")
      : { "content-type": "text/plain;charset=utf-8" };
    return new Response(method === "HEAD" ? null : value, { status, headers });
  }
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value) || value instanceof ReadableStream || value instanceof Blob) {
    return new Response(method === "HEAD" ? null : (value as BodyInit), {
      status,
      ...(hasCustomHeaders ? { headers: set.headers } : {}),
    });
  }
  const body = JSON.stringify(value);
  const headers = hasCustomHeaders
    ? withDefaultContentType(set.headers, "application/json")
    : { "content-type": "application/json" };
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
  readonly execute: (request: Request, preExtractedParams?: Readonly<Record<string, string>>) => Response | Promise<Response>;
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
      // Wildcards stay in the fallback matcher so exact param capture `*` matches SupaCloud's client contract.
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
  routes?: Record<string, Record<string, (request: Request) => Response | Promise<Response>>>;
  fetch: (request: Request) => Response | Promise<Response>;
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
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(candidate)) {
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

function canUseDirectRoute(
  compiled: BunNativeCompiledModule,
  controller: BunNativeCompiledController,
  route: BunNativeCompiledRoute,
): boolean {
  return route.executionMode === "direct"
    && route.directInvoker !== undefined
    && controller.scope === "application"
    && compiled.createRequestScope === undefined
    && compiled.aspectPipeline === undefined
    && (compiled.aspects?.length ?? 0) === 0
    && route.aspectPipeline === undefined
    && (route.aspects?.length ?? 0) === 0
    && route.command === undefined
    && route.effect === undefined
    && route.responses === undefined;
}

function shouldParseRequestBody(route: BunNativeCompiledRoute): boolean {
  if (route.parse === "none") return false;
  if (route.method === "GET" || route.method === "HEAD" || route.method === "OPTIONS") return false;
  if (route.method === "DELETE" && route.allowDeleteBody !== true && route.body === undefined) return false;
  return true;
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
  const imported: Record<string, Record<string, unknown>> = {};
  const moduleServices: Array<{ module: BunNativeCompiledModule; services: Record<string, unknown> }> = [];

  const exactRoutesByMethod = new Map<string, Map<string, RegisteredNativeRoute>>();
  const patternRoutesByMethod = new Map<string, RegisteredNativeRoute[]>();
  const bunServeRoutes: Record<string, Record<string, (request: Request) => Response | Promise<Response>>> = {};
  let nextRouteOrder = 0;

  const supportedMethods = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
  const supportedFields = new Set([
    "method", "path", "handler", "body", "params", "query", "headers", "cookie", "validators",
    "response", "responses", "contract", "schemaKinds", "nativeResponse", "inputFields", "invoker",
    "effectMode", "effect", "directInvoker", "directInvokerFast", "executionMode",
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

  for (const compiled of options.modules ?? []) {
    const services = compiled.createServices(options.deps ?? {}, imported);
    imported[compiled.name] = services;
    moduleServices.push({ module: compiled, services });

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
          || (route.allowDeleteBody !== undefined && (route.allowDeleteBody !== true || route.method !== "DELETE" || route.body === undefined))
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
        const httpPolicies = route.data?.["httpPolicies"];
        if (
          httpPolicies !== undefined
          && (!Array.isArray(httpPolicies) || httpPolicies.length > 0)
        ) {
          throw new BunNativeApplicationError(
            `Route ${route.method} ${fullPath} declares httpPolicies which the Bun native host does not execute`,
            { code: "ROUTE_HTTP_POLICIES_UNSUPPORTED" },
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

      for (const field of ["body", "params", "query", "headers", "cookie"] as const) {
        if (field === "body" && route.parse === "none") continue;
        const schema = route[field];
        if (schema !== undefined && hasTypeBoxCodec(schema)) {
          throw new BunNativeApplicationError(
            `Route ${route.method} ${path} declares a runtime codec/transform schema on "${field}" unsupported by Bun native host`,
            { code: "ROUTE_SCHEMA_CODEC_UNSUPPORTED" },
          );
        }
        if (
          options.requireStaticValidators === true
          && schema !== undefined
          && route.schemaKinds?.[field] !== "opaque"
          && !isOpaqueRuntimeSchema(schema)
          && typeof route.validators?.[field] !== "function"
        ) {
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
          if (
            options.requireStaticValidators === true
            && schema !== undefined
            && !isOpaqueRuntimeSchema(schema)
            && typeof explicitResponseValidator !== "function"
          ) {
            throw new BunNativeApplicationError(
              `Route ${route.method} ${path} requires a compile-time static validator for response "${selector}"`,
              { code: "ROUTE_STATIC_VALIDATOR_REQUIRED" },
            );
          }
        }
      } else if (route.response !== undefined) {
        if (hasTypeBoxCodec(route.response)) {
          throw new BunNativeApplicationError(
            `Route ${route.method} ${path} declares a runtime codec/transform response schema unsupported by Bun native host`,
            { code: "ROUTE_SCHEMA_CODEC_UNSUPPORTED" },
          );
        }
        if (
          options.requireStaticValidators === true
          && route.schemaKinds?.response !== "opaque"
          && !isOpaqueRuntimeSchema(route.response)
          && typeof route.validators?.response !== "function"
        ) {
          throw new BunNativeApplicationError(
            `Route ${route.method} ${path} requires a compile-time static validator for "response"`,
            { code: "ROUTE_STATIC_VALIDATOR_REQUIRED" },
          );
        }
      }

      const validateBody = compileValidator(route.validators?.body, route.body, route.schemaKinds?.body);
      const validateParams = compileValidator(route.validators?.params, route.params, route.schemaKinds?.params);
      const validateQuery = compileValidator(route.validators?.query, route.query, route.schemaKinds?.query);
      const validateHeaders = compileValidator(route.validators?.headers, route.headers, route.schemaKinds?.headers);
      const validateCookie = compileValidator(route.validators?.cookie, route.cookie, route.schemaKinds?.cookie);
      const validateSingleResponse = route.responses === undefined
        ? compileValidator(route.validators?.response, route.response, route.schemaKinds?.response)
        : undefined;
      const responseMapEntry = compileResponseMap(
        route.responses,
        route.validators?.responses,
      );

      const parseBodyEnabled = shouldParseRequestBody(route);
      const needsQuery = validateQuery !== undefined
        || route.queryTransforms !== undefined
        || route.queryDefaults !== undefined
        || route.inputFields === undefined
        || route.inputFields.includes("query");
      const needsHeaders = validateHeaders !== undefined
        || route.inputFields === undefined
        || route.inputFields.includes("headers");
      const needsCookie = validateCookie !== undefined
        || route.inputFields === undefined
        || route.inputFields.includes("cookie");

      const directEligible = canUseDirectRoute(compiled, controller, route)
        && options.onExecution === undefined
        && options.requestContext === undefined
        && options.pendingWork === undefined
        && route.idempotency !== "required";

      const rawDirectController: unknown = services[controller.serviceKey];
      const directController: Record<string, unknown> | undefined =
        directEligible && isRecord(rawDirectController) ? rawDirectController : undefined;
      const directMethod: unknown = directController?.[route.handler];
      const fastInvoker = route.directInvokerFast;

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

      const validateAndSerializeOutput = (
        output: unknown,
        set: { status?: number; headers: Record<string, string> },
        request: Request,
        requestContext: unknown,
      ): Response | Promise<Response> => {
        const status = output instanceof Response ? output.status : (set.status ?? 200);
        if (responseMapEntry !== undefined) {
          const resolved = resolveResponseValidator(responseMapEntry, status);
          const transport = route.contract?.response;
          const exemptTransport = (transport === "binary" || transport === "stream") && status >= 200 && status < 300;
          if (!resolved.declared && !exemptTransport) {
            return mapFailure(
              new BunNativeApplicationError("Response validation failed", {
                status: 500,
                code: "RESPONSE_CONTRACT_UNDECLARED",
              }),
              "RESPONSE_CONTRACT_UNDECLARED",
              request,
              requestContext,
            );
          }
          if (resolved.validator && !(output instanceof Response) && !resolved.validator(output)) {
            return mapFailure(
              new BunNativeApplicationError("Response validation failed", {
                status: 500,
                code: "RESPONSE_VALIDATION_ERROR",
              }),
              "RESPONSE_VALIDATION",
              request,
              requestContext,
            );
          }
        } else if (validateSingleResponse && !(output instanceof Response)) {
          if (!validateSingleResponse(output)) {
            return mapFailure(
              new BunNativeApplicationError("Response validation failed", {
                status: 500,
                code: "RESPONSE_VALIDATION_ERROR",
              }),
              "RESPONSE_VALIDATION",
              request,
              requestContext,
            );
          }
        }
        const serialized = serializeResultToResponse(output, set, request.method);
        if (request.method === "HEAD" && serialized.body !== null) {
          return new Response(null, { status: serialized.status, headers: serialized.headers });
        }
        return serialized;
      };

      const executeFastSyncOrAsync = (
        request: Request,
        params: Record<string, unknown>,
        query: Record<string, unknown>,
        body: unknown,
        headers: Record<string, string>,
        cookie: Record<string, string>,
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
        const set: { status?: number; headers: Record<string, string> } = { headers: {} };
        const ctx: BunNativeHttpContext = { request, params, query, body, headers, cookie, set };
        try {
          const rawResult = directController && typeof directMethod === "function" && fastInvoker
            ? fastInvoker(directController, directMethod as (...args: unknown[]) => unknown, ctx)
            : route.directInvoker!(services[controller.serviceKey] as BunNativeControllerInvokerTarget, ctx);
          if (isPromiseLike(rawResult)) {
            return rawResult.then(
              (resolved) => validateAndSerializeOutput(resolved, set, request, undefined),
              (error: unknown) => mapFailure(error, undefined, request, undefined),
            );
          }
          return validateAndSerializeOutput(rawResult, set, request, undefined);
        } catch (error) {
          return mapFailure(error, undefined, request, undefined);
        }
      };

      const executeGovernedPipeline = async (
        request: Request,
        params: Record<string, unknown>,
        query: Record<string, unknown>,
        body: unknown,
        headers: Record<string, string>,
        cookie: Record<string, string>,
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
        const set: { status?: number; headers: Record<string, string> } = { headers: {} };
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
          requestContext = options.requestContext
            ? await options.requestContext(request, httpCtx, signal)
            : defaultNativeRequestContext(request);

          if (route.idempotency === "required") {
            const key = safeHeaderValue(request.headers.get(IDEMPOTENCY_KEY_HEADER), 512);
            if (!key || !IDEMPOTENCY_KEY_PATTERN.test(key)) {
              throw new BunNativeApplicationError("A valid Idempotency-Key header is required", {
                status: 400,
                code: "IDEMPOTENCY_KEY_REQUIRED",
              });
            }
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
                headers,
                cookie,
                context: requestContext,
                request,
                ...(requestScope ? { scope: requestScope } : {}),
                requestContext,
              }
            : {
                body: route.parse === "none" ? undefined : body,
                params,
                query,
                ...(route.inputFields.includes("headers") ? { headers } : {}),
                ...(route.inputFields.includes("cookie") ? { cookie } : {}),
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
                  (result) => {
                    if (!(result instanceof Response)) freezeAspectData(result);
                  },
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
          return await validateAndSerializeOutput(output, set, request, requestContext);
        } catch (error) {
          return await mapFailure(error, undefined, request, requestContext);
        } finally {
          if (requestScope && compiled.destroyRequestScope) {
            try {
              await compiled.destroyRequestScope(requestScope);
            } catch (cleanupError) {
              console.error(`supacloud: request scope cleanup failed for "${compiled.name}"`, cleanupError);
            }
          }
          completeWork?.();
        }
      };

      const executeRoute = (
        request: Request,
        preExtractedParams: Readonly<Record<string, string>> = {},
      ): Response | Promise<Response> => {
        const params = applyParamTransforms(
          preExtractedParams,
          route.paramTransforms,
          route.paramDefaults,
        );
        const query = needsQuery
          ? parseQueryParams(request.url, route.queryTransforms, route.queryDefaults)
          : {};
        const headers = needsHeaders ? parseHeadersObject(request.headers) : {};
        const cookie = needsCookie ? parseCookies(request.headers.get("cookie")) : {};

        if (!parseBodyEnabled) {
          return directEligible
            ? executeFastSyncOrAsync(request, params, query, undefined, headers, cookie)
            : executeGovernedPipeline(request, params, query, undefined, headers, cookie);
        }

        const contentType = request.headers.get("content-type") ?? "";
        const isJson = contentType.includes("application/json") || contentType.includes("+json");
        return request.text().then(
          (rawText) => {
            let parsedBody: unknown;
            if (rawText.length === 0) {
              if (isJson && validateBody !== undefined) {
                return mapFailure(new Error("Empty JSON request body"), "PARSE", request, undefined);
              }
              parsedBody = undefined;
            } else if (isJson || route.body !== undefined || validateBody !== undefined) {
              try {
                parsedBody = JSON.parse(rawText);
              } catch (parseError) {
                return mapFailure(parseError, "PARSE", request, undefined);
              }
            } else {
              parsedBody = rawText;
            }
            return directEligible
              ? executeFastSyncOrAsync(request, params, query, parsedBody, headers, cookie)
              : executeGovernedPipeline(request, params, query, parsedBody, headers, cookie);
          },
          (readError: unknown) => mapFailure(readError, "PARSE", request, undefined),
        );
      };

      const parsedPath = parseRouteSegments(path);
      const entry: RegisteredNativeRoute = {
        method: route.method,
        path,
        order: nextRouteOrder++,
        isBunServeNativePath: parsedPath.isBunServeNativePath,
        segments: parsedPath.segments,
        execute: executeRoute,
      };

      const hasDynamicSegments = parsedPath.segments.some((seg) => seg.kind !== "static");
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
        pathHandlers[route.method] = (request: Request) =>
          executeRoute(request, readBunNativeParams(request) ?? {});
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
    const startup = pendingWork.run({ name: "application.startup", kind: "startup" }, async () => {
      for (const { module, services } of moduleServices) {
        await module.initializeServices?.(services);
      }
      initialized = !destroyed;
    }).catch(async (error: unknown) => {
      try {
        await destroy();
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], "Application initialization failed and cleanup failed");
      }
      throw error;
    });
    initializationPromise = startup;
    return startup;
  };

  const destroy = (): Promise<void> => {
    if (destructionPromise) return destructionPromise;
    destroyed = true;
    pendingWork.close();
    destructionPromise = Promise.resolve().then(async () => {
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

  const matchRoute = (method: string, pathname: string): {
    readonly route: RegisteredNativeRoute;
    readonly params: Record<string, string>;
  } | undefined => {
    const exact = exactRoutesByMethod.get(method)?.get(pathname);
    if (exact) return { route: exact, params: {} };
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

  const fetchHandler = (request: Request): Response | Promise<Response> => {
    const pathname = extractPathname(request.url);
    const matched = matchRoute(request.method, pathname)
      ?? (request.method === "HEAD" ? matchRoute("GET", pathname) : undefined);
    if (!matched) {
      return Response.json({
        ok: false,
        code: "NOT_FOUND",
        message: "Route not found",
      }, { status: 404 });
    }
    return matched.route.execute(request, matched.params);
  };

  const frozenRoutes: Record<string, Readonly<Record<string, (request: Request) => Response | Promise<Response>>>> = {};
  const bunServeDispatchTable: Record<string, Record<string, (request: Request) => Response | Promise<Response>>> = {};
  for (const [routePath, handlers] of Object.entries(bunServeRoutes)) {
    const publicHandlers = handlers["GET"] !== undefined && handlers["HEAD"] === undefined
      ? { ...handlers, HEAD: handlers["GET"] }
      : { ...handlers };
    frozenRoutes[routePath] = Object.freeze(publicHandlers);
    const withFallback: Record<string, (request: Request) => Response | Promise<Response>> = { ...publicHandlers };
    for (const method of ALL_BUN_HTTP_METHODS) {
      withFallback[method] ??= fetchHandler;
    }
    bunServeDispatchTable[routePath] = withFallback;
  }

  return {
    get initialized() {
      return initialized;
    },
    get destroyed() {
      return destroyed;
    },
    pendingWork,
    routes: Object.freeze(frozenRoutes),
    fetch: fetchHandler,
    start: ({ hostname = "127.0.0.1", port }) => {
      const server = resolveBunServe()({
        hostname,
        port,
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
    },
    initialize,
    destroy,
    waitForIdle: (idleOptions) => pendingWork.waitForIdle(idleOptions),
  };
}
