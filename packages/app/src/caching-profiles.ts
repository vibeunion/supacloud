/**
 * `Metalama.Patterns.Caching` (`2025.1` / `2026.1` LTS / `2027.0`) `CachingProfile` registry,
 * distributed stampede lock timeout (`LockingStrategy` / `AcquireLockTimeout` / `OnLockTimeout`),
 * `SlidingExpiration`, and background refresh queue overload backoff (`IsBackgroundTaskQueueOverloaded`).
 *
 * Strictly honors SupaCloud's 5 frozen Metalama architectural ceilings:
 * - Zero runtime reflection, zero proxies, zero `eval` / `new Function`.
 * - Pure static DI tokens (`CACHING_PROFILES`, `CACHE_LOCK_MANAGER`) with deterministic Precedence:
 *   explicit operation/fabric option overrides named `CachingProfileSpec` defaults.
 */
import { AspectExecutionError, type AspectContext } from "./aspect";
import {
  deepFreezeCacheSnapshot,
  finalizeReadCacheKey,
  invokeResilientCacheStoreOp,
  type ReadCacheErrorHandler,
  type ReadCacheStoreErrorStrategy,
} from "./memoization";
import { InjectionToken } from "./token";

export type ReadCacheVaryByMode = "tenant" | "principal" | "public";

export type CacheLockTimeoutStrategy = "throw" | "bypass" | "serve-stale";

export interface CacheLockHandle {
  release(): void | Promise<void>;
}

/**
 * Distributed or in-process stampede lock port (`Metalama.Patterns.Caching.Locking` equivalent).
 * Implementations (e.g. Redis `SET NX PX`, PostgreSQL advisory lock, or `createInMemoryCacheLockManager`)
 * return a `CacheLockHandle` when acquired within `timeoutMs`, or `null` on lock acquisition timeout.
 */
export interface CacheLockManager {
  tryAcquire(key: string, timeoutMs: number): Promise<CacheLockHandle | null>;
}

/**
 * Deterministic FIFO in-memory stampede lock manager with bounded `timeoutMs` acquisition budget.
 */
export function createInMemoryCacheLockManager(): CacheLockManager {
  interface Waiter {
    readonly resolve: (handle: CacheLockHandle | null) => void;
    timer?: ReturnType<typeof setTimeout>;
  }
  const activeQueues = new Map<string, Waiter[]>();

  const makeHandle = (key: string): CacheLockHandle => {
    let released = false;
    return {
      release() {
        if (released) return;
        released = true;
        const queue = activeQueues.get(key);
        if (!queue || queue.length === 0) {
          activeQueues.delete(key);
          return;
        }
        const nextWaiter = queue.shift()!;
        if (nextWaiter.timer !== undefined) {
          clearTimeout(nextWaiter.timer);
        }
        nextWaiter.resolve(makeHandle(key));
      },
    };
  };

  return {
    async tryAcquire(key: string, timeoutMs: number): Promise<CacheLockHandle | null> {
      if (!activeQueues.has(key)) {
        activeQueues.set(key, []);
        return makeHandle(key);
      }
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        return null;
      }
      const queue = activeQueues.get(key)!;
      return await new Promise<CacheLockHandle | null>((resolve) => {
        const waiter: Waiter = { resolve };
        waiter.timer = setTimeout(() => {
          const currentQueue = activeQueues.get(key);
          if (currentQueue) {
            const idx = currentQueue.indexOf(waiter);
            if (idx !== -1) currentQueue.splice(idx, 1);
          }
          resolve(null);
        }, timeoutMs);
        (waiter.timer as { unref?: () => void } | undefined)?.unref?.();
        queue.push(waiter);
      });
    },
  };
}

/**
 * Named `CachingProfile` configuration (`Metalama.Patterns.Caching.CachingProfile` alignment).
 * Explicit call-site / fabric `readCacheAspect({ ... })` options override profile defaults.
 */
export interface CachingProfileSpec {
  /** When `false`, completely bypasses cache reads/writes/locks and invokes `next()` directly. */
  readonly isEnabled?: boolean;
  /** `AbsoluteExpiration` TTL in seconds (must be `> 0`). */
  readonly ttlSeconds?: number;
  /** `SlidingExpiration` idle window in seconds refreshed upon every cache hit (must be `> 0`). */
  readonly slidingExpirationSeconds?: number;
  /** `AutoReload` / stale-while-revalidate grace window in seconds beyond `ttlSeconds` (`>= 0`). */
  readonly staleWhileRevalidateSeconds?: number;
  /** Serve stale cached payload when foreground revalidation throws (default `true`). */
  readonly staleIfError?: boolean;
  /** Coalesce concurrent cold misses for the same key (default `true`). */
  readonly singleflight?: boolean;
  /** Tenant/principal/public scope isolation prefix. */
  readonly varyBy?: ReadCacheVaryByMode;
  /** Explicit opt-in required when `varyBy: "public"` is used on a non-public route (`SC4044` / `SC4056`). */
  readonly allowSharedPublicCache?: boolean;
  /** Maximum cache-key length before 128-bit hash compression (`Metalama 2026.1`; default `128`). */
  readonly maxKeyLength?: number;
  /** Rolling-upgrade schema version prefix (`v<schemaVersion>:`). */
  readonly schemaVersion?: string | number;
  /** Deep-freeze cached snapshots before storing and returning (`Metalama 2026.1` L1 mutation guard). */
  readonly freezeSnapshots?: boolean;
  /** Store failure handling (`"bypass"` fail-open fallback to `next()` by default, or `"throw"`). */
  readonly onStoreError?: ReadCacheStoreErrorStrategy;
  /** Maximum time (ms) a follower waits on a stampede lock before `onLockTimeout` fires (`AcquireLockTimeout`). */
  readonly acquireLockTimeoutMs?: number;
  /** Action taken when stampede lock acquisition exceeds `acquireLockTimeoutMs` (`OnLockTimeout`, default `"throw"`). */
  readonly onLockTimeout?: CacheLockTimeoutStrategy;
}

export interface CachingProfileRegistry {
  readonly profiles: Readonly<Record<string, Readonly<CachingProfileSpec>>>;
  get(name: string): Readonly<CachingProfileSpec> | undefined;
  has(name: string): boolean;
}

const VALID_LOCK_TIMEOUT_STRATEGIES = new Set<CacheLockTimeoutStrategy>([
  "throw",
  "bypass",
  "serve-stale",
]);

function validateProfileNumericBounds(label: string, spec: CachingProfileSpec): void {
  if (spec.ttlSeconds !== undefined && (!Number.isFinite(spec.ttlSeconds) || spec.ttlSeconds <= 0)) {
    throw new RangeError(`${label}: ttlSeconds must be > 0`);
  }
  if (
    spec.slidingExpirationSeconds !== undefined
    && (!Number.isFinite(spec.slidingExpirationSeconds) || spec.slidingExpirationSeconds <= 0)
  ) {
    throw new RangeError(`${label}: slidingExpirationSeconds must be > 0`);
  }
  if (
    spec.staleWhileRevalidateSeconds !== undefined
    && (!Number.isFinite(spec.staleWhileRevalidateSeconds) || spec.staleWhileRevalidateSeconds < 0)
  ) {
    throw new RangeError(`${label}: staleWhileRevalidateSeconds must be >= 0`);
  }
  if (
    spec.acquireLockTimeoutMs !== undefined
    && (!Number.isFinite(spec.acquireLockTimeoutMs) || spec.acquireLockTimeoutMs < 0)
  ) {
    throw new RangeError(`${label}: acquireLockTimeoutMs must be >= 0`);
  }
  if (spec.onLockTimeout !== undefined && !VALID_LOCK_TIMEOUT_STRATEGIES.has(spec.onLockTimeout)) {
    throw new RangeError(`${label}: onLockTimeout must be "throw" | "bypass" | "serve-stale"`);
  }
}

/**
 * Builds an immutable, validated `CachingProfileRegistry` for static DI (`CACHING_PROFILES`).
 */
export function createCachingProfileRegistry(
  profiles: Readonly<Record<string, CachingProfileSpec>>,
): CachingProfileRegistry {
  if (profiles === null || typeof profiles !== "object" || Array.isArray(profiles)) {
    throw new TypeError("createCachingProfileRegistry requires a plain object mapping profile names to CachingProfileSpec");
  }
  const normalized: Record<string, Readonly<CachingProfileSpec>> = {};
  for (const [rawName, spec] of Object.entries(profiles)) {
    const name = rawName.trim();
    if (!name) {
      throw new RangeError("createCachingProfileRegistry: profile name must not be empty");
    }
    if (spec === null || typeof spec !== "object" || Array.isArray(spec)) {
      throw new TypeError(`createCachingProfileRegistry: profile "${name}" must be a CachingProfileSpec object`);
    }
    validateProfileNumericBounds(`CachingProfile "${name}"`, spec);
    normalized[name] = Object.freeze({ ...spec });
  }
  const frozenMap = Object.freeze(normalized);
  return Object.freeze({
    profiles: frozenMap,
    get(name: string) {
      return Object.hasOwn(frozenMap, name) ? frozenMap[name] : undefined;
    },
    has(name: string) {
      return Object.hasOwn(frozenMap, name);
    },
  });
}

/** Canonical application-scoped static DI token for `CachingProfileRegistry`. */
export const CACHING_PROFILES = new InjectionToken<CachingProfileRegistry>("supacloud.caching-profiles", {
  scope: "application",
});

/** Alias port token for `CACHING_PROFILES` (`CACHING_PROFILES_PORT === CACHING_PROFILES`). */
export const CACHING_PROFILES_PORT: InjectionToken<CachingProfileRegistry> = CACHING_PROFILES;

/** Canonical application-scoped static DI token for distributed/in-process `CacheLockManager`. */
export const CACHE_LOCK_MANAGER = new InjectionToken<CacheLockManager>("supacloud.cache-lock-manager", {
  scope: "application",
});

/** Alias port token for `CACHE_LOCK_MANAGER` (`CACHE_LOCK_MANAGER_PORT === CACHE_LOCK_MANAGER`). */
export const CACHE_LOCK_MANAGER_PORT: InjectionToken<CacheLockManager> = CACHE_LOCK_MANAGER;

export interface ReadCacheStoreLike {
  get(key: string): Promise<unknown | undefined>;
  set(key: string, value: unknown, ttlSeconds: number): Promise<void>;
  registerTags?(key: string, tags: readonly string[]): Promise<void>;
}

export interface ReadCacheRuntimeConfig {
  readonly store: ReadCacheStoreLike;
  readonly ttlSeconds?: number | undefined;
  readonly profile?: string | undefined;
  readonly profiles?: CachingProfileRegistry | Readonly<Record<string, CachingProfileSpec>> | null | undefined;
  readonly isEnabled?: boolean | undefined;
  readonly slidingExpirationSeconds?: number | undefined;
  readonly acquireLockTimeoutMs?: number | undefined;
  readonly onLockTimeout?: CacheLockTimeoutStrategy | undefined;
  readonly lockManager?: CacheLockManager | null | undefined;
  /** Backpressure predicate (`Metalama 2026.1` `IsBackgroundTaskQueueOverloaded`); skips background SWR refresh when `true`. */
  readonly isOverloaded?: (() => boolean) | undefined;
  readonly keyFn?: ((context: AspectContext) => string) | undefined;
  readonly varyBy?: ReadCacheVaryByMode | undefined;
  readonly defaultVaryBy?: ReadCacheVaryByMode | undefined;
  readonly namespace?: string | undefined;
  readonly shouldCache?: ((result: unknown) => boolean) | undefined;
  readonly tags?: readonly string[] | ((context: AspectContext) => readonly string[]) | undefined;
  readonly singleflight?: boolean | undefined;
  readonly staleWhileRevalidateSeconds?: number | undefined;
  readonly staleIfError?: boolean | undefined;
  readonly revalidate?: ((context: AspectContext) => Promise<unknown>) | undefined;
  readonly waitUntil?: ((promise: Promise<unknown>) => void) | undefined;
  readonly now?: (() => number) | undefined;
  readonly maxKeyLength?: number | undefined;
  readonly schemaVersion?: string | number | undefined;
  readonly freezeSnapshots?: boolean | undefined;
  readonly onStoreError?: ReadCacheStoreErrorStrategy | undefined;
  readonly onCacheError?: ReadCacheErrorHandler | undefined;
  readonly onRevalidateError?: ((error: unknown, context: AspectContext, cacheKey: string) => void) | undefined;
}

interface ReadCacheSwrEnvelope {
  readonly __supacloudReadCacheSwr: 1;
  readonly freshUntilMs: number;
  readonly payload: unknown;
}

function isReadCacheSwrEnvelope(value: unknown): value is ReadCacheSwrEnvelope {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    record["__supacloudReadCacheSwr"] === 1
    && typeof record["freshUntilMs"] === "number"
    && Number.isFinite(record["freshUntilMs"])
    && Object.hasOwn(record, "payload")
  );
}

function isCachingProfileRegistry(
  value: CachingProfileRegistry | Readonly<Record<string, CachingProfileSpec>>,
): value is CachingProfileRegistry {
  return typeof (value as CachingProfileRegistry).get === "function"
    && typeof (value as CachingProfileRegistry).has === "function";
}

function lookupNamedProfile(
  profileName: string,
  profilesSource: CachingProfileRegistry | Readonly<Record<string, CachingProfileSpec>> | null | undefined,
): Readonly<CachingProfileSpec> | undefined {
  if (!profilesSource) return undefined;
  if (isCachingProfileRegistry(profilesSource)) {
    if (!profilesSource.has(profileName)) {
      throw new AspectExecutionError("ASPECT_CACHE_UNKNOWN_PROFILE");
    }
    return profilesSource.get(profileName);
  }
  if (!Object.hasOwn(profilesSource, profileName)) {
    throw new AspectExecutionError("ASPECT_CACHE_UNKNOWN_PROFILE");
  }
  return profilesSource[profileName];
}

/**
 * Compiles a zero-reflection read-cache execution runner honoring `CachingProfile` cascade,
 * `slidingExpirationSeconds`, `isOverloaded` background backoff, and distributed/in-process
 * `acquireLockTimeoutMs` + `onLockTimeout`.
 */
export function buildReadCacheRunner(
  options: ReadCacheRuntimeConfig,
  helpers: {
    readonly createDefaultKey: (namespace: string, input: unknown) => string;
    readonly extractScopePrefix: (context: AspectContext, varyBy: ReadCacheVaryByMode) => string;
  },
): (context: AspectContext, next: () => unknown | Promise<unknown>) => Promise<unknown> {
  const profileName = options.profile !== undefined ? options.profile.trim() : undefined;
  if (options.profile !== undefined && !profileName) {
    throw new RangeError("createReadCacheAspect: profile must be a non-empty string");
  }

  // Validate eager numeric arguments when supplied directly without a lazy profile registry.
  if (options.ttlSeconds !== undefined && (!Number.isFinite(options.ttlSeconds) || options.ttlSeconds <= 0)) {
    throw new RangeError("createReadCacheAspect: ttlSeconds must be > 0");
  }
  if (options.ttlSeconds === undefined && profileName === undefined) {
    throw new RangeError("createReadCacheAspect: ttlSeconds must be > 0");
  }
  if (
    options.staleWhileRevalidateSeconds !== undefined
    && (!Number.isFinite(options.staleWhileRevalidateSeconds) || options.staleWhileRevalidateSeconds < 0)
  ) {
    throw new RangeError("createReadCacheAspect: staleWhileRevalidateSeconds must be >= 0");
  }
  if (
    options.slidingExpirationSeconds !== undefined
    && (!Number.isFinite(options.slidingExpirationSeconds) || options.slidingExpirationSeconds <= 0)
  ) {
    throw new RangeError("createReadCacheAspect: slidingExpirationSeconds must be > 0");
  }
  if (
    options.acquireLockTimeoutMs !== undefined
    && (!Number.isFinite(options.acquireLockTimeoutMs) || options.acquireLockTimeoutMs < 0)
  ) {
    throw new RangeError("createReadCacheAspect: acquireLockTimeoutMs must be >= 0");
  }
  if (options.onLockTimeout !== undefined && !VALID_LOCK_TIMEOUT_STRATEGIES.has(options.onLockTimeout)) {
    throw new RangeError('createReadCacheAspect: onLockTimeout must be "throw" | "bypass" | "serve-stale"');
  }

  const shouldCache = options.shouldCache ?? ((value: unknown) => value !== undefined);
  const now = options.now ?? (() => Date.now());
  const inFlight = new Map<string, Promise<unknown>>();
  const fallbackInMemoryLockManager = createInMemoryCacheLockManager();

  return async (context, next) => {
    if (context.kind === "command") {
      throw new AspectExecutionError("ASPECT_CACHE_FORBIDDEN_ON_COMMAND");
    }
    const method = (context.request?.method ?? context.target?.httpMethod)?.toUpperCase();
    if (method && method !== "GET" && method !== "HEAD") {
      throw new AspectExecutionError("ASPECT_CACHE_READ_ONLY_METHOD");
    }

    const profileSpec = profileName !== undefined
      ? lookupNamedProfile(profileName, options.profiles)
      : undefined;
    if (profileSpec) {
      validateProfileNumericBounds(`CachingProfile "${profileName}"`, profileSpec);
    }

    const isEnabled = options.isEnabled ?? profileSpec?.isEnabled ?? true;
    if (!isEnabled) {
      return await next();
    }

    const ttlSeconds = options.ttlSeconds ?? profileSpec?.ttlSeconds ?? 60;
    const swrSeconds = options.staleWhileRevalidateSeconds ?? profileSpec?.staleWhileRevalidateSeconds ?? 0;
    const slidingSeconds = options.slidingExpirationSeconds ?? profileSpec?.slidingExpirationSeconds;
    const useSingleflight = (options.singleflight ?? profileSpec?.singleflight) !== false;
    const serveStaleOnError = (options.staleIfError ?? profileSpec?.staleIfError) !== false;
    const varyBy = options.varyBy ?? profileSpec?.varyBy ?? options.defaultVaryBy;
    const maxKeyLength = options.maxKeyLength ?? profileSpec?.maxKeyLength;
    const schemaVersion = options.schemaVersion ?? profileSpec?.schemaVersion;
    const freezeSnapshots = options.freezeSnapshots ?? profileSpec?.freezeSnapshots ?? false;
    const onStoreError = options.onStoreError ?? profileSpec?.onStoreError;
    const acquireLockTimeoutMs = options.acquireLockTimeoutMs ?? profileSpec?.acquireLockTimeoutMs;
    const onLockTimeout: CacheLockTimeoutStrategy =
      options.onLockTimeout ?? profileSpec?.onLockTimeout ?? "throw";
    const activeLockManager: CacheLockManager | undefined =
      options.lockManager
      ?? (acquireLockTimeoutMs !== undefined && useSingleflight ? fallbackInMemoryLockManager : undefined);

    const writeSnapshot = async (cacheKey: string, fresh: unknown): Promise<void> => {
      if (!shouldCache(fresh)) return;
      const wrote = await invokeResilientCacheStoreOp(
        "set",
        cacheKey,
        onStoreError,
        options.onCacheError,
        false,
        async () => {
          if (swrSeconds > 0) {
            const envelope: ReadCacheSwrEnvelope = {
              __supacloudReadCacheSwr: 1,
              freshUntilMs: now() + ttlSeconds * 1000,
              payload: fresh,
            };
            await options.store.set(cacheKey, envelope, ttlSeconds + swrSeconds);
          } else {
            await options.store.set(cacheKey, fresh, ttlSeconds);
          }
          return true;
        },
      );
      if (wrote && typeof options.store.registerTags === "function") {
        const resolvedTags = typeof options.tags === "function"
          ? options.tags(context)
          : (options.tags ?? context.target?.cacheTags ?? []);
        const filteredTags = resolvedTags.filter((tag) => tag.trim().length > 0);
        if (filteredTags.length > 0) {
          await invokeResilientCacheStoreOp(
            "registerTags",
            cacheKey,
            onStoreError,
            options.onCacheError,
            undefined,
            async () => {
              await options.store.registerTags!(cacheKey, filteredTags);
            },
          );
        }
      }
    };

    const runSingleflightFetch = (cacheKey: string, loader: () => Promise<unknown>): Promise<unknown> => {
      if (useSingleflight) {
        const pending = inFlight.get(cacheKey);
        if (pending !== undefined) return pending;
      }
      const task = (async () => {
        const rawFresh = await loader();
        const fresh = freezeSnapshots ? deepFreezeCacheSnapshot(rawFresh) : rawFresh;
        await writeSnapshot(cacheKey, fresh);
        return fresh;
      })();
      if (!useSingleflight) return task;
      const tracked = task.finally(() => {
        if (inFlight.get(cacheKey) === tracked) {
          inFlight.delete(cacheKey);
        }
      });
      inFlight.set(cacheKey, tracked);
      return tracked;
    };

    const runCoordinatedFetch = async (
      cacheKey: string,
      loader: () => Promise<unknown>,
      staleCandidate: { readonly hasStale: boolean; readonly payload?: unknown },
    ): Promise<unknown> => {
      if (!activeLockManager) {
        return await runSingleflightFetch(cacheKey, loader);
      }
      const budgetMs = acquireLockTimeoutMs ?? 5_000;
      const handle = await activeLockManager.tryAcquire(cacheKey, budgetMs);
      if (handle === null) {
        if (onLockTimeout === "serve-stale") {
          if (staleCandidate.hasStale) {
            return staleCandidate.payload;
          }
          const lateHit = await invokeResilientCacheStoreOp(
            "get",
            cacheKey,
            onStoreError,
            options.onCacheError,
            undefined,
            () => options.store.get(cacheKey),
          );
          if (lateHit !== undefined) {
            return isReadCacheSwrEnvelope(lateHit) ? lateHit.payload : lateHit;
          }
          throw new AspectExecutionError("ASPECT_CACHE_LOCK_TIMEOUT");
        }
        if (onLockTimeout === "bypass") {
          const rawBypass = await loader();
          return freezeSnapshots ? deepFreezeCacheSnapshot(rawBypass) : rawBypass;
        }
        throw new AspectExecutionError("ASPECT_CACHE_LOCK_TIMEOUT");
      }

      try {
        // Double-checked cache read after acquiring distributed/in-process stampede lock
        const populatedWhileWaiting = await invokeResilientCacheStoreOp(
          "get",
          cacheKey,
          onStoreError,
          options.onCacheError,
          undefined,
          () => options.store.get(cacheKey),
        );
        if (populatedWhileWaiting !== undefined) {
          if (!isReadCacheSwrEnvelope(populatedWhileWaiting)) {
            return populatedWhileWaiting;
          }
          if (now() < populatedWhileWaiting.freshUntilMs) {
            return populatedWhileWaiting.payload;
          }
        }
        const rawFresh = await loader();
        const fresh = freezeSnapshots ? deepFreezeCacheSnapshot(rawFresh) : rawFresh;
        await writeSnapshot(cacheKey, fresh);
        return fresh;
      } finally {
        await handle.release();
      }
    };

    const baseKey = options.keyFn
      ? options.keyFn(context)
      : context.target?.compiledCacheKey !== undefined && options.namespace === undefined
        ? context.target.compiledCacheKey(context.input)
        : helpers.createDefaultKey(options.namespace ?? `${context.kind}:${context.name}`, context.input);
    const scopePrefix = varyBy !== undefined ? helpers.extractScopePrefix(context, varyBy) : undefined;
    const cacheKey = finalizeReadCacheKey(baseKey, scopePrefix, schemaVersion, maxKeyLength);
    const cached = await invokeResilientCacheStoreOp(
      "get",
      cacheKey,
      onStoreError,
      options.onCacheError,
      undefined,
      () => options.store.get(cacheKey),
    );

    if (cached !== undefined) {
      if (isReadCacheSwrEnvelope(cached)) {
        if (now() < cached.freshUntilMs) {
          if (slidingSeconds !== undefined) {
            const refreshed: ReadCacheSwrEnvelope = {
              __supacloudReadCacheSwr: 1,
              freshUntilMs: now() + slidingSeconds * 1000,
              payload: cached.payload,
            };
            await invokeResilientCacheStoreOp(
              "set",
              cacheKey,
              onStoreError,
              options.onCacheError,
              undefined,
              () => options.store.set(cacheKey, refreshed, slidingSeconds + swrSeconds),
            );
          }
          return cached.payload;
        }
        if (options.revalidate) {
          if (options.isOverloaded?.() === true) {
            return cached.payload;
          }
          const revalidateLoader = options.revalidate;
          const bgTask = runSingleflightFetch(cacheKey, () => revalidateLoader(context)).catch((error: unknown) => {
            options.onRevalidateError?.(error, context, cacheKey);
          });
          options.waitUntil?.(bgTask);
          return cached.payload;
        }
        if (!activeLockManager && useSingleflight && inFlight.has(cacheKey)) {
          return cached.payload;
        }
        try {
          return await runCoordinatedFetch(
            cacheKey,
            async () => await next(),
            { hasStale: true, payload: cached.payload },
          );
        } catch (error) {
          if (error instanceof AspectExecutionError && error.code === "ASPECT_CACHE_LOCK_TIMEOUT") {
            throw error;
          }
          options.onRevalidateError?.(error, context, cacheKey);
          if (serveStaleOnError) {
            return cached.payload;
          }
          throw error;
        }
      }

      if (slidingSeconds !== undefined) {
        await invokeResilientCacheStoreOp(
          "set",
          cacheKey,
          onStoreError,
          options.onCacheError,
          undefined,
          () => options.store.set(cacheKey, cached, slidingSeconds),
        );
      }
      return cached;
    }

    return await runCoordinatedFetch(cacheKey, async () => await next(), { hasStale: false });
  };
}
