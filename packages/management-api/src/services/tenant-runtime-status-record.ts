import { parsePostrustDesiredState } from "./tenant-runtime-desired-state";
import type { PostrustRuntimeStatus } from "./tenant-runtime.service";

export class InvalidPostrustRuntimeTargetError extends Error {
  constructor() {
    super("Invalid Postrust runtime target");
    this.name = "InvalidPostrustRuntimeTargetError";
  }
}

export function parsePostrustRuntimeTarget(port: unknown, unit: unknown, projectRef: string): { port: number; unit: string } {
  if (typeof projectRef !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(projectRef)
    || typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535
    || typeof unit !== "string" || unit !== `supacloud-postrust@${projectRef}`) {
    throw new InvalidPostrustRuntimeTargetError();
  }
  return { port, unit };
}

export class PostrustObservationConflictError extends Error {
  constructor() {
    super("Project changed while observing Postrust runtime");
    this.name = "PostrustObservationConflictError";
  }
}

export class InvalidPostrustObservationReceiptError extends Error {
  constructor() {
    super("Invalid persisted Postrust observation receipt");
    this.name = "InvalidPostrustObservationReceiptError";
  }
}

export type PostrustObservationWriteReceipt = {
  updatedAt: string;
  lastReconciledAt: string | null;
};

export function parsePostrustObservationReceipt(
  value: unknown,
  projectRef: string,
  expected: Pick<PostrustRuntimeStatus, "desired" | "actual" | "health" | "port" | "last_error">,
): PostrustObservationWriteReceipt {
  try {
    const stored = parsePostrustStatusRecord(value, projectRef);
    if (!value || typeof value !== "object") throw new InvalidPostrustObservationReceiptError();
    const observation = parsePostrustObservation({
      actual: ownValue(value, "postrust_actual"),
      health: ownValue(value, "postrust_health"),
      last_error: ownValue(value, "postrust_last_error"),
    });
    const port = ownValue(value, "postrust_port");
    const updatedAt = timestamp(ownValue(value, "postrust_updated_at"));
    if (ownValue(value, "deleted_at") !== null || ownValue(value, "observation_time_matches") !== true
      || stored.desired !== expected.desired || observation.actual !== expected.actual
      || observation.health !== expected.health || observation.last_error !== expected.last_error
      || typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535
      || port !== expected.port || updatedAt === null) throw new InvalidPostrustObservationReceiptError();
    return { updatedAt, lastReconciledAt: stored.lastReconciledAt };
  } catch {
    throw new InvalidPostrustObservationReceiptError();
  }
}

export class InvalidPostrustObservationError extends Error {
  constructor() {
    super("Invalid Postrust runtime observation");
    this.name = "InvalidPostrustObservationError";
  }
}

export function parsePostrustObservation(value: unknown): Pick<PostrustRuntimeStatus, "actual" | "health" | "last_error"> {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)
      || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
      throw new InvalidPostrustObservationError();
    }
    const actual = ownValue(value, "actual");
    const health = ownValue(value, "health");
    const last_error = ownValue(value, "last_error");
    if ((actual !== "running" && actual !== "stopped" && actual !== "starting" && actual !== "error")
      || (health !== "healthy" && health !== "unhealthy" && health !== "unknown")
      || (last_error !== null && typeof last_error !== "string")
      || (health === "healthy" && (actual !== "running" || last_error !== null))
      || (actual === "stopped" && (health !== "unknown" || last_error !== null))) {
      throw new InvalidPostrustObservationError();
    }
    return { actual, health, last_error };
  } catch {
    throw new InvalidPostrustObservationError();
  }
}

export class InvalidPostrustStatusRecordError extends Error {
  constructor() {
    super("Invalid persisted Postrust status record");
    this.name = "InvalidPostrustStatusRecordError";
  }
}

function ownValue(record: object, key: string): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  if (!property) return undefined;
  if (!("value" in property)) throw new InvalidPostrustStatusRecordError();
  return property.value;
}

function timestamp(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return new Date(Date.prototype.getTime.call(value)).toISOString();
  if (typeof value === "string" && new Date(value).toISOString() === value) return value;
  throw new InvalidPostrustStatusRecordError();
}

export function parsePostrustStatusRecord(value: unknown, projectRef: string) {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)
      || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
      || ownValue(value, "ref") !== projectRef) throw new InvalidPostrustStatusRecordError();
    const desired = parsePostrustDesiredState(value);
    const revision = ownValue(value, "postrust_row_revision");
    if (typeof revision !== "string" || !/^(?:0|[1-9]\d{0,9})$/.test(revision)
      || Number(revision) > 4294967295) throw new InvalidPostrustStatusRecordError();
    const lastError = ownValue(value, "postrust_last_error");
    if (lastError !== undefined && lastError !== null && typeof lastError !== "string") {
      throw new InvalidPostrustStatusRecordError();
    }
    const updatedAt = timestamp(ownValue(value, "postrust_updated_at"));
    const legacyUpdatedAt = timestamp(ownValue(value, "updated_at"));
    const lastReconciledAt = timestamp(ownValue(value, "postrust_last_reconciled_at"));
    return { desired, revision, lastError: lastError ?? null, updatedAt: updatedAt ?? legacyUpdatedAt, lastReconciledAt };
  } catch {
    throw new InvalidPostrustStatusRecordError();
  }
}
