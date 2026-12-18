import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { config } from "../../src/config";
import { parseRealtimeReconcileCliArgs } from "../../src/cli/realtime";
import { sealProjectSecrets } from "../../src/repositories/project-secret-at-rest";
import { controlPlatformService } from "../../src/services/system-auto-ops.service";
import { generateOidcJwtKeyMaterial } from "../../src/utils/project-jwt";
import { logger } from "../../src/utils/logger";
import {
  assertRealtimeSecretAlignment,
  buildAllowedOutputPluginLibrariesSqlLiterals,
  parsePostgresGucIdentifierList,
  realtimeDatabaseHost,
  resolveRealtimeProjectJwtJwks,
  RealtimeService,
  type RealtimeCdcSqlAdapter,
  validateRealtimeSecretConfiguration,
} from "../../src/services/realtime.service";
import { buildRealtimeTenantPayload } from "../../src/services/realtime-tenant-payload";
import { resetGatewayHealthState, runGatewayHealthCheck } from "../../src/workers/gateway-health.worker";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("Realtime database host", () => {
  test("uses the published Postgres address for the Rust gateway", () => {
    expect(realtimeDatabaseHost({ ci: true, engine: "rust", pgHost: "127.0.0.1" })).toBe("127.0.0.1");
    expect(realtimeDatabaseHost({ ci: false, engine: "rust", pgHost: "10.0.0.8" })).toBe("10.0.0.8");
  });

  test("keeps the Actions service hostname for the Elixir rollback", () => {
    expect(realtimeDatabaseHost({ ci: true, engine: "container", pgHost: "127.0.0.1" })).toBe("postgres");
    expect(realtimeDatabaseHost({ ci: false, engine: "container", pgHost: "10.0.0.8" })).toBe("10.0.0.8");
  });
});

describe("RealtimeService tenant payloads", () => {
  test("builds the authoritative allow-listed tenant capacity contract", () => {
    const payload = buildRealtimeTenantPayload({
      projectRef: "testref",
      dbHost: "postgres",
      dbPort: "5432",
      dbName: "supa_testref",
      adminDbPassword: "database-secret",
      jwtSecret: "jwt-secret",
      slotName: "supabase_realtime_testref",
    });

    expect(payload.tenant.external_id).toBe("testref");
    expect(payload.tenant.jwt_secret).toBe("jwt-secret");
    expect(payload.tenant.jwt_jwks).toBeNull();
    expect(payload.tenant.extensions).toHaveLength(1);
    const extension = payload.tenant.extensions[0];
    expect(extension).toEqual({
      type: "postgres_cdc_rls",
      settings: {
        ssl_enforced: false,
        region: "us-east-1",
        poll_interval_ms: 100,
        poll_max_changes: 100,
        poll_max_record_bytes: 1_048_576,
        publication: "supabase_realtime",
        db_pool: 1,
        subcriber_pool_size: 1,
        subs_pool_size: 1,
        db_host: "postgres",
        db_port: "5432",
        db_name: "supa_testref",
        db_user: "supabase_admin",
        db_password: "database-secret",
        slot_name: "supabase_realtime_testref",
      },
    });
    expect(Object.entries(extension.settings)
      .filter(([, settingValue]) => settingValue === "database-secret")
      .map(([settingName]) => settingName))
      .toEqual(["db_password"]);
  });

  test("adds only public asymmetric verification keys to the Realtime tenant", () => {
    const payload = buildRealtimeTenantPayload({
      projectRef: "testref",
      dbHost: "postgres",
      dbPort: "5432",
      dbName: "supa_testref",
      adminDbPassword: "database-secret",
      jwtSecret: "jwt-secret",
      jwtJwks: {
        keys: [
          { kty: "EC", alg: "ES256", kid: "public-es256", crv: "P-256", x: "x", y: "y" },
          { kty: "oct", alg: "HS256", kid: "legacy", k: "symmetric-secret" },
          { kty: "EC", alg: "ES256", kid: "private-es256", crv: "P-256", x: "x", y: "y", d: "private" },
        ],
      },
      slotName: "supabase_realtime_testref",
    });

    expect(payload.tenant.jwt_jwks).toEqual({
      keys: [{
        kty: "EC",
        alg: "ES256",
        kid: "public-es256",
        crv: "P-256",
        x: "x",
        y: "y",
        key_ops: ["verify"],
      }],
    });
    expect(JSON.stringify(payload.tenant.jwt_jwks)).not.toContain("symmetric-secret");
    expect(JSON.stringify(payload.tenant.jwt_jwks)).not.toContain("private");
  });

  test("explicitly revokes an old Realtime JWKS when asymmetric verification is disabled", () => {
    const existingTenant: Record<string, unknown> = {
      jwt_jwks: {
        keys: [{ kty: "EC", alg: "ES256", kid: "old-key", crv: "P-256", x: "x", y: "y" }],
      },
    };
    const disabledPayload = buildRealtimeTenantPayload({
      projectRef: "testref",
      dbHost: "postgres",
      dbPort: "5432",
      dbName: "supa_testref",
      adminDbPassword: "database-secret",
      jwtSecret: "jwt-secret",
      jwtJwks: null,
      slotName: "supabase_realtime_testref",
    });

    // Realtime updates only fields present in the PUT body. An explicit null is
    // therefore required to replace the previously persisted verification set.
    Object.assign(existingTenant, disabledPayload.tenant);
    expect(existingTenant.jwt_jwks).toBeNull();
  });

  test("fails closed when the API or container verification secret drifts", () => {
    expect(() => assertRealtimeSecretAlignment({
      canonicalSecret: "canonical-realtime-secret",
      configuredApiSecret: "stale-api-secret",
    })).toThrow("does not match");
    expect(() => assertRealtimeSecretAlignment({
      canonicalSecret: "canonical-realtime-secret",
      containerApiSecret: "stale-container-secret",
    })).toThrow("does not match");
    expect(() => assertRealtimeSecretAlignment({
      canonicalSecret: "canonical-realtime-secret",
      configuredApiSecret: "canonical-realtime-secret",
      containerApiSecret: "canonical-realtime-secret",
    })).not.toThrow();
  });

  test("fails closed when the required container verification secret is missing or empty", () => {
    for (const containerApiSecret of [undefined, "", "   "]) {
      expect(() => assertRealtimeSecretAlignment({
        canonicalSecret: "canonical-realtime-secret",
        containerApiSecret,
        requireContainerApiSecret: true,
      })).toThrow("container API JWT secret is missing");
    }
  });

  test("the Elixir rollback still requires the container API JWT secret", () => {
    const dir = mkdtempSync(join(tmpdir(), "supacloud-realtime-secret-"));
    try {
      expect(() => validateRealtimeSecretConfiguration(join(dir, "missing.env"), "container"))
        .toThrow("container API JWT secret is missing");
      const emptyFile = join(dir, "empty.env");
      writeFileSync(emptyFile, "OTHER_SECRET=value\n");
      expect(() => validateRealtimeSecretConfiguration(emptyFile, "container"))
        .toThrow("container API JWT secret is missing");
      expect(() => validateRealtimeSecretConfiguration(emptyFile, "rust")).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("registerTenant and updateTenant send the same authoritative payload", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response("{}", { status: 201 });
    }) as typeof fetch;

    const service = new RealtimeService();
    const tenantConfig = {
      projectRef: "testref",
      dbName: "postgres",
      dbPassword: "postgres",
      jwtSecret: "super-secret-jwt-token-with-at-least-32-characters-long",
      projectConfig: {
        auth: {
          oauth_server: {
            jwt_jwks: {
              keys: [{ kty: "EC", kid: "owner-public", alg: "ES256", crv: "P-256", x: "public-x", y: "public-y" }],
            },
          },
        },
      },
    };
    const registered = await service.registerTenant(tenantConfig);
    const updated = await service.updateTenant(tenantConfig);

    expect(registered).toBe(true);
    expect(updated).toBe(true);
    expect(calls).toHaveLength(2);
    const registerBody = JSON.parse(String(calls[0]?.init?.body ?? "{}"));
    const updateBody = JSON.parse(String(calls[1]?.init?.body ?? "{}"));
    expect(updateBody).toEqual(registerBody);
    expect(registerBody.tenant.jwt_jwks.keys).toHaveLength(1);
    const settings = registerBody.tenant.extensions[0].settings;
    expect(settings.ssl_enforced).toBe(false);
    expect(settings.db_user).toBe("supabase_admin");
    expect(settings.db_password).toBe("postgres");
    expect(settings).not.toHaveProperty("db_user_realtime");
    expect(settings).not.toHaveProperty("db_pass_realtime");
    expect(settings.slot_name).toBe("supabase_realtime_testref");
    expect(settings.publication).toBe("supabase_realtime");
    expect(settings.db_pool).toBe(1);
    expect(settings.subcriber_pool_size).toBe(1);
    expect(settings.subs_pool_size).toBe(1);
    expect(registerBody.tenant.jwt_jwks).toEqual({
      keys: [{
        kty: "EC",
        kid: "owner-public",
        alg: "ES256",
        crv: "P-256",
        x: "public-x",
        y: "public-y",
        key_ops: ["verify"],
      }],
    });
  });

  test("reconcile uses the shared authoritative payload builder", () => {
    const reconcileSource = readFileSync(
      join(import.meta.dir, "../../scripts/reconcile-realtime-tenants.ts"),
      "utf8",
    );

    expect(reconcileSource).toContain(
      'import { buildRealtimeTenantPayload } from "../src/services/realtime-tenant-payload"',
    );
    expect(reconcileSource).toContain("return buildRealtimeTenantPayload({");
    expect(reconcileSource).toContain("revealProjectSecrets(freshRow)");
    expect(reconcileSource).toContain("db_password_encrypted");
    expect(reconcileSource).toContain("jwt_secret_encrypted");
    expect(reconcileSource).not.toContain("function tenantPayload(");
  });
});

describe("RealtimeService registration retry", () => {
  test("cancelled tenant writes do not issue requests", async () => {
    let calls = 0;
    globalThis.fetch = (async () => { calls++; return new Response("{}"); }) as typeof fetch;
    const service = new RealtimeService();
    const tenant = { projectRef: "cancelref", dbName: "postgres", dbPassword: "postgres", jwtSecret: "synthetic" };
    const signal = AbortSignal.abort();
    expect(await service.registerTenant(tenant, { signal })).toBe(false);
    expect(await service.updateTenant(tenant, { signal })).toBe(false);
    expect(calls).toBe(0);
  });

  test.each(["registerTenant", "updateTenant"] as const)("%s cancels an in-flight request without replay", async (method) => {
    const controller = new AbortController();
    let calls = 0;
    globalThis.fetch = (async (_url, init) => {
      calls++;
      expect(init?.signal).toBe(controller.signal);
      controller.abort();
      throw new Error("ECONNRESET");
    }) as typeof fetch;
    const service = new RealtimeService();
    const tenant = { projectRef: "cancelref", dbName: "postgres", dbPassword: "postgres", jwtSecret: "synthetic" };
    expect(await service[method](tenant, { signal: controller.signal })).toBe(false);
    expect(calls).toBe(1);
  });

  // Shorten backoff in tests to avoid the default 3s * retries exceeding the 5s unit test timeout
  const origBackoff = process.env.REALTIME_REGISTER_BACKOFF_MS;
  const origAttempts = process.env.REALTIME_REGISTER_MAX_ATTEMPTS;
  beforeEach(() => {
    process.env.REALTIME_REGISTER_BACKOFF_MS = "1";
    process.env.REALTIME_REGISTER_MAX_ATTEMPTS = "5";
  });
  afterEach(() => {
    if (origBackoff === undefined) delete process.env.REALTIME_REGISTER_BACKOFF_MS;
    else process.env.REALTIME_REGISTER_BACKOFF_MS = origBackoff;
    if (origAttempts === undefined) delete process.env.REALTIME_REGISTER_MAX_ATTEMPTS;
    else process.env.REALTIME_REGISTER_MAX_ATTEMPTS = origAttempts;
  });

  test("registerTenant retries on connection error until Realtime container becomes ready", async () => {
    let attempts = 0;
    globalThis.fetch = (async () => {
      attempts++;
      // First 2 attempts simulate container not ready (connection failure); 3rd attempt returns 201 after container starts
      if (attempts < 3) {
        throw new Error("Unable to connect. Is the computer able to access the url?");
      }
      return new Response("{}", { status: 201 });
    }) as typeof fetch;

    const service = new RealtimeService();
    const ok = await service.registerTenant({
      projectRef: "retryref",
      dbName: "postgres",
      dbPassword: "postgres",
      jwtSecret: "super-secret-jwt-token-with-at-least-32-characters-long",
    });

    expect(ok).toBe(true);
    expect(attempts).toBe(3);
  });

  test("registerTenant does not retry on HTTP error responses (e.g. 4xx)", async () => {
    let attempts = 0;
    globalThis.fetch = (async () => {
      attempts++;
      // Logical error: return 400 immediately, should not retry
      return new Response("bad request", { status: 400 });
    }) as typeof fetch;

    const service = new RealtimeService();
    const ok = await service.registerTenant({
      projectRef: "badref",
      dbName: "postgres",
      dbPassword: "postgres",
      jwtSecret: "super-secret-jwt-token-with-at-least-32-characters-long",
    });

    expect(ok).toBe(false);
    expect(attempts).toBe(1);
  });

  test("registerTenant does not log a cluster password echoed by Realtime", async () => {
    const secret = "cluster-secret-value";
    globalThis.fetch = (async () => new Response(JSON.stringify({
      db_password: secret,
      url: `postgres://supabase_admin:${secret}@127.0.0.1:5432/supa_aaa`,
    }), { status: 400 })) as typeof fetch;
    const error = spyOn(logger, "error");
    const service = new RealtimeService();
    const ok = await service.registerTenant({
      projectRef: "badref",
      dbName: "supa_aaa",
      dbPassword: secret,
      jwtSecret: "super-secret-jwt-token-with-at-least-32-characters-long",
    });
    expect(ok).toBe(false);
    expect(JSON.stringify(error.mock.calls)).not.toContain(secret);
    error.mockRestore();
  });
});

describe("PostgreSQL 18+ output_plugin_libraries CDC guardrails", () => {
  test("parses unquoted, multi-quoted, and misquoted GUC identifier lists accurately", () => {
    expect(parsePostgresGucIdentifierList("pgoutput, test_decoding, wal2json")).toEqual([
      "pgoutput",
      "test_decoding",
      "wal2json",
    ]);
    expect(parsePostgresGucIdentifierList('"pgoutput", "test_decoding", "wal2json"')).toEqual([
      "pgoutput",
      "test_decoding",
      "wal2json",
    ]);
    expect(parsePostgresGucIdentifierList('"pgoutput, test_decoding, wal2json"')).toEqual([
      "pgoutput, test_decoding, wal2json",
    ]);
    expect(
      parsePostgresGucIdentifierList('"pgoutput, test_decoding, wal2json"').includes("wal2json"),
    ).toBe(false);
    expect(parsePostgresGucIdentifierList('" wal2json "').includes("wal2json")).toBe(false);
    expect(parsePostgresGucIdentifierList('"wal2json').includes("wal2json")).toBe(false);
  });

  test("normalizes output_plugin_libraries SQL literals without single-string misquoting", () => {
    expect(buildAllowedOutputPluginLibrariesSqlLiterals("pgoutput, test_decoding")).toBe(
      "'pgoutput', 'test_decoding', 'wal2json'",
    );
    expect(buildAllowedOutputPluginLibrariesSqlLiterals('"pgoutput, test_decoding, wal2json"')).toBe(
      "'wal2json'",
    );
    expect(buildAllowedOutputPluginLibrariesSqlLiterals("")).toBe("'wal2json'");
    expect(buildAllowedOutputPluginLibrariesSqlLiterals("pgoutput, custom_decoder")).toBe(
      "'pgoutput', 'custom_decoder', 'wal2json'",
    );
  });

  test("checkCdcPrerequisites and ensureSupabaseAdminReplication repair missing or misquoted wal2json on PG 18+", async () => {
    const appliedLiterals: string[] = [];
    let currentPlugins = '"pgoutput, test_decoding, wal2json"';
    const adapter: RealtimeCdcSqlAdapter = {
      readWalLevel: async () => "logical",
      readOutputPluginLibraries: async () => ({ supported: true, setting: currentPlugins }),
      readSupabaseAdminRole: async () => ({ exists: true, hasReplication: true }),
      createSupabaseAdminRole: async () => undefined,
      grantSupabaseAdminReplication: async () => undefined,
      setOutputPluginLibraries: async (sqlLiterals: string) => {
        appliedLiterals.push(sqlLiterals);
        currentPlugins = sqlLiterals.replaceAll("'", "");
      },
    };

    const service = new RealtimeService();
    const before = await service.checkCdcPrerequisites(adapter);
    expect(before.ok).toBe(false);
    expect(before.checks.wal2jsonOutputPluginAllowed).toBe(false);
    expect(before.messages.some((msg) => msg.includes("output_plugin_libraries"))).toBe(true);

    const ensured = await service.ensureSupabaseAdminReplication(adapter);
    expect(ensured).toEqual({ success: true, changed: true });
    expect(appliedLiterals).toEqual(["'wal2json'"]);

    const after = await service.checkCdcPrerequisites(adapter);
    expect(after.ok).toBe(true);
    expect(after.checks.wal2jsonOutputPluginAllowed).toBe(true);
  });

  test("checkCdcPrerequisites stays compatible with PostgreSQL <= 17 without output_plugin_libraries", async () => {
    const adapter: RealtimeCdcSqlAdapter = {
      readWalLevel: async () => "logical",
      readOutputPluginLibraries: async () => ({ supported: false, setting: null }),
      readSupabaseAdminRole: async () => ({ exists: true, hasReplication: true }),
      createSupabaseAdminRole: async () => undefined,
      grantSupabaseAdminReplication: async () => undefined,
      setOutputPluginLibraries: async () => {
        throw new Error("must not run ALTER SYSTEM on PG <= 17");
      },
    };

    const service = new RealtimeService();
    const status = await service.checkCdcPrerequisites(adapter);
    expect(status.ok).toBe(true);
    expect(status.outputPluginLibraries).toBeNull();
    expect(status.checks.wal2jsonOutputPluginAllowed).toBe(true);

    const ensured = await service.ensureSupabaseAdminReplication(adapter);
    expect(ensured).toEqual({ success: true, changed: false });
  });
});

describe("Realtime in-memory tenant registry reconciliation", () => {
  const originalOwnerRef = config.authRuntimeOwnerRef;

  afterEach(() => {
    config.authRuntimeOwnerRef = originalOwnerRef;
  });

  test("reconcileTenants decrypts sealed secrets, skips existing tenants in onlyMissing mode, and propagates shared-auth owner JWKS", async () => {
    const ownerOidc = await generateOidcJwtKeyMaterial(
      "owner-jwt-secret-at-least-32-characters-long",
    );
    const ownerSealed = sealProjectSecrets({
      db_password: "owner-db-password",
      jwt_secret: "owner-jwt-secret-at-least-32-characters-long",
      anon_key: "anon-owner",
      service_role_key: "service-owner",
    });
    const dependentSealed = sealProjectSecrets({
      db_password: "dependent-db-password",
      jwt_secret: "dependent-jwt-secret-at-least-32-characters-long",
      anon_key: "anon-dependent",
      service_role_key: "service-dependent",
    });

    config.authRuntimeOwnerRef = "ownerref";

    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method || "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, body });
      if (method === "GET" && url.endsWith("/api/tenants")) {
        return Response.json([{ id: "ownerref" }]);
      }
      if (method === "POST" && url.endsWith("/api/tenants")) {
        return new Response("{}", { status: 201 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const service = new RealtimeService();
    const report = await service.reconcileTenants({
      onlyMissing: true,
      loadProjects: async () => [
        {
          ref: "ownerref",
          db_name: "supa_ownerref",
          db_password: null,
          db_password_encrypted: ownerSealed.db_password_encrypted,
          jwt_secret: null,
          jwt_secret_encrypted: ownerSealed.jwt_secret_encrypted,
          config: {
            auth: {
              oauth_server: {
                enabled: true,
                signing_alg: ownerOidc.signing_alg,
                jwt_keys: ownerOidc.jwt_keys,
                jwt_jwks: ownerOidc.jwt_jwks,
              },
            },
          },
        },
        {
          ref: "depproj1",
          db_name: "supa_depproj1",
          db_password: null,
          db_password_encrypted: dependentSealed.db_password_encrypted,
          jwt_secret: null,
          jwt_secret_encrypted: dependentSealed.jwt_secret_encrypted,
          config: {},
        },
      ],
    });

    expect(report).toEqual({
      total: 2,
      created: 1,
      updated: 0,
      skipped: 1,
      gatewayReachable: true,
      failed: [],
    });
    const postCalls = calls.filter((entry) => entry.method === "POST");
    expect(postCalls).toHaveLength(1);
    const postedBody = postCalls[0]?.body as {
      tenant: { external_id: string; jwt_secret: string; jwt_jwks: { keys: Array<{ kid?: string }> } | null };
    };
    expect(postedBody.tenant.external_id).toBe("depproj1");
    expect(postedBody.tenant.jwt_secret).toBe("dependent-jwt-secret-at-least-32-characters-long");
    expect(postedBody.tenant.jwt_jwks?.keys).toHaveLength(1);
    expect(postedBody.tenant.jwt_jwks?.keys[0]?.kid).toBe(ownerOidc.key_id);
    config.authRuntimeOwnerRef = "";
  });

  test("shared-auth fails closed when the owner configuration is missing", () => {
    expect(() => resolveRealtimeProjectJwtJwks({
      projectRef: "dep",
      jwtSecret: "dependent-jwt-secret-at-least-32-characters",
      projectConfig: {},
      ownerProjectRef: "owner",
      ownerConfig: undefined,
    })).toThrow("Shared-auth owner configuration is unavailable");
  });

  test("reconcile isolates corrupt project ciphertext and skips non-active projects", async () => {
    config.authRuntimeOwnerRef = "";
    const sealed = sealProjectSecrets({
      db_password: "good-db-password",
      jwt_secret: "good-jwt-secret-at-least-32-characters-long",
      anon_key: "anon",
      service_role_key: "service",
    });
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if ((init?.method || "GET") === "GET" && url.endsWith("/api/tenants")) {
        return Response.json([]);
      }
      return new Response("{}", { status: 201 });
    }) as unknown as typeof fetch;
    const corruptedCiphertext = `${sealed.db_password_encrypted.slice(0, -6)}AAAAAA`;
    const service = new RealtimeService();
    const report = await service.reconcileTenants({
      onlyMissing: true,
      loadProjects: async () => [
        {
          ref: "badref",
          db_name: "supa_badref",
          db_password: null,
          db_password_encrypted: corruptedCiphertext,
          jwt_secret: null,
          jwt_secret_encrypted: sealed.jwt_secret_encrypted,
          status: "active",
        },
        {
          ref: "goodref",
          db_name: "supa_goodref",
          db_password: null,
          db_password_encrypted: sealed.db_password_encrypted,
          jwt_secret: null,
          jwt_secret_encrypted: sealed.jwt_secret_encrypted,
          status: "active",
        },
        {
          ref: "pausedref",
          db_name: "supa_pausedref",
          db_password: "db-password",
          jwt_secret: "jwt-secret-paused-at-least-32-chars",
          status: "paused",
        },
      ],
    });
    expect(report.total).toBe(2);
    expect(report.created).toBe(1);
    expect(report.skipped).toBe(0);
    expect(report.failed.map((entry) => entry.ref)).toContain("badref");
  });

  test("waitForReady retries initial connection errors and updates/creates tenants authoritatively", async () => {
    const origInterval = process.env.REALTIME_RECONCILE_READY_INTERVAL_MS;
    process.env.REALTIME_RECONCILE_READY_INTERVAL_MS = "1";
    try {
      let listAttempts = 0;
      const methods: string[] = [];
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method || "GET";
        methods.push(`${method} ${new URL(url).pathname}`);
        if (method === "GET" && url.endsWith("/api/tenants")) {
          listAttempts += 1;
          if (listAttempts < 2) {
            throw new Error("ECONNREFUSED");
          }
          return Response.json({ data: [{ external_id: "existingref" }] });
        }
        return new Response("{}", { status: 200 });
      }) as typeof fetch;

      const service = new RealtimeService();
      const report = await service.reconcileTenants({
        waitForReady: true,
        loadProjects: async () => [
          {
            ref: "existingref",
            db_name: "supa_existingref",
            db_password: "db-password-1",
            jwt_secret: "jwt-secret-existing-at-least-32-chars",
          },
          {
            ref: "missingref",
            db_name: "supa_missingref",
            db_password: "db-password-2",
            jwt_secret: "jwt-secret-missing-at-least-32-chars",
          },
        ],
      });

      expect(report).toEqual({
        total: 2,
        created: 1,
        updated: 1,
        skipped: 0,
        gatewayReachable: true,
        failed: [],
      });
      expect(listAttempts).toBe(2);
      expect(methods).toContain("PUT /api/tenants/existingref");
      expect(methods).toContain("POST /api/tenants");
    } finally {
      if (origInterval === undefined) delete process.env.REALTIME_RECONCILE_READY_INTERVAL_MS;
      else process.env.REALTIME_RECONCILE_READY_INTERVAL_MS = origInterval;
    }
  });

  test("systemd unit, CLI parser, gateway health check, and platform service restart wire Realtime reconciliation", async () => {
    expect(parseRealtimeReconcileCliArgs(["--only-missing", "--json"])).toEqual({
      onlyMissing: true,
      json: true,
    });
    expect(() => parseRealtimeReconcileCliArgs(["--unknown"])).toThrow("Unknown argument");

    const unitText = readFileSync(
      join(import.meta.dir, "../../../../infrastructure/systemd/supacloud-realtime-gateway.service"),
      "utf8",
    );
    expect(unitText).toContain("ExecStartPost=-/bin/sh -ec");
    expect(unitText).toContain("/usr/local/bin/supacloud realtime reconcile");

    let realtimeReconcileCount = 0;
    const receipt = await controlPlatformService("realtime", "restart", {
      runCommand: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      reconcileRealtimeTenants: async () => {
        realtimeReconcileCount += 1;
      },
    });
    expect(receipt.success).toBe(true);
    expect(realtimeReconcileCount).toBe(1);

    globalThis.fetch = (async () => Response.json({})) as typeof fetch;
    resetGatewayHealthState();
    let healthRealtimeChecks = 0;
    await runGatewayHealthCheck({
      reconcileAll: async () => ({
        tenants: { success: true, updated: 1, errors: [] },
        hostedAuth: { success: true },
        frontends: { total: 0, configured: 0, skipped: 0, errors: [] },
      }),
      reconcileRealtime: async () => {
        healthRealtimeChecks += 1;
      },
    });
    await runGatewayHealthCheck({
      reconcileAll: async () => ({
        tenants: { success: true, updated: 1, errors: [] },
        hostedAuth: { success: true },
        frontends: { total: 0, configured: 0, skipped: 0, errors: [] },
      }),
      reconcileRealtime: async () => {
        healthRealtimeChecks += 1;
      },
    });
    expect(healthRealtimeChecks).toBe(2);
  });
});
