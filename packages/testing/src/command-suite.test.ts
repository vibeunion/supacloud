import { expect, test } from "bun:test";
import type { SqlExecutor } from "./db";
import {
  runDurableCommandContractSuite,
  type DurableCommandInvocation,
  type DurableCommandRunner,
} from "./command-suite";

test("runDurableCommandContractSuite validates replay, conflict, concurrency, and rollback atomicity", async () => {
  type Input = { amount: number; shouldFail?: boolean };
  type Result = { orderId: string; amount: number };

  const receipts = new Map<string, { fingerprint: string; result: Result }>();
  const auditRows = new Map<string, { event: string }>();
  const inflight = new Map<string, Promise<Result>>();
  const persistedOrders: Array<{ id: string; amount: number }> = [];
  let handlerExecutions = 0;

  const keyFor = (inv: DurableCommandInvocation<Input>) =>
    `${inv.tenantId}:${inv.actorId}:${inv.command}:${inv.operationKey}`;

  const runner: DurableCommandRunner<Input, Result> = {
    async execute(inv) {
      const key = keyFor(inv);
      const fingerprint = JSON.stringify(inv.input);
      const existing = receipts.get(key);
      if (existing) {
        if (existing.fingerprint !== fingerprint) {
          throw new Error("IDEMPOTENCY_CONFLICT");
        }
        return existing.result;
      }

      const pending = inflight.get(key);
      if (pending) {
        return pending;
      }

      const work = (async () => {
        handlerExecutions += 1;
        await Promise.resolve();
        if (inv.input.shouldFail) {
          // Simulate rolled-back transaction: neither order nor receipt/audit persists.
          throw new Error("SIMULATED_HANDLER_FAILURE");
        }
        const result: Result = { orderId: `ord-${inv.operationKey}`, amount: inv.input.amount };
        persistedOrders.push({ id: result.orderId, amount: result.amount });
        receipts.set(key, { fingerprint, result });
        auditRows.set(key, { event: "confirmed" });
        return result;
      })();

      inflight.set(key, work);
      try {
        return await work;
      } finally {
        inflight.delete(key);
      }
    },
  };

  const executor: SqlExecutor = {
    async query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> {
      const compositeKey = `${params?.[0]}:${params?.[1]}:${params?.[2]}:${params?.[3]}`;
      if (sql.includes("execution_receipts")) {
        return [{ count: receipts.has(compositeKey) ? 1 : 0 }] as T[];
      }
      if (sql.includes("execution_audit")) {
        return [{ count: auditRows.has(compositeKey) ? 1 : 0 }] as T[];
      }
      return [{ count: persistedOrders.length }] as T[];
    },
  };

  const outcome = await runDurableCommandContractSuite({
    runner,
    executor,
    baseInvocation: {
      tenantId: "t-1",
      actorId: "u-1",
      command: "orders.create",
      operationKey: "op-1",
      input: { amount: 42 },
    },
    conflictingInput: { amount: 99 },
    concurrencyInvocation: {
      tenantId: "t-1",
      actorId: "u-1",
      command: "orders.create",
      operationKey: "op-concurrent",
      input: { amount: 55 },
    },
    failingInvocation: {
      tenantId: "t-1",
      actorId: "u-1",
      command: "orders.create",
      operationKey: "op-fail",
      input: { amount: 10, shouldFail: true },
    },
    getExecutionCount: () => handlerExecutions,
    resetExecutionCount: () => {
      handlerExecutions = 0;
    },
    countBusinessSideEffects: async () => persistedOrders.filter((o) => o.id === "ord-op-fail").length,
  });

  expect(outcome.idempotency.conflictRejected).toBe(true);
  expect(outcome.idempotency.firstResult).toEqual(outcome.idempotency.replayResult);
  expect(outcome.concurrency.succeededCount).toBe(8);
  expect(outcome.rollback.threwExpectedError).toBe(true);
  expect(outcome.rollback.leakedReceiptCount).toBe(0);
  expect(outcome.rollback.leakedAuditCount).toBe(0);
  expect(outcome.rollback.leakedBusinessRowCount).toBe(0);
});
