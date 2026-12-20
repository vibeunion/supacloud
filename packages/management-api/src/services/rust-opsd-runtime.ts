import { existsSync } from "node:fs";
import { join as joinPath } from "node:path";
import { config } from "../config";
import { sql as metaSql, resolveAuthenticatorName } from "../db";
import { parseGraphqlAllowlistConfig } from "../utils/graphql-allowlist";
import type { OAuthProvider, OAuthProviderConfig } from "../types/oauth";
import { OAUTH_ENV_MAPPINGS } from "../types/oauth";
import { tenantOAuthService } from "./tenant-oauth.service";
import {
  resolveActiveDataPlane,
  resolveDataPlanePort,
  resolvePostrustPort,
  resolveProjectApiUrl,
  resolveProjectAuthUrl,
  resolveProjectStudioUrl,
  type ActiveDataPlane,
} from "../utils/project-routing";
import {
  normalizeOAuthServerConfig,
  normalizeProjectConfig,
  resolveProjectExternalAuthEndpointConfig,
} from "../utils/project-config";
import { projectCustomPostrustSchemas } from "../utils/postrust-schema-config";
import {
  buildSharedProjectJwtVerificationMaterial,
  normalizeProjectJwtKeys,
  resolveProjectJwtVerificationMaterial,
  type ThirdPartyJwtPolicy,
} from "../utils/project-jwt";
import { ALTER_TENANT_SQL } from "./tenant-runtime-migration";
import {
  buildPostgresUri,
  quoteTomlBasicString,
  renderGoTrueAuthEnv,
  renderGoTruePasskeyEnv,
  renderGoTrueProviderLinkingEnv,
  renderGoTrueSamlEnv,
  renderGoTrueSessionPolicyEnv,
  renderPostrustDbSchemas,
  renderSystemdEnvLine,
  renderTenantInternalRuntimeEnv,
  stringifyJsonConfig,
} from "./tenant-runtime-config";
import { decryptSecretIfNeeded } from "../utils/secret-crypto";
import { revealProjectSecrets } from "../repositories/project-secret-at-rest";
import { projectRepository } from "../repositories/project.repository";
import { resolveAlignedAnonKey, resolveStoredAnonKey } from "../utils/anon-key";
import {
  getAuthRuntimeDescriptor,
  isSharedAuthRuntime,
  type AuthRuntimeMode,
} from "./auth-runtime.service";
import { authConfigChangesPostrustVerifier } from "./auth-runtime-impact";
import { runtimeCacheService } from "./runtime-cache.service";
import { projectControlSecretsService } from "./project-control-secrets.service";
export type PostrustAttestationState =
  | "loaded"
  | "stale"
  | "drifted"
  | "unverified_legacy"
  | "stopped"
  | "unreachable";

export type PostrustDriftReason =
  | "config_revision_mismatch"
  | "unit_template_mismatch"
  | "launcher_mismatch"
  | "binary_mismatch"
  | "systemd_daemon_reload_required"
  | "legacy_unattested_process";

export interface PostrustDesiredRuntimeSpec {
  specRevision: string;
  unitTemplateSha256: string;
  launcherSha256: string;
  binarySha256: string;
}

export interface PostrustAttestation {
  desiredRevision: string | null;
  loadedRevision: string | null;
  attestationState: PostrustAttestationState;
  matchesDesired: boolean | null;
  actual: "running" | "stopped" | "starting" | "error";
  health: "healthy" | "unhealthy" | "unknown";
  loadedAt: string | null;
  desiredSpecRevision?: string;
  loadedSpecRevision?: string;
  loadedConfigRevision?: string;
  driftReasons?: PostrustDriftReason[];
}

function parseOpsdPostrustAttestation(raw: unknown): PostrustAttestation {
  const rec = recordValue(raw);
  const rawState = rec["attestationState"];
  const attestationState: PostrustAttestationState =
    rawState === "loaded"
    || rawState === "stale"
    || rawState === "drifted"
    || rawState === "unverified_legacy"
    || rawState === "stopped"
      ? rawState
      : "unreachable";
  const rawActual = rec["actual"];
  const actual: PostrustAttestation["actual"] =
    rawActual === "running" || rawActual === "stopped" || rawActual === "starting"
      ? rawActual
      : "error";
  const rawHealth = rec["health"];
  const health: PostrustAttestation["health"] =
    rawHealth === "healthy" || rawHealth === "unhealthy" ? rawHealth : "unknown";
  const driftReasons: PostrustDriftReason[] = [];
  if (Array.isArray(rec["driftReasons"])) {
    for (const item of rec["driftReasons"]) {
      if (
        item === "config_revision_mismatch"
        || item === "unit_template_mismatch"
        || item === "launcher_mismatch"
        || item === "binary_mismatch"
        || item === "systemd_daemon_reload_required"
        || item === "legacy_unattested_process"
      ) {
        driftReasons.push(item);
      }
    }
  }
  return {
    desiredRevision: typeof rec["desiredRevision"] === "string" ? rec["desiredRevision"] : null,
    loadedRevision: typeof rec["loadedRevision"] === "string" ? rec["loadedRevision"] : null,
    attestationState,
    matchesDesired: typeof rec["matchesDesired"] === "boolean" ? rec["matchesDesired"] : null,
    actual,
    health,
    loadedAt: typeof rec["loadedAt"] === "string" ? rec["loadedAt"] : null,
    ...(typeof rec["desiredSpecRevision"] === "string"
      ? { desiredSpecRevision: rec["desiredSpecRevision"] }
      : {}),
    ...(typeof rec["loadedSpecRevision"] === "string"
      ? { loadedSpecRevision: rec["loadedSpecRevision"] }
      : {}),
    ...(typeof rec["loadedConfigRevision"] === "string"
      ? { loadedConfigRevision: rec["loadedConfigRevision"] }
      : {}),
    ...(Array.isArray(rec["driftReasons"]) ? { driftReasons } : {}),
  };
}
import {
  postrustConfigRevision,
  postrustHostSpecSha256,
  postrustRuntimeSpecRevision,
} from "./runtime-revision";
import {
  executeTenantRuntimeReconciliation,
  type ObservedDataPlaneHealth,
  type ObservedGotrueHealth,
  type ReconcilableRuntimeComponent,
  type ReconcileTenantRuntimesOptions,
  type TenantRuntimeReconcileItem,
  type TenantRuntimeReconcileItemOutcome,
  type TenantRuntimeReconcileReport,
} from "./tenant-runtime-reconcile";
import {
  PostrustPoolMigrationGate,
  PostrustSpecMigrationGate,
  type PostrustSpecMigrationTarget,
} from "./postrust-pool-reconcile";
import { logger } from "../utils/logger";

export type {
  ReconcilableRuntimeComponent,
  ReconcileTenantRuntimesOptions,
  TenantRuntimeReconcileItem,
  TenantRuntimeReconcileItemOutcome,
  TenantRuntimeReconcileReport,
};

export {
  renderGoTrueAuthEnv,
  renderGoTruePasskeyEnv,
  renderGoTrueSamlEnv,
  renderGoTrueSessionPolicyEnv,
  renderPostrustDbSchemas,
  renderTenantInternalRuntimeEnv,
};

export type OpsdJsonRequester = (
  subPath: string,
  method: "GET" | "POST",
  body?: unknown,
) => Promise<{ status: number; ok: boolean; body: Record<string, unknown> }>;

export interface RuntimeStatus {
  status: "running" | "stopped" | "starting" | "error";
  port: number;
  gotruePort: number;
  health: "healthy" | "degraded" | "unhealthy" | "unknown";
}

export type RuntimeDesiredState = "running" | "stopped";

export interface PostrustRuntimeStatus {
  component: "postrust";
  desired: RuntimeDesiredState;
  actual: RuntimeStatus["status"];
  port: number;
  unit: string;
  health: "healthy" | "unhealthy" | "unknown";
  last_error: string | null;
  updated_at: string | null;
  last_reconciled_at: string | null;
}

export interface PostrustRuntimeSnapshot extends Omit<PostrustAttestation, "desiredRevision"> {
  desiredRevision: string;
  desired: RuntimeDesiredState;
  port: number;
  unit: string;
}

export interface GotrueRuntimeStatus {
  component: "gotrue";
  desired: RuntimeDesiredState;
  actual: RuntimeStatus["status"];
  port: number;
  unit: string;
  health: "healthy" | "unhealthy" | "unknown";
  last_error: string | null;
  updated_at: string | null;
  last_reconciled_at: string | null;
  runtime_mode?: AuthRuntimeMode | "external";
  managed_by_ref?: string;
}

export interface ProjectServiceStatus {
  id: string;
  name: string;
  status: string;
  healthy: boolean;
  service_host_ids: string[];
  component?: "postrust" | "dataplane";
  desired_state?: RuntimeDesiredState;
  actual_state?: RuntimeStatus["status"];
  health?: PostrustRuntimeStatus["health"];
  port?: number;
  unit?: string;
  last_error?: string | null;
  updated_at?: string | null;
  last_reconciled_at?: string | null;
  runtime_mode?: AuthRuntimeMode | "external";
  managed_by_ref?: string;
  local_runtime_enabled?: boolean;
  active_data_plane?: ActiveDataPlane;
}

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
  enabled: boolean;
  provisioned: boolean;
  active_data_plane: ActiveDataPlane;
  config_revision: string | null;
}

export type DataPlaneUnavailableCode =
  | "DATA_PLANE_DISABLED"
  | "DATA_PLANE_NOT_PROVISIONED"
  | "DATA_PLANE_UNHEALTHY"
  | "DATA_PLANE_ACTIVE_TRAFFIC";

export class DataPlaneUnavailableError extends Error {
  readonly code: DataPlaneUnavailableCode;

  constructor(
    code: DataPlaneUnavailableCode,
    message = "Data plane is disabled (DATA_PLANE_ENABLED=false); Postrust remains the project REST data plane",
  ) {
    super(message);
    this.name = "DataPlaneUnavailableError";
    this.code = code;
  }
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
  rollback_available: boolean;
}

export interface DataPlaneRollbackResult {
  operation_id: string;
  project_ref: string;
  active_data_plane: "postrust";
  postrust_port: number;
  dataplane_stopped: boolean;
}

export class SupAuthDependentRefreshError extends Error {
  readonly code = "SUPAUTH_DEPENDENT_REFRESH_FAILED";

  constructor(
    readonly failedRefs: string[],
    options: { cause?: unknown } = {},
  ) {
    super(
      failedRefs.length > 0
        ? `Failed to refresh SupAuth dependents: ${failedRefs.join(", ")}`
        : "Failed to enumerate SupAuth dependents",
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = "SupAuthDependentRefreshError";
  }
}

export function dataPlaneUnit(projectRef: string): string {
  return `supacloud-dataplane@${projectRef}`;
}

export function postrustAdminPort(port: number): number {
  if (!Number.isInteger(port) || port <= 0 || port > 55_535) {
    throw new Error("Postrust REST port cannot derive a private admin port");
  }
  return port + 10_000;
}

export function isGoTruePasskeyVersionSupported(version: string): boolean {
  const match = version.trim().match(/^v(\d+)\.(\d+)\.(\d+)(?:[-+][A-Za-z0-9._-]+)?$/);
  if (!match) return false;
  return Number(match[1]) === 2 && Number(match[2]) >= 194;
}

export function parsePostrustActivity(output: string, exitCode: number): boolean {
  const trimmed = output.trim();
  if (!trimmed || trimmed.includes("\n")) {
    throw new Error(
      `Unable to determine Postrust systemd activity (exit ${exitCode}, output ${JSON.stringify(trimmed)})`,
    );
  }
  if (exitCode === 0 && (trimmed === "active" || trimmed === "reloading")) return true;
  if (
    exitCode !== 0
    && (trimmed === "inactive"
      || trimmed === "failed"
      || trimmed === "deactivating"
      || trimmed === "activating"
      || (exitCode === 3 && trimmed === "unknown")
      || trimmed === "not-found")
  ) {
    return false;
  }
  throw new Error(
    `Unable to determine Postrust systemd activity (exit ${exitCode}, output ${JSON.stringify(trimmed)})`,
  );
}

export const MANAGED_TENANT_RUNTIME_UNIT_LIST_PATTERNS = [
  "supacloud-postrust@*",
  "supacloud-pgrst@*",
  "supacloud-gotrue@*",
] as const;

export function parseManagedTenantRuntimeUnitRefs(unitOutput: string): string[] {
  const refs = new Set<string>();
  for (const rawLine of unitOutput.split(/\r?\n/)) {
    const firstCol = rawLine.trim().split(/\s+/)[0] ?? "";
    const match = firstCol.match(
      /^supacloud-(?:postrust|pgrst|gotrue)@([a-z0-9-]{1,64})\.service$/,
    );
    if (match?.[1]) refs.add(match[1]);
  }
  return [...refs];
}

function recordValue(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
  return values.find((v): v is string => typeof v === "string" && v.trim().length > 0);
}

function firstDefinedString(...values: unknown[]): string | undefined {
  return values.find((v): v is string => typeof v === "string");
}

export function resolveTenantAuthUrlSettings(ref: string, projectConfig: Record<string, unknown>) {
  const authConfig = recordValue(projectConfig["auth"]);
  const legacyRedirects = Array.isArray(projectConfig["additional_redirect_urls"])
    ? projectConfig["additional_redirect_urls"].join(",")
    : Array.isArray(projectConfig["additionalRedirectUrls"])
      ? projectConfig["additionalRedirectUrls"].join(",")
      : "";
  return {
    authConfig,
    siteUrl:
      firstNonEmptyString(
        authConfig["site_url"],
        authConfig["SITE_URL"],
        projectConfig["site_url"],
        projectConfig["siteUrl"],
      ) || resolveProjectStudioUrl(ref, projectConfig),
    uriAllowList:
      firstDefinedString(authConfig["uri_allow_list"], authConfig["URI_ALLOW_LIST"])
      ?? legacyRedirects,
  };
}

export async function renderManagedGoTrueSecretEnv(
  ref: string,
  authConfig: Record<string, unknown>,
): Promise<string[]> {
  const lines: string[] = [];
  const external = recordValue(authConfig["external"]);
  for (const [providerName, rawCfg] of Object.entries(external)) {
    const providerCfg = recordValue(rawCfg);
    const mapping = OAUTH_ENV_MAPPINGS[providerName as OAuthProvider];
    const clientId = typeof providerCfg["client_id"] === "string" ? providerCfg["client_id"] : "";
    if (!mapping || !clientId) continue;
    const clientSecret = await projectControlSecretsService.readRequiredValue(
      ref,
      "connector",
      providerName,
    );
    lines.push(
      `GOTRUE_EXTERNAL_${providerName.toUpperCase()}_ENABLED=true`,
      renderSystemdEnvLine(mapping.clientId, clientId),
      renderSystemdEnvLine(mapping.clientSecret, clientSecret),
    );
    if (mapping.redirectUri && typeof providerCfg["redirect_uri"] === "string") {
      lines.push(renderSystemdEnvLine(mapping.redirectUri, providerCfg["redirect_uri"]));
    }
    if (mapping.url && typeof providerCfg["url"] === "string") {
      lines.push(renderSystemdEnvLine(mapping.url, providerCfg["url"]));
    }
  }

  if (authConfig["security_captcha_enabled"] === true) {
    const provider =
      typeof authConfig["security_captcha_provider"] === "string"
        ? authConfig["security_captcha_provider"].toLowerCase()
        : "default";
    const captchaSecret = await projectControlSecretsService.readRequiredValue(
      ref,
      "captcha",
      provider,
    );
    lines.push(
      "GOTRUE_SECURITY_CAPTCHA_ENABLED=true",
      renderSystemdEnvLine("GOTRUE_SECURITY_CAPTCHA_PROVIDER", provider),
      renderSystemdEnvLine("GOTRUE_SECURITY_CAPTCHA_SECRET", captchaSecret),
    );
  }

  const hookPrefixes: Record<string, string> = {
    custom_access_token_hook: "CUSTOM_ACCESS_TOKEN",
    mfa_verification_hook: "MFA_VERIFICATION_ATTEMPT",
    password_verification_hook: "PASSWORD_VERIFICATION_ATTEMPT",
    send_sms_hook: "SEND_SMS",
    send_email_hook: "SEND_EMAIL",
    before_user_created_hook: "BEFORE_USER_CREATED",
  };
  const hooks = recordValue(authConfig["hooks"]);
  for (const [hookName, prefix] of Object.entries(hookPrefixes)) {
    const hook = recordValue(hooks[hookName]);
    if (hook["enabled"] !== true || typeof hook["uri"] !== "string" || !hook["uri"]) continue;
    const secret = await projectControlSecretsService.readRequiredValue(ref, "auth-hook", hookName);
    lines.push(
      `GOTRUE_HOOK_${prefix}_ENABLED=true`,
      renderSystemdEnvLine(`GOTRUE_HOOK_${prefix}_URI`, hook["uri"]),
      renderSystemdEnvLine(`GOTRUE_HOOK_${prefix}_SECRETS`, secret),
    );
  }
  return lines;
}

export function projectAuthServiceEntry(
  rawAuth: ProjectServiceStatus,
  authRuntime: Pick<
    ReturnType<typeof getAuthRuntimeDescriptor>,
    "project_ref" | "mode" | "authority_project_ref" | "local_gotrue_enabled"
  >,
  projectConfig: unknown,
): ProjectServiceStatus {
  const externalAuth =
    authRuntime.mode === "local" ? resolveProjectExternalAuthEndpointConfig(projectConfig) : null;
  const status = externalAuth && rawAuth.status === "UNHEALTHY" ? "INACTIVE" : rawAuth.status;
  return {
    ...rawAuth,
    status,
    healthy: status === "ACTIVE_HEALTHY",
    service_host_ids: [`${authRuntime.authority_project_ref}-${rawAuth.id}`],
    unit: `supacloud-gotrue@${authRuntime.authority_project_ref}`,
    runtime_mode: externalAuth ? "external" : authRuntime.mode,
    ...(authRuntime.mode === "local" ? {} : { managed_by_ref: authRuntime.authority_project_ref }),
    local_runtime_enabled: externalAuth ? false : authRuntime.local_gotrue_enabled,
  };
}

export interface DesiredPostrustConfigRequest {
  projectRef: string;
  databaseUri: string;
  databaseSchemas: string;
  jwtVerifierSecret: string;
  jwtAudience: string;
  port: number;
  adminPort: number;
  databasePool: number;
  databasePoolAcquisitionTimeout: number;
  preparedStatements: boolean;
  apiUrl: string;
}

export function renderDesiredPostrustConfig(req: DesiredPostrustConfigRequest): string {
  const jwtAudLine = req.jwtAudience ? `jwt-aud = ${quoteTomlBasicString(req.jwtAudience)}` : "";
  const proxyUri = `${req.apiUrl.replace(/\/+$/, "")}/rest/v1`;
  const channel = `pgrst_${req.projectRef}`;
  return `# Managed by SupaCloud Management API. Legacy shell tooling must not overwrite this file.
# Postrust config for tenant: ${req.projectRef}
db-uri = ${quoteTomlBasicString(req.databaseUri)}
db-schemas = ${quoteTomlBasicString(req.databaseSchemas)}
db-extra-search-path = "public, extensions, auth"
db-anon-role = "anon"
jwt-secret = ${quoteTomlBasicString(req.jwtVerifierSecret)}
${jwtAudLine}
server-port = ${req.port}
# Loopback only. Pingap edge gateway on this host dials 127.0.0.1.
server-host = "127.0.0.1"
admin-server-port = ${req.adminPort}
db-pool = ${req.databasePool}
db-pool-acquisition-timeout = ${req.databasePoolAcquisitionTimeout}
db-prepared-statements = ${req.preparedStatements ? "true" : "false"}
db-channel-enabled = true
log-format = "json"
log-level = "warn"

# P0-10: OpenAPI spec generation (required by Studio Table Editor & API Docs)
openapi-mode = "follow-privileges"
openapi-server-proxy-uri = ${quoteTomlBasicString(proxyUri)}

# P0-11: Pre-request function for RLS context injection
db-pre-request = "public.set_request_context"

# P1-7: Row limit protection
db-max-rows = 1000

# P2-3: Restrict CORS to the tenant's API domain
server-cors-allowed-origins = ${quoteTomlBasicString(req.apiUrl)}

# P2-4: Tenant-specific listen channel for schema cache invalidation
db-channel = ${quoteTomlBasicString(channel)}`;
}

interface TenantRuntimeMaterialPayload {
  dbName: string;
  dbPassword: string;
  jwtSecret: string;
  jwtKeys: string | null;
  jwtJwks: string | null;
  thirdPartyJwtPolicy: ThirdPartyJwtPolicy | null;
  localJwtIssuer: string | null;
  apiUrl: string;
  authUrl: string;
  siteUrl: string;
  uriAllowList: string;
  anonKey: string;
  serviceRoleKey: string;
  publishableKey: string;
  secretKey: string;
  authMode: string;
  authorityProjectRef: string;
  supauthIssuer: string | null;
  customPostrustSchemas: string[];
  extraGotrueEnvLines: string[];
  passkeyEnabled: boolean;
  alterTenantSql: string;
}

async function assembleTenantRuntimeMaterial(ref: string): Promise<{
  material: TenantRuntimeMaterialPayload;
  ownerGotruePort: number | undefined;
  projectConfig: Record<string, unknown>;
  projectStatus: string;
  postrustDesired: unknown;
}> {
  const [stored] = await metaSql`
    SELECT ref, db_name, db_password, jwt_secret, anon_key, service_role_key,
           publishable_key, secret_key_encrypted, status, postrust_desired, config
    FROM projects
    WHERE ref = ${ref}
    LIMIT 1
  `;
  let project = stored ? revealProjectSecrets(stored) : null;
  if (!project || !project.db_password || !project.jwt_secret) {
    throw new Error(`Cannot find valid credentials for project ${ref} in supacloud_meta`);
  }
  if (typeof project.db_name !== "string" || !project.db_name.trim()) {
    throw new Error(`Cannot find authoritative database name for project ${ref}`);
  }
  const anonKey = await resolveAlignedAnonKey(project);
  if (!anonKey) throw new Error(`Project ${ref} has no valid anon key`);
  if (anonKey !== resolveStoredAnonKey(project)) {
    const repaired = await projectRepository.updateApiKeys(ref, {
      jwt_secret: project.jwt_secret,
      anon_key: anonKey,
      service_role_key: project.service_role_key,
    });
    if (!repaired) throw new Error(`Project ${ref} legacy API key repair was not persisted`);
    project = repaired;
  }

  const projectConfig = normalizeProjectConfig(project.config);
  const { authConfig, siteUrl, uriAllowList } = resolveTenantAuthUrlSettings(ref, projectConfig);
  const oauthServerConfig = normalizeOAuthServerConfig(authConfig["oauth_server"]);
  const jwtKeys = stringifyJsonConfig(normalizeProjectJwtKeys(oauthServerConfig["jwt_keys"])) || null;
  let jwtMaterial = resolveProjectJwtVerificationMaterial(projectConfig, project.jwt_secret);
  let localJwtIssuer =
    typeof oauthServerConfig["issuer"] === "string" && oauthServerConfig["issuer"].trim()
      ? oauthServerConfig["issuer"].trim().replace(/\/+$/, "")
      : null;

  const authRuntime = getAuthRuntimeDescriptor(ref);
  let ownerGotruePort: number | undefined;
  let supauthIssuer: string | null = null;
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
    const ownerCfg = normalizeProjectConfig(owner.config);
    const rawOwnerGt = Number(ownerCfg["gotrue_port"]);
    if (Number.isInteger(rawOwnerGt) && rawOwnerGt > 0 && rawOwnerGt <= 65535) {
      ownerGotruePort = rawOwnerGt;
    }
    jwtMaterial = buildSharedProjectJwtVerificationMaterial({
      projectJwtSecret: String(project.jwt_secret),
      projectConfig: project.config,
      ownerConfig: owner.config,
    });
    const ownerAuth = recordValue(ownerCfg["auth"]);
    const ownerOauth = normalizeOAuthServerConfig(ownerAuth["oauth_server"]);
    localJwtIssuer =
      typeof ownerOauth["issuer"] === "string" && ownerOauth["issuer"].trim()
        ? ownerOauth["issuer"].trim().replace(/\/+$/, "")
        : `${resolveProjectAuthUrl(authRuntime.authority_project_ref, ownerCfg)}/auth/v1`;
    supauthIssuer = localJwtIssuer;
  }

  const passkeyEnv = renderGoTruePasskeyEnv(authConfig);
  const extraLines = [
    renderGoTrueAuthEnv(authConfig),
    renderGoTrueSessionPolicyEnv(authConfig),
    renderGoTrueProviderLinkingEnv(authConfig),
    passkeyEnv,
    renderGoTrueSamlEnv(authConfig),
    ...(await renderManagedGoTrueSecretEnv(ref, authConfig)),
  ]
    .flatMap((block) => block.split("\n"))
    .filter((line) => line.trim().length > 0);

  return {
    material: {
      dbName: String(project.db_name),
      dbPassword: String(project.db_password),
      jwtSecret: String(project.jwt_secret),
      jwtKeys,
      jwtJwks: stringifyJsonConfig(jwtMaterial.jwtJwks) || null,
      thirdPartyJwtPolicy: jwtMaterial.thirdParty ?? null,
      localJwtIssuer,
      apiUrl: resolveProjectApiUrl(ref, projectConfig),
      authUrl: resolveProjectAuthUrl(ref, projectConfig),
      siteUrl,
      uriAllowList,
      anonKey: String(project.anonKey || project.anon_key || anonKey),
      serviceRoleKey: String(project.serviceRoleKey || project.service_role_key || ""),
      publishableKey: String(project.publishable_key || ""),
      secretKey: project.secret_key_encrypted
        ? decryptSecretIfNeeded(String(project.secret_key_encrypted))
        : "",
      authMode: authRuntime.mode,
      authorityProjectRef: authRuntime.authority_project_ref,
      supauthIssuer,
      customPostrustSchemas: projectCustomPostrustSchemas(projectConfig),
      extraGotrueEnvLines: extraLines,
      passkeyEnabled: passkeyEnv !== "GOTRUE_PASSKEY_ENABLED=false",
      alterTenantSql: ALTER_TENANT_SQL,
    },
    ownerGotruePort,
    projectConfig,
    projectStatus: String(project.status || ""),
    postrustDesired: project.postrust_desired,
  };
}

export class OpsdSystemdClient {
  constructor(private readonly requestOpsd: OpsdJsonRequester) {}

  async validateUnit(unitName: string, content: string): Promise<void> {
    const resp = await this.requestOpsd("/v1/ops/systemd/validate-unit", "POST", {
      unitName,
      content,
    });
    if (!resp.ok || resp.body["ok"] !== true) {
      throw new Error(String(resp.body["message"] ?? resp.body["error"] ?? "Systemd unit validation failed"));
    }
  }

  async installUnit(unitName: string, content: string): Promise<void> {
    const resp = await this.requestOpsd("/v1/ops/systemd/install-unit", "POST", {
      unitName,
      content,
    });
    if (!resp.ok || resp.body["ok"] !== true) {
      throw new Error(String(resp.body["message"] ?? resp.body["error"] ?? `Failed to install ${unitName}`));
    }
  }

  async removeUnit(unitName: string): Promise<void> {
    const resp = await this.requestOpsd("/v1/ops/systemd/remove-unit", "POST", {
      unitName,
    });
    if (!resp.ok || resp.body["ok"] !== true) {
      throw new Error(String(resp.body["message"] ?? resp.body["error"] ?? `Failed to remove ${unitName}`));
    }
  }

  async renderPostrustTemplate(options: {
    postrustRts: string;
    postrustBinary: string;
    tenantConfigDir: string;
    memoryMax: string;
    cpuWeight: number;
  }): Promise<{ sha256: string; content: string }> {
    const resp = await this.requestOpsd("/v1/ops/systemd/render-postrust-template", "POST", options);
    if (!resp.ok || typeof resp.body["content"] !== "string" || typeof resp.body["sha256"] !== "string") {
      throw new Error(String(resp.body["message"] ?? "Failed to render Postrust systemd template"));
    }
    return { sha256: resp.body["sha256"], content: resp.body["content"] };
  }
}

export class OpsdDataPlaneRuntimeClient {
  constructor(private readonly requestOpsd: OpsdJsonRequester) {}

  unit(projectRef: string): string {
    return dataPlaneUnit(projectRef);
  }

  private throwDataPlaneError(resp: { status: number; body: Record<string, unknown> }, fallback: string): never {
    const msg = String(resp.body["message"] ?? resp.body["error"] ?? fallback);
    const code = resp.body["code"] ?? resp.body["error_code"];
    if (
      resp.status === 409
      || code === "DATA_PLANE_DISABLED"
      || code === "DATA_PLANE_NOT_PROVISIONED"
      || code === "DATA_PLANE_UNHEALTHY"
      || code === "DATA_PLANE_ACTIVE_TRAFFIC"
    ) {
      const validCode: DataPlaneUnavailableCode =
        code === "DATA_PLANE_NOT_PROVISIONED"
        || code === "DATA_PLANE_UNHEALTHY"
        || code === "DATA_PLANE_ACTIVE_TRAFFIC"
          ? code
          : "DATA_PLANE_DISABLED";
      throw new DataPlaneUnavailableError(validCode, msg);
    }
    throw new Error(msg);
  }

  private async assembleProvisionInput(projectRef: string) {
    const { material, projectConfig } = await assembleTenantRuntimeMaterial(projectRef);
    const parsedAllowlist = projectConfig["graphql_allowlist"]
      ? parseGraphqlAllowlistConfig(projectConfig["graphql_allowlist"])
      : null;
    return {
      dbName: material.dbName,
      dbPassword: material.dbPassword,
      jwtSecret: material.jwtSecret,
      jwtJwks: material.jwtJwks,
      customSchemas: material.customPostrustSchemas,
      graphqlAllowlistMode: parsedAllowlist?.mode ?? "off",
      graphqlAllowedOperations: parsedAllowlist?.operations ?? [],
    };
  }

  async status(
    projectRef: string,
    opts: { persistObservation?: boolean } = {},
  ): Promise<DataPlaneRuntimeStatus> {
    const resp = await this.requestOpsd(
      `/v1/projects/${encodeURIComponent(projectRef)}/dataplane/status`,
      "POST",
      { persistObservation: opts.persistObservation ?? true },
    );
    if (!resp.ok || !resp.body["status"]) {
      this.throwDataPlaneError(resp, `Failed to query data plane status (${resp.status})`);
    }
    return resp.body["status"] as DataPlaneRuntimeStatus;
  }

  async provision(projectRef: string): Promise<DataPlaneProvisionResult> {
    if (!config.dataPlaneEnabled) {
      throw new DataPlaneUnavailableError("DATA_PLANE_DISABLED");
    }
    const provision = await this.assembleProvisionInput(projectRef);
    const resp = await this.requestOpsd(
      `/v1/projects/${encodeURIComponent(projectRef)}/dataplane/provision`,
      "POST",
      { provision },
    );
    if (!resp.ok || !resp.body["result"]) {
      this.throwDataPlaneError(resp, `Failed to provision data plane (${resp.status})`);
    }
    return resp.body["result"] as DataPlaneProvisionResult;
  }

  async start(projectRef: string): Promise<DataPlaneRuntimeStatus> {
    if (!config.dataPlaneEnabled) {
      throw new DataPlaneUnavailableError("DATA_PLANE_DISABLED");
    }
    const resp = await this.requestOpsd(
      `/v1/projects/${encodeURIComponent(projectRef)}/dataplane/start`,
      "POST",
      {},
    );
    if (resp.status === 503 && !existsSync(joinPath(config.dataPlaneRuntimeDir, `${projectRef}.env`))) {
      throw new DataPlaneUnavailableError(
        "DATA_PLANE_NOT_PROVISIONED",
        "Data plane start is not provisioned yet: configuration generation and port persistence must run before starting",
      );
    }
    if (!resp.ok || !resp.body["status"]) {
      this.throwDataPlaneError(resp, `Failed to start data plane (${resp.status})`);
    }
    return resp.body["status"] as DataPlaneRuntimeStatus;
  }

  async restart(projectRef: string): Promise<DataPlaneRuntimeStatus> {
    if (!config.dataPlaneEnabled) {
      throw new DataPlaneUnavailableError("DATA_PLANE_DISABLED");
    }
    const provision = await this.assembleProvisionInput(projectRef).catch(() => undefined);
    const resp = await this.requestOpsd(
      `/v1/projects/${encodeURIComponent(projectRef)}/dataplane/restart`,
      "POST",
      provision ? { provision } : {},
    );
    if (resp.status === 503 && !existsSync(joinPath(config.dataPlaneRuntimeDir, `${projectRef}.env`))) {
      throw new DataPlaneUnavailableError(
        "DATA_PLANE_NOT_PROVISIONED",
        "Data plane restart is not provisioned yet: configuration generation and port persistence must run before restarting",
      );
    }
    if (!resp.ok || !resp.body["status"]) {
      this.throwDataPlaneError(resp, `Failed to restart data plane (${resp.status})`);
    }
    return resp.body["status"] as DataPlaneRuntimeStatus;
  }

  async stop(projectRef: string, opts: { force?: boolean } = {}): Promise<DataPlaneRuntimeStatus> {
    const resp = await this.requestOpsd(
      `/v1/projects/${encodeURIComponent(projectRef)}/dataplane/stop`,
      "POST",
      { force: opts.force === true },
    );
    if (!resp.ok || !resp.body["status"]) {
      this.throwDataPlaneError(resp, `Failed to stop data plane (${resp.status})`);
    }
    return resp.body["status"] as DataPlaneRuntimeStatus;
  }

  async cutover(projectRef: string): Promise<DataPlaneCutoverResult> {
    if (!config.dataPlaneEnabled) {
      throw new DataPlaneUnavailableError("DATA_PLANE_DISABLED");
    }
    const resp = await this.requestOpsd(
      `/v1/projects/${encodeURIComponent(projectRef)}/dataplane/cutover`,
      "POST",
      {},
    );
    if (resp.status === 503 && !existsSync(joinPath(config.dataPlaneRuntimeDir, `${projectRef}.env`))) {
      throw new DataPlaneUnavailableError(
        "DATA_PLANE_NOT_PROVISIONED",
        "Data plane cutover is not provisioned yet: configuration generation and port persistence must run before cutovering",
      );
    }
    if (!resp.ok || !resp.body["result"]) {
      this.throwDataPlaneError(resp, `Failed to cut over data plane (${resp.status})`);
    }
    return resp.body["result"] as DataPlaneCutoverResult;
  }

  async rollback(
    projectRef: string,
    opts: { stopDataPlane?: boolean } = {},
  ): Promise<DataPlaneRollbackResult> {
    const resp = await this.requestOpsd(
      `/v1/projects/${encodeURIComponent(projectRef)}/dataplane/rollback`,
      "POST",
      { stopDataPlane: opts.stopDataPlane === true },
    );
    if (!resp.ok || !resp.body["result"]) {
      this.throwDataPlaneError(resp, `Failed to roll back data plane (${resp.status})`);
    }
    return resp.body["result"] as DataPlaneRollbackResult;
  }

  async syncConfigIfProvisioned(projectRef: string): Promise<{ synced: boolean; restarted: boolean }> {
    if (!config.dataPlaneEnabled) return { synced: false, restarted: false };
    const provision = await this.assembleProvisionInput(projectRef);
    const resp = await this.requestOpsd(
      `/v1/projects/${encodeURIComponent(projectRef)}/dataplane/sync`,
      "POST",
      { provision },
    );
    if (!resp.ok) {
      this.throwDataPlaneError(resp, `Failed to sync data plane config (${resp.status})`);
    }
    return {
      synced: resp.body["synced"] === true,
      restarted: resp.body["restarted"] === true,
    };
  }
}

export class OpsdTenantRuntimeClient {
  private readonly postrustPoolMigrationGate = new PostrustPoolMigrationGate();
  private readonly postrustSpecMigrationGate = new PostrustSpecMigrationGate();

  constructor(
    private readonly requestOpsd: OpsdJsonRequester,
    private readonly systemd: OpsdSystemdClient,
    private readonly dataPlane: OpsdDataPlaneRuntimeClient,
  ) {}

  async checkStorageHealth(): Promise<string> {
    try {
      const { StorageService } = await import("./storage.service");
      return (await StorageService.getStatus()).healthy ? "ACTIVE_HEALTHY" : "INACTIVE";
    } catch {
      return "INACTIVE";
    }
  }

  async ensureTenantRuntimeUser(ref: string): Promise<string> {
    const resp = await this.requestOpsd(
      `/v1/projects/${encodeURIComponent(ref)}/runtime/ensure-user`,
      "POST",
      {},
    );
    if (!resp.ok || typeof resp.body["runtime_user"] !== "string") {
      throw new Error(String(resp.body["message"] ?? `Failed to ensure tenant user for ${ref}`));
    }
    return resp.body["runtime_user"];
  }

  async ensurePgredisTenantConfig(ref: string): Promise<void> {
    const [stored] = await metaSql`
      SELECT db_name, db_password FROM projects WHERE ref = ${ref} LIMIT 1
    `;
    const revealed = stored ? revealProjectSecrets(stored) : null;
    if (!revealed?.db_name || !revealed.db_password) {
      throw new Error(`Cannot find valid database credentials for project ${ref}`);
    }
    const resp = await this.requestOpsd(
      `/v1/projects/${encodeURIComponent(ref)}/runtime/ensure-pgredis`,
      "POST",
      { dbName: String(revealed.db_name), dbPassword: String(revealed.db_password) },
    );
    if (!resp.ok) {
      throw new Error(String(resp.body["message"] ?? `Failed to write pgredis config for ${ref}`));
    }
  }

  async checkStatus(ref: string): Promise<RuntimeStatus> {
    const authRuntime = getAuthRuntimeDescriptor(ref);
    let ownerGotruePort: number | undefined;
    if (authRuntime.mode === "shared") {
      const [owner] = await metaSql`
        SELECT config FROM projects WHERE ref = ${authRuntime.authority_project_ref} AND deleted_at IS NULL LIMIT 1
      `;
      if (owner) {
        const gt = Number(normalizeProjectConfig(owner.config)["gotrue_port"]);
        if (Number.isInteger(gt) && gt > 0) ownerGotruePort = gt;
      }
    }
    const resp = await this.requestOpsd(
      `/v1/projects/${encodeURIComponent(ref)}/runtime/status`,
      "POST",
      { sharedAuth: authRuntime.mode === "shared", ownerGotruePort },
    );
    if (!resp.ok || !resp.body["status"]) {
      throw new Error(String(resp.body["message"] ?? `Failed to check runtime status for ${ref}`));
    }
    return resp.body["status"] as RuntimeStatus;
  }

  async startRuntime(ref: string): Promise<RuntimeStatus> {
    const { material, ownerGotruePort } = await assembleTenantRuntimeMaterial(ref);
    const resp = await this.requestOpsd(
      `/v1/projects/${encodeURIComponent(ref)}/runtime/start`,
      "POST",
      { material, ownerGotruePort },
    );
    if (!resp.ok || !resp.body["status"]) {
      throw new Error(String(resp.body["message"] ?? `Failed to start runtime for ${ref}`));
    }
    await runtimeCacheService.invalidateProjectRuntimeEnv(ref);
    return resp.body["status"] as RuntimeStatus;
  }

  async stopRuntime(ref: string): Promise<void> {
    const resp = await this.requestOpsd(
      `/v1/projects/${encodeURIComponent(ref)}/runtime/stop`,
      "POST",
      {},
    );
    if (!resp.ok) {
      throw new Error(String(resp.body["message"] ?? `Failed to stop runtime for ${ref}`));
    }
    await runtimeCacheService.invalidateProjectRuntimeEnv(ref);
  }

  async pauseProjectRuntime(ref: string): Promise<void> {
    const resp = await this.requestOpsd(
      `/v1/projects/${encodeURIComponent(ref)}/runtime/pause`,
      "POST",
      {},
    );
    if (!resp.ok) {
      throw new Error(String(resp.body["message"] ?? `Failed to pause runtime for ${ref}`));
    }
  }

  async resumeProjectRuntime(ref: string): Promise<RuntimeStatus> {
    return this.startRuntime(ref);
  }

  async restartRuntime(ref: string): Promise<RuntimeStatus> {
    const { material, ownerGotruePort } = await assembleTenantRuntimeMaterial(ref);
    const resp = await this.requestOpsd(
      `/v1/projects/${encodeURIComponent(ref)}/runtime/restart`,
      "POST",
      { material, ownerGotruePort },
    );
    if (!resp.ok || !resp.body["status"]) {
      throw new Error(String(resp.body["message"] ?? `Failed to restart runtime for ${ref}`));
    }
    await runtimeCacheService.invalidateProjectRuntimeEnv(ref);
    return resp.body["status"] as RuntimeStatus;
  }

  async setPostrustDesiredState(ref: string, desired: RuntimeDesiredState): Promise<void> {
    const resp = await this.requestOpsd(
      `/v1/projects/${encodeURIComponent(ref)}/runtime/postrust/desired`,
      "POST",
      { desired },
    );
    if (!resp.ok) {
      throw new Error(String(resp.body["message"] ?? `Failed to set Postrust desired state for ${ref}`));
    }
  }

  async statusPostrust(ref: string): Promise<PostrustRuntimeStatus> {
    const resp = await this.requestOpsd(
      `/v1/projects/${encodeURIComponent(ref)}/runtime/postrust/status`,
      "POST",
      { persistObservation: true },
    );
    if (!resp.ok || !resp.body["status"]) {
      throw new Error(String(resp.body["message"] ?? `Failed to check Postrust status for ${ref}`));
    }
    return resp.body["status"] as PostrustRuntimeStatus;
  }

  async pausePostrust(ref: string): Promise<PostrustRuntimeStatus> {
    const resp = await this.requestOpsd(
      `/v1/projects/${encodeURIComponent(ref)}/runtime/postrust/pause`,
      "POST",
      {},
    );
    if (!resp.ok || !resp.body["status"]) {
      throw new Error(String(resp.body["message"] ?? `Failed to pause Postrust for ${ref}`));
    }
    return resp.body["status"] as PostrustRuntimeStatus;
  }

  async resumePostrust(ref: string): Promise<PostrustRuntimeStatus> {
    const { material, ownerGotruePort } = await assembleTenantRuntimeMaterial(ref);
    const resp = await this.requestOpsd(
      `/v1/projects/${encodeURIComponent(ref)}/runtime/postrust/resume`,
      "POST",
      { material, ownerGotruePort },
    );
    if (!resp.ok || !resp.body["status"]) {
      throw new Error(String(resp.body["message"] ?? `Failed to resume Postrust for ${ref}`));
    }
    await runtimeCacheService.invalidateProjectRuntimeEnv(ref);
    return resp.body["status"] as PostrustRuntimeStatus;
  }

  async restartPostrust(ref: string): Promise<PostrustRuntimeStatus> {
    const { material, ownerGotruePort } = await assembleTenantRuntimeMaterial(ref);
    const resp = await this.requestOpsd(
      `/v1/projects/${encodeURIComponent(ref)}/runtime/postrust/restart`,
      "POST",
      { material, ownerGotruePort },
    );
    if (!resp.ok || !resp.body["status"]) {
      throw new Error(String(resp.body["message"] ?? `Failed to restart Postrust for ${ref}`));
    }
    await runtimeCacheService.invalidateProjectRuntimeEnv(ref);
    return resp.body["status"] as PostrustRuntimeStatus;
  }

  async statusGotrue(ref: string): Promise<GotrueRuntimeStatus> {
    const authRuntime = getAuthRuntimeDescriptor(ref);
    let authMode: string = authRuntime.mode;
    let ownerGotruePort: number | undefined;
    const [row] = await metaSql`
      SELECT config FROM projects WHERE ref = ${ref} AND deleted_at IS NULL LIMIT 1
    `;
    if (row && authRuntime.mode === "local" && resolveProjectExternalAuthEndpointConfig(row.config)) {
      authMode = "external";
    }
    if (authRuntime.mode === "shared") {
      const [owner] = await metaSql`
        SELECT config FROM projects WHERE ref = ${authRuntime.authority_project_ref} AND deleted_at IS NULL LIMIT 1
      `;
      if (owner) {
        const gt = Number(normalizeProjectConfig(owner.config)["gotrue_port"]);
        if (Number.isInteger(gt) && gt > 0) ownerGotruePort = gt;
      }
    }
    const resp = await this.requestOpsd(
      `/v1/projects/${encodeURIComponent(ref)}/runtime/gotrue/status`,
      "POST",
      {
        authMode,
        authorityProjectRef: authRuntime.authority_project_ref,
        ownerGotruePort,
      },
    );
    if (!resp.ok || !resp.body["status"]) {
      throw new Error(String(resp.body["message"] ?? `Failed to query GoTrue status for ${ref}`));
    }
    return resp.body["status"] as GotrueRuntimeStatus;
  }

  async pauseGotrue(ref: string): Promise<GotrueRuntimeStatus> {
    const resp = await this.requestOpsd(
      `/v1/projects/${encodeURIComponent(ref)}/runtime/gotrue/pause`,
      "POST",
      {},
    );
    if (!resp.ok || !resp.body["status"]) {
      throw new Error(String(resp.body["message"] ?? `Failed to pause GoTrue for ${ref}`));
    }
    return resp.body["status"] as GotrueRuntimeStatus;
  }

  async resumeGotrue(ref: string): Promise<GotrueRuntimeStatus> {
    const { material } = await assembleTenantRuntimeMaterial(ref);
    const resp = await this.requestOpsd(
      `/v1/projects/${encodeURIComponent(ref)}/runtime/gotrue/resume`,
      "POST",
      { material },
    );
    if (!resp.ok || !resp.body["status"]) {
      throw new Error(String(resp.body["message"] ?? `Failed to resume GoTrue for ${ref}`));
    }
    return resp.body["status"] as GotrueRuntimeStatus;
  }

  async restartGotrue(ref: string): Promise<GotrueRuntimeStatus> {
    const { material } = await assembleTenantRuntimeMaterial(ref);
    const resp = await this.requestOpsd(
      `/v1/projects/${encodeURIComponent(ref)}/runtime/gotrue/restart`,
      "POST",
      { material },
    );
    if (!resp.ok || !resp.body["status"]) {
      throw new Error(String(resp.body["message"] ?? `Failed to restart GoTrue for ${ref}`));
    }
    return resp.body["status"] as GotrueRuntimeStatus;
  }

  async getProjectServiceStatuses(
    ref: string,
    projectConfig?: unknown,
    mode: "studio" | "detail" = "studio",
  ): Promise<ProjectServiceStatus[]> {
    const authRuntime = getAuthRuntimeDescriptor(ref);
    const externalAuth =
      authRuntime.mode === "local" ? resolveProjectExternalAuthEndpointConfig(projectConfig) : null;
    const authMode = externalAuth ? "external" : authRuntime.mode;
    let storageHealthy = false;
    try {
      const { StorageService } = await import("./storage.service");
      const st = await StorageService.getStatus();
      storageHealthy = st.healthy === true;
    } catch {
      storageHealthy = false;
    }
    const resp = await this.requestOpsd(
      `/v1/projects/${encodeURIComponent(ref)}/runtime/services-status`,
      "POST",
      {
        projectConfig: projectConfig ?? {},
        mode,
        authMode,
        authorityProjectRef: authRuntime.authority_project_ref,
        storageHealthy,
      },
    );
    if (!resp.ok || !Array.isArray(resp.body["services"])) {
      throw new Error(String(resp.body["message"] ?? `Failed to query project services for ${ref}`));
    }
    return resp.body["services"] as ProjectServiceStatus[];
  }

  private async refreshProjectRealtimeVerifier(ref: string): Promise<void> {
    const { material } = await assembleTenantRuntimeMaterial(ref);
    const { realtimeService } = await import("./realtime.service");
    const updated = await realtimeService.updateTenant({
      projectRef: ref,
      dbName: material.dbName,
      dbPassword: material.dbPassword,
      jwtSecret: material.jwtSecret,
      jwtJwks: material.jwtJwks ?? "",
    });
    if (!updated) {
      throw new Error(`Failed to refresh Realtime JWT verification material for ${ref}`);
    }
  }

  async applyAuthConfig(
    ref: string,
    previousAuth: Record<string, unknown>,
    nextAuth: Record<string, unknown>,
    options: { refreshVerifiers?: boolean } = {},
  ): Promise<GotrueRuntimeStatus> {
    const refreshVerifiers =
      options.refreshVerifiers === true || authConfigChangesPostrustVerifier(previousAuth, nextAuth);
    const { material } = await assembleTenantRuntimeMaterial(ref);
    const resp = await this.requestOpsd(
      `/v1/projects/${encodeURIComponent(ref)}/runtime/gotrue/apply-auth`,
      "POST",
      { material, refreshPostrust: refreshVerifiers },
    );
    if (!resp.ok || !resp.body["status"]) {
      throw new Error(String(resp.body["message"] ?? `Failed to apply auth config for ${ref}`));
    }
    const appliedStatus = resp.body["status"] as GotrueRuntimeStatus;
    await runtimeCacheService.invalidateProjectRuntimeEnv(ref);
    if (!refreshVerifiers) return appliedStatus;

    await this.refreshProjectRealtimeVerifier(ref);
    const authRuntime = getAuthRuntimeDescriptor(ref);
    if (authRuntime.mode === "owner") {
      let dependentRefs: string[] = [];
      try {
        const rows = await metaSql`
          SELECT ref FROM projects
          WHERE ref <> ${ref}
            AND deleted_at IS NULL
            AND lower(status) IN ('active', 'creating')
        `;
        dependentRefs = rows
          .map((r: Record<string, unknown>) => String(r["ref"] || ""))
          .filter(Boolean);
      } catch (error: unknown) {
        throw new SupAuthDependentRefreshError([], { cause: error });
      }
      const failures: string[] = [];
      for (const depRef of dependentRefs) {
        try {
          await this.restartPostrust(depRef);
          await this.refreshProjectRealtimeVerifier(depRef);
        } catch (error: unknown) {
          failures.push(depRef);
          logger.error(`[TenantRuntime] Failed to refresh shared auth dependent ${depRef}`, {
            ownerRef: ref,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      if (failures.length > 0) {
        throw new SupAuthDependentRefreshError(failures);
      }
    }
    return appliedStatus;
  }

  async runtimeSnapshotPostrust(ref: string): Promise<PostrustRuntimeSnapshot> {
    const { material, projectConfig, projectStatus, postrustDesired } =
      await assembleTenantRuntimeMaterial(ref);
    const port = resolvePostrustPort(projectConfig);
    if (!port) throw new Error(`Project ${ref} has no authoritative Postrust port`);
    const dbUri = buildPostgresUri({
      protocol: "postgres",
      user: resolveAuthenticatorName(ref),
      password: material.dbPassword,
      host: config.pgHost,
      port: String(config.pgPort),
      database: material.dbName,
    });
    const schemas = renderPostrustDbSchemas(true, material.customPostrustSchemas);
    const content = renderDesiredPostrustConfig({
      projectRef: ref,
      databaseUri: dbUri,
      databaseSchemas: schemas,
      jwtVerifierSecret: material.jwtJwks || material.jwtSecret,
      jwtAudience: isSharedAuthRuntime(ref)
        ? ""
        : (material.thirdPartyJwtPolicy?.audience[0] || ""),
      port,
      adminPort: postrustAdminPort(port),
      databasePool: config.postrustDbPool,
      databasePoolAcquisitionTimeout: config.postrustDbPoolAcquisitionTimeout,
      preparedStatements: config.postrustDbPreparedStatements,
      apiUrl: material.apiUrl,
    });
    const configRevision = postrustConfigRevision(ref, content);
    const binResp = await this.requestOpsd("/v1/ops/postrust/binary-sha256", "POST", {
      binaryPath: config.postrustBin,
    });
    if (!binResp.ok || typeof binResp.body["sha256"] !== "string") {
      throw new Error(String(binResp.body["message"] ?? "Failed to compute Postrust binary SHA-256"));
    }
    const binarySha256 = binResp.body["sha256"];
    const tmpl = await this.systemd.renderPostrustTemplate({
      postrustRts: config.postrustRts,
      postrustBinary: config.postrustBin,
      tenantConfigDir: config.tenantConfigDir,
      memoryMax: config.postrustMemoryMax,
      cpuWeight: config.postrustCpuWeight,
    });
    void postrustHostSpecSha256;
    const specRevision = postrustRuntimeSpecRevision(ref, {
      configRevision,
      unitTemplateSha256: tmpl.sha256,
      launcherSha256: tmpl.sha256,
      binarySha256,
    });
    const desiredSpec: PostrustDesiredRuntimeSpec = {
      specRevision,
      unitTemplateSha256: tmpl.sha256,
      launcherSha256: tmpl.sha256,
      binarySha256,
    };
    const desired: RuntimeDesiredState =
      postrustDesired === "running" || postrustDesired === "stopped"
        ? postrustDesired
        : projectStatus.toLowerCase() === "active"
          ? "running"
          : "stopped";
    const attResp = await this.requestOpsd("/v1/ops/postrust/attest", "POST", {
      projectRef: ref,
      desiredRevision: configRevision,
      desiredRuntimeSpec: desiredSpec,
      port,
      unit: `supacloud-postrust@${ref}`,
      tenantDirectory: config.tenantConfigDir,
      postrustBinary: config.postrustBin,
    });
    if (!attResp.ok || !attResp.body["attestation"]) {
      throw new Error(String(attResp.body["message"] ?? `Failed to attest Postrust runtime for ${ref}`));
    }
    const attestation = parseOpsdPostrustAttestation(attResp.body["attestation"]);
    return {
      ...attestation,
      desiredRevision: specRevision,
      desired,
      port,
      unit: `supacloud-postrust@${ref}`,
    };
  }

  protected async listReconcileProjects(): Promise<Record<string, unknown>[]> {
    const rows = await metaSql`
      SELECT ref, status, postrust_desired, dataplane_desired, dataplane_port, config
      FROM projects
      WHERE deleted_at IS NULL
      ORDER BY ref
    `;
    return [...rows] as Record<string, unknown>[];
  }

  protected async listManagedTenantRuntimeUnitOutput(): Promise<string | null> {
    return null;
  }

  protected async pauseGoTrueRuntime(ref: string): Promise<void> {
    await this.pauseGotrue(ref);
  }

  async reconcileTenantRuntimes(
    options: ReconcileTenantRuntimesOptions = {},
  ): Promise<TenantRuntimeReconcileReport> {
    return executeTenantRuntimeReconciliation({
      listProjects: () => this.listReconcileProjects(),
      listManagedUnitRefs: async () => {
        const customOutput = await this.listManagedTenantRuntimeUnitOutput();
        if (typeof customOutput === "string") {
          return parseManagedTenantRuntimeUnitRefs(customOutput);
        }
        const resp = await this.requestOpsd("/v1/ops/runtimes/managed-units", "GET");
        if (!resp.ok || !Array.isArray(resp.body["refs"])) return [];
        return (resp.body["refs"] as unknown[]).filter((x): x is string => typeof x === "string");
      },
      authMode: (ref, projectConfig) => {
        const desc = getAuthRuntimeDescriptor(ref);
        if (desc.mode === "local" && resolveProjectExternalAuthEndpointConfig(projectConfig)) {
          return "external";
        }
        return desc.mode;
      },
      desiredPostrustState: (project) => {
        const cfg = recordValue(project["config"]);
        const stz = recordValue(cfg["scale_to_zero"]);
        if (stz["enabled"] === true && stz["state"] === "sleeping") return "stopped";
        if (project["postrust_desired"] === "running" || project["postrust_desired"] === "stopped") {
          return project["postrust_desired"];
        }
        return String(project["status"] ?? "").toLowerCase() === "active" ? "running" : "stopped";
      },
      preparePostrustHost: async () => null,
      beginPostrustMigrationSweep: (hostSpecSha256) => {
        this.postrustPoolMigrationGate.beginSweep(config.postrustDbPool);
        if (!hostSpecSha256) return null;
        const target: PostrustSpecMigrationTarget = {
          desiredPool: config.postrustDbPool,
          hostSpecSha256,
        };
        this.postrustSpecMigrationGate.beginSweep(target);
        return target;
      },
      canAttemptPostrustMigration: (target, forceRestart) => {
        if (forceRestart) return true;
        if (!this.postrustPoolMigrationGate.canAttempt()) return false;
        if (target && !this.postrustSpecMigrationGate.canAttempt()) return false;
        return true;
      },
      recordPostrustMigrationFailure: (target) => {
        this.postrustPoolMigrationGate.recordFailure(config.postrustDbPool);
        if (target) this.postrustSpecMigrationGate.recordFailure(target);
      },
      stopOrphanRuntime: (ref) => this.stopRuntime(ref),
      pauseInactiveProject: async (ref, includeDataPlane) => {
        await this.pauseProjectRuntime(ref);
        await this.pauseGoTrueRuntime(ref);
        if (includeDataPlane) {
          await this.dataPlane.stop(ref).catch(() => undefined);
        }
      },
      statusPostrust: (ref) => this.statusPostrust(ref),
      inspectPostrustSnapshot: async (ref) => {
        try {
          return await this.runtimeSnapshotPostrust(ref);
        } catch {
          return null;
        }
      },
      pausePostrust: (ref) => this.pausePostrust(ref),
      resumePostrust: (ref) => this.resumePostrust(ref),
      reconcilePostrustConfig: async (ref, { forceRestart }) => {
        const st = forceRestart ? await this.restartPostrust(ref) : await this.resumePostrust(ref);
        if (st.health === "healthy") {
          return { state: "updated" as const };
        }
        return {
          state: "rolled_back" as const,
          error: "POSTRUST_CONFIG_UPDATE_ROLLED_BACK" as const,
          cause: new Error(st.last_error ?? "Postrust unhealthy"),
        };
      },
      recordPostrustReconciled: async (ref, desired) => {
        await this.setPostrustDesiredState(ref, desired);
      },
      recordPostrustFailure: async () => undefined,
      observeGotrue: async (ref): Promise<ObservedGotrueHealth> => {
        const st = await this.statusGotrue(ref);
        return {
          active: st.actual === "running",
          actual: st.actual,
          health: st.health,
        };
      },
      pauseGotrue: async (ref) => {
        await this.pauseGotrue(ref);
      },
      repairOrRestartGotrue: async (ref, mode) => {
        if (mode === "restart") await this.restartGotrue(ref);
        else await this.resumeGotrue(ref);
      },
      observeDataPlane: async (ref, projectConfig): Promise<ObservedDataPlaneHealth> => {
        const cfg = recordValue(projectConfig);
        const configured =
          config.dataPlaneEnabled
          || Boolean(resolveDataPlanePort(cfg))
          || resolveActiveDataPlane(cfg) === "dataplane";
        if (!configured) {
          return { configured: false, desired: "stopped", actual: "stopped", health: "unknown" };
        }
        const dp = await this.dataPlane.status(ref, { persistObservation: false });
        return {
          configured: dp.provisioned,
          desired: dp.desired,
          actual: dp.actual,
          health: dp.health,
          activeDataPlane: dp.active_data_plane,
        };
      },
      controlDataPlane: async (ref: string, action: "start" | "restart" | "stop") => {
        if (action === "start") await this.dataPlane.start(ref);
        else if (action === "restart") await this.dataPlane.restart(ref);
        else await this.dataPlane.stop(ref);
      },
    }, options);
  }

  async reconcileInactiveRuntimes(): Promise<{
    checked: number;
    stopped: number;
    started: number;
    updated: number;
    errors: number;
  }> {
    const report = await this.reconcileTenantRuntimes({
      components: ["postrust", "gotrue"],
      dryRun: false,
      forceRestart: false,
      canaryCount: 1,
      concurrency: 1,
      soakMs: 0,
      maxFailures: 1,
    });
    return {
      checked: report.checked,
      stopped: report.stopped,
      started: report.started,
      updated: report.updated,
      errors: report.errors,
    };
  }

  async updateOAuthConfig(
    ref: string,
    provider: OAuthProvider,
    providerConfig: OAuthProviderConfig,
  ): Promise<void> {
    return tenantOAuthService.updateOAuthConfig(ref, provider, providerConfig);
  }

  async removeOAuthConfig(ref: string, provider: OAuthProvider): Promise<void> {
    return tenantOAuthService.removeOAuthConfig(ref, provider);
  }

  async updateGoTrueCustomOAuth(
    ref: string,
    customCfg: Parameters<typeof tenantOAuthService.updateGoTrueCustomOAuth>[1],
  ): Promise<void> {
    return tenantOAuthService.updateGoTrueCustomOAuth(ref, customCfg);
  }
}
