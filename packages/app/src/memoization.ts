/**
 * Non-invasive compile-time & request-boundary extensions aligned with
 * `Metalama.Patterns.Memoization`, `Metalama.Patterns.Immutability`, and
 * `Metalama.Patterns.Contracts` under SupaCloud's 5 frozen ceilings:
 * - Zero intra-method / property-getter AST rewriting.
 * - Zero synthetic class member or interface mixin injection.
 * - Strictly scoped to explicit `request` / `route` read boundaries and DI ports.
 */
import {
  AspectExecutionError,
  defineInjectableAspectFactory,
  defineStaticAspect,
  type Aspect,
  type AspectContext,
  type ContractWhenConditionSpec,
  type InjectableAspectFactory,
} from "./aspect";

export const IMMUTABLE_TYPE_METADATA: unique symbol = Symbol.for("supacloud.immutableType");
const REQUEST_MEMO_BAG: unique symbol = Symbol.for("supacloud.requestMemoBag");

/**
 * Compile-time brand interface marking a domain value object or DTO as deeply immutable
 * (`Metalama.Patterns.Immutability` `[Immutable]` equivalent, enforced by `SC6016`).
 */
export interface ImmutableValue {
  readonly __supacloudImmutableBrand?: true;
}

/**
 * Class decorator marking a domain value class or DTO as deeply immutable (`SC6016`).
 * Attaches a non-enumerable symbol without mutating prototype methods or wrapping in `Proxy`.
 */
export function Immutable(): ClassDecorator {
  return (target) => {
    Object.defineProperty(target, IMMUTABLE_TYPE_METADATA, {
      value: true,
      enumerable: false,
      configurable: false,
      writable: false,
    });
  };
}

/** Returns true when `target` is decorated with `@Immutable()`. */
export function isImmutableType(target: unknown): boolean {
  return (
    (typeof target === "function" || (typeof target === "object" && target !== null))
    && (target as Record<symbol, unknown>)[IMMUTABLE_TYPE_METADATA] === true
  );
}

const STRICT_ISO_DATETIME_RE =
  /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

/** Zero-allocation Luhn checksum verifier (`Metalama.Patterns.Contracts` `[CreditCard]` equivalent). */
export function checkLuhnChecksum(raw: string): boolean {
  let digits = 0;
  let sum = 0;
  let shouldDouble = false;
  for (let i = raw.length - 1; i >= 0; i -= 1) {
    const code = raw.charCodeAt(i);
    if (code === 32 || code === 45) continue;
    if (code < 48 || code > 57) return false;
    let digit = code - 48;
    digits += 1;
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }
  return digits >= 12 && digits <= 19 && sum % 10 === 0;
}

/** Verifies RFC 3339 / ISO-8601 timestamp string with explicit timezone offset (`Z` or `±HH:MM`). */
export function isStrictIsoDateTime(value: string): boolean {
  if (!STRICT_ISO_DATETIME_RE.test(value)) return false;
  return !Number.isNaN(Date.parse(value));
}

/** Evaluates declarative `when` guard on a contract rule before applying field assertions. */
export function matchesContractWhenCondition(
  rootValue: unknown,
  when: ContractWhenConditionSpec | undefined,
  readPath: (root: unknown, dotPath: string) => unknown,
): boolean {
  if (!when) return true;
  const actual = readPath(rootValue, when.field);
  if (when.equals !== undefined && actual !== when.equals) return false;
  if (when.notEquals !== undefined && actual === when.notEquals) return false;
  if (when.in !== undefined && !when.in.some((candidate) => candidate === actual)) return false;
  return true;
}

export interface RequestMemoizeAspectOptions {
  readonly namespace?: string;
  readonly keyFn?: (context: AspectContext) => string;
  readonly fallbackKeyBuilder?: (namespace: string, input: unknown) => string;
  /** Coalesce concurrent cold calls within the same request into a single Promise (default: `true`). */
  readonly singleflight?: boolean;
  readonly shouldMemoize?: (result: unknown) => boolean;
}

const fallbackWeakMemoStore = new WeakMap<object, Map<string, unknown>>();
const fallbackWeakInFlightStore = new WeakMap<object, Map<string, Promise<unknown>>>();

interface RequestMemoBag {
  readonly values: Map<string, unknown>;
  readonly inFlight: Map<string, Promise<unknown>>;
}

function resolveRequestCarrier(context: AspectContext): object | undefined {
  if (context.scope && typeof context.scope === "object") return context.scope;
  if (context.requestContext && typeof context.requestContext === "object") return context.requestContext;
  if (context.request && typeof context.request === "object") return context.request;
  return undefined;
}

function acquireRequestMemoBag(carrier: object): RequestMemoBag {
  const existing = (carrier as Record<symbol, unknown>)[REQUEST_MEMO_BAG];
  if (existing && typeof existing === "object") {
    return existing as RequestMemoBag;
  }
  if (!Object.isFrozen(carrier) && Object.isExtensible(carrier)) {
    const bag: RequestMemoBag = {
      values: new Map<string, unknown>(),
      inFlight: new Map<string, Promise<unknown>>(),
    };
    Object.defineProperty(carrier, REQUEST_MEMO_BAG, {
      value: bag,
      enumerable: false,
      configurable: false,
      writable: false,
    });
    return bag;
  }
  let values = fallbackWeakMemoStore.get(carrier);
  if (!values) {
    values = new Map<string, unknown>();
    fallbackWeakMemoStore.set(carrier, values);
  }
  let inFlight = fallbackWeakInFlightStore.get(carrier);
  if (!inFlight) {
    inFlight = new Map<string, Promise<unknown>>();
    fallbackWeakInFlightStore.set(carrier, inFlight);
  }
  return { values, inFlight };
}

function defaultSerializeMemoInput(namespace: string, input: unknown): string {
  if (input === undefined) return `${namespace}:undefined`;
  if (input === null || typeof input !== "object") return `${namespace}:${JSON.stringify(input)}`;
  try {
    return `${namespace}:${JSON.stringify(input)}`;
  } catch {
    return `${namespace}:[unserializable]`;
  }
}

/**
 * Boundary-only request-scoped read memoization aspect (`Metalama.Patterns.Memoization` alignment).
 *
 * Strictly scoped to read-only `GET` / `HEAD` route boundaries (`SC4035` enforced).
 * Stores memoized results and singleflight Promises exclusively on the active per-request
 * carrier (`context.scope` / `context.requestContext` / `context.request`), guaranteeing
 * automatic GC disposal on request completion and zero cross-request or cross-tenant leakage.
 */
export function createRequestMemoizeAspect(options: RequestMemoizeAspectOptions = {}): Aspect {
  const useSingleflight = options.singleflight !== false;
  const shouldMemoize = options.shouldMemoize ?? ((val) => val !== undefined);
  const buildFallbackKey = options.fallbackKeyBuilder ?? defaultSerializeMemoInput;

  return defineStaticAspect(
    {
      effectKind: "interceptor",
      role: "read-cache",
      eligibility: {
        allowedTargets: ["route"],
        httpMethods: ["GET", "HEAD"],
        readOnlyOnly: true,
        forbidInsideTransaction: true,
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
      const carrier = resolveRequestCarrier(context);
      if (!carrier) {
        return await next();
      }
      const bag = acquireRequestMemoBag(carrier);
      const memoKey = options.keyFn
        ? options.keyFn(context)
        : context.target?.compiledCacheKey !== undefined && options.namespace === undefined
          ? context.target.compiledCacheKey(context.input)
          : buildFallbackKey(options.namespace ?? `${context.kind}:${context.name}`, context.input);

      if (bag.values.has(memoKey)) {
        return bag.values.get(memoKey);
      }
      if (useSingleflight) {
        const pending = bag.inFlight.get(memoKey);
        if (pending !== undefined) return await pending;
      }

      const runTask = (async () => {
        const fresh = await next();
        if (shouldMemoize(fresh)) {
          bag.values.set(memoKey, fresh);
        }
        return fresh;
      })();

      if (!useSingleflight) {
        return await runTask;
      }
      const tracked = runTask.finally(() => {
        if (bag.inFlight.get(memoKey) === tracked) {
          bag.inFlight.delete(memoKey);
        }
      });
      bag.inFlight.set(memoKey, tracked);
      return await tracked;
    },
  );
}

export interface RequestMemoizeStaticAspectConfig {
  readonly namespace?: string;
  readonly singleflight?: boolean;
  readonly includeKeyFields?: readonly string[];
  readonly excludeKeyFields?: readonly string[];
  readonly ignoreUndefinedKeyFields?: boolean;
}

/**
 * Zero-dependency `request`-scoped injectable memoization aspect factory.
 * Declaring `scope: "request"` ensures `@supacloud/compiler` materializes a dedicated
 * per-request scope carrier (`context.scope`) automatically torn down after the response drains.
 */
export const requestMemoizeAspect: InjectableAspectFactory<
  RequestMemoizeStaticAspectConfig | void,
  readonly []
> = defineInjectableAspectFactory(
  {
    deps: [] as const,
    scope: "request",
    effectKind: "interceptor",
    role: "read-cache",
    optionsStrategy: "merge",
    inheritable: true,
    eligibility: {
      allowedTargets: ["route"],
      httpMethods: ["GET", "HEAD"],
      readOnlyOnly: true,
      forbidInsideTransaction: true,
      forbidStreaming: true,
    },
  },
  (rawCfg) => {
    const cfg = rawCfg ?? {};
    return createRequestMemoizeAspect({
      ...(cfg.namespace !== undefined ? { namespace: cfg.namespace } : {}),
      ...(cfg.singleflight !== undefined ? { singleflight: cfg.singleflight } : {}),
    });
  },
);

/**
 * Explicit read-only Port / DataLoader request-scoped memoizer (`WeakMap`-backed).
 * Deduplicates repeated synchronous or asynchronous reads within the same `requestScope`
 * object without rewriting private methods or mutating class prototypes.
 */
export function createRequestScopedMemoizer<TScope extends object, TKey, TValue>(
  loader: (scope: TScope, key: TKey) => TValue | Promise<TValue>,
  serializeKey: (key: TKey) => string = (k) => (typeof k === "string" ? k : JSON.stringify(k)),
): (scope: TScope, key: TKey) => Promise<TValue> {
  const perScopeMap = new WeakMap<TScope, Map<string, Promise<TValue>>>();
  return (scope: TScope, key: TKey): Promise<TValue> => {
    if (scope === null || typeof scope !== "object") {
      throw new TypeError("createRequestScopedMemoizer requires a non-null request scope object");
    }
    let cache = perScopeMap.get(scope);
    if (!cache) {
      cache = new Map<string, Promise<TValue>>();
      perScopeMap.set(scope, cache);
    }
    const cacheKey = serializeKey(key);
    const hit = cache.get(cacheKey);
    if (hit !== undefined) return hit;
    const pending = Promise.resolve().then(() => loader(scope, key)).catch((err) => {
      if (cache?.get(cacheKey) === pending) {
        cache.delete(cacheKey);
      }
      throw err;
    });
    cache.set(cacheKey, pending);
    return pending;
  };
}
