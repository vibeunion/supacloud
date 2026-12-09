import { Elysia, status, t } from "elysia";
import { config } from "../config";
import { requireProjectOrAdminAuth } from "../middleware/auth";
import {
  platformGovernanceService,
  type PlatformGovernanceService,
} from "../services/platform-governance.service";
import {
  rtcBrokerService,
  type ProjectRtcConfigPatch,
  type RtcBrokerService,
} from "../services/rtc-broker.service";
import { isAppError } from "../utils/errors";
import { verifyPlatformCapability } from "../utils/platform-capability";

export interface ProjectRtcRoutesDependencies {
  service?: Pick<
    RtcBrokerService,
    "getConfig" | "updateConfig" | "issueTurnCredentials" | "issueRoomToken" | "ingestRecording" | "listRecordings"
  >;
  governance?: Pick<PlatformGovernanceService, "guardExecution">;
  requireProject?: typeof requireProjectOrAdminAuth;
  capabilitySecret?: string;
}

const CAPABILITY_HEADER = "x-supacloud-capability";

export function createProjectRtcRoutes(dependencies: ProjectRtcRoutesDependencies = {}) {
  const service = dependencies.service ?? rtcBrokerService;
  const governance = dependencies.governance ?? platformGovernanceService;
  const requireProject = dependencies.requireProject ?? requireProjectOrAdminAuth;
  const capabilitySecret = () => dependencies.capabilitySecret ?? config.platformCapabilitySecret;

  const authorize = async (request: Request, projectRef: string, allowCapability: boolean) => {
    if (allowCapability) {
      const capToken = request.headers.get(CAPABILITY_HEADER)?.trim();
      if (capToken) {
        const verified = verifyPlatformCapability(capabilitySecret(), capToken, {
          projectRef,
          scope: "rtc",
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

  return new Elysia({ prefix: "/v1/projects/:ref/rtc" })
    .get("/config", {
      detail: { tags: ["rtc"], summary: "Get TURN / LiveKit RTC broker configuration" },
    }, async ({ params, request }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.getConfig(params.ref);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .put("/config", {
      body: t.Object({
        enabled: t.Optional(t.Boolean()),
        turn_urls: t.Optional(t.Array(t.String())),
        turn_shared_secret: t.Optional(t.String()),
        livekit_url: t.Optional(t.Union([t.String(), t.Null()])),
        livekit_api_key: t.Optional(t.Union([t.String(), t.Null()])),
        livekit_api_secret: t.Optional(t.String()),
        default_turn_ttl_sec: t.Optional(t.Integer({ minimum: 60, maximum: 86400 })),
        default_token_ttl_sec: t.Optional(t.Integer({ minimum: 60, maximum: 86400 })),
      }, { additionalProperties: false }),
      detail: { tags: ["rtc"], summary: "Update TURN / LiveKit RTC broker settings and secrets" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.updateConfig(params.ref, body as ProjectRtcConfigPatch);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/turn-credentials", {
      body: t.Object({
        user_id: t.String({ minLength: 1 }),
        ttl_sec: t.Optional(t.Integer({ minimum: 60, maximum: 86400 })),
      }, { additionalProperties: false }),
      detail: { tags: ["rtc"], summary: "Issue ephemeral RFC5766 / coturn HMAC-SHA1 ICE credentials" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        return await governance.guardExecution(
          params.ref,
          "rtc",
          () => service.issueTurnCredentials(params.ref, body),
          { allowDbFallback: true },
        );
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/tokens", {
      body: t.Object({
        room_name: t.String({ minLength: 1 }),
        participant_identity: t.String({ minLength: 1 }),
        participant_name: t.Optional(t.String()),
        ttl_sec: t.Optional(t.Integer({ minimum: 60, maximum: 86400 })),
        can_publish: t.Optional(t.Boolean()),
        can_subscribe: t.Optional(t.Boolean()),
        can_publish_data: t.Optional(t.Boolean()),
      }, { additionalProperties: false }),
      detail: { tags: ["rtc"], summary: "Issue LiveKit-compatible room participant JWT token" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        return await governance.guardExecution(
          params.ref,
          "rtc",
          () => service.issueRoomToken(params.ref, body),
          { allowDbFallback: true },
        );
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/recordings/ingest", {
      body: t.Object({
        room_name: t.String({ minLength: 1 }),
        bucket: t.String({ minLength: 1 }),
        path: t.String({ minLength: 1 }),
        search_collection: t.Optional(t.String()),
        duration_sec: t.Optional(t.Integer({ minimum: 0 })),
        language: t.Optional(t.String()),
      }, { additionalProperties: false }),
      detail: { tags: ["rtc"], summary: "Register an RTC recording and optionally enqueue STT indexing into Hybrid Search" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        return await governance.guardExecution(
          params.ref,
          "rtc",
          () => service.ingestRecording(params.ref, body),
          { allowDbFallback: true },
        );
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .get("/recordings", {
      query: t.Object({ limit: t.Optional(t.Numeric()) }),
      detail: { tags: ["rtc"], summary: "List registered RTC room recordings" },
    }, async ({ params, request, query }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        const recordings = await service.listRecordings(
          params.ref,
          query.limit !== undefined ? Number(query.limit) : 30,
        );
        return { project_ref: params.ref, recordings };
      } catch (error: unknown) {
        return handleError(error);
      }
    });
}

export const projectRtcRoutes = createProjectRtcRoutes();
