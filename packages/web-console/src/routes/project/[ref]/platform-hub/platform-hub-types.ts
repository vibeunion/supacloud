export type HubTab =
  | "governance"
  | "messaging"
  | "flags"
  | "sinks_ai"
  | "failed_jobs"
  | "runtime_ai"
  | "sync_collab"
  | "inbound_safety";

export type CircuitSnapshot = {
  capability: string;
  state: "closed" | "open" | "half_open";
  consecutive_failures: number;
  opened_at: string | null;
  retry_after_ms: number;
  last_reason: string | null;
};

export type DailyUsageRow = {
  capability: string;
  usage_date: string;
  request_count: number;
  units_consumed: number;
  error_count: number;
};

export type CapabilityRuleEdit = {
  enabled: boolean;
  rpm_limit: string;
  daily_limit: string;
};

export type GovernancePolicy = {
  project_ref: string;
  paused: boolean;
  pause_reason: string | null;
  capabilities: Record<string, { enabled?: boolean; rpm_limit?: number | null; daily_limit?: number | null }>;
  updated_at: string;
};

export type GovernanceOverview = {
  project_ref: string;
  process_role: string;
  policy: GovernancePolicy;
  circuits: CircuitSnapshot[];
  daily_usage: DailyUsageRow[];
  snapshots: Record<string, unknown>;
};

export type FailedJobEntry = {
  subsystem: "media" | "tabular" | "inbound_webhook" | "inbound_email";
  job_id: string;
  status: string;
  summary: string;
  error_message: string | null;
  timestamp: string;
};

export type InboxMessage = {
  id: string;
  channel: string;
  recipient: string;
  subject: string | null;
  body_preview?: string | null;
  created_at: string;
};

export type PushDevice = {
  id: string;
  user_id: string | null;
  platform: string;
  token: string;
  revoked_at: string | null;
  created_at: string;
};

export type FeatureFlagItem = {
  flag_key: string;
  enabled: boolean;
  value_type: "boolean" | "string" | "number" | "json";
  default_value: unknown;
  description: string | null;
  version: number;
};

export type AuditSinkItem = {
  id: string;
  name: string;
  kind: "webhook" | "siem_cef" | "storage_archive";
  destination: string;
  enabled: boolean;
};

export type AiConfigStatus = {
  enabled: boolean;
  default_provider: string;
  default_model: string;
  rpm_limit: number | null;
  daily_token_budget: number | null;
  redact_pii: boolean;
  metering_feature_key: string | null;
  metering_enforce_entitlement: boolean;
};
