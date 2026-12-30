export interface HttpRateLimitResult {
  allowed: boolean;
  remaining: number;
  resetAt: number;
}

export interface HttpRateLimitStore {
  /** Must atomically consume one request across every process sharing this store. */
  consume(key: string, limit: number, windowMs: number): HttpRateLimitResult | Promise<HttpRateLimitResult>;
}

export interface HttpPenaltyLockoutStatus {
  readonly locked: boolean;
  readonly failures: number;
  readonly remainingAttempts: number;
  readonly retryAfterSeconds: number;
  readonly lockedUntil: number;
}

export interface HttpPenaltyLockoutStore {
  /** Inspect current lockout status without mutating failure counters. */
  check(
    key: string,
    maxFailures: number,
  ): HttpPenaltyLockoutStatus | Promise<HttpPenaltyLockoutStatus>;
  /** Record one failed outcome within `windowMs`, locking for `lockoutMs` once `maxFailures` is reached. */
  recordFailure(
    key: string,
    maxFailures: number,
    windowMs: number,
    lockoutMs: number,
  ): HttpPenaltyLockoutStatus | Promise<HttpPenaltyLockoutStatus>;
  /** Clear accumulated failures upon a valid outcome while unlocked. */
  recordSuccess(key: string): void | Promise<void>;
}

export type OutcomePenaltyLockoutStore = HttpPenaltyLockoutStore;

export interface HttpCacheEntry {
  body: string;
  contentType: string;
  expiresAt: number;
}

export interface HttpCacheStore {
  generation(): string | Promise<string>;
  get(key: string, generation: string): HttpCacheEntry | undefined | Promise<HttpCacheEntry | undefined>;
  /** Atomically refuse fills from an invalidated generation. */
  set(key: string, value: HttpCacheEntry, generation: string): void | Promise<void>;
  /** Invalidation is explicit, never inferred from a write that may have failed. */
  clear(): void | Promise<void>;
}

function capacity(value: number) {
  if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError("Store capacity must be a positive integer");
}

/** Single-process fixed windows. Capacity exhaustion fails closed, not quota eviction. */
export function createMemoryHttpRateLimitStore(options: { maxEntries?: number; now?: () => number } = {}): HttpRateLimitStore {
  const maxEntries = options.maxEntries ?? 10_000;
  capacity(maxEntries);
  const now = options.now ?? Date.now;
  const entries = new Map<string, { used: number; resetAt: number }>();
  return {
    consume(key, limit, windowMs) {
      capacity(limit);
      capacity(windowMs);
      const time = now();
      let entry = entries.get(key);
      if (!entry || entry.resetAt <= time) {
        if (!entry && entries.size >= maxEntries) {
          for (const [expiredKey, value] of entries) {
            if (value.resetAt <= time) entries.delete(expiredKey);
          }
          if (entries.size >= maxEntries) throw new Error("Rate limit store capacity exhausted");
        }
        entry = { used: 0, resetAt: time + windowMs };
        entries.set(key, entry);
      }
      const allowed = entry.used < limit;
      if (allowed) entry.used++;
      return { allowed, remaining: Math.max(0, limit - entry.used), resetAt: entry.resetAt };
    },
  };
}

/**
 * Single-process outcome-aware penalty & brute-force lockout store.
 * Capacity exhaustion fails closed after sweeping expired entries so active lockouts cannot be evicted.
 */
export function createMemoryHttpPenaltyLockoutStore(
  options: { maxEntries?: number; now?: () => number } = {},
): HttpPenaltyLockoutStore {
  const maxEntries = options.maxEntries ?? 10_000;
  capacity(maxEntries);
  const now = options.now ?? Date.now;
  const entries = new Map<
    string,
    { failures: number; windowResetAt: number; lockedUntil: number }
  >();

  const sweepExpired = (time: number): void => {
    for (const [expiredKey, value] of entries) {
      const lockExpired = value.lockedUntil <= time;
      const windowExpired = value.windowResetAt <= time;
      if (lockExpired && windowExpired) {
        entries.delete(expiredKey);
      }
    }
  };

  const toStatus = (
    entry:
      | { failures: number; windowResetAt: number; lockedUntil: number }
      | undefined,
    maxFailures: number,
    time: number,
  ): HttpPenaltyLockoutStatus => {
    if (!entry) {
      return {
        locked: false,
        failures: 0,
        remainingAttempts: maxFailures,
        retryAfterSeconds: 0,
        lockedUntil: 0,
      };
    }
    if (entry.lockedUntil > time) {
      return {
        locked: true,
        failures: entry.failures,
        remainingAttempts: 0,
        retryAfterSeconds: Math.max(
          1,
          Math.ceil((entry.lockedUntil - time) / 1000),
        ),
        lockedUntil: entry.lockedUntil,
      };
    }
    return {
      locked: false,
      failures: entry.failures,
      remainingAttempts: Math.max(0, maxFailures - entry.failures),
      retryAfterSeconds: 0,
      lockedUntil: 0,
    };
  };

  return {
    check(key, maxFailures) {
      capacity(maxFailures);
      const time = now();
      const entry = entries.get(key);
      if (!entry) return toStatus(undefined, maxFailures, time);
      if (entry.lockedUntil > time) {
        return toStatus(entry, maxFailures, time);
      }
      if (entry.lockedUntil > 0 || entry.windowResetAt <= time) {
        entries.delete(key);
        return toStatus(undefined, maxFailures, time);
      }
      return toStatus(entry, maxFailures, time);
    },
    recordFailure(key, maxFailures, windowMs, lockoutMs) {
      capacity(maxFailures);
      capacity(windowMs);
      capacity(lockoutMs);
      const time = now();
      let entry = entries.get(key);
      if (entry && entry.lockedUntil > time) {
        return toStatus(entry, maxFailures, time);
      }
      if (!entry || entry.lockedUntil > 0 || entry.windowResetAt <= time) {
        if (!entry && entries.size >= maxEntries) {
          sweepExpired(time);
          if (entries.size >= maxEntries) {
            throw new Error("Penalty lockout store capacity exhausted");
          }
        }
        entry = { failures: 0, windowResetAt: time + windowMs, lockedUntil: 0 };
        entries.set(key, entry);
      }
      entry.failures += 1;
      if (entry.failures >= maxFailures) {
        entry.lockedUntil = time + lockoutMs;
        if (entry.windowResetAt < entry.lockedUntil) {
          entry.windowResetAt = entry.lockedUntil;
        }
      }
      return toStatus(entry, maxFailures, time);
    },
    recordSuccess(key) {
      const entry = entries.get(key);
      if (!entry) return;
      if (entry.lockedUntil > now()) return;
      entries.delete(key);
    },
  };
}

export const createOutcomePenaltyLockoutStore =
  createMemoryHttpPenaltyLockoutStore;

/** Bounded local LRU; use a shared store for cross-process caching/invalidation. */
export function createMemoryHttpCacheStore(options: {
  maxEntries?: number; maxBytes?: number; now?: () => number;
} = {}): HttpCacheStore {
  const maxEntries = options.maxEntries ?? 1_000, maxBytes = options.maxBytes ?? 8 * 1024 * 1024;
  capacity(maxEntries);
  capacity(maxBytes);
  const now = options.now ?? Date.now;
  const entries = new Map<string, { value: HttpCacheEntry; bytes: number }>();
  let generation = crypto.randomUUID();
  let bytes = 0;
  const remove = (key: string) => {
    const existing = entries.get(key);
    if (!existing) return;
    bytes -= existing.bytes;
    entries.delete(key);
  };
  const reapExpired = (time: number) => {
    for (const [expiredKey, entry] of entries) {
      if (entry.value.expiresAt <= time) {
        bytes -= entry.bytes;
        entries.delete(expiredKey);
      }
    }
  };
  return {
    generation: () => generation,
    get(key, expected) {
      if (expected !== generation) return;
      const entry = entries.get(key);
      if (!entry) return;
      if (entry.value.expiresAt <= now()) { remove(key); return; }
      entries.delete(key);
      entries.set(key, entry);
      return { ...entry.value };
    },
    set(key, value, expected) {
      if (expected !== generation) return;
      const time = now();
      const size =
        Buffer.byteLength(key, "utf8")
        + Buffer.byteLength(value.body, "utf8")
        + Buffer.byteLength(value.contentType, "utf8");
      if (size > maxBytes || value.expiresAt <= time) return;
      remove(key);
      if (entries.size >= maxEntries || bytes + size > maxBytes) {
        reapExpired(time);
      }
      while (entries.size >= maxEntries || bytes + size > maxBytes) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        remove(oldest);
      }
      entries.set(key, { value: { ...value }, bytes: size });
      bytes += size;
    },
    clear() { generation = crypto.randomUUID(); entries.clear(); bytes = 0; },
  };
}
