import {
  CommandError, canonicalCommandJson, commandIdentifier, decodeCommandJson, decodeDurableCommandReceipt,
} from "@supacloud/contracts";
import type {
  CommandStore, CommandStoreSession, StoredCommand, OperationReference,
  CommandRetentionStore, RecoveryScope,
} from "@supacloud/contracts";

export interface CommandTransaction {
  query(sql: string, parameters?: readonly (string | number | boolean | null)[]): Promise<unknown>;
}
export interface CommandDatabase<Transaction extends CommandTransaction = CommandTransaction> {
  transaction<T>(run: (transaction: Transaction) => Promise<T>): Promise<T>;
}
export interface CommandSubmissionBinding {
  commandId: string;
  stepId: string;
  messageId: string;
  attempt: number;
  workerId: string;
}

const WHERE_OPERATION_KEY = "tenant_id=$1 AND actor_id=$2 AND command=$3 AND operation_key=$4";
const RECEIPT_PROJECTION = `tenant_id AS "tenantId", actor_id AS "actorId", command,
  operation_key AS "operationId", dispatch_key::text AS "dispatchKey",
  status, audit_state AS audit, result::text AS result_json, input_fingerprint,input_payload,kind`;
const SELECTED_RECOVERY_SCOPE = `tenant_id=$1 AND command IN (SELECT jsonb_array_elements_text($2::text::jsonb))`;
const CANDIDATE_JOIN = `r.tenant_id=c.tenant_id AND r.actor_id=c.actor_id AND r.command=c.command AND r.operation_key=c.operation_key`;

/**
 * Immutable, pre-bound SQL statement templates for the `@supacloud/db` command ledger.
 *
 * Every query executed by `createPostgresCommandStore` uses one of these exact frozen
 * string references (zero per-call string interpolation), allowing `Bun.sql` and
 * PostgreSQL to hit stable parse/plan entries while preserving `CommandDatabase`
 * transaction boundaries, `execution_terminal_guard`, and `DEFERRABLE INITIALLY DEFERRED`
 * `execution_rejection_audit` constraint-trigger semantics.
 */
export const COMMAND_LEDGER_SQL = Object.freeze({
  advisoryLock: "SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
  lockSubmittedStepAttempt: `SELECT c.command_type,c.actor_id::text,c.tenant_id,c.payload::text AS payload_json,
      s.step_key,s.status FROM supacloud_commands.receipts c
      JOIN LATERAL supacloud_workflows.lock_step_attempt($2::uuid,$3::bigint,$4::integer,$5) s
      ON s.run_id=c.id WHERE c.id=$1::uuid`,
  readReceipt: `SELECT ${RECEIPT_PROJECTION} FROM supacloud_commands.execution_receipts WHERE ${WHERE_OPERATION_KEY}`,
  insertReceipt: `INSERT INTO supacloud_commands.execution_receipts
        (tenant_id,actor_id,command,operation_key,dispatch_key,kind,input_fingerprint,input_payload,status,audit_state,result)
        VALUES ($1,$2,$3,$4,$5::uuid,$6,$7,$8,$9,$10,$11::text::jsonb)`,
  workflowAdvance: "SELECT public.supacloud_workflow_advance($1::text::jsonb)",
  workflowComplete: "SELECT public.supacloud_workflow_complete($1::text::jsonb)",
  confirmReceipt: `UPDATE supacloud_commands.execution_receipts SET status='confirmed',result=$5::text::jsonb,updated_at=now()
        WHERE ${WHERE_OPERATION_KEY} AND status IN ('pending','unknown')`,
  markReceiptUnknown: `UPDATE supacloud_commands.execution_receipts SET status='unknown',updated_at=now()
        WHERE ${WHERE_OPERATION_KEY} AND status IN ('pending','unknown')`,
  rejectExternalReceipt: `UPDATE supacloud_commands.execution_receipts SET status='rejected',audit_state='complete',updated_at=now()
        WHERE ${WHERE_OPERATION_KEY} AND kind='external' AND status IN ('pending','unknown')`,
  insertAudit: `INSERT INTO supacloud_commands.execution_audit
        (tenant_id,actor_id,command,operation_key,event,details) VALUES ($1,$2,$3,$4,$5,$6::text::jsonb)`,
  completeAudit: `UPDATE supacloud_commands.execution_receipts SET audit_state='complete',updated_at=now() WHERE ${WHERE_OPERATION_KEY}`,
  insertReceiptWithAudit: `WITH inserted_receipt AS (
        INSERT INTO supacloud_commands.execution_receipts
          (tenant_id,actor_id,command,operation_key,dispatch_key,kind,input_fingerprint,input_payload,status,audit_state,result)
        VALUES ($1,$2,$3,$4,$5::uuid,$6,$7,$8,$9,$10,$11::text::jsonb)
        RETURNING ${RECEIPT_PROJECTION}
      ), inserted_audit AS (
        INSERT INTO supacloud_commands.execution_audit
          (tenant_id,actor_id,command,operation_key,event,details)
        SELECT $1,$2,$3,$4,$12,$13::text::jsonb
        WHERE EXISTS (SELECT 1 FROM inserted_receipt)
      ) SELECT * FROM inserted_receipt`,
  insertAndCompleteAudit: `WITH inserted_audit AS (
        INSERT INTO supacloud_commands.execution_audit
          (tenant_id,actor_id,command,operation_key,event,details)
        VALUES ($1,$2,$3,$4,$5,$6::text::jsonb)
      ) UPDATE supacloud_commands.execution_receipts
        SET audit_state='complete',updated_at=now()
        WHERE ${WHERE_OPERATION_KEY}
        RETURNING ${RECEIPT_PROJECTION}`,
  redactCompletedPayloads: `WITH candidates AS (
        SELECT tenant_id,actor_id,command,operation_key FROM supacloud_commands.execution_receipts
        WHERE ${SELECTED_RECOVERY_SCOPE} AND status IN ('confirmed','rejected') AND audit_state='complete' AND input_payload IS NOT NULL
          AND updated_at<to_timestamp($3::double precision/1000)
        ORDER BY updated_at LIMIT $4 FOR UPDATE SKIP LOCKED
      ) UPDATE supacloud_commands.execution_receipts r SET input_payload=NULL FROM candidates c
        WHERE ${CANDIDATE_JOIN} RETURNING r.operation_key`,
} as const);

const keys = (ref: OperationReference) => [ref.tenantId, ref.actorId, ref.command, ref.operationId].map(commandIdentifier);

function rows(value: unknown): Record<string, unknown>[] {
  const isRow = (row: unknown): row is Record<string, unknown> => row !== null && typeof row === "object" && !Array.isArray(row);
  if (!Array.isArray(value) || !Array.from(value).every(isRow)) throw new CommandError("COMMAND_RECEIPT_INVALID");
  return value;
}

function decodeStored(row: Record<string, unknown>): StoredCommand {
  try {
    const fingerprint = row["input_fingerprint"], payload = row["input_payload"], kind = row["kind"];
    if (typeof fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(fingerprint)
      || (payload !== null && typeof payload !== "string") || (kind !== "transactional" && kind !== "external")) throw new Error("Invalid record");
    const serialized = row["result_json"];
    if (serialized !== null && typeof serialized !== "string") throw new Error("Invalid stored JSON");
    const raw: unknown = typeof serialized === "string" ? JSON.parse(serialized) : undefined;
    const receipt = decodeDurableCommandReceipt({ ...row, ...(raw === undefined ? {} : { result: raw }) }, decodeCommandJson);
    return { receipt, kind, inputFingerprint: fingerprint, inputPayload: payload };
  } catch { throw new CommandError("COMMAND_RECEIPT_INVALID"); }
}

/** PostgreSQL only: no remote sending, domain matching or recovery policy lives here. */
export function createPostgresCommandStore<Transaction extends CommandTransaction>(
  database: CommandDatabase<Transaction>,
  options: { submission?: CommandSubmissionBinding } = {},
): CommandStore<Transaction> & CommandRetentionStore {
  const submission = options.submission === undefined ? undefined : { ...options.submission };
  if (submission !== undefined && (
    !/^[0-9a-f-]{36}$/.test(submission.commandId) || !/^[0-9a-f-]{36}$/.test(submission.stepId)
    || !/^[1-9][0-9]*$/.test(submission.messageId) || !Number.isSafeInteger(submission.attempt)
    || submission.attempt < 1 || !commandIdentifier(submission.workerId)
  )) throw new CommandError("COMMAND_INPUT_INVALID");
  const submittedPayload = async (tx: CommandTransaction, ref: OperationReference, inserting: boolean): Promise<unknown> => {
    if (submission === undefined) throw new CommandError("COMMAND_INPUT_INVALID");
    if (ref.operationId !== submission.commandId) throw new CommandError("COMMAND_IDEMPOTENCY_CONFLICT");
    const found = rows(await tx.query(
      COMMAND_LEDGER_SQL.lockSubmittedStepAttempt,
      [submission.commandId, submission.stepId, submission.messageId, submission.attempt, submission.workerId],
    ));
    const row = found[0];
    if (found.length !== 1 || row === undefined || row["command_type"] !== ref.command || row["actor_id"] !== ref.actorId
      || row["tenant_id"] !== ref.tenantId || row["step_key"] !== "execute"
      || (row["status"] !== "running" && (inserting || row["status"] !== "completed"))
      || typeof row["payload_json"] !== "string") throw new CommandError("COMMAND_REJECTED");
    const payload: unknown = JSON.parse(row["payload_json"]);
    return payload;
  };
  const transaction = async <T>(run: (tx: Transaction) => Promise<T>): Promise<T> => {
    let started = false;
    try {
      return await database.transaction((tx) => { started = true; return run(tx); });
    } catch (error) {
      if (error instanceof CommandError) throw error;
      // Keep adapter/database causes for diagnostics while the protocol error
      // remains outcome-unknown. Database SQLSTATE is never rewritten.
      let cause: unknown = error;
      const seen = new Set<unknown>();
      while (cause instanceof Error && cause.cause !== undefined && !seen.has(cause)) {
        seen.add(cause);
        cause = cause.cause;
      }
      throw new CommandError(started ? "COMMAND_OUTCOME_UNKNOWN" : "COMMAND_UNAVAILABLE", { cause });
    }
  };
  const session = (tx: Transaction): CommandStoreSession<Transaction> => ({
    transaction: tx,
    async lock(ref) {
      await tx.query(COMMAND_LEDGER_SQL.advisoryLock, [JSON.stringify(keys(ref))]);
      if (submission !== undefined) await submittedPayload(tx, ref, false);
    },
    async read(ref) {
      const found = rows(await tx.query(COMMAND_LEDGER_SQL.readReceipt, keys(ref)));
      if (found.length > 1) throw new CommandError("COMMAND_RECEIPT_INVALID");
      const row = found[0];
      return row === undefined ? null : decodeStored(row);
    },
    async insert(record) {
      const receipt = submission === undefined ? record.receipt : { ...record.receipt, dispatchKey: submission.commandId };
      if (submission !== undefined) {
        const payload = await submittedPayload(tx, receipt, true);
        const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalCommandJson(payload)));
        const fingerprint = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
        if (fingerprint !== record.inputFingerprint) throw new CommandError("COMMAND_IDEMPOTENCY_CONFLICT");
      }
      const result = receipt.status === "confirmed" ? canonicalCommandJson(receipt.result) : null;
      await tx.query(
        COMMAND_LEDGER_SQL.insertReceipt,
        [...keys(receipt), receipt.dispatchKey, record.kind, record.inputFingerprint, record.inputPayload, receipt.status, receipt.audit, result],
      );
      if (submission !== undefined) {
        const attempt = { stepId: submission.stepId, messageId: submission.messageId, attempt: submission.attempt, workerId: submission.workerId };
        const commandId = submission.commandId;
        if (record.kind === "external" && receipt.status !== "rejected") {
          await tx.query(COMMAND_LEDGER_SQL.workflowAdvance, [JSON.stringify({
            ...attempt, output: { commandId, status: "intent-recorded" }, nextStepKey: "reconcile",
            nextInput: { commandId, tenantId: receipt.tenantId, actorId: receipt.actorId, command: receipt.command, operationId: receipt.operationId },
            nextMaxAttempts: 20,
          })]);
        } else {
          const output = { commandId, status: receipt.status, audit: "complete" };
          await tx.query(COMMAND_LEDGER_SQL.workflowComplete, [JSON.stringify({ ...attempt, stepOutput: output, runOutput: output })]);
        }
      }
    },
    async confirm(ref, result) {
      await tx.query(COMMAND_LEDGER_SQL.confirmReceipt, [...keys(ref), canonicalCommandJson(result)]);
    },
    async markUnknown(ref) {
      await tx.query(COMMAND_LEDGER_SQL.markReceiptUnknown, keys(ref));
    },
    async reject(ref) {
      await tx.query(COMMAND_LEDGER_SQL.rejectExternalReceipt, keys(ref));
    },
    async audit(ref, event, details) {
      await tx.query(
        COMMAND_LEDGER_SQL.insertAudit,
        [...keys(ref), commandIdentifier(event), canonicalCommandJson(details)],
      );
    },
    async completeAudit(ref) {
      await tx.query(COMMAND_LEDGER_SQL.completeAudit, keys(ref));
    },
    ...(submission === undefined
      ? {
          async insertWithAudit(record, auditEntry) {
            const receipt = record.receipt;
            const result = receipt.status === "confirmed" ? canonicalCommandJson(receipt.result) : null;
            const found = rows(await tx.query(
              COMMAND_LEDGER_SQL.insertReceiptWithAudit,
              [
                ...keys(receipt),
                receipt.dispatchKey,
                record.kind,
                record.inputFingerprint,
                record.inputPayload,
                receipt.status,
                receipt.audit,
                result,
                commandIdentifier(auditEntry.event),
                canonicalCommandJson(auditEntry.details),
              ],
            ));
            const row = found[0];
            if (found.length !== 1 || row === undefined) throw new CommandError("COMMAND_RECEIPT_INVALID");
            return decodeStored(row);
          },
        }
      : {}),
    async auditAndComplete(ref, event, details) {
      const found = rows(await tx.query(
        COMMAND_LEDGER_SQL.insertAndCompleteAudit,
        [...keys(ref), commandIdentifier(event), canonicalCommandJson(details)],
      ));
      if (found.length > 1) throw new CommandError("COMMAND_RECEIPT_INVALID");
      const row = found[0];
      return row === undefined ? null : decodeStored(row);
    },
  });
  const scopeKeys = (scope: RecoveryScope) => {
    if (scope.commands.length === 0) throw new CommandError("COMMAND_INPUT_INVALID");
    return [commandIdentifier(scope.tenantId), JSON.stringify(scope.commands.map(commandIdentifier))];
  };
  const integer = (value: number, min: number, max = Number.MAX_SAFE_INTEGER) => {
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new CommandError("COMMAND_INPUT_INVALID");
    return value;
  };
  return {
    transaction: (run) => transaction((tx) => run(session(tx))),
    async redactCompleted(options) {
      return transaction(async (tx) => rows(await tx.query(
        COMMAND_LEDGER_SQL.redactCompletedPayloads,
        [...scopeKeys(options), integer(options.before, 0), integer(options.limit, 1, 1000)],
      )).length);
    },
  };
}
