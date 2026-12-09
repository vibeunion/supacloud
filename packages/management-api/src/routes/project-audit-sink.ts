import { Elysia, status, t } from "elysia";
import { config } from "../config";
import { requireProjectOrAdminAuth } from "../middleware/auth";
import {
  auditSinkService,
  type AppAuditEventInput,
  type AuditSinkKind,
  type AuditSinkService,
  type UpsertAuditSinkInput,
} from "../services/audit-sink.service";
import { isAppError } from "../utils/errors";
import { verifyPlatformCapability } from "../utils/platform-capability";

export interface ProjectAuditSinkRoutesDependencies {
  service?: Pick<
    AuditSinkService,
    "appendAppAuditEvent" | "listSinks" | "upsertSink" | "deleteSink" | "flushProjectSinks"
  >;
  requireProject?: typeof requireProjectOrAdminAuth;
  capabilitySecret?: string;
}

const CAPABILITY_HEADER = "x-supacloud-capability";

export function createProjectAuditSinkRoutes(dependencies: ProjectAuditSinkRoutesDependencies = {}) {
  const service = dependencies.service ?? auditSinkService;
  const requireProject = dependencies.requireProject ?? requireProjectOrAdminAuth;
  const capabilitySecret = () => dependencies.capabilitySecret ?? config.platformCapabilitySecret;

  const authorize = async (request: Request, projectRef: string, allowCapability: boolean) => {
    if (allowCapability) {
      const capToken = request.headers.get(CAPABILITY_HEADER)?.trim();
      if (capToken) {
        const verified = verifyPlatformCapability(capabilitySecret(), capToken, {
          projectRef,
          scope: "audit",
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

  return new Elysia({ prefix: "/v1/projects/:ref/audit-sinks" })
    .post("/record", {
      body: t.Object({
        actor: t.String({ minLength: 1, maxLength: 200 }),
        actor_type: t.Optional(t.String()),
        action: t.String({ minLength: 1, maxLength: 200 }),
        resource_type: t.String({ minLength: 1, maxLength: 120 }),
        resource_id: t.String({ minLength: 1, maxLength: 256 }),
        request_id: t.Optional(t.String()),
        details: t.Optional(t.Record(t.String(), t.Unknown())),
      }, { additionalProperties: false }),
      detail: { tags: ["audit"], summary: "Append an application audit event into hash-chained audit_logs" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.appendAppAuditEvent(params.ref, body as AppAuditEventInput);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .get("/", {
      detail: { tags: ["audit"], summary: "List configured SIEM / Webhook / Storage Archive audit sinks" },
    }, async ({ params, request }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        const sinks = await service.listSinks(params.ref);
        return { project_ref: params.ref, sinks };
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/", {
      body: t.Object({
        id: t.Optional(t.String()),
        name: t.String({ minLength: 1, maxLength: 64 }),
        kind: t.Union([t.Literal("webhook"), t.Literal("siem_cef"), t.Literal("storage_archive")]),
        destination: t.String({ minLength: 1, maxLength: 2048 }),
        signing_secret: t.Optional(t.String()),
        enabled: t.Optional(t.Boolean()),
      }, { additionalProperties: false }),
      detail: { tags: ["audit"], summary: "Create or update a continuous hash-chained audit sink" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.upsertSink(params.ref, {
          ...body,
          kind: body.kind as AuditSinkKind,
        } as UpsertAuditSinkInput);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .delete("/:sinkId", {
      detail: { tags: ["audit"], summary: "Delete an audit sink" },
    }, async ({ params, request }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.deleteSink(params.ref, params.sinkId);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/flush", {
      body: t.Optional(t.Object({
        batch_size: t.Optional(t.Integer({ minimum: 1, maximum: 1000 })),
      }, { additionalProperties: false })),
      detail: { tags: ["audit"], summary: "Flush new hash-chained audit events to all enabled sinks" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.flushProjectSinks(params.ref, { batchSize: body?.batch_size });
      } catch (error: unknown) {
        return handleError(error);
      }
    });
}

export const projectAuditSinkRoutes = createProjectAuditSinkRoutes();
