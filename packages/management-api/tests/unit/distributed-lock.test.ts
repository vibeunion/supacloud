import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import type { Project } from "../../src/db";
import { createProjectLockRoutes } from "../../src/routes/project-locks";
import { DistributedLockService } from "../../src/services/distributed-lock.service";
import { createPlatformCapability } from "../../src/utils/platform-capability";

function makeProject(): Project {
  return {
    id: "proj-lock-1",
    ref: "tenant-lock",
    organization_id: null,
    name: "Lock Project",
    db_name: "supa_tenant_lock",
    db_user: "supa_tenant_lock",
    db_password: "pw",
    jwt_secret: "jwt",
    anon_key: "anon",
    service_role_key: "service",
    s3_bucket: "bucket",
    region: "local",
    status: "active",
    config: {},
    created_at: new Date("2026-01-01T00:00:00Z"),
    updated_at: new Date("2026-01-01T00:00:00Z"),
  };
}

describe("distributed lock and idempotency barrier service", () => {
  test("manages lock leases with monotonic fencing tokens and owner checks, plus full idempotency lifecycle", async () => {
    let clockMs = 1_700_000_000_000;
    const locks = new Map<string, { owner: string; fencing_token: number; expires_at: string }>();
    const idems = new Map<string, {
      request_hash: string;
      status: "in_progress" | "completed";
      status_code: number | null;
      response_headers: Record<string, string>;
      response_body: unknown;
      expires_at: string;
    }>();

    const dbFn = async (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]> => {
      const query = strings.join("?");
      if (query.includes("INSERT INTO project_distributed_locks")) {
        const [project_ref, lock_key, owner, expires_at, nowIso] = values as [string, string, string, string, string];
        const k = `${project_ref}:${lock_key}`;
        const existing = locks.get(k);
        if (!existing || existing.expires_at <= nowIso || existing.owner === owner) {
          const next = {
            owner,
            fencing_token: existing ? existing.fencing_token + 1 : 1,
            expires_at,
          };
          locks.set(k, next);
          return [next];
        }
        return [];
      }
      if (query.includes("SELECT owner, expires_at FROM project_distributed_locks")) {
        const [project_ref, lock_key] = values as [string, string];
        const found = locks.get(`${project_ref}:${lock_key}`);
        return found ? [found] : [];
      }
      if (query.includes("UPDATE project_distributed_locks")) {
        const [expires_at, project_ref, lock_key, owner, nowIso] = values as [string, string, string, string, string];
        const found = locks.get(`${project_ref}:${lock_key}`);
        if (found && found.owner === owner && found.expires_at > nowIso) {
          found.expires_at = expires_at;
          return [found];
        }
        return [];
      }
      if (query.includes("DELETE FROM project_distributed_locks")) {
        const [project_ref, lock_key, owner] = values as [string, string, string];
        const found = locks.get(`${project_ref}:${lock_key}`);
        if (found && found.owner === owner) {
          locks.delete(`${project_ref}:${lock_key}`);
          return [{ lock_key }];
        }
        return [];
      }
      if (query.includes("DELETE FROM project_idempotency_keys") && query.includes("expires_at <=")) {
        const [project_ref, idem_key, nowIso] = values as [string, string, string];
        const found = idems.get(`${project_ref}:${idem_key}`);
        if (found && found.expires_at <= nowIso) idems.delete(`${project_ref}:${idem_key}`);
        return [];
      }
      if (query.includes("INSERT INTO project_idempotency_keys")) {
        const [project_ref, idem_key, request_hash, expires_at] = values as [string, string, string, string];
        const k = `${project_ref}:${idem_key}`;
        if (!idems.has(k)) {
          idems.set(k, {
            request_hash,
            status: "in_progress",
            status_code: null,
            response_headers: {},
            response_body: null,
            expires_at,
          });
          return [{ expires_at }];
        }
        return [];
      }
      if (query.includes("FROM project_idempotency_keys")) {
        const [project_ref, idem_key] = values as [string, string];
        const found = idems.get(`${project_ref}:${idem_key}`);
        return found ? [found] : [];
      }
      if (query.includes("UPDATE project_idempotency_keys")) {
        const [status_code, headersJson, bodyJson, project_ref, idem_key] = values as [
          number,
          string,
          string | null,
          string,
          string,
        ];
        const found = idems.get(`${project_ref}:${idem_key}`);
        if (found) {
          found.status = "completed";
          found.status_code = status_code;
          found.response_headers = JSON.parse(headersJson);
          found.response_body = bodyJson ? JSON.parse(bodyJson) : null;
          return [{ idem_key }];
        }
        return [];
      }
      if (query.includes("DELETE FROM project_idempotency_keys") && query.includes("status = 'in_progress'")) {
        const [project_ref, idem_key] = values as [string, string];
        const found = idems.get(`${project_ref}:${idem_key}`);
        if (found && found.status === "in_progress") {
          idems.delete(`${project_ref}:${idem_key}`);
          return [{ idem_key }];
        }
        return [];
      }
      return [];
    };

    const service = new DistributedLockService({
      db: Object.assign(dbFn, { unsafe: async () => [] }) as unknown as SQL,
      findProject: async () => makeProject(),
      now: () => clockMs,
    });

    const a1 = await service.acquire("tenant-lock", { key: "order:42", owner: "worker-1", ttl_ms: 5_000 });
    expect(a1.acquired).toBe(true);
    expect(a1.fencing_token).toBe(1);

    // Worker 2 contended while lease valid
    const blocked = await service.acquire("tenant-lock", { key: "order:42", owner: "worker-2", ttl_ms: 5_000 });
    expect(blocked.acquired).toBe(false);
    expect(blocked.owner).toBe("worker-1");
    expect(blocked.retry_after_ms).toBe(5_000);

    // Wrong owner cannot renew or release
    expect((await service.renew("tenant-lock", { key: "order:42", owner: "worker-2", ttl_ms: 5_000 })).acquired).toBe(false);
    expect((await service.release("tenant-lock", { key: "order:42", owner: "worker-2" })).released).toBe(false);

    // After lease expires, worker 2 acquires with monotonic fencing_token = 2
    clockMs += 6_000;
    const a2 = await service.acquire("tenant-lock", { key: "order:42", owner: "worker-2", ttl_ms: 5_000 });
    expect(a2.acquired).toBe(true);
    expect(a2.fencing_token).toBe(2);
    expect((await service.release("tenant-lock", { key: "order:42", owner: "worker-2" })).released).toBe(true);

    // Idempotency lifecycle
    const b1 = await service.beginIdempotency("tenant-lock", { key: "pay:1", request_hash: "h1" });
    expect(b1.state).toBe("acquired");
    expect((await service.beginIdempotency("tenant-lock", { key: "pay:1", request_hash: "h1" })).state).toBe("in_progress");
    expect((await service.beginIdempotency("tenant-lock", { key: "pay:1", request_hash: "h2" })).state).toBe("mismatch");

    await service.completeIdempotency("tenant-lock", { key: "pay:1", status_code: 201, body: { orderId: 99 } });
    const replay = await service.beginIdempotency("tenant-lock", { key: "pay:1", request_hash: "h1" });
    expect(replay.state).toBe("replayed");
    expect(replay.status_code).toBe(201);
    expect(replay.body).toEqual({ orderId: 99 });

    // Route capability auth check
    const routes = createProjectLockRoutes({
      service,
      capabilitySecret: "lock-cap-secret",
      requireProject: async () => ({ status: 401, body: { error: "Unauthorized" } }),
    });
    const cap = createPlatformCapability("lock-cap-secret", {
      projectRef: "tenant-lock",
      subject: "fn-checkout",
      scopes: ["locks"],
      ttlMs: 60_000,
    });
    const res = await routes.handle(new Request("http://localhost/v1/projects/tenant-lock/locks/acquire", {
      method: "POST",
      headers: { "content-type": "application/json", "x-supacloud-capability": cap },
      body: JSON.stringify({ key: "route-lock", owner: "fn-1" }),
    }));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { acquired: boolean }).acquired).toBe(true);
  });
  test("binds idempotency response JSON through text so jsonb parameters stay objects", async () => {
    const statements: Array<{ query: string; values: unknown[] }> = [];
    const dbFn = async (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]> => {
      const query = strings.join("?").replaceAll(/\s+/g, " ").trim();
      statements.push({ query, values });
      if (query.includes("UPDATE project_idempotency_keys")) return [{ idem_key: "idem-1" }];
      return [];
    };

    const service = new DistributedLockService({
      db: Object.assign(dbFn, { unsafe: async () => [] }) as unknown as SQL,
      findProject: async () => makeProject(),
      now: () => 1_700_000_000_000,
    });

    await service.completeIdempotency("tenant-lock", {
      key: "idem-1",
      status_code: 201,
      headers: { "content-type": "application/json" },
      body: { orderId: 99 },
    });

    const withBody = statements.at(-1)!;
    // A bare `::jsonb` cast makes the driver JSON-encode this string a second time.
    expect(withBody.query).toContain("response_headers = ?::text::jsonb");
    expect(withBody.query).toContain("response_body = ?::text::jsonb");
    expect(withBody.query).not.toMatch(/\?(?<!::text)::jsonb/);
    expect(withBody.values[1]).toBe(JSON.stringify({ "content-type": "application/json" }));
    expect(withBody.values[2]).toBe(JSON.stringify({ orderId: 99 }));

    await service.completeIdempotency("tenant-lock", { key: "idem-1", status_code: 204 });

    const withoutBody = statements.at(-1)!;
    expect(withoutBody.query).toContain("response_body = ?::text::jsonb");
    expect(withoutBody.values[2]).toBeNull();
  });
});
