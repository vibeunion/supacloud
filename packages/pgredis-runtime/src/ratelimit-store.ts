import {
  createPgCounter,
  createPgFixedWindowRateLimiter,
  createPgSlidingWindowRateLimiter,
  createPgTokenBucketRateLimiter,
  type PgRateLimitResult,
  type PgSqlLike,
  type PgTokenBucketResult,
} from "@postgresx/noredis";

const NAMESPACE = "supacloud-edge-runtime";
const COUNTER_TABLE = "public.supacloud_pgredis_counters";
const FIXED_TABLE = "public.supacloud_pgredis_ratelimit_fixed";
const SLIDING_TABLE = "public.supacloud_pgredis_ratelimit_sliding";
const BUCKET_TABLE = "public.supacloud_pgredis_ratelimit_bucket";

export type FixedWindowResult = {
  allowed: boolean;
  limit: number;
  count: number;
  remaining: number;
  resetAt: string;
  retryAfterMs: number;
};

export type TokenBucketResult = PgTokenBucketResult;

export interface TenantRateLimitPrimitives {
  fixedWindowHit(
    key: string,
    options: { limit: number; windowMs: number; cost?: number },
  ): Promise<FixedWindowResult>;
  fixedWindowGet(
    key: string,
    options: { limit: number; windowMs: number },
  ): Promise<FixedWindowResult | null>;
  fixedWindowBlock(
    key: string,
    options: { limit: number; windowMs: number; blockMs: number; count?: number },
  ): Promise<FixedWindowResult>;
  fixedWindowReward(
    key: string,
    options: { limit: number; windowMs: number; cost?: number },
  ): Promise<FixedWindowResult | null>;
  fixedWindowDelete(key: string): Promise<boolean>;
  slidingWindowHit(
    key: string,
    options: { limit: number; windowMs: number; cost?: number },
  ): Promise<FixedWindowResult>;
  tokenBucketConsume(
    key: string,
    options: { capacity: number; refillTokens: number; refillIntervalMs: number; cost?: number },
  ): Promise<TokenBucketResult>;
  counterGet(key: string): Promise<number | null>;
  counterSet(key: string, value: number, ttlMs?: number | null): Promise<number>;
  counterIncr(key: string, amount?: number, ttlMs?: number | null): Promise<number>;
  counterDecr(key: string, amount?: number, ttlMs?: number | null): Promise<number>;
  counterDelete(key: string): Promise<boolean>;
  cleanupExpired(limit?: number): Promise<number>;
}

function serializeRateLimitResult(result: PgRateLimitResult): FixedWindowResult {
  return {
    allowed: result.allowed,
    limit: result.limit,
    count: result.count,
    remaining: result.remaining,
    resetAt: result.resetAt instanceof Date ? result.resetAt.toISOString() : String(result.resetAt),
    retryAfterMs: result.retryAfterMs,
  };
}

export function createTenantRateLimitPrimitives(sql: PgSqlLike): TenantRateLimitPrimitives {
  const counter = createPgCounter({ sql, namespace: NAMESPACE, tableName: COUNTER_TABLE });
  const fixed = createPgFixedWindowRateLimiter({
    sql,
    namespace: NAMESPACE,
    tableName: FIXED_TABLE,
    limit: 60,
    windowMs: 60_000,
  });
  const sliding = createPgSlidingWindowRateLimiter({
    sql,
    namespace: NAMESPACE,
    tableName: SLIDING_TABLE,
    limit: 60,
    windowMs: 60_000,
  });
  const baseBucket = createPgTokenBucketRateLimiter({
    sql,
    namespace: NAMESPACE,
    tableName: BUCKET_TABLE,
    capacity: 60,
    refillTokens: 60,
    refillIntervalMs: 60_000,
  });

  let counterReady: Promise<void> | null = null;
  let fixedReady: Promise<void> | null = null;
  let slidingReady: Promise<void> | null = null;
  let bucketReady: Promise<void> | null = null;

  const ensureCounter = () => {
    if (!counterReady) {
      counterReady = counter.ensureSchema({ unlogged: false }).catch((err) => {
        counterReady = null;
        throw err;
      });
    }
    return counterReady;
  };
  const ensureFixed = () => {
    if (!fixedReady) {
      fixedReady = fixed.ensureSchema({ unlogged: false }).catch((err) => {
        fixedReady = null;
        throw err;
      });
    }
    return fixedReady;
  };
  const ensureSliding = () => {
    if (!slidingReady) {
      slidingReady = sliding.ensureSchema({ unlogged: false }).catch((err) => {
        slidingReady = null;
        throw err;
      });
    }
    return slidingReady;
  };
  const ensureBucket = () => {
    if (!bucketReady) {
      bucketReady = baseBucket.ensureSchema({ unlogged: false }).catch((err) => {
        bucketReady = null;
        throw err;
      });
    }
    return bucketReady;
  };

  return {
    async fixedWindowHit(key, options) {
      await ensureFixed();
      return serializeRateLimitResult(await fixed.hit(key, options));
    },
    async fixedWindowGet(key, options) {
      await ensureFixed();
      const result = await fixed.get(key, options);
      return result ? serializeRateLimitResult(result) : null;
    },
    async fixedWindowBlock(key, options) {
      await ensureFixed();
      return serializeRateLimitResult(await fixed.block(key, options));
    },
    async fixedWindowReward(key, options) {
      await ensureFixed();
      const result = await fixed.reward(key, options.cost ?? 1, options);
      return result ? serializeRateLimitResult(result) : null;
    },
    async fixedWindowDelete(key) {
      await ensureFixed();
      return fixed.delete(key);
    },
    async slidingWindowHit(key, options) {
      await ensureSliding();
      return serializeRateLimitResult(await sliding.hit(key, options));
    },
    async tokenBucketConsume(key, options) {
      await ensureBucket();
      const bucket = createPgTokenBucketRateLimiter({
        sql,
        namespace: NAMESPACE,
        tableName: BUCKET_TABLE,
        capacity: options.capacity,
        refillTokens: options.refillTokens,
        refillIntervalMs: options.refillIntervalMs,
      });
      return bucket.consume(key, options.cost ?? 1);
    },
    async counterGet(key) {
      await ensureCounter();
      return counter.get(key);
    },
    async counterSet(key, value, ttlMs) {
      await ensureCounter();
      return counter.set(key, value, ttlMs !== undefined ? { ttlMs } : undefined);
    },
    async counterIncr(key, amount = 1, ttlMs) {
      await ensureCounter();
      return counter.incr(key, amount, ttlMs !== undefined ? { ttlMs } : undefined);
    },
    async counterDecr(key, amount = 1, ttlMs) {
      await ensureCounter();
      return counter.decr(key, amount, ttlMs !== undefined ? { ttlMs } : undefined);
    },
    async counterDelete(key) {
      await ensureCounter();
      return counter.delete(key);
    },
    async cleanupExpired(limit = 500) {
      let total = 0;
      if (counterReady) total += await counter.cleanupExpired(limit);
      if (fixedReady) total += await fixed.cleanupExpired(limit);
      if (slidingReady) total += await sliding.cleanupExpired(limit);
      return total;
    },
  };
}
