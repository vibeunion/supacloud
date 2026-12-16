import { Elysia, status, t } from "elysia";
import * as auth from "../middleware/auth";
import {
  applyStagedOfflineBundle,
  completeChunkedBundleUpload,
  getOfflinePlatformOverview,
  getOfflineTransactionStatus,
  initChunkedBundleUpload,
  rollbackOfflineRelease,
  runStagedBundlePreflight,
  toggleOfflineOptionalAddon,
  writeBundleUploadChunk,
  type OfflineCenterDependencies,
} from "../services/offline-package-center.service";
import { redactLoggedSecrets } from "../services/secret-log-redaction";
import { SystemOpsValidationError } from "../services/system-auto-ops.service";
import { logger } from "../utils/logger";

export function createOfflinePackageRoutes(deps: OfflineCenterDependencies = {}) {
  return new Elysia({ name: "offline-packages" })
    .get(
      "/v1/system/offline-packages/overview",
      {
        detail: {
          tags: ["maintenance"],
          summary: "Get offline bundle, Linux/domestic OS compatibility, and component/addon overview",
        },
      },
      async ({ request }) => {
        const authError = await auth.requireAdminAuth(request);
        if (authError) return status(authError.status, authError.body);
        try {
          return await getOfflinePlatformOverview(deps);
        } catch (error: unknown) {
          logger.error("[OfflinePackages] Failed to load overview", {
            error: redactLoggedSecrets(error instanceof Error ? error.message : String(error)),
          });
          return status(500, {
            code: "OFFLINE_OVERVIEW_FAILED",
            message: "Failed to load offline package center overview",
          });
        }
      },
    )
    .post(
      "/v1/system/offline-packages/uploads",
      {
        body: t.Object({
          file_name: t.String({ minLength: 4, maxLength: 160 }),
          total_bytes: t.Integer({ minimum: 1 }),
          total_chunks: t.Integer({ minimum: 1, maximum: 4096 }),
          expected_sha256: t.Optional(t.String({ minLength: 64, maxLength: 64 })),
        }),
        detail: {
          tags: ["maintenance"],
          summary: "Initialize a chunked resumable offline bundle or patch upload session",
        },
      },
      async ({ body, request }) => {
        const authError = await auth.requireAdminAuth(request);
        if (authError) return status(authError.status, authError.body);
        try {
          const session = await initChunkedBundleUpload(
            {
              fileName: body.file_name,
              totalBytes: body.total_bytes,
              totalChunks: body.total_chunks,
              expectedSha256: body.expected_sha256,
            },
            deps,
          );
          return status(201, session);
        } catch (error: unknown) {
          if (error instanceof SystemOpsValidationError) {
            return status(error.statusCode, { code: error.code, message: error.message });
          }
          return status(500, {
            code: "OFFLINE_UPLOAD_INIT_FAILED",
            message: "Failed to initialize offline bundle upload session",
          });
        }
      },
    )
    .put(
      "/v1/system/offline-packages/uploads/:uploadId/chunks/:index",
      {
        params: t.Object({
          uploadId: t.String({ minLength: 36, maxLength: 36 }),
          index: t.String({ minLength: 1, maxLength: 6 }),
        }),
        parse: "none",
        detail: {
          tags: ["maintenance"],
          summary: "Upload a binary chunk for an active offline bundle upload session",
        },
      },
      async ({ params, request }) => {
        const authError = await auth.requireAdminAuth(request);
        if (authError) return status(authError.status, authError.body);
        const parsedIndex = Number.parseInt(params.index, 10);
        if (!Number.isSafeInteger(parsedIndex) || parsedIndex < 0) {
          return status(400, { code: "INVALID_CHUNK_INDEX", message: "Chunk index must be a non-negative integer" });
        }
        try {
          const rawBytes = new Uint8Array(await request.arrayBuffer());
          return await writeBundleUploadChunk(params.uploadId, parsedIndex, rawBytes, deps);
        } catch (error: unknown) {
          if (error instanceof SystemOpsValidationError) {
            return status(error.statusCode, { code: error.code, message: error.message });
          }
          return status(500, {
            code: "OFFLINE_CHUNK_WRITE_FAILED",
            message: "Failed to write offline bundle chunk",
          });
        }
      },
    )
    .post(
      "/v1/system/offline-packages/uploads/:uploadId/complete",
      {
        params: t.Object({
          uploadId: t.String({ minLength: 36, maxLength: 36 }),
        }),
        detail: {
          tags: ["maintenance"],
          summary: "Assemble uploaded chunks and verify Ed25519 signature + SHA-256 manifest offline",
        },
      },
      async ({ params, request }) => {
        const authError = await auth.requireAdminAuth(request);
        if (authError) return status(authError.status, authError.body);
        try {
          return await completeChunkedBundleUpload(params.uploadId, deps);
        } catch (error: unknown) {
          if (error instanceof SystemOpsValidationError) {
            return status(error.statusCode, { code: error.code, message: error.message });
          }
          return status(500, {
            code: "OFFLINE_UPLOAD_COMPLETE_FAILED",
            message: "Failed to complete and verify offline bundle upload",
          });
        }
      },
    )
    .post(
      "/v1/system/offline-packages/bundles/:bundleId/preflight",
      {
        params: t.Object({
          bundleId: t.String({ minLength: 1, maxLength: 96 }),
        }),
        detail: {
          tags: ["maintenance"],
          summary: "Run offline upgrade compatibility and Class A/B/C risk preflight on a staged bundle",
        },
      },
      async ({ params, request }) => {
        const authError = await auth.requireAdminAuth(request);
        if (authError) return status(authError.status, authError.body);
        try {
          return await runStagedBundlePreflight(params.bundleId, deps);
        } catch (error: unknown) {
          if (error instanceof SystemOpsValidationError) {
            return status(error.statusCode, { code: error.code, message: error.message });
          }
          return status(500, {
            code: "OFFLINE_PREFLIGHT_FAILED",
            message: "Failed to evaluate offline upgrade preflight",
          });
        }
      },
    )
    .post(
      "/v1/system/offline-packages/bundles/:bundleId/apply",
      {
        params: t.Object({
          bundleId: t.String({ minLength: 1, maxLength: 96 }),
        }),
        body: t.Optional(
          t.Object({
            dry_run: t.Optional(t.Boolean()),
          }),
        ),
        detail: {
          tags: ["maintenance"],
          summary: "Apply a verified staged offline bundle or component patch atomically",
        },
      },
      async ({ params, body, request }) => {
        const authError = await auth.requireAdminAuth(request);
        if (authError) return status(authError.status, authError.body);
        try {
          const tx = await applyStagedOfflineBundle(params.bundleId, { dryRun: body?.dry_run }, deps);
          return status(202, tx);
        } catch (error: unknown) {
          if (error instanceof SystemOpsValidationError) {
            return status(error.statusCode, { code: error.code, message: error.message });
          }
          return status(500, {
            code: "OFFLINE_APPLY_FAILED",
            message: "Failed to apply offline bundle",
          });
        }
      },
    )
    .post(
      "/v1/system/offline-packages/rollback",
      {
        body: t.Optional(
          t.Object({
            target_release_id: t.Optional(t.String({ minLength: 1, maxLength: 96 })),
          }),
        ),
        detail: {
          tags: ["maintenance"],
          summary: "Atomically roll back /opt/supacloud/current to a retained release directory",
        },
      },
      async ({ body, request }) => {
        const authError = await auth.requireAdminAuth(request);
        if (authError) return status(authError.status, authError.body);
        try {
          return await rollbackOfflineRelease(body?.target_release_id, deps);
        } catch (error: unknown) {
          if (error instanceof SystemOpsValidationError) {
            return status(error.statusCode, { code: error.code, message: error.message });
          }
          return status(500, {
            code: "OFFLINE_ROLLBACK_FAILED",
            message: "Failed to roll back offline release",
          });
        }
      },
    )
    .get(
      "/v1/system/offline-packages/transactions/:transactionId",
      {
        params: t.Object({
          transactionId: t.String({ minLength: 36, maxLength: 36 }),
        }),
        detail: {
          tags: ["maintenance"],
          summary: "Get offline upgrade or rollback transaction status and step ledger",
        },
      },
      async ({ params, request }) => {
        const authError = await auth.requireAdminAuth(request);
        if (authError) return status(authError.status, authError.body);
        try {
          return await getOfflineTransactionStatus(params.transactionId, deps);
        } catch (error: unknown) {
          if (error instanceof SystemOpsValidationError) {
            return status(error.statusCode, { code: error.code, message: error.message });
          }
          return status(500, {
            code: "OFFLINE_TX_READ_FAILED",
            message: "Failed to read offline transaction status",
          });
        }
      },
    )
    .post(
      "/v1/system/offline-packages/addons/:addonId/toggle",
      {
        params: t.Object({
          addonId: t.String({ minLength: 1, maxLength: 96 }),
        }),
        body: t.Object({
          enabled: t.Boolean(),
        }),
        detail: {
          tags: ["maintenance"],
          summary: "Enable or disable an installed optional offline addon",
        },
      },
      async ({ params, body, request }) => {
        const authError = await auth.requireAdminAuth(request);
        if (authError) return status(authError.status, authError.body);
        try {
          return await toggleOfflineOptionalAddon(params.addonId, body.enabled, deps);
        } catch (error: unknown) {
          if (error instanceof SystemOpsValidationError) {
            return status(error.statusCode, { code: error.code, message: error.message });
          }
          return status(500, {
            code: "OFFLINE_ADDON_TOGGLE_FAILED",
            message: "Failed to toggle optional addon state",
          });
        }
      },
    );
}

export const offlinePackageRoutes = createOfflinePackageRoutes();
