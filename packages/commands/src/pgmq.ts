import { canonicalCommandJson } from "@supacloud/contracts";
import { createTraceContext, formatTraceparent, parseTraceparent, type TraceContext } from "./trace";

/** Minimal structural transaction handle accepted from `CommandTransaction`. */
export interface PgmqTransactionLike {
  query(sql: string, parameters?: readonly unknown[]): Promise<unknown>;
}

export interface PgmqEnqueueOptions<Payload = unknown> {
  /** PGMQ queue name (lowercase PostgreSQL identifier). */
  readonly queue: string;
  /** JSON-serializable message payload. */
  readonly payload: Payload;
  /** Optional delivery delay in seconds (0..86400, integer). Defaults to 0. */
  readonly delaySeconds?: number;
  /** Optional idempotency / tracing headers stored with PGMQ message when PGMQ headers are used. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Optional W3C traceparent header propagated into PGMQ message headers. */
  readonly traceparent?: string;
}

export interface PgmqEnqueueReceipt {
  readonly queue: string;
  readonly messageId: string;
  readonly delaySeconds: number;
}

const QUEUE_NAME = /^[a-z][a-z0-9_]{0,62}$/;
const MAX_DELAY_SECONDS = 86_400;

/**
 * Enqueues a PGMQ message inside the caller's already-open PostgreSQL transaction
 * (for example `transaction` from `createTransactionalCommand`) so business state
 * changes, receipts, audit records, and message emission commit or roll back atomically.
 *
 * Does not create a separate transaction or second command ledger.
 */
export async function enqueuePgmqInTransaction<Payload>(
  tx: PgmqTransactionLike,
  options: PgmqEnqueueOptions<Payload>,
): Promise<PgmqEnqueueReceipt> {
  if (typeof options.queue !== "string" || !QUEUE_NAME.test(options.queue)) {
    throw new TypeError("enqueuePgmqInTransaction: queue must be a lowercase identifier (max 63 chars)");
  }
  const delaySeconds = options.delaySeconds ?? 0;
  if (!Number.isSafeInteger(delaySeconds) || delaySeconds < 0 || delaySeconds > MAX_DELAY_SECONDS) {
    throw new RangeError(`enqueuePgmqInTransaction: delaySeconds must be an integer between 0 and ${MAX_DELAY_SECONDS}`);
  }

  const serializedPayload = canonicalCommandJson(options.payload);
  let serializedHeaders: string | undefined;
  const cleanHeaders: Record<string, string> = {};
  if (options.headers !== undefined) {
    for (const [key, value] of Object.entries(options.headers)) {
      if (!key.trim() || typeof value !== "string") {
        throw new TypeError("enqueuePgmqInTransaction: headers must map non-empty keys to string values");
      }
      cleanHeaders[key] = value;
    }
  }
  if (options.traceparent !== undefined) {
    const parsedTrace = parseTraceparent(options.traceparent);
    if (!parsedTrace) {
      throw new TypeError("enqueuePgmqInTransaction: traceparent must be a valid W3C traceparent");
    }
    cleanHeaders["traceparent"] = formatTraceparent(parsedTrace);
  }
  if (Object.keys(cleanHeaders).length > 0) {
    serializedHeaders = canonicalCommandJson(cleanHeaders);
  }

  const rows: unknown = serializedHeaders !== undefined
    ? await tx.query(
      "SELECT pgmq.send($1::text, $2::jsonb, $3::jsonb, $4::integer)::text AS msg_id",
      [options.queue, serializedPayload, serializedHeaders, delaySeconds],
    )
    : await tx.query(
      "SELECT pgmq.send($1::text, $2::jsonb, $3::integer)::text AS msg_id",
      [options.queue, serializedPayload, delaySeconds],
    );

  const first = Array.isArray(rows) ? rows[0] : undefined;
  const rawId = first !== null && typeof first === "object" ? (first as Record<string, unknown>)["msg_id"] : undefined;
  const messageId = typeof rawId === "string" || typeof rawId === "number" || typeof rawId === "bigint"
    ? String(rawId).trim()
    : "";
  if (!/^[0-9]+$/.test(messageId)) {
    throw new Error(`enqueuePgmqInTransaction: unexpected msg_id returned for queue "${options.queue}"`);
  }
  return { queue: options.queue, messageId, delaySeconds };
}

/**
 * Extracts and validates the incoming W3C `traceparent` from PGMQ message
 * `headers` (accepting either a parsed object or raw JSON string).
 */
export function extractTraceparentFromPgmqHeaders(headers: unknown): TraceContext | null {
  let obj: unknown = headers;
  if (typeof obj === "string") {
    try {
      obj = JSON.parse(obj);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const raw = (obj as Record<string, unknown>)["traceparent"];
  return typeof raw === "string" ? parseTraceparent(raw) : null;
}

/**
 * Creates a child span `TraceContext` for a PGMQ consumer worker from the
 * enqueued message `headers`, preserving the upstream trace ID or starting a
 * fresh root trace if none was recorded.
 */
export function createPgmqConsumerTraceContext(headers: unknown): TraceContext {
  return createTraceContext(extractTraceparentFromPgmqHeaders(headers));
}
