import { requestValidatedJson } from "./validated-json";

export type RequestFn = (url: string, options: RequestInit) => Promise<Response>;

export interface LegacyKeyPolicyBlocker {
  code: string;
  hard: boolean;
  message: string;
}

export interface LegacyApiKeyPolicyChecks {
  es256_jwt_keys_active: boolean;
  auth_runtime_mode: string;
  authority_project_ref: string;
  publishable_key_configured: boolean;
  secret_key_configured: boolean;
  zero_observed_legacy_traffic: boolean;
  observed_legacy_uses_total: number;
  observed_by_surface: Record<string, number>;
}

export interface LegacyApiKeyPolicyReport {
  project_ref: string;
  legacy_api_keys_enabled: boolean;
  ready_to_retire: boolean;
  checks: LegacyApiKeyPolicyChecks;
  blockers: LegacyKeyPolicyBlocker[];
}

export type LegacyApiKeyPolicyMutationOutcome =
  | { kind: "updated"; policy: LegacyApiKeyPolicyReport }
  | {
      kind: "blocked";
      code: string;
      message: string;
      policy: LegacyApiKeyPolicyReport | null;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown, field: string): string {
  if (typeof value !== "string") throw new Error(`Invalid string: ${field}`);
  return value;
}

function asBool(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") throw new Error(`Invalid boolean: ${field}`);
  return value;
}

function asNonNegInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid integer: ${field}`);
  }
  return value;
}

export function parseLegacyApiKeyPolicyReport(
  value: unknown,
  expectedProjectRef?: string,
): LegacyApiKeyPolicyReport {
  if (!isRecord(value) || !isRecord(value.checks) || !Array.isArray(value.blockers)) {
    throw new Error("Invalid legacy API key policy payload");
  }
  const projectRef = asString(value.project_ref, "project_ref");
  if (expectedProjectRef && projectRef !== expectedProjectRef) {
    throw new Error("Mismatched project_ref in legacy API key policy response");
  }
  const rawBySurface = value.checks.observed_by_surface;
  if (!isRecord(rawBySurface)) {
    throw new Error("Invalid observed_by_surface map");
  }
  const observedBySurface: Record<string, number> = {};
  for (const [surface, count] of Object.entries(rawBySurface)) {
    observedBySurface[surface] = asNonNegInt(count, `observed_by_surface.${surface}`);
  }

  return {
    project_ref: projectRef,
    legacy_api_keys_enabled: asBool(value.legacy_api_keys_enabled, "legacy_api_keys_enabled"),
    ready_to_retire: asBool(value.ready_to_retire, "ready_to_retire"),
    checks: {
      es256_jwt_keys_active: asBool(value.checks.es256_jwt_keys_active, "es256_jwt_keys_active"),
      auth_runtime_mode: asString(value.checks.auth_runtime_mode, "auth_runtime_mode"),
      authority_project_ref: asString(value.checks.authority_project_ref, "authority_project_ref"),
      publishable_key_configured: asBool(value.checks.publishable_key_configured, "publishable_key_configured"),
      secret_key_configured: asBool(value.checks.secret_key_configured, "secret_key_configured"),
      zero_observed_legacy_traffic: asBool(value.checks.zero_observed_legacy_traffic, "zero_observed_legacy_traffic"),
      observed_legacy_uses_total: asNonNegInt(value.checks.observed_legacy_uses_total, "observed_legacy_uses_total"),
      observed_by_surface: observedBySurface,
    },
    blockers: value.blockers.map((blocker) => {
      if (!isRecord(blocker)) throw new Error("Invalid policy blocker");
      return {
        code: asString(blocker.code, "blocker.code"),
        hard: asBool(blocker.hard, "blocker.hard"),
        message: asString(blocker.message, "blocker.message"),
      };
    }),
  };
}

export async function loadProjectLegacyApiKeyPolicy(
  projectRef: string,
  request: RequestFn,
  signal?: AbortSignal,
): Promise<LegacyApiKeyPolicyReport> {
  const ref = projectRef.trim();
  if (!ref) throw new Error("Project reference is required");
  return requestValidatedJson(
    `/v1/projects/${encodeURIComponent(ref)}/api-keys/legacy-policy`,
    request,
    (payload) => parseLegacyApiKeyPolicyReport(payload, ref),
    signal ? { signal } : {},
    { statuses: [200] },
  );
}

export async function updateProjectLegacyApiKeyPolicy(
  projectRef: string,
  input: { legacy_api_keys_enabled: boolean; force?: boolean },
  request: RequestFn,
): Promise<LegacyApiKeyPolicyMutationOutcome> {
  const ref = projectRef.trim();
  if (!ref) throw new Error("Project reference is required");
  return requestValidatedJson(
    `/v1/projects/${encodeURIComponent(ref)}/api-keys/legacy-policy`,
    request,
    (payload, status) => {
      if (status === 200) {
        return {
          kind: "updated",
          policy: parseLegacyApiKeyPolicyReport(payload, ref),
        };
      }
      if (!isRecord(payload)) throw new Error("Invalid legacy policy conflict response");
      const policy =
        payload.policy !== undefined && payload.policy !== null
          ? parseLegacyApiKeyPolicyReport(payload.policy, ref)
          : null;
      return {
        kind: "blocked",
        code: typeof payload.code === "string" ? payload.code : "LEGACY_API_KEY_RETIREMENT_BLOCKED",
        message:
          typeof payload.message === "string"
            ? payload.message
            : "Legacy API key retirement blocked by prerequisites",
        policy,
      };
    },
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        legacy_api_keys_enabled: input.legacy_api_keys_enabled,
        ...(input.force !== undefined ? { force: input.force } : {}),
      }),
    },
    { statuses: [200, 409] },
  );
}
