import { enqueuePgmqInTransaction, type PgmqEnqueueReceipt, type PgmqTransactionLike } from "./pgmq";

export class PgmqOverlapLockError extends Error {
  readonly code = "PGMQ_OVERLAP_LOCKED" as const;

  constructor(lockKey: string) {
    super(`Could not acquire PGMQ WithoutOverlapping advisory lock for "${lockKey}"`);
    this.name = "PgmqOverlapLockError";
  }
}

function fnv1aInt32(bytes: Uint8Array, seed: number): number {
  let h = seed >>> 0;
  for (let i = 0; i < bytes.length; i += 1) {
    h ^= bytes[i]!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h | 0;
}

/**
 * Maps an arbitrary logical lock key into a deterministic signed 32-bit integer
 * pair compatible with PostgreSQL `pg_try_advisory_xact_lock(int4, int4)`.
 */
export function deriveAdvisoryLockKeyPair(lockKey: string): readonly [number, number] {
  if (!lockKey.trim()) {
    throw new TypeError("deriveAdvisoryLockKeyPair: lockKey must be a non-empty string");
  }
  const bytes = new TextEncoder().encode(lockKey);
  return [fnv1aInt32(bytes, 0x811c9dc5), fnv1aInt32(bytes, 0x9e3779b1)];
}

function readFirstAcquiredFlag(result: unknown): boolean {
  const row = Array.isArray(result)
    ? result[0]
    : result && typeof result === "object" && "rows" in result && Array.isArray(result.rows)
      ? result.rows[0]
      : undefined;
  return Boolean(row && typeof row === "object" && "acquired" in row && row.acquired === true);
}

export type WithoutOverlappingResult<T> =
  | { readonly acquired: true; readonly skipped: false; readonly value: T }
  | { readonly acquired: false; readonly skipped: true };

/**
 * Laravel-style `WithoutOverlapping` mutex using PostgreSQL transaction-scoped
 * or session-scoped advisory locks inside an active DB connection/transaction.
 */
export async function withPgmqWithoutOverlapping<T>(
  txOrSession: PgmqTransactionLike,
  options: {
    readonly lockKey: string;
    readonly mode?: "transaction" | "session";
    readonly skipIfLocked?: boolean;
  },
  work: () => Promise<T>,
): Promise<WithoutOverlappingResult<T>> {
  const mode = options.mode ?? "transaction";
  const skipIfLocked = options.skipIfLocked !== false;
  const [k1, k2] = deriveAdvisoryLockKeyPair(options.lockKey);

  const trySql =
    mode === "transaction"
      ? "SELECT pg_try_advisory_xact_lock($1, $2) AS acquired"
      : "SELECT pg_try_advisory_lock($1, $2) AS acquired";
  const acquired = readFirstAcquiredFlag(await txOrSession.query(trySql, [k1, k2]));

  if (!acquired) {
    if (skipIfLocked) {
      return { acquired: false, skipped: true };
    }
    throw new PgmqOverlapLockError(options.lockKey);
  }

  try {
    const value = await work();
    return { acquired: true, skipped: false, value };
  } finally {
    if (mode === "session") {
      await txOrSession.query("SELECT pg_advisory_unlock($1, $2)", [k1, k2]).catch(() => {});
    }
  }
}

export interface PgmqBatchJobInput<Payload = unknown> {
  readonly id: string;
  readonly payload: Payload;
  readonly delaySeconds?: number;
}

export type JobBatchStatus = "running" | "completed" | "completed_with_failures";

export interface JobBatchFailure {
  readonly jobId: string;
  readonly error: string;
}

export interface JobBatchSnapshot {
  readonly batchId: string;
  readonly queue: string;
  readonly totalJobs: number;
  readonly succeededIds: string[];
  readonly failures: JobBatchFailure[];
  readonly status: JobBatchStatus;
  readonly settled: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface JobBatchStore {
  create(snapshot: JobBatchSnapshot): Promise<void>;
  get(batchId: string): Promise<JobBatchSnapshot | null>;
  save(snapshot: JobBatchSnapshot): Promise<void>;
}

export function createInMemoryJobBatchStore(): JobBatchStore {
  const map = new Map<string, JobBatchSnapshot>();
  return {
    async create(snapshot) {
      map.set(snapshot.batchId, structuredClone(snapshot));
    },
    async get(batchId) {
      const found = map.get(batchId);
      return found ? structuredClone(found) : null;
    },
    async save(snapshot) {
      map.set(snapshot.batchId, structuredClone(snapshot));
    },
  };
}

export interface JobBatchCallbacks {
  readonly onThen?: (snapshot: JobBatchSnapshot) => void | Promise<void>;
  readonly onCatch?: (snapshot: JobBatchSnapshot) => void | Promise<void>;
  readonly onFinally?: (snapshot: JobBatchSnapshot) => void | Promise<void>;
}

export interface JobBatchCoordinator {
  createBatch<Payload>(
    tx: PgmqTransactionLike,
    options: {
      readonly batchId: string;
      readonly queue: string;
      readonly jobs: readonly PgmqBatchJobInput<Payload>[];
      readonly traceparent?: string;
    },
  ): Promise<{
    readonly batchId: string;
    readonly totalJobs: number;
    readonly receipts: readonly PgmqEnqueueReceipt[];
    readonly snapshot: JobBatchSnapshot;
  }>;
  recordJobSuccess(batchId: string, jobId: string): Promise<JobBatchSnapshot | null>;
  recordJobFailure(batchId: string, jobId: string, error: string): Promise<JobBatchSnapshot | null>;
  getBatch(batchId: string): Promise<JobBatchSnapshot | null>;
}

/**
 * Creates a Laravel Horizon-style `Job Batch` coordinator backed by atomic
 * in-transaction PGMQ dispatch (`enqueuePgmqInTransaction`) and idempotent completion tracking.
 */
export function createPgmqJobBatchCoordinator(options?: {
  readonly store?: JobBatchStore;
  readonly callbacks?: JobBatchCallbacks;
}): JobBatchCoordinator {
  const store = options?.store ?? createInMemoryJobBatchStore();
  const callbacks = options?.callbacks;

  async function settleIfComplete(snap: JobBatchSnapshot): Promise<JobBatchSnapshot> {
    if (snap.settled) return snap;
    const doneCount = snap.succeededIds.length + snap.failures.length;
    if (doneCount < snap.totalJobs) return snap;

    const finalSnap: JobBatchSnapshot = {
      ...snap,
      settled: true,
      status: snap.failures.length > 0 ? "completed_with_failures" : "completed",
      updatedAt: new Date().toISOString(),
    };
    await store.save(finalSnap);

    if (finalSnap.status === "completed") {
      await callbacks?.onThen?.(finalSnap);
    } else {
      await callbacks?.onCatch?.(finalSnap);
    }
    await callbacks?.onFinally?.(finalSnap);
    return finalSnap;
  }

  return {
    async createBatch(tx, input) {
      if (!input.batchId.trim()) {
        throw new TypeError("createBatch: batchId must be non-empty");
      }
      if (input.jobs.length === 0) {
        throw new TypeError("createBatch: jobs must contain at least one job");
      }

      const receipts: PgmqEnqueueReceipt[] = [];
      const total = input.jobs.length;
      for (let idx = 0; idx < total; idx += 1) {
        const job = input.jobs[idx]!;
        const receipt = await enqueuePgmqInTransaction(tx, {
          queue: input.queue,
          payload: job.payload,
          ...(job.delaySeconds !== undefined ? { delaySeconds: job.delaySeconds } : {}),
          ...(input.traceparent !== undefined ? { traceparent: input.traceparent } : {}),
          headers: {
            "x-supacloud-batch-id": input.batchId,
            "x-supacloud-batch-job-id": job.id,
            "x-supacloud-batch-index": String(idx),
            "x-supacloud-batch-total": String(total),
          },
        });
        receipts.push(receipt);
      }

      const now = new Date().toISOString();
      const snapshot: JobBatchSnapshot = {
        batchId: input.batchId,
        queue: input.queue,
        totalJobs: total,
        succeededIds: [],
        failures: [],
        status: "running",
        settled: false,
        createdAt: now,
        updatedAt: now,
      };
      await store.create(snapshot);
      return {
        batchId: input.batchId,
        totalJobs: total,
        receipts,
        snapshot,
      };
    },

    async recordJobSuccess(batchId, jobId) {
      const current = await store.get(batchId);
      if (!current || current.settled) return current;
      if (current.succeededIds.includes(jobId) || current.failures.some((f) => f.jobId === jobId)) {
        return current;
      }
      const next: JobBatchSnapshot = {
        ...current,
        succeededIds: [...current.succeededIds, jobId],
        updatedAt: new Date().toISOString(),
      };
      await store.save(next);
      return settleIfComplete(next);
    },

    async recordJobFailure(batchId, jobId, error) {
      const current = await store.get(batchId);
      if (!current || current.settled) return current;
      if (current.succeededIds.includes(jobId) || current.failures.some((f) => f.jobId === jobId)) {
        return current;
      }
      const next: JobBatchSnapshot = {
        ...current,
        failures: [...current.failures, { jobId, error }],
        updatedAt: new Date().toISOString(),
      };
      await store.save(next);
      return settleIfComplete(next);
    },

    getBatch(batchId) {
      return store.get(batchId);
    },
  };
}
