import { SQL } from "bun";
import { createPgListener, type PgListenerHandle } from "@postgresx/bun-listen";
import { createBunSqlAdapter } from "@postgresx/noredis/adapters/bun";
import { createPgKvCache, type PgKvCache, type PgKvCacheListenerFactory, type PgKvCacheNotifyOptions, type PgKvCacheStats } from "@postgresx/noredis/kv";
import type { PgSqlLike } from "@postgresx/noredis";
import { createBudgetedAdapter, createDatabaseBudget, type DatabaseBudget } from "./database-budget";
import { recordInvalidationPublish, recordTransactionRetry, recordTransactionRetryExhausted } from "./metrics";
import { createTenantRateLimitPrimitives, type TenantRateLimitPrimitives } from "./ratelimit-store";
import {
  loadTenantDatabaseConfig,
  TenantConfigError,
  type TenantDatabaseConfig,
} from "./tenant-config";

export interface TenantCache {
  get<T = unknown>(key: string): Promise<T | null>;
  mget(keys: readonly string[]): Promise<Map<string, unknown>>;
  set<T = unknown>(
    key: string,
    value: T,
    options?: { ttlMs?: number | null },
  ): Promise<boolean>;
  mset<T = unknown>(
    entries: ReadonlyArray<readonly [string, T]>,
    options?: { ttlMs?: number | null },
  ): Promise<void>;
  delete(key: string): Promise<boolean>;
  ttl(key: string): Promise<number | null>;
  getset<T>(
    key: string,
    value: T,
    decode: (value: unknown) => T,
  ): Promise<T | null>;
  getdel<T = unknown>(key: string): Promise<T | null>;
  flush(): Promise<number>;
  cleanupExpired?(limit?: number): Promise<number>;
  stats?(): PgKvCacheStats;
}

interface TenantCacheBackend {
  cache: TenantCache;
  ratelimit?: TenantRateLimitPrimitives;
  close(): Promise<void>;
}

interface TenantCacheEntry extends TenantCacheBackend {
  ref: string;
  fingerprint: string;
  lastUsedAt: number;
  leases: number;
  retiring: boolean;
  closePromise: Promise<void> | null;
  resolveLeaseDrain: (() => void) | null;
}

export interface TenantCacheLease {
  cache: TenantCache;
  ratelimit?: TenantRateLimitPrimitives;
  release(): void;
}

export interface TenantCacheL1Options {
  maxEntries: number;
  ttlMs: number;
  negativeTtlMs: number;
  maxBytes: number;
  maxEntryBytes: number;
}

export interface TenantCacheRegistrySnapshot {
  activeTenants: number;
  maxTenants: number;
  connectionsPerTenant: number;
  l1: {
    enabled: true;
    maxEntries: number;
    ttlMs: number;
    /** L1 read hits summed over the tenant caches currently held. */
    hits: number;
    /** L1 read misses summed over the tenant caches currently held. */
    misses: number;
    /** Reads served from a cached L2 miss (negative cache). */
    negativeHits: number;
    /** Reads currently coalesced into an in-flight query. */
    inflightReads: number;
    /** Reads that joined an in-flight query for the same key. */
    coalescedReads: number;
    /** Approximate bytes held across the tenant L1 caches currently held. */
    bytes: number;
    /** Tenants whose L1 is paused because the invalidation listener is unhealthy. */
    pausedTenants: number;
  };
  tenants: Array<{
    projectRef: string;
    leases: number;
    lastUsedAt: string;
  }>;
}

export interface TenantCacheProjectStatus {
  projectRef: string;
  configured: boolean;
  active: boolean;
  configurationCurrent: boolean;
  leases: number;
  lastUsedAt: string | null;
}

export class TenantCapacityError extends Error {
  readonly status = 503;

  constructor() {
    super("pgredis runtime tenant capacity is temporarily exhausted");
    this.name = "TenantCapacityError";
  }
}

class TenantGenerationChangedError extends Error {
  constructor() {
    super("pgredis tenant configuration changed during backend creation");
    this.name = "TenantGenerationChangedError";
  }
}

export interface TenantCacheRegistryOptions {
  tenantsDir: string;
  maxTenants: number;
  connectionsPerTenant: number;
  tenantIdleMs: number;
  l1MaxEntries: number;
  l1TtlMs: number;
  l1NegativeTtlMs?: number;
  l1MaxBytes?: number;
  l1MaxEntryBytes?: number;
  cleanupBatchSize?: number;
  now?: () => number;
  loadConfig?: (tenantsDir: string, ref: string) => Promise<TenantDatabaseConfig>;
  createBackend?: (
    ref: string,
    config: TenantDatabaseConfig,
    connectionsPerTenant: number,
    l1: TenantCacheL1Options,
  ) => Promise<TenantCacheBackend>;
  /** Overrides how tenant L1 invalidation is published and observed. */
  invalidationTransport?: InvalidationTransport;
  /** Aggregate ceiling on concurrently held tenant database operations. */
  maxTotalConnections?: number;
}

const CACHE_NAMESPACE = "supacloud-edge-runtime";
const CACHE_TABLE = "public.supacloud_pgredis_kv";
export const PGREDIS_NOTIFY_CHANNEL = "supacloud_pgredis_invalidate";

function isSerializationFailure(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if ("code" in error && error.code === "40001") return true;
  return "cause" in error && isSerializationFailure(error.cause);
}

function notification(op: "set" | "delete", key: string): string {
  return JSON.stringify({ namespace: CACHE_NAMESPACE, op, key });
}

/** Publishes one invalidation within the caller's transaction. */
export type InvalidationPublisher = (
  tx: PgSqlLike,
  op: "set" | "delete",
  key: string,
) => Promise<void>;

/**
 * Cross-instance L1 invalidation seam. The default transport publishes and
 * listens on the shared PostgreSQL NOTIFY channel; a single-instance
 * deployment can swap in a local-only transport that skips both while keeping
 * local L1 invalidation intact.
 */
export interface InvalidationTransport {
  readonly crossInstance: boolean;
  ownerNotifyOptions(createListener: PgKvCacheListenerFactory): false | PgKvCacheNotifyOptions;
  transactionNotifyOptions(): false | PgKvCacheNotifyOptions;
  publish: InvalidationPublisher;
}

export function createNotifyInvalidationTransport(channel: string): InvalidationTransport {
  const notifyOptions: PgKvCacheNotifyOptions = { channel };
  return {
    crossInstance: true,
    ownerNotifyOptions(createListener) {
      return { channel, clearL1OnReconnect: true, listener: createListener };
    },
    transactionNotifyOptions() {
      return notifyOptions;
    },
    async publish(tx, op, key) {
      recordInvalidationPublish(op);
      await tx.unsafe("SELECT pg_notify($1, $2)", [channel, notification(op, key)]);
    },
  };
}

export function createLocalInvalidationTransport(): InvalidationTransport {
  return {
    crossInstance: false,
    ownerNotifyOptions() {
      return false;
    },
    transactionNotifyOptions() {
      return false;
    },
    async publish() {},
  };
}

async function defaultInvalidationPublisher(
  tx: PgSqlLike,
  op: "set" | "delete",
  key: string,
): Promise<void> {
  await tx.unsafe("SELECT pg_notify($1, $2)", [PGREDIS_NOTIFY_CHANNEL, notification(op, key)]);
}

function deserializeJsonValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

interface TransactionCache {
  set<T = unknown>(key: string, value: T, options?: { ttlMs?: number | null }): Promise<boolean>;
  mset<T = unknown>(
    entries: Iterable<readonly [string, T]>,
    options?: { ttlMs?: number | null },
  ): Promise<void>;
  delete(key: string): Promise<boolean>;
  getdel<T = unknown>(key: string): Promise<T | null>;
  clearNamespace(): Promise<number>;
}

interface LocalCache {
  get<T = unknown>(key: string): Promise<T | null>;
  mget(keys: readonly string[]): Promise<Map<string, unknown>>;
  ttl(key: string): Promise<number | null>;
  invalidate(key: string): void;
  invalidateAll(): void;
  stats?(): PgKvCacheStats;
}

export function createTransactionalTenantCache(
  adapter: PgSqlLike,
  cache: LocalCache,
  createTransactionCache: (tx: PgSqlLike) => TransactionCache,
  cleanupExpired?: (limit?: number) => Promise<number>,
  publishInvalidation: InvalidationPublisher = defaultInvalidationPublisher,
): TenantCache {
  const transaction = async <T>(
    operation: (tx: PgSqlLike, txCache: TransactionCache) => Promise<T>,
    serializable = false,
  ): Promise<T> => {
    if (!adapter.begin) throw new Error("pgredis runtime requires transaction-capable PostgreSQL adapter");
    for (let attempt: number = 0; attempt < 3; attempt += 1) {
      try {
        return await adapter.begin(async (tx) => {
          if (serializable) await tx.unsafe("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");
          return operation(tx, createTransactionCache(tx));
        });
      } catch (error) {
        if (!isSerializationFailure(error)) throw error;
        if (attempt === 2) {
          recordTransactionRetryExhausted();
          throw error;
        }
        recordTransactionRetry();
      }
    }
    throw new Error("pgredis transaction retry exhausted");
  };

  return {
    get: <T = unknown>(key: string) => cache.get<T>(key),
    mget: (keys: readonly string[]) => cache.mget(keys),
    ttl: (key) => cache.ttl(key),
    async set(key, value, options) {
      const writeAccepted = await transaction((_tx, txCache) => txCache.set(key, value, options));
      cache.invalidate(key);
      return writeAccepted;
    },
    async mset<T = unknown>(
      entries: ReadonlyArray<readonly [string, T]>,
      options?: { ttlMs?: number | null },
    ) {
      if (entries.length === 0) return;
      await transaction((_tx, txCache) => txCache.mset(entries, options));
      for (const [key] of entries) cache.invalidate(key);
    },
    async delete(key) {
      const deleted = await transaction((_tx, txCache) => txCache.delete(key));
      cache.invalidate(key);
      return deleted;
    },
    async getset<T>(key: string, value: T, decode: (value: unknown) => T) {
      const serialized = JSON.stringify(value);
      const previousValue = await transaction<unknown | null>(async (tx) => {
        const rows = await tx.unsafe<{ value: unknown }>(
          `SELECT value
           FROM ${CACHE_TABLE}
           WHERE namespace = $1
             AND key = $2
             AND (expires_at IS NULL OR expires_at > NOW())
           FOR UPDATE`,
          [CACHE_NAMESPACE, key],
        );
        await tx.unsafe(
          `INSERT INTO ${CACHE_TABLE} (namespace, key, value, expires_at, updated_at)
           VALUES ($1, $2, $3::jsonb, NULL, NOW())
           ON CONFLICT (namespace, key) DO UPDATE
           SET value = EXCLUDED.value,
               expires_at = NULL,
               updated_at = NOW()`,
          [CACHE_NAMESPACE, key, serialized],
        );
        await publishInvalidation(tx, "set", key);
        return rows[0] ? deserializeJsonValue(rows[0].value) : null;
      }, true);
      cache.invalidate(key);
      return previousValue === null ? null : decode(previousValue);
    },
    async getdel<T = unknown>(key: string) {
      const deletedValue = await transaction((_tx, txCache) => txCache.getdel<T>(key));
      cache.invalidate(key);
      return deletedValue;
    },
    async flush() {
      const deleted = await transaction((_tx, txCache) => txCache.clearNamespace());
      cache.invalidateAll();
      return deleted;
    },
    cleanupExpired: cleanupExpired
      ? (limit = 500) => cleanupExpired(Math.max(1, Math.min(Math.trunc(limit), 10_000)))
      : undefined,
    stats: cache.stats ? () => cache.stats!() : undefined,
  };
}

function waitForListener(listener: PgListenerHandle, timeoutMs = 5_000): Promise<void> {
  const health = listener.getHealth();
  if (health.connected) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let settled: boolean = false;
    const timer = setTimeout(() => finish(new Error("pgredis LISTEN connection timed out")), timeoutMs);
    const offConnected = listener.on("connected", () => finish());
    const offError = listener.on("error", (error) => finish(error));
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      offConnected();
      offError();
      if (error) reject(error);
      else resolve();
    };
  });
}

export function clearL1AfterListenerConnect(
  listener: { on(event: "connected", handler: () => void): () => void },
  cache: Pick<PgKvCache, "invalidateAll">,
): () => void {
  return listener.on("connected", () => cache.invalidateAll());
}

async function createPostgresBackend(
  _ref: string,
  config: TenantDatabaseConfig,
  connectionsPerTenant: number,
  l1: TenantCacheL1Options,
  transport: InvalidationTransport,
  budget: DatabaseBudget | undefined,
): Promise<TenantCacheBackend> {
  const sql = new SQL({
    url: config.databaseUrl,
    max: connectionsPerTenant,
    idleTimeout: 30,
    maxLifetime: 3_600,
    connectionTimeout: 10,
  });
  const rawAdapter = createBunSqlAdapter(sql);
  const adapter = budget ? createBudgetedAdapter(rawAdapter, budget) : rawAdapter;
  let listener: PgListenerHandle | null = null;
  let connectedUnsubscribe: (() => void) | null = null;
  const unsubscribeConnected = () => connectedUnsubscribe?.();
  let cache: PgKvCache;
  cache = createPgKvCache({
    sql: adapter,
    namespace: CACHE_NAMESPACE,
    tableName: CACHE_TABLE,
    l1: {
      max: l1.maxEntries,
      ttlMs: l1.ttlMs,
      negativeTtlMs: l1.negativeTtlMs,
      maxBytes: l1.maxBytes,
      maxEntryBytes: l1.maxEntryBytes,
    },
    notify: transport.ownerNotifyOptions(({ channels, onNotify }) => {
      listener = createPgListener(config.databaseUrl, channels, onNotify, { logger: false });
      return listener;
    }),
  });

  try {
    if (transport.crossInstance) {
      if (!listener) throw new Error("pgredis invalidation listener was not created");
      connectedUnsubscribe = clearL1AfterListenerConnect(listener, cache);
      await waitForListener(listener);
    }
    await cache.ensureSchema({ unlogged: true });
  } catch (error) {
    unsubscribeConnected();
    cache.stopInvalidationListener();
    await sql.close({ timeout: 0 });
    throw error;
  }

  const transactionalCache = createTransactionalTenantCache(
    adapter,
    cache,
    (tx) => createPgKvCache({
      sql: tx,
      namespace: CACHE_NAMESPACE,
      tableName: CACHE_TABLE,
      l1: false,
      notify: transport.transactionNotifyOptions(),
    }),
    cache.cleanupExpired.bind(cache),
    transport.publish,
  );

  return {
    cache: transactionalCache,
    ratelimit: createTenantRateLimitPrimitives(adapter),
    async close() {
      unsubscribeConnected();
      cache.stopInvalidationListener();
      await sql.close({ timeout: 5 });
    },
  };
}

export class TenantCacheRegistry {
  private readonly entries = new Map<string, TenantCacheEntry>();
  private readonly tenantLocks = new Map<string, Promise<void>>();
  private readonly retired = new Set<TenantCacheEntry>();
  private creating = 0;
  private shuttingDown = false;
  private readonly now: () => number;
  private readonly loadConfig: NonNullable<TenantCacheRegistryOptions["loadConfig"]>;
  private readonly createBackend: NonNullable<TenantCacheRegistryOptions["createBackend"]>;
  private readonly databaseBudgetState: DatabaseBudget | undefined;

  constructor(private readonly options: TenantCacheRegistryOptions) {
    this.now = options.now || Date.now;
    this.loadConfig = options.loadConfig || loadTenantDatabaseConfig;
    this.databaseBudgetState = options.maxTotalConnections === undefined
      ? undefined
      : createDatabaseBudget(options.maxTotalConnections);
    this.createBackend = options.createBackend
      || ((ref, config, connectionsPerTenant, l1) => createPostgresBackend(
        ref,
        config,
        connectionsPerTenant,
        l1,
        options.invalidationTransport ?? createNotifyInvalidationTransport(PGREDIS_NOTIFY_CHANNEL),
        this.databaseBudgetState,
      ));
  }

  async acquire(ref: string): Promise<TenantCacheLease> {
    if (this.shuttingDown) throw new Error("pgredis runtime is shutting down");
    const entry = await this.acquireEntry(ref);
    if (this.shuttingDown) {
      this.releaseEntry(entry);
      throw new Error("pgredis runtime is shutting down");
    }
    let released: boolean = false;
    return {
      cache: entry.cache,
      ratelimit: entry.ratelimit,
      release: () => {
        if (released) return;
        released = true;
        this.releaseEntry(entry);
      },
    };
  }

  async sweepIdle(): Promise<number> {
    const cutoff = this.now() - this.options.tenantIdleMs;
    const stale = [...this.entries.values()]
      .filter((entry) => entry.leases === 0 && entry.lastUsedAt <= cutoff);
    for (const entry of stale) this.retireEntry(entry);
    await Promise.all(stale.map((entry) => entry.closePromise));
    return stale.length;
  }

  async sweepExpired(): Promise<number> {
    const limit = this.options.cleanupBatchSize ?? 500;
    let deleted: number = 0;
    for (const entry of this.entries.values()) {
      if (entry.retiring || !entry.cache.cleanupExpired) continue;
      entry.leases += 1;
      try {
        deleted += await entry.cache.cleanupExpired(limit);
        if (entry.ratelimit) {
          deleted += await entry.ratelimit.cleanupExpired(limit);
        }
      } catch {
        // Cleanup is best effort; the next interval retries the batch.
      } finally {
        this.releaseEntry(entry);
      }
    }
    return deleted;
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    await Promise.allSettled([...this.tenantLocks.values()]);
    const allEntries = new Set([...this.entries.values(), ...this.retired.values()]);
    for (const entry of allEntries) this.retireEntry(entry);
    await Promise.all([...allEntries].map((entry) => entry.closePromise));
  }

  size(): number {
    return this.entries.size;
  }

  databaseBudgetStats(): { inFlight: number; limit: number } | undefined {
    return this.databaseBudgetState
      ? { inFlight: this.databaseBudgetState.inFlight(), limit: this.databaseBudgetState.limit }
      : undefined;
  }

  snapshot(): TenantCacheRegistrySnapshot {
    let hits = 0;
    let misses = 0;
    let negativeHits = 0;
    let inflightReads = 0;
    let coalescedReads = 0;
    let bytes = 0;
    let pausedTenants = 0;
    for (const entry of this.entries.values()) {
      const stats = entry.cache.stats?.();
      if (!stats) continue;
      hits += stats.l1Hits;
      misses += stats.l1Misses;
      negativeHits += stats.l1NegativeHits;
      inflightReads += stats.inflightReads;
      coalescedReads += stats.coalescedReads;
      bytes += stats.l1Bytes;
      if (stats.l1Paused) pausedTenants += 1;
    }
    return {
      activeTenants: this.entries.size,
      maxTenants: this.options.maxTenants,
      connectionsPerTenant: this.options.connectionsPerTenant,
      l1: {
        enabled: true,
        maxEntries: this.options.l1MaxEntries,
        ttlMs: this.options.l1TtlMs,
        hits,
        misses,
        negativeHits,
        inflightReads,
        coalescedReads,
        bytes,
        pausedTenants,
      },
      tenants: [...this.entries.values()]
        .sort((left, right) => left.ref.localeCompare(right.ref))
        .map((entry) => ({
          projectRef: entry.ref,
          leases: entry.leases,
          lastUsedAt: new Date(entry.lastUsedAt).toISOString(),
        })),
    };
  }

  async projectStatus(ref: string): Promise<TenantCacheProjectStatus> {
    let config: TenantDatabaseConfig;
    try {
      config = await this.loadConfig(this.options.tenantsDir, ref);
    } catch (error) {
      if (error instanceof TenantConfigError && error.status === 404) {
        return {
          projectRef: ref,
          configured: false,
          active: false,
          configurationCurrent: false,
          leases: 0,
          lastUsedAt: null,
        };
      }
      throw error;
    }

    const entry = this.entries.get(ref);
    return {
      projectRef: ref,
      configured: true,
      active: Boolean(entry),
      configurationCurrent: !entry || entry.fingerprint === config.fingerprint,
      leases: entry?.leases ?? 0,
      lastUsedAt: entry ? new Date(entry.lastUsedAt).toISOString() : null,
    };
  }

  private async acquireEntry(ref: string): Promise<TenantCacheEntry> {
    return this.withTenantLock(ref, async () => {
      if (this.shuttingDown) throw new Error("pgredis runtime is shutting down");
      await this.sweepIdle();
      const config = await this.loadConfig(this.options.tenantsDir, ref);
      if (this.shuttingDown) throw new Error("pgredis runtime is shutting down");
      const existing = this.entries.get(ref);
      const entry = existing?.fingerprint === config.fingerprint && !existing.retiring
        ? existing
        : await this.replaceEntry(ref, config);
      entry.leases += 1;
      entry.lastUsedAt = this.now();
      return entry;
    });
  }

  private async replaceEntry(ref: string, config: TenantDatabaseConfig): Promise<TenantCacheEntry> {
    const existing = this.entries.get(ref);
    if (existing) {
      this.retireEntry(existing);
      if (existing.leases === 0) await existing.closePromise;
    }
    this.creating += 1;
    let reservationActive: boolean = true;
    try {
      await this.evictForCapacity();
      const backend = await this.createBackend(
        ref,
        config,
        this.options.connectionsPerTenant,
        this.l1Options(),
      );
      const entry = this.createEntry(ref, config.fingerprint, backend);
      let latestConfig: TenantDatabaseConfig;
      try {
        latestConfig = await this.loadConfig(this.options.tenantsDir, ref);
      } catch (error) {
        this.creating -= 1;
        reservationActive = false;
        this.retireEntry(entry);
        await entry.closePromise;
        throw error;
      }
      if (latestConfig.fingerprint !== config.fingerprint || this.shuttingDown) {
        this.creating -= 1;
        reservationActive = false;
        this.retireEntry(entry);
        await entry.closePromise;
        if (this.shuttingDown) throw new Error("pgredis runtime is shutting down");
        throw new TenantGenerationChangedError();
      }
      this.creating -= 1;
      reservationActive = false;
      this.entries.set(ref, entry);
      return entry;
    } finally {
      if (reservationActive) this.creating -= 1;
    }
  }

  private l1Options(): TenantCacheL1Options {
    return {
      maxEntries: this.options.l1MaxEntries,
      ttlMs: this.options.l1TtlMs,
      negativeTtlMs: this.options.l1NegativeTtlMs ?? 0,
      maxBytes: this.options.l1MaxBytes ?? 0,
      maxEntryBytes: this.options.l1MaxEntryBytes ?? 0,
    };
  }

  private async evictForCapacity(): Promise<void> {
    while (this.entries.size + this.retired.size + this.creating > this.options.maxTenants) {
      const oldest = [...this.entries.values()]
        .filter((entry) => entry.leases === 0)
        .sort((left, right) => left.lastUsedAt - right.lastUsedAt)[0];
      if (!oldest) throw new TenantCapacityError();
      this.retireEntry(oldest);
      await oldest.closePromise;
    }
  }

  private retireEntry(entry: TenantCacheEntry): void {
    if (entry.retiring) return;
    entry.retiring = true;
    if (this.entries.get(entry.ref) === entry) this.entries.delete(entry.ref);
    this.retired.add(entry);
    entry.closePromise = new Promise<void>((resolve) => {
      if (entry.leases === 0) resolve();
      else entry.resolveLeaseDrain = resolve;
    }).then(async () => {
      await entry.close();
      this.retired.delete(entry);
    });
  }

  private createEntry(
    ref: string,
    fingerprint: string,
    backend: TenantCacheBackend,
  ): TenantCacheEntry {
    return {
      ...backend,
      ref,
      fingerprint,
      lastUsedAt: this.now(),
      leases: 0,
      retiring: false,
      closePromise: null,
      resolveLeaseDrain: null,
    };
  }

  private releaseEntry(entry: TenantCacheEntry): void {
    entry.leases -= 1;
    entry.lastUsedAt = this.now();
    if (entry.retiring && entry.leases === 0) {
      entry.resolveLeaseDrain?.();
      entry.resolveLeaseDrain = null;
    }
  }

  private async withTenantLock<T>(ref: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.tenantLocks.get(ref) || Promise.resolve();
    let releaseLock: () => void = () => {};
    const current = new Promise<void>((resolve) => { releaseLock = resolve; });
    this.tenantLocks.set(ref, current);
    await previous;
    try {
      return await operation();
    } finally {
      releaseLock();
      if (this.tenantLocks.get(ref) === current) this.tenantLocks.delete(ref);
    }
  }
}
