//! Canonical idempotent control-plane PostgreSQL 18+ metadata DDL statements.
//!
//! Mirrors `packages/management-api/src/db/{init.ts,platform-v2.ts,*-schema.ts}`.

pub const CORE_CONTROL_PLANE_DDL: &str = r#"
CREATE TABLE IF NOT EXISTS organizations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(100) NOT NULL,
  slug VARCHAR(100) UNIQUE NOT NULL,
  plan VARCHAR(50) NOT NULL DEFAULT 'free',
  owner_id TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS organization_members (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  email VARCHAR(320) NOT NULL,
  role VARCHAR(50) NOT NULL DEFAULT 'member',
  user_id TEXT,
  invited_at TIMESTAMPTZ DEFAULT NOW(),
  joined_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_organization_members_org_email
  ON organization_members (organization_id, lower(email));
CREATE INDEX IF NOT EXISTS idx_organization_members_org
  ON organization_members (organization_id, created_at DESC);

CREATE TABLE IF NOT EXISTS projects (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ref VARCHAR(20) UNIQUE NOT NULL,
  organization_id UUID REFERENCES organizations(id),
  name VARCHAR(100) NOT NULL,
  db_name VARCHAR(63) NOT NULL,
  db_user VARCHAR(63) NOT NULL,
  db_password VARCHAR(100),
  jwt_secret VARCHAR(100),
  anon_key TEXT,
  service_role_key TEXT,
  publishable_key TEXT,
  secret_key_hash VARCHAR(64),
  secret_key_encrypted TEXT,
  s3_bucket VARCHAR(63) NOT NULL,
  s3_access_key VARCHAR(100),
  s3_secret_key VARCHAR(100),
  anon_key_encrypted TEXT,
  anon_key_hash TEXT,
  service_role_key_hash TEXT,
  region VARCHAR(50) DEFAULT 'local',
  status VARCHAR(20) DEFAULT 'creating',
  postrust_desired VARCHAR(20),
  postrust_actual VARCHAR(20),
  postrust_health VARCHAR(20),
  postrust_port INTEGER,
  postrust_last_error TEXT,
  postrust_updated_at TIMESTAMPTZ,
  postrust_last_reconciled_at TIMESTAMPTZ,
  dataplane_desired VARCHAR(20),
  dataplane_actual VARCHAR(20),
  dataplane_health VARCHAR(20),
  dataplane_port INTEGER,
  dataplane_last_error TEXT,
  dataplane_updated_at TIMESTAMPTZ,
  config JSONB DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  deleted_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_projects_ref ON projects(ref);
CREATE INDEX IF NOT EXISTS idx_projects_status ON projects(status);

CREATE TABLE IF NOT EXISTS project_notebooks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref VARCHAR(20) NOT NULL REFERENCES projects(ref) ON DELETE CASCADE,
  owner_principal TEXT NOT NULL,
  name VARCHAR(160) NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  revision BIGINT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (project_ref, owner_principal, name)
);
CREATE INDEX IF NOT EXISTS idx_project_notebooks_project
  ON project_notebooks(project_ref, owner_principal, updated_at DESC);

CREATE TABLE IF NOT EXISTS branch_replacement_journal (
  parent_ref TEXT PRIMARY KEY,
  branch_ref TEXT NOT NULL,
  parent_db TEXT NOT NULL,
  branch_db TEXT NOT NULL,
  temp_db TEXT NOT NULL,
  backup_db TEXT NOT NULL,
  phase TEXT NOT NULL,
  replacement_committed BOOLEAN NOT NULL DEFAULT FALSE,
  recovery_database TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS postgres_major_upgrades (
  id UUID PRIMARY KEY,
  requested_project_ref TEXT NOT NULL REFERENCES projects(ref) ON DELETE RESTRICT,
  scope TEXT NOT NULL DEFAULT 'cluster' CHECK (scope = 'cluster'),
  current_major INTEGER NOT NULL,
  target_major INTEGER NOT NULL,
  status TEXT NOT NULL,
  strategy TEXT NOT NULL DEFAULT 'provider_executor_backup_restore',
  preflight JSONB NOT NULL DEFAULT '{}'::jsonb,
  backup_id TEXT,
  backup_evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
  scope_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  executor_evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
  error_code TEXT,
  error_message TEXT,
  approved_at TIMESTAMPTZ,
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  lease_owner TEXT,
  lease_token UUID,
  lease_expires_at TIMESTAMPTZ,
  heartbeat_at TIMESTAMPTZ,
  fencing_epoch BIGINT NOT NULL DEFAULT 0,
  rollback_requested_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS postgres_major_upgrades_one_active_idx
  ON postgres_major_upgrades(scope)
  WHERE status IN ('draft','preflight_running','awaiting_approval','backup_running','upgrade_running','validating','rollback_running');
CREATE UNIQUE INDEX IF NOT EXISTS postgres_major_upgrades_cluster_fence_v2_idx
  ON postgres_major_upgrades(scope)
  WHERE status IN ('draft','preflight_running','awaiting_approval','backup_running','upgrade_running','validating','rollback_requested','rollback_running','manual_recovery_required');

CREATE TABLE IF NOT EXISTS project_tasks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref VARCHAR(20) REFERENCES projects(ref) ON DELETE CASCADE,
  task_type VARCHAR(50) NOT NULL,
  status VARCHAR(20) DEFAULT 'pending',
  function_slug VARCHAR(255),
  function_version VARCHAR(128),
  payload JSONB DEFAULT '{}'::jsonb,
  result JSONB,
  error TEXT,
  retries INTEGER DEFAULT 0,
  attempt INTEGER DEFAULT 0,
  max_attempts INTEGER DEFAULT 3,
  next_run_at TIMESTAMPTZ DEFAULT NOW(),
  lease_until TIMESTAMPTZ,
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  timeout_sec INTEGER,
  idempotency_key VARCHAR(255),
  trace_id VARCHAR(255),
  cancel_requested_at TIMESTAMPTZ,
  cancellation_reason TEXT,
  correlation_id VARCHAR(255),
  business_task_id VARCHAR(255),
  invoker_user_id UUID,
  auth_authority_ref VARCHAR(20),
  metadata JSONB DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_project_tasks_status ON project_tasks(status);

CREATE TABLE IF NOT EXISTS project_task_attempts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id UUID NOT NULL REFERENCES project_tasks(id) ON DELETE CASCADE,
  project_ref VARCHAR(20) NOT NULL REFERENCES projects(ref) ON DELETE CASCADE,
  attempt_no INTEGER NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'running',
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  duration_ms INTEGER,
  error TEXT,
  response_status INTEGER,
  logs JSONB DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(task_id, attempt_no)
);

CREATE TABLE IF NOT EXISTS platform_settings (
  key VARCHAR(255) PRIMARY KEY,
  value TEXT NOT NULL DEFAULT '',
  description TEXT,
  is_secret BOOLEAN NOT NULL DEFAULT false,
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS project_secrets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref VARCHAR(20) REFERENCES projects(ref) ON DELETE CASCADE,
  name VARCHAR(255) NOT NULL,
  value TEXT NOT NULL,
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(project_ref, name)
);
CREATE INDEX IF NOT EXISTS idx_project_secrets_ref ON project_secrets(project_ref);

CREATE TABLE IF NOT EXISTS deployment_history (
  id TEXT PRIMARY KEY,
  app TEXT NOT NULL,
  tenant TEXT NOT NULL,
  version TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'success',
  deployed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  triggered_by TEXT NOT NULL DEFAULT 'api',
  config JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS system_tus_uploads (
  id VARCHAR(255) PRIMARY KEY,
  ref VARCHAR(50) NOT NULL,
  bucket VARCHAR(63) NOT NULL,
  object_name TEXT NOT NULL,
  content_type VARCHAR(100) NOT NULL,
  total_size BIGINT NOT NULL,
  offset_size BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS system_tus_chunks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  upload_id VARCHAR(255) REFERENCES system_tus_uploads(id) ON DELETE CASCADE,
  chunk_data BYTEA NOT NULL,
  chunk_offset BIGINT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS system_signed_uploads (
  token TEXT PRIMARY KEY,
  ref VARCHAR(50) NOT NULL,
  bucket VARCHAR(63) NOT NULL,
  object_name TEXT NOT NULL,
  upsert BOOLEAN DEFAULT false,
  expires_at BIGINT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref VARCHAR(50),
  actor TEXT NOT NULL DEFAULT 'unknown',
  action TEXT NOT NULL,
  method VARCHAR(16) NOT NULL,
  path TEXT NOT NULL,
  status INTEGER,
  ip_address TEXT,
  user_agent TEXT,
  request_id TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_audit_logs_project_created ON audit_logs(project_ref, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_action_created ON audit_logs(action, created_at DESC);

CREATE TABLE IF NOT EXISTS studio_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  username VARCHAR(320) NOT NULL,
  token_hash TEXT UNIQUE NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  ip_hash TEXT NOT NULL,
  user_agent TEXT NOT NULL DEFAULT '',
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_studio_sessions_expires_at ON studio_sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_studio_sessions_active ON studio_sessions(expires_at) WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS cli_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  username VARCHAR(320) NOT NULL,
  scope VARCHAR(32) NOT NULL CHECK (scope IN ('admin', 'project')),
  project_ref VARCHAR(64),
  label VARCHAR(128) NOT NULL DEFAULT '',
  token_hash TEXT UNIQUE NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  ip_hash TEXT NOT NULL,
  user_agent TEXT NOT NULL DEFAULT '',
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((scope = 'admin' AND project_ref IS NULL) OR (scope = 'project' AND project_ref IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_cli_sessions_expires_at ON cli_sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_cli_sessions_active ON cli_sessions(expires_at) WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS cli_login_codes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code_hash TEXT UNIQUE NOT NULL,
  username VARCHAR(320) NOT NULL,
  scope VARCHAR(32) NOT NULL CHECK (scope IN ('admin', 'project')),
  project_ref VARCHAR(64),
  label VARCHAR(128) NOT NULL DEFAULT '',
  code_challenge TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((scope = 'admin' AND project_ref IS NULL) OR (scope = 'project' AND project_ref IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_cli_login_codes_expires_at ON cli_login_codes(expires_at);

CREATE TABLE IF NOT EXISTS cli_device_codes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  device_code_hash TEXT UNIQUE NOT NULL,
  user_code VARCHAR(16) UNIQUE NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'consumed')),
  username VARCHAR(320),
  scope VARCHAR(32) CHECK (scope IS NULL OR scope IN ('admin', 'project')),
  project_ref VARCHAR(64),
  label VARCHAR(128) NOT NULL DEFAULT '',
  expires_at TIMESTAMPTZ NOT NULL,
  approved_at TIMESTAMPTZ,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_cli_device_codes_expires_at ON cli_device_codes(expires_at);
CREATE INDEX IF NOT EXISTS idx_cli_device_codes_user_code ON cli_device_codes(user_code);
"#;

pub const PLATFORM_V2_AND_DELIVERY_DDL: &str = r#"
CREATE TABLE IF NOT EXISTS diagnostic_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  trigger_source VARCHAR(32) NOT NULL DEFAULT 'manual',
  status VARCHAR(24) NOT NULL DEFAULT 'running',
  summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS diagnostic_results (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id UUID NOT NULL REFERENCES diagnostic_runs(id) ON DELETE CASCADE,
  check_id VARCHAR(128) NOT NULL,
  category VARCHAR(64) NOT NULL,
  severity VARCHAR(24) NOT NULL,
  status VARCHAR(24) NOT NULL,
  message TEXT NOT NULL,
  evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS diagnostic_baselines (
  check_id VARCHAR(128) PRIMARY KEY,
  baseline JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS diagnostic_repair_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  action VARCHAR(128) NOT NULL,
  target VARCHAR(128) NOT NULL,
  actor TEXT NOT NULL DEFAULT 'system',
  status VARCHAR(24) NOT NULL,
  detail JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS project_business_organizations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref VARCHAR(20) NOT NULL REFERENCES projects(ref) ON DELETE CASCADE,
  name VARCHAR(120) NOT NULL,
  slug VARCHAR(120) NOT NULL,
  description TEXT,
  branding JSONB NOT NULL DEFAULT '{}'::jsonb,
  jit_enabled BOOLEAN NOT NULL DEFAULT false,
  jit_domains TEXT[] NOT NULL DEFAULT '{}'::text[],
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(project_ref, slug)
);
CREATE INDEX IF NOT EXISTS project_business_org_project_idx
  ON project_business_organizations(project_ref, created_at DESC);

CREATE TABLE IF NOT EXISTS project_collaborators (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref VARCHAR(20) NOT NULL REFERENCES projects(ref) ON DELETE CASCADE,
  principal_id TEXT NOT NULL,
  email VARCHAR(320),
  role VARCHAR(20) NOT NULL DEFAULT 'member'
    CHECK (role IN ('owner', 'admin', 'member', 'viewer')),
  status VARCHAR(20) NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'suspended')),
  capability_allowlist TEXT[],
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(project_ref, principal_id)
);

CREATE TABLE IF NOT EXISTS project_control_secrets (
  project_ref VARCHAR(20) NOT NULL REFERENCES projects(ref) ON DELETE CASCADE,
  scope VARCHAR(24) NOT NULL
    CONSTRAINT project_control_secrets_scope_check
    CHECK (scope IN ('captcha', 'connector', 'auth-hook', 'sms-provider', 'webhook', 'wrapper', 'notification', 'app-secret')),
  name VARCHAR(128) NOT NULL,
  value_encrypted TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (project_ref, scope, name)
);

CREATE TABLE IF NOT EXISTS secret_encryption_checkpoints (
  scheme VARCHAR(20) NOT NULL,
  key_fingerprint VARCHAR(64) NOT NULL,
  rotated_count INTEGER NOT NULL CHECK (rotated_count >= 0),
  verified_count INTEGER NOT NULL CHECK (verified_count >= 0),
  completed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (scheme, key_fingerprint)
);

CREATE TABLE IF NOT EXISTS platform_schema_migrations (
  migration_key TEXT PRIMARY KEY,
  completed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  details JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE TABLE IF NOT EXISTS project_mutations (
  project_ref VARCHAR(20) NOT NULL REFERENCES projects(ref) ON DELETE CASCADE,
  mutation_id UUID NOT NULL,
  operation VARCHAR(128) NOT NULL,
  resource_key VARCHAR(255),
  request_fingerprint CHAR(64) NOT NULL,
  principal_type VARCHAR(20) NOT NULL CHECK (principal_type IN ('master', 'admin', 'project')),
  principal_id TEXT NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'running', 'succeeded', 'failed_retryable', 'failed_terminal', 'outcome_unknown')),
  checkpoint JSONB NOT NULL DEFAULT '{}'::jsonb,
  receipt JSONB,
  response_status INTEGER,
  failure_code VARCHAR(64),
  lease_owner TEXT,
  lease_token UUID,
  lease_expires_at TIMESTAMPTZ,
  fencing_epoch BIGINT NOT NULL DEFAULT 0 CHECK (fencing_epoch >= 0),
  recovery_not_before TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (project_ref, mutation_id)
);

CREATE TABLE IF NOT EXISTS supaoauth_bff_proof_nonces (
  nonce VARCHAR(128) PRIMARY KEY,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS project_webhooks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref VARCHAR(20) NOT NULL REFERENCES projects(ref) ON DELETE CASCADE,
  name VARCHAR(120) NOT NULL,
  url TEXT NOT NULL,
  events TEXT[] NOT NULL DEFAULT '{}'::text[],
  enabled BOOLEAN NOT NULL DEFAULT true,
  secret_name VARCHAR(128),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS scheduled_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref VARCHAR(20) NOT NULL REFERENCES projects(ref) ON DELETE CASCADE,
  name VARCHAR(120) NOT NULL,
  cron_expr VARCHAR(120) NOT NULL,
  function_slug VARCHAR(255) NOT NULL,
  method VARCHAR(16) NOT NULL DEFAULT 'POST',
  headers JSONB NOT NULL DEFAULT '{}'::jsonb,
  body JSONB,
  enabled BOOLEAN NOT NULL DEFAULT true,
  overlap_policy VARCHAR(24) NOT NULL DEFAULT 'skip',
  execution_budget_ms INTEGER NOT NULL DEFAULT 30000,
  retry_budget INTEGER NOT NULL DEFAULT 0,
  next_fire_at TIMESTAMPTZ,
  last_run_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (project_ref, name)
);

CREATE TABLE IF NOT EXISTS application_capacity_policies (
  project_ref VARCHAR(20) NOT NULL REFERENCES projects(ref) ON DELETE CASCADE,
  application_id VARCHAR(64) NOT NULL,
  environment_id VARCHAR(64) NOT NULL,
  policy JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (project_ref, application_id, environment_id)
);

CREATE TABLE IF NOT EXISTS tenant_capacity_policies (
  project_ref VARCHAR(20) PRIMARY KEY REFERENCES projects(ref) ON DELETE CASCADE,
  policy JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS application_configuration_revisions (
  project_ref VARCHAR(20) NOT NULL REFERENCES projects(ref) ON DELETE CASCADE,
  application_id VARCHAR(64) NOT NULL,
  environment_id VARCHAR(64) NOT NULL,
  configuration_id VARCHAR(64) NOT NULL,
  payload_encrypted TEXT NOT NULL,
  digest VARCHAR(64) NOT NULL,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (project_ref, application_id, environment_id, configuration_id)
);

CREATE TABLE IF NOT EXISTS application_configuration_heads (
  project_ref VARCHAR(20) NOT NULL REFERENCES projects(ref) ON DELETE CASCADE,
  application_id VARCHAR(64) NOT NULL,
  environment_id VARCHAR(64) NOT NULL,
  configuration_id VARCHAR(64) NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (project_ref, application_id, environment_id)
);

CREATE TABLE IF NOT EXISTS application_runtime_allocations (
  project_ref VARCHAR(20) NOT NULL REFERENCES projects(ref) ON DELETE CASCADE,
  application_id VARCHAR(64) NOT NULL,
  environment_id VARCHAR(64) NOT NULL,
  activation_id UUID NOT NULL,
  release_id VARCHAR(64) NOT NULL,
  ports JSONB NOT NULL DEFAULT '{}'::jsonb,
  status VARCHAR(24) NOT NULL DEFAULT 'allocated',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (project_ref, application_id, environment_id, activation_id)
);

CREATE TABLE IF NOT EXISTS workspace_release_approvals (
  approval_id VARCHAR(64) PRIMARY KEY,
  repository_id VARCHAR(64) NOT NULL,
  source_commit VARCHAR(40) NOT NULL,
  environment_id VARCHAR(64) NOT NULL,
  payload JSONB NOT NULL,
  approved_by TEXT NOT NULL,
  approved_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS usage_receipts (
  receipt_id VARCHAR(128) PRIMARY KEY,
  project_ref VARCHAR(20) NOT NULL,
  metric VARCHAR(64) NOT NULL,
  quantity BIGINT NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS usage_counters (
  project_ref VARCHAR(20) NOT NULL,
  metric VARCHAR(64) NOT NULL,
  bucket_start TIMESTAMPTZ NOT NULL,
  total BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (project_ref, metric, bucket_start)
);
"#;

#[cfg(test)]
mod tests {
    use super::*;
    use sqlparser::dialect::PostgreSqlDialect;
    use sqlparser::parser::Parser;

    #[test]
    fn all_embedded_control_plane_ddl_parses_as_valid_postgresql() {
        let dialect = PostgreSqlDialect {};
        let core_stmts =
            Parser::parse_sql(&dialect, CORE_CONTROL_PLANE_DDL).expect("core DDL valid PG SQL");
        assert!(core_stmts.len() >= 25);

        let v2_stmts = Parser::parse_sql(&dialect, PLATFORM_V2_AND_DELIVERY_DDL)
            .expect("platform v2 DDL valid PG SQL");
        assert!(v2_stmts.len() >= 18);
    }
}
