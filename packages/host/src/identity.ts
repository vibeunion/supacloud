import {
  createRemoteJWKSet,
  jwtVerify,
  errors,
  type CompactJWSHeaderParameters,
  type JWTVerifyGetKey,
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

const SHARED_ASCII_ENCODER = new TextEncoder();
const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const ECDSA_SHA256_VERIFY_PARAMS: EcdsaParams = { name: "ECDSA", hash: "SHA-256" };
const RS256_VERIFY_PARAMS: AlgorithmIdentifier = { name: "RSASSA-PKCS1-v1_5" };
const BASE64URL_DECODE_OPTIONS = { alphabet: "base64url" as const };
const EMPTY_FROZEN_PERMISSIONS: readonly string[] = Object.freeze([]);

const nativeUint8FromBase64 = (
  Uint8Array as unknown as {
    fromBase64?: (
      encoded: string,
      options?: { readonly alphabet?: "base64" | "base64url" },
    ) => Uint8Array<ArrayBuffer>;
  }
).fromBase64;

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

function scanCompactJwsDots(token: string): { readonly dot1: number; readonly dot2: number } | undefined {
  const len = token.length;
  let dot1 = -1;
  let dot2 = -1;
  for (let i = 0; i < len; i += 1) {
    const c = token.charCodeAt(i);
    if (c === 46) { // '.'
      if (dot1 === -1) {
        dot1 = i;
      } else if (dot2 === -1) {
        dot2 = i;
      } else {
        return undefined;
      }
      continue;
    }
    const isB64Url =
      (c >= 65 && c <= 90) // A-Z
      || (c >= 97 && c <= 122) // a-z
      || (c >= 48 && c <= 57) // 0-9
      || c === 45 // '-'
      || c === 95; // '_'
    if (!isB64Url) return undefined;
  }
  if (dot1 <= 0 || dot2 <= dot1 + 1 || dot2 >= len - 1) return undefined;
  const seg1Len = dot1;
  const seg2Len = dot2 - dot1 - 1;
  const seg3Len = len - dot2 - 1;
  if ((seg1Len & 3) === 1 || (seg2Len & 3) === 1 || (seg3Len & 3) === 1) {
    return undefined;
  }
  return { dot1, dot2 };
}

function decodeBase64UrlBytes(encoded: string): Uint8Array<ArrayBuffer> {
  if (nativeUint8FromBase64 !== undefined) {
    return nativeUint8FromBase64(encoded, BASE64URL_DECODE_OPTIONS);
  }
  const buf = Buffer.from(encoded, "base64url");
  const copy = new Uint8Array(buf.byteLength);
  copy.set(buf);
  return copy;
}

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isPromiseLikeValue<T>(value: T | Promise<T>): value is Promise<T> {
  return value !== null && (typeof value === "object" || typeof value === "function") && "then" in value && typeof value.then === "function";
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
  const allowEs256 = algorithms.includes("ES256");
  const allowRs256 = algorithms.includes("RS256");
  const { issuer, audience, clientId, projectId, resolveAccess } = options;
  const keyResolver = options.keyResolver ?? createRemoteJWKSet(jwksUrl, { timeoutDuration: 5_000 });
  const verifyOptions = {
    issuer,
    audience,
    algorithms,
    requiredClaims: ["sub", "exp", "iat"],
  };

  let cachedHeaderB64 = "";
  let cachedFrozenHeader: CompactJWSHeaderParameters | undefined;

  return async (request: Request): Promise<SupAuthRequestContext<TAccess>> => {
    const token = extractStrictBearerToken(request.headers.get("authorization"));
    if (!token) throw unauthenticated();
    let subject: string;
    let sessionId: string | undefined;
    let verifiedPayload: Readonly<Record<string, unknown>>;
    try {
      const dots = scanCompactJwsDots(token);
      if (dots === undefined) {
        throw unauthenticated();
      }
      const { dot1, dot2 } = dots;
      const headerB64 = token.slice(0, dot1);
      let protectedHeader: CompactJWSHeaderParameters;
      if (headerB64 === cachedHeaderB64 && cachedFrozenHeader !== undefined) {
        protectedHeader = cachedFrozenHeader;
      } else {
        let parsedHeader: unknown;
        try {
          parsedHeader = JSON.parse(STRICT_UTF8_DECODER.decode(decodeBase64UrlBytes(headerB64)));
        } catch {
          throw unauthenticated();
        }
        if (!isPlainJsonObject(parsedHeader) || typeof parsedHeader["alg"] !== "string") {
          throw unauthenticated();
        }
        protectedHeader = Object.freeze({ ...parsedHeader, alg: parsedHeader["alg"] }) as CompactJWSHeaderParameters;
        cachedHeaderB64 = headerB64;
        cachedFrozenHeader = protectedHeader;
      }

      const alg = protectedHeader.alg;
      if ((alg !== "ES256" || !allowEs256) && (alg !== "RS256" || !allowRs256)) {
        throw unauthenticated();
      }

      let payload: Record<string, unknown>;
      if ("crit" in protectedHeader || "b64" in protectedHeader) {
        const verified = await jwtVerify(token, keyResolver, verifyOptions);
        payload = verified.payload;
      } else {
        const payloadB64 = token.slice(dot1 + 1, dot2);
        const sigB64 = token.slice(dot2 + 1);
        const keyOrPromise = keyResolver(protectedHeader, {
          payload: payloadB64,
          protected: headerB64,
          signature: sigB64,
        });
        const resolvedKey = isPromiseLikeValue(keyOrPromise) ? await keyOrPromise : keyOrPromise;

        if (!isWebCryptoKey(resolvedKey)) {
          const verified = await jwtVerify(token, () => resolvedKey, verifyOptions);
          payload = verified.payload;
        } else {
          if (resolvedKey.type !== "public" || !resolvedKey.usages.includes("verify")) {
            throw new TypeError("Verification CryptoKey must be a public key with verify usage");
          }
          let signingAlgorithm: AlgorithmIdentifier | EcdsaParams;
          const keyAlg = resolvedKey.algorithm;
          if (alg === "ES256") {
            if (keyAlg.name !== "ECDSA" || (keyAlg as EcKeyAlgorithm).namedCurve !== "P-256") {
              throw new TypeError("ES256 requires an ECDSA P-256 CryptoKey");
            }
            signingAlgorithm = ECDSA_SHA256_VERIFY_PARAMS;
          } else {
            const rsaAlg = keyAlg as RsaHashedKeyAlgorithm;
            if (
              rsaAlg.name !== "RSASSA-PKCS1-v1_5"
              || rsaAlg.hash?.name !== "SHA-256"
              || typeof rsaAlg.modulusLength !== "number"
              || rsaAlg.modulusLength < 2048
            ) {
              throw new TypeError("RS256 requires an RSASSA-PKCS1-v1_5 SHA-256 CryptoKey (>= 2048 bits)");
            }
            signingAlgorithm = RS256_VERIFY_PARAMS;
          }

          let sigBytes: Uint8Array<ArrayBuffer>;
          try {
            sigBytes = decodeBase64UrlBytes(sigB64);
          } catch {
            throw unauthenticated();
          }
          const signingInput = SHARED_ASCII_ENCODER.encode(token.slice(0, dot2));
          let sigOk = false;
          try {
            sigOk = await crypto.subtle.verify(signingAlgorithm, resolvedKey, sigBytes, signingInput);
          } catch {
            throw unauthenticated();
          }
          if (!sigOk) {
            throw unauthenticated();
          }

          let parsedPayload: unknown;
          try {
            parsedPayload = JSON.parse(STRICT_UTF8_DECODER.decode(decodeBase64UrlBytes(payloadB64)));
          } catch {
            throw unauthenticated();
          }
          if (!isPlainJsonObject(parsedPayload)) {
            throw unauthenticated();
          }
          if (
            !Object.hasOwn(parsedPayload, "sub")
            || !Object.hasOwn(parsedPayload, "exp")
            || !Object.hasOwn(parsedPayload, "iat")
            || !Object.hasOwn(parsedPayload, "iss")
            || !Object.hasOwn(parsedPayload, "aud")
          ) {
            throw unauthenticated();
          }
          if (parsedPayload["iss"] !== issuer) {
            throw unauthenticated();
          }
          const audClaim = parsedPayload["aud"];
          const audOk = typeof audClaim === "string"
            ? audClaim === audience
            : Array.isArray(audClaim) && audClaim.includes(audience);
          if (!audOk) {
            throw unauthenticated();
          }
          const nowSec = Math.floor(Date.now() / 1000);
          const iatClaim = parsedPayload["iat"];
          const expClaim = parsedPayload["exp"];
          const nbfClaim = parsedPayload["nbf"];
          if (
            typeof iatClaim !== "number"
            || !Number.isFinite(iatClaim)
            || typeof expClaim !== "number"
            || !Number.isFinite(expClaim)
            || expClaim <= nowSec
            || (nbfClaim !== undefined && (typeof nbfClaim !== "number" || !Number.isFinite(nbfClaim) || nbfClaim > nowSec))
          ) {
            throw unauthenticated();
          }
          payload = parsedPayload;
        }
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
        || payload["role"] !== "authenticated"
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
