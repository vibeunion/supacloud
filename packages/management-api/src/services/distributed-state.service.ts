import { randomUUID } from "node:crypto";
import type { SQL } from "bun";
import { sql } from "../db";
import { AppError } from "../utils/errors";
import type { CircuitBreakerState, CircuitSnapshot } from "./platform-governance.service";

export interface DistributedCircuitCheck {
  allowed: boolean;
  state: CircuitBreakerState;
  retryAfterMs: number;
  reason: string | null;
}

export interface DistributedConcurrencyStatus {
  global_active: number;
  max_global_concurrent: number;
  max_per_project_concurrent: number;
  project_active: number;
}

export interface DistributedGovernanceStateStore {
  canExecuteCircuit(
    projectRef: string,
    capability: string,
    nowMs?: number,
  ): Promise<DistributedCircuitCheck>;
  recordCircuitSuccess(projectRef: string, capability: string): Promise<void>;
  recordCircuitFailure(
    projectRef: string,
    capability: string,
    options: { threshold: number; cooldownMs: number; reason?: string; nowMs?: number },
  ): Promise<CircuitSnapshot>;
  tripCircuit(
    projectRef: string,
    capability: string,
    options?: { cooldownMs?: number; reason?: string; nowMs?: number },
  ): Promise<CircuitSnapshot>;
  resetCircuit(projectRef: string, capability: string, nowMs?: number): Promise<CircuitSnapshot>;
  snapshotCircuits(
    projectRef: string,
    capabilities: readonly string[],
    nowMs?: number,
  ): Promise<CircuitSnapshot[]>;

  consumeRpmSlot(
    projectRef: string,
    capability: string,
    limit: number,
    nowMs?: number,
  ): Promise<{ allowed: boolean; count: number }>;

  acquireConcurrencyLease(input: {
    poolKey: string;
    projectRef: string;
    maxGlobal: number;
    maxPerProject: number;
    ttlMs?: number;
    nowMs?: number;
  }): Promise<{ leaseId: string; release: () => Promise<void> }>;
  releaseConcurrencyLease(poolKey: string, leaseId: string): Promise<void>;
  getConcurrencyStatus(input: {
    poolKey: string;
    projectRef?: string;
    maxGlobal: number;
    maxPerProject: number;
    nowMs?: number;
  }): Promise<DistributedConcurrencyStatus>;
}

interface MemoryCircuitRow {
  state: CircuitBreakerState;
  consecutiveFailures: number;
  openedAtMs: number | null;
  cooldownMs: number;
  lastReason: string | null;
}

interface MemoryLease {
  leaseId: string;
  poolKey: string;
  projectRef: string;
  expiresAtMs: number;
}

export class InMemoryDistributedStateStore implements DistributedGovernanceStateStore {
  private readonly circuits = new Map<string, MemoryCircuitRow>();
  private readonly rpmBuckets = new Map<string, number[]>();
  private readonly leases = new Map<string, MemoryLease>();

  private circuitKey(projectRef: string, capability: string): string {
    return `${projectRef}:${capability}`;
  }

  private pruneLeases(nowMs: number): void {
    for (const [key, lease] of this.leases.entries()) {
      if (lease.expiresAtMs <= nowMs) {
        this.leases.delete(key);
      }
    }
  }

  async canExecuteCircuit(
    projectRef: string,
    capability: string,
    nowMs = Date.now(),
  ): Promise<DistributedCircuitCheck> {
    const rec = this.circuits.get(this.circuitKey(projectRef, capability));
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

  async recordCircuitSuccess(projectRef: string, capability: string): Promise<void> {
    const rec = this.circuits.get(this.circuitKey(projectRef, capability));
    if (!rec) return;
    rec.state = "closed";
    rec.consecutiveFailures = 0;
    rec.openedAtMs = null;
    rec.lastReason = null;
  }

  async recordCircuitFailure(
    projectRef: string,
    capability: string,
    options: { threshold: number; cooldownMs: number; reason?: string; nowMs?: number },
  ): Promise<CircuitSnapshot> {
    const nowMs = options.nowMs ?? Date.now();
    const threshold = Math.max(1, Math.trunc(options.threshold));
    const cooldownMs = Math.max(1_000, Math.trunc(options.cooldownMs));
    const key = this.circuitKey(projectRef, capability);
    const rec: MemoryCircuitRow = this.circuits.get(key) ?? {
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
    this.circuits.set(key, rec);
    return this.buildSnapshot(projectRef, capability, nowMs);
  }

  async tripCircuit(
    projectRef: string,
    capability: string,
    options: { cooldownMs?: number; reason?: string; nowMs?: number } = {},
  ): Promise<CircuitSnapshot> {
    const nowMs = options.nowMs ?? Date.now();
    const cooldownMs = Math.max(1_000, Math.trunc(options.cooldownMs ?? 30_000));
    const key = this.circuitKey(projectRef, capability);
    const prev = this.circuits.get(key);
    this.circuits.set(key, {
      state: "open",
      consecutiveFailures: Math.max(1, prev?.consecutiveFailures ?? 1),
      openedAtMs: nowMs,
      cooldownMs,
      lastReason: options.reason ?? "Manually tripped by operator",
    });
    return this.buildSnapshot(projectRef, capability, nowMs);
  }

  async resetCircuit(projectRef: string, capability: string, nowMs = Date.now()): Promise<CircuitSnapshot> {
    this.circuits.delete(this.circuitKey(projectRef, capability));
    return this.buildSnapshot(projectRef, capability, nowMs);
  }

  private async buildSnapshot(
    projectRef: string,
    capability: string,
    nowMs: number,
  ): Promise<CircuitSnapshot> {
    const check = await this.canExecuteCircuit(projectRef, capability, nowMs);
    const rec = this.circuits.get(this.circuitKey(projectRef, capability));
    return {
      capability: capability as CircuitSnapshot["capability"],
      state: check.state,
      consecutive_failures: rec?.consecutiveFailures ?? 0,
      opened_at: rec?.openedAtMs ? new Date(rec.openedAtMs).toISOString() : null,
      retry_after_ms: check.retryAfterMs,
      last_reason: rec?.lastReason ?? null,
    };
  }

  async snapshotCircuits(
    projectRef: string,
    capabilities: readonly string[],
    nowMs = Date.now(),
  ): Promise<CircuitSnapshot[]> {
    return await Promise.all(
      capabilities.map((cap) => this.buildSnapshot(projectRef, cap, nowMs)),
    );
  }

  async consumeRpmSlot(
    projectRef: string,
    capability: string,
    limit: number,
    nowMs = Date.now(),
  ): Promise<{ allowed: boolean; count: number }> {
    const key = this.circuitKey(projectRef, capability);
    const cutoff = nowMs - 60_000;
    const active = (this.rpmBuckets.get(key) ?? []).filter((ts) => ts >= cutoff);
    if (active.length >= limit) {
      this.rpmBuckets.set(key, active);
      return { allowed: false, count: active.length };
    }
    active.push(nowMs);
    this.rpmBuckets.set(key, active);
    return { allowed: true, count: active.length };
  }

  async acquireConcurrencyLease(input: {
    poolKey: string;
    projectRef: string;
    maxGlobal: number;
    maxPerProject: number;
    ttlMs?: number;
    nowMs?: number;
  }): Promise<{ leaseId: string; release: () => Promise<void> }> {
    const nowMs = input.nowMs ?? Date.now();
    this.pruneLeases(nowMs);

    let globalActive = 0;
    let projectActive = 0;
    for (const lease of this.leases.values()) {
      if (lease.poolKey !== input.poolKey) continue;
      globalActive += 1;
      if (lease.projectRef === input.projectRef) projectActive += 1;
    }

    if (globalActive >= input.maxGlobal) {
      throw new AppError(
        `Distributed concurrency pool '${input.poolKey}' saturated (${globalActive}/${input.maxGlobal} active)`,
        429,
        "BROWSER_POOL_EXHAUSTED",
      );
    }
    if (projectActive >= input.maxPerProject) {
      throw new AppError(
        `Project concurrency limit exceeded for '${input.poolKey}' (${projectActive}/${input.maxPerProject})`,
        429,
        "BROWSER_PROJECT_CONCURRENCY_EXCEEDED",
      );
    }

    const leaseId = randomUUID();
    const ttlMs = Math.max(1_000, Math.trunc(input.ttlMs ?? 60_000));
    this.leases.set(`${input.poolKey}:${leaseId}`, {
      leaseId,
      poolKey: input.poolKey,
      projectRef: input.projectRef,
      expiresAtMs: nowMs + ttlMs,
    });
    return {
      leaseId,
      release: async () => {
        await this.releaseConcurrencyLease(input.poolKey, leaseId);
      },
    };
  }

  async releaseConcurrencyLease(poolKey: string, leaseId: string): Promise<void> {
    this.leases.delete(`${poolKey}:${leaseId}`);
  }

  async getConcurrencyStatus(input: {
    poolKey: string;
    projectRef?: string;
    maxGlobal: number;
    maxPerProject: number;
    nowMs?: number;
  }): Promise<DistributedConcurrencyStatus> {
    const nowMs = input.nowMs ?? Date.now();
    this.pruneLeases(nowMs);
    let globalActive = 0;
    let projectActive = 0;
    for (const lease of this.leases.values()) {
      if (lease.poolKey !== input.poolKey) continue;
      globalActive += 1;
      if (input.projectRef && lease.projectRef === input.projectRef) {
        projectActive += 1;
      }
    }
    return {
      global_active: globalActive,
      max_global_concurrent: input.maxGlobal,
      max_per_project_concurrent: input.maxPerProject,
      project_active: projectActive,
    };
  }
}

export class PostgresDistributedStateStore implements DistributedGovernanceStateStore {
  private readonly schemaReadyByDb = new WeakMap<object, Promise<void>>();
  private readonly db: SQL;

  constructor(db: SQL = sql) {
    this.db = db;
  }

  async ensureSchema(): Promise<void> {
    const existing = this.schemaReadyByDb.get(this.db);
    if (existing) {
      await existing;
      return;
    }
    const init = this.db.unsafe(`
      CREATE UNLOGGED TABLE IF NOT EXISTS platform_circuit_states (
        project_ref text NOT NULL,
        capability text NOT NULL,
        state text NOT NULL DEFAULT 'closed',
        consecutive_failures integer NOT NULL DEFAULT 0,
        opened_at_ms bigint,
        cooldown_ms integer NOT NULL DEFAULT 30000,
        last_reason text,
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY (project_ref, capability)
      );

      CREATE UNLOGGED TABLE IF NOT EXISTS platform_rpm_windows (
        project_ref text NOT NULL,
        capability text NOT NULL,
        window_bucket bigint NOT NULL,
        request_count integer NOT NULL DEFAULT 0,
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY (project_ref, capability, window_bucket)
      );

      CREATE UNLOGGED TABLE IF NOT EXISTS platform_concurrency_leases (
        pool_key text NOT NULL,
        lease_id text NOT NULL,
        project_ref text NOT NULL,
        expires_at_ms bigint NOT NULL,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY (pool_key, lease_id)
      );
      CREATE INDEX IF NOT EXISTS idx_platform_concurrency_leases_pool
        ON platform_concurrency_leases (pool_key, project_ref, expires_at_ms);
    `).then(() => undefined).catch((err: unknown) => {
      this.schemaReadyByDb.delete(this.db);
      throw err;
    });
    this.schemaReadyByDb.set(this.db, init);
    await init;
  }

  async canExecuteCircuit(
    projectRef: string,
    capability: string,
    nowMs = Date.now(),
  ): Promise<DistributedCircuitCheck> {
    await this.ensureSchema();
    const rows = await this.db`
      SELECT state, opened_at_ms, cooldown_ms, last_reason
      FROM platform_circuit_states
      WHERE project_ref = ${projectRef} AND capability = ${capability}
      LIMIT 1
    `;
    const row = rows[0] as Record<string, unknown> | undefined;
    if (!row || row["state"] === "closed") {
      return { allowed: true, state: "closed", retryAfterMs: 0, reason: null };
    }
    const state = String(row["state"]) as CircuitBreakerState;
    const openedAtMs = row["opened_at_ms"] !== null && row["opened_at_ms"] !== undefined
      ? Number(row["opened_at_ms"])
      : null;
    const cooldownMs = Number(row["cooldown_ms"] ?? 30_000);
    const reason = typeof row["last_reason"] === "string" ? row["last_reason"] : null;

    if (state === "open") {
      const elapsed = openedAtMs !== null ? nowMs - openedAtMs : 0;
      if (elapsed >= cooldownMs) {
        await this.db`
          UPDATE platform_circuit_states
          SET state = 'half_open', updated_at = clock_timestamp()
          WHERE project_ref = ${projectRef} AND capability = ${capability} AND state = 'open'
        `;
        return { allowed: true, state: "half_open", retryAfterMs: 0, reason };
      }
      return {
        allowed: false,
        state: "open",
        retryAfterMs: Math.max(1, cooldownMs - elapsed),
        reason,
      };
    }
    return { allowed: true, state: "half_open", retryAfterMs: 0, reason };
  }

  async recordCircuitSuccess(projectRef: string, capability: string): Promise<void> {
    await this.ensureSchema();
    await this.db`
      DELETE FROM platform_circuit_states
      WHERE project_ref = ${projectRef} AND capability = ${capability}
    `;
  }

  async recordCircuitFailure(
    projectRef: string,
    capability: string,
    options: { threshold: number; cooldownMs: number; reason?: string; nowMs?: number },
  ): Promise<CircuitSnapshot> {
    await this.ensureSchema();
    const nowMs = options.nowMs ?? Date.now();
    const threshold = Math.max(1, Math.trunc(options.threshold));
    const cooldownMs = Math.max(1_000, Math.trunc(options.cooldownMs));
    const reason = options.reason ?? null;

    const rows = await this.db`
      INSERT INTO platform_circuit_states (
        project_ref, capability, state, consecutive_failures, opened_at_ms, cooldown_ms, last_reason, updated_at
      )
      VALUES (
        ${projectRef},
        ${capability},
        ${1 >= threshold ? "open" : "closed"},
        1,
        ${1 >= threshold ? nowMs : null},
        ${cooldownMs},
        ${reason},
        clock_timestamp()
      )
      ON CONFLICT (project_ref, capability)
      DO UPDATE SET
        consecutive_failures = platform_circuit_states.consecutive_failures + 1,
        cooldown_ms = EXCLUDED.cooldown_ms,
        last_reason = COALESCE(EXCLUDED.last_reason, platform_circuit_states.last_reason),
        state = CASE
          WHEN platform_circuit_states.state = 'half_open'
            OR (platform_circuit_states.consecutive_failures + 1) >= ${threshold}
          THEN 'open'
          ELSE 'closed'
        END,
        opened_at_ms = CASE
          WHEN platform_circuit_states.state = 'half_open'
            OR (platform_circuit_states.consecutive_failures + 1) >= ${threshold}
          THEN ${nowMs}
          ELSE platform_circuit_states.opened_at_ms
        END,
        updated_at = clock_timestamp()
      RETURNING *
    `;
    const row = (rows[0] as Record<string, unknown>) ?? {};
    return this.rowToSnapshot(capability, row, nowMs);
  }

  async tripCircuit(
    projectRef: string,
    capability: string,
    options: { cooldownMs?: number; reason?: string; nowMs?: number } = {},
  ): Promise<CircuitSnapshot> {
    await this.ensureSchema();
    const nowMs = options.nowMs ?? Date.now();
    const cooldownMs = Math.max(1_000, Math.trunc(options.cooldownMs ?? 30_000));
    const reason = options.reason ?? "Manually tripped by operator";
    const rows = await this.db`
      INSERT INTO platform_circuit_states (
        project_ref, capability, state, consecutive_failures, opened_at_ms, cooldown_ms, last_reason, updated_at
      )
      VALUES (${projectRef}, ${capability}, 'open', 1, ${nowMs}, ${cooldownMs}, ${reason}, clock_timestamp())
      ON CONFLICT (project_ref, capability)
      DO UPDATE SET
        state = 'open',
        consecutive_failures = GREATEST(1, platform_circuit_states.consecutive_failures),
        opened_at_ms = EXCLUDED.opened_at_ms,
        cooldown_ms = EXCLUDED.cooldown_ms,
        last_reason = EXCLUDED.last_reason,
        updated_at = clock_timestamp()
      RETURNING *
    `;
    return this.rowToSnapshot(capability, (rows[0] as Record<string, unknown>) ?? {}, nowMs);
  }

  async resetCircuit(projectRef: string, capability: string, nowMs = Date.now()): Promise<CircuitSnapshot> {
    await this.ensureSchema();
    await this.db`
      DELETE FROM platform_circuit_states
      WHERE project_ref = ${projectRef} AND capability = ${capability}
    `;
    return {
      capability: capability as CircuitSnapshot["capability"],
      state: "closed",
      consecutive_failures: 0,
      opened_at: null,
      retry_after_ms: 0,
      last_reason: null,
    };
  }

  private rowToSnapshot(
    capability: string,
    row: Record<string, unknown> | undefined,
    nowMs: number,
  ): CircuitSnapshot {
    if (!row) {
      return {
        capability: capability as CircuitSnapshot["capability"],
        state: "closed",
        consecutive_failures: 0,
        opened_at: null,
        retry_after_ms: 0,
        last_reason: null,
      };
    }
    const rawState = String(row["state"] ?? "closed") as CircuitBreakerState;
    const openedAtMs = row["opened_at_ms"] !== null && row["opened_at_ms"] !== undefined
      ? Number(row["opened_at_ms"])
      : null;
    const cooldownMs = Number(row["cooldown_ms"] ?? 30_000);
    let effectiveState = rawState;
    let retryAfterMs = 0;
    if (rawState === "open" && openedAtMs !== null) {
      const elapsed = nowMs - openedAtMs;
      if (elapsed >= cooldownMs) {
        effectiveState = "half_open";
      } else {
        retryAfterMs = Math.max(1, cooldownMs - elapsed);
      }
    }
    return {
      capability: capability as CircuitSnapshot["capability"],
      state: effectiveState,
      consecutive_failures: Number(row["consecutive_failures"] ?? 0),
      opened_at: openedAtMs !== null ? new Date(openedAtMs).toISOString() : null,
      retry_after_ms: retryAfterMs,
      last_reason: typeof row["last_reason"] === "string" ? row["last_reason"] : null,
    };
  }

  async snapshotCircuits(
    projectRef: string,
    capabilities: readonly string[],
    nowMs = Date.now(),
  ): Promise<CircuitSnapshot[]> {
    await this.ensureSchema();
    const rows = await this.db`
      SELECT *
      FROM platform_circuit_states
      WHERE project_ref = ${projectRef}
    `;
    const byCap = new Map<string, Record<string, unknown>>();
    for (const r of rows as unknown as Array<Record<string, unknown>>) {
      byCap.set(String(r["capability"]), r);
    }
    return capabilities.map((cap) => this.rowToSnapshot(cap, byCap.get(cap), nowMs));
  }

  async consumeRpmSlot(
    projectRef: string,
    capability: string,
    limit: number,
    nowMs = Date.now(),
  ): Promise<{ allowed: boolean; count: number }> {
    await this.ensureSchema();
    const currentBucket = Math.floor(nowMs / 60_000);
    // Prune windows older than 2 buckets lazily
    await this.db`
      DELETE FROM platform_rpm_windows
      WHERE project_ref = ${projectRef}
        AND capability = ${capability}
        AND window_bucket < ${currentBucket - 2}
    `.catch(() => undefined);

    const rows = await this.db`
      INSERT INTO platform_rpm_windows (project_ref, capability, window_bucket, request_count, updated_at)
      VALUES (${projectRef}, ${capability}, ${currentBucket}, 1, clock_timestamp())
      ON CONFLICT (project_ref, capability, window_bucket)
      DO UPDATE SET
        request_count = CASE
          WHEN platform_rpm_windows.request_count < ${limit}
          THEN platform_rpm_windows.request_count + 1
          ELSE platform_rpm_windows.request_count
        END,
        updated_at = clock_timestamp()
      RETURNING request_count, (xmax = 0 OR request_count <= ${limit}) AS incremented
    `;
    const row = (rows[0] as Record<string, unknown> | undefined) ?? {};
    const count = Number(row["request_count"] ?? 1);
    const incremented = Boolean(row["incremented"]);
    if (!incremented && count >= limit) {
      return { allowed: false, count };
    }
    return { allowed: count <= limit, count };
  }

  async acquireConcurrencyLease(input: {
    poolKey: string;
    projectRef: string;
    maxGlobal: number;
    maxPerProject: number;
    ttlMs?: number;
    nowMs?: number;
  }): Promise<{ leaseId: string; release: () => Promise<void> }> {
    await this.ensureSchema();
    const nowMs = input.nowMs ?? Date.now();
    const ttlMs = Math.max(1_000, Math.trunc(input.ttlMs ?? 60_000));
    const expiresAtMs = nowMs + ttlMs;
    const leaseId = randomUUID();

    await this.db`
      DELETE FROM platform_concurrency_leases
      WHERE pool_key = ${input.poolKey} AND expires_at_ms <= ${nowMs}
    `;

    const countRows = await this.db`
      SELECT
        COUNT(*)::int AS global_active,
        COUNT(*) FILTER (WHERE project_ref = ${input.projectRef})::int AS project_active
      FROM platform_concurrency_leases
      WHERE pool_key = ${input.poolKey} AND expires_at_ms > ${nowMs}
    `;
    const counts = (countRows[0] as Record<string, unknown> | undefined) ?? {};
    const globalActive = Number(counts["global_active"] ?? 0);
    const projectActive = Number(counts["project_active"] ?? 0);

    if (globalActive >= input.maxGlobal) {
      throw new AppError(
        `Distributed concurrency pool '${input.poolKey}' saturated (${globalActive}/${input.maxGlobal} active)`,
        429,
        "BROWSER_POOL_EXHAUSTED",
      );
    }
    if (projectActive >= input.maxPerProject) {
      throw new AppError(
        `Project concurrency limit exceeded for '${input.poolKey}' (${projectActive}/${input.maxPerProject})`,
        429,
        "BROWSER_PROJECT_CONCURRENCY_EXCEEDED",
      );
    }

    await this.db`
      INSERT INTO platform_concurrency_leases (pool_key, lease_id, project_ref, expires_at_ms)
      VALUES (${input.poolKey}, ${leaseId}, ${input.projectRef}, ${expiresAtMs})
    `;

    return {
      leaseId,
      release: async () => {
        await this.releaseConcurrencyLease(input.poolKey, leaseId);
      },
    };
  }

  async releaseConcurrencyLease(poolKey: string, leaseId: string): Promise<void> {
    await this.ensureSchema();
    await this.db`
      DELETE FROM platform_concurrency_leases
      WHERE pool_key = ${poolKey} AND lease_id = ${leaseId}
    `.catch(() => undefined);
  }

  async getConcurrencyStatus(input: {
    poolKey: string;
    projectRef?: string;
    maxGlobal: number;
    maxPerProject: number;
    nowMs?: number;
  }): Promise<DistributedConcurrencyStatus> {
    await this.ensureSchema();
    const nowMs = input.nowMs ?? Date.now();
    await this.db`
      DELETE FROM platform_concurrency_leases
      WHERE pool_key = ${input.poolKey} AND expires_at_ms <= ${nowMs}
    `.catch(() => undefined);

    const rows = await this.db`
      SELECT
        COUNT(*)::int AS global_active,
        COUNT(*) FILTER (WHERE project_ref = ${input.projectRef ?? ""})::int AS project_active
      FROM platform_concurrency_leases
      WHERE pool_key = ${input.poolKey} AND expires_at_ms > ${nowMs}
    `;
    const row = (rows[0] as Record<string, unknown> | undefined) ?? {};
    return {
      global_active: Number(row["global_active"] ?? 0),
      max_global_concurrent: input.maxGlobal,
      max_per_project_concurrent: input.maxPerProject,
      project_active: input.projectRef ? Number(row["project_active"] ?? 0) : 0,
    };
  }
}

export function resolveDefaultDistributedStateStore(): DistributedGovernanceStateStore | undefined {
  return process.env.SUPACLOUD_DISTRIBUTED_STATE === "postgres"
    ? new PostgresDistributedStateStore()
    : undefined;
}
