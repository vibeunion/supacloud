import {
  CommandError, canonicalCommandJson, type CommandIdentity, type DurableCommandReceipt,
  type ValidatedOperationReference,
} from "@supacloud/contracts";
import { commandContext, type PersistentCommandDefinition } from "./context";
import type { CommandStore } from "./store";
import { createExecutionPolicy, ExecutionPolicyError, type ExecutionPolicyOptions } from "./execution-policy";
import type { OtlpSpanExporter, OtlpSpanRecord, OtlpSpanStatusCode, OtlpAttributeValue } from "./otlp";
import type { TraceContext } from "./trace";

export interface CommandTelemetryOptions {
  exporter?: Pick<OtlpSpanExporter, "record">;
  onSpan?: (span: OtlpSpanRecord) => void;
  resolveTraceContext?: () => TraceContext | null | undefined;
}

function randomSpanId(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function emitSpanSafely(
  telemetry: CommandTelemetryOptions | undefined,
  span: OtlpSpanRecord,
): void {
  if (!telemetry) return;
  try {
    telemetry.exporter?.record(span);
  } catch {
    // Telemetry export must never affect durable command settlement.
  }
  try {
    telemetry.onSpan?.(span);
  } catch {
    // Telemetry observers must never affect durable command settlement.
  }
}

export type TransactionOf<Store extends CommandStore<unknown>> = Store extends CommandStore<infer Transaction> ? Transaction : never;
export type TransactionalCommandDefinition<Input, Result, Store extends CommandStore<unknown>> =
  Omit<PersistentCommandDefinition<Input, Result, TransactionOf<Store>>, "store"> & {
    executionPolicy?: Omit<ExecutionPolicyOptions, "kind"> | undefined;
    telemetry?: CommandTelemetryOptions | undefined;
    store: Store;
    execute(
      transaction: TransactionOf<Store>,
      input: Input,
      identity: ValidatedOperationReference,
      signal: AbortSignal,
    ): Promise<unknown>;
  };

export function createTransactionalCommand<Input, Result, Store extends CommandStore<unknown>>(
  definition: TransactionalCommandDefinition<Input, Result, Store>,
) {
  const context = commandContext(definition as PersistentCommandDefinition<Input, Result, TransactionOf<Store>>);
  const policy = createExecutionPolicy({ ...definition.executionPolicy, kind: "command" });
  const hasTelemetry = Boolean(definition.telemetry?.exporter || definition.telemetry?.onSpan);

  return {
    kind: "transactional" as const,
    async execute(
      identity: CommandIdentity,
      key: string,
      value: unknown,
      signal?: AbortSignal,
      trace?: TraceContext | null,
    ): Promise<DurableCommandReceipt<Result>> {
      const activeTrace = trace ?? definition.telemetry?.resolveTraceContext?.() ?? null;
      const emit = hasTelemetry && activeTrace;
      const rootSpanId = emit ? randomSpanId() : "";
      const rootStartMs = Date.now();
      let rootStatus: OtlpSpanStatusCode = "ERROR";

      const recordChild = (
        name: string,
        startTimeMs: number,
        statusCode: OtlpSpanStatusCode,
        attributes?: Record<string, OtlpAttributeValue>,
      ) => {
        if (!emit || !activeTrace) return;
        emitSpanSafely(definition.telemetry, {
          traceId: activeTrace.traceId,
          spanId: randomSpanId(),
          parentSpanId: rootSpanId,
          name,
          kind: "INTERNAL",
          startTimeMs,
          endTimeMs: Math.max(startTimeMs, Date.now()),
          statusCode,
          attributes: { "supacloud.command": definition.name, ...attributes },
        });
      };

      try {
        const request = await context.prepare(identity, key, value);
        const receipt = await policy.execute((runSignal) => context.transaction(async (session) => {
          if (runSignal.aborted) throw new CommandError("COMMAND_OUTCOME_UNKNOWN");

          const lockStart = Date.now();
          let lockStatus: OtlpSpanStatusCode = "ERROR";
          try {
            await context.lock(session, request);
            lockStatus = "OK";
          } finally {
            recordChild("command.lock_and_authorize", lockStart, lockStatus);
          }

          const lookupStart = Date.now();
          let existing: DurableCommandReceipt<Result> | null = null;
          let lookupStatus: OtlpSpanStatusCode = "ERROR";
          try {
            existing = await context.find(session, request, "transactional");
            lookupStatus = "OK";
          } finally {
            recordChild("command.receipt_lookup", lookupStart, lookupStatus, {
              "supacloud.idempotency.hit": existing !== null,
            });
          }
          if (existing !== null) return existing;

          const execStart = Date.now();
          let execStatus: OtlpSpanStatusCode = "ERROR";
          let raw: unknown;
          let result: Result;
          try {
            raw = JSON.parse(canonicalCommandJson(await definition.execute(session.transaction, request.input, request.reference, runSignal)));
            result = definition.result(raw);
            execStatus = "OK";
          } finally {
            recordChild("command.handler", execStart, execStatus);
          }

          if (runSignal.aborted) throw new CommandError("COMMAND_OUTCOME_UNKNOWN");

          const writeStart = Date.now();
          let writeStatus: OtlpSpanStatusCode = "ERROR";
          try {
            const directFinalized = await context.insertTransactionalWithAudit(session, request, raw, result);
            if (runSignal.aborted) throw new CommandError("COMMAND_OUTCOME_UNKNOWN");
            const finalized = directFinalized ?? await context.find(session, request, "transactional");
            if (finalized === null) throw new CommandError("COMMAND_RECEIPT_INVALID");
            writeStatus = "OK";
            return finalized;
          } finally {
            recordChild("command.ledger_write", writeStart, writeStatus);
          }
        }), signal).catch((error: unknown) => {
          if (error instanceof ExecutionPolicyError) {
            throw new CommandError(error.code === "COMMAND_OUTCOME_UNKNOWN" ? error.code : "COMMAND_UNAVAILABLE");
          }
          throw error;
        });
        rootStatus = "OK";
        return receipt;
      } finally {
        if (emit && activeTrace) {
          emitSpanSafely(definition.telemetry, {
            traceId: activeTrace.traceId,
            spanId: rootSpanId,
            parentSpanId: activeTrace.spanId,
            name: "command.execute",
            kind: "INTERNAL",
            startTimeMs: rootStartMs,
            endTimeMs: Math.max(rootStartMs, Date.now()),
            statusCode: rootStatus,
            attributes: {
              "supacloud.command": definition.name,
              "supacloud.tenant_id": identity.tenantId,
            },
          });
        }
      }
    },
    async lookup(identity: CommandIdentity, key: string, value: unknown) {
      const request = await context.prepare(identity, key, value);
      return context.transaction(async (session) => {
        await context.lock(session, request);
        return context.find(session, request, "transactional");
      });
    },
    async lookupByReference(identity: CommandIdentity, key: string) {
      const request = await context.restore(identity, key);
      if (request === null) return null;
      return context.transaction(async (session) => {
        await context.lock(session, request);
        return context.find(session, request, "transactional");
      });
    },
  };
}
