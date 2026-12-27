//! Idempotent `enc:v1:` -> `enc:v2:` KMS secret envelope re-encryption and zero-`v1`
//! verification CLI (`supacloud-platformd migrate-secret-envelopes`).
//!
//! Covers all encrypted control-plane PostgreSQL tables (`projects`, `project_secrets`,
//! `project_control_secrets`, `project_webhooks`, `application_configuration_revisions`,
//! `project_tasks` JSONB `auth.{authorization,apikey}`) and `ai-gateway` persistent
//! `<project_ref>.json` upstream/hook secret files.

use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use supacloud_opsd::tokio_postgres::{self, GenericClient, NoTls};
use supacloud_runtime_core::security::{
    decrypt_envelope_v2_local, decrypt_secret_v1, encrypt_secret_envelope_v2,
    local_kms_keyring_for_explicit_material, local_kms_keyring_from_env,
    previous_secrets_encryption_key_from_env, EnvelopeContext, ENC_V1_PREFIX, ENC_V2_PREFIX,
};
use uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum MigrationMode {
    DryRun,
    Apply,
    Verify,
}

impl MigrationMode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::DryRun => "dry-run",
            Self::Apply => "apply",
            Self::Verify => "verify",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SecretEnvelopeMigrationArgs {
    pub mode: MigrationMode,
    pub ai_gateway_dir: Option<PathBuf>,
    pub skip_db: bool,
    pub json_output: bool,
}

pub fn parse_migrate_secret_envelopes_args(
    args: &[String],
) -> Result<SecretEnvelopeMigrationArgs, String> {
    let mut mode: Option<MigrationMode> = None;
    let mut ai_gateway_dir: Option<PathBuf> = None;
    let mut skip_db = false;
    let mut json_output = false;

    let mut idx = 0usize;
    while idx < args.len() {
        match args[idx].as_str() {
            "--dry-run" => {
                if mode.replace(MigrationMode::DryRun).is_some() {
                    return Err("Conflicting migrate-secret-envelopes modes".to_owned());
                }
                idx += 1;
            }
            "--apply" => {
                if mode.replace(MigrationMode::Apply).is_some() {
                    return Err("Conflicting migrate-secret-envelopes modes".to_owned());
                }
                idx += 1;
            }
            "--verify" => {
                if mode.replace(MigrationMode::Verify).is_some() {
                    return Err("Conflicting migrate-secret-envelopes modes".to_owned());
                }
                idx += 1;
            }
            "--skip-db" => {
                skip_db = true;
                idx += 1;
            }
            "--json" => {
                json_output = true;
                idx += 1;
            }
            "--ai-gateway-dir" => {
                let val = args
                    .get(idx + 1)
                    .map(String::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| "Missing path for --ai-gateway-dir".to_owned())?;
                ai_gateway_dir = Some(PathBuf::from(val));
                idx += 2;
            }
            "--help" | "-h" => {
                return Err(
                    "Usage: supacloud-platformd migrate-secret-envelopes [--dry-run|--apply|--verify] [--ai-gateway-dir <dir>] [--skip-db] [--json]"
                        .to_owned(),
                );
            }
            other => {
                return Err(format!(
                    "Unknown migrate-secret-envelopes argument: {other}"
                ));
            }
        }
    }

    let resolved_ai_dir = ai_gateway_dir.unwrap_or_else(|| {
        std::env::var("AI_GATEWAY_STATE_DIR")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("/var/lib/supacloud/ai-gateway"))
    });

    Ok(SecretEnvelopeMigrationArgs {
        mode: mode.unwrap_or(MigrationMode::DryRun),
        ai_gateway_dir: Some(resolved_ai_dir),
        skip_db,
        json_output,
    })
}

#[derive(Debug, Clone, Default, Serialize, PartialEq, Eq)]
pub struct TargetEnvelopeStats {
    pub scanned_encrypted: usize,
    pub already_v2: usize,
    pub v1_found: usize,
    pub migrated_to_v2: usize,
    pub remaining_v1: usize,
    pub failed: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct SecretEnvelopeMigrationReport {
    pub schema_version: u8,
    pub mode: String,
    pub key_fingerprint: String,
    pub ready_for_v1_retirement: bool,
    pub total_v1_found: usize,
    pub total_migrated_to_v2: usize,
    pub total_already_v2: usize,
    pub total_remaining_v1: usize,
    pub total_failed: usize,
    pub targets: BTreeMap<String, TargetEnvelopeStats>,
    pub errors: Vec<String>,
}

/// Preserves the canonical `SHA256("supacloud:enc:v1:\0" || key)` checkpoint domain separator.
pub fn compute_secret_key_fingerprint(encryption_key: &str) -> Result<String, String> {
    if encryption_key.len() < 32 {
        return Err("SECRETS_ENCRYPTION_KEY must contain at least 32 characters".to_owned());
    }
    let mut hasher = Sha256::new();
    hasher.update(b"supacloud:enc:v1:\0");
    hasher.update(encryption_key.as_bytes());
    Ok(hex::encode(hasher.finalize()))
}

struct KeyMaterialBundle {
    active_key: String,
    previous_key: Option<String>,
    fingerprint: String,
}

impl KeyMaterialBundle {
    fn from_env() -> Result<Self, String> {
        let active_key = std::env::var("SECRETS_ENCRYPTION_KEY")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| s.len() >= 32)
            .ok_or_else(|| {
                "SECRETS_ENCRYPTION_KEY (>= 32 chars) is required for migrate-secret-envelopes"
                    .to_owned()
            })?;
        let previous_key = previous_secrets_encryption_key_from_env();
        let fingerprint = compute_secret_key_fingerprint(&active_key)?;
        Ok(Self {
            active_key,
            previous_key,
            fingerprint,
        })
    }

    fn new(active_key: &str, previous_key: Option<&str>) -> Result<Self, String> {
        let trimmed = active_key.trim().to_owned();
        let fingerprint = compute_secret_key_fingerprint(&trimmed)?;
        Ok(Self {
            active_key: trimmed,
            previous_key: previous_key
                .map(str::trim)
                .filter(|k| k.len() >= 32)
                .map(ToOwned::to_owned),
            fingerprint,
        })
    }

    fn decrypt_v1(&self, ciphertext: &str) -> Result<String, String> {
        match decrypt_secret_v1(ciphertext, &self.active_key) {
            Ok(plain) => Ok(plain),
            Err(primary_err) => {
                if let Some(ref prev) = self.previous_key {
                    if let Ok(plain) = decrypt_secret_v1(ciphertext, prev) {
                        return Ok(plain);
                    }
                }
                Err(format!("v1 decrypt failed: {primary_err}"))
            }
        }
    }

    fn verify_v2(
        &self,
        ciphertext: &str,
        expected_ctx: Option<&EnvelopeContext>,
    ) -> Result<String, String> {
        let ring = local_kms_keyring_from_env(&self.active_key);
        match decrypt_envelope_v2_local(ciphertext, &ring, Some(&self.active_key), expected_ctx) {
            Ok(plain) => Ok(plain),
            Err(primary_err) => {
                if let Some(ref prev) = self.previous_key {
                    let prev_ring = local_kms_keyring_for_explicit_material(prev);
                    if let Ok(plain) =
                        decrypt_envelope_v2_local(ciphertext, &prev_ring, Some(prev), expected_ctx)
                    {
                        return Ok(plain);
                    }
                }
                Err(format!("v2 verify failed: {primary_err}"))
            }
        }
    }

    fn rewrap_v1_to_verified_v2(
        &self,
        ciphertext: &str,
        ctx: Option<&EnvelopeContext>,
        strict_verify_ctx: Option<&EnvelopeContext>,
    ) -> Result<String, String> {
        let plain = self.decrypt_v1(ciphertext)?;
        let next_v2 = encrypt_secret_envelope_v2(&plain, &self.active_key, ctx)
            .map_err(|e| format!("v2 encrypt failed: {e}"))?;
        let roundtrip = self.verify_v2(&next_v2, strict_verify_ctx)?;
        if roundtrip != plain {
            return Err("v2 round-trip plaintext mismatch".to_owned());
        }
        Ok(next_v2)
    }
}

struct InspectValueSpec<'a> {
    seal_ctx: Option<&'a EnvelopeContext>,
    verify_ctx: Option<&'a EnvelopeContext>,
    label: &'a str,
}

fn inspect_or_rewrap_value(
    raw: &str,
    mode: MigrationMode,
    keys: &KeyMaterialBundle,
    spec: InspectValueSpec<'_>,
    stats: &mut TargetEnvelopeStats,
    errors: &mut Vec<String>,
) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.starts_with(ENC_V2_PREFIX) {
        stats.scanned_encrypted += 1;
        stats.already_v2 += 1;
        if let Err(err) = keys.verify_v2(trimmed, spec.verify_ctx) {
            stats.failed += 1;
            errors.push(format!("{}: {err}", spec.label));
        }
        return None;
    }
    if !trimmed.starts_with(ENC_V1_PREFIX) {
        return None;
    }
    stats.scanned_encrypted += 1;
    stats.v1_found += 1;
    match mode {
        MigrationMode::Verify => {
            stats.remaining_v1 += 1;
            None
        }
        MigrationMode::DryRun => {
            match keys.rewrap_v1_to_verified_v2(trimmed, spec.seal_ctx, spec.verify_ctx) {
                Ok(_) => {
                    stats.remaining_v1 += 1;
                }
                Err(err) => {
                    stats.remaining_v1 += 1;
                    stats.failed += 1;
                    errors.push(format!("{}: {err}", spec.label));
                }
            }
            None
        }
        MigrationMode::Apply => {
            match keys.rewrap_v1_to_verified_v2(trimmed, spec.seal_ctx, spec.verify_ctx) {
                Ok(v2_ct) => {
                    stats.migrated_to_v2 += 1;
                    Some(v2_ct)
                }
                Err(err) => {
                    stats.remaining_v1 += 1;
                    stats.failed += 1;
                    errors.push(format!("{}: {err}", spec.label));
                    None
                }
            }
        }
    }
}

pub fn migrate_project_task_payload_json(
    task_id: &str,
    project_ref: Option<&str>,
    payload_raw: &str,
    mode: MigrationMode,
    keys_active: &str,
    keys_prev: Option<&str>,
) -> Result<(Option<String>, TargetEnvelopeStats, Vec<String>), String> {
    let keys = KeyMaterialBundle::new(keys_active, keys_prev)?;
    let mut stats = TargetEnvelopeStats::default();
    let mut errors = Vec::new();
    let next = migrate_project_task_payload_inner(
        task_id,
        project_ref,
        payload_raw,
        mode,
        &keys,
        &mut stats,
        &mut errors,
    );
    Ok((next, stats, errors))
}

fn migrate_project_task_payload_inner(
    task_id: &str,
    project_ref: Option<&str>,
    payload_raw: &str,
    mode: MigrationMode,
    keys: &KeyMaterialBundle,
    stats: &mut TargetEnvelopeStats,
    errors: &mut Vec<String>,
) -> Option<String> {
    let Ok(mut root) = serde_json::from_str::<Value>(payload_raw) else {
        return None;
    };
    let auth_obj = root.get_mut("auth").and_then(Value::as_object_mut)?;
    let mut mutated = false;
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
        let label = format!("project_tasks({task_id}).auth.{field}");
        if let Some(rewrapped) = inspect_or_rewrap_value(
            &current,
            mode,
            keys,
            InspectValueSpec {
                seal_ctx: Some(&ctx),
                verify_ctx: None,
                label: &label,
            },
            stats,
            errors,
        ) {
            auth_obj.insert(field.to_owned(), Value::String(rewrapped));
            mutated = true;
        }
    }
    if mutated {
        serde_json::to_string(&root).ok()
    } else {
        None
    }
}

pub fn migrate_ai_gateway_dir(
    dir: &Path,
    mode: MigrationMode,
    active_key: &str,
    previous_key: Option<&str>,
) -> Result<(TargetEnvelopeStats, Vec<String>), String> {
    let keys = KeyMaterialBundle::new(active_key, previous_key)?;
    let mut stats = TargetEnvelopeStats::default();
    let mut errors = Vec::new();
    migrate_ai_gateway_dir_inner(dir, mode, &keys, &mut stats, &mut errors)?;
    Ok((stats, errors))
}

fn migrate_ai_gateway_dir_inner(
    dir: &Path,
    mode: MigrationMode,
    keys: &KeyMaterialBundle,
    stats: &mut TargetEnvelopeStats,
    errors: &mut Vec<String>,
) -> Result<(), String> {
    if !dir.try_exists().map_err(|e| e.to_string())? {
        return Ok(());
    }
    let entries = fs::read_dir(dir)
        .map_err(|e| format!("failed to read ai-gateway dir {}: {e}", dir.display()))?;
    let mut paths = Vec::new();
    for entry in entries {
        let path = entry.map_err(|e| e.to_string())?.path();
        if path.extension().and_then(|e| e.to_str()) == Some("json") {
            paths.push(path);
        }
    }
    paths.sort();

    for path in paths {
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        let raw = fs::read_to_string(&path)
            .map_err(|e| format!("failed to read {}: {e}", path.display()))?;
        let mut doc = serde_json::from_str::<Value>(&raw)
            .map_err(|e| format!("failed to parse {}: {e}", path.display()))?;
        let failed_before = stats.failed;
        let mut mutated = false;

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
                    let label = format!("ai_gateway({stem}).upstreams[{up_id}].{key_field}");
                    if let Some(v2_ct) = inspect_or_rewrap_value(
                        &cur,
                        mode,
                        keys,
                        InspectValueSpec {
                            seal_ctx: Some(&ctx),
                            verify_ctx: None,
                            label: &label,
                        },
                        stats,
                        errors,
                    ) {
                        obj.insert(key_field.to_owned(), Value::String(v2_ct));
                        mutated = true;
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
                let label = format!("ai_gateway({stem}).hooks.{hook_field}");
                if let Some(v2_ct) = inspect_or_rewrap_value(
                    &cur,
                    mode,
                    keys,
                    InspectValueSpec {
                        seal_ctx: Some(&ctx),
                        verify_ctx: None,
                        label: &label,
                    },
                    stats,
                    errors,
                ) {
                    hooks.insert(hook_field.to_owned(), Value::String(v2_ct));
                    mutated = true;
                }
            }
        }

        if mutated && stats.failed == failed_before && mode == MigrationMode::Apply {
            let tmp = dir.join(format!(".{stem}.json.tmp.{}", Uuid::new_v4().simple()));
            let mut encoded = serde_json::to_vec_pretty(&doc)
                .map_err(|e| format!("failed to serialize {}: {e}", path.display()))?;
            encoded.push(b'\n');
            fs::write(&tmp, encoded)
                .map_err(|e| format!("failed to write temp {}: {e}", tmp.display()))?;
            fs::rename(&tmp, &path).map_err(|e| {
                let _ = fs::remove_file(&tmp);
                format!(
                    "failed to rename {} -> {}: {e}",
                    tmp.display(),
                    path.display()
                )
            })?;
        }
    }
    Ok(())
}

async fn table_exists<C: GenericClient>(client: &C, regclass: &str) -> Result<bool, String> {
    let row = client
        .query_one("SELECT to_regclass($1) IS NOT NULL AS exists", &[&regclass])
        .await
        .map_err(|e| e.to_string())?;
    Ok(row.get::<_, bool>("exists"))
}

async fn existing_columns<C: GenericClient>(
    client: &C,
    table_name: &str,
) -> Result<BTreeSet<String>, String> {
    let rows = client
        .query(
            "SELECT column_name::text
             FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = $1",
            &[&table_name],
        )
        .await
        .map_err(|e| e.to_string())?;
    Ok(rows.into_iter().map(|r| r.get(0)).collect())
}

async fn migrate_database_tables<C: GenericClient>(
    client: &C,
    mode: MigrationMode,
    keys: &KeyMaterialBundle,
    targets: &mut BTreeMap<String, TargetEnvelopeStats>,
    errors: &mut Vec<String>,
) -> Result<(), String> {
    // 1. public.projects (6 encrypted columns)
    if table_exists(client, "public.projects").await? {
        let cols = existing_columns(client, "projects").await?;
        let candidate_cols = [
            "db_password_encrypted",
            "jwt_secret_encrypted",
            "anon_key_encrypted",
            "service_role_key_encrypted",
            "secret_key_encrypted",
            "s3_secret_key_encrypted",
        ];
        let mut stats = TargetEnvelopeStats::default();
        for col in candidate_cols {
            if !cols.contains(col) {
                continue;
            }
            let query_sql = format!(
                "SELECT ref::text, {col} FROM public.projects WHERE {col} IS NOT NULL AND {col} LIKE 'enc:v%' ORDER BY ref ASC"
            );
            let rows = client
                .query(&query_sql, &[])
                .await
                .map_err(|e| e.to_string())?;
            let update_sql =
                format!("UPDATE public.projects SET {col} = $2, updated_at = NOW() WHERE ref = $1");
            for row in rows {
                let project_ref: String = row.get(0);
                let val: String = row.get(1);
                let ctx = EnvelopeContext {
                    project_ref: Some(project_ref.clone()),
                    scope: Some("projects".to_owned()),
                    name: Some(col.to_owned()),
                    purpose: None,
                };
                let label = format!("projects({project_ref}).{col}");
                if let Some(v2_ct) = inspect_or_rewrap_value(
                    &val,
                    mode,
                    keys,
                    InspectValueSpec {
                        seal_ctx: Some(&ctx),
                        verify_ctx: None,
                        label: &label,
                    },
                    &mut stats,
                    errors,
                ) {
                    client
                        .execute(&update_sql, &[&project_ref, &v2_ct])
                        .await
                        .map_err(|e| e.to_string())?;
                }
            }
        }
        targets.insert("public.projects".to_owned(), stats);
    }

    // 2. public.project_secrets (value)
    if table_exists(client, "public.project_secrets").await? {
        let mut stats = TargetEnvelopeStats::default();
        let rows = client
            .query(
                "SELECT id::text, project_ref::text, name::text, value
                 FROM public.project_secrets
                 WHERE value LIKE 'enc:v%'
                 ORDER BY id ASC",
                &[],
            )
            .await
            .map_err(|e| e.to_string())?;
        for row in rows {
            let id: String = row.get(0);
            let project_ref: Option<String> = row.get(1);
            let name: String = row.get(2);
            let val: String = row.get(3);
            let ctx = EnvelopeContext {
                project_ref: project_ref.clone(),
                scope: Some("project_secrets".to_owned()),
                name: Some(name.clone()),
                purpose: None,
            };
            let label = format!(
                "project_secrets({}:{name})",
                project_ref.as_deref().unwrap_or("-")
            );
            if let Some(v2_ct) = inspect_or_rewrap_value(
                &val,
                mode,
                keys,
                InspectValueSpec {
                    seal_ctx: Some(&ctx),
                    verify_ctx: None,
                    label: &label,
                },
                &mut stats,
                errors,
            ) {
                client
                    .execute(
                        "UPDATE public.project_secrets SET value = $2, updated_at = NOW() WHERE id = $1::text::uuid",
                        &[&id, &v2_ct],
                    )
                    .await
                    .map_err(|e| e.to_string())?;
            }
        }
        targets.insert("public.project_secrets".to_owned(), stats);
    }

    // 3. public.project_control_secrets (value_encrypted) — strict AAD required by worker-supervisor & auth-broker!
    if table_exists(client, "public.project_control_secrets").await? {
        let mut stats = TargetEnvelopeStats::default();
        let rows = client
            .query(
                "SELECT project_ref::text, scope::text, name::text, value_encrypted
                 FROM public.project_control_secrets
                 WHERE value_encrypted LIKE 'enc:v%'
                 ORDER BY project_ref ASC, scope ASC, name ASC",
                &[],
            )
            .await
            .map_err(|e| e.to_string())?;
        for row in rows {
            let project_ref: String = row.get(0);
            let scope: String = row.get(1);
            let name: String = row.get(2);
            let val: String = row.get(3);
            let ctx = EnvelopeContext {
                project_ref: Some(project_ref.clone()),
                scope: Some(scope.clone()),
                name: Some(name.clone()),
                purpose: None,
            };
            let label = format!("project_control_secrets({project_ref}:{scope}:{name})");
            if let Some(v2_ct) = inspect_or_rewrap_value(
                &val,
                mode,
                keys,
                InspectValueSpec {
                    seal_ctx: Some(&ctx),
                    verify_ctx: Some(&ctx),
                    label: &label,
                },
                &mut stats,
                errors,
            ) {
                client
                    .execute(
                        "UPDATE public.project_control_secrets
                         SET value_encrypted = $4, updated_at = NOW()
                         WHERE project_ref = $1 AND scope = $2 AND name = $3",
                        &[&project_ref, &scope, &name, &v2_ct],
                    )
                    .await
                    .map_err(|e| e.to_string())?;
            }
        }
        targets.insert("public.project_control_secrets".to_owned(), stats);
    }

    // 4. public.project_webhooks (secret_encrypted, previous_secret_encrypted)
    if table_exists(client, "public.project_webhooks").await? {
        let cols = existing_columns(client, "project_webhooks").await?;
        let mut stats = TargetEnvelopeStats::default();
        for col in ["secret_encrypted", "previous_secret_encrypted"] {
            if !cols.contains(col) {
                continue;
            }
            let query_sql = format!(
                "SELECT id::text, project_ref::text, {col}
                 FROM public.project_webhooks
                 WHERE {col} IS NOT NULL AND {col} LIKE 'enc:v%'
                 ORDER BY id ASC"
            );
            let update_sql = format!(
                "UPDATE public.project_webhooks SET {col} = $2, updated_at = NOW() WHERE id = $1::text::uuid"
            );
            let rows = client
                .query(&query_sql, &[])
                .await
                .map_err(|e| e.to_string())?;
            for row in rows {
                let id: String = row.get(0);
                let project_ref: String = row.get(1);
                let val: String = row.get(2);
                let ctx = EnvelopeContext {
                    project_ref: Some(project_ref.clone()),
                    scope: Some("project_webhooks".to_owned()),
                    name: Some(format!("{id}:{col}")),
                    purpose: None,
                };
                let label = format!("project_webhooks({project_ref}:{id}).{col}");
                if let Some(v2_ct) = inspect_or_rewrap_value(
                    &val,
                    mode,
                    keys,
                    InspectValueSpec {
                        seal_ctx: Some(&ctx),
                        verify_ctx: None,
                        label: &label,
                    },
                    &mut stats,
                    errors,
                ) {
                    client
                        .execute(&update_sql, &[&id, &v2_ct])
                        .await
                        .map_err(|e| e.to_string())?;
                }
            }
        }
        targets.insert("public.project_webhooks".to_owned(), stats);
    }

    // 5. public.application_configuration_revisions (encrypted_configuration)
    if table_exists(client, "public.application_configuration_revisions").await? {
        let mut stats = TargetEnvelopeStats::default();
        let rows = client
            .query(
                "SELECT project_ref::text, application_id::text, environment_id::text,
                        configuration_id::text, encrypted_configuration
                 FROM public.application_configuration_revisions
                 WHERE encrypted_configuration LIKE 'enc:v%'
                 ORDER BY project_ref ASC, application_id ASC, environment_id ASC, configuration_id ASC",
                &[],
            )
            .await
            .map_err(|e| e.to_string())?;
        for row in rows {
            let project_ref: String = row.get(0);
            let app_id: String = row.get(1);
            let env_id: String = row.get(2);
            let cfg_id: String = row.get(3);
            let val: String = row.get(4);
            let ctx = EnvelopeContext {
                project_ref: Some(project_ref.clone()),
                scope: Some("application_configuration_revisions".to_owned()),
                name: Some(format!("{app_id}:{env_id}:{cfg_id}")),
                purpose: None,
            };
            let label = format!(
                "application_configuration_revisions({project_ref}:{app_id}:{env_id}:{cfg_id})"
            );
            if let Some(v2_ct) = inspect_or_rewrap_value(
                &val,
                mode,
                keys,
                InspectValueSpec {
                    seal_ctx: Some(&ctx),
                    verify_ctx: None,
                    label: &label,
                },
                &mut stats,
                errors,
            ) {
                client
                    .execute(
                        "UPDATE public.application_configuration_revisions
                         SET encrypted_configuration = $5
                         WHERE project_ref = $1
                           AND application_id = $2
                           AND environment_id = $3
                           AND configuration_id = $4::text::uuid",
                        &[&project_ref, &app_id, &env_id, &cfg_id, &v2_ct],
                    )
                    .await
                    .map_err(|e| e.to_string())?;
            }
        }
        targets.insert(
            "public.application_configuration_revisions".to_owned(),
            stats,
        );
    }

    // 6. public.project_tasks (payload->'auth'->>'authorization' & 'apikey')
    if table_exists(client, "public.project_tasks").await? {
        let mut stats = TargetEnvelopeStats::default();
        let rows = client
            .query(
                "SELECT id::text, project_ref::text, payload::text
                 FROM public.project_tasks
                 WHERE payload IS NOT NULL
                   AND (
                     COALESCE(payload->'auth'->>'authorization', '') LIKE 'enc:v%'
                     OR COALESCE(payload->'auth'->>'apikey', '') LIKE 'enc:v%'
                   )
                 ORDER BY id ASC",
                &[],
            )
            .await
            .map_err(|e| e.to_string())?;
        for row in rows {
            let id: String = row.get(0);
            let project_ref: Option<String> = row.get(1);
            let payload_raw: String = row.get(2);
            if let Some(updated_payload) = migrate_project_task_payload_inner(
                &id,
                project_ref.as_deref(),
                &payload_raw,
                mode,
                keys,
                &mut stats,
                errors,
            ) {
                client
                    .execute(
                        "UPDATE public.project_tasks
                         SET payload = $2::text::jsonb, updated_at = NOW()
                         WHERE id = $1::text::uuid",
                        &[&id, &updated_payload],
                    )
                    .await
                    .map_err(|e| e.to_string())?;
            }
        }
        targets.insert("public.project_tasks".to_owned(), stats);
    }

    Ok(())
}

pub async fn run_migrate_secret_envelopes_cli(args: &[String]) -> Result<(), String> {
    let opts = parse_migrate_secret_envelopes_args(args)?;
    let keys = KeyMaterialBundle::from_env()?;

    let mut targets: BTreeMap<String, TargetEnvelopeStats> = BTreeMap::new();
    let mut errors: Vec<String> = Vec::new();

    if !opts.skip_db {
        let dsn = std::env::var("DATABASE_URL").map_err(|_| {
            "DATABASE_URL is required for migrate-secret-envelopes (or pass --skip-db)".to_owned()
        })?;
        let (mut client, conn) = tokio_postgres::connect(&dsn, NoTls)
            .await
            .map_err(|e| format!("failed to connect to DATABASE_URL: {e}"))?;
        tokio::spawn(async move {
            let _ = conn.await;
        });

        if opts.mode == MigrationMode::Apply {
            let tx = client
                .transaction()
                .await
                .map_err(|e| format!("failed to begin migration transaction: {e}"))?;
            tx.batch_execute(
                "SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '120s';",
            )
            .await
            .map_err(|e| format!("failed to configure session timeouts: {e}"))?;
            let lock_row = tx
                .query_one(
                    "SELECT pg_try_advisory_xact_lock(hashtextextended('supacloud.migrate-secret-envelopes.v2', 0)) AS acquired",
                    &[],
                )
                .await
                .map_err(|e| format!("failed to acquire advisory lock: {e}"))?;
            if !lock_row.get::<_, bool>("acquired") {
                return Err(
                    "Another migrate-secret-envelopes --apply run currently holds the advisory lock"
                        .to_owned(),
                );
            }
            migrate_database_tables(&tx, opts.mode, &keys, &mut targets, &mut errors).await?;
            if !errors.is_empty() {
                return Err(format!(
                    "Aborting migrate-secret-envelopes --apply transaction due to {} error(s): {}",
                    errors.len(),
                    errors.join("; ")
                ));
            }
            if table_exists(&tx, "public.secret_encryption_checkpoints").await? {
                let rotated: i32 = targets
                    .values()
                    .map(|s| s.migrated_to_v2)
                    .sum::<usize>()
                    .try_into()
                    .unwrap_or(i32::MAX);
                let verified: i32 = targets
                    .values()
                    .map(|s| s.already_v2 + s.migrated_to_v2)
                    .sum::<usize>()
                    .try_into()
                    .unwrap_or(i32::MAX);
                tx.execute(
                    "INSERT INTO public.secret_encryption_checkpoints (
                        scheme, key_fingerprint, rotated_count, verified_count, completed_at
                     ) VALUES ('enc:v2', $1, $2, $3, NOW())
                     ON CONFLICT (scheme, key_fingerprint)
                     DO UPDATE SET
                        rotated_count = public.secret_encryption_checkpoints.rotated_count + EXCLUDED.rotated_count,
                        verified_count = EXCLUDED.verified_count,
                        completed_at = NOW()",
                    &[&keys.fingerprint, &rotated, &verified],
                )
                .await
                .map_err(|e| format!("failed to record secret_encryption_checkpoints: {e}"))?;
            }
            tx.commit()
                .await
                .map_err(|e| format!("failed to commit migration transaction: {e}"))?;
        } else {
            migrate_database_tables(&client, opts.mode, &keys, &mut targets, &mut errors).await?;
        }
    }

    if let Some(ref ai_dir) = opts.ai_gateway_dir {
        let mut ai_stats = TargetEnvelopeStats::default();
        migrate_ai_gateway_dir_inner(ai_dir, opts.mode, &keys, &mut ai_stats, &mut errors)?;
        targets.insert("ai_gateway.files".to_owned(), ai_stats);
    }

    let total_v1_found: usize = targets.values().map(|s| s.v1_found).sum();
    let total_migrated_to_v2: usize = targets.values().map(|s| s.migrated_to_v2).sum();
    let total_already_v2: usize = targets.values().map(|s| s.already_v2).sum();
    let total_remaining_v1: usize = targets.values().map(|s| s.remaining_v1).sum();
    let total_failed: usize = targets.values().map(|s| s.failed).sum();
    let ready_for_v1_retirement = total_remaining_v1 == 0 && total_failed == 0;

    let report = SecretEnvelopeMigrationReport {
        schema_version: 1,
        mode: opts.mode.as_str().to_owned(),
        key_fingerprint: keys.fingerprint,
        ready_for_v1_retirement,
        total_v1_found,
        total_migrated_to_v2,
        total_already_v2,
        total_remaining_v1,
        total_failed,
        targets,
        errors,
    };

    let output = if opts.json_output {
        serde_json::to_string(&report).map_err(|e| e.to_string())?
    } else {
        serde_json::to_string_pretty(&report).map_err(|e| e.to_string())?
    };
    println!("{output}");

    if total_failed > 0 {
        return Err(format!(
            "migrate-secret-envelopes ({}) detected {} verification/decryption failure(s)",
            opts.mode.as_str(),
            total_failed
        ));
    }
    if opts.mode == MigrationMode::Verify && total_remaining_v1 > 0 {
        return Err(format!(
            "migrate-secret-envelopes --verify blocked v1 retirement: {total_remaining_v1} legacy enc:v1 envelope(s) remain"
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use supacloud_runtime_core::security::encrypt_secret_v1;
    use tempfile::TempDir;

    const ACTIVE_KEY: &str = "0123456789abcdef0123456789abcdef-mig-active";
    const PREV_KEY: &str = "fedcba9876543210fedcba9876543210-mig-legacy";

    #[test]
    fn parses_cli_modes_and_rejects_conflicting_flags() {
        let def = parse_migrate_secret_envelopes_args(&[]).unwrap();
        assert_eq!(def.mode, MigrationMode::DryRun);
        assert!(!def.skip_db);

        let verify = parse_migrate_secret_envelopes_args(&[
            "--verify".to_owned(),
            "--skip-db".to_owned(),
            "--ai-gateway-dir".to_owned(),
            "/tmp/ai-gw".to_owned(),
            "--json".to_owned(),
        ])
        .unwrap();
        assert_eq!(verify.mode, MigrationMode::Verify);
        assert!(verify.skip_db);
        assert!(verify.json_output);
        assert_eq!(
            verify.ai_gateway_dir.as_deref(),
            Some(Path::new("/tmp/ai-gw"))
        );

        assert!(parse_migrate_secret_envelopes_args(&[
            "--apply".to_owned(),
            "--verify".to_owned()
        ])
        .is_err());
    }

    #[test]
    fn migrates_ai_gateway_configs_idempotently_and_verifies_zero_v1() {
        let dir = TempDir::new().unwrap();
        let v1_active = encrypt_secret_v1("sk-live-openai-secret", ACTIVE_KEY).unwrap();
        let v1_rotated = encrypt_secret_v1("hook-internal-secret", PREV_KEY).unwrap();
        let cfg_path = dir.path().join("proj_alpha.json");
        fs::write(
            &cfg_path,
            serde_json::to_string_pretty(&json!({
                "enabled": true,
                "revision": 3,
                "upstreams": [
                    {
                        "id": "openai-primary",
                        "provider": "openai",
                        "apiKey": v1_active,
                    },
                    {
                        "id": "env-backed",
                        "provider": "anthropic",
                        "apiKey": "env:ANTHROPIC_API_KEY",
                    }
                ],
                "hooks": {
                    "enabled": true,
                    "internalToken": v1_rotated,
                }
            }))
            .unwrap(),
        )
        .unwrap();

        // 1. Verify before migration reports 2 remaining v1 secrets without mutating disk.
        let (verify_before, errs) = migrate_ai_gateway_dir(
            dir.path(),
            MigrationMode::Verify,
            ACTIVE_KEY,
            Some(PREV_KEY),
        )
        .unwrap();
        assert!(errs.is_empty());
        assert_eq!(verify_before.v1_found, 2);
        assert_eq!(verify_before.remaining_v1, 2);
        assert_eq!(verify_before.migrated_to_v2, 0);

        // 2. Dry-run validates round-trip rewrap in memory without mutating disk.
        let before_raw = fs::read_to_string(&cfg_path).unwrap();
        let (dry_stats, dry_errs) = migrate_ai_gateway_dir(
            dir.path(),
            MigrationMode::DryRun,
            ACTIVE_KEY,
            Some(PREV_KEY),
        )
        .unwrap();
        assert!(dry_errs.is_empty());
        assert_eq!(dry_stats.v1_found, 2);
        assert_eq!(dry_stats.failed, 0);
        assert_eq!(fs::read_to_string(&cfg_path).unwrap(), before_raw);

        // 3. Apply rewrites both v1 secrets to v2 atomically and preserves env: references.
        let (apply_stats, apply_errs) =
            migrate_ai_gateway_dir(dir.path(), MigrationMode::Apply, ACTIVE_KEY, Some(PREV_KEY))
                .unwrap();
        assert!(apply_errs.is_empty());
        assert_eq!(apply_stats.migrated_to_v2, 2);
        assert_eq!(apply_stats.remaining_v1, 0);
        let after_raw = fs::read_to_string(&cfg_path).unwrap();
        assert!(!after_raw.contains("enc:v1:"));
        assert!(after_raw.contains("enc:v2:"));
        assert!(after_raw.contains("env:ANTHROPIC_API_KEY"));

        // 4. Second apply is a 100% idempotent no-op.
        let (reapply_stats, reapply_errs) =
            migrate_ai_gateway_dir(dir.path(), MigrationMode::Apply, ACTIVE_KEY, None).unwrap();
        assert!(reapply_errs.is_empty());
        assert_eq!(reapply_stats.already_v2, 2);
        assert_eq!(reapply_stats.v1_found, 0);
        assert_eq!(reapply_stats.migrated_to_v2, 0);
        assert_eq!(fs::read_to_string(&cfg_path).unwrap(), after_raw);

        // 5. Verify passes with 0 remaining v1 and 0 failures.
        let (verify_after, verify_errs) =
            migrate_ai_gateway_dir(dir.path(), MigrationMode::Verify, ACTIVE_KEY, None).unwrap();
        assert!(verify_errs.is_empty());
        assert_eq!(verify_after.already_v2, 2);
        assert_eq!(verify_after.remaining_v1, 0);
        assert_eq!(verify_after.failed, 0);
    }

    #[test]
    fn migrates_project_tasks_jsonb_auth_and_preserves_control_secret_aad() {
        let v1_authz = encrypt_secret_v1("Bearer eyJ.legacy.jwt", ACTIVE_KEY).unwrap();
        let v1_apikey = encrypt_secret_v1("sb_secret_legacy_task", PREV_KEY).unwrap();
        let payload = json!({
            "__supacloud_bg_envelope": true,
            "method": "POST",
            "auth": {
                "kind": "jwt",
                "invoker_role": "authenticated",
                "authorization": v1_authz,
                "apikey": v1_apikey,
            },
            "body": "{\"hello\":\"world\"}"
        })
        .to_string();

        let (updated, stats, errs) = migrate_project_task_payload_json(
            "11111111-2222-3333-4444-555555555555",
            Some("proj_tasks"),
            &payload,
            MigrationMode::Apply,
            ACTIVE_KEY,
            Some(PREV_KEY),
        )
        .unwrap();
        assert!(errs.is_empty());
        assert_eq!(stats.migrated_to_v2, 2);
        let updated_str = updated.expect("payload mutated");
        assert!(!updated_str.contains("enc:v1:"));
        assert!(updated_str.contains("enc:v2:"));

        // Idempotent second pass produces None mutation and 2 verified v2 fields.
        let (second, stats2, errs2) = migrate_project_task_payload_json(
            "11111111-2222-3333-4444-555555555555",
            Some("proj_tasks"),
            &updated_str,
            MigrationMode::Apply,
            ACTIVE_KEY,
            None,
        )
        .unwrap();
        assert!(second.is_none());
        assert!(errs2.is_empty());
        assert_eq!(stats2.already_v2, 2);
        assert_eq!(stats2.remaining_v1, 0);

        // Control secret rewrap binds exact worker-supervisor AAD context.
        let keys = KeyMaterialBundle::new(ACTIVE_KEY, Some(PREV_KEY)).unwrap();
        let wh_ctx = EnvelopeContext {
            project_ref: Some("proj_wh".to_owned()),
            scope: Some("webhook".to_owned()),
            name: Some("webhook-abc".to_owned()),
            purpose: None,
        };
        let v1_wh = encrypt_secret_v1("whsec_v1_to_v2", PREV_KEY).unwrap();
        let v2_wh = keys
            .rewrap_v1_to_verified_v2(&v1_wh, Some(&wh_ctx), Some(&wh_ctx))
            .unwrap();
        assert!(v2_wh.starts_with("enc:v2:"));
        assert_eq!(
            keys.verify_v2(&v2_wh, Some(&wh_ctx)).unwrap(),
            "whsec_v1_to_v2"
        );
        let wrong_ctx = EnvelopeContext {
            name: Some("webhook-other".to_owned()),
            ..wh_ctx
        };
        assert!(keys.verify_v2(&v2_wh, Some(&wrong_ctx)).is_err());
    }
}
