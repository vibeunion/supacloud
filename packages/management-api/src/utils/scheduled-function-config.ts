import {
  DEFAULT_SCHEDULE_TIMEZONE,
  isValidScheduleTimezone,
  isValidScheduledFunctionCron,
  listScheduledRunsBetween,
} from "./scheduled-function-cron";
import { normalizedScheduledFunctionHeaders } from "./scheduled-function-headers";
import { normalizeProjectConfig } from "./project-config";

export type ScheduledFunctionMethod = "GET" | "POST";
export type ScheduledMisfirePolicy = "skip" | "fire_once" | "catch_up";
/**
 * What happens to an occurrence that fires while an earlier run of the same
 * schedule is still unfinished. Mirrors Temporal's schedule overlap policy:
 * `skip` runs one at a time, `buffer_one` keeps at most one queued behind the
 * running one, `allow` never looks at the backlog.
 */
export type ScheduledOverlapPolicy = "skip" | "buffer_one" | "allow";

export interface ScheduledFunctionConfig {
  id: string;
  name: string;
  slug: string;
  cron: string;
  method: ScheduledFunctionMethod;
  body?: Record<string, unknown>;
  headers?: Record<string, string>;
  enabled: boolean;
  timezone?: string;
  /** Wall-clock budget for one invocation. Drives the abort signal and the run lease. */
  timeout_seconds?: number;
  overlap_policy?: ScheduledOverlapPolicy;
  /** Retry budget for one occurrence, mirroring the run ledger's max_attempts. */
  max_attempts?: number;
  misfire_policy?: ScheduledMisfirePolicy;
  misfire_grace_seconds?: number;
  max_catch_up?: number;
  created_at: string;
  updated_at: string;
}

export interface PublicScheduledFunction {
  id: string;
  name: string;
  slug: string;
  cron: string;
  method: ScheduledFunctionMethod;
  enabled: boolean;
  timezone: string;
  timeout_seconds: number;
  overlap_policy: ScheduledOverlapPolicy;
  max_attempts: number;
  misfire_policy: ScheduledMisfirePolicy;
  misfire_grace_seconds: number;
  max_catch_up: number;
  body_empty: boolean;
  header_names: string[];
  created_at: string;
  updated_at: string;
}

type PublicScheduleCandidate = ScheduledFunctionConfig & Partial<Pick<
  PublicScheduledFunction,
  "body_empty" | "header_names"
>>;

export const MAX_SCHEDULE_BODY_BYTES = 1_048_576;
export const MAX_SCHEDULE_NAME_LENGTH = 120;
/**
 * One invocation may not hold a scheduler slot longer than the background lane
 * allows (edge runtime `EDGE_BACKGROUND_FUNCTION_TIMEOUT_MS`, 300s by default).
 */
export const MAX_SCHEDULE_TIMEOUT_SECONDS = 300;
export const DEFAULT_SCHEDULE_TIMEOUT_SECONDS = 60;
export const MAX_SCHEDULE_MAX_ATTEMPTS = 10;
export const DEFAULT_SCHEDULE_MAX_ATTEMPTS = 3;
export const DEFAULT_SCHEDULE_OVERLAP_POLICY: ScheduledOverlapPolicy = "allow";

const FUNCTION_SLUG_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const SCHEDULE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CANONICAL_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function objectRecord(candidate: unknown): Record<string, unknown> | null {
  return candidate && typeof candidate === "object" && !Array.isArray(candidate)
    ? candidate as Record<string, unknown>
    : null;
}

function stringRecord(candidate: unknown): candidate is Record<string, string> {
  const record = objectRecord(candidate);
  return record !== null && Object.values(record).every((entry) => typeof entry === "string");
}

export function normalizedScheduledFunctionName(candidate: unknown): string | null {
  if (typeof candidate !== "string") return null;
  const name = candidate.trim();
  return name.length > 0 && name.length <= MAX_SCHEDULE_NAME_LENGTH ? name : null;
}

export function normalizedScheduledFunctionSlug(candidate: unknown): string | null {
  if (typeof candidate !== "string") return null;
  const slug = candidate.trim();
  return FUNCTION_SLUG_PATTERN.test(slug) ? slug : null;
}

export function isCanonicalScheduledFunctionTimestamp(candidate: unknown): candidate is string {
  if (typeof candidate !== "string" || !CANONICAL_TIMESTAMP_PATTERN.test(candidate)) return false;
  const milliseconds = Date.parse(candidate);
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === candidate;
}

export function scheduledFunctionBodyWithinLimit(candidate: unknown): boolean {
  if (candidate === undefined) return true;
  if (!objectRecord(candidate)) return false;
  try {
    const serialized = JSON.stringify(candidate);
    return new TextEncoder().encode(serialized).byteLength <= MAX_SCHEDULE_BODY_BYTES;
  } catch {
    return false;
  }
}

function validScheduleIdentity(schedule: Record<string, unknown>): boolean {
  return typeof schedule.id === "string" && SCHEDULE_ID_PATTERN.test(schedule.id)
    && normalizedScheduledFunctionName(schedule.name) !== null
    && normalizedScheduledFunctionSlug(schedule.slug) === schedule.slug;
}

function validScheduleDefinition(schedule: Record<string, unknown>): boolean {
  return typeof schedule.cron === "string" && isValidScheduledFunctionCron(schedule.cron)
    && (schedule.method === "GET" || schedule.method === "POST")
    && typeof schedule.enabled === "boolean";
}

function validScheduleTimeout(candidate: unknown): boolean {
  return candidate === undefined
    || (typeof candidate === "number"
      && Number.isInteger(candidate)
      && candidate >= 1
      && candidate <= MAX_SCHEDULE_TIMEOUT_SECONDS);
}

function validSchedulePayload(schedule: Record<string, unknown>): boolean {
  return (schedule.body === undefined || objectRecord(schedule.body) !== null)
    && (schedule.headers === undefined || stringRecord(schedule.headers))
    && validScheduleTimeout(schedule.timeout_seconds);
}

export function isScheduledFunctionConfig(candidate: unknown): candidate is ScheduledFunctionConfig {
  const schedule = objectRecord(candidate);
  return schedule !== null && validScheduleIdentity(schedule) && validScheduleDefinition(schedule)
    && validSchedulePayload(schedule)
    && typeof schedule.created_at === "string"
    && isCanonicalScheduledFunctionTimestamp(schedule.updated_at);
}

export function scheduledFunctionsFromProjectConfig(projectConfig: unknown): ScheduledFunctionConfig[] {
  const normalizedConfig = normalizeProjectConfig(projectConfig);
  const scheduleCandidates = normalizedConfig.scheduled_functions;
  return Array.isArray(scheduleCandidates) ? scheduleCandidates.filter(isScheduledFunctionConfig) : [];
}

function publicBodyEmpty(schedule: PublicScheduleCandidate): boolean {
  if (Object.prototype.hasOwnProperty.call(schedule, "body")) {
    return Object.keys(objectRecord(schedule.body) ?? {}).length === 0;
  }
  return typeof schedule.body_empty === "boolean" ? schedule.body_empty : true;
}

function publicHeaderNames(schedule: PublicScheduleCandidate): string[] {
  if (Object.prototype.hasOwnProperty.call(schedule, "headers")) {
    return Object.keys(objectRecord(schedule.headers) ?? {}).map((name) => name.toLowerCase()).sort();
  }
  if (!Array.isArray(schedule.header_names)
    || !schedule.header_names.every((name) => typeof name === "string")) return [];
  const placeholderHeaders = Object.fromEntries(
    schedule.header_names.map((name) => [name, "redacted"]),
  );
  const normalizedHeaders = normalizedScheduledFunctionHeaders(placeholderHeaders);
  return normalizedHeaders ? Object.keys(normalizedHeaders).sort() : [];
}

export function normalizeScheduleTimezone(candidate: unknown): string {
  return isValidScheduleTimezone(candidate) ? candidate.trim() : DEFAULT_SCHEDULE_TIMEZONE;
}

export function normalizeScheduleTimeoutSeconds(candidate: unknown): number {
  return validScheduleTimeout(candidate) && typeof candidate === "number"
    ? candidate
    : DEFAULT_SCHEDULE_TIMEOUT_SECONDS;
}

export function normalizeOverlapPolicy(candidate: unknown): ScheduledOverlapPolicy {
  return candidate === "skip" || candidate === "buffer_one" || candidate === "allow"
    ? candidate
    : DEFAULT_SCHEDULE_OVERLAP_POLICY;
}

export function normalizeScheduleMaxAttempts(candidate: unknown): number {
  return typeof candidate === "number"
    && Number.isInteger(candidate)
    && candidate >= 1
    && candidate <= MAX_SCHEDULE_MAX_ATTEMPTS
    ? candidate
    : DEFAULT_SCHEDULE_MAX_ATTEMPTS;
}

export function normalizeMisfirePolicy(candidate: unknown): ScheduledMisfirePolicy {
  if (candidate === "skip" || candidate === "catch_up" || candidate === "fire_once") {
    return candidate;
  }
  return "fire_once";
}

export function normalizeMisfireGraceSeconds(candidate: unknown): number {
  if (typeof candidate === "number" && Number.isInteger(candidate) && candidate >= 10 && candidate <= 86_400) {
    return candidate;
  }
  return 300;
}

export function normalizeMaxCatchUp(candidate: unknown): number {
  if (typeof candidate === "number" && Number.isInteger(candidate) && candidate >= 1 && candidate <= 50) {
    return candidate;
  }
  return 5;
}

export function resolveMisfireOccurrences(input: {
  scheduledFor: Date;
  now: Date;
  cron: string;
  timezone: string;
  misfirePolicy: ScheduledMisfirePolicy;
  graceSeconds: number;
  maxCatchUp: number;
}): { enqueue: Date[]; skip: Date[]; misfireDelayMs: number } {
  const delayMs = Math.max(0, input.now.getTime() - input.scheduledFor.getTime());
  if (delayMs <= input.graceSeconds * 1_000) {
    return { enqueue: [input.scheduledFor], skip: [], misfireDelayMs: delayMs };
  }
  if (input.misfirePolicy === "skip") {
    return { enqueue: [], skip: [input.scheduledFor], misfireDelayMs: delayMs };
  }
  if (input.misfirePolicy === "catch_up") {
    const due = listScheduledRunsBetween(
      input.cron,
      input.scheduledFor,
      input.now,
      input.timezone,
      input.maxCatchUp,
    );
    return {
      enqueue: due.length > 0 ? due : [input.scheduledFor],
      skip: [],
      misfireDelayMs: delayMs,
    };
  }
  return { enqueue: [input.scheduledFor], skip: [], misfireDelayMs: delayMs };
}

export function publicScheduledFunction(schedule: PublicScheduleCandidate): PublicScheduledFunction {
  return {
    id: schedule.id,
    name: schedule.name,
    slug: schedule.slug,
    cron: schedule.cron,
    method: schedule.method,
    enabled: schedule.enabled,
    timezone: normalizeScheduleTimezone(schedule.timezone),
    timeout_seconds: normalizeScheduleTimeoutSeconds(schedule.timeout_seconds),
    overlap_policy: normalizeOverlapPolicy(schedule.overlap_policy),
    max_attempts: normalizeScheduleMaxAttempts(schedule.max_attempts),
    misfire_policy: normalizeMisfirePolicy(schedule.misfire_policy),
    misfire_grace_seconds: normalizeMisfireGraceSeconds(schedule.misfire_grace_seconds),
    max_catch_up: normalizeMaxCatchUp(schedule.max_catch_up),
    body_empty: publicBodyEmpty(schedule),
    header_names: publicHeaderNames(schedule),
    created_at: schedule.created_at,
    updated_at: schedule.updated_at,
  };
}

export function publicScheduledFunctionProjectConfig(candidate: unknown): Record<string, unknown> {
  const projectConfig = normalizeProjectConfig(candidate);
  if (!Object.prototype.hasOwnProperty.call(projectConfig, "scheduled_functions")) return projectConfig;
  const schedules = projectConfig.scheduled_functions;
  projectConfig.scheduled_functions = Array.isArray(schedules)
    ? schedules.filter(isScheduledFunctionConfig).map(publicScheduledFunction)
    : [];
  return projectConfig;
}
