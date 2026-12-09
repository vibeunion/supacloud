import { Elysia, status, t } from "elysia";
import { config } from "../config";
import { requireProjectOrAdminAuth } from "../middleware/auth";
import {
  featureFlagsService,
  type FeatureFlagsService,
  type FlagEvaluationContext,
  type UpsertFeatureFlagInput,
} from "../services/feature-flags.service";
import { isAppError } from "../utils/errors";
import { verifyPlatformCapability } from "../utils/platform-capability";

export interface ProjectFlagRoutesDependencies {
  service?: Pick<
    FeatureFlagsService,
    "listFlags" | "getFlag" | "upsertFlag" | "deleteFlag" | "getHistory" | "rollbackFlag" | "evaluate"
  >;
  requireProject?: typeof requireProjectOrAdminAuth;
  capabilitySecret?: string;
}

const CAPABILITY_HEADER = "x-supacloud-capability";

export function createProjectFlagRoutes(dependencies: ProjectFlagRoutesDependencies = {}) {
  const service = dependencies.service ?? featureFlagsService;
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
          scope: "flags",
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

  return new Elysia({ prefix: "/v1/projects/:ref/flags" })
    .get("", {
      detail: { tags: ["flags"], summary: "List all feature flags and remote configs for project" },
    }, async ({ params, request }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        const flags = await service.listFlags(params.ref);
        return { project_ref: params.ref, flags };
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .put("/:key", {
      body: t.Object({
        enabled: t.Optional(t.Boolean()),
        value_type: t.Optional(t.Union([
          t.Literal("boolean"),
          t.Literal("string"),
          t.Literal("number"),
          t.Literal("json"),
        ])),
        default_value: t.Unknown(),
        rules: t.Optional(t.Array(t.Record(t.String(), t.Unknown()))),
        environment_overrides: t.Optional(t.Record(t.String(), t.Record(t.String(), t.Unknown()))),
        description: t.Optional(t.Union([t.String(), t.Null()])),
      }, { additionalProperties: false }),
      detail: { tags: ["flags"], summary: "Create or update a feature flag with versioning" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.upsertFlag(
          params.ref,
          params.key,
          body as unknown as UpsertFeatureFlagInput,
        );
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .delete("/:key", {
      detail: { tags: ["flags"], summary: "Delete a feature flag" },
    }, async ({ params, request }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.deleteFlag(params.ref, params.key);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .get("/:key/history", {
      query: t.Object({ limit: t.Optional(t.Numeric()) }),
      detail: { tags: ["flags"], summary: "Get change history versions for a feature flag" },
    }, async ({ params, request, query }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        const history = await service.getHistory(
          params.ref,
          params.key,
          query.limit !== undefined ? Number(query.limit) : 20,
        );
        return { project_ref: params.ref, flag_key: params.key, history };
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/:key/rollback", {
      body: t.Object({
        version: t.Integer({ minimum: 1 }),
      }, { additionalProperties: false }),
      detail: { tags: ["flags"], summary: "Rollback a feature flag to a prior version snapshot" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.rollbackFlag(params.ref, params.key, body.version);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/evaluate", {
      body: t.Object({
        key: t.Optional(t.String()),
        keys: t.Optional(t.Array(t.String())),
        context: t.Optional(t.Record(t.String(), t.Unknown())),
        fallback: t.Optional(t.Unknown()),
      }, { additionalProperties: false }),
      detail: { tags: ["flags"], summary: "Evaluate single, batch, or all feature flags for a context" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.evaluate(params.ref, {
          key: body.key,
          keys: body.keys,
          context: body.context as FlagEvaluationContext | undefined,
          fallback: body.fallback,
        });
      } catch (error: unknown) {
        return handleError(error);
      }
    });
}

export const projectFlagRoutes = createProjectFlagRoutes();
