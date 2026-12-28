/**
 * Thin Bun Worker Host supervised on-demand by `crates/edge-supervisor` (`:9005`).
 *
 * Isolates JavaScriptCore execution inside `WorkerPool` while delegating HTTP ingress,
 * JWT verification, activation fences, SHA-256 bundle attestation, tenant env loading,
 * memory pressure admission, and control-plane routes to the Rust supervisor.
 */
import { Buffer } from "node:buffer";
import { WorkerPool } from "./worker-pool";
import type { EdgeProjectEgressPolicy } from "./outbound-egress-policy";

interface ThinWorkerDispatchSpec {
  projectRef: string;
  slug: string;
  functionPath: string;
  projectRoot: string;
  artifactSha256?: string;
  functionVersion?: string | null;
  isBackground?: boolean;
  taskId?: string;
  timeoutMs?: number;
  egressPolicy?: EdgeProjectEgressPolicy;
  env: Record<string, string>;
}

interface ThinWorkerPreheatSpec {
  projectRef: string;
  slug: string;
  functionPath: string;
  projectRoot: string;
  artifactSha256?: string;
  moduleVersion?: string;
  egressPolicy?: EdgeProjectEgressPolicy;
  env?: Record<string, string>;
}

interface ThinWorkerInvalidateSpec {
  projectRef: string;
  slug?: string;
}

interface BackgroundLogEntry {
  timestamp: string;
  stream: "stdout" | "stderr";
  level: string;
  message: string;
}

const HOST = process.env.SUPACLOUD_WORKER_HOST?.trim() || "127.0.0.1";
const PORT = Number(process.env.SUPACLOUD_WORKER_PORT ?? "0");
const WORKER_TOKEN = process.env.SUPACLOUD_WORKER_TOKEN?.trim() || "";
const FOREGROUND_POOL_SIZE = Math.max(1, Number(process.env.FOREGROUND_POOL_SIZE || "4"));
const BACKGROUND_POOL_SIZE = Math.max(1, Number(process.env.BACKGROUND_POOL_SIZE || "2"));
const FOREGROUND_TIMEOUT_MS = Math.max(1_000, Number(process.env.EDGE_FUNCTION_TIMEOUT_MS || "60000"));
const BACKGROUND_TIMEOUT_MS = Math.max(1_000, Number(process.env.EDGE_BACKGROUND_FUNCTION_TIMEOUT_MS || "300000"));
const MAX_BACKGROUND_LOGS = 200;

const foregroundPool = new WorkerPool({
  size: FOREGROUND_POOL_SIZE,
  lazyStart: true,
  requestTimeout: FOREGROUND_TIMEOUT_MS,
  smol: true,
});

const backgroundPool = new WorkerPool({
  size: BACKGROUND_POOL_SIZE,
  lazyStart: true,
  requestTimeout: BACKGROUND_TIMEOUT_MS,
  smol: true,
});

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function isAuthorized(req: Request): boolean {
  if (!WORKER_TOKEN) return true;
  const presented = req.headers.get("x-supacloud-worker-token")?.trim() ?? "";
  return presented.length > 0 && presented === WORKER_TOKEN;
}

function parseDispatchSpec(rawHeader: string | null): ThinWorkerDispatchSpec | null {
  if (!rawHeader) return null;
  try {
    const decoded = Buffer.from(rawHeader, "base64").toString("utf8");
    const parsed: unknown = JSON.parse(decoded);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    if (
      typeof obj.projectRef !== "string"
      || typeof obj.slug !== "string"
      || typeof obj.functionPath !== "string"
      || typeof obj.projectRoot !== "string"
    ) {
      return null;
    }
    const env: Record<string, string> = {};
    if (obj.env && typeof obj.env === "object" && !Array.isArray(obj.env)) {
      for (const [key, value] of Object.entries(obj.env as Record<string, unknown>)) {
        if (typeof value === "string") env[key] = value;
      }
    }
    return {
      projectRef: obj.projectRef,
      slug: obj.slug,
      functionPath: obj.functionPath,
      projectRoot: obj.projectRoot,
      artifactSha256: typeof obj.artifactSha256 === "string" ? obj.artifactSha256 : undefined,
      functionVersion: typeof obj.functionVersion === "string" ? obj.functionVersion : null,
      isBackground: obj.isBackground === true,
      taskId: typeof obj.taskId === "string" ? obj.taskId : undefined,
      timeoutMs: typeof obj.timeoutMs === "number" && Number.isFinite(obj.timeoutMs) ? obj.timeoutMs : undefined,
      egressPolicy: obj.egressPolicy && typeof obj.egressPolicy === "object"
        ? (obj.egressPolicy as EdgeProjectEgressPolicy)
        : undefined,
      env,
    };
  } catch {
    return null;
  }
}

function buildForwardedRequest(req: Request, spec: ThinWorkerDispatchSpec): Request {
  const headers = new Headers(req.headers);
  headers.delete("x-supacloud-worker-token");
  headers.delete("x-supacloud-worker-spec");
  headers.delete("host");
  const originalUrl = new URL(req.url);
  const forwardedPath = headers.get("x-supacloud-original-path");
  headers.delete("x-supacloud-original-path");
  const targetUrl = forwardedPath && forwardedPath.startsWith("/")
    ? `http://127.0.0.1${forwardedPath}`
    : `${originalUrl.origin}/functions/v1/${encodeURIComponent(spec.slug)}${originalUrl.search}`;
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  return new Request(targetUrl, {
    method: req.method,
    headers,
    body: hasBody ? req.body : undefined,
  });
}

async function handleDispatch(req: Request): Promise<Response> {
  const spec = parseDispatchSpec(req.headers.get("x-supacloud-worker-spec"));
  if (!spec) {
    return jsonResponse({ ok: false, error: "INVALID_WORKER_SPEC" }, 400);
  }
  const forwardedReq = buildForwardedRequest(req, spec);
  const functionId = `${spec.projectRef}/${spec.slug}`;
  const timeoutMs = spec.timeoutMs ?? (spec.isBackground ? BACKGROUND_TIMEOUT_MS : FOREGROUND_TIMEOUT_MS);

  if (!spec.isBackground) {
    return foregroundPool.dispatch({
      functionId,
      functionPath: spec.functionPath,
      projectRoot: spec.projectRoot,
      projectRef: spec.projectRef,
      functionVersion: spec.functionVersion,
      artifactSha256: spec.artifactSha256,
      env: spec.env,
      egressPolicy: spec.egressPolicy,
      limits: { timeout_ms: timeoutMs },
      request: forwardedReq,
    });
  }

  const logs: BackgroundLogEntry[] = [];
  const resp = await backgroundPool.dispatch({
    functionId,
    functionPath: spec.functionPath,
    projectRoot: spec.projectRoot,
    projectRef: spec.projectRef,
    functionVersion: spec.functionVersion,
    artifactSha256: spec.artifactSha256,
    env: spec.env,
    egressPolicy: spec.egressPolicy,
    limits: { timeout_ms: timeoutMs },
    request: forwardedReq,
    cancelKey: spec.taskId,
    onLog: (entry) => {
      if (logs.length < MAX_BACKGROUND_LOGS) logs.push(entry);
    },
  });
  const bodyText = await resp.text();
  const headersObj: Record<string, string> = {};
  resp.headers.forEach((value, key) => {
    headersObj[key] = value;
  });
  return new Response(
    JSON.stringify({
      status: resp.status,
      headers: headersObj,
      bodyText,
      logs,
    }),
    {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "x-supacloud-background-envelope": "true",
        "x-supacloud-background-pool": "true",
      },
    },
  );
}

async function handlePreheat(req: Request): Promise<Response> {
  const parsed: unknown = await req.json().catch(() => null);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return jsonResponse({ ok: false, error: "INVALID_PREHEAT_BODY" }, 400);
  }
  const spec = parsed as Partial<ThinWorkerPreheatSpec>;
  if (
    typeof spec.projectRef !== "string"
    || typeof spec.slug !== "string"
    || typeof spec.functionPath !== "string"
    || typeof spec.projectRoot !== "string"
  ) {
    return jsonResponse({ ok: false, error: "INVALID_PREHEAT_SPEC" }, 400);
  }
  const functionId = `${spec.projectRef}/${spec.slug}`;
  const preheated = await foregroundPool.preheat(
    functionId,
    spec.functionPath,
    spec.projectRoot,
    spec.env ?? {},
    {
      projectRef: spec.projectRef,
      moduleVersion: spec.moduleVersion,
      egressPolicy: spec.egressPolicy,
    },
  );
  return jsonResponse({ ok: true, preheated, functionId });
}

async function handleInvalidate(req: Request): Promise<Response> {
  const parsed: unknown = await req.json().catch(() => null);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return jsonResponse({ ok: false, error: "INVALID_INVALIDATE_BODY" }, 400);
  }
  const spec = parsed as Partial<ThinWorkerInvalidateSpec>;
  if (typeof spec.projectRef !== "string" || spec.projectRef.length === 0) {
    return jsonResponse({ ok: false, error: "MISSING_PROJECT_REF" }, 400);
  }
  if (typeof spec.slug === "string" && spec.slug.length > 0) {
    const functionId = `${spec.projectRef}/${spec.slug}`;
    await Promise.all([
      foregroundPool.invalidateModule(functionId),
      backgroundPool.invalidateModule(functionId),
    ]);
    return jsonResponse({ ok: true, scope: "module", functionId });
  }
  await Promise.all([
    foregroundPool.invalidateProject(spec.projectRef),
    backgroundPool.invalidateProject(spec.projectRef),
  ]);
  return jsonResponse({ ok: true, scope: "project", projectRef: spec.projectRef });
}

const server: ReturnType<typeof Bun.serve> = Bun.serve({
  hostname: HOST,
  port: Number.isFinite(PORT) && PORT >= 0 ? PORT : 0,
  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/health") {
      return jsonResponse({
        ok: true,
        pid: process.pid,
        port: server.port,
        foregroundActive: foregroundPool.activeCount,
        foregroundGeneration: foregroundPool.generation,
        backgroundActive: backgroundPool.activeCount,
        backgroundGeneration: backgroundPool.generation,
      });
    }
    if (!isAuthorized(req)) {
      return jsonResponse({ ok: false, error: "UNAUTHORIZED" }, 401);
    }
    if (url.pathname === "/_worker/dispatch") {
      return handleDispatch(req);
    }
    if (req.method === "POST" && url.pathname.startsWith("/_worker/cancel/")) {
      const taskId = decodeURIComponent(url.pathname.slice("/_worker/cancel/".length));
      if (!taskId) return jsonResponse({ ok: false, cancelled: false }, 400);
      const cancelled = backgroundPool.cancel(taskId);
      return jsonResponse({ ok: cancelled, cancelled, taskId }, cancelled ? 200 : 404);
    }
    if (req.method === "POST" && url.pathname === "/_worker/preheat") {
      return handlePreheat(req);
    }
    if (req.method === "POST" && url.pathname === "/_worker/invalidate") {
      return handleInvalidate(req);
    }
    return jsonResponse({ ok: false, error: "NOT_FOUND" }, 404);
  },
});

console.log(JSON.stringify({ ready: true, pid: process.pid, port: server.port }));

let shuttingDown = false;
async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  await Promise.allSettled([foregroundPool.shutdown(), backgroundPool.shutdown()]);
  server.stop(true);
  process.exit(0);
}

process.on("SIGTERM", () => {
  void shutdown();
});
process.on("SIGINT", () => {
  void shutdown();
});
