/**
 * Projection of enabled scheduled functions for the platform scheduler.
 *
 * `projects.config.scheduled_functions` remains authoritative. This table is a
 * derived index containing only the fields needed to find due schedules, so the
 * worker can use `next_run_at` instead of scanning every project's JSON config
 * on each minute tick. Project and schedule mutations update it transactionally.
 */
import type { SQL } from "bun";
import { sql } from "../db";
import { logger } from "../utils/logger";
import {
  normalizeMaxCatchUp,
  normalizeMisfireGraceSeconds,
  normalizeMisfirePolicy,
  normalizeScheduleTimezone,
  scheduledFunctionsFromProjectConfig,
  type ScheduledFunctionConfig,
  type ScheduledFunctionMethod,
  type ScheduledMisfirePolicy,
} from "../utils/scheduled-function-config";
import { nextScheduledFunctionRunAt } from "../utils/scheduled-function-cron";

const MAX_DUE_JOBS_PER_TICK = 200;
const DEFAULT_CLAIM_LEASE_SECONDS = 60;

export interface DueScheduledJob {
  projectRef: string;
  scheduleId: string;
  scheduleName: string;
  kind: "cron" | "once";
  cron: string;
  timezone: string;
  misfirePolicy: ScheduledMisfirePolicy;
  misfireGraceSeconds: number;
  maxCatchUp: number;
  slug: string | null;
  method: ScheduledFunctionMethod | null;
  body: Record<string, unknown> | null;
  headers: Record<string, string> | null;
  nextRunAt: Date;
}

async function replaceProjectScheduledJobs(
  transaction: SQL,
  ref: string,
  schedules: readonly ScheduledFunctionConfig[],
): Promise<void> {
  const enabled = schedules.filter((schedule) => schedule.enabled);
  const keep = new Set(enabled.map((schedule) => schedule.id));
  const existing = await transaction`
    SELECT schedule_id FROM scheduled_jobs
    WHERE project_ref = ${ref} AND COALESCE(kind, 'cron') = 'cron'
  ` as Array<{ schedule_id: string }>;
  for (const row of existing) {
    if (!keep.has(row.schedule_id)) {
      await transaction`
        DELETE FROM scheduled_jobs
        WHERE project_ref = ${ref} AND schedule_id = ${row.schedule_id} AND COALESCE(kind, 'cron') = 'cron'
      `;
    }
  }

  const now = new Date();
  for (const schedule of enabled) {
    const timezone = normalizeScheduleTimezone(schedule.timezone);
    const misfirePolicy = normalizeMisfirePolicy(schedule.misfire_policy);
    const graceSeconds = normalizeMisfireGraceSeconds(schedule.misfire_grace_seconds);
    const maxCatchUp = normalizeMaxCatchUp(schedule.max_catch_up);
    const nextRunAt = nextScheduledFunctionRunAt(schedule.cron, now, timezone);
    if (nextRunAt === null) continue;
    await transaction`
      INSERT INTO scheduled_jobs (
        project_ref, schedule_id, schedule_name, kind, cron, timezone,
        misfire_policy, misfire_grace_seconds, max_catch_up,
        slug, method, body, headers,
        enabled, next_run_at, updated_at
      ) VALUES (
        ${ref}, ${schedule.id}, ${schedule.name}, 'cron', ${schedule.cron}, ${timezone},
        ${misfirePolicy}, ${graceSeconds}, ${maxCatchUp},
        ${schedule.slug}, ${schedule.method},
        ${schedule.body ? JSON.stringify(schedule.body) : null},
        ${schedule.headers ? JSON.stringify(schedule.headers) : null}::text::jsonb,
        TRUE, ${nextRunAt}, NOW()
      )
      ON CONFLICT (project_ref, schedule_id) DO UPDATE
      SET schedule_name = EXCLUDED.schedule_name,
          kind = 'cron',
          cron = EXCLUDED.cron,
          timezone = EXCLUDED.timezone,
          misfire_policy = EXCLUDED.misfire_policy,
          misfire_grace_seconds = EXCLUDED.misfire_grace_seconds,
          max_catch_up = EXCLUDED.max_catch_up,
          slug = EXCLUDED.slug,
          method = EXCLUDED.method,
          body = EXCLUDED.body,
          headers = EXCLUDED.headers,
          enabled = EXCLUDED.enabled,
          -- Recompute occurrence if either cron or timezone changed.
          next_run_at = CASE
            WHEN scheduled_jobs.cron = EXCLUDED.cron
             AND COALESCE(scheduled_jobs.timezone, 'UTC') = EXCLUDED.timezone
            THEN scheduled_jobs.next_run_at
            ELSE EXCLUDED.next_run_at
          END,
          updated_at = NOW()
    `;
  }
}

/** Maintain the projection in the same transaction as the JSON config write. */
export async function syncProjectScheduledJobs(
  transaction: SQL,
  ref: string,
  schedules: readonly ScheduledFunctionConfig[],
): Promise<void> {
  await replaceProjectScheduledJobs(transaction, ref, schedules);
}

/**
 * One-time startup backfill for rows created before the projection existed.
 * It still reads all project configs, but only at process start, not every tick.
 */
export async function backfillScheduledJobs(): Promise<{ ok: boolean; projects: number }> {
  try {
    return await sql.begin(async (transaction) => {
      const rows = await transaction`
        SELECT ref, config FROM projects
        WHERE deleted_at IS NULL
          AND jsonb_typeof(config -> 'scheduled_functions') = 'array'
      ` as Array<{ ref: string; config: unknown }>;
      for (const row of rows) {
        await replaceProjectScheduledJobs(
          transaction,
          row.ref,
          scheduledFunctionsFromProjectConfig(row.config),
        );
      }
      return { ok: true, projects: rows.length };
    });
  } catch (error) {
    logger.warn("[scheduled-functions] projection backfill failed; worker will use full scan fallback", {
      error: error instanceof Error ? error.message : String(error),
    });
    return { ok: false, projects: 0 };
  }
}

function mapDueRow(row: Record<string, unknown>): DueScheduledJob {
  let parsedBody: Record<string, unknown> | null = null;
  if (typeof row.body === "string" && row.body.trim()) {
    try {
      const obj = JSON.parse(row.body) as unknown;
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        parsedBody = obj as Record<string, unknown>;
      }
    } catch {
      parsedBody = null;
    }
  }
  const rawHeaders = row.headers;
  const parsedHeaders = rawHeaders && typeof rawHeaders === "object" && !Array.isArray(rawHeaders)
    ? (rawHeaders as Record<string, string>)
    : null;

  return {
    projectRef: String(row.project_ref),
    scheduleId: String(row.schedule_id),
    scheduleName: String(row.schedule_name),
    kind: row.kind === "once" ? "once" : "cron",
    cron: String(row.cron),
    timezone: normalizeScheduleTimezone(row.timezone),
    misfirePolicy: normalizeMisfirePolicy(row.misfire_policy),
    misfireGraceSeconds: normalizeMisfireGraceSeconds(row.misfire_grace_seconds),
    maxCatchUp: normalizeMaxCatchUp(row.max_catch_up),
    slug: typeof row.slug === "string" ? row.slug : null,
    method: row.method === "GET" || row.method === "POST" ? row.method : null,
    body: parsedBody,
    headers: parsedHeaders,
    nextRunAt: new Date(String(row.next_run_at)),
  };
}

export async function listDueScheduledJobs(now: Date): Promise<DueScheduledJob[]> {
  const rows = await sql`
    SELECT project_ref, schedule_id, schedule_name, kind, cron, timezone,
           misfire_policy, misfire_grace_seconds, max_catch_up,
           slug, method, body, headers, next_run_at
    FROM scheduled_jobs
    WHERE enabled AND next_run_at <= ${now}
    ORDER BY next_run_at ASC
    LIMIT ${MAX_DUE_JOBS_PER_TICK}
  ` as Array<Record<string, unknown>>;
  return rows.map(mapDueRow);
}

/**
 * Multi-instance safe claim using FOR UPDATE SKIP LOCKED + short lease.
 * Prevents multiple Management API replicas from evaluating/advancing the same due rows simultaneously.
 */
export async function claimDueScheduledJobs(
  now: Date,
  workerId: string,
  limit = MAX_DUE_JOBS_PER_TICK,
  leaseSeconds = DEFAULT_CLAIM_LEASE_SECONDS,
): Promise<DueScheduledJob[]> {
  return sql.begin(async (transaction) => {
    const candidates = await transaction`
      SELECT project_ref, schedule_id
      FROM scheduled_jobs
      WHERE enabled
        AND next_run_at <= ${now}
        AND (claim_lease_until IS NULL OR claim_lease_until <= ${now})
      ORDER BY next_run_at ASC
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    ` as Array<{ project_ref: string; schedule_id: string }>;
    if (candidates.length === 0) return [];

    const claimed: DueScheduledJob[] = [];
    const leaseUntil = new Date(now.getTime() + leaseSeconds * 1_000);
    for (const candidate of candidates) {
      const [row] = await transaction`
        UPDATE scheduled_jobs
        SET claim_lease_until = ${leaseUntil},
            claimed_by = ${workerId},
            updated_at = NOW()
        WHERE project_ref = ${candidate.project_ref}
          AND schedule_id = ${candidate.schedule_id}
          AND enabled
        RETURNING project_ref, schedule_id, schedule_name, kind, cron, timezone,
                  misfire_policy, misfire_grace_seconds, max_catch_up,
                  slug, method, body, headers, next_run_at
      ` as Array<Record<string, unknown>>;
      if (row) claimed.push(mapDueRow(row));
    }
    return claimed;
  });
}

export async function removeScheduledJob(job: DueScheduledJob): Promise<void> {
  await sql`
    DELETE FROM scheduled_jobs
    WHERE project_ref = ${job.projectRef}
      AND schedule_id = ${job.scheduleId}
  `;
}

export async function advanceScheduledJob(
  job: DueScheduledJob,
  nextRunAt: Date,
): Promise<boolean> {
  const rows = await sql`
    UPDATE scheduled_jobs
    SET next_run_at = ${nextRunAt},
        claim_lease_until = NULL,
        claimed_by = NULL,
        updated_at = NOW()
    WHERE project_ref = ${job.projectRef}
      AND schedule_id = ${job.scheduleId}
      AND enabled
      AND next_run_at = ${job.nextRunAt}
    RETURNING project_ref
  ` as Array<{ project_ref: string }>;
  return rows.length > 0;
}

export async function completeOneShotJob(job: DueScheduledJob): Promise<boolean> {
  const rows = await sql`
    UPDATE scheduled_jobs
    SET enabled = FALSE,
        completed_at = NOW(),
        claim_lease_until = NULL,
        claimed_by = NULL,
        updated_at = NOW()
    WHERE project_ref = ${job.projectRef}
      AND schedule_id = ${job.scheduleId}
      AND kind = 'once'
      AND enabled
    RETURNING project_ref
  ` as Array<{ project_ref: string }>;
  return rows.length > 0;
}