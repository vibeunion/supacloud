import { createHash } from "node:crypto";
import type { SQL, TransactionSQL } from "bun";
import { workerShardForKey, workerShardQueue } from "@supacloud/delivery/worker-execution";
import {
  evaluateNativeBoundedAdmission,
  NativeSupervisorHttpError,
  releaseNativeBoundedAdmission,
  type NativeSupervisorClientConfig,
} from "./native.js";

export type AdmissionDecision<T> =
  | { replay: true; value: T }
  | { replay: false; value: T; idempotencyKey: string; input: unknown };

export class AdmissionError extends Error {
  readonly retryAfterSeconds = 1;
  constructor(readonly code: string) {
    super(code);
  }
}

/** Explicit public domain rejection; never wrap a driver message in this type. */
export class TaskSubmissionError extends Error {
  constructor(readonly code: string) {
    super(code);
    if (!/^[A-Z][A-Z0-9_]{0,99}$/.test(code)) {
      throw new Error("WORKER_SUBMISSION_CODE_INVALID");
    }
    this.name = "TaskSubmissionError";
  }
}

/** Resolve the physical PGMQ queue while keeping callers on the logical name. */
export function boundedQueueName(
  queueName: string,
  shardCount: number,
  orderingKey: string,
): string {
  const shard = workerShardForKey({ shardCount }, orderingKey);
  return workerShardQueue({ queue: queueName, shardCount }, shard);
}

const admissionCodes = new Set([
  "WORKER_ADMISSION_INVALID",
  "WORKER_ADMISSION_NOT_CONFIGURED",
  "WORKER_PAYLOAD_TOO_LARGE",
  "WORKER_QUEUE_FULL",
  "WORKER_PROJECT_FULL",
  "WORKER_RATE_LIMITED",
  "WORKER_QUEUE_OWNERSHIP",
  "WORKER_PROJECT_MISMATCH",
  "WORKER_QUEUE_NOT_FOUND",
]);

function toAdmissionError(error: unknown): AdmissionError {
  if (error instanceof AdmissionError) return error;
  if (error instanceof NativeSupervisorHttpError && admissionCodes.has(error.code)) {
    return new AdmissionError(error.code);
  }
  if (error instanceof Error && admissionCodes.has(error.message)) {
    return new AdmissionError(error.message);
  }
  return new AdmissionError("WORKER_ADMISSION_FAILED");
}

/** Use only this transaction; throw TaskSubmissionError for a public domain rejection. */
export async function submitBoundedTask<T>(
  sql: SQL,
  binding: { projectRef: string; queueName: string; taskKey: string },
  prepare: (transaction: TransactionSQL) => Promise<AdmissionDecision<T>>,
): Promise<{ value: T; messageId: string | null; replay: boolean }> {
  try {
    return await sql.begin("isolation level read committed", async (tx) => {
      await tx`SET LOCAL lock_timeout = '2s'`;
      await tx`SET LOCAL statement_timeout = '5s'`;
      const decision = await prepare(tx);
      if (decision.replay) return { value: decision.value, messageId: null, replay: true };
      const input = JSON.stringify(decision.input);
      if (input === undefined || Buffer.byteLength(input) > 65536) {
        throw new AdmissionError("WORKER_PAYLOAD_TOO_LARGE");
      }
      const [row] = await tx<{ id: string }[]>`
        SELECT supacloud_worker.enqueue_bounded(${binding.projectRef},${binding.queueName},
          ${binding.taskKey},${decision.idempotencyKey},${input}::text::jsonb) AS id`;
      if (!row || !/^[1-9][0-9]*$/.test(row.id)) {
        throw new AdmissionError("WORKER_ADMISSION_FAILED");
      }
      return { value: decision.value, messageId: row.id, replay: false };
    });
  } catch (error) {
    if (error instanceof TaskSubmissionError) throw error;
    // Do not echo SQL, connection strings or driver diagnostics through the business API.
    throw toAdmissionError(error);
  }
}

export interface SupervisorBoundedTaskBinding {
  readonly projectRef: string;
  readonly group: string;
  readonly queueName: string;
  readonly taskKey: string;
  readonly shardCount?: number;
  readonly orderingKey?: string;
  readonly maxGroupInflight?: number;
  readonly maxProjectInflight?: number;
}

export interface SupervisorBoundedTaskOperation {
  readonly operationId: string;
  readonly fingerprint?: string;
  readonly fingerprintMaterial?: string;
  readonly estimatedPayloadBytes?: number;
}

export interface SupervisorBoundedTaskResult<T> {
  readonly value: T;
  readonly messageId: string | null;
  readonly replay: boolean;
  readonly shard: number;
  readonly physicalQueue: string;
}

function resolveAdmissionFingerprint(
  taskKey: string,
  operation: SupervisorBoundedTaskOperation,
): string {
  if (operation.fingerprint !== undefined) {
    return operation.fingerprint;
  }
  const material = `${taskKey}:${operation.operationId}:${operation.fingerprintMaterial ?? ""}`;
  return createHash("sha256").update(material).digest("hex");
}

/**
 * Pre-admits and shard-routes a bounded task through `supacloud-worker-supervisor`
 * (`/v1/admission/evaluate`) before opening a PostgreSQL transaction, shedding
 * noisy-neighbor or oversized traffic in memory and releasing slots if DB enqueue fails.
 */
export async function submitBoundedTaskWithSupervisor<T>(
  sql: SQL,
  binding: SupervisorBoundedTaskBinding,
  supervisor: NativeSupervisorClientConfig,
  operation: SupervisorBoundedTaskOperation,
  prepare: (transaction: TransactionSQL) => Promise<AdmissionDecision<T>>,
): Promise<SupervisorBoundedTaskResult<T>> {
  const fingerprint = resolveAdmissionFingerprint(binding.taskKey, operation);
  let gate;
  try {
    gate = await evaluateNativeBoundedAdmission(supervisor, {
      projectRef: binding.projectRef,
      group: binding.group,
      queueName: binding.queueName,
      shardCount: binding.shardCount ?? 1,
      operationId: operation.operationId,
      fingerprint,
      payloadBytes: operation.estimatedPayloadBytes ?? 0,
      ...(binding.orderingKey !== undefined ? { orderingKey: binding.orderingKey } : {}),
      ...(binding.maxGroupInflight !== undefined
        ? { maxGroupInflight: binding.maxGroupInflight }
        : {}),
      ...(binding.maxProjectInflight !== undefined
        ? { maxProjectInflight: binding.maxProjectInflight }
        : {}),
    });
  } catch (error) {
    throw toAdmissionError(error);
  }

  let acquiredNewSlot = !gate.replay;
  try {
    const dbResult = await submitBoundedTask(
      sql,
      {
        projectRef: binding.projectRef,
        queueName: gate.physicalQueue,
        taskKey: binding.taskKey,
      },
      prepare,
    );
    if (dbResult.replay && acquiredNewSlot) {
      acquiredNewSlot = false;
      await releaseNativeBoundedAdmission(supervisor, {
        projectRef: binding.projectRef,
        group: binding.group,
        operationId: operation.operationId,
        terminalState: "succeeded",
      }).catch(() => undefined);
    }
    return {
      value: dbResult.value,
      messageId: dbResult.messageId,
      replay: dbResult.replay || gate.replay,
      shard: gate.shard,
      physicalQueue: gate.physicalQueue,
    };
  } catch (error) {
    if (acquiredNewSlot) {
      await releaseNativeBoundedAdmission(supervisor, {
        projectRef: binding.projectRef,
        group: binding.group,
        operationId: operation.operationId,
        terminalState: "failed",
      }).catch(() => undefined);
    }
    throw error;
  }
}
