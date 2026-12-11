/**
 * Scheduled Edge Functions routes.
 *
 * Stores schedule config under `projects.config.scheduled_functions` and exposes
 * CRUD + manual trigger. An in-process scheduler (scheduled-function.worker.ts)
 * evaluates cron expressions and POSTs to the edge runtime on schedule.
 *
 * This mirrors the Supabase product experience of scheduling functions from the
 * dashboard, without requiring users to hand-write pg_cron + pg_net SQL.
 */
import { Elysia, status, t } from "elysia";
import * as authMiddleware from "../middleware/auth";
import { projectRepository } from "../repositories/project.repository";
import {
  MAX_SCHEDULES_PER_PROJECT,
  scheduledFunctionService,
  type ScheduledFunctionPatch,
} from "../services/scheduled-function.service";
import {
  enqueueScheduledFunctionRun,
  listScheduledFunctionRuns,
  redriveScheduledFunctionRun,
} from "../services/scheduled-function-run.service";
import { scheduledFunctionWorker } from "../workers/scheduled-function.worker";
import {
  isValidScheduleTimezone,
  isValidScheduledFunctionCron,
  listScheduledRunsBetween,
} from "../utils/scheduled-function-cron";
import {
  normalizedScheduledFunctionHeaders,
  SCHEDULE_HEADERS_INVALID,
} from "../utils/scheduled-function-headers";
import {
  isCanonicalScheduledFunctionTimestamp,
  MAX_SCHEDULE_NAME_LENGTH,
  MAX_SCHEDULE_TIMEOUT_SECONDS,
  MAX_SCHEDULE_MAX_ATTEMPTS,
  normalizeMaxCatchUp,
  normalizeMisfireGraceSeconds,
  normalizeMisfirePolicy,
  normalizeOverlapPolicy,
  normalizeScheduleMaxAttempts,
  normalizeScheduleTimeoutSeconds,
  normalizeScheduleTimezone,
  normalizedScheduledFunctionName,
  normalizedScheduledFunctionSlug,
  publicScheduledFunction,
  scheduledFunctionBodyWithinLimit,
  scheduledFunctionsFromProjectConfig,
  type ScheduledFunctionConfig,
  type ScheduledFunctionMethod,
  type ScheduledMisfirePolicy,
  type ScheduledOverlapPolicy,
} from "../utils/scheduled-function-config";

export type { ScheduledFunctionConfig, ScheduledFunctionMethod } from "../utils/scheduled-function-config";

const ALLOWED_METHODS: ReadonlySet<ScheduledFunctionMethod> = new Set(["GET", "POST"]);
const PROJECT_REF_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const SCHEDULE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SCHEDULE_BODY_INVALID = "SCHEDULE_BODY_INVALID";
const SCHEDULE_PATCH_FIELDS = [
  "name",
  "cron",
  "method",
  "body",
  "headers",
  "enabled",
  "timezone",
  "timeout_seconds",
  "overlap_policy",
  "max_attempts",
  "misfire_policy",
  "misfire_grace_seconds",
  "max_catch_up",
] as const;

interface ScheduleCreateInput {
  request_id: string;
  name: string;
  slug: string;
  cron: string;
  method: ScheduledFunctionMethod;
  body?: Record<string, unknown>;
  headers?: Record<string, string>;
  timezone?: string;
  timeout_seconds?: number;
  overlap_policy?: ScheduledOverlapPolicy;
  max_attempts?: number;
  misfire_policy?: ScheduledMisfirePolicy;
  misfire_grace_seconds?: number;
  max_catch_up?: number;
}

type SchedulePatchInput = Partial<Pick<
  ScheduledFunctionConfig,
  "name" | "cron" | "method" | "body" | "headers" | "enabled" | "timezone" | "timeout_seconds" | "overlap_policy" | "max_attempts" | "misfire_policy" | "misfire_grace_seconds" | "max_catch_up"
>> & { request_id: string; expected_updated_at: string };

function scheduleRetryError(input: {
  overlap_policy?: unknown;
  max_attempts?: unknown;
}): string | null {
  if (input.overlap_policy !== undefined
    && input.overlap_policy !== "skip"
    && input.overlap_policy !== "buffer_one"
    && input.overlap_policy !== "allow") {
    return "overlap_policy must be one of: skip, buffer_one, allow";
  }
  if (input.max_attempts !== undefined
    && !(typeof input.max_attempts === "number"
      && Number.isInteger(input.max_attempts)
      && input.max_attempts >= 1
      && input.max_attempts <= MAX_SCHEDULE_MAX_ATTEMPTS)) {
    return `max_attempts must be an integer between 1 and ${MAX_SCHEDULE_MAX_ATTEMPTS}`;
  }
  return null;
}

function scheduleTimeoutError(candidate: unknown): string | null {
  if (candidate === undefined) return null;
  return typeof candidate === "number"
    && Number.isInteger(candidate)
    && candidate >= 1
    && candidate <= MAX_SCHEDULE_TIMEOUT_SECONDS
    ? null
    : `timeout_seconds must be an integer between 1 and ${MAX_SCHEDULE_TIMEOUT_SECONDS}`;
}

function validatedScheduleCreateInput(
  input: ScheduleCreateInput,
): { error: string } | { name: string; slug: string; cron: string } {
  if (!input.request_id || !SCHEDULE_ID_PATTERN.test(input.request_id)) {
    return { error: "request_id must be a UUIDv4" };
  }
  const name = normalizedScheduledFunctionName(input.name);
  if (!name) return { error: `name must be 1-${MAX_SCHEDULE_NAME_LENGTH} characters` };
  const slug = normalizedScheduledFunctionSlug(input.slug);
  if (!slug) return { error: "slug must be 1-128 alphanumeric/dash/underscore characters" };
  const cron = typeof input.cron === "string" ? input.cron.trim() : "";
  if (!isValidScheduledFunctionCron(cron)) return { error: "cron must be a valid bounded 5-field expression" };
  if (!ALLOWED_METHODS.has(input.method)) {
    return { error: `method must be one of: ${[...ALLOWED_METHODS].join(", ")}` };
  }
  if (!scheduledFunctionBodyWithinLimit(input.body)) return { error: SCHEDULE_BODY_INVALID };
  if (input.timezone !== undefined && !isValidScheduleTimezone(input.timezone)) {
    return { error: "timezone must be a valid IANA timezone identifier" };
  }
  const timeoutError = scheduleTimeoutError(input.timeout_seconds);
  if (timeoutError) return { error: timeoutError };
  const retryError = scheduleRetryError(input);
  if (retryError) return { error: retryError };
  return { name, slug, cron };
}

function schedulePatchError(input: SchedulePatchInput): string | null {
  if (!SCHEDULE_ID_PATTERN.test(input.request_id)) return "request_id must be a UUIDv4";
  if (!isCanonicalScheduledFunctionTimestamp(input.expected_updated_at)) {
    return "expected_updated_at must be a canonical UTC timestamp";
  }
  if (!SCHEDULE_PATCH_FIELDS.some((field) => input[field] !== undefined)) {
    return "Scheduled function update requires at least one field";
  }
  if (input.name !== undefined && !normalizedScheduledFunctionName(input.name)) {
    return `name must be 1-${MAX_SCHEDULE_NAME_LENGTH} characters`;
  }
  if (input.cron !== undefined && !isValidScheduledFunctionCron(input.cron.trim())) {
    return "cron must be a valid bounded 5-field expression";
  }
  if (input.method !== undefined && !ALLOWED_METHODS.has(input.method)) return "method must be GET or POST";
  if (input.timezone !== undefined && !isValidScheduleTimezone(input.timezone)) {
    return "timezone must be a valid IANA timezone identifier";
  }
  const timeoutError = scheduleTimeoutError(input.timeout_seconds);
  if (timeoutError) return timeoutError;
  const retryError = scheduleRetryError(input);
  if (retryError) return retryError;
  if (!scheduledFunctionBodyWithinLimit(input.body)) return SCHEDULE_BODY_INVALID;
  return null;
}

function normalizedSchedulePatch(
  input: SchedulePatchInput,
  headers: Record<string, string> | undefined,
): ScheduledFunctionPatch {
  return {
    ...(input.name !== undefined ? { name: input.name.trim() } : {}),
    ...(input.cron !== undefined ? { cron: input.cron.trim() } : {}),
    ...(input.method !== undefined ? { method: input.method } : {}),
    ...(input.body !== undefined ? { body: input.body } : {}),
    ...(input.headers !== undefined && headers ? { headers } : {}),
    ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
    ...(input.timezone !== undefined ? { timezone: normalizeScheduleTimezone(input.timezone) } : {}),
    ...(input.timeout_seconds !== undefined
      ? { timeout_seconds: normalizeScheduleTimeoutSeconds(input.timeout_seconds) }
      : {}),
    ...(input.overlap_policy !== undefined
      ? { overlap_policy: normalizeOverlapPolicy(input.overlap_policy) }
      : {}),
    ...(input.max_attempts !== undefined
      ? { max_attempts: normalizeScheduleMaxAttempts(input.max_attempts) }
      : {}),
    ...(input.misfire_policy !== undefined ? { misfire_policy: normalizeMisfirePolicy(input.misfire_policy) } : {}),
    ...(input.misfire_grace_seconds !== undefined
      ? { misfire_grace_seconds: normalizeMisfireGraceSeconds(input.misfire_grace_seconds) }
      : {}),
    ...(input.max_catch_up !== undefined ? { max_catch_up: normalizeMaxCatchUp(input.max_catch_up) } : {}),
  };
}

function scheduleHeaders(
  candidate: Record<string, string> | undefined,
): Record<string, string> | null | undefined {
  return candidate === undefined ? undefined : normalizedScheduledFunctionHeaders(candidate);
}

export const scheduledFunctionRoutes = new Elysia({ prefix: "/v1/projects/:ref/scheduled-functions" })
  .onBeforeHandle(async ({ params, request }) => {
    if (!PROJECT_REF_PATTERN.test(params.ref)) return status(400, { error: "Project ref is invalid" });
    const authError = await authMiddleware.requireProjectOrAdminAuth(request, params.ref);
    if (authError) return status(authError.status, authError.body);
  })
  .get("", {
    detail: { tags: ["scheduled-functions"], summary: "List scheduled functions" },
  }, async ({ params }) => {
    const project = await projectRepository.findByRef(params.ref);
    if (!project) return status(404, { error: "Project not found" });
    const schedules = scheduledFunctionsFromProjectConfig(project.config).map(publicScheduledFunction);
    return { project_ref: params.ref, schedules };
  })
  .get("/delayed", {
    query: t.Object({
      include_completed: t.Optional(t.String()),
      limit: t.Optional(t.String()),
    }),
    detail: { tags: ["scheduled-functions"], summary: "List one-shot delayed jobs" },
  }, async ({ params, query }) => {
    const limit = query.limit ? Number.parseInt(query.limit, 10) : 50;
    const items = await scheduledFunctionService.listDelayedJobs(params.ref, {
      includeCompleted: query.include_completed === "true",
      limit: Number.isFinite(limit) ? limit : 50,
    });
    return { project_ref: params.ref, jobs: items, total: items.length };
  })
  .post("/delayed", {
    body: t.Object({
      slug: t.String(),
      name: t.Optional(t.String()),
      delay_seconds: t.Optional(t.Integer({ minimum: 1, maximum: 31_536_000 })),
      run_at: t.Optional(t.String()),
      idempotency_key: t.Optional(t.String({ minLength: 1, maxLength: 255 })),
      method: t.Optional(t.Union([t.Literal("GET"), t.Literal("POST")])),
      body: t.Optional(t.Record(t.String(), t.Unknown())),
      headers: t.Optional(t.Record(t.String(), t.String())),
      timezone: t.Optional(t.String()),
    }),
    detail: { tags: ["scheduled-functions"], summary: "Schedule an idempotent one-shot delayed function invocation" },
  }, async ({ params, body }) => {
    const slug = normalizedScheduledFunctionSlug(body.slug);
    if (!slug) return status(400, { error: "slug must be 1-128 alphanumeric/dash/underscore characters" });
    if (!scheduledFunctionBodyWithinLimit(body.body)) return status(400, { error: SCHEDULE_BODY_INVALID });
    const headers = scheduleHeaders(body.headers);
    if (headers === null) return status(400, { error: SCHEDULE_HEADERS_INVALID });
    if (body.timezone !== undefined && !isValidScheduleTimezone(body.timezone)) {
      return status(400, { error: "timezone must be a valid IANA timezone identifier" });
    }

    let runAt: Date;
    if (body.run_at) {
      const parsed = Date.parse(body.run_at);
      if (!Number.isFinite(parsed)) return status(400, { error: "run_at must be a valid ISO timestamp" });
      runAt = new Date(parsed);
    } else if (typeof body.delay_seconds === "number") {
      runAt = new Date(Date.now() + body.delay_seconds * 1_000);
    } else {
      return status(400, { error: "Either delay_seconds or run_at is required" });
    }

    const result = await scheduledFunctionService.createDelayedJob({
      ref: params.ref,
      name: body.name,
      slug,
      runAt,
      idempotencyKey: body.idempotency_key,
      method: body.method,
      body: body.body,
      headers: headers ?? undefined,
      timezone: body.timezone,
    });
    if (result.kind === "project_not_found") return status(404, { error: "Project not found" });
    if (result.kind === "limit_reached") {
      return status(429, { error: "Pending delayed jobs limit reached for project" });
    }
    return {
      created: result.kind === "created",
      deduplicated: result.kind === "deduplicated",
      project_ref: params.ref,
      job: result.job,
    };
  })
  .delete("/delayed/:jobId", {
    detail: { tags: ["scheduled-functions"], summary: "Cancel a pending one-shot delayed job" },
  }, async ({ params }) => {
    if (!SCHEDULE_ID_PATTERN.test(params.jobId)) {
      return status(400, { error: "Delayed job ID is invalid" });
    }
    const deleted = await scheduledFunctionService.cancelDelayedJob(params.ref, params.jobId);
    if (!deleted) return status(404, { error: "Delayed job not found" });
    return { deleted: true, project_ref: params.ref, job_id: params.jobId };
  })
  .get("/:scheduleId/runs", {
    query: t.Object({ limit: t.Optional(t.String()) }),
    detail: { tags: ["scheduled-functions"], summary: "List scheduled function runs" },
  }, async ({ params, query }) => {
    if (!SCHEDULE_ID_PATTERN.test(params.scheduleId)) return status(400, { error: "Scheduled function ID is invalid" });
    const project = await projectRepository.findByRef(params.ref);
    if (!project) return status(404, { error: "Project not found" });
    const schedule = scheduledFunctionsFromProjectConfig(project.config)
      .find((candidate) => candidate.id === params.scheduleId);
    if (!schedule) return status(404, { error: "Scheduled function not found" });
    const requested = query.limit === undefined ? 50 : Number(query.limit);
    if (!Number.isSafeInteger(requested) || requested < 1 || requested > 100) {
      return status(400, { error: "limit must be an integer between 1 and 100" });
    }
    return {
      project_ref: params.ref,
      schedule_id: params.scheduleId,
      runs: await listScheduledFunctionRuns(params.ref, params.scheduleId, requested),
    };
  })
  .post("/:scheduleId/runs/:runId/redrive", {
    detail: {
      tags: ["scheduled-functions"],
      summary: "Requeue a dead-lettered or skipped run from the run ledger",
    },
  }, async ({ params }) => {
    if (!SCHEDULE_ID_PATTERN.test(params.scheduleId)) return status(400, { error: "Scheduled function ID is invalid" });
    if (!SCHEDULE_ID_PATTERN.test(params.runId)) return status(400, { error: "Run ID is invalid" });
    const project = await projectRepository.findByRef(params.ref);
    if (!project) return status(404, { error: "Project not found" });
    const schedule = scheduledFunctionsFromProjectConfig(project.config)
      .find((candidate) => candidate.id === params.scheduleId);
    if (!schedule) return status(404, { error: "Scheduled function not found" });

    const outcome = await redriveScheduledFunctionRun({
      ref: params.ref,
      scheduleId: params.scheduleId,
      runId: params.runId,
    });
    if (outcome === "not_found") {
      return status(404, { error: "Run is not dead-lettered or skipped for this schedule" });
    }
    if (outcome === "unavailable") return status(503, { error: "Run ledger unavailable" });
    return { redriven: true, project_ref: params.ref, schedule_id: params.scheduleId, run_id: params.runId };
  })
  .get("/:scheduleId", {
    detail: { tags: ["scheduled-functions"], summary: "Get a scheduled function" },
  }, async ({ params }) => {
    if (!SCHEDULE_ID_PATTERN.test(params.scheduleId)) return status(400, { error: "Scheduled function ID is invalid" });
    const project = await projectRepository.findByRef(params.ref);
    if (!project) return status(404, { error: "Project not found" });
    const schedule = scheduledFunctionsFromProjectConfig(project.config)
      .find((candidate) => candidate.id === params.scheduleId);
    if (!schedule) return status(404, { error: "Scheduled function not found" });
    return { project_ref: params.ref, schedule: publicScheduledFunction(schedule) };
  })
  .post("", {
    body: t.Object({
      request_id: t.String(),
      name: t.String(),
      slug: t.String(),
      cron: t.String(),
      method: t.Union([t.Literal("GET"), t.Literal("POST")]),
      body: t.Optional(t.Record(t.String(), t.Unknown())),
      headers: t.Optional(t.Record(t.String(), t.String())),
      timezone: t.Optional(t.String()),
      timeout_seconds: t.Optional(t.Integer({ minimum: 1, maximum: MAX_SCHEDULE_TIMEOUT_SECONDS })),
      overlap_policy: t.Optional(t.Union([t.Literal("skip"), t.Literal("buffer_one"), t.Literal("allow")])),
      max_attempts: t.Optional(t.Integer({ minimum: 1, maximum: MAX_SCHEDULE_MAX_ATTEMPTS })),
      misfire_policy: t.Optional(t.Union([t.Literal("skip"), t.Literal("fire_once"), t.Literal("catch_up")])),
      misfire_grace_seconds: t.Optional(t.Integer({ minimum: 10, maximum: 86_400 })),
      max_catch_up: t.Optional(t.Integer({ minimum: 1, maximum: 50 })),
    }),
    detail: { tags: ["scheduled-functions"], summary: "Create a scheduled function" },
  }, async ({ params, body }) => {
    const input = body as ScheduleCreateInput;
    const validation = validatedScheduleCreateInput(input);
    if ("error" in validation) return status(400, validation);
    const headers = scheduleHeaders(input.headers);
    if (headers === null) return status(400, { error: SCHEDULE_HEADERS_INVALID });

    const now = new Date().toISOString();
    const schedule: ScheduledFunctionConfig = {
      id: crypto.randomUUID(),
      name: validation.name,
      slug: validation.slug,
      cron: validation.cron,
      method: input.method,
      body: input.body,
      headers: headers ?? undefined,
      enabled: true,
      ...(input.timezone !== undefined ? { timezone: normalizeScheduleTimezone(input.timezone) } : {}),
      ...(input.timeout_seconds !== undefined
        ? { timeout_seconds: normalizeScheduleTimeoutSeconds(input.timeout_seconds) }
        : {}),
      ...(input.overlap_policy !== undefined
        ? { overlap_policy: normalizeOverlapPolicy(input.overlap_policy) }
        : {}),
      ...(input.max_attempts !== undefined
        ? { max_attempts: normalizeScheduleMaxAttempts(input.max_attempts) }
        : {}),
      ...(input.misfire_policy !== undefined ? { misfire_policy: normalizeMisfirePolicy(input.misfire_policy) } : {}),
      ...(input.misfire_grace_seconds !== undefined
        ? { misfire_grace_seconds: normalizeMisfireGraceSeconds(input.misfire_grace_seconds) }
        : {}),
      ...(input.max_catch_up !== undefined ? { max_catch_up: normalizeMaxCatchUp(input.max_catch_up) } : {}),
      created_at: now,
      updated_at: now,
    };
    const mutation = await scheduledFunctionService.create({ ref: params.ref, schedule });
    if (mutation.kind === "project_not_found") return status(404, { error: "Project not found" });
    if (mutation.kind === "limit_reached") {
      return status(400, { error: `A project can have at most ${MAX_SCHEDULES_PER_PROJECT} scheduled functions` });
    }
    if (mutation.kind === "duplicate") {
      return status(409, {
        code: mutation.field === "name" ? "SCHEDULE_NAME_CONFLICT" : "SCHEDULE_SLUG_CONFLICT",
        error: `A schedule with ${mutation.field} '${schedule[mutation.field]}' already exists`,
      });
    }

    scheduledFunctionWorker.reload();
    return {
      created: true,
      project_ref: params.ref,
      request_id: input.request_id,
      schedule: publicScheduledFunction(mutation.schedule),
    };
  })
  .patch("/:scheduleId", {
    body: t.Object({
      request_id: t.String(),
      expected_updated_at: t.String(),
      name: t.Optional(t.String()),
      cron: t.Optional(t.String()),
      method: t.Optional(t.Union([t.Literal("GET"), t.Literal("POST")])),
      body: t.Optional(t.Record(t.String(), t.Unknown())),
      headers: t.Optional(t.Record(t.String(), t.String())),
      enabled: t.Optional(t.Boolean()),
      timezone: t.Optional(t.String()),
      timeout_seconds: t.Optional(t.Integer({ minimum: 1, maximum: MAX_SCHEDULE_TIMEOUT_SECONDS })),
      overlap_policy: t.Optional(t.Union([t.Literal("skip"), t.Literal("buffer_one"), t.Literal("allow")])),
      max_attempts: t.Optional(t.Integer({ minimum: 1, maximum: MAX_SCHEDULE_MAX_ATTEMPTS })),
      misfire_policy: t.Optional(t.Union([t.Literal("skip"), t.Literal("fire_once"), t.Literal("catch_up")])),
      misfire_grace_seconds: t.Optional(t.Integer({ minimum: 10, maximum: 86_400 })),
      max_catch_up: t.Optional(t.Integer({ minimum: 1, maximum: 50 })),
    }),
    detail: { tags: ["scheduled-functions"], summary: "Update a scheduled function" },
  }, async ({ params, body }) => {
    if (!SCHEDULE_ID_PATTERN.test(params.scheduleId)) return status(400, { error: "Scheduled function ID is invalid" });
    const input = body as SchedulePatchInput;
    const validationError = schedulePatchError(input);
    if (validationError) return status(400, { error: validationError });
    const headers = scheduleHeaders(input.headers);
    if (headers === null) return status(400, { error: SCHEDULE_HEADERS_INVALID });

    const mutation = await scheduledFunctionService.update({
      ref: params.ref,
      scheduleId: params.scheduleId,
      expectedUpdatedAt: input.expected_updated_at,
      patch: normalizedSchedulePatch(input, headers),
    });
    if (mutation.kind === "project_not_found") return status(404, { error: "Project not found" });
    if (mutation.kind === "schedule_not_found") return status(404, { error: "Scheduled function not found" });
    if (mutation.kind === "revision_conflict") {
      return status(409, { code: "SCHEDULE_REVISION_CONFLICT", error: "Scheduled function revision conflict" });
    }
    if (mutation.kind === "duplicate") {
      return status(409, { code: "SCHEDULE_NAME_CONFLICT", error: "A schedule with that name already exists" });
    }

    scheduledFunctionWorker.reload();
    return {
      updated: true,
      project_ref: params.ref,
      request_id: input.request_id,
      previous_updated_at: input.expected_updated_at,
      schedule: publicScheduledFunction(mutation.schedule),
    };
  })
  .delete("/:scheduleId", {
    query: t.Object({ expected_updated_at: t.String() }),
    detail: { tags: ["scheduled-functions"], summary: "Delete a scheduled function" },
  }, async ({ params, query }) => {
    if (!SCHEDULE_ID_PATTERN.test(params.scheduleId)) return status(400, { error: "Scheduled function ID is invalid" });
    if (!isCanonicalScheduledFunctionTimestamp(query.expected_updated_at)) {
      return status(400, { error: "expected_updated_at must be a canonical UTC timestamp" });
    }
    const mutation = await scheduledFunctionService.delete({
      ref: params.ref,
      scheduleId: params.scheduleId,
      expectedUpdatedAt: query.expected_updated_at,
    });
    if (mutation.kind === "project_not_found") return status(404, { error: "Project not found" });
    if (mutation.kind === "schedule_not_found") return status(404, { error: "Scheduled function not found" });
    if (mutation.kind === "revision_conflict") {
      return status(409, { code: "SCHEDULE_REVISION_CONFLICT", error: "Scheduled function revision conflict" });
    }

    scheduledFunctionWorker.reload();
    return {
      deleted: true,
      project_ref: params.ref,
      schedule_id: params.scheduleId,
      deleted_updated_at: mutation.deletedUpdatedAt,
    };
  })
  .post("/:scheduleId/trigger", {
    detail: { tags: ["scheduled-functions"], summary: "Manually trigger a scheduled function" },
  }, async ({ params }) => {
    if (!SCHEDULE_ID_PATTERN.test(params.scheduleId)) return status(400, { error: "Scheduled function ID is invalid" });
    const project = await projectRepository.findByRef(params.ref);
    if (!project) return status(404, { error: "Project not found" });

    const schedules = scheduledFunctionsFromProjectConfig(project.config);
    const target = schedules.find((schedule) => schedule.id === params.scheduleId);
    if (!target) return status(404, { error: "Scheduled function not found" });

    const invocation = await scheduledFunctionWorker.triggerOnceWithRun(params.ref, target);
    if (!invocation.ok) return status(502, { error: invocation.error });
    return { triggered: true, project_ref: params.ref, schedule_id: params.scheduleId, status: invocation.status };
  })
  .post("/:scheduleId/backfill", {
    body: t.Object({
      from: t.String(),
      to: t.String(),
      max_runs: t.Optional(t.Integer({ minimum: 1, maximum: 50 })),
    }),
    detail: { tags: ["scheduled-functions"], summary: "Enqueue backfill runs for missed cron occurrences" },
  }, async ({ params, body }) => {
    if (!SCHEDULE_ID_PATTERN.test(params.scheduleId)) return status(400, { error: "Scheduled function ID is invalid" });
    const fromMs = Date.parse(body.from);
    const toMs = Date.parse(body.to);
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs < fromMs) {
      return status(400, { error: "from and to must be valid ISO timestamps with to >= from" });
    }
    const project = await projectRepository.findByRef(params.ref);
    if (!project) return status(404, { error: "Project not found" });
    const target = scheduledFunctionsFromProjectConfig(project.config)
      .find((schedule) => schedule.id === params.scheduleId);
    if (!target) return status(404, { error: "Scheduled function not found" });

    const timezone = normalizeScheduleTimezone(target.timezone);
    const occurrences = listScheduledRunsBetween(
      target.cron,
      new Date(fromMs),
      new Date(toMs),
      timezone,
      body.max_runs ?? 20,
    );
    let enqueued = 0;
    let duplicates = 0;
    let overlapSkipped = 0;
    for (const scheduledFor of occurrences) {
      const outcome = await enqueueScheduledFunctionRun({
        ref: params.ref,
        scheduleId: target.id,
        scheduleName: target.name,
        scheduledFor,
        maxAttempts: normalizeScheduleMaxAttempts(target.max_attempts),
        overlapPolicy: normalizeOverlapPolicy(target.overlap_policy),
        triggerSource: "backfill",
        timezone,
      });
      if (outcome.kind === "enqueued") enqueued += 1;
      else if (outcome.kind === "duplicate") duplicates += 1;
      else if (outcome.kind === "overlap_skipped") overlapSkipped += 1;
    }
    return {
      project_ref: params.ref,
      schedule_id: params.scheduleId,
      timezone,
      matched: occurrences.length,
      enqueued,
      duplicates,
      overlap_skipped: overlapSkipped,
    };
  });
