//! Tenant database schema bootstrap, `one_time_tokens`, `public.set_request_context()`,
//! and structured `psql` execution (`PGPASSWORD` env, `-v ON_ERROR_STOP=1`).
//!
//! Preserves all SQL and security invariants from legacy `tenant-runtime.service.ts`.

use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::Write;
#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use uuid::Uuid;

pub const AUTH_JWT_HELPERS_SQL: &str = r#"
-- supacloud:sql-module:auth-jwt-helpers:start
CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb AS $$
  SELECT COALESCE(
    nullif(current_setting('request.jwt.claims', true), ''),
    '{}'
  )::jsonb;
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION auth.role() RETURNS text AS $$
  SELECT COALESCE(
    nullif(current_setting('request.jwt.claim.role', true), ''),
    (auth.jwt() ->> 'role')
  )::text;
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid AS $$
  SELECT COALESCE(
    nullif(current_setting('request.jwt.claim.sub', true), ''),
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')
  )::uuid;
$$ LANGUAGE plpgsql STABLE;
-- supacloud:sql-module:auth-jwt-helpers:end
"#;

pub const PGMQ_PUBLIC_SQL: &str = r#"
-- supacloud:sql-module:pgmq-public:start
CREATE EXTENSION IF NOT EXISTS pgmq;
CREATE SCHEMA IF NOT EXISTS pgmq_public;

CREATE OR REPLACE FUNCTION pgmq_public.assert_tenant_queue_name(queue_name text)
RETURNS void
LANGUAGE plpgsql
AS $$
BEGIN
  IF queue_name IS NULL OR btrim(queue_name) = '' THEN
    RAISE EXCEPTION 'Queue name is required' USING ERRCODE = '22023';
  END IF;
  IF lower(btrim(queue_name)) LIKE 'supacloud_internal_%' THEN
    RAISE EXCEPTION 'SUPACLOUD_QUEUE_NAME_RESERVED' USING ERRCODE = '42501';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION pgmq_public.send(queue_name text, message jsonb, sleep_seconds integer DEFAULT 0)
RETURNS SETOF bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pgmq, pgmq_public
AS $$
BEGIN
  PERFORM pgmq_public.assert_tenant_queue_name(queue_name);
  RETURN QUERY SELECT pgmq.send(queue_name, message, sleep_seconds);
END;
$$;

CREATE OR REPLACE FUNCTION pgmq_public.pop(queue_name text)
RETURNS SETOF pgmq.message_record
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pgmq, pgmq_public
AS $$
BEGIN
  PERFORM pgmq_public.assert_tenant_queue_name(queue_name);
  RETURN QUERY SELECT * FROM pgmq.pop(queue_name);
END;
$$;

CREATE OR REPLACE FUNCTION pgmq_public."delete"(queue_name text, message_id bigint)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pgmq, pgmq_public
AS $$
BEGIN
  PERFORM pgmq_public.assert_tenant_queue_name(queue_name);
  RETURN pgmq.delete(queue_name, message_id);
END;
$$;

GRANT USAGE ON SCHEMA pgmq_public TO anon, authenticated, service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pgmq_public TO anon, authenticated, service_role;
-- supacloud:sql-module:pgmq-public:end
"#;

pub const VECTOR_EXTENSION_SQL: &str = r#"
DO $vector_extension$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector') THEN
    EXECUTE 'CREATE EXTENSION IF NOT EXISTS vector';
  END IF;
END
$vector_extension$;
"#;

#[derive(Debug, Clone)]
pub struct PostgresConnectionConfig {
    pub user: String,
    pub password: String,
    pub host: String,
    pub port: String,
    pub database: String,
}

#[derive(Debug, Clone)]
pub struct PsqlInvocation {
    pub cmd: Vec<String>,
    pub pg_password: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ThirdPartyJwtPolicy {
    pub issuer: String,
    pub audience: Vec<String>,
    pub client_id: String,
}

pub fn build_tenant_psql_invocation(
    conn: &PostgresConnectionConfig,
    extra_args: &[&str],
) -> Result<PsqlInvocation, String> {
    for (label, val) in [
        ("psql user", conn.user.as_str()),
        ("psql password", conn.password.as_str()),
        ("psql host", conn.host.as_str()),
        ("psql port", conn.port.as_str()),
        ("psql database", conn.database.as_str()),
    ] {
        crate::tenant_runtime::assert_safe_config_value(label, val)?;
    }
    let mut cmd = vec![
        "psql".to_owned(),
        "-X".to_owned(),
        "-t".to_owned(),
        "-A".to_owned(),
        "-h".to_owned(),
        conn.host.clone(),
        "-p".to_owned(),
        conn.port.clone(),
        "-U".to_owned(),
        conn.user.clone(),
        "-d".to_owned(),
        conn.database.clone(),
    ];
    cmd.extend(extra_args.iter().map(|s| (*s).to_owned()));
    Ok(PsqlInvocation {
        cmd,
        pg_password: conn.password.clone(),
    })
}

pub async fn run_tenant_psql(
    conn: &PostgresConnectionConfig,
    extra_args: &[&str],
) -> Result<(i32, String, String), String> {
    let inv = build_tenant_psql_invocation(conn, extra_args)?;
    let out = tokio::process::Command::new(&inv.cmd[0])
        .args(&inv.cmd[1..])
        .env("PGPASSWORD", &inv.pg_password)
        .output()
        .await
        .map_err(|e| format!("failed to spawn psql: {e}"))?;
    Ok((
        out.status.code().unwrap_or(1),
        String::from_utf8_lossy(&out.stdout).into_owned(),
        String::from_utf8_lossy(&out.stderr).into_owned(),
    ))
}

pub async fn run_tenant_psql_or_throw(
    conn: &PostgresConnectionConfig,
    extra_args: &[&str],
    label: &str,
) -> Result<String, String> {
    let (code, stdout, stderr) = run_tenant_psql(conn, extra_args).await?;
    if code != 0 {
        let detail = if !stderr.trim().is_empty() {
            stderr.trim()
        } else if !stdout.trim().is_empty() {
            stdout.trim()
        } else {
            "psql exited without output"
        };
        let snippet: String = detail.chars().take(500).collect();
        return Err(format!(
            "psql exited with code {code} during {label}: {snippet}"
        ));
    }
    Ok(stdout)
}

pub async fn probe_pgmq_public_schema(
    host: &str,
    port: &str,
    authenticator_user: &str,
    db_password: &str,
    db_name: &str,
) -> Result<bool, String> {
    let conn = PostgresConnectionConfig {
        user: authenticator_user.to_owned(),
        password: db_password.to_owned(),
        host: host.to_owned(),
        port: port.to_owned(),
        database: db_name.to_owned(),
    };
    let query = "SELECT CASE WHEN EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'pgmq_public') THEN 1 ELSE 0 END;";
    let (code, stdout, _) = run_tenant_psql(&conn, &["-Atqc", query]).await?;
    if code != 0 {
        return Err(format!(
            "Unable to read authoritative Postrust schemas for {db_name}"
        ));
    }
    Ok(stdout.trim() == "1")
}

fn write_temp_tenant_sql(
    project_ref: &str,
    prefix: &str,
    sql: &str,
) -> Result<(PathBuf, PathBuf), String> {
    let dir = std::env::temp_dir().join(format!("{prefix}-{project_ref}-{}", Uuid::new_v4()));
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    builder.mode(0o700);
    builder.create(&dir).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700));
    }
    let file_path = dir.join("migration.sql");
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    opts.mode(0o600);
    let mut f = opts.open(&file_path).map_err(|e| e.to_string())?;
    f.write_all(sql.as_bytes()).map_err(|e| e.to_string())?;
    Ok((dir, file_path))
}

fn cleanup_temp_dir(dir: &Path) {
    let _ = fs::remove_dir_all(dir);
}

pub fn quote_sql_literal(val: &str) -> Result<String, String> {
    crate::tenant_runtime::assert_safe_config_value("PostgreSQL literal", val)?;
    Ok(format!("'{}'", val.replace('\'', "''")))
}

pub fn render_auth_init_sql() -> String {
    format!(
        r#"CREATE TABLE IF NOT EXISTS auth.users (
    instance_id uuid NULL,
    id uuid NOT NULL UNIQUE,
    aud varchar(255) NULL,
    "role" varchar(255) NULL,
    email varchar(255) NULL UNIQUE,
    encrypted_password varchar(255) NULL,
    email_confirmed_at timestamptz NULL,
    invited_at timestamptz NULL,
    confirmation_token varchar(255) NOT NULL DEFAULT '',
    confirmation_sent_at timestamptz NULL,
    recovery_token varchar(255) NOT NULL DEFAULT '',
    recovery_sent_at timestamptz NULL,
    email_change_token_new varchar(255) NOT NULL DEFAULT '',
    email_change varchar(255) NOT NULL DEFAULT '',
    email_change_sent_at timestamptz NULL,
    last_sign_in_at timestamptz NULL,
    raw_app_meta_data jsonb NULL,
    raw_user_meta_data jsonb NULL,
    is_super_admin bool NULL,
    created_at timestamptz NULL,
    updated_at timestamptz NULL,
    phone varchar(15) NULL UNIQUE DEFAULT NULL,
    phone_confirmed_at timestamptz NULL DEFAULT NULL,
    phone_change varchar(15) NOT NULL DEFAULT '',
    phone_change_token varchar(255) NOT NULL DEFAULT '',
    phone_change_sent_at timestamptz NULL DEFAULT NULL,
    confirmed_at timestamptz NULL,
    email_change_token_current varchar(255) NOT NULL DEFAULT '',
    email_change_confirm_status smallint DEFAULT 0,
    banned_until timestamptz NULL,
    reauthentication_token varchar(255) NOT NULL DEFAULT '',
    reauthentication_sent_at timestamptz NULL DEFAULT NULL,
    is_anonymous bool NULL DEFAULT FALSE,
    is_sso_user bool NOT NULL DEFAULT FALSE,
    deleted_at timestamptz NULL,
    CONSTRAINT users_pkey PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS users_instance_id_email_idx ON auth.users USING btree (instance_id, email);
CREATE INDEX IF NOT EXISTS users_instance_id_idx ON auth.users USING btree (instance_id);

CREATE TABLE IF NOT EXISTS auth.refresh_tokens (
    instance_id uuid NULL,
    id bigserial NOT NULL,
    "token" varchar(255) NULL,
    user_id uuid NULL,
    revoked bool NULL,
    created_at timestamptz NULL,
    updated_at timestamptz NULL,
    parent varchar(255) NULL,
    session_id uuid NULL,
    CONSTRAINT refresh_tokens_pkey PRIMARY KEY (id)
);
CREATE TABLE IF NOT EXISTS auth.instances (
    id uuid NOT NULL,
    uuid uuid NULL,
    raw_base_config text NULL,
    created_at timestamptz NULL,
    updated_at timestamptz NULL,
    CONSTRAINT instances_pkey PRIMARY KEY (id)
);
CREATE TABLE IF NOT EXISTS auth.audit_log_entries (
    instance_id uuid NULL,
    id uuid NOT NULL,
    payload json NULL,
    created_at timestamptz NULL,
    CONSTRAINT audit_log_entries_pkey PRIMARY KEY (id)
);
CREATE TABLE IF NOT EXISTS auth.identities (
    id uuid NOT NULL,
    user_id uuid NOT NULL,
    provider_id text NOT NULL,
    provider text NOT NULL,
    identity_data jsonb NOT NULL DEFAULT '{{}}',
    last_sign_in_at timestamptz NULL,
    created_at timestamptz NULL,
    updated_at timestamptz NULL,
    CONSTRAINT identities_pkey PRIMARY KEY (id),
    CONSTRAINT identities_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS auth.sessions (
    id uuid NOT NULL,
    user_id uuid NOT NULL,
    created_at timestamptz NULL,
    updated_at timestamptz NULL,
    CONSTRAINT sessions_pkey PRIMARY KEY (id),
    CONSTRAINT sessions_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS auth.mfa_factors (
    id uuid NOT NULL,
    user_id uuid NOT NULL,
    friendly_name text NULL,
    factor_type text NOT NULL,
    status text NOT NULL,
    secret text NULL,
    created_at timestamptz NULL,
    updated_at timestamptz NULL,
    CONSTRAINT mfa_factors_pkey PRIMARY KEY (id),
    CONSTRAINT mfa_factors_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS auth.mfa_challenges (
    id uuid NOT NULL,
    factor_id uuid NOT NULL,
    created_at timestamptz NULL,
    verified_at timestamptz NULL,
    ip_address inet NULL,
    CONSTRAINT mfa_challenges_pkey PRIMARY KEY (id),
    CONSTRAINT mfa_challenges_factor_id_fkey FOREIGN KEY (factor_id) REFERENCES auth.mfa_factors(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS auth.flow_state (
    id uuid NOT NULL,
    user_id uuid NULL,
    auth_code varchar(255) NULL,
    code_challenge_method varchar(255) NULL,
    code_challenge varchar(255) NULL,
    provider_type text NOT NULL,
    provider_access_token text NULL,
    provider_refresh_token text NULL,
    created_at timestamptz NULL,
    updated_at timestamptz NULL,
    authentication_method text NOT NULL,
    CONSTRAINT flow_state_pkey PRIMARY KEY (id)
);
CREATE TABLE IF NOT EXISTS auth.sso_providers (
    id uuid NOT NULL,
    resource_id text NULL,
    created_at timestamptz NULL,
    updated_at timestamptz NULL,
    CONSTRAINT sso_providers_pkey PRIMARY KEY (id)
);
CREATE TABLE IF NOT EXISTS auth.sso_domains (
    id uuid NOT NULL,
    sso_provider_id uuid NOT NULL,
    domain text NOT NULL,
    created_at timestamptz NULL,
    CONSTRAINT sso_domains_pkey PRIMARY KEY (id),
    CONSTRAINT sso_domains_sso_provider_id_fkey FOREIGN KEY (sso_provider_id) REFERENCES auth.sso_providers(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS auth.schema_migrations (
    "version" varchar(255) NOT NULL,
    CONSTRAINT schema_migrations_pkey PRIMARY KEY ("version")
);

DO $$ BEGIN
  CREATE TYPE auth.one_time_token_type AS ENUM (
    'confirmation_token',
    'reauthentication_token',
    'recovery_token',
    'email_change_token_new',
    'email_change_token_current',
    'phone_change_token'
  );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS auth.one_time_tokens (
    id UUID PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES auth.users ON DELETE CASCADE,
    token_type auth.one_time_token_type NOT NULL,
    token_hash TEXT NOT NULL,
    relates_to TEXT NOT NULL,
    created_at TIMESTAMP WITHOUT TIME ZONE NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMP WITHOUT TIME ZONE NOT NULL DEFAULT NOW(),
    CHECK (char_length(token_hash) > 0)
);
CREATE INDEX IF NOT EXISTS one_time_tokens_token_hash_hash_idx ON auth.one_time_tokens USING hash (token_hash);
CREATE INDEX IF NOT EXISTS one_time_tokens_relates_to_hash_idx ON auth.one_time_tokens USING hash (relates_to);
CREATE UNIQUE INDEX IF NOT EXISTS one_time_tokens_user_id_token_type_key ON auth.one_time_tokens (user_id, token_type);

{AUTH_JWT_HELPERS_SQL}

GRANT ALL ON ALL TABLES IN SCHEMA auth TO supabase_auth_admin;
GRANT ALL ON ALL SEQUENCES IN SCHEMA auth TO supabase_auth_admin;
GRANT USAGE ON SCHEMA auth TO authenticated;
GRANT USAGE ON SCHEMA auth TO anon;
"#
    )
}

pub fn render_one_time_tokens_sql() -> String {
    format!(
        r#"DO $$ BEGIN
  CREATE TYPE auth.one_time_token_type AS ENUM (
    'confirmation_token',
    'reauthentication_token',
    'recovery_token',
    'email_change_token_new',
    'email_change_token_current',
    'phone_change_token'
  );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS auth.one_time_tokens (
    id UUID PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES auth.users ON DELETE CASCADE,
    token_type auth.one_time_token_type NOT NULL,
    token_hash TEXT NOT NULL,
    relates_to TEXT NOT NULL,
    created_at TIMESTAMP WITHOUT TIME ZONE NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMP WITHOUT TIME ZONE NOT NULL DEFAULT NOW(),
    CHECK (char_length(token_hash) > 0)
);

DO $$ BEGIN ALTER TABLE auth.one_time_tokens ADD COLUMN IF NOT EXISTS user_id UUID; EXCEPTION WHEN duplicate_column THEN NULL; END $$;

UPDATE auth.one_time_tokens t
SET user_id = u.id
FROM auth.users u
WHERE t.user_id IS NULL
  AND u.email = t.relates_to;

DELETE FROM auth.one_time_tokens WHERE user_id IS NULL;

DO $$ BEGIN
  ALTER TABLE auth.one_time_tokens ALTER COLUMN user_id SET NOT NULL;
EXCEPTION WHEN others THEN NULL; END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    WHERE c.conrelid = 'auth.one_time_tokens'::regclass
      AND c.confrelid = 'auth.users'::regclass
      AND c.contype = 'f'
      AND c.conkey = ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid = 'auth.one_time_tokens'::regclass AND attname = 'user_id')]
      AND c.confkey = ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid = 'auth.users'::regclass AND attname = 'id')]
  ) THEN
    ALTER TABLE auth.one_time_tokens
      ADD CONSTRAINT one_time_tokens_user_id_fkey
      FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS one_time_tokens_token_hash_hash_idx ON auth.one_time_tokens USING hash (token_hash);
CREATE INDEX IF NOT EXISTS one_time_tokens_relates_to_hash_idx ON auth.one_time_tokens USING hash (relates_to);
CREATE UNIQUE INDEX IF NOT EXISTS one_time_tokens_user_id_token_type_key ON auth.one_time_tokens (user_id, token_type);

{PGMQ_PUBLIC_SQL}
{VECTOR_EXTENSION_SQL}"#
    )
}

pub fn render_postrust_prerequest_sql(
    supauth_issuer: Option<&str>,
    third_party_policy: Option<&ThirdPartyJwtPolicy>,
    local_jwt_issuer: Option<&str>,
) -> Result<String, String> {
    let third_party_audience = if let Some(tp) = third_party_policy {
        let Some(aud) = tp.audience.first().filter(|a| !a.is_empty()) else {
            return Err("Third-party JWT audience is required".to_owned());
        };
        Some(aud.as_str())
    } else {
        None
    };

    let shared_auth_guard = if let Some(sup_iss) = supauth_issuer {
        let iss_lit = quote_sql_literal(sup_iss)?;
        let tp_branch = if let Some(tp) = third_party_policy {
            let tp_iss = quote_sql_literal(&tp.issuer)?;
            format!("ELSIF claims ->> 'iss' = {tp_iss} THEN\n    NULL;")
        } else {
            String::new()
        };
        format!(
            "  IF claims ->> 'iss' = {iss_lit} THEN
    IF role_claim <> 'authenticated' THEN
      RAISE insufficient_privilege USING MESSAGE = 'SupAuth owner tokens may only use the authenticated role';
    END IF;
  {tp_branch}
  ELSIF claims ->> 'iss' = 'supabase' THEN
    IF role_claim NOT IN ('anon', 'service_role') THEN
      RAISE insufficient_privilege USING MESSAGE = 'Dependent legacy user sessions are disabled while SupAuth is active';
    END IF;
  ELSE
    RAISE insufficient_privilege USING MESSAGE = 'JWT issuer is not allowed for this SupAuth dependent project';
  END IF;"
        )
    } else {
        String::new()
    };

    let third_party_gate = if let (Some(tp), Some(aud)) = (third_party_policy, third_party_audience)
    {
        let tp_iss = quote_sql_literal(&tp.issuer)?;
        let tp_cid = quote_sql_literal(&tp.client_id)?;
        let tp_aud = quote_sql_literal(aud)?;
        let local_iss_cond = match local_jwt_issuer {
            Some(loc) if !loc.is_empty() => {
                format!("issuer_claim IS DISTINCT FROM {}", quote_sql_literal(loc)?)
            }
            _ => "true".to_owned(),
        };
        format!(
            "  issuer_claim := claims ->> 'iss';
  client_id_claim := claims ->> 'client_id';
  audience_matches := CASE
    WHEN jsonb_typeof(claims -> 'aud') = 'string'
      THEN claims ->> 'aud' = {tp_aud}
    WHEN jsonb_typeof(claims -> 'aud') = 'array'
      THEN (claims -> 'aud') ? {tp_aud}
    ELSE false
  END;

  IF issuer_claim = {tp_iss}
     OR (
       client_id_claim IS NOT NULL
       AND {local_iss_cond}
     ) THEN
    IF issuer_claim IS DISTINCT FROM {tp_iss}
       OR client_id_claim IS DISTINCT FROM {tp_cid}
       OR role_claim IS DISTINCT FROM 'authenticated'
       OR NOT audience_matches THEN
      RAISE EXCEPTION USING
        ERRCODE = '28000',
        MESSAGE = 'third-party JWT claims rejected';
    END IF;
  END IF;"
        )
    } else {
        String::new()
    };

    Ok(format!(
        "CREATE OR REPLACE FUNCTION public.set_request_context() RETURNS void AS $$
DECLARE
  claims jsonb;
  role_claim text;
  issuer_claim text;
  client_id_claim text;
  audience_matches boolean := false;
BEGIN
  BEGIN
    claims := COALESCE(
      nullif(current_setting('request.jwt.claims', true), '')::jsonb,
      '{{}}'::jsonb
    );
  EXCEPTION WHEN invalid_text_representation THEN
    claims := '{{}}'::jsonb;
  END;

  role_claim := COALESCE(
    nullif(current_setting('request.jwt.claim.role', true), ''),
    claims ->> 'role',
    'anon'
  );

{third_party_gate}

{shared_auth_guard}
  PERFORM set_config('request.jwt.claims', claims::text, true);
  PERFORM set_config('request.jwt.claim.sub', coalesce(claims ->> 'sub', ''), true);
  PERFORM set_config('request.jwt.claim.email', coalesce(claims ->> 'email', ''), true);
  PERFORM set_config('request.jwt.claim.role', role_claim, true);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog;"
    ))
}

pub async fn ensure_auth_schema(
    project_ref: &str,
    admin_conn: &PostgresConnectionConfig,
) -> Result<(), String> {
    let schema_out = run_tenant_psql_or_throw(
        admin_conn,
        &[
            "-t",
            "-A",
            "-c",
            "SELECT 1 FROM pg_namespace WHERE nspname = 'auth'",
        ],
        "check auth schema",
    )
    .await?;
    if schema_out.trim() != "1" {
        for stmt in [
            "CREATE SCHEMA IF NOT EXISTS auth",
            "GRANT ALL ON SCHEMA auth TO supabase_auth_admin",
            "GRANT USAGE ON SCHEMA auth TO authenticated",
            "GRANT USAGE ON SCHEMA auth TO anon",
            "ALTER ROLE supabase_auth_admin SET search_path = auth, public",
        ] {
            run_tenant_psql_or_throw(
                admin_conn,
                &["-v", "ON_ERROR_STOP=1", "-c", stmt],
                "initialize auth schema",
            )
            .await?;
        }
    }
    run_tenant_psql_or_throw(
        admin_conn,
        &[
            "-v",
            "ON_ERROR_STOP=1",
            "-c",
            "GRANT pg_use_reserved_connections TO supabase_auth_admin",
        ],
        "ensure GoTrue reserved connection access",
    )
    .await?;

    let users_out = run_tenant_psql_or_throw(
        admin_conn,
        &[
            "-t",
            "-A",
            "-c",
            "SELECT 1 FROM pg_tables WHERE schemaname = 'auth' AND tablename = 'users'",
        ],
        "check auth users table",
    )
    .await?;
    if users_out.trim() != "1" {
        let sql = render_auth_init_sql();
        let (dir, file) = write_temp_tenant_sql(project_ref, "auth-schema-init", &sql)?;
        let res = run_tenant_psql_or_throw(
            admin_conn,
            &["-v", "ON_ERROR_STOP=1", "-f", &file.display().to_string()],
            "initialize auth tables",
        )
        .await;
        cleanup_temp_dir(&dir);
        res?;
    }
    Ok(())
}

pub async fn ensure_one_time_tokens(
    project_ref: &str,
    admin_conn: &PostgresConnectionConfig,
) -> Result<(), String> {
    let sql = render_one_time_tokens_sql();
    let (dir, file) = write_temp_tenant_sql(project_ref, "ott-migration", &sql)?;
    let res = run_tenant_psql_or_throw(
        admin_conn,
        &["-v", "ON_ERROR_STOP=1", "-f", &file.display().to_string()],
        "ensure one_time_tokens",
    )
    .await;
    cleanup_temp_dir(&dir);
    res.map(|_| ())
}

pub async fn ensure_tenant_schema_migrations(
    project_ref: &str,
    admin_conn: &PostgresConnectionConfig,
    alter_tenant_sql: Option<&str>,
) -> Result<(), String> {
    let Some(sql) = alter_tenant_sql.filter(|s| !s.trim().is_empty()) else {
        return Ok(());
    };
    let (dir, file) = write_temp_tenant_sql(project_ref, "tenant-schema-migration", sql)?;
    let res = run_tenant_psql_or_throw(
        admin_conn,
        &["-v", "ON_ERROR_STOP=1", "-f", &file.display().to_string()],
        "ensure tenant schema migrations",
    )
    .await;
    cleanup_temp_dir(&dir);
    res.map(|_| ())
}

pub async fn ensure_postrust_prerequest(
    project_ref: &str,
    admin_conn: &PostgresConnectionConfig,
    supauth_issuer: Option<&str>,
    third_party_policy: Option<&ThirdPartyJwtPolicy>,
    local_jwt_issuer: Option<&str>,
) -> Result<(), String> {
    let sql = render_postrust_prerequest_sql(supauth_issuer, third_party_policy, local_jwt_issuer)?;
    let (dir, file) = write_temp_tenant_sql(project_ref, "pgrst-prerequest", &sql)?;
    let res = run_tenant_psql_or_throw(
        admin_conn,
        &["-v", "ON_ERROR_STOP=1", "-f", &file.display().to_string()],
        "ensure Postrust pre-request function",
    )
    .await;
    cleanup_temp_dir(&dir);
    res.map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prerequest_and_psql_invocation_keep_secrets_out_of_argv_and_preserve_rls_context() {
        let inv = build_tenant_psql_invocation(
            &PostgresConnectionConfig {
                user: "postgres".to_owned(),
                password: "top-secret-password".to_owned(),
                host: "127.0.0.1".to_owned(),
                port: "6432".to_owned(),
                database: "supa_demo".to_owned(),
            },
            &["-Atqc", "SELECT 1"],
        )
        .unwrap();
        assert!(!inv.cmd.join(" ").contains("top-secret-password"));
        assert_eq!(inv.pg_password, "top-secret-password");

        let sql = render_postrust_prerequest_sql(
            Some("https://owner.example/auth/v1"),
            Some(&ThirdPartyJwtPolicy {
                issuer: "https://tp.example".to_owned(),
                audience: vec!["api-aud".to_owned()],
                client_id: "tp-client".to_owned(),
            }),
            None,
        )
        .unwrap();
        assert!(sql.contains("CREATE OR REPLACE FUNCTION public.set_request_context()"));
        assert!(!sql.contains("SET LOCAL ROLE"));
        assert!(sql.contains("SupAuth owner tokens may only use the authenticated role"));
        assert!(sql.contains("Dependent legacy user sessions are disabled while SupAuth is active"));
        assert!(sql.contains("third-party JWT claims rejected"));
        assert!(sql.contains("$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog;"));
    }

    #[test]
    fn one_time_tokens_sql_enables_pgvector_when_available() {
        let sql = render_one_time_tokens_sql();
        assert!(sql.contains("pg_available_extensions WHERE name = 'vector'"));
        assert!(sql.contains("CREATE EXTENSION IF NOT EXISTS vector"));
    }
}
