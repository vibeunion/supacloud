import type { RealtimeChannelLike, SupabaseClient } from "./supabase-types.js";
import { FunctionsHttpError } from "./functions-client.js";
import { SupaCloudWorkflowsClient } from "./workflows.js";
import { SupaCloudCommandsClient } from "./commands.js";
import { SupaCloudArtifactsClient } from "./artifacts.js";
import {
  SupaCloudRateLimitClient,
  type RateLimitAlgorithm,
  type SupaCloudRateLimitCheckInput,
  type SupaCloudRateLimitResult,
} from "./rate-limit.js";
import {
  SupaCloudCaptchaClient,
  type CaptchaProviderKind,
  type CaptchaVerifyInput,
  type CaptchaVerifyResult,
} from "./captcha.js";
export {
  SupaCloudRateLimitClient,
  buildRateLimitHeaders,
  createRateLimitResponse,
  type RateLimitAlgorithm,
  type SupaCloudRateLimitCheckInput,
  type SupaCloudRateLimitResult,
} from "./rate-limit.js";
export {
  SupaCloudCaptchaClient,
  type CaptchaProviderKind,
  type CaptchaVerifyInput,
  type CaptchaVerifyResult,
} from "./captcha.js";
import { SupaCloudApiError } from "./api-error.js";
import { createBoundedRpcFetch, type FetchTransport } from "./bounded-rpc-fetch.js";
import { createAbortError, resolveFetchTransport, throwIfAborted } from "./runtime-compat.js";
import { SupaCloudOAuthClientsClient } from "./oauth-clients.js";
import { SupaCloudOAuthServerClient } from "./oauth-server.js";
import { SupaCloudNotificationsClient } from "./notifications.js";
import { SupaCloudAiClient } from "./ai.js";
import { SupaCloudDocumentsClient } from "./documents.js";
import { SupaCloudImagesClient } from "./images.js";
import { SupaCloudMediaPipelineClient } from "./media-pipeline.js";
import { SupaCloudPdfClient } from "./pdf.js";
import { SupaCloudVideoClient } from "./video.js";
import { SupaCloudSearchClient } from "./search.js";
import { SupaCloudInboundWebhooksClient } from "./inbound-webhooks.js";
import { SupaCloudLocksClient } from "./locks.js";
import { SupaCloudFlagsClient } from "./flags.js";
import { SupaCloudTabularClient } from "./tabular.js";
import { SupaCloudContentClient } from "./content.js";
import { SupaCloudLinksClient } from "./links.js";
import { SupaCloudComplianceClient } from "./compliance.js";
import { SupaCloudMeteringClient } from "./metering.js";
import { SupaCloudBrowserClient } from "./browser.js";
import { SupaCloudAuditClient } from "./audit.js";
import { SupaCloudGovernanceClient } from "./governance.js";
import { SupaCloudSandboxClient } from "./sandbox.js";
import { SupaCloudConnectionsClient } from "./connections.js";
import { SupaCloudCrdtClient } from "./crdt.js";
import { SupaCloudMcpClient } from "./mcp.js";
import { SupaCloudSyncClient } from "./sync.js";
import { SupaCloudRtcClient } from "./rtc.js";
import { SupaCloudInboundEmailClient } from "./inbound-email.js";
import { SupaCloudModerationClient } from "./moderation.js";
import {
  createRealtimeAdapter,
  type RealtimeChannelConfig,
  type RealtimeTransport,
  type SupaCloudRealtimeChannel,
  type SupaCloudRealtimeAdapter,
} from "./realtime.js";
import {
  createProcedureClient, createQueryAdapter,
  type ProcedureSource, type ProceduresOf, type QueryAdapter, type QueryAdapterOptions,
} from "@supacloud/query";
export {
  createProcedureClient, createQueryAdapter, createQueryKey, invalidateByTags,
  bindRealtimeInvalidation, createOptimisticMutationOptions, defineOptimisticUpdate,
  type ProcedureSource, type ProceduresOf, type QueryAdapter, type QueryAdapterOptions,
  type BindRealtimeInvalidationOptions, type RealtimeInvalidationBridge, type RealtimeTableInvalidationBinding,
} from "@supacloud/query";
import { queueJsonSnapshot } from "./queue-rpc.js";
import { createRuntimeAbortController } from "./runtime-compat.js";
import {
  SupaCloudManagementClient,
  SupaCloudQueueClient,
  SupaCloudQueuesClient,
  responseRecord,
  responseString,
  type HttpMethod,
  type ResponseDecoder,
  type NormalizedSupaCloudClientOptions,
  type SupaCloudClientOptions,
} from "./queues-client.js";
export {
  type SupaCloudClientOptions,
  type SupaCloudQueueCreateOptions,
  type SupaCloudQueueInfo,
  type SupaCloudQueueListFilters,
  type SupaCloudQueueReceiveOptions,
  type SupaCloudQueueReleaseOptions,
  type SupaCloudQueueSendOptions,
  type SupaCloudQueueSettings,
  type SupaCloudQueueSettingsUpdate,
  type SupaCloudQueueStats,
} from "./queues-client.js";
export { SupaCloudApiError } from "./api-error.js";
export {
  SupaCloudQueueError, type SupaCloudQueueJson, type SupaCloudQueueMessage,
  type SupaCloudQueueSendResult, type SupaCloudQueueIdempotentSendResult, type SupaCloudQueueMutationResult,
} from "./queue-rpc.js";
export * from "./oauth-clients.js";
export * from "./oauth-server.js";
export {
  createClient,
  SupaCloudDataClient,
  type SupaCloudDataClientOptions,
} from "./data-client.js";
export type {
  SupabaseClient,
  SupabaseClientLike,
  SupabaseClientOptions,
} from "./supabase-types.js";
export {
  createPostrustClient,
  SupaCloudPostrustClient,
  PostrustError,
  PostrustQueryBuilder,
  PostrustFilterBuilder,
  PostrustTransformBuilder,
  type CreatePostrustClientOptions,
  type GenericDatabase,
  type GenericFunction,
  type GenericSchema,
  type GenericTable,
  type GenericView,
  type PostrustCountOption,
  type PostrustInsertOptions,
  type PostrustMaybeSingleResponse,
  type PostrustMutationOptions,
  stripSelectWhitespaceOutsideQuotes,
  type PostrustResponse,
  type PostrustRpcOptions,
  type PostrustSelectOptions,
  type PostrustSingleResponse,
  type PostrustUpsertOptions,
  type QueryData,
  type QueryError,
  type QueryResult,
} from "./postrust-client.js";
export {
  AuthError,
  SupaCloudSessionAuthClient,
  type AuthChangeEvent,
  type AuthStateChangeSubscription,
  type Session,
  type SupaCloudAuthLockFunc,
  type SupaCloudAuthStorage,
  type SupaCloudSessionAuthOptions,
  type User,
} from "./session-auth.js";
export {
  FunctionsError,
  FunctionsFetchError,
  FunctionsHttpError,
  FunctionsRelayError,
  SupaCloudFunctionsInvokeClient,
  type FunctionInvokeMethod,
  type FunctionInvokeOptions,
  type FunctionResponseType,
  type FunctionsResponse,
} from "./functions-client.js";
export {
  StorageError,
  SupaCloudStorageBucketApi,
  SupaCloudStorageClient,
  type StorageBucket,
  type StorageFileObject,
  type StorageFileUploadOptions,
  type StorageListOptions,
  type StorageResumableUploadOptions,
  type StorageResult,
  type StorageTransformOptions,
} from "./storage-client.js";

export {
  createSupaCloudOAuthFetch,
  type SupaCloudOAuthFetchOptions,
} from "./auth-fetch.js";
export {
  SupaCloudFerrisKeyOidcClient,
  createFerrisKeyOidcClient,
  createPkceChallenge,
  type BuildOidcAuthorizeUrlInput,
  type ExchangeAuthorizationCodeInput,
  type FerrisKeyDomesticIdpAlias,
  type FerrisKeyOidcTokenResponse,
  type PkceChallengePair,
  type SmsOtpSendInput,
  type SmsOtpVerifyInput,
  type SupaCloudFerrisKeyOidcOptions,
  type WechatAuthCapabilitiesResponse,
  type WechatAuthChannelCapability,
  type WechatMiniProgramLoginInput,
  type WechatMiniProgramPhoneBindInput,
  type WechatMiniProgramSessionMeta,
  type WechatMiniProgramUserInfoInput,
} from "./oidc-client.js";
import { SupaCloudFerrisKeyOidcClient } from "./oidc-client.js";
export * from "./workflows.js";
export * from "./workflow-dispatcher.js";
export { createSupaCloudWorkflowFetch, type SupaCloudWorkflowFetchOptions } from "./workflow-fetch.js";
export { createSupaCloudCommandFetch, type SupaCloudCommandFetchOptions } from "./command-fetch.js";
export { createSupaCloudArtifactFetch, type SupaCloudArtifactFetchOptions } from "./artifact-fetch.js";
export {
  createSupaCloudApiFetch,
  type SupaCloudApiFetchOptions,
} from "./api-fetch.js";
export {
  createSupaCloudProcedureClient,
  SupaCloudProcedureError,
  isSupaCloudProcedureError,
  isSupaCloudProcedureErrorCode,
  isSupaCloudProcedureHttpError,
  isSupaCloudProcedureTransportError,
  type SupaCloudGeneratedClientConfig,
  type SupaCloudGeneratedClientFactory,
  type SupaCloudGeneratedClientOptions,
  type SupaCloudProcedureClient,
  type SupaCloudProcedureClientOptions,
  type SupaCloudProcedureErrorCode,
  type SupaCloudProcedureErrorOptions,
} from "./procedure-client.js";
export * from "./commands.js";
export * from "./artifacts.js";
export * from "./realtime.js";
export * from "./notifications.js";
export * from "./ai.js";
export * from "./documents.js";
export * from "./images.js";
export * from "./media-pipeline.js";
export * from "./pdf.js";
export * from "./video.js";
export * from "./search.js";
export * from "./inbound-webhooks.js";
export * from "./locks.js";
export * from "./flags.js";
export * from "./tabular.js";
export * from "./content.js";
export * from "./links.js";
export * from "./compliance.js";
export * from "./metering.js";
export * from "./browser.js";
export * from "./audit.js";
export * from "./governance.js";
export * from "./sandbox.js";
export * from "./connections.js";
export * from "./crdt.js";
export * from "./mcp.js";
export * from "./sync.js";
export * from "./rtc.js";
export * from "./inbound-email.js";
export * from "./moderation.js"; export * from "./vector.js";

export type SupaCloudTaskStatus =
  | "pending"
  | "leased"
  | "running"
  | "retry_scheduled"
  | "succeeded"
  | "failed"
  | "dead_lettered"
  | "cancelled"
  | "queued"
  | "processing"
  | "completed";

export type SupaCloudTaskLogEntry = {
  timestamp: string;
  stream: "stdout" | "stderr";
  level: string;
  message: string;
};

export type SupaCloudTaskAttempt = {
  attempt_no: number;
  status: string;
  started_at: string | null;
  completed_at: string | null;
  duration_ms: number | null;
  response_status: number | null;
  error: string | null;
  logs: SupaCloudTaskLogEntry[];
};

export type SupaCloudTaskResultDecoder<TResult> = (value: unknown) => TResult;

/** Alias kept short for consumers that already use decoder terminology. */
export type SupaCloudTaskDecoder<TResult> = SupaCloudTaskResultDecoder<TResult>;

export type SupaCloudTaskDetail<TResult = unknown> = {
  id: string;
  project_ref: string;
  status: SupaCloudTaskStatus | string;
  task_type?: string;
  executor?: {
    kind: string;
    version: string;
    definition: string;
    run_id: string;
    native_status: string;
  };
  capabilities?: { cancel: boolean; retry: boolean };
  blocked_reason?: string | null;
  total_steps?: number;
  finished_steps?: number;
  function_slug?: string | null;
  function_version?: string | null;
  attempt?: number | null;
  max_attempts?: number | null;
  progress?: number | null;
  error?: string | null;
  error_message?: string | null;
  result?: TResult;
  payload?: Record<string, unknown>;
  attempts?: SupaCloudTaskAttempt[];
  latest_logs?: SupaCloudTaskLogEntry[];
  correlation_id?: string | null;
  business_task_id?: string | null;
  metadata?: Record<string, unknown> | null;
  updated_at?: string | null;
  created_at?: string | null;
  [key: string]: unknown;
};

export type SupaCloudTaskSnapshot<TResult = unknown> = {
  id: string;
  status: SupaCloudTaskStatus | string;
  progress?: number | null;
  error?: string | null;
  updatedAt?: string | null;
  raw: SupaCloudTaskDetail<TResult>;
};

export type SupaCloudTaskListFilters = {
  status?: string | string[];
  taskType?: string | string[];
  functionSlug?: string;
  correlationId?: string;
  businessTaskId?: string;
  dlq?: boolean;
  limit?: number;
};

export type SupaCloudTaskSubmitOptions = {
  body?:
    | string
    | Blob
    | ArrayBuffer
    | FormData
    | File
    | ReadableStream<Uint8Array>
    | Record<string, unknown>;
  headers?: Record<string, string>;
  idempotencyKey?: string;
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Opaque correlation ID — the platform stores it but does not interpret it */
  correlationId?: string;
  /** Business-layer task ID for mapping back to the caller's own task table */
  businessTaskId?: string;
  /** Arbitrary JSON metadata — the platform stores it but does not interpret it */
  metadata?: Record<string, unknown>;
};


export type SupaCloudTaskWaitOptions = {
  intervalMs?: number;
  signal?: AbortSignal;
};

export type SupaCloudTaskSubscribeState =
  | "connecting"
  | "realtime"
  | "polling"
  | "closed";

export type SupaCloudTaskSubscription = {
  readonly connectionState: SupaCloudTaskSubscribeState;
  unsubscribe: () => void;
};

export type SupaCloudTaskSubscribeOptions<TResult = unknown> = {
  realtime?: { schema: string; table: string };
  pollingIntervalMs?: number;
  realtimeTimeoutMs?: number;
  realtimeRecoveryIntervalMs?: number;
  reconcileIntervalMs?: number;
  onUpdate: (task: SupaCloudTaskSnapshot<TResult>) => void;
  onStateChange?: (
    state: SupaCloudTaskSubscribeState,
    details?: { error?: unknown },
  ) => void;
  onError?: (error: unknown) => void;
  stopOnTerminal?: boolean;
};

export type SupaCloudTaskReceipt<TResult = unknown> = {
  taskId: string;
  status: string;
  get: () => Promise<SupaCloudTaskDetail<TResult>>;
  wait: (options?: SupaCloudTaskWaitOptions) => Promise<SupaCloudTaskDetail<TResult>>;
  cancel: () => Promise<SupaCloudTaskDetail<TResult>>;
  retry: () => Promise<SupaCloudTaskDetail<TResult>>;
  subscribe: (
    options: SupaCloudTaskSubscribeOptions<TResult>,
  ) => SupaCloudTaskSubscription;
};


/**
 * Application-lane access is compiler-generated and intentionally separate
 * from compatibility CRUD so domain writes have an explicit API boundary.
 */
export type SupaCloudApplicationSurface<TApiClient extends ProcedureSource> = {
  readonly procedures: ProceduresOf<TApiClient>;
  readonly queryAdapter: (options: QueryAdapterOptions) => QueryAdapter<TApiClient>;
};

export class SupaCloudTaskSubmitError extends Error {
  readonly code = "TASK_SUBMIT_UNCONFIRMED";
  readonly mutationMayHaveApplied = true;
  readonly responseBody: unknown;

  constructor(message: string, responseBody: unknown) {
    super(message);
    this.name = "SupaCloudTaskSubmitError";
    this.responseBody = responseBody;
  }
}

export interface SupaCloudTaskFetchOptions {
  functionUrls: readonly string[];
  fetch?: FetchTransport;
}

const boundedTaskHttpFailures = new WeakSet<Response>();

function matchesForeignTaskHttpError(error: unknown, response: Response): boolean {
  try {
    return error instanceof Error
      && Object.getOwnPropertyDescriptor(error, "name")?.value === "FunctionsHttpError"
      && Object.getOwnPropertyDescriptor(error, "context")?.value === response;
  } catch {
    return false;
  }
}

export function createSupaCloudTaskFetch(options: SupaCloudTaskFetchOptions): FetchTransport {
  const captured = queueJsonSnapshot(options.functionUrls);
  if (!Array.isArray(captured) || captured.length === 0) throw new Error("Invalid task function URLs");
  const urls = new Set(captured.map(value => {
    if (typeof value !== "string" || value.trim() !== value || /[\u0000-\u001f\u007f]/.test(value)) {
      throw new Error("Invalid task function URLs");
    }
    let url: URL;
    try { url = new URL(value); } catch { throw new Error("Invalid task function URLs"); }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error("Invalid task function URLs");
    }
    return url.origin + url.pathname;
  }));
  const fetchImpl = resolveFetchTransport(options.fetch);
  const bounded = createBoundedRpcFetch(/./, () => new SupaCloudTaskSubmitError(
    "Background task submission could not be confirmed", undefined,
  ), fetchImpl);
  return async (input, init) => {
    const url = new URL(typeof Request === "function" && input instanceof Request ? input.url : input.toString());
    if (!urls.has(url.origin + url.pathname)) return fetchImpl(input, init);
    const response = await bounded(input, init);
    if (response.status >= 400 && response.status < 500
      && response.headers.get("x-relay-error") !== "true") {
      boundedTaskHttpFailures.add(response);
    }
    return response;
  };
}


const TERMINAL_STATUSES = new Set<string>([
  "succeeded",
  "failed",
  "dead_lettered",
  "cancelled",
  "completed",
]);

function waitForPollingInterval(
  intervalMs: number,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled: boolean = false;
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      settle();
    };
    const onAbort = () => finish(() => {
      reject(signal ? signal.reason : createAbortError("Aborted"));
    });
    const timer = setTimeout(() => finish(resolve), intervalMs);

    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

function normalizeBaseUrl(url: string): string {
  return url.replace(/\/+$/, "");
}


function createQueryString(filters: SupaCloudTaskListFilters = {}): string {
  let captured: Record<string, unknown>;
  try {
    captured = responseRecord(queueJsonSnapshot(filters), "task filters");
  } catch {
    throw new Error("Invalid task list filters");
  }
  if (Object.keys(captured).some(key => !["status", "taskType", "functionSlug", "correlationId", "businessTaskId", "dlq", "limit"].includes(key))) {
    throw new Error("Invalid task list filters");
  }
  const text = (value: unknown, commaAllowed = false): string => {
    if (typeof value !== "string" || !value || value.trim() !== value
      || /[\u0000-\u001f\u007f]/.test(value) || (!commaAllowed && value.includes(","))) {
      throw new Error("Invalid task list filters");
    }
    try { encodeURIComponent(value); } catch { throw new Error("Invalid task list filters"); }
    return value;
  };
  const values = (value: unknown): string[] => {
    const items: unknown[] = Array.isArray(value) ? value : [value];
    if (items.length === 0) throw new Error("Invalid task list filters");
    return items.map(item => text(item));
  };
  const params = new URLSearchParams();
  if (Object.hasOwn(captured, "status")) params.set("status", values(captured.status).join(","));
  if (Object.hasOwn(captured, "taskType")) params.set("task_type", values(captured.taskType).join(","));
  if (Object.hasOwn(captured, "functionSlug")) params.set("function_slug", text(captured.functionSlug, true));
  if (Object.hasOwn(captured, "correlationId")) params.set("correlation_id", text(captured.correlationId));
  if (Object.hasOwn(captured, "businessTaskId")) params.set("business_task_id", text(captured.businessTaskId));
  if (Object.hasOwn(captured, "dlq")) {
    if (typeof captured.dlq !== "boolean") throw new Error("Invalid task list filters");
    if (captured.dlq) params.set("dlq", "true");
  }
  if (Object.hasOwn(captured, "limit")) {
    if (typeof captured.limit !== "number" || !Number.isSafeInteger(captured.limit) || captured.limit < 1) {
      throw new Error("Invalid task list filters");
    }
    params.set("limit", String(captured.limit));
  }

  const query = params.toString();
  return query.length > 0 ? `?${query}` : "";
}


function taskText(value: unknown): string {
  if (typeof value !== "string") throw new Error("Invalid task response: expected text");
  return value;
}

function taskNumber(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error("Invalid task response: expected number");
  return value;
}

function taskNullable<T>(value: unknown, decode: (value: unknown) => T): T | null {
  return value === null ? null : decode(value);
}

function taskArray<T>(value: unknown, decode: (value: unknown) => T): T[] {
  if (!Array.isArray(value)) throw new Error("Invalid task response: expected array");
  return value.map(decode);
}

function decodeTaskLog(value: unknown): SupaCloudTaskLogEntry {
  const data = responseRecord(value, "task log");
  if (data.stream !== "stdout" && data.stream !== "stderr") throw new Error("Invalid task log response: stream");
  return {
    timestamp: taskText(data.timestamp), stream: data.stream,
    level: taskText(data.level), message: taskText(data.message),
  };
}

function decodeTaskAttempt(value: unknown): SupaCloudTaskAttempt {
  const data = responseRecord(value, "task attempt");
  return {
    attempt_no: taskNumber(data.attempt_no), status: taskText(data.status),
    started_at: taskNullable(data.started_at, taskText), completed_at: taskNullable(data.completed_at, taskText),
    duration_ms: taskNullable(data.duration_ms, taskNumber),
    response_status: taskNullable(data.response_status, taskNumber),
    error: taskNullable(data.error, taskText), logs: taskArray(data.logs, decodeTaskLog),
  };
}

function decodeTaskDetail(value: unknown): SupaCloudTaskDetail {
  const record = responseRecord(value, "task");
  let executor: SupaCloudTaskDetail["executor"];
  let capabilities: SupaCloudTaskDetail["capabilities"];
  if (Object.hasOwn(record, "executor")) {
    const source = responseRecord(record.executor, "task executor");
    executor = {
      kind: taskText(source.kind), version: taskText(source.version),
      definition: taskText(source.definition), run_id: taskText(source.run_id),
      native_status: taskText(source.native_status),
    };
  }
  if (Object.hasOwn(record, "capabilities")) {
    const source = responseRecord(record.capabilities, "task capabilities");
    if (typeof source.cancel !== "boolean" || typeof source.retry !== "boolean") {
      throw new Error("Invalid task capabilities");
    }
    capabilities = { cancel: source.cancel, retry: source.retry };
  }
  for (const key of [
    "function_slug", "function_version", "error", "error_message", "correlation_id",
    "business_task_id", "updated_at", "created_at", "blocked_reason",
  ]) {
    if (Object.hasOwn(record, key)) taskNullable(record[key], taskText);
  }
  for (const key of ["attempt", "max_attempts", "progress"]) {
    if (Object.hasOwn(record, key)) taskNullable(record[key], taskNumber);
  }
  if (Object.hasOwn(record, "task_type")) taskText(record.task_type);
  for (const key of ["total_steps", "finished_steps"]) {
    if (Object.hasOwn(record, key)) {
      const count = taskNumber(record[key]);
      if (!Number.isSafeInteger(count) || count < 0) throw new Error("Invalid task step count");
    }
  }
  if (Object.hasOwn(record, "payload")) responseRecord(record.payload, "task payload");
  if (Object.hasOwn(record, "metadata") && record.metadata !== null) responseRecord(record.metadata, "task metadata");
  return {
    ...record,
    id: responseString(record, "id", "task"),
    project_ref: responseString(record, "project_ref", "task"),
    status: responseString(record, "status", "task"),
    ...(executor === undefined ? {} : { executor }),
    ...(capabilities === undefined ? {} : { capabilities }),
    ...(Object.hasOwn(record, "attempts") ? { attempts: taskArray(record.attempts, decodeTaskAttempt) } : {}),
    ...(Object.hasOwn(record, "latest_logs") ? { latest_logs: taskArray(record.latest_logs, decodeTaskLog) } : {}),
  };
}

function decodeTaskDetails(value: unknown): SupaCloudTaskDetail[] {
  if (!Array.isArray(value)) throw new Error("Invalid task list response");
  return value.map(decodeTaskDetail);
}

export class SupaCloudTaskResponseError extends SupaCloudApiError {
  readonly mutationMayHaveApplied: boolean;

  constructor(operation: "get" | "cancel" | "retry") {
    const mutation = operation !== "get";
    super("Invalid task response: could not validate the requested task", 0, {
      code: operation === "get" ? "TASK_READ_INVALID" : `TASK_${operation.toUpperCase()}_UNCONFIRMED`,
      mutation_may_have_applied: mutation,
    });
    this.name = "SupaCloudTaskResponseError";
    this.mutationMayHaveApplied = mutation;
  }
}

export type SupaCloudTaskDecodeOperation = "get" | "list" | "wait" | "cancel" | "retry" | "subscribe";

/**
 * A caller-supplied result decoder failed. The original decoder error and
 * response value are intentionally not retained because either may contain
 * secrets or unbounded application data.
 */
export class SupaCloudTaskDecoderError extends SupaCloudApiError {
  readonly code = "TASK_RESULT_INVALID" as const;
  readonly mutationMayHaveApplied: boolean;

  constructor(readonly operation: SupaCloudTaskDecodeOperation) {
    const mutation = operation === "cancel" || operation === "retry";
    super("Task result could not be decoded", 0, {
      code: "TASK_RESULT_INVALID",
      mutation_may_have_applied: mutation,
    });
    this.name = "SupaCloudTaskDecoderError";
    this.mutationMayHaveApplied = mutation;
  }
}

/** Compatibility spelling for callers that refer to decoding rather than decoding contracts. */
export { SupaCloudTaskDecoderError as SupaCloudTaskDecodeError };

export class SupaCloudTaskAuthenticationError extends SupaCloudApiError {
  readonly mutationMayHaveApplied = false;

  constructor(code: "TASK_AUTH_INVALID" | "TASK_AUTH_TIMEOUT" = "TASK_AUTH_INVALID") {
    super("Task authentication could not be validated", 0, {
      code, mutation_may_have_applied: false,
    });
    this.name = "SupaCloudTaskAuthenticationError";
  }
}

function captureTaskId(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.trim() !== value
    || value === "." || value === ".." || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error("Invalid task ID");
  }
  try { encodeURIComponent(value); } catch { throw new Error("Invalid task ID"); }
  const candidate = value.startsWith("{") && value.endsWith("}") ? value.slice(1, -1) : value;
  if (!/^[0-9a-f]{4}(?:-?[0-9a-f]{4}){7}$/i.test(candidate)) return value;
  const hex = candidate.replaceAll("-", "").toLowerCase();
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

function captureTaskDecoder<TResult>(value: unknown): SupaCloudTaskResultDecoder<TResult> {
  if (typeof value !== "function") throw new TypeError("Invalid task result decoder");
  return value as SupaCloudTaskResultDecoder<TResult>;
}

function decodeTaskResult<TResult>(
  task: SupaCloudTaskDetail,
  decoder: SupaCloudTaskResultDecoder<TResult>,
  operation: SupaCloudTaskDecodeOperation,
): SupaCloudTaskDetail<TResult> {
  if (!Object.hasOwn(task, "result")) return task as SupaCloudTaskDetail<TResult>;
  try {
    const input = task.result === undefined ? undefined : queueJsonSnapshot(task.result);
    return { ...task, result: decoder(input) };
  } catch {
    throw new SupaCloudTaskDecoderError(operation);
  }
}

function decodeTaskDetailsWithResult<TResult>(
  value: unknown,
  decoder: SupaCloudTaskResultDecoder<TResult>,
): SupaCloudTaskDetail<TResult>[] {
  return decodeTaskDetails(value).map((task) => decodeTaskResult(task, decoder, "list"));
}

function decodeBoundTask(
  value: unknown, taskId: string, operation: "get" | "cancel" | "retry",
): SupaCloudTaskDetail {
  try {
    const task = decodeTaskDetail(value);
    if (task.id !== taskId) throw new Error("Mismatched task ID");
    return task;
  } catch {
    throw new SupaCloudTaskResponseError(operation);
  }
}


async function defaultAccessTokenResolver(
  supabase: SupabaseClient,
): Promise<string | null> {
  const { data, error } = await supabase.auth.getSession();
  if (error) throw error;
  return data.session?.access_token ?? null;
}

function validateTaskProject(record: Record<string, unknown>, projectRef: string): void {
  if (!Object.hasOwn(record, "project_ref") || record.project_ref !== projectRef) {
    throw new Error("Invalid task response project");
  }
}

const MAX_TASK_TIMER_MS = 2147483647;

function taskTimerMs(value: unknown, allowZero = false): number {
  if (typeof value !== "number" || !Number.isInteger(value)
    || value < (allowZero ? 0 : 1) || value > MAX_TASK_TIMER_MS) {
    throw new Error("Invalid task timer interval");
  }
  return value;
}

function captureTaskWaitOptions(options: unknown): SupaCloudTaskWaitOptions {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new Error("Invalid task wait options");
  }
  const prototype: unknown = Object.getPrototypeOf(options);
  if (prototype !== Object.prototype && prototype !== null) throw new Error("Invalid task wait options");
  let intervalMs: number | undefined;
  let signal: AbortSignal | undefined;
  for (const key of Reflect.ownKeys(options)) {
    const property = Object.getOwnPropertyDescriptor(options, key);
    if ((key !== "intervalMs" && key !== "signal") || !property || !("value" in property)) {
      throw new Error("Invalid task wait options");
    }
    const value: unknown = property.value;
    if (value === undefined) continue;
    if (key === "intervalMs") intervalMs = taskTimerMs(value);
    else {
      if (!(value instanceof AbortSignal)) throw new Error("Invalid task wait options");
      signal = value;
    }
  }
  return {
    ...(intervalMs === undefined ? {} : { intervalMs }),
    ...(signal === undefined ? {} : { signal }),
  };
}

function captureTaskRealtimeSource(value: unknown): { schema: string; table: string } | null {
  if (value === undefined) return null;
  try {
    const source = responseRecord(queueJsonSnapshot(value), "task Realtime source");
    if (Object.keys(source).some(key => key !== "schema" && key !== "table")) throw new Error();
    const schema = responseString(source, "schema", "task Realtime source");
    const table = responseString(source, "table", "task Realtime source");
    if (![schema, table].every(name => /^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(name))) throw new Error();
    return { schema, table };
  } catch {
    throw new Error("Invalid task Realtime source");
  }
}

function captureTaskSubscribeOptions<TResult>(
  options: SupaCloudTaskSubscribeOptions<TResult>,
): SupaCloudTaskSubscribeOptions<TResult> {
  if (!options || typeof options !== "object" || Array.isArray(options)
    || (Object.getPrototypeOf(options) !== Object.prototype && Object.getPrototypeOf(options) !== null)) {
    throw new Error("Invalid task subscription options");
  }
  const allowed = new Set([
    "realtime", "pollingIntervalMs", "realtimeTimeoutMs", "realtimeRecoveryIntervalMs", "reconcileIntervalMs",
    "onUpdate", "onStateChange", "onError", "stopOnTerminal",
  ]);
  for (const key of Reflect.ownKeys(options)) {
    const property = Object.getOwnPropertyDescriptor(options, key);
    if (typeof key !== "string" || !allowed.has(key) || !property || !("value" in property)) {
      throw new Error("Invalid task subscription options");
    }
  }
  const captured = { ...options };
  if (typeof captured.onUpdate !== "function"
    || (captured.onStateChange !== undefined && typeof captured.onStateChange !== "function")
    || (captured.onError !== undefined && typeof captured.onError !== "function")
    || (captured.stopOnTerminal !== undefined && typeof captured.stopOnTerminal !== "boolean")) {
    throw new Error("Invalid task subscription options");
  }
  const realtime = captureTaskRealtimeSource(captured.realtime);
  if (realtime) captured.realtime = realtime;
  return captured;
}

function normalizeTaskSnapshot<TResult = unknown>(
  task: unknown,
  taskId: string,
  projectRef: string,
  decoder?: SupaCloudTaskResultDecoder<TResult>,
): SupaCloudTaskSnapshot<TResult> {
  let value: SupaCloudTaskDetail;
  try {
    value = decodeBoundTask(queueJsonSnapshot(task), taskId, "get");
    validateTaskProject(value, projectRef);
    if (Object.hasOwn(value, "updatedAt")) taskNullable(value.updatedAt, taskText);
  } catch {
    throw new SupaCloudTaskResponseError("get");
  }
  const decoded = decoder === undefined ? value as SupaCloudTaskDetail<TResult>
    : decodeTaskResult(value, decoder, "subscribe");
  return {
    id: decoded.id,
    status: decoded.status,
    progress: typeof decoded.progress === "number" ? decoded.progress : null,
    error:
      typeof decoded.error === "string"
        ? decoded.error
        : typeof decoded.error_message === "string"
          ? decoded.error_message
          : null,
    updatedAt:
      typeof decoded.updated_at === "string"
        ? decoded.updated_at
        : typeof decoded.updatedAt === "string"
          ? decoded.updatedAt
          : null,
    raw: decoded,
  };
}


class SupaCloudTasksClient<TClient extends SupabaseClient = SupabaseClient> extends SupaCloudManagementClient<TClient> {
  protected override async resolveAccessToken(signal?: AbortSignal): Promise<string> {
    throwIfAborted(signal);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: () => void = () => {};
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal?.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    const timeoutError = new SupaCloudTaskAuthenticationError("TASK_AUTH_TIMEOUT");
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(timeoutError), 15000);
    });
    try {
      const token = await Promise.race([super.resolveAccessToken(), deadline, aborted]);
      throwIfAborted(signal);
      if (typeof token !== "string" || !/^[\x21-\x7e]+$/.test(token)) {
        throw new SupaCloudTaskAuthenticationError();
      }
      return token;
    } catch (error) {
      throwIfAborted(signal);
      if (error === timeoutError) throw timeoutError;
      throw new SupaCloudTaskAuthenticationError();
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  protected override request<T>(
    path: string, method: HttpMethod, body: unknown, decode: ResponseDecoder<T>,
    _transport?: FetchTransport, signal?: AbortSignal,
  ): Promise<T> {
    const operation = method === "POST" ? (path.endsWith("/cancel") ? "cancel" : "retry") : "get";
    const projectRef = this.options.projectRef;
    const failure = () => new SupaCloudTaskResponseError(operation);
    const bounded = createBoundedRpcFetch(/./, failure, this.options.transport ?? this.options.fetch);
    const transport: FetchTransport = async (input, init) => {
      const response = await bounded(input, init);
      if (response.status >= 500 || (response.ok && response.status !== 200)) throw failure();
      return response;
    };
    return super.request(path, method, body, value => {
      try {
        const rows: unknown[] = Array.isArray(value) ? value : [value];
        for (const task of rows) {
          const record = responseRecord(task, "task");
          validateTaskProject(record, projectRef);
        }
        return decode(value);
      }
      catch (error) {
        if (error instanceof SupaCloudTaskDecoderError) throw error;
        throw failure();
      }
    }, transport, signal).then(value => {
      throwIfAborted(signal);
      return value;
    }, error => {
      throwIfAborted(signal);
      throw error;
    });
  }

  private createReceipt(taskId: string, status: string): SupaCloudTaskReceipt<unknown> {
    return {
      taskId,
      status,
      get: () => this.get(taskId),
      wait: (options?: SupaCloudTaskWaitOptions) => this.wait(taskId, options),
      cancel: () => this.cancel(taskId),
      retry: () => this.retry(taskId),
      subscribe: (options: SupaCloudTaskSubscribeOptions) =>
        this.subscribe(taskId, options),
    };
  }

  private createTypedReceipt<TResult>(
    taskId: string,
    status: string,
    decoder: SupaCloudTaskResultDecoder<TResult>,
  ): SupaCloudTaskReceipt<TResult> {
    return {
      taskId,
      status,
      get: () => this.getTyped(taskId, decoder),
      wait: (options?: SupaCloudTaskWaitOptions) => this.waitTyped(taskId, decoder, options),
      cancel: () => this.cancelTyped(taskId, decoder),
      retry: () => this.retryTyped(taskId, decoder),
      subscribe: (options: SupaCloudTaskSubscribeOptions<TResult>) =>
        this.subscribeTypedInternal(taskId, options, decoder),
    };
  }

  private async submitInternal<TResult = unknown>(
    functionName: string,
    options: SupaCloudTaskSubmitOptions = {},
    decoder?: SupaCloudTaskResultDecoder<TResult>,
  ): Promise<SupaCloudTaskReceipt<TResult>> {
    const projectRef = this.options.projectRef;
    const { body, headers = {}, idempotencyKey, method } = options;
    // Background execution is selected by server-side background_routes.
    // Keep the async decision server-side, but forward the logical idempotency key
    // so management-api can dedupe background-route submissions.
    const invokeHeaders = {
      ...headers,
      ...(idempotencyKey ? { "x-supacloud-idempotency-key": idempotencyKey } : {}),
      ...(options.correlationId ? { "x-supacloud-correlation-id": options.correlationId } : {}),
      ...(options.businessTaskId ? { "x-supacloud-business-task-id": options.businessTaskId } : {}),
      ...(options.metadata ? { "x-supacloud-task-metadata": JSON.stringify(options.metadata) } : {}),
    };
    const controller = createRuntimeAbortController();
    const failure = () => new SupaCloudTaskSubmitError(
      "Background task submission could not be confirmed", undefined,
    );
    const timeoutError = new SupaCloudTaskSubmitError(
      "Background task submission timed out; outcome is unconfirmed", undefined,
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(timeoutError);
        controller.abort(timeoutError);
      }, 15000);
    });
    let invocation: { data: unknown; error: unknown; response?: unknown };
    try {
      invocation = await Promise.race([
        this.options.supabase.functions.invoke(functionName, {
          ...(body === undefined ? {} : { body }),
          ...(method === undefined ? {} : { method }),
          headers: invokeHeaders,
          signal: controller.signal,
        }),
        deadline,
      ]);
    } catch (error) {
      if (error === timeoutError) throw timeoutError;
      throw failure();
    } finally {
      clearTimeout(timer);
    }
    const { data, error, response } = invocation;
    const boundedHttpFailure = response instanceof Response && boundedTaskHttpFailures.delete(response);

    if (error !== null && error !== undefined) {
      if (error instanceof FunctionsHttpError && response instanceof Response
        && error.context === response && !response.redirected
        && response.status >= 400 && response.status < 500) {
        throw error;
      }
      // Peer copies have different constructors; require transport provenance, not just a name.
      if (boundedHttpFailure && response instanceof Response && !response.redirected
        && response.status >= 400 && response.status < 500
        && matchesForeignTaskHttpError(error, response)) {
        throw new FunctionsHttpError(response);
      }
      if (response instanceof Response) void response.body?.cancel().catch(() => {});
      throw failure();
    }
    if (!(response instanceof Response) || response.status !== 202 || response.redirected) {
      if (response instanceof Response) void response.body?.cancel().catch(() => {});
      throw failure();
    }

    try {
      const payload = responseRecord(queueJsonSnapshot(data), "task submission");
      validateTaskProject(payload, projectRef);
      const snakeId = Object.hasOwn(payload, "task_id")
        ? captureTaskId(payload.task_id) : undefined;
      const camelId = Object.hasOwn(payload, "taskId")
        ? captureTaskId(payload.taskId) : undefined;
      const taskId = snakeId ?? camelId;
      if (taskId === undefined || (snakeId !== undefined && camelId !== undefined && snakeId !== camelId)) {
        throw new Error("Invalid task receipt identity");
      }
      const status = responseString(payload, "status", "task submission");
      if (status.trim() !== status || /[\u0000-\u001f\u007f]/.test(status)) {
        throw new Error("Invalid task receipt status");
      }
      return decoder === undefined
        ? this.createReceipt(taskId, status) as SupaCloudTaskReceipt<TResult>
        : this.createTypedReceipt(taskId, status, decoder);
    } catch {
      throw new SupaCloudTaskSubmitError(
        "Background task submission could not be confirmed",
        data,
      );
    }
  }

  async submit(
    functionName: string,
    options: SupaCloudTaskSubmitOptions = {},
  ): Promise<SupaCloudTaskReceipt<unknown>> {
    return this.submitInternal(functionName, options);
  }

  async submitTyped<TResult>(
    functionName: string,
    decoder: SupaCloudTaskResultDecoder<TResult>,
    options?: SupaCloudTaskSubmitOptions,
  ): Promise<SupaCloudTaskReceipt<TResult>>;
  async submitTyped<TResult>(
    functionName: string,
    options: SupaCloudTaskSubmitOptions,
    decoder: SupaCloudTaskResultDecoder<TResult>,
  ): Promise<SupaCloudTaskReceipt<TResult>>;
  async submitTyped<TResult>(
    functionName: string,
    decoderOrOptions: SupaCloudTaskResultDecoder<TResult> | SupaCloudTaskSubmitOptions,
    optionsOrDecoder?: SupaCloudTaskSubmitOptions | SupaCloudTaskResultDecoder<TResult>,
  ): Promise<SupaCloudTaskReceipt<TResult>> {
    const decoder = typeof decoderOrOptions === "function"
      ? captureTaskDecoder<TResult>(decoderOrOptions)
      : captureTaskDecoder<TResult>(optionsOrDecoder);
    const options = typeof decoderOrOptions === "function"
      ? optionsOrDecoder ?? {}
      : decoderOrOptions;
    return this.submitInternal(functionName, options as SupaCloudTaskSubmitOptions, decoder);
  }

  private getInternal<TResult = unknown>(
    taskId: string,
    decoder?: SupaCloudTaskResultDecoder<TResult>,
    signal?: AbortSignal,
  ): Promise<SupaCloudTaskDetail<TResult>> {
    const captured = captureTaskId(taskId);
    return this.request<SupaCloudTaskDetail<TResult>>(
      `/v1/projects/${this.options.projectRef}/tasks/${encodeURIComponent(captured)}`,
      "GET",
      undefined,
      value => {
        const task = decodeBoundTask(value, captured, "get");
        return decoder === undefined ? task as SupaCloudTaskDetail<TResult>
          : decodeTaskResult(task, decoder, "get");
      },
      undefined,
      signal,
    );
  }

  async get(taskId: string, signal?: AbortSignal): Promise<SupaCloudTaskDetail<unknown>> {
    return this.getInternal(taskId, undefined, signal);
  }

  async getTyped<TResult>(
    taskId: string,
    decoder: SupaCloudTaskResultDecoder<TResult>,
    signal?: AbortSignal,
  ): Promise<SupaCloudTaskDetail<TResult>>;
  async getTyped<TResult>(
    taskId: string,
    signal: AbortSignal | undefined,
    decoder: SupaCloudTaskResultDecoder<TResult>,
  ): Promise<SupaCloudTaskDetail<TResult>>;
  async getTyped<TResult>(
    taskId: string,
    decoderOrSignal: SupaCloudTaskResultDecoder<TResult> | AbortSignal | undefined,
    signalOrDecoder?: AbortSignal | SupaCloudTaskResultDecoder<TResult>,
  ): Promise<SupaCloudTaskDetail<TResult>> {
    const decoder = typeof decoderOrSignal === "function"
      ? captureTaskDecoder<TResult>(decoderOrSignal)
      : captureTaskDecoder<TResult>(signalOrDecoder);
    const signal = typeof decoderOrSignal === "function"
      ? signalOrDecoder as AbortSignal | undefined
      : decoderOrSignal;
    return this.getInternal(taskId, decoder, signal);
  }

  async list(filters: SupaCloudTaskListFilters = {}): Promise<SupaCloudTaskDetail<unknown>[]> {
    return this.request<SupaCloudTaskDetail<unknown>[]>(
      `/v1/projects/${this.options.projectRef}/tasks${createQueryString(filters)}`,
      "GET",
      undefined,
      decodeTaskDetails,
    );
  }

  async listTyped<TResult>(
    decoder: SupaCloudTaskResultDecoder<TResult>,
    filters?: SupaCloudTaskListFilters,
  ): Promise<SupaCloudTaskDetail<TResult>[]>;
  async listTyped<TResult>(
    filters: SupaCloudTaskListFilters,
    decoder: SupaCloudTaskResultDecoder<TResult>,
  ): Promise<SupaCloudTaskDetail<TResult>[]>;
  async listTyped<TResult>(
    decoderOrFilters: SupaCloudTaskResultDecoder<TResult> | SupaCloudTaskListFilters,
    filtersOrDecoder?: SupaCloudTaskListFilters | SupaCloudTaskResultDecoder<TResult>,
  ): Promise<SupaCloudTaskDetail<TResult>[]> {
    const decoder = typeof decoderOrFilters === "function"
      ? captureTaskDecoder<TResult>(decoderOrFilters)
      : captureTaskDecoder<TResult>(filtersOrDecoder);
    const filters = typeof decoderOrFilters === "function"
      ? filtersOrDecoder as SupaCloudTaskListFilters | undefined
      : decoderOrFilters;
    return this.request<SupaCloudTaskDetail<TResult>[]>(
      `/v1/projects/${this.options.projectRef}/tasks${createQueryString(filters)}`,
      "GET",
      undefined,
      value => decodeTaskDetailsWithResult(value, decoder),
    );
  }

  private cancelInternal<TResult = unknown>(
    taskId: string,
    decoder?: SupaCloudTaskResultDecoder<TResult>,
  ): Promise<SupaCloudTaskDetail<TResult>> {
    const captured = captureTaskId(taskId);
    return this.request<SupaCloudTaskDetail<TResult>>(
      `/v1/projects/${this.options.projectRef}/tasks/${encodeURIComponent(captured)}/cancel`,
      "POST",
      undefined,
      value => {
        const task = decodeBoundTask(value, captured, "cancel");
        return decoder === undefined ? task as SupaCloudTaskDetail<TResult>
          : decodeTaskResult(task, decoder, "cancel");
      },
    );
  }

  async cancel(taskId: string): Promise<SupaCloudTaskDetail<unknown>> {
    return this.cancelInternal(taskId);
  }

  async cancelTyped<TResult>(
    taskId: string,
    decoder: SupaCloudTaskResultDecoder<TResult>,
  ): Promise<SupaCloudTaskDetail<TResult>> {
    return this.cancelInternal(taskId, captureTaskDecoder<TResult>(decoder));
  }

  private retryInternal<TResult = unknown>(
    taskId: string,
    decoder?: SupaCloudTaskResultDecoder<TResult>,
  ): Promise<SupaCloudTaskDetail<TResult>> {
    const captured = captureTaskId(taskId);
    return this.request<SupaCloudTaskDetail<TResult>>(
      `/v1/projects/${this.options.projectRef}/tasks/${encodeURIComponent(captured)}/retry`,
      "POST",
      undefined,
      value => {
        const task = decodeBoundTask(value, captured, "retry");
        return decoder === undefined ? task as SupaCloudTaskDetail<TResult>
          : decodeTaskResult(task, decoder, "retry");
      },
    );
  }

  async retry(taskId: string): Promise<SupaCloudTaskDetail<unknown>> {
    return this.retryInternal(taskId);
  }

  async retryTyped<TResult>(
    taskId: string,
    decoder: SupaCloudTaskResultDecoder<TResult>,
  ): Promise<SupaCloudTaskDetail<TResult>> {
    return this.retryInternal(taskId, captureTaskDecoder<TResult>(decoder));
  }

  async listDlq(limit = 100): Promise<SupaCloudTaskDetail<unknown>[]> {
    return this.list({ dlq: true, limit });
  }

  async listDlqTyped<TResult>(
    decoder: SupaCloudTaskResultDecoder<TResult>,
    limit = 100,
  ): Promise<SupaCloudTaskDetail<TResult>[]> {
    return this.listTyped({ dlq: true, limit }, captureTaskDecoder<TResult>(decoder));
  }

  private async waitInternal<TResult = unknown>(
    taskId: string,
    decoder: SupaCloudTaskResultDecoder<TResult> | undefined,
    options: SupaCloudTaskWaitOptions = {},
  ): Promise<SupaCloudTaskDetail<TResult>> {
    options = captureTaskWaitOptions(options);
    const { signal } = options;
    const intervalMs = taskTimerMs(
      options.intervalMs === undefined ? this.options.pollingIntervalMs : options.intervalMs,
    );

    while (true) {
      if (signal?.aborted) {
        throw signal.reason;
      }

      const task: SupaCloudTaskDetail<TResult> = decoder === undefined
        ? await this.get(taskId, signal) as SupaCloudTaskDetail<TResult>
        : await this.getTyped(taskId, decoder, signal);
      if (TERMINAL_STATUSES.has(task.status)) return task;

      await waitForPollingInterval(intervalMs, signal);
    }
  }

  async wait(
    taskId: string,
    options: SupaCloudTaskWaitOptions = {},
  ): Promise<SupaCloudTaskDetail<unknown>> {
    return this.waitInternal(taskId, undefined, options);
  }

  async waitTyped<TResult>(
    taskId: string,
    decoder: SupaCloudTaskResultDecoder<TResult>,
    options?: SupaCloudTaskWaitOptions,
  ): Promise<SupaCloudTaskDetail<TResult>>;
  async waitTyped<TResult>(
    taskId: string,
    options: SupaCloudTaskWaitOptions,
    decoder: SupaCloudTaskResultDecoder<TResult>,
  ): Promise<SupaCloudTaskDetail<TResult>>;
  async waitTyped<TResult>(
    taskId: string,
    decoderOrOptions: SupaCloudTaskResultDecoder<TResult> | SupaCloudTaskWaitOptions,
    optionsOrDecoder?: SupaCloudTaskWaitOptions | SupaCloudTaskResultDecoder<TResult>,
  ): Promise<SupaCloudTaskDetail<TResult>> {
    const decoder = typeof decoderOrOptions === "function"
      ? captureTaskDecoder<TResult>(decoderOrOptions)
      : captureTaskDecoder<TResult>(optionsOrDecoder);
    const options = typeof decoderOrOptions === "function"
      ? optionsOrDecoder as SupaCloudTaskWaitOptions | undefined
      : decoderOrOptions;
    return this.waitInternal(taskId, decoder, options);
  }

  subscribe(taskId: string, options: SupaCloudTaskSubscribeOptions): SupaCloudTaskSubscription {
    return this.subscribeInternal(taskId, options);
  }

  subscribeTyped<TResult>(
    taskId: string,
    decoder: SupaCloudTaskResultDecoder<TResult>,
    options: SupaCloudTaskSubscribeOptions<TResult>,
  ): SupaCloudTaskSubscription;
  subscribeTyped<TResult>(
    taskId: string,
    options: SupaCloudTaskSubscribeOptions<TResult>,
    decoder: SupaCloudTaskResultDecoder<TResult>,
  ): SupaCloudTaskSubscription;
  subscribeTyped<TResult>(
    taskId: string,
    decoderOrOptions: SupaCloudTaskResultDecoder<TResult> | SupaCloudTaskSubscribeOptions<TResult>,
    optionsOrDecoder?: SupaCloudTaskSubscribeOptions<TResult> | SupaCloudTaskResultDecoder<TResult>,
  ): SupaCloudTaskSubscription {
    const decoder = typeof decoderOrOptions === "function"
      ? captureTaskDecoder<TResult>(decoderOrOptions)
      : captureTaskDecoder<TResult>(optionsOrDecoder);
    const options = typeof decoderOrOptions === "function"
      ? optionsOrDecoder as SupaCloudTaskSubscribeOptions<TResult>
      : decoderOrOptions;
    return this.subscribeTypedInternal(taskId, options, decoder);
  }

  private subscribeTypedInternal<TResult>(
    taskId: string,
    options: SupaCloudTaskSubscribeOptions<TResult>,
    decoder: SupaCloudTaskResultDecoder<TResult>,
  ): SupaCloudTaskSubscription {
    return this.subscribeInternal(taskId, options, decoder);
  }

  private subscribeInternal<TResult = unknown>(
    taskId: string,
    options: SupaCloudTaskSubscribeOptions<TResult>,
    decoder?: SupaCloudTaskResultDecoder<TResult>,
  ): SupaCloudTaskSubscription {
    taskId = captureTaskId(taskId);
    options = captureTaskSubscribeOptions(options);
    const realtime = captureTaskRealtimeSource(options.realtime);
    const projectRef = this.options.projectRef;
    let closed: boolean = false;
    let channel: RealtimeChannelLike | null = null;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    let realtimeTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
    let realtimeRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
    let reconcileTimer: ReturnType<typeof setTimeout> | null = null;
    let mode: SupaCloudTaskSubscribeState = "connecting";
    const pollingIntervalMs = taskTimerMs(
      options.pollingIntervalMs === undefined ? this.options.pollingIntervalMs : options.pollingIntervalMs,
    );
    const realtimeTimeoutMs = taskTimerMs(options.realtimeTimeoutMs === undefined ? 10000 : options.realtimeTimeoutMs, true);
    const realtimeRecoveryIntervalMs = taskTimerMs(options.realtimeRecoveryIntervalMs === undefined
      ? Math.min(MAX_TASK_TIMER_MS, Math.max(30000, pollingIntervalMs * 10))
      : options.realtimeRecoveryIntervalMs, true);
    const reconcileIntervalMs = taskTimerMs(options.reconcileIntervalMs === undefined
      ? Math.min(MAX_TASK_TIMER_MS, Math.max(30000, pollingIntervalMs * 10))
      : options.reconcileIntervalMs, true);
    const stopOnTerminal = options.stopOnTerminal ?? true;
    const readController = createRuntimeAbortController();
    const readTask = async (signal: AbortSignal): Promise<SupaCloudTaskDetail<TResult>> =>
      decoder === undefined
        ? await this.get(taskId, signal) as SupaCloudTaskDetail<TResult>
        : await this.getTyped(taskId, decoder, signal);
    let callbackFailed = false;
    const callCallback = (callback: () => unknown, onFailure: (error: unknown) => void) => {
      try {
        const result: unknown = callback();
        if (result !== undefined) void Promise.resolve(result).catch(onFailure);
      } catch (error) { onFailure(error); }
    };
    const handleCallbackFailure = (error: unknown, report = true) => {
      if (callbackFailed) return;
      callbackFailed = true;
      void close();
      if (report) reportError(error);
    };
    const reportError = (error: unknown) => {
      callCallback(() => options.onError?.(error), cause => handleCallbackFailure(cause, false));
    };

    const setMode = (
      next: SupaCloudTaskSubscribeState,
      details?: { error?: unknown },
    ) => {
      if ((closed && next !== "closed") || mode === next) return;
      mode = next;
      callCallback(() => options.onStateChange?.(next, details), handleCallbackFailure);
    };

    const stopPolling = () => {
      if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
    };

    const stopRealtimeTimeout = () => {
      if (realtimeTimeoutTimer) {
        clearTimeout(realtimeTimeoutTimer);
        realtimeTimeoutTimer = null;
      }
    };

    const stopRealtimeRecovery = () => {
      if (realtimeRecoveryTimer) {
        clearTimeout(realtimeRecoveryTimer);
        realtimeRecoveryTimer = null;
      }
    };

    const stopReconcile = () => {
      if (reconcileTimer) {
        clearTimeout(reconcileTimer);
        reconcileTimer = null;
      }
    };

    const teardownRealtime = async () => {
      if (channel) {
        const current = channel;
        channel = null;
        try { await this.options.supabase.removeChannel(current as unknown as SupaCloudRealtimeChannel); }
        catch (error) { reportError(error); }
      }
    };

    const close = async () => {
      if (closed) return;
      closed = true;
      readController.abort();
      stopPolling();
      stopRealtimeTimeout();
      stopRealtimeRecovery();
      stopReconcile();
      try { await teardownRealtime(); }
      finally { setMode("closed"); }
    };

    const emitTask = (task: unknown) => {
      if (closed) return;
      let snapshot: SupaCloudTaskSnapshot<TResult>;
      try { snapshot = normalizeTaskSnapshot(task, taskId, projectRef, decoder); }
      catch (error) {
        reportError(error);
        return;
      }
      callCallback(() => options.onUpdate(snapshot), handleCallbackFailure);

      if (stopOnTerminal && TERMINAL_STATUSES.has(snapshot.status)) {
        void close();
      }
    };

    const pollOnce = async () => {
      if (closed) return;

      try {
        const task = await readTask(readController.signal);
        emitTask(task);
      } catch (error) {
        if (!closed) reportError(error);
      } finally {
        if (!closed && mode === "polling") {
          pollTimer = setTimeout(() => {
            void pollOnce();
          }, pollingIntervalMs);
        }
      }
    };

    const reconcileOnce = async () => {
      if (closed || mode !== "realtime") return;

      try {
        emitTask(await readTask(readController.signal));
      } catch (error) {
        if (!closed) reportError(error);
      } finally {
        if (!closed && mode === "realtime") {
          reconcileTimer = setTimeout(() => {
            void reconcileOnce();
          }, reconcileIntervalMs);
        }
      }
    };

    const startReconcile = () => {
      if (closed || reconcileIntervalMs <= 0) return;
      stopReconcile();
      reconcileTimer = setTimeout(() => {
        void reconcileOnce();
      }, reconcileIntervalMs);
    };

    const scheduleRealtimeRecovery = () => {
      if (closed || !realtime || mode !== "polling" || realtimeRecoveryIntervalMs <= 0) return;
      stopRealtimeRecovery();
      realtimeRecoveryTimer = setTimeout(() => {
        realtimeRecoveryTimer = null;
        startRealtime();
      }, realtimeRecoveryIntervalMs);
    };

    const startPolling = (error?: unknown) => {
      if (closed) return;
      stopPolling();
      stopRealtimeTimeout();
      stopReconcile();
      stopRealtimeRecovery();
      setMode("polling", { error });
      void pollOnce();
      scheduleRealtimeRecovery();
    };

    const startRealtime = () => {
      if (closed || !realtime || channel) return;
      stopRealtimeRecovery();
      channel = this.options.supabase
        .channel(`invalidation:${realtime.schema}:${realtime.table}`)
        .on(
          "broadcast",
          { event: "table_invalidated" },
          () => {
            if (closed) return;
            void readTask(readController.signal)
              .then((next) => {
                if (!closed) emitTask(next);
              })
              .catch((err) => {
                if (!closed) reportError(err);
              });
          },
        );
      channel.subscribe(async (status, error) => {
        if (closed) return;

        if (status === "SUBSCRIBED") {
          stopPolling();
          stopRealtimeTimeout();
          setMode("realtime");
          if (closed) return;
          try {
            emitTask(await readTask(readController.signal));
          } catch (err) {
            if (!closed) reportError(err);
          }
          startReconcile();
          return;
        }

        if (
          status === "TIMED_OUT" ||
          status === "CHANNEL_ERROR" ||
          status === "CLOSED"
        ) {
          await teardownRealtime();
          if (mode === "polling") {
            scheduleRealtimeRecovery();
          } else {
            startPolling(error);
          }
        }
      });

      if (!closed && channel && mode !== "realtime" && realtimeTimeoutMs > 0) {
        realtimeTimeoutTimer = setTimeout(() => {
          if (!closed && channel) {
            void teardownRealtime().finally(() => {
              if (mode === "polling") {
                scheduleRealtimeRecovery();
              } else {
                startPolling(new Error("SupaCloud Realtime subscription timed out"));
              }
            });
          }
        }, realtimeTimeoutMs);
      }
    };

    const subscription = {
      get connectionState() { return mode; },
      unsubscribe() { void close(); },
    };
    if (!realtime) {
      startPolling();
      return subscription;
    }
    setMode("connecting");
    startRealtime();

    return subscription;
  }
}


type SupaCloudClientBase<TClient extends SupabaseClient> = {
  readonly supabase: TClient;
  readonly projectRef: string;
  readonly managementApiUrl: string;
  readonly auth: {
    readonly oauthServer: SupaCloudOAuthServerClient;
    readonly oauthClients: SupaCloudOAuthClientsClient;
    readonly oidc: SupaCloudFerrisKeyOidcClient;
  };
  readonly tasks: SupaCloudTasksClient<TClient>;
  readonly workflows: SupaCloudWorkflowsClient<TClient>;
  readonly commands: SupaCloudCommandsClient<TClient>;
  readonly artifacts: SupaCloudArtifactsClient<TClient>;
  readonly queues: SupaCloudQueuesClient<TClient>;
  readonly rateLimit: SupaCloudRateLimitClient;
  readonly captcha: SupaCloudCaptchaClient;
  readonly notifications: SupaCloudNotificationsClient;
  readonly ai: SupaCloudAiClient;
  readonly documents: SupaCloudDocumentsClient;
  readonly images: SupaCloudImagesClient;
  readonly media: SupaCloudMediaPipelineClient;
  readonly pdf: SupaCloudPdfClient;
  readonly video: SupaCloudVideoClient;
  readonly search: SupaCloudSearchClient;
  readonly inboundWebhooks: SupaCloudInboundWebhooksClient;
  readonly locks: SupaCloudLocksClient;
  readonly flags: SupaCloudFlagsClient;
  readonly tabular: SupaCloudTabularClient;
  readonly content: SupaCloudContentClient;
  readonly links: SupaCloudLinksClient;
  readonly compliance: SupaCloudComplianceClient;
  readonly metering: SupaCloudMeteringClient;
  readonly browser: SupaCloudBrowserClient;
  readonly audit: SupaCloudAuditClient;
  readonly governance: SupaCloudGovernanceClient;
  readonly sandbox: SupaCloudSandboxClient;
  readonly connections: SupaCloudConnectionsClient;
  readonly crdt: SupaCloudCrdtClient;
  readonly mcp: SupaCloudMcpClient;
  readonly sync: SupaCloudSyncClient;
  readonly rtc: SupaCloudRtcClient;
  readonly inboundEmail: SupaCloudInboundEmailClient;
  readonly moderation: SupaCloudModerationClient;
  readonly realtime: SupaCloudRealtimeAdapter;
  channel(topic: string, config?: RealtimeChannelConfig): SupaCloudRealtimeChannel;
  queue(name: string): SupaCloudQueueClient<TClient>;
  readonly functions: {
    invokeBackground(
      functionName: string,
      submitOptions?: SupaCloudTaskSubmitOptions,
    ): Promise<SupaCloudTaskReceipt<unknown>>;
  };
};

type SupaCloudClientWithApplication<
  TClient extends SupabaseClient,
  TApiClient extends ProcedureSource,
> =
  SupaCloudClientBase<TClient> & {
    readonly procedures: ProceduresOf<TApiClient>;
    readonly app: SupaCloudApplicationSurface<TApiClient>;
    queryAdapter(options: QueryAdapterOptions): QueryAdapter<TApiClient>;
    withApp<T extends ProcedureSource>(
      apiClient: T,
    ): SupaCloudClientWithApplication<TClient, T>;
  };

type SupaCloudClientUnbound<TClient extends SupabaseClient> =
  SupaCloudClientBase<TClient> & {
    readonly procedures: undefined;
    readonly app: undefined;
    queryAdapter(options: QueryAdapterOptions): ReturnType<typeof createQueryAdapter>;
    withApp<T extends ProcedureSource>(
      apiClient: T,
    ): SupaCloudClientWithApplication<TClient, T>;
  };

function openSupabaseChannel(
  supabase: SupabaseClient,
  topic: string,
  config?: RealtimeChannelConfig,
): SupaCloudRealtimeChannel {
  if (!config) return supabase.channel(topic) as unknown as SupaCloudRealtimeChannel;
  return supabase.channel(topic, {
    config: {
      ...(config.broadcast ? { broadcast: config.broadcast } : {}),
      ...(config.presence ? { presence: config.presence } : {}),
    },
  }) as unknown as SupaCloudRealtimeChannel;
}

function createApplicationSurface<TApiClient extends ProcedureSource>(
  apiClient: TApiClient,
): SupaCloudApplicationSurface<TApiClient> {
  return {
    procedures: createProcedureClient(apiClient),
    queryAdapter: (options: QueryAdapterOptions) => createQueryAdapter(apiClient, options),
  };
}

function extractSupabaseStorageConnection(supabase: unknown): {
  storageBaseUrl?: string;
  apikey?: string;
} {
  if (!supabase || typeof supabase !== "object") return {};
  const record = supabase as Record<string, unknown>;
  const storageBaseUrl =
    typeof record["supabaseUrl"] === "string" && record["supabaseUrl"].trim()
      ? record["supabaseUrl"].trim()
      : undefined;
  const apikey =
    typeof record["supabaseKey"] === "string" && record["supabaseKey"].trim()
      ? record["supabaseKey"].trim()
      : undefined;
  return { storageBaseUrl, apikey };
}

export function createSupaCloudClient<
  TClient extends SupabaseClient = SupabaseClient,
  TApiClient extends ProcedureSource = ProcedureSource,
>(
  options: SupaCloudClientOptions<TClient> & { apiClient: TApiClient },
): SupaCloudClientWithApplication<TClient, TApiClient>;
export function createSupaCloudClient<TClient extends SupabaseClient = SupabaseClient>(
  options: SupaCloudClientOptions<TClient> & { apiClient?: undefined },
): SupaCloudClientUnbound<TClient>;
export function createSupaCloudClient<TClient extends SupabaseClient = SupabaseClient>(
  options: SupaCloudClientOptions<TClient> & { apiClient?: ProcedureSource },
): unknown {
  const supabaseConn = extractSupabaseStorageConnection(options.supabase);
  const customTransport = options.transport ?? options.fetch;
  const normalized: NormalizedSupaCloudClientOptions<TClient> = {
    ...options,
    managementApiUrl: normalizeBaseUrl(options.managementApiUrl),
    storageBaseUrl: normalizeBaseUrl(
      options.storageBaseUrl ?? supabaseConn.storageBaseUrl ?? options.managementApiUrl,
    ),
    pollingIntervalMs: options.pollingIntervalMs ?? 3000,
    realtimeTransport: options.realtimeTransport ?? null,
    getAccessToken:
      options.getAccessToken ??
      (() => defaultAccessTokenResolver(options.supabase)),
    ...(customTransport ? { fetch: customTransport, transport: customTransport } : {}),
  };

  const tasks = new SupaCloudTasksClient(normalized);
  const oauthServer = new SupaCloudOAuthServerClient(normalized);
  const oauthClients = new SupaCloudOAuthClientsClient(normalized);
  const oidc = new SupaCloudFerrisKeyOidcClient({
    baseUrl: normalized.storageBaseUrl,
    realm: normalized.projectRef,
    apikey: supabaseConn.apikey,
    ...(options.oidcClientId ? { clientId: options.oidcClientId } : {}),
    ...(options.oidcRouteStyle ? { routeStyle: options.oidcRouteStyle } : {}),
    ...(customTransport ? { fetch: customTransport } : {}),
  });
  const queues = new SupaCloudQueuesClient(normalized);
  const notifications = new SupaCloudNotificationsClient(normalized);
  const ai = new SupaCloudAiClient(normalized);
  const documents = new SupaCloudDocumentsClient(normalized);
  const media = new SupaCloudMediaPipelineClient(normalized);
  const mediaClientOptions = {
    managementApiUrl: normalized.managementApiUrl,
    projectRef: normalized.projectRef,
    storageBaseUrl: normalized.storageBaseUrl,
    apikey: supabaseConn.apikey,
    getAccessToken: normalized.getAccessToken,
    ...(customTransport ? { transport: customTransport } : {}),
  };
  const images = new SupaCloudImagesClient(mediaClientOptions);
  const pdf = new SupaCloudPdfClient(mediaClientOptions);
  const video = new SupaCloudVideoClient(mediaClientOptions);
  const search = new SupaCloudSearchClient(normalized);
  const inboundWebhooks = new SupaCloudInboundWebhooksClient(normalized);
  const locks = new SupaCloudLocksClient(normalized);
  const flags = new SupaCloudFlagsClient(normalized);
  const tabular = new SupaCloudTabularClient(normalized);
  const content = new SupaCloudContentClient(normalized);
  const links = new SupaCloudLinksClient(normalized);
  const compliance = new SupaCloudComplianceClient(normalized);
  const metering = new SupaCloudMeteringClient(normalized);
  const browser = new SupaCloudBrowserClient(normalized);
  const audit = new SupaCloudAuditClient(normalized);
  const governance = new SupaCloudGovernanceClient(normalized);
  const sandbox = new SupaCloudSandboxClient(normalized);
  const connections = new SupaCloudConnectionsClient(normalized);
  const crdt = new SupaCloudCrdtClient(normalized);
  const mcp = new SupaCloudMcpClient(normalized);
  const sync = new SupaCloudSyncClient(normalized);
  const rtc = new SupaCloudRtcClient(normalized);
  const inboundEmail = new SupaCloudInboundEmailClient(normalized);
  const moderation = new SupaCloudModerationClient(normalized);
  const workflows = new SupaCloudWorkflowsClient(options.supabase);
  const commands = new SupaCloudCommandsClient(options.supabase);
  const artifacts = new SupaCloudArtifactsClient(options.supabase);
  const rateLimit = new SupaCloudRateLimitClient({
    managementApiUrl: normalized.managementApiUrl,
    projectRef: normalized.projectRef,
    getAccessToken: normalized.getAccessToken,
    ...(customTransport ? { transport: customTransport } : {}),
  });
  const captcha = new SupaCloudCaptchaClient({
    managementApiUrl: normalized.managementApiUrl,
    projectRef: normalized.projectRef,
    getAccessToken: normalized.getAccessToken,
    ...(customTransport ? { transport: customTransport } : {}),
  });
  const realtime = createRealtimeAdapter({
    transport: options.realtimeTransport ?? undefined,
    projectRef: normalized.projectRef,
  });

  const instance = {
    supabase: options.supabase,
    projectRef: normalized.projectRef,
    managementApiUrl: normalized.managementApiUrl,
    auth: {
      oauthServer,
      oauthClients,
      oidc,
    },
    tasks,
    workflows,
    commands,
    artifacts,
    queues,
    rateLimit,
    captcha,
    notifications,
    ai,
    documents,
    images,
    media,
    pdf,
    video,
    search,
    inboundWebhooks,
    locks,
    flags,
    tabular,
    content,
    links,
    compliance,
    metering,
    browser,
    audit,
    governance,
    sandbox,
    connections,
    crdt,
    mcp,
    sync,
    rtc,
    inboundEmail,
    moderation,
    realtime,
    channel: (topic: string, config?: RealtimeChannelConfig) =>
      options.realtimeTransport
        ? realtime.channel(topic, config)
        : openSupabaseChannel(options.supabase, topic, config),
    queue: (name: string) => new SupaCloudQueueClient(normalized, name),
    functions: {
      invokeBackground: (
        functionName: string,
        submitOptions?: SupaCloudTaskSubmitOptions,
      ) => tasks.submit(functionName, submitOptions),
    },
  };

  const withApp = <T extends ProcedureSource>(
    apiClient: T,
  ): SupaCloudClientWithApplication<TClient, T> => {
    const app = createApplicationSurface(apiClient);
    return {
      ...instance,
      app,
      procedures: app.procedures,
      queryAdapter: app.queryAdapter,
      withApp,
    };
  };

  const app = options.apiClient === undefined
    ? undefined
    : createApplicationSurface(options.apiClient);

  return {
    ...instance,
    app: app as SupaCloudApplicationSurface<ProcedureSource> | undefined,
    procedures: app === undefined ? undefined : app.procedures,
    queryAdapter: (adapterOptions: QueryAdapterOptions) => {
      if (app === undefined) throw new Error("No procedure client attached");
      return app.queryAdapter(adapterOptions);
    },
    withApp,
  } as SupaCloudClientUnbound<TClient> | SupaCloudClientWithApplication<TClient, ProcedureSource>;
}
