import { createHmac } from "node:crypto";
import { PgliteTestDatabase } from "../../packages/testing/src/pglite-harness";
import { createPgliteModelBridgeHandler } from "./pglite-model-bridge";

export interface PgliteEvalBackendOptions {
  readonly host?: string;
  readonly dataDir?: string;
  readonly runtimeMode?: "permissive" | "strict";
  readonly modelBridgeToken?: string;
  readonly devPersonaPermissions?: readonly string[];
  readonly log?: (msg: string) => void;
}

export interface PgliteEvalBackend {
  readonly db: PgliteTestDatabase;
  readonly anonKey: string;
  readonly serviceRoleKey: string;
  readonly fetch: typeof fetch;
  close(): Promise<void>;
}

function base64url(input: Buffer | string): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buf.toString("base64").replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function signHs256Jwt(claims: Record<string, unknown>, secret: string): string {
  const header = base64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = base64url(JSON.stringify(claims));
  const sig = base64url(createHmac("sha256", secret).update(`${header}.${payload}`).digest());
  return `${header}.${payload}.${sig}`;
}

function verifyHs256Jwt(token: string, secret: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) return null;
  const expected = base64url(createHmac("sha256", secret).update(`${parts[0]}.${parts[1]}`).digest());
  if (expected !== parts[2]) return null;
  try {
    const raw = Buffer.from(parts[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function deterministicUuid(seed: string): string {
  const hex = createHmac("sha256", "supacloud-eval-persona").update(seed).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export async function createPgliteEvalBackend(
  options: PgliteEvalBackendOptions = {},
): Promise<PgliteEvalBackend> {
  const runtimeMode = options.runtimeMode ?? "permissive";
  const jwtSecret = `eval-jwt-${crypto.randomUUID()}-${crypto.randomUUID()}`;
  const now = Math.floor(Date.now() / 1000);
  const anonKey = signHs256Jwt({ role: "anon", iss: "supabase", iat: now, exp: now + 3600 }, jwtSecret);
  const serviceRoleKey = signHs256Jwt({ role: "service_role", iss: "supabase", iat: now, exp: now + 3600 }, jwtSecret);
  const db = await PgliteTestDatabase.create(options.dataDir);
  const bridge = options.modelBridgeToken
    ? createPgliteModelBridgeHandler({
        db,
        runtimeMode,
        token: options.modelBridgeToken,
      })
    : null;
  const objects = new Map<string, { bytes: Uint8Array; contentType: string }>();
  const signedTokens = new Map<string, string>();

  const handle = async (req: Request): Promise<Response> => {
    const url = new URL(req.url, "http://127.0.0.1");
    const path = url.pathname;

    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204 });
    }
    if (path === "/" || path === "/health" || path === "/auth/v1/health") {
      return Response.json({ status: "healthy", project_ref: "local" });
    }
    if (bridge && path === "/_supacloud/control/model-tx") {
      const res = await bridge(req);
      if (res) return res;
    }
    if (path === "/_supacloud/debug/dev-personas" && req.method === "POST") {
      if (runtimeMode === "strict") {
        return Response.json({ error: "dev-personas is disabled in strict runtime mode" }, { status: 403 });
      }
      const body = (await req.json().catch(() => ({}))) as { users?: unknown; permissions?: unknown } | null;
      const labels = Array.isArray(body?.users) && body.users.length > 0
        ? body.users.filter((u): u is string => typeof u === "string" && u.trim().length > 0)
        : ["admin", "userA", "userB"];
      const extraPerms = Array.isArray(body?.permissions)
        ? body.permissions.filter((p): p is string => typeof p === "string")
        : [];
      const perms = [...new Set([...(options.devPersonaPermissions ?? []), ...extraPerms, "*"])];
      const personas = labels.map((label, idx) => {
        const id = deterministicUuid(label);
        const tenantId =
          label === "userB" || label === "tenant-b"
            ? "tenant-b"
            : label === "admin" || label === "userA" || label === "tenant-a"
              ? "tenant-a"
              : `tenant-${idx + 1}`;
        const email = `${label}@local.dev`;
        const accessToken = signHs256Jwt(
          {
            sub: id,
            id,
            role: "authenticated",
            aud: "authenticated",
            email,
            app_metadata: { tenant_id: tenantId, tenantId, permissions: perms },
            iat: now,
            exp: now + 3600,
          },
          jwtSecret,
        );
        return {
          label,
          id,
          email,
          tenant_id: tenantId,
          permissions: perms,
          access_token: accessToken,
          refresh_token: `refresh-${id}`,
        };
      });
      return Response.json({ ok: true, mode: "dev", personas });
    }
    if (path === "/_supacloud/debug/schema" && req.method === "GET") {
      const schema = url.searchParams.get("schema") ?? "public";
      const tables = await db.query<{ table_name: string; rowsecurity: boolean }>(
        `SELECT c.relname AS table_name, c.relrowsecurity AS rowsecurity
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = $1 AND c.relkind = 'r' ORDER BY c.relname`,
        [schema],
      );
      return Response.json({
        schema,
        tables: tables.rows.map((r) => ({ table: r.table_name, rlsEnabled: r.rowsecurity })),
      });
    }
    if (path === "/_supacloud/debug/errors" && req.method === "GET") {
      return Response.json({
        serverLogs: [],
        failedTraces: [],
        rlsDiagnostics: [],
        appHostServices: [],
        previewErrors: [],
      });
    }
    if (path === "/auth/v1/user" && req.method === "GET") {
      const auth = req.headers.get("authorization") ?? "";
      const token = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
      const claims = token ? verifyHs256Jwt(token, jwtSecret) : null;
      if (!claims || typeof claims["sub"] !== "string") {
        return Response.json({ message: "Invalid JWT" }, { status: 401 });
      }
      return Response.json({
        id: claims["sub"],
        aud: "authenticated",
        role: claims["role"] ?? "authenticated",
        email: claims["email"] ?? "",
        app_metadata: claims["app_metadata"] ?? {},
        user_metadata: {},
      });
    }
    if (path.startsWith("/storage/v1/object/sign/") && req.method === "POST") {
      const key = decodeURIComponent(path.slice("/storage/v1/object/sign/".length));
      const token = crypto.randomUUID();
      signedTokens.set(token, key);
      return Response.json({ signedURL: `/object/sign/${key}?token=${token}` });
    }
    if (path.startsWith("/storage/v1/object/sign/") && req.method === "GET") {
      const token = url.searchParams.get("token") ?? "";
      const key = signedTokens.get(token) ?? decodeURIComponent(path.slice("/storage/v1/object/sign/".length));
      const item = objects.get(key);
      if (!item) return Response.json({ error: "Not found" }, { status: 404 });
      return new Response(Buffer.from(item.bytes), { status: 200, headers: { "content-type": item.contentType } });
    }
    if (path.startsWith("/storage/v1/object/") && (req.method === "POST" || req.method === "PUT")) {
      const key = decodeURIComponent(path.slice("/storage/v1/object/".length));
      const bytes = new Uint8Array(await req.arrayBuffer());
      objects.set(key, { bytes, contentType: req.headers.get("content-type") ?? "application/octet-stream" });
      return Response.json({ Key: key, Id: crypto.randomUUID() });
    }
    return Response.json({ message: `Unknown endpoint: ${path}` }, { status: 404 });
  };

  const fetchFn: typeof fetch = Object.assign(
    (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const req = input instanceof Request && init === undefined ? input : new Request(input, init);
      return handle(req);
    },
    { preconnect: fetch.preconnect },
  );

  return {
    db,
    anonKey,
    serviceRoleKey,
    fetch: fetchFn,
    async close() {
      await bridge?.dispose();
      await db.close();
    },
  };
}
