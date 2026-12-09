import { Elysia, status, t } from "elysia";
import { config } from "../config";
import { requireProjectOrAdminAuth } from "../middleware/auth";
import {
  complianceLifecycleService,
  type ComplianceLifecycleService,
  type ErasureRequestInput,
  type PiiCategory,
  type PiiRedactionMode,
} from "../services/compliance-lifecycle.service";
import { isAppError } from "../utils/errors";
import { verifyPlatformCapability } from "../utils/platform-capability";

export interface ProjectComplianceRoutesDependencies {
  service?: Pick<
    ComplianceLifecycleService,
    "redact" | "listLifecycleRules" | "upsertLifecycleRule" | "deleteLifecycleRule" | "runLifecycleSweep" | "executeErasure" | "listErasureRequests"
  >;
  requireProject?: typeof requireProjectOrAdminAuth;
  capabilitySecret?: string;
}

const CAPABILITY_HEADER = "x-supacloud-capability";

export function createProjectComplianceRoutes(dependencies: ProjectComplianceRoutesDependencies = {}) {
  const service = dependencies.service ?? complianceLifecycleService;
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
          scope: "compliance",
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

  return new Elysia({ prefix: "/v1/projects/:ref/compliance" })
    .post("/pii/redact", {
      body: t.Object({
        text: t.Optional(t.String()),
        value: t.Optional(t.Unknown()),
        categories: t.Optional(t.Array(t.String())),
        mode: t.Optional(t.Union([t.Literal("mask"), t.Literal("partial"), t.Literal("hash")])),
      }, { additionalProperties: false }),
      detail: { tags: ["compliance"], summary: "Redact PII (email, phone, CN ID, SSN, Luhn card, tokens) in text or JSON" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.redact(params.ref, {
          text: body.text,
          value: body.value,
          categories: body.categories as PiiCategory[] | undefined,
          mode: body.mode as PiiRedactionMode | undefined,
        });
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .get("/lifecycle", {
      detail: { tags: ["compliance"], summary: "List storage object TTL lifecycle rules" },
    }, async ({ params, request }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        const rules = await service.listLifecycleRules(params.ref);
        return { project_ref: params.ref, rules };
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/lifecycle", {
      body: t.Object({
        id: t.Optional(t.String()),
        bucket: t.String({ minLength: 1 }),
        prefix: t.Optional(t.String()),
        expire_after_days: t.Integer({ minimum: 1, maximum: 3650 }),
        enabled: t.Optional(t.Boolean()),
      }, { additionalProperties: false }),
      detail: { tags: ["compliance"], summary: "Create or update a storage TTL lifecycle rule" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.upsertLifecycleRule(params.ref, body);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .delete("/lifecycle/:ruleId", {
      detail: { tags: ["compliance"], summary: "Delete a storage TTL lifecycle rule" },
    }, async ({ params, request }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.deleteLifecycleRule(params.ref, params.ruleId);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/lifecycle/sweep", {
      body: t.Optional(t.Object({ dry_run: t.Optional(t.Boolean()) }, { additionalProperties: false })),
      detail: { tags: ["compliance"], summary: "Run storage object TTL expiration sweep (supports dry_run)" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.runLifecycleSweep(params.ref, { dry_run: body?.dry_run });
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/erasure", {
      body: t.Object({
        subject_id: t.String({ minLength: 1 }),
        emails: t.Optional(t.Array(t.String())),
        tables: t.Optional(t.Array(t.Object({
          schema: t.Optional(t.String()),
          table: t.String({ minLength: 1 }),
          column: t.String({ minLength: 1 }),
        }))),
        storage_prefixes: t.Optional(t.Array(t.Object({
          bucket: t.String({ minLength: 1 }),
          prefix: t.String(),
        }))),
        search_collections: t.Optional(t.Array(t.String({ minLength: 1 }))),
        scrub_notifications: t.Optional(t.Boolean()),
        dry_run: t.Optional(t.Boolean()),
      }, { additionalProperties: false }),
      detail: { tags: ["compliance"], summary: "Execute GDPR right-to-erasure cascade across DB, Storage, Search, and Inbox" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.executeErasure(params.ref, body as ErasureRequestInput);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .get("/erasure", {
      query: t.Object({ limit: t.Optional(t.Numeric()) }),
      detail: { tags: ["compliance"], summary: "List right-to-erasure audit receipts" },
    }, async ({ params, request, query }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        const requests = await service.listErasureRequests(
          params.ref,
          query.limit !== undefined ? Number(query.limit) : 50,
        );
        return { project_ref: params.ref, requests };
      } catch (error: unknown) {
        return handleError(error);
      }
    });
}

export const projectComplianceRoutes = createProjectComplianceRoutes();
