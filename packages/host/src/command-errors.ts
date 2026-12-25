import type { CommandErrorCode } from "@supacloud/contracts";

export function commandErrorCode(error: unknown): CommandErrorCode | undefined {
  // Installed adapters may load separate copies of the protocol package.
  // Accept only named Error instances with an allowlisted protocol code.
  if (!(error instanceof Error) || error.name !== "CommandError" || !("code" in error)) return undefined;
  switch (error.code) {
    case "COMMAND_INPUT_INVALID":
    case "COMMAND_REJECTED":
    case "COMMAND_IDEMPOTENCY_CONFLICT":
    case "COMMAND_INPUT_EXPIRED":
    case "COMMAND_UNAVAILABLE":
    case "COMMAND_RECEIPT_INVALID":
    case "COMMAND_OUTCOME_UNKNOWN":
      return error.code;
    default: return undefined;
  }
}

export function commandErrorStatus(code: CommandErrorCode): number {
  switch (code) {
    case "COMMAND_INPUT_INVALID": return 400;
    case "COMMAND_REJECTED": return 403;
    case "COMMAND_IDEMPOTENCY_CONFLICT": return 409;
    case "COMMAND_INPUT_EXPIRED": return 410;
    case "COMMAND_UNAVAILABLE":
    case "COMMAND_RECEIPT_INVALID":
    case "COMMAND_OUTCOME_UNKNOWN":
    default: return 503;
  }
}

export type AspectProtocolErrorCode =
  | "ASPECT_PRECONDITION_FAILED"
  | "ASPECT_POSTCONDITION_FAILED"
  | "ASPECT_CACHE_IDENTITY_REQUIRED"
  | "ROUTE_PERMISSION_DENIED"
  | "ROUTE_PERMISSION_MISSING"
  | "ASPECT_RATE_LIMITED"
  | "ASPECT_BULKHEAD_REJECTED"
  | "ASPECT_CIRCUIT_OPEN"
  | "ASPECT_TIMEOUT";

export interface AspectHttpErrorDetail {
  readonly path: string;
  readonly message: string;
  readonly checkId?: string;
}

export interface AspectHttpErrorResolution {
  readonly status: number;
  readonly code: AspectProtocolErrorCode;
  readonly message: string;
  readonly details?: readonly AspectHttpErrorDetail[];
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !isUnknownArray(value);
}

function isErrorWithCodeRecord(value: unknown): value is Error & Record<string, unknown> {
  return value instanceof Error && "code" in value;
}

function extractPreconditionDetails(error: Readonly<Record<string, unknown>>): readonly AspectHttpErrorDetail[] | undefined {
  const rawViolations = error["violations"];
  if (isUnknownArray(rawViolations)) {
    const normalized: AspectHttpErrorDetail[] = [];
    for (const item of rawViolations) {
      if (!isPlainRecord(item)) continue;
      const path = typeof item["path"] === "string" ? item["path"] : "";
      const message = typeof item["message"] === "string" ? item["message"] : "Contract precondition failed";
      const checkId = typeof item["checkId"] === "string" ? item["checkId"] : undefined;
      normalized.push({
        path,
        message,
        ...(checkId !== undefined ? { checkId } : {}),
      });
    }
    if (normalized.length > 0) return normalized;
  }
  const single = error["violation"];
  if (isPlainRecord(single)) {
    const checkId = typeof single["checkId"] === "string" ? single["checkId"] : undefined;
    const path = typeof single["path"] === "string"
      ? single["path"]
      : (checkId ?? "");
    const message = typeof single["message"] === "string" ? single["message"] : "Contract precondition failed";
    return [{
      path,
      message,
      ...(checkId !== undefined ? { checkId } : {}),
    }];
  }
  return undefined;
}

/**
 * Deterministic protocol mapping for static `@supacloud/app` and compiler-generated
 * `AspectExecutionError` / `ContractViolationError` / `CompiledContractError` / `RoutePermissionDeniedError`
 * rejections across separate module instances.
 */
export function resolveAspectHttpError(error: unknown): AspectHttpErrorResolution | undefined {
  if (!isErrorWithCodeRecord(error)) return undefined;
  if (
    error.name !== "AspectExecutionError"
    && error.name !== "ContractViolationError"
    && error.name !== "CompiledContractError"
    && error.name !== "RoutePermissionDeniedError"
  ) {
    return undefined;
  }
  switch (error["code"]) {
    case "ASPECT_PRECONDITION_FAILED": {
      const details = extractPreconditionDetails(error);
      return {
        status: 422,
        code: "ASPECT_PRECONDITION_FAILED",
        message: "Contract precondition failed",
        ...(details !== undefined ? { details } : {}),
      };
    }
    case "ASPECT_CACHE_IDENTITY_REQUIRED":
      return {
        status: 401,
        code: "ASPECT_CACHE_IDENTITY_REQUIRED",
        message: "Authentication or tenant identity is required",
      };
    case "ROUTE_PERMISSION_DENIED":
      return {
        status: 403,
        code: "ROUTE_PERMISSION_DENIED",
        message: "Permission denied",
      };
    case "ASPECT_RATE_LIMITED":
      return {
        status: 429,
        code: "ASPECT_RATE_LIMITED",
        message: "Rate limit exceeded",
      };
    case "ASPECT_BULKHEAD_REJECTED":
      return {
        status: 503,
        code: "ASPECT_BULKHEAD_REJECTED",
        message: "Concurrency bulkhead capacity exceeded",
      };
    case "ASPECT_CIRCUIT_OPEN":
      return {
        status: 503,
        code: "ASPECT_CIRCUIT_OPEN",
        message: "Circuit breaker is open",
      };
    case "ASPECT_TIMEOUT":
      return {
        status: 504,
        code: "ASPECT_TIMEOUT",
        message: "Operation timed out",
      };
    case "ASPECT_POSTCONDITION_FAILED":
      return {
        status: 500,
        code: "ASPECT_POSTCONDITION_FAILED",
        message: "Internal contract postcondition failed",
      };
    case "ROUTE_PERMISSION_MISSING":
      return {
        status: 500,
        code: "ROUTE_PERMISSION_MISSING",
        message: "Route permission metadata is missing",
      };
    default:
      return undefined;
  }
}

/**
 * Classifies deterministic static aspect / contract / permission rejections that
 * cannot succeed by re-delivering the identical queue claim payload, allowing queue
 * workers to dead-letter immediately rather than burning `maxAttempts` retries.
 * Transient resilience rejections (`ASPECT_RATE_LIMITED`, `ASPECT_BULKHEAD_REJECTED`,
 * `ASPECT_CIRCUIT_OPEN`, `ASPECT_TIMEOUT`) remain retryable.
 */
export function isNonRetryableAspectProtocolError(error: unknown): boolean {
  const resolved = resolveAspectHttpError(error);
  if (!resolved) return false;
  switch (resolved.code) {
    case "ASPECT_PRECONDITION_FAILED":
    case "ASPECT_CACHE_IDENTITY_REQUIRED":
    case "ROUTE_PERMISSION_DENIED":
    case "ROUTE_PERMISSION_MISSING":
      return true;
    default:
      return false;
  }
}
