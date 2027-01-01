//! Zero-Password-Reset GoTrue (`supa_<ref>.auth.users`) -> FerrisKey (`v0.10.x`) migration planner.
//!
//! Enforces upstream FerrisKey Supabase importer contracts:
//! 1. Original `auth.users.id` UUID is preserved verbatim (`--source-preserve-ids` / explicit `id`),
//!    keeping `sub` identical so every PostgreSQL `FORCE ROW LEVEL SECURITY` (`auth.uid()`) policy
//!    retains 100% row ownership.
//! 2. Bcrypt password hashes are validated strictly against FerrisKey's accepted envelope:
//!    prefix `$2a$`, `$2b$`, or `$2y$`, cost factor `04..=14`, and 53-character Modular Crypt
//!    hash body (`60` characters total). Valid bcrypt hashes import directly and transparently
//!    re-encode to `Argon2id` on first successful login.
//! 3. Role names in `app_metadata.role` / `app_metadata.roles` are sanitized so `:` (reserved by
//!    FerrisKey for client-scoped roles) is replaced with `_`.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum BcryptHashDisposition {
    /// Accepted by FerrisKey (`$2a$` / `$2b$` / `$2y$`, cost `4..=14`, 60 chars) for transparent Argon2id upgrade on first login.
    ValidBcrypt { variant: String, cost: u8 },
    /// No password hash set (OAuth, Magic Link, WeChat, or SMS OTP user).
    EmptyPasswordless,
    /// Non-conforming hash (e.g. cost > 14, legacy scrypt/argon2, or malformed length) excluded from password CSV without aborting user import.
    UnsupportedFormat { reason: String },
}

/// Validates a GoTrue `auth.users.encrypted_password` string against FerrisKey's exact
/// bcrypt import contract (`$2a$`/`$2b$`/`$2y$`, cost `4..=14`, 60 total ASCII characters).
pub fn classify_bcrypt_hash(raw_hash: Option<&str>) -> BcryptHashDisposition {
    let Some(trimmed) = raw_hash.map(str::trim).filter(|s| !s.is_empty()) else {
        return BcryptHashDisposition::EmptyPasswordless;
    };
    if trimmed.len() != 60 {
        return BcryptHashDisposition::UnsupportedFormat {
            reason: format!(
                "expected 60-char bcrypt MCF hash, got {} chars",
                trimmed.len()
            ),
        };
    }
    let bytes = trimmed.as_bytes();
    if bytes[0] != b'$' || bytes[3] != b'$' || bytes[6] != b'$' {
        return BcryptHashDisposition::UnsupportedFormat {
            reason: "invalid Modular Crypt Format delimiters".to_owned(),
        };
    }
    let variant = &trimmed[1..3];
    if !matches!(variant, "2a" | "2b" | "2y") {
        return BcryptHashDisposition::UnsupportedFormat {
            reason: format!("unsupported bcrypt variant '${variant}$' (expected 2a, 2b, or 2y)"),
        };
    }
    let Ok(cost) = trimmed[4..6].parse::<u8>() else {
        return BcryptHashDisposition::UnsupportedFormat {
            reason: "non-numeric bcrypt cost factor".to_owned(),
        };
    };
    if !(4..=14).contains(&cost) {
        return BcryptHashDisposition::UnsupportedFormat {
            reason: format!("bcrypt cost {cost} outside FerrisKey supported range 4..=14"),
        };
    }
    let body = &trimmed[7..];
    if body.len() != 53
        || !body
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'/'))
    {
        return BcryptHashDisposition::UnsupportedFormat {
            reason: "bcrypt 53-char Radix-64 body contains invalid characters".to_owned(),
        };
    }
    BcryptHashDisposition::ValidBcrypt {
        variant: variant.to_owned(),
        cost,
    }
}

/// Replaces `:` with `_` because FerrisKey reserves `:` for `<client_id>:<role>` namespaces.
pub fn sanitize_ferriskey_role_name(raw_role: &str) -> Option<String> {
    let cleaned = raw_role.trim().replace(':', "_");
    (!cleaned.is_empty()).then_some(cleaned)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GoTrueSourceUserRecord {
    pub id: Uuid,
    pub email: Option<String>,
    pub email_confirmed: bool,
    pub phone: Option<String>,
    pub phone_confirmed: bool,
    pub encrypted_password: Option<String>,
    pub raw_user_meta_data: Value,
    pub raw_app_meta_data: Value,
    pub is_anonymous: bool,
    pub deleted: bool,
    pub banned: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MigratedFerrisKeyUserPlan {
    pub id: Uuid,
    pub username: String,
    pub email: Option<String>,
    pub email_verified: bool,
    pub phone: Option<String>,
    pub phone_verified: bool,
    pub enabled: bool,
    pub roles: Vec<String>,
    #[serde(skip_serializing)]
    pub bcrypt_hash_for_import: Option<String>,
    pub password_disposition: BcryptHashDisposition,
    pub user_metadata: Value,
    pub app_metadata: Value,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct MigrationBatchSummary {
    pub total_source_users: usize,
    pub eligible_users: usize,
    pub skipped_deleted: usize,
    pub skipped_anonymous: usize,
    pub bcrypt_preserved_count: usize,
    pub passwordless_count: usize,
    pub unsupported_hash_count: usize,
    pub sanitized_colon_roles: usize,
}

pub fn plan_gotrue_user_migration(
    source_users: &[GoTrueSourceUserRecord],
    include_deleted: bool,
    include_anonymous: bool,
) -> (Vec<MigratedFerrisKeyUserPlan>, MigrationBatchSummary) {
    let mut plans = Vec::with_capacity(source_users.len());
    let mut summary = MigrationBatchSummary {
        total_source_users: source_users.len(),
        ..MigrationBatchSummary::default()
    };

    for src in source_users {
        if src.deleted && !include_deleted {
            summary.skipped_deleted += 1;
            continue;
        }
        if src.is_anonymous && !include_anonymous {
            summary.skipped_anonymous += 1;
            continue;
        }
        summary.eligible_users += 1;

        let clean_email = src
            .email
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let clean_phone = src
            .phone
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);

        let username = clean_email
            .clone()
            .or_else(|| clean_phone.clone())
            .unwrap_or_else(|| format!("user_{}", src.id.simple()));

        let mut roles = vec!["authenticated".to_owned()];
        if let Some(app_obj) = src.raw_app_meta_data.as_object() {
            if let Some(single_role) = app_obj.get("role").and_then(Value::as_str) {
                if single_role.contains(':') {
                    summary.sanitized_colon_roles += 1;
                }
                if let Some(r) = sanitize_ferriskey_role_name(single_role) {
                    if !roles.contains(&r) {
                        roles.push(r);
                    }
                }
            }
            if let Some(arr) = app_obj.get("roles").and_then(Value::as_array) {
                for item in arr.iter().filter_map(Value::as_str) {
                    if item.contains(':') {
                        summary.sanitized_colon_roles += 1;
                    }
                    if let Some(r) = sanitize_ferriskey_role_name(item) {
                        if !roles.contains(&r) {
                            roles.push(r);
                        }
                    }
                }
            }
        }

        let disposition = classify_bcrypt_hash(src.encrypted_password.as_deref());
        let bcrypt_hash_for_import = match disposition {
            BcryptHashDisposition::ValidBcrypt { .. } => {
                summary.bcrypt_preserved_count += 1;
                src.encrypted_password
                    .as_deref()
                    .map(|s| s.trim().to_owned())
            }
            BcryptHashDisposition::EmptyPasswordless => {
                summary.passwordless_count += 1;
                None
            }
            BcryptHashDisposition::UnsupportedFormat { .. } => {
                summary.unsupported_hash_count += 1;
                None
            }
        };

        let mut app_meta = src
            .raw_app_meta_data
            .as_object()
            .cloned()
            .unwrap_or_default();
        app_meta.insert("roles".to_owned(), json!(roles));
        app_meta.insert(
            "migrated_to".to_owned(),
            Value::String("ferriskey".to_owned()),
        );

        plans.push(MigratedFerrisKeyUserPlan {
            id: src.id,
            username,
            email: clean_email,
            email_verified: src.email_confirmed,
            phone: clean_phone,
            phone_verified: src.phone_confirmed,
            enabled: !src.banned && !src.deleted,
            roles,
            bcrypt_hash_for_import,
            password_disposition: disposition,
            user_metadata: src.raw_user_meta_data.clone(),
            app_metadata: Value::Object(app_meta),
        });
    }

    (plans, summary)
}

/// Renders the exact `id,encrypted_password` CSV consumed by
/// `ferris-ctl realm import --from supabase --source-passwords <csv> --source-preserve-ids`.
pub fn export_gotrue_passwords_csv(plans: &[MigratedFerrisKeyUserPlan]) -> String {
    let mut out = String::from("id,encrypted_password\n");
    for p in plans {
        if let Some(ref hash) = p.bcrypt_hash_for_import {
            out.push_str(&p.id.to_string());
            out.push(',');
            out.push_str(hash);
            out.push('\n');
        }
    }
    out
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FerrisCtlImportSpec {
    pub source_url: String,
    pub passwords_csv_path: String,
    pub target_realm: String,
    pub include_unconfirmed: bool,
    pub dry_run: bool,
}

/// Builds the argument vector for upstream `ferris-ctl realm import --from supabase`
/// (without interpolating `source_token` into shell logs; pass `SUPABASE_SERVICE_ROLE_KEY` via env or `--source-token` argv).
pub fn build_ferris_ctl_import_command(
    spec: &FerrisCtlImportSpec,
    source_token: &str,
) -> Vec<String> {
    let mut args = vec![
        "realm".to_owned(),
        "import".to_owned(),
        "--from".to_owned(),
        "supabase".to_owned(),
        "--source-url".to_owned(),
        spec.source_url.clone(),
        "--source-token".to_owned(),
        source_token.to_owned(),
        "--source-passwords".to_owned(),
        spec.passwords_csv_path.clone(),
        "--source-preserve-ids".to_owned(),
        "--target-realm".to_owned(),
        spec.target_realm.clone(),
    ];
    if spec.include_unconfirmed {
        args.push("--source-include-unconfirmed".to_owned());
    }
    if spec.dry_run {
        args.push("--dry-run".to_owned());
    }
    args
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_ferriskey_bcrypt_rules_preserves_uuid_sub_and_sanitizes_colon_roles() {
        let valid_2a = "$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy";
        assert_eq!(
            classify_bcrypt_hash(Some(valid_2a)),
            BcryptHashDisposition::ValidBcrypt {
                variant: "2a".to_owned(),
                cost: 10
            }
        );

        let high_cost = "$2b$15$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy";
        assert!(matches!(
            classify_bcrypt_hash(Some(high_cost)),
            BcryptHashDisposition::UnsupportedFormat { .. }
        ));
        assert_eq!(
            classify_bcrypt_hash(Some("")),
            BcryptHashDisposition::EmptyPasswordless
        );

        let uid_1 = Uuid::parse_str("550e8400-e29b-41d4-a716-446655440000").unwrap();
        let uid_2 = Uuid::parse_str("660e8400-e29b-41d4-a716-446655440001").unwrap();
        let (plans, summary) = plan_gotrue_user_migration(
            &[
                GoTrueSourceUserRecord {
                    id: uid_1,
                    email: Some("founder@seagoo.cn".to_owned()),
                    email_confirmed: true,
                    phone: Some("+8613800138000".to_owned()),
                    phone_confirmed: true,
                    encrypted_password: Some(valid_2a.to_owned()),
                    raw_user_meta_data: json!({ "nickname": "创始人" }),
                    raw_app_meta_data: json!({ "role": "tenant:owner", "roles": ["erp:auditor"] }),
                    is_anonymous: false,
                    deleted: false,
                    banned: false,
                },
                GoTrueSourceUserRecord {
                    id: uid_2,
                    email: None,
                    email_confirmed: false,
                    phone: Some("+8613900139000".to_owned()),
                    phone_confirmed: true,
                    encrypted_password: None,
                    raw_user_meta_data: json!({}),
                    raw_app_meta_data: json!({}),
                    is_anonymous: false,
                    deleted: false,
                    banned: false,
                },
            ],
            false,
            false,
        );
        assert_eq!(summary.eligible_users, 2);
        assert_eq!(summary.bcrypt_preserved_count, 1);
        assert_eq!(summary.passwordless_count, 1);
        assert_eq!(summary.sanitized_colon_roles, 2);
        assert_eq!(plans[0].id, uid_1);
        assert!(plans[0].roles.contains(&"tenant_owner".to_owned()));
        assert!(plans[0].roles.contains(&"erp_auditor".to_owned()));

        let csv = export_gotrue_passwords_csv(&plans);
        assert!(csv.contains(&format!("{uid_1},{valid_2a}")));
        assert!(!csv.contains(&uid_2.to_string()));
    }
}
