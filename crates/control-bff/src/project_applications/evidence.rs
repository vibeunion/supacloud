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

const MAX_RECEIPT_BYTES: u64 = 256 * 1024;
const DEFAULT_MAX_BACKUP_AGE_SECONDS: i64 = 86_400;

fn read_bounded_json_file(path: &std::path::Path) -> Option<Value> {
    let meta = fs::symlink_metadata(path).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > MAX_RECEIPT_BYTES {
        return None;
    }
    let bytes = fs::read(path).ok()?;
    serde_json::from_slice::<Value>(&bytes).ok()
}

fn configured_database_provider() -> String {
    std::env::var("SUPACLOUD_DATABASE_PROVIDER")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| {
            !s.is_empty()
                && s.len() <= 64
                && s.as_bytes()[0].is_ascii_lowercase()
                && s.bytes().all(|b| {
                    b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'.' | b'-')
                })
        })
        .unwrap_or_else(|| "postgresql".to_owned())
}

fn configured_database_topology() -> &'static str {
    if std::env::var("SUPACLOUD_DATABASE_TOPOLOGY")
        .ok()
        .as_deref()
        .map(str::trim)
        == Some("distributed")
    {
        "distributed"
    } else {
        "single-node"
    }
}

fn configured_max_backup_age_seconds() -> i64 {
    std::env::var("SUPACLOUD_MAX_BACKUP_AGE_SECONDS")
        .ok()
        .and_then(|s| s.trim().parse::<i64>().ok())
        .filter(|v| *v > 0)
        .unwrap_or(DEFAULT_MAX_BACKUP_AGE_SECONDS)
}

fn configured_project_backups_dir() -> PathBuf {
    std::env::var("SUPACLOUD_PROJECT_BACKUPS_DIR")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty() && s.starts_with('/') && !s.split('/').any(|seg| seg == ".."))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/var/lib/supacloud/backups/projects"))
}

fn parse_epoch_seconds_from_timestamp(value: &Value) -> Option<i64> {
    match value {
        Value::Number(num) => num.as_i64().filter(|v| *v > 0),
        Value::String(raw) => raw
            .trim()
            .parse::<jiff::Timestamp>()
            .ok()
            .map(jiff::Timestamp::as_second),
        _ => None,
    }
}

fn epoch_seconds_to_iso_ms(epoch_sec: i64) -> String {
    let ms = u64::try_from(epoch_sec.max(0))
        .unwrap_or(0)
        .saturating_mul(1000);
    supacloud_runtime_core::security::format_iso8601_utc_ms(ms)
}

pub(super) fn evaluate_backup_evidence_from_entries(
    entries: &[Value],
    readiness_doc: Option<&Value>,
    existing_backup: Option<&Value>,
    same_activation: bool,
    now_sec: i64,
    max_age_secs: i64,
) -> Value {
    let mut latest_success_sec: Option<i64> = None;
    let mut saw_failed = false;

    for entry in entries {
        let status = entry
            .get("status")
            .and_then(Value::as_str)
            .map(|s| s.to_ascii_lowercase());
        let is_completed_status = matches!(
            status.as_deref(),
            Some("completed" | "ready" | "confirmed" | "succeeded")
        );
        let is_failed_status = matches!(status.as_deref(), Some("failed" | "error"));
        let stop_sec = entry
            .pointer("/timestamp/stop")
            .and_then(parse_epoch_seconds_from_timestamp)
            .or_else(|| {
                entry
                    .get("completed_at")
                    .and_then(parse_epoch_seconds_from_timestamp)
            })
            .or_else(|| {
                entry
                    .get("latest_success_at")
                    .and_then(parse_epoch_seconds_from_timestamp)
            })
            .or_else(|| {
                entry
                    .get("created_at")
                    .and_then(parse_epoch_seconds_from_timestamp)
            });
        let has_positive_size = entry
            .get("size")
            .and_then(Value::as_u64)
            .is_some_and(|s| s > 0);
        if is_completed_status
            || (entry
                .pointer("/timestamp/stop")
                .and_then(Value::as_i64)
                .is_some_and(|v| v > 0)
                && has_positive_size)
        {
            if let Some(sec) = stop_sec {
                latest_success_sec =
                    Some(latest_success_sec.map_or(sec, |current| current.max(sec)));
            }
        } else if is_failed_status {
            saw_failed = true;
        }
    }

    if let Some(doc) = readiness_doc {
        let doc_ready = doc.get("schema").and_then(Value::as_str)
            == Some("supacloud.backup-readiness.v1")
            && doc.get("status").and_then(Value::as_str) == Some("ready");
        if doc_ready {
            if let Some(stop_sec) = doc
                .pointer("/latest_completed_backup/timestamp/stop")
                .and_then(parse_epoch_seconds_from_timestamp)
            {
                latest_success_sec =
                    Some(latest_success_sec.map_or(stop_sec, |current| current.max(stop_sec)));
            }
        } else if doc.get("status").and_then(Value::as_str) == Some("failed") {
            saw_failed = true;
        }
    }

    if let Some(sec) = latest_success_sec {
        let freshness = now_sec.saturating_sub(sec).max(0);
        let iso = epoch_seconds_to_iso_ms(sec);
        return json!({
            "status": if freshness <= max_age_secs { "confirmed" } else { "failed" },
            "latest_success_at": iso,
            "freshness_seconds": freshness,
        });
    }
    if saw_failed {
        return json!({
            "status": "failed",
            "latest_success_at": Value::Null,
            "freshness_seconds": Value::Null,
        });
    }
    if same_activation {
        if let Some(existing) = existing_backup {
            if existing.get("status").and_then(Value::as_str) == Some("confirmed") {
                if let Some(sec) = existing
                    .get("latest_success_at")
                    .and_then(parse_epoch_seconds_from_timestamp)
                {
                    let freshness = now_sec.saturating_sub(sec).max(0);
                    if freshness <= max_age_secs {
                        return json!({
                            "status": "confirmed",
                            "latest_success_at": epoch_seconds_to_iso_ms(sec),
                            "freshness_seconds": freshness,
                        });
                    }
                }
            }
        }
    }
    json!({
        "status": "unknown",
        "latest_success_at": Value::Null,
        "freshness_seconds": Value::Null,
    })
}

pub(super) fn parse_recovery_receipt_value(doc: &Value, project_ref: &str) -> Option<Value> {
    let obj = doc.as_object()?;
    if let Some(ref_val) = obj.get("project_ref").and_then(Value::as_str) {
        if ref_val != project_ref {
            return None;
        }
    }
    if obj.get("schema").and_then(Value::as_str) == Some("supacloud.production-gate-receipt.v1") {
        if obj.get("gate").and_then(Value::as_str) != Some("gate4")
            || obj.get("passed").and_then(Value::as_bool) != Some(true)
        {
            return None;
        }
        let rpo = obj
            .get("rpo_seconds")
            .and_then(Value::as_i64)
            .filter(|v| *v >= 0)?;
        let rto = obj
            .get("rto_seconds")
            .and_then(Value::as_i64)
            .filter(|v| *v >= 0)?;
        let drill_id = doc
            .pointer("/metadata/drill_id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && s.len() <= 128 && !has_control_chars(s))
            .map(str::to_owned)
            .unwrap_or_else(|| {
                let ts = obj
                    .get("completed_at_epoch_seconds")
                    .and_then(Value::as_i64)
                    .unwrap_or(0);
                format!("gate4-{ts}")
            });
        return Some(json!({
            "status": "confirmed",
            "drill_id": drill_id,
            "rpo_seconds": rpo,
            "rto_seconds": rto,
        }));
    }
    let status = obj.get("status").and_then(Value::as_str)?;
    let normalized = match status {
        "confirmed" | "passed" | "succeeded" => "confirmed",
        "failed" => "failed",
        _ => return None,
    };
    let drill_id = obj
        .get("drill_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && s.len() <= 128 && !has_control_chars(s));
    let rpo = obj
        .get("rpo_seconds")
        .and_then(Value::as_i64)
        .filter(|v| *v >= 0);
    let rto = obj
        .get("rto_seconds")
        .and_then(Value::as_i64)
        .filter(|v| *v >= 0);
    if normalized == "confirmed" && (drill_id.is_none() || rpo.is_none() || rto.is_none()) {
        return None;
    }
    Some(json!({
        "status": normalized,
        "drill_id": drill_id.map(Value::from).unwrap_or(Value::Null),
        "rpo_seconds": rpo.map(Value::from).unwrap_or(Value::Null),
        "rto_seconds": rto.map(Value::from).unwrap_or(Value::Null),
    }))
}

fn observe_recovery_evidence(project_ref: &str, existing_evidence: Option<&Value>) -> Value {
    let project_receipt_path = configured_project_backups_dir()
        .join(project_ref)
        .join("recovery-drill.json");
    if let Some(doc) = read_bounded_json_file(&project_receipt_path) {
        if let Some(parsed) = parse_recovery_receipt_value(&doc, project_ref) {
            return parsed;
        }
    }
    if let Ok(path_raw) = std::env::var("SUPACLOUD_RESTORE_DRILL_RECEIPT_PATH") {
        let trimmed = path_raw.trim();
        if !trimmed.is_empty() {
            if let Some(doc) = read_bounded_json_file(std::path::Path::new(trimmed)) {
                if let Some(parsed) = parse_recovery_receipt_value(&doc, project_ref) {
                    return parsed;
                }
            }
        }
    }
    if let Some(existing) = existing_evidence {
        if existing.pointer("/scope/project_ref").and_then(Value::as_str) == Some(project_ref) {
            if let Some(recovery) = existing.pointer("/database/recovery") {
                let confirmed = recovery.get("status").and_then(Value::as_str) == Some("confirmed");
                let has_drill = recovery
                    .get("drill_id")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.is_empty() && s.len() <= 128 && !has_control_chars(s));
                let has_rpo = recovery
                    .get("rpo_seconds")
                    .and_then(Value::as_i64)
                    .is_some_and(|v| v >= 0);
                let has_rto = recovery
                    .get("rto_seconds")
                    .and_then(Value::as_i64)
                    .is_some_and(|v| v >= 0);
                if confirmed && has_drill && has_rpo && has_rto {
                    return recovery.clone();
                }
            }
        }
    }
    json!({
        "status": "unknown",
        "drill_id": Value::Null,
        "rpo_seconds": Value::Null,
        "rto_seconds": Value::Null,
    })
}

async fn observe_database_version(state: &ControlBffState, project_ref: &str) -> String {
    let client = match resolve_tenant_client(state, project_ref).await {
        Ok(client) => Some(client),
        Err(_) => meta_client(state).await.ok(),
    };
    let Some(client) = client else {
        return "unknown".to_owned();
    };
    let Ok(row) = client
        .query_one("SELECT current_setting('server_version')", &[])
        .await
    else {
        return "unknown".to_owned();
    };
    let raw: String = row.get(0);
    let token = raw.split_whitespace().next().unwrap_or("").trim();
    if !token.is_empty() && token.len() <= 64 && !has_control_chars(token) {
        token.to_owned()
    } else {
        "unknown".to_owned()
    }
}

async fn observe_contract_schema(
    state: &ControlBffState,
    project_ref: &str,
    application_id: &str,
    release_id: &str,
) -> Value {
    let Ok(archive) = opsd_rpc(
        state,
        "application.read_archive",
        json!({
            "projectRef": project_ref,
            "applicationId": application_id,
            "releaseId": release_id,
        }),
    )
    .await
    else {
        return Value::Null;
    };
    let Some(objects) = archive.get("objects").and_then(Value::as_array) else {
        return Value::Null;
    };
    for obj in objects {
        let Some(b64) = obj
            .pointer("/filesBase64/bundle~1application-development.json")
            .and_then(Value::as_str)
        else {
            continue;
        };
        let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(b64.as_bytes()) else {
            continue;
        };
        let Ok(parsed) = serde_json::from_slice::<Value>(&bytes) else {
            continue;
        };
        if parsed.get("schema").and_then(Value::as_str)
            == Some("supacloud.application-development.v1")
        {
            return json!("supacloud.application-development.v1");
        }
    }
    Value::Null
}

async fn observe_preview_smoke_confirmed(
    state: &ControlBffState,
    project_ref: &str,
    application_id: &str,
    environment_id: &str,
    active_release_id: &str,
    active_manifest_sha256: &str,
) -> bool {
    let Ok(Value::Array(previews)) = opsd_rpc(
        state,
        "application.preview_list",
        json!({
            "projectRef": project_ref,
            "applicationId": application_id,
            "environmentId": environment_id,
        }),
    )
    .await
    else {
        return false;
    };
    for preview in previews {
        if preview.get("status").and_then(Value::as_str) != Some("ready") {
            continue;
        }
        let smoke_ready = preview
            .pointer("/resources/smoke_test/status")
            .and_then(Value::as_str)
            == Some("ready");
        let no_failures = preview
            .pointer("/resources/smoke_test/failed")
            .and_then(Value::as_array)
            .is_some_and(Vec::is_empty);
        if !smoke_ready || !no_failures {
            continue;
        }
        let preview_release_id = preview
            .get("release_id")
            .and_then(Value::as_str)
            .unwrap_or("");
        if preview_release_id == active_release_id {
            return true;
        }
        let Some(branch_ref) = preview
            .pointer("/resources/database_branch/branch_ref")
            .and_then(Value::as_str)
        else {
            continue;
        };
        if preview_release_id.is_empty() {
            continue;
        }
        if let Ok(branch_release) = opsd_rpc(
            state,
            "application.read_release",
            json!({
                "projectRef": branch_ref,
                "applicationId": application_id,
                "releaseId": preview_release_id,
            }),
        )
        .await
        {
            if branch_release.get("manifest_sha256").and_then(Value::as_str)
                == Some(active_manifest_sha256)
            {
                return true;
            }
        }
    }
    false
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

    let existing_evidence: Option<Value> = opsd_rpc(
        state,
        "application.evidence_read",
        json!({
            "projectRef": project_ref,
            "applicationId": application_id,
            "environmentId": environment_id,
        }),
    )
    .await
    .ok()
    .filter(|val| !val.is_null() && valid_deployment_evidence(val));
    let same_activation = existing_evidence.as_ref().is_some_and(|ev| {
        ev.pointer("/activation/release_id").and_then(Value::as_str) == Some(release_id.as_str())
            && ev
                .pointer("/activation/configuration_id")
                .and_then(Value::as_str)
                == Some(configuration_id.as_str())
            && ev
                .pointer("/activation/activation_id")
                .and_then(Value::as_str)
                == Some(activation_id.as_str())
    });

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

    let commit_sha = existing_evidence
        .as_ref()
        .filter(|ev| {
            ev.pointer("/activation/release_id").and_then(Value::as_str)
                == Some(release_id.as_str())
                && ev
                    .pointer("/source/manifest_sha256")
                    .and_then(Value::as_str)
                    == Some(manifest_sha256.as_str())
        })
        .and_then(|ev| ev.pointer("/source/commit_sha").cloned())
        .unwrap_or(Value::Null);
    let contract_schema =
        observe_contract_schema(state, project_ref, application_id, &release_id).await;
    let db_provider = configured_database_provider();
    let db_topology = configured_database_topology();
    let db_version = observe_database_version(state, project_ref).await;

    let backup_entries = crate::orgs_and_projects::load_project_backup_entries(project_ref);
    let backup_readiness_doc = std::env::var("SUPACLOUD_BACKUP_READINESS_PATH")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .and_then(|p| read_bounded_json_file(std::path::Path::new(&p)));
    let now_sec = jiff::Timestamp::now().as_second();
    let backup_evidence = evaluate_backup_evidence_from_entries(
        &backup_entries,
        backup_readiness_doc.as_ref(),
        existing_evidence
            .as_ref()
            .and_then(|ev| ev.pointer("/database/backup")),
        same_activation,
        now_sec,
        configured_max_backup_age_seconds(),
    );
    let recovery_evidence = observe_recovery_evidence(project_ref, existing_evidence.as_ref());

    let rollback_evidence =
        match state::inspect_verified_rollback_target(state, project_ref, &current).await {
            Ok((_, Some(prev))) => {
                let preserved_result = existing_evidence
                    .as_ref()
                    .filter(|_| same_activation)
                    .and_then(|ev| ev.pointer("/rollback/result").cloned())
                    .unwrap_or(Value::Null);
                json!({
                    "release_id": prev.get("release_id").cloned().unwrap_or(Value::Null),
                    "configuration_id": prev.get("configuration_id").cloned().unwrap_or(Value::Null),
                    "status": "ready",
                    "result": preserved_result,
                })
            }
            Ok((_, None)) => {
                let preserved = existing_evidence
                    .as_ref()
                    .filter(|_| same_activation)
                    .and_then(|ev| ev.get("rollback"))
                    .filter(|rb| rb.get("status").and_then(Value::as_str) == Some("ready"));
                if let Some(rb) = preserved {
                    rb.clone()
                } else {
                    json!({
                        "release_id": Value::Null,
                        "configuration_id": Value::Null,
                        "status": "not-ready",
                        "result": Value::Null,
                    })
                }
            }
            Err(_) => json!({
                "release_id": Value::Null,
                "configuration_id": Value::Null,
                "status": "unknown",
                "result": Value::Null,
            }),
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

    let preview_smoke_confirmed = observe_preview_smoke_confirmed(
        state,
        project_ref,
        application_id,
        environment_id,
        &release_id,
        &manifest_sha256,
    )
    .await;
    let authenticated_smoke = if preview_smoke_confirmed {
        "confirmed"
    } else if same_activation {
        match existing_evidence
            .as_ref()
            .and_then(|ev| ev.pointer("/health/authenticated_smoke"))
            .and_then(Value::as_str)
        {
            Some("confirmed") => "confirmed",
            Some("failed") => "failed",
            _ => "unknown",
        }
    } else {
        "unknown"
    };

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
            "commit_sha": commit_sha,
            "manifest_sha256": manifest_sha256,
            "contract_schema": contract_schema,
            "environment_binding_version": env_binding_version,
        },
        "database": {
            "provider": db_provider,
            "version": db_version,
            "topology": db_topology,
            "migration": migration_evidence,
            "backup": backup_evidence,
            "recovery": recovery_evidence,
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
            "authenticated_smoke": authenticated_smoke,
        },
        "rollback": rollback_evidence,
        "notes": [
            "Observed from active runtime readiness, release archive metadata, migration ledger, backup inventory, recovery drill receipts, activation journal, and preview smoke receipts.",
            "Missing or stale independent checks remain unknown or incomplete rather than passing automatically.",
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
