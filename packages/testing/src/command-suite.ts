/**
 * Durable Command contract verification suite:
 * - Idempotent receipt replay (identical input & key returns identical result without re-executing side effects)
 * - Key conflict detection (different input on same operationKey rejects cleanly)
 * - Mid-transaction rollback atomicity (neither business rows nor execution_receipts/execution_audit survive)
 * - Concurrent duplicate contention (N parallel invocations execute business handler at most once)
 */
import type { SqlExecutor } from "./db";

export interface DurableCommandInvocation<TInput = unknown> {
  readonly tenantId: string;
  readonly actorId: string;
  readonly command: string;
  readonly operationKey: string;
  readonly input: TInput;
}

export interface DurableCommandRunner<TInput = unknown, TResult = unknown> {
  execute(invocation: DurableCommandInvocation<TInput>): Promise<TResult>;
}

export interface CommandIdempotencyResult<TResult = unknown> {
  readonly firstResult: TResult;
  readonly replayResult: TResult;
  readonly conflictRejected: boolean;
}

export async function verifyCommandIdempotency<TInput, TResult>(
  runner: DurableCommandRunner<TInput, TResult>,
  invocation: DurableCommandInvocation<TInput>,
  options: {
    conflictingInput: TInput;
    assertSingleExecution?: () => void | Promise<void>;
    assertSameResult?: (first: TResult, replay: TResult) => void;
  },
): Promise<CommandIdempotencyResult<TResult>> {
  const firstResult = await runner.execute(invocation);
  const replayResult = await runner.execute(invocation);

  if (options.assertSameResult) {
    options.assertSameResult(firstResult, replayResult);
  } else if (JSON.stringify(firstResult) !== JSON.stringify(replayResult)) {
    throw new Error("verifyCommandIdempotency: replay returned a different result than the initial execution");
  }

  if (options.assertSingleExecution) {
    await options.assertSingleExecution();
  }

  let conflictRejected = false;
  try {
    await runner.execute({ ...invocation, input: options.conflictingInput });
  } catch {
    conflictRejected = true;
  }
  if (!conflictRejected) {
    throw new Error("verifyCommandIdempotency: reused operationKey with conflicting input was not rejected");
  }

  return { firstResult, replayResult, conflictRejected };
}

export interface CommandConcurrencyResult<TResult = unknown> {
  readonly concurrency: number;
  readonly succeededCount: number;
  readonly results: readonly TResult[];
}

export async function verifyCommandConcurrency<TInput, TResult>(
  runner: DurableCommandRunner<TInput, TResult>,
  invocation: DurableCommandInvocation<TInput>,
  options: {
    concurrency?: number;
    assertSingleExecution: () => void | Promise<void>;
    assertConsistentResults?: (results: readonly TResult[]) => void;
  },
): Promise<CommandConcurrencyResult<TResult>> {
  const concurrency = options.concurrency ?? 8;
  if (!Number.isInteger(concurrency) || concurrency < 2) {
    throw new RangeError("verifyCommandConcurrency: concurrency must be an integer >= 2");
  }

  const results = await Promise.all(
    Array.from({ length: concurrency }, () => runner.execute(invocation)),
  );

  await options.assertSingleExecution();

  if (options.assertConsistentResults) {
    options.assertConsistentResults(results);
  } else {
    const baseline = JSON.stringify(results[0]);
    for (let index = 1; index < results.length; index += 1) {
      if (JSON.stringify(results[index]) !== baseline) {
        throw new Error(`verifyCommandConcurrency: result[${index}] diverged from baseline under concurrent replay`);
      }
    }
  }

  return { concurrency, succeededCount: results.length, results };
}

export interface CommandRollbackAtomicityResult {
  readonly threwExpectedError: boolean;
  readonly leakedReceiptCount: number;
  readonly leakedAuditCount: number;
  readonly leakedBusinessRowCount: number;
}

/**
 * Verifies that when a Durable Command handler fails mid-transaction, the caller-supplied
 * failure is propagated AND neither application ledger rows (`execution_receipts` /
 * `execution_audit`) nor business side-effect rows survive.
 */
export async function verifyCommandRollbackAtomicity<TInput, TResult>(
  runner: DurableCommandRunner<TInput, TResult>,
  executor: SqlExecutor,
  failingInvocation: DurableCommandInvocation<TInput>,
  options: {
    countBusinessSideEffects?: (tx: SqlExecutor) => Promise<number>;
    receiptTable?: string;
    auditTable?: string;
  } = {},
): Promise<CommandRollbackAtomicityResult> {
  const receiptTable = options.receiptTable ?? "supacloud_commands.execution_receipts";
  const auditTable = options.auditTable ?? "supacloud_commands.execution_audit";

  let threwExpectedError = false;
  try {
    await runner.execute(failingInvocation);
  } catch {
    threwExpectedError = true;
  }
  if (!threwExpectedError) {
    throw new Error("verifyCommandRollbackAtomicity: failingInvocation succeeded instead of throwing");
  }

  const receiptRows = await executor.query<{ count?: number | string }>(
    `SELECT count(*) AS count FROM ${receiptTable} WHERE tenant_id = $1 AND actor_id = $2 AND command = $3 AND operation_key = $4`,
    [failingInvocation.tenantId, failingInvocation.actorId, failingInvocation.command, failingInvocation.operationKey],
  );
  const auditRows = await executor.query<{ count?: number | string }>(
    `SELECT count(*) AS count FROM ${auditTable} WHERE tenant_id = $1 AND actor_id = $2 AND command = $3 AND operation_key = $4`,
    [failingInvocation.tenantId, failingInvocation.actorId, failingInvocation.command, failingInvocation.operationKey],
  );
  const leakedReceiptCount = Number(receiptRows[0]?.count ?? 0);
  const leakedAuditCount = Number(auditRows[0]?.count ?? 0);
  const leakedBusinessRowCount = options.countBusinessSideEffects
    ? await options.countBusinessSideEffects(executor)
    : 0;

  if (leakedReceiptCount > 0 || leakedAuditCount > 0 || leakedBusinessRowCount > 0) {
    throw new Error(
      `verifyCommandRollbackAtomicity: partial state leaked after failure (receipts=${leakedReceiptCount}, audit=${leakedAuditCount}, businessRows=${leakedBusinessRowCount})`,
    );
  }

  return {
    threwExpectedError,
    leakedReceiptCount,
    leakedAuditCount,
    leakedBusinessRowCount,
  };
}

export async function runDurableCommandContractSuite<TInput, TResult>(options: {
  runner: DurableCommandRunner<TInput, TResult>;
  executor: SqlExecutor;
  baseInvocation: DurableCommandInvocation<TInput>;
  conflictingInput: TInput;
  failingInvocation: DurableCommandInvocation<TInput>;
  concurrencyInvocation: DurableCommandInvocation<TInput>;
  getExecutionCount: () => number;
  resetExecutionCount: () => void;
  countBusinessSideEffects?: (tx: SqlExecutor) => Promise<number>;
  concurrency?: number;
}) {
  options.resetExecutionCount();
  const idempotency = await verifyCommandIdempotency(options.runner, options.baseInvocation, {
    conflictingInput: options.conflictingInput,
    assertSingleExecution: () => {
      if (options.getExecutionCount() !== 1) {
        throw new Error(`Expected 1 handler execution during replay, saw ${options.getExecutionCount()}`);
      }
    },
  });

  options.resetExecutionCount();
  const concurrencyResult = await verifyCommandConcurrency(options.runner, options.concurrencyInvocation, {
    concurrency: options.concurrency,
    assertSingleExecution: () => {
      if (options.getExecutionCount() !== 1) {
        throw new Error(`Expected 1 handler execution under concurrency, saw ${options.getExecutionCount()}`);
      }
    },
  });

  const rollback = await verifyCommandRollbackAtomicity(
    options.runner,
    options.executor,
    options.failingInvocation,
    { countBusinessSideEffects: options.countBusinessSideEffects },
  );

  return {
    idempotency,
    concurrency: concurrencyResult,
    rollback,
  };
}
