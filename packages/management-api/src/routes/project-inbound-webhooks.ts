import { Elysia, status, t } from "elysia";
import { requireProjectOrAdminAuth } from "../middleware/auth";
import {
  inboundWebhookService,
  type InboundWebhookProvider,
  type InboundWebhookService,
} from "../services/inbound-webhook.service";
import { isAppError } from "../utils/errors";

export interface ProjectInboundWebhookRoutesDependencies {
  service?: Pick<
    InboundWebhookService,
    "listEndpoints" | "upsertEndpoint" | "deleteEndpoint" | "ingestWebhook" | "listEvents" | "replayEvent"
  >;
  requireProject?: typeof requireProjectOrAdminAuth;
}

const providerSchema = t.Union([
  t.Literal("stripe"),
  t.Literal("github"),
  t.Literal("slack"),
  t.Literal("standard_webhooks"),
  t.Literal("feishu"),
  t.Literal("dingtalk"),
  t.Literal("wechat_pay"),
  t.Literal("hmac_sha256"),
]);

export function createProjectInboundWebhookRoutes(
  dependencies: ProjectInboundWebhookRoutesDependencies = {},
) {
  const service = dependencies.service ?? inboundWebhookService;
  const requireProject = dependencies.requireProject ?? requireProjectOrAdminAuth;

  const handleError = (error: unknown) => {
    if (isAppError(error)) {
      return status(error.statusCode, error.toJSON());
    }
    throw error;
  };

  return new Elysia({ prefix: "/v1/projects/:ref/inbound-webhooks" })
    .get("/endpoints", {
      detail: { tags: ["inbound-webhooks"], summary: "List inbound webhook endpoints for project" },
    }, async ({ params, request }) => {
      const authError = await requireProject(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      try {
        const endpoints = await service.listEndpoints(params.ref);
        return { project_ref: params.ref, endpoints };
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/endpoints", {
      body: t.Object({
        id: t.Optional(t.String()),
        name: t.String({ minLength: 1, maxLength: 64 }),
        provider: providerSchema,
        signing_secret: t.Optional(t.String()),
        target_function: t.Optional(t.Union([t.String(), t.Null()])),
        pgmq_queue: t.Optional(t.String()),
        signature_header: t.Optional(t.Union([t.String(), t.Null()])),
        tolerance_seconds: t.Optional(t.Integer({ minimum: 10, maximum: 3600 })),
        enabled: t.Optional(t.Boolean()),
      }, { additionalProperties: false }),
      detail: { tags: ["inbound-webhooks"], summary: "Register or update a verified inbound webhook endpoint" },
    }, async ({ params, request, body }) => {
      const authError = await requireProject(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.upsertEndpoint(params.ref, {
          ...body,
          provider: body.provider as InboundWebhookProvider,
        });
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .delete("/endpoints/:endpointId", {
      detail: { tags: ["inbound-webhooks"], summary: "Delete an inbound webhook endpoint" },
    }, async ({ params, request }) => {
      const authError = await requireProject(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.deleteEndpoint(params.ref, params.endpointId);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .get("/events", {
      query: t.Object({ limit: t.Optional(t.Numeric()) }),
      detail: { tags: ["inbound-webhooks"], summary: "List ingested inbound webhook events" },
    }, async ({ params, request, query }) => {
      const authError = await requireProject(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      try {
        const events = await service.listEvents(
          params.ref,
          query.limit !== undefined ? Number(query.limit) : 50,
        );
        return { project_ref: params.ref, events };
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/events/:eventId/replay", {
      detail: { tags: ["inbound-webhooks"], summary: "Re-enqueue a previously ingested inbound webhook event" },
    }, async ({ params, request }) => {
      const authError = await requireProject(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.replayEvent(params.ref, params.eventId);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/receive/:endpointId", {
      parse: "text",
      detail: { tags: ["inbound-webhooks"], summary: "Public provider ingress verifying raw-body signature and buffering into PGMQ" },
    }, async ({ params, request, body }) => {
      try {
        const rawBody = typeof body === "string"
          ? body
          : body === undefined || body === null
            ? ""
            : JSON.stringify(body);
        const headers: Record<string, string> = {};
        request.headers.forEach((value, key) => {
          headers[key.toLowerCase()] = value;
        });
        return await service.ingestWebhook(params.ref, params.endpointId, {
          rawBody,
          headers,
        });
      } catch (error: unknown) {
        return handleError(error);
      }
    });
}

export const projectInboundWebhookRoutes = createProjectInboundWebhookRoutes();
