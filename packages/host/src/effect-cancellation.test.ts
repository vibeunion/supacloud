import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import {
  EffectApplicationError,
  isEffectInterruptionOrAbort,
  runCompiledEffect,
} from "./effect";

describe("Effect first-class cancellation semantics", () => {
  test("Effect.interrupt maps to 499 EFFECT_INTERRUPTED and does not trigger framework retries", async () => {
    let attempts = 0;
    const program = Effect.suspend(() => {
      attempts += 1;
      return Effect.interrupt;
    });

    try {
      await runCompiledEffect(program, {
        required: true,
        retry: "explicit",
        maxAttempts: 3,
        errors: [{ tag: "TransientError", status: 503, code: "TRANSIENT", retryable: true }],
      });
      throw new Error("Expected Effect.interrupt to reject");
    } catch (error) {
      expect(error).toBeInstanceOf(EffectApplicationError);
      const appErr = error as EffectApplicationError;
      expect(appErr.status).toBe(499);
      expect(appErr.code).toBe("EFFECT_INTERRUPTED");
      expect(attempts).toBe(1);
    }
  });

  test("AbortError failure bypasses retries and maps to 499 EFFECT_INTERRUPTED", async () => {
    let attempts = 0;
    const program = Effect.suspend(() => {
      attempts += 1;
      return Effect.fail(new DOMException("Client disconnected", "AbortError"));
    });

    expect(isEffectInterruptionOrAbort(new DOMException("Cancelled", "AbortError"))).toBe(true);

    try {
      await runCompiledEffect(program, {
        required: true,
        retry: "explicit",
        maxAttempts: 4,
        errors: [{ tag: "AbortError", status: 503, code: "SHOULD_NOT_RETRY", retryable: true }],
      });
      throw new Error("Expected AbortError to reject");
    } catch (error) {
      expect(error).toBeInstanceOf(EffectApplicationError);
      const appErr = error as EffectApplicationError;
      expect(appErr.status).toBe(499);
      expect(appErr.code).toBe("EFFECT_INTERRUPTED");
      expect(attempts).toBe(1);
    }
  });
});
