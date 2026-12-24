/**
 * Built-in static operation aspects for `@supacloud/app`.
 *
 * Composable on explicit Module / Route / Command / Job boundaries using the
 * frozen `Aspect` contract in `./aspect`. Zero runtime reflection, zero proxies,
 * zero `@angular/core` / `rxjs` / `node:async_hooks` imports.
 */
import {
  AspectExecutionError,
  defineBoundaryAdvice,
  defineInjectableAspect,
  defineInjectableAspectFactory,
  defineModuleFabric,
  defineStaticAspect,
  defineStaticAspectFactory,
  getInjectableAspectMeta,
  getStaticAspectMeta,
  INJECTABLE_ASPECT_META,
  isStaticAspectFactory,
  STATIC_ASPECT_FACTORY_META,
  STATIC_ASPECT_META,
  type AnyAspect,
  type Aspect,
  type AspectContext,
  type AspectKind,
  type BoundaryAdviceOptions,
  type InferAspectDepValue,
  type InferAspectDepsTuple,
  type InjectableAspect,
  type InjectableAspectFactory,
  type InjectableAspectOptions,
  type InjectableAspectRuntimeMeta,
  type ModuleFabricAspectRefSpec,
  type ModuleFabricImporterRule,
  type ModuleFabricNamingConventions,
  type ModuleFabricSpec,
  type ModuleFabricVerifyCommandGovernanceRule,
  type ModuleFabricVerifyRule,
  type ModuleFabricWeaveRule,
  type StaticAspectEffectKind,
  type StaticAspectEligibilityMeta,
  type StaticAspectFactory,
  type StaticAspectHttpMethod,
  type StaticAspectJsonPrimitive,
  type StaticAspectJsonValue,
  type StaticAspectMeta,
  type StaticAspectOptionsStrategy,
  type StaticAspectOrderMeta,
  type StaticAspectPrerequisiteSpec,
  type StaticAspectSemanticRole,
  type StaticAspectTargetContractMeta,
  type StaticAspectTargetMeta,
} from "./aspect";

export {
  defineBoundaryAdvice,
  defineInjectableAspect,
  defineInjectableAspectFactory,
  defineModuleFabric,
  defineStaticAspect,
  defineStaticAspectFactory,
  getInjectableAspectMeta,
  getStaticAspectMeta,
  INJECTABLE_ASPECT_META,
  isStaticAspectFactory,
  STATIC_ASPECT_FACTORY_META,
  STATIC_ASPECT_META,
  type AnyAspect,
  type BoundaryAdviceOptions,
  type InferAspectDepValue,
  type InferAspectDepsTuple,
  type InjectableAspect,
  type InjectableAspectFactory,
  type InjectableAspectOptions,
  type InjectableAspectRuntimeMeta,
  type ModuleFabricAspectRefSpec,
  type ModuleFabricImporterRule,
  type ModuleFabricNamingConventions,
  type ModuleFabricSpec,
  type ModuleFabricVerifyCommandGovernanceRule,
  type ModuleFabricVerifyRule,
  type ModuleFabricWeaveRule,
  type StaticAspectEffectKind,
  type StaticAspectEligibilityMeta,
  type StaticAspectFactory,
  type StaticAspectHttpMethod,
  type StaticAspectJsonPrimitive,
  type StaticAspectJsonValue,
  type StaticAspectMeta,
  type StaticAspectOptionsStrategy,
  type StaticAspectOrderMeta,
  type StaticAspectPrerequisiteSpec,
  type StaticAspectSemanticRole,
  type StaticAspectTargetContractMeta,
  type StaticAspectTargetMeta,
};

export interface OtelAspectSpanRecord {
  readonly name: string;
  readonly kind: AspectKind;
  readonly operation: string;
  readonly startedAtMs: number;
  readonly durationMs: number;
  readonly status: "ok" | "error";
  readonly errorName?: string;
  readonly errorMessage?: string;
  readonly attributes: Readonly<Record<string, string | number | boolean>>;
}

export interface OtelAspectOptions {
  readonly spanName?: string;
  readonly onSpan: (span: OtelAspectSpanRecord) => void | Promise<void>;
  readonly extractAttributes?: (context: AspectContext) => Record<string, string | number | boolean>;
  readonly now?: () => number;
}

/**
 * Observes `next()` duration and outcome without altering return identity,
 * mutating business inputs, or swallowing errors. Safe on routes, commands, and jobs.
 */
export function createOtelAspect(options: OtelAspectOptions): Aspect {
  const now = options.now ?? (() => Date.now());
  return defineStaticAspect(
    { effectKind: "observer", role: "telemetry" },
    async (context, next) => {
      const startedAtMs = now();
      const target = context.target;
      const baseAttrs: Record<string, string | number | boolean> = {
        "supacloud.aspect.kind": context.kind,
        "supacloud.aspect.name": context.name,
        ...(target ? { "supacloud.module": target.module } : {}),
        ...(target?.httpMethod ? { "http.request.method": target.httpMethod } : {}),
        ...(target?.routePath ? { "http.route": target.routePath } : {}),
        ...(target?.permission ? { "supacloud.permission": target.permission } : {}),
        ...(options.extractAttributes ? options.extractAttributes(context) : {}),
      };
      try {
        const result = await next();
        const durationMs = Math.max(0, now() - startedAtMs);
        await options.onSpan({
          name: options.spanName ?? `${context.kind}.${context.name}`,
          kind: context.kind,
          operation: context.name,
          startedAtMs,
          durationMs,
          status: "ok",
          attributes: Object.freeze(baseAttrs),
        });
        return result;
      } catch (error) {
        const durationMs = Math.max(0, now() - startedAtMs);
        await options.onSpan({
          name: options.spanName ?? `${context.kind}.${context.name}`,
          kind: context.kind,
          operation: context.name,
          startedAtMs,
          durationMs,
          status: "error",
          errorName: error instanceof Error ? error.name : "Error",
          errorMessage: error instanceof Error ? error.message : String(error),
          attributes: Object.freeze(baseAttrs),
        });
        throw error;
      }
    },
  );
}

export interface RateLimitConsumeResult {
  readonly allowed: boolean;
  readonly remaining: number;
  readonly resetAtMs: number;
}

export interface RateLimitStore {
  consume(key: string, limit: number, windowMs: number, nowMs: number): RateLimitConsumeResult | Promise<RateLimitConsumeResult>;
}

export function createInMemoryRateLimitStore(maxKeys = 4096): RateLimitStore {
  const buckets = new Map<string, { count: number; resetAtMs: number }>();
  return {
    consume(key, limit, windowMs, nowMs) {
      let bucket = buckets.get(key);
      if (!bucket || nowMs >= bucket.resetAtMs) {
        if (!bucket && buckets.size >= maxKeys) {
          const oldest = buckets.keys().next().value;
          if (oldest !== undefined) buckets.delete(oldest);
        }
        bucket = { count: 0, resetAtMs: nowMs + windowMs };
        buckets.set(key, bucket);
      }
      if (bucket.count >= limit) {
        return { allowed: false, remaining: 0, resetAtMs: bucket.resetAtMs };
      }
      bucket.count += 1;
      return {
        allowed: true,
        remaining: Math.max(0, limit - bucket.count),
        resetAtMs: bucket.resetAtMs,
      };
    },
  };
}

export interface RateLimitAspectOptions {
  readonly limit: number;
  readonly windowMs: number;
  readonly keyFn?: (context: AspectContext) => string;
  readonly store?: RateLimitStore;
  readonly now?: () => number;
}

/**
 * Fixed-window rate limiter rejecting excess traffic before calling `next()`
 * with `AspectExecutionError("ASPECT_RATE_LIMITED")`.
 */
export function createRateLimitAspect(options: RateLimitAspectOptions): Aspect {
  if (!Number.isInteger(options.limit) || options.limit < 1) {
    throw new RangeError("createRateLimitAspect: limit must be an integer >= 1");
  }
  if (!Number.isFinite(options.windowMs) || options.windowMs < 1) {
    throw new RangeError("createRateLimitAspect: windowMs must be >= 1");
  }
  const store = options.store ?? createInMemoryRateLimitStore();
  const now = options.now ?? (() => Date.now());
  const keyFn = options.keyFn ?? ((context) => `${context.kind}:${context.name}`);

  return defineStaticAspect(
    { effectKind: "guard", role: "backpressure" },
    async (context, next) => {
      const decision = await store.consume(keyFn(context), options.limit, options.windowMs, now());
      if (!decision.allowed) {
        throw new AspectExecutionError("ASPECT_RATE_LIMITED");
      }
      return await next();
    },
  );
}

export interface BulkheadAspectOptions {
  readonly maxConcurrent: number;
  readonly maxQueue?: number;
  readonly queueTimeoutMs?: number;
}

/**
 * Concurrency bulkhead limiting simultaneous in-flight executions. Rejects overflow
 * before calling `next()` with `AspectExecutionError("ASPECT_BULKHEAD_REJECTED")`.
 */
export function createBulkheadAspect(options: BulkheadAspectOptions): Aspect {
  if (!Number.isInteger(options.maxConcurrent) || options.maxConcurrent < 1) {
    throw new RangeError("createBulkheadAspect: maxConcurrent must be an integer >= 1");
  }
  const maxQueue = options.maxQueue ?? 0;
  if (!Number.isInteger(maxQueue) || maxQueue < 0) {
    throw new RangeError("createBulkheadAspect: maxQueue must be an integer >= 0");
  }

  let active = 0;
  const waiting: Array<{ resolve: () => void; reject: (err: Error) => void; timer?: ReturnType<typeof setTimeout> }> = [];

  function release(): void {
    active = Math.max(0, active - 1);
    const nextWaiter = waiting.shift();
    if (nextWaiter) {
      if (nextWaiter.timer) clearTimeout(nextWaiter.timer);
      active += 1;
      nextWaiter.resolve();
    }
  }

  async function acquire(): Promise<void> {
    if (active < options.maxConcurrent) {
      active += 1;
      return;
    }
    if (waiting.length >= maxQueue) {
      throw new AspectExecutionError("ASPECT_BULKHEAD_REJECTED");
    }
    await new Promise<void>((resolve, reject) => {
      const entry: { resolve: () => void; reject: (err: Error) => void; timer?: ReturnType<typeof setTimeout> } = {
        resolve,
        reject,
      };
      if (options.queueTimeoutMs && options.queueTimeoutMs > 0) {
        entry.timer = setTimeout(() => {
          const idx = waiting.indexOf(entry);
          if (idx !== -1) waiting.splice(idx, 1);
          reject(new AspectExecutionError("ASPECT_BULKHEAD_REJECTED"));
        }, options.queueTimeoutMs);
        entry.timer.unref?.();
      }
      waiting.push(entry);
    });
  }

  return defineStaticAspect(
    { effectKind: "guard", role: "backpressure" },
    async (_context, next) => {
      await acquire();
      try {
        return await next();
      } finally {
        release();
      }
    },
  );
}

export type CircuitBreakerState = "closed" | "open" | "half-open";

export interface CircuitBreakerAspectOptions {
  readonly failureThreshold: number;
  readonly resetTimeoutMs: number;
  readonly halfOpenMaxCalls?: number;
  readonly isFailure?: (error: unknown) => boolean;
  readonly now?: () => number;
  readonly onStateChange?: (state: CircuitBreakerState) => void;
}

/**
 * Closed/open/half-open circuit breaker. Rejects immediately when open with
 * `AspectExecutionError("ASPECT_CIRCUIT_OPEN")`. Strictly never retries `next()`.
 */
export function createCircuitBreakerAspect(options: CircuitBreakerAspectOptions): Aspect {
  if (!Number.isInteger(options.failureThreshold) || options.failureThreshold < 1) {
    throw new RangeError("createCircuitBreakerAspect: failureThreshold must be >= 1");
  }
  if (!Number.isFinite(options.resetTimeoutMs) || options.resetTimeoutMs < 1) {
    throw new RangeError("createCircuitBreakerAspect: resetTimeoutMs must be >= 1");
  }
  const now = options.now ?? (() => Date.now());
  const halfOpenMax = Math.max(1, options.halfOpenMaxCalls ?? 1);
  const isFailure = options.isFailure ?? (() => true);

  let state: CircuitBreakerState = "closed";
  let consecutiveFailures = 0;
  let openedAtMs = 0;
  let halfOpenProbes = 0;

  function transition(nextState: CircuitBreakerState): void {
    if (state !== nextState) {
      state = nextState;
      options.onStateChange?.(nextState);
    }
  }

  return defineStaticAspect(
    { effectKind: "guard", role: "backpressure" },
    async (_context, next) => {
      const currentMs = now();
      if (state === "open") {
        if (currentMs - openedAtMs < options.resetTimeoutMs) {
          throw new AspectExecutionError("ASPECT_CIRCUIT_OPEN");
        }
        transition("half-open");
        halfOpenProbes = 0;
      }

      if (state === "half-open") {
        if (halfOpenProbes >= halfOpenMax) {
          throw new AspectExecutionError("ASPECT_CIRCUIT_OPEN");
        }
        halfOpenProbes += 1;
      }

      try {
        const result = await next();
        consecutiveFailures = 0;
        halfOpenProbes = 0;
        transition("closed");
        return result;
      } catch (error) {
        if (isFailure(error)) {
          consecutiveFailures += 1;
          if (state === "half-open" || consecutiveFailures >= options.failureThreshold) {
            openedAtMs = now();
            halfOpenProbes = 0;
            transition("open");
          }
        }
        throw error;
      }
    },
  );
}

export interface ReadCacheStore {
  get(key: string): Promise<unknown | undefined>;
  set(key: string, value: unknown, ttlSeconds: number): Promise<void>;
}

export interface PgRedisClientLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, options?: { ex?: number }): Promise<unknown>;
}

/** Adapts a `data-gateway` (or Redis-compatible JSON) client into `ReadCacheStore`. */
export function createPgRedisCacheStore(client: PgRedisClientLike): ReadCacheStore {
  return {
    async get(key) {
      const raw = await client.get(key);
      if (raw === null || raw === undefined) return undefined;
      return JSON.parse(raw) as unknown;
    },
    async set(key, value, ttlSeconds) {
      await client.set(key, JSON.stringify(value), { ex: ttlSeconds });
    },
  };
}

export function createInMemoryReadCacheStore(now: () => number = () => Date.now()): ReadCacheStore {
  const entries = new Map<string, { value: unknown; expiresAtMs: number }>();
  return {
    async get(key) {
      const entry = entries.get(key);
      if (!entry) return undefined;
      if (now() >= entry.expiresAtMs) {
        entries.delete(key);
        return undefined;
      }
      return entry.value;
    },
    async set(key, value, ttlSeconds) {
      entries.set(key, { value, expiresAtMs: now() + ttlSeconds * 1000 });
    },
  };
}

export interface ReadCacheAspectOptions {
  readonly store: ReadCacheStore;
  readonly ttlSeconds: number;
  readonly keyFn: (context: AspectContext) => string;
  readonly shouldCache?: (result: unknown) => boolean;
  /**
   * Coalesces concurrent cold misses or revalidations for the same `cacheKey`
   * into a single in-flight execution (default: `true`).
   */
  readonly singleflight?: boolean | undefined;
  /**
   * Optional stale-while-revalidate grace window (in seconds) beyond `ttlSeconds`.
   */
  readonly staleWhileRevalidateSeconds?: number | undefined;
  /**
   * Return the stale cached snapshot instead of throwing when a leader refresh fails
   * during the `staleWhileRevalidateSeconds` window (default: `true`).
   */
  readonly staleIfError?: boolean | undefined;
  /**
   * Optional out-of-band refresh loader decoupled from request-scoped `next()`.
   */
  readonly revalidate?: ((context: AspectContext) => Promise<unknown>) | undefined;
  /** Optional Edge Runtime lifetime hook (e.g. `ctx.waitUntil`) for background `revalidate` tasks. */
  readonly waitUntil?: ((promise: Promise<unknown>) => void) | undefined;
  /** Optional clock override (ms) used for SWR freshness checks. */
  readonly now?: (() => number) | undefined;
  /** Observer invoked when a background or stale-window refresh throws. */
  readonly onRevalidateError?: (
    error: unknown,
    context: AspectContext,
    cacheKey: string,
  ) => void;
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

/**
 * Read-through cache aspect strictly scoped to read-only operations.
 * Carries intrinsic compile-time eligibility (`allowedTargets: ["route"]`,
 * `httpMethods: ["GET", "HEAD"]`, `readOnlyOnly: true`) and runtime fail-closed checks.
 */
export function createReadCacheAspect(options: ReadCacheAspectOptions): Aspect {
  if (!Number.isFinite(options.ttlSeconds) || options.ttlSeconds <= 0) {
    throw new RangeError("createReadCacheAspect: ttlSeconds must be > 0");
  }
  const swrSeconds = options.staleWhileRevalidateSeconds ?? 0;
  if (!Number.isFinite(swrSeconds) || swrSeconds < 0) {
    throw new RangeError("createReadCacheAspect: staleWhileRevalidateSeconds must be >= 0");
  }
  const shouldCache = options.shouldCache ?? ((value) => value !== undefined);
  const useSingleflight = options.singleflight !== false;
  const serveStaleOnError = options.staleIfError !== false;
  const now = options.now ?? (() => Date.now());
  const inFlight = new Map<string, Promise<unknown>>();

  const writeSnapshot = async (cacheKey: string, fresh: unknown): Promise<void> => {
    if (!shouldCache(fresh)) return;
    if (swrSeconds > 0) {
      const envelope: ReadCacheSwrEnvelope = {
        __supacloudReadCacheSwr: 1,
        freshUntilMs: now() + options.ttlSeconds * 1000,
        payload: fresh,
      };
      await options.store.set(cacheKey, envelope, options.ttlSeconds + swrSeconds);
      return;
    }
    await options.store.set(cacheKey, fresh, options.ttlSeconds);
  };

  const runFetch = (cacheKey: string, loader: () => Promise<unknown>): Promise<unknown> => {
    if (useSingleflight) {
      const pending = inFlight.get(cacheKey);
      if (pending !== undefined) {
        return pending;
      }
    }
    const task = (async () => {
      const fresh = await loader();
      await writeSnapshot(cacheKey, fresh);
      return fresh;
    })();
    if (!useSingleflight) {
      return task;
    }
    const tracked = task.finally(() => {
      if (inFlight.get(cacheKey) === tracked) {
        inFlight.delete(cacheKey);
      }
    });
    inFlight.set(cacheKey, tracked);
    return tracked;
  };

  return defineStaticAspect(
    {
      effectKind: "interceptor",
      role: "read-cache",
      eligibility: {
        allowedTargets: ["route"],
        httpMethods: ["GET", "HEAD"],
        readOnlyOnly: true,
      },
    },
    async (context, next) => {
      if (context.kind === "command") {
        throw new AspectExecutionError("ASPECT_CACHE_FORBIDDEN_ON_COMMAND");
      }
      const method = (context.request?.method ?? context.target?.httpMethod)?.toUpperCase();
      if (method && method !== "GET" && method !== "HEAD") {
        throw new AspectExecutionError("ASPECT_CACHE_READ_ONLY_METHOD");
      }

      const cacheKey = options.keyFn(context);
      const cached = await options.store.get(cacheKey);
      if (cached !== undefined) {
        if (isReadCacheSwrEnvelope(cached)) {
          if (now() < cached.freshUntilMs) {
            return cached.payload;
          }
          if (options.revalidate) {
            const revalidateLoader = options.revalidate;
            const bgTask = runFetch(cacheKey, () => revalidateLoader(context)).catch((error: unknown) => {
              options.onRevalidateError?.(error, context, cacheKey);
            });
            options.waitUntil?.(bgTask);
            return cached.payload;
          }
          if (useSingleflight && inFlight.has(cacheKey)) {
            return cached.payload;
          }
          try {
            return await runFetch(cacheKey, async () => await next());
          } catch (error) {
            options.onRevalidateError?.(error, context, cacheKey);
            if (serveStaleOnError) {
              return cached.payload;
            }
            throw error;
          }
        }
        return cached;
      }

      return await runFetch(cacheKey, async () => await next());
    },
  );
}

export interface PgRedisRateLimitClientLike {
  incr(key: string): Promise<number>;
  pexpire(key: string, ttlMs: number): Promise<unknown>;
  pttl?(key: string): Promise<number>;
}

/**
 * Adapts a `data-gateway` (or Redis-compatible) client into a distributed
 * `RateLimitStore` so fixed-window limits apply across all stateless workers.
 */
export function createPgRedisRateLimitStore(
  client: PgRedisRateLimitClientLike,
  options: { readonly prefix?: string } = {},
): RateLimitStore {
  const prefix = options.prefix ?? "rl:";
  return {
    async consume(key, limit, windowMs, nowMs) {
      const storageKey = `${prefix}${key}`;
      const count = await client.incr(storageKey);
      if (count === 1) {
        await client.pexpire(storageKey, windowMs);
      }
      let remainingMs = windowMs;
      if (typeof client.pttl === "function") {
        const ttl = await client.pttl(storageKey);
        if (Number.isFinite(ttl) && ttl > 0) remainingMs = ttl;
      }
      return {
        allowed: count <= limit,
        remaining: Math.max(0, limit - count),
        resetAtMs: nowMs + remainingMs,
      };
    },
  };
}

export interface RedactionOptions {
  readonly fields: readonly string[];
  readonly patterns?: readonly RegExp[];
  readonly replacement?: string;
  readonly maxDepth?: number;
}

export interface RedactionResult {
  readonly value: unknown;
  readonly redactedFields: string[];
}

function redactRecursive(
  value: unknown,
  fieldSet: ReadonlySet<string>,
  patterns: readonly RegExp[],
  replacement: string,
  maxDepth: number,
  depth: number,
  path: string,
  redactedFields: string[],
  seen: WeakSet<object>,
): unknown {
  if (depth >= maxDepth || value === null || typeof value !== "object") {
    if (typeof value === "string" && patterns.some((re) => re.test(value))) {
      redactedFields.push(path || "<value>");
      return replacement;
    }
    return value;
  }
  if (seen.has(value)) return replacement;
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item, idx) =>
      redactRecursive(item, fieldSet, patterns, replacement, maxDepth, depth + 1, `${path}[${idx}]`, redactedFields, seen),
    );
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    const keyPath = path ? `${path}.${k}` : k;
    if (fieldSet.has(k.toLowerCase())) {
      redactedFields.push(keyPath);
      out[k] = replacement;
    } else {
      out[k] = redactRecursive(v, fieldSet, patterns, replacement, maxDepth, depth + 1, keyPath, redactedFields, seen);
    }
  }
  return out;
}

/**
 * Pure static PII field & regex redactor usable in loggers, audit writers, and route aspects.
 */
export function redactSensitiveData(value: unknown, options: RedactionOptions): RedactionResult {
  const fieldSet = new Set(options.fields.map((f) => f.toLowerCase()));
  const patterns = options.patterns ?? [];
  const replacement = options.replacement ?? "[REDACTED]";
  const maxDepth = options.maxDepth ?? 8;
  const redactedFields: string[] = [];
  const redacted = redactRecursive(value, fieldSet, patterns, replacement, maxDepth, 0, "", redactedFields, new WeakSet());
  return { value: redacted, redactedFields };
}

export interface RedactionAspectOptions extends RedactionOptions {
  /** Whether non-command route/job responses should also be returned redacted (default: true). Commands always preserve exact result identity. */
  readonly redactResponse?: boolean;
  readonly onRedactedRecord?: (event: {
    readonly context: AspectContext;
    readonly redactedInput: unknown;
    readonly redactedResult: unknown;
    readonly redactedFields: readonly string[];
  }) => void | Promise<void>;
}

/**
 * Compile-time selectable PII redaction aspect. On `command` operations, preserves
 * exact result object identity per `invokeAspect` governance while emitting redacted
 * input/output payloads to `onRedactedRecord`.
 */
export function createRedactionAspect(options: RedactionAspectOptions): Aspect {
  const redactResponse = options.redactResponse !== false;
  return defineStaticAspect(
    { effectKind: redactResponse ? "interceptor" : "observer", role: "redaction" },
    async (context, next) => {
      const inputRedacted = redactSensitiveData(context.input, options);
      const result = await next();
      const resultRedacted = redactSensitiveData(result, options);
      const combinedFields = [
        ...inputRedacted.redactedFields.map((f) => `input.${f}`),
        ...resultRedacted.redactedFields.map((f) => `result.${f}`),
      ];
      if (options.onRedactedRecord) {
        await options.onRedactedRecord({
          context,
          redactedInput: inputRedacted.value,
          redactedResult: resultRedacted.value,
          redactedFields: combinedFields,
        });
      }
      if (context.kind === "command" || !redactResponse) {
        return result;
      }
      return resultRedacted.value;
    },
  );
}

export type CompiledRedactorFn = (value: unknown) => {
  readonly value: unknown;
  readonly redactedFields: readonly string[];
};

export interface CompiledRedactorAspectOptions {
  readonly redactInput?: CompiledRedactorFn;
  readonly redactResult?: CompiledRedactorFn;
  readonly redactResponse?: boolean;
  readonly onRedactedRecord?: (event: {
    readonly context: AspectContext;
    readonly redactedInput: unknown;
    readonly redactedResult: unknown;
    readonly redactedFields: readonly string[];
  }) => void | Promise<void>;
}

/**
 * Wraps compile-time zero-reflection PII redactors into the frozen `Aspect`
 * contract, keeping command return object identity untouched.
 */
export function createCompiledRedactorAspect(options: CompiledRedactorAspectOptions): Aspect {
  const redactResponse = options.redactResponse !== false;
  return defineStaticAspect(
    { effectKind: redactResponse ? "interceptor" : "observer", role: "redaction" },
    async (context, next) => {
      const inputRedacted = options.redactInput
        ? options.redactInput(context.input)
        : { value: context.input, redactedFields: [] as readonly string[] };
      const result = await next();
      const resultRedacted = options.redactResult
        ? options.redactResult(result)
        : { value: result, redactedFields: [] as readonly string[] };
      if (options.onRedactedRecord) {
        const combinedFields = [
          ...inputRedacted.redactedFields.map((f) => `input.${f}`),
          ...resultRedacted.redactedFields.map((f) => `result.${f}`),
        ];
        await options.onRedactedRecord({
          context,
          redactedInput: inputRedacted.value,
          redactedResult: resultRedacted.value,
          redactedFields: combinedFields,
        });
      }
      if (context.kind === "command" || !redactResponse) {
        return result;
      }
      return resultRedacted.value;
    },
  );
}

export interface TimeoutAspectOptions {
  readonly timeoutMs: number;
  readonly onTimeout?: (context: AspectContext) => void | Promise<void>;
}

/**
 * Tower-style execution timeout budget aspect. Throws `AspectExecutionError("ASPECT_TIMEOUT")`
 * if `next()` exceeds `timeoutMs` and runs optional cooperative cancellation hooks.
 */
export function createTimeoutAspect(options: TimeoutAspectOptions): Aspect {
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
    throw new RangeError("createTimeoutAspect: timeoutMs must be > 0");
  }
  return defineStaticAspect(
    { effectKind: "interceptor", role: "timeout" },
    async (context, next) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      let settled = false;
      const execPromise = Promise.resolve().then(() => next()).then(
        (res) => {
          settled = true;
          return res;
        },
        (err) => {
          settled = true;
          throw err;
        },
      );
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          if (!settled) {
            void options.onTimeout?.(context);
            reject(new AspectExecutionError("ASPECT_TIMEOUT"));
          }
        }, options.timeoutMs);
      });
      try {
        return await Promise.race([execPromise, timeoutPromise]);
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    },
  );
}

export interface DefaultTimingRecord {
  readonly kind: AspectKind;
  readonly name: string;
  readonly durationMs: number;
  readonly status: "ok" | "error";
  readonly recordedAtMs: number;
}

const DEFAULT_TIMING_CAPACITY = 256;
const defaultTimingBuffer: DefaultTimingRecord[] = [];

function monotonicNowMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

function recordTimingEntry(entry: DefaultTimingRecord): void {
  if (defaultTimingBuffer.length >= DEFAULT_TIMING_CAPACITY) {
    defaultTimingBuffer.shift();
  }
  defaultTimingBuffer.push(Object.freeze(entry));
}

/** Returns a snapshot of recent `defaultTimingAspect` observations (bounded to 256 records). */
export function getDefaultTimingSnapshot(): readonly DefaultTimingRecord[] {
  return [...defaultTimingBuffer];
}

/** Clears the in-process `defaultTimingAspect` ring buffer (useful in deterministic tests). */
export function resetDefaultTimingSnapshot(): void {
  defaultTimingBuffer.length = 0;
}

/**
 * Zero-config static timing aspect suitable for `defaultAspects` in `supacloud.config.ts`.
 * Records duration into a bounded ring buffer while preserving exact return identity and errors.
 */
export const defaultTimingAspect: Aspect = defineStaticAspect(
  { effectKind: "observer", role: "telemetry" },
  async (context, next) => {
    const started = monotonicNowMs();
    try {
      const result = await next();
      recordTimingEntry({
        kind: context.kind,
        name: context.name,
        durationMs: Math.max(0, Number((monotonicNowMs() - started).toFixed(3))),
        status: "ok",
        recordedAtMs: Date.now(),
      });
      return result;
    } catch (error) {
      recordTimingEntry({
        kind: context.kind,
        name: context.name,
        durationMs: Math.max(0, Number((monotonicNowMs() - started).toFixed(3))),
        status: "error",
        recordedAtMs: Date.now(),
      });
      throw error;
    }
  },
);

export interface DefaultAspectLogRecord {
  readonly kind: AspectKind;
  readonly name: string;
  readonly durationMs: number;
  readonly status: "ok" | "error";
  readonly errorName?: string;
  readonly recordedAtMs: number;
}

let customDefaultAspectLogSink: ((record: DefaultAspectLogRecord) => void) | undefined;

/** Overrides or resets the structured log sink used by `defaultStructuredLogAspect`. */
export function setDefaultAspectLogSink(sink?: (record: DefaultAspectLogRecord) => void): void {
  customDefaultAspectLogSink = sink;
}

function emitDefaultAspectLog(record: DefaultAspectLogRecord): void {
  if (customDefaultAspectLogSink) {
    customDefaultAspectLogSink(record);
    return;
  }
  if (typeof process !== "undefined" && process.env["SUPACLOUD_ASPECT_LOG"] === "silent") {
    return;
  }
  const line = JSON.stringify({ event: "supacloud.aspect", ...record });
  if (record.status === "error") {
    console.error(line);
  } else {
    console.info(line);
  }
}

/**
 * Zero-config structured operation logging aspect suitable for `defaultAspects`.
 * Emits `{ kind, name, durationMs, status }` without mutating inputs, return identity, or thrown errors.
 */
export const defaultStructuredLogAspect: Aspect = defineStaticAspect(
  { effectKind: "observer", role: "telemetry" },
  async (context, next) => {
    const started = monotonicNowMs();
    try {
      const result = await next();
      emitDefaultAspectLog({
        kind: context.kind,
        name: context.name,
        durationMs: Math.max(0, Number((monotonicNowMs() - started).toFixed(3))),
        status: "ok",
        recordedAtMs: Date.now(),
      });
      return result;
    } catch (error) {
      emitDefaultAspectLog({
        kind: context.kind,
        name: context.name,
        durationMs: Math.max(0, Number((monotonicNowMs() - started).toFixed(3))),
        status: "error",
        errorName: error instanceof Error ? error.name : "Error",
        recordedAtMs: Date.now(),
      });
      throw error;
    }
  },
);

/** Zero-config fixed-window rate limiter preset (120 calls / 60s per operation). */
export const defaultRateLimitAspect: Aspect = createRateLimitAspect({ limit: 120, windowMs: 60_000 });

/** Zero-config execution timeout budget preset (30s). */
export const defaultTimeoutAspect: Aspect = createTimeoutAspect({ timeoutMs: 30_000 });

/** Recommended static `defaultAspects` preset ready to reference in `supacloud.config.ts`. */
export const STANDARD_DEFAULT_ASPECTS_PRESET = {
  route: [
    { name: "defaultStructuredLogAspect", from: "@supacloud/app/aspects" },
    { name: "defaultTimingAspect", from: "@supacloud/app/aspects" },
  ],
  command: [
    { name: "defaultTimingAspect", from: "@supacloud/app/aspects" },
  ],
  job: [
    { name: "defaultStructuredLogAspect", from: "@supacloud/app/aspects" },
    { name: "defaultTimingAspect", from: "@supacloud/app/aspects" },
  ],
} as const;
