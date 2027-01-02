use super::*;
use supacloud_contracts::runtime_contracts::FunctionCredentialOutcome;

pub(super) async fn dispatch_function_root(
    State(state): State<Arc<DataGatewayState>>,
    method: Method,
    headers: HeaderMap,
    extensions: axum::http::Extensions,
    Path(slug): Path<String>,
    uri: axum::http::Uri,
    body: Body,
) -> Response {
    let peer_addr = extensions
        .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
        .map(|ci| ci.0);
    handle_function_dispatch(
        state,
        method,
        headers,
        peer_addr,
        slug,
        "/".to_owned(),
        uri,
        body,
    )
    .await
}

pub(super) async fn dispatch_function_subpath(
    State(state): State<Arc<DataGatewayState>>,
    method: Method,
    headers: HeaderMap,
    extensions: axum::http::Extensions,
    Path((slug, rest)): Path<(String, String)>,
    uri: axum::http::Uri,
    body: Body,
) -> Response {
    let peer_addr = extensions
        .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
        .map(|ci| ci.0);
    handle_function_dispatch(
        state,
        method,
        headers,
        peer_addr,
        slug,
        format!("/{rest}"),
        uri,
        body,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn handle_function_dispatch(
    state: Arc<DataGatewayState>,
    method: Method,
    headers: HeaderMap,
    peer_addr: Option<std::net::SocketAddr>,
    slug: String,
    subpath: String,
    uri: axum::http::Uri,
    body: Body,
) -> Response {
    let started = Instant::now();
    if !supacloud_runtime_core::edge_guard::is_dispatch_slug(&slug) {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let now = current_epoch_ms();
    let request_id = Uuid::new_v4().to_string();

    let project_ref =
        match resolve_project_ref_with_snapshots_for_peer(&state.snapshots, &headers, peer_addr) {
            Ok(r) => r,
            Err(err) => return map_gateway_err(err),
        };
    let tenant = match state.snapshots.resolve_active_tenant(&project_ref) {
        Ok(t) => t,
        Err(err) => return map_gateway_err(err),
    };
    if method == Method::OPTIONS {
        return build_cors_preflight_response(&headers);
    }
    if !state
        .rate_limiter
        .check_rps(&project_ref, tenant.rate_limit_rps)
    {
        return map_gateway_err(DataGatewayError::RateLimited {
            project_ref,
            limit_rps: tenant.rate_limit_rps,
        });
    }
    if let Some(ref control_pool) = state.control_db {
        if let Some(budget) =
            crate::gateway::load_project_capacity_budget(control_pool, &project_ref).await
        {
            if budget.get("pressure").and_then(Value::as_str) == Some("exhausted") {
                return (
                    StatusCode::TOO_MANY_REQUESTS,
                    Json(json!({
                        "error": "CAPACITY_EXHAUSTED",
                        "message": "Project capacity budget is exhausted",
                    })),
                )
                    .into_response();
            }
            if let Some(max_inv) = budget
                .get("max_function_invocations")
                .and_then(Value::as_i64)
            {
                let used = crate::gateway::query_usage_dimension_total(
                    control_pool,
                    &project_ref,
                    "function",
                )
                .await;
                if used >= max_inv {
                    return (
                        StatusCode::TOO_MANY_REQUESTS,
                        Json(json!({
                            "error": "CAPACITY_EXHAUSTED",
                            "message": "Project function invocation quota exceeded",
                        })),
                    )
                        .into_response();
                }
            }
            if let Some(max_cpu) = budget.get("max_cpu_milliseconds").and_then(Value::as_i64) {
                let used =
                    crate::gateway::query_usage_dimension_total(control_pool, &project_ref, "cpu")
                        .await;
                if used >= max_cpu {
                    return (
                        StatusCode::TOO_MANY_REQUESTS,
                        Json(json!({
                            "error": "CAPACITY_EXHAUSTED",
                            "message": "Project CPU milliseconds quota exceeded",
                        })),
                    )
                        .into_response();
                }
            }
        }
    }
    let decider = state.function_auth.decider(&project_ref, &slug);
    let raw_cred = extract_raw_credential(&headers).unwrap_or("");
    let tenants_dir = state.auth_admin.tenants_dir();
    let auth_result = if raw_cred.is_empty() {
        Err(DataGatewayError::Unauthorized(
            "missing credential".to_owned(),
        ))
    } else {
        let jwt_secret = crate::gateway::resolve_tenant_jwt_hs256_secret(
            tenants_dir,
            &project_ref,
            state.jwt_secret_fallback.as_deref(),
        );
        authenticate_credential_with_verifier(
            &tenant,
            raw_cred,
            &state.jwt_verifier,
            jwt_secret.as_deref(),
            now,
        )
    };
    let outcome = match &auth_result {
        Ok(role) => FunctionCredentialOutcome::Verified { role: *role },
        Err(_) if raw_cred.is_empty() => FunctionCredentialOutcome::Missing,
        Err(_) => FunctionCredentialOutcome::Invalid,
    };
    let token_cryptographically_verified =
        matches!(outcome, FunctionCredentialOutcome::Verified { .. });
    let decision = decider.decide(&outcome);
    let role = if decision.allowed {
        decision.principal_role
    } else {
        let has_edge_extra_verifier = state
            .function_auth
            .has_extra_jwt_verifier(&project_ref, tenants_dir);
        let looks_like_jwt = !raw_cred.starts_with("sb_") && raw_cred.split('.').count() == 3;
        if matches!(outcome, FunctionCredentialOutcome::Invalid)
            && has_edge_extra_verifier
            && looks_like_jwt
        {
            ApiPrincipalRole::Anon
        } else if let Err(err) = auth_result {
            return map_gateway_err(err);
        } else {
            return map_gateway_err(DataGatewayError::Unauthorized(
                decision
                    .rejection
                    .map(|rejection| rejection.message)
                    .unwrap_or_else(|| "invalid function credential".to_owned()),
            ));
        }
    };

    let query_suffix = uri
        .query()
        .filter(|q| !q.is_empty())
        .map(|q| format!("?{q}"))
        .unwrap_or_default();
    // The background queue and telemetry keep the original subpath shape; only
    // direct upstream forwarding normalizes a root dispatch to avoid a trailing slash.
    let path_with_query = format!("{subpath}{query_suffix}");

    let bg_version = match state
        .function_auth
        .match_background_route(&project_ref, &slug, &subpath)
    {
        Some(Some(ver)) => Some(ver),
        Some(None) => None,
        None => is_background_invocation(&tenant, &slug, &subpath).then(|| "1".to_owned()),
    };

    if let Some(function_version) = bg_version {
        let max_bg_bytes = std::env::var("SUPACLOUD_BG_MAX_PAYLOAD_BYTES")
            .ok()
            .and_then(|v| v.trim().parse::<usize>().ok())
            .map(|n| n.clamp(1024, 4 * 1024 * 1024))
            .unwrap_or(256 * 1024);
        let body_bytes = match axum::body::to_bytes(body, max_bg_bytes).await {
            Ok(bytes) => bytes,
            Err(_) => {
                return map_gateway_err(DataGatewayError::PayloadTooLarge {
                    observed: (max_bg_bytes + 1) as u64,
                    limit: max_bg_bytes as u64,
                });
            }
        };

        let idempotency_key = headers
            .get("idempotency-key")
            .or_else(|| headers.get("x-supacloud-idempotency-key"))
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if idempotency_key.is_some_and(|s| s.len() > 255) {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({
                    "error_code": "INVALID_IDEMPOTENCY_KEY",
                    "message": "Idempotency key must not exceed 255 characters"
                })),
            )
                .into_response();
        }

        let correlation_id = headers
            .get("x-supacloud-correlation-id")
            .or_else(|| headers.get("x-correlation-id"))
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if correlation_id.is_some_and(|s| s.len() > 255) {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({
                    "error_code": "INVALID_CORRELATION_ID",
                    "message": "Correlation ID must not exceed 255 characters"
                })),
            )
                .into_response();
        }

        let business_task_id = headers
            .get("x-supacloud-business-task-id")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if business_task_id.is_some_and(|s| s.len() > 255) {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({
                    "error_code": "INVALID_BUSINESS_TASK_ID",
                    "message": "Business task ID must not exceed 255 characters"
                })),
            )
                .into_response();
        }

        let metadata_val = if let Some(raw_meta) = headers
            .get("x-supacloud-task-metadata")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if raw_meta.len() > 64 * 1024 {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({
                        "error_code": "INVALID_TASK_METADATA",
                        "message": "Task metadata header exceeds 64 KiB"
                    })),
                )
                    .into_response();
            }
            match serde_json::from_str::<Value>(raw_meta)
                .ok()
                .filter(Value::is_object)
            {
                Some(obj) => obj,
                None => {
                    return (
                        StatusCode::BAD_REQUEST,
                        Json(json!({
                            "error_code": "INVALID_TASK_METADATA",
                            "message": "x-supacloud-task-metadata must be a valid JSON object"
                        })),
                    )
                        .into_response();
                }
            }
        } else {
            json!({})
        };

        let preferred_region = if let Some(raw_reg) = headers
            .get("x-supacloud-preferred-region")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            match supacloud_runtime_core::cluster_mesh::normalize_region_tag(raw_reg) {
                Some(norm) => Some(norm),
                None => {
                    return (
                        StatusCode::BAD_REQUEST,
                        Json(json!({
                            "error_code": "INVALID_PREFERRED_REGION",
                            "message": "x-supacloud-preferred-region must match [a-z0-9._-] (1..=64 chars)"
                        })),
                    )
                        .into_response();
                }
            }
        } else {
            metadata_val
                .get("preferred_region")
                .and_then(Value::as_str)
                .and_then(supacloud_runtime_core::cluster_mesh::normalize_region_tag)
                .or_else(|| state.snapshots.local_region())
        };

        let task_id = Uuid::new_v4().to_string();
        let raw_body_str = String::from_utf8_lossy(&body_bytes).into_owned();
        let mut fwd_headers = serde_json::Map::new();
        let mut sanitized = HeaderMap::new();
        sanitize_proxy_request_headers(&headers, &mut sanitized);
        for (name, value) in &sanitized {
            let lower = name.as_str().to_ascii_lowercase();
            if matches!(
                lower.as_str(),
                "authorization" | "apikey" | "cookie" | "x-supabase-project" | "x-project-ref"
            ) {
                continue;
            }
            if let Ok(val_str) = value.to_str() {
                fwd_headers.insert(lower, Value::String(val_str.to_owned()));
            }
        }
        if !fwd_headers
            .get("x-forwarded-host")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty())
        {
            if let Some(raw_host) = headers
                .get(axum::http::header::HOST)
                .and_then(|v| v.to_str().ok())
                .map(str::trim)
                .filter(|raw| crate::gateway::normalize_lookup_hostname(raw).is_some())
            {
                fwd_headers.insert(
                    "x-forwarded-host".to_owned(),
                    Value::String(raw_host.to_owned()),
                );
            }
        }
        let auth_header = headers
            .get(axum::http::header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok());
        let apikey_header = headers.get("apikey").and_then(|v| v.to_str().ok());
        let auth_kind = if auth_header.is_some() {
            "jwt"
        } else if apikey_header.is_some() {
            "apikey"
        } else {
            "none"
        };
        let caller_claims = if token_cryptographically_verified {
            crate::storage_engine::extract_verified_caller_claims(
                &state,
                &project_ref,
                role,
                &headers,
            )
        } else {
            crate::storage_engine::CallerClaims {
                role_str: role.as_claim_str().to_owned(),
                sub: None,
                claims_json: json!({ "role": role.as_claim_str() }).to_string(),
                is_service_role: role == ApiPrincipalRole::ServiceRole,
            }
        };
        let enc_key = std::env::var("SECRETS_ENCRYPTION_KEY")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| s.len() >= 32);
        let maybe_encrypt = |plain: &str| -> Result<String, Response> {
            if let Some(ref key) = enc_key {
                supacloud_runtime_core::security::encrypt_secret_envelope_v2(plain, key, None)
                    .map_err(|e| {
                        (
                            StatusCode::INTERNAL_SERVER_ERROR,
                            Json(json!({
                                "error_code": "TASK_CREDENTIAL_ENCRYPTION_FAILED",
                                "message": format!("Failed to seal background task credential: {e}"),
                            })),
                        )
                            .into_response()
                    })
            } else {
                Ok(plain.to_owned())
            }
        };

        let mut auth_obj = serde_json::Map::new();
        auth_obj.insert("kind".to_owned(), Value::String(auth_kind.to_owned()));
        auth_obj.insert(
            "invoker_role".to_owned(),
            Value::String(role.as_claim_str().to_owned()),
        );
        if let Some(ref uid) = caller_claims.sub {
            auth_obj.insert("invoker_user_id".to_owned(), Value::String(uid.clone()));
        }
        if let Some(k) = apikey_header {
            let k_trim = k.trim();
            let apikey_kind = if k_trim.starts_with("sb_publishable_") {
                "publishable"
            } else if k_trim.starts_with("sb_secret_") {
                "secret"
            } else {
                "legacy"
            };
            auth_obj.insert(
                "apikey_kind".to_owned(),
                Value::String(apikey_kind.to_owned()),
            );
            let sealed_k = match maybe_encrypt(k_trim) {
                Ok(v) => v,
                Err(resp) => return resp,
            };
            auth_obj.insert("apikey".to_owned(), Value::String(sealed_k));
        }
        if let Some(a) = auth_header {
            let sealed_a = match maybe_encrypt(a.trim()) {
                Ok(v) => v,
                Err(resp) => return resp,
            };
            auth_obj.insert("authorization".to_owned(), Value::String(sealed_a));
        }

        let payload_utf8 = json!({
            "__supacloud_bg_envelope": true,
            "function_version": function_version,
            "idempotency_key": idempotency_key,
            "correlation_id": correlation_id,
            "business_task_id": business_task_id,
            "invoker_user_id": caller_claims.sub,
            "preferred_region": preferred_region,
            "metadata": metadata_val,
            "headers": Value::Object(fwd_headers),
            "auth": Value::Object(auth_obj),
            "body": raw_body_str,
            "trace_id": request_id,
        })
        .to_string();
        let item = BackgroundQueueItem {
            task_id: task_id.clone(),
            project_ref: project_ref.clone(),
            function_slug: slug.clone(),
            method: method.as_str().to_owned(),
            path: path_with_query.clone(),
            role: role.as_claim_str().to_owned(),
            enqueued_at_ms: now,
            preferred_region: preferred_region.clone(),
        };
        match state
            .queue
            .enqueue_background_invocation(item, payload_utf8)
            .await
        {
            Ok(id) => {
                state.telemetry.record(
                    TailTelemetryEvent {
                        request_id: request_id.clone(),
                        project_ref: project_ref.clone(),
                        function_slug: slug.clone(),
                        method: method.as_str().to_owned(),
                        path: subpath,
                        status: 202,
                        duration_ms: started.elapsed().as_millis() as u64,
                        background_queued: true,
                        dev_session_routed: false,
                        timestamp_ms: now,
                    },
                    false,
                );
                let mut body_obj = json!({
                    "accepted": true,
                    "task_id": id,
                    "request_id": request_id,
                    "status": "pending",
                    "project_ref": project_ref,
                    "function_slug": slug,
                    "function_version": function_version,
                    "attempt": 0,
                    "max_attempts": 3,
                });
                if let (Some(ref reg), Some(map)) = (&preferred_region, body_obj.as_object_mut()) {
                    map.insert("preferred_region".to_owned(), Value::String(reg.clone()));
                }
                let mut resp = (StatusCode::ACCEPTED, Json(body_obj)).into_response();
                if let Ok(hv) = HeaderValue::from_str(&id) {
                    resp.headers_mut()
                        .insert(HeaderName::from_static("x-supacloud-task-id"), hv);
                }
                if let Some(ref reg) = preferred_region {
                    if let Ok(hv) = HeaderValue::from_str(reg) {
                        resp.headers_mut()
                            .insert(HeaderName::from_static("x-supacloud-preferred-region"), hv);
                    }
                }
                if let Some(ref control_pool) = state.control_db {
                    let pool = control_pool.clone();
                    let pref = project_ref.clone();
                    let obs = format!("fn-bg:{id}");
                    let subj = slug.clone();
                    tokio::spawn(async move {
                        crate::gateway::record_project_usage_receipt(
                            &pool,
                            &pref,
                            "function",
                            "function_invocations",
                            1,
                            &obs,
                            Some(&subj),
                        )
                        .await;
                    });
                }
                return resp;
            }
            Err(err) => return map_gateway_err(err),
        }
    }

    // Check SSH-free `dev --remote` ephemeral session override
    let dev_override = headers
        .get("x-supacloud-dev-session")
        .and_then(|v| v.to_str().ok())
        .and_then(|sid| {
            state
                .dev_sessions
                .resolve_session(&project_ref, sid, &slug, now)
        });

    let dev_routed = dev_override.is_some();
    // Axum's Path decodes escaped delimiters. Use it for route matching only.
    let raw_subpath = uri.path().splitn(5, '/').nth(4).unwrap_or_default();
    let target_path_with_query =
        forwarded_subpath_with_query(&format!("/{raw_subpath}"), &query_suffix);
    let target_url = if let Some(dev) = dev_override {
        format!(
            "{}/functions/v1/{}{}",
            dev.upstream_origin.trim_end_matches('/'),
            slug,
            target_path_with_query
        )
    } else {
        format!(
            "{}/dispatch/{}/{}{}",
            state.worker_supervisor_url.trim_end_matches('/'),
            project_ref,
            slug,
            target_path_with_query
        )
    };

    let req_method =
        reqwest::Method::from_bytes(method.as_str().as_bytes()).unwrap_or(reqwest::Method::POST);
    let upstream_client = if dev_routed {
        &state.http
    } else {
        state.worker_supervisor_http.as_ref().unwrap_or(&state.http)
    };
    let mut outbound = apply_forward_request_headers(
        upstream_client.request(req_method, &target_url),
        &headers,
        &project_ref,
        role.as_claim_str(),
        &request_id,
    );
    if !dev_routed {
        if let Some(ref internal_tok) = state.internal_token {
            if !internal_tok.trim().is_empty() {
                outbound = outbound.header("x-supacloud-internal-auth", internal_tok.as_str());
            }
        }
        if let Some(reg) = state.snapshots.local_region() {
            outbound = outbound.header("x-supacloud-gateway-region", reg);
        }
    }
    let upstream_res = outbound
        .body(reqwest::Body::wrap_stream(body.into_data_stream()))
        .send()
        .await;

    match upstream_res {
        Ok(resp) => {
            let status_u16 = resp.status().as_u16();
            let resp_headers = resp.headers().clone();
            let crashed = resp_headers.get("x-supacloud-worker-crashed").is_some();
            let elapsed_ms = started.elapsed().as_millis() as u64;
            if let Some(ref control_pool) = state.control_db {
                let pool = control_pool.clone();
                let pref = project_ref.clone();
                let obs_fn = format!("fn:{request_id}");
                let obs_cpu = format!("cpu:{request_id}");
                let subj = slug.clone();
                let cpu_ms = i64::try_from(elapsed_ms.max(1)).unwrap_or(1);
                tokio::spawn(async move {
                    crate::gateway::record_project_usage_receipt(
                        &pool,
                        &pref,
                        "function",
                        "function_invocations",
                        1,
                        &obs_fn,
                        Some(&subj),
                    )
                    .await;
                    crate::gateway::record_project_usage_receipt(
                        &pool,
                        &pref,
                        "cpu",
                        "cpu_milliseconds",
                        cpu_ms,
                        &obs_cpu,
                        Some(&subj),
                    )
                    .await;
                });
            }
            state.telemetry.record(
                TailTelemetryEvent {
                    request_id,
                    project_ref,
                    function_slug: slug,
                    method: method.as_str().to_owned(),
                    path: subpath,
                    status: status_u16,
                    duration_ms: elapsed_ms,
                    background_queued: false,
                    dev_session_routed: dev_routed,
                    timestamp_ms: now,
                },
                crashed,
            );
            let mut out = (
                StatusCode::from_u16(status_u16).unwrap_or(StatusCode::BAD_GATEWAY),
                Body::from_stream(resp.bytes_stream()),
            )
                .into_response();
            copy_upstream_response_headers(&resp_headers, &mut out);
            out
        }
        Err(err) => {
            state.telemetry.record(
                TailTelemetryEvent {
                    request_id,
                    project_ref,
                    function_slug: slug,
                    method: method.as_str().to_owned(),
                    path: subpath,
                    status: 502,
                    duration_ms: started.elapsed().as_millis() as u64,
                    background_queued: false,
                    dev_session_routed: dev_routed,
                    timestamp_ms: now,
                },
                true,
            );
            map_gateway_err(DataGatewayError::Upstream(err.to_string()))
        }
    }
}
