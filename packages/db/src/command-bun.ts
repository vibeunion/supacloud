import { SQL, type SQL as SQLType } from "bun";
import type { CommandDatabase } from "./command-adapter";

export interface BunSqlHostOptions {
  /** Environment used to resolve the platform-owned database connection. */
  env?: Record<string, string | undefined>;
  max?: number;
  connectionTimeout?: number;
  closeTimeout?: number;
}

export interface BunSqlHost {
  readonly pool: SQLType;
  close(): Promise<void>;
}

function requiredEnvironment(env: Record<string, string | undefined>, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`Missing required database setting: ${name}`);
  return value;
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
  const pool = new SQL({
    ...connection,
    max: options.max ?? 12,
    connectionTimeout: options.connectionTimeout ?? 5,
  });
  let closing: Promise<void> | undefined;
  return {
    pool,
    close: () => closing ??= pool.close({ timeout: options.closeTimeout ?? 5 }),
  };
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
  await tx.query("SELECT set_config('request.jwt.claims', $1, true)", [payload]);
}

/** The SQL pool owns one connection from BEGIN through COMMIT/ROLLBACK. */
export function createBunCommandDatabase(sql: SQL, options?: BunCommandDatabaseOptions): CommandDatabase {
  const serializedClaims = options?.jwtClaims === undefined ? undefined : serializeJwtClaims(options.jwtClaims);
  const boundTraceparent = normalizeSqlTraceparent(options?.traceparent);
  const observer = options?.onSqlSpan;
  return {
    async transaction(run) {
      const result = await sql.begin(async (connection) => {
        if (serializedClaims !== undefined) {
          await connection.unsafe("SELECT set_config('request.jwt.claims', $1, true)", [serializedClaims]);
        }
        if (boundTraceparent !== undefined) {
          await connection.unsafe("SELECT set_config('supacloud.traceparent', $1, true)", [boundTraceparent]);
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
  options?: { traceparent?: string; onSqlSpan?: SqlSpanObserver },
) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new TypeError("Invalid read statement timeout");
  }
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
        await connection.unsafe("SET TRANSACTION READ ONLY");
        await connection`SELECT set_config('statement_timeout', ${String(timeoutMs)}, true)`;
        if (boundTraceparent !== undefined) {
          await connection`SELECT set_config('supacloud.traceparent', ${boundTraceparent}, true)`;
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
