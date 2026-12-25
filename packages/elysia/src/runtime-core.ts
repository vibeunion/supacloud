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
    this.metadata = options.metadata;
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
  idempotencyKey?: string;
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
