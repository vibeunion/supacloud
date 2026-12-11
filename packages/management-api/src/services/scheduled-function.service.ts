import type { SQL } from "bun";
import { sql } from "../db";
import {
  isCanonicalScheduledFunctionTimestamp,
  normalizeScheduleTimezone,
  scheduledFunctionsFromProjectConfig,
  type ScheduledFunctionConfig,
  type ScheduledFunctionMethod,
} from "../utils/scheduled-function-config";
import { syncProjectScheduledJobs } from "./scheduled-job-projection.service";

export const MAX_SCHEDULES_PER_PROJECT = 20;
export const MAX_PENDING_DELAYED_JOBS_PER_PROJECT = 5_000;

export type ScheduledFunctionPatch = Partial<Pick<
  ScheduledFunctionConfig,
  "name" | "cron" | "method" | "body" | "headers" | "enabled" | "timezone" | "timeout_seconds" | "overlap_policy" | "max_attempts" | "misfire_policy" | "misfire_grace_seconds" | "max_catch_up"
>>;

export interface CreateDelayedJobInput {
  ref: string;
  name?: string;
  slug: string;
  runAt: Date;
  idempotencyKey?: string;
  method?: ScheduledFunctionMethod;
  body?: Record<string, unknown>;
  headers?: Record<string, string>;
  timezone?: string;
}

export interface DelayedJobRecord {
  schedule_id: string;
  project_ref: string;
  schedule_name: string;
  slug: string;
  method: ScheduledFunctionMethod;
  timezone: string;
  run_at: string;
  next_run_at: string;
  enabled: boolean;
  idempotency_key: string | null;
  completed_at: string | null;
  updated_at: string;
}

interface CreateScheduledFunctionInput {
  ref: string;
  schedule: ScheduledFunctionConfig;
}

interface UpdateScheduledFunctionInput {
  ref: string;
  scheduleId: string;
  expectedUpdatedAt: string;
  patch: ScheduledFunctionPatch;
}

interface DeleteScheduledFunctionInput {
  ref: string;
  scheduleId: string;
  expectedUpdatedAt: string;
}

type CreateScheduledFunctionOutcome =
  | { kind: "created"; schedule: ScheduledFunctionConfig }
  | { kind: "duplicate"; field: "name" | "slug" }
  | { kind: "limit_reached" }
  | { kind: "project_not_found" };

type UpdateScheduledFunctionOutcome =
  | { kind: "updated"; schedule: ScheduledFunctionConfig }
  | { kind: "duplicate"; field: "name" }
  | { kind: "revision_conflict" }
  | { kind: "schedule_not_found" }
  | { kind: "project_not_found" };

type DeleteScheduledFunctionOutcome =
  | { kind: "deleted"; deletedUpdatedAt: string }
  | { kind: "revision_conflict" }
  | { kind: "schedule_not_found" }
  | { kind: "project_not_found" };

type LockedProjectMutation<T> = (projectConfig: unknown, transaction: SQL) => Promise<T>;

async function withLockedProject<T>(ref: string, mutation: LockedProjectMutation<T>): Promise<T | null> {
  return sql.begin(async (transaction) => {
    const [project] = await transaction`
      SELECT config FROM projects
      WHERE ref = ${ref} AND deleted_at IS NULL
      FOR UPDATE
    ` as Array<{ config: unknown }>;
    return project ? mutation(project.config, transaction) : null;
  });
}

async function writeScheduledFunctions(
  transaction: SQL,
  ref: string,
  schedules: ScheduledFunctionConfig[],
): Promise<void> {
  const [updatedProject] = await transaction`
    UPDATE projects
    SET config = jsonb_set(
          COALESCE(config, '{}'::jsonb),
          '{scheduled_functions}',
          ${schedules}::jsonb,
          true
        ),
        updated_at = NOW()
    WHERE ref = ${ref} AND deleted_at IS NULL
    RETURNING ref
  ` as Array<{ ref: string }>;
  if (!updatedProject) throw new Error("Locked Scheduled Function project disappeared before update");
  await syncProjectScheduledJobs(transaction, ref, schedules);
}

function duplicateCreateField(
  schedules: ScheduledFunctionConfig[],
  candidate: ScheduledFunctionConfig,
): "name" | "slug" | null {
  if (schedules.some((schedule) => schedule.name === candidate.name)) return "name";
  return schedules.some((schedule) => schedule.slug === candidate.slug) ? "slug" : null;
}

async function createInLockedProject(
  projectConfig: unknown,
  transaction: SQL,
  input: CreateScheduledFunctionInput,
): Promise<CreateScheduledFunctionOutcome> {
  const schedules = scheduledFunctionsFromProjectConfig(projectConfig);
  if (schedules.length >= MAX_SCHEDULES_PER_PROJECT) return { kind: "limit_reached" };
  const duplicateField = duplicateCreateField(schedules, input.schedule);
  if (duplicateField) return { kind: "duplicate", field: duplicateField };
  await writeScheduledFunctions(transaction, input.ref, [...schedules, input.schedule]);
  return { kind: "created", schedule: input.schedule };
}

function nextUpdatedAt(previousUpdatedAt: string): string {
  const clockTimestamp = new Date().toISOString();
  if (clockTimestamp > previousUpdatedAt) return clockTimestamp;
  const incrementedTimestamp = new Date(Date.parse(previousUpdatedAt) + 1).toISOString();
  if (!isCanonicalScheduledFunctionTimestamp(incrementedTimestamp)) {
    throw new Error("Scheduled Function revision timestamp range exhausted");
  }
  return incrementedTimestamp;
}

function duplicateUpdateName(
  schedules: ScheduledFunctionConfig[],
  scheduleId: string,
  name: string,
): boolean {
  return schedules.some((schedule) => schedule.id !== scheduleId && schedule.name === name);
}

async function updateInLockedProject(
  projectConfig: unknown,
  transaction: SQL,
  input: UpdateScheduledFunctionInput,
): Promise<UpdateScheduledFunctionOutcome> {
  const schedules = scheduledFunctionsFromProjectConfig(projectConfig);
  const target = schedules.find((schedule) => schedule.id === input.scheduleId);
  if (!target) return { kind: "schedule_not_found" };
  if (target.updated_at !== input.expectedUpdatedAt) return { kind: "revision_conflict" };
  const updatedSchedule = { ...target, ...input.patch, updated_at: nextUpdatedAt(target.updated_at) };
  if (duplicateUpdateName(schedules, target.id, updatedSchedule.name)) return { kind: "duplicate", field: "name" };
  const nextSchedules = schedules.map((schedule) => schedule.id === target.id ? updatedSchedule : schedule);
  await writeScheduledFunctions(transaction, input.ref, nextSchedules);
  return { kind: "updated", schedule: updatedSchedule };
}

async function deleteInLockedProject(
  projectConfig: unknown,
  transaction: SQL,
  input: DeleteScheduledFunctionInput,
): Promise<DeleteScheduledFunctionOutcome> {
  const schedules = scheduledFunctionsFromProjectConfig(projectConfig);
  const target = schedules.find((schedule) => schedule.id === input.scheduleId);
  if (!target) return { kind: "schedule_not_found" };
  if (target.updated_at !== input.expectedUpdatedAt) return { kind: "revision_conflict" };
  await writeScheduledFunctions(transaction, input.ref, schedules.filter((schedule) => schedule.id !== target.id));
  return { kind: "deleted", deletedUpdatedAt: target.updated_at };
}

async function createScheduledFunction(
  input: CreateScheduledFunctionInput,
): Promise<CreateScheduledFunctionOutcome> {
  const mutation = await withLockedProject(input.ref, (projectConfig, transaction) =>
    createInLockedProject(projectConfig, transaction, input));
  return mutation ?? { kind: "project_not_found" };
}

async function updateScheduledFunction(
  input: UpdateScheduledFunctionInput,
): Promise<UpdateScheduledFunctionOutcome> {
  const mutation = await withLockedProject(input.ref, (projectConfig, transaction) =>
    updateInLockedProject(projectConfig, transaction, input));
  return mutation ?? { kind: "project_not_found" };
}

async function deleteScheduledFunction(
  input: DeleteScheduledFunctionInput,
): Promise<DeleteScheduledFunctionOutcome> {
  const mutation = await withLockedProject(input.ref, (projectConfig, transaction) =>
    deleteInLockedProject(projectConfig, transaction, input));
  return mutation ?? { kind: "project_not_found" };
}

async function createDelayedJob(
  input: CreateDelayedJobInput,
  db: SQL = sql,
): Promise<{
  kind: "created" | "deduplicated" | "limit_reached" | "project_not_found";
  job?: DelayedJobRecord;
}> {
  return db.begin(async (tx) => {
    const transaction = tx as SQL;
    const [project] = await transaction`
      SELECT ref FROM projects WHERE ref = ${input.ref} AND deleted_at IS NULL LIMIT 1
    ` as Array<{ ref: string }>;
    if (!project) return { kind: "project_not_found" as const };

    if (input.idempotencyKey) {
      const [existing] = await transaction`
        SELECT schedule_id, project_ref, schedule_name, slug, method, timezone,
               run_at, next_run_at, enabled, idempotency_key, completed_at, updated_at
        FROM scheduled_jobs
        WHERE project_ref = ${input.ref} AND idempotency_key = ${input.idempotencyKey}
        LIMIT 1
      ` as Array<Record<string, unknown>>;
      if (existing) {
        return { kind: "deduplicated" as const, job: mapDelayedJobRow(existing) };
      }
    }

    const [countRow] = await transaction`
      SELECT COUNT(*)::int AS cnt
      FROM scheduled_jobs
      WHERE project_ref = ${input.ref} AND kind = 'once' AND enabled = TRUE
    ` as Array<{ cnt: number }>;
    if (Number(countRow?.cnt ?? 0) >= MAX_PENDING_DELAYED_JOBS_PER_PROJECT) {
      return { kind: "limit_reached" as const };
    }

    const scheduleId = crypto.randomUUID();
    const scheduleName = (input.name?.trim() || `delayed:${input.slug}:${scheduleId.slice(0, 8)}`).slice(0, 120);
    const timezone = normalizeScheduleTimezone(input.timezone);
    const method: ScheduledFunctionMethod = input.method ?? "POST";
    const [inserted] = await transaction`
      INSERT INTO scheduled_jobs (
        project_ref, schedule_id, schedule_name, kind, cron, timezone,
        misfire_policy, misfire_grace_seconds, max_catch_up,
        idempotency_key, slug, method, body, headers,
        enabled, run_at, next_run_at, updated_at
      ) VALUES (
        ${input.ref}, ${scheduleId}, ${scheduleName}, 'once', '@once', ${timezone},
        'fire_once', 86400, 1,
        ${input.idempotencyKey ?? null}, ${input.slug}, ${method},
        ${input.body ? JSON.stringify(input.body) : null},
        ${input.headers ? JSON.stringify(input.headers) : null}::text::jsonb,
        TRUE, ${input.runAt}, ${input.runAt}, NOW()
      )
      RETURNING schedule_id, project_ref, schedule_name, slug, method, timezone,
                run_at, next_run_at, enabled, idempotency_key, completed_at, updated_at
    ` as Array<Record<string, unknown>>;

    return { kind: "created" as const, job: mapDelayedJobRow(inserted) };
  });
}

function mapDelayedJobRow(row: Record<string, unknown>): DelayedJobRecord {
  return {
    schedule_id: String(row.schedule_id),
    project_ref: String(row.project_ref),
    schedule_name: String(row.schedule_name),
    slug: String(row.slug ?? ""),
    method: row.method === "GET" ? "GET" : "POST",
    timezone: normalizeScheduleTimezone(row.timezone),
    run_at: new Date(String(row.run_at ?? row.next_run_at)).toISOString(),
    next_run_at: new Date(String(row.next_run_at)).toISOString(),
    enabled: Boolean(row.enabled),
    idempotency_key: typeof row.idempotency_key === "string" ? row.idempotency_key : null,
    completed_at: row.completed_at ? new Date(String(row.completed_at)).toISOString() : null,
    updated_at: new Date(String(row.updated_at)).toISOString(),
  };
}

async function listDelayedJobs(
  ref: string,
  options: { includeCompleted?: boolean; limit?: number } = {},
  db: SQL = sql,
): Promise<DelayedJobRecord[]> {
  const limit = Math.max(1, Math.min(200, Math.trunc(options.limit ?? 50)));
  const includeCompleted = options.includeCompleted === true;
  const rows = await db`
    SELECT schedule_id, project_ref, schedule_name, slug, method, timezone,
           run_at, next_run_at, enabled, idempotency_key, completed_at, updated_at
    FROM scheduled_jobs
    WHERE project_ref = ${ref}
      AND kind = 'once'
      AND (${includeCompleted}::boolean = TRUE OR enabled = TRUE)
    ORDER BY next_run_at ASC
    LIMIT ${limit}
  ` as Array<Record<string, unknown>>;
  return rows.map(mapDelayedJobRow);
}

async function cancelDelayedJob(
  ref: string,
  jobId: string,
  db: SQL = sql,
): Promise<boolean> {
  const rows = await db`
    DELETE FROM scheduled_jobs
    WHERE project_ref = ${ref} AND schedule_id = ${jobId} AND kind = 'once'
    RETURNING schedule_id
  ` as Array<{ schedule_id: string }>;
  return rows.length > 0;
}

export const scheduledFunctionService = {
  create: createScheduledFunction,
  update: updateScheduledFunction,
  delete: deleteScheduledFunction,
  createDelayedJob,
  listDelayedJobs,
  cancelDelayedJob,
};
