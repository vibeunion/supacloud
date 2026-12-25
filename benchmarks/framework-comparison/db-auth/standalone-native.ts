import { createBunSqlHost } from "@supacloud/db/bun";
import {
  ApplicationError,
  createBunNativeApplication,
  createSupAuthRequestContext,
  type BunNativeRouteAuthContext,
  type SupAuthRequestContext,
} from "@supacloud/host";
import { decodeJwt, importJWK, type JWK } from "jose";
import { configureSupaCloudAuthService } from "./controller.ts";
import { createCompiledModules } from "./generated/application.ts";

const HOST = "127.0.0.1";
const AUTH_ISSUER = "https://auth.supacloud.internal";
const AUTH_AUDIENCE = "supacloud-api";
const AUTH_CLIENT_ID = "supacloud-web";
const AUTH_PROJECT_ID = "proj_bench_01";
const AUTH_JWKS_URL = "https://auth.supacloud.internal/.well-known/jwks.json";

const args = new Map<string, string>();
for (let index = 2; index < process.argv.length; index += 2) {
  const key = process.argv[index];
  const value = process.argv[index + 1];
  if (key && value) args.set(key, value);
}

const port = Number(args.get("--port"));
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  throw new Error("Usage: standalone-native --port <port>");
}

const adapterLabel = args.get("--label") ?? "supacloud-bun-native-compiled";
const privateJwkRaw = process.env["BENCH_JWT_PRIVATE_JWK"];
const publicJwkRaw = process.env["BENCH_JWT_PUBLIC_JWK"];
if (!privateJwkRaw || !publicJwkRaw) {
  throw new Error("Missing BENCH_JWT_PRIVATE_JWK or BENCH_JWT_PUBLIC_JWK");
}

const signingKey = await importJWK(JSON.parse(privateJwkRaw) as JWK, "ES256");
const verifyKey = await importJWK(JSON.parse(publicJwkRaw) as JWK, "ES256");

const sqlHost = createBunSqlHost({
  max: 32,
  prepare: true,
});

configureSupaCloudAuthService({
  sql: sqlHost.pool,
  signingKey,
  issuer: AUTH_ISSUER,
  audience: AUTH_AUDIENCE,
  clientId: AUTH_CLIENT_ID,
});

interface DbSessionAccessRow {
  readonly tenant_id: string;
  readonly permissions: readonly string[];
}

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
    const sessionId = typeof decoded["sid"] === "string" ? decoded["sid"] : "";
    if (!sessionId) return null;
    const rows = (await sqlHost.pool`
      SELECT s.tenant_id, u.permissions
      FROM auth_sessions s
      INNER JOIN auth_users u ON u.id = s.user_id
      WHERE s.id = ${sessionId}
        AND s.user_id = ${identity.subject}
        AND s.revoked_at IS NULL
        AND s.expires_at > NOW()
        AND u.is_active = TRUE
      LIMIT 1
    `) as DbSessionAccessRow[];
    const row = rows[0];
    if (!row) return null;
    return {
      projectId: AUTH_PROJECT_ID,
      tenantId: row.tenant_id,
      permissions: row.permissions,
    };
  },
});

const PUBLIC_AUTH_PATHS = new Set<string>(["/auth/login"]);

const authorizeRoute = (authCtx: BunNativeRouteAuthContext): void => {
  const ctx = authCtx.requestContext as SupAuthRequestContext | undefined;
  if (!ctx?.identity?.authenticated) {
    throw new ApplicationError("Authentication required", { status: 401, code: "AUTHENTICATION_REQUIRED" });
  }
  if (authCtx.auth === "permission" && authCtx.permission) {
    if (!ctx.access.permissions.includes(authCtx.permission)) {
      throw new ApplicationError("Insufficient permissions", { status: 403, code: "FORBIDDEN" });
    }
  }
};

const app = createBunNativeApplication({
  modules: createCompiledModules(),
  requireStaticValidators: true,
  requestContext: (request) => {
    const url = request.url;
    const pathStart = url.indexOf("/", url.indexOf("://") + 3);
    const qIdx = url.indexOf("?", pathStart);
    const pathname = pathStart === -1 ? "/" : (qIdx === -1 ? url.slice(pathStart) : url.slice(pathStart, qIdx));
    if (PUBLIC_AUTH_PATHS.has(pathname)) {
      return undefined;
    }
    return supAuthContext(request);
  },
  authorizeRoute,
});

await app.initialize();
const server = app.start({ hostname: HOST, port });

let closing = false;
async function shutdown(): Promise<void> {
  if (closing) return;
  closing = true;
  try {
    await server.stop(true);
    await app.destroy();
    await sqlHost.close();
  } finally {
    process.exit(0);
  }
}

process.once("SIGTERM", () => { void shutdown(); });
process.once("SIGINT", () => { void shutdown(); });

console.log(JSON.stringify({
  event: "ready",
  adapter: adapterLabel,
  runtime: `bun ${Bun.version} (standalone)`,
  packageVersions: {
    supacloudCore: process.env["SUPACLOUD_CORE_VERSION"] ?? "workspace",
  },
}));
