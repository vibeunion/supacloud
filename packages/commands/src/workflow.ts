import {
  enqueuePgmqInTransaction,
  type PgmqEnqueueReceipt,
  type PgmqTransactionLike,
} from "./pgmq";

export type WorkflowStatus =
  | "running"
  | "waiting_for_event"
  | "completed"
  | "compensated"
  | "compensation_failed"
  | "failed";

export interface WorkflowStepContext<TInput = unknown> {
  readonly runId: string;
  readonly workflow: string;
  readonly step: string;
  readonly idempotencyKey: string;
  readonly input: TInput;
  readonly previousOutputs: Readonly<Record<string, unknown>>;
  readonly receivedEvents: Readonly<Record<string, unknown>>;
  enqueuePgmq(
    tx: PgmqTransactionLike,
    queue: string,
    payload: unknown,
    options?: { readonly delaySeconds?: number },
  ): Promise<PgmqEnqueueReceipt>;
}

export interface WorkflowStepDefinition<TInput = unknown, TOutput = unknown> {
  readonly name: string;
  readonly maxAttempts?: number;
  readonly waitForEvent?: string;
  run(ctx: WorkflowStepContext<TInput>): Promise<TOutput>;
  compensate?(output: TOutput, ctx: WorkflowStepContext<TInput>): Promise<void>;
}

export interface DurableWorkflowDefinition<TInput = unknown> {
  readonly name: string;
  readonly steps: readonly WorkflowStepDefinition<TInput, unknown>[];
}

export interface WorkflowStepRecord {
  readonly name: string;
  readonly idempotencyKey: string;
  readonly status: "completed" | "failed" | "compensated" | "compensation_failed";
  readonly output?: unknown;
  readonly error?: string;
  readonly updatedAt: string;
}

export interface WorkflowRunState<TInput = unknown> {
  readonly runId: string;
  readonly workflow: string;
  readonly input: TInput;
  readonly status: WorkflowStatus;
  readonly currentStepIndex: number;
  readonly waitingForEvent?: string;
  readonly receivedEvents: Record<string, unknown>;
  readonly steps: Record<string, WorkflowStepRecord>;
  readonly completedOrder: string[];
  readonly error?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface WorkflowCheckpointStore {
  get<TInput = unknown>(runId: string): Promise<WorkflowRunState<TInput> | null>;
  save<TInput = unknown>(state: WorkflowRunState<TInput>): Promise<void>;
}

export function createInMemoryWorkflowCheckpointStore(): WorkflowCheckpointStore {
  const store = new Map<string, WorkflowRunState<unknown>>();
  return {
    async get<TInput = unknown>(runId: string) {
      const found = store.get(runId);
      return (found ? structuredClone(found) : null) as WorkflowRunState<TInput> | null;
    },
    async save(state) {
      store.set(state.runId, structuredClone(state));
    },
  };
}

export function defineDurableWorkflow<TInput = unknown>(
  definition: DurableWorkflowDefinition<TInput>,
): DurableWorkflowDefinition<TInput> {
  if (!definition.name.trim()) {
    throw new TypeError("defineDurableWorkflow requires a non-empty workflow name");
  }
  const seen = new Set<string>();
  for (const step of definition.steps) {
    if (!step.name.trim()) throw new TypeError("Workflow step requires a non-empty name");
    if (seen.has(step.name)) throw new TypeError(`Duplicate workflow step: ${step.name}`);
    seen.add(step.name);
  }
  return definition;
}

export interface WorkflowExecutionResult<TInput = unknown> {
  readonly runId: string;
  readonly status: WorkflowStatus;
  readonly outputs: Readonly<Record<string, unknown>>;
  readonly compensatedSteps: readonly string[];
  readonly waitingForEvent?: string;
  readonly error?: string;
  readonly state: WorkflowRunState<TInput>;
}

export interface WorkflowRunner<TInput = unknown> {
  startOrResume(input: { readonly runId: string; readonly input: TInput }): Promise<WorkflowExecutionResult<TInput>>;
  signal(input: { readonly runId: string; readonly eventName: string; readonly payload?: unknown }): Promise<WorkflowExecutionResult<TInput>>;
  getState(runId: string): Promise<WorkflowRunState<TInput> | null>;
}

/**
 * Multi-step Durable Workflow & reverse-order Saga runner built on deterministic
 * step idempotency keys and optional transactional PGMQ dispatch.
 */
export function createWorkflowRunner<TInput = unknown>(options: {
  readonly definition: DurableWorkflowDefinition<TInput>;
  readonly store?: WorkflowCheckpointStore;
  readonly traceparent?: string;
}): WorkflowRunner<TInput> {
  const store = options.store ?? createInMemoryWorkflowCheckpointStore();

  const buildOutputs = (state: WorkflowRunState<TInput>): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [k, rec] of Object.entries(state.steps)) {
      if (rec.status === "completed") out[k] = rec.output;
    }
    return out;
  };

  async function executeFromState(state: WorkflowRunState<TInput>): Promise<WorkflowExecutionResult<TInput>> {
    let current = state;
    const def = options.definition;

    for (let idx = current.currentStepIndex; idx < def.steps.length; idx += 1) {
      const step = def.steps[idx]!;
      if (current.steps[step.name]?.status === "completed") {
        current = {
          ...current,
          currentStepIndex: idx + 1,
          updatedAt: new Date().toISOString(),
        };
        await store.save(current);
        continue;
      }

      if (step.waitForEvent && !(step.waitForEvent in current.receivedEvents)) {
        current = {
          ...current,
          status: "waiting_for_event",
          currentStepIndex: idx,
          waitingForEvent: step.waitForEvent,
          updatedAt: new Date().toISOString(),
        };
        await store.save(current);
        return {
          runId: current.runId,
          status: current.status,
          outputs: buildOutputs(current),
          compensatedSteps: [],
          waitingForEvent: step.waitForEvent,
          state: current,
        };
      }

      const idempotencyKey = `${def.name}:${current.runId}:${step.name}`;
      const maxAttempts = Math.max(1, step.maxAttempts ?? 1);
      const stepCtx: WorkflowStepContext<TInput> = {
        runId: current.runId,
        workflow: def.name,
        step: step.name,
        idempotencyKey,
        input: current.input,
        previousOutputs: buildOutputs(current),
        receivedEvents: current.receivedEvents,
        enqueuePgmq(tx, queue, payload, pgmqOpts) {
          return enqueuePgmqInTransaction(tx, {
            queue,
            payload,
            ...(pgmqOpts?.delaySeconds !== undefined ? { delaySeconds: pgmqOpts.delaySeconds } : {}),
            ...(options.traceparent !== undefined ? { traceparent: options.traceparent } : {}),
            headers: {
              "x-supacloud-workflow": def.name,
              "x-supacloud-workflow-run": current.runId,
              "idempotency-key": idempotencyKey,
            },
          });
        },
      };

      let lastErr: unknown;
      let succeeded = false;
      let stepOutput: unknown;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
          stepOutput = await step.run(stepCtx);
          succeeded = true;
          break;
        } catch (err) {
          lastErr = err;
        }
      }

      if (succeeded) {
        const now = new Date().toISOString();
        const { waitingForEvent: _clearedWait, ...rest } = current;
        current = {
          ...rest,
          status: "running",
          currentStepIndex: idx + 1,
          completedOrder: current.completedOrder.includes(step.name)
            ? current.completedOrder
            : [...current.completedOrder, step.name],
          steps: {
            ...current.steps,
            [step.name]: {
              name: step.name,
              idempotencyKey,
              status: "completed",
              output: stepOutput,
              updatedAt: now,
            },
          },
          updatedAt: now,
        };
        await store.save(current);
        continue;
      }

      // Saga reverse-order compensation for previously completed steps.
      const errorMsg = lastErr instanceof Error ? lastErr.message : String(lastErr);
      const now = new Date().toISOString();
      const updatedSteps: Record<string, WorkflowStepRecord> = {
        ...current.steps,
        [step.name]: {
          name: step.name,
          idempotencyKey,
          status: "failed",
          error: errorMsg,
          updatedAt: now,
        },
      };
      const compensatedSteps: string[] = [];
      let compFailure = false;

      for (let rev = current.completedOrder.length - 1; rev >= 0; rev -= 1) {
        const prevName = current.completedOrder[rev]!;
        const prevDef = def.steps.find((s) => s.name === prevName);
        const prevRec = updatedSteps[prevName];
        if (!prevDef?.compensate || !prevRec) continue;
        try {
          await prevDef.compensate(prevRec.output, {
            ...stepCtx,
            step: prevName,
            idempotencyKey: prevRec.idempotencyKey,
          });
          compensatedSteps.push(prevName);
          updatedSteps[prevName] = {
            ...prevRec,
            status: "compensated",
            updatedAt: new Date().toISOString(),
          };
        } catch (compErr) {
          compFailure = true;
          updatedSteps[prevName] = {
            ...prevRec,
            status: "compensation_failed",
            error: compErr instanceof Error ? compErr.message : String(compErr),
            updatedAt: new Date().toISOString(),
          };
        }
      }

      const finalStatus: WorkflowStatus = compFailure
        ? "compensation_failed"
        : compensatedSteps.length > 0
          ? "compensated"
          : "failed";

      current = {
        ...current,
        status: finalStatus,
        error: errorMsg,
        steps: updatedSteps,
        updatedAt: new Date().toISOString(),
      };
      await store.save(current);
      return {
        runId: current.runId,
        status: finalStatus,
        outputs: buildOutputs(current),
        compensatedSteps,
        error: errorMsg,
        state: current,
      };
    }

    const { waitingForEvent: _doneWait, ...restDone } = current;
    current = {
      ...restDone,
      status: "completed",
      updatedAt: new Date().toISOString(),
    };
    await store.save(current);
    return {
      runId: current.runId,
      status: "completed",
      outputs: buildOutputs(current),
      compensatedSteps: [],
      state: current,
    };
  }

  return {
    async startOrResume({ runId, input }) {
      const existing = await store.get<TInput>(runId);
      if (existing) {
        if (existing.status === "completed" || existing.status === "compensated") {
          return {
            runId,
            status: existing.status,
            outputs: buildOutputs(existing),
            compensatedSteps: [],
            ...(existing.waitingForEvent !== undefined ? { waitingForEvent: existing.waitingForEvent } : {}),
            ...(existing.error !== undefined ? { error: existing.error } : {}),
            state: existing,
          };
        }
        return executeFromState(existing);
      }

      const now = new Date().toISOString();
      const fresh: WorkflowRunState<TInput> = {
        runId,
        workflow: options.definition.name,
        input,
        status: "running",
        currentStepIndex: 0,
        receivedEvents: {},
        steps: {},
        completedOrder: [],
        createdAt: now,
        updatedAt: now,
      };
      await store.save(fresh);
      return executeFromState(fresh);
    },

    async signal({ runId, eventName, payload }) {
      const existing = await store.get<TInput>(runId);
      if (!existing) {
        throw new Error(`Workflow run "${runId}" not found`);
      }
      const { waitingForEvent: _sigWait, ...restExisting } = existing;
      const nextState: WorkflowRunState<TInput> = {
        ...restExisting,
        status: "running",
        receivedEvents: {
          ...existing.receivedEvents,
          [eventName]: payload ?? true,
        },
        updatedAt: new Date().toISOString(),
      };
      await store.save(nextState);
      return executeFromState(nextState);
    },

    getState(runId) {
      return store.get<TInput>(runId);
    },
  };
}
