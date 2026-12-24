import { createHash } from "node:crypto";
import { SQL, type SQL as SQLType } from "bun";
import type { CommandDatabase } from "./command-adapter";

export interface BunSqlHostSettings {
  readonly database: string;
  readonly max: number;
  readonly idleTimeout: number;
  readonly maxLifetime: number;
  readonly connectionTimeout: number;
  readonly closeTimeout: number;
  readonly prepare: boolean;
}

export interface BunSqlHostOptions {
  /** Environment used to resolve the platform-owned database connection. */
  env?: Record<string, string | undefined>;
  /**
   * Expected PostgreSQL database name (falls back to
   * `SUPACLOUD_DB_EXPECTED_DATABASE`). When set, startup fails if the resolved
   * URL or Unix-socket database name does not match exactly.
   */
  expectedDatabase?: string;
  /**
   * Additional URL query parameter keys permitted beyond the built-in safe
   * allowlist (`sslmode`, `application_name`, `connect_timeout`).
   */
  allowedQueryParams?: readonly string[];
  max?: number;
  connectionTimeout?: number;
  /**
   * Seconds an unused pooled connection may remain open before Bun closes it.
   * Defaults to 60 seconds so idle application processes do not retain
   * PostgreSQL connection slots indefinitely. Set `0` to disable.
   */
  idleTimeout?: number;
  /**
   * Seconds before an idle pooled connection is retired regardless of reuse.
   * Defaults to 1,800 seconds (30 minutes). Set `0` to disable.
   */
  maxLifetime?: number;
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
  readonly settings: BunSqlHostSettings;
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

const DEFAULT_SQL_POOL_MAX = 12;
const DEFAULT_SQL_POOL_IDLE_TIMEOUT_SECONDS = 60;
const DEFAULT_SQL_POOL_MAX_LIFETIME_SECONDS = 1_800;
const DEFAULT_SQL_POOL_CONNECTION_TIMEOUT_SECONDS = 5;
const DEFAULT_SQL_POOL_CLOSE_TIMEOUT_SECONDS = 5;

const DEFAULT_ALLOWED_URL_QUERY_PARAMS = new Set([
  "sslmode",
  "application_name",
  "connect_timeout",
]);
const ALLOWED_PG_SSLMODES = new Set([
  "disable",
  "allow",
  "prefer",
  "require",
  "verify-ca",
  "verify-full",
]);
const QUERY_KEY_RE = /^[a-z0-9_]+$/;
const INT_STRING_RE = /^-?\d+$/;
const UINT_STRING_RE = /^\d+$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

function utf8ByteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function validateDatabaseIdentifier(value: string, label: string): string {
  if (
    value.length === 0
    || utf8ByteLength(value) > 63
    || value.includes("/")
    || CONTROL_CHAR_RE.test(value)
  ) {
    throw new Error(`Invalid ${label}`);
  }
  return value;
}

function resolvePoolIntOption(
  name: string,
  explicit: number | undefined,
  env: Record<string, string | undefined>,
  envKey: string,
  fallback: number,
  min: number,
  max: number,
): number {
  let value: number;
  if (explicit !== undefined) {
    value = explicit;
  } else {
    const raw = env[envKey]?.trim();
    if (!raw) {
      return fallback;
    }
    if (!INT_STRING_RE.test(raw)) {
      throw new Error(`Invalid ${name}: expected integer between ${min} and ${max}`);
    }
    value = Number(raw);
  }
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`Invalid ${name}: expected integer between ${min} and ${max}`);
  }
  return value;
}

function parseShutdownBudget(
  env: Record<string, string | undefined>,
): { maxCloseSec: number; defaultCloseSec: number } | undefined {
  const raw = env["SHUTDOWN_TIMEOUT_MS"]?.trim();
  if (!raw) return undefined;
  if (!UINT_STRING_RE.test(raw)) {
    throw new Error("Invalid SHUTDOWN_TIMEOUT_MS: expected integer milliseconds between 1 and 300000");
  }
  const ms = Number(raw);
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > 300_000) {
    throw new Error("Invalid SHUTDOWN_TIMEOUT_MS: expected integer milliseconds between 1 and 300000");
  }
  return {
    maxCloseSec: Math.max(1, Math.floor(ms / 1000) - 1),
    defaultCloseSec: Math.max(1, Math.min(30, Math.floor(ms / 2000))),
  };
}

function resolveCloseTimeout(
  explicit: number | undefined,
  env: Record<string, string | undefined>,
): number {
  const shutdownBudget = parseShutdownBudget(env);
  const fallback = shutdownBudget?.defaultCloseSec ?? DEFAULT_SQL_POOL_CLOSE_TIMEOUT_SECONDS;
  const resolved = resolvePoolIntOption(
    "closeTimeout",
    explicit,
    env,
    "SUPACLOUD_DB_CLOSE_TIMEOUT",
    fallback,
    0,
    300,
  );
  if (shutdownBudget !== undefined && resolved > 0) {
    return Math.min(resolved, shutdownBudget.maxCloseSec);
  }
  return resolved;
}

function buildAllowedQueryParams(extra: readonly string[] | undefined): Set<string> {
  if (!extra || extra.length === 0) return DEFAULT_ALLOWED_URL_QUERY_PARAMS;
  const allowed = new Set(DEFAULT_ALLOWED_URL_QUERY_PARAMS);
  for (const rawKey of extra) {
    const key = rawKey.trim().toLowerCase();
    if (!QUERY_KEY_RE.test(key)) {
      throw new Error(`Invalid allowedQueryParams entry: "${rawKey}"`);
    }
    allowed.add(key);
  }
  return allowed;
}

function databaseConnection(
  env: Record<string, string | undefined>,
  options: Pick<BunSqlHostOptions, "expectedDatabase" | "allowedQueryParams">,
): { connection: SQLType.Options; database: string } {
  const socket = env["DATABASE_SOCKET_PATH"]?.trim();
  const urlValue = env["DATABASE_URL"]?.trim();
  if (socket && urlValue) throw new Error("Conflicting database connection settings");
  const expected = options.expectedDatabase?.trim() || env["SUPACLOUD_DB_EXPECTED_DATABASE"]?.trim();

  if (socket) {
    const database = validateDatabaseIdentifier(requiredEnvironment(env, "DATABASE_NAME"), "database name");
    const username = validateDatabaseIdentifier(requiredEnvironment(env, "DATABASE_USER"), "database user");
    if (expected && database !== expected) {
      throw new Error(`Database name mismatch: expected "${expected}"`);
    }
    return {
      database,
      connection: {
        adapter: "postgres",
        path: socket,
        database,
        username,
      },
    };
  }

  let url: URL;
  try { url = new URL(requiredEnvironment(env, "DATABASE_URL")); }
  catch { throw new Error("Invalid database URL"); }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new Error("Invalid database URL");
  }
  if (url.hash) {
    throw new Error("Invalid database URL: fragment is not allowed");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (!hostname) {
    throw new Error("Invalid database URL: missing hostname");
  }
  let port = 5432;
  if (url.port) {
    if (!UINT_STRING_RE.test(url.port)) {
      throw new Error("Invalid database URL: invalid port");
    }
    port = Number(url.port);
    if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
      throw new Error("Invalid database URL: invalid port");
    }
  }
  let database: string;
  try {
    database = decodeURIComponent(url.pathname.slice(1)).trim();
    validateDatabaseIdentifier(database, "database name");
  } catch {
    throw new Error("Invalid database URL: missing or invalid database name");
  }

  const allowedParams = buildAllowedQueryParams(options.allowedQueryParams);
  for (const [key, value] of url.searchParams.entries()) {
    const lowerKey = key.toLowerCase();
    if (!allowedParams.has(lowerKey)) {
      throw new Error(`Invalid database URL: disallowed query parameter "${key}"`);
    }
    if (lowerKey === "sslmode" && !ALLOWED_PG_SSLMODES.has(value.toLowerCase())) {
      throw new Error("Invalid database URL: invalid sslmode");
    }
    if (lowerKey === "connect_timeout") {
      if (!UINT_STRING_RE.test(value)) {
        throw new Error("Invalid database URL: invalid connect_timeout");
      }
      const timeoutSec = Number(value);
      if (!Number.isSafeInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > 300) {
        throw new Error("Invalid database URL: invalid connect_timeout");
      }
    }
    if (lowerKey === "application_name") {
      if (value.length === 0 || utf8ByteLength(value) > 63 || CONTROL_CHAR_RE.test(value)) {
        throw new Error("Invalid database URL: invalid application_name");
      }
    }
  }

  if (expected && database !== expected) {
    throw new Error(`Database name mismatch: expected "${expected}"`);
  }

  return {
    database,
    connection: {
      adapter: "postgres",
      url: url.href,
      hostname,
      port,
      username: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
      database,
    },
  };
}

/**
 * Construct the platform-owned Bun SQL pool for an application host.
 * Applications receive the pool through their host composition root and never
 * need to read or parse database credentials themselves.
 */
export function createBunSqlHost(options: BunSqlHostOptions = {}): BunSqlHost {
  const env = options.env ?? (typeof process === "undefined" ? {} : process.env);
  const { connection, database } = databaseConnection(env, options);
  const prepare = resolvePrepareOption(options.prepare, env);
  const max = resolvePoolIntOption(
    "max",
    options.max,
    env,
    "SUPACLOUD_DB_POOL_MAX",
    DEFAULT_SQL_POOL_MAX,
    1,
    100,
  );
  const idleTimeout = resolvePoolIntOption(
    "idleTimeout",
    options.idleTimeout,
    env,
    "SUPACLOUD_DB_IDLE_TIMEOUT",
    DEFAULT_SQL_POOL_IDLE_TIMEOUT_SECONDS,
    0,
    86_400,
  );
  const maxLifetime = resolvePoolIntOption(
    "maxLifetime",
    options.maxLifetime,
    env,
    "SUPACLOUD_DB_MAX_LIFETIME",
    DEFAULT_SQL_POOL_MAX_LIFETIME_SECONDS,
    0,
    86_400,
  );
  const connectionTimeout = resolvePoolIntOption(
    "connectionTimeout",
    options.connectionTimeout,
    env,
    "SUPACLOUD_DB_CONNECTION_TIMEOUT",
    DEFAULT_SQL_POOL_CONNECTION_TIMEOUT_SECONDS,
    1,
    300,
  );
  const closeTimeout = resolveCloseTimeout(options.closeTimeout, env);
  const pool = new SQL({
    ...connection,
    max,
    idleTimeout,
    maxLifetime,
    connectionTimeout,
    prepare,
  });
  const settings: BunSqlHostSettings = Object.freeze({
    database,
    max,
    idleTimeout,
    maxLifetime,
    connectionTimeout,
    closeTimeout,
    prepare,
  });
  let closing: Promise<void> | undefined;
  return {
    pool,
    prepare,
    settings,
    close: () => closing ??= pool.close({ timeout: closeTimeout }),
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

type StaticSqlToken = {
  readonly kind: "word" | "ident" | "literal" | "symbol";
  readonly upper: string;
  readonly depth: number;
};

const STATIC_READ_ROOT_KEYWORDS = new Set(["SELECT", "VALUES", "TABLE"]);

const FORBIDDEN_READ_SQL_KEYWORDS = new Set([
  "INSERT",
  "UPDATE",
  "DELETE",
  "MERGE",
  "UPSERT",
  "INTO",
  "CREATE",
  "ALTER",
  "DROP",
  "TRUNCATE",
  "GRANT",
  "REVOKE",
  "COPY",
  "CALL",
  "DO",
  "EXECUTE",
  "PREPARE",
  "DEALLOCATE",
  "SET",
  "RESET",
  "DISCARD",
  "VACUUM",
  "ANALYZE",
  "CLUSTER",
  "REINDEX",
  "REFRESH",
  "LOCK",
  "LISTEN",
  "NOTIFY",
  "UNLISTEN",
  "LOAD",
  "COMMENT",
  "REASSIGN",
  "CHECKPOINT",
  "BEGIN",
  "COMMIT",
  "ROLLBACK",
  "SAVEPOINT",
  "RELEASE",
]);

function lexStaticSql(sql: string): StaticSqlToken[] {
  const tokens: StaticSqlToken[] = [];
  const len = sql.length;
  let i = 0;
  let depth = 0;

  while (i < len) {
    const ch = sql.charCodeAt(i);
    // Whitespace
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 12) {
      i += 1;
      continue;
    }
    // Line comment `-- ...`
    if (ch === 45 && sql.charCodeAt(i + 1) === 45) {
      i += 2;
      while (i < len && sql.charCodeAt(i) !== 10) i += 1;
      continue;
    }
    // Nested block comment `/* ... */`
    if (ch === 47 && sql.charCodeAt(i + 1) === 42) {
      let commentDepth = 1;
      i += 2;
      while (i < len && commentDepth > 0) {
        if (sql.charCodeAt(i) === 47 && sql.charCodeAt(i + 1) === 42) {
          commentDepth += 1;
          i += 2;
        } else if (sql.charCodeAt(i) === 42 && sql.charCodeAt(i + 1) === 47) {
          commentDepth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      if (commentDepth !== 0) throw new Error("Expected one read statement");
      continue;
    }
    // Escape string literal `E'...'` or `e'...'`
    if ((ch === 69 || ch === 101) && sql.charCodeAt(i + 1) === 39) {
      i += 2;
      let closed = false;
      while (i < len) {
        const c = sql.charCodeAt(i);
        if (c === 92) {
          i += 2;
          continue;
        }
        if (c === 39) {
          if (sql.charCodeAt(i + 1) === 39) {
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) throw new Error("Expected one read statement");
      tokens.push({ kind: "literal", upper: "?", depth });
      continue;
    }
    // Standard single-quoted string `'...'`
    if (ch === 39) {
      i += 1;
      let closed = false;
      while (i < len) {
        if (sql.charCodeAt(i) === 39) {
          if (sql.charCodeAt(i + 1) === 39) {
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) throw new Error("Expected one read statement");
      tokens.push({ kind: "literal", upper: "?", depth });
      continue;
    }
    // Double-quoted identifier `"..."`
    if (ch === 34) {
      const start = i;
      i += 1;
      let closed = false;
      while (i < len) {
        if (sql.charCodeAt(i) === 34) {
          if (sql.charCodeAt(i + 1) === 34) {
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) throw new Error("Expected one read statement");
      tokens.push({ kind: "ident", upper: sql.slice(start, i), depth });
      continue;
    }
    // Dollar-quoted string `$tag$...$tag$` or positional parameter `$1`
    if (ch === 36) {
      const rest = sql.slice(i);
      const paramMatch = /^\$[0-9]+/.exec(rest);
      if (paramMatch) {
        tokens.push({ kind: "literal", upper: paramMatch[0], depth });
        i += paramMatch[0].length;
        continue;
      }
      const tagMatch = /^\$(?:[A-Za-z_\x80-\xff][A-Za-z0-9_\x80-\xff]*)?\$/.exec(rest);
      if (tagMatch) {
        const delimiter = tagMatch[0];
        const closeIdx = sql.indexOf(delimiter, i + delimiter.length);
        if (closeIdx === -1) throw new Error("Expected one read statement");
        i = closeIdx + delimiter.length;
        tokens.push({ kind: "literal", upper: "?", depth });
        continue;
      }
    }
    if (ch === 40) {
      tokens.push({ kind: "symbol", upper: "(", depth });
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === 41) {
      if (depth <= 0) throw new Error("Expected one read statement");
      depth -= 1;
      tokens.push({ kind: "symbol", upper: ")", depth });
      i += 1;
      continue;
    }
    if (ch === 59) {
      tokens.push({ kind: "symbol", upper: ";", depth });
      i += 1;
      continue;
    }
    // Numeric literal
    if (ch >= 48 && ch <= 57) {
      i += 1;
      while (i < len) {
        const c = sql.charCodeAt(i);
        if ((c >= 48 && c <= 57) || c === 46 || c === 95 || c === 101 || c === 69) {
          i += 1;
        } else {
          break;
        }
      }
      tokens.push({ kind: "literal", upper: "?", depth });
      continue;
    }
    // Bare word / keyword
    if ((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 95 || ch >= 128) {
      const start = i;
      i += 1;
      while (i < len) {
        const c = sql.charCodeAt(i);
        if (
          (c >= 65 && c <= 90)
          || (c >= 97 && c <= 122)
          || (c >= 48 && c <= 57)
          || c === 95
          || c === 36
          || c >= 128
        ) {
          i += 1;
        } else {
          break;
        }
      }
      tokens.push({ kind: "word", upper: sql.slice(start, i).toUpperCase(), depth });
      continue;
    }
    tokens.push({ kind: "symbol", upper: sql[i]!, depth });
    i += 1;
  }

  if (depth !== 0) {
    throw new Error("Expected one read statement");
  }
  return tokens;
}

function resolveWithMainStatementKeyword(tokens: readonly StaticSqlToken[], startIdx: number): string | undefined {
  const rootDepth = tokens[startIdx]!.depth;
  let idx = startIdx + 1;
  if (tokens[idx]?.kind === "word" && tokens[idx]!.upper === "RECURSIVE" && tokens[idx]!.depth === rootDepth) {
    idx += 1;
  }
  while (idx < tokens.length) {
    // Expect CTE name (word or quoted identifier)
    const nameTok = tokens[idx];
    if (!nameTok || nameTok.depth !== rootDepth || (nameTok.kind !== "word" && nameTok.kind !== "ident")) {
      return undefined;
    }
    idx += 1;
    // Optional CTE column list `(col1, col2)`
    if (tokens[idx]?.kind === "symbol" && tokens[idx]!.upper === "(" && tokens[idx]!.depth === rootDepth) {
      idx += 1;
      while (idx < tokens.length && !(tokens[idx]!.kind === "symbol" && tokens[idx]!.upper === ")" && tokens[idx]!.depth === rootDepth)) {
        idx += 1;
      }
      idx += 1;
    }
    if (tokens[idx]?.kind !== "word" || tokens[idx]!.upper !== "AS" || tokens[idx]!.depth !== rootDepth) {
      return undefined;
    }
    idx += 1;
    if (tokens[idx]?.kind === "word" && tokens[idx]!.upper === "NOT" && tokens[idx]!.depth === rootDepth) {
      idx += 1;
    }
    if (tokens[idx]?.kind === "word" && tokens[idx]!.upper === "MATERIALIZED" && tokens[idx]!.depth === rootDepth) {
      idx += 1;
    }
    if (tokens[idx]?.kind !== "symbol" || tokens[idx]!.upper !== "(" || tokens[idx]!.depth !== rootDepth) {
      return undefined;
    }
    idx += 1;
    while (idx < tokens.length && !(tokens[idx]!.kind === "symbol" && tokens[idx]!.upper === ")" && tokens[idx]!.depth === rootDepth)) {
      idx += 1;
    }
    if (idx >= tokens.length) return undefined;
    idx += 1; // consume closing `)`
    // Optional `SEARCH ...` / `CYCLE ...` PostgreSQL 14+ CTE clauses before `,` or main statement
    while (
      idx < tokens.length
      && tokens[idx]!.depth === rootDepth
      && tokens[idx]!.kind === "word"
      && (tokens[idx]!.upper === "SEARCH" || tokens[idx]!.upper === "CYCLE")
    ) {
      idx += 1;
      while (
        idx < tokens.length
        && !(
          tokens[idx]!.depth === rootDepth
          && ((tokens[idx]!.kind === "symbol" && tokens[idx]!.upper === ",")
            || (tokens[idx]!.kind === "word" && STATIC_READ_ROOT_KEYWORDS.has(tokens[idx]!.upper)))
        )
      ) {
        idx += 1;
      }
    }
    if (tokens[idx]?.kind === "symbol" && tokens[idx]!.upper === "," && tokens[idx]!.depth === rootDepth) {
      idx += 1;
      continue;
    }
    while (tokens[idx]?.kind === "symbol" && tokens[idx]!.upper === "(") {
      idx += 1;
    }
    return tokens[idx]?.kind === "word" ? tokens[idx]!.upper : undefined;
  }
  return undefined;
}

/**
 * Pure static zero-eval / zero-dynamic-import read-only SQL admission validator.
 * Rejects empty/multi-statement inputs, non-SELECT top-level queries, write CTEs,
 * `SELECT ... INTO`, and row-locking clauses (`FOR UPDATE`, `FOR NO KEY UPDATE`,
 * `FOR SHARE`, `FOR KEY SHARE`), returning a 16-hex SHA-256 structural fingerprint.
 * PostgreSQL `SET TRANSACTION READ ONLY` and least-privilege grants remain mandatory.
 */
export function assertStaticReadOnlySql(sql: string): string {
  const tokens = lexStaticSql(sql);
  while (tokens.length > 0 && tokens[tokens.length - 1]!.kind === "symbol" && tokens[tokens.length - 1]!.upper === ";") {
    tokens.pop();
  }
  if (tokens.length === 0 || tokens.some((tok) => tok.kind === "symbol" && tok.upper === ";")) {
    throw new Error("Expected one read statement");
  }

  let rootIdx = 0;
  while (tokens[rootIdx]?.kind === "symbol" && tokens[rootIdx]!.upper === "(") {
    rootIdx += 1;
  }
  const lead = tokens[rootIdx];
  if (!lead || lead.kind !== "word") {
    throw new Error("Expected SELECT");
  }
  if (lead.upper === "WITH") {
    const mainKeyword = resolveWithMainStatementKeyword(tokens, rootIdx);
    if (!mainKeyword || !STATIC_READ_ROOT_KEYWORDS.has(mainKeyword)) {
      throw new Error("Expected SELECT");
    }
  } else if (!STATIC_READ_ROOT_KEYWORDS.has(lead.upper)) {
    throw new Error("Expected SELECT");
  }

  for (let idx = 0; idx < tokens.length; idx += 1) {
    const tok = tokens[idx]!;
    if (tok.kind !== "word") continue;
    if (FORBIDDEN_READ_SQL_KEYWORDS.has(tok.upper)) {
      throw new Error("Mutating or locking SQL is not a read query");
    }
    if (tok.upper === "FOR") {
      const w1 = tokens[idx + 1];
      const w2 = tokens[idx + 2];
      const w3 = tokens[idx + 3];
      const isLocking =
        (w1?.kind === "word" && (w1.upper === "UPDATE" || w1.upper === "SHARE"))
        || (w1?.kind === "word" && w1.upper === "KEY" && w2?.kind === "word" && w2.upper === "SHARE")
        || (w1?.kind === "word" && w1.upper === "NO" && w2?.kind === "word" && w2.upper === "KEY" && w3?.kind === "word" && w3.upper === "UPDATE");
      if (isLocking) {
        throw new Error("Mutating or locking SQL is not a read query");
      }
    }
  }

  const normalized = tokens.map((tok) => tok.upper).join(" ");
  return createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

export type ReadSqlValidator = (sql: string) => string | Promise<string>;

/** The driver owns a read-only transaction and enforces its statement timeout. */
export function createBunReadDatabase(
  pool: SQL,
  timeoutMs = 5_000,
  options?: {
    traceparent?: string;
    onSqlSpan?: SqlSpanObserver;
    localRole?: string;
    jwtClaims?: Record<string, unknown>;
    /** Optional read-SQL admission validator override (defaults to zero-eval `assertStaticReadOnlySql`). */
    validateReadSql?: ReadSqlValidator;
  },
) {
  const timeoutValue = normalizeStatementTimeoutMs(timeoutMs);
  if (timeoutValue === undefined) {
    throw new TypeError("Invalid read statement timeout");
  }
  const localRoleSql = options?.localRole === undefined ? undefined : renderSetLocalRoleSql(options.localRole);
  const serializedClaims = options?.jwtClaims === undefined ? undefined : serializeJwtClaims(options.jwtClaims);
  const validateSql: ReadSqlValidator = options?.validateReadSql ?? assertStaticReadOnlySql;
  const admitted = new Map<string, Promise<string>>();
  const boundTraceparent = normalizeSqlTraceparent(options?.traceparent);
  const observer = options?.onSqlSpan;
  return Object.freeze({
    async query(text: string, parameters: readonly (string | number | boolean | null)[] = [], signal?: AbortSignal): Promise<unknown> {
      if (signal?.aborted) throw new Error("Read aborted");
      let admission = admitted.get(text);
      if (!admission) {
        admission = Promise.resolve().then(() => validateSql(text));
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
        if (serializedClaims !== undefined) {
          await connection.unsafe(BUN_SESSION_SQL.setSessionContext, [
            timeoutValue,
            serializedClaims,
            boundTraceparent ?? null,
          ]);
        } else if (boundTraceparent !== undefined) {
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
  /** Optional read-SQL admission validator override (defaults to zero-eval `assertStaticReadOnlySql`). */
  readonly validateReadSql?: ReadSqlValidator;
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
  const validateSql: ReadSqlValidator = options.validateReadSql ?? assertStaticReadOnlySql;
  let warmupPromise: Promise<void> | undefined;
  const ensureAdmitted = () => {
    warmupPromise ??= Promise.resolve().then(async () => {
      await validateSql(frozenSql);
    });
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

export const DIRTY_SIGNAL_DEFAULT_CHANNEL = "sc_dirty";

const VALID_PG_IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

function assertPgIdentifier(value: string, label: string): string {
  const trimmed = value.trim();
  if (!VALID_PG_IDENTIFIER_RE.test(trimmed)) {
    throw new TypeError(`Invalid PostgreSQL ${label} identifier: ${value}`);
  }
  return trimmed;
}

export interface DirtySignalTriggerOptions {
  /** Target table name. */
  readonly table: string;
  /** Target schema name (defaults to `"public"`). */
  readonly schema?: string;
  /** PostgreSQL LISTEN/NOTIFY channel (defaults to `"sc_dirty"`). */
  readonly channel?: string;
  /** Logical topic emitted in the dirty payload (defaults to `table`). */
  readonly topic?: string;
  /** Tenant scoping column on the table (defaults to `"tenant_id"`; pass `null` for global tables). */
  readonly tenantColumn?: string | null;
  /** Primary key column emitted as `pk` hint (defaults to `"id"`). */
  readonly pkColumn?: string;
  /** Optional custom trigger function name. */
  readonly functionName?: string;
  /** Optional custom trigger name. */
  readonly triggerName?: string;
}

/**
 * Renders an idempotent PostgreSQL PL/pgSQL trigger emitting compact (<256B)
 * dirty-signal notifications (`{ topic, tenantId, table, op, pk }`) without
 * leaking full row payloads over `pg_notify`.
 */
export function renderDirtySignalTriggerSql(options: DirtySignalTriggerOptions): string {
  const schema = assertPgIdentifier(options.schema ?? "public", "schema");
  const table = assertPgIdentifier(options.table, "table");
  const channel = assertPgIdentifier(options.channel ?? DIRTY_SIGNAL_DEFAULT_CHANNEL, "channel");
  const pkCol = assertPgIdentifier(options.pkColumn ?? "id", "primary key column");
  const tenantCol = options.tenantColumn === null
    ? null
    : assertPgIdentifier(options.tenantColumn ?? "tenant_id", "tenant column");
  const fnName = assertPgIdentifier(
    options.functionName ?? `sc_notify_dirty_${table}`,
    "trigger function",
  );
  const trgName = assertPgIdentifier(
    options.triggerName ?? `trg_${table}_sc_dirty`,
    "trigger",
  );
  const topicRaw = (options.topic ?? table).trim();
  if (!topicRaw || topicRaw.length > 96 || /[\r\n\0]/.test(topicRaw)) {
    throw new TypeError("Invalid dirty-signal topic");
  }
  const topicLiteral = `'${topicRaw.replaceAll("'", "''")}'`;
  const channelLiteral = `'${channel.replaceAll("'", "''")}'`;
  const tenantExpr = tenantCol === null
    ? "'global'"
    : `COALESCE((CASE WHEN TG_OP = 'DELETE' THEN OLD."${tenantCol}" ELSE NEW."${tenantCol}" END)::text, 'global')`;
  const pkExpr = `(CASE WHEN TG_OP = 'DELETE' THEN OLD."${pkCol}" ELSE NEW."${pkCol}" END)::text`;

  return [
    `CREATE OR REPLACE FUNCTION "${schema}"."${fnName}"() RETURNS trigger LANGUAGE plpgsql AS $$`,
    `DECLARE`,
    `  _payload text;`,
    `BEGIN`,
    `  _payload := json_build_object(`,
    `    'topic', ${topicLiteral},`,
    `    'tenantId', ${tenantExpr},`,
    `    'table', TG_TABLE_NAME,`,
    `    'op', TG_OP,`,
    `    'pk', ${pkExpr}`,
    `  )::text;`,
    `  PERFORM pg_notify(${channelLiteral}, _payload);`,
    `  RETURN COALESCE(NEW, OLD);`,
    `END;`,
    `$$;`,
    `DROP TRIGGER IF EXISTS "${trgName}" ON "${schema}"."${table}";`,
    `CREATE TRIGGER "${trgName}" AFTER INSERT OR UPDATE OR DELETE ON "${schema}"."${table}" FOR EACH ROW EXECUTE FUNCTION "${schema}"."${fnName}"();`,
  ].join("\n");
}

export interface BunDirtySignalPayload {
  readonly topic: string;
  readonly tenantId: string;
  readonly table?: string;
  readonly op?: "INSERT" | "UPDATE" | "DELETE" | string;
  readonly pk?: string;
  readonly seq?: number;
}

export type BunDirtyHubEvent<T = unknown> =
  | {
      readonly type: "data";
      readonly topic: string;
      readonly tenantId: string;
      readonly data: T;
      readonly seq?: number;
    }
  | {
      readonly type: "dirty";
      readonly topic: string;
      readonly tenantId: string;
      readonly payload: BunDirtySignalPayload;
      readonly seq?: number;
    }
  | {
      readonly type: "resync";
      readonly topic: string;
      readonly tenantId: string;
      readonly droppedCount: number;
      readonly reason: "slow_consumer" | "reconnect";
    };

export interface BunRealtimeDirtyHubOptions {
  /** PostgreSQL LISTEN channel name (defaults to `"sc_dirty"`). */
  readonly channel?: string;
  /** Coalescing window in milliseconds for concurrent RLS reads sharing `(tenantId, topic, rlsScopeKey)` (defaults to `2`). */
  readonly coalesceWindowMs?: number;
  /** Default bounded queue capacity per subscriber before degrading to `{ type: "resync" }` (defaults to `64`). */
  readonly defaultMaxQueueSize?: number;
  /**
   * Optional WAL/data-gateway NDJSON dirty-signal stream endpoint supporting `?after_seq=<seq>`.
   * When configured, the hub consumes sequence-ordered NDJSON dirty frames alongside or instead of `sql.listen`.
   */
  readonly udsStreamUrl?: string;
  /** Optional Unix Domain Socket path passed via `Bun.fetch(..., { unix })` for `udsStreamUrl`. */
  readonly unixSocketPath?: string;
  /** Optional custom fetch implementation for `udsStreamUrl` (defaults to `globalThis.fetch`). */
  readonly streamFetch?: (input: string, init?: RequestInit & { unix?: string }) => Promise<Response>;
  /** Set `false` to disable `sql.listen` when relying exclusively on `udsStreamUrl` (defaults to `true`). */
  readonly enablePgListen?: boolean;
  /** Initial reconnect delay in milliseconds for `udsStreamUrl` (defaults to `100`). */
  readonly streamReconnectBaseMs?: number;
  /** Non-throwing observer for background listener or RLS read errors. */
  readonly onError?: (error: unknown) => void;
}

export interface BunDirtySubscribeOptions<T = undefined> {
  readonly tenantId: string;
  readonly topic: string;
  /**
   * Caller's RLS equivalence key (e.g. `${role}:${userId}` or `${role}:tenant:${tenantId}`).
   * Only subscribers sharing identical `(tenantId, topic, rlsScopeKey)` coalesce a short-lived RLS `read()`.
   */
  readonly rlsScopeKey: string;
  /**
   * Optional short-lived RLS projection reader executed on-demand after the coalescing window.
   * Keeps 0 PostgreSQL pool connections checked out while SSE streams are idle.
   */
  readonly read?: (signal: AbortSignal) => Promise<T>;
  /** Emit an initial coalesced `read()` snapshot immediately upon subscription (defaults to `false`). */
  readonly emitInitialRead?: boolean;
  /** Per-subscriber bounded queue capacity (defaults to `hubOptions.defaultMaxQueueSize ?? 64`). */
  readonly maxQueueSize?: number;
  /** AbortSignal tied to the HTTP/SSE request lifecycle. */
  readonly signal?: AbortSignal;
}

export interface BunRealtimeDirtyHubStats {
  readonly activeSubscribers: number;
  readonly activeBuckets: number;
  readonly listening: boolean;
  readonly lastSeq: number;
  readonly notificationsReceived: number;
  readonly coalescedReadsExecuted: number;
}

export interface BunRealtimeDirtyHub {
  readonly channel: string;
  start(): Promise<void>;
  publishLocal(payload: BunDirtySignalPayload): void;
  notify(payload: BunDirtySignalPayload): Promise<void>;
  subscribe<T = undefined>(
    options: BunDirtySubscribeOptions<T>,
  ): AsyncGenerator<BunDirtyHubEvent<T>, void, undefined>;
  stats(): BunRealtimeDirtyHubStats;
  close(): Promise<void>;
}

function parseDirtySignalPayload(raw: string): BunDirtySignalPayload | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const topic = typeof parsed["topic"] === "string" ? parsed["topic"].trim() : "";
      if (!topic) return undefined;
      const tenantId =
        typeof parsed["tenantId"] === "string" && parsed["tenantId"].trim().length > 0
          ? parsed["tenantId"].trim()
          : typeof parsed["tenant_id"] === "string" && parsed["tenant_id"].trim().length > 0
            ? parsed["tenant_id"].trim()
            : "global";
      const seqRaw = parsed["seq"];
      const seq = typeof seqRaw === "number" && Number.isFinite(seqRaw) ? seqRaw : undefined;
      return {
        topic,
        tenantId,
        ...(typeof parsed["table"] === "string" ? { table: parsed["table"] } : {}),
        ...(typeof parsed["op"] === "string" ? { op: parsed["op"] } : {}),
        ...(typeof parsed["pk"] === "string" ? { pk: parsed["pk"] } : {}),
        ...(seq !== undefined ? { seq } : {}),
      };
    } catch {
      return undefined;
    }
  }
  const sepIdx = trimmed.indexOf(":");
  if (sepIdx > 0 && sepIdx < trimmed.length - 1) {
    return {
      tenantId: trimmed.slice(0, sepIdx).trim() || "global",
      topic: trimmed.slice(sepIdx + 1).trim(),
    };
  }
  return {
    tenantId: "global",
    topic: trimmed,
  };
}

interface SubscriberQueueState<T = unknown> {
  readonly tenantId: string;
  readonly topic: string;
  readonly maxQueueSize: number;
  readonly queue: BunDirtyHubEvent<T>[];
  closed: boolean;
  droppedSinceResync: number;
  wake?: (() => void) | undefined;
}

function pushSubscriberEvent<T>(
  sub: SubscriberQueueState<T>,
  event: BunDirtyHubEvent<T>,
): void {
  if (sub.closed) return;
  if (sub.queue.length >= sub.maxQueueSize) {
    const evicted = sub.queue.length;
    sub.queue.length = 0;
    sub.droppedSinceResync += evicted + 1;
    sub.queue.push({
      type: "resync",
      topic: sub.topic,
      tenantId: sub.tenantId,
      droppedCount: sub.droppedSinceResync,
      reason: "slow_consumer",
    });
  } else {
    if (event.type !== "resync") {
      sub.droppedSinceResync = 0;
    }
    sub.queue.push(event);
  }
  const wake = sub.wake;
  if (wake) {
    sub.wake = undefined;
    wake();
  }
}

interface ScopeBucket {
  readonly bucketKey: string;
  readonly topicKey: string;
  readonly tenantId: string;
  readonly topic: string;
  readonly rlsScopeKey: string;
  readonly subscribers: Set<SubscriberEntry>;
  timer?: ReturnType<typeof setTimeout> | undefined;
  inFlight: boolean;
  inFlightAbort?: AbortController | undefined;
  dirtyWhileInFlight: boolean;
  latestPayload?: BunDirtySignalPayload;
}

interface SubscriberEntry {
  readonly state: SubscriberQueueState<unknown>;
  readonly read: ((signal: AbortSignal) => Promise<unknown>) | undefined;
}

/**
 * Single-connection `Bun.sql` (`sql.listen`) + optional UDS/WAL NDJSON dirty-signal fan-out hub.
 *
 * - Shares exactly 1 PostgreSQL `LISTEN` connection across all topics and subscribers in the Bun process.
 * - Never holds a PostgreSQL pool connection while SSE streams are idle.
 * - Coalesces bursty dirty notifications within `coalesceWindowMs` (default 2ms) into a single
 *   short-lived RLS read per `(tenantId, topic, rlsScopeKey)` equivalence bucket.
 * - Degrades slow consumers cleanly to `{ type: "resync" }` once `maxQueueSize` is reached.
 */
export function createBunRealtimeDirtyHub(
  sql: SQL,
  options: BunRealtimeDirtyHubOptions = {},
): BunRealtimeDirtyHub {
  const channel = assertPgIdentifier(options.channel ?? DIRTY_SIGNAL_DEFAULT_CHANNEL, "channel");
  const coalesceWindowMs = Math.max(0, Math.min(1_000, Math.trunc(options.coalesceWindowMs ?? 2)));
  const defaultMaxQueueSize = Math.max(1, Math.min(10_000, Math.trunc(options.defaultMaxQueueSize ?? 64)));
  const enablePgListen = options.enablePgListen ?? true;
  const reconnectBaseMs = Math.max(10, Math.min(30_000, Math.trunc(options.streamReconnectBaseMs ?? 100)));

  const bucketsByKey = new Map<string, ScopeBucket>();
  const bucketsByTopicKey = new Map<string, Set<ScopeBucket>>();

  let listenSub: SQLType.ListenSubscription | undefined;
  let listenPromise: Promise<void> | undefined;
  let hasListenedOnce = false;
  let closed = false;
  let activeSubscribers = 0;
  let lastSeq = 0;
  let notificationsReceived = 0;
  let coalescedReadsExecuted = 0;
  let streamAbort: AbortController | undefined;
  let streamLoopPromise: Promise<void> | undefined;

  const reportError = (err: unknown): void => {
    try {
      options.onError?.(err);
    } catch {
      // Error observer must never crash the process.
    }
  };

  const scheduleBucketFlush = (bucket: ScopeBucket, delayMs: number): void => {
    if (closed || bucket.subscribers.size === 0) return;
    if (bucket.inFlight) {
      bucket.dirtyWhileInFlight = true;
      return;
    }
    if (bucket.timer !== undefined) return;
    bucket.timer = setTimeout(() => {
      bucket.timer = undefined;
      void flushBucket(bucket);
    }, delayMs);
  };

  const flushBucket = async (bucket: ScopeBucket): Promise<void> => {
    if (closed || bucket.subscribers.size === 0 || bucket.inFlight) return;
    const payload = bucket.latestPayload;
    const readerEntry = [...bucket.subscribers].find((entry) => entry.read !== undefined);

    if (!readerEntry?.read) {
      if (payload) {
        for (const entry of bucket.subscribers) {
          pushSubscriberEvent(entry.state, {
            type: "dirty",
            topic: bucket.topic,
            tenantId: bucket.tenantId,
            payload,
            ...(payload.seq !== undefined ? { seq: payload.seq } : {}),
          });
        }
      }
      return;
    }

    bucket.inFlight = true;
    bucket.dirtyWhileInFlight = false;
    const readAbort = new AbortController();
    bucket.inFlightAbort = readAbort;
    try {
      coalescedReadsExecuted += 1;
      const snapshot = await readerEntry.read(readAbort.signal);
      if (closed || readAbort.signal.aborted) return;
      const seq = bucket.latestPayload?.seq;
      for (const entry of bucket.subscribers) {
        if (entry.read !== undefined) {
          pushSubscriberEvent(entry.state, {
            type: "data",
            topic: bucket.topic,
            tenantId: bucket.tenantId,
            data: snapshot,
            ...(seq !== undefined ? { seq } : {}),
          });
        } else if (payload) {
          pushSubscriberEvent(entry.state, {
            type: "dirty",
            topic: bucket.topic,
            tenantId: bucket.tenantId,
            payload,
            ...(seq !== undefined ? { seq } : {}),
          });
        }
      }
    } catch (err) {
      if (!closed && !readAbort.signal.aborted) {
        reportError(err);
      }
    } finally {
      if (bucket.inFlightAbort === readAbort) {
        bucket.inFlightAbort = undefined;
      }
      bucket.inFlight = false;
      if (!closed && bucket.dirtyWhileInFlight && bucket.subscribers.size > 0) {
        bucket.dirtyWhileInFlight = false;
        scheduleBucketFlush(bucket, coalesceWindowMs);
      }
    }
  };

  const broadcastReconnectResync = (): void => {
    for (const bucket of bucketsByKey.values()) {
      for (const entry of bucket.subscribers) {
        pushSubscriberEvent(entry.state, {
          type: "resync",
          topic: bucket.topic,
          tenantId: bucket.tenantId,
          droppedCount: 0,
          reason: "reconnect",
        });
      }
      if ([...bucket.subscribers].some((s) => s.read !== undefined)) {
        scheduleBucketFlush(bucket, coalesceWindowMs);
      }
    }
  };

  const dispatchPayload = (payload: BunDirtySignalPayload): void => {
    if (closed) return;
    notificationsReceived += 1;
    if (payload.seq !== undefined && payload.seq > lastSeq) {
      lastSeq = payload.seq;
    }
    const candidateTopicKeys = payload.tenantId === "*"
      ? [...bucketsByTopicKey.keys()].filter((k) => k.endsWith(`\0${payload.topic}`))
      : [`${payload.tenantId}\0${payload.topic}`];

    for (const topicKey of candidateTopicKeys) {
      const buckets = bucketsByTopicKey.get(topicKey);
      if (!buckets) continue;
      for (const bucket of buckets) {
        bucket.latestPayload = payload;
        scheduleBucketFlush(bucket, coalesceWindowMs);
      }
    }
  };

  const startUdsStreamIfConfigured = (): void => {
    const baseUrl = options.udsStreamUrl?.trim();
    if (!baseUrl || streamLoopPromise || closed) return;
    const ac = new AbortController();
    streamAbort = ac;
    streamLoopPromise = (async () => {
      let attempt = 0;
      let connectedOnce = false;
      while (!closed && !ac.signal.aborted) {
        try {
          const url = new URL(baseUrl);
          url.searchParams.set("after_seq", String(lastSeq));
          const fetchInit: RequestInit & { unix?: string } = {
            method: "GET",
            headers: { accept: "application/x-ndjson" },
            signal: ac.signal,
            ...(options.unixSocketPath ? { unix: options.unixSocketPath } : {}),
          };
          const fetcher = options.streamFetch ?? fetch;
          const response = await fetcher(url.toString(), fetchInit);
          if (!response.ok || !response.body) {
            throw new Error(`Dirty-signal stream HTTP ${response.status}`);
          }
          attempt = 0;
          if (connectedOnce) {
            broadcastReconnectResync();
          }
          connectedOnce = true;

          const reader = response.body.getReader();
          const decoder = new TextDecoder("utf-8");
          let buffer = "";
          let carryCr = false;
          try {
            while (!closed && !ac.signal.aborted) {
              const { value, done } = await reader.read();
              if (done) break;
              let chunk = decoder.decode(value, { stream: true });
              if (carryCr) {
                chunk = chunk.startsWith("\n") ? `\n${chunk.slice(1)}` : `\n${chunk}`;
                carryCr = false;
              }
              if (chunk.endsWith("\r")) {
                carryCr = true;
                chunk = chunk.slice(0, -1);
              }
              buffer += chunk.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
              let nlIdx = buffer.indexOf("\n");
              while (nlIdx !== -1) {
                const line = buffer.slice(0, nlIdx).trim();
                buffer = buffer.slice(nlIdx + 1);
                if (line && !line.startsWith(":")) {
                  const parsed = parseDirtySignalPayload(line);
                  if (parsed) dispatchPayload(parsed);
                }
                nlIdx = buffer.indexOf("\n");
              }
            }
          } finally {
            await reader.cancel().catch(() => {});
          }
        } catch (err) {
          if (closed || ac.signal.aborted) break;
          reportError(err);
          const backoffMs = Math.min(5_000, reconnectBaseMs * Math.pow(2, Math.min(attempt, 6)));
          attempt += 1;
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, backoffMs);
            ac.signal.addEventListener("abort", () => {
              clearTimeout(t);
              resolve();
            }, { once: true });
          });
        }
      }
    })();
  };

  const ensureStarted = async (): Promise<void> => {
    if (closed) throw new Error("BunRealtimeDirtyHub is closed");
    startUdsStreamIfConfigured();
    if (!enablePgListen) return;
    if (listenSub) return;
    listenPromise ??= (async () => {
      try {
        listenSub = await sql.listen(
          channel,
          (rawPayload) => {
            // Bun SQL.listen doc: a throwing onnotify is reported as an uncaught exception.
            try {
              const parsed = parseDirtySignalPayload(rawPayload);
              if (parsed) dispatchPayload(parsed);
            } catch (err) {
              reportError(err);
            }
          },
          () => {
            // Bun SQL.listen doc: a throwing onlisten is reported as an uncaught exception.
            try {
              if (hasListenedOnce) {
                broadcastReconnectResync();
              }
              hasListenedOnce = true;
            } catch (err) {
              reportError(err);
            }
          },
        );
      } catch (err) {
        listenPromise = undefined;
        throw err;
      }
    })();
    await listenPromise;
  };

  return Object.freeze({
    channel,
    async start(): Promise<void> {
      await ensureStarted();
    },
    publishLocal(payload: BunDirtySignalPayload): void {
      dispatchPayload(payload);
    },
    async notify(payload: BunDirtySignalPayload): Promise<void> {
      const encoded = JSON.stringify({
        topic: payload.topic,
        tenantId: payload.tenantId,
        ...(payload.table !== undefined ? { table: payload.table } : {}),
        ...(payload.op !== undefined ? { op: payload.op } : {}),
        ...(payload.pk !== undefined ? { pk: payload.pk } : {}),
        ...(payload.seq !== undefined ? { seq: payload.seq } : {}),
      });
      await sql.notify(channel, encoded);
    },
    async *subscribe<T = undefined>(
      subOptions: BunDirtySubscribeOptions<T>,
    ): AsyncGenerator<BunDirtyHubEvent<T>, void, undefined> {
      const tenantId = subOptions.tenantId.trim() || "global";
      const topic = subOptions.topic.trim();
      const rlsScopeKey = subOptions.rlsScopeKey.trim() || "default";
      if (!topic) {
        throw new TypeError("BunDirtySubscribeOptions.topic cannot be empty");
      }
      if (subOptions.signal?.aborted) return;

      await ensureStarted();
      if (closed || subOptions.signal?.aborted) return;

      const maxQueueSize = Math.max(
        1,
        Math.min(10_000, Math.trunc(subOptions.maxQueueSize ?? defaultMaxQueueSize)),
      );
      const state: SubscriberQueueState<T> = {
        tenantId,
        topic,
        maxQueueSize,
        queue: [],
        closed: false,
        droppedSinceResync: 0,
      };
      const entry: SubscriberEntry = {
        state: state as SubscriberQueueState<unknown>,
        read: subOptions.read as ((signal: AbortSignal) => Promise<unknown>) | undefined,
      };

      const topicKey = `${tenantId}\0${topic}`;
      const bucketKey = `${topicKey}\0${rlsScopeKey}`;
      let bucket = bucketsByKey.get(bucketKey);
      if (!bucket) {
        bucket = {
          bucketKey,
          topicKey,
          tenantId,
          topic,
          rlsScopeKey,
          subscribers: new Set(),
          inFlight: false,
          dirtyWhileInFlight: false,
        };
        bucketsByKey.set(bucketKey, bucket);
        let topicSet = bucketsByTopicKey.get(topicKey);
        if (!topicSet) {
          topicSet = new Set();
          bucketsByTopicKey.set(topicKey, topicSet);
        }
        topicSet.add(bucket);
      }
      bucket.subscribers.add(entry);
      activeSubscribers += 1;

      const onAbort = () => {
        state.closed = true;
        const wake = state.wake;
        if (wake) {
          state.wake = undefined;
          wake();
        }
      };
      subOptions.signal?.addEventListener("abort", onAbort, { once: true });

      if (subOptions.emitInitialRead && subOptions.read) {
        scheduleBucketFlush(bucket, 0);
      }

      try {
        while (!state.closed) {
          while (state.queue.length > 0) {
            const next = state.queue.shift()!;
            yield next;
            if (state.closed) return;
          }
          if (state.closed || subOptions.signal?.aborted) break;
          await new Promise<void>((resolve) => {
            state.wake = resolve;
          });
        }
      } finally {
        state.closed = true;
        subOptions.signal?.removeEventListener("abort", onAbort);
        bucket.subscribers.delete(entry);
        activeSubscribers = Math.max(0, activeSubscribers - 1);
        if (bucket.subscribers.size === 0) {
          if (bucket.timer !== undefined) {
            clearTimeout(bucket.timer);
            bucket.timer = undefined;
          }
          bucket.inFlightAbort?.abort();
          bucket.inFlightAbort = undefined;
          bucketsByKey.delete(bucketKey);
          const topicSet = bucketsByTopicKey.get(topicKey);
          if (topicSet) {
            topicSet.delete(bucket);
            if (topicSet.size === 0) {
              bucketsByTopicKey.delete(topicKey);
            }
          }
        }
      }
    },
    stats(): BunRealtimeDirtyHubStats {
      return {
        activeSubscribers,
        activeBuckets: bucketsByKey.size,
        listening: Boolean(listenSub) || Boolean(streamLoopPromise),
        lastSeq,
        notificationsReceived,
        coalescedReadsExecuted,
      };
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      streamAbort?.abort();
      for (const bucket of bucketsByKey.values()) {
        if (bucket.timer !== undefined) {
          clearTimeout(bucket.timer);
          bucket.timer = undefined;
        }
        bucket.inFlightAbort?.abort();
        bucket.inFlightAbort = undefined;
        for (const entry of bucket.subscribers) {
          entry.state.closed = true;
          const wake = entry.state.wake;
          if (wake) {
            entry.state.wake = undefined;
            wake();
          }
        }
      }
      bucketsByKey.clear();
      bucketsByTopicKey.clear();
      activeSubscribers = 0;
      const activeSub = listenSub;
      listenSub = undefined;
      listenPromise = undefined;
      if (activeSub) {
        await activeSub.unlisten().catch((err) => reportError(err));
      }
      if (streamLoopPromise) {
        await streamLoopPromise.catch(() => {});
        streamLoopPromise = undefined;
      }
    },
  });
}
