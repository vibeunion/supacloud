/**
 * `Metalama.Patterns.Caching` (`2026.1` LTS / `2027.0`) two-tier L1+L2 `LayeredReadCacheStore`
 * (`LayeredCachingBackendConfiguration`) and cascading tag dependency invalidation
 * (`CacheItem.Dependencies` `#2070` / `#2368`, `#2371` `PreferMaster` L1 front-cache consistency,
 * `#2373` lazy remote dependency loading).
 *
 * Strictly adheres to SupaCloud's 5 frozen Metalama architectural ceilings:
 * - Pure static DI store composition (`READ_CACHE_STORE`), zero reflection, zero proxies, zero `eval`.
 */
import type { PgRedisClientLike, ReadCacheStore } from "./aspects";

/**
 * Remote L2 read-routing preference (`Metalama 2027.0` `#2371` `ReadCommandFlags` equivalent).
 * When an in-memory L1 cache sits in front of a distributed L2 (`pgredis` / Redis),
 * `createLayeredReadCacheStore` defaults to `"prefer-primary"` so a lagging replica cannot
 * repopulate L1 with a stale value immediately after an invalidation.
 */
export type LayeredCacheReadPreference = "prefer-primary" | "prefer-replica";

/**
 * Directed tag dependency adjacency map (`parentTag -> directDependentTags`).
 * Invalidating `parentTag` transitively evicts all direct and indirect dependent tags.
 */
export type CacheTagDependencyMap = Readonly<Record<string, readonly string[]>>;

export interface LayeredReadCacheStoreOptions {
  /** Fast process-local L1 cache store (e.g. `createInMemoryReadCacheStore`). */
  readonly l1: ReadCacheStore;
  /** Shared distributed L2 cache store (e.g. `createPgRedisCacheStore`). */
  readonly l2: ReadCacheStore;
  /**
   * Maximum TTL (in seconds) allowed for L1 entries so L1 stays a short-lived hot shield
   * without outliving L2 TTLs (`min(ttlSeconds, l1MaxTtlSeconds)`). Defaults to `5`.
   */
  readonly l1MaxTtlSeconds?: number;
  /**
   * Remote L2 read preference. Defaults to `"prefer-primary"` whenever L1 fronts L2
   * (`Metalama 2027.0` `#2371` `PreferMaster` invariant).
   */
  readonly readPreference?: LayeredCacheReadPreference;
  /** Populate L1 upon an L2 cache hit (default `true`). */
  readonly populateL1OnL2Hit?: boolean;
  /**
   * Direct tag dependency graph (`parentTag -> dependentTags`).
   * Transitive dependents are resolved at invalidation time (`#2070` / `#2368`) with cycle protection.
   */
  readonly tagDependencies?: CacheTagDependencyMap;
  /**
   * Bounded concurrency limit when evicting cascading dependent tags (`InvalidationMaxConcurrency`, default `8`).
   */
  readonly invalidationMaxConcurrency?: number;
  /** Optional observer invoked on L2 reads with the effective `readPreference`. */
  readonly onL2Read?: (key: string, readPreference: LayeredCacheReadPreference) => void;
}

export interface LayeredReadCacheStore extends ReadCacheStore {
  readonly l1MaxTtlSeconds: number;
  readonly readPreference: LayeredCacheReadPreference;
  readonly invalidationMaxConcurrency: number;
  readonly tagDependencies: Readonly<Record<string, readonly string[]>>;
}

/**
 * Expands `rootTags` across `tagDependencies` (`parent -> dependents`) using cycle-safe BFS,
 * returning deduplicated non-empty tags in deterministic discovery order.
 */
export function expandTransitiveCacheTags(
  rootTags: readonly string[],
  tagDependencies?: CacheTagDependencyMap,
): string[] {
  const visited = new Set<string>();
  const queue: string[] = [];
  for (const raw of rootTags) {
    const tag = raw.trim();
    if (tag.length > 0 && !visited.has(tag)) {
      visited.add(tag);
      queue.push(tag);
    }
  }
  if (!tagDependencies) {
    return queue;
  }
  let head = 0;
  while (head < queue.length) {
    const current = queue[head++]!;
    const children = Object.hasOwn(tagDependencies, current) ? tagDependencies[current] : undefined;
    if (!children) continue;
    for (const rawChild of children) {
      const child = rawChild.trim();
      if (child.length > 0 && !visited.has(child)) {
        visited.add(child);
        queue.push(child);
      }
    }
  }
  return queue;
}

async function mapWithBoundedConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<number>,
): Promise<number> {
  if (items.length === 0) return 0;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let cursor = 0;
  let total = 0;
  const runners = Array.from({ length: limit }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      const item = items[idx];
      if (item !== undefined) {
        const evictedCount = await worker(item);
        total += evictedCount;
      }
    }
  });
  await Promise.all(runners);
  return total;
}

/**
 * Composes an in-memory L1 `ReadCacheStore` in front of a distributed L2 `ReadCacheStore`
 * (`Metalama.Patterns.Caching.Backends.LayeredCachingBackendConfiguration` equivalent)
 * with `"prefer-primary"` L2 consistency default and cascading `tagDependencies` invalidation.
 */
export function createLayeredReadCacheStore(
  options: LayeredReadCacheStoreOptions,
): LayeredReadCacheStore {
  const l1MaxTtlSeconds = options.l1MaxTtlSeconds ?? 5;
  if (!Number.isFinite(l1MaxTtlSeconds) || l1MaxTtlSeconds <= 0) {
    throw new RangeError("createLayeredReadCacheStore: l1MaxTtlSeconds must be > 0");
  }
  const invalidationMaxConcurrency = options.invalidationMaxConcurrency ?? 8;
  if (!Number.isInteger(invalidationMaxConcurrency) || invalidationMaxConcurrency < 1) {
    throw new RangeError("createLayeredReadCacheStore: invalidationMaxConcurrency must be an integer >= 1");
  }
  const readPreference: LayeredCacheReadPreference = options.readPreference ?? "prefer-primary";
  if (readPreference !== "prefer-primary" && readPreference !== "prefer-replica") {
    throw new RangeError('createLayeredReadCacheStore: readPreference must be "prefer-primary" | "prefer-replica"');
  }
  const populateL1 = options.populateL1OnL2Hit !== false;

  const normalizedDeps: Record<string, readonly string[]> = {};
  if (options.tagDependencies) {
    for (const [rawParent, children] of Object.entries(options.tagDependencies)) {
      const parent = rawParent.trim();
      if (!parent) continue;
      normalizedDeps[parent] = Object.freeze(
        children.map((c) => c.trim()).filter((c) => c.length > 0),
      );
    }
  }
  const frozenDeps = Object.freeze(normalizedDeps);

  const clampL1Ttl = (ttlSeconds: number): number =>
    Math.max(0.001, Math.min(ttlSeconds, l1MaxTtlSeconds));

  // Track direct key <-> tag associations locally so L1 repopulations after L1 TTL expiry
  // preserve full tag invalidation fidelity across this worker process.
  const localKeyToTags = new Map<string, Set<string>>();
  const localTagToKeys = new Map<string, Set<string>>();

  const untrackKey = (key: string): void => {
    const owned = localKeyToTags.get(key);
    if (!owned) return;
    for (const t of owned) {
      const set = localTagToKeys.get(t);
      if (set) {
        set.delete(key);
        if (set.size === 0) localTagToKeys.delete(t);
      }
    }
    localKeyToTags.delete(key);
  };

  return {
    l1MaxTtlSeconds,
    readPreference,
    invalidationMaxConcurrency,
    tagDependencies: frozenDeps,

    async get(key: string): Promise<unknown | undefined> {
      const l1Hit = await options.l1.get(key);
      if (l1Hit !== undefined) {
        return l1Hit;
      }
      options.onL2Read?.(key, readPreference);
      const l2Hit = await options.l2.get(key);
      if (l2Hit !== undefined && populateL1) {
        await options.l1.set(key, l2Hit, l1MaxTtlSeconds);
        const knownTags = localKeyToTags.get(key);
        if (knownTags && knownTags.size > 0 && typeof options.l1.registerTags === "function") {
          await options.l1.registerTags(key, [...knownTags]);
        }
      }
      return l2Hit;
    },

    async set(key: string, value: unknown, ttlSeconds: number): Promise<void> {
      await options.l2.set(key, value, ttlSeconds);
      await options.l1.set(key, value, clampL1Ttl(ttlSeconds));
    },

    async delete(key: string): Promise<void> {
      untrackKey(key);
      await Promise.all([
        typeof options.l1.delete === "function" ? options.l1.delete(key) : Promise.resolve(),
        typeof options.l2.delete === "function" ? options.l2.delete(key) : Promise.resolve(),
      ]);
    },

    async deleteByPrefix(prefix: string): Promise<number> {
      for (const k of [...localKeyToTags.keys()]) {
        if (k.startsWith(prefix)) untrackKey(k);
      }
      const [c1, c2] = await Promise.all([
        typeof options.l1.deleteByPrefix === "function" ? options.l1.deleteByPrefix(prefix) : Promise.resolve(0),
        typeof options.l2.deleteByPrefix === "function" ? options.l2.deleteByPrefix(prefix) : Promise.resolve(0),
      ]);
      return Math.max(c1, c2);
    },

    async registerTags(key: string, tags: readonly string[]): Promise<void> {
      const directTags = tags.map((t) => t.trim()).filter((t) => t.length > 0);
      if (directTags.length === 0) return;
      let owned = localKeyToTags.get(key);
      if (!owned) {
        owned = new Set<string>();
        localKeyToTags.set(key, owned);
      }
      for (const t of directTags) {
        owned.add(t);
        let bucket = localTagToKeys.get(t);
        if (!bucket) {
          bucket = new Set<string>();
          localTagToKeys.set(t, bucket);
        }
        bucket.add(key);
      }
      // Record direct tags only (#2070 / #2373); transitive dependents are expanded at invalidation time.
      await Promise.all([
        typeof options.l1.registerTags === "function" ? options.l1.registerTags(key, directTags) : Promise.resolve(),
        typeof options.l2.registerTags === "function" ? options.l2.registerTags(key, directTags) : Promise.resolve(),
      ]);
    },

    async invalidateTag(tag: string): Promise<number> {
      const cascadeTags = expandTransitiveCacheTags([tag], frozenDeps);
      return await mapWithBoundedConcurrency(
        cascadeTags,
        invalidationMaxConcurrency,
        async (targetTag) => {
          // Evict L2 first, then L1 so concurrent readers cannot repopulate L1 from pre-eviction L2 state.
          const l2Evicted = typeof options.l2.invalidateTag === "function"
            ? await options.l2.invalidateTag(targetTag)
            : 0;
          const l1Evicted = typeof options.l1.invalidateTag === "function"
            ? await options.l1.invalidateTag(targetTag)
            : 0;
          const trackedKeys = localTagToKeys.get(targetTag);
          if (trackedKeys) {
            const snapshot = [...trackedKeys];
            localTagToKeys.delete(targetTag);
            for (const k of snapshot) {
              if (typeof options.l1.delete === "function") {
                await options.l1.delete(k);
              }
              untrackKey(k);
            }
          }
          return Math.max(l1Evicted, l2Evicted);
        },
      );
    },
  };
}

export interface PgRedisCacheStoreOptions {
  /**
   * Optional Redis Cluster CRC16 `{hashTag}` slot co-location tag (`Metalama.Patterns.Caching 2026.1`
   * Redis Cluster parity). When provided (e.g. `"app-cache"` or `"{app-cache}"`), both data keys
   * (`{app-cache}:<key>`) and tag-set keys (`{app-cache}:tag:<tag>`) hash to the exact same slot so
   * multi-key `invalidateTag` (`DEL ...members tagKey`) never triggers `CROSSSLOT` errors.
   */
  readonly clusterHashTag?: string;
  /**
   * Optional transient write/invalidation retry count on storage I/O operations
   * (`set`, `delete`, `registerTags`, `invalidateTag`). Defaults to `0` (single attempt).
   */
  readonly writeRetryAttempts?: number;
  /**
   * Optional delay in milliseconds between storage write/invalidation retry attempts (default `0`).
   */
  readonly writeRetryDelayMs?: number;
}

function normalizeClusterHashSlotPrefix(rawTag: string | undefined): string {
  if (rawTag === undefined) return "";
  let trimmed = rawTag.trim();
  if (trimmed.length === 0) {
    throw new RangeError("createPgRedisCacheStore: clusterHashTag must not be empty when specified");
  }
  if (trimmed.startsWith("{") && trimmed.endsWith("}") && trimmed.length > 2) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (trimmed.length === 0 || trimmed.includes("{") || trimmed.includes("}")) {
    throw new RangeError("createPgRedisCacheStore: clusterHashTag must not contain nested '{' or '}' braces");
  }
  return `{${trimmed}}:`;
}

async function runWithStorageWriteRetry<T>(
  retries: number,
  delayMs: number,
  operation: () => Promise<T>,
): Promise<T> {
  let attempt = 0;
  for (;;) {
    try {
      return await operation();
    } catch (error) {
      if (attempt >= retries) {
        throw error;
      }
      attempt += 1;
      if (delayMs > 0) {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, delayMs);
        });
      }
    }
  }
}

/**
 * Adapts a `data-gateway` (or Redis-compatible JSON) client into `ReadCacheStore`
 * with optional Redis Cluster `{hashTag}` slot co-location and storage write retry resilience.
 */
export function createPgRedisCacheStore(
  client: PgRedisClientLike,
  options?: PgRedisCacheStoreOptions,
): ReadCacheStore {
  const slotPrefix = normalizeClusterHashSlotPrefix(options?.clusterHashTag);
  const writeRetryAttempts = options?.writeRetryAttempts ?? 0;
  if (!Number.isInteger(writeRetryAttempts) || writeRetryAttempts < 0) {
    throw new RangeError("createPgRedisCacheStore: writeRetryAttempts must be an integer >= 0");
  }
  const writeRetryDelayMs = options?.writeRetryDelayMs ?? 0;
  if (!Number.isFinite(writeRetryDelayMs) || writeRetryDelayMs < 0) {
    throw new RangeError("createPgRedisCacheStore: writeRetryDelayMs must be >= 0");
  }

  const formatDataKey = (key: string): string =>
    slotPrefix.length > 0 && !key.startsWith(slotPrefix) ? `${slotPrefix}${key}` : key;
  const formatTagKey = (tag: string): string =>
    slotPrefix.length > 0 ? `${slotPrefix}tag:${tag}` : `tag:${tag}`;

  return {
    async get(key) {
      const raw = await client.get(formatDataKey(key));
      if (raw === null || raw === undefined) return undefined;
      return JSON.parse(raw) as unknown;
    },
    async set(key, value, ttlSeconds) {
      const storageKey = formatDataKey(key);
      const encoded = JSON.stringify(value);
      await runWithStorageWriteRetry(writeRetryAttempts, writeRetryDelayMs, async () => {
        await client.set(storageKey, encoded, { ex: ttlSeconds });
      });
    },
    async delete(key) {
      if (typeof client.del !== "function") return;
      const storageKey = formatDataKey(key);
      const delFn = client.del.bind(client);
      await runWithStorageWriteRetry(writeRetryAttempts, writeRetryDelayMs, async () => {
        await delFn(storageKey);
      });
    },
    async registerTags(key, tags) {
      if (typeof client.sadd !== "function") return;
      const storageKey = formatDataKey(key);
      const saddFn = client.sadd.bind(client);
      for (const rawTag of tags) {
        const tag = rawTag.trim();
        if (!tag) continue;
        const tagKey = formatTagKey(tag);
        await runWithStorageWriteRetry(writeRetryAttempts, writeRetryDelayMs, async () => {
          await saddFn(tagKey, storageKey);
        });
      }
    },
    async invalidateTag(tag) {
      const trimmedTag = tag.trim();
      if (!trimmedTag || typeof client.smembers !== "function" || typeof client.del !== "function") {
        return 0;
      }
      const tagKey = formatTagKey(trimmedTag);
      const smembersFn = client.smembers.bind(client);
      const delFn = client.del.bind(client);
      return await runWithStorageWriteRetry(writeRetryAttempts, writeRetryDelayMs, async () => {
        const members = await smembersFn(tagKey);
        if (members.length === 0) return 0;
        await delFn(...members, tagKey);
        return members.length;
      });
    },
  };
}
