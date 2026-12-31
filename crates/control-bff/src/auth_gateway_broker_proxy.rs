use super::*;

/// Unified `/auth/v1` proxy & Tenant-Scoped Shared GoTrue Admin Broker.
pub async fn proxy_auth_v1(
    State(state): State<Arc<ControlBffState>>,
    req: axum::extract::Request,
) -> Response {
    let (parts, body) = req.into_parts();
    let method = parts.method;
    let uri = parts.uri;
    let headers = parts.headers;
    let peer_addr = parts
        .extensions
        .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
        .map(|ci| ci.0);
    let client_ip = supacloud_runtime_core::proxy_stream::resolve_trusted_forwarded_client_ip(
        &headers, peer_addr,
    );
    let forwarded_proto =
        supacloud_runtime_core::proxy_stream::resolve_trusted_forwarded_proto(&headers, peer_addr);

    let subpath = match normalize_auth_subpath(uri.path()) {
        Ok(p) => p,
        Err(resp) => return resp,
    };

    let trusted_proxy =
        supacloud_runtime_core::proxy_stream::is_trusted_reverse_proxy_peer(peer_addr);
    let explicit_ref = match if trusted_proxy {
        first_header_token(&headers, "x-supacloud-project-ref").filter(|s| !s.starts_with('_'))
    } else {
        None
    } {
        Some(found) => Some(found),
        None => {
            match crate::runtime_material::resolve_project_ref_by_host(
                &state,
                &headers,
                Some(&uri),
                trusted_proxy,
            )
            .await
            {
                Ok(found) => found,
                Err(_) => {
                    return json_error(
                        StatusCode::CONFLICT,
                        "AMBIGUOUS_TENANT_HOST",
                        "Ambiguous custom domain configuration",
                    );
                }
            }
        }
    };

    let is_wechat_subpath = supacloud_auth_broker::wechat::is_wechat_auth_subpath(&subpath);
    let raw_apikey = first_header_token(&headers, "apikey").or_else(|| {
        if is_wechat_subpath && method == Method::GET {
            query_param_value(uri.query(), "apikey")
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
        } else {
            None
        }
    });
    let raw_bearer = extract_bearer_token(&headers);

    if let Some(ref exp) = explicit_ref {
        if !is_valid_project_ref(exp) {
            return json_error(StatusCode::BAD_REQUEST, "400", "Invalid tenant reference");
        }
    }

    let apikey_owner_ref = match raw_apikey.as_deref() {
        Some(k) => lookup_project_ref_by_credential(&state, k).await,
        None => None,
    };
    let bearer_owner_ref = match raw_bearer.as_deref() {
        Some(b) => lookup_project_ref_by_credential(&state, b).await,
        None => None,
    };

    let project_ref = match explicit_ref {
        Some(exp) => {
            if let Some(ref ak_ref) = apikey_owner_ref {
                if ak_ref != &exp {
                    return invalid_api_key_response();
                }
            }
            if let Some(ref br_ref) = bearer_owner_ref {
                if br_ref != &exp {
                    return invalid_api_key_response();
                }
            }
            exp
        }
        None => {
            if let (Some(ref ak_ref), Some(ref br_ref)) = (&apikey_owner_ref, &bearer_owner_ref) {
                if ak_ref != br_ref {
                    return invalid_api_key_response();
                }
            }
            match apikey_owner_ref.or(bearer_owner_ref) {
                Some(inferred) => inferred,
                None => {
                    if raw_apikey.as_deref().is_some_and(is_opaque_api_key)
                        || raw_bearer.as_deref().is_some_and(is_opaque_api_key)
                    {
                        return invalid_api_key_response();
                    }
                    return json_error(
                        StatusCode::BAD_REQUEST,
                        "MISSING_TENANT_REF",
                        "Missing tenant reference",
                    );
                }
            }
        }
    };

    let Some(mut project) = load_project_material(&state, &project_ref).await else {
        if raw_apikey.as_deref().is_some_and(is_opaque_api_key)
            || raw_bearer.as_deref().is_some_and(is_opaque_api_key)
        {
            return invalid_api_key_response();
        }
        return json_error(StatusCode::NOT_FOUND, "404", "Project not found");
    };
    if ensure_aligned_project_keys(&state, &mut project)
        .await
        .is_err()
    {
        return json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "500",
            "Failed to align project authentication material",
        );
    }

    let apikey_role = match raw_apikey.as_deref() {
        Some(k) => match classify_project_credential(k, &project) {
            Ok(CredentialRole::UserBearer) | Err(()) => return invalid_api_key_response(),
            Ok(role) => Some(role),
        },
        None => None,
    };
    let bearer_role = match raw_bearer.as_deref() {
        Some(b) => match classify_project_credential(b, &project) {
            Ok(role) => Some(role),
            Err(()) => return invalid_api_key_response(),
        },
        None => None,
    };

    let has_service_role = apikey_role == Some(CredentialRole::ServiceRole)
        || bearer_role == Some(CredentialRole::ServiceRole);
    let has_user_bearer = apikey_role == Some(CredentialRole::UserBearer)
        || bearer_role == Some(CredentialRole::UserBearer);
    let admin_route = is_admin_subpath(&subpath);
    if admin_route && (!has_service_role || has_user_bearer) {
        return invalid_api_key_response();
    }

    let (auth_mode, authority_ref) = resolve_auth_runtime_mode(&state, &project_ref);
    let authority = if auth_mode == AuthRuntimeMode::Shared {
        let Some(mut owner) = load_project_material(&state, &authority_ref).await else {
            return json_error(
                StatusCode::BAD_GATEWAY,
                "AUTH_OWNER_NOT_ACTIVE",
                "Tenant backend not active",
            );
        };
        let _ = ensure_aligned_project_keys(&state, &mut owner).await;
        owner
    } else {
        project.clone()
    };

    let Some(gotrue_base) = resolve_gotrue_base_url(&authority) else {
        return json_error(
            StatusCode::BAD_GATEWAY,
            "TENANT_BACKEND_NOT_ACTIVE",
            "Tenant backend not active",
        );
    };

    if is_wechat_subpath {
        let Some(admin_token) = resolve_gotrue_admin_token(&state, &authority) else {
            return json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "GOTRUE_ADMIN_CREDENTIAL_UNAVAILABLE",
                "GoTrue authority admin credential is unavailable",
            );
        };
        let body_bytes = match axum::body::to_bytes(body, 512 * 1024).await {
            Ok(b) => b,
            Err(_) => {
                return json_error(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "413",
                    "WeChat authentication payload too large",
                )
            }
        };
        let wx_ctx = supacloud_auth_broker::wechat::WechatTenantAuthContext {
            project_ref: project_ref.clone(),
            authority_project_ref: authority.project_ref.clone(),
            shared_auth_mode: auth_mode == AuthRuntimeMode::Shared,
            gotrue_base_url: gotrue_base,
            gotrue_admin_token: admin_token,
            gotrue_anon_token: authority.anon_key.clone(),
            project_api_url: resolve_project_api_url(&project),
            site_url: project.site_url.clone(),
            uri_allow_list: project.uri_allow_list.clone(),
            client_ip,
            forwarded_proto: forwarded_proto.map(str::to_owned),
        };
        return supacloud_auth_broker::wechat::handle_data_plane_wechat_request(
            &*state,
            &wx_ctx,
            method,
            &subpath,
            uri.query(),
            &headers,
            body_bytes,
        )
        .await;
    }

    if admin_route {
        let Some(admin_token) = resolve_gotrue_admin_token(&state, &authority) else {
            return json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "GOTRUE_ADMIN_CREDENTIAL_UNAVAILABLE",
                "GoTrue authority admin credential is unavailable",
            );
        };
        if auth_mode == AuthRuntimeMode::Shared {
            let body_bytes = match axum::body::to_bytes(body, 2 * 1024 * 1024).await {
                Ok(b) => b,
                Err(_) => {
                    return json_error(
                        StatusCode::PAYLOAD_TOO_LARGE,
                        "413",
                        "Admin request payload too large",
                    )
                }
            };
            return broker_shared_gotrue_admin(
                &state,
                method,
                &subpath,
                uri.query(),
                &project,
                &authority,
                &gotrue_base,
                &admin_token,
                &client_ip,
                forwarded_proto,
                body_bytes,
            )
            .await;
        }

        if method == Method::DELETE {
            if let Some(user_id) = parse_admin_user_id_path(&subpath) {
                let body_bytes = match axum::body::to_bytes(body, 2 * 1024 * 1024).await {
                    Ok(b) => b,
                    Err(_) => {
                        return json_error(
                            StatusCode::PAYLOAD_TOO_LARGE,
                            "413",
                            "Admin request payload too large",
                        )
                    }
                };
                return execute_fenced_local_user_delete(
                    &state,
                    &project_ref,
                    &user_id,
                    uri.query(),
                    &body_bytes,
                    &gotrue_base,
                    &admin_token,
                    &client_ip,
                    forwarded_proto,
                )
                .await;
            }
        }

        let target_url = match uri.query().filter(|q| !q.is_empty()) {
            Some(q) => format!("{gotrue_base}{subpath}?{q}"),
            None => format!("{gotrue_base}{subpath}"),
        };
        let public_host = {
            let configured = crate::runtime_material::extract_configured_project_hosts_with_env(
                &project.config,
                project.api_url.as_deref(),
                Some(&project.tenant_env),
            );
            let mut matched = None;
            let host_headers: &[&str] = if trusted_proxy {
                &["host", "x-forwarded-host"]
            } else {
                &["host"]
            };
            for hname in host_headers {
                if let Some(h) = headers
                    .get(*hname)
                    .and_then(|v| v.to_str().ok())
                    .and_then(crate::runtime_material::normalize_lookup_host)
                {
                    if configured.iter().any(|c| c == &h) {
                        matched = Some(h);
                        break;
                    }
                }
            }
            matched.unwrap_or_else(|| host_from_url_str(&resolve_project_api_url(&project)))
        };
        return forward_raw_gotrue_http(
            &state,
            method,
            &target_url,
            &headers,
            Some(&admin_token),
            Some(&admin_token),
            &authority.project_ref,
            &public_host,
            &client_ip,
            forwarded_proto,
            body,
        )
        .await;
    }

    // Non-admin `/auth/v1/*` routes:
    // - In `shared` mode, subordinate project credentials (`anon` or `service_role`) downgrade
    //   strictly to `authority.anon_key` so non-admin endpoints never receive owner service_role.
    // - User Bearer tokens (`CredentialRole::UserBearer`) pass through unchanged.
    let upstream_apikey = match (auth_mode, apikey_role) {
        (AuthRuntimeMode::Shared, Some(_)) => Some(authority.anon_key.clone()),
        (_, Some(CredentialRole::Anon)) => Some(authority.anon_key.clone()),
        (_, Some(CredentialRole::ServiceRole)) => resolve_gotrue_admin_token(&state, &authority),
        _ => None,
    };
    let upstream_bearer = match (auth_mode, bearer_role) {
        (_, Some(CredentialRole::UserBearer)) => raw_bearer,
        (AuthRuntimeMode::Shared, Some(_)) => Some(authority.anon_key.clone()),
        (_, Some(CredentialRole::Anon)) => Some(authority.anon_key.clone()),
        (_, Some(CredentialRole::ServiceRole)) => resolve_gotrue_admin_token(&state, &authority),
        (_, None) => upstream_apikey.clone(),
    };

    let target_url = match uri.query().filter(|q| !q.is_empty()) {
        Some(q) => format!("{gotrue_base}{subpath}?{q}"),
        None => format!("{gotrue_base}{subpath}"),
    };
    let public_host = {
        let configured = crate::runtime_material::extract_configured_project_hosts_with_env(
            &project.config,
            project.api_url.as_deref(),
            Some(&project.tenant_env),
        );
        let mut matched = None;
        let host_headers: &[&str] = if trusted_proxy {
            &["host", "x-forwarded-host"]
        } else {
            &["host"]
        };
        for hname in host_headers {
            if let Some(h) = headers
                .get(*hname)
                .and_then(|v| v.to_str().ok())
                .and_then(crate::runtime_material::normalize_lookup_host)
            {
                if configured.iter().any(|c| c == &h) {
                    matched = Some(h);
                    break;
                }
            }
        }
        matched.unwrap_or_else(|| host_from_url_str(&resolve_project_api_url(&project)))
    };
    forward_raw_gotrue_http(
        &state,
        method,
        &target_url,
        &headers,
        upstream_apikey.as_deref(),
        upstream_bearer.as_deref(),
        &authority.project_ref,
        &public_host,
        &client_ip,
        forwarded_proto,
        body,
    )
    .await
}

/// Forwards `/v1/projects/{ref}/auth/oauth-clients*` requests to the project's
/// live GoTrue `/admin/oauth/clients*` endpoint using an ES256 (or legacy
/// service_role) admin token.
///
/// Returns `None` only in in-memory test configurations where neither `meta_pool`
/// nor an explicit GoTrue URL/port is configured, allowing unit tests to keep
/// using the in-memory `auth_oauth_clients` store.
pub(crate) async fn proxy_gotrue_oauth_clients_request(
    state: &ControlBffState,
    project_ref: &str,
    method: Method,
    client_id: Option<&str>,
    action_suffix: Option<&str>,
    body: Option<Value>,
) -> Option<Response> {
    let mut project = match load_project_material(state, project_ref).await {
        Some(material) => material,
        None => {
            state.meta_pool.as_ref()?;
            return Some(json_error(
                StatusCode::NOT_FOUND,
                "PROJECT_NOT_FOUND",
                "Project not found",
            ));
        }
    };

    let (auth_mode, authority_ref) = resolve_auth_runtime_mode(state, project_ref);
    let authority = if auth_mode == AuthRuntimeMode::Shared {
        let Some(mut owner) = load_project_material(state, &authority_ref).await else {
            return Some(json_error(
                StatusCode::BAD_GATEWAY,
                "AUTH_OWNER_NOT_ACTIVE",
                "Tenant backend not active",
            ));
        };
        let _ = ensure_aligned_project_keys(state, &mut owner).await;
        owner
    } else {
        let _ = ensure_aligned_project_keys(state, &mut project).await;
        project
    };

    let Some(gotrue_base) = resolve_gotrue_base_url(&authority) else {
        state.meta_pool.as_ref()?;
        return Some(json_error(
            StatusCode::BAD_GATEWAY,
            "TENANT_BACKEND_NOT_ACTIVE",
            "Tenant backend not active",
        ));
    };

    if let Some(cid) = client_id {
        if Uuid::parse_str(cid).is_err() {
            return Some(json_error(
                StatusCode::BAD_REQUEST,
                "INVALID_OAUTH_CLIENT_ID",
                "Invalid OAuth client ID",
            ));
        }
    }

    let Some(admin_token) = resolve_gotrue_admin_token(state, &authority) else {
        return Some(json_error(
            StatusCode::BAD_GATEWAY,
            "TENANT_AUTH_UNAVAILABLE",
            "GoTrue OAuth admin credentials unavailable",
        ));
    };

    let target_url = match (client_id, action_suffix) {
        (None, None) => format!("{gotrue_base}/admin/oauth/clients"),
        (Some(cid), None) => format!("{gotrue_base}/admin/oauth/clients/{cid}"),
        (Some(cid), Some(suffix)) => format!("{gotrue_base}/admin/oauth/clients/{cid}/{suffix}"),
        (None, Some(suffix)) => format!("{gotrue_base}/admin/oauth/clients/{suffix}"),
    };

    let normalized_body = match (method.clone(), client_id, body) {
        (Method::POST, None, Some(Value::Object(mut obj))) => {
            let is_public = obj.get("client_type").and_then(Value::as_str) == Some("public")
                || obj
                    .get("token_endpoint_auth_method")
                    .and_then(Value::as_str)
                    == Some("none");
            if is_public {
                obj.insert(
                    "token_endpoint_auth_method".to_owned(),
                    Value::String("none".to_owned()),
                );
                obj.entry("client_secret".to_owned())
                    .or_insert_with(|| Value::String(String::new()));
            }
            Some(Value::Object(obj))
        }
        (_, _, other) => other,
    };

    let req_method =
        reqwest::Method::from_bytes(method.as_str().as_bytes()).unwrap_or(reqwest::Method::GET);
    let mut req = state
        .proxy_http
        .request(req_method, &target_url)
        .header("authorization", format!("Bearer {admin_token}"))
        .header("apikey", &admin_token)
        .header("accept", "application/json")
        .header("x-supacloud-project-ref", &authority.project_ref);
    if let Some(payload) = normalized_body {
        req = req.json(&payload);
    }

    let upstream = match req.send().await {
        Ok(resp) => resp,
        Err(_) => {
            return Some(json_error(
                StatusCode::BAD_GATEWAY,
                "GOTRUE_OAUTH_ADMIN_UNAVAILABLE",
                "GoTrue OAuth admin endpoint unavailable",
            ));
        }
    };

    let status =
        StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    if status == StatusCode::NO_CONTENT {
        return Some(StatusCode::NO_CONTENT.into_response());
    }

    let bytes = match upstream.bytes().await {
        Ok(b) => b,
        Err(_) => {
            return Some(json_error(
                StatusCode::BAD_GATEWAY,
                "GOTRUE_OAUTH_ADMIN_UNAVAILABLE",
                "Failed to read GoTrue OAuth admin response",
            ));
        }
    };

    if bytes.is_empty() {
        return Some(status.into_response());
    }

    match serde_json::from_slice::<Value>(&bytes) {
        Ok(Value::Array(arr)) if method == Method::GET && client_id.is_none() => {
            Some((status, Json(json!({ "clients": arr }))).into_response())
        }
        Ok(parsed) => Some((status, Json(parsed)).into_response()),
        Err(_) => Some(json_error(
            if status.is_success() {
                StatusCode::BAD_GATEWAY
            } else {
                status
            },
            "GOTRUE_OAUTH_ADMIN_INVALID_RESPONSE",
            "GoTrue OAuth admin returned an unexpected response",
        )),
    }
}
