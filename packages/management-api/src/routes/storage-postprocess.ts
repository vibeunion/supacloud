import { Elysia, status, t } from "elysia";
import { requireProjectOrAdminAuth } from "../middleware/auth";
import { storagePostprocessService } from "../services/storage-postprocess.service";

const SidecarFormatSchema = t.Union([t.Literal("webp"), t.Literal("avif")]);

export const storagePostprocessRoutes = new Elysia({
  prefix: "/v1/projects/:ref/storage/postprocess",
})
  .onBeforeHandle(async ({ params, request }) => {
    const authError = await requireProjectOrAdminAuth(request, params.ref);
    if (authError) return status(authError.status, authError.body);
  })
  .get(
    "/policy",
    {
      params: t.Object({ ref: t.String() }),
      detail: {
        tags: ["storage"],
        summary: "Get project storage post-processing and upload security policy",
      },
    },
    async ({ params }) => {
      return await storagePostprocessService.getPolicy(params.ref);
    },
  )
  .put(
    "/policy",
    {
      params: t.Object({ ref: t.String() }),
      body: t.Object({
        enabled: t.Optional(t.Boolean()),
        buckets: t.Optional(t.Array(t.String())),
        strict_magic_bytes: t.Optional(t.Boolean()),
        block_svg_scripts: t.Optional(t.Boolean()),
        quarantine_until_clean: t.Optional(t.Boolean()),
        generate_sidecars: t.Optional(t.Array(SidecarFormatSchema)),
        sidecar_quality: t.Optional(t.Integer({ minimum: 10, maximum: 100 })),
        clamav_enabled: t.Optional(t.Boolean()),
        extract_media_metadata: t.Optional(t.Boolean()),
        extract_video_cover: t.Optional(t.Boolean()),
        register_artifacts: t.Optional(t.Boolean()),
        max_file_bytes: t.Optional(t.Integer({ minimum: 1024, maximum: 500 * 1024 * 1024 })),
      }),
      detail: {
        tags: ["storage"],
        summary: "Update project storage post-processing and upload security policy",
      },
    },
    async ({ params, body }) => {
      return await storagePostprocessService.updatePolicy(params.ref, body);
    },
  )
  .get(
    "/jobs",
    {
      params: t.Object({ ref: t.String() }),
      query: t.Object({
        status: t.Optional(t.String()),
        limit: t.Optional(t.Numeric()),
      }),
      detail: {
        tags: ["storage"],
        summary: "List asynchronous storage post-processing jobs",
      },
    },
    async ({ params, query }) => {
      const limit = query.limit !== undefined ? Number(query.limit) : undefined;
      return {
        jobs: await storagePostprocessService.listJobs(params.ref, {
          status: query.status,
          limit,
        }),
      };
    },
  )
  .get(
    "/quarantine",
    {
      params: t.Object({ ref: t.String() }),
      query: t.Object({
        limit: t.Optional(t.Numeric()),
      }),
      detail: {
        tags: ["storage"],
        summary: "List quarantined storage objects awaiting review",
      },
    },
    async ({ params, query }) => {
      const limit = query.limit !== undefined ? Number(query.limit) : 50;
      return {
        items: await storagePostprocessService.listQuarantined(params.ref, limit),
      };
    },
  )
  .post(
    "/jobs/:jobId/retry",
    {
      params: t.Object({ ref: t.String(), jobId: t.String() }),
      detail: {
        tags: ["storage"],
        summary: "Retry a failed or pending storage post-process job",
      },
    },
    async ({ params }) => {
      const job = await storagePostprocessService.retryJob(params.ref, params.jobId);
      if (!job) return status(404, { message: "Post-process job not found" });
      return { job };
    },
  )
  .post(
    "/quarantine/:jobId/release",
    {
      params: t.Object({ ref: t.String(), jobId: t.String() }),
      detail: {
        tags: ["storage"],
        summary: "Manually release a quarantined object after operator review",
      },
    },
    async ({ params }) => {
      const job = await storagePostprocessService.releaseQuarantine(params.ref, params.jobId);
      if (!job) return status(404, { message: "Quarantined object job not found" });
      return { job };
    },
  );
