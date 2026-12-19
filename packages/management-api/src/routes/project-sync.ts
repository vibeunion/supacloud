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
    | "listShapes"
    | "upsertShape"
    | "deleteShape"
    | "pullShape"
    | "ackCheckpoint"
  > &
    Partial<Pick<LocalSyncService, "pullRealtimeShape" | "pullRealtimeSnapshot">>;
  governance?: Pick<PlatformGovernanceService, "guardExecution">;
  requireProject?: typeof requireProjectOrAdminAuth;
  capabilitySecret?: string;
}

const CAPABILITY_HEADER = "x-supacloud-capability";
const SUBSCRIBER_JWT_HEADER = "x-subscriber-jwt";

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

  const extractSubscriberJwt = (request: Request, explicit?: string | null): string | null => {
    const trimmed = explicit?.trim();
    if (trimmed) return trimmed;
    const headerVal = request.headers.get(SUBSCRIBER_JWT_HEADER)?.trim();
    if (!headerVal) return null;
    return headerVal.startsWith("Bearer ") ? headerVal.slice(7).trim() : headerVal;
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
    .get("/shapes/:shapeKey/snapshot", {
      query: t.Optional(t.Object({
        limit: t.Optional(t.Numeric({ minimum: 1, maximum: 100000 })),
        cursor: t.Optional(t.String()),
        snapshot_id: t.Optional(t.String()),
        chunk_index: t.Optional(t.Numeric({ minimum: 0 })),
        filter_value: t.Optional(t.String()),
      })),
      detail: {
        tags: ["sync"],
        summary: "Fetch a WAL-LSN-aligned, RLS-isolated table snapshot page for a sync shape",
      },
    }, async ({ params, request, query }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      if (!service.pullRealtimeSnapshot) {
        return status(501, { error: "Realtime shape snapshot engine is not configured" });
      }
      const subscriberJwt = extractSubscriberJwt(request);
      try {
        return await governance.guardExecution(
          params.ref,
          "sync",
          () =>
            service.pullRealtimeSnapshot!(params.ref, params.shapeKey, {
              limit: query?.limit,
              cursor: query?.cursor ?? null,
              snapshot_id: query?.snapshot_id ?? null,
              chunk_index: query?.chunk_index,
              filter_value: query?.filter_value ?? null,
              subscriber_jwt: subscriberJwt,
            }),
          { allowDbFallback: true },
        );
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/shapes/:shapeKey/pull", {
      body: t.Optional(t.Object({
        engine: t.Optional(t.Union([t.Literal("sql"), t.Literal("realtime")])),
        since_cursor: t.Optional(t.Union([t.String(), t.Null()])),
        since_offset: t.Optional(t.Integer({ minimum: 0 })),
        filter_value: t.Optional(t.Union([t.String(), t.Null()])),
        limit: t.Optional(t.Integer({ minimum: 1, maximum: 2000 })),
        snapshot: t.Optional(
          t.Union([t.Literal("auto"), t.Literal("always"), t.Literal("never")]),
        ),
        snapshot_limit: t.Optional(t.Integer({ minimum: 1, maximum: 100000 })),
        snapshot_cursor: t.Optional(t.Union([t.String(), t.Null()])),
        snapshot_id: t.Optional(t.Union([t.String(), t.Null()])),
        subscriber_jwt: t.Optional(t.Union([t.String(), t.Null()])),
      }, { additionalProperties: false })),
      detail: { tags: ["sync"], summary: "Pull initial snapshot or incremental delta rows for a sync shape" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      const reqBody = body ?? {};
      const useRealtime =
        reqBody.engine === "realtime" ||
        reqBody.since_offset !== undefined ||
        reqBody.snapshot_id !== undefined ||
        reqBody.snapshot_cursor !== undefined;

      try {
        if (useRealtime && service.pullRealtimeShape) {
          const subscriberJwt = extractSubscriberJwt(request, reqBody.subscriber_jwt);
          return await governance.guardExecution(
            params.ref,
            "sync",
            () =>
              service.pullRealtimeShape!(params.ref, params.shapeKey, {
                since_offset: reqBody.since_offset,
                filter_value: reqBody.filter_value ?? null,
                limit: reqBody.limit,
                snapshot: reqBody.snapshot,
                snapshot_limit: reqBody.snapshot_limit,
                snapshot_cursor: reqBody.snapshot_cursor ?? null,
                snapshot_id: reqBody.snapshot_id ?? null,
                subscriber_jwt: subscriberJwt,
              }),
            { allowDbFallback: true },
          );
        }

        return await governance.guardExecution(
          params.ref,
          "sync",
          () =>
            service.pullShape(params.ref, params.shapeKey, {
              since_cursor: reqBody.since_cursor,
              filter_value: reqBody.filter_value,
              limit: reqBody.limit,
            }),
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
