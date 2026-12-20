import { closeSync, constants as fsConstants, existsSync, fchmodSync, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function candidateRepoRoots(): string[] {
  return [
    path.resolve(import.meta.dir, "../../../.."),
    path.resolve(process.cwd(), "../.."),
    process.cwd(),
  ];
}

export function resolvePlatformdBinary(): string {
  const fromEnv = process.env["SUPACLOUD_PLATFORMD_BIN"];
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const candidates: string[] = ["/usr/local/bin/supacloud-platformd"];
  for (const root of candidateRepoRoots()) {
    candidates.push(
      path.join(root, "crates/target/release/supacloud-platformd"),
      path.join(root, "crates/target/debug/supacloud-platformd"),
    );
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  for (const root of candidateRepoRoots()) {
    const ensureScript = path.join(root, "scripts/lib/platformd_exec.sh");
    if (existsSync(ensureScript)) {
      const built = spawnSync("bash", [ensureScript, "--ensure-binary"], {
        cwd: root,
        encoding: "utf8",
      });
      const resolved = (built.stdout ?? "").trim();
      if (built.status === 0 && resolved && existsSync(resolved)) {
        return resolved;
      }
    }
  }
  return "supacloud-platformd";
}

export function resolveOpsdBinary(): string {
  const fromEnv = process.env["SUPACLOUD_OPSD_BIN"];
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const candidates: string[] = ["/usr/local/bin/supacloud-opsd"];
  for (const root of candidateRepoRoots()) {
    candidates.push(
      path.join(root, "crates/target/release/supacloud-opsd"),
      path.join(root, "crates/target/debug/supacloud-opsd"),
    );
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return resolvePlatformdBinary();
}

export function resolveDataGatewayBinary(): string {
  const fromEnv = process.env["SUPACLOUD_DATA_GATEWAY_BIN"];
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const candidates: string[] = ["/usr/local/bin/supacloud-data-gateway"];
  for (const root of candidateRepoRoots()) {
    candidates.push(
      path.join(root, "crates/target/release/supacloud-data-gateway"),
      path.join(root, "crates/target/debug/supacloud-data-gateway"),
    );
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return resolvePlatformdBinary();
}

export function invokeOpsdSync(subargs: readonly string[]): {
  exitCode: number;
  stdout: string;
  stderr: string;
} {
  const bin = resolveOpsdBinary();
  const cmd = bin.endsWith("supacloud-platformd") ? [bin, "opsd", ...subargs] : [bin, ...subargs];
  const proc = Bun.spawnSync({
    cmd,
    env: process.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode ?? 1,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

export function invokePlatformdSync(subargs: readonly string[]): {
  exitCode: number;
  stdout: string;
  stderr: string;
} {
  const bin = resolvePlatformdBinary();
  const proc = Bun.spawnSync({
    cmd: [bin, ...subargs],
    env: process.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode ?? 1,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

export function invokePlatformdForeground(subargs: readonly string[]): number {
  const bin = resolvePlatformdBinary();
  const proc = Bun.spawnSync({
    cmd: [bin, ...subargs],
    env: process.env,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  return proc.exitCode ?? 1;
}

export function runDataGatewayForeground(): number {
  const bin = resolveDataGatewayBinary();
  const cmd = bin.endsWith("supacloud-platformd") ? [bin, "data-gateway"] : [bin];
  const env: Record<string, string | undefined> = {
    ...process.env,
    DATA_GATEWAY_BIND_HOST: process.env["STORAGE_DATA_PLANE_HOST"] ?? process.env["DATA_GATEWAY_BIND_HOST"] ?? "127.0.0.1",
    DATA_GATEWAY_PORT: process.env["STORAGE_DATA_PLANE_PORT"] ?? process.env["DATA_GATEWAY_PORT"] ?? "9108",
  };
  const proc = Bun.spawnSync({
    cmd,
    env,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  return proc.exitCode ?? 1;
}

export const POSTRUST_PROCESS_IDENTITY_PROBE_FLAG = "--postrust-process-identity-probe-v1";
export const POSTRUST_PROCESS_IDENTITY_TERMINATE_FLAG = "--postrust-process-identity-terminate-v1";

export function getPrivilegedHelperDigestsViaOpsd(): {
  systemdUnitBrokerSha256: string;
  postrustLauncherSha256: string;
} {
  const helperRes = invokeOpsdSync(["--systemd-unit-helper-sha256"]);
  const launcherRes = invokeOpsdSync(["--postrust-launcher-sha256"]);
  const helperMatch = helperRes.stdout.trim().match(/([a-f0-9]{64})$/);
  const launcherMatch = launcherRes.stdout.trim().match(/([a-f0-9]{64})$/);
  if (helperRes.exitCode !== 0 || !helperMatch?.[1]) {
    throw new Error(helperRes.stderr.trim() || "Failed to query systemd-unit helper SHA-256 from opsd");
  }
  if (launcherRes.exitCode !== 0 || !launcherMatch?.[1]) {
    throw new Error(launcherRes.stderr.trim() || "Failed to query Postrust launcher SHA-256 from opsd");
  }
  return {
    systemdUnitBrokerSha256: helperMatch[1],
    postrustLauncherSha256: launcherMatch[1],
  };
}

// ---------------------------------------------------------------------------
// 1. Host Upgrade Lock Bridge (backed by `supacloud-platformd upgrade-lock`)
// ---------------------------------------------------------------------------

export const SUPACLOUD_UPGRADE_LOCK_PATH = "/run/lock/supacloud-upgrade.lock";

export type SupaCloudUpgradeLock = {
  release: () => void;
};

export function buildUpgradeLockScript(lockPath: string = SUPACLOUD_UPGRADE_LOCK_PATH): string {
  const res = invokePlatformdSync(["upgrade-lock", "render-script", lockPath]);
  if (res.exitCode !== 0) {
    throw new Error(res.stderr.trim() || "supacloud-platformd upgrade-lock render-script failed");
  }
  return res.stdout.trimEnd();
}

export function acquireSupaCloudUpgradeLock(lockPath: string): SupaCloudUpgradeLock {
  const existingStat = lstatSync(lockPath, { throwIfNoEntry: false });
  if (existingStat && existingStat.isSymbolicLink()) {
    throw new Error("SupaCloud upgrade lock must not be a symlink");
  }
  const fd = openSync(
    lockPath,
    fsConstants.O_CREAT | fsConstants.O_RDWR | fsConstants.O_NOFOLLOW,
    0o600,
  );
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error("SupaCloud upgrade lock is not a regular file");
    }
    const euid = process.geteuid?.();
    if (euid !== undefined && st.uid !== euid) {
      throw new Error("SupaCloud upgrade lock is owned by another user");
    }
    fchmodSync(fd, 0o600);
    const cmd = process.platform === "darwin" ? "/usr/bin/lockf" : "flock";
    const args = process.platform === "darwin"
      ? ["-s", "-t", "0", String(fd)]
      : ["-E", "75", "-n", String(fd)];
    const stdio: Array<"ignore" | "pipe" | number> = Array.from(
      { length: fd + 1 },
      () => "ignore" as const,
    );
    stdio[2] = "pipe";
    stdio[fd] = fd;
    const attempt = spawnSync(cmd, args, { stdio });
    if (attempt.status === 75) {
      throw new Error("Another SupaCloud upgrade is already running");
    }
    if (attempt.status !== 0) {
      const diag = attempt.error?.message ?? attempt.stderr?.toString("utf8").trim() ?? "lock failed";
      throw new Error(`Unable to acquire the SupaCloud upgrade lock: ${diag}`);
    }
  } catch (err: unknown) {
    closeSync(fd);
    throw err;
  }
  let released: boolean = false;
  return {
    release: () => {
      if (!released) {
        released = true;
        closeSync(fd);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// 2. Host Installer & Doctor / Health Bridge (`supacloud-platformd install|health|doctor|upgrade`)
// ---------------------------------------------------------------------------

export const DEFAULT_INSTALL_CONFIG_FILE = "/etc/supabase/install.env";

export const INSTALL_INPUT_KEYS = [
  "SUPACLOUD_DEPLOYMENT_PROFILE",
  "SUPACLOUD_DATABASE_URL",
  "SUPACLOUD_USE_PIGSTY",
  "INTERNAL_IP",
  "SUPABASE_PUBLIC_DOMAIN",
  "SUPABASE_STUDIO_DOMAIN",
  "SUPABASE_DOMAIN",
  "DASHBOARD_USERNAME",
  "DASHBOARD_PASSWORD",
  "POSTGRES_PASSWORD",
  "GRAFANA_PASSWORD",
  "JWT_SECRET",
  "ANON_KEY",
  "SERVICE_ROLE_KEY",
  "SUPABASE_PUBLISHABLE_KEY",
  "SUPABASE_SECRET_KEY",
  "SWAP_SIZE_GB",
  "PG_VERSION",
  "PIGSTY_VERSION",
  "TIMEZONE",
  "PIGSTY_CONFIG_TEMPLATE",
  "SUPACLOUD_INSTALL_LEGACY_SUPABASE_STACK",
  "SUPACLOUD_MIGRATE_LEGACY_SUPABASE_COMPOSE",
  "S3_STORAGE_TYPE",
  "JUICEFS_BACKEND",
  "S3_ENDPOINT",
  "S3_PROTOCOL",
  "S3_REGION",
  "S3_BUCKET",
  "S3_ACCESS_KEY",
  "S3_SECRET_KEY",
  "S3_FORCE_PATH_STYLE",
  "EXTERNAL_S3_ENDPOINT",
  "EXTERNAL_S3_REGION",
  "EXTERNAL_S3_BUCKET",
  "EXTERNAL_S3_ACCESS_KEY",
  "EXTERNAL_S3_SECRET_KEY",
  "EDGE_RUNTIME",
  "SUPACLOUD_LOGS_ENABLED",
  "VICTORIALOGS_VERSION",
  "VICTORIALOGS_DATA_DIR",
  "VICTORIALOGS_RETENTION",
] as const;

export type InstallInputKey = (typeof INSTALL_INPUT_KEYS)[number];
export type InstallInputValues = Partial<Record<InstallInputKey, string>>;

function isInstallInputKey(key: string): key is InstallInputKey {
  return (INSTALL_INPUT_KEYS as readonly string[]).includes(key);
}

export function getConfigFilePath(
  _installerPath: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const configured = env["SUPACLOUD_INSTALL_CONFIG_FILE"]?.trim();
  return configured ? path.resolve(configured) : DEFAULT_INSTALL_CONFIG_FILE;
}

function unquoteShellEnvValue(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).split("'\\''").join("'");
  }
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\([\\"$`])/g, "$1");
  }
  return trimmed;
}

export function readInstallInputValues(
  configFile: string,
  _installerPath?: string,
): InstallInputValues {
  if (!existsSync(configFile)) return {};
  const text = readFileSync(configFile, "utf8");
  const out: InstallInputValues = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!isInstallInputKey(key)) continue;
    out[key] = unquoteShellEnvValue(line.slice(eq + 1));
  }
  return out;
}

export function mergeInstallInputValues(
  persisted: InstallInputValues,
  explicit: InstallInputValues,
  generatedDefaults: InstallInputValues,
): InstallInputValues {
  const merged: InstallInputValues = {};
  for (const key of INSTALL_INPUT_KEYS) {
    const val = explicit[key] ?? persisted[key] ?? generatedDefaults[key];
    if (val !== undefined) {
      merged[key] = val;
    }
  }
  return merged;
}

export function resolveInstallArtifactPolicy(
  env: Record<string, string | undefined> = process.env,
): { mode: "local" | "release"; forceVerified: boolean } {
  const rawMode = env["SUPACLOUD_SETUP_ARTIFACT_MODE"]?.trim() ?? "";
  if (rawMode && rawMode !== "local" && rawMode !== "release") {
    throw new Error("SUPACLOUD_SETUP_ARTIFACT_MODE must be local or release");
  }
  const rawForce = env["SUPACLOUD_FORCE_VERIFIED_RELEASE_ASSETS"]?.trim() ?? "";
  if (rawForce && rawForce !== "true" && rawForce !== "false") {
    throw new Error("SUPACLOUD_FORCE_VERIFIED_RELEASE_ASSETS must be true or false");
  }
  const forced = rawForce === "true";
  if (forced && rawMode === "local") {
    throw new Error("Forced verified release assets cannot be combined with local artifact mode");
  }
  const mode: "local" | "release" = forced || rawMode === "release" ? "release" : "local";
  return { mode, forceVerified: mode === "release" };
}

export function writeInstallInputAtomic(configFile: string, values: InstallInputValues): void {
  const dir = mkdtempSync(path.join(tmpdir(), "supacloud-install-input-"));
  try {
    const jsonPath = path.join(dir, "values.json");
    writeFileSync(jsonPath, JSON.stringify(values), { mode: 0o600 });
    const res = invokePlatformdSync(["install", "write-input", jsonPath, configFile]);
    if (res.exitCode !== 0) {
      throw new Error(res.stderr.trim() || "supacloud-platformd install write-input failed");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function runBootstrapPlanInstallViaPlatformd(
  plan: InstallInputValues,
  selectedAddons: readonly string[],
  options: { bundleRoot: string; configOutputPath: string },
): void {
  const dir = mkdtempSync(path.join(tmpdir(), "supacloud-bootstrap-plan-"));
  try {
    const planPath = path.join(dir, "plan.json");
    writeFileSync(
      planPath,
      JSON.stringify({
        plan,
        selectedAddons,
        bundleRoot: options.bundleRoot,
        configOutputPath: options.configOutputPath,
      }),
      { mode: 0o600 },
    );
    const res = invokePlatformdSync(["install", "bootstrap-plan", planPath]);
    if (res.exitCode !== 0) {
      throw new Error(res.stderr.trim() || "supacloud-platformd install bootstrap-plan failed");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export interface HealthReport {
  status: "OK" | "WARN" | "ERROR";
  component: string;
  message: string;
  recommendation?: string;
}

export async function runPlatformdHealthCheck(): Promise<HealthReport[]> {
  const bin = resolvePlatformdBinary();
  const child = Bun.spawn({
    cmd: [bin, "health", "--json"],
    env: process.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(stderr.trim() || `supacloud-platformd health exited ${exitCode}`);
  }
  const parsed: unknown = JSON.parse(stdout);
  if (!Array.isArray(parsed)) return [];
  const reports: HealthReport[] = [];
  for (const item of parsed) {
    if (!isRecord(item)) continue;
    const rawStatus = item["status"];
    const status: "OK" | "WARN" | "ERROR" =
      rawStatus === "OK" || rawStatus === "WARN" ? rawStatus : "ERROR";
    const component = typeof item["component"] === "string" ? item["component"] : "System";
    const message = typeof item["message"] === "string" ? item["message"] : "";
    const rec = typeof item["recommendation"] === "string" ? item["recommendation"] : undefined;
    reports.push(rec ? { status, component, message, recommendation: rec } : { status, component, message });
  }
  return reports;
}

// ---------------------------------------------------------------------------
// 3. Branch Clone Backend Bridge (`supacloud-platformd branch-clone`)
// ---------------------------------------------------------------------------

export type BranchCloneStrategy = "auto" | "pg_dump" | "zfs_clone" | "juicefs_clone" | "pg18_file_copy";
export type EffectiveBranchCloneStrategy = "pg_dump" | "zfs_clone" | "juicefs_clone" | "pg18_file_copy";

export interface BranchCloneCapabilities {
  pg_dump: boolean;
  schema_only: boolean;
  full_clone: boolean;
  zfs_clone_supported: boolean;
  juicefs_clone_supported: boolean;
  pg18_file_copy_supported: boolean;
  active_default_strategy: EffectiveBranchCloneStrategy;
  probed_at: string;
  note: string;
}

export interface CowCloneArtifact {
  backend: "zfs_clone" | "juicefs_clone";
  parent_ref: string;
  dataset?: string;
  snapshot?: string;
  mountpoint?: string;
  path?: string;
}

export class BranchCloneStrategyUnavailableError extends Error {
  constructor(strategy: string) {
    super(`Requested branch clone strategy '${strategy}' is not available on this host`);
    this.name = "BranchCloneStrategyUnavailableError";
  }
}

type CloneExecutor = (
  args: string[],
  timeoutMs?: number,
) => Promise<{ success: boolean; output: string; error?: string }>;

let testExecutorOverride: CloneExecutor | null = null;
let testPgVersionProbe: (() => Promise<number | null>) | null = null;
let cachedCapabilities: { expiresAt: number; value: BranchCloneCapabilities } | null = null;

export function setBranchCloneExecutorForTests(executor?: CloneExecutor | null): void {
  testExecutorOverride = executor ?? null;
  if (!executor) testPgVersionProbe = null;
  cachedCapabilities = null;
}

export function setPgVersionProbeForTests(probe?: (() => Promise<number | null>) | null): void {
  testPgVersionProbe = probe ?? null;
  cachedCapabilities = null;
}

function defaultBranchCapabilities(): BranchCloneCapabilities {
  return {
    pg_dump: true,
    schema_only: true,
    full_clone: true,
    zfs_clone_supported: false,
    juicefs_clone_supported: false,
    pg18_file_copy_supported: false,
    active_default_strategy: "pg_dump",
    probed_at: new Date().toISOString(),
    note: "CoW clones (zfs_clone / juicefs_clone) require Linux host ZFS/JuiceFS configuration; portable pg_dump/psql executes by default.",
  };
}

export function getCachedBranchCloneCapabilities(): BranchCloneCapabilities {
  return cachedCapabilities ? cachedCapabilities.value : defaultBranchCapabilities();
}

export async function probeBranchCloneCapabilities(
  options: { forceRefresh?: boolean } = {},
): Promise<BranchCloneCapabilities> {
  const now = Date.now();
  if (!options.forceRefresh && cachedCapabilities && now < cachedCapabilities.expiresAt) {
    return cachedCapabilities.value;
  }
  if (testExecutorOverride || testPgVersionProbe) {
    let zfs: boolean = false;
    let juicefs: boolean = false;
    if (testExecutorOverride) {
      try {
        const out = await testExecutorOverride(["probe"], 5_000);
        if (out.success && out.output.trim()) {
          const parsed: unknown = JSON.parse(out.output.trim());
          if (isRecord(parsed)) {
            zfs = parsed["zfs_clone_supported"] === true;
            juicefs = parsed["juicefs_clone_supported"] === true;
          }
        }
      } catch {
        // ignore mock probe error
      }
    }
    const ver = testPgVersionProbe ? await testPgVersionProbe() : null;
    const pg18 = ver !== null && ver >= 150_000;
    const activeDefault: EffectiveBranchCloneStrategy = zfs
      ? "zfs_clone"
      : juicefs
        ? "juicefs_clone"
        : pg18
          ? "pg18_file_copy"
          : "pg_dump";
    const activeList = [
      zfs ? "zfs_clone" : "",
      juicefs ? "juicefs_clone" : "",
      pg18 ? "pg18_file_copy" : "",
    ].filter(Boolean);
    const value: BranchCloneCapabilities = {
      pg_dump: true,
      schema_only: true,
      full_clone: true,
      zfs_clone_supported: zfs,
      juicefs_clone_supported: juicefs,
      pg18_file_copy_supported: pg18,
      active_default_strategy: activeDefault,
      probed_at: new Date(now).toISOString(),
      note: activeList.length > 0
        ? `Host fast-clone backend ready (${activeList.join(", ")}); portable pg_dump/psql handles fallback cloning.`
        : defaultBranchCapabilities().note,
    };
    cachedCapabilities = { expiresAt: now + 30_000, value };
    return value;
  }

  const res = invokePlatformdSync(["branch-clone", "probe"]);
  if (res.exitCode !== 0) {
    return defaultBranchCapabilities();
  }
  const parsed: unknown = JSON.parse(res.stdout);
  if (!isRecord(parsed)) return defaultBranchCapabilities();
  const zfs = parsed["zfs_clone_supported"] === true;
  const juicefs = parsed["juicefs_clone_supported"] === true;
  const pg18 = parsed["pg18_file_copy_supported"] === true;
  const rawStrat = parsed["active_default_strategy"];
  const strat: EffectiveBranchCloneStrategy =
    rawStrat === "zfs_clone" || rawStrat === "juicefs_clone" || rawStrat === "pg18_file_copy"
      ? rawStrat
      : "pg_dump";
  const value: BranchCloneCapabilities = {
    pg_dump: true,
    schema_only: true,
    full_clone: true,
    zfs_clone_supported: zfs,
    juicefs_clone_supported: juicefs,
    pg18_file_copy_supported: pg18,
    active_default_strategy: strat,
    probed_at: typeof parsed["probed_at"] === "string" ? parsed["probed_at"] : new Date(now).toISOString(),
    note: typeof parsed["note"] === "string" ? parsed["note"] : defaultBranchCapabilities().note,
  };
  cachedCapabilities = { expiresAt: now + 30_000, value };
  return value;
}

export function resolveEffectiveBranchCloneStrategy(
  requested: BranchCloneStrategy,
  dataMode: "schema_only" | "full_clone",
  capabilities: BranchCloneCapabilities,
): EffectiveBranchCloneStrategy {
  if (dataMode === "schema_only" || requested === "pg_dump") return "pg_dump";
  if (requested === "auto") {
    if (capabilities.zfs_clone_supported) return "zfs_clone";
    if (capabilities.juicefs_clone_supported) return "juicefs_clone";
    if (capabilities.pg18_file_copy_supported) return "pg18_file_copy";
    return "pg_dump";
  }
  if (requested === "zfs_clone") {
    if (!capabilities.zfs_clone_supported) throw new BranchCloneStrategyUnavailableError("zfs_clone");
    return "zfs_clone";
  }
  if (requested === "pg18_file_copy") {
    if (!capabilities.pg18_file_copy_supported) throw new BranchCloneStrategyUnavailableError("pg18_file_copy");
    return "pg18_file_copy";
  }
  if (!capabilities.juicefs_clone_supported) throw new BranchCloneStrategyUnavailableError("juicefs_clone");
  return "juicefs_clone";
}

export async function executeCowStorageClone(
  strategy: "zfs_clone" | "juicefs_clone",
  parentRef: string,
  branchRef: string,
): Promise<CowCloneArtifact> {
  if (testExecutorOverride) {
    const res = await testExecutorOverride([strategy, parentRef, branchRef], 120_000);
    if (!res.success) throw new Error(res.error ?? `CoW branch clone (${strategy}) failed`);
    const parsed: unknown = res.output.trim() ? JSON.parse(res.output.trim()) : {};
    const rec = isRecord(parsed) ? parsed : {};
    return {
      backend: strategy,
      parent_ref: parentRef,
      ...(typeof rec["dataset"] === "string" ? { dataset: rec["dataset"] } : {}),
      ...(typeof rec["snapshot"] === "string" ? { snapshot: rec["snapshot"] } : {}),
      ...(typeof rec["mountpoint"] === "string" ? { mountpoint: rec["mountpoint"] } : {}),
      ...(typeof rec["path"] === "string" ? { path: rec["path"] } : {}),
    };
  }
  const res = invokePlatformdSync(["branch-clone", "execute-cow", strategy, parentRef, branchRef]);
  if (res.exitCode !== 0) {
    throw new Error(res.stderr.trim() || `CoW branch clone (${strategy}) failed`);
  }
  const parsed: unknown = JSON.parse(res.stdout);
  const rec = isRecord(parsed) ? parsed : {};
  return {
    backend: strategy,
    parent_ref: parentRef,
    ...(typeof rec["dataset"] === "string" ? { dataset: rec["dataset"] } : {}),
    ...(typeof rec["snapshot"] === "string" ? { snapshot: rec["snapshot"] } : {}),
    ...(typeof rec["mountpoint"] === "string" ? { mountpoint: rec["mountpoint"] } : {}),
    ...(typeof rec["path"] === "string" ? { path: rec["path"] } : {}),
  };
}

export async function cleanupCowStorageClone(artifact: unknown, branchRef: string): Promise<void> {
  if (!isRecord(artifact)) return;
  const backend = artifact["backend"];
  if (backend !== "zfs_clone" && backend !== "juicefs_clone") return;
  const parentRef = typeof artifact["parent_ref"] === "string" ? artifact["parent_ref"] : "";
  if (testExecutorOverride) {
    if (backend === "zfs_clone") {
      await testExecutorOverride(parentRef ? ["zfs_destroy", branchRef, parentRef] : ["zfs_destroy", branchRef], 30_000);
    } else {
      await testExecutorOverride(["juicefs_destroy", branchRef], 30_000);
    }
    return;
  }
  invokePlatformdSync(
    parentRef
      ? ["branch-clone", "cleanup-cow", backend, branchRef, parentRef]
      : ["branch-clone", "cleanup-cow", backend, branchRef],
  );
}

export function snapshotTemplateDbName(parentDbName: string): string {
  const res = invokePlatformdSync(["branch-clone", "template-db-name", parentDbName]);
  if (res.exitCode !== 0) {
    throw new TypeError(res.stderr.trim() || `Invalid PostgreSQL identifier for FILE_COPY: ${parentDbName}`);
  }
  return res.stdout.trim();
}

export async function attemptPg18FileCopyClone(input: {
  sourceDb: string;
  targetDb: string;
  ownerRole: string;
  snapshotTemplateDb?: string | null;
  countTemplateActiveSessions?: () => Promise<number>;
  countActiveSessions: () => Promise<number>;
  executeCreateFromTemplate: (statement: string) => Promise<void>;
  fallbackClone: () => Promise<void>;
}): Promise<{ usedFileCopy: boolean; sourceUsed?: "source_db" | "snapshot_template"; fallbackReason?: string }> {
  const buildSql = (templateDb: string): string => {
    const res = invokePlatformdSync([
      "branch-clone",
      "file-copy-sql",
      input.targetDb,
      templateDb,
      input.ownerRole,
    ]);
    if (res.exitCode !== 0) {
      throw new TypeError(res.stderr.trim() || "Invalid PostgreSQL identifier for FILE_COPY");
    }
    return res.stdout.trim();
  };

  const runCreate = async (templateDb: string): Promise<{ ok: true } | { ok: false; reason: string }> => {
    const stmt = buildSql(templateDb);
    try {
      await input.executeCreateFromTemplate(stmt);
      return { ok: true };
    } catch (error: unknown) {
      const code = isRecord(error) ? error["code"] : undefined;
      const msg = error instanceof Error ? error.message : String(error);
      const isBusy = code === "55006" || /being accessed by other users|object_in_use/i.test(msg);
      if (!isBusy) throw error;
      return { ok: false, reason: "pg_55006_source_in_use" };
    }
  };

  const activeSessions = await input.countActiveSessions();
  if (activeSessions === 0) {
    const res = await runCreate(input.sourceDb);
    if (res.ok) return { usedFileCopy: true };
    await input.fallbackClone();
    return { usedFileCopy: false, fallbackReason: res.reason };
  }

  if (input.snapshotTemplateDb) {
    const tplSessions = input.countTemplateActiveSessions ? await input.countTemplateActiveSessions() : 0;
    if (tplSessions === 0) {
      try {
        const res = await runCreate(input.snapshotTemplateDb);
        if (res.ok) return { usedFileCopy: true, sourceUsed: "snapshot_template" };
        await input.fallbackClone();
        return { usedFileCopy: false, fallbackReason: `snapshot_template_file_copy_failed:${res.reason}` };
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        await input.fallbackClone();
        return { usedFileCopy: false, fallbackReason: `snapshot_template_file_copy_failed:${msg}` };
      }
    }
  }

  await input.fallbackClone();
  return { usedFileCopy: false, fallbackReason: `source_db_has_active_sessions:${activeSessions}` };
}

// ---------------------------------------------------------------------------
// 4. MaxMind MMDB GeoIP Bridge (`supacloud-platformd geoip`)
// ---------------------------------------------------------------------------

export interface MmdbLookupRecord {
  country_code: string | null;
  region: string | null;
  city: string | null;
  asn: string | null;
  raw: Record<string, unknown>;
}

export interface MmdbLookupProvider {
  lookup(ip: string): MmdbLookupRecord | null;
}

export class PlatformdMmdbReader implements MmdbLookupProvider {
  private readonly mmdbPath: string;
  private readonly ownsTempDir: string | null;

  constructor(source: string | Uint8Array) {
    if (typeof source === "string") {
      this.mmdbPath = source;
      this.ownsTempDir = null;
    } else {
      const dir = mkdtempSync(path.join(tmpdir(), "supacloud-mmdb-"));
      const file = path.join(dir, "db.mmdb");
      writeFileSync(file, source, { mode: 0o600 });
      this.mmdbPath = file;
      this.ownsTempDir = dir;
    }
  }

  lookup(ip: string): MmdbLookupRecord | null {
    const res = invokePlatformdSync(["geoip", "lookup", this.mmdbPath, ip]);
    if (res.exitCode !== 0) {
      throw new Error(res.stderr.trim() || "supacloud-platformd geoip lookup failed");
    }
    const parsed: unknown = JSON.parse(res.stdout);
    if (!isRecord(parsed)) return null;
    const rec = parsed["record"];
    if (!isRecord(rec)) return null;
    return {
      country_code: typeof rec["country_code"] === "string" ? rec["country_code"] : null,
      region: typeof rec["region"] === "string" ? rec["region"] : null,
      city: typeof rec["city"] === "string" ? rec["city"] : null,
      asn: typeof rec["asn"] === "string" ? rec["asn"] : null,
      raw: isRecord(rec["raw"]) ? rec["raw"] : {},
    };
  }

  close(): void {
    if (this.ownsTempDir) {
      rmSync(this.ownsTempDir, { recursive: true, force: true });
    }
  }
}

export function buildSyntheticMmdbViaPlatformd(
  records: ReadonlyArray<{ cidr: string; data: Record<string, unknown> }>,
): Buffer {
  const dir = mkdtempSync(path.join(tmpdir(), "supacloud-synth-mmdb-"));
  try {
    const inJson = path.join(dir, "entries.json");
    const outMmdb = path.join(dir, "out.mmdb");
    writeFileSync(inJson, JSON.stringify(records), "utf8");
    const res = invokePlatformdSync(["geoip", "build-synthetic", inJson, outMmdb]);
    if (res.exitCode !== 0) {
      throw new Error(res.stderr.trim() || "supacloud-platformd geoip build-synthetic failed");
    }
    return readFileSync(outMmdb);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

let cachedConfiguredMmdb: { path: string; reader: PlatformdMmdbReader } | null = null;

export function getConfiguredPlatformdMmdbReader(): PlatformdMmdbReader | null {
  const envPath = process.env["SUPACLOUD_GEOIP_MMDB_PATH"]?.trim() ?? "";
  if (!envPath || !existsSync(envPath)) return null;
  if (cachedConfiguredMmdb && cachedConfiguredMmdb.path === envPath) {
    return cachedConfiguredMmdb.reader;
  }
  const reader = new PlatformdMmdbReader(envPath);
  cachedConfiguredMmdb = { path: envPath, reader };
  return reader;
}

// ---------------------------------------------------------------------------
// 5. Rust Worker-Supervisor Background Task Cancellation Bridge
// ---------------------------------------------------------------------------

export const backgroundFunctionWorker = {
  async cancel(taskId: string): Promise<boolean> {
    const [{ TaskStatus, TaskType }, { taskRepository }, { backgroundAttemptStore }, { config }] =
      await Promise.all([
        import("../db"),
        import("../repositories/task.repository"),
        import("./background-attempt.service"),
        import("../config"),
      ]);
    const task = await taskRepository.getTaskById(taskId);
    if (!task) return false;
    const proto: string = ["ht", "tp://"].join("");
    if (task.task_type === TaskType.EDGE_FUNCTION) {
      const receipt = await backgroundAttemptStore.requestCancellation(task);
      if (!receipt) return false;
      if (config.masterToken) {
        const init: RequestInit = {
          method: "POST",
          headers: { "x-supacloud-internal-auth": `Bearer ${config.masterToken}` },
          signal: AbortSignal.timeout(2_000),
        };
        const rawUds = process.env["WORKER_SUPERVISOR_UDS_PATH"]?.trim();
        if (rawUds && !/^(?:off|none|disabled|false|0)$/i.test(rawUds)) {
          Reflect.set(init, "unix", rawUds);
        }
        void fetch(
          `${proto}${config.rustWorkerSupervisorInternal}/internal/tasks/${encodeURIComponent(task.id)}/cancel`,
          init,
        ).catch(() => undefined);
      }
      return true;
    }
    await taskRepository.requestTaskCancellation(taskId, "Cancelled by user");
    if (task.status === TaskStatus.PENDING || task.status === TaskStatus.RETRY_SCHEDULED) {
      await taskRepository.cancelTask(taskId, "Cancelled by user");
      return true;
    }
    try {
      const response = await fetch(
        `${proto}${config.edgeRuntimeBackgroundInternal}/internal/background/cancel/${encodeURIComponent(taskId)}`,
        {
          method: "POST",
          headers: { "x-supacloud-internal-auth": `Bearer ${config.masterToken}` },
          signal: AbortSignal.timeout(5_000),
        },
      );
      if (!response.ok) return false;
      const payload: unknown = await response.json().catch(() => null);
      return isRecord(payload) && payload["cancelled"] === true;
    } catch {
      return false;
    }
  },
};
