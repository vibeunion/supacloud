import type { EffectErrorMapping } from "./decorators";

export interface GovernanceErrorMapping extends EffectErrorMapping {
  readonly retryable?: boolean;
  readonly outcomeUnknown?: boolean;
}

/**
 * Built-in governance error mappings shared by compiled Effect HTTP routes,
 * ModelCommand boundaries, and Feature adapters.
 */
export const STANDARD_GOVERNANCE_ERRORS = [
  { tag: "AUTHENTICATION_REQUIRED", status: 401, code: "AUTHENTICATION_REQUIRED" },
  { tag: "FEATURE_CONTEXT_REQUIRED", status: 401, code: "FEATURE_CONTEXT_REQUIRED" },
  { tag: "PERMISSION_DENIED", status: 403, code: "PERMISSION_DENIED" },
  { tag: "COMMAND_REJECTED", status: 403, code: "COMMAND_REJECTED" },
  { tag: "COMMAND_INPUT_INVALID", status: 400, code: "COMMAND_INPUT_INVALID" },
  { tag: "FEATURE_NOT_FOUND", status: 404, code: "FEATURE_NOT_FOUND" },
  { tag: "VERSION_CONFLICT", status: 409, code: "VERSION_CONFLICT" },
  { tag: "FEATURE_TRANSITION_CONFLICT", status: 409, code: "FEATURE_TRANSITION_CONFLICT" },
  { tag: "COMMAND_IDEMPOTENCY_CONFLICT", status: 409, code: "COMMAND_IDEMPOTENCY_CONFLICT" },
  { tag: "FEATURE_ENTITY_RESULT_MISMATCH", status: 409, code: "FEATURE_ENTITY_RESULT_MISMATCH" },
  { tag: "FEATURE_OPERATION_RESULT_MISMATCH", status: 409, code: "FEATURE_OPERATION_RESULT_MISMATCH" },
  { tag: "COMMAND_RECEIPT_INVALID", status: 409, code: "COMMAND_RECEIPT_INVALID" },
  { tag: "PAYLOAD_TOO_LARGE", status: 413, code: "PAYLOAD_TOO_LARGE" },
  { tag: "UNSUPPORTED_MEDIA_TYPE", status: 415, code: "UNSUPPORTED_MEDIA_TYPE" },
  { tag: "COMMAND_OUTCOME_UNKNOWN", status: 503, code: "COMMAND_OUTCOME_UNKNOWN", outcomeUnknown: true },
  { tag: "COMMAND_UNAVAILABLE", status: 503, code: "COMMAND_UNAVAILABLE" },
  { tag: "FEATURE_ADAPTER_UNAVAILABLE", status: 503, code: "FEATURE_ADAPTER_UNAVAILABLE" },
] as const satisfies readonly GovernanceErrorMapping[];

export type StandardGovernanceErrorTag = (typeof STANDARD_GOVERNANCE_ERRORS)[number]["tag"];

export type StandardGovernanceError = {
  [K in StandardGovernanceErrorTag]: { readonly _tag: K };
}[StandardGovernanceErrorTag];

const STANDARD_ERROR_TAGS: ReadonlySet<string> = new Set(
  STANDARD_GOVERNANCE_ERRORS.map((entry) => entry.tag),
);

function isStandardGovernanceTag(value: unknown): value is StandardGovernanceErrorTag {
  return typeof value === "string" && STANDARD_ERROR_TAGS.has(value);
}

function parseHttpStatus(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599) {
    return value;
  }
  if (typeof value === "string" && /^\d{3}$/.test(value.trim())) {
    return Number(value.trim());
  }
  return null;
}

function mapHttpStatusToGovernanceTag(httpStatus: number): StandardGovernanceErrorTag | null {
  switch (httpStatus) {
    case 400:
      return "COMMAND_INPUT_INVALID";
    case 401:
      return "AUTHENTICATION_REQUIRED";
    case 403:
      return "PERMISSION_DENIED";
    case 404:
      return "FEATURE_NOT_FOUND";
    case 409:
      return "VERSION_CONFLICT";
    case 413:
      return "PAYLOAD_TOO_LARGE";
    case 415:
      return "UNSUPPORTED_MEDIA_TYPE";
    default:
      return null;
  }
}

/**
 * Combine built-in governance error mappings with domain-specific error mappings.
 * Domain mappings override built-in entries that share the same tag.
 */
export function withStandardErrors<const T extends readonly GovernanceErrorMapping[]>(
  domainErrors?: T,
): readonly GovernanceErrorMapping[] {
  if (!domainErrors || domainErrors.length === 0) return STANDARD_GOVERNANCE_ERRORS;
  const byTag = new Map<string, GovernanceErrorMapping>();
  for (const entry of STANDARD_GOVERNANCE_ERRORS) byTag.set(entry.tag, entry);
  for (const entry of domainErrors) byTag.set(entry.tag, entry);
  return [...byTag.values()];
}

/**
 * Map an unknown failure from a ModelCommand or Feature port into a closed
 * tagged governance error, defaulting fail-closed to COMMAND_UNAVAILABLE.
 */
export function mapGovernanceError(error: unknown): StandardGovernanceError {
  if (error !== null && typeof error === "object") {
    const tag = "_tag" in error ? error._tag : undefined;
    if (isStandardGovernanceTag(tag)) return { _tag: tag };
    const code = "code" in error ? error.code : undefined;
    if (isStandardGovernanceTag(code)) return { _tag: code };
    if (code === "UPLOAD_TOO_LARGE" || code === "EntityTooLarge") {
      return { _tag: "PAYLOAD_TOO_LARGE" };
    }
    const parsedStatusCode = parseHttpStatus("statusCode" in error ? error.statusCode : undefined);
    const parsedStatus = parseHttpStatus("status" in error ? error.status : undefined);
    const effectiveStatus =
      (parsedStatusCode !== null && parsedStatusCode !== 400 ? parsedStatusCode : null)
      ?? parsedStatus
      ?? parsedStatusCode;
    if (effectiveStatus !== null) {
      const mapped = mapHttpStatusToGovernanceTag(effectiveStatus);
      if (mapped !== null) return { _tag: mapped };
    }
  }
  return { _tag: "COMMAND_UNAVAILABLE" };
}

/**
 * Strip properties whose value is `undefined` so object literals remain
 * ergonomic under `exactOptionalPropertyTypes: true`.
 */
export type OmitUndefined<T extends Record<string, unknown>> = {
  [K in keyof T as undefined extends T[K] ? never : K]: T[K];
} & {
  [K in keyof T as undefined extends T[K] ? (T[K] extends undefined ? never : K) : never]?: Exclude<T[K], undefined>;
};

export function omitUndefined<T extends Record<string, unknown>>(value: T): OmitUndefined<T> {
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) result[key] = entry;
  }
  return result as OmitUndefined<T>;
}

/** Minimal verified principal contract consumed by ModelCommand handlers. */
export interface ModelCommandPrincipal {
  readonly id: string;
  readonly tenantId: string;
  readonly permissions?: readonly string[];
}

/** Structural execution context passed into ModelCommand subclasses. */
export interface ModelCommandContext<
  TDb = unknown,
  TPrincipal extends ModelCommandPrincipal = ModelCommandPrincipal,
> {
  readonly db: TDb;
  readonly principal: TPrincipal;
  readonly identity: {
    readonly tenantId: string;
    readonly actorId: string;
  };
  readonly signal: AbortSignal;
  readonly lock: (keys: readonly string[]) => Promise<void>;
}
