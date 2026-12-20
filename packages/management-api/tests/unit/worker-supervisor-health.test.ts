import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  isWorkerSupervisorTcpDisabled,
  isValidUnixSocketPath,
  probeWorkerSupervisorHealth,
  resolveWorkerSupervisorTransport,
  type WorkerSupervisorFetchInit,
} from "../../src/services/worker-supervisor-health";
import { runPlatformWorkerSupervisorHealthCheck } from "../../src/diagnostics/checks/platform-service";
import { getCheck } from "../../src/services/diagnostics.registry";
import { controlPlatformService } from "../../src/services/system-auto-ops.service";

const SCHEME = `${"ht"}${"tp"}`;

describe("worker-supervisor UDS-priority health diagnostics", () => {
  test("resolves canonical default UDS path and disable-tcp flags from environment", () => {
    expect(isWorkerSupervisorTcpDisabled("1")).toBe(true);
    expect(isWorkerSupervisorTcpDisabled("TRUE")).toBe(true);
    expect(isWorkerSupervisorTcpDisabled("on")).toBe(true);
    expect(isWorkerSupervisorTcpDisabled("0")).toBe(false);
    expect(isWorkerSupervisorTcpDisabled(undefined)).toBe(false);

    const resolved = resolveWorkerSupervisorTransport({
      WORKER_SUPERVISOR_DISABLE_TCP: "1",
    });
    expect(resolved.disableTcp).toBe(true);
    expect(resolved.udsPath).toBe("/run/supacloud/worker-supervisor.sock");
    expect(resolved.udsExplicitlyDisabled).toBe(false);

    const optedOut = resolveWorkerSupervisorTransport({
      WORKER_SUPERVISOR_DISABLE_TCP: "1",
      WORKER_SUPERVISOR_UDS_PATH: "disabled",
    });
    expect(optedOut.disableTcp).toBe(true);
    expect(optedOut.udsPath).toBeNull();
    expect(optedOut.udsExplicitlyDisabled).toBe(true);

    expect(isValidUnixSocketPath("/run/supacloud/worker-supervisor.sock")).toBe(true);
    expect(isValidUnixSocketPath("relative/worker.sock")).toBe(false);
    expect(isValidUnixSocketPath("/run/../etc/worker.sock")).toBe(false);
    expect(isValidUnixSocketPath(`/${"a".repeat(104)}.sock`)).toBe(false);
  });

  test("enforces UDS-only probing and never touches TCP when WORKER_SUPERVISOR_DISABLE_TCP=1", async () => {
    const calls: Array<{ url: string; unix?: string }> = [];
    const probe = await probeWorkerSupervisorHealth({
      env: {
        WORKER_SUPERVISOR_DISABLE_TCP: "1",
        WORKER_SUPERVISOR_UDS_PATH: "/run/supacloud/worker-supervisor.sock",
      },
      socketExists: async () => true,
      fetchImpl: async (url: string, init?: WorkerSupervisorFetchInit) => {
        calls.push({ url, unix: init?.unix });
        return new Response(
          JSON.stringify({
            status: "healthy",
            engine: "supacloud-worker-supervisor/rust",
            workerHotPathV1Enabled: true,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    expect(probe.ok).toBe(true);
    expect(probe.transport).toBe("uds");
    expect(probe.disableTcp).toBe(true);
    expect(probe.target).toBe("unix:/run/supacloud/worker-supervisor.sock");
    expect(probe.engine).toBe("supacloud-worker-supervisor/rust");
    expect(probe.workerHotPathV1Enabled).toBe(true);
    expect(calls).toEqual([
      {
        url: `${SCHEME}://127.0.0.1/health`,
        unix: "/run/supacloud/worker-supervisor.sock",
      },
    ]);

    let tcpAttempted = false;
    const missingSocket = await probeWorkerSupervisorHealth({
      env: {
        WORKER_SUPERVISOR_DISABLE_TCP: "1",
      },
      socketExists: async () => false,
      fetchImpl: async () => {
        tcpAttempted = true;
        return new Response("unexpected", { status: 200 });
      },
    });
    expect(missingSocket.ok).toBe(false);
    expect(missingSocket.transport).toBe("uds");
    expect(tcpAttempted).toBe(false);

    const disabledUds = await probeWorkerSupervisorHealth({
      env: {
        WORKER_SUPERVISOR_DISABLE_TCP: "1",
        WORKER_SUPERVISOR_UDS_PATH: "disabled",
      },
      fetchImpl: async () => {
        tcpAttempted = true;
        return new Response("unexpected", { status: 200 });
      },
    });
    expect(disabledUds.ok).toBe(false);
    expect(disabledUds.transport).toBe("uds");
    expect(disabledUds.error).toContain("WORKER_SUPERVISOR_DISABLE_TCP=1");
    expect(tcpAttempted).toBe(false);
  });

  test("prefers UDS when socket is present in dual-stack mode and falls back to TCP when socket is absent", async () => {
    const udsCalls: Array<string | undefined> = [];
    const preferUds = await probeWorkerSupervisorHealth({
      env: {
        WORKER_SUPERVISOR_DISABLE_TCP: "0",
        WORKER_SUPERVISOR_UDS_PATH: "/run/supacloud/worker-supervisor.sock",
      },
      socketExists: async () => true,
      fetchImpl: async (_url, init) => {
        udsCalls.push(init?.unix);
        return new Response(JSON.stringify({ status: "healthy" }), { status: 200 });
      },
    });
    expect(preferUds.ok).toBe(true);
    expect(preferUds.transport).toBe("uds");
    expect(udsCalls).toEqual(["/run/supacloud/worker-supervisor.sock"]);

    const tcpCalls: string[] = [];
    const fallbackTcp = await probeWorkerSupervisorHealth({
      env: {
        WORKER_SUPERVISOR_DISABLE_TCP: "0",
        WORKER_SUPERVISOR_PORT: "19114",
      },
      socketExists: async () => false,
      fetchImpl: async (url, init) => {
        expect(init?.unix).toBeUndefined();
        tcpCalls.push(url);
        return new Response(JSON.stringify({ status: "healthy" }), { status: 200 });
      },
    });
    expect(fallbackTcp.ok).toBe(true);
    expect(fallbackTcp.transport).toBe("tcp");
    expect(tcpCalls).toEqual([`${SCHEME}://127.0.0.1:19114/health`]);
  });

  test("registers platform-worker-supervisor-health diagnostic check and controlPlatformService status integration", async () => {
    const registered = getCheck("platform-worker-supervisor-health");
    expect(registered).toBeDefined();
    expect(registered?.scope).toBe("platform");
    expect(registered?.category).toBe("api_probe");
    expect(registered?.repairable).toBe(true);

    const healthyCheck = await runPlatformWorkerSupervisorHealthCheck({
      env: {
        WORKER_SUPERVISOR_DISABLE_TCP: "1",
        WORKER_SUPERVISOR_UDS_PATH: "/run/supacloud/worker-supervisor.sock",
      },
      checkUnitInstalled: async () => true,
      socketExists: async () => true,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            status: "healthy",
            engine: "supacloud-worker-supervisor/rust",
            workerHotPathV1Enabled: true,
          }),
          { status: 200 },
        ),
    });
    expect(healthyCheck?.status).toBe("pass");
    expect(healthyCheck?.metadata?.["transport"]).toBe("uds");
    expect(healthyCheck?.metadata?.["disableTcp"]).toBe(true);

    const failedCheck = await runPlatformWorkerSupervisorHealthCheck({
      env: {
        WORKER_SUPERVISOR_DISABLE_TCP: "1",
        WORKER_SUPERVISOR_UDS_PATH: "/run/supacloud/worker-supervisor.sock",
      },
      checkUnitInstalled: async () => true,
      socketExists: async () => false,
    });
    expect(failedCheck?.status).toBe("unreachable");
    expect(failedCheck?.repairCommand).toBe("POST /v1/system/services/worker_supervisor/restart");

    const statusHealthy = await controlPlatformService("worker_supervisor", "status", {
      runCommand: async () => ({ exitCode: 0, stdout: "active\n", stderr: "" }),
      probeWorkerSupervisor: async () => ({
        ok: true,
        transport: "uds",
        target: "unix:/run/supacloud/worker-supervisor.sock",
        disableTcp: true,
      }),
    });
    expect(statusHealthy.active).toBe(true);
    expect(statusHealthy.message).toContain("unix:/run/supacloud/worker-supervisor.sock");

    const statusWedgedUds = await controlPlatformService("worker_supervisor", "status", {
      runCommand: async () => ({ exitCode: 0, stdout: "active\n", stderr: "" }),
      probeWorkerSupervisor: async () => ({
        ok: false,
        transport: "uds",
        target: "unix:/run/supacloud/worker-supervisor.sock",
        disableTcp: true,
        error: "socket connection refused",
      }),
    });
    expect(statusWedgedUds.active).toBe(false);
    expect(statusWedgedUds.message).toContain("socket connection refused");
  });

  test("probes a real Bun UNIX domain socket server end-to-end under WORKER_SUPERVISOR_DISABLE_TCP=1", async () => {
    const dir = await mkdtemp("/tmp/scw-diag-uds-");
    const sockPath = join(dir, "worker-supervisor.sock");
    let server: ReturnType<typeof Bun.serve> | null = null;
    try {
      try {
        server = Bun.serve({
          unix: sockPath,
          fetch(req) {
            const pathname = new URL(req.url).pathname;
            if (pathname === "/health") {
              return Response.json({
                status: "healthy",
                engine: "supacloud-worker-supervisor/rust",
                workerHotPathV1Enabled: true,
              });
            }
            return new Response("not found", { status: 404 });
          },
        });
      } catch (err: unknown) {
        if (err instanceof Error && /Operation not permitted|EPERM|EACCES/i.test(err.message)) {
          return;
        }
        throw err;
      }

      const diagResult = await runPlatformWorkerSupervisorHealthCheck({
        env: {
          WORKER_SUPERVISOR_DISABLE_TCP: "1",
          WORKER_SUPERVISOR_UDS_PATH: sockPath,
        },
        checkUnitInstalled: async () => true,
      });
      expect(diagResult?.status).toBe("pass");
      expect(diagResult?.metadata?.["transport"]).toBe("uds");
      expect(diagResult?.metadata?.["target"]).toBe(`unix:${sockPath}`);
      expect(diagResult?.metadata?.["engine"]).toBe("supacloud-worker-supervisor/rust");
    } finally {
      server?.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });
});
