import { Elysia, status, t } from "elysia";
import { config } from "../config";
import { requireProjectOrAdminAuth } from "../middleware/auth";
import {
  inboundEmailService,
  type InboundEmailService,
  type UpsertInboundEmailRouteInput,
} from "../services/inbound-email.service";
import {
  platformGovernanceService,
  type PlatformGovernanceService,
} from "../services/platform-governance.service";
import { isAppError } from "../utils/errors";
import { verifyPlatformCapability } from "../utils/platform-capability";

export interface ProjectInboundEmailRoutesDependencies {
  service?: Pick<
    InboundEmailService,
    "listRoutes" | "upsertRoute" | "deleteRoute" | "ingestEmail" | "listEmails" | "getEmail" | "replayEmail"
  >;
  governance?: Pick<PlatformGovernanceService, "guardExecution">;
  requireProject?: typeof requireProjectOrAdminAuth;
  capabilitySecret?: string;
}

const CAPABILITY_HEADER = "x-supacloud-capability";

export function createProjectInboundEmailRoutes(
  dependencies: ProjectInboundEmailRoutesDependencies = {},
) {
  const service = dependencies.service ?? inboundEmailService;
  const governance = dependencies.governance ?? platformGovernanceService;
  const requireProject = dependencies.requireProject ?? requireProjectOrAdminAuth;
  const capabilitySecret = () => dependencies.capabilitySecret ?? config.platformCapabilitySecret;

  const authorize = async (request: Request, projectRef: string, allowCapability: boolean) => {
    if (allowCapability) {
      const capToken = request.headers.get(CAPABILITY_HEADER)?.trim();
      if (capToken) {
        const verified = verifyPlatformCapability(capabilitySecret(), capToken, {
          projectRef,
          scope: "inbound_email",
        });
        if (verified.ok) return undefined;
        return { status: 401, body: { error: verified.error } };
      }
    }
    return await requireProject(request, projectRef);
  };

  const handleError = (error: unknown) => {
    if (isAppError(error)) return status(error.statusCode, error.toJSON());
    throw error;
  };

  return new Elysia({ prefix: "/v1/projects/:ref/inbound-email" })
    .get("/routes", {
      detail: { tags: ["inbound-email"], summary: "List inbound email routes" },
    }, async ({ params, request }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        const routes = await service.listRoutes(params.ref);
        return { project_ref: params.ref, routes };
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .put("/routes", {
      body: t.Object({
        route_name: t.String({ minLength: 1, maxLength: 64 }),
        recipient_pattern: t.String({ minLength: 1, maxLength: 255 }),
        target_function: t.Optional(t.Union([t.String(), t.Null()])),
        storage_bucket: t.Optional(t.String()),
        scan_attachments: t.Optional(t.Boolean()),
        require_dmarc_pass: t.Optional(t.Boolean()),
        allowed_senders: t.Optional(t.Array(t.String())),
        blocked_senders: t.Optional(t.Array(t.String())),
        signing_secret: t.Optional(t.String()),
        signing_secret_name: t.Optional(t.Union([t.String(), t.Null()])),
        enabled: t.Optional(t.Boolean()),
      }, { additionalProperties: false }),
      detail: { tags: ["inbound-email"], summary: "Create or update an inbound email route" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        return await governance.guardExecution(
          params.ref,
          "inbound_email",
          () => service.upsertRoute(params.ref, body as UpsertInboundEmailRouteInput),
          { allowDbFallback: true },
        );
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .delete("/routes/:routeName", {
      detail: { tags: ["inbound-email"], summary: "Delete an inbound email route" },
    }, async ({ params, request }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.deleteRoute(params.ref, params.routeName);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/ingest", {
      body: t.Union([
        t.String(),
        t.Object({
          raw_mime: t.Optional(t.String()),
          from: t.Optional(t.String()),
          to: t.Optional(t.Union([t.String(), t.Array(t.String())])),
          subject: t.Optional(t.String()),
          text: t.Optional(t.String()),
          html: t.Optional(t.String()),
          headers: t.Optional(t.Record(t.String(), t.String())),
          attachments: t.Optional(t.Array(t.Object({
            filename: t.String(),
            content_type: t.Optional(t.String()),
            content_base64: t.String(),
            content_id: t.Optional(t.Union([t.String(), t.Null()])),
          }))),
          signature: t.Optional(t.String()),
          route_name: t.Optional(t.String()),
          dispatch_immediately: t.Optional(t.Boolean()),
        }, { additionalProperties: false }),
      ]),
      detail: { tags: ["inbound-email"], summary: "Ingest raw MIME or structured inbound email payload" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        const signatureHeader = request.headers.get("x-inbound-email-signature")?.trim();
        const input = typeof body === "string"
          ? { raw_mime: body, signature: signatureHeader }
          : { ...body, signature: body.signature ?? signatureHeader };
        return await governance.guardExecution(
          params.ref,
          "inbound_email",
          () => service.ingestEmail(params.ref, input),
          { allowDbFallback: true },
        );
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .get("/messages", {
      query: t.Object({
        status: t.Optional(t.String()),
        limit: t.Optional(t.Numeric()),
      }),
      detail: { tags: ["inbound-email"], summary: "List ingested inbound email messages" },
    }, async ({ params, request, query }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        const messages = await service.listEmails(params.ref, {
          status: query.status,
          limit: query.limit !== undefined ? Number(query.limit) : 50,
        });
        return { project_ref: params.ref, messages };
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .get("/messages/:id", {
      detail: { tags: ["inbound-email"], summary: "Get inbound email details" },
    }, async ({ params, request }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.getEmail(params.ref, params.id);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/messages/:id/replay", {
      detail: { tags: ["inbound-email"], summary: "Replay dispatch for an inbound email" },
    }, async ({ params, request }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        return await governance.guardExecution(
          params.ref,
          "inbound_email",
          () => service.replayEmail(params.ref, params.id),
          { allowDbFallback: true },
        );
      } catch (error: unknown) {
        return handleError(error);
      }
    });
}

export const projectInboundEmailRoutes = createProjectInboundEmailRoutes();
