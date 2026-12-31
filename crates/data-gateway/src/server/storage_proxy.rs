use super::*;
use axum::http::HeaderValue;

const DEFAULT_CORS_ALLOW_HEADERS: &str = "authorization, apikey, content-type, x-client-info, x-upsert, tus-resumable, upload-length, upload-offset, upload-metadata, upload-defer-length, upload-concat, range, cache-control, x-supacloud-dev-session, x-supacloud-capability";
const DEFAULT_CORS_EXPOSE_HEADERS: &str = "tus-resumable, upload-offset, upload-length, upload-expires, location, content-range, x-supacloud-request-id";

pub(crate) fn build_cors_preflight_response(headers: &HeaderMap) -> Response {
    let origin = headers
        .get(axum::http::header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("*");
    let allow_headers = headers
        .get(axum::http::header::ACCESS_CONTROL_REQUEST_HEADERS)
        .and_then(|v| v.to_str().ok())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(DEFAULT_CORS_ALLOW_HEADERS);

    let mut out = StatusCode::NO_CONTENT.into_response();
    let h = out.headers_mut();
    if let Ok(val) = HeaderValue::from_str(origin) {
        h.insert(axum::http::header::ACCESS_CONTROL_ALLOW_ORIGIN, val);
    }
    h.insert(
        axum::http::header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS"),
    );
    if let Ok(val) = HeaderValue::from_str(allow_headers) {
        h.insert(axum::http::header::ACCESS_CONTROL_ALLOW_HEADERS, val);
    }
    h.insert(
        axum::http::header::ACCESS_CONTROL_EXPOSE_HEADERS,
        HeaderValue::from_static(DEFAULT_CORS_EXPOSE_HEADERS),
    );
    h.insert(
        axum::http::header::ACCESS_CONTROL_MAX_AGE,
        HeaderValue::from_static("86400"),
    );
    h.insert(
        axum::http::header::VARY,
        HeaderValue::from_static(
            "Origin, Access-Control-Request-Method, Access-Control-Request-Headers",
        ),
    );
    out
}

pub(super) fn is_public_or_presigned_storage_request(
    method: &Method,
    rest: &str,
    query: Option<&str>,
) -> bool {
    let trimmed = rest.trim_start_matches('/');
    let has_presigned_token = query.is_some_and(|q| {
        url::form_urlencoded::parse(q.as_bytes()).any(|(k, v)| k == "token" && !v.trim().is_empty())
    });
    let is_public_read_route = trimmed.starts_with("object/public/")
        || trimmed.starts_with("object/info/public/")
        || trimmed.starts_with("render/image/public/")
        || trimmed.starts_with("render/image/info/public/")
        || trimmed.starts_with("render/pdf/public/")
        || trimmed.starts_with("render/pdf/meta/public/")
        || trimmed.starts_with("render/pdf/pages/public/")
        || trimmed.starts_with("render/video/meta/public/")
        || trimmed.starts_with("render/video/frame/public/");
    let is_signed_read_route = trimmed.starts_with("object/sign/")
        || trimmed.starts_with("render/image/sign/")
        || trimmed.starts_with("render/image/info/sign/")
        || trimmed.starts_with("render/pdf/sign/")
        || trimmed.starts_with("render/pdf/meta/sign/")
        || trimmed.starts_with("render/pdf/pages/sign/")
        || trimmed.starts_with("render/video/meta/sign/")
        || trimmed.starts_with("render/video/frame/sign/");
    if matches!(*method, Method::GET | Method::HEAD)
        && (is_public_read_route || (is_signed_read_route && has_presigned_token))
    {
        return true;
    }
    matches!(*method, Method::PUT | Method::POST)
        && trimmed.starts_with("object/upload/sign/")
        && has_presigned_token
}

pub(super) async fn proxy_storage_root(
    State(state): State<Arc<DataGatewayState>>,
    RawQuery(query): RawQuery,
    req: Request,
) -> Response {
    handle_storage_proxy_streaming(state, String::new(), query, req).await
}

pub(super) async fn proxy_storage(
    State(state): State<Arc<DataGatewayState>>,
    Path(rest): Path<String>,
    RawQuery(query): RawQuery,
    req: Request,
) -> Response {
    handle_storage_proxy_streaming(state, rest, query, req).await
}

pub(crate) fn storage_principal(
    state: &DataGatewayState,
    tenant: &supacloud_contracts::TenantDataPlaneProjection,
    headers: &HeaderMap,
) -> Result<ApiPrincipalRole, DataGatewayError> {
    if headers.get_all("apikey").iter().count() > 1
        || headers
            .get_all(axum::http::header::AUTHORIZATION)
            .iter()
            .count()
            > 1
    {
        return Err(DataGatewayError::Unauthorized(
            "ambiguous storage credentials".into(),
        ));
    }
    let now = current_epoch_ms();
    let tenant_jwt_secret = crate::gateway::resolve_tenant_jwt_hs256_secret(
        state.auth_admin.tenants_dir(),
        &tenant.project_ref,
        state.jwt_secret_fallback.as_deref(),
    );
    let authenticate = |credential| {
        authenticate_credential_with_verifier(
            tenant,
            credential,
            &state.jwt_verifier,
            tenant_jwt_secret.as_deref(),
            now,
        )
    };
    let api_key = headers
        .get("apikey")
        .map(|value| value.to_str().unwrap_or(""));
    let Some(authorization) = headers.get(axum::http::header::AUTHORIZATION) else {
        return authenticate(api_key.unwrap_or(""));
    };
    let bearer = authorization
        .to_str()
        .ok()
        .and_then(|value| value.split_once(' '))
        .filter(|(scheme, _)| scheme.eq_ignore_ascii_case("Bearer"))
        .map(|(_, value)| value.trim())
        .ok_or_else(|| DataGatewayError::Unauthorized("invalid bearer credential".to_owned()))?;
    // supabase-js sends the project key alongside the user's access token.
    // A rejected session must never fall back to the API key's privileges.
    if let Some(key) = api_key.filter(|key| *key != bearer) {
        authenticate(key)?;
    }
    authenticate(bearer)
}

pub async fn handle_storage_proxy_streaming(
    state: Arc<DataGatewayState>,
    rest: String,
    query: Option<String>,
    req: Request,
) -> Response {
    let (parts, req_body) = req.into_parts();
    let method = parts.method;
    let headers = parts.headers;
    let peer_addr = parts
        .extensions
        .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
        .map(|ci| ci.0);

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
    let trimmed_rest = rest.trim_start_matches('/');
    let role = if !headers.contains_key("apikey")
        && !headers.contains_key(axum::http::header::AUTHORIZATION)
        && (is_public_or_presigned_storage_request(&method, trimmed_rest, query.as_deref())
            || (method == Method::GET && trimmed_rest == "status"))
    {
        ApiPrincipalRole::Anon
    } else {
        match storage_principal(&state, &tenant, &headers) {
            Ok(r) => r,
            Err(err) => return map_gateway_err(err),
        }
    };

    if method == Method::GET && trimmed_rest == "status" {
        return Json(
            crate::storage_plane::serve_storage_status(&state.storage_cfg, &state.http).await,
        )
        .into_response();
    }

    let content_len = headers
        .get(axum::http::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u64>().ok());
    if let Err(err) = enforce_storage_object_quota(&tenant, content_len) {
        return map_gateway_err(err);
    }
    let tus_upload_len = headers
        .get("upload-length")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u64>().ok());
    if let Err(err) = enforce_storage_object_quota(&tenant, tus_upload_len) {
        return map_gateway_err(err);
    }

    if state.storage_upstream_url.trim().is_empty() {
        return crate::storage_engine::handle_native_storage_request(
            &state,
            method,
            headers,
            project_ref,
            role,
            tenant.storage_max_object_bytes,
            trimmed_rest,
            query.as_deref(),
            req_body,
        )
        .await;
    }

    // Guard against recursive :9112 <-> :9090 proxy loop when an external STORAGE_UPSTREAM_URL
    // is accidentally pointed back at control-bff or data-gateway.
    if headers
        .get("x-supacloud-dataplane-hop")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.parse::<u8>().unwrap_or(0) >= 2)
    {
        return (
            StatusCode::LOOP_DETECTED,
            Json(json!({
                "error_code": "STORAGE_UPSTREAM_LOOP_DETECTED",
                "message": "Recursive storage upstream forwarding loop detected"
            })),
        )
            .into_response();
    }

    // Fast-path: zero-copy Rust filesystem streaming for public objects with Range & ETag support
    if let Some(direct_resp) = crate::storage_plane::try_direct_public_object_stream(
        &state,
        &method,
        &headers,
        &project_ref,
        trimmed_rest,
        query.as_deref(),
    )
    .await
    {
        return direct_resp;
    }

    let query_suffix = query
        .as_deref()
        .filter(|q| !q.is_empty())
        .map(|q| format!("?{q}"))
        .unwrap_or_default();
    let url = if trimmed_rest.is_empty() {
        format!(
            "{}/storage/v1{}",
            state.storage_upstream_url.trim_end_matches('/'),
            query_suffix
        )
    } else {
        format!(
            "{}/storage/v1/{}{}",
            state.storage_upstream_url.trim_end_matches('/'),
            trimmed_rest,
            query_suffix
        )
    };
    let next_hop = headers
        .get("x-supacloud-dataplane-hop")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u8>().ok())
        .unwrap_or(0)
        .saturating_add(1);
    let req_method =
        reqwest::Method::from_bytes(method.as_str().as_bytes()).unwrap_or(reqwest::Method::GET);
    let request_id = Uuid::new_v4().to_string();
    let outbound = apply_forward_request_headers(
        state.http.request(req_method, &url),
        &headers,
        &project_ref,
        role.as_claim_str(),
        &request_id,
    )
    .header("x-supacloud-dataplane-hop", next_hop.to_string())
    .body(reqwest::Body::wrap_stream(req_body.into_data_stream()));

    match outbound.send().await {
        Ok(resp) => {
            let status =
                StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let resp_headers = resp.headers().clone();
            let stream_body = Body::from_stream(resp.bytes_stream());
            let mut out = Response::builder()
                .status(status)
                .body(stream_body)
                .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response());
            copy_upstream_response_headers(&resp_headers, &mut out);
            out
        }
        Err(err) => map_gateway_err(DataGatewayError::Upstream(err.to_string())),
    }
}
