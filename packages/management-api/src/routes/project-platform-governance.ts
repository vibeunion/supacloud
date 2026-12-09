import { Elysia, status, t } from "elysia";
import { requireProjectOrAdminAuth } from "../middleware/auth";
import {
  platformGovernanceService,
  type PlatformGovernanceService,
} from "../services/platform-governance.service";
import { isAppError } from "../utils/errors";

export interface ProjectPlatformGovernanceRoutesDependencies {
  service?: Pick<
    PlatformGovernanceService,
    | "getOverview"
    | "getPolicy"
    | "updatePolicy"
    | "tripCircuit"
    | "resetCircuit"
    | "listFailedJobs"
    | "replayFailedJob"
  >;
  requireProject?: typeof requireProjectOrAdminAuth;
}

export function createProjectPlatformGovernanceRoutes(
  dependencies: ProjectPlatformGovernanceRoutesDependencies = {},
) {
  const service = dependencies.service ?? platformGovernanceService;
  const requireProject = dependencies.requireProject ?? requireProjectOrAdminAuth;

  const handleError = (error: unknown) => {
    if (isAppError(error)) return status(error.statusCode, error.toJSON());
    throw error;
  };

  return new Elysia({ prefix: "/v1/projects/:ref/platform-governance" })
    .get("/overview", {
      detail: { tags: ["governance"], summary: "Inspect project cross-capability usage, circuits, and operational status" },
    }, async ({ params, request }) => {
      const authError = await requireProject(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.getOverview(params.ref);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .get("/policy", {
      detail: { tags: ["governance"], summary: "Read project cross-capability quotas and kill-switch policy" },
    }, async ({ params, request }) => {
      const authError = await requireProject(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.getPolicy(params.ref);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .put("/policy", {
      body: t.Object({
        paused: t.Optional(t.Boolean()),
        pause_reason: t.Optional(t.Union([t.String(), t.Null()])),
        capabilities: t.Optional(t.Record(t.String(), t.Record(t.String(), t.Unknown()))),
      }, { additionalProperties: false }),
      detail: { tags: ["governance"], summary: "Update project capability quotas, circuit thresholds, or kill-switch" },
    }, async ({ params, request, body }) => {
      const authError = await requireProject(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.updatePolicy(params.ref, body);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/circuits/:capability/trip", {
      body: t.Optional(t.Object({
        cooldown_ms: t.Optional(t.Integer({ minimum: 1000, maximum: 86_400_000 })),
        reason: t.Optional(t.String({ maxLength: 500 })),
      }, { additionalProperties: false })),
      detail: { tags: ["governance"], summary: "Manually trip a capability circuit breaker open" },
    }, async ({ params, request, body }) => {
      const authError = await requireProject(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.tripCircuit(params.ref, params.capability, body ?? {});
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/circuits/:capability/reset", {
      detail: { tags: ["governance"], summary: "Reset a capability circuit breaker back to closed" },
    }, async ({ params, request }) => {
      const authError = await requireProject(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.resetCircuit(params.ref, params.capability);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .get("/failed-jobs", {
      query: t.Object({ limit: t.Optional(t.Numeric()) }),
      detail: { tags: ["governance"], summary: "List failed/quarantined jobs across media, tabular, and inbound webhooks" },
    }, async ({ params, request, query }) => {
      const authError = await requireProject(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      try {
        const jobs = await service.listFailedJobs(
          params.ref,
          query.limit !== undefined ? Number(query.limit) : undefined,
        );
        return { project_ref: params.ref, jobs };
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/failed-jobs/replay", {
      body: t.Object({
        subsystem: t.Union([
          t.Literal("media"),
          t.Literal("tabular"),
          t.Literal("inbound_webhook"),
          t.Literal("inbound_email"),
        ]),
        job_id: t.String({ minLength: 1 }),
      }, { additionalProperties: false }),
      detail: { tags: ["governance"], summary: "Replay a failed media, tabular, inbound webhook, or inbound email job" },
    }, async ({ params, request, body }) => {
      const authError = await requireProject(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.replayFailedJob(params.ref, body);
      } catch (error: unknown) {
        return handleError(error);
      }
    });
}

export const projectPlatformGovernanceRoutes = createProjectPlatformGovernanceRoutes();
