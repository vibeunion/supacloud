import type { JobRetryPolicy } from "./job-policy.js";

export interface NativeFetchRequestInit extends RequestInit {
  /** Bun `fetch` extension routing HTTP/1.1 requests over a local UNIX Domain Socket. */
  readonly unix?: string;
}

export type NativeFetchFn = (
  input: string | URL | Request,
  init?: NativeFetchRequestInit,
) => Promise<Response>;

export interface NativeSupervisorClientConfig {
  /** Loopback HTTP (`127.0.0.1` / `[::1]`), HTTPS, or `unix:///abs/path.sock` URI. Optional when `unixSocketPath` is set. */
  readonly endpoint?: string;
  /** Local UNIX Domain Socket path (`WORKER_SUPERVISOR_UDS_PATH`) passed to Bun `fetch(..., { unix })`. */
  readonly unixSocketPath?: string;
  readonly token: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: NativeFetchFn;
}

export class NativeSupervisorHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
    this.name = "NativeSupervisorHttpError";
  }
}

export interface AccountingRecord {
  sessionId: string;
  sequence: string;
  kind: "start" | "interim" | "stop";
  inputOctets: string;
  outputOctets: string;
  recordedAt: string;
}

export interface AccountingRequest {
  schemaVersion: 1;
  projectRef: string;
  operationId: string;
  records: AccountingRecord[];
}

export interface NativeAdaptivePollingPolicyWire {
  readonly minIntervalMs: number;
  readonly maxIntervalMs: number;
  readonly idleBackoffFactor: number;
  readonly regionAffinityDeferMs?: number;
}

export interface NativePollEvaluateRequest {
  readonly projectRef: string;
  readonly queueName: string;
  readonly policy: NativeAdaptivePollingPolicyWire;
  readonly messageCount?: number;
  readonly preferredRegion?: string;
  readonly workerRegion?: string;
}

export interface NativePollEvaluateResponse {
  readonly projectRef: string;
  readonly queueName: string;
  readonly wakeupChannel: string;
  readonly currentIntervalMs: number;
  readonly recommendedSleepMs: number;
  readonly immediateRewake: boolean;
  readonly coalescedWakeupsDrained: number;
  readonly consecutiveEmptyPolls: number;
  readonly lastWakeupJobKey: string | null;
  readonly preferredRegion?: string | null;
  readonly workerRegion?: string | null;
  readonly regionAffinityDeferred?: boolean;
}

export interface NativeWakeupChannelResponse {
  readonly queueName: string;
  readonly channel: string;
}

export interface NativeWakeupSignalRequest {
  readonly projectRef: string;
  readonly queueName: string;
  readonly jobKey?: string;
  readonly preferredRegion?: string;
}

export interface NativeWakeupSignalResponse {
  readonly projectRef: string;
  readonly queueName: string;
  readonly channel: string;
  readonly payload: string;
  readonly pendingWakeups: number;
  readonly preferredRegion?: string | null;
  readonly meshPeersWoken?: number;
}

export interface NativeBoundedAdmissionEvaluateRequest {
  readonly projectRef: string;
  readonly group: string;
  readonly queueName: string;
  readonly shardCount: number;
  readonly orderingKey?: string;
  readonly operationId: string;
  readonly fingerprint: string;
  readonly payloadBytes: number;
  readonly maxGroupInflight?: number;
  readonly maxProjectInflight?: number;
}

export interface NativeBoundedAdmissionEvaluateResponse {
  readonly admitted: boolean;
  readonly replay: boolean;
  readonly code: string | null;
  readonly shard: number;
  readonly physicalQueue: string;
  readonly groupOutstanding: number;
  readonly projectOutstanding: number;
}

export interface NativeBoundedAdmissionReleaseRequest {
  readonly projectRef: string;
  readonly group: string;
  readonly operationId: string;
  readonly terminalState: "succeeded" | "failed" | "cancelled";
}

export interface NativeBoundedAdmissionReleaseResponse {
  readonly released: boolean;
  readonly groupOutstanding: number;
  readonly projectOutstanding: number;
}

export interface NativeOutboxClaimCandidate {
  readonly eventId: string;
  readonly queueName: string;
  readonly eventType: string;
  readonly attempts: number;
}

export interface NativeOutboxBatchPlanRequest {
  readonly nowIso: string;
  readonly maxAttempts: number;
  readonly retryPolicy?: JobRetryPolicy;
  readonly registeredHandlers: readonly string[];
  readonly hasDefaultHandler: boolean;
  readonly items: readonly NativeOutboxClaimCandidate[];
}

export type NativeOutboxRouteKind =
  | "event_type"
  | "queue"
  | "wildcard"
  | "default"
  | "unroutable";

export interface NativePlannedOutboxItem {
  readonly eventId: string;
  readonly queueName: string;
  readonly eventType: string;
  readonly attempt: number;
  readonly idempotencyKey: string;
  readonly routeKind: NativeOutboxRouteKind;
  readonly handlerKey: string | null;
  readonly immediateDlqError: string | null;
}

export interface NativeOutboxBatchPlanResponse {
  readonly maxAttempts: number;
  readonly policy: JobRetryPolicy;
  readonly items: readonly NativePlannedOutboxItem[];
}

export interface NativeOutboxDispatchOutcomeInput {
  readonly eventId: string;
  readonly attempt: number;
  readonly delivered: boolean;
  readonly unroutable: boolean;
  readonly errorMessage?: string;
}

export interface NativeOutboxEvaluateOutcomesRequest {
  readonly nowIso: string;
  readonly maxAttempts: number;
  readonly policy: JobRetryPolicy;
  readonly outcomes: readonly NativeOutboxDispatchOutcomeInput[];
}

export interface NativeOutboxEvaluatedTransition {
  readonly eventId: string;
  readonly attempt: number;
  readonly nextStatus: "delivered" | "pending" | "dlq";
  readonly nextAttemptAtIso: string;
  readonly errorMessage: string | null;
}

export interface NativeOutboxEvaluateOutcomesResponse {
  readonly claimed: number;
  readonly delivered: number;
  readonly retried: number;
  readonly deadLettered: number;
  readonly transitions: readonly NativeOutboxEvaluatedTransition[];
}

export interface NativeWorkflowTransitionEdgeWire {
  readonly from: string;
  readonly event: string;
  readonly to: string;
}

export interface NativeApprovalWorkflowWire {
  readonly key: string;
  readonly terminal: readonly string[];
  readonly transitions: readonly NativeWorkflowTransitionEdgeWire[];
}

export interface NativeApprovalStateSlaPolicyWire {
  readonly state: string;
  readonly slaHours: number;
  readonly escalationEvent?: string;
  readonly escalationRole: string;
}

export interface NativeActiveApprovalInstanceWire {
  readonly definitionKey: string;
  readonly tenantId: string;
  readonly entityId: string;
  readonly state: string;
  readonly rowVersion: number;
  readonly enteredStateAtIso: string;
}

export interface NativeApprovalSlaEvaluateRequest {
  readonly nowIso: string;
  readonly workflow: NativeApprovalWorkflowWire;
  readonly slaPolicies: readonly NativeApprovalStateSlaPolicyWire[];
  readonly alreadyEscalatedKeys: readonly string[];
  readonly instances: readonly NativeActiveApprovalInstanceWire[];
}

export interface NativeApprovalSlaActionWire {
  readonly idempotencyKey: string;
  readonly definitionKey: string;
  readonly tenantId: string;
  readonly entityId: string;
  readonly fromState: string;
  readonly targetState: string | null;
  readonly escalationEvent: string | null;
  readonly escalationRole: string;
  readonly overdueMs: number;
  readonly expectedRowVersion: number;
}

export interface NativeApprovalSlaEvaluateResponse {
  readonly scanned: number;
  readonly overdue: number;
  readonly skippedTerminal: number;
  readonly skippedAlreadyEscalated: number;
  readonly actions: readonly NativeApprovalSlaActionWire[];
}

export interface NativeNotificationCandidate {
  readonly id: string;
  readonly channel: string;
  readonly idempotencyKey: string;
  readonly priority: number;
}

export interface NativeNotificationBatchPlanRequest {
  readonly candidates: readonly NativeNotificationCandidate[];
  readonly maxBatchSize?: number;
}

export interface NativeNotificationBatch {
  readonly channel: string;
  readonly ids: readonly string[];
}

export interface NativeNotificationBatchPlanResponse {
  readonly batches: readonly NativeNotificationBatch[];
  readonly duplicates: readonly string[];
}

export interface NativeNotificationOutcomeRequest {
  readonly statusCode: number;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
}

export type NativeNotificationDisposition = "delivered" | "retry" | "dead_letter";

export interface NativeNotificationOutcomeResponse {
  readonly disposition: NativeNotificationDisposition;
  readonly nextRetryDelayMs: number | null;
  readonly reason: string;
}

const MAX_NATIVE_WIRE_BYTES = 1024 * 1024;
/** `sockaddr_un.sun_path` max length is 104 bytes on macOS/BSD (including trailing NUL) and 108 on Linux. */
/** Canonical host UNIX Domain Socket path shared with `supacloud-worker-supervisor.service`. */
export const DEFAULT_WORKER_SUPERVISOR_UDS_PATH = "/run/supacloud/worker-supervisor.sock" as const;

const MAX_UNIX_SOCKET_PATH_BYTES = 103;
const SYNTHETIC_UDS_ORIGIN = `${"http"}://127.0.0.1`;
const DEFAULT_LOOPBACK_ENDPOINT = `${"http"}://127.0.0.1:9114`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Validates a local POSIX UNIX Domain Socket path against control bytes,
 * relative traversal (`..`), and `sockaddr_un.sun_path` length bounds.
 */
export function validateUnixSocketPath(raw: string): string {
  if (
    typeof raw !== "string" ||
    raw.length < 2 ||
    raw.trim() !== raw ||
    !raw.startsWith("/") ||
    raw.startsWith("//") ||
    Buffer.byteLength(raw, "utf8") > MAX_UNIX_SOCKET_PATH_BYTES
  ) {
    throw new Error("NATIVE_CONFIG_INVALID");
  }
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      throw new Error("NATIVE_CONFIG_INVALID");
    }
  }
  const segments = raw.split("/");
  if (segments.includes("..") || segments.includes(".")) {
    throw new Error("NATIVE_CONFIG_INVALID");
  }
  return raw;
}

function extractUnixSocketFromEndpoint(endpoint: string): string | null {
  if (endpoint.startsWith("unix://")) {
    return validateUnixSocketPath(endpoint.slice("unix://".length));
  }
  if (endpoint.startsWith("http+unix://")) {
    return validateUnixSocketPath(decodeURIComponent(endpoint.slice("http+unix://".length)));
  }
  if (endpoint.startsWith("unix:")) {
    return validateUnixSocketPath(endpoint.slice("unix:".length));
  }
  return null;
}

interface ResolvedSupervisorTransport {
  readonly baseUrl: URL;
  readonly unixSocketPath: string | undefined;
}

function resolveSupervisorTransport(
  endpoint: string | undefined,
  token: string,
  timeoutMs: number,
  explicitUnixSocketPath?: string,
): ResolvedSupervisorTransport {
  if (
    token.length < 32 ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 30000
  ) {
    throw new Error("NATIVE_CONFIG_INVALID");
  }

  const validatedExplicitUds =
    explicitUnixSocketPath !== undefined
      ? validateUnixSocketPath(explicitUnixSocketPath)
      : undefined;

  if (endpoint === undefined || endpoint === "") {
    if (validatedExplicitUds === undefined) {
      throw new Error("NATIVE_CONFIG_INVALID");
    }
    return {
      baseUrl: new URL(SYNTHETIC_UDS_ORIGIN),
      unixSocketPath: validatedExplicitUds,
    };
  }

  const endpointUds = extractUnixSocketFromEndpoint(endpoint);
  if (endpointUds !== null) {
    if (validatedExplicitUds !== undefined && validatedExplicitUds !== endpointUds) {
      throw new Error("NATIVE_CONFIG_INVALID");
    }
    return {
      baseUrl: new URL(SYNTHETIC_UDS_ORIGIN),
      unixSocketPath: endpointUds,
    };
  }

  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error("NATIVE_CONFIG_INVALID");
  }
  if (
    url.username ||
    url.password ||
    !["http:", "https:"].includes(url.protocol) ||
    (url.protocol === "http:" && !["127.0.0.1", "[::1]"].includes(url.hostname))
  ) {
    throw new Error("NATIVE_CONFIG_INVALID");
  }
  return {
    baseUrl: url,
    unixSocketPath: validatedExplicitUds,
  };
}

/**
 * Builds a validated `NativeSupervisorClientConfig` from process environment variables,
 * preferring `WORKER_SUPERVISOR_UDS_PATH` (Bun `fetch` UNIX socket IPC) over loopback TCP
 * when configured.
 */
export function nativeSupervisorFromEnvironment(
  environment: Readonly<Record<string, string | undefined>> = process.env,
  overrides: Partial<NativeSupervisorClientConfig> = {},
): NativeSupervisorClientConfig {
  const envUdsRaw = environment["WORKER_SUPERVISOR_UDS_PATH"]?.trim();
  const envUdsDisabled =
    envUdsRaw !== undefined &&
    /^(?:off|none|disabled|false|0)$/i.test(envUdsRaw);
  const unixSocketPath =
    overrides.unixSocketPath ??
    (!envUdsDisabled && envUdsRaw && envUdsRaw.length > 0 ? envUdsRaw : undefined);
  const envEndpoint =
    environment["WORKER_SUPERVISOR_URL"]?.trim() ||
    environment["WORKER_SUPERVISOR_ENDPOINT"]?.trim();
  const endpoint =
    overrides.endpoint ??
    (envEndpoint && envEndpoint.length > 0
      ? envEndpoint
      : unixSocketPath === undefined
        ? DEFAULT_LOOPBACK_ENDPOINT
        : undefined);
  const token =
    overrides.token ??
    environment["WORKER_SUPERVISOR_INTERNAL_TOKEN"]?.trim() ??
    environment["SCW_NATIVE_TOKEN"]?.trim() ??
    "";
  const timeoutMs = overrides.timeoutMs ?? 2000;
  resolveSupervisorTransport(endpoint, token, timeoutMs, unixSocketPath);

  return {
    ...(endpoint !== undefined ? { endpoint } : {}),
    ...(unixSocketPath !== undefined ? { unixSocketPath } : {}),
    token,
    timeoutMs,
    ...(overrides.signal !== undefined ? { signal: overrides.signal } : {}),
    ...(overrides.fetchImpl !== undefined ? { fetchImpl: overrides.fetchImpl } : {}),
  };
}

async function readBoundedResponseBuffer(response: Response): Promise<Buffer> {
  if (!response.body) {
    return Buffer.alloc(0);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_NATIVE_WIRE_BYTES) {
        throw new Error("NATIVE_RESPONSE_TOO_LARGE");
      }
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  return Buffer.concat(chunks);
}

async function postSupervisorJson(
  config: NativeSupervisorClientConfig,
  path: string,
  payload: unknown,
): Promise<unknown> {
  const timeoutMs = config.timeoutMs ?? 2000;
  const transport = resolveSupervisorTransport(
    config.endpoint,
    config.token,
    timeoutMs,
    config.unixSocketPath,
  );
  const body = JSON.stringify(payload);
  if (body === undefined || Buffer.byteLength(body) > MAX_NATIVE_WIRE_BYTES) {
    throw new Error("NATIVE_INPUT_TOO_LARGE");
  }

  const fetchFn: NativeFetchFn = config.fetchImpl ?? globalThis.fetch;
  const signals: AbortSignal[] = [AbortSignal.timeout(timeoutMs)];
  if (config.signal) {
    signals.push(config.signal);
  }

  let response: Response;
  try {
    response = await fetchFn(new URL(path, transport.baseUrl), {
      method: "POST",
      redirect: "error",
      headers: {
        authorization: `Bearer ${config.token}`,
        "content-type": "application/json",
      },
      body,
      signal: signals.length === 1 ? signals[0]! : AbortSignal.any(signals),
      ...(transport.unixSocketPath !== undefined ? { unix: transport.unixSocketPath } : {}),
    });
  } catch {
    throw new Error("NATIVE_EXECUTION_FAILED");
  }

  let rawBuffer: Buffer;
  try {
    rawBuffer = await readBoundedResponseBuffer(response);
  } catch {
    throw new Error("NATIVE_EXECUTION_FAILED");
  }

  if (!response.ok) {
    let domainCode = "NATIVE_EXECUTION_FAILED";
    if (rawBuffer.byteLength > 0) {
      try {
        const errPayload: unknown = JSON.parse(rawBuffer.toString("utf8"));
        if (isRecord(errPayload)) {
          const candidate =
            typeof errPayload["code"] === "string"
              ? errPayload["code"]
              : typeof errPayload["error"] === "string"
                ? errPayload["error"]
                : null;
          if (candidate && /^[A-Z][A-Z0-9_]{1,99}$/.test(candidate)) {
            domainCode = candidate;
          }
        }
      } catch {
        // Ignore malformed error body and surface status with NATIVE_EXECUTION_FAILED.
      }
    }
    throw new NativeSupervisorHttpError(response.status, domainCode);
  }

  try {
    return JSON.parse(rawBuffer.toString("utf8"));
  } catch {
    throw new Error("NATIVE_EXECUTION_FAILED");
  }
}

function parseJobRetryPolicyWire(raw: unknown): JobRetryPolicy {
  if (
    !isRecord(raw) ||
    !isNonNegativeInt(raw["maxRetries"]) ||
    !isNonNegativeInt(raw["baseDelaySeconds"]) ||
    !isNonNegativeInt(raw["maxDelaySeconds"]) ||
    typeof raw["priority"] !== "number" ||
    !Number.isSafeInteger(raw["priority"])
  ) {
    throw new Error("NATIVE_EXECUTION_FAILED");
  }
  return Object.freeze({
    maxRetries: raw["maxRetries"],
    baseDelaySeconds: raw["baseDelaySeconds"],
    maxDelaySeconds: raw["maxDelaySeconds"],
    priority: raw["priority"],
  });
}

/** Stateless computation only. Never apply this retry boundary to external effects. */
export async function normalizeAccounting(
  endpoint: string,
  token: string,
  input: AccountingRequest,
  options: {
    signal: AbortSignal;
    timeoutMs: number;
    unixSocketPath?: string;
    fetchImpl?: NativeFetchFn;
  },
): Promise<AccountingRequest> {
  const transport = resolveSupervisorTransport(
    endpoint,
    token,
    options.timeoutMs,
    options.unixSocketPath,
  );
  const body = JSON.stringify(input);
  if (Buffer.byteLength(body) > MAX_NATIVE_WIRE_BYTES) {
    throw new Error("NATIVE_INPUT_TOO_LARGE");
  }
  const fetchFn: NativeFetchFn = options.fetchImpl ?? globalThis.fetch;
  try {
    const result = await fetchFn(new URL("/v1/accounting/normalize", transport.baseUrl), {
      method: "POST",
      redirect: "error",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body,
      signal: AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs)]),
      ...(transport.unixSocketPath !== undefined ? { unix: transport.unixSocketPath } : {}),
    });
    if (!result.ok || !result.body) {
      await result.body?.cancel();
      throw new Error();
    }
    const rawBuffer = await readBoundedResponseBuffer(result);
    const value: unknown = JSON.parse(rawBuffer.toString("utf8"));
    if (
      !isRecord(value) ||
      value["schemaVersion"] !== 1 ||
      value["projectRef"] !== input.projectRef ||
      value["operationId"] !== input.operationId ||
      !Array.isArray(value["records"]) ||
      value["records"].length !== input.records.length
    ) {
      throw new Error();
    }
    const records = value["records"].map((record: unknown, index): AccountingRecord => {
      const original = input.records[index]!;
      if (
        !isRecord(record) ||
        record["sessionId"] !== original.sessionId ||
        record["sequence"] !== original.sequence ||
        record["kind"] !== original.kind ||
        record["inputOctets"] !== original.inputOctets ||
        record["outputOctets"] !== original.outputOctets ||
        typeof record["recordedAt"] !== "string" ||
        !Number.isFinite(Date.parse(record["recordedAt"])) ||
        Date.parse(record["recordedAt"]) !== Date.parse(original.recordedAt)
      ) {
        throw new Error();
      }
      return { ...original, recordedAt: record["recordedAt"] };
    });
    return {
      schemaVersion: 1,
      projectRef: input.projectRef,
      operationId: input.operationId,
      records,
    };
  } catch {
    throw new Error("NATIVE_EXECUTION_FAILED");
  }
}

export async function evaluateNativePollInterval(
  config: NativeSupervisorClientConfig,
  input: NativePollEvaluateRequest,
): Promise<NativePollEvaluateResponse> {
  const value = await postSupervisorJson(config, "/v1/polling/evaluate", input);
  if (
    !isRecord(value) ||
    value["projectRef"] !== input.projectRef ||
    value["queueName"] !== input.queueName ||
    typeof value["wakeupChannel"] !== "string" ||
    !isNonNegativeInt(value["currentIntervalMs"]) ||
    !isNonNegativeInt(value["recommendedSleepMs"]) ||
    typeof value["immediateRewake"] !== "boolean" ||
    !isNonNegativeInt(value["coalescedWakeupsDrained"]) ||
    !isNonNegativeInt(value["consecutiveEmptyPolls"]) ||
    !(value["lastWakeupJobKey"] === null || typeof value["lastWakeupJobKey"] === "string") ||
    !(value["preferredRegion"] === undefined || value["preferredRegion"] === null || typeof value["preferredRegion"] === "string") ||
    !(value["workerRegion"] === undefined || value["workerRegion"] === null || typeof value["workerRegion"] === "string") ||
    !(value["regionAffinityDeferred"] === undefined || typeof value["regionAffinityDeferred"] === "boolean")
  ) {
    throw new Error("NATIVE_EXECUTION_FAILED");
  }
  return {
    projectRef: value["projectRef"],
    queueName: value["queueName"],
    wakeupChannel: value["wakeupChannel"],
    currentIntervalMs: value["currentIntervalMs"],
    recommendedSleepMs: value["recommendedSleepMs"],
    immediateRewake: value["immediateRewake"],
    coalescedWakeupsDrained: value["coalescedWakeupsDrained"],
    consecutiveEmptyPolls: value["consecutiveEmptyPolls"],
    lastWakeupJobKey: value["lastWakeupJobKey"],
    ...(value["preferredRegion"] !== undefined ? { preferredRegion: value["preferredRegion"] } : {}),
    ...(value["workerRegion"] !== undefined ? { workerRegion: value["workerRegion"] } : {}),
    ...(value["regionAffinityDeferred"] !== undefined
      ? { regionAffinityDeferred: value["regionAffinityDeferred"] }
      : {}),
  };
}

export async function resolveNativeWakeupChannel(
  config: NativeSupervisorClientConfig,
  queueName: string,
): Promise<NativeWakeupChannelResponse> {
  const value = await postSupervisorJson(config, "/v1/wakeup/channel", { queueName });
  if (
    !isRecord(value) ||
    value["queueName"] !== queueName ||
    typeof value["channel"] !== "string" ||
    value["channel"].length !== 63
  ) {
    throw new Error("NATIVE_EXECUTION_FAILED");
  }
  return {
    queueName: value["queueName"],
    channel: value["channel"],
  };
}

export async function signalNativeWakeup(
  config: NativeSupervisorClientConfig,
  input: NativeWakeupSignalRequest,
): Promise<NativeWakeupSignalResponse> {
  const value = await postSupervisorJson(config, "/v1/wakeup/signal", input);
  if (
    !isRecord(value) ||
    value["projectRef"] !== input.projectRef ||
    value["queueName"] !== input.queueName ||
    typeof value["channel"] !== "string" ||
    typeof value["payload"] !== "string" ||
    !isNonNegativeInt(value["pendingWakeups"]) ||
    !(value["preferredRegion"] === undefined || value["preferredRegion"] === null || typeof value["preferredRegion"] === "string") ||
    !(value["meshPeersWoken"] === undefined || isNonNegativeInt(value["meshPeersWoken"]))
  ) {
    throw new Error("NATIVE_EXECUTION_FAILED");
  }
  return {
    projectRef: value["projectRef"],
    queueName: value["queueName"],
    channel: value["channel"],
    payload: value["payload"],
    pendingWakeups: value["pendingWakeups"],
    ...(value["preferredRegion"] !== undefined ? { preferredRegion: value["preferredRegion"] } : {}),
    ...(value["meshPeersWoken"] !== undefined ? { meshPeersWoken: value["meshPeersWoken"] } : {}),
  };
}

export async function evaluateNativeBoundedAdmission(
  config: NativeSupervisorClientConfig,
  input: NativeBoundedAdmissionEvaluateRequest,
): Promise<NativeBoundedAdmissionEvaluateResponse> {
  const value = await postSupervisorJson(config, "/v1/admission/evaluate", input);
  if (
    !isRecord(value) ||
    typeof value["admitted"] !== "boolean" ||
    typeof value["replay"] !== "boolean" ||
    !(value["code"] === null || typeof value["code"] === "string") ||
    !isNonNegativeInt(value["shard"]) ||
    typeof value["physicalQueue"] !== "string" ||
    !isNonNegativeInt(value["groupOutstanding"]) ||
    !isNonNegativeInt(value["projectOutstanding"])
  ) {
    throw new Error("NATIVE_EXECUTION_FAILED");
  }
  return {
    admitted: value["admitted"],
    replay: value["replay"],
    code: value["code"],
    shard: value["shard"],
    physicalQueue: value["physicalQueue"],
    groupOutstanding: value["groupOutstanding"],
    projectOutstanding: value["projectOutstanding"],
  };
}

export async function releaseNativeBoundedAdmission(
  config: NativeSupervisorClientConfig,
  input: NativeBoundedAdmissionReleaseRequest,
): Promise<NativeBoundedAdmissionReleaseResponse> {
  const value = await postSupervisorJson(config, "/v1/admission/release", input);
  if (
    !isRecord(value) ||
    typeof value["released"] !== "boolean" ||
    !isNonNegativeInt(value["groupOutstanding"]) ||
    !isNonNegativeInt(value["projectOutstanding"])
  ) {
    throw new Error("NATIVE_EXECUTION_FAILED");
  }
  return {
    released: value["released"],
    groupOutstanding: value["groupOutstanding"],
    projectOutstanding: value["projectOutstanding"],
  };
}

const VALID_ROUTE_KINDS = new Set<string>([
  "event_type",
  "queue",
  "wildcard",
  "default",
  "unroutable",
]);

function isOutboxRouteKind(value: unknown): value is NativeOutboxRouteKind {
  return typeof value === "string" && VALID_ROUTE_KINDS.has(value);
}

export async function planNativeOutboxBatch(
  config: NativeSupervisorClientConfig,
  input: NativeOutboxBatchPlanRequest,
): Promise<NativeOutboxBatchPlanResponse> {
  const value = await postSupervisorJson(config, "/v1/outbox/plan-batch", input);
  if (
    !isRecord(value) ||
    !isNonNegativeInt(value["maxAttempts"]) ||
    !Array.isArray(value["items"]) ||
    value["items"].length !== input.items.length
  ) {
    throw new Error("NATIVE_EXECUTION_FAILED");
  }
  const policy = parseJobRetryPolicyWire(value["policy"]);
  const items = value["items"].map((raw: unknown): NativePlannedOutboxItem => {
    if (
      !isRecord(raw) ||
      typeof raw["eventId"] !== "string" ||
      typeof raw["queueName"] !== "string" ||
      typeof raw["eventType"] !== "string" ||
      !isNonNegativeInt(raw["attempt"]) ||
      typeof raw["idempotencyKey"] !== "string" ||
      !isOutboxRouteKind(raw["routeKind"]) ||
      !(raw["handlerKey"] === null || typeof raw["handlerKey"] === "string") ||
      !(raw["immediateDlqError"] === null || typeof raw["immediateDlqError"] === "string")
    ) {
      throw new Error("NATIVE_EXECUTION_FAILED");
    }
    return {
      eventId: raw["eventId"],
      queueName: raw["queueName"],
      eventType: raw["eventType"],
      attempt: raw["attempt"],
      idempotencyKey: raw["idempotencyKey"],
      routeKind: raw["routeKind"],
      handlerKey: raw["handlerKey"],
      immediateDlqError: raw["immediateDlqError"],
    };
  });
  return {
    maxAttempts: value["maxAttempts"],
    policy,
    items,
  };
}

function isEvaluatedStatus(value: unknown): value is "delivered" | "pending" | "dlq" {
  return value === "delivered" || value === "pending" || value === "dlq";
}

export async function evaluateNativeOutboxOutcomes(
  config: NativeSupervisorClientConfig,
  input: NativeOutboxEvaluateOutcomesRequest,
): Promise<NativeOutboxEvaluateOutcomesResponse> {
  const value = await postSupervisorJson(config, "/v1/outbox/evaluate-outcomes", input);
  if (
    !isRecord(value) ||
    !isNonNegativeInt(value["claimed"]) ||
    !isNonNegativeInt(value["delivered"]) ||
    !isNonNegativeInt(value["retried"]) ||
    !isNonNegativeInt(value["deadLettered"]) ||
    !Array.isArray(value["transitions"]) ||
    value["transitions"].length !== input.outcomes.length
  ) {
    throw new Error("NATIVE_EXECUTION_FAILED");
  }
  const transitions = value["transitions"].map(
    (raw: unknown): NativeOutboxEvaluatedTransition => {
      if (
        !isRecord(raw) ||
        typeof raw["eventId"] !== "string" ||
        !isNonNegativeInt(raw["attempt"]) ||
        !isEvaluatedStatus(raw["nextStatus"]) ||
        typeof raw["nextAttemptAtIso"] !== "string" ||
        !(raw["errorMessage"] === null || typeof raw["errorMessage"] === "string")
      ) {
        throw new Error("NATIVE_EXECUTION_FAILED");
      }
      return {
        eventId: raw["eventId"],
        attempt: raw["attempt"],
        nextStatus: raw["nextStatus"],
        nextAttemptAtIso: raw["nextAttemptAtIso"],
        errorMessage: raw["errorMessage"],
      };
    },
  );
  return {
    claimed: value["claimed"],
    delivered: value["delivered"],
    retried: value["retried"],
    deadLettered: value["deadLettered"],
    transitions,
  };
}

export async function evaluateNativeApprovalSlaSweep(
  config: NativeSupervisorClientConfig,
  input: NativeApprovalSlaEvaluateRequest,
): Promise<NativeApprovalSlaEvaluateResponse> {
  const value = await postSupervisorJson(config, "/v1/sla/evaluate", input);
  if (
    !isRecord(value) ||
    !isNonNegativeInt(value["scanned"]) ||
    !isNonNegativeInt(value["overdue"]) ||
    !isNonNegativeInt(value["skippedTerminal"]) ||
    !isNonNegativeInt(value["skippedAlreadyEscalated"]) ||
    !Array.isArray(value["actions"])
  ) {
    throw new Error("NATIVE_EXECUTION_FAILED");
  }
  const actions = value["actions"].map((raw: unknown): NativeApprovalSlaActionWire => {
    if (
      !isRecord(raw) ||
      typeof raw["idempotencyKey"] !== "string" ||
      typeof raw["definitionKey"] !== "string" ||
      typeof raw["tenantId"] !== "string" ||
      typeof raw["entityId"] !== "string" ||
      typeof raw["fromState"] !== "string" ||
      !(raw["targetState"] === null || typeof raw["targetState"] === "string") ||
      !(raw["escalationEvent"] === null || typeof raw["escalationEvent"] === "string") ||
      typeof raw["escalationRole"] !== "string" ||
      typeof raw["overdueMs"] !== "number" ||
      !Number.isSafeInteger(raw["overdueMs"]) ||
      typeof raw["expectedRowVersion"] !== "number" ||
      !Number.isSafeInteger(raw["expectedRowVersion"])
    ) {
      throw new Error("NATIVE_EXECUTION_FAILED");
    }
    return {
      idempotencyKey: raw["idempotencyKey"],
      definitionKey: raw["definitionKey"],
      tenantId: raw["tenantId"],
      entityId: raw["entityId"],
      fromState: raw["fromState"],
      targetState: raw["targetState"],
      escalationEvent: raw["escalationEvent"],
      escalationRole: raw["escalationRole"],
      overdueMs: raw["overdueMs"],
      expectedRowVersion: raw["expectedRowVersion"],
    };
  });
  return {
    scanned: value["scanned"],
    overdue: value["overdue"],
    skippedTerminal: value["skippedTerminal"],
    skippedAlreadyEscalated: value["skippedAlreadyEscalated"],
    actions,
  };
}

export async function planNativeNotificationBatches(
  config: NativeSupervisorClientConfig,
  input: NativeNotificationBatchPlanRequest,
): Promise<NativeNotificationBatchPlanResponse> {
  const value = await postSupervisorJson(config, "/v1/notifications/plan-batches", input);
  if (
    !isRecord(value) ||
    !Array.isArray(value["batches"]) ||
    !Array.isArray(value["duplicates"]) ||
    value["duplicates"].some((id: unknown) => typeof id !== "string")
  ) {
    throw new Error("NATIVE_EXECUTION_FAILED");
  }
  const batches = value["batches"].map((raw: unknown): NativeNotificationBatch => {
    if (
      !isRecord(raw) ||
      typeof raw["channel"] !== "string" ||
      !Array.isArray(raw["ids"]) ||
      raw["ids"].some((id: unknown) => typeof id !== "string")
    ) {
      throw new Error("NATIVE_EXECUTION_FAILED");
    }
    return {
      channel: raw["channel"],
      ids: raw["ids"].slice(),
    };
  });
  return {
    batches,
    duplicates: value["duplicates"].slice(),
  };
}

function isNotificationDisposition(value: unknown): value is NativeNotificationDisposition {
  return value === "delivered" || value === "retry" || value === "dead_letter";
}

export async function evaluateNativeNotificationOutcome(
  config: NativeSupervisorClientConfig,
  input: NativeNotificationOutcomeRequest,
): Promise<NativeNotificationOutcomeResponse> {
  const value = await postSupervisorJson(config, "/v1/notifications/evaluate-outcome", input);
  if (
    !isRecord(value) ||
    !isNotificationDisposition(value["disposition"]) ||
    !(
      value["nextRetryDelayMs"] === null ||
      isNonNegativeInt(value["nextRetryDelayMs"])
    ) ||
    typeof value["reason"] !== "string" ||
    value["reason"].length === 0
  ) {
    throw new Error("NATIVE_EXECUTION_FAILED");
  }
  return {
    disposition: value["disposition"],
    nextRetryDelayMs: value["nextRetryDelayMs"],
    reason: value["reason"],
  };
}
