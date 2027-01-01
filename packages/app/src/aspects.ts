/**
 * Built-in static operation aspects for `@supacloud/app`.
 *
 * Composable on explicit Module / Route / Command / Job boundaries using the
 * frozen `Aspect` contract in `./aspect`. Zero runtime reflection, zero proxies,
 * zero `@angular/core` / `rxjs` / `node:async_hooks` imports.
 */
import {
  AspectExecutionError, defineBoundaryAdvice, defineControllerFabric, defineInjectableAspect,
  defineInjectableAspectFactory, defineModuleFabric, defineStaticAspect, defineStaticAspectFactory,
  defineTransitiveModuleFabric, getInjectableAspectMeta, getStaticAspectMeta, INJECTABLE_ASPECT_META,
  isStaticAspectFactory, STATIC_ASPECT_FACTORY_META, STATIC_ASPECT_META,
  type AnyAspect, type Aspect, type AspectContext, type AspectKind, type BoundaryAdviceOptions,
  type CodeMetricsThresholdsSpec, type ContractWhenConditionSpec, type ControllerFabricSpec,
  type ControllerFabricVerifyRule, type ControllerFabricWeaveRule, type InferAspectDepValue,
  type InferAspectDepsTuple, type InjectableAspect, type InjectableAspectFactory,
  type InjectableAspectOptions, type InjectableAspectRuntimeMeta, type ModuleFabricAspectRefSpec,
  type ModuleFabricImplementContractRule, type ModuleFabricImporterRule, type ModuleFabricNamingConventions,
  type ModuleFabricScope, type ModuleFabricSpec, type ModuleFabricNamingConventionRule,
  type ModuleFabricSyntaxPatternRule, type ModuleFabricVerifyCommandGovernanceRule,
  type ModuleFabricVerifyCacheGovernanceRule, type ModuleFabricVerifyOperationAspectsRule,
  type ModuleFabricVerifyQueueGovernanceRule, type ModuleFabricVerifyRebacGovernanceRule,
  type ModuleFabricVerifyRule, type ModuleFabricWeaveRule, type StaticAspectEffectKind,
  type StaticAspectEligibilityMeta, type StaticAspectFactory, type StaticAspectHttpMethod,
  type StaticAspectJsonPrimitive, type StaticAspectJsonValue, type StaticAspectMeta,
  type StaticAspectOptionsStrategy, type StaticAspectOrderMeta, type StaticAspectPrerequisiteSpec,
  type StaticAspectInternalMeta, type StaticAspectSemanticRole, type StaticAspectStatefulMeta,
  type StaticAspectTargetContractMeta, type StaticAspectTargetMeta,
} from "./aspect";
import {
  applyCacheSchemaVersion, checkLuhnChecksum, compressLongCacheKey, createRequestMemoizeAspect,
  createRequestScopedMemoizer, deepFreezeCacheSnapshot, DEFAULT_MAX_CACHE_KEY_LENGTH,
  finalizeReadCacheKey, IMMUTABLE_TYPE_METADATA, Immutable, invokeResilientCacheStoreOp,
  isImmutableType, isStrictIsoDateTime, matchesContractWhenCondition, requestMemoizeAspect,
  resolveInMemoryCacheStoreConfig,
  type ImmutableValue, type InMemoryReadCacheStoreOptions, type ReadCacheErrorHandler,
  type ReadCacheErrorOperation, type ReadCacheStoreErrorStrategy,
  type RequestMemoizeAspectOptions, type RequestMemoizeStaticAspectConfig,
} from "./memoization";
import { InjectionToken } from "./token";

export {
  applyCacheSchemaVersion, checkLuhnChecksum, compressLongCacheKey, createRequestMemoizeAspect,
  createRequestScopedMemoizer, deepFreezeCacheSnapshot, DEFAULT_MAX_CACHE_KEY_LENGTH,
  defineBoundaryAdvice, defineControllerFabric, defineInjectableAspect,
  defineInjectableAspectFactory, defineModuleFabric, defineStaticAspect,
  defineStaticAspectFactory, defineTransitiveModuleFabric, getInjectableAspectMeta,
  getStaticAspectMeta, IMMUTABLE_TYPE_METADATA, Immutable, INJECTABLE_ASPECT_META,
  isImmutableType, isStaticAspectFactory, isStrictIsoDateTime, requestMemoizeAspect,
  STATIC_ASPECT_FACTORY_META, STATIC_ASPECT_META,
  type AnyAspect, type BoundaryAdviceOptions, type CodeMetricsThresholdsSpec,
  type ContractWhenConditionSpec, type ControllerFabricSpec, type ControllerFabricVerifyRule,
  type ControllerFabricWeaveRule, type ImmutableValue, type InferAspectDepValue,
  type InferAspectDepsTuple, type InjectableAspect, type InjectableAspectFactory,
  type InjectableAspectOptions, type InjectableAspectRuntimeMeta, type InMemoryReadCacheStoreOptions,
  type ModuleFabricAspectRefSpec, type ModuleFabricImplementContractRule, type ModuleFabricImporterRule,
  type ModuleFabricNamingConventions, type ModuleFabricScope, type ModuleFabricSpec,
  type ModuleFabricNamingConventionRule, type ModuleFabricSyntaxPatternRule,
  type ModuleFabricVerifyCommandGovernanceRule, type ModuleFabricVerifyCacheGovernanceRule,
  type ModuleFabricVerifyOperationAspectsRule, type ModuleFabricVerifyQueueGovernanceRule,
  type ModuleFabricVerifyRebacGovernanceRule, type ModuleFabricVerifyRule,
  type ModuleFabricWeaveRule, type ReadCacheErrorHandler, type ReadCacheErrorOperation,
  type ReadCacheStoreErrorStrategy, type RequestMemoizeAspectOptions, type RequestMemoizeStaticAspectConfig,
  type StaticAspectEffectKind, type StaticAspectEligibilityMeta, type StaticAspectFactory,
  type StaticAspectHttpMethod, type StaticAspectInternalMeta, type StaticAspectJsonPrimitive,
  type StaticAspectJsonValue, type StaticAspectMeta, type StaticAspectOptionsStrategy,
  type StaticAspectOrderMeta, type StaticAspectPrerequisiteSpec, type StaticAspectSemanticRole,
  type StaticAspectStatefulMeta, type StaticAspectTargetContractMeta, type StaticAspectTargetMeta,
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
 * First-class cancellation detector covering Web AbortError, Effect interruptions,
 * and SupaCloud request abort error markers so resilience and telemetry aspects
 * never misclassify caller cancellations as upstream failures.
 */
export function isCancellationError(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const record = error as { readonly name?: unknown; readonly _tag?: unknown; readonly code?: unknown };
  if (
    record.name === "AbortError"
    || record.name === "InterruptedException"
    || record.name === "InterruptError"
  ) {
    return true;
  }
  if (record._tag === "Interrupt" || record._tag === "InterruptedException") {
    return true;
  }
  if (
    record.code === "ABORT_ERR"
    || record.code === "REQUEST_ABORTED"
    || record.code === "EFFECT_INTERRUPTED"
  ) {
    return true;
  }
  return false;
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
        if (isCancellationError(error)) {
          baseAttrs["supacloud.cancelled"] = true;
        }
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
        (entry.timer as { unref?: () => void } | undefined)?.unref?.();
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
  const isFailure = options.isFailure ?? ((error: unknown) => !isCancellationError(error));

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
  delete?(key: string): Promise<void>;
  deleteByPrefix?(prefix: string): Promise<number>;
  registerTags?(key: string, tags: readonly string[]): Promise<void>;
  invalidateTag?(tag: string): Promise<number>;
}

export interface PgRedisClientLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, options?: { ex?: number }): Promise<unknown>;
  del?(...keys: string[]): Promise<unknown>;
  sadd?(key: string, ...members: string[]): Promise<unknown>;
  smembers?(key: string): Promise<readonly string[]>;
}

const CACHE_KEY_MAX_DEPTH = 12;

export interface DeterministicCacheKeyOptions {
  /** Whitelist of top-level keys or dot-paths included in the cache key (`[CacheKey]` equivalent). */
  readonly includeFields?: readonly string[];
  /** Blacklist of top-level keys or dot-paths excluded from the cache key (`[NotCacheKey]` equivalent). */
  readonly excludeFields?: readonly string[];
  /** Omit object properties whose value is `undefined` so `{ a: 1, b: undefined }` hashes identically to `{ a: 1 }`. */
  readonly ignoreUndefined?: boolean;
}

function readDotPathValue(root: Record<string, unknown>, dotPath: string): { found: boolean; value: unknown } {
  const segments = dotPath.split(".").filter(Boolean);
  let cursor: unknown = root;
  for (const seg of segments) {
    if (cursor === null || typeof cursor !== "object" || Array.isArray(cursor) || !Object.hasOwn(cursor, seg)) {
      return { found: false, value: undefined };
    }
    cursor = (cursor as Record<string, unknown>)[seg];
  }
  return { found: true, value: cursor };
}

function deleteDotPathMutable(target: Record<string, unknown>, segments: readonly string[], idx: number): void {
  if (idx >= segments.length) return;
  const seg = segments[idx]!;
  if (!Object.hasOwn(target, seg)) return;
  if (idx === segments.length - 1) {
    delete target[seg];
    return;
  }
  const child = target[seg];
  if (child !== null && typeof child === "object" && !Array.isArray(child) && !(child instanceof Date)) {
    const clone = { ...(child as Record<string, unknown>) };
    deleteDotPathMutable(clone, segments, idx + 1);
    target[seg] = clone;
  }
}

function isPlainEnvelopePart(value: unknown): value is Record<string, unknown> {
  return (
    value !== null
    && typeof value === "object"
    && !Array.isArray(value)
    && !(value instanceof Date)
    && (typeof Request === "undefined" || !(value instanceof Request))
  );
}

function isHttpAspectEnvelope(record: Record<string, unknown>): boolean {
  return (
    Object.hasOwn(record, "body")
    && Object.hasOwn(record, "params")
    && Object.hasOwn(record, "query")
    && isPlainEnvelopePart(record["params"])
    && isPlainEnvelopePart(record["query"])
  );
}

function unwrapHttpAspectEnvelope(input: unknown): unknown {
  if (!isPlainEnvelopePart(input) || !isHttpAspectEnvelope(input)) {
    return input;
  }
  const params = input["params"] as Record<string, unknown>;
  const query = input["query"] as Record<string, unknown>;
  const body = input["body"];
  const headers = input["headers"];
  const cookie = input["cookie"];
  return {
    ...params,
    ...query,
    ...(isPlainEnvelopePart(body) ? body : {}),
    body,
    params,
    query,
    ...(headers !== undefined ? { headers } : {}),
    ...(cookie !== undefined ? { cookie } : {}),
  };
}

function projectCacheKeyValue(value: unknown, options?: DeterministicCacheKeyOptions): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value) || value instanceof Date) {
    return value;
  }
  const record = value as Record<string, unknown>;
  const httpEnvelope = isHttpAspectEnvelope(record);
  if (!options && !httpEnvelope) {
    return value;
  }
  const unwrappedLookup = httpEnvelope && options?.includeFields && options.includeFields.length > 0
    ? (unwrapHttpAspectEnvelope(record) as Record<string, unknown>)
    : record;
  let working: Record<string, unknown>;
  if (options?.includeFields && options.includeFields.length > 0) {
    working = {};
    for (const rawPath of options.includeFields) {
      const trimmed = rawPath.trim();
      if (!trimmed) continue;
      if (!trimmed.includes(".")) {
        if (Object.hasOwn(record, trimmed)) {
          working[trimmed] = record[trimmed];
        } else if (httpEnvelope && Object.hasOwn(unwrappedLookup, trimmed)) {
          working[trimmed] = unwrappedLookup[trimmed];
        }
      } else {
        const hit = readDotPathValue(record, trimmed);
        if (hit.found) {
          working[trimmed] = hit.value;
        } else if (httpEnvelope) {
          const unwrappedHit = readDotPathValue(unwrappedLookup, trimmed);
          if (unwrappedHit.found) {
            working[trimmed] = unwrappedHit.value;
          }
        }
      }
    }
  } else if (httpEnvelope) {
    working = {
      params: record["params"],
      query: record["query"],
      ...(record["body"] !== undefined ? { body: record["body"] } : {}),
    };
  } else {
    working = { ...record };
  }
  if (options?.excludeFields && options.excludeFields.length > 0) {
    for (const rawPath of options.excludeFields) {
      const trimmed = rawPath.trim();
      if (!trimmed) continue;
      delete working[trimmed];
      if (httpEnvelope && !trimmed.includes(".")) {
        for (const section of ["params", "query", "body"] as const) {
          const sub = working[section];
          if (isPlainEnvelopePart(sub) && Object.hasOwn(sub, trimmed)) {
            const clone = { ...sub };
            delete clone[trimmed];
            working[section] = clone;
          }
        }
      }
      if (trimmed.includes(".")) {
        deleteDotPathMutable(working, trimmed.split(".").filter(Boolean), 0);
        for (const k of Object.keys(working)) {
          if (!trimmed.startsWith(`${k}.`)) continue;
          const nested = working[k];
          if (nested !== null && typeof nested === "object" && !Array.isArray(nested) && !(nested instanceof Date)) {
            const clone = { ...(nested as Record<string, unknown>) };
            deleteDotPathMutable(clone, trimmed.slice(k.length + 1).split(".").filter(Boolean), 0);
            working[k] = clone;
          }
        }
        if (httpEnvelope) {
          for (const section of ["params", "query", "body"] as const) {
            const sub = working[section];
            if (isPlainEnvelopePart(sub)) {
              const clone = { ...sub };
              deleteDotPathMutable(clone, trimmed.split(".").filter(Boolean), 0);
              working[section] = clone;
            }
          }
        }
      }
    }
  }
  return working;
}

function serializeCanonicalKeyPart(
  value: unknown,
  depth: number,
  ancestors: Set<object>,
  ignoreUndefined = false,
): string {
  if (depth > CACHE_KEY_MAX_DEPTH) return '"[depth]"';
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  const t = typeof value;
  if (t === "string" || t === "boolean") return JSON.stringify(value);
  if (t === "number") return Number.isFinite(value) ? String(value) : JSON.stringify(String(value));
  if (t === "bigint") return `${String(value)}n`;
  if (t === "function" || t === "symbol") return JSON.stringify(t);
  const obj = value as object;
  if (ancestors.has(obj)) return '"[circular]"';
  ancestors.add(obj);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((item) => serializeCanonicalKeyPart(item, depth + 1, ancestors, ignoreUndefined)).join(",")}]`;
    }
    if (value instanceof Date) {
      return JSON.stringify(`date:${Number.isNaN(value.getTime()) ? "invalid" : value.toISOString()}`);
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((k) => !(ignoreUndefined && record[k] === undefined))
      .sort();
    const parts = keys.map(
      (k) => `${JSON.stringify(k)}:${serializeCanonicalKeyPart(record[k], depth + 1, ancestors, ignoreUndefined)}`,
    );
    return `{${parts.join(",")}}`;
  } finally {
    ancestors.delete(obj);
  }
}

/**
 * Zero-reflection, cycle-safe, bounded-depth canonical cache key builder
 * supporting declarative `[CacheKey]` (`includeFields`) and `[NotCacheKey]` (`excludeFields`)
 * projection (`Metalama.Patterns.Caching` `ICacheKeyBuilder` equivalent).
 */
export function createDeterministicCacheKey(
  namespace: string,
  value: unknown,
  options?: DeterministicCacheKeyOptions,
): string {
  const projected = projectCacheKeyValue(value, options);
  return `${namespace}:${serializeCanonicalKeyPart(projected, 0, new Set<object>(), options?.ignoreUndefined === true)}`;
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
    async delete(key) {
      if (typeof client.del === "function") {
        await client.del(key);
      }
    },
    async registerTags(key, tags) {
      if (typeof client.sadd !== "function") return;
      for (const tag of tags) {
        if (!tag) continue;
        await client.sadd(`tag:${tag}`, key);
      }
    },
    async invalidateTag(tag) {
      if (!tag || typeof client.smembers !== "function" || typeof client.del !== "function") {
        return 0;
      }
      const tagKey = `tag:${tag}`;
      const members = await client.smembers(tagKey);
      if (members.length === 0) return 0;
      await client.del(...members, tagKey);
      return members.length;
    },
  };
}

export function createInMemoryReadCacheStore(
  nowOrOptions: (() => number) | InMemoryReadCacheStoreOptions = () => Date.now(),
): ReadCacheStore {
  const { now, freezeSnapshots } = resolveInMemoryCacheStoreConfig(nowOrOptions);
  const entries = new Map<string, { value: unknown; expiresAtMs: number }>();
  const tagIndex = new Map<string, Set<string>>();
  const keyTags = new Map<string, Set<string>>();

  const removeKeyFromTags = (key: string): void => {
    const tags = keyTags.get(key);
    if (!tags) return;
    for (const tag of tags) {
      const set = tagIndex.get(tag);
      if (set) {
        set.delete(key);
        if (set.size === 0) tagIndex.delete(tag);
      }
    }
    keyTags.delete(key);
  };

  return {
    async get(key) {
      const entry = entries.get(key);
      if (!entry) return undefined;
      if (now() >= entry.expiresAtMs) {
        entries.delete(key);
        removeKeyFromTags(key);
        return undefined;
      }
      return entry.value;
    },
    async set(key, value, ttlSeconds) {
      const stored = freezeSnapshots ? deepFreezeCacheSnapshot(value) : value;
      entries.set(key, { value: stored, expiresAtMs: now() + ttlSeconds * 1000 });
    },
    async delete(key) {
      entries.delete(key);
      removeKeyFromTags(key);
    },
    async deleteByPrefix(prefix) {
      let deleted = 0;
      for (const k of [...entries.keys()]) {
        if (k.startsWith(prefix)) {
          entries.delete(k);
          removeKeyFromTags(k);
          deleted += 1;
        }
      }
      return deleted;
    },
    async registerTags(key, tags) {
      let owned = keyTags.get(key);
      if (!owned) {
        owned = new Set<string>();
        keyTags.set(key, owned);
      }
      for (const tag of tags) {
        if (!tag) continue;
        owned.add(tag);
        let taggedKeys = tagIndex.get(tag);
        if (!taggedKeys) {
          taggedKeys = new Set<string>();
          tagIndex.set(tag, taggedKeys);
        }
        taggedKeys.add(key);
      }
    },
    async invalidateTag(tag) {
      const taggedKeys = tagIndex.get(tag);
      if (!taggedKeys) return 0;
      let evicted = 0;
      const snapshot = [...taggedKeys];
      tagIndex.delete(tag);
      for (const key of snapshot) {
        if (entries.delete(key)) {
          evicted += 1;
        }
        const owned = keyTags.get(key);
        if (owned) {
          owned.delete(tag);
          if (owned.size === 0) keyTags.delete(key);
        }
        removeKeyFromTags(key);
      }
      return evicted;
    },
  };
}

export interface ReadCacheAspectOptions {
  readonly store: ReadCacheStore;
  readonly ttlSeconds: number;
  readonly keyFn?: (context: AspectContext) => string;
  /** Optional tenant/principal/public isolation prefix applied around the computed cache key. */
  readonly varyBy?: ReadCacheVaryBy;
  /** Optional namespace used when generating deterministic default keys without `keyFn`. */
  readonly namespace?: string;
  readonly shouldCache?: (result: unknown) => boolean;
  /** Optional explicit cache tags; defaults to pre-frozen `context.target.cacheTags`. */
  readonly tags?: readonly string[] | ((context: AspectContext) => readonly string[]);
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
  /** Maximum cache-key length before deterministic 128-bit hash compression (`Metalama 2026.1`; default `128`; `0` or `Infinity` disables). */
  readonly maxKeyLength?: number | undefined;
  /** Optional rolling-upgrade schema version prefix (`v<schemaVersion>:`) prepended to keys. */
  readonly schemaVersion?: string | number | undefined;
  /** Deep-freeze cached snapshots before storing and returning (`Metalama 2026.1` L1 mutation guard). */
  readonly freezeSnapshots?: boolean | undefined;
  /** Store failure handling (`"bypass"` fail-open fallback to `next()` by default, or `"throw"`). */
  readonly onStoreError?: ReadCacheStoreErrorStrategy | undefined;
  /** Observer invoked when `store.get`, `store.set`, or `store.registerTags` throws. */
  readonly onCacheError?: ReadCacheErrorHandler | undefined;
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

  const writeSnapshot = async (cacheKey: string, fresh: unknown, context: AspectContext): Promise<void> => {
    if (!shouldCache(fresh)) return;
    const wrote = await invokeResilientCacheStoreOp("set", cacheKey, options.onStoreError, options.onCacheError, false, async () => {
      if (swrSeconds > 0) {
        const envelope: ReadCacheSwrEnvelope = { __supacloudReadCacheSwr: 1, freshUntilMs: now() + options.ttlSeconds * 1000, payload: fresh };
        await options.store.set(cacheKey, envelope, options.ttlSeconds + swrSeconds);
      } else {
        await options.store.set(cacheKey, fresh, options.ttlSeconds);
      }
      return true;
    });
    if (wrote && typeof options.store.registerTags === "function") {
      const resolvedTags = typeof options.tags === "function" ? options.tags(context) : (options.tags ?? context.target?.cacheTags ?? []);
      const filteredTags = resolvedTags.filter((tag) => tag.trim().length > 0);
      if (filteredTags.length > 0) {
        await invokeResilientCacheStoreOp("registerTags", cacheKey, options.onStoreError, options.onCacheError, undefined, async () => {
          await options.store.registerTags!(cacheKey, filteredTags);
        });
      }
    }
  };

  const runFetch = (cacheKey: string, context: AspectContext, loader: () => Promise<unknown>): Promise<unknown> => {
    if (useSingleflight) {
      const pending = inFlight.get(cacheKey);
      if (pending !== undefined) {
        return pending;
      }
    }
    const task = (async () => {
      const rawFresh = await loader();
      const fresh = options.freezeSnapshots ? deepFreezeCacheSnapshot(rawFresh) : rawFresh;
      await writeSnapshot(cacheKey, fresh, context);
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
        forbidStreaming: true,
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

      const baseKey = options.keyFn
        ? options.keyFn(context)
        : context.target?.compiledCacheKey !== undefined && options.namespace === undefined
          ? context.target.compiledCacheKey(context.input)
          : createDeterministicCacheKey(options.namespace ?? `${context.kind}:${context.name}`, context.input);
      const scopePrefix = options.varyBy !== undefined ? extractCacheScopeIdentity(context, options.varyBy) : undefined;
      const cacheKey = finalizeReadCacheKey(baseKey, scopePrefix, options.schemaVersion, options.maxKeyLength);
      const cached = await invokeResilientCacheStoreOp("get", cacheKey, options.onStoreError, options.onCacheError, undefined, () => options.store.get(cacheKey));
      if (cached !== undefined) {
        if (isReadCacheSwrEnvelope(cached)) {
          if (now() < cached.freshUntilMs) {
            return cached.payload;
          }
          if (options.revalidate) {
            const revalidateLoader = options.revalidate;
            const bgTask = runFetch(cacheKey, context, () => revalidateLoader(context)).catch((error: unknown) => {
              options.onRevalidateError?.(error, context, cacheKey);
            });
            options.waitUntil?.(bgTask);
            return cached.payload;
          }
          if (useSingleflight && inFlight.has(cacheKey)) {
            return cached.payload;
          }
          try {
            return await runFetch(cacheKey, context, async () => await next());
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

      return await runFetch(cacheKey, context, async () => await next());
    },
  );
}

export interface CacheInvalidationAspectOptions {
  readonly store: ReadCacheStore;
  readonly keys?: (context: AspectContext, result: unknown) => readonly string[];
  readonly prefixes?: (context: AspectContext, result: unknown) => readonly string[];
  /** Explicit tags to invalidate after `next()` resolves. */
  readonly tags?: readonly string[] | ((context: AspectContext, result: unknown) => readonly string[]);
  /** Automatically invalidate tags declared in pre-frozen `context.target.invalidateTags` (default: `true`). */
  readonly useTargetInvalidateTags?: boolean;
  readonly onInvalidateError?: (error: unknown, context: AspectContext) => void | Promise<void>;
}

/**
 * Post-execution cache invalidation aspect (Metalama.Patterns.Caching `[InvalidateCache]`).
 * Runs strictly after `next()` resolves and always preserves the exact result reference.
 */
export function createCacheInvalidationAspect(options: CacheInvalidationAspectOptions): Aspect {
  const useTargetTags = options.useTargetInvalidateTags !== false;
  return defineStaticAspect(
    {
      effectKind: "observer",
      role: "custom",
      eligibility: {
        allowedTargets: ["command", "route", "job"],
        httpMethods: ["POST", "PUT", "PATCH", "DELETE"],
      },
    },
    async (context, next) => {
      const result = await next();
      try {
        const keys = options.keys ? options.keys(context, result) : [];
        if (typeof options.store.delete === "function") {
          for (const key of keys) {
            await options.store.delete(key);
          }
        }
        const prefixes = options.prefixes ? options.prefixes(context, result) : [];
        if (typeof options.store.deleteByPrefix === "function") {
          for (const prefix of prefixes) {
            await options.store.deleteByPrefix(prefix);
          }
        }
        if (typeof options.store.invalidateTag === "function") {
          const tagSet = new Set<string>();
          if (useTargetTags) {
            for (const tag of context.target?.invalidateTags ?? []) {
              if (tag.trim().length > 0) tagSet.add(tag);
            }
          }
          const explicitTags = typeof options.tags === "function"
            ? options.tags(context, result)
            : (options.tags ?? []);
          for (const tag of explicitTags) {
            if (tag.trim().length > 0) tagSet.add(tag);
          }
          for (const tag of tagSet) {
            await options.store.invalidateTag(tag);
          }
        }
      } catch (error) {
        if (options.onInvalidateError) {
          await options.onInvalidateError(error, context);
        } else {
          throw error;
        }
      }
      return result;
    },
  );
}

const CONTRACT_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CONTRACT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CONTRACT_PHONE_RE = /^\+?[1-9]\d{6,14}$/;
const CONTRACT_URL_RE = /^https?:\/\/[^\s/$.?#].[^\s]*$/i;

export interface ContractFieldRule {
  readonly required?: boolean;
  readonly notEmpty?: boolean;
  readonly trimmed?: boolean;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly min?: number;
  readonly max?: number;
  readonly exclusiveMin?: number;
  readonly exclusiveMax?: number;
  readonly multipleOf?: number;
  readonly integer?: boolean;
  readonly positive?: boolean;
  readonly nonNegative?: boolean;
  readonly email?: boolean;
  readonly uuid?: boolean;
  readonly url?: boolean;
  readonly phone?: boolean;
  readonly luhn?: boolean;
  readonly isoDateTime?: boolean;
  readonly uniqueItems?: boolean;
  readonly pattern?: RegExp | string;
  readonly oneOf?: readonly (string | number | boolean)[];
  readonly notOneOf?: readonly (string | number | boolean)[];
  readonly lessThanField?: string;
  readonly lessThanOrEqualField?: string;
  readonly greaterThanField?: string;
  readonly greaterThanOrEqualField?: string;
  readonly equalsField?: string;
  readonly notEqualsField?: string;
  readonly when?: ContractWhenConditionSpec;
  readonly message?: string;
}

export interface ContractFieldCheck {
  readonly path: string;
  readonly rule: ContractFieldRule;
}

export interface ContractPredicate {
  readonly id: string;
  readonly message?: string;
  readonly check: (value: unknown, context: AspectContext) => boolean;
}

export interface ContractViolation {
  readonly phase: "precondition" | "postcondition";
  readonly checkId: string;
  readonly path?: string;
  readonly message: string;
}

export class ContractViolationError extends AspectExecutionError {
  readonly violation: ContractViolation;
  constructor(
    code: "ASPECT_PRECONDITION_FAILED" | "ASPECT_POSTCONDITION_FAILED",
    violation: ContractViolation,
  ) {
    super(code);
    this.name = "ContractViolationError";
    this.violation = Object.freeze({ ...violation });
  }
}

export interface ContractAspectOptions {
  readonly requiresFields?: readonly ContractFieldCheck[];
  readonly ensuresFields?: readonly ContractFieldCheck[];
  readonly requires?: readonly ContractPredicate[];
  readonly ensures?: readonly ContractPredicate[];
  readonly onViolation?: (violation: ContractViolation, context: AspectContext) => void | Promise<void>;
}

const CONTRACT_MAX_DEPTH = 16;

function collectPathValues(
  root: unknown,
  segments: readonly string[],
  segIndex: number,
  currentPath: string,
  out: Array<{ path: string; value: unknown }>,
): void {
  if (segIndex > CONTRACT_MAX_DEPTH) return;
  if (segIndex >= segments.length) {
    out.push({ path: currentPath, value: root });
    return;
  }
  const rawSeg = segments[segIndex]!;
  const isArray = rawSeg.endsWith("[]");
  const key = isArray ? rawSeg.slice(0, -2) : rawSeg;
  const nextPath = currentPath ? `${currentPath}.${key}` : key;
  if (root === null || typeof root !== "object" || Array.isArray(root)) {
    out.push({ path: nextPath, value: undefined });
    return;
  }
  const record = root as Record<string, unknown>;
  const propValue = Object.hasOwn(record, key) ? record[key] : undefined;
  if (!isArray) {
    collectPathValues(propValue, segments, segIndex + 1, nextPath, out);
    return;
  }
  if (!Array.isArray(propValue)) {
    out.push({ path: nextPath, value: propValue });
    return;
  }
  for (let i = 0; i < propValue.length; i += 1) {
    collectPathValues(propValue[i], segments, segIndex + 1, `${nextPath}[${i}]`, out);
  }
}

function readScalarContractPath(root: unknown, dotPath: string): unknown {
  if (root === null || typeof root !== "object" || Array.isArray(root)) return undefined;
  const hit = readDotPathValue(root as Record<string, unknown>, dotPath);
  return hit.found ? hit.value : undefined;
}

function checkSingleContractValue(
  phase: "precondition" | "postcondition",
  path: string,
  value: unknown,
  rule: ContractFieldRule,
  rootValue: unknown,
): ContractViolation | undefined {
  const fail = (reason: string): ContractViolation => ({
    phase,
    checkId: `field:${path}`,
    path,
    message: rule.message ?? `Contract ${phase} failed at "${path}": ${reason}`,
  });

  if (!matchesContractWhenCondition(rootValue, rule.when, readScalarContractPath)) {
    return undefined;
  }
  if (rule.required && (value === undefined || value === null)) {
    return fail("value is required");
  }
  if (value === undefined || value === null) {
    if (rule.notEmpty) return fail("value must not be empty");
    return undefined;
  }
  if (rule.notEmpty) {
    if (typeof value === "string" && value.trim().length === 0) return fail("string must not be empty");
    if (Array.isArray(value) && value.length === 0) return fail("array must not be empty");
  }
  if (rule.trimmed && typeof value === "string" && value !== value.trim()) {
    return fail("string must be trimmed");
  }
  if (rule.minLength !== undefined) {
    if (typeof value === "string" && value.length < rule.minLength) return fail(`length must be >= ${rule.minLength}`);
    if (Array.isArray(value) && value.length < rule.minLength) return fail(`length must be >= ${rule.minLength}`);
  }
  if (rule.maxLength !== undefined) {
    if (typeof value === "string" && value.length > rule.maxLength) return fail(`length must be <= ${rule.maxLength}`);
    if (Array.isArray(value) && value.length > rule.maxLength) return fail(`length must be <= ${rule.maxLength}`);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return fail("number must be finite");
    if (rule.integer && !Number.isInteger(value)) return fail("must be an integer");
    if (rule.min !== undefined && value < rule.min) return fail(`must be >= ${rule.min}`);
    if (rule.max !== undefined && value > rule.max) return fail(`must be <= ${rule.max}`);
    if (rule.exclusiveMin !== undefined && value <= rule.exclusiveMin) return fail(`must be > ${rule.exclusiveMin}`);
    if (rule.exclusiveMax !== undefined && value >= rule.exclusiveMax) return fail(`must be < ${rule.exclusiveMax}`);
    if (rule.multipleOf !== undefined && Number.isFinite(rule.multipleOf) && rule.multipleOf > 0) {
      const q = value / rule.multipleOf;
      if (Math.abs(q - Math.round(q)) > 1e-9) return fail(`must be a multiple of ${rule.multipleOf}`);
    }
    if (rule.positive && value <= 0) return fail("must be > 0");
    if (rule.nonNegative && value < 0) return fail("must be >= 0");
  } else if (
    rule.min !== undefined
    || rule.max !== undefined
    || rule.exclusiveMin !== undefined
    || rule.exclusiveMax !== undefined
    || rule.multipleOf !== undefined
    || rule.integer
    || rule.positive
    || rule.nonNegative
  ) {
    return fail("must be a finite number");
  }
  if (rule.email && (typeof value !== "string" || !CONTRACT_EMAIL_RE.test(value))) {
    return fail("must be a valid email address");
  }
  if (rule.uuid && (typeof value !== "string" || !CONTRACT_UUID_RE.test(value))) {
    return fail("must be a valid UUID");
  }
  if (rule.url && (typeof value !== "string" || !CONTRACT_URL_RE.test(value))) {
    return fail("must be a valid http(s) URL");
  }
  if (rule.phone && (typeof value !== "string" || !CONTRACT_PHONE_RE.test(value))) {
    return fail("must be a valid E.164 phone number");
  }
  if (rule.luhn && (typeof value !== "string" || !checkLuhnChecksum(value))) {
    return fail("must pass Luhn checksum validation");
  }
  if (rule.isoDateTime && (typeof value !== "string" || !isStrictIsoDateTime(value))) {
    return fail("must be a valid ISO-8601 date-time with timezone offset");
  }
  if (rule.uniqueItems && Array.isArray(value)) {
    const seen = new Set<string>();
    for (const item of value) {
      const key = serializeCanonicalKeyPart(item, 0, new Set<object>());
      if (seen.has(key)) return fail("array items must be unique");
      seen.add(key);
    }
  }
  if (rule.pattern !== undefined) {
    const re = typeof rule.pattern === "string" ? new RegExp(rule.pattern) : rule.pattern;
    if (typeof value !== "string" || !re.test(value)) {
      return fail(`must match ${re.toString()}`);
    }
  }
  if (rule.oneOf !== undefined) {
    if (!rule.oneOf.some((candidate) => candidate === value)) {
      return fail(`must be one of ${rule.oneOf.map((v) => JSON.stringify(v)).join(", ")}`);
    }
  }
  if (rule.notOneOf !== undefined) {
    if (rule.notOneOf.some((candidate) => candidate === value)) {
      return fail(`must not be one of ${rule.notOneOf.map((v) => JSON.stringify(v)).join(", ")}`);
    }
  }
  if (rule.lessThanField !== undefined) {
    const peer = readScalarContractPath(rootValue, rule.lessThanField);
    if (
      peer !== undefined
      && peer !== null
      && !(
        (typeof value === "number" && typeof peer === "number" && value < peer)
        || (typeof value === "string" && typeof peer === "string" && value < peer)
      )
    ) {
      return fail(`must be < "${rule.lessThanField}"`);
    }
  }
  if (rule.lessThanOrEqualField !== undefined) {
    const peer = readScalarContractPath(rootValue, rule.lessThanOrEqualField);
    if (
      peer !== undefined
      && peer !== null
      && !(
        (typeof value === "number" && typeof peer === "number" && value <= peer)
        || (typeof value === "string" && typeof peer === "string" && value <= peer)
      )
    ) {
      return fail(`must be <= "${rule.lessThanOrEqualField}"`);
    }
  }
  if (rule.greaterThanField !== undefined) {
    const peer = readScalarContractPath(rootValue, rule.greaterThanField);
    if (
      peer !== undefined
      && peer !== null
      && !(
        (typeof value === "number" && typeof peer === "number" && value > peer)
        || (typeof value === "string" && typeof peer === "string" && value > peer)
      )
    ) {
      return fail(`must be > "${rule.greaterThanField}"`);
    }
  }
  if (rule.greaterThanOrEqualField !== undefined) {
    const peer = readScalarContractPath(rootValue, rule.greaterThanOrEqualField);
    if (
      peer !== undefined
      && peer !== null
      && !(
        (typeof value === "number" && typeof peer === "number" && value >= peer)
        || (typeof value === "string" && typeof peer === "string" && value >= peer)
      )
    ) {
      return fail(`must be >= "${rule.greaterThanOrEqualField}"`);
    }
  }
  if (rule.equalsField !== undefined) {
    const peer = readScalarContractPath(rootValue, rule.equalsField);
    if (peer !== undefined && value !== peer) {
      return fail(`must equal "${rule.equalsField}"`);
    }
  }
  if (rule.notEqualsField !== undefined) {
    const peer = readScalarContractPath(rootValue, rule.notEqualsField);
    if (peer !== undefined && value === peer) {
      return fail(`must not equal "${rule.notEqualsField}"`);
    }
  }
  return undefined;
}

/**
 * Evaluates declarative field-path precondition/postcondition checks with zero
 * reflection, zero eval, and bounded traversal depth.
 */
export function evaluateContractFieldChecks(
  phase: "precondition" | "postcondition",
  value: unknown,
  checks: readonly ContractFieldCheck[],
): ContractViolation | undefined {
  const normalizedRoot = phase === "precondition" ? unwrapHttpAspectEnvelope(value) : value;
  for (const entry of checks) {
    const segments = entry.path.split(".").filter(Boolean);
    const matches: Array<{ path: string; value: unknown }> = [];
    collectPathValues(normalizedRoot, segments, 0, "", matches);
    for (const item of matches) {
      const violation = checkSingleContractValue(phase, item.path, item.value, entry.rule, normalizedRoot);
      if (violation) return violation;
    }
  }
  return undefined;
}

/**
 * Metalama.Patterns.Contracts-style precondition and postcondition aspect.
 * Preconditions fail before calling `next()`; postconditions verify the result
 * without transforming or replacing its object identity.
 */
export function createContractAspect(options: ContractAspectOptions): Aspect {
  const requiresFields = options.requiresFields ?? [];
  const ensuresFields = options.ensuresFields ?? [];
  const requires = options.requires ?? [];
  const ensures = options.ensures ?? [];

  return defineStaticAspect(
    { effectKind: "guard", role: "contract" },
    async (context, next) => {
      const preFieldViolation = evaluateContractFieldChecks("precondition", context.input, requiresFields);
      if (preFieldViolation) {
        await options.onViolation?.(preFieldViolation, context);
        throw new ContractViolationError("ASPECT_PRECONDITION_FAILED", preFieldViolation);
      }
      for (const predicate of requires) {
        if (!predicate.check(context.input, context)) {
          const violation: ContractViolation = {
            phase: "precondition",
            checkId: predicate.id,
            message: predicate.message ?? `Contract precondition "${predicate.id}" failed`,
          };
          await options.onViolation?.(violation, context);
          throw new ContractViolationError("ASPECT_PRECONDITION_FAILED", violation);
        }
      }

      const result = await next();

      const postFieldViolation = evaluateContractFieldChecks("postcondition", result, ensuresFields);
      if (postFieldViolation) {
        await options.onViolation?.(postFieldViolation, context);
        throw new ContractViolationError("ASPECT_POSTCONDITION_FAILED", postFieldViolation);
      }
      for (const predicate of ensures) {
        if (!predicate.check(result, context)) {
          const violation: ContractViolation = {
            phase: "postcondition",
            checkId: predicate.id,
            message: predicate.message ?? `Contract postcondition "${predicate.id}" failed`,
          };
          await options.onViolation?.(violation, context);
          throw new ContractViolationError("ASPECT_POSTCONDITION_FAILED", violation);
        }
      }

      return result;
    },
  );
}

export interface MetricsOperationSample {
  readonly kind: AspectKind;
  readonly operation: string;
  readonly module?: string;
  readonly status: "ok" | "error";
  readonly durationMs: number;
  readonly inFlightAtStart: number;
  readonly dimensions: Readonly<Record<string, string>>;
}

export interface MetricsOperationAggregate {
  readonly key: string;
  readonly kind: AspectKind;
  readonly operation: string;
  readonly module?: string;
  readonly dimensions: Readonly<Record<string, string>>;
  readonly total: number;
  readonly ok: number;
  readonly error: number;
  readonly inFlight: number;
  readonly maxInFlight: number;
  readonly minMs: number;
  readonly maxMs: number;
  readonly totalMs: number;
  readonly lastMs: number;
}

export interface MetricsCollector {
  recordStart(meta: {
    readonly kind: AspectKind;
    readonly operation: string;
    readonly module?: string;
    readonly dimensions: Readonly<Record<string, string>>;
  }): {
    readonly inFlightAtStart: number;
    finish(status: "ok" | "error", durationMs: number): void | Promise<void>;
  };
  snapshot(): readonly MetricsOperationAggregate[];
  reset(): void;
}

/**
 * Zero-dependency in-memory metrics collector (`Metalama.Extensions.Metrics` equivalent)
 * tracking invocation counts, status split, in-flight concurrency, and latency bounds.
 */
export function createInMemoryMetricsCollector(): MetricsCollector {
  interface MutableBucket {
    readonly key: string;
    readonly kind: AspectKind;
    readonly operation: string;
    readonly module?: string;
    readonly dimensions: Readonly<Record<string, string>>;
    total: number;
    ok: number;
    error: number;
    inFlight: number;
    maxInFlight: number;
    minMs: number;
    maxMs: number;
    totalMs: number;
    lastMs: number;
  }
  const buckets = new Map<string, MutableBucket>();
  const makeKey = (
    kind: AspectKind,
    operation: string,
    moduleName: string | undefined,
    dimensions: Readonly<Record<string, string>>,
  ): string => {
    const dimPart = Object.keys(dimensions)
      .sort()
      .map((k) => `${k}=${dimensions[k]}`)
      .join(",");
    return `${kind}:${moduleName ?? ""}:${operation}:${dimPart}`;
  };

  return {
    recordStart(meta) {
      const key = makeKey(meta.kind, meta.operation, meta.module, meta.dimensions);
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = {
          key,
          kind: meta.kind,
          operation: meta.operation,
          ...(meta.module !== undefined ? { module: meta.module } : {}),
          dimensions: Object.freeze({ ...meta.dimensions }),
          total: 0,
          ok: 0,
          error: 0,
          inFlight: 0,
          maxInFlight: 0,
          minMs: Number.POSITIVE_INFINITY,
          maxMs: 0,
          totalMs: 0,
          lastMs: 0,
        };
        buckets.set(key, bucket);
      }
      bucket.inFlight += 1;
      const inFlightAtStart = bucket.inFlight;
      if (bucket.inFlight > bucket.maxInFlight) {
        bucket.maxInFlight = bucket.inFlight;
      }
      let finished = false;
      return {
        inFlightAtStart,
        finish(status, durationMs) {
          if (finished) return;
          finished = true;
          const clamped = Math.max(0, Number.isFinite(durationMs) ? durationMs : 0);
          bucket!.inFlight = Math.max(0, bucket!.inFlight - 1);
          bucket!.total += 1;
          if (status === "ok") bucket!.ok += 1;
          else bucket!.error += 1;
          if (clamped < bucket!.minMs) bucket!.minMs = clamped;
          if (clamped > bucket!.maxMs) bucket!.maxMs = clamped;
          bucket!.totalMs += clamped;
          bucket!.lastMs = clamped;
        },
      };
    },
    snapshot() {
      return [...buckets.values()].map((b) =>
        Object.freeze({
          key: b.key,
          kind: b.kind,
          operation: b.operation,
          ...(b.module !== undefined ? { module: b.module } : {}),
          dimensions: b.dimensions,
          total: b.total,
          ok: b.ok,
          error: b.error,
          inFlight: b.inFlight,
          maxInFlight: b.maxInFlight,
          minMs: b.total === 0 ? 0 : b.minMs,
          maxMs: b.maxMs,
          totalMs: b.totalMs,
          lastMs: b.lastMs,
        }),
      );
    },
    reset() {
      buckets.clear();
    },
  };
}

export interface MetricsAspectOptions {
  readonly collector: MetricsCollector;
  readonly extractDimensions?: (context: AspectContext) => Record<string, string>;
  readonly onSample?: (sample: MetricsOperationSample) => void | Promise<void>;
  readonly now?: () => number;
}

/**
 * Observer aspect recording request/command/job latency, counts, status, and
 * in-flight concurrency (`Metalama.Extensions.Metrics` alignment).
 * Always preserves exact `result` identity and rethrows failures unchanged.
 */
export function createMetricsAspect(options: MetricsAspectOptions): Aspect {
  const now = options.now ?? monotonicNowMs;
  return defineStaticAspect(
    { effectKind: "observer", role: "telemetry" },
    async (context, next) => {
      const moduleName = context.target?.module;
      const dimensions = Object.freeze({
        ...(options.extractDimensions ? options.extractDimensions(context) : {}),
      });
      const started = now();
      const handle = options.collector.recordStart({
        kind: context.kind,
        operation: context.name,
        ...(moduleName !== undefined ? { module: moduleName } : {}),
        dimensions,
      });
      try {
        const result = await next();
        const durationMs = Math.max(0, Number((now() - started).toFixed(3)));
        await handle.finish("ok", durationMs);
        await options.onSample?.(
          Object.freeze({
            kind: context.kind,
            operation: context.name,
            ...(moduleName !== undefined ? { module: moduleName } : {}),
            status: "ok",
            durationMs,
            inFlightAtStart: handle.inFlightAtStart,
            dimensions,
          }),
        );
        return result;
      } catch (error) {
        const durationMs = Math.max(0, Number((now() - started).toFixed(3)));
        await handle.finish("error", durationMs);
        await options.onSample?.(
          Object.freeze({
            kind: context.kind,
            operation: context.name,
            ...(moduleName !== undefined ? { module: moduleName } : {}),
            status: "error",
            durationMs,
            inFlightAtStart: handle.inFlightAtStart,
            dimensions,
          }),
        );
        throw error;
      }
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

export type ReadCacheVaryBy = "tenant" | "principal" | "public";

/** Application-scoped DI port token for `ReadCacheStore` (e.g. `createPgRedisCacheStore`). */
export const READ_CACHE_STORE_PORT = new InjectionToken<ReadCacheStore>("supacloud.read-cache-store", {
  scope: "application",
});

/** Application-scoped DI port token for `RateLimitStore` (optional; falls back to in-memory limiter). */
export const RATE_LIMIT_STORE_PORT = new InjectionToken<RateLimitStore>("supacloud.rate-limit-store", {
  scope: "application",
});

function isPlainAspectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readIdentityField(sources: readonly unknown[], keys: readonly string[]): string {
  for (const src of sources) {
    if (!isPlainAspectRecord(src)) continue;
    for (const key of keys) {
      const value = src[key];
      if (typeof value === "string" && value.trim().length > 0) {
        return value.trim();
      }
    }
  }
  return "";
}

/**
 * Extracts a fail-closed cache/rate-limit scope key prefix from `context.requestContext`
 * and `context.scope` (including nested `.identity`). Throws `AspectExecutionError("ASPECT_CACHE_IDENTITY_REQUIRED")`
 * when `varyBy` is `"tenant"` or `"principal"` and the required claim is absent.
 */
export function extractCacheScopeIdentity(context: AspectContext, varyBy: ReadCacheVaryBy): string {
  if (varyBy === "public") return "public";
  const reqCtx = context.requestContext;
  const scope = context.scope;
  const candidates: unknown[] = [
    isPlainAspectRecord(reqCtx) ? reqCtx["identity"] : undefined,
    reqCtx,
    isPlainAspectRecord(scope) ? scope["identity"] : undefined,
    scope,
  ];
  const tenantId = readIdentityField(candidates, ["tenantId", "tenant_id"]);
  if (varyBy === "tenant") {
    if (!tenantId) {
      throw new AspectExecutionError("ASPECT_CACHE_IDENTITY_REQUIRED");
    }
    return `tenant:${tenantId}`;
  }
  const principalId = readIdentityField(candidates, ["principalId", "userId", "sub", "membershipId"]);
  if (!principalId) {
    throw new AspectExecutionError("ASPECT_CACHE_IDENTITY_REQUIRED");
  }
  return `tenant:${tenantId || "_"}:principal:${principalId}`;
}

export interface ReadCacheStaticAspectConfig {
  readonly ttlSeconds?: number;
  readonly staleWhileRevalidateSeconds?: number;
  readonly staleIfError?: boolean;
  readonly singleflight?: boolean;
  readonly varyBy?: ReadCacheVaryBy;
  /** Required opt-in flag when explicitly using `varyBy: "public"` on a non-public route (`SC4044`). */
  readonly allowSharedPublicCache?: boolean;
  readonly namespace?: string;
  readonly tags?: readonly string[];
  /** Declarative `[CacheKey]` field/dot-path whitelist applied to `context.input`. */
  readonly includeKeyFields?: readonly string[];
  /** Declarative `[NotCacheKey]` field/dot-path blacklist applied to `context.input`. */
  readonly excludeKeyFields?: readonly string[];
  readonly ignoreUndefinedKeyFields?: boolean;
  readonly maxKeyLength?: number;
  readonly schemaVersion?: string | number;
  readonly freezeSnapshots?: boolean;
  readonly onStoreError?: ReadCacheStoreErrorStrategy;
}

/**
 * Injectable, 7-tier `optionsStrategy: "merge"` read-through cache aspect factory
 * backed by `READ_CACHE_STORE_PORT` / `READ_CACHE_STORE` (defaulting to tenant-isolated `varyBy: "tenant"`).
 */
export const readCacheAspect: InjectableAspectFactory<
  ReadCacheStaticAspectConfig,
  readonly [typeof READ_CACHE_STORE_PORT]
> = defineInjectableAspectFactory(
  {
    effectKind: "interceptor",
    role: "read-cache",
    optionsStrategy: "merge",
    inheritable: true,
    deps: [READ_CACHE_STORE_PORT],
    scope: "application",
    eligibility: {
      allowedTargets: ["route"],
      httpMethods: ["GET", "HEAD"],
      readOnlyOnly: true,
      forbidStreaming: true,
    },
  },
  (config: ReadCacheStaticAspectConfig, store: ReadCacheStore) => {
    const keyOptions: DeterministicCacheKeyOptions | undefined =
      config.includeKeyFields !== undefined
      || config.excludeKeyFields !== undefined
      || config.ignoreUndefinedKeyFields !== undefined
        ? {
            ...(config.includeKeyFields !== undefined ? { includeFields: config.includeKeyFields } : {}),
            ...(config.excludeKeyFields !== undefined ? { excludeFields: config.excludeKeyFields } : {}),
            ...(config.ignoreUndefinedKeyFields !== undefined
              ? { ignoreUndefined: config.ignoreUndefinedKeyFields }
              : {}),
          }
        : undefined;
    return createReadCacheAspect({
      store,
      ttlSeconds: config.ttlSeconds ?? 60,
      ...(config.staleWhileRevalidateSeconds !== undefined ? { staleWhileRevalidateSeconds: config.staleWhileRevalidateSeconds } : {}),
      ...(config.staleIfError !== undefined ? { staleIfError: config.staleIfError } : {}),
      ...(config.singleflight !== undefined ? { singleflight: config.singleflight } : {}),
      varyBy: config.varyBy ?? "tenant",
      ...(config.namespace !== undefined ? { namespace: config.namespace } : {}),
      ...(config.tags !== undefined ? { tags: config.tags } : {}),
      ...(config.maxKeyLength !== undefined ? { maxKeyLength: config.maxKeyLength } : {}),
      ...(config.schemaVersion !== undefined ? { schemaVersion: config.schemaVersion } : {}),
      ...(config.freezeSnapshots !== undefined ? { freezeSnapshots: config.freezeSnapshots } : {}),
      ...(config.onStoreError !== undefined ? { onStoreError: config.onStoreError } : {}),
      ...(keyOptions !== undefined
        ? {
            keyFn: (ctx: AspectContext) =>
              ctx.target?.compiledCacheKey !== undefined && config.namespace === undefined
                ? ctx.target.compiledCacheKey(ctx.input)
                : createDeterministicCacheKey(config.namespace ?? `${ctx.kind}:${ctx.name}`, ctx.input, keyOptions),
          }
        : {}),
    });
  },
);

export interface CacheInvalidationStaticAspectConfig {
  readonly tags?: readonly string[];
  readonly prefixes?: readonly string[];
  readonly useTargetInvalidateTags?: boolean;
}

/**
 * Injectable post-execution cache invalidation aspect factory backed by `READ_CACHE_STORE_PORT` / `READ_CACHE_STORE`.
 * Runs strictly after `next()` resolves and preserves exact `Object.is` result identity.
 */
export const cacheInvalidationAspect: InjectableAspectFactory<
  CacheInvalidationStaticAspectConfig,
  readonly [typeof READ_CACHE_STORE_PORT]
> = defineInjectableAspectFactory(
  {
    effectKind: "observer",
    role: "custom",
    optionsStrategy: "merge",
    inheritable: true,
    deps: [READ_CACHE_STORE_PORT],
    scope: "application",
    eligibility: {
      allowedTargets: ["command", "route", "job"],
      httpMethods: ["POST", "PUT", "PATCH", "DELETE"],
    },
  },
  (config: CacheInvalidationStaticAspectConfig, store: ReadCacheStore) =>
    createCacheInvalidationAspect({
      store,
      ...(config.tags !== undefined ? { tags: config.tags } : {}),
      ...(config.prefixes !== undefined ? { prefixes: () => config.prefixes! } : {}),
      ...(config.useTargetInvalidateTags !== undefined
        ? { useTargetInvalidateTags: config.useTargetInvalidateTags }
        : {}),
    }),
);

export interface RateLimitStaticAspectConfig {
  readonly limit?: number;
  readonly windowMs?: number;
  readonly varyBy?: ReadCacheVaryBy;
  readonly namespace?: string;
}

/**
 * Injectable fixed-window rate-limit aspect factory backed by optional `RATE_LIMIT_STORE_PORT` / `RATE_LIMIT_STORE`
 * (falling back to an in-memory store when unbound).
 */
export const rateLimitAspect: InjectableAspectFactory<
  RateLimitStaticAspectConfig,
  readonly [{ readonly token: typeof RATE_LIMIT_STORE_PORT; readonly optional: true }]
> = defineInjectableAspectFactory(
  {
    effectKind: "guard",
    role: "backpressure",
    optionsStrategy: "merge",
    inheritable: true,
    deps: [{ token: RATE_LIMIT_STORE_PORT, optional: true }],
    scope: "application",
  },
  (config: RateLimitStaticAspectConfig, store: RateLimitStore | null) => {
    const varyBy: ReadCacheVaryBy = config.varyBy ?? "public";
    return createRateLimitAspect({
      limit: config.limit ?? 60,
      windowMs: config.windowMs ?? 60_000,
      ...(store ? { store } : {}),
      keyFn: (ctx) => `${extractCacheScopeIdentity(ctx, varyBy)}:${config.namespace ?? `${ctx.kind}:${ctx.name}`}`,
    });
  },
);

/**
 * Canonical static DI token for `ReadCacheStore` unified with `READ_CACHE_STORE_PORT`
 * (`READ_CACHE_STORE === READ_CACHE_STORE_PORT`), shared across `readCacheAspect`,
 * `cacheInvalidationAspect`, `injectableReadCacheAspect`, and `injectableCacheInvalidationAspect`.
 */
export const READ_CACHE_STORE: InjectionToken<ReadCacheStore> = READ_CACHE_STORE_PORT;

/**
 * Canonical static DI token for `RateLimitStore` unified with `RATE_LIMIT_STORE_PORT`
 * (`RATE_LIMIT_STORE === RATE_LIMIT_STORE_PORT`), shared across `rateLimitAspect` and `injectableRateLimitAspect`.
 */
export const RATE_LIMIT_STORE: InjectionToken<RateLimitStore> = RATE_LIMIT_STORE_PORT;

/** Canonical application-scoped static DI token for `MetricsCollector` consumed by `injectableMetricsAspect`. */
export const METRICS_COLLECTOR = new InjectionToken<MetricsCollector>("supacloud.metrics-collector", {
  scope: "application",
});

/** Alias port token for `METRICS_COLLECTOR` (`METRICS_COLLECTOR_PORT === METRICS_COLLECTOR`). */
export const METRICS_COLLECTOR_PORT: InjectionToken<MetricsCollector> = METRICS_COLLECTOR;

export interface InjectableReadCacheAspectOptions
  extends Omit<ReadCacheAspectOptions, "store" | "ttlSeconds" | "keyFn"> {
  readonly ttlSeconds?: number;
  readonly keyFn?: (context: AspectContext) => string;
  readonly keyNamespace?: string;
  /** Required opt-in flag when explicitly using `varyBy: "public"` on a non-public route (`SC4044`). */
  readonly allowSharedPublicCache?: boolean;
  /** Declarative `[CacheKey]` field/dot-path whitelist applied when `keyFn` is omitted. */
  readonly includeKeyFields?: readonly string[];
  /** Declarative `[NotCacheKey]` field/dot-path blacklist applied when `keyFn` is omitted. */
  readonly excludeKeyFields?: readonly string[];
  readonly ignoreUndefinedKeyFields?: boolean;
}

/**
 * Zero-boilerplate static DI-backed `[Cache]` factory (`Metalama.Patterns.Caching` alignment).
 *
 * Injects `READ_CACHE_STORE` through `@supacloud/compiler` static DI (`SC1002`/`SC1003`/`SC2001`),
 * defaults to `createDeterministicCacheKey` with `[CacheKey]`/`[NotCacheKey]` field projection,
 * and supports hierarchical `optionsStrategy: "merge"` cascades across fabrics, controllers, and routes.
 */
export const injectableReadCacheAspect = defineInjectableAspectFactory<
  InjectableReadCacheAspectOptions | void,
  readonly [typeof READ_CACHE_STORE]
>(
  {
    deps: [READ_CACHE_STORE] as const,
    scope: "application",
    effectKind: "interceptor",
    role: "read-cache",
    optionsStrategy: "merge",
    inheritable: true,
    eligibility: {
      allowedTargets: ["route"],
      httpMethods: ["GET", "HEAD"],
      readOnlyOnly: true,
      forbidStreaming: true,
    },
  },
  (rawCfg, store) => {
    const cfg = rawCfg ?? {};
    const keyOptions: DeterministicCacheKeyOptions | undefined =
      cfg.includeKeyFields !== undefined
      || cfg.excludeKeyFields !== undefined
      || cfg.ignoreUndefinedKeyFields !== undefined
        ? {
            ...(cfg.includeKeyFields !== undefined ? { includeFields: cfg.includeKeyFields } : {}),
            ...(cfg.excludeKeyFields !== undefined ? { excludeFields: cfg.excludeKeyFields } : {}),
            ...(cfg.ignoreUndefinedKeyFields !== undefined
              ? { ignoreUndefined: cfg.ignoreUndefinedKeyFields }
              : {}),
          }
        : undefined;
    return createReadCacheAspect({
      ...cfg,
      store,
      ttlSeconds: cfg.ttlSeconds ?? 60,
      keyFn:
        cfg.keyFn
        ?? ((ctx) =>
          ctx.target?.compiledCacheKey !== undefined && cfg.keyNamespace === undefined
            ? ctx.target.compiledCacheKey(ctx.input)
            : createDeterministicCacheKey(cfg.keyNamespace ?? ctx.name, ctx.input, keyOptions)),
    });
  },
);

export interface InjectableCacheInvalidationAspectOptions
  extends Omit<CacheInvalidationAspectOptions, "store"> {}

/**
 * Zero-boilerplate static DI-backed `[InvalidateCache]` factory (`Metalama.Patterns.Caching` alignment).
 *
 * Injects `READ_CACHE_STORE` through `@supacloud/compiler` static DI, automatically evicting
 * pre-frozen `context.target.invalidateTags` plus any configured `tags` / `keys` / `prefixes`
 * strictly after `next()` resolves while preserving exact `Object.is` Command result identity.
 */
export const injectableCacheInvalidationAspect = defineInjectableAspectFactory<
  InjectableCacheInvalidationAspectOptions | void,
  readonly [typeof READ_CACHE_STORE]
>(
  {
    deps: [READ_CACHE_STORE] as const,
    scope: "application",
    effectKind: "observer",
    role: "custom",
    optionsStrategy: "merge",
    inheritable: true,
    eligibility: {
      allowedTargets: ["command", "route", "job"],
      httpMethods: ["POST", "PUT", "PATCH", "DELETE"],
    },
  },
  (rawCfg, store) => createCacheInvalidationAspect({ ...(rawCfg ?? {}), store }),
);

export interface InjectableRateLimitAspectOptions
  extends Omit<RateLimitAspectOptions, "store" | "limit" | "windowMs"> {
  readonly limit?: number;
  readonly windowMs?: number;
}

/**
 * Zero-boilerplate static DI-backed rate-limiter factory injecting `RATE_LIMIT_STORE`
 * with hierarchical `optionsStrategy: "merge"` cascade support.
 */
export const injectableRateLimitAspect = defineInjectableAspectFactory<
  InjectableRateLimitAspectOptions | void,
  readonly [typeof RATE_LIMIT_STORE]
>(
  {
    deps: [RATE_LIMIT_STORE] as const,
    scope: "application",
    effectKind: "guard",
    role: "backpressure",
    optionsStrategy: "merge",
    inheritable: true,
  },
  (rawCfg, store) => {
    const cfg = rawCfg ?? {};
    return createRateLimitAspect({
      ...cfg,
      store,
      limit: cfg.limit ?? 120,
      windowMs: cfg.windowMs ?? 60_000,
    });
  },
);

export interface InjectableMetricsAspectOptions
  extends Omit<MetricsAspectOptions, "collector"> {}

/**
 * Zero-boilerplate static DI-backed metrics observer factory (`Metalama.Extensions.Metrics` alignment)
 * injecting `METRICS_COLLECTOR` with hierarchical `optionsStrategy: "merge"` cascade support.
 */
export const injectableMetricsAspect = defineInjectableAspectFactory<
  InjectableMetricsAspectOptions | void,
  readonly [typeof METRICS_COLLECTOR]
>(
  {
    deps: [METRICS_COLLECTOR] as const,
    scope: "application",
    effectKind: "observer",
    role: "telemetry",
    optionsStrategy: "merge",
    inheritable: true,
  },
  (rawCfg, collector) => createMetricsAspect({ ...(rawCfg ?? {}), collector }),
);
