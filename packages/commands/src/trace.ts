import type { PgmqTransactionLike } from "./pgmq";

export interface TraceContext {
  readonly version: "00";
  readonly traceId: string;
  readonly spanId: string;
  readonly traceFlags: string;
  readonly parentSpanId?: string;
}

const TRACEPARENT_PATTERN = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const ALL_ZERO_TRACE = /^0{32}$/;
const ALL_ZERO_SPAN = /^0{16}$/;

function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Parses a W3C `traceparent` header (`00-<traceId>-<spanId>-<flags>`).
 * Returns `null` on missing, malformed, or all-zero IDs.
 */
export function parseTraceparent(value: string | null | undefined): TraceContext | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  const matched = TRACEPARENT_PATTERN.exec(trimmed);
  if (!matched) return null;
  const traceId = matched[1]!;
  const spanId = matched[2]!;
  const traceFlags = matched[3]!;
  if (ALL_ZERO_TRACE.test(traceId) || ALL_ZERO_SPAN.test(spanId)) return null;
  return {
    version: "00",
    traceId,
    spanId,
    traceFlags,
  };
}

/**
 * Creates a fresh W3C trace context, or derives a child span from an existing
 * parent `TraceContext` or `traceparent` header string.
 */
export function createTraceContext(parent?: TraceContext | string | null): TraceContext {
  const parsed = typeof parent === "string" ? parseTraceparent(parent) : parent ?? null;
  const spanId = randomHex(8);
  if (parsed) {
    return {
      version: "00",
      traceId: parsed.traceId,
      spanId,
      parentSpanId: parsed.spanId,
      traceFlags: parsed.traceFlags,
    };
  }
  return {
    version: "00",
    traceId: randomHex(16),
    spanId,
    traceFlags: "01",
  };
}

export function formatTraceparent(ctx: TraceContext): string {
  return `${ctx.version}-${ctx.traceId}-${ctx.spanId}-${ctx.traceFlags}`;
}

/**
 * Records the W3C `traceparent` into PostgreSQL's transaction-local GUC
 * (`supacloud.traceparent`) on the caller's already-open command transaction.
 */
export async function setPgTransactionTraceContext(
  tx: PgmqTransactionLike,
  traceparent: string,
): Promise<void> {
  const parsed = parseTraceparent(traceparent);
  if (!parsed) {
    throw new TypeError("setPgTransactionTraceContext: invalid W3C traceparent");
  }
  await tx.query("SELECT set_config('supacloud.traceparent', $1, true)", [formatTraceparent(parsed)]);
}
