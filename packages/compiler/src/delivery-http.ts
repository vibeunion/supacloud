import { relativeImportPath } from "./util";
import { APPLICATION_RUNTIME_PROBE_PATH, renderDeliveryRuntimeIdentity } from "./delivery-readiness";

/** Append a typed host boundary without changing the target's module ownership. */
export function renderDeliveryHttpEntry(generatedDirectory: string, hostPath: string, database = false): string {
  const specifier = relativeImportPath(generatedDirectory, hostPath);
  const databaseImports = database
    ? `import { createBunSqlHost as createDeliverySqlHost } from "@supacloud/db/bun";`
    : "";
  const databaseFactory = database
    ? `
type DeliveryDatabaseFactory = (
  pool: ReturnType<typeof createDeliverySqlHost>["pool"], lifecycle: { signal: AbortSignal },
) => unknown | Promise<unknown>;
const createDeliveryDatabaseCandidate = (deliveryHostModule as {
  createDeliveryDatabase?: DeliveryDatabaseFactory;
}).createDeliveryDatabase;
if (typeof createDeliveryDatabaseCandidate !== "function") {
  throw new Error("Invalid delivery database adapter.");
}
const createDeliveryDatabase: DeliveryDatabaseFactory = createDeliveryDatabaseCandidate;`
    : "";
  const databaseLifecycle = database
    ? `
    const deliveryDbCloseTimeout = Math.max(
      1,
      Math.min(30, Math.floor((shutdownTimeout - Math.max(1, Math.floor(shutdownTimeout / 2))) / 1000) - 1),
    );
    databaseHost = createDeliverySqlHost({
      env: deliveryProcess.env,
      ...(deliveryProcess.env["SUPACLOUD_DB_CLOSE_TIMEOUT"] ? {} : { closeTimeout: deliveryDbCloseTimeout }),
    });
    const dbClient = await createDeliveryDatabase(databaseHost.pool, { signal });`
    : "";
  const lifecycleType = database ? "{ signal: AbortSignal; deps?: Record<string, unknown> }" : "{ signal: AbortSignal }";
  const lifecycleArgument = database ? "{ signal, deps: { dbClient } }" : "{ signal }";
  const databaseState = database
    ? `
  let databaseHost: ReturnType<typeof createDeliverySqlHost> | undefined;
  let databaseClosing: Promise<void> | undefined;
  const closeDatabase = () => databaseClosing ??= Promise.resolve().then(() => databaseHost?.close());`
    : "";
  const closeDatabaseInHost = database
    ? `
        try { await host.close(); }
        finally { await closeDatabase(); }`
    : "await host.close();";
  const closeDatabaseOnFailure = database ? "await closeDatabase();" : "";
  return `
import { serve as serveDeliveryHttp } from "bun";
import deliveryProcess from "node:process";
import * as deliveryHostModule from ${JSON.stringify(specifier)};
${databaseImports}
${renderDeliveryRuntimeIdentity()}

const createDeliveryApplicationCandidate = (deliveryHostModule as {
  createDeliveryApplication?: (
    modules: ReturnType<typeof createCompiledModules>, lifecycle: ${lifecycleType},
  ) => DeliveryHttpHost | Promise<DeliveryHttpHost>;
}).createDeliveryApplication;
if (typeof createDeliveryApplicationCandidate !== "function") {
  throw new Error("Invalid delivery HTTP host.");
}
const createDeliveryApplication = createDeliveryApplicationCandidate;
${databaseFactory}

interface DeliveryHttpHost {
  fetch(request: Request): Response | Promise<Response>;
  routes?: Readonly<Record<string, Readonly<Record<string, (request: Request) => Response | Promise<Response>>>>>;
  close(): void | Promise<void>;
  ready?(): boolean | Promise<boolean>;
}

async function startDeliveryHttp(signal: AbortSignal, shutdownTimeout: number, startDeadline: () => void) {
  const identity = deliveryRuntimeIdentity("http");
  const port = Number(deliveryProcess.env["PORT"] ?? "3000");
  const hostname = deliveryProcess.env["HOST"] ?? "127.0.0.1";
  if (!Number.isInteger(port) || port < 0 || port > 65535 || hostname.length === 0) {
    throw new Error("Invalid delivery HTTP listener configuration.");
  }
${databaseState}
  try {
${database ? databaseLifecycle : ""}
    const host = await createDeliveryApplication(createCompiledModules(), ${lifecycleArgument});
  if (!host || typeof host.close !== "function") {
${database ? "    await closeDatabase();" : ""}
    throw new Error("Invalid delivery HTTP host.");
  }
  let closing: Promise<void> | undefined;
  const closeHost = () => {
    startDeadline();
    return closing ??= Promise.resolve().then(async () => {${closeDatabaseInHost}
    });
  };
  if (typeof host.fetch !== "function") {
    await closeHost();
    throw new Error("Invalid delivery HTTP host.");
  }
  if (host.ready !== undefined && typeof host.ready !== "function") {
    await closeHost();
    throw new Error("Invalid delivery HTTP readiness hook.");
  }
  if (
    host.routes !== undefined
    && (typeof host.routes !== "object" || host.routes === null || Array.isArray(host.routes))
  ) {
    await closeHost();
    throw new Error("Invalid delivery HTTP routes.");
  }
  const handleProbe = async (request: Request) => {
    if (request.method !== "GET") return new Response(null, { status: 405 });
    const ready = !signal.aborted && (host.ready ? await host.ready() === true : true) && !signal.aborted;
    return Response.json({ identity, ready }, {
      status: ready ? 200 : 503, headers: { "cache-control": "no-store" },
    });
  };
  const dispatchFallback = async (request: Request) => {
    if (identity && new URL(request.url).pathname === ${JSON.stringify(APPLICATION_RUNTIME_PROBE_PATH)}) {
      return handleProbe(request);
    }
    return host.fetch(request);
  };
  const deliveryHttpMethods = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const;
  let deliveryRoutes: Record<string, Record<string, (request: Request) => Response | Promise<Response>>> | undefined;
  if (host.routes) {
    for (const [routePath, handlers] of Object.entries(host.routes)) {
      if (identity && routePath === ${JSON.stringify(APPLICATION_RUNTIME_PROBE_PATH)}) continue;
      if (!handlers || typeof handlers !== "object" || Array.isArray(handlers)) continue;
      deliveryRoutes ??= {};
      const methodHandlers: Record<string, (request: Request) => Response | Promise<Response>> = { ...handlers };
      for (const method of deliveryHttpMethods) {
        methodHandlers[method] ??= dispatchFallback;
      }
      deliveryRoutes[routePath] = methodHandlers;
    }
    if (identity && deliveryRoutes) {
      const probeHandlers: Record<string, (request: Request) => Response | Promise<Response>> = {};
      for (const method of deliveryHttpMethods) {
        probeHandlers[method] = handleProbe;
      }
      deliveryRoutes[${JSON.stringify(APPLICATION_RUNTIME_PROBE_PATH)}] = probeHandlers;
    }
  }
  if (signal.aborted) { await closeHost(); return undefined; }
  let server: ReturnType<typeof serveDeliveryHttp>;
  try {
    server = serveDeliveryHttp({
      hostname, port,
      development: false,
      ...(deliveryRoutes ? { routes: deliveryRoutes } : {}),
      fetch: dispatchFallback,
      error: () => new Response("Internal Server Error", { status: 500 }),
    });
  } catch {
    await closeHost();
    throw new Error("Delivery HTTP listener failed.");
  }
  let stopping: Promise<void> | undefined;
  return {
    url: server.url,
    stop() {
      stopping ??= (async () => {
        let forced = false;
        const drainLimit = setTimeout(() => {
          forced = true;
          void server.stop(true).catch(() => {});
        }, Math.max(1, Math.floor(shutdownTimeout / 2)));
        // Forced connection closure is not a successful graceful shutdown.
        try { await server.stop(false); }
        finally { clearTimeout(drainLimit); await closeHost(); }
        if (forced) throw new Error("Delivery HTTP drain deadline exceeded.");
      })();
      return stopping;
    },
  };
  } catch (error) {
${database ? `    ${closeDatabaseOnFailure}` : ""}
    throw error;
  }
}

{
  const lifecycle = new AbortController();
  const shutdownTimeout = Number(deliveryProcess.env["SHUTDOWN_TIMEOUT_MS"] ?? "10000");
  let running: Awaited<ReturnType<typeof startDeliveryHttp>>;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let keepAlive: ReturnType<typeof setInterval> | undefined;
  const finish = (failed: boolean) => {
    clearTimeout(deadline);
    clearInterval(keepAlive);
    deliveryProcess.removeListener("SIGINT", requestShutdown);
    deliveryProcess.removeListener("SIGTERM", requestShutdown);
    deliveryProcess.exit(failed ? 1 : 0);
  };
  const stop = () => {
    void running?.stop().then(
      () => finish(false),
      () => { console.error("Delivery HTTP shutdown failed."); finish(true); },
    );
  };
  const startDeadline = () => {
    if (deadline !== undefined) return;
    deadline = setTimeout(() => {
      console.error("Delivery HTTP shutdown deadline exceeded.");
      finish(true);
    }, shutdownTimeout);
  };
  const requestShutdown = () => {
    if (lifecycle.signal.aborted) return;
    // Start the deadline before invoking user-owned abort listeners.
    startDeadline();
    lifecycle.abort();
    stop();
  };
  try {
    if (!Number.isInteger(shutdownTimeout) || shutdownTimeout < 1 || shutdownTimeout > 300000) {
      throw new Error("Invalid delivery HTTP shutdown configuration.");
    }
    deliveryProcess.on("SIGINT", requestShutdown);
    deliveryProcess.on("SIGTERM", requestShutdown);
    keepAlive = setInterval(() => {}, 60000);
    running = await startDeliveryHttp(lifecycle.signal, shutdownTimeout, startDeadline);
    if (lifecycle.signal.aborted) {
      if (running) stop();
      else finish(false);
    } else if (running) {
      clearInterval(keepAlive);
      keepAlive = undefined;
      console.log(JSON.stringify({ event: "delivery-http-listening", url: running.url.href }));
    }
  } catch {
    console.error("Delivery HTTP startup failed.");
    finish(true);
  }
}
`;
}
