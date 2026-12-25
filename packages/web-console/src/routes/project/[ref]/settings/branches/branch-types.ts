export type BranchDataMode = "schema_only" | "full_clone";
export type CloneStrategy = "auto" | "pg_dump" | "zfs_clone" | "juicefs_clone" | "pg18_file_copy";
export type PiiAnonymizeStrategy = "email_hash" | "phone_mask" | "redact" | "nullify";

export interface PreviewPiiColumnRule {
  schema?: string;
  table: string;
  column: string;
  strategy: PiiAnonymizeStrategy;
}

export interface PreviewSeedingConfig {
  enabled: boolean;
  seed_sql?: string;
  anonymize_columns?: PreviewPiiColumnRule[];
}

export interface PitrBranchPlanResponse {
  executed: boolean;
  plan: {
    parent_ref: string;
    parent_db: string;
    branch_name: string;
    target_type: "time" | "lsn" | "name";
    target_value: string;
    pitr_enabled_on_host: boolean;
    stanza: string;
    staging_pgdata_dir: string;
    restore_command: string[];
    dry_run: boolean;
    note: string;
  };
}

export interface Branch {
  ref: string;
  name: string;
  parent_ref: string;
  status: "creating" | "active" | "deleting" | "error";
  created_at: string;
  updated_at?: string;
  data_mode?: BranchDataMode;
  clone_strategy?: string;
  git_branch?: string;
  git_commit?: string;
  pr_number?: number;
  pr_title?: string;
  pr_url?: string;
  pr_comment_url?: string;
  error?: string;
}

export interface AutoBranchingConfig {
  enabled: boolean;
  git_url: string;
  base_branch: string;
  branch_prefix: string;
  exclude_patterns: string[];
  pr_previews_enabled: boolean;
  cleanup_on_pr_close: boolean;
  preview_data_mode: BranchDataMode;
  clone_strategy: CloneStrategy;
  post_pr_comments?: boolean;
  preview_seeding?: PreviewSeedingConfig;
  has_webhook_secret?: boolean;
  has_git_token?: boolean;
}

export interface BranchSchemaDiffReport {
  parent_ref: string;
  branch_ref: string;
  added_tables: string[];
  removed_tables: string[];
  column_changes: Array<{ table: string; column: string; kind: "added" | "removed" | "type_changed"; parent_type?: string; branch_type?: string }>;
  policy_changes: Array<{ table: string; policy: string; kind: "added" | "removed" | "changed"; parent_cmd?: string; branch_cmd?: string }>;
  pending_migrations_count: number;
  safe_to_apply: boolean;
}

export interface PromotionEntry {
  version: string;
  name: string | null;
  checksum: string;
  statement_count: number;
  statements?: string[];
  destructive: boolean;
}

export interface PromotionBlock {
  code: string;
  version: string;
  name: string | null;
  message: string;
}

export interface PromotionPlan {
  mode: "migrations";
  parent_ref: string;
  branch_ref: string;
  safe_to_apply: boolean;
  plan_checksum: string;
  pending: PromotionEntry[];
  applied: PromotionEntry[];
  blocked: PromotionBlock[];
  warnings: string[];
  requires_destructive_confirmation: boolean;
  ignored_branch_data: true;
}

export interface PreviewSummary {
  project_ref: string;
  branch: Branch;
  urls: { api: string; studio: string };
  schema_diff: BranchSchemaDiffReport | null;
  schema_diff_error?: string | null;
  promotion_plan: PromotionPlan | null;
  promotion_plan_error?: string | null;
  pr_comment_ready: boolean;
}
