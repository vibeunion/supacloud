import { getVerifiedRequestPrincipal } from "../middleware/auth";
import type { MutationPrincipal } from "./project-mutation.service";
import { rustOpsdService } from "./rust-opsd.service";
import { FrontendReleaseActivationService } from "./frontend-release-activation";
import { FrontendReleaseBlobStore } from "./frontend-release-blobs";
import {
  assertFrontendIdentity,
  FRONTEND_RELEASE_LIST_DEFAULT_LIMIT,
  FRONTEND_RELEASE_PRUNE_MAX_KEEP,
  FRONTEND_RELEASE_PRUNE_SCHEMA,
  FrontendReleaseError,
  frontendReleaseError,
  parseActivationCheckpoint,
  type ActivateFrontendReleaseInput,
  type FrontendBlobCommitReceipt,
  type FrontendBlobGcReceipt,
  type FrontendBlobReleasePlan,
  type FrontendBlobUploadSession,
  type FrontendManifestFileEntry,
  type FrontendReleaseActivation,
  type FrontendReleaseGateway,
  type FrontendReleaseInventory,
  type FrontendReleaseListPage,
  type FrontendReleasePruneReceipt,
  type FrontendReleaseRecord,
  type FrontendReleaseUploadSession,
  type FrontendRollbackSnapshot,
  type VerifiedStagedFrontendArchive,
  type VerifiedStagedFrontendBlob,
} from "./frontend-release-contract";
import { gatewayService } from "./gateway.service";
import {
  frontendReleaseMutationStore,
  type FrontendReleaseMutationStore,
} from "./frontend-release-mutation";
import { FrontendReleaseStorage } from "./frontend-release-storage";
import {
  withFrontendDeploymentLock,
  type FrontendDeploymentLock,
} from "./frontend-deployment-lock";

export {
  FRONTEND_RELEASE_ARCHIVE_MAX_BYTES,
  FRONTEND_RELEASE_BLOB_MAX_BYTES,
  FRONTEND_RELEASE_LIST_DEFAULT_LIMIT,
  FRONTEND_RELEASE_LIST_MAX_LIMIT,
  FRONTEND_RELEASE_PRUNE_MAX_KEEP,
  FrontendReleaseError,
  type ActivateFrontendReleaseInput,
  type ExpectedActiveReleaseId,
  type FrontendBlobCommitReceipt,
  type FrontendBlobGcReceipt,
  type FrontendBlobReleasePlan,
  type FrontendBlobUploadSession,
  type FrontendManifestFileEntry,
  type FrontendReleaseActivation,
  type FrontendReleaseInventory,
  type FrontendReleasePruneReceipt,
  type FrontendReleaseRecord,
  type VerifiedStagedFrontendBlob,
} from "./frontend-release-contract";

interface FrontendReleaseServiceOptions {
  baseDir?: string;
  gateway?: FrontendReleaseGateway;
  mutations?: FrontendReleaseMutationStore;
  deploymentLock?: FrontendDeploymentLock;
  now?: () => Date;
  interruption?: (phase: "after_prepared" | "after_authority" | "after_route") => void;
  beforePublish?: (artifactDir: string, finalDir: string) => Promise<void> | void;
}

export class FrontendReleaseService {
  private readonly storage: FrontendReleaseStorage;
  private readonly blobs: FrontendReleaseBlobStore;
  private readonly activation: FrontendReleaseActivationService;
  private readonly mutations: FrontendReleaseMutationStore;
  private readonly gateway: FrontendReleaseGateway;
  private readonly deploymentLock: FrontendDeploymentLock;

  constructor(options: FrontendReleaseServiceOptions = {}) {
    const gateway = options.gateway ?? gatewayService;
    const mutations = options.mutations ?? frontendReleaseMutationStore();
    this.deploymentLock = options.deploymentLock ?? withFrontendDeploymentLock;
    this.mutations = mutations;
    this.gateway = gateway;
    this.storage = new FrontendReleaseStorage({
      ...(options.baseDir === undefined ? {} : { baseDir: options.baseDir }),
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.beforePublish === undefined ? {} : { beforePublish: options.beforePublish }),
    });
    this.blobs = new FrontendReleaseBlobStore(this.storage);
    this.activation = new FrontendReleaseActivationService({
      storage: this.storage,
      gateway,
      mutations,
      deploymentLock: this.deploymentLock,
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.interruption === undefined ? {} : { interruption: options.interruption }),
    });
  }

  async createRelease(
    projectRef: string,
    deploymentId: string,
    archive: VerifiedStagedFrontendArchive,
  ): Promise<FrontendReleaseRecord> {
    return this.deploymentLock(projectRef, deploymentId, async () => {
      await this.storage.assertMutationSupported(projectRef, deploymentId);
      return this.storage.createRelease(projectRef, deploymentId, archive);
    });
  }

  prepareReleaseUpload(
    projectRef: string,
    deploymentId: string,
    expectedLength: number,
  ): Promise<FrontendReleaseUploadSession> {
    return this.storage.prepareReleaseUpload(projectRef, deploymentId, expectedLength);
  }

  planBlobRelease(
    projectRef: string,
    deploymentId: string,
    entries: readonly FrontendManifestFileEntry[],
  ): Promise<FrontendBlobReleasePlan> {
    return this.deploymentLock(projectRef, deploymentId, () =>
      this.blobs.planBlobRelease(projectRef, deploymentId, entries));
  }

  prepareBlobUpload(
    projectRef: string,
    deploymentId: string,
    blobSha256: string,
    expectedLength: number,
  ): Promise<FrontendBlobUploadSession> {
    return this.blobs.prepareBlobUpload(projectRef, deploymentId, blobSha256, expectedLength);
  }

  commitBlobUpload(
    projectRef: string,
    deploymentId: string,
    blob: VerifiedStagedFrontendBlob,
  ): Promise<FrontendBlobCommitReceipt> {
    return this.deploymentLock(projectRef, deploymentId, () =>
      this.blobs.commitBlobUpload(projectRef, deploymentId, blob));
  }

  assembleReleaseFromBlobs(
    projectRef: string,
    deploymentId: string,
    entries: readonly FrontendManifestFileEntry[],
  ): Promise<FrontendReleaseRecord> {
    return this.deploymentLock(projectRef, deploymentId, () =>
      this.blobs.assembleReleaseFromBlobs(projectRef, deploymentId, entries));
  }

  gcUnreferencedBlobs(
    projectRef: string,
    deploymentId: string,
  ): Promise<FrontendBlobGcReceipt> {
    return this.deploymentLock(projectRef, deploymentId, () =>
      this.blobs.gcUnreferencedBlobs(
        projectRef,
        deploymentId,
        async () => (await this.mutations.activeForDeployment(projectRef, deploymentId)) !== null,
      ));
  }

  assertMutationSupported(projectRef: string, deploymentId: string): Promise<void> {
    return this.storage.assertMutationSupported(projectRef, deploymentId);
  }

  async pruneReleases(
    projectRef: string,
    deploymentId: string,
    options: { keep: number; dryRun: boolean },
  ): Promise<FrontendReleasePruneReceipt> {
    assertFrontendIdentity(projectRef, deploymentId);
    if (!Number.isSafeInteger(options.keep) || options.keep < 1
      || options.keep > FRONTEND_RELEASE_PRUNE_MAX_KEEP) {
      throw frontendReleaseError(
        "FRONTEND_RELEASE_RETENTION_INVALID",
        400,
        `Frontend release retention keep must be between 1 and ${FRONTEND_RELEASE_PRUNE_MAX_KEEP}`,
      );
    }
    if (typeof options.dryRun !== "boolean") {
      throw frontendReleaseError(
        "FRONTEND_RELEASE_RETENTION_INVALID",
        400,
        "Frontend release retention requires an explicit dry_run flag",
      );
    }
    return this.deploymentLock(projectRef, deploymentId, async () => {
      await this.storage.assertMutationSupported(projectRef, deploymentId);
      if (await this.mutations.activeForDeployment(projectRef, deploymentId)) {
        throw frontendReleaseError(
          "FRONTEND_RELEASE_BUSY",
          409,
          "Frontend release activation remains unresolved",
        );
      }
      await this.blobs.assertNoActiveBlobUploads(projectRef, deploymentId);
      const releaseIds = await this.storage.retainedReleaseIds(projectRef, deploymentId);
      const active = await this.storage.activeRelease(projectRef, deploymentId);
      if (active && !releaseIds.includes(active.release_id)) {
        throw frontendReleaseError(
          "FRONTEND_RELEASE_AUTHORITY_INVALID",
          500,
          "Active frontend release is absent from retained inventory",
        );
      }
      const protectedIds = new Set<string>();
      let previousAuthority: { release_id: string; sha256: string; tree_sha256: string } | null = null;
      if (active) {
        protectedIds.add(active.release_id);
        const mutation = await this.mutations.read(projectRef, active.mutation_id);
        const checkpoint = mutation ? parseActivationCheckpoint(mutation.checkpoint) : null;
        if (!mutation || !checkpoint || mutation.status !== "succeeded"
          || mutation.operation !== "frontend.release.activate") {
          throw frontendReleaseError(
            "FRONTEND_RELEASE_OUTCOME_UNKNOWN",
            503,
            "Frontend release success journal is invalid",
          );
        }
        if (checkpoint.previous_authority) {
          previousAuthority = {
            release_id: checkpoint.previous_authority.release_id,
            sha256: checkpoint.previous_authority.sha256,
            tree_sha256: checkpoint.previous_authority.tree_sha256,
          };
          if (!releaseIds.includes(previousAuthority.release_id)) {
            throw frontendReleaseError(
              "FRONTEND_RELEASE_AUTHORITY_INVALID",
              500,
              "Previous frontend rollback release is absent from retained inventory",
            );
          }
          protectedIds.add(previousAuthority.release_id);
        }
      }
      const records: FrontendReleaseRecord[] = [];
      for (const releaseId of releaseIds) {
        const record = await this.storage.releaseRecordMetadata(projectRef, deploymentId, releaseId);
        if (previousAuthority?.release_id === releaseId
          && (record.sha256 !== previousAuthority.sha256
            || record.tree_sha256 !== previousAuthority.tree_sha256)) {
          throw frontendReleaseError(
            "FRONTEND_RELEASE_AUTHORITY_INVALID",
            500,
            "Previous frontend rollback release does not match its journal authority",
          );
        }
        records.push(record);
      }
      const sorted = [...records].sort((left, right) =>
        right.created_at.localeCompare(left.created_at)
        || right.release_id.localeCompare(left.release_id));
      const retainedSet = new Set(protectedIds);
      for (const record of sorted.slice(0, options.keep)) {
        retainedSet.add(record.release_id);
      }
      const retainedIds = releaseIds.filter((releaseId) => retainedSet.has(releaseId));
      const candidateIds = releaseIds.filter((releaseId) => !retainedSet.has(releaseId));
      let reclaimableBytes = 0;
      let freedBytes = 0;
      const prunedIds: string[] = [];
      let blobGc: FrontendBlobGcReceipt | null = null;
      if (options.dryRun) {
        for (const releaseId of candidateIds) {
          reclaimableBytes += await this.storage.releaseStorageBytes(projectRef, deploymentId, releaseId);
        }
      } else {
        // 任何变更前先完整校验所有保留 release，避免删除候选后才发现保留对象损坏。
        for (const releaseId of retainedIds) {
          await this.storage.releaseRecord(projectRef, deploymentId, releaseId);
        }
        for (const releaseId of candidateIds) {
          const bytes = await this.storage.deleteRelease(projectRef, deploymentId, releaseId);
          reclaimableBytes += bytes;
          freedBytes += bytes;
          prunedIds.push(releaseId);
        }
        blobGc = await this.blobs.gcUnreferencedBlobs(
          projectRef,
          deploymentId,
          async () => false,
        );
      }
      return {
        schema: FRONTEND_RELEASE_PRUNE_SCHEMA,
        project_ref: projectRef,
        deployment_id: deploymentId,
        dry_run: options.dryRun,
        keep: options.keep,
        active_release_id: active?.release_id ?? null,
        protected_release_ids: [...protectedIds].sort(),
        retained_release_ids: retainedIds,
        candidate_release_ids: candidateIds,
        pruned_release_ids: prunedIds,
        pruned_count: prunedIds.length,
        blob_gc: blobGc,
        reclaimable_bytes: reclaimableBytes,
        freed_bytes: freedBytes,
      };
    });
  }

  release(
    projectRef: string,
    deploymentId: string,
    releaseId: string,
  ): Promise<FrontendReleaseRecord> {
    return this.storage.releaseRecord(projectRef, deploymentId, releaseId);
  }

  listReleases(
    projectRef: string,
    deploymentId: string,
    page: FrontendReleaseListPage = { limit: FRONTEND_RELEASE_LIST_DEFAULT_LIMIT },
  ): Promise<FrontendReleaseInventory> {
    return this.storage.listReleases(projectRef, deploymentId, page);
  }

  activeReleaseSnapshot(projectRef: string, deploymentId: string): Promise<FrontendReleaseInventory> {
    assertFrontendIdentity(projectRef, deploymentId);
    return this.deploymentLock(projectRef, deploymentId, async () => {
      if (await this.mutations.activeForDeployment(projectRef, deploymentId)) {
        throw frontendReleaseError("FRONTEND_RELEASE_BUSY", 409, "Frontend release activation remains unresolved");
      }
      const snapshot = await this.storage.activeReleaseSnapshot(projectRef, deploymentId);
      if (snapshot.active_release_id !== null) {
        const root = await this.gateway.readFrontendStaticRoot(projectRef, deploymentId);
        const expectedRoot = this.storage.releaseBuildDir(projectRef, deploymentId, snapshot.active_release_id);
        if (root !== expectedRoot) {
          throw frontendReleaseError(
            "FRONTEND_RELEASE_READBACK_MISMATCH", 503, "Frontend active release and Caddy route do not match",
          );
        }
      }
      return snapshot;
    });
  }

  rollbackSnapshot(projectRef: string, deploymentId: string): Promise<FrontendRollbackSnapshot> {
    return this.deploymentLock(projectRef, deploymentId, () =>
      this.activation.rollbackSnapshot(projectRef, deploymentId));
  }

  activeBuildDir(projectRef: string, deploymentId: string): Promise<string | null> {
    return this.storage.activeBuildDir(projectRef, deploymentId);
  }

  async activeReleaseId(projectRef: string, deploymentId: string): Promise<string | null> {
    return (await this.storage.activeRelease(projectRef, deploymentId))?.release_id ?? null;
  }

  hasActiveRelease(projectRef: string, deploymentId: string): Promise<boolean> {
    return this.storage.hasActiveRelease(projectRef, deploymentId);
  }

  async hasUnresolvedActivation(projectRef: string, deploymentId: string): Promise<boolean> {
    const mutation = await this.mutations.activeForDeployment(projectRef, deploymentId);
    return mutation?.operation === "frontend.release.activate";
  }

  async activateRelease(input: ActivateFrontendReleaseInput): Promise<FrontendReleaseActivation> {
    return this.deploymentLock(input.projectRef, input.deploymentId, async () => {
      await this.storage.assertMutationSupported(input.projectRef, input.deploymentId);
      const activated = await this.activation.activate(input);
      rustOpsdService.scheduleBackgroundReconcile();
      return activated;
    });
  }
}

export async function frontendReleasePrincipal(request: Request): Promise<MutationPrincipal> {
  const principal = await getVerifiedRequestPrincipal(request);
  if (!principal) {
    throw new FrontendReleaseError(
      "FRONTEND_RELEASE_PRINCIPAL_INVALID",
      401,
      "Frontend release principal could not be verified",
    );
  }
  return principal;
}

export const frontendReleaseService = new FrontendReleaseService();
