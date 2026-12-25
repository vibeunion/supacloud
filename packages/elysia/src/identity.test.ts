import type { CompiledRouteRegistrar } from "./index";
import { testInvoker } from "./testing";
import { beforeAll, expect, test } from "bun:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { ApplicationError, createApplication, createSupAuthRequestContext, requireTrustedIdentity, type CompiledModule, type SupAuthAccess, type SupAuthContextOptions } from "./index";

let keys: Awaited<ReturnType<typeof generateKeyPair>>;
let resolveKey: ReturnType<typeof createLocalJWKSet>;
beforeAll(async () => {
  keys = await generateKeyPair("ES256");
  resolveKey = createLocalJWKSet({ keys: [{ ...await exportJWK(keys.publicKey), kid: "test", alg: "ES256" }] });
});
const issuer = "https://identity.example/auth/v1";
async function token(claims: Record<string, unknown> = {}) {
  return new SignJWT({ sub: "person", role: "authenticated", client_id: "app-a", iss: issuer, aud: "enterprise", iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 60, ...claims })
    .setProtectedHeader({ alg: "ES256", kid: "test" }).sign(keys.privateKey);
}
function options(overrides: Partial<SupAuthContextOptions> = {}): SupAuthContextOptions {
  return {
    issuer, audience: "enterprise", clientId: "app-a", projectId: "app-a",
    jwksUrl: "https://identity.example/auth/v1/.well-known/jwks.json",
    keyResolver: resolveKey,
    resolveAccess: async () => ({ projectId: "app-a", tenantId: "tenant-a", permissions: ["review.approve"] }),
    ...overrides,
  };
}
function request(token?: string) {
  return new Request("https://app.example/reviews", { headers: {
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    "x-supacloud-jwt-sub": "forged-admin",
    "x-tenant-id": "forged-tenant",
  } });
}

test("verified issuer/subject and local access replace all forwarded identity claims", async () => {
  const credential = await token();
  const context = await createSupAuthRequestContext(options())(request(credential));
  expect(context.identity.subject).toBe("person");
  expect(context.identity.issuer).toBe(issuer);
  expect(context.access.tenantId).toBe("tenant-a");
  expect(requireTrustedIdentity(context).accessToken).toBe(credential);
  expect(JSON.stringify(context.identity)).not.toContain(credential);
  expect(Object.isFrozen(context.identity)).toBe(true);
  expect(Object.isFrozen(context.access.permissions)).toBe(true);
});

test("invalid credentials fail before application access lookup", async () => {
  let lookups = 0;
  const factory = createSupAuthRequestContext(options({
    resolveAccess: async () => { lookups++; return null; },
  }));
  for (const credential of [
    undefined, "invalid", await token({ iss: "https://other.example" }),
    await token({ aud: "other" }), await token({ exp: 1 }),
    await token({ sub: "" }), await token({ exp: undefined }),
    await token({ nbf: Math.floor(Date.now() / 1000) + 600 }),
    await token({ client_id: "other" }), await token({ client_id: undefined }),
    await token({ azp: "other" }), await token({ client_id: 42 }),
    await token({ role: "service_role" }), await token({ role: undefined }),
  ]) {
    await expect(factory(request(credential))).rejects.toMatchObject({ status: 401, code: "AUTHENTICATION_REQUIRED" });
  }
  expect(lookups).toBe(0);
});

test("unified login is denied for another application or revoked membership", async () => {
  const credential = await token();
  for (const access of [
    null,
    { projectId: "app-b", tenantId: "tenant-b", permissions: ["review.approve"] },
  ]) {
    await expect(createSupAuthRequestContext(options({ resolveAccess: async () => access }))(request(credential)))
      .rejects.toMatchObject({ status: 403 });
  }
});

test("key failures are sanitized and never fall back to forwarded subjects", async () => {
  const factory = createSupAuthRequestContext(options({
    keyResolver: async () => { throw new Error("private endpoint failure"); },
  }));
  await expect(factory(request(await token()))).rejects.toMatchObject({
    status: 503, code: "AUTHENTICATION_UNAVAILABLE", message: "Identity verification service unavailable",
  });
});

test("azp alone and matching dual application claims are supported", async () => {
  for (const claims of [{ client_id: undefined, azp: "app-a" }, { azp: "app-a" }]) {
    expect((await createSupAuthRequestContext(options())(request(await token(claims)))).identity.clientId).toBe("app-a");
  }
});

test("asymmetric trust and HTTPS configuration are mandatory", () => {
  expect(() => createSupAuthRequestContext(options({ issuer: "http://identity.example" }))).toThrow("HTTPS");
  expect(() => createSupAuthRequestContext(options({ jwksUrl: "http://identity.example/keys" }))).toThrow("HTTPS");
  expect(() => createSupAuthRequestContext(options({ algorithms: [] }))).toThrow("ES256");
  expect(() => createSupAuthRequestContext(options({ projectId: "" }))).toThrow("required");
});

test("wrong signing keys and symmetric credentials are rejected", async () => {
  const other = await generateKeyPair("ES256");
  const claims = { sub: "person", iss: issuer, aud: "enterprise", exp: Math.floor(Date.now() / 1000) + 60, iat: Math.floor(Date.now() / 1000) };
  const forged = await new SignJWT(claims).setProtectedHeader({ alg: "ES256", kid: "test" }).sign(other.privateKey);
  const symmetric = await new SignJWT(claims).setProtectedHeader({ alg: "HS256", kid: "test" }).sign(new TextEncoder().encode("not-a-trusted-key-not-a-trusted-key"));
  for (const credential of [forged, symmetric]) {
    await expect(createSupAuthRequestContext(options())(request(credential))).rejects.toMatchObject({ status: 401 });
  }
});

test("actual HTTP handlers run only for verified users with access to the current application", async () => {
  let calls = 0;
  let active = true;
  const module: CompiledModule = {
    name: "protected",
    createServices: () => ({ controller: { get: () => { calls++; return { ok: true }; } } }),
    registerRoutes(register: CompiledRouteRegistrar) {
      register(this.controllers[0]!, this.controllers[0]!.routes[0]!, "/reviews");
    },
    controllers: [{ path: "", serviceKey: "controller", scope: "application", routes: [{ method: "GET", path: "/reviews", handler: "get", invoker: testInvoker("get") }] }],
  };
  const app = createApplication({
    modules: [module],
    requestContext: createSupAuthRequestContext(options({
      resolveAccess: async () => active ? { projectId: "app-a", tenantId: "tenant-a", permissions: [] } : null,
    })),
  });
  const credential = await token();
  expect((await app.handle(request())).status).toBe(401);
  expect((await app.handle(request("bad"))).status).toBe(401);
  expect(calls).toBe(0);
  expect((await app.handle(request(credential))).status).toBe(200);
  active = false;
  expect((await app.handle(request(credential))).status).toBe(403);
  expect(calls).toBe(1);
});

test("resolveAccess receives verified claims, preserves custom TAccess properties, exposes sessionId, and sanitizes provider exceptions to 503", async () => {
  interface ExtendedAccess extends SupAuthAccess {
    readonly email: string;
    readonly roleName: string;
  }
  let observedSid: unknown;
  const resolveCtx = createSupAuthRequestContext<ExtendedAccess>({
    issuer,
    audience: "enterprise",
    clientId: "app-a",
    projectId: "app-a",
    jwksUrl: "https://identity.example/auth/v1/.well-known/jwks.json",
    keyResolver: resolveKey,
    resolveAccess: async (identity, _req, claims) => {
      observedSid = claims["sid"];
      if (claims["providerError"] === true) {
        throw new ApplicationError("private-provider-secret", { status: 403, code: "PRIVATE_PROVIDER" });
      }
      if (claims["suspended"] === true) {
        return null;
      }
      return {
        projectId: "app-a",
        tenantId: "tenant-a",
        permissions: ["profile:write", "profile:write"],
        email: `${identity.subject}@example.com`,
        roleName: "owner",
      };
    },
  });

  const signed = await token({ sid: "sess_verified_01" });
  const ctx = await resolveCtx(request(signed));
  expect(observedSid).toBe("sess_verified_01");
  expect(ctx.identity.sessionId).toBe("sess_verified_01");
  expect(JSON.stringify(ctx.identity)).not.toContain(signed);
  expect(requireTrustedIdentity(ctx).accessToken).toBe(signed);
  expect(ctx.access).toEqual({
    projectId: "app-a",
    tenantId: "tenant-a",
    permissions: ["profile:write"],
    email: "person@example.com",
    roleName: "owner",
  });
  expect(Object.isFrozen(ctx.access)).toBe(true);

  const suspendedToken = await token({ sid: "sess_2", suspended: true });
  await expect(resolveCtx(request(suspendedToken))).rejects.toMatchObject({
    status: 403,
    code: "APPLICATION_ACCESS_DENIED",
  });

  const errorToken = await token({ sid: "sess_3", providerError: true });
  await expect(resolveCtx(request(errorToken))).rejects.toMatchObject({
    status: 503,
    code: "APPLICATION_ACCESS_UNAVAILABLE",
  });
});

test("supports synchronous pinned CryptoKey resolvers, RS256 2048-bit verification, incompatible CryptoKey 503 sanitization, and lazy memoized correlation IDs", async () => {
  const rsaKeys = await generateKeyPair("RS256", { modulusLength: 2048 });
  const preFrozenPerms = Object.freeze(["profile:read", "profile:write"]);
  const syncEs256Factory = createSupAuthRequestContext(options({
    algorithms: ["ES256"],
    keyResolver: () => keys.publicKey as CryptoKey,
    resolveAccess: async () => ({
      projectId: "app-a",
      tenantId: "tenant-a",
      permissions: preFrozenPerms,
    }),
  }));

  const signedEs256 = await token({ sid: "sess_sync_es256" });
  const reqAutoUuid = new Request("https://app.example/reviews", {
    headers: { authorization: `Bearer ${signedEs256}` },
  });
  const ctxAuto = await syncEs256Factory(reqAutoUuid);
  expect("requestId" in ctxAuto).toBe(true);
  const generatedFirst = ctxAuto.requestId;
  expect(generatedFirst.length).toBeGreaterThan(10);
  expect(ctxAuto.requestId).toBe(generatedFirst);
  expect(ctxAuto.idempotencyKey).toBeUndefined();
  expect(ctxAuto.access.permissions).toBe(preFrozenPerms);

  const reqWithHeaders = new Request("https://app.example/reviews", {
    headers: {
      authorization: `Bearer ${signedEs256}`,
      "x-sb-execution-id": "exec-corr-99",
      "x-request-id": "req-fallback-1",
      "idempotency-key": "idem-corr-99",
    },
  });
  const ctxHeaders = await syncEs256Factory(reqWithHeaders);
  expect(ctxHeaders.requestId).toBe("exec-corr-99");
  expect(ctxHeaders.idempotencyKey).toBe("idem-corr-99");

  const rsaFactory = createSupAuthRequestContext(options({
    algorithms: ["RS256"],
    keyResolver: () => rsaKeys.publicKey as CryptoKey,
  }));
  const signedRs256 = await new SignJWT({
    sub: "rsa-person",
    role: "authenticated",
    client_id: "app-a",
    iss: issuer,
    aud: ["other-aud", "enterprise"],
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 60,
  })
    .setProtectedHeader({ alg: "RS256", kid: "rsa-1" })
    .sign(rsaKeys.privateKey);
  const rsaCtx = await rsaFactory(request(signedRs256));
  expect(rsaCtx.identity.subject).toBe("rsa-person");

  // Mismatched CryptoKey type (RSA key returned for an ES256 header) must sanitize to 503
  const mismatchedKeyFactory = createSupAuthRequestContext(options({
    algorithms: ["ES256"],
    keyResolver: () => rsaKeys.publicKey as CryptoKey,
  }));
  await expect(mismatchedKeyFactory(request(signedEs256))).rejects.toMatchObject({
    status: 503,
    code: "AUTHENTICATION_UNAVAILABLE",
  });
});
