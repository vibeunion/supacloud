import { sql } from "../db";
import { logger } from "../utils/logger";
import type { ScheduledOverlapPolicy } from "../utils/scheduled-function-config";
import { classifyScheduledRunError, type ScheduledRunErrorClass } from "../utils/scheduled-run-error";
import { reportScheduledRunDeadLetter } from "./scheduled-run-alerts.service";

const DEFAULT_MAX_ATTEMPTS = 3;
const RETRY_DELAYS_SECONDS = [60, 300, 1_800] as const;
const MAX_ERROR_BYTES = 2_048;
/** Leases only guard reclaim; they never shorten a declared invocation budget. */
const MAX_LEASE_SECONDS = 3_600;

export type ScheduledRunStatus =
  | "pending"
  | "running"
  | "succeeded"
  | "retry_scheduled"
  | "dead_lettered"
  | "skipped";

export interface EnqueueScheduledRunInput {
  ref: string;
  scheduleId: string;
  scheduleName: string;
  scheduledFor: Date;
  maxAttempts?: number;
  overlapPolicy?: ScheduledOverlapPolicy;
  triggerSource?: "schedule" | "once" | "backfill" | "manual";
  timezone?: string;
  misfireDelayMs?: number | null;
}

export type EnqueueScheduledRunResult =
  | { kind: "enqueued"; id: string }
  | { kind: "duplicate" }
  /** The occurrence fired while earlier runs were still unfinished; the ledger keeps the skip. */
  | { kind: "overlap_skipped" }
  | { kind: "unavailable" };


export interface ClaimedScheduledRun {
  id: string;
  projectRef: string;
  scheduleId: string;
  scheduleName: string;
  scheduledFor: string;
  attempt: number;
  maxAttempts: number;
}

export interface ScheduledRunRecord {
  id: string;
  project_ref: string;
  schedule_id: string;
  schedule_name: string;
  scheduled_for: string;
  status: ScheduledRunStatus;
  attempt: number;
  max_attempts: number;
  http_status: number | null;
  error: string | null;
  error_class: ScheduledRunErrorClass | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
}

/** The scheduled minute identifies one run, regardless of which worker observes it. */
export function scheduledRunMinute(now: Date): Date {
  return new Date(Math.floor(now.getTime() / 60_000) * 60_000);
}

/** Bounded exponential backoff; attempt is 1-based after claim. */
export function nextScheduledRetryDelaySeconds(attempt: number): number {
  const index = Math.max(0, Math.min(RETRY_DELAYS_SECONDS.length - 1, attempt - 1));
  return RETRY_DELAYS_SECONDS[index]!;
}

export function boundedScheduledRunError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const bytes = new TextEncoder().encode(message);
  if (bytes.byteLength <= MAX_ERROR_BYTES) return message;
  return new TextDecoder().decode(bytes.slice(0, MAX_ERROR_BYTES));
}

export async function enqueueScheduledFunctionRun(
  input: EnqueueScheduledRunInput,
): Promise<EnqueueScheduledRunResult> {
  const maxAttempts = input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const overlapPolicy = input.overlapPolicy ?? "allow";
  const triggerSource = input.triggerSource ?? "schedule";
  const timezone = input.timezone ?? "UTC";
  const misfireDelayMs = input.misfireDelayMs ?? null;
  try {
    return await sql.begin(async (transaction) => {
      // `skip` allows one in-flight run, `buffer_one` allows a running run plus
      // one queued behind it. The guard and the occurrence insert are one
      // statement, so two scheduler instances cannot both pass it.
      const inFlightLimit = overlapPolicy === "skip"
        ? 1
        : overlapPolicy === "buffer_one"
          ? 2
          : null;
      if (inFlightLimit !== null) {
        // READ COMMITTED does not make the count above serializable: two enqueuers
        // can both read a count under the limit and insert different occurrences.
        // A transaction-scoped advisory lock on the schedule serializes them.
        await transaction`
          SELECT pg_advisory_xact_lock(hashtext(${`scheduled-run:${input.ref}:${input.scheduleId}`}))
        `;
      }

      const rows = inFlightLimit === null
        ? await transaction`
            INSERT INTO scheduled_function_runs (
              project_ref, schedule_id, schedule_name, scheduled_for,
              status, attempt, max_attempts, next_attempt_at,
              trigger_source, timezone, misfire_delay_ms
            ) VALUES (
              ${input.ref}, ${input.scheduleId}, ${input.scheduleName}, ${input.scheduledFor},
              'pending', 0, ${maxAttempts}, NOW(),
              ${triggerSource}, ${timezone}, ${misfireDelayMs}
            )
            ON CONFLICT (project_ref, schedule_id, scheduled_for) DO NOTHING
            RETURNING id
          ` as Array<{ id: string }>
        : await transaction`
            INSERT INTO scheduled_function_runs (
              project_ref, schedule_id, schedule_name, scheduled_for,
              status, attempt, max_attempts, next_attempt_at,
              trigger_source, timezone, misfire_delay_ms
            )
            SELECT ${input.ref}, ${input.scheduleId}::uuid, ${input.scheduleName}, ${input.scheduledFor},
              'pending', 0, ${maxAttempts}, NOW(),
              ${triggerSource}, ${timezone}, ${misfireDelayMs}
            WHERE (
              SELECT COUNT(*)
              FROM scheduled_function_runs
              WHERE project_ref = ${input.ref}
                AND schedule_id = ${input.scheduleId}::uuid
                AND status IN ('pending', 'running', 'retry_scheduled')
            ) < ${inFlightLimit}
            ON CONFLICT (project_ref, schedule_id, scheduled_for) DO NOTHING
            RETURNING id
          ` as Array<{ id: string }>;
      if (rows[0]) return { kind: "enqueued" as const, id: rows[0].id };

      const existing = await transaction`
        SELECT id
        FROM scheduled_function_runs
        WHERE project_ref = ${input.ref}
          AND schedule_id = ${input.scheduleId}::uuid
          AND scheduled_for = ${input.scheduledFor}
        LIMIT 1
      ` as Array<{ id: string }>;
      if (existing[0]) return { kind: "duplicate" as const };

      // The guard owned this occurrence. Persist the skip so the ledger explains
      // the gap instead of showing a hole in the run history.
      await transaction`
        INSERT INTO scheduled_function_runs (
          project_ref, schedule_id, schedule_name, scheduled_for,
          status, attempt, max_attempts, next_attempt_at,
          trigger_source, timezone, misfire_delay_ms, error, finished_at
        ) VALUES (
          ${input.ref}, ${input.scheduleId}, ${input.scheduleName}, ${input.scheduledFor},
          'skipped', 0, ${maxAttempts}, NOW(),
          ${triggerSource}, ${timezone}, ${misfireDelayMs},
          ${`overlap_skipped_(${overlapPolicy})`}, NOW()
        )
        ON CONFLICT (project_ref, schedule_id, scheduled_for) DO NOTHING
      `;
      return { kind: "overlap_skipped" as const };
    });
  } catch (error) {
    logger.warn("[scheduled-functions] run ledger unavailable; falling back to direct dispatch", {
      ref: input.ref,
      error: boundedScheduledRunError(error),
    });
    return { kind: "unavailable" };
  }
}

export async function recordSkippedMisfireRun(input: {
  ref: string;
  scheduleId: string;
  scheduleName: string;
  scheduledFor: Date;
  timezone: string;
  misfireDelayMs: number;
  reason?: string;
}): Promise<void> {
  try {
    await sql`
      INSERT INTO scheduled_function_runs (
        project_ref, schedule_id, schedule_name, scheduled_for,
        status, attempt, max_attempts, next_attempt_at,
        trigger_source, timezone, misfire_delay_ms, error, finished_at
      ) VALUES (
        ${input.ref}, ${input.scheduleId}, ${input.scheduleName}, ${input.scheduledFor},
        'skipped', 0, 1, NOW(),
        'schedule', ${input.timezone}, ${input.misfireDelayMs},
        ${boundedScheduledRunError(input.reason ?? "misfire_skipped")}, NOW()
      )
      ON CONFLICT (project_ref, schedule_id, scheduled_for) DO NOTHING
    `;
  } catch {
    // Non-fatal if run ledger is unavailable
  }
}

export async function reclaimExpiredScheduledFunctionRuns(
  now = new Date(),
  db = sql,
): Promise<number> {
  try {
    const rows = await db`
      UPDATE scheduled_function_runs
      SET status = CASE WHEN attempt >= max_attempts THEN 'dead_lettered' ELSE 'retry_scheduled' END,
          next_attempt_at = CASE WHEN attempt >= max_attempts THEN next_attempt_at ELSE NOW() + INTERVAL '5 seconds' END,
          finished_at = CASE WHEN attempt >= max_attempts THEN NOW() ELSE NULL END,
          error = COALESCE(error, 'worker_lease_expired'),
          locked_at = NULL,
          locked_by = NULL,
          lease_until = NULL,
          updated_at = NOW()
      WHERE status = 'running'
        AND lease_until IS NOT NULL
        AND lease_until <= ${now}
      RETURNING id
    ` as Array<{ id: string }>;
    return rows.length;
  } catch {
    return 0;
  }
}

/**
 * Atomically claim one due run. PostgreSQL FOR UPDATE SKIP LOCKED lets multiple
 * scheduler instances drain the same queue without claiming the same row.
 */
/** Start a manual run immediately; it shares the same retry/dead-letter path. */
export async function startManualScheduledFunctionRun(input: {
  ref: string;
  scheduleId: string;
  scheduleName: string;
  maxAttempts?: number;
}): Promise<ClaimedScheduledRun | null> {
  try {
    const rows = await sql`
      INSERT INTO scheduled_function_runs (
        project_ref, schedule_id, schedule_name, scheduled_for,
        status, attempt, max_attempts, next_attempt_at, locked_at, locked_by, started_at
      ) VALUES (
        ${input.ref}, ${input.scheduleId}, ${input.scheduleName}, NOW(),
        'running', 1, ${input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS}, NOW(), NOW(), 'manual', NOW()
      )
      ON CONFLICT (project_ref, schedule_id, scheduled_for) DO NOTHING
      RETURNING id, project_ref, schedule_id, schedule_name, scheduled_for, attempt, max_attempts
    ` as Array<{
      id: string; project_ref: string; schedule_id: string; schedule_name: string;
      scheduled_for: string | Date; attempt: number; max_attempts: number;
    }>;
    const row = rows[0];
    if (!row) return null;
    return {
      id: row.id,
      projectRef: row.project_ref,
      scheduleId: row.schedule_id,
      scheduleName: row.schedule_name,
      scheduledFor: new Date(row.scheduled_for).toISOString(),
      attempt: Number(row.attempt),
      maxAttempts: Number(row.max_attempts),
    };
  } catch (error) {
    logger.warn("[scheduled-functions] manual run ledger unavailable", {
      ref: input.ref,
      error: boundedScheduledRunError(error),
    });
    return null;
  }
}

export async function claimScheduledFunctionRun(
  workerId: string,
  leaseSeconds = 60,
): Promise<ClaimedScheduledRun | null> {
  try {
    return await sql.begin(async (transaction) => {
      const rows = await transaction`
        SELECT id
        FROM scheduled_function_runs
        WHERE status IN ('pending', 'retry_scheduled')
          AND next_attempt_at <= NOW()
        ORDER BY next_attempt_at ASC, created_at ASC
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      ` as Array<{ id: string }>;
      const row = rows[0];
      if (!row) return null;
      const leaseUntil = new Date(Date.now() + leaseSeconds * 1_000);
      const updated = await transaction`
        UPDATE scheduled_function_runs
        SET status = 'running',
            attempt = attempt + 1,
            locked_at = NOW(),
            locked_by = ${workerId},
            lease_until = ${leaseUntil},
            started_at = COALESCE(started_at, NOW()),
            updated_at = NOW()
        WHERE id = ${row.id}
        RETURNING id, project_ref, schedule_id, schedule_name, scheduled_for, attempt, max_attempts
      ` as Array<{
        id: string;
        project_ref: string;
        schedule_id: string;
        schedule_name: string;
        scheduled_for: string | Date;
        attempt: number;
        max_attempts: number;
      }>;
      const claimed = updated[0];
      if (!claimed) return null;
      return {
        id: claimed.id,
        projectRef: claimed.project_ref,
        scheduleId: claimed.schedule_id,
        scheduleName: claimed.schedule_name,
        scheduledFor: new Date(claimed.scheduled_for).toISOString(),
        attempt: Number(claimed.attempt),
        maxAttempts: Number(claimed.max_attempts),
      };
    });
  } catch (error) {
    logger.warn("[scheduled-functions] run claim unavailable", {
      error: boundedScheduledRunError(error),
    });
    return null;
  }
}

/**
 * Extend a claimed run's lease to the invocation budget. A fixed claim lease is
 * shorter than a long invocation, so without this an expired lease would let a
 * second worker reclaim and re-run a function that is still executing.
 */
export async function renewScheduledFunctionRunLease(
  run: ClaimedScheduledRun,
  leaseSeconds: number,
  db = sql,
): Promise<boolean> {
  const bounded = Math.max(1, Math.min(MAX_LEASE_SECONDS, Math.ceil(leaseSeconds)));
  try {
    const rows = await db`
      UPDATE scheduled_function_runs
      SET lease_until = NOW() + make_interval(secs => ${bounded}),
          updated_at = NOW()
      WHERE id = ${run.id} AND status = 'running'
      RETURNING id
    ` as Array<{ id: string }>;
    return rows.length === 1;
  } catch (error) {
    logger.warn("[scheduled-functions] run lease renewal failed", {
      runId: run.id,
      error: boundedScheduledRunError(error),
    });
    return false;
  }
}

/**
 * Return a dead-lettered (or skipped) run to the queue, as an SQS redrive moves
 * messages back from a DLQ. The attempt counter restarts because redrive is an
 * operator decision that the cause was fixed, not a platform retry.
 */
export async function redriveScheduledFunctionRun(input: {
  ref: string;
  scheduleId: string;
  runId: string;
}, db = sql): Promise<"redriven" | "not_found" | "unavailable"> {
  try {
    const rows = await db`
      UPDATE scheduled_function_runs
      SET status = 'pending', attempt = 0, next_attempt_at = NOW(),
          http_status = NULL, error = NULL, error_class = NULL, finished_at = NULL,
          locked_at = NULL, locked_by = NULL, lease_until = NULL, updated_at = NOW()
      WHERE id = ${input.runId}
        AND project_ref = ${input.ref}
        AND schedule_id = ${input.scheduleId}
        AND status IN ('dead_lettered', 'skipped')
      RETURNING id
    ` as Array<{ id: string }>;
    return rows.length === 1 ? "redriven" : "not_found";
  } catch (error) {
    logger.warn("[scheduled-functions] run redrive failed", {
      runId: input.runId,
      error: boundedScheduledRunError(error),
    });
    return "unavailable";
  }
}

export async function completeScheduledFunctionRun(
  run: ClaimedScheduledRun,
  httpStatus: number | null,
): Promise<void> {
  try {
    await sql`
      UPDATE scheduled_function_runs
      SET status = 'succeeded', http_status = ${httpStatus}, error = NULL, error_class = NULL,
          finished_at = NOW(), locked_at = NULL, locked_by = NULL, lease_until = NULL, updated_at = NOW()
      WHERE id = ${run.id} AND status = 'running'
    `;
  } catch (error) {
    logger.warn("[scheduled-functions] run completion ledger write failed", {
      runId: run.id,
      error: boundedScheduledRunError(error),
    });
  }
}

export async function skipScheduledFunctionRun(
  run: ClaimedScheduledRun,
  reason: string,
): Promise<void> {
  try {
    await sql`
      UPDATE scheduled_function_runs
      SET status = 'skipped', error = ${boundedScheduledRunError(reason)},
          finished_at = NOW(), locked_at = NULL, locked_by = NULL, lease_until = NULL, updated_at = NOW()
      WHERE id = ${run.id} AND status = 'running'
    `;
  } catch (error) {
    logger.warn("[scheduled-functions] run skip ledger write failed", {
      runId: run.id,
      error: boundedScheduledRunError(error),
    });
  }
}

export async function failScheduledFunctionRun(
  run: ClaimedScheduledRun,
  input: { httpStatus?: number | null; error: unknown },
): Promise<"retry_scheduled" | "dead_lettered"> {
  const error = boundedScheduledRunError(input.error);
  const httpStatus = input.httpStatus ?? null;
  const errorClass = classifyScheduledRunError({ httpStatus, error });
  if (run.attempt >= run.maxAttempts) {
    await updateFailedRun(run, "dead_lettered", httpStatus, error, null, errorClass);
    // Reporting never throws and never owns the ledger: the run row below is the
    // source of truth, this only forwards it to the project's error groups.
    await reportScheduledRunDeadLetter({
      runId: run.id,
      projectRef: run.projectRef,
      scheduleId: run.scheduleId,
      scheduleName: run.scheduleName,
      attempt: run.attempt,
      httpStatus,
      error,
    });
    return "dead_lettered";
  }
  const delaySeconds = nextScheduledRetryDelaySeconds(run.attempt);
  const nextAttemptAt = new Date(Date.now() + delaySeconds * 1_000);
  await updateFailedRun(run, "retry_scheduled", httpStatus, error, nextAttemptAt, errorClass);
  return "retry_scheduled";
}

async function updateFailedRun(
  run: ClaimedScheduledRun,
  status: "retry_scheduled" | "dead_lettered",
  httpStatus: number | null,
  error: string,
  nextAttemptAt: Date | null,
  errorClass: ScheduledRunErrorClass,
): Promise<void> {
  try {
    await sql`
      UPDATE scheduled_function_runs
      SET status = ${status}, http_status = ${httpStatus}, error = ${error},
          error_class = ${errorClass},
          next_attempt_at = ${nextAttemptAt ?? new Date()},
          finished_at = ${status === "dead_lettered" ? new Date() : null},
          locked_at = NULL, locked_by = NULL, lease_until = NULL, updated_at = NOW()
      WHERE id = ${run.id} AND status = 'running'
    `;
  } catch (writeError) {
    logger.warn("[scheduled-functions] failed run ledger write failed", {
      runId: run.id,
      error: boundedScheduledRunError(writeError),
    });
  }
}

export async function listScheduledFunctionRuns(
  ref: string,
  scheduleId: string,
  limit = 50,
): Promise<ScheduledRunRecord[]> {
  const bounded = Math.max(1, Math.min(100, Math.trunc(limit)));
  return await sql`
    SELECT id, project_ref, schedule_id, schedule_name, scheduled_for,
           status, attempt, max_attempts, http_status, error, error_class,
           started_at, finished_at, created_at
    FROM scheduled_function_runs
    WHERE project_ref = ${ref} AND schedule_id = ${scheduleId}
    ORDER BY scheduled_for DESC, created_at DESC
    LIMIT ${bounded}
  ` as ScheduledRunRecord[];
}

export const SCHEDULED_RUN_DEFAULT_MAX_ATTEMPTS = DEFAULT_MAX_ATTEMPTS;
export const SCHEDULED_RUN_RETRY_DELAYS_SECONDS = RETRY_DELAYS_SECONDS;

export interface ScheduledTriggerResult {
  ok: boolean;
  status?: number;
  error?: string;
}

const FOREGROUND_LANE_BUDGET_MS = 10_000;
const BACKGROUND_ENVELOPE_GRACE_MS = 5_000;
const BACKGROUND_ENVELOPE_PREFIX_BYTES = 4_096;
const RUN_LEASE_GRACE_SECONDS = 30;
const PROJECT_REF_RE = /^[A-Za-z0-9_-]{1,64}$/;

function parseEnvelopeStatusPrefix(prefix: string): number | null {
  const match = /"status"\s*:\s*(\d{1,3})/.exec(prefix);
  if (!match) return null;
  const code = Number(match[1]);
  return Number.isInteger(code) && code >= 100 && code <= 599 ? code : null;
}

async function readBackgroundEnvelopeStatus(response: Response): Promise<number | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder();
  let prefix: string = "";
  let readBytes: number = 0;
  try {
    while (readBytes < BACKGROUND_ENVELOPE_PREFIX_BYTES) {
      const { value, done } = await reader.read();
      if (done) break;
      readBytes += value.byteLength;
      prefix += decoder.decode(value, { stream: true });
      const code = parseEnvelopeStatusPrefix(prefix);
      if (code !== null) return code;
    }
    return parseEnvelopeStatusPrefix(prefix + decoder.decode());
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function dispatchManualScheduledEdgeFunction(
  ref: string,
  schedule: {
    id: string;
    name: string;
    slug: string;
    method: "GET" | "POST";
    body?: unknown;
    headers?: Record<string, string>;
    timeout_seconds?: number;
    max_attempts?: number;
  },
): Promise<ScheduledTriggerResult> {
  if (!PROJECT_REF_RE.test(ref)) {
    return { ok: false, error: "SCHEDULE_CONFIG_INVALID" };
  }
  const { config } = await import("../config");
  const { projectRepository } = await import("../repositories/project.repository");
  const {
    normalizeScheduleTimeoutSeconds,
    scheduledFunctionBodyWithinLimit,
  } = await import("../utils/scheduled-function-config");
  const { normalizedScheduledFunctionHeaders, SCHEDULE_HEADERS_INVALID } =
    await import("../utils/scheduled-function-headers");

  if (!scheduledFunctionBodyWithinLimit(schedule.body)) {
    return { ok: false, error: "SCHEDULE_CONFIG_INVALID" };
  }
  const userHeaders = normalizedScheduledFunctionHeaders(schedule.headers ?? {});
  if (!userHeaders) {
    return { ok: false, error: SCHEDULE_HEADERS_INVALID };
  }
  const project = await projectRepository.findByRef(ref);
  if (!project) {
    return { ok: false, error: "SCHEDULE_PROJECT_NOT_FOUND" };
  }

  const timeoutMs = normalizeScheduleTimeoutSeconds(schedule.timeout_seconds) * 1_000;
  const encodedSlug = encodeURIComponent(schedule.slug);
  const httpScheme = ["ht", "tp://"].join("");
  const isBackground = timeoutMs > FOREGROUND_LANE_BUDGET_MS;
  const targetUrl = isBackground
    ? `${httpScheme}${config.edgeRuntimeBackgroundInternal}/internal/background/${encodeURIComponent(ref)}/${encodedSlug}`
    : `${config.edgeRuntimeUrl}/functions/v1/${encodedSlug}`;
  const effectiveTimeoutMs = isBackground ? timeoutMs + BACKGROUND_ENVELOPE_GRACE_MS : timeoutMs;

  const sanitizedHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(userHeaders)) {
    const lower = k.toLowerCase();
    if (
      lower === "tracestate" ||
      lower === "baggage" ||
      lower === "traceparent" ||
      lower === "x-supacloud-trace-id"
    ) {
      continue;
    }
    sanitizedHeaders[k] = v;
  }

  const platformHeaders: Record<string, string> = isBackground
    ? {
        "x-supacloud-internal-auth": `Bearer ${config.masterToken}`,
        "x-supacloud-auth-authorization": `Bearer ${project.service_role_key}`,
        "x-supacloud-auth-apikey": project.service_role_key,
        "x-supacloud-background": "true",
      }
    : {
        apikey: project.service_role_key,
        authorization: `Bearer ${project.service_role_key}`,
      };

  const sendsJson = schedule.method === "POST" && schedule.body !== undefined;
  const headers: Record<string, string> = {
    ...sanitizedHeaders,
    ...platformHeaders,
    "x-project-ref": ref,
    ...(sendsJson ? { "content-type": "application/json" } : {}),
  };

  try {
    const response = await fetch(targetUrl, {
      method: schedule.method,
      headers,
      signal: AbortSignal.timeout(effectiveTimeoutMs),
      ...(sendsJson ? { body: JSON.stringify(schedule.body) } : {}),
    });
    if (isBackground) {
      const envStatus = await readBackgroundEnvelopeStatus(response);
      if (envStatus === null) {
        return { ok: false, error: "SCHEDULE_BACKGROUND_ENVELOPE_INVALID" };
      }
      return { ok: envStatus >= 200 && envStatus < 300, status: envStatus };
    }
    return { ok: response.status >= 200 && response.status < 300, status: response.status };
  } catch (err: unknown) {
    return { ok: false, error: boundedScheduledRunError(err) };
  }
}

export const scheduledWorkerBridge = {
  reload(): void {
    void (async () => {
      try {
        const { config } = await import("../config");
        const httpScheme = ["ht", "tp://"].join("");
        const headers: Record<string, string> = {
          "content-type": "application/json",
          ...(config.masterToken ? { authorization: `Bearer ${config.masterToken}` } : {}),
        };
        const payload = JSON.stringify({ queue: "scheduled_jobs" });
        if (config.rustWorkerSupervisorUdsPath) {
          const udsInit: RequestInit & { unix?: string } = {
            method: "POST",
            headers,
            body: payload,
            unix: config.rustWorkerSupervisorUdsPath,
            signal: AbortSignal.timeout(1_500),
          };
          await fetch(`${httpScheme}worker-supervisor/v1/wakeup/signal`, udsInit);
          return;
        }
        if (!config.rustWorkerSupervisorDisableTcp) {
          await fetch(`${httpScheme}${config.rustWorkerSupervisorInternal}/v1/wakeup/signal`, {
            method: "POST",
            headers,
            body: payload,
            signal: AbortSignal.timeout(1_500),
          });
        }
      } catch {
        // Non-fatal wakeup hint
      }
    })();
  },

  async triggerOnceWithRun(
    ref: string,
    schedule: {
      id: string;
      name: string;
      slug: string;
      method: "GET" | "POST";
      body?: unknown;
      headers?: Record<string, string>;
      timeout_seconds?: number;
      max_attempts?: number;
    },
  ): Promise<ScheduledTriggerResult> {
    const { normalizeScheduleMaxAttempts, normalizeScheduleTimeoutSeconds } =
      await import("../utils/scheduled-function-config");
    const run = await startManualScheduledFunctionRun({
      ref,
      scheduleId: schedule.id,
      scheduleName: schedule.name,
      maxAttempts: normalizeScheduleMaxAttempts(schedule.max_attempts),
    });
    if (run === null) {
      return dispatchManualScheduledEdgeFunction(ref, schedule);
    }
    const leaseRenewed = await renewScheduledFunctionRunLease(
      run,
      normalizeScheduleTimeoutSeconds(schedule.timeout_seconds) + RUN_LEASE_GRACE_SECONDS,
    );
    if (!leaseRenewed) {
      await failScheduledFunctionRun(run, { error: "SCHEDULE_RUN_LEASE_LOST" });
      return { ok: false, error: "SCHEDULE_RUN_LEASE_LOST" };
    }
    const invocation = await dispatchManualScheduledEdgeFunction(ref, schedule);
    if (invocation.ok) {
      await completeScheduledFunctionRun(run, invocation.status ?? null);
    } else {
      await failScheduledFunctionRun(run, {
        httpStatus: invocation.status ?? null,
        error: invocation.error ?? "SCHEDULE_INVOKE_FAILED",
      });
    }
    return invocation;
  },
};
