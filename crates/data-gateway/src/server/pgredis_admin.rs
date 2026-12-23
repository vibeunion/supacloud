use super::*;

pub(super) fn map_pgredis_err(err: PgredisError) -> Response {
    let status = StatusCode::from_u16(err.status_code()).unwrap_or(StatusCode::SERVICE_UNAVAILABLE);
    (status, Json(json!({ "error": err.to_string() }))).into_response()
}

pub(super) fn raw_json_bytes_response(bytes: Bytes) -> Response {
    Response::builder()
        .status(StatusCode::OK)
        .header(axum::http::header::CONTENT_TYPE, "application/json")
        .body(Body::from(bytes))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

pub(super) fn verify_pgredis_admin(state: &DataGatewayState, headers: &HeaderMap) -> bool {
    let internal_hdr = headers
        .get("x-supacloud-internal-auth")
        .and_then(|v| v.to_str().ok());
    let auth_hdr = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok());
    if !state.pgredis.config.admin_token.is_empty()
        && verify_internal_auth_header(internal_hdr, auth_hdr, &state.pgredis.config.admin_token)
    {
        return true;
    }
    if let Some(ref fallback) = state.internal_token {
        if verify_internal_auth_header(internal_hdr, auth_hdr, fallback) {
            return true;
        }
    }
    false
}

pub(super) fn extract_pgredis_capability_project(
    state: &DataGatewayState,
    headers: &HeaderMap,
    required_scope: PgredisCapabilityScope,
) -> Result<String, Response> {
    let bearer = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .unwrap_or("");
    let claims = verify_pgredis_capability(
        bearer,
        &state.pgredis.config.signing_secret,
        current_epoch_ms(),
        state.pgredis.config.capability_max_ttl_ms,
    )
    .map_err(|_| {
        (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Unauthorized" })),
        )
            .into_response()
    })?;
    if !claims.scope.allows(required_scope) {
        return Err((
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Unauthorized" })),
        )
            .into_response());
    }
    Ok(claims.project_ref)
}

pub(super) async fn handle_pgredis_cache(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let project_ref =
        match extract_pgredis_capability_project(&state, &headers, PgredisCapabilityScope::Cache) {
            Ok(p) => p,
            Err(resp) => return resp,
        };
    let parsed: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "Invalid cache request" })),
            )
                .into_response()
        }
    };
    match execute_cache_payload(&state.pgredis, &project_ref, &parsed, false).await {
        Ok(raw) => raw_json_bytes_response(raw),
        Err(err) => map_pgredis_err(err),
    }
}

pub(super) async fn handle_pgredis_ratelimit(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let project_ref = match extract_pgredis_capability_project(
        &state,
        &headers,
        PgredisCapabilityScope::Ratelimit,
    ) {
        Ok(p) => p,
        Err(resp) => return resp,
    };
    let parsed: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "Invalid cache request" })),
            )
                .into_response()
        }
    };
    match execute_ratelimit_payload(&state.pgredis, &project_ref, &parsed).await {
        Ok(val) => (StatusCode::OK, Json(val)).into_response(),
        Err(err) => map_pgredis_err(err),
    }
}

pub(super) async fn handle_pgredis_admin_status(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
) -> Response {
    if !verify_pgredis_admin(&state, &headers) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Unauthorized" })),
        )
            .into_response();
    }
    let snap = state.pgredis.snapshot().await;
    let mut payload = serde_json::to_value(&snap).unwrap_or_else(|_| json!({}));
    if let Some(obj) = payload.as_object_mut() {
        obj.insert("ok".to_owned(), Value::Bool(true));
        obj.insert(
            "service".to_owned(),
            Value::String("pgredis-runtime".to_owned()),
        );
        obj.insert(
            "engine".to_owned(),
            Value::String("supacloud-data-gateway/rust".to_owned()),
        );
        obj.insert(
            "namespace".to_owned(),
            Value::String(PGREDIS_NAMESPACE.to_owned()),
        );
        obj.insert("queue".to_owned(), Value::Bool(false));
        obj.insert("rateLimit".to_owned(), Value::Bool(false));
        obj.insert("appRateLimitPrimitives".to_owned(), Value::Bool(true));
        obj.insert("extensions".to_owned(), pgredis_extension_policy());
    }
    (StatusCode::OK, Json(payload)).into_response()
}

pub(super) async fn handle_pgredis_admin_metrics(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
) -> Response {
    if !verify_pgredis_admin(&state, &headers) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Unauthorized" })),
        )
            .into_response();
    }
    let snap = state.pgredis.snapshot().await;
    let (in_flight, limit) = state
        .pgredis
        .budget
        .as_ref()
        .map_or((0, 0), |b| (b.in_flight(), b.limit));
    let mut body = state.pgredis.metrics.render_prometheus(
        &snap,
        state.pgredis.config.cross_instance_invalidation,
        in_flight,
        limit,
    );
    body.push('\n');
    body.push_str(&supacloud_runtime_core::observability::render_global_prometheus_metrics());
    Response::builder()
        .status(StatusCode::OK)
        .header(
            axum::http::header::CONTENT_TYPE,
            "text/plain; version=0.0.4",
        )
        .body(Body::from(body))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

pub(super) async fn handle_pgredis_admin_project_status(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
    Path(project_ref): Path<String>,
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
            Json(json!({ "error": "Invalid cache request" })),
        )
            .into_response();
    }
    match state.pgredis.project_status(&project_ref).await {
        Ok(st) => (StatusCode::OK, Json(st)).into_response(),
        Err(err) => map_pgredis_err(err),
    }
}

pub(super) async fn handle_pgredis_admin_project_refresh(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
    Path(project_ref): Path<String>,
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
            Json(json!({ "error": "Invalid cache request" })),
        )
            .into_response();
    }
    if let Err(err) = state.pgredis.acquire(&project_ref).await {
        return map_pgredis_err(err);
    }
    match state.pgredis.project_status(&project_ref).await {
        Ok(st) => (StatusCode::OK, Json(st)).into_response(),
        Err(err) => map_pgredis_err(err),
    }
}

pub(super) async fn handle_pgredis_admin_cache(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !verify_pgredis_admin(&state, &headers) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Unauthorized" })),
        )
            .into_response();
    }
    let parsed: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "Invalid cache request" })),
            )
                .into_response()
        }
    };
    let Some(project_ref) = parsed
        .as_object()
        .and_then(|o| o.get("projectRef"))
        .and_then(Value::as_str)
        .filter(|r| is_valid_project_ref(r))
    else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Invalid cache request" })),
        )
            .into_response();
    };
    match execute_cache_payload(&state.pgredis, project_ref, &parsed, true).await {
        Ok(raw) => raw_json_bytes_response(raw),
        Err(err) => map_pgredis_err(err),
    }
}

pub(super) async fn handle_pgredis_admin_ratelimit(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !verify_pgredis_admin(&state, &headers) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Unauthorized" })),
        )
            .into_response();
    }
    let parsed: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "Invalid cache request" })),
            )
                .into_response()
        }
    };
    let Some(project_ref) = parsed
        .as_object()
        .and_then(|o| o.get("projectRef"))
        .and_then(Value::as_str)
        .filter(|r| is_valid_project_ref(r))
    else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Invalid cache request" })),
        )
            .into_response();
    };
    match execute_ratelimit_payload(&state.pgredis, project_ref, &parsed).await {
        Ok(val) => (StatusCode::OK, Json(val)).into_response(),
        Err(err) => map_pgredis_err(err),
    }
}
