import {
  canonicalPostrustConfig,
  SHA256_HEX_PATTERN,
} from "./runtime-revision";

const MANAGED_CONFIG_PREFIX = "# Managed by SupaCloud Management API.";
const DB_POOL_LINE_PATTERN = /^(\s*db-pool\s*=\s*)(\d+)(\s*(?:#.*)?)$/gm;
const CONFIG_ASSIGNMENT_PATTERN = /^([a-z][a-z0-9-]*)\s*=\s*(.+)$/;
const CANONICAL_INTEGER_PATTERN = /^[1-9]\d*$/;
const LEGACY_OPTIONAL_CONFIG_KEY = "jwt-aud";
const LEGACY_REQUIRED_CONFIG_KEYS = new Set([
  "db-uri",
  "db-schemas",
  "db-extra-search-path",
  "db-anon-role",
  "jwt-secret",
  "server-port",
  "server-host",
  "admin-server-port",
  "db-pool",
  "db-pool-acquisition-timeout",
  "db-prepared-statements",
  "db-channel-enabled",
  "log-format",
  "log-level",
  "openapi-mode",
  "openapi-server-proxy-uri",
  "db-pre-request",
  "db-max-rows",
  "server-cors-allowed-origins",
  "db-channel",
]);
const LEGACY_DYNAMIC_STRING_KEYS = [
  "db-uri",
  "db-schemas",
  "jwt-secret",
  "openapi-server-proxy-uri",
  "server-cors-allowed-origins",
  LEGACY_OPTIONAL_CONFIG_KEY,
] as const;
const LEGACY_DYNAMIC_BOOLEAN_KEYS = ["db-prepared-statements"] as const;
const LEGACY_STATIC_CONFIG_VALUES = new Map([
  ["db-extra-search-path", '"public, extensions, auth"'],
  ["db-anon-role", '"anon"'],
  ["server-host", '"127.0.0.1"'],
  ["db-channel-enabled", "true"],
  ["log-format", '"json"'],
  ["log-level", '"warn"'],
  ["openapi-mode", '"follow-privileges"'],
  ["db-pre-request", '"public.set_request_context"'],
  ["db-max-rows", "1000"],
]);
export const POSTRUST_POOL_RETRY_BACKOFF_MS = 60 * 60 * 1000;

interface PostrustReconcileRequestBase {
  projectRef: string;
  projectStatus: string;
  desiredState: "running" | "stopped";
  operations: PostrustPoolReconcileOperations;
}

interface PostrustPoolReconcileRequest extends PostrustReconcileRequestBase {
  desiredPool: number;
}

export interface PostrustConfigReconcileRequest extends PostrustReconcileRequestBase {
  desiredContent: string;
  forceRestart?: boolean;
}

export interface PostrustPoolGeneration {
  content: string;
  pointerTarget: string;
  revision: string;
}

export interface PostrustPoolReconcileOperations {
  readCurrentGeneration: () => Promise<PostrustPoolGeneration>;
  candidateGeneration: (content: string) => PostrustPoolGeneration;
  activateCandidate: (
    content: string,
    expectedPreviousPointerTarget: string,
  ) => Promise<PostrustPoolGeneration>;
  currentPointerTarget: () => Promise<string | null>;
  validateGeneration: (generation: PostrustPoolGeneration) => Promise<void>;
  restorePointer: (generation: PostrustPoolGeneration) => Promise<void>;
  restartAndAttest: (expectedRevision: string) => Promise<void>;
}

export type PostrustReconcileRollbackError =
  | "POSTRUST_POOL_UPDATE_ROLLED_BACK"
  | "POSTRUST_CONFIG_UPDATE_ROLLED_BACK";

export type PostrustPoolReconcileResult =
  | { state: "skipped" | "unchanged" | "updated" }
  | {
      state: "rolled_back";
      error: PostrustReconcileRollbackError;
      cause: unknown;
    };

export class PostrustPoolReconcileError extends AggregateError {
  readonly code = "POSTRUST_POOL_ROLLBACK_FAILED";

  constructor(updateError: unknown, rollbackError: unknown) {
    super(
      [updateError, rollbackError],
      "Postrust pool update failed and the previous configuration could not be restored healthy",
    );
    this.name = "PostrustPoolReconcileError";
  }
}

export class PostrustPoolMigrationGate {
  private failedDesiredPool: number | null = null;
  private retryAt = 0;
  private sweepBlocked = false;

  constructor(
    private readonly retryBackoffMs = POSTRUST_POOL_RETRY_BACKOFF_MS,
    private readonly now: () => number = Date.now,
  ) {}

  beginSweep(desiredPool: number): boolean {
    assertDesiredPool(desiredPool);
    if (this.failedDesiredPool !== desiredPool) {
      this.failedDesiredPool = null;
      this.retryAt = 0;
    }
    this.sweepBlocked = this.failedDesiredPool === desiredPool && this.now() < this.retryAt;
    return !this.sweepBlocked;
  }

  recordFailure(desiredPool: number): void {
    assertDesiredPool(desiredPool);
    this.failedDesiredPool = desiredPool;
    this.retryAt = this.now() + this.retryBackoffMs;
    this.sweepBlocked = true;
  }

  canAttempt(): boolean {
    return !this.sweepBlocked;
  }
}

export interface PostrustSpecMigrationTarget {
  desiredPool: number;
  hostSpecSha256: string;
}

export class PostrustSpecMigrationGate {
  private failedSpecKey: string | null = null;
  private retryAt = 0;
  private sweepBlocked = false;

  constructor(
    private readonly retryBackoffMs = POSTRUST_POOL_RETRY_BACKOFF_MS,
    private readonly now: () => number = Date.now,
  ) {}

  private formatSpecKey(target: PostrustSpecMigrationTarget): string {
    assertDesiredPool(target.desiredPool);
    if (!SHA256_HEX_PATTERN.test(target.hostSpecSha256)) {
      throw new Error("Postrust host spec digest must be a 64-character lowercase SHA-256 hex string");
    }
    return `${target.desiredPool}:${target.hostSpecSha256}`;
  }

  beginSweep(target: PostrustSpecMigrationTarget): boolean {
    const specKey = this.formatSpecKey(target);
    if (this.failedSpecKey !== specKey) {
      this.failedSpecKey = null;
      this.retryAt = 0;
    }
    this.sweepBlocked = this.failedSpecKey === specKey && this.now() < this.retryAt;
    return !this.sweepBlocked;
  }

  recordFailure(target: PostrustSpecMigrationTarget): void {
    const specKey = this.formatSpecKey(target);
    this.failedSpecKey = specKey;
    this.retryAt = this.now() + this.retryBackoffMs;
    this.sweepBlocked = true;
  }

  canAttempt(): boolean {
    return !this.sweepBlocked;
  }
}

function assertDesiredPool(desiredPool: number): void {
  if (!Number.isInteger(desiredPool) || desiredPool <= 0) {
    throw new Error("Postrust database pool must be a positive integer");
  }
}

function tomlValueWithoutInlineComment(candidate: string): string {
  let insideString = false;
  let escaped = false;
  for (let index = 0; index < candidate.length; index += 1) {
    const character = candidate[index];
    if (escaped) {
      escaped = false;
    } else if (insideString && character === "\\") {
      escaped = true;
    } else if (character === '"') {
      insideString = !insideString;
    } else if (!insideString && character === "#") {
      return candidate.slice(0, index).trimEnd();
    }
  }
  return candidate;
}

function parseConfigAssignments(content: string): Map<string, string> | null {
  const assignments = new Map<string, string>();
  for (const line of content.split(/\r?\n/).slice(1)) {
    const trimmedLine = line.trim();
    if (!trimmedLine || trimmedLine.startsWith("#")) continue;
    const match = trimmedLine.match(CONFIG_ASSIGNMENT_PATTERN);
    const key = match?.[1];
    const value = match?.[2];
    if (key === undefined || value === undefined || assignments.has(key)) return null;
    assignments.set(key, tomlValueWithoutInlineComment(value.trim()));
  }
  return assignments;
}

function hasCanonicalLegacyKeys(assignments: Map<string, string>): boolean {
  for (const key of LEGACY_REQUIRED_CONFIG_KEYS) {
    if (!assignments.has(key)) return false;
  }
  return [...assignments].every(([key]) =>
    LEGACY_REQUIRED_CONFIG_KEYS.has(key) || key === LEGACY_OPTIONAL_CONFIG_KEY
  );
}

function isCanonicalNonEmptyTomlString(candidate: string): boolean {
  try {
    const parsed = JSON.parse(candidate);
    return typeof parsed === "string"
      && parsed.length > 0
      && JSON.stringify(parsed) === candidate;
  } catch (error: unknown) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

function isCanonicalPositiveSafeInteger(candidate: string): boolean {
  return CANONICAL_INTEGER_PATTERN.test(candidate)
    && Number.isSafeInteger(Number(candidate));
}

function hasCanonicalDynamicValues(assignments: Map<string, string>): boolean {
  const stringsValid = LEGACY_DYNAMIC_STRING_KEYS.every((key) => {
    const candidate = assignments.get(key);
    return candidate === undefined
      ? key === LEGACY_OPTIONAL_CONFIG_KEY
      : isCanonicalNonEmptyTomlString(candidate);
  });
  if (!stringsValid) return false;
  const serverPort = assignments.get("server-port") || "";
  const adminServerPort = assignments.get("admin-server-port") || "";
  const databasePool = assignments.get("db-pool") || "";
  const poolAcquisitionTimeout = assignments.get("db-pool-acquisition-timeout") || "";
  return isCanonicalPositiveSafeInteger(serverPort)
    && Number(serverPort) <= 65535
    && isCanonicalPositiveSafeInteger(adminServerPort)
    && Number(adminServerPort) <= 65535
    && isCanonicalPositiveSafeInteger(databasePool)
    && isCanonicalPositiveSafeInteger(poolAcquisitionTimeout)
    && LEGACY_DYNAMIC_BOOLEAN_KEYS.every((key) => assignments.get(key) === "true" || assignments.get(key) === "false");
}

function hasCanonicalStaticValues(
  assignments: Map<string, string>,
  projectRef: string,
): boolean {
  for (const [key, expected] of LEGACY_STATIC_CONFIG_VALUES) {
    if (assignments.get(key) !== expected) return false;
  }
  return assignments.get("db-channel") === JSON.stringify(`pgrst_${projectRef}`);
}

function isCanonicalLegacyConfig(content: string, projectRef: string): boolean {
  const [header] = content.split(/\r?\n/, 1);
  if (header !== `# Postrust config for tenant: ${projectRef}`) return false;
  const assignments = parseConfigAssignments(content);
  return assignments !== null
    && hasCanonicalLegacyKeys(assignments)
    && hasCanonicalDynamicValues(assignments)
    && hasCanonicalStaticValues(assignments, projectRef);
}

function renderDbPoolMatch(content: string, match: RegExpExecArray, desiredPool: number): string | null {
  if (Number(match[2]) === desiredPool) return null;
  const start = match.index;
  const replacement = `${match[1]}${desiredPool}${match[3]}`;
  return `${content.slice(0, start)}${replacement}${content.slice(start + match[0].length)}`;
}

export function renderManagedPostrustDbPool(
  content: string,
  desiredPool: number,
  projectRef: string,
): string | null {
  assertDesiredPool(desiredPool);
  const managed = content.startsWith(MANAGED_CONFIG_PREFIX);
  if (!managed && !isCanonicalLegacyConfig(content, projectRef)) return null;
  const matches = [...content.matchAll(DB_POOL_LINE_PATTERN)];
  if (matches.length !== 1) {
    if (!managed) return null;
    throw new Error("Managed Postrust config must contain exactly one db-pool setting");
  }
  const match = matches[0];
  if (match === undefined) throw new Error("Postrust db-pool match is missing");
  return renderDbPoolMatch(content, match, desiredPool);
}

function isEligible(request: PostrustReconcileRequestBase): boolean {
  return request.projectStatus === "active" && request.desiredState === "running";
}

function sameGeneration(
  left: PostrustPoolGeneration,
  right: PostrustPoolGeneration,
): boolean {
  return left.pointerTarget === right.pointerTarget && left.revision === right.revision;
}

async function rollBackPoolUpdate(
  request: PostrustReconcileRequestBase,
  original: PostrustPoolGeneration,
  candidate: PostrustPoolGeneration,
  updateError: unknown,
  error: PostrustReconcileRollbackError,
): Promise<PostrustPoolReconcileResult> {
  await request.operations.validateGeneration(original);
  const currentPointerTarget = await request.operations.currentPointerTarget();
  if (currentPointerTarget !== original.pointerTarget
    && currentPointerTarget !== candidate.pointerTarget) {
    throw new Error("Postrust generation changed concurrently during pool rollback");
  }
  if (currentPointerTarget !== original.pointerTarget) {
    await request.operations.restorePointer(original);
  }
  await request.operations.restartAndAttest(original.revision);
  return {
    state: "rolled_back",
    error,
    cause: updateError,
  };
}

async function reconcileManagedPostrustContent(
  request: PostrustReconcileRequestBase,
  candidateContent: string | null | ((original: PostrustPoolGeneration) => string | null),
  rollbackError: PostrustReconcileRollbackError,
  options: { forceRestart?: boolean } = {},
): Promise<PostrustPoolReconcileResult> {
  if (!isEligible(request)) return { state: "skipped" };
  const original = await request.operations.readCurrentGeneration();
  const resolvedCandidateContent = typeof candidateContent === "function"
    ? candidateContent(original)
    : candidateContent;
  const contentUnchanged = resolvedCandidateContent === null
    || canonicalPostrustConfig(resolvedCandidateContent) === original.content;
  if (contentUnchanged) {
    if (!options.forceRestart) {
      return { state: "unchanged" };
    }
    await request.operations.validateGeneration(original);
    const currentPointerTarget = await request.operations.currentPointerTarget();
    if (currentPointerTarget !== original.pointerTarget) {
      throw new Error("Postrust generation changed concurrently before runtime spec restart");
    }
    await request.operations.restartAndAttest(original.revision);
    return { state: "updated" };
  }
  const candidate = request.operations.candidateGeneration(resolvedCandidateContent);
  try {
    const activated = await request.operations.activateCandidate(
      candidate.content,
      original.pointerTarget,
    );
    if (!sameGeneration(activated, candidate)) {
      throw new Error("Activated Postrust generation does not match its candidate");
    }
    await request.operations.restartAndAttest(candidate.revision);
    return { state: "updated" };
  } catch (updateError: unknown) {
    try {
      return await rollBackPoolUpdate(request, original, candidate, updateError, rollbackError);
    } catch (rollbackErrorCause: unknown) {
      throw new PostrustPoolReconcileError(updateError, rollbackErrorCause);
    }
  }
}

export async function reconcileManagedPostrustConfig(
  request: PostrustConfigReconcileRequest,
): Promise<PostrustPoolReconcileResult> {
  return reconcileManagedPostrustContent(
    request,
    request.desiredContent,
    "POSTRUST_CONFIG_UPDATE_ROLLED_BACK",
    request.forceRestart === undefined ? {} : { forceRestart: request.forceRestart },
  );
}

export async function reconcileManagedPostrustPool(
  request: PostrustPoolReconcileRequest,
): Promise<PostrustPoolReconcileResult> {
  return reconcileManagedPostrustContent(
    request,
    (original) => renderManagedPostrustDbPool(
      original.content,
      request.desiredPool,
      request.projectRef,
    ),
    "POSTRUST_POOL_UPDATE_ROLLED_BACK",
  );
}
