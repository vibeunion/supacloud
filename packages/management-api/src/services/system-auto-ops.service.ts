import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  statfs,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { config } from "../config";
import { edgeRuntimeManager } from "../plugins/edge-runtime-manager";
import { projectRepository } from "../repositories/project.repository";
import {
  SUPACLOUD_UPGRADE_LOCK_PATH,
  acquireSupaCloudUpgradeLock,
  type SupaCloudUpgradeLock,
} from "../upgrade-lock";
import { logger } from "../utils/logger";
import { normalizeProjectConfig } from "../utils/project-config";
import { redactLogMessage } from "../workers/local-log-collector.worker";
import { rustOpsdService } from "./rust-opsd.service";
import { getCachedRuntimePlatformKnobs } from "./platform-settings.service";
import { redactLoggedSecrets } from "./secret-log-redaction";
import {
  type VictoriaProjectLog,
  victoriaLogsService,
} from "./victorialogs.service";

export const DEFAULT_BACKUP_CLEANUP_ROOT = "/opt/supacloud/backups";
export const DEFAULT_UPGRADE_STAGE_ROOT = "/var/lib/supacloud/upgrade-staging";
export const DEFAULT_UPGRADE_RUN_ROOT = "/var/lib/supacloud/upgrade-runs";
export const DEFAULT_UPGRADE_LOG_ROOT = "/var/log/supacloud";
export const DEFAULT_MANAGEMENT_BINARY_PATH = "/usr/local/bin/supacloud";

const BACKUP_DIR_PATTERN =
  /^supacloud-[A-Za-z0-9._-]+-\d{8}T\d{6}Z-[A-Za-z0-9._-]+$/;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const PLAN_SHA256_PATTERN = /^[a-f0-9]{64}$/;
const EXACT_STABLE_SEMVER = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const UUID_V4_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CERT_RENEW_WINDOW_MS = 60 * 86_400_000; // Renew when >= 60 days old (30d before 90d expiry)

export type CanonicalPlatformService =
  | "supacloud"
  | "edge_runtime"
  | "gateway"
  | "storage"
  | "realtime"
  | "postgresql"
  | "pgredis"
  | "opsd"
  | "data_gateway"
  | "worker_supervisor";

export type PlatformServiceAction =
  | "status"
  | "start"
  | "stop"
  | "restart"
  | "reload";

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type CommandRunner = (
  cmd: string[],
  timeoutMs?: number,
) => Promise<CommandResult>;

const PLATFORM_UNIT_ALIASES: Readonly<Record<string, CanonicalPlatformService>> = {
  supacloud: "supacloud",
  management_api: "supacloud",
  "management-api": "supacloud",
  edge_runtime: "edge_runtime",
  "edge-runtime": "edge_runtime",
  gateway: "gateway",
  "edge-gateway": "gateway",
  pingap: "gateway",
  storage: "storage",
  realtime: "realtime",
  postgresql: "postgresql",
  patroni: "postgresql",
  pgredis: "pgredis",
  "pgredis-runtime": "pgredis",
  opsd: "opsd",
  data_gateway: "data_gateway",
  "data-gateway": "data_gateway",
  worker_supervisor: "worker_supervisor",
  "worker-supervisor": "worker_supervisor",
};

const PLATFORM_LOG_UNITS: Readonly<
  Record<CanonicalPlatformService, readonly string[]>
> = {
  supacloud: ["supacloud.service"],
  edge_runtime: ["supacloud-edge-runtime.service"],
  gateway: ["supacloud-edge-gateway.service"],
  storage: ["supacloud-storage.service"],
  realtime: ["supacloud-realtime-gateway.service", "supacloud-realtime.service"],
  postgresql: ["patroni.service"],
  pgredis: ["supacloud-data-gateway.service"],
  opsd: ["supacloud-opsd.service"],
  data_gateway: ["supacloud-data-gateway.service"],
  worker_supervisor: ["supacloud-worker-supervisor.service"],
};

export class SystemOpsValidationError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(message: string, code = "VALIDATION_ERROR", statusCode = 400) {
    super(message);
    this.name = "SystemOpsValidationError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

async function defaultRunCommand(
  cmd: string[],
  timeoutMs = 15_000,
): Promise<CommandResult> {
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => {
    try {
      proc.kill("SIGKILL");
    } catch {
      /* ignore */
    }
  }, timeoutMs);
  try {
    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { exitCode, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

function sanitizeLogText(text: string): string {
  return redactLoggedSecrets(redactLogMessage(text));
}

function resolvePlatformLogUnits(unitOrService?: string): string[] {
  if (!unitOrService || unitOrService === "all") {
    return Object.values(PLATFORM_LOG_UNITS).flat();
  }
  const normalized = unitOrService.trim().toLowerCase().replace(/\.service$/, "");
  const canonical = PLATFORM_UNIT_ALIASES[normalized];
  if (!canonical) {
    throw new SystemOpsValidationError(
      `Unsupported platform unit '${unitOrService}'. Supported: supacloud, edge_runtime, gateway, storage, realtime, postgresql, pgredis, opsd, data_gateway, worker_supervisor, all`,
      "INVALID_PLATFORM_UNIT",
      400,
    );
  }
  return [...PLATFORM_LOG_UNITS[canonical]];
}

export function resolveCanonicalPlatformService(
  rawService: string,
): CanonicalPlatformService {
  const normalized = rawService.trim().toLowerCase().replace(/\.service$/, "");
  const canonical = PLATFORM_UNIT_ALIASES[normalized];
  if (!canonical) {
    throw new SystemOpsValidationError(
      `Unknown platform service '${rawService}'. Supported: supacloud, edge_runtime, gateway, storage, realtime, postgresql, pgredis, opsd, data_gateway, worker_supervisor`,
      "UNKNOWN_PLATFORM_SERVICE",
      400,
    );
  }
  return canonical;
}

function systemdUnitForService(service: CanonicalPlatformService): string {
  switch (service) {
    case "supacloud":
      return "supacloud.service";
    case "edge_runtime":
      return "supacloud-edge-runtime.service";
    case "gateway":
      return "supacloud-edge-gateway.service";
    case "storage":
      return "supacloud-storage.service";
    case "realtime":
      return config.realtimeEngine === "container"
        ? "supacloud-realtime.service"
        : "supacloud-realtime-gateway.service";
    case "postgresql":
      return "patroni.service";
    case "pgredis":
      return "supacloud-data-gateway.service";
    case "opsd":
      return "supacloud-opsd.service";
    case "data_gateway":
      return "supacloud-data-gateway.service";
    case "worker_supervisor":
      return "supacloud-worker-supervisor.service";
  }
}

export interface SystemLogQueryOptions {
  unit?: string;
  service?: string;
  search?: string;
  start?: string;
  end?: string;
  limit?: number;
  offset?: number;
  source?: "auto" | "victorialogs" | "journald";
}

export interface SystemLogQueryResponse {
  backend: "victorialogs" | "journald";
  units: string[];
  result: VictoriaProjectLog[];
  pagination: {
    limit: number;
    offset: number;
    total: number;
  };
}

function parseJournalJsonLines(
  stdout: string,
  search: string | undefined,
  limit: number,
): VictoriaProjectLog[] {
  const needle = search?.trim().toLowerCase();
  const entries: VictoriaProjectLog[] = [];
  for (const rawLine of stdout.split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    try {
      const record = JSON.parse(trimmed) as Record<string, unknown>;
      const rawMessage = typeof record.MESSAGE === "string" ? record.MESSAGE : "";
      if (!rawMessage) continue;
      const sanitized = sanitizeLogText(rawMessage);
      if (needle && !sanitized.toLowerCase().includes(needle)) continue;
      const micros = Number(record.__REALTIME_TIMESTAMP);
      const timestamp = Number.isFinite(micros)
        ? new Date(micros / 1000).toISOString()
        : new Date().toISOString();
      const unit =
        typeof record._SYSTEMD_UNIT === "string"
          ? record._SYSTEMD_UNIT
          : "system";
      const priority = Number(record.PRIORITY);
      const severity: VictoriaProjectLog["severity"] =
        Number.isFinite(priority) && priority <= 3
          ? "error"
          : Number.isFinite(priority) && priority === 4
            ? "warning"
            : Number.isFinite(priority) && priority >= 7
              ? "debug"
              : "info";
      entries.push({
        id: `journal-${timestamp}-${entries.length}`,
        timestamp,
        event_message: sanitized,
        severity,
        service: unit.replace(/\.service$/, ""),
        metadata: { _SYSTEMD_UNIT: unit },
      });
    } catch {
      /* ignore non-json journal markers */
    }
  }
  return entries.slice(-limit);
}

export async function queryPlatformSystemLogs(
  input: SystemLogQueryOptions,
  deps: {
    queryVictoria?: (query: {
      service?: string;
      units?: readonly string[];
      search?: string;
      start?: string;
      end?: string;
      limit?: number;
      offset?: number;
    }) => Promise<VictoriaProjectLog[]>;
    runCommand?: CommandRunner;
    journalEnabled?: boolean;
  } = {},
): Promise<SystemLogQueryResponse> {
  const limit = input.limit ?? 200;
  const offset = input.offset ?? 0;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
    throw new SystemOpsValidationError(
      "Log query limit must be an integer between 1 and 1000",
    );
  }
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 1_000_000) {
    throw new SystemOpsValidationError(
      "Log query offset must be an integer between 0 and 1000000",
    );
  }
  const source = input.source ?? "auto";
  if (!["auto", "victorialogs", "journald"].includes(source)) {
    throw new SystemOpsValidationError(
      "Log source must be auto, victorialogs, or journald",
    );
  }

  const units = resolvePlatformLogUnits(input.unit || input.service);
  const queryVictoria =
    deps.queryVictoria ??
    ((query) => victoriaLogsService.querySystemLogs(query));
  const runCommand = deps.runCommand ?? defaultRunCommand;
  const journalEnabled = deps.journalEnabled ?? config.logCollectorJournalEnabled;

  if (source !== "journald") {
    try {
      const records = await queryVictoria({
        units,
        search: input.search,
        start: input.start,
        end: input.end,
        limit,
        offset,
      });
      const sanitized = records.map((item) => ({
        ...item,
        event_message: sanitizeLogText(item.event_message),
        metadata: {
          ...(typeof item.metadata._SYSTEMD_UNIT === "string"
            ? { _SYSTEMD_UNIT: item.metadata._SYSTEMD_UNIT }
            : {}),
          ...(typeof item.metadata.service === "string"
            ? { service: item.metadata.service }
            : {}),
        },
      }));
      return {
        backend: "victorialogs",
        units,
        result: sanitized,
        pagination: { limit, offset, total: sanitized.length },
      };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      if (/^(Invalid|Log query|start |end )/.test(message)) {
        throw new SystemOpsValidationError(message);
      }
      if (source === "victorialogs" || !journalEnabled) {
        throw error;
      }
    }
  }

  if (!journalEnabled) {
    throw new SystemOpsValidationError(
      "Host journald querying is disabled in this runtime profile",
      "JOURNALD_UNAVAILABLE",
      501,
    );
  }

  const fetchLines = Math.min(2000, Math.max(limit * 2, 200));
  const args = [
    "journalctl",
    "--no-pager",
    "--output=json",
    "-n",
    String(fetchLines),
    ...units.flatMap((unit) => ["-u", unit]),
  ];
  if (input.start) {
    const parsed = Date.parse(input.start);
    if (!Number.isFinite(parsed)) {
      throw new SystemOpsValidationError("start must be an ISO timestamp");
    }
    args.push(`--since=${new Date(parsed).toISOString()}`);
  }
  if (input.end) {
    const parsed = Date.parse(input.end);
    if (!Number.isFinite(parsed)) {
      throw new SystemOpsValidationError("end must be an ISO timestamp");
    }
    args.push(`--until=${new Date(parsed).toISOString()}`);
  }

  const execution = await runCommand(args, 15_000);
  if (execution.exitCode !== 0) {
    throw new Error(
      `journalctl failed (exit ${execution.exitCode}): ${sanitizeLogText(execution.stderr.slice(-300))}`,
    );
  }
  const result = parseJournalJsonLines(execution.stdout, input.search, limit);
  return {
    backend: "journald",
    units,
    result,
    pagination: { limit, offset: 0, total: result.length },
  };
}

export interface PlatformServiceControlReceipt {
  service: CanonicalPlatformService;
  action: PlatformServiceAction;
  mode: "systemd" | "embedded" | "detached_systemd_timer";
  unit: string;
  active?: boolean;
  scheduled?: boolean;
  success: boolean;
  message: string;
}

export async function controlPlatformService(
  rawService: string,
  rawAction: string,
  deps: {
    edgeRuntimeMode?: "embedded" | "external";
    edgeRuntimePort?: number;
    runCommand?: CommandRunner;
    probeEdgeHealth?: (port: number) => Promise<boolean>;
    probeWorkerSupervisor?: () => Promise<{
      ok: boolean;
      transport: "uds" | "tcp";
      target: string;
      disableTcp: boolean;
      error?: string;
    }>;
    reconcileRealtimeTenants?: () => Promise<void>;
    embeddedEdge?: {
      start: () => Promise<void>;
      stop: () => void;
    };
  } = {},
): Promise<PlatformServiceControlReceipt> {
  const service = resolveCanonicalPlatformService(rawService);
  const validActions: readonly PlatformServiceAction[] = [
    "status",
    "start",
    "stop",
    "restart",
    "reload",
  ];
  if (!validActions.includes(rawAction as PlatformServiceAction)) {
    throw new SystemOpsValidationError(
      `Invalid service action '${rawAction}'. Must be one of: ${validActions.join(", ")}`,
      "INVALID_SERVICE_ACTION",
      400,
    );
  }
  const action = rawAction as PlatformServiceAction;
  const runCommand = deps.runCommand ?? defaultRunCommand;
  const edgeMode = deps.edgeRuntimeMode ?? config.edgeRuntimeMode;
  const edgePort = deps.edgeRuntimePort ?? config.edgeRuntimePort;
  const embeddedEdge = deps.embeddedEdge ?? edgeRuntimeManager;
  const probeEdgeHealth =
    deps.probeEdgeHealth ??
    (async (port: number) => {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`, {
          signal: AbortSignal.timeout(2_000),
        });
        return res.ok;
      } catch {
        return false;
      }
    });

  if (service === "supacloud") {
    if (action === "stop") {
      throw new SystemOpsValidationError(
        "Stopping supacloud.service over its own HTTP endpoint is prohibited to prevent control-plane lockout; use restart or out-of-band SSH",
        "MANAGEMENT_STOP_FORBIDDEN",
        409,
      );
    }
    if (action === "status") {
      return {
        service,
        action,
        mode: "systemd",
        unit: "supacloud.service",
        active: true,
        success: true,
        message: "Service supacloud is active",
      };
    }
    if (action === "restart" || action === "reload") {
      const transientUnit = `supacloud-self-restart-${Date.now()}`;
      const result = await runCommand(
        [
          "systemd-run",
          "--quiet",
          "--collect",
          `--unit=${transientUnit}`,
          "--on-active=1s",
          "systemctl",
          "restart",
          "supacloud.service",
        ],
        10_000,
      );
      return {
        service,
        action,
        mode: "detached_systemd_timer",
        unit: "supacloud.service",
        scheduled: result.exitCode === 0,
        success: result.exitCode === 0,
        message:
          result.exitCode === 0
            ? "Detached supacloud.service restart scheduled (+1s)"
            : `Failed to schedule supacloud.service restart (exit code: ${result.exitCode})`,
      };
    }
  }

  if (service === "edge_runtime" && edgeMode === "embedded") {
    if (action === "reload") {
      throw new SystemOpsValidationError(
        "Action reload is not supported for embedded Edge Runtime; use restart",
        "UNSUPPORTED_EMBEDDED_ACTION",
        400,
      );
    }
    if (action === "status") {
      const active = await probeEdgeHealth(edgePort);
      return {
        service,
        action,
        mode: "embedded",
        unit: "embedded:edge-runtime",
        active,
        success: true,
        message: active
          ? "Embedded Edge Runtime is active"
          : "Embedded Edge Runtime is inactive",
      };
    }
    if (action === "stop") {
      embeddedEdge.stop();
      return {
        service,
        action,
        mode: "embedded",
        unit: "embedded:edge-runtime",
        active: false,
        success: true,
        message: "Embedded Edge Runtime stopped",
      };
    }
    if (action === "restart") {
      embeddedEdge.stop();
      await embeddedEdge.start();
      return {
        service,
        action,
        mode: "embedded",
        unit: "embedded:edge-runtime",
        active: true,
        success: true,
        message: "Embedded Edge Runtime restarted",
      };
    }
    await embeddedEdge.start();
    return {
      service,
      action,
      mode: "embedded",
      unit: "embedded:edge-runtime",
      active: true,
      success: true,
      message: "Embedded Edge Runtime started",
    };
  }

  const unit = systemdUnitForService(service);
  if (action === "status") {
    const statusRes = await runCommand(["systemctl", "is-active", unit], 10_000);
    const unitActive = statusRes.exitCode === 0 && statusRes.stdout.trim() === "active";
    if (service === "worker_supervisor") {
      const {
        defaultIsUnixSocketFile,
        probeWorkerSupervisorHealth,
        resolveWorkerSupervisorTransport,
      } = await import("./worker-supervisor-health");
      const wsupTransport = resolveWorkerSupervisorTransport();
      const socketReady =
        wsupTransport.udsPath !== null &&
        (await defaultIsUnixSocketFile(wsupTransport.udsPath));
      if (
        deps.probeWorkerSupervisor !== undefined ||
        wsupTransport.disableTcp ||
        wsupTransport.udsExplicitlyConfigured ||
        socketReady
      ) {
        const probe =
          deps.probeWorkerSupervisor !== undefined
            ? await deps.probeWorkerSupervisor()
            : await probeWorkerSupervisorHealth();
        const active = unitActive
          ? probe.ok
          : probe.ok && probe.transport === "uds";
        return {
          service,
          action,
          mode: "systemd",
          unit,
          active,
          success: true,
          message: active
            ? `Service ${service} is active (${probe.target})`
            : `Service ${service} is inactive (${probe.target}: ${probe.error ?? (statusRes.stdout.trim() || "unreachable")})`,
        };
      }
    }
    return {
      service,
      action,
      mode: "systemd",
      unit,
      active: unitActive,
      success: true,
      message: `Service ${service} is ${statusRes.stdout.trim() || "inactive"}`,
    };
  }

  const controlRes = await runCommand(["systemctl", action, unit], 30_000);
  if (
    controlRes.exitCode === 0 &&
    service === "realtime" &&
    (action === "start" || action === "restart" || action === "reload")
  ) {
    const reconcileRealtime =
      deps.reconcileRealtimeTenants ??
      (deps.runCommand
        ? undefined
        : async () => {
            const { realtimeService } = await import("./realtime.service");
            const report = await realtimeService.reconcileTenants({ onlyMissing: true, waitForReady: true });
            if (!report.gatewayReachable || report.failed.length > 0) {
              logger.warn("[SystemServices] Post-start Realtime tenant reconciliation incomplete", {
                gatewayReachable: report.gatewayReachable,
                failed: report.failed.length,
              });
            }
          });
    if (reconcileRealtime) {
      try {
        await reconcileRealtime();
      } catch (error: unknown) {
        logger.warn("[SystemServices] Post-start Realtime tenant reconciliation failed (non-fatal)", {
          unit,
          action,
          error: sanitizeLogText(error instanceof Error ? error.message : String(error)),
        });
      }
    }
  }
  if (
    controlRes.exitCode === 0 &&
    (service === "opsd" || service === "data_gateway") &&
    (action === "start" || action === "restart" || action === "reload") &&
    !deps.runCommand
  ) {
    try {
      const { rustOpsdService } = await import("./rust-opsd.service");
      await rustOpsdService.reconcileTenantsFromDatabase();
    } catch (error: unknown) {
      logger.warn("[SystemServices] Post-start Rust data-gateway snapshot reconciliation failed (non-fatal)", {
        unit,
        action,
        error: sanitizeLogText(error instanceof Error ? error.message : String(error)),
      });
    }
  }
  return {
    service,
    action,
    mode: "systemd",
    unit,
    success: controlRes.exitCode === 0,
    message:
      controlRes.exitCode === 0
        ? `Service ${service} ${action} succeeded`
        : `Service ${service} ${action} failed (exit code: ${controlRes.exitCode})`,
  };
}

export interface DiskWatermarkSnapshot {
  total_bytes: number;
  available_bytes: number;
  available_gb: number;
  min_disk_gb: number;
  low_disk_watermark: boolean;
}

export interface GcCandidateEntry {
  kind: "rollback_backup" | "upgrade_run_record";
  path: string;
  companion_log_path?: string;
  status: string;
  finished_at: string;
  bytes: number;
}

export interface SystemGcPlan {
  schema: "supacloud.system.gc-plan.v1";
  backup_root: string;
  upgrade_runs_root: string;
  before: string;
  keep_latest: number;
  max_age_days: number;
  policy_tightened_by_low_disk: boolean;
  disk: DiskWatermarkSnapshot;
  plan_sha256: string;
  candidate_count: number;
  reclaimable_bytes: number;
  candidates: GcCandidateEntry[];
}

export interface SystemGcApplyResult {
  schema: "supacloud.system.gc-apply.v1";
  plan_sha256: string;
  deleted_count: number;
  freed_bytes: number;
  policy_tightened_by_low_disk: boolean;
  skipped_due_to_upgrade_lock: boolean;
  disk_before: DiskWatermarkSnapshot;
  disk_after: DiskWatermarkSnapshot;
}

export interface SystemGcOptions {
  before?: string;
  keepLatest?: number;
  maxAgeDays?: number;
  expectedPlanSha256?: string;
  policyMode?: "manual" | "auto";
}

export interface SystemGcDependencies {
  backupRoot?: string;
  upgradeRunsRoot?: string;
  upgradeLogRoot?: string;
  lockPath?: string;
  nowMs?: number;
  inspectDisk?: (targetPath: string, minDiskGb: number) => Promise<DiskWatermarkSnapshot>;
  acquireLock?: (lockPath: string) => SupaCloudUpgradeLock;
}

function validateIsoDate(value: string): string {
  if (!ISO_DATE_PATTERN.test(value)) {
    throw new SystemOpsValidationError("before must be an ISO date (YYYY-MM-DD)");
  }
  const parsed = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 10) !== value) {
    throw new SystemOpsValidationError("before must be a valid ISO date (YYYY-MM-DD)");
  }
  return value;
}

async function defaultInspectDisk(
  targetPath: string,
  minDiskGb: number,
): Promise<DiskWatermarkSnapshot> {
  const probePath = await lstat(targetPath)
    .then(() => targetPath)
    .catch(() => "/");
  const fsStats = await statfs(probePath);
  const blockSize = Number(fsStats.bsize);
  const totalBytes = Number(fsStats.blocks) * blockSize;
  const availableBytes = Number(fsStats.bavail) * blockSize;
  const availableGb = Number((availableBytes / 1024 / 1024 / 1024).toFixed(2));
  return {
    total_bytes: totalBytes,
    available_bytes: availableBytes,
    available_gb: availableGb,
    min_disk_gb: minDiskGb,
    low_disk_watermark: availableGb < minDiskGb,
  };
}

async function computeDirectoryBytesSafe(
  dirPath: string,
  expectedDev: number,
): Promise<number> {
  const info = await lstat(dirPath);
  if (info.isSymbolicLink() || info.dev !== expectedDev) return 0;
  if (info.isFile()) return info.size;
  if (!info.isDirectory()) return 0;
  const entries = await readdir(dirPath, { withFileTypes: true });
  let total = info.size;
  for (const entry of entries) {
    const childPath = path.join(dirPath, entry.name);
    const childStat = await lstat(childPath).catch(() => null);
    if (!childStat || childStat.isSymbolicLink() || childStat.dev !== expectedDev) {
      continue;
    }
    if (childStat.isDirectory()) {
      total += await computeDirectoryBytesSafe(childPath, expectedDev);
    } else if (childStat.isFile()) {
      total += childStat.size;
    }
  }
  return total;
}

function computeGcPlanSha256(candidates: readonly GcCandidateEntry[]): string {
  const manifest = candidates
    .map(
      (item) =>
        `${item.kind}\t${item.finished_at}\t${item.status}\t${item.bytes}\t${item.path}`,
    )
    .join("\n");
  return createHash("sha256").update(manifest).digest("hex");
}

async function collectRollbackBackupCandidates(
  backupRoot: string,
  beforeDate: string,
  keepLatest: number,
): Promise<GcCandidateEntry[]> {
  const rootStat = await lstat(backupRoot).catch(() => null);
  if (!rootStat || !rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    return [];
  }
  const entries = await readdir(backupRoot, { withFileTypes: true }).catch(
    () => [],
  );
  const completed: GcCandidateEntry[] = [];
  for (const entry of entries) {
    if (!BACKUP_DIR_PATTERN.test(entry.name)) continue;
    const candidatePath = path.join(backupRoot, entry.name);
    const candidateStat = await lstat(candidatePath).catch(() => null);
    if (
      !candidateStat ||
      !candidateStat.isDirectory() ||
      candidateStat.isSymbolicLink() ||
      candidateStat.dev !== rootStat.dev
    ) {
      continue;
    }
    const statusPath = path.join(candidatePath, "transaction-status.json");
    const statusStat = await lstat(statusPath).catch(() => null);
    if (
      !statusStat ||
      !statusStat.isFile() ||
      statusStat.isSymbolicLink() ||
      statusStat.size > 65_536
    ) {
      continue;
    }
    try {
      const parsed = JSON.parse(
        await readFile(statusPath, "utf8"),
      ) as Record<string, unknown>;
      const status = typeof parsed.status === "string" ? parsed.status : "";
      if (status !== "committed" && status !== "rolled_back") continue;
      const finishedAt =
        typeof parsed.finishedAt === "string" ? parsed.finishedAt : "";
      const finishedDate = finishedAt.slice(0, 10);
      if (!ISO_DATE_PATTERN.test(finishedDate) || !Number.isFinite(Date.parse(finishedAt))) {
        continue;
      }
      const bytes = await computeDirectoryBytesSafe(
        candidatePath,
        rootStat.dev,
      );
      completed.push({
        kind: "rollback_backup",
        path: candidatePath,
        status,
        finished_at: finishedAt,
        bytes,
      });
    } catch {
      continue;
    }
  }

  completed.sort((left, right) =>
    right.finished_at.localeCompare(left.finished_at),
  );
  return completed
    .slice(keepLatest)
    .filter((entry) => entry.finished_at.slice(0, 10) < beforeDate);
}

async function collectStaleUpgradeRunCandidates(
  upgradeRunsRoot: string,
  upgradeLogRoot: string,
  beforeDate: string,
  keepLatest: number,
): Promise<GcCandidateEntry[]> {
  const rootStat = await lstat(upgradeRunsRoot).catch(() => null);
  if (!rootStat || !rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    return [];
  }
  const entries = await readdir(upgradeRunsRoot, { withFileTypes: true }).catch(
    () => [],
  );
  const completed: GcCandidateEntry[] = [];
  for (const entry of entries) {
    if (!entry.name.endsWith(".status")) continue;
    const transactionId = entry.name.slice(0, -".status".length);
    if (!UUID_V4_PATTERN.test(transactionId)) continue;
    const statusFile = path.join(upgradeRunsRoot, entry.name);
    const info = await lstat(statusFile).catch(() => null);
    if (!info || !info.isFile() || info.isSymbolicLink() || info.size > 4096) {
      continue;
    }
    const statusText = (await readFile(statusFile, "utf8").catch(() => ""))
      .split(/\r?\n/)[0]
      ?.trim() ?? "";
    if (statusText !== "SUCCEEDED" && !statusText.startsWith("FAILED:")) {
      continue;
    }
    const finishedAt = new Date(info.mtimeMs).toISOString();
    const logPath = path.join(upgradeLogRoot, `upgrade-${transactionId}.log`);
    const logInfo = await lstat(logPath).catch(() => null);
    const hasSafeLog = Boolean(
      logInfo && logInfo.isFile() && !logInfo.isSymbolicLink(),
    );
    const bytes = info.size + (hasSafeLog && logInfo ? logInfo.size : 0);
    completed.push({
      kind: "upgrade_run_record",
      path: statusFile,
      ...(hasSafeLog ? { companion_log_path: logPath } : {}),
      status: statusText,
      finished_at: finishedAt,
      bytes,
    });
  }

  completed.sort((left, right) =>
    right.finished_at.localeCompare(left.finished_at),
  );
  return completed
    .slice(keepLatest)
    .filter((entry) => entry.finished_at.slice(0, 10) < beforeDate);
}

export async function planSystemGarbageCollection(
  options: SystemGcOptions = {},
  deps: SystemGcDependencies = {},
): Promise<SystemGcPlan> {
  const knobs = getCachedRuntimePlatformKnobs();
  const backupRoot = path.resolve(deps.backupRoot ?? DEFAULT_BACKUP_CLEANUP_ROOT);
  const upgradeRunsRoot = path.resolve(
    deps.upgradeRunsRoot ?? DEFAULT_UPGRADE_RUN_ROOT,
  );
  const upgradeLogRoot = path.resolve(
    deps.upgradeLogRoot ?? DEFAULT_UPGRADE_LOG_ROOT,
  );
  const nowMs = deps.nowMs ?? Date.now();
  const inspectDisk = deps.inspectDisk ?? defaultInspectDisk;
  const disk = await inspectDisk(backupRoot, knobs.minDiskGb);

  let keepLatest = options.keepLatest ?? knobs.autoGcKeepLatest;
  if (!Number.isInteger(keepLatest) || keepLatest < 1 || keepLatest > 100) {
    throw new SystemOpsValidationError(
      "keep_latest must be an integer between 1 and 100",
    );
  }
  let maxAgeDays = options.maxAgeDays ?? knobs.autoGcMaxAgeDays;
  if (!Number.isInteger(maxAgeDays) || maxAgeDays < 0 || maxAgeDays > 3650) {
    throw new SystemOpsValidationError(
      "max_age_days must be an integer between 0 and 3650",
    );
  }

  let policyTightened = false;
  if (options.policyMode === "auto" && disk.low_disk_watermark) {
    const tightenedKeep = Math.min(keepLatest, knobs.autoGcLowDiskKeepLatest);
    const tightenedAge = Math.min(maxAgeDays, knobs.autoGcLowDiskMaxAgeDays);
    if (tightenedKeep < keepLatest || tightenedAge < maxAgeDays) {
      policyTightened = true;
      keepLatest = tightenedKeep;
      maxAgeDays = tightenedAge;
    }
  }

  const before = options.before
    ? validateIsoDate(options.before)
    : new Date(nowMs - maxAgeDays * 86_400_000 + (maxAgeDays === 0 ? 86_400_000 : 0))
        .toISOString()
        .slice(0, 10);

  const [backupCandidates, runRecordCandidates] = await Promise.all([
    collectRollbackBackupCandidates(backupRoot, before, keepLatest),
    collectStaleUpgradeRunCandidates(
      upgradeRunsRoot,
      upgradeLogRoot,
      before,
      keepLatest,
    ),
  ]);
  const candidates = [...backupCandidates, ...runRecordCandidates];
  const planSha256 = computeGcPlanSha256(candidates);
  const reclaimableBytes = candidates.reduce((sum, item) => sum + item.bytes, 0);

  return {
    schema: "supacloud.system.gc-plan.v1",
    backup_root: backupRoot,
    upgrade_runs_root: upgradeRunsRoot,
    before,
    keep_latest: keepLatest,
    max_age_days: maxAgeDays,
    policy_tightened_by_low_disk: policyTightened,
    disk,
    plan_sha256: planSha256,
    candidate_count: candidates.length,
    reclaimable_bytes: reclaimableBytes,
    candidates,
  };
}

export async function applySystemGarbageCollection(
  options: SystemGcOptions = {},
  deps: SystemGcDependencies = {},
): Promise<SystemGcApplyResult> {
  if (
    options.expectedPlanSha256 !== undefined &&
    !PLAN_SHA256_PATTERN.test(options.expectedPlanSha256)
  ) {
    throw new SystemOpsValidationError(
      "expected_plan_sha256 must be a lowercase 64-char SHA-256 hex digest",
    );
  }
  const knobs = getCachedRuntimePlatformKnobs();
  const backupRoot = path.resolve(deps.backupRoot ?? DEFAULT_BACKUP_CLEANUP_ROOT);
  const upgradeRunsRoot = path.resolve(
    deps.upgradeRunsRoot ?? DEFAULT_UPGRADE_RUN_ROOT,
  );
  const lockPath = deps.lockPath ?? SUPACLOUD_UPGRADE_LOCK_PATH;
  const acquireLock = deps.acquireLock ?? acquireSupaCloudUpgradeLock;
  const inspectDisk = deps.inspectDisk ?? defaultInspectDisk;

  let lock: SupaCloudUpgradeLock;
  try {
    lock = acquireLock(lockPath);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    if (options.policyMode === "auto" && message.includes("already running")) {
      const disk = await inspectDisk(backupRoot, knobs.minDiskGb);
      return {
        schema: "supacloud.system.gc-apply.v1",
        plan_sha256: "0".repeat(64),
        deleted_count: 0,
        freed_bytes: 0,
        policy_tightened_by_low_disk: false,
        skipped_due_to_upgrade_lock: true,
        disk_before: disk,
        disk_after: disk,
      };
    }
    throw new SystemOpsValidationError(
      "Cannot execute garbage collection while a platform upgrade holds the upgrade lock",
      "UPGRADE_LOCK_BUSY",
      409,
    );
  }

  try {
    const plan = await planSystemGarbageCollection(options, deps);
    if (
      options.expectedPlanSha256 !== undefined &&
      plan.plan_sha256 !== options.expectedPlanSha256
    ) {
      throw new SystemOpsValidationError(
        `GC plan SHA-256 mismatch (expected ${options.expectedPlanSha256}, current ${plan.plan_sha256})`,
        "PLAN_SHA256_MISMATCH",
        409,
      );
    }

    const backupRootStat = await lstat(backupRoot).catch(() => null);
    let deletedCount = 0;
    let freedBytes = 0;

    for (const candidate of plan.candidates) {
      if (candidate.kind === "rollback_backup") {
        const resolved = path.resolve(candidate.path);
        if (
          !backupRootStat ||
          !resolved.startsWith(`${backupRoot}${path.sep}`)
        ) {
          throw new SystemOpsValidationError(
            "GC candidate escaped backup root",
            "GC_CANDIDATE_ESCAPED",
            409,
          );
        }
        const stat = await lstat(resolved).catch(() => null);
        if (
          !stat ||
          !stat.isDirectory() ||
          stat.isSymbolicLink() ||
          stat.dev !== backupRootStat.dev
        ) {
          continue;
        }
        await rm(resolved, { recursive: true, force: false });
        deletedCount += 1;
        freedBytes += candidate.bytes;
      } else {
        const resolvedStatus = path.resolve(candidate.path);
        if (!resolvedStatus.startsWith(`${upgradeRunsRoot}${path.sep}`)) {
          continue;
        }
        const statusInfo = await lstat(resolvedStatus).catch(() => null);
        if (!statusInfo || !statusInfo.isFile() || statusInfo.isSymbolicLink()) {
          continue;
        }
        await rm(resolvedStatus, { force: true });
        if (candidate.companion_log_path) {
          const logInfo = await lstat(candidate.companion_log_path).catch(
            () => null,
          );
          if (logInfo && logInfo.isFile() && !logInfo.isSymbolicLink()) {
            await rm(candidate.companion_log_path, { force: true });
          }
        }
        deletedCount += 1;
        freedBytes += candidate.bytes;
      }
    }

    const diskAfter = await inspectDisk(backupRoot, knobs.minDiskGb);
    return {
      schema: "supacloud.system.gc-apply.v1",
      plan_sha256: plan.plan_sha256,
      deleted_count: deletedCount,
      freed_bytes: freedBytes,
      policy_tightened_by_low_disk: plan.policy_tightened_by_low_disk,
      skipped_due_to_upgrade_lock: false,
      disk_before: plan.disk,
      disk_after: diskAfter,
    };
  } finally {
    lock.release();
  }
}

export interface AutoCertRenewSweepResult {
  checked: number;
  due: number;
  renewed: number;
  failed: number;
}

export async function sweepAutoRenewCertificates(
  deps: {
    nowMs?: number;
    listActiveProjects?: () => Promise<
      Array<{ ref: string; status?: string; config?: unknown }>
    >;
    renewProjectCert?: (ref: string) => Promise<{ success: boolean; error?: string }>;
  } = {},
): Promise<AutoCertRenewSweepResult> {
  const knobs = getCachedRuntimePlatformKnobs();
  if (!knobs.autoCertRenewEnabled) {
    return { checked: 0, due: 0, renewed: 0, failed: 0 };
  }
  const nowMs = deps.nowMs ?? Date.now();
  const listProjects =
    deps.listActiveProjects ??
    (async () => {
      const all = await projectRepository.findAll();
      return all.filter((project) => project.status === "active");
    });
  const renewCert =
    deps.renewProjectCert ??
    ((ref: string) => rustOpsdService.issueProjectCertificate(ref, { renew: true }));

  const projects = await listProjects();
  let checked = 0;
  let due = 0;
  let renewed = 0;
  let failed = 0;

  for (const project of projects) {
    const projectCfg = normalizeProjectConfig(project.config);
    const certRaw = projectCfg.certificate;
    if (!certRaw || typeof certRaw !== "object" || Array.isArray(certRaw)) {
      continue;
    }
    const cert = certRaw as Record<string, unknown>;
    if (cert.mode !== "lego" || cert.auto_renew === false) continue;
    const email = typeof cert.email === "string" ? cert.email.trim() : "";
    const domains = Array.isArray(cert.domains) ? cert.domains : [];
    const status = typeof cert.status === "string" ? cert.status : "";
    if (!email || domains.length === 0) continue;
    if (!["deployed", "issued", "configured", "error"].includes(status)) continue;

    checked += 1;
    const issuedAtMs =
      typeof cert.issued_at === "string" ? Date.parse(cert.issued_at) : Number.NaN;
    const isDue =
      !Number.isFinite(issuedAtMs) || nowMs - issuedAtMs >= CERT_RENEW_WINDOW_MS;
    if (!isDue) continue;

    due += 1;
    const outcome = await renewCert(project.ref).catch((error: unknown) => ({
      success: false,
      error: error instanceof Error ? error.message : String(error),
    }));
    if (outcome.success) {
      renewed += 1;
    } else {
      failed += 1;
      logger.warn("[AutoOps] Automated ACME certificate renewal failed", {
        ref: project.ref,
        error: sanitizeLogText(outcome.error || "unknown error"),
      });
    }
  }

  return { checked, due, renewed, failed };
}

export interface AutoOpsMaintenanceSweepResult {
  gc_deleted: number;
  gc_freed_bytes: number;
  certs_renewed: number;
  certs_failed: number;
}

export async function runAutoOpsMaintenanceSweep(
  deps: SystemGcDependencies & {
    listActiveProjects?: () => Promise<
      Array<{ ref: string; status?: string; config?: unknown }>
    >;
    renewProjectCert?: (ref: string) => Promise<{ success: boolean; error?: string }>;
  } = {},
): Promise<AutoOpsMaintenanceSweepResult> {
  const knobs = getCachedRuntimePlatformKnobs();
  let gcDeleted = 0;
  let gcFreed = 0;
  if (knobs.autoGcEnabled) {
    const gcRes = await applySystemGarbageCollection(
      { policyMode: "auto" },
      deps,
    ).catch((error: unknown) => {
      logger.debug("[AutoOps] Periodic GC sweep skipped", {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    });
    if (gcRes) {
      gcDeleted = gcRes.deleted_count;
      gcFreed = gcRes.freed_bytes;
    }
  }

  const certRes = await sweepAutoRenewCertificates({
    nowMs: deps.nowMs,
    listActiveProjects: deps.listActiveProjects,
    renewProjectCert: deps.renewProjectCert,
  }).catch(() => ({ checked: 0, due: 0, renewed: 0, failed: 0 }));

  return {
    gc_deleted: gcDeleted,
    gc_freed_bytes: gcFreed,
    certs_renewed: certRes.renewed,
    certs_failed: certRes.failed,
  };
}

export interface SystemUpgradeTriggerInput {
  version: string;
  edgeRuntimeVersion?: string;
  githubProxy?: string;
}

export interface SystemUpgradeDispatchReceipt {
  schema: "supacloud.system.upgrade-dispatch.v1";
  transaction_id: string;
  target_version: string;
  edge_runtime_version: string | null;
  unit: string;
  status: "PREPARED";
}

export interface SystemUpgradeStatusProjection {
  schema: "supacloud.system.upgrade-status.v1";
  transaction_id: string;
  lifecycle: "running" | "succeeded" | "failed";
  status: string;
  service_state: string;
  unit_load_state: string;
  summary?: string;
}

function normalizeExactSemver(raw: string, fieldName: string): string {
  const trimmed = raw.trim().replace(/^v/, "");
  if (!EXACT_STABLE_SEMVER.test(trimmed)) {
    throw new SystemOpsValidationError(
      `${fieldName} must be an exact stable semantic version (e.g. 0.139.3)`,
    );
  }
  return trimmed;
}

function normalizeGithubProxy(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/[\s\n\r;&|`$<>{}\[\]()*!?\\'"]/.test(trimmed)) {
    throw new SystemOpsValidationError("Invalid github_proxy");
  }
  if (trimmed.toLowerCase() === "direct" || trimmed.toLowerCase() === "none") {
    return trimmed.toLowerCase();
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SystemOpsValidationError("Invalid github_proxy URL");
  }
  if (parsed.protocol !== "https:") {
    throw new SystemOpsValidationError("github_proxy must use HTTPS");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new SystemOpsValidationError(
      "github_proxy must not contain credentials, query strings, or fragments",
    );
  }
  return parsed.toString();
}

function quoteShellSingle(value: string): string {
  return `'${value.split("'").join("'\\''")}'`;
}

function buildBrokerUpgradeScript(params: {
  stageDir: string;
  statusFile: string;
  logFile: string;
  binaryPath: string;
  targetVersion: string;
  edgeRuntimeVersion?: string;
  githubProxy?: string;
}): string {
  const runnerPath = path.join(params.stageDir, "runner");
  const upgradeArgs = [
    "upgrade",
    "--yes",
    "--target-version",
    quoteShellSingle(params.targetVersion),
    ...(params.edgeRuntimeVersion
      ? ["--edge-runtime-version", quoteShellSingle(params.edgeRuntimeVersion)]
      : []),
  ].join(" ");
  const proxyEnv =
    params.githubProxy && !["direct", "none"].includes(params.githubProxy)
      ? `export SUPACLOUD_GITHUB_PROXY=${quoteShellSingle(params.githubProxy)}`
      : "unset SUPACLOUD_GITHUB_PROXY SUPACLOUD_GITHUB_PROXIES";

  return [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    "umask 077",
    "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    "export PATH",
    `STAGE=${quoteShellSingle(params.stageDir)}`,
    `STATUS=${quoteShellSingle(params.statusFile)}`,
    `LOG=${quoteShellSingle(params.logFile)}`,
    `SOURCE_BIN=${quoteShellSingle(params.binaryPath)}`,
    `RUNNER=${quoteShellSingle(runnerPath)}`,
    "write_status() { local next=\"${STATUS}.next\"; printf '%s\\n' \"$1\" > \"$next\"; chmod 600 \"$next\"; mv -f \"$next\" \"$STATUS\"; }",
    "finish() {",
    "  local code=$?",
    "  trap '' HUP INT TERM",
    "  trap - EXIT",
    "  set +e",
    "  rm -rf -- \"$STAGE\" || true",
    "  if [ \"$code\" -eq 0 ]; then write_status SUCCEEDED || true; else write_status \"FAILED:${code}:TRANSACTION\" || true; fi",
    "  exit \"$code\"",
    "}",
    "trap finish EXIT",
    "trap 'exit 129' HUP",
    "trap 'exit 130' INT",
    "trap 'exit 143' TERM",
    "exec >>\"$LOG\" 2>&1",
    "write_status RUNNING",
    proxyEnv,
    "install -m 0755 \"$SOURCE_BIN\" \"$RUNNER\"",
    "\"$RUNNER\" --control-plane-upgrade-preflight",
    `\"$RUNNER\" ${upgradeArgs}`,
  ].join("\n");
}

export async function triggerSystemUpgrade(
  input: SystemUpgradeTriggerInput,
  deps: {
    edgeRuntimeMode?: "embedded" | "external";
    stageRoot?: string;
    runRoot?: string;
    logRoot?: string;
    binaryPath?: string;
    lockPath?: string;
    acquireLock?: (lockPath: string) => SupaCloudUpgradeLock;
    runCommand?: CommandRunner;
    transactionId?: string;
  } = {},
): Promise<SystemUpgradeDispatchReceipt> {
  const targetVersion = normalizeExactSemver(input.version, "version");
  const edgeRuntimeVersion = input.edgeRuntimeVersion
    ? normalizeExactSemver(input.edgeRuntimeVersion, "edge_runtime_version")
    : undefined;
  const edgeMode = deps.edgeRuntimeMode ?? config.edgeRuntimeMode;
  if (edgeRuntimeVersion && edgeMode !== "external") {
    throw new SystemOpsValidationError(
      "Edge Runtime component upgrade requires persisted EDGE_RUNTIME_MODE=external",
      "EXTERNAL_EDGE_MODE_REQUIRED",
      409,
    );
  }
  const githubProxy = normalizeGithubProxy(input.githubProxy);
  const lockPath = deps.lockPath ?? SUPACLOUD_UPGRADE_LOCK_PATH;
  const acquireLock = deps.acquireLock ?? acquireSupaCloudUpgradeLock;

  let probeLock: SupaCloudUpgradeLock;
  try {
    probeLock = acquireLock(lockPath);
  } catch {
    throw new SystemOpsValidationError(
      "Another SupaCloud upgrade transaction is currently running",
      "UPGRADE_IN_PROGRESS",
      409,
    );
  }
  probeLock.release();

  const transactionId = (deps.transactionId ?? randomUUID()).toLowerCase();
  if (!UUID_V4_PATTERN.test(transactionId)) {
    throw new SystemOpsValidationError("Invalid transaction_id");
  }

  const stageRoot = path.resolve(deps.stageRoot ?? DEFAULT_UPGRADE_STAGE_ROOT);
  const runRoot = path.resolve(deps.runRoot ?? DEFAULT_UPGRADE_RUN_ROOT);
  const logRoot = path.resolve(deps.logRoot ?? DEFAULT_UPGRADE_LOG_ROOT);
  const binaryPath = deps.binaryPath ?? DEFAULT_MANAGEMENT_BINARY_PATH;
  const runCommand = deps.runCommand ?? defaultRunCommand;

  const stageDir = path.join(stageRoot, transactionId);
  const statusFile = path.join(runRoot, `${transactionId}.status`);
  const logFile = path.join(logRoot, `upgrade-${transactionId}.log`);
  const scriptPath = path.join(stageDir, "run.sh");
  const unitName = `supacloud-upgrade-${transactionId}.service`;

  await mkdir(stageRoot, { recursive: true, mode: 0o700 });
  await mkdir(runRoot, { recursive: true, mode: 0o700 });
  await mkdir(logRoot, { recursive: true, mode: 0o700 });
  await mkdir(stageDir, { mode: 0o700 });

  try {
    await writeFile(logFile, "", { mode: 0o600, flag: "wx" });
    const nextStatus = `${statusFile}.next`;
    await writeFile(nextStatus, "PREPARED\n", { mode: 0o600 });
    await rename(nextStatus, statusFile);

    const script = buildBrokerUpgradeScript({
      stageDir,
      statusFile,
      logFile,
      binaryPath,
      targetVersion,
      edgeRuntimeVersion,
      githubProxy,
    });
    await writeFile(scriptPath, `${script}\n`, { mode: 0o700 });
    await chmod(scriptPath, 0o700);

    const launched = await runCommand(
      [
        "systemd-run",
        "--quiet",
        "--collect",
        `--unit=${unitName}`,
        "--property=Type=exec",
        "--property=KillMode=control-group",
        "--property=TimeoutStopSec=30s",
        "/bin/bash",
        scriptPath,
      ],
      15_000,
    );
    if (launched.exitCode !== 0) {
      throw new Error(
        `Failed to launch host upgrade unit (exit ${launched.exitCode}): ${sanitizeLogText(launched.stderr.slice(-300))}`,
      );
    }
  } catch (error: unknown) {
    await rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
    await rm(statusFile, { force: true }).catch(() => undefined);
    await rm(logFile, { force: true }).catch(() => undefined);
    throw error;
  }

  return {
    schema: "supacloud.system.upgrade-dispatch.v1",
    transaction_id: transactionId,
    target_version: targetVersion,
    edge_runtime_version: edgeRuntimeVersion ?? null,
    unit: unitName,
    status: "PREPARED",
  };
}

export async function inspectSystemUpgrade(
  transactionIdRaw: string,
  deps: {
    runRoot?: string;
    logRoot?: string;
    runCommand?: CommandRunner;
  } = {},
): Promise<SystemUpgradeStatusProjection> {
  if (!UUID_V4_PATTERN.test(transactionIdRaw)) {
    throw new SystemOpsValidationError(
      "transaction_id must be a valid UUID v4",
    );
  }
  const transactionId = transactionIdRaw.toLowerCase();
  const runRoot = path.resolve(deps.runRoot ?? DEFAULT_UPGRADE_RUN_ROOT);
  const logRoot = path.resolve(deps.logRoot ?? DEFAULT_UPGRADE_LOG_ROOT);
  const runCommand = deps.runCommand ?? defaultRunCommand;

  const statusFile = path.join(runRoot, `${transactionId}.status`);
  const logFile = path.join(logRoot, `upgrade-${transactionId}.log`);
  const unitName = `supacloud-upgrade-${transactionId}.service`;

  const statusStat = await lstat(statusFile).catch(() => null);
  if (!statusStat || !statusStat.isFile() || statusStat.isSymbolicLink()) {
    throw new SystemOpsValidationError(
      `Upgrade transaction ${transactionId} not found`,
      "UPGRADE_TRANSACTION_NOT_FOUND",
      404,
    );
  }

  const rawStatus =
    (await readFile(statusFile, "utf8"))
      .split(/\r?\n/)[0]
      ?.trim() || "UNKNOWN";
  const [activeRes, loadRes] = await Promise.all([
    runCommand(["systemctl", "is-active", unitName], 5_000).catch(() => ({
      exitCode: 1,
      stdout: "unknown",
      stderr: "",
    })),
    runCommand(
      ["systemctl", "show", "--property=LoadState", "--value", unitName],
      5_000,
    ).catch(() => ({ exitCode: 1, stdout: "not-found", stderr: "" })),
  ]);

  const serviceState = activeRes.stdout.trim() || "unknown";
  const unitLoadState = loadRes.stdout.trim() || "not-found";
  const lifecycle: SystemUpgradeStatusProjection["lifecycle"] =
    rawStatus === "SUCCEEDED"
      ? "succeeded"
      : rawStatus.startsWith("FAILED:")
        ? "failed"
        : "running";

  let summary: string | undefined;
  const logStat = await lstat(logFile).catch(() => null);
  if (logStat && logStat.isFile() && !logStat.isSymbolicLink()) {
    const logContent = await readFile(logFile, "utf8").catch(() => "");
    const tail = logContent.slice(-8192);
    for (const line of tail.split(/\r?\n/).reverse()) {
      if (line.startsWith("SUPACLOUD_UPGRADE_FAILURE=")) {
        try {
          const parsed = JSON.parse(
            line.slice("SUPACLOUD_UPGRADE_FAILURE=".length),
          ) as { summary?: unknown };
          if (typeof parsed.summary === "string") {
            summary = sanitizeLogText(parsed.summary).slice(0, 300);
          }
        } catch {
          /* ignore malformed failure line */
        }
        break;
      }
      if (line.startsWith("SUPACLOUD_CONTROL_PLANE_UPGRADE_SAFETY=")) {
        summary = "Verified control-plane upgrade transaction committed";
        break;
      }
    }
  }

  return {
    schema: "supacloud.system.upgrade-status.v1",
    transaction_id: transactionId,
    lifecycle,
    status: rawStatus,
    service_state: serviceState,
    unit_load_state: unitLoadState,
    ...(summary ? { summary } : {}),
  };
}

export const systemAutoOpsService = {
  queryLogs: queryPlatformSystemLogs,
  controlService: controlPlatformService,
  planGc: planSystemGarbageCollection,
  applyGc: applySystemGarbageCollection,
  sweepCertificates: sweepAutoRenewCertificates,
  runMaintenanceSweep: runAutoOpsMaintenanceSweep,
  triggerUpgrade: triggerSystemUpgrade,
  inspectUpgrade: inspectSystemUpgrade,
};
