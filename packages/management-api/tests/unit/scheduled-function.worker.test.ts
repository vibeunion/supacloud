import { describe, expect, spyOn, test } from "bun:test";
import { fileURLToPath } from "node:url";
import {
  isDue,
  scheduledFunctionsDueAt,
  scheduledFunctionWorker,
} from "../../src/workers/scheduled-function.worker";
import { projectRepository } from "../../src/repositories/project.repository";
import {
  isScheduledFunctionConfig,
  MAX_SCHEDULE_BODY_BYTES,
  MAX_SCHEDULE_MAX_ATTEMPTS,
  MAX_SCHEDULE_TIMEOUT_SECONDS,
  normalizeOverlapPolicy,
  normalizeScheduleMaxAttempts,
  normalizeScheduleTimeoutSeconds,
} from "../../src/utils/scheduled-function-config";
import { nextScheduledFunctionRunAt } from "../../src/utils/scheduled-function-cron";

const PACKAGE_ROOT = fileURLToPath(new URL("../..", import.meta.url));

function scheduleConfig(
  headers: Record<string, string>,
  overrides: Record<string, unknown> = {},
) {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    name: "Test",
    slug: "worker",
    cron: "* * * * *",
    method: "POST" as const,
    headers,
    enabled: true,
    created_at: "2026-08-11T00:00:00.000Z",
    updated_at: "2026-08-11T00:00:00.000Z",
    ...overrides,
  };
}

describe("scheduled-function cron parser (isDue)", () => {
  test("wildcard expression fires every minute", () => {
    const date = new Date("2026-06-15T10:30:00Z");
    expect(isDue("* * * * *", date)).toBe(true);
  });

  test("specific minute and hour matches", () => {
    const date = new Date("2026-06-15T10:30:00Z");
    // local timezone interpretation is fine; test a minute that exists
    expect(isDue("30 10 * * *", date)).toBe(true);
    expect(isDue("31 10 * * *", date)).toBe(false);
  });

  test("comma list matches", () => {
    const date = new Date("2026-06-15T10:15:00Z");
    expect(isDue("0,15,30,45 * * * *", date)).toBe(true);
  });

  test("step expression matches", () => {
    const date = new Date("2026-06-15T10:10:00Z");
    expect(isDue("*/10 * * * *", date)).toBe(true);
    const off = new Date("2026-06-15T10:07:00Z");
    expect(isDue("*/10 * * * *", off)).toBe(false);
  });

  test("range matches", () => {
    const inRange = new Date("2026-06-15T09:00:00Z");
    expect(isDue("0 0-10 * * *", inRange)).toBe(true);
    const outOfRange = new Date("2026-06-15T15:00:00Z");
    expect(isDue("0 0-10 * * *", outOfRange)).toBe(false);
  });

  test("day-of-week: 0 and 7 both mean Sunday", () => {
    // 2026-06-14 is a Sunday
    const sunday = new Date("2026-06-14T10:00:00Z");
    expect(isDue("0 10 * * 0", sunday)).toBe(true);
    expect(isDue("0 10 * * 7", sunday)).toBe(true);
    expect(isDue("0 10 * * 1", sunday)).toBe(false);
  });

  test("dom and dow OR semantics when both restricted", () => {
    // 2026-06-15 is a Monday (dow=1), dom=15
    const date = new Date("2026-06-15T10:00:00Z");
    // dom=15 matches even though dow=2 (Tuesday) doesn't
    expect(isDue("0 10 15 * 2", date)).toBe(true);
    // dom=14 won't match but dow=1 (Monday) does
    expect(isDue("0 10 14 * 1", date)).toBe(true);
    // neither matches
    expect(isDue("0 10 14 * 3", date)).toBe(false);
  });

  test.each([
    "60 * * * *",
    "* 24 * * *",
    "* * 0 * *",
    "* * 32 * *",
    "* * * 13 *",
    "* * * * 8",
    "0-999999999 * * * *",
    "*/999999999 * * * *",
    "59-0 * * * *",
    "*/0 * * * *",
    "0,,1 * * * *",
  ])("rejects invalid or unbounded expression %s", (expression) => {
    expect(isDue(expression, new Date("2026-06-15T10:00:00Z"))).toBe(false);
  });

  test("rejects an adversarial range within a hard process deadline", async () => {
    let timedOut = false;
    const child = Bun.spawn([
      process.execPath,
      "-e",
      'import { isDue } from "./src/workers/scheduled-function.worker.ts";'
        + 'if (isDue("0-999999999 * * * *", new Date())) process.exit(1);',
    ], {
      cwd: PACKAGE_ROOT,
      stdout: "ignore",
      stderr: "ignore",
    });
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, 1_000);
    const exitCode = await child.exited;
    clearTimeout(timeout);

    expect(timedOut).toBe(false);
    expect(exitCode).toBe(0);
  }, 2_000);

  test("invalid expression returns false", () => {
    const date = new Date("2026-06-15T10:00:00Z");
    expect(isDue("not a cron", date)).toBe(false);
    expect(isDue("* * *", date)).toBe(false);
  });

  test("computes the next occurrence strictly after the reference time", () => {
    const after = new Date(2026, 5, 15, 10, 30, 15);
    const next = nextScheduledFunctionRunAt("*/10 * * * *", after);
    expect(next?.getFullYear()).toBe(2026);
    expect(next?.getMonth()).toBe(5);
    expect(next?.getDate()).toBe(15);
    expect(next?.getHours()).toBe(10);
    expect(next?.getMinutes()).toBe(40);
    expect(next?.getSeconds()).toBe(0);
  });

  test("advances an annual schedule to the next matching day", () => {
    const after = new Date(2026, 0, 2, 0, 0, 0);
    const next = nextScheduledFunctionRunAt("0 2 1 1 *", after);
    expect(next?.getFullYear()).toBe(2027);
    expect(next?.getMonth()).toBe(0);
    expect(next?.getDate()).toBe(1);
    expect(next?.getHours()).toBe(2);
    expect(next?.getMinutes()).toBe(0);
  });
});

describe("scheduled-function selection", () => {
  test("reads canonical schedules from JSON-string project config", () => {
    const now = new Date("2026-06-15T10:30:00Z");
    const due = scheduledFunctionsDueAt([
      {
        ref: "proj_1",
        config: JSON.stringify({
          scheduled_functions: [
            scheduleConfig({}, {
              name: "Every minute",
              slug: "cleanup",
            }),
          ],
        }),
      },
    ], now);

    expect(due).toHaveLength(1);
    expect(due[0]).toMatchObject({ ref: "proj_1", schedule: { slug: "cleanup" } });
  });

  test("skips an invalid legacy schedule without blocking valid schedules", () => {
    const due = scheduledFunctionsDueAt([{
      ref: "proj_1",
      config: {
        scheduled_functions: [
          scheduleConfig({}, {
            id: "00000000-0000-4000-8000-000000000002",
            name: "Invalid",
            slug: "invalid",
            cron: "0-999999999 * * * *",
          }),
          scheduleConfig({}, { name: "Valid", slug: "valid" }),
        ],
      },
    }], new Date("2026-06-15T10:30:00Z"));

    expect(due).toHaveLength(1);
    expect(due[0].schedule.slug).toBe("valid");
  });

  test.each([
    ["empty name", { name: "" }],
    ["overlong name", { name: "x".repeat(121) }],
    ["overlong slug", { slug: "x".repeat(129) }],
  ])("skips a schedule with %s", (_label, invalidFields) => {
    const due = scheduledFunctionsDueAt([{
      ref: "proj_1",
      config: {
        scheduled_functions: [scheduleConfig({}, invalidFields)],
      },
    }], new Date("2026-06-15T10:30:00Z"));

    expect(due).toEqual([]);
  });

  test("skips a non-UUID schedule instead of dispatching hidden legacy config", () => {
    const due = scheduledFunctionsDueAt([{
      ref: "proj_1",
      config: {
        scheduled_functions: [scheduleConfig({}, { id: "hidden-noncanonical" })],
      },
    }], new Date("2026-06-15T10:30:00Z"));

    expect(due).toEqual([]);
  });
});

describe("scheduled-function invocation boundary", () => {
  test.each([200, 503])("releases the unused response body for HTTP %s", async (status) => {
    let cancelled = false;
    const response = new Response(new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    }), { status });
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(response);
    const findByRef = spyOn(projectRepository, "findByRef").mockResolvedValue({
      service_role_key: "private-service-role-sentinel",
    } as never);
    try {
      const result = await scheduledFunctionWorker.triggerOnce("proj_a", scheduleConfig({}));

      expect(result).toEqual({ ok: status === 200, status });
      expect(cancelled).toBe(true);
      expect(response.bodyUsed).toBe(true);
    } finally {
      fetchSpy.mockRestore();
      findByRef.mockRestore();
    }
  });

  test("accepts a response without a body", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
    const findByRef = spyOn(projectRepository, "findByRef").mockResolvedValue({
      service_role_key: "private-service-role-sentinel",
    } as never);
    try {
      expect(await scheduledFunctionWorker.triggerOnce("proj_a", scheduleConfig({})))
        .toEqual({ ok: true, status: 204 });
    } finally {
      fetchSpy.mockRestore();
      findByRef.mockRestore();
    }
  });

  test("preserves the HTTP result when response cleanup rejects", async () => {
    let cancelled = false;
    const response = new Response(new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
        throw new Error("private-cleanup-error-sentinel");
      },
    }), { status: 503 });
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(response);
    const findByRef = spyOn(projectRepository, "findByRef").mockResolvedValue({
      service_role_key: "private-service-role-sentinel",
    } as never);
    try {
      expect(await scheduledFunctionWorker.triggerOnce("proj_a", scheduleConfig({})))
        .toEqual({ ok: false, status: 503 });
      expect(cancelled).toBe(true);
    } finally {
      fetchSpy.mockRestore();
      findByRef.mockRestore();
    }
  });

  test("rejects a non-UUID schedule before project lookup or fetch", async () => {
    let fetchCount = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      fetchCount += 1;
      return Response.json({});
    }) as typeof fetch;
    const findByRef = spyOn(projectRepository, "findByRef");
    try {
      const result = await scheduledFunctionWorker.triggerOnce(
        "proj_a",
        scheduleConfig({}, { id: "hidden-noncanonical" }),
      );

      expect(result).toEqual({ ok: false, error: "SCHEDULE_CONFIG_INVALID" });
      expect(findByRef).not.toHaveBeenCalled();
      expect(fetchCount).toBe(0);
    } finally {
      findByRef.mockRestore();
      globalThis.fetch = originalFetch;
    }
  });

  test.each([
    "X-Project-Ref",
    "APIKEY",
    "authorization",
    "host",
    "connection",
    "content-length",
    "transfer-encoding",
    "proxy-authorization",
    "forwarded",
    "x-forwarded-host",
  ])(
    "rejects platform header %s before project lookup or fetch",
    async (headerName) => {
      let fetchCount = 0;
      const originalFetch = globalThis.fetch;
      globalThis.fetch = (async () => {
        fetchCount += 1;
        return Response.json({});
      }) as typeof fetch;
      const findByRef = spyOn(projectRepository, "findByRef");
      try {
        const result = await scheduledFunctionWorker.triggerOnce(
          "proj_a",
          scheduleConfig({ [headerName]: "private-platform-sentinel" }),
        );

        expect(result).toEqual({ ok: false, error: "SCHEDULE_HEADERS_INVALID" });
        expect(findByRef).not.toHaveBeenCalled();
        expect(fetchCount).toBe(0);
      } finally {
        findByRef.mockRestore();
        globalThis.fetch = originalFetch;
      }
    },
  );

  test("skips a body over 1 MiB before project lookup or fetch", async () => {
    let fetchCount = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      fetchCount += 1;
      return Response.json({});
    }) as typeof fetch;
    const findByRef = spyOn(projectRepository, "findByRef");
    try {
      const result = await scheduledFunctionWorker.triggerOnce(
        "proj_a",
        scheduleConfig({}, { body: { payload: "x".repeat(MAX_SCHEDULE_BODY_BYTES) } }),
      );

      expect(result).toEqual({ ok: false, error: "SCHEDULE_CONFIG_INVALID" });
      expect(findByRef).not.toHaveBeenCalled();
      expect(fetchCount).toBe(0);
    } finally {
      findByRef.mockRestore();
      globalThis.fetch = originalFetch;
    }
  });

  test("keeps invalid header values out of invocation errors", async () => {
    const secretSentinel = "private-invalid-worker-header-sentinel\n";
    const result = await scheduledFunctionWorker.triggerOnce(
      "proj_a",
      scheduleConfig({ "x-schedule-token": secretSentinel }),
    );

    expect(result).toEqual({ ok: false, error: "SCHEDULE_HEADERS_INVALID" });
    expect(result.error).not.toContain(secretSentinel.trim());
  });

  test("applies platform routing and auth headers after custom headers", async () => {
    const serviceRole = "private-service-role-sentinel";
    const originalFetch = globalThis.fetch;
    let receivedHeaders: Headers | null = null;
    globalThis.fetch = (async (_url, init) => {
      receivedHeaders = new Headers(init?.headers);
      return Response.json({ ok: true });
    }) as typeof fetch;
    const findByRef = spyOn(projectRepository, "findByRef").mockResolvedValue({
      service_role_key: serviceRole,
    } as never);
    try {
      const result = await scheduledFunctionWorker.triggerOnce(
        "proj_a",
        scheduleConfig({ "x-schedule-token": "custom-token" }),
      );

      expect(result).toEqual({ ok: true, status: 200 });
      expect(receivedHeaders?.get("x-project-ref")).toBe("proj_a");
      expect(receivedHeaders?.get("apikey")).toBe(serviceRole);
      expect(receivedHeaders?.get("authorization")).toBe(`Bearer ${serviceRole}`);
      expect(receivedHeaders?.get("x-schedule-token")).toBe("custom-token");
      const traceparent = receivedHeaders?.get("traceparent");
      const traceId = receivedHeaders?.get("x-supacloud-trace-id");
      expect(traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/);
      expect(traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(traceparent?.split("-")[1]).toBe(traceId);
    } finally {
      findByRef.mockRestore();
      globalThis.fetch = originalFetch;
    }
  });

  test("redacts underlying fetch errors from invocation results", async () => {
    const errorSentinel = "private-fetch-error-sentinel";
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error(errorSentinel);
    }) as typeof fetch;
    const findByRef = spyOn(projectRepository, "findByRef").mockResolvedValue({
      service_role_key: "private-service-role-sentinel",
    } as never);
    try {
      const result = await scheduledFunctionWorker.triggerOnce("proj_a", scheduleConfig({}));

      expect(result).toEqual({ ok: false, error: "SCHEDULE_INVOKE_FAILED" });
      expect(result.error).not.toContain(errorSentinel);
    } finally {
      findByRef.mockRestore();
      globalThis.fetch = originalFetch;
    }
  });
});

describe("scheduled-function execution budget", () => {
  test("a budget within the foreground lane keeps the public function URL", async () => {
    const originalFetch = globalThis.fetch;
    let requestedUrl = "";
    globalThis.fetch = (async (url) => {
      requestedUrl = String(url);
      return Response.json({ ok: true });
    }) as typeof fetch;
    const findByRef = spyOn(projectRepository, "findByRef").mockResolvedValue({
      service_role_key: "private-service-role-sentinel",
    } as never);
    try {
      const result = await scheduledFunctionWorker.triggerOnce(
        "proj_a",
        scheduleConfig({}, { timeout_seconds: 60 }),
      );

      expect(result).toEqual({ ok: true, status: 200 });
      expect(requestedUrl).toContain("/functions/v1/worker");
      expect(requestedUrl).not.toContain("/internal/background/");
    } finally {
      findByRef.mockRestore();
      globalThis.fetch = originalFetch;
    }
  });

  test("a budget beyond the foreground lane runs on the background lane", async () => {
    const originalFetch = globalThis.fetch;
    let requestedUrl = "";
    let receivedHeaders: Headers | null = null;
    globalThis.fetch = (async (url, init) => {
      requestedUrl = String(url);
      receivedHeaders = new Headers(init?.headers);
      return Response.json({ status: 202, bodyText: "", logs: [] });
    }) as typeof fetch;
    const findByRef = spyOn(projectRepository, "findByRef").mockResolvedValue({
      service_role_key: "private-service-role-sentinel",
    } as never);
    try {
      const result = await scheduledFunctionWorker.triggerOnce(
        "proj_a",
        scheduleConfig({ "x-schedule-token": "custom-token" }, { timeout_seconds: 300 }),
      );

      expect(result).toEqual({ ok: true, status: 202 });
      expect(requestedUrl).toContain("/internal/background/proj_a/worker");
      expect(receivedHeaders?.get("x-supacloud-internal-auth")).toStartWith("Bearer ");
      expect(receivedHeaders?.get("x-supacloud-auth-authorization"))
        .toBe("Bearer private-service-role-sentinel");
      expect(receivedHeaders?.get("x-supacloud-auth-apikey")).toBe("private-service-role-sentinel");
      expect(receivedHeaders?.get("apikey")).toBeNull();
      expect(receivedHeaders?.get("x-schedule-token")).toBe("custom-token");
    } finally {
      findByRef.mockRestore();
      globalThis.fetch = originalFetch;
    }
  });

  test("a background envelope reports the function status, not the envelope's 200", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => Response.json({ status: 503, bodyText: "", logs: [] })) as typeof fetch;
    const findByRef = spyOn(projectRepository, "findByRef").mockResolvedValue({
      service_role_key: "private-service-role-sentinel",
    } as never);
    try {
      const result = await scheduledFunctionWorker.triggerOnce(
        "proj_a",
        scheduleConfig({}, { timeout_seconds: 300 }),
      );

      expect(result).toEqual({ ok: false, status: 503 });
    } finally {
      findByRef.mockRestore();
      globalThis.fetch = originalFetch;
    }
  });

  test("a background envelope without a readable status is a failure, not a silent success", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response("not json", { status: 200 })) as typeof fetch;
    const findByRef = spyOn(projectRepository, "findByRef").mockResolvedValue({
      service_role_key: "private-service-role-sentinel",
    } as never);
    try {
      const result = await scheduledFunctionWorker.triggerOnce(
        "proj_a",
        scheduleConfig({}, { timeout_seconds: 300 }),
      );

      expect(result).toEqual({ ok: false, error: "SCHEDULE_BACKGROUND_ENVELOPE_INVALID" });
    } finally {
      findByRef.mockRestore();
      globalThis.fetch = originalFetch;
    }
  });

  test("a large background envelope still reports the function status, not the envelope's 200", async () => {
    const originalFetch = globalThis.fetch;
    const oversizedBody = "x".repeat(2 * 1_024 * 1_024);
    globalThis.fetch = (async () => Response.json({
      status: 500,
      headers: {},
      bodyText: oversizedBody,
      logs: [],
    })) as typeof fetch;
    const findByRef = spyOn(projectRepository, "findByRef").mockResolvedValue({
      service_role_key: "private-service-role-sentinel",
    } as never);
    try {
      const result = await scheduledFunctionWorker.triggerOnce(
        "proj_a",
        scheduleConfig({}, { timeout_seconds: 300 }),
      );

      expect(result).toEqual({ ok: false, status: 500 });
    } finally {
      findByRef.mockRestore();
      globalThis.fetch = originalFetch;
    }
  });

  test("a large successful background envelope is a success", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => Response.json({
      status: 200,
      headers: {},
      bodyText: "x".repeat(2 * 1_024 * 1_024),
      logs: [],
    })) as typeof fetch;
    const findByRef = spyOn(projectRepository, "findByRef").mockResolvedValue({
      service_role_key: "private-service-role-sentinel",
    } as never);
    try {
      const result = await scheduledFunctionWorker.triggerOnce(
        "proj_a",
        scheduleConfig({}, { timeout_seconds: 300 }),
      );

      expect(result).toEqual({ ok: true, status: 200 });
    } finally {
      findByRef.mockRestore();
      globalThis.fetch = originalFetch;
    }
  });

  test("a declared budget is normalized and bounded on read", () => {
    expect(normalizeScheduleTimeoutSeconds(undefined)).toBe(60);
    expect(normalizeScheduleTimeoutSeconds(300)).toBe(300);
    expect(normalizeScheduleTimeoutSeconds(0)).toBe(60);
    expect(normalizeScheduleTimeoutSeconds(MAX_SCHEDULE_TIMEOUT_SECONDS + 1)).toBe(60);
    expect(normalizeScheduleTimeoutSeconds(12.5)).toBe(60);
    expect(normalizeScheduleTimeoutSeconds("300")).toBe(60);
  });

  test("an out-of-range budget invalidates the stored schedule", () => {
    const schedule = scheduleConfig({}, { timeout_seconds: MAX_SCHEDULE_TIMEOUT_SECONDS + 1 });
    expect(isScheduledFunctionConfig(schedule)).toBe(false);
    expect(isScheduledFunctionConfig(scheduleConfig({}, { timeout_seconds: 300 }))).toBe(true);
  });
});

describe("scheduled-function retry and overlap contract", () => {
  test("overlap policy falls back to the backlog-free default on unknown values", () => {
    expect(normalizeOverlapPolicy("skip")).toBe("skip");
    expect(normalizeOverlapPolicy("buffer_one")).toBe("buffer_one");
    expect(normalizeOverlapPolicy("allow")).toBe("allow");
    expect(normalizeOverlapPolicy(undefined)).toBe("allow");
    expect(normalizeOverlapPolicy("buffer_all")).toBe("allow");
  });

  test("per-schedule retry budget is normalized and bounded", () => {
    expect(normalizeScheduleMaxAttempts(undefined)).toBe(3);
    expect(normalizeScheduleMaxAttempts(1)).toBe(1);
    expect(normalizeScheduleMaxAttempts(MAX_SCHEDULE_MAX_ATTEMPTS)).toBe(MAX_SCHEDULE_MAX_ATTEMPTS);
    expect(normalizeScheduleMaxAttempts(0)).toBe(3);
    expect(normalizeScheduleMaxAttempts(MAX_SCHEDULE_MAX_ATTEMPTS + 1)).toBe(3);
    expect(normalizeScheduleMaxAttempts(2.5)).toBe(3);
  });
});
