//! File-backed Edge Function config, immutable version staging, and atomic
//! project function release compatibility routes for the Rust control-plane.
//!
//! The Go/TS Management API retired in Waves 12-17 owned these paths. The CLI
//! (`ship deploy`, `deploy_manifest`, `functions deploy`) still calls them, and
//! the edge runtime reads the same on-disk manifests this module writes.

use crate::auth_and_functions::{bundle_function_files, bundle_function_source};
use crate::state::{authorize_project_route, json_error, ControlBffState};
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path as FsPath, PathBuf};
use std::sync::Arc;
use supacloud_contracts::stable_sha256;
use uuid::Uuid;

const ACTIVATION_SCHEMA: &str = "supacloud.edge-function-activation.v1";
const RELEASE_SCHEMA: &str = "supacloud.project-function-release.v1";
const RELEASE_FILE: &str = ".project-release.json";
const VERSION_METADATA_FILE: &str = ".supacloud-version.json";
const UNINITIALIZED_ACTIVATION_ID: &str = "00000000-0000-4000-8000-000000000000";
const MAX_FUNCTION_CODE_BYTES: usize = 100 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
struct ActivationAuthority {
    schema: String,
    activation_id: String,
    activation_generation: u64,
    previous_activation_id: Option<String>,
    target_state: String,
    artifact_sha256: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[allow(dead_code)]
struct StoredReleaseMember {
    config: Value,
    authority: ActivationAuthority,
    #[serde(default)]
    slug: Option<String>,
    #[serde(default)]
    version: Option<String>,
    #[serde(default)]
    activation_id: Option<String>,
    #[serde(default)]
    artifact_sha256: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[allow(dead_code)]
struct StoredRelease {
    schema: String,
    project_ref: String,
    mutation_id: String,
    request_fingerprint: String,
    members: BTreeMap<String, StoredReleaseMember>,
    #[serde(rename = "_supacloud_activation", default)]
    authority: Option<ActivationAuthority>,
    #[serde(default)]
    previous_release_id: Option<String>,
    #[serde(default)]
    activation_generation: Option<u64>,
    #[serde(default)]
    manifest_sha256: Option<String>,
}

#[derive(Debug, Clone)]
struct FunctionState {
    config: Value,
    authority: Option<ActivationAuthority>,
    absent: bool,
}

pub(crate) fn functions_root() -> PathBuf {
    std::env::var("SUPACLOUD_FUNCTIONS_DIR")
        .or_else(|_| std::env::var("EDGE_FUNCTIONS_DIR"))
        .ok()
        .filter(|v| !v.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/opt/supacloud/functions"))
}

fn is_safe_segment(value: &str, allow_underscore: bool) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || (allow_underscore && b == b'_'))
}

fn valid_project_ref(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn valid_function_slug(value: &str) -> bool {
    is_safe_segment(value, true) && value != "_project-release"
}

fn validate_bundle_relative_path(raw: &str) -> Result<String, String> {
    if raw.is_empty() || raw.len() > 512 {
        return Err(format!("Invalid bundle file path length: {raw:?}"));
    }
    if raw.starts_with('/') || raw.contains('\\') || raw.contains('\0') {
        return Err(format!("Unsafe bundle file path: {raw:?}"));
    }
    let trimmed = raw.strip_prefix("./").unwrap_or(raw);
    if trimmed.is_empty() {
        return Err(format!("Empty bundle file path: {raw:?}"));
    }
    let mut normalized = Vec::new();
    for segment in trimmed.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err(format!("Unsafe bundle file path segment in {raw:?}"));
        }
        normalized.push(segment);
    }
    let joined = normalized.join("/");
    if joined == ".supacloud-entry.js" {
        return Err("Bundle file path '.supacloud-entry.js' is reserved".to_owned());
    }
    Ok(joined)
}

fn is_uuid_v4(value: &str) -> bool {
    Uuid::parse_str(value)
        .map(|id| id.get_version_num() == 4)
        .unwrap_or(false)
}

fn valid_positive_version(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 19
        && value.bytes().all(|b| b.is_ascii_digit())
        && !value.starts_with('0')
        && value.parse::<i64>().is_ok()
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

fn default_config() -> Value {
    json!({
        "verify_jwt": true,
        "bytecode": "off",
        "framework": "fetch",
        "background_routes": []
    })
}

fn read_release(root: &FsPath, project_ref: &str) -> Result<Option<StoredRelease>, String> {
    let path = root.join(project_ref).join(RELEASE_FILE);
    let raw = match fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(format!("read active function release failed: {err}")),
    };
    let parsed: StoredRelease = serde_json::from_str(&raw)
        .map_err(|err| format!("parse active function release failed: {err}"))?;
    if parsed.schema != RELEASE_SCHEMA || parsed.project_ref != project_ref {
        return Err("active function release identity mismatch".to_owned());
    }
    Ok(Some(parsed))
}

fn read_single_manifest(
    root: &FsPath,
    project_ref: &str,
    slug: &str,
) -> Option<(Value, Option<ActivationAuthority>)> {
    let raw =
        fs::read_to_string(root.join(project_ref).join(format!("{slug}.config.json"))).ok()?;
    let mut value: Value = serde_json::from_str(&raw).ok()?;
    let authority = value
        .as_object_mut()
        .and_then(|obj| obj.remove("_supacloud_activation"))
        .and_then(|v| serde_json::from_value::<ActivationAuthority>(v).ok());
    Some((value, authority))
}

fn legacy_function_code_exists(project_dir: &FsPath, slug: &str) -> bool {
    project_dir.join(format!("{slug}.js")).is_file()
        || project_dir.join(format!("{slug}.ts")).is_file()
        || project_dir.join(slug).join("index.js").is_file()
        || project_dir.join(slug).join("index.ts").is_file()
}

fn function_exists_on_disk(root: &FsPath, project_ref: &str, slug: &str) -> Result<bool, String> {
    if let Some(release) = read_release(root, project_ref)? {
        return Ok(release
            .members
            .get(slug)
            .is_some_and(|member| member.authority.target_state != "absent"));
    }
    if let Some((_config, authority)) = read_single_manifest(root, project_ref, slug) {
        return Ok(authority
            .as_ref()
            .is_none_or(|a| a.target_state != "absent"));
    }
    Ok(legacy_function_code_exists(&root.join(project_ref), slug))
}

fn read_function_state(
    root: &FsPath,
    project_ref: &str,
    slug: &str,
) -> Result<FunctionState, String> {
    if let Some(release) = read_release(root, project_ref)? {
        if let Some(member) = release.members.get(slug) {
            return Ok(FunctionState {
                config: member.config.clone(),
                authority: Some(member.authority.clone()),
                absent: member.authority.target_state == "absent",
            });
        }
        return Ok(FunctionState {
            config: default_config(),
            authority: None,
            absent: true,
        });
    }
    match read_single_manifest(root, project_ref, slug) {
        Some((mut config, authority)) => {
            if let Some(obj) = config.as_object_mut() {
                obj.remove("activation_id");
            }
            let absent = authority
                .as_ref()
                .is_some_and(|a| a.target_state == "absent");
            Ok(FunctionState {
                config,
                authority,
                absent,
            })
        }
        None => Ok(FunctionState {
            config: default_config(),
            authority: None,
            absent: !legacy_function_code_exists(&root.join(project_ref), slug),
        }),
    }
}

fn public_activation_id(authority: Option<&ActivationAuthority>) -> String {
    authority
        .map(|a| a.activation_id.clone())
        .unwrap_or_else(|| UNINITIALIZED_ACTIVATION_ID.to_owned())
}

fn function_config_projection(state: &FunctionState) -> Value {
    let source = state.config.as_object().cloned().unwrap_or_else(Map::new);
    let version = source
        .get("version")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let active_version = if state.absent
        || state
            .authority
            .as_ref()
            .is_some_and(|a| a.target_state == "absent")
    {
        "absent".to_owned()
    } else if let Some(version) = version {
        version
    } else {
        "0".to_owned()
    };
    let mut out = Map::new();
    out.insert(
        "verify_jwt".to_owned(),
        source
            .get("verify_jwt")
            .cloned()
            .unwrap_or(Value::Bool(true)),
    );
    out.insert(
        "bytecode".to_owned(),
        source
            .get("bytecode")
            .cloned()
            .unwrap_or_else(|| json!("off")),
    );
    out.insert(
        "framework".to_owned(),
        source
            .get("framework")
            .cloned()
            .unwrap_or_else(|| json!("fetch")),
    );
    out.insert(
        "background_routes".to_owned(),
        source
            .get("background_routes")
            .cloned()
            .unwrap_or_else(|| json!([])),
    );
    if let Some(version) = source.get("version").and_then(Value::as_str) {
        out.insert("version".to_owned(), json!(version));
    }
    for field in [
        "compat_epoch",
        "compat_flags",
        "capabilities",
        "limits",
        "entrypoint",
    ] {
        if let Some(value) = source.get(field) {
            if !value.is_null() {
                out.insert(field.to_owned(), value.clone());
            }
        }
    }
    let mut response = json!({
        "active_version": active_version,
        "activation_id": public_activation_id(state.authority.as_ref()),
        "project_ref": Value::Null,
        "slug": Value::Null,
    });
    if let Value::Object(ref mut obj) = response {
        for (k, v) in out {
            obj.insert(k, v);
        }
    }
    response
}

mod config;
mod lifecycle;
mod release;

pub use config::{get_function_config, stage_function_version};
pub(crate) use lifecycle::inspect_and_reactivate_project_functions_compat;
pub use lifecycle::{
    delete_project_function, deploy_project_function, deploy_project_function_bundle,
    get_project_function, list_project_functions, patch_function_config,
    DeployProjectFunctionRequest,
};
pub use release::{get_function_release, get_function_release_mutation, publish_function_release};

#[cfg(test)]
mod tests;
