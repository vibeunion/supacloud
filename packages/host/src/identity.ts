import {
  createRemoteJWKSet,
  jwtVerify,
  errors,
  type JWTVerifyGetKey,
  type JWTVerifyOptions,
} from "jose";
import {
  ApplicationError,
  resolveLazyIdempotencyKey,
  resolveLazyRequestId,
  type SupaCloudRequestContext,
  type TrustedRequestIdentity,
} from "./runtime-core.js";

export interface SupAuthIdentity extends TrustedRequestIdentity {
  authenticated: true;
  subject: string;
  issuer: string;
  clientId: string;
  /** FerrisKey realm extracted from `/realms/{realm}` issuer when present. */
  realm?: string;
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

const EMPTY_FROZEN_PERMISSIONS: readonly string[] = Object.freeze([]);

function extractFerrisKeyRealmFromIssuer(issuerUrl: string): string | undefined {
  const marker = "/realms/";
  const idx = issuerUrl.indexOf(marker);
  if (idx === -1) return undefined;
  const tail = issuerUrl.slice(idx + marker.length).split("/")[0]?.trim();
  return tail ? decodeURIComponent(tail) : undefined;
}

function isAllowedEndUserOidcRoleClaims(payload: Readonly<Record<string, unknown>>): boolean {
  const explicitRole = payload["role"];
  if (explicitRole !== undefined) {
    return explicitRole === "authenticated";
  }
  const forbidden = new Set(["anon", "service_role", "supabase_admin"]);
  const topRoles = payload["roles"];
  if (Array.isArray(topRoles)) {
    for (const item of topRoles) {
      if (typeof item === "string" && forbidden.has(item)) return false;
    }
  }
  const realmAccess = payload["realm_access"];
  if (realmAccess && typeof realmAccess === "object" && !Array.isArray(realmAccess)) {
    const raRoles = (realmAccess as Record<string, unknown>)["roles"];
    if (Array.isArray(raRoles)) {
      for (const item of raRoles) {
        if (typeof item === "string" && forbidden.has(item)) return false;
      }
    }
  }
  return true;
}

class VerifiedSupAuthIdentity implements SupAuthIdentity {
  readonly authenticated = true as const;
  readonly subject: string;
  readonly issuer: string;
  readonly clientId: string;
  readonly realm?: string;
  readonly sessionId?: string;
  readonly #accessToken: string;

  constructor(
    subject: string,
    issuer: string,
    clientId: string,
    accessToken: string,
    sessionId: string | undefined,
    realm: string | undefined,
  ) {
    this.subject = subject;
    this.issuer = issuer;
    this.clientId = clientId;
    this.#accessToken = accessToken;
    if (realm !== undefined) {
      this.realm = realm;
    }
    if (sessionId !== undefined) {
      this.sessionId = sessionId;
    }
    Object.freeze(this);
  }

  get accessToken(): string {
    return this.#accessToken;
  }
}

class LazySupAuthRequestContext<TAccess extends SupAuthAccess> implements SupAuthRequestContext<TAccess> {
  readonly request: Request;
  readonly identity: SupAuthIdentity;
  readonly access: Readonly<TAccess>;
  #requestId: string | undefined;
  #idempotencyKeyResolved = false;
  #idempotencyKey: string | undefined;

  constructor(request: Request, identity: SupAuthIdentity, access: Readonly<TAccess>) {
    this.request = request;
    this.identity = identity;
    this.access = access;
  }

  get requestId(): string {
    let resolved = this.#requestId;
    if (resolved === undefined) {
      resolved = resolveLazyRequestId(this.request);
      this.#requestId = resolved;
    }
    return resolved;
  }

  get idempotencyKey(): string | undefined {
    if (!this.#idempotencyKeyResolved) {
      this.#idempotencyKey = resolveLazyIdempotencyKey(this.request);
      this.#idempotencyKeyResolved = true;
    }
    return this.#idempotencyKey;
  }
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function hasNonWhitespace(value: string): boolean {
  const len = value.length;
  if (len === 0) return false;
  let sawNonAscii = false;
  for (let i = 0; i < len; i += 1) {
    const code = value.charCodeAt(i);
    if (code > 32 && code < 0x7f) return true;
    if (code >= 0x80) sawNonAscii = true;
  }
  return sawNonAscii ? value.trim().length > 0 : false;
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

function isWebCryptoKey(candidate: unknown): candidate is CryptoKey {
  return typeof CryptoKey === "function" && candidate instanceof CryptoKey;
}

function validateAndFreezePermissions(permissions: unknown): readonly string[] | undefined {
  if (!Array.isArray(permissions)) return undefined;
  const count = permissions.length;
  if (count === 0) return EMPTY_FROZEN_PERMISSIONS;
  const first: unknown = permissions[0];
  if (typeof first !== "string" || !hasNonWhitespace(first)) return undefined;
  if (count === 1) {
    return Object.isFrozen(permissions) ? (permissions as readonly string[]) : Object.freeze([first]);
  }
  let hasDuplicate = false;
  for (let i = 1; i < count; i += 1) {
    const current: unknown = permissions[i];
    if (typeof current !== "string" || !hasNonWhitespace(current)) return undefined;
    if (!hasDuplicate) {
      for (let j = 0; j < i; j += 1) {
        if (permissions[j] === current) {
          hasDuplicate = true;
          break;
        }
      }
    }
  }
  if (hasDuplicate) {
    return Object.freeze([...new Set(permissions as readonly string[])]);
  }
  return Object.isFrozen(permissions)
    ? (permissions as readonly string[])
    : Object.freeze((permissions as readonly string[]).slice());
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

  const wrappedKeyResolver: JWTVerifyGetKey = async (protectedHeader, jwsInput) => {
    if ("b64" in protectedHeader && protectedHeader.b64 === false) {
      throw unauthenticated();
    }
    const resolvedKey = await keyResolver(protectedHeader, jwsInput);
    if (resolvedKey instanceof Uint8Array) {
      throw new TypeError("Verification key must be an asymmetric public key");
    }
    if (isWebCryptoKey(resolvedKey)) {
      if (resolvedKey.type !== "public" || !resolvedKey.usages.includes("verify")) {
        throw new TypeError("Verification CryptoKey must be a public key with verify usage");
      }
      const keyAlg = resolvedKey.algorithm;
      if (protectedHeader.alg === "ES256") {
        if (keyAlg.name !== "ECDSA" || (keyAlg as EcKeyAlgorithm).namedCurve !== "P-256") {
          throw new TypeError("ES256 requires an ECDSA P-256 CryptoKey");
        }
      } else if (protectedHeader.alg === "RS256") {
        const rsaAlg = keyAlg as RsaHashedKeyAlgorithm;
        if (
          rsaAlg.name !== "RSASSA-PKCS1-v1_5"
          || rsaAlg.hash?.name !== "SHA-256"
          || typeof rsaAlg.modulusLength !== "number"
          || rsaAlg.modulusLength < 2048
        ) {
          throw new TypeError("RS256 requires an RSASSA-PKCS1-v1_5 SHA-256 CryptoKey (>= 2048 bits)");
        }
      }
    }
    return resolvedKey;
  };

  const verifyOptions: JWTVerifyOptions = {
    issuer,
    audience,
    algorithms,
    clockTolerance: 0,
    requiredClaims: ["sub", "exp", "iat", "iss", "aud"],
  };

  return async (request: Request): Promise<SupAuthRequestContext<TAccess>> => {
    const token = extractStrictBearerToken(request.headers.get("authorization"));
    if (!token) throw unauthenticated();
    let subject: string;
    let sessionId: string | undefined;
    let verifiedPayload: Readonly<Record<string, unknown>>;
    try {
      const { payload, protectedHeader } = await jwtVerify(token, wrappedKeyResolver, verifyOptions);
      if ("b64" in protectedHeader && protectedHeader.b64 === false) {
        throw unauthenticated();
      }
      const iatClaim = payload["iat"];
      if (typeof iatClaim !== "number" || !Number.isFinite(iatClaim)) {
        throw unauthenticated();
      }
      const rawSub = payload["sub"];
      if (
        typeof rawSub !== "string"
        || rawSub.length > 1_024
        || !hasNonWhitespace(rawSub)
        || hasControlChar(rawSub)
      ) {
        throw unauthenticated();
      }
      const clientClaim = payload["client_id"];
      const azpClaim = payload["azp"];
      const application = clientClaim ?? azpClaim;
      if (
        application !== clientId
        || !isAllowedEndUserOidcRoleClaims(payload)
        || (clientClaim !== undefined && clientClaim !== clientId)
        || (azpClaim !== undefined && azpClaim !== clientId)
      ) {
        throw unauthenticated();
      }
      const rawSid = payload["sid"];
      if (
        typeof rawSid === "string"
        && rawSid.length <= 1_024
        && hasNonWhitespace(rawSid)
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

    const resolvedRealm = extractFerrisKeyRealmFromIssuer(issuer);
    const identity: SupAuthIdentity = new VerifiedSupAuthIdentity(
      subject,
      issuer,
      clientId,
      token,
      sessionId,
      resolvedRealm,
    );

    let access: TAccess | null;
    try {
      access = await resolveAccess(identity, request, verifiedPayload);
    } catch {
      throw new ApplicationError("Application access service unavailable", {
        status: 503,
        code: "APPLICATION_ACCESS_UNAVAILABLE",
      });
    }
    if (
      !access
      || access.projectId !== projectId
      || typeof access.tenantId !== "string"
      || !hasNonWhitespace(access.tenantId)
    ) {
      throw new ApplicationError("Application access denied", { status: 403, code: "APPLICATION_ACCESS_DENIED" });
    }
    const frozenPermissions = validateAndFreezePermissions(access.permissions);
    if (frozenPermissions === undefined) {
      throw new ApplicationError("Application access denied", { status: 403, code: "APPLICATION_ACCESS_DENIED" });
    }

    const frozenAccess = (
      access.permissions === frozenPermissions && Object.isFrozen(access)
        ? access
        : Object.freeze({
            ...access,
            permissions: frozenPermissions,
          })
    ) as Readonly<TAccess>;

    return new LazySupAuthRequestContext(request, identity, frozenAccess);
  };
}

function unauthenticated(): ApplicationError {
  return new ApplicationError("Authenticated user context is required", {
    status: 401,
    code: "AUTHENTICATION_REQUIRED",
  });
}
