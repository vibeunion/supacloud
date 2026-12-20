import { existsSync, readFileSync } from "node:fs";
import { isIP } from "node:net";

const MANAGEMENT_API_ENV = process.env["SUPACLOUD_MANAGEMENT_ENV_FILE"]
  ?? "/etc/supabase/management-api.env";
const LOCAL_ENV = process.env["SUPACLOUD_LOCAL_ENV_FILE"] ?? ".env";
const LEGACY_CONFIG_ENV = process.env["SUPACLOUD_LEGACY_CONFIG_ENV_FILE"]
  ?? "/opt/supacloud/config.env";

// Tracks values injected by config files so install.ts can distinguish an
// operator's explicit process environment from runtime values loaded here.
export const loadedConfigFileEnvKeys = new Set<string>();

function loadEnvFile(filePath: string): void {
  if (!existsSync(filePath)) {
    return;
  }

  const content = readFileSync(filePath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }

    const separatorIndex = line.indexOf("=");
    if (separatorIndex === -1) {
      continue;
    }

    const key = line.slice(0, separatorIndex).trim();
    if (!key || process.env[key] !== undefined) {
      continue;
    }

    let value = line.slice(separatorIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    process.env[key] = value;
    loadedConfigFileEnvKeys.add(key);
  }
}

const hasManagementRuntimeEnv = existsSync(MANAGEMENT_API_ENV);
loadEnvFile(MANAGEMENT_API_ENV);

// The tracked repository config.env is never a production runtime source by
// default. Legacy loading is explicit and cannot overwrite management env or
// process-level values because loadEnvFile only fills undefined keys.
if (process.env["SUPACLOUD_LOAD_LEGACY_CONFIG_ENV"] === "true") {
  loadEnvFile(LEGACY_CONFIG_ENV);
}

const runtimeNodeEnv = process.env["NODE_ENV"]
  ?? process.env["BUN_ENV"]
  ?? (hasManagementRuntimeEnv ? "production" : "development");
process.env["NODE_ENV"] ??= runtimeNodeEnv;
if (runtimeNodeEnv === "development" || runtimeNodeEnv === "test") {
  loadEnvFile(LOCAL_ENV);
}

export type GatewayTlsIssuer = "acme" | "internal";

export interface Config {
  port: number;
  maxRequestBodySize: number;
  nodeEnv: string;
  databaseUrl: string;
  isGithubActions: boolean;
  jwtSecret: string;
  jwtIssuer: string;
  jwtEnabled: boolean;
  baseDomain: string;
  dashboardUsername: string;
  dashboardPassword: string;
  studioUsername: string;
  studioPassword: string;
  studioInternal: string;
  supacloudApiUrl: string;
  s3Endpoint: string;
  s3Region: string;
  storageType: string;
  storageMountPoint: string;
  imageTransformUrl: string;
  gatewayProvider: "pingap";
  gatewayAdminUrl: string;
  gatewayAdminToken: string;
  gatewayConfigPath: string;
  gatewayStateDir: string;
  gatewayBinaryPath: string;
  gatewayTlsBlockedDomains: string[];
  gatewayTlsIssuer: GatewayTlsIssuer;
  grafanaUrl: string;
  victoriaMetricsUrl: string;
  realtimeEngine: string;
  realtimeAdminUrl: string;
  realtimeApiSecret: string;
  realtimeContainerEnvFile: string;
  managementApiInternal: string;
  storageSigningSecret: string;
  scriptsPath: string;
  pigstyPath: string;
  tenantConfigDir: string;
  pgredisEngine: "rust";
  pgredisTenantConfigDir: string;
  pgredisTenantConfigOwner: string;
  pgredisRuntimeInternalUrl: string;
  pgredisRuntimeInternalToken: string;
  pgredisRuntimeInternalTimeoutMs: number;
  mqttEnabled: boolean;
  mqttProvider: "rabbitmq";
  mqttBrokerUrl: string;
  mqttBrokerUsername: string;
  mqttBrokerPassword: string;
  edgeFunctionsDir: string;
  logsEnabled: boolean;
  logCollectorJournalEnabled: boolean;
  logCollectorEngine: "internal";
  victoriaLogsUrl: string;
  logCollectorStateDir: string;
  homePath: string;
  masterToken: string;
  logLevel: string;
  dockerHostIp: string;
  pgHost: string;
  pgPort: number;
  pgUser: string;
  pgPassword: string;
  pgDatabase: string;
  pgDataDir: string;
  jitDatabaseGatewayBindHost: string;
  jitDatabaseGatewayPublicHost: string;
  jitDatabaseGatewayPortRange: string;
  jitDatabaseGatewayEngine: "rust" | "internal";
  jitDatabaseGatewayControlUrl: string;
  jitDatabaseGatewayControlToken: string;
  minDiskGb: number;
  postrustBin: string;
  postrustRts: string;
  postrustMemoryMax: string;
  postrustCpuWeight: number;
  postrustDbPool: number;
  postrustDbPoolAcquisitionTimeout: number;
  postrustDbPreparedStatements: boolean;
  gotrueDbPool: number;
  managementDbPool: number;
  managementProjectDbPool: number;
  managementProjectRoleDbPool: number;
  managementProjectPoolCacheSize: number;
  gotrueBin: string;
  pgrstPortBase: number;
  dataPlaneEnabled: boolean;
  dataPlaneRuntimeDir: string;
  dataPlanePortBase: number;
  dataPlaneDbPool: number;
  dataPlaneMemoryMax: string;
  dataPlaneCpuWeight: number;
  dataPlaneEntrypoint: string;
  dataPlaneBunBin: string;
  gotruePortBase: number;
  /** Optional project ref that exclusively owns the local GoTrue runtime. */
  authRuntimeOwnerRef: string;
  portRange: string;
  applicationRuntimePortRange: string;
  gotrueSmtpAdminEmail: string;
  gotrueSmtpHost: string;
  gotrueSmtpUser: string;
  gotrueSmtpPass: string;
  poolerHost: string;
  poolerPort: number;
  rateLimitTier: string;
  rateLimitPasswordPerMinute: number;
  rateLimitSignupPerMinute: number;
  rateLimitRefreshPerMinute: number;
  rateLimitApiPerMinute: number;
  corsOrigins: string;
  dbAllowedCidrs: string;
  dbAllowedCidrsV6: string;
  containerRuntime: string;
  supacloudAnsibleArgs: string;
  enableSsl: boolean;
  acmeClient: string;
  legoBin: string;
  acmeStateDir: string;
  acmeHttpWebroot: string;
  llmApiKey: string;
  llmEndpoint: string;
  llmModel: string;
  edgeRuntimeMode: "embedded" | "external";
  edgeFunctionsCorsMode: "function" | "auto" | "permissive";
  edgeRuntimeUrl: string;
  edgeRuntimePort: number;
  edgeRuntimeInternal: string;
  edgeRuntimeBackgroundInternal: string;
  dataGatewayEngine: "rust" | "legacy-bun";
  workerSupervisorEngine: "rust" | "legacy-bun";
  rustDataGatewayEnabled: boolean;
  rustDataGatewayPort: number;
  rustDataGatewayInternal: string;
  rustOpsdPort: number;
  rustWorkerSupervisorPort: number;
  rustWorkerSupervisorInternal: string;
  rustWorkerSupervisorUdsPath: string | null;
  rustWorkerSupervisorDisableTcp: boolean;
  pgWakeProxyEngine: "rust" | "legacy-bun";
  storageDataPlanePort: number;
  storageDataPlaneInternal: string;
  edgeRuntimeMasterKey: string;
  edgeRuntimeUser: string;
  edgeRuntimeGroup: string;
  bunPath: string;
  sdkProxyTimeoutMs: number;
  restProxyTimeoutMs: number;
  secretsEncryptionKey: string;
  legacySecretsEncryptionKey: string;
  kmsProvider: "local" | "external-http";
  kmsEndpoint: string;
  kmsToken: string;
  kmsKeyId: string;
  kmsAllowPrivateEndpoint: boolean;
  supaoauthBffSigningSecret: string;
  hostedAuthPageEnabled: boolean;
  hostedAuthPageHost: string;
  hostedAuthPageRoot: string;
  platformCapabilitySecret: string;
}

function getEnv(key: string, defaultValue = ""): string {
  return process.env[key] ?? defaultValue;
}

function getPostrustEnv(key: string, defaultValue = ""): string {
  const legacyKey = key.replace(/^POSTRUST_/, "POSTGREST_");
  return getEnv(key, getEnv(legacyKey, defaultValue));
}

const DEFAULT_JWT_SECRET = "super-secret-jwt-token-with-at-least-32-characters-long";
const DEFAULT_DASHBOARD_PASSWORDS = new Set(["supabase", "supacloud", "admin", "password", "changeme"]);
const DEVELOPMENT_ENVS = new Set(["development", "test"]);
const isGithubActions = getEnv("GITHUB_ACTIONS") === "true";
const edgeRuntimePort = Number(getEnv("EDGE_RUNTIME_PORT", "9005"));
const edgeRuntimeMode = getEnv("EDGE_RUNTIME_MODE", "embedded") === "external" ? "external" : "embedded";
const edgeFunctionsCorsModeValue = getEnv("EDGE_FUNCTIONS_CORS_MODE", "auto").trim().toLowerCase();
if (!["function", "auto", "permissive"].includes(edgeFunctionsCorsModeValue)) {
  throw new Error("EDGE_FUNCTIONS_CORS_MODE must be function, auto, or permissive");
}
const edgeFunctionsCorsMode = edgeFunctionsCorsModeValue as "function" | "auto" | "permissive";
const storageType = getEnv("S3_STORAGE_TYPE", getEnv("STORAGE_TYPE", "juicefs")).trim().toLowerCase();
const defaultS3Endpoint = isGithubActions ? "http://127.0.0.1:9000" : "http://localhost:9000";
const s3Endpoint = storageType === "external"
  ? getEnv("EXTERNAL_S3_ENDPOINT", getEnv("S3_ENDPOINT", defaultS3Endpoint))
  : getEnv("S3_ENDPOINT", defaultS3Endpoint);
const s3Region = storageType === "external"
  ? getEnv("EXTERNAL_S3_REGION", getEnv("S3_REGION", "us-east-1"))
  : getEnv("S3_REGION", "us-east-1");
const dashboardUsername = getEnv("DASHBOARD_USERNAME", getEnv("STUDIO_USERNAME", "admin"));
const dashboardPassword = getEnv("DASHBOARD_PASSWORD", getEnv("STUDIO_PASSWORD", "supabase"));
const port = Number(getEnv("PORT", "9090"));
const pgHost = getEnv("PG_HOST", "127.0.0.1");
const pgPort = Number(getEnv("PG_PORT", "5432"));
const pgUser = getEnv("PG_USER", "postgres");
const rawPgPassword = getEnv("PGPASSWORD");
const pgPassword = rawPgPassword === "" ? getEnv("PG_PASSWORD", "postgres") : rawPgPassword;
const pgDatabase = getEnv("PG_DATABASE", "postgres");
const edgeRuntimeInternal = getEnv("EDGE_RUNTIME_INTERNAL", `127.0.0.1:${edgeRuntimePort}`);
const storageDataPlanePort = Number(getEnv("STORAGE_DATA_PLANE_PORT", "9108"));
const storageDataPlaneInternal = getEnv(
  "STORAGE_DATA_PLANE_INTERNAL",
  `127.0.0.1:${storageDataPlanePort}`,
);
const rustDataGatewayPort = Number(getEnv("DATA_GATEWAY_PORT", "9112"));
const rustDataGatewayInternal = getEnv("DATA_GATEWAY_INTERNAL", `127.0.0.1:${rustDataGatewayPort}`);
const rustOpsdPort = Number(getEnv("OPSD_PORT", "9110"));
const rustWorkerSupervisorPort = Number(getEnv("WORKER_SUPERVISOR_PORT", "9114"));
const rustWorkerSupervisorInternal = getEnv(
  "WORKER_SUPERVISOR_INTERNAL",
  `127.0.0.1:${rustWorkerSupervisorPort}`,
);
const rustWorkerSupervisorDisableTcp = /^(?:1|true|yes|on)$/i.test(
  getEnv("WORKER_SUPERVISOR_DISABLE_TCP", "").trim(),
);
const rawWorkerSupervisorUdsPath = getEnv("WORKER_SUPERVISOR_UDS_PATH", "").trim();
const rustWorkerSupervisorUdsPath: string | null = /^(?:0|false|off|none|disabled)$/i.test(
  rawWorkerSupervisorUdsPath,
)
  ? null
  : rawWorkerSupervisorUdsPath.length > 0
    ? rawWorkerSupervisorUdsPath
    : "/run/supacloud/worker-supervisor.sock";
const rawDataGatewayEngine = getEnv("SUPACLOUD_DATA_GATEWAY_ENGINE", "").trim().toLowerCase();
const legacyDataGatewayRollback =
  rawDataGatewayEngine === "legacy-bun"
  || getEnv("SUPACLOUD_RUST_DATA_GATEWAY_ENABLED") === "false"
  || getEnv("SUPACLOUD_RUST_DATA_GATEWAY_ENABLED") === "0";
const dataGatewayEngine: "rust" | "legacy-bun" = legacyDataGatewayRollback ? "legacy-bun" : "rust";
const rawWorkerSupervisorEngine = getEnv("SUPACLOUD_WORKER_SUPERVISOR_ENGINE", "").trim().toLowerCase();
const workerSupervisorEngine: "rust" | "legacy-bun" =
  rawWorkerSupervisorEngine === "legacy-bun"
  || rawWorkerSupervisorEngine === "bun"
  || legacyDataGatewayRollback
    ? "legacy-bun"
    : "rust";
const pgredisEngine = "rust" as const;
const jitDatabaseGatewayEngine: "rust" | "internal" =
  getEnv("JIT_DATABASE_GATEWAY_ENGINE", "rust") === "internal" ? "internal" : "rust";
const rawPgWakeProxyEngine = getEnv("SUPACLOUD_PG_WAKE_PROXY_ENGINE", "").trim().toLowerCase();
const pgWakeProxyEngine: "rust" | "legacy-bun" =
  rawPgWakeProxyEngine === "legacy-bun" || jitDatabaseGatewayEngine === "internal" ? "legacy-bun" : "rust";
const defaultPgredisRuntimeInternalUrl = `http://${rustDataGatewayInternal}`;
const dockerHostIp = getEnv("DOCKER_HOST_IP").trim()
  || getEnv("INTERNAL_IP").trim()
  || "127.0.0.1";

// A private listen address indicates the common single-node LAN setup. Public
// deployments behind NAT can explicitly force ACME with SUPACLOUD_GATEWAY_TLS_ISSUER.
function isPrivateNetworkAddress(address: string): boolean {
  const normalized = address.trim().toLowerCase();
  if (normalized === "localhost" || normalized === "::1") return true;

  const addressFamily = isIP(normalized);
  if (addressFamily === 4) {
    const parts = normalized.split(".").map(Number);
    const first = parts[0];
    const second = parts[1];
    if (first === undefined || second === undefined) return false;
    return first === 10
      || first === 127
      || (first === 172 && second >= 16 && second <= 31)
      || (first === 192 && second === 168)
      || (first === 169 && second === 254);
  }
  if (addressFamily !== 6) return false;

  const firstHextetText = normalized.split(":")[0];
  if (firstHextetText === undefined || firstHextetText === "") return false;
  const firstHextet = Number.parseInt(firstHextetText, 16);
  return (firstHextet & 0xfe00) === 0xfc00 || (firstHextet & 0xffc0) === 0xfe80;
}

function resolveGatewayTlsIssuer(explicitIssuer: string, listenAddress: string): GatewayTlsIssuer {
  const normalizedIssuer = explicitIssuer.trim().toLowerCase();
  if (normalizedIssuer === "acme" || normalizedIssuer === "internal") return normalizedIssuer;
  if (normalizedIssuer) {
    throw new Error('Invalid SUPACLOUD_GATEWAY_TLS_ISSUER. Expected "acme" or "internal".');
  }
  return isPrivateNetworkAddress(listenAddress) ? "internal" : "acme";
}

function parseConfiguredByteSetting(raw: string | undefined): number | null {
  if (!raw || !raw.trim()) return null;
  const match = raw.trim().match(/^(\d+(?:\.\d+)?)\s*(b|bytes?|kb|kib|mb|mib|gb|gib|tb|tib)?$/i);
  if (!match || !match[1]) return null;
  const amount = Number.parseFloat(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const unit = (match[2] || "bytes").toLowerCase();
  const multiplier =
    unit === "kb" || unit === "kib"
      ? 1024
      : unit === "mb" || unit === "mib"
        ? 1024 ** 2
        : unit === "gb" || unit === "gib"
          ? 1024 ** 3
          : unit === "tb" || unit === "tib"
            ? 1024 ** 4
            : 1;
  const bytes = Math.floor(amount * multiplier);
  return Number.isFinite(bytes) && bytes > 0 && bytes <= Number.MAX_SAFE_INTEGER ? bytes : null;
}

function resolveDefaultMaxRequestBodySize(): number {
  const explicitRaw = process.env["MANAGEMENT_API_MAX_REQUEST_BODY_SIZE"];
  if (explicitRaw !== undefined && explicitRaw.trim() !== "") {
    return Number(explicitRaw);
  }
  const defaultStorageCeiling = 1024 * 1024 * 1024;
  const multipartHeadroomBytes = 2 * 1024 * 1024;
  const configuredStorageMax = parseConfiguredByteSetting(process.env["STORAGE_UPLOAD_MAX_BYTES"]);
  return Math.max(defaultStorageCeiling, configuredStorageMax ?? 0) + multipartHeadroomBytes;
}

export const config: Config = {
  port,
  maxRequestBodySize: resolveDefaultMaxRequestBodySize(),
  databaseUrl: getEnv("DATABASE_URL", "postgresql://postgres:postgres@localhost:5432/postgres"),
  nodeEnv: getEnv("NODE_ENV", runtimeNodeEnv),
  isGithubActions,

  jwtSecret: getEnv("JWT_SECRET", getEnv("SUPACLOUD_JWT_SECRET", DEFAULT_JWT_SECRET)),
  jwtIssuer: getEnv("JWT_ISSUER", "supacloud"),
  jwtEnabled: getEnv("JWT_ENABLED", "false") === "true",
  baseDomain: getEnv("BASE_DOMAIN", "example.com"),
  dashboardUsername,
  dashboardPassword,
  studioUsername: getEnv("STUDIO_USERNAME", dashboardUsername),
  studioPassword: getEnv("STUDIO_PASSWORD", dashboardPassword),
  studioInternal: getEnv("STUDIO_INTERNAL", "127.0.0.1:3000"),
  supacloudApiUrl: getEnv("SUPACLOUD_API_URL", `http://${getEnv("MANAGEMENT_API_INTERNAL", `127.0.0.1:${port}`)}`),

  s3Endpoint,
  s3Region,
  storageType,
  storageMountPoint: getEnv("STORAGE_MOUNT_POINT", "/data/storage"),

  imageTransformUrl: getEnv("IMAGE_TRANSFORM_URL", "http://127.0.0.1:9010"),
  gatewayProvider: "pingap",
  gatewayAdminUrl: getEnv(
    "SUPACLOUD_GATEWAY_ADMIN_URL",
    getEnv("PINGAP_ADMIN_URL", "http://127.0.0.1:2019"),
  ),
  gatewayAdminToken: getEnv("SUPACLOUD_GATEWAY_ADMIN_TOKEN", getEnv("PINGAP_ADMIN_TOKEN", "")),
  gatewayConfigPath: getEnv(
    "SUPACLOUD_GATEWAY_CONFIG_PATH",
    getEnv(
      "PINGAP_CONF",
      process.env["NODE_ENV"] === "test" || process.env["BUN_ENV"] === "test"
        ? "/tmp/supacloud-pingap-test/pingap.toml"
        : "/etc/supacloud/pingap/pingap.toml",
    ),
  ),
  gatewayStateDir: getEnv(
    "SUPACLOUD_GATEWAY_STATE_DIR",
    getEnv(
      "PINGAP_STATE_DIR",
      process.env["NODE_ENV"] === "test" || process.env["BUN_ENV"] === "test"
        ? "/tmp/supacloud-pingap-test/state"
        : "/var/lib/supacloud/pingap",
    ),
  ),
  gatewayBinaryPath: getEnv(
    "SUPACLOUD_GATEWAY_BINARY_PATH",
    getEnv("PINGAP_BINARY_PATH", "/usr/local/bin/supacloud-edge-gateway"),
  ),
  gatewayTlsBlockedDomains: getEnv(
    "SUPACLOUD_GATEWAY_TLS_BLOCKED_DOMAINS",
    "localhost,*.localhost,*.local,*.internal,*.supacloud.local,*.supacloud.internal,*.nip.io,*.sslip.io",
  )
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
  gatewayTlsIssuer: resolveGatewayTlsIssuer(
    getEnv("SUPACLOUD_GATEWAY_TLS_ISSUER"),
    dockerHostIp,
  ),
  grafanaUrl: getEnv("GRAFANA_URL", "http://127.0.0.1:3000/grafana"),
  victoriaMetricsUrl: getEnv("VICTORIAMETRICS_URL", "http://127.0.0.1:8428"),
  realtimeEngine: getEnv("SUPACLOUD_REALTIME_ENGINE", "rust"),
  realtimeAdminUrl: getEnv("REALTIME_ADMIN_URL", "http://127.0.0.1:4000"),
  realtimeApiSecret: getEnv("REALTIME_API_SECRET", ""),
  realtimeContainerEnvFile: getEnv(
    "SUPACLOUD_REALTIME_CONTAINER_ENV_FILE",
    "/etc/supabase/realtime-container.env",
  ),
  managementApiInternal: getEnv("MANAGEMENT_API_INTERNAL", `127.0.0.1:${port}`),
  storageSigningSecret: getEnv("STORAGE_SIGNING_SECRET", ""),

  scriptsPath: getEnv("SCRIPTS_PATH", "/opt/supacloud/scripts/lib"),
  pigstyPath: getEnv("PIGSTY_PATH", "/root/pigsty"),
  tenantConfigDir: getEnv("TENANT_CONFIG_DIR", "/etc/supabase/tenants"),
  pgredisTenantConfigDir: getEnv("PGREDIS_TENANT_CONFIG_DIR", "/etc/supabase/pgredis-tenants"),
  pgredisTenantConfigOwner: getEnv("PGREDIS_TENANT_CONFIG_OWNER", ""),
  pgredisRuntimeInternalUrl: getEnv("PGREDIS_RUNTIME_INTERNAL_URL", defaultPgredisRuntimeInternalUrl),
  pgredisRuntimeInternalToken: getEnv("PGREDIS_RUNTIME_INTERNAL_TOKEN", ""),
  pgredisRuntimeInternalTimeoutMs: Number(getEnv("PGREDIS_RUNTIME_INTERNAL_TIMEOUT_MS", "5000")),
  mqttEnabled: getEnv("MQTT_ENABLED", "false") === "true",
  mqttProvider: (() => {
    const provider = getEnv("MQTT_PROVIDER", "rabbitmq");
    if (provider !== "rabbitmq") {
      throw new Error('Unsupported MQTT_PROVIDER. Only "rabbitmq" is currently available.');
    }
    return provider as "rabbitmq";
  })(),
  mqttBrokerUrl: getEnv("MQTT_BROKER_URL", "mqtt://127.0.0.1:1883"),
  mqttBrokerUsername: getEnv("MQTT_BROKER_USERNAME", ""),
  mqttBrokerPassword: getEnv("MQTT_BROKER_PASSWORD", ""),
  edgeFunctionsDir: getEnv("EDGE_FUNCTIONS_DIR", "/opt/supacloud/functions"),
  logsEnabled: getEnv("SUPACLOUD_LOGS_ENABLED", "true") === "true",
  logCollectorJournalEnabled: getEnv("SUPACLOUD_LOG_COLLECTOR_JOURNAL_ENABLED", "true") === "true",
  logCollectorEngine: "internal" as const,
  victoriaLogsUrl: getEnv("VICTORIALOGS_URL", "http://127.0.0.1:9428"),
  logCollectorStateDir: getEnv("SUPACLOUD_LOG_COLLECTOR_STATE_DIR", "/var/lib/supacloud/log-collector"),
  homePath: getEnv("HOME", "/root"),
  masterToken: getEnv(
    "MASTER_TOKEN",
    process.env["NODE_ENV"] === "test" || process.env["BUN_ENV"] === "test"
      ? "dev-master-token"
      : "",
  ),
  logLevel: getEnv("LOG_LEVEL", "info"),
  dockerHostIp,

  pgHost,
  pgPort,
  pgUser,
  pgPassword,
  pgDatabase,
  pgDataDir: getEnv("PG_DATA_DIR", "/var/lib/pgsql/data"),
  jitDatabaseGatewayBindHost: getEnv("JIT_DATABASE_GATEWAY_BIND_HOST", "::"),
  jitDatabaseGatewayPublicHost: getEnv("JIT_DATABASE_GATEWAY_PUBLIC_HOST", pgHost),
  jitDatabaseGatewayPortRange: getEnv("JIT_DATABASE_GATEWAY_PORT_RANGE", "6600-6699"),
  jitDatabaseGatewayEngine,
  jitDatabaseGatewayControlUrl: getEnv("JIT_DATABASE_GATEWAY_CONTROL_URL", "http://127.0.0.1:9012"),
  jitDatabaseGatewayControlToken: getEnv("JIT_DATABASE_GATEWAY_CONTROL_TOKEN", ""),
  minDiskGb: Number(getEnv("MIN_DISK_GB", "10")),
  postrustBin: getPostrustEnv("POSTRUST_BIN", "/usr/local/bin/postrust"),
  postrustRts: getPostrustEnv("POSTRUST_RTS", "-N1 -M256m -I0.5 -A4m"),
  postrustMemoryMax: getPostrustEnv("POSTRUST_MEMORY_MAX", "384M"),
  postrustCpuWeight: Number(getPostrustEnv("POSTRUST_CPU_WEIGHT", "40")),
  postrustDbPool: Number(getPostrustEnv("POSTRUST_DB_POOL", "5")),
  postrustDbPoolAcquisitionTimeout: Number(getPostrustEnv("POSTRUST_DB_POOL_ACQUISITION_TIMEOUT", "10")),
  postrustDbPreparedStatements: getPostrustEnv("POSTRUST_DB_PREPARED_STATEMENTS", "true") === "true",
  gotrueDbPool: Number(getEnv("GOTRUE_DB_MAX_POOL_SIZE", "2")),
  managementDbPool: Number(getEnv("MANAGEMENT_DB_POOL", "5")),
  managementProjectDbPool: Number(getEnv("MANAGEMENT_PROJECT_DB_POOL", "2")),
  managementProjectRoleDbPool: Number(getEnv("MANAGEMENT_PROJECT_ROLE_DB_POOL", "1")),
  managementProjectPoolCacheSize: Number(getEnv("MANAGEMENT_PROJECT_POOL_CACHE_SIZE", "5")),
  gotrueBin: getEnv("GOTRUE_BIN", "/usr/local/bin/gotrue"),
  pgrstPortBase: Number(getEnv("PGRST_PORT_BASE", "3100")),
  dataPlaneEnabled: getEnv("DATA_PLANE_ENABLED", "false").trim().toLowerCase() === "true",
  dataPlaneRuntimeDir: getEnv("DATA_PLANE_RUNTIME_DIR", "/etc/supacloud/dataplane"),
  dataPlanePortBase: Number(getEnv("DATA_PLANE_PORT_BASE", "3400")),
  dataPlaneDbPool: Number(getEnv("DATA_PLANE_DB_POOL", String(Number(getPostrustEnv("POSTRUST_DB_POOL", "5"))))),
  dataPlaneMemoryMax: getEnv("DATA_PLANE_MEMORY_MAX", "512M"),
  dataPlaneCpuWeight: Number(getEnv("DATA_PLANE_CPU_WEIGHT", "40")),
  dataPlaneEntrypoint: getEnv("DATA_PLANE_ENTRYPOINT", "/usr/local/libexec/supacloud/dataplane-main.js"),
  dataPlaneBunBin: getEnv("DATA_PLANE_BUN_BIN", "/usr/local/bin/bun"),
  gotruePortBase: Number(getEnv("GOTRUE_PORT_BASE", "3200")),
  authRuntimeOwnerRef: getEnv("SUPACLOUD_AUTH_RUNTIME_OWNER_REF", "").trim(),
  portRange: getEnv("PORT_RANGE", "3100-3299"),
  applicationRuntimePortRange: getEnv("SUPACLOUD_APPLICATION_PORT_RANGE", "20000-29999"),
  gotrueSmtpAdminEmail: getEnv("GOTRUE_SMTP_ADMIN_EMAIL", ""),
  gotrueSmtpHost: getEnv("GOTRUE_SMTP_HOST", ""),
  gotrueSmtpUser: getEnv("GOTRUE_SMTP_USER", ""),
  gotrueSmtpPass: getEnv("GOTRUE_SMTP_PASS", ""),
  poolerHost: getEnv("POOLER_HOST", pgHost),
  poolerPort: Number(getEnv("POOLER_PORT", "6543")),
  rateLimitTier: getEnv("RATE_LIMIT_TIER", ""),
  rateLimitPasswordPerMinute: Number(getEnv("SUPACLOUD_RATE_LIMIT_PASSWORD_PER_MINUTE", "10")),
  rateLimitSignupPerMinute: Number(getEnv("SUPACLOUD_RATE_LIMIT_SIGNUP_PER_MINUTE", "5")),
  rateLimitRefreshPerMinute: Number(getEnv("SUPACLOUD_RATE_LIMIT_REFRESH_PER_MINUTE", "120")),
  rateLimitApiPerMinute: Number(getEnv("SUPACLOUD_RATE_LIMIT_API_PER_MINUTE", "100")),
  corsOrigins: getEnv("CORS_ORIGINS", ""),
  dbAllowedCidrs: getEnv("DB_ALLOWED_CIDRS", ""),
  dbAllowedCidrsV6: getEnv("DB_ALLOWED_CIDRS_V6", ""),
  containerRuntime: getEnv("CONTAINER_RUNTIME", "podman"),
  supacloudAnsibleArgs: getEnv("SUPACLOUD_ANSIBLE_ARGS", ""),
  enableSsl: getEnv("ENABLE_SSL", "true") !== "false",
  acmeClient: getEnv("ACME_CLIENT", "lego"),
  legoBin: getEnv("LEGO_BIN", "lego"),
  acmeStateDir: getEnv("ACME_STATE_DIR", "/var/lib/supacloud/lego"),
  acmeHttpWebroot: getEnv("ACME_HTTP_WEBROOT", "/var/lib/supacloud/acme-challenges"),
  llmApiKey: getEnv("LLM_API_KEY", ""),
  llmEndpoint: getEnv("LLM_ENDPOINT", "https://api.openai.com/v1/chat/completions"),
  llmModel: getEnv("LLM_MODEL", "gpt-4o-mini"),

  edgeRuntimeMode,
  edgeFunctionsCorsMode,
  edgeRuntimeUrl: getEnv("EDGE_RUNTIME_URL", `http://127.0.0.1:${edgeRuntimePort}`),
  edgeRuntimePort,
  edgeRuntimeInternal,
  edgeRuntimeBackgroundInternal: getEnv("EDGE_RUNTIME_BACKGROUND_INTERNAL", edgeRuntimeInternal),
  pgredisEngine,
  dataGatewayEngine,
  rustDataGatewayEnabled: dataGatewayEngine === "rust",
  workerSupervisorEngine,
  rustDataGatewayPort,
  rustDataGatewayInternal,
  rustOpsdPort,
  rustWorkerSupervisorPort,
  rustWorkerSupervisorInternal,
  rustWorkerSupervisorUdsPath,
  rustWorkerSupervisorDisableTcp,
  pgWakeProxyEngine,
  storageDataPlanePort,
  storageDataPlaneInternal,
  edgeRuntimeMasterKey: getEnv(
    "EDGE_RUNTIME_MASTER_KEY",
    getEnv(
      "MASTER_TOKEN",
      process.env["NODE_ENV"] === "test" || process.env["BUN_ENV"] === "test"
        ? "dev-master-token"
        : "",
    ),
  ),
  edgeRuntimeUser: getEnv("EDGE_RUNTIME_USER", process.platform === "linux" ? "supacloud-edge" : "").trim(),
  edgeRuntimeGroup: getEnv("EDGE_RUNTIME_GROUP", process.platform === "linux" ? "supacloud-edge" : "").trim(),
  bunPath: getEnv("BUN_PATH", "bun"),
  sdkProxyTimeoutMs: Number(getEnv("SDK_PROXY_TIMEOUT_MS", "30000")),
  restProxyTimeoutMs: Number(getEnv("REST_PROXY_TIMEOUT_MS", "300000")),
  secretsEncryptionKey: getEnv(
    "SECRETS_ENCRYPTION_KEY",
    process.env["NODE_ENV"] === "test" || process.env["BUN_ENV"] === "test"
      ? "dev-secrets-encryption-key-change-me"
      : "",
  ),
  legacySecretsEncryptionKey: getEnv("LEGACY_SECRETS_ENCRYPTION_KEY"),
  kmsProvider: (getEnv("SUPACLOUD_KMS_PROVIDER", "local").trim() === "external-http" ? "external-http" : "local") as "local" | "external-http",
  kmsEndpoint: getEnv("SUPACLOUD_KMS_ENDPOINT", "").trim(),
  kmsToken: getEnv("SUPACLOUD_KMS_TOKEN", ""),
  kmsKeyId: getEnv("SUPACLOUD_KMS_KEY_ID", "supacloud-master-v1").trim() || "supacloud-master-v1",
  kmsAllowPrivateEndpoint: getEnv("SUPACLOUD_KMS_ALLOW_PRIVATE", "false") === "true",
  supaoauthBffSigningSecret: getEnv(
    "SUPAOAUTH_BFF_SIGNING_SECRET",
    process.env["NODE_ENV"] === "test" || process.env["BUN_ENV"] === "test"
      ? "dev-supaoauth-bff-signing-secret-change-me"
      : "",
  ),

  hostedAuthPageEnabled: getEnv("HOSTED_AUTH_PAGE_ENABLED", getEnv("SUPAUTH_HOSTED_LOGIN_ENABLED", "false")) === "true",
  hostedAuthPageHost: getEnv("HOSTED_AUTH_PAGE_HOST", getEnv("SUPAUTH_HOSTED_LOGIN_HOST", "")),
  hostedAuthPageRoot: getEnv("HOSTED_AUTH_PAGE_ROOT", getEnv("SUPAUTH_HOSTED_LOGIN_PAGE_ROOT", "")),
  platformCapabilitySecret: getEnv(
    "SUPACLOUD_PLATFORM_CAPABILITY_SECRET",
    getEnv(
      "PLATFORM_CAPABILITY_SECRET",
      getEnv(
        "EDGE_RUNTIME_MASTER_KEY",
        getEnv(
          "MASTER_TOKEN",
          process.env["NODE_ENV"] === "test" || process.env["BUN_ENV"] === "test"
            ? "dev-master-token"
            : "",
        ),
      ),
    ),
  ),
};

function validateConfig() {
  if (!config.databaseUrl || !/^postgres(?:ql)?:\/\//.test(config.databaseUrl)) {
    throw new Error("Invalid or missing DATABASE_URL configuration. Must be a valid postgres DSN string.");
  }
  if (!Number.isFinite(config.maxRequestBodySize) || config.maxRequestBodySize <= 0) {
    throw new Error("Invalid MANAGEMENT_API_MAX_REQUEST_BODY_SIZE configuration. Must be a positive integer.");
  }
  if (!Number.isFinite(config.sdkProxyTimeoutMs) || config.sdkProxyTimeoutMs <= 0) {
    throw new Error("Invalid SDK_PROXY_TIMEOUT_MS configuration. Must be a positive integer.");
  }
  if (!Number.isFinite(config.restProxyTimeoutMs) || config.restProxyTimeoutMs <= 0) {
    throw new Error("Invalid REST_PROXY_TIMEOUT_MS configuration. Must be a positive integer.");
  }
  if (!Number.isInteger(config.storageDataPlanePort) || config.storageDataPlanePort <= 0 || config.storageDataPlanePort > 65535) {
    throw new Error("Invalid STORAGE_DATA_PLANE_PORT configuration. Must be a TCP port.");
  }
  if (!Number.isInteger(config.rustDataGatewayPort) || config.rustDataGatewayPort <= 0 || config.rustDataGatewayPort > 65535) {
    throw new Error("Invalid DATA_GATEWAY_PORT configuration. Must be a TCP port.");
  }
  if (!Number.isInteger(config.rustWorkerSupervisorPort) || config.rustWorkerSupervisorPort <= 0 || config.rustWorkerSupervisorPort > 65535) {
    throw new Error("Invalid WORKER_SUPERVISOR_PORT configuration. Must be a TCP port.");
  }
  if (!Number.isInteger(config.postrustDbPool) || config.postrustDbPool <= 0) {
    throw new Error("Invalid POSTRUST_DB_POOL configuration. Must be a positive integer.");
  }
  if (!Number.isInteger(config.postrustDbPoolAcquisitionTimeout) || config.postrustDbPoolAcquisitionTimeout <= 0) {
    throw new Error("Invalid POSTRUST_DB_POOL_ACQUISITION_TIMEOUT configuration. Must be a positive integer.");
  }
  if (!Number.isInteger(config.gotrueDbPool) || config.gotrueDbPool <= 0) {
    throw new Error("Invalid GOTRUE_DB_MAX_POOL_SIZE configuration. Must be a positive integer.");
  }
  if (!Number.isInteger(config.managementDbPool) || config.managementDbPool <= 0) {
    throw new Error("Invalid MANAGEMENT_DB_POOL configuration. Must be a positive integer.");
  }
  if (!Number.isInteger(config.managementProjectDbPool) || config.managementProjectDbPool <= 0) {
    throw new Error("Invalid MANAGEMENT_PROJECT_DB_POOL configuration. Must be a positive integer.");
  }
  if (!Number.isInteger(config.managementProjectRoleDbPool) || config.managementProjectRoleDbPool <= 0) {
    throw new Error("Invalid MANAGEMENT_PROJECT_ROLE_DB_POOL configuration. Must be a positive integer.");
  }
  if (!Number.isInteger(config.managementProjectPoolCacheSize) || config.managementProjectPoolCacheSize <= 0) {
    throw new Error("Invalid MANAGEMENT_PROJECT_POOL_CACHE_SIZE configuration. Must be a positive integer.");
  }
  if (config.mqttEnabled) {
    if (!/^mqtts?:\/\/[^\s/]+(?::\d{1,5})?$/.test(config.mqttBrokerUrl)) {
      throw new Error("Invalid MQTT_BROKER_URL configuration. Expected an mqtt:// or mqtts:// URL.");
    }
    if (!config.mqttBrokerUsername || !config.mqttBrokerPassword) {
      throw new Error("MQTT_BROKER_USERNAME and MQTT_BROKER_PASSWORD are required when MQTT_ENABLED=true.");
    }
  }
  for (const [name, limit] of [
    ["SUPACLOUD_RATE_LIMIT_PASSWORD_PER_MINUTE", config.rateLimitPasswordPerMinute],
    ["SUPACLOUD_RATE_LIMIT_SIGNUP_PER_MINUTE", config.rateLimitSignupPerMinute],
    ["SUPACLOUD_RATE_LIMIT_REFRESH_PER_MINUTE", config.rateLimitRefreshPerMinute],
    ["SUPACLOUD_RATE_LIMIT_API_PER_MINUTE", config.rateLimitApiPerMinute],
  ] as const) {
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new Error(`Invalid ${name} configuration. Must be a positive integer.`);
    }
  }

  const isDevelopment = DEVELOPMENT_ENVS.has(config.nodeEnv) || process.env["BUN_ENV"] === "test" || config.isGithubActions;
  const weakMasterToken = !config.masterToken || config.masterToken.length < 32 || config.masterToken === "dev-master-token";
  const weakJwtSecret = !config.jwtSecret || config.jwtSecret.length < 32 || config.jwtSecret === DEFAULT_JWT_SECRET;
  const weakDashboardPassword = !config.dashboardPassword || config.dashboardPassword.length < 12 || DEFAULT_DASHBOARD_PASSWORDS.has(config.dashboardPassword.toLowerCase());
  const weakSecretsEncryptionKey = !config.secretsEncryptionKey
    || config.secretsEncryptionKey.length < 32
    || config.secretsEncryptionKey === "dev-master-token"
    || config.secretsEncryptionKey === config.masterToken;
  const invalidLegacyEncryptionKey = Boolean(config.legacySecretsEncryptionKey)
    && (config.legacySecretsEncryptionKey.length < 32
      || config.legacySecretsEncryptionKey === config.secretsEncryptionKey);
  const weakBffSigningSecret = !config.supaoauthBffSigningSecret
    || config.supaoauthBffSigningSecret.length < 32
    || config.supaoauthBffSigningSecret === config.masterToken
    || config.supaoauthBffSigningSecret === config.secretsEncryptionKey
    || config.supaoauthBffSigningSecret === config.legacySecretsEncryptionKey;

  if (isDevelopment) {
    if (weakMasterToken) {
      console.warn("WARNING: MASTER_TOKEN is weak or missing. Set a 32+ character random value before production use.");
    }
    if (weakJwtSecret) {
      console.warn("WARNING: JWT_SECRET uses a development default. Set a high-entropy secret before production use.");
    }
    if (weakDashboardPassword) {
      console.warn("WARNING: DASHBOARD_PASSWORD is weak or default. Set a stronger password before production use.");
    }
    if (weakSecretsEncryptionKey) {
      console.warn("WARNING: SECRETS_ENCRYPTION_KEY is weak, missing, or shared with MASTER_TOKEN. Set an independent 32+ character random value before using the secret store.");
    }
    if (invalidLegacyEncryptionKey) {
      console.warn("WARNING: LEGACY_SECRETS_ENCRYPTION_KEY must be a distinct value of at least 32 characters when used for migration.");
    }
    if (weakBffSigningSecret) {
      console.warn("WARNING: SUPAOAUTH_BFF_SIGNING_SECRET is weak or missing. Set an independent 32+ character random value before production use.");
    }
    return;
  }

  if (weakMasterToken) {
    throw new Error("MASTER_TOKEN must be set to a non-default random value of at least 32 characters in production.");
  }
  if (weakJwtSecret) {
    throw new Error("JWT_SECRET must be set to a non-default random value of at least 32 characters in production.");
  }
  if (weakDashboardPassword) {
    throw new Error("DASHBOARD_PASSWORD must be set to a non-default password of at least 12 characters in production.");
  }
  if (weakSecretsEncryptionKey) {
    throw new Error("SECRETS_ENCRYPTION_KEY must be an independent non-default random value of at least 32 characters in production.");
  }
  if (invalidLegacyEncryptionKey) {
    throw new Error("LEGACY_SECRETS_ENCRYPTION_KEY must be a distinct value of at least 32 characters when used for migration.");
  }
  if (weakBffSigningSecret) {
    throw new Error("SUPAOAUTH_BFF_SIGNING_SECRET must be set to an independent random value of at least 32 characters in production.");
  }
}

validateConfig();
