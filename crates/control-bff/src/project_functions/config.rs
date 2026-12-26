use super::*;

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

pub(super) fn validate_config_patch(patch: &Value) -> Result<Map<String, Value>, String> {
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
                    Some("fetch" | "hono" | "sveltekit-function")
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
                let Some(epoch) = value.as_u64() else {
                    return Err("Function config compat_epoch is invalid".to_owned());
                };
                if epoch < 2 {
                    return Err(format!(
                        "Function config compat_epoch {epoch} has been retired; compat_epoch must be >= 2"
                    ));
                }
                if epoch > 1_000_000 {
                    return Err("Function config compat_epoch is invalid".to_owned());
                }
            }
            "compat_flags" => {
                validate_compat_flags_array(value)?;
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
        if key == "compat_flags" {
            out.insert(
                key.clone(),
                Value::Array(validate_compat_flags_array(value)?),
            );
            continue;
        }
        out.insert(key.clone(), value.clone());
    }
    out.remove("entrypoint");
    Ok(out)
}

const SUPPORTED_EDGE_RUNTIME_COMPAT_FLAGS: &[&str] = &[
    "allow_shared_fetch_cache",
    "strict_fetch_cache_mode",
    "strict_fetch_redirect_error",
    "strict_response_type",
];

fn validate_compat_flags_array(value: &Value) -> Result<Vec<Value>, String> {
    let Some(arr) = value.as_array() else {
        return Err("Function config compat_flags is invalid".to_owned());
    };
    if arr.len() > 32 {
        return Err("Function config compat_flags exceeds maximum of 32 flags".to_owned());
    }
    let mut flags = Vec::with_capacity(arr.len());
    for entry in arr {
        let Some(flag) = entry.as_str() else {
            return Err("Function config compat_flags entries must be strings".to_owned());
        };
        if !SUPPORTED_EDGE_RUNTIME_COMPAT_FLAGS.contains(&flag) {
            return Err(format!(
                "Function config compat_flags contains unsupported or retired flag '{flag}'"
            ));
        }
        if flags.contains(&flag) {
            return Err(format!(
                "Function config compat_flags contains duplicate flag '{flag}'"
            ));
        }
        flags.push(flag);
    }
    if flags.contains(&"allow_shared_fetch_cache") && flags.contains(&"strict_fetch_cache_mode") {
        return Err(
            "Function config compat_flags cannot combine mutually exclusive flags 'strict_fetch_cache_mode' and 'allow_shared_fetch_cache'"
                .to_owned(),
        );
    }
    flags.sort_unstable();
    Ok(flags
        .into_iter()
        .map(|f| Value::String(f.to_owned()))
        .collect())
}

pub(super) fn next_function_version(
    root: &FsPath,
    project_ref: &str,
    slug: &str,
    current: &Value,
) -> u64 {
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

pub(super) fn write_file_mode(path: &FsPath, bytes: &[u8], mode: u32) -> Result<(), String> {
    let mut file =
        fs::File::create(path).map_err(|e| format!("create {} failed: {e}", path.display()))?;
    file.write_all(bytes)
        .map_err(|e| format!("write {} failed: {e}", path.display()))?;
    fs::set_permissions(path, fs::Permissions::from_mode(mode))
        .map_err(|e| format!("chmod {} failed: {e}", path.display()))?;
    Ok(())
}

pub(super) fn write_metadata_for_version(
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
