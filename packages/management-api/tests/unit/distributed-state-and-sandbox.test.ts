import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { SQL } from "bun";
import type { Project } from "../../src/db";
import { createProjectSandboxRoutes } from "../../src/routes/project-sandbox";
import { BrowserPoolSemaphore, BrowserRenderService } from "../../src/services/browser-render.service";
import {
  InMemoryDistributedStateStore,
  PostgresDistributedStateStore,
} from "../../src/services/distributed-state.service";
import { PlatformGovernanceService } from "../../src/services/platform-governance.service";
import { TenantSandboxService } from "../../src/services/tenant-sandbox.service";
import { createPlatformCapability } from "../../src/utils/platform-capability";

function makeProject(ref = "proj-sbx"): Project {
  return {
    id: `${ref}-id`,
    ref,
    organization_id: null,
    name: ref,
    db_name: `supa_${ref}`,
    db_user: `supa_${ref}`,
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

function createFakeDistributedPgSql() {
  const circuits = new Map<string, {
    project_ref: string;
    capability: string;
    state: string;
    consecutive_failures: number;
    opened_at_ms: number | null;
    cooldown_ms: number;
    last_reason: string | null;
  }>();
  const rpm = new Map<string, number>();
  const leases = new Map<string, { pool_key: string; lease_id: string; project_ref: string; expires_at_ms: number }>();

  const fn = async (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]> => {
    const q = strings.join("?").replace(/\s+/g, " ").trim();
    if (q.startsWith("SELECT state, opened_at_ms, cooldown_ms, last_reason FROM platform_circuit_states")) {
      const k = `${String(values[0])}:${String(values[1])}`;
      const row = circuits.get(k);
      return row ? [row] : [];
    }
    if (q.startsWith("DELETE FROM platform_circuit_states")) {
      circuits.delete(`${String(values[0])}:${String(values[1])}`);
      return [];
    }
    if (q.startsWith("INSERT INTO platform_circuit_states") && q.includes("EXCLUDED.opened_at_ms")) {
      const [ref, cap, openedAtMs, cooldownMs, reason] = values;
      const k = `${String(ref)}:${String(cap)}`;
      const prev = circuits.get(k);
      const row = {
        project_ref: String(ref),
        capability: String(cap),
        state: "open",
        consecutive_failures: Math.max(1, prev?.consecutive_failures ?? 1),
        opened_at_ms: Number(openedAtMs),
        cooldown_ms: Number(cooldownMs),
        last_reason: typeof reason === "string" ? reason : null,
      };
      circuits.set(k, row);
      return [row];
    }
    if (q.startsWith("INSERT INTO platform_circuit_states")) {
      const [ref, cap, initState, initOpened, cooldownMs, reason, threshold, , nowMs] = values;
      const k = `${String(ref)}:${String(cap)}`;
      const prev = circuits.get(k);
      if (!prev) {
        const row = {
          project_ref: String(ref),
          capability: String(cap),
          state: String(initState),
          consecutive_failures: 1,
          opened_at_ms: initOpened === null ? null : Number(initOpened),
          cooldown_ms: Number(cooldownMs),
          last_reason: typeof reason === "string" ? reason : null,
        };
        circuits.set(k, row);
        return [row];
      }
      prev.consecutive_failures += 1;
      prev.cooldown_ms = Number(cooldownMs);
      if (typeof reason === "string") prev.last_reason = reason;
      if (prev.state === "half_open" || prev.consecutive_failures >= Number(threshold)) {
        prev.state = "open";
        prev.opened_at_ms = Number(nowMs);
      }
      return [prev];
    }
    if (q.startsWith("SELECT * FROM platform_circuit_states")) {
      const ref = String(values[0]);
      return [...circuits.values()].filter((c) => c.project_ref === ref);
    }
    if (q.startsWith("DELETE FROM platform_rpm_windows")) {
      return [];
    }
    if (q.startsWith("INSERT INTO platform_rpm_windows")) {
      const ref = String(values[0]);
      const cap = String(values[1]);
      const bucket = Number(values[2]);
      const limit = Number(values[3]);
      const k = `${ref}:${cap}:${bucket}`;
      const cur = rpm.get(k) ?? 0;
      if (cur < limit) {
        rpm.set(k, cur + 1);
        return [{ request_count: cur + 1, incremented: true }];
      }
      return [{ request_count: cur, incremented: false }];
    }
    if (q.startsWith("DELETE FROM platform_concurrency_leases WHERE pool_key = ? AND expires_at_ms <=")) {
      const [poolKey, nowMs] = values;
      for (const [k, l] of leases.entries()) {
        if (l.pool_key === String(poolKey) && l.expires_at_ms <= Number(nowMs)) leases.delete(k);
      }
      return [];
    }
    if (q.startsWith("DELETE FROM platform_concurrency_leases WHERE pool_key = ? AND lease_id =")) {
      leases.delete(`${String(values[0])}:${String(values[1])}`);
      return [];
    }
    if (q.includes("FROM platform_concurrency_leases")) {
      const [projectRef, poolKey, nowMs] = values;
      const active = [...leases.values()].filter((l) => l.pool_key === String(poolKey) && l.expires_at_ms > Number(nowMs));
      return [{
        global_active: active.length,
        project_active: active.filter((l) => l.project_ref === String(projectRef)).length,
      }];
    }
    if (q.startsWith("INSERT INTO platform_concurrency_leases")) {
      const [poolKey, leaseId, projectRef, expiresAtMs] = values;
      leases.set(`${String(poolKey)}:${String(leaseId)}`, {
        pool_key: String(poolKey),
        lease_id: String(leaseId),
        project_ref: String(projectRef),
        expires_at_ms: Number(expiresAtMs),
      });
      return [];
    }
    return [];
  };

  return Object.assign(fn, { unsafe: async () => [] }) as unknown as SQL;
}

describe("Distributed multi-node state, dual-role systemd & Tenant Code Sandbox", () => {
  test("InMemory & Postgres distributed stores share circuits, RPM slots, and expiring leases across nodes", async () => {
    const pgStore = new PostgresDistributedStateStore(createFakeDistributedPgSql());

    await pgStore.recordCircuitFailure("p1", "ai", { threshold: 2, cooldownMs: 5_000, reason: "e1", nowMs: 1_000 });
    await pgStore.recordCircuitFailure("p1", "ai", { threshold: 2, cooldownMs: 5_000, reason: "e2", nowMs: 1_100 });
    const check = await pgStore.canExecuteCircuit("p1", "ai", 1_500);
    expect(check.allowed).toBe(false);
    expect(check.state).toBe("open");
    await pgStore.resetCircuit("p1", "ai", 2_000);
    expect((await pgStore.canExecuteCircuit("p1", "ai", 2_100)).allowed).toBe(true);

    expect((await pgStore.consumeRpmSlot("p1", "sandbox", 1, 60_000)).allowed).toBe(true);
    expect((await pgStore.consumeRpmSlot("p1", "sandbox", 1, 60_100)).allowed).toBe(false);

    const lease1 = await pgStore.acquireConcurrencyLease({
      poolKey: "browser_render",
      projectRef: "p1",
      maxGlobal: 2,
      maxPerProject: 1,
      ttlMs: 1_000,
      nowMs: 1_000,
    });
    await expect(
      pgStore.acquireConcurrencyLease({
        poolKey: "browser_render",
        projectRef: "p1",
        maxGlobal: 2,
        maxPerProject: 1,
        ttlMs: 1_000,
        nowMs: 1_500,
      }),
    ).rejects.toThrow("Project concurrency limit exceeded");
    await lease1.release();

    const sharedMem = new InMemoryDistributedStateStore();
    const svc = new BrowserRenderService({
      findProject: async (ref) => makeProject(ref),
      evaluateEgress: async (_ref, url) => ({ url, bypassAllowed: false }),
      distributedState: sharedMem,
      driver: {
        isAvailable: async () => true,
        screenshot: async () => ({ bytes: new Uint8Array([1, 2]), contentType: "image/png", finalUrl: "https://x.test", title: "X" }),
        pdf: async () => ({ bytes: new Uint8Array([3]), finalUrl: "https://x.test", title: "X" }),
        scrape: async () => ({ html: "<p>hi</p>", finalUrl: "https://x.test", title: "X", selectors: {} }),
      },
    });
    const shot = await svc.screenshot("p1", { url: "https://x.test" });
    expect(shot.size_bytes).toBe(2);
    expect((await svc.getPoolStatus("p1")).global_active).toBe(0);

    const gov = new PlatformGovernanceService({
      distributedState: sharedMem,
      findProject: async (ref) => makeProject(ref),
      db: Object.assign(
        async (s: TemplateStringsArray) => {
          const q = s.join("?");
          if (q.includes("FROM project_platform_governance")) {
            return [{ project_ref: "p1", paused: false, pause_reason: null, capabilities: { sandbox: { rpm_limit: 1 } }, updated_at: "2026-01-01T00:00:00.000Z" }];
          }
          return [];
        },
        { unsafe: async () => [] },
      ) as unknown as SQL,
    });
    expect(await gov.guardExecution("p1", "sandbox", async () => "ok")).toBe("ok");
    await expect(gov.guardExecution("p1", "sandbox", async () => "no")).rejects.toThrow("RPM limit");

    // Verify dual-role systemd units exist with proper role flags
    const apiUnit = readFileSync(new URL("../../../../infrastructure/systemd/supacloud-api.service", import.meta.url), "utf8");
    const workerUnit = readFileSync(new URL("../../../../infrastructure/systemd/supacloud-worker.service", import.meta.url), "utf8");
    expect(apiUnit).toContain("ExecStart=/usr/local/bin/supacloud --role=api");
    expect(apiUnit).toContain("SUPACLOUD_DISTRIBUTED_STATE=postgres");
    expect(workerUnit).toContain("ExecStart=/usr/local/bin/supacloud --role=worker");
    expect(workerUnit).toContain("SUPACLOUD_WORKER_HEALTH_PORT=9099");
  });

  test("TenantSandboxService stages files & storage IO, blocks disallowed egress, and persists execution receipts", async () => {
    const savedRows: Array<Record<string, unknown>> = [];
    const uploadedOutputs = new Map<string, Uint8Array>();

    const mockDb = Object.assign(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const q = strings.join("?").replace(/\s+/g, " ").trim();
        if (q.startsWith("INSERT INTO project_sandbox_executions")) {
          savedRows.push({
            id: values[0],
            project_ref: values[1],
            language: values[2],
            status: values[3],
            exit_code: values[4],
            timed_out: values[5],
            duration_ms: values[6],
            stdout: values[7],
            stderr: values[8],
            truncated: values[9],
            isolation_backend: values[10],
            isolation_level: values[11],
            network_mode: values[12],
            uploaded_outputs: JSON.parse(String(values[13])),
            created_at: values[14],
          });
          return [];
        }
        if (q.includes("FROM project_sandbox_executions") && q.includes("AND id =")) {
          return savedRows.filter((r) => r["project_ref"] === values[0] && r["id"] === values[1]);
        }
        if (q.includes("FROM project_sandbox_executions")) {
          return savedRows.filter((r) => r["project_ref"] === values[0]);
        }
        return [];
      },
      { unsafe: async () => [] },
    ) as unknown as SQL;

    let allowEgressPolicy = false;
    const service = new TenantSandboxService({
      db: mockDb,
      findProject: async (ref) => makeProject(ref),
      getEgressPolicy: async () => ({
        enabled: true,
        mode: "allowlist",
        allowed_domains: allowEgressPolicy ? ["api.github.com"] : [],
        denied_domains: [],
        allowed_ports: [80, 443],
        allow_private_addresses: false,
        timeout_ms: 10000,
        max_response_bytes: 1048576,
        max_concurrent_requests: 10,
      }),
      downloadStorage: async () => new TextEncoder().encode("id,total\n1,42\n"),
      uploadStorage: async (_ref, bucket, path, data) => {
        uploadedOutputs.set(`${bucket}/${path}`, data);
        return true;
      },
      executor: async (req) => {
        // Write an output artifact inside the staged sandbox workspace dir
        const { writeFileSync } = await import("node:fs");
        const { join } = await import("node:path");
        writeFileSync(join(req.workspaceDir, "chart.txt"), "rendered-chart");
        return {
          ok: true,
          exitCode: 0,
          timedOut: false,
          durationMs: 18,
          stdout: `ran ${req.command.join(" ")}`,
          stderr: "",
          truncated: false,
          isolationBackend: "podman-rootless",
          isolationLevel: "container-rootless",
          networkMode: req.allowEgress ? "egress" : "none",
        };
      },
    });

    await expect(
      service.execute("proj-sbx", {
        language: "python",
        code: "print('net')",
        allow_egress: true,
      }),
    ).rejects.toThrow("egress policy");

    allowEgressPolicy = true;
    const exec = await service.execute("proj-sbx", {
      language: "python",
      code: "print('ok')",
      files: [{ path: "helper.py", content: "X=1" }],
      storage_inputs: [{ bucket: "data", path: "sales.csv", dest_path: "inputs/sales.csv" }],
      storage_outputs: [{ src_path: "chart.txt", bucket: "charts", path: "out/chart.txt", content_type: "text/plain" }],
      allow_egress: true,
    });

    expect(exec.status).toBe("succeeded");
    expect(exec.network_mode).toBe("egress");
    expect(exec.uploaded_outputs).toHaveLength(1);
    expect(new TextDecoder().decode(uploadedOutputs.get("charts/out/chart.txt"))).toBe("rendered-chart");
    expect((await service.listExecutions("proj-sbx")).length).toBe(1);
    expect((await service.getExecution("proj-sbx", exec.id)).id).toBe(exec.id);

    const secret = "sbx-cap-secret";
    const token = createPlatformCapability(secret, {
      projectRef: "proj-sbx",
      subject: "fn-agent",
      scopes: ["sandbox"],
      ttlMs: 60_000,
    });
    const routes = createProjectSandboxRoutes({
      service,
      capabilitySecret: secret,
      requireProject: async () => ({ status: 401, body: { error: "unauthorized" } }),
    });
    const routeRes = await routes.handle(
      new Request("http://localhost/v1/projects/proj-sbx/sandbox/exec", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-supacloud-capability": token,
        },
        body: JSON.stringify({ language: "javascript", code: "console.log(1)" }),
      }),
    );
    expect(routeRes.status).toBe(200);
  });
});
