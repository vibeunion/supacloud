/**
 * Application-owned PostgreSQL persistence stores for multi-step Durable
 * Workflows (`supacloud_commands.workflow_checkpoints`) and atomic PGMQ
 * Job Batches (`supacloud_commands.job_batches`).
 *
 * Strictly separate from tenant bootstrap `supacloud_commands.receipts` /
 * `supacloud_workflows.runs`.
 */
export const WORKFLOW_CHECKPOINT_SQL = `CREATE SCHEMA IF NOT EXISTS supacloud_commands;
REVOKE ALL ON SCHEMA supacloud_commands FROM PUBLIC;
CREATE TABLE IF NOT EXISTS supacloud_commands.workflow_checkpoints (
  run_id text PRIMARY KEY,
  workflow text NOT NULL,
  status text NOT NULL,
  state jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS workflow_checkpoints_status_idx
  ON supacloud_commands.workflow_checkpoints (status, updated_at DESC);
CREATE TABLE IF NOT EXISTS supacloud_commands.job_batches (
  batch_id text PRIMARY KEY,
  queue text NOT NULL,
  status text NOT NULL,
  settled boolean NOT NULL DEFAULT false,
  snapshot jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS job_batches_status_idx
  ON supacloud_commands.job_batches (settled, updated_at DESC);
REVOKE ALL ON supacloud_commands.workflow_checkpoints, supacloud_commands.job_batches FROM PUBLIC;
`;

export interface PgWorkflowQueryExecutor {
  query(sql: string, parameters?: readonly unknown[]): Promise<unknown>;
}

export interface PersistedWorkflowStateLike<TInput = unknown> {
  readonly runId: string;
  readonly workflow: string;
  readonly input: TInput;
  readonly status:
    | "running"
    | "waiting_for_event"
    | "completed"
    | "compensated"
    | "compensation_failed"
    | "failed";
  readonly currentStepIndex: number;
  readonly waitingForEvent?: string;
  readonly receivedEvents: Record<string, unknown>;
  readonly steps: Record<string, {
    readonly name: string;
    readonly idempotencyKey: string;
    readonly status: "completed" | "failed" | "compensated" | "compensation_failed";
    readonly output?: unknown;
    readonly error?: string;
    readonly updatedAt: string;
  }>;
  readonly completedOrder: string[];
  readonly error?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PersistedJobBatchSnapshotLike {
  readonly batchId: string;
  readonly queue: string;
  readonly totalJobs: number;
  readonly succeededIds: string[];
  readonly failures: Array<{ readonly jobId: string; readonly error: string }>;
  readonly status: "running" | "completed" | "completed_with_failures";
  readonly settled: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

function extractFirstRow(result: unknown): Record<string, unknown> | null {
  const list = Array.isArray(result)
    ? result
    : result && typeof result === "object" && "rows" in result && Array.isArray(result.rows)
      ? result.rows
      : [];
  const first = list[0];
  return first && typeof first === "object" && !Array.isArray(first)
    ? (first as Record<string, unknown>)
    : null;
}

function decodeJsonColumn<T>(value: unknown): T | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    return JSON.parse(value) as T;
  }
  if (typeof value === "object") {
    return structuredClone(value) as T;
  }
  return null;
}

/**
 * Durable PostgreSQL `WorkflowCheckpointStore` backed by
 * `supacloud_commands.workflow_checkpoints`.
 */
export function createPostgresWorkflowCheckpointStore(db: PgWorkflowQueryExecutor) {
  return {
    async get<TInput = unknown>(runId: string): Promise<PersistedWorkflowStateLike<TInput> | null> {
      const res = await db.query(
        "SELECT state FROM supacloud_commands.workflow_checkpoints WHERE run_id = $1 LIMIT 1",
        [runId],
      );
      const row = extractFirstRow(res);
      if (!row) return null;
      return decodeJsonColumn<PersistedWorkflowStateLike<TInput>>(row["state"]);
    },

    async save<TInput = unknown>(state: PersistedWorkflowStateLike<TInput>): Promise<void> {
      await db.query(
        `INSERT INTO supacloud_commands.workflow_checkpoints (run_id, workflow, status, state, created_at, updated_at)
         VALUES ($1, $2, $3, $4::jsonb, $5::timestamptz, $6::timestamptz)
         ON CONFLICT (run_id) DO UPDATE SET
           status = EXCLUDED.status,
           state = EXCLUDED.state,
           updated_at = EXCLUDED.updated_at`,
        [
          state.runId,
          state.workflow,
          state.status,
          JSON.stringify(state),
          state.createdAt,
          state.updatedAt,
        ],
      );
    },
  };
}

/**
 * Durable PostgreSQL `JobBatchStore` backed by `supacloud_commands.job_batches`.
 */
export function createPostgresJobBatchStore(db: PgWorkflowQueryExecutor) {
  const upsert = async (snapshot: PersistedJobBatchSnapshotLike): Promise<void> => {
    await db.query(
      `INSERT INTO supacloud_commands.job_batches (batch_id, queue, status, settled, snapshot, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6::timestamptz, $7::timestamptz)
       ON CONFLICT (batch_id) DO UPDATE SET
         status = EXCLUDED.status,
         settled = EXCLUDED.settled,
         snapshot = EXCLUDED.snapshot,
         updated_at = EXCLUDED.updated_at`,
      [
        snapshot.batchId,
        snapshot.queue,
        snapshot.status,
        snapshot.settled,
        JSON.stringify(snapshot),
        snapshot.createdAt,
        snapshot.updatedAt,
      ],
    );
  };

  return {
    async create(snapshot: PersistedJobBatchSnapshotLike): Promise<void> {
      await upsert(snapshot);
    },

    async get(batchId: string): Promise<PersistedJobBatchSnapshotLike | null> {
      const res = await db.query(
        "SELECT snapshot FROM supacloud_commands.job_batches WHERE batch_id = $1 LIMIT 1",
        [batchId],
      );
      const row = extractFirstRow(res);
      if (!row) return null;
      return decodeJsonColumn<PersistedJobBatchSnapshotLike>(row["snapshot"]);
    },

    async save(snapshot: PersistedJobBatchSnapshotLike): Promise<void> {
      await upsert(snapshot);
    },
  };
}
