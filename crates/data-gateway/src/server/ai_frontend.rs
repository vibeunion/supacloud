use super::pgredis_admin::verify_pgredis_admin;
use super::*;

pub(super) async fn handle_get_ai_config(
    State(state): State<Arc<DataGatewayState>>,
    Path(project_ref): Path<String>,
    headers: HeaderMap,
) -> Response {
    if !verify_pgredis_admin(&state, &headers) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Unauthorized" })),
        )
            .into_response();
    }
    (
        StatusCode::OK,
        Json(state.ai_gateway.redacted_view(&project_ref)),
    )
        .into_response()
}

pub(super) async fn handle_upsert_ai_config(
    State(state): State<Arc<DataGatewayState>>,
    Path(project_ref): Path<String>,
    headers: HeaderMap,
    Json(cfg): Json<ProjectAiGatewayConfig>,
) -> Response {
    if !verify_pgredis_admin(&state, &headers) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Unauthorized" })),
        )
            .into_response();
    }
    if !is_valid_project_ref(&project_ref) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid project_ref" })),
        )
            .into_response();
    }
    if let Err(err) = state.ai_gateway.upsert_config(&project_ref, cfg) {
        let (status, code) = match err {
            AiConfigError::VirtualKeyCollision { .. } => {
                (StatusCode::CONFLICT, "AI_GATEWAY_VK_COLLISION")
            }
            AiConfigError::SecretProtectionFailed(_) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                "AI_GATEWAY_SECRET_PROTECTION_FAILED",
            ),
            AiConfigError::PersistenceFailed(_) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                "AI_GATEWAY_PERSISTENCE_FAILED",
            ),
            AiConfigError::RevisionNotFound(_) => {
                (StatusCode::NOT_FOUND, "AI_GATEWAY_REVISION_NOT_FOUND")
            }
        };
        return (
            status,
            Json(json!({ "error": { "code": code, "message": err.to_string() } })),
        )
            .into_response();
    }
    (
        StatusCode::OK,
        Json(state.ai_gateway.redacted_view(&project_ref)),
    )
        .into_response()
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub(super) struct AiRollbackBody {
    target_revision: Option<u64>,
}

pub(super) async fn handle_rollback_ai_config(
    State(state): State<Arc<DataGatewayState>>,
    Path(project_ref): Path<String>,
    headers: HeaderMap,
    body: Option<Json<AiRollbackBody>>,
) -> Response {
    if !verify_pgredis_admin(&state, &headers) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Unauthorized" })),
        )
            .into_response();
    }
    if !is_valid_project_ref(&project_ref) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid project_ref" })),
        )
            .into_response();
    }
    let target = body.and_then(|Json(b)| b.target_revision);
    if let Err(err) = state.ai_gateway.rollback_config(&project_ref, target) {
        let status = match err {
            AiConfigError::RevisionNotFound(_) => StatusCode::NOT_FOUND,
            AiConfigError::VirtualKeyCollision { .. } => StatusCode::CONFLICT,
            _ => StatusCode::INTERNAL_SERVER_ERROR,
        };
        return (
            status,
            Json(json!({ "error": { "code": "AI_GATEWAY_ROLLBACK_FAILED", "message": err.to_string() } })),
        )
            .into_response();
    }
    (
        StatusCode::OK,
        Json(state.ai_gateway.redacted_view(&project_ref)),
    )
        .into_response()
}

pub(super) async fn authorize_ai_project_call(
    state: &DataGatewayState,
    project_ref: &str,
    headers: &HeaderMap,
) -> Result<(), Response> {
    if verify_pgredis_admin(state, headers) {
        return Ok(());
    }
    if let (Some(cap_hdr), Some(secret)) = (
        headers
            .get("x-supacloud-capability")
            .and_then(|v| v.to_str().ok()),
        state.platform_capability_secret.as_deref(),
    ) {
        if verify_platform_capability(cap_hdr, secret, Some(project_ref), "ai", current_epoch_ms())
            .is_ok()
        {
            return Ok(());
        }
    }
    let tenant = state
        .snapshots
        .resolve_active_tenant(project_ref)
        .map_err(map_gateway_err)?;
    if !state
        .rate_limiter
        .check_rps(project_ref, tenant.rate_limit_rps)
    {
        return Err(map_gateway_err(DataGatewayError::RateLimited {
            project_ref: project_ref.to_owned(),
            limit_rps: tenant.rate_limit_rps,
        }));
    }
    let raw_cred = extract_raw_credential(headers).unwrap_or("");
    let jwt_secret = crate::gateway::resolve_tenant_jwt_hs256_secret(
        state.auth_admin.tenants_dir(),
        project_ref,
        state.jwt_secret_fallback.as_deref(),
    );
    authenticate_credential_with_verifier(
        &tenant,
        raw_cred,
        &state.jwt_verifier,
        jwt_secret.as_deref(),
        current_epoch_ms(),
    )
    .map(|_| ())
    .map_err(map_gateway_err)
}

pub(super) async fn handle_ai_chat_completions(
    State(state): State<Arc<DataGatewayState>>,
    Path(project_ref): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(resp) = authorize_ai_project_call(&state, &project_ref, &headers).await {
        return resp;
    }
    dispatch_ai_gateway_request(&state, &project_ref, AiEndpointKind::ChatCompletions, body).await
}

#[derive(Debug, Deserialize)]
pub(super) struct AiUsageQuery {
    limit: Option<usize>,
}

pub(super) async fn handle_ai_usage_recent(
    State(state): State<Arc<DataGatewayState>>,
    Path(project_ref): Path<String>,
    Query(query): Query<AiUsageQuery>,
    headers: HeaderMap,
) -> Response {
    if !verify_pgredis_admin(&state, &headers) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Unauthorized" })),
        )
            .into_response();
    }
    if !is_valid_project_ref(&project_ref) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid project_ref" })),
        )
            .into_response();
    }
    let limit = query.limit.unwrap_or(50).clamp(1, 500);
    let events = state
        .ai_engine
        .usage_hub
        .recent_for_project(&project_ref, limit);
    (StatusCode::OK, Json(json!({ "events": events }))).into_response()
}

pub(super) async fn handle_ai_responses(
    State(state): State<Arc<DataGatewayState>>,
    Path(project_ref): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(resp) = authorize_ai_project_call(&state, &project_ref, &headers).await {
        return resp;
    }
    dispatch_ai_gateway_request(&state, &project_ref, AiEndpointKind::Responses, body).await
}

pub(super) async fn handle_ai_messages(
    State(state): State<Arc<DataGatewayState>>,
    Path(project_ref): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(resp) = authorize_ai_project_call(&state, &project_ref, &headers).await {
        return resp;
    }
    dispatch_ai_gateway_request(&state, &project_ref, AiEndpointKind::Messages, body).await
}

pub(super) async fn handle_ai_embeddings(
    State(state): State<Arc<DataGatewayState>>,
    Path(project_ref): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(resp) = authorize_ai_project_call(&state, &project_ref, &headers).await {
        return resp;
    }
    dispatch_ai_gateway_request(&state, &project_ref, AiEndpointKind::Embeddings, body).await
}

pub(super) async fn handle_ai_models(
    State(state): State<Arc<DataGatewayState>>,
    Path(project_ref): Path<String>,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_ai_project_call(&state, &project_ref, &headers).await {
        return resp;
    }
    dispatch_ai_gateway_request(&state, &project_ref, AiEndpointKind::Models, Bytes::new()).await
}

pub(super) fn extract_ai_virtual_key(headers: &HeaderMap) -> Option<&str> {
    if let Some(auth) = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
    {
        if let Some((scheme, token)) = auth.split_once(' ') {
            if scheme.eq_ignore_ascii_case("Bearer") && !token.trim().is_empty() {
                return Some(token.trim());
            }
        }
    }
    headers
        .get("x-api-key")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

pub(super) async fn handle_vk_ai_dispatch(
    state: Arc<DataGatewayState>,
    headers: HeaderMap,
    endpoint: AiEndpointKind,
    body: Bytes,
) -> Response {
    let Some(raw_key) = extract_ai_virtual_key(&headers) else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({
                "error": {
                    "code": "AI_GATEWAY_MISSING_VIRTUAL_KEY",
                    "message": "Authorization Bearer token or x-api-key header is required"
                }
            })),
        )
            .into_response();
    };
    let Some(resolved) = state
        .ai_gateway
        .resolve_virtual_key(raw_key, current_epoch_ms())
    else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({
                "error": {
                    "code": "AI_GATEWAY_INVALID_VIRTUAL_KEY",
                    "message": "Invalid, disabled, or expired AI Gateway virtual key"
                }
            })),
        )
            .into_response();
    };
    dispatch_ai_gateway_request_with_vk(
        &state,
        &resolved.project_ref,
        Some(resolved.key),
        endpoint,
        body,
    )
    .await
}

pub(super) async fn handle_vk_ai_chat_completions(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    handle_vk_ai_dispatch(state, headers, AiEndpointKind::ChatCompletions, body).await
}

pub(super) async fn handle_vk_ai_responses(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    handle_vk_ai_dispatch(state, headers, AiEndpointKind::Responses, body).await
}

pub(super) async fn handle_vk_ai_messages(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    handle_vk_ai_dispatch(state, headers, AiEndpointKind::Messages, body).await
}

pub(super) async fn handle_vk_ai_embeddings(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    handle_vk_ai_dispatch(state, headers, AiEndpointKind::Embeddings, body).await
}

pub(super) async fn handle_vk_ai_models(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
) -> Response {
    handle_vk_ai_dispatch(state, headers, AiEndpointKind::Models, Bytes::new()).await
}

pub(super) async fn handle_frontend_root(
    State(state): State<Arc<DataGatewayState>>,
    method: Method,
    headers: HeaderMap,
    Path((project_ref, deployment_id)): Path<(String, String)>,
) -> Response {
    if let Ok(tenant) = state.snapshots.resolve_active_tenant(&project_ref) {
        if !state
            .rate_limiter
            .check_rps(&project_ref, tenant.rate_limit_rps)
        {
            return map_gateway_err(DataGatewayError::RateLimited {
                project_ref,
                limit_rps: tenant.rate_limit_rps,
            });
        }
    }
    state
        .frontend_plane
        .serve_asset(&method, &headers, &project_ref, &deployment_id, "")
}

pub(super) async fn handle_frontend_asset(
    State(state): State<Arc<DataGatewayState>>,
    method: Method,
    headers: HeaderMap,
    Path((project_ref, deployment_id, asset_path)): Path<(String, String, String)>,
) -> Response {
    if let Ok(tenant) = state.snapshots.resolve_active_tenant(&project_ref) {
        if !state
            .rate_limiter
            .check_rps(&project_ref, tenant.rate_limit_rps)
        {
            return map_gateway_err(DataGatewayError::RateLimited {
                project_ref,
                limit_rps: tenant.rate_limit_rps,
            });
        }
    }
    state
        .frontend_plane
        .serve_asset(&method, &headers, &project_ref, &deployment_id, &asset_path)
}
