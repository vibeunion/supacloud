import type { SQL } from "bun";
import { sql, type Project } from "../db";
import { projectRepository } from "../repositories/project.repository";
import { getActiveProcessRole, type ManagementProcessRole } from "../runtime/process-role";
import { browserRenderService } from "./browser-render.service";
import {
  resolveDefaultDistributedStateStore,
  type DistributedGovernanceStateStore,
} from "./distributed-state.service";
import { inboundEmailService } from "./inbound-email.service";
import { inboundWebhookService } from "./inbound-webhook.service";
import { AppError, NotFoundError, ValidationError } from "../utils/errors";
import { normalizeProjectConfig } from "../utils/project-config";

export const GOVERNED_PLATFORM_CAPABILITIES = [
  "ai",
  "notifications",
  "documents",
  "media",
  "search",
  "locks",
  "flags",
  "tabular",
  "content",
  "links",
  "compliance",
  "metering",
  "browser",
  "audit",
  "storage",
  "sandbox",
  "connections",
  "crdt",
  "mcp",
  "sync",
  "rtc",
  "inbound_email",
  "moderation",
] as const;
export type GovernedPlatformCapability = (typeof GOVERNED_PLATFORM_CAPABILITIES)[number];

export type CircuitBreakerState = "closed" | "open" | "half_open";

export interface CapabilityQuotaRule {
  enabled: boolean;
  rpm_limit: number | null;
  daily_limit: number | null;
  circuit_error_threshold: number;
  circuit_cooldown_ms: number;
}

export interface ProjectPlatformGovernancePolicy {
  project_ref: string;
  paused: boolean;
  pause_reason: string | null;
  capabilities: Partial<Record<GovernedPlatformCapability, Partial<CapabilityQuotaRule>>>;
  updated_at: string;
}

export interface CircuitSnapshot {
  capability: GovernedPlatformCapability;
  state: CircuitBreakerState;
  consecutive_failures: number;
  opened_at: string | null;
  retry_after_ms: number;
  last_reason: string | null;
}

export interface DailyCapabilityUsageRow {
  capability: string;
  usage_date: string;
  request_count: number;
  units_consumed: number;
  error_count: number;
}

export interface FailedJobEntry {
  subsystem: "media" | "tabular" | "inbound_webhook" | "inbound_email";
  job_id: string;
  status: string;
  summary: string;
  error_message: string | null;
  timestamp: string;
}

const DEFAULT_ERROR_THRESHOLD = 5;
const DEFAULT_COOLDOWN_MS = 30_000;

interface InternalCircuitRecord {
  state: CircuitBreakerState;
  consecutiveFailures: number;
  openedAtMs: number | null;
  cooldownMs: number;
  lastReason: string | null;
}

export class PlatformCircuitBreaker {
  private readonly states = new Map<string, InternalCircuitRecord>();

  private key(projectRef: string, capability: GovernedPlatformCapability): string {
    return `${projectRef}:${capability}`;
  }

  canExecute(
    projectRef: string,
    capability: GovernedPlatformCapability,
    nowMs = Date.now(),
  ): { allowed: boolean; state: CircuitBreakerState; retryAfterMs: number; reason: string | null } {
    const rec = this.states.get(this.key(projectRef, capability));
    if (!rec || rec.state === "closed") {
      return { allowed: true, state: "closed", retryAfterMs: 0, reason: null };
    }
    if (rec.state === "open") {
      const elapsed = rec.openedAtMs !== null ? nowMs - rec.openedAtMs : 0;
      if (elapsed >= rec.cooldownMs) {
        rec.state = "half_open";
        return { allowed: true, state: "half_open", retryAfterMs: 0, reason: rec.lastReason };
      }
      return {
        allowed: false,
        state: "open",
        retryAfterMs: Math.max(1, rec.cooldownMs - elapsed),
        reason: rec.lastReason,
      };
    }
    return { allowed: true, state: "half_open", retryAfterMs: 0, reason: rec.lastReason };
  }

  recordSuccess(projectRef: string, capability: GovernedPlatformCapability): void {
    const k = this.key(projectRef, capability);
    const rec = this.states.get(k);
    if (!rec) return;
    rec.state = "closed";
    rec.consecutiveFailures = 0;
    rec.openedAtMs = null;
    rec.lastReason = null;
  }

  recordFailure(
    projectRef: string,
    capability: GovernedPlatformCapability,
    options: { threshold?: number; cooldownMs?: number; reason?: string; nowMs?: number } = {},
  ): InternalCircuitRecord {
    const k = this.key(projectRef, capability);
    const nowMs = options.nowMs ?? Date.now();
    const threshold = Math.max(1, Math.trunc(options.threshold ?? DEFAULT_ERROR_THRESHOLD));
    const cooldownMs = Math.max(1_000, Math.trunc(options.cooldownMs ?? DEFAULT_COOLDOWN_MS));
    const rec: InternalCircuitRecord = this.states.get(k) ?? {
      state: "closed",
      consecutiveFailures: 0,
      openedAtMs: null,
      cooldownMs,
      lastReason: null,
    };

    rec.consecutiveFailures += 1;
    rec.cooldownMs = cooldownMs;
    if (options.reason) rec.lastReason = options.reason;

    if (rec.state === "half_open" || rec.consecutiveFailures >= threshold) {
      rec.state = "open";
      rec.openedAtMs = nowMs;
    }
    this.states.set(k, rec);
    return { ...rec };
  }

  trip(
    projectRef: string,
    capability: GovernedPlatformCapability,
    options: { cooldownMs?: number; reason?: string; nowMs?: number } = {},
  ): CircuitSnapshot {
    const k = this.key(projectRef, capability);
    const nowMs = options.nowMs ?? Date.now();
    const cooldownMs = Math.max(1_000, Math.trunc(options.cooldownMs ?? DEFAULT_COOLDOWN_MS));
    const rec: InternalCircuitRecord = {
      state: "open",
      consecutiveFailures: Math.max(1, this.states.get(k)?.consecutiveFailures ?? 1),
      openedAtMs: nowMs,
      cooldownMs,
      lastReason: options.reason ?? "Manually tripped by operator",
    };
    this.states.set(k, rec);
    return this.snapshotOne(projectRef, capability, nowMs);
  }

  reset(projectRef: string, capability: GovernedPlatformCapability, nowMs = Date.now()): CircuitSnapshot {
    this.states.delete(this.key(projectRef, capability));
    return this.snapshotOne(projectRef, capability, nowMs);
  }

  snapshotOne(
    projectRef: string,
    capability: GovernedPlatformCapability,
    nowMs = Date.now(),
  ): CircuitSnapshot {
    const check = this.canExecute(projectRef, capability, nowMs);
    const rec = this.states.get(this.key(projectRef, capability));
    return {
      capability,
      state: check.state,
      consecutive_failures: rec?.consecutiveFailures ?? 0,
      opened_at: rec?.openedAtMs ? new Date(rec.openedAtMs).toISOString() : null,
      retry_after_ms: check.retryAfterMs,
      last_reason: rec?.lastReason ?? null,
    };
  }

  snapshotForProject(projectRef: string, nowMs = Date.now()): CircuitSnapshot[] {
    return GOVERNED_PLATFORM_CAPABILITIES.map((cap) => this.snapshotOne(projectRef, cap, nowMs));
  }
}

export function assertValidCapability(raw: string): GovernedPlatformCapability {
  const clean = raw.trim() as GovernedPlatformCapability;
  if (!GOVERNED_PLATFORM_CAPABILITIES.includes(clean)) {
    throw new ValidationError(`Unknown platform capability: '${raw}'`);
  }
  return clean;
}

function normalizeRulePatch(raw: unknown): Partial<CapabilityQuotaRule> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const r = raw as Record<string, unknown>;
  const out: Partial<CapabilityQuotaRule> = {};
  if (typeof r["enabled"] === "boolean") out.enabled = r["enabled"];
  if (r["rpm_limit"] === null) out.rpm_limit = null;
  else if (typeof r["rpm_limit"] === "number" && Number.isFinite(r["rpm_limit"]) && r["rpm_limit"] >= 1) {
    out.rpm_limit = Math.trunc(r["rpm_limit"]);
  }
  if (r["daily_limit"] === null) out.daily_limit = null;
  else if (typeof r["daily_limit"] === "number" && Number.isFinite(r["daily_limit"]) && r["daily_limit"] >= 1) {
    out.daily_limit = Math.trunc(r["daily_limit"]);
  }
  if (
    typeof r["circuit_error_threshold"] === "number"
    && Number.isFinite(r["circuit_error_threshold"])
    && r["circuit_error_threshold"] >= 1
  ) {
    out.circuit_error_threshold = Math.trunc(r["circuit_error_threshold"]);
  }
  if (
    typeof r["circuit_cooldown_ms"] === "number"
    && Number.isFinite(r["circuit_cooldown_ms"])
    && r["circuit_cooldown_ms"] >= 1_000
  ) {
    out.circuit_cooldown_ms = Math.trunc(r["circuit_cooldown_ms"]);
  }
  return out;
}

export interface PlatformGovernanceDependencies {
  db?: SQL;
  findProject?: (ref: string) => Promise<Project | null>;
  circuitBreaker?: PlatformCircuitBreaker;
  distributedState?: DistributedGovernanceStateStore;
  now?: () => number;
  replayInboundWebhook?: (projectRef: string, eventId: string) => Promise<unknown>;
  replayInboundEmail?: (projectRef: string, emailId: string) => Promise<unknown>;
  browserPoolStatus?: (projectRef: string) => Promise<{
    available: boolean;
    global_active: number;
    max_global_concurrent: number;
    max_per_project_concurrent: number;
    project_active: number;
  }>;
}

export class PlatformGovernanceService {
  private readonly schemaReadyByDb = new WeakMap<object, Promise<void>>();
  private readonly rpmBuckets = new Map<string, number[]>();
  private readonly deps: PlatformGovernanceDependencies;
  private readonly distributedStateOverride?: DistributedGovernanceStateStore;
  readonly circuitBreaker: PlatformCircuitBreaker;

  constructor(deps: PlatformGovernanceDependencies = {}) {
    this.deps = deps;
    this.distributedStateOverride = deps.distributedState ?? resolveDefaultDistributedStateStore();
    this.circuitBreaker = deps.circuitBreaker ?? new PlatformCircuitBreaker();
  }

  private get distributedState(): DistributedGovernanceStateStore | undefined {
    return this.distributedStateOverride;
  }

  private get db(): SQL {
    return this.deps.db ?? sql;
  }

  private nowMs(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private async getProjectOrThrow(projectRef: string): Promise<Project> {
    const project = this.deps.findProject
      ? await this.deps.findProject(projectRef)
      : await projectRepository.findByRef(projectRef);
    if (!project) throw new NotFoundError("Project", projectRef);
    return project;
  }

  async ensureSchema(): Promise<void> {
    const existing = this.schemaReadyByDb.get(this.db);
    if (existing) {
      await existing;
      return;
    }
    const init = this.db.unsafe(`
      CREATE TABLE IF NOT EXISTS project_platform_governance (
        project_ref text PRIMARY KEY,
        paused boolean NOT NULL DEFAULT false,
        pause_reason text,
        capabilities jsonb NOT NULL DEFAULT '{}'::jsonb,
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
      );

      CREATE TABLE IF NOT EXISTS project_capability_usage_daily (
        project_ref text NOT NULL,
        capability text NOT NULL,
        usage_date date NOT NULL,
        request_count bigint NOT NULL DEFAULT 0,
        units_consumed bigint NOT NULL DEFAULT 0,
        error_count bigint NOT NULL DEFAULT 0,
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY (project_ref, capability, usage_date)
      );
      CREATE INDEX IF NOT EXISTS idx_proj_cap_usage_daily_lookup
        ON project_capability_usage_daily (project_ref, usage_date DESC);
    `).then(() => undefined).catch((err: unknown) => {
      this.schemaReadyByDb.delete(this.db);
      throw err;
    });
    this.schemaReadyByDb.set(this.db, init);
    await init;
  }

  private defaultPolicy(projectRef: string): ProjectPlatformGovernancePolicy {
    return {
      project_ref: projectRef,
      paused: false,
      pause_reason: null,
      capabilities: {},
      updated_at: new Date(this.nowMs()).toISOString(),
    };
  }

  async getPolicy(projectRef: string): Promise<ProjectPlatformGovernancePolicy> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const rows = await this.db`
      SELECT * FROM project_platform_governance
      WHERE project_ref = ${projectRef}
      LIMIT 1
    `;
    const row = rows[0] as Record<string, unknown> | undefined;
    if (!row) return this.defaultPolicy(projectRef);
    return {
      project_ref: String(row["project_ref"]),
      paused: Boolean(row["paused"]),
      pause_reason: typeof row["pause_reason"] === "string" ? row["pause_reason"] : null,
      capabilities: (row["capabilities"] as ProjectPlatformGovernancePolicy["capabilities"]) ?? {},
      updated_at: new Date(row["updated_at"] as string | number | Date).toISOString(),
    };
  }

  async updatePolicy(
    projectRef: string,
    patch: {
      paused?: boolean;
      pause_reason?: string | null;
      capabilities?: Record<string, unknown>;
    },
  ): Promise<ProjectPlatformGovernancePolicy> {
    const current = await this.getPolicy(projectRef);
    const mergedCaps: ProjectPlatformGovernancePolicy["capabilities"] = { ...current.capabilities };

    if (patch.capabilities) {
      for (const [rawCap, val] of Object.entries(patch.capabilities)) {
        const cap = assertValidCapability(rawCap);
        mergedCaps[cap] = {
          ...(mergedCaps[cap] ?? {}),
          ...normalizeRulePatch(val),
        };
      }
    }

    const nextPaused = patch.paused !== undefined ? patch.paused : current.paused;
    const nextReason = patch.pause_reason !== undefined ? patch.pause_reason : current.pause_reason;

    const rows = await this.db`
      INSERT INTO project_platform_governance (
        project_ref, paused, pause_reason, capabilities, updated_at
      )
      VALUES (
        ${projectRef},
        ${nextPaused},
        ${nextReason},
        ${JSON.stringify(mergedCaps)}::text::jsonb,
        NOW()
      )
      ON CONFLICT (project_ref)
      DO UPDATE SET
        paused = EXCLUDED.paused,
        pause_reason = EXCLUDED.pause_reason,
        capabilities = EXCLUDED.capabilities,
        updated_at = NOW()
      RETURNING *
    `;
    const row = (rows[0] as Record<string, unknown>) ?? {};
    return {
      project_ref: String(row["project_ref"] ?? projectRef),
      paused: Boolean(row["paused"]),
      pause_reason: typeof row["pause_reason"] === "string" ? row["pause_reason"] : null,
      capabilities: (row["capabilities"] as ProjectPlatformGovernancePolicy["capabilities"]) ?? mergedCaps,
      updated_at: new Date((row["updated_at"] as string | number | Date) ?? this.nowMs()).toISOString(),
    };
  }

  private resolveRule(policy: ProjectPlatformGovernancePolicy, cap: GovernedPlatformCapability): CapabilityQuotaRule {
    const raw = policy.capabilities[cap];
    return {
      enabled: raw?.enabled !== false,
      rpm_limit: raw?.rpm_limit ?? null,
      daily_limit: raw?.daily_limit ?? null,
      circuit_error_threshold: raw?.circuit_error_threshold ?? DEFAULT_ERROR_THRESHOLD,
      circuit_cooldown_ms: raw?.circuit_cooldown_ms ?? DEFAULT_COOLDOWN_MS,
    };
  }

  private checkSlidingRpm(projectRef: string, cap: GovernedPlatformCapability, limit: number): void {
    const now = this.nowMs();
    const cutoff = now - 60_000;
    const key = `${projectRef}:${cap}`;
    const existing = (this.rpmBuckets.get(key) ?? []).filter((ts) => ts >= cutoff);
    if (existing.length >= limit) {
      this.rpmBuckets.set(key, existing);
      throw new AppError(
        `Project '${projectRef}' exceeded capability '${cap}' RPM limit (${limit}/min)`,
        429,
        "CAPABILITY_RATE_LIMITED",
      );
    }
    existing.push(now);
    this.rpmBuckets.set(key, existing);
  }

  private todayDateString(): string {
    return new Date(this.nowMs()).toISOString().slice(0, 10);
  }

  private async getTodayUsageForCap(
    projectRef: string,
    cap: GovernedPlatformCapability,
  ): Promise<DailyCapabilityUsageRow> {
    const today = this.todayDateString();
    const rows = await this.db`
      SELECT capability, usage_date::text AS usage_date, request_count, units_consumed, error_count
      FROM project_capability_usage_daily
      WHERE project_ref = ${projectRef}
        AND capability = ${cap}
        AND usage_date = ${today}::date
      LIMIT 1
    `;
    const row = rows[0] as Record<string, unknown> | undefined;
    return {
      capability: cap,
      usage_date: today,
      request_count: Number(row?.["request_count"] ?? 0),
      units_consumed: Number(row?.["units_consumed"] ?? 0),
      error_count: Number(row?.["error_count"] ?? 0),
    };
  }

  private async incrementDailyUsage(
    projectRef: string,
    cap: GovernedPlatformCapability,
    delta: { requests?: number; units?: number; errors?: number },
  ): Promise<void> {
    const today = this.todayDateString();
    const reqs = Math.max(0, Math.trunc(delta.requests ?? 0));
    const units = Math.max(0, Math.trunc(delta.units ?? 0));
    const errs = Math.max(0, Math.trunc(delta.errors ?? 0));
    await this.db`
      INSERT INTO project_capability_usage_daily (
        project_ref, capability, usage_date, request_count, units_consumed, error_count, updated_at
      )
      VALUES (
        ${projectRef}, ${cap}, ${today}::date, ${reqs}, ${units}, ${errs}, NOW()
      )
      ON CONFLICT (project_ref, capability, usage_date)
      DO UPDATE SET
        request_count = project_capability_usage_daily.request_count + EXCLUDED.request_count,
        units_consumed = project_capability_usage_daily.units_consumed + EXCLUDED.units_consumed,
        error_count = project_capability_usage_daily.error_count + EXCLUDED.error_count,
        updated_at = NOW()
    `;
  }

  async guardExecution<T>(
    projectRef: string,
    capability: GovernedPlatformCapability,
    operation: () => Promise<T>,
    options: { units?: number; allowDbFallback?: boolean } = {},
  ): Promise<T> {
    let policy: ProjectPlatformGovernancePolicy;
    try {
      policy = await this.getPolicy(projectRef);
    } catch (error: unknown) {
      if (error instanceof AppError) throw error;
      if (options.allowDbFallback && !this.deps.db) {
        return await operation();
      }
      throw error;
    }

    if (policy.paused) {
      throw new AppError(
        policy.pause_reason || `Platform capabilities are paused for project '${projectRef}'`,
        503,
        "PROJECT_CAPABILITIES_PAUSED",
      );
    }

    const rule = this.resolveRule(policy, capability);
    if (!rule.enabled) {
      throw new AppError(
        `Platform capability '${capability}' is disabled for project '${projectRef}'`,
        403,
        "CAPABILITY_DISABLED",
      );
    }

    const circuit = this.distributedState
      ? await this.distributedState.canExecuteCircuit(projectRef, capability, this.nowMs())
      : this.circuitBreaker.canExecute(projectRef, capability, this.nowMs());
    if (!circuit.allowed) {
      throw new AppError(
        `Circuit breaker open for '${capability}' (retry after ${Math.ceil(circuit.retryAfterMs / 1000)}s)${circuit.reason ? `: ${circuit.reason}` : ""}`,
        503,
        "PLATFORM_CIRCUIT_OPEN",
      );
    }

    if (rule.rpm_limit !== null) {
      if (this.distributedState) {
        const rpmRes = await this.distributedState.consumeRpmSlot(
          projectRef,
          capability,
          rule.rpm_limit,
          this.nowMs(),
        );
        if (!rpmRes.allowed) {
          throw new AppError(
            `Project '${projectRef}' exceeded capability '${capability}' RPM limit (${rule.rpm_limit}/min)`,
            429,
            "CAPABILITY_RATE_LIMITED",
          );
        }
      } else {
        this.checkSlidingRpm(projectRef, capability, rule.rpm_limit);
      }
    }

    const units = Math.max(1, Math.trunc(options.units ?? 1));
    if (rule.daily_limit !== null) {
      const todayUsage = await this.getTodayUsageForCap(projectRef, capability);
      if (todayUsage.request_count + 1 > rule.daily_limit) {
        throw new AppError(
          `Project '${projectRef}' exceeded daily quota for '${capability}' (${todayUsage.request_count}/${rule.daily_limit})`,
          429,
          "CAPABILITY_DAILY_QUOTA_EXCEEDED",
        );
      }
    }

    try {
      const result = await operation();
      if (this.distributedState) {
        await this.distributedState.recordCircuitSuccess(projectRef, capability);
      } else {
        this.circuitBreaker.recordSuccess(projectRef, capability);
      }
      await this.incrementDailyUsage(projectRef, capability, { requests: 1, units }).catch(() => undefined);
      return result;
    } catch (error: unknown) {
      const isClientError = error instanceof AppError && error.statusCode >= 400 && error.statusCode < 500;
      if (!isClientError) {
        const reason = error instanceof Error ? error.message : String(error);
        if (this.distributedState) {
          await this.distributedState.recordCircuitFailure(projectRef, capability, {
            threshold: rule.circuit_error_threshold,
            cooldownMs: rule.circuit_cooldown_ms,
            reason,
            nowMs: this.nowMs(),
          });
        } else {
          this.circuitBreaker.recordFailure(projectRef, capability, {
            threshold: rule.circuit_error_threshold,
            cooldownMs: rule.circuit_cooldown_ms,
            reason,
            nowMs: this.nowMs(),
          });
        }
        await this.incrementDailyUsage(projectRef, capability, { requests: 1, units: 0, errors: 1 }).catch(() => undefined);
      }
      throw error;
    }
  }

  async tripCircuit(
    projectRef: string,
    capability: string,
    options: { cooldown_ms?: number; reason?: string } = {},
  ): Promise<CircuitSnapshot> {
    await this.getProjectOrThrow(projectRef);
    const cap = assertValidCapability(capability);
    if (this.distributedState) {
      return await this.distributedState.tripCircuit(projectRef, cap, {
        cooldownMs: options.cooldown_ms,
        reason: options.reason,
        nowMs: this.nowMs(),
      });
    }
    return this.circuitBreaker.trip(projectRef, cap, {
      cooldownMs: options.cooldown_ms,
      reason: options.reason,
      nowMs: this.nowMs(),
    });
  }

  async resetCircuit(projectRef: string, capability: string): Promise<CircuitSnapshot> {
    await this.getProjectOrThrow(projectRef);
    const cap = assertValidCapability(capability);
    if (this.distributedState) {
      return await this.distributedState.resetCircuit(projectRef, cap, this.nowMs());
    }
    return this.circuitBreaker.reset(projectRef, cap, this.nowMs());
  }

  async getDailyUsage(projectRef: string, date?: string): Promise<DailyCapabilityUsageRow[]> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const targetDate = date?.trim() || this.todayDateString();
    const rows = await this.db`
      SELECT capability, usage_date::text AS usage_date, request_count, units_consumed, error_count
      FROM project_capability_usage_daily
      WHERE project_ref = ${projectRef} AND usage_date = ${targetDate}::date
      ORDER BY capability ASC
    `;
    return (rows as unknown as Array<Record<string, unknown>>).map((row) => ({
      capability: String(row["capability"]),
      usage_date: String(row["usage_date"]),
      request_count: Number(row["request_count"] ?? 0),
      units_consumed: Number(row["units_consumed"] ?? 0),
      error_count: Number(row["error_count"] ?? 0),
    }));
  }

  async listFailedJobs(projectRef: string, limit = 50): Promise<FailedJobEntry[]> {
    await this.getProjectOrThrow(projectRef);
    const bounded = Math.max(1, Math.min(200, Math.trunc(limit)));

    const safeQuery = async (fn: () => Promise<FailedJobEntry[]>): Promise<FailedJobEntry[]> => {
      try {
        return await fn();
      } catch {
        return [];
      }
    };

    const [mediaRows, tabularRows, webhookRows, inboundEmailRows] = await Promise.all([
      safeQuery(async () => {
        const rows = await this.db`
          SELECT id, source_bucket, source_path, status, error_message, updated_at
          FROM project_media_pipeline_jobs
          WHERE project_ref = ${projectRef} AND status IN ('failed', 'quarantined')
          ORDER BY updated_at DESC
          LIMIT ${bounded}
        `;
        return (rows as unknown as Array<Record<string, unknown>>).map((r) => ({
          subsystem: "media" as const,
          job_id: String(r["id"]),
          status: String(r["status"]),
          summary: `${String(r["source_bucket"])}/${String(r["source_path"])}`,
          error_message: typeof r["error_message"] === "string" ? r["error_message"] : null,
          timestamp: new Date(r["updated_at"] as string | number | Date).toISOString(),
        }));
      }),
      safeQuery(async () => {
        const rows = await this.db`
          SELECT id, direction, schema_name, table_name, format, status, error_message, updated_at
          FROM project_tabular_jobs
          WHERE project_ref = ${projectRef} AND status = 'failed'
          ORDER BY updated_at DESC
          LIMIT ${bounded}
        `;
        return (rows as unknown as Array<Record<string, unknown>>).map((r) => ({
          subsystem: "tabular" as const,
          job_id: String(r["id"]),
          status: String(r["status"]),
          summary: `${String(r["direction"])} ${String(r["schema_name"])}.${String(r["table_name"])} (${String(r["format"])})`,
          error_message: typeof r["error_message"] === "string" ? r["error_message"] : null,
          timestamp: new Date(r["updated_at"] as string | number | Date).toISOString(),
        }));
      }),
      safeQuery(async () => {
        const rows = await this.db`
          SELECT id, provider, event_type, status, error_message, received_at
          FROM project_inbound_webhook_events
          WHERE project_ref = ${projectRef} AND status = 'failed'
          ORDER BY received_at DESC
          LIMIT ${bounded}
        `;
        return (rows as unknown as Array<Record<string, unknown>>).map((r) => ({
          subsystem: "inbound_webhook" as const,
          job_id: String(r["id"]),
          status: String(r["status"]),
          summary: `${String(r["provider"])}: ${String(r["event_type"])}`,
          error_message: typeof r["error_message"] === "string" ? r["error_message"] : null,
          timestamp: new Date(r["received_at"] as string | number | Date).toISOString(),
        }));
      }),
      safeQuery(async () => {
        const rows = await this.db`
          SELECT id, from_address, subject, status, error_message, updated_at
          FROM project_inbound_emails
          WHERE project_ref = ${projectRef} AND status IN ('failed', 'quarantined')
          ORDER BY updated_at DESC
          LIMIT ${bounded}
        `;
        return (rows as unknown as Array<Record<string, unknown>>).map((r) => ({
          subsystem: "inbound_email" as const,
          job_id: String(r["id"]),
          status: String(r["status"]),
          summary: `${String(r["from_address"])}: ${String(r["subject"] ?? "")}`,
          error_message: typeof r["error_message"] === "string" ? r["error_message"] : null,
          timestamp: new Date(r["updated_at"] as string | number | Date).toISOString(),
        }));
      }),
    ]);

    return [...mediaRows, ...tabularRows, ...webhookRows, ...inboundEmailRows]
      .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
      .slice(0, bounded);
  }

  async replayFailedJob(
    projectRef: string,
    input: { subsystem: "media" | "tabular" | "inbound_webhook" | "inbound_email"; job_id: string },
  ): Promise<{ replayed: boolean; subsystem: string; job_id: string; status: string }> {
    await this.getProjectOrThrow(projectRef);
    const jobId = input.job_id?.trim();
    if (!jobId) {
      throw new ValidationError("replay requires non-empty job_id");
    }

    if (input.subsystem === "inbound_webhook") {
      if (this.deps.replayInboundWebhook) {
        await this.deps.replayInboundWebhook(projectRef, jobId);
      } else {
        await inboundWebhookService.replayEvent(projectRef, jobId);
      }
      return { replayed: true, subsystem: "inbound_webhook", job_id: jobId, status: "queued" };
    }

    if (input.subsystem === "inbound_email") {
      if (this.deps.replayInboundEmail) {
        await this.deps.replayInboundEmail(projectRef, jobId);
      } else if (this.deps.db) {
        const rows = await this.db`
          UPDATE project_inbound_emails
          SET status = 'queued', error_message = NULL, updated_at = NOW()
          WHERE project_ref = ${projectRef} AND id = ${jobId}
          RETURNING id
        `;
        if (rows.length === 0) throw new NotFoundError("Inbound email", jobId);
      } else {
        await inboundEmailService.replayEmail(projectRef, jobId);
      }
      return { replayed: true, subsystem: "inbound_email", job_id: jobId, status: "queued" };
    }

    if (input.subsystem === "media") {
      const rows = await this.db`
        UPDATE project_media_pipeline_jobs
        SET status = 'queued', error_message = NULL, updated_at = NOW(), completed_at = NULL
        WHERE project_ref = ${projectRef} AND id = ${jobId}
        RETURNING id
      `;
      if (rows.length === 0) throw new NotFoundError("Media pipeline job", jobId);
      return { replayed: true, subsystem: "media", job_id: jobId, status: "queued" };
    }

    if (input.subsystem === "tabular") {
      const rows = await this.db`
        UPDATE project_tabular_jobs
        SET status = 'queued', error_message = NULL, updated_at = NOW(), completed_at = NULL
        WHERE project_ref = ${projectRef} AND id = ${jobId}
        RETURNING id
      `;
      if (rows.length === 0) throw new NotFoundError("Tabular job", jobId);
      return { replayed: true, subsystem: "tabular", job_id: jobId, status: "queued" };
    }

    throw new ValidationError(`Unsupported replay subsystem: ${String(input.subsystem)}`);
  }

  async getOverview(projectRef: string): Promise<{
    project_ref: string;
    process_role: ManagementProcessRole;
    policy: ProjectPlatformGovernancePolicy;
    circuits: CircuitSnapshot[];
    daily_usage: DailyCapabilityUsageRow[];
    snapshots: Record<string, unknown>;
  }> {
    const project = await this.getProjectOrThrow(projectRef);
    const projectConfig = normalizeProjectConfig(project.config);
    const [policy, dailyUsage, failedJobs, browserStatus] = await Promise.all([
      this.getPolicy(projectRef),
      this.getDailyUsage(projectRef),
      this.listFailedJobs(projectRef, 20),
      (this.deps.browserPoolStatus
        ? this.deps.browserPoolStatus(projectRef)
        : browserRenderService.getPoolStatus(projectRef)
      ).catch(() => null),
    ]);

    const safeCount = async (queryFn: () => Promise<number>): Promise<number> => {
      try {
        return await queryFn();
      } catch {
        return 0;
      }
    };

    const [inboxCount, deviceCount, flagCount, auditSinkCount] = await Promise.all([
      safeCount(async () => {
        const rows = await this.db`SELECT COUNT(*)::int AS count FROM project_notification_inbox WHERE project_ref = ${projectRef}`;
        return Number((rows[0] as Record<string, unknown> | undefined)?.["count"] ?? 0);
      }),
      safeCount(async () => {
        const rows = await this.db`SELECT COUNT(*)::int AS count FROM project_notification_devices WHERE project_ref = ${projectRef} AND revoked_at IS NULL`;
        return Number((rows[0] as Record<string, unknown> | undefined)?.["count"] ?? 0);
      }),
      safeCount(async () => {
        const rows = await this.db`SELECT COUNT(*)::int AS count FROM project_feature_flags WHERE project_ref = ${projectRef}`;
        return Number((rows[0] as Record<string, unknown> | undefined)?.["count"] ?? 0);
      }),
      safeCount(async () => {
        const rows = await this.db`SELECT COUNT(*)::int AS count FROM project_audit_sinks WHERE project_ref = ${projectRef} AND enabled = true`;
        return Number((rows[0] as Record<string, unknown> | undefined)?.["count"] ?? 0);
      }),
    ]);

    const aiConfig = (projectConfig["ai_gateway"] as Record<string, unknown> | undefined) ?? {};
    const postprocessConfig = (projectConfig["storage_postprocess"] as Record<string, unknown> | undefined) ?? {};

    const circuits = this.distributedState
      ? await this.distributedState.snapshotCircuits(projectRef, GOVERNED_PLATFORM_CAPABILITIES, this.nowMs())
      : this.circuitBreaker.snapshotForProject(projectRef, this.nowMs());

    return {
      project_ref: projectRef,
      process_role: getActiveProcessRole(),
      policy,
      circuits,
      daily_usage: dailyUsage,
      snapshots: {
        failed_jobs_count: failedJobs.length,
        failed_jobs_preview: failedJobs.slice(0, 5),
        dev_inbox_count: inboxCount,
        push_devices_active: deviceCount,
        feature_flags_count: flagCount,
        audit_sinks_enabled: auditSinkCount,
        browser_pool: browserStatus,
        ai_bridges: {
          redact_pii: Boolean(aiConfig["redact_pii"]),
          metering_feature_key: aiConfig["metering_feature_key"] ?? null,
          metering_enforce_entitlement: Boolean(aiConfig["metering_enforce_entitlement"]),
        },
        storage_bridges: {
          auto_ingest_search_collection: postprocessConfig["auto_ingest_search_collection"] ?? null,
        },
      },
    };
  }
}

export const platformGovernanceService = new PlatformGovernanceService();
