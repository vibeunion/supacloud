import { describe, expect, test } from "bun:test";
import {
  parsePostrustActivity,
  probePostrustHealth,
} from "../../src/services/tenant-runtime.service";

function response(status: number): Response {
  return new Response(null, { status });
}

describe("Postrust health probe", () => {
  test("probes the Postrust root endpoint", async () => {
    const seen: string[] = [];
    const fetcher = async (input: string | URL | Request) => {
      const url = String(input);
      seen.push(url);
      return response(200);
    };

    const result = await probePostrustHealth(3101, fetcher as typeof fetch);

    expect(result).toEqual({ healthy: true, last_error: null });
    expect(seen).toEqual(["http://127.0.0.1:3101/"]);
  });

  test("treats client errors as reachable runtime responses", async () => {
    const seen: string[] = [];
    const fetcher = async (input: string | URL | Request) => {
      const url = String(input);
      seen.push(url);
      return response(404);
    };

    const result = await probePostrustHealth(3101, fetcher as typeof fetch);

    expect(result).toEqual({ healthy: true, last_error: null });
    expect(seen).toEqual(["http://127.0.0.1:3101/"]);
  });

  test("reports a failed root endpoint", async () => {
    const fetcher = async () => response(503);

    const result = await probePostrustHealth(3101, fetcher as typeof fetch);

    expect(result.healthy).toBe(false);
    expect(result.last_error).toBe("Postrust health checks failed: / HTTP 503");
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
