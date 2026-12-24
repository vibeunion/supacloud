import type { EdgeWorker } from "@pgflow/edge-worker";
import type { AnyFlow, CompatibleFlow } from "@pgflow/dsl";
import type { SupabaseResources } from "@pgflow/dsl/supabase";
import { createLifecycle } from "./lifecycle.js";
import {
  createQueueHandler,
  type QueueBinding,
  type TaskHandler,
} from "./queue-handler.js";
import { normalizeJobPolicy } from "./job-policy.js";
import { adaptivePollInterval } from "./polling.js";
export * from "./scriptc.js";
export { workerExecutionFromEnvironment, workerShardFromEnvironment, executionQueueOptions, workerEnvelope } from "./execution-group.js";
export { createExecutionGroupWorker } from "./group-worker.js";
export type { ExecutionGroupDomain, WorkerHealth } from "./group-worker.js";
export { admitWorkerOperation, releaseWorkerOperation, requireDrainedWorkerGroup } from "./admission.js";
export { createQueueJobMetrics, type QueueJobMetrics } from "./telemetry.js";
export {
  adaptivePollInterval,
  createNativeAdaptivePoller,
  type AdaptivePollingOptions,
  type AdaptivePollInterval,
  type NativeAdaptivePoller,
  type NativeAdaptivePollerBinding,
  type NativeAdaptivePollerOptions,
} from "./polling.js";
export type { WorkerAdmission, WorkerTransaction } from "./admission.js";
export { measureWorkerApiLoad, acceptWorkerMixedLoad } from "./acceptance.js";
export type { WorkerLoadSpec, WorkerLoadMeasurement, WorkerAcceptancePorts } from "./acceptance.js";
export {
  WorkerTaskError,
  type TaskContext,
  type TaskHandler,
} from "./queue-handler.js";
export {
  normalizeJobPolicy,
  retryDelaySeconds,
  stableJobKey,
  validateJobKey,
  type JobPolicyInput,
  type JobRetryPolicy,
} from "./job-policy.js";
export { runTaskListOnce, type TaskListMessage, type TaskListOnceResult } from "./task-list-once.js";
export {
  createNativePgmqWakeup,
  createPgmqWakeup,
  pgmqWakeupChannel,
  type NativePgmqWakeupOptions,
  type PgmqWakeupTransport,
} from "./wakeup.js";
export {
  DEFAULT_WORKER_SUPERVISOR_UDS_PATH,
  NativeSupervisorHttpError,
  evaluateNativeApprovalSlaSweep,
  evaluateNativeBoundedAdmission,
  evaluateNativeNotificationOutcome,
  evaluateNativeOutboxOutcomes,
  evaluateNativePollInterval,
  nativeSupervisorFromEnvironment,
  normalizeAccounting,
  validateUnixSocketPath,
  planNativeNotificationBatches,
  planNativeOutboxBatch,
  releaseNativeBoundedAdmission,
  resolveNativeWakeupChannel,
  signalNativeWakeup,
  type AccountingRecord,
  type AccountingRequest,
  type NativeFetchFn,
  type NativeFetchRequestInit,
  type NativeNotificationBatch,
  type NativeNotificationBatchPlanRequest,
  type NativeNotificationBatchPlanResponse,
  type NativeNotificationCandidate,
  type NativeNotificationDisposition,
  type NativeNotificationOutcomeRequest,
  type NativeNotificationOutcomeResponse,
  type NativePollEvaluateRequest,
  type NativePollEvaluateResponse,
  type NativeSupervisorClientConfig,
  type NativeWakeupChannelResponse,
  type NativeWakeupSignalRequest,
  type NativeWakeupSignalResponse,
} from "./native.js";
export {
  AdmissionError,
  TaskSubmissionError,
  boundedQueueName,
  submitBoundedTask,
  submitBoundedTaskWithSupervisor,
  type AdmissionDecision,
  type SupervisorBoundedTaskBinding,
  type SupervisorBoundedTaskOperation,
  type SupervisorBoundedTaskResult,
} from "./bounded-admission.js";
export {
  backfillOccurrences,
  scheduledJobKey,
  type BackfillWindow,
} from "./schedule.js";
export {
  OUTBOX_RELAY_STATE_DDL,
  createMemoryOutboxRelayStore,
  createOutboxRelayEngine,
  createPostgresOutboxRelayStore,
  type ClaimedOutboxItem,
  type CreateOutboxRelayEngineOptions,
  type MemoryOutboxRelayStoreHandle,
  type OutboxCloudEventEnvelope,
  type OutboxDeliveryRecord,
  type OutboxDeliveryStatus,
  type OutboxEventDispatcher,
  type OutboxRelayEngine,
  type OutboxRelayPumpResult,
  type OutboxRelayStore,
  type OutboxSqlExecutor,
  type SupacloudOutboxEventRow,
} from "./outbox-relay.js";
export {
  createApprovalSlaSweeper,
  type ActiveApprovalInstanceRecord,
  type ApprovalSlaEscalationAction,
  type ApprovalSlaSweepResult,
  type ApprovalSlaSweeper,
  type ApprovalStateSlaPolicy,
  type CreateApprovalSlaSweeperOptions,
  type WorkerApprovalWorkflowDefinition,
} from "./approval-sla.js";

export interface ProcessWorkerOptions {
  readonly projectRef: string;
  /** Explicit project database, never a platform administrator connection. */
  connectionString: string;
  concurrency?: number;
  maxPgConnections?: number;
  polling?: import("./polling.js").AdaptivePollingOptions;
  /** One in-flight message per worker instance; not a distributed queue lock. */
  serial?: boolean;
  /** Allow existing project-scoped queue/flow identifiers without the scw_ prefix. */
  allowCustomPrefix?: boolean;
  /** Environment source used for startup validation; defaults to process.env. */
  environment?: Readonly<Record<string, string | undefined>>;
}
export interface QueueWorkerOptions extends ProcessWorkerOptions, QueueBinding {
  visibilityTimeoutSeconds?: number;
  /** @deprecated Configure `policy.maxRetries` instead; `retryLimit` is a legacy flat alias. */
  retryLimit?: number;
  /** One in-flight message per worker instance; not a distributed queue lock. */
  serial?: boolean;
  /** Lifecycle supervision only. The upstream engine remains the sole scheduler. */
  supervise?: (run: (signal: AbortSignal) => Promise<void>, signal: AbortSignal, enqueuedAt: number | null) => Promise<void>;
}
function validWorkerIdentifier(name: string, allowCustomPrefix = false): boolean {
  return allowCustomPrefix
    ? /^[a-z][a-z0-9_]{1,62}$/.test(name)
    : /^scw_[a-z0-9_]{1,40}$/.test(name);
}
let processClaimed = false;
function integer(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < min || result > max)
    throw new Error("WORKER_CONFIG_INVALID");
  return result;
}
function config(options: ProcessWorkerOptions) {
  if (!/^[a-z0-9][a-z0-9-]{0,99}$/.test(options.projectRef))
    throw new Error("WORKER_PROJECT_INVALID");
  let url: URL;
  try {
    url = new URL(options.connectionString);
  } catch {
    throw new Error("WORKER_CONNECTION_INVALID");
  }
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !url.hostname ||
    !url.username ||
    url.pathname.length < 2
  )
    throw new Error("WORKER_CONNECTION_INVALID");
  if (options.serial !== undefined && typeof options.serial !== "boolean") throw new Error("WORKER_SERIAL_CONFIG_INVALID");
  const maxConcurrent = integer(options.concurrency, options.serial === true ? 1 : 4, 1, 32);
  if (options.serial && maxConcurrent !== 1) throw new Error("WORKER_SERIAL_CONFIG_INVALID");
  return Object.freeze({
    connectionString: options.connectionString,
    maxConcurrent,
    batchSize: maxConcurrent,
    maxPgConnections: integer(options.maxPgConnections, 4, 1, 16),
    maxPollSeconds: 2,
    pollIntervalMs: 200,
  });
}
function preflight(
  projectRef: string,
  environment: Readonly<Record<string, string | undefined>> = process.env,
): void {
  if (
    typeof process === "undefined" ||
    "EdgeRuntime" in globalThis
  ) {
    throw new Error("WORKER_REQUIRES_DEDICATED_PROCESS");
  }
  if (
    process.env["SUPACLOUD_PROJECT_REF"] !== projectRef ||
    environment["SUPACLOUD_PROJECT_REF"] !== projectRef ||
    !environment["SUPABASE_URL"] ||
    !environment["SUPABASE_SERVICE_ROLE_KEY"] ||
    environment["SUPABASE_URL"] !== process.env["SUPABASE_URL"] ||
    environment["SUPABASE_SERVICE_ROLE_KEY"] !== process.env["SUPABASE_SERVICE_ROLE_KEY"]
  ) {
    throw new Error("WORKER_PROJECT_ENV_REQUIRED");
  }
  if (processClaimed) throw new Error("WORKER_PROCESS_ALREADY_CLAIMED");
  processClaimed = true;
}

/**
 * One process per project/queue. No import-time connection or browser SDK dependency.
 * pgflow owns polling, retries and archive operations; this package owns the business boundary.
 */
export function createPgflowQueueWorker<T>(
  options: QueueWorkerOptions,
  handler: TaskHandler<T>,
) {
  if (
    !validWorkerIdentifier(options.queueName, options.allowCustomPrefix === true) ||
    !/^[a-z][a-z0-9_.-]{0,99}$/.test(options.taskKey)
  )
    throw new Error("WORKER_QUEUE_INVALID");
  if (
    ![handler.decode, handler.authorize, handler.execute].every(
      (value) => typeof value === "function",
    )
  ) {
    throw new Error("WORKER_HANDLER_INVALID");
  }
  const configuredPolicy = normalizeJobPolicy(options.policy);
  const legacyRetries = options.retryLimit === undefined ? undefined : integer(options.retryLimit, 5, 0, 10);
  if (legacyRetries !== undefined && options.policy?.maxRetries !== undefined && legacyRetries !== configuredPolicy.maxRetries) {
    throw new Error("WORKER_RETRY_POLICY_INVALID");
  }
  const policy = normalizeJobPolicy({ ...configuredPolicy, maxRetries: legacyRetries ?? configuredPolicy.maxRetries });
  const projectRef = options.projectRef;
  const queueConfig: NonNullable<
    Parameters<typeof EdgeWorker.startQueueWorker>[1]
  > = {
    ...config(options),
    queueName: options.queueName,
    visibilityTimeout: integer(options.visibilityTimeoutSeconds, 300, 15, 3600),
    maxConcurrent: options.serial ? 1 : integer(options.concurrency, 4, 1, 32),
    batchSize: options.serial ? 1 : integer(options.concurrency, 4, 1, 32),
    pollIntervalMs: adaptivePollInterval(options.polling),
    retry: {
      strategy: "exponential",
      limit: policy.maxRetries,
      baseDelay: policy.baseDelaySeconds,
      maxDelay: policy.maxDelaySeconds,
    },
  };
  const execute = createQueueHandler(options, handler);
  const supervised: typeof execute = options.supervise
    ? (payload, context) => options.supervise!(
      async signal => { await execute(payload, { ...context, shutdownSignal: signal }); }, context.shutdownSignal,
      Number.isFinite(Date.parse(context.rawMessage.enqueued_at)) ? Date.parse(context.rawMessage.enqueued_at) : null)
    : execute;
  return createLifecycle(async () => {
    preflight(projectRef, options.environment);
    const { EdgeWorker } = await import("@pgflow/edge-worker");
    return EdgeWorker.startQueueWorker(supervised, queueConfig);
  });
}

/**
 * Native pgflow DSL, not a translated SupaCloud linear workflow.
 * Flow handlers remain trusted server code and must implement validation/authorization/redaction.
 */
export function createPgflowWorker<TFlow extends AnyFlow>(
  flow: CompatibleFlow<TFlow, SupabaseResources>,
  options: ProcessWorkerOptions,
) {
  const flowConfig = { ...config(options), pollIntervalMs: adaptivePollInterval(options.polling) };
  const projectRef = options.projectRef;
  if (!validWorkerIdentifier(flow.slug, options.allowCustomPrefix === true))
    throw new Error("WORKER_FLOW_INVALID");
  return createLifecycle(async () => {
    preflight(projectRef, options.environment);
    const { EdgeWorker } = await import("@pgflow/edge-worker");
    return EdgeWorker.startFlowWorker(flow, flowConfig);
  });
}
