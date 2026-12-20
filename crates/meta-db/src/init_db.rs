//! `--init-db` idempotent control-plane metadata bootstrap & opaque API key backfill.

use crate::identity::{
    assert_live_control_plane_database_guard, expected_control_plane_database_guard,
    ControlPlaneDatabaseError,
};
use crate::pool::{redact_database_url, MetaDbPool};
use crate::schema_sql::{CORE_CONTROL_PLANE_DDL, PLATFORM_V2_AND_DELIVERY_DDL};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio_postgres::NoTls;
use tracing::info;

const CONTROL_PLANE_INIT_LOCK_NS: i32 = 0x5355_5041; // "SUPA"
const CONTROL_PLANE_INIT_LOCK_KEY: i32 = 0x494e_4954; // "INIT"

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InitDbReport {
    pub database_name: String,
    pub database_user: String,
    pub default_organization_created: bool,
    pub backfilled_opaque_key_projects: usize,
}

fn random_opaque_suffix(byte_len: usize) -> Result<String, ControlPlaneDatabaseError> {
    let rng = SystemRandom::new();
    let mut buf = vec![0u8; byte_len];
    rng.fill(&mut buf)
        .map_err(|_| ControlPlaneDatabaseError::Database("CSPRNG failure".to_owned()))?;
    Ok(URL_SAFE_NO_PAD.encode(&buf))
}

pub fn generate_publishable_api_key() -> Result<String, ControlPlaneDatabaseError> {
    Ok(format!("sb_publishable_{}", random_opaque_suffix(24)?))
}

pub fn generate_secret_api_key() -> Result<String, ControlPlaneDatabaseError> {
    Ok(format!("sb_secret_{}", random_opaque_suffix(32)?))
}

pub fn hash_secret_api_key(secret_key: &str) -> String {
    hex::encode(Sha256::digest(secret_key.as_bytes()))
}

pub async fn init_control_plane_database(
    database_url: &str,
    expected_fingerprint: Option<&str>,
    expected_snapshot: Option<&str>,
) -> Result<InitDbReport, ControlPlaneDatabaseError> {
    let guard = expected_control_plane_database_guard(expected_fingerprint, expected_snapshot)?;
    info!(
        redacted_dsn = %redact_database_url(database_url),
        guarded = guard.is_some(),
        "Initializing SupaCloud control-plane metadata database"
    );

    let (mut client, connection) =
        tokio_postgres::connect(database_url, NoTls)
            .await
            .map_err(|e| {
                ControlPlaneDatabaseError::Database(format!(
                    "Failed to connect to DATABASE_URL: {e}"
                ))
            })?;
    tokio::spawn(async move {
        let _ = connection.await;
    });

    let tx = client
        .transaction()
        .await
        .map_err(|e| ControlPlaneDatabaseError::Database(e.to_string()))?;

    if let Some(ref g) = guard {
        assert_live_control_plane_database_guard(&tx, g).await?;
    }

    MetaDbPool::acquire_advisory_xact_lock(
        &tx,
        CONTROL_PLANE_INIT_LOCK_NS,
        CONTROL_PLANE_INIT_LOCK_KEY,
    )
    .await
    .map_err(ControlPlaneDatabaseError::Database)?;

    tx.batch_execute("SET LOCAL search_path TO public;")
        .await
        .map_err(|e| ControlPlaneDatabaseError::Database(e.to_string()))?;

    let who = tx
        .query_one("SELECT current_database() AS db, current_user AS usr", &[])
        .await
        .map_err(|e| ControlPlaneDatabaseError::Database(e.to_string()))?;
    let database_name: String = who.get("db");
    let database_user: String = who.get("usr");

    tx.batch_execute(CORE_CONTROL_PLANE_DDL)
        .await
        .map_err(|e| {
            ControlPlaneDatabaseError::Database(format!("Core control-plane DDL failed: {e}"))
        })?;
    tx.batch_execute(PLATFORM_V2_AND_DELIVERY_DDL)
        .await
        .map_err(|e| {
            ControlPlaneDatabaseError::Database(format!(
                "Platform v2 control-plane DDL failed: {e}"
            ))
        })?;

    let inserted_org = tx
        .execute(
            "INSERT INTO organizations (name, slug, plan)
             VALUES ('SupaCloud', 'default', 'enterprise')
             ON CONFLICT (slug) DO NOTHING",
            &[],
        )
        .await
        .map_err(|e| ControlPlaneDatabaseError::Database(e.to_string()))?;

    let missing_keys = tx
        .query(
            "SELECT ref, publishable_key
             FROM projects
             WHERE publishable_key IS NULL
                OR secret_key_hash IS NULL
                OR secret_key_encrypted IS NULL",
            &[],
        )
        .await
        .map_err(|e| ControlPlaneDatabaseError::Database(e.to_string()))?;

    let mut backfilled = 0usize;
    for row in missing_keys {
        let project_ref: String = row.get("ref");
        let existing_pub: Option<String> = row.get("publishable_key");
        let pub_key = match existing_pub.filter(|s| !s.is_empty()) {
            Some(k) => k,
            None => generate_publishable_api_key()?,
        };
        let sec_key = generate_secret_api_key()?;
        let sec_hash = hash_secret_api_key(&sec_key);
        tx.execute(
            "UPDATE projects
             SET publishable_key = $1,
                 secret_key_hash = $2,
                 secret_key_encrypted = COALESCE(secret_key_encrypted, $3),
                 updated_at = NOW()
             WHERE ref = $4",
            &[&pub_key, &sec_hash, &sec_key, &project_ref],
        )
        .await
        .map_err(|e| ControlPlaneDatabaseError::Database(e.to_string()))?;
        backfilled += 1;
    }

    for key in [
        "audit_chain_sequence_v1",
        "project_mutation_journal_v2",
        "control_plane_rust_meta_db_v1",
    ] {
        tx.execute(
            "INSERT INTO platform_schema_migrations (migration_key)
             VALUES ($1)
             ON CONFLICT (migration_key) DO NOTHING",
            &[&key],
        )
        .await
        .map_err(|e| ControlPlaneDatabaseError::Database(e.to_string()))?;
    }

    tx.commit()
        .await
        .map_err(|e| ControlPlaneDatabaseError::Database(e.to_string()))?;

    Ok(InitDbReport {
        database_name,
        database_user,
        default_organization_created: inserted_org > 0,
        backfilled_opaque_key_projects: backfilled,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generates_canonical_opaque_keys_and_sha256_digests() {
        let pub_key = generate_publishable_api_key().unwrap();
        let sec_key = generate_secret_api_key().unwrap();
        assert!(pub_key.starts_with("sb_publishable_"));
        assert!(sec_key.starts_with("sb_secret_"));
        assert_ne!(pub_key, generate_publishable_api_key().unwrap());

        let digest = hash_secret_api_key(&sec_key);
        assert_eq!(digest.len(), 64);
        assert_eq!(digest, hash_secret_api_key(&sec_key));
    }
}
