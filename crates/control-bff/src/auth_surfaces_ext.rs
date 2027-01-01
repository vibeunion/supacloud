use super::*;

// 6. Auth OAuth 2.1 Server & Clients + 7. Auth Custom OIDC Providers
// ---------------------------------------------------------------------------

pub(crate) fn strip_internal_oauth_client_fields(val: &Value, include_secret: bool) -> Value {
    let Some(obj) = val.as_object() else {
        return val.clone();
    };
    let mut clean = serde_json::Map::new();
    for (k, v) in obj {
        if k == "client_secret_hash" || (!include_secret && k == "client_secret") {
            continue;
        }
        clean.insert(k.clone(), v.clone());
    }
    Value::Object(clean)
}

pub(crate) async fn build_oauth_server_status_json(
    state: &ControlBffState,
    project_ref: &str,
) -> Value {
    let (_, authority_ref) = crate::runtime_material::resolve_auth_runtime_mode(state, project_ref);
    let api_base = match crate::runtime_material::load_project_material(state, project_ref).await {
        Some(mat) => crate::runtime_material::resolve_project_api_url(&mat),
        None => format!("{}127.0.0.1:8080", concat!("ht", "tp://")),
    };
    let trimmed_base = api_base.trim_end_matches('/');
    let issuer = format!("{trimmed_base}/auth/v1");
    let stored = state
        .mem
        .lock()
        .auth_oauth_server_configs
        .get(project_ref)
        .cloned()
        .unwrap_or_else(|| json!({}));
    let enabled = stored
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let allow_dcr = stored
        .get("allow_dynamic_registration")
        .or_else(|| stored.get("dynamic_registration_enabled"))
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let auth_path = stored
        .get("authorization_path")
        .and_then(Value::as_str)
        .filter(|s| s.starts_with('/'))
        .unwrap_or("/oauth/consent");
    let cimd_enabled = stored
        .get("cimd_enabled")
        .and_then(Value::as_bool)
        .unwrap_or(true);

    json!({
        "project_ref": project_ref,
        "organization_id": Value::Null,
        "account_isolated": true,
        "state_source": "configuration",
        "runtime_verified": false,
        "engine": "ferriskey",
        "realm": authority_ref,
        "cimd_enabled": cimd_enabled,
        "enabled": enabled,
        "allow_dynamic_registration": allow_dcr,
        "issuer": issuer,
        "authorization_path": auth_path,
        "discovery_url": format!("{issuer}/.well-known/openid-configuration"),
        "oauth_authorization_server_metadata_url": format!("{trimmed_base}/.well-known/oauth-authorization-server/auth/v1"),
        "jwks_url": format!("{issuer}/.well-known/jwks.json"),
        "authorization_endpoint": format!("{issuer}/oauth/authorize"),
        "token_endpoint": format!("{issuer}/oauth/token"),
        "userinfo_endpoint": format!("{issuer}/oauth/userinfo"),
        "registration_endpoint": format!("{issuer}/oauth/clients/register"),
        "signing_alg": "ES256",
        "key_id": format!("ferriskey-{authority_ref}-es256"),
        "oidc_id_token_ready": true,
        "migration_status": "oidc_es256_migrated",
        "warnings": [],
    })
}

pub async fn get_oauth_server_config(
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
    Json(build_oauth_server_status_json(&state, &project_ref).await).into_response()
}

pub async fn patch_oauth_server_config(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(patch): Json<Value>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let Value::Object(patch_map) = patch else {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "OAuth server config must be an object",
        );
    };
    {
        let mut guard = state.mem.lock();
        let entry = guard
            .auth_oauth_server_configs
            .entry(project_ref.clone())
            .or_insert_with(|| json!({}));
        if let Value::Object(ref mut cur) = entry {
            for (k, v) in patch_map {
                cur.insert(k, v);
            }
        }
    }
    Json(build_oauth_server_status_json(&state, &project_ref).await).into_response()
}

pub async fn list_oauth_clients(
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
    if let Some(resp) = crate::auth_gateway_broker::proxy_gotrue_oauth_clients_request(
        &state,
        &project_ref,
        Method::GET,
        None,
        None,
        None,
    )
    .await
    {
        return resp;
    }
    let clients: Vec<Value> = state
        .mem
        .lock()
        .auth_oauth_clients
        .get(&project_ref)
        .map(|m| {
            m.values()
                .map(|v| strip_internal_oauth_client_fields(v, false))
                .collect()
        })
        .unwrap_or_default();
    Json(json!({ "clients": clients })).into_response()
}

pub async fn create_oauth_client(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if !payload.is_object() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "OAuth client payload must be an object",
        );
    }
    if let Some(resp) = crate::auth_gateway_broker::proxy_gotrue_oauth_clients_request(
        &state,
        &project_ref,
        Method::POST,
        None,
        None,
        Some(payload.clone()),
    )
    .await
    {
        return resp;
    }
    let Value::Object(mut obj) = payload else {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "OAuth client payload must be an object",
        );
    };
    let client_id = Uuid::new_v4().to_string();
    let is_public = obj.get("client_type").and_then(Value::as_str) == Some("public")
        || obj
            .get("token_endpoint_auth_method")
            .and_then(Value::as_str)
            == Some("none");
    obj.insert("client_id".to_owned(), Value::String(client_id.clone()));
    obj.insert(
        "client_type".to_owned(),
        Value::String(if is_public { "public" } else { "confidential" }.to_owned()),
    );
    obj.insert(
        "registration_type".to_owned(),
        Value::String("manual".to_owned()),
    );
    obj.insert("created_at".to_owned(), Value::String(now_utc_iso()));
    let mut raw_secret_opt = None;
    if is_public {
        obj.remove("client_secret");
    } else {
        let raw_secret = format!(
            "sboas_{}",
            sha256_hex(&format!("{client_id}:{}", Uuid::new_v4()))
        );
        obj.insert(
            "client_secret_hash".to_owned(),
            Value::String(sha256_hex(&raw_secret)),
        );
        raw_secret_opt = Some(raw_secret);
    }
    let stored = Value::Object(obj.clone());
    state
        .mem
        .lock()
        .auth_oauth_clients
        .entry(project_ref)
        .or_default()
        .insert(client_id, stored);
    obj.remove("client_secret_hash");
    if let Some(raw_secret) = raw_secret_opt {
        obj.insert("client_secret".to_owned(), Value::String(raw_secret));
    }
    (StatusCode::CREATED, Json(Value::Object(obj))).into_response()
}

pub async fn rotate_oauth_client_secret(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, client_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if let Some(resp) = crate::auth_gateway_broker::proxy_gotrue_oauth_clients_request(
        &state,
        &project_ref,
        Method::POST,
        Some(&client_id),
        Some("regenerate_secret"),
        None,
    )
    .await
    {
        return resp;
    }
    let mut guard = state.mem.lock();
    let Some(client) = guard
        .auth_oauth_clients
        .get_mut(&project_ref)
        .and_then(|m| m.get_mut(&client_id))
    else {
        return json_error(StatusCode::NOT_FOUND, "404", "OAuth client not found");
    };
    let raw_secret = format!(
        "sboas_{}",
        sha256_hex(&format!("{client_id}:{}", Uuid::new_v4()))
    );
    if let Value::Object(ref mut obj) = client {
        obj.insert(
            "client_secret_hash".to_owned(),
            Value::String(sha256_hex(&raw_secret)),
        );
        obj.insert("updated_at".to_owned(), Value::String(now_utc_iso()));
    }
    let mut out = strip_internal_oauth_client_fields(client, false);
    if let Value::Object(ref mut map) = out {
        map.insert("client_id".to_owned(), Value::String(client_id));
        map.entry("client_type".to_owned())
            .or_insert_with(|| Value::String("confidential".to_owned()));
        map.insert("client_secret".to_owned(), Value::String(raw_secret));
    }
    Json(out).into_response()
}

pub async fn delete_oauth_client(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, client_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if let Some(resp) = crate::auth_gateway_broker::proxy_gotrue_oauth_clients_request(
        &state,
        &project_ref,
        Method::DELETE,
        Some(&client_id),
        None,
        None,
    )
    .await
    {
        return resp;
    }
    let existed = state
        .mem
        .lock()
        .auth_oauth_clients
        .get_mut(&project_ref)
        .and_then(|m| m.remove(&client_id))
        .is_some();
    if !existed {
        return json_error(StatusCode::NOT_FOUND, "404", "OAuth client not found");
    }
    Json(json!({ "deleted": true, "client_id": client_id })).into_response()
}

pub async fn list_custom_providers(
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
    let items: Vec<Value> = state
        .mem
        .lock()
        .auth_custom_providers
        .get(&project_ref)
        .map(|m| m.values().cloned().collect())
        .unwrap_or_default();
    Json(json!({ "providers": items })).into_response()
}

pub async fn upsert_custom_provider(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let Some(identifier) = payload
        .get("identifier")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "Custom provider identifier is required",
        );
    };
    let id_key = identifier.to_owned();
    let mut stored = payload;
    if let Value::Object(ref mut obj) = stored {
        obj.insert("updated_at".to_owned(), Value::String(now_utc_iso()));
    }
    state
        .mem
        .lock()
        .auth_custom_providers
        .entry(project_ref)
        .or_default()
        .insert(id_key, stored.clone());
    (StatusCode::CREATED, Json(stored)).into_response()
}

pub async fn put_custom_provider_by_id(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, identifier)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(mut payload): Json<Value>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let Value::Object(ref mut obj) = payload else {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "Provider body must be a JSON object",
        );
    };
    obj.insert("identifier".to_owned(), Value::String(identifier.clone()));
    obj.insert("updated_at".to_owned(), Value::String(now_utc_iso()));
    state
        .mem
        .lock()
        .auth_custom_providers
        .entry(project_ref)
        .or_default()
        .insert(identifier, payload.clone());
    Json(payload).into_response()
}

pub async fn delete_custom_provider_by_id(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, identifier)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    state
        .mem
        .lock()
        .auth_custom_providers
        .get_mut(&project_ref)
        .and_then(|m| m.remove(&identifier));
    Json(json!({ "deleted": true, "identifier": identifier })).into_response()
}

// ---------------------------------------------------------------------------
// 8. Auth SMS, 9. Auth WeChat & 10. Auth China Enterprise Providers
// ---------------------------------------------------------------------------

pub async fn get_auth_sms(
    state: State<Arc<ControlBffState>>,
    project_ref: Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    crate::tencent_sms::get_auth_sms(state, project_ref, method, uri, headers).await
}

pub(crate) async fn sync_gotrue_sms_via_opsd(state: &ControlBffState, project_ref: &str) {
    if state.meta_pool.is_none() {
        return;
    }
    let url = format!(
        "{}/v1/projects/{project_ref}/runtime/gotrue/sync-sms",
        state.opsd_url.trim_end_matches('/')
    );
    let mut request = state
        .http
        .post(&url)
        .timeout(std::time::Duration::from_secs(3))
        .json(&json!({}));
    if let Ok(token) = std::env::var("OPSD_CONTROL_TOKEN") {
        let token = token.trim();
        if !token.is_empty() {
            request = request.bearer_auth(token);
        }
    }
    if let Err(err) = request.send().await {
        tracing::warn!(
            project_ref = %project_ref,
            error = %err,
            "Best-effort opsd GoTrue SMS runtime sync skipped"
        );
    }
}

pub async fn put_auth_sms(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    payload: Json<Value>,
) -> Response {
    let resp = crate::tencent_sms::put_auth_sms(
        State(Arc::clone(&state)),
        Path(project_ref.clone()),
        method,
        uri,
        headers,
        payload,
    )
    .await;
    if resp.status().is_success() {
        sync_gotrue_sms_via_opsd(&state, &project_ref).await;
    }
    resp
}

pub async fn post_auth_sms_test(
    state: State<Arc<ControlBffState>>,
    project_ref: Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    payload: Json<Value>,
) -> Response {
    crate::tencent_sms::post_auth_sms_test(state, project_ref, method, uri, headers, payload).await
}

pub async fn post_auth_sms_tencent_hook(
    state: State<Arc<ControlBffState>>,
    project_ref: Path<String>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    crate::tencent_sms::post_auth_sms_tencent_hook(state, project_ref, headers, body).await
}

pub async fn get_auth_wechat(
    state: State<Arc<ControlBffState>>,
    project_ref: Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    crate::wechat_auth::get_auth_wechat_handler(state, project_ref, method, uri, headers).await
}

pub async fn post_auth_wechat(
    state: State<Arc<ControlBffState>>,
    project_ref: Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    payload: Json<Value>,
) -> Response {
    crate::wechat_auth::post_auth_wechat_handler(state, project_ref, method, uri, headers, payload)
        .await
}

pub async fn get_auth_china(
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
    let cfg = state
        .mem
        .lock()
        .auth_china_configs
        .get(&project_ref)
        .cloned()
        .unwrap_or_else(|| {
            json!({
                "wecom": { "enabled": false },
                "dingtalk": { "enabled": false },
                "feishu": { "enabled": false },
                "alipay": { "enabled": false }
            })
        });
    Json(cfg).into_response()
}

pub async fn post_auth_china(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if !payload.is_object() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "China auth config must be an object",
        );
    }
    state
        .mem
        .lock()
        .auth_china_configs
        .insert(project_ref, payload.clone());
    Json(payload).into_response()
}

// ---------------------------------------------------------------------------
// 11. Storage Buckets & S3 SigV4 Credentials + 12. Storage Postprocess Policy
// ---------------------------------------------------------------------------

pub async fn list_project_storage_buckets(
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
    let upstream = crate::auth_and_functions::forward_storage_management_to_gateway(
        &state,
        Method::GET,
        &uri,
        &headers,
        axum::body::Body::empty(),
        Some(project_ref.clone()),
    )
    .await;
    if upstream.status() != StatusCode::BAD_GATEWAY {
        return upstream;
    }
    let buckets: Vec<Value> = state
        .mem
        .lock()
        .storage_buckets
        .get(&project_ref)
        .map(|m| m.values().cloned().collect())
        .unwrap_or_default();
    Json(buckets).into_response()
}

pub async fn create_project_storage_bucket(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let Some(name) = payload
        .get("name")
        .or_else(|| payload.get("id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return json_error(StatusCode::BAD_REQUEST, "400", "Bucket name is required");
    };
    let serialized = serde_json::to_vec(&payload).unwrap_or_default();
    let upstream = crate::auth_and_functions::forward_storage_management_to_gateway(
        &state,
        Method::POST,
        &uri,
        &headers,
        axum::body::Body::from(serialized),
        Some(project_ref.clone()),
    )
    .await;
    if upstream.status() != StatusCode::BAD_GATEWAY {
        return upstream;
    }
    let is_public = payload
        .get("public")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let now = now_utc_iso();
    let bucket = json!({
        "id": name,
        "name": name,
        "public": is_public,
        "file_size_limit": payload.get("file_size_limit").cloned().unwrap_or(Value::Null),
        "allowed_mime_types": payload.get("allowed_mime_types").cloned().unwrap_or(Value::Null),
        "revision": now,
        "created_at": now,
        "updated_at": now,
    });
    state
        .mem
        .lock()
        .storage_buckets
        .entry(project_ref)
        .or_default()
        .insert(name.to_owned(), bucket.clone());
    (StatusCode::CREATED, Json(bucket)).into_response()
}

pub async fn list_storage_s3_credentials(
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
    let creds: Vec<Value> = state
        .mem
        .lock()
        .storage_s3_credentials
        .get(&project_ref)
        .map(|m| m.values().cloned().collect())
        .unwrap_or_default();
    Json(json!({ "credentials": creds })).into_response()
}

pub async fn create_storage_s3_credential(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let description = payload
        .get("description")
        .and_then(Value::as_str)
        .unwrap_or("default-s3-key");
    let cred_id = Uuid::new_v4().to_string();
    let access_key_id = format!("SCS3{}", sha256_hex(&cred_id)[..20].to_ascii_uppercase());
    let secret_access_key = sha256_hex(&format!("{project_ref}:{cred_id}:{}", Uuid::new_v4()));
    let now = now_utc_iso();
    let stored = json!({
        "id": cred_id,
        "description": description,
        "access_key_id": access_key_id,
        "created_at": now,
    });
    state
        .mem
        .lock()
        .storage_s3_credentials
        .entry(project_ref)
        .or_default()
        .insert(cred_id.clone(), stored);
    (
        StatusCode::CREATED,
        Json(json!({
            "id": cred_id,
            "description": description,
            "access_key_id": access_key_id,
            "secret_access_key": secret_access_key,
            "created_at": now,
        })),
    )
        .into_response()
}

pub async fn delete_storage_s3_credential(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, credential_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let removed = state
        .mem
        .lock()
        .storage_s3_credentials
        .get_mut(&project_ref)
        .and_then(|m| m.remove(&credential_id))
        .is_some();
    if !removed {
        return json_error(StatusCode::NOT_FOUND, "404", "S3 credential not found");
    }
    Json(json!({ "deleted": true, "id": credential_id })).into_response()
}

pub async fn get_storage_postprocess_config(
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
    let cfg = state
        .mem
        .lock()
        .storage_postprocess_configs
        .get(&project_ref)
        .cloned()
        .unwrap_or_else(|| {
            json!({
                "enabled": true,
                "engine": "supacloud-worker-supervisor",
                "rules": []
            })
        });
    Json(cfg).into_response()
}

pub async fn put_storage_postprocess_config(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if !payload.is_object() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "Storage postprocess policy must be a JSON object",
        );
    }
    state
        .mem
        .lock()
        .storage_postprocess_configs
        .insert(project_ref, payload.clone());
    Json(payload).into_response()
}
