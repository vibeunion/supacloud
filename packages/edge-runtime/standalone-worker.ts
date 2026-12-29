import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { handleStudioRequest } from "./standalone-studio.ts";
import { verifyStandaloneFunctionEntrypointZeroEval } from "./standalone-worker-policy.ts";

type FetchHandler = (request: Request) => Response | Promise<Response>;

interface ModuleWithDefault {
  default?: FetchHandler | { fetch?: FetchHandler };
  fetch?: FetchHandler;
}

const HOST = process.env["SUPACLOUD_WORKER_HOST"]?.trim() || "127.0.0.1";
const PORT = Number(process.env["SUPACLOUD_WORKER_PORT"] || "0");
const FUNCTIONS_DIR = path.resolve(process.env["SUPACLOUD_FUNCTIONS_DIR"] || "./supabase/functions");
const INTERNAL_TOKEN = process.env["SUPACLOUD_WORKER_TOKEN"]?.trim() || "";
const DEV_RELOAD = process.env["SUPACLOUD_DEV_WATCH"] === "1";
const VERIFY_ZERO_EVAL = process.env["SUPACLOUD_VERIFY_ZERO_EVAL"] === "1";
const TIMEOUT_MS = Number(process.env["SUPACLOUD_FUNCTION_TIMEOUT_MS"] || "60000");

let moduleEpoch = 0;
let capturedDenoHandler: FetchHandler | null = null;
const handlerCache = new Map<string, { mtimeMs: number; epoch: number; handler: FetchHandler }>();

function installDenoCompatShim(): void {
  const globalRecord = globalThis as Record<string, unknown>;
  if (globalRecord["Deno"] !== undefined) return;
  globalRecord["Deno"] = {
    env: {
      get(key: string): string | undefined {
        return process.env[key];
      },
      toObject(): Record<string, string> {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(process.env)) {
          if (typeof v === "string") out[k] = v;
        }
        return out;
      },
    },
    serve(
      optionsOrHandler: FetchHandler | Record<string, unknown>,
      maybeHandler?: FetchHandler,
    ): { finished: Promise<void> } {
      if (typeof optionsOrHandler === "function") {
        capturedDenoHandler = optionsOrHandler;
      } else if (typeof maybeHandler === "function") {
        capturedDenoHandler = maybeHandler;
      } else if (typeof optionsOrHandler["handler"] === "function") {
        capturedDenoHandler = optionsOrHandler["handler"] as FetchHandler;
      }
      return { finished: new Promise<void>(() => {}) };
    },
  };
}

installDenoCompatShim();

function isInsideRoot(candidate: string, rootDir: string): boolean {
  const rel = path.relative(rootDir, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isSafeSegment(segment: string): boolean {
  return /^[a-zA-Z0-9_-]{1,128}$/.test(segment);
}

async function resolveEntrypoint(
  baseRoot: string,
  projectRef: string | null,
  slug: string,
): Promise<{ filePath: string; mtimeMs: number } | null> {
  if (!isSafeSegment(slug)) return null;
  if (projectRef !== null && !isSafeSegment(projectRef)) return null;

  let canonicalRoot: string;
  try {
    canonicalRoot = await realpath(baseRoot);
  } catch {
    return null;
  }

  const prefixes = projectRef
    ? [path.join(canonicalRoot, projectRef, slug), path.join(canonicalRoot, slug)]
    : [path.join(canonicalRoot, slug)];

  const candidates: string[] = [];
  for (const prefix of prefixes) {
    candidates.push(
      path.join(prefix, "index.ts"),
      path.join(prefix, "index.js"),
      path.join(prefix, "index.mjs"),
      `${prefix}.ts`,
      `${prefix}.js`,
      `${prefix}.mjs`,
    );
  }

  for (const candidate of candidates) {
    try {
      const resolved = await realpath(candidate);
      if (!isInsideRoot(resolved, canonicalRoot)) continue;
      const fileStat = await stat(resolved);
      if (fileStat.isFile()) {
        return { filePath: resolved, mtimeMs: fileStat.mtimeMs };
      }
    } catch {
      continue;
    }
  }
  return null;
}

function extractHandler(loaded: ModuleWithDefault): FetchHandler | null {
  if (typeof loaded.default === "function") {
    return loaded.default;
  }
  if (loaded.default && typeof loaded.default === "object" && typeof loaded.default.fetch === "function") {
    const target = loaded.default;
    return (req: Request) => target.fetch!(req);
  }
  if (typeof loaded.fetch === "function") {
    return loaded.fetch;
  }
  if (capturedDenoHandler !== null) {
    const captured = capturedDenoHandler;
    return captured;
  }
  return null;
}

// SECURITY & RUNTIME BOUNDARY (bytecode-only SCR1 standalone worker host):
// `standalone-worker.ts` is the SCR1 single-binary local/standalone Function host process
// that dynamically loads Function entrypoints from `SUPACLOUD_FUNCTIONS_DIR`. Generated
// Function bundles remain 100% zero-eval with zero dynamic imports.
async function loadFunctionHandler(
  filePath: string,
  mtimeMs: number,
  devReload: boolean,
  verifyZeroEval: boolean,
): Promise<FetchHandler> {
  const cached = handlerCache.get(filePath);
  if (cached && cached.epoch === moduleEpoch && (!devReload || cached.mtimeMs === mtimeMs)) {
    return cached.handler;
  }
  if (verifyZeroEval) {
    await verifyStandaloneFunctionEntrypointZeroEval(filePath);
  }
  capturedDenoHandler = null;
  const specifier = devReload || moduleEpoch > 0
    ? `${filePath}?v=${moduleEpoch}_${Math.trunc(mtimeMs)}`
    : filePath;
  const imported = (await import(specifier)) as ModuleWithDefault;
  const handler = extractHandler(imported);
  if (!handler) {
    throw new Error(`Function entrypoint '${path.basename(filePath)}' must export default { fetch(req) }, default(req), or call Deno.serve()`);
  }
  handlerCache.set(filePath, { mtimeMs, epoch: moduleEpoch, handler });
  return handler;
}

function verifyInternalToken(req: Request, expectedToken: string): boolean {
  if (!expectedToken) return true;
  const token = req.headers.get("x-supacloud-worker-token")
    ?? req.headers.get("x-supacloud-internal-token")
    ?? "";
  return token === expectedToken;
}

function parseFunctionTarget(pathname: string): {
  projectRef: string | null;
  slug: string;
  subPath: string;
} | null {
  const trimmed = pathname.replace(/^\/+/, "");
  if (!trimmed) return null;
  const parts = trimmed.split("/");
  if (parts[0] === "functions" && parts[1] === "v1" && parts[2]) {
    const slug = parts[2];
    const subPath = "/" + parts.slice(3).join("/");
    return { projectRef: null, slug, subPath };
  }
  if (parts.length >= 2 && parts[0] && parts[1]) {
    const projectRef = parts[0];
    const slug = parts[1];
    const subPath = "/" + parts.slice(2).join("/");
    return { projectRef, slug, subPath };
  }
  return null;
}

async function invokeWithTimeout(
  handler: FetchHandler,
  req: Request,
  timeoutMs: number,
): Promise<Response> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve(handler(req)),
      new Promise<Response>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Function execution timed out")), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface StandaloneWorkerOptions {
  functionsDir?: string;
  internalToken?: string;
  devReload?: boolean;
  verifyZeroEval?: boolean;
  timeoutMs?: number;
}

export function createStandaloneWorkerFetch(
  options: StandaloneWorkerOptions = {},
): (request: Request) => Promise<Response> {
  const functionsDir = path.resolve(options.functionsDir ?? FUNCTIONS_DIR);
  const internalToken = options.internalToken ?? INTERNAL_TOKEN;
  const devReload = options.devReload ?? DEV_RELOAD;
  const verifyZeroEval = options.verifyZeroEval ?? VERIFY_ZERO_EVAL;
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return Response.json({
        ok: true,
        service: "supacloud-standalone-worker",
        bunVersion: Bun.version,
        functionsDir,
        verifyZeroEval,
        cachedFunctions: handlerCache.size,
        moduleEpoch,
      });
    }

    if (!verifyInternalToken(request, internalToken)) {
      return Response.json({ error: "UNAUTHORIZED_WORKER_CALL" }, { status: 401 });
    }

    if (request.method === "POST" && url.pathname === "/internal/reload") {
      moduleEpoch += 1;
      handlerCache.clear();
      return Response.json({ ok: true, moduleEpoch });
    }

    if (url.pathname === "/studio" || url.pathname === "/_studio" || url.pathname.startsWith("/_studio/")) {
      return await handleStudioRequest(request, functionsDir);
    }

    const target = parseFunctionTarget(url.pathname);
    if (!target) {
      return Response.json({ error: "INVALID_FUNCTION_ROUTE" }, { status: 404 });
    }

    const entry = await resolveEntrypoint(functionsDir, target.projectRef, target.slug);
    if (!entry) {
      return Response.json(
        { error: "FUNCTION_NOT_FOUND", function: target.slug },
        { status: 404 },
      );
    }

    try {
      const handler = await loadFunctionHandler(
        entry.filePath,
        entry.mtimeMs,
        devReload,
        verifyZeroEval,
      );
      const forwardedUrl = new URL(request.url);
      forwardedUrl.pathname = `/functions/v1/${target.slug}${target.subPath === "/" ? "" : target.subPath}`;
      const forwardedHeaders = new Headers(request.headers);
      forwardedHeaders.delete("x-supacloud-worker-token");
      forwardedHeaders.delete("x-supacloud-internal-token");
      const forwardedReq = new Request(forwardedUrl.toString(), {
        method: request.method,
        headers: forwardedHeaders,
        body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
      });
      return await invokeWithTimeout(handler, forwardedReq, timeoutMs);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      const status = message.includes("timed out") ? 504 : 500;
      return Response.json({ error: "FUNCTION_EXECUTION_ERROR", message }, { status });
    }
  };
}

if (import.meta.main && process.env["SUPACLOUD_WORKER_NO_LISTEN"] !== "1") {
  const server = Bun.serve({
    hostname: HOST,
    port: PORT,
    fetch: createStandaloneWorkerFetch(),
  });

  if (process.env["SUPACLOUD_WORKER_PRINT_PORT"] === "1") {
    console.log(JSON.stringify({ ok: true, host: server.hostname, port: server.port }));
  }

  const shutdown = (): void => {
    void server.stop(true).finally(() => process.exit(0));
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
