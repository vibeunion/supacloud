import { createRemoteJWKSet, jwtVerify, errors, type JWTVerifyGetKey } from "jose";
import {
  ApplicationError,
  isPublicApplicationError,
  resolveRequestCorrelationIds,
  type SupaCloudRequestContext,
  type TrustedRequestIdentity,
} from "./runtime-core.js";

export interface SupAuthIdentity extends TrustedRequestIdentity {
  authenticated: true;
  subject: string;
  issuer: string;
  clientId: string;
  /** Verified session identifier (`sid` JWT claim) when present on the token. */
  sessionId?: string;
}

export interface SupAuthAccess {
  projectId: string;
  tenantId: string;
  permissions: readonly string[];
}

export interface SupAuthRequestContext<TAccess extends SupAuthAccess = SupAuthAccess> extends SupaCloudRequestContext {
  identity: SupAuthIdentity;
  access: Readonly<TAccess>;
}

export interface SupAuthContextOptions<TAccess extends SupAuthAccess = SupAuthAccess> {
  issuer: string;
  audience: string;
  /** SupAuth OAuth application binding, independent of audience/project membership. */
  clientId: string;
  projectId: string;
  /** Explicit trusted JWKS endpoint; never read from a token's jku/x5u header. */
  jwksUrl: string;
  /** Defaults to ES256 and RS256; symmetric algorithms are not supported. */
  algorithms?: readonly ("ES256" | "RS256")[];
  /** Trusted host override for pinned/local keys and deterministic tests. */
  keyResolver?: JWTVerifyGetKey;
  /**
   * Read current application-local access, not user-supplied tenant headers.
   * Receives the verified `claims` payload as the 3rd argument so session/claim
   * lookups never need to re-decode `identity.accessToken`, and preserves any
   * additional application principal properties returned on `TAccess`.
   */
  resolveAccess(
    identity: Readonly<SupAuthIdentity>,
    request: Request,
    claims: Readonly<Record<string, unknown>>,
  ): Promise<TAccess | null>;
}

class VerifiedSupAuthIdentity implements SupAuthIdentity {
  readonly authenticated = true as const;
  readonly subject: string;
  readonly issuer: string;
  readonly clientId: string;
  readonly sessionId?: string;
  readonly #accessToken: string;

  constructor(
    subject: string,
    issuer: string,
    clientId: string,
    accessToken: string,
    sessionId: string | undefined,
  ) {
    this.subject = subject;
    this.issuer = issuer;
    this.clientId = clientId;
    this.#accessToken = accessToken;
    if (sessionId !== undefined) {
      this.sessionId = sessionId;
    }
    Object.freeze(this);
  }

  get accessToken(): string {
    return this.#accessToken;
  }
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function extractStrictBearerToken(authorization: string | null): string | undefined {
  if (authorization === null) return undefined;
  const len = authorization.length;
  // "Bearer " (7 chars) + 1..16_384 non-whitespace token chars
  if (len <= 7 || len > 16_391) return undefined;
  if (
    (authorization.charCodeAt(0) | 32) !== 98 // 'b'
    || (authorization.charCodeAt(1) | 32) !== 101 // 'e'
    || (authorization.charCodeAt(2) | 32) !== 97 // 'a'
    || (authorization.charCodeAt(3) | 32) !== 114 // 'r'
    || (authorization.charCodeAt(4) | 32) !== 101 // 'e'
    || (authorization.charCodeAt(5) | 32) !== 114 // 'r'
    || authorization.charCodeAt(6) !== 32 // ' '
  ) {
    return undefined;
  }
  let hasNonAscii = false;
  for (let i = 7; i < len; i += 1) {
    const code = authorization.charCodeAt(i);
    if (code <= 32) return undefined;
    if (code >= 0x80) hasNonAscii = true;
  }
  const token = authorization.slice(7);
  if (hasNonAscii && /\s/u.test(token)) return undefined;
  return token;
}

function freezeDeduplicatedPermissions(permissions: readonly string[]): readonly string[] {
  const count = permissions.length;
  if (count === 0) return Object.freeze([]);
  if (count === 1) return Object.freeze([permissions[0]!]);
  let hasDuplicate = false;
  outer: for (let i = 1; i < count; i += 1) {
    const current = permissions[i];
    for (let j = 0; j < i; j += 1) {
      if (permissions[j] === current) {
        hasDuplicate = true;
        break outer;
      }
    }
  }
  return Object.freeze(hasDuplicate ? [...new Set(permissions)] : permissions.slice());
}

function httpsUrl(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.hash) {
    throw new TypeError("Identity endpoints must be HTTPS URLs without credentials or fragments");
  }
  return url;
}

/**
 * External user-center verification only. SupAuth/GoTrue still owns login,
 * passwords, sessions and token issuance; applications own access decisions.
 */
export function createSupAuthRequestContext<TAccess extends SupAuthAccess = SupAuthAccess>(
  options: SupAuthContextOptions<TAccess>,
): (request: Request) => Promise<SupAuthRequestContext<TAccess>> {
  httpsUrl(options.issuer);
  const jwksUrl = httpsUrl(options.jwksUrl);
  if (!options.audience.trim() || !options.projectId.trim() || !options.clientId?.trim()) {
    throw new TypeError("SupAuth audience, clientId and projectId are required");
  }
  const algorithms = [...(options.algorithms ?? ["ES256", "RS256"])];
  if (!algorithms.length || algorithms.some((value) => value !== "ES256" && value !== "RS256")) {
    throw new TypeError("SupAuth requires ES256 or RS256");
  }
  const { issuer, audience, clientId, projectId, resolveAccess } = options;
  const keyResolver = options.keyResolver ?? createRemoteJWKSet(jwksUrl, { timeoutDuration: 5_000 });
  const verifyOptions = {
    issuer,
    audience,
    algorithms,
    requiredClaims: ["sub", "exp", "iat"],
  };

  return async (request: Request): Promise<SupAuthRequestContext<TAccess>> => {
    const token = extractStrictBearerToken(request.headers.get("authorization"));
    if (!token) throw unauthenticated();
    let subject: string;
    let sessionId: string | undefined;
    let verifiedPayload: Readonly<Record<string, unknown>>;
    try {
      const { payload } = await jwtVerify(token, keyResolver, verifyOptions);
      const rawSub = payload.sub;
      if (
        typeof rawSub !== "string"
        || rawSub.length === 0
        || rawSub.length > 1_024
        || !rawSub.trim()
        || hasControlChar(rawSub)
      ) {
        throw unauthenticated();
      }
      const clientClaim = payload["client_id"];
      const azpClaim = payload["azp"];
      const application = clientClaim ?? azpClaim;
      if (
        application !== clientId
        || payload["role"] !== "authenticated"
        || (clientClaim !== undefined && clientClaim !== clientId)
        || (azpClaim !== undefined && azpClaim !== clientId)
      ) {
        throw unauthenticated();
      }
      const rawSid = payload["sid"];
      if (
        typeof rawSid === "string"
        && rawSid.length > 0
        && rawSid.length <= 1_024
        && rawSid.trim().length > 0
        && !hasControlChar(rawSid)
      ) {
        sessionId = rawSid;
      }
      subject = rawSub;
      verifiedPayload = payload;
    } catch (error) {
      if (
        error instanceof ApplicationError
        || error instanceof errors.JWTClaimValidationFailed
        || error instanceof errors.JWTExpired
        || error instanceof errors.JWTInvalid
        || error instanceof errors.JWSInvalid
        || error instanceof errors.JWSSignatureVerificationFailed
        || error instanceof errors.JOSEAlgNotAllowed
        || error instanceof errors.JOSENotSupported
        || error instanceof errors.JWKSNoMatchingKey
      ) {
        throw unauthenticated();
      }
      throw new ApplicationError("Identity verification service unavailable", {
        status: 503,
        code: "AUTHENTICATION_UNAVAILABLE",
      });
    }

    const identity: SupAuthIdentity = new VerifiedSupAuthIdentity(
      subject,
      issuer,
      clientId,
      token,
      sessionId,
    );

    let access: TAccess | null;
    try {
      access = await resolveAccess(identity, request, verifiedPayload);
    } catch (error) {
      if (isPublicApplicationError(error)) throw error;
      throw new ApplicationError("Application access service unavailable", {
        status: 503,
        code: "APPLICATION_ACCESS_UNAVAILABLE",
      });
    }
    if (
      !access
      || access.projectId !== projectId
      || typeof access.tenantId !== "string"
      || !access.tenantId.trim()
      || !Array.isArray(access.permissions)
      || access.permissions.some((permission) => typeof permission !== "string" || !permission.trim())
    ) {
      throw new ApplicationError("Application access denied", { status: 403, code: "APPLICATION_ACCESS_DENIED" });
    }

    const { requestId, idempotencyKey } = resolveRequestCorrelationIds(request);
    const frozenAccess = Object.freeze({
      ...access,
      projectId,
      tenantId: access.tenantId,
      permissions: freezeDeduplicatedPermissions(access.permissions),
    }) as Readonly<TAccess>;

    return idempotencyKey === undefined
      ? { requestId, request, identity, access: frozenAccess }
      : { requestId, request, identity, idempotencyKey, access: frozenAccess };
  };
}

function unauthenticated(): ApplicationError {
  return new ApplicationError("Authenticated user context is required", {
    status: 401,
    code: "AUTHENTICATION_REQUIRED",
  });
}
