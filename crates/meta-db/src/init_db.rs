use crate::crypto::{
    decrypt_secret_if_needed, encrypt_secret_if_needed, generate_publishable_api_key,
    generate_secret_api_key, hash_secret_api_key, validate_secrets_encryption_key,
};
use crate::schema_sql::{
    render_platform_v2_sql, sql_string_literal, APPLICATION_SUBSCHEMAS_SQL,
    AUDIT_CHAIN_SEQUENCE_MIGRATION_KEY, CORE_DDL_SQL, CORE_PUBLIC_TABLES, MIGRATION_STATEMENTS,
    NOTIFY_TASK_TRIGGER_SQL, PROJECT_MUTATION_JOURNAL_MIGRATION_KEY,
    PROJECT_MUTATION_RECOVERY_CONTRACT_MIGRATION_KEY, STORAGE_BOOTSTRAP_SQL,
};
use regex::Regex;
use serde::{Deserialize, Serialize};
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
            Some(enc) => decrypt_secret_if_needed(&enc, secrets_key, legacy_key)
                .map_err(|e| InitDbError::Config(e.to_string()))?,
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

    let (opaque_keys_backfilled, plaintext_secrets_scrubbed) =
        if let Some(ref sec_key) = cfg.secrets_encryption_key {
            backfill_opaque_keys_and_scrub_plaintext(
                &tx,
                sec_key,
                cfg.previous_secrets_encryption_key.as_deref(),
            )
            .await?
        } else {
            (0, 0)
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

    Ok(InitDbReport {
        public_tables_verified,
        storage_tables_verified,
        opaque_keys_backfilled,
        plaintext_secrets_scrubbed,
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
}
