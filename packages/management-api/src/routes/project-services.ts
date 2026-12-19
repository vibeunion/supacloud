/**
 * Project Service Control Routes
 * Handles: health, status, usage, restart, individual service control
 */
import { Elysia, t, status } from "elysia";
import { config } from "../config";
import { projectService } from "../services";
import {
  getAuthContext,
  requireAdminAuth,
  requireProjectOrAdminAuth,
} from "../middleware/auth";
import { $ } from "bun";
import { tenantRuntimeService, postrustAdminPort } from "../services/tenant-runtime.service";
import {
  DataPlaneUnavailableError,
  dataPlaneRuntimeService,
} from "../services/dataplane-runtime.service";
import {
  getShadowReport,
  parseDataPlaneShadowConfig,
  resetShadowReport,
} from "../services/dataplane-shadow.service";
import { normalizeProjectConfig } from "../utils/project-config";
import { runtimeSnapshotService } from "../services/runtime-snapshot.service";
import {
  getAuthRuntimeDescriptor,
  getAuthRuntimeManagedError,
} from "../services/auth-runtime.service";
import { normalizeProjectRoutingConfig, resolveTenantPorts } from "../utils/project-routing";

async function controlSystemUnit(action: string, unitName: string) {
  return $`systemctl ${action} ${unitName}`.nothrow().quiet();
}

export const projectServiceRouteInternals = {
  controlSystemUnit,
};

export const projectServiceRoutes = new Elysia({ prefix: "/v1/projects" })
  .get(
    "/:ref/runtime-snapshot",
    {
      params: t.Object({ ref: t.String() }),
      detail: { tags: ["projects"], summary: "Get canonical project runtime snapshot" },
    },
    async ({ params, request }) => {
      const authError = await requireProjectOrAdminAuth(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      const project = await projectService.getProject(params.ref);
      if (!project) return status(404, { message: "Project not found" });
      try {
        return await runtimeSnapshotService.buildPublicRuntimeSnapshot(params.ref);
      } catch {
        return status(503, {
          message: "Runtime snapshot unavailable",
          code: "RUNTIME_SNAPSHOT_UNAVAILABLE",
        });
      }
    },
  )

  // Get project health status
  .get(
    "/:ref/health",
    {
      params: t.Object({
        ref: t.String(),
      }),
      detail: { tags: ["projects"], summary: "Get project health status" },
    },
    async ({ params }) => {
      const project = await projectService.getProject(params.ref);
      if (!project) {
        return status(404, { message: "Project not found", code: "404" });
      }
      try {
        const servicesData = await tenantRuntimeService.getProjectServiceStatuses(
          params.ref,
          project.config,
          "studio",
        );
        return { status: "healthy", services: servicesData || [] };
      } catch {
        return { status: "healthy", services: [] };
      }
    },
  )

  // Get project status (legacy compatibility)
  .get(
    "/:ref/status",
    {
      params: t.Object({
        ref: t.String(),
      }),
      detail: { tags: ["projects"], summary: "Get project status" },
    },
    async ({ params }) => {
      const projectStatus = await projectService.getProjectStatus(params.ref);
      if (!projectStatus) {
        return status(404, { message: "Project not found", code: "404" });
      }
      return projectStatus;
    },
  )

  // Get project usage metrics — real pg_stat data (P0-6)
  .get(
    "/:ref/usage",
    {
      params: t.Object({
        ref: t.String(),
      }),
      detail: { tags: ["projects"], summary: "Get project usage metrics" },
    },
    async ({ params }) => {
      const project = await projectService.getProject(params.ref);
      if (!project) {
        return status(404, { message: "Project not found", code: "404" });
      }

      try {
        const { getProjectDb, resolveDbName } = await import("../db");
        const dbName = await resolveDbName(params.ref);
        const db = getProjectDb(dbName);

        // Database size
        const [dbSize] =
          await db`SELECT pg_database_size(current_database()) as size_bytes`;
        const dbSizeMb = Math.round(Number(dbSize.size_bytes) / (1024 * 1024));

        // Table count
        const [tableCount] = await db`
          SELECT count(*) as cnt FROM information_schema.tables
          WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
        `;

        // Active connections
        const [connCount] = await db`
          SELECT count(*) as cnt FROM pg_stat_activity WHERE datname = current_database()
        `;

        // Storage objects count + total size
        let storageSizeMb = 0;
        let storageObjectCount = 0;
        try {
          const [storageStats] = await db`
            SELECT count(*) as cnt, coalesce(sum((metadata->>'size')::bigint), 0) as total_bytes
            FROM storage.objects
          `;
          storageSizeMb = Math.round(
            Number(storageStats.total_bytes) / (1024 * 1024),
          );
          storageObjectCount = Number(storageStats.cnt);
        } catch {
          /* storage schema may not exist */
        }

        const authRuntime = getAuthRuntimeDescriptor(params.ref);

        // In SupAuth shared mode auth.users in the tenant database is not the
        // identity authority and must not be presented as the global user count.
        let userCount = 0;
        if (authRuntime.mode !== "shared") {
          try {
            const [authStats] = await db`SELECT count(*) as cnt FROM auth.users`;
            userCount = Number(authStats.cnt);
          } catch {
            /* auth schema may not exist */
          }
        }

        return {
          data: {
            database: { usage: dbSizeMb, limit: 500, unit: "MB" },
            storage: { usage: storageSizeMb, limit: 1000, unit: "MB" },
            storage_objects: {
              usage: storageObjectCount,
              limit: 0,
              unit: "count",
            },
            auth_users: {
              usage: authRuntime.mode === "shared" ? null : userCount,
              limit: 0,
              unit: "count",
              source: authRuntime.mode === "shared" ? "supauth" : "local",
              managed_by_ref: authRuntime.mode === "shared" ? authRuntime.authority_project_ref : null,
            },
            tables: { usage: Number(tableCount.cnt), limit: 0, unit: "count" },
            connections: {
              usage: Number(connCount.cnt),
              limit: 60,
              unit: "count",
            },
          },
        };
      } catch {
        // Fallback if tenant DB is unreachable
        return {
          data: {
            database: { usage: 0, limit: 500, unit: "MB" },
            storage: { usage: 0, limit: 1000, unit: "MB" },
          },
        };
      }
    },
  )

  // Restart project
  .post(
    "/:ref/restart",
    {
      params: t.Object({
        ref: t.String(),
      }),
      detail: { tags: ["projects"], summary: "Restart project" },
    },
    async ({ params, request }) => {
      const authRuntime = getAuthRuntimeDescriptor(params.ref);
      const authError = authRuntime.mode === "owner"
        ? await requireAdminAuth(request)
        : await requireProjectOrAdminAuth(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      try {
        const restarted = await projectService.restartProject(params.ref);
        if (!restarted) {
          return status(404, { message: "Project not found", code: "404" });
        }
      } catch (error: unknown) {
        return status(503, {
          message: `Project restart failed: ${error instanceof Error ? error.message : String(error)}`,
          code: "PROJECT_RESTART_FAILED",
        });
      }
      return { ref: params.ref, message: "Project restart initiated" };
    },
  )

  // Get project services status list (Supabase Studio compatibility)
  .get(
    "/:ref/services",
    {
      params: t.Object({ ref: t.String() }),
      detail: { tags: ["projects"], summary: "List project services status" },
    },
    async ({ params, request }) => {
      const authError = await requireProjectOrAdminAuth(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      const project = await projectService.getProject(params.ref);
      if (!project) {
        return status(404, { message: "Project not found" });
      }

      return tenantRuntimeService.getProjectServiceStatuses(params.ref, project.config, "studio");
    },
  )

  // Postrust runtime status (desired/actual state and last error)
  .get(
    "/:ref/services/postrust/status",
    {
      params: t.Object({ ref: t.String() }),
      detail: { tags: ["projects"], summary: "Get Postrust runtime status" },
    },
    async ({ params, request }) => {
      const authError = await requireProjectOrAdminAuth(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      const project = await projectService.getProject(params.ref);
      if (!project) {
        return status(404, { message: "Project not found" });
      }
      return tenantRuntimeService.statusPostrust(params.ref);
    },
  )

  // GoTrue runtime status (effective authority runtime status and mode)
  .get(
    "/:ref/services/gotrue/status",
    {
      params: t.Object({ ref: t.String() }),
      detail: { tags: ["projects"], summary: "Get GoTrue runtime status" },
    },
    async ({ params, request }) => {
      const authError = await requireProjectOrAdminAuth(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      const project = await projectService.getProject(params.ref);
      if (!project) {
        return status(404, { message: "Project not found" });
      }
      return tenantRuntimeService.statusGotrue(params.ref);
    },
  )

  // Protected proxy for the tenant-local Postrust admin listener. It is never
  // rendered into a public edge gateway route.
  .get(
    "/:ref/postrust/admin/:endpoint",
    {
      params: t.Object({
        ref: t.String(),
        endpoint: t.String(),
      }),
      detail: { tags: ["projects"], summary: "Read protected Postrust admin endpoint" },
    },
    async ({ params, request }) => {
      const authError = await requireAdminAuth(request);
      if (authError) return status(authError.status, authError.body);
      const project = await projectService.getProject(params.ref);
      if (!project) return status(404, { message: "Project not found" });
      const endpoint = params.endpoint.toLowerCase();
      if (!["live", "ready", "health", "metrics"].includes(endpoint)) {
        return status(404, { message: "Postrust admin endpoint not found" });
      }
      const ports = resolveTenantPorts(normalizeProjectRoutingConfig(project.config));
      if (!ports) return status(503, { message: "Tenant backend not active" });
      let response: Response;
      try {
        response = await fetch(`http://127.0.0.1:${postrustAdminPort(ports.pgrstPort)}/${endpoint}`, {
          signal: AbortSignal.timeout(3_000),
        });
      } catch (error: unknown) {
        return status(503, {
          message: error instanceof Error ? error.message : String(error),
          code: "POSTRUST_ADMIN_UNREACHABLE",
        });
      }
      const body = await response.arrayBuffer();
      return new Response(body, {
        status: response.status,
        headers: {
          "Content-Type": response.headers.get("content-type")
            || (endpoint === "metrics" ? "text/plain; version=0.0.4" : "application/json"),
          "Cache-Control": "no-store",
        },
      });
    },
  )

  // Data plane runtime status (observed only; see the data plane ADR)
  .get(
    "/:ref/services/dataplane/status",
    {
      params: t.Object({ ref: t.String() }),
      detail: { tags: ["projects"], summary: "Get data plane runtime status" },
    },
    async ({ params, request }) => {
      const authError = await requireProjectOrAdminAuth(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      const project = await projectService.getProject(params.ref);
      if (!project) {
        return status(404, { message: "Project not found" });
      }
      return dataPlaneRuntimeService.status(params.ref);
    },
  )

  // Provision per-project data plane configuration and port
  .post(
    "/:ref/services/dataplane/provision",
    {
      params: t.Object({ ref: t.String() }),
      detail: { tags: ["projects"], summary: "Provision data plane configuration and port" },
    },
    async ({ params, request, set }) => {
      const authError = await requireProjectOrAdminAuth(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      const project = await projectService.getProject(params.ref);
      if (!project) {
        return status(404, { message: "Project not found" });
      }
      try {
        return await dataPlaneRuntimeService.provision(params.ref);
      } catch (err: unknown) {
        if (err instanceof DataPlaneUnavailableError) {
          set.status = 409;
          return { message: err.message, code: err.code };
        }
        set.status = 500;
        return {
          message: `Failed to provision data plane: ${err instanceof Error ? err.message : String(err)}`,
          code: "500",
        };
      }
    },
  )

  // Atomically switch edge gateway /rest/v1 and /graphql/v1 traffic to supacloud-dataplane
  .post(
    "/:ref/services/dataplane/cutover",
    {
      params: t.Object({ ref: t.String() }),
      detail: { tags: ["projects"], summary: "Cut over project REST and GraphQL traffic to data plane" },
    },
    async ({ params, request, set }) => {
      const authError = await requireProjectOrAdminAuth(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      const project = await projectService.getProject(params.ref);
      if (!project) {
        return status(404, { message: "Project not found" });
      }
      try {
        return await dataPlaneRuntimeService.cutover(params.ref);
      } catch (err: unknown) {
        if (err instanceof DataPlaneUnavailableError) {
          set.status = 409;
          return { message: err.message, code: err.code };
        }
        set.status = 500;
        return {
          message: `Failed to cut over data plane: ${err instanceof Error ? err.message : String(err)}`,
          code: "500",
        };
      }
    },
  )

  // Atomically roll back edge gateway /rest/v1 and /graphql/v1 traffic to Postrust
  .post(
    "/:ref/services/dataplane/rollback",
    {
      params: t.Object({ ref: t.String() }),
      body: t.Optional(
        t.Object({
          stop_dataplane: t.Optional(t.Boolean()),
        }),
      ),
      detail: { tags: ["projects"], summary: "Roll back project REST and GraphQL traffic to Postrust" },
    },
    async ({ params, body, request, set }) => {
      const authError = await requireProjectOrAdminAuth(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      const project = await projectService.getProject(params.ref);
      if (!project) {
        return status(404, { message: "Project not found" });
      }
      try {
        return await dataPlaneRuntimeService.rollback(params.ref, {
          stopDataPlane: body?.stop_dataplane === true,
        });
      } catch (err: unknown) {
        if (err instanceof DataPlaneUnavailableError) {
          set.status = 409;
          return { message: err.message, code: err.code };
        }
        set.status = 500;
        return {
          message: `Failed to roll back data plane: ${err instanceof Error ? err.message : String(err)}`,
          code: "500",
        };
      }
    },
  )

  // Read-only shadow comparison report and config
  .get(
    "/:ref/services/dataplane/shadow",
    {
      params: t.Object({ ref: t.String() }),
      detail: { tags: ["projects"], summary: "Get read-only shadow comparison config and report" },
    },
    async ({ params, request }) => {
      const authError = await requireProjectOrAdminAuth(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      const project = await projectService.getProject(params.ref);
      if (!project) {
        return status(404, { message: "Project not found" });
      }
      return {
        config: parseDataPlaneShadowConfig(project.config),
        report: getShadowReport(params.ref),
      };
    },
  )

  // Configure read-only shadow comparison for a project
  .put(
    "/:ref/services/dataplane/shadow",
    {
      params: t.Object({ ref: t.String() }),
      body: t.Object({
        enabled: t.Optional(t.Boolean()),
        sample_rate: t.Optional(t.Number({ minimum: 0, maximum: 1 })),
        timeout_ms: t.Optional(t.Integer({ minimum: 200, maximum: 10_000 })),
        reset: t.Optional(t.Boolean()),
      }),
      detail: { tags: ["projects"], summary: "Update read-only shadow comparison config" },
    },
    async ({ params, body, request }) => {
      const authError = await requireProjectOrAdminAuth(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      const project = await projectService.getProject(params.ref);
      if (!project) {
        return status(404, { message: "Project not found" });
      }
      const currentCfg = normalizeProjectConfig(project.config);
      const currentShadow = parseDataPlaneShadowConfig(currentCfg);
      const nextShadow = parseDataPlaneShadowConfig({
        dataplane_shadow: {
          enabled: body.enabled ?? currentShadow.enabled,
          sample_rate: body.sample_rate ?? currentShadow.sample_rate,
          timeout_ms: body.timeout_ms ?? currentShadow.timeout_ms,
        },
      });
      await projectService.updateProjectSettings(params.ref, {
        ...currentCfg,
        dataplane_shadow: nextShadow,
      });
      if (body.reset === true) {
        resetShadowReport(params.ref);
      }
      return {
        config: nextShadow,
        report: getShadowReport(params.ref),
      };
    },
  )

  // Individual service control (start/stop/restart)
  .post(
    "/:ref/services/:service/:action",
    {
      params: t.Object({
        ref: t.String(),
        service: t.String(),
        action: t.String(),
      }),
      detail: { tags: ["projects"], summary: "Control a project service" },
    },
    async ({ params, request, set }) => {
      const { ref, service, action } = params;
      const authError = await requireProjectOrAdminAuth(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      const auth = await getAuthContext(request);
      if ("status" in auth) return status(auth.status, auth.body);

      const authRuntime = getAuthRuntimeDescriptor(ref);
      if (
        authRuntime.mode === "owner"
        && auth.role !== "admin"
        && (service === "gotrue" || service === "auth")
        && action !== "status"
      ) {
        return status(403, {
          message: "Admin privileges required to control the SupAuth owner runtime",
          code: "403",
        });
      }

      const validActions = ["start", "stop", "restart", "pause", "resume", "status"];
      if (!validActions.includes(action)) {
        set.status = 400;
        return {
          message: `Invalid action: ${action}. Must be one of: ${validActions.join(", ")}`,
          code: "400",
        };
      }

      const projectUnitMap: Record<string, string> = {
        postrust: `supacloud-postrust@${ref}`,
        rest: `supacloud-postrust@${ref}`,
        dataplane: dataPlaneRuntimeService.unit(ref),
        gotrue: `supacloud-gotrue@${ref}`,
        auth: `supacloud-gotrue@${ref}`,
      };
      const sharedUnitMap: Record<string, string> = {
        postgresql: "patroni",
        realtime: config.realtimeEngine === "container" ? "supacloud-realtime" : "supacloud-realtime-gateway",
        storage: "supacloud-storage",
        gateway: "supacloud-edge-gateway",
        edge_gateway: "supacloud-edge-gateway",
        "edge-gateway": "supacloud-edge-gateway",
        edge_runtime: "supacloud-edge-runtime",
        "edge-runtime": "supacloud-edge-runtime",
      };
      const serviceMap: Record<string, string> = { ...projectUnitMap, ...sharedUnitMap };

      if (auth.role === "project" && !(service in projectUnitMap)) {
        return status(403, { message: "Admin privileges required for shared services", code: "403" });
      }

      if ((service === "gotrue" || service === "auth") && action !== "status") {
        const managedError = getAuthRuntimeManagedError(ref, "service_control");
        if (managedError) return status(409, managedError);
      }

      if (service === "postrust" || service === "rest") {
        try {
          const runtime =
            action === "stop" || action === "pause"
              ? await tenantRuntimeService.pausePostrust(ref)
              : action === "start" || action === "resume"
                ? await tenantRuntimeService.resumePostrust(ref)
                : action === "restart"
                  ? await tenantRuntimeService.restartPostrust(ref)
                  : await tenantRuntimeService.statusPostrust(ref);

          return {
            service: "postrust",
            action,
            success: action === "status" || runtime.actual !== "error",
            runtime,
            message: `Postrust ${action} ${runtime.actual === "error" ? "failed" : "succeeded"}`,
          };
        } catch (err: unknown) {
          set.status = 500;
          return {
            message: `Failed to ${action} Postrust: ${err instanceof Error ? err.message : String(err)}`,
            code: "500",
          };
        }
      }

      if (service === "dataplane") {
        try {
          const runtime =
            action === "stop" || action === "pause"
              ? await dataPlaneRuntimeService.stop(ref)
              : action === "status"
                ? await dataPlaneRuntimeService.status(ref)
                : action === "restart"
                  ? await dataPlaneRuntimeService.restart(ref)
                  : await dataPlaneRuntimeService.start(ref);

          return {
            service: "dataplane",
            action,
            success: action === "status" || runtime.actual !== "error",
            runtime,
            message: `Data plane ${action} ${runtime.actual === "error" ? "failed" : "completed"}`,
          };
        } catch (err: unknown) {
          if (err instanceof DataPlaneUnavailableError) {
            set.status = 409;
            return { message: err.message, code: err.code };
          }
          set.status = 500;
          return {
            message: `Failed to ${action} data plane: ${err instanceof Error ? err.message : String(err)}`,
            code: "500",
          };
        }
      }

      if (service === "gotrue" || service === "auth") {
        if (action === "pause" || action === "resume") {
          set.status = 400;
          return {
            message: `Action ${action} is not supported for ${service}`,
            code: "400",
          };
        }
        try {
          const runtime =
            action === "stop"
              ? await tenantRuntimeService.pauseGotrue(ref)
              : action === "start"
                ? await tenantRuntimeService.resumeGotrue(ref)
                : action === "restart"
                  ? await tenantRuntimeService.restartGotrue(ref)
                  : await tenantRuntimeService.statusGotrue(ref);

          return {
            service,
            action,
            success: action === "status" || runtime.actual !== "error",
            runtime,
            message: `GoTrue ${action} ${runtime.actual === "error" && action !== "status" ? "failed" : "succeeded"}`,
          };
        } catch (err: unknown) {
          set.status = 500;
          return {
            message: `Failed to ${action} GoTrue: ${err instanceof Error ? err.message : String(err)}`,
            code: "500",
          };
        }
      }

      if (
        (service === "edge_runtime" || service === "edge-runtime")
        && config.edgeRuntimeMode === "embedded"
      ) {
        if (action === "pause" || action === "resume") {
          set.status = 400;
          return {
            message: `Action ${action} is only supported for Postrust`,
            code: "400",
          };
        }
        try {
          const { systemAutoOpsService } = await import("../services/system-auto-ops.service");
          const receipt = await systemAutoOpsService.controlService("edge_runtime", action);
          return {
            service,
            action,
            success: receipt.success,
            mode: receipt.mode,
            ...(receipt.active === undefined ? {} : { active: receipt.active }),
            message: receipt.message,
          };
        } catch (err: unknown) {
          set.status = 500;
          return {
            message: `Failed to ${action} ${service}: ${err instanceof Error ? err.message : String(err)}`,
            code: "500",
          };
        }
      }

      if (action === "pause" || action === "resume" || action === "status") {
        set.status = 400;
        return {
          message: `Action ${action} is only supported for Postrust`,
          code: "400",
        };
      }

      const unitName = serviceMap[service];
      if (!unitName) {
        set.status = 400;
        return {
          message: `Unknown service: ${service}. Available: ${Object.keys(serviceMap).join(", ")}`,
          code: "400",
        };
      }

      try {
        const result = await projectServiceRouteInternals.controlSystemUnit(action, unitName);
        return {
          service,
          action,
          success: result.exitCode === 0,
          message:
            result.exitCode === 0
              ? `Service ${service} ${action} succeeded`
              : `Service ${service} ${action} failed (exit code: ${result.exitCode})`,
        };
      } catch (err: unknown) {
        set.status = 500;
        return {
          message: `Failed to ${action} ${service}: ${err instanceof Error ? err.message : String(err)}`,
          code: "500",
        };
      }
    },
  );
