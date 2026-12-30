import type {
  HttpCacheStore,
  HttpPenaltyLockoutStore,
  HttpRateLimitStore,
} from "./http-policy-stores.js";

export interface HttpPolicyDatabase {
  query(
    text: string,
    parameters: readonly unknown[],
  ): Promise<readonly Record<string, unknown>[]>;
}

/** Apply through migrations, never from a request. Credentials must be server-only. */
export const HTTP_POLICY_STORE_SQL = `
CREATE SCHEMA IF NOT EXISTS supacloud_http;
REVOKE ALL ON SCHEMA supacloud_http FROM PUBLIC;
CREATE TABLE IF NOT EXISTS supacloud_http.rate_limits (
  key text PRIMARY KEY CHECK (key ~ '^[a-f0-9]{64}$'),
  used bigint NOT NULL CHECK (used > 0),
  reset_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS http_rate_limit_expiry ON supacloud_http.rate_limits(reset_at);
CREATE TABLE IF NOT EXISTS supacloud_http.penalty_locks (
  key text PRIMARY KEY CHECK (key ~ '^[a-f0-9]{64}$'),
  failures bigint NOT NULL CHECK (failures > 0),
  window_reset_at timestamptz NOT NULL,
  locked_until timestamptz
);
CREATE INDEX IF NOT EXISTS http_penalty_lock_expiry ON supacloud_http.penalty_locks(window_reset_at);
CREATE TABLE IF NOT EXISTS supacloud_http.response_cache (
  key text PRIMARY KEY CHECK (key ~ '^[a-f0-9]{64}$'),
  body text NOT NULL CHECK (octet_length(body) <= 16777216),
  expires_at timestamptz NOT NULL,
  generation uuid NOT NULL
);
ALTER TABLE supacloud_http.response_cache ADD COLUMN IF NOT EXISTS generation uuid
  NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000';
CREATE TABLE IF NOT EXISTS supacloud_http.cache_generation (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  generation uuid NOT NULL DEFAULT gen_random_uuid()
);
INSERT INTO supacloud_http.cache_generation(singleton) VALUES (true) ON CONFLICT DO NOTHING;
CREATE INDEX IF NOT EXISTS http_response_cache_expiry ON supacloud_http.response_cache(expires_at);
REVOKE ALL ON ALL TABLES IN SCHEMA supacloud_http FROM PUBLIC;
CREATE OR REPLACE FUNCTION supacloud_http.consume_rate_limit(p_key text, p_limit bigint, p_window_ms integer)
RETURNS TABLE(allowed boolean, remaining bigint, reset_at_ms numeric)
LANGUAGE plpgsql SET search_path = pg_catalog, supacloud_http AS $rate$
DECLARE
  entry supacloud_http.rate_limits%ROWTYPE;
  observed_at timestamptz;
BEGIN
  IF p_limit < 1 OR p_limit > 1000000000 OR p_window_ms < 1 OR p_window_ms > 86400000 THEN
    RAISE EXCEPTION 'Invalid rate limit window';
  END IF;
  LOOP
    INSERT INTO supacloud_http.rate_limits(key, used, reset_at)
      VALUES (p_key, 1, '-infinity') ON CONFLICT DO NOTHING;
    SELECT key, used, reset_at INTO entry FROM supacloud_http.rate_limits WHERE key=p_key FOR UPDATE;
    EXIT WHEN FOUND;
    -- Expiry pruning may remove a conflicting row before we acquire its lock.
  END LOOP;
  observed_at := clock_timestamp();
  IF entry.reset_at <= observed_at THEN
    entry.used := 1;
    entry.reset_at := observed_at + p_window_ms * interval '1 millisecond';
  ELSE
    entry.used := least(entry.used + 1, p_limit + 1);
  END IF;
  UPDATE supacloud_http.rate_limits SET used=entry.used, reset_at=entry.reset_at WHERE key=p_key;
  RETURN QUERY SELECT entry.used <= p_limit, greatest(p_limit-entry.used,0),
    extract(epoch FROM entry.reset_at)*1000;
END
$rate$;
REVOKE ALL ON FUNCTION supacloud_http.consume_rate_limit(text,bigint,integer) FROM PUBLIC;
CREATE OR REPLACE FUNCTION supacloud_http.check_penalty_lockout(p_key text, p_max_failures bigint)
RETURNS TABLE(locked boolean, failures bigint, remaining_attempts bigint, retry_after_sec bigint, locked_until_ms numeric)
LANGUAGE plpgsql SET search_path = pg_catalog, supacloud_http AS $pcheck$
DECLARE
  entry supacloud_http.penalty_locks%ROWTYPE;
  observed_at timestamptz;
BEGIN
  IF p_max_failures < 1 OR p_max_failures > 1000000 THEN
    RAISE EXCEPTION 'Invalid penalty lockout threshold';
  END IF;
  observed_at := clock_timestamp();
  SELECT key, failures, window_reset_at, locked_until
    INTO entry FROM supacloud_http.penalty_locks WHERE key = p_key;
  IF NOT FOUND THEN
    RETURN QUERY SELECT false, 0::bigint, p_max_failures, 0::bigint, 0::numeric;
    RETURN;
  END IF;
  IF entry.locked_until IS NOT NULL AND entry.locked_until > observed_at THEN
    RETURN QUERY SELECT true, entry.failures, 0::bigint,
      greatest(1::bigint, ceil(extract(epoch FROM (entry.locked_until - observed_at)))::bigint),
      extract(epoch FROM entry.locked_until) * 1000;
    RETURN;
  END IF;
  IF entry.locked_until IS NOT NULL OR entry.window_reset_at <= observed_at THEN
    DELETE FROM supacloud_http.penalty_locks WHERE key = p_key AND (locked_until IS NULL OR locked_until <= observed_at);
    RETURN QUERY SELECT false, 0::bigint, p_max_failures, 0::bigint, 0::numeric;
    RETURN;
  END IF;
  RETURN QUERY SELECT false, entry.failures, greatest(0::bigint, p_max_failures - entry.failures), 0::bigint, 0::numeric;
END
$pcheck$;
REVOKE ALL ON FUNCTION supacloud_http.check_penalty_lockout(text,bigint) FROM PUBLIC;
CREATE OR REPLACE FUNCTION supacloud_http.record_penalty_failure(p_key text, p_max_failures bigint, p_window_ms integer, p_lockout_ms integer)
RETURNS TABLE(locked boolean, failures bigint, remaining_attempts bigint, retry_after_sec bigint, locked_until_ms numeric)
LANGUAGE plpgsql SET search_path = pg_catalog, supacloud_http AS $pfail$
DECLARE
  entry supacloud_http.penalty_locks%ROWTYPE;
  observed_at timestamptz;
BEGIN
  IF p_max_failures < 1 OR p_max_failures > 1000000
    OR p_window_ms < 1 OR p_window_ms > 86400000
    OR p_lockout_ms < 1 OR p_lockout_ms > 86400000 THEN
    RAISE EXCEPTION 'Invalid penalty lockout window';
  END IF;
  LOOP
    INSERT INTO supacloud_http.penalty_locks(key, failures, window_reset_at, locked_until)
      VALUES (p_key, 1, '-infinity', NULL) ON CONFLICT DO NOTHING;
    SELECT key, failures, window_reset_at, locked_until
      INTO entry FROM supacloud_http.penalty_locks WHERE key = p_key FOR UPDATE;
    EXIT WHEN FOUND;
  END LOOP;
  observed_at := clock_timestamp();
  IF entry.locked_until IS NOT NULL AND entry.locked_until > observed_at THEN
    RETURN QUERY SELECT true, entry.failures, 0::bigint,
      greatest(1::bigint, ceil(extract(epoch FROM (entry.locked_until - observed_at)))::bigint),
      extract(epoch FROM entry.locked_until) * 1000;
    RETURN;
  END IF;
  IF entry.locked_until IS NOT NULL OR entry.window_reset_at <= observed_at THEN
    entry.failures := 1;
    entry.window_reset_at := observed_at + p_window_ms * interval '1 millisecond';
    entry.locked_until := NULL;
  ELSE
    entry.failures := entry.failures + 1;
  END IF;
  IF entry.failures >= p_max_failures THEN
    entry.locked_until := observed_at + p_lockout_ms * interval '1 millisecond';
    IF entry.window_reset_at < entry.locked_until THEN
      entry.window_reset_at := entry.locked_until;
    END IF;
  END IF;
  UPDATE supacloud_http.penalty_locks
    SET failures = entry.failures,
        window_reset_at = entry.window_reset_at,
        locked_until = entry.locked_until
    WHERE key = p_key;
  IF entry.locked_until IS NOT NULL THEN
    RETURN QUERY SELECT true, entry.failures, 0::bigint,
      greatest(1::bigint, ceil(extract(epoch FROM (entry.locked_until - observed_at)))::bigint),
      extract(epoch FROM entry.locked_until) * 1000;
  ELSE
    RETURN QUERY SELECT false, entry.failures, greatest(0::bigint, p_max_failures - entry.failures), 0::bigint, 0::numeric;
  END IF;
END
$pfail$;
REVOKE ALL ON FUNCTION supacloud_http.record_penalty_failure(text,bigint,integer,integer) FROM PUBLIC;
`;

function validKey(key: string) {
  if (!/^[a-f0-9]{64}$/.test(key))
    throw new TypeError("HTTP store keys must be SHA-256 digests");
}

/** Independent instances sharing a database share atomic quotas, penalty lockouts, and private cache entries. */
export function createPostgresHttpPolicyStores(database: HttpPolicyDatabase): {
  rateLimitStore: HttpRateLimitStore;
  penaltyLockoutStore: HttpPenaltyLockoutStore;
  cacheStore: HttpCacheStore;
  prune(): Promise<void>;
} {
  const rateLimitStore: HttpRateLimitStore = {
    async consume(key, limit, windowMs) {
      validKey(key);
      if (
        !Number.isSafeInteger(limit) ||
        limit <= 0 ||
        limit > 1_000_000_000 ||
        !Number.isSafeInteger(windowMs) ||
        windowMs <= 0 ||
        windowMs > 86_400_000
      ) {
        throw new TypeError("Invalid rate limit window");
      }
      const [row] = await database.query(
        "SELECT allowed, remaining, reset_at_ms FROM supacloud_http.consume_rate_limit($1,$2,$3)",
        [key, limit, windowMs],
      );
      if (!row || typeof row.allowed !== "boolean")
        throw new Error("Invalid rate limit storage result");
      return {
        allowed: row.allowed,
        remaining: Number(row.remaining),
        resetAt: Number(row.reset_at_ms),
      };
    },
  };
  const penaltyLockoutStore: HttpPenaltyLockoutStore = {
    async check(key, maxFailures) {
      validKey(key);
      if (
        !Number.isSafeInteger(maxFailures) ||
        maxFailures <= 0 ||
        maxFailures > 1_000_000
      ) {
        throw new TypeError("Invalid penalty lockout threshold");
      }
      const [row] = await database.query(
        "SELECT locked, failures, remaining_attempts, retry_after_sec, locked_until_ms FROM supacloud_http.check_penalty_lockout($1,$2)",
        [key, maxFailures],
      );
      if (!row || typeof row["locked"] !== "boolean")
        throw new Error("Invalid penalty lockout storage result");
      return {
        locked: row["locked"],
        failures: Number(row["failures"]),
        remainingAttempts: Number(row["remaining_attempts"]),
        retryAfterSeconds: Number(row["retry_after_sec"]),
        lockedUntil: Number(row["locked_until_ms"]),
      };
    },
    async recordFailure(key, maxFailures, windowMs, lockoutMs) {
      validKey(key);
      if (
        !Number.isSafeInteger(maxFailures) ||
        maxFailures <= 0 ||
        maxFailures > 1_000_000 ||
        !Number.isSafeInteger(windowMs) ||
        windowMs <= 0 ||
        windowMs > 86_400_000 ||
        !Number.isSafeInteger(lockoutMs) ||
        lockoutMs <= 0 ||
        lockoutMs > 86_400_000
      ) {
        throw new TypeError("Invalid penalty lockout window");
      }
      const [row] = await database.query(
        "SELECT locked, failures, remaining_attempts, retry_after_sec, locked_until_ms FROM supacloud_http.record_penalty_failure($1,$2,$3,$4)",
        [key, maxFailures, windowMs, lockoutMs],
      );
      if (!row || typeof row["locked"] !== "boolean")
        throw new Error("Invalid penalty lockout storage result");
      return {
        locked: row["locked"],
        failures: Number(row["failures"]),
        remainingAttempts: Number(row["remaining_attempts"]),
        retryAfterSeconds: Number(row["retry_after_sec"]),
        lockedUntil: Number(row["locked_until_ms"]),
      };
    },
    async recordSuccess(key) {
      validKey(key);
      await database.query(
        "DELETE FROM supacloud_http.penalty_locks WHERE key = $1 AND (locked_until IS NULL OR locked_until <= clock_timestamp())",
        [key],
      );
    },
  };
  const cacheStore: HttpCacheStore = {
    async generation() {
      const [row] = await database.query(
        "SELECT generation FROM supacloud_http.cache_generation WHERE singleton",
        [],
      );
      if (!row || typeof row.generation !== "string")
        throw new Error("Invalid cache generation");
      return row.generation;
    },
    async get(key, generation) {
      validKey(key);
      const [row] = await database.query(
        `
        SELECT body, extract(epoch FROM expires_at) * 1000 AS expires_at_ms
        FROM supacloud_http.response_cache AS cache
        JOIN supacloud_http.cache_generation AS current ON cache.generation = current.generation
        WHERE key = $1 AND cache.generation = $2::uuid AND expires_at > clock_timestamp()
      `,
        [key, generation],
      );
      if (!row) return;
      if (typeof row.body !== "string")
        throw new Error("Invalid cache storage result");
      return {
        body: row.body,
        contentType: "application/json",
        expiresAt: Number(row.expires_at_ms),
      };
    },
    async set(key, value, generation) {
      validKey(key);
      if (
        value.contentType !== "application/json" ||
        typeof value.body !== "string" ||
        new TextEncoder().encode(value.body).byteLength > 16_777_216 ||
        !Number.isSafeInteger(value.expiresAt) ||
        value.expiresAt <= 0
      ) {
        throw new TypeError("Invalid cache entry");
      }
      await database.query(
        `
        WITH current AS MATERIALIZED (
          SELECT generation FROM supacloud_http.cache_generation
          WHERE singleton AND generation=$4::uuid FOR SHARE
        )
        INSERT INTO supacloud_http.response_cache (key, body, expires_at, generation)
        SELECT $1, $2, to_timestamp($3 / 1000.0), generation FROM current
        ON CONFLICT (key) DO UPDATE SET body = excluded.body,
          expires_at = excluded.expires_at, generation = excluded.generation
      `,
        [key, value.body, value.expiresAt, generation],
      );
    },
    async clear() {
      await database.query(
        `
        WITH advanced AS (
          UPDATE supacloud_http.cache_generation SET generation=gen_random_uuid() WHERE singleton RETURNING generation
        )
        DELETE FROM supacloud_http.response_cache WHERE EXISTS(SELECT 1 FROM advanced)
      `,
        [],
      );
    },
  };
  return {
    rateLimitStore,
    penaltyLockoutStore,
    cacheStore,
    async prune() {
      await database.query(
        "DELETE FROM supacloud_http.rate_limits WHERE reset_at <= clock_timestamp()",
        [],
      );
      await database.query(
        "DELETE FROM supacloud_http.penalty_locks WHERE window_reset_at <= clock_timestamp() AND (locked_until IS NULL OR locked_until <= clock_timestamp())",
        [],
      );
      await database.query(
        "DELETE FROM supacloud_http.response_cache WHERE expires_at <= clock_timestamp()",
        [],
      );
    },
  };
}
