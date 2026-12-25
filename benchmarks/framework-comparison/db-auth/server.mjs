import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { SignJWT, decodeJwt, errors as joseErrors, importJWK, jwtVerify } from "jose";
import pg from "pg";
import {
  AUTH_AUDIENCE,
  AUTH_CLIENT_ID,
  AUTH_ISSUER,
  AUTH_JWKS_URL,
  AUTH_PROJECT_ID,
  DB_POOL_MAX,
  signBenchAccessToken,
  verifyPasswordAsync,
} from "./shared.mjs";

const HOST = "127.0.0.1";
const args = new Map();
for (let index = 2; index < process.argv.length; index += 2) {
  args.set(process.argv[index], process.argv[index + 1]);
}

const adapter = args.get("--adapter");
const port = Number(args.get("--port"));
if (!adapter || !Number.isInteger(port) || port < 1 || port > 65_535) {
  throw new Error("Usage: db-auth/server.mjs --adapter <name> --port <port>");
}

const databaseUrl = process.env.DATABASE_URL;
const privateJwkRaw = process.env.BENCH_JWT_PRIVATE_JWK;
const publicJwkRaw = process.env.BENCH_JWT_PUBLIC_JWK;
if (!databaseUrl || !privateJwkRaw || !publicJwkRaw) {
  throw new Error("Missing DATABASE_URL, BENCH_JWT_PRIVATE_JWK, or BENCH_JWT_PUBLIC_JWK");
}

const signingKey = await importJWK(JSON.parse(privateJwkRaw), "ES256");
const verifyKey = await importJWK(JSON.parse(publicJwkRaw), "ES256");

const benchmarkDependencies = JSON.parse(
  await readFile(new URL("../package.json", import.meta.url), "utf8"),
).dependencies;
const supacloudCoreVersion = async () =>
  process.env.SUPACLOUD_CORE_VERSION
  ?? JSON.parse(await readFile(new URL("../../../packages/host/package.json", import.meta.url), "utf8")).version;

const packageVersions = {
  ...(adapter === "elysia-native-contract-bun" ? { elysia: benchmarkDependencies.elysia } : {}),
  ...(adapter === "supacloud-bun-native-aot" ? { supacloudCore: await supacloudCoreVersion() } : {}),
  ...(adapter === "hono-bun" ? { hono: benchmarkDependencies.hono } : {}),
  ...(adapter === "express" ? { express: benchmarkDependencies.express } : {}),
  ...(adapter === "fastify" ? { fastify: benchmarkDependencies.fastify } : {}),
  ...(adapter === "nestjs-node" ? { nest: benchmarkDependencies["@nestjs/core"], nestAdapter: "@nestjs/platform-node" } : {}),
};

class HttpStatusError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function extractBearer(authHeader) {
  if (!authHeader || typeof authHeader !== "string") return null;
  const match = authHeader.match(/^Bearer ([^\s]+)$/i);
  const token = match?.[1];
  if (!token || token.length > 16_384) return null;
  return token;
}

async function verifyBearerClaims(authHeader) {
  const token = extractBearer(authHeader);
  if (!token) throw new HttpStatusError(401, "AUTHENTICATION_REQUIRED", "Missing bearer token");
  try {
    const { payload } = await jwtVerify(token, verifyKey, {
      issuer: AUTH_ISSUER,
      audience: AUTH_AUDIENCE,
      algorithms: ["ES256"],
      requiredClaims: ["sub", "exp", "iat"],
    });
    if (
      typeof payload.sub !== "string"
      || !payload.sub.trim()
      || payload.client_id !== AUTH_CLIENT_ID
      || payload.role !== "authenticated"
      || typeof payload.sid !== "string"
      || !payload.sid.trim()
    ) {
      throw new HttpStatusError(401, "AUTHENTICATION_REQUIRED", "Invalid token claims");
    }
    return { userId: payload.sub, sessionId: payload.sid };
  } catch (err) {
    if (err instanceof HttpStatusError) throw err;
    if (
      err instanceof joseErrors.JOSEError
      || (err && typeof err === "object" && "code" in err && String(err.code).startsWith("ERR_J"))
    ) {
      throw new HttpStatusError(401, "AUTHENTICATION_REQUIRED", "Invalid bearer token");
    }
    throw new HttpStatusError(401, "AUTHENTICATION_REQUIRED", "Token verification failed");
  }
}

function makeTypeBoxContracts(Type) {
  return {
    loginBody: Type.Object({
      email: Type.String({ minLength: 5, maxLength: 128 }),
      password: Type.String({ minLength: 8, maxLength: 128 }),
    }),
    profileBody: Type.Object({
      displayName: Type.String({ minLength: 2, maxLength: 64 }),
    }),
  };
}

function createNodePgRepository() {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: DB_POOL_MAX });
  return {
    pool,
    async authenticateAndLoadSession(authHeader, requiredPermission) {
      const { userId, sessionId } = await verifyBearerClaims(authHeader);
      const res = await pool.query({
        name: "stmt_auth_session_join_v1",
        text: `SELECT u.id, u.email, u.display_name, u.tenant_id, u.role, u.permissions
               FROM auth_sessions s
               INNER JOIN auth_users u ON u.id = s.user_id
               WHERE s.id = $1 AND s.user_id = $2 AND s.revoked_at IS NULL AND s.expires_at > NOW() AND u.is_active = TRUE
               LIMIT 1`,
        values: [sessionId, userId],
      });
      const row = res.rows[0];
      if (!row) {
        throw new HttpStatusError(403, "APPLICATION_ACCESS_DENIED", "Session revoked or inactive");
      }
      if (requiredPermission && (!Array.isArray(row.permissions) || !row.permissions.includes(requiredPermission))) {
        throw new HttpStatusError(403, "FORBIDDEN", "Insufficient permissions");
      }
      return row;
    },
    async login(body) {
      const res = await pool.query({
        name: "stmt_auth_login_lookup_v1",
        text: `SELECT id, email, password_salt, password_hash, tenant_id, role, is_active
               FROM auth_users WHERE email = $1 LIMIT 1`,
        values: [body.email],
      });
      const user = res.rows[0];
      if (!user) throw new HttpStatusError(401, "INVALID_CREDENTIALS", "Invalid credentials");
      const ok = await verifyPasswordAsync(body.password, user.password_salt, user.password_hash);
      if (!ok) throw new HttpStatusError(401, "INVALID_CREDENTIALS", "Invalid credentials");
      if (!user.is_active) throw new HttpStatusError(403, "ACCOUNT_DISABLED", "Account disabled");

      const sessionId = `sess_login_${randomUUID()}`;
      await pool.query({
        name: "stmt_auth_login_insert_v1",
        text: `INSERT INTO auth_sessions (id, user_id, tenant_id, client_id, expires_at)
               VALUES ($1, $2, $3, $4, NOW() + INTERVAL '1 hour')`,
        values: [sessionId, user.id, user.tenant_id, AUTH_CLIENT_ID],
      });
      const accessToken = await signBenchAccessToken(signingKey, { userId: user.id, sessionId }, 3600);
      return {
        ok: true,
        userId: user.id,
        tenantId: user.tenant_id,
        role: user.role,
        tokenType: "Bearer",
        accessToken,
      };
    },
    async updateProfile(userId, displayName) {
      const res = await pool.query({
        name: "stmt_auth_profile_update_v1",
        text: `UPDATE auth_users
               SET display_name = $1, updated_at = NOW()
               WHERE id = $2 AND is_active = TRUE
               RETURNING id, email, display_name, tenant_id, role`,
        values: [displayName, userId],
      });
      const updated = res.rows[0];
      if (!updated) throw new HttpStatusError(403, "USER_INACTIVE", "User inactive");
      return {
        ok: true,
        id: updated.id,
        email: updated.email,
        displayName: updated.display_name,
        tenantId: updated.tenant_id,
        role: updated.role,
      };
    },
  };
}

function createBunSqlRepository(sql) {
  return {
    async authenticateAndLoadSession(authHeader, requiredPermission) {
      const { userId, sessionId } = await verifyBearerClaims(authHeader);
      const rows = await sql`
        SELECT u.id, u.email, u.display_name, u.tenant_id, u.role, u.permissions
        FROM auth_sessions s
        INNER JOIN auth_users u ON u.id = s.user_id
        WHERE s.id = ${sessionId}
          AND s.user_id = ${userId}
          AND s.revoked_at IS NULL
          AND s.expires_at > NOW()
          AND u.is_active = TRUE
        LIMIT 1
      `;
      const row = rows[0];
      if (!row) {
        throw new HttpStatusError(403, "APPLICATION_ACCESS_DENIED", "Session revoked or inactive");
      }
      if (requiredPermission && (!Array.isArray(row.permissions) || !row.permissions.includes(requiredPermission))) {
        throw new HttpStatusError(403, "FORBIDDEN", "Insufficient permissions");
      }
      return row;
    },
    async login(body) {
      const rows = await sql`
        SELECT id, email, password_salt, password_hash, tenant_id, role, is_active
        FROM auth_users
        WHERE email = ${body.email}
        LIMIT 1
      `;
      const user = rows[0];
      if (!user) throw new HttpStatusError(401, "INVALID_CREDENTIALS", "Invalid credentials");
      const ok = await verifyPasswordAsync(body.password, user.password_salt, user.password_hash);
      if (!ok) throw new HttpStatusError(401, "INVALID_CREDENTIALS", "Invalid credentials");
      if (!user.is_active) throw new HttpStatusError(403, "ACCOUNT_DISABLED", "Account disabled");

      const sessionId = `sess_login_${randomUUID()}`;
      await sql`
        INSERT INTO auth_sessions (id, user_id, tenant_id, client_id, expires_at)
        VALUES (${sessionId}, ${user.id}, ${user.tenant_id}, ${AUTH_CLIENT_ID}, NOW() + INTERVAL '1 hour')
      `;
      const nowSec = Math.floor(Date.now() / 1000);
      const accessToken = await new SignJWT({
        client_id: AUTH_CLIENT_ID,
        role: "authenticated",
        sid: sessionId,
      })
        .setProtectedHeader({ alg: "ES256", kid: "bench-es256-k1", typ: "JWT" })
        .setIssuer(AUTH_ISSUER)
        .setAudience(AUTH_AUDIENCE)
        .setSubject(user.id)
        .setIssuedAt(nowSec - 5)
        .setExpirationTime(nowSec + 3600)
        .sign(signingKey);
      return {
        ok: true,
        userId: user.id,
        tenantId: user.tenant_id,
        role: user.role,
        tokenType: "Bearer",
        accessToken,
      };
    },
    async updateProfile(userId, displayName) {
      const rows = await sql`
        UPDATE auth_users
        SET display_name = ${displayName}, updated_at = NOW()
        WHERE id = ${userId} AND is_active = TRUE
        RETURNING id, email, display_name, tenant_id, role
      `;
      const updated = rows[0];
      if (!updated) throw new HttpStatusError(403, "USER_INACTIVE", "User inactive");
      return {
        ok: true,
        id: updated.id,
        email: updated.email,
        displayName: updated.display_name,
        tenantId: updated.tenant_id,
        role: updated.role,
      };
    },
  };
}

async function startSupaCloudBunNativeHost() {
  const [
    { createBunSqlHost },
    { ApplicationError, createBunNativeApplication, createSupAuthRequestContext },
    { configureSupaCloudAuthService },
    { createCompiledModules },
  ] = await Promise.all([
    import("@supacloud/db/bun"),
    import("@supacloud/host"),
    import("./controller.ts"),
    import("./generated/application.ts"),
  ]);

  const sqlHost = createBunSqlHost({ max: DB_POOL_MAX, prepare: true });
  configureSupaCloudAuthService({
    sql: sqlHost.pool,
    signingKey,
    issuer: AUTH_ISSUER,
    audience: AUTH_AUDIENCE,
    clientId: AUTH_CLIENT_ID,
  });

  const supAuthContext = createSupAuthRequestContext({
    issuer: AUTH_ISSUER,
    audience: AUTH_AUDIENCE,
    clientId: AUTH_CLIENT_ID,
    projectId: AUTH_PROJECT_ID,
    jwksUrl: AUTH_JWKS_URL,
    algorithms: ["ES256"],
    keyResolver: () => verifyKey,
    resolveAccess: async (identity) => {
      const rawToken = identity.accessToken;
      if (!rawToken) return null;
      const decoded = decodeJwt(rawToken);
      const sessionId = typeof decoded.sid === "string" ? decoded.sid : "";
      if (!sessionId) return null;
      const rows = await sqlHost.pool`
        SELECT s.tenant_id, u.permissions
        FROM auth_sessions s
        INNER JOIN auth_users u ON u.id = s.user_id
        WHERE s.id = ${sessionId}
          AND s.user_id = ${identity.subject}
          AND s.revoked_at IS NULL
          AND s.expires_at > NOW()
          AND u.is_active = TRUE
        LIMIT 1
      `;
      const row = rows[0];
      if (!row) return null;
      return {
        projectId: AUTH_PROJECT_ID,
        tenantId: row.tenant_id,
        permissions: row.permissions,
      };
    },
  });

  const PUBLIC_PATHS = new Set(["/auth/login"]);
  const app = createBunNativeApplication({
    modules: createCompiledModules(),
    requireStaticValidators: true,
    requestContext: (request) => {
      const url = request.url;
      const pathStart = url.indexOf("/", url.indexOf("://") + 3);
      const qIdx = url.indexOf("?", pathStart);
      const pathname = pathStart === -1 ? "/" : (qIdx === -1 ? url.slice(pathStart) : url.slice(pathStart, qIdx));
      if (PUBLIC_PATHS.has(pathname)) return undefined;
      return supAuthContext(request);
    },
    authorizeRoute: (authCtx) => {
      const ctx = authCtx.requestContext;
      if (!ctx?.identity?.authenticated) {
        throw new ApplicationError("Authentication required", { status: 401, code: "AUTHENTICATION_REQUIRED" });
      }
      if (authCtx.auth === "permission" && authCtx.permission && !ctx.access.permissions.includes(authCtx.permission)) {
        throw new ApplicationError("Insufficient permissions", { status: 403, code: "FORBIDDEN" });
      }
    },
  });
  await app.initialize();
  const server = app.start({ hostname: HOST, port });
  return {
    runtime: `bun ${Bun.version}`,
    close: async () => {
      await server.stop(true);
      await app.destroy();
      await sqlHost.close();
    },
  };
}

async function startElysiaBun() {
  const [{ Elysia, t }, { SQL }] = await Promise.all([import("elysia"), import("bun")]);
  const sql = new SQL({ url: databaseUrl, max: DB_POOL_MAX, prepare: true });
  const repo = createBunSqlRepository(sql);

  const app = new Elysia()
    .onError(({ error, set }) => {
      if (error instanceof HttpStatusError) {
        set.status = error.status;
        return { error: error.message, code: error.code };
      }
    })
    .post(
      "/auth/login",
      {
        body: t.Object({
          email: t.String({ minLength: 5, maxLength: 128 }),
          password: t.String({ minLength: 8, maxLength: 128 }),
        }),
      },
      ({ body }) => repo.login(body),
    )
    .get("/auth/me", async ({ request }) => {
      const row = await repo.authenticateAndLoadSession(request.headers.get("authorization"), undefined);
      return {
        ok: true,
        id: row.id,
        email: row.email,
        displayName: row.display_name,
        tenantId: row.tenant_id,
        role: row.role,
      };
    })
    .post(
      "/auth/profile",
      {
        body: t.Object({
          displayName: t.String({ minLength: 2, maxLength: 64 }),
        }),
      },
      async ({ request, body }) => {
        const row = await repo.authenticateAndLoadSession(request.headers.get("authorization"), "profile:write");
        return repo.updateProfile(row.id, body.displayName);
      },
    );

  const server = Bun.serve({ hostname: HOST, port, fetch: app.fetch });
  return {
    runtime: `bun ${Bun.version}`,
    close: async () => {
      server.stop(true);
      await sql.close();
    },
  };
}

async function startHonoBun() {
  const [{ Hono }, { Type }, { Compile }, { SQL }] = await Promise.all([
    import("hono"),
    import("typebox"),
    import("typebox/compile"),
    import("bun"),
  ]);
  const contracts = makeTypeBoxContracts(Type);
  const checkLogin = Compile(contracts.loginBody);
  const checkProfile = Compile(contracts.profileBody);
  const sql = new SQL({ url: databaseUrl, max: DB_POOL_MAX, prepare: true });
  const repo = createBunSqlRepository(sql);

  const app = new Hono();
  app.onError((err, c) => {
    if (err instanceof HttpStatusError) {
      return c.json({ error: err.message, code: err.code }, err.status);
    }
    return c.json({ error: "Internal error" }, 500);
  });

  app.post("/auth/login", async (c) => {
    let body;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON" }, 400);
    }
    if (!checkLogin.Check(body)) return c.json({ error: "Validation failed" }, 422);
    return c.json(await repo.login(body));
  });

  app.get("/auth/me", async (c) => {
    const row = await repo.authenticateAndLoadSession(c.req.header("authorization"), undefined);
    return c.json({
      ok: true,
      id: row.id,
      email: row.email,
      displayName: row.display_name,
      tenantId: row.tenant_id,
      role: row.role,
    });
  });

  app.post("/auth/profile", async (c) => {
    const row = await repo.authenticateAndLoadSession(c.req.header("authorization"), "profile:write");
    let body;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON" }, 400);
    }
    if (!checkProfile.Check(body)) return c.json({ error: "Validation failed" }, 422);
    return c.json(await repo.updateProfile(row.id, body.displayName));
  });

  const server = Bun.serve({ hostname: HOST, port, fetch: app.fetch });
  return {
    runtime: `bun ${Bun.version}`,
    close: async () => {
      server.stop(true);
      await sql.close();
    },
  };
}

async function startFastify() {
  const [{ default: Fastify }, { Type }] = await Promise.all([import("fastify"), import("typebox")]);
  const contracts = makeTypeBoxContracts(Type);
  const repo = createNodePgRepository();
  const app = Fastify({ logger: false, ajv: { customOptions: { coerceTypes: false } } });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof HttpStatusError) {
      return reply.status(error.status).send({ error: error.message, code: error.code });
    }
    if (error.validation) {
      return reply.status(422).send({ error: "Validation failed" });
    }
    if (error.statusCode && error.statusCode >= 400 && error.statusCode < 500) {
      return reply.status(error.statusCode).send({ error: error.message });
    }
    return reply.status(500).send({ error: "Internal error" });
  });

  app.post("/auth/login", { schema: { body: contracts.loginBody } }, async (request) => repo.login(request.body));
  app.get("/auth/me", async (request) => {
    const row = await repo.authenticateAndLoadSession(request.headers.authorization, undefined);
    return {
      ok: true,
      id: row.id,
      email: row.email,
      displayName: row.display_name,
      tenantId: row.tenant_id,
      role: row.role,
    };
  });
  app.post("/auth/profile", { schema: { body: contracts.profileBody } }, async (request) => {
    const row = await repo.authenticateAndLoadSession(request.headers.authorization, "profile:write");
    return repo.updateProfile(row.id, request.body.displayName);
  });

  await app.listen({ port, host: HOST });
  return {
    runtime: `node ${process.versions.node}`,
    close: async () => {
      await app.close();
      await repo.pool.end();
    },
  };
}

async function startExpress() {
  const [{ default: express }, { Type }, { Value }] = await Promise.all([
    import("express"),
    import("typebox"),
    import("typebox/value"),
  ]);
  const contracts = makeTypeBoxContracts(Type);
  const repo = createNodePgRepository();
  const app = express();
  app.use(express.json());

  app.post("/auth/login", async (req, res, next) => {
    try {
      if (!Value.Check(contracts.loginBody, req.body)) {
        return res.status(422).json({ error: "Validation failed" });
      }
      return res.json(await repo.login(req.body));
    } catch (err) {
      return next(err);
    }
  });

  app.get("/auth/me", async (req, res, next) => {
    try {
      const row = await repo.authenticateAndLoadSession(req.headers.authorization, undefined);
      return res.json({
        ok: true,
        id: row.id,
        email: row.email,
        displayName: row.display_name,
        tenantId: row.tenant_id,
        role: row.role,
      });
    } catch (err) {
      return next(err);
    }
  });

  app.post("/auth/profile", async (req, res, next) => {
    try {
      const row = await repo.authenticateAndLoadSession(req.headers.authorization, "profile:write");
      if (!Value.Check(contracts.profileBody, req.body)) {
        return res.status(422).json({ error: "Validation failed" });
      }
      return res.json(await repo.updateProfile(row.id, req.body.displayName));
    } catch (err) {
      return next(err);
    }
  });

  app.use((err, _req, res, _next) => {
    if (err instanceof HttpStatusError) {
      return res.status(err.status).json({ error: err.message, code: err.code });
    }
    if (err && err.type === "entity.parse.failed") {
      return res.status(400).json({ error: "Invalid JSON" });
    }
    return res.status(500).json({ error: "Internal error" });
  });

  const server = await new Promise((resolve, reject) => {
    const srv = app.listen(port, HOST, () => resolve(srv));
    srv.once("error", reject);
  });
  return {
    runtime: `node ${process.versions.node}`,
    close: async () => {
      await new Promise((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
      await repo.pool.end();
    },
  };
}

function methodDecorator(decorator, target, key) {
  decorator(target, key, Object.getOwnPropertyDescriptor(target, key));
}

async function startNestNode() {
  const [{ NestFactory }, common, { NodeAdapter }, { Type }, { Value }] = await Promise.all([
    import("@nestjs/core"),
    import("@nestjs/common"),
    import("@nestjs/platform-node"),
    import("typebox"),
    import("typebox/value"),
  ]);
  const { Body, Controller, Get, Headers, HttpCode, HttpException, Module, Post } = common;
  const contracts = makeTypeBoxContracts(Type);
  const repo = createNodePgRepository();

  const wrapErr = async (fn) => {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof HttpStatusError) {
        throw new HttpException({ error: err.message, code: err.code }, err.status);
      }
      if (err instanceof HttpException) throw err;
      throw new HttpException({ error: "Internal error" }, 500);
    }
  };

  class TypeBoxPipe {
    constructor(schema) {
      this.schema = schema;
    }
    transform(value) {
      if (!Value.Check(this.schema, value)) {
        throw new HttpException({ error: "Validation failed" }, 422);
      }
      return value;
    }
  }

  class NestAuthController {
    login(body) {
      return wrapErr(() => repo.login(body));
    }
    me(authorization) {
      return wrapErr(async () => {
        const row = await repo.authenticateAndLoadSession(authorization, undefined);
        return {
          ok: true,
          id: row.id,
          email: row.email,
          displayName: row.display_name,
          tenantId: row.tenant_id,
          role: row.role,
        };
      });
    }
    updateProfile(body, authorization) {
      return wrapErr(async () => {
        const row = await repo.authenticateAndLoadSession(authorization, "profile:write");
        return repo.updateProfile(row.id, body.displayName);
      });
    }
  }

  Controller("/auth")(NestAuthController);
  methodDecorator(Post("/login"), NestAuthController.prototype, "login");
  methodDecorator(HttpCode(200), NestAuthController.prototype, "login");
  Body(new TypeBoxPipe(contracts.loginBody))(NestAuthController.prototype, "login", 0);

  methodDecorator(Get("/me"), NestAuthController.prototype, "me");
  Headers("authorization")(NestAuthController.prototype, "me", 0);

  methodDecorator(Post("/profile"), NestAuthController.prototype, "updateProfile");
  methodDecorator(HttpCode(200), NestAuthController.prototype, "updateProfile");
  Body(new TypeBoxPipe(contracts.profileBody))(NestAuthController.prototype, "updateProfile", 0);
  Headers("authorization")(NestAuthController.prototype, "updateProfile", 1);

  class NestAuthModule {}
  Module({ controllers: [NestAuthController] })(NestAuthModule);

  const app = await NestFactory.create(NestAuthModule, new NodeAdapter(), { logger: false });
  await app.listen(port, HOST);
  return {
    runtime: `node ${process.versions.node}`,
    close: async () => {
      await app.close();
      await repo.pool.end();
    },
  };
}

const starters = {
  "supacloud-bun-native-aot": startSupaCloudBunNativeHost,
  "elysia-native-contract-bun": startElysiaBun,
  "hono-bun": startHonoBun,
  fastify: startFastify,
  "nestjs-node": startNestNode,
  express: startExpress,
};

const start = starters[adapter];
if (!start) throw new Error(`Unknown db-auth adapter: ${adapter}`);

const server = await start();
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  try {
    await server.close();
  } finally {
    process.exit(0);
  }
}
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
console.log(JSON.stringify({ event: "ready", adapter, runtime: server.runtime, packageVersions }));
