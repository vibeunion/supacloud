//! Seamless external Supabase Auth & JWT material import (`BYO JWT_SECRET`, legacy `anon` /
//! `service_role` HS256 keys, and cross-`ref` alias projection) for zero-client-change migration
//! from Supabase Cloud or self-hosted Supabase Docker.

use crate::api_key_legacy_policy::notify_dataplane_legacy_key_policy_change;
use crate::auth_gateway_broker::{mint_hs256_project_role_jwt, verify_hs256_project_jwt};
use crate::runtime_material::load_project_material;
use crate::state::{authorize_project_route, json_error, now_utc_iso, ControlBffState};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE, URL_SAFE_NO_PAD};
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::Path as FsPath;
use std::sync::Arc;
use supacloud_meta_db::crypto::{
    encrypt_secret_if_needed, generate_publishable_api_key, generate_secret_api_key,
    hash_secret_api_key, sha256_hex,
};
use supacloud_meta_db::{AuditEventRecord, AuthPrincipal};
use supacloud_runtime_core::security::is_valid_project_ref;
use uuid::Uuid;

#[derive(Debug, Clone, Default, Deserialize)]
pub struct ImportSupabaseAuthMaterialRequest {
    pub jwt_secret: String,
    #[serde(default)]
    pub jwt_secret_is_base64: bool,
    #[serde(default)]
    pub anon_key: Option<String>,
    #[serde(default)]
    pub service_role_key: Option<String>,
    #[serde(default)]
    pub legacy_jwt_ref: Option<String>,
    #[serde(default)]
    pub enable_legacy_api_keys: Option<bool>,
}

#[derive(Debug, Clone)]
pub(crate) struct ResolvedImportedSupabaseMaterial {
    pub(crate) jwt_secret: String,
    pub(crate) anon_key: String,
    pub(crate) anon_key_hash: String,
    pub(crate) service_role_key: String,
    pub(crate) service_role_key_hash: String,
    pub(crate) legacy_jwt_ref: Option<String>,
    pub(crate) legacy_api_keys_enabled: bool,
    pub(crate) anon_key_imported: bool,
    pub(crate) service_role_key_imported: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct ImportSupabaseAuthMaterialReceipt {
    pub ok: bool,
    pub project_ref: String,
    pub legacy_jwt_ref: Option<String>,
    pub legacy_api_keys_enabled: bool,
    pub anon_key_imported: bool,
    pub service_role_key_imported: bool,
    pub anon_key_sha256: String,
    pub service_role_key_sha256: String,
    pub publishable_key: String,
    pub tenant_env_synced: bool,
    pub gotrue_env_synced: bool,
    pub postrust_conf_synced: bool,
    pub imported_at: String,
}

fn is_valid_legacy_jwt_ref_alias(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= 64
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn decode_base64_jwt_secret(raw: &str) -> Result<String, (StatusCode, &'static str, String)> {
    let trimmed = raw.trim();
    let bytes = STANDARD
        .decode(trimmed)
        .or_else(|_| STANDARD_NO_PAD.decode(trimmed))
        .or_else(|_| URL_SAFE.decode(trimmed))
        .or_else(|_| URL_SAFE_NO_PAD.decode(trimmed))
        .map_err(|e| {
            (
                StatusCode::BAD_REQUEST,
                "INVALID_SUPABASE_JWT_SECRET",
                format!("Failed to decode base64 jwt_secret: {e}"),
            )
        })?;
    String::from_utf8(bytes).map_err(|_| {
        (
            StatusCode::BAD_REQUEST,
            "INVALID_SUPABASE_JWT_SECRET",
            "Decoded base64 jwt_secret must be valid UTF-8 text compatible with GoTrue GOTRUE_JWT_SECRET".to_owned(),
        )
    })
}

fn verify_imported_role_jwt(
    token: &str,
    expected_role: &str,
    jwt_secret: &str,
    err_code: &'static str,
) -> Result<Option<String>, (StatusCode, &'static str, String)> {
    let Some(claims) = verify_hs256_project_jwt(token, jwt_secret) else {
        return Err((
            StatusCode::BAD_REQUEST,
            err_code,
            format!(
                "Provided {expected_role} key failed HS256 signature or expiration verification against jwt_secret"
            ),
        ));
    };
    let actual_role = claims.get("role").and_then(Value::as_str).unwrap_or("");
    if actual_role != expected_role {
        return Err((
            StatusCode::BAD_REQUEST,
            err_code,
            format!(
                "Provided {expected_role} key has role '{actual_role}', expected '{expected_role}'"
            ),
        ));
    }
    if claims.get("sub").is_some_and(|v| !v.is_null()) {
        return Err((
            StatusCode::BAD_REQUEST,
            err_code,
            format!("Provided {expected_role} key must be a project role JWT without a user 'sub' claim"),
        ));
    }
    let claim_ref = claims
        .get("ref")
        .or_else(|| claims.get("project_ref"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    if let Some(ref r) = claim_ref {
        if !is_valid_legacy_jwt_ref_alias(r) {
            return Err((
                StatusCode::BAD_REQUEST,
                err_code,
                format!("Provided {expected_role} key carries an invalid 'ref' claim"),
            ));
        }
    }
    Ok(claim_ref)
}

pub(crate) fn resolve_imported_supabase_material(
    project_ref: &str,
    req: &ImportSupabaseAuthMaterialRequest,
) -> Result<ResolvedImportedSupabaseMaterial, (StatusCode, &'static str, String)> {
    let raw_secret = if req.jwt_secret_is_base64 {
        decode_base64_jwt_secret(&req.jwt_secret)?
    } else {
        req.jwt_secret.trim().to_owned()
    };
    if raw_secret.len() < 16 || raw_secret.len() > 4096 {
        return Err((
            StatusCode::BAD_REQUEST,
            "INVALID_SUPABASE_JWT_SECRET",
            "jwt_secret must be between 16 and 4096 characters".to_owned(),
        ));
    }
    if raw_secret.contains(['\r', '\n', '\0']) || raw_secret.chars().any(char::is_control) {
        return Err((
            StatusCode::BAD_REQUEST,
            "INVALID_SUPABASE_JWT_SECRET",
            "jwt_secret must not contain control characters".to_owned(),
        ));
    }

    let explicit_alias = match req
        .legacy_jwt_ref
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(alias) => {
            if !is_valid_legacy_jwt_ref_alias(alias) {
                return Err((
                    StatusCode::BAD_REQUEST,
                    "INVALID_LEGACY_JWT_REF",
                    "legacy_jwt_ref must be 1..=64 ASCII alphanumeric, '-' or '_' characters"
                        .to_owned(),
                ));
            }
            (alias != project_ref).then(|| alias.to_owned())
        }
        None => None,
    };

    let anon_opt = req
        .anon_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let sr_opt = req
        .service_role_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let anon_claim_ref = match anon_opt {
        Some(tok) => {
            verify_imported_role_jwt(tok, "anon", &raw_secret, "INVALID_SUPABASE_ANON_KEY")?
        }
        None => None,
    };
    let sr_claim_ref = match sr_opt {
        Some(tok) => verify_imported_role_jwt(
            tok,
            "service_role",
            &raw_secret,
            "INVALID_SUPABASE_SERVICE_ROLE_KEY",
        )?,
        None => None,
    };

    let mut inferred_foreign_ref: Option<String> = explicit_alias.clone();
    for claim_ref in [anon_claim_ref.as_deref(), sr_claim_ref.as_deref()]
        .into_iter()
        .flatten()
    {
        if claim_ref == project_ref {
            continue;
        }
        match inferred_foreign_ref.as_deref() {
            None => inferred_foreign_ref = Some(claim_ref.to_owned()),
            Some(existing) if existing == claim_ref => {}
            Some(existing) => {
                return Err((
                    StatusCode::BAD_REQUEST,
                    "CONFLICTING_SUPABASE_JWT_REF",
                    format!(
                        "Conflicting external Supabase JWT 'ref' claims ('{existing}' vs '{claim_ref}')"
                    ),
                ));
            }
        }
    }

    let mint_ref = inferred_foreign_ref.as_deref().unwrap_or(project_ref);
    let (anon_key, anon_key_imported) = match anon_opt {
        Some(tok) => (tok.to_owned(), true),
        None => (
            mint_hs256_project_role_jwt(mint_ref, "anon", &raw_secret),
            false,
        ),
    };
    let (service_role_key, service_role_key_imported) = match sr_opt {
        Some(tok) => (tok.to_owned(), true),
        None => (
            mint_hs256_project_role_jwt(mint_ref, "service_role", &raw_secret),
            false,
        ),
    };

    Ok(ResolvedImportedSupabaseMaterial {
        jwt_secret: raw_secret,
        anon_key_hash: sha256_hex(&anon_key),
        anon_key,
        service_role_key_hash: sha256_hex(&service_role_key),
        service_role_key,
        legacy_jwt_ref: inferred_foreign_ref,
        legacy_api_keys_enabled: req.enable_legacy_api_keys.unwrap_or(true),
        anon_key_imported,
        service_role_key_imported,
    })
}

fn quote_env_val(value: &str) -> String {
    let needs_quotes = value.is_empty()
        || value
            .chars()
            .any(|c| c.is_whitespace() || matches!(c, '"' | '\'' | '\\' | '#' | '$'));
    if !needs_quotes {
        return value.to_owned();
    }
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for ch in value.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn quote_toml_str(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for ch in value.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\t' => out.push_str("\\t"),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn upsert_env_content(existing: &str, updates: &[(&str, Option<&str>)]) -> String {
    let mut seen = std::collections::BTreeSet::new();
    let mut out = Vec::new();
    for line in existing.lines() {
        let trimmed = line.trim_start();
        if !trimmed.starts_with('#') {
            if let Some((raw_k, _)) = trimmed.split_once('=') {
                let key = raw_k.trim();
                if let Some((_, replacement)) = updates.iter().find(|(k, _)| *k == key) {
                    if seen.insert(key.to_owned()) {
                        if let Some(val) = replacement {
                            out.push(format!("{key}={}", quote_env_val(val)));
                        }
                    }
                    continue;
                }
            }
        }
        out.push(line.to_owned());
    }
    for (key, replacement) in updates {
        if !seen.contains(*key) {
            if let Some(val) = replacement {
                out.push(format!("{key}={}", quote_env_val(val)));
            }
        }
    }
    let mut rendered = out.join("\n");
    rendered.push('\n');
    rendered
}

pub(crate) fn sync_imported_supabase_material_to_disk(
    tenants_dir: &FsPath,
    project_ref: &str,
    resolved: &ResolvedImportedSupabaseMaterial,
    publishable_key: &str,
    secret_key: &str,
) -> Result<(bool, bool, bool), String> {
    if !is_valid_project_ref(project_ref) || project_ref.len() > 20 || !tenants_dir.is_dir() {
        return Ok((false, false, false));
    }

    let mut tenant_env_synced = false;
    let env_filename = format!("{project_ref}.env");
    let env_path = tenants_dir.join(&env_filename);
    if env_path.is_file() {
        let existing = std::fs::read_to_string(&env_path)
            .map_err(|e| format!("failed to read tenant env '{}': {e}", env_path.display()))?;
        let legacy_flag = if resolved.legacy_api_keys_enabled {
            "true"
        } else {
            "false"
        };
        let mut updates: Vec<(&str, Option<&str>)> = vec![
            ("JWT_SECRET", Some(resolved.jwt_secret.as_str())),
            ("SUPABASE_ANON_KEY", Some(resolved.anon_key.as_str())),
            (
                "SUPABASE_SERVICE_ROLE_KEY",
                Some(resolved.service_role_key.as_str()),
            ),
            ("SUPACLOUD_LEGACY_API_KEYS_ENABLED", Some(legacy_flag)),
            (
                "SUPACLOUD_IMPORTED_LEGACY_JWT_REF",
                resolved.legacy_jwt_ref.as_deref(),
            ),
        ];
        if !publishable_key.is_empty() {
            updates.push(("SUPABASE_PUBLISHABLE_KEY", Some(publishable_key)));
        }
        if !secret_key.is_empty() {
            updates.push(("SUPABASE_SECRET_KEY", Some(secret_key)));
        }
        let next = upsert_env_content(&existing, &updates);
        supacloud_fs_authority::atomic_write_durable(
            tenants_dir,
            &env_filename,
            next.as_bytes(),
            0o600,
        )
        .map_err(|e| format!("failed to write tenant env '{env_filename}': {e}"))?;
        tenant_env_synced = true;
    }

    let mut postrust_conf_synced = false;
    let conf_filename = format!("{project_ref}.conf");
    let conf_path = tenants_dir.join(&conf_filename);
    if conf_path.is_file() {
        let existing = std::fs::read_to_string(&conf_path).map_err(|e| {
            format!(
                "failed to read postrust conf '{}': {e}",
                conf_path.display()
            )
        })?;
        let mut replaced = false;
        let mut lines = Vec::new();
        for line in existing.lines() {
            let trimmed = line.trim_start();
            if !trimmed.starts_with('#') && trimmed.starts_with("jwt-secret") {
                if let Some((lhs, _)) = trimmed.split_once('=') {
                    if lhs.trim() == "jwt-secret" {
                        lines.push(format!(
                            "jwt-secret = {}",
                            quote_toml_str(&resolved.jwt_secret)
                        ));
                        replaced = true;
                        continue;
                    }
                }
            }
            lines.push(line.to_owned());
        }
        if !replaced {
            lines.push(format!(
                "jwt-secret = {}",
                quote_toml_str(&resolved.jwt_secret)
            ));
        }
        let mut next = lines.join("\n");
        next.push('\n');
        supacloud_fs_authority::atomic_write_durable(
            tenants_dir,
            &conf_filename,
            next.as_bytes(),
            0o600,
        )
        .map_err(|e| format!("failed to write postrust conf '{conf_filename}': {e}"))?;
        postrust_conf_synced = true;
    }

    let mut gotrue_env_synced = false;
    let operator_override = std::env::var("MASTER_TOKEN")
        .ok()
        .filter(|s| !s.trim().is_empty());
    let gotrue_updates: Vec<(&str, Option<&str>)> = match operator_override.as_deref() {
        Some(_) => vec![("GOTRUE_JWT_SECRET", Some(resolved.jwt_secret.as_str()))],
        None => vec![
            ("GOTRUE_JWT_SECRET", Some(resolved.jwt_secret.as_str())),
            (
                "GOTRUE_OPERATOR_TOKEN",
                Some(resolved.service_role_key.as_str()),
            ),
        ],
    };

    let gotrue_flat = format!("{project_ref}_gotrue.env");
    let gotrue_flat_path = tenants_dir.join(&gotrue_flat);
    if gotrue_flat_path.is_file() {
        let existing = std::fs::read_to_string(&gotrue_flat_path).map_err(|e| {
            format!(
                "failed to read gotrue env '{}': {e}",
                gotrue_flat_path.display()
            )
        })?;
        let next = upsert_env_content(&existing, &gotrue_updates);
        supacloud_fs_authority::atomic_write_durable(
            tenants_dir,
            &gotrue_flat,
            next.as_bytes(),
            0o600,
        )
        .map_err(|e| format!("failed to write gotrue env '{gotrue_flat}': {e}"))?;
        gotrue_env_synced = true;
    }

    let gotrue_dir = tenants_dir.join(format!("{project_ref}_gotrue.d"));
    let gotrue_runtime_path = gotrue_dir.join("runtime.env");
    if gotrue_runtime_path.is_file() {
        let existing = std::fs::read_to_string(&gotrue_runtime_path).map_err(|e| {
            format!(
                "failed to read gotrue runtime.env '{}': {e}",
                gotrue_runtime_path.display()
            )
        })?;
        let next = upsert_env_content(&existing, &gotrue_updates);
        supacloud_fs_authority::atomic_write_durable(
            &gotrue_dir,
            "runtime.env",
            next.as_bytes(),
            0o600,
        )
        .map_err(|e| format!("failed to write gotrue runtime.env: {e}"))?;
        gotrue_env_synced = true;
    }

    Ok((tenant_env_synced, gotrue_env_synced, postrust_conf_synced))
}

fn principal_actor(principal: &AuthPrincipal) -> (String, String) {
    match principal {
        AuthPrincipal::Master => ("master".to_owned(), "master_token".to_owned()),
        AuthPrincipal::Admin { principal_id, .. } => {
            (principal_id.clone(), "studio_admin".to_owned())
        }
        AuthPrincipal::Project { project_ref, .. } => (
            format!("project:{project_ref}"),
            "project_service".to_owned(),
        ),
    }
}

async fn restart_tenant_auth_and_rest_best_effort(state: &ControlBffState, project_ref: &str) {
    let opsd_base = state.opsd_url.trim().trim_end_matches('/');
    if opsd_base.is_empty() {
        return;
    }
    let token = state
        .master_token
        .clone()
        .or_else(|| std::env::var("MASTER_TOKEN").ok())
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    for svc in ["gotrue", "postrust"] {
        let mut req = state
            .http
            .post(format!(
                "{opsd_base}/v1/projects/{project_ref}/services/{svc}/restart"
            ))
            .timeout(std::time::Duration::from_secs(2));
        if let Some(ref tok) = token {
            req = req
                .bearer_auth(tok)
                .header("x-supacloud-internal-auth", format!("Bearer {tok}"));
        }
        let _ = req.json(&json!({})).send().await;
    }
}

/// `POST /v1/projects/{project_ref}/api-keys/import-supabase`
/// Alias: `POST /v1/projects/{project_ref}/auth/import-supabase`
pub async fn import_supabase_auth_material(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(payload): Json<ImportSupabaseAuthMaterialRequest>,
) -> Response {
    let (principal, _) =
        match authorize_project_route(&state, &method, &uri, &headers, &project_ref).await {
            Ok(p) => p,
            Err(resp) => return resp,
        };
    if !is_valid_project_ref(&project_ref) || project_ref.len() > 20 {
        return json_error(StatusCode::BAD_REQUEST, "400", "Invalid project ref");
    }

    let Some(existing) = load_project_material(&state, &project_ref).await else {
        return json_error(StatusCode::NOT_FOUND, "404", "Project not found");
    };

    let resolved = match resolve_imported_supabase_material(&project_ref, &payload) {
        Ok(r) => r,
        Err((status, code, msg)) => return json_error(status, code, msg),
    };

    let publishable_key = if existing.publishable_key.starts_with("sb_publishable_") {
        existing.publishable_key.clone()
    } else {
        match generate_publishable_api_key() {
            Ok(k) => k,
            Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "500", e.to_string()),
        }
    };
    let (secret_key, secret_key_hash, rotated_secret_key) = if existing
        .secret_key
        .starts_with("sb_secret_")
    {
        let hash = existing
            .secret_key_hash
            .clone()
            .unwrap_or_else(|| hash_secret_api_key(&existing.secret_key));
        (existing.secret_key.clone(), hash, false)
    } else if let Some(ref existing_hash) = existing.secret_key_hash {
        (String::new(), existing_hash.clone(), false)
    } else {
        let k = match generate_secret_api_key() {
            Ok(k) => k,
            Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "500", e.to_string()),
        };
        let h = hash_secret_api_key(&k);
        (k, h, true)
    };

    let imported_at = now_utc_iso();

    if let Some(ref pool) = state.meta_pool {
        let enc_key = &state.secrets_encryption_key;
        let (Ok(jwt_enc), Ok(anon_enc), Ok(sr_enc)) = (
            encrypt_secret_if_needed(&resolved.jwt_secret, enc_key),
            encrypt_secret_if_needed(&resolved.anon_key, enc_key),
            encrypt_secret_if_needed(&resolved.service_role_key, enc_key),
        ) else {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "PROJECT_SECRET_ENCRYPTION_FAILED",
                "Failed to encrypt imported Supabase authentication material",
            );
        };
        let sec_enc_opt = if rotated_secret_key {
            match encrypt_secret_if_needed(&secret_key, enc_key) {
                Ok(v) => Some(v),
                Err(_) => {
                    return json_error(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "PROJECT_SECRET_ENCRYPTION_FAILED",
                        "Failed to encrypt generated project secret key",
                    )
                }
            }
        } else {
            None
        };

        let Ok(client) = pool.inner().get().await else {
            return json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "CONTROL_PLANE_DATABASE_UNAVAILABLE",
                "Control-plane database unavailable",
            );
        };

        let mut cfg_patch = json!({
            "legacy_api_keys_enabled": resolved.legacy_api_keys_enabled,
            "supabase_auth_imported_at": imported_at,
        });
        if let Some(ref alias) = resolved.legacy_jwt_ref {
            cfg_patch["legacy_jwt_ref"] = Value::String(alias.clone());
        }

        let sql = if resolved.legacy_jwt_ref.is_some() {
            "UPDATE public.projects
             SET jwt_secret = NULL,
                 jwt_secret_encrypted = $2,
                 anon_key = NULL,
                 anon_key_encrypted = $3,
                 anon_key_hash = $4,
                 service_role_key = NULL,
                 service_role_key_encrypted = $5,
                 service_role_key_hash = $6,
                 publishable_key = $7,
                 secret_key_hash = COALESCE($8, secret_key_hash),
                 secret_key_encrypted = COALESCE($9, secret_key_encrypted),
                 config = COALESCE(config, '{}'::jsonb) || $10::jsonb,
                 updated_at = NOW()
             WHERE ref = $1 AND deleted_at IS NULL"
        } else {
            "UPDATE public.projects
             SET jwt_secret = NULL,
                 jwt_secret_encrypted = $2,
                 anon_key = NULL,
                 anon_key_encrypted = $3,
                 anon_key_hash = $4,
                 service_role_key = NULL,
                 service_role_key_encrypted = $5,
                 service_role_key_hash = $6,
                 publishable_key = $7,
                 secret_key_hash = COALESCE($8, secret_key_hash),
                 secret_key_encrypted = COALESCE($9, secret_key_encrypted),
                 config = (COALESCE(config, '{}'::jsonb) - 'legacy_jwt_ref') || $10::jsonb,
                 updated_at = NOW()
             WHERE ref = $1 AND deleted_at IS NULL"
        };

        let sec_hash_param: Option<&str> = rotated_secret_key.then_some(secret_key_hash.as_str());
        match client
            .execute(
                sql,
                &[
                    &project_ref,
                    &jwt_enc,
                    &anon_enc,
                    &resolved.anon_key_hash,
                    &sr_enc,
                    &resolved.service_role_key_hash,
                    &publishable_key,
                    &sec_hash_param,
                    &sec_enc_opt,
                    &cfg_patch,
                ],
            )
            .await
        {
            Ok(0) => return json_error(StatusCode::NOT_FOUND, "404", "Project not found"),
            Ok(_) => {
                let _ = client.batch_execute("NOTIFY supacloud_gateway_sync;").await;
            }
            Err(e) => {
                return json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "500",
                    format!("Failed to persist imported Supabase auth material: {e}"),
                );
            }
        }
    }

    let (tenant_env_synced, gotrue_env_synced, postrust_conf_synced) =
        match sync_imported_supabase_material_to_disk(
            &state.tenants_dir,
            &project_ref,
            &resolved,
            &publishable_key,
            &secret_key,
        ) {
            Ok(flags) => flags,
            Err(err) => {
                return json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "TENANT_ENV_WRITE_FAILED",
                    err,
                );
            }
        };

    {
        let mut guard = state.mem.lock();
        if let Some(proj) = guard.projects.get_mut(&project_ref) {
            if rotated_secret_key || proj.secret_key_hash.is_none() {
                proj.secret_key_hash = Some(secret_key_hash.clone());
            }
            proj.updated_at_iso = Some(imported_at.clone());
        }
        if !secret_key.is_empty() {
            guard.project_api_keys.insert(
                project_ref.clone(),
                (publishable_key.clone(), secret_key.clone()),
            );
        } else if let Some(entry) = guard.project_api_keys.get_mut(&project_ref) {
            entry.0 = publishable_key.clone();
        }
        let mat = guard
            .project_runtime_materials
            .entry(project_ref.clone())
            .or_default();
        mat.jwt_secret = resolved.jwt_secret.clone();
        mat.anon_key = resolved.anon_key.clone();
        mat.service_role_key = resolved.service_role_key.clone();
        mat.publishable_key = publishable_key.clone();
        if !secret_key.is_empty() {
            mat.secret_key = secret_key;
        }
        if !mat.config.is_object() {
            mat.config = json!({});
        }
        if let Some(obj) = mat.config.as_object_mut() {
            obj.insert(
                "legacy_api_keys_enabled".to_owned(),
                Value::Bool(resolved.legacy_api_keys_enabled),
            );
            obj.insert(
                "supabase_auth_imported_at".to_owned(),
                Value::String(imported_at.clone()),
            );
            match resolved.legacy_jwt_ref {
                Some(ref alias) => {
                    obj.insert("legacy_jwt_ref".to_owned(), Value::String(alias.clone()));
                }
                None => {
                    obj.remove("legacy_jwt_ref");
                }
            }
        }
    }

    notify_dataplane_legacy_key_policy_change(&state, &project_ref).await;
    restart_tenant_auth_and_rest_best_effort(&state, &project_ref).await;

    let (actor, actor_type) = principal_actor(&principal);
    let request_id = headers
        .get("x-request-id")
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned)
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    state
        .audit
        .record_event(AuditEventRecord {
            project_ref: Some(project_ref.clone()),
            actor,
            actor_type,
            action: "supabase_auth_material.imported".to_owned(),
            method: method.as_str().to_owned(),
            path: uri.path().to_owned(),
            status: StatusCode::OK.as_u16(),
            ip_address: headers
                .get("x-forwarded-for")
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.split(',').next())
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty()),
            user_agent: headers
                .get(axum::http::header::USER_AGENT)
                .and_then(|v| v.to_str().ok())
                .map(str::to_owned),
            request_id,
            metadata: json!({
                "legacy_jwt_ref": resolved.legacy_jwt_ref,
                "legacy_api_keys_enabled": resolved.legacy_api_keys_enabled,
                "anon_key_imported": resolved.anon_key_imported,
                "service_role_key_imported": resolved.service_role_key_imported,
                "anon_key_sha256": resolved.anon_key_hash,
                "service_role_key_sha256": resolved.service_role_key_hash,
            }),
        })
        .await;

    Json(ImportSupabaseAuthMaterialReceipt {
        ok: true,
        project_ref,
        legacy_jwt_ref: resolved.legacy_jwt_ref,
        legacy_api_keys_enabled: resolved.legacy_api_keys_enabled,
        anon_key_imported: resolved.anon_key_imported,
        service_role_key_imported: resolved.service_role_key_imported,
        anon_key_sha256: resolved.anon_key_hash,
        service_role_key_sha256: resolved.service_role_key_hash,
        publishable_key,
        tenant_env_synced,
        gotrue_env_synced,
        postrust_conf_synced,
        imported_at,
    })
    .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime_material::{build_project_runtime_env_map, ensure_aligned_project_keys};
    use crate::state::ProjectRuntimeMaterialRecord;
    use axum::body::to_bytes;
    use axum::http::HeaderValue;
    use jsonwebtoken::{encode, Algorithm, EncodingKey, Header};
    use supacloud_meta_db::{
        ControlPlaneAuthResolver, InMemoryProjectCatalogStore, InMemoryStudioSessionStore,
        MemoryAuditSink, ProjectCatalogEntry, StudioSessionManager,
    };
    use tempfile::TempDir;

    fn test_state(tenants_dir: &FsPath) -> (Arc<ControlBffState>, Arc<MemoryAuditSink>) {
        let sessions = StudioSessionManager::new(
            Arc::new(InMemoryStudioSessionStore::new()),
            "admin",
            "test-password",
        );
        let auth = ControlPlaneAuthResolver::new(
            Some("master-secret-token".to_owned()),
            sessions,
            Arc::new(InMemoryProjectCatalogStore::default()),
        );
        let audit = Arc::new(MemoryAuditSink::new());
        let mut bff = ControlBffState::new(
            auth,
            None,
            audit.clone(),
            "0123456789abcdef0123456789abcdef-enc-key",
            "edge-runtime",
            "http://127.0.0.1:18080".to_owned(),
            "http://127.0.0.1:19091".to_owned(),
        )
        .with_master_token(Some("master-secret-token".to_owned()));
        bff.tenants_dir = tenants_dir.to_path_buf();
        (Arc::new(bff), audit)
    }

    fn seed_project(state: &ControlBffState, project_ref: &str) {
        let pub_key = generate_publishable_api_key().expect("pub key");
        let sec_key = generate_secret_api_key().expect("sec key");
        let sec_hash = hash_secret_api_key(&sec_key);
        let mut guard = state.mem.lock();
        guard.projects.insert(
            project_ref.to_owned(),
            ProjectCatalogEntry {
                id: Uuid::new_v4().to_string(),
                project_ref: project_ref.to_owned(),
                name: "Seagoo Migrated".to_owned(),
                status: "active".to_owned(),
                region: "local".to_owned(),
                db_name: format!("supa_{project_ref}"),
                db_user: format!("role_{project_ref}"),
                secret_key_hash: Some(sec_hash),
                created_at_iso: "2026-12-30T00:00:00.000Z".to_owned(),
                updated_at_iso: None,
            },
        );
        guard
            .project_api_keys
            .insert(project_ref.to_owned(), (pub_key.clone(), sec_key.clone()));
        guard.project_runtime_materials.insert(
            project_ref.to_owned(),
            ProjectRuntimeMaterialRecord {
                jwt_secret: "old-generated-secret-value-1234567890".to_owned(),
                publishable_key: pub_key,
                secret_key: sec_key,
                config: json!({}),
                ..Default::default()
            },
        );
    }

    #[tokio::test]
    async fn imports_cross_ref_supabase_cloud_keys_without_overwriting_and_syncs_disk_env() {
        let tmp = TempDir::new().expect("tempdir");
        let proj = "seagoo";
        std::fs::write(
            tmp.path().join("seagoo.env"),
            "SUPACLOUD_PROJECT_REF=seagoo\nJWT_SECRET=old\n",
        )
        .expect("write env");
        std::fs::write(
            tmp.path().join("seagoo.conf"),
            "db-schemas = \"public\"\njwt-secret = \"old\"\n",
        )
        .expect("write conf");
        let gotrue_dir = tmp.path().join("seagoo_gotrue.d");
        std::fs::create_dir_all(&gotrue_dir).expect("mkdir gotrue.d");
        std::fs::write(
            gotrue_dir.join("runtime.env"),
            "GOTRUE_API_PORT=4105\nGOTRUE_JWT_SECRET=\"old\"\n",
        )
        .expect("write gotrue runtime.env");

        let (state, audit) = test_state(tmp.path());
        seed_project(&state, proj);

        let cloud_ref = "dglewlzugrtygzysqrce";
        let cloud_secret = "super-secret-supabase-cloud-jwt-secret-2026-prod";
        let cloud_anon = mint_hs256_project_role_jwt(cloud_ref, "anon", cloud_secret);
        let cloud_sr = mint_hs256_project_role_jwt(cloud_ref, "service_role", cloud_secret);

        let mut headers = HeaderMap::new();
        headers.insert(
            axum::http::header::AUTHORIZATION,
            HeaderValue::from_static("Bearer master-secret-token"),
        );
        let uri: Uri = "/v1/projects/seagoo/api-keys/import-supabase"
            .parse()
            .expect("uri");

        let resp = import_supabase_auth_material(
            State(Arc::clone(&state)),
            Path(proj.to_owned()),
            Method::POST,
            uri,
            headers,
            Json(ImportSupabaseAuthMaterialRequest {
                jwt_secret: cloud_secret.to_owned(),
                jwt_secret_is_base64: false,
                anon_key: Some(cloud_anon.clone()),
                service_role_key: Some(cloud_sr.clone()),
                legacy_jwt_ref: None,
                enable_legacy_api_keys: Some(true),
            }),
        )
        .await;
        assert_eq!(resp.status(), StatusCode::OK);
        let body: Value =
            serde_json::from_slice(&to_bytes(resp.into_body(), 64 * 1024).await.unwrap()).unwrap();
        assert_eq!(body["ok"], true);
        assert_eq!(body["legacy_jwt_ref"], cloud_ref);
        assert_eq!(body["anon_key_imported"], true);
        assert_eq!(body["service_role_key_imported"], true);
        assert_eq!(body["tenant_env_synced"], true);
        assert_eq!(body["gotrue_env_synced"], true);
        assert_eq!(body["postrust_conf_synced"], true);

        // Ensure ensure_aligned_project_keys preserves the imported foreign-ref keys verbatim!
        let mut loaded = load_project_material(&state, proj).await.expect("loaded");
        ensure_aligned_project_keys(&state, &mut loaded)
            .await
            .expect("aligned");
        assert_eq!(loaded.anon_key, cloud_anon);
        assert_eq!(loaded.service_role_key, cloud_sr);
        assert_eq!(loaded.legacy_jwt_ref.as_deref(), Some(cloud_ref));

        let runtime_env = build_project_runtime_env_map(&state, proj)
            .await
            .expect("runtime env");
        assert_eq!(
            runtime_env
                .get("SUPACLOUD_IMPORTED_LEGACY_JWT_REF")
                .map(String::as_str),
            Some(cloud_ref)
        );
        assert_eq!(
            runtime_env.get("SUPABASE_ANON_KEY").map(String::as_str),
            Some(cloud_anon.as_str())
        );

        let disk_env = std::fs::read_to_string(tmp.path().join("seagoo.env")).expect("env");
        assert!(disk_env.contains(&format!("SUPACLOUD_IMPORTED_LEGACY_JWT_REF={cloud_ref}")));
        assert!(disk_env.contains(&format!("JWT_SECRET={cloud_secret}")));
        let disk_gotrue =
            std::fs::read_to_string(gotrue_dir.join("runtime.env")).expect("gotrue env");
        assert!(disk_gotrue.contains(&format!("GOTRUE_JWT_SECRET={cloud_secret}")));
        let disk_conf = std::fs::read_to_string(tmp.path().join("seagoo.conf")).expect("conf");
        assert!(disk_conf.contains(&format!("jwt-secret = \"{cloud_secret}\"")));
        assert_eq!(audit.snapshot().len(), 1);
    }

    #[test]
    fn supports_docker_refless_keys_and_rejects_mismatched_secret_or_user_sub_tokens() {
        let secret = "docker-self-hosted-jwt-secret-with-32-plus-chars";
        let now = (std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs()) as i64;
        let key = EncodingKey::from_secret(secret.as_bytes()).unwrap();
        let docker_anon = encode(
            &Header::new(Algorithm::HS256),
            &json!({
                "role": "anon",
                "iss": "supabase-demo",
                "iat": now,
                "exp": now + 315_360_000,
            }),
            &key,
        )
        .unwrap();
        let resolved = resolve_imported_supabase_material(
            "seagoo",
            &ImportSupabaseAuthMaterialRequest {
                jwt_secret: secret.to_owned(),
                anon_key: Some(docker_anon.clone()),
                ..Default::default()
            },
        )
        .expect("docker refless anon key accepted");
        assert_eq!(resolved.anon_key, docker_anon);
        assert_eq!(resolved.legacy_jwt_ref, None);
        assert!(!resolved.service_role_key_imported);

        // User JWT with `sub` must be rejected even if role is spoofed or secret matches
        let user_jwt = encode(
            &Header::new(Algorithm::HS256),
            &json!({
                "role": "anon",
                "sub": "11111111-1111-1111-1111-111111111111",
                "exp": now + 3600,
            }),
            &key,
        )
        .unwrap();
        let err = resolve_imported_supabase_material(
            "seagoo",
            &ImportSupabaseAuthMaterialRequest {
                jwt_secret: secret.to_owned(),
                anon_key: Some(user_jwt),
                ..Default::default()
            },
        )
        .expect_err("user sub token rejected");
        assert_eq!(err.1, "INVALID_SUPABASE_ANON_KEY");
    }
}
