import { validApplicationScope, type ApplicationScope } from "./application-dashboard";
import { requestValidatedJson } from "./validated-json";

export type RequestFn = (url: string, options: RequestInit) => Promise<Response>;

export const APPLICATION_BUNDLE_MEDIA_TYPE =
  "application/vnd.supacloud.application-release.tar+zstd";

const SHA256_RE = /^[0-9a-f]{64}$/;
const PROJECT_REF_RE = /^[a-z0-9-]{1,20}$/;
const APP_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export interface ExportedReleaseBundle {
  bytes: Uint8Array;
  fileName: string;
  releaseId: string;
  manifestSha256: string | null;
  bundleSha256: string | null;
}

export interface UploadedApplicationRelease {
  project_ref: string;
  application_id: string;
  release_id: string;
  manifest_sha256: string;
  created_at: string;
}

export interface ReleaseTransferPlan {
  schema: "supacloud.application-release-transfer-plan.v1";
  project_ref: string;
  application_id: string;
  source: {
    project_ref: string;
    release_id: string;
    manifest_sha256: string;
  };
  candidate_release_id: string;
  action: "no-op" | "materialize" | string;
}

export interface ReleaseTransferReceipt {
  project_ref: string;
  application_id: string;
  candidate_release_id: string;
  action: string;
}

export interface ApplicationPromotionPlan {
  schema: "supacloud.application-promotion-plan.v1";
  plan_sha256: string;
  project_ref: string;
  application_id: string;
  environment_id: string;
  manifest_sha256: string;
  source: {
    project_ref: string;
    environment_id: string;
    release_id: string;
    activation_id: string | null;
    receipt_confirmed: boolean;
    ready: boolean;
    smoke_verified: boolean;
    evidence_sha256: string | null;
    migration_ledger_digest: string | null;
  };
  target: {
    candidate_release_id: string;
    current_release_id: string | null;
    artifact_action: string;
    configuration_id: string | null;
    activation_id: string | null;
    receipt_confirmed: boolean;
    ready: boolean;
    smoke_verified: boolean;
  };
  migrations: {
    ledger_digest: string | null;
    ledger_compatible: boolean;
    project_migrations_applied: boolean;
    pending_versions: string[];
    operator_provisioning_required: boolean;
  };
  backup: {
    required: boolean;
    confirmed: boolean;
  };
  action: "promote" | "no-op" | "blocked" | string;
  blockers: string[];
  steps: string[];
  data_recovery: string;
}

export interface ApplicationPromotionReceipt {
  schema: string;
  mutation_id: string;
  project_ref: string;
  application_id: string;
  environment_id: string;
  release_id: string;
  configuration_id: string | null;
  activation_id: string | null;
  plan_sha256: string | null;
  action: string;
  promoted_from: {
    project_ref: string;
    environment_id: string;
    release_id: string;
    activation_id: string | null;
  } | null;
  pre_cutover_backup_id: string | null;
  before_ledger_digest: string | null;
  after_ledger_digest: string | null;
}

export interface ApplicationPromotionStatus {
  schema: "supacloud.application-promotion-status.v1";
  mutation_id: string;
  status: string;
  phase: string;
  project_ref: string;
  application_id: string;
  environment_id: string;
  failure_code: string | null;
  pre_cutover_backup_id: string | null;
}

export interface RollbackActivationPointer {
  release_id: string;
  configuration_id: string | null;
  activation_id: string | null;
}

export interface ApplicationRollbackSnapshot {
  schema: "supacloud.application-rollback-snapshot.v1";
  project_ref: string;
  application_id: string;
  environment_id: string;
  active: RollbackActivationPointer | null;
  previous: RollbackActivationPointer | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown, field: string): string {
  if (typeof value !== "string") throw new Error(`Invalid string field: ${field}`);
  return value;
}

function asNullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") throw new Error(`Invalid boolean field: ${field}`);
  return value;
}

function asStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new Error(`Invalid string array field: ${field}`);
  }
  return value;
}

function requireValidScope(scope: ApplicationScope): void {
  if (!validApplicationScope(scope)) {
    throw new Error("Invalid application scope");
  }
}

export function isValidSha256Hex(value: string): boolean {
  return SHA256_RE.test(value.trim());
}

export async function exportApplicationReleaseTarZst(
  scope: Pick<ApplicationScope, "ref" | "application">,
  releaseId: string,
  request: RequestFn,
): Promise<ExportedReleaseBundle> {
  const cleanReleaseId = releaseId.trim();
  if (!PROJECT_REF_RE.test(scope.ref) || !APP_ID_RE.test(scope.application) || !isValidSha256Hex(cleanReleaseId)) {
    throw new Error("Invalid application release identifier");
  }
  const response = await request(
    `/v1/projects/${encodeURIComponent(scope.ref)}/applications/${encodeURIComponent(scope.application)}/releases/${cleanReleaseId}/bundle.tar.zst`,
    {
      method: "GET",
      headers: { Accept: APPLICATION_BUNDLE_MEDIA_TYPE },
    },
  );
  if (!response.ok) {
    const errPayload = (await response.json().catch(() => ({}))) as { message?: string; error?: string };
    throw new Error(errPayload.message || errPayload.error || "Failed to export .tar.zst bundle");
  }
  const buffer = await response.arrayBuffer();
  return {
    bytes: new Uint8Array(buffer),
    fileName: `${scope.application}-${cleanReleaseId.slice(0, 12)}.tar.zst`,
    releaseId: response.headers.get("x-supacloud-release-id") ?? cleanReleaseId,
    manifestSha256: response.headers.get("x-supacloud-manifest-sha256"),
    bundleSha256: response.headers.get("x-supacloud-bundle-sha256"),
  };
}

export async function uploadApplicationReleaseTarZst(
  scope: Pick<ApplicationScope, "ref" | "application">,
  bytes: Uint8Array | ArrayBuffer,
  request: RequestFn,
  expectedManifestSha256?: string,
): Promise<UploadedApplicationRelease> {
  if (!PROJECT_REF_RE.test(scope.ref) || !APP_ID_RE.test(scope.application)) {
    throw new Error("Invalid application scope");
  }
  const cleanExpected = expectedManifestSha256?.trim();
  if (cleanExpected && !isValidSha256Hex(cleanExpected)) {
    throw new Error("Expected manifest SHA-256 must be 64 lowercase hex characters");
  }
  const body = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (body.byteLength === 0) {
    throw new Error("Release bundle archive is empty");
  }
  const headers: Record<string, string> = {
    "Content-Type": APPLICATION_BUNDLE_MEDIA_TYPE,
    Accept: "application/json",
  };
  if (cleanExpected) {
    headers["x-supacloud-expected-manifest-sha256"] = cleanExpected;
  }

  return requestValidatedJson(
    `/v1/projects/${encodeURIComponent(scope.ref)}/applications/${encodeURIComponent(scope.application)}/releases`,
    request,
    (payload) => {
      if (!isRecord(payload) || !isRecord(payload.release)) {
        throw new Error("Invalid uploaded release payload");
      }
      return {
        project_ref: asString(payload.project_ref, "project_ref"),
        application_id: asString(payload.application_id, "application_id"),
        release_id: asString(payload.release.release_id, "release.release_id"),
        manifest_sha256: asString(payload.release.manifest_sha256, "release.manifest_sha256"),
        created_at: asString(payload.release.created_at, "release.created_at"),
      };
    },
    {
      method: "POST",
      headers,
      body: body as unknown as BodyInit,
    },
    { statuses: [200, 201] },
  );
}

export async function loadReleaseTransferPlan(
  scope: Pick<ApplicationScope, "ref" | "application">,
  sourceProjectRef: string,
  releaseId: string,
  request: RequestFn,
): Promise<ReleaseTransferPlan> {
  const src = sourceProjectRef.trim();
  const rel = releaseId.trim();
  if (!PROJECT_REF_RE.test(scope.ref) || !APP_ID_RE.test(scope.application) || !PROJECT_REF_RE.test(src) || !isValidSha256Hex(rel)) {
    throw new Error("Valid source project ref and 64-char SHA-256 release ID are required");
  }
  const query = new URLSearchParams({ source_project_ref: src, release_id: rel });
  return requestValidatedJson(
    `/v1/projects/${encodeURIComponent(scope.ref)}/applications/${encodeURIComponent(scope.application)}/release-transfer-plan?${query.toString()}`,
    request,
    (payload) => {
      if (
        !isRecord(payload) ||
        payload.schema !== "supacloud.application-release-transfer-plan.v1" ||
        !isRecord(payload.source)
      ) {
        throw new Error("Invalid release transfer plan response");
      }
      return {
        schema: "supacloud.application-release-transfer-plan.v1",
        project_ref: asString(payload.project_ref, "project_ref"),
        application_id: asString(payload.application_id, "application_id"),
        source: {
          project_ref: asString(payload.source.project_ref, "source.project_ref"),
          release_id: asString(payload.source.release_id, "source.release_id"),
          manifest_sha256: asString(payload.source.manifest_sha256, "source.manifest_sha256"),
        },
        candidate_release_id: asString(payload.candidate_release_id, "candidate_release_id"),
        action: asString(payload.action, "action"),
      };
    },
    {},
    { statuses: [200] },
  );
}

export async function executeReleaseTransfer(
  scope: Pick<ApplicationScope, "ref" | "application">,
  sourceProjectRef: string,
  releaseId: string,
  request: RequestFn,
): Promise<ReleaseTransferReceipt> {
  const src = sourceProjectRef.trim();
  const rel = releaseId.trim();
  if (!PROJECT_REF_RE.test(scope.ref) || !APP_ID_RE.test(scope.application) || !PROJECT_REF_RE.test(src) || !isValidSha256Hex(rel)) {
    throw new Error("Valid source project ref and 64-char SHA-256 release ID are required");
  }
  return requestValidatedJson(
    `/v1/projects/${encodeURIComponent(scope.ref)}/applications/${encodeURIComponent(scope.application)}/release-transfers`,
    request,
    (payload) => {
      if (!isRecord(payload)) throw new Error("Invalid release transfer receipt");
      const candidate =
        typeof payload.candidate_release_id === "string"
          ? payload.candidate_release_id
          : isRecord(payload.release) && typeof payload.release.release_id === "string"
            ? payload.release.release_id
            : rel;
      return {
        project_ref: typeof payload.project_ref === "string" ? payload.project_ref : scope.ref,
        application_id: typeof payload.application_id === "string" ? payload.application_id : scope.application,
        candidate_release_id: candidate,
        action: typeof payload.action === "string" ? payload.action : "transferred",
      };
    },
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source_project_ref: src, release_id: rel }),
    },
    { statuses: [200, 201] },
  );
}

export async function loadApplicationPromotionPlan(
  scope: ApplicationScope,
  input: {
    sourceProjectRef: string;
    sourceEnvironmentId: string;
    configurationId?: string;
  },
  request: RequestFn,
): Promise<ApplicationPromotionPlan> {
  requireValidScope(scope);
  const srcRef = input.sourceProjectRef.trim();
  const srcEnv = input.sourceEnvironmentId.trim();
  if (!PROJECT_REF_RE.test(srcRef) || !APP_ID_RE.test(srcEnv)) {
    throw new Error("Invalid source project or environment identifier");
  }
  if (srcRef === scope.ref && srcEnv === scope.environment) {
    throw new Error("Source and target (project, environment) cannot be identical");
  }
  const query = new URLSearchParams({
    source_project_ref: srcRef,
    source_environment_id: srcEnv,
  });
  if (input.configurationId?.trim()) {
    query.set("configuration_id", input.configurationId.trim());
  }
  return requestValidatedJson(
    `/v1/projects/${encodeURIComponent(scope.ref)}/applications/${encodeURIComponent(scope.application)}/environments/${encodeURIComponent(scope.environment)}/promotion-plan?${query.toString()}`,
    request,
    (payload) => {
      if (
        !isRecord(payload) ||
        payload.schema !== "supacloud.application-promotion-plan.v1" ||
        !isRecord(payload.source) ||
        !isRecord(payload.target) ||
        !isRecord(payload.migrations) ||
        !isRecord(payload.backup)
      ) {
        throw new Error("Invalid application promotion plan payload");
      }
      return {
        schema: "supacloud.application-promotion-plan.v1",
        plan_sha256: asString(payload.plan_sha256, "plan_sha256"),
        project_ref: asString(payload.project_ref, "project_ref"),
        application_id: asString(payload.application_id, "application_id"),
        environment_id: asString(payload.environment_id, "environment_id"),
        manifest_sha256: asString(payload.manifest_sha256, "manifest_sha256"),
        source: {
          project_ref: asString(payload.source.project_ref, "source.project_ref"),
          environment_id: asString(payload.source.environment_id, "source.environment_id"),
          release_id: asString(payload.source.release_id, "source.release_id"),
          activation_id: asNullableString(payload.source.activation_id),
          receipt_confirmed: asBoolean(payload.source.receipt_confirmed, "source.receipt_confirmed"),
          ready: asBoolean(payload.source.ready, "source.ready"),
          smoke_verified: asBoolean(payload.source.smoke_verified, "source.smoke_verified"),
          evidence_sha256: asNullableString(payload.source.evidence_sha256),
          migration_ledger_digest: asNullableString(payload.source.migration_ledger_digest),
        },
        target: {
          candidate_release_id: asString(payload.target.candidate_release_id, "target.candidate_release_id"),
          current_release_id: asNullableString(payload.target.current_release_id),
          artifact_action: asString(payload.target.artifact_action, "target.artifact_action"),
          configuration_id: asNullableString(payload.target.configuration_id),
          activation_id: asNullableString(payload.target.activation_id),
          receipt_confirmed: asBoolean(payload.target.receipt_confirmed, "target.receipt_confirmed"),
          ready: asBoolean(payload.target.ready, "target.ready"),
          smoke_verified: asBoolean(payload.target.smoke_verified, "target.smoke_verified"),
        },
        migrations: {
          ledger_digest: asNullableString(payload.migrations.ledger_digest),
          ledger_compatible: asBoolean(payload.migrations.ledger_compatible, "migrations.ledger_compatible"),
          project_migrations_applied: asBoolean(payload.migrations.project_migrations_applied, "migrations.project_migrations_applied"),
          pending_versions: asStringArray(payload.migrations.pending_versions, "migrations.pending_versions"),
          operator_provisioning_required: asBoolean(
            payload.migrations.operator_provisioning_required,
            "migrations.operator_provisioning_required",
          ),
        },
        backup: {
          required: asBoolean(payload.backup.required, "backup.required"),
          confirmed: asBoolean(payload.backup.confirmed, "backup.confirmed"),
        },
        action: asString(payload.action, "action"),
        blockers: asStringArray(payload.blockers, "blockers"),
        steps: asStringArray(payload.steps, "steps"),
        data_recovery: typeof payload.data_recovery === "string" ? payload.data_recovery : "",
      };
    },
    {},
    { statuses: [200] },
  );
}

function extractPreCutoverBackupId(value: Record<string, unknown>): string | null {
  if (isRecord(value.backend_receipt) && typeof value.backend_receipt.backup_id === "string") {
    return value.backend_receipt.backup_id;
  }
  if (isRecord(value.checkpoint) && typeof value.checkpoint.backup_id === "string") {
    return value.checkpoint.backup_id;
  }
  if (typeof value.pre_cutover_snapshot_id === "string") {
    return value.pre_cutover_snapshot_id;
  }
  return null;
}

export function parseApplicationPromotionReceipt(value: unknown): ApplicationPromotionReceipt {
  if (!isRecord(value)) throw new Error("Invalid application promotion receipt");
  const backend = isRecord(value.backend_receipt) ? value.backend_receipt : null;
  const promotedFrom = isRecord(value.promoted_from)
    ? {
        project_ref: asString(value.promoted_from.project_ref, "promoted_from.project_ref"),
        environment_id: asString(value.promoted_from.environment_id, "promoted_from.environment_id"),
        release_id: asString(value.promoted_from.release_id, "promoted_from.release_id"),
        activation_id: asNullableString(value.promoted_from.activation_id),
      }
    : null;

  return {
    schema: typeof value.schema === "string" ? value.schema : "supacloud.application-deploy.v1",
    mutation_id: asString(value.mutation_id, "mutation_id"),
    project_ref: asString(value.project_ref, "project_ref"),
    application_id: asString(value.application_id, "application_id"),
    environment_id: asString(value.environment_id, "environment_id"),
    release_id: asString(value.release_id, "release_id"),
    configuration_id: asNullableString(value.configuration_id),
    activation_id: asNullableString(value.activation_id),
    plan_sha256: asNullableString(value.plan_sha256),
    action: typeof value.action === "string" ? value.action : "promoted",
    promoted_from: promotedFrom,
    pre_cutover_backup_id: extractPreCutoverBackupId(value),
    before_ledger_digest: backend ? asNullableString(backend.before_ledger_digest) : null,
    after_ledger_digest: backend ? asNullableString(backend.after_ledger_digest) : null,
  };
}

export async function executeApplicationPromotion(
  scope: ApplicationScope,
  input: {
    sourceProjectRef: string;
    sourceEnvironmentId: string;
    releaseId?: string;
    allowUnreadySource?: boolean;
    configurationId?: string;
    expectedPlanSha256?: string;
  },
  request: RequestFn,
): Promise<ApplicationPromotionReceipt> {
  requireValidScope(scope);
  const srcRef = input.sourceProjectRef.trim();
  const srcEnv = input.sourceEnvironmentId.trim();
  if (!PROJECT_REF_RE.test(srcRef) || !APP_ID_RE.test(srcEnv)) {
    throw new Error("Invalid source project or environment identifier");
  }
  if (srcRef === scope.ref && srcEnv === scope.environment) {
    throw new Error("Source and target (project, environment) cannot be identical");
  }
  const body: Record<string, unknown> = {
    source_project_ref: srcRef,
    source_environment_id: srcEnv,
  };
  if (input.releaseId?.trim()) body.release_id = input.releaseId.trim();
  if (input.allowUnreadySource !== undefined) body.allow_unready_source = input.allowUnreadySource;
  if (input.configurationId?.trim()) body.configuration_id = input.configurationId.trim();
  if (input.expectedPlanSha256?.trim()) body.expected_plan_sha256 = input.expectedPlanSha256.trim();

  const response = await request(
    `/v1/projects/${encodeURIComponent(scope.ref)}/applications/${encodeURIComponent(scope.application)}/environments/${encodeURIComponent(scope.environment)}/promotions`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
  );
  const payload: unknown = await response.json().catch(() => ({}));
  if (!response.ok) {
    const errMsg =
      isRecord(payload) && typeof payload.message === "string"
        ? payload.message
        : isRecord(payload) && typeof payload.error === "string"
          ? payload.error
          : "Application promotion failed";
    throw new Error(errMsg);
  }
  return parseApplicationPromotionReceipt(payload);
}

export async function loadApplicationPromotionStatus(
  scope: ApplicationScope,
  mutationId: string,
  request: RequestFn,
): Promise<ApplicationPromotionStatus> {
  requireValidScope(scope);
  const cleanId = mutationId.trim();
  if (!cleanId) throw new Error("Mutation ID is required");
  return requestValidatedJson(
    `/v1/projects/${encodeURIComponent(scope.ref)}/applications/${encodeURIComponent(scope.application)}/environments/${encodeURIComponent(scope.environment)}/promotions/${encodeURIComponent(cleanId)}`,
    request,
    (payload) => {
      if (!isRecord(payload) || payload.schema !== "supacloud.application-promotion-status.v1") {
        throw new Error("Invalid promotion status response");
      }
      const nestedReceipt = isRecord(payload.receipt) ? payload.receipt : null;
      const backupId =
        extractPreCutoverBackupId(payload) ??
        (nestedReceipt ? extractPreCutoverBackupId(nestedReceipt) : null);
      return {
        schema: "supacloud.application-promotion-status.v1",
        mutation_id: asString(payload.mutation_id, "mutation_id"),
        status: asString(payload.status, "status"),
        phase: asString(payload.phase, "phase"),
        project_ref: asString(payload.project_ref, "project_ref"),
        application_id: asString(payload.application_id, "application_id"),
        environment_id: asString(payload.environment_id, "environment_id"),
        failure_code: asNullableString(payload.failure_code),
        pre_cutover_backup_id: backupId,
      };
    },
    {},
    { statuses: [200] },
  );
}

export async function loadApplicationRollbackSnapshot(
  scope: ApplicationScope,
  request: RequestFn,
): Promise<ApplicationRollbackSnapshot> {
  requireValidScope(scope);
  return requestValidatedJson(
    `/v1/projects/${encodeURIComponent(scope.ref)}/applications/${encodeURIComponent(scope.application)}/environments/${encodeURIComponent(scope.environment)}/rollback-snapshot`,
    request,
    (payload) => {
      if (!isRecord(payload) || payload.schema !== "supacloud.application-rollback-snapshot.v1") {
        throw new Error("Invalid rollback snapshot response");
      }
      const parsePtr = (ptr: unknown): RollbackActivationPointer | null => {
        if (!isRecord(ptr)) return null;
        return {
          release_id: asString(ptr.release_id, "release_id"),
          configuration_id: asNullableString(ptr.configuration_id),
          activation_id: asNullableString(ptr.activation_id),
        };
      };
      return {
        schema: "supacloud.application-rollback-snapshot.v1",
        project_ref: asString(payload.project_ref, "project_ref"),
        application_id: asString(payload.application_id, "application_id"),
        environment_id: asString(payload.environment_id, "environment_id"),
        active: parsePtr(payload.active),
        previous: parsePtr(payload.previous),
      };
    },
    {},
    { statuses: [200] },
  );
}
