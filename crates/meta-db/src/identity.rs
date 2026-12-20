//! Control-plane physical PostgreSQL identity & upgrade snapshot guard.
//!
//! Exact 1:1 Rust port of `packages/management-api/src/db/control-plane-database-identity.ts`.

use regex::Regex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::sync::LazyLock;
use thiserror::Error;
use tokio_postgres::{GenericClient, Transaction};

pub const CONTROL_PLANE_DATABASE_FINGERPRINT_ENV: &str =
    "SUPACLOUD_EXPECTED_CONTROL_PLANE_DATABASE_FINGERPRINT";
pub const CONTROL_PLANE_DATABASE_SNAPSHOT_ENV: &str =
    "SUPACLOUD_EXPECTED_CONTROL_PLANE_DATABASE_SNAPSHOT";
pub const CONTROL_PLANE_DATABASE_GUARD_EXIT_CODE: i32 = 78;

static DATABASE_FINGERPRINT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[0-9a-f]{64}$").expect("valid sha256 regex"));
static SYSTEM_IDENTIFIER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\d{1,20}$").expect("valid system_identifier regex"));
static DATABASE_OID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[1-9]\d{0,9}$").expect("valid database_oid regex"));
static SNAPSHOT_ID_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^[0-9A-F]{8}-[0-9A-F]{8}-\d+$").expect("valid snapshot regex")
});

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlPlaneDatabaseIdentity {
    pub system_identifier: String,
    pub database_oid: String,
    pub database_name: String,
    pub database_owner: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ControlPlaneDatabaseGuard {
    pub fingerprint: String,
    pub snapshot: String,
}

#[derive(Debug, Error)]
pub enum ControlPlaneDatabaseError {
    #[error("{0}")]
    Guard(String),
    #[error("{0}")]
    Database(String),
}

impl ControlPlaneDatabaseError {
    pub fn exit_code(&self) -> i32 {
        match self {
            Self::Guard(_) => CONTROL_PLANE_DATABASE_GUARD_EXIT_CODE,
            Self::Database(_) => 1,
        }
    }
}

fn validate_postgres_identifier(
    raw: &str,
    field: &str,
) -> Result<String, ControlPlaneDatabaseError> {
    if raw.is_empty() || raw.len() > 63 || raw.bytes().any(|b| b <= 0x1f || b == 0x7f) {
        return Err(ControlPlaneDatabaseError::Database(format!(
            "Control-plane database {field} is invalid"
        )));
    }
    Ok(raw.to_owned())
}

pub fn control_plane_database_fingerprint(identity: &ControlPlaneDatabaseIdentity) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"supacloud.control-plane-database-identity.v1\0");
    let joined = [
        identity.system_identifier.as_str(),
        identity.database_oid.as_str(),
        identity.database_name.as_str(),
        identity.database_owner.as_str(),
    ]
    .join("\0");
    hasher.update(joined.as_bytes());
    hex::encode(hasher.finalize())
}

pub fn parse_expected_control_plane_database_fingerprint(raw: &str) -> Result<String, String> {
    if !DATABASE_FINGERPRINT_RE.is_match(raw) {
        return Err(format!(
            "{CONTROL_PLANE_DATABASE_FINGERPRINT_ENV} must be a lowercase SHA-256 fingerprint"
        ));
    }
    Ok(raw.to_owned())
}

pub fn parse_expected_control_plane_database_snapshot(raw: &str) -> Result<String, String> {
    if !SNAPSHOT_ID_RE.is_match(raw) {
        return Err(format!(
            "{CONTROL_PLANE_DATABASE_SNAPSHOT_ENV} must be a PostgreSQL snapshot identifier"
        ));
    }
    Ok(raw.to_owned())
}

pub fn expected_control_plane_database_guard(
    expected_fingerprint: Option<&str>,
    expected_snapshot: Option<&str>,
) -> Result<Option<ControlPlaneDatabaseGuard>, ControlPlaneDatabaseError> {
    match (expected_fingerprint, expected_snapshot) {
        (None, None) => Ok(None),
        (None, Some(_)) | (Some(_), None) => Err(ControlPlaneDatabaseError::Guard(
            "Control-plane upgrade database identity guard is incomplete".to_owned(),
        )),
        (Some(fp), Some(snap)) => {
            let fingerprint =
                parse_expected_control_plane_database_fingerprint(fp).map_err(|_| {
                    ControlPlaneDatabaseError::Guard(
                        "Control-plane upgrade database identity guard is invalid".to_owned(),
                    )
                })?;
            let snapshot = parse_expected_control_plane_database_snapshot(snap).map_err(|_| {
                ControlPlaneDatabaseError::Guard(
                    "Control-plane upgrade database identity guard is invalid".to_owned(),
                )
            })?;
            Ok(Some(ControlPlaneDatabaseGuard {
                fingerprint,
                snapshot,
            }))
        }
    }
}

pub fn expected_control_plane_database_guard_from_env(
) -> Result<Option<ControlPlaneDatabaseGuard>, ControlPlaneDatabaseError> {
    let fp = std::env::var(CONTROL_PLANE_DATABASE_FINGERPRINT_ENV).ok();
    let snap = std::env::var(CONTROL_PLANE_DATABASE_SNAPSHOT_ENV).ok();
    expected_control_plane_database_guard(fp.as_deref(), snap.as_deref())
}

pub async fn inspect_control_plane_database_identity<C: GenericClient>(
    client: &C,
) -> Result<ControlPlaneDatabaseIdentity, ControlPlaneDatabaseError> {
    let row = client
        .query_opt(
            "SELECT (pg_control_system()).system_identifier::text AS system_identifier,
                    database.oid::text AS database_oid,
                    database.datname AS database_name,
                    pg_get_userbyid(database.datdba) AS database_owner
             FROM pg_database AS database
             WHERE database.datname = current_database()",
            &[],
        )
        .await
        .map_err(|e| ControlPlaneDatabaseError::Database(e.to_string()))?
        .ok_or_else(|| {
            ControlPlaneDatabaseError::Database(
                "Control-plane physical database identity is unavailable".to_owned(),
            )
        })?;

    let system_identifier: String = row.get("system_identifier");
    let database_oid: String = row.get("database_oid");
    let database_name: String = row.get("database_name");
    let database_owner: String = row.get("database_owner");

    if !SYSTEM_IDENTIFIER_RE.is_match(&system_identifier)
        || !DATABASE_OID_RE.is_match(&database_oid)
    {
        return Err(ControlPlaneDatabaseError::Database(
            "Control-plane physical database identity is unavailable".to_owned(),
        ));
    }

    Ok(ControlPlaneDatabaseIdentity {
        system_identifier,
        database_oid,
        database_name: validate_postgres_identifier(&database_name, "name")?,
        database_owner: validate_postgres_identifier(&database_owner, "owner")?,
    })
}

pub async fn assert_live_control_plane_database_guard(
    tx: &Transaction<'_>,
    guard: &ControlPlaneDatabaseGuard,
) -> Result<(), ControlPlaneDatabaseError> {
    tx.batch_execute(&format!(
        "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ; SET TRANSACTION SNAPSHOT '{}';",
        guard.snapshot
    ))
    .await
    .map_err(|_| {
        ControlPlaneDatabaseError::Guard(
            "Control-plane database identity guard could not verify the live backup snapshot"
                .to_owned(),
        )
    })?;

    let identity = inspect_control_plane_database_identity(tx)
        .await
        .map_err(|_| {
            ControlPlaneDatabaseError::Guard(
                "Control-plane database identity guard could not verify the live backup snapshot"
                    .to_owned(),
            )
        })?;
    let actual = control_plane_database_fingerprint(&identity);
    if actual != guard.fingerprint {
        return Err(ControlPlaneDatabaseError::Guard(
            "Control-plane database identity does not match the verified upgrade backup".to_owned(),
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn computes_deterministic_v1_database_fingerprint() {
        let id = ControlPlaneDatabaseIdentity {
            system_identifier: "7391847291847291847".to_owned(),
            database_oid: "16384".to_owned(),
            database_name: "supacloud_meta".to_owned(),
            database_owner: "postgres".to_owned(),
        };
        let fp = control_plane_database_fingerprint(&id);
        assert_eq!(fp.len(), 64);
        assert!(fp
            .chars()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));

        let altered = ControlPlaneDatabaseIdentity {
            database_name: "supacloud_meta_other".to_owned(),
            ..id.clone()
        };
        assert_ne!(fp, control_plane_database_fingerprint(&altered));
    }

    #[test]
    fn rejects_incomplete_or_malformed_identity_guards_with_exit_code_78() {
        assert_eq!(
            expected_control_plane_database_guard(None, None).unwrap(),
            None
        );

        let incomplete =
            expected_control_plane_database_guard(Some(&"a".repeat(64)), None).unwrap_err();
        assert_eq!(incomplete.exit_code(), 78);

        let invalid_snap =
            expected_control_plane_database_guard(Some(&"a".repeat(64)), Some("invalid-snapshot"))
                .unwrap_err();
        assert_eq!(invalid_snap.exit_code(), 78);

        let valid = expected_control_plane_database_guard(
            Some(&"b".repeat(64)),
            Some("000003A1-00000001-1"),
        )
        .unwrap()
        .expect("guard present");
        assert_eq!(valid.snapshot, "000003A1-00000001-1");
    }
}
