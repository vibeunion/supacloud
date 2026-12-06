import { logger } from "../utils/logger";

export interface ScaleToZeroPolicySnapshot {
  enabled: boolean;
  idle_timeout_minutes: number;
  wake_on_request: boolean;
  state: "active" | "sleeping" | "waking";
  last_activity_at: string | null;
  slept_at: string | null;
  updated_at: string;
}

export interface ScalingRuntimeLifecycleAdapter {
  terminateIdleDbSessions(projectRef: string): Promise<number>;
  countActiveDbQueries(projectRef: string): Promise<number | null>;
  setDatabaseConnectionLimit(projectRef: string, limit: number): Promise<void>;
  pauseTenantRuntime(projectRef: string): Promise<void>;
  resumeTenantRuntime(projectRef: string): Promise<void>;
}

const projectActivityMs = new Map<string, number>();

export function recordProjectActivity(projectRef: string, atMs = Date.now()): void {
  if (!projectRef) return;
  const previous = projectActivityMs.get(projectRef) ?? 0;
  if (atMs > previous) {
    projectActivityMs.set(projectRef, atMs);
  }
}

export function getProjectLastActivityMs(projectRef: string): number | null {
  return projectActivityMs.get(projectRef) ?? null;
}

export function clearProjectActivityForTests(): void {
  projectActivityMs.clear();
}

export function evaluateScaleToZeroIdle(input: {
  policy: ScaleToZeroPolicySnapshot;
  lastMemoryActivityMs: number | null;
  activeDbQueries: number | null;
  nowMs?: number;
}): { shouldSleep: boolean; reason: string; idleMs: number } {
  const nowMs = input.nowMs ?? Date.now();
  if (!input.policy.enabled) {
    return { shouldSleep: false, reason: "disabled", idleMs: 0 };
  }
  if (input.policy.state !== "active") {
    return { shouldSleep: false, reason: `state:${input.policy.state}`, idleMs: 0 };
  }
  if (input.activeDbQueries === null) {
    return { shouldSleep: false, reason: "db_telemetry_unavailable", idleMs: 0 };
  }
  if (input.activeDbQueries > 0) {
    return { shouldSleep: false, reason: "active_db_queries", idleMs: 0 };
  }

  const persistedMs = Date.parse(input.policy.last_activity_at || input.policy.updated_at || "");
  const effectiveLastMs = Math.max(
    input.lastMemoryActivityMs ?? 0,
    Number.isFinite(persistedMs) ? persistedMs : 0,
  );
  if (effectiveLastMs <= 0) {
    return { shouldSleep: false, reason: "missing_activity_baseline", idleMs: 0 };
  }

  const idleMs = Math.max(0, nowMs - effectiveLastMs);
  const timeoutMs = input.policy.idle_timeout_minutes * 60_000;
  if (idleMs < timeoutMs) {
    return { shouldSleep: false, reason: "within_idle_window", idleMs };
  }
  return { shouldSleep: true, reason: "idle_timeout_exceeded", idleMs };
}

const defaultLifecycleAdapter: ScalingRuntimeLifecycleAdapter = {
  async terminateIdleDbSessions(projectRef: string): Promise<number> {
    try {
      const { sql, resolveDbName } = await import("../db");
      const dbName = await resolveDbName(projectRef);
      const rows = await sql`
        SELECT pg_terminate_backend(pid) AS terminated
        FROM pg_stat_activity
        WHERE datname = ${dbName}
          AND pid <> pg_backend_pid()
          AND state = 'idle'
          AND usename NOT IN ('postgres', 'supabase_admin', 'supabase_auth_admin')
      ` as Array<{ terminated?: boolean }>;
      return rows.filter((row) => row.terminated === true).length;
    } catch (error: unknown) {
      logger.warn(`[ScaleToZero] Failed to terminate idle DB sessions for ${projectRef}`, {
        error: error instanceof Error ? error.message : String(error),
      });
      return 0;
    }
  },

  async countActiveDbQueries(projectRef: string): Promise<number | null> {
    try {
      const { sql, resolveDbName } = await import("../db");
      const dbName = await resolveDbName(projectRef);
      const rows = await sql`
        SELECT COUNT(*)::int AS active_count
        FROM pg_stat_activity
        WHERE datname = ${dbName}
          AND pid <> pg_backend_pid()
          AND state IS DISTINCT FROM 'idle'
          AND usename NOT IN ('postgres', 'supabase_admin', 'supabase_auth_admin')
      ` as Array<{ active_count?: number }>;
      const count = Number(rows[0]?.active_count ?? 0);
      return Number.isFinite(count) ? count : 0;
    } catch (error: unknown) {
      logger.warn(`[ScaleToZero] Failed to inspect active DB queries for ${projectRef}`, {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  },

  async setDatabaseConnectionLimit(projectRef: string, limit: number): Promise<void> {
    if (limit !== -1 && (!Number.isInteger(limit) || limit < 0 || limit > 100_000)) {
      throw new Error(`Invalid database connection limit: ${limit}`);
    }
    try {
      const { sql, resolveDbName } = await import("../db");
      const dbName = await resolveDbName(projectRef);
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(dbName)) {
        throw new Error(`Invalid database identifier: ${dbName}`);
      }
      await sql.unsafe(`ALTER DATABASE "${dbName}" CONNECTION LIMIT ${limit}`);
    } catch (error: unknown) {
      logger.warn(`[ScaleToZero] Failed to set connection limit ${limit} for ${projectRef}`, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  },

  async pauseTenantRuntime(projectRef: string): Promise<void> {
    const { tenantRuntimeService } = await import("./tenant-runtime.service");
    await tenantRuntimeService.setPostrustDesiredState(projectRef, "stopped");
    await tenantRuntimeService.pauseProjectRuntime(projectRef);
  },

  async resumeTenantRuntime(projectRef: string): Promise<void> {
    const { tenantRuntimeService } = await import("./tenant-runtime.service");
    await tenantRuntimeService.setPostrustDesiredState(projectRef, "running");
    await tenantRuntimeService.resumeProjectRuntime(projectRef);
  },
};

let activeLifecycleAdapter: ScalingRuntimeLifecycleAdapter = defaultLifecycleAdapter;

export function getScalingRuntimeLifecycle(): ScalingRuntimeLifecycleAdapter {
  return activeLifecycleAdapter;
}

export function setScalingRuntimeLifecycleForTests(
  adapter?: ScalingRuntimeLifecycleAdapter | null,
): void {
  activeLifecycleAdapter = adapter ?? defaultLifecycleAdapter;
}

export async function ensureProjectAwakeForDirectDb(
  projectRef: string,
): Promise<{ allowed: boolean; woke: boolean; reason?: string }> {
  const { projectRepository } = await import("../repositories/project.repository");
  const { normalizeProjectConfig } = await import("../utils/project-config");
  const { normalizeScaleToZeroPolicy, ScalingService } = await import("./scaling.service");

  const project = await projectRepository.findByRef(projectRef);
  if (!project || project.deleted_at) {
    return { allowed: false, woke: false, reason: "project_not_found" };
  }
  const policy = normalizeScaleToZeroPolicy(normalizeProjectConfig(project.config));
  if (!policy.enabled || policy.state === "active") {
    recordProjectActivity(projectRef);
    return { allowed: true, woke: false };
  }
  if (!policy.wake_on_request) {
    return { allowed: false, woke: false, reason: "PROJECT_SLEEPING" };
  }
  await ScalingService.wakeProject(projectRef);
  return { allowed: true, woke: true };
}
