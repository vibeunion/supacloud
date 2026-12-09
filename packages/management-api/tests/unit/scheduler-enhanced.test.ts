import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import {
  isValidScheduleTimezone,
  listScheduledRunsBetween,
  nextScheduledFunctionRunAt,
  scheduledFunctionCronMatches,
  zonedDateParts,
} from "../../src/utils/scheduled-function-cron";
import { resolveMisfireOccurrences } from "../../src/utils/scheduled-function-config";
import { reclaimExpiredScheduledFunctionRuns } from "../../src/services/scheduled-function-run.service";
import { scheduledFunctionService } from "../../src/services/scheduled-function.service";

describe("Enhanced Scheduler: IANA Timezone, Misfire, One-Shot Delayed, Lease Recovery", () => {
  test("evaluates cron expressions in explicit IANA timezones instead of host local TZ", () => {
    expect(isValidScheduleTimezone("Asia/Shanghai")).toBe(true);
    expect(isValidScheduleTimezone("America/New_York")).toBe(true);
    expect(isValidScheduleTimezone("Mars/Olympus_Mons")).toBe(false);

    // 2026-06-15T01:30:00Z is 09:30 in Asia/Shanghai (UTC+8)
    const utcMoment = new Date("2026-06-15T01:30:00Z");
    const shanghaiParts = zonedDateParts(utcMoment, "Asia/Shanghai");
    expect(shanghaiParts).toMatchObject({ hour: 9, minute: 30, dayOfMonth: 15, month: 6 });

    expect(scheduledFunctionCronMatches("30 9 * * *", utcMoment, "Asia/Shanghai")).toBe(true);
    expect(scheduledFunctionCronMatches("30 9 * * *", utcMoment, "UTC")).toBe(false);

    // Next 09:30 Asia/Shanghai after 2026-06-15T01:00:00Z is 2026-06-15T01:30:00Z
    const nextRun = nextScheduledFunctionRunAt("30 9 * * *", new Date("2026-06-15T01:00:00Z"), "Asia/Shanghai");
    expect(nextRun?.toISOString()).toBe("2026-06-15T01:30:00.000Z");

    const rangeRuns = listScheduledRunsBetween(
      "*/15 * * * *",
      new Date("2026-06-15T00:00:00Z"),
      new Date("2026-06-15T01:00:00Z"),
      "UTC",
      10,
    );
    expect(rangeRuns.map((d) => d.toISOString())).toEqual([
      "2026-06-15T00:00:00.000Z",
      "2026-06-15T00:15:00.000Z",
      "2026-06-15T00:30:00.000Z",
      "2026-06-15T00:45:00.000Z",
      "2026-06-15T01:00:00.000Z",
    ]);
  });

  test("resolves misfire policies: within grace, skip, fire_once, and bounded catch_up", () => {
    const scheduledFor = new Date("2026-06-15T10:00:00Z");

    const withinGrace = resolveMisfireOccurrences({
      scheduledFor,
      now: new Date("2026-06-15T10:02:00Z"),
      cron: "*/5 * * * *",
      timezone: "UTC",
      misfirePolicy: "skip",
      graceSeconds: 300,
      maxCatchUp: 5,
    });
    expect(withinGrace.enqueue.map((d) => d.toISOString())).toEqual(["2026-06-15T10:00:00.000Z"]);
    expect(withinGrace.skip).toEqual([]);

    const skipped = resolveMisfireOccurrences({
      scheduledFor,
      now: new Date("2026-06-15T10:20:00Z"),
      cron: "*/5 * * * *",
      timezone: "UTC",
      misfirePolicy: "skip",
      graceSeconds: 300,
      maxCatchUp: 5,
    });
    expect(skipped.enqueue).toEqual([]);
    expect(skipped.skip.map((d) => d.toISOString())).toEqual(["2026-06-15T10:00:00.000Z"]);

    const catchUp = resolveMisfireOccurrences({
      scheduledFor,
      now: new Date("2026-06-15T10:25:00Z"),
      cron: "*/5 * * * *",
      timezone: "UTC",
      misfirePolicy: "catch_up",
      graceSeconds: 300,
      maxCatchUp: 3,
    });
    expect(catchUp.enqueue.map((d) => d.toISOString())).toEqual([
      "2026-06-15T10:00:00.000Z",
      "2026-06-15T10:05:00.000Z",
      "2026-06-15T10:10:00.000Z",
    ]);
  });

  test("creates idempotent one-shot delayed jobs and deduplicates by idempotencyKey", async () => {
    const jobs: Array<Record<string, unknown>> = [];
    const db = Object.assign(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const query = strings.join("?").replaceAll(/\s+/g, " ").trim();
        if (query.startsWith("SELECT ref FROM projects")) {
          return [{ ref: values[0] }];
        }
        if (query.includes("FROM scheduled_jobs") && query.includes("idempotency_key =")) {
          return jobs.filter((j) => j.project_ref === values[0] && j.idempotency_key === values[1]).slice(0, 1);
        }
        if (query.startsWith("SELECT COUNT(*)")) {
          return [{ cnt: jobs.length }];
        }
        if (query.startsWith("INSERT INTO scheduled_jobs")) {
          const row = {
            project_ref: values[0],
            schedule_id: values[1],
            schedule_name: values[2],
            kind: "once",
            timezone: values[3],
            idempotency_key: values[4],
            slug: values[5],
            method: values[6],
            enabled: true,
            run_at: values[9],
            next_run_at: values[10],
            completed_at: null,
            updated_at: new Date().toISOString(),
          };
          jobs.push(row);
          return [row];
        }
        return [];
      },
      {
        begin: async (fn: (tx: SQL) => Promise<unknown>) => fn(db as unknown as SQL),
      },
    ) as unknown as SQL;

    const runAt = new Date("2026-12-08T23:30:00.000Z");
    const first = await scheduledFunctionService.createDelayedJob({
      ref: "proj_a",
      slug: "close-order",
      runAt,
      idempotencyKey: "order:1001:auto-close",
      body: { orderId: "1001" },
    }, db);
    expect(first.kind).toBe("created");
    expect(first.job?.idempotency_key).toBe("order:1001:auto-close");

    const dup = await scheduledFunctionService.createDelayedJob({
      ref: "proj_a",
      slug: "close-order",
      runAt,
      idempotencyKey: "order:1001:auto-close",
      body: { orderId: "1001" },
    }, db);
    expect(dup.kind).toBe("deduplicated");
    expect(dup.job?.schedule_id).toBe(first.job?.schedule_id);
  });

  test("reclaims expired running leases for multi-instance crash recovery", async () => {
    const reclaimedSql = (async (strings: TemplateStringsArray) => {
      const q = strings.join("?");
      expect(q).toContain("UPDATE scheduled_function_runs");
      expect(q).toContain("lease_until <=");
      return [{ id: "run-1" }, { id: "run-2" }];
    }) as unknown as SQL;

    const count = await reclaimExpiredScheduledFunctionRuns(new Date(), reclaimedSql);
    expect(count).toBe(2);
  });
});
