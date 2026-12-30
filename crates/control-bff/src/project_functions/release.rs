use super::config::*;
use super::lifecycle::prune_obsolete_function_versions;
use super::*;

pub(super) fn release_status_json(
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
    pub(super) slug: String,
    pub(super) version: String,
    pub(super) expected_activation_id: String,
}

#[derive(Debug, Deserialize)]
pub struct PublishReleaseRequest {
    pub(super) mutation_id: String,
    pub(super) expected_release_id: Option<String>,
    #[serde(default)]
    pub(super) allow_removed_functions: bool,
    pub(super) functions: Vec<ReleaseFunctionInput>,
}

pub(super) fn config_from_metadata(metadata: &Value, version: &str) -> Result<Value, String> {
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

pub(super) fn read_version_artifact(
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

pub(super) fn release_member_config_value(
    metadata: &Value,
    version: &str,
) -> Result<Value, String> {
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
            || !is_uuid_v4(&entry.expected_activation_id)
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
    for entry in &inputs {
        prune_obsolete_function_versions(&root, &project_ref, &entry.slug);
    }
    let cas_members: Vec<(String, String)> = inputs
        .iter()
        .map(|entry| (entry.slug.clone(), entry.version.clone()))
        .collect();
    let _ = state
        .publish_function_release_to_cluster(&root, &project_ref, cas_members, generation)
        .await;
    let after = read_release(&root, &project_ref).ok().flatten();
    Json(release_status_json(
        &project_ref,
        after.as_ref(),
        Some(&body.mutation_id),
    ))
    .into_response()
}

pub(super) fn atomic_write(path: &FsPath, bytes: &[u8], mode: u32) -> Result<(), String> {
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

pub(super) fn is_canonical_sha256_hex(candidate: &str) -> bool {
    candidate.len() == 64
        && candidate
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

pub(super) fn observed_active_version(state: &FunctionState) -> String {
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

pub(super) fn function_list_entry(slug: &str, state: &FunctionState) -> Value {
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

pub(super) fn collect_disk_functions(
    root: &FsPath,
    project_ref: &str,
) -> Result<Vec<Value>, String> {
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
