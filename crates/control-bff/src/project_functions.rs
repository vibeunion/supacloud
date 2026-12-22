//! File-backed Edge Function config, immutable version staging, and atomic
//! project function release compatibility routes for the Rust control-plane.
//!
//! The Go/TS Management API retired in Waves 12-17 owned these paths. The CLI
//! (`ship deploy`, `deploy_manifest`, `functions deploy`) still calls them, and
//! the edge runtime reads the same on-disk manifests this module writes.

use crate::auth_and_functions::bundle_function_source;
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
const LEGACY_ACTIVATION_ID: &str = "legacy";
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

fn functions_root() -> PathBuf {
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
        .unwrap_or_else(|| LEGACY_ACTIVATION_ID.to_owned())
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

pub async fn get_function_config(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, slug)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if !valid_project_ref(&project_ref) || !valid_function_slug(&slug) {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "Invalid project or function identity",
        );
    }
    let root = functions_root();
    let function_state = match read_function_state(&root, &project_ref, &slug) {
        Ok(state) => state,
        Err(err) => {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "FUNCTION_CONFIG_INVALID",
                err,
            )
        }
    };
    let mut projection = function_config_projection(&function_state);
    if let Value::Object(ref mut obj) = projection {
        obj.insert("project_ref".to_owned(), json!(project_ref));
        obj.insert("slug".to_owned(), json!(slug));
    }
    Json(projection).into_response()
}

#[derive(Debug, Deserialize)]
pub struct StageRequest {
    code: String,
    #[serde(default)]
    config: Option<Value>,
}

fn validate_config_patch(patch: &Value) -> Result<Map<String, Value>, String> {
    let Some(map) = patch.as_object() else {
        return Err("Function config must be a JSON object".to_owned());
    };
    for (key, value) in map {
        match key.as_str() {
            "verify_jwt" => {
                if !value.is_boolean() {
                    return Err("Function config verify_jwt must be boolean".to_owned());
                }
            }
            "framework" => {
                if !matches!(
                    value.as_str(),
                    Some("fetch" | "elysia" | "hono" | "sveltekit-function")
                ) {
                    return Err("Function config framework is invalid".to_owned());
                }
            }
            "bytecode" => {
                if !matches!(value.as_str(), Some("off" | "auto" | "required")) {
                    return Err("Function config bytecode is invalid".to_owned());
                }
            }
            "background_routes" => {
                if !value.as_array().is_some_and(|arr| {
                    arr.iter()
                        .all(|v| v.as_str().is_some_and(|s| !s.trim().is_empty()))
                }) {
                    return Err("Function config background_routes is invalid".to_owned());
                }
            }
            "capabilities" | "limits" => {
                if !value.is_object() {
                    return Err(format!("Function config {key} must be an object"));
                }
            }
            "compat_epoch" => {
                if !value.as_u64().is_some_and(|n| n >= 1) {
                    return Err("Function config compat_epoch is invalid".to_owned());
                }
            }
            "compat_flags" => {
                if !value.as_array().is_some() {
                    return Err("Function config compat_flags is invalid".to_owned());
                }
            }
            "expected_activation_id" | "entrypoint" | "activation_id" => {}
            other => return Err(format!("Unknown Function config field '{other}'")),
        }
        if !matches!(key.as_str(), "expected_activation_id" | "activation_id") {
            // `entrypoint` is not accepted in the stage config patch.
        }
    }
    let mut out = Map::new();
    for (key, value) in map {
        if key == "expected_activation_id" || key == "activation_id" || value.is_null() {
            continue;
        }
        out.insert(key.clone(), value.clone());
    }
    out.remove("entrypoint");
    Ok(out)
}

fn next_function_version(root: &FsPath, project_ref: &str, slug: &str, current: &Value) -> u64 {
    let mut max = current
        .get("version")
        .and_then(Value::as_str)
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(0);
    let versions = root.join(project_ref).join(".versions").join(slug);
    if let Ok(entries) = fs::read_dir(&versions) {
        for entry in entries.flatten() {
            if let Some(name) = entry.file_name().to_str() {
                if valid_positive_version(name) {
                    if let Ok(n) = name.parse::<u64>() {
                        max = max.max(n);
                    }
                }
            }
        }
    }
    max + 1
}

fn write_file_mode(path: &FsPath, bytes: &[u8], mode: u32) -> Result<(), String> {
    let mut file =
        fs::File::create(path).map_err(|e| format!("create {} failed: {e}", path.display()))?;
    file.write_all(bytes)
        .map_err(|e| format!("write {} failed: {e}", path.display()))?;
    fs::set_permissions(path, fs::Permissions::from_mode(mode))
        .map_err(|e| format!("chmod {} failed: {e}", path.display()))?;
    Ok(())
}

fn write_metadata_for_version(
    version: &str,
    config: &Map<String, Value>,
    artifact_sha256: &str,
) -> Value {
    let mut meta = Map::new();
    meta.insert("version".to_owned(), json!(version));
    meta.insert(
        "verify_jwt".to_owned(),
        config
            .get("verify_jwt")
            .cloned()
            .unwrap_or(Value::Bool(true)),
    );
    meta.insert(
        "bytecode".to_owned(),
        config
            .get("bytecode")
            .cloned()
            .unwrap_or_else(|| json!("off")),
    );
    meta.insert("artifact_sha256".to_owned(), json!(artifact_sha256));
    meta.insert(
        "background_routes".to_owned(),
        config
            .get("background_routes")
            .cloned()
            .unwrap_or_else(|| json!([])),
    );
    meta.insert("entrypoint".to_owned(), Value::Null);
    meta.insert(
        "framework".to_owned(),
        config
            .get("framework")
            .cloned()
            .unwrap_or_else(|| json!("fetch")),
    );
    for field in ["compat_epoch", "compat_flags", "capabilities", "limits"] {
        if let Some(value) = config.get(field) {
            if !value.is_null() {
                meta.insert(field.to_owned(), value.clone());
            }
        }
    }
    Value::Object(meta)
}

pub async fn stage_function_version(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, slug)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<StageRequest>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if !valid_project_ref(&project_ref) || !valid_function_slug(&slug) {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "Invalid project or function identity",
        );
    }
    if body.code.len() < 10 || body.code.len() > MAX_FUNCTION_CODE_BYTES {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "Function code is too short or too large",
        );
    }
    let root = functions_root();
    let current = match read_function_state(&root, &project_ref, &slug) {
        Ok(state) => state,
        Err(err) => {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "FUNCTION_CONFIG_INVALID",
                err,
            )
        }
    };
    let patch = match body.config.as_ref().map(validate_config_patch).transpose() {
        Ok(patch) => patch.unwrap_or_default(),
        Err(err) => return json_error(StatusCode::BAD_REQUEST, "400", err),
    };
    let mut config = current.config.as_object().cloned().unwrap_or_else(Map::new);
    for (key, value) in patch {
        config.insert(key, value);
    }
    config.remove("activation_id");
    config.remove("entrypoint");
    let version = next_function_version(&root, &project_ref, &slug, &current.config);
    let version_text = version.to_string();

    let (artifact_sha256, artifact_code, _size) =
        match bundle_function_source(&state.edge_runtime_bin, &body.code).await {
            Ok(receipt) => receipt,
            Err(err) => return json_error(StatusCode::UNPROCESSABLE_ENTITY, "BUNDLE_FAILED", err),
        };
    config.insert("version".to_owned(), json!(version_text));
    let metadata = write_metadata_for_version(&version_text, &config, &artifact_sha256);

    let version_root = root.join(&project_ref).join(".versions").join(&slug);
    if let Err(err) = fs::create_dir_all(&version_root) {
        return json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "FUNCTION_STAGE_FAILED",
            format!("create version root failed: {err}"),
        );
    }
    let final_dir = version_root.join(&version_text);
    if final_dir.exists() {
        return json_error(
            StatusCode::CONFLICT,
            "FUNCTION_VERSION_CONFLICT",
            format!("Function version {version_text} already exists"),
        );
    }
    let stage_dir = version_root.join(format!(".pending-{version_text}-{}", Uuid::new_v4()));
    let write_result = (|| -> Result<(), String> {
        fs::create_dir_all(stage_dir.join("src"))
            .map_err(|e| format!("create stage dir failed: {e}"))?;
        write_file_mode(&stage_dir.join("index.js"), artifact_code.as_bytes(), 0o644)?;
        let content_name = format!("index.{}.js", &artifact_sha256[..16]);
        write_file_mode(
            &stage_dir.join(content_name),
            artifact_code.as_bytes(),
            0o444,
        )?;
        write_file_mode(&stage_dir.join("index.src.ts"), body.code.as_bytes(), 0o644)?;
        write_file_mode(
            &stage_dir.join("src").join(".supacloud-entry.js"),
            artifact_code.as_bytes(),
            0o444,
        )?;
        let metadata_bytes = serde_json::to_vec_pretty(&metadata)
            .map_err(|e| format!("serialize version metadata failed: {e}"))?;
        write_file_mode(
            &stage_dir.join(VERSION_METADATA_FILE),
            &metadata_bytes,
            0o444,
        )?;
        fs::rename(&stage_dir, &final_dir)
            .map_err(|e| format!("publish staged version failed: {e}"))?;
        Ok(())
    })();
    if let Err(err) = write_result {
        let _ = fs::remove_dir_all(&stage_dir);
        return json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "FUNCTION_STAGE_FAILED",
            err,
        );
    }
    Json(json!({
        "version": version_text,
        "artifact_sha256": artifact_sha256
    }))
    .into_response()
}

fn release_status_json(
    project_ref: &str,
    release: Option<&StoredRelease>,
    mutation_id: Option<&str>,
) -> Value {
    let functions: Vec<Value> = release
        .map(|release| {
            release
                .members
                .iter()
                .map(|(slug, member)| {
                    let version = member
                        .config
                        .get("version")
                        .and_then(Value::as_str)
                        .or(member.version.as_deref())
                        .unwrap_or("0")
                        .to_owned();
                    json!({
                        "slug": slug,
                        "version": version,
                        "activation_id": member.authority.activation_id,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let active_id = release.map(|r| r.mutation_id.clone());
    let generation = release
        .and_then(|r| r.authority.as_ref().map(|a| a.activation_generation))
        .or_else(|| release.and_then(|r| r.activation_generation))
        .unwrap_or(0);
    let mutation = mutation_id.map(|expected| {
        if active_id.as_deref() == Some(expected) {
            json!({
                "mutation_id": expected,
                "status": "succeeded",
                "failure_code": Value::Null
            })
        } else {
            Value::Null
        }
    });
    json!({
        "project_ref": project_ref,
        "active_release_id": active_id,
        "generation": generation,
        "functions": functions,
        "mutation": mutation.unwrap_or(Value::Null)
    })
}

pub async fn get_function_release(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if !valid_project_ref(&project_ref) {
        return json_error(StatusCode::BAD_REQUEST, "400", "Project ref is invalid");
    }
    let root = functions_root();
    match read_release(&root, &project_ref) {
        Ok(release) => {
            Json(release_status_json(&project_ref, release.as_ref(), None)).into_response()
        }
        Err(err) => json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "FUNCTION_RELEASE_INVALID",
            err,
        ),
    }
}

pub async fn get_function_release_mutation(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, mutation_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if !valid_project_ref(&project_ref) || !is_uuid_v4(&mutation_id) {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "Invalid project ref or mutation id",
        );
    }
    let root = functions_root();
    match read_release(&root, &project_ref) {
        Ok(release) => Json(release_status_json(
            &project_ref,
            release.as_ref(),
            Some(&mutation_id),
        ))
        .into_response(),
        Err(err) => json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "FUNCTION_RELEASE_INVALID",
            err,
        ),
    }
}

#[derive(Debug, Deserialize)]
pub struct ReleaseFunctionInput {
    slug: String,
    version: String,
    expected_activation_id: String,
}

#[derive(Debug, Deserialize)]
pub struct PublishReleaseRequest {
    mutation_id: String,
    expected_release_id: Option<String>,
    #[serde(default)]
    allow_removed_functions: bool,
    functions: Vec<ReleaseFunctionInput>,
}

fn config_from_metadata(metadata: &Value, version: &str) -> Result<Value, String> {
    let Some(record) = metadata.as_object() else {
        return Err("Function version metadata must be an object".to_owned());
    };
    let mut config = Map::new();
    config.insert(
        "verify_jwt".to_owned(),
        record
            .get("verify_jwt")
            .cloned()
            .unwrap_or(Value::Bool(true)),
    );
    config.insert(
        "bytecode".to_owned(),
        record
            .get("bytecode")
            .cloned()
            .unwrap_or_else(|| json!("off")),
    );
    config.insert(
        "framework".to_owned(),
        record
            .get("framework")
            .cloned()
            .unwrap_or_else(|| json!("fetch")),
    );
    config.insert(
        "background_routes".to_owned(),
        record
            .get("background_routes")
            .cloned()
            .unwrap_or_else(|| json!([])),
    );
    config.insert("version".to_owned(), json!(version));
    for field in ["compat_epoch", "compat_flags", "capabilities", "limits"] {
        if let Some(value) = record.get(field) {
            if !value.is_null() {
                config.insert(field.to_owned(), value.clone());
            }
        }
    }
    Ok(Value::Object(config))
}

fn read_version_artifact(
    root: &FsPath,
    project_ref: &str,
    slug: &str,
    version: &str,
) -> Result<(Value, String), String> {
    let version_dir = root
        .join(project_ref)
        .join(".versions")
        .join(slug)
        .join(version);
    let metadata_raw =
        fs::read_to_string(version_dir.join(VERSION_METADATA_FILE)).map_err(|err| {
            format!("Function version metadata is missing for {slug}@{version}: {err}")
        })?;
    let metadata: Value = serde_json::from_str(&metadata_raw)
        .map_err(|err| format!("Invalid Function version metadata for {slug}@{version}: {err}"))?;
    if metadata.get("version").and_then(Value::as_str) != Some(version) {
        return Err(format!(
            "Function version metadata mismatch for {slug}@{version}"
        ));
    }
    let expected_sha = metadata
        .get("artifact_sha256")
        .and_then(Value::as_str)
        .filter(|sha| {
            sha.len() == 64
                && sha
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        })
        .ok_or_else(|| {
            format!("Function version metadata has invalid artifact digest for {slug}@{version}")
        })?
        .to_owned();
    let artifact_path = version_dir.join("src").join(".supacloud-entry.js");
    let artifact_path = if artifact_path.exists() {
        artifact_path
    } else {
        version_dir.join("index.js")
    };
    let bytes = fs::read(&artifact_path).map_err(|err| {
        format!("Function version artifact is missing for {slug}@{version}: {err}")
    })?;
    let actual_sha = sha256_hex(&bytes);
    if actual_sha != expected_sha {
        return Err(format!(
            "Function artifact digest mismatch for {slug}@{version}"
        ));
    }
    Ok((metadata, expected_sha))
}

fn release_member_config_value(metadata: &Value, version: &str) -> Result<Value, String> {
    config_from_metadata(metadata, version)
}

pub async fn publish_function_release(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<PublishReleaseRequest>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if !valid_project_ref(&project_ref) {
        return json_error(StatusCode::BAD_REQUEST, "400", "Project ref is invalid");
    }
    if !is_uuid_v4(&body.mutation_id) {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "Release mutation_id must be a UUIDv4",
        );
    }
    if let Some(expected) = &body.expected_release_id {
        if !is_uuid_v4(expected) {
            return json_error(
                StatusCode::BAD_REQUEST,
                "400",
                "expected_release_id is invalid",
            );
        }
    }
    if body.functions.len() > 128 {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "Release must contain 0-128 functions",
        );
    }
    let mut inputs = body.functions;
    for entry in &inputs {
        if !valid_function_slug(&entry.slug)
            || !valid_positive_version(&entry.version)
            || (entry.expected_activation_id != LEGACY_ACTIVATION_ID
                && !is_uuid_v4(&entry.expected_activation_id))
        {
            return json_error(StatusCode::BAD_REQUEST, "400", "Release member is invalid");
        }
    }
    inputs.sort_by(|a, b| a.slug.cmp(&b.slug));
    if inputs.windows(2).any(|pair| pair[0].slug == pair[1].slug) {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "Release contains duplicate functions",
        );
    }
    let root = functions_root();
    let current = match read_release(&root, &project_ref) {
        Ok(release) => release,
        Err(err) => {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "FUNCTION_RELEASE_INVALID",
                err,
            )
        }
    };
    let current_id = current.as_ref().map(|r| r.mutation_id.as_str());
    if current_id != body.expected_release_id.as_deref() {
        return json_error(
            StatusCode::CONFLICT,
            "FUNCTION_RELEASE_CAS_CONFLICT",
            format!(
                "Release CAS conflict: expected {}, observed {}",
                body.expected_release_id.as_deref().unwrap_or("absent"),
                current_id.unwrap_or("absent")
            ),
        );
    }
    let requested_slugs: std::collections::BTreeSet<&str> =
        inputs.iter().map(|f| f.slug.as_str()).collect();
    if let Some(current) = &current {
        let removed: Vec<&str> = current
            .members
            .keys()
            .map(String::as_str)
            .filter(|slug| !requested_slugs.contains(slug))
            .collect();
        if !removed.is_empty() && !body.allow_removed_functions {
            return json_error(
                StatusCode::CONFLICT,
                "FUNCTION_RELEASE_MEMBER_REMOVAL_REQUIRED",
                format!(
                    "Release omits active member(s): {}. Pass allow_removed_functions=true to remove them",
                    removed.join(", ")
                ),
            );
        }
    }

    let mut members = BTreeMap::<String, Value>::new();
    let mut refs = BTreeMap::<String, Value>::new();
    for entry in &inputs {
        let previous_state = match read_function_state(&root, &project_ref, &entry.slug) {
            Ok(state) => state,
            Err(err) => {
                return json_error(StatusCode::CONFLICT, "FUNCTION_RELEASE_CONFLICT", err);
            }
        };
        let previous_activation = public_activation_id(previous_state.authority.as_ref());
        if previous_activation != entry.expected_activation_id {
            return json_error(
                StatusCode::CONFLICT,
                "FUNCTION_RELEASE_ACTIVATION_CONFLICT",
                format!(
                    "Release member {} activation CAS conflict: expected {}, observed {}",
                    entry.slug, entry.expected_activation_id, previous_activation
                ),
            );
        }
        let (metadata, artifact_sha) =
            match read_version_artifact(&root, &project_ref, &entry.slug, &entry.version) {
                Ok(value) => value,
                Err(err) => {
                    return json_error(
                        StatusCode::CONFLICT,
                        "FUNCTION_RELEASE_ARTIFACT_INVALID",
                        err,
                    )
                }
            };
        let config = match release_member_config_value(&metadata, &entry.version) {
            Ok(config) => config,
            Err(err) => return json_error(StatusCode::BAD_REQUEST, "400", err),
        };
        let previous_generation = previous_state
            .authority
            .as_ref()
            .map(|a| a.activation_generation)
            .unwrap_or(0);
        let previous_activation_id = previous_state
            .authority
            .as_ref()
            .map(|a| a.activation_id.clone());
        let member_activation_id = Uuid::new_v4().to_string();
        let authority = json!({
            "schema": ACTIVATION_SCHEMA,
            "activation_id": member_activation_id,
            "activation_generation": previous_generation + 1,
            "previous_activation_id": previous_activation_id,
            "target_state": "active",
            "artifact_sha256": artifact_sha
        });
        let member = json!({
            "config": config,
            "authority": authority,
            "slug": entry.slug,
            "version": entry.version,
            "activation_id": member_activation_id,
            "artifact_sha256": artifact_sha
        });
        refs.insert(
            entry.slug.clone(),
            json!({
                "slug": entry.slug,
                "version": entry.version,
                "activation_id": member_activation_id,
                "artifact_sha256": artifact_sha
            }),
        );
        members.insert(entry.slug.clone(), member);
    }
    let fingerprint_input = json!({
        "project_ref": project_ref,
        "expected_release_id": body.expected_release_id,
        "functions": inputs.iter().map(|entry| json!({
            "slug": entry.slug,
            "version": entry.version,
            "expected_activation_id": entry.expected_activation_id
        })).collect::<Vec<_>>()
    });
    let request_fingerprint = match stable_sha256(&fingerprint_input) {
        Ok(value) => value,
        Err(err) => {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "FINGERPRINT_FAILED",
                err.to_string(),
            )
        }
    };
    let manifest_sha256 = match stable_sha256(&serde_json::to_value(&refs).unwrap_or(Value::Null)) {
        Ok(value) => value,
        Err(err) => {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "FINGERPRINT_FAILED",
                err.to_string(),
            )
        }
    };
    let previous_generation = current
        .as_ref()
        .and_then(|r| {
            r.authority
                .as_ref()
                .map(|a| a.activation_generation)
                .or(r.activation_generation)
        })
        .unwrap_or(0);
    let generation = previous_generation + 1;
    let previous_release_id = current.as_ref().map(|r| r.mutation_id.clone());
    let release_config = json!({
        "schema": RELEASE_SCHEMA,
        "project_ref": project_ref,
        "mutation_id": body.mutation_id,
        "request_fingerprint": request_fingerprint,
        "members": members,
        "previous_release_id": previous_release_id,
        "activation_generation": generation,
        "manifest_sha256": manifest_sha256
    });
    let artifact_digest = match stable_sha256(&release_config) {
        Ok(value) => value,
        Err(err) => {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "FINGERPRINT_FAILED",
                err.to_string(),
            )
        }
    };
    let release_authority = json!({
        "schema": ACTIVATION_SCHEMA,
        "activation_id": body.mutation_id,
        "activation_generation": generation,
        "previous_activation_id": previous_release_id,
        "target_state": "active",
        "artifact_sha256": artifact_digest
    });
    let mut manifest = release_config;
    if let Value::Object(ref mut obj) = manifest {
        obj.insert("_supacloud_activation".to_owned(), release_authority);
    }
    let manifest_bytes = match serde_json::to_vec_pretty(&manifest) {
        Ok(mut bytes) => {
            bytes.push(b'\n');
            bytes
        }
        Err(err) => {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "RELEASE_SERIALIZE_FAILED",
                err.to_string(),
            )
        }
    };
    let project_dir = root.join(&project_ref);
    let generation_dir = project_dir
        .join(".activation-generations")
        .join("_project-release");
    if let Err(err) = fs::create_dir_all(&generation_dir) {
        return json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "RELEASE_WRITE_FAILED",
            err.to_string(),
        );
    }
    let generation_path = generation_dir.join(format!("{}.json", body.mutation_id));
    if let Err(err) = atomic_write(&generation_path, &manifest_bytes, 0o444) {
        return json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "RELEASE_WRITE_FAILED",
            err,
        );
    }
    if let Err(err) = atomic_write(&project_dir.join(RELEASE_FILE), &manifest_bytes, 0o644) {
        return json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "RELEASE_WRITE_FAILED",
            err,
        );
    }
    let after = read_release(&root, &project_ref).ok().flatten();
    Json(release_status_json(
        &project_ref,
        after.as_ref(),
        Some(&body.mutation_id),
    ))
    .into_response()
}

fn atomic_write(path: &FsPath, bytes: &[u8], mode: u32) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "Atomic write path has no parent".to_owned())?;
    let temp = parent.join(format!(".tmp-{}", Uuid::new_v4()));
    write_file_mode(&temp, bytes, mode)?;
    fs::rename(&temp, path).map_err(|err| {
        let _ = fs::remove_file(&temp);
        format!("rename {} failed: {err}", path.display())
    })
}

fn is_canonical_sha256_hex(candidate: &str) -> bool {
    candidate.len() == 64
        && candidate
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn observed_active_version(state: &FunctionState) -> String {
    if state.absent
        || state
            .authority
            .as_ref()
            .is_some_and(|a| a.target_state == "absent")
    {
        return "absent".to_owned();
    }
    state
        .config
        .get("version")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or_else(|| "0".to_owned())
}

fn function_list_entry(slug: &str, state: &FunctionState) -> Value {
    let source = state.config.as_object();
    let version = source
        .and_then(|obj| obj.get("version"))
        .and_then(|v| {
            v.as_u64()
                .or_else(|| v.as_str().and_then(|s| s.parse::<u64>().ok()))
        })
        .unwrap_or(0);
    let verify_jwt = source
        .and_then(|obj| obj.get("verify_jwt"))
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let mut entry = Map::new();
    entry.insert("id".to_owned(), json!(slug));
    entry.insert("name".to_owned(), json!(slug));
    entry.insert("slug".to_owned(), json!(slug));
    entry.insert("status".to_owned(), json!("ACTIVE"));
    entry.insert("version".to_owned(), json!(version));
    entry.insert("verify_jwt".to_owned(), json!(verify_jwt));
    entry.insert(
        "activation_id".to_owned(),
        json!(public_activation_id(state.authority.as_ref())),
    );
    if let Some(source) = source {
        for field in [
            "framework",
            "background_routes",
            "compat_epoch",
            "compat_flags",
            "capabilities",
            "limits",
        ] {
            if let Some(value) = source.get(field) {
                if !value.is_null() {
                    entry.insert(field.to_owned(), value.clone());
                }
            }
        }
    }
    Value::Object(entry)
}

fn collect_disk_functions(root: &FsPath, project_ref: &str) -> Result<Vec<Value>, String> {
    if let Some(release) = read_release(root, project_ref)? {
        let mut items = Vec::new();
        for (slug, member) in &release.members {
            if !valid_function_slug(slug) || member.authority.target_state == "absent" {
                continue;
            }
            let fn_state = FunctionState {
                config: member.config.clone(),
                authority: Some(member.authority.clone()),
                absent: false,
            };
            items.push(function_list_entry(slug, &fn_state));
        }
        return Ok(items);
    }

    let project_dir = root.join(project_ref);
    let Ok(entries) = fs::read_dir(&project_dir) else {
        return Ok(Vec::new());
    };
    let mut slugs = std::collections::BTreeSet::<String>::new();
    for entry in entries.flatten() {
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if name.starts_with('.') {
            continue;
        }
        let path = entry.path();
        if let Some(slug) = name.strip_suffix(".config.json") {
            if valid_function_slug(slug) {
                slugs.insert(slug.to_owned());
            }
            continue;
        }
        if path.is_file() {
            if let Some(slug) = name
                .strip_suffix(".js")
                .or_else(|| name.strip_suffix(".ts"))
            {
                if valid_function_slug(slug) {
                    slugs.insert(slug.to_owned());
                }
            }
        } else if path.is_dir()
            && valid_function_slug(&name)
            && (path.join("index.js").is_file() || path.join("index.ts").is_file())
        {
            slugs.insert(name);
        }
    }

    let mut items = Vec::new();
    for slug in slugs {
        if !function_exists_on_disk(root, project_ref, &slug)? {
            continue;
        }
        let fn_state = read_function_state(root, project_ref, &slug)?;
        if fn_state.absent {
            continue;
        }
        items.push(function_list_entry(&slug, &fn_state));
    }
    Ok(items)
}

/// File-backed `GET /v1/projects/{project_ref}/functions` compatible with CLI
/// `edge_functions list` (reads `.project-release.json` and legacy on-disk manifests).
pub async fn list_project_functions(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if !valid_project_ref(&project_ref) {
        return json_error(StatusCode::BAD_REQUEST, "400", "Project ref is invalid");
    }
    let root = functions_root();
    match collect_disk_functions(&root, &project_ref) {
        Ok(items) if !items.is_empty() => Json(items).into_response(),
        Ok(_) => {
            let mem_items: Vec<Value> = state
                .mem
                .lock()
                .functions
                .get(&project_ref)
                .map(|m| {
                    m.values()
                        .map(|item| {
                            json!({
                                "id": item.slug,
                                "name": item.slug,
                                "slug": item.slug,
                                "status": item.status,
                                "version": item.version,
                                "verify_jwt": item.verify_jwt,
                                "activation_id": LEGACY_ACTIVATION_ID,
                                "updated_at": item.updated_at,
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            Json(mem_items).into_response()
        }
        Err(err) => json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "FUNCTION_LIST_FAILED",
            err,
        ),
    }
}

/// File-backed `GET /v1/projects/{project_ref}/functions/{slug}` returning the
/// current active version, activation ID, and config metadata (404 when absent).
pub async fn get_project_function(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, slug)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if !valid_project_ref(&project_ref) || !valid_function_slug(&slug) {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "Invalid project or function identity",
        );
    }
    let root = functions_root();
    let exists = match function_exists_on_disk(&root, &project_ref, &slug) {
        Ok(exists) => exists,
        Err(err) => {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "FUNCTION_CONFIG_INVALID",
                err,
            )
        }
    };
    if !exists {
        if let Some(mem_item) = state
            .mem
            .lock()
            .functions
            .get(&project_ref)
            .and_then(|m| m.get(&slug))
            .cloned()
        {
            let ver_str = mem_item.version.to_string();
            return Json(json!({
                "id": mem_item.slug,
                "name": mem_item.slug,
                "slug": mem_item.slug,
                "project_ref": project_ref,
                "status": mem_item.status,
                "version": ver_str,
                "active_version": ver_str,
                "activation_id": LEGACY_ACTIVATION_ID,
                "verify_jwt": mem_item.verify_jwt,
                "bytecode": "off",
                "framework": "fetch",
                "background_routes": [],
            }))
            .into_response();
        }
        return json_error(
            StatusCode::NOT_FOUND,
            "FUNCTION_NOT_FOUND",
            "Function not found",
        );
    }
    let function_state = match read_function_state(&root, &project_ref, &slug) {
        Ok(state) => state,
        Err(err) => {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "FUNCTION_CONFIG_INVALID",
                err,
            )
        }
    };
    let mut projection = function_config_projection(&function_state);
    if let Value::Object(ref mut obj) = projection {
        obj.insert("id".to_owned(), json!(slug));
        obj.insert("name".to_owned(), json!(slug));
        obj.insert("status".to_owned(), json!("ACTIVE"));
        obj.insert("project_ref".to_owned(), json!(project_ref));
        obj.insert("slug".to_owned(), json!(slug));
    }
    Json(projection).into_response()
}

fn write_single_config_manifest(
    project_dir: &FsPath,
    slug: &str,
    config: &Map<String, Value>,
    authority: &ActivationAuthority,
) -> Result<(), String> {
    fs::create_dir_all(project_dir)
        .map_err(|e| format!("create project functions dir failed: {e}"))?;
    let mut disk_obj = config.clone();
    disk_obj.insert(
        "_supacloud_activation".to_owned(),
        serde_json::to_value(authority)
            .map_err(|e| format!("serialize activation authority failed: {e}"))?,
    );
    let mut bytes = serde_json::to_vec_pretty(&Value::Object(disk_obj))
        .map_err(|e| format!("serialize function config failed: {e}"))?;
    bytes.push(b'\n');
    atomic_write(
        &project_dir.join(format!("{slug}.config.json")),
        &bytes,
        0o644,
    )
}

struct ReleaseMemberUpdate {
    config: Map<String, Value>,
    authority: ActivationAuthority,
    version: String,
    artifact_sha: Option<String>,
}

fn sync_project_release_member(
    root: &FsPath,
    project_ref: &str,
    slug: &str,
    updated_member: Option<ReleaseMemberUpdate>,
) -> Result<(), String> {
    let Some(current) = read_release(root, project_ref)? else {
        return Ok(());
    };
    let mut members = BTreeMap::<String, Value>::new();
    let mut refs = BTreeMap::<String, Value>::new();
    for (member_slug, member) in &current.members {
        if member_slug == slug {
            continue;
        }
        let version = member
            .version
            .clone()
            .or_else(|| {
                member
                    .config
                    .get("version")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            })
            .unwrap_or_else(|| "0".to_owned());
        let activation_id = member.authority.activation_id.clone();
        let artifact_sha = member
            .artifact_sha256
            .clone()
            .or_else(|| member.authority.artifact_sha256.clone());
        let authority_val = serde_json::to_value(&member.authority)
            .map_err(|e| format!("serialize member authority failed: {e}"))?;
        members.insert(
            member_slug.clone(),
            json!({
                "config": member.config,
                "authority": authority_val,
                "slug": member_slug,
                "version": version,
                "activation_id": activation_id,
                "artifact_sha256": artifact_sha,
            }),
        );
        refs.insert(
            member_slug.clone(),
            json!({
                "slug": member_slug,
                "version": version,
                "activation_id": activation_id,
                "artifact_sha256": artifact_sha,
            }),
        );
    }
    if let Some(ReleaseMemberUpdate {
        config,
        authority,
        version,
        artifact_sha,
    }) = updated_member
    {
        let activation_id = authority.activation_id.clone();
        let authority_val = serde_json::to_value(&authority)
            .map_err(|e| format!("serialize updated member authority failed: {e}"))?;
        members.insert(
            slug.to_owned(),
            json!({
                "config": Value::Object(config),
                "authority": authority_val,
                "slug": slug,
                "version": version,
                "activation_id": activation_id,
                "artifact_sha256": artifact_sha,
            }),
        );
        refs.insert(
            slug.to_owned(),
            json!({
                "slug": slug,
                "version": version,
                "activation_id": activation_id,
                "artifact_sha256": artifact_sha,
            }),
        );
    }

    let mutation_id = Uuid::new_v4().to_string();
    let previous_generation = current
        .authority
        .as_ref()
        .map(|a| a.activation_generation)
        .or(current.activation_generation)
        .unwrap_or(0);
    let generation = previous_generation + 1;
    let previous_release_id = Some(current.mutation_id.clone());
    let manifest_sha256 = stable_sha256(&serde_json::to_value(&refs).unwrap_or(Value::Null))
        .map_err(|e| e.to_string())?;
    let request_fingerprint = stable_sha256(&json!({
        "project_ref": project_ref,
        "slug": slug,
        "previous_release_id": previous_release_id,
        "manifest_sha256": manifest_sha256,
    }))
    .map_err(|e| e.to_string())?;
    let release_config = json!({
        "schema": RELEASE_SCHEMA,
        "project_ref": project_ref,
        "mutation_id": mutation_id,
        "request_fingerprint": request_fingerprint,
        "members": members,
        "previous_release_id": previous_release_id,
        "activation_generation": generation,
        "manifest_sha256": manifest_sha256,
    });
    let artifact_digest = stable_sha256(&release_config).map_err(|e| e.to_string())?;
    let release_authority = json!({
        "schema": ACTIVATION_SCHEMA,
        "activation_id": mutation_id,
        "activation_generation": generation,
        "previous_activation_id": previous_release_id,
        "target_state": "active",
        "artifact_sha256": artifact_digest,
    });
    let mut manifest = release_config;
    if let Value::Object(ref mut obj) = manifest {
        obj.insert("_supacloud_activation".to_owned(), release_authority);
    }
    let mut manifest_bytes = serde_json::to_vec_pretty(&manifest)
        .map_err(|e| format!("serialize release failed: {e}"))?;
    manifest_bytes.push(b'\n');
    let project_dir = root.join(project_ref);
    let generation_dir = project_dir
        .join(".activation-generations")
        .join("_project-release");
    fs::create_dir_all(&generation_dir)
        .map_err(|e| format!("create release generation dir failed: {e}"))?;
    atomic_write(
        &generation_dir.join(format!("{mutation_id}.json")),
        &manifest_bytes,
        0o444,
    )?;
    atomic_write(&project_dir.join(RELEASE_FILE), &manifest_bytes, 0o644)
}

#[derive(Debug, Deserialize)]
pub struct DeployProjectFunctionRequest {
    pub code: String,
    #[serde(default)]
    pub prebundled: bool,
    #[serde(default)]
    pub expected_sha256: Option<String>,
    #[serde(default)]
    pub artifact_sha256: Option<String>,
    #[serde(default)]
    pub expected_active_version: Option<String>,
    #[serde(default)]
    pub expected_activation_id: Option<String>,
    #[serde(default)]
    pub verify_jwt: Option<bool>,
    #[serde(default)]
    pub bytecode: Option<String>,
    #[serde(default)]
    pub compat_epoch: Option<u64>,
    #[serde(default)]
    pub compat_flags: Option<Value>,
    #[serde(default)]
    pub background_routes: Option<Value>,
    #[serde(default)]
    pub framework: Option<String>,
    #[serde(default)]
    pub capabilities: Option<Value>,
    #[serde(default)]
    pub limits: Option<Value>,
    #[serde(default)]
    #[allow(dead_code)]
    pub minify: Option<bool>,
}

/// File-backed `POST /v1/projects/{project_ref}/functions/{slug}` compatible with
/// CLI `edge_functions deploy` (including `--auto-cas` and prebundled large bundles).
pub async fn deploy_project_function(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, slug)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<DeployProjectFunctionRequest>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if !valid_project_ref(&project_ref) || !valid_function_slug(&slug) {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "Invalid project or function identity",
        );
    }
    if body.code.len() < 10 || body.code.len() > MAX_FUNCTION_CODE_BYTES {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "Function code is too short or too large",
        );
    }
    let mut patch_map = Map::new();
    if let Some(v) = body.verify_jwt {
        patch_map.insert("verify_jwt".to_owned(), json!(v));
    }
    if let Some(v) = body.bytecode {
        patch_map.insert("bytecode".to_owned(), json!(v));
    }
    if let Some(v) = body.compat_epoch {
        patch_map.insert("compat_epoch".to_owned(), json!(v));
    }
    if let Some(v) = body.compat_flags {
        patch_map.insert("compat_flags".to_owned(), v);
    }
    if let Some(v) = body.background_routes {
        patch_map.insert("background_routes".to_owned(), v);
    }
    if let Some(v) = body.framework {
        patch_map.insert("framework".to_owned(), json!(v));
    }
    if let Some(v) = body.capabilities {
        patch_map.insert("capabilities".to_owned(), v);
    }
    if let Some(v) = body.limits {
        patch_map.insert("limits".to_owned(), v);
    }
    let validated_patch = match validate_config_patch(&Value::Object(patch_map)) {
        Ok(patch) => patch,
        Err(err) => return json_error(StatusCode::BAD_REQUEST, "400", err),
    };

    let root = functions_root();
    let current = match read_function_state(&root, &project_ref, &slug) {
        Ok(state) => state,
        Err(err) => {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "FUNCTION_CONFIG_INVALID",
                err,
            )
        }
    };
    let prev_active_version = observed_active_version(&current);
    let prev_activation_id = public_activation_id(current.authority.as_ref());

    if let Some(expected_version) = body.expected_active_version.as_deref() {
        if expected_version != prev_active_version {
            return json_error(
                StatusCode::CONFLICT,
                "FUNCTION_CAS_CONFLICT",
                format!(
                    "Function active version CAS conflict: expected {expected_version}, observed {prev_active_version}"
                ),
            );
        }
    }
    if let Some(expected_activation) = body.expected_activation_id.as_deref() {
        if expected_activation != prev_activation_id {
            return json_error(
                StatusCode::CONFLICT,
                "FUNCTION_ACTIVATION_CONFLICT",
                format!(
                    "Function activation CAS conflict: expected {expected_activation}, observed {prev_activation_id}"
                ),
            );
        }
    }

    let (artifact_sha256, artifact_code) = if body.prebundled {
        let actual_sha = sha256_hex(body.code.as_bytes());
        let expected_sha = body
            .expected_sha256
            .as_deref()
            .or(body.artifact_sha256.as_deref());
        if let Some(expected) = expected_sha {
            if !is_canonical_sha256_hex(expected) || expected != actual_sha {
                return json_error(
                    StatusCode::BAD_REQUEST,
                    "ARTIFACT_SHA256_MISMATCH",
                    "Prebundled function artifact SHA-256 digest does not match payload",
                );
            }
        }
        (actual_sha, body.code.clone())
    } else {
        match bundle_function_source(&state.edge_runtime_bin, &body.code).await {
            Ok((sha, bundled, _size)) => (sha, bundled),
            Err(err) => return json_error(StatusCode::UNPROCESSABLE_ENTITY, "BUNDLE_FAILED", err),
        }
    };

    let mut config = if current.absent {
        default_config().as_object().cloned().unwrap_or_default()
    } else {
        current
            .config
            .as_object()
            .cloned()
            .unwrap_or_else(|| default_config().as_object().cloned().unwrap_or_default())
    };
    config
        .entry("verify_jwt".to_owned())
        .or_insert(Value::Bool(true));
    config
        .entry("bytecode".to_owned())
        .or_insert_with(|| json!("off"));
    config
        .entry("framework".to_owned())
        .or_insert_with(|| json!("fetch"));
    config
        .entry("background_routes".to_owned())
        .or_insert_with(|| json!([]));
    for (key, value) in validated_patch {
        config.insert(key, value);
    }
    config.remove("activation_id");
    config.remove("entrypoint");

    let version = next_function_version(&root, &project_ref, &slug, &current.config);
    let version_text = version.to_string();
    config.insert("version".to_owned(), json!(version_text));
    let metadata = write_metadata_for_version(&version_text, &config, &artifact_sha256);

    let version_root = root.join(&project_ref).join(".versions").join(&slug);
    if let Err(err) = fs::create_dir_all(&version_root) {
        return json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "FUNCTION_DEPLOY_FAILED",
            format!("create version root failed: {err}"),
        );
    }
    let final_dir = version_root.join(&version_text);
    if final_dir.exists() {
        return json_error(
            StatusCode::CONFLICT,
            "FUNCTION_VERSION_CONFLICT",
            format!("Function version {version_text} already exists"),
        );
    }
    let stage_dir = version_root.join(format!(".pending-{version_text}-{}", Uuid::new_v4()));
    let write_result = (|| -> Result<(), String> {
        fs::create_dir_all(stage_dir.join("src"))
            .map_err(|e| format!("create stage dir failed: {e}"))?;
        write_file_mode(&stage_dir.join("index.js"), artifact_code.as_bytes(), 0o644)?;
        let content_name = format!("index.{}.js", &artifact_sha256[..16]);
        write_file_mode(
            &stage_dir.join(content_name),
            artifact_code.as_bytes(),
            0o444,
        )?;
        write_file_mode(&stage_dir.join("index.src.ts"), body.code.as_bytes(), 0o644)?;
        write_file_mode(
            &stage_dir.join("src").join(".supacloud-entry.js"),
            artifact_code.as_bytes(),
            0o444,
        )?;
        let metadata_bytes = serde_json::to_vec_pretty(&metadata)
            .map_err(|e| format!("serialize version metadata failed: {e}"))?;
        write_file_mode(
            &stage_dir.join(VERSION_METADATA_FILE),
            &metadata_bytes,
            0o444,
        )?;
        fs::rename(&stage_dir, &final_dir)
            .map_err(|e| format!("publish staged version failed: {e}"))?;
        Ok(())
    })();
    if let Err(err) = write_result {
        let _ = fs::remove_dir_all(&stage_dir);
        return json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "FUNCTION_DEPLOY_FAILED",
            err,
        );
    }

    let previous_generation = current
        .authority
        .as_ref()
        .map(|a| a.activation_generation)
        .unwrap_or(0);
    let new_activation_id = Uuid::new_v4().to_string();
    let new_authority = ActivationAuthority {
        schema: ACTIVATION_SCHEMA.to_owned(),
        activation_id: new_activation_id.clone(),
        activation_generation: previous_generation + 1,
        previous_activation_id: current.authority.as_ref().map(|a| a.activation_id.clone()),
        target_state: "active".to_owned(),
        artifact_sha256: Some(artifact_sha256.clone()),
    };

    let project_dir = root.join(&project_ref);
    if let Err(err) = write_single_config_manifest(&project_dir, &slug, &config, &new_authority) {
        return json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "FUNCTION_ACTIVATE_FAILED",
            err,
        );
    }
    if let Err(err) = sync_project_release_member(
        &root,
        &project_ref,
        &slug,
        Some(ReleaseMemberUpdate {
            config: config.clone(),
            authority: new_authority.clone(),
            version: version_text.clone(),
            artifact_sha: Some(artifact_sha256.clone()),
        }),
    ) {
        return json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "FUNCTION_RELEASE_SYNC_FAILED",
            err,
        );
    }

    let mut receipt_config = config.clone();
    receipt_config.insert("activation_id".to_owned(), json!(new_activation_id));
    Json(json!({
        "success": true,
        "project_ref": project_ref,
        "slug": slug,
        "previous_active_version": prev_active_version,
        "expected_activation_id": body.expected_activation_id.unwrap_or(prev_activation_id),
        "activation_id": new_activation_id,
        "active_version": version_text,
        "version": version_text,
        "artifact_sha256": artifact_sha256,
        "config": Value::Object(receipt_config),
    }))
    .into_response()
}

/// File-backed `PATCH /v1/projects/{project_ref}/functions/{slug}/config` compatible
/// with CLI `edge_functions config`.
pub async fn patch_function_config(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, slug)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(patch): Json<Value>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if !valid_project_ref(&project_ref) || !valid_function_slug(&slug) {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "Invalid project or function identity",
        );
    }
    let expected_activation_id = patch
        .as_object()
        .and_then(|obj| obj.get("expected_activation_id"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let validated_patch = match validate_config_patch(&patch) {
        Ok(p) => p,
        Err(err) => return json_error(StatusCode::BAD_REQUEST, "400", err),
    };
    let root = functions_root();
    let current = match read_function_state(&root, &project_ref, &slug) {
        Ok(state) => state,
        Err(err) => {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "FUNCTION_CONFIG_INVALID",
                err,
            )
        }
    };
    let prev_activation_id = public_activation_id(current.authority.as_ref());
    if let Some(expected) = expected_activation_id.as_deref() {
        if expected != prev_activation_id {
            return json_error(
                StatusCode::CONFLICT,
                "FUNCTION_ACTIVATION_CONFLICT",
                format!(
                    "Function activation CAS conflict: expected {expected}, observed {prev_activation_id}"
                ),
            );
        }
    }
    let mut config = current
        .config
        .as_object()
        .cloned()
        .unwrap_or_else(|| default_config().as_object().cloned().unwrap_or_default());
    config
        .entry("verify_jwt".to_owned())
        .or_insert(Value::Bool(true));
    config
        .entry("bytecode".to_owned())
        .or_insert_with(|| json!("off"));
    config
        .entry("framework".to_owned())
        .or_insert_with(|| json!("fetch"));
    config
        .entry("background_routes".to_owned())
        .or_insert_with(|| json!([]));
    for (k, v) in validated_patch {
        config.insert(k, v);
    }
    config.remove("activation_id");

    let previous_generation = current
        .authority
        .as_ref()
        .map(|a| a.activation_generation)
        .unwrap_or(0);
    let new_activation_id = Uuid::new_v4().to_string();
    let version_text = config
        .get("version")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or_else(|| "0".to_owned());
    let artifact_sha = current
        .authority
        .as_ref()
        .and_then(|a| a.artifact_sha256.clone());
    let new_authority = ActivationAuthority {
        schema: ACTIVATION_SCHEMA.to_owned(),
        activation_id: new_activation_id.clone(),
        activation_generation: previous_generation + 1,
        previous_activation_id: current.authority.as_ref().map(|a| a.activation_id.clone()),
        target_state: if current.absent {
            "absent".to_owned()
        } else {
            "active".to_owned()
        },
        artifact_sha256: artifact_sha.clone(),
    };
    let project_dir = root.join(&project_ref);
    if let Err(err) = write_single_config_manifest(&project_dir, &slug, &config, &new_authority) {
        return json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "FUNCTION_CONFIG_WRITE_FAILED",
            err,
        );
    }
    if !current.absent {
        if let Err(err) = sync_project_release_member(
            &root,
            &project_ref,
            &slug,
            Some(ReleaseMemberUpdate {
                config: config.clone(),
                authority: new_authority,
                version: version_text,
                artifact_sha,
            }),
        ) {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "FUNCTION_RELEASE_SYNC_FAILED",
                err,
            );
        }
    }
    let mut response_obj = config;
    response_obj.insert("success".to_owned(), Value::Bool(true));
    response_obj.insert("project_ref".to_owned(), json!(project_ref));
    response_obj.insert("slug".to_owned(), json!(slug));
    response_obj.insert(
        "expected_activation_id".to_owned(),
        json!(expected_activation_id.unwrap_or(prev_activation_id)),
    );
    response_obj.insert("activation_id".to_owned(), json!(new_activation_id));
    Json(Value::Object(response_obj)).into_response()
}

#[derive(Debug, Deserialize, Default)]
struct DeleteProjectFunctionRequest {
    #[serde(default)]
    expected_activation_id: Option<String>,
}

/// File-backed `DELETE /v1/projects/{project_ref}/functions/{slug}` compatible
/// with CLI `edge_functions delete` (supports optional CAS body).
pub async fn delete_project_function(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, slug)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if !valid_project_ref(&project_ref) || !valid_function_slug(&slug) {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "Invalid project or function identity",
        );
    }
    let req: DeleteProjectFunctionRequest = if body.is_empty() {
        DeleteProjectFunctionRequest::default()
    } else {
        match serde_json::from_slice(&body) {
            Ok(parsed) => parsed,
            Err(err) => {
                return json_error(
                    StatusCode::BAD_REQUEST,
                    "400",
                    format!("Invalid delete request body: {err}"),
                )
            }
        }
    };
    let root = functions_root();
    let current = match read_function_state(&root, &project_ref, &slug) {
        Ok(state) => state,
        Err(err) => {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "FUNCTION_CONFIG_INVALID",
                err,
            )
        }
    };
    let prev_active_version = observed_active_version(&current);
    let prev_activation_id = public_activation_id(current.authority.as_ref());
    if let Some(expected) = req.expected_activation_id.as_deref() {
        if expected != prev_activation_id {
            return json_error(
                StatusCode::CONFLICT,
                "FUNCTION_ACTIVATION_CONFLICT",
                format!(
                    "Function activation CAS conflict: expected {expected}, observed {prev_activation_id}"
                ),
            );
        }
    }
    let previous_generation = current
        .authority
        .as_ref()
        .map(|a| a.activation_generation)
        .unwrap_or(0);
    let new_activation_id = Uuid::new_v4().to_string();
    let mut absent_config = current
        .config
        .as_object()
        .cloned()
        .unwrap_or_else(|| default_config().as_object().cloned().unwrap_or_default());
    absent_config.remove("version");
    absent_config.remove("activation_id");
    absent_config
        .entry("verify_jwt".to_owned())
        .or_insert(Value::Bool(true));
    let new_authority = ActivationAuthority {
        schema: ACTIVATION_SCHEMA.to_owned(),
        activation_id: new_activation_id.clone(),
        activation_generation: previous_generation + 1,
        previous_activation_id: current.authority.as_ref().map(|a| a.activation_id.clone()),
        target_state: "absent".to_owned(),
        artifact_sha256: None,
    };
    let project_dir = root.join(&project_ref);
    if project_dir.exists() {
        if let Err(err) =
            write_single_config_manifest(&project_dir, &slug, &absent_config, &new_authority)
        {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "FUNCTION_DELETE_FAILED",
                err,
            );
        }
        if let Err(err) = sync_project_release_member(&root, &project_ref, &slug, None) {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "FUNCTION_RELEASE_SYNC_FAILED",
                err,
            );
        }
    }
    if let Some(map) = state.mem.lock().functions.get_mut(&project_ref) {
        map.remove(&slug);
    }
    let mut receipt_config = absent_config;
    receipt_config.insert("activation_id".to_owned(), json!(new_activation_id));
    Json(json!({
        "success": true,
        "deleted": true,
        "project_ref": project_ref,
        "slug": slug,
        "expected_activation_id": req.expected_activation_id.unwrap_or(prev_activation_id),
        "activation_id": new_activation_id,
        "previous_active_version": prev_active_version,
        "active_version": "absent",
        "config": Value::Object(receipt_config),
    }))
    .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_projection_overlays_release_member_identity() {
        let state = FunctionState {
            config: json!({
                "verify_jwt": false,
                "bytecode": "off",
                "framework": "fetch",
                "background_routes": ["/"],
                "version": "138",
                "limits": {"timeout_ms": 300000}
            }),
            authority: Some(ActivationAuthority {
                schema: ACTIVATION_SCHEMA.to_owned(),
                activation_id: "c76048c0-55cd-41df-bdf9-a34dd3813924".to_owned(),
                activation_generation: 99,
                previous_activation_id: None,
                target_state: "active".to_owned(),
                artifact_sha256: Some("a".repeat(64)),
            }),
            absent: false,
        };
        let projection = function_config_projection(&state);
        assert_eq!(projection["active_version"], "138");
        assert_eq!(projection["version"], "138");
        assert_eq!(
            projection["activation_id"],
            "c76048c0-55cd-41df-bdf9-a34dd3813924"
        );
        assert_eq!(projection["background_routes"], json!(["/"]));
    }

    static FUNCTIONS_ROOT_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    fn test_state() -> Arc<ControlBffState> {
        use supacloud_meta_db::{
            ControlPlaneAuthResolver, InMemoryProjectCatalogStore, InMemoryStudioSessionStore,
            MemoryAuditSink, StudioSessionManager,
        };
        let sessions = StudioSessionManager::new(
            Arc::new(InMemoryStudioSessionStore::new()),
            "admin",
            "test-password",
        );
        let auth = ControlPlaneAuthResolver::new(
            Some("master-secret-token".to_owned()),
            sessions,
            Arc::new(InMemoryProjectCatalogStore::default()),
        );
        Arc::new(
            ControlBffState::new(
                auth,
                None,
                Arc::new(MemoryAuditSink::new()),
                "0123456789abcdef0123456789abcdef-enc-key",
                "edge-runtime",
                "http://127.0.0.1:8080",
                "http://127.0.0.1:9110",
            )
            .with_master_token(Some("master-secret-token".to_owned())),
        )
    }

    fn auth_headers() -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(
            "authorization",
            "Bearer master-secret-token".parse().unwrap(),
        );
        headers
    }

    fn uri(path: &str) -> Uri {
        path.parse().unwrap()
    }

    #[tokio::test]
    async fn publish_release_writes_runtime_compatible_hybrid_manifest_and_updates_config_overlay()
    {
        let _guard = FUNCTIONS_ROOT_LOCK.lock().await;
        let root = tempfile::tempdir().unwrap();
        std::env::set_var("SUPACLOUD_FUNCTIONS_DIR", root.path());
        let project = root.path().join("demo");
        let version_dir = project.join(".versions").join("worker").join("1");
        std::fs::create_dir_all(version_dir.join("src")).unwrap();
        let code = "export default function handler() { return new Response('ok'); }";
        std::fs::write(version_dir.join("index.js"), code).unwrap();
        std::fs::write(version_dir.join("src").join(".supacloud-entry.js"), code).unwrap();
        let artifact_sha = sha256_hex(code.as_bytes());
        let metadata = json!({
            "version": "1",
            "verify_jwt": false,
            "bytecode": "off",
            "artifact_sha256": artifact_sha,
            "background_routes": ["/"],
            "entrypoint": null,
            "framework": "fetch",
            "limits": {"timeout_ms": 300000}
        });
        std::fs::write(
            version_dir.join(VERSION_METADATA_FILE),
            serde_json::to_vec_pretty(&metadata).unwrap(),
        )
        .unwrap();

        let state = test_state();
        let mutation_id = "11111111-1111-4111-8111-111111111111";
        let request = PublishReleaseRequest {
            mutation_id: mutation_id.to_owned(),
            expected_release_id: None,
            allow_removed_functions: false,
            functions: vec![ReleaseFunctionInput {
                slug: "worker".to_owned(),
                version: "1".to_owned(),
                expected_activation_id: "legacy".to_owned(),
            }],
        };
        let response = publish_function_release(
            State(state.clone()),
            Path("demo".to_owned()),
            Method::POST,
            uri("/v1/projects/demo/function-releases"),
            auth_headers(),
            Json(request),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let status: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(status["active_release_id"], mutation_id);
        assert_eq!(status["generation"], 1);
        assert_eq!(status["functions"][0]["version"], "1");
        assert_eq!(status["mutation"]["status"], "succeeded");

        let manifest_path = project.join(RELEASE_FILE);
        let manifest: Value =
            serde_json::from_slice(&std::fs::read(&manifest_path).unwrap()).unwrap();
        let mut release_config = manifest.clone();
        let authority = release_config
            .as_object_mut()
            .unwrap()
            .remove("_supacloud_activation")
            .unwrap();
        assert_eq!(authority["activation_id"], mutation_id);
        assert_eq!(
            authority["artifact_sha256"],
            stable_sha256(&release_config).unwrap()
        );
        assert_eq!(manifest["members"]["worker"]["slug"], "worker");
        assert_eq!(manifest["members"]["worker"]["version"], "1");
        assert_eq!(manifest["members"]["worker"]["config"]["version"], "1");
        assert_eq!(
            manifest["members"]["worker"]["config"]["background_routes"],
            json!(["/"])
        );
        assert!(project
            .join(".activation-generations")
            .join("_project-release")
            .join(format!("{mutation_id}.json"))
            .exists());

        let config_response = get_function_config(
            State(state),
            Path(("demo".to_owned(), "worker".to_owned())),
            Method::GET,
            uri("/v1/projects/demo/functions/worker/config"),
            auth_headers(),
        )
        .await;
        assert_eq!(config_response.status(), StatusCode::OK);
        let config_body = axum::body::to_bytes(config_response.into_body(), usize::MAX)
            .await
            .unwrap();
        let config: Value = serde_json::from_slice(&config_body).unwrap();
        assert_eq!(config["project_ref"], "demo");
        assert_eq!(config["slug"], "worker");
        assert_eq!(config["active_version"], "1");
        assert_eq!(config["version"], "1");
        assert_eq!(config["background_routes"], json!(["/"]));
        std::env::remove_var("SUPACLOUD_FUNCTIONS_DIR");
    }

    #[test]
    fn release_status_projects_hybrid_manifest_fields() {
        let release = StoredRelease {
            schema: RELEASE_SCHEMA.to_owned(),
            project_ref: "demo".to_owned(),
            mutation_id: "37f4ea50-df81-4850-a8cc-cf2a7fc5528e".to_owned(),
            request_fingerprint: "a".repeat(64),
            members: BTreeMap::from([(
                "worker".to_owned(),
                StoredReleaseMember {
                    config: json!({"version": "138"}),
                    authority: ActivationAuthority {
                        schema: ACTIVATION_SCHEMA.to_owned(),
                        activation_id: "c76048c0-55cd-41df-bdf9-a34dd3813924".to_owned(),
                        activation_generation: 99,
                        previous_activation_id: None,
                        target_state: "active".to_owned(),
                        artifact_sha256: Some("b".repeat(64)),
                    },
                    slug: Some("worker".to_owned()),
                    version: Some("138".to_owned()),
                    activation_id: Some("c76048c0-55cd-41df-bdf9-a34dd3813924".to_owned()),
                    artifact_sha256: Some("b".repeat(64)),
                },
            )]),
            authority: Some(ActivationAuthority {
                schema: ACTIVATION_SCHEMA.to_owned(),
                activation_id: "37f4ea50-df81-4850-a8cc-cf2a7fc5528e".to_owned(),
                activation_generation: 112,
                previous_activation_id: None,
                target_state: "active".to_owned(),
                artifact_sha256: Some("c".repeat(64)),
            }),
            previous_release_id: None,
            activation_generation: Some(112),
            manifest_sha256: Some("d".repeat(64)),
        };
        let status = release_status_json("demo", Some(&release), None);
        assert_eq!(status["active_release_id"], release.mutation_id);
        assert_eq!(status["generation"], 112);
        assert_eq!(status["functions"][0]["version"], "138");
    }

    #[tokio::test]
    async fn list_get_deploy_patch_and_delete_functions_on_disk_with_auto_cas() {
        let _guard = FUNCTIONS_ROOT_LOCK.lock().await;
        let root = tempfile::tempdir().unwrap();
        std::env::set_var("SUPACLOUD_FUNCTIONS_DIR", root.path());
        let state = test_state();

        // 1. Absent function returns 404 on GET /functions/{slug}
        let missing = get_project_function(
            State(state.clone()),
            Path(("demo".to_owned(), "cards".to_owned())),
            Method::GET,
            uri("/v1/projects/demo/functions/cards"),
            auth_headers(),
        )
        .await;
        assert_eq!(missing.status(), StatusCode::NOT_FOUND);

        // 2. Deploy prebundled function (>10 MiB payload support check via >10MB buffer)
        let mut big_code = String::from(
            "export default function handler() { return new Response('ok'); }
// ",
        );
        big_code.push_str(&"x".repeat(11 * 1024 * 1024));
        let expected_sha = sha256_hex(big_code.as_bytes());
        let deploy_resp = deploy_project_function(
            State(state.clone()),
            Path(("demo".to_owned(), "cards".to_owned())),
            Method::POST,
            uri("/v1/projects/demo/functions/cards"),
            auth_headers(),
            Json(DeployProjectFunctionRequest {
                code: big_code,
                prebundled: true,
                expected_sha256: Some(expected_sha.clone()),
                artifact_sha256: None,
                expected_active_version: Some("absent".to_owned()),
                expected_activation_id: Some("legacy".to_owned()),
                verify_jwt: Some(false),
                bytecode: None,
                compat_epoch: None,
                compat_flags: None,
                background_routes: None,
                framework: Some("fetch".to_owned()),
                capabilities: None,
                limits: None,
                minify: None,
            }),
        )
        .await;
        assert_eq!(deploy_resp.status(), StatusCode::OK);
        let deploy_body = axum::body::to_bytes(deploy_resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let receipt: Value = serde_json::from_slice(&deploy_body).unwrap();
        assert_eq!(receipt["success"], true);
        assert_eq!(receipt["project_ref"], "demo");
        assert_eq!(receipt["slug"], "cards");
        assert_eq!(receipt["previous_active_version"], "absent");
        assert_eq!(receipt["expected_activation_id"], "legacy");
        assert_eq!(receipt["active_version"], "1");
        assert_eq!(receipt["version"], "1");
        assert_eq!(receipt["config"]["version"], "1");
        assert_eq!(receipt["config"]["verify_jwt"], false);
        let act_id = receipt["activation_id"].as_str().unwrap().to_owned();
        assert!(is_uuid_v4(&act_id));
        assert_eq!(receipt["config"]["activation_id"], act_id);

        // 3. GET /functions lists the deployed function with integer version + activation_id
        let list_resp = list_project_functions(
            State(state.clone()),
            Path("demo".to_owned()),
            Method::GET,
            uri("/v1/projects/demo/functions"),
            auth_headers(),
        )
        .await;
        assert_eq!(list_resp.status(), StatusCode::OK);
        let list_body = axum::body::to_bytes(list_resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let list: Value = serde_json::from_slice(&list_body).unwrap();
        let arr = list.as_array().unwrap();
        assert_eq!(arr.len(), 1);
        assert_eq!(arr[0]["slug"], "cards");
        assert_eq!(arr[0]["version"], 1);
        assert_eq!(arr[0]["activation_id"], act_id);
        assert_eq!(arr[0]["verify_jwt"], false);

        // 4. GET /functions/{slug} returns active identity
        let get_resp = get_project_function(
            State(state.clone()),
            Path(("demo".to_owned(), "cards".to_owned())),
            Method::GET,
            uri("/v1/projects/demo/functions/cards"),
            auth_headers(),
        )
        .await;
        assert_eq!(get_resp.status(), StatusCode::OK);
        let get_body = axum::body::to_bytes(get_resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let info: Value = serde_json::from_slice(&get_body).unwrap();
        assert_eq!(info["active_version"], "1");
        assert_eq!(info["activation_id"], act_id);

        // 5. Stale CAS deploy is rejected with 409
        let conflict = deploy_project_function(
            State(state.clone()),
            Path(("demo".to_owned(), "cards".to_owned())),
            Method::POST,
            uri("/v1/projects/demo/functions/cards"),
            auth_headers(),
            Json(DeployProjectFunctionRequest {
                code: "export default () => new Response('v2');".to_owned(),
                prebundled: true,
                expected_sha256: None,
                artifact_sha256: None,
                expected_active_version: Some("absent".to_owned()),
                expected_activation_id: Some("legacy".to_owned()),
                verify_jwt: None,
                bytecode: None,
                compat_epoch: None,
                compat_flags: None,
                background_routes: None,
                framework: None,
                capabilities: None,
                limits: None,
                minify: None,
            }),
        )
        .await;
        assert_eq!(conflict.status(), StatusCode::CONFLICT);

        // 6. PATCH /functions/{slug}/config updates verify_jwt and rotates activation_id
        let patch_resp = patch_function_config(
            State(state.clone()),
            Path(("demo".to_owned(), "cards".to_owned())),
            Method::PATCH,
            uri("/v1/projects/demo/functions/cards/config"),
            auth_headers(),
            Json(json!({
                "expected_activation_id": act_id,
                "verify_jwt": true,
            })),
        )
        .await;
        assert_eq!(patch_resp.status(), StatusCode::OK);
        let patch_body = axum::body::to_bytes(patch_resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let patch_json: Value = serde_json::from_slice(&patch_body).unwrap();
        assert_eq!(patch_json["success"], true);
        assert_eq!(patch_json["verify_jwt"], true);
        let act_id_2 = patch_json["activation_id"].as_str().unwrap().to_owned();
        assert_ne!(act_id_2, act_id);

        // 7. DELETE /functions/{slug} with CAS removes from list and returns absent receipt
        let del_resp = delete_project_function(
            State(state.clone()),
            Path(("demo".to_owned(), "cards".to_owned())),
            Method::DELETE,
            uri("/v1/projects/demo/functions/cards"),
            auth_headers(),
            Bytes::from(
                serde_json::to_vec(&json!({ "expected_activation_id": act_id_2 })).unwrap(),
            ),
        )
        .await;
        assert_eq!(del_resp.status(), StatusCode::OK);
        let del_body = axum::body::to_bytes(del_resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let del_json: Value = serde_json::from_slice(&del_body).unwrap();
        assert_eq!(del_json["success"], true);
        assert_eq!(del_json["previous_active_version"], "1");
        assert_eq!(del_json["active_version"], "absent");
        assert!(del_json["config"].get("version").is_none());

        let after_list = list_project_functions(
            State(state),
            Path("demo".to_owned()),
            Method::GET,
            uri("/v1/projects/demo/functions"),
            auth_headers(),
        )
        .await;
        let after_body = axum::body::to_bytes(after_list.into_body(), usize::MAX)
            .await
            .unwrap();
        let after_arr: Value = serde_json::from_slice(&after_body).unwrap();
        assert_eq!(after_arr.as_array().unwrap().len(), 0);
        std::env::remove_var("SUPACLOUD_FUNCTIONS_DIR");
    }
}
