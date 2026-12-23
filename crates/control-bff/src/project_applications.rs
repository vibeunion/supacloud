//! Application release, configuration, runtime, history, evidence, deploy-plan,
//! blue-green activation, observational recovery, retirement, declarative cutover,
//! and retention pruning REST routes.

use crate::project_migrations::{
    calculate_migration_checksum, read_migration_ledger, resolve_tenant_client, LedgerRow,
};
use crate::runtime_material::materialize_inheritable_application_env;
use crate::state::{authorize_project_route, json_error, ControlBffState};
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::Engine;
use deadpool_postgres::Object;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use uuid::Uuid;

mod activation;
mod allocation;
mod deploy;
mod release;
mod state;

pub use deploy::{create_project_deployment_handler, get_project_deployment_status_handler};

use activation::{
    activate_handler, prune_releases_handler, reconcile_activation_handler,
    retire_activation_handler,
};
use deploy::deploy_application_handler;
use release::{list_releases_handler, read_release_handler, upload_release_handler};
use state::{
    deploy_plan_handler, history_handler, inspect_migrations, rollback_snapshot_handler,
    HistoryQuery,
};

const CONFIGURATION_MAX_BYTES: usize = 256 * 1024;
const UPLOAD_MAX_BYTES: usize = 500 * 1024 * 1024;
const MANIFEST_MAX_BYTES: usize = 1024 * 1024;
const EXPECTED_OBJECTS_MAX_BYTES: usize = 8192;
pub(crate) const RESERVED_ENVIRONMENT_NAMES: &[&str] = &[
    "NODE_ENV",
    "HOST",
    "PORT",
    "SHUTDOWN_TIMEOUT_MS",
    "NODE_OPTIONS",
    "BUN_OPTIONS",
    "SUPACLOUD_PROJECT_REF",
    "SUPACLOUD_APPLICATION_ID",
    "SUPACLOUD_RELEASE_ID",
    "SUPACLOUD_ACTIVATION_ID",
    "SUPACLOUD_ENVIRONMENT_ID",
    "SUPACLOUD_TARGET",
    "SUPACLOUD_OBJECT_ID",
    "SUPACLOUD_WORKER_EXECUTION",
    "SUPACLOUD_WORKER_REPLICA",
    "SUPACLOUD_WORKER_SHARD",
    "WORKER_SUPERVISOR_UDS_PATH",
    "PGDATABASE",
    "PGUSER",
    "PGHOST",
    "PGPORT",
    "PGPASSFILE",
    "PGSERVICE",
    "PGSSLMODE",
];

fn canonical_json(value: &Value) -> String {
    match value {
        Value::Null => "null".to_owned(),
        Value::Bool(b) => if *b { "true" } else { "false" }.to_owned(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => serde_json::to_string(s).unwrap_or_else(|_| "\"\"".to_owned()),
        Value::Array(items) => {
            let parts: Vec<String> = items.iter().map(canonical_json).collect();
            format!("[{}]", parts.join(","))
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let parts: Vec<String> = keys
                .into_iter()
                .map(|key| {
                    let encoded = serde_json::to_string(key).unwrap_or_else(|_| "\"\"".to_owned());
                    format!("{encoded}:{}", canonical_json(&map[key]))
                })
                .collect();
            format!("{{{}}}", parts.join(","))
        }
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

fn stable_sha256(value: &Value) -> String {
    sha256_hex(canonical_json(value).as_bytes())
}

fn valid_project_ref(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 20
        && value
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
}

fn valid_application_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn valid_uuid_v4(value: &str) -> bool {
    value.len() == 36
        && value.as_bytes()[8] == b'-'
        && value.as_bytes()[13] == b'-'
        && value.as_bytes()[18] == b'-'
        && value.as_bytes()[23] == b'-'
        && value.as_bytes()[14] == b'4'
        && matches!(value.as_bytes()[19], b'8' | b'9' | b'a' | b'b')
        && Uuid::parse_str(value)
            .map(|id| id.get_version_num() == 4)
            .unwrap_or(false)
}

fn valid_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn valid_target_name(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 63
        && bytes[0].is_ascii_lowercase()
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

fn valid_var_name(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 128
        && bytes[0].is_ascii_uppercase()
        && bytes
            .iter()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || *b == b'_')
}

fn valid_host(value: &str) -> bool {
    if value.is_empty() || value.len() > 253 || value != value.to_ascii_lowercase() {
        return false;
    }
    value.split('.').all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && label.as_bytes()[0].is_ascii_alphanumeric()
            && label.as_bytes()[label.len() - 1].is_ascii_alphanumeric()
            && label
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    })
}

fn has_control_chars(value: &str) -> bool {
    value.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}')
}

fn app_error(status: StatusCode, code: &str, message: impl Into<String>) -> Response {
    json_error(status, code, message)
}

fn rpc_error(status: u16, body: Value) -> Response {
    let status = StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY);
    (status, Json(body)).into_response()
}

async fn opsd_rpc(
    state: &ControlBffState,
    action: &str,
    payload: Value,
) -> Result<Value, Response> {
    let base = state.opsd_url.trim_end_matches('/');
    let url = format!("{base}/v1/ops/release-rpc/{action}");
    let mut request = state.http.post(&url).json(&payload);
    if let Ok(token) = std::env::var("OPSD_CONTROL_TOKEN") {
        let token = token.trim();
        if !token.is_empty() {
            request = request.bearer_auth(token);
        }
    }
    let upstream = request.send().await.map_err(|err| {
        app_error(
            StatusCode::BAD_GATEWAY,
            "OPSD_UNAVAILABLE",
            format!("SupaCloud opsd upstream is unavailable: {err}"),
        )
    })?;
    let status_code = upstream.status().as_u16();
    let body: Value = upstream.json().await.unwrap_or_else(|_| json!({}));
    if (200..300).contains(&status_code) && body.get("ok").and_then(Value::as_bool) == Some(true) {
        return Ok(body.get("result").cloned().unwrap_or(Value::Null));
    }
    Err(rpc_error(status_code, body))
}

fn validate_scope(project_ref: &str, application_id: &str) -> Result<(), Response> {
    if !valid_project_ref(project_ref) || !valid_application_id(application_id) {
        return Err(app_error(
            StatusCode::BAD_REQUEST,
            "APPLICATION_IDENTITY_INVALID",
            "Invalid application identity",
        ));
    }
    Ok(())
}

fn validate_environment_scope(
    project_ref: &str,
    application_id: &str,
    environment_id: &str,
) -> Result<(), Response> {
    validate_scope(project_ref, application_id)?;
    if !valid_application_id(environment_id) {
        return Err(app_error(
            StatusCode::BAD_REQUEST,
            "APPLICATION_IDENTITY_INVALID",
            "Invalid application environment",
        ));
    }
    Ok(())
}

fn application_resource_key(application_id: &str, environment_id: &str) -> String {
    let id = stable_sha256(&json!({
        "applicationId": application_id,
        "environmentId": environment_id,
    }));
    let encoded = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(id.as_bytes());
    format!("v1/application_release/{encoded}")
}

#[derive(Clone)]
pub(super) struct ConfigurationRecord {
    pub(super) configuration_id: String,
    pub(super) previous_configuration_id: Option<String>,
    pub(super) request_fingerprint: String,
    pub(super) encrypted_configuration: String,
    pub(super) public_configuration: Value,
    pub(super) created_at: String,
}

#[derive(Clone)]
pub(super) struct ConfigurationWrite {
    pub(super) configuration_id: String,
    pub(super) expected_configuration_id: Option<String>,
    pub(super) configuration: Value,
    pub(super) fingerprint: String,
    pub(super) summary: Value,
}

fn validate_configuration_targets(targets: &Value) -> Result<(), String> {
    let Some(items) = targets.as_array() else {
        return Err("targets must be an array".to_owned());
    };
    if items.is_empty() || items.len() > 32 {
        return Err("targets count is invalid".to_owned());
    }
    let mut names = BTreeSet::new();
    let mut hosts = BTreeSet::new();
    for item in items {
        let Some(target) = item.as_object() else {
            return Err("target must be an object".to_owned());
        };
        if target.len() != 4
            || !target.contains_key("name")
            || !target.contains_key("kind")
            || !target.contains_key("hosts")
            || !target.contains_key("environment")
        {
            return Err("target shape is invalid".to_owned());
        }
        let name = target
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(|| "target name is invalid".to_owned())?;
        if !valid_target_name(name) || !names.insert(name.to_owned()) {
            return Err("target name is invalid or duplicated".to_owned());
        }
        let kind = target
            .get("kind")
            .and_then(Value::as_str)
            .ok_or_else(|| "target kind is invalid".to_owned())?;
        if kind != "http" && kind != "worker" {
            return Err("target kind is invalid".to_owned());
        }
        let Some(host_values) = target.get("hosts").and_then(Value::as_array) else {
            return Err("target hosts must be an array".to_owned());
        };
        if host_values.len() > 32
            || (kind == "http" && host_values.is_empty())
            || (kind == "worker" && !host_values.is_empty())
        {
            return Err("target hosts count is invalid".to_owned());
        }
        for host in host_values {
            let Some(host) = host.as_str() else {
                return Err("target host is invalid".to_owned());
            };
            if !valid_host(host) || !hosts.insert(host.to_owned()) {
                return Err("target host is invalid or duplicated".to_owned());
            }
        }
        let Some(environment) = target.get("environment").and_then(Value::as_object) else {
            return Err("target environment must be an object".to_owned());
        };
        if environment.len() > 128 {
            return Err("target environment has too many variables".to_owned());
        }
        for (name, value) in environment {
            if !valid_var_name(name)
                || RESERVED_ENVIRONMENT_NAMES.contains(&name.as_str())
                || !value
                    .as_str()
                    .is_some_and(|text| text.len() <= 16_384 && !has_control_chars(text))
            {
                return Err("target environment variable is invalid".to_owned());
            }
        }
    }
    Ok(())
}

fn configuration_summary(configuration: &Value) -> Result<Value, String> {
    let Some(config) = configuration.as_object() else {
        return Err("configuration must be an object".to_owned());
    };
    let bun_version = config
        .get("bun_version")
        .and_then(Value::as_str)
        .ok_or_else(|| "bun_version is invalid".to_owned())?;
    let parts: Vec<&str> = bun_version.split('.').collect();
    if parts.len() != 3
        || bun_version.len() > 32
        || parts
            .iter()
            .any(|part| part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()))
    {
        return Err("bun_version is invalid".to_owned());
    }
    if config.keys().any(|key| {
        !matches!(
            key.as_str(),
            "bun_version" | "startup_timeout_seconds" | "targets"
        )
    }) {
        return Err("configuration keys are invalid".to_owned());
    }
    if let Some(timeout) = config.get("startup_timeout_seconds") {
        if !timeout
            .as_u64()
            .is_some_and(|value| (1..=300).contains(&value))
        {
            return Err("startup_timeout_seconds is invalid".to_owned());
        }
    }
    let Some(targets) = config.get("targets") else {
        return Err("configuration targets are required".to_owned());
    };
    validate_configuration_targets(targets)?;
    let summary_targets: Vec<Value> = targets
        .as_array()
        .into_iter()
        .flatten()
        .map(|target| {
            let name = target.get("name").cloned().unwrap_or(Value::Null);
            let kind = target.get("kind").cloned().unwrap_or(Value::Null);
            let hosts = target.get("hosts").cloned().unwrap_or_else(|| json!([]));
            let mut environment_names = target
                .get("environment")
                .and_then(Value::as_object)
                .map(|map| map.keys().cloned().collect::<Vec<_>>())
                .unwrap_or_default();
            environment_names.sort();
            json!({
                "name": name,
                "kind": kind,
                "hosts": hosts,
                "environment_names": environment_names,
            })
        })
        .collect();
    let mut summary = Map::new();
    summary.insert("bun_version".to_owned(), json!(bun_version));
    if let Some(timeout) = config.get("startup_timeout_seconds") {
        summary.insert("startup_timeout_seconds".to_owned(), timeout.clone());
    }
    summary.insert("targets".to_owned(), Value::Array(summary_targets));
    Ok(Value::Object(summary))
}

fn parse_configuration_write(
    scope_project: &str,
    scope_application: &str,
    scope_environment: &str,
    candidate: &Value,
) -> Result<ConfigurationWrite, Response> {
    let Some(root) = candidate.as_object() else {
        return Err(app_error(
            StatusCode::BAD_REQUEST,
            "APPLICATION_CONFIGURATION_INVALID",
            "Invalid configuration",
        ));
    };
    if root.keys().any(|k| {
        !matches!(
            k.as_str(),
            "configuration_id"
                | "expected_configuration_id"
                | "configuration"
                | "inherit_project_runtime_env"
        )
    }) || !root.contains_key("configuration_id")
        || !root.contains_key("expected_configuration_id")
        || !root.contains_key("configuration")
    {
        return Err(app_error(
            StatusCode::BAD_REQUEST,
            "APPLICATION_CONFIGURATION_INVALID",
            "Invalid configuration",
        ));
    }
    if let Some(inherit_flag) = root.get("inherit_project_runtime_env") {
        if !inherit_flag.is_boolean() {
            return Err(app_error(
                StatusCode::BAD_REQUEST,
                "APPLICATION_CONFIGURATION_INVALID",
                "inherit_project_runtime_env must be a boolean",
            ));
        }
    }
    let configuration_id = root
        .get("configuration_id")
        .and_then(Value::as_str)
        .filter(|id| valid_uuid_v4(id))
        .ok_or_else(|| {
            app_error(
                StatusCode::BAD_REQUEST,
                "APPLICATION_CONFIGURATION_INVALID",
                "Invalid configuration id",
            )
        })?
        .to_owned();
    let expected_configuration_id = match root.get("expected_configuration_id") {
        Some(Value::Null) => None,
        Some(Value::String(id)) if valid_uuid_v4(id) => Some(id.clone()),
        _ => {
            return Err(app_error(
                StatusCode::BAD_REQUEST,
                "APPLICATION_CONFIGURATION_INVALID",
                "Invalid expected configuration id",
            ))
        }
    };
    let Some(configuration) = root.get("configuration").cloned() else {
        return Err(app_error(
            StatusCode::BAD_REQUEST,
            "APPLICATION_CONFIGURATION_INVALID",
            "Invalid configuration",
        ));
    };
    if configuration.is_object() && canonical_json(&configuration).len() > CONFIGURATION_MAX_BYTES {
        return Err(app_error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "APPLICATION_CONFIGURATION_INVALID",
            "Configuration is too large",
        ));
    }
    let summary = configuration_summary(&configuration).map_err(|_| {
        app_error(
            StatusCode::BAD_REQUEST,
            "APPLICATION_CONFIGURATION_INVALID",
            "Invalid configuration",
        )
    })?;
    let normalized = json!({
        "configuration_id": configuration_id,
        "expected_configuration_id": expected_configuration_id,
        "configuration": configuration,
    });
    let fingerprint = stable_sha256(&json!({
        "scope": {
            "projectRef": scope_project,
            "applicationId": scope_application,
            "environmentId": scope_environment,
        },
        "input": normalized,
    }));
    Ok(ConfigurationWrite {
        configuration_id,
        expected_configuration_id,
        configuration,
        fingerprint,
        summary,
    })
}

pub(super) async fn materialize_and_parse_configuration_write(
    state: &ControlBffState,
    scope_project: &str,
    scope_application: &str,
    scope_environment: &str,
    candidate: &Value,
) -> Result<ConfigurationWrite, Response> {
    // Validate base shape and explicit target environment variables first
    let _ = parse_configuration_write(
        scope_project,
        scope_application,
        scope_environment,
        candidate,
    )?;

    let inherit = candidate
        .get("inherit_project_runtime_env")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if !inherit {
        return parse_configuration_write(
            scope_project,
            scope_application,
            scope_environment,
            candidate,
        );
    }

    let inherited_env =
        materialize_inheritable_application_env(state, scope_project, RESERVED_ENVIRONMENT_NAMES)
            .await?;

    let mut materialized = candidate.clone();
    if let Some(root_obj) = materialized.as_object_mut() {
        root_obj.remove("inherit_project_runtime_env");
        if let Some(targets_arr) = root_obj
            .get_mut("configuration")
            .and_then(Value::as_object_mut)
            .and_then(|c| c.get_mut("targets"))
            .and_then(Value::as_array_mut)
        {
            for target in targets_arr {
                if let Some(env_obj) = target
                    .as_object_mut()
                    .and_then(|t| t.get_mut("environment"))
                    .and_then(Value::as_object_mut)
                {
                    let explicit = env_obj.clone();
                    env_obj.clear();
                    for (k, v) in &inherited_env {
                        if !explicit.contains_key(k) && env_obj.len() + explicit.len() < 128 {
                            env_obj.insert(k.clone(), Value::String(v.clone()));
                        }
                    }
                    for (k, v) in explicit {
                        env_obj.insert(k, v);
                    }
                }
            }
        }
    }

    parse_configuration_write(
        scope_project,
        scope_application,
        scope_environment,
        &materialized,
    )
}

fn valid_configuration_public(public: &Map<String, Value>) -> bool {
    if public.keys().any(|key| {
        !matches!(
            key.as_str(),
            "bun_version" | "startup_timeout_seconds" | "targets"
        )
    }) {
        return false;
    }
    let bun_ok = public
        .get("bun_version")
        .and_then(Value::as_str)
        .is_some_and(|version| {
            let parts: Vec<&str> = version.split('.').collect();
            version.len() <= 32
                && parts.len() == 3
                && parts
                    .iter()
                    .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
        });
    if !bun_ok {
        return false;
    }
    if let Some(timeout) = public.get("startup_timeout_seconds") {
        if !timeout
            .as_u64()
            .is_some_and(|value| (1..=300).contains(&value))
        {
            return false;
        }
    }
    let Some(targets) = public.get("targets").and_then(Value::as_array) else {
        return false;
    };
    if targets.is_empty() || targets.len() > 32 {
        return false;
    }
    let mut names = BTreeSet::new();
    let mut hosts = BTreeSet::new();
    for target in targets {
        let Some(target) = target.as_object() else {
            return false;
        };
        if target.len() != 4
            || target.keys().any(|key| {
                !matches!(
                    key.as_str(),
                    "name" | "kind" | "hosts" | "environment_names"
                )
            })
        {
            return false;
        }
        let Some(name) = target.get("name").and_then(Value::as_str) else {
            return false;
        };
        if !valid_target_name(name) || !names.insert(name.to_owned()) {
            return false;
        }
        let Some(kind) = target.get("kind").and_then(Value::as_str) else {
            return false;
        };
        if kind != "http" && kind != "worker" {
            return false;
        }
        let Some(target_hosts) = target.get("hosts").and_then(Value::as_array) else {
            return false;
        };
        if target_hosts.len() > 32
            || (kind == "http" && target_hosts.is_empty())
            || (kind == "worker" && !target_hosts.is_empty())
        {
            return false;
        }
        for host in target_hosts {
            let Some(host) = host.as_str() else {
                return false;
            };
            if !valid_host(host) || !hosts.insert(host.to_owned()) {
                return false;
            }
        }
        let Some(environment_names) = target.get("environment_names").and_then(Value::as_array)
        else {
            return false;
        };
        let mut seen = BTreeSet::new();
        if environment_names.len() > 128
            || environment_names.iter().any(|entry| {
                entry
                    .as_str()
                    .map(|name| !valid_var_name(name) || !seen.insert(name.to_owned()))
                    .unwrap_or(true)
            })
        {
            return false;
        }
    }
    true
}

fn configuration_view(
    project_ref: &str,
    application_id: &str,
    environment_id: &str,
    row: &ConfigurationRecord,
) -> Result<Value, Response> {
    let Some(public) = row.public_configuration.as_object() else {
        return Err(app_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "APPLICATION_CONFIGURATION_CORRUPT",
            "Configuration is corrupt",
        ));
    };
    if !valid_configuration_public(public) {
        return Err(app_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "APPLICATION_CONFIGURATION_CORRUPT",
            "Configuration is corrupt",
        ));
    }
    let mut view = public.clone();
    view.insert(
        "schema".to_owned(),
        json!("supacloud.application-configuration.v1"),
    );
    view.insert("project_ref".to_owned(), json!(project_ref));
    view.insert("application_id".to_owned(), json!(application_id));
    view.insert("environment_id".to_owned(), json!(environment_id));
    view.insert("configuration_id".to_owned(), json!(row.configuration_id));
    view.insert("created_at".to_owned(), json!(row.created_at));
    Ok(Value::Object(view))
}

fn decrypt_configuration(state: &ControlBffState, encrypted: &str) -> Result<Value, Response> {
    let legacy = std::env::var("LEGACY_SECRETS_ENCRYPTION_KEY").ok();
    let plain = supacloud_meta_db::crypto::decrypt_secret_if_needed(
        encrypted,
        &state.secrets_encryption_key,
        legacy.as_deref(),
    )
    .map_err(|err| {
        app_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "APPLICATION_CONFIGURATION_CORRUPT",
            format!("Configuration decryption failed: {err}"),
        )
    })?;
    serde_json::from_str(&plain).map_err(|_| {
        app_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "APPLICATION_CONFIGURATION_CORRUPT",
            "Configuration payload is corrupt",
        )
    })
}

async fn query_configuration_row(
    client: &Object,
    project_ref: &str,
    application_id: &str,
    environment_id: &str,
    configuration_id: Option<&str>,
) -> Result<Option<ConfigurationRecord>, Response> {
    let row = if let Some(id) = configuration_id {
        let cfg_uuid = Uuid::parse_str(id).map_err(|_| {
            app_error(
                StatusCode::BAD_REQUEST,
                "APPLICATION_CONFIGURATION_INVALID_ID",
                "Invalid configuration id",
            )
        })?;
        client
            .query_opt(
                "SELECT configuration_id::text, previous_configuration_id::text, request_fingerprint,
                        encrypted_configuration, public_configuration,
                        to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')
                 FROM application_configuration_revisions
                 WHERE project_ref = $1 AND application_id = $2 AND environment_id = $3
                   AND configuration_id = $4",
                &[&project_ref, &application_id, &environment_id, &cfg_uuid],
            )
            .await
    } else {
        client
            .query_opt(
                "SELECT revision.configuration_id::text, revision.previous_configuration_id::text,
                        revision.request_fingerprint, revision.encrypted_configuration,
                        revision.public_configuration,
                        to_char(revision.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')
                 FROM application_configuration_heads head
                 JOIN application_configuration_revisions revision USING
                   (project_ref, application_id, environment_id, configuration_id)
                 WHERE head.project_ref = $1 AND head.application_id = $2 AND head.environment_id = $3",
                &[&project_ref, &application_id, &environment_id],
            )
            .await
    }
    .map_err(|err| {
        app_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_CONFIGURATION_UNAVAILABLE",
            format!("Configuration query failed: {err}"),
        )
    })?;
    Ok(row.map(|row| ConfigurationRecord {
        configuration_id: row.get(0),
        previous_configuration_id: row.get(1),
        request_fingerprint: row.get(2),
        encrypted_configuration: row.get(3),
        public_configuration: row.get(4),
        created_at: row.get(5),
    }))
}

async fn meta_client(state: &ControlBffState) -> Result<Object, Response> {
    let Some(pool) = state.meta_pool.as_ref() else {
        return Err(app_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "CONTROL_PLANE_DATABASE_UNAVAILABLE",
            "control-plane database is not configured",
        ));
    };
    pool.inner().get().await.map_err(|err| {
        app_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "CONTROL_PLANE_DATABASE_UNAVAILABLE",
            format!("control-plane database unavailable: {err}"),
        )
    })
}

pub(super) struct ResolvedConfiguration {
    pub(super) bun_version: String,
    pub(super) startup_timeout_ms: u64,
    pub(super) environment: Map<String, Value>,
    pub(super) hosts: Map<String, Value>,
}

async fn resolve_configuration(
    state: &ControlBffState,
    project_ref: &str,
    application_id: &str,
    environment_id: &str,
    configuration_id: &str,
    release: &Value,
) -> Result<ResolvedConfiguration, Response> {
    if !valid_uuid_v4(configuration_id) {
        return Err(app_error(
            StatusCode::BAD_REQUEST,
            "APPLICATION_CONFIGURATION_INVALID_ID",
            "Invalid configuration id",
        ));
    }
    let client = meta_client(state).await?;
    let Some(row) = query_configuration_row(
        &client,
        project_ref,
        application_id,
        environment_id,
        Some(configuration_id),
    )
    .await?
    else {
        return Err(app_error(
            StatusCode::NOT_FOUND,
            "APPLICATION_CONFIGURATION_NOT_FOUND",
            "Configuration not found",
        ));
    };
    let configuration = decrypt_configuration(state, &row.encrypted_configuration)?;
    let input = json!({
        "configuration_id": row.configuration_id,
        "expected_configuration_id": row.previous_configuration_id,
        "configuration": configuration,
    });
    let parsed = parse_configuration_write(project_ref, application_id, environment_id, &input)
        .map_err(|_| {
            app_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "APPLICATION_CONFIGURATION_CORRUPT",
                "Configuration is corrupt",
            )
        })?;
    if parsed.fingerprint != row.request_fingerprint
        || canonical_json(&parsed.summary) != canonical_json(&row.public_configuration)
    {
        return Err(app_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "APPLICATION_CONFIGURATION_CORRUPT",
            "Configuration integrity check failed",
        ));
    }
    let Some(targets) = release.get("targets").and_then(Value::as_array) else {
        return Err(app_error(
            StatusCode::BAD_REQUEST,
            "APPLICATION_RELEASE_INVALID",
            "Invalid application release",
        ));
    };
    let Some(config_targets) = parsed
        .configuration
        .get("targets")
        .and_then(Value::as_array)
    else {
        return Err(app_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "APPLICATION_CONFIGURATION_CORRUPT",
            "Configuration is corrupt",
        ));
    };
    if release.get("project_ref").and_then(Value::as_str) != Some(project_ref)
        || release.get("application_id").and_then(Value::as_str) != Some(application_id)
    {
        return Err(app_error(
            StatusCode::CONFLICT,
            "APPLICATION_CONFIGURATION_TARGET_MISMATCH",
            "Release identity does not match configuration scope",
        ));
    }
    if targets.len() != config_targets.len()
        || targets.iter().any(|target| {
            let Some(name) = target.get("name").and_then(Value::as_str) else {
                return true;
            };
            let Some(kind) = target.get("kind").and_then(Value::as_str) else {
                return true;
            };
            !config_targets.iter().any(|candidate| {
                candidate.get("name").and_then(Value::as_str) == Some(name)
                    && candidate.get("kind").and_then(Value::as_str) == Some(kind)
            })
        })
    {
        return Err(app_error(
            StatusCode::CONFLICT,
            "APPLICATION_CONFIGURATION_TARGET_MISMATCH",
            "Configuration targets do not match release targets",
        ));
    }
    let mut environment = Map::new();
    let mut hosts = Map::new();
    for target in config_targets {
        let name = target
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let kind = target
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or_default();
        environment.insert(
            name.to_owned(),
            target
                .get("environment")
                .cloned()
                .unwrap_or_else(|| json!({})),
        );
        if kind == "http" {
            hosts.insert(
                name.to_owned(),
                target.get("hosts").cloned().unwrap_or_else(|| json!([])),
            );
        }
    }
    let startup_timeout_ms = parsed
        .configuration
        .get("startup_timeout_seconds")
        .and_then(Value::as_u64)
        .map(|secs| secs.saturating_mul(1000))
        .unwrap_or(30_000);
    Ok(ResolvedConfiguration {
        bun_version: parsed
            .configuration
            .get("bun_version")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        startup_timeout_ms,
        environment,
        hosts,
    })
}

pub(super) async fn upsert_configuration_revision(
    state: &ControlBffState,
    project_ref: &str,
    application_id: &str,
    environment_id: &str,
    parsed: &ConfigurationWrite,
) -> Result<ConfigurationRecord, Response> {
    let cfg_uuid = Uuid::parse_str(&parsed.configuration_id).map_err(|_| {
        app_error(
            StatusCode::BAD_REQUEST,
            "APPLICATION_CONFIGURATION_INVALID",
            "Invalid configuration id",
        )
    })?;
    let expected_uuid: Option<Uuid> = match parsed.expected_configuration_id.as_deref() {
        None => None,
        Some(raw) => Some(Uuid::parse_str(raw).map_err(|_| {
            app_error(
                StatusCode::BAD_REQUEST,
                "APPLICATION_CONFIGURATION_INVALID",
                "Invalid expected configuration id",
            )
        })?),
    };

    let mut client = meta_client(state).await?;
    let transaction = client.transaction().await.map_err(|err| {
        app_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_CONFIGURATION_UNAVAILABLE",
            format!("Configuration transaction failed: {err}"),
        )
    })?;
    let lock_key = canonical_json(&json!({
        "namespace": "application-configuration",
        "projectRef": project_ref,
        "applicationId": application_id,
        "environmentId": environment_id,
    }));
    transaction
        .execute(
            "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
            &[&lock_key],
        )
        .await
        .map_err(|err| {
            app_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "APPLICATION_CONFIGURATION_UNAVAILABLE",
                format!("Configuration lock failed: {err}"),
            )
        })?;

    let existing = transaction
        .query_opt(
            "SELECT configuration_id::text, previous_configuration_id::text,
                    request_fingerprint, encrypted_configuration, public_configuration,
                    to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')
             FROM application_configuration_revisions
             WHERE project_ref = $1 AND application_id = $2 AND environment_id = $3
               AND configuration_id = $4",
            &[&project_ref, &application_id, &environment_id, &cfg_uuid],
        )
        .await
        .map_err(|err| {
            app_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "APPLICATION_CONFIGURATION_UNAVAILABLE",
                format!("Configuration query failed: {err}"),
            )
        })?;

    if let Some(row) = existing {
        let existing_rec = ConfigurationRecord {
            configuration_id: row.get(0),
            previous_configuration_id: row.get(1),
            request_fingerprint: row.get(2),
            encrypted_configuration: row.get(3),
            public_configuration: row.get(4),
            created_at: row.get(5),
        };
        if existing_rec.request_fingerprint != parsed.fingerprint {
            return Err(app_error(
                StatusCode::CONFLICT,
                "APPLICATION_CONFIGURATION_ID_CONFLICT",
                "Configuration id already exists with different content",
            ));
        }
        return Ok(existing_rec);
    }

    let current_head = transaction
        .query_opt(
            "SELECT configuration_id::text FROM application_configuration_heads
             WHERE project_ref = $1 AND application_id = $2 AND environment_id = $3",
            &[&project_ref, &application_id, &environment_id],
        )
        .await
        .map_err(|err| {
            app_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "APPLICATION_CONFIGURATION_UNAVAILABLE",
                format!("Configuration head query failed: {err}"),
            )
        })?
        .map(|row| row.get::<_, String>(0));

    if current_head != parsed.expected_configuration_id {
        return Err(app_error(
            StatusCode::CONFLICT,
            "APPLICATION_CONFIGURATION_REVISION_CONFLICT",
            "Configuration revision conflict",
        ));
    }

    let encrypted = supacloud_meta_db::crypto::encrypt_secret_if_needed(
        &canonical_json(&parsed.configuration),
        &state.secrets_encryption_key,
    )
    .map_err(|err| {
        app_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "APPLICATION_CONFIGURATION_ENCRYPTION_FAILED",
            format!("Configuration encryption failed: {err}"),
        )
    })?;

    let inserted = transaction
        .query_one(
            "INSERT INTO application_configuration_revisions
               (project_ref, application_id, environment_id, configuration_id,
                previous_configuration_id, request_fingerprint, encrypted_configuration,
                public_configuration)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             RETURNING configuration_id::text, previous_configuration_id::text,
                       request_fingerprint, encrypted_configuration, public_configuration,
                       to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')",
            &[
                &project_ref,
                &application_id,
                &environment_id,
                &cfg_uuid,
                &expected_uuid,
                &parsed.fingerprint,
                &encrypted,
                &parsed.summary,
            ],
        )
        .await
        .map_err(|err| {
            app_error(
                StatusCode::CONFLICT,
                "APPLICATION_CONFIGURATION_REVISION_CONFLICT",
                format!("Configuration insert failed: {err}"),
            )
        })?;

    transaction
        .execute(
            "INSERT INTO application_configuration_heads (project_ref, application_id, environment_id, configuration_id)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (project_ref, application_id, environment_id)
             DO UPDATE SET configuration_id = EXCLUDED.configuration_id",
            &[&project_ref, &application_id, &environment_id, &cfg_uuid],
        )
        .await
        .map_err(|err| {
            app_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "APPLICATION_CONFIGURATION_UNAVAILABLE",
                format!("Configuration head update failed: {err}"),
            )
        })?;

    transaction.commit().await.map_err(|err| {
        app_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_CONFIGURATION_UNAVAILABLE",
            format!("Configuration commit failed: {err}"),
        )
    })?;

    Ok(ConfigurationRecord {
        configuration_id: inserted.get(0),
        previous_configuration_id: inserted.get(1),
        request_fingerprint: inserted.get(2),
        encrypted_configuration: inserted.get(3),
        public_configuration: inserted.get(4),
        created_at: inserted.get(5),
    })
}

async fn read_configuration_handler(
    state: &ControlBffState,
    project_ref: String,
    application_id: String,
    environment_id: String,
    configuration_id: Option<String>,
) -> Response {
    if let Err(resp) = validate_environment_scope(&project_ref, &application_id, &environment_id) {
        return resp;
    }
    if let Some(id) = configuration_id.as_deref() {
        if !valid_uuid_v4(id) {
            return app_error(
                StatusCode::BAD_REQUEST,
                "APPLICATION_CONFIGURATION_INVALID_ID",
                "Invalid configuration id",
            );
        }
    }
    let client = match meta_client(state).await {
        Ok(client) => client,
        Err(resp) => return resp,
    };
    let row = match query_configuration_row(
        &client,
        &project_ref,
        &application_id,
        &environment_id,
        configuration_id.as_deref(),
    )
    .await
    {
        Ok(row) => row,
        Err(resp) => return resp,
    };
    let Some(row) = row else {
        if configuration_id.is_some() {
            return app_error(
                StatusCode::NOT_FOUND,
                "APPLICATION_CONFIGURATION_NOT_FOUND",
                "Configuration not found",
            );
        }
        return Json(json!({
            "project_ref": project_ref,
            "application_id": application_id,
            "environment_id": environment_id,
            "configuration": Value::Null,
        }))
        .into_response();
    };
    let configuration =
        match configuration_view(&project_ref, &application_id, &environment_id, &row) {
            Ok(configuration) => configuration,
            Err(resp) => return resp,
        };
    Json(json!({
        "project_ref": project_ref,
        "application_id": application_id,
        "environment_id": environment_id,
        "configuration": configuration,
    }))
    .into_response()
}

async fn put_configuration_handler(
    state: &ControlBffState,
    project_ref: String,
    application_id: String,
    environment_id: String,
    body: Bytes,
) -> Response {
    if let Err(resp) = validate_environment_scope(&project_ref, &application_id, &environment_id) {
        return resp;
    }
    if body.len() > CONFIGURATION_MAX_BYTES {
        return app_error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "APPLICATION_CONFIGURATION_INVALID",
            "Configuration is too large",
        );
    }
    let candidate: Value = match serde_json::from_slice(&body) {
        Ok(value) => value,
        Err(_) => {
            return app_error(
                StatusCode::BAD_REQUEST,
                "APPLICATION_CONFIGURATION_INVALID",
                "Invalid configuration",
            )
        }
    };
    let parsed = match materialize_and_parse_configuration_write(
        state,
        &project_ref,
        &application_id,
        &environment_id,
        &candidate,
    )
    .await
    {
        Ok(parsed) => parsed,
        Err(resp) => return resp,
    };
    let record = match upsert_configuration_revision(
        state,
        &project_ref,
        &application_id,
        &environment_id,
        &parsed,
    )
    .await
    {
        Ok(record) => record,
        Err(resp) => return resp,
    };
    let configuration =
        match configuration_view(&project_ref, &application_id, &environment_id, &record) {
            Ok(configuration) => configuration,
            Err(resp) => return resp,
        };
    Json(json!({
        "project_ref": project_ref,
        "application_id": application_id,
        "environment_id": environment_id,
        "configuration": configuration,
    }))
    .into_response()
}

async fn read_active_record(
    state: &ControlBffState,
    project_ref: &str,
    application_id: &str,
    environment_id: &str,
) -> Result<Option<Value>, Response> {
    let active = opsd_rpc(
        state,
        "application.active_read",
        json!({
            "projectRef": project_ref,
            "applicationId": application_id,
            "environmentId": environment_id,
        }),
    )
    .await?;
    if active.is_null() {
        Ok(None)
    } else {
        Ok(Some(active))
    }
}

async fn runtime_handler(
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

async fn evidence_handler(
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

fn is_iso_millis_date(value: &str) -> bool {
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

fn closed_keys(object: &Map<String, Value>, keys: &[&str]) -> bool {
    object.len() == keys.len() && keys.iter().all(|key| object.contains_key(*key))
}

fn is_status(value: &Value) -> bool {
    matches!(
        value.as_str(),
        Some("confirmed") | Some("failed") | Some("unknown")
    )
}

fn sha256_or_null(value: &Value) -> bool {
    value.is_null() || value.as_str().is_some_and(valid_sha256)
}

fn uuid_or_null(value: &Value) -> bool {
    value.is_null() || value.as_str().is_some_and(valid_uuid_v4)
}

fn iso_or_null(value: &Value) -> bool {
    value.is_null() || value.as_str().is_some_and(is_iso_millis_date)
}

fn bounded_string(value: &Value, min: usize, max: usize) -> bool {
    value
        .as_str()
        .is_some_and(|text| text.len() >= min && text.len() <= max)
}

fn valid_deployment_evidence(evidence: &Value) -> bool {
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

async fn put_evidence_handler(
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

#[derive(Deserialize)]
struct ReleaseListQuery {
    cursor: Option<String>,
    limit: Option<u32>,
}

#[derive(Deserialize)]
struct DeployPlanQuery {
    release_id: Option<String>,
    configuration_id: Option<String>,
}

fn parse_query_pairs(query: &str) -> BTreeMap<String, String> {
    let mut pairs = BTreeMap::new();
    for part in query.split('&').filter(|part| !part.is_empty()) {
        let (raw_key, raw_value) = part.split_once('=').unwrap_or((part, ""));
        let decode = |value: &str| -> String {
            let bytes = value.as_bytes();
            let mut out = Vec::with_capacity(bytes.len());
            let mut index = 0;
            while index < bytes.len() {
                match bytes[index] {
                    b'%' if index + 2 < bytes.len() => {
                        let hex = std::str::from_utf8(&bytes[index + 1..index + 3]).ok();
                        if let Some(byte) = hex.and_then(|hex| u8::from_str_radix(hex, 16).ok()) {
                            out.push(byte);
                            index += 3;
                        } else {
                            out.push(bytes[index]);
                            index += 1;
                        }
                    }
                    b'+' => {
                        out.push(b' ');
                        index += 1;
                    }
                    byte => {
                        out.push(byte);
                        index += 1;
                    }
                }
            }
            String::from_utf8_lossy(&out).into_owned()
        };
        pairs.insert(decode(raw_key), decode(raw_value));
    }
    pairs
}

fn invalid_application_request() -> Response {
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
            _ => return None,
        },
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
                (Some("deployment-evidence"), Some("refresh"), None, Method::POST) => app_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "APPLICATION_DEPLOYMENT_EVIDENCE_OBSERVER_UNAVAILABLE",
                    "Deployment evidence observer is unavailable",
                ),
                (Some("rollback-snapshot"), None, None, Method::GET) => {
                    rollback_snapshot_handler(
                        state,
                        project_ref.to_owned(),
                        application_id,
                        environment_id,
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

#[cfg(test)]
#[path = "project_applications_tests.rs"]
mod tests;
