//! Control-plane telemetry, preflight verification, and direct cutover policy toggle for retiring
//! legacy HS256 `anon` and `service_role` project API keys (`sec-1`).

use crate::runtime_material::{
    load_project_material, resolve_auth_runtime_mode, sign_es256_gotrue_service_token,
};
use crate::state::{authorize_project_route, json_error, now_utc_iso, ControlBffState};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::{Arc, LazyLock};
use std::time::SystemTime;
use supacloud_runtime_core::security::system_time_to_ms;

type LegacyApiKeyUsageKey = (String, String, String);
type LegacyApiKeyUsageMap = BTreeMap<LegacyApiKeyUsageKey, u64>;

static LEGACY_API_KEY_USES: LazyLock<Mutex<LegacyApiKeyUsageMap>> =
    LazyLock::new(|| Mutex::new(BTreeMap::new()));

/// Records a verified request authenticated with a legacy HS256 `anon` or `service_role` key.
pub fn record_legacy_api_key_use(project_ref: &str, role: &str, surface: &str) {
    let pref = project_ref.trim();
    let role_trimmed = role.trim();
    let surf = surface.trim();
    if pref.is_empty() || role_trimmed.is_empty() || surf.is_empty() {
        return;
    }
    supacloud_contracts::record_deprecated_contract_signal(
        pref,
        supacloud_contracts::DeprecatedContractSignal::LegacyJwtApiKey,
    );
    let mut guard = LEGACY_API_KEY_USES.lock();
    let entry = guard
        .entry((pref.to_owned(), role_trimmed.to_owned(), surf.to_owned()))
        .or_insert(0);
    *entry = entry.saturating_add(1);
}

/// Returns `(total_uses, uses_by_surface)` observed in-process for `project_ref`.
pub fn project_legacy_api_key_uses(project_ref: &str) -> (u64, BTreeMap<String, u64>) {
    let guard = LEGACY_API_KEY_USES.lock();
    let mut total = 0u64;
    let mut by_surface: BTreeMap<String, u64> = BTreeMap::new();
    for ((pref, _role, surface), count) in guard.iter() {
        if pref == project_ref && *count > 0 {
            total = total.saturating_add(*count);
            let surf_total = by_surface.entry(surface.clone()).or_insert(0u64);
            *surf_total = (*surf_total).saturating_add(*count);
        }
    }
    (total, by_surface)
}

/// Clears observed counters for deterministic testing.
pub fn reset_legacy_api_key_uses_for_test(project_ref: Option<&str>) {
    supacloud_contracts::reset_deprecated_signals_for_test(project_ref);
    let mut guard = LEGACY_API_KEY_USES.lock();
    match project_ref {
        Some(target) => guard.retain(|(pref, _, _), _| pref != target),
        None => guard.clear(),
    }
}

fn escape_prometheus_label(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            other => out.push(other),
        }
    }
    out
}

/// Renders Prometheus exposition lines for `supacloud_legacy_api_key_uses_total` recorded in-process.
pub fn render_legacy_api_key_uses_prometheus() -> String {
    let snapshot: Vec<((String, String, String), u64)> = {
        let guard = LEGACY_API_KEY_USES.lock();
        guard
            .iter()
            .filter(|(_, count)| **count > 0)
            .map(|(k, v)| (k.clone(), *v))
            .collect()
    };
    if snapshot.is_empty() {
        return String::new();
    }
    let mut out = String::with_capacity(256 + snapshot.len() * 112);
    out.push_str(
        "# HELP supacloud_legacy_api_key_uses_total Authenticated requests still using legacy HS256 anon or service_role project API keys.\n",
    );
    out.push_str("# TYPE supacloud_legacy_api_key_uses_total counter\n");
    for ((project_ref, role, surface), count) in snapshot {
        out.push_str(&format!(
            "supacloud_legacy_api_key_uses_total{{project_ref=\"{}\",role=\"{}\",surface=\"{}\"}} {count}\n",
            escape_prometheus_label(&project_ref),
            escape_prometheus_label(&role),
            escape_prometheus_label(&surface),
        ));
    }
    out
}

#[derive(Debug, Clone, Serialize)]
pub struct LegacyApiKeyPolicyBlocker {
    pub code: &'static str,
    pub hard: bool,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct LegacyApiKeyPolicyChecks {
    pub es256_jwt_keys_active: bool,
    pub auth_runtime_mode: String,
    pub authority_project_ref: String,
    pub publishable_key_configured: bool,
    pub secret_key_configured: bool,
    pub zero_observed_legacy_traffic: bool,
    pub observed_legacy_uses_total: u64,
    pub observed_by_surface: BTreeMap<String, u64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct LegacyApiKeyPolicyReport {
    pub project_ref: String,
    pub legacy_api_keys_enabled: bool,
    pub ready_to_retire: bool,
    pub checks: LegacyApiKeyPolicyChecks,
    pub blockers: Vec<LegacyApiKeyPolicyBlocker>,
}

#[derive(Debug, Deserialize)]
pub struct PatchLegacyApiKeyPolicyRequest {
    pub legacy_api_keys_enabled: bool,
    #[serde(default)]
    pub force: bool,
}

pub(crate) async fn evaluate_legacy_api_key_policy(
    state: &ControlBffState,
    project_ref: &str,
) -> Option<LegacyApiKeyPolicyReport> {
    let project = load_project_material(state, project_ref).await?;
    let (auth_mode, authority_ref) = resolve_auth_runtime_mode(state, project_ref);
    let authority_material = if authority_ref == project_ref {
        Some(project.clone())
    } else {
        load_project_material(state, &authority_ref).await
    };

    let now_secs = system_time_to_ms(SystemTime::now()) / 1000;
    let authority_env_path = state.tenants_dir.join(format!("{authority_ref}.env"));
    let authority_env_has_jwt_keys = if authority_env_path.exists() {
        supacloud_fs_authority::tenant_env::read_tenant_env(&state.tenants_dir, &authority_ref)
            .ok()
            .is_some_and(|env| {
                env.get("JWT_KEYS")
                    .map(|s| !s.trim().is_empty())
                    .unwrap_or(false)
            })
    } else {
        true
    };
    let es256_jwt_keys_active = authority_env_has_jwt_keys
        && authority_material
            .as_ref()
            .and_then(|auth| sign_es256_gotrue_service_token(auth, now_secs))
            .is_some();
    let publishable_key_configured = project.publishable_key.starts_with("sb_publishable_");
    let secret_key_configured = project.secret_key.starts_with("sb_secret_")
        || project
            .secret_key_hash
            .as_deref()
            .is_some_and(|h| h.len() == 64);
    let (observed_legacy_uses_total, observed_by_surface) =
        project_legacy_api_key_uses(project_ref);
    let zero_observed_legacy_traffic = observed_legacy_uses_total == 0;

    let mut blockers = Vec::new();
    if !es256_jwt_keys_active {
        blockers.push(LegacyApiKeyPolicyBlocker {
            code: "MISSING_ES256_JWT_KEYS",
            hard: true,
            message: format!(
                "Asymmetric ES256 JWT_KEYS must be active on authority '{authority_ref}' before disabling legacy HS256 API keys; otherwise internal GoTrue admin requests fail closed with 503."
            ),
        });
    }
    if !publishable_key_configured {
        blockers.push(LegacyApiKeyPolicyBlocker {
            code: "MISSING_OPAQUE_PUBLISHABLE_KEY",
            hard: true,
            message: "Opaque sb_publishable_* API key is not configured for this project."
                .to_owned(),
        });
    }
    if !secret_key_configured {
        blockers.push(LegacyApiKeyPolicyBlocker {
            code: "MISSING_OPAQUE_SECRET_KEY",
            hard: true,
            message: "Opaque sb_secret_* API key is not configured for this project.".to_owned(),
        });
    }

    let ready_to_retire = blockers.is_empty();
    Some(LegacyApiKeyPolicyReport {
        project_ref: project_ref.to_owned(),
        legacy_api_keys_enabled: project.legacy_api_keys_enabled,
        ready_to_retire,
        checks: LegacyApiKeyPolicyChecks {
            es256_jwt_keys_active,
            auth_runtime_mode: auth_mode.as_str().to_owned(),
            authority_project_ref: authority_ref,
            publishable_key_configured,
            secret_key_configured,
            zero_observed_legacy_traffic,
            observed_legacy_uses_total,
            observed_by_surface,
        },
        blockers,
    })
}

fn upsert_tenant_env_legacy_flag(
    tenants_dir: &std::path::Path,
    project_ref: &str,
    enabled: bool,
    publishable_key: Option<&str>,
    secret_key: Option<&str>,
) -> Result<(), String> {
    if !supacloud_contracts::is_operational_project_ref(project_ref) {
        return Ok(());
    }
    let filename = format!("{project_ref}.env");
    let Some(bytes) = supacloud_fs_authority::read_confined_regular(
        tenants_dir,
        std::path::Path::new(""),
        &filename,
    )
    .map_err(|e| format!("failed to read tenant env: {e}"))?
    else {
        return Ok(());
    };
    let existing =
        std::str::from_utf8(&bytes).map_err(|_| "invalid tenant env encoding".to_owned())?;
    let flag_val = if enabled { "true" } else { "false" };
    let mut updated_lines = Vec::new();
    let mut replaced = false;
    let mut has_pub = false;
    let mut has_sec = false;
    for line in existing.lines() {
        let trimmed = line.trim_start();
        if !trimmed.starts_with('#') {
            if let Some((k, v)) = trimmed.split_once('=') {
                let key_name = k.trim();
                let val_trimmed = v.trim().trim_matches('"').trim_matches('\'');
                if key_name == "SUPACLOUD_LEGACY_API_KEYS_ENABLED" {
                    if !replaced {
                        updated_lines.push(format!("SUPACLOUD_LEGACY_API_KEYS_ENABLED={flag_val}"));
                        replaced = true;
                    }
                    continue;
                }
                if key_name == "SUPABASE_PUBLISHABLE_KEY"
                    && val_trimmed.starts_with("sb_publishable_")
                {
                    has_pub = true;
                }
                if key_name == "SUPABASE_SECRET_KEY" && val_trimmed.starts_with("sb_secret_") {
                    has_sec = true;
                }
            }
        }
        updated_lines.push(line.to_owned());
    }
    if !has_pub {
        if let Some(pk) = publishable_key.filter(|k| k.starts_with("sb_publishable_")) {
            updated_lines.push(format!("SUPABASE_PUBLISHABLE_KEY={pk}"));
        }
    }
    if !has_sec {
        if let Some(sk) = secret_key.filter(|k| k.starts_with("sb_secret_")) {
            updated_lines.push(format!("SUPABASE_SECRET_KEY={sk}"));
        }
    }
    if !replaced {
        updated_lines.push(format!("SUPACLOUD_LEGACY_API_KEYS_ENABLED={flag_val}"));
    }
    let mut new_content = updated_lines.join("\n");
    new_content.push('\n');

    supacloud_fs_authority::atomic_write_durable(
        tenants_dir,
        &filename,
        new_content.as_bytes(),
        0o600,
    )
    .map_err(|e| format!("failed to atomically replace tenant env: {e}"))?;
    Ok(())
}

pub(crate) async fn notify_dataplane_legacy_key_policy_change(
    state: &ControlBffState,
    project_ref: &str,
) {
    let Some(token) = state
        .master_token
        .clone()
        .or_else(|| std::env::var("MASTER_TOKEN").ok())
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
    else {
        return;
    };

    let dgw_base = state.data_gateway_url.trim_end_matches('/');
    if !dgw_base.is_empty() {
        let _ = state
            .http
            .post(format!("{dgw_base}/internal/snapshot/reload"))
            .header("x-supacloud-internal-auth", format!("Bearer {token}"))
            .timeout(std::time::Duration::from_secs(2))
            .send()
            .await;
    }

    let edge_internal = std::env::var("EDGE_RUNTIME_INTERNAL")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            let port = std::env::var("EDGE_RUNTIME_PORT")
                .ok()
                .and_then(|p| p.trim().parse::<u16>().ok())
                .unwrap_or(9005);
            format!("127.0.0.1:{port}")
        });
    let edge_url = if edge_internal.starts_with("http://") || edge_internal.starts_with("https://")
    {
        edge_internal
    } else {
        format!("http://{edge_internal}")
    };
    let _ = state
        .http
        .post(format!(
            "{}/invalidate-env/{project_ref}",
            edge_url.trim_end_matches('/')
        ))
        .bearer_auth(&token)
        .timeout(std::time::Duration::from_secs(2))
        .send()
        .await;
}

pub(crate) async fn persist_legacy_api_keys_enabled(
    state: &ControlBffState,
    project_ref: &str,
    enabled: bool,
) -> Result<(), Response> {
    let loaded = load_project_material(state, project_ref).await;
    let previous_enabled = loaded
        .as_ref()
        .map(|m| m.legacy_api_keys_enabled)
        .unwrap_or(true);
    let pub_key_opt = loaded
        .as_ref()
        .map(|m| m.publishable_key.as_str())
        .filter(|s| !s.is_empty());
    let sec_key_opt = loaded
        .as_ref()
        .map(|m| m.secret_key.as_str())
        .filter(|s| !s.is_empty());

    // 1. Update PostgreSQL first so a DB outage never leaves disk `.env` ahead of control-plane truth.
    if let Some(ref pool) = state.meta_pool {
        let client = pool.inner().get().await.map_err(|e| {
            json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "503",
                format!("control-plane database unavailable: {e}"),
            )
        })?;
        let patch = json!({ "legacy_api_keys_enabled": enabled });
        let updated = client
            .execute(
                "UPDATE public.projects
                 SET config = COALESCE(config, '{}'::jsonb) || $2::jsonb,
                     updated_at = NOW()
                 WHERE ref = $1 AND deleted_at IS NULL",
                &[&project_ref, &patch],
            )
            .await
            .map_err(|e| {
                json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "500",
                    format!("failed to persist legacy API key policy: {e}"),
                )
            })?;
        if updated != 1 {
            return Err(json_error(
                StatusCode::NOT_FOUND,
                "404",
                "Project not found",
            ));
        }
    }

    // 2. Atomically update tenant `.env` on disk (rolling back DB flag if disk write fails).
    if let Err(err) = upsert_tenant_env_legacy_flag(
        &state.tenants_dir,
        project_ref,
        enabled,
        pub_key_opt,
        sec_key_opt,
    ) {
        if let Some(ref pool) = state.meta_pool {
            if let Ok(client) = pool.inner().get().await {
                let rollback = json!({ "legacy_api_keys_enabled": previous_enabled });
                let _ = client
                    .execute(
                        "UPDATE public.projects
                         SET config = COALESCE(config, '{}'::jsonb) || $2::jsonb,
                             updated_at = NOW()
                         WHERE ref = $1 AND deleted_at IS NULL",
                        &[&project_ref, &rollback],
                    )
                    .await;
            }
        }
        return Err(json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "TENANT_ENV_WRITE_FAILED",
            err,
        ));
    }

    // 3. Notify autonomous Pingap edge reconciler so `reject_legacy_role_jwts` updates immediately.
    if let Some(ref pool) = state.meta_pool {
        if let Ok(client) = pool.inner().get().await {
            let _ = client.batch_execute("NOTIFY supacloud_gateway_sync;").await;
        }
    }

    // 4. Synchronize in-memory material store.
    {
        let mut guard = state.mem.lock();
        if let Some(proj) = guard.projects.get_mut(project_ref) {
            proj.updated_at_iso = Some(now_utc_iso());
            let mat = guard
                .project_runtime_materials
                .entry(project_ref.to_owned())
                .or_default();
            if !mat.config.is_object() {
                mat.config = json!({});
            }
            if let Some(obj) = mat.config.as_object_mut() {
                obj.insert("legacy_api_keys_enabled".to_owned(), Value::Bool(enabled));
            }
        }
    }

    // 5. Best-effort invalidate Edge Runtime tenant env cache & reload Data Gateway snapshot.
    notify_dataplane_legacy_key_policy_change(state, project_ref).await;
    Ok(())
}

/// `GET /v1/projects/{project_ref}/api-keys/legacy-policy`
pub async fn get_project_legacy_api_key_policy(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let Some(report) = evaluate_legacy_api_key_policy(&state, &project_ref).await else {
        return json_error(StatusCode::NOT_FOUND, "404", "Project not found");
    };
    Json(report).into_response()
}

/// `PATCH /v1/projects/{project_ref}/api-keys/legacy-policy`
pub async fn patch_project_legacy_api_key_policy(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(payload): Json<PatchLegacyApiKeyPolicyRequest>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let Some(report) = evaluate_legacy_api_key_policy(&state, &project_ref).await else {
        return json_error(StatusCode::NOT_FOUND, "404", "Project not found");
    };

    if !payload.legacy_api_keys_enabled {
        let active_blockers: Vec<&LegacyApiKeyPolicyBlocker> = report
            .blockers
            .iter()
            .filter(|b| b.hard || !payload.force)
            .collect();
        if !active_blockers.is_empty() {
            let summary = active_blockers
                .iter()
                .map(|b| format!("{}: {}", b.code, b.message))
                .collect::<Vec<_>>()
                .join("; ");
            return (
                StatusCode::CONFLICT,
                Json(json!({
                    "error": "LEGACY_API_KEY_RETIREMENT_BLOCKED",
                    "code": "LEGACY_API_KEY_RETIREMENT_BLOCKED",
                    "message": summary,
                    "policy": report,
                })),
            )
                .into_response();
        }
    }

    if let Err(resp) =
        persist_legacy_api_keys_enabled(&state, &project_ref, payload.legacy_api_keys_enabled).await
    {
        return resp;
    }

    let Some(updated) = evaluate_legacy_api_key_policy(&state, &project_ref).await else {
        return json_error(StatusCode::NOT_FOUND, "404", "Project not found");
    };
    Json(updated).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::ProjectRuntimeMaterialRecord;
    use axum::body::to_bytes;
    use axum::http::HeaderValue;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use base64::Engine as _;
    use p256::elliptic_curve::sec1::ToSec1Point as _;
    use supacloud_meta_db::crypto::{
        generate_publishable_api_key, generate_secret_api_key, hash_secret_api_key,
    };
    use supacloud_meta_db::{
        ControlPlaneAuthResolver, InMemoryProjectCatalogStore, InMemoryStudioSessionStore,
        MemoryAuditSink, ProjectCatalogEntry, StudioSessionManager,
    };
    use tempfile::TempDir;

    fn loopback_endpoint(port: u16) -> String {
        format!("{}://127.0.0.1:{port}", "http")
    }

    fn sample_es256_jwk_json() -> String {
        let secret = p256::SecretKey::from_bytes(&[7u8; 32].into()).expect("valid p256 key");
        let point = secret.public_key().to_sec1_point(false);
        let d = URL_SAFE_NO_PAD.encode(secret.to_bytes());
        let x = URL_SAFE_NO_PAD.encode(point.x().expect("x"));
        let y = URL_SAFE_NO_PAD.encode(point.y().expect("y"));
        json!([{
            "kty": "EC",
            "alg": "ES256",
            "crv": "P-256",
            "use": "sig",
            "kid": "sec1-es256-kid",
            "x": x,
            "y": y,
            "d": d,
        }])
        .to_string()
    }

    #[tokio::test]
    async fn legacy_api_key_policy_enforces_hard_es256_and_opaque_prereqs_and_allows_direct_cutover(
    ) {
        let proj = "abcdefghijklmnopqrst";
        reset_legacy_api_key_uses_for_test(Some(proj));

        let tenants_tmp = TempDir::new().expect("tempdir");
        let env_path = tenants_tmp.path().join(format!("{proj}.env"));
        std::fs::write(&env_path, "SUPACLOUD_PROJECT_REF=abcdefghijklmnopqrst\n")
            .expect("write env");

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
        let mut bff = ControlBffState::new(
            auth,
            None,
            Arc::new(MemoryAuditSink::new()),
            "0123456789abcdef0123456789abcdef-enc-key",
            "edge-runtime",
            loopback_endpoint(8080),
            loopback_endpoint(9091),
        )
        .with_master_token(Some("master-secret-token".to_owned()));
        bff.tenants_dir = tenants_tmp.path().to_path_buf();

        let pub_key = generate_publishable_api_key().expect("pub key");
        let sec_key = generate_secret_api_key().expect("sec key");
        let sec_hash = hash_secret_api_key(&sec_key);
        {
            let mut guard = bff.mem.lock();
            guard.projects.insert(
                proj.to_owned(),
                ProjectCatalogEntry {
                    id: "1".to_owned(),
                    project_ref: proj.to_owned(),
                    name: "Demo".to_owned(),
                    status: "active".to_owned(),
                    region: "local".to_owned(),
                    db_name: format!("supa_{proj}"),
                    db_user: format!("role_{proj}"),
                    secret_key_hash: Some(sec_hash),
                    created_at_iso: "2026-12-27T00:00:00.000Z".to_owned(),
                    updated_at_iso: None,
                },
            );
            guard
                .project_api_keys
                .insert(proj.to_owned(), (pub_key.clone(), sec_key.clone()));
            guard.project_runtime_materials.insert(
                proj.to_owned(),
                ProjectRuntimeMaterialRecord {
                    jwt_secret: "0123456789abcdef0123456789abcdef-jwt-secret".to_owned(),
                    publishable_key: pub_key,
                    secret_key: sec_key,
                    config: json!({}),
                    ..Default::default()
                },
            );
        }
        let state = Arc::new(bff);
        let mut headers = HeaderMap::new();
        headers.insert(
            axum::http::header::AUTHORIZATION,
            HeaderValue::from_static("Bearer master-secret-token"),
        );
        let uri: Uri = format!("/v1/projects/{proj}/api-keys/legacy-policy")
            .parse()
            .expect("uri");

        // 1. Without ES256 JWT_KEYS, preflight reports MISSING_ES256_JWT_KEYS and even force=true is blocked (409).
        let get_resp = get_project_legacy_api_key_policy(
            State(Arc::clone(&state)),
            Path(proj.to_owned()),
            Method::GET,
            uri.clone(),
            headers.clone(),
        )
        .await;
        assert_eq!(get_resp.status(), StatusCode::OK);
        let report_json: Value =
            serde_json::from_slice(&to_bytes(get_resp.into_body(), 64 * 1024).await.unwrap())
                .unwrap();
        assert_eq!(report_json["legacy_api_keys_enabled"], true);
        assert_eq!(report_json["ready_to_retire"], false);
        assert_eq!(report_json["blockers"][0]["code"], "MISSING_ES256_JWT_KEYS");
        assert_eq!(report_json["blockers"][0]["hard"], true);

        let blocked_patch = patch_project_legacy_api_key_policy(
            State(Arc::clone(&state)),
            Path(proj.to_owned()),
            Method::PATCH,
            uri.clone(),
            headers.clone(),
            Json(PatchLegacyApiKeyPolicyRequest {
                legacy_api_keys_enabled: false,
                force: true,
            }),
        )
        .await;
        assert_eq!(blocked_patch.status(), StatusCode::CONFLICT);

        // 2. Configure ES256 JWT_KEYS: even when legacy key telemetry is non-zero, direct cutover is immediately ready without gray-observation wait.
        std::fs::write(
            &env_path,
            format!(
                "SUPACLOUD_PROJECT_REF={proj}\nJWT_KEYS='{}'\n",
                sample_es256_jwk_json()
            ),
        )
        .expect("write env with JWT_KEYS");
        record_legacy_api_key_use(proj, "anon", "auth_broker");
        let prom = render_legacy_api_key_uses_prometheus();
        assert!(prom.contains(&format!(
            "supacloud_legacy_api_key_uses_total{{project_ref=\"{proj}\",role=\"anon\",surface=\"auth_broker\"}} 1"
        )));

        let ready_resp = get_project_legacy_api_key_policy(
            State(Arc::clone(&state)),
            Path(proj.to_owned()),
            Method::GET,
            uri.clone(),
            headers.clone(),
        )
        .await;
        assert_eq!(ready_resp.status(), StatusCode::OK);
        let ready_body: Value =
            serde_json::from_slice(&to_bytes(ready_resp.into_body(), 64 * 1024).await.unwrap())
                .unwrap();
        assert_eq!(ready_body["ready_to_retire"], true);
        assert_eq!(ready_body["blockers"], json!([]));
        assert_eq!(ready_body["checks"]["observed_legacy_uses_total"], 1);

        // 3. Direct cutover (force=false) immediately retires legacy keys and writes SUPACLOUD_LEGACY_API_KEYS_ENABLED=false atomically.
        let applied = patch_project_legacy_api_key_policy(
            State(Arc::clone(&state)),
            Path(proj.to_owned()),
            Method::PATCH,
            uri,
            headers,
            Json(PatchLegacyApiKeyPolicyRequest {
                legacy_api_keys_enabled: false,
                force: false,
            }),
        )
        .await;
        assert_eq!(applied.status(), StatusCode::OK);
        let applied_body: Value =
            serde_json::from_slice(&to_bytes(applied.into_body(), 64 * 1024).await.unwrap())
                .unwrap();
        assert_eq!(applied_body["legacy_api_keys_enabled"], false);

        let disk_env = std::fs::read_to_string(&env_path).expect("read updated env");
        assert!(disk_env.contains("SUPACLOUD_LEGACY_API_KEYS_ENABLED=false"));
        let reloaded = load_project_material(&state, proj).await.expect("reloaded");
        assert!(!reloaded.legacy_api_keys_enabled);
        reset_legacy_api_key_uses_for_test(Some(proj));
    }
}
