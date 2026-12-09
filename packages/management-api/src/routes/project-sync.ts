import { Elysia, status, t } from "elysia";
import { config } from "../config";
import { requireProjectOrAdminAuth } from "../middleware/auth";
import {
  localSyncService,
  type LocalSyncService,
  type UpsertSyncShapeInput,
} from "../services/local-sync.service";
import {
  platformGovernanceService,
  type PlatformGovernanceService,
} from "../services/platform-governance.service";
import { isAppError } from "../utils/errors";
import { verifyPlatformCapability } from "../utils/platform-capability";

export interface ProjectSyncRoutesDependencies {
  service?: Pick<
    LocalSyncService,
    "listShapes" | "upsertShape" | "deleteShape" | "pullShape" | "ackCheckpoint"
  >;
  governance?: Pick<PlatformGovernanceService, "guardExecution">;
  requireProject?: typeof requireProjectOrAdminAuth;
  capabilitySecret?: string;
}

const CAPABILITY_HEADER = "x-supacloud-capability";

export function createProjectSyncRoutes(dependencies: ProjectSyncRoutesDependencies = {}) {
  const service = dependencies.service ?? localSyncService;
  const governance = dependencies.governance ?? platformGovernanceService;
  const requireProject = dependencies.requireProject ?? requireProjectOrAdminAuth;
  const capabilitySecret = () => dependencies.capabilitySecret ?? config.platformCapabilitySecret;

  const authorize = async (request: Request, projectRef: string, allowCapability: boolean) => {
    if (allowCapability) {
      const capToken = request.headers.get(CAPABILITY_HEADER)?.trim();
      if (capToken) {
        const verified = verifyPlatformCapability(capabilitySecret(), capToken, {
          projectRef,
          scope: "sync",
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

  return new Elysia({ prefix: "/v1/projects/:ref/sync" })
    .get("/shapes", {
      detail: { tags: ["sync"], summary: "List registered local-first sync shapes" },
    }, async ({ params, request }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        const shapes = await service.listShapes(params.ref);
        return { project_ref: params.ref, shapes };
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .put("/shapes/:shapeKey", {
      body: t.Object({
        schema_name: t.Optional(t.String()),
        table_name: t.String({ minLength: 1 }),
        columns: t.Optional(t.Array(t.String())),
        cursor_column: t.String({ minLength: 1 }),
        deleted_column: t.Optional(t.Union([t.String(), t.Null()])),
        filter_column: t.Optional(t.Union([t.String(), t.Null()])),
        max_batch_size: t.Optional(t.Integer({ minimum: 10, maximum: 2000 })),
      }, { additionalProperties: false }),
      detail: { tags: ["sync"], summary: "Define or update a local-first replication shape" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.upsertShape(params.ref, params.shapeKey, body as UpsertSyncShapeInput);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .delete("/shapes/:shapeKey", {
      detail: { tags: ["sync"], summary: "Delete a registered sync shape" },
    }, async ({ params, request }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.deleteShape(params.ref, params.shapeKey);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/shapes/:shapeKey/pull", {
      body: t.Optional(t.Object({
        since_cursor: t.Optional(t.Union([t.String(), t.Null()])),
        filter_value: t.Optional(t.Union([t.String(), t.Null()])),
        limit: t.Optional(t.Integer({ minimum: 1, maximum: 2000 })),
      }, { additionalProperties: false })),
      detail: { tags: ["sync"], summary: "Pull initial snapshot or incremental delta rows for a sync shape" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        return await governance.guardExecution(
          params.ref,
          "sync",
          () => service.pullShape(params.ref, params.shapeKey, body ?? {}),
          { allowDbFallback: true },
        );
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/checkpoints", {
      body: t.Object({
        client_id: t.String({ minLength: 1 }),
        shape_key: t.String({ minLength: 1 }),
        last_cursor: t.String(),
      }, { additionalProperties: false }),
      detail: { tags: ["sync"], summary: "Acknowledge client offline sync checkpoint cursor" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.ackCheckpoint(params.ref, body);
      } catch (error: unknown) {
        return handleError(error);
      }
    });
}

export const projectSyncRoutes = createProjectSyncRoutes();
