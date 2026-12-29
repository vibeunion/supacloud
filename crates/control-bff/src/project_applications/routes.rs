use super::evidence::*;
use super::*;

#[derive(Deserialize)]
pub(super) struct ReleaseListQuery {
    pub(super) cursor: Option<String>,
    pub(super) limit: Option<u32>,
}

#[derive(Deserialize)]
pub(super) struct DeployPlanQuery {
    pub(super) release_id: Option<String>,
    pub(super) configuration_id: Option<String>,
}

pub(super) fn parse_query_pairs(query: &str) -> BTreeMap<String, String> {
    url::form_urlencoded::parse(query.trim_start_matches('?').as_bytes())
        .filter(|(k, v)| !k.is_empty() || !v.is_empty())
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect()
}

pub(super) fn invalid_application_request() -> Response {
    app_error(
        StatusCode::BAD_REQUEST,
        "APPLICATION_REQUEST_INVALID",
        "Invalid application request",
    )
}

pub async fn try_dispatch_application_route(
    state: &ControlBffState,
    project_ref: &str,
    rest: &str,
    method: &Method,
    uri: &Uri,
    headers: &HeaderMap,
    body: Bytes,
) -> Option<Response> {
    let path = rest.trim_matches('/');
    let segments: Vec<&str> = path
        .split('/')
        .filter(|segment| !segment.is_empty())
        .collect();
    let query = parse_query_pairs(uri.query().unwrap_or(""));
    let mut segments = segments.into_iter();
    let application_id = segments.next()?.to_owned();
    let first = segments.next();
    let response = match first {
        Some("releases") => match (
            segments.next(),
            segments.next(),
            segments.next(),
            segments.next(),
        ) {
            (None, None, None, None) if method == Method::GET => {
                let limit = match query.get("limit") {
                    Some(raw) => match raw.parse::<u32>() {
                        Ok(value) => Some(value),
                        Err(_) => return Some(invalid_application_request()),
                    },
                    None => None,
                };
                list_releases_handler(
                    state,
                    project_ref.to_owned(),
                    application_id,
                    ReleaseListQuery {
                        cursor: query.get("cursor").cloned(),
                        limit,
                    },
                )
                .await
            }
            (None, None, None, None) if method == Method::POST => {
                upload_release_handler(state, project_ref.to_owned(), application_id, headers, body)
                    .await
            }
            (Some(release_id), None, None, None) if method == Method::GET => {
                read_release_handler(
                    state,
                    project_ref.to_owned(),
                    application_id,
                    (*release_id).to_owned(),
                )
                .await
            }
            (Some(release_id), Some("migrations"), None, None) if method == Method::GET => {
                if let Err(resp) = validate_scope(project_ref, &application_id) {
                    resp
                } else if !valid_sha256(release_id) {
                    invalid_application_request()
                } else {
                    match inspect_migrations(state, project_ref, &application_id, release_id).await
                    {
                        Ok(report) => Json(report).into_response(),
                        Err(resp) => resp,
                    }
                }
            }
            (Some(release_id), Some("bundle.tar.zst"), None, None) if method == Method::GET => {
                export_release_tar_zst_handler(
                    state,
                    project_ref.to_owned(),
                    application_id,
                    (*release_id).to_owned(),
                )
                .await
            }
            _ => return None,
        },
        Some("release-transfer-plan") => {
            if segments.next().is_some() || *method != Method::GET {
                return None;
            }
            release_transfer_plan_handler(state, project_ref.to_owned(), application_id, query)
                .await
        }
        Some("release-transfers") => {
            if segments.next().is_some() || *method != Method::POST {
                return None;
            }
            if let Err(resp) =
                authorize_project_route(state, method, uri, headers, project_ref).await
            {
                return Some(resp);
            }
            release_transfer_handler(state, project_ref.to_owned(), application_id, body).await
        }
        Some("environments") => {
            let environment_id = segments.next()?.to_owned();
            let action = segments.next();
            let tail = segments.next();
            let extra = segments.next();
            let trailing = segments.next();
            if trailing.is_some() {
                return None;
            }
            match (action, tail, extra, method.clone()) {
                (Some("configuration"), None, None, Method::GET) => {
                    read_configuration_handler(
                        state,
                        project_ref.to_owned(),
                        application_id,
                        environment_id,
                        None,
                    )
                    .await
                }
                (Some("configuration"), None, None, Method::PUT) => {
                    put_configuration_handler(
                        state,
                        project_ref.to_owned(),
                        application_id,
                        environment_id,
                        body,
                    )
                    .await
                }
                (Some("configurations"), Some(configuration_id), None, Method::GET) => {
                    read_configuration_handler(
                        state,
                        project_ref.to_owned(),
                        application_id,
                        environment_id,
                        Some(configuration_id.to_owned()),
                    )
                    .await
                }
                (Some("deploy-plan"), None, None, Method::GET) => {
                    let parsed = match (
                        query.get("release_id").cloned(),
                        query.get("configuration_id").cloned(),
                    ) {
                        (Some(release_id), Some(configuration_id)) => DeployPlanQuery {
                            release_id: Some(release_id),
                            configuration_id: Some(configuration_id),
                        },
                        _ => {
                            return Some(invalid_application_request());
                        }
                    };
                    deploy_plan_handler(
                        state,
                        project_ref.to_owned(),
                        application_id,
                        environment_id,
                        parsed.release_id.unwrap_or_default(),
                        parsed.configuration_id.unwrap_or_default(),
                    )
                    .await
                }
                (Some("activations"), None, None, Method::POST) => {
                    let (principal, _) =
                        match authorize_project_route(state, method, uri, headers, project_ref)
                            .await
                        {
                            Ok(pair) => pair,
                            Err(resp) => return Some(resp),
                        };
                    activate_handler(
                        state,
                        project_ref.to_owned(),
                        application_id,
                        environment_id,
                        principal,
                        body,
                    )
                    .await
                }
                (Some("activations"), Some(activation_id), Some("reconcile"), Method::POST) => {
                    let (principal, _) =
                        match authorize_project_route(state, method, uri, headers, project_ref)
                            .await
                        {
                            Ok(pair) => pair,
                            Err(resp) => return Some(resp),
                        };
                    reconcile_activation_handler(
                        state,
                        project_ref.to_owned(),
                        application_id,
                        environment_id,
                        activation_id.to_owned(),
                        principal,
                        body,
                    )
                    .await
                }
                (Some("activations"), Some(activation_id), Some("retire"), Method::POST) => {
                    if let Err(resp) =
                        authorize_project_route(state, method, uri, headers, project_ref).await
                    {
                        return Some(resp);
                    }
                    retire_activation_handler(
                        state,
                        project_ref.to_owned(),
                        application_id,
                        environment_id,
                        activation_id.to_owned(),
                        body,
                    )
                    .await
                }
                (Some("deploy"), None, None, Method::POST) => {
                    let (principal, _) =
                        match authorize_project_route(state, method, uri, headers, project_ref)
                            .await
                        {
                            Ok(pair) => pair,
                            Err(resp) => return Some(resp),
                        };
                    deploy_application_handler(
                        state,
                        project_ref.to_owned(),
                        application_id,
                        environment_id,
                        principal,
                        body,
                    )
                    .await
                }
                (Some("prune"), None, None, Method::POST) => {
                    if let Err(resp) =
                        authorize_project_route(state, method, uri, headers, project_ref).await
                    {
                        return Some(resp);
                    }
                    prune_releases_handler(
                        state,
                        project_ref.to_owned(),
                        application_id,
                        environment_id,
                        body,
                    )
                    .await
                }
                (Some("runtime"), None, None, Method::GET) => {
                    runtime_handler(
                        state,
                        project_ref.to_owned(),
                        application_id,
                        environment_id,
                    )
                    .await
                }
                (Some("history"), None, None, Method::GET) => {
                    let limit = match query.get("limit") {
                        Some(raw) => match raw.parse::<u32>() {
                            Ok(value) => Some(value),
                            Err(_) => return Some(invalid_application_request()),
                        },
                        None => None,
                    };
                    history_handler(
                        state,
                        project_ref.to_owned(),
                        application_id,
                        environment_id,
                        HistoryQuery {
                            cursor: query.get("cursor").cloned(),
                            limit,
                        },
                    )
                    .await
                }
                (Some("deployment-evidence"), None, None, Method::GET) => {
                    evidence_handler(
                        state,
                        project_ref.to_owned(),
                        application_id,
                        environment_id,
                    )
                    .await
                }
                (Some("deployment-evidence"), None, None, Method::PUT) => {
                    put_evidence_handler(
                        state,
                        project_ref.to_owned(),
                        application_id,
                        environment_id,
                        body,
                    )
                    .await
                }
                (Some("deployment-evidence"), Some("refresh"), None, Method::POST) => {
                    refresh_evidence_handler(
                        state,
                        project_ref.to_owned(),
                        application_id,
                        environment_id,
                        body,
                    )
                    .await
                }
                (Some("rollback-snapshot"), None, None, Method::GET) => {
                    rollback_snapshot_handler(
                        state,
                        project_ref.to_owned(),
                        application_id,
                        environment_id,
                    )
                    .await
                }
                (Some("promotion-plan"), None, None, Method::GET) => {
                    promotion_plan_handler(
                        state,
                        project_ref.to_owned(),
                        application_id,
                        environment_id,
                        query,
                    )
                    .await
                }
                (Some("promotions"), None, None, Method::POST) => {
                    let (principal, _) =
                        match authorize_project_route(state, method, uri, headers, project_ref)
                            .await
                        {
                            Ok(pair) => pair,
                            Err(resp) => return Some(resp),
                        };
                    promote_application_handler(
                        state,
                        project_ref.to_owned(),
                        application_id,
                        environment_id,
                        principal,
                        body,
                    )
                    .await
                }
                (Some("promotions"), Some(mutation_id), None, Method::GET) => {
                    promote_status_handler(
                        state,
                        project_ref.to_owned(),
                        application_id,
                        environment_id,
                        mutation_id.to_owned(),
                    )
                    .await
                }
                (Some("promotions"), Some(mutation_id), Some("reconcile"), Method::POST) => {
                    let (principal, _) =
                        match authorize_project_route(state, method, uri, headers, project_ref)
                            .await
                        {
                            Ok(pair) => pair,
                            Err(resp) => return Some(resp),
                        };
                    promote_reconcile_handler(
                        state,
                        project_ref.to_owned(),
                        application_id,
                        environment_id,
                        mutation_id.to_owned(),
                        principal,
                        body,
                    )
                    .await
                }
                _ => return None,
            }
        }
        _ => return None,
    };
    Some(response)
}

pub async fn deployment_protocol(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, environment_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if let Err(resp) = validate_environment_scope(&project_ref, "protocol", &environment_id) {
        let _ = resp;
        return app_error(
            StatusCode::BAD_REQUEST,
            "PROJECT_DEPLOYMENT_REQUEST_INVALID",
            "Invalid deployment request",
        );
    }
    let mut response = Json(json!({
        "protocol": "supacloud.project-deployment.v1",
        "project_ref": project_ref,
        "environment_id": environment_id,
    }))
    .into_response();
    response
        .headers_mut()
        .insert("cache-control", "no-store".parse().unwrap());
    response
}
