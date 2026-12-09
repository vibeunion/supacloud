import type { SQL } from "bun";
import { config } from "../config";
import { getProjectDb, resolveDbName } from "../db";

export type RateLimitAlgorithm = "fixed_window" | "sliding_window" | "token_bucket";

export type AppRateLimitCheckInput = {
  algorithm?: RateLimitAlgorithm;
  key: string;
  limit?: number;
  window_ms?: number;
  cost?: number;
  capacity?: number;
  refill_tokens?: number;
  refill_interval_ms?: number;
};

export type AppRateLimitCheckResult = {
  allowed: boolean;
  limit: number;
  remaining: number;
  reset_at: string;
  retry_after_ms: number;
  backend: "pgredis-runtime" | "tenant-postgres";
};

export type AppCounterOp = "get" | "set" | "incr" | "decr" | "delete";

export function buildRateLimitHeaders(result: {
  allowed: boolean;
  limit: number;
  remaining: number;
  reset_at?: string;
  retry_after_ms: number;
}): Record<string, string> {
  const headers: Record<string, string> = {
    "X-RateLimit-Limit": String(result.limit),
    "X-RateLimit-Remaining": String(Math.max(0, result.remaining)),
  };
  if (result.reset_at) {
    headers["X-RateLimit-Reset"] = String(Math.ceil(Date.parse(result.reset_at) / 1000));
  }
  if (!result.allowed) {
    headers["Retry-After"] = String(Math.max(1, Math.ceil(result.retry_after_ms / 1000)));
  }
  return headers;
}

export class AppRateLimitService {
  private readonly ensuredDbs = new Set<string>();

  private isPgredisConfigured(): boolean {
    return Boolean(config.pgredisRuntimeInternalUrl && config.pgredisRuntimeInternalToken);
  }

  private async callPgredis(payload: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    if (!this.isPgredisConfigured()) return null;
    try {
      const base = config.pgredisRuntimeInternalUrl.replace(/\/+$/, "");
      const response = await fetch(`${base}/internal/v1/admin/ratelimit`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-supacloud-internal-auth": config.pgredisRuntimeInternalToken,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(config.pgredisRuntimeInternalTimeoutMs),
      });
      if (!response.ok) return null;
      return await response.json() as Record<string, unknown>;
    } catch {
      return null;
    }
  }

  private async ensureTenantTables(db: SQL, dbName: string): Promise<void> {
    if (this.ensuredDbs.has(dbName)) return;
    await db.unsafe(`
      CREATE TABLE IF NOT EXISTS public.supacloud_app_ratelimit (
        key TEXT PRIMARY KEY,
        count INTEGER NOT NULL DEFAULT 0,
        window_start TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        expires_at TIMESTAMPTZ NOT NULL
      );
      CREATE TABLE IF NOT EXISTS public.supacloud_app_counters (
        key TEXT PRIMARY KEY,
        value BIGINT NOT NULL DEFAULT 0,
        expires_at TIMESTAMPTZ
      );
    `);
    this.ensuredDbs.add(dbName);
  }

  async check(
    projectRef: string,
    input: AppRateLimitCheckInput,
    dbOverride?: SQL,
  ): Promise<AppRateLimitCheckResult> {
    const algorithm: RateLimitAlgorithm = input.algorithm ?? "fixed_window";
    const cost = Math.max(1, Math.trunc(input.cost ?? 1));
    const limit = Math.max(1, Math.trunc(input.limit ?? input.capacity ?? 60));
    const windowMs = Math.max(100, Math.trunc(input.window_ms ?? input.refill_interval_ms ?? 60_000));

    if (!dbOverride) {
      let pgredisPayload: Record<string, unknown>;
      if (algorithm === "token_bucket") {
        pgredisPayload = {
          projectRef,
          op: "token_bucket_consume",
          key: input.key,
          capacity: input.capacity ?? limit,
          refillTokens: input.refill_tokens ?? limit,
          refillIntervalMs: input.refill_interval_ms ?? windowMs,
          cost,
        };
      } else {
        pgredisPayload = {
          projectRef,
          op: algorithm === "sliding_window" ? "sliding_window_hit" : "fixed_window_hit",
          key: input.key,
          limit,
          windowMs,
          cost,
        };
      }
      const remote = await this.callPgredis(pgredisPayload);
      if (remote) {
        return {
          allowed: Boolean(remote.allowed),
          limit: Number(remote.limit ?? remote.capacity ?? limit),
          remaining: Number(remote.remaining ?? 0),
          reset_at: typeof remote.resetAt === "string"
            ? remote.resetAt
            : new Date(Date.now() + Number(remote.retryAfterMs ?? windowMs)).toISOString(),
          retry_after_ms: Number(remote.retryAfterMs ?? 0),
          backend: "pgredis-runtime",
        };
      }
    }

    const dbName = dbOverride ? "mock" : await resolveDbName(projectRef);
    const db = dbOverride ?? getProjectDb(dbName);
    await this.ensureTenantTables(db, dbName);

    const nowMs = Date.now();
    const bucketStartMs = Math.floor(nowMs / windowMs) * windowMs;
    const expiresAt = new Date(bucketStartMs + windowMs);
    const windowStart = new Date(bucketStartMs);

    const [row] = await db`
      INSERT INTO public.supacloud_app_ratelimit (key, count, window_start, expires_at)
      VALUES (${input.key}, ${cost}, ${windowStart}, ${expiresAt})
      ON CONFLICT (key) DO UPDATE SET
        count = CASE
          WHEN supacloud_app_ratelimit.expires_at <= NOW() THEN ${cost}
          ELSE supacloud_app_ratelimit.count + ${cost}
        END,
        window_start = CASE
          WHEN supacloud_app_ratelimit.expires_at <= NOW() THEN ${windowStart}
          ELSE supacloud_app_ratelimit.window_start
        END,
        expires_at = CASE
          WHEN supacloud_app_ratelimit.expires_at <= NOW() THEN ${expiresAt}
          ELSE supacloud_app_ratelimit.expires_at
        END
      RETURNING count, expires_at
    ` as Array<{ count: number; expires_at: Date | string }>;

    const count = Number(row?.count ?? cost);
    const resetDate = row?.expires_at ? new Date(row.expires_at) : expiresAt;
    const allowed = count <= limit;
    const remaining = Math.max(0, limit - count);
    const retryAfterMs = allowed ? 0 : Math.max(0, resetDate.getTime() - nowMs);
    return {
      allowed,
      limit,
      remaining,
      reset_at: resetDate.toISOString(),
      retry_after_ms: retryAfterMs,
      backend: "tenant-postgres",
    };
  }

  async counter(
    projectRef: string,
    input: { op: AppCounterOp; key: string; value?: number; amount?: number; ttl_ms?: number | null },
    dbOverride?: SQL,
  ): Promise<{ value: number | null; deleted?: boolean; backend: "pgredis-runtime" | "tenant-postgres" }> {
    if (!dbOverride) {
      const opMap = {
        get: "counter_get",
        set: "counter_set",
        incr: "counter_incr",
        decr: "counter_decr",
        delete: "counter_delete",
      } as const;
      const remote = await this.callPgredis({
        projectRef,
        op: opMap[input.op],
        key: input.key,
        ...(input.value !== undefined ? { value: input.value } : {}),
        ...(input.amount !== undefined ? { amount: input.amount } : {}),
        ...(input.ttl_ms !== undefined ? { ttlMs: input.ttl_ms } : {}),
      });
      if (remote) {
        return {
          value: typeof remote.value === "number" ? remote.value : null,
          ...(typeof remote.deleted === "boolean" ? { deleted: remote.deleted } : {}),
          backend: "pgredis-runtime",
        };
      }
    }

    const dbName = dbOverride ? "mock" : await resolveDbName(projectRef);
    const db = dbOverride ?? getProjectDb(dbName);
    await this.ensureTenantTables(db, dbName);
    const expiresAt = typeof input.ttl_ms === "number" && input.ttl_ms > 0
      ? new Date(Date.now() + input.ttl_ms)
      : null;

    if (input.op === "get") {
      const [row] = await db`
        SELECT value FROM public.supacloud_app_counters
        WHERE key = ${input.key} AND (expires_at IS NULL OR expires_at > NOW())
      ` as Array<{ value: number }>;
      return { value: row ? Number(row.value) : null, backend: "tenant-postgres" };
    }
    if (input.op === "delete") {
      const rows = await db`
        DELETE FROM public.supacloud_app_counters WHERE key = ${input.key} RETURNING key
      ` as Array<{ key: string }>;
      return { value: null, deleted: rows.length > 0, backend: "tenant-postgres" };
    }
    if (input.op === "set") {
      const val = Math.trunc(input.value ?? 0);
      await db`
        INSERT INTO public.supacloud_app_counters (key, value, expires_at)
        VALUES (${input.key}, ${val}, ${expiresAt})
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, expires_at = EXCLUDED.expires_at
      `;
      return { value: val, backend: "tenant-postgres" };
    }

    const delta = (input.op === "decr" ? -1 : 1) * Math.max(1, Math.trunc(input.amount ?? 1));
    const [row] = await db`
      INSERT INTO public.supacloud_app_counters (key, value, expires_at)
      VALUES (${input.key}, ${delta}, ${expiresAt})
      ON CONFLICT (key) DO UPDATE SET
        value = CASE
          WHEN supacloud_app_counters.expires_at IS NOT NULL AND supacloud_app_counters.expires_at <= NOW()
          THEN ${delta}
          ELSE supacloud_app_counters.value + ${delta}
        END,
        expires_at = COALESCE(EXCLUDED.expires_at, supacloud_app_counters.expires_at)
      RETURNING value
    ` as Array<{ value: number }>;
    return { value: Number(row?.value ?? delta), backend: "tenant-postgres" };
  }
}

export const appRateLimitService = new AppRateLimitService();
