//! Canonical idempotent PostgreSQL 18 schema DDL for `supacloud_meta`.
//!
//! Ported 1:1 from `packages/management-api/src/db/init.ts`, `platform-v2.ts`,
//! `application-*-schema.ts`, `workspace-release-approval-schema.ts`, and `usage-meter-schema.ts`.

pub const CORE_PUBLIC_TABLES: &[&str] = &[
    "organizations",
    "organization_members",
    "projects",
    "project_tasks",
    "platform_settings",
    "project_secrets",
    "deployment_history",
    "system_tus_uploads",
    "system_tus_chunks",
    "system_signed_uploads",
    "audit_logs",
    "studio_sessions",
    "cli_sessions",
    "cli_login_codes",
    "cli_device_codes",
    "project_vertical_configs",
];

pub const AUDIT_CHAIN_SEQUENCE_MIGRATION_KEY: &str = "20260720_audit_chain_sequences_v1";
pub const PROJECT_MUTATION_JOURNAL_MIGRATION_KEY: &str = "20260812_project_mutation_journal_v3";
pub const PROJECT_MUTATION_RECOVERY_CONTRACT_MIGRATION_KEY: &str =
    "20260813_project_mutation_recovery_contract_v4";

pub fn sql_string_literal(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

pub const CORE_DDL_SQL: &str = r#"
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
  db_password_encrypted TEXT,
  jwt_secret VARCHAR(100),
  jwt_secret_encrypted TEXT,
  anon_key TEXT,
  anon_key_encrypted TEXT,
  anon_key_hash TEXT,
  service_role_key TEXT,
  service_role_key_encrypted TEXT,
  service_role_key_hash TEXT,
  publishable_key TEXT,
  secret_key_hash VARCHAR(64),
  secret_key_encrypted TEXT,
  s3_bucket VARCHAR(63) NOT NULL,
  s3_access_key VARCHAR(100),
  s3_secret_key VARCHAR(100),
  s3_secret_key_encrypted TEXT,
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
  preferred_region VARCHAR(64),
  claimed_by VARCHAR(128),
  claimed_region VARCHAR(64),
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
  worker_id VARCHAR(128),
  executed_region VARCHAR(64),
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
  auth_token TEXT,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'writing', 'finalizing', 'complete')),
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
  auth_token TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref VARCHAR(50),
  actor TEXT NOT NULL DEFAULT 'unknown',
  actor_type TEXT NOT NULL DEFAULT 'system',
  source TEXT NOT NULL DEFAULT 'management-api',
  action TEXT NOT NULL,
  method VARCHAR(16) NOT NULL,
  path TEXT NOT NULL,
  status INTEGER,
  ip_address TEXT,
  user_agent TEXT,
  request_id TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  previous_hash TEXT,
  event_hash TEXT,
  chain_sequence BIGINT,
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

CREATE TABLE IF NOT EXISTS project_vertical_configs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref VARCHAR(20) NOT NULL REFERENCES projects(ref) ON DELETE CASCADE,
  domain VARCHAR(64) NOT NULL,
  name VARCHAR(160) NOT NULL DEFAULT '',
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_project_vertical_configs_domain
  ON project_vertical_configs(project_ref, domain, created_at DESC);
"#;

pub struct MigrationStep {
    pub description: &'static str,
    pub statement: &'static str,
    pub swallow_error: bool,
}

pub const MIGRATION_STATEMENTS: &[MigrationStep] = &[
    MigrationStep {
        description: "projects.postrust_runtime_columns",
        swallow_error: false,
        statement: r#"
DO $$
DECLARE
  pair RECORD;
BEGIN
  FOR pair IN
    SELECT * FROM (VALUES
      ('postgrest_desired', 'postrust_desired'),
      ('postgrest_actual', 'postrust_actual'),
      ('postgrest_health', 'postrust_health'),
      ('postgrest_port', 'postrust_port'),
      ('postgrest_last_error', 'postrust_last_error'),
      ('postgrest_updated_at', 'postrust_updated_at'),
      ('postgrest_last_reconciled_at', 'postrust_last_reconciled_at')
    ) AS columns(legacy_name, canonical_name)
  LOOP
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'projects' AND column_name = pair.legacy_name
    ) AND NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'projects' AND column_name = pair.canonical_name
    ) THEN
      EXECUTE format('ALTER TABLE projects RENAME COLUMN %I TO %I', pair.legacy_name, pair.canonical_name);
    END IF;
  END LOOP;
END
$$;
"#,
    },
    MigrationStep {
        description: "projects.config.postrust_settings",
        swallow_error: true,
        statement: "UPDATE projects SET config = jsonb_set(COALESCE(config, '{}'::jsonb) - 'postgrest', '{postrust}', config->'postgrest', true) WHERE config ? 'postgrest' AND NOT config ? 'postrust'",
    },
    MigrationStep {
        description: "projects.config.postrust_port",
        swallow_error: true,
        statement: "UPDATE projects SET config = config || jsonb_build_object('postrust_port', config->'postgrest_port') WHERE config ? 'postgrest_port' AND NOT config ? 'postrust_port'",
    },
    MigrationStep {
        description: "project_secrets.id_uuid",
        swallow_error: false,
        statement: r#"
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'project_secrets'
      AND column_name = 'id' AND data_type <> 'uuid'
  ) THEN
    ALTER TABLE public.project_secrets ADD COLUMN IF NOT EXISTS id_uuid UUID;
    UPDATE public.project_secrets SET id_uuid = gen_random_uuid() WHERE id_uuid IS NULL;
    ALTER TABLE public.project_secrets ALTER COLUMN id_uuid SET DEFAULT gen_random_uuid();
    ALTER TABLE public.project_secrets ALTER COLUMN id_uuid SET NOT NULL;
    ALTER TABLE public.project_secrets DROP CONSTRAINT IF EXISTS project_secrets_pkey;
    ALTER TABLE public.project_secrets DROP COLUMN id;
    ALTER TABLE public.project_secrets RENAME COLUMN id_uuid TO id;
    ALTER TABLE public.project_secrets ADD CONSTRAINT project_secrets_pkey PRIMARY KEY (id);
    DROP SEQUENCE IF EXISTS public.project_secrets_id_seq;
  END IF;
END
$$;
"#,
    },
    MigrationStep {
        description: "organizations_and_projects_columns",
        swallow_error: false,
        statement: r#"
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS plan VARCHAR(50) NOT NULL DEFAULT 'free';
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS owner_id TEXT;
ALTER TABLE system_tus_uploads ADD COLUMN IF NOT EXISTS auth_token TEXT;
ALTER TABLE system_tus_uploads ADD COLUMN IF NOT EXISTS state TEXT NOT NULL DEFAULT 'pending'
  CHECK (state IN ('pending', 'writing', 'finalizing', 'complete'));
ALTER TABLE system_signed_uploads ADD COLUMN IF NOT EXISTS auth_token TEXT;
ALTER TABLE project_secrets ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();
ALTER TABLE projects ADD COLUMN IF NOT EXISTS db_password_encrypted TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS jwt_secret_encrypted TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS service_role_key_encrypted TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS publishable_key TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS secret_key_hash VARCHAR(64);
ALTER TABLE projects ADD COLUMN IF NOT EXISTS secret_key_encrypted TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS s3_secret_key_encrypted TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS anon_key_encrypted TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS anon_key_hash TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS service_role_key_hash TEXT;
ALTER TABLE projects ALTER COLUMN db_password DROP NOT NULL;
ALTER TABLE projects ALTER COLUMN jwt_secret DROP NOT NULL;
ALTER TABLE projects ALTER COLUMN anon_key DROP NOT NULL;
ALTER TABLE projects ALTER COLUMN service_role_key DROP NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_publishable_key ON projects(publishable_key) WHERE publishable_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_secret_key_hash ON projects(secret_key_hash) WHERE secret_key_hash IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_anon_key_hash ON projects(anon_key_hash) WHERE anon_key_hash IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_service_role_key_hash ON projects(service_role_key_hash) WHERE service_role_key_hash IS NOT NULL;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS postrust_desired VARCHAR(20);
ALTER TABLE projects ADD COLUMN IF NOT EXISTS postrust_actual VARCHAR(20);
ALTER TABLE projects ADD COLUMN IF NOT EXISTS postrust_health VARCHAR(20);
ALTER TABLE projects ADD COLUMN IF NOT EXISTS postrust_port INTEGER;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS postrust_last_error TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS postrust_updated_at TIMESTAMPTZ;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS postrust_last_reconciled_at TIMESTAMPTZ;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS dataplane_desired VARCHAR(20);
ALTER TABLE projects ADD COLUMN IF NOT EXISTS dataplane_actual VARCHAR(20);
ALTER TABLE projects ADD COLUMN IF NOT EXISTS dataplane_health VARCHAR(20);
ALTER TABLE projects ADD COLUMN IF NOT EXISTS dataplane_port INTEGER;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS dataplane_last_error TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS dataplane_updated_at TIMESTAMPTZ;
"#,
    },
    MigrationStep {
        description: "project_tasks_and_diagnostics",
        swallow_error: false,
        statement: r#"
ALTER TABLE project_tasks ADD COLUMN IF NOT EXISTS function_slug VARCHAR(255);
ALTER TABLE project_tasks ADD COLUMN IF NOT EXISTS function_version VARCHAR(128);
ALTER TABLE project_tasks ADD COLUMN IF NOT EXISTS payload JSONB DEFAULT '{}'::jsonb;
ALTER TABLE project_tasks ADD COLUMN IF NOT EXISTS result JSONB;
ALTER TABLE project_tasks ADD COLUMN IF NOT EXISTS attempt INTEGER DEFAULT 0;
ALTER TABLE project_tasks ADD COLUMN IF NOT EXISTS max_attempts INTEGER DEFAULT 3;
ALTER TABLE project_tasks ADD COLUMN IF NOT EXISTS next_run_at TIMESTAMPTZ DEFAULT NOW();
ALTER TABLE project_tasks ADD COLUMN IF NOT EXISTS lease_until TIMESTAMPTZ;
ALTER TABLE project_tasks ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ;
ALTER TABLE project_tasks ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ;
ALTER TABLE project_tasks ADD COLUMN IF NOT EXISTS timeout_sec INTEGER;
ALTER TABLE project_tasks ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(255);
ALTER TABLE project_tasks ADD COLUMN IF NOT EXISTS trace_id VARCHAR(255);
ALTER TABLE project_tasks ADD COLUMN IF NOT EXISTS cancel_requested_at TIMESTAMPTZ;
ALTER TABLE project_tasks ADD COLUMN IF NOT EXISTS cancellation_reason TEXT;
ALTER TABLE project_tasks ADD COLUMN IF NOT EXISTS correlation_id VARCHAR(255);
ALTER TABLE project_tasks ADD COLUMN IF NOT EXISTS business_task_id VARCHAR(255);
ALTER TABLE project_tasks ADD COLUMN IF NOT EXISTS invoker_user_id UUID;
ALTER TABLE project_tasks ADD COLUMN IF NOT EXISTS auth_authority_ref VARCHAR(20);
ALTER TABLE project_tasks ADD COLUMN IF NOT EXISTS preferred_region VARCHAR(64);
ALTER TABLE project_tasks ADD COLUMN IF NOT EXISTS claimed_by VARCHAR(128);
ALTER TABLE project_tasks ADD COLUMN IF NOT EXISTS claimed_region VARCHAR(64);
ALTER TABLE project_tasks ADD COLUMN IF NOT EXISTS metadata JSONB DEFAULT '{}'::jsonb;
ALTER TABLE project_task_attempts ADD COLUMN IF NOT EXISTS worker_id VARCHAR(128);
ALTER TABLE project_task_attempts ADD COLUMN IF NOT EXISTS executed_region VARCHAR(64);
UPDATE project_tasks SET next_run_at = COALESCE(next_run_at, created_at, NOW());
UPDATE project_tasks SET max_attempts = COALESCE(max_attempts, 3);
UPDATE project_tasks SET attempt = COALESCE(attempt, retries, 0);
CREATE INDEX IF NOT EXISTS idx_project_tasks_project_status ON project_tasks(project_ref, status);
CREATE INDEX IF NOT EXISTS idx_project_tasks_project_created_desc ON project_tasks(project_ref, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_project_tasks_next_run ON project_tasks(next_run_at);
CREATE INDEX IF NOT EXISTS idx_project_tasks_queue_ready
  ON project_tasks(project_ref, task_type, status, next_run_at, created_at)
  WHERE status IN ('pending', 'retry_scheduled') AND cancel_requested_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_project_tasks_region_queue_ready
  ON project_tasks(task_type, preferred_region, next_run_at, created_at)
  WHERE status IN ('pending', 'retry_scheduled') AND cancel_requested_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_project_tasks_active_lease
  ON project_tasks(project_ref, task_type, status, lease_until)
  WHERE status IN ('leased', 'running');
CREATE INDEX IF NOT EXISTS idx_project_tasks_project_updated_status
  ON project_tasks(project_ref, updated_at DESC, status);
CREATE INDEX IF NOT EXISTS idx_project_tasks_project_function_created
  ON project_tasks(project_ref, function_slug, created_at DESC)
  WHERE function_slug IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_project_tasks_cancel_requested
  ON project_tasks(cancel_requested_at) WHERE cancel_requested_at IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_project_tasks_project_idempotency
  ON project_tasks(project_ref, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE TABLE IF NOT EXISTS diagnostic_runs (
  id TEXT PRIMARY KEY,
  scope VARCHAR(20) NOT NULL,
  project_ref VARCHAR(20),
  status VARCHAR(20) NOT NULL DEFAULT 'running',
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  summary JSONB
);
CREATE INDEX IF NOT EXISTS idx_diagnostic_runs_scope ON diagnostic_runs(scope, started_at DESC);
CREATE TABLE IF NOT EXISTS diagnostic_results (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES diagnostic_runs(id) ON DELETE CASCADE,
  check_id TEXT NOT NULL,
  status VARCHAR(20) NOT NULL,
  message TEXT NOT NULL,
  detail TEXT,
  repair_preview TEXT,
  repair_command TEXT,
  metadata JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_diagnostic_results_run ON diagnostic_results(run_id);
CREATE TABLE IF NOT EXISTS diagnostic_baselines (
  check_id TEXT NOT NULL,
  scope VARCHAR(20) NOT NULL,
  project_ref VARCHAR(20) NOT NULL DEFAULT '',
  expected_status VARCHAR(20),
  expected_hash TEXT,
  snapshot_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (check_id, scope, project_ref)
);
CREATE TABLE IF NOT EXISTS diagnostic_repair_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  result_id TEXT NOT NULL,
  check_id TEXT NOT NULL,
  success BOOLEAN NOT NULL,
  message TEXT NOT NULL,
  applied_command TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_diagnostic_repair_logs_result ON diagnostic_repair_logs(result_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_project_task_attempts_task ON project_task_attempts(task_id, attempt_no DESC);
CREATE INDEX IF NOT EXISTS idx_project_task_attempts_project ON project_task_attempts(project_ref, created_at DESC);
"#,
    },
];

pub fn render_platform_v2_sql(auth_runtime_owner_ref: Option<&str>) -> Result<String, String> {
    let trimmed = auth_runtime_owner_ref.unwrap_or("").trim();
    let (backfill_expr, constant_expr) = if trimmed.is_empty() {
        ("project_ref".to_owned(), "NULL".to_owned())
    } else {
        if trimmed.len() > 20
            || !trimmed
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        {
            return Err("SUPACLOUD_AUTH_RUNTIME_OWNER_REF must be a valid project ref".to_owned());
        }
        let lit = sql_string_literal(trimmed);
        (
            format!(
                "CASE WHEN status IN ('pending', 'leased', 'running', 'retry_scheduled') THEN {lit} ELSE project_ref END"
            ),
            lit,
        )
    };

    Ok(PLATFORM_V2_TEMPLATE_SQL
        .replace("__AUTH_AUTHORITY_CONSTANT__", &constant_expr)
        .replace("__AUTH_AUTHORITY_BACKFILL__", &backfill_expr))
}

const PLATFORM_V2_TEMPLATE_SQL: &str = r#"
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

CREATE TABLE IF NOT EXISTS project_business_organization_members (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES project_business_organizations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  role VARCHAR(50) NOT NULL DEFAULT 'member',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(organization_id, user_id)
);

CREATE TABLE IF NOT EXISTS project_business_organization_invitations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES project_business_organizations(id) ON DELETE CASCADE,
  email VARCHAR(320) NOT NULL,
  role VARCHAR(50) NOT NULL DEFAULT 'member',
  token_hash VARCHAR(64) NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'accepted', 'revoked', 'expired')),
  invited_by TEXT,
  accepted_user_id TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  accepted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS project_business_organization_applications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES project_business_organizations(id) ON DELETE CASCADE,
  application_id TEXT NOT NULL,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(organization_id, application_id)
);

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

CREATE TABLE IF NOT EXISTS organization_teams (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name VARCHAR(100) NOT NULL,
  slug VARCHAR(100) NOT NULL,
  description TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, slug)
);

CREATE TABLE IF NOT EXISTS organization_team_members (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id UUID NOT NULL REFERENCES organization_teams(id) ON DELETE CASCADE,
  member_id UUID NOT NULL REFERENCES organization_members(id) ON DELETE CASCADE,
  role VARCHAR(20) NOT NULL DEFAULT 'member' CHECK (role IN ('maintainer', 'member')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (team_id, member_id)
);

CREATE TABLE IF NOT EXISTS organization_team_project_grants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id UUID NOT NULL REFERENCES organization_teams(id) ON DELETE CASCADE,
  project_ref VARCHAR(20) NOT NULL REFERENCES projects(ref) ON DELETE CASCADE,
  role VARCHAR(20) NOT NULL CHECK (role IN ('admin', 'member', 'viewer')),
  capability_allowlist TEXT[],
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (team_id, project_ref)
);

CREATE TABLE IF NOT EXISTS project_collaborator_invitations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref VARCHAR(20) NOT NULL REFERENCES projects(ref) ON DELETE CASCADE,
  email VARCHAR(320) NOT NULL,
  role VARCHAR(20) NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member', 'viewer')),
  token_hash VARCHAR(64) NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'accepted', 'revoked', 'expired')),
  invited_by TEXT,
  accepted_principal_id TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  accepted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS project_control_secrets (
  project_ref VARCHAR(20) NOT NULL REFERENCES projects(ref) ON DELETE CASCADE,
  scope VARCHAR(24) NOT NULL
    CONSTRAINT project_control_secrets_scope_check
    CHECK (scope IN ('captcha', 'connector', 'auth-hook', 'sms-provider', 'webhook', 'wrapper', 'notification', 'app-secret', 'oauth-provider', 'storage-s3')),
  name VARCHAR(128) NOT NULL,
  value_encrypted TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (project_ref, scope, name)
);

CREATE TABLE IF NOT EXISTS kms_keys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref VARCHAR(50),
  key_id TEXT NOT NULL,
  key_version INTEGER NOT NULL DEFAULT 1,
  provider VARCHAR(32) NOT NULL DEFAULT 'local' CHECK (provider IN ('local', 'external-http')),
  purpose VARCHAR(32) NOT NULL DEFAULT 'envelope' CHECK (purpose IN ('envelope', 'signing')),
  status VARCHAR(24) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'rotating', 'retired', 'disabled')),
  fingerprint TEXT NOT NULL,
  rotated_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (key_id, key_version)
);

CREATE TABLE IF NOT EXISTS kms_audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref VARCHAR(50),
  operation VARCHAR(24) NOT NULL CHECK (operation IN ('encrypt', 'decrypt', 'rewrap', 'rotate_key', 'register_key')),
  key_id TEXT NOT NULL,
  key_version INTEGER NOT NULL,
  provider VARCHAR(32) NOT NULL,
  scope TEXT,
  secret_name TEXT,
  actor TEXT NOT NULL DEFAULT 'system',
  status VARCHAR(16) NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'error')),
  error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS project_egress_policies (
  project_ref VARCHAR(50) PRIMARY KEY,
  policy JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS project_egress_audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref VARCHAR(50) NOT NULL,
  channel VARCHAR(32) NOT NULL,
  method VARCHAR(16) NOT NULL,
  target_host TEXT NOT NULL,
  target_port INTEGER,
  resolved_ip TEXT,
  decision VARCHAR(16) NOT NULL CHECK (decision IN ('allowed', 'blocked')),
  block_reason TEXT,
  http_status INTEGER,
  response_bytes INTEGER,
  duration_ms INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS project_error_groups (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref VARCHAR(50) NOT NULL,
  fingerprint VARCHAR(64) NOT NULL,
  source VARCHAR(32) NOT NULL DEFAULT 'edge_function',
  service TEXT NOT NULL DEFAULT 'functions',
  error_type TEXT NOT NULL DEFAULT 'Error',
  title TEXT NOT NULL,
  culprit TEXT,
  status VARCHAR(24) NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'ignored')),
  level VARCHAR(16) NOT NULL DEFAULT 'error' CHECK (level IN ('fatal', 'error', 'warning')),
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  first_release TEXT,
  last_release TEXT,
  resolved_release TEXT,
  event_count INTEGER NOT NULL DEFAULT 1,
  affected_users_count INTEGER NOT NULL DEFAULT 0,
  sample_trace_id TEXT,
  sample_stack TEXT,
  resolved_at TIMESTAMPTZ,
  resolved_by TEXT,
  last_alerted_at TIMESTAMPTZ,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (project_ref, fingerprint)
);

CREATE TABLE IF NOT EXISTS project_error_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref VARCHAR(50) NOT NULL,
  group_id UUID NOT NULL REFERENCES project_error_groups(id) ON DELETE CASCADE,
  trace_id TEXT,
  request_id TEXT,
  release TEXT,
  environment TEXT,
  source VARCHAR(32) NOT NULL,
  service TEXT NOT NULL,
  level VARCHAR(16) NOT NULL DEFAULT 'error',
  error_type TEXT NOT NULL,
  message TEXT NOT NULL,
  stack_frames JSONB NOT NULL DEFAULT '[]'::jsonb,
  tags JSONB NOT NULL DEFAULT '{}'::jsonb,
  context JSONB NOT NULL DEFAULT '{}'::jsonb,
  user_hash VARCHAR(64),
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS project_error_alert_receipts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref VARCHAR(50) NOT NULL,
  group_id UUID NOT NULL REFERENCES project_error_groups(id) ON DELETE CASCADE,
  channel VARCHAR(32) NOT NULL DEFAULT 'webhook',
  target TEXT NOT NULL,
  status VARCHAR(16) NOT NULL CHECK (status IN ('sent', 'failed', 'suppressed')),
  http_status INTEGER,
  error TEXT,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS storage_postprocess_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref VARCHAR(50) NOT NULL,
  bucket_id TEXT NOT NULL,
  object_path TEXT NOT NULL,
  object_version TEXT,
  status VARCHAR(24) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'completed', 'quarantined', 'failed')),
  security_status VARCHAR(24) NOT NULL DEFAULT 'pending'
    CHECK (security_status IN ('pending', 'clean', 'quarantined', 'rejected')),
  declared_mime TEXT,
  detected_mime TEXT,
  sha256 TEXT,
  size_bytes BIGINT,
  scan_result JSONB NOT NULL DEFAULT '{}'::jsonb,
  sidecars JSONB NOT NULL DEFAULT '[]'::jsonb,
  media_metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  artifact_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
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
  operation VARCHAR(128) NOT NULL CHECK (operation ~ '^[a-z0-9][a-z0-9._:-]{0,127}$'),
  resource_key VARCHAR(255),
  request_fingerprint CHAR(64) NOT NULL CHECK (request_fingerprint ~ '^[0-9a-f]{64}$'),
  principal_type VARCHAR(20) NOT NULL CHECK (principal_type IN ('master', 'admin', 'project')),
  principal_id TEXT NOT NULL CHECK (char_length(principal_id) BETWEEN 1 AND 320 AND principal_id !~ '[[:cntrl:]]'),
  status VARCHAR(24) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'running', 'succeeded', 'failed_retryable', 'failed_terminal', 'outcome_unknown')),
  checkpoint JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(checkpoint) = 'object'),
  receipt JSONB CHECK (receipt IS NULL OR jsonb_typeof(receipt) = 'object'),
  response_status INTEGER CHECK (response_status BETWEEN 100 AND 599),
  failure_code VARCHAR(64) CHECK (failure_code IS NULL OR failure_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  lease_owner TEXT CHECK (lease_owner IS NULL OR lease_owner ~ '^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,254}$'),
  lease_token UUID,
  lease_expires_at TIMESTAMPTZ,
  fencing_epoch BIGINT NOT NULL DEFAULT 0 CHECK (fencing_epoch >= 0 AND fencing_epoch <= 9007199254740991),
  recovery_not_before TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (project_ref, mutation_id)
);

CREATE TABLE IF NOT EXISTS tenant_compat_telemetry_hourly (
  project_ref VARCHAR(32) NOT NULL,
  signal VARCHAR(64) NOT NULL CHECK (signal IN (
    'legacy_header_x_project_ref_only',
    'loopback_x_project_ref_only',
    'legacy_jwt_api_key',
    'legacy_mgmt_database_sql',
    'legacy_mgmt_unscoped_storage'
  )),
  plane VARCHAR(32) NOT NULL,
  bucket_hour TIMESTAMPTZ NOT NULL,
  request_count BIGINT NOT NULL DEFAULT 0 CHECK (request_count >= 0),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (project_ref, signal, plane, bucket_hour)
);
CREATE INDEX IF NOT EXISTS idx_tenant_compat_telemetry_bucket_hour
  ON tenant_compat_telemetry_hourly (bucket_hour DESC, project_ref);

CREATE TABLE IF NOT EXISTS supaoauth_bff_proof_nonces (
  nonce VARCHAR(128) PRIMARY KEY,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS project_user_deletion_fences (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref VARCHAR(20) NOT NULL REFERENCES projects(ref) ON DELETE CASCADE,
  user_id UUID NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'requested'
    CHECK (status IN ('requested', 'deleting', 'deleted', 'failed')),
  should_soft_delete BOOLEAN NOT NULL DEFAULT false,
  request_id TEXT NOT NULL,
  operation_id UUID NOT NULL DEFAULT gen_random_uuid(),
  operation_expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '5 minutes'),
  last_error TEXT,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deletion_started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(project_ref, user_id)
);

UPDATE project_tasks SET payload = COALESCE(payload, '{}'::jsonb) WHERE payload IS NULL;
UPDATE project_tasks SET auth_authority_ref = __AUTH_AUTHORITY_BACKFILL__ WHERE auth_authority_ref IS NULL;

CREATE TABLE IF NOT EXISTS project_webhooks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref VARCHAR(20) NOT NULL REFERENCES projects(ref) ON DELETE CASCADE,
  legacy_id TEXT,
  url TEXT NOT NULL,
  events TEXT[] NOT NULL,
  secret_encrypted TEXT,
  previous_secret_encrypted TEXT,
  secret_version INTEGER NOT NULL DEFAULT 1,
  enabled BOOLEAN NOT NULL DEFAULT true,
  api_version VARCHAR(20) NOT NULL DEFAULT '2026-07-01',
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ,
  UNIQUE(project_ref, legacy_id)
);

CREATE TABLE IF NOT EXISTS scheduled_function_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref VARCHAR(20) NOT NULL REFERENCES projects(ref) ON DELETE CASCADE,
  schedule_id UUID NOT NULL,
  schedule_name TEXT NOT NULL,
  scheduled_for TIMESTAMPTZ NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'running', 'succeeded', 'retry_scheduled', 'dead_lettered', 'skipped')),
  attempt INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  locked_at TIMESTAMPTZ,
  locked_by TEXT,
  http_status INTEGER,
  error TEXT,
  trigger_source VARCHAR(24) NOT NULL DEFAULT 'schedule',
  lease_until TIMESTAMPTZ,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  misfire_delay_ms INTEGER,
  error_class VARCHAR(32),
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(project_ref, schedule_id, scheduled_for)
);

CREATE TABLE IF NOT EXISTS scheduled_jobs (
  project_ref VARCHAR(20) NOT NULL REFERENCES projects(ref) ON DELETE CASCADE,
  schedule_id UUID NOT NULL,
  schedule_name TEXT NOT NULL,
  cron TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT true,
  next_run_at TIMESTAMPTZ NOT NULL,
  kind VARCHAR(16) NOT NULL DEFAULT 'cron',
  timezone TEXT NOT NULL DEFAULT 'UTC',
  misfire_policy VARCHAR(16) NOT NULL DEFAULT 'fire_once',
  misfire_grace_seconds INTEGER NOT NULL DEFAULT 300,
  max_catch_up INTEGER NOT NULL DEFAULT 5,
  idempotency_key TEXT,
  slug TEXT,
  method VARCHAR(10),
  body TEXT,
  headers JSONB,
  run_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  claim_lease_until TIMESTAMPTZ,
  claimed_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (project_ref, schedule_id)
);

CREATE TABLE IF NOT EXISTS webhook_outbox (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref VARCHAR(20) NOT NULL REFERENCES projects(ref) ON DELETE CASCADE,
  webhook_id UUID NOT NULL REFERENCES project_webhooks(id) ON DELETE CASCADE,
  event_id UUID NOT NULL DEFAULT gen_random_uuid(),
  event_type TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  api_version VARCHAR(20) NOT NULL DEFAULT '2026-07-01',
  idempotency_key TEXT,
  status VARCHAR(24) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'delivering', 'retry_scheduled', 'delivered', 'dead_lettered', 'cancelled')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  locked_at TIMESTAMPTZ,
  last_error TEXT,
  replay_of_delivery_id UUID,
  replay_request_body TEXT,
  replay_signature_timestamp TEXT,
  replay_secret_version INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  outbox_id UUID NOT NULL REFERENCES webhook_outbox(id) ON DELETE CASCADE,
  project_ref VARCHAR(20) NOT NULL REFERENCES projects(ref) ON DELETE CASCADE,
  webhook_id UUID NOT NULL REFERENCES project_webhooks(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL,
  status VARCHAR(24) NOT NULL CHECK (status IN ('delivered', 'failed', 'dead_lettered')),
  status_code INTEGER,
  error TEXT,
  response_preview TEXT,
  request_bytes INTEGER,
  request_body TEXT,
  signature_timestamp TEXT,
  request_api_version VARCHAR(20),
  signature_version VARCHAR(20) NOT NULL DEFAULT 'v1',
  secret_version INTEGER NOT NULL DEFAULT 1,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(outbox_id, attempt)
);

ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'management-api';
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS actor_type TEXT NOT NULL DEFAULT 'system';
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS previous_hash TEXT;
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS event_hash TEXT;
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS chain_sequence BIGINT;

CREATE TABLE IF NOT EXISTS audit_log_checkpoints (
  project_ref VARCHAR(50) PRIMARY KEY,
  last_event_id UUID,
  last_event_hash TEXT,
  event_count BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS audit_exports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref VARCHAR(50) NOT NULL,
  actor TEXT NOT NULL,
  format VARCHAR(16) NOT NULL DEFAULT 'jsonl' CHECK (format IN ('jsonl', 'csv')),
  filters JSONB NOT NULL DEFAULT '{}'::jsonb,
  status VARCHAR(16) NOT NULL DEFAULT 'completed'
    CHECK (status IN ('pending', 'completed', 'failed', 'expired')),
  row_count INTEGER NOT NULL DEFAULT 0,
  checksum TEXT,
  checkpoint_hash TEXT,
  content TEXT,
  error TEXT,
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '1 hour'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE OR REPLACE FUNCTION prevent_audit_log_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs is append-only';
END;
$$ LANGUAGE plpgsql;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'audit_logs'::regclass
      AND tgname = 'audit_logs_append_only'
      AND NOT tgisinternal
  ) THEN
    CREATE TRIGGER audit_logs_append_only
      BEFORE UPDATE OR DELETE ON audit_logs
      FOR EACH ROW EXECUTE FUNCTION prevent_audit_log_mutation();
  END IF;
  -- Ensure existing control-plane databases accept oauth-provider and storage-s3 scopes
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'project_control_secrets'
  ) THEN
    ALTER TABLE public.project_control_secrets DROP CONSTRAINT IF EXISTS project_control_secrets_scope_check;
    ALTER TABLE public.project_control_secrets ADD CONSTRAINT project_control_secrets_scope_check
      CHECK (scope IN ('captcha', 'connector', 'auth-hook', 'sms-provider', 'webhook', 'wrapper', 'notification', 'app-secret', 'oauth-provider', 'storage-s3'));
  END IF;
  -- Reference configured authority constant cleanly so PL/pgSQL helper stays parity-aligned
  PERFORM __AUTH_AUTHORITY_CONSTANT__::text;
END;
$$;
"#;

pub const APPLICATION_SUBSCHEMAS_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS application_configuration_revisions (
  project_ref varchar(20) NOT NULL REFERENCES projects(ref) ON DELETE CASCADE,
  application_id varchar(64) NOT NULL,
  environment_id varchar(64) NOT NULL,
  configuration_id uuid NOT NULL,
  previous_configuration_id uuid,
  request_fingerprint char(64) NOT NULL,
  encrypted_configuration text NOT NULL,
  public_configuration jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (project_ref, application_id, environment_id, configuration_id)
);
CREATE TABLE IF NOT EXISTS application_configuration_heads (
  project_ref varchar(20) NOT NULL,
  application_id varchar(64) NOT NULL,
  environment_id varchar(64) NOT NULL,
  configuration_id uuid NOT NULL,
  PRIMARY KEY (project_ref, application_id, environment_id),
  FOREIGN KEY (project_ref, application_id, environment_id, configuration_id)
    REFERENCES application_configuration_revisions
      (project_ref, application_id, environment_id, configuration_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS workspace_release_approvals (
  approval_id char(64) PRIMARY KEY,
  project_ref varchar(20) NOT NULL REFERENCES projects(ref) ON DELETE CASCADE,
  repository_id char(64) NOT NULL,
  repository varchar(200) NOT NULL,
  application_id varchar(64) NOT NULL,
  environment_id varchar(64) NOT NULL,
  release_id char(64) NOT NULL,
  manifest_sha256 char(64) NOT NULL,
  config_digest char(64) NOT NULL,
  source_revision varchar(64) NOT NULL,
  workspace_plan_sha256 char(64) NOT NULL,
  actor varchar(256) NOT NULL,
  created_at timestamptz NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS workspace_release_approvals_identity
  ON workspace_release_approvals (
    project_ref, repository_id, application_id, environment_id, release_id,
    manifest_sha256, config_digest, source_revision, workspace_plan_sha256
  );

CREATE TABLE IF NOT EXISTS application_runtime_allocations (
  project_ref varchar(20) NOT NULL,
  activation_id uuid NOT NULL,
  configuration_id uuid NOT NULL,
  request_fingerprint char(64) NOT NULL,
  runtime jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  retired_at timestamptz,
  retirement_fingerprint char(64),
  PRIMARY KEY (project_ref, activation_id)
);
CREATE TABLE IF NOT EXISTS application_runtime_ports (
  port integer PRIMARY KEY CHECK (port >= 1024 AND port <= 65535),
  project_ref varchar(20) NOT NULL,
  activation_id uuid NOT NULL,
  target varchar(63) NOT NULL,
  UNIQUE (project_ref, activation_id, target),
  FOREIGN KEY (project_ref, activation_id)
    REFERENCES application_runtime_allocations (project_ref, activation_id)
);

CREATE TABLE IF NOT EXISTS application_capacity_policies (
  project_ref varchar(20) PRIMARY KEY REFERENCES projects(ref) ON DELETE CASCADE,
  budget jsonb NOT NULL CHECK (jsonb_typeof(budget) = 'object'),
  updated_by text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE IF NOT EXISTS application_capacity_history (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_ref varchar(20) NOT NULL REFERENCES projects(ref) ON DELETE CASCADE,
  generated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  budget jsonb CHECK (budget IS NULL OR jsonb_typeof(budget) = 'object'),
  usage jsonb NOT NULL CHECK (jsonb_typeof(usage) = 'object'),
  pressure varchar(16) NOT NULL CHECK (pressure IN ('unknown', 'normal', 'elevated', 'exhausted')),
  active_allocations integer NOT NULL CHECK (active_allocations >= 0),
  active_ports integer NOT NULL CHECK (active_ports >= 0)
);
CREATE TABLE IF NOT EXISTS tenant_capacity_policies (
  project_ref varchar(20) PRIMARY KEY REFERENCES projects(ref) ON DELETE CASCADE,
  budget jsonb NOT NULL CHECK (jsonb_typeof(budget) = 'object'),
  updated_by text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS usage_receipts (
  receipt_id text PRIMARY KEY CHECK (receipt_id ~ '^[a-f0-9]{64}$'),
  project_ref varchar(20) NOT NULL REFERENCES projects(ref) ON DELETE CASCADE,
  dimension text NOT NULL CHECK (dimension IN ('cpu', 'storage', 'function')),
  unit text NOT NULL,
  quantity bigint NOT NULL CHECK (quantity > 0 AND quantity <= 9007199254740991),
  observed_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  observation_id text NOT NULL CHECK (observation_id ~ '^[A-Za-z0-9._:@/-]{1,200}$'),
  subject text CHECK (subject IS NULL OR subject ~ '^[A-Za-z0-9._:@/-]{1,200}$'),
  CONSTRAINT usage_receipts_unit_pair CHECK (
    (dimension = 'cpu' AND unit = 'cpu_milliseconds')
    OR (dimension = 'storage' AND unit = 'storage_bytes')
    OR (dimension = 'function' AND unit = 'function_invocations')
  ),
  CONSTRAINT usage_receipts_observation_key UNIQUE (project_ref, observation_id)
);
CREATE TABLE IF NOT EXISTS usage_counters (
  project_ref varchar(20) NOT NULL REFERENCES projects(ref) ON DELETE CASCADE,
  dimension text NOT NULL CHECK (dimension IN ('cpu', 'storage', 'function')),
  unit text NOT NULL,
  window_start timestamptz NOT NULL,
  quantity bigint NOT NULL,
  receipt_count bigint NOT NULL,
  PRIMARY KEY (project_ref, dimension, window_start)
);
"#;

pub const NOTIFY_TASK_TRIGGER_SQL: &str = r#"
CREATE OR REPLACE FUNCTION notify_task_change() RETURNS trigger AS $$
BEGIN
  PERFORM pg_notify(
    'task_' || NEW.status,
    json_build_object(
      'id', NEW.id,
      'project_ref', NEW.project_ref,
      'task_type', NEW.task_type,
      'preferred_region', NEW.preferred_region,
      'next_run_at', NEW.next_run_at
    )::text
  );
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_task_notify ON project_tasks;
CREATE TRIGGER trg_task_notify
  AFTER INSERT OR UPDATE ON project_tasks
  FOR EACH ROW EXECUTE FUNCTION notify_task_change();
"#;

pub const STORAGE_BOOTSTRAP_SQL: &str = r#"
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    CREATE ROLE anon NOLOGIN NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    CREATE ROLE authenticated NOLOGIN NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    CREATE ROLE service_role NOLOGIN NOINHERIT BYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_admin') THEN
    CREATE ROLE supabase_admin LOGIN NOINHERIT BYPASSRLS;
  END IF;
END
$$;
CREATE SCHEMA IF NOT EXISTS auth;
CREATE SCHEMA IF NOT EXISTS storage;
CREATE TABLE IF NOT EXISTS storage.buckets (
  id text not null primary key,
  name text not null,
  owner uuid,
  owner_id text,
  created_at timestamptz default now(),
  updated_at timestamptz default now(),
  public boolean default false,
  avif_autodetection boolean default false,
  file_size_limit bigint,
  allowed_mime_types text[],
  versioning_status text not null default 'DISABLED',
  lifecycle_rules jsonb
);
CREATE TABLE IF NOT EXISTS storage.objects (
  id uuid not null primary key default gen_random_uuid(),
  bucket_id text references storage.buckets,
  name text,
  owner uuid,
  owner_id text,
  created_at timestamptz default now(),
  updated_at timestamptz default now(),
  last_accessed_at timestamptz default now(),
  metadata jsonb,
  user_metadata jsonb,
  path_tokens text[] generated always as (string_to_array(name, '/')) stored,
  version text default gen_random_uuid()
);
CREATE TABLE IF NOT EXISTS storage.object_versions (
  id uuid not null primary key default gen_random_uuid(),
  bucket_id text not null references storage.buckets(id) on delete cascade,
  name text not null,
  version_id text not null,
  owner uuid,
  owner_id text,
  metadata jsonb not null default '{}'::jsonb,
  is_delete_marker boolean not null default false,
  created_at timestamptz not null default now(),
  archived_at timestamptz not null default now(),
  unique (bucket_id, name, version_id)
);
CREATE TABLE IF NOT EXISTS storage.s3_multipart_uploads (
  id text not null primary key,
  in_progress_size bigint not null default 0,
  upload_signature text not null,
  bucket_id text not null references storage.buckets(id),
  key text not null,
  version text not null,
  owner_id uuid,
  created_at timestamptz not null default now()
);
CREATE TABLE IF NOT EXISTS storage.s3_multipart_uploads_parts (
  id uuid not null primary key default gen_random_uuid(),
  upload_id text not null references storage.s3_multipart_uploads(id) on delete cascade,
  part_number integer not null,
  size bigint not null default 0,
  etag text not null,
  owner_id uuid,
  created_at timestamptz not null default now()
);
"#;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_platform_v2_sql_and_validates_auth_owner_ref() {
        let default_sql = render_platform_v2_sql(None).expect("default SQL");
        assert!(default_sql.contains("CREATE TABLE IF NOT EXISTS project_mutations"));
        assert!(default_sql.contains("PERFORM NULL::text;"));

        let scoped_sql = render_platform_v2_sql(Some("supaoauth_hub")).expect("scoped SQL");
        assert!(scoped_sql.contains("'supaoauth_hub'"));

        assert!(render_platform_v2_sql(Some("bad ref with spaces!")).is_err());
        assert_eq!(CORE_PUBLIC_TABLES.len(), 16);
    }
}
