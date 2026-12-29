import { createHash, timingSafeEqual } from "node:crypto";
import {
  createLocalJWKSet,
  decodeJwt,
  decodeProtectedHeader,
  importJWK,
  jwtVerify,
  type JWK,
  type JWTPayload,
} from "jose";
import { allowsLegacyApiKeys } from "./tenant-env";

export function constantTimeTokenEquals(actual: string, expected: string | undefined): boolean {
  if (!actual || !expected) return false;
  const actualHash = createHash("sha256").update(actual, "utf8").digest();
  const expectedHash = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(actualHash, expectedHash);
}

export const VERIFIED_JWT_SUB_HEADER = "x-supacloud-jwt-sub";

export type EdgeRuntimeJwtVerificationResult =
  | { verified: false; source: "none" }
  | {
    verified: true;
    source: "anon_key" | "service_role_key";
  }
  | {
    verified: true;
    source: "jwt";
    payload: JWTPayload;
  };

export type EdgeRuntimeAuthRuntimeMode = "local" | "owner" | "shared" | "unknown";

export type EdgeRuntimeProjectSecrets = {
  anonKey?: string;
  serviceRoleKey?: string;
  publishableKey?: string;
  secretKey?: string;
  legacyApiKeysEnabled?: boolean;
  jwtSecret?: string;
  jwtJwks?: { keys: JWK[] } | null;
  thirdParty?: EdgeRuntimeThirdPartyJwtPolicy | null;
  authRuntimeMode?: EdgeRuntimeAuthRuntimeMode;
  authIssuer?: string;
  serviceVerifier?: string;
  projectRef?: string;
};

export type EdgeRuntimeThirdPartyJwtPolicy = {
  issuer: string;
  audience: string[];
  clientId: string;
  jwtJwks: { keys: JWK[] };
};

export function normalizeEdgeRuntimeAuthRuntimeMode(
  value: unknown,
): EdgeRuntimeAuthRuntimeMode {
  if (value === "local" || value === "owner" || value === "shared") {
    return value;
  }
  return "unknown";
}

export function normalizeJwtJwks(value: unknown): { keys: JWK[] } | null {
  let parsed = value;
  if (typeof value === "string" && value.trim().startsWith("{")) {
    try {
      parsed = JSON.parse(value);
    } catch {
      return null;
    }
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }

  const keys = (parsed as { keys?: unknown }).keys;
  if (!Array.isArray(keys) || keys.length === 0) {
    return null;
  }

  return { keys: keys as JWK[] };
}

export function normalizeThirdPartyJwtPolicy(value: unknown): EdgeRuntimeThirdPartyJwtPolicy | null {
  let parsed = value;
  if (typeof value === "string" && value.trim().startsWith("{")) {
    try {
      parsed = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (record.enabled !== undefined && record.enabled !== true) return null;
  const issuer = typeof record.issuer === "string" ? record.issuer.replace(/\/+$/, "") : "";
  const rawClientId = record.clientId ?? record.client_id;
  const clientId = typeof rawClientId === "string" ? rawClientId : "";
  const audience = Array.isArray(record.audience)
    ? record.audience.filter((item): item is string => typeof item === "string" && item.length > 0)
    : (typeof record.audience === "string" && record.audience.length > 0 ? [record.audience] : []);
  const jwtJwks = normalizeJwtJwks(record.jwtJwks ?? record.jwt_jwks);
  if (!issuer || !clientId || audience.length === 0 || !jwtJwks) return null;
  return { issuer, clientId, audience, jwtJwks };
}

export function readEdgeRuntimeProjectSecrets(
  env: Record<string, string>,
  legacyApiKeysEnabled = allowsLegacyApiKeys(env),
): EdgeRuntimeProjectSecrets | null {
  const authRuntimeMode = normalizeEdgeRuntimeAuthRuntimeMode(
    env.SUPACLOUD_AUTH_RUNTIME_MODE,
  );
  if (authRuntimeMode === "unknown") return null;
  const jwtJwks = normalizeJwtJwks(env.JWT_JWKS);
  if (!env.SUPABASE_ANON_KEY && !env.SUPABASE_SERVICE_ROLE_KEY &&
      !env.SUPABASE_PUBLISHABLE_KEY && !env.SUPABASE_SECRET_KEY && !env.JWT_SECRET && !jwtJwks) {
    return null;
  }
  return {
    anonKey: env.SUPABASE_ANON_KEY || "",
    serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY || "",
    publishableKey: env.SUPABASE_PUBLISHABLE_KEY || "",
    secretKey: env.SUPABASE_SECRET_KEY || "",
    legacyApiKeysEnabled,
    jwtSecret: env.JWT_SECRET || "",
    jwtJwks,
    thirdParty: normalizeThirdPartyJwtPolicy(env.SUPACLOUD_THIRD_PARTY_JWT_POLICY),
    authRuntimeMode,
    authIssuer: env.SUPACLOUD_AUTH_ISSUER || "",
    serviceVerifier: env.SUPACLOUD_SERVICE_JWT_VERIFIER || "",
    projectRef: env.SUPACLOUD_PROJECT_REF || "",
  };
}

function decodeCompactJwsMetadata(
  token: string,
): { header: Record<string, unknown>; payload: Record<string, unknown> } | null {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) return null;
  try {
    const header = decodeProtectedHeader(token);
    const payload = decodeJwt(token);
    if (!isRecord(header) || !isRecord(payload)) return null;
    return { header, payload };
  } catch {
    return null;
  }
}

function isThirdPartyCandidate(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  policy: EdgeRuntimeThirdPartyJwtPolicy,
): boolean {
  const kid = typeof header.kid === "string" ? header.kid : "";
  const alg = typeof header.alg === "string" ? header.alg : "";
  return policy.jwtJwks.keys.some((key) => key.kid === kid && key.alg === alg)
    || payload.iss === policy.issuer
    || payload.client_id === policy.clientId;
}

function isExternalKey(key: JWK, policy: EdgeRuntimeThirdPartyJwtPolicy | null): boolean {
  return Boolean(policy?.jwtJwks.keys.some((external) =>
    external.kid === key.kid && external.alg === key.alg));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function verifyProjectServiceJwt(
  token: string,
  header: Record<string, unknown>,
  secrets: EdgeRuntimeProjectSecrets,
): Promise<JWTPayload | null> {
  try {
    if (!secrets.projectRef || !secrets.serviceVerifier || header.alg !== "ES256" ||
      typeof header.kid !== "string" || !header.kid) return null;
    const verifier: unknown = JSON.parse(secrets.serviceVerifier);
    if (!isRecord(verifier) || verifier.schema !== "supacloud.service-jwt-verifier.v1" ||
      verifier.project_ref !== secrets.projectRef || verifier.algorithm !== "ES256" ||
      typeof verifier.issuer !== "string" || !verifier.issuer ||
      !isRecord(verifier.jwks) || !Array.isArray(verifier.jwks.keys) ||
      verifier.jwks.keys.length !== 1) return null;
    const candidate: unknown = verifier.jwks.keys[0];
    if (!isRecord(candidate) || candidate.kty !== "EC" || candidate.crv !== "P-256" ||
      candidate.alg !== "ES256" || candidate.kid !== header.kid || candidate.use !== "sig" ||
      typeof candidate.x !== "string" || !candidate.x ||
      typeof candidate.y !== "string" || !candidate.y || "d" in candidate || "k" in candidate) return null;
    if ("key_ops" in candidate && (!Array.isArray(candidate.key_ops) ||
      candidate.key_ops.length !== 1 || candidate.key_ops[0] !== "verify")) return null;
    const key = await importJWK({
      kty: "EC", crv: "P-256", alg: "ES256", kid: header.kid,
      x: candidate.x, y: candidate.y,
    }, "ES256");
    const { payload } = await jwtVerify(token, key, {
      algorithms: ["ES256"], issuer: verifier.issuer,
      requiredClaims: ["exp", "iat", "iss", "role", "ref"],
      maxTokenAge: 300, clockTolerance: 0,
    });
    if (payload.role !== "service_role" || payload.ref !== secrets.projectRef ||
      typeof payload.exp !== "number" || !Number.isInteger(payload.exp) ||
      typeof payload.iat !== "number" || !Number.isInteger(payload.iat) ||
      (payload.nbf !== undefined && !Number.isInteger(payload.nbf)) ||
      payload.exp <= payload.iat || payload.exp - payload.iat > 300) return null;
    return payload;
  } catch {
    return null;
  }
}

export type EdgeLegacyApiKeyUsageEntry = {
  projectRef: string;
  role: "anon" | "service_role";
  surface: "edge_runtime";
  count: number;
};

const edgeLegacyApiKeyUses = new Map<string, EdgeLegacyApiKeyUsageEntry>();

function escapePrometheusLabelValue(raw: string): string {
  return raw
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n");
}

function recordEdgeLegacyApiKeyUse(projectRef: string, role: "anon" | "service_role"): void {
  const safeRef = projectRef.trim() || "default";
  const key = `${safeRef}\u0000${role}`;
  const existing = edgeLegacyApiKeyUses.get(key);
  if (existing) {
    existing.count += 1;
    return;
  }
  edgeLegacyApiKeyUses.set(key, {
    projectRef: safeRef,
    role,
    surface: "edge_runtime",
    count: 1,
  });
}

export function snapshotEdgeLegacyApiKeyUses(): EdgeLegacyApiKeyUsageEntry[] {
  return Array.from(edgeLegacyApiKeyUses.values()).map((entry) => ({ ...entry }));
}

export function resetEdgeLegacyApiKeyUsesForTest(): void {
  edgeLegacyApiKeyUses.clear();
}

export function renderEdgeLegacyApiKeyUsesPrometheus(): string {
  if (edgeLegacyApiKeyUses.size === 0) return "";
  const lines = [
    "# HELP supacloud_legacy_api_key_uses_total Authenticated requests still using legacy HS256 anon or service_role project API keys.",
    "# TYPE supacloud_legacy_api_key_uses_total counter",
  ];
  const sorted = Array.from(edgeLegacyApiKeyUses.values()).sort((a, b) =>
    a.projectRef.localeCompare(b.projectRef) || a.role.localeCompare(b.role),
  );
  for (const entry of sorted) {
    const pref = escapePrometheusLabelValue(entry.projectRef);
    lines.push(
      `supacloud_legacy_api_key_uses_total{project_ref="${pref}",role="${entry.role}",surface="edge_runtime"} ${entry.count}`,
    );
  }
  return lines.join("\n");
}

function projectKeySource(
  secrets: EdgeRuntimeProjectSecrets,
  token: string,
): "anon_key" | "service_role_key" | null {
  if (token.startsWith("sb_publishable_") && constantTimeTokenEquals(token, secrets.publishableKey)) {
    return "anon_key";
  }
  if (token.startsWith("sb_secret_") && constantTimeTokenEquals(token, secrets.secretKey)) {
    return "service_role_key";
  }
  if (secrets.legacyApiKeysEnabled === false || !token) return null;
  const role = constantTimeTokenEquals(token, secrets.anonKey)
    ? "anon"
    : constantTimeTokenEquals(token, secrets.serviceRoleKey)
    ? "service_role"
    : null;
  if (!role) return null;
  // Only inspect claims after exact project-key equality. Non-JWT local
  // development keys have no embedded lifetime.
  if (token.includes(".")) {
    const decoded = decodeCompactJwsMetadata(token);
    if (!decoded || decoded.header.alg !== "HS256") return null;
    const claims = decoded.payload;
    if (claims.role !== role || claims.sub != null ||
        (claims.ref !== undefined && claims.ref !== secrets.projectRef) ||
        typeof claims.exp !== "number" || !Number.isSafeInteger(claims.exp) ||
        claims.exp <= Date.now() / 1000) return null;
  }
  recordEdgeLegacyApiKeyUse(secrets.projectRef ?? "default", role);
  return role === "anon" ? "anon_key" : "service_role_key";
}

export async function verifyEdgeRuntimeJwtContext(
  secrets: EdgeRuntimeProjectSecrets,
  authHeader: string | null | undefined,
  apikeyHeader?: string | null,
): Promise<EdgeRuntimeJwtVerificationResult> {
  const authRuntimeMode = secrets.authRuntimeMode ?? "unknown";

  const token = authHeader ? authHeader.replace(/^Bearer\s+/i, "").trim() : apikeyHeader || "";
  const source = projectKeySource(secrets, token);
  if (source) return { verified: true, source };
  if (!authHeader || !token) return { verified: false, source: "none" };

  if (authRuntimeMode === "unknown") {
    return { verified: false, source: "none" };
  }

  const decoded = decodeCompactJwsMetadata(token);
  if (!decoded || typeof decoded.header.alg !== "string") {
    return { verified: false, source: "none" };
  }
  const { header, payload } = decoded;
  if (header.alg === "HS256" && (payload.role === "anon" || payload.role === "service_role")) {
    return { verified: false, source: "none" };
  }

  if (secrets.serviceVerifier && payload.role === "service_role") {
    const verified = await verifyProjectServiceJwt(token, header, secrets);
    return verified
      ? { verified: true, source: "jwt", payload: verified }
      : { verified: false, source: "none" };
  }

  if (
    authRuntimeMode !== "shared"
    && secrets.thirdParty
    && isThirdPartyCandidate(header, payload, secrets.thirdParty)
  ) {
    try {
      const verified = await jwtVerify(token, createLocalJWKSet(secrets.thirdParty.jwtJwks), {
        algorithms: ["ES256", "RS256"],
        issuer: secrets.thirdParty.issuer,
        audience: secrets.thirdParty.audience,
      });
      if (
        verified.payload.client_id === secrets.thirdParty.clientId &&
        verified.payload.role === "authenticated"
      ) {
        return { verified: true, source: "jwt", payload: verified.payload };
      }
      return { verified: false, source: "none" };
    } catch {
      return { verified: false, source: "none" };
    }
  }

  if (secrets.jwtJwks) {
    try {
      const localKeys = secrets.jwtJwks.keys.filter((key) => !isExternalKey(key, secrets.thirdParty ?? null));
      if (localKeys.length > 0) {
        const sharedIssuer = authRuntimeMode === "shared"
          ? secrets.authIssuer?.trim()
          : undefined;
        if (authRuntimeMode === "shared" && !sharedIssuer) {
          return { verified: false, source: "none" };
        }
        const verified = await jwtVerify(token, createLocalJWKSet({ keys: localKeys }), {
          algorithms: ["ES256", "RS256"],
          ...(sharedIssuer ? { issuer: sharedIssuer } : {}),
        });
        if (authRuntimeMode === "shared" && verified.payload.role !== "authenticated") {
          return { verified: false, source: "none" };
        }
        return { verified: true, source: "jwt", payload: verified.payload };
      }
    } catch {
      // Local/owner modes may fall through to legacy HS256 for old tokens.
    }
  }

  if (authRuntimeMode === "shared") {
    return { verified: false, source: "none" };
  }
  if (!secrets.jwtSecret) return { verified: false, source: "none" };
  if (header.alg !== "HS256" || (header.kid !== undefined && header.kid !== "legacy-hs256")) {
    return { verified: false, source: "none" };
  }
  try {
    const verified = await jwtVerify(token, new TextEncoder().encode(secrets.jwtSecret), {
      algorithms: ["HS256"],
    });
    return { verified: true, source: "jwt", payload: verified.payload };
  } catch {
    return { verified: false, source: "none" };
  }
}

export async function verifyEdgeRuntimeJwt(
  secrets: EdgeRuntimeProjectSecrets,
  authHeader: string | null | undefined,
  apikeyHeader?: string | null,
): Promise<boolean> {
  return (await verifyEdgeRuntimeJwtContext(
    secrets,
    authHeader,
    apikeyHeader,
  )).verified;
}

const UNSAFE_VERIFIED_JWT_SUBJECT =
  /[\u0000-\u001F\u007F-\u009F\u0100-\u{10FFFF}]/u;

function verifiedJwtSubjectHeaderValue(
  subject: unknown,
): string | null {
  if (typeof subject !== "string" || subject.length === 0) return null;
  if (subject.trim() !== subject) return null;
  if (UNSAFE_VERIFIED_JWT_SUBJECT.test(subject)) return null;
  return subject;
}

/**
 * Incoming values are always removed. A verified subject is forwarded only when
 * HTTP header encoding can preserve the exact signed value.
 */
export function withVerifiedJwtContext(
  request: Request,
  subject?: string,
): Request {
  const trustedRequest = request.clone();
  const headers = trustedRequest.headers;
  headers.delete(VERIFIED_JWT_SUB_HEADER);

  const headerValue = verifiedJwtSubjectHeaderValue(subject);
  if (headerValue !== null) {
    headers.set(VERIFIED_JWT_SUB_HEADER, headerValue);
  }

  return trustedRequest;
}
