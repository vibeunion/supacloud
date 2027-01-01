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

    let is_oidc_bridge = supacloud_auth_broker::ferriskey::is_oidc_bridge_subpath(&subpath);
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

    if is_oidc_bridge {
        let body_bytes = match axum::body::to_bytes(body, 256 * 1024).await {
            Ok(b) => b,
            Err(_) => {
                return json_error(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "413",
                    "OIDC bridge payload too large",
                )
            }
        };
        return crate::ferriskey_routes::dispatch_oidc_bridge_subpath(
            &state,
            &project,
            method,
            &subpath,
            uri.query(),
            &headers,
            body_bytes,
        )
        .await;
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

    let ferriskey_cfg =
        crate::ferriskey_routes::resolve_ferriskey_project_config(&state, &authority);

    if is_wechat_subpath {
        let (base_url, admin_token, fk_realm, fk_cid, fk_sec) = if let Some(ref fk) = ferriskey_cfg
        {
            let resolved_tok = fk.resolve_admin_bearer(&state.http).await;
            (
                fk.base_url.clone(),
                resolved_tok,
                Some(fk.realm.clone()),
                Some(fk.broker_client_id.clone()),
                Some(fk.broker_client_secret.clone()),
            )
        } else {
            let Some(gb) = resolve_gotrue_base_url(&authority) else {
                return json_error(
                    StatusCode::BAD_GATEWAY,
                    "TENANT_BACKEND_NOT_ACTIVE",
                    "Tenant backend not active",
                );
            };
            let Some(at) = resolve_gotrue_admin_token(&state, &authority) else {
                return json_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "GOTRUE_ADMIN_CREDENTIAL_UNAVAILABLE",
                    "Authority admin credential is unavailable",
                );
            };
            (gb, at, None, None, None)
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
            gotrue_base_url: base_url,
            gotrue_admin_token: admin_token,
            gotrue_anon_token: authority.anon_key.clone(),
            project_api_url: resolve_project_api_url(&project),
            site_url: project.site_url.clone(),
            uri_allow_list: project.uri_allow_list.clone(),
            client_ip,
            forwarded_proto: forwarded_proto.map(str::to_owned),
            ferriskey_realm: fk_realm,
            ferriskey_broker_client_id: fk_cid,
            ferriskey_broker_client_secret: fk_sec,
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

    if let Some(ref fk) = ferriskey_cfg {
        if supacloud_auth_broker::ferriskey::is_native_sms_otp_subpath(&method, &subpath) {
            let body_bytes = match axum::body::to_bytes(body, 256 * 1024).await {
                Ok(b) => b,
                Err(_) => {
                    return json_error(
                        StatusCode::PAYLOAD_TOO_LARGE,
                        "413",
                        "SMS OTP payload too large",
                    )
                }
            };
            return crate::ferriskey_routes::dispatch_native_ferriskey_sms_otp(
                &state, &project, fk, &subpath, body_bytes,
            )
            .await;
        }
        if !admin_route {
            if let Some(reason) =
                supacloud_runtime_core::ferriskey_guard::is_retired_gotrue_endpoint_in_ferriskey_mode(
                    &subpath,
                    uri.query(),
                )
            {
                return supacloud_runtime_core::ferriskey_guard::build_ferriskey_410_upgrade_response(
                    &fk.realm, &subpath, reason,
                );
            }
        }
        let mapped_path =
            crate::ferriskey_routes::map_auth_v1_subpath_to_ferriskey_realm(&fk.realm, &subpath);
        let target_url = match uri.query().filter(|q| !q.is_empty()) {
            Some(q) => format!("{}{mapped_path}?{q}", fk.base_url),
            None => format!("{}{mapped_path}", fk.base_url),
        };
        let public_host = host_from_url_str(&resolve_project_api_url(&project));
        let resolved_admin_tok = if admin_route || has_service_role {
            Some(fk.resolve_admin_bearer(&state.http).await)
        } else {
            None
        };
        let upstream_bearer = if admin_route || has_service_role {
            resolved_admin_tok.as_deref()
        } else {
            raw_bearer.as_deref()
        };
        return forward_raw_gotrue_http(
            &state,
            method,
            &target_url,
            &headers,
            None,
            upstream_bearer,
            &fk.realm,
            &public_host,
            &client_ip,
            forwarded_proto,
            body,
        )
        .await;
    }

    let Some(gotrue_base) = resolve_gotrue_base_url(&authority) else {
        return json_error(
            StatusCode::BAD_GATEWAY,
            "TENANT_BACKEND_NOT_ACTIVE",
            "Tenant backend not active",
        );
    };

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

    if let Some(fk) = crate::ferriskey_routes::resolve_ferriskey_project_config(state, &authority) {
        let target_url = match (client_id, action_suffix) {
            (None, None) => format!("{}/realms/{}/clients", fk.base_url, fk.realm),
            (Some(cid), None) => format!("{}/realms/{}/clients/{cid}", fk.base_url, fk.realm),
            (Some(cid), Some(suffix)) => {
                format!("{}/realms/{}/clients/{cid}/{suffix}", fk.base_url, fk.realm)
            }
            (None, Some(suffix)) => format!("{}/realms/{}/clients/{suffix}", fk.base_url, fk.realm),
        };
        let requested_auth_method = body
            .as_ref()
            .and_then(|b| b.get("token_endpoint_auth_method"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        let outbound_body = match (method.clone(), client_id, body) {
            (Method::POST, None, Some(Value::Object(mut obj))) => {
                if obj.contains_key("client_name") && !obj.contains_key("name") {
                    if let Some(cn) = obj.get("client_name").cloned() {
                        obj.insert("name".to_owned(), cn);
                    }
                }
                let is_pub = obj.get("client_type").and_then(Value::as_str) == Some("public")
                    || obj
                        .get("token_endpoint_auth_method")
                        .and_then(Value::as_str)
                        == Some("none");
                let gen_id = Uuid::new_v4().to_string();
                obj.entry("client_id".to_owned())
                    .or_insert_with(|| Value::String(gen_id));
                obj.insert("public_client".to_owned(), Value::Bool(is_pub));
                obj.entry("service_accounts_enabled".to_owned())
                    .or_insert_with(|| Value::Bool(!is_pub));
                Some(Value::Object(obj))
            }
            (_, _, other) => other,
        };
        let req_method =
            reqwest::Method::from_bytes(method.as_str().as_bytes()).unwrap_or(reqwest::Method::GET);
        let resolved_fk_tok = fk.resolve_admin_bearer(&state.proxy_http).await;
        let mut req = state
            .proxy_http
            .request(req_method, &target_url)
            .bearer_auth(&resolved_fk_tok)
            .header("accept", "application/json")
            .header("x-supacloud-project-ref", &fk.realm);
        if let Some(payload) = outbound_body {
            req = req.json(&payload);
        }
        let upstream = match req.send().await {
            Ok(resp) => resp,
            Err(_) => {
                if !fk.explicit_url && state.meta_pool.is_none() {
                    return None;
                }
                return Some(json_error(
                    StatusCode::BAD_GATEWAY,
                    "FERRISKEY_CLIENTS_ADMIN_UNAVAILABLE",
                    "FerrisKey OAuth/OIDC clients admin endpoint unavailable",
                ));
            }
        };
        let status =
            StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
        if status == StatusCode::NO_CONTENT || (method == Method::DELETE && status.is_success()) {
            return Some(StatusCode::NO_CONTENT.into_response());
        }
        let bytes = upstream.bytes().await.unwrap_or_default();
        if bytes.is_empty() {
            return Some(status.into_response());
        }
        let include_secret = method == Method::POST;
        let normalize_fk_client = |raw: Value| -> Option<Value> {
            let obj = raw.as_object()?;
            let raw_uuid = obj
                .get("id")
                .and_then(Value::as_str)
                .filter(|s| Uuid::parse_str(s).is_ok())
                .or_else(|| {
                    obj.get("client_id")
                        .and_then(Value::as_str)
                        .filter(|s| Uuid::parse_str(s).is_ok())
                })?;
            let is_pub = obj
                .get("client_type")
                .and_then(Value::as_str)
                .map(|t| t == "public")
                .or_else(|| obj.get("public_client").and_then(Value::as_bool))
                .unwrap_or(false);
            let mut mapped = serde_json::Map::new();
            mapped.insert("client_id".to_owned(), Value::String(raw_uuid.to_owned()));
            if let Some(name) = obj
                .get("client_name")
                .or_else(|| obj.get("name"))
                .and_then(Value::as_str)
            {
                mapped.insert("client_name".to_owned(), Value::String(name.to_owned()));
            }
            mapped.insert(
                "client_type".to_owned(),
                Value::String(if is_pub { "public" } else { "confidential" }.to_owned()),
            );
            mapped.insert(
                "registration_type".to_owned(),
                Value::String("manual".to_owned()),
            );
            let auth_m = obj
                .get("token_endpoint_auth_method")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .or_else(|| requested_auth_method.clone())
                .unwrap_or_else(|| {
                    if is_pub {
                        "none".to_owned()
                    } else {
                        "client_secret_basic".to_owned()
                    }
                });
            mapped.insert(
                "token_endpoint_auth_method".to_owned(),
                Value::String(auth_m),
            );
            if let Some(uris) = obj.get("redirect_uris").and_then(Value::as_array) {
                let valid_uris: Vec<Value> = uris
                    .iter()
                    .filter_map(Value::as_str)
                    .filter(|u| u.starts_with("http://") || u.starts_with("https://"))
                    .map(|u| Value::String(u.to_owned()))
                    .collect();
                if !valid_uris.is_empty() {
                    mapped.insert("redirect_uris".to_owned(), Value::Array(valid_uris));
                }
            }
            if include_secret && !is_pub {
                if let Some(sec) = obj
                    .get("client_secret")
                    .or_else(|| obj.get("secret"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                {
                    mapped.insert("client_secret".to_owned(), Value::String(sec.to_owned()));
                }
            }
            Some(Value::Object(mapped))
        };
        return match serde_json::from_slice::<Value>(&bytes) {
            Ok(Value::Array(arr)) if method == Method::GET && client_id.is_none() => {
                let clients: Vec<Value> = arr.into_iter().filter_map(normalize_fk_client).collect();
                Some((status, Json(json!({ "clients": clients }))).into_response())
            }
            Ok(Value::Object(ref map))
                if method == Method::GET && client_id.is_none() && map.contains_key("data") =>
            {
                let clients: Vec<Value> = map
                    .get("data")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default()
                    .into_iter()
                    .filter_map(normalize_fk_client)
                    .collect();
                Some((status, Json(json!({ "clients": clients }))).into_response())
            }
            Ok(parsed) if status.is_success() => {
                let out = normalize_fk_client(parsed.clone()).unwrap_or(parsed);
                let out_status = if method == Method::POST && action_suffix.is_none() {
                    StatusCode::CREATED
                } else {
                    status
                };
                Some((out_status, Json(out)).into_response())
            }
            Ok(parsed) => Some((status, Json(parsed)).into_response()),
            Err(_) => Some(status.into_response()),
        };
    }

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
