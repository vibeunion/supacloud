import { Elysia, status, t } from "elysia";
import { logger } from "../utils/logger";
import * as auth from "../middleware/auth";
import * as systemInfoService from "../services/system-info";
import { realtimeService } from "../services/realtime.service";
import { readClusterLoginAudit } from "../services/cluster-login-audit";
import { redactLoggedSecrets } from "../services/secret-log-redaction";
import {
  SystemOpsValidationError,
  systemAutoOpsService,
} from "../services/system-auto-ops.service";
import { executeCoordinatedRuntimeReconcile } from "../workers/runtime-reconcile.worker";

/**
 * System Info, Platform Logs, Service Control, Automated GC, Runtime Reconcile, and Host Upgrade Broker Routes
 */
export const systemRoutes = new Elysia({ name: "system" })

  .get("/v1/system/info", {
    detail: { tags: ["monitor"], summary: "Get system information" },
  }, async ({ request }) => {
    const context = await auth.getAuthContext(request);
    if ("status" in context) return status(context.status, context.body);
    if (context.role !== "master" && context.role !== "admin") {
      return status(403, { error: "Admin privileges required" });
    }
    try {
      return await systemInfoService.collectSystemInfo();
    } catch (error: unknown) {
      logger.error("[System] Failed to collect system info", { error });
      return status(503, { code: "SYSTEM_INFO_UNAVAILABLE", message: "System information unavailable" });
    }
  })

  .get("/v1/system/cluster-login-audit", {
    detail: { tags: ["monitor"], summary: "List cluster-role database sessions" },
  }, async ({ request }) => {
    const context = await auth.getAuthContext(request);
    if ("status" in context) return status(context.status, context.body);
    if (context.role !== "master" && context.role !== "admin") {
      return status(403, { error: "Admin privileges required" });
    }
    try {
      return await readClusterLoginAudit();
    } catch (error: unknown) {
      logger.error("[System] Failed to read cluster login audit", {
        error: redactLoggedSecrets(error instanceof Error ? error.message : String(error)),
      });
      return status(503, {
        code: "CLUSTER_LOGIN_AUDIT_UNAVAILABLE",
        message: "Cluster login audit unavailable",
      });
    }
  })

  // Check Realtime CDC prerequisites on Postgres cluster
  .get("/v1/system/realtime/prerequisites", {
    detail: { tags: ["monitor"], summary: "Check Realtime CDC prerequisites" },
  }, async () => {
    return await realtimeService.checkCdcPrerequisites();
  })

  // Ensure supabase_admin role has REPLICATION attribute, then return latest check
  .post("/v1/system/realtime/prerequisites/ensure", {
    detail: { tags: ["monitor"], summary: "Ensure Realtime replication is configured" },
  }, async ({ request }) => {
    const authError = await auth.requireAdminAuth(request);
    if (authError) return status(authError.status, authError.body);
    const ensure = await realtimeService.ensureSupabaseAdminReplication();
    const current = await realtimeService.checkCdcPrerequisites();
    return { ensure, current };
  })

  // Platform-wide component logs (VictoriaLogs primary, host journald fallback)
  .get("/v1/system/logs", {
    query: t.Object({
      unit: t.Optional(t.String()),
      service: t.Optional(t.String()),
      search: t.Optional(t.String()),
      start: t.Optional(t.String()),
      end: t.Optional(t.String()),
      limit: t.Optional(t.String()),
      offset: t.Optional(t.String()),
      source: t.Optional(t.Union([
        t.Literal("auto"),
        t.Literal("victorialogs"),
        t.Literal("journald"),
      ])),
    }),
    detail: { tags: ["monitor"], summary: "Query platform-level system component logs" },
  }, async ({ query, request }) => {
    const authError = await auth.requireAdminAuth(request);
    if (authError) return status(authError.status, authError.body);
    try {
      const limit = query.limit === undefined ? undefined : Number(query.limit);
      const offset = query.offset === undefined ? undefined : Number(query.offset);
      return await systemAutoOpsService.queryLogs({
        unit: query.unit,
        service: query.service,
        search: query.search,
        start: query.start,
        end: query.end,
        limit,
        offset,
        source: query.source,
      });
    } catch (error: unknown) {
      if (error instanceof SystemOpsValidationError) {
        return status(error.statusCode, { code: error.code, message: error.message });
      }
      logger.warn("[SystemLogs] Failed to query platform logs", {
        error: redactLoggedSecrets(error instanceof Error ? error.message : String(error)),
      });
      return status(503, {
        code: "SYSTEM_LOGS_UNAVAILABLE",
        message: "Platform system logs are temporarily unavailable",
      });
    }
  })

  // Platform-wide shared service control (edge_runtime, gateway, storage, realtime, postgresql, pgredis, supacloud)
  .post("/v1/system/services/:service/:action", {
    params: t.Object({
      service: t.String({ minLength: 1 }),
      action: t.String({ minLength: 1 }),
    }),
    detail: { tags: ["maintenance"], summary: "Control a shared platform runtime service" },
  }, async ({ params, request }) => {
    const authError = await auth.requireAdminAuth(request);
    if (authError) return status(authError.status, authError.body);
    try {
      const receipt = await systemAutoOpsService.controlService(params.service, params.action);
      if (receipt.scheduled) {
        return status(202, receipt);
      }
      return receipt;
    } catch (error: unknown) {
      if (error instanceof SystemOpsValidationError) {
        return status(error.statusCode, { code: error.code, message: error.message });
      }
      logger.error("[SystemServices] Service control failed", {
        service: params.service,
        action: params.action,
        error: redactLoggedSecrets(error instanceof Error ? error.message : String(error)),
      });
      return status(500, {
        code: "SYSTEM_SERVICE_CONTROL_FAILED",
        message: "Platform service control failed",
      });
    }
  })

  // Coordinated tenant runtime reconciliation (4D spec attestation + canary + circuit-broken rolling wave)
  .post("/v1/system/runtimes/reconcile", {
    body: t.Optional(t.Object({
      refs: t.Optional(t.Array(t.String({ pattern: "^[a-z0-9-]{1,64}$" }), { maxItems: 500 })),
      components: t.Optional(t.Array(t.Union([
        t.Literal("postrust"),
        t.Literal("gotrue"),
        t.Literal("dataplane"),
      ]), { minItems: 1, maxItems: 3 })),
      dry_run: t.Optional(t.Boolean()),
      force: t.Optional(t.Boolean()),
      canary_count: t.Optional(t.Integer({ minimum: 0, maximum: 50 })),
      concurrency: t.Optional(t.Integer({ minimum: 1, maximum: 4 })),
      soak_ms: t.Optional(t.Integer({ minimum: 0, maximum: 30_000 })),
      max_failures: t.Optional(t.Integer({ minimum: 1, maximum: 50 })),
    })),
    detail: {
      tags: ["maintenance"],
      summary: "Reconcile tenant runtime services with 4D spec attestation and canary gating",
    },
  }, async ({ body, request }) => {
    const authError = await auth.requireAdminAuth(request);
    if (authError) return status(authError.status, authError.body);
    try {
      return await executeCoordinatedRuntimeReconcile({
        refs: body?.refs,
        components: body?.components,
        dryRun: body?.dry_run === true,
        forceRestart: body?.force === true,
        canaryCount: body?.canary_count,
        concurrency: body?.concurrency,
        soakMs: body?.soak_ms,
        maxFailures: body?.max_failures,
      });
    } catch (error: unknown) {
      logger.error("[SystemRuntimeReconcile] Runtime reconciliation failed", {
        error: redactLoggedSecrets(error instanceof Error ? error.message : String(error)),
      });
      return status(500, {
        code: "SYSTEM_RUNTIME_RECONCILE_FAILED",
        message: "Platform tenant runtime reconciliation failed",
      });
    }
  })

  // Plan disk & upgrade rollback backup garbage collection
  .get("/v1/system/gc", {
    query: t.Object({
      before: t.Optional(t.String()),
      keep_latest: t.Optional(t.String()),
      max_age_days: t.Optional(t.String()),
    }),
    detail: { tags: ["maintenance"], summary: "Plan disk and rollback backup garbage collection" },
  }, async ({ query, request }) => {
    const authError = await auth.requireAdminAuth(request);
    if (authError) return status(authError.status, authError.body);
    try {
      return await systemAutoOpsService.planGc({
        before: query.before,
        keepLatest: query.keep_latest === undefined ? undefined : Number(query.keep_latest),
        maxAgeDays: query.max_age_days === undefined ? undefined : Number(query.max_age_days),
        policyMode: "manual",
      });
    } catch (error: unknown) {
      if (error instanceof SystemOpsValidationError) {
        return status(error.statusCode, { code: error.code, message: error.message });
      }
      return status(500, {
        code: "SYSTEM_GC_PLAN_FAILED",
        message: "Failed to build garbage collection plan",
      });
    }
  })

  // Execute disk & upgrade rollback backup garbage collection
  .post("/v1/system/gc", {
    body: t.Optional(t.Object({
      before: t.Optional(t.String()),
      keep_latest: t.Optional(t.Integer({ minimum: 1, maximum: 100 })),
      max_age_days: t.Optional(t.Integer({ minimum: 0, maximum: 3650 })),
      expected_plan_sha256: t.Optional(t.String()),
    })),
    detail: { tags: ["maintenance"], summary: "Execute disk and rollback backup garbage collection" },
  }, async ({ body, request }) => {
    const authError = await auth.requireAdminAuth(request);
    if (authError) return status(authError.status, authError.body);
    try {
      return await systemAutoOpsService.applyGc({
        before: body?.before,
        keepLatest: body?.keep_latest,
        maxAgeDays: body?.max_age_days,
        expectedPlanSha256: body?.expected_plan_sha256,
        policyMode: "manual",
      });
    } catch (error: unknown) {
      if (error instanceof SystemOpsValidationError) {
        return status(error.statusCode, { code: error.code, message: error.message });
      }
      return status(500, {
        code: "SYSTEM_GC_APPLY_FAILED",
        message: "Failed to execute garbage collection",
      });
    }
  })

  // Dispatch out-of-process host upgrade transaction via Admin Key
  .post("/v1/system/upgrades", {
    body: t.Object({
      version: t.String({ minLength: 1, maxLength: 64 }),
      edge_runtime_version: t.Optional(t.String({ minLength: 1, maxLength: 64 })),
      github_proxy: t.Optional(t.String({ maxLength: 256 })),
    }),
    detail: { tags: ["maintenance"], summary: "Trigger out-of-process verified platform upgrade" },
  }, async ({ body, request }) => {
    const authError = await auth.requireAdminAuth(request);
    if (authError) return status(authError.status, authError.body);
    try {
      const receipt = await systemAutoOpsService.triggerUpgrade({
        version: body.version,
        edgeRuntimeVersion: body.edge_runtime_version,
        githubProxy: body.github_proxy,
      });
      return status(202, receipt);
    } catch (error: unknown) {
      if (error instanceof SystemOpsValidationError) {
        return status(error.statusCode, { code: error.code, message: error.message });
      }
      logger.error("[SystemUpgrade] Failed to trigger host upgrade transaction", {
        error: redactLoggedSecrets(error instanceof Error ? error.message : String(error)),
      });
      return status(500, {
        code: "SYSTEM_UPGRADE_DISPATCH_FAILED",
        message: "Failed to dispatch platform upgrade transaction",
      });
    }
  })

  // Inspect out-of-process host upgrade transaction status
  .get("/v1/system/upgrades/:transactionId", {
    params: t.Object({
      transactionId: t.String({ minLength: 1, maxLength: 64 }),
    }),
    detail: { tags: ["maintenance"], summary: "Inspect platform upgrade transaction status" },
  }, async ({ params, request }) => {
    const authError = await auth.requireAdminAuth(request);
    if (authError) return status(authError.status, authError.body);
    try {
      return await systemAutoOpsService.inspectUpgrade(params.transactionId);
    } catch (error: unknown) {
      if (error instanceof SystemOpsValidationError) {
        return status(error.statusCode, { code: error.code, message: error.message });
      }
      return status(500, {
        code: "SYSTEM_UPGRADE_STATUS_FAILED",
        message: "Failed to read platform upgrade status",
      });
    }
  });
