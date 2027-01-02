use super::config::*;
use super::release::*;
use super::*;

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
                                "activation_id": UNINITIALIZED_ACTIVATION_ID,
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
                "activation_id": UNINITIALIZED_ACTIVATION_ID,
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

pub(super) fn write_single_config_manifest(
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
    )?;
    // 追加激活世代日志，供函数版本保留策略验证旧版本确实曾经激活。
    if !is_safe_segment(&authority.activation_id, true) || authority.activation_id.starts_with('.')
    {
        return Err("activation_id is invalid for generation journal".to_owned());
    }
    let journal_dir = project_dir.join(".activation-generations").join(slug);
    fs::create_dir_all(&journal_dir)
        .map_err(|e| format!("create activation generation dir failed: {e}"))?;
    atomic_write(
        &journal_dir.join(format!("{}.json", authority.activation_id)),
        &bytes,
        0o444,
    )
}

pub(super) fn prune_obsolete_function_versions(root: &FsPath, project_ref: &str, slug: &str) {
    let policy = supacloud_fs_authority::FunctionRetentionPolicy::from_env();
    match supacloud_fs_authority::prune_function_slug(root, project_ref, slug, policy.keep_versions)
    {
        Ok(removed) if !removed.is_empty() => {
            tracing::info!(
                project_ref,
                slug,
                removed = removed.len(),
                "pruned obsolete function versions"
            );
        }
        Ok(_) => {}
        Err(err) => {
            tracing::warn!(project_ref, slug, %err, "failed to prune obsolete function versions");
        }
    }
}

pub(super) struct ReleaseMemberUpdate {
    config: Map<String, Value>,
    authority: ActivationAuthority,
    version: String,
    artifact_sha: Option<String>,
}

pub(super) fn sync_project_release_member(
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

pub(super) async fn enforce_function_capacity_budget(
    state: &ControlBffState,
    root: &FsPath,
    project_ref: &str,
    current_absent: bool,
    validated_patch: &Map<String, Value>,
) -> Result<(), Response> {
    let budget = if let Some(pool) = state.meta_pool.as_ref() {
        if let Ok(client) = pool.inner().get().await {
            client
                .query_opt(
                    "SELECT budget FROM public.tenant_capacity_policies WHERE project_ref = $1 LIMIT 1",
                    &[&project_ref],
                )
                .await
                .ok()
                .flatten()
                .and_then(|r| r.try_get::<_, Value>(0).ok())
        } else {
            None
        }
    } else {
        state.mem.lock().capacity_policies.get(project_ref).cloned()
    };
    let Some(budget) = budget else {
        return Ok(());
    };
    if budget.get("pressure").and_then(Value::as_str) == Some("exhausted") {
        return Err(json_error(
            StatusCode::TOO_MANY_REQUESTS,
            "CAPACITY_EXHAUSTED",
            "Project capacity budget is exhausted",
        ));
    }
    if current_absent {
        if let Some(max_fns) = budget.get("max_functions").and_then(Value::as_u64) {
            let existing = collect_disk_functions(root, project_ref)
                .map(|items| items.len() as u64)
                .unwrap_or(0);
            if existing >= max_fns {
                return Err(json_error(
                    StatusCode::TOO_MANY_REQUESTS,
                    "CAPACITY_EXHAUSTED",
                    format!("Project max_functions quota ({max_fns}) exceeded"),
                ));
            }
        }
    }
    if let (Some(max_mem), Some(req_mem)) = (
        budget.get("max_memory_mib").and_then(Value::as_u64),
        validated_patch
            .get("limits")
            .and_then(|l| l.get("memory_mib"))
            .and_then(Value::as_u64),
    ) {
        if req_mem > max_mem {
            return Err(json_error(
                StatusCode::UNPROCESSABLE_ENTITY,
                "CAPACITY_MEMORY_LIMIT_EXCEEDED",
                format!("Requested memory_mib ({req_mem}) exceeds project budget ({max_mem})"),
            ));
        }
    }
    Ok(())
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
    if let Err(resp) = enforce_function_capacity_budget(
        &state,
        &root,
        &project_ref,
        current.absent,
        &validated_patch,
    )
    .await
    {
        return resp;
    }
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
        let matches_uninitialized =
            expected_activation == "legacy" && prev_activation_id == UNINITIALIZED_ACTIVATION_ID;
        if expected_activation != prev_activation_id && !matches_uninitialized {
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
    prune_obsolete_function_versions(&root, &project_ref, &slug);
    let _ = state
        .publish_function_slug_to_cluster(
            &root,
            &project_ref,
            &slug,
            Some(&version_text),
            new_authority.activation_generation,
        )
        .await;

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

#[derive(Debug, Deserialize)]
pub struct DeployProjectFunctionBundleRequest {
    pub files: BTreeMap<String, String>,
    #[serde(default)]
    pub entrypoint: Option<String>,
    #[serde(default)]
    pub minify: Option<bool>,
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
}

/// File-backed `POST /v1/projects/{project_ref}/functions/{slug}/bundle` for
/// multi-file Edge Function bundles (entrypoint + companion static/helper files).
pub async fn deploy_project_function_bundle(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, slug)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<DeployProjectFunctionBundleRequest>,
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
    if body.files.is_empty() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "Bundle files map must not be empty",
        );
    }
    let raw_entrypoint = body.entrypoint.as_deref().unwrap_or("index.ts");
    let entrypoint = match validate_bundle_relative_path(raw_entrypoint) {
        Ok(path) => path,
        Err(err) => return json_error(StatusCode::BAD_REQUEST, "400", err),
    };

    let mut normalized_files = BTreeMap::new();
    let mut total_bytes: usize = 0;
    for (raw_path, content) in body.files {
        let normalized = match validate_bundle_relative_path(&raw_path) {
            Ok(path) => path,
            Err(err) => return json_error(StatusCode::BAD_REQUEST, "400", err),
        };
        total_bytes = total_bytes.saturating_add(content.len());
        if total_bytes > MAX_FUNCTION_CODE_BYTES {
            return json_error(
                StatusCode::BAD_REQUEST,
                "400",
                "Function bundle exceeds maximum allowed size",
            );
        }
        if normalized_files
            .insert(normalized.clone(), content)
            .is_some()
        {
            return json_error(
                StatusCode::BAD_REQUEST,
                "400",
                format!("Duplicate normalized bundle file path: {normalized}"),
            );
        }
    }

    let Some(entry_source) = normalized_files.get(&entrypoint).cloned() else {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            format!("Bundle files map is missing entrypoint '{entrypoint}'"),
        );
    };
    if entry_source.len() < 10 {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "Function entrypoint source is too short",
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
    if let Err(resp) = enforce_function_capacity_budget(
        &state,
        &root,
        &project_ref,
        current.absent,
        &validated_patch,
    )
    .await
    {
        return resp;
    }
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
        let matches_uninitialized =
            expected_activation == "legacy" && prev_activation_id == UNINITIALIZED_ACTIVATION_ID;
        if expected_activation != prev_activation_id && !matches_uninitialized {
            return json_error(
                StatusCode::CONFLICT,
                "FUNCTION_ACTIVATION_CONFLICT",
                format!(
                    "Function activation CAS conflict: expected {expected_activation}, observed {prev_activation_id}"
                ),
            );
        }
    }

    let (artifact_sha256, artifact_code, bundle_size_bytes) = match bundle_function_files(
        &state.edge_runtime_bin,
        &normalized_files,
        &entrypoint,
        body.minify.unwrap_or(false),
    )
    .await
    {
        Ok(result) => result,
        Err(err) => return json_error(StatusCode::UNPROCESSABLE_ENTITY, "BUNDLE_FAILED", err),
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
    let file_count = normalized_files.len();
    let stage_dir = version_root.join(format!(".pending-{version_text}-{}", Uuid::new_v4()));
    let write_result = (|| -> Result<(), String> {
        let stage_src_dir = stage_dir.join("src");
        fs::create_dir_all(&stage_src_dir).map_err(|e| format!("create stage dir failed: {e}"))?;
        write_file_mode(&stage_dir.join("index.js"), artifact_code.as_bytes(), 0o644)?;
        let content_name = format!("index.{}.js", &artifact_sha256[..16]);
        write_file_mode(
            &stage_dir.join(content_name),
            artifact_code.as_bytes(),
            0o444,
        )?;
        write_file_mode(
            &stage_dir.join("index.src.ts"),
            entry_source.as_bytes(),
            0o644,
        )?;
        write_file_mode(
            &stage_src_dir.join(".supacloud-entry.js"),
            artifact_code.as_bytes(),
            0o444,
        )?;
        for (rel_path, content) in &normalized_files {
            if rel_path == &entrypoint {
                continue;
            }
            let dest = stage_src_dir.join(rel_path);
            if let Some(parent) = dest.parent() {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("create companion dir for {rel_path} failed: {e}"))?;
            }
            write_file_mode(&dest, content.as_bytes(), 0o644)?;
        }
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
    prune_obsolete_function_versions(&root, &project_ref, &slug);
    let _ = state
        .publish_function_slug_to_cluster(
            &root,
            &project_ref,
            &slug,
            Some(&version_text),
            new_authority.activation_generation,
        )
        .await;

    let mut receipt_config = config.clone();
    receipt_config.insert("activation_id".to_owned(), json!(new_activation_id));
    Json(json!({
        "ok": true,
        "success": true,
        "project_ref": project_ref,
        "slug": slug,
        "entrypoint": entrypoint,
        "bundled": true,
        "files": file_count,
        "previous_active_version": prev_active_version,
        "expected_activation_id": body.expected_activation_id.unwrap_or(prev_activation_id),
        "activation_id": new_activation_id,
        "active_version": version_text,
        "version": version_text,
        "artifact_sha256": artifact_sha256,
        "bundle_hash": artifact_sha256,
        "bundle_size_bytes": bundle_size_bytes,
        "verify_jwt": config.get("verify_jwt").and_then(Value::as_bool).unwrap_or(true),
        "background_routes": config.get("background_routes").cloned().unwrap_or_else(|| json!([])),
        "framework": config.get("framework").and_then(Value::as_str).unwrap_or("fetch"),
        "capabilities": config.get("capabilities").cloned().unwrap_or_else(|| json!({})),
        "limits": config.get("limits").cloned().unwrap_or_else(|| json!({})),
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
    let patch_gen = new_authority.activation_generation;
    let patch_ver = version_text.clone();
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
        let _ = state
            .publish_function_slug_to_cluster(
                &root,
                &project_ref,
                &slug,
                Some(&patch_ver),
                patch_gen,
            )
            .await;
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
pub(super) struct DeleteProjectFunctionRequest {
    #[serde(default)]
    pub(super) expected_activation_id: Option<String>,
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
        let _ = state
            .publish_function_slug_to_cluster(
                &root,
                &project_ref,
                &slug,
                None,
                new_authority.activation_generation,
            )
            .await;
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

pub(crate) type FunctionsCompatInspection = (Vec<String>, Vec<String>, Vec<String>);

/// Inspects active Edge Functions for `project_ref` against `min_supported_epoch` and optionally
/// reactivates `auto_reactivatable` functions onto `target_epoch`.
/// Returns `(auto_reactivatable_slugs, hard_blocked_slugs, reactivated_slugs)`.
pub(crate) fn inspect_and_reactivate_project_functions_compat(
    project_ref: &str,
    min_supported_epoch: u32,
    target_epoch: u32,
    apply_reactivation: bool,
) -> Result<FunctionsCompatInspection, String> {
    if !valid_project_ref(project_ref) {
        return Ok((Vec::new(), Vec::new(), Vec::new()));
    }
    let root = functions_root();
    let listed = collect_disk_functions(&root, project_ref)?;
    let mut auto_reactivatable = Vec::new();
    let mut hard_blocked = Vec::new();
    let mut reactivated = Vec::new();

    for item in listed {
        let Some(slug) = item.get("slug").and_then(Value::as_str) else {
            continue;
        };
        if !valid_function_slug(slug) {
            continue;
        }
        let current = read_function_state(&root, project_ref, slug)?;
        if current.absent {
            continue;
        }
        let epoch = current
            .config
            .get("compat_epoch")
            .and_then(Value::as_u64)
            .map(|e| u32::try_from(e).unwrap_or(u32::MAX))
            .unwrap_or(target_epoch);

        let flags_valid = current
            .config
            .get("compat_flags")
            .map(|flags| {
                flags.is_null()
                    || flags.as_array().is_some_and(|arr| {
                        arr.iter().all(|v| {
                            v.as_str().is_some_and(|flag| {
                                supacloud_contracts::EDGE_RUNTIME_SUPPORTED_COMPAT_FLAGS
                                    .contains(&flag)
                            })
                        })
                    })
            })
            .unwrap_or(true);

        if !flags_valid {
            hard_blocked.push(slug.to_owned());
            continue;
        }
        if epoch < min_supported_epoch {
            auto_reactivatable.push(slug.to_owned());
            if apply_reactivation {
                let mut config =
                    current.config.as_object().cloned().unwrap_or_else(|| {
                        default_config().as_object().cloned().unwrap_or_default()
                    });
                config.insert("compat_epoch".to_owned(), json!(target_epoch));
                config.remove("activation_id");

                let prev_gen = current
                    .authority
                    .as_ref()
                    .map(|a| a.activation_generation)
                    .unwrap_or(0);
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
                    activation_id: Uuid::new_v4().to_string(),
                    activation_generation: prev_gen + 1,
                    previous_activation_id: current
                        .authority
                        .as_ref()
                        .map(|a| a.activation_id.clone()),
                    target_state: "active".to_owned(),
                    artifact_sha256: artifact_sha.clone(),
                };
                let project_dir = root.join(project_ref);
                write_single_config_manifest(&project_dir, slug, &config, &new_authority)?;
                sync_project_release_member(
                    &root,
                    project_ref,
                    slug,
                    Some(ReleaseMemberUpdate {
                        config,
                        authority: new_authority,
                        version: version_text,
                        artifact_sha,
                    }),
                )?;
                reactivated.push(slug.to_owned());
            }
        }
    }

    auto_reactivatable.sort();
    hard_blocked.sort();
    reactivated.sort();
    Ok((auto_reactivatable, hard_blocked, reactivated))
}
