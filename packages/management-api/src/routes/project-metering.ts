import { Elysia, status, t } from "elysia";
import { config } from "../config";
import { requireProjectOrAdminAuth } from "../middleware/auth";
import {
  tenantMeteringService,
  type PlanEntitlementRule,
  type TenantMeteringService,
} from "../services/tenant-metering.service";
import { isAppError } from "../utils/errors";
import { verifyPlatformCapability } from "../utils/platform-capability";

export interface ProjectMeteringRoutesDependencies {
  service?: Pick<
    TenantMeteringService,
    | "listPlans"
    | "upsertPlan"
    | "assignSubjectPlan"
    | "recordUsage"
    | "checkEntitlement"
    | "consumeEntitlement"
    | "getSubjectUsageSummary"
  >;
  requireProject?: typeof requireProjectOrAdminAuth;
  capabilitySecret?: string;
}

const CAPABILITY_HEADER = "x-supacloud-capability";

export function createProjectMeteringRoutes(dependencies: ProjectMeteringRoutesDependencies = {}) {
  const service = dependencies.service ?? tenantMeteringService;
  const requireProject = dependencies.requireProject ?? requireProjectOrAdminAuth;
  const capabilitySecret = () => dependencies.capabilitySecret ?? config.platformCapabilitySecret;

  const authorize = async (
    request: Request,
    projectRef: string,
    allowCapability: boolean,
  ) => {
    if (allowCapability) {
      const capToken = request.headers.get(CAPABILITY_HEADER)?.trim();
      if (capToken) {
        const verified = verifyPlatformCapability(capabilitySecret(), capToken, {
          projectRef,
          scope: "metering",
        });
        if (verified.ok) return undefined;
        return { status: 401, body: { error: verified.error } };
      }
    }
    return await requireProject(request, projectRef);
  };

  const handleError = (error: unknown) => {
    if (isAppError(error)) {
      return status(error.statusCode, error.toJSON());
    }
    throw error;
  };

  return new Elysia({ prefix: "/v1/projects/:ref/metering" })
    .get("/plans", {
      detail: { tags: ["metering"], summary: "List tenant-facing metering plans and entitlements" },
    }, async ({ params, request }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        const plans = await service.listPlans(params.ref);
        return { project_ref: params.ref, plans };
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .put("/plans/:planKey", {
      body: t.Object({
        name: t.String({ minLength: 1 }),
        entitlements: t.Record(t.String(), t.Record(t.String(), t.Unknown())),
      }, { additionalProperties: false }),
      detail: { tags: ["metering"], summary: "Create or update a tenant-facing plan and its feature limits" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.upsertPlan(params.ref, params.planKey, body);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .put("/subjects/:subjectId/plan", {
      body: t.Object({
        plan_key: t.String({ minLength: 1 }),
        overrides: t.Optional(t.Record(t.String(), t.Record(t.String(), t.Unknown()))),
      }, { additionalProperties: false }),
      detail: { tags: ["metering"], summary: "Assign a plan and optional overrides to an application end-user or org" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.assignSubjectPlan(params.ref, params.subjectId, {
          plan_key: body.plan_key,
          overrides: body.overrides as Record<string, Partial<PlanEntitlementRule>> | undefined,
        });
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .get("/subjects/:subjectId/usage", {
      detail: { tags: ["metering"], summary: "Get subject entitlement limits and current period usage" },
    }, async ({ params, request }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.getSubjectUsageSummary(params.ref, params.subjectId);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/events", {
      body: t.Object({
        subject_id: t.String({ minLength: 1 }),
        feature_key: t.String({ minLength: 1 }),
        quantity: t.Number({ minimum: 0 }),
        idempotency_key: t.Optional(t.String({ minLength: 1, maxLength: 200 })),
        metadata: t.Optional(t.Record(t.String(), t.Unknown())),
      }, { additionalProperties: false }),
      detail: { tags: ["metering"], summary: "Record an idempotent application metering usage event" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.recordUsage(params.ref, body);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/check", {
      body: t.Object({
        subject_id: t.String({ minLength: 1 }),
        feature_key: t.String({ minLength: 1 }),
        quantity: t.Optional(t.Number({ minimum: 0 })),
      }, { additionalProperties: false }),
      detail: { tags: ["metering"], summary: "Check whether subject is entitled to consume feature quota" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.checkEntitlement(params.ref, body);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/consume", {
      body: t.Object({
        subject_id: t.String({ minLength: 1 }),
        feature_key: t.String({ minLength: 1 }),
        quantity: t.Optional(t.Number({ minimum: 0 })),
        idempotency_key: t.Optional(t.String({ minLength: 1, maxLength: 200 })),
        metadata: t.Optional(t.Record(t.String(), t.Unknown())),
      }, { additionalProperties: false }),
      detail: { tags: ["metering"], summary: "Atomically check entitlement quota and record usage if allowed" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.consumeEntitlement(params.ref, body);
      } catch (error: unknown) {
        return handleError(error);
      }
    });
}

export const projectMeteringRoutes = createProjectMeteringRoutes();
