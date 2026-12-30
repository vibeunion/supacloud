import type { SQL } from "bun";

/**
 * Minimal `Bun.sql`-compatible query interface so federated and micro-batched
 * PGMQ ports work identically with live `Bun.sql` pools and deterministic test cells.
 */
export interface PgmqSqlExecutor {
  unsafe<T = Record<string, unknown>[]>(
    text: string,
    parameters?: unknown[],
  ): Promise<T>;
}

/**
 * Frozen constant SQL templates for single-item and high-throughput batched
 * PostgreSQL 19 `pgmq` operations. Uses `$2::text::jsonb` array unpacking so
 * batch parameters execute identically across native `Bun.sql`, PgBouncer
 * transaction pooling (`prepare=false`), and embedded PGlite harnesses.
 */
export const PGMQ_SQL = Object.freeze({
  send: "SELECT pgmq.send($1::text, $2::text::jsonb, $3::integer)::text AS msg_id",
  sendIdempotent:
    "SELECT msg_id FROM pgmq_public.send_idempotent($1::text, $2::text::jsonb, $3::text, $4::integer)",
  sendBatch:
    "SELECT msg_id::text AS msg_id FROM pgmq.send_batch($1::text, ARRAY(SELECT jsonb_array_elements($2::text::jsonb)), $3::integer) AS msg_id",
  read: `SELECT msg_id::text AS msg_id,
       read_ct,
       enqueued_at::text AS enqueued_at,
       vt::text AS vt,
       message::text AS message_json
  FROM pgmq.read($1::text, $2::integer, 1)`,
  readBatch: `SELECT msg_id::text AS msg_id,
       read_ct,
       enqueued_at::text AS enqueued_at,
       vt::text AS vt,
       message::text AS message_json
  FROM pgmq.read($1::text, $2::integer, $3::integer)`,
  delete: "SELECT pgmq.delete($1::text, $2::bigint) AS deleted",
  deleteBatch:
    "SELECT pgmq.delete($1::text, ARRAY(SELECT (jsonb_array_elements_text($2::text::jsonb))::bigint))::text AS msg_id",
  archive: "SELECT pgmq.archive($1::text, $2::bigint) AS archived",
  archiveBatch:
    "SELECT pgmq.archive($1::text, ARRAY(SELECT (jsonb_array_elements_text($2::text::jsonb))::bigint))::text AS msg_id",
  setVt: "SELECT msg_id::text AS msg_id FROM pgmq.set_vt($1::text, $2::bigint, $3::integer)",
});

export interface BunPgmqMessage {
  id: string;
  payload: unknown;
  readCount?: number;
  read_ct?: number;
  enqueuedAt?: string;
  vt?: string;
}

export interface BunPgmqReceiveOptions {
  maxPrefetch?: number;
  visibilityTimeoutSec?: number;
  sleepSeconds?: number;
  sleep_seconds?: number;
}

export interface BunPgmqFailureOptions {
  error?: string;
  deadLetter?: boolean;
}

export interface BunPgmqReleaseOptions {
  sleepSeconds?: number;
  sleep_seconds?: number;
  delayMs?: number;
  error?: string;
}

export interface BunPgmqWorkerSettings {
  readonly max_attempts?: number;
  readonly max_in_flight?: number;
  readonly default_visibility_timeout_sec?: number;
  readonly rate_limit_per_minute?: number;
}

export interface BunPgmqQueuePortOptions {
  readonly queueName: string;
  readonly defaultVisibilityTimeoutSec?: number;
  readonly settings?: BunPgmqWorkerSettings;
}

export interface BunPgmqQueuePort {
  readonly queueName: string;
  send(payload: unknown, delaySec?: number, options?: { readonly jobKey?: string }): Promise<string>;
  sendBatch(payloads: readonly unknown[], delaySec?: number): Promise<string[]>;
  receive(options?: BunPgmqReceiveOptions): Promise<BunPgmqMessage | null>;
  receiveBatch(maxMessages: number, options?: BunPgmqReceiveOptions): Promise<BunPgmqMessage[]>;
  ack(messageId: string | number): Promise<boolean>;
  ackBatch(messageIds: readonly (string | number)[]): Promise<string[]>;
  fail(messageId: string | number, options?: BunPgmqFailureOptions): Promise<boolean>;
  failBatch(messageIds: readonly (string | number)[], options?: BunPgmqFailureOptions): Promise<string[]>;
  release(messageId: string | number, options?: BunPgmqReleaseOptions): Promise<void>;
  getSettings(): Promise<BunPgmqWorkerSettings>;
}

const VALID_PGMQ_QUEUE_NAME_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,47}$/;
const VALID_CELL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SAFE_PARTITION_INTERVAL_RE = /^[0-9]+\s*(?:minutes?|hours?|days?|weeks?|[0-9]*)$/i;

function assertValidPgmqQueueName(raw: string): string {
  const trimmed = raw?.trim();
  if (!trimmed || !VALID_PGMQ_QUEUE_NAME_RE.test(trimmed)) {
    throw new TypeError("Invalid PGMQ queueName");
  }
  return trimmed;
}

function normalizePgmqMessageId(messageId: string | number): string {
  const normalized = typeof messageId === "number" ? String(messageId) : messageId.trim();
  if (!/^[0-9]+$/.test(normalized)) {
    throw new TypeError("Invalid PGMQ message id: expected unsigned integer");
  }
  return normalized;
}

function requireReceipts(rows: readonly Record<string, unknown>[], count: number): string[] {
  const ids = rows.map((row) => String(row["msg_id"]));
  if (ids.length !== count || ids.some((id) => !/^[1-9]\d*$/.test(id)) || new Set(ids).size !== count) {
    throw new Error("PGMQ_SEND_UNCONFIRMED");
  }
  return ids;
}

function normalizePgmqSeconds(value: number | undefined, fallback: number, allowZero: boolean): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value)) throw new TypeError("Invalid PGMQ timeout seconds");
  const rounded = Math.ceil(value);
  const minimum = allowZero ? 0 : 1;
  if (rounded < minimum || rounded > 86_400) {
    throw new TypeError(`PGMQ timeout seconds must be between ${minimum} and 86400`);
  }
  return rounded;
}

function decodePgmqRow(row: Record<string, unknown>): BunPgmqMessage {
  const rawJson = row["message_json"];
  const payload = typeof rawJson === "string" ? JSON.parse(rawJson) : row["message"];
  const readCt = row["read_ct"];
  const parsedReadCt =
    typeof readCt === "number"
      ? readCt
      : typeof readCt === "string" && /^[0-9]+$/.test(readCt)
        ? Number(readCt)
        : undefined;
  return {
    id: String(row["msg_id"]),
    payload,
    ...(parsedReadCt !== undefined ? { readCount: parsedReadCt, read_ct: parsedReadCt } : {}),
    ...(typeof row["enqueued_at"] === "string" ? { enqueuedAt: row["enqueued_at"] } : {}),
    ...(typeof row["vt"] === "string" ? { vt: row["vt"] } : {}),
  };
}

export interface PgmqHighThroughputTuningOptions {
  /** Fraction of table size triggering autovacuum (defaults to `0.01` = 1%). */
  readonly vacuumScaleFactor?: number;
  /** Minimum dead tuples before autovacuum triggers (defaults to `50`). */
  readonly vacuumThreshold?: number;
  /** Fraction of table changes triggering autoanalyze (defaults to `0.02` = 2%). */
  readonly analyzeScaleFactor?: number;
  /** Autovacuum cost delay in ms (`0` disables throttling on high-churn queues; defaults to `0`). */
  readonly vacuumCostDelayMs?: number;
  /** Heap fillfactor (`50..100`, defaults to `80` so `UPDATE vt` uses HOT updates without index bloat). */
  readonly fillfactor?: number;
  /** Also tune the archive/DLQ table `pgmq.a_<queue>` (defaults to `true`). */
  readonly tuneArchiveTable?: boolean;
  /**
   * Optional `pg_partman` time/ID partition rotation policy for zero-bloat
   * `DROP TABLE` partition reclamation on ultra-high-churn queues.
   */
  readonly partman?: {
    readonly retention: string;
    readonly premake?: number;
    readonly keepTable?: boolean;
  };
}

/**
 * Renders idempotent PostgreSQL 19 storage-parameter & `pg_partman` retention SQL
 * for a high-throughput `pgmq` queue so aggressive `DELETE` / `UPDATE vt` churn
 * reclaims dead tuples continuously without heap or B-Tree bloat.
 */
export function renderPgmqHighThroughputTuningSql(
  queueName: string,
  options: PgmqHighThroughputTuningOptions = {},
): string {
  const validQueue = assertValidPgmqQueueName(queueName);
  const vacScale = options.vacuumScaleFactor ?? 0.01;
  const vacThreshold = options.vacuumThreshold ?? 50;
  const anScale = options.analyzeScaleFactor ?? 0.02;
  const costDelay = options.vacuumCostDelayMs ?? 0;
  const fillfactor = options.fillfactor ?? 80;

  if (!Number.isFinite(vacScale) || vacScale < 0 || vacScale > 1) {
    throw new TypeError("vacuumScaleFactor must be between 0 and 1");
  }
  if (!Number.isSafeInteger(vacThreshold) || vacThreshold < 0 || vacThreshold > 1_000_000) {
    throw new TypeError("vacuumThreshold must be an integer between 0 and 1000000");
  }
  if (!Number.isFinite(anScale) || anScale < 0 || anScale > 1) {
    throw new TypeError("analyzeScaleFactor must be between 0 and 1");
  }
  if (!Number.isSafeInteger(costDelay) || costDelay < 0 || costDelay > 100) {
    throw new TypeError("vacuumCostDelayMs must be an integer between 0 and 100");
  }
  if (!Number.isSafeInteger(fillfactor) || fillfactor < 50 || fillfactor > 100) {
    throw new TypeError("fillfactor must be an integer between 50 and 100");
  }

  const qTable = `pgmq."q_${validQueue}"`;
  const aTable = `pgmq."a_${validQueue}"`;
  const statements: string[] = [
    `ALTER TABLE IF EXISTS ${qTable} SET (`,
    `  autovacuum_enabled = true,`,
    `  autovacuum_vacuum_scale_factor = ${vacScale},`,
    `  autovacuum_vacuum_threshold = ${vacThreshold},`,
    `  autovacuum_analyze_scale_factor = ${anScale},`,
    `  autovacuum_vacuum_cost_delay = ${costDelay},`,
    `  fillfactor = ${fillfactor}`,
    `);`,
  ];

  if (options.tuneArchiveTable !== false) {
    statements.push(
      `ALTER TABLE IF EXISTS ${aTable} SET (`,
      `  autovacuum_enabled = true,`,
      `  autovacuum_vacuum_scale_factor = 0.02,`,
      `  autovacuum_vacuum_threshold = 100,`,
      `  autovacuum_vacuum_cost_delay = ${costDelay}`,
      `);`,
    );
  }

  if (options.partman) {
    const retention = options.partman.retention.trim();
    if (!retention || !SAFE_PARTITION_INTERVAL_RE.test(retention)) {
      throw new TypeError("Invalid pg_partman retention interval");
    }
    const premake = options.partman.premake ?? 4;
    if (!Number.isSafeInteger(premake) || premake < 1 || premake > 64) {
      throw new TypeError("partman.premake must be between 1 and 64");
    }
    const keepTable = options.partman.keepTable ?? false;
    const parentLiteral = `'pgmq.q_${validQueue}'`;
    const retentionLiteral = `'${retention}'`;
    statements.push(
      `DO $$`,
      `BEGIN`,
      `  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'partman') THEN`,
      `    UPDATE partman.part_config`,
      `       SET retention = ${retentionLiteral},`,
      `           retention_keep_table = ${keepTable ? "true" : "false"},`,
      `           premake = ${premake}`,
      `     WHERE parent_table = ${parentLiteral};`,
      `  END IF;`,
      `END;`,
      `$$;`,
    );
  }

  return statements.join("\n");
}

/**
 * Create a `Bun.sql`-backed PGMQ queue adapter using frozen `PGMQ_SQL` templates
 * with both single-item and single-RTT batch operations (`sendBatch`, `receiveBatch`,
 * `ackBatch`, `failBatch`).
 */
export function createBunPgmqQueuePort(
  sql: SQL | PgmqSqlExecutor,
  options: BunPgmqQueuePortOptions,
): BunPgmqQueuePort {
  const queueName = assertValidPgmqQueueName(options.queueName);
  const defaultVt = normalizePgmqSeconds(
    options.defaultVisibilityTimeoutSec ?? options.settings?.default_visibility_timeout_sec,
    30,
    false,
  );
  const frozenSettings: BunPgmqWorkerSettings = Object.freeze({ ...(options.settings ?? {}) });
  const executor = sql as PgmqSqlExecutor;

  return Object.freeze({
    queueName,
    async send(payload: unknown, delaySec = 0, options?: { readonly jobKey?: string }): Promise<string> {
      const normalizedDelay = normalizePgmqSeconds(delaySec, 0, true);
      const serialized = JSON.stringify(payload ?? null);
      if (serialized === undefined) {
        throw new TypeError("PGMQ message payload must be JSON-serializable");
      }
      const key = options?.jobKey;
      if (key !== undefined && !/^[A-Za-z0-9_.:@/-]{1,200}$/.test(key)) {
        throw new TypeError("Invalid PGMQ jobKey");
      }
      const rows = await executor.unsafe<Record<string, unknown>[]>(
        key === undefined ? PGMQ_SQL.send : PGMQ_SQL.sendIdempotent,
        key === undefined ? [queueName, serialized, normalizedDelay] : [queueName, serialized, key, normalizedDelay],
      );
      return requireReceipts(rows, 1)[0]!;
    },
    async sendBatch(payloads: readonly unknown[], delaySec = 0): Promise<string[]> {
      if (!Array.isArray(payloads) || payloads.length === 0 || payloads.length > 10_000) {
        throw new TypeError("PGMQ sendBatch requires between 1 and 10000 payloads");
      }
      const normalizedDelay = normalizePgmqSeconds(delaySec, 0, true);
      const normalizedPayloads = payloads.map((item) => {
        const encoded = JSON.stringify(item ?? null);
        if (encoded === undefined) {
          throw new TypeError("PGMQ batch message payload must be JSON-serializable");
        }
        return JSON.parse(encoded) as unknown;
      });
      const rows = await executor.unsafe<Record<string, unknown>[]>(PGMQ_SQL.sendBatch, [
        queueName,
        JSON.stringify(normalizedPayloads),
        normalizedDelay,
      ]);
      return requireReceipts(rows, payloads.length);
    },
    async receive(receiveOptions?: BunPgmqReceiveOptions): Promise<BunPgmqMessage | null> {
      const vtSec = normalizePgmqSeconds(
        receiveOptions?.visibilityTimeoutSec ?? receiveOptions?.sleepSeconds ?? receiveOptions?.sleep_seconds,
        defaultVt,
        false,
      );
      const rows = await executor.unsafe<Record<string, unknown>[]>(PGMQ_SQL.read, [
        queueName,
        vtSec,
      ]);
      const row = rows[0];
      return row ? decodePgmqRow(row) : null;
    },
    async receiveBatch(maxMessages: number, receiveOptions?: BunPgmqReceiveOptions): Promise<BunPgmqMessage[]> {
      if (!Number.isSafeInteger(maxMessages) || maxMessages < 1 || maxMessages > 1_000) {
        throw new TypeError("PGMQ receiveBatch maxMessages must be between 1 and 1000");
      }
      const vtSec = normalizePgmqSeconds(
        receiveOptions?.visibilityTimeoutSec ?? receiveOptions?.sleepSeconds ?? receiveOptions?.sleep_seconds,
        defaultVt,
        false,
      );
      const rows = await executor.unsafe<Record<string, unknown>[]>(PGMQ_SQL.readBatch, [
        queueName,
        vtSec,
        maxMessages,
      ]);
      return rows.map(decodePgmqRow);
    },
    async ack(messageId: string | number): Promise<boolean> {
      const id = normalizePgmqMessageId(messageId);
      const rows = await executor.unsafe<Record<string, unknown>[]>(PGMQ_SQL.delete, [
        queueName,
        id,
      ]);
      return Boolean(rows[0]?.["deleted"]);
    },
    async ackBatch(messageIds: readonly (string | number)[]): Promise<string[]> {
      if (messageIds.length === 0) return [];
      const normalized = messageIds.map(normalizePgmqMessageId);
      const rows = await executor.unsafe<Record<string, unknown>[]>(PGMQ_SQL.deleteBatch, [
        queueName,
        JSON.stringify(normalized),
      ]);
      return rows.map((row) => String(row["msg_id"]));
    },
    async fail(messageId: string | number, _failureOptions?: BunPgmqFailureOptions): Promise<boolean> {
      const id = normalizePgmqMessageId(messageId);
      const rows = await executor.unsafe<Record<string, unknown>[]>(PGMQ_SQL.archive, [
        queueName,
        id,
      ]);
      return Boolean(rows[0]?.["archived"]);
    },
    async failBatch(messageIds: readonly (string | number)[], _failureOptions?: BunPgmqFailureOptions): Promise<string[]> {
      if (messageIds.length === 0) return [];
      const normalized = messageIds.map(normalizePgmqMessageId);
      const rows = await executor.unsafe<Record<string, unknown>[]>(PGMQ_SQL.archiveBatch, [
        queueName,
        JSON.stringify(normalized),
      ]);
      return rows.map((row) => String(row["msg_id"]));
    },
    async release(messageId: string | number, releaseOptions?: BunPgmqReleaseOptions): Promise<void> {
      const id = normalizePgmqMessageId(messageId);
      const delayFromMs = releaseOptions?.delayMs !== undefined ? Math.ceil(releaseOptions.delayMs / 1000) : undefined;
      const sleepSec = normalizePgmqSeconds(
        releaseOptions?.sleepSeconds ?? releaseOptions?.sleep_seconds ?? delayFromMs,
        0,
        true,
      );
      const rows = await executor.unsafe<Record<string, unknown>[]>(PGMQ_SQL.setVt, [queueName, id, sleepSec]);
      if (rows.length !== 1 || String(rows[0]?.["msg_id"]) !== id) throw new Error("PGMQ_RELEASE_UNCONFIRMED");
    },
    async getSettings(): Promise<BunPgmqWorkerSettings> {
      return frozenSettings;
    },
  });
}

// ── 5ms Micro-Batched Ingression Producer (`pgmq.send_batch`) ───────────────

export interface MicroBatchPgmqProducerOptions {
  /** Maximum coalescing window in milliseconds before flushing (defaults to `5` ms, `1..1000`). */
  readonly flushIntervalMs?: number;
  /** Maximum messages per `send_batch` SQL call (defaults to `500`, `1..10000`). */
  readonly maxBatchSize?: number;
  /** Includes the batch currently waiting on the database. */
  readonly maxPending?: number;
  /** UTF-8 JSON bytes, including in-flight sends. Defaults to 16 MiB. */
  readonly maxPendingBytes?: number;
}

export interface MicroBatchPgmqProducerStats {
  readonly totalEnqueued: number;
  readonly totalBatchesFlushed: number;
  readonly pendingCount: number;
  readonly pendingBytes: number;
  readonly rejectedCount: number;
}

export interface MicroBatchPgmqProducer {
  enqueue(payload: unknown, delaySec?: number): Promise<string>;
  flush(): Promise<void>;
  stats(): MicroBatchPgmqProducerStats;
  close(): Promise<void>;
}

interface PendingMicroBatchItem {
  readonly encoded: string;
  readonly bytes: number;
  readonly delaySec: number;
  readonly resolve: (msgId: string) => void;
  readonly reject: (error: unknown) => void;
}

/**
 * Coalesces high-concurrency MQTT / producer writes within a 5ms window into
 * single-RTT `pgmq.send_batch` transactions, amortizing PostgreSQL WAL `fsync`
 * overhead across hundreds of messages while resolving per-message receipts only
 * after database commit.
 */
export function createMicroBatchPgmqProducer(
  target: Pick<BunPgmqQueuePort, "sendBatch">,
  options: MicroBatchPgmqProducerOptions = {},
): MicroBatchPgmqProducer {
  const flushIntervalMs = options.flushIntervalMs ?? 5;
  const maxBatchSize = options.maxBatchSize ?? 500;
  const maxPending = options.maxPending ?? maxBatchSize * 4;
  const maxPendingBytes = options.maxPendingBytes ?? 16 * 1024 * 1024;
  if (!Number.isSafeInteger(maxPending) || maxPending < 1 ||
      !Number.isSafeInteger(maxPendingBytes) || maxPendingBytes < 1) {
    throw new TypeError("MicroBatchPgmqProducer pending limits must be positive integers");
  }
  if (!Number.isSafeInteger(flushIntervalMs) || flushIntervalMs < 1 || flushIntervalMs > 1_000) {
    throw new TypeError("MicroBatchPgmqProducer flushIntervalMs must be between 1 and 1000");
  }
  if (!Number.isSafeInteger(maxBatchSize) || maxBatchSize < 1 || maxBatchSize > 10_000) {
    throw new TypeError("MicroBatchPgmqProducer maxBatchSize must be between 1 and 10000");
  }

  const queue: PendingMicroBatchItem[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let activeFlush: Promise<void> | undefined;
  let pendingCount = 0;
  let pendingBytes = 0;
  let rejectedCount = 0;
  let closed = false;
  let totalEnqueued = 0;
  let totalBatchesFlushed = 0;

  const drainPending = async (): Promise<void> => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    while (queue.length > 0) {
      const leadDelay = queue[0]!.delaySec;
      let size = 1;
      while (size < maxBatchSize && queue[size]?.delaySec === leadDelay) size++;
      const chunk = queue.splice(0, size);
      try {
        const ids = await target.sendBatch(
          chunk.map((item): unknown => JSON.parse(item.encoded)),
          leadDelay,
        );
        if (ids.length !== chunk.length || ids.some((id) => !id) || new Set(ids).size !== ids.length) {
          throw new Error("PGMQ_SEND_UNCONFIRMED");
        }
        totalBatchesFlushed += 1;
        chunk.forEach((item, idx) => item.resolve(ids[idx]!));
      } catch (err) {
        for (const item of chunk) {
          item.reject(err);
        }
      } finally {
        pendingCount -= chunk.length;
        for (const item of chunk) pendingBytes -= item.bytes;
      }
    }
    activeFlush = undefined;
  };

  const triggerFlush = (): Promise<void> => {
    return activeFlush ??= Promise.resolve().then(drainPending);
  };

  return Object.freeze({
    async enqueue(payload: unknown, delaySec = 0): Promise<string> {
      if (closed) {
        throw new Error("MICRO_BATCH_PGMQ_PRODUCER_CLOSED");
      }
      const normalizedDelay = normalizePgmqSeconds(delaySec, 0, true);
      const encoded = JSON.stringify(payload ?? null);
      if (encoded === undefined) throw new TypeError("PGMQ message payload must be JSON-serializable");
      const bytes = Buffer.byteLength(encoded);
      if (pendingCount >= maxPending || bytes > maxPendingBytes - pendingBytes) {
        rejectedCount++;
        throw new Error("MICRO_BATCH_PGMQ_BACKPRESSURE");
      }
      pendingCount++;
      pendingBytes += bytes;
      totalEnqueued += 1;
      return new Promise<string>((resolve, reject) => {
        queue.push({ encoded, bytes, delaySec: normalizedDelay, resolve, reject });
        if (activeFlush) return;
        if (queue.length >= maxBatchSize || pendingCount === maxPending) {
          void triggerFlush();
        } else if (timer === undefined) {
          timer = setTimeout(() => {
            timer = undefined;
            void triggerFlush();
          }, flushIntervalMs);
        }
      });
    },
    flush(): Promise<void> {
      return triggerFlush();
    },
    stats(): MicroBatchPgmqProducerStats {
      return {
        totalEnqueued,
        totalBatchesFlushed,
        pendingCount,
        pendingBytes,
        rejectedCount,
      };
    },
    async close(): Promise<void> {
      closed = true;
      await triggerFlush();
    },
  });
}

// ── Share-Nothing Federated Sharded PG19 Queue Pool (`[pg_cell_1..N]`) ──────

export interface FederatedPgmqCellConfig {
  /** Stable shard identifier (e.g. `"cell1"`, `"cell2"`), prefixed onto leased message IDs. */
  readonly id: string;
  /** Independent NVMe PG19 primary/HA `Bun.sql` pool or compatible SQL executor. */
  readonly sql: SQL | PgmqSqlExecutor;
}

export interface FederatedPgmqSendOptions {
  /** Pins single sends to one cell's durable receipt ledger. Takes precedence over partitionKey. */
  readonly jobKey?: string;
  /**
   * Optional partition key (e.g. IoT `deviceId` or `tenantId`) hashed via FNV-1a
   * to keep related messages routed to the same healthy PG19 shard while
   * automatically failing over if that shard is quarantined.
   */
  readonly partitionKey?: string;
}

export interface FederatedPgmqMessage extends BunPgmqMessage {
  /** Composite shard-prefixed receipt ID (`"${cellId}:${rawMsgId}"`, e.g. `"cell2:88412"`). */
  readonly id: string;
  readonly cellId: string;
  readonly rawId: string;
}

export interface FederatedPgmqCellHealth {
  readonly id: string;
  readonly healthy: boolean;
  readonly quarantinedUntilMs: number;
  readonly bufferedMessages: number;
  readonly consecutiveErrors: number;
}

export interface FederatedPgmqQueuePortOptions {
  readonly queueName: string;
  readonly cells: readonly FederatedPgmqCellConfig[];
  readonly defaultVisibilityTimeoutSec?: number;
  readonly settings?: BunPgmqWorkerSettings;
  /**
   * Number of messages leased per `pgmq.read(queue, vt, batchSize)` SQL round-trip
   * on each shard during `receive()` fair polling (defaults to `50`, `1..1000`).
   */
  readonly readBatchSize?: number;
  /**
   * Duration in milliseconds a failing PG19 cell is quarantined during primary/standby
   * failover before automatically re-entering write & read rotation (defaults to `5000` ms).
   */
  readonly unhealthyCooldownMs?: number;
  /**
   * Optional micro-batch coalescing window in milliseconds for concurrent `ack()` calls
   * targeting the same shard (`0` executes immediate single/batch delete; defaults to `0`).
   */
  readonly ackBatchWindowMs?: number;
}

export interface FederatedPgmqQueuePort {
  readonly queueName: string;
  send(payload: unknown, delaySec?: number, routing?: FederatedPgmqSendOptions): Promise<string>;
  sendBatch(
    payloads: readonly unknown[],
    delaySec?: number,
    routing?: Omit<FederatedPgmqSendOptions, "jobKey">,
  ): Promise<string[]>;
  receive(options?: BunPgmqReceiveOptions): Promise<FederatedPgmqMessage | null>;
  ack(messageId: string | number): Promise<boolean>;
  ackBatch(messageIds: readonly (string | number)[]): Promise<string[]>;
  fail(messageId: string | number, options?: BunPgmqFailureOptions): Promise<boolean>;
  release(messageId: string | number, options?: BunPgmqReleaseOptions): Promise<void>;
  getSettings(): Promise<BunPgmqWorkerSettings>;
  cellHealth(): readonly FederatedPgmqCellHealth[];
  applyHighThroughputTuning(options?: PgmqHighThroughputTuningOptions): Promise<void>;
}

interface BufferedCellMessage {
  readonly message: FederatedPgmqMessage;
  readonly leaseExpiresAtMs: number;
}

interface CellRuntimeState {
  readonly id: string;
  readonly sql: PgmqSqlExecutor;
  readonly port: BunPgmqQueuePort;
  readonly buffer: BufferedCellMessage[];
  quarantinedUntilMs: number;
  consecutiveErrors: number;
  pendingAcks: Array<{
    readonly rawId: string;
    readonly resolve: (acked: boolean) => void;
    readonly reject: (err: unknown) => void;
  }>;
  ackTimer: ReturnType<typeof setTimeout> | undefined;
}

function fnv1aHash32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

// A disconnect or timeout may follow a successful COMMIT. Only retry errors
// explicitly indicating that the connection was refused before execution.
function refusedBeforeWrite(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error &&
    (error.code === "ECONNREFUSED" || error.code === "57P03");
}

function parseCellMessageId(compositeId: string | number): { cellId: string; rawId: string } {
  const text = String(compositeId).trim();
  const sep = text.indexOf(":");
  if (sep <= 0 || sep >= text.length - 1) {
    throw new TypeError(
      `Invalid federated PGMQ message id "${text}": expected "<cellId>:<msgId>"`,
    );
  }
  const cellId = text.slice(0, sep);
  const rawId = text.slice(sep + 1);
  if (!VALID_CELL_ID_RE.test(cellId)) {
    throw new TypeError(`Invalid federated PGMQ cellId "${cellId}"`);
  }
  return { cellId, rawId: normalizePgmqMessageId(rawId) };
}

/**
 * Share-Nothing Federated PG19 Queue Pool (`[pg_cell_1, ..., pg_cell_N]`):
 * - Independent cells keep `FOR UPDATE SKIP LOCKED` shard-local.
 * - Keyed retries always use the same ledger on a fixed topology. Unkeyed writes
 *   may fail over only when the connection was refused before execution.
 * - Fair-polls across shards using batched `pgmq.read(queue, vt, readBatchSize)` and routes
 *   `${cellId}:${msgId}` settlements back to the exact originating shard.
 */
export function createFederatedPgmqQueuePort(
  options: FederatedPgmqQueuePortOptions,
): FederatedPgmqQueuePort {
  const queueName = assertValidPgmqQueueName(options.queueName);
  if (!Array.isArray(options.cells) || options.cells.length === 0 || options.cells.length > 256) {
    throw new TypeError("createFederatedPgmqQueuePort requires between 1 and 256 PG19 cells");
  }
  const readBatchSize = options.readBatchSize ?? 50;
  const cooldownMs = options.unhealthyCooldownMs ?? 5_000;
  const ackWindowMs = options.ackBatchWindowMs ?? 0;
  if (!Number.isSafeInteger(readBatchSize) || readBatchSize < 1 || readBatchSize > 1_000) {
    throw new TypeError("FederatedPgmqQueuePort readBatchSize must be between 1 and 1000");
  }
  if (!Number.isSafeInteger(cooldownMs) || cooldownMs < 0 || cooldownMs > 300_000) {
    throw new TypeError("FederatedPgmqQueuePort unhealthyCooldownMs must be between 0 and 300000");
  }
  if (!Number.isSafeInteger(ackWindowMs) || ackWindowMs < 0 || ackWindowMs > 1_000) {
    throw new TypeError("FederatedPgmqQueuePort ackBatchWindowMs must be between 0 and 1000");
  }

  const defaultVt = normalizePgmqSeconds(
    options.defaultVisibilityTimeoutSec ?? options.settings?.default_visibility_timeout_sec,
    30,
    false,
  );
  const frozenSettings: BunPgmqWorkerSettings = Object.freeze({ ...(options.settings ?? {}) });

  const cells: CellRuntimeState[] = [];
  const cellsById = new Map<string, CellRuntimeState>();
  for (const cfg of options.cells) {
    const id = cfg.id?.trim();
    if (!id || !VALID_CELL_ID_RE.test(id)) {
      throw new TypeError(`Invalid federated PGMQ cell id "${String(cfg.id)}"`);
    }
    if (cellsById.has(id)) {
      throw new TypeError(`Duplicate federated PGMQ cell id "${id}"`);
    }
    const state: CellRuntimeState = {
      id,
      sql: cfg.sql as PgmqSqlExecutor,
      port: createBunPgmqQueuePort(cfg.sql, {
        queueName,
        defaultVisibilityTimeoutSec: defaultVt,
        settings: frozenSettings,
      }),
      buffer: [],
      quarantinedUntilMs: 0,
      consecutiveErrors: 0,
      pendingAcks: [],
      ackTimer: undefined,
    };
    cells.push(state);
    cellsById.set(id, state);
  }

  const pinnedCells = [...cells].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  let writeCursor = 0;
  let readCursor = 0;

  const markCellHealthy = (cell: CellRuntimeState): void => {
    cell.quarantinedUntilMs = 0;
    cell.consecutiveErrors = 0;
  };

  const quarantineCell = (cell: CellRuntimeState): void => {
    cell.consecutiveErrors += 1;
    cell.quarantinedUntilMs = Date.now() + cooldownMs;
  };

  const candidateWriteOrder = (partitionKey: string | undefined): CellRuntimeState[] => {
    const now = Date.now();
    const healthy = cells.filter((c) => c.quarantinedUntilMs <= now);
    const pool = healthy.length > 0 ? healthy : cells;
    const startIdx =
      partitionKey !== undefined && partitionKey.length > 0
        ? fnv1aHash32(partitionKey) % pool.length
        : (writeCursor++) % pool.length;
    const ordered: CellRuntimeState[] = [];
    for (let offset = 0; offset < pool.length; offset += 1) {
      ordered.push(pool[(startIdx + offset) % pool.length]!);
    }
    // Append currently quarantined cells at the tail as last-resort fallback if every healthy cell fails
    if (healthy.length > 0 && healthy.length < cells.length) {
      for (const c of cells) {
        if (c.quarantinedUntilMs > now) ordered.push(c);
      }
    }
    return ordered;
  };

  const popValidBufferedMessage = (cell: CellRuntimeState, nowMs: number): FederatedPgmqMessage | null => {
    while (cell.buffer.length > 0) {
      const head = cell.buffer.shift()!;
      // Guard: never hand out a prefetched message with <= 1s remaining before visibility expiry
      if (head.leaseExpiresAtMs > nowMs + 1_000) {
        return head.message;
      }
    }
    return null;
  };

  const flushCellAckWindow = async (cell: CellRuntimeState): Promise<void> => {
    cell.ackTimer = undefined;
    const batch = cell.pendingAcks.splice(0);
    if (batch.length === 0) return;
    try {
      const deletedSet = new Set(await cell.port.ackBatch(batch.map((item) => item.rawId)));
      markCellHealthy(cell);
      for (const item of batch) {
        item.resolve(deletedSet.has(item.rawId));
      }
    } catch (err) {
      quarantineCell(cell);
      for (const item of batch) {
        item.reject(err);
      }
    }
  };

  const getCellOrThrow = (cellId: string): CellRuntimeState => {
    const cell = cellsById.get(cellId);
    if (!cell) {
      throw new Error(`FEDERATED_PGMQ_CELL_UNKNOWN: "${cellId}"`);
    }
    return cell;
  };

  return Object.freeze({
    queueName,
    async send(
      payload: unknown,
      delaySec = 0,
      routing?: FederatedPgmqSendOptions,
    ): Promise<string> {
      const key = routing?.jobKey;
      const candidates = key === undefined
        ? candidateWriteOrder(routing?.partitionKey)
        : [pinnedCells[fnv1aHash32(key) % pinnedCells.length]!];
      let lastError: unknown;
      for (const cell of candidates) {
        try {
          const rawId = await cell.port.send(payload, delaySec, routing);
          markCellHealthy(cell);
          return `${cell.id}:${rawId}`;
        } catch (err) {
          if (!refusedBeforeWrite(err)) throw err;
          lastError = err;
          quarantineCell(cell);
        }
      }
      throw lastError ?? new Error("All federated PGMQ cells failed during send()");
    },
    async sendBatch(
      payloads: readonly unknown[],
      delaySec = 0,
      routing?: Omit<FederatedPgmqSendOptions, "jobKey">,
    ): Promise<string[]> {
      if (routing && "jobKey" in routing) throw new TypeError("jobKey requires a single send");
      const candidates = candidateWriteOrder(routing?.partitionKey);
      let lastError: unknown;
      for (const cell of candidates) {
        try {
          const rawIds = await cell.port.sendBatch(payloads, delaySec);
          markCellHealthy(cell);
          return rawIds.map((id) => `${cell.id}:${id}`);
        } catch (err) {
          if (!refusedBeforeWrite(err)) throw err;
          lastError = err;
          quarantineCell(cell);
        }
      }
      throw lastError ?? new Error("All federated PGMQ cells failed during sendBatch()");
    },
    async receive(receiveOptions?: BunPgmqReceiveOptions): Promise<FederatedPgmqMessage | null> {
      const prefetch = receiveOptions?.maxPrefetch ?? readBatchSize;
      if (!Number.isSafeInteger(prefetch) || prefetch < 1 || prefetch > 1000) {
        throw new TypeError("maxPrefetch must be between 1 and 1000");
      }
      const vtSec = normalizePgmqSeconds(
        receiveOptions?.visibilityTimeoutSec ?? receiveOptions?.sleepSeconds ?? receiveOptions?.sleep_seconds,
        defaultVt,
        false,
      );
      const nowMs = Date.now();
      const start = (readCursor++) % cells.length;

      // 1. Fairly check local prefetched buffers across cells first (0 SQL RTTs!)
      for (let offset = 0; offset < cells.length; offset += 1) {
        const cell = cells[(start + offset) % cells.length]!;
        const buffered = popValidBufferedMessage(cell, nowMs);
        if (buffered !== null) {
          return buffered;
        }
      }

      // 2. Poll healthy cells via single-RTT `pgmq.read(queue, vt, readBatchSize)`
      for (let offset = 0; offset < cells.length; offset += 1) {
        const cell = cells[(start + offset) % cells.length]!;
        if (cell.quarantinedUntilMs > Date.now()) continue;
        try {
          const leaseExpiresAtMs = Date.now() + vtSec * 1_000;
          const size = vtSec === 1 ? 1 : Math.min(readBatchSize, prefetch);
          const fetched = await cell.port.receiveBatch(size, { visibilityTimeoutSec: vtSec });
          markCellHealthy(cell);
          if (fetched.length === 0 || leaseExpiresAtMs <= Date.now()) continue;
          const wrapped: FederatedPgmqMessage[] = fetched.map((msg) => ({
            ...msg,
            id: `${cell.id}:${msg.id}`,
            cellId: cell.id,
            rawId: msg.id,
          }));
          const first = wrapped[0]!;
          for (let i = 1; i < wrapped.length; i += 1) {
            cell.buffer.push({ message: wrapped[i]!, leaseExpiresAtMs });
          }
          return first;
        } catch {
          quarantineCell(cell);
        }
      }
      return null;
    },
    async ack(messageId: string | number): Promise<boolean> {
      const { cellId, rawId } = parseCellMessageId(messageId);
      const cell = getCellOrThrow(cellId);
      if (ackWindowMs === 0) {
        try {
          const ok = await cell.port.ack(rawId);
          markCellHealthy(cell);
          return ok;
        } catch (err) {
          quarantineCell(cell);
          throw err;
        }
      }
      return new Promise<boolean>((resolve, reject) => {
        cell.pendingAcks.push({ rawId, resolve, reject });
        if (cell.pendingAcks.length >= readBatchSize) {
          if (cell.ackTimer !== undefined) clearTimeout(cell.ackTimer);
          void flushCellAckWindow(cell);
        } else if (cell.ackTimer === undefined) {
          cell.ackTimer = setTimeout(() => {
            void flushCellAckWindow(cell);
          }, ackWindowMs);
        }
      });
    },
    async ackBatch(messageIds: readonly (string | number)[]): Promise<string[]> {
      if (messageIds.length === 0) return [];
      const byCell = new Map<CellRuntimeState, string[]>();
      for (const id of messageIds) {
        const { cellId, rawId } = parseCellMessageId(id);
        const cell = getCellOrThrow(cellId);
        let list = byCell.get(cell);
        if (!list) {
          list = [];
          byCell.set(cell, list);
        }
        list.push(rawId);
      }
      const settled: string[] = [];
      for (const [cell, rawIds] of byCell) {
        const acked = await cell.port.ackBatch(rawIds);
        markCellHealthy(cell);
        for (const rawId of acked) {
          settled.push(`${cell.id}:${rawId}`);
        }
      }
      return settled;
    },
    async fail(messageId: string | number, failureOptions?: BunPgmqFailureOptions): Promise<boolean> {
      const { cellId, rawId } = parseCellMessageId(messageId);
      const cell = getCellOrThrow(cellId);
      const ok = await cell.port.fail(rawId, failureOptions);
      markCellHealthy(cell);
      return ok;
    },
    async release(messageId: string | number, releaseOptions?: BunPgmqReleaseOptions): Promise<void> {
      const { cellId, rawId } = parseCellMessageId(messageId);
      const cell = getCellOrThrow(cellId);
      await cell.port.release(rawId, releaseOptions);
      markCellHealthy(cell);
    },
    async getSettings(): Promise<BunPgmqWorkerSettings> {
      return frozenSettings;
    },
    cellHealth(): readonly FederatedPgmqCellHealth[] {
      const now = Date.now();
      return cells.map((c) => ({
        id: c.id,
        healthy: c.quarantinedUntilMs <= now,
        quarantinedUntilMs: c.quarantinedUntilMs,
        bufferedMessages: c.buffer.length,
        consecutiveErrors: c.consecutiveErrors,
      }));
    },
    async applyHighThroughputTuning(tuningOptions?: PgmqHighThroughputTuningOptions): Promise<void> {
      const ddl = renderPgmqHighThroughputTuningSql(queueName, tuningOptions);
      await Promise.all(cells.map((c) => c.sql.unsafe(ddl)));
    },
  });
}
