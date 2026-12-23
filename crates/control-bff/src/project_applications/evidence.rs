use super::*;

pub(super) async fn runtime_handler(
    state: &ControlBffState,
    project_ref: String,
    application_id: String,
    environment_id: String,
) -> Response {
    if let Err(resp) = validate_environment_scope(&project_ref, &application_id, &environment_id) {
        return resp;
    }
    let current =
        match read_active_record(state, &project_ref, &application_id, &environment_id).await {
            Ok(Some(active)) => active,
            Ok(None) => {
                return Json(json!({
                    "project_ref": project_ref,
                    "application_id": application_id,
                    "environment_id": environment_id,
                    "readiness": Value::Null,
                }))
                .into_response();
            }
            Err(resp) => return resp,
        };
    let Some(runtime) = current.get("runtime").cloned() else {
        return app_error(
            StatusCode::CONFLICT,
            "APPLICATION_ACTIVE_INVALID",
            "Active application runtime is invalid",
        );
    };
    let readiness = match opsd_rpc(
        state,
        "application.readiness_inspect",
        json!({ "input": runtime }),
    )
    .await
    {
        Ok(report) => report,
        Err(resp) => return resp,
    };
    let after =
        match read_active_record(state, &project_ref, &application_id, &environment_id).await {
            Ok(after) => after,
            Err(resp) => return resp,
        };
    if canonical_json(&current) != canonical_json(&after.unwrap_or(Value::Null)) {
        return app_error(
            StatusCode::CONFLICT,
            "APPLICATION_RUNTIME_CHANGED",
            "Application activation changed during observation",
        );
    }
    let mut response = Map::new();
    response.insert("project_ref".to_owned(), json!(project_ref));
    response.insert("application_id".to_owned(), json!(application_id));
    response.insert("environment_id".to_owned(), json!(environment_id));
    if let Some(configuration_id) = current.get("configurationId").and_then(Value::as_str) {
        response.insert("configuration_id".to_owned(), json!(configuration_id));
    }
    response.insert("readiness".to_owned(), readiness);
    Json(Value::Object(response)).into_response()
}

pub(super) async fn evidence_handler(
    state: &ControlBffState,
    project_ref: String,
    application_id: String,
    environment_id: String,
) -> Response {
    if let Err(resp) = validate_environment_scope(&project_ref, &application_id, &environment_id) {
        return resp;
    }
    let evidence = match opsd_rpc(
        state,
        "application.evidence_read",
        json!({
            "projectRef": project_ref,
            "applicationId": application_id,
            "environmentId": environment_id,
        }),
    )
    .await
    {
        Ok(evidence) => evidence,
        Err(resp) => return resp,
    };
    Json(json!({
        "project_ref": project_ref,
        "application_id": application_id,
        "environment_id": environment_id,
        "evidence": evidence,
    }))
    .into_response()
}

pub(super) fn is_iso_millis_date(value: &str) -> bool {
    if value.len() != 24 {
        return false;
    }
    let bytes = value.as_bytes();
    if bytes[4] != b'-'
        || bytes[7] != b'-'
        || bytes[10] != b'T'
        || bytes[13] != b':'
        || bytes[16] != b':'
        || bytes[19] != b'.'
        || bytes[23] != b'Z'
    {
        return false;
    }
    if !value.bytes().enumerate().all(|(index, byte)| {
        matches!(index, 4 | 7 | 10 | 13 | 16 | 19 | 23) || byte.is_ascii_digit()
    }) {
        return false;
    }
    state::valid_history_timestamp(&format!("{}.000000Z", &value[..19]))
}

pub(super) fn closed_keys(object: &Map<String, Value>, keys: &[&str]) -> bool {
    object.len() == keys.len() && keys.iter().all(|key| object.contains_key(*key))
}

pub(super) fn is_status(value: &Value) -> bool {
    matches!(
        value.as_str(),
        Some("confirmed") | Some("failed") | Some("unknown")
    )
}

pub(super) fn sha256_or_null(value: &Value) -> bool {
    value.is_null() || value.as_str().is_some_and(valid_sha256)
}

pub(super) fn uuid_or_null(value: &Value) -> bool {
    value.is_null() || value.as_str().is_some_and(valid_uuid_v4)
}

pub(super) fn iso_or_null(value: &Value) -> bool {
    value.is_null() || value.as_str().is_some_and(is_iso_millis_date)
}

pub(super) fn bounded_string(value: &Value, min: usize, max: usize) -> bool {
    value
        .as_str()
        .is_some_and(|text| text.len() >= min && text.len() <= max)
}

pub(super) fn valid_deployment_evidence(evidence: &Value) -> bool {
    let Some(root) = evidence.as_object() else {
        return false;
    };
    if !closed_keys(
        root,
        &[
            "schema",
            "status",
            "recorded_at",
            "scope",
            "source",
            "database",
            "components",
            "activation",
            "health",
            "rollback",
            "notes",
        ],
    ) {
        return false;
    }
    if root.get("schema").and_then(Value::as_str) != Some("supacloud.deployment-evidence.v1")
        || !matches!(
            root.get("status").and_then(Value::as_str),
            Some("confirmed") | Some("failed") | Some("unknown") | Some("incomplete")
        )
        || !root
            .get("recorded_at")
            .and_then(Value::as_str)
            .is_some_and(is_iso_millis_date)
    {
        return false;
    }
    let Some(scope) = root.get("scope").and_then(Value::as_object) else {
        return false;
    };
    if !closed_keys(scope, &["project_ref", "application_id", "environment_id"])
        || !scope
            .get("project_ref")
            .and_then(Value::as_str)
            .is_some_and(valid_project_ref)
        || !scope
            .get("application_id")
            .and_then(Value::as_str)
            .is_some_and(valid_application_id)
        || !scope
            .get("environment_id")
            .and_then(Value::as_str)
            .is_some_and(valid_application_id)
    {
        return false;
    }
    let Some(source) = root.get("source").and_then(Value::as_object) else {
        return false;
    };
    let commit_ok = match source.get("commit_sha") {
        Some(Value::Null) => true,
        Some(Value::String(value)) => {
            (7..=64).contains(&value.len())
                && value
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        }
        _ => false,
    };
    let contract_ok = match source.get("contract_schema") {
        Some(Value::Null) => true,
        Some(Value::String(value)) => {
            !value.is_empty() && value.len() <= 128 && !has_control_chars(value)
        }
        _ => false,
    };
    if !closed_keys(
        source,
        &[
            "commit_sha",
            "manifest_sha256",
            "contract_schema",
            "environment_binding_version",
        ],
    ) || !commit_ok
        || !source
            .get("manifest_sha256")
            .and_then(Value::as_str)
            .is_some_and(valid_sha256)
        || !contract_ok
        || !source
            .get("environment_binding_version")
            .is_some_and(sha256_or_null)
    {
        return false;
    }
    let Some(database) = root.get("database").and_then(Value::as_object) else {
        return false;
    };
    if !closed_keys(
        database,
        &[
            "provider",
            "version",
            "topology",
            "migration",
            "backup",
            "recovery",
        ],
    ) || !database
        .get("provider")
        .and_then(Value::as_str)
        .is_some_and(|provider| {
            (1..=64).contains(&provider.len())
                && provider.as_bytes()[0].is_ascii_lowercase()
                && provider.bytes().all(|byte| {
                    byte.is_ascii_lowercase()
                        || byte.is_ascii_digit()
                        || matches!(byte, b'_' | b'.' | b'-')
                })
        })
        || !database
            .get("version")
            .and_then(Value::as_str)
            .is_some_and(|version| (1..=64).contains(&version.len()) && !has_control_chars(version))
        || !matches!(
            database.get("topology").and_then(Value::as_str),
            Some("single-node") | Some("distributed")
        )
    {
        return false;
    }
    let Some(migration) = database.get("migration").and_then(Value::as_object) else {
        return false;
    };
    if !closed_keys(migration, &["status", "inventory_sha256", "compatibility"])
        || !migration.get("status").is_some_and(is_status)
        || !migration
            .get("inventory_sha256")
            .is_some_and(sha256_or_null)
        || !matches!(
            migration.get("compatibility").and_then(Value::as_str),
            Some("verified") | Some("not-proven") | Some("failed")
        )
    {
        return false;
    }
    let Some(backup) = database.get("backup").and_then(Value::as_object) else {
        return false;
    };
    if !closed_keys(
        backup,
        &["status", "latest_success_at", "freshness_seconds"],
    ) || !backup.get("status").is_some_and(is_status)
        || !backup.get("latest_success_at").is_some_and(iso_or_null)
        || !backup
            .get("freshness_seconds")
            .is_some_and(|value| value.is_null() || value.as_u64().is_some())
    {
        return false;
    }
    let Some(recovery) = database.get("recovery").and_then(Value::as_object) else {
        return false;
    };
    if !closed_keys(
        recovery,
        &["status", "drill_id", "rpo_seconds", "rto_seconds"],
    ) || !recovery.get("status").is_some_and(is_status)
        || !recovery
            .get("drill_id")
            .is_some_and(|value| value.is_null() || bounded_string(value, 1, 128))
        || !recovery
            .get("rpo_seconds")
            .is_some_and(|value| value.is_null() || value.as_u64().is_some())
        || !recovery
            .get("rto_seconds")
            .is_some_and(|value| value.is_null() || value.as_u64().is_some())
    {
        return false;
    }
    let Some(components) = root.get("components").and_then(Value::as_array) else {
        return false;
    };
    if components.is_empty() || components.len() > 32 {
        return false;
    }
    let mut component_names = BTreeSet::new();
    for component in components {
        let Some(component) = component.as_object() else {
            return false;
        };
        let Some(name) = component.get("name").and_then(Value::as_str) else {
            return false;
        };
        if !closed_keys(
            component,
            &["name", "version", "status", "health_check", "checked_at"],
        ) || !matches!(
            name,
            "management-api"
                | "web-console"
                | "edge-runtime"
                | "worker"
                | "postgres"
                | "postrust"
                | "gotrue"
                | "storage"
                | "realtime"
        ) || !component_names.insert(name.to_owned())
            || !component
                .get("version")
                .is_some_and(|value| value.is_null() || bounded_string(value, 1, 128))
            || !component.get("status").is_some_and(is_status)
            || !component
                .get("health_check")
                .is_some_and(|value| value.is_null() || bounded_string(value, 1, 256))
            || !component.get("checked_at").is_some_and(iso_or_null)
        {
            return false;
        }
    }
    let Some(activation) = root.get("activation").and_then(Value::as_object) else {
        return false;
    };
    if !closed_keys(
        activation,
        &["release_id", "configuration_id", "activation_id"],
    ) || !activation
        .get("release_id")
        .and_then(Value::as_str)
        .is_some_and(valid_sha256)
        || !activation
            .get("configuration_id")
            .and_then(Value::as_str)
            .is_some_and(valid_uuid_v4)
        || !activation
            .get("activation_id")
            .and_then(Value::as_str)
            .is_some_and(valid_uuid_v4)
    {
        return false;
    }
    let Some(health) = root.get("health").and_then(Value::as_object) else {
        return false;
    };
    if !closed_keys(health, &["status", "checked_at", "authenticated_smoke"])
        || !health.get("status").is_some_and(is_status)
        || !health.get("checked_at").is_some_and(iso_or_null)
        || !health.get("authenticated_smoke").is_some_and(is_status)
    {
        return false;
    }
    let Some(rollback) = root.get("rollback").and_then(Value::as_object) else {
        return false;
    };
    if !closed_keys(
        rollback,
        &["release_id", "configuration_id", "status", "result"],
    ) || !rollback.get("release_id").is_some_and(sha256_or_null)
        || !rollback.get("configuration_id").is_some_and(uuid_or_null)
        || !matches!(
            rollback.get("status").and_then(Value::as_str),
            Some("ready") | Some("not-ready") | Some("unknown")
        )
        || !rollback
            .get("result")
            .is_some_and(|value| value.is_null() || is_status(value))
    {
        return false;
    }
    let Some(notes) = root.get("notes").and_then(Value::as_array) else {
        return false;
    };
    if notes.len() > 32
        || notes.iter().any(|note| {
            !bounded_string(note, 1, 512) || note.as_str().is_some_and(has_control_chars)
        })
    {
        return false;
    }
    let mut statuses: Vec<&str> = vec![
        migration
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or(""),
        backup.get("status").and_then(Value::as_str).unwrap_or(""),
        recovery.get("status").and_then(Value::as_str).unwrap_or(""),
        health.get("status").and_then(Value::as_str).unwrap_or(""),
        health
            .get("authenticated_smoke")
            .and_then(Value::as_str)
            .unwrap_or(""),
    ];
    for component in components {
        statuses.push(
            component
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or(""),
        );
    }
    if let Some(result) = rollback.get("result").and_then(Value::as_str) {
        statuses.push(result);
    }
    let derived = if statuses.contains(&"failed") {
        "failed"
    } else if statuses.contains(&"unknown") {
        "unknown"
    } else if migration.get("compatibility").and_then(Value::as_str) != Some("verified")
        || rollback.get("status").and_then(Value::as_str) != Some("ready")
        || components.iter().any(|component| {
            component.get("health_check").is_some_and(Value::is_null)
                || component.get("checked_at").is_some_and(Value::is_null)
        })
        || health.get("checked_at").is_some_and(Value::is_null)
        || health.get("authenticated_smoke").and_then(Value::as_str) != Some("confirmed")
        || recovery.get("status").and_then(Value::as_str) != Some("confirmed")
        || recovery.get("drill_id").is_some_and(Value::is_null)
        || recovery.get("rpo_seconds").is_some_and(Value::is_null)
        || recovery.get("rto_seconds").is_some_and(Value::is_null)
    {
        "incomplete"
    } else {
        "confirmed"
    };
    root.get("status").and_then(Value::as_str) == Some(derived)
}

pub(super) async fn put_evidence_handler(
    state: &ControlBffState,
    project_ref: String,
    application_id: String,
    environment_id: String,
    body: Bytes,
) -> Response {
    if let Err(resp) = validate_environment_scope(&project_ref, &application_id, &environment_id) {
        return resp;
    }
    let evidence: Value = match serde_json::from_slice(&body) {
        Ok(value @ Value::Object(_)) => value,
        _ => {
            return app_error(
                StatusCode::BAD_REQUEST,
                "APPLICATION_DEPLOYMENT_EVIDENCE_INVALID",
                "Invalid deployment evidence",
            )
        }
    };
    let scope = evidence.get("scope").and_then(Value::as_object);
    let matches_scope = scope.is_some_and(|scope| {
        scope.get("project_ref").and_then(Value::as_str) == Some(project_ref.as_str())
            && scope.get("application_id").and_then(Value::as_str) == Some(application_id.as_str())
            && scope.get("environment_id").and_then(Value::as_str) == Some(environment_id.as_str())
    });
    if !matches_scope {
        return app_error(
            StatusCode::CONFLICT,
            "APPLICATION_DEPLOYMENT_EVIDENCE_SCOPE_MISMATCH",
            "Evidence scope does not match the route",
        );
    }
    if !valid_deployment_evidence(&evidence) {
        return app_error(
            StatusCode::BAD_REQUEST,
            "APPLICATION_DEPLOYMENT_EVIDENCE_INVALID",
            "Invalid deployment evidence",
        );
    }
    let written = match opsd_rpc(
        state,
        "application.evidence_write",
        json!({ "evidence": evidence }),
    )
    .await
    {
        Ok(written) => written,
        Err(resp) => return resp,
    };
    Json(json!({
        "project_ref": project_ref,
        "application_id": application_id,
        "environment_id": environment_id,
        "evidence": written,
    }))
    .into_response()
}
