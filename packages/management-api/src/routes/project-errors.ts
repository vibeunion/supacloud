import { Elysia, status, t } from "elysia";
import { requireProjectOrAdminAuth } from "../middleware/auth";
import { projectRepository } from "../repositories/project.repository";
import { resolveTrustedPrincipal } from "../services/bff-proof.service";
import {
  errorTrackingService,
  type ErrorGroupStatus,
  type ErrorLevel,
  type ErrorSource,
} from "../services/error-tracking.service";
import { isAppError } from "../utils/errors";

export const projectErrorRoutes = new Elysia({ prefix: "/v1/projects/:ref/errors" })
  .onBeforeHandle(async ({ params, request }) => {
    const authError = await requireProjectOrAdminAuth(request, params.ref);
    if (authError) return status(authError.status, authError.body);
  })
  .post(
    "/ingest",
    {
      params: t.Object({ ref: t.String() }),
      body: t.Object({
        source: t.Optional(t.Union([
          t.Literal("edge_function"),
          t.Literal("worker"),
          t.Literal("frontend"),
          t.Literal("management_api"),
          t.Literal("database"),
        ])),
        service: t.Optional(t.String({ maxLength: 120 })),
        level: t.Optional(t.Union([t.Literal("fatal"), t.Literal("error"), t.Literal("warning")])),
        error_type: t.Optional(t.String({ maxLength: 120 })),
        message: t.String({ minLength: 1, maxLength: 8192 }),
        stack: t.Optional(t.String({ maxLength: 32_768 })),
        trace_id: t.Optional(t.String({ maxLength: 128 })),
        request_id: t.Optional(t.String({ maxLength: 128 })),
        release: t.Optional(t.String({ maxLength: 128 })),
        environment: t.Optional(t.String({ maxLength: 64 })),
        user_id: t.Optional(t.String({ maxLength: 256 })),
        tags: t.Optional(t.Record(t.String(), t.String())),
        context: t.Optional(t.Record(t.String(), t.Unknown())),
        occurred_at: t.Optional(t.String()),
      }),
      detail: { tags: ["projects", "errors"], summary: "Ingest an application/runtime error event" },
    },
    async ({ params, body, request }) => {
      const project = await projectRepository.findByRef(params.ref);
      if (!project) return status(404, { code: "NOT_FOUND", message: "Project not found" });
      const headerTraceId = request.headers.get("x-supacloud-trace-id")?.trim() || undefined;
      const headerRequestId = request.headers.get("x-request-id")?.trim() || undefined;
      return errorTrackingService.ingest(params.ref, {
        source: body.source as ErrorSource | undefined,
        service: body.service,
        level: body.level as ErrorLevel | undefined,
        error_type: body.error_type,
        message: body.message,
        stack: body.stack,
        trace_id: body.trace_id ?? headerTraceId,
        request_id: body.request_id ?? headerRequestId,
        release: body.release,
        environment: body.environment,
        user_id: body.user_id,
        tags: body.tags,
        context: body.context,
        occurred_at: body.occurred_at,
      });
    },
  )
  .get(
    "/",
    {
      params: t.Object({ ref: t.String() }),
      query: t.Object({
        status: t.Optional(t.Union([t.Literal("open"), t.Literal("resolved"), t.Literal("ignored")])),
        source: t.Optional(t.String()),
        service: t.Optional(t.String()),
        release: t.Optional(t.String()),
        search: t.Optional(t.String()),
        limit: t.Optional(t.String()),
        offset: t.Optional(t.String()),
      }),
      detail: { tags: ["projects", "errors"], summary: "List grouped error issues" },
    },
    async ({ params, query }) => {
      const items = await errorTrackingService.listGroups(params.ref, {
        status: query.status as ErrorGroupStatus | undefined,
        source: query.source,
        service: query.service,
        release: query.release,
        search: query.search,
        limit: query.limit ? Number.parseInt(query.limit, 10) : 25,
        offset: query.offset ? Number.parseInt(query.offset, 10) : 0,
      });
      return { project_ref: params.ref, items, total: items.length };
    },
  )
  .get(
    "/summary",
    {
      params: t.Object({ ref: t.String() }),
      detail: { tags: ["projects", "errors"], summary: "Get project error tracking summary" },
    },
    async ({ params }) => errorTrackingService.getSummary(params.ref),
  )
  .get(
    "/alert-config",
    {
      params: t.Object({ ref: t.String() }),
      detail: { tags: ["projects", "errors"], summary: "Get error tracking alert configuration" },
    },
    async ({ params }) => {
      const config = await errorTrackingService.getAlertConfig(params.ref);
      return { project_ref: params.ref, config };
    },
  )
  .put(
    "/alert-config",
    {
      params: t.Object({ ref: t.String() }),
      body: t.Object({
        enabled: t.Optional(t.Boolean()),
        webhook_url: t.Optional(t.Union([t.String({ maxLength: 2048 }), t.Null()])),
        cooldown_seconds: t.Optional(t.Integer({ minimum: 30, maximum: 86_400 })),
        min_level: t.Optional(t.Union([t.Literal("fatal"), t.Literal("error"), t.Literal("warning")])),
        notify_on_regression: t.Optional(t.Boolean()),
      }),
      detail: { tags: ["projects", "errors"], summary: "Update error tracking alert configuration" },
    },
    async ({ params, body }) => {
      try {
        const config = await errorTrackingService.updateAlertConfig(params.ref, body);
        return { project_ref: params.ref, config };
      } catch (error: unknown) {
        return status(400, {
          code: "INVALID_ALERT_CONFIG",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    },
  )
  .post(
    "/sync-logs",
    {
      params: t.Object({ ref: t.String() }),
      body: t.Optional(t.Object({
        service: t.Optional(t.String()),
        limit: t.Optional(t.Integer({ minimum: 1, maximum: 200 })),
      })),
      detail: { tags: ["projects", "errors"], summary: "Aggregate recent error logs from VictoriaLogs" },
    },
    async ({ params, body }) => {
      return errorTrackingService.syncFromVictoriaLogs(params.ref, {
        service: body?.service,
        limit: body?.limit,
      });
    },
  )
  .get(
    "/:groupId",
    {
      params: t.Object({ ref: t.String(), groupId: t.String() }),
      detail: { tags: ["projects", "errors"], summary: "Get error issue detail, recent events and alert receipts" },
    },
    async ({ params }) => {
      const detail = await errorTrackingService.getGroupDetail(params.ref, params.groupId);
      if (!detail) return status(404, { code: "NOT_FOUND", message: "Error group not found" });
      return detail;
    },
  )
  .patch(
    "/:groupId",
    {
      params: t.Object({ ref: t.String(), groupId: t.String() }),
      body: t.Object({
        status: t.Union([t.Literal("open"), t.Literal("resolved"), t.Literal("ignored")]),
      }),
      detail: { tags: ["projects", "errors"], summary: "Update error issue status (resolve/ignore/reopen)" },
    },
    async ({ params, body, request }) => {
      let actor = "system";
      try {
        actor = (await resolveTrustedPrincipal(request, params.ref)).id;
      } catch (error: unknown) {
        if (isAppError(error)) return status(error.statusCode, error.toJSON());
      }
      const updated = await errorTrackingService.updateGroupStatus(
        params.ref,
        params.groupId,
        body.status as ErrorGroupStatus,
        actor,
      );
      if (!updated) return status(404, { code: "NOT_FOUND", message: "Error group not found" });
      return updated;
    },
  )
  .get(
    "/:groupId/receipts",
    {
      params: t.Object({ ref: t.String(), groupId: t.String() }),
      detail: { tags: ["projects", "errors"], summary: "List alert delivery receipts for error issue" },
    },
    async ({ params }) => {
      const items = await errorTrackingService.listReceipts(params.ref, params.groupId);
      return { project_ref: params.ref, group_id: params.groupId, items, total: items.length };
    },
  );
