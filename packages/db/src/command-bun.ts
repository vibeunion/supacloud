import { SQL, type SQL as SQLType } from "bun";
import type { CommandDatabase } from "./command-adapter";

export interface BunSqlHostOptions {
  /** Environment used to resolve the platform-owned database connection. */
  env?: Record<string, string | undefined>;
  max?: number;
  connectionTimeout?: number;
  closeTimeout?: number;
  /**
   * Controls Bun PostgreSQL named prepared statement caching (Bun caches up to
   * 1,024 prepared statements per connection when `true`, the Bun default).
   * Set `false` (or `DATABASE_PREPARE=false`) when connecting through PgBouncer
   * transaction pooling with `max_prepared_statements = 0`.
   */
  prepare?: boolean;
}

export interface BunSqlHost {
  readonly pool: SQLType;
  readonly prepare: boolean;
  close(): Promise<void>;
}

function requiredEnvironment(env: Record<string, string | undefined>, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`Missing required database setting: ${name}`);
  return value;
}

function resolvePrepareOption(
  explicit: boolean | undefined,
  env: Record<string, string | undefined>,
): boolean {
  if (explicit !== undefined) return explicit;
  const raw = env["DATABASE_PREPARE"]?.trim().toLowerCase();
  if (!raw) return true;
  if (raw === "true" || raw === "1" || raw === "yes") return true;
  if (raw === "false" || raw === "0" || raw === "no") return false;
  throw new Error("Invalid DATABASE_PREPARE value: expected boolean");
}

function databaseConnection(env: Record<string, string | undefined>): SQLType.Options {
  const socket = env["DATABASE_SOCKET_PATH"]?.trim();
  const urlValue = env["DATABASE_URL"]?.trim();
  if (socket && urlValue) throw new Error("Conflicting database connection settings");
  if (socket) {
    return {
      adapter: "postgres",
      path: socket,
      database: requiredEnvironment(env, "DATABASE_NAME"),
      username: requiredEnvironment(env, "DATABASE_USER"),
    };
  }
  let url: URL;
  try { url = new URL(requiredEnvironment(env, "DATABASE_URL")); }
  catch { throw new Error("Invalid database URL"); }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new Error("Invalid database URL");
  }
  return {
    adapter: "postgres",
    url: url.href,
    hostname: url.hostname.replace(/^\[|\]$/g, ""),
    port: Number(url.port || 5432),
    username: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: decodeURIComponent(url.pathname.slice(1)),
  };
}

/**
 * Construct the platform-owned Bun SQL pool for an application host.
 * Applications receive the pool through their host composition root and never
 * need to read or parse database credentials themselves.
 */
export function createBunSqlHost(options: BunSqlHostOptions = {}): BunSqlHost {
  const env = options.env ?? (typeof process === "undefined" ? {} : process.env);
  const connection = databaseConnection(env);
  const prepare = resolvePrepareOption(options.prepare, env);
  const pool = new SQL({
    ...connection,
    max: options.max ?? 12,
    connectionTimeout: options.connectionTimeout ?? 5,
    prepare,
  });
  let closing: Promise<void> | undefined;
  return {
    pool,
    prepare,
    close: () => closing ??= pool.close({ timeout: options.closeTimeout ?? 5 }),
  };
}

/**
 * Frozen constant SQL templates for transaction-local PostgreSQL session state.
 * Keeping identical query strings guarantees deterministic hits in Bun's
 * per-connection prepared statement cache while scoping all GUCs strictly to
 * the enclosing `BEGIN ... COMMIT/ROLLBACK` block (`is_local = true`).
 */
export const BUN_SESSION_SQL = Object.freeze({
  setReadOnlyTransaction: "SET TRANSACTION READ ONLY",
  setJwtClaims: "SELECT set_config('request.jwt.claims', $1, true)",
  setTraceparent: "SELECT set_config('supacloud.traceparent', $1, true)",
  setStatementTimeout: "SELECT set_config('statement_timeout', $1, true)",
  setReadSessionContext:
    "SELECT set_config('statement_timeout', $1, true) AS timeout_cfg, set_config('supacloud.traceparent', $2, true) AS trace_cfg",
  setSessionContext:
    "SELECT CASE WHEN $1::text IS NOT NULL THEN set_config('statement_timeout', $1::text, true) END AS timeout_cfg, " +
    "CASE WHEN $2::text IS NOT NULL THEN set_config('request.jwt.claims', $2::text, true) END AS claims_cfg, " +
    "CASE WHEN $3::text IS NOT NULL THEN set_config('supacloud.traceparent', $3::text, true) END AS trace_cfg",
});

const VALID_PG_ROLE_IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

/** Validate a PostgreSQL role identifier and render a transaction-local `SET LOCAL ROLE` statement. */
export function renderSetLocalRoleSql(role: string): string {
  if (typeof role !== "string" || !VALID_PG_ROLE_IDENTIFIER_RE.test(role)) {
    throw new TypeError("Invalid PostgreSQL local role identifier");
  }
  return `SET LOCAL ROLE "${role}"`;
}

function normalizeStatementTimeoutMs(timeoutMs: number | undefined): string | undefined {
  if (timeoutMs === undefined) return undefined;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new TypeError("Invalid statement timeout: expected integer milliseconds between 1 and 2147483647");
  }
  return String(timeoutMs);
}

export interface SqlSpanRecord {
  operation: string;
  startTimeMs: number;
  endTimeMs: number;
  durationMs: number;
  ok: boolean;
  parameterCount: number;
  inTransaction: boolean;
  traceparent?: string;
}

export type SqlSpanObserver = (span: SqlSpanRecord) => void;

export interface BunCommandDatabaseOptions {
  /** Optional transaction-local `SET LOCAL ROLE "<role>"` applied inside `BEGIN ... COMMIT`. */
  readonly localRole?: string;
  /** Optional transaction-local `statement_timeout` (ms) bound via `set_config(..., true)`. */
  readonly statementTimeoutMs?: number;
  /** Optional transaction-local `request.jwt.claims` bound via `set_config(..., true)`. */
  readonly jwtClaims?: Record<string, unknown>;
  /** Optional W3C traceparent bound to `supacloud.traceparent` inside the transaction. */
  readonly traceparent?: string;
  /** Optional sanitized SQL span observer (emits only operation verb and timing, never SQL text or params). */
  readonly onSqlSpan?: SqlSpanObserver;
}

const VALID_TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i;

function normalizeSqlTraceparent(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim().toLowerCase();
  const match = VALID_TRACEPARENT_RE.exec(trimmed);
  if (!match || /^0+$/.test(match[1]!) || /^0+$/.test(match[2]!)) return undefined;
  return trimmed;
}

export function extractSqlOperation(sqlText: string): string {
  const match = /^\s*(?:\/\*[\s\S]*?\*\/\s*|--[^\n]*\n\s*)*([A-Za-z]+)/.exec(sqlText);
  const verb = match?.[1]?.toUpperCase();
  if (!verb) return "SQL";
  return ["SELECT", "INSERT", "UPDATE", "DELETE", "WITH", "CALL", "SET", "BEGIN", "COMMIT", "ROLLBACK"].includes(verb)
    ? verb
    : "SQL";
}

function emitSqlSpan(observer: SqlSpanObserver | undefined, span: SqlSpanRecord): void {
  if (!observer) return;
  try {
    observer(span);
  } catch {
    // Telemetry failures must never abort database queries.
  }
}

/** Validate and canonically serialize transaction-local PostgreSQL JWT claims. */
export function serializeJwtClaims(claims: Record<string, unknown>): string {
  if (claims === null || typeof claims !== "object" || Array.isArray(claims)) {
    throw new TypeError("JWT claims must be a plain object");
  }
  const encoded = JSON.stringify(claims);
  if (encoded === undefined || !encoded.startsWith("{")) {
    throw new TypeError("JWT claims could not be serialized");
  }
  return encoded;
}

/** Bind `request.jwt.claims` transaction-locally inside an already-open transaction. */
export async function bindTransactionJwtClaims(
  tx: { query(text: string, parameters?: readonly unknown[]): Promise<unknown> },
  claims: Record<string, unknown>,
): Promise<void> {
  const payload = serializeJwtClaims(claims);
  await tx.query(BUN_SESSION_SQL.setJwtClaims, [payload]);
}

/** The SQL pool owns one connection from BEGIN through COMMIT/ROLLBACK. */
export function createBunCommandDatabase(sql: SQL, options?: BunCommandDatabaseOptions): CommandDatabase {
  const localRoleSql = options?.localRole === undefined ? undefined : renderSetLocalRoleSql(options.localRole);
  const timeoutValue = normalizeStatementTimeoutMs(options?.statementTimeoutMs);
  const serializedClaims = options?.jwtClaims === undefined ? undefined : serializeJwtClaims(options.jwtClaims);
  const boundTraceparent = normalizeSqlTraceparent(options?.traceparent);
  const observer = options?.onSqlSpan;
  const gucCount =
    (timeoutValue !== undefined ? 1 : 0) +
    (serializedClaims !== undefined ? 1 : 0) +
    (boundTraceparent !== undefined ? 1 : 0);
  return {
    async transaction(run) {
      const result = await sql.begin(async (connection) => {
        if (localRoleSql !== undefined) {
          await connection.unsafe(localRoleSql);
        }
        if (gucCount >= 2) {
          await connection.unsafe(BUN_SESSION_SQL.setSessionContext, [
            timeoutValue ?? null,
            serializedClaims ?? null,
            boundTraceparent ?? null,
          ]);
        } else if (timeoutValue !== undefined) {
          await connection.unsafe(BUN_SESSION_SQL.setStatementTimeout, [timeoutValue]);
        } else if (serializedClaims !== undefined) {
          await connection.unsafe(BUN_SESSION_SQL.setJwtClaims, [serializedClaims]);
        } else if (boundTraceparent !== undefined) {
          await connection.unsafe(BUN_SESSION_SQL.setTraceparent, [boundTraceparent]);
        }
        return {
          value: await run({
            query: async (text, parameters = []) => {
              const startMs = Date.now();
              const startPerf = performance.now();
              let ok = false;
              try {
                const rows: unknown = await connection.unsafe<unknown>(text, [...parameters]);
                ok = true;
                return rows;
              } finally {
                const durationMs = Math.max(0, performance.now() - startPerf);
                emitSqlSpan(observer, {
                  operation: extractSqlOperation(text),
                  startTimeMs: startMs,
                  endTimeMs: startMs + durationMs,
                  durationMs,
                  ok,
                  parameterCount: parameters.length,
                  inTransaction: true,
                  ...(boundTraceparent ? { traceparent: boundTraceparent } : {}),
                });
              }
            },
          }),
        };
      });
      return result.value;
    },
  };
}

/** The driver owns a read-only transaction and enforces its statement timeout. */
export function createBunReadDatabase(
  pool: SQL,
  timeoutMs = 5_000,
  options?: { traceparent?: string; onSqlSpan?: SqlSpanObserver; localRole?: string },
) {
  const timeoutValue = normalizeStatementTimeoutMs(timeoutMs);
  if (timeoutValue === undefined) {
    throw new TypeError("Invalid read statement timeout");
  }
  const localRoleSql = options?.localRole === undefined ? undefined : renderSetLocalRoleSql(options.localRole);
  const admitted = new Map<string, Promise<string>>();
  const boundTraceparent = normalizeSqlTraceparent(options?.traceparent);
  const observer = options?.onSqlSpan;
  return Object.freeze({
    async query(text: string, parameters: readonly (string | number | boolean | null)[] = [], signal?: AbortSignal): Promise<unknown> {
      if (signal?.aborted) throw new Error("Read aborted");
      const { assertReadSql } = await import("./sql-analysis");
      let admission = admitted.get(text);
      if (!admission) {
        admission = assertReadSql(text);
        if (admitted.size >= 256) {
          const oldest = admitted.keys().next().value;
          if (oldest !== undefined) admitted.delete(oldest);
        }
        admitted.set(text, admission);
      }
      try { await admission; } catch (error) { admitted.delete(text); throw error; }
      return pool.begin(async (connection) => {
        await connection.unsafe(BUN_SESSION_SQL.setReadOnlyTransaction);
        if (localRoleSql !== undefined) {
          await connection.unsafe(localRoleSql);
        }
        if (boundTraceparent !== undefined) {
          await connection.unsafe(BUN_SESSION_SQL.setReadSessionContext, [timeoutValue, boundTraceparent]);
        } else {
          await connection.unsafe(BUN_SESSION_SQL.setStatementTimeout, [timeoutValue]);
        }
        if (signal?.aborted) throw new Error("Read aborted");
        const startMs = Date.now();
        const startPerf = performance.now();
        let ok = false;
        const pending = connection.unsafe<unknown>(text, [...parameters]);
        const abort = () => pending.cancel();
        signal?.addEventListener("abort", abort, { once: true });
        try {
          const rows: unknown = await pending;
          if (signal?.aborted) throw new Error("Read aborted");
          ok = true;
          return rows;
        } finally {
          signal?.removeEventListener("abort", abort);
          const durationMs = Math.max(0, performance.now() - startPerf);
          emitSqlSpan(observer, {
            operation: extractSqlOperation(text),
            startTimeMs: startMs,
            endTimeMs: startMs + durationMs,
            durationMs,
            ok,
            parameterCount: parameters.length,
            inTransaction: true,
            ...(boundTraceparent ? { traceparent: boundTraceparent } : {}),
          });
        }
      });
    },
  });
}

export interface BunReadDatabasePort {
  query(
    text: string,
    parameters?: readonly (string | number | boolean | null)[],
    signal?: AbortSignal,
  ): Promise<unknown>;
}

export interface CompiledReadQueryOptions<
  TParams extends readonly (string | number | boolean | null)[] = readonly (string | number | boolean | null)[],
> {
  readonly sql: string;
  /** Optional static AOT response serializer converting raw `Bun.sql` rows straight to JSON without ORM hydration. */
  readonly serializeRows?: (rows: readonly Record<string, unknown>[], normalize?: boolean) => string | undefined;
  readonly normalize?: boolean;
  readonly _phantomParams?: TParams;
}

export interface CompiledReadQueryHandle<
  TParams extends readonly (string | number | boolean | null)[] = readonly (string | number | boolean | null)[],
> {
  readonly sql: string;
  warmup(): Promise<void>;
  execute(parameters?: TParams, signal?: AbortSignal): Promise<readonly Record<string, unknown>[]>;
  executeJson(parameters?: TParams, signal?: AbortSignal): Promise<string>;
}

/**
 * Pre-validates a static read SQL statement once and optionally pipes `Bun.sql`
 * result rows straight through a compile-time AOT JSON serializer without ORM hydration.
 */
export function createCompiledReadQuery<
  TParams extends readonly (string | number | boolean | null)[] = readonly (string | number | boolean | null)[],
>(
  readDb: BunReadDatabasePort,
  options: CompiledReadQueryOptions<TParams>,
): CompiledReadQueryHandle<TParams> {
  const frozenSql = options.sql.trim();
  if (!frozenSql) {
    throw new TypeError("CompiledReadQuery sql cannot be empty");
  }
  const shouldNormalize = options.normalize ?? true;
  let warmupPromise: Promise<void> | undefined;
  const ensureAdmitted = () => {
    warmupPromise ??= (async () => {
      const { assertReadSql } = await import("./sql-analysis");
      await assertReadSql(frozenSql);
    })();
    return warmupPromise;
  };
  return Object.freeze({
    sql: frozenSql,
    warmup: () => ensureAdmitted(),
    async execute(parameters?: TParams, signal?: AbortSignal) {
      await ensureAdmitted();
      const rows = await readDb.query(frozenSql, parameters ?? [], signal);
      if (!Array.isArray(rows)) {
        throw new Error("CompiledReadQuery expected row array result");
      }
      return rows as readonly Record<string, unknown>[];
    },
    async executeJson(parameters?: TParams, signal?: AbortSignal): Promise<string> {
      const rows = await this.execute(parameters, signal);
      if (options.serializeRows) {
        const serialized = options.serializeRows(rows, shouldNormalize);
        if (serialized === undefined) {
          throw new Error("CompiledReadQuery response serialization failed schema check");
        }
        return serialized;
      }
      return JSON.stringify(rows);
    },
  });
}

/**
 * Frozen constant SQL templates for PostgreSQL PGMQ queue operations.
 * Matches `@supacloud/host` `GovernedWorkerQueuePort` structurally without
 * introducing a reverse package dependency from `@supacloud/db` to `@supacloud/host`.
 */
export const PGMQ_SQL = Object.freeze({
  send: "SELECT pgmq.send($1::text, $2::text::jsonb, $3::integer) AS msg_id",
  read: `SELECT msg_id::text AS msg_id,
       read_ct,
       enqueued_at::text AS enqueued_at,
       vt::text AS vt,
       message::text AS message_json
  FROM pgmq.read($1::text, $2::integer, 1)`,
  delete: "SELECT pgmq.delete($1::text, $2::bigint) AS deleted",
  archive: "SELECT pgmq.archive($1::text, $2::bigint) AS archived",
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
  send(payload: unknown, delaySec?: number): Promise<string>;
  receive(options?: BunPgmqReceiveOptions): Promise<BunPgmqMessage | null>;
  ack(messageId: string | number): Promise<boolean>;
  fail(messageId: string | number, options?: BunPgmqFailureOptions): Promise<boolean>;
  release(messageId: string | number, options?: BunPgmqReleaseOptions): Promise<void>;
  getSettings(): Promise<BunPgmqWorkerSettings>;
}

const VALID_PGMQ_QUEUE_NAME_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,47}$/;

function normalizePgmqMessageId(messageId: string | number): string {
  const normalized = typeof messageId === "number" ? String(messageId) : messageId.trim();
  if (!/^[0-9]+$/.test(normalized)) {
    throw new TypeError("Invalid PGMQ message id: expected unsigned integer");
  }
  return normalized;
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

/**
 * Create a `Bun.sql`-backed PGMQ queue adapter using frozen `PGMQ_SQL` templates.
 * Structurally implements `@supacloud/host` `GovernedWorkerQueuePort`.
 */
export function createBunPgmqQueuePort(
  sql: SQL,
  options: BunPgmqQueuePortOptions,
): BunPgmqQueuePort {
  const queueName = options.queueName?.trim();
  if (!queueName || !VALID_PGMQ_QUEUE_NAME_RE.test(queueName)) {
    throw new TypeError("Invalid PGMQ queueName");
  }
  const defaultVt = normalizePgmqSeconds(
    options.defaultVisibilityTimeoutSec ?? options.settings?.default_visibility_timeout_sec,
    30,
    false,
  );
  const frozenSettings: BunPgmqWorkerSettings = Object.freeze({ ...(options.settings ?? {}) });

  return Object.freeze({
    queueName,
    async send(payload: unknown, delaySec = 0): Promise<string> {
      const normalizedDelay = normalizePgmqSeconds(delaySec, 0, true);
      const serialized = JSON.stringify(payload ?? null);
      if (serialized === undefined) {
        throw new TypeError("PGMQ message payload must be JSON-serializable");
      }
      const rows = await sql.unsafe<Record<string, unknown>[]>(PGMQ_SQL.send, [
        queueName,
        serialized,
        normalizedDelay,
      ]);
      const msgId = rows[0]?.["msg_id"];
      if (msgId === undefined || msgId === null) {
        throw new Error("PGMQ send did not return msg_id");
      }
      return String(msgId);
    },
    async receive(receiveOptions?: BunPgmqReceiveOptions): Promise<BunPgmqMessage | null> {
      const vtSec = normalizePgmqSeconds(
        receiveOptions?.visibilityTimeoutSec ?? receiveOptions?.sleepSeconds ?? receiveOptions?.sleep_seconds,
        defaultVt,
        false,
      );
      const rows = await sql.unsafe<Record<string, unknown>[]>(PGMQ_SQL.read, [
        queueName,
        vtSec,
      ]);
      const row = rows[0];
      if (!row) return null;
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
    },
    async ack(messageId: string | number): Promise<boolean> {
      const id = normalizePgmqMessageId(messageId);
      const rows = await sql.unsafe<Record<string, unknown>[]>(PGMQ_SQL.delete, [
        queueName,
        id,
      ]);
      return Boolean(rows[0]?.["deleted"]);
    },
    async fail(messageId: string | number, _failureOptions?: BunPgmqFailureOptions): Promise<boolean> {
      const id = normalizePgmqMessageId(messageId);
      const rows = await sql.unsafe<Record<string, unknown>[]>(PGMQ_SQL.archive, [
        queueName,
        id,
      ]);
      return Boolean(rows[0]?.["archived"]);
    },
    async release(messageId: string | number, releaseOptions?: BunPgmqReleaseOptions): Promise<void> {
      const id = normalizePgmqMessageId(messageId);
      const delayFromMs = releaseOptions?.delayMs !== undefined ? Math.ceil(releaseOptions.delayMs / 1000) : undefined;
      const sleepSec = normalizePgmqSeconds(
        releaseOptions?.sleepSeconds ?? releaseOptions?.sleep_seconds ?? delayFromMs,
        0,
        true,
      );
      await sql.unsafe<Record<string, unknown>[]>(PGMQ_SQL.setVt, [queueName, id, sleepSec]);
    },
    async getSettings(): Promise<BunPgmqWorkerSettings> {
      return frozenSettings;
    },
  });
}
