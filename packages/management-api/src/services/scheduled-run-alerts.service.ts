import type { SQL } from "bun";
import { sql } from "../db";
import { errorTrackingService } from "./error-tracking.service";
import {
  classifyScheduledRunError,
  scheduledRunAlertLevel,
  type ScheduledRunErrorClass,
} from "../utils/scheduled-run-error";
import { logger } from "../utils/logger";

/**
 * Consecutive occurrences (not attempts) that must be dead-lettered before a
 * failing schedule is reported as a streak. One fully failed occurrence already
 * retried `max_attempts` times.
 */
const STREAK_WINDOW = 5;

/**
 * A healthy schedule keeps `next_run_at` in the future: the worker advances it
 * as each occurrence fires. A row far in the past means the projection stopped
 * advancing for that schedule even though the process is alive.
 */
const STALL_GRACE_SECONDS = 900;
const STALL_LIMIT = 25;

/** Dead-letter and stall reports share one in-process throttle per schedule. */
const DEFAULT_COOLDOWN_MS = 15 * 60 * 1_000;
/** The scheduler ticks every few seconds; the projection query does not need to. */
const DEFAULT_SWEEP_INTERVAL_MS = 60 * 1_000;

export interface DeadLetterReport {
  runId: string;
  projectRef: string;
  scheduleId: string;
  scheduleName: string;
  errorClass: ScheduledRunErrorClass;
  error: string | null;
  httpStatus: number | null;
  attempt: number;
}

export interface StalledSchedule {
  projectRef: string;
  scheduleId: string;
  scheduleName: string;
  nextRunAt: string | Date;
  misfireGraceSeconds: number;
}

type Ingest = (
  projectRef: string,
  input: Parameters<typeof errorTrackingService.ingest>[1],
) => Promise<unknown>;

export interface ScheduledRunAlertsDeps {
  db?: SQL;
  ingest?: Ingest;
  now?: () => Date;
  cooldownMs?: number;
  sweepIntervalMs?: number;
}

/**
 * Turns scheduled-run failures into the platform's existing error-group and
 * alert surface. It deliberately owns no ledger and no notification pipeline:
 * `scheduled_function_runs` stays the source of truth and
 * `ErrorTrackingService` keeps dedupe, grouping and the per-project cooldown.
 */
export class ScheduledRunAlertsService {
  private readonly db: SQL;
  private readonly ingest: Ingest;
  private readonly now: () => Date;
  private readonly cooldownMs: number;
  private readonly sweepIntervalMs: number;
  private readonly reportedAt = new Map<string, number>();
  private lastSweepAt = 0;

  constructor(deps: ScheduledRunAlertsDeps = {}) {
    this.db = deps.db ?? sql;
    this.ingest = deps.ingest ?? ((projectRef, input) => errorTrackingService.ingest(projectRef, input));
    this.now = deps.now ?? (() => new Date());
    this.cooldownMs = deps.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.sweepIntervalMs = deps.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
  }

  /** Trailing dead-lettered occurrences for one schedule, newest first. */
  async consecutiveDeadLetters(
    input: { projectRef: string; scheduleId: string },
    db: SQL = this.db,
  ): Promise<number> {
    try {
      const rows = await db`
        SELECT status
        FROM scheduled_function_runs
        WHERE project_ref = ${input.projectRef}
          AND schedule_id = ${input.scheduleId}
          AND status IN ('succeeded', 'dead_lettered', 'retry_scheduled')
        ORDER BY scheduled_for DESC
        LIMIT ${STREAK_WINDOW}
      ` as Array<{ status: string }>;
      let streak = 0;
      for (const row of rows) {
        if (row.status !== "dead_lettered") break;
        streak += 1;
      }
      return streak;
    } catch (error) {
      logger.warn("[scheduled-functions] consecutive failure lookup failed", {
        ref: input.projectRef,
        scheduleId: input.scheduleId,
        error: error instanceof Error ? error.message : String(error),
      });
      return 0;
    }
  }

  /**
   * Report one dead-lettered occurrence. The run's `error_class` decides the
   * level, so a project's own 404 never pages an operator while still landing in
   * the error group. Returns whether a report was sent.
   */
  async recordDeadLetter(report: DeadLetterReport): Promise<boolean> {
    const streak = await this.consecutiveDeadLetters(report);
    const level = scheduledRunAlertLevel(report.errorClass);
    const throttleKey = `${report.projectRef}:${report.scheduleId}:${report.errorClass}`;
    if (!this.reserveReport(throttleKey)) return false;
    try {
      await this.ingest(report.projectRef, {
        source: "management_api",
        service: "scheduled-functions",
        level,
        error_type: "ScheduledFunctionFailure",
        message: `Scheduled function "${report.scheduleName}" is dead-lettered (${report.errorClass})`,
        context: {
          run_id: report.runId,
          schedule_id: report.scheduleId,
          schedule_name: report.scheduleName,
          error_class: report.errorClass,
          consecutive_failures: streak,
          attempt: report.attempt,
          http_status: report.httpStatus,
          error: report.error,
        },
        tags: {
          schedule_id: report.scheduleId,
          error_class: report.errorClass,
        },
      });
      return true;
    } catch (error) {
      this.reportedAt.delete(throttleKey);
      logger.warn("[scheduled-functions] dead-letter report failed", {
        ref: report.projectRef,
        runId: report.runId,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  /** Cron schedules whose projected occurrence stopped advancing. */
  async findStalledSchedules(now: Date = this.now(), db: SQL = this.db): Promise<StalledSchedule[]> {
    const rows = await db`
      SELECT job.project_ref, job.schedule_id, job.schedule_name, job.next_run_at, job.misfire_grace_seconds
      FROM scheduled_jobs AS job
      JOIN projects AS project
        ON project.ref = job.project_ref
       AND project.deleted_at IS NULL
      WHERE job.enabled
        AND COALESCE(job.kind, 'cron') = 'cron'
        AND job.next_run_at
          < ${now}::timestamptz - make_interval(secs => COALESCE(job.misfire_grace_seconds, 300) + ${STALL_GRACE_SECONDS})
      ORDER BY job.next_run_at ASC
      LIMIT ${STALL_LIMIT}
    ` as Array<{
      project_ref: string;
      schedule_id: string;
      schedule_name: string;
      next_run_at: string | Date;
      misfire_grace_seconds: number | null;
    }>;
    return rows.map((row) => ({
      projectRef: row.project_ref,
      scheduleId: row.schedule_id,
      scheduleName: row.schedule_name,
      nextRunAt: row.next_run_at,
      misfireGraceSeconds: Number(row.misfire_grace_seconds ?? 300),
    }));
  }

  /**
   * Report stalled schedules once per cooldown. Without this check a schedule
   * that silently stops firing never produces a run, so no dead letter — and no
   * alert — would ever exist.
   */
  async sweepStalledSchedules(now: Date = this.now(), db: SQL = this.db): Promise<number> {
    if (now.getTime() - this.lastSweepAt < this.sweepIntervalMs) return 0;
    this.lastSweepAt = now.getTime();
    let stalled: StalledSchedule[];
    try {
      stalled = await this.findStalledSchedules(now, db);
    } catch (error) {
      logger.warn("[scheduled-functions] stalled schedule lookup failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return 0;
    }
    let reported = 0;
    for (const schedule of stalled) {
      const throttleKey = `${schedule.projectRef}:${schedule.scheduleId}:stalled`;
      if (!this.reserveReport(throttleKey)) continue;
      const nextRunAt = new Date(schedule.nextRunAt).toISOString();
      try {
        await this.ingest(schedule.projectRef, {
          source: "management_api",
          service: "scheduled-functions",
          level: "error",
          error_type: "ScheduledFunctionStalled",
          message: `Scheduled function "${schedule.scheduleName}" stopped advancing (next run was due ${nextRunAt})`,
          context: {
            schedule_id: schedule.scheduleId,
            schedule_name: schedule.scheduleName,
            next_run_at: nextRunAt,
            misfire_grace_seconds: schedule.misfireGraceSeconds,
            stall_grace_seconds: STALL_GRACE_SECONDS,
          },
          tags: { schedule_id: schedule.scheduleId, error_class: "stalled" },
        });
        reported += 1;
      } catch (error) {
        this.reportedAt.delete(throttleKey);
        logger.warn("[scheduled-functions] stalled schedule report failed", {
          ref: schedule.projectRef,
          scheduleId: schedule.scheduleId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return reported;
  }

  private reserveReport(key: string): boolean {
    const now = this.now().getTime();
    for (const [candidate, at] of this.reportedAt) {
      if (now - at >= this.cooldownMs) this.reportedAt.delete(candidate);
    }
    const previous = this.reportedAt.get(key);
    if (previous !== undefined && now - previous < this.cooldownMs) return false;
    this.reportedAt.set(key, now);
    return true;
  }
}

export const scheduledRunAlertsService = new ScheduledRunAlertsService();

/** Classify and report a dead-lettered run; never throws into the run path. */
export async function reportScheduledRunDeadLetter(input: {
  runId: string;
  projectRef: string;
  scheduleId: string;
  scheduleName: string;
  attempt: number;
  httpStatus: number | null;
  error: string | null;
  service?: ScheduledRunAlertsService;
}): Promise<void> {
  const errorClass = classifyScheduledRunError({ httpStatus: input.httpStatus, error: input.error });
  try {
    await (input.service ?? scheduledRunAlertsService).recordDeadLetter({
      runId: input.runId,
      projectRef: input.projectRef,
      scheduleId: input.scheduleId,
      scheduleName: input.scheduleName,
      errorClass,
      error: input.error,
      httpStatus: input.httpStatus,
      attempt: input.attempt,
    });
  } catch (error) {
    logger.warn("[scheduled-functions] dead-letter reporting failed", {
      runId: input.runId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}