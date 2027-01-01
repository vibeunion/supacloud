/**
 * The only production Effect interpreter.
 *
 * Application code returns an Effect program. This adapter owns timeout,
 * the transient-failure allow-list, and the Exit-to-HTTP mapping. It does not
 * replace command receipts, idempotency or durable job retry.
 */
import { Cause, Duration, Effect, Exit, ManagedRuntime } from "effect";
import type * as Layer from "effect/Layer";
import { STANDARD_GOVERNANCE_ERRORS, isCancellationError } from "@supacloud/app/core";

export interface CompiledEffectError {
  readonly tag: string;
  readonly status: number;
  readonly code: string;
  readonly message?: string;
  readonly codeFromError?: boolean;
  readonly messageFromError?: boolean;
  readonly statusFromError?: boolean;
  /** Framework may retry this declared 5xx failure. Outcome-unknown failures must not set this. */
  readonly retryable?: boolean;
  /** The write may already have happened. Never retried, even when retry is explicit. */
  readonly outcomeUnknown?: boolean;
}

/** An omitted retry policy means no retry; it never enables explicit retry. */
export const DEFAULT_EFFECT_RETRY = "none" as const;

export const STANDARD_EFFECT_ERRORS: readonly CompiledEffectError[] = STANDARD_GOVERNANCE_ERRORS;

/**
 * Merge standard governance error mappings with route-specific domain errors.
 * Domain mappings take precedence on matching tags.
 */
export function mergeStandardEffectErrors(
  errors?: readonly CompiledEffectError[],
): CompiledEffectError[] {
  if (!errors || errors.length === 0) return [...STANDARD_EFFECT_ERRORS];
  const byTag = new Map<string, CompiledEffectError>();
  for (const entry of STANDARD_EFFECT_ERRORS) byTag.set(entry.tag, entry);
  for (const entry of errors) byTag.set(entry.tag, entry);
  return [...byTag.values()];
}

export interface CompiledEffectDescriptor {
  readonly required: true;
  readonly errors?: readonly CompiledEffectError[];
  readonly dependencies?: readonly string[];
  readonly retry?: "none" | "explicit";
  readonly maxAttempts?: number;
  readonly timeoutMs?: number;
}

export interface SupaCloudEffectRuntime {
  run(program: Effect.Effect<unknown, unknown, unknown>): Promise<Exit.Exit<unknown, unknown>>;
  dispose?(): Promise<void>;
}

export class EffectApplicationError extends Error {
  readonly expose = true as const;

  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "EffectApplicationError";
  }
}

export function createDefaultEffectRuntime(): SupaCloudEffectRuntime {
  return {
    run(program) {
      return Effect.runPromiseExit(program as Effect.Effect<unknown, unknown, never>);
    },
  };
}

const DEFAULT_EFFECT_RUNTIME: SupaCloudEffectRuntime = Object.freeze(createDefaultEffectRuntime());

export function createEffectRuntimeFromLayer<Services>(
  layer: Layer.Layer<Services, never, never>,
): SupaCloudEffectRuntime {
  const managedRuntime = ManagedRuntime.make(layer);
  return {
    run(program) {
      return managedRuntime.runPromiseExit(
        program as Effect.Effect<unknown, unknown, Services>,
      );
    },
    dispose: async (): Promise<void> => {
      await managedRuntime.dispose();
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function effectErrorTag(error: unknown): string | undefined {
  if (isRecord(error)) {
    for (const key of ["_tag", "tag", "code", "name"]) {
      const value = error[key];
      if (typeof value === "string" && value.length > 0) return value;
    }
  }
  if (error instanceof Error && error.constructor.name) return error.constructor.name;
  return undefined;
}

/**
 * First-class cancellation predicate checking Effect `Cause.hasInterruptsOnly`
 * as well as `AbortError`, `InterruptedException`, and `InterruptError`.
 */
export function isEffectInterruptionOrAbort(causeOrError: unknown): boolean {
  if (causeOrError !== null && typeof causeOrError === "object" && "reasons" in causeOrError) {
    try {
      if (Cause.hasInterruptsOnly(causeOrError as Cause.Cause<unknown>)) {
        return true;
      }
    } catch {
      // Not an Effect Cause instance; fall through to error shape check.
    }
  }
  return isCancellationError(causeOrError);
}

/** Instance values are opt-in and bounded so a failure cannot bypass the declared contract. */
function boundedString(value: unknown, key: "code" | "message", maxLength: number): string | undefined {
  if (!isRecord(value)) return undefined;
  const candidate = value[key];
  if (typeof candidate !== "string") return undefined;
  const trimmed = candidate.trim();
  return trimmed.length === 0 ? undefined : trimmed.slice(0, maxLength);
}

function boundedStatus(value: unknown): number | undefined {
  if (!isRecord(value)) return undefined;
  const candidate = value["status"];
  return typeof candidate === "number" && Number.isInteger(candidate) && candidate >= 400 && candidate <= 599
    ? candidate
    : undefined;
}

/**
 * In-process retry is an allow-list, not a blanket schedule.
 * Only a declared 5xx tag that is not outcome-unknown qualifies. 4xx, unmapped
 * failures, defects, cancellations, and unknown write outcomes stay failed so the
 * caller can use the receipt or read-back protocol instead of repeating a write.
 */
function isFrameworkRetryable(error: unknown, descriptor: CompiledEffectDescriptor): boolean {
  if (isEffectInterruptionOrAbort(error)) return false;
  const tag = effectErrorTag(error);
  if (!tag) return false;
  const mapping = descriptor.errors?.find((entry) => entry.tag === tag);
  return mapping?.retryable === true
    && mapping.outcomeUnknown !== true
    && mapping.statusFromError !== true
    && mapping.status >= 500
    && mapping.status <= 599;
}

function mapEffectFailure(
  error: unknown,
  descriptor: CompiledEffectDescriptor | undefined,
  cause?: Cause.Cause<unknown>,
): EffectApplicationError {
  if (
    (cause !== undefined && Cause.hasInterruptsOnly(cause))
    || isEffectInterruptionOrAbort(error)
  ) {
    return new EffectApplicationError("Effect execution interrupted", 499, "EFFECT_INTERRUPTED");
  }
  const tag = effectErrorTag(error);
  const mapping = tag && descriptor?.errors?.find((entry) => entry.tag === tag);
  if (mapping) {
    const instanceCode = mapping.codeFromError ? boundedString(error, "code", 120) : undefined;
    const instanceMessage = mapping.messageFromError ? boundedString(error, "message", 500) : undefined;
    const instanceStatus = mapping.statusFromError ? boundedStatus(error) : undefined;
    return new EffectApplicationError(
      instanceMessage ?? mapping.message ?? mapping.code,
      instanceStatus ?? mapping.status,
      instanceCode ?? mapping.code,
      isRecord(error) && "details" in error ? error["details"] : undefined,
    );
  }
  if (tag === "TimeoutException" || tag === "TimeoutError") {
    return new EffectApplicationError("Effect execution timed out", 504, "EFFECT_TIMEOUT");
  }
  return new EffectApplicationError(
    "Effect execution failed",
    500,
    descriptor?.required ? "EFFECT_UNMAPPED_ERROR" : "EFFECT_RUNTIME_ERROR",
  );
}

export function runCompiledEffectSyncOrAsync(
  value: unknown,
  descriptor?: CompiledEffectDescriptor,
  runtime: SupaCloudEffectRuntime = DEFAULT_EFFECT_RUNTIME,
): unknown | Promise<unknown> {
  if (!Effect.isEffect(value)) {
    if (descriptor?.required) {
      throw new EffectApplicationError(
        "Route declared an Effect contract but returned a non-Effect value",
        500,
        "EFFECT_PROGRAM_REQUIRED",
      );
    }
    return value;
  }

  const retry = descriptor?.retry ?? DEFAULT_EFFECT_RETRY;
  const maxAttempts = descriptor?.maxAttempts;
  const needsRetry = retry === "explicit" && maxAttempts !== undefined && maxAttempts > 1 && descriptor !== undefined;

  if (Exit.isExit(value)) {
    const exitVal = value as Exit.Exit<unknown, unknown>;
    if (Exit.isSuccess(exitVal)) return exitVal.value;
    if (!needsRetry || Cause.hasInterruptsOnly(exitVal.cause)) {
      throw mapEffectFailure(Cause.squash(exitVal.cause), descriptor, exitVal.cause);
    }
  }

  const effectOp =
    (value as { readonly "~effect/Effect/identifier"?: unknown })["~effect/Effect/identifier"]
    ?? (value as { readonly op?: unknown }).op;
  if (
    !needsRetry
    && descriptor?.timeoutMs === undefined
    && (descriptor?.dependencies?.length ?? 0) === 0
    && runtime === DEFAULT_EFFECT_RUNTIME
    && effectOp === "Sync"
  ) {
    const thunk = (value as { readonly "~effect/Effect/args"?: unknown })["~effect/Effect/args"];
    if (typeof thunk === "function") {
      try {
        return (thunk as () => unknown)();
      } catch (defect) {
        throw mapEffectFailure(defect, descriptor);
      }
    }
  }

  return runCompiledEffect(value, descriptor, runtime);
}

export async function runCompiledEffect(
  value: unknown,
  descriptor?: CompiledEffectDescriptor,
  runtime: SupaCloudEffectRuntime = DEFAULT_EFFECT_RUNTIME,
): Promise<unknown> {
  if (!Effect.isEffect(value)) {
    if (descriptor?.required) {
      throw new EffectApplicationError(
        "Route declared an Effect contract but returned a non-Effect value",
        500,
        "EFFECT_PROGRAM_REQUIRED",
      );
    }
    return value;
  }

  const retry = descriptor?.retry ?? DEFAULT_EFFECT_RETRY;
  const maxAttempts = descriptor?.maxAttempts;
  const needsRetry = retry === "explicit" && maxAttempts !== undefined && maxAttempts > 1 && descriptor !== undefined;

  if (Exit.isExit(value)) {
    const exitVal = value as Exit.Exit<unknown, unknown>;
    if (Exit.isSuccess(exitVal)) return exitVal.value;
    if (!needsRetry || Cause.hasInterruptsOnly(exitVal.cause)) {
      throw mapEffectFailure(Cause.squash(exitVal.cause), descriptor, exitVal.cause);
    }
  }

  let program = value;
  if (descriptor?.timeoutMs !== undefined) {
    program = Effect.timeout(program, Duration.millis(descriptor.timeoutMs));
  }
  if (needsRetry && descriptor) {
    program = Effect.retry(program, {
      times: maxAttempts - 1,
      while: (error) => isFrameworkRetryable(error, descriptor),
    });
  }
  const exit = await runtime.run(program);
  if (Exit.isSuccess(exit)) return exit.value;
  throw mapEffectFailure(Cause.squash(exit.cause), descriptor, exit.cause);
}
