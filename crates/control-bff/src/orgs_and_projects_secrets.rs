use super::*;

pub async fn list_project_secrets(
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
    match load_project_secret_rows(&state, &project_ref).await {
        Ok(list) => Json(list).into_response(),
        Err(resp) => resp,
    }
}

async fn upsert_project_secret_items(
    state: &ControlBffState,
    project_ref: &str,
    items: Vec<UpsertSecretItem>,
) -> Result<usize, Response> {
    let now = now_utc_iso();
    let mut encrypted_pairs = Vec::with_capacity(items.len());
    for item in items {
        let name = item.name.trim().to_owned();
        if name.is_empty() || name.len() > 256 {
            return Err(json_error(
                StatusCode::BAD_REQUEST,
                "400",
                "Secret name cannot be empty or exceed 256 characters",
            ));
        }
        let enc = encrypt_secret_if_needed(&item.value, &state.secrets_encryption_key)
            .map_err(|e| json_error(StatusCode::INTERNAL_SERVER_ERROR, "500", e.to_string()))?;
        encrypted_pairs.push((name, enc));
    }
    if let Some(ref pool) = state.meta_pool {
        let client = pool.inner().get().await.map_err(|e| {
            json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "503",
                format!("control-plane database unavailable: {e}"),
            )
        })?;
        for (name, enc) in &encrypted_pairs {
            client
                .execute(
                    "INSERT INTO public.project_secrets (project_ref, name, value, updated_at)
                     VALUES ($1, $2, $3, NOW())
                     ON CONFLICT (project_ref, name)
                     DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()",
                    &[&project_ref, name, enc],
                )
                .await
                .map_err(|e| {
                    json_error(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "500",
                        format!("failed to persist project secret '{name}': {e}"),
                    )
                })?;
        }
    }
    let mut guard = state.mem.lock();
    let map = guard
        .project_secrets
        .entry(project_ref.to_owned())
        .or_default();
    for (name, enc) in &encrypted_pairs {
        map.insert(name.clone(), (enc.clone(), now.clone()));
    }
    Ok(encrypted_pairs.len())
}

pub async fn upsert_project_secrets(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(items): Json<Vec<UpsertSecretItem>>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    match upsert_project_secret_items(&state, &project_ref, items).await {
        Ok(saved) => Json(serde_json::json!({ "saved": saved })).into_response(),
        Err(resp) => resp,
    }
}

async fn delete_project_secret_names(
    state: &ControlBffState,
    project_ref: &str,
    names: &[String],
) -> Result<(), Response> {
    if let Some(ref pool) = state.meta_pool {
        let client = pool.inner().get().await.map_err(|e| {
            json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "503",
                format!("control-plane database unavailable: {e}"),
            )
        })?;
        for name in names {
            client
                .execute(
                    "DELETE FROM public.project_secrets WHERE project_ref = $1 AND name = $2",
                    &[&project_ref, name],
                )
                .await
                .map_err(|e| {
                    json_error(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "500",
                        format!("failed to delete project secret '{name}': {e}"),
                    )
                })?;
        }
    }
    let mut guard = state.mem.lock();
    if let Some(map) = guard.project_secrets.get_mut(project_ref) {
        for name in names {
            map.remove(name);
        }
    }
    Ok(())
}

pub async fn delete_project_secret(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, secret_name)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if let Err(resp) =
        delete_project_secret_names(&state, &project_ref, std::slice::from_ref(&secret_name)).await
    {
        return resp;
    }
    Json(serde_json::json!({ "deleted": true, "name": secret_name })).into_response()
}

fn function_secret_prefix(slug: Option<&str>) -> Result<String, Response> {
    match slug {
        None => Ok("EDGEFN_".to_owned()),
        Some(slug) => {
            let trimmed = slug.trim();
            if trimmed.is_empty()
                || trimmed.len() > 64
                || !trimmed
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
            {
                return Err(json_error(
                    StatusCode::BAD_REQUEST,
                    "400",
                    "Invalid function slug",
                ));
            }
            Ok(format!("EDGEFN_{}_", trimmed.to_ascii_uppercase()))
        }
    }
}

async fn list_masked_function_secrets(
    state: &ControlBffState,
    project_ref: &str,
    prefix: &str,
) -> Result<Vec<MaskedSecretItem>, Response> {
    let all = load_project_secret_rows(state, project_ref).await?;
    Ok(all
        .into_iter()
        .filter(|secret| secret.name.starts_with(prefix))
        .collect())
}

async fn upsert_function_secret_items(
    state: &ControlBffState,
    project_ref: &str,
    prefix: &str,
    items: Vec<UpsertSecretItem>,
) -> Result<usize, Response> {
    let prefixed = items
        .into_iter()
        .map(|item| UpsertSecretItem {
            name: format!("{prefix}{}", item.name.trim()),
            value: item.value,
        })
        .collect();
    upsert_project_secret_items(state, project_ref, prefixed).await
}

async fn delete_function_secret_names(
    state: &ControlBffState,
    project_ref: &str,
    prefix: &str,
    names: Vec<String>,
) -> Result<(), Response> {
    let prefixed: Vec<String> = names
        .into_iter()
        .map(|name| format!("{prefix}{}", name.trim()))
        .collect();
    delete_project_secret_names(state, project_ref, &prefixed).await
}

pub async fn list_project_function_secrets(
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
    match list_masked_function_secrets(&state, &project_ref, "EDGEFN_").await {
        Ok(list) => Json(list).into_response(),
        Err(resp) => resp,
    }
}

pub async fn upsert_project_function_secrets(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(items): Json<Vec<UpsertSecretItem>>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    match upsert_function_secret_items(&state, &project_ref, "EDGEFN_", items).await {
        Ok(saved) => Json(serde_json::json!({ "saved": saved })).into_response(),
        Err(resp) => resp,
    }
}

pub async fn delete_project_function_secrets(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(names): Json<Vec<String>>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    match delete_function_secret_names(&state, &project_ref, "EDGEFN_", names).await {
        Ok(()) => Json(serde_json::json!({})).into_response(),
        Err(resp) => resp,
    }
}

pub async fn list_function_secrets(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, slug)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let prefix = match function_secret_prefix(Some(&slug)) {
        Ok(prefix) => prefix,
        Err(resp) => return resp,
    };
    match list_masked_function_secrets(&state, &project_ref, &prefix).await {
        Ok(list) => Json(list).into_response(),
        Err(resp) => resp,
    }
}

pub async fn upsert_function_secrets(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, slug)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(items): Json<Vec<UpsertSecretItem>>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let prefix = match function_secret_prefix(Some(&slug)) {
        Ok(prefix) => prefix,
        Err(resp) => return resp,
    };
    match upsert_function_secret_items(&state, &project_ref, &prefix, items).await {
        Ok(saved) => Json(serde_json::json!({ "saved": saved })).into_response(),
        Err(resp) => resp,
    }
}

pub async fn delete_function_secrets(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, slug)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(names): Json<Vec<String>>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let prefix = match function_secret_prefix(Some(&slug)) {
        Ok(prefix) => prefix,
        Err(resp) => return resp,
    };
    match delete_function_secret_names(&state, &project_ref, &prefix, names).await {
        Ok(()) => Json(serde_json::json!({})).into_response(),
        Err(resp) => resp,
    }
}

pub async fn upsert_control_secret(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<UpsertControlSecretRequest>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    const ALLOWED_SCOPES: &[&str] = &[
        "captcha",
        "connector",
        "auth-hook",
        "sms-provider",
        "webhook",
        "wrapper",
        "notification",
        "app-secret",
        "oauth-provider",
        "storage-s3",
    ];
    if !ALLOWED_SCOPES.contains(&body.scope.as_str()) {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "Unsupported control secret scope",
        );
    }
    let ctx = EnvelopeContext {
        project_ref: Some(project_ref.clone()),
        scope: Some(body.scope.clone()),
        name: Some(body.name.clone()),
        purpose: None,
    };
    let enc = match encrypt_secret_with_context_if_needed(
        &body.value,
        &state.secrets_encryption_key,
        Some(&ctx),
    ) {
        Ok(v) => v,
        Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "500", e.to_string()),
    };
    if let Some(ref pool) = state.meta_pool {
        let Ok(client) = pool.inner().get().await else {
            return json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "CONTROL_PLANE_DATABASE_UNAVAILABLE",
                "Control-plane database unavailable",
            );
        };
        if !matches!(
            client
                .execute(
                    "INSERT INTO public.project_control_secrets (project_ref, scope, name, value_encrypted, updated_at)
                     VALUES ($1, $2, $3, $4, NOW())
                     ON CONFLICT (project_ref, scope, name)
                     DO UPDATE SET value_encrypted = EXCLUDED.value_encrypted, updated_at = NOW()",
                    &[&project_ref, &body.scope, &body.name, &enc],
                )
                .await,
            Ok(1)
        ) {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "CONTROL_SECRET_WRITE_FAILED",
                "Failed to persist control secret",
            );
        }
    }
    state
        .mem
        .lock()
        .control_secrets
        .entry(project_ref)
        .or_default()
        .insert((body.scope.clone(), body.name.clone()), enc);
    Json(serde_json::json!({ "ok": true, "scope": body.scope, "name": body.name })).into_response()
}

pub async fn list_project_branches(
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
    Json(serde_json::json!([
        {
            "project_ref": project_ref,
            "name": "main",
            "is_default": true,
            "status": "ACTIVE_HEALTHY"
        }
    ]))
    .into_response()
}

pub async fn create_project_branch(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<CreateBranchRequest>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if body.branch_name.trim().is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "400", "branch_name is required");
    }
    match state
        .ops
        .clone_branch(&project_ref, body.branch_name.trim())
        .await
    {
        Ok(outcome) => (
            StatusCode::CREATED,
            Json(serde_json::json!({
                "parent_project_ref": outcome.parent_project_ref,
                "branch_name": outcome.branch_name,
                "target_db_name": outcome.target_db_name,
                "strategy": outcome.strategy,
                "template_db_name": outcome.template_db_name,
                "file_copy_sql": outcome.file_copy_sql,
                "engine": "supacloud-platformd/branch-clone",
                "status": outcome.status
            })),
        )
            .into_response(),
        Err(err) => json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "BRANCH_CLONE_FAILED",
            err,
        ),
    }
}

fn load_project_backup_entries_from_root(
    root: &std::path::Path,
    project_ref: &str,
) -> Vec<serde_json::Value> {
    if !is_valid_project_ref(project_ref) || project_ref.len() > 20 {
        return Vec::new();
    }
    let dir = root.join(project_ref);
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut names: Vec<std::path::PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().and_then(|x| x.to_str()) == Some("json"))
        .collect();
    names.sort();
    names.reverse();
    let mut items = Vec::new();
    for path in names.into_iter().take(100) {
        if let Ok(raw) = std::fs::read_to_string(&path) {
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
                items.push(val);
            }
        }
    }
    items
}

pub(crate) fn load_project_backup_entries(project_ref: &str) -> Vec<serde_json::Value> {
    let root = std::env::var("SUPACLOUD_PROJECT_BACKUPS_DIR")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty() && s.starts_with('/') && !s.split('/').any(|seg| seg == ".."))
        .unwrap_or_else(|| "/var/lib/supacloud/backups/projects".to_owned());
    load_project_backup_entries_from_root(std::path::Path::new(&root), project_ref)
}

pub async fn list_project_backups(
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
    let backups = load_project_backup_entries(&project_ref);
    Json(serde_json::json!({
        "region": "local",
        "pitr_enabled": false,
        "backups": backups
    }))
    .into_response()
}

pub async fn list_project_database_backups(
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
    Json(load_project_backup_entries(&project_ref)).into_response()
}

pub async fn list_offline_packages(
    State(state): State<Arc<ControlBffState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    let output_dir = std::env::var("SUPACLOUD_OFFLINE_BUNDLE_OUTPUT_DIR")
        .unwrap_or_else(|_| "/opt/supacloud/offline-bundles".to_owned());
    let bundles = state.ops.list_offline_bundles(&output_dir).await;
    Json(serde_json::json!({
        "schema": "supacloud.offline-bundle-manifest.v1",
        "engine": "supacloud-platformd",
        "output_dir": output_dir,
        "bundles": bundles
    }))
    .into_response()
}

#[derive(Debug, serde::Deserialize)]
pub struct BuildOfflineBundleBody {
    pub kind: String,
    #[serde(rename = "releaseVersion")]
    pub release_version: String,
    pub architecture: String,
    pub output_dir: Option<String>,
    #[serde(rename = "targetComponent")]
    pub target_component: Option<String>,
    pub addon_id: Option<String>,
    pub compression: Option<String>,
    #[serde(default)]
    pub synthetic_smoke: bool,
}

pub async fn build_offline_package(
    State(state): State<Arc<ControlBffState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<BuildOfflineBundleBody>,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    let output_dir = body.output_dir.unwrap_or_else(|| {
        std::env::var("SUPACLOUD_OFFLINE_BUNDLE_OUTPUT_DIR")
            .unwrap_or_else(|_| "/opt/supacloud/offline-bundles".to_owned())
    });
    let request = crate::platform_ops::BuildOfflineBundleRequest {
        kind: body.kind,
        release_version: body.release_version,
        architecture: body.architecture,
        output_dir,
        target_component: body.target_component,
        addon_id: body.addon_id,
        compression: body.compression,
        synthetic_smoke: body.synthetic_smoke,
    };
    match state.ops.build_offline_bundle(request).await {
        Ok(artifact) => (StatusCode::CREATED, Json(artifact)).into_response(),
        Err(err) => json_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "OFFLINE_BUNDLE_FAILED",
            err,
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn control_secret_write_does_not_fall_back_to_memory_on_database_failure() {
        use supacloud_meta_db::{
            ControlPlaneAuthResolver, InMemoryProjectCatalogStore, InMemoryStudioSessionStore,
            MemoryAuditSink, MetaDbPool, StudioSessionManager,
        };

        let pool = MetaDbPool::connect_lazy("postgresql://localhost/test", 1).unwrap();
        pool.inner().close();
        let auth = ControlPlaneAuthResolver::new(
            Some("master-secret-token".to_owned()),
            StudioSessionManager::new(Arc::new(InMemoryStudioSessionStore::new()), "admin", "test"),
            Arc::new(InMemoryProjectCatalogStore::default()),
        );
        let state = Arc::new(ControlBffState::new(
            auth,
            Some(pool),
            Arc::new(MemoryAuditSink::new()),
            "0123456789abcdef0123456789abcdef",
            "edge-runtime",
            "",
            "",
        ));
        let mut headers = HeaderMap::new();
        headers.insert(
            axum::http::header::AUTHORIZATION,
            "Bearer master-secret-token".parse().unwrap(),
        );
        let response = upsert_control_secret(
            State(Arc::clone(&state)),
            Path("projapp".to_owned()),
            Method::POST,
            "/v1/projects/projapp/control-secrets".parse().unwrap(),
            headers,
            Json(UpsertControlSecretRequest {
                scope: "webhook".to_owned(),
                name: "signing_key".to_owned(),
                value: "test-value".to_owned(),
            }),
        )
        .await;

        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert!(state.mem.lock().control_secrets.is_empty());
    }

    #[test]
    fn function_secret_prefix_matches_legacy_route_contract() {
        assert_eq!(function_secret_prefix(None).unwrap(), "EDGEFN_");
        assert_eq!(
            function_secret_prefix(Some("supauth")).unwrap(),
            "EDGEFN_SUPAUTH_"
        );
        assert!(function_secret_prefix(Some("../escape")).is_err());
        let masked = MaskedSecretItem::new(
            "EDGEFN_SUPAUTH_SUPAOAUTH_BFF_SIGNING_SECRET".to_owned(),
            "2026-01-01T00:00:00.000Z".to_owned(),
        );
        let encoded = serde_json::to_value(&masked).unwrap();
        assert_eq!(
            encoded["name"],
            "EDGEFN_SUPAUTH_SUPAOAUTH_BFF_SIGNING_SECRET"
        );
        assert_eq!(encoded["value"], "********");
        assert_eq!(encoded["updated_at"], "2026-01-01T00:00:00.000Z");
    }

    #[test]
    fn load_project_backup_entries_returns_sorted_json_inventory_and_blocks_invalid_refs() {
        let tmp = tempfile::tempdir().unwrap();
        let proj_dir = tmp.path().join("projapp");
        std::fs::create_dir_all(&proj_dir).unwrap();
        std::fs::write(
            proj_dir.join("20261226_01.json"),
            r#"{"id":"b1","status":"COMPLETED"}"#,
        )
        .unwrap();
        std::fs::write(
            proj_dir.join("20261226_02.json"),
            r#"{"id":"b2","status":"COMPLETED"}"#,
        )
        .unwrap();
        std::fs::write(proj_dir.join("ignored.txt"), "skip").unwrap();

        let entries = load_project_backup_entries_from_root(tmp.path(), "projapp");
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0]["id"], "b2");
        assert_eq!(entries[1]["id"], "b1");
        assert!(load_project_backup_entries_from_root(tmp.path(), "../escape").is_empty());
    }

    #[tokio::test]
    async fn rotate_project_api_keys_syncs_tenant_env_grace_hash_and_triggers_data_gateway_reload()
    {
        use axum::routing::post;
        use axum::Router;
        use std::sync::atomic::{AtomicUsize, Ordering};
        use supacloud_meta_db::{
            ControlPlaneAuthResolver, InMemoryProjectCatalogStore, InMemoryStudioSessionStore,
            MemoryAuditSink, StudioSessionManager,
        };

        let reload_hits = Arc::new(AtomicUsize::new(0));
        let hits_clone = Arc::clone(&reload_hits);
        let dgw_mock = Router::new().route(
            "/internal/snapshot/reload",
            post(move |headers: HeaderMap| {
                let hits = Arc::clone(&hits_clone);
                async move {
                    let auth = headers
                        .get("x-supacloud-internal-auth")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("");
                    assert_eq!(auth, "Bearer master-rotate-token");
                    hits.fetch_add(1, Ordering::SeqCst);
                    StatusCode::OK
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let dgw_addr = listener.local_addr().unwrap();
        let mock_handle = tokio::spawn(async move {
            let _ = axum::serve(listener, dgw_mock).await;
        });

        let tmp = tempfile::tempdir().unwrap();
        let project_ref = "rotatetest1234567890";
        std::fs::write(
            tmp.path().join(format!("{project_ref}.env")),
            "SUPABASE_PUBLISHABLE_KEY=sb_publishable_initial_001\nSUPABASE_SECRET_KEY=sb_secret_initial_001\n",
        )
        .unwrap();

        let auth = ControlPlaneAuthResolver::new(
            Some("master-rotate-token".to_owned()),
            StudioSessionManager::new(Arc::new(InMemoryStudioSessionStore::new()), "admin", "test"),
            Arc::new(InMemoryProjectCatalogStore::default()),
        );
        let mut state_inner = ControlBffState::new(
            auth,
            None,
            Arc::new(MemoryAuditSink::new()),
            "0123456789abcdef0123456789abcdef",
            "edge-runtime",
            format!("http://{dgw_addr}"),
            "",
        );
        state_inner.tenants_dir = tmp.path().to_path_buf();
        state_inner.master_token = Some("master-rotate-token".to_owned());
        let state = Arc::new(state_inner);

        let mut auth_headers = HeaderMap::new();
        auth_headers.insert(
            axum::http::header::AUTHORIZATION,
            "Bearer master-rotate-token".parse().unwrap(),
        );
        let create_resp = create_project(
            State(Arc::clone(&state)),
            Method::POST,
            "/v1/projects".parse().unwrap(),
            auth_headers.clone(),
            Json(CreateProjectRequest {
                name: "Rotate Demo".to_owned(),
                project_ref: Some(project_ref.to_owned()),
                region: Some("local".to_owned()),
                ..Default::default()
            }),
        )
        .await;
        assert_eq!(create_resp.status(), StatusCode::CREATED);
        let created_json: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(create_resp.into_body(), 64 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        let orig_pub = created_json["publishable_key"].as_str().unwrap().to_owned();
        let orig_pub_sha = supacloud_meta_db::crypto::sha256_hex(&orig_pub);

        // 1. Default rotation keeps previous publishable key hash in grace window & reloads data-gateway
        let rot_resp = rotate_project_api_keys(
            State(Arc::clone(&state)),
            Path(project_ref.to_owned()),
            Method::POST,
            format!("/v1/projects/{project_ref}/api-keys/rotate")
                .parse()
                .unwrap(),
            auth_headers.clone(),
            axum::body::Bytes::new(),
        )
        .await;
        assert_eq!(rot_resp.status(), StatusCode::OK);
        let rot_json: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(rot_resp.into_body(), 64 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        let rotated_pub = rot_json["publishable_key"].as_str().unwrap();
        let rotated_sec = rot_json["secret_key"].as_str().unwrap();
        assert_ne!(rotated_pub, orig_pub);
        assert!(rot_json["previous_publishable_key_expires_at_ms"]
            .as_u64()
            .is_some());
        assert_eq!(reload_hits.load(Ordering::SeqCst), 1);

        let env_map =
            supacloud_fs_authority::tenant_env::read_tenant_env(tmp.path(), project_ref).unwrap();
        assert_eq!(
            env_map.get("SUPABASE_PUBLISHABLE_KEY").map(String::as_str),
            Some(rotated_pub)
        );
        assert_eq!(
            env_map.get("SUPABASE_SECRET_KEY").map(String::as_str),
            Some(rotated_sec)
        );
        assert_eq!(
            env_map
                .get("SUPACLOUD_PREVIOUS_PUBLISHABLE_KEY_SHA256")
                .map(String::as_str),
            Some(orig_pub_sha.as_str())
        );

        // 2. Explicit `grace_period_seconds: 0` immediately clears the previous grace hash
        let rot_zero = rotate_project_api_keys(
            State(Arc::clone(&state)),
            Path(project_ref.to_owned()),
            Method::POST,
            format!("/v1/projects/{project_ref}/api-keys/rotate")
                .parse()
                .unwrap(),
            auth_headers,
            axum::body::Bytes::from_static(br#"{"grace_period_seconds":0}"#),
        )
        .await;
        assert_eq!(rot_zero.status(), StatusCode::OK);
        let env_map_zero =
            supacloud_fs_authority::tenant_env::read_tenant_env(tmp.path(), project_ref).unwrap();
        assert!(!env_map_zero.contains_key("SUPACLOUD_PREVIOUS_PUBLISHABLE_KEY_SHA256"));
        assert_eq!(reload_hits.load(Ordering::SeqCst), 2);

        mock_handle.abort();
    }
}
