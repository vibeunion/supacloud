export interface AuditLogItem {
  id: string;
  project_ref: string | null;
  event_type: string;
  actor_id: string;
  actor_type: string;
  resource_type: string;
  resource_id: string;
  details: Record<string, unknown>;
  method: string;
  path: string;
  status: number | null;
  source: string;
  request_id: string | null;
  previous_hash: string | null;
  event_hash: string | null;
  chain_sequence: number | null;
  created_at: string;
}

export interface AuditIntegritySummary {
  status: "verified" | "mismatch" | "legacy_unverified";
  consistent: boolean;
  reason: string | null;
  total_event_count: number;
  verified_event_count: number;
  checkpoint: {
    project_ref: string;
    last_event_id: string | null;
    last_event_hash: string | null;
    event_count: number;
    updated_at: string;
  } | null;
}

export interface AuditExportRecord {
  id: string;
  format: "jsonl" | "csv";
  status: string;
  row_count: number;
  checksum: string | null;
  checkpoint_hash: string | null;
  created_at: string;
  download_url: string | null;
}

export interface ProjectSecretEntry {
  name: string;
  value: string;
}

export interface GraphqlGovernanceSettings {
  enabled: boolean;
  persistedOnly: boolean;
  allowMutations: boolean;
  maxDepth: number;
  maxFields: number;
  maxComplexity: number;
  maxPageSize: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function str(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function num(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function parseAuditListPayload(value: unknown): {
  items: AuditLogItem[];
  total: number;
  next_cursor: string | null;
} {
  if (!isRecord(value) || !Array.isArray(value.items)) {
    throw new Error("Invalid audit log response");
  }
  const items: AuditLogItem[] = value.items
    .filter(isRecord)
    .map((row) => ({
      id: str(row.id),
      project_ref: typeof row.project_ref === "string" ? row.project_ref : null,
      event_type: str(row.event_type),
      actor_id: str(row.actor_id, "system"),
      actor_type: str(row.actor_type, "system"),
      resource_type: str(row.resource_type, "management_api"),
      resource_id: str(row.resource_id),
      details: isRecord(row.details) ? row.details : {},
      method: str(row.method),
      path: str(row.path),
      status: typeof row.status === "number" ? row.status : null,
      source: str(row.source, "management-api"),
      request_id: typeof row.request_id === "string" ? row.request_id : null,
      previous_hash: typeof row.previous_hash === "string" ? row.previous_hash : null,
      event_hash: typeof row.event_hash === "string" ? row.event_hash : null,
      chain_sequence: typeof row.chain_sequence === "number" ? row.chain_sequence : null,
      created_at: str(row.created_at),
    }))
    .filter((item) => Boolean(item.id));
  return {
    items,
    total: num(value.total, items.length),
    next_cursor: typeof value.next_cursor === "string" ? value.next_cursor : null,
  };
}

export function parseAuditIntegrityPayload(value: unknown): AuditIntegritySummary {
  if (!isRecord(value)) throw new Error("Invalid audit integrity response");
  const status = value.status === "verified" || value.status === "mismatch" || value.status === "legacy_unverified"
    ? value.status
    : "legacy_unverified";
  const cp = isRecord(value.checkpoint)
    ? {
        project_ref: str(value.checkpoint.project_ref),
        last_event_id: typeof value.checkpoint.last_event_id === "string" ? value.checkpoint.last_event_id : null,
        last_event_hash: typeof value.checkpoint.last_event_hash === "string" ? value.checkpoint.last_event_hash : null,
        event_count: num(value.checkpoint.event_count, 0),
        updated_at: str(value.checkpoint.updated_at),
      }
    : null;
  return {
    status,
    consistent: value.consistent === true,
    reason: typeof value.reason === "string" ? value.reason : null,
    total_event_count: num(value.total_event_count, 0),
    verified_event_count: num(value.verified_event_count, 0),
    checkpoint: cp,
  };
}

export function parseAuditExportList(value: unknown): AuditExportRecord[] {
  if (!isRecord(value) || !Array.isArray(value.items)) {
    throw new Error("Invalid audit export list response");
  }
  return value.items
    .filter(isRecord)
    .map((row) => ({
      id: str(row.id),
      format: row.format === "csv" ? ("csv" as const) : ("jsonl" as const),
      status: str(row.status, "completed"),
      row_count: num(row.row_count, 0),
      checksum: typeof row.checksum === "string" ? row.checksum : null,
      checkpoint_hash: typeof row.checkpoint_hash === "string" ? row.checkpoint_hash : null,
      created_at: str(row.created_at),
      download_url: typeof row.download_url === "string"
        ? row.download_url
        : row.status === "completed" && typeof row.project_ref === "string" && typeof row.id === "string"
          ? `/v1/projects/${row.project_ref}/audit/exports/${row.id}/download`
          : null,
    }))
    .filter((row) => Boolean(row.id));
}

export function parseProjectSecretsPayload(value: unknown): ProjectSecretEntry[] {
  if (!Array.isArray(value)) throw new Error("Invalid secrets list response");
  return value
    .filter(isRecord)
    .map((row) => ({
      name: str(row.name),
      value: str(row.value, "********"),
    }))
    .filter((row) => Boolean(row.name));
}

export function parseGraphqlGovernance(value: unknown): GraphqlGovernanceSettings {
  const row = isRecord(value) ? value : {};
  return {
    enabled: row.enabled === true,
    persistedOnly: row.persistedOnly === true,
    allowMutations: row.allowMutations === true,
    maxDepth: Math.max(1, Math.trunc(num(row.maxDepth, 12))),
    maxFields: Math.max(1, Math.trunc(num(row.maxFields, 200))),
    maxComplexity: Math.max(1, Math.trunc(num(row.maxComplexity, 400))),
    maxPageSize: Math.max(1, Math.trunc(num(row.maxPageSize, 1000))),
  };
}

export function shortHash(value: string | null | undefined, keep = 12): string {
  if (!value) return "—";
  return value.length <= keep * 2 ? value : `${value.slice(0, keep)}...${value.slice(-6)}`;
}
