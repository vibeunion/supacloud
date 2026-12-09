import { Elysia, status, t } from "elysia";
import { config } from "../config";
import { requireProjectOrAdminAuth } from "../middleware/auth";
import {
  platformGovernanceService,
  type PlatformGovernanceService,
} from "../services/platform-governance.service";
import {
  realtimeCrdtService,
  type CrdtRoomMode,
  type RealtimeCrdtService,
} from "../services/realtime-crdt.service";
import { isAppError } from "../utils/errors";
import { verifyPlatformCapability } from "../utils/platform-capability";

export interface ProjectCrdtRoutesDependencies {
  service?: Pick<
    RealtimeCrdtService,
    "listRooms" | "getRoomState" | "applyUpdate" | "compactAndSnapshot" | "deleteRoom"
  >;
  governance?: Pick<PlatformGovernanceService, "guardExecution">;
  requireProject?: typeof requireProjectOrAdminAuth;
  capabilitySecret?: string;
}

const CAPABILITY_HEADER = "x-supacloud-capability";

export function createProjectCrdtRoutes(dependencies: ProjectCrdtRoutesDependencies = {}) {
  const service = dependencies.service ?? realtimeCrdtService;
  const governance = dependencies.governance ?? platformGovernanceService;
  const requireProject = dependencies.requireProject ?? requireProjectOrAdminAuth;
  const capabilitySecret = () => dependencies.capabilitySecret ?? config.platformCapabilitySecret;

  const authorize = async (request: Request, projectRef: string, allowCapability: boolean) => {
    if (allowCapability) {
      const capToken = request.headers.get(CAPABILITY_HEADER)?.trim();
      if (capToken) {
        const verified = verifyPlatformCapability(capabilitySecret(), capToken, {
          projectRef,
          scope: "crdt",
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

  return new Elysia({ prefix: "/v1/projects/:ref/crdt" })
    .get("/rooms", {
      query: t.Object({ limit: t.Optional(t.Numeric()) }),
      detail: { tags: ["crdt", "realtime"], summary: "List managed CRDT synchronization rooms" },
    }, async ({ params, request, query }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        const rooms = await service.listRooms(
          params.ref,
          query.limit !== undefined ? Number(query.limit) : 50,
        );
        return { project_ref: params.ref, rooms };
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .get("/rooms/:roomId", {
      query: t.Object({ since_seq: t.Optional(t.Numeric()) }),
      detail: { tags: ["crdt", "realtime"], summary: "Fetch CRDT room snapshot and incremental deltas since sequence" },
    }, async ({ params, request, query }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.getRoomState(
          params.ref,
          params.roomId,
          query.since_seq !== undefined ? Number(query.since_seq) : 0,
        );
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/rooms/:roomId/updates", {
      body: t.Object({
        mode: t.Optional(t.Union([t.Literal("lww_json"), t.Literal("binary_base64")])),
        client_id: t.String({ minLength: 1 }),
        clock_ms: t.Optional(t.Integer({ minimum: 0 })),
        operations: t.Optional(t.Array(t.Object({
          key: t.String({ minLength: 1 }),
          value: t.Optional(t.Unknown()),
          clock_ms: t.Optional(t.Integer({ minimum: 0 })),
          deleted: t.Optional(t.Boolean()),
        }))),
        update_base64: t.Optional(t.String({ minLength: 1 })),
      }, { additionalProperties: false }),
      detail: { tags: ["crdt", "realtime"], summary: "Merge an incremental LWW JSON or binary Yjs/Loro CRDT update" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        return await governance.guardExecution(
          params.ref,
          "crdt",
          () => service.applyUpdate(params.ref, params.roomId, {
            ...body,
            mode: body.mode as CrdtRoomMode | undefined,
          }),
          { allowDbFallback: true },
        );
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/rooms/:roomId/snapshot", {
      body: t.Optional(t.Object({
        save_to_storage: t.Optional(t.Object({
          bucket: t.String({ minLength: 1 }),
          path: t.String({ minLength: 1 }),
        })),
        prune_updates: t.Optional(t.Boolean()),
      }, { additionalProperties: false })),
      detail: { tags: ["crdt", "realtime"], summary: "Compact CRDT update history and optionally persist snapshot to Storage" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.compactAndSnapshot(params.ref, params.roomId, body ?? {});
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .delete("/rooms/:roomId", {
      detail: { tags: ["crdt", "realtime"], summary: "Delete a CRDT room and its update log" },
    }, async ({ params, request }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.deleteRoom(params.ref, params.roomId);
      } catch (error: unknown) {
        return handleError(error);
      }
    });
}

export const projectCrdtRoutes = createProjectCrdtRoutes();
