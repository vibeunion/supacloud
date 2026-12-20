import { describe, expect, test } from "bun:test";
import {
  evaluateNativeNotificationOutcome,
  planNativeNotificationBatches,
  type NativeFetchFn,
  type NativeSupervisorClientConfig,
} from "./index.js";

const TOKEN = "n".repeat(32);
const ENDPOINT = "http://127.0.0.1:9114";

function configFor(
  handler: (url: string, init: RequestInit | undefined) => unknown,
): NativeSupervisorClientConfig {
  const fetchImpl: NativeFetchFn = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return new Response(JSON.stringify(handler(url, init)), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { endpoint: ENDPOINT, token: TOKEN, timeoutMs: 1000, fetchImpl };
}

describe("native notification supervisor clients", () => {
  test("plans notification batches and validates wire shape", async () => {
    let seenPath = "";
    let seenBody = "";
    const config = configFor((url, init) => {
      seenPath = new URL(url).pathname;
      seenBody = typeof init?.body === "string" ? init.body : "";
      return { batches: [{ channel: "email", ids: ["n4", "n3"] }], duplicates: ["n2"] };
    });
    const result = await planNativeNotificationBatches(config, {
      maxBatchSize: 2,
      candidates: [
        { id: "n1", channel: "email", idempotencyKey: "k1", priority: 1 },
        { id: "n2", channel: "email", idempotencyKey: "k1", priority: 9 },
      ],
    });
    expect(seenPath).toBe("/v1/notifications/plan-batches");
    expect(JSON.parse(seenBody)).toMatchObject({ maxBatchSize: 2 });
    expect(result).toEqual({
      batches: [{ channel: "email", ids: ["n4", "n3"] }],
      duplicates: ["n2"],
    });
  });

  test("rejects malformed batch responses", async () => {
    const config = configFor(() => ({ batches: [{ channel: "email", ids: [1] }], duplicates: [] }));
    await expect(
      planNativeNotificationBatches(config, { candidates: [] }),
    ).rejects.toThrow("NATIVE_EXECUTION_FAILED");
  });

  test("evaluates retry outcome", async () => {
    const config = configFor((url) => {
      expect(new URL(url).pathname).toBe("/v1/notifications/evaluate-outcome");
      return { disposition: "retry", nextRetryDelayMs: 4000, reason: "rate_limited" };
    });
    await expect(
      evaluateNativeNotificationOutcome(config, {
        statusCode: 429,
        attempt: 3,
        maxAttempts: 5,
        baseDelayMs: 1000,
        maxDelayMs: 30000,
      }),
    ).resolves.toEqual({
      disposition: "retry",
      nextRetryDelayMs: 4000,
      reason: "rate_limited",
    });
  });

  test("rejects unknown disposition", async () => {
    const config = configFor(() => ({
      disposition: "exploded",
      nextRetryDelayMs: null,
      reason: "nope",
    }));
    await expect(
      evaluateNativeNotificationOutcome(config, {
        statusCode: 500,
        attempt: 1,
        maxAttempts: 2,
        baseDelayMs: 100,
        maxDelayMs: 1000,
      }),
    ).rejects.toThrow("NATIVE_EXECUTION_FAILED");
  });
});
