import { createHash, randomUUID } from "node:crypto";
import type { SQL } from "bun";
import { config } from "../config";
import { sql, type Project } from "../db";
import { projectRepository } from "../repositories/project.repository";
import { NotFoundError, ValidationError } from "../utils/errors";

const DEFAULT_LOCK_TTL_MS = 30_000;
const MAX_LOCK_TTL_MS = 3_600_000;
const DEFAULT_IDEM_TTL_MS = 86_400_000;
const MAX_IDEM_TTL_MS = 30 * 86_400_000;

export interface AcquireLockResult {
  acquired: boolean;
  key: string;
  owner: string | null;
  fencing_token: number | null;
  expires_at: string | null;
  retry_after_ms?: number;
}

export interface IdempotencyBeginResult {
  state: "acquired" | "in_progress" | "replayed" | "mismatch";
  key: string;
  expires_at?: string;
  status_code?: number | null;
  headers?: Record<string, string>;
  body?: unknown;
}

function validateKey(key: string, label: string): string {
  const trimmed = key.trim();
  if (!trimmed || trimmed.length > 512) {
    throw new ValidationError(`${label} must be between 1 and 512 characters`);
  }
  return trimmed;
}

function clampTtl(ttlMs: number | undefined, fallback: number, max: number): number {
  if (typeof ttlMs !== "number" || !Number.isFinite(ttlMs)) return fallback;
  return Math.max(100, Math.min(max, Math.trunc(ttlMs)));
}

export function hashIdempotencyPayload(payload: unknown): string {
  const serialized = typeof payload === "string" ? payload : JSON.stringify(payload ?? null) ?? "null";
  return createHash("sha256").update(serialized).digest("hex");
}

export interface DistributedLockDependencies {
  db?: SQL;
  findProject?: (ref: string) => Promise<Project | null>;
  now?: () => number;
}

export class DistributedLockService {
  private readonly schemaReadyByDb = new WeakMap<object, Promise<void>>();
  private readonly deps: DistributedLockDependencies;

  constructor(deps: DistributedLockDependencies = {}) {
    this.deps = deps;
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

  private async callRustDataGateway<T>(
    projectRef: string,
    subpath: string,
    payload: Record<string, unknown>,
  ): Promise<T | null> {
    if (
      this.deps.db
      || config.dataGatewayEngine !== "rust"
      || !config.pgredisRuntimeInternalToken
    ) {
      return null;
    }
    let response: Response;
    try {
      response = await fetch(
        `http://${config.rustDataGatewayInternal}/v1/projects/${encodeURIComponent(projectRef)}${subpath}`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-supacloud-internal-auth": `Bearer ${config.pgredisRuntimeInternalToken}`,
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(config.pgredisRuntimeInternalTimeoutMs),
        },
      );
    } catch (error) {
      throw new Error(
        `Rust data-gateway lock delegation failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(
        `Rust data-gateway lock delegation failed (${response.status})${detail ? `: ${detail}` : ""}`,
      );
    }
    try {
      return (await response.json()) as T;
    } catch (error) {
      throw new Error(
        `Rust data-gateway lock delegation returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async ensureSchema(): Promise<void> {
    const existing = this.schemaReadyByDb.get(this.db);
    if (existing) {
      await existing;
      return;
    }
    const init = this.db.unsafe(`
      CREATE TABLE IF NOT EXISTS project_distributed_locks (
        project_ref text NOT NULL,
        lock_key text NOT NULL,
        owner text NOT NULL,
        fencing_token bigint NOT NULL DEFAULT 1,
        expires_at timestamptz NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY (project_ref, lock_key)
      );
      CREATE INDEX IF NOT EXISTS idx_proj_distributed_locks_exp
        ON project_distributed_locks (expires_at);

      CREATE TABLE IF NOT EXISTS project_idempotency_keys (
        project_ref text NOT NULL,
        idem_key text NOT NULL,
        request_hash text NOT NULL,
        status text NOT NULL CHECK (status IN ('in_progress', 'completed')),
        status_code integer,
        response_headers jsonb NOT NULL DEFAULT '{}'::jsonb,
        response_body jsonb,
        expires_at timestamptz NOT NULL,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY (project_ref, idem_key)
      );
      CREATE INDEX IF NOT EXISTS idx_proj_idempotency_exp
        ON project_idempotency_keys (expires_at);
    `).then(() => undefined).catch((error: unknown) => {
      this.schemaReadyByDb.delete(this.db);
      throw error;
    });
    this.schemaReadyByDb.set(this.db, init);
    await init;
  }

  async acquire(
    projectRef: string,
    input: { key: string; owner?: string; ttl_ms?: number },
  ): Promise<AcquireLockResult> {
    await this.getProjectOrThrow(projectRef);
    const key = validateKey(input.key, "lock key");
    const owner = input.owner?.trim() || `owner_${randomUUID().replace(/-/g, "")}`;
    const ttlMs = clampTtl(input.ttl_ms, DEFAULT_LOCK_TTL_MS, MAX_LOCK_TTL_MS);
    const delegated = await this.callRustDataGateway<AcquireLockResult>(
      projectRef,
      "/locks/acquire",
      { key, owner, ttl_ms: ttlMs },
    );
    if (delegated) return delegated;
    await this.ensureSchema();
    const now = this.nowMs();
    const expiresAt = new Date(now + ttlMs).toISOString();

    const rows = await this.db`
      INSERT INTO project_distributed_locks (project_ref, lock_key, owner, fencing_token, expires_at, updated_at)
      VALUES (${projectRef}, ${key}, ${owner}, 1, ${expiresAt}::timestamptz, NOW())
      ON CONFLICT (project_ref, lock_key)
      DO UPDATE SET
        owner = EXCLUDED.owner,
        fencing_token = project_distributed_locks.fencing_token + 1,
        expires_at = EXCLUDED.expires_at,
        updated_at = NOW()
      WHERE project_distributed_locks.expires_at <= ${new Date(now).toISOString()}::timestamptz
         OR project_distributed_locks.owner = EXCLUDED.owner
      RETURNING owner, fencing_token, expires_at
    `;

    const row = rows[0] as Record<string, unknown> | undefined;
    if (row) {
      return {
        acquired: true,
        key,
        owner: String(row["owner"]),
        fencing_token: Number(row["fencing_token"]),
        expires_at: new Date(row["expires_at"] as string | number | Date).toISOString(),
      };
    }

    const holderRows = await this.db`
      SELECT owner, expires_at FROM project_distributed_locks
      WHERE project_ref = ${projectRef} AND lock_key = ${key}
      LIMIT 1
    `;
    const holder = holderRows[0] as Record<string, unknown> | undefined;
    const holderExp = holder?.["expires_at"]
      ? new Date(holder["expires_at"] as string | number | Date).toISOString()
      : null;
    const retryAfterMs = holderExp ? Math.max(0, Date.parse(holderExp) - now) : undefined;
    return {
      acquired: false,
      key,
      owner: holder?.["owner"] ? String(holder["owner"]) : null,
      fencing_token: null,
      expires_at: holderExp,
      ...(retryAfterMs !== undefined ? { retry_after_ms: retryAfterMs } : {}),
    };
  }

  async renew(
    projectRef: string,
    input: { key: string; owner: string; ttl_ms?: number },
  ): Promise<AcquireLockResult> {
    await this.getProjectOrThrow(projectRef);
    const key = validateKey(input.key, "lock key");
    const owner = validateKey(input.owner, "lock owner");
    const ttlMs = clampTtl(input.ttl_ms, DEFAULT_LOCK_TTL_MS, MAX_LOCK_TTL_MS);
    const delegated = await this.callRustDataGateway<AcquireLockResult>(
      projectRef,
      "/locks/renew",
      { key, owner, ttl_ms: ttlMs },
    );
    if (delegated) return delegated;
    await this.ensureSchema();
    const now = this.nowMs();
    const expiresAt = new Date(now + ttlMs).toISOString();

    const rows = await this.db`
      UPDATE project_distributed_locks
      SET expires_at = ${expiresAt}::timestamptz, updated_at = NOW()
      WHERE project_ref = ${projectRef}
        AND lock_key = ${key}
        AND owner = ${owner}
        AND expires_at > ${new Date(now).toISOString()}::timestamptz
      RETURNING owner, fencing_token, expires_at
    `;
    const row = rows[0] as Record<string, unknown> | undefined;
    if (!row) {
      return {
        acquired: false,
        key,
        owner: null,
        fencing_token: null,
        expires_at: null,
      };
    }
    return {
      acquired: true,
      key,
      owner: String(row["owner"]),
      fencing_token: Number(row["fencing_token"]),
      expires_at: new Date(row["expires_at"] as string | number | Date).toISOString(),
    };
  }

  async release(
    projectRef: string,
    input: { key: string; owner: string },
  ): Promise<{ released: boolean; key: string }> {
    await this.getProjectOrThrow(projectRef);
    const key = validateKey(input.key, "lock key");
    const owner = validateKey(input.owner, "lock owner");
    const delegated = await this.callRustDataGateway<{ released: boolean; key: string }>(
      projectRef,
      "/locks/release",
      { key, owner },
    );
    if (delegated) return delegated;
    await this.ensureSchema();
    const rows = await this.db`
      DELETE FROM project_distributed_locks
      WHERE project_ref = ${projectRef} AND lock_key = ${key} AND owner = ${owner}
      RETURNING lock_key
    `;
    return { released: rows.length > 0, key };
  }

  async beginIdempotency(
    projectRef: string,
    input: { key: string; request_hash: string; ttl_ms?: number },
  ): Promise<IdempotencyBeginResult> {
    await this.getProjectOrThrow(projectRef);
    const key = validateKey(input.key, "idempotency key");
    const requestHash = validateKey(input.request_hash, "request_hash");
    const ttlMs = clampTtl(input.ttl_ms, DEFAULT_IDEM_TTL_MS, MAX_IDEM_TTL_MS);
    const delegated = await this.callRustDataGateway<IdempotencyBeginResult>(
      projectRef,
      "/idempotency/begin",
      { key, request_hash: requestHash, ttl_ms: ttlMs },
    );
    if (delegated) return delegated;
    await this.ensureSchema();
    const nowIso = new Date(this.nowMs()).toISOString();
    const expiresAt = new Date(this.nowMs() + ttlMs).toISOString();

    await this.db`
      DELETE FROM project_idempotency_keys
      WHERE project_ref = ${projectRef}
        AND idem_key = ${key}
        AND expires_at <= ${nowIso}::timestamptz
    `;

    const inserted = await this.db`
      INSERT INTO project_idempotency_keys (
        project_ref, idem_key, request_hash, status, expires_at
      )
      VALUES (${projectRef}, ${key}, ${requestHash}, 'in_progress', ${expiresAt}::timestamptz)
      ON CONFLICT (project_ref, idem_key) DO NOTHING
      RETURNING expires_at
    `;
    if (inserted[0]) {
      return {
        state: "acquired",
        key,
        expires_at: expiresAt,
      };
    }

    const existingRows = await this.db`
      SELECT request_hash, status, status_code, response_headers, response_body, expires_at
      FROM project_idempotency_keys
      WHERE project_ref = ${projectRef} AND idem_key = ${key}
      LIMIT 1
    `;
    const row = existingRows[0] as Record<string, unknown> | undefined;
    if (!row) {
      return { state: "in_progress", key };
    }
    if (String(row["request_hash"]) !== requestHash) {
      return { state: "mismatch", key };
    }
    if (row["status"] === "in_progress") {
      return {
        state: "in_progress",
        key,
        expires_at: new Date(row["expires_at"] as string | number | Date).toISOString(),
      };
    }
    return {
      state: "replayed",
      key,
      expires_at: new Date(row["expires_at"] as string | number | Date).toISOString(),
      status_code: typeof row["status_code"] === "number" ? row["status_code"] : 200,
      headers: (row["response_headers"] as Record<string, string>) ?? {},
      body: row["response_body"] ?? null,
    };
  }

  async completeIdempotency(
    projectRef: string,
    input: { key: string; status_code: number; headers?: Record<string, string>; body?: unknown },
  ): Promise<{ completed: boolean; key: string }> {
    await this.getProjectOrThrow(projectRef);
    const key = validateKey(input.key, "idempotency key");
    const statusCode = Math.max(100, Math.min(599, Math.trunc(input.status_code)));
    const delegated = await this.callRustDataGateway<{ completed: boolean; key: string }>(
      projectRef,
      "/idempotency/complete",
      {
        key,
        status_code: statusCode,
        ...(input.headers !== undefined ? { headers: input.headers } : {}),
        ...(input.body !== undefined ? { body: input.body } : {}),
      },
    );
    if (delegated) return delegated;
    await this.ensureSchema();
    const rows = await this.db`
      UPDATE project_idempotency_keys
      SET status = 'completed',
          status_code = ${statusCode},
          response_headers = ${JSON.stringify(input.headers ?? {})}::text::jsonb,
          response_body = ${input.body === undefined ? null : JSON.stringify(input.body)}::text::jsonb,
          updated_at = NOW()
      WHERE project_ref = ${projectRef} AND idem_key = ${key}
      RETURNING idem_key
    `;
    return { completed: rows.length > 0, key };
  }

  async failIdempotency(
    projectRef: string,
    input: { key: string },
  ): Promise<{ deleted: boolean; key: string }> {
    await this.getProjectOrThrow(projectRef);
    const key = validateKey(input.key, "idempotency key");
    const delegated = await this.callRustDataGateway<{ deleted: boolean; key: string }>(
      projectRef,
      "/idempotency/fail",
      { key },
    );
    if (delegated) return delegated;
    await this.ensureSchema();
    const rows = await this.db`
      DELETE FROM project_idempotency_keys
      WHERE project_ref = ${projectRef}
        AND idem_key = ${key}
        AND status = 'in_progress'
      RETURNING idem_key
    `;
    return { deleted: rows.length > 0, key };
  }
}

export const distributedLockService = new DistributedLockService();

export const distributedLockInternals = {
  hashIdempotencyPayload,
  validateKey,
  clampTtl,
};
