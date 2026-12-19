import { createHash, randomUUID } from "node:crypto";
import {
  appendFile,
  chmod,
  copyFile,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  readlink,
  rename,
  rm,
  statfs,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  CORE_OFFLINE_COMPONENTS,
  DEFAULT_OFFLINE_BUNDLE_PUBLIC_KEY_PEM,
  OFFLINE_BUNDLE_MANIFEST_FILENAME,
  OFFLINE_BUNDLE_SIGNATURE_FILENAME,
  OPTIONAL_OFFLINE_ADDONS,
  classifyComponentUpgradeRisk,
  evaluateOfflineUpgradePreflight,
  offlineBundleManifestDigest,
  parseOfflineBundleManifest,
  resolveLinuxDistroCompatibility,
  verifyOfflineBundleManifestSignature,
  type LinuxDistroCompatibilityReport,
  type OfflineBundleKind,
  type OfflineBundleManifest,
  type OfflineDatabaseMode,
  type OfflineUpgradePreflightReport,
  type OfflineUpgradeRiskClass,
} from "@supacloud/delivery/offline-bundle";
import pkg from "../../package.json";
import {
  SUPACLOUD_UPGRADE_LOCK_PATH,
  acquireSupaCloudUpgradeLock,
  type SupaCloudUpgradeLock,
} from "../upgrade-lock";
import { redactLoggedSecrets } from "./secret-log-redaction";
import { SystemOpsValidationError, type CommandRunner } from "./system-auto-ops.service";

export const DEFAULT_OFFLINE_ROOT = "/var/lib/supacloud/offline-center";
export const DEFAULT_RELEASES_ROOT = "/opt/supacloud";
export const DEFAULT_HOST_AGENT_SOCKET = "/run/supacloud/lifecycle.sock";

const SAFE_ARCHIVE_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]{2,127}\.tar\.(?:xz|zst|gz)$/;

function archiveCompressionFlag(archivePath: string): string | null {
  if (archivePath.endsWith(".tar.zst")) return "--zstd";
  if (archivePath.endsWith(".tar.xz")) return "--xz";
  return null;
}

function archiveListFlags(archivePath: string, verb: "-tf" | "-tvf"): string[] {
  const compression = archiveCompressionFlag(archivePath);
  return compression ? [compression, verb, archivePath] : [verb === "-tf" ? "-tzf" : "-tvzf", archivePath];
}

function archiveExtractToStdoutFlags(archivePath: string, member: string): string[] {
  const compression = archiveCompressionFlag(archivePath);
  return compression ? [compression, "-xOf", archivePath, member] : ["-xOzf", archivePath, member];
}

const SAFE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,95}$/;
const UUID_V4_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_OFFLINE_BUNDLE_BYTES = 4 * 1024 * 1024 * 1024; // 4 GiB
const MAX_UPLOAD_CHUNKS = 4096;
const MAX_ARCHIVE_MEMBERS = 512;
const MAX_ARCHIVE_METADATA_BYTES = 16 * 1024 * 1024;
const CORE_EXTRA_ARCHIVE_FILES = [
  "install.sh",
  "bin/supacloudctl",
  "addons/README.txt",
  "supacloud.install.example.yaml",
  "systemd/supacloud-postgres.service",
  "systemd/supacloud.service",
  "systemd/supacloud-postrust.service",
  "systemd/external/supacloud.service",
  "systemd/external/supacloud-postrust.service",
] as const;

export interface InstalledComponentSnapshot {
  id: string;
  category: "core" | "addon";
  version: string | null;
  installed: boolean;
  enabled: boolean;
  status: "healthy" | "stopped" | "not_installed";
  upgradeClass: OfflineUpgradeRiskClass;
  patchStamp: string | null;
  binaryOrUnit: string;
}

export interface StagedOfflineBundleSummary {
  bundleId: string;
  fileName: string;
  archivePath: string;
  archiveSha256: string;
  archiveBytes: number;
  stagedAt: string;
  signatureVerified: boolean;
  artifactDigestsVerified: boolean;
  manifestSha256: string;
  manifest: OfflineBundleManifest;
  signatureBase64: string;
}

export interface RetainedReleaseSummary {
  releaseId: string;
  version: string;
  installedAt: string;
  active: boolean;
  path: string;
}

export interface OfflineTransactionStepEvent {
  timestamp: string;
  stage: string;
  status: "running" | "succeeded" | "failed" | "rolled_back";
  message: string;
}

export interface OfflineTransactionStatus {
  schema: "supacloud.offline.transaction.v1";
  transactionId: string;
  action: "apply_bundle" | "rollback_release";
  targetVersion: string;
  bundleId: string | null;
  riskClass: OfflineUpgradeRiskClass;
  lifecycle: "running" | "succeeded" | "failed" | "rolled_back";
  backupDirectory: string | null;
  startedAt: string;
  updatedAt: string;
  events: OfflineTransactionStepEvent[];
}

export interface OfflinePlatformOverview {
  schema: "supacloud.offline.overview.v1";
  currentVersion: string;
  activeReleaseId: string | null;
  hostAgentMode: "unix-socket-broker" | "systemd-transient-broker";
  hostCompatibility: LinuxDistroCompatibilityReport;
  diskAvailableBytes: number;
  coreComponents: InstalledComponentSnapshot[];
  optionalAddons: InstalledComponentSnapshot[];
  stagedBundles: Array<Omit<StagedOfflineBundleSummary, "archivePath" | "signatureBase64">>;
  retainedReleases: RetainedReleaseSummary[];
  recentTransactions: OfflineTransactionStatus[];
}

export interface OfflineDatabaseBackupEvidence {
  filePath: string;
  sizeBytes: number;
  sha256: string;
}

export interface OfflineReleaseActivationContext {
  runCommand: CommandRunner;
  systemdDir: string;
  databaseMode?: OfflineDatabaseMode;
}

export interface OfflineCenterDependencies {
  offlineRoot?: string;
  releasesRoot?: string;
  hostAgentSocket?: string;
  trustedPublicKeyPem?: string;
  lockPath?: string;
  systemdDir?: string;
  configDir?: string;
  databaseMode?: OfflineDatabaseMode;
  acquireLock?: (lockPath: string) => SupaCloudUpgradeLock;
  runCommand?: CommandRunner;
  probeHost?: () => Promise<LinuxDistroCompatibilityReport>;
  inspectDiskBytes?: (dirPath: string) => Promise<number>;
  backupDatabase?: (
    backupDir: string,
    manifest: OfflineBundleManifest,
    context: { runCommand: CommandRunner; configDir?: string },
  ) => Promise<OfflineDatabaseBackupEvidence>;
  activateRelease?: (
    releaseDir: string,
    manifest: OfflineBundleManifest | null,
    context: OfflineReleaseActivationContext,
  ) => Promise<void>;
  controlAddonService?: (
    addonId: string,
    enabled: boolean,
    context: { runCommand: CommandRunner },
  ) => Promise<"healthy" | "stopped">;
}

async function readOfflineInstallEnvValue(
  key: string,
  configDir = "/etc/supabase",
): Promise<string | null> {
  try {
    const text = await readFile(path.join(configDir, "install.env"), "utf8");
    const line = text
      .split(/\r?\n/)
      .reverse()
      .find((entry) => entry.startsWith(`${key}=`));
    if (!line) return null;
    let value = line.slice(key.length + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    }
    return value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

async function resolveOfflineDatabaseMode(
  configDir?: string,
  override?: OfflineDatabaseMode,
): Promise<OfflineDatabaseMode> {
  if (override) return override;
  return (await readOfflineInstallEnvValue("SUPACLOUD_DEPLOYMENT_PROFILE", configDir)) === "external"
    ? "external"
    : "bundled";
}

async function defaultRunCommand(cmd: string[], timeoutMs = 30_000) {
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

async function defaultInspectDiskBytes(targetPath: string): Promise<number> {
  const probe = await lstat(targetPath)
    .then(() => targetPath)
    .catch(() => "/");
  const stats = await statfs(probe);
  return Number(stats.bavail) * Number(stats.bsize);
}

async function hashFileSha256(filePath: string): Promise<{ sha256: string; sizeBytes: number }> {
  const hasher = createHash("sha256");
  let sizeBytes = 0;
  for await (const chunk of Bun.file(filePath).stream()) {
    const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    hasher.update(bytes);
    sizeBytes += bytes.byteLength;
  }
  return { sha256: hasher.digest("hex"), sizeBytes };
}

async function defaultBackupDatabase(
  backupDir: string,
  _manifest: OfflineBundleManifest,
  context: { runCommand: CommandRunner; configDir?: string },
): Promise<OfflineDatabaseBackupEvidence> {
  const databaseUrl = process.env["CONTROL_PLANE_DATABASE_URL"]
    ?? process.env["SUPACLOUD_DATABASE_URL"]
    ?? (await readOfflineInstallEnvValue("SUPACLOUD_DATABASE_URL", context.configDir))
    ?? "";
  if (!databaseUrl.trim()) {
    throw new SystemOpsValidationError(
      "Class-B offline upgrades require CONTROL_PLANE_DATABASE_URL or SUPACLOUD_DATABASE_URL for pg_dump",
      "CLASS_B_BACKUP_DATABASE_URL_MISSING",
      409,
    );
  }
  const dumpPath = path.join(backupDir, "control-plane.dump");
  const proc = Bun.spawn({
    cmd: ["pg_dump", "--format=custom", "--no-owner", "--no-privileges", "--file", dumpPath, databaseUrl],
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => {
    try {
      proc.kill("SIGKILL");
    } catch {
      /* ignore */
    }
  }, 300_000);
  let exitCode = 1;
  let stderr = "";
  try {
    [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  } catch (error: unknown) {
    await rm(dumpPath, { force: true }).catch(() => undefined);
    throw new Error(`pg_dump backup failed: ${redactLoggedSecrets(error instanceof Error ? error.message : String(error))}`);
  } finally {
    clearTimeout(timer);
  }
  if (exitCode !== 0) {
    await rm(dumpPath, { force: true }).catch(() => undefined);
    throw new Error(`pg_dump backup failed: ${redactLoggedSecrets(stderr.slice(-300))}`);
  }
  const info = await lstat(dumpPath).catch(() => null);
  if (!info || !info.isFile() || info.size <= 0) {
    await rm(dumpPath, { force: true }).catch(() => undefined);
    throw new Error("pg_dump produced an empty or missing backup archive");
  }
  const restoreCheck = await context.runCommand(["pg_restore", "--list", dumpPath], 30_000).catch((error: unknown) => ({
    exitCode: 1,
    stdout: "",
    stderr: error instanceof Error ? error.message : String(error),
  }));
  if (restoreCheck.exitCode !== 0) {
    await rm(dumpPath, { force: true }).catch(() => undefined);
    throw new Error(`Backup catalog validation failed: ${redactLoggedSecrets(restoreCheck.stderr.slice(-200))}`);
  }
  const digest = await hashFileSha256(dumpPath);
  if (digest.sizeBytes !== info.size || !/^[a-f0-9]{64}$/.test(digest.sha256)) {
    throw new Error("Backup archive digest changed while attesting the pg_dump output");
  }
  return { filePath: dumpPath, sizeBytes: digest.sizeBytes, sha256: digest.sha256 };
}

async function defaultControlAddonService(
  addonId: string,
  enabled: boolean,
  context: { runCommand: CommandRunner },
): Promise<"healthy" | "stopped"> {
  const metadata = OPTIONAL_ADDON_METADATA[addonId as keyof typeof OPTIONAL_ADDON_METADATA];
  if (!metadata) {
    throw new SystemOpsValidationError(`Unsupported optional addon '${addonId}'`, "UNKNOWN_ADDON", 400);
  }
  const command = enabled
    ? ["systemctl", "enable", "--now", metadata.unit]
    : ["systemctl", "disable", "--now", metadata.unit];
  const result = await context.runCommand(command, 30_000).catch((error: unknown) => ({
    exitCode: 1,
    stdout: "",
    stderr: error instanceof Error ? error.message : String(error),
  }));
  if (result.exitCode !== 0) {
    throw new SystemOpsValidationError(
      `Failed to ${enabled ? "enable" : "disable"} addon service ${metadata.unit}: ${redactLoggedSecrets(result.stderr.slice(-200))}`,
      "ADDON_SERVICE_CONTROL_FAILED",
      500,
    );
  }
  const active = await context.runCommand(["systemctl", "is-active", "--quiet", metadata.unit], 5_000).catch(() => ({
    exitCode: 1,
    stdout: "",
    stderr: "",
  }));
  if (enabled && active.exitCode !== 0) {
    throw new SystemOpsValidationError(
      `Addon service ${metadata.unit} did not become active`,
      "ADDON_SERVICE_NOT_ACTIVE",
      500,
    );
  }
  return enabled ? "healthy" : "stopped";
}

async function defaultActivateRelease(
  releaseDir: string,
  manifest: OfflineBundleManifest | null,
  context: OfflineReleaseActivationContext,
): Promise<void> {
  const databaseMode = context.databaseMode ?? "bundled";
  const imageDir = path.join(releaseDir, "core", "images");
  const images = (await readdir(imageDir).catch(() => []))
    .filter((name) => /\.(?:oci\.)?tar$/.test(name));
  if (images.length > 0 && databaseMode !== "external") {
    const podman = await context.runCommand(["podman", "--version"], 3_000).catch(() => ({ exitCode: 1 }));
    const docker = podman.exitCode === 0
      ? { exitCode: 1 }
      : await context.runCommand(["docker", "--version"], 3_000).catch(() => ({ exitCode: 1 }));
    const runtime = podman.exitCode === 0 ? "podman" : docker.exitCode === 0 ? "docker" : null;
    if (!runtime) {
      throw new SystemOpsValidationError(
        "No Podman or Docker runtime is available to load bundled OCI images",
        "CONTAINER_RUNTIME_MISSING",
        409,
      );
    }
    for (const image of images) {
      const load = await context.runCommand([runtime, "load", "-i", path.join(imageDir, image)], 120_000);
      if (load.exitCode !== 0) {
        throw new Error(`Failed to load OCI image ${image}: ${redactLoggedSecrets(load.stderr.slice(-200))}`);
      }
    }
  }

  const unitsDir = path.join(releaseDir, "systemd");
  const unitPattern = /^[a-z0-9][a-z0-9._@-]*\.service$/;
  const bundledUnitFiles = (await readdir(unitsDir).catch(() => []))
    .filter((name) => unitPattern.test(name));
  const externalUnitsDir = path.join(unitsDir, "external");
  const externalUnitFiles = databaseMode === "external"
    ? (await readdir(externalUnitsDir).catch(() => [])).filter((name) => unitPattern.test(name))
    : [];
  const unitEntries = bundledUnitFiles
    .filter((name) => databaseMode !== "external" || name !== "supacloud-postgres.service")
    .map((name) => ({ name, dir: unitsDir }));
  if (databaseMode === "external") {
    if (externalUnitFiles.length > 0) {
      const externalNames = new Set(externalUnitFiles);
      for (let index = unitEntries.length - 1; index >= 0; index -= 1) {
        if (externalNames.has(unitEntries[index]!.name)) unitEntries.splice(index, 1);
      }
      for (const name of externalUnitFiles) unitEntries.push({ name, dir: externalUnitsDir });
    }
    await context.runCommand(["systemctl", "disable", "--now", "supacloud-postgres.service"], 30_000).catch(() => ({
      exitCode: 1,
      stdout: "",
      stderr: "",
    }));
  }
  const units = new Set(unitEntries.map((entry) => entry.name));
  if (unitEntries.length > 0) {
    await mkdir(context.systemdDir, { recursive: true });
    for (const entry of unitEntries) {
      const destination = path.join(context.systemdDir, entry.name);
      await copyFile(path.join(entry.dir, entry.name), destination);
      await chmod(destination, 0o644);
    }
  }
  if (manifest?.bundle_kind === "patch" && manifest.target_component) {
    const metadata = CORE_COMPONENT_METADATA[manifest.target_component as keyof typeof CORE_COMPONENT_METADATA];
    if (metadata && !(databaseMode === "external" && metadata.unit === "supacloud-postgres.service")) {
      units.add(metadata.unit);
    }
  }
  if (units.size > 0) {
    const daemonReload = await context.runCommand(["systemctl", "daemon-reload"], 30_000);
    if (daemonReload.exitCode !== 0) {
      throw new Error(`systemctl daemon-reload failed: ${redactLoggedSecrets(daemonReload.stderr.slice(-200))}`);
    }
    for (const unit of units) {
      const enabled = await context.runCommand(["systemctl", "enable", unit], 30_000);
      if (enabled.exitCode !== 0) {
        throw new Error(`systemctl enable ${unit} failed: ${redactLoggedSecrets(enabled.stderr.slice(-200))}`);
      }
      const restarted = await context.runCommand(["systemctl", "restart", unit], 60_000);
      if (restarted.exitCode !== 0) {
        throw new Error(`systemctl restart ${unit} failed: ${redactLoggedSecrets(restarted.stderr.slice(-200))}`);
      }
    }
    for (const unit of units) {
      let active = false;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const state = await context.runCommand(["systemctl", "is-active", "--quiet", unit], 5_000)
          .catch(() => ({ exitCode: 1, stdout: "", stderr: "" }));
        if (state.exitCode === 0) {
          active = true;
          break;
        }
        await Bun.sleep(500);
      }
      if (!active) {
        throw new Error(`Release health check failed: systemd unit ${unit} is not active`);
      }
    }
  } else if (manifest?.bundle_kind === "core") {
    throw new Error("Core offline release does not contain systemd activation units");
  }
}

export async function probeLiveHostCompatibility(
  runCommand: CommandRunner = defaultRunCommand,
  offlineRoot: string = DEFAULT_OFFLINE_ROOT,
  databaseMode: OfflineDatabaseMode = "bundled",
): Promise<LinuxDistroCompatibilityReport> {
  let osReleaseText = 'ID="ubuntu"\nVERSION_ID="24.04"\nPRETTY_NAME="Linux (Dev Fallback)"\n';
  try {
    osReleaseText = await readFile("/etc/os-release", "utf8");
  } catch {
    if (os.platform() === "darwin") {
      osReleaseText = 'ID="debian"\nVERSION_ID="12"\nPRETTY_NAME="macOS Dev Sandbox (Debian 12 Simulation)"\n';
    }
  }

  const unameMachine = os.arch() === "arm64" ? "aarch64" : os.arch() === "x64" ? "x86_64" : os.arch();
  let pageSizeBytes = 4096;
  const pageRes = await runCommand(["getconf", "PAGESIZE"], 3_000).catch(() => null);
  if (pageRes && pageRes.exitCode === 0) {
    const parsed = Number.parseInt(pageRes.stdout.trim(), 10);
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      pageSizeBytes = os.platform() === "darwin" && parsed === 16384 ? 4096 : parsed;
    }
  }

  let selinuxMode: "disabled" | "permissive" | "enforcing" = "disabled";
  const selinuxRes = await runCommand(["getenforce"], 3_000).catch(() => null);
  if (selinuxRes && selinuxRes.exitCode === 0) {
    const mode = selinuxRes.stdout.trim().toLowerCase();
    if (mode === "enforcing" || mode === "permissive") selinuxMode = mode;
  }

  const podmanRes = await runCommand(["podman", "--version"], 3_000).catch(() => null);
  const dockerRes = await runCommand(["docker", "--version"], 3_000).catch(() => null);
  const podmanVersion = podmanRes && podmanRes.exitCode === 0 ? podmanRes.stdout.trim() : null;
  const dockerVersion = dockerRes && dockerRes.exitCode === 0 ? dockerRes.stdout.trim() : null;

  const addonsDir = path.join(offlineRoot, "addons");
  const addonEntries = await readdir(addonsDir).catch(() => []);
  const hasBundledStaticPodman = addonEntries.some((entry) => entry.startsWith("addon-runtime-podman"));

  return resolveLinuxDistroCompatibility({
    osReleaseText,
    unameMachine,
    pageSizeBytes,
    selinuxMode,
    podmanVersion,
    dockerVersion,
    hasBundledStaticPodman,
    databaseMode,
  });
}

async function readFirstLineSafe(filePath: string): Promise<string | null> {
  try {
    const info = await lstat(filePath);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 4096) return null;
    const text = await readFile(filePath, "utf8");
    return text.split(/\r?\n/)[0]?.trim() || null;
  } catch {
    return null;
  }
}

async function fileExistsRegular(filePath: string): Promise<boolean> {
  try {
    const info = await lstat(filePath);
    return info.isFile() && !info.isSymbolicLink();
  } catch {
    return false;
  }
}

interface PersistedAddonStateMap {
  enabled: Record<string, boolean>;
}

async function loadAddonStateMap(offlineRoot: string): Promise<PersistedAddonStateMap> {
  const statePath = path.join(offlineRoot, "state", "addons.json");
  try {
    const text = await readFile(statePath, "utf8");
    const parsed = JSON.parse(text) as { enabled?: Record<string, unknown> };
    const enabled: Record<string, boolean> = {};
    for (const [key, val] of Object.entries(parsed.enabled ?? {})) {
      if (typeof val === "boolean") enabled[key] = val;
    }
    return { enabled };
  } catch {
    return { enabled: {} };
  }
}

async function saveAddonStateMap(offlineRoot: string, state: PersistedAddonStateMap): Promise<void> {
  const dir = path.join(offlineRoot, "state");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, "addons.json");
  const tmp = `${target}.tmp-${randomUUID()}`;
  await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, target);
}

const CORE_COMPONENT_METADATA: Readonly<
  Record<
    (typeof CORE_OFFLINE_COMPONENTS)[number],
    { binaryPath: string; unit: string; defaultVersion: string }
  >
> = {
  postgres: { binaryPath: "/usr/bin/psql", unit: "supacloud-postgres.service", defaultVersion: "19.0.0" },
  postrust: { binaryPath: "/usr/local/bin/postrust", unit: "supacloud-postrust.service", defaultVersion: "3.5.0+supacloud.1" },
  gotrue: { binaryPath: "/usr/local/bin/gotrue", unit: "supacloud-gotrue.service", defaultVersion: "2.199.0" },
  "realtime-gateway": {
    binaryPath: "/usr/local/bin/supacloud-realtime-gateway",
    unit: "supacloud-realtime-gateway.service",
    defaultVersion: pkg.version,
  },
  "edge-gateway": { binaryPath: "/usr/local/bin/supacloud-edge-gateway", unit: "supacloud-edge-gateway.service", defaultVersion: pkg.version },
  "management-api": { binaryPath: "/usr/local/bin/supacloud", unit: "supacloud.service", defaultVersion: pkg.version },
  "edge-runtime": {
    binaryPath: "/usr/local/bin/supacloud-edge-runtime",
    unit: "supacloud-edge-runtime.service",
    defaultVersion: "0.45.1",
  },
  "pgredis-runtime": {
    binaryPath: "/usr/local/bin/supacloud-pgredis-runtime",
    unit: "supacloud-pgredis-runtime.service",
    defaultVersion: "0.17.0",
  },
  "image-gateway": {
    binaryPath: "/usr/local/bin/supacloud-image",
    unit: "supacloud-image.service",
    defaultVersion: pkg.version,
  },
  "jit-gateway": {
    binaryPath: "/usr/local/bin/supacloud-jit-gateway",
    unit: "supacloud-jit-gateway.service",
    defaultVersion: pkg.version,
  },
  opsd: {
    binaryPath: "/usr/local/bin/supacloud-opsd",
    unit: "supacloud-opsd.service",
    defaultVersion: pkg.version,
  },
  "data-gateway": {
    binaryPath: "/usr/local/bin/supacloud-data-gateway",
    unit: "supacloud-data-gateway.service",
    defaultVersion: pkg.version,
  },
  "worker-supervisor": {
    binaryPath: "/usr/local/bin/supacloud-worker-supervisor",
    unit: "supacloud-worker-supervisor.service",
    defaultVersion: pkg.version,
  },
  "victoria-logs": {
    binaryPath: "/usr/local/bin/victoria-logs-prod",
    unit: "supacloud-victorialogs.service",
    defaultVersion: "1.52.0",
  },
  "web-console": {
    binaryPath: "/opt/supacloud/web-console/current/index.html",
    unit: "supacloud.service",
    defaultVersion: "0.67.0",
  },
};

const OPTIONAL_ADDON_METADATA: Readonly<
  Record<(typeof OPTIONAL_OFFLINE_ADDONS)[number], { markerPath: string; unit: string }>
> = {
  "addon-doc-media": {
    markerPath: "/usr/local/bin/supacloud-office-converter",
    unit: "supacloud-image.service",
  },
  "addon-storage": {
    markerPath: "/usr/local/bin/juicefs",
    unit: "juicefs-s3.service",
  },
  "addon-pipelines-realtime-elixir": {
    markerPath: "/usr/local/libexec/supacloud/realtime-launcher",
    unit: "supacloud-realtime.service",
  },
  "addon-runtime-podman": {
    markerPath: "/opt/supacloud/current/bin/podman",
    unit: "podman.service",
  },
  "addon-pigsty-ha": {
    markerPath: "/etc/yum.repos.d/pigsty-local.repo",
    unit: "patroni.service",
  },
};

async function collectInstalledSnapshots(
  offlineRoot: string,
): Promise<{
  coreComponents: InstalledComponentSnapshot[];
  optionalAddons: InstalledComponentSnapshot[];
}> {
  const addonState = await loadAddonStateMap(offlineRoot);
  const coreComponents: InstalledComponentSnapshot[] = [];

  for (const id of CORE_OFFLINE_COMPONENTS) {
    const meta = CORE_COMPONENT_METADATA[id];
    const present = id === "management-api" ? true : await fileExistsRegular(meta.binaryPath);
    let version: string | null = present ? meta.defaultVersion : null;
    let patchStamp: string | null = null;
    if (id === "postrust") {
      const stampedVer = await readFirstLineSafe(`${meta.binaryPath}.postrust-version`);
      if (stampedVer) version = stampedVer.replace(/^v/, "");
      patchStamp = await readFirstLineSafe(`${meta.binaryPath}.postrust-patch`);
    }
    coreComponents.push({
      id,
      category: "core",
      version,
      installed: present,
      enabled: present,
      status: present ? "healthy" : "not_installed",
      upgradeClass: classifyComponentUpgradeRisk(id),
      patchStamp,
      binaryOrUnit: meta.unit,
    });
  }

  const optionalAddons: InstalledComponentSnapshot[] = [];
  for (const addonId of OPTIONAL_OFFLINE_ADDONS) {
    const meta = OPTIONAL_ADDON_METADATA[addonId];
    const installedOnDisk = await fileExistsRegular(meta.markerPath);
    const persistedEnabled = addonState.enabled[addonId];
    const installed = installedOnDisk || persistedEnabled !== undefined;
    const enabled = persistedEnabled ?? installedOnDisk;
    optionalAddons.push({
      id: addonId,
      category: "addon",
      version: installed ? pkg.version : null,
      installed,
      enabled,
      status: !installed ? "not_installed" : enabled ? "healthy" : "stopped",
      upgradeClass: "class-a",
      patchStamp: null,
      binaryOrUnit: meta.unit,
    });
  }

  return { coreComponents, optionalAddons };
}

async function listStagedBundlesInternal(offlineRoot: string): Promise<StagedOfflineBundleSummary[]> {
  const bundlesDir = path.join(offlineRoot, "bundles");
  const entries = await readdir(bundlesDir, { withFileTypes: true }).catch(() => []);
  const results: StagedOfflineBundleSummary[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory() || !SAFE_ID_PATTERN.test(entry.name)) continue;
    const recordPath = path.join(bundlesDir, entry.name, "record.json");
    try {
      const info = await lstat(recordPath);
      if (!info.isFile() || info.isSymbolicLink() || info.size > 512_000) continue;
      const raw = JSON.parse(await readFile(recordPath, "utf8")) as StagedOfflineBundleSummary;
      const manifest = parseOfflineBundleManifest(raw.manifest);
      results.push({ ...raw, manifest });
    } catch {
      continue;
    }
  }
  results.sort((a, b) => b.stagedAt.localeCompare(a.stagedAt));
  return results;
}

async function listRetainedReleasesInternal(
  releasesRoot: string,
): Promise<{ activeReleaseId: string | null; releases: RetainedReleaseSummary[] }> {
  const releasesDir = path.join(releasesRoot, "releases");
  const currentLink = path.join(releasesRoot, "current");
  let activePath: string | null = null;
  let activeReleaseId: string | null = null;
  try {
    const linkTarget = await readlink(currentLink);
    activePath = path.resolve(path.dirname(currentLink), linkTarget);
    activeReleaseId = path.basename(activePath);
  } catch {
    activePath = null;
  }

  const entries = await readdir(releasesDir, { withFileTypes: true }).catch(() => []);
  const releases: RetainedReleaseSummary[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !SAFE_ID_PATTERN.test(entry.name)) continue;
    const fullPath = path.join(releasesDir, entry.name);
    const stat = await lstat(fullPath).catch(() => null);
    if (!stat) continue;
    const versionFile = await readFirstLineSafe(path.join(fullPath, "VERSION"));
    releases.push({
      releaseId: entry.name,
      version: versionFile ?? entry.name.replace(/^v/, ""),
      installedAt: new Date(stat.mtimeMs).toISOString(),
      active: activePath === fullPath || activeReleaseId === entry.name,
      path: fullPath,
    });
  }
  releases.sort((a, b) => b.installedAt.localeCompare(a.installedAt));
  return { activeReleaseId, releases };
}

async function listRecentTransactionsInternal(offlineRoot: string): Promise<OfflineTransactionStatus[]> {
  const txDir = path.join(offlineRoot, "transactions");
  const entries = await readdir(txDir, { withFileTypes: true }).catch(() => []);
  const items: OfflineTransactionStatus[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const txPath = path.join(txDir, entry.name);
    try {
      const info = await lstat(txPath);
      if (info.isSymbolicLink() || info.size > 256_000) continue;
      const parsed = JSON.parse(await readFile(txPath, "utf8")) as OfflineTransactionStatus;
      if (parsed.schema === "supacloud.offline.transaction.v1") {
        items.push(parsed);
      }
    } catch {
      continue;
    }
  }
  items.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  return items.slice(0, 20);
}

export async function getOfflinePlatformOverview(
  deps: OfflineCenterDependencies = {},
): Promise<OfflinePlatformOverview> {
  const offlineRoot = path.resolve(deps.offlineRoot ?? DEFAULT_OFFLINE_ROOT);
  const releasesRoot = path.resolve(deps.releasesRoot ?? DEFAULT_RELEASES_ROOT);
  const hostSocket = deps.hostAgentSocket ?? DEFAULT_HOST_AGENT_SOCKET;
  const runCommand = deps.runCommand ?? defaultRunCommand;
  const databaseMode = await resolveOfflineDatabaseMode(deps.configDir, deps.databaseMode);
  const probeHost = deps.probeHost
    ?? (() => probeLiveHostCompatibility(runCommand, offlineRoot, databaseMode));
  const inspectDiskBytes = deps.inspectDiskBytes ?? defaultInspectDiskBytes;

  const [hostCompatibility, diskAvailableBytes, snapshots, stagedBundles, releaseState, recentTransactions, socketStat] =
    await Promise.all([
      probeHost(),
      inspectDiskBytes(offlineRoot),
      collectInstalledSnapshots(offlineRoot),
      listStagedBundlesInternal(offlineRoot),
      listRetainedReleasesInternal(releasesRoot),
      listRecentTransactionsInternal(offlineRoot),
      lstat(hostSocket).catch(() => null),
    ]);

  return {
    schema: "supacloud.offline.overview.v1",
    currentVersion: pkg.version,
    activeReleaseId: releaseState.activeReleaseId,
    hostAgentMode: socketStat?.isSocket() ? "unix-socket-broker" : "systemd-transient-broker",
    hostCompatibility,
    diskAvailableBytes,
    coreComponents: snapshots.coreComponents,
    optionalAddons: snapshots.optionalAddons,
    stagedBundles: stagedBundles.map(({ archivePath: _p, signatureBase64: _s, ...rest }) => rest),
    retainedReleases: releaseState.releases,
    recentTransactions,
  };
}

export interface ChunkedUploadInitInput {
  fileName: string;
  totalBytes: number;
  totalChunks: number;
  expectedSha256?: string;
}

export interface ChunkedUploadSession {
  uploadId: string;
  fileName: string;
  totalBytes: number;
  totalChunks: number;
  expectedSha256: string | null;
  createdAt: string;
}

export async function initChunkedBundleUpload(
  input: ChunkedUploadInitInput,
  deps: OfflineCenterDependencies = {},
): Promise<ChunkedUploadSession> {
  if (!SAFE_ARCHIVE_NAME.test(input.fileName)) {
    throw new SystemOpsValidationError(
      "fileName must match <name>.tar.xz, <name>.tar.zst, or <name>.tar.gz without path separators",
      "INVALID_BUNDLE_FILENAME",
      400,
    );
  }
  if (!Number.isSafeInteger(input.totalBytes) || input.totalBytes <= 0 || input.totalBytes > MAX_OFFLINE_BUNDLE_BYTES) {
    throw new SystemOpsValidationError("totalBytes must be between 1 byte and 4 GiB", "INVALID_BUNDLE_SIZE", 400);
  }
  if (!Number.isSafeInteger(input.totalChunks) || input.totalChunks < 1 || input.totalChunks > MAX_UPLOAD_CHUNKS) {
    throw new SystemOpsValidationError("totalChunks must be between 1 and 4096", "INVALID_CHUNK_COUNT", 400);
  }
  if (input.expectedSha256 !== undefined && !/^[a-f0-9]{64}$/.test(input.expectedSha256)) {
    throw new SystemOpsValidationError("expectedSha256 must be a lowercase 64-char hex digest", "INVALID_SHA256", 400);
  }

  const offlineRoot = path.resolve(deps.offlineRoot ?? DEFAULT_OFFLINE_ROOT);
  const inspectDiskBytes = deps.inspectDiskBytes ?? defaultInspectDiskBytes;
  await mkdir(offlineRoot, { recursive: true, mode: 0o700 });
  const freeBytes = await inspectDiskBytes(offlineRoot);
  if (freeBytes < input.totalBytes * 2) {
    throw new SystemOpsValidationError(
      "Insufficient disk space in offline staging directory for upload and extraction",
      "INSUFFICIENT_STAGING_DISK",
      507,
    );
  }

  const uploadId = randomUUID().toLowerCase();
  const sessionDir = path.join(offlineRoot, "uploads", uploadId);
  await mkdir(sessionDir, { recursive: true, mode: 0o700 });
  const session: ChunkedUploadSession = {
    uploadId,
    fileName: input.fileName,
    totalBytes: input.totalBytes,
    totalChunks: input.totalChunks,
    expectedSha256: input.expectedSha256 ?? null,
    createdAt: new Date().toISOString(),
  };
  await writeFile(path.join(sessionDir, "session.json"), `${JSON.stringify(session, null, 2)}\n`, {
    mode: 0o600,
    flag: "wx",
  });
  return session;
}

export async function writeBundleUploadChunk(
  uploadId: string,
  chunkIndex: number,
  bytes: Uint8Array,
  deps: OfflineCenterDependencies = {},
): Promise<{ uploadId: string; chunkIndex: number; receivedBytes: number }> {
  if (!UUID_V4_PATTERN.test(uploadId)) {
    throw new SystemOpsValidationError("uploadId must be a valid UUID v4", "INVALID_UPLOAD_ID", 400);
  }
  const offlineRoot = path.resolve(deps.offlineRoot ?? DEFAULT_OFFLINE_ROOT);
  const sessionDir = path.join(offlineRoot, "uploads", uploadId.toLowerCase());
  const sessionFile = path.join(sessionDir, "session.json");
  const info = await lstat(sessionFile).catch(() => null);
  if (!info || !info.isFile() || info.isSymbolicLink()) {
    throw new SystemOpsValidationError("Upload session not found", "UPLOAD_SESSION_NOT_FOUND", 404);
  }
  const session = JSON.parse(await readFile(sessionFile, "utf8")) as ChunkedUploadSession;
  if (!Number.isSafeInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= session.totalChunks) {
    throw new SystemOpsValidationError(
      `chunkIndex must be between 0 and ${session.totalChunks - 1}`,
      "INVALID_CHUNK_INDEX",
      400,
    );
  }
  if (bytes.byteLength <= 0 || bytes.byteLength > 64 * 1024 * 1024) {
    throw new SystemOpsValidationError("Single chunk must be between 1B and 64MiB", "INVALID_CHUNK_SIZE", 400);
  }

  const chunkPath = path.join(sessionDir, `chunk-${String(chunkIndex).padStart(5, "0")}.part`);
  const tmpPath = `${chunkPath}.tmp-${randomUUID()}`;
  await writeFile(tmpPath, bytes, { mode: 0o600 });
  await rename(tmpPath, chunkPath);
  return { uploadId: session.uploadId, chunkIndex, receivedBytes: bytes.byteLength };
}

async function extractTarTextMember(
  archivePath: string,
  memberSuffix: string,
  runCommand: CommandRunner,
): Promise<string> {
  const listRes = await runCommand(["tar", ...archiveListFlags(archivePath, "-tf")], 30_000);
  if (listRes.exitCode !== 0) {
    throw new SystemOpsValidationError(
      `Offline bundle archive is unreadable: ${redactLoggedSecrets(listRes.stderr.slice(-200))}`,
      "INVALID_BUNDLE_ARCHIVE",
      400,
    );
  }
  const entries = listRes.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (const entry of entries) {
    if (entry.startsWith("/") || entry.split("/").includes("..")) {
      throw new SystemOpsValidationError("Offline bundle archive contains unsafe path traversal entries", "UNSAFE_ARCHIVE_PATH", 400);
    }
  }
  const matched = entries.find((entry) => entry === memberSuffix || entry.endsWith(`/${memberSuffix}`));
  if (!matched) {
    throw new SystemOpsValidationError(
      `Offline bundle archive does not contain required file '${memberSuffix}'`,
      "MISSING_BUNDLE_MANIFEST",
      400,
    );
  }
  const readRes = await runCommand(["tar", ...archiveExtractToStdoutFlags(archivePath, matched)], 30_000);
  if (readRes.exitCode !== 0) {
    throw new SystemOpsValidationError(
      `Failed to read '${memberSuffix}' from offline bundle`,
      "BUNDLE_MEMBER_READ_FAILED",
      400,
    );
  }
  return readRes.stdout;
}

async function verifyArchiveMemberDigests(
  archivePath: string,
  manifest: OfflineBundleManifest,
  runCommand: CommandRunner,
): Promise<boolean> {
  const listRes = await runCommand(["tar", ...archiveListFlags(archivePath, "-tf")], 30_000);
  if (listRes.exitCode !== 0) return false;
  const entries = listRes.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

  for (const component of manifest.components) {
    const matched = entries.find(
      (entry) => entry === component.relative_path || entry.endsWith(`/${component.relative_path}`),
    );
    if (!matched) return false;
    const proc = Bun.spawn(["tar", ...archiveExtractToStdoutFlags(archivePath, matched)], { stdout: "pipe", stderr: "pipe" });
    const hasher = createHash("sha256");
    let totalBytes = 0;
    for await (const chunk of proc.stdout) {
      hasher.update(chunk);
      totalBytes += chunk.byteLength;
    }
    const exitCode = await proc.exited;
    if (exitCode !== 0) return false;
    if (totalBytes !== component.size_bytes || hasher.digest("hex") !== component.sha256) {
      return false;
    }
  }
  return true;
}

function normalizeArchiveMemberPath(raw: string): { path: string; directory: boolean } {
  if (!raw || raw.length > 1024 || /[\u0000-\u001f\u007f]/.test(raw) || raw.includes("\\") || raw.startsWith("/")) {
    throw new SystemOpsValidationError("Offline bundle archive contains an unsafe member path", "UNSAFE_ARCHIVE_PATH", 400);
  }
  const directory = raw.endsWith("/");
  const withoutTrailing = directory ? raw.slice(0, -1) : raw;
  const normalized = withoutTrailing.replace(/^(?:\.\/)+/, "");
  if (!normalized || normalized === ".") return { path: "", directory: true };
  const segments = normalized.split("/");
  if (segments.length > 32 || segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new SystemOpsValidationError(
      `Offline bundle archive contains unsafe path segments: ${raw}`,
      "UNSAFE_ARCHIVE_PATH",
      400,
    );
  }
  return { path: segments.join("/"), directory };
}

function parseTarVerboseMemberSize(line: string): number {
  // GNU tar emits `owner/group`, while BSD tar emits numeric owner/group columns.
  const match = /\s(\d+)\s+(?:\d{4}-\d{2}-\d{2}|[A-Z][a-z]{2}\s+\d{1,2})\s+(?:\d{1,2}:\d{2}|\d{4})\s/.exec(line);
  if (!match?.[1]) {
    throw new SystemOpsValidationError(
      `Unrecognized offline bundle tar member metadata: ${line.slice(0, 160)}`,
      "INVALID_BUNDLE_ARCHIVE",
      400,
    );
  }
  const size = Number.parseInt(match[1], 10);
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new SystemOpsValidationError("Offline bundle archive contains an invalid member size", "INVALID_BUNDLE_ARCHIVE", 400);
  }
  return size;
}

async function validateArchiveMembers(
  archivePath: string,
  manifest: OfflineBundleManifest,
  runCommand: CommandRunner,
): Promise<void> {
  const listRes = await runCommand(["tar", ...archiveListFlags(archivePath, "-tf")], 30_000);
  if (listRes.exitCode !== 0) {
    throw new SystemOpsValidationError(
      `Offline bundle archive is unreadable: ${redactLoggedSecrets(listRes.stderr.slice(-200))}`,
      "INVALID_BUNDLE_ARCHIVE",
      400,
    );
  }
  const names = listRes.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (names.length === 0 || names.length > MAX_ARCHIVE_MEMBERS) {
    throw new SystemOpsValidationError(
      `Offline bundle archive member count must be between 1 and ${MAX_ARCHIVE_MEMBERS}`,
      "INVALID_BUNDLE_ARCHIVE",
      400,
    );
  }
  const verboseRes = await runCommand(
    ["env", "LC_ALL=C", "tar", ...archiveListFlags(archivePath, "-tvf")],
    30_000,
  );
  if (verboseRes.exitCode !== 0) {
    throw new SystemOpsValidationError(
      "Offline bundle archive metadata is unreadable",
      "INVALID_BUNDLE_ARCHIVE",
      400,
    );
  }
  const verboseLines = verboseRes.stdout.split(/\r?\n/).filter(Boolean);
  if (verboseLines.length !== names.length) {
    throw new SystemOpsValidationError(
      "Offline bundle archive member inventory is inconsistent",
      "INVALID_BUNDLE_ARCHIVE",
      400,
    );
  }

  let totalUnpackedBytes = 0;
  const normalizedEntries: Array<{ path: string; directory: boolean }> = [];
  for (let index = 0; index < names.length; index += 1) {
    const verboseLine = verboseLines[index]!;
    if (!/^[-d]/.test(verboseLine)) {
      throw new SystemOpsValidationError(
        "Offline bundle archive contains links or special files",
        "UNSAFE_ARCHIVE_MEMBER_TYPE",
        400,
      );
    }
    totalUnpackedBytes += parseTarVerboseMemberSize(verboseLine);
    normalizedEntries.push(normalizeArchiveMemberPath(names[index]!));
  }
  if (totalUnpackedBytes > manifest.total_unpacked_bytes + MAX_ARCHIVE_METADATA_BYTES) {
    throw new SystemOpsValidationError(
      "Offline bundle archive unpacked size exceeds the signed manifest budget",
      "ARCHIVE_SIZE_BUDGET_EXCEEDED",
      400,
    );
  }

  const allowedFiles = new Set<string>([
    OFFLINE_BUNDLE_MANIFEST_FILENAME,
    OFFLINE_BUNDLE_SIGNATURE_FILENAME,
    "SHA256SUMS",
    ...manifest.components.map((component) => component.relative_path),
  ]);
  if (manifest.bundle_kind === "core") {
    for (const extra of CORE_EXTRA_ARCHIVE_FILES) allowedFiles.add(extra);
  }
  const allowedDirectories = new Set<string>();
  for (const file of allowedFiles) {
    const segments = file.split("/");
    for (let index = 1; index < segments.length; index += 1) {
      allowedDirectories.add(segments.slice(0, index).join("/"));
    }
  }
  const seenFiles = new Set<string>();
  const seenDirectories = new Set<string>();
  for (const entry of normalizedEntries) {
    if (entry.directory) {
      if (!entry.path) continue;
      if (!allowedDirectories.has(entry.path) || seenDirectories.has(entry.path)) {
        throw new SystemOpsValidationError(
          `Offline bundle archive contains unexpected directory '${entry.path}'`,
          "UNEXPECTED_ARCHIVE_MEMBER",
          400,
        );
      }
      seenDirectories.add(entry.path);
      continue;
    }
    if (!allowedFiles.has(entry.path) || seenFiles.has(entry.path) || allowedDirectories.has(entry.path)) {
      throw new SystemOpsValidationError(
        `Offline bundle archive contains unexpected or duplicate member '${entry.path}'`,
        "UNEXPECTED_ARCHIVE_MEMBER",
        400,
      );
    }
    seenFiles.add(entry.path);
  }
  for (const required of [
    OFFLINE_BUNDLE_MANIFEST_FILENAME,
    OFFLINE_BUNDLE_SIGNATURE_FILENAME,
    ...manifest.components.map((component) => component.relative_path),
  ]) {
    if (!seenFiles.has(required)) {
      throw new SystemOpsValidationError(
        `Offline bundle archive is missing required member '${required}'`,
        "MISSING_BUNDLE_MEMBER",
        400,
      );
    }
  }
}

export async function completeChunkedBundleUpload(
  uploadId: string,
  deps: OfflineCenterDependencies = {},
): Promise<Omit<StagedOfflineBundleSummary, "archivePath" | "signatureBase64">> {
  if (!UUID_V4_PATTERN.test(uploadId)) {
    throw new SystemOpsValidationError("uploadId must be a valid UUID v4", "INVALID_UPLOAD_ID", 400);
  }
  const offlineRoot = path.resolve(deps.offlineRoot ?? DEFAULT_OFFLINE_ROOT);
  const runCommand = deps.runCommand ?? defaultRunCommand;
  const publicKeyPem =
    deps.trustedPublicKeyPem ??
    process.env.SUPACLOUD_OFFLINE_TRUSTED_PUBLIC_KEY_PEM ??
    DEFAULT_OFFLINE_BUNDLE_PUBLIC_KEY_PEM;

  const sessionDir = path.join(offlineRoot, "uploads", uploadId.toLowerCase());
  const sessionFile = path.join(sessionDir, "session.json");
  const info = await lstat(sessionFile).catch(() => null);
  if (!info || !info.isFile() || info.isSymbolicLink()) {
    throw new SystemOpsValidationError("Upload session not found", "UPLOAD_SESSION_NOT_FOUND", 404);
  }
  const session = JSON.parse(await readFile(sessionFile, "utf8")) as ChunkedUploadSession;

  const assembledPath = path.join(sessionDir, session.fileName);
  const outHandle = await open(assembledPath, "w", 0o600);
  const hasher = createHash("sha256");
  let writtenBytes = 0;

  try {
    for (let i = 0; i < session.totalChunks; i += 1) {
      const chunkPath = path.join(sessionDir, `chunk-${String(i).padStart(5, "0")}.part`);
      const chunkStat = await lstat(chunkPath).catch(() => null);
      if (!chunkStat || !chunkStat.isFile() || chunkStat.isSymbolicLink()) {
        throw new SystemOpsValidationError(`Missing uploaded chunk index ${i}`, "MISSING_UPLOAD_CHUNK", 400);
      }
      const buf = await readFile(chunkPath);
      await outHandle.write(buf);
      hasher.update(buf);
      writtenBytes += buf.byteLength;
    }
  } finally {
    await outHandle.close();
  }

  if (writtenBytes !== session.totalBytes) {
    await rm(assembledPath, { force: true });
    throw new SystemOpsValidationError(
      `Assembled byte count (${writtenBytes}) does not match declared totalBytes (${session.totalBytes})`,
      "UPLOAD_SIZE_MISMATCH",
      400,
    );
  }

  const archiveSha256 = hasher.digest("hex");
  if (session.expectedSha256 && archiveSha256 !== session.expectedSha256) {
    await rm(assembledPath, { force: true });
    throw new SystemOpsValidationError(
      `Archive SHA-256 mismatch (expected ${session.expectedSha256}, got ${archiveSha256})`,
      "ARCHIVE_SHA256_MISMATCH",
      400,
    );
  }

  const manifestText = await extractTarTextMember(assembledPath, OFFLINE_BUNDLE_MANIFEST_FILENAME, runCommand);
  const signatureBase64 = (
    await extractTarTextMember(assembledPath, OFFLINE_BUNDLE_SIGNATURE_FILENAME, runCommand)
  ).trim();

  let manifest: OfflineBundleManifest;
  try {
    manifest = parseOfflineBundleManifest(manifestText);
  } catch (error: unknown) {
    throw new SystemOpsValidationError(
      error instanceof Error ? error.message : "Invalid offline bundle manifest",
      "INVALID_MANIFEST",
      400,
    );
  }

  const signatureVerified = verifyOfflineBundleManifestSignature(manifest, signatureBase64, publicKeyPem);
  if (!signatureVerified) {
    await rm(sessionDir, { recursive: true, force: true });
    throw new SystemOpsValidationError(
      "Offline bundle Ed25519 signature verification failed against trusted public key",
      "BUNDLE_SIGNATURE_INVALID",
      403,
    );
  }

  const artifactDigestsVerified = await verifyArchiveMemberDigests(assembledPath, manifest, runCommand);
  if (!artifactDigestsVerified) {
    await rm(sessionDir, { recursive: true, force: true });
    throw new SystemOpsValidationError(
      "Offline bundle internal artifact SHA-256 verification failed",
      "BUNDLE_ARTIFACT_DIGEST_MISMATCH",
      400,
    );
  }
  try {
    await validateArchiveMembers(assembledPath, manifest, runCommand);
  } catch (error: unknown) {
    await rm(sessionDir, { recursive: true, force: true });
    throw error;
  }

  const bundleDir = path.join(offlineRoot, "bundles", manifest.bundle_id);
  await rm(bundleDir, { recursive: true, force: true });
  await mkdir(bundleDir, { recursive: true, mode: 0o700 });
  const finalArchivePath = path.join(bundleDir, session.fileName);
  await rename(assembledPath, finalArchivePath);
  await chmod(finalArchivePath, 0o600);

  const summary: StagedOfflineBundleSummary = {
    bundleId: manifest.bundle_id,
    fileName: session.fileName,
    archivePath: finalArchivePath,
    archiveSha256,
    archiveBytes: writtenBytes,
    stagedAt: new Date().toISOString(),
    signatureVerified,
    artifactDigestsVerified,
    manifestSha256: offlineBundleManifestDigest(manifest),
    manifest,
    signatureBase64,
  };
  await writeFile(path.join(bundleDir, "record.json"), `${JSON.stringify(summary, null, 2)}\n`, { mode: 0o600 });
  await rm(sessionDir, { recursive: true, force: true });

  const { archivePath: _a, signatureBase64: _s, ...publicSummary } = summary;
  return publicSummary;
}

export async function runStagedBundlePreflight(
  bundleId: string,
  deps: OfflineCenterDependencies = {},
): Promise<OfflineUpgradePreflightReport> {
  if (!SAFE_ID_PATTERN.test(bundleId)) {
    throw new SystemOpsValidationError("Invalid bundleId", "INVALID_BUNDLE_ID", 400);
  }
  const offlineRoot = path.resolve(deps.offlineRoot ?? DEFAULT_OFFLINE_ROOT);
  const runCommand = deps.runCommand ?? defaultRunCommand;
  const databaseMode = await resolveOfflineDatabaseMode(deps.configDir, deps.databaseMode);
  const probeHost = deps.probeHost
    ?? (() => probeLiveHostCompatibility(runCommand, offlineRoot, databaseMode));
  const inspectDiskBytes = deps.inspectDiskBytes ?? defaultInspectDiskBytes;
  const publicKeyPem =
    deps.trustedPublicKeyPem ??
    process.env.SUPACLOUD_OFFLINE_TRUSTED_PUBLIC_KEY_PEM ??
    DEFAULT_OFFLINE_BUNDLE_PUBLIC_KEY_PEM;

  const recordPath = path.join(offlineRoot, "bundles", bundleId, "record.json");
  const info = await lstat(recordPath).catch(() => null);
  if (!info || !info.isFile() || info.isSymbolicLink()) {
    throw new SystemOpsValidationError(`Staged offline bundle '${bundleId}' not found`, "BUNDLE_NOT_FOUND", 404);
  }
  const staged = JSON.parse(await readFile(recordPath, "utf8")) as StagedOfflineBundleSummary;
  const [hostCompatibility, availableDiskBytes, snapshots] = await Promise.all([
    probeHost(),
    inspectDiskBytes(offlineRoot),
    collectInstalledSnapshots(offlineRoot),
  ]);

  const installedVersions: Record<string, string | undefined> = {};
  for (const item of [...snapshots.coreComponents, ...snapshots.optionalAddons]) {
    if (item.installed && item.version) {
      installedVersions[item.id] = item.version;
    }
  }

  return evaluateOfflineUpgradePreflight({
    manifest: staged.manifest,
    signatureBase64: staged.signatureBase64,
    trustedPublicKeyPem: publicKeyPem,
    hostCompatibility,
    availableDiskBytes,
    installedComponentVersions: installedVersions,
    artifactDigestsVerified: staged.artifactDigestsVerified,
  });
}

async function atomicReplaceSymlink(linkPath: string, targetPath: string): Promise<void> {
  const nextLink = `${linkPath}.next-${randomUUID()}`;
  await symlink(targetPath, nextLink);
  try {
    await rename(nextLink, linkPath);
  } catch (error: unknown) {
    await rm(nextLink, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function persistTransactionRecord(
  offlineRoot: string,
  tx: OfflineTransactionStatus,
): Promise<void> {
  const txDir = path.join(offlineRoot, "transactions");
  await mkdir(txDir, { recursive: true, mode: 0o700 });
  const txFile = path.join(txDir, `${tx.transactionId}.json`);
  const tmpFile = `${txFile}.tmp-${randomUUID()}`;
  await writeFile(tmpFile, `${JSON.stringify(tx, null, 2)}\n`, { mode: 0o600 });
  await rename(tmpFile, txFile);
  const ledgerLine = JSON.stringify({
    transactionId: tx.transactionId,
    lifecycle: tx.lifecycle,
    event: tx.events[tx.events.length - 1] ?? null,
  });
  await appendFile(path.join(txDir, `${tx.transactionId}.jsonl`), `${ledgerLine}\n`, { mode: 0o600 });
}

export async function applyStagedOfflineBundle(
  bundleId: string,
  options: { dryRun?: boolean } = {},
  deps: OfflineCenterDependencies = {},
): Promise<OfflineTransactionStatus> {
  const preflight = await runStagedBundlePreflight(bundleId, deps);
  if (!preflight.ready) {
    throw new SystemOpsValidationError(
      `Offline bundle preflight blocked: ${preflight.blockers.join(" | ")}`,
      "PREFLIGHT_BLOCKED",
      409,
    );
  }

  const offlineRoot = path.resolve(deps.offlineRoot ?? DEFAULT_OFFLINE_ROOT);
  const releasesRoot = path.resolve(deps.releasesRoot ?? DEFAULT_RELEASES_ROOT);
  const runCommand = deps.runCommand ?? defaultRunCommand;
  const lockPath = deps.lockPath ?? SUPACLOUD_UPGRADE_LOCK_PATH;
  const acquireLock = deps.acquireLock ?? acquireSupaCloudUpgradeLock;

  let lock: SupaCloudUpgradeLock;
  try {
    lock = acquireLock(lockPath);
  } catch {
    throw new SystemOpsValidationError(
      "Another SupaCloud upgrade transaction currently holds the host upgrade lock",
      "UPGRADE_IN_PROGRESS",
      409,
    );
  }

  const recordPath = path.join(offlineRoot, "bundles", bundleId, "record.json");
  const staged = JSON.parse(await readFile(recordPath, "utf8")) as StagedOfflineBundleSummary;
  await validateArchiveMembers(staged.archivePath, staged.manifest, runCommand);
  const transactionId = randomUUID().toLowerCase();
  const now = new Date().toISOString();
  const backupDir = preflight.requiresPreUpgradeBackup
    ? path.join(offlineRoot, "backups", `${transactionId}-${staged.manifest.release_version}`)
    : null;

  const tx: OfflineTransactionStatus = {
    schema: "supacloud.offline.transaction.v1",
    transactionId,
    action: "apply_bundle",
    targetVersion: staged.manifest.release_version,
    bundleId,
    riskClass: preflight.highestRiskClass,
    lifecycle: "running",
    backupDirectory: backupDir,
    startedAt: now,
    updatedAt: now,
    events: [
      {
        timestamp: now,
        stage: "preflight",
        status: "succeeded",
        message: `Verified Ed25519 signature & SHA-256 manifest (${preflight.highestRiskClass.toUpperCase()})`,
      },
    ],
  };

  try {
    await persistTransactionRecord(offlineRoot, tx);

    if (backupDir) {
      await mkdir(backupDir, { recursive: true, mode: 0o700 });
      const createBackup = deps.backupDatabase ?? defaultBackupDatabase;
      const backup = await createBackup(backupDir, staged.manifest, {
        runCommand,
        ...(deps.configDir ? { configDir: deps.configDir } : {}),
      });
      const resolvedBackupDir = path.resolve(backupDir);
      const resolvedBackupFile = path.resolve(backup.filePath);
      if (path.dirname(resolvedBackupFile) !== resolvedBackupDir
        || backup.sizeBytes <= 0
        || !/^[a-f0-9]{64}$/.test(backup.sha256)) {
        throw new Error("Class-B pre-upgrade backup evidence is invalid or escaped the transaction directory");
      }
      await writeFile(
        path.join(backupDir, "backup-receipt.json"),
        `${JSON.stringify({
          transactionId,
          targetVersion: staged.manifest.release_version,
          createdAt: new Date().toISOString(),
          backupFile: path.basename(backup.filePath),
          bytes: backup.sizeBytes,
          sha256: backup.sha256,
        }, null, 2)}\n`,
        { mode: 0o600 },
      );
      tx.events.push({
        timestamp: new Date().toISOString(),
        stage: "class_b_snapshot",
        status: "succeeded",
        message: `Created and verified Class-B pg_dump backup (${backup.sizeBytes} bytes, sha256 ${backup.sha256.slice(0, 12)}...)`,
      });
      tx.updatedAt = new Date().toISOString();
      await persistTransactionRecord(offlineRoot, tx);
    }

    const releaseId =
      staged.manifest.bundle_kind === "core"
        ? `v${staged.manifest.release_version}`
        : `${staged.manifest.bundle_id}`;
    const releasesDir = path.join(releasesRoot, "releases");
    const targetReleaseDir = path.join(releasesDir, releaseId);
    await mkdir(releasesDir, { recursive: true, mode: 0o755 });

    if (!options.dryRun) {
      const currentLink = path.join(releasesRoot, "current");
      let previousCurrentTarget: string | null = null;
      try {
        previousCurrentTarget = path.resolve(releasesRoot, await readlink(currentLink));
      } catch {
        previousCurrentTarget = null;
      }
      await rm(targetReleaseDir, { recursive: true, force: true });
      await mkdir(targetReleaseDir, { recursive: true, mode: 0o755 });
      const compressionFlag = archiveCompressionFlag(staged.archivePath);
      const extractFlags = compressionFlag
        ? [compressionFlag, "--no-same-owner", "-xf", staged.archivePath, "-C", targetReleaseDir]
        : ["--no-same-owner", "-xzf", staged.archivePath, "-C", targetReleaseDir];
      const extractRes = await runCommand(["tar", ...extractFlags], 120_000);
      if (extractRes.exitCode !== 0) {
        throw new Error(`Archive extraction failed: ${redactLoggedSecrets(extractRes.stderr.slice(-200))}`);
      }
      await writeFile(path.join(targetReleaseDir, "VERSION"), `${staged.manifest.release_version}\n`, { mode: 0o644 });

      const activationContext: OfflineReleaseActivationContext = {
        runCommand,
        systemdDir: deps.systemdDir ?? "/etc/systemd/system",
        databaseMode: await resolveOfflineDatabaseMode(deps.configDir, deps.databaseMode),
      };
      const activateRelease = deps.activateRelease ?? defaultActivateRelease;
      if (staged.manifest.bundle_kind === "core") {
        await atomicReplaceSymlink(currentLink, targetReleaseDir);
        try {
          await activateRelease(targetReleaseDir, staged.manifest, activationContext);
        } catch (error: unknown) {
          if (previousCurrentTarget) {
            await atomicReplaceSymlink(currentLink, previousCurrentTarget).catch(() => undefined);
            const previousManifest = await readFile(
              path.join(previousCurrentTarget, OFFLINE_BUNDLE_MANIFEST_FILENAME),
              "utf8",
            ).then((text) => parseOfflineBundleManifest(text)).catch(() => null);
            await activateRelease(previousCurrentTarget, previousManifest, activationContext).catch(() => undefined);
          } else {
            await rm(currentLink, { force: true }).catch(() => undefined);
          }
          throw error;
        }
      } else if (staged.manifest.bundle_kind === "patch") {
        try {
          await activateRelease(targetReleaseDir, staged.manifest, activationContext);
        } catch (error: unknown) {
          await rm(targetReleaseDir, { recursive: true, force: true }).catch(() => undefined);
          throw error;
        }
      } else if (staged.manifest.bundle_kind === "addon" && staged.manifest.addon_id) {
        const controlAddon = deps.controlAddonService ?? defaultControlAddonService;
        await controlAddon(staged.manifest.addon_id, true, { runCommand });
        const state = await loadAddonStateMap(offlineRoot);
        state.enabled[staged.manifest.addon_id] = true;
        await saveAddonStateMap(offlineRoot, state);
      }
      tx.events.push({
        timestamp: new Date().toISOString(),
        stage: "runtime_activation",
        status: "succeeded",
        message: `Activated runtime units and health checks for ${releaseId}`,
      });
    }

    tx.events.push({
      timestamp: new Date().toISOString(),
      stage: options.dryRun ? "dry_run_complete" : "atomic_activate",
      status: "succeeded",
      message: options.dryRun
        ? `Dry-run completed for ${bundleId}; live release symlink unchanged`
        : `Activated ${releaseId} cleanly under ${releasesRoot}`,
    });
    tx.lifecycle = "succeeded";
    tx.updatedAt = new Date().toISOString();
    await persistTransactionRecord(offlineRoot, tx);
    return tx;
  } catch (error: unknown) {
    tx.lifecycle = "failed";
    tx.updatedAt = new Date().toISOString();
    tx.events.push({
      timestamp: tx.updatedAt,
      stage: "error",
      status: "failed",
      message: redactLoggedSecrets(error instanceof Error ? error.message : String(error)),
    });
    await persistTransactionRecord(offlineRoot, tx);
    throw error;
  } finally {
    lock.release();
  }
}

export async function rollbackOfflineRelease(
  targetReleaseIdRaw?: string,
  deps: OfflineCenterDependencies = {},
): Promise<OfflineTransactionStatus> {
  const offlineRoot = path.resolve(deps.offlineRoot ?? DEFAULT_OFFLINE_ROOT);
  const releasesRoot = path.resolve(deps.releasesRoot ?? DEFAULT_RELEASES_ROOT);
  const lockPath = deps.lockPath ?? SUPACLOUD_UPGRADE_LOCK_PATH;
  const acquireLock = deps.acquireLock ?? acquireSupaCloudUpgradeLock;

  const { activeReleaseId, releases } = await listRetainedReleasesInternal(releasesRoot);
  const target = targetReleaseIdRaw
    ? releases.find((item) => item.releaseId === targetReleaseIdRaw)
    : releases.find((item) => item.releaseId !== activeReleaseId);

  if (!target) {
    throw new SystemOpsValidationError(
      "No retained rollback release target found under /opt/supacloud/releases",
      "ROLLBACK_TARGET_NOT_FOUND",
      404,
    );
  }

  let lock: SupaCloudUpgradeLock;
  try {
    lock = acquireLock(lockPath);
  } catch {
    throw new SystemOpsValidationError(
      "Cannot rollback while another upgrade holds the host upgrade lock",
      "UPGRADE_IN_PROGRESS",
      409,
    );
  }

  const transactionId = randomUUID().toLowerCase();
  const now = new Date().toISOString();
  const runCommand = deps.runCommand ?? defaultRunCommand;
  const activationContext: OfflineReleaseActivationContext = {
    runCommand,
    systemdDir: deps.systemdDir ?? "/etc/systemd/system",
    databaseMode: await resolveOfflineDatabaseMode(deps.configDir, deps.databaseMode),
  };
  const activateRelease = deps.activateRelease ?? defaultActivateRelease;
  try {
    const currentLink = path.join(releasesRoot, "current");
    let previousTarget: string | null = null;
    try {
      previousTarget = path.resolve(releasesRoot, await readlink(currentLink));
    } catch {
      previousTarget = null;
    }
    await atomicReplaceSymlink(currentLink, target.path);
    const targetManifest = await readFile(
      path.join(target.path, OFFLINE_BUNDLE_MANIFEST_FILENAME),
      "utf8",
    ).then((text) => parseOfflineBundleManifest(text)).catch(() => null);
    try {
      await activateRelease(target.path, targetManifest, activationContext);
    } catch (error: unknown) {
      if (previousTarget) {
        await atomicReplaceSymlink(currentLink, previousTarget).catch(() => undefined);
        const previousManifest = await readFile(
          path.join(previousTarget, OFFLINE_BUNDLE_MANIFEST_FILENAME),
          "utf8",
        ).then((text) => parseOfflineBundleManifest(text)).catch(() => null);
        await activateRelease(previousTarget, previousManifest, activationContext).catch(() => undefined);
      }
      throw error;
    }

    const tx: OfflineTransactionStatus = {
      schema: "supacloud.offline.transaction.v1",
      transactionId,
      action: "rollback_release",
      targetVersion: target.version,
      bundleId: null,
      riskClass: "class-a",
      lifecycle: "rolled_back",
      backupDirectory: null,
      startedAt: now,
      updatedAt: new Date().toISOString(),
      events: [
        {
          timestamp: new Date().toISOString(),
          stage: "runtime_activation",
          status: "rolled_back",
          message: `Reactivated runtime units and health checks for ${target.releaseId}`,
        },
        {
          timestamp: new Date().toISOString(),
          stage: "atomic_symlink_rollback",
          status: "rolled_back",
          message: `Atomically restored /opt/supacloud/current -> ${target.releaseId}`,
        },
      ],
    };
    await persistTransactionRecord(offlineRoot, tx);
    return tx;
  } finally {
    lock.release();
  }
}

export async function getOfflineTransactionStatus(
  transactionId: string,
  deps: OfflineCenterDependencies = {},
): Promise<OfflineTransactionStatus> {
  if (!UUID_V4_PATTERN.test(transactionId)) {
    throw new SystemOpsValidationError("transactionId must be a valid UUID v4", "INVALID_TRANSACTION_ID", 400);
  }
  const offlineRoot = path.resolve(deps.offlineRoot ?? DEFAULT_OFFLINE_ROOT);
  const txFile = path.join(offlineRoot, "transactions", `${transactionId.toLowerCase()}.json`);
  const info = await lstat(txFile).catch(() => null);
  if (!info || !info.isFile() || info.isSymbolicLink()) {
    throw new SystemOpsValidationError("Offline transaction not found", "TRANSACTION_NOT_FOUND", 404);
  }
  return JSON.parse(await readFile(txFile, "utf8")) as OfflineTransactionStatus;
}

export async function toggleOfflineOptionalAddon(
  addonId: string,
  enabled: boolean,
  deps: OfflineCenterDependencies = {},
): Promise<{ addonId: string; enabled: boolean; status: "healthy" | "stopped" }> {
  if (!(OPTIONAL_OFFLINE_ADDONS as readonly string[]).includes(addonId)) {
    throw new SystemOpsValidationError(
      `Unsupported optional addon '${addonId}'. Supported: ${OPTIONAL_OFFLINE_ADDONS.join(", ")}`,
      "UNKNOWN_ADDON",
      400,
    );
  }
  const offlineRoot = path.resolve(deps.offlineRoot ?? DEFAULT_OFFLINE_ROOT);
  const runCommand = deps.runCommand ?? defaultRunCommand;
  const controlAddon = deps.controlAddonService ?? defaultControlAddonService;
  const status = await controlAddon(addonId, enabled, { runCommand });
  const state = await loadAddonStateMap(offlineRoot);
  state.enabled[addonId] = enabled;
  await saveAddonStateMap(offlineRoot, state);
  return {
    addonId,
    enabled,
    status,
  };
}
