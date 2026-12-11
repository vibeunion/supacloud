import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { SQL } from "bun";
import {
  ScheduledRunAlertsService,
  type DeadLetterReport,
  type ScheduledRunAlertsDeps,
} from "../../src/services/scheduled-run-alerts.service";

type IngestCall = {
  projectRef: string;
  level: string;
  errorType: string;
  message: string;
  context: Record<string, unknown>;
  tags: Record<string, string>;
};

function fakeDb(handler: (query: string, values: unknown[]) => unknown[]): SQL {
  return (async (strings: TemplateStringsArray, ...values: unknown[]) =>
    handler(strings.join("?").replaceAll(/\s+/g, " ").trim(), values)) as unknown as SQL;
}

function createAlerts(options: {
  statuses?: string[];
  stalled?: unknown[];
  now?: () => number;
  cooldownMs?: number;
} = {}) {
  const ingestCalls: IngestCall[] = [];
  const db = fakeDb((query) => {
    if (query.includes("FROM scheduled_function_runs")) {
      return (options.statuses ?? []).map((status) => ({ status }));
    }
    if (query.includes("FROM scheduled_jobs")) return options.stalled ?? [];
    return [];
  });
  const deps: ScheduledRunAlertsDeps = {
    db,
    ingest: async (projectRef, input) => {
      ingestCalls.push({
        projectRef,
        level: String(input.level),
        errorType: String(input.error_type),
        message: input.message,
        context: (input.context ?? {}) as Record<string, unknown>,
        tags: (input.tags ?? {}) as Record<string, string>,
      });
      return { group_id: "g", event_id: "e", fingerprint: "f", status: "open", is_new: true, is_regression: false, event_count: 1 };
    },
    now: () => new Date(options.now ? options.now() : 1_700_000_000_000),
    cooldownMs: options.cooldownMs ?? 60_000,
  };
  return { service: new ScheduledRunAlertsService(deps), ingestCalls };
}

const deadLetter: DeadLetterReport = {
  runId: "run-1",
  projectRef: "tenant-a",
  scheduleId: "sched-1",
  scheduleName: "nightly-report",
  errorClass: "function_error",
  error: "function returned 500",
  httpStatus: 500,
  attempt: 3,
};

describe("scheduled run alerting", () => {
  test("counts only trailing dead letters as the streak", async () => {
    const { service } = createAlerts({ statuses: ["dead_lettered", "dead_lettered", "succeeded", "dead_lettered"] });
    expect(await service.consecutiveDeadLetters({ projectRef: "tenant-a", scheduleId: "sched-1" })).toBe(2);

    const recovered = createAlerts({ statuses: ["succeeded", "dead_lettered", "dead_lettered"] });
    expect(await recovered.service.consecutiveDeadLetters({ projectRef: "tenant-a", scheduleId: "sched-1" })).toBe(0);
  });

  test("reports a dead letter with the streak and classification", async () => {
    const { service, ingestCalls } = createAlerts({ statuses: ["dead_lettered", "dead_lettered"] });

    expect(await service.recordDeadLetter(deadLetter)).toBe(true);
    expect(ingestCalls).toHaveLength(1);
    const call = ingestCalls[0]!;
    expect(call.projectRef).toBe("tenant-a");
    expect(call.level).toBe("error");
    expect(call.errorType).toBe("ScheduledFunctionFailure");
    expect(call.message).toContain("nightly-report");
    expect(call.message).toContain("function_error");
    expect(call.context["consecutive_failures"]).toBe(2);
    expect(call.context["http_status"]).toBe(500);
    expect(call.tags).toEqual({ schedule_id: "sched-1", error_class: "function_error" });
  });

  test("a project-caused failure is recorded at warning level", async () => {
    const { service, ingestCalls } = createAlerts({ statuses: ["dead_lettered"] });

    await service.recordDeadLetter({ ...deadLetter, errorClass: "function_not_found", httpStatus: 404 });
    expect(ingestCalls[0]?.level).toBe("warning");
  });

  test("throttles one schedule to one report per cooldown and re-reports a new class", async () => {
    let now = 1_700_000_000_000;
    const { service, ingestCalls } = createAlerts({ statuses: ["dead_lettered"], now: () => now, cooldownMs: 60_000 });

    expect(await service.recordDeadLetter(deadLetter)).toBe(true);
    expect(await service.recordDeadLetter(deadLetter)).toBe(false);
    expect(ingestCalls).toHaveLength(1);

    now += 61_000;
    expect(await service.recordDeadLetter(deadLetter)).toBe(true);
    expect(ingestCalls).toHaveLength(2);

    expect(await service.recordDeadLetter({ ...deadLetter, errorClass: "target_timeout" })).toBe(true);
    expect(ingestCalls).toHaveLength(3);
  });

  test("a failed ingest releases the throttle instead of suppressing the next alert", async () => {
    const db = fakeDb((query) => (query.includes("FROM scheduled_function_runs") ? [{ status: "dead_lettered" }] : []));
    let attempts = 0;
    const service = new ScheduledRunAlertsService({
      db,
      now: () => new Date(1_700_000_000_000),
      cooldownMs: 60_000,
      ingest: async () => {
        attempts += 1;
        throw new Error("error tracking unavailable");
      },
    });

    expect(await service.recordDeadLetter(deadLetter)).toBe(false);
    expect(await service.recordDeadLetter(deadLetter)).toBe(false);
    expect(attempts).toBe(2);
  });

  test("reports stalled cron schedules once per cooldown", async () => {
    const stalled = [{
      project_ref: "tenant-a",
      schedule_id: "sched-1",
      schedule_name: "nightly-report",
      next_run_at: "2026-12-11T00:00:00.000Z",
      misfire_grace_seconds: 300,
    }];
    const { service, ingestCalls } = createAlerts({ stalled });

    expect(await service.sweepStalledSchedules(new Date("2026-12-11T06:00:00.000Z"))).toBe(1);
    expect(ingestCalls[0]?.errorType).toBe("ScheduledFunctionStalled");
    expect(ingestCalls[0]?.level).toBe("error");
    expect(ingestCalls[0]?.context["next_run_at"]).toBe("2026-12-11T00:00:00.000Z");

    expect(await service.sweepStalledSchedules(new Date("2026-12-11T06:00:30.000Z"))).toBe(0);
    expect(ingestCalls).toHaveLength(1);
  });

  test("the projection is not queried on every scheduler tick", async () => {
    let queries = 0;
    const service = new ScheduledRunAlertsService({
      db: (async () => {
        queries += 1;
        return [];
      }) as unknown as SQL,
      ingest: async () => ({}),
      now: () => new Date("2026-12-11T06:00:00.000Z"),
      sweepIntervalMs: 60_000,
    });

    await service.sweepStalledSchedules(new Date("2026-12-11T06:00:00.000Z"));
    await service.sweepStalledSchedules(new Date("2026-12-11T06:00:10.000Z"));
    expect(queries).toBe(1);

    await service.sweepStalledSchedules(new Date("2026-12-11T06:01:05.000Z"));
    expect(queries).toBe(2);
  });

  test("a stalled schedule lookup failure never throws into the scheduler tick", async () => {
    const service = new ScheduledRunAlertsService({
      db: fakeDb(() => { throw new Error("db down"); }),
      ingest: async () => ({}),
      now: () => new Date(1_700_000_000_000),
    });
    expect(await service.sweepStalledSchedules()).toBe(0);
  });

  test("the run ledger write and the worker sweep stay wired to the reporter", () => {
    const runService = readFileSync(`${import.meta.dir}/../../src/services/scheduled-function-run.service.ts`, "utf8");
    expect(runService).toContain("error_class = ${errorClass}");
    expect(runService).toContain("await reportScheduledRunDeadLetter({");
    expect(runService).toContain("error_class = NULL");

    const worker = readFileSync(`${import.meta.dir}/../../src/workers/scheduled-function.worker.ts`, "utf8");
    expect(worker).toContain("await scheduledRunAlertsService.sweepStalledSchedules(now);");
  });
});