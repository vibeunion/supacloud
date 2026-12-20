/**
 * Platform-level service checks.
 * Wraps the existing HealthChecker into the diagnostics framework.
 */
import { $ } from "bun";
import { hashPayload, statusForHash } from "../hash";
import { registerCheck } from "../../services/diagnostics.registry";
import type { DiagnosticCheckResult, DiagnosticRepairResult } from "../../services/diagnostics.types";
import {
  defaultIsUnixSocketFile,
  probeWorkerSupervisorHealth,
  resolveWorkerSupervisorTransport,
  type WorkerSupervisorHealthProbeOptions,
} from "../../services/worker-supervisor-health";
import { isRecord } from "../../utils/record";

async function isSystemdUnitInstalled(unit: string): Promise<boolean> {
  try {
    const serviceUnit = unit.endsWith(".service") ? unit : `${unit}.service`;
    const result = await $`systemctl cat ${serviceUnit}`.nothrow().quiet();
    return result.exitCode === 0;
  } catch {
    return false;
  }
}

function isLocalHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "0.0.0.0";
}

function localPortFromUrl(value: string, fallback: number): number {
  if (URL.canParse(value)) {
    const url = new URL(value);
    if (isLocalHost(url.hostname) && url.port) {
      const port = Number(url.port);
      if (Number.isInteger(port) && port > 0 && port <= 65535) return port;
    }
  }
  return fallback;
}

// --- Systemd service check ---
registerCheck({
  id: "platform-service-status",
  name: "Platform Services",
  description: "Check critical systemd services: supacloud, gateway, edge-runtime, data-gateway",
  category: "service",
  scope: "platform",
  severity: "critical",
  repairable: false,
  async run(): Promise<DiagnosticCheckResult | null> {
    const { config } = await import("../../config");
    const gateway = { unit: "supacloud-edge-gateway", label: "Pingap Edge Gateway" };
    const services = [
      { unit: "supacloud", label: "Management API" },
      gateway,
      { unit: "supacloud-data-gateway", label: "Data Gateway (PgRedis/Locks)" },
    ];
    const optionalSkipped: string[] = [];

    if (config.edgeRuntimeMode === "external") {
      services.push({ unit: "supacloud-edge-runtime", label: "Edge Runtime" });
    } else {
      optionalSkipped.push("Edge Runtime standalone unit (embedded in supacloud.service)");
    }

    if (await isSystemdUnitInstalled("patroni")) {
      services.push({ unit: "patroni", label: "Patroni (PostgreSQL HA)" });
    } else {
      optionalSkipped.push("Patroni (PostgreSQL HA)");
    }

    const wsupUnitInstalled = await isSystemdUnitInstalled("supacloud-worker-supervisor");
    if (wsupUnitInstalled) {
      services.push({ unit: "supacloud-worker-supervisor", label: "Worker Supervisor" });
    } else {
      optionalSkipped.push("Worker Supervisor (supacloud-worker-supervisor.service)");
    }

    const failed: string[] = [];
    const ok: string[] = [];

    for (const svc of services) {
      try {
        const result = await $`systemctl is-active ${svc.unit}`.nothrow().quiet();
        if (result.exitCode === 0) {
          ok.push(svc.label);
        } else {
          failed.push(svc.label);
        }
      } catch {
        failed.push(svc.label);
      }
    }

    if (failed.length > 0) {
      return {
        checkId: "platform-service-status",
        status: "degraded",
        message: `Services down: ${failed.join(", ")}`,
        detail: `Running: ${ok.join(", ") || "none"}`,
        metadata: { failed, ok, optionalSkipped },
      };
    }

    return {
      checkId: "platform-service-status",
      status: "pass",
      message: `All ${services.length} required platform services running`,
      metadata: { ok, optionalSkipped },
    };
  },
});

// --- Port listener check ---
registerCheck({
  id: "platform-port-listeners",
  name: "Port Listeners",
  description: "Verify expected ports are listening: 9090 (API), 80/443 (Gateway), configured Edge Runtime and Rust Data Gateway",
  category: "service",
  scope: "platform",
  severity: "critical",
  repairable: false,
  async run(): Promise<DiagnosticCheckResult | null> {
    const { dbConfig } = await import("../../db");
    const { config } = await import("../../config");
    const ports = [
      { port: 9090, label: "Management API" },
      { port: 80, label: "Gateway HTTP" },
      { port: 443, label: "Gateway HTTPS" },
      { port: config.edgeRuntimePort, label: "Edge Runtime" },
      { port: localPortFromUrl(config.pgredisRuntimeInternalUrl, 9112), label: "Data Gateway (PgRedis)" },
    ];
    const skipped: string[] = [];

    if (isLocalHost(dbConfig.hostname)) {
      ports.push({ port: dbConfig.port, label: "PostgreSQL" });
    } else {
      skipped.push(`PostgreSQL(${dbConfig.hostname}:${dbConfig.port})`);
    }

    const notListening: string[] = [];
    const listening: string[] = [];

    for (const p of ports) {
      try {
        const result = await $`ss -tlnp sport = :${String(p.port)}`.nothrow().quiet();
        if (result.stdout.toString().includes(String(p.port))) {
          listening.push(`${p.label}(:${p.port})`);
        } else {
          notListening.push(`${p.label}(:${p.port})`);
        }
      } catch {
        notListening.push(`${p.label}(:${p.port})`);
      }
    }

    const wsupTransport = resolveWorkerSupervisorTransport();
    const wsupSocketPresent =
      wsupTransport.udsPath !== null &&
      (await defaultIsUnixSocketFile(wsupTransport.udsPath));
    if (wsupTransport.disableTcp) {
      skipped.push(
        `Worker Supervisor(:${wsupTransport.tcpPort}) TCP disabled by WORKER_SUPERVISOR_DISABLE_TCP=1`,
      );
      const wsupProbe = await probeWorkerSupervisorHealth();
      if (wsupProbe.ok) {
        listening.push(`Worker Supervisor(${wsupProbe.target})`);
      } else {
        notListening.push(`Worker Supervisor(${wsupProbe.target})`);
      }
    } else if (
      wsupTransport.udsExplicitlyConfigured ||
      wsupSocketPresent ||
      (await isSystemdUnitInstalled("supacloud-worker-supervisor"))
    ) {
      if (wsupSocketPresent && wsupTransport.udsPath !== null) {
        const udsProbe = await probeWorkerSupervisorHealth();
        if (udsProbe.ok && udsProbe.transport === "uds") {
          listening.push(`Worker Supervisor(${udsProbe.target})`);
        } else {
          notListening.push(`Worker Supervisor(${udsProbe.target})`);
        }
      } else {
        try {
          const result = await $`ss -tlnp sport = :${String(wsupTransport.tcpPort)}`.nothrow().quiet();
          if (result.stdout.toString().includes(String(wsupTransport.tcpPort))) {
            listening.push(`Worker Supervisor(:${wsupTransport.tcpPort})`);
          } else {
            notListening.push(`Worker Supervisor(:${wsupTransport.tcpPort})`);
          }
        } catch {
          notListening.push(`Worker Supervisor(:${wsupTransport.tcpPort})`);
        }
      }
    }

    if (notListening.length > 0) {
      return {
        checkId: "platform-port-listeners",
        status: "degraded",
        message: `Ports not listening: ${notListening.join(", ")}`,
        detail: `Listening: ${listening.join(", ") || "none"}`,
        metadata: { notListening, listening, skipped },
      };
    }

    return {
      checkId: "platform-port-listeners",
      status: "pass",
      message: `All ${listening.length} expected local listeners are active`,
      metadata: { listening, skipped },
    };
  },
});

// --- Disk space check ---
registerCheck({
  id: "platform-disk-space",
  name: "Disk Space",
  description: "Check available disk space on critical mount points",
  category: "service",
  scope: "platform",
  severity: "warning",
  repairable: false,
  async run(): Promise<DiagnosticCheckResult | null> {
    try {
      const output = await $`df -h /opt /var | awk 'NR>1 {print $6, $4, $5}'`.text();
      const lines = output.trim().split("\n");
      const lowSpace: string[] = [];

      for (const line of lines) {
        const parts = line.trim().split(/\s+/);
        if (parts.length >= 3) {
          const [mount, avail, usePct] = parts;
          const useNum = parseInt(usePct);
          if (useNum > 90 || avail.endsWith("M")) {
            lowSpace.push(`${mount}: ${avail} available (${usePct} used)`);
          }
        }
      }

      if (lowSpace.length > 0) {
        return {
          checkId: "platform-disk-space",
          status: "degraded",
          message: `Low disk space: ${lowSpace.join("; ")}`,
        };
      }

      return {
        checkId: "platform-disk-space",
        status: "pass",
        message: "Disk space sufficient on all mount points",
      };
    } catch {
      return {
        checkId: "platform-disk-space",
        status: "error",
        message: "Cannot check disk space",
      };
    }
  },
});

// --- API health probe ---
registerCheck({
  id: "platform-api-health",
  name: "API Health Probe",
  description: "Synthetic probe: GET /v1/system/info and internal health endpoints",
  category: "api_probe",
  scope: "platform",
  severity: "critical",
  repairable: false,
  async run(): Promise<DiagnosticCheckResult | null> {
    const probes = [
      { url: "http://127.0.0.1:9090/v1/system/info", label: "System Info" },
      { url: "http://127.0.0.1:9090/health", label: "API Health" },
    ];

    const failed: string[] = [];

    for (const probe of probes) {
      try {
        const res = await fetch(probe.url, { signal: AbortSignal.timeout(5000) });
        if (!res.ok) {
          failed.push(`${probe.label} (HTTP ${res.status})`);
        }
      } catch (err: unknown) {
        failed.push(`${probe.label} (${err instanceof Error ? err.message : "unreachable"})`);
      }
    }

    const wsupTransport = resolveWorkerSupervisorTransport();
    const wsupShouldProbe =
      wsupTransport.disableTcp ||
      wsupTransport.udsExplicitlyConfigured ||
      (wsupTransport.udsPath !== null &&
        (await defaultIsUnixSocketFile(wsupTransport.udsPath))) ||
      (await isSystemdUnitInstalled("supacloud-worker-supervisor"));
    let wsupMetadata: Record<string, unknown> | undefined;
    if (wsupShouldProbe) {
      const wsupProbe = await probeWorkerSupervisorHealth();
      wsupMetadata = {
        transport: wsupProbe.transport,
        target: wsupProbe.target,
        disableTcp: wsupProbe.disableTcp,
        ok: wsupProbe.ok,
      };
      if (!wsupProbe.ok) {
        failed.push(
          `Worker Supervisor [${wsupProbe.target}] (${wsupProbe.error ?? "unreachable"})`,
        );
      }
    }

    if (failed.length > 0) {
      return {
        checkId: "platform-api-health",
        status: "unreachable",
        message: `API probes failed: ${failed.join("; ")}`,
        ...(wsupMetadata ? { metadata: { workerSupervisor: wsupMetadata } } : {}),
      };
    }

    return {
      checkId: "platform-api-health",
      status: "pass",
      message: "All API health probes OK",
      ...(wsupMetadata ? { metadata: { workerSupervisor: wsupMetadata } } : {}),
    };
  },
});

export async function runPlatformWorkerSupervisorHealthCheck(
  options: WorkerSupervisorHealthProbeOptions & {
    readonly checkUnitInstalled?: () => Promise<boolean>;
  } = {},
): Promise<DiagnosticCheckResult | null> {
  const resolved = resolveWorkerSupervisorTransport(options.env, {
    udsPath: options.udsPath,
    disableTcp: options.disableTcp,
    tcpEndpoint: options.tcpEndpoint,
    tcpPort: options.tcpPort,
  });
  const socketExists = options.socketExists ?? defaultIsUnixSocketFile;
  const unitInstalled =
    options.checkUnitInstalled !== undefined
      ? await options.checkUnitInstalled()
      : await isSystemdUnitInstalled("supacloud-worker-supervisor");
  const socketPresent =
    resolved.udsPath !== null && (await socketExists(resolved.udsPath));

  if (
    !resolved.disableTcp &&
    !resolved.udsExplicitlyConfigured &&
    !socketPresent &&
    !unitInstalled &&
    options.fetchImpl === undefined &&
    options.tcpEndpoint === undefined &&
    options.tcpPort === undefined
  ) {
    return null;
  }

  const probe = await probeWorkerSupervisorHealth(options);
  if (!probe.ok) {
    return {
      checkId: "platform-worker-supervisor-health",
      status: "unreachable",
      message: `Worker Supervisor unreachable via ${probe.transport.toUpperCase()} (${probe.target}): ${probe.error ?? "probe failed"}`,
      repairPreview: "Restart supacloud-worker-supervisor.service",
      repairCommand: "POST /v1/system/services/worker_supervisor/restart",
      metadata: {
        transport: probe.transport,
        target: probe.target,
        udsPath: probe.udsPath,
        disableTcp: probe.disableTcp,
        status: probe.status,
        error: probe.error ?? null,
      },
    };
  }

  return {
    checkId: "platform-worker-supervisor-health",
    status: "pass",
    message: `Worker Supervisor healthy via ${probe.transport.toUpperCase()} (${probe.target})`,
    metadata: {
      transport: probe.transport,
      target: probe.target,
      udsPath: probe.udsPath,
      disableTcp: probe.disableTcp,
      status: probe.status,
      engine: probe.engine,
      workerHotPathV1Enabled: probe.workerHotPathV1Enabled,
    },
  };
}

// --- Worker Supervisor health probe (UDS-priority when WORKER_SUPERVISOR_DISABLE_TCP=1) ---
registerCheck({
  id: "platform-worker-supervisor-health",
  name: "Worker Supervisor Health",
  description: "Probe Rust supacloud-worker-supervisor health, preferring WORKER_SUPERVISOR_UDS_PATH over TCP and enforcing UDS-only probing when WORKER_SUPERVISOR_DISABLE_TCP=1",
  category: "api_probe",
  scope: "platform",
  severity: "critical",
  repairable: true,
  async run(): Promise<DiagnosticCheckResult | null> {
    return await runPlatformWorkerSupervisorHealthCheck();
  },
  async repair(): Promise<DiagnosticRepairResult> {
    try {
      const { controlPlatformService } = await import("../../services/system-auto-ops.service");
      const receipt = await controlPlatformService("worker_supervisor", "restart");
      return {
        success: receipt.success,
        message: receipt.message,
        appliedCommand: "systemctl restart supacloud-worker-supervisor.service",
      };
    } catch (err: unknown) {
      return {
        success: false,
        message: `Repair failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  },
});

// --- Management DB connectivity ---
registerCheck({
  id: "platform-management-db",
  name: "Management Database",
  description: "Verify management database is reachable and core tables exist",
  category: "database_schema",
  scope: "platform",
  severity: "critical",
  repairable: false,
  async run(ctx): Promise<DiagnosticCheckResult | null> {
    try {
      const [result] = await ctx.metaDb`
        SELECT count(*) as cnt FROM information_schema.tables
        WHERE table_schema = 'public'
          AND table_name IN ('organizations', 'projects', 'project_tasks', 'audit_logs', 'platform_settings')
      `;
      const count = Number(isRecord(result) ? result["cnt"] ?? 0 : 0);

      if (count < 5) {
        return {
          checkId: "platform-management-db",
          status: "missing",
          message: `Only ${count}/5 core management tables found`,
          detail: "Database may not be fully initialized",
        };
      }

      return {
        checkId: "platform-management-db",
        status: "pass",
        message: `Management DB healthy, ${count} core tables present`,
      };
    } catch (err: unknown) {
      return {
        checkId: "platform-management-db",
        status: "unreachable",
        message: `Cannot query management DB: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  },
});

// --- Project state consistency ---
registerCheck({
  id: "platform-project-state-consistency",
  name: "Project State Consistency",
  description: "Check active projects have running Postrust and healthy runtime",
  category: "configuration",
  scope: "platform",
  severity: "warning",
  repairable: true,
  async run(ctx): Promise<DiagnosticCheckResult | null> {
    try {
      const projects = await ctx.metaDb`
        SELECT ref, status, postrust_desired, postrust_actual, postrust_health, postrust_last_error
        FROM projects
        WHERE deleted_at IS NULL AND lower(status) = 'active'
        LIMIT 50
      `;

      const inconsistent: string[] = [];
      for (const p of projects as unknown[]) {
        if (!isRecord(p)) throw new TypeError("Invalid project diagnostic SQL row");
        const desired = p["postrust_desired"] ?? "running";
        if (desired !== "running" || p["postrust_actual"] !== "running" || p["postrust_health"] !== "healthy") {
          inconsistent.push(
            `${p["ref"]}: desired=${p["postrust_desired"] ?? "?"} actual=${p["postrust_actual"] ?? "?"} health=${p["postrust_health"] ?? "?"} err=${p["postrust_last_error"] ?? "none"}`,
          );
        }
      }

      if (inconsistent.length > 0) {
        return {
          checkId: "platform-project-state-consistency",
          status: "degraded",
          message: `${inconsistent.length}/${projects.length} active projects have inconsistent runtime state`,
          detail: inconsistent.slice(0, 10).join("\n"),
          repairPreview: "Restart unhealthy Postrust instances for affected projects",
          repairCommand: `POST /v1/diagnostics/results/:id/repair`,
          metadata: { count: inconsistent.length, refs: inconsistent.slice(0, 20) },
        };
      }

      return {
        checkId: "platform-project-state-consistency",
        status: "pass",
        message: `All ${projects.length} active projects have consistent runtime state`,
      };
    } catch (err: unknown) {
      return {
        checkId: "platform-project-state-consistency",
        status: "error",
        message: `Check failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  },
  async repair(ctx): Promise<DiagnosticRepairResult> {
    try {
      const projects = await ctx.metaDb`
        SELECT ref FROM projects
        WHERE deleted_at IS NULL AND lower(status) = 'active'
          AND (
            COALESCE(postrust_desired, 'running') <> 'running'
            OR COALESCE(postrust_actual, '') <> 'running'
            OR COALESCE(postrust_health, '') <> 'healthy'
          )
        LIMIT 20
      `;

      const { tenantRuntimeService } = await import("../../services/rust-opsd.service");
      let repaired = 0;
      for (const p of projects as unknown[]) {
        if (!isRecord(p) || typeof p["ref"] !== "string") throw new TypeError("Invalid project diagnostic SQL row");
        try {
          await tenantRuntimeService.restartPostrust(p["ref"]);
          repaired++;
        } catch {
          // best effort
        }
      }

      return {
        success: true,
        message: `Restarted Postrust for ${repaired} unhealthy projects`,
        appliedCommand: `tenantRuntimeService.restartPostrust() x${repaired}`,
      };
    } catch (err: unknown) {
      return {
        success: false,
        message: `Repair failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  },
});

// --- Platform config hash baseline ---
registerCheck({
  id: "platform-config-hash",
  name: "Platform Config Baseline",
  description: "Hash non-secret platform settings and project config summary",
  category: "configuration",
  scope: "platform",
  severity: "critical",
  repairable: false,
  async run(ctx): Promise<DiagnosticCheckResult | null> {
    try {
      const [settings, projects] = await Promise.all([
        ctx.metaDb`
          SELECT key, value, is_secret
          FROM platform_settings
          WHERE is_secret = false
          ORDER BY key
        `,
        ctx.metaDb`
          SELECT ref, status, region, postrust_desired, config
          FROM projects
          WHERE deleted_at IS NULL
          ORDER BY ref
        `,
      ]);
      const hash = hashPayload({ settings, projects });
      const baseline = await statusForHash(ctx, "platform-config-hash", hash);

      return {
        checkId: "platform-config-hash",
        status: baseline.status,
        message: baseline.status === "tampered" ? "Platform config differs from trusted baseline" : "Platform config hash matches baseline or no baseline exists",
        detail: `sha256:${hash}`,
        metadata: {
          hash,
          baselineHash: baseline.baselineHash,
          settings: settings.length,
          projects: projects.length,
        },
      };
    } catch (err: unknown) {
      return {
        checkId: "platform-config-hash",
        status: "error",
        message: `Cannot compute platform config hash: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  },
});
