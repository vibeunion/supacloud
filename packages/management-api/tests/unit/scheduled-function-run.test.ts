import { expect, test } from "bun:test";
import {
  boundedScheduledRunError,
  nextScheduledRetryDelaySeconds,
  redriveScheduledFunctionRun,
  renewScheduledFunctionRunLease,
  scheduledRunMinute,
  type ClaimedScheduledRun,
} from "../../src/services/scheduled-function-run.service";

test("scheduled run identity is the UTC minute bucket", () => {
  expect(scheduledRunMinute(new Date("2026-10-01T00:00:59.999Z")).toISOString())
    .toBe("2026-10-01T00:00:00.000Z");
  expect(scheduledRunMinute(new Date("2026-10-01T00:01:00.000Z")).toISOString())
    .toBe("2026-10-01T00:01:00.000Z");
});

test("retry delays are bounded and stable", () => {
  expect([1, 2, 3, 4, 99].map(nextScheduledRetryDelaySeconds)).toEqual([60, 300, 1800, 1800, 1800]);
});

test("run errors are bounded before persistence", () => {
  const value = boundedScheduledRunError(new Error("x".repeat(5_000)));
  expect(new TextEncoder().encode(value).byteLength).toBeLessThanOrEqual(2_048);
  expect(boundedScheduledRunError("short")).toBe("short");
});

const claimedRun: ClaimedScheduledRun = {
  id: "00000000-0000-4000-8000-000000000001",
  projectRef: "proj_a",
  scheduleId: "00000000-0000-4000-8000-000000000002",
  scheduleName: "Worker",
  scheduledFor: "2026-10-01T00:00:00.000Z",
  attempt: 1,
  maxAttempts: 3,
};

function leaseDb(rows: { id: string }[], seen: unknown[][] = []) {
  return (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    seen.push([strings.join("?"), ...values]);
    return rows;
  }) as never;
}

test("a run lease covers the declared invocation budget, not the claim default", async () => {
  const seen: unknown[][] = [];
  const renewed = await renewScheduledFunctionRunLease(
    claimedRun,
    300 + 30,
    leaseDb([{ id: claimedRun.id }], seen),
  );

  expect(renewed).toBe(true);
  expect(seen[0]).toContain(330);
  expect(seen[0]).toContain(claimedRun.id);
});

test("a lease renewal that matches no running row is reported, not thrown", async () => {
  const renewed = await renewScheduledFunctionRunLease(claimedRun, 90, leaseDb([]));
  expect(renewed).toBe(false);
});

test("a lease renewal failure never breaks the invocation it protects", async () => {
  const failing = (async () => {
    throw new Error("ledger offline");
  }) as never;
  expect(await renewScheduledFunctionRunLease(claimedRun, 90, failing)).toBe(false);
});

test("a redrive only accepts a dead-lettered or skipped run of the same schedule", async () => {
  const seen: unknown[][] = [];
  const db = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    seen.push([strings.join("?"), ...values]);
    return [{ id: claimedRun.id }];
  }) as never;

  expect(await redriveScheduledFunctionRun(
    { ref: "proj_a", scheduleId: claimedRun.scheduleId, runId: claimedRun.id },
    db,
  )).toBe("redriven");
  expect(seen[0]?.[0]).toContain("dead_lettered");
  expect(seen[0]?.[0]).toContain("skipped");
  expect(seen[0]?.[0]).toContain("attempt = 0");
  expect(seen[0]).toContain(claimedRun.id);
  expect(seen[0]).toContain("proj_a");
  expect(seen[0]).toContain(claimedRun.scheduleId);
});

test("a redrive of a finished run is not found, and a ledger failure is reported separately", async () => {
  const empty = (async () => []) as never;
  expect(await redriveScheduledFunctionRun(
    { ref: "proj_a", scheduleId: claimedRun.scheduleId, runId: claimedRun.id },
    empty,
  )).toBe("not_found");

  const failing = (async () => {
    throw new Error("ledger offline");
  }) as never;
  expect(await redriveScheduledFunctionRun(
    { ref: "proj_a", scheduleId: claimedRun.scheduleId, runId: claimedRun.id },
    failing,
  )).toBe("unavailable");
});
