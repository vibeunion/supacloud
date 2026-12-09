import { Elysia, status, t } from "elysia";
import { config } from "../config";
import { requireProjectOrAdminAuth } from "../middleware/auth";
import {
  contentModerationService,
  type ContentModerationService,
  type ModerationDecision,
  type ModerationProvider,
} from "../services/content-moderation.service";
import {
  platformGovernanceService,
  type PlatformGovernanceService,
} from "../services/platform-governance.service";
import { isAppError } from "../utils/errors";
import { verifyPlatformCapability } from "../utils/platform-capability";

export interface ProjectModerationRoutesDependencies {
  service?: Pick<
    ContentModerationService,
    "getPolicy" | "updatePolicy" | "moderateContent" | "listEvents" | "listReviewQueue" | "resolveReviewItem"
  >;
  governance?: Pick<PlatformGovernanceService, "guardExecution">;
  requireProject?: typeof requireProjectOrAdminAuth;
  capabilitySecret?: string;
}

const CAPABILITY_HEADER = "x-supacloud-capability";

export function createProjectModerationRoutes(
  dependencies: ProjectModerationRoutesDependencies = {},
) {
  const service = dependencies.service ?? contentModerationService;
  const governance = dependencies.governance ?? platformGovernanceService;
  const requireProject = dependencies.requireProject ?? requireProjectOrAdminAuth;
  const capabilitySecret = () => dependencies.capabilitySecret ?? config.platformCapabilitySecret;

  const authorize = async (request: Request, projectRef: string, allowCapability: boolean) => {
    if (allowCapability) {
      const capToken = request.headers.get(CAPABILITY_HEADER)?.trim();
      if (capToken) {
        const verified = verifyPlatformCapability(capabilitySecret(), capToken, {
          projectRef,
          scope: "moderation",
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

  return new Elysia({ prefix: "/v1/projects/:ref/moderation" })
    .get("/policy", {
      detail: { tags: ["moderation"], summary: "Get project UGC moderation policy" },
    }, async ({ params, request }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.getPolicy(params.ref);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .put("/policy", {
      body: t.Object({
        enabled: t.Optional(t.Boolean()),
        provider: t.Optional(t.Union([
          t.Literal("local"),
          t.Literal("openai_moderation"),
          t.Literal("webhook"),
        ])),
        provider_url: t.Optional(t.Union([t.String(), t.Null()])),
        provider_secret: t.Optional(t.String()),
        provider_secret_name: t.Optional(t.Union([t.String(), t.Null()])),
        default_action: t.Optional(t.Union([
          t.Literal("allow"),
          t.Literal("flag"),
          t.Literal("block"),
          t.Literal("quarantine"),
        ])),
        flag_threshold: t.Optional(t.Number({ minimum: 0, maximum: 1 })),
        block_threshold: t.Optional(t.Number({ minimum: 0, maximum: 1 })),
        block_pii: t.Optional(t.Boolean()),
        max_urls: t.Optional(t.Integer({ minimum: 1, maximum: 100 })),
        blocked_keywords: t.Optional(t.Array(t.String())),
        blocked_regexes: t.Optional(t.Array(t.String())),
        quarantine_bucket: t.Optional(t.String()),
      }, { additionalProperties: false }),
      detail: { tags: ["moderation"], summary: "Update project UGC moderation policy" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        return await governance.guardExecution(
          params.ref,
          "moderation",
          () => service.updatePolicy(params.ref, {
            ...body,
            provider: body.provider as ModerationProvider | undefined,
            default_action: body.default_action as ModerationDecision | undefined,
          }),
          { allowDbFallback: true },
        );
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/check", {
      body: t.Object({
        text: t.Optional(t.String()),
        image_url: t.Optional(t.String()),
        storage_object: t.Optional(t.Object({
          bucket: t.String({ minLength: 1 }),
          path: t.String({ minLength: 1 }),
        })),
        subject_id: t.Optional(t.String()),
        source_ref: t.Optional(t.String()),
        auto_quarantine: t.Optional(t.Boolean()),
      }, { additionalProperties: false }),
      detail: { tags: ["moderation"], summary: "Moderate text, image URL, or Storage object" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        return await governance.guardExecution(
          params.ref,
          "moderation",
          () => service.moderateContent(params.ref, body),
          { allowDbFallback: true },
        );
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .get("/events", {
      query: t.Object({
        decision: t.Optional(t.String()),
        limit: t.Optional(t.Numeric()),
      }),
      detail: { tags: ["moderation"], summary: "List recent content moderation events" },
    }, async ({ params, request, query }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        const events = await service.listEvents(params.ref, {
          decision: query.decision,
          limit: query.limit !== undefined ? Number(query.limit) : 50,
        });
        return { project_ref: params.ref, events };
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .get("/review-queue", {
      query: t.Object({
        status: t.Optional(t.String()),
        limit: t.Optional(t.Numeric()),
      }),
      detail: { tags: ["moderation"], summary: "List moderation review queue items" },
    }, async ({ params, request, query }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        const items = await service.listReviewQueue(params.ref, {
          status: query.status,
          limit: query.limit !== undefined ? Number(query.limit) : 50,
        });
        return { project_ref: params.ref, items };
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/review-queue/:id/resolve", {
      body: t.Object({
        resolution: t.Union([t.Literal("approve"), t.Literal("reject")]),
        notes: t.Optional(t.String()),
        resolved_by: t.Optional(t.String()),
      }, { additionalProperties: false }),
      detail: { tags: ["moderation"], summary: "Approve or reject a moderation review queue item" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.resolveReviewItem(params.ref, params.id, body);
      } catch (error: unknown) {
        return handleError(error);
      }
    });
}

export const projectModerationRoutes = createProjectModerationRoutes();
