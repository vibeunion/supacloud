import { memoryUsage as jscMemoryUsage } from "bun:jsc";
import {
  EdgeRuntimeCompatError,
  buildEdgeRuntimeHostCompatDescriptor,
  edgeRuntimeCompatWindowFromEnv,
  resolveEdgeRuntimeCompat,
  type EdgeRuntimeCompatConfig,
  type EdgeRuntimeCompatFlag,
} from "@supacloud/delivery/runtime-compat";
import { bodyBufferBudget, positiveBytes, responseBufferBudget } from "./body-transfer";
import { createEdgeOtlpSpanExporter } from "./otlp-exporter";
import { traceSampleRate } from "./tracing";
import { projectReleaseMembers } from "./project-release";
import { createProjectReleasePreheatRoutes, PROJECT_PREHEAT_SCHEMA } from "./project-release-preheat";
import { createBunNativeRouter } from "@supacloud/host/router";
import {
  checkEdgeFunctionNameParam,
  checkEdgeProjectFunctionParams,
  checkEdgeProjectParam,
  checkImmutableFunctionVersionMetadata,
} from "./generated/aot-validators";
import {
  WorkerPool,
  resolveMaxConcurrentExecutions,
  resolveMaxHttpBodySizeBytes,
  resolveProjectWorkerCacheOptions,
  resolveWorkerReplacementBudget,
  type WorkerPoolPreheatResult,
  type WorkerPoolVersionPreheatResult,
} from "./worker-pool";
import {
  invalidateTenantEnvCache,
  isTenantEnvLoadCurrent,
  loadTenantRuntimeEnv,
  recordTenantEnvDispatch,
  reserveTenantEnvDispatch,
  runtimeEnvObservation,
  tenantEnvModuleProof,
  type TenantEnvLoad,
  type TenantEnvExecutionProfile,
} from "./tenant-env";
import {
  normalizeEdgeRuntimeAuthRuntimeMode,
  normalizeJwtJwks,
  normalizeThirdPartyJwtPolicy,
  readEdgeRuntimeProjectSecrets,
  verifyEdgeRuntimeJwtContext,
  withVerifiedJwtContext,
  type EdgeRuntimeProjectSecrets,
  type EdgeRuntimeJwtVerificationResult,
} from "./jwt-verifier";
import {
  buildBackgroundForwardDispatch,
} from "./background-forward";
import {
  activeFunctionPathCandidates,
  attestedFunctionArtifactPath,
} from "./function-source";
import { functionBytecodeMode } from "./function-bytecode-contract";
import { projectFunctionEnvironment } from "./function-environment";
import { functionBytecodeCache } from "./function-bytecode";
import { readFunctionFile, readFunctionFileBytes, readFunctionFileDigest, type TrustedFunctionFileDigest } from "./trusted-function-files";
import {
  assertCanonicalConfiguredFunctionVersion,
  resolveFunctionVersionBinding,
  resolveTrustedBackgroundFunctionVersionBinding,
} from "./function-version";
import path from "path";
import fs from "fs/promises";
import { createHash } from "node:crypto";
import type { PgredisRuntimeEndpointConfig } from "./internal-bindings";
import { createPgredisCapability } from "./pgredis-capability";
import { createPlatformCapability, type PlatformCapabilityScope } from "./platform-capability";
import type { EdgeProjectEgressPolicy } from "./outbound-egress-policy";
import {
  EDGE_RUNTIME_PREHEAT_ATTESTATION_SCHEMA,
  type EdgeRuntimePreheatIdentity,
} from "./preheat-attestation";
import {
  activationAuthorityId,
  activationFenceKey,
  activationState,
  assertActivationSuccessor,
  extractFunctionCompatConfig,
  isEdgeFunctionActivationId,
  parseEdgeFunctionActivationManifest,
  parseFunctionCompatFields,
  readEdgeFunctionActivationGeneration,
  type EdgeFunctionActivationFence,
  type EdgeFunctionActivationManifest,
  type EdgeFunctionActivationState,
} from "./function-activation";
import { runtimeSourceIdentity } from "./runtime-source-identity";
import { tenantCapacityFromEnvironment } from "@supacloud/delivery/tenant-capacity";
import {
  createMemoryPressureMonitor,
  sampleRuntimeMemory,
  resolveMemoryCgroups,
} from "./memory-pressure";

const AOT_CAPTURE = process.env.ELYSIA_AOT_BUILD === "1";
const RSS_BUDGET = process.env.EDGE_RSS_BUDGET_BYTES
  ? positiveBytes(process.env.EDGE_RSS_BUDGET_BYTES, 0) : undefined;
const PORT = Number(process.env.EDGE_RUNTIME_PORT) || Number(process.env.PORT) || 9005;
const HOST = process.env.EDGE_RUNTIME_HOST || process.env.HOST || "127.0.0.1";
const POOL_SIZE = Number(process.env.WORKER_POOL_SIZE) || 4;
const BACKGROUND_POOL_SIZE = Number(process.env.BACKGROUND_WORKER_POOL_SIZE) || Math.max(1, Math.min(POOL_SIZE, 2));
const BACKGROUND_PREHEAT_MODE = process.env.EDGE_BACKGROUND_PREHEAT_MODE || "one";
const FOREGROUND_WORKER_SMOL = resolveBooleanEnv(
  process.env.EDGE_FOREGROUND_WORKER_SMOL ?? process.env.WORKER_SMOL,
  true,
);
const BACKGROUND_WORKER_SMOL = resolveBooleanEnv(
  process.env.EDGE_BACKGROUND_WORKER_SMOL ?? process.env.WORKER_SMOL,
  true,
);
const FUNCTIONS_DIR = path.resolve(process.env.EDGE_FUNCTIONS_DIR || "./functions");
const FUNCTIONS_BASE_DIR = path.resolve(process.env.EDGE_FUNCTIONS_BASE_DIR || FUNCTIONS_DIR);
const MGMT_API = process.env.MANAGEMENT_API_URL || "http://127.0.0.1:9090";
const FUNCTION_REQUEST_TIMEOUT_MS = Number(process.env.EDGE_FUNCTION_TIMEOUT_MS) || 60_000;
const BACKGROUND_FUNCTION_TIMEOUT_MS = Number(process.env.EDGE_BACKGROUND_FUNCTION_TIMEOUT_MS) || 300_000;
const FUNCTION_CORS_MODE = process.env.EDGE_FUNCTIONS_CORS_MODE?.trim() || "auto";
if (FUNCTION_CORS_MODE !== "function" && FUNCTION_CORS_MODE !== "auto" && FUNCTION_CORS_MODE !== "permissive") {
  throw new Error("EDGE_FUNCTIONS_CORS_MODE must be function, auto, or permissive");
}
const FUNCTION_CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD",
  "Access-Control-Allow-Headers":
    "authorization, apikey, content-type, prefer, accept, accept-profile, content-profile, range, x-upsert, x-client-info, cache-control, idempotency-key, x-request-id, traceparent, tracestate, baggage",
  "Access-Control-Expose-Headers": "content-range, range-unit, content-profile, content-disposition, x-request-id, x-supacloud-trace-id, x-supacloud-correlation-id, traceparent",
  "Access-Control-Max-Age": "86400",
} as const;
const WORKER_RECYCLE_RESPONSE_GRACE_MS = 100;
const WORKER_REPLACEMENT_BUDGET = resolveWorkerReplacementBudget(
  process.env.EDGE_MAX_WORKER_REPLACEMENTS_BEFORE_RECYCLE,
);
const WORKER_REPLACEMENT_BUDGET_OPTIONS = WORKER_REPLACEMENT_BUDGET === undefined
  ? {}
  : { maxWorkerReplacementsBeforeRecycle: WORKER_REPLACEMENT_BUDGET };
const PROJECT_WORKER_CACHE_OPTIONS = resolveProjectWorkerCacheOptions(process.env);
const TENANT_CAPACITY = tenantCapacityFromEnvironment(process.env);
const HOST_RUNTIME_COMPAT_WINDOW = edgeRuntimeCompatWindowFromEnv(process.env);
const MAX_CONCURRENT_EXECUTIONS = resolveMaxConcurrentExecutions(POOL_SIZE, process.env);
const INTERNAL_TOKEN = process.env.EDGE_RUNTIME_MASTER_KEY || process.env.MASTER_TOKEN || "";
const PLATFORM_CAPABILITY_SECRET = process.env.SUPACLOUD_PLATFORM_CAPABILITY_SECRET?.trim()
  || process.env.PLATFORM_CAPABILITY_SECRET?.trim()
  || INTERNAL_TOKEN;
const PLATFORM_CAPABILITY_TIMEOUT_MS = Number(process.env.PLATFORM_CAPABILITY_TIMEOUT_MS) || 60_000;
const PLATFORM_CAPABILITY_TTL_MS = Number(process.env.PLATFORM_CAPABILITY_TTL_MS) || 600_000;
const EGRESS_POLICY_CACHE_TTL_MS = 30_000;
const DEFAULT_EDGE_EGRESS_POLICY: EdgeProjectEgressPolicy = {
  enabled: true,
  mode: "denylist_private_only",
  allowed_domains: [],
  denied_domains: [],
  allowed_ports: [80, 443],
  allow_private_addresses: false,
  max_redirects: 5,
};
type CachedEgressPolicy = {
  policy: EdgeProjectEgressPolicy & { channel_edge_fetch_domains?: string[] };
  expiresAt: number;
};
const projectEgressPolicyCache = new Map<string, CachedEgressPolicy>();

async function loadEdgeProjectEgressPolicy(
  projectRef: string,
  _capabilityHosts?: string[],
): Promise<EdgeProjectEgressPolicy> {
  const now = Date.now();
  let cached = projectEgressPolicyCache.get(projectRef);
  if (!cached || cached.expiresAt <= now) {
    let policy: EdgeProjectEgressPolicy & { channel_edge_fetch_domains?: string[] } = {
      ...DEFAULT_EDGE_EGRESS_POLICY,
    };
    if (INTERNAL_TOKEN && MGMT_API) {
      try {
        const res = await fetch(`${MGMT_API.replace(/\/+$/, "")}/v1/projects/${encodeURIComponent(projectRef)}/egress-policy`, {
          headers: { authorization: `Bearer ${INTERNAL_TOKEN}` },
          signal: AbortSignal.timeout(2_000),
        });
        if (res.ok) {
          const json = await res.json() as { policy?: Record<string, unknown> };
          const raw = json.policy;
          if (raw && typeof raw === "object") {
            const overrides = raw.channel_overrides && typeof raw.channel_overrides === "object"
              ? (raw.channel_overrides as Record<string, unknown>)
              : {};
            const edgeFetchOverride = overrides.edge_fetch && typeof overrides.edge_fetch === "object"
              ? (overrides.edge_fetch as Record<string, unknown>)
              : {};
            const channelDomains = Array.isArray(edgeFetchOverride.allowed_domains)
              ? edgeFetchOverride.allowed_domains.filter((item): item is string => typeof item === "string")
              : [];
            const baseDomains = Array.isArray(raw.allowed_domains)
              ? raw.allowed_domains.filter((item): item is string => typeof item === "string")
              : [];
            policy = {
              enabled: raw.enabled !== false,
              mode: raw.mode === "allowlist" ? "allowlist" : "denylist_private_only",
              allowed_domains: baseDomains,
              denied_domains: Array.isArray(raw.denied_domains)
                ? raw.denied_domains.filter((item): item is string => typeof item === "string")
                : [],
              allowed_ports: Array.isArray(raw.allowed_ports)
                ? raw.allowed_ports.filter((item): item is number => typeof item === "number")
                : [80, 443],
              allow_private_addresses: raw.allow_private_addresses === true,
              max_redirects: typeof raw.max_redirects === "number" ? raw.max_redirects : 5,
              channel_edge_fetch_domains: channelDomains,
            };
          }
        }
      } catch {
        // Safe default private-IP deny policy on management API fetch failure
      }
    }
    cached = { policy, expiresAt: now + EGRESS_POLICY_CACHE_TTL_MS };
    projectEgressPolicyCache.set(projectRef, cached);
  }

  const effectiveDomains =
    cached.policy.channel_edge_fetch_domains && cached.policy.channel_edge_fetch_domains.length > 0
      ? cached.policy.channel_edge_fetch_domains
      : cached.policy.allowed_domains;
  return {
    enabled: cached.policy.enabled,
    mode: cached.policy.mode,
    allowed_domains: [...new Set(effectiveDomains)],
    denied_domains: cached.policy.denied_domains,
    allowed_ports: cached.policy.allowed_ports,
    allow_private_addresses: cached.policy.allow_private_addresses,
    max_redirects: cached.policy.max_redirects,
  };
}
const RUNTIME_INSTANCE_ID = process.env.EDGE_RUNTIME_INSTANCE_ID?.trim() || crypto.randomUUID();
const AUTH_FAILURE_WINDOW_MS = Number(process.env.EDGE_AUTH_FAILURE_WINDOW_MS) || 30_000;
const AUTH_FAILURE_LIMIT = Number(process.env.EDGE_AUTH_FAILURE_LIMIT) || 8;
const AUTH_FAILURE_COOLDOWN_MS = Number(process.env.EDGE_AUTH_FAILURE_COOLDOWN_MS) || 60_000;
const AUTH_FAILURE_MAX_ENTRIES = Number(process.env.EDGE_AUTH_FAILURE_MAX_ENTRIES) || 2_048;
const LOCKS_DATA_GATEWAY_URL = process.env.LOCKS_DATA_GATEWAY_URL?.trim() || "";
const PGREDIS_RUNTIME_INTERNAL_URL = process.env.PGREDIS_RUNTIME_INTERNAL_URL?.trim() || "";
const PGREDIS_RUNTIME_INTERNAL_TOKEN = process.env.PGREDIS_RUNTIME_INTERNAL_TOKEN?.trim() || "";
const PGREDIS_RUNTIME_INTERNAL_TIMEOUT_MS = Number(process.env.PGREDIS_RUNTIME_INTERNAL_TIMEOUT_MS) || 5_000;
const PGREDIS_RUNTIME_CAPABILITY_TTL_MS = Number(process.env.PGREDIS_RUNTIME_CAPABILITY_TTL_MS) || 600_000;
if (Boolean(PGREDIS_RUNTIME_INTERNAL_URL) !== Boolean(PGREDIS_RUNTIME_INTERNAL_TOKEN)) {
  throw new Error("PGREDIS_RUNTIME_INTERNAL_URL and PGREDIS_RUNTIME_INTERNAL_TOKEN must be configured together");
}
const PGREDIS_RUNTIME_ENDPOINT: PgredisRuntimeEndpointConfig | undefined = PGREDIS_RUNTIME_INTERNAL_URL
  ? {
      baseUrl: PGREDIS_RUNTIME_INTERNAL_URL,
      signingSecret: PGREDIS_RUNTIME_INTERNAL_TOKEN,
      timeoutMs: PGREDIS_RUNTIME_INTERNAL_TIMEOUT_MS,
      capabilityTtlMs: PGREDIS_RUNTIME_CAPABILITY_TTL_MS,
    }
  : undefined;

// Empty clusters and CI environments might not have created the function directory yet; create on startup to prevent crashing before health checks.
async function ensureDir(dir: string): Promise<string> {
  if (AOT_CAPTURE) return dir;
  try {
    return await fs.realpath(dir);
  } catch {
    await fs.mkdir(dir, { recursive: true });
    return await fs.realpath(dir);
  }
}

const FUNCTIONS_BASE_REALPATH = await ensureDir(FUNCTIONS_BASE_DIR);
if (
  !isPathInside(FUNCTIONS_DIR, FUNCTIONS_BASE_DIR) &&
  !isPathInside(FUNCTIONS_DIR, FUNCTIONS_BASE_REALPATH)
) {
  throw new Error(`EDGE_FUNCTIONS_DIR must be inside EDGE_FUNCTIONS_BASE_DIR`);
}
const FUNCTIONS_DIR_REALPATH = await ensureDir(FUNCTIONS_DIR);

type AuthFailureEntry = {
  count: number;
  windowStart: number;
  blockedUntil: number;
  lastSeen: number;
};

const authFailureCache = new Map<string, AuthFailureEntry>();
const projectModuleEpoch = new Map<string, number>();

function resolveBooleanEnv(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  return !["0", "false", "no", "off"].includes(value.trim().toLowerCase());
}

function resolveBackgroundPreheatWorkers(): number | undefined {
  return BACKGROUND_PREHEAT_MODE === "all" ? undefined : 1;
}

function hasCompletePreheatAttestation(result: WorkerPoolPreheatResult): boolean {
  return result.attempted > 0
    && result.succeeded === result.attempted
    && result.attestation !== null;
}

function activationPreheatProof(
  foreground: WorkerPoolPreheatResult | WorkerPoolVersionPreheatResult,
  background: WorkerPoolPreheatResult | WorkerPoolVersionPreheatResult,
): NonNullable<EdgeFunctionActivationFence["preheated"]> | null {
  if (!("rotation" in foreground) || !("rotation" in background)) return null;
  return {
    runtimeInstanceId: RUNTIME_INSTANCE_ID,
    foregroundGeneration: foreground.rotation.generation,
    backgroundGeneration: background.rotation.generation,
  };
}

if (!isPathInside(FUNCTIONS_DIR_REALPATH, FUNCTIONS_BASE_REALPATH)) {
  throw new Error(`EDGE_FUNCTIONS_DIR must be inside EDGE_FUNCTIONS_BASE_DIR`);
}

function isPathInside(candidate: string, base: string): boolean {
  const relative = path.relative(base, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function isSafeProjectRef(value: string): boolean {
  return checkEdgeProjectParam({ ref: value });
}

function isSafeFunctionSlug(value: string): boolean {
  return checkEdgeFunctionNameParam({ functionName: value });
}

function getProjectModuleEpoch(projectRef: string): number {
  return projectModuleEpoch.get(projectRef) ?? 0;
}

function bumpProjectModuleEpoch(projectRef: string): number {
  const next = getProjectModuleEpoch(projectRef) + 1;
  projectModuleEpoch.set(projectRef, next);
  return next;
}

function sameCompatFlags(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): boolean {
  const a = left ?? [];
  const b = right ?? [];
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function authFailureKey(
  projectRef: string,
  functionName: string,
  authHeader: string | null | undefined,
  apikeyHeader: string | null | undefined,
): string {
  const material = `${authHeader || ""}\n${apikeyHeader || ""}` || "missing-auth";
  const fingerprint = createHash("sha256").update(material, "utf8").digest("hex").slice(0, 32);
  return `${projectRef}/${functionName}/${fingerprint}`;
}

/**
 * Authentication-failure throttling only matters once a failure has been
 * recorded. Successful traffic used to hash the credential headers twice per
 * dispatch purely to look up an empty cache, so both lookups now short-circuit
 * before hashing anything.
 */
function hasAuthFailures(): boolean {
  return authFailureCache.size > 0;
}

function clearStaleAuthFailures(now = Date.now()) {
  for (const [key, entry] of authFailureCache) {
    if (entry.blockedUntil <= now && now - entry.lastSeen > AUTH_FAILURE_COOLDOWN_MS) {
      authFailureCache.delete(key);
    }
  }

  while (authFailureCache.size > AUTH_FAILURE_MAX_ENTRIES) {
    const oldestKey = authFailureCache.keys().next().value;
    if (!oldestKey) break;
    authFailureCache.delete(oldestKey);
  }
}

function authFailureLimitResponse(blockedUntil: number): Response {
  const retryAfterSeconds = Math.max(1, Math.ceil((blockedUntil - Date.now()) / 1000));
  return new Response(JSON.stringify({ error: "Too many authentication failures" }), {
    status: 429,
    headers: {
      "Content-Type": "application/json",
      "Retry-After": String(retryAfterSeconds),
      "Cache-Control": "no-store",
      "x-relay-error": "true",
    },
  });
}

async function authFailureBlockResponse(
  projectRef: string,
  functionName: string,
  authHeader: string | null | undefined,
  apikeyHeader: string | null | undefined,
): Promise<Response | null> {
  if (!hasAuthFailures()) return null;
  const key = authFailureKey(projectRef, functionName, authHeader, apikeyHeader);
  const entry = authFailureCache.get(key);
  if (!entry || entry.blockedUntil <= Date.now()) return null;
  return authFailureLimitResponse(entry.blockedUntil);
}

async function recordAuthFailure(
  projectRef: string,
  functionName: string,
  authHeader: string | null | undefined,
  apikeyHeader: string | null | undefined,
): Promise<Response | null> {
  const now = Date.now();
  const key = authFailureKey(projectRef, functionName, authHeader, apikeyHeader);
  const current = authFailureCache.get(key);
  const entry = current && now - current.windowStart <= AUTH_FAILURE_WINDOW_MS
    ? current
    : { count: 0, windowStart: now, blockedUntil: 0, lastSeen: now };

  entry.count += 1;
  entry.lastSeen = now;
  if (entry.count >= AUTH_FAILURE_LIMIT) {
    entry.blockedUntil = now + AUTH_FAILURE_COOLDOWN_MS;
    console.warn(`[authFailureBreaker] throttling repeated 401s for ${projectRef}/${functionName}`);
  }
  authFailureCache.set(key, entry);
  clearStaleAuthFailures(now);

  return entry.blockedUntil > now ? authFailureLimitResponse(entry.blockedUntil) : null;
}

async function clearAuthFailure(
  projectRef: string,
  functionName: string,
  authHeader: string | null | undefined,
  apikeyHeader: string | null | undefined,
) {
  if (!hasAuthFailures()) return;
  const key = authFailureKey(projectRef, functionName, authHeader, apikeyHeader);
  authFailureCache.delete(key);
}

function badRequest(message: string): Response {
  return new Response(JSON.stringify({ error: message }), {
    status: 400,
    headers: { "Content-Type": "application/json", "x-relay-error": "true" },
  });
}

function unauthorized(): Response {
  return new Response(JSON.stringify({ error: "Unauthorized" }), {
    status: 401,
    headers: { "Content-Type": "application/json" },
  });
}

if (!process.env.MANAGEMENT_API_URL) {
  console.warn(
    "[EdgeRuntime] WARNING: MANAGEMENT_API_URL is not set. Defaulting to http://127.0.0.1:9090. If edge-runtime runs on a different node than management-api, this will fail!",
  );
}

const MASTER_TOKEN = INTERNAL_TOKEN;

if (!process.env.EDGE_RUNTIME_VERSION) {
  process.env.EDGE_RUNTIME_VERSION = "1.58.3";
}

let shuttingDown: boolean = false;
let workerRecycleScheduled: boolean = false;

function requestRuntimeRecycle(): void {
  if (workerRecycleScheduled || shuttingDown) return;
  workerRecycleScheduled = true;
  queueMicrotask(() => {
    void gracefulShutdown("worker replacement budget", 1);
  });
}

const edgeOtlpExporter = createEdgeOtlpSpanExporter();
const HOST_TRACE_SAMPLE_RATE = traceSampleRate(process.env.SUPACLOUD_TRACE_SAMPLE_RATE);

const pool = new WorkerPool({
  size: AOT_CAPTURE ? 0 : POOL_SIZE,
  requestTimeout: FUNCTION_REQUEST_TIMEOUT_MS,
  smol: FOREGROUND_WORKER_SMOL,
  maxConcurrentExecutions: AOT_CAPTURE ? 0 : MAX_CONCURRENT_EXECUTIONS,
  ...WORKER_REPLACEMENT_BUDGET_OPTIONS,
  ...PROJECT_WORKER_CACHE_OPTIONS,
  ...(TENANT_CAPACITY ? { tenantCapacity: TENANT_CAPACITY } : {}),
  traceSampleRate: HOST_TRACE_SAMPLE_RATE,
  onTraceSpan: (span) => edgeOtlpExporter.record(span),
  onWorkerRecycleRequired: requestRuntimeRecycle,
});

const backgroundPool = new WorkerPool({
  size: AOT_CAPTURE ? 0 : BACKGROUND_POOL_SIZE,
  requestTimeout: BACKGROUND_FUNCTION_TIMEOUT_MS,
  smol: BACKGROUND_WORKER_SMOL,
  ...WORKER_REPLACEMENT_BUDGET_OPTIONS,
  ...(TENANT_CAPACITY ? { tenantCapacity: TENANT_CAPACITY } : {}),
  ...PROJECT_WORKER_CACHE_OPTIONS,
  traceSampleRate: HOST_TRACE_SAMPLE_RATE,
  onTraceSpan: (span) => edgeOtlpExporter.record(span),
  onWorkerRecycleRequired: requestRuntimeRecycle,
});

async function resolveProjectRoot(projectRef: string): Promise<string> {
  if (!isSafeProjectRef(projectRef)) {
    throw new Error("Invalid project reference");
  }

  const projectRoot = path.resolve(FUNCTIONS_DIR, projectRef);
  if (!isPathInside(projectRoot, FUNCTIONS_DIR)) {
    throw new Error("Invalid project root");
  }

  const realProjectRoot = await fs.realpath(projectRoot);
  if (!isPathInside(realProjectRoot, FUNCTIONS_DIR_REALPATH)) {
    throw new Error("Project root escapes functions directory");
  }

  return realProjectRoot;
}

type FunctionActivationSnapshot = {
  functionPath: string;
  projectRoot: string;
  activeVersion: string | null;
  responseVersion: string | null;
  verifyJwt: boolean;
  bytecode: "off" | "auto" | "required";
  framework: "fetch" | "elysia" | "hono" | "sveltekit-function";
  compat?: EdgeRuntimeCompatConfig;
  compatFingerprint: string;
  capabilities: FunctionCapabilities;
  limits: FunctionLimits;
  moduleVersion: string;
  artifactSha256: string;
  activationId: string | null;
  authorityKind: "active" | "historical" | "legacy";
  attested: boolean;
};

type RuntimePreheatIdentityRequest = {
  projectRef: string;
  functionSlug: string;
  requestedVersion: string | null;
  activation: FunctionActivationSnapshot;
  tenantEnvLoad: TenantEnvLoad;
  executionProfile: TenantEnvExecutionProfile;
  moduleEnvProof: string | null;
};

function runtimePreheatIdentity(
  request: RuntimePreheatIdentityRequest,
): EdgeRuntimePreheatIdentity | null {
  if (!request.activation.attested) return null;
  return {
    schema: EDGE_RUNTIME_PREHEAT_ATTESTATION_SCHEMA,
    project_ref: request.projectRef,
    function_slug: request.functionSlug,
    requested_version: request.requestedVersion,
    target_version: request.requestedVersion ?? request.activation.activeVersion,
    resolved_version: request.activation.activeVersion,
    artifact_sha256: request.activation.artifactSha256,
    verify_jwt: request.activation.verifyJwt,
    activation_id: request.activation.activationId,
    runtime_instance_id: RUNTIME_INSTANCE_ID,
    execution_profile: request.executionProfile,
    module_env_proof: request.moduleEnvProof,
    tenant_env: {
      loaded_revision: request.tenantEnvLoad.revision,
      env_proof: request.tenantEnvLoad.envProof,
      load_state: request.tenantEnvLoad.loadState,
      load_source: request.tenantEnvLoad.loadSource,
    },
  };
}

type ResolveFunctionPathRequest = {
  projectRef: string;
  functionName: string;
  requestedVersion?: string | null;
  versionBindingResolver?: typeof resolveFunctionVersionBinding;
  configOverride?: FunctionConfig;
};

async function resolvedFunctionPath(
  request: ResolveFunctionPathRequest,
): Promise<FunctionActivationSnapshot> {
  if (!isSafeFunctionSlug(request.functionName)) {
    throw new Error("Invalid function slug");
  }
  const projectRoot = await resolveProjectRoot(request.projectRef);
  const resolvedConfig = request.configOverride
    ?? await getFunctionConfig(request.projectRef, request.functionName, projectRoot);
  if (resolvedConfig.targetState === "absent") throw new Error("Function not found");
  if (request.configOverride === undefined && resolvedConfig.authorityKind === "active") {
    const currentManifest = await activeActivationManifest(projectRoot, request.functionName);
    const currentAuthority = currentManifest.authority;
    if (!currentAuthority
      || currentAuthority.activation_id !== resolvedConfig.activationId
      || currentAuthority.target_state !== resolvedConfig.targetState
      || currentAuthority.artifact_sha256 !== resolvedConfig.artifactSha256
      || currentManifest.config.version !== resolvedConfig.version
      || currentManifest.config.verify_jwt !== resolvedConfig.verify_jwt
      || currentManifest.config.bytecode !== resolvedConfig.bytecode
      || currentManifest.config.compat_epoch !== resolvedConfig.compat_epoch
      || !sameCompatFlags(currentManifest.config.compat_flags, resolvedConfig.compat_flags)) {
      configCache.delete(`${request.projectRef}/${request.functionName}`);
      throw new Error("Runtime environment changed before artifact resolution");
    }
  }
  const versionBindingResolver = request.versionBindingResolver ?? resolveFunctionVersionBinding;
  const { activeVersion, responseVersion } = versionBindingResolver(
    request.requestedVersion,
    resolvedConfig.version,
  );
  const authoritative = resolvedConfig.authorityKind !== "legacy";
  if (authoritative && activeVersion === null) {
    throw new Error("Authoritative Function activation must identify a version");
  }
  if (authoritative && resolvedConfig.artifactSha256 === null) {
    throw new Error("Authoritative Function activation must identify an artifact digest");
  }
  const candidates = authoritative
    ? [attestedFunctionArtifactPath(
        projectRoot,
        request.functionName,
        activeVersion!,
        resolvedConfig.artifactSha256!,
      )]
    : activeFunctionPathCandidates(projectRoot, request.functionName, activeVersion);

  for (const candidate of candidates) {
    if (!isPathInside(candidate, projectRoot)) {
      throw new Error("Function path escapes project root");
    }

    let artifact: TrustedFunctionFileDigest;
    try {
      artifact = await readFunctionFileDigest(candidate);
    } catch (error) {
      const code = error instanceof Error && "code" in error ? error.code : null;
      if (!authoritative && (code === "ENOENT" || code === "ENOTDIR")) continue;
      throw error;
    }
    if (authoritative && artifact.sha256 !== resolvedConfig.artifactSha256) {
      throw new Error("Function artifact SHA-256 does not match activation authority");
    }
    const compat = extractFunctionCompatConfig(resolvedConfig);
    const resolvedCompat = resolveEdgeRuntimeCompat(compat, HOST_RUNTIME_COMPAT_WINDOW);
    return {
      functionPath: candidate,
      projectRoot,
      activeVersion,
      responseVersion,
      verifyJwt: resolvedConfig.verify_jwt,
      bytecode: resolvedConfig.bytecode,
      framework: resolvedConfig.framework,
      ...(compat === undefined ? {} : { compat }),
      compatFingerprint: resolvedCompat.fingerprint,
      capabilities: resolvedConfig.capabilities,
      limits: resolvedConfig.limits,
      artifactSha256: artifact.sha256,
      activationId: resolvedConfig.activationId,
      authorityKind: resolvedConfig.authorityKind,
      attested: authoritative,
      moduleVersion: [
        `active:${activeVersion || "legacy"}`,
        `activation:${resolvedConfig.activationId ?? "legacy"}`,
        `compat:${resolvedCompat.fingerprint}`,
        `env:${getProjectModuleEpoch(request.projectRef)}`,
        `mtime:${artifact.metadata.mtimeMs}`,
        `ctime:${artifact.metadata.ctimeMs}`,
        `size:${artifact.metadata.size}`,
        `sha256:${artifact.sha256}`,
      ].join(":"),
    };
  }

  throw new Error("Function not found");
}

async function resolveFunctionPath(
  projectRef: string,
  functionName: string,
  requestedVersion?: string | null,
  versionBindingResolver = resolveFunctionVersionBinding,
): Promise<FunctionActivationSnapshot> {
  return resolvedFunctionPath({
    projectRef,
    functionName,
    requestedVersion,
    versionBindingResolver,
  });
}

type FunctionDispatchOptions = {
  background?: boolean;
  tenantEnv?: Record<string, string>;
  tenantEnvLoad?: TenantEnvLoad;
  cancelKey?: string;
  onLog?: (entry: {
    timestamp: string;
    stream: "stdout" | "stderr";
    level: string;
    message: string;
  }) => void;
};

type FunctionDispatchInput = {
  projectRef: string;
  functionName: string;
  request: Request;
  setHeaders: Record<string, string>;
  activation: FunctionActivationSnapshot;
};

function functionDispatchError(
  error: unknown,
  setHeaders: Record<string, string>,
): Response {
  if (error instanceof EdgeRuntimeCompatError) {
    setHeaders["x-relay-error"] = "true";
    return new Response(JSON.stringify({
      error: error.message,
      code: error.code,
    }), {
      status: 503,
      headers: {
        "Content-Type": "application/json",
        "x-relay-error": "true",
      },
    });
  }
  const message = error instanceof Error ? error.message : "Internal Error";
  setHeaders["x-relay-error"] = "true";
  const statusCode = message.includes("not found") || message.includes("ENOENT")
    ? 404
    : message.includes("timeout") || message.includes("Timeout")
      ? 504
      : message.includes("Runtime environment changed")
        ? 503
      : 500;
  const safeMessage = statusCode === 404
      ? "Function not found"
      : statusCode === 504
        ? "Function execution timed out"
        : statusCode === 503
          ? "Runtime environment changed before execution"
        : "Internal Server Error";
  return new Response(JSON.stringify({ error: safeMessage }), {
    status: statusCode,
    headers: {
      "Content-Type": "application/json",
      "x-relay-error": "true",
      ...(statusCode === 503 ? { "Retry-After": "1" } : {}),
    },
  });
}

async function dispatchFunction(
  input: FunctionDispatchInput,
  opts?: FunctionDispatchOptions,
) {
  const { projectRef, functionName, request, setHeaders, activation } = input;
  try {
    const { functionPath, projectRoot, activeVersion, responseVersion, moduleVersion } = activation;
    const versionSuffix = activeVersion ? `_v${activeVersion}` : "";
    const functionId = `${projectRef}_${functionName}${versionSuffix}`;
    const targetPool = opts?.background ? backgroundPool : pool;
    const tenantEnvLoad = opts?.tenantEnvLoad || await loadTenantRuntimeEnv(projectRef);
    const completeDispatchEnv = opts?.tenantEnv || tenantEnvLoad.env;
    const dispatchEnv = projectFunctionEnvironment(completeDispatchEnv, activation.capabilities);
    const executionProfile = opts?.background ? "background" : "foreground";
    const moduleEnvProof = tenantEnvModuleProof(
      projectRef,
      tenantEnvLoad.env,
      tenantEnvLoad,
      executionProfile,
    );
    if (!isTenantEnvLoadCurrent(projectRef, tenantEnvLoad)) {
      throw new Error("Runtime environment changed before dispatch");
    }
    if (activationFences.has(activationFenceKey(projectRef, functionName))) {
      throw new Error("Runtime environment changed during Function activation");
    }
    await assertDispatchAuthorityCurrent(projectRef, functionName, activation);
    const egressPolicy = await loadEdgeProjectEgressPolicy(
      projectRef,
      activation.capabilities.outbound_hosts,
    );
    const dispatchReservation = reserveTenantEnvDispatch(projectRef);
    const runtimeLogContext = {
      functionVersion: activeVersion,
      executionId: setHeaders["x-sb-execution-id"] || null,
      background: opts?.background === true,
    };
    const response = await targetPool.dispatch({
      functionId,
      functionPath,
      projectRoot,
      projectRef,
      framework: activation.framework,
      egressPolicy,
      compat: activation.compat,
      bytecode: activation.bytecode,
      capabilities: activation.capabilities,
      limits: activation.limits,
      functionVersion: responseVersion,
      internalBindings: PGREDIS_RUNTIME_ENDPOINT
        && (activation.capabilities.bindings === undefined
          || activation.capabilities.bindings.includes("pgredis"))
        ? {
            baseUrl: PGREDIS_RUNTIME_ENDPOINT.baseUrl,
            capabilityToken: createPgredisCapability(PGREDIS_RUNTIME_ENDPOINT.signingSecret, {
              projectRef,
              subject: functionId,
              ttlMs: PGREDIS_RUNTIME_ENDPOINT.capabilityTtlMs,
              scope: "all",
            }),
            timeoutMs: PGREDIS_RUNTIME_ENDPOINT.timeoutMs,
            ...(process.env["MANAGEMENT_API_INTERNAL"] && process.env["MASTER_TOKEN"]
              ? {
                  captchaEndpoint: `http://${process.env["MANAGEMENT_API_INTERNAL"]}/v1/projects/${projectRef}/internal/captcha/verify`,
                  captchaToken: process.env["MASTER_TOKEN"],
                }
              : {}),
          }
        : undefined,
      platformBindings: (() => {
        if (!PLATFORM_CAPABILITY_SECRET || !MGMT_API) return undefined;
        const bindingsList = activation.capabilities.bindings;
        const isBound = (name: PlatformCapabilityScope) =>
          bindingsList === undefined || bindingsList.includes(name);
        const aiEnabled = isBound("ai");
        const notificationsEnabled = isBound("notifications");
        const documentsEnabled = isBound("documents");
        const mediaEnabled = isBound("media");
        const searchEnabled = isBound("search");
        const locksEnabled = isBound("locks");
        const flagsEnabled = isBound("flags");
        const contentEnabled = isBound("content");
        const meteringEnabled = isBound("metering");
        const complianceEnabled = isBound("compliance");
        const browserEnabled = isBound("browser");
        const auditEnabled = isBound("audit");
        const sandboxEnabled = isBound("sandbox");
        const connectionsEnabled = isBound("connections");
        const crdtEnabled = isBound("crdt");
        const syncEnabled = isBound("sync");
        const rtcEnabled = isBound("rtc");
        const inboundEmailEnabled = isBound("inbound_email");
        const moderationEnabled = isBound("moderation");
        const scopes: PlatformCapabilityScope[] = [];
        if (aiEnabled) scopes.push("ai");
        if (notificationsEnabled) scopes.push("notifications");
        if (documentsEnabled) scopes.push("documents");
        if (mediaEnabled) scopes.push("media");
        if (searchEnabled) scopes.push("search");
        if (locksEnabled) scopes.push("locks");
        if (flagsEnabled) scopes.push("flags");
        if (contentEnabled) scopes.push("content");
        if (meteringEnabled) scopes.push("metering");
        if (complianceEnabled) scopes.push("compliance");
        if (browserEnabled) scopes.push("browser");
        if (auditEnabled) scopes.push("audit");
        if (sandboxEnabled) scopes.push("sandbox");
        if (connectionsEnabled) scopes.push("connections");
        if (crdtEnabled) scopes.push("crdt");
        if (syncEnabled) scopes.push("sync");
        if (rtcEnabled) scopes.push("rtc");
        if (inboundEmailEnabled) scopes.push("inbound_email");
        if (moderationEnabled) scopes.push("moderation");
        if (scopes.length === 0) return undefined;
        return {
          managementApiUrl: MGMT_API,
          ...(LOCKS_DATA_GATEWAY_URL ? { locksApiUrl: LOCKS_DATA_GATEWAY_URL } : {}),
          projectRef,
          capabilityToken: createPlatformCapability(PLATFORM_CAPABILITY_SECRET, {
            projectRef,
            subject: functionId,
            scopes,
            ttlMs: PLATFORM_CAPABILITY_TTL_MS,
          }),
          aiEnabled,
          notificationsEnabled,
          documentsEnabled,
          mediaEnabled,
          searchEnabled,
          locksEnabled,
          flagsEnabled,
          contentEnabled,
          meteringEnabled,
          complianceEnabled,
          browserEnabled,
          auditEnabled,
          sandboxEnabled,
          connectionsEnabled,
          crdtEnabled,
          syncEnabled,
          rtcEnabled,
          inboundEmailEnabled,
          moderationEnabled,
          timeoutMs: PLATFORM_CAPABILITY_TIMEOUT_MS,
        };
      })(),
      moduleVersion,
      artifactSha256: activation.attested ? activation.artifactSha256 : undefined,
      env: dispatchEnv,
      envProof: moduleEnvProof || undefined,
      request,
      cancelKey: opts?.cancelKey,
      signal: request.signal,
      onExecutionStarted: () =>
        recordTenantEnvDispatch(projectRef, tenantEnvLoad, dispatchReservation),
      onLog: (entry) => {
        void appendFunctionRuntimeLog(projectRef, functionName, entry, runtimeLogContext);
        opts?.onLog?.(entry);
      },
    });
    return response;
  } catch (error: unknown) {
    return functionDispatchError(error, setHeaders);
  }
}

async function appendFunctionRuntimeLog(
  projectRef: string,
  functionName: string,
  entry: {
    timestamp: string;
    stream: "stdout" | "stderr";
    level: string;
    message: string;
  },
  context: {
    functionVersion: string | null;
    executionId: string | null;
    background: boolean;
  },
) {
  try {
    const logDir = path.resolve(FUNCTIONS_DIR, projectRef, ".logs");
    await fs.mkdir(logDir, { recursive: true });
    const logFile = path.join(logDir, `${functionName}.log`);
    const payload = {
      id: crypto.randomUUID(),
      timestamp: entry.timestamp,
      event_type: "runtime_log",
      severity: entry.level,
      message: entry.message,
      metadata: {
        stream: entry.stream,
        project_ref: projectRef,
        function_slug: functionName,
        function_version: context.functionVersion,
        execution_id: context.executionId,
        background: context.background,
      },
    } as const;
    await fs.appendFile(logFile, `${JSON.stringify(payload)}\n`, "utf8");
  } catch (error) {
    console.warn(
      `[EdgeRuntime] Failed to persist runtime log for ${projectRef}/${functionName}:`,
      error instanceof Error ? error.message : String(error),
    );
  }
}

function verifyInternalAuth(request: Request): boolean {
  const internalHeader = request.headers.get("x-supacloud-internal-auth") || request.headers.get("x-supacloud-internal-token");
  const token = (internalHeader || request.headers.get("authorization"))?.replace(/^Bearer\s+/i, "").trim();
  return !!INTERNAL_TOKEN && token === INTERNAL_TOKEN;
}

function requireInternalAuth(request: Request): Response | undefined {
  return verifyInternalAuth(request) ? undefined : unauthorized();
}

const configCache = new Map<
  string,
  FunctionConfig & { expiresAt: number }
>();
const CONFIG_CACHE_TTL = 10_000;

type FunctionConfig = {
  verify_jwt: boolean;
  bytecode: "off" | "auto" | "required";
  framework: "fetch" | "elysia" | "hono" | "sveltekit-function";
  version: string | null;
  compat_epoch?: number;
  compat_flags?: EdgeRuntimeCompatFlag[];
  activationId: string | null;
  targetState: "active" | "absent" | null;
  artifactSha256: string | null;
  authorityKind: "active" | "historical" | "legacy";
  capabilities: FunctionCapabilities;
  limits: FunctionLimits;
};

type FunctionCapabilities = {
  secrets?: string[];
  outbound_hosts?: string[];
  bindings?: string[];
  background?: boolean;
};

type FunctionLimits = {
  timeout_ms?: number;
  max_request_body_bytes?: number;
  max_response_body_bytes?: number;
  wait_until_timeout_ms?: number;
  max_heap_bytes?: number;
};

type ActivationPoolControl = Awaited<ReturnType<WorkerPool["invalidateProject"]>>;
type ActivationPoolInvalidation = {
  foreground: ActivationPoolControl;
  background: ActivationPoolControl;
};
type RuntimeActivationFence = EdgeFunctionActivationFence & {
  invalidation: Promise<ActivationPoolInvalidation>;
};

const activationFences = new Map<string, RuntimeActivationFence>();

const ACTIVATION_MANIFEST_CACHE_LIMIT = 4096;
const activationManifestCache = new Map<
  string,
  { sha256: string; manifest: EdgeFunctionActivationManifest }
>();

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error
    && (error as NodeJS.ErrnoException).code === "ENOENT";
}

/**
 * Parses an activation manifest once per artifact digest. Dispatch re-reads the
 * active manifest several times per request (authority resolution, activation
 * snapshot and the pre-dispatch authority check); memoising the parse keeps
 * those checks cheap without weakening them, because the cache key is the
 * SHA-256 of the manifest bytes reachable only through the trusted read path.
 */
async function readFunctionActivationManifest(
  configPath: string,
  projectRoot: string,
): Promise<EdgeFunctionActivationManifest | null> {
  if (!isPathInside(configPath, projectRoot)) {
    throw new Error("Function config path escapes project root");
  }
  try {
    const configFile = await readFunctionFileDigest(configPath);
    const cached = activationManifestCache.get(configFile.path);
    if (cached !== undefined && cached.sha256 === configFile.sha256) {
      return cached.manifest;
    }
    const bytes = await readFunctionFileBytes(configFile);
    const manifest = parseEdgeFunctionActivationManifest(bytes.toString("utf8"));
    activationManifestCache.delete(configFile.path);
    activationManifestCache.set(configFile.path, { sha256: configFile.sha256, manifest });
    while (activationManifestCache.size > ACTIVATION_MANIFEST_CACHE_LIMIT) {
      const oldest = activationManifestCache.keys().next();
      if (oldest.done === true) break;
      activationManifestCache.delete(oldest.value);
    }
    return manifest;
  } catch (error: unknown) {
    if (isMissingFileError(error)) {
      activationManifestCache.delete(path.resolve(configPath));
      return null;
    }
    throw error;
  }
}

async function getFunctionConfig(
  projectRef: string,
  functionName: string,
  projectRoot: string,
): Promise<FunctionConfig> {
  const key = `${projectRef}/${functionName}`;
  if (await projectReleaseMembers(projectRoot) !== null) {
    return activeFunctionConfig(projectRoot, functionName);
  }
  const cached = configCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return {
      verify_jwt: cached.verify_jwt,
      bytecode: cached.bytecode,
      framework: cached.framework,
      ...(cached.compat_epoch === undefined ? {} : { compat_epoch: cached.compat_epoch }),
      ...(cached.compat_flags === undefined ? {} : { compat_flags: cached.compat_flags }),
      capabilities: cached.capabilities,
      limits: cached.limits,
      version: cached.version,
      activationId: cached.activationId,
      targetState: cached.targetState,
      artifactSha256: cached.artifactSha256,
      authorityKind: cached.authorityKind,
    };
  }

  const configPath = path.resolve(projectRoot, `${functionName}.config.json`);
  if (!isPathInside(configPath, projectRoot)) {
    throw new Error("Function config path escapes project root");
  }
  const manifest = await readFunctionActivationManifest(configPath, projectRoot);
  const config: FunctionConfig = manifest === null
    ? {
        verify_jwt: true,
        bytecode: "off" as const,
        framework: "fetch" as const,
        version: null,
        activationId: null,
        targetState: null,
        artifactSha256: null,
        authorityKind: "legacy" as const,
        capabilities: {},
        limits: {},
      }
    : {
        verify_jwt: manifest.config.verify_jwt,
        bytecode: manifest.config.bytecode,
        framework: manifest.config.framework === "elysia"
          || manifest.config.framework === "hono"
          || manifest.config.framework === "sveltekit-function"
          ? manifest.config.framework
          : "fetch" as const,
        version: manifest.config.version,
        ...(manifest.config.compat_epoch === undefined ? {} : { compat_epoch: manifest.config.compat_epoch }),
        ...(manifest.config.compat_flags === undefined ? {} : { compat_flags: manifest.config.compat_flags }),
        activationId: activationAuthorityId(manifest),
        targetState: manifest.authority?.target_state ?? null,
        artifactSha256: manifest.authority?.artifact_sha256 ?? null,
        authorityKind: manifest.authority === null ? "legacy" as const : "active" as const,
        capabilities: functionCapabilities(manifest.config.capabilities),
        limits: functionLimits(manifest.config.limits),
      };
  configCache.set(key, { ...config, expiresAt: Date.now() + CONFIG_CACHE_TTL });
  return config;
}

async function immutableVersionConfig(
  projectRoot: string,
  functionName: string,
  version: string,
): Promise<FunctionConfig> {
  assertCanonicalConfiguredFunctionVersion(version);
  const versionRoot = path.resolve(projectRoot, ".versions", functionName, version);
  const metadataPath = path.join(versionRoot, ".supacloud-version.json");
  const resolvedMetadataPath = await fs.realpath(metadataPath);
  if (!isPathInside(resolvedMetadataPath, versionRoot)) {
    throw new Error("Function version metadata escapes its immutable version directory");
  }
  const metadataFile = await readFunctionFile(resolvedMetadataPath);
  const metadata: unknown = JSON.parse(metadataFile.bytes.toString("utf8"));
  if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) {
    throw new Error("Function version metadata must be an object");
  }
  const record = metadata as Record<string, unknown>;
  if (!checkImmutableFunctionVersionMetadata(metadata) || metadata.version !== version) {
    throw new Error("Function version metadata does not match its immutable version");
  }
  const compatFields = parseFunctionCompatFields(record);
  return {
    verify_jwt: metadata.verify_jwt,
    bytecode: functionBytecodeMode(record.bytecode),
    framework: record.framework === "elysia"
      || record.framework === "hono"
      || record.framework === "sveltekit-function"
      ? record.framework
      : "fetch",
    version,
    ...compatFields,
    activationId: null,
    targetState: "active",
    artifactSha256: metadata.artifact_sha256,
    authorityKind: "historical",
    capabilities: functionCapabilities(record.capabilities),
    limits: functionLimits(record.limits),
  };
}

async function assertDispatchAuthorityCurrent(
  projectRef: string,
  functionName: string,
  activation: FunctionActivationSnapshot,
): Promise<void> {
  if (!activation.attested) return;
  const current = activation.authorityKind === "active"
    ? await activeFunctionConfig(activation.projectRoot, functionName)
    : await immutableVersionConfig(
        activation.projectRoot,
        functionName,
        activation.activeVersion!,
      );
  const currentCompat = extractFunctionCompatConfig(current);
  if (current.authorityKind !== activation.authorityKind
    || current.activationId !== activation.activationId
    || current.version !== activation.activeVersion
    || current.verify_jwt !== activation.verifyJwt
    || current.bytecode !== activation.bytecode
    || current.framework !== activation.framework
    || currentCompat?.compat_epoch !== activation.compat?.compat_epoch
    || !sameCompatFlags(currentCompat?.compat_flags, activation.compat?.compat_flags)
    || JSON.stringify(current.capabilities) !== JSON.stringify(activation.capabilities)
    || JSON.stringify(current.limits) !== JSON.stringify(activation.limits)
    || current.targetState !== "active"
    || current.artifactSha256 !== activation.artifactSha256) {
    configCache.delete(`${projectRef}/${functionName}`);
    throw new Error("Runtime environment changed before dispatch");
  }
  const artifact = await readFunctionFileDigest(activation.functionPath);
  if (artifact.sha256 !== activation.artifactSha256) {
    throw new Error("Function artifact SHA-256 does not match dispatch authority");
  }
}

async function activeFunctionConfig(
  projectRoot: string,
  functionName: string,
): Promise<FunctionConfig> {
  const manifest = await activeActivationManifest(projectRoot, functionName);
  return {
    verify_jwt: manifest.config.verify_jwt,
    bytecode: manifest.config.bytecode,
    framework: manifest.config.framework,
    version: manifest.config.version,
    ...(manifest.config.compat_epoch === undefined ? {} : { compat_epoch: manifest.config.compat_epoch }),
    ...(manifest.config.compat_flags === undefined ? {} : { compat_flags: manifest.config.compat_flags }),
    activationId: activationAuthorityId(manifest),
    targetState: manifest.authority?.target_state ?? null,
    artifactSha256: manifest.authority?.artifact_sha256 ?? null,
    authorityKind: manifest.authority === null ? "legacy" : "active",
    capabilities: functionCapabilities(manifest.config.capabilities),
    limits: functionLimits(manifest.config.limits),
  };
}

function functionCapabilities(value: unknown): FunctionCapabilities {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Function activation capabilities must be an object");
  }
  const record = value as Record<string, unknown>;
  const list = (field: string): string[] | undefined => {
    const candidate = record[field];
    if (candidate === undefined) return undefined;
    if (!Array.isArray(candidate) || candidate.some((entry) => typeof entry !== "string")) {
      throw new Error(`Function activation capabilities.${field} is invalid`);
    }
    return candidate as string[];
  };
  if (record.background !== undefined && typeof record.background !== "boolean") {
    throw new Error("Function activation capabilities.background is invalid");
  }
  const secrets = list("secrets");
  const outboundHosts = list("outbound_hosts");
  const bindings = list("bindings");
  if (secrets?.some((name) => {
    const normalized = name.trim().toUpperCase();
    return normalized === "JWT_SECRET"
      || normalized === "JWT_KEYS"
      || normalized === "JWT_JWKS"
      || normalized === "X_PROJECT_REF"
      || normalized.startsWith("SUPABASE_")
      || normalized.startsWith("SUPACLOUD_")
      || normalized.startsWith("SUPAOAUTH_")
      || normalized.startsWith("ADMIN_SSO_");
  })) {
    throw new Error("Function activation capabilities.secrets contains a reserved system secret");
  }
  return {
    ...(secrets ? { secrets } : {}),
    ...(outboundHosts ? { outbound_hosts: outboundHosts } : {}),
    ...(bindings ? { bindings } : {}),
    ...(typeof record.background === "boolean" ? { background: record.background } : {}),
  };
}

const MAX_FUNCTION_HEAP_BYTES = 512 * 1024 * 1024;

function functionLimits(value: unknown): FunctionLimits {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Function activation limits must be an object");
  }
  const record = value as Record<string, unknown>;
  const integer = (candidate: unknown): candidate is number =>
    typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate > 0;
  for (const field of ["timeout_ms", "max_request_body_bytes", "max_response_body_bytes", "wait_until_timeout_ms"]) {
    if (record[field] !== undefined && !integer(record[field])) {
      throw new Error(`Function activation limits.${field} is invalid`);
    }
  }
  if (record.max_heap_bytes !== undefined
    && (!integer(record.max_heap_bytes) || record.max_heap_bytes > MAX_FUNCTION_HEAP_BYTES)) {
    throw new Error("Function activation limits.max_heap_bytes is invalid");
  }
  return {
    ...(integer(record.timeout_ms) ? { timeout_ms: record.timeout_ms } : {}),
    ...(integer(record.max_request_body_bytes) ? { max_request_body_bytes: record.max_request_body_bytes } : {}),
    ...(integer(record.max_response_body_bytes) ? { max_response_body_bytes: record.max_response_body_bytes } : {}),
    ...(integer(record.wait_until_timeout_ms) ? { wait_until_timeout_ms: record.wait_until_timeout_ms } : {}),
    ...(integer(record.max_heap_bytes) ? { max_heap_bytes: record.max_heap_bytes } : {}),
  };
}

async function activeActivationManifest(
  projectRoot: string,
  functionName: string,
): Promise<EdgeFunctionActivationManifest> {
  const releaseMembers = await projectReleaseMembers(projectRoot);
  if (releaseMembers !== null) {
    const releaseMember = releaseMembers.get(functionName);
    if (releaseMember) return releaseMember;
    return {
      config: parseEdgeFunctionActivationManifest("{}").config,
      authority: {
        schema: "supacloud.edge-function-activation.v1",
        activation_id: "00000000-0000-4000-8000-000000000000",
        activation_generation: 0,
        previous_activation_id: null,
        target_state: "absent",
        artifact_sha256: null,
      },
    };
  }
  const configPath = path.resolve(projectRoot, `${functionName}.config.json`);
  return await readFunctionActivationManifest(configPath, projectRoot)
    ?? parseEdgeFunctionActivationManifest("{}");
}

async function preheatActivationSnapshot(
  projectRef: string,
  functionName: string,
  requestedVersion: string | null,
  activationId: string | null,
): Promise<FunctionActivationSnapshot> {
  const projectRoot = await resolveProjectRoot(projectRef);
  if (activationId) {
    const candidate = await readEdgeFunctionActivationGeneration(
      projectRoot,
      functionName,
      activationId,
    );
    if (candidate.authority.target_state !== "active"
      || candidate.config.version !== requestedVersion) {
      throw new Error("Function activation candidate does not match the requested version");
    }
    const activation = await resolvedFunctionPath({
      projectRef,
      functionName,
      requestedVersion,
      configOverride: {
        ...candidate.config,
        activationId: candidate.authority.activation_id,
        targetState: candidate.authority.target_state,
        artifactSha256: candidate.authority.artifact_sha256,
        authorityKind: "active",
      },
    });
    if (activation.artifactSha256 !== candidate.authority.artifact_sha256) {
      throw new Error("Function activation artifact does not match its immutable generation");
    }
    return activation;
  }
  const configOverride = requestedVersion === null
    ? undefined
    : await immutableVersionConfig(projectRoot, functionName, requestedVersion);
  return resolvedFunctionPath({
    projectRef,
    functionName,
    requestedVersion,
    configOverride,
  });
}

async function getProjectSecrets(
  projectRef: string,
): Promise<EdgeRuntimeProjectSecrets | null> {
  try {
    const { env, legacyApiKeysEnabled } = await loadTenantRuntimeEnv(projectRef);
    if (env.SUPACLOUD_PROJECT_REF && env.SUPACLOUD_PROJECT_REF !== projectRef) return null;
    const runtimeSecrets = readEdgeRuntimeProjectSecrets(env, legacyApiKeysEnabled);
    if (runtimeSecrets) {
      return { ...runtimeSecrets, projectRef };
    }

    const [keysRes, detailRes, authRuntimeRes] = await Promise.all([
      fetch(`${MGMT_API}/v1/projects/${projectRef}/api-keys`, {
        headers: { Authorization: `Bearer ${MASTER_TOKEN}` },
        signal: AbortSignal.timeout(5000),
      }),
      fetch(`${MGMT_API}/v1/projects/${projectRef}`, {
        headers: { Authorization: `Bearer ${MASTER_TOKEN}` },
        signal: AbortSignal.timeout(5000),
      }),
      fetch(`${MGMT_API}/v1/projects/${projectRef}/auth/runtime`, {
        headers: { Authorization: `Bearer ${MASTER_TOKEN}` },
        signal: AbortSignal.timeout(5000),
      }),
    ]);

    if (!keysRes.ok || !detailRes.ok || !authRuntimeRes.ok) {
      console.warn(
        `[verifyJwt] Failed to fetch secrets for ${projectRef}: keys=${keysRes.status} detail=${detailRes.status} authRuntime=${authRuntimeRes.status}`,
      );
      return null;
    }

    const keysArray = (await keysRes.json()) as {
      name: string;
      api_key: string;
    }[];
    const detail = (await detailRes.json()) as {
      jwt_secret?: string;
      config?: { auth?: {
        oauth_server?: { jwt_jwks?: unknown };
        third_party_auth?: unknown;
      } };
    };
    const authRuntime = (await authRuntimeRes.json()) as {
      mode?: "local" | "owner" | "shared";
    };
    if (authRuntime.mode === "shared") {
      console.warn(`[verifyJwt] Refusing local fallback secrets for SupAuth dependent ${projectRef}`);
      return null;
    }

    return {
      projectRef,
      publishableKey: keysArray?.find?.((k) => k.name === "publishable")?.api_key || "",
      secretKey: keysArray?.find?.((k) => k.name === "secret")?.api_key || "",
      legacyApiKeysEnabled,
      anonKey: keysArray?.find?.((k) => k.name === "anon")?.api_key || "",
      serviceRoleKey:
        keysArray?.find?.((k) => k.name === "service_role")?.api_key || "",
      jwtSecret: detail.jwt_secret || "",
      jwtJwks: normalizeJwtJwks(detail.config?.auth?.oauth_server?.jwt_jwks),
      thirdParty: normalizeThirdPartyJwtPolicy(detail.config?.auth?.third_party_auth),
      authRuntimeMode: normalizeEdgeRuntimeAuthRuntimeMode(authRuntime.mode),
      authIssuer: "",
    };
  } catch (err) {
    console.warn(
      `[verifyJwt] Error fetching secrets for ${projectRef}:`,
      err instanceof Error ? err.message : err,
    );
    return null;
  }
}

async function verifyJwt(
  projectRef: string,
  authHeader: string | null | undefined,
  apikeyHeader?: string | null,
): Promise<EdgeRuntimeJwtVerificationResult> {
  const secrets = await getProjectSecrets(projectRef);
  if (!secrets) return { verified: false, source: "none" };

  const result = await verifyEdgeRuntimeJwtContext(
    secrets,
    authHeader,
    apikeyHeader,
  );
  if (!result.verified) {
    console.warn(`[verifyJwt] JWT verification failed for ${projectRef}`);
  }
  return result;
}

const EDGE_RUNTIME_FUNCTION_ACTIVATION_SCHEMA =
  "supacloud.edge-runtime-function-activation.v1" as const;

function activationFenceResponse(projectRef: string, functionSlug: string): Response | null {
  if (!activationFences.has(activationFenceKey(projectRef, functionSlug))) return null;
  return new Response(JSON.stringify({
    error: "Function activation is in progress",
    code: "FUNCTION_ACTIVATION_FENCED",
  }), {
    status: 503,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "Retry-After": "1",
    },
  });
}

function activationControlBody(
  activationId: string,
  state: EdgeFunctionActivationState,
  foreground?: ActivationPoolControl,
  background?: ActivationPoolControl,
) {
  return {
    schema: EDGE_RUNTIME_FUNCTION_ACTIVATION_SCHEMA,
    activation_id: activationId,
    state,
    runtime_instance_id: RUNTIME_INSTANCE_ID,
    foreground_generation: foreground?.generation ?? pool.generation,
    background_generation: background?.generation ?? backgroundPool.generation,
    cancelled_queued: (foreground?.cancelledQueued ?? 0)
      + (background?.cancelledQueued ?? 0),
  };
}

function activationIdHeader(request: Request): string | null {
  const activationId = request.headers.get("x-supacloud-activation-id");
  return isEdgeFunctionActivationId(activationId) ? activationId : null;
}

function activationControlResponse(
  body: ReturnType<typeof activationControlBody>,
  status = 200,
): Response {
  return Response.json(body, { status });
}

function activeActivationLease(): { key: string; fence: RuntimeActivationFence } | null {
  const entry = activationFences.entries().next().value;
  return entry ? { key: entry[0], fence: entry[1] } : null;
}

function activationLeaseUnavailable(): Response | null {
  if (activationFences.size === 0) return null;
  return Response.json({
    error: "A Function activation lease is active",
    code: "FUNCTION_ACTIVATION_LEASE_ACTIVE",
  }, {
    status: 503,
    headers: { "Cache-Control": "no-store", "Retry-After": "1" },
  });
}

async function invalidateActivationPools(projectRef: string): Promise<ActivationPoolInvalidation> {
  const [foreground, background] = await Promise.all([
    pool.invalidateProject(projectRef),
    backgroundPool.invalidateProject(projectRef),
  ]);
  if (foreground.succeeded !== foreground.attempted
    || background.succeeded !== background.attempted) {
    throw new Error("Function activation fence invalidation was incomplete");
  }
  return { foreground, background };
}

async function currentActivationManifest(
  projectRef: string,
  functionSlug: string,
): Promise<EdgeFunctionActivationManifest> {
  return activeActivationManifest(await resolveProjectRoot(projectRef), functionSlug);
}

async function beginFunctionActivation(
  projectRef: string,
  functionSlug: string,
  activationId: string,
) {
  const projectRoot = await resolveProjectRoot(projectRef);
  const candidate = await readEdgeFunctionActivationGeneration(
    projectRoot,
    functionSlug,
    activationId,
  );
  if (candidate.authority.target_state === "active") {
    resolveEdgeRuntimeCompat(
      extractFunctionCompatConfig(candidate.config),
      HOST_RUNTIME_COMPAT_WINDOW,
    );
  }
  const current = await activeActivationManifest(projectRoot, functionSlug);
  assertActivationSuccessor(candidate, current);
  const key = activationFenceKey(projectRef, functionSlug);
  const existing = activeActivationLease();
  if (existing) {
    if (existing.key !== key
      || existing.fence.candidate.authority.activation_id !== activationId) {
      throw new Error("A foreign Function activation fence is already active");
    }
    const settled = await existing.fence.invalidation;
    return activationControlBody(
      activationId,
      "fenced",
      settled.foreground,
      settled.background,
    );
  }
  const invalidation = invalidateActivationPools(projectRef);
  const fence = {
    candidate,
    preheated: null,
    invalidation,
  } satisfies RuntimeActivationFence;
  activationFences.set(key, fence);
  try {
    const settled = await invalidation;
    return activationControlBody(
      activationId,
      "fenced",
      settled.foreground,
      settled.background,
    );
  } catch (error: unknown) {
    if (activationFences.get(key) === fence) activationFences.delete(key);
    throw error;
  }
}

async function functionActivationState(
  projectRef: string,
  functionSlug: string,
  activationId: string,
): Promise<EdgeFunctionActivationState> {
  const current = await currentActivationManifest(projectRef, functionSlug);
  return activationState(
    activationFences.get(activationFenceKey(projectRef, functionSlug)),
    activationAuthorityId(current),
    activationId,
  );
}

async function commitFunctionActivationFence(
  projectRef: string,
  functionSlug: string,
  activationId: string,
): Promise<EdgeFunctionActivationState> {
  const key = activationFenceKey(projectRef, functionSlug);
  const fence = activationFences.get(key);
  const current = await currentActivationManifest(projectRef, functionSlug);
  const state = activationState(fence, activationAuthorityId(current), activationId);
  if (state === "committed") {
    configCache.set(key, {
      ...current.config,
      activationId,
      targetState: current.authority?.target_state ?? null,
      artifactSha256: current.authority?.artifact_sha256 ?? null,
      authorityKind: current.authority === null ? "legacy" : "active",
      expiresAt: Date.now() + CONFIG_CACHE_TTL,
    });
    return state;
  }
  if (state !== "commit_pending" || !fence) return state;
  const preheated = fence.preheated;
  if (fence.candidate.authority.target_state === "active"
    && (!preheated
      || preheated.runtimeInstanceId !== RUNTIME_INSTANCE_ID
      || preheated.foregroundGeneration !== pool.generation
      || preheated.backgroundGeneration !== backgroundPool.generation)) {
    return "uncertain";
  }
  configCache.set(key, {
    ...fence.candidate.config,
    activationId,
    targetState: fence.candidate.authority.target_state,
    artifactSha256: fence.candidate.authority.artifact_sha256,
    authorityKind: "active",
    expiresAt: Date.now() + CONFIG_CACHE_TTL,
  });
  activationFences.delete(key);
  return "committed";
}

async function abortFunctionActivationFence(
  projectRef: string,
  functionSlug: string,
  activationId: string,
): Promise<EdgeFunctionActivationState> {
  const key = activationFenceKey(projectRef, functionSlug);
  const fence = activationFences.get(key);
  const current = await currentActivationManifest(projectRef, functionSlug);
  const state = activationState(fence, activationAuthorityId(current), activationId);
  if (state === "fenced" && fence) {
    activationFences.delete(key);
    return "aborted";
  }
  return state;
}

async function dispatchFunctionRequest(
  c: { params: Record<string, string>; headers: Record<string, string | undefined>; request: Request; set: { headers: Record<string, string | number | string[]> } },
  functionName: string,
) {
  const projectRef = c.headers["x-project-ref"];
  const authHeader = c.headers["authorization"] || null;
  const apikeyHeader = c.headers["apikey"] || null;
  if (!projectRef) {
    c.set.headers["x-relay-error"] = "true";
    return badRequest("Missing x-project-ref");
  }
  if (!isSafeProjectRef(projectRef) || !isSafeFunctionSlug(functionName)) {
    c.set.headers["x-relay-error"] = "true";
    return badRequest("Invalid project reference or function slug");
  }
  const fencedResponse = activationFenceResponse(projectRef, functionName);
  if (fencedResponse) return fencedResponse;
  if (FUNCTION_CORS_MODE === "permissive" && c.request.method === "OPTIONS") {
    try {
      await resolveFunctionPath(projectRef, functionName);
    } catch (error) {
      return functionDispatchError(error, c.set.headers as Record<string, string>);
    }
    return new Response(null, { status: 204 });
  }
  const blockedResponse = await authFailureBlockResponse(projectRef, functionName, authHeader, apikeyHeader);
  if (blockedResponse) {
    return blockedResponse;
  }

  const setHeaders = c.set.headers as Record<string, string>;
  let activation: FunctionActivationSnapshot;
  try {
    activation = await resolveFunctionPath(projectRef, functionName);
  } catch (error) {
    return functionDispatchError(error, setHeaders);
  }
  let verifiedSubject: string | undefined;
  if (c.request.method !== "OPTIONS" && activation.verifyJwt) {
    const verification = await verifyJwt(
      projectRef,
      authHeader,
      apikeyHeader,
    );
    if (!verification.verified) {
      const rateLimitResponse = await recordAuthFailure(projectRef, functionName, authHeader, apikeyHeader);
      if (rateLimitResponse) return rateLimitResponse;
      return new Response(JSON.stringify({ msg: "Invalid JWT" }), {
        status: 401,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        },
      });
    }
    verifiedSubject = verification.source === "jwt"
      ? verification.payload.sub
      : undefined;
  }

  const functionRequest = withVerifiedJwtContext(c.request, verifiedSubject);
  c.set.headers["x-sb-execution-id"] = crypto.randomUUID();
  const activationChangedResponse = activationFenceResponse(projectRef, functionName);
  if (activationChangedResponse) return activationChangedResponse;
  const response = await dispatchFunction(
    {
      projectRef,
      functionName,
      request: functionRequest,
      setHeaders,
      activation,
    },
  );

  if (response.status === 401) {
    const rateLimitResponse = await recordAuthFailure(projectRef, functionName, authHeader, apikeyHeader);
    if (rateLimitResponse) return rateLimitResponse;
  } else {
    await clearAuthFailure(projectRef, functionName, authHeader, apikeyHeader);
  }

  return response;
}

async function handleFunctionRequest(
  c: Parameters<typeof dispatchFunctionRequest>[0],
  functionName: string,
): Promise<Response> {
  const response = await dispatchFunctionRequest(c, functionName);
  if (FUNCTION_CORS_MODE === "function" || FUNCTION_CORS_MODE === "auto") return response;
  // 显式启用时由平台接管跨域；实际请求仍经过原有 JWT 和函数授权。
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(FUNCTION_CORS_HEADERS)) {
    if (name !== "Access-Control-Expose-Headers") headers.set(name, value);
  }
  const exposed = [headers.get("Access-Control-Expose-Headers"), FUNCTION_CORS_HEADERS["Access-Control-Expose-Headers"]]
    .filter(Boolean).join(", ");
  headers.set("Access-Control-Expose-Headers", exposed);
  headers.delete("Access-Control-Allow-Credentials");
  if (c.request.method === "OPTIONS") {
    const requestedHeaders = c.request.headers.get("Access-Control-Request-Headers");
    if (requestedHeaders) headers.set("Access-Control-Allow-Headers", requestedHeaders);
    headers.append("Vary", "Access-Control-Request-Headers");
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

const app = createBunNativeRouter({ name: "supacloud-edge-runtime" })
  .use(createProjectReleasePreheatRoutes({
    authorize: requireInternalAuth,
    epoch: () => ({
      runtime_instance_id: RUNTIME_INSTANCE_ID,
      foreground_generation: pool.generation, background_generation: backgroundPool.generation,
    }),
    assertAvailable() {
      if (activeActivationLease()) throw new Error("A Function activation lease is active");
    },
    async prepare(ref, functions) {
      const tenantEnvLoad = await loadTenantRuntimeEnv(ref);
      const moduleEpoch = getProjectModuleEpoch(ref);
      const requests = await Promise.all(functions.map(async entry => {
        const activation = await preheatActivationSnapshot(ref, entry.slug, entry.version, null);
        const functionEnv = projectFunctionEnvironment(tenantEnvLoad.env, activation.capabilities);
        const egressPolicy = await loadEdgeProjectEgressPolicy(
          ref,
          activation.capabilities.outbound_hosts,
        );
        const requestFor = (profile: TenantEnvExecutionProfile) => {
          const proof = tenantEnvModuleProof(ref, tenantEnvLoad.env, tenantEnvLoad, profile);
          const attestation = runtimePreheatIdentity({
            projectRef: ref, functionSlug: entry.slug, requestedVersion: entry.version,
            activation, tenantEnvLoad, executionProfile: profile, moduleEnvProof: proof,
          });
          if (!activation.attested || !attestation || !proof) throw new Error("Unattested release member");
          return {
            functionId: `${ref}_${entry.slug}_v${entry.version}`,
            functionPath: activation.functionPath, projectRoot: activation.projectRoot,
            projectRef: ref, moduleVersion: activation.moduleVersion, env: functionEnv,
            envProof: proof, attestation,
            compat: activation.compat,
            bytecode: activation.bytecode,
            limits: activation.limits,
            capabilities: activation.capabilities,
            egressPolicy,
            ...(profile === "background" ? { maxWorkers: resolveBackgroundPreheatWorkers() } : {}),
          };
        };
        return { foreground: requestFor("foreground"), background: requestFor("background") };
      }));
      return {
        foreground: requests.map(entry => entry.foreground),
        background: requests.map(entry => entry.background),
        assertCurrent() {
          if (!isTenantEnvLoadCurrent(ref, tenantEnvLoad) || tenantEnvLoad.loadState !== "loaded"
            || getProjectModuleEpoch(ref) !== moduleEpoch) throw new Error("Runtime environment changed");
        },
      };
    },
    foreground: pool, background: backgroundPool,
  }))
  // 默认保留函数自有 CORS；只有显式启用 permissive 才由平台接管。
  .get("/health", () => ({
    status: "ok",
    instanceId: RUNTIME_INSTANCE_ID,
    packageVersion: runtimeSourceIdentity.packageVersion,
    sourceSha256: runtimeSourceIdentity.sourceSha256,
  }))
  .get("/metrics", (c) => {
    const authError = requireInternalAuth(c.request);
    if (authError) return authError;

    const foreground = pool.snapshotMetrics("supacloud_edge");
    const background = backgroundPool.snapshotMetrics("supacloud_edge_background");
    const bytecode = Object.fromEntries(Object.entries(functionBytecodeCache.metrics)
      .map(([name, value]) => [`supacloud_edge_bytecode_${name}`, value]));
    const memory = jscMemoryUsage();
    const processMetrics = {
      supacloud_edge_process_rss_bytes: process.memoryUsage().rss,
      supacloud_edge_process_commit_bytes: memory.currentCommit,
      supacloud_edge_body_buffer_reserved_bytes: bodyBufferBudget.used,
      supacloud_edge_body_buffer_peak_bytes: bodyBufferBudget.peak,
      supacloud_edge_body_buffer_budget_bytes: bodyBufferBudget.limit,
      supacloud_edge_body_buffer_rejections: bodyBufferBudget.rejected,
      supacloud_edge_response_buffer_reserved_bytes: responseBufferBudget.used,
      supacloud_edge_response_buffer_peak_bytes: responseBufferBudget.peak,
      supacloud_edge_response_buffer_budget_bytes: responseBufferBudget.limit,
    };
    return Object.entries({ ...foreground, ...background, ...bytecode, ...processMetrics })
      .map(([key, value]) => `${key} ${value}`)
      .join("\n");
  })

  .post("/internal/function-activation/:ref/:slug/begin", async (c) => {
    const authError = requireInternalAuth(c.request);
    if (authError) return authError;
    const activationId = activationIdHeader(c.request);
    if (!activationId || !checkEdgeProjectFunctionParams(c.params)) {
      return badRequest("Invalid Function activation identity");
    }
    try {
      return activationControlResponse(await beginFunctionActivation(
        c.params.ref,
        c.params.slug,
        activationId,
      ));
    } catch {
      return activationControlResponse(
        activationControlBody(activationId, "uncertain"),
        409,
      );
    }
  })

  .post("/internal/function-activation/:ref/:slug/commit", async (c) => {
    const authError = requireInternalAuth(c.request);
    if (authError) return authError;
    const activationId = activationIdHeader(c.request);
    if (!activationId || !checkEdgeProjectFunctionParams(c.params)) {
      return badRequest("Invalid Function activation identity");
    }
    const state = await commitFunctionActivationFence(
      c.params.ref,
      c.params.slug,
      activationId,
    );
    return activationControlResponse(
      activationControlBody(activationId, state),
      state === "committed" ? 200 : 409,
    );
  })

  .post("/internal/function-activation/:ref/:slug/abort", async (c) => {
    const authError = requireInternalAuth(c.request);
    if (authError) return authError;
    const activationId = activationIdHeader(c.request);
    if (!activationId || !checkEdgeProjectFunctionParams(c.params)) {
      return badRequest("Invalid Function activation identity");
    }
    const state = await abortFunctionActivationFence(
      c.params.ref,
      c.params.slug,
      activationId,
    );
    return activationControlResponse(
      activationControlBody(activationId, state),
      state === "aborted" || state === "committed" ? 200 : 409,
    );
  })

  .get("/internal/function-activation/:ref/:slug/status", async (c) => {
    const authError = requireInternalAuth(c.request);
    if (authError) return authError;
    const activationId = activationIdHeader(c.request);
    if (!activationId || !checkEdgeProjectFunctionParams(c.params)) {
      return badRequest("Invalid Function activation identity");
    }
    const state = await functionActivationState(
      c.params.ref,
      c.params.slug,
      activationId,
    );
    return activationControlResponse(
      activationControlBody(activationId, state),
      state === "uncertain" ? 409 : 200,
    );
  })

  .post("/invalidate/:ref/:slug", async (c) => {
    const authError = requireInternalAuth(c.request);
    if (authError) return authError;
    if (!checkEdgeProjectFunctionParams(c.params)) {
      return badRequest("Invalid project reference or function slug");
    }
    const leaseUnavailable = activationLeaseUnavailable();
    if (leaseUnavailable) return leaseUnavailable;

    const functionId = `${c.params.ref}_${c.params.slug}`;
    configCache.delete(`${c.params.ref}/${c.params.slug}`);
    invalidateTenantEnvCache(c.params.ref);
    const [foreground, background] = await Promise.all([
      pool.invalidateModule(functionId),
      backgroundPool.invalidateModule(functionId),
    ]);
    return {
      invalidated: functionId,
      runtime_instance_id: RUNTIME_INSTANCE_ID,
      module_scope: "legacy-base-only",
      immutable_versions_retained: true,
      config_cache_evicted: true,
      success: foreground.succeeded === foreground.attempted
        && background.succeeded === background.attempted,
      foreground,
      background,
    };
  })

  .post("/invalidate-env/:ref", async (c) => {
    const authError = requireInternalAuth(c.request);
    if (authError) return authError;
    if (!checkEdgeProjectParam(c.params)) {
      return badRequest("Invalid project reference");
    }
    const leaseUnavailable = activationLeaseUnavailable();
    if (leaseUnavailable) return leaseUnavailable;

    invalidateTenantEnvCache(c.params.ref);
    const moduleEpoch = bumpProjectModuleEpoch(c.params.ref);
    const [foreground, background] = await Promise.all([
      pool.invalidateProject(c.params.ref),
      backgroundPool.invalidateProject(c.params.ref),
    ]);
    return { invalidated: c.params.ref, moduleEpoch, foreground, background };
  })

  .get("/internal/runtime-env-observation/:ref", (c) => {
    const authError = requireInternalAuth(c.request);
    if (authError) return authError;
    if (!checkEdgeProjectParam(c.params)) {
      return badRequest("Invalid project reference");
    }
    return runtimeEnvObservation(c.params.ref);
  })

  .get("/internal/runtime-compat", (c) => {
    const authError = requireInternalAuth(c.request);
    if (authError) return authError;
    return buildEdgeRuntimeHostCompatDescriptor(HOST_RUNTIME_COMPAT_WINDOW);
  })

  .get("/internal/runtime-activation-epoch", (c) => {
    const authError = requireInternalAuth(c.request);
    if (authError) return authError;
    return {
      project_release_schema: "supacloud.project-function-release.v1",
      project_preheat_schema: PROJECT_PREHEAT_SCHEMA,
      runtime_instance_id: RUNTIME_INSTANCE_ID,
      foreground_generation: pool.generation,
      background_generation: backgroundPool.generation,
    };
  })

  .post("/preheat/:ref/:slug", async (c) => {
    const authError = requireInternalAuth(c.request);
    if (authError) return authError;
    if (!checkEdgeProjectFunctionParams(c.params)) {
      return badRequest("Invalid project reference or function slug");
    }

    try {
      const requestedVersion = c.request.headers.get("x-supacloud-function-version") || null;
      const rawActivationId = c.request.headers.get("x-supacloud-activation-id");
      const activationId = rawActivationId === null ? null : activationIdHeader(c.request);
      if (rawActivationId !== null && activationId === null) {
        return badRequest("Invalid Function activation identity");
      }
      const fenceKey = activationFenceKey(c.params.ref, c.params.slug);
      const activeLease = activeActivationLease();
      if (activeLease
        && (activeLease.key !== fenceKey
          || activeLease.fence.candidate.authority.activation_id !== activationId)) {
        throw new Error("A foreign Function activation lease is active");
      }
      const activationFence = activationId ? activeLease?.fence : undefined;
      if (activationId
        && activationFence?.candidate.authority.activation_id !== activationId) {
        throw new Error("Function activation is not fenced by the requested candidate");
      }
      const activation = await preheatActivationSnapshot(
        c.params.ref,
        c.params.slug,
        requestedVersion,
        activationId,
      );
      const { functionPath, projectRoot, moduleVersion } = activation;
      const versionSuffix = activation.activeVersion ? `_v${activation.activeVersion}` : "";
      const functionId = `${c.params.ref}_${c.params.slug}${versionSuffix}`;
      const tenantEnvLoad = await loadTenantRuntimeEnv(c.params.ref);
      if (!isTenantEnvLoadCurrent(c.params.ref, tenantEnvLoad)) {
        throw new Error("Runtime environment changed during preheat");
      }
      const tenantEnv = tenantEnvLoad.env;
      const functionEnv = projectFunctionEnvironment(tenantEnv, activation.capabilities);
      const preheatEgressPolicy = await loadEdgeProjectEgressPolicy(
        c.params.ref,
        activation.capabilities.outbound_hosts,
      );
      const foregroundModuleEnvProof = tenantEnvModuleProof(
        c.params.ref,
        tenantEnv,
        tenantEnvLoad,
        "foreground",
      );
      const backgroundModuleEnvProof = tenantEnvModuleProof(
        c.params.ref,
        tenantEnv,
        tenantEnvLoad,
        "background",
      );
      const foregroundAttestation = runtimePreheatIdentity({
        projectRef: c.params.ref,
        functionSlug: c.params.slug,
        requestedVersion,
        activation,
        tenantEnvLoad,
        executionProfile: "foreground",
        moduleEnvProof: foregroundModuleEnvProof,
      });
      const backgroundAttestation = runtimePreheatIdentity({
        projectRef: c.params.ref,
        functionSlug: c.params.slug,
        requestedVersion,
        activation,
        tenantEnvLoad,
        executionProfile: "background",
        moduleEnvProof: backgroundModuleEnvProof,
      });
      const [foreground, background] = requestedVersion
        ? await Promise.all([
            pool.preheatVersionedIdleWorkers({
              functionId,
              functionPath,
              projectRoot,
              env: functionEnv,
              projectRef: c.params.ref,
              moduleVersion,
              envProof: foregroundModuleEnvProof || undefined,
              attestation: foregroundAttestation ?? undefined,
              compat: activation.compat,
              bytecode: activation.bytecode,
              limits: activation.limits,
              capabilities: activation.capabilities,
              egressPolicy: preheatEgressPolicy,
            }),
            backgroundPool.preheatVersionedIdleWorkers({
              functionId,
              functionPath,
              projectRoot,
              env: functionEnv,
              projectRef: c.params.ref,
              moduleVersion,
              envProof: backgroundModuleEnvProof || undefined,
              attestation: backgroundAttestation ?? undefined,
              compat: activation.compat,
              bytecode: activation.bytecode,
              limits: activation.limits,
              capabilities: activation.capabilities,
              egressPolicy: preheatEgressPolicy,
              maxWorkers: resolveBackgroundPreheatWorkers(),
            }),
          ])
        : await Promise.all([
            pool.preheatIdleWorkers(functionId, functionPath, projectRoot, functionEnv, {
              projectRef: c.params.ref,
              moduleVersion,
              envProof: foregroundModuleEnvProof || undefined,
              attestation: foregroundAttestation ?? undefined,
              compat: activation.compat,
              bytecode: activation.bytecode,
              limits: activation.limits,
              capabilities: activation.capabilities,
              egressPolicy: preheatEgressPolicy,
            }),
            backgroundPool.preheatIdleWorkers(functionId, functionPath, projectRoot, functionEnv, {
              projectRef: c.params.ref,
              moduleVersion,
              envProof: backgroundModuleEnvProof || undefined,
              attestation: backgroundAttestation ?? undefined,
              compat: activation.compat,
              bytecode: activation.bytecode,
              limits: activation.limits,
              capabilities: activation.capabilities,
              egressPolicy: preheatEgressPolicy,
              maxWorkers: resolveBackgroundPreheatWorkers(),
            }),
          ]);
      const complete = activation.attested
        && hasCompletePreheatAttestation(foreground)
        && hasCompletePreheatAttestation(background)
        && isTenantEnvLoadCurrent(c.params.ref, tenantEnvLoad)
        && (!activationId || activationFences.get(fenceKey) === activationFence);
      const generationProof = activationPreheatProof(foreground, background);
      const generationsCurrent = generationProof !== null
        && generationProof.foregroundGeneration === pool.generation
        && generationProof.backgroundGeneration === backgroundPool.generation;
      if (complete && activationFence && generationsCurrent) {
        activationFence.preheated = generationProof;
      }
      const attestation = complete ? foreground.attestation : null;
      return {
        preheated: functionId,
        version: requestedVersion,
        success: complete
          && tenantEnvLoad.loadState === "loaded"
          && (!activationFence || generationsCurrent),
        attestation,
        foreground,
        background,
      };
    } catch (error) {
      return badRequest(error instanceof Error ? error.message : "Invalid function path");
    }
  })

  .all("/internal/background/:ref/:functionName/*", async (c) => {
    const authError = requireInternalAuth(c.request);
    if (authError) return authError;
    const fencedResponse = activationFenceResponse(c.params.ref, c.params.functionName);
    if (fencedResponse) return fencedResponse;

    const setHeaders = c.set.headers as Record<string, string>;
    setHeaders["x-sb-execution-id"] = crypto.randomUUID();
    setHeaders["x-supacloud-background-pool"] = "true";
    const logs: Array<{
      timestamp: string;
      stream: "stdout" | "stderr";
      level: string;
      message: string;
    }> = [];

    const tenantEnvLoad = await loadTenantRuntimeEnv(c.params.ref);
    const backgroundDispatch = buildBackgroundForwardDispatch(c.request, tenantEnvLoad.env);
    const requestedVersion = backgroundDispatch.forwardedRequest.headers.get("x-supacloud-function-version");
    let response: Response;
    try {
      const activation = await resolveFunctionPath(
        c.params.ref,
        c.params.functionName,
        requestedVersion,
        resolveTrustedBackgroundFunctionVersionBinding,
      );
      const activationChangedResponse = activationFenceResponse(
        c.params.ref,
        c.params.functionName,
      );
      if (activationChangedResponse) return activationChangedResponse;
      response = await dispatchFunction(
        {
          projectRef: c.params.ref,
          functionName: c.params.functionName,
          request: backgroundDispatch.forwardedRequest,
          setHeaders,
          activation,
        },
        {
          background: true,
          tenantEnv: backgroundDispatch.tenantEnv,
          tenantEnvLoad,
          cancelKey: c.request.headers.get("x-supacloud-task-id") || undefined,
          onLog: (entry) => {
            logs.push(entry);
            if (logs.length > 200) logs.shift();
          },
        },
      );
    } catch (error) {
      response = functionDispatchError(error, setHeaders);
    }
    const bodyText = await response.text();
    return new Response(
      JSON.stringify({
        status: response.status,
        headers: Object.fromEntries(response.headers.entries()),
        bodyText,
        logs,
      }),
      {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "x-supacloud-background-envelope": "true",
        },
      },
    );
  })
  .all("/internal/background/:ref/:functionName", async (c) => {
    const authError = requireInternalAuth(c.request);
    if (authError) return authError;
    const fencedResponse = activationFenceResponse(c.params.ref, c.params.functionName);
    if (fencedResponse) return fencedResponse;

    const setHeaders = c.set.headers as Record<string, string>;
    setHeaders["x-sb-execution-id"] = crypto.randomUUID();
    setHeaders["x-supacloud-background-pool"] = "true";
    const logs: Array<{
      timestamp: string;
      stream: "stdout" | "stderr";
      level: string;
      message: string;
    }> = [];

    const tenantEnvLoad = await loadTenantRuntimeEnv(c.params.ref);
    const backgroundDispatch = buildBackgroundForwardDispatch(c.request, tenantEnvLoad.env);
    const requestedVersion = backgroundDispatch.forwardedRequest.headers.get("x-supacloud-function-version");
    let response: Response;
    try {
      const activation = await resolveFunctionPath(
        c.params.ref,
        c.params.functionName,
        requestedVersion,
        resolveTrustedBackgroundFunctionVersionBinding,
      );
      const activationChangedResponse = activationFenceResponse(
        c.params.ref,
        c.params.functionName,
      );
      if (activationChangedResponse) return activationChangedResponse;
      response = await dispatchFunction(
        {
          projectRef: c.params.ref,
          functionName: c.params.functionName,
          request: backgroundDispatch.forwardedRequest,
          setHeaders,
          activation,
        },
        {
          background: true,
          tenantEnv: backgroundDispatch.tenantEnv,
          tenantEnvLoad,
          cancelKey: c.request.headers.get("x-supacloud-task-id") || undefined,
          onLog: (entry) => {
            logs.push(entry);
            if (logs.length > 200) logs.shift();
          },
        },
      );
    } catch (error) {
      response = functionDispatchError(error, setHeaders);
    }
    const bodyText = await response.text();
    return new Response(
      JSON.stringify({
        status: response.status,
        headers: Object.fromEntries(response.headers.entries()),
        bodyText,
        logs,
      }),
      {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "x-supacloud-background-envelope": "true",
        },
      },
    );
  })
  .post("/internal/background/cancel/:taskId", async (c) => {
    const authError = requireInternalAuth(c.request);
    if (authError) return authError;

    const cancelled = backgroundPool.cancel(c.params.taskId);
    return new Response(JSON.stringify({ cancelled }), {
      status: cancelled ? 200 : 404,
      headers: { "Content-Type": "application/json" },
    });
  })

  .all("/functions/v1/:functionName/*", async (c) =>
    handleFunctionRequest(
      { params: c.params, headers: c.headers as Record<string, string | undefined>, request: c.request, set: c.set },
      c.params.functionName,
    )
  )
  .all("/functions/v1/:functionName", async (c) =>
    handleFunctionRequest(
      { params: c.params, headers: c.headers as Record<string, string | undefined>, request: c.request, set: c.set },
      c.params.functionName,
    )
  )
  .all("/:functionName/*", async (c) =>
    handleFunctionRequest(
      { params: c.params, headers: c.headers as Record<string, string | undefined>, request: c.request, set: c.set },
      c.params.functionName,
    )
  )
  .all("/:functionName", async (c) =>
    handleFunctionRequest(
      { params: c.params, headers: c.headers as Record<string, string | undefined>, request: c.request, set: c.set },
      c.params.functionName,
    )
  );

export { app };

const gracefulShutdown = async (signal: string, exitCode = 0) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[EdgeRuntime] Received ${signal}, shutting down gracefully...`);

  try {
    await app.stop();
  } catch {
  }

  try {
    const drainTimeout = setTimeout(() => {
      console.error("[EdgeRuntime] Force exit after drain timeout");
      process.exit(1);
    }, 30_000);

    await Promise.race([
      Promise.all([pool.drain(), backgroundPool.drain()]),
      new Promise<void>((_, reject) =>
        setTimeout(() => reject(new Error("drain timeout")), 30_000)
      ),
    ]);

    await functionBytecodeCache.dispose();
    await edgeOtlpExporter.shutdown();
    clearTimeout(drainTimeout);
  } catch {
    console.error("[EdgeRuntime] Drain timed out, forcing exit");
  }

  // Bulk preheats are drained above; leave time for their control responses to flush.
  if (exitCode !== 0) await Bun.sleep(WORKER_RECYCLE_RESPONSE_GRACE_MS);

  process.exit(exitCode);
};

if (!AOT_CAPTURE) {
  app.listen({ port: PORT, hostname: HOST, maxRequestBodySize: resolveMaxHttpBodySizeBytes() });
  console.log(`🚀 Edge Runtime on ${HOST}:${PORT} (${POOL_SIZE} workers)`);

  process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
  process.on("SIGINT", () => gracefulShutdown("SIGINT"));

  process.on("uncaughtException", (err) => {
    console.error("[EdgeRuntime] FATAL uncaughtException:", err);
    process.exit(1);
  });
  process.on("unhandledRejection", (reason) => {
    console.error("[EdgeRuntime] unhandledRejection:", reason);
  });

  const memoryCgroups = await resolveMemoryCgroups();
  if (memoryCgroups.length > 0 || RSS_BUDGET !== undefined) {
    const monitor = createMemoryPressureMonitor({
      sample: () => shuttingDown ? Promise.resolve(null) : sampleRuntimeMemory(memoryCgroups, RSS_BUDGET),
      onAdmissionStateChange: ({ blocked, recovering, snapshot }) => {
        pool.setAdmissionBlocked(blocked, recovering);
        backgroundPool.setAdmissionBlocked(blocked, recovering);
        if (snapshot) {
          console.warn("[EdgeRuntime] Memory admission state changed", {
            blocked,
            recovering,
            currentBytes: snapshot.currentBytes,
            highBytes: snapshot.highBytes,
          });
        }
      },
      onPressure: (snapshot) => {
        console.error("[EdgeRuntime] Sustained runtime memory pressure; recycling runtime", {
          ...snapshot,
          ...pool.snapshotMetrics("supacloud_edge"),
          ...backgroundPool.snapshotMetrics("supacloud_edge_background"),
        });
        void gracefulShutdown("runtime memory pressure", 1);
      },
      onError: (error) => console.warn("[EdgeRuntime] Memory pressure sampling failed", error),
    });
    setInterval(() => { void monitor.poll(); }, 1_000).unref();
  }

  // Keep the main runtime process alive so systemd can supervise the actual server
  // process instead of observing Bun's temporary bootstrap completion.
  await new Promise<void>(() => {});
}
