/**
 * Data plane runtime control surface for a project (Phase 2).
 *
 * Implements provisioning, port persistence, systemd lifecycle, atomic Pingap edge
 * cutover, rollback, and schema sync as defined in
 * `docs/adr/2026-11-24-postrust-dataplane-unification.md`.
 *
 * PostgreSQL enforcement boundary:
 *   The data plane process ALWAYS connects as `authenticator_<ref>` (never
 *   `postgres` or any `BYPASSRLS` role) and executes requests inside role-scoped
 *   transactions.
 */

import { $ } from "bun";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { config } from "../config";
import {
  getProjectRoleDb,
  resolveAuthenticatorName,
  resolvePgrstChannel,
  sql as metaSql,
} from "../db";
import { revealProjectSecrets } from "../repositories/project-secret-at-rest";
import { logger } from "../utils/logger";
import {
  parseGraphqlAllowlistConfig,
  type GraphqlAllowedOperation,
} from "../utils/graphql-allowlist";
import {
  effectivePostrustSchemas,
  projectCustomPostrustSchemas,
} from "../utils/postrust-schema-config";
import { normalizeProjectConfig } from "../utils/project-config";
import {
  buildSharedProjectJwtVerificationMaterial,
  resolveProjectJwtVerificationMaterial,
} from "../utils/project-jwt";
import {
  resolveActiveDataPlane,
  resolveDataPlanePort,
  resolvePostrustPort,
  type ActiveDataPlane,
} from "../utils/project-routing";
import { getAuthRuntimeDescriptor } from "./auth-runtime.service";
import { renderDataPlaneSystemdTemplate } from "./dataplane-systemd-template";
import {
  buildPostgresUri,
  renderSystemdEnvLine,
  stringifyJsonConfig,
} from "./tenant-runtime-config";

export type DataPlaneDesiredState = "running" | "stopped";
export type DataPlaneActualState = "running" | "starting" | "stopped" | "error";

export interface DataPlaneRuntimeStatus {
  component: "dataplane";
  desired: DataPlaneDesiredState;
  actual: DataPlaneActualState;
  health: "healthy" | "unhealthy" | "unknown";
  port: number | null;
  unit: string;
  last_error: string | null;
  updated_at: string | null;
  /** Operator flag: whether the data plane may be started at all. */
  enabled: boolean;
  /** Whether env config and port are provisioned. */
  provisioned: boolean;
  /** Which data plane currently serves public `/rest/v1` and `/graphql/v1`. */
  active_data_plane: ActiveDataPlane;
  /** Last persisted env config revision hash, if provisioned. */
  config_revision: string | null;
}

export class DataPlaneUnavailableError extends Error {
  constructor(
    readonly code:
      | "DATA_PLANE_DISABLED"
      | "DATA_PLANE_NOT_PROVISIONED"
      | "DATA_PLANE_UNHEALTHY"
      | "DATA_PLANE_ACTIVE_TRAFFIC",
    message: string,
  ) {
    super(message);
    this.name = "DataPlaneUnavailableError";
  }
}

export function dataPlaneUnit(projectRef: string): string {
  return `supacloud-dataplane@${projectRef}`;
}

export interface ProjectDataPlaneRow {
  status: string | null;
  dataplane_desired: string | null;
  dataplane_actual: string | null;
  dataplane_health: string | null;
  dataplane_port: number | null;
  dataplane_last_error: string | null;
  dataplane_updated_at: Date | string | null;
  config?: unknown;
}

export interface DataPlaneProvisionResult {
  component: "dataplane";
  project_ref: string;
  port: number;
  env_path: string;
  unit: string;
  revision: string;
  schemas: string[];
}

export interface DataPlaneCutoverResult {
  operation_id: string;
  project_ref: string;
  active_data_plane: "dataplane";
  dataplane_port: number;
  postrust_port: number;
  rollback_available: true;
}

export interface DataPlaneRollbackResult {
  operation_id: string;
  project_ref: string;
  active_data_plane: "postrust";
  postrust_port: number;
  dataplane_stopped: boolean;
}

export interface DataPlaneEnvInput {
  projectRef: string;
  port: number;
  databaseUri: string;
  jwtSecret: string;
  jwtJwks?: string | null;
  schemas: readonly string[];
  maxRows?: number;
  dbPoolMax?: number;
  graphqlEnabled?: boolean;
  graphqlAllowlistMode?: "off" | "enforce";
  graphqlAllowedOperations?: readonly GraphqlAllowedOperation[];
}

export interface ProjectProvisionMaterial {
  ref: string;
  dbName: string;
  dbPassword: string;
  jwtSecret: string;
  jwtJwks: string | null;
  customSchemas: string[];
  includePgmqPublic: boolean;
  graphqlAllowlistMode: "off" | "enforce";
  graphqlAllowedOperations: GraphqlAllowedOperation[];
  existingPort: number | null;
  postrustPort: number | null;
  gotruePort: number | null;
  config: Record<string, unknown>;
}

const VALID_PROJECT_REF_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
const RESERVED_PLATFORM_PORTS = new Set([
  4000, 5432, 6543, 9005, 9010, 9011, 9012, 9090, 9108, 9110, 9112, 9114, 9428,
]);
const DATA_PLANE_PORT_RANGE_SIZE = 200;
const SYSTEMD_TEMPLATE_PATH = "/etc/systemd/system/supacloud-dataplane@.service";

export function dataPlaneEnvPath(
  projectRef: string,
  runtimeDir = config.dataPlaneRuntimeDir,
): string {
  if (!VALID_PROJECT_REF_PATTERN.test(projectRef)) {
    throw new Error(`Invalid project reference for data plane env path: ${projectRef}`);
  }
  return path.join(runtimeDir, `${projectRef}.env`);
}

export function allocateDataPlanePort(
  projectRef: string,
  occupiedPorts: Iterable<number>,
  basePort = config.dataPlanePortBase,
  rangeSize = DATA_PLANE_PORT_RANGE_SIZE,
): number {
  const occupied = new Set<number>(RESERVED_PLATFORM_PORTS);
  for (const port of occupiedPorts) {
    if (Number.isInteger(port) && port > 0 && port <= 65_535) {
      occupied.add(port);
    }
  }
  const hash = Bun.hash(projectRef);
  const startOffset = Number(BigInt(hash) % BigInt(rangeSize));
  for (let i = 0; i < rangeSize; i++) {
    const candidate = basePort + ((startOffset + i) % rangeSize);
    if (!occupied.has(candidate)) {
      return candidate;
    }
  }
  throw new Error(`No available data plane port for ${projectRef} in range ${basePort}-${basePort + rangeSize - 1}`);
}

export function renderDataPlaneEnv(input: DataPlaneEnvInput): string {
  const schemas = input.schemas.length > 0 ? [...input.schemas] : ["public", "storage"];
  const reloadChannels = [
    ...new Set([
      resolvePgrstChannel(input.projectRef),
      "pgrst",
      "supacloud_schema_reload",
    ]),
  ];
  const maxRows = input.maxRows ?? 1000;
  const dbPoolMax = input.dbPoolMax ?? config.dataPlaneDbPool;
  const graphqlEnabled = input.graphqlEnabled !== false;
  const allowlistMode = input.graphqlAllowlistMode ?? "off";

  const lines = [
    `# Managed by SupaCloud Management API. Do not edit manually.`,
    renderSystemdEnvLine("DATA_PLANE_PROJECT_REF", input.projectRef),
    renderSystemdEnvLine("DATA_PLANE_HOST", "127.0.0.1"),
    `DATA_PLANE_PORT=${input.port}`,
    renderSystemdEnvLine("DATA_PLANE_DATABASE_URL", input.databaseUri),
    renderSystemdEnvLine("DATA_PLANE_JWT_SECRET", input.jwtSecret),
    ...(input.jwtJwks ? [renderSystemdEnvLine("DATA_PLANE_JWT_JWKS", input.jwtJwks)] : []),
    renderSystemdEnvLine("DATA_PLANE_SCHEMAS", schemas.join(",")),
    `DATA_PLANE_MAX_ROWS=${maxRows}`,
    `DATA_PLANE_DB_POOL=${dbPoolMax}`,
    renderSystemdEnvLine("DATA_PLANE_SCHEMA_RELOAD_CHANNELS", reloadChannels.join(",")),
    `DATA_PLANE_GRAPHQL_ENABLED=${graphqlEnabled ? "true" : "false"}`,
    renderSystemdEnvLine("DATA_PLANE_GRAPHQL_ALLOWLIST_MODE", allowlistMode),
    ...(input.graphqlAllowedOperations && input.graphqlAllowedOperations.length > 0
      ? [renderSystemdEnvLine("DATA_PLANE_GRAPHQL_ALLOWED_OPERATIONS", JSON.stringify(input.graphqlAllowedOperations))]
      : []),
  ];
  return `${lines.join("\n")}\n`;
}

export function dataPlaneConfigRevision(projectRef: string, envContent: string): string {
  return createHash("sha256").update(`${projectRef}\n${envContent}`).digest("hex");
}

async function defaultReadRow(projectRef: string): Promise<ProjectDataPlaneRow | null> {
  const [row] = await metaSql`
    SELECT status,
           dataplane_desired,
           dataplane_actual,
           dataplane_health,
           dataplane_port,
           dataplane_last_error,
           dataplane_updated_at,
           config
    FROM projects
    WHERE ref = ${projectRef} AND deleted_at IS NULL
    LIMIT 1
  `;
  return (row as ProjectDataPlaneRow | undefined) ?? null;
}

async function defaultListOccupiedPorts(excludeRef: string): Promise<number[]> {
  const rows = await metaSql`
    SELECT ref, dataplane_port, postrust_port, config
    FROM projects
    WHERE deleted_at IS NULL
  `;
  const ports: number[] = [];
  for (const row of rows) {
    const cfg = normalizeProjectConfig(row.config);
    for (const candidate of [
      row.postrust_port,
      cfg["postrust_port"],
      cfg["postgrest_port"],
      cfg["gotrue_port"],
    ]) {
      const n = Number(candidate);
      if (Number.isInteger(n) && n > 0 && n <= 65_535) ports.push(n);
    }
    if (row.ref !== excludeRef) {
      for (const candidate of [row.dataplane_port, cfg["dataplane_port"]]) {
        const n = Number(candidate);
        if (Number.isInteger(n) && n > 0 && n <= 65_535) ports.push(n);
      }
    }
  }
  return ports;
}

async function defaultLoadProjectProvisionMaterial(projectRef: string): Promise<ProjectProvisionMaterial | null> {
  const [stored] = await metaSql`
    SELECT ref, db_name, db_password, db_password_encrypted,
           jwt_secret, jwt_secret_encrypted, dataplane_port, postrust_port, config
    FROM projects
    WHERE ref = ${projectRef} AND deleted_at IS NULL
    LIMIT 1
  `;
  if (!stored) return null;
  const project = revealProjectSecrets(stored);
  if (!project.db_password || !project.jwt_secret || typeof project.db_name !== "string" || !project.db_name.trim()) {
    throw new Error(`Project ${projectRef} is missing authoritative database or JWT credentials`);
  }

  const projectConfig = normalizeProjectConfig(project.config);
  const customSchemas = projectCustomPostrustSchemas(projectConfig);
  const authRuntime = getAuthRuntimeDescriptor(projectRef);
  let jwtMaterial = resolveProjectJwtVerificationMaterial(projectConfig, String(project.jwt_secret));
  if (authRuntime.mode === "shared") {
    const [owner] = await metaSql`
      SELECT config
      FROM projects
      WHERE ref = ${authRuntime.authority_project_ref}
        AND deleted_at IS NULL
        AND lower(status) = 'active'
      LIMIT 1
    `;
    if (!owner) {
      throw new Error(`Cannot find active SupAuth owner project ${authRuntime.authority_project_ref}`);
    }
    jwtMaterial = buildSharedProjectJwtVerificationMaterial({
      projectJwtSecret: String(project.jwt_secret),
      projectConfig: project.config,
      ownerConfig: owner.config,
    });
  }
  const jwtJwks = stringifyJsonConfig(jwtMaterial.jwtJwks);

  let includePgmqPublic = false;
  try {
    const roleDb = getProjectRoleDb(project.db_name, resolveAuthenticatorName(projectRef), project.db_password);
    const rows = await roleDb`
      SELECT 1 AS present FROM pg_namespace WHERE nspname = 'pgmq_public' LIMIT 1
    `;
    includePgmqPublic = rows.length > 0;
  } catch (error: unknown) {
    logger.warn(`[dataplane] Unable to probe pgmq_public schema for ${projectRef}; continuing with base schemas`, {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  const parsedAllowlist = projectConfig["graphql_allowlist"]
    ? parseGraphqlAllowlistConfig(projectConfig["graphql_allowlist"])
    : null;

  const existingPort = resolveDataPlanePort(projectConfig)
    ?? (typeof project.dataplane_port === "number" ? project.dataplane_port : null);
  const postrustPort = resolvePostrustPort(projectConfig)
    ?? (typeof project.postrust_port === "number" ? project.postrust_port : null);
  const gotruePortRaw = Number(projectConfig["gotrue_port"]);
  const gotruePort = Number.isInteger(gotruePortRaw) && gotruePortRaw > 0 ? gotruePortRaw : null;

  return {
    ref: projectRef,
    dbName: project.db_name,
    dbPassword: project.db_password,
    jwtSecret: project.jwt_secret,
    jwtJwks,
    customSchemas,
    includePgmqPublic,
    graphqlAllowlistMode: parsedAllowlist?.mode ?? "off",
    graphqlAllowedOperations: parsedAllowlist?.operations ?? [],
    existingPort,
    postrustPort,
    gotruePort,
    config: projectConfig,
  };
}

async function defaultHasEnvFile(projectRef: string): Promise<boolean> {
  try {
    return await Bun.file(dataPlaneEnvPath(projectRef)).exists();
  } catch {
    return false;
  }
}

async function defaultWriteEnvFile(projectRef: string, content: string): Promise<string> {
  const target = dataPlaneEnvPath(projectRef);
  const dir = path.dirname(target);
  await fs.mkdir(dir, { recursive: true, mode: 0o755 });
  const tmpPath = `${target}.tmp-${process.pid}-${Date.now()}`;
  await fs.writeFile(tmpPath, content, { mode: 0o600 });
  await fs.chmod(tmpPath, 0o600);
  await fs.rename(tmpPath, target);
  return target;
}

async function defaultInstallSystemdTemplate(): Promise<void> {
  const rendered = renderDataPlaneSystemdTemplate({
    runtimeDir: config.dataPlaneRuntimeDir,
    bunBinary: config.dataPlaneBunBin,
    entrypoint: config.dataPlaneEntrypoint,
    memoryMax: config.dataPlaneMemoryMax,
    cpuWeight: config.dataPlaneCpuWeight,
  });
  let current = "";
  try {
    current = await Bun.file(SYSTEMD_TEMPLATE_PATH).text();
  } catch {
    current = "";
  }
  if (current.trim() === rendered.trim()) return;
  const dir = path.dirname(SYSTEMD_TEMPLATE_PATH);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = `${SYSTEMD_TEMPLATE_PATH}.tmp-${process.pid}-${Date.now()}`;
  await fs.writeFile(tmpPath, `${rendered}\n`, { mode: 0o644 });
  await fs.rename(tmpPath, SYSTEMD_TEMPLATE_PATH);
  await $`systemctl daemon-reload`.nothrow().quiet();
}

async function defaultPersistProvisionState(
  projectRef: string,
  port: number,
  revision: string,
): Promise<void> {
  const patch = JSON.stringify({
    dataplane_port: port,
    dataplane_config_revision: revision,
  });
  await metaSql`
    UPDATE projects
    SET dataplane_port = ${port},
        config = COALESCE(config, '{}'::jsonb) || ${patch}::jsonb,
        dataplane_updated_at = NOW()
    WHERE ref = ${projectRef} AND deleted_at IS NULL
  `;
}

async function defaultPersistActiveDataPlane(
  projectRef: string,
  active: ActiveDataPlane,
  metadata: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const patch = JSON.stringify({
    active_data_plane: active,
    ...metadata,
  });
  const [updated] = active === "postrust"
    ? await metaSql`
        UPDATE projects
        SET config = COALESCE(config, '{}'::jsonb) || ${patch}::jsonb,
            postrust_desired = 'running',
            dataplane_updated_at = NOW()
        WHERE ref = ${projectRef} AND deleted_at IS NULL
        RETURNING config
      `
    : await metaSql`
        UPDATE projects
        SET config = COALESCE(config, '{}'::jsonb) || ${patch}::jsonb,
            dataplane_updated_at = NOW()
        WHERE ref = ${projectRef} AND deleted_at IS NULL
        RETURNING config
      `;
  return normalizeProjectConfig(updated?.config);
}

async function defaultRunSystemctl(args: readonly string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const result = await $`systemctl ${args}`.nothrow().quiet();
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

async function defaultSetupGatewayUpstream(
  projectRef: string,
  _pgrstPort: number,
  _gotruePort: number,
  _projectConfig: Record<string, unknown>,
): Promise<{ success: boolean; error?: string }> {
  const { rustOpsdService } = await import("./rust-opsd.service");
  const res = await rustOpsdService.reconcileGateway({ projectRef });
  return res.ok ? { success: true } : { success: false, error: res.error || "Edge gateway reconcile failed" };
}

/** Desired state defaults to `stopped`: nothing is live until provisioned and started. */
export function dataPlaneDesiredState(row: ProjectDataPlaneRow | null): DataPlaneDesiredState {
  if (row?.dataplane_desired === "running") return "running";
  return "stopped";
}

/**
 * Compose a runtime status from a persisted row and one observation.
 *
 * Pure on purpose: the persisted-vs-observed merge is the part that must not
 * drift, and it is testable without systemd or a database.
 */
export function composeDataPlaneRuntimeStatus(
  projectRef: string,
  row: ProjectDataPlaneRow | null,
  observed: {
    actual: DataPlaneActualState;
    health: DataPlaneRuntimeStatus["health"];
    enabled: boolean;
    provisioned?: boolean;
  },
): DataPlaneRuntimeStatus {
  const lastError = localObservationError(row, observed.actual, observed.health);
  const cfg = normalizeProjectConfig(row?.config);
  const port = row?.dataplane_port ?? resolveDataPlanePort(cfg) ?? null;
  const revision = typeof cfg["dataplane_config_revision"] === "string"
    ? cfg["dataplane_config_revision"]
    : null;
  const provisioned = observed.provisioned ?? (port !== null);
  return {
    component: "dataplane",
    desired: dataPlaneDesiredState(row),
    actual: observed.actual,
    health: observed.health,
    port,
    unit: dataPlaneUnit(projectRef),
    last_error: lastError,
    updated_at: row?.dataplane_updated_at ? new Date(row.dataplane_updated_at).toISOString() : null,
    enabled: observed.enabled,
    provisioned,
    active_data_plane: resolveActiveDataPlane(cfg),
    config_revision: revision,
  };
}

/**
 * Map a `systemctl is-active` token onto a runtime state.
 *
 * `failed` must not collapse into `stopped`: a unit that crashed on startup is
 * an error an operator has to see, not a clean shutdown.
 */
export function mapSystemdUnitState(state: string): DataPlaneActualState {
  switch (state.trim()) {
    case "active":
      return "running";
    case "activating":
    case "reloading":
      return "starting";
    case "failed":
      return "error";
    default:
      return "stopped";
  }
}

async function defaultObserveUnit(unit: string): Promise<DataPlaneActualState> {
  const result = await dataPlaneRuntimeInternals.runSystemctl(["is-active", unit]);
  return mapSystemdUnitState(result.stdout);
}

async function defaultProbeHealth(port: number | null): Promise<"healthy" | "unhealthy" | "unknown"> {
  if (port === null) return "unknown";
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(1_500),
    });
    if (!response.ok) return "unhealthy";
    const body = await response.json() as { status?: unknown };
    return body.status === "healthy" ? "healthy" : "unhealthy";
  } catch {
    return "unhealthy";
  }
}

async function defaultPersistObservation(
  projectRef: string,
  observation: {
    actual: DataPlaneActualState;
    health: DataPlaneRuntimeStatus["health"];
    last_error: string | null;
  },
): Promise<void> {
  await metaSql`
    UPDATE projects
    SET dataplane_actual = ${observation.actual},
        dataplane_health = ${observation.health},
        dataplane_last_error = ${observation.last_error},
        dataplane_updated_at = NOW()
    WHERE ref = ${projectRef} AND deleted_at IS NULL
  `;
}

async function defaultSetDesiredState(
  projectRef: string,
  desired: DataPlaneDesiredState,
  clearError = false,
): Promise<void> {
  if (clearError) {
    await metaSql`
      UPDATE projects
      SET dataplane_desired = ${desired},
          dataplane_last_error = NULL,
          dataplane_updated_at = NOW()
      WHERE ref = ${projectRef} AND deleted_at IS NULL
    `;
    return;
  }
  await metaSql`
    UPDATE projects
    SET dataplane_desired = ${desired},
        dataplane_updated_at = NOW()
    WHERE ref = ${projectRef} AND deleted_at IS NULL
  `;
}

export const dataPlaneRuntimeInternals = {
  readRow: defaultReadRow,
  listOccupiedPorts: defaultListOccupiedPorts,
  loadProjectProvisionMaterial: defaultLoadProjectProvisionMaterial,
  hasEnvFile: defaultHasEnvFile,
  writeEnvFile: defaultWriteEnvFile,
  installSystemdTemplate: defaultInstallSystemdTemplate,
  persistProvisionState: defaultPersistProvisionState,
  persistActiveDataPlane: defaultPersistActiveDataPlane,
  persistObservation: defaultPersistObservation,
  setDesiredState: defaultSetDesiredState,
  runSystemctl: defaultRunSystemctl,
  observeUnit: defaultObserveUnit,
  probeHealth: defaultProbeHealth,
  setupGatewayUpstream: defaultSetupGatewayUpstream,
  healthPollAttempts: 15,
  healthPollIntervalMs: 250,
};

async function waitForDataPlaneHealth(
  projectRef: string,
  port: number,
): Promise<{ actual: DataPlaneActualState; health: DataPlaneRuntimeStatus["health"] }> {
  const unit = dataPlaneUnit(projectRef);
  const attempts = Math.max(1, dataPlaneRuntimeInternals.healthPollAttempts);
  const intervalMs = Math.max(0, dataPlaneRuntimeInternals.healthPollIntervalMs);
  let actual: DataPlaneActualState = await dataPlaneRuntimeInternals.observeUnit(unit);
  let health: DataPlaneRuntimeStatus["health"] = await dataPlaneRuntimeInternals.probeHealth(port);
  for (let i = 1; i < attempts && !(actual === "running" && health === "healthy"); i++) {
    if (intervalMs > 0) await Bun.sleep(intervalMs);
    actual = await dataPlaneRuntimeInternals.observeUnit(unit);
    health = await dataPlaneRuntimeInternals.probeHealth(port);
  }
  return { actual, health };
}

export const dataPlaneRuntimeService = {
  unit: dataPlaneUnit,

  get enabled(): boolean {
    return config.dataPlaneEnabled;
  },

  /** Read observed state, optionally writing it back for reconcile consumers. */
  async status(projectRef: string, opts: { persistObservation?: boolean } = {}): Promise<DataPlaneRuntimeStatus> {
    const row = await dataPlaneRuntimeInternals.readRow(projectRef);
    if (!row) throw new Error(`Project ${projectRef} not found`);

    const cfg = normalizeProjectConfig(row.config);
    const port = row.dataplane_port ?? resolveDataPlanePort(cfg) ?? null;
    const actual = await dataPlaneRuntimeInternals.observeUnit(dataPlaneUnit(projectRef));
    const health = await dataPlaneRuntimeInternals.probeHealth(port);
    const provisioned = port !== null && await dataPlaneRuntimeInternals.hasEnvFile(projectRef);
    const status = composeDataPlaneRuntimeStatus(projectRef, row, {
      actual,
      health,
      enabled: config.dataPlaneEnabled,
      provisioned,
    });

    if (opts.persistObservation !== false) {
      await dataPlaneRuntimeInternals.persistObservation(projectRef, {
        actual,
        health,
        last_error: status.last_error,
      });
    }

    return status;
  },

  /**
   * Generate per-project env configuration (`authenticator_<ref>` DB role),
   * allocate & persist `dataplane_port`, and ensure the systemd template exists.
   */
  async provision(projectRef: string): Promise<DataPlaneProvisionResult> {
    if (!config.dataPlaneEnabled) {
      throw new DataPlaneUnavailableError(
        "DATA_PLANE_DISABLED",
        "Data plane is disabled (DATA_PLANE_ENABLED=false); Postrust remains the project REST data plane",
      );
    }

    const material = await dataPlaneRuntimeInternals.loadProjectProvisionMaterial(projectRef);
    if (!material) {
      throw new Error(`Project ${projectRef} not found`);
    }

    const occupied = await dataPlaneRuntimeInternals.listOccupiedPorts(projectRef);
    const occupiedSet = new Set(occupied);
    const port = material.existingPort && !occupiedSet.has(material.existingPort)
      ? material.existingPort
      : allocateDataPlanePort(projectRef, occupied);

    const schemas = effectivePostrustSchemas(material.customSchemas, material.includePgmqPublic);
    const databaseUri = buildPostgresUri({
      protocol: "postgres",
      user: resolveAuthenticatorName(projectRef),
      password: material.dbPassword,
      host: config.pgHost,
      port: String(config.pgPort),
      database: material.dbName,
    });

    const envContent = renderDataPlaneEnv({
      projectRef,
      port,
      databaseUri,
      jwtSecret: material.jwtSecret,
      jwtJwks: material.jwtJwks,
      schemas,
      maxRows: 1000,
      dbPoolMax: config.dataPlaneDbPool,
      graphqlEnabled: true,
      graphqlAllowlistMode: material.graphqlAllowlistMode,
      graphqlAllowedOperations: material.graphqlAllowedOperations,
    });
    const revision = dataPlaneConfigRevision(projectRef, envContent);

    const envPath = await dataPlaneRuntimeInternals.writeEnvFile(projectRef, envContent);
    await dataPlaneRuntimeInternals.installSystemdTemplate();
    await dataPlaneRuntimeInternals.persistProvisionState(projectRef, port, revision);

    return {
      component: "dataplane",
      project_ref: projectRef,
      port,
      env_path: envPath,
      unit: dataPlaneUnit(projectRef),
      revision,
      schemas,
    };
  },

  /** Start a previously provisioned data plane unit and verify `/health`. */
  async start(projectRef: string): Promise<DataPlaneRuntimeStatus> {
    if (!config.dataPlaneEnabled) {
      throw new DataPlaneUnavailableError(
        "DATA_PLANE_DISABLED",
        "Data plane is disabled (DATA_PLANE_ENABLED=false); Postrust remains the project REST data plane",
      );
    }

    const hasEnv = await dataPlaneRuntimeInternals.hasEnvFile(projectRef);
    if (!hasEnv) {
      throw new DataPlaneUnavailableError(
        "DATA_PLANE_NOT_PROVISIONED",
        "Data plane start is not provisioned yet: configuration generation and port persistence must run before starting",
      );
    }

    const row = await dataPlaneRuntimeInternals.readRow(projectRef);
    const cfg = normalizeProjectConfig(row?.config);
    const port = row?.dataplane_port ?? resolveDataPlanePort(cfg) ?? null;
    if (!row || port === null) {
      throw new DataPlaneUnavailableError(
        "DATA_PLANE_NOT_PROVISIONED",
        "Data plane start is not provisioned yet: configuration generation and port persistence must run before starting",
      );
    }

    const unit = dataPlaneUnit(projectRef);
    await dataPlaneRuntimeInternals.setDesiredState(projectRef, "running", true);
    await dataPlaneRuntimeInternals.runSystemctl(["reset-failed", unit]);
    await dataPlaneRuntimeInternals.runSystemctl(["enable", unit]);
    const startResult = await dataPlaneRuntimeInternals.runSystemctl(["start", unit]);

    const { actual, health } = await waitForDataPlaneHealth(projectRef, port);
    const lastError = startResult.exitCode !== 0 && actual !== "running"
      ? (startResult.stderr.trim() || `systemctl start ${unit} exited with ${startResult.exitCode}`)
      : actual === "running" && health !== "healthy"
        ? "Data plane unit is active but /health did not report healthy"
        : null;
    await dataPlaneRuntimeInternals.persistObservation(projectRef, {
      actual,
      health,
      last_error: lastError,
    });

    if (actual !== "running" || health !== "healthy") {
      throw new DataPlaneUnavailableError(
        "DATA_PLANE_UNHEALTHY",
        lastError || `Data plane ${unit} did not become healthy`,
      );
    }

    return this.status(projectRef, { persistObservation: false });
  },

  /** Re-render env configuration (keeping the port) and restart the unit. */
  async restart(projectRef: string): Promise<DataPlaneRuntimeStatus> {
    if (!config.dataPlaneEnabled) {
      throw new DataPlaneUnavailableError(
        "DATA_PLANE_DISABLED",
        "Data plane is disabled (DATA_PLANE_ENABLED=false); Postrust remains the project REST data plane",
      );
    }

    const hasEnv = await dataPlaneRuntimeInternals.hasEnvFile(projectRef);
    if (!hasEnv) {
      throw new DataPlaneUnavailableError(
        "DATA_PLANE_NOT_PROVISIONED",
        "Data plane restart is not provisioned yet: configuration generation and port persistence must run before restarting",
      );
    }

    const row = await dataPlaneRuntimeInternals.readRow(projectRef);
    const cfg = normalizeProjectConfig(row?.config);
    const existingPort = row?.dataplane_port ?? resolveDataPlanePort(cfg) ?? null;
    if (!row || existingPort === null) {
      throw new DataPlaneUnavailableError(
        "DATA_PLANE_NOT_PROVISIONED",
        "Data plane restart is not provisioned yet: configuration generation and port persistence must run before restarting",
      );
    }

    const provisioned = await this.provision(projectRef);
    const unit = dataPlaneUnit(projectRef);
    await dataPlaneRuntimeInternals.setDesiredState(projectRef, "running", true);
    const restartResult = await dataPlaneRuntimeInternals.runSystemctl(["restart", unit]);

    const { actual, health } = await waitForDataPlaneHealth(projectRef, provisioned.port);
    const lastError = restartResult.exitCode !== 0 && actual !== "running"
      ? (restartResult.stderr.trim() || `systemctl restart ${unit} exited with ${restartResult.exitCode}`)
      : actual === "running" && health !== "healthy"
        ? "Data plane unit is active but /health did not report healthy"
        : null;
    await dataPlaneRuntimeInternals.persistObservation(projectRef, {
      actual,
      health,
      last_error: lastError,
    });

    if (actual !== "running" || health !== "healthy") {
      throw new DataPlaneUnavailableError(
        "DATA_PLANE_UNHEALTHY",
        lastError || `Data plane ${unit} did not become healthy after restart`,
      );
    }

    return this.status(projectRef, { persistObservation: false });
  },

  /**
   * Stop a data plane unit and record the desired state.
   * Refuses to stop while live public traffic is still routed to `dataplane`
   * unless `force: true` is supplied.
   */
  async stop(projectRef: string, opts: { force?: boolean } = {}): Promise<DataPlaneRuntimeStatus> {
    const row = await dataPlaneRuntimeInternals.readRow(projectRef);
    if (!opts.force && row && resolveActiveDataPlane(row.config) === "dataplane") {
      throw new DataPlaneUnavailableError(
        "DATA_PLANE_ACTIVE_TRAFFIC",
        "Cannot stop data plane while live traffic is routed to it; run rollback first",
      );
    }

    const unit = dataPlaneUnit(projectRef);
    await dataPlaneRuntimeInternals.setDesiredState(projectRef, "stopped");
    const stopResult = await dataPlaneRuntimeInternals.runSystemctl(["stop", unit]);
    await dataPlaneRuntimeInternals.runSystemctl(["disable", unit]);
    const status = await this.status(projectRef);
    if (stopResult.exitCode !== 0 && status.actual === "running") {
      throw new Error(`Data plane unit ${unit} did not stop`);
    }
    return status;
  },

  /**
   * Atomically switch Pingap edge `/rest/v1*` and `/graphql/v1*` upstreams from
   * Postrust to the verified running `supacloud-dataplane@<ref>` unit.
   * Postrust remains untouched so rollback is instant.
   */
  async cutover(projectRef: string): Promise<DataPlaneCutoverResult> {
    if (!config.dataPlaneEnabled) {
      throw new DataPlaneUnavailableError(
        "DATA_PLANE_DISABLED",
        "Data plane is disabled (DATA_PLANE_ENABLED=false); Postrust remains the project REST data plane",
      );
    }

    const hasEnv = await dataPlaneRuntimeInternals.hasEnvFile(projectRef);
    if (!hasEnv) {
      throw new DataPlaneUnavailableError(
        "DATA_PLANE_NOT_PROVISIONED",
        "Data plane cutover requires provisioning configuration generation and port persistence first",
      );
    }

    const row = await dataPlaneRuntimeInternals.readRow(projectRef);
    if (!row) throw new Error(`Project ${projectRef} not found`);

    const cfg = normalizeProjectConfig(row.config);
    const dataplanePort = row.dataplane_port ?? resolveDataPlanePort(cfg) ?? null;
    if (dataplanePort === null) {
      throw new DataPlaneUnavailableError(
        "DATA_PLANE_NOT_PROVISIONED",
        "Data plane cutover requires provisioning configuration generation and port persistence first",
      );
    }

    const actual = await dataPlaneRuntimeInternals.observeUnit(dataPlaneUnit(projectRef));
    const health = await dataPlaneRuntimeInternals.probeHealth(dataplanePort);
    if (actual !== "running" || health !== "healthy") {
      throw new DataPlaneUnavailableError(
        "DATA_PLANE_UNHEALTHY",
        `Data plane must be running and healthy before cutover (actual=${actual}, health=${health})`,
      );
    }

    const pgrstPort = resolvePostrustPort(cfg);
    const gotruePortRaw = Number(cfg["gotrue_port"]);
    if (!pgrstPort || !Number.isInteger(gotruePortRaw) || gotruePortRaw <= 0) {
      throw new Error(`Project ${projectRef} is missing authoritative Postrust/GoTrue ports for gateway cutover`);
    }

    const operationId = crypto.randomUUID();
    const cutoverAt = new Date().toISOString();
    const updatedConfig = await dataPlaneRuntimeInternals.persistActiveDataPlane(projectRef, "dataplane", {
      dataplane_port: dataplanePort,
      dataplane_cutover_at: cutoverAt,
      dataplane_operation_id: operationId,
    });

    const gatewayResult = await dataPlaneRuntimeInternals.setupGatewayUpstream(
      projectRef,
      pgrstPort,
      gotruePortRaw,
      updatedConfig,
    );
    if (!gatewayResult.success) {
      await dataPlaneRuntimeInternals.persistActiveDataPlane(projectRef, "postrust", {
        dataplane_cutover_reverted_at: new Date().toISOString(),
      });
      throw new Error(
        `Gateway cutover to data plane failed; reverted active_data_plane to postrust: ${gatewayResult.error || "unknown gateway error"}`,
      );
    }

    return {
      operation_id: operationId,
      project_ref: projectRef,
      active_data_plane: "dataplane",
      dataplane_port: dataplanePort,
      postrust_port: pgrstPort,
      rollback_available: true,
    };
  },

  /**
   * Atomically restore Pingap edge `/rest/v1*` and `/graphql/v1*` back to Postrust.
   * Optionally stops the data plane unit after traffic has moved back.
   */
  async rollback(
    projectRef: string,
    opts: { stopDataPlane?: boolean } = {},
  ): Promise<DataPlaneRollbackResult> {
    const row = await dataPlaneRuntimeInternals.readRow(projectRef);
    if (!row) throw new Error(`Project ${projectRef} not found`);

    const cfg = normalizeProjectConfig(row.config);
    const pgrstPort = resolvePostrustPort(cfg);
    const gotruePortRaw = Number(cfg["gotrue_port"]);
    if (!pgrstPort || !Number.isInteger(gotruePortRaw) || gotruePortRaw <= 0) {
      throw new Error(`Project ${projectRef} is missing authoritative Postrust/GoTrue ports for rollback`);
    }

    const operationId = crypto.randomUUID();
    const updatedConfig = await dataPlaneRuntimeInternals.persistActiveDataPlane(projectRef, "postrust", {
      dataplane_rolled_back_at: new Date().toISOString(),
      dataplane_operation_id: operationId,
    });

    const gatewayResult = await dataPlaneRuntimeInternals.setupGatewayUpstream(
      projectRef,
      pgrstPort,
      gotruePortRaw,
      updatedConfig,
    );
    if (!gatewayResult.success) {
      throw new Error(`Gateway rollback to Postrust failed: ${gatewayResult.error || "unknown gateway error"}`);
    }

    let dataplaneStopped = false;
    if (opts.stopDataPlane === true) {
      await this.stop(projectRef, { force: true });
      dataplaneStopped = true;
    }

    return {
      operation_id: operationId,
      project_ref: projectRef,
      active_data_plane: "postrust",
      postrust_port: pgrstPort,
      dataplane_stopped: dataplaneStopped,
    };
  },

  /**
   * Re-render data plane env if already provisioned (e.g. after exposed_schemas changes)
   * and restart the unit when desired state is `running`.
   */
  async syncConfigIfProvisioned(projectRef: string): Promise<{ synced: boolean; restarted: boolean }> {
    if (!config.dataPlaneEnabled) return { synced: false, restarted: false };
    const row = await dataPlaneRuntimeInternals.readRow(projectRef);
    if (!row) return { synced: false, restarted: false };
    const cfg = normalizeProjectConfig(row.config);
    const port = row.dataplane_port ?? resolveDataPlanePort(cfg) ?? null;
    if (port === null) return { synced: false, restarted: false };

    await this.provision(projectRef);
    if (dataPlaneDesiredState(row) === "running") {
      await this.restart(projectRef);
      return { synced: true, restarted: true };
    }
    return { synced: true, restarted: false };
  },
};

function localObservationError(
  row: ProjectDataPlaneRow | null,
  actual: DataPlaneActualState,
  health: DataPlaneRuntimeStatus["health"],
): string | null {
  if (row && typeof row.dataplane_last_error === "string" && row.dataplane_last_error.length > 0) {
    return row.dataplane_last_error;
  }
  if (actual === "running" && health === "unhealthy") {
    return "Data plane unit is active but /health did not report healthy";
  }
  return null;
}
