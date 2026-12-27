use crate::crypto::{
    decrypt_secret_if_needed, encrypt_secret_if_needed, generate_publishable_api_key,
    generate_secret_api_key, hash_secret_api_key, rewrap_legacy_v1_to_v2_for_init_db,
    secret_encryption_key_fingerprint, validate_secrets_encryption_key, EnvelopeContext,
};
use crate::schema_sql::{
    render_platform_v2_sql, sql_string_literal, APPLICATION_SUBSCHEMAS_SQL,
    AUDIT_CHAIN_SEQUENCE_MIGRATION_KEY, CORE_DDL_SQL, CORE_PUBLIC_TABLES, MIGRATION_STATEMENTS,
    NOTIFY_TASK_TRIGGER_SQL, PROJECT_MUTATION_JOURNAL_MIGRATION_KEY,
    PROJECT_MUTATION_RECOVERY_CONTRACT_MIGRATION_KEY, STORAGE_BOOTSTRAP_SQL,
};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::sync::LazyLock;
use thiserror::Error;
use tokio_postgres::{NoTls, Transaction};
use url::Url;

pub const CONTROL_PLANE_DATABASE_FINGERPRINT_ENV: &str =
    "SUPACLOUD_EXPECTED_CONTROL_PLANE_DATABASE_FINGERPRINT";
pub const CONTROL_PLANE_DATABASE_SNAPSHOT_ENV: &str =
    "SUPACLOUD_EXPECTED_CONTROL_PLANE_DATABASE_SNAPSHOT";
pub const CONTROL_PLANE_DATABASE_GUARD_EXIT_CODE: i32 = 78;

static FINGERPRINT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[0-9a-f]{64}$").expect("fingerprint regex"));
static SNAPSHOT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^[0-9A-F]{8}-[0-9A-F]{8}-\d+$").expect("snapshot regex"));

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ControlPlaneDatabaseIdentity {
    pub system_identifier: String,
    pub database_oid: String,
    pub database_name: String,
    pub database_owner: String,
}

pub fn control_plane_database_fingerprint(identity: &ControlPlaneDatabaseIdentity) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"supacloud.control-plane-database-identity.v1\0");
    hasher.update(
        [
            identity.system_identifier.as_str(),
            identity.database_oid.as_str(),
            identity.database_name.as_str(),
            identity.database_owner.as_str(),
        ]
        .join("\0")
        .as_bytes(),
    );
    hex::encode(hasher.finalize())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ControlPlaneDatabaseGuard {
    pub fingerprint: String,
    pub snapshot: String,
}

#[derive(Debug, Error)]
pub enum InitDbError {
    #[error("Control-plane database identity guard failed: {0}")]
    GuardFailed(String),
    #[error("Configuration error: {0}")]
    Config(String),
    #[error("PostgreSQL error: {0}")]
    Postgres(String),
}

impl InitDbError {
    pub fn exit_code(&self) -> i32 {
        match self {
            Self::GuardFailed(_) => CONTROL_PLANE_DATABASE_GUARD_EXIT_CODE,
            Self::Config(_) | Self::Postgres(_) => 1,
        }
    }
}

pub fn parse_control_plane_guard(
    expected_fingerprint: Option<&str>,
    expected_snapshot: Option<&str>,
) -> Result<Option<ControlPlaneDatabaseGuard>, InitDbError> {
    match (expected_fingerprint, expected_snapshot) {
        (None, None) => Ok(None),
        (Some(_), None) | (None, Some(_)) => Err(InitDbError::GuardFailed(
            "Control-plane upgrade database identity guard is incomplete".to_owned(),
        )),
        (Some(fp), Some(snap)) => {
            if !FINGERPRINT_RE.is_match(fp) {
                return Err(InitDbError::GuardFailed(format!(
                    "{CONTROL_PLANE_DATABASE_FINGERPRINT_ENV} must be a lowercase SHA-256 fingerprint"
                )));
            }
            if !SNAPSHOT_RE.is_match(snap) {
                return Err(InitDbError::GuardFailed(format!(
                    "{CONTROL_PLANE_DATABASE_SNAPSHOT_ENV} must be a PostgreSQL snapshot identifier"
                )));
            }
            Ok(Some(ControlPlaneDatabaseGuard {
                fingerprint: fp.to_owned(),
                snapshot: snap.to_owned(),
            }))
        }
    }
}

#[derive(Debug, Clone)]
pub struct InitDbConfig {
    pub database_url: String,
    pub secrets_encryption_key: Option<String>,
    pub previous_secrets_encryption_key: Option<String>,
    pub master_token: Option<String>,
    pub auth_runtime_owner_ref: Option<String>,
    pub initialize_storage_schema: bool,
    pub guard: Option<ControlPlaneDatabaseGuard>,
}

impl InitDbConfig {
    pub fn from_env_and_args(args: &[String]) -> Result<Self, InitDbError> {
        let mut database_url = std::env::var("DATABASE_URL").ok();
        let mut force_storage = false;

        let mut idx = 0;
        while idx < args.len() {
            match args[idx].as_str() {
                "--database-url" => {
                    idx += 1;
                    let val = args.get(idx).ok_or_else(|| {
                        InitDbError::Config("--database-url requires a PostgreSQL URL".to_owned())
                    })?;
                    database_url = Some(val.clone());
                }
                "--full-platform-bootstrap" => {
                    force_storage = true;
                }
                "--init-db" => {}
                other => {
                    return Err(InitDbError::Config(format!(
                        "Unknown init-db flag '{other}' (supported: --database-url <url>, --full-platform-bootstrap)"
                    )));
                }
            }
            idx += 1;
        }

        let database_url = database_url
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                InitDbError::Config("DATABASE_URL is required for init-db".to_owned())
            })?;

        supacloud_runtime_core::pg_pool::parse_postgres_dsn(&database_url)
            .map_err(InitDbError::Config)?;

        let master_token = std::env::var("MASTER_TOKEN")
            .ok()
            .filter(|s| !s.trim().is_empty());
        let secrets_encryption_key = std::env::var("SECRETS_ENCRYPTION_KEY")
            .ok()
            .filter(|s| !s.trim().is_empty());
        if let Some(ref sec_key) = secrets_encryption_key {
            validate_secrets_encryption_key(sec_key, master_token.as_deref())
                .map_err(InitDbError::Config)?;
        }
        let previous_secrets_encryption_key = std::env::var("SECRETS_ENCRYPTION_KEY_PREVIOUS")
            .or_else(|_| std::env::var("PREVIOUS_SECRETS_ENCRYPTION_KEY"))
            .ok()
            .filter(|s| s.len() >= 32);
        let auth_runtime_owner_ref = std::env::var("SUPACLOUD_AUTH_RUNTIME_OWNER_REF")
            .ok()
            .filter(|s| !s.trim().is_empty());

        let initialize_storage_schema = force_storage
            || std::env::var("SUPACLOUD_FULL_PLATFORM_BOOTSTRAP")
                .map(|v| v == "true")
                .unwrap_or(false)
            || std::env::var_os("CI").is_some()
            || std::env::var_os("GITHUB_ACTIONS").is_some()
            || std::env::var_os("TEST_FIXED_JWT_SECRET").is_some();

        let fp_env = std::env::var(CONTROL_PLANE_DATABASE_FINGERPRINT_ENV).ok();
        let snap_env = std::env::var(CONTROL_PLANE_DATABASE_SNAPSHOT_ENV).ok();
        let guard = parse_control_plane_guard(fp_env.as_deref(), snap_env.as_deref())?;

        Ok(Self {
            database_url,
            secrets_encryption_key,
            previous_secrets_encryption_key,
            master_token,
            auth_runtime_owner_ref,
            initialize_storage_schema,
            guard,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InitDbReport {
    pub public_tables_verified: usize,
    pub storage_tables_verified: usize,
    pub opaque_keys_backfilled: usize,
    pub plaintext_secrets_scrubbed: usize,
    #[serde(default)]
    pub secret_envelopes_migrated: usize,
}

fn extract_password_from_dsn(dsn: &str) -> String {
    Url::parse(dsn)
        .ok()
        .and_then(|u| u.password().map(ToOwned::to_owned))
        .unwrap_or_default()
}

async fn verify_live_database_guard(
    tx: &Transaction<'_>,
    guard: &ControlPlaneDatabaseGuard,
) -> Result<(), InitDbError> {
    tx.batch_execute(&format!(
        "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ; SET TRANSACTION SNAPSHOT '{}';",
        guard.snapshot
    ))
    .await
    .map_err(|e| {
        InitDbError::GuardFailed(format!(
            "Control-plane database identity guard could not verify the live backup snapshot: {e}"
        ))
    })?;

    let row = tx
        .query_one(
            "SELECT (pg_control_system()).system_identifier::text AS system_identifier,
                    database.oid::text AS database_oid,
                    database.datname::text AS database_name,
                    pg_get_userbyid(database.datdba)::text AS database_owner
             FROM pg_database AS database
             WHERE database.datname = current_database()",
            &[],
        )
        .await
        .map_err(|e| {
            InitDbError::GuardFailed(format!(
                "Control-plane physical database identity is unavailable: {e}"
            ))
        })?;

    let identity = ControlPlaneDatabaseIdentity {
        system_identifier: row.get("system_identifier"),
        database_oid: row.get("database_oid"),
        database_name: row.get("database_name"),
        database_owner: row.get("database_owner"),
    };
    let actual_fp = control_plane_database_fingerprint(&identity);
    if actual_fp != guard.fingerprint {
        return Err(InitDbError::GuardFailed(
            "Control-plane database identity does not match the verified upgrade backup".to_owned(),
        ));
    }
    Ok(())
}

async fn backfill_opaque_keys_and_scrub_plaintext(
    tx: &Transaction<'_>,
    secrets_key: &str,
    legacy_key: Option<&str>,
) -> Result<(usize, usize), InitDbError> {
    let rows = tx
        .query(
            "SELECT ref, publishable_key, secret_key_encrypted
             FROM projects
             WHERE publishable_key IS NULL
                OR secret_key_hash IS NULL
                OR secret_key_encrypted IS NULL",
            &[],
        )
        .await
        .map_err(|e| InitDbError::Postgres(e.to_string()))?;

    let mut backfilled = 0usize;
    for row in rows {
        let project_ref: String = row.get("ref");
        let existing_pub: Option<String> = row.get("publishable_key");
        let existing_sec_enc: Option<String> = row.get("secret_key_encrypted");

        let pub_key = match existing_pub.filter(|s| !s.is_empty()) {
            Some(k) => k,
            None => {
                generate_publishable_api_key().map_err(|e| InitDbError::Config(e.to_string()))?
            }
        };
        let plain_sec = match existing_sec_enc.filter(|s| !s.is_empty()) {
            Some(enc) => {
                let normalized =
                    match rewrap_legacy_v1_to_v2_for_init_db(&enc, secrets_key, legacy_key, None)
                        .map_err(|e| InitDbError::Config(e.to_string()))?
                    {
                        Some(v2) => v2,
                        None => enc,
                    };
                decrypt_secret_if_needed(&normalized, secrets_key, legacy_key)
                    .map_err(|e| InitDbError::Config(e.to_string()))?
            }
            None => generate_secret_api_key().map_err(|e| InitDbError::Config(e.to_string()))?,
        };
        let sec_hash = hash_secret_api_key(&plain_sec);
        let sec_enc = encrypt_secret_if_needed(&plain_sec, secrets_key)
            .map_err(|e| InitDbError::Config(e.to_string()))?;

        tx.execute(
            "UPDATE projects
             SET publishable_key = $1,
                 secret_key_hash = $2,
                 secret_key_encrypted = $3,
                 updated_at = NOW()
             WHERE ref = $4",
            &[&pub_key, &sec_hash, &sec_enc, &project_ref],
        )
        .await
        .map_err(|e| InitDbError::Postgres(e.to_string()))?;
        backfilled += 1;
    }

    // Scrub plaintext secrets on legacy rows into encrypted columns + SHA-256 lookup hashes
    let plain_rows = tx
        .query(
            "SELECT ref, db_password, jwt_secret, anon_key, service_role_key, s3_secret_key
             FROM projects
             WHERE db_password IS NOT NULL
                OR jwt_secret IS NOT NULL
                OR anon_key IS NOT NULL
                OR service_role_key IS NOT NULL
                OR s3_secret_key IS NOT NULL",
            &[],
        )
        .await
        .map_err(|e| InitDbError::Postgres(e.to_string()))?;

    let mut scrubbed = 0usize;
    for row in plain_rows {
        let project_ref: String = row.get("ref");
        let db_pass: Option<String> = row.get("db_password");
        let jwt_sec: Option<String> = row.get("jwt_secret");
        let anon_key: Option<String> = row.get("anon_key");
        let svc_key: Option<String> = row.get("service_role_key");
        let s3_sec: Option<String> = row.get("s3_secret_key");

        let db_pass_enc = db_pass
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(|v| encrypt_secret_if_needed(v, secrets_key))
            .transpose()
            .map_err(|e| InitDbError::Config(e.to_string()))?;
        let jwt_sec_enc = jwt_sec
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(|v| encrypt_secret_if_needed(v, secrets_key))
            .transpose()
            .map_err(|e| InitDbError::Config(e.to_string()))?;
        let anon_enc = anon_key
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(|v| encrypt_secret_if_needed(v, secrets_key))
            .transpose()
            .map_err(|e| InitDbError::Config(e.to_string()))?;
        let anon_hash = anon_key
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(hash_secret_api_key);
        let svc_enc = svc_key
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(|v| encrypt_secret_if_needed(v, secrets_key))
            .transpose()
            .map_err(|e| InitDbError::Config(e.to_string()))?;
        let svc_hash = svc_key
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(hash_secret_api_key);
        let s3_enc = s3_sec
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(|v| encrypt_secret_if_needed(v, secrets_key))
            .transpose()
            .map_err(|e| InitDbError::Config(e.to_string()))?;

        tx.execute(
            "UPDATE projects
             SET db_password_encrypted = COALESCE(db_password_encrypted, $1),
                 jwt_secret_encrypted = COALESCE(jwt_secret_encrypted, $2),
                 anon_key_encrypted = COALESCE(anon_key_encrypted, $3),
                 anon_key_hash = COALESCE(anon_key_hash, $4),
                 service_role_key_encrypted = COALESCE(service_role_key_encrypted, $5),
                 service_role_key_hash = COALESCE(service_role_key_hash, $6),
                 s3_secret_key_encrypted = COALESCE(s3_secret_key_encrypted, $7),
                 db_password = NULL,
                 jwt_secret = NULL,
                 anon_key = NULL,
                 service_role_key = NULL,
                 s3_secret_key = NULL,
                 updated_at = NOW()
             WHERE ref = $8",
            &[
                &db_pass_enc,
                &jwt_sec_enc,
                &anon_enc,
                &anon_hash,
                &svc_enc,
                &svc_hash,
                &s3_enc,
                &project_ref,
            ],
        )
        .await
        .map_err(|e| InitDbError::Postgres(e.to_string()))?;
        scrubbed += 1;
    }

    Ok((backfilled, scrubbed))
}

fn rewrap_project_task_payload_v1_for_init_db(
    task_id: &str,
    project_ref: Option<&str>,
    payload_raw: &str,
    secrets_key: &str,
    legacy_key: Option<&str>,
) -> Result<(Option<String>, usize), InitDbError> {
    let Ok(mut root) = serde_json::from_str::<Value>(payload_raw) else {
        return Ok((None, 0));
    };
    let Some(auth_obj) = root.get_mut("auth").and_then(Value::as_object_mut) else {
        return Ok((None, 0));
    };
    let mut migrated = 0usize;
    for field in ["authorization", "apikey"] {
        let Some(current) = auth_obj
            .get(field)
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
        else {
            continue;
        };
        let ctx = EnvelopeContext {
            project_ref: project_ref.filter(|s| !s.is_empty()).map(ToOwned::to_owned),
            scope: Some("project_tasks".to_owned()),
            name: Some(format!("{task_id}:auth.{field}")),
            purpose: None,
        };
        if let Some(v2) =
            rewrap_legacy_v1_to_v2_for_init_db(&current, secrets_key, legacy_key, Some(&ctx))
                .map_err(|e| {
                    InitDbError::Config(format!(
                        "failed to migrate project_tasks({task_id}).auth.{field}: {e}"
                    ))
                })?
        {
            auth_obj.insert(field.to_owned(), Value::String(v2));
            migrated += 1;
        }
    }
    if migrated == 0 {
        return Ok((None, 0));
    }
    let encoded = serde_json::to_string(&root).map_err(|e| InitDbError::Config(e.to_string()))?;
    Ok((Some(encoded), migrated))
}

async fn migrate_legacy_v1_envelopes_in_tx(
    tx: &Transaction<'_>,
    secrets_key: &str,
    legacy_key: Option<&str>,
) -> Result<usize, InitDbError> {
    let mut migrated = 0usize;

    // 1. public.projects (6 encrypted columns)
    for col in [
        "db_password_encrypted",
        "jwt_secret_encrypted",
        "anon_key_encrypted",
        "service_role_key_encrypted",
        "secret_key_encrypted",
        "s3_secret_key_encrypted",
    ] {
        let query_sql = format!(
            "SELECT ref::text, {col} FROM public.projects WHERE {col} LIKE 'enc:v1:%' ORDER BY ref ASC"
        );
        let update_sql =
            format!("UPDATE public.projects SET {col} = $2, updated_at = NOW() WHERE ref = $1");
        let rows = tx
            .query(&query_sql, &[])
            .await
            .map_err(|e| InitDbError::Postgres(e.to_string()))?;
        for row in rows {
            let project_ref: String = row.get(0);
            let raw: String = row.get(1);
            let ctx = EnvelopeContext {
                project_ref: Some(project_ref.clone()),
                scope: Some("projects".to_owned()),
                name: Some(col.to_owned()),
                purpose: None,
            };
            if let Some(v2) =
                rewrap_legacy_v1_to_v2_for_init_db(&raw, secrets_key, legacy_key, Some(&ctx))
                    .map_err(|e| {
                        InitDbError::Config(format!(
                            "failed to migrate projects({project_ref}).{col}: {e}"
                        ))
                    })?
            {
                tx.execute(&update_sql, &[&project_ref, &v2])
                    .await
                    .map_err(|e| InitDbError::Postgres(e.to_string()))?;
                migrated += 1;
            }
        }
    }

    // 2. public.project_secrets
    let secret_rows = tx
        .query(
            "SELECT id::text, project_ref::text, name::text, value
             FROM public.project_secrets
             WHERE value LIKE 'enc:v1:%'
             ORDER BY id ASC",
            &[],
        )
        .await
        .map_err(|e| InitDbError::Postgres(e.to_string()))?;
    for row in secret_rows {
        let id: String = row.get(0);
        let project_ref: Option<String> = row.get(1);
        let name: String = row.get(2);
        let raw: String = row.get(3);
        let ctx = EnvelopeContext {
            project_ref: project_ref.clone(),
            scope: Some("project_secrets".to_owned()),
            name: Some(name.clone()),
            purpose: None,
        };
        if let Some(v2) =
            rewrap_legacy_v1_to_v2_for_init_db(&raw, secrets_key, legacy_key, Some(&ctx)).map_err(
                |e| {
                    InitDbError::Config(format!(
                        "failed to migrate project_secrets({}:{name}): {e}",
                        project_ref.as_deref().unwrap_or("-")
                    ))
                },
            )?
        {
            tx.execute(
                "UPDATE public.project_secrets SET value = $2, updated_at = NOW() WHERE id = $1::text::uuid",
                &[&id, &v2],
            )
            .await
            .map_err(|e| InitDbError::Postgres(e.to_string()))?;
            migrated += 1;
        }
    }

    // 3. public.project_control_secrets (strict AAD context required by worker-supervisor & auth-broker)
    let ctrl_rows = tx
        .query(
            "SELECT project_ref::text, scope::text, name::text, value_encrypted
             FROM public.project_control_secrets
             WHERE value_encrypted LIKE 'enc:v1:%'
             ORDER BY project_ref ASC, scope ASC, name ASC",
            &[],
        )
        .await
        .map_err(|e| InitDbError::Postgres(e.to_string()))?;
    for row in ctrl_rows {
        let project_ref: String = row.get(0);
        let scope: String = row.get(1);
        let name: String = row.get(2);
        let raw: String = row.get(3);
        let ctx = EnvelopeContext {
            project_ref: Some(project_ref.clone()),
            scope: Some(scope.clone()),
            name: Some(name.clone()),
            purpose: None,
        };
        if let Some(v2) =
            rewrap_legacy_v1_to_v2_for_init_db(&raw, secrets_key, legacy_key, Some(&ctx)).map_err(
                |e| {
                    InitDbError::Config(format!(
                "failed to migrate project_control_secrets({project_ref}:{scope}:{name}): {e}"
            ))
                },
            )?
        {
            tx.execute(
                "UPDATE public.project_control_secrets
                 SET value_encrypted = $4, updated_at = NOW()
                 WHERE project_ref = $1 AND scope = $2 AND name = $3",
                &[&project_ref, &scope, &name, &v2],
            )
            .await
            .map_err(|e| InitDbError::Postgres(e.to_string()))?;
            migrated += 1;
        }
    }

    // 4. public.project_webhooks (secret_encrypted, previous_secret_encrypted)
    for col in ["secret_encrypted", "previous_secret_encrypted"] {
        let query_sql = format!(
            "SELECT id::text, project_ref::text, {col}
             FROM public.project_webhooks
             WHERE {col} LIKE 'enc:v1:%'
             ORDER BY id ASC"
        );
        let update_sql = format!(
            "UPDATE public.project_webhooks SET {col} = $2, updated_at = NOW() WHERE id = $1::text::uuid"
        );
        let rows = tx
            .query(&query_sql, &[])
            .await
            .map_err(|e| InitDbError::Postgres(e.to_string()))?;
        for row in rows {
            let id: String = row.get(0);
            let project_ref: String = row.get(1);
            let raw: String = row.get(2);
            let ctx = EnvelopeContext {
                project_ref: Some(project_ref.clone()),
                scope: Some("project_webhooks".to_owned()),
                name: Some(format!("{id}:{col}")),
                purpose: None,
            };
            if let Some(v2) =
                rewrap_legacy_v1_to_v2_for_init_db(&raw, secrets_key, legacy_key, Some(&ctx))
                    .map_err(|e| {
                        InitDbError::Config(format!(
                            "failed to migrate project_webhooks({project_ref}:{id}).{col}: {e}"
                        ))
                    })?
            {
                tx.execute(&update_sql, &[&id, &v2])
                    .await
                    .map_err(|e| InitDbError::Postgres(e.to_string()))?;
                migrated += 1;
            }
        }
    }

    // 5. public.application_configuration_revisions
    let rev_rows = tx
        .query(
            "SELECT project_ref::text, application_id::text, environment_id::text,
                    configuration_id::text, encrypted_configuration
             FROM public.application_configuration_revisions
             WHERE encrypted_configuration LIKE 'enc:v1:%'
             ORDER BY project_ref ASC, application_id ASC, environment_id ASC, configuration_id ASC",
            &[],
        )
        .await
        .map_err(|e| InitDbError::Postgres(e.to_string()))?;
    for row in rev_rows {
        let project_ref: String = row.get(0);
        let app_id: String = row.get(1);
        let env_id: String = row.get(2);
        let cfg_id: String = row.get(3);
        let raw: String = row.get(4);
        let ctx = EnvelopeContext {
            project_ref: Some(project_ref.clone()),
            scope: Some("application_configuration_revisions".to_owned()),
            name: Some(format!("{app_id}:{env_id}:{cfg_id}")),
            purpose: None,
        };
        if let Some(v2) =
            rewrap_legacy_v1_to_v2_for_init_db(&raw, secrets_key, legacy_key, Some(&ctx)).map_err(
                |e| {
                    InitDbError::Config(format!(
                        "failed to migrate application_configuration_revisions({project_ref}:{app_id}:{env_id}:{cfg_id}): {e}"
                    ))
                },
            )?
        {
            tx.execute(
                "UPDATE public.application_configuration_revisions
                 SET encrypted_configuration = $5
                 WHERE project_ref = $1
                   AND application_id = $2
                   AND environment_id = $3
                   AND configuration_id = $4::text::uuid",
                &[&project_ref, &app_id, &env_id, &cfg_id, &v2],
            )
            .await
            .map_err(|e| InitDbError::Postgres(e.to_string()))?;
            migrated += 1;
        }
    }

    // 6. public.project_tasks (payload->'auth'->>'authorization' & 'apikey')
    let task_rows = tx
        .query(
            "SELECT id::text, project_ref::text, payload::text
             FROM public.project_tasks
             WHERE payload IS NOT NULL
               AND (
                 COALESCE(payload->'auth'->>'authorization', '') LIKE 'enc:v1:%'
                 OR COALESCE(payload->'auth'->>'apikey', '') LIKE 'enc:v1:%'
               )
             ORDER BY id ASC",
            &[],
        )
        .await
        .map_err(|e| InitDbError::Postgres(e.to_string()))?;
    for row in task_rows {
        let id: String = row.get(0);
        let project_ref: Option<String> = row.get(1);
        let payload_raw: String = row.get(2);
        let (updated, count) = rewrap_project_task_payload_v1_for_init_db(
            &id,
            project_ref.as_deref(),
            &payload_raw,
            secrets_key,
            legacy_key,
        )?;
        if let Some(next_payload) = updated {
            tx.execute(
                "UPDATE public.project_tasks
                 SET payload = $2::text::jsonb, updated_at = NOW()
                 WHERE id = $1::text::uuid",
                &[&id, &next_payload],
            )
            .await
            .map_err(|e| InitDbError::Postgres(e.to_string()))?;
            migrated += count;
        }
    }

    let fp = secret_encryption_key_fingerprint(secrets_key)
        .map_err(|e| InitDbError::Config(e.to_string()))?;
    let rotated_i32 = i32::try_from(migrated).unwrap_or(i32::MAX);
    tx.execute(
        "INSERT INTO public.secret_encryption_checkpoints (
            scheme, key_fingerprint, rotated_count, verified_count, completed_at
         ) VALUES ('enc:v2', $1, $2, $2, NOW())
         ON CONFLICT (scheme, key_fingerprint)
         DO UPDATE SET
            rotated_count = public.secret_encryption_checkpoints.rotated_count + EXCLUDED.rotated_count,
            verified_count = GREATEST(public.secret_encryption_checkpoints.verified_count, EXCLUDED.verified_count),
            completed_at = NOW()",
        &[&fp, &rotated_i32],
    )
    .await
    .map_err(|e| InitDbError::Postgres(e.to_string()))?;

    Ok(migrated)
}

async fn has_unmigrated_legacy_secrets_in_tx(tx: &Transaction<'_>) -> Result<bool, InitDbError> {
    let row = tx
        .query_one(
            "SELECT (
                EXISTS (
                    SELECT 1 FROM public.projects
                    WHERE db_password IS NOT NULL
                       OR jwt_secret IS NOT NULL
                       OR anon_key IS NOT NULL
                       OR service_role_key IS NOT NULL
                       OR s3_secret_key IS NOT NULL
                       OR COALESCE(db_password_encrypted, '') LIKE 'enc:v1:%'
                       OR COALESCE(jwt_secret_encrypted, '') LIKE 'enc:v1:%'
                       OR COALESCE(anon_key_encrypted, '') LIKE 'enc:v1:%'
                       OR COALESCE(service_role_key_encrypted, '') LIKE 'enc:v1:%'
                       OR COALESCE(secret_key_encrypted, '') LIKE 'enc:v1:%'
                       OR COALESCE(s3_secret_key_encrypted, '') LIKE 'enc:v1:%'
                )
                OR EXISTS (SELECT 1 FROM public.project_secrets WHERE value LIKE 'enc:v1:%')
                OR EXISTS (SELECT 1 FROM public.project_control_secrets WHERE value_encrypted LIKE 'enc:v1:%')
                OR EXISTS (
                    SELECT 1 FROM public.project_webhooks
                    WHERE COALESCE(secret_encrypted, '') LIKE 'enc:v1:%'
                       OR COALESCE(previous_secret_encrypted, '') LIKE 'enc:v1:%'
                )
                OR EXISTS (
                    SELECT 1 FROM public.application_configuration_revisions
                    WHERE encrypted_configuration LIKE 'enc:v1:%'
                )
                OR EXISTS (
                    SELECT 1 FROM public.project_tasks
                    WHERE payload IS NOT NULL
                      AND (
                        COALESCE(payload->'auth'->>'authorization', '') LIKE 'enc:v1:%'
                        OR COALESCE(payload->'auth'->>'apikey', '') LIKE 'enc:v1:%'
                      )
                )
            ) AS needs_migration",
            &[],
        )
        .await
        .map_err(|e| InitDbError::Postgres(e.to_string()))?;
    Ok(row.get::<_, bool>("needs_migration"))
}

fn migrate_ai_gateway_dir_v1_for_init_db(
    dir: &std::path::Path,
    secrets_key: &str,
    legacy_key: Option<&str>,
) -> Result<usize, InitDbError> {
    if !dir.exists() {
        return Ok(0);
    }
    let entries = std::fs::read_dir(dir).map_err(|e| {
        InitDbError::Config(format!(
            "failed to read AI_GATEWAY_STATE_DIR {}: {e}",
            dir.display()
        ))
    })?;
    let mut paths: Vec<std::path::PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("json"))
        .collect();
    paths.sort();

    let mut migrated = 0usize;
    for path in paths {
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        let raw = std::fs::read_to_string(&path)
            .map_err(|e| InitDbError::Config(format!("failed to read {}: {e}", path.display())))?;
        let Ok(mut doc) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        let mut file_migrated = 0usize;

        if let Some(upstreams) = doc.get_mut("upstreams").and_then(Value::as_array_mut) {
            for (idx, upstream) in upstreams.iter_mut().enumerate() {
                let Some(obj) = upstream.as_object_mut() else {
                    continue;
                };
                let up_id = obj
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown")
                    .to_owned();
                for key_field in ["apiKey", "api_key", "apiKeySecretRef", "api_key_secret_ref"] {
                    let Some(cur) = obj
                        .get(key_field)
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned)
                    else {
                        continue;
                    };
                    let ctx = EnvelopeContext {
                        project_ref: Some(stem.to_owned()),
                        scope: Some("ai_gateway".to_owned()),
                        name: Some(format!("upstream:{up_id}:{idx}:{key_field}")),
                        purpose: None,
                    };
                    if let Some(v2_ct) = rewrap_legacy_v1_to_v2_for_init_db(
                        &cur,
                        secrets_key,
                        legacy_key,
                        Some(&ctx),
                    )
                    .map_err(|e| {
                        InitDbError::Config(format!(
                            "failed to migrate ai_gateway({stem}).upstreams[{up_id}].{key_field}: {e}"
                        ))
                    })? {
                        obj.insert(key_field.to_owned(), Value::String(v2_ct));
                        file_migrated += 1;
                    }
                }
            }
        }

        if let Some(hooks) = doc.get_mut("hooks").and_then(Value::as_object_mut) {
            for hook_field in [
                "internalToken",
                "internal_token",
                "internalTokenSecretRef",
                "internal_token_secret_ref",
            ] {
                let Some(cur) = hooks
                    .get(hook_field)
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned)
                else {
                    continue;
                };
                let ctx = EnvelopeContext {
                    project_ref: Some(stem.to_owned()),
                    scope: Some("ai_gateway".to_owned()),
                    name: Some(format!("hooks:{hook_field}")),
                    purpose: None,
                };
                if let Some(v2_ct) =
                    rewrap_legacy_v1_to_v2_for_init_db(&cur, secrets_key, legacy_key, Some(&ctx))
                        .map_err(|e| {
                            InitDbError::Config(format!(
                                "failed to migrate ai_gateway({stem}).hooks.{hook_field}: {e}"
                            ))
                        })?
                {
                    hooks.insert(hook_field.to_owned(), Value::String(v2_ct));
                    file_migrated += 1;
                }
            }
        }

        if file_migrated > 0 {
            let tmp = dir.join(format!(".{stem}.json.initdb.tmp"));
            let mut encoded = serde_json::to_vec_pretty(&doc).map_err(|e| {
                InitDbError::Config(format!("failed to serialize {}: {e}", path.display()))
            })?;
            encoded.push(b'\n');
            std::fs::write(&tmp, encoded).map_err(|e| {
                InitDbError::Config(format!("failed to write temp {}: {e}", tmp.display()))
            })?;
            std::fs::rename(&tmp, &path).map_err(|e| {
                let _ = std::fs::remove_file(&tmp);
                InitDbError::Config(format!(
                    "failed to rename {} -> {}: {e}",
                    tmp.display(),
                    path.display()
                ))
            })?;
            migrated += file_migrated;
        }
    }
    Ok(migrated)
}

async fn ensure_migration_markers(tx: &Transaction<'_>) -> Result<(), InitDbError> {
    for key in [
        AUDIT_CHAIN_SEQUENCE_MIGRATION_KEY,
        PROJECT_MUTATION_JOURNAL_MIGRATION_KEY,
        PROJECT_MUTATION_RECOVERY_CONTRACT_MIGRATION_KEY,
    ] {
        tx.execute(
            "INSERT INTO public.platform_schema_migrations (migration_key, details)
             VALUES ($1, '{\"bootstrapped_by\":\"supacloud-meta-db\"}'::jsonb)
             ON CONFLICT (migration_key) DO NOTHING",
            &[&key],
        )
        .await
        .map_err(|e| InitDbError::Postgres(e.to_string()))?;
    }
    Ok(())
}

pub async fn init_control_plane_database(cfg: &InitDbConfig) -> Result<InitDbReport, InitDbError> {
    let platform_v2_sql = render_platform_v2_sql(cfg.auth_runtime_owner_ref.as_deref())
        .map_err(InitDbError::Config)?;

    let (mut client, connection) = tokio_postgres::connect(&cfg.database_url, NoTls)
        .await
        .map_err(|e| InitDbError::Postgres(format!("failed to connect to DATABASE_URL: {e}")))?;

    tokio::spawn(async move {
        if let Err(err) = connection.await {
            tracing::warn!("meta-db bootstrap connection closed: {err}");
        }
    });

    let tx = client
        .transaction()
        .await
        .map_err(|e| InitDbError::Postgres(e.to_string()))?;

    if let Some(ref guard) = cfg.guard {
        verify_live_database_guard(&tx, guard).await?;
    }

    tx.batch_execute("SET LOCAL search_path TO public;")
        .await
        .map_err(|e| InitDbError::Postgres(e.to_string()))?;

    tx.batch_execute(CORE_DDL_SQL)
        .await
        .map_err(|e| InitDbError::Postgres(format!("CORE_DDL_SQL failed: {e}")))?;

    let db_password = extract_password_from_dsn(&cfg.database_url);
    let realtime_role_sql = format!(
        "DO $$
         BEGIN
           IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'supabase_realtime_admin') THEN
             CREATE ROLE supabase_realtime_admin LOGIN NOINHERIT CREATEROLE REPLICATION PASSWORD {pw};
           ELSE
             ALTER ROLE supabase_realtime_admin LOGIN NOINHERIT CREATEROLE REPLICATION PASSWORD {pw};
           END IF;
         END
         $$;",
        pw = sql_string_literal(&db_password)
    );
    // Optional on non-superuser connections: wrap in savepoint
    let _ = tx
        .batch_execute(&format!(
            "SAVEPOINT sp_rt_role; {realtime_role_sql} RELEASE SAVEPOINT sp_rt_role;"
        ))
        .await
        .or_else(|_| futures_fallback_rollback());
    if tx.query_one("SELECT 1", &[]).await.is_err() {
        tx.batch_execute("ROLLBACK TO SAVEPOINT sp_rt_role; RELEASE SAVEPOINT sp_rt_role;")
            .await
            .map_err(|e| InitDbError::Postgres(e.to_string()))?;
    }

    for (idx, step) in MIGRATION_STATEMENTS.iter().enumerate() {
        if step.swallow_error {
            let sp = format!("sp_mig_{idx}");
            if tx
                .batch_execute(&format!(
                    "SAVEPOINT {sp}; {}; RELEASE SAVEPOINT {sp};",
                    step.statement
                ))
                .await
                .is_err()
            {
                tx.batch_execute(&format!(
                    "ROLLBACK TO SAVEPOINT {sp}; RELEASE SAVEPOINT {sp};"
                ))
                .await
                .map_err(|e| InitDbError::Postgres(e.to_string()))?;
            }
        } else {
            tx.batch_execute(step.statement).await.map_err(|e| {
                InitDbError::Postgres(format!("migration '{}' failed: {e}", step.description))
            })?;
        }
    }

    tx.batch_execute(&platform_v2_sql)
        .await
        .map_err(|e| InitDbError::Postgres(format!("platform_v2 schema failed: {e}")))?;
    tx.batch_execute(APPLICATION_SUBSCHEMAS_SQL)
        .await
        .map_err(|e| InitDbError::Postgres(format!("application subschemas failed: {e}")))?;
    tx.batch_execute(NOTIFY_TASK_TRIGGER_SQL)
        .await
        .map_err(|e| InitDbError::Postgres(format!("notify trigger failed: {e}")))?;

    ensure_migration_markers(&tx).await?;

    let (opaque_keys_backfilled, plaintext_secrets_scrubbed, mut secret_envelopes_migrated) =
        if let Some(ref sec_key) = cfg.secrets_encryption_key {
            let (backfilled, scrubbed) = backfill_opaque_keys_and_scrub_plaintext(
                &tx,
                sec_key,
                cfg.previous_secrets_encryption_key.as_deref(),
            )
            .await?;
            let migrated = migrate_legacy_v1_envelopes_in_tx(
                &tx,
                sec_key,
                cfg.previous_secrets_encryption_key.as_deref(),
            )
            .await?;
            (backfilled, scrubbed, migrated)
        } else {
            if has_unmigrated_legacy_secrets_in_tx(&tx).await? {
                return Err(InitDbError::Config(
                    "SECRETS_ENCRYPTION_KEY (>= 32 chars) is required to migrate legacy enc:v1 or plaintext secrets during init-db".to_owned(),
                ));
            }
            (0, 0, 0)
        };

    let mut storage_tables_verified = 0usize;
    if cfg.initialize_storage_schema {
        tx.batch_execute(STORAGE_BOOTSTRAP_SQL)
            .await
            .map_err(|e| InitDbError::Postgres(format!("storage bootstrap failed: {e}")))?;
        let row = tx
            .query_one(
                "SELECT COUNT(*)::bigint AS cnt
                 FROM information_schema.tables
                 WHERE table_schema = 'storage'
                   AND table_name IN ('buckets', 'objects', 's3_multipart_uploads', 's3_multipart_uploads_parts')",
                &[],
            )
            .await
            .map_err(|e| InitDbError::Postgres(e.to_string()))?;
        let cnt: i64 = row.get("cnt");
        storage_tables_verified = usize::try_from(cnt.max(0)).unwrap_or(0);
        if storage_tables_verified < 4 {
            return Err(InitDbError::Postgres(format!(
                "Storage schema verification failed: expected 4 tables, got {storage_tables_verified}"
            )));
        }
    }

    let table_names: Vec<&str> = CORE_PUBLIC_TABLES.to_vec();
    let row = tx
        .query_one(
            "SELECT COUNT(*)::bigint AS cnt
             FROM information_schema.tables
             WHERE table_schema = 'public'
               AND table_name = ANY($1)",
            &[&table_names],
        )
        .await
        .map_err(|e| InitDbError::Postgres(e.to_string()))?;
    let cnt: i64 = row.get("cnt");
    let public_tables_verified = usize::try_from(cnt.max(0)).unwrap_or(0);
    if public_tables_verified < CORE_PUBLIC_TABLES.len() {
        return Err(InitDbError::Postgres(format!(
            "Public table verification failed: expected {}, got {public_tables_verified}",
            CORE_PUBLIC_TABLES.len()
        )));
    }

    tx.commit()
        .await
        .map_err(|e| InitDbError::Postgres(e.to_string()))?;

    if let Some(ref sec_key) = cfg.secrets_encryption_key {
        let ai_dir = std::env::var("AI_GATEWAY_STATE_DIR")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|| std::path::PathBuf::from("/var/lib/supacloud/ai-gateway"));
        if ai_dir.exists() {
            secret_envelopes_migrated += migrate_ai_gateway_dir_v1_for_init_db(
                &ai_dir,
                sec_key,
                cfg.previous_secrets_encryption_key.as_deref(),
            )?;
        }
    }

    Ok(InitDbReport {
        public_tables_verified,
        storage_tables_verified,
        opaque_keys_backfilled,
        plaintext_secrets_scrubbed,
        secret_envelopes_migrated,
    })
}

fn futures_fallback_rollback() -> Result<(), ()> {
    Err(())
}

pub async fn run_init_db_cli(args: &[String]) -> Result<(), (i32, String)> {
    let cfg = InitDbConfig::from_env_and_args(args).map_err(|e| (e.exit_code(), e.to_string()))?;
    let report = init_control_plane_database(&cfg)
        .await
        .map_err(|e| (e.exit_code(), e.to_string()))?;
    tracing::info!(
        public_tables = report.public_tables_verified,
        storage_tables = report.storage_tables_verified,
        opaque_keys_backfilled = report.opaque_keys_backfilled,
        plaintext_secrets_scrubbed = report.plaintext_secrets_scrubbed,
        secret_envelopes_migrated = report.secret_envelopes_migrated,
        "Control-plane metadata database initialized"
    );
    println!(
        "{}",
        serde_json::to_string(&report).unwrap_or_else(|_| "{\"status\":\"ok\"}".to_owned())
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use supacloud_runtime_core::security::encrypt_secret_v1;

    #[test]
    fn computes_exact_control_plane_database_fingerprint_and_validates_guard() {
        let id = ControlPlaneDatabaseIdentity {
            system_identifier: "7391827364519283746".to_owned(),
            database_oid: "16384".to_owned(),
            database_name: "supacloud_meta".to_owned(),
            database_owner: "postgres".to_owned(),
        };
        let fp = control_plane_database_fingerprint(&id);
        assert_eq!(fp.len(), 64);

        // Incomplete guard fails with exit code 78
        let err = parse_control_plane_guard(Some(&fp), None).unwrap_err();
        assert_eq!(err.exit_code(), CONTROL_PLANE_DATABASE_GUARD_EXIT_CODE);

        // Valid guard succeeds
        let guard = parse_control_plane_guard(Some(&fp), Some("000003A1-00000002-1"))
            .unwrap()
            .expect("guard");
        assert_eq!(guard.fingerprint, fp);
        assert_eq!(guard.snapshot, "000003A1-00000002-1");
    }

    #[test]
    fn init_db_rewraps_project_task_auth_v1_envelopes_idempotently() {
        let active = "0123456789abcdef0123456789abcdef-initdb-active";
        let prev = "fedcba9876543210fedcba9876543210-initdb-legacy";
        let v1_authz = encrypt_secret_v1("Bearer eyJ.task.jwt", active).unwrap();
        let v1_apikey = encrypt_secret_v1("sb_secret_task_key", prev).unwrap();
        let payload = json!({
            "__supacloud_bg_envelope": true,
            "auth": {
                "authorization": v1_authz,
                "apikey": v1_apikey
            }
        })
        .to_string();

        let (updated, count) = rewrap_project_task_payload_v1_for_init_db(
            "11111111-2222-3333-4444-555555555555",
            Some("proj_initdb"),
            &payload,
            active,
            Some(prev),
        )
        .unwrap();
        assert_eq!(count, 2);
        let updated_json = updated.expect("mutated");
        assert!(!updated_json.contains("enc:v1:"));
        assert!(updated_json.contains("enc:v2:"));

        let parsed: Value = serde_json::from_str(&updated_json).unwrap();
        let authz_v2 = parsed["auth"]["authorization"].as_str().unwrap();
        let apikey_v2 = parsed["auth"]["apikey"].as_str().unwrap();
        assert_eq!(
            decrypt_secret_if_needed(authz_v2, active, None).unwrap(),
            "Bearer eyJ.task.jwt"
        );
        assert_eq!(
            decrypt_secret_if_needed(apikey_v2, active, None).unwrap(),
            "sb_secret_task_key"
        );

        let (second, count2) = rewrap_project_task_payload_v1_for_init_db(
            "11111111-2222-3333-4444-555555555555",
            Some("proj_initdb"),
            &updated_json,
            active,
            None,
        )
        .unwrap();
        assert!(second.is_none());
        assert_eq!(count2, 0);
    }
}
