import { Elysia, status, t } from "elysia";
import { config } from "../config";
import { requireProjectOrAdminAuth } from "../middleware/auth";
import {
  mediaSecurityPipelineService,
  type MediaPipelineOperation,
  type MediaSecurityPipelineService,
  type SubmitMediaPipelineJobInput,
} from "../services/media-security-pipeline.service";
import {
  platformGovernanceService,
  type PlatformGovernanceService,
} from "../services/platform-governance.service";
import { storagePostprocessService } from "../services/storage-postprocess.service";
import { isAppError } from "../utils/errors";
import { verifyPlatformCapability } from "../utils/platform-capability";

export interface ProjectMediaPipelineRoutesDependencies {
  service?: Pick<
    MediaSecurityPipelineService,
    "submitJob" | "listJobs" | "getJob" | "processJob" | "scanDirect"
  >;
  governance?: Pick<PlatformGovernanceService, "guardExecution">;
  requireProject?: typeof requireProjectOrAdminAuth;
  capabilitySecret?: string;
}

const CAPABILITY_HEADER = "x-supacloud-capability";

export function createProjectMediaPipelineRoutes(dependencies: ProjectMediaPipelineRoutesDependencies = {}) {
  const service = dependencies.service ?? mediaSecurityPipelineService;
  const governance = dependencies.governance ?? platformGovernanceService;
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
          scope: "media",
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

  return new Elysia({ prefix: "/v1/projects/:ref/media-pipeline" })
    .get("/policy", {
      detail: { tags: ["media-pipeline", "storage"], summary: "Get unified project media security and post-processing policy" },
    }, async ({ params, request }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        return await storagePostprocessService.getPolicy(params.ref);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .put("/policy", {
      body: t.Object({
        enabled: t.Optional(t.Boolean()),
        buckets: t.Optional(t.Array(t.String())),
        strict_magic_bytes: t.Optional(t.Boolean()),
        block_svg_scripts: t.Optional(t.Boolean()),
        quarantine_until_clean: t.Optional(t.Boolean()),
        generate_sidecars: t.Optional(t.Array(t.Union([t.Literal("webp"), t.Literal("avif")]))),
        sidecar_quality: t.Optional(t.Integer({ minimum: 10, maximum: 100 })),
        clamav_enabled: t.Optional(t.Boolean()),
        extract_media_metadata: t.Optional(t.Boolean()),
        extract_video_cover: t.Optional(t.Boolean()),
        register_artifacts: t.Optional(t.Boolean()),
        max_file_bytes: t.Optional(t.Integer({ minimum: 1024, maximum: 500 * 1024 * 1024 })),
        auto_ingest_search_collection: t.Optional(t.Union([t.String({ minLength: 1, maxLength: 63 }), t.Null()])),
        auto_ingest_extensions: t.Optional(t.Array(t.String())),
      }),
      detail: { tags: ["media-pipeline", "storage"], summary: "Update unified project media security and post-processing policy" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        return await storagePostprocessService.updatePolicy(params.ref, body);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/scan", {
      body: t.Object({
        bucket: t.Optional(t.String()),
        path: t.Optional(t.String()),
        content_base64: t.Optional(t.String()),
        declared_content_type: t.Optional(t.String()),
        filename: t.Optional(t.String()),
      }, { additionalProperties: false }),
      detail: { tags: ["media-pipeline"], summary: "Run synchronous security scan (magic MIME, SVG XSS, ZIP bomb, ClamAV)" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.scanDirect(params.ref, body);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/jobs", {
      body: t.Object({
        bucket: t.String({ minLength: 1 }),
        path: t.String({ minLength: 1 }),
        declared_content_type: t.Optional(t.String()),
        operations: t.Optional(t.Array(t.Record(t.String(), t.Unknown()))),
        idempotency_key: t.Optional(t.String({ minLength: 1, maxLength: 200 })),
        process_immediately: t.Optional(t.Boolean()),
      }, { additionalProperties: false }),
      detail: { tags: ["media-pipeline"], summary: "Submit an async media & security processing job" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        const input: SubmitMediaPipelineJobInput = {
          bucket: body.bucket,
          path: body.path,
          declared_content_type: body.declared_content_type,
          operations: body.operations as MediaPipelineOperation[] | undefined,
          idempotency_key: body.idempotency_key,
          process_immediately: body.process_immediately,
        };
        return await governance.guardExecution(
          params.ref,
          "media",
          () => service.submitJob(params.ref, input),
          { allowDbFallback: true },
        );
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .get("/jobs", {
      query: t.Object({
        limit: t.Optional(t.Numeric()),
      }),
      detail: { tags: ["media-pipeline"], summary: "List media pipeline jobs for project" },
    }, async ({ params, request, query }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        const jobs = await service.listJobs(
          params.ref,
          query.limit !== undefined ? Number(query.limit) : 50,
        );
        return { project_ref: params.ref, jobs };
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .get("/jobs/:jobId", {
      detail: { tags: ["media-pipeline"], summary: "Get media pipeline job status and outputs" },
    }, async ({ params, request }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.getJob(params.ref, params.jobId);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/jobs/:jobId/run", {
      detail: { tags: ["media-pipeline"], summary: "Execute or retry a queued media pipeline job immediately" },
    }, async ({ params, request }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.processJob(params.ref, params.jobId);
      } catch (error: unknown) {
        return handleError(error);
      }
    });
}

export const projectMediaPipelineRoutes = createProjectMediaPipelineRoutes();
