use super::routes::invalid_application_request;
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
    let derived = match derive_deployment_evidence_status(evidence) {
        Some(status) => status,
        None => return false,
    };
    root.get("status").and_then(Value::as_str) == Some(derived)
}

pub(super) fn derive_deployment_evidence_status(evidence: &Value) -> Option<&'static str> {
    let root = evidence.as_object()?;
    let database = root.get("database")?.as_object()?;
    let migration = database.get("migration")?.as_object()?;
    let backup = database.get("backup")?.as_object()?;
    let recovery = database.get("recovery")?.as_object()?;
    let components = root.get("components")?.as_array()?;
    let health = root.get("health")?.as_object()?;
    let rollback = root.get("rollback")?.as_object()?;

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
    Some(derived)
}

pub(crate) async fn observe_deployment_evidence(
    state: &ControlBffState,
    project_ref: &str,
    application_id: &str,
    environment_id: &str,
) -> Result<Option<Value>, Response> {
    let Some(current) =
        read_active_record(state, project_ref, application_id, environment_id).await?
    else {
        return Ok(None);
    };
    let Some(runtime) = current.get("runtime").cloned() else {
        return Err(app_error(
            StatusCode::CONFLICT,
            "APPLICATION_ACTIVE_INVALID",
            "Active application runtime is invalid",
        ));
    };
    let Some(activation_id) = runtime
        .get("activationId")
        .and_then(Value::as_str)
        .filter(|id| valid_uuid_v4(id))
        .map(str::to_owned)
    else {
        return Err(app_error(
            StatusCode::CONFLICT,
            "APPLICATION_ACTIVE_INVALID",
            "Active application activation_id is invalid",
        ));
    };
    let Some(release_id) = runtime
        .pointer("/release/release_id")
        .and_then(Value::as_str)
        .filter(|id| valid_sha256(id))
        .map(str::to_owned)
    else {
        return Err(app_error(
            StatusCode::CONFLICT,
            "APPLICATION_ACTIVE_INVALID",
            "Active application release_id is invalid",
        ));
    };
    let configuration_id = match current.get("configurationId") {
        None | Some(Value::Null) => "00000000-0000-4000-8000-000000000000".to_owned(),
        Some(Value::String(cid)) if valid_uuid_v4(cid) => cid.clone(),
        _ => {
            return Err(app_error(
                StatusCode::CONFLICT,
                "APPLICATION_ACTIVE_INVALID",
                "Active application configurationId is invalid",
            ))
        }
    };
    let env_binding_version = match current.get("configurationDigest") {
        Some(Value::String(digest)) if valid_sha256(digest) => Value::String(digest.clone()),
        _ => Value::Null,
    };

    let release = opsd_rpc(
        state,
        "application.read_release",
        json!({
            "projectRef": project_ref,
            "applicationId": application_id,
            "releaseId": release_id,
        }),
    )
    .await?;
    if release.get("project_ref").and_then(Value::as_str) != Some(project_ref)
        || release.get("application_id").and_then(Value::as_str) != Some(application_id)
        || release.get("release_id").and_then(Value::as_str) != Some(release_id.as_str())
    {
        return Err(app_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_RELEASE_INVALID",
            "Application release identity mismatch",
        ));
    }
    let Some(manifest_sha256) = release
        .get("manifest_sha256")
        .and_then(Value::as_str)
        .filter(|sha| valid_sha256(sha))
        .map(str::to_owned)
    else {
        return Err(app_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_RELEASE_INVALID",
            "Application release manifest_sha256 is invalid",
        ));
    };
    let Some(release_targets) = release
        .get("targets")
        .and_then(Value::as_array)
        .filter(|arr| !arr.is_empty() && arr.len() <= 32)
    else {
        return Err(app_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_RELEASE_INVALID",
            "Application release targets are invalid",
        ));
    };

    let migration_evidence =
        match inspect_migrations(state, project_ref, application_id, &release_id).await {
            Ok(mig) => {
                let applied = mig
                    .get("project_migrations_applied")
                    .and_then(Value::as_bool)
                    == Some(true);
                let compatible =
                    mig.get("ledger_compatible").and_then(Value::as_bool) == Some(true);
                let inventory_sha = match mig.get("ledger_digest") {
                    Some(Value::String(digest)) if valid_sha256(digest) => {
                        Value::String(digest.clone())
                    }
                    _ => Value::Null,
                };
                json!({
                    "status": if applied { "confirmed" } else { "failed" },
                    "inventory_sha256": inventory_sha,
                    "compatibility": if compatible { "verified" } else { "failed" },
                })
            }
            Err(resp) => {
                if matches!(
                    resp.status(),
                    StatusCode::NOT_FOUND | StatusCode::CONFLICT | StatusCode::BAD_REQUEST
                ) {
                    return Err(resp);
                }
                // Verify release migration archives via opsd still pass integrity checks;
                // only degrade to unknown when the tenant database ledger itself is unreachable.
                let _ = state::read_verified_migration_archives(
                    state,
                    project_ref,
                    application_id,
                    &release_id,
                )
                .await?;
                json!({
                    "status": "unknown",
                    "inventory_sha256": Value::Null,
                    "compatibility": "not-proven",
                })
            }
        };

    let readiness = opsd_rpc(
        state,
        "application.readiness_inspect",
        json!({ "input": runtime }),
    )
    .await?;

    let after = read_active_record(state, project_ref, application_id, environment_id).await?;
    if canonical_json(&current) != canonical_json(&after.unwrap_or(Value::Null)) {
        return Err(app_error(
            StatusCode::CONFLICT,
            "APPLICATION_RUNTIME_CHANGED",
            "Application activation changed during observation",
        ));
    }

    let recorded_at = crate::state::now_utc_iso();
    let readiness_identity_ok = readiness
        .get("project_ref")
        .and_then(Value::as_str)
        .is_none_or(|v| v == project_ref)
        && readiness
            .get("application_id")
            .and_then(Value::as_str)
            .is_none_or(|v| v == application_id)
        && readiness
            .get("environment_id")
            .and_then(Value::as_str)
            .is_none_or(|v| v == environment_id)
        && readiness
            .get("release_id")
            .and_then(Value::as_str)
            .is_none_or(|v| v == release_id)
        && readiness
            .get("activation_id")
            .and_then(Value::as_str)
            .is_none_or(|v| v == activation_id);
    let overall_ready =
        readiness_identity_ok && readiness.get("ready").and_then(Value::as_bool) == Some(true);
    let observed_targets = readiness.get("targets").and_then(Value::as_array);

    let mut seen_components = BTreeSet::new();
    let mut components = Vec::new();
    let mut all_components_ready = true;
    for target in release_targets {
        let target_kind = match target.get("kind").and_then(Value::as_str) {
            Some("http") => "http",
            Some("worker") => "worker",
            _ => {
                return Err(app_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "APPLICATION_RELEASE_INVALID",
                    "Application release target kind is invalid",
                ))
            }
        };
        let comp_name = if target_kind == "http" {
            "edge-runtime"
        } else {
            "worker"
        };
        if !seen_components.insert(comp_name) {
            continue;
        }
        let kind_ready = match observed_targets {
            Some(items) => {
                let matching: Vec<&Value> = items
                    .iter()
                    .filter(|item| item.get("kind").and_then(Value::as_str) == Some(target_kind))
                    .collect();
                if matching.is_empty() {
                    overall_ready
                } else {
                    readiness_identity_ok
                        && matching
                            .iter()
                            .all(|item| item.get("ready").and_then(Value::as_bool) == Some(true))
                }
            }
            None => overall_ready,
        };
        all_components_ready = all_components_ready && kind_ready;
        components.push(json!({
            "name": comp_name,
            "version": Value::Null,
            "status": if kind_ready { "confirmed" } else { "failed" },
            "health_check": "application.readiness_inspect",
            "checked_at": recorded_at,
        }));
    }

    let health_status = if overall_ready && all_components_ready {
        "confirmed"
    } else {
        "failed"
    };
    let mut evidence = json!({
        "schema": "supacloud.deployment-evidence.v1",
        "status": "unknown",
        "recorded_at": recorded_at,
        "scope": {
            "project_ref": project_ref,
            "application_id": application_id,
            "environment_id": environment_id,
        },
        "source": {
            "commit_sha": Value::Null,
            "manifest_sha256": manifest_sha256,
            "contract_schema": Value::Null,
            "environment_binding_version": env_binding_version,
        },
        "database": {
            "provider": "postgresql",
            "version": "unknown",
            "topology": "single-node",
            "migration": migration_evidence,
            "backup": {
                "status": "unknown",
                "latest_success_at": Value::Null,
                "freshness_seconds": Value::Null,
            },
            "recovery": {
                "status": "unknown",
                "drill_id": Value::Null,
                "rpo_seconds": Value::Null,
                "rto_seconds": Value::Null,
            },
        },
        "components": components,
        "activation": {
            "release_id": release_id,
            "configuration_id": configuration_id,
            "activation_id": activation_id,
        },
        "health": {
            "status": health_status,
            "checked_at": recorded_at,
            "authenticated_smoke": "unknown",
        },
        "rollback": {
            "release_id": Value::Null,
            "configuration_id": Value::Null,
            "status": "unknown",
            "result": Value::Null,
        },
        "notes": [
            "Observed from the active runtime, release migration ledger and readiness probes.",
            "Backup, recovery, authenticated smoke and rollback readiness require independent evidence.",
        ],
    });
    let Some(derived_status) = derive_deployment_evidence_status(&evidence) else {
        return Err(app_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "APPLICATION_DEPLOYMENT_EVIDENCE_INVALID",
            "Failed to derive deployment evidence status",
        ));
    };
    evidence["status"] = json!(derived_status);
    if !valid_deployment_evidence(&evidence) {
        return Err(app_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "APPLICATION_DEPLOYMENT_EVIDENCE_INVALID",
            "Observed deployment evidence failed closed validation",
        ));
    }
    Ok(Some(evidence))
}

pub(crate) async fn persist_observed_evidence_best_effort(
    state: &ControlBffState,
    project_ref: &str,
    application_id: &str,
    environment_id: &str,
) {
    // Evidence is a readback artifact: an observer failure must never replay or
    // invalidate an already-committed activation or reconciliation.
    if let Ok(Some(evidence)) =
        observe_deployment_evidence(state, project_ref, application_id, environment_id).await
    {
        let _ = opsd_rpc(
            state,
            "application.evidence_write",
            json!({ "evidence": evidence }),
        )
        .await;
    }
}

pub(super) async fn refresh_evidence_handler(
    state: &ControlBffState,
    project_ref: String,
    application_id: String,
    environment_id: String,
    body: Bytes,
) -> Response {
    if let Err(resp) = validate_environment_scope(&project_ref, &application_id, &environment_id) {
        return resp;
    }
    if !body.is_empty() {
        let Ok(Value::Object(map)) = serde_json::from_slice::<Value>(&body) else {
            return invalid_application_request();
        };
        if !map.is_empty() {
            return invalid_application_request();
        }
    }
    let observed =
        match observe_deployment_evidence(state, &project_ref, &application_id, &environment_id)
            .await
        {
            Ok(Some(evidence)) => evidence,
            Ok(None) => {
                return app_error(
                    StatusCode::CONFLICT,
                    "APPLICATION_DEPLOYMENT_EVIDENCE_RUNTIME_NOT_ACTIVE",
                    "No active application runtime is available for evidence observation",
                )
            }
            Err(resp) => return resp,
        };
    let written = match opsd_rpc(
        state,
        "application.evidence_write",
        json!({ "evidence": observed }),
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
