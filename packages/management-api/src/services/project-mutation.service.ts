import type { SQL } from "bun";
import { sql } from "../db";
import { stableSha256 } from "../utils/stable-json";

const MUTATION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/;
const OPERATION_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,127}$/;
const RESOURCE_TYPE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const RESOURCE_KEY_PATTERN = /^v1\/[a-z0-9][a-z0-9._-]{0,63}\/[A-Za-z0-9_-]{2,171}$/;
const FAILURE_CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
const LEASE_OWNER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,254}$/;
const PRINCIPAL_ID_PATTERN = /^[^\u0000-\u001f\u007f]{1,320}$/u;
const RESOURCE_ID_PATTERN = /^[^\u0000-\u001f\u007f-\u009f]+$/u;
const CANONICAL_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const MAX_PUBLIC_PAYLOAD_BYTES = 65_536;
const MAX_JSON_DEPTH = 32;
const MAX_RECOVERY_OPERATIONS = 32;
const MAX_RECOVERY_CLAIMS = 100;
const MAX_RESOURCE_ID_BYTES = 128;
const MAX_EVIDENCE_CLOCK_SKEW_MS = 5 * 60 * 1000;
const MAX_FENCING_EPOCH = Number.MAX_SAFE_INTEGER;
const SENSITIVE_PROJECTION_KEYS = new Set([
  "authorization", "cookie", "body", "headers", "password", "secret", "secrets",
  "token", "accesstoken", "refreshtoken", "idtoken", "apikey", "servicerolekey",
  "privatekey", "code", "sourcecode", "codebytes", "bundle", "requestbody", "requestheaders",
  "credential", "credentials", "credentialvalue", "jwt", "session", "signingkey",
]);

export function isProjectMutationId(candidate: unknown): candidate is string {
  return typeof candidate === "string" && MUTATION_ID_PATTERN.test(candidate);
}

export type ProjectMutationStatus =
  | "pending"
  | "running"
  | "succeeded"
  | "failed_retryable"
  | "failed_terminal"
  | "outcome_unknown";

export interface MutationPrincipal {
  type: "master" | "admin" | "project";
  id: string;
}

export interface ProjectMutationResource {
  type: string;
  id: string;
}

export interface ProjectMutationState {
  projectRef: string;
  mutationId: string;
  operation: string;
  resourceKey: string | null;
  requestFingerprint: string;
  principal: MutationPrincipal;
  status: ProjectMutationStatus;
  checkpoint: Record<string, unknown>;
  receipt: Record<string, unknown> | null;
  responseStatus: number | null;
  failureCode: string | null;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  fencingEpoch: number;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface StoredProjectMutationRow {
  project_ref: string;
  mutation_id: string;
  operation: string;
  resource_key: string | null;
  request_fingerprint: string;
  principal_type: MutationPrincipal["type"];
  principal_id: string;
  status: ProjectMutationStatus;
  checkpoint: unknown;
  receipt: unknown;
  response_status: number | null;
  failure_code: string | null;
  lease_owner: string | null;
  lease_token: string | null;
  lease_expires_at: Date | string | null;
  fencing_epoch: number | string;
  recovery_not_before: Date | string | null;
  completed_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface StoredMutationWithLeaseState extends StoredProjectMutationRow {
  lease_active: boolean;
}

interface StoredReconciliationRow extends StoredProjectMutationRow {
  database_now: Date | string;
}

export interface BeginProjectMutationInput {
  projectRef: string;
  mutationId: string;
  operation: string;
  resource?: ProjectMutationResource;
  requestFingerprint: string;
  principal: MutationPrincipal;
}

export type BeginProjectMutationResult =
  | { kind: "started"; mutation: ProjectMutationState }
  | { kind: "replay"; mutation: ProjectMutationState }
  | { kind: "fingerprint_conflict" }
  | { kind: "principal_conflict" }
  | { kind: "resource_busy"; mutationId: string; status: ProjectMutationStatus };

export interface ClaimProjectMutationInput {
  projectRef: string;
  mutationId: string;
  leaseOwner: string;
  leaseToken: string;
  leaseSeconds: number;
}

export type ClaimProjectMutationResult =
  | { kind: "claimed"; mutation: ProjectMutationState }
  | { kind: "busy"; mutation: ProjectMutationState }
  | { kind: "terminal"; mutation: ProjectMutationState }
  | { kind: "not_found" };

export interface MutationLeaseInput {
  projectRef: string;
  mutationId: string;
  leaseToken: string;
  fencingEpoch: number;
}

export interface VerifyProjectMutationLeaseInput extends MutationLeaseInput {}

export type ProjectMutationLeaseExecution<T> =
  | { kind: "executed"; value: T }
  | { kind: "lease_lost" };

export interface CheckpointProjectMutationInput extends MutationLeaseInput {
  checkpoint: Record<string, unknown>;
  leaseSeconds: number;
  recoveryNotBefore?: Date | string;
}

export interface CompleteProjectMutationSuccessInput extends MutationLeaseInput {
  receipt: Record<string, unknown>;
  responseStatus: number;
}

export interface CompleteProjectMutationFailureInput extends MutationLeaseInput {
  status: "failed_retryable" | "failed_terminal" | "outcome_unknown";
  failureCode: string;
  receipt?: Record<string, unknown>;
  responseStatus?: number;
  recoveryNotBefore?: Date | string;
}

export interface ProjectMutationReconciliationEvidence {
  source: string;
  observedAt: string;
  evidenceCode: string;
  evidenceFingerprint: string;
}

export interface ReconcileProjectMutationInput {
  projectRef: string;
  mutationId: string;
  expectedFencingEpoch: number;
  status: "succeeded" | "failed_terminal";
  responseStatus: number | null;
  failureCode?: string | null;
  evidence: ProjectMutationReconciliationEvidence;
}

export type ReconcileProjectMutationResult =
  | { kind: "updated"; mutation: ProjectMutationState }
  | { kind: "not_found" }
  | { kind: "forbidden" }
  | { kind: "invalid_evidence_time" }
  | { kind: "not_reconcilable"; mutation: ProjectMutationState }
  | { kind: "cas_conflict"; mutation: ProjectMutationState };

export interface ClaimRecoverableProjectMutationsInput {
  operations: readonly string[];
  leaseOwner: string;
  leaseSeconds: number;
  limit: number;
}

export interface RecoverableProjectMutationClaim {
  projectRef: string;
  mutationId: string;
  operation: string;
  resourceKey: string | null;
  requestFingerprint: string;
  principal: MutationPrincipal;
  checkpoint: Record<string, unknown>;
  recoveryNotBefore: string;
  leaseToken: string;
  leaseExpiresAt: string;
  fencingEpoch: number;
}

interface StoredRecoverableMutationClaimRow {
  project_ref: string;
  mutation_id: string;
  operation: string;
  resource_key: string | null;
  request_fingerprint: string;
  principal_type: MutationPrincipal["type"];
  principal_id: string;
  checkpoint: unknown;
  recovery_not_before: Date | string;
  lease_token: string;
  lease_expires_at: Date | string;
  fencing_epoch: number | string;
}

const PROJECT_MUTATION_COLUMNS = [
  "project_ref", "mutation_id", "operation", "resource_key", "request_fingerprint",
  "principal_type", "principal_id", "status", "checkpoint", "receipt", "response_status",
  "failure_code", "lease_owner", "lease_token", "lease_expires_at", "fencing_epoch",
  "recovery_not_before", "completed_at", "created_at", "updated_at",
] as const;

const projectMutationColumns = PROJECT_MUTATION_COLUMNS.join(", ");
const qualifiedProjectMutationColumns = PROJECT_MUTATION_COLUMNS
  .map((column) => `mutation.${column}`)
  .join(", ");

function isPlainRecord(candidate: unknown): candidate is Record<string, unknown> {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return false;
  const prototype = Object.getPrototypeOf(candidate);
  return prototype === Object.prototype || prototype === null;
}

function assertCanonicalJsonNode(candidate: unknown, seen: WeakSet<object>, depth: number): void {
  if (candidate === null || typeof candidate === "string" || typeof candidate === "boolean") return;
  if (typeof candidate === "number" && Number.isFinite(candidate)) return;
  if (typeof candidate !== "object" || depth > MAX_JSON_DEPTH) {
    throw new Error("Mutation request must be bounded JSON");
  }
  if (seen.has(candidate)) throw new Error("Mutation request must not contain cycles");
  seen.add(candidate);
  const children = Array.isArray(candidate) ? candidate : isPlainRecord(candidate) ? Object.values(candidate) : null;
  if (!children) throw new Error("Mutation request must contain only JSON objects and arrays");
  for (const child of children) assertCanonicalJsonNode(child, seen, depth + 1);
  seen.delete(candidate);
}

function normalizedProjectionKey(key: string): string {
  return key.replaceAll(/[^a-z0-9]/gi, "").toLowerCase();
}

function sensitiveProjectionKey(key: string): boolean {
  const normalized = normalizedProjectionKey(key);
  return SENSITIVE_PROJECTION_KEYS.has(normalized)
    || normalized.endsWith("password")
    || normalized.endsWith("secret")
    || normalized.endsWith("token")
    || normalized.endsWith("apikey");
}

function assertPublicProjectionKeys(candidate: unknown): void {
  if (Array.isArray(candidate)) {
    for (const entry of candidate) assertPublicProjectionKeys(entry);
    return;
  }
  if (!isPlainRecord(candidate)) return;
  for (const [key, field] of Object.entries(candidate)) {
    if (sensitiveProjectionKey(key)) throw new Error(`Mutation public projection cannot contain '${key}'`);
    assertPublicProjectionKeys(field);
  }
}

export function assertPublicMutationPayload(
  candidate: unknown,
): asserts candidate is Record<string, unknown> {
  if (!isPlainRecord(candidate)) throw new Error("Mutation public projection must be a JSON object");
  assertCanonicalJsonNode(candidate, new WeakSet(), 0);
  assertPublicProjectionKeys(candidate);
  if (new TextEncoder().encode(JSON.stringify(candidate)).byteLength > MAX_PUBLIC_PAYLOAD_BYTES) {
    throw new Error("Mutation public projection exceeds 64 KiB");
  }
}

export function projectMutationFingerprint(normalizedRequest: unknown): string {
  assertCanonicalJsonNode(normalizedRequest, new WeakSet(), 0);
  return stableSha256(normalizedRequest);
}

export function isCanonicalMutationTimestamp(candidate: string): boolean {
  if (!CANONICAL_TIMESTAMP_PATTERN.test(candidate)) return false;
  const milliseconds = Date.parse(candidate);
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === candidate;
}

function canonicalResourceId(resourceId: string): string {
  if (!RESOURCE_ID_PATTERN.test(resourceId) || resourceId.trim() !== resourceId) {
    throw new Error("Mutation resource id is invalid");
  }
  const encoded = Buffer.from(resourceId, "utf8");
  if (encoded.toString("utf8") !== resourceId) {
    throw new Error("Mutation resource id must contain well-formed Unicode");
  }
  if (encoded.byteLength > MAX_RESOURCE_ID_BYTES) {
    throw new Error("Mutation resource id exceeds 128 bytes");
  }
  return encoded.toString("base64url");
}

export function projectMutationResourceKey(resource: ProjectMutationResource): string {
  if (!RESOURCE_TYPE_PATTERN.test(resource.type)) throw new Error("Mutation resource type is invalid");
  return `v1/${resource.type}/${canonicalResourceId(resource.id)}`;
}

function timestamp(value: Date | string | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function storedFencingEpoch(candidate: number | string, minimum: 0 | 1): number {
  const epoch = Number(candidate);
  if (!Number.isSafeInteger(epoch) || epoch < minimum || epoch > MAX_FENCING_EPOCH) {
    throw new Error("Stored mutation fencing epoch is invalid");
  }
  return epoch;
}

function recoveryTimestamp(value: Date | string | undefined): Date | undefined {
  if (value === undefined) return undefined;
  const parsed = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(parsed.getTime())) throw new Error("Mutation recovery timestamp is invalid");
  return parsed;
}

function jsonRecord(value: unknown): Record<string, unknown> {
  const parsed = typeof value === "string" ? JSON.parse(value) as unknown : value;
  if (!isPlainRecord(parsed)) throw new Error("Stored mutation JSON projection is invalid");
  return parsed;
}

function publicJsonRecord(value: unknown): Record<string, unknown> {
  const record = jsonRecord(value);
  assertPublicMutationPayload(record);
  return record;
}

function projectMutationState(row: StoredProjectMutationRow): ProjectMutationState {
  return {
    projectRef: row.project_ref,
    mutationId: row.mutation_id,
    operation: row.operation,
    resourceKey: row.resource_key,
    requestFingerprint: row.request_fingerprint,
    principal: { type: row.principal_type, id: row.principal_id },
    status: row.status,
    checkpoint: publicJsonRecord(row.checkpoint),
    receipt: row.receipt === null ? null : publicJsonRecord(row.receipt),
    responseStatus: row.response_status === null ? null : Number(row.response_status),
    failureCode: row.failure_code,
    leaseOwner: row.lease_owner,
    leaseExpiresAt: timestamp(row.lease_expires_at),
    fencingEpoch: storedFencingEpoch(row.fencing_epoch, 0),
    completedAt: timestamp(row.completed_at),
    createdAt: timestamp(row.created_at)!,
    updatedAt: timestamp(row.updated_at)!,
  };
}

function assertMutationIdentity(projectRef: string, mutationId: string): void {
  if (!/^[A-Za-z0-9_-]{1,20}$/.test(projectRef)) throw new Error("Project ref is invalid");
  if (!isProjectMutationId(mutationId)) throw new Error("mutation_id must be a UUIDv4");
}

function assertLeaseSeconds(leaseSeconds: number): void {
  if (!Number.isSafeInteger(leaseSeconds) || leaseSeconds < 1 || leaseSeconds > 3600) {
    throw new Error("Mutation lease duration must be 1-3600 seconds");
  }
}

function assertMutationPrincipal(principal: MutationPrincipal): void {
  if (!["master", "admin", "project"].includes(principal.type)
    || typeof principal.id !== "string"
    || !PRINCIPAL_ID_PATTERN.test(principal.id)
    || principal.id.trim() !== principal.id) {
    throw new Error("Mutation principal is invalid");
  }
}

function assertBeginInput(input: BeginProjectMutationInput): void {
  assertMutationIdentity(input.projectRef, input.mutationId);
  if (!OPERATION_PATTERN.test(input.operation)) throw new Error("Mutation operation is invalid");
  if (Object.hasOwn(input, "resourceKey")) {
    throw new Error("Mutation resources must use the structured resource contract");
  }
  if (input.resource) projectMutationResourceKey(input.resource);
  if (!FINGERPRINT_PATTERN.test(input.requestFingerprint)) throw new Error("Mutation fingerprint is invalid");
  assertMutationPrincipal(input.principal);
}

async function lockedMutation(
  transaction: SQL,
  projectRef: string,
  mutationId: string,
): Promise<StoredProjectMutationRow | null> {
  const [row] = await transaction`
    SELECT ${sql.unsafe(projectMutationColumns)} FROM project_mutations
    WHERE project_ref = ${projectRef} AND mutation_id = ${mutationId}
    FOR UPDATE
  ` as StoredProjectMutationRow[];
  return row ?? null;
}

async function activeResourceMutation(
  transaction: SQL,
  projectRef: string,
  resourceKey: string,
): Promise<StoredProjectMutationRow | null> {
  const [row] = await transaction`
    SELECT ${sql.unsafe(projectMutationColumns)} FROM project_mutations
    WHERE project_ref = ${projectRef} AND resource_key = ${resourceKey}
      AND status IN ('pending', 'running', 'failed_retryable', 'outcome_unknown')
    FOR UPDATE
  ` as StoredProjectMutationRow[];
  return row ?? null;
}

export async function readActiveProjectMutationForResource(
  projectRef: string,
  resource: ProjectMutationResource,
  database: SQL = sql,
): Promise<ProjectMutationState | null> {
  if (!/^[A-Za-z0-9_-]{1,20}$/.test(projectRef)) throw new Error("Project ref is invalid");
  const resourceKey = projectMutationResourceKey(resource);
  const [row] = await database`
    SELECT ${sql.unsafe(projectMutationColumns)} FROM project_mutations
    WHERE project_ref = ${projectRef} AND resource_key = ${resourceKey}
      AND status IN ('pending', 'running', 'failed_retryable', 'outcome_unknown')
  ` as StoredProjectMutationRow[];
  return row ? projectMutationState(row) : null;
}

function existingMutationResult(
  row: StoredProjectMutationRow,
  input: BeginProjectMutationInput,
  resourceKey: string | null,
): BeginProjectMutationResult {
  if (row.request_fingerprint !== input.requestFingerprint
    || row.operation !== input.operation || row.resource_key !== resourceKey) {
    return { kind: "fingerprint_conflict" };
  }
  if (row.principal_id !== input.principal.id || row.principal_type !== input.principal.type) {
    return { kind: "principal_conflict" };
  }
  return { kind: "replay", mutation: projectMutationState(row) };
}

async function insertProjectMutation(
  transaction: SQL,
  input: BeginProjectMutationInput,
  resourceKey: string | null,
): Promise<StoredProjectMutationRow | null> {
  const [inserted] = await transaction`
    INSERT INTO project_mutations (
      project_ref, mutation_id, operation, resource_key, request_fingerprint,
      principal_type, principal_id
    ) VALUES (
      ${input.projectRef}, ${input.mutationId}, ${input.operation}, ${resourceKey},
      ${input.requestFingerprint}, ${input.principal.type}, ${input.principal.id}
    )
    ON CONFLICT DO NOTHING
    RETURNING ${sql.unsafe(projectMutationColumns)}
  ` as StoredProjectMutationRow[];
  return inserted ?? null;
}

export async function beginProjectMutation(
  transaction: SQL,
  input: BeginProjectMutationInput,
): Promise<BeginProjectMutationResult> {
  const cutoverFlag = process.env["SUPACLOUD_CUTOVER_QUIESCED"]?.trim().toLowerCase();
  if (cutoverFlag === "1" || cutoverFlag === "true") {
    const { AppError } = await import("../utils/errors");
    throw new AppError(
      "Platform is quiesced for planned Rust opsd cutover",
      503,
      "MAINTENANCE_CUTOVER_IN_PROGRESS",
    );
  }
  assertBeginInput(input);
  const resourceKey = input.resource ? projectMutationResourceKey(input.resource) : null;
  const inserted = await insertProjectMutation(transaction, input, resourceKey);
  if (inserted) return { kind: "started", mutation: projectMutationState(inserted) };

  const existing = await lockedMutation(transaction, input.projectRef, input.mutationId);
  if (existing) return existingMutationResult(existing, input, resourceKey);
  if (resourceKey) {
    const blocker = await activeResourceMutation(transaction, input.projectRef, resourceKey);
    if (blocker) return { kind: "resource_busy", mutationId: blocker.mutation_id, status: blocker.status };
  }
  throw new Error("Mutation insert conflicted without a durable conflicting record");
}

function assertClaimInput(input: ClaimProjectMutationInput): void {
  assertMutationIdentity(input.projectRef, input.mutationId);
  if (!LEASE_OWNER_PATTERN.test(input.leaseOwner)) throw new Error("Mutation lease owner is invalid");
  if (!isProjectMutationId(input.leaseToken)) throw new Error("Mutation lease token must be a UUIDv4");
  assertLeaseSeconds(input.leaseSeconds);
}

async function lockedMutationLeaseState(
  transaction: SQL,
  input: ClaimProjectMutationInput,
): Promise<StoredMutationWithLeaseState | null> {
  const [row] = await transaction`
    SELECT ${sql.unsafe(projectMutationColumns)},
      COALESCE(lease_expires_at > clock_timestamp(), false) AS lease_active
    FROM project_mutations
    WHERE project_ref = ${input.projectRef} AND mutation_id = ${input.mutationId}
    FOR UPDATE
  ` as StoredMutationWithLeaseState[];
  return row ?? null;
}

function unclaimedMutationResult(
  row: StoredMutationWithLeaseState,
  input: ClaimProjectMutationInput,
): ClaimProjectMutationResult {
  const mutation = projectMutationState(row);
  if (row.status === "running" && row.lease_active) {
    return row.lease_owner === input.leaseOwner && row.lease_token === input.leaseToken
      ? { kind: "claimed", mutation }
      : { kind: "busy", mutation };
  }
  if (["succeeded", "failed_terminal", "outcome_unknown"].includes(row.status)) {
    return { kind: "terminal", mutation };
  }
  if (Number(row.fencing_epoch) >= MAX_FENCING_EPOCH) {
    throw new Error("Mutation fencing epoch is exhausted");
  }
  throw new Error(`Mutation status '${row.status}' could not be claimed`);
}

export async function claimOrResumeProjectMutation(
  transaction: SQL,
  input: ClaimProjectMutationInput,
): Promise<ClaimProjectMutationResult> {
  assertClaimInput(input);
  const [claimed] = await transaction`
    UPDATE project_mutations
    SET status = 'running', lease_owner = ${input.leaseOwner}, lease_token = ${input.leaseToken},
        lease_expires_at = clock_timestamp() + (${input.leaseSeconds} * INTERVAL '1 second'),
        recovery_not_before = COALESCE(recovery_not_before, clock_timestamp()),
        fencing_epoch = fencing_epoch + 1, completed_at = NULL, updated_at = clock_timestamp()
    WHERE project_ref = ${input.projectRef} AND mutation_id = ${input.mutationId}
      AND fencing_epoch < 9007199254740991
      AND (status IN ('pending', 'failed_retryable')
        OR (status = 'running' AND lease_expires_at <= clock_timestamp()))
    RETURNING ${sql.unsafe(projectMutationColumns)}
  ` as StoredProjectMutationRow[];
  if (claimed) return { kind: "claimed", mutation: projectMutationState(claimed) };
  const current = await lockedMutationLeaseState(transaction, input);
  return current ? unclaimedMutationResult(current, input) : { kind: "not_found" };
}

function assertRecoverableClaimInput(input: ClaimRecoverableProjectMutationsInput): void {
  if (input.operations.length < 1 || input.operations.length > MAX_RECOVERY_OPERATIONS
    || input.operations.some((operation) => !OPERATION_PATTERN.test(operation))) {
    throw new Error("Mutation recovery operations must contain 1-32 exact operation names");
  }
  if (!LEASE_OWNER_PATTERN.test(input.leaseOwner)) throw new Error("Mutation lease owner is invalid");
  assertLeaseSeconds(input.leaseSeconds);
  if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > MAX_RECOVERY_CLAIMS) {
    throw new Error("Mutation recovery claim limit must be 1-100");
  }
}

function recoverableMutationClaim(row: StoredRecoverableMutationClaimRow): RecoverableProjectMutationClaim {
  assertMutationIdentity(row.project_ref, row.mutation_id);
  if (typeof row.operation !== "string" || !OPERATION_PATTERN.test(row.operation)) {
    throw new Error("Stored mutation operation is invalid");
  }
  if (row.resource_key !== null
    && (typeof row.resource_key !== "string" || !RESOURCE_KEY_PATTERN.test(row.resource_key))) {
    throw new Error("Stored mutation resource key is invalid");
  }
  if (typeof row.request_fingerprint !== "string"
    || !FINGERPRINT_PATTERN.test(row.request_fingerprint)) {
    throw new Error("Stored mutation fingerprint is invalid");
  }
  const principal = { type: row.principal_type, id: row.principal_id };
  assertMutationPrincipal(principal);
  if (!isProjectMutationId(row.lease_token)) throw new Error("Stored mutation lease token is invalid");
  const fencingEpoch = storedFencingEpoch(row.fencing_epoch, 1);
  const checkpoint = publicJsonRecord(row.checkpoint);
  return {
    projectRef: row.project_ref, mutationId: row.mutation_id, operation: row.operation,
    resourceKey: row.resource_key, requestFingerprint: row.request_fingerprint,
    principal,
    checkpoint, recoveryNotBefore: timestamp(row.recovery_not_before)!,
    leaseToken: row.lease_token, leaseExpiresAt: timestamp(row.lease_expires_at)!, fencingEpoch,
  };
}

async function claimRecoverableRows(
  transaction: SQL,
  input: ClaimRecoverableProjectMutationsInput,
): Promise<StoredRecoverableMutationClaimRow[]> {
  const operations = transaction.array([...new Set(input.operations)], "TEXT");
  const rows = await transaction`
    WITH candidates AS (
      SELECT project_ref, mutation_id
      FROM project_mutations
      WHERE operation = ANY(${operations})
        AND fencing_epoch < 9007199254740991
        AND recovery_not_before IS NOT NULL
        AND recovery_not_before <= clock_timestamp()
        AND (status = 'failed_retryable'
          OR (status = 'running' AND lease_expires_at <= clock_timestamp()))
      ORDER BY recovery_not_before ASC, updated_at ASC, project_ref ASC, mutation_id ASC
      FOR UPDATE SKIP LOCKED
      LIMIT ${input.limit}
    )
    UPDATE project_mutations AS mutation
    SET status = 'running', lease_owner = ${input.leaseOwner}, lease_token = gen_random_uuid(),
        lease_expires_at = clock_timestamp() + (${input.leaseSeconds} * INTERVAL '1 second'),
        fencing_epoch = mutation.fencing_epoch + 1, completed_at = NULL, updated_at = clock_timestamp()
    FROM candidates
    WHERE mutation.project_ref = candidates.project_ref
      AND mutation.mutation_id = candidates.mutation_id
    RETURNING mutation.project_ref, mutation.mutation_id, mutation.operation, mutation.resource_key,
      mutation.request_fingerprint, mutation.principal_type, mutation.principal_id, mutation.checkpoint,
      mutation.recovery_not_before, mutation.lease_token,
      mutation.lease_expires_at, mutation.fencing_epoch
  ` as StoredRecoverableMutationClaimRow[];
  return rows;
}

export async function claimRecoverableProjectMutations(
  input: ClaimRecoverableProjectMutationsInput,
): Promise<RecoverableProjectMutationClaim[]> {
  assertRecoverableClaimInput(input);
  return sql.begin(async (transaction) => {
    const rows = await claimRecoverableRows(transaction, input);
    return rows.map(recoverableMutationClaim);
  });
}

function assertLeaseInput(input: MutationLeaseInput): void {
  assertMutationIdentity(input.projectRef, input.mutationId);
  if (!isProjectMutationId(input.leaseToken)) throw new Error("Mutation lease token must be a UUIDv4");
  if (!Number.isSafeInteger(input.fencingEpoch) || input.fencingEpoch < 1) {
    throw new Error("Mutation fencing epoch is invalid");
  }
}

export async function checkpointProjectMutation(
  transaction: SQL,
  input: CheckpointProjectMutationInput,
): Promise<"updated" | "lease_lost"> {
  assertLeaseInput(input);
  assertPublicMutationPayload(input.checkpoint);
  assertLeaseSeconds(input.leaseSeconds);
  const recoveryNotBefore = recoveryTimestamp(input.recoveryNotBefore);
  const preserveRecoveryTime = recoveryNotBefore === undefined;
  const [updated] = await transaction`
    UPDATE project_mutations
    SET checkpoint = ${input.checkpoint}::jsonb,
        recovery_not_before = CASE WHEN ${preserveRecoveryTime}
          THEN recovery_not_before ELSE ${recoveryNotBefore ?? null}::timestamptz END,
        lease_expires_at = clock_timestamp() + (${input.leaseSeconds} * INTERVAL '1 second'),
        updated_at = clock_timestamp()
    WHERE project_ref = ${input.projectRef} AND mutation_id = ${input.mutationId}
      AND status = 'running' AND lease_token = ${input.leaseToken}
      AND fencing_epoch = ${input.fencingEpoch}
      AND lease_expires_at > clock_timestamp()
    RETURNING mutation_id
  ` as Array<{ mutation_id: string }>;
  return updated ? "updated" : "lease_lost";
}

export async function withProjectMutationLease<T>(
  transaction: SQL,
  input: VerifyProjectMutationLeaseInput,
  operation: () => Promise<T>,
): Promise<ProjectMutationLeaseExecution<T>> {
  assertLeaseInput(input);
  const [row] = await transaction`
    SELECT mutation_id
    FROM project_mutations
    WHERE project_ref = ${input.projectRef} AND mutation_id = ${input.mutationId}
      AND status = 'running' AND lease_token = ${input.leaseToken}
      AND fencing_epoch = ${input.fencingEpoch}
      AND lease_expires_at > clock_timestamp()
    FOR UPDATE
  ` as Array<{ mutation_id: string }>;
  if (!row) return { kind: "lease_lost" };
  return { kind: "executed", value: await operation() };
}

interface FinishProjectMutationInput extends MutationLeaseInput {
  status: "succeeded" | "failed_retryable" | "failed_terminal" | "outcome_unknown";
  receipt: Record<string, unknown>;
  responseStatus: number | null;
  failureCode: string | null;
  recoveryNotBefore?: Date | null;
}

function validCompletionResponseStatus(
  status: FinishProjectMutationInput["status"],
  responseStatus: number | null,
): boolean {
  if (responseStatus === null) return status !== "succeeded";
  if (!Number.isInteger(responseStatus)) return false;
  return status === "succeeded"
    ? responseStatus >= 200 && responseStatus < 300
    : responseStatus >= 100 && responseStatus <= 599;
}

async function finishProjectMutation(
  transaction: SQL,
  input: FinishProjectMutationInput,
): Promise<"updated" | "lease_lost"> {
  assertLeaseInput(input);
  assertPublicMutationPayload(input.receipt);
  if (!validCompletionResponseStatus(input.status, input.responseStatus)) {
    throw new Error("Mutation response status is invalid");
  }
  const preserveRecoveryTime = input.status === "failed_retryable"
    && input.recoveryNotBefore === undefined;
  const [updated] = await transaction`
    UPDATE project_mutations
    SET status = ${input.status}, receipt = ${input.receipt}::jsonb,
        response_status = ${input.responseStatus}, failure_code = ${input.failureCode},
        lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL,
        recovery_not_before = CASE WHEN ${preserveRecoveryTime}
          THEN recovery_not_before ELSE ${input.recoveryNotBefore ?? null}::timestamptz END,
        completed_at = CASE WHEN ${input.status} IN ('succeeded', 'failed_terminal', 'outcome_unknown')
          THEN clock_timestamp() ELSE NULL END,
        updated_at = clock_timestamp()
    WHERE project_ref = ${input.projectRef} AND mutation_id = ${input.mutationId}
      AND status = 'running' AND lease_token = ${input.leaseToken}
      AND fencing_epoch = ${input.fencingEpoch}
      AND lease_expires_at > clock_timestamp()
    RETURNING mutation_id
  ` as Array<{ mutation_id: string }>;
  return updated ? "updated" : "lease_lost";
}

export async function completeProjectMutationSuccess(
  transaction: SQL,
  input: CompleteProjectMutationSuccessInput,
): Promise<"updated" | "lease_lost"> {
  return finishProjectMutation(transaction, {
    ...input,
    status: "succeeded",
    failureCode: null,
  });
}

export async function completeProjectMutationFailure(
  transaction: SQL,
  input: CompleteProjectMutationFailureInput,
): Promise<"updated" | "lease_lost"> {
  if (!FAILURE_CODE_PATTERN.test(input.failureCode)) throw new Error("Mutation failure code is invalid");
  if (input.status !== "failed_retryable" && input.recoveryNotBefore !== undefined) {
    throw new Error("Only retryable mutation failures may set a recovery timestamp");
  }
  const { recoveryNotBefore: recoveryInput, ...completion } = input;
  const recoveryNotBefore = recoveryTimestamp(recoveryInput);
  return finishProjectMutation(transaction, {
    ...completion,
    ...(recoveryNotBefore === undefined ? {} : { recoveryNotBefore }),
    receipt: input.receipt ?? {},
    responseStatus: input.responseStatus ?? null,
  });
}

function reconciliationReceipt(input: ReconcileProjectMutationInput): Record<string, unknown> {
  const evidence = input.evidence;
  if (!OPERATION_PATTERN.test(evidence.source)) throw new Error("Mutation evidence source is invalid");
  if (!isCanonicalMutationTimestamp(evidence.observedAt)) throw new Error("Mutation evidence timestamp is invalid");
  if (!FAILURE_CODE_PATTERN.test(evidence.evidenceCode)) throw new Error("Mutation evidence code is invalid");
  if (!FINGERPRINT_PATTERN.test(evidence.evidenceFingerprint)) {
    throw new Error("Mutation evidence fingerprint is invalid");
  }
  return {
    reconciliation: {
      source: evidence.source,
      observed_at: evidence.observedAt,
      evidence_code: evidence.evidenceCode,
      evidence_fingerprint: evidence.evidenceFingerprint,
      target_status: input.status,
    },
  };
}

function assertReconciliationInput(input: ReconcileProjectMutationInput): Record<string, unknown> {
  assertMutationIdentity(input.projectRef, input.mutationId);
  if (!Number.isSafeInteger(input.expectedFencingEpoch) || input.expectedFencingEpoch < 1) {
    throw new Error("Mutation reconciliation fencing epoch is invalid");
  }
  if (!validCompletionResponseStatus(input.status, input.responseStatus)) {
    throw new Error("Mutation response status is invalid");
  }
  if (input.status === "succeeded" && input.failureCode != null) {
    throw new Error("Successful mutation reconciliation cannot set a failure code");
  }
  if (input.status === "failed_terminal" && !FAILURE_CODE_PATTERN.test(input.failureCode ?? "")) {
    throw new Error("Terminal mutation reconciliation requires a failure code");
  }
  const receipt = reconciliationReceipt(input);
  assertPublicMutationPayload(receipt);
  return receipt;
}

async function lockedReconciliationMutation(
  transaction: SQL,
  input: ReconcileProjectMutationInput,
): Promise<StoredReconciliationRow | null> {
  const [row] = await transaction`
    SELECT ${sql.unsafe(qualifiedProjectMutationColumns)}, clock_timestamp() AS database_now
    FROM project_mutations AS mutation
    WHERE mutation.project_ref = ${input.projectRef}
      AND mutation.mutation_id = ${input.mutationId}
    FOR UPDATE
  ` as StoredReconciliationRow[];
  return row ?? null;
}

function reconciliationPrecondition(
  row: StoredReconciliationRow | null,
  actor: MutationPrincipal,
  input: ReconcileProjectMutationInput,
): ReconcileProjectMutationResult | null {
  if (!row) return { kind: "not_found" };
  if (row.principal_type !== actor.type || row.principal_id !== actor.id) return { kind: "forbidden" };
  const mutation = projectMutationState(row);
  if (row.status !== "outcome_unknown") return { kind: "not_reconcilable", mutation };
  if (mutation.fencingEpoch !== input.expectedFencingEpoch) return { kind: "cas_conflict", mutation };
  const unknownAt = timestamp(row.completed_at);
  const databaseNow = timestamp(row.database_now);
  if (!unknownAt || !databaseNow) throw new Error("Stored mutation reconciliation timestamps are invalid");
  const observedAt = Date.parse(input.evidence.observedAt);
  if (observedAt < Date.parse(unknownAt)
    || observedAt > Date.parse(databaseNow) + MAX_EVIDENCE_CLOCK_SKEW_MS) {
    return { kind: "invalid_evidence_time" };
  }
  return null;
}

export async function reconcileProjectMutation(
  transaction: SQL,
  actor: MutationPrincipal,
  input: ReconcileProjectMutationInput,
): Promise<ReconcileProjectMutationResult> {
  const receipt = assertReconciliationInput(input);
  const current = await lockedReconciliationMutation(transaction, input);
  const precondition = reconciliationPrecondition(current, actor, input);
  if (precondition) return precondition;
  const [updated] = await transaction`
    UPDATE project_mutations
    SET status = ${input.status}, receipt = ${receipt}::jsonb,
        response_status = ${input.responseStatus}, failure_code = ${input.failureCode ?? null},
        recovery_not_before = NULL, completed_at = clock_timestamp(), updated_at = clock_timestamp()
    WHERE project_ref = ${input.projectRef} AND mutation_id = ${input.mutationId}
      AND principal_type = ${actor.type} AND principal_id = ${actor.id}
      AND status = 'outcome_unknown' AND fencing_epoch = ${input.expectedFencingEpoch}
    RETURNING ${sql.unsafe(projectMutationColumns)}
  ` as StoredProjectMutationRow[];
  if (!updated) throw new Error("Locked mutation reconciliation changed unexpectedly");
  return { kind: "updated", mutation: projectMutationState(updated) };
}

export async function readProjectMutation(input: {
  projectRef: string;
  mutationId: string;
}, database: SQL = sql): Promise<ProjectMutationState | null> {
  assertMutationIdentity(input.projectRef, input.mutationId);
  const [row] = await database`
    SELECT ${sql.unsafe(projectMutationColumns)} FROM project_mutations
    WHERE project_ref = ${input.projectRef} AND mutation_id = ${input.mutationId}
  ` as StoredProjectMutationRow[];
  return row ? projectMutationState(row) : null;
}

export function publicProjectMutation(mutation: ProjectMutationState): Record<string, unknown> {
  return {
    project_ref: mutation.projectRef,
    mutation_id: mutation.mutationId,
    operation: mutation.operation,
    resource_key: mutation.resourceKey,
    request_fingerprint: mutation.requestFingerprint,
    principal: mutation.principal,
    status: mutation.status,
    checkpoint: {},
    receipt: mutation.receipt === null ? null : {},
    response_status: mutation.responseStatus,
    failure_code: mutation.failureCode,
    lease: {
      owner: mutation.leaseOwner,
      expires_at: mutation.leaseExpiresAt,
      fencing_epoch: mutation.fencingEpoch,
    },
    completed_at: mutation.completedAt,
    created_at: mutation.createdAt,
    updated_at: mutation.updatedAt,
  };
}
