import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, open, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  APPLICATION_RUNTIME_PROBE_PATH,
  ApplicationConfigurationIdSchema,
  ApplicationIdSchema,
  DEFAULT_WORKER_SUPERVISOR_UDS_PATH,
  deriveDeploymentEvidenceStatus,
  parseApplicationReleaseRecord,
  parseApplicationRuntimeIdentity,
  type ApplicationReadinessReport,
  type ApplicationReadinessTarget,
  type ApplicationReleaseInventory,
  type ApplicationReleaseRecord,
  type ApplicationRuntimeIdentity,
  type ComputeResources,
  type DeliveryBuildManifest,
  type DeliveryMigrationArchive,
  type DeliveryObject,
  type DeploymentComponentEvidence,
  type DeploymentEvidence,
  type WorkerExecutionGroup,
} from "@supacloud/delivery";
import {
  FRONTEND_ARCHIVE_FORMAT,
  FRONTEND_ARCHIVE_MAX_BYTES,
  FRONTEND_ARCHIVE_MAX_FILES,
  FRONTEND_ARCHIVE_MAX_SOURCE_BYTES,
  FRONTEND_ARCHIVE_RELEASE_SCHEMA,
  FRONTEND_BLOB_GC_SCHEMA,
  FRONTEND_BLOB_MAX_BYTES,
  FRONTEND_BLOB_PLAN_SCHEMA,
  FRONTEND_RELEASE_PRUNE_MAX_KEEP,
  FRONTEND_RELEASE_PRUNE_SCHEMA,
  type FrontendBlobDescriptor,
  type FrontendManifestFileEntry,
} from "@supacloud/delivery/frontend-archive";
import { getVerifiedRequestPrincipal } from "../middleware/auth";
import { getPrecompiledTypeBoxCheck } from "../utils/compiled-check";
import { stableStringify } from "../utils/stable-json";
import {
  isProjectMutationId,
  type MutationPrincipal,
} from "./project-mutation.service";
import type { OpsdJsonRequester } from "./rust-opsd-runtime";

export {
  FRONTEND_RELEASE_PRUNE_MAX_KEEP,
  FRONTEND_RELEASE_PRUNE_SCHEMA,
  type ApplicationReadinessReport,
  type ApplicationReadinessTarget,
  type ApplicationReleaseRecord,
  type FrontendBlobDescriptor,
  type FrontendManifestFileEntry,
};

export const FRONTEND_BASE_DIR = "/var/supacloud/frontends";
export const FRONTEND_RELEASE_ARCHIVE_MAX_BYTES = FRONTEND_ARCHIVE_MAX_BYTES;
export const FRONTEND_RELEASE_BLOB_MAX_BYTES = FRONTEND_BLOB_MAX_BYTES;
export const FRONTEND_RELEASE_MAX_FILES = FRONTEND_ARCHIVE_MAX_FILES;
export const FRONTEND_RELEASE_MAX_UNCOMPRESSED_BYTES = FRONTEND_ARCHIVE_MAX_SOURCE_BYTES;
export const FRONTEND_RELEASE_LIST_DEFAULT_LIMIT = 50;
export const FRONTEND_RELEASE_LIST_MAX_LIMIT = 100;
export const FRONTEND_RELEASE_SCHEMA = FRONTEND_ARCHIVE_RELEASE_SCHEMA;
export const FRONTEND_ACTIVE_RELEASE_SCHEMA = "supacloud.frontend-active-release.v1" as const;
export const FRONTEND_ACTIVATION_CHECKPOINT_SCHEMA = "supacloud.frontend-release-activation.v1" as const;
export const FRONTEND_RELEASE_POINTER_SCHEMA = "supacloud.frontend-release-pointer.v1" as const;
export const FRONTEND_RELEASE_POINTER_PATH = "/.well-known/supacloud-frontend-release" as const;
export const FRONTEND_GATEWAY_DURABILITY_UNKNOWN_CODE = "GATEWAY_DURABILITY_UNKNOWN" as const;
export const PROJECT_REF_PATTERN = /^[A-Za-z0-9_-]{1,20}$/;
export const DEPLOYMENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
export const RELEASE_ID_PATTERN = /^[0-9a-f]{64}$/;
export const MUTATION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CANONICAL_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const RUNTIME_ROOT = "/var/supacloud/application-runtime";

export type ExpectedActiveReleaseId = "absent" | string;
export type ExpectedFrontendActivationId = "absent" | string;
export type ActivationPhase = "prepared" | "authority_applied" | "route_applied";

export interface FrontendReleaseRecord {
  schema: typeof FRONTEND_RELEASE_SCHEMA;
  project_ref: string;
  deployment_id: string;
  release_id: string;
  sha256: string;
  tree_sha256: string;
  size_bytes: number;
  file_count: number;
  created_at: string;
  kind: "prebuilt_static";
  archive_format: typeof FRONTEND_ARCHIVE_FORMAT;
}

export interface FrontendActiveReleaseRecord {
  schema: typeof FRONTEND_ACTIVE_RELEASE_SCHEMA;
  project_ref: string;
  deployment_id: string;
  release_id: string;
  sha256: string;
  tree_sha256: string;
  activation_id: string;
  activated_at: string;
  mutation_id: string;
}

export interface FrontendActivationCheckpoint {
  schema: typeof FRONTEND_ACTIVATION_CHECKPOINT_SCHEMA;
  phase: ActivationPhase;
  deployment_id: string;
  release_id: string;
  expected_active_release_id: ExpectedActiveReleaseId;
  activation_id: string;
  expected_activation_id: ExpectedFrontendActivationId;
  activated_at: string;
  previous_authority: FrontendActiveReleaseRecord | null;
  previous_route: "absent" | "legacy" | "release";
}

export interface FrontendReleaseInventory {
  project_ref: string;
  deployment_id: string;
  active_release_id: string | null;
  active_activation_id: string | null;
  releases: FrontendReleaseRecord[];
  next_cursor: string | null;
}

export interface FrontendRollbackSnapshot {
  schema: "supacloud.frontend-rollback-snapshot.v1";
  project_ref: string;
  deployment_id: string;
  active_release_id: string | null;
  active_activation_id: string | null;
  previous_release: FrontendReleaseRecord | null;
  previous_activation_id: string | null;
}

export interface FrontendReleaseListPage {
  cursor?: string;
  limit: number;
}

export interface VerifiedStagedFrontendArchive {
  readonly size_bytes: number;
  readonly sha256: string;
  readonly staged_path?: string;
}

export interface FrontendReleaseUploadSession {
  write(chunk: Uint8Array): Promise<void>;
  finish(expectedSha256: string): Promise<VerifiedStagedFrontendArchive>;
  abort(): Promise<void>;
}

export interface FrontendBlobReleasePlan {
  schema: typeof FRONTEND_BLOB_PLAN_SCHEMA;
  project_ref: string;
  deployment_id: string;
  tree_sha256: string;
  file_count: number;
  total_bytes: number;
  missing_blobs: FrontendBlobDescriptor[];
  existing_release_id: string | null;
}

export interface VerifiedStagedFrontendBlob {
  readonly size_bytes: number;
  readonly sha256: string;
  readonly staged_path?: string;
}

export interface FrontendBlobUploadSession {
  write(chunk: Uint8Array): Promise<void>;
  finish(expectedSha256: string): Promise<VerifiedStagedFrontendBlob>;
  abort(): Promise<void>;
}

export interface FrontendBlobCommitReceipt {
  project_ref: string;
  deployment_id: string;
  blob: {
    sha256: string;
    size_bytes: number;
  };
  created: boolean;
}

export interface FrontendBlobGcReceipt {
  schema: typeof FRONTEND_BLOB_GC_SCHEMA;
  project_ref: string;
  deployment_id: string;
  retained_blobs: number;
  deleted_blobs: number;
  freed_bytes: number;
}

export interface FrontendReleasePruneReceipt {
  schema: typeof FRONTEND_RELEASE_PRUNE_SCHEMA;
  project_ref: string;
  deployment_id: string;
  dry_run: boolean;
  keep: number;
  active_release_id: string | null;
  protected_release_ids: string[];
  retained_release_ids: string[];
  candidate_release_ids: string[];
  pruned_release_ids: string[];
  pruned_count: number;
  blob_gc: FrontendBlobGcReceipt | null;
  reclaimable_bytes: number;
  freed_bytes: number;
}

export interface ActivateFrontendReleaseInput {
  projectRef: string;
  deploymentId: string;
  releaseId: string;
  expectedActiveReleaseId: ExpectedActiveReleaseId;
  expectedActivationId: ExpectedFrontendActivationId;
  mutationId: string;
  principal: MutationPrincipal;
}

export interface FrontendReleaseActivation {
  project_ref: string;
  deployment_id: string;
  active_release_id: string;
  activation_id: string;
  release: FrontendReleaseRecord;
  mutation: {
    mutation_id: string;
    status: "succeeded";
    replayed: boolean;
  };
}

export interface FrontendReleaseGateway {
  configureFrontendRoute(route: {
    projectRef: string;
    deploymentId: string;
    hosts: string[];
    root: string;
    mode: "static";
    releaseId?: string;
    httpsRedirect?: boolean;
  }): Promise<void>;
  removeFrontendRoute(projectRef: string, deploymentId: string): Promise<void>;
  readFrontendStaticRoot(projectRef: string, deploymentId: string): Promise<string | null>;
}

export class FrontendReleaseError extends Error {
  constructor(
    readonly code: string,
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = "FrontendReleaseError";
  }
}

export function assertFrontendIdentity(projectRef: string, deploymentId: string): void {
  if (!PROJECT_REF_PATTERN.test(projectRef) || !DEPLOYMENT_ID_PATTERN.test(deploymentId)) {
    throw new FrontendReleaseError(
      "FRONTEND_RELEASE_IDENTITY_INVALID",
      400,
      "Invalid frontend project or deployment identity",
    );
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isCanonicalTimestamp(candidate: unknown): candidate is string {
  if (typeof candidate !== "string" || !CANONICAL_TIMESTAMP_PATTERN.test(candidate)) return false;
  const ms = Date.parse(candidate);
  return Number.isFinite(ms) && new Date(ms).toISOString() === candidate;
}

export function parseReleaseRecord(candidate: unknown): FrontendReleaseRecord {
  if (!isPlainObject(candidate) || Object.keys(candidate).length !== 11) {
    throw new FrontendReleaseError("FRONTEND_RELEASE_STORAGE_INVALID", 500, "Invalid frontend release record");
  }
  if (
    candidate["schema"] !== FRONTEND_RELEASE_SCHEMA
    || typeof candidate["project_ref"] !== "string"
    || !PROJECT_REF_PATTERN.test(candidate["project_ref"])
    || typeof candidate["deployment_id"] !== "string"
    || !DEPLOYMENT_ID_PATTERN.test(candidate["deployment_id"])
    || typeof candidate["release_id"] !== "string"
    || !RELEASE_ID_PATTERN.test(candidate["release_id"])
    || candidate["sha256"] !== candidate["release_id"]
    || typeof candidate["tree_sha256"] !== "string"
    || !RELEASE_ID_PATTERN.test(candidate["tree_sha256"])
    || typeof candidate["size_bytes"] !== "number"
    || !Number.isSafeInteger(candidate["size_bytes"])
    || candidate["size_bytes"] < 1
    || candidate["size_bytes"] > FRONTEND_RELEASE_ARCHIVE_MAX_BYTES
    || typeof candidate["file_count"] !== "number"
    || !Number.isSafeInteger(candidate["file_count"])
    || candidate["file_count"] < 1
    || candidate["file_count"] > FRONTEND_RELEASE_MAX_FILES
    || !isCanonicalTimestamp(candidate["created_at"])
    || candidate["kind"] !== "prebuilt_static"
    || candidate["archive_format"] !== FRONTEND_ARCHIVE_FORMAT
  ) {
    throw new FrontendReleaseError("FRONTEND_RELEASE_STORAGE_INVALID", 500, "Invalid frontend release metadata");
  }
  return candidate as unknown as FrontendReleaseRecord;
}

export function parseActiveRelease(candidate: unknown): FrontendActiveReleaseRecord {
  if (!isPlainObject(candidate) || Object.keys(candidate).length !== 9) {
    throw new FrontendReleaseError("FRONTEND_RELEASE_AUTHORITY_INVALID", 500, "Invalid active frontend release");
  }
  if (
    candidate["schema"] !== FRONTEND_ACTIVE_RELEASE_SCHEMA
    || typeof candidate["project_ref"] !== "string"
    || !PROJECT_REF_PATTERN.test(candidate["project_ref"])
    || typeof candidate["deployment_id"] !== "string"
    || !DEPLOYMENT_ID_PATTERN.test(candidate["deployment_id"])
    || typeof candidate["release_id"] !== "string"
    || !RELEASE_ID_PATTERN.test(candidate["release_id"])
    || candidate["sha256"] !== candidate["release_id"]
    || typeof candidate["tree_sha256"] !== "string"
    || !RELEASE_ID_PATTERN.test(candidate["tree_sha256"])
    || typeof candidate["activation_id"] !== "string"
    || !MUTATION_ID_PATTERN.test(candidate["activation_id"])
    || !isCanonicalTimestamp(candidate["activated_at"])
    || candidate["mutation_id"] !== candidate["activation_id"]
  ) {
    throw new FrontendReleaseError("FRONTEND_RELEASE_AUTHORITY_INVALID", 500, "Invalid active frontend release");
  }
  return candidate as unknown as FrontendActiveReleaseRecord;
}

export function parseActivationCheckpoint(candidate: unknown): FrontendActivationCheckpoint | null {
  if (!isPlainObject(candidate)) return null;
  if (Object.keys(candidate).length === 0) return null;
  if (
    Object.keys(candidate).length !== 10
    || candidate["schema"] !== FRONTEND_ACTIVATION_CHECKPOINT_SCHEMA
    || !["prepared", "authority_applied", "route_applied"].includes(String(candidate["phase"]))
    || typeof candidate["deployment_id"] !== "string"
    || !DEPLOYMENT_ID_PATTERN.test(candidate["deployment_id"])
    || typeof candidate["release_id"] !== "string"
    || !RELEASE_ID_PATTERN.test(candidate["release_id"])
    || typeof candidate["activation_id"] !== "string"
    || !MUTATION_ID_PATTERN.test(candidate["activation_id"])
    || !isCanonicalTimestamp(candidate["activated_at"])
    || !["absent", "legacy", "release"].includes(String(candidate["previous_route"]))
  ) {
    throw new FrontendReleaseError("FRONTEND_RELEASE_OUTCOME_UNKNOWN", 503, "Invalid activation checkpoint");
  }
  const expRel = candidate["expected_active_release_id"];
  const expAct = candidate["expected_activation_id"];
  const validExpRel = expRel === "absent" || (typeof expRel === "string" && RELEASE_ID_PATTERN.test(expRel));
  const validExpAct = expAct === "absent" || (typeof expAct === "string" && MUTATION_ID_PATTERN.test(expAct));
  if (!validExpRel || !validExpAct || (expRel === "absent") !== (expAct === "absent")) {
    throw new FrontendReleaseError("FRONTEND_RELEASE_OUTCOME_UNKNOWN", 503, "Invalid activation checkpoint CAS");
  }
  const prev = candidate["previous_authority"];
  if (prev !== null) {
    const parsedPrev = parseActiveRelease(prev);
    if (parsedPrev.deployment_id !== candidate["deployment_id"]) {
      throw new FrontendReleaseError("FRONTEND_RELEASE_OUTCOME_UNKNOWN", 503, "Invalid checkpoint previous authority");
    }
  }
  return candidate as unknown as FrontendActivationCheckpoint;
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

function resolveOpsdBinaryPath(): string | null {
  const envBin = process.env["SUPACLOUD_OPSD_BIN"]?.trim();
  if (envBin && existsSync(envBin)) return envBin;
  const workspaceDebug = resolve(import.meta.dir, "../../../../crates/target/debug/supacloud-opsd");
  if (existsSync(workspaceDebug)) return workspaceDebug;
  const workspaceRelease = resolve(import.meta.dir, "../../../../crates/target/release/supacloud-opsd");
  if (existsSync(workspaceRelease)) return workspaceRelease;
  const systemBin = "/usr/local/bin/supacloud-opsd";
  if (existsSync(systemBin)) return systemBin;
  return null;
}

interface ReleaseRpcEnvelope {
  status: number;
  ok: boolean;
  body: Record<string, unknown>;
}

function runOpsdCliRpc(action: string, payload: Record<string, unknown>): ReleaseRpcEnvelope {
  const bin = resolveOpsdBinaryPath();
  if (!bin) {
    return {
      status: 503,
      ok: false,
      body: { ok: false, code: "OPSD_UNAVAILABLE", message: "supacloud-opsd binary not found" },
    };
  }
  const scratchDir = mkdtempSync(join(tmpdir(), "opsd-host-rpc-"));
  try {
    const payloadFile = join(scratchDir, "payload.json");
    writeFileSync(payloadFile, JSON.stringify(payload), "utf8");
    const proc = Bun.spawnSync({
      cmd: [bin, "host-rpc", action, payloadFile],
      stdout: "pipe",
      stderr: "pipe",
      env: process.env,
    });
    const stdoutText = new TextDecoder().decode(proc.stdout).trim();
    if (proc.exitCode !== 0 || !stdoutText) {
      const errText = new TextDecoder().decode(proc.stderr).trim() || `opsd host-rpc exited ${proc.exitCode}`;
      return {
        status: 500,
        ok: false,
        body: { ok: false, code: "OPSD_CLI_RPC_FAILED", message: errText },
      };
    }
    const parsed = JSON.parse(stdoutText) as { status?: number; body?: Record<string, unknown> };
    const st = typeof parsed.status === "number" ? parsed.status : 500;
    const body = isPlainObject(parsed.body) ? parsed.body : {};
    return { status: st, ok: st >= 200 && st < 300 && body["ok"] === true, body };
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

async function callOpsdReleaseRpc(
  action: string,
  payload: Record<string, unknown>,
  requester?: OpsdJsonRequester,
  strictHttp = false,
): Promise<ReleaseRpcEnvelope> {
  if (requester) {
    try {
      const res = await requester(`/v1/ops/release-rpc/${action}`, "POST", payload);
      const validOpsdEnvelope =
        "result" in res.body || "error_code" in res.body || "code" in res.body;
      if (strictHttp || validOpsdEnvelope) {
        return {
          status: res.status,
          ok: res.ok && res.body["ok"] !== false,
          body: res.body,
        };
      }
    } catch (err) {
      if (strictHttp) throw err;
    }
  }
  const explicitUrl = process.env["SUPACLOUD_OPSD_URL"]?.trim();
  if (explicitUrl) {
    const base = explicitUrl.replace(/\/+$/, "");
    const token = process.env["OPSD_CONTROL_TOKEN"]?.trim();
    const resp = await fetch(`${base}/v1/ops/release-rpc/${action}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(payload),
    });
    const body = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: resp.status, ok: resp.ok && body["ok"] !== false, body };
  }
  return runOpsdCliRpc(action, payload);
}

async function createTempStagedUploadSession(
  expectedLength: number,
  maxBytes: number,
  tooLargeCode: string,
  mismatchCode: string,
  shaInvalidCode: string,
): Promise<{
  write(chunk: Uint8Array): Promise<void>;
  finish(expectedSha256: string): Promise<{ readonly size_bytes: number; readonly sha256: string; readonly staged_path: string }>;
  abort(): Promise<void>;
}> {
  if (!Number.isSafeInteger(expectedLength) || expectedLength < 0 || expectedLength > maxBytes) {
    throw new FrontendReleaseError(tooLargeCode, 413, `Upload exceeds ${maxBytes} bytes`);
  }
  const dir = join(tmpdir(), `supacloud-fe-stage-${randomUUID()}`);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const stagedPath = join(dir, "payload.bin");
  const handle = await open(stagedPath, "wx", 0o600);
  const hash = createHash("sha256");
  let written = 0;
  let closed = false;
  let finished = false;

  return Object.freeze({
    async write(chunk: Uint8Array): Promise<void> {
      if (closed || finished) {
        throw new FrontendReleaseError("FRONTEND_RELEASE_UPLOAD_CLOSED", 400, "Upload session is closed");
      }
      if (written + chunk.byteLength > expectedLength) {
        throw new FrontendReleaseError(
          "FRONTEND_RELEASE_CONTENT_LENGTH_MISMATCH",
          400,
          "Frontend upload length exceeded Content-Length",
        );
      }
      let offset = 0;
      while (offset < chunk.byteLength) {
        const res = await handle.write(chunk, offset, chunk.byteLength - offset, written + offset);
        if (res.bytesWritten === 0) throw new Error("Staging write made no progress");
        offset += res.bytesWritten;
      }
      hash.update(chunk);
      written += chunk.byteLength;
    },
    async finish(expectedSha256: string) {
      if (closed || finished) {
        throw new FrontendReleaseError("FRONTEND_RELEASE_UPLOAD_CLOSED", 400, "Upload session is closed");
      }
      finished = true;
      await handle.sync();
      await handle.close();
      closed = true;
      if (written !== expectedLength) {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        throw new FrontendReleaseError(
          "FRONTEND_RELEASE_CONTENT_LENGTH_MISMATCH",
          400,
          "Frontend upload length did not match Content-Length",
        );
      }
      const actualSha = hash.digest("hex");
      if (expectedSha256) {
        if (!RELEASE_ID_PATTERN.test(expectedSha256)) {
          await rm(dir, { recursive: true, force: true }).catch(() => undefined);
          throw new FrontendReleaseError(shaInvalidCode, 400, "Invalid X-Supacloud-Content-Sha256 digest");
        }
        if (expectedSha256 !== actualSha) {
          await rm(dir, { recursive: true, force: true }).catch(() => undefined);
          throw new FrontendReleaseError(mismatchCode, 400, "Uploaded digest does not match expected SHA-256");
        }
      }
      return Object.freeze({
        size_bytes: written,
        sha256: actualSha,
        staged_path: stagedPath,
      });
    },
    async abort(): Promise<void> {
      if (!closed) {
        closed = true;
        await handle.close().catch(() => undefined);
      }
      if (!finished) {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
    },
  });
}

export class OpsdFrontendReleaseClient {
  private readonly baseDir: string | undefined;
  private readonly requester: OpsdJsonRequester | undefined;
  private readonly strictHttp: boolean;
  private readonly onActivated: (() => void) | undefined;

  constructor(options: {
    baseDir?: string;
    requester?: OpsdJsonRequester;
    strictHttp?: boolean;
    onActivated?: () => void;
  } = {}) {
    this.baseDir = options.baseDir;
    this.requester = options.requester;
    this.strictHttp = options.strictHttp ?? false;
    this.onActivated = options.onActivated;
  }

  private async rpc<T>(action: string, payload: Record<string, unknown>): Promise<T> {
    const fullPayload = this.baseDir ? { baseDir: this.baseDir, ...payload } : payload;
    const env = await callOpsdReleaseRpc(action, fullPayload, this.requester, this.strictHttp);
    if (!env.ok) {
      const code = typeof env.body["code"] === "string"
        ? env.body["code"]
        : typeof env.body["error_code"] === "string"
          ? env.body["error_code"]
          : "FRONTEND_RELEASE_STORAGE_INVALID";
      const message = typeof env.body["message"] === "string"
        ? env.body["message"]
        : typeof env.body["error"] === "string"
          ? env.body["error"]
          : code;
      throw new FrontendReleaseError(code, env.status || 500, message);
    }
    return env.body["result"] as T;
  }

  async assertMutationSupported(projectRef: string, deploymentId: string): Promise<void> {
    assertFrontendIdentity(projectRef, deploymentId);
    await this.rpc("frontend.assert_supported", { projectRef, deploymentId });
  }

  async prepareReleaseUpload(
    projectRef: string,
    deploymentId: string,
    expectedLength: number,
  ): Promise<FrontendReleaseUploadSession> {
    if (!Number.isSafeInteger(expectedLength) || expectedLength < 1 || expectedLength > FRONTEND_RELEASE_ARCHIVE_MAX_BYTES) {
      throw new FrontendReleaseError(
        "FRONTEND_RELEASE_ARCHIVE_TOO_LARGE",
        413,
        `Frontend release archive exceeds ${FRONTEND_RELEASE_ARCHIVE_MAX_BYTES} bytes`,
      );
    }
    await this.assertMutationSupported(projectRef, deploymentId);
    return createTempStagedUploadSession(
      expectedLength,
      FRONTEND_RELEASE_ARCHIVE_MAX_BYTES,
      "FRONTEND_RELEASE_ARCHIVE_TOO_LARGE",
      "FRONTEND_RELEASE_SHA_MISMATCH",
      "FRONTEND_RELEASE_SHA_INVALID",
    );
  }

  async createRelease(
    projectRef: string,
    deploymentId: string,
    archive: VerifiedStagedFrontendArchive,
  ): Promise<FrontendReleaseRecord> {
    try {
      return await this.rpc<FrontendReleaseRecord>("frontend.create_release", {
        projectRef,
        deploymentId,
        expectedSha256: archive.sha256,
        ...(archive.staged_path ? { archivePath: archive.staged_path } : {}),
      });
    } finally {
      if (archive.staged_path) {
        await unlink(archive.staged_path).catch(() => undefined);
      }
    }
  }

  planBlobRelease(
    projectRef: string,
    deploymentId: string,
    entries: readonly FrontendManifestFileEntry[],
  ): Promise<FrontendBlobReleasePlan> {
    assertFrontendIdentity(projectRef, deploymentId);
    return this.rpc<FrontendBlobReleasePlan>("frontend.plan_blobs", {
      projectRef,
      deploymentId,
      entries,
    });
  }

  async prepareBlobUpload(
    projectRef: string,
    deploymentId: string,
    blobSha256: string,
    expectedLength: number,
  ): Promise<FrontendBlobUploadSession> {
    assertFrontendIdentity(projectRef, deploymentId);
    if (!RELEASE_ID_PATTERN.test(blobSha256)) {
      throw new FrontendReleaseError("FRONTEND_RELEASE_BLOB_INVALID", 400, "Invalid blob SHA-256");
    }
    await this.assertMutationSupported(projectRef, deploymentId);
    return createTempStagedUploadSession(
      expectedLength,
      FRONTEND_RELEASE_BLOB_MAX_BYTES,
      "FRONTEND_RELEASE_BLOB_TOO_LARGE",
      "FRONTEND_RELEASE_SHA_MISMATCH",
      "FRONTEND_RELEASE_SHA_INVALID",
    );
  }

  async commitBlobUpload(
    projectRef: string,
    deploymentId: string,
    blob: VerifiedStagedFrontendBlob,
  ): Promise<FrontendBlobCommitReceipt> {
    try {
      return await this.rpc<FrontendBlobCommitReceipt>("frontend.commit_blob", {
        projectRef,
        deploymentId,
        blobSha256: blob.sha256,
        expectedSha256: blob.sha256,
        ...(blob.staged_path ? { blobPath: blob.staged_path } : {}),
      });
    } finally {
      if (blob.staged_path) {
        await unlink(blob.staged_path).catch(() => undefined);
      }
    }
  }

  assembleReleaseFromBlobs(
    projectRef: string,
    deploymentId: string,
    entries: readonly FrontendManifestFileEntry[],
  ): Promise<FrontendReleaseRecord> {
    assertFrontendIdentity(projectRef, deploymentId);
    return this.rpc<FrontendReleaseRecord>("frontend.assemble_blobs", {
      projectRef,
      deploymentId,
      entries,
    });
  }

  gcUnreferencedBlobs(projectRef: string, deploymentId: string): Promise<FrontendBlobGcReceipt> {
    assertFrontendIdentity(projectRef, deploymentId);
    return this.rpc<FrontendBlobGcReceipt>("frontend.gc_blobs", { projectRef, deploymentId });
  }

  pruneReleases(
    projectRef: string,
    deploymentId: string,
    options: { keep: number; dryRun: boolean },
  ): Promise<FrontendReleasePruneReceipt> {
    assertFrontendIdentity(projectRef, deploymentId);
    return this.rpc<FrontendReleasePruneReceipt>("frontend.prune_releases", {
      projectRef,
      deploymentId,
      keep: options.keep,
      dryRun: options.dryRun,
    });
  }

  release(projectRef: string, deploymentId: string, releaseId: string): Promise<FrontendReleaseRecord> {
    assertFrontendIdentity(projectRef, deploymentId);
    return this.rpc<FrontendReleaseRecord>("frontend.get_release", {
      projectRef,
      deploymentId,
      releaseId,
    });
  }

  listReleases(
    projectRef: string,
    deploymentId: string,
    page: FrontendReleaseListPage = { limit: FRONTEND_RELEASE_LIST_DEFAULT_LIMIT },
  ): Promise<FrontendReleaseInventory> {
    assertFrontendIdentity(projectRef, deploymentId);
    return this.rpc<FrontendReleaseInventory>("frontend.list_releases", {
      projectRef,
      deploymentId,
      ...(page.cursor !== undefined ? { cursor: page.cursor } : {}),
      limit: page.limit,
    });
  }

  activeReleaseSnapshot(projectRef: string, deploymentId: string): Promise<FrontendReleaseInventory> {
    assertFrontendIdentity(projectRef, deploymentId);
    return this.rpc<FrontendReleaseInventory>("frontend.active_snapshot", { projectRef, deploymentId });
  }

  rollbackSnapshot(projectRef: string, deploymentId: string): Promise<FrontendRollbackSnapshot> {
    assertFrontendIdentity(projectRef, deploymentId);
    return this.rpc<FrontendRollbackSnapshot>("frontend.rollback_snapshot", { projectRef, deploymentId });
  }

  async activeBuildDir(projectRef: string, deploymentId: string): Promise<string | null> {
    const st = await this.rpc<{ activeBuildDir: string | null }>("frontend.status", {
      projectRef,
      deploymentId,
    });
    return st.activeBuildDir ?? null;
  }

  async activeReleaseId(projectRef: string, deploymentId: string): Promise<string | null> {
    const st = await this.rpc<{ activeReleaseId: string | null }>("frontend.status", {
      projectRef,
      deploymentId,
    });
    return st.activeReleaseId ?? null;
  }

  async hasActiveRelease(projectRef: string, deploymentId: string): Promise<boolean> {
    const st = await this.rpc<{ hasActiveRelease: boolean }>("frontend.status", {
      projectRef,
      deploymentId,
    });
    return Boolean(st.hasActiveRelease);
  }

  async hasUnresolvedActivation(projectRef: string, deploymentId: string): Promise<boolean> {
    const st = await this.rpc<{ hasUnresolvedActivation: boolean }>("frontend.status", {
      projectRef,
      deploymentId,
    });
    return Boolean(st.hasUnresolvedActivation);
  }

  async activateRelease(input: ActivateFrontendReleaseInput): Promise<FrontendReleaseActivation> {
    const res = await this.rpc<FrontendReleaseActivation>("frontend.activate_release", {
      input: {
        project_ref: input.projectRef,
        deployment_id: input.deploymentId,
        release_id: input.releaseId,
        expected_active_release_id: input.expectedActiveReleaseId,
        expected_activation_id: input.expectedActivationId,
        mutation_id: input.mutationId,
        principal: input.principal,
      },
    });
    this.onActivated?.();
    return res;
  }

  async recoverAvailableBatch(leaseOwner: string, limit = 16): Promise<number> {
    const res = await this.rpc<{ recovered: number }>("frontend.recover_batch", {
      leaseOwner,
      limit,
    });
    return res.recovered ?? 0;
  }
}

export { OpsdFrontendReleaseClient as FrontendReleaseService };

// === Application Release, Runtime, Readiness, Active State & Evidence RPC Clients ===

export interface ImportApplicationRelease {
  projectRef: string;
  applicationId: string;
  manifestPath: string;
  expectedObjects: Readonly<Record<string, string>>;
}

export class ApplicationReleaseError extends Error {
  constructor(readonly code: string, readonly statusCode: number) {
    super(code);
    this.name = "ApplicationReleaseError";
  }
}

export type ApplicationTargetEnvironment = Readonly<Record<string, Readonly<Record<string, string>>>>;

export interface ApplicationRuntimeInput {
  release: ApplicationReleaseRecord;
  activationId: string;
  environmentId: string;
  bunVersion?: string;
  ports: Readonly<Record<string, number>>;
}

export interface ApplicationRuntimeTarget {
  name: string;
  sourceTarget?: string;
  execution?: WorkerExecutionGroup;
  resources?: ComputeResources;
  kind: "http" | "worker";
  objectId: string;
  unit: string;
  directory: string;
  environmentFile: string;
  entrypoint: string;
  port: number | null;
  unitContent: string;
}

export interface ApplicationRuntimePlan {
  projectRef: string;
  applicationId: string;
  releaseId: string;
  manifestSha256: string;
  activationId: string;
  environmentId: string;
  bunVersion: string;
  directory: string;
  targets: ApplicationRuntimeTarget[];
}

export function applicationRuntimePlan(input: ApplicationRuntimeInput): ApplicationRuntimePlan {
  const release = parseApplicationReleaseRecord(input.release);
  const bunVersion = input.bunVersion ?? "1.5.0";
  if (
    !/^[a-z0-9-]{1,20}$/.test(release.project_ref)
    || !MUTATION_ID_PATTERN.test(input.activationId)
    || !getPrecompiledTypeBoxCheck(ApplicationIdSchema)(input.environmentId)
    || !/^\d+\.\d+\.\d+$/.test(bunVersion)
  ) {
    throw new Error("Invalid application runtime identity");
  }
  const httpTargets = release.targets.filter((target) => target.kind === "http");
  if (
    Object.keys(input.ports).sort().join("\0") !== httpTargets.map((target) => target.name).sort().join("\0")
    || new Set(Object.values(input.ports)).size !== httpTargets.length
    || Object.values(input.ports).some((port) => !Number.isInteger(port) || port < 1024 || port > 65535)
  ) {
    throw new Error("Invalid application runtime ports");
  }
  const directory = join(RUNTIME_ROOT, release.project_ref, input.activationId);
  const targets: ApplicationRuntimeTarget[] = release.targets.flatMap((target) => {
    const replicaCount = target.execution?.replicas ?? 1;
    const shardCount = target.execution?.shardCount ?? 1;
    return Array.from({ length: replicaCount * shardCount }, (_, ordinal) => {
      const replica = Math.floor(ordinal / shardCount);
      const shard = ordinal % shardCount;
      const execution = target.execution;
      const resources = execution?.resources ?? target.compute;
      const name = execution
        ? shardCount === 1
          ? `${target.name}-r${replica + 1}`
          : `${target.name}-r${replica + 1}-s${shard.toString(36).padStart(2, "0")}`
        : target.name;
      const unit = `supacloud-application-${release.project_ref}-${input.activationId}-${name}.service`;
      const objectDirectory = join(directory, "objects", target.object_id);
      const environmentFile = join(directory, `${name}.env`);
      const entrypoint = join(objectDirectory, target.entrypoint);
      const port = target.kind === "http" ? input.ports[target.name]! : null;
      const unitContent = `[Unit]
Description=SupaCloud Application ${release.application_id}: ${target.name}
After=network.target
StartLimitIntervalSec=60
StartLimitBurst=5

[Service]
Type=exec
User=supacloud-${release.project_ref}
Group=supacloud-${release.project_ref}
WorkingDirectory=${objectDirectory}
NoNewPrivileges=true
ProtectHome=true
ProtectSystem=full
EnvironmentFile=${environmentFile}
Environment="NODE_ENV=production"
Environment="HOST=127.0.0.1"
${port === null ? "" : `Environment="PORT=${port}"\n`}Environment="SUPACLOUD_PROJECT_REF=${release.project_ref}"
Environment="SUPACLOUD_APPLICATION_ID=${release.application_id}"
Environment="SUPACLOUD_RELEASE_ID=${release.release_id}"
Environment="SUPACLOUD_ACTIVATION_ID=${input.activationId}"
Environment="SUPACLOUD_ENVIRONMENT_ID=${input.environmentId}"
Environment="SUPACLOUD_TARGET=${name}"
Environment="SUPACLOUD_OBJECT_ID=${target.object_id}"
Environment="SHUTDOWN_TIMEOUT_MS=${execution ? execution.lifecycle.shutdownGraceSeconds * 1000 : 10000}"
${target.kind === "worker" ? `Environment="WORKER_SUPERVISOR_UDS_PATH=${DEFAULT_WORKER_SUPERVISOR_UDS_PATH}"\n` : ""}${execution ? `Environment="SUPACLOUD_WORKER_EXECUTION=${Buffer.from(JSON.stringify(execution)).toString("base64")}"
Environment="SUPACLOUD_WORKER_REPLICA=${replica + 1}"
Environment="SUPACLOUD_WORKER_SHARD=${shard}"
` : ""}${resources ? `CPUAccounting=true
MemoryAccounting=true
CPUQuota=${Math.round(resources.cpuLimit * 100)}%
MemoryMax=${resources.memoryLimitMiB * 1024 * 1024}
MemorySwapMax=0
KillMode=control-group
` : ""}ExecStart=/opt/supacloud/bun/${bunVersion}/bun --no-env-file ${entrypoint}
Restart=on-failure
RestartSec=3
TimeoutStopSec=${execution ? execution.lifecycle.shutdownGraceSeconds + 5 : 15}
LimitNOFILE=65536
SyslogIdentifier=${unit.slice(0, -8)}

[Install]
WantedBy=multi-user.target
`;
      return {
        name,
        kind: target.kind,
        objectId: target.object_id,
        ...(execution ? { sourceTarget: target.name, execution } : {}),
        ...(resources ? { resources } : {}),
        unit,
        directory: objectDirectory,
        environmentFile,
        entrypoint,
        port,
        unitContent,
      };
    });
  });
  if (targets.length > 256 || new Set(targets.map((t) => t.name)).size !== targets.length) {
    throw new Error("APPLICATION_RUNTIME_TARGET_CONFLICT");
  }
  return {
    projectRef: release.project_ref,
    applicationId: release.application_id,
    releaseId: release.release_id,
    manifestSha256: release.manifest_sha256,
    activationId: input.activationId,
    environmentId: input.environmentId,
    bunVersion,
    directory,
    targets,
  };
}

export class ApplicationReleaseStorage {
  constructor(
    readonly baseDir = "/var/supacloud/applications",
    private readonly requester?: OpsdJsonRequester,
  ) {}

  private async rpc<T>(action: string, payload: Record<string, unknown>): Promise<T> {
    const env = await callOpsdReleaseRpc(
      action,
      { baseDir: this.baseDir, ...payload },
      this.requester,
    );
    if (!env.ok) {
      const code = typeof env.body["code"] === "string"
        ? env.body["code"]
        : "APPLICATION_RELEASE_INVALID";
      if (code.startsWith("APPLICATION_RELEASE_")) {
        throw new ApplicationReleaseError(code, env.status || 400);
      }
      throw new Error(code);
    }
    return env.body["result"] as T;
  }

  importRelease(input: ImportApplicationRelease): Promise<ApplicationReleaseRecord> {
    return this.rpc<ApplicationReleaseRecord>("application.import_release", {
      projectRef: input.projectRef,
      applicationId: input.applicationId,
      manifestPath: resolve(input.manifestPath),
      expectedObjects: input.expectedObjects,
    });
  }

  listReleases(
    projectRef: string,
    applicationId: string,
    page: { cursor?: string; limit?: number } = {},
  ): Promise<ApplicationReleaseInventory> {
    return this.rpc<ApplicationReleaseInventory>("application.list_releases", {
      projectRef,
      applicationId,
      ...(page.cursor !== undefined ? { cursor: page.cursor } : {}),
      limit: page.limit ?? 50,
    });
  }

  readRelease(projectRef: string, applicationId: string, id: string): Promise<ApplicationReleaseRecord> {
    return this.rpc<ApplicationReleaseRecord>("application.read_release", {
      projectRef,
      applicationId,
      releaseId: id,
    });
  }

  async materializeRelease(
    sourceProjectRef: string,
    applicationId: string,
    sourceReleaseId: string,
    targetProjectRef: string,
    expectedManifestSha256?: string,
  ): Promise<ApplicationReleaseRecord> {
    if (this.readArchive !== ApplicationReleaseStorage.prototype.readArchive) {
      const source = await this.readArchive(sourceProjectRef, applicationId, sourceReleaseId);
      if (expectedManifestSha256 !== undefined && source.record.manifest_sha256 !== expectedManifestSha256) {
        throw new ApplicationReleaseError("APPLICATION_RELEASE_TRANSFER_DIGEST_MISMATCH", 409);
      }
      const tempDir = mkdtempSync(join(tmpdir(), "opsd-mat-"));
      try {
        const manifestPath = join(tempDir, "delivery.manifest.json");
        writeFileSync(manifestPath, stableStringify(source.archive.manifest), "utf8");
        const expectedObjects: Record<string, string> = {};
        for (const { object, files } of source.archive.objects) {
          expectedObjects[object.name] = object.objectId;
          for (const [relPath, buf] of files) {
            const dest = join(tempDir, "objects", object.objectId, relPath);
            await mkdir(resolve(dest, ".."), { recursive: true, mode: 0o700 });
            writeFileSync(dest, buf);
          }
        }
        return await this.importRelease({
          projectRef: targetProjectRef,
          applicationId,
          manifestPath,
          expectedObjects,
        });
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    }
    return this.rpc<ApplicationReleaseRecord>("application.materialize_release", {
      sourceProjectRef,
      applicationId,
      sourceReleaseId,
      targetProjectRef,
      ...(expectedManifestSha256 !== undefined ? { expectedManifestSha256 } : {}),
    });
  }

  readMigrations(
    projectRef: string,
    applicationId: string,
    id: string,
  ): Promise<{ record: ApplicationReleaseRecord; archives: DeliveryMigrationArchive[] }> {
    return this.rpc<{ record: ApplicationReleaseRecord; archives: DeliveryMigrationArchive[] }>(
      "application.read_migrations",
      { projectRef, applicationId, releaseId: id },
    );
  }

  async readArchive(
    projectRef: string,
    applicationId: string,
    id: string,
  ): Promise<{
    record: ApplicationReleaseRecord;
    archive: {
      manifest: DeliveryBuildManifest;
      objects: Array<{ object: DeliveryObject; files: Map<string, Buffer> }>;
    };
  }> {
    const raw = await this.rpc<{
      record: ApplicationReleaseRecord;
      manifest: DeliveryBuildManifest;
      objects: Array<{ object: DeliveryObject; filesBase64: Record<string, string> }>;
    }>("application.read_archive", { projectRef, applicationId, releaseId: id });
    return {
      record: raw.record,
      archive: {
        manifest: raw.manifest,
        objects: raw.objects.map((item) => ({
          object: item.object,
          files: new Map(
            Object.entries(item.filesBase64).map(([p, b64]) => [p, Buffer.from(b64, "base64")]),
          ),
        })),
      },
    };
  }
}

export class ApplicationRuntimeFiles {
  constructor(
    private readonly storage = new ApplicationReleaseStorage(),
    private readonly root = RUNTIME_ROOT,
    private readonly requester?: OpsdJsonRequester,
  ) {}

  async prepare(
    input: ApplicationRuntimeInput,
    environment: ApplicationTargetEnvironment,
  ): Promise<string> {
    const env = await callOpsdReleaseRpc(
      "application.prepare_runtime_files",
      {
        baseDir: this.storage.baseDir,
        runtimeRoot: resolve(this.root),
        input,
        environment,
      },
      this.requester,
    );
    if (!env.ok) {
      const code = typeof env.body["code"] === "string" ? env.body["code"] : "APPLICATION_RUNTIME_PREPARE_FAILED";
      throw new Error(code);
    }
    const result = env.body["result"] as { directory: string };
    return result.directory;
  }
}

export interface ApplicationProcessObservation {
  target: string;
  unit: string;
  loadState: string;
  activeState: string;
  subState: string;
  mainPid: number;
  invocationId: string | null;
  result: string;
  processRunning: boolean;
  resourcesVerified?: boolean;
}

export interface ApplicationSystemdOperations {
  install(unit: string, content: string): Promise<void>;
  command(args: string[], signal?: AbortSignal): Promise<{ exitCode: number; stdout: string }>;
  resources?(target: ApplicationRuntimeTarget, controlGroup: string, signal?: AbortSignal): Promise<boolean>;
}

function systemdMicroseconds(raw: string | undefined): number | null {
  if (!raw || raw === "infinity") return null;
  const units: Record<string, number> = {
    "": 1, us: 1, usec: 1, ms: 1_000, msec: 1_000,
    s: 1_000_000, sec: 1_000_000, seconds: 1_000_000,
    m: 60_000_000, min: 60_000_000, minutes: 60_000_000,
    h: 3_600_000_000, hr: 3_600_000_000, hours: 3_600_000_000,
  };
  let sum = 0;
  for (const part of raw.trim().split(/\s+/)) {
    const match = /^([0-9]+(?:\.[0-9]+)?)(us|usec|ms|msec|s|sec|seconds|m|min|minutes|h|hr|hours)?$/.exec(part);
    if (!match) return null;
    sum += Number(match[1]) * (units[match[2] ?? ""] ?? 1);
  }
  return Math.round(sum);
}

function parseInjectedObservation(
  target: ApplicationRuntimeTarget,
  stdout: string,
): ApplicationProcessObservation {
  const properties = new Map<string, string>();
  for (const line of stdout.trim().split("\n")) {
    const idx = line.indexOf("=");
    if (idx < 1 || properties.has(line.slice(0, idx))) {
      throw new Error("Invalid application process observation");
    }
    properties.set(line.slice(0, idx), line.slice(idx + 1));
  }
  for (const key of ["LoadState", "ActiveState", "SubState", "MainPID", "InvocationID", "Result"]) {
    if (!properties.has(key)) throw new Error("Incomplete application process observation");
  }
  const pid = properties.get("MainPID")!;
  const inv = properties.get("InvocationID")!;
  if (!/^(0|[1-9][0-9]*)$/.test(pid) || (inv !== "" && !/^[a-f0-9]{32}$/.test(inv))) {
    throw new Error("Invalid application process identity");
  }
  const loadState = properties.get("LoadState")!;
  const activeState = properties.get("ActiveState")!;
  const subState = properties.get("SubState")!;
  const mainPid = Number(pid);
  const resourcesVerified = !target.resources || (
    systemdMicroseconds(properties.get("CPUQuotaPerSecUSec")) === Math.round(target.resources.cpuLimit * 1_000_000)
    && properties.get("MemoryMax") === String(target.resources.memoryLimitMiB * 1024 * 1024)
    && properties.get("MemorySwapMax") === "0"
    && properties.get("CPUAccounting") === "yes"
    && properties.get("MemoryAccounting") === "yes"
    && properties.get("KillMode") === "control-group"
  );
  return {
    target: target.name,
    unit: target.unit,
    loadState,
    activeState,
    subState,
    mainPid,
    invocationId: inv === "" ? null : inv,
    result: properties.get("Result")!,
    processRunning: loadState === "loaded" && activeState === "active" && subState === "running" && mainPid > 0,
    resourcesVerified,
  };
}

export class ApplicationSystemdRuntime {
  constructor(
    private readonly injected?: ApplicationSystemdOperations,
    private readonly requester?: OpsdJsonRequester,
  ) {}

  private async rpc<T>(action: string, input: ApplicationRuntimeInput): Promise<T> {
    const env = await callOpsdReleaseRpc(action, { input }, this.requester);
    if (!env.ok) {
      const code = typeof env.body["code"] === "string" ? env.body["code"] : "APPLICATION_RUNTIME_OBSERVATION_FAILED";
      throw new Error(code);
    }
    return env.body["result"] as T;
  }

  async install(input: ApplicationRuntimeInput): Promise<ApplicationRuntimePlan> {
    if (this.injected) {
      const plan = applicationRuntimePlan(input);
      for (const target of plan.targets) await this.injected.install(target.unit, target.unitContent);
      return plan;
    }
    return this.rpc<ApplicationRuntimePlan>("application.systemd_install", input);
  }

  async start(input: ApplicationRuntimeInput): Promise<ApplicationProcessObservation[]> {
    if (this.injected) {
      const plan = applicationRuntimePlan(input);
      const res = await this.injected.command(["start", ...plan.targets.map((t) => t.unit)]);
      if (res.exitCode !== 0) throw new Error("APPLICATION_RUNTIME_START_FAILED");
      return this.inspect(input);
    }
    return this.rpc<ApplicationProcessObservation[]>("application.systemd_start", input);
  }

  async stop(input: ApplicationRuntimeInput): Promise<ApplicationProcessObservation[]> {
    if (this.injected) {
      const plan = applicationRuntimePlan(input);
      const res = await this.injected.command(["stop", ...plan.targets.map((t) => t.unit)]);
      if (res.exitCode !== 0) throw new Error("APPLICATION_RUNTIME_STOP_FAILED");
      return this.requireStopped(input);
    }
    return this.rpc<ApplicationProcessObservation[]>("application.systemd_stop", input);
  }

  async requireStopped(
    input: ApplicationRuntimeInput,
    signal?: AbortSignal,
  ): Promise<ApplicationProcessObservation[]> {
    if (this.injected) {
      const states = await this.inspect(input, signal);
      if (states.some((s) => s.mainPid !== 0 || !["inactive", "failed"].includes(s.activeState))) {
        throw new Error("APPLICATION_RUNTIME_STOP_UNCONFIRMED");
      }
      return states;
    }
    return this.rpc<ApplicationProcessObservation[]>("application.systemd_require_stopped", input);
  }

  async inspect(
    input: ApplicationRuntimeInput,
    signal?: AbortSignal,
  ): Promise<ApplicationProcessObservation[]> {
    signal?.throwIfAborted();
    if (this.injected) {
      const ops = this.injected;
      const plan = applicationRuntimePlan(input);
      return Promise.all(
        plan.targets.map(async (target) => {
          const res = await ops.command(
            [
              "show",
              target.unit,
              `--property=LoadState,ActiveState,SubState,MainPID,InvocationID,Result${
                target.resources
                  ? ",CPUQuotaPerSecUSec,MemoryMax,MemorySwapMax,CPUAccounting,MemoryAccounting,KillMode,ControlGroup"
                  : ""
              }`,
              "--all",
              "--no-pager",
            ],
            signal,
          );
          signal?.throwIfAborted();
          if (res.exitCode !== 0) throw new Error("APPLICATION_RUNTIME_OBSERVATION_FAILED");
          const state = parseInjectedObservation(target, res.stdout);
          if (target.resources && state.resourcesVerified) {
            const cg = res.stdout.split("\n").find((l) => l.startsWith("ControlGroup="))?.slice(13);
            state.resourcesVerified = Boolean(cg) && (await ops.resources?.(target, cg!, signal)) === true;
          }
          return state;
        }),
      );
    }
    return this.rpc<ApplicationProcessObservation[]>("application.systemd_inspect", input);
  }
}

export interface ApplicationReadinessOperations {
  observe(input: ApplicationRuntimeInput, signal: AbortSignal): Promise<ApplicationProcessObservation[]>;
  http(port: number, signal: AbortSignal): Promise<unknown>;
  journal(unit: string, invocationId: string, signal: AbortSignal): Promise<string>;
}

export class ApplicationReadinessError extends Error {
  readonly code = "APPLICATION_NOT_READY";
  constructor(readonly report: ApplicationReadinessReport) {
    super("Application readiness could not be confirmed");
  }
}

function matchesRuntimeIdentity(candidate: unknown, expected: ApplicationRuntimeIdentity): boolean {
  try {
    return stableStringify(parseApplicationRuntimeIdentity(candidate)) === stableStringify(expected);
  } catch {
    return false;
  }
}

function injectedWorkerReady(
  output: string,
  state: ApplicationProcessObservation,
  expected: ApplicationRuntimeIdentity,
  grouped: boolean,
): boolean {
  let latest: { at: number; ready: boolean } | undefined;
  for (const line of output.split("\n")) {
    if (!line) continue;
    try {
      const entry = JSON.parse(line) as Record<string, unknown>;
      if (
        entry["_PID"] !== String(state.mainPid)
        || entry["_SYSTEMD_INVOCATION_ID"] !== state.invocationId
        || typeof entry["MESSAGE"] !== "string"
      ) {
        continue;
      }
      const msg = JSON.parse(entry["MESSAGE"]) as Record<string, unknown>;
      if (!matchesRuntimeIdentity(msg["identity"], expected)) continue;
      if (!grouped && msg["event"] === "delivery-worker-started") return true;
      if (grouped && msg["event"] === "delivery-worker-health" && typeof msg["observedAt"] === "string") {
        const at = Date.parse(msg["observedAt"]);
        if (Number.isFinite(at) && (!latest || at >= latest.at)) {
          latest = { at, ready: msg["ready"] === true };
        }
      }
    } catch {
      // Ignore malformed application log lines
    }
  }
  return Boolean(latest && latest.ready && Date.now() - latest.at >= -1000 && Date.now() - latest.at <= 15000);
}

export class ApplicationReadiness {
  private readonly hasInjectedProbes: boolean;
  private readonly probes: Partial<ApplicationReadinessOperations>;
  private readonly requester: OpsdJsonRequester | undefined;

  constructor(
    probes: Partial<ApplicationReadinessOperations> = {},
    requester?: OpsdJsonRequester,
  ) {
    this.probes = probes;
    this.hasInjectedProbes =
      probes.observe !== undefined || probes.http !== undefined || probes.journal !== undefined;
    this.requester = requester;
  }

  async inspect(
    input: ApplicationRuntimeInput,
    signal = AbortSignal.timeout(5000),
  ): Promise<ApplicationReadinessReport> {
    if (!this.hasInjectedProbes) {
      const env = await callOpsdReleaseRpc("application.readiness_inspect", { input }, this.requester);
      if (!env.ok) {
        const code = typeof env.body["code"] === "string" ? env.body["code"] : "APPLICATION_NOT_READY";
        throw new Error(code);
      }
      return env.body["result"] as ApplicationReadinessReport;
    }

    const plan = applicationRuntimePlan(input);
    const report: ApplicationReadinessReport = {
      project_ref: plan.projectRef,
      application_id: plan.applicationId,
      environment_id: plan.environmentId,
      release_id: plan.releaseId,
      activation_id: plan.activationId,
      ready: false,
      targets: plan.targets.map((t) => ({
        target: t.name,
        kind: t.kind,
        unit: t.unit,
        pid: 0,
        invocation_id: null,
        ready: false,
        code: "SUPERVISOR_UNAVAILABLE",
      })),
    };
    const defaultRuntime = new ApplicationSystemdRuntime(undefined, this.requester);
    const observe = this.probes.observe ?? ((val, sig) => defaultRuntime.inspect(val, sig));
    const httpProbe = this.probes.http ?? (async (port, sig) => {
      const origin = ["http", `://127.0.0.1:${port}`].join("");
      const resp = await fetch(`${origin}${APPLICATION_RUNTIME_PROBE_PATH}`, {
        signal: AbortSignal.any([sig, AbortSignal.timeout(2000)]),
        redirect: "error",
      });
      if (resp.status !== 200) return null;
      return resp.json();
    });
    const journalProbe = this.probes.journal ?? (async () => "");

    let before: Map<string, ApplicationProcessObservation>;
    try {
      const list = await observe(input, signal);
      before = new Map(list.map((s) => [s.target, s]));
      if (before.size !== plan.targets.length || plan.targets.some((t) => before.get(t.name)?.unit !== t.unit)) {
        return report;
      }
    } catch {
      return report;
    }

    await Promise.all(
      plan.targets.map(async (target, index) => {
        const state = before.get(target.name)!;
        const res = report.targets[index]!;
        res.pid = state.mainPid;
        res.invocation_id = state.invocationId;
        if (!state.processRunning || state.mainPid < 1 || !state.invocationId) {
          res.code = "PROCESS_NOT_RUNNING";
          return;
        }
        if (target.resources && state.resourcesVerified !== true) {
          res.code = target.kind === "http" ? "HTTP_NOT_READY" : "WORKER_NOT_READY";
          return;
        }
        const expected: ApplicationRuntimeIdentity = {
          schema: "supacloud.application-runtime.v1",
          project_ref: plan.projectRef,
          application_id: plan.applicationId,
          environment_id: plan.environmentId,
          release_id: plan.releaseId,
          activation_id: plan.activationId,
          object_id: target.objectId,
          target: target.name,
          kind: target.kind,
          pid: state.mainPid,
        };
        try {
          if (target.kind === "http") {
            const val = await httpProbe(target.port!, signal);
            if (!isPlainObject(val) || val["ready"] !== true) {
              res.code = "HTTP_NOT_READY";
              return;
            }
            if (!matchesRuntimeIdentity(val["identity"], expected)) {
              res.code = "IDENTITY_MISMATCH";
              return;
            }
          } else if (
            !injectedWorkerReady(
              await journalProbe(target.unit, state.invocationId, signal),
              state,
              expected,
              Boolean(target.execution),
            )
          ) {
            res.code = "WORKER_NOT_READY";
            return;
          }
          res.ready = true;
          res.code = "READY";
        } catch {
          res.code = "PROBE_UNAVAILABLE";
        }
      }),
    );

    try {
      signal.throwIfAborted();
      const afterList = await observe(input, signal);
      const after = new Map(afterList.map((s) => [s.target, s]));
      if (after.size !== plan.targets.length) throw new Error("Supervisor inventory changed");
      for (const res of report.targets) {
        const prev = before.get(res.target)!;
        const cur = after.get(res.target)!;
        if (
          !cur.processRunning
          || cur.mainPid !== prev.mainPid
          || cur.invocationId !== prev.invocationId
          || (plan.targets.find((t) => t.name === res.target)?.resources
            && prev.resourcesVerified === true
            && cur.resourcesVerified !== true)
        ) {
          res.ready = false;
          res.code = "PROCESS_CHANGED";
        }
      }
    } catch {
      for (const res of report.targets) {
        res.ready = false;
        res.code = "SUPERVISOR_UNAVAILABLE";
      }
    }
    report.ready = report.targets.every((t) => t.ready);
    return report;
  }

  async requireReady(input: ApplicationRuntimeInput, waitMs = 30_000): Promise<ApplicationReadinessReport> {
    if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > 300_000) {
      throw new Error("Invalid readiness wait budget");
    }
    if (!this.hasInjectedProbes) {
      const env = await callOpsdReleaseRpc(
        "application.readiness_require_ready",
        { input, waitMs },
        this.requester,
      );
      if (!env.ok) {
        if (isPlainObject(env.body["report"])) {
          throw new ApplicationReadinessError(env.body["report"] as unknown as ApplicationReadinessReport);
        }
        throw new Error(typeof env.body["code"] === "string" ? env.body["code"] : "APPLICATION_NOT_READY");
      }
      return env.body["result"] as ApplicationReadinessReport;
    }
    const deadline = Date.now() + waitMs;
    for (;;) {
      const budget = waitMs === 0 ? 5000 : Math.min(5000, Math.max(1, deadline - Date.now()));
      const report = await this.inspect(input, AbortSignal.timeout(budget));
      if (report.ready) return report;
      const rem = deadline - Date.now();
      if (rem <= 0) throw new ApplicationReadinessError(report);
      await Bun.sleep(Math.min(250, rem));
    }
  }
}

export interface ApplicationActiveRecordPayload {
  schema: "supacloud.application-active.v1";
  runtime: ApplicationRuntimeInput;
  configurationDigest: string;
  configurationId?: string;
  promotionMutationId?: string;
  hosts?: Readonly<Record<string, readonly string[]>>;
}

function validateClientActiveRecord(
  candidate: unknown,
  desired: { release: { project_ref: string; application_id: string }; environmentId: string },
): ApplicationActiveRecordPayload {
  if (!isPlainObject(candidate)) throw new Error("APPLICATION_ACTIVE_INVALID");
  if (
    candidate["schema"] !== "supacloud.application-active.v1"
    || !isPlainObject(candidate["runtime"])
    || typeof candidate["configurationDigest"] !== "string"
    || !RELEASE_ID_PATTERN.test(candidate["configurationDigest"])
  ) {
    throw new Error("APPLICATION_ACTIVE_INVALID");
  }
  if (
    candidate["configurationId"] !== undefined
    && !getPrecompiledTypeBoxCheck(ApplicationConfigurationIdSchema)(candidate["configurationId"])
  ) {
    throw new Error("APPLICATION_ACTIVE_INVALID");
  }
  if (
    candidate["promotionMutationId"] !== undefined
    && !isProjectMutationId(candidate["promotionMutationId"])
  ) {
    throw new Error("APPLICATION_ACTIVE_INVALID");
  }
  const rt = candidate["runtime"] as unknown as ApplicationRuntimeInput;
  applicationRuntimePlan(rt);
  if (
    rt.release.project_ref !== desired.release.project_ref
    || rt.release.application_id !== desired.release.application_id
    || rt.environmentId !== desired.environmentId
  ) {
    throw new Error("APPLICATION_ACTIVE_INVALID");
  }
  return candidate as unknown as ApplicationActiveRecordPayload;
}

export class ApplicationActiveStorage {
  constructor(
    private readonly root = "/var/supacloud/application-state",
    private readonly operations: { beforeDirectorySync?(path: string): Promise<void> } = {},
    private readonly requester?: OpsdJsonRequester,
  ) {}

  private async rpc<T>(action: string, payload: Record<string, unknown>): Promise<T> {
    const env = await callOpsdReleaseRpc(
      action,
      { root: resolve(this.root), ...payload },
      this.requester,
    );
    if (!env.ok) {
      const code = typeof env.body["code"] === "string" ? env.body["code"] : "APPLICATION_ACTIVE_INVALID";
      throw new Error(code);
    }
    return env.body["result"] as T;
  }

  async read(runtime: ApplicationRuntimeInput): Promise<ApplicationActiveRecordPayload | null> {
    applicationRuntimePlan(runtime);
    return this.readForApplication(
      runtime.release.project_ref,
      runtime.release.application_id,
      runtime.environmentId,
    );
  }

  async readForApplication(
    projectRef: string,
    applicationId: string,
    environmentId: string,
  ): Promise<ApplicationActiveRecordPayload | null> {
    const res = await this.rpc<ApplicationActiveRecordPayload | null>("application.active_read", {
      projectRef,
      applicationId,
      environmentId,
    });
    if (!res) return null;
    return validateClientActiveRecord(res, {
      release: { project_ref: projectRef, application_id: applicationId },
      environmentId,
    });
  }

  async write(
    record: ApplicationActiveRecordPayload,
    expectedActivationId: string | null,
  ): Promise<void> {
    validateClientActiveRecord(record, record.runtime);
    await this.rpc("application.active_write", { record, expectedActivationId });
    if (this.operations.beforeDirectorySync) {
      await this.operations.beforeDirectorySync(resolve(this.root));
    }
  }

  async confirm(record: ApplicationActiveRecordPayload): Promise<void> {
    validateClientActiveRecord(record, record.runtime);
    await this.rpc("application.active_confirm", { record });
    if (this.operations.beforeDirectorySync) {
      await this.operations.beforeDirectorySync(resolve(this.root));
    }
  }

  async clear(runtime: ApplicationRuntimeInput, expectedActivationId: string): Promise<void> {
    applicationRuntimePlan(runtime);
    await this.rpc("application.active_clear", {
      projectRef: runtime.release.project_ref,
      applicationId: runtime.release.application_id,
      environmentId: runtime.environmentId,
      expectedActivationId,
    });
    if (this.operations.beforeDirectorySync) {
      await this.operations.beforeDirectorySync(resolve(this.root));
    }
  }
}

export class ApplicationDeploymentEvidenceStorage {
  constructor(
    private readonly root = "/var/supacloud/application-state",
    private readonly requester?: OpsdJsonRequester,
  ) {}

  async read(
    projectRef: string,
    applicationId: string,
    environmentId: string,
  ): Promise<DeploymentEvidence | null> {
    const env = await callOpsdReleaseRpc(
      "application.evidence_read",
      { root: resolve(this.root), projectRef, applicationId, environmentId },
      this.requester,
    );
    if (!env.ok) {
      const code = typeof env.body["code"] === "string"
        ? env.body["code"]
        : "APPLICATION_DEPLOYMENT_EVIDENCE_INVALID";
      throw new Error(code);
    }
    return (env.body["result"] as DeploymentEvidence | null) ?? null;
  }

  async write(value: DeploymentEvidence): Promise<DeploymentEvidence> {
    const env = await callOpsdReleaseRpc(
      "application.evidence_write",
      { root: resolve(this.root), evidence: value },
      this.requester,
    );
    if (!env.ok) {
      const code = typeof env.body["code"] === "string"
        ? env.body["code"]
        : "APPLICATION_DEPLOYMENT_EVIDENCE_INVALID";
      throw new Error(code);
    }
    return env.body["result"] as DeploymentEvidence;
  }
}

export interface ApplicationDeploymentEvidenceObserverDependencies {
  active: Pick<ApplicationActiveStorage, "readForApplication">;
  readiness: Pick<ApplicationReadiness, "inspect">;
  migrations: {
    inspect(
      projectRef: string,
      applicationId: string,
      releaseId: string,
    ): Promise<{
      project_migrations_applied: boolean;
      ledger_digest: string | null;
      ledger_compatible: boolean;
    }>;
  };
  releases: Pick<ApplicationReleaseStorage, "readRelease">;
  now?: () => Date;
}

export class ApplicationDeploymentEvidenceObserver {
  private readonly now: () => Date;

  constructor(private readonly dependencies: ApplicationDeploymentEvidenceObserverDependencies) {
    this.now = dependencies.now ?? (() => new Date());
  }

  async observe(scope: {
    projectRef: string;
    applicationId: string;
    environmentId: string;
  }): Promise<DeploymentEvidence | null> {
    const active = await this.dependencies.active.readForApplication(
      scope.projectRef,
      scope.applicationId,
      scope.environmentId,
    );
    if (!active) return null;
    const runtime = active.runtime;
    const release = await this.dependencies.releases.readRelease(
      scope.projectRef,
      scope.applicationId,
      runtime.release.release_id,
    );
    const migrations = await this.dependencies.migrations.inspect(
      scope.projectRef,
      scope.applicationId,
      runtime.release.release_id,
    );
    const readiness = await this.dependencies.readiness.inspect(runtime);
    const recordedAt = this.now().toISOString();
    const readinessStatus = readiness.ready ? "confirmed" : "failed";
    const components: DeploymentComponentEvidence[] = runtime.release.targets.map((target) => ({
      name: target.kind === "http" ? "edge-runtime" : "worker",
      version: null,
      status: readinessStatus,
      health_check: null,
      checked_at: recordedAt,
    }));
    const deduplicatedComponents = [
      ...new Map(components.map((c) => [c.name, c])).values(),
    ];
    const base: Omit<DeploymentEvidence, "status"> = {
      schema: "supacloud.deployment-evidence.v1",
      recorded_at: recordedAt,
      scope: {
        project_ref: scope.projectRef,
        application_id: scope.applicationId,
        environment_id: scope.environmentId,
      },
      source: {
        commit_sha: null,
        manifest_sha256: release.manifest_sha256,
        contract_schema: null,
        environment_binding_version: null,
      },
      database: {
        provider: "postgresql",
        version: "unknown",
        topology: "single-node",
        migration: {
          status: migrations.project_migrations_applied ? "confirmed" : "failed",
          inventory_sha256: migrations.ledger_digest,
          compatibility: migrations.ledger_compatible ? "verified" : "failed",
        },
        backup: { status: "unknown", latest_success_at: null, freshness_seconds: null },
        recovery: { status: "unknown", drill_id: null, rpo_seconds: null, rto_seconds: null },
      },
      components: deduplicatedComponents,
      activation: {
        release_id: runtime.release.release_id,
        configuration_id: active.configurationId ?? "00000000-0000-4000-8000-000000000000",
        activation_id: runtime.activationId,
      },
      health: {
        status: readinessStatus,
        checked_at: recordedAt,
        authenticated_smoke: "unknown",
      },
      rollback: { release_id: null, configuration_id: null, status: "unknown", result: null },
      notes: [
        "Observed from the active runtime, release migration ledger and readiness probes.",
        "Backup, recovery, authenticated smoke and rollback readiness require independent evidence.",
      ],
    };
    return { ...base, status: deriveDeploymentEvidenceStatus(base) };
  }
}

export interface SvelteKitSystemdUnitInput {
  serviceName: string;
  runtimeUser: string;
  description: string;
  buildDir: string;
  envFile: string;
  port: number;
}

export function assertSystemdValue(value: string, label: string): string {
  if (!value || /[\r\n]/.test(value)) {
    throw new Error(`${label} contains unsupported systemd characters`);
  }
  return value;
}

export async function prepareSvelteKitRuntime(
  sourceDir: string,
  buildDir: string,
): Promise<void> {
  const env = await callOpsdReleaseRpc("frontend.prepare_sveltekit_runtime", {
    sourceDir: resolve(sourceDir),
    buildDir: resolve(buildDir),
  });
  if (!env.ok) {
    const msg = typeof env.body["message"] === "string"
      ? env.body["message"]
      : typeof env.body["error"] === "string"
        ? env.body["error"]
        : "Failed to prepare SvelteKit SSR runtime";
    throw new Error(msg);
  }
}

export function renderSvelteKitSystemdUnit(input: SvelteKitSystemdUnitInput): string {
  const env = runOpsdCliRpc("frontend.render_sveltekit_unit", { input });
  if (!env.ok) {
    const msg = typeof env.body["message"] === "string"
      ? env.body["message"]
      : typeof env.body["error"] === "string"
        ? env.body["error"]
        : "Failed to render SvelteKit systemd unit";
    throw new Error(msg);
  }
  const result = isPlainObject(env.body["result"]) ? env.body["result"] : {};
  const unitContent = result["unitContent"];
  if (typeof unitContent !== "string" || !unitContent) {
    throw new Error("Empty SvelteKit systemd unit returned by supacloud-opsd");
  }
  return unitContent;
}
