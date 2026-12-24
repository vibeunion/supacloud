/**
 * Static application aspect contract.
 *
 * Aspects are explicit functions referenced by Module/Route/Command/Job metadata
 * or compile-time Fabrics. The compiler resolves those references, verifies static
 * eligibility, DI dependencies, target contracts, and topological order, and emits
 * a monomorphic direct invocation chain without runtime proxies or reflection.
 */
import type { ForwardRefFn } from "./forward_ref";
import type { ProviderDep, Type } from "./provider";
import type { Scope } from "./scope";
import type { InjectionToken } from "./token";

export type AspectKind = "route" | "command" | "job";

export type StaticAspectHttpMethod =
  | "GET"
  | "POST"
  | "PUT"
  | "PATCH"
  | "DELETE"
  | "HEAD"
  | "OPTIONS";

export type StaticAspectEffectKind = "observer" | "guard" | "interceptor";

export type StaticAspectSemanticRole =
  | "telemetry"
  | "backpressure"
  | "read-cache"
  | "redaction"
  | "timeout"
  | "authz"
  | "custom";

/**
 * Pre-frozen compile-time reflection constant emitted at module top-level in
 * `generated/application.ts` (Metalama `meta.Target` equivalent). Zero per-request
 * metadata object allocation and zero runtime decorator reflection.
 */
export interface StaticAspectTargetMeta {
  readonly kind: AspectKind;
  readonly name: string;
  readonly module: string;
  readonly moduleTags: readonly string[];
  readonly controller?: string;
  readonly handler?: string;
  readonly httpMethod?: StaticAspectHttpMethod;
  readonly routePath?: string;
  readonly auth?: "public" | "authenticated" | "permission";
  readonly permission?: string;
  readonly idempotency: "required" | "none";
  readonly transaction: "required" | "none";
  readonly audit?: string;
  readonly cacheTags: readonly string[];
  readonly invalidateTags: readonly string[];
}

export interface StaticAspectEligibilityMeta {
  readonly allowedTargets?: readonly AspectKind[];
  readonly httpMethods?: readonly StaticAspectHttpMethod[];
  readonly readOnlyOnly?: boolean;
  readonly forbidInsideTransaction?: boolean;
  readonly requireIdempotency?: boolean;
  readonly requireAuth?: boolean;
}

export interface StaticAspectOrderMeta {
  readonly before?: readonly string[];
  readonly after?: readonly string[];
}

/**
 * Compile-time structural contract assertions enforced on any target boundary
 * that weaves this aspect (Metalama `meta.ReportDiagnostic` equivalent -> `SC4036`).
 */
export interface StaticAspectTargetContractMeta {
  /** Require target route to declare non-empty Effect error mappings (`effect.errors`). */
  readonly requireErrorMappings?: boolean;
  /** Require target route or job to declare a concrete output/response schema. */
  readonly requireResponseSchema?: boolean;
  /** Require target command (or route's bound command) to declare a non-empty `audit` action. */
  readonly requireAudit?: boolean;
  /** Require enclosing `@Module` to declare all listed module tags. */
  readonly requireModuleTags?: readonly string[];
  /** Forbid weaving onto unauthenticated `auth: "public"` routes. */
  readonly forbidPublicAuth?: boolean;
  /** Require route to declare `tags` (on GET/HEAD) or `invalidateTags` (on mutations). */
  readonly requireCacheTags?: boolean;
  /** Optional custom diagnostic message emitted when the target contract is violated. */
  readonly message?: string;
}

export type StaticAspectPrerequisiteSpec =
  | Aspect
  | {
      readonly name: string;
      readonly from?: string;
    };

export interface StaticAspectMeta {
  /**
   * Controls AOT / FTL JIT pipeline specialization on non-command boundaries:
   * - `"observer"`: observes `next()` duration/outcome without short-circuiting or replacing results.
   * - `"guard"`: gates before `next()` (or releases in `finally`) without replacing results.
   * - `"interceptor"`: general middleware (may short-circuit from cache or redact responses).
   */
  readonly effectKind?: StaticAspectEffectKind;
  /** Semantic classification inspected by compile-time governance rules without regex name guessing. */
  readonly role?: StaticAspectSemanticRole;
  /** Intrinsic Kahn topological ordering constraints (`[AspectOrder]` equivalent). */
  readonly order?: StaticAspectOrderMeta;
  /** Intrinsic compile-time target eligibility guard (`BuildEligibility` equivalent -> `SC4035`). */
  readonly eligibility?: StaticAspectEligibilityMeta;
  /** Prerequisite child aspects transitively woven and topologically ordered (`IAspect.AddAspect` equivalent). */
  readonly requires?: readonly StaticAspectPrerequisiteSpec[];
  /** Structural contracts required on any target boundary weaving this aspect (`SC4036`). */
  readonly requireTargetContract?: StaticAspectTargetContractMeta;
}

export interface AspectContext<Input = unknown, Services extends object = Record<string, unknown>> {
  readonly kind: AspectKind;
  readonly name: string;
  readonly input: Input;
  readonly request?: Request;
  readonly requestContext?: unknown;
  readonly scope?: Record<string, unknown>;
  readonly services?: Services;
  readonly metadata?: unknown;
  /** Pre-frozen compile-time target metadata constant attached by generated pipelines. */
  readonly target?: StaticAspectTargetMeta;
}

export type AspectNext<TResult = unknown> = () => TResult | Promise<TResult>;

export type Aspect<TResult = unknown> = (
  context: AspectContext,
  next: AspectNext<TResult>,
) => TResult | Promise<TResult>;

export type RouteAspect = Aspect;
export type CommandAspect = Aspect;
export type JobAspect = Aspect;

export type ReadonlyAspectData<T> = T extends (...args: never[]) => unknown
  ? T : T extends object ? { readonly [K in keyof T]: ReadonlyAspectData<T[K]> } : T;

/** The typed callback receives only explicitly decoded data and selected capabilities. */
export interface OperationAspectContext<Input, Capabilities extends object> {
  readonly kind: AspectKind;
  readonly name: string;
  readonly input: ReadonlyAspectData<Input>;
  readonly capabilities: Readonly<Capabilities>;
  readonly target?: StaticAspectTargetMeta;
}

export interface OperationAspectContract<Input, Result, Capabilities extends object> {
  readonly kind: AspectKind;
  readonly name: string;
  readonly input: (value: unknown) => Input;
  /** Validate without transforming or replacing the result. */
  readonly result: (value: unknown) => Result;
  /** Trusted selection boundary; never expose the entire service bag by default. */
  readonly capabilities: (context: AspectContext) => Capabilities;
}

export class AspectExecutionError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "AspectExecutionError";
  }
}

export const STATIC_ASPECT_META: unique symbol = Symbol.for("supacloud.staticAspectMeta");
export const INJECTABLE_ASPECT_META: unique symbol = Symbol.for("supacloud.injectableAspectMeta");

function freezeShallowArray<T>(items: readonly T[] | undefined): readonly T[] | undefined {
  return items === undefined ? undefined : Object.freeze([...items]);
}

function freezeStaticAspectMeta(meta: StaticAspectMeta): Readonly<StaticAspectMeta> {
  const normalized: StaticAspectMeta = {
    ...(meta.effectKind !== undefined ? { effectKind: meta.effectKind } : {}),
    ...(meta.role !== undefined ? { role: meta.role } : {}),
    ...(meta.order !== undefined
      ? {
          order: Object.freeze({
            ...(meta.order.before !== undefined ? { before: freezeShallowArray(meta.order.before)! } : {}),
            ...(meta.order.after !== undefined ? { after: freezeShallowArray(meta.order.after)! } : {}),
          }),
        }
      : {}),
    ...(meta.eligibility !== undefined
      ? {
          eligibility: Object.freeze({
            ...(meta.eligibility.allowedTargets !== undefined
              ? { allowedTargets: freezeShallowArray(meta.eligibility.allowedTargets)! }
              : {}),
            ...(meta.eligibility.httpMethods !== undefined
              ? { httpMethods: freezeShallowArray(meta.eligibility.httpMethods)! }
              : {}),
            ...(meta.eligibility.readOnlyOnly !== undefined ? { readOnlyOnly: meta.eligibility.readOnlyOnly } : {}),
            ...(meta.eligibility.forbidInsideTransaction !== undefined
              ? { forbidInsideTransaction: meta.eligibility.forbidInsideTransaction }
              : {}),
            ...(meta.eligibility.requireIdempotency !== undefined
              ? { requireIdempotency: meta.eligibility.requireIdempotency }
              : {}),
            ...(meta.eligibility.requireAuth !== undefined ? { requireAuth: meta.eligibility.requireAuth } : {}),
          }),
        }
      : {}),
    ...(meta.requires !== undefined ? { requires: freezeShallowArray(meta.requires)! } : {}),
    ...(meta.requireTargetContract !== undefined
      ? {
          requireTargetContract: Object.freeze({
            ...meta.requireTargetContract,
            ...(meta.requireTargetContract.requireModuleTags !== undefined
              ? { requireModuleTags: freezeShallowArray(meta.requireTargetContract.requireModuleTags)! }
              : {}),
          }),
        }
      : {}),
  };
  return Object.freeze(normalized);
}

/** Reads intrinsic compile-time aspect metadata attached via `defineStaticAspect` or `defineInjectableAspect`. */
export function getStaticAspectMeta(aspect: unknown): Readonly<StaticAspectMeta> | undefined {
  if (typeof aspect !== "function" && (typeof aspect !== "object" || aspect === null)) {
    return undefined;
  }
  const candidate = (aspect as Record<symbol, unknown>)[STATIC_ASPECT_META];
  return candidate !== null && typeof candidate === "object"
    ? (candidate as Readonly<StaticAspectMeta>)
    : undefined;
}

/**
 * Attaches intrinsic compile-time metadata (`order`, `eligibility`, `effectKind`,
 * `role`, `requires`, `requireTargetContract`) directly to a static `Aspect` function.
 */
export function defineStaticAspect<TResult = unknown>(
  meta: StaticAspectMeta,
  run: Aspect<TResult>,
): Aspect<TResult> {
  if (typeof run !== "function") {
    throw new TypeError("defineStaticAspect requires a callable aspect function");
  }
  const frozenMeta = freezeStaticAspectMeta(meta);
  const wrapped: Aspect<TResult> = (context, next) => run(context, next);
  Object.defineProperty(wrapped, STATIC_ASPECT_META, {
    value: frozenMeta,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return wrapped;
}

export type InferAspectDepValue<TDep> =
  TDep extends InjectionToken<infer V> ? V
  : TDep extends Type<infer V> ? V
  : TDep extends ForwardRefFn<InjectionToken<infer V> | Type<infer V>> ? V
  : TDep extends { readonly token: infer Inner; readonly optional: true } ? InferAspectDepValue<Inner> | null
  : TDep extends { readonly token: infer Inner } ? InferAspectDepValue<Inner>
  : unknown;

export type InferAspectDepsTuple<TDeps extends readonly ProviderDep[]> = {
  readonly [K in keyof TDeps]: InferAspectDepValue<TDeps[K]>;
};

export interface InjectableAspectOptions<TDeps extends readonly ProviderDep[] = readonly ProviderDep[]>
  extends StaticAspectMeta {
  /** Positional DI tokens injected at compile time (validated for `SC1002` scope & `SC2001` completeness). */
  readonly deps: TDeps;
  /** Lifetime scope at which the aspect factory is instantiated (defaults to `"application"`). */
  readonly scope?: Scope;
}

export interface InjectableAspectRuntimeMeta<TDeps extends readonly ProviderDep[] = readonly ProviderDep[]> {
  readonly deps: TDeps;
  readonly scope: Scope;
}

export interface InjectableAspect<
  TDeps extends readonly ProviderDep[] = readonly ProviderDep[],
  TResult = unknown,
> extends Aspect<TResult> {
  readonly deps: TDeps;
  readonly scope: Scope;
  instantiate(...deps: InferAspectDepsTuple<TDeps>): Aspect<TResult>;
}

/** Reads static DI metadata attached via `defineInjectableAspect`. */
export function getInjectableAspectMeta(
  aspect: unknown,
): Readonly<InjectableAspectRuntimeMeta> | undefined {
  if (typeof aspect !== "function" && (typeof aspect !== "object" || aspect === null)) {
    return undefined;
  }
  const candidate = (aspect as Record<symbol, unknown>)[INJECTABLE_ASPECT_META];
  return candidate !== null && typeof candidate === "object"
    ? (candidate as Readonly<InjectableAspectRuntimeMeta>)
    : undefined;
}

/**
 * Declares a static DI-backed aspect (`[IntroduceDependency]` equivalent).
 *
 * `@supacloud/compiler` validates `deps` and `scope` through the module's static DI graph
 * (`SC1001` cycles, `SC1002` scope violations, `SC2001` missing providers, and root tree-shaking)
 * and emits positional instantiation inside `create<Module>Services` / `create<Module>RequestScope`
 * / `create<Module>JobScope` with zero runtime token lookup.
 */
export function defineInjectableAspect<
  const TDeps extends readonly ProviderDep[],
  TResult = unknown,
>(
  options: InjectableAspectOptions<TDeps>,
  factory: (...deps: InferAspectDepsTuple<TDeps>) => Aspect<TResult>,
): InjectableAspect<TDeps, TResult> {
  if (!Array.isArray(options.deps)) {
    throw new TypeError("defineInjectableAspect requires a static deps array");
  }
  if (typeof factory !== "function") {
    throw new TypeError("defineInjectableAspect requires a factory function returning an Aspect");
  }
  const scope: Scope = options.scope ?? "application";
  const frozenDeps = Object.freeze([...options.deps]) as unknown as TDeps;
  const frozenStaticMeta = freezeStaticAspectMeta(options);
  const zeroDepInstance = options.deps.length === 0
    ? factory(...([] as unknown as InferAspectDepsTuple<TDeps>))
    : undefined;

  const failClosedDirectCall: Aspect<TResult> = (context, next) => {
    if (zeroDepInstance) {
      return zeroDepInstance(context, next);
    }
    throw new AspectExecutionError("ASPECT_DI_NOT_INSTANTIATED");
  };

  const instantiate = (...resolvedDeps: InferAspectDepsTuple<TDeps>): Aspect<TResult> => {
    const instance = factory(...resolvedDeps);
    if (typeof instance !== "function") {
      throw new TypeError("defineInjectableAspect factory must return a callable Aspect");
    }
    return defineStaticAspect(frozenStaticMeta, instance);
  };

  const callable = failClosedDirectCall as InjectableAspect<TDeps, TResult>;
  Object.defineProperties(callable, {
    deps: { value: frozenDeps, enumerable: true, configurable: false, writable: false },
    scope: { value: scope, enumerable: true, configurable: false, writable: false },
    instantiate: { value: instantiate, enumerable: true, configurable: false, writable: false },
    [STATIC_ASPECT_META]: { value: frozenStaticMeta, enumerable: false, configurable: false, writable: false },
    [INJECTABLE_ASPECT_META]: {
      value: Object.freeze({ deps: frozenDeps, scope }),
      enumerable: false,
      configurable: false,
      writable: false,
    },
  });
  return callable;
}

/** Command results are data; mutable native objects belong at the transport boundary. */
export function freezeAspectData<T>(value: T, ancestors = new Set<object>()): ReadonlyAspectData<T> {
  if (typeof value === "function" || typeof value === "symbol") throw new AspectExecutionError("ASPECT_RESULT_NOT_DATA");
  if (value !== null && typeof value === "object") {
    const prototype: unknown = Object.getPrototypeOf(value);
    if ((!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) || ancestors.has(value)) {
      throw new AspectExecutionError("ASPECT_RESULT_NOT_DATA");
    }
    ancestors.add(value);
    for (const key of Reflect.ownKeys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor?.get || descriptor?.set) throw new AspectExecutionError("ASPECT_RESULT_NOT_DATA");
      if (descriptor && "value" in descriptor) freezeAspectData(descriptor.value as unknown, ancestors);
    }
    ancestors.delete(value);
    Object.freeze(value);
  }
  return value as ReadonlyAspectData<T>;
}

/** One invocation, including lifetime and command-result integrity checks. */
export async function invokeAspect<Context extends { readonly kind: AspectKind }, Result>(
  context: Context,
  aspect: (context: Context, next: () => Promise<Result>) => Result | Promise<Result>,
  handler: () => Result | Promise<Result>,
  // Transport adapters can validate native responses without relaxing result identity.
  validateResult: (value: Result) => void = freezeAspectData,
): Promise<Result> {
  const strict = context.kind === "command";
  let active = true, called = false, settled = false, failed = false;
  let failure: unknown, value: Result | undefined;
  let pending: Promise<Result> | undefined;
  let violation: AspectExecutionError | undefined;
  const next = (): Promise<Result> => {
    if (!active || called) {
      violation = new AspectExecutionError(active ? "ASPECT_CONTINUATION_REUSED" : "ASPECT_CONTINUATION_CLOSED");
      return Promise.reject(violation);
    }
    called = true;
    pending = Promise.resolve().then(handler).then(result => {
      if (strict) validateResult(result);
      value = result;
      return result;
    });
    void pending.then(() => { settled = true; }, error => { settled = true; failed = true; failure = error; });
    return pending;
  };
  try {
    const result = await aspect(Object.freeze({ ...context }), next);
    if (pending && !settled) throw new AspectExecutionError("ASPECT_CONTINUATION_UNAWAITED");
    if (strict) {
      if (violation) throw violation;
      if (!called) throw new AspectExecutionError("ASPECT_CONTINUATION_REQUIRED");
      if (failed) throw failure;
      if (!Object.is(result, value)) throw new AspectExecutionError("ASPECT_RESULT_REPLACED");
    }
    return result;
  } finally {
    active = false;
    if (pending) await pending.catch(() => {});
  }
}

/** Static factory, not a registry. Decoders make the type-erased aspect entry safe. */
export function defineOperationAspect<Input, Result, Capabilities extends object>(
  contract: OperationAspectContract<Input, Result, Capabilities>,
  run: (context: OperationAspectContext<Input, Capabilities>, next: () => Promise<ReadonlyAspectData<Result>>) =>
    ReadonlyAspectData<Result> | Promise<ReadonlyAspectData<Result>>,
): Aspect {
  const { kind, name, input, result, capabilities } = contract;
  return (context, next) => invokeAspect(context, async (_context, proceed) => {
    if (context.kind !== kind || context.name !== name) throw new AspectExecutionError("ASPECT_OPERATION_MISMATCH");
    const narrowed: OperationAspectContext<Input, Capabilities> = Object.freeze({
      kind,
      name,
      input: freezeAspectData(structuredClone(input(context.input))),
      capabilities: Object.freeze({ ...capabilities(context) }),
      ...(context.target !== undefined ? { target: context.target } : {}),
    });
    return await run(narrowed, async () => {
      const raw = await proceed();
      const decoded = result(raw);
      if (!Object.is(raw, decoded)) throw new AspectExecutionError("ASPECT_RESULT_DECODER_TRANSFORMED");
      return freezeAspectData(decoded);
    });
  }, next);
}
