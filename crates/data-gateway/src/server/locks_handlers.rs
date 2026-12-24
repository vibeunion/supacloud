use super::pgredis_admin::verify_pgredis_admin;
use super::*;

pub(super) fn authorize_project_locks(
    state: &DataGatewayState,
    headers: &HeaderMap,
    project_ref: &str,
    now_ms: u64,
) -> Result<(), Response> {
    if !is_valid_project_ref(project_ref) {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(json!({
                "code": "VALIDATION_ERROR",
                "message": "Invalid project reference",
                "error": "Invalid project reference",
            })),
        )
            .into_response());
    }

    if let Some(cap_token) = headers
        .get("x-supacloud-capability")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let secret = state.platform_capability_secret.as_deref().unwrap_or("");
        return match verify_platform_capability(
            cap_token,
            secret,
            Some(project_ref),
            "locks",
            now_ms,
        ) {
            Ok(_) => Ok(()),
            Err(err) => Err((
                StatusCode::UNAUTHORIZED,
                Json(json!({
                    "code": "UNAUTHORIZED",
                    "message": err,
                    "error": err,
                })),
            )
                .into_response()),
        };
    }

    if verify_pgredis_admin(state, headers) {
        return Ok(());
    }

    let raw_cred = extract_raw_credential(headers).unwrap_or("");
    if raw_cred.is_empty() {
        return Err((
            StatusCode::UNAUTHORIZED,
            Json(json!({
                "code": "UNAUTHORIZED",
                "message": "Authentication required",
                "error": "Authentication required",
            })),
        )
            .into_response());
    }
    let tenant = state
        .snapshots
        .resolve_active_tenant(project_ref)
        .map_err(map_gateway_err)?;
    let jwt_secret = crate::gateway::resolve_tenant_jwt_hs256_secret(
        state.auth_admin.tenants_dir(),
        project_ref,
        state.jwt_secret_fallback.as_deref(),
    );
    let role = authenticate_credential_with_verifier(
        &tenant,
        raw_cred,
        &state.jwt_verifier,
        jwt_secret.as_deref(),
        now_ms,
    )
    .map_err(map_gateway_err)?;
    if role != ApiPrincipalRole::ServiceRole {
        return Err((
            StatusCode::FORBIDDEN,
            Json(json!({
                "code": "FORBIDDEN",
                "message": "Service role or platform capability required for distributed locks",
                "error": "Service role or platform capability required for distributed locks",
            })),
        )
            .into_response());
    }
    Ok(())
}

pub(super) fn map_lock_err(err: LockError) -> Response {
    let (status, code) = match &err {
        LockError::Validation(_) => (StatusCode::BAD_REQUEST, "VALIDATION_ERROR"),
        LockError::ProjectNotFound(_) => (StatusCode::NOT_FOUND, "NOT_FOUND"),
        LockError::Unavailable(_) => (StatusCode::SERVICE_UNAVAILABLE, "SERVICE_UNAVAILABLE"),
    };
    let msg = err.to_string();
    (
        status,
        Json(json!({
            "code": code,
            "message": msg,
            "error": msg,
        })),
    )
        .into_response()
}

pub(super) async fn handle_lock_acquire(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
    Path(project_ref): Path<String>,
    Json(input): Json<AcquireLockInput>,
) -> Response {
    let now_ms = current_epoch_ms();
    if let Err(resp) = authorize_project_locks(&state, &headers, &project_ref, now_ms) {
        return resp;
    }
    match state.locks.acquire(&project_ref, input, now_ms).await {
        Ok(res) => (StatusCode::OK, Json(res)).into_response(),
        Err(err) => map_lock_err(err),
    }
}

pub(super) async fn handle_lock_renew(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
    Path(project_ref): Path<String>,
    Json(input): Json<RenewLockInput>,
) -> Response {
    let now_ms = current_epoch_ms();
    if let Err(resp) = authorize_project_locks(&state, &headers, &project_ref, now_ms) {
        return resp;
    }
    match state.locks.renew(&project_ref, input, now_ms).await {
        Ok(res) => (StatusCode::OK, Json(res)).into_response(),
        Err(err) => map_lock_err(err),
    }
}

pub(super) async fn handle_lock_release(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
    Path(project_ref): Path<String>,
    Json(input): Json<ReleaseLockInput>,
) -> Response {
    let now_ms = current_epoch_ms();
    if let Err(resp) = authorize_project_locks(&state, &headers, &project_ref, now_ms) {
        return resp;
    }
    match state.locks.release(&project_ref, input).await {
        Ok(res) => (StatusCode::OK, Json(res)).into_response(),
        Err(err) => map_lock_err(err),
    }
}

pub(super) async fn handle_idempotency_begin(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
    Path(project_ref): Path<String>,
    Json(input): Json<IdempotencyBeginInput>,
) -> Response {
    let now_ms = current_epoch_ms();
    if let Err(resp) = authorize_project_locks(&state, &headers, &project_ref, now_ms) {
        return resp;
    }
    match state
        .locks
        .begin_idempotency(&project_ref, input, now_ms)
        .await
    {
        Ok(res) => (StatusCode::OK, Json(res)).into_response(),
        Err(err) => map_lock_err(err),
    }
}

pub(super) async fn handle_idempotency_complete(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
    Path(project_ref): Path<String>,
    Json(input): Json<IdempotencyCompleteInput>,
) -> Response {
    let now_ms = current_epoch_ms();
    if let Err(resp) = authorize_project_locks(&state, &headers, &project_ref, now_ms) {
        return resp;
    }
    match state.locks.complete_idempotency(&project_ref, input).await {
        Ok(res) => (StatusCode::OK, Json(res)).into_response(),
        Err(err) => map_lock_err(err),
    }
}

pub(super) async fn handle_idempotency_fail(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
    Path(project_ref): Path<String>,
    Json(input): Json<IdempotencyFailInput>,
) -> Response {
    let now_ms = current_epoch_ms();
    if let Err(resp) = authorize_project_locks(&state, &headers, &project_ref, now_ms) {
        return resp;
    }
    match state.locks.fail_idempotency(&project_ref, input).await {
        Ok(res) => (StatusCode::OK, Json(res)).into_response(),
        Err(err) => map_lock_err(err),
    }
}
