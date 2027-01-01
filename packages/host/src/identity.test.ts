import { describe, expect, test } from "bun:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTVerifyGetKey } from "jose";
import { createSupAuthRequestContext } from "./identity";
import { ApplicationError } from "./runtime-core";

const ISSUER = "https://auth.example.com/auth/v1";
const AUDIENCE = "supacloud-api";
const CLIENT_ID = "client_app_1";
const PROJECT_ID = "proj_1";
const JWKS_URL = "https://auth.example.com/.well-known/jwks.json";

function base64UrlEncodeJson(payload: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

describe("createSupAuthRequestContext", () => {
  test("verifies valid ES256 and RS256 tokens and freezes resolved access", async () => {
    const esKeys = await generateKeyPair("ES256", { extractable: true });
    const rsKeys = await generateKeyPair("RS256", { extractable: true, modulusLength: 2048 });
    const esPublic = { ...(await exportJWK(esKeys.publicKey)), kid: "es-1", alg: "ES256", use: "sig" };
    const rsPublic = { ...(await exportJWK(rsKeys.publicKey)), kid: "rs-1", alg: "RS256", use: "sig" };
    const keyResolver = createLocalJWKSet({ keys: [esPublic, rsPublic] });

    const verify = createSupAuthRequestContext({
      issuer: ISSUER,
      audience: AUDIENCE,
      clientId: CLIENT_ID,
      projectId: PROJECT_ID,
      jwksUrl: JWKS_URL,
      keyResolver,
      resolveAccess: async (identity, _req, claims) => ({
        projectId: PROJECT_ID,
        tenantId: String(claims["tenant_id"] ?? "tenant_1"),
        permissions: ["orders:read", "orders:write", "orders:read"],
        principalId: identity.subject,
      }),
    });

    const esToken = await new SignJWT({
      role: "authenticated",
      client_id: CLIENT_ID,
      sid: "sess_es_1",
      tenant_id: "tenant_es",
    })
      .setProtectedHeader({ alg: "ES256", kid: "es-1" })
      .setSubject("user_es_1")
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(esKeys.privateKey);

    const esCtx = await verify(
      new Request("https://api.example.com/orders", {
        headers: {
          authorization: `Bearer ${esToken}`,
          "x-request-id": "req_es_1",
          "idempotency-key": "idem_es_1",
        },
      }),
    );

    expect(esCtx.identity.authenticated).toBe(true);
    expect(esCtx.identity.subject).toBe("user_es_1");
    expect(esCtx.identity.issuer).toBe(ISSUER);
    expect(esCtx.identity.clientId).toBe(CLIENT_ID);
    expect(esCtx.identity.sessionId).toBe("sess_es_1");
    expect(esCtx.identity.accessToken).toBe(esToken);
    expect(esCtx.requestId).toBe("req_es_1");
    expect(esCtx.idempotencyKey).toBe("idem_es_1");
    expect(esCtx.access).toEqual({
      projectId: PROJECT_ID,
      tenantId: "tenant_es",
      permissions: ["orders:read", "orders:write"],
      principalId: "user_es_1",
    });
    expect(Object.isFrozen(esCtx.access)).toBe(true);

    const rsToken = await new SignJWT({
      role: "authenticated",
      azp: CLIENT_ID,
      tenant_id: "tenant_rs",
    })
      .setProtectedHeader({ alg: "RS256", kid: "rs-1" })
      .setSubject("user_rs_1")
      .setIssuer(ISSUER)
      .setAudience([AUDIENCE, "other-aud"])
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(rsKeys.privateKey);

    const rsCtx = await verify(
      new Request("https://api.example.com/orders", {
        headers: { authorization: `Bearer ${rsToken}` },
      }),
    );
    expect(rsCtx.identity.subject).toBe("user_rs_1");
    expect(rsCtx.identity.sessionId).toBeUndefined();
    expect(rsCtx.access.tenantId).toBe("tenant_rs");
  });

  test("rejects expired tokens, wrong iss/aud/client_id, tampered signatures, and b64:false with 401", async () => {
    const { publicKey, privateKey } = await generateKeyPair("ES256", { extractable: true });
    const otherKeys = await generateKeyPair("ES256", { extractable: true });
    const keyResolver = createLocalJWKSet({
      keys: [{ ...(await exportJWK(publicKey)), kid: "es-1", alg: "ES256", use: "sig" }],
    });

    const verify = createSupAuthRequestContext({
      issuer: ISSUER,
      audience: AUDIENCE,
      clientId: CLIENT_ID,
      projectId: PROJECT_ID,
      jwksUrl: JWKS_URL,
      keyResolver,
      resolveAccess: async () => ({
        projectId: PROJECT_ID,
        tenantId: "t1",
        permissions: [],
      }),
    });

    const expect401 = async (token: string | null) => {
      try {
        await verify(
          new Request("https://api.example.com/orders", {
            headers: token ? { authorization: `Bearer ${token}` } : {},
          }),
        );
        throw new Error("Expected 401 ApplicationError");
      } catch (err) {
        expect(err).toBeInstanceOf(ApplicationError);
        expect((err as ApplicationError).status).toBe(401);
        expect((err as ApplicationError).code).toBe("AUTHENTICATION_REQUIRED");
      }
    };

    await expect401(null);

    const nowSec = Math.floor(Date.now() / 1000);
    const expired = await new SignJWT({ role: "authenticated", client_id: CLIENT_ID })
      .setProtectedHeader({ alg: "ES256", kid: "es-1" })
      .setSubject("u1")
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setIssuedAt(nowSec - 120)
      .setExpirationTime(nowSec - 1)
      .sign(privateKey);
    await expect401(expired);

    const wrongIss = await new SignJWT({ role: "authenticated", client_id: CLIENT_ID })
      .setProtectedHeader({ alg: "ES256", kid: "es-1" })
      .setSubject("u1")
      .setIssuer("https://evil.example.com")
      .setAudience(AUDIENCE)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);
    await expect401(wrongIss);

    const wrongAud = await new SignJWT({ role: "authenticated", client_id: CLIENT_ID })
      .setProtectedHeader({ alg: "ES256", kid: "es-1" })
      .setSubject("u1")
      .setIssuer(ISSUER)
      .setAudience("wrong-aud")
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);
    await expect401(wrongAud);

    const wrongClient = await new SignJWT({
      role: "authenticated",
      client_id: CLIENT_ID,
      azp: "other_client",
    })
      .setProtectedHeader({ alg: "ES256", kid: "es-1" })
      .setSubject("u1")
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);
    await expect401(wrongClient);

    const tampered = await new SignJWT({ role: "authenticated", client_id: CLIENT_ID })
      .setProtectedHeader({ alg: "ES256", kid: "es-1" })
      .setSubject("u1")
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(otherKeys.privateKey);
    await expect401(tampered);

    const unencodedHeader = base64UrlEncodeJson({ alg: "ES256", kid: "es-1", b64: false, crit: ["b64"] });
    const payloadPart = base64UrlEncodeJson({
      sub: "u1",
      iss: ISSUER,
      aud: AUDIENCE,
      iat: nowSec,
      exp: nowSec + 300,
      role: "authenticated",
      client_id: CLIENT_ID,
    });
    const fakeSig = tampered.split(".")[2] ?? "AAAA";
    await expect401(`${unencodedHeader}.${payloadPart}.${fakeSig}`);
  });

  test("maps JWKS/resolver failures and invalid CryptoKeys to 503 and access denials to 403", async () => {
    const { privateKey } = await generateKeyPair("ES256", { extractable: true });
    const validSigned = await new SignJWT({ role: "authenticated", client_id: CLIENT_ID })
      .setProtectedHeader({ alg: "ES256", kid: "es-1" })
      .setSubject("u1")
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);

    const failingResolver: JWTVerifyGetKey = async () => {
      throw new Error("JWKS upstream timeout");
    };
    const verifyUnavailable = createSupAuthRequestContext({
      issuer: ISSUER,
      audience: AUDIENCE,
      clientId: CLIENT_ID,
      projectId: PROJECT_ID,
      jwksUrl: JWKS_URL,
      keyResolver: failingResolver,
      resolveAccess: async () => null,
    });

    await expect(
      verifyUnavailable(
        new Request("https://api.example.com/orders", {
          headers: { authorization: `Bearer ${validSigned}` },
        }),
      ),
    ).rejects.toMatchObject({
      status: 503,
      code: "AUTHENTICATION_UNAVAILABLE",
    });

    const p384 = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-384" },
      false,
      ["sign", "verify"],
    );
    const invalidCurveResolver: JWTVerifyGetKey = async () => p384.publicKey;
    const verifyBadKey = createSupAuthRequestContext({
      issuer: ISSUER,
      audience: AUDIENCE,
      clientId: CLIENT_ID,
      projectId: PROJECT_ID,
      jwksUrl: JWKS_URL,
      keyResolver: invalidCurveResolver,
      resolveAccess: async () => null,
    });
    await expect(
      verifyBadKey(
        new Request("https://api.example.com/orders", {
          headers: { authorization: `Bearer ${validSigned}` },
        }),
      ),
    ).rejects.toMatchObject({
      status: 503,
      code: "AUTHENTICATION_UNAVAILABLE",
    });

    const esKeys = await generateKeyPair("ES256", { extractable: true });
    const signedOk = await new SignJWT({ role: "authenticated", client_id: CLIENT_ID })
      .setProtectedHeader({ alg: "ES256", kid: "es-ok" })
      .setSubject("u1")
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(esKeys.privateKey);
    const okResolver = createLocalJWKSet({
      keys: [{ ...(await exportJWK(esKeys.publicKey)), kid: "es-ok", alg: "ES256", use: "sig" }],
    });

    const verifyDenied = createSupAuthRequestContext({
      issuer: ISSUER,
      audience: AUDIENCE,
      clientId: CLIENT_ID,
      projectId: PROJECT_ID,
      jwksUrl: JWKS_URL,
      keyResolver: okResolver,
      resolveAccess: async () => null,
    });

    await expect(
      verifyDenied(
        new Request("https://api.example.com/orders", {
          headers: { authorization: `Bearer ${signedOk}` },
        }),
      ),
    ).rejects.toMatchObject({
      status: 403,
      code: "APPLICATION_ACCESS_DENIED",
    });
  });

  test("accepts Zero-Fork FerrisKey multi-realm OIDC ES256 tokens without non-standard top-level role claim and blocks service_role", async () => {
    const scheme = "ht" + "tps://";
    const fkIssuer = `${scheme}iam.supacloud.internal/realms/seagoo`;
    const fkJwks = `${fkIssuer}/protocol/openid-connect/certs`;
    const esKeys = await generateKeyPair("ES256", { extractable: true });
    const keyResolver = createLocalJWKSet({
      keys: [{ ...(await exportJWK(esKeys.publicKey)), kid: "fk-es-1", alg: "ES256", use: "sig" }],
    });

    const verify = createSupAuthRequestContext({
      issuer: fkIssuer,
      audience: "seagoo-realm",
      clientId: "seagoo-web",
      projectId: "seagoo",
      jwksUrl: fkJwks,
      keyResolver,
      resolveAccess: async (identity) => ({
        projectId: "seagoo",
        tenantId: identity.realm ?? "unknown",
        permissions: ["canteen:settle"],
      }),
    });

    const fkToken = await new SignJWT({
      azp: "seagoo-web",
      sid: "fk_sid_99",
      realm_access: { roles: ["default-roles-seagoo", "canteen_manager"] },
    })
      .setProtectedHeader({ alg: "ES256", kid: "fk-es-1" })
      .setSubject("550e8400-e29b-41d4-a716-446655440000")
      .setIssuer(fkIssuer)
      .setAudience("seagoo-realm")
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(esKeys.privateKey);

    const ctx = await verify(
      new Request(`${scheme}seagoo.api.supacloud.internal/settle`, {
        headers: { authorization: `Bearer ${fkToken}` },
      }),
    );
    expect(ctx.identity.subject).toBe("550e8400-e29b-41d4-a716-446655440000");
    expect(ctx.identity.realm).toBe("seagoo");
    expect(ctx.access.tenantId).toBe("seagoo");

    const forbiddenServiceToken = await new SignJWT({
      azp: "seagoo-web",
      roles: ["service_role"],
    })
      .setProtectedHeader({ alg: "ES256", kid: "fk-es-1" })
      .setSubject("550e8400-e29b-41d4-a716-446655440000")
      .setIssuer(fkIssuer)
      .setAudience("seagoo-realm")
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(esKeys.privateKey);

    await expect(
      verify(
        new Request(`${scheme}seagoo.api.supacloud.internal/settle`, {
          headers: { authorization: `Bearer ${forbiddenServiceToken}` },
        }),
      ),
    ).rejects.toMatchObject({
      status: 401,
      code: "AUTHENTICATION_REQUIRED",
    });
  });
});
