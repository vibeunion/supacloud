/**
 * Frontend Service — Core deployment lifecycle with blue-green switching
 * 
 * Delegates to:
 * - FrontendDomainService — custom domains, deploy tokens, env vars, git config
 * - FrontendRecordService — deployment records (history/audit trail)
 *
 * This file handles: CRUD, build, gateway routing, process management
 *
 * Deployment flow:
 *   static on Caddy: build -> precompress -> switch file_server route
 *   SSR: build -> start process -> readiness -> switch proxy route
 */
import { $ } from "bun";
import { chmod, mkdtemp, open, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib";
import { logger } from "../utils/logger";
import { assertSafeGitBranch, assertSafeGitUrl, sameGitTarget } from "../utils/frontend-git";
import { parseFrontendBuildConfiguration } from "../utils/frontend-deployment-record";
import { requireFrontendConfigurationRevision } from "../utils/frontend-configuration-revision";
import { FrontendDeploymentReadError, parseFrontendDeployment, parseFrontendDeploymentConfig, parseFrontendDeploymentUpdate, readFrontendDeploymentFile, serializeFrontendDeployment } from "../utils/frontend-deployment-record";
import { config } from "../config";
import { AppError } from "../utils/errors";
import { normalizeBaseDomain } from "../utils/project-routing";
import type {
  FrontendDeployment,
  FrontendDeploymentConfig,
  FrontendBuildResult,
  FrontendDnsRecord,
} from "../types/frontend";
import {
  FRAMEWORK_DEFAULTS,
} from "../types/frontend";
import { FrontendDomainService } from "./frontend-domain.service";
import { FrontendRecordService } from "./frontend-record.service";
import {
  assertSystemdValue,
  prepareSvelteKitRuntime,
  renderSvelteKitSystemdUnit,
} from "./frontend-runtime";
import { installManagedSystemdUnit, removeManagedSystemdUnit } from "./systemd-unit-broker";
import { tenantRuntimeService } from "./tenant-runtime.service";
import {
  withFrontendDeploymentLock,
  type FrontendDeploymentLock,
} from "./frontend-deployment-lock";
import {
  maskFrontendBuildLog,
  normalizeFrontendCustomDomain,
  normalizeFrontendCustomDomains,
  normalizeFrontendEnvVars,
  normalizeFrontendOutputDir,
  sanitizeFrontendGitUrl,
} from "../utils/frontend-security";
import {
  normalizeFrontendCacheRules,
  normalizeFrontendResponseHeaders,
} from "../utils/frontend-response-policy";

const FRONTEND_BASE_DIR = "/var/supacloud/frontends";
const READINESS_TIMEOUT_MS = 30_000;
const READINESS_INTERVAL_MS = 500;
const MAX_BUILD_COMMAND_LENGTH = 4096;
const MAX_BUILD_LOG_BYTES = 256 * 1024;
const SAFE_BUILD_ENV_KEYS = ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "TZ", "CI", "NODE_ENV"] as const;
const SAFE_GIT_ENV_KEYS = [
  "SSH_AUTH_SOCK",
  "SSH_AGENT_PID",
  "GIT_SSH_COMMAND",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_NOSYSTEM",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "GITLAB_TOKEN",
  "BITBUCKET_TOKEN",
] as const;
const RESTRICTED_BUILD_SHELL_PATTERN = /[\r\n;&|`<>]|\$\(|\$\{/;
const STATIC_PRECOMPRESS_MIN_BYTES = 1024;
const STATIC_PRECOMPRESS_EXTENSIONS = new Set([
  ".css",
  ".html",
  ".js",
  ".json",
  ".mjs",
  ".svg",
  ".txt",
  ".wasm",
  ".webmanifest",
  ".xml",
]);
const STATIC_IMAGE_OPTIMIZE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png"]);
const IMMUTABLE_LEGACY_DEPLOY_ERROR = "Immutable frontend release is active or unresolved; upload and CAS activate a new release instead";

export interface FrontendImmutableReleaseState {
  activeBuildDir(projectRef: string, deploymentId: string): Promise<string | null>;
  activeReleaseId?(projectRef: string, deploymentId: string): Promise<string | null>;
  hasActiveRelease(projectRef: string, deploymentId: string): Promise<boolean>;
  hasUnresolvedActivation(projectRef: string, deploymentId: string): Promise<boolean>;
}

interface PreparedLegacyBuild {
  stagingDir: string;
  buildLog: string;
}

type PreparedLegacySsrBuild = PreparedLegacyBuild;

export type FrontendImmutableReleaseStateLoader = () => Promise<FrontendImmutableReleaseState>;

const loadFrontendImmutableReleaseState: FrontendImmutableReleaseStateLoader = async () => (
  (await import("./frontend-release.service")).frontendReleaseService
);

function normalizeHealthCheckPath(value: string | undefined): string {
  const path = value?.trim() || "/";
  if (!path.startsWith("/") || path.startsWith("//") || /[\r\n]/.test(path)) {
    throw new Error("Health check path must be an absolute path on the frontend origin");
  }
  const url = new URL(path, "http://127.0.0.1");
  if (url.origin !== "http://127.0.0.1") {
    throw new Error("Health check path must stay on the frontend origin");
  }
  return `${url.pathname}${url.search}`;
}

function assertBuildCommandPolicy(command: string): void {
  if (command.length > MAX_BUILD_COMMAND_LENGTH) {
    throw new Error(`Build command exceeds ${MAX_BUILD_COMMAND_LENGTH} characters`);
  }
  if (process.env["SUPACLOUD_RESTRICT_BUILD_COMMANDS"] === "true" && RESTRICTED_BUILD_SHELL_PATTERN.test(command)) {
    throw new Error("Build command contains unsupported shell syntax");
  }
}

function buildCommandEnvironment(
  deploymentEnv: Record<string, string>,
  nodeVersion: string,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of SAFE_BUILD_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  Object.assign(env, normalizeFrontendEnvVars(deploymentEnv));
  env["NODE_VERSION"] = nodeVersion;
  return env;
}

function buildGitEnvironment(): Record<string, string> {
  const env = buildCommandEnvironment({}, "20");
  for (const key of SAFE_GIT_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function gitUrlForLog(gitUrl: string): string {
  return sanitizeFrontendGitUrl(gitUrl);
}

function appendBuildLog(log: string, chunk: string): string {
  const next = `${log}${chunk}`;
  if (Buffer.byteLength(next, "utf8") <= MAX_BUILD_LOG_BYTES) return next;
  const suffix = "\n[build log truncated]\n";
  const available = Math.max(0, MAX_BUILD_LOG_BYTES - Buffer.byteLength(suffix, "utf8"));
  return `${Buffer.from(next, "utf8").subarray(0, available).toString("utf8")}${suffix}`;
}

async function runBuildCommand(
  command: string,
  cwd: string,
  env: Record<string, string>,
  runtimeUser?: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  assertBuildCommandPolicy(command);
  // Preserve the existing build-command UX while keeping management-api
  // credentials out of the child environment.
  const commandArgs = ["/bin/sh", "-c", command];
  const setprivPath = ["/usr/bin/setpriv", "/bin/setpriv"].find(existsSync);
  const spawnArgs = runtimeUser && process.getuid?.() === 0
    ? setprivPath
      ? [setprivPath, "--reuid", runtimeUser, "--regid", runtimeUser, "--clear-groups", "--", ...commandArgs]
      : (() => { throw new Error("Frontend builds require setpriv when Management API runs as root"); })()
    : commandArgs;
  const proc = Bun.spawn(spawnArgs, {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

async function resolveContainedOutputDir(sourceDir: string, outputDir: string): Promise<string> {
  const requested = outputDir.trim();
  if (!requested || isAbsolute(requested) || requested.split(/[\\/]/).includes("..")) {
    throw new Error("Frontend output_dir must be a relative path without parent traversal");
  }
  const canonicalRoot = await realpath(sourceDir);
  const canonicalCandidate = await realpath(resolve(canonicalRoot, requested));
  const escaped = relative(canonicalRoot, canonicalCandidate);
  if (escaped === ".." || escaped.startsWith(`..${"/"}`) || isAbsolute(escaped)) {
    throw new Error("Frontend output_dir escapes the source directory");
  }
  return canonicalCandidate;
}

function defaultFrontendDomain(projectRef: string, deploymentId: string): string {
  const baseDomain = normalizeBaseDomain(config.baseDomain).replace(/^\.+|\.+$/g, "");
  if (!baseDomain) {
    throw new Error("BASE_DOMAIN must be configured for frontend deployments");
  }
  return `${deploymentId}.${projectRef}.${baseDomain}`;
}

export class FrontendService {
  private baseDir: string;
  private domainService: FrontendDomainService;
  private recordService: FrontendRecordService;
  private deploymentLock: FrontendDeploymentLock;
  private releaseState: FrontendImmutableReleaseStateLoader;

  constructor(
    baseDir: string = FRONTEND_BASE_DIR,
    deploymentLock: FrontendDeploymentLock = withFrontendDeploymentLock,
    releaseState: FrontendImmutableReleaseStateLoader = loadFrontendImmutableReleaseState,
  ) {
    this.baseDir = baseDir;
    this.deploymentLock = deploymentLock;
    this.releaseState = releaseState;
    this.domainService = new FrontendDomainService({
      deploymentLock,
      commitHostMutation: this.commitHostMutation.bind(this),
      getDeployment: this.getDeployment.bind(this),
      writeDeployment: this.writeDeployment.bind(this),
    });
    this.recordService = new FrontendRecordService(baseDir);
  }

  private joinPath(...parts: string[]): string {
    return parts.join("/").replace(/\/+/g, "/");
  }

  private normalizePath(path: string): string {
    return path.replace(/\/+$/, "");
  }

  private getExtension(path: string): string {
    const basename = path.split("/").pop() || "";
    const dot = basename.lastIndexOf(".");
    return dot >= 0 ? basename.slice(dot).toLowerCase() : "";
  }

  private shouldPrecompressStaticFile(path: string, size: number): boolean {
    if (size < STATIC_PRECOMPRESS_MIN_BYTES) return false;
    if (path.endsWith(".br") || path.endsWith(".gz") || path.endsWith(".zst") || path.endsWith(".avif") || path.endsWith(".webp")) return false;
    return STATIC_PRECOMPRESS_EXTENSIONS.has(this.getExtension(path));
  }

  private shouldOptimizeStaticImage(path: string, size: number): boolean {
    if (size < STATIC_PRECOMPRESS_MIN_BYTES) return false;
    if (path.endsWith(".avif") || path.endsWith(".webp")) return false;
    return STATIC_IMAGE_OPTIMIZE_EXTENSIONS.has(this.getExtension(path));
  }

  private generateId(): string {
    return crypto.randomUUID().substring(0, 8);
  }

  // ── Readiness Gate ──────────────────────────────────────────────

  /**
   * Poll the configured path until the frontend process returns a non-5xx response.
   * Returns true if ready, false if timed out.
   */
  private async waitForReadiness(
    port: number,
    healthCheckPath: string,
    timeoutMs: number = READINESS_TIMEOUT_MS,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    const url = `http://127.0.0.1:${port}${normalizeHealthCheckPath(healthCheckPath)}`;

    while (Date.now() < deadline) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
        if (res.status < 500) {
          logger.info(`[FrontendService] Readiness confirmed on port ${port}`);
          return true;
        }
      } catch {
        // Process not up yet, retry
      }
      await Bun.sleep(READINESS_INTERVAL_MS);
    }

    logger.error(`[FrontendService] Readiness check timed out on port ${port} after ${timeoutMs}ms`);
    return false;
  }

  // ── CRUD ──────────────────────────────────────────────────────────

  async listDeployments(projectRef: string): Promise<FrontendDeployment[]> {
    if (typeof projectRef !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(projectRef)) {
      throw new FrontendDeploymentReadError();
    }
    const deploymentsDir = this.joinPath(this.baseDir, projectRef);
    const deployments: FrontendDeployment[] = [];
    const dirs = await readdir(deploymentsDir, { withFileTypes: true }).catch((error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
      throw new FrontendDeploymentReadError();
    });
    for (const entry of dirs) {
      if (!entry.isDirectory()) continue;
      const deployment = await this.getDeployment(projectRef, entry.name);
      if (deployment !== null) deployments.push(deployment);
    }
    return deployments;
  }

  async reconcileGatewayRoutes(projectRef?: string): Promise<{ total: number; configured: number; skipped: number; errors: string[] }> {
    const errors: string[] = [];
    let total = 0;
    let configured = 0;
    let skipped = 0;

    let projectRefs: string[] = [];
    if (projectRef) {
      projectRefs = [projectRef];
    } else {
      try {
        const entries = await readdir(this.baseDir, { withFileTypes: true });
        projectRefs = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
      } catch (error: unknown) {
        const code = typeof error === "object" && error && "code" in error ? String((error as { code?: unknown }).code) : "";
        if (code === "ENOENT") {
          return { total, configured, skipped, errors };
        }
        return {
          total,
          configured,
          skipped,
          errors: [error instanceof Error ? error.message : String(error)],
        };
      }
    }

    for (const ref of projectRefs) {
      const deployments = await this.listDeployments(ref);
      for (const deployment of deployments) {
        total++;
        if (deployment.status !== "success") {
          skipped++;
          continue;
        }

        const activeBuildDir = await (await this.releaseState()).activeBuildDir(ref, deployment.id);
        const buildDir = activeBuildDir || this.joinPath(this.baseDir, ref, deployment.id, "build");
        const buildStat = await stat(buildDir).catch(() => null);
        if (!buildStat?.isDirectory()) {
          skipped++;
          continue;
        }

        const defaults = FRAMEWORK_DEFAULTS[deployment.framework];
        try {
          await this.configureGatewayRoute(deployment, buildDir, defaults.is_ssr);
          configured++;
        } catch (error: unknown) {
          errors.push(`${ref}/${deployment.id}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }

    return { total, configured, skipped, errors };
  }

  async getDeployment(projectRef: string, deploymentId: string): Promise<FrontendDeployment | null> {
    const safeId = /^[A-Za-z0-9_-]{1,128}$/;
    if (typeof projectRef !== "string" || !safeId.test(projectRef)
      || typeof deploymentId !== "string" || !safeId.test(deploymentId)) throw new FrontendDeploymentReadError();
    const configPath = this.joinPath(this.baseDir, projectRef, deploymentId, "deployment.json");
    let value: unknown;
    try {
      value = await readFrontendDeploymentFile(configPath);
    } catch (err: unknown) {
      if (err instanceof Error && "code" in err && err.code === "ENOENT") return null;
      throw new FrontendDeploymentReadError();
    }
    return parseFrontendDeployment(value, projectRef, deploymentId);
  }

  private async writeDeployment(deployment: FrontendDeployment): Promise<void> {
    const serialized = serializeFrontendDeployment(deployment);
    const deploymentPath = this.joinPath(
      this.baseDir,
      deployment.project_ref,
      deployment.id,
      "deployment.json",
    );
    const temporaryPath = `${deploymentPath}.tmp-${crypto.randomUUID()}`;
    let ownsTemporary = false;
    try {
      const temporary = await open(temporaryPath, "wx", 0o600);
      ownsTemporary = true;
      try {
        await temporary.writeFile(serialized, "utf8");
      } finally {
        await temporary.close();
      }
      await rename(temporaryPath, deploymentPath);
    } finally {
      try {
        if (ownsTemporary) await rm(temporaryPath, { force: true });
      } catch (error: unknown) {
        logger.warn("[FrontendService] Failed to clean up deployment metadata temporary file", {
          path: temporaryPath,
          error,
        });
      }
    }
  }

  private async assertLegacyMutationAllowed(
    projectRef: string,
    deploymentId: string,
  ): Promise<void> {
    const releases = await this.releaseState();
    if (await releases.hasActiveRelease(projectRef, deploymentId)
      || await releases.hasUnresolvedActivation(projectRef, deploymentId)) {
      throw new AppError(
        "Immutable frontend release is active or unresolved; use CAS release activation",
        409,
        "FRONTEND_RELEASE_ACTIVE",
      );
    }
  }

  private async legacyDeployBlocked(projectRef: string, deploymentId: string): Promise<boolean> {
    const releases = await this.releaseState();
    return await releases.hasActiveRelease(projectRef, deploymentId)
      || await releases.hasUnresolvedActivation(projectRef, deploymentId);
  }

  private legacyDeployConflict(deploymentId: string): FrontendBuildResult {
    return {
      success: false,
      deployment_id: deploymentId,
      url: "",
      build_log: "",
      error: IMMUTABLE_LEGACY_DEPLOY_ERROR,
    };
  }

  async createDeployment(projectRef: string, configuration: FrontendDeploymentConfig): Promise<FrontendDeployment> {
    if (typeof projectRef !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(projectRef)) {
      throw new Error("Invalid frontend project identity");
    }
    const deploymentConfig = parseFrontendDeploymentConfig(configuration);
    const responseHeaders = normalizeFrontendResponseHeaders(deploymentConfig.response_headers);
    const cacheRules = normalizeFrontendCacheRules(deploymentConfig.cache_rules);
    const deploymentId = this.generateId();
    const defaults = FRAMEWORK_DEFAULTS[deploymentConfig.framework];
    const domain = deploymentConfig.domain
      ? normalizeFrontendCustomDomain(deploymentConfig.domain)
      : defaultFrontendDomain(projectRef, deploymentId);

    const deployment: FrontendDeployment = {
      id: deploymentId,
      project_ref: projectRef,
      name: deploymentConfig.name,
      framework: deploymentConfig.framework,
      domain,
      custom_domains: normalizeFrontendCustomDomains(deploymentConfig.custom_domains),
      build_command: deploymentConfig.build_command || defaults.build_command,
      output_dir: normalizeFrontendOutputDir(deploymentConfig.output_dir || defaults.output_dir),
      install_command: deploymentConfig.install_command || defaults.install_command,
      node_version: deploymentConfig.node_version || defaults.node_version,
      health_check_path: normalizeHealthCheckPath(
        deploymentConfig.health_check_path || defaults.health_check_path,
      ),
      ...(deploymentConfig.https_redirect === undefined ? {} : { https_redirect: deploymentConfig.https_redirect }),
      ...(responseHeaders && Object.keys(responseHeaders).length ? { response_headers: responseHeaders } : {}),
      ...(cacheRules && cacheRules.length ? { cache_rules: cacheRules } : {}),
      env_vars: normalizeFrontendEnvVars(deploymentConfig.env_vars),
      status: "pending",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      deployment_url: `https://${domain}`,
    };

    serializeFrontendDeployment(deployment);
    const deploymentDir = this.joinPath(this.baseDir, projectRef, deploymentId);
    await $`mkdir -p ${deploymentDir}/source ${deploymentDir}/build`.quiet();

    await this.writeDeployment(deployment);

    // Do NOT route traffic yet — route is configured after build + readiness
    return deployment;
  }

  async saveBuildConfiguration(
    projectRef: string, deploymentId: string, configuration: unknown, gitUrl: unknown, branch: unknown,
    expectedRevision: string,
  ): Promise<FrontendDeployment | null> {
    const safeId = /^[A-Za-z0-9_-]{1,128}$/;
    if (typeof projectRef !== "string" || !safeId.test(projectRef)
      || typeof deploymentId !== "string" || !safeId.test(deploymentId)) {
      throw new Error("Invalid deployment identity");
    }
    const captured = parseFrontendBuildConfiguration(configuration);
    if (gitUrl !== "") assertSafeGitUrl(gitUrl);
    assertSafeGitBranch(branch);
    const normalized = {
      ...captured,
      output_dir: normalizeFrontendOutputDir(captured.output_dir),
      health_check_path: normalizeHealthCheckPath(captured.health_check_path),
    };
    return this.deploymentLock(projectRef, deploymentId, async () => {
      const deployment = await this.getDeployment(projectRef, deploymentId);
      if (!deployment) return null;
      if (deployment.project_ref !== projectRef || deployment.id !== deploymentId) {
        throw new Error("Invalid deployment identity");
      }
      requireFrontendConfigurationRevision(deployment, expectedRevision);
      const updated = {
        ...deployment, ...normalized,
        git_url: deployment.git_url && sameGitTarget(deployment.git_url, gitUrl) ? deployment.git_url : gitUrl,
        git_branch: branch,
        updated_at: new Date().toISOString(),
      };
      await this.writeDeployment(updated);
      return updated;
    });
  }

  async updateDeployment(
    projectRef: string,
    deploymentId: string,
    updates: unknown
  ): Promise<FrontendDeployment | null> {
    const definedUpdates = parseFrontendDeploymentUpdate(updates);
    return this.deploymentLock(projectRef, deploymentId, async () => {
      const deployment = await this.getDeployment(projectRef, deploymentId);
      if (!deployment) return null;
      const normalizedUpdates: Partial<FrontendDeploymentConfig> = { ...definedUpdates };
      if (definedUpdates.domain !== undefined) {
        normalizedUpdates.domain = normalizeFrontendCustomDomain(definedUpdates.domain);
      }
      if (definedUpdates.custom_domains !== undefined) {
        normalizedUpdates.custom_domains = normalizeFrontendCustomDomains(definedUpdates.custom_domains);
      }
      if (definedUpdates.env_vars !== undefined) {
        normalizedUpdates.env_vars = normalizeFrontendEnvVars(definedUpdates.env_vars);
      }
      if (definedUpdates.output_dir !== undefined) {
        normalizedUpdates.output_dir = normalizeFrontendOutputDir(definedUpdates.output_dir);
      }
      if (definedUpdates.health_check_path !== undefined) {
        normalizedUpdates.health_check_path = normalizeHealthCheckPath(definedUpdates.health_check_path);
      }
      if (definedUpdates.response_headers !== undefined) {
        const responseHeaders = normalizeFrontendResponseHeaders(definedUpdates.response_headers);
        if (responseHeaders !== undefined) normalizedUpdates.response_headers = responseHeaders;
      }
      if (definedUpdates.cache_rules !== undefined) {
        const cacheRules = normalizeFrontendCacheRules(definedUpdates.cache_rules);
        if (cacheRules !== undefined) normalizedUpdates.cache_rules = cacheRules;
      }
      const updated = {
        ...deployment,
        ...normalizedUpdates,
        updated_at: new Date().toISOString(),
      };
      if (updated.response_headers !== undefined && Object.keys(updated.response_headers).length === 0) {
        delete updated.response_headers;
      }
      if (updated.cache_rules !== undefined && updated.cache_rules.length === 0) {
        delete updated.cache_rules;
      }
      const hostsChanged = deployment.domain !== updated.domain
        || JSON.stringify(deployment.custom_domains) !== JSON.stringify(updated.custom_domains);
      const redirectChanged = (deployment.https_redirect !== false) !== (updated.https_redirect !== false);
      const policyChanged = JSON.stringify(deployment.response_headers ?? {}) !== JSON.stringify(updated.response_headers ?? {})
        || JSON.stringify(deployment.cache_rules ?? []) !== JSON.stringify(updated.cache_rules ?? []);
      if (hostsChanged) {
        if (deployment.status === "success") {
          await this.commitHostMutation(deployment, updated);
          return updated;
        }
        await this.assertLegacyMutationAllowed(projectRef, deploymentId);
      } else if (redirectChanged || policyChanged) {
        const activeBuildDir = await (await this.releaseState()).activeBuildDir(projectRef, deploymentId);
        if (deployment.status === "success" || activeBuildDir) {
          await this.commitRouteMutation(deployment, updated, policyChanged ? "response policy" : "HTTPS redirect");
          return updated;
        }
      }
      await this.writeDeployment(updated);
      return updated;
    });
  }

  private async updateBuildState(
    projectRef: string,
    deploymentId: string,
    update: Pick<FrontendDeployment, "status"> & Partial<Pick<FrontendDeployment, "build_log">>,
  ): Promise<FrontendDeployment | null> {
    const status = update.status;
    const buildLog = update.build_log;
    return this.deploymentLock(projectRef, deploymentId, async () => {
      const deployment = await this.getDeployment(projectRef, deploymentId);
      if (!deployment) return null;
      const updated: FrontendDeployment = {
        ...deployment, status, updated_at: new Date().toISOString(),
        ...(buildLog === undefined ? {} : { build_log: buildLog }),
      };
      await this.writeDeployment(updated);
      return updated;
    });
  }

  async deleteDeployment(
    projectRef: string,
    deploymentId: string,
  ): Promise<"deleted" | "active" | "not_found"> {
    return this.deploymentLock(projectRef, deploymentId, async () => {
      const releases = await this.releaseState();
      if (await releases.hasActiveRelease(projectRef, deploymentId)
        || await releases.hasUnresolvedActivation(projectRef, deploymentId)) return "active";
      const deployment = await this.getDeployment(projectRef, deploymentId);
      if (!deployment) return "not_found";
      await this.stopProcess(projectRef, deploymentId);
      await this.removeGatewayRoute(deployment);
      await $`rm -rf ${this.joinPath(this.baseDir, projectRef, deploymentId)}`.quiet();
      return "deleted";
    });
  }

  async listDnsRecords(projectRef: string, deploymentId: string): Promise<FrontendDnsRecord[] | null> {
    const deployment = await this.getDeployment(projectRef, deploymentId);
    if (!deployment) return null;

    const records: FrontendDnsRecord[] = [];
    const apexValue = config.dockerHostIp || config.baseDomain;
    const temporaryHost = deployment.domain || defaultFrontendDomain(projectRef, deployment.id);

    records.push({
      id: `${deployment.id}-temporary-domain`,
      deployment_id: deployment.id,
      project_ref: deployment.project_ref,
      hostname: temporaryHost,
      type: "A",
      name: temporaryHost,
      value: apexValue,
      status: "managed",
      source: "temporary_domain",
    });

    for (const hostname of deployment.custom_domains) {
      records.push({
        id: `${deployment.id}-${hostname.replace(/[^a-zA-Z0-9-]/g, "-")}`,
        deployment_id: deployment.id,
        project_ref: deployment.project_ref,
        hostname,
        type: "CNAME",
        name: hostname,
        value: temporaryHost,
        status: "expected",
        source: "custom_domain",
      });
    }

    return records;
  }

  // ── Build Pipeline (blue-green) ────────────────────────────────

  async deployFromSource(
    projectRef: string,
    deploymentId: string,
    sourcePath: string
  ): Promise<FrontendBuildResult> {
    const deployment = await this.getDeployment(projectRef, deploymentId);
    if (!deployment) return this.missingDeploymentResult(deploymentId);
    return this.deploymentLock(projectRef, deploymentId, () =>
      this.deployFromSourceUnderLock(projectRef, deploymentId, sourcePath));
  }

  private async deployFromSourceUnderLock(
    projectRef: string,
    deploymentId: string,
    sourcePath: string,
  ): Promise<FrontendBuildResult> {
    const deployment = await this.getDeployment(projectRef, deploymentId);
    if (!deployment) {
      return { success: false, deployment_id: deploymentId, url: "", build_log: "", error: "Deployment not found" };
    }

    if (await this.legacyDeployBlocked(projectRef, deploymentId)) {
      return this.legacyDeployConflict(deploymentId);
    }

    const deploymentDir = this.joinPath(this.baseDir, projectRef, deploymentId);
    const sourceDir = this.joinPath(deploymentDir, "source");

    try {
      const sameSource = this.normalizePath(sourcePath) === this.normalizePath(sourceDir);
      if (!sameSource) {
        await $`rm -rf ${sourceDir}`.quiet();
        await $`mkdir -p ${sourceDir}`.quiet();
        await $`cp -r ${sourcePath}/. ${sourceDir}`.quiet();
      }
      return await this.buildDeployment(projectRef, deploymentId, sourceDir);
    } catch (error: unknown) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      const safeError = maskFrontendBuildLog(errorMsg, Object.values(deployment.env_vars));
      await this.updateBuildState(projectRef, deploymentId, {
        status: "failed",
        build_log: `Error copying source: ${safeError}`,
      });

      return {
        success: false,
        deployment_id: deploymentId,
        url: "",
        build_log: `Error: ${safeError}`,
        error: safeError,
      };
    }
  }

  async deployFromGit(
    projectRef: string,
    deploymentId: string,
    gitUrl: string,
    branch: string = "main"
  ): Promise<FrontendBuildResult> {
    const deployment = await this.getDeployment(projectRef, deploymentId);
    if (!deployment) return this.missingDeploymentResult(deploymentId);
    return this.deploymentLock(projectRef, deploymentId, () =>
      this.deployFromGitUnderLock(projectRef, deploymentId, gitUrl, branch));
  }

  private async deployFromGitUnderLock(
    projectRef: string,
    deploymentId: string,
    gitUrl: string,
    branch: string,
  ): Promise<FrontendBuildResult> {
    const deployment = await this.getDeployment(projectRef, deploymentId);
    if (!deployment) {
      return { success: false, deployment_id: deploymentId, url: "", build_log: "", error: "Deployment not found" };
    }


    if (await this.legacyDeployBlocked(projectRef, deploymentId)) {
      return this.legacyDeployConflict(deploymentId);
    }

    const deploymentDir = this.joinPath(this.baseDir, projectRef, deploymentId);
    const sourceDir = this.joinPath(deploymentDir, "source");
    let buildLog = "";

    try {
      assertSafeGitUrl(gitUrl);
      assertSafeGitBranch(branch);
      await this.domainService.setGitConfig(projectRef, deploymentId, gitUrl, branch);
      await this.updateBuildState(projectRef, deploymentId, {
        status: "building",
      });

      await $`rm -rf ${sourceDir}`.quiet();

      buildLog += `$ git clone --branch ${branch} ${gitUrlForLog(gitUrl)}\n`;
      const cloneResult = await $`git clone --branch ${branch} --depth 1 -- ${gitUrl} ${sourceDir}`
        .env({
          ...buildGitEnvironment(),
          GIT_TERMINAL_PROMPT: "0",
          GIT_ASKPASS: "echo",
        })
        .quiet();
      buildLog = appendBuildLog(
        buildLog,
        `${cloneResult.stdout.toString()}${cloneResult.stderr.toString()}\n`,
      );

      if (cloneResult.exitCode !== 0) {
        throw new Error(`Git clone failed: ${cloneResult.stderr.toString()}`);
      }

      return await this.buildDeployment(projectRef, deploymentId, sourceDir);
    } catch (error: unknown) {
      buildLog = appendBuildLog(
        buildLog,
        `\nError: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      const safeBuildLog = maskFrontendBuildLog(
        buildLog,
        [...Object.values(deployment.env_vars), gitUrl],
      );
      await this.updateBuildState(projectRef, deploymentId, {
        status: "failed",
        build_log: safeBuildLog,
      });

      return {
        success: false,
        deployment_id: deploymentId,
        url: "",
        build_log: safeBuildLog,
        error: maskFrontendBuildLog(
          error instanceof Error ? error.message : String(error),
          [gitUrl],
        ),
      };
    }
  }

  /**
   * Blue-green build: build → start process → readiness gate → switch gateway route
   * If readiness fails, stop process and do NOT switch route.
   */
  private async buildDeployment(
    projectRef: string,
    deploymentId: string,
    sourceDir: string
  ): Promise<FrontendBuildResult> {
    const deployment = await this.getDeployment(projectRef, deploymentId);
    if (!deployment) {
      return { success: false, deployment_id: deploymentId, url: "", build_log: "", error: "Deployment not found" };
    }

    let buildLog = "";

    await this.updateBuildState(projectRef, deploymentId, { status: "building" });

    try {
      const buildUser = process.getuid?.() === 0
        ? await tenantRuntimeService.ensureTenantRuntimeUser(projectRef)
        : undefined;
      if (buildUser) {
        await $`chown -R ${buildUser}:${buildUser} ${sourceDir}`.quiet();
      }
      if (deployment.install_command) {
        buildLog += `$ ${deployment.install_command}\n`;
        const installResult = await runBuildCommand(
          deployment.install_command,
          sourceDir,
          buildCommandEnvironment(deployment.env_vars, deployment.node_version),
          buildUser,
        );
        buildLog = appendBuildLog(buildLog, installResult.stdout + installResult.stderr + "\n");
        if (installResult.exitCode !== 0) {
          throw new Error(`Install failed: ${installResult.stderr}`);
        }
      }

      if (deployment.build_command) {
        buildLog += `$ ${deployment.build_command}\n`;
        const buildResult = await runBuildCommand(
          deployment.build_command,
          sourceDir,
          buildCommandEnvironment(deployment.env_vars, deployment.node_version),
          buildUser,
        );
        buildLog = appendBuildLog(buildLog, buildResult.stdout + buildResult.stderr + "\n");
        if (buildResult.exitCode !== 0) {
          throw new Error(`Build failed: ${buildResult.stderr}`);
        }
      }

      const defaults = FRAMEWORK_DEFAULTS[deployment.framework];
      if (defaults.is_ssr) {
        const prepared = await this.prepareLegacySsrBuild(deployment, sourceDir, buildLog);
        return await this.publishLegacySsrBuild(projectRef, deploymentId, prepared);
      }
      const prepared = await this.prepareLegacyBuild(deployment, sourceDir, buildLog);
      return await this.publishLegacyBuild(projectRef, deploymentId, prepared);
    } catch (error: unknown) {
      buildLog = appendBuildLog(
        buildLog,
        `\nError: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      const safeBuildLog = maskFrontendBuildLog(
        buildLog,
        Object.values(deployment.env_vars),
      );
      await this.updateBuildState(projectRef, deploymentId, {
        status: "failed",
        build_log: safeBuildLog,
      });

      return {
        success: false,
        deployment_id: deploymentId,
        url: "",
        build_log: safeBuildLog,
        error: maskFrontendBuildLog(
          error instanceof Error ? error.message : String(error),
          Object.values(deployment.env_vars),
        ),
      };
    }
  }

  private async prepareLegacyBuild(
    deployment: FrontendDeployment,
    sourceDir: string,
    buildLog: string,
  ): Promise<PreparedLegacyBuild> {
    const deploymentDir = this.joinPath(this.baseDir, deployment.project_ref, deployment.id);
    const stagingDir = await mkdtemp(this.joinPath(deploymentDir, ".legacy-build-"));
    const outputDir = await resolveContainedOutputDir(sourceDir, deployment.output_dir);
    try {
      await $`cp -r ${outputDir}/. ${stagingDir}`.quiet();
      await this.precompressStaticAssets(stagingDir);
      await chmod(stagingDir, 0o755);
      return { stagingDir, buildLog };
    } catch (error: unknown) {
      await rm(stagingDir, { recursive: true, force: true });
      throw error;
    }
  }

  private async publishLegacyBuild(
    projectRef: string,
    deploymentId: string,
    prepared: PreparedLegacyBuild,
  ): Promise<FrontendBuildResult> {
    try {
      return await this.deploymentLock(projectRef, deploymentId, async () => {
        await this.assertLegacyMutationAllowed(projectRef, deploymentId);
        const deployment = await this.getDeployment(projectRef, deploymentId);
        if (!deployment) throw new Error("Deployment not found");
        const buildDir = this.joinPath(this.baseDir, projectRef, deploymentId, "build");
        const backupDir = await this.publishPreparedBuild(prepared.stagingDir, buildDir);
        try {
          await this.publishLegacyRoute(deployment, buildDir);
          await this.writeDeployment({
            ...deployment,
            status: "success" as const,
            last_deployed_at: new Date().toISOString(),
            build_log: maskFrontendBuildLog(prepared.buildLog, Object.values(deployment.env_vars)),
            updated_at: new Date().toISOString(),
          });
        } catch (error: unknown) {
          await this.restorePreviousBuild(buildDir, backupDir);
          throw error;
        }
        if (backupDir) await this.removeLegacyBuildArtifact(backupDir);
        return {
          success: true,
          deployment_id: deploymentId,
          url: deployment.deployment_url,
          build_log: maskFrontendBuildLog(prepared.buildLog, Object.values(deployment.env_vars)),
        };
      });
    } finally {
      await this.removeLegacyBuildArtifact(prepared.stagingDir);
    }
  }

  private async publishLegacySsrBuild(
    projectRef: string,
    deploymentId: string,
    prepared: PreparedLegacySsrBuild,
  ): Promise<FrontendBuildResult> {
    try {
      return await this.deploymentLock(projectRef, deploymentId, () =>
        this.commitLegacySsrBuild(projectRef, deploymentId, prepared));
    } finally {
      await this.removeLegacyBuildArtifact(prepared.stagingDir);
    }
  }

  private async commitLegacySsrBuild(
    projectRef: string,
    deploymentId: string,
    prepared: PreparedLegacySsrBuild,
  ): Promise<FrontendBuildResult> {
    await this.assertLegacyMutationAllowed(projectRef, deploymentId);
    const deployment = await this.getDeployment(projectRef, deploymentId);
    if (!deployment) throw new Error("Deployment not found");
    const buildDir = this.joinPath(this.baseDir, projectRef, deploymentId, "build");
    const backupDir = await this.publishPreparedBuild(prepared.stagingDir, buildDir);
    try {
      await this.startReadyLegacySsrProcess(deployment, buildDir);
      await this.applyGatewayRoute(deployment, buildDir, true, null);
      await this.writeSuccessfulDeployment(deployment, prepared.buildLog);
    } catch (publishError: unknown) {
      await this.rollbackLegacySsrBuild(deployment, buildDir, backupDir, publishError);
    }
    if (backupDir) await this.removeLegacyBuildArtifact(backupDir);
    return this.successfulBuildResult(deployment, prepared.buildLog);
  }

  private async startReadyLegacySsrProcess(
    deployment: FrontendDeployment,
    buildDir: string,
  ): Promise<void> {
    const port = await this.startProcess(
      deployment.project_ref,
      deployment.id,
      deployment,
      buildDir,
      true,
    );
    if (await this.waitForReadiness(port, deployment.health_check_path || "/")) return;
    throw new Error(`Frontend process failed readiness check on port ${port} within ${READINESS_TIMEOUT_MS}ms`);
  }

  private async rollbackLegacySsrBuild(
    deployment: FrontendDeployment,
    buildDir: string,
    backupDir: string | null,
    publishError: unknown,
  ): Promise<never> {
    try {
      await this.stopProcess(deployment.project_ref, deployment.id);
      await this.restorePreviousBuild(buildDir, backupDir);
      if (backupDir) await this.startReadyLegacySsrProcess(deployment, buildDir);
    } catch (rollbackError: unknown) {
      throw new AggregateError(
        [publishError, rollbackError],
        "Frontend SSR publication and rollback both failed",
      );
    }
    throw publishError;
  }

  private async writeSuccessfulDeployment(
    deployment: FrontendDeployment,
    buildLog: string,
  ): Promise<void> {
    await this.writeDeployment({
      ...deployment,
      status: "success" as const,
      last_deployed_at: new Date().toISOString(),
      build_log: maskFrontendBuildLog(buildLog, Object.values(deployment.env_vars)),
      updated_at: new Date().toISOString(),
    });
  }

  private successfulBuildResult(
    deployment: FrontendDeployment,
    buildLog: string,
  ): FrontendBuildResult {
    return {
      success: true,
      deployment_id: deployment.id,
      url: deployment.deployment_url,
      build_log: maskFrontendBuildLog(buildLog, Object.values(deployment.env_vars)),
    };
  }

  private missingDeploymentResult(deploymentId: string): FrontendBuildResult {
    return {
      success: false,
      deployment_id: deploymentId,
      url: "",
      build_log: "",
      error: "Deployment not found",
    };
  }

  private async prepareLegacySsrBuild(
    deployment: FrontendDeployment,
    sourceDir: string,
    buildLog: string,
  ): Promise<PreparedLegacySsrBuild> {
    const deploymentDir = this.joinPath(this.baseDir, deployment.project_ref, deployment.id);
    const stagingDir = await mkdtemp(this.joinPath(deploymentDir, ".legacy-ssr-build-"));
    try {
      const outputDir = await resolveContainedOutputDir(sourceDir, deployment.output_dir);
      await $`cp -r ${outputDir}/. ${stagingDir}`.quiet();
      if (deployment.framework === "sveltekit") {
        await prepareSvelteKitRuntime(sourceDir, stagingDir);
      }
      await chmod(stagingDir, 0o755);
      return { stagingDir, buildLog };
    } catch (error: unknown) {
      await rm(stagingDir, { recursive: true, force: true });
      throw error;
    }
  }

  private async publishPreparedBuild(stagingDir: string, buildDir: string): Promise<string | null> {
    const backupDir = `${buildDir}.previous-${crypto.randomUUID()}`;
    const existing = await stat(buildDir).catch(() => null);
    if (existing) await rename(buildDir, backupDir);
    try {
      await rename(stagingDir, buildDir);
    } catch (publishError: unknown) {
      if (!existing) throw publishError;
      try {
        await rename(backupDir, buildDir);
      } catch (restoreError: unknown) {
        throw new AggregateError(
          [publishError, restoreError],
          "Frontend build publication and rollback both failed",
        );
      }
      throw publishError;
    }
    return existing ? backupDir : null;
  }

  private async restorePreviousBuild(buildDir: string, backupDir: string | null): Promise<void> {
    await rm(buildDir, { recursive: true, force: true });
    if (backupDir) await rename(backupDir, buildDir);
  }

  private async removeLegacyBuildArtifact(path: string): Promise<void> {
    try {
      await rm(path, { recursive: true, force: true });
    } catch (error: unknown) {
      logger.warn("[FrontendService] Failed to clean up legacy build artifact", { path, error });
    }
  }

  private async publishLegacyRoute(
    deployment: FrontendDeployment,
    buildDir: string,
  ): Promise<void> {
    await this.applyGatewayRoute(deployment, buildDir, false, null);
  }

  // ── Gateway (Web Server) Config ───────────────────────────────────

  async configureGatewayRoute(deployment: FrontendDeployment, buildDir: string, isSSR: boolean): Promise<void> {
    await this.deploymentLock(deployment.project_ref, deployment.id, async () => {
      const currentDeployment = await this.getDeployment(deployment.project_ref, deployment.id);
      if (!currentDeployment) throw new Error("Deployment not found");
      const releaseState = await this.releaseState();
      const [activeBuildDir, activeReleaseId] = await Promise.all([
        releaseState.activeBuildDir(deployment.project_ref, deployment.id),
        releaseState.activeReleaseId?.(deployment.project_ref, deployment.id) ?? Promise.resolve(null),
      ]);
      await this.applyGatewayRoute(currentDeployment, buildDir, isSSR, activeBuildDir, activeBuildDir ? activeReleaseId : null);
    });
  }

  private async applyGatewayRoute(
    deployment: FrontendDeployment,
    buildDir: string,
    isSSR: boolean,
    activeBuildDir: string | null,
    activeReleaseId: string | null = null,
  ): Promise<void> {
    const port = 30000 + parseInt(deployment.id, 16) % 10000;
    const { gatewayService } = await import("./gateway.service");
    const { projectService } = await import("./project.service");
    const { normalizeDeliveryOptimization } = await import("./delivery-optimization");
    const projectSettings = await projectService.getProjectSettings(deployment.project_ref).catch(() => null);
    const deliveryOptimization = normalizeDeliveryOptimization(projectSettings?.["delivery_optimization"]);
    await gatewayService.configureFrontendRoute({
      projectRef: deployment.project_ref,
      deploymentId: deployment.id,
      hosts: [deployment.domain, ...deployment.custom_domains],
      ...(activeBuildDir || !isSSR
        ? {
            mode: "static",
            root: activeBuildDir || buildDir,
            ...(activeBuildDir && activeReleaseId ? { releaseId: activeReleaseId } : {}),
          }
        : { mode: "proxy", port }),
      cacheStaticAssets: !isSSR && deliveryOptimization.cache_mode !== "disabled",
      cacheMode: deliveryOptimization.cache_mode,
      cacheTtlSeconds: deliveryOptimization.cache_ttl_seconds,
      cacheStaleWhileRevalidateSeconds: deliveryOptimization.stale_while_revalidate_seconds,
      ...(deployment.response_headers && Object.keys(deployment.response_headers).length
        ? { responseHeaders: deployment.response_headers }
        : {}),
      ...(deployment.cache_rules?.length
        ? { cacheRules: deployment.cache_rules.map((rule) => ({ path: rule.path, cacheControl: rule.cache_control })) }
        : {}),
      ...(deployment.https_redirect === false ? { httpsRedirect: false } : {}),
    });
  }

  private async removeGatewayRoute(deployment: FrontendDeployment): Promise<void> {
    const { gatewayService } = await import("./gateway.service");
    await gatewayService.removeFrontendRoute(deployment.project_ref, deployment.id);
  }

  private async commitRedirectMutation(
    previous: FrontendDeployment,
    updated: FrontendDeployment,
  ): Promise<void> {
    await this.commitRouteMutation(previous, updated, "HTTPS redirect");
  }

  private async commitRouteMutation(
    previous: FrontendDeployment,
    updated: FrontendDeployment,
    label: string,
  ): Promise<void> {
    const buildDir = this.joinPath(this.baseDir, updated.project_ref, updated.id, "build");
    const releases = await this.releaseState();
    const activeBuildDir = await releases.activeBuildDir(updated.project_ref, updated.id);
    const activeReleaseId = activeBuildDir
      ? await (releases.activeReleaseId?.(updated.project_ref, updated.id) ?? Promise.resolve(null))
      : null;
    const apply = (deployment: FrontendDeployment) => this.applyGatewayRoute(
      deployment,
      buildDir,
      FRAMEWORK_DEFAULTS[deployment.framework].is_ssr,
      activeBuildDir,
      activeBuildDir ? activeReleaseId : null,
    );
    await apply(updated);
    try {
      await this.writeDeployment(updated);
    } catch (commitError: unknown) {
      try {
        await apply(previous);
      } catch (rollbackError: unknown) {
        throw new AggregateError(
          [commitError, rollbackError],
          `Frontend ${label} commit and gateway rollback both failed`,
        );
      }
      throw commitError;
    }
  }

  private async commitHostMutation(
    previous: FrontendDeployment,
    updated: FrontendDeployment,
  ): Promise<void> {
    await this.assertLegacyMutationAllowed(updated.project_ref, updated.id);
    const buildDir = this.joinPath(this.baseDir, updated.project_ref, updated.id, "build");
    const isSSR = FRAMEWORK_DEFAULTS[previous.framework].is_ssr;
    await this.applyGatewayRoute(updated, buildDir, isSSR, null);
    try {
      await this.writeDeployment(updated);
    } catch (commitError: unknown) {
      try {
        await this.applyGatewayRoute(previous, buildDir, FRAMEWORK_DEFAULTS[previous.framework].is_ssr, null);
      } catch (rollbackError: unknown) {
        throw new AggregateError(
          [commitError, rollbackError],
          "Frontend domain metadata commit and gateway rollback both failed",
        );
      }
      throw commitError;
    }
  }


  // ── Process Management (SSR only) ───────────────────────────────

  /**
   * Start the frontend process and return the port.
   * SvelteKit SSR uses the official adapter-node entrypoint. Other legacy SSR
   * framework profiles keep their existing Bun launch behavior.
   */
  private async startProcess(
    projectRef: string,
    deploymentId: string,
    deployment: FrontendDeployment,
    buildDir: string,
    isSSR: boolean
  ): Promise<number> {
    const port = 30000 + parseInt(deploymentId, 16) % 10000;
    const serviceName = `supacloud-frontend-${projectRef}-${deploymentId}`;
    const runtimeUser = await tenantRuntimeService.ensureTenantRuntimeUser(projectRef);
    const description = assertSystemdValue(`${deployment.name} (${projectRef}/${deploymentId})`, "Description");

    const envFile = this.joinPath(this.baseDir, projectRef, deploymentId, ".env");
    const envContent = Object.entries(deployment.env_vars)
      .map(([key, value]) => `${key}=${value}`)
      .join("\n");
    await Bun.write(envFile, envContent);
    await $`chown ${runtimeUser}:${runtimeUser} ${envFile}`.quiet();
    await $`chmod 600 ${envFile}`.quiet();

    if (!isSSR) {
      throw new Error("Static frontend deployments are served directly by Caddy");
    }

    const systemdUnit = deployment.framework === "sveltekit"
      ? renderSvelteKitSystemdUnit({
          serviceName,
          runtimeUser,
          description,
          buildDir,
          envFile,
          port,
        })
      : `[Unit]
Description=SupaCloud Frontend SSR: ${description}
After=network.target

[Service]
Type=simple
User=${runtimeUser}
Group=${runtimeUser}
WorkingDirectory=${buildDir}
NoNewPrivileges=true
PrivateTmp=true
ProtectHome=true
ProtectSystem=full
LockPersonality=true
RestrictSUIDSGID=true
RestrictRealtime=true
CapabilityBoundingSet=
AmbientCapabilities=
Environment="PORT=${port}"
Environment="NODE_ENV=production"
EnvironmentFile=${envFile}
ExecStart=${config.bunPath} run ${buildDir}/index.js
Restart=always
RestartSec=5
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
`;

    await installManagedSystemdUnit(`${serviceName}.service`, systemdUnit);

    await $`systemctl daemon-reload`.quiet();
    await $`systemctl enable ${serviceName}`.quiet();
    await $`systemctl restart ${serviceName}`.quiet();

    return port;
  }

  private async stopProcess(projectRef: string, deploymentId: string): Promise<void> {
    const serviceName = `supacloud-frontend-${projectRef}-${deploymentId}`;
    
    await $`systemctl stop ${serviceName}`.nothrow().quiet();
    await $`systemctl disable ${serviceName}`.nothrow().quiet();
    await removeManagedSystemdUnit(`${serviceName}.service`);
  }

  private async precompressStaticAssets(root: string): Promise<void> {
    const availableCommands = new Map<string, string | null>();
    const resolveCommand = (command: string): string | null => {
      if (availableCommands.has(command)) return availableCommands.get(command) || null;
      const resolved = Bun.which(command, { PATH: process.env["PATH"] ?? "" });
      availableCommands.set(command, resolved);
      return resolved;
    };

    const compressFile = async (filePath: string) => {
      const fileStat = await stat(filePath);
      if (!fileStat.isFile() || !this.shouldPrecompressStaticFile(filePath, fileStat.size)) return;

      const input = await Bun.file(filePath).bytes();
      await Bun.write(`${filePath}.gz`, gzipSync(input, { level: 9 }));
      await Bun.write(`${filePath}.br`, brotliCompressSync(input, {
        params: {
          [zlibConstants.BROTLI_PARAM_QUALITY]: 11,
        },
      }));

      await Bun.write(`${filePath}.zst`, await Bun.zstdCompress(input, { level: 3 }));
    };

    const optimizeImage = async (filePath: string) => {
      const fileStat = await stat(filePath);
      if (!fileStat.isFile() || !this.shouldOptimizeStaticImage(filePath, fileStat.size)) return;

      const cwebpPath = resolveCommand("cwebp");
      if (cwebpPath) {
        const result = await $`${cwebpPath} -quiet -q 82 ${filePath} -o ${filePath}.webp`.nothrow().quiet();
        if (result.exitCode !== 0) {
          logger.warn("[FrontendService] Failed to generate webp sidecar", { path: filePath, stderr: result.stderr.toString() });
        }
      }

      const avifencPath = resolveCommand("avifenc");
      if (avifencPath) {
        const result = await $`${avifencPath} --quiet --min 28 --max 38 --speed 6 ${filePath} ${filePath}.avif`.nothrow().quiet();
        if (result.exitCode !== 0) {
          logger.warn("[FrontendService] Failed to generate avif sidecar", { path: filePath, stderr: result.stderr.toString() });
        }
      }
    };

    const walk = async (dir: string): Promise<void> => {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = this.joinPath(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(fullPath);
        } else if (entry.isFile()) {
          await optimizeImage(fullPath);
          await compressFile(fullPath);
        }
      }
    };

    try {
      await walk(root);
    } catch (error: unknown) {
      logger.warn("[FrontendService] Failed to precompress static assets", { error });
    }
  }

  // ── Misc ──────────────────────────────────────────────────────────

  async getBuildLog(projectRef: string, deploymentId: string): Promise<string> {
    const deployment = await this.getDeployment(projectRef, deploymentId);
    return deployment
      ? maskFrontendBuildLog(
          deployment.build_log,
          [...Object.values(deployment.env_vars || {}), deployment.git_url || ""],
        )
      : "";
  }

  // ── Delegated to domain service ───────────────────────────────────

  setEnvVars = (...args: Parameters<FrontendDomainService["setEnvVars"]>) => this.domainService.setEnvVars(...args);
  addCustomDomain = (...args: Parameters<FrontendDomainService["addCustomDomain"]>) => this.domainService.addCustomDomain(...args);
  removeCustomDomain = (...args: Parameters<FrontendDomainService["removeCustomDomain"]>) => this.domainService.removeCustomDomain(...args);
  createDeployToken = (...args: Parameters<FrontendDomainService["createDeployToken"]>) => this.domainService.createDeployToken(...args);
  listDeployTokens = (...args: Parameters<FrontendDomainService["listDeployTokens"]>) => this.domainService.listDeployTokens(...args);
  deleteDeployToken = (...args: Parameters<FrontendDomainService["deleteDeployToken"]>) => this.domainService.deleteDeployToken(...args);
  verifyDeployToken = (...args: Parameters<FrontendDomainService["verifyDeployToken"]>) => this.domainService.verifyDeployToken(...args);
  getDeployTokenSecrets = (...args: Parameters<FrontendDomainService["getDeployTokenSecrets"]>) => this.domainService.getDeployTokenSecrets(...args);
  setGitConfig = (...args: Parameters<FrontendDomainService["setGitConfig"]>) => this.domainService.setGitConfig(...args);

  // ── Delegated to record service ───────────────────────────────────

  createDeploymentRecord = (...args: Parameters<FrontendRecordService["createDeploymentRecord"]>) => this.recordService.createDeploymentRecord(...args);
  updateDeploymentRecord = (...args: Parameters<FrontendRecordService["updateDeploymentRecord"]>) => this.recordService.updateDeploymentRecord(...args);
  listDeploymentRecords = (...args: Parameters<FrontendRecordService["listDeploymentRecords"]>) => this.recordService.listDeploymentRecords(...args);
  getDeploymentRecord = (...args: Parameters<FrontendRecordService["getDeploymentRecord"]>) => this.recordService.getDeploymentRecord(...args);
}

export const frontendService = new FrontendService();
