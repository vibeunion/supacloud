import { describe, expect, test } from "bun:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import {
  VERIFIED_JWT_SUB_HEADER,
  normalizeJwtJwks,
  readEdgeRuntimeProjectSecrets,
  renderEdgeLegacyApiKeyUsesPrometheus,
  resetEdgeLegacyApiKeyUsesForTest,
  snapshotEdgeLegacyApiKeyUses,
  withVerifiedJwtContext,
  verifyEdgeRuntimeJwt,
  verifyEdgeRuntimeJwtContext,
} from "./jwt-verifier";

describe("verifyEdgeRuntimeJwt", () => {
  test("accepts ES256 tokens from project JWKS for Bun Edge Functions", async () => {
    const { publicKey, privateKey } = await generateKeyPair("ES256", { extractable: true });
    const publicJwk = await exportJWK(publicKey);
    const privateJwk = await exportJWK(privateKey);
    const kid = "test-es256";
    const token = await new SignJWT({ role: "authenticated", sub: "user_1" })
      .setProtectedHeader({ alg: "ES256", kid })
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(await crypto.subtle.importKey(
        "jwk",
        { ...privateJwk, kid, alg: "ES256", use: "sig" },
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["sign"],
      ));

    const verified = await verifyEdgeRuntimeJwt({
      authRuntimeMode: "local",
      jwtJwks: { keys: [{ ...publicJwk, kid, alg: "ES256", use: "sig" }] },
      jwtSecret: "legacy-secret-with-at-least-32-characters",
    }, `Bearer ${token}`);

    expect(verified).toBe(true);
  });

  test("returns the verified subject for downstream Edge Functions", async () => {
    const { publicKey, privateKey } = await generateKeyPair("ES256", { extractable: true });
    const publicJwk = await exportJWK(publicKey);
    const privateJwk = await exportJWK(privateKey);
    const kid = "test-subject";
    const token = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid })
      .setSubject("00000000-0000-4000-8000-000000000001")
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(await crypto.subtle.importKey(
        "jwk",
        { ...privateJwk, kid, alg: "ES256", use: "sig" },
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["sign"],
      ));

    const result = await verifyEdgeRuntimeJwtContext({
      authRuntimeMode: "local",
      jwtJwks: { keys: [{ ...publicJwk, kid, alg: "ES256", use: "sig" }] },
    }, `Bearer ${token}`);

    expect(result).toMatchObject({
      verified: true,
      source: "jwt",
      payload: { sub: "00000000-0000-4000-8000-000000000001" },
    });
  });

  test("overwrites spoofed verified-sub headers and preserves the request body", async () => {
    const spoofed = new Request("https://example.com/functions/v1/example", {
      method: "POST",
      headers: {
        Authorization: "Bearer user-token",
        "Content-Type": "application/json",
        [VERIFIED_JWT_SUB_HEADER]: "attacker-controlled",
      },
      body: JSON.stringify({ action: "analyze" }),
    });

    const trusted = withVerifiedJwtContext(
      spoofed,
      "00000000-0000-4000-8000-000000000002",
    );
    expect(trusted.headers.get(VERIFIED_JWT_SUB_HEADER)).toBe(
      "00000000-0000-4000-8000-000000000002",
    );
    expect(trusted.method).toBe("POST");
    expect(await trusted.json()).toEqual({ action: "analyze" });
  });

  test("strips spoofed verified-sub headers without verified JWT claims", () => {
    const spoofed = new Request("https://example.com/functions/v1/example", {
      headers: {
        Authorization: "Bearer user-token",
        [VERIFIED_JWT_SUB_HEADER]: "attacker-controlled",
      },
    });

    const stripped = withVerifiedJwtContext(spoofed);
    expect(stripped.headers.has(VERIFIED_JWT_SUB_HEADER)).toBe(false);
    expect(stripped.headers.get("authorization")).toBe("Bearer user-token");
  });

  test("omits subjects that cannot be forwarded without changing the signed value", () => {
    // Cases: missing, empty, surrounding whitespace, C0/C1 controls, and non-Latin-1 text.
    const unsafeSubjects = [
      undefined,
      "",
      " user_1",
      "user_1 ",
      "\u00a0user_1",
      "user_1\u00a0",
      "user\nadmin",
      "user\u0085admin",
      "用户",
    ];

    for (const subject of unsafeSubjects) {
      const request = new Request("https://example.com/functions/v1/example", {
        headers: { [VERIFIED_JWT_SUB_HEADER]: "attacker-controlled" },
      });
      const trusted = withVerifiedJwtContext(request, subject);

      expect(trusted.headers.has(VERIFIED_JWT_SUB_HEADER)).toBe(false);
    }
  });

  test("preserves legal Latin-1 subjects without normalization", () => {
    for (const subject of ["café", "mañana", "ÿ", "user\u00a0name"]) {
      const trusted = withVerifiedJwtContext(
        new Request("https://example.com/functions/v1/example"),
        subject,
      );

      expect(trusted.headers.get(VERIFIED_JWT_SUB_HEADER)).toBe(subject);
    }
  });

  test("keeps legacy api key bypasses for anon and service_role", async () => {
    expect(await verifyEdgeRuntimeJwt({
      authRuntimeMode: "local",
      anonKey: "anon-key",
      serviceRoleKey: "service-role-key",
    }, null, "anon-key")).toBe(true);

    expect(await verifyEdgeRuntimeJwt({
      authRuntimeMode: "local",
      anonKey: "anon-key",
      serviceRoleKey: "service-role-key",
    }, "Bearer service-role-key")).toBe(true);
  });

  test("retires exact legacy project keys without disabling publishable or secret keys", async () => {
    const jwtSecret = "legacy-secret-with-at-least-32-characters";
    const sign = (ref: string, exp: number) => new SignJWT({ role: "service_role", ref })
      .setProtectedHeader({ alg: "HS256" })
      .setExpirationTime(exp)
      .sign(new TextEncoder().encode(jwtSecret));
    const now = Math.floor(Date.now() / 1000);
    const service = await sign("local-project", now + 60);
    const env = {
      SUPACLOUD_AUTH_RUNTIME_MODE: "local",
      SUPACLOUD_PROJECT_REF: "local-project",
      SUPABASE_SERVICE_ROLE_KEY: service,
      SUPABASE_PUBLISHABLE_KEY: "sb_publishable_new",
      SUPABASE_SECRET_KEY: "sb_secret_new",
      JWT_SECRET: jwtSecret,
    };
    const active = readEdgeRuntimeProjectSecrets(env)!;
    expect(await verifyEdgeRuntimeJwt(active, `Bearer ${service}`)).toBe(true);
    for (const key of [await sign("another-project", now + 60), await sign("local-project", now)]) {
      expect(await verifyEdgeRuntimeJwt({ ...active, serviceRoleKey: key }, `Bearer ${key}`)).toBe(false);
    }
    const retired = readEdgeRuntimeProjectSecrets({ ...env, SUPACLOUD_LEGACY_API_KEYS_ENABLED: "false" })!;
    expect(await verifyEdgeRuntimeJwt(retired, null, service)).toBe(false);
    expect(await verifyEdgeRuntimeJwt(retired, `Bearer ${service}`, "sb_secret_new")).toBe(false);
    expect(await verifyEdgeRuntimeJwtContext(retired, null, "sb_publishable_new"))
      .toEqual({ verified: true, source: "anon_key" });
    expect(await verifyEdgeRuntimeJwtContext(retired, "Bearer sb_secret_new"))
      .toEqual({ verified: true, source: "service_role_key" });
  });

  test("verifies a user bearer JWT even when supabase-js also sends the anon apikey", async () => {
    const jwtSecret = "legacy-secret-with-at-least-32-characters";
    const token = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("00000000-0000-4000-8000-000000000003")
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(new TextEncoder().encode(jwtSecret));

    const result = await verifyEdgeRuntimeJwtContext({
      authRuntimeMode: "local",
      anonKey: "anon-key",
      jwtSecret,
    }, `Bearer ${token}`, "anon-key");

    expect(result).toMatchObject({
      verified: true,
      source: "jwt",
      payload: { sub: "00000000-0000-4000-8000-000000000003" },
    });
  });

  test("does not let a valid anon apikey mask an invalid bearer JWT", async () => {
    expect(await verifyEdgeRuntimeJwtContext({
      authRuntimeMode: "local",
      anonKey: "anon-key",
      jwtSecret: "legacy-secret-with-at-least-32-characters",
    }, "Bearer forged-user-token", "anon-key")).toEqual({
      verified: false,
      source: "none",
    });
  });

  test("normalizes JWKS JSON from runtime env", () => {
    expect(normalizeJwtJwks(JSON.stringify({
      keys: [{ kty: "EC", kid: "kid_1", alg: "ES256" }],
    }))).toEqual({
      keys: [{ kty: "EC", kid: "kid_1", alg: "ES256" }],
    });
  });

  test("does not parse a missing runtime mode as local verifier material", () => {
    expect(readEdgeRuntimeProjectSecrets({
      JWT_SECRET: "stale-local-secret",
      JWT_JWKS: '{"keys":[{"kid":"stale-key"}]}',
    })).toBeNull();
    expect(readEdgeRuntimeProjectSecrets({
      SUPACLOUD_AUTH_RUNTIME_MODE: "shared",
      SUPACLOUD_AUTH_ISSUER: "https://auth-owner.example.com/auth/v1",
      JWT_JWKS: '{"keys":[{"kid":"owner-key"}]}',
    })).toMatchObject({
      authRuntimeMode: "shared",
      authIssuer: "https://auth-owner.example.com/auth/v1",
      jwtSecret: "",
    });
  });

  test("shared mode accepts owner user tokens but rejects owner service-role tokens", async () => {
    const { publicKey, privateKey } = await generateKeyPair("ES256", { extractable: true });
    const publicJwk = await exportJWK(publicKey);
    const privateJwk = await exportJWK(privateKey);
    const kid = "supauth-owner";
    const signingKey = await crypto.subtle.importKey(
      "jwk",
      { ...privateJwk, kid, alg: "ES256", use: "sig" },
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign"],
    );
    const userToken = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid })
      .setSubject("user_1")
      .setIssuer("https://auth-owner.example.com/auth/v1")
      .setExpirationTime("5m")
      .sign(signingKey);
    const serviceToken = await new SignJWT({ role: "service_role" })
      .setProtectedHeader({ alg: "ES256", kid })
      .setIssuer("https://auth-owner.example.com/auth/v1")
      .setExpirationTime("5m")
      .sign(signingKey);
    const secrets = {
      authRuntimeMode: "shared" as const,
      authIssuer: "https://auth-owner.example.com/auth/v1",
      jwtJwks: { keys: [{ ...publicJwk, kid, alg: "ES256", use: "sig" }] },
    };

    expect(await verifyEdgeRuntimeJwt(secrets, `Bearer ${userToken}`)).toBe(true);
    expect(await verifyEdgeRuntimeJwt(secrets, `Bearer ${serviceToken}`)).toBe(false);

    const wrongIssuerToken = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid })
      .setIssuer("https://attacker.example.com/auth/v1")
      .setExpirationTime("5m")
      .sign(signingKey);
    expect(await verifyEdgeRuntimeJwt(secrets, `Bearer ${wrongIssuerToken}`)).toBe(false);

    const missingIssuerToken = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid })
      .setExpirationTime("5m")
      .sign(signingKey);
    expect(await verifyEdgeRuntimeJwt(secrets, `Bearer ${missingIssuerToken}`)).toBe(false);
    expect(await verifyEdgeRuntimeJwt({ ...secrets, authIssuer: "" }, `Bearer ${userToken}`)).toBe(false);
  });

  test("shared mode never falls back to the dependent legacy JWT secret", async () => {
    const jwtSecret = "dependent-secret-with-at-least-32-characters";
    const dependentUserToken = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("dependent-user")
      .setIssuer("supabase")
      .setExpirationTime("5m")
      .sign(new TextEncoder().encode(jwtSecret));
    const secrets = {
      anonKey: "dependent-anon-key",
      serviceRoleKey: "dependent-service-role-key",
      jwtSecret,
      jwtJwks: { keys: [] },
      authRuntimeMode: "shared" as const,
      authIssuer: "https://auth-owner.example.com/auth/v1",
    };

    expect(await verifyEdgeRuntimeJwt(secrets, `Bearer ${dependentUserToken}`)).toBe(false);
    expect(await verifyEdgeRuntimeJwt(secrets, "Bearer dependent-anon-key")).toBe(true);
    expect(await verifyEdgeRuntimeJwt(secrets, null, "dependent-service-role-key")).toBe(true);
  });

  test("shared mode never accepts dependent third-party JWT policy", async () => {
    const { publicKey, privateKey } = await generateKeyPair("ES256", { extractable: true });
    const publicJwk = await exportJWK(publicKey);
    const privateJwk = await exportJWK(privateKey);
    const kid = "dependent-third-party";
    const token = await new SignJWT({
      role: "authenticated",
      client_id: "dependent-client",
    })
      .setProtectedHeader({ alg: "ES256", kid })
      .setIssuer("https://dependent-idp.example.com")
      .setAudience("authenticated")
      .setExpirationTime("5m")
      .sign(await crypto.subtle.importKey(
        "jwk",
        { ...privateJwk, kid, alg: "ES256", use: "sig" },
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["sign"],
      ));

    expect(await verifyEdgeRuntimeJwt({
      authRuntimeMode: "shared",
      authIssuer: "https://auth-owner.example.com/auth/v1",
      thirdParty: {
        issuer: "https://dependent-idp.example.com",
        audience: ["authenticated"],
        clientId: "dependent-client",
        jwtJwks: { keys: [{ ...publicJwk, kid, alg: "ES256", use: "sig" }] },
      },
    }, `Bearer ${token}`)).toBe(false);
  });

  test("missing auth runtime mode rejects JWTs but keeps raw API key compatibility", async () => {
    const jwtSecret = "legacy-secret-with-at-least-32-characters";
    const token = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("user_1")
      .setExpirationTime("5m")
      .sign(new TextEncoder().encode(jwtSecret));
    const secrets = {
      anonKey: "anon-key",
      serviceRoleKey: "service-role-key",
      jwtSecret,
    };

    expect(await verifyEdgeRuntimeJwtContext(secrets, `Bearer ${token}`)).toEqual({
      verified: false,
      source: "none",
    });
    expect(await verifyEdgeRuntimeJwt(secrets, "Bearer anon-key")).toBe(true);
    expect(await verifyEdgeRuntimeJwt(secrets, null, "service-role-key")).toBe(true);
  });

  test("records supacloud_legacy_api_key_uses_total only for active legacy keys and skips sb_* opaque keys", async () => {
    resetEdgeLegacyApiKeyUsesForTest();
    const jwtSecret = "legacy-secret-with-at-least-32-characters";
    const anonLegacy = await new SignJWT({ role: "anon", ref: "proj_edge_telemetry" })
      .setProtectedHeader({ alg: "HS256" })
      .setExpirationTime("5m")
      .sign(new TextEncoder().encode(jwtSecret));
    const serviceLegacy = await new SignJWT({ role: "service_role", ref: "proj_edge_telemetry" })
      .setProtectedHeader({ alg: "HS256" })
      .setExpirationTime("5m")
      .sign(new TextEncoder().encode(jwtSecret));
    const secrets = readEdgeRuntimeProjectSecrets({
      SUPACLOUD_AUTH_RUNTIME_MODE: "local",
      SUPACLOUD_PROJECT_REF: "proj_edge_telemetry",
      SUPABASE_ANON_KEY: anonLegacy,
      SUPABASE_SERVICE_ROLE_KEY: serviceLegacy,
      SUPABASE_PUBLISHABLE_KEY: "sb_publishable_telemetry",
      SUPABASE_SECRET_KEY: "sb_secret_telemetry",
      JWT_SECRET: jwtSecret,
    })!;

    expect(await verifyEdgeRuntimeJwtContext(secrets, null, "sb_publishable_telemetry"))
      .toEqual({ verified: true, source: "anon_key" });
    expect(await verifyEdgeRuntimeJwtContext(secrets, "Bearer sb_secret_telemetry"))
      .toEqual({ verified: true, source: "service_role_key" });
    expect(snapshotEdgeLegacyApiKeyUses()).toEqual([]);
    expect(renderEdgeLegacyApiKeyUsesPrometheus()).toBe("");

    expect(await verifyEdgeRuntimeJwtContext(secrets, null, anonLegacy))
      .toEqual({ verified: true, source: "anon_key" });
    expect(await verifyEdgeRuntimeJwtContext(secrets, `Bearer ${serviceLegacy}`))
      .toEqual({ verified: true, source: "service_role_key" });
    expect(await verifyEdgeRuntimeJwtContext({ ...secrets, legacyApiKeysEnabled: false }, null, anonLegacy))
      .toEqual({ verified: false, source: "none" });

    const prom = renderEdgeLegacyApiKeyUsesPrometheus();
    expect(prom).toContain('supacloud_legacy_api_key_uses_total{project_ref="proj_edge_telemetry",role="anon",surface="edge_runtime"} 1');
    expect(prom).toContain('supacloud_legacy_api_key_uses_total{project_ref="proj_edge_telemetry",role="service_role",surface="edge_runtime"} 1');
  });

  test("constantTimeTokenEquals compares fixed-length SHA-256 digests across different token lengths", async () => {
    const { constantTimeTokenEquals } = await import("./jwt-verifier");
    expect(constantTimeTokenEquals("sb_secret_exact_match", "sb_secret_exact_match")).toBe(true);
    expect(constantTimeTokenEquals("short", "much_longer_secret_token_value")).toBe(false);
    expect(constantTimeTokenEquals("same_len_a", "same_len_b")).toBe(false);
    expect(constantTimeTokenEquals("", "non-empty")).toBe(false);
    expect(constantTimeTokenEquals("non-empty", "")).toBe(false);
    expect(constantTimeTokenEquals("non-empty", undefined)).toBe(false);
  });
});
