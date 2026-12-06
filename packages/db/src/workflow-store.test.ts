import { expect, test } from "bun:test";
import {
  WORKFLOW_CHECKPOINT_SQL,
  createPostgresJobBatchStore,
  createPostgresWorkflowCheckpointStore,
  type PersistedJobBatchSnapshotLike,
  type PersistedWorkflowStateLike,
  type PgWorkflowQueryExecutor,
} from "./workflow-store";

test("WORKFLOW_CHECKPOINT_SQL isolates workflow_checkpoints and job_batches from bootstrap tables", () => {
  expect(WORKFLOW_CHECKPOINT_SQL).toContain("supacloud_commands.workflow_checkpoints");
  expect(WORKFLOW_CHECKPOINT_SQL).toContain("supacloud_commands.job_batches");
  expect(WORKFLOW_CHECKPOINT_SQL).not.toContain("supacloud_commands.receipts");
  expect(WORKFLOW_CHECKPOINT_SQL).not.toContain("supacloud_workflows.runs");
});

test("createPostgresWorkflowCheckpointStore and createPostgresJobBatchStore roundtrip state via upsert", async () => {
  const wfMap = new Map<string, string>();
  const batchMap = new Map<string, string>();

  const db: PgWorkflowQueryExecutor = {
    async query(sql, params) {
      if (sql.includes("INSERT INTO supacloud_commands.workflow_checkpoints")) {
        wfMap.set(String(params?.[0]), String(params?.[3]));
        return [];
      }
      if (sql.includes("FROM supacloud_commands.workflow_checkpoints")) {
        const json = wfMap.get(String(params?.[0]));
        return json ? [{ state: json }] : [];
      }
      if (sql.includes("INSERT INTO supacloud_commands.job_batches")) {
        batchMap.set(String(params?.[0]), String(params?.[4]));
        return [];
      }
      if (sql.includes("FROM supacloud_commands.job_batches")) {
        const json = batchMap.get(String(params?.[0]));
        return { rows: json ? [{ snapshot: JSON.parse(json) }] : [] };
      }
      return [];
    },
  };

  const wfStore = createPostgresWorkflowCheckpointStore(db);
  expect(await wfStore.get("run-missing")).toBeNull();

  const wfState: PersistedWorkflowStateLike<{ orderId: string }> = {
    runId: "run-1",
    workflow: "order.checkout",
    input: { orderId: "ord-1" },
    status: "waiting_for_event",
    currentStepIndex: 1,
    waitingForEvent: "payment.captured",
    receivedEvents: {},
    steps: {
      reserve: {
        name: "reserve",
        idempotencyKey: "order.checkout:run-1:reserve",
        status: "completed",
        output: { reserved: true },
        updatedAt: "2026-12-06T00:00:00.000Z",
      },
    },
    completedOrder: ["reserve"],
    createdAt: "2026-12-06T00:00:00.000Z",
    updatedAt: "2026-12-06T00:00:01.000Z",
  };
  await wfStore.save(wfState);
  const loadedWf = await wfStore.get<{ orderId: string }>("run-1");
  expect(loadedWf).toEqual(wfState);

  const batchStore = createPostgresJobBatchStore(db);
  const batchSnap: PersistedJobBatchSnapshotLike = {
    batchId: "batch-1",
    queue: "emails",
    totalJobs: 2,
    succeededIds: ["j1"],
    failures: [],
    status: "running",
    settled: false,
    createdAt: "2026-12-06T00:00:00.000Z",
    updatedAt: "2026-12-06T00:00:02.000Z",
  };
  await batchStore.create(batchSnap);
  await batchStore.save({ ...batchSnap, succeededIds: ["j1", "j2"], status: "completed", settled: true });
  const loadedBatch = await batchStore.get("batch-1");
  expect(loadedBatch?.status).toBe("completed");
  expect(loadedBatch?.settled).toBe(true);
});
