import { resolve } from "node:path";
import {
  CURRENT_EDGE_RUNTIME_COMPAT_EPOCH,
  parseEdgeRuntimeCompatConfig,
  type EdgeRuntimeCompatConfig,
  type EdgeRuntimeCompatFlag,
} from "@supacloud/delivery/runtime-compat";
import { readFunctionFile } from "./trusted-function-files";
import { functionBytecodeMode } from "./function-bytecode-contract";

export const EDGE_FUNCTION_ACTIVATION_SCHEMA = "supacloud.edge-function-activation.v1" as const;
export const EDGE_FUNCTION_ACTIVATION_FIELD = "_supacloud_activation" as const;

const ACTIVATION_ID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const FUNCTION_SLUG_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;
const VERSION_PATTERN = /^(?:0|[1-9]\d*)$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const MAX_FUNCTION_TIMEOUT_MS = 900_000;
const MAX_FUNCTION_BODY_BYTES = Number.MAX_SAFE_INTEGER;
const MAX_WAIT_UNTIL_TIMEOUT_MS = 900_000;
const MAX_FUNCTION_HEAP_BYTES = 512 * 1024 * 1024;
const AUTHORITY_KEYS = [
  "activation_generation",
  "activation_id",
  "artifact_sha256",
  "previous_activation_id",
  "schema",
  "target_state",
] as const;

export type EdgeFunctionActivationAuthority = {
  schema: typeof EDGE_FUNCTION_ACTIVATION_SCHEMA;
  activation_id: string;
  activation_generation: number;
  previous_activation_id: string | null;
  target_state: "active" | "absent";
  artifact_sha256: string | null;
};

export type EdgeFunctionActivationConfig = {
  verify_jwt: boolean;
  bytecode: "off" | "auto" | "required";
  framework: "fetch" | "hono" | "sveltekit-function";
  version: string | null;
  compat_epoch?: number;
  compat_flags?: EdgeRuntimeCompatFlag[];
  capabilities: {
    secrets?: string[];
    outbound_hosts?: string[];
    bindings?: string[];
    background?: boolean;
  };
  limits: {
    timeout_ms?: number;
    max_request_body_bytes?: number;
    max_response_body_bytes?: number;
    wait_until_timeout_ms?: number;
    max_heap_bytes?: number;
  };
};

export type EdgeFunctionActivationManifest = {
  authority: EdgeFunctionActivationAuthority | null;
  config: EdgeFunctionActivationConfig;
};

export type EdgeFunctionActivationFence = {
  candidate: EdgeFunctionActivationManifest & {
    authority: EdgeFunctionActivationAuthority;
  };
  preheated: {
    runtimeInstanceId: string;
    foregroundGeneration: number;
    backgroundGeneration: number;
  } | null;
};

export type EdgeFunctionActivationState =
  | "fenced"
  | "commit_pending"
  | "committed"
  | "aborted"
  | "uncertain";

function isPlainRecord(candidate: unknown): candidate is Record<string, unknown> {
  if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) return false;
  const prototype = Object.getPrototypeOf(candidate);
  return prototype === Object.prototype || prototype === null;
}

function hasExactAuthorityKeys(record: Record<string, unknown>): boolean {
  const keys = Object.keys(record).sort();
  return keys.length === AUTHORITY_KEYS.length
    && AUTHORITY_KEYS.every((key, index) => keys[index] === key);
}

function parseAuthority(candidate: unknown): EdgeFunctionActivationAuthority {
  if (!isPlainRecord(candidate) || !hasExactAuthorityKeys(candidate)) {
    throw new Error("Function activation authority has an invalid shape");
  }
  const previousId = candidate.previous_activation_id;
  if (candidate.schema !== EDGE_FUNCTION_ACTIVATION_SCHEMA
    || typeof candidate.activation_id !== "string"
    || !ACTIVATION_ID_PATTERN.test(candidate.activation_id)
    || !Number.isSafeInteger(candidate.activation_generation)
    || Number(candidate.activation_generation) < 1
    || (previousId !== null
      && (typeof previousId !== "string" || !ACTIVATION_ID_PATTERN.test(previousId)))
    || (candidate.target_state !== "active" && candidate.target_state !== "absent")) {
    throw new Error("Function activation authority contains invalid identity fields");
  }
  if (candidate.target_state === "active") {
    if (typeof candidate.artifact_sha256 !== "string"
      || !SHA256_PATTERN.test(candidate.artifact_sha256)) {
      throw new Error("Active Function activation requires an artifact digest");
    }
  } else if (candidate.artifact_sha256 !== null) {
    throw new Error("Absent Function activation cannot identify an artifact");
  }
  return candidate as EdgeFunctionActivationAuthority;
}

export function parseFunctionCompatFields(
  document: Record<string, unknown>,
): Pick<EdgeFunctionActivationConfig, "compat_epoch" | "compat_flags"> {
  if (document.compat_epoch === undefined && document.compat_flags === undefined) {
    return {};
  }
  let parsed: EdgeRuntimeCompatConfig;
  try {
    parsed = parseEdgeRuntimeCompatConfig(
      {
        compat_epoch: document.compat_epoch ?? CURRENT_EDGE_RUNTIME_COMPAT_EPOCH,
        ...(document.compat_flags === undefined ? {} : { compat_flags: document.compat_flags }),
      },
      { allowRetiredEpoch: true },
    );
  } catch (error) {
    throw new Error(
      error instanceof Error
        ? `Function activation config contains invalid runtime compatibility settings: ${error.message}`
        : "Function activation config contains invalid runtime compatibility settings",
    );
  }
  return {
    ...(document.compat_epoch !== undefined ? { compat_epoch: parsed.compat_epoch } : {}),
    ...(parsed.compat_flags && parsed.compat_flags.length > 0
      ? { compat_flags: parsed.compat_flags }
      : {}),
  };
}

export function extractFunctionCompatConfig(
  config: Pick<EdgeFunctionActivationConfig, "compat_epoch" | "compat_flags">,
): EdgeRuntimeCompatConfig | undefined {
  if (config.compat_epoch === undefined && config.compat_flags === undefined) {
    return undefined;
  }
  return {
    compat_epoch: config.compat_epoch ?? CURRENT_EDGE_RUNTIME_COMPAT_EPOCH,
    ...(config.compat_flags && config.compat_flags.length > 0
      ? { compat_flags: [...config.compat_flags] }
      : {}),
  };
}

function parseConfig(document: Record<string, unknown>): EdgeFunctionActivationConfig {
  const rawVersion = document.version;
  if (rawVersion !== undefined
    && (typeof rawVersion !== "string" || !VERSION_PATTERN.test(rawVersion))) {
    throw new Error("Function activation config contains an invalid version");
  }
  const framework = document.framework ?? "fetch";
  if (framework !== "fetch"
    && framework !== "hono"
    && framework !== "sveltekit-function") {
    throw new Error("Function activation config contains an unsupported framework");
  }
  const compatFields = parseFunctionCompatFields(document);
  return {
    verify_jwt: document.verify_jwt !== false,
    bytecode: functionBytecodeMode(document.bytecode),
    framework,
    version: rawVersion ?? null,
    ...compatFields,
    capabilities: parseCapabilities(document.capabilities),
    limits: parseLimits(document.limits),
  };
}

function parseCapabilities(value: unknown): EdgeFunctionActivationConfig["capabilities"] {
  if (value === undefined) return {};
  if (!isPlainRecord(value)) throw new Error("Function activation config contains invalid capabilities");
  const strings = (candidate: unknown): string[] | undefined => Array.isArray(candidate)
    && candidate.length <= 128
    && candidate.every((entry) => typeof entry === "string" && entry.trim().length > 0)
      ? candidate as string[]
      : undefined;
  for (const key of ["secrets", "outbound_hosts", "bindings"] as const) {
    if (value[key] !== undefined && !strings(value[key])) {
      throw new Error(`Function activation config contains invalid capabilities.${key}`);
    }
  }
  const secrets = strings(value.secrets);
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
    throw new Error("Function activation config contains reserved capabilities.secrets");
  }
  if (value.background !== undefined && typeof value.background !== "boolean") {
    throw new Error("Function activation config contains invalid capabilities.background");
  }
  return {
    ...(secrets ? { secrets } : {}),
    ...(strings(value.outbound_hosts) ? { outbound_hosts: strings(value.outbound_hosts) } : {}),
    ...(strings(value.bindings) ? { bindings: strings(value.bindings) } : {}),
    ...(typeof value.background === "boolean" ? { background: value.background } : {}),
  };
}

function parseLimits(value: unknown): EdgeFunctionActivationConfig["limits"] {
  if (value === undefined) return {};
  if (!isPlainRecord(value)) throw new Error("Function activation config contains invalid limits");
  const maxima = {
    timeout_ms: MAX_FUNCTION_TIMEOUT_MS,
    max_request_body_bytes: MAX_FUNCTION_BODY_BYTES,
    max_response_body_bytes: MAX_FUNCTION_BODY_BYTES,
    wait_until_timeout_ms: MAX_WAIT_UNTIL_TIMEOUT_MS,
    max_heap_bytes: MAX_FUNCTION_HEAP_BYTES,
  } as const;
  const positive = (candidate: unknown, max: number): candidate is number =>
    typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate > 0 && candidate <= max;
  for (const key of Object.keys(maxima) as Array<keyof typeof maxima>) {
    if (value[key] !== undefined && !positive(value[key], maxima[key])) {
      throw new Error(`Function activation config contains invalid limits.${key}`);
    }
  }
  return {
    ...(positive(value.timeout_ms, maxima.timeout_ms) ? { timeout_ms: value.timeout_ms } : {}),
    ...(positive(value.max_request_body_bytes, maxima.max_request_body_bytes) ? { max_request_body_bytes: value.max_request_body_bytes } : {}),
    ...(positive(value.max_response_body_bytes, maxima.max_response_body_bytes) ? { max_response_body_bytes: value.max_response_body_bytes } : {}),
    ...(positive(value.wait_until_timeout_ms, maxima.wait_until_timeout_ms) ? { wait_until_timeout_ms: value.wait_until_timeout_ms } : {}),
    ...(positive(value.max_heap_bytes, maxima.max_heap_bytes) ? { max_heap_bytes: value.max_heap_bytes } : {}),
  };
}

export function parseEdgeFunctionActivationManifest(
  rawManifest: string,
): EdgeFunctionActivationManifest {
  const document: unknown = JSON.parse(rawManifest);
  if (!isPlainRecord(document)) throw new Error("Function config must be a plain object");
  const rawAuthority = document[EDGE_FUNCTION_ACTIVATION_FIELD];
  const authority = rawAuthority === undefined ? null : parseAuthority(rawAuthority);
  const config = parseConfig(document);
  if (authority?.target_state === "active" && config.version === null) {
    throw new Error("Active Function activation must identify a version");
  }
  if (authority?.target_state === "absent" && config.version !== null) {
    throw new Error("Absent Function activation cannot identify a version");
  }
  return { authority, config };
}

export function edgeFunctionActivationGenerationPath(
  projectRoot: string,
  functionSlug: string,
  activationId: string,
): string {
  if (!FUNCTION_SLUG_PATTERN.test(functionSlug)) {
    throw new Error("Invalid Function slug");
  }
  if (!ACTIVATION_ID_PATTERN.test(activationId)) {
    throw new Error("Invalid Function activation identifier");
  }
  return resolve(
    projectRoot,
    ".activation-generations",
    functionSlug,
    `${activationId}.json`,
  );
}

export function isEdgeFunctionActivationId(candidate: unknown): candidate is string {
  return typeof candidate === "string" && ACTIVATION_ID_PATTERN.test(candidate);
}

export async function readEdgeFunctionActivationGeneration(
  projectRoot: string,
  functionSlug: string,
  activationId: string,
): Promise<EdgeFunctionActivationManifest & { authority: EdgeFunctionActivationAuthority }> {
  const generationPath = edgeFunctionActivationGenerationPath(
    projectRoot,
    functionSlug,
    activationId,
  );
  const generationFile = await readFunctionFile(generationPath);
  const manifest = parseEdgeFunctionActivationManifest(generationFile.bytes.toString("utf8"));
  if (!manifest.authority || manifest.authority.activation_id !== activationId) {
    throw new Error("Function activation generation identity does not match its path");
  }
  return { ...manifest, authority: manifest.authority };
}

export function activationAuthorityId(
  manifest: EdgeFunctionActivationManifest,
): string | null {
  return manifest.authority?.activation_id ?? null;
}

export function activationFenceKey(projectRef: string, functionSlug: string): string {
  return `${projectRef}/${functionSlug}`;
}

export function activationState(
  fence: EdgeFunctionActivationFence | undefined,
  currentActivationId: string | null,
  requestedActivationId: string,
): EdgeFunctionActivationState {
  if (currentActivationId === requestedActivationId) {
    if (!fence) return "committed";
    return fence.candidate.authority.activation_id === requestedActivationId
      ? "commit_pending"
      : "uncertain";
  }
  if (!fence) return "uncertain";
  if (fence.candidate.authority.activation_id !== requestedActivationId) return "uncertain";
  return currentActivationId === fence.candidate.authority.previous_activation_id
    ? "fenced"
    : "uncertain";
}

export function assertActivationSuccessor(
  candidate: EdgeFunctionActivationManifest & { authority: EdgeFunctionActivationAuthority },
  current: EdgeFunctionActivationManifest,
): void {
  const currentId = activationAuthorityId(current);
  const currentGeneration = current.authority?.activation_generation ?? 0;
  if (candidate.authority.previous_activation_id !== currentId
    || candidate.authority.activation_generation !== currentGeneration + 1) {
    throw new Error("Function activation candidate is not the current authority successor");
  }
}
