import path from "node:path";
import { Elysia, status } from "elysia";
import { websocket } from "elysia/websocket";
import type { AnyElysia } from "elysia";
import { logger } from "./utils/logger";
import { runBootstrapOrExit } from "./runtime/bootstrap-fatal";
import {
  getActiveProcessRole,
  getProcessRoleCapabilities,
  isServerStartupInvocation,
  resolveManagementProcessRole,
  setActiveProcessRole,
  startWorkerHealthServer,
  type WorkerHealthServerHandle,
} from "./runtime/process-role";
import pkg from "../package.json";

process.on("uncaughtException", (err: Error) => {
  logger.error("FATAL UNCAUGHT EXCEPTION:", {
    message: err.message,
    stack: err.stack,
  });
});

process.on("unhandledRejection", (reason: unknown) => {
  logger.error("FATAL UNHANDLED REJECTION:", {
    reason: reason instanceof Error ? reason.message : String(reason),
  });
});

import { openapi } from "@elysia/openapi";

import { config } from "./config";
import { checkAuth, isInvitationAcceptanceRequest } from "./middleware/auth";
import { bffProofBodyCapture } from "./middleware/bff-proof-body";
import { checkRateLimit } from "./middleware/rate-limit";
import { logAuditEvent, shouldAuditRequest } from "./services/audit.service";
import { closeDb } from "./db";
import { authRuntimeRoutes, storageCompatRoutes } from "./routes";
import {
  ensureEdgeFunctionLogsForExistingProjects,
  migrateLegacyVersionArtifacts,
} from "./services/edge-function.service";
import { resolveProjectApiKey } from "./utils/project-auth";
import { publicRealtimeUpstream } from "./services/realtime-public-contract";
import { translateRealtimeProxyCredentials } from "./utils/realtime-proxy-auth";
import { recordRequestPeerAddress } from "./utils/client-ip";
import { resolveWebConsoleDir } from "./utils/web-console-path";
import { grafanaProxyRoutes, handleGrafanaRequest } from "./routes/grafana";
import { closeTaskWebSocket, messageTaskWebSocket, openTaskWebSocket } from "./routes/ws";
import { isS3DataPlaneRequest } from "./utils/storage-s3-paths";
import { studioAuthRoutes } from "./routes/studio-auth";
import { caddyAskRoutes } from "./routes/caddy-ask";
import { mcpRoutes } from "./mcp/server";
import { appMcpRoutes, isAppMcpRequest } from "./mcp/app-server";
import { parseErrorResponse, validationErrorResponse } from "./utils/http-validation";
import {
  collectManagementDocumentedRouteContracts,
  collectManagementRouteContracts,
  augmentManagementOpenApiDocument,
  type ManagementRouteContract,
  type ManagementRouteProjectionOptions,
} from "./route-contracts";
export {
  augmentManagementOpenApiDocument,
  collectManagementDocumentedRouteContracts,
  collectManagementRouteContracts,
  isManagementDocumentedRoute,
  toManagementOpenApiPath,
} from "./route-contracts";
export type {
  ManagementRouteContract,
  ManagementRouteProjectionOptions,
  ManagementRouteSchemas,
  ManagementRouteLike,
} from "./route-contracts";
import {
  applyObservabilityHeaders,
  beginRequestObservability,
  recordRequestObservation,
  renderRequestMetrics,
} from "./utils/observability";
import { withLogicalBackupMutationTimeoutController } from "./utils/logical-backup-request-timeout";
import {
  CONTROL_PLANE_DATABASE_GUARD_EXIT_CODE,
  ControlPlaneDatabaseGuardError,
} from "./db/control-plane-database-identity";
import { recordOrEmpty } from "./utils/record";

function getWebConsoleDir(): string {
  return resolveWebConsoleDir();
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html",
  ".js": "application/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

let _embeddedAssets: Record<
  string,
  { content: string; encoding: string; mimeType: string }
> | null = null;
async function getEmbeddedAssets() {
  if (!_embeddedAssets) {
    try {
      const mod = (await import("./assets.gen")) as Record<string, unknown>;
      _embeddedAssets = (mod.EMBEDDED_ASSETS as typeof _embeddedAssets) ?? {};
    } catch {
      logger.debug(
        "Failed to load embedded assets (assets.gen.ts not found), using empty fallback.",
      );
      _embeddedAssets = {};
    }
  }
  return _embeddedAssets;
}

let isManagementDraining = false;
let workerHealthServerHandle: WorkerHealthServerHandle | null = null;
const activeWorkerNames: string[] = [];

export function setManagementDrainingForTest(draining: boolean): void {
  isManagementDraining = draining;
}

const STUDIO_COMPAT_NOT_FOUND = { message: "Route not found", code: "404" };

function isStudioCompatibilityRequest(request: Request): boolean {
  if (request.headers.get("x-supacloud-ui-host") === "studio") {
    return true;
  }

  const host = (request.headers.get("host") || "").toLowerCase();
  return host.startsWith("studio.") || host.startsWith("studio-");
}

async function rejectStudioCompatibilityRequest(
  request: Request,
  set: Pick<import("elysia").Context["set"], "status" | "headers">,
) {
  if (!isStudioCompatibilityRequest(request)) {
    set.status = 404;
    return STUDIO_COMPAT_NOT_FOUND;
  }

  const rateLimit = checkRateLimit(request);
  set.headers ??= {};
  for (const [key, value] of Object.entries(rateLimit.headers)) {
    set.headers[key] = value;
  }
  if (!rateLimit.allowed) {
    set.status = rateLimit.status;
    return rateLimit.body;
  }

  const authError = await checkAuth(request);
  if (authError) {
    set.status = authError.status;
    return { message: authError.body.error, code: String(authError.status) };
  }

  return undefined;
}

async function listStudioCompatibilityProjects() {
  const { projectService } = await import("./services");
  const projects: unknown[] = await projectService.listProjects();

  return projects.map((project) => {
    const record = recordOrEmpty(project);
    const database = recordOrEmpty(record["database"]);
    const api = recordOrEmpty(record["api"]);
    const studio = recordOrEmpty(record["studio"]);
    return {
    id: record["id"],
    ref: record["ref"],
    name: record["name"],
    status: typeof record["status"] === "string" ? record["status"].toUpperCase() : "ACTIVE_HEALTHY",
    region: record["region"] || "local",
    organization_id: "default",
    cloud_provider: record["cloud_provider"] || "localhost",
    inserted_at: record["created_at"],
    updated_at: record["updated_at"] ?? null,
    database: {
      host: database["host"] || "localhost",
      name: database["name"] || `supa_${String(record["ref"] ?? "")}`,
      user: database["user"] || `role_${String(record["ref"] ?? "")}`,
      port: database["port"] || 5432,
      pool_size: database["pool_size"] || 20,
    },
    api: {
      url: api["url"] || "",
    },
    studio: {
      url: studio["url"] || "",
    },
    services: record["services"] || [],
    rest: recordOrEmpty(record["rest"]),
    realtime: record["realtime"] || false,
    };
  });
}

async function getStudioCompatibilityProject(ref: string) {
  const { projectService } = await import("./services");
  const candidate = await projectService.getProject(ref);
  let project: Record<string, unknown> | null = candidate ? recordOrEmpty(candidate) : null;

  if (!project && ref === "default") {
    const projects: unknown[] = await projectService.listProjects();
    project = projects[0] ? recordOrEmpty(projects[0]) : null;
  }

  if (!project) return null;

  return {
    id: project.id,
    ref: project.ref,
    name: project.name,
    status: typeof project["status"] === "string" ? project["status"].toUpperCase() : "ACTIVE_HEALTHY",
    region: project["region"] || "local",
    organization_id: "default",
    cloud_provider: project["cloud_provider"] || "localhost",
    inserted_at: project["created_at"],
    connectionString: project["connectionString"] || "",
    created_at: project["created_at"],
    updated_at: project["updated_at"] ?? null,
    database: {
      host: recordOrEmpty(project["database"])["host"] || "localhost",
      name: recordOrEmpty(project["database"])["name"] || `supa_${String(project["ref"] ?? "")}`,
      user: recordOrEmpty(project["database"])["user"] || `role_${String(project["ref"] ?? "")}`,
      port: recordOrEmpty(project["database"])["port"] || 5432,
      pool_size: recordOrEmpty(project["database"])["pool_size"] || 20,
    },
    api: {
      url: recordOrEmpty(project["api"])["url"] || "",
    },
    studio: {
      url: recordOrEmpty(project["studio"])["url"] || "",
    },
    services: project["services"] || [],
    rest: recordOrEmpty(project["rest"]),
    realtime: project["realtime"] || false,
  };
}

async function buildStudioCompatibilityProfile() {
  const projects = await listStudioCompatibilityProjects();

  return {
    id: 1,
    primary_email: "admin@supacloud.local",
    username: "admin",
    first_name: "Admin",
    last_name: "User",
    organizations: [{
      id: 1,
      name: "SupaCloud",
      slug: "supacloud",
      projects,
    }],
  };
}

const args = process.argv.slice(2);

// --- Gateway-style try_files static asset serving ---
// No pre-warmed Set. Direct disk checks per request (Bun.file is near-zero-cost).
// index.html is cached in memory with mtime-based invalidation.
let _cachedIndexHtml: string | null = null;
let _indexHtmlMtime: number = 0;

/** Check if a static asset exists on disk (O(1) syscall) */
function staticFileExists(relativePath: string): boolean {
  try {
    const f = Bun.file(`${getWebConsoleDir()}${relativePath}`);
    return f.size > 0;
  } catch {
    return false;
  }
}

/** Determine if a path is an immutable hashed asset (should never SPA-fallback) */
function isImmutableAsset(path: string): boolean {
  return path.startsWith("/_app/") || path.startsWith("/assets/");
}

/** Determine if a path looks like a static file request (has a file extension) */
function hasFileExtension(path: string): boolean {
  const lastSegment = path.split("/").pop() || "";
  return lastSegment.includes(".");
}

/** Get index.html with mtime-based cache invalidation */
async function getIndexHtml(): Promise<string | null> {
  try {
    const file = Bun.file(`${getWebConsoleDir()}/index.html`);
    const mtime = file.lastModified;
    if (!_cachedIndexHtml || mtime !== _indexHtmlMtime) {
      _cachedIndexHtml = await file.text();
      _indexHtmlMtime = mtime;
      logger.info("[StaticAssets] index.html (re)loaded from disk");
    }
    return _cachedIndexHtml;
  } catch {
    return null;
  }
}

async function waitForGatewayBeforeServe(): Promise<void> {
  const { gatewayService } = await import("./services/gateway.service");
  const maxAttempts = Number(process.env.GATEWAY_READY_MAX_ATTEMPTS || 60);
  const intervalMs = Number(process.env.GATEWAY_READY_INTERVAL_MS || 1000);
  const result = await gatewayService.ensureGatewayReady({ maxAttempts, intervalMs });
  if (!result.ready) {
    throw new Error(result.error || "Caddy Admin API did not become ready");
  }
}

async function reconcileGatewayBeforeServe(): Promise<void> {
  const { reconcileCanonicalGatewayRoutes } = await import("./services/gateway.service");
  const state = await reconcileCanonicalGatewayRoutes();
  logger.info("[Bootstrap] Canonical gateway reconciliation completed", {
    tenants: state.tenants.updated,
    frontends: state.frontends.configured,
  });
  try {
    // Do not block Management API startup on Realtime; the health worker and
    // service-control hooks also reconcile missing tenants once the gateway is ready.
    void import("./services/realtime.service")
      .then(({ realtimeService }) => realtimeService.reconcileTenants({ onlyMissing: true }))
      .then((realtimeReport) => {
        if (realtimeReport.gatewayReachable) {
          logger.info("[Bootstrap] Realtime tenant registry reconciliation completed", {
            total: realtimeReport.total,
            created: realtimeReport.created,
            skipped: realtimeReport.skipped,
            failed: realtimeReport.failed.length,
          });
        } else {
          logger.warn("[Bootstrap] Realtime gateway not yet reachable during startup; health worker will reconcile on recovery");
        }
      })
      .catch((err: unknown) => {
        logger.warn("[Bootstrap] Realtime tenant reconciliation deferred (non-fatal)", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    void import("./services/rust-opsd.service")
      .then(({ rustOpsdService }) => rustOpsdService.reconcileTenantsFromDatabase())
      .then((report) => {
        if (report.ok) {
          logger.info("[Bootstrap] Rust data-gateway snapshot reconciliation completed", {
            generation: report.generation,
            tenants: report.tenantCount,
          });
        } else {
          logger.warn("[Bootstrap] Rust opsd/data-gateway not yet reachable during startup; health worker will reconcile on recovery");
        }
      })
      .catch((err: unknown) => {
        logger.warn("[Bootstrap] Rust data-gateway snapshot reconciliation deferred (non-fatal)", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
  } catch (err: unknown) {
    logger.warn("[Bootstrap] Realtime tenant reconciliation deferred (non-fatal)", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

let routeProjectionSource: Pick<AnyElysia, "routes"> | undefined;

const app = new Elysia({ strictPath: false })
  .use(websocket())
  .onRequest(({ request, set }) => {
    const context = beginRequestObservability(request);
    set.headers ??= {};
    applyObservabilityHeaders(set.headers, context);
  })
  .onError("global", ({ request, error, set }) => {
    const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code.toUpperCase().replaceAll("-", "_") : "UNKNOWN";
    set.headers ??= {};
    applyObservabilityHeaders(set.headers, beginRequestObservability(request));
    if (code === "PARSE") {
      return parseErrorResponse(set, new URL(request.url).pathname);
    }
    if (code === "VALIDATION") {
      return validationErrorResponse(set);
    }
    const { isAppError, toAppError } = require("./utils/errors") as typeof import("./utils/errors");

    if (isAppError(error)) {
      set.status = error.statusCode;
      return error.toJSON();
    }

    logger.error(`Error [${code}]:`, error);

    if (code === "NOT_FOUND") {
      set.status = 404;
      return { message: "Not found", code: "NOT_FOUND" };
    }

    const appError = toAppError(error);
    set.status = appError.statusCode;
    if (appError.statusCode === 503) {
      set.headers["Retry-After"] = "5";
    }
    return appError.toJSON();
  })
  // Elysia's Swagger adapter omits cookie parameters. Project that field from
  // the same compiled route table before the adapter serializes its document.
  .onAfterHandle(({ request, responseValue: response }) => {
    if (new URL(request.url).pathname !== "/swagger/json") return response;
    return routeProjectionSource === undefined
      ? response
      : augmentManagementOpenApiDocument(response, routeProjectionSource);
  })
  // Swagger docs
  .use(
    openapi({
      path: "/swagger",
      specPath: "/swagger/json",
      documentation: {
        info: {
          title: "SupaCloud Management API",
          version: "1.0.0",
          description: "API for managing SupaCloud multi-tenant projects",
        },
        tags: [
          { name: "projects", description: "Project management endpoints" },
          {
            name: "organizations",
            description: "Organization management endpoints",
          },
          { name: "user", description: "User profile endpoints" },
          {
            name: "backups",
            description: "Database backup and restore endpoints",
          },
          {
            name: "monitor",
            description: "Database monitoring and health endpoints",
          },
          {
            name: "maintenance",
            description: "High availability and cluster maintenance",
          },
          {
            name: "extensions",
            description: "PostgreSQL extension management (Market)",
          },
          {
            name: "security",
            description: "Firewall and SSL security management",
          },
          {
            name: "storage",
            description: "JuiceFS storage and S3 migration management",
          },
          {
            name: "scaling",
            description: "Auto-scaling and vertical upgrade management",
          },
          { name: "tasks", description: "Background task monitoring" },
          {
            name: "auth",
            description: "Authentication and OAuth provider management",
          },
          {
            name: "frontend",
            description: "Frontend hosting and deployment management",
          },
          {
            name: "webhook",
            description: "GitHub webhook and CI/CD integration",
          },
          {
            name: "sdk-proxy",
            description: "Supabase SDK compatibility proxy endpoints",
          },
        ],
        components: {
          securitySchemes: {
            bearerAuth: {
              type: "http",
              scheme: "bearer",
            },
          },
        },
        security: [{ bearerAuth: [] }],
      },
    }),
  )

  // Rate limit headers + API version (Studio compatibility)
  .onAfterHandle(({ request, set }) => {
    set.headers ??= {};
    applyObservabilityHeaders(set.headers, beginRequestObservability(request));
    set.headers["x-ratelimit-limit"] ??= "1000";
    set.headers["x-ratelimit-remaining"] ??= "999";
    set.headers["x-ratelimit-reset"] ??= String(
      Math.ceil(Date.now() / 60000) * 60,
    );
    set.headers["x-supabase-api-version"] = "2024-01-01";
  })
  .onAfterResponse("global", ({ request, responseValue: response, set }) => {
    const observation = recordRequestObservation(
      request, response instanceof Response ? response.status : Number(set.status || 200),
    );
    if (observation.slow) {
      logger.warn("[Observability] Slow Management API request", {
        requestId: observation.context.requestId,
        traceId: observation.context.traceId,
        durationMs: Math.round(observation.durationMs),
      });
    }
  })

  // Health check (no auth required) — flips to 503 draining during graceful shutdown
  .get("/health", () => {
    if (isManagementDraining) {
      return status(503, { status: "draining", timestamp: new Date().toISOString() });
    }
    return { status: "ok", timestamp: new Date().toISOString() };
  })
  .get("/version", () => ({
    version: pkg.version || "unknown",
    environment: process.env.NODE_ENV || "production",
    api_version: "2024-01-01",
  }))
  .get("/v1/version", () => ({
    version: pkg.version || "unknown",
    environment: process.env.NODE_ENV || "production",
    api_version: "2024-01-01",
  }))
  .get("/metrics", ({ request, set }) => {
    const token = process.env.SUPACLOUD_METRICS_TOKEN?.trim();
    if (token && request.headers.get("authorization") !== `Bearer ${token}`) {
      set.status = 401;
      return { message: "Unauthorized" };
    }
    set.headers["content-type"] = "text/plain; version=0.0.4";
    return renderRequestMetrics();
  })
  .use(studioAuthRoutes)
  // Optional stateless MCP surface for customer-selected AI operations.
  // Keep this before API/static route registration so it is never swallowed
  // by the SPA fallback.
  .use(mcpRoutes)

  .get("/platform/projects", async ({ request, set }) => {
    const rejected = await rejectStudioCompatibilityRequest(request, set);
    if (rejected) return rejected;

    return listStudioCompatibilityProjects();
  })
  .get("/platform/projects/:ref", async ({ request, params, set }) => {
    const rejected = await rejectStudioCompatibilityRequest(request, set);
    if (rejected) return rejected;

    const project = await getStudioCompatibilityProject(params.ref);
    if (!project) {
      set.status = 404;
      return { message: "Project not found", code: "404" };
    }

    return project;
  })
  .get("/platform/organizations", async ({ request, set }) => {
    const rejected = await rejectStudioCompatibilityRequest(request, set);
    if (rejected) return rejected;

    return [{ id: 1, name: "SupaCloud", slug: "supacloud" }];
  })
  .get("/platform/profile", async ({ request, set }) => {
    const rejected = await rejectStudioCompatibilityRequest(request, set);
    if (rejected) return rejected;

    return buildStudioCompatibilityProfile();
  })
  .get("/api/platform/projects", async ({ request, set }) => {
    const rejected = await rejectStudioCompatibilityRequest(request, set);
    if (rejected) return rejected;

    return listStudioCompatibilityProjects();
  })
  .get("/api/platform/projects/:ref", async ({ request, params, set }) => {
    const rejected = await rejectStudioCompatibilityRequest(request, set);
    if (rejected) return rejected;

    const project = await getStudioCompatibilityProject(params.ref);
    if (!project) {
      set.status = 404;
      return { message: "Project not found", code: "404" };
    }

    return project;
  })
  .get("/api/platform/organizations", async ({ request, set }) => {
    const rejected = await rejectStudioCompatibilityRequest(request, set);
    if (rejected) return rejected;

    return [{ id: 1, name: "SupaCloud", slug: "supacloud" }];
  })
  .get("/api/platform/profile", async ({ request, set }) => {
    const rejected = await rejectStudioCompatibilityRequest(request, set);
    if (rejected) return rejected;

    return buildStudioCompatibilityProfile();
  })

  // Compatibility path for manual/lego HTTP-01 challenge files. The default
  // Caddy flow uses Automatic HTTPS with the on-demand permission endpoint.
  .get("/.well-known/acme-challenge/:token", async ({ params, set }) => {
    const token = String(params.token || "");
    if (!/^[A-Za-z0-9_-]+$/.test(token)) {
      set.status = 400;
      return "invalid token";
    }
    const file = Bun.file(`${config.acmeHttpWebroot}/${token}`);
    try {
      if (file.size <= 0) {
        set.status = 404;
        return "not found";
      }
      set.headers["content-type"] = "text/plain; charset=utf-8";
      return await file.text();
    } catch {
      set.status = 404;
      return "not found";
    }
  })

  .use(caddyAskRoutes)

  // WebSocket routes perform their own cookie/project-token authentication.
  .use((await import("./routes/ws")).wsRoutes)

  // Main API Routes
  .use(storageCompatRoutes)
  .group("/storage/v1", (app) => app.use(storageCompatRoutes))
  .use((await import("./routes/sdk-proxy")).sdkProxyRoutes)
  .use(await registerAllRoutes())
  .use(grafanaProxyRoutes)

  // Dashboard & SPA Assets (catch-all for everything else)
  .use(registerStaticAssets())

  // Monitoring and diagnostic endpoints
  .get("/monitor/health", async () => {
    const { HealthChecker } = await import("./infra/health");
    return await HealthChecker.runFullCheck();
  });

routeProjectionSource = app;

/** Read-only projection of the exact route contracts registered in Elysia. */
export const MANAGEMENT_ROUTE_CONTRACTS = collectManagementRouteContracts(app);
/** Routes representable by the Management API OpenAPI document and HTTP client. */
export const MANAGEMENT_DOCUMENTED_ROUTE_CONTRACTS =
  collectManagementDocumentedRouteContracts(app);

/**
 * Return a fresh projection when callers need to observe routes mounted after
 * module initialization. The exported constants above remain stable snapshots.
 */
export function getManagementRouteContracts(
  options: ManagementRouteProjectionOptions = {},
): readonly ManagementRouteContract[] {
  return collectManagementRouteContracts(app, options);
}

/**
 * Gateway-inspired try_files static asset serving.
 *
 * Strategy (mirrors `try_files $uri $uri/ /index.html`):
 *   1. If exact file exists on disk, serve it (with content-negotiation for br/gzip)
 *   2. If path is an immutable asset (/_app/, /assets/) but missing, return 404 (NEVER fallback to HTML)
 *   3. If path has no file extension (SPA route like /project/xxx/tables), serve index.html
 *   4. Last resort: embedded assets fallback
 */
export function registerStaticAssets() {
  // Log directory presence once at startup (no full directory scan)
  try {
    const webConsoleDir = getWebConsoleDir();
    const idx = Bun.file(`${webConsoleDir}/index.html`);
    if (idx.size > 0) {
      logger.info(
        `[StaticAssets] Serving from ${webConsoleDir} (try_files mode)`,
      );
    }
  } catch {
    logger.warn(
      `[StaticAssets] ${getWebConsoleDir()} not found, will use embedded fallback`,
    );
  }

  return new Elysia({ name: "static-assets" }).get("*", async (context) => {
    const { request, set } = context;
    const url = new URL(request.url);
    const path = url.pathname === "/" ? "/index.html" : url.pathname;

    // Grafana proxy must win over the SPA catch-all. Elysia resolves `get("*")`
    // before plugin `.all("/grafana/*")` routes, so delegate Grafana GET requests
    // here without registering a global onRequest hook (which would force body
    // parsing on every request and break SDK proxy streaming bodies).
    if (url.pathname === "/grafana" || url.pathname.startsWith("/grafana/")) {
      return handleGrafanaRequest(request);
    }

    // Do NOT catch API routes
    if (path.startsWith("/api/") || path.startsWith("/v1/")) {
      set.status = 404;
      return { message: "Route not found", code: "404" };
    }

    // --- Step 1: try_files $uri, check exact file on disk ---
    try {
      const acceptEncoding = request.headers.get("accept-encoding") || "";
      let diskFile: string | null = null;
      let encoding: "br" | "gzip" | null = null;

      // Content-negotiation: prefer brotli > gzip > raw
      if (acceptEncoding.includes("br") && staticFileExists(path + ".br")) {
        diskFile = path + ".br";
        encoding = "br";
      } else if (
        acceptEncoding.includes("gzip") &&
        staticFileExists(path + ".gz")
      ) {
        diskFile = path + ".gz";
        encoding = "gzip";
      } else if (staticFileExists(path)) {
        diskFile = path;
      }

      if (diskFile) {
        const file = Bun.file(`${getWebConsoleDir()}${diskFile}`);

        // ETag / 304 Not Modified support
        const etag = `W/"${file.lastModified}-${file.size}"`;
        set.headers["ETag"] = etag;
        if (request.headers.get("if-none-match") === etag) {
          set.status = 304;
          return "";
        }

        const extMatch = path.match(/\.[0-9a-z]+$/i);
        const ext = extMatch ? extMatch[0].toLowerCase() : "";
        set.headers["Content-Type"] =
          MIME_TYPES[ext] || "application/octet-stream";

        // Cache policy: HTML always no-cache; immutable hashed assets get permanent cache.
        // immutable hashed assets get permanent cache; everything else gets short cache.
        if (ext === ".html") {
          set.headers["Cache-Control"] = "no-cache";
        } else if (isImmutableAsset(path) || path.match(/\.[0-9a-f]{8,}\./)) {
          set.headers["Cache-Control"] = "public, max-age=31536000, immutable";
        } else {
          set.headers["Cache-Control"] = "public, max-age=3600";
        }

        if (encoding) {
          set.headers["Content-Encoding"] = encoding;
          set.headers["Vary"] = "Accept-Encoding";
        }

        return file;
      }
    } catch (e: unknown) {
      logger.error("[StaticAssets] FS error:", {
        path,
        error: e instanceof Error ? e.message : String(e),
      });
    }

    // --- Step 2: immutable asset miss, strict 404 (gateway behavior) ---
    // /_app/immutable/... files are content-hashed; if they don't exist, it's a stale reference.
    // Returning index.html here would cause "Expected JS but got text/html" browser errors.
    const isRootIndexFallback = url.pathname === "/" && path === "/index.html";
    if ((isImmutableAsset(path) || hasFileExtension(path)) && !isRootIndexFallback) {
      set.status = 404;
      return "";
    }

    // --- Step 3: SPA fallback, serve index.html (only for navigation routes) ---
    const indexHtml = await getIndexHtml();
    if (indexHtml) {
      return new Response(indexHtml, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-cache",
        },
      });
    }

    // --- Step 4: embedded assets fallback (dev mode / no build dir) ---
    try {
      const ASSETS = await getEmbeddedAssets();
      if (ASSETS) {
        let asset = ASSETS[path];
        if (!asset && !hasFileExtension(path)) {
          asset = ASSETS["/index.html"];
        }

        if (asset) {
          set.headers["Content-Type"] = asset.mimeType as string;
          return Buffer.from(asset.content, "base64");
        }
      }

      set.status = 404;
      return "Asset Not Found.";
    } catch {
      set.status = 404;
      return process.env.NODE_ENV !== "production"
        ? "DEV mode: run 'bun run build:all' to build SPA assets."
        : "App Assets Not Built.";
    }
  });
}

/**
 * Register all route modules
 */
const DISABLED_MUTATION_RECONCILIATION_PATH = /^\/v1\/projects\/[^/]+\/mutations\/[^/]+\/reconcile\/?$/;

function isDisabledMutationReconciliation(request: Request): boolean {
  return request.method.toUpperCase() === "POST"
    && DISABLED_MUTATION_RECONCILIATION_PATH.test(new URL(request.url).pathname);
}

export async function registerAllRoutes(): Promise<AnyElysia> {
  const {
    projectRoutes,
    projectDashboardRoutes: registeredProjectDashboardRoutes,
    projectAdvisorsRoutes,
    projectNotebookRoutes,
    projectSecretsRoutes,
    projectControlSecretsRoutes,
    projectFunctionsRoutes,
    organizationRoutes,
    organizationGovernanceRoutes,
    userRoutes,
    backupRoutes,
    monitorRoutes,
    maintenanceRoutes,
    extensionRoutes,
    databaseExtensionRoutes,
    systemExtensionRoutes,
    securityRoutes,
    storageRoutes,
    projectStorageRoutes,
    scalingRoutes,
    taskRoutes,
    databaseRoutes,
    databaseJitRoutes,
    authRoutes,
    authSmsRoutes,
    wechatAuthRoutes,
    chinaAuthRoutes,
    userManagementRoutes,
    authHooksRoutes,
    authSsoRoutes,
    authOAuthServerRoutes,
    authCustomProviderRoutes,
    authMfaRoutes,
    frontendRoutes,
    applicationRoutes,
    workspaceReleaseRoutes,
    projectDeploymentRoutes,
    webhookRoutes,
    deployRoutes,
    chatRoutes,
    platformSettingsRoutes,
    projectLogsRoutes,
    systemRoutes,
    offlinePackageRoutes,
    diagnosticsRoutes,
    pgredisRoutes,
    taskEventRoutes,
    logDrainRoutes,
    scheduledFunctionRoutes,
    projectMutationRoutes,
    projectReleaseRoutes,
    branchRoutes,
    agentWorkbenchRoutes,
    pgMetaRoutes,
    storageS3Routes,
    autoBranchingRoutes,
    projectRbacRoutes,
    projectWebhookRoutes,
    projectAuditRoutes,
    projectEventRoutes,
    projectCapacityRoutes,
    projectUsageRoutes,
    projectCapabilityRoutes,
    projectAuthHookRuntimeRoutes,
    projectOrganizationRoutes,
    projectCollaboratorRoutes,
    pipelineRoutes,
    databaseWrapperRoutes,
    projectNotificationRoutes,
    projectAiRoutes,
    projectEgressRoutes,
    projectDocumentRoutes,
    projectMediaPipelineRoutes,
    projectSearchRoutes,
    projectKmsRoutes,
    projectErrorRoutes,
    projectRatelimitRoutes,
    storagePostprocessRoutes,
    projectInboundWebhookRoutes,
    projectLockRoutes,
    projectFlagRoutes,
    projectTabularRoutes,
    projectContentRoutes,
    projectLinkRoutes,
    projectComplianceRoutes,
    projectMeteringRoutes,
    projectBrowserRoutes,
    projectAuditSinkRoutes,
    projectPlatformGovernanceRoutes,
    projectSandboxRoutes,
    projectConnectionRoutes,
    projectCrdtRoutes,
    projectMcpRoutes,
    projectSyncRoutes,
    projectRtcRoutes,
    projectInboundEmailRoutes,
    projectModerationRoutes,
  } = await import("./routes");

  return (
    new Elysia({ name: "api-routes" })
      .onRequest(({ request }) => {
        if (isDisabledMutationReconciliation(request)) {
          return status(403, { error: "Mutation reconciliation is not permitted" });
        }
      })
      .use(bffProofBodyCapture)
      // Auth guard runs before every route in this group
      .onBeforeHandle(async ({ request, set }) => {
        const rateLimit = checkRateLimit(request);
        for (const [key, value] of Object.entries(rateLimit.headers)) {
          set.headers[key] = value;
        }
        if (!rateLimit.allowed) {
          set.status = rateLimit.status;
          if (shouldAuditRequest(request)) {
            await logAuditEvent({ request, status: rateLimit.status, action: "rate_limit_denied" });
          }
          return rateLimit.body;
        }

        if (!isS3DataPlaneRequest(request) && !isInvitationAcceptanceRequest(request) && !isAppMcpRequest(request)) {
          const result = await checkAuth(request);
          if (result) {
            set.status = result.status;
            if (shouldAuditRequest(request)) {
              await logAuditEvent({ request, status: result.status, action: "auth_denied" });
            }
            return { message: result.body.error, code: String(result.status) };
          }
        }
      })
      .onAfterHandle(async ({ request, set }) => {
        if (shouldAuditRequest(request)) {
          await logAuditEvent({ request, status: Number(set.status || 200) });
        }
      })
      .onError("global", async ({ request, error, set }) => {
        const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code.toUpperCase().replaceAll("-", "_") : "UNKNOWN";
        if (code === "PARSE") {
          if (shouldAuditRequest(request)) {
            await logAuditEvent({ request, status: 400, action: "error:PARSE" });
          }
          return parseErrorResponse(set, new URL(request.url).pathname);
        }
        if (code === "VALIDATION") {
          if (shouldAuditRequest(request)) {
            await logAuditEvent({ request, status: 400, action: "error:VALIDATION" });
          }
          return validationErrorResponse(set);
        }
        if (shouldAuditRequest(request)) {
          await logAuditEvent({ request, status: Number(set.status || 500), action: `error:${code}` });
        }
        const { isAppError, toAppError } = require("./utils/errors") as typeof import("./utils/errors");
        if (isAppError(error)) {
          set.status = error.statusCode;
          return error.toJSON();
        }
        logger.error(`[API] Unhandled error [${code}]:`, error);
        if (code === "NOT_FOUND") {
          set.status = 404;
          return { message: "Not found", code: "NOT_FOUND" };
        }
        const appError = toAppError(error);
        set.status = appError.statusCode;
        return appError.toJSON();
      })
      .use(projectRoutes)
      .use(registeredProjectDashboardRoutes)
      .use(projectSecretsRoutes)
      .use(projectControlSecretsRoutes)
      .use(projectFunctionsRoutes)
      .use(organizationRoutes)
      .use(organizationGovernanceRoutes)
      .use(userRoutes)
      .use(backupRoutes)
      .use(monitorRoutes)
      .use(maintenanceRoutes)
      .use(extensionRoutes)
      .use(databaseExtensionRoutes)
      .use(systemExtensionRoutes)
      .use(securityRoutes)
      // Register the S3-compatible surface before the generic storage API.
      // Otherwise `/v1/storage/:ref/buckets...` style routes can capture
      // `/v1/storage/:ref/s3/...` requests first.
      .use(storageS3Routes)
      .use(storageRoutes)
      .use(projectStorageRoutes)
      .use(scalingRoutes)
      .use(taskRoutes)
      .use(databaseRoutes)
      .use(databaseJitRoutes)
      .use(authRoutes)
      .use(authSmsRoutes)
      .use(authRuntimeRoutes)
      .use(wechatAuthRoutes)
      .use(chinaAuthRoutes)
      .use(userManagementRoutes)
      .use(authHooksRoutes)
      .use(authSsoRoutes)
      .use(authOAuthServerRoutes)
      .use(authCustomProviderRoutes)
      .use(authMfaRoutes)
      .use(frontendRoutes)
      .use(applicationRoutes)
      .use(workspaceReleaseRoutes)
      .use(projectDeploymentRoutes)
      .use(webhookRoutes)
      .use(deployRoutes)
      .use(chatRoutes)
      .use(platformSettingsRoutes)
      .use(projectLogsRoutes)
      .use(projectAdvisorsRoutes)
      .use(projectNotebookRoutes)
      .use(appMcpRoutes)
      .use(systemRoutes)
      .use(offlinePackageRoutes)
      .use(diagnosticsRoutes)
      .use(pgredisRoutes)
      .use(taskEventRoutes)
      .use(logDrainRoutes)
      .use(scheduledFunctionRoutes)
      .use(projectMutationRoutes)
      .use(projectReleaseRoutes)
      .use(branchRoutes)
      .use(agentWorkbenchRoutes)
      .use(pgMetaRoutes)
      .use(autoBranchingRoutes)
      .use(projectRbacRoutes)
      .use(projectWebhookRoutes)
      .use(projectAuditRoutes)
      .use(projectEventRoutes)
      .use(projectCapacityRoutes)
      .use(projectUsageRoutes)
      .use(projectCapabilityRoutes)
      .use(projectAuthHookRuntimeRoutes)
      .use(projectOrganizationRoutes)
      .use(projectCollaboratorRoutes)
      .use(pipelineRoutes)
      .use(databaseWrapperRoutes)
      .use(projectNotificationRoutes)
      .use(projectAiRoutes)
      .use(projectEgressRoutes)
      .use(projectDocumentRoutes)
      .use(projectMediaPipelineRoutes)
      .use(projectSearchRoutes)
      .use(projectKmsRoutes)
      .use(projectErrorRoutes)
      .use(projectRatelimitRoutes)
      .use(storagePostprocessRoutes)
      .use(projectInboundWebhookRoutes)
      .use(projectLockRoutes)
      .use(projectFlagRoutes)
      .use(projectTabularRoutes)
      .use(
        (new Elysia({ name: "platform-wave2-wave3-routes" })
          .use(projectContentRoutes)
          .use(projectLinkRoutes)
          .use(projectComplianceRoutes)
          .use(projectMeteringRoutes)
          .use(projectBrowserRoutes)
          .use(projectAuditSinkRoutes)
          .use(projectPlatformGovernanceRoutes)
          .use(projectSandboxRoutes)
          .use(projectConnectionRoutes)
          .use(projectCrdtRoutes)
          .use(projectMcpRoutes)
          .use(projectSyncRoutes)
          .use(projectRtcRoutes)
          .use(projectInboundEmailRoutes)
          .use(projectModerationRoutes)) as unknown as AnyElysia,
      )
  ) as AnyElysia;
}

function readArgValue(...names: string[]) {
  for (const name of names) {
    const index = args.indexOf(name);
    if (index >= 0 && index + 1 < args.length) {
      const value = args[index + 1];
      if (value && !value.startsWith("-")) return value;
    }
  }
  return undefined;
}

/**
 * Auto-detect and stop orphan systemd services for deleted/missing projects.
 * Runs on startup to prevent resource waste from failed cleanup sagas.
 */
async function cleanupOrphanServices() {
  const { $ } = await import("bun");
  const { sql: metaSql } = await import("./db");

  // Get all active project refs from database
  const activeProjects =
    await metaSql`SELECT ref FROM projects WHERE status != 'deleted'`;
  const activeRefs = new Set(
    activeProjects.map((p: Record<string, unknown>) => p.ref),
  );

  // List running supacloud-gotrue and supacloud-postrust services
  const result =
    await $`systemctl list-units 'supacloud-gotrue@*' 'supacloud-postrust@*' --all --plain --no-pager`
      .nothrow()
      .quiet();
  const output = result.text();

  const serviceRegex = /supacloud-(gotrue|postrust)@([^.]+)\.service/g;
  let match;
  let orphanCount = 0;

  while ((match = serviceRegex.exec(output)) !== null) {
    const ref = match[2];
    if (!activeRefs.has(ref)) {
      const unitName = `supacloud-${match[1]}@${ref}.service`;
      logger.info(`[OrphanCleanup] Stopping orphan service: ${unitName}`);
      await $`systemctl stop ${unitName}`.nothrow().quiet();
      await $`systemctl disable ${unitName}`.nothrow().quiet();
      orphanCount++;
    }
  }

  if (orphanCount > 0) {
    await $`systemctl daemon-reload`.nothrow().quiet();
    logger.info(`[OrphanCleanup] Stopped ${orphanCount} orphan service(s).`);
  } else {
    logger.info("[OrphanCleanup] No orphan services detected.");
  }
}

async function recoverDatabaseReplacementsBeforeServe(): Promise<void> {
  const { branchService } = await import("./services/branch.service");
  let lastResult = { checked: 0, recovered: 0, pending: 0 };
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    lastResult = await branchService.recoverInterruptedReplacements();
    if (lastResult.pending === 0) break;
    logger.warn("[Bootstrap] Database replacement recovery still pending", {
      attempt,
      ...lastResult,
    });
    if (attempt < 3) await Bun.sleep(attempt * 500);
  }
  if (lastResult.checked > 0) {
    logger.info("[Bootstrap] Database replacement recovery sweep completed", lastResult);
  }
}

/**
 * Core logic: Based on command line arguments, decide whether to execute a single task or start the API server.
 */
async function bootstrap() {
  if (args.includes("--control-plane-upgrade-preflight")) {
    const {
      runControlPlaneUpgradePreflight,
      upgradeFailureReceiptLine,
    } = await import("./upgrade");
    try {
      await runControlPlaneUpgradePreflight();
      process.exit(0);
    } catch (err: unknown) {
      console.error(upgradeFailureReceiptLine(err));
      process.exit(1);
    }
  } else if (args.includes("--init-db")) {
    const { initDatabase } = await import("./db/init");
    try {
      await initDatabase();
      logger.info("Database initialized successfully!");
      process.exit(0);
    } catch (err: unknown) {
      logger.error("Failed to initialize database:", {
        error: err instanceof Error ? err.message : String(err),
      });
      process.exit(err instanceof ControlPlaneDatabaseGuardError
        ? CONTROL_PLANE_DATABASE_GUARD_EXIT_CODE
        : 1);
    }
  } else if (args.includes("install") || args.includes("--install")) {
    const { runInstall } = await import("./install");
    const forceYes = args.includes("--yes") || args.includes("-y");
    try {
      await runInstall({ forceYes });
      process.exit(0);
    } catch (err: unknown) {
      logger.error("Installation aborted:", {
        error: err instanceof Error ? err.message : String(err),
      });
      process.exit(1);
    }
  } else if (args.includes("upgrade") || args.includes("--upgrade")) {
    const { runUpgrade } = await import("./upgrade");
    const forceYes = args.includes("--yes") || args.includes("-y");
    const targetVersion = readArgValue("--target-version", "--release", "--version");
    const edgeRuntimeVersion = readArgValue("--edge-runtime-version");
    const assetBundleDir = readArgValue("--asset-bundle-dir");
    try {
      if (args.includes("--edge-runtime-version") && !edgeRuntimeVersion) {
        throw new Error("--edge-runtime-version requires an exact stable version");
      }
      if (args.includes("--asset-bundle-dir") && !assetBundleDir) {
        throw new Error("--asset-bundle-dir requires an absolute protected directory");
      }
      await runUpgrade({
        forceYes,
        ...(targetVersion === undefined ? {} : { targetVersion }),
        ...(edgeRuntimeVersion === undefined ? {} : { edgeRuntimeVersion }),
        ...(assetBundleDir === undefined ? {} : { assetBundleDir }),
      });
      process.exit(0);
    } catch (err: unknown) {
      logger.error("Upgrade aborted:", {
        error: err instanceof Error ? err.message : String(err),
      });
      process.exit(1);
    }
  } else if (args.includes("bootstrap-ui") || args.includes("--bootstrap-ui")) {
    const { startBootstrapSetupUiServer } = await import("./bootstrap-ui");
    const host = readArgValue("--host") ?? "127.0.0.1";
    const portRaw = readArgValue("--port");
    const port = portRaw ? Number.parseInt(portRaw, 10) : 9443;
    const bundleRoot = path.resolve(readArgValue("--bundle-root") ?? process.cwd());
    const configOutputPath = path.resolve(
      readArgValue("--config-output")
        ?? process.env["SUPACLOUD_INSTALL_CONFIG_FILE"]
        ?? "/etc/supabase/install.env",
    );
    const running = await startBootstrapSetupUiServer({
      host,
      port: Number.isSafeInteger(port) && port > 0 ? port : 9443,
      bundleRoot,
      configOutputPath,
      onExecuteInstall: async (plan, selectedAddons) => {
        const { runBootstrapPlanInstall } = await import("./install");
        await runBootstrapPlanInstall(plan, selectedAddons, { bundleRoot, configOutputPath });
      },
    });
    logger.info(`[BootstrapUI] Visual Offline Setup Wizard listening at ${running.url}`);
    logger.info(`[BootstrapUI] SSH Port-Forward Tunnel: ${running.sshTunnelHint}`);
  } else if (args.includes("doctor") || args.includes("--doctor")) {
    const { runDoctor } = await import("./doctor");
    const skipSmokeTest = args.includes("--skip-smoke-test");
    const forceYes = args.includes("--yes") || args.includes("-y");
    try {
      await runDoctor({ skipSmokeTest, forceYes });
      process.exit(0);
    } catch (err: unknown) {
      logger.error("Doctor scan failed:", {
        error: err instanceof Error ? err.message : String(err),
      });
      process.exit(1);
    }
  } else if (args[0] === "project") {
    const {
      handleProjectCreate,
      handleProjectList,
      handleProjectGet,
      handleProjectServices,
      handleProjectRuntimeSnapshot,
      handleProjectServiceControl,
      handleProjectDelete,
      handleProjectPause,
      handleProjectRestore,
      handleProjectRestart,
      handleProjectKeys,
      handleProjectRotateKeys,
      handleProjectRotateOpaqueKeys,
      printProjectHelp,
    } = await import("./cli/project");
    const subCommand = args[1];
    if (args.slice(2).some((arg) => arg === "--help" || arg === "-h")) {
      printProjectHelp();
      process.exit(0);
    }
    switch (subCommand) {
      case "create":
        await handleProjectCreate(args.slice(2));
        break;
      case "list":
      case "ls":
        await handleProjectList();
        break;
      case "get":
        if (!args[2]) {
          logger.error("Error: project ref required");
          printProjectHelp();
          process.exit(1);
        }
        await handleProjectGet(args[2]);
        break;
      case "services":
        if (!args[2]) {
          logger.error("Error: project ref required");
          printProjectHelp();
          process.exit(1);
        }
        await handleProjectServices(args[2], args.slice(3));
        break;
      case "runtime-snapshot":
        if (!args[2]) {
          logger.error("Error: project ref required");
          printProjectHelp();
          process.exit(1);
        }
        await handleProjectRuntimeSnapshot(args[2], args.slice(3));
        break;
      case "service":
        await handleProjectServiceControl(args.slice(2));
        break;
      case "delete":
      case "rm":
        if (!args[2]) {
          logger.error("Error: project ref required");
          printProjectHelp();
          process.exit(1);
        }
        await handleProjectDelete(args[2], args.slice(3));
        break;
      case "pause":
        if (!args[2]) {
          logger.error("Error: project ref required");
          printProjectHelp();
          process.exit(1);
        }
        await handleProjectPause(args[2]);
        break;
      case "restore":
        if (!args[2]) {
          logger.error("Error: project ref required");
          printProjectHelp();
          process.exit(1);
        }
        await handleProjectRestore(args[2]);
        break;
      case "restart":
        if (!args[2]) {
          logger.error("Error: project ref required");
          printProjectHelp();
          process.exit(1);
        }
        await handleProjectRestart(args[2]);
        break;
      case "keys":
        if (!args[2]) {
          logger.error("Error: project ref required");
          printProjectHelp();
          process.exit(1);
        }
        await handleProjectKeys(args[2]);
        break;
      case "rotate-keys":
        if (!args[2]) {
          logger.error("Error: project ref required");
          printProjectHelp();
          process.exit(1);
        }
        await handleProjectRotateKeys(args[2], args.slice(3));
        break;
      case "rotate-opaque-keys":
        if (!args[2]) {
          logger.error("Error: project ref required");
          printProjectHelp();
          process.exit(1);
        }
        await handleProjectRotateOpaqueKeys(args[2], args.slice(3));
        break;
      case "--help":
      case "-h":
      default:
        printProjectHelp();
        process.exit(0);
    }
    process.exit(0);
  } else if (args[0] === "runtime") {
    const { handleRuntimeReconcile, printRuntimeHelp } = await import("./cli/runtime");
    const subCommand = args[1];
    if (!subCommand || subCommand === "--help" || subCommand === "-h") {
      printRuntimeHelp();
      process.exit(0);
    }
    if (subCommand === "reconcile") {
      await handleRuntimeReconcile(args.slice(2));
      process.exit(0);
    }
    logger.error(`Unknown runtime subcommand: ${subCommand}`);
    printRuntimeHelp();
    process.exit(1);
  } else if (args[0] === "realtime") {
    const { handleRealtimeReconcile, printRealtimeHelp } = await import("./cli/realtime");
    const subCommand = args[1];
    if (!subCommand || subCommand === "--help" || subCommand === "-h") {
      printRealtimeHelp();
      process.exit(0);
    }
    if (subCommand === "reconcile") {
      await handleRealtimeReconcile(args.slice(2));
      process.exit(0);
    }
    logger.error(`Unknown realtime subcommand: ${subCommand}`);
    printRealtimeHelp();
    process.exit(1);
  } else if (args.includes("start") || args.includes("up")) {
    const { handleStart } = await import("./cli/lifecycle");
    await handleStart();
    process.exit(0);
  } else if (args.includes("stop") || args.includes("down")) {
    const { handleStop } = await import("./cli/lifecycle");
    await handleStop();
    process.exit(0);
  } else if (args.includes("status") || args.includes("check")) {
    const { handleStatus } = await import("./cli/lifecycle");
    await handleStatus();
    process.exit(0);
  } else if (args[0] === "logs") {
    const { handleLogs } = await import("./cli/lifecycle");
    const serviceTarget =
      args[1] && !args[1].startsWith("-") ? args[1] : undefined;
    await handleLogs(serviceTarget);
    process.exit(0);
  } else if (args.includes("--version") || args.includes("-v")) {
    const pkg = await import("../package.json");
    logger.info(`SupaCloud Version: ${pkg.version}`);
    process.exit(0);
  } else if (args.includes("--help") || args.includes("-h")) {
    process.exit(0);
  } else if (isServerStartupInvocation(args)) {
    const activeRole = resolveManagementProcessRole(args);
    setActiveProcessRole(activeRole);
    const roleCaps = getProcessRoleCapabilities(activeRole);
    logger.info(`[Bootstrap] Starting SupaCloud process role: ${activeRole}`, {
      runHttpServer: roleCaps.runHttpServer,
      runControlReconcilers: roleCaps.runControlReconcilers,
      runHeavyWorkers: roleCaps.runHeavyWorkers,
      runWorkerHealthServer: roleCaps.runWorkerHealthServer,
    });

    if (roleCaps.runHttpServer) {
      const { validateRealtimeSecretConfiguration } = await import("./services/realtime.service");
      validateRealtimeSecretConfiguration();
      const { ensureSystemdUnitBrokerForStartup } = await import(
        "./services/systemd-unit-broker-maintenance"
      );
      ensureSystemdUnitBrokerForStartup({ logger });
      const { sql: controlPlaneSql } = await import("./db");
      const { assertPlatformMigrationCompleted } = await import("./db/audit-chain-migration");
      const {
        ensurePlatformV2SchemaInTransaction,
        migrateLegacyProjectWebhooks,
        migrateLegacyProviderLinkingConfig,
        migrateWebhookSecretsToControlStore,
      } = await import("./db/platform-v2");
      await ensurePlatformV2SchemaInTransaction(controlPlaneSql);
      await assertPlatformMigrationCompleted(controlPlaneSql);
      await migrateLegacyProjectWebhooks(controlPlaneSql);
      await migrateWebhookSecretsToControlStore(controlPlaneSql);
      await migrateLegacyProviderLinkingConfig(controlPlaneSql);

      const { migratePostrustNaming } = await import("./services/postrust-naming-migration");
      const namingMigration = await migratePostrustNaming();
      if (namingMigration.changed) {
        logger.warn("[Bootstrap] Migrated Postrust runtime names to Postrust", namingMigration);
      }

      const { jitDatabaseAccessService } = await import("./services/jit-database-access.service");
      const jitGatewayState = await jitDatabaseAccessService.startGateway();
      if (jitGatewayState.errors.length > 0) {
        logger.error("[JitDatabaseGateway] Some persisted bindings were not restored", {
          started: jitGatewayState.started,
          errors: jitGatewayState.errors,
        });
      }

      try {
        const { moved } = await migrateLegacyVersionArtifacts();
        if (moved > 0) {
          logger.info(`[EdgeFunction] Migrated ${moved} legacy version artifact(s) into .versions/`);
        }
      } catch (err: unknown) {
        logger.error("Failed to migrate legacy edge-function version artifacts", {
          error: err instanceof Error ? err.message : String(err),
        });
        process.exit(1);
      }

      await recoverDatabaseReplacementsBeforeServe();

      await waitForGatewayBeforeServe();

      const { recoverFrontendReleasesBeforeServe } =
        await import("./workers/frontend-release-recovery.worker");
      await recoverFrontendReleasesBeforeServe();

      await reconcileGatewayBeforeServe();

    Bun.serve({
      port: config.port,
      maxRequestBodySize: config.maxRequestBodySize,
      idleTimeout: 255,
      websocket: {
        open(ws) {
          const data = ws.data as unknown as {
            kind?: "tasks" | "realtimeProxy";
            upstreamUrl: string;
            requestHeaders: Record<string, string>;
            upstream?: WebSocket;
            __buffer?: string[];
          };
          if (data.kind === "tasks") {
            void openTaskWebSocket(ws as never);
            return;
          }
          const { upstreamUrl, requestHeaders } = data;
          const WebSocketWithHeaders = WebSocket as typeof WebSocket & {
            new (url: string, options: Bun.WebSocketOptions): WebSocket;
          };
          const upstream = new WebSocketWithHeaders(upstreamUrl, {
            headers: requestHeaders,
          });

          data.upstream = upstream;

          upstream.addEventListener("open", () => {
            const buffer = data.__buffer;
            if (buffer) {
              for (const msg of buffer) {
                upstream.send(msg);
              }
              data.__buffer = [];
            }
          });

          upstream.addEventListener("message", (event: MessageEvent) => {
            try {
              ws.send(event.data as string | ArrayBufferLike);
            } catch {
              // downstream closed, will be cleaned up in close handler
            }
          });

          upstream.addEventListener("close", (event: CloseEvent) => {
            try {
              ws.close(event.code, event.reason);
            } catch {
              /* already closed */
            }
          });

          upstream.addEventListener("error", () => {
            try {
              ws.close(1011, "Upstream connection error");
            } catch {
              /* already closed */
            }
          });
        },
        message(ws, message) {
          const data = ws.data as unknown as {
            kind?: "tasks" | "realtimeProxy";
            upstream?: WebSocket;
            __buffer?: string[];
          };
          if (data.kind === "tasks") {
            void messageTaskWebSocket(ws as never, message);
            return;
          }
          const upstream = data.upstream;
          if (!upstream) return;

          if (upstream.readyState === WebSocket.OPEN) {
            if (typeof message === "string") {
              upstream.send(message);
            } else {
              upstream.send(message as unknown as ArrayBuffer);
            }
          } else if (upstream.readyState === WebSocket.CONNECTING) {
            if (!data.__buffer) {
              data.__buffer = [];
            }
            data.__buffer.push(message as string);
          }
        },
        close(ws, code, reason) {
          const data = ws.data as unknown as { kind?: "tasks" | "realtimeProxy" };
          if (data.kind === "tasks") {
            closeTaskWebSocket(ws as never);
            return;
          }
          const upstream = (ws.data as unknown as { upstream?: WebSocket })
            ?.upstream;
          if (upstream && upstream.readyState !== WebSocket.CLOSED) {
            try {
              upstream.close(code, reason);
            } catch {
              /* already closed */
            }
          }
        },
      },
      async fetch(request: Request, server: Bun.Server<unknown>) {
        recordRequestPeerAddress(request, server.requestIP(request)?.address);
        const url = new URL(request.url);

        // ── Realtime WebSocket proxy ──────────────────────────────
        // Published supabase-js upgrades for /realtime/v1 are proxied to the
        // Realtime gateway (Rust by default). There is no LISTEN/NOTIFY failover.
        if (
          url.pathname === "/ws/tasks" &&
          request.headers.get("upgrade")?.toLowerCase() === "websocket"
        ) {
          const upgraded = server.upgrade(request, {
            data: { kind: "tasks", request },
          });
          if (upgraded) return undefined;
          return new Response("WebSocket upgrade failed", { status: 500 });
        }

        if (
          url.pathname.startsWith("/realtime/v1") &&
          request.headers.get("upgrade")?.toLowerCase() === "websocket"
        ) {
          const apikey = request.headers.get("apikey") || url.searchParams.get("apikey") || "";
          if (!apikey) {
            return new Response("Missing apikey", { status: 401 });
          }

          const resolvedApiKey = await resolveProjectApiKey(apikey);
          const projectRef = resolvedApiKey?.ref || "";

          if (!resolvedApiKey || !projectRef) {
            return new Response("Invalid apikey", { status: 401 });
          }

          const requestedRef =
            request.headers.get("x-project-ref") ||
            request.headers.get("x-supabase-project") ||
            url.searchParams.get("ref") ||
            "";
          if (requestedRef && requestedRef !== projectRef) {
            return new Response("Project reference does not match apikey", { status: 403 });
          }

          const translatedCredentials = translateRealtimeProxyCredentials({
            url,
            requestHeaders: request.headers,
            candidateKey: apikey,
            resolved: resolvedApiKey,
          });
          // The Realtime gateway expects /socket/websocket, not /realtime/v1/websocket.
          const upstreamUrl = publicRealtimeUpstream(
            config.realtimeAdminUrl,
            url.pathname,
            translatedCredentials.search,
          );
          // Forward relevant request headers and align websocket proxy headers with HTTP sdk-proxy.
          const requestHeaders = translatedCredentials.forwardHeaders;
          // Supabase Realtime identifies tenants by extracting the first subdomain
          // from the Host header and matching it against registered external_id
          // (which is the project ref). Custom domains like "sapi.aorist.net" would
          // extract "sapi" instead of the project ref, breaking tenant resolution.
          // Therefore, the Host header to the Realtime gateway must always use the ref-based format.
          const isCI = process.env.CI === "true" || process.env.GITHUB_ACTIONS === "true";
          const tenantHost = isCI
            ? "realtime-dev.supabase-realtime"
            : `${projectRef}.api.${config.baseDomain}`;
          requestHeaders["host"] = tenantHost;
          requestHeaders["x-forwarded-host"] = url.host;
          requestHeaders["x-project-ref"] = projectRef;
          requestHeaders["x-forwarded-proto"] = url.protocol.replace(":", "");
          requestHeaders["x-forwarded-for"] =
            request.headers.get("x-forwarded-for") || "127.0.0.1";

          const upgraded = server.upgrade(request, {
            data: { kind: "realtimeProxy", upstreamUrl, requestHeaders, projectRef },
          });
          if (upgraded) return undefined; // Bun will handle the WebSocket
          return new Response("WebSocket upgrade failed", { status: 500 });
        }

        // Everything else goes through Elysia
        return withLogicalBackupMutationTimeoutController(
          request,
          server,
          () => app.fetch(request),
        );
      },
    });
    }

    if (roleCaps.runControlReconcilers) {
      const { cleanupFailedSystemdUnitBrokerJobs } = await import(
        "./services/systemd-unit-broker-maintenance"
      );
      try {
        await cleanupFailedSystemdUnitBrokerJobs({ logger });
      } catch (err: unknown) {
        logger.warn("[Bootstrap] Failed to clear stale systemd-unit broker jobs (non-fatal)", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      const { taskWorker } = await import("./services/task.worker");
      taskWorker.start();
      const { applicationDeploymentWorker } = await import("./routes");
      applicationDeploymentWorker.start();

      const { startStorageReconcileWorker } =
        await import("./workers/storage-reconcile.worker");
      startStorageReconcileWorker();

      const { startStorageLifecycleWorker } =
        await import("./services/storage-versioning");
      startStorageLifecycleWorker();

      const { startRuntimeReconcileWorker } =
        await import("./workers/runtime-reconcile.worker");
      startRuntimeReconcileWorker();

      const { startScaleToZeroWorker } =
        await import("./workers/scale-to-zero.worker");
      startScaleToZeroWorker();

      const { startBranchReplacementRecoveryWorker } =
        await import("./workers/branch-replacement-recovery.worker");
      startBranchReplacementRecoveryWorker();

      const { applicationPreviews } = await import("./routes");
      const { startApplicationPreviewCleanupWorker } =
        await import("./workers/application-preview-cleanup.worker");
      startApplicationPreviewCleanupWorker(applicationPreviews);

      const { startFrontendReleaseRecoveryWorker } =
        await import("./workers/frontend-release-recovery.worker");
      startFrontendReleaseRecoveryWorker();

      const { startGatewayHealthWorker } = await import("./workers/gateway-health.worker");
      startGatewayHealthWorker();

      const { startGraphqlAllowlistInvalidation } = await import("./services/graphql-allowlist-invalidation.service");
      startGraphqlAllowlistInvalidation();

      const { postgresMajorUpgradeService } = await import("./services/postgres-major-upgrade.service");
      postgresMajorUpgradeService.startWorker();

      if (config.pgWakeProxyEngine === "legacy-bun") {
        const { startConfiguredPgWakeProxy } = await import("./services/pg-wake-proxy.service");
        startConfiguredPgWakeProxy();
      } else {
        logger.info(
          "[Bootstrap] Rust supacloud-jit-gateway owns PostgreSQL scale-to-zero wake proxy (single-track default)",
          { controlUrl: config.jitDatabaseGatewayControlUrl },
        );
      }

      await ensureEdgeFunctionLogsForExistingProjects();

      if (config.edgeRuntimeMode === "embedded") {
        const { edgeRuntimeManager } =
          await import("./plugins/edge-runtime-manager");
        edgeRuntimeManager
          .start()
          .catch((err: unknown) =>
            logger.error("[EdgeRuntime] Failed to start", {
              error: err instanceof Error ? err.message : String(err),
            }),
          );
      } else {
        logger.info("[EdgeRuntime] External runtime mode enabled; skipping embedded child process startup.");
      }

      // Auto-detect and stop orphan services for deleted projects
      cleanupOrphanServices().catch((err) =>
        logger.warn(
          "[Bootstrap] Orphan service cleanup failed (non-fatal):",
          err,
        ),
      );
    }

    if (roleCaps.runHeavyWorkers) {
      activeWorkerNames.length = 0;
      const { startPgflowTaskWorker } = await import("./workers/pgflow-task.worker");
      startPgflowTaskWorker();
      activeWorkerNames.push("pgflow-task");

      if (config.asyncSchedulerEngine === "legacy-bun") {
        const { backgroundFunctionWorker } = await import("./services/background-function-worker");
        backgroundFunctionWorker.start();
        activeWorkerNames.push("background-function");

        const { scheduledFunctionWorker } = await import("./workers/scheduled-function.worker");
        scheduledFunctionWorker.start();
        activeWorkerNames.push("scheduled-function");
      } else {
        logger.info(
          "[Bootstrap] Rust supacloud-worker-supervisor owns background-function, scheduled-function, and webhook-delivery (single-track default)",
          { endpoint: config.rustWorkerSupervisorInternal },
        );
      }

      if (config.logPipelineEngine === "legacy-bun") {
        const { startLogDrainForwarder } = await import("./workers/log-drain-forwarder.worker");
        startLogDrainForwarder();
        activeWorkerNames.push("log-drain-forwarder");

        const { startLocalLogCollector } = await import("./workers/local-log-collector.worker");
        startLocalLogCollector();
        activeWorkerNames.push("local-log-collector");
      } else {
        logger.info(
          "[Bootstrap] Rust supacloud-worker-supervisor owns local-log-collector and log-drain-forwarder (single-track default)",
          { endpoint: config.rustWorkerSupervisorInternal },
        );
      }

      if (config.asyncSchedulerEngine === "legacy-bun") {
        const { startWebhookDeliveryWorker } = await import("./workers/webhook-delivery.worker");
        startWebhookDeliveryWorker();
        activeWorkerNames.push("webhook-delivery");
      }

      const { startStoragePostprocessWorker } = await import("./workers/storage-postprocess.worker");
      startStoragePostprocessWorker();
      activeWorkerNames.push("storage-postprocess");

      const { startHybridSearchSyncWorker } = await import("./workers/hybrid-search-sync.worker");
      startHybridSearchSyncWorker();
      activeWorkerNames.push("hybrid-search-sync");

      const { startPlatformJobsWorker } = await import("./workers/platform-jobs.worker");
      startPlatformJobsWorker();
      activeWorkerNames.push("platform-jobs");
    }

    if (roleCaps.runWorkerHealthServer) {
      workerHealthServerHandle = startWorkerHealthServer({
        role: activeRole,
        isDraining: () => isManagementDraining,
        activeWorkers: () => [...activeWorkerNames],
      });
      if (workerHealthServerHandle) {
        logger.info(
          `[Bootstrap] Worker health probe listening at http://localhost:${workerHealthServerHandle.port}`,
        );
      }
    }

    if (roleCaps.runHttpServer) {
      logger.info(`
    ============================================================
             SupaCloud Management API (role=${activeRole})
    ------------------------------------------------------------
      Server running at: http://localhost:${config.port}
      Swagger docs at:   http://localhost:${config.port}/swagger
    ============================================================
    `);
    } else {
      logger.info(`
    ============================================================
             SupaCloud Worker Runtime (role=${activeRole})
    ------------------------------------------------------------
      Active workers: ${activeWorkerNames.join(", ")}
    ============================================================
    `);
    }
  } else {
    logger.error(`Unknown command or argument: ${args.join(" ")}`);
    process.exit(1);
  }
}

export function startManagementApi(): void {
  void runBootstrapOrExit(bootstrap);

  const shutdown = async (signal: string) => {
    isManagementDraining = true;
    const roleCaps = getProcessRoleCapabilities(getActiveProcessRole());
    logger.info(`\nReceived ${signal}. Gracefully shutting down (role=${roleCaps.role}, draining ready health probes)...`);
    try {
      workerHealthServerHandle?.stop();
      workerHealthServerHandle = null;
      if (roleCaps.runControlReconcilers) {
        const { taskWorker } = await import("./services/task.worker");
        taskWorker.stop();
        const { applicationDeploymentWorker } = await import("./routes");
        await applicationDeploymentWorker.stop();
        if (config.edgeRuntimeMode === "embedded") {
          const { edgeRuntimeManager } =
            await import("./plugins/edge-runtime-manager");
          edgeRuntimeManager.stop();
        }
        const { stopStorageReconcileWorker } =
          await import("./workers/storage-reconcile.worker");
        stopStorageReconcileWorker();
        const { stopRuntimeReconcileWorker } =
          await import("./workers/runtime-reconcile.worker");
        stopRuntimeReconcileWorker();
        const { stopScaleToZeroWorker } =
          await import("./workers/scale-to-zero.worker");
        stopScaleToZeroWorker();
        const { stopBranchReplacementRecoveryWorker } =
          await import("./workers/branch-replacement-recovery.worker");
        stopBranchReplacementRecoveryWorker();
        const { stopApplicationPreviewCleanupWorker } =
          await import("./workers/application-preview-cleanup.worker");
        await stopApplicationPreviewCleanupWorker();
        const { stopFrontendReleaseRecoveryWorker } =
          await import("./workers/frontend-release-recovery.worker");
        stopFrontendReleaseRecoveryWorker();
        const { stopGatewayHealthWorker } =
          await import("./workers/gateway-health.worker");
        stopGatewayHealthWorker();
        const { stopGraphqlAllowlistInvalidation } = await import("./services/graphql-allowlist-invalidation.service");
        stopGraphqlAllowlistInvalidation();
        const { postgresMajorUpgradeService } = await import("./services/postgres-major-upgrade.service");
        postgresMajorUpgradeService.stopWorker();
        if (config.pgWakeProxyEngine === "legacy-bun") {
          const { stopConfiguredPgWakeProxy } = await import("./services/pg-wake-proxy.service");
          stopConfiguredPgWakeProxy();
        }
      }
      if (roleCaps.runHeavyWorkers) {
        const { stopPgflowTaskWorker } = await import("./workers/pgflow-task.worker");
        await stopPgflowTaskWorker();
        if (config.asyncSchedulerEngine === "legacy-bun") {
          const { backgroundFunctionWorker } =
            await import("./services/background-function-worker");
          backgroundFunctionWorker.stop();
          const { scheduledFunctionWorker } =
            await import("./workers/scheduled-function.worker");
          scheduledFunctionWorker.stop();
          const { stopWebhookDeliveryWorker } =
            await import("./workers/webhook-delivery.worker");
          stopWebhookDeliveryWorker();
        }
        if (config.logPipelineEngine === "legacy-bun") {
          const { stopLogDrainForwarder } =
            await import("./workers/log-drain-forwarder.worker");
          stopLogDrainForwarder();
          const { stopLocalLogCollector } =
            await import("./workers/local-log-collector.worker");
          stopLocalLogCollector();
        }
        const { stopStoragePostprocessWorker } =
          await import("./workers/storage-postprocess.worker");
        stopStoragePostprocessWorker();
        const { stopHybridSearchSyncWorker } =
          await import("./workers/hybrid-search-sync.worker");
        stopHybridSearchSyncWorker();
        const { stopPlatformJobsWorker } =
          await import("./workers/platform-jobs.worker");
        stopPlatformJobsWorker();
      }
      if (roleCaps.runHttpServer) {
        const { jitDatabaseAccessService } = await import("./services/jit-database-access.service");
        jitDatabaseAccessService.stopGateway();
      }
    } catch (e: unknown) {
      logger.debug("[index] suppressed error", {
        error: e instanceof Error ? e.message : String(e),
      });
    }

    try {
      const { shutdownManagementOtlpExporter } = await import("./utils/otlp-exporter");
      await shutdownManagementOtlpExporter();
    } catch (e: unknown) {
      logger.debug("[index] suppressed error", {
        error: e instanceof Error ? e.message : String(e),
      });
    }

    try {
      await closeDb();
      logger.info("Database connections released.");
    } catch (e: unknown) {
      logger.debug("[index] suppressed error", {
        error: e instanceof Error ? e.message : String(e),
      });
    }

    process.exit(0);
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

if (import.meta.main) {
  startManagementApi();
}

export { app };
