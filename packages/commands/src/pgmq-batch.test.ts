import { expect, test } from "bun:test";
import {
  PgmqOverlapLockError,
  createPgmqJobBatchCoordinator,
  deriveAdvisoryLockKeyPair,
  withPgmqWithoutOverlapping,
} from "./pgmq-batch";
import type { PgmqTransactionLike } from "./pgmq";

test("withPgmqWithoutOverlapping derives deterministic keys, skips when locked, or throws on demand", async () => {
  const [k1, k2] = deriveAdvisoryLockKeyPair("sync-billing:org_1");
  expect(deriveAdvisoryLockKeyPair("sync-billing:org_1")).toEqual([k1, k2]);

  const queries: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
  let lockAvailable = true;
  const mockTx: PgmqTransactionLike = {
    async query(sql, params) {
      queries.push({ sql, params });
      if (sql.includes("pg_try_advisory_")) {
        return [{ acquired: lockAvailable }];
      }
      return [{ unlocked: true }];
    },
  };

  const ok = await withPgmqWithoutOverlapping(mockTx, { lockKey: "sync-billing:org_1", mode: "session" }, async () => "done");
  expect(ok).toEqual({ acquired: true, skipped: false, value: "done" });
  expect(queries.some((q) => q.sql.includes("pg_advisory_unlock"))).toBe(true);

  lockAvailable = false;
  const skipped = await withPgmqWithoutOverlapping(mockTx, { lockKey: "sync-billing:org_1" }, async () => "never");
  expect(skipped).toEqual({ acquired: false, skipped: true });

  await expect(
    withPgmqWithoutOverlapping(mockTx, { lockKey: "sync-billing:org_1", skipIfLocked: false }, async () => "never"),
  ).rejects.toThrow(PgmqOverlapLockError);
});

test("createPgmqJobBatchCoordinator dispatches atomic PGMQ jobs and fires onThen/onCatch/onFinally on settlement", async () => {
  const events: string[] = [];
  const coordinator = createPgmqJobBatchCoordinator({
    callbacks: {
      onThen: (snap) => {
        events.push(`then:${snap.batchId}`);
      },
      onCatch: (snap) => {
        events.push(`catch:${snap.batchId}:${snap.failures.length}`);
      },
      onFinally: (snap) => {
        events.push(`finally:${snap.batchId}:${snap.status}`);
      },
    },
  });

  let seq = 0;
  const tx: PgmqTransactionLike = {
    async query(sql) {
      if (sql.includes("pgmq.send")) {
        seq += 1;
        return [{ msg_id: String(seq) }];
      }
      return [];
    },
  };

  const b1 = await coordinator.createBatch(tx, {
    batchId: "batch-ok",
    queue: "emails",
    jobs: [
      { id: "j1", payload: { to: "a@x.com" } },
      { id: "j2", payload: { to: "b@x.com" } },
    ],
  });
  expect(b1.totalJobs).toBe(2);
  expect(b1.receipts.map((r) => r.messageId)).toEqual(["1", "2"]);

  await coordinator.recordJobSuccess("batch-ok", "j1");
  // Duplicate completion is idempotent
  await coordinator.recordJobSuccess("batch-ok", "j1");
  const done1 = await coordinator.recordJobSuccess("batch-ok", "j2");
  expect(done1?.status).toBe("completed");
  expect(events).toEqual(["then:batch-ok", "finally:batch-ok:completed"]);

  const b2 = await coordinator.createBatch(tx, {
    batchId: "batch-fail",
    queue: "emails",
    jobs: [
      { id: "j1", payload: { to: "c@x.com" } },
      { id: "j2", payload: { to: "d@x.com" } },
    ],
  });
  expect(b2.totalJobs).toBe(2);
  await coordinator.recordJobSuccess("batch-fail", "j1");
  const done2 = await coordinator.recordJobFailure("batch-fail", "j2", "smtp timeout");
  expect(done2?.status).toBe("completed_with_failures");
  expect(events.slice(2)).toEqual(["catch:batch-fail:1", "finally:batch-fail:completed_with_failures"]);
});
