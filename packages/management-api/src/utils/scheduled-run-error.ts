/**
 * Scheduled run failures used to be a single bounded string, so an operator
 * could not tell a broken target from a broken schedule without reading prose.
 * The ledger now keeps a small closed classification next to the message, which
 * is what makes redrive decisions and alert routing mechanical.
 *
 * The classes are deliberately about the *owner* of the failure:
 * - `auth_rejected`, `function_not_found`, `payload_rejected`, `rate_limited`
 *   come from the project's own function or its configuration.
 * - `function_error` is the function failing while it runs.
 * - `target_timeout`, `target_unreachable` are the network path to it.
 * - `platform_internal`, `lease_expired`, `unknown` are ours.
 */

export const SCHEDULED_RUN_ERROR_CLASSES = [
  "auth_rejected",
  "function_error",
  "function_not_found",
  "lease_expired",
  "payload_rejected",
  "platform_internal",
  "rate_limited",
  "target_timeout",
  "target_unreachable",
  "unknown",
] as const;

export type ScheduledRunErrorClass = (typeof SCHEDULED_RUN_ERROR_CLASSES)[number];

/** Classes a project can fix in its own repository or schedule configuration. */
const USER_CAUSED_CLASSES = new Set<ScheduledRunErrorClass>([
  "auth_rejected",
  "function_not_found",
  "payload_rejected",
  "rate_limited",
]);

const LEASE_HINTS = /lease_lost|lease_expired|worker_lease_expired|claim lost/i;
const TIMEOUT_HINTS = /timed? ?out|timeout|ETIMEDOUT|deadline exceeded|aborted/i;
const UNREACHABLE_HINTS =
  /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|EHOSTUNREACH|ENETUNREACH|fetch failed|egress_|socket hang up|network error/i;
const PLATFORM_HINTS =
  /schedule_project_not_found|scheduled_function_project_not_found|schedule_config_invalid|ledger|project not found/i;

export function isUserCausedScheduledRunError(errorClass: ScheduledRunErrorClass): boolean {
  return USER_CAUSED_CLASSES.has(errorClass);
}

/**
 * Alert level for a dead-lettered occurrence. User-caused classes are still
 * recorded as error groups, but at `warning` so the project's default
 * `min_level: "error"` alert configuration does not page anyone for them.
 */
export function scheduledRunAlertLevel(errorClass: ScheduledRunErrorClass): "error" | "warning" {
  return isUserCausedScheduledRunError(errorClass) ? "warning" : "error";
}

export function classifyScheduledRunError(input: {
  httpStatus?: number | null;
  error?: string | null;
}): ScheduledRunErrorClass {
  const httpStatus = typeof input.httpStatus === "number" ? input.httpStatus : null;
  const error = (input.error ?? "").trim();

  if (httpStatus === 401 || httpStatus === 403) return "auth_rejected";
  if (httpStatus === 404) return "function_not_found";
  if (httpStatus === 408 || httpStatus === 504) return "target_timeout";
  if (httpStatus === 429) return "rate_limited";
  if (httpStatus !== null && httpStatus >= 500) return "function_error";
  if (httpStatus !== null && httpStatus >= 400) return "payload_rejected";

  if (LEASE_HINTS.test(error)) return "lease_expired";
  if (TIMEOUT_HINTS.test(error)) return "target_timeout";
  if (UNREACHABLE_HINTS.test(error)) return "target_unreachable";
  if (PLATFORM_HINTS.test(error)) return "platform_internal";
  return "unknown";
}