import { describe, expect, test } from "bun:test";
import { probePostrustHealth } from "../../src/services/postrust-health";
import { parsePostrustActivity } from "../../src/services/tenant-runtime.service";

function response(status: number): Response {
  return new Response(null, { status });
}

type Probe = { status?: number; throws?: string };

function scriptedFetcher(script: Record<string, Probe>, seen: string[] = []) {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    seen.push(url);
    const path = new URL(url).pathname;
    const step = script[path] ?? { status: 200 };
    if (step.throws) throw new Error(step.throws);
    return response(step.status ?? 200);
  }) as typeof fetch;
}

describe("Postrust health probe", () => {
  test("asks the readiness path, which reads through the pool", async () => {
    const seen: string[] = [];
    const fetcher = scriptedFetcher({}, seen);

    const result = await probePostrustHealth(3101, fetcher);

    expect(result).toEqual({ healthy: true, last_error: null });
    expect(seen).toEqual(["http://127.0.0.1:3101/_/ready"]);
  });

  test("reports a tenant whose readiness fails, even when the root path answers", async () => {
    const seen: string[] = [];
    const fetcher = scriptedFetcher({ "/_/ready": { status: 503 } }, seen);

    const result = await probePostrustHealth(3101, fetcher);

    expect(result).toEqual({
      healthy: false,
      last_error: "Postrust health checks failed: /_/ready HTTP 503",
    });
    // A path that does not touch the database must not mask the failure.
    expect(seen).toEqual(["http://127.0.0.1:3101/_/ready"]);
  });

  test("falls back to the root path when readiness is not served", async () => {
    const seen: string[] = [];
    const fetcher = scriptedFetcher({ "/_/ready": { status: 404 } }, seen);

    const result = await probePostrustHealth(3101, fetcher);

    expect(result).toEqual({ healthy: true, last_error: null });
    expect(seen).toEqual([
      "http://127.0.0.1:3101/_/ready",
      "http://127.0.0.1:3101/",
    ]);
  });

  test("treats client errors on the root path as reachable runtime responses", async () => {
    const fetcher = scriptedFetcher({
      "/_/ready": { status: 404 },
      "/": { status: 404 },
    });

    await expect(probePostrustHealth(3101, fetcher)).resolves.toEqual({
      healthy: true,
      last_error: null,
    });
  });

  test("reports a failed root path on a binary without readiness", async () => {
    const fetcher = scriptedFetcher({
      "/_/ready": { status: 404 },
      "/": { status: 503 },
    });

    const result = await probePostrustHealth(3101, fetcher);

    expect(result.healthy).toBe(false);
    expect(result.last_error).toBe("Postrust health checks failed: / HTTP 503");
  });

  test("reports an unreachable runtime", async () => {
    const fetcher = scriptedFetcher({ "/_/ready": { throws: "connection refused" } });

    const result = await probePostrustHealth(3101, fetcher);

    expect(result).toEqual({
      healthy: false,
      last_error: "Postrust health checks failed: /_/ready connection refused",
    });
  });

  test("bounds every probe with a timeout", async () => {
    const signals: Array<AbortSignal | null | undefined> = [];
    const fetcher = (async (_input: string | URL | Request, init?: RequestInit) => {
      signals.push(init?.signal);
      return response(503);
    }) as typeof fetch;

    await probePostrustHealth(3101, fetcher);

    expect(signals).toHaveLength(1);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
  });
});

describe("Postrust systemd activity parser", () => {
  test("accepts active, inactive, failed, and not-yet-installed results", () => {
    expect(parsePostrustActivity("active\n", 0)).toBe(true);
    expect(parsePostrustActivity("inactive\n", 3)).toBe(false);
    expect(parsePostrustActivity("failed\n", 3)).toBe(false);
    expect(parsePostrustActivity("unknown\n", 3)).toBe(false);
  });

  test("rejects empty and contradictory exit-state pairs", () => {
    const contradictions: Array<[string, number]> = [
      ["", 0],
      ["unknown\n", 4],
      ["active\n", 3],
      ["inactive\n", 0],
      ["failed\n", 0],
      ["activating\n", 0],
      ["active\nextra\n", 0],
    ];

    for (const [output, exitCode] of contradictions) {
      expect(() => parsePostrustActivity(output, exitCode))
        .toThrow("Unable to determine Postrust systemd activity");
    }
  });
});