/**
 * Scheduled Function Worker.
 *
 * Polls all projects' scheduled_functions config every 60s, evaluates which
 * cron entries are due, and invokes the corresponding edge function. This is
 * a platform-level scheduler independent of pg_cron, so it works even when the
 * tenant DB has not enabled pg_cron.
 *
 * Cron parsing is intentionally minimal: 5-field expressions with '*', ranges,
 * steps, and comma lists. It computes next-fire semantics by checking whether
 * the current minute matches the expression.
 */
import { sql } from "../db";
import { config } from "../config";
import { logger } from "../utils/logger";
import { recordManagementOtlpSpan } from "../utils/otlp-exporter";
import { normalizeProjectConfig } from "../utils/project-config";
import { projectRepository } from "../repositories/project.repository";
import { nextScheduledFunctionRunAt, scheduledFunctionCronMatches } from "../utils/scheduled-function-cron";
import {
  normalizedScheduledFunctionHeaders,
  SCHEDULE_HEADERS_INVALID,
} from "../utils/scheduled-function-headers";
import {
  isScheduledFunctionConfig,
  normalizeMaxCatchUp,
  normalizeMisfireGraceSeconds,
  normalizeMisfirePolicy,
  normalizeOverlapPolicy,
  normalizeScheduleMaxAttempts,
  normalizeScheduleTimeoutSeconds,
  normalizeScheduleTimezone,
  resolveMisfireOccurrences,
  scheduledFunctionBodyWithinLimit,
  scheduledFunctionsFromProjectConfig,
  type ScheduledFunctionConfig,
} from "../utils/scheduled-function-config";
import {
  claimScheduledFunctionRun,
  completeScheduledFunctionRun,
  enqueueScheduledFunctionRun,
  failScheduledFunctionRun,
  reclaimExpiredScheduledFunctionRuns,
  recordSkippedMisfireRun,
  renewScheduledFunctionRunLease,
  scheduledRunMinute,
  skipScheduledFunctionRun,
  startManualScheduledFunctionRun,
  type ClaimedScheduledRun,
} from "../services/scheduled-function-run.service";
import { scheduledRunAlertsService } from "../services/scheduled-run-alerts.service";
import {
  advanceScheduledJob,
  backfillScheduledJobs,
  claimDueScheduledJobs,
  completeOneShotJob,
  removeScheduledJob,
  type DueScheduledJob,
} from "../services/scheduled-job-projection.service";

const POLL_INTERVAL_MS = Math.max(1_000, Number(process.env["SUPACLOUD_SCHEDULER_POLL_MS"] ?? 5_000) || 5_000);
/**
 * The foreground lane is bounded by the edge runtime request budget (60s by
 * default, `EDGE_FUNCTION_TIMEOUT_MS`). A schedule that declares a longer budget
 * has to run on the background lane, whose budget is 300s by default
 * (`EDGE_BACKGROUND_FUNCTION_TIMEOUT_MS`); otherwise the runtime ends the
 * invocation before the schedule's own deadline.
 */
const FOREGROUND_LANE_BUDGET_MS = 60_000;
const BACKGROUND_ENVELOPE_GRACE_MS = 5_000;
/** The envelope's leading field is `status`; only its prefix needs to be read. */
const BACKGROUND_ENVELOPE_PREFIX_BYTES = 64 * 1_024;
/** A run lease always outlives its invocation, so a live run is never reclaimed. */
const RUN_LEASE_GRACE_SECONDS = 30;
const SCHEDULE_LOAD_FAILED = "SCHEDULE_LOAD_FAILED";
const SCHEDULE_CONFIG_INVALID = "SCHEDULE_CONFIG_INVALID";
const SCHEDULE_PROJECT_NOT_FOUND = "SCHEDULE_PROJECT_NOT_FOUND";
const SCHEDULE_INVOKE_FAILED = "SCHEDULE_INVOKE_FAILED";
const SCHEDULE_BACKGROUND_ENVELOPE_INVALID = "SCHEDULE_BACKGROUND_ENVELOPE_INVALID";
const SCHEDULE_RUN_LEASE_LOST = "SCHEDULE_RUN_LEASE_LOST";
const PROJECT_REF_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

interface DueSchedule {
  ref: string;
  schedule: ScheduledFunctionConfig;
}

interface DueProjectionSchedule extends DueSchedule {
  job: DueScheduledJob;
}

function validInvocationSchedule(ref: string, schedule: unknown): schedule is ScheduledFunctionConfig {
  return PROJECT_REF_PATTERN.test(ref)
    && isScheduledFunctionConfig(schedule);
}

export function scheduledFunctionsDueAt(
  rows: { ref: string; config: unknown }[],
  now: Date,
): DueSchedule[] {
  const due: DueSchedule[] = [];
  for (const row of rows) {
    const projectConfig = normalizeProjectConfig(row.config);
    const rawSchedules = projectConfig.scheduled_functions;
    if (!Array.isArray(rawSchedules)) continue;
    for (const candidate of rawSchedules) {
      if (!validInvocationSchedule(row.ref, candidate) || !candidate.enabled) continue;
      const tz = normalizeScheduleTimezone(candidate.timezone);
      if (isDue(candidate.cron, now, tz)) due.push({ ref: row.ref, schedule: candidate });
    }
  }
  return due;
}

export function isDue(cronExpr: string, date: Date, timeZone = "UTC"): boolean {
  return scheduledFunctionCronMatches(cronExpr, date, timeZone);
}

async function loadAllSchedules(): Promise<DueSchedule[]> {
  let rows: { ref: string; config: unknown }[] = [];
  try {
    rows = (await sql`
      SELECT ref, config FROM projects
      WHERE deleted_at IS NULL
    `) as { ref: string; config: unknown }[];
  } catch {
    logger.debug("[scheduled-functions] failed to load projects", { error: SCHEDULE_LOAD_FAILED });
    return [];
  }

  return scheduledFunctionsDueAt(rows, new Date());
}

function oneShotScheduleFromJob(job: DueScheduledJob): ScheduledFunctionConfig | null {
  if (!job.slug) return null;
  const nowIso = new Date().toISOString();
  return {
    id: job.scheduleId,
    name: job.scheduleName,
    slug: job.slug,
    cron: "* * * * *",
    method: job.method ?? "POST",
    ...(job.body ? { body: job.body } : {}),
    ...(job.headers ? { headers: job.headers } : {}),
    enabled: true,
    timezone: job.timezone,
    created_at: nowIso,
    updated_at: nowIso,
  };
}

async function loadDueProjectionSchedules(now: Date, workerId: string): Promise<DueProjectionSchedule[]> {
  const jobs = await claimDueScheduledJobs(now, workerId);
  const due: DueProjectionSchedule[] = [];
  for (const job of jobs) {
    if (job.kind === "once") {
      const oneShot = oneShotScheduleFromJob(job);
      if (!oneShot) {
        await completeOneShotJob(job);
        continue;
      }
      due.push({ ref: job.projectRef, schedule: oneShot, job });
      continue;
    }

    let project: Awaited<ReturnType<typeof projectRepository.findByRef>>;
    try {
      project = await projectRepository.findByRef(job.projectRef);
    } catch {
      continue;
    }
    if (!project) {
      await removeScheduledJob(job);
      continue;
    }
    const schedule = scheduledFunctionsFromProjectConfig(project.config)
      .find((candidate) => candidate.id === job.scheduleId);
    if (!schedule || !schedule.enabled) {
      const nextRunAt = nextScheduledFunctionRunAt(job.cron, now, job.timezone);
      if (nextRunAt) await advanceScheduledJob(job, nextRunAt);
      else await removeScheduledJob(job);
      continue;
    }
    due.push({ ref: job.projectRef, schedule, job });
  }
  return due;
}

export interface TriggerResult {
  ok: boolean;
  status?: number;
  error?: string;
}

type InvocationLane = "foreground" | "background";

interface InvocationTarget {
  url: string;
  lane: InvocationLane;
  timeoutMs: number;
}

function invocationTarget(ref: string, schedule: ScheduledFunctionConfig): InvocationTarget {
  const timeoutMs = normalizeScheduleTimeoutSeconds(schedule.timeout_seconds) * 1_000;
  const slug = encodeURIComponent(schedule.slug);
  if (timeoutMs > FOREGROUND_LANE_BUDGET_MS) {
    return {
      url: `http://${config.edgeRuntimeBackgroundInternal}/internal/background/${encodeURIComponent(ref)}/${slug}`,
      lane: "background",
      timeoutMs: timeoutMs + BACKGROUND_ENVELOPE_GRACE_MS,
    };
  }
  return { url: `${config.edgeRuntimeUrl}/functions/v1/${slug}`, lane: "foreground", timeoutMs };
}

function resolveScheduledTraceSampleRate(value = process.env["SUPACLOUD_TRACE_SAMPLE_RATE"]): number {
  if (value === undefined) return 0.1;
  const parsed = Number(value);
  return value.trim() && Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : 0;
}

function createScheduledTraceContext() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  const toHex = (slice: Uint8Array) => Array.from(slice, (b) => b.toString(16).padStart(2, "0")).join("");
  const traceId = toHex(bytes.subarray(0, 16));
  const spanId = toHex(bytes.subarray(16, 24));
  const rate = resolveScheduledTraceSampleRate();
  const sampled = Number.parseInt(traceId.slice(0, 8), 16) / 0x1_0000_0000 < rate;
  const traceparent = `00-${traceId}-${spanId}-${sampled ? "01" : "00"}`;
  return { traceId, spanId, sampled, traceparent };
}

function invocationHeaders(
  ref: string,
  serviceRoleKey: string,
  userHeaders: Record<string, string>,
  trace: { traceId: string; traceparent: string },
  lane: InvocationLane,
): Record<string, string> {
  // Platform headers are applied last so tenant schedules cannot redirect or
  // re-authenticate the internal runtime request.
  const sanitizedUserHeaders: Record<string, string> = {};
  for (const [key, value] of Object.entries(userHeaders)) {
    const lower = key.toLowerCase();
    if (lower === "tracestate" || lower === "baggage" || lower === "traceparent" || lower === "x-supacloud-trace-id") {
      continue;
    }
    sanitizedUserHeaders[key] = value;
  }
  const platformCredentials: Record<string, string> = lane === "background"
    ? {
        "x-supacloud-internal-auth": `Bearer ${config.masterToken}`,
        "x-supacloud-auth-authorization": `Bearer ${serviceRoleKey}`,
        "x-supacloud-auth-apikey": serviceRoleKey,
        "x-supacloud-background": "true",
      }
    : {
        "apikey": serviceRoleKey,
        "authorization": `Bearer ${serviceRoleKey}`,
      };
  return {
    ...sanitizedUserHeaders,
    ...platformCredentials,
    "x-project-ref": ref,
    "traceparent": trace.traceparent,
    "x-supacloud-trace-id": trace.traceId,
  };
}

function invocationRequest(
  schedule: ScheduledFunctionConfig,
  headers: Record<string, string>,
  timeoutMs: number,
): RequestInit {
  const sendsJsonBody = schedule.method === "POST" && schedule.body !== undefined;
  return {
    method: schedule.method,
    headers: sendsJsonBody ? { ...headers, "content-type": "application/json" } : headers,
    signal: AbortSignal.timeout(timeoutMs),
    ...(sendsJsonBody ? { body: JSON.stringify(schedule.body) } : {}),
  };
}

/**
 * The background lane answers with an execution envelope, not the function's own
 * response, and the transport status is always 200. The function status lives in
 * the envelope's leading `status` field, so only a bounded prefix is read: a
 * large body or log tail must not turn a failed function into a recorded success.
 * Returns null when the envelope carries no readable status.
 */
async function backgroundEnvelopeStatus(response: Response): Promise<number | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder();
  let prefix = "";
  let read = 0;
  try {
    while (read < BACKGROUND_ENVELOPE_PREFIX_BYTES) {
      const { value, done } = await reader.read();
      if (done) break;
      read += value.byteLength;
      prefix += decoder.decode(value, { stream: true });
      const status = envelopeStatusFromPrefix(prefix);
      if (status !== null) return status;
    }
    return envelopeStatusFromPrefix(prefix + decoder.decode());
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function envelopeStatusFromPrefix(prefix: string): number | null {
  const match = /"status"\s*:\s*(\d{1,3})/.exec(prefix);
  if (!match) return null;
  const status = Number(match[1]);
  return Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
}

async function invokeEdgeFunction(ref: string, schedule: ScheduledFunctionConfig): Promise<TriggerResult> {
  if (!validInvocationSchedule(ref, schedule)) return { ok: false, error: SCHEDULE_CONFIG_INVALID };
  if (!scheduledFunctionBodyWithinLimit(schedule.body)) return { ok: false, error: SCHEDULE_CONFIG_INVALID };
  const target = invocationTarget(ref, schedule);
  const userHeaders = normalizedScheduledFunctionHeaders(schedule.headers ?? {});
  if (!userHeaders) return { ok: false, error: SCHEDULE_HEADERS_INVALID };
  const trace = createScheduledTraceContext();
  const startTimeMs = Date.now();
  let statusCode = 500;
  let outcomeOk = false;
  try {
    const project = await projectRepository.findByRef(ref);
    if (!project) return { ok: false, error: SCHEDULE_PROJECT_NOT_FOUND };
    const headers = invocationHeaders(ref, project.service_role_key, userHeaders, trace, target.lane);
    const response = await fetch(target.url, invocationRequest(schedule, headers, target.timeoutMs));
    if (target.lane === "background") {
      const envelopeStatus = await backgroundEnvelopeStatus(response);
      if (envelopeStatus === null) {
        statusCode = 502;
        return { ok: false, error: SCHEDULE_BACKGROUND_ENVELOPE_INVALID };
      }
      statusCode = envelopeStatus;
      outcomeOk = envelopeStatus >= 200 && envelopeStatus < 300;
      return { ok: outcomeOk, status: envelopeStatus };
    }
    statusCode = response.status;
    outcomeOk = response.ok;
    // Only the HTTP status is used; release unread bodies without buffering them.
    // Cleanup failure must not replace the status already received from the function.
    await response.body?.cancel().catch(() => {});
    return { ok: response.ok, status: response.status };
  } catch {
    return { ok: false, error: SCHEDULE_INVOKE_FAILED };
  } finally {
    if (trace.sampled) {
      recordManagementOtlpSpan({
        traceId: trace.traceId,
        spanId: trace.spanId,
        name: "scheduled.function",
        kind: "CLIENT",
        startTimeMs,
        endTimeMs: Math.max(startTimeMs, Date.now()),
        statusCode: outcomeOk ? "OK" : statusCode >= 500 ? "ERROR" : "UNSET",
        attributes: {
          "supacloud.project_ref": ref,
          "supacloud.function.slug": schedule.slug,
          "supacloud.schedule.id": schedule.id,
          "supacloud.schedule.lane": target.lane,
          "http.method": schedule.method,
          "http.status_code": statusCode,
        },
      });
    }
  }
}

class ScheduledFunctionWorker {
  private startupTimer: ReturnType<typeof setTimeout> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private projectionReady = false;
  private readonly workerId = `scheduled-function:${process.pid}:${crypto.randomUUID()}`;

  start(): void {
    if (this.timer || this.startupTimer) return;
    this.startupTimer = setTimeout(() => {
      this.startupTimer = null;
      void this.tick();
      this.timer = setInterval(() => void this.tick(), POLL_INTERVAL_MS);
      this.timer.unref?.();
    }, 1_000);
    this.startupTimer.unref?.();
    logger.info("[scheduled-functions] worker started", { pollIntervalMs: POLL_INTERVAL_MS });
  }

  stop(): void {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  // Force a config reload on next tick. We don't keep an in-memory cache of
  // schedules, so reload is a no-op that simply lets the next poll pick up
  // the latest DB state. Exposed for API routes to signal freshness.
  reload(): void {
    // no-op: schedules are always read fresh from DB on each tick.
  }

  private async ensureProjection(): Promise<void> {
    if (this.projectionReady) return;
    const result = await backfillScheduledJobs();
    this.projectionReady = result.ok;
    if (result.ok) {
      logger.info("[scheduled-functions] job projection ready", { projects: result.projects });
    }
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.ensureProjection();
      const now = new Date();
      await reclaimExpiredScheduledFunctionRuns(now);
      // A schedule that stops advancing never produces a run, so it can only be
      // noticed from the projection. Never let this check break the tick.
      try {
        await scheduledRunAlertsService.sweepStalledSchedules(now);
      } catch (error) {
        logger.warn("[scheduled-functions] stalled schedule sweep failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      const scheduledFor = scheduledRunMinute(now);
      const directFallback: Array<DueSchedule & { scheduledFor: Date }> = [];

      if (this.projectionReady) {
        let projectionDue: DueProjectionSchedule[] = [];
        try {
          projectionDue = await loadDueProjectionSchedules(now, this.workerId);
        } catch (error) {
          logger.warn("[scheduled-functions] projection lookup failed; using full scan fallback", {
            error: error instanceof Error ? error.message : String(error),
          });
          this.projectionReady = false;
        }
        if (projectionDue.length > 0) {
          logger.debug(`[scheduled-functions] ${projectionDue.length} projected schedule(s) due`);
        }
        for (const item of projectionDue) {
          if (item.job.kind === "once") {
            if (!(await completeOneShotJob(item.job))) continue;
            const enqueued = await enqueueScheduledFunctionRun({
              ref: item.ref,
              scheduleId: item.schedule.id,
              scheduleName: item.schedule.name,
              scheduledFor: item.job.nextRunAt,
              maxAttempts: normalizeScheduleMaxAttempts(item.schedule.max_attempts),
              triggerSource: "once",
              timezone: item.job.timezone,
              misfireDelayMs: Math.max(0, now.getTime() - item.job.nextRunAt.getTime()),
            });
            if (enqueued.kind === "unavailable") {
              directFallback.push({ ...item, scheduledFor: item.job.nextRunAt });
            }
            continue;
          }

          const timezone = normalizeScheduleTimezone(item.schedule.timezone ?? item.job.timezone);
          const nextRunAt = nextScheduledFunctionRunAt(item.schedule.cron, now, timezone);
          if (!nextRunAt) {
            await removeScheduledJob(item.job);
            continue;
          }
          // Compare-and-swap the due occurrence so only one process handles it.
          if (!(await advanceScheduledJob(item.job, nextRunAt))) continue;

          const misfire = resolveMisfireOccurrences({
            scheduledFor: item.job.nextRunAt,
            now,
            cron: item.schedule.cron,
            timezone,
            misfirePolicy: normalizeMisfirePolicy(item.schedule.misfire_policy ?? item.job.misfirePolicy),
            graceSeconds: normalizeMisfireGraceSeconds(item.schedule.misfire_grace_seconds ?? item.job.misfireGraceSeconds),
            maxCatchUp: normalizeMaxCatchUp(item.schedule.max_catch_up ?? item.job.maxCatchUp),
          });

          for (const skippedAt of misfire.skip) {
            await recordSkippedMisfireRun({
              ref: item.ref,
              scheduleId: item.schedule.id,
              scheduleName: item.schedule.name,
              scheduledFor: skippedAt,
              timezone,
              misfireDelayMs: misfire.misfireDelayMs,
              reason: `misfire_skipped_after_${item.job.misfireGraceSeconds}s`,
            });
          }

          for (const occurrence of misfire.enqueue) {
            const enqueued = await enqueueScheduledFunctionRun({
              ref: item.ref,
              scheduleId: item.schedule.id,
              scheduleName: item.schedule.name,
              scheduledFor: occurrence,
              maxAttempts: normalizeScheduleMaxAttempts(item.schedule.max_attempts),
              overlapPolicy: normalizeOverlapPolicy(item.schedule.overlap_policy),
              triggerSource: "schedule",
              timezone,
              misfireDelayMs: misfire.misfireDelayMs,
            });
            // A duplicate means the ledger already owns this occurrence.
            if (enqueued.kind === "unavailable") {
              directFallback.push({ ...item, scheduledFor: occurrence });
            }
          }
        }
      }

      if (!this.projectionReady) {
        const due = await loadAllSchedules();
        if (due.length > 0) {
          logger.debug(`[scheduled-functions] ${due.length} schedule(s) due`);
        }
        for (const item of due) {
          const enqueued = await enqueueScheduledFunctionRun({
            ref: item.ref,
            scheduleId: item.schedule.id,
            scheduleName: item.schedule.name,
            scheduledFor,
            maxAttempts: normalizeScheduleMaxAttempts(item.schedule.max_attempts),
            overlapPolicy: normalizeOverlapPolicy(item.schedule.overlap_policy),
          });
          // A duplicate means another scheduler instance already owns this
          // (schedule, minute) run, and an overlap skip means the
          // schedule's own policy declined it. An unavailable ledger keeps the
          // old direct dispatch behavior instead of silently dropping the
          // schedule.
          if (enqueued.kind === "unavailable") directFallback.push({ ...item, scheduledFor });
        }
      }

      await this.dispatchPendingRuns(10);

      if (directFallback.length > 0) {
        await Promise.allSettled(
          directFallback.map(async ({ ref, schedule }) => {
            const invocation = await invokeEdgeFunction(ref, schedule);
            if (!invocation.ok) {
              logger.warn(`[scheduled-functions] invoke failed for ${ref}/${schedule.slug}`, {
                status: invocation.status,
                error: invocation.error,
              });
            }
          }),
        );
      }
    } finally {
      this.running = false;
    }
  }

  /**
   * Drain a bounded number of pending/retry runs. The database claim uses
   * FOR UPDATE SKIP LOCKED, so multiple Management API instances may call this
   * concurrently without double-dispatching one run.
   *
   * Runs are claimed inside each worker loop, never up front: a claimed run holds
   * a lease, so pre-claiming a batch would let the lease of a queued run expire
   * while other workers are still executing long invocations. A queued run with
   * an expired lease is reclaimable and could be dispatched twice.
   */
  async dispatchPendingRuns(maxRuns = 10, concurrency = 4): Promise<number> {
    let claimed = 0;
    const workerCount = Math.max(1, Math.min(concurrency, maxRuns));
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (claimed < maxRuns) {
          const run = await claimScheduledFunctionRun(this.workerId);
          if (run === null) return;
          claimed += 1;
          await this.executeClaimedRun(run);
        }
      }),
    );
    return claimed;
  }

  private async resolveScheduleForRun(
    run: ClaimedScheduledRun,
    projectConfig: unknown,
  ): Promise<ScheduledFunctionConfig | null> {
    const cronMatch = scheduledFunctionsFromProjectConfig(projectConfig)
      .find((candidate) => candidate.id === run.scheduleId);
    if (cronMatch && cronMatch.enabled) return cronMatch;

    try {
      const [row] = await sql`
        SELECT project_ref, schedule_id, schedule_name, kind, cron, timezone,
               misfire_policy, misfire_grace_seconds, max_catch_up,
               slug, method, body, headers, next_run_at
        FROM scheduled_jobs
        WHERE project_ref = ${run.projectRef}
          AND schedule_id = ${run.scheduleId}
          AND kind = 'once'
        LIMIT 1
      ` as Array<Record<string, unknown>>;
      if (!row || typeof row.slug !== "string") return null;
      let parsedBody: Record<string, unknown> | undefined;
      if (typeof row.body === "string" && row.body.trim()) {
        try {
          parsedBody = JSON.parse(row.body) as Record<string, unknown>;
        } catch {
          parsedBody = undefined;
        }
      }
      const parsedHeaders = row.headers && typeof row.headers === "object" && !Array.isArray(row.headers)
        ? (row.headers as Record<string, string>)
        : undefined;
      return {
        id: String(row.schedule_id),
        name: String(row.schedule_name),
        slug: row.slug,
        cron: "* * * * *",
        method: row.method === "GET" ? "GET" : "POST",
        body: parsedBody,
        headers: parsedHeaders,
        enabled: true,
        timezone: normalizeScheduleTimezone(row.timezone),
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
    } catch {
      return null;
    }
  }

  private async executeClaimedRun(run: ClaimedScheduledRun): Promise<void> {
    let project: Awaited<ReturnType<typeof projectRepository.findByRef>>;
    try {
      project = await projectRepository.findByRef(run.projectRef);
    } catch {
      await failScheduledFunctionRun(run, { error: SCHEDULE_PROJECT_NOT_FOUND });
      return;
    }
    if (!project) {
      await skipScheduledFunctionRun(run, SCHEDULE_PROJECT_NOT_FOUND);
      return;
    }
    const schedule = await this.resolveScheduleForRun(run, project.config);
    if (!schedule) {
      await skipScheduledFunctionRun(run, SCHEDULE_CONFIG_INVALID);
      return;
    }

    // The declared budget, not the claim's default lease, decides when this run
    // may be reclaimed; a reclaim during a live invocation would double-run it.
    // An unrenewed claim is not safe to dispatch: the row may already belong to
    // another worker or be reclaimable at the old lease, so let recovery retry it.
    const leaseRenewed = await renewScheduledFunctionRunLease(
      run,
      normalizeScheduleTimeoutSeconds(schedule.timeout_seconds) + RUN_LEASE_GRACE_SECONDS,
    );
    if (!leaseRenewed) {
      logger.warn("[scheduled-functions] run claim lost before dispatch; leaving it to recovery", {
        runId: run.id,
        ref: run.projectRef,
      });
      return;
    }

    const invocation = await invokeEdgeFunction(run.projectRef, schedule);
    if (invocation.ok) {
      await completeScheduledFunctionRun(run, invocation.status ?? null);
      return;
    }
    const outcome = await failScheduledFunctionRun(run, {
      httpStatus: invocation.status ?? null,
      error: invocation.error ?? SCHEDULE_INVOKE_FAILED,
    });
    logger.warn(`[scheduled-functions] run ${run.id} failed (${outcome})`, {
      ref: run.projectRef,
      schedule: run.scheduleName,
      attempt: run.attempt,
      maxAttempts: run.maxAttempts,
      status: invocation.status,
      error: invocation.error,
    });
  }

  async triggerOnce(ref: string, schedule: ScheduledFunctionConfig): Promise<TriggerResult> {
    return invokeEdgeFunction(ref, schedule);
  }

  /** Manual trigger with the same durable run/retry path as a cron occurrence. */
  async triggerOnceWithRun(ref: string, schedule: ScheduledFunctionConfig): Promise<TriggerResult> {
    const run = await startManualScheduledFunctionRun({
      ref,
      scheduleId: schedule.id,
      scheduleName: schedule.name,
      maxAttempts: normalizeScheduleMaxAttempts(schedule.max_attempts),
    });
    if (run === null) return invokeEdgeFunction(ref, schedule);
    const leaseRenewed = await renewScheduledFunctionRunLease(
      run,
      normalizeScheduleTimeoutSeconds(schedule.timeout_seconds) + RUN_LEASE_GRACE_SECONDS,
    );
    if (!leaseRenewed) {
      await failScheduledFunctionRun(run, { error: SCHEDULE_RUN_LEASE_LOST });
      return { ok: false, error: SCHEDULE_RUN_LEASE_LOST };
    }
    const invocation = await invokeEdgeFunction(ref, schedule);
    if (invocation.ok) {
      await completeScheduledFunctionRun(run, invocation.status ?? null);
    } else {
      await failScheduledFunctionRun(run, {
        httpStatus: invocation.status ?? null,
        error: invocation.error ?? SCHEDULE_INVOKE_FAILED,
      });
    }
    return invocation;
  }
}

export const scheduledFunctionWorker = new ScheduledFunctionWorker();
