import { Elysia, t, status } from "elysia";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { frontendService } from "../services/frontend.service";
import {
  FRONTEND_RELEASE_ARCHIVE_MAX_BYTES,
  FRONTEND_RELEASE_BLOB_MAX_BYTES,
  FRONTEND_RELEASE_LIST_DEFAULT_LIMIT,
  FRONTEND_RELEASE_LIST_MAX_LIMIT,
  FRONTEND_RELEASE_PRUNE_MAX_KEEP,
  FrontendReleaseError,
  frontendReleasePrincipal,
  frontendReleaseService,
} from "../services/frontend-release.service";
import { FRONTEND_FRAMEWORKS } from "../types/frontend";
import { FRAMEWORK_DEFAULTS } from "../types/frontend";
import { requireProjectOrAdminAuth } from "../middleware/auth";
import { MASKED_FRONTEND_VALUE, maskFrontendBuildLog, normalizeFrontendCustomDomain, toFrontendDeploymentResponse } from "../utils/frontend-security";
import { createFrontendEnvironmentRevision, FrontendEnvironmentConflictError } from "../utils/frontend-environment-revision";
import { createFrontendConfigurationRevision, FrontendConfigurationConflictError } from "../utils/frontend-configuration-revision";
import { FRONTEND_ARCHIVE_CONTENT_TYPE, FRONTEND_BLOB_CONTENT_TYPE } from "@supacloud/delivery/frontend-archive";
import { readFrontendTarZstd } from "@supacloud/delivery/frontend-archive-reader";
const SAFE_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;
const IMMUTABLE_UPLOAD_CHUNK_BYTES = 64 * 1024;

async function* sourceArchiveChunks(request: Request, expectedLength: number): AsyncGenerator<Uint8Array> {
  const reader = request.body?.getReader();
  if (!reader) throw new FrontendReleaseError("FRONTEND_RELEASE_ARCHIVE_INVALID", 400, "Frontend archive is empty");
  let received = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      received += chunk.value.byteLength;
      if (received > expectedLength) {
        throw new FrontendReleaseError("FRONTEND_RELEASE_CONTENT_LENGTH_MISMATCH", 400, "Frontend upload length does not match Content-Length");
      }
      yield chunk.value;
    }
    if (received !== expectedLength) {
      throw new FrontendReleaseError("FRONTEND_RELEASE_CONTENT_LENGTH_MISMATCH", 400, "Frontend upload length does not match Content-Length");
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function immutableReleaseContentLength(request: Request): number {
  const header = request.headers.get("content-length");
  if (header === null || !/^(?:[1-9]\d*)$/u.test(header)) {
    throw new FrontendReleaseError(
      "FRONTEND_RELEASE_CONTENT_LENGTH_INVALID",
      411,
      "Frontend release upload requires a canonical Content-Length",
    );
  }
  const length = Number(header);
  if (!Number.isSafeInteger(length) || length > FRONTEND_RELEASE_ARCHIVE_MAX_BYTES) {
    throw new FrontendReleaseError(
      "FRONTEND_RELEASE_ARCHIVE_TOO_LARGE",
      413,
      `Frontend release archive exceeds ${FRONTEND_RELEASE_ARCHIVE_MAX_BYTES} bytes`,
    );
  }
  return length;
}

function assertImmutableReleaseContentType(request: Request): void {
  if (request.headers.get("content-type")?.trim().toLowerCase() !== FRONTEND_ARCHIVE_CONTENT_TYPE) {
    throw new FrontendReleaseError(
      "FRONTEND_RELEASE_CONTENT_TYPE_INVALID",
      415,
      `Frontend release upload requires ${FRONTEND_ARCHIVE_CONTENT_TYPE}`,
    );
  }
}

function immutableBlobContentLength(request: Request): number {
  const header = request.headers.get("content-length");
  if (header === null || !/^(?:0|[1-9]\d*)$/u.test(header)) {
    throw new FrontendReleaseError(
      "FRONTEND_RELEASE_CONTENT_LENGTH_INVALID",
      411,
      "Frontend blob upload requires a canonical Content-Length",
    );
  }
  const length = Number(header);
  if (!Number.isSafeInteger(length) || length > FRONTEND_RELEASE_BLOB_MAX_BYTES) {
    throw new FrontendReleaseError(
      "FRONTEND_RELEASE_BLOB_TOO_LARGE",
      413,
      `Frontend blob exceeds ${FRONTEND_RELEASE_BLOB_MAX_BYTES} bytes`,
    );
  }
  return length;
}

function assertImmutableBlobContentType(request: Request): void {
  if (request.headers.get("content-type")?.trim().toLowerCase() !== FRONTEND_BLOB_CONTENT_TYPE) {
    throw new FrontendReleaseError(
      "FRONTEND_RELEASE_CONTENT_TYPE_INVALID",
      415,
      `Frontend blob upload requires ${FRONTEND_BLOB_CONTENT_TYPE}`,
    );
  }
}

async function streamImmutableBlob(
  request: Request,
  session: Awaited<ReturnType<typeof frontendReleaseService.prepareBlobUpload>>,
  expectedLength: number,
): Promise<void> {
  const reader = request.body?.getReader();
  if (!reader) {
    if (expectedLength === 0) return;
    throw new FrontendReleaseError("FRONTEND_RELEASE_BLOB_INVALID", 400, "Frontend blob body is empty");
  }
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (chunk.value.byteLength === 0) continue;
      try {
        for (let offset = 0; offset < chunk.value.byteLength; offset += IMMUTABLE_UPLOAD_CHUNK_BYTES) {
          await session.write(chunk.value.subarray(offset, offset + IMMUTABLE_UPLOAD_CHUNK_BYTES));
        }
      } catch (error: unknown) {
        await reader.cancel().catch(() => undefined);
        throw error;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

const manifestFileEntrySchema = t.Object({
  path: t.String({ minLength: 1, maxLength: 1024 }),
  sha256: t.String({ minLength: 64, maxLength: 64 }),
  size: t.Integer({ minimum: 0 }),
}, { additionalProperties: false });

async function streamImmutableReleaseArchive(
  request: Request,
  session: Awaited<ReturnType<typeof frontendReleaseService.prepareReleaseUpload>>,
): Promise<void> {
  const reader = request.body?.getReader();
  if (!reader) {
    throw new FrontendReleaseError("FRONTEND_RELEASE_ARCHIVE_INVALID", 400, "Frontend release archive is empty");
  }
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      try {
        for (let offset = 0; offset < chunk.value.byteLength; offset += IMMUTABLE_UPLOAD_CHUNK_BYTES) {
          await session.write(chunk.value.subarray(offset, offset + IMMUTABLE_UPLOAD_CHUNK_BYTES));
        }
      } catch (error: unknown) {
        await reader.cancel();
        throw error;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function releasePage(query: { cursor?: string; limit?: string }): { cursor?: string; limit: number } {
  const limitText = query.limit ?? String(FRONTEND_RELEASE_LIST_DEFAULT_LIMIT);
  if (!/^(?:[1-9]\d*)$/u.test(limitText)) {
    throw new FrontendReleaseError(
      "FRONTEND_RELEASE_PAGE_INVALID",
      400,
      `Frontend release page limit must be 1-${FRONTEND_RELEASE_LIST_MAX_LIMIT}`,
    );
  }
  const limit = Number(limitText);
  if (limit > FRONTEND_RELEASE_LIST_MAX_LIMIT) {
    throw new FrontendReleaseError(
      "FRONTEND_RELEASE_PAGE_INVALID",
      400,
      `Frontend release page limit must be 1-${FRONTEND_RELEASE_LIST_MAX_LIMIT}`,
    );
  }
  return { ...(query.cursor ? { cursor: query.cursor } : {}), limit };
}

function releaseError(error: unknown) {
  if (error instanceof FrontendReleaseError) {
    return status(error.statusCode, { code: error.code, error: error.message });
  }
  throw error;
}

export const frontendRoutes = new Elysia({ prefix: "/v1/projects/:ref/frontend" })
  // Group guard: delegated proofs must pass operations capability checks to prevent unauthorized deployments or env updates
  .onBeforeHandle(async ({ params, request }) => {
    const authError = await requireProjectOrAdminAuth(request, params.ref);
    if (authError) return status(authError.status, authError.body);
  })
  .get(
    "/deployments",
    {
      params: t.Object({
        ref: t.String(),
      }),
      detail: { tags: ["frontend"], summary: "List frontend deployments" },
    },
    async ({ params }) => {
      const deployments = await frontendService.listDeployments(params.ref);
      return { deployments: deployments.map(toFrontendDeploymentResponse) };
    }
  )

  .get(
    "/deployments/:id",
    {
      params: t.Object({
        ref: t.String(),
        id: t.String(),
      }),
      detail: { tags: ["frontend"], summary: "Get a frontend deployment" },
    },
    async ({ params, set }) => {
      const deployment = await frontendService.getDeployment(params.ref, params.id);
      if (!deployment) {
                return status(404, { message: "Deployment not found", code: "404" });
      }
      return {
        ...toFrontendDeploymentResponse(deployment), env_revision: createFrontendEnvironmentRevision(deployment),
        configuration_revision: createFrontendConfigurationRevision(deployment),
      };
    }
  )

  .get(
    "/deployments/:id/releases",
    {
      params: t.Object({ ref: t.String(), id: t.String() }),
      query: t.Object({ cursor: t.Optional(t.String()), limit: t.Optional(t.String()) }),
      detail: { tags: ["frontend"], summary: "List verified immutable frontend releases" },
    },
    async ({ params, query }) => {
      try {
        return await frontendReleaseService.listReleases(params.ref, params.id, releasePage(query));
      } catch (error: unknown) {
        return releaseError(error);
      }
    }
  )

  .get(
    "/deployments/:id/active-release",
    {
      params: t.Object({ ref: t.String(), id: t.String() }),
      detail: { tags: ["frontend"], summary: "Read verified active release and rollback identity without scanning history" },
    },
    async ({ params }) => {
      try {
        return await frontendReleaseService.activeReleaseSnapshot(params.ref, params.id);
      } catch (error: unknown) {
        return releaseError(error);
      }
    }
  )

  .get(
    "/deployments/:id/rollback-release",
    {
      params: t.Object({ ref: t.String(), id: t.String() }),
      detail: { tags: ["frontend"], summary: "Read the journal-verified previous release and current CAS for rollback" },
    },
    async ({ params }) => {
      try {
        return await frontendReleaseService.rollbackSnapshot(params.ref, params.id);
      } catch (error: unknown) {
        return releaseError(error);
      }
    }
  )

  .get(
    "/deployments/:id/releases/:releaseId",
    {
      params: t.Object({ ref: t.String(), id: t.String(), releaseId: t.String() }),
      detail: { tags: ["frontend"], summary: "Get a verified immutable frontend release" },
    },
    async ({ params }) => {
      try {
        return {
          project_ref: params.ref,
          deployment_id: params.id,
          release: await frontendReleaseService.release(params.ref, params.id, params.releaseId),
        };
      } catch (error: unknown) {
        return releaseError(error);
      }
    }
  )

  .post(
    "/deployments/:id/releases/plan",
    {
      params: t.Object({ ref: t.String(), id: t.String() }),
      body: t.Object({ files: t.Array(manifestFileEntrySchema) }, { additionalProperties: false }),
      detail: { tags: ["frontend"], summary: "Negotiate missing content-addressed blobs for a static frontend release" },
    },
    async ({ params, body }) => {
      try {
        return await frontendReleaseService.planBlobRelease(params.ref, params.id, body.files);
      } catch (error: unknown) {
        return releaseError(error);
      }
    }
  )

  .put(
    "/deployments/:id/releases/blobs/:blobSha256",
    {
      params: t.Object({ ref: t.String(), id: t.String(), blobSha256: t.String() }),
      parse: "none",
      detail: { tags: ["frontend"], summary: "Upload a single content-addressed static frontend blob" },
    },
    async ({ params, request }) => {
      try {
        assertImmutableBlobContentType(request);
        const expectedLength = immutableBlobContentLength(request);
        const headerSha = request.headers.get("x-supacloud-content-sha256")?.trim();
        const expectedSha256 = headerSha && headerSha.length > 0 ? headerSha : params.blobSha256;
        const upload = await frontendReleaseService.prepareBlobUpload(
          params.ref,
          params.id,
          params.blobSha256,
          expectedLength,
        );
        try {
          await streamImmutableBlob(request, upload, expectedLength);
          const staged = await upload.finish(expectedSha256);
          const committed = await frontendReleaseService.commitBlobUpload(params.ref, params.id, staged);
          return status(committed.created ? 201 : 200, committed);
        } finally {
          await upload.abort();
        }
      } catch (error: unknown) {
        return releaseError(error);
      }
    }
  )

  .post(
    "/deployments/:id/releases/assemble",
    {
      params: t.Object({ ref: t.String(), id: t.String() }),
      body: t.Object({ files: t.Array(manifestFileEntrySchema) }, { additionalProperties: false }),
      detail: { tags: ["frontend"], summary: "Assemble a verified immutable static release from uploaded blobs" },
    },
    async ({ params, body }) => {
      try {
        const release = await frontendReleaseService.assembleReleaseFromBlobs(params.ref, params.id, body.files);
        return status(201, { project_ref: params.ref, deployment_id: params.id, release });
      } catch (error: unknown) {
        return releaseError(error);
      }
    }
  )

  .post(
    "/deployments/:id/releases/blobs/gc",
    {
      params: t.Object({ ref: t.String(), id: t.String() }),
      body: t.Optional(t.Object({}, { additionalProperties: false })),
      detail: { tags: ["frontend"], summary: "Collect blobs unreferenced by any retained immutable frontend release" },
    },
    async ({ params }) => {
      try {
        return await frontendReleaseService.gcUnreferencedBlobs(params.ref, params.id);
      } catch (error: unknown) {
        return releaseError(error);
      }
    }
  )

  .post(
    "/deployments/:id/releases/prune",
    {
      params: t.Object({ ref: t.String(), id: t.String() }),
      body: t.Object({
        keep: t.Integer({ minimum: 1, maximum: FRONTEND_RELEASE_PRUNE_MAX_KEEP }),
        dry_run: t.Boolean(),
      }, { additionalProperties: false }),
      detail: { tags: ["frontend"], summary: "Prune immutable frontend releases beyond the explicit retention count" },
    },
    async ({ params, body }) => {
      try {
        return await frontendReleaseService.pruneReleases(params.ref, params.id, {
          keep: body.keep,
          dryRun: body.dry_run,
        });
      } catch (error: unknown) {
        return releaseError(error);
      }
    }
  )

  .post(
    "/deployments/:id/releases",
    {
      params: t.Object({ ref: t.String(), id: t.String() }),
      parse: "none",
      detail: { tags: ["frontend"], summary: "Create a verified immutable prebuilt static release" },
    },
    async ({ params, request }) => {
      try {
        assertImmutableReleaseContentType(request);
        const expectedLength = immutableReleaseContentLength(request);
        const upload = await frontendReleaseService.prepareReleaseUpload(params.ref, params.id, expectedLength);
        const expectedSha256 = request.headers.get("x-supacloud-content-sha256")?.trim() || "";
        try {
          await streamImmutableReleaseArchive(request, upload);
          const archive = await upload.finish(expectedSha256);
          const release = await frontendReleaseService.createRelease(params.ref, params.id, archive);
          return status(201, { project_ref: params.ref, deployment_id: params.id, release });
        } finally {
          await upload.abort();
        }
      } catch (error: unknown) {
        return releaseError(error);
      }
    }
  )

  .post(
    "/deployments/:id/releases/:releaseId/activate",
    {
      params: t.Object({ ref: t.String(), id: t.String(), releaseId: t.String() }),
      body: t.Object({
        mutation_id: t.String(),
        expected_active_release_id: t.String(),
        expected_activation_id: t.String(),
      }),
      detail: { tags: ["frontend"], summary: "CAS activate an immutable static frontend release" },
    },
    async ({ params, body, request }) => {
      try {
        await frontendReleaseService.assertMutationSupported(params.ref, params.id);
        const principal = await frontendReleasePrincipal(request);
        return await frontendReleaseService.activateRelease({
          projectRef: params.ref,
          deploymentId: params.id,
          releaseId: params.releaseId,
          expectedActiveReleaseId: body.expected_active_release_id,
          expectedActivationId: body.expected_activation_id,
          mutationId: body.mutation_id,
          principal,
        });
      } catch (error: unknown) {
        return releaseError(error);
      }
    }
  )

  .post(
    "/deployments",
    {
      params: t.Object({
        ref: t.String(),
      }),
      body: t.Object({
        name: t.String({ minLength: 1, maxLength: 100, pattern: "^[^\\r\\n]+$" }),
        framework: t.Union(FRONTEND_FRAMEWORKS.map((value) => t.Literal(value))),
        domain: t.Optional(t.String()),
        custom_domains: t.Optional(t.Array(t.String())),
        build_command: t.Optional(t.String()),
        output_dir: t.Optional(t.String()),
        install_command: t.Optional(t.String()),
        node_version: t.Optional(t.String()),
        health_check_path: t.Optional(t.String()),
        https_redirect: t.Optional(t.Boolean()),
        response_headers: t.Optional(t.Record(t.String(), t.String())),
        cache_rules: t.Optional(t.Array(t.Object({
          path: t.String(),
          cache_control: t.String(),
        }))),
        env_vars: t.Optional(t.Record(t.String(), t.String())),
      }),
      detail: { tags: ["frontend"], summary: "Create a frontend deployment" },
    },
    async ({ params, body, set }) => {
      const deployment = await frontendService.createDeployment(params.ref, body);

      set.status = 201;
      return toFrontendDeploymentResponse(deployment);
    }
  )

  .patch(
    "/deployments/:id",
    {
      params: t.Object({
        ref: t.String(),
        id: t.String(),
      }),
      body: t.Object({
        name: t.Optional(t.String({ minLength: 1, maxLength: 100, pattern: "^[^\\r\\n]+$" })),
        domain: t.Optional(t.String()),
        custom_domains: t.Optional(t.Array(t.String())),
        build_command: t.Optional(t.String()),
        output_dir: t.Optional(t.String()),
        install_command: t.Optional(t.String()),
        node_version: t.Optional(t.String()),
        health_check_path: t.Optional(t.String()),
        https_redirect: t.Optional(t.Boolean()),
        response_headers: t.Optional(t.Record(t.String(), t.String())),
        cache_rules: t.Optional(t.Array(t.Object({
          path: t.String(),
          cache_control: t.String(),
        }))),
        env_vars: t.Optional(t.Record(t.String(), t.String())),
      }),
      detail: { tags: ["frontend"], summary: "Update a frontend deployment" },
    },
    async ({ params, body, set }) => {
      const deployment = await frontendService.updateDeployment(params.ref, params.id, body);

      if (!deployment) {
                return status(404, { message: "Deployment not found", code: "404" });
      }

      if (deployment.project_ref !== params.ref || deployment.id !== params.id) {
        return status(502, { code: "INVALID_RECEIPT", message: "Invalid deployment update receipt" });
      }
      return {
        ...toFrontendDeploymentResponse(deployment),
        success: true, operation: "update_deployment", deployment_id: params.id,
      };
    }
  )

  .put(
    "/deployments/:id/configuration",
    {
      params: t.Object({ ref: t.String(), id: t.String() }),
      body: t.Object({
        expected_revision: t.Optional(t.String({ minLength: 1, maxLength: 256 })),
        configuration: t.Object({
          build_command: t.String(), output_dir: t.String(), install_command: t.String(),
          node_version: t.String(), health_check_path: t.String(),
        }),
        git: t.Object({ url: t.String(), branch: t.String() }),
      }),
      detail: { tags: ["frontend"], summary: "Save build and Git configuration together" },
    },
    async ({ params, body }) => {
      if (body.expected_revision === undefined) {
        return status(428, { code: "CONFIGURATION_PRECONDITION_REQUIRED", message: "Read the configuration before replacing it" });
      }
      const deployment = await frontendService.saveBuildConfiguration(
        params.ref, params.id, body.configuration, body.git.url, body.git.branch, body.expected_revision,
      ).catch((error: unknown) => {
        if (error instanceof FrontendConfigurationConflictError) return error;
        throw error;
      });
      if (deployment instanceof FrontendConfigurationConflictError) {
        return status(409, {
          code: "CONFIGURATION_CONFLICT", message: deployment.message,
          project_ref: params.ref, deployment_id: params.id, expected_revision: body.expected_revision,
        });
      }
      if (!deployment) return status(404, { code: "404", message: "Deployment not found" });
      if (deployment.project_ref !== params.ref || deployment.id !== params.id) {
        return status(502, { code: "INVALID_RECEIPT", message: "Invalid configuration update receipt" });
      }
      return {
        ...toFrontendDeploymentResponse(deployment),
        success: true, operation: "update_configuration", deployment_id: params.id,
        previous_configuration_revision: body.expected_revision,
        configuration_revision: createFrontendConfigurationRevision(deployment),
      };
    },
  )

  .delete(
    "/deployments/:id",
    {
      params: t.Object({
        ref: t.String(),
        id: t.String(),
      }),
      detail: { tags: ["frontend"], summary: "Delete a frontend deployment" },
    },
    async ({ params, set }) => {
      const deletion = await frontendService.deleteDeployment(params.ref, params.id);
      if (deletion === "active") {
        return status(409, {
          message: "Immutable frontend release is active",
          code: "FRONTEND_RELEASE_ACTIVE",
        });
      }
      if (deletion === "not_found") {
                return status(404, { message: "Deployment not found", code: "404" });
      }
      if (deletion !== "deleted") return status(502, { message: "Invalid deletion result", code: "INVALID_RECEIPT" });
      return {
        success: true, operation: "delete_deployment", project_ref: params.ref, deployment_id: params.id,
        message: "Deployment deleted successfully",
      };
    }
  )

  .post(
    "/deployments/:id/deploy/git",
    {
      params: t.Object({
        ref: t.String(),
        id: t.String(),
      }),
      body: t.Object({
        git_url: t.String(),
        branch: t.Optional(t.String({ default: "main" })),
      }),
      detail: { tags: ["frontend"], summary: "Deploy from git repository" },
    },
    async ({ params, body, set }) => {
      const deployment = await frontendService.getDeployment(params.ref, params.id);
      if (!deployment) {
                return status(404, { message: "Deployment not found", code: "404" });
      }

      const result = await frontendService.deployFromGit(
        params.ref,
        params.id,
        body.git_url,
        body.branch
      );

      return result;
    }
  )

  .post(
    "/deployments/:id/deploy/upload",
    {
      params: t.Object({
        ref: t.String(),
        id: t.String(),
      }),
      parse: "none",
      detail: { tags: ["frontend"], summary: "Deploy from uploaded tar.zst source" },
    },
    async ({ params, request, set }) => {
      const deployment = await frontendService.getDeployment(params.ref, params.id);
      if (!deployment) {
                return status(404, { message: "Deployment not found", code: "404" });
      }

      if (!SAFE_ID_PATTERN.test(params.ref) || !SAFE_ID_PATTERN.test(params.id)) {
        set.status = 400;
        return {
          success: false,
          deployment_id: params.id,
          url: "",
          build_log: "",
          message: "Invalid project reference or deployment id",
        };
      }

      let expectedLength: number;
      try {
        assertImmutableReleaseContentType(request);
        expectedLength = immutableReleaseContentLength(request);
      } catch (error: unknown) {
        return releaseError(error);
      }
      const tempDir = await mkdtemp(path.join(tmpdir(), "supacloud-frontend-upload-"));
      const extractDir = path.join(tempDir, "extract");

      try {
        try {
          await readFrontendTarZstd(sourceArchiveChunks(request, expectedLength), extractDir);
        } catch (error: unknown) {
          if (error instanceof FrontendReleaseError) return releaseError(error);
          set.status = 400;
          return {
            success: false, deployment_id: params.id, url: "", build_log: "",
            message: "Invalid frontend tar.zst archive",
          };
        }
        return await frontendService.deployFromSource(params.ref, params.id, extractDir);
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    }
  )

  .post(
    "/deployments/:id/redeploy",
    {
      params: t.Object({
        ref: t.String(),
        id: t.String(),
      }),
      detail: { tags: ["frontend"], summary: "Redeploy a frontend deployment" },
    },
    async ({ params, set }) => {
      const deployment = await frontendService.getDeployment(params.ref, params.id);
      if (!deployment) {
                return status(404, { message: "Deployment not found", code: "404" });
      }

      const deploymentDir = `/var/supacloud/frontends/${params.ref}/${params.id}`;
      const sourceDir = `${deploymentDir}/source`;

      const result = await frontendService.deployFromSource(params.ref, params.id, sourceDir);
      if (result.deployment_id !== params.id) return status(502, { message: "Invalid build result", code: "INVALID_RECEIPT" });
      return { ...result, project_ref: params.ref, operation: "redeploy" };
    }
  )

  .get(
    "/deployments/:id/logs",
    {
      params: t.Object({
        ref: t.String(),
        id: t.String(),
      }),
      detail: { tags: ["frontend"], summary: "Get deployment build logs" },
    },
    async ({ params, set }) => {
      const buildLog = await frontendService.getBuildLog(params.ref, params.id);
      return { project_ref: params.ref, deployment_id: params.id, logs: buildLog };
    }
  )

  .put(
    "/deployments/:id/env",
    {
      params: t.Object({
        ref: t.String(),
        id: t.String(),
      }),
      body: t.Object({
        mode: t.Optional(t.Union([t.Literal("merge"), t.Literal("replace")])),
        expected_revision: t.Optional(t.String({ minLength: 1, maxLength: 256 })),
        env_vars: t.Optional(t.Record(t.String(), t.String())),
        env_entries: t.Optional(t.Array(t.Object({ name: t.String(), value: t.String() }), { maxItems: 256 })),
      }),
      detail: { tags: ["frontend"], summary: "Set deployment environment variables" },
    },
    async ({ params, body, set }) => {
      if ((body.env_vars === undefined) === (body.env_entries === undefined)) {
        return status(400, { code: "INVALID_ENV_INPUT", message: "Provide one environment representation" });
      }
      let environment: Record<string, string>;
      if (body.env_entries !== undefined) {
        const names = body.env_entries.map(entry => entry.name);
        if (new Set(names).size !== names.length) {
          return status(400, { code: "INVALID_ENV_INPUT", message: "Duplicate environment variable name" });
        }
        environment = Object.fromEntries(body.env_entries.map(entry => [entry.name, entry.value]));
      } else if (body.env_vars !== undefined) {
        environment = body.env_vars;
      } else {
        return status(400, { code: "INVALID_ENV_INPUT", message: "Missing environment variables" });
      }
      const mode = body.mode ?? "merge";
      if (mode === "replace" && body.expected_revision === undefined) {
        return status(428, { code: "ENVIRONMENT_PRECONDITION_REQUIRED", message: "Read the environment before replacing it" });
      }
      const deployment = await frontendService.setEnvVars(params.ref, params.id, environment, mode, body.expected_revision)
        .catch((error: unknown) => {
          if (error instanceof FrontendEnvironmentConflictError) return error;
          throw error;
        });
      if (deployment instanceof FrontendEnvironmentConflictError) {
        return status(409, {
          code: "ENVIRONMENT_CONFLICT", message: deployment.message,
          project_ref: params.ref, deployment_id: params.id, expected_revision: body.expected_revision,
        });
      }
      if (!deployment) {
                return status(404, { message: "Deployment not found", code: "404" });
      }
      if (deployment.project_ref !== params.ref || deployment.id !== params.id
        || mode === "replace" && Object.keys(deployment.env_vars).length !== Object.keys(environment).length
        || Object.entries(environment).some(([name, value]) => !Object.hasOwn(deployment.env_vars, name)
          || typeof deployment.env_vars[name] !== "string"
          || value !== MASKED_FRONTEND_VALUE && deployment.env_vars[name] !== value)) {
        return status(502, { code: "INVALID_RECEIPT", message: "Invalid environment update receipt" });
      }
      return {
        ...toFrontendDeploymentResponse(deployment),
        success: true, operation: "update_env", deployment_id: params.id, mode,
        env_revision: createFrontendEnvironmentRevision(deployment),
        ...(body.expected_revision === undefined ? {} : { previous_env_revision: body.expected_revision }),
      };
    }
  )

  .post(
    "/deployments/:id/domains",
    {
      params: t.Object({
        ref: t.String(),
        id: t.String(),
      }),
      body: t.Object({
        domain: t.String(),
      }),
      detail: { tags: ["frontend"], summary: "Add a custom domain" },
    },
    async ({ params, body, set }) => {
      const deployment = await frontendService.addCustomDomain(params.ref, params.id, body.domain);
      if (!deployment) {
                return status(404, { message: "Deployment not found", code: "404" });
      }
      return toFrontendDeploymentResponse(deployment);
    }
  )

  .delete(
    "/deployments/:id/domains/:domain",
    {
      params: t.Object({
        ref: t.String(),
        id: t.String(),
        domain: t.String(),
      }),
      detail: { tags: ["frontend"], summary: "Remove a custom domain" },
    },
    async ({ params, set }) => {
      const deployment = await frontendService.removeCustomDomain(
        params.ref,
        params.id,
        params.domain
      );
      if (!deployment) {
                return status(404, { message: "Deployment not found", code: "404" });
      }
      const domain = normalizeFrontendCustomDomain(params.domain);
      if (deployment.id !== params.id || deployment.project_ref !== params.ref
        || deployment.custom_domains.includes(domain)) {
        return status(502, { message: "Invalid domain deletion result", code: "INVALID_RECEIPT" });
      }
      return {
        ...toFrontendDeploymentResponse(deployment), success: true, operation: "remove_domain",
        deployment_id: params.id, domain: params.domain,
      };
    }
  )

  .get(
    "/frameworks",
    { detail: { tags: ["frontend"], summary: "List supported frontend frameworks" } },
    async () => {
      return {
        frameworks: Object.entries(FRAMEWORK_DEFAULTS).map(([id, config]) => ({
          id,
          name: id.charAt(0).toUpperCase() + id.slice(1).replace("js", "JS").replace("kit", "Kit"),
          defaults: config,
        })),
      };
    }
  )

  .post(
    "/deployments/:id/tokens",
    {
      params: t.Object({
        ref: t.String(),
        id: t.String(),
      }),
      body: t.Object({
        name: t.String({ minLength: 1 }),
      }),
      detail: { tags: ["frontend"], summary: "Create a deploy token" },
    },
    async ({ params, body, set }) => {
      const result = await frontendService.createDeployToken(params.ref, params.id, body.name);
      if (!result) {
                return status(404, { message: "Deployment not found", code: "404" });
      }
      return result;
    }
  )

  .get(
    "/deployments/:id/tokens",
    {
      params: t.Object({
        ref: t.String(),
        id: t.String(),
      }),
      detail: { tags: ["frontend"], summary: "List deploy tokens" },
    },
    async ({ params, set }) => {
      const tokens = await frontendService.listDeployTokens(params.ref, params.id);
      return { project_ref: params.ref, deployment_id: params.id, tokens };
    }
  )

  .delete(
    "/deployments/:id/tokens/:tokenId",
    {
      params: t.Object({
        ref: t.String(),
        id: t.String(),
        tokenId: t.String(),
      }),
      detail: { tags: ["frontend"], summary: "Delete a deploy token" },
    },
    async ({ params, set }) => {
      const success = await frontendService.deleteDeployToken(params.ref, params.id, params.tokenId);
      if (success === false) {
                return status(404, { message: "Token not found", code: "404" });
      }
      if (success !== true) return status(502, { message: "Invalid token deletion result", code: "INVALID_RECEIPT" });
      return {
        success: true, operation: "delete_token", project_ref: params.ref, deployment_id: params.id,
        token_id: params.tokenId, message: "Token deleted successfully",
      };
    }
  )

  .put(
    "/deployments/:id/git",
    {
      params: t.Object({
        ref: t.String(),
        id: t.String(),
      }),
      body: t.Object({
        git_url: t.String(),
        branch: t.Optional(t.String({ default: "main" })),
      }),
      detail: { tags: ["frontend"], summary: "Set git configuration" },
    },
    async ({ params, body, set }) => {
      const deployment = await frontendService.setGitConfig(
        params.ref,
        params.id,
        body.git_url,
        body.branch || "main"
      );
      if (!deployment) {
                return status(404, { message: "Deployment not found", code: "404" });
      }
      if (deployment.project_ref !== params.ref || deployment.id !== params.id) {
        return status(502, { code: "INVALID_RECEIPT", message: "Invalid Git update receipt" });
      }
      return {
        ...toFrontendDeploymentResponse(deployment),
        success: true, operation: "update_git", deployment_id: params.id,
      };
    }
  )

  .get(
    "/deployments/:id/records",
    {
      params: t.Object({
        ref: t.String(),
        id: t.String(),
      }),
      detail: { tags: ["frontend"], summary: "List DNS records" },
    },
    async ({ params, set }) => {
      const records = await frontendService.listDnsRecords(params.ref, params.id);
      if (!records) {
        return status(404, { message: "Deployment not found", code: "404" });
      }
      return { records };
    }
  )

  .get(
    "/deployments/:id/deployment-records",
    {
      params: t.Object({
        ref: t.String(),
        id: t.String(),
      }),
      detail: { tags: ["frontend"], summary: "List deployment records" },
    },
    async ({ params, set }) => {
      const records = await frontendService.listDeploymentRecords(params.ref, params.id);
      const deployment = await frontendService.getDeployment(params.ref, params.id);
      const secrets = Object.values(deployment?.env_vars || {});
      return {
        records: records.map((record) => ({
          ...record,
          build_log: maskFrontendBuildLog(record.build_log, secrets),
        })),
      };
    }
  )

  .get(
    "/deployments/:id/deployment-records/:recordId",
    {
      params: t.Object({
        ref: t.String(),
        id: t.String(),
        recordId: t.String(),
      }),
      detail: { tags: ["frontend"], summary: "Get a deployment record" },
    },
    async ({ params, set }) => {
      const record = await frontendService.getDeploymentRecord(params.ref, params.id, params.recordId);
      if (!record) {
                return status(404, { message: "Record not found", code: "404" });
      }
      const deployment = await frontendService.getDeployment(params.ref, params.id);
      return {
        ...record,
        build_log: maskFrontendBuildLog(
          record.build_log,
          Object.values(deployment?.env_vars || {}),
        ),
      };
    }
  );
