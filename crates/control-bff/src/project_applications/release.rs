use super::routes::*;
use super::*;

pub(super) struct UploadPart {
    pub(super) filename: Option<String>,
    pub(super) content: Vec<u8>,
}

fn poll_ready_in_memory<F: std::future::Future>(fut: F) -> Option<F::Output> {
    let mut pinned = std::pin::pin!(fut);
    let mut cx = std::task::Context::from_waker(futures_util::task::noop_waker_ref());
    match pinned.as_mut().poll(&mut cx) {
        std::task::Poll::Ready(out) => Some(out),
        std::task::Poll::Pending => None,
    }
}

pub(super) fn parse_multipart_upload(
    content_type: &str,
    body: &[u8],
) -> Result<BTreeMap<String, UploadPart>, Response> {
    let lower = content_type.trim_start().to_ascii_lowercase();
    if !lower.starts_with("multipart/form-data") {
        return Err(app_error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "APPLICATION_RELEASE_CONTENT_TYPE",
            "Application release upload requires multipart/form-data",
        ));
    }
    let invalid = || {
        app_error(
            StatusCode::BAD_REQUEST,
            "APPLICATION_RELEASE_UPLOAD_INVALID",
            "Invalid application release upload",
        )
    };
    let boundary = multer::parse_boundary(content_type)
        .ok()
        .filter(|b| !b.is_empty() && b.len() <= 200)
        .ok_or_else(invalid)?;
    let stream = futures_util::stream::once(std::future::ready(Ok::<
        bytes::Bytes,
        std::convert::Infallible,
    >(
        bytes::Bytes::copy_from_slice(body),
    )));
    let mut multipart = multer::Multipart::new(stream, boundary);
    let mut parts = BTreeMap::new();
    let mut saw_part = false;
    loop {
        let next_field = poll_ready_in_memory(multipart.next_field())
            .ok_or_else(invalid)?
            .map_err(|_| invalid())?;
        let Some(field) = next_field else {
            break;
        };
        saw_part = true;
        let name = field
            .name()
            .filter(|n| !n.is_empty())
            .map(str::to_owned)
            .ok_or_else(invalid)?;
        if parts.contains_key(&name) {
            return Err(invalid());
        }
        let filename = field.file_name().map(str::to_owned);
        let content = poll_ready_in_memory(field.bytes())
            .ok_or_else(invalid)?
            .map_err(|_| invalid())?
            .to_vec();
        parts.insert(name, UploadPart { filename, content });
    }
    if !saw_part && !body.is_empty() && !body.windows(2).any(|w| w == b"--") {
        return Err(invalid());
    }
    Ok(parts)
}

fn valid_upload_relative_path(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= 1024
        && !path.starts_with('/')
        && !path.contains('\\')
        && !path.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}')
        && path
            .split('/')
            .all(|segment| !segment.is_empty() && segment != "." && segment != "..")
}

fn valid_expected_object_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 63
        && bytes[0].is_ascii_lowercase()
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

pub(crate) const APPLICATION_TAR_ZST_CONTENT_TYPE: &str =
    "application/vnd.supacloud.application-release.tar+zstd";

fn is_tar_zst_content_type(content_type: &str) -> bool {
    let media = content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    matches!(
        media.as_str(),
        "application/zstd"
            | "application/x-zstd"
            | "application/vnd.supacloud.application-release.tar+zstd"
    )
}

fn resolve_staging_root() -> Result<PathBuf, Response> {
    if let Some(explicit) = std::env::var("SUPACLOUD_CONTROL_BFF_UPLOAD_DIR")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .map(PathBuf::from)
    {
        if fs::create_dir_all(&explicit).is_ok() {
            return Ok(explicit);
        }
        return Err(app_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_RELEASE_UPLOAD_FAILED",
            "Application release staging is unavailable",
        ));
    }
    let default_dir = PathBuf::from("/var/lib/supacloud/upload-staging");
    if fs::create_dir_all(&default_dir).is_ok() {
        return Ok(default_dir);
    }
    let fallback = std::env::temp_dir().join("supacloud-control-bff-upload-staging");
    if fs::create_dir_all(&fallback).is_ok() {
        return Ok(fallback);
    }
    Err(app_error(
        StatusCode::SERVICE_UNAVAILABLE,
        "APPLICATION_RELEASE_UPLOAD_FAILED",
        "Application release staging is unavailable",
    ))
}

async fn upload_tar_zst_release(
    state: &ControlBffState,
    project_ref: String,
    application_id: String,
    headers: &HeaderMap,
    body: Bytes,
) -> Response {
    if body.is_empty() {
        return app_error(
            StatusCode::BAD_REQUEST,
            "APPLICATION_RELEASE_UPLOAD_INVALID",
            "Application release tar.zst archive cannot be empty",
        );
    }
    let expected_manifest_sha = match headers.get("x-supacloud-expected-manifest-sha256") {
        None => None,
        Some(raw) => match raw.to_str().ok().map(str::trim) {
            Some(val) if valid_sha256(val) => Some(val.to_owned()),
            _ => {
                return app_error(
                    StatusCode::BAD_REQUEST,
                    "APPLICATION_RELEASE_UPLOAD_INVALID",
                    "Invalid x-supacloud-expected-manifest-sha256 header",
                )
            }
        },
    };
    let staging_root = match resolve_staging_root() {
        Ok(dir) => dir,
        Err(resp) => return resp,
    };
    let staging = match tempfile::Builder::new()
        .prefix("supacloud-application-tarzst-")
        .tempdir_in(&staging_root)
    {
        Ok(dir) => dir,
        Err(_) => {
            return app_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "APPLICATION_RELEASE_UPLOAD_FAILED",
                "Application release staging is unavailable",
            )
        }
    };
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let archive_path = staging.path().join("bundle.tar.zst");
    let mut archive_file = match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&archive_path)
    {
        Ok(f) => f,
        Err(_) => {
            return app_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "APPLICATION_RELEASE_UPLOAD_FAILED",
                "Application release staging is unavailable",
            )
        }
    };
    if archive_file.write_all(&body).is_err() {
        return app_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_RELEASE_UPLOAD_FAILED",
            "Application release staging is unavailable",
        );
    }
    let mut rpc_payload = json!({
        "projectRef": project_ref,
        "applicationId": application_id,
        "archivePath": archive_path.to_string_lossy(),
    });
    if let Some(exp_sha) = expected_manifest_sha {
        rpc_payload["expectedManifestSha256"] = json!(exp_sha);
    }
    let result = opsd_rpc(state, "application.import_tar_zst", rpc_payload).await;
    drop(staging);
    match result {
        Ok(release) => (
            StatusCode::CREATED,
            Json(json!({
                "project_ref": project_ref,
                "application_id": application_id,
                "release": release,
            })),
        )
            .into_response(),
        Err(resp) => resp,
    }
}

pub(super) async fn upload_release_handler(
    state: &ControlBffState,
    project_ref: String,
    application_id: String,
    headers: &HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(resp) = validate_scope(&project_ref, &application_id) {
        return resp;
    }
    if body.len() > UPLOAD_MAX_BYTES {
        return app_error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "APPLICATION_RELEASE_UPLOAD_TOO_LARGE",
            "Application release upload exceeds size limit",
        );
    }
    if let Some(declared) = headers
        .get("content-length")
        .and_then(|value| value.to_str().ok())
    {
        if declared
            .parse::<usize>()
            .map(|len| len != body.len() || len == 0)
            .unwrap_or(true)
        {
            return app_error(
                StatusCode::BAD_REQUEST,
                "APPLICATION_RELEASE_UPLOAD_INVALID",
                "Invalid application release upload",
            );
        }
    }
    let content_type = headers
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("");
    if is_tar_zst_content_type(content_type) {
        return upload_tar_zst_release(state, project_ref, application_id, headers, body).await;
    }
    let parts = match parse_multipart_upload(content_type, &body) {
        Ok(parts) => parts,
        Err(resp) => return resp,
    };
    let Some(manifest_part) = parts.get("manifest") else {
        return app_error(
            StatusCode::BAD_REQUEST,
            "APPLICATION_RELEASE_UPLOAD_INVALID",
            "Invalid application release upload",
        );
    };
    let Some(objects_part) = parts.get("expected_objects") else {
        return app_error(
            StatusCode::BAD_REQUEST,
            "APPLICATION_RELEASE_UPLOAD_INVALID",
            "Invalid application release upload",
        );
    };
    if manifest_part.filename.is_some()
        || objects_part.filename.is_some()
        || manifest_part.content.len() > MANIFEST_MAX_BYTES
        || objects_part.content.len() > EXPECTED_OBJECTS_MAX_BYTES
    {
        return app_error(
            StatusCode::BAD_REQUEST,
            "APPLICATION_RELEASE_UPLOAD_INVALID",
            "Invalid application release upload",
        );
    }
    let manifest: Value = match serde_json::from_slice(&manifest_part.content) {
        Ok(value) => value,
        Err(_) => {
            return app_error(
                StatusCode::BAD_REQUEST,
                "APPLICATION_RELEASE_UPLOAD_INVALID",
                "Invalid application release upload",
            )
        }
    };
    let expected_objects: Value = match serde_json::from_slice(&objects_part.content) {
        Ok(value) => value,
        Err(_) => {
            return app_error(
                StatusCode::BAD_REQUEST,
                "APPLICATION_RELEASE_UPLOAD_INVALID",
                "Invalid application release upload",
            )
        }
    };
    let Some(expected_map) = expected_objects.as_object() else {
        return app_error(
            StatusCode::BAD_REQUEST,
            "APPLICATION_RELEASE_UPLOAD_INVALID",
            "Invalid application release upload",
        );
    };
    if expected_map.is_empty()
        || expected_map.len() > 32
        || expected_map.iter().any(|(name, digest)| {
            !valid_expected_object_name(name) || !digest.as_str().is_some_and(valid_sha256)
        })
    {
        return app_error(
            StatusCode::BAD_REQUEST,
            "APPLICATION_RELEASE_UPLOAD_INVALID",
            "Invalid application release upload",
        );
    }
    let plan_targets = manifest
        .pointer("/plan/targets")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if plan_targets
        .iter()
        .any(|target| target.get("kind").and_then(Value::as_str) == Some("function"))
    {
        return app_error(
            StatusCode::CONFLICT,
            "APPLICATION_RELEASE_FUNCTION_TARGET_UNSUPPORTED",
            "Function targets are not supported by application releases",
        );
    }
    let objects = manifest
        .get("objects")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if objects.is_empty() || objects.len() > 32 {
        return app_error(
            StatusCode::BAD_REQUEST,
            "APPLICATION_RELEASE_UPLOAD_INVALID",
            "Invalid application release upload",
        );
    }
    let mut inventory: Vec<(String, u64)> = Vec::new();
    let mut total_bytes: u64 = 0;
    for object in &objects {
        if object.get("entryKind").and_then(Value::as_str) == Some("compiled-module-factory") {
            return app_error(
                StatusCode::BAD_REQUEST,
                "APPLICATION_RELEASE_UPLOAD_INVALID",
                "Invalid application release upload",
            );
        }
        let Some(object_id) = object.get("objectId").and_then(Value::as_str) else {
            return app_error(
                StatusCode::BAD_REQUEST,
                "APPLICATION_RELEASE_UPLOAD_INVALID",
                "Invalid application release upload",
            );
        };
        let files = object
            .get("files")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if files.is_empty() || files.len() > 1024 || !valid_sha256(object_id) {
            return app_error(
                StatusCode::BAD_REQUEST,
                "APPLICATION_RELEASE_UPLOAD_INVALID",
                "Invalid application release upload",
            );
        }
        for file in files {
            let Some(path) = file.get("path").and_then(Value::as_str) else {
                return app_error(
                    StatusCode::BAD_REQUEST,
                    "APPLICATION_RELEASE_UPLOAD_INVALID",
                    "Invalid application release upload",
                );
            };
            let Some(bytes) = file.get("bytes").and_then(Value::as_u64) else {
                return app_error(
                    StatusCode::BAD_REQUEST,
                    "APPLICATION_RELEASE_UPLOAD_INVALID",
                    "Invalid application release upload",
                );
            };
            if !valid_upload_relative_path(path) || bytes > 500 * 1024 * 1024 {
                return app_error(
                    StatusCode::BAD_REQUEST,
                    "APPLICATION_RELEASE_UPLOAD_INVALID",
                    "Invalid application release upload",
                );
            }
            total_bytes = total_bytes.saturating_add(bytes);
            if total_bytes > 500 * 1024 * 1024 {
                return app_error(
                    StatusCode::BAD_REQUEST,
                    "APPLICATION_RELEASE_UPLOAD_INVALID",
                    "Invalid application release upload",
                );
            }
            inventory.push((format!("objects/{object_id}/{path}"), bytes));
        }
    }
    if parts.len() != inventory.len() + 2 {
        return app_error(
            StatusCode::BAD_REQUEST,
            "APPLICATION_RELEASE_UPLOAD_INVALID",
            "Invalid application release upload",
        );
    }
    let staging_root = std::env::var("SUPACLOUD_CONTROL_BFF_UPLOAD_DIR")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/var/lib/supacloud/upload-staging"));
    if fs::create_dir_all(&staging_root).is_err() {
        return app_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_RELEASE_UPLOAD_FAILED",
            "Application release staging is unavailable",
        );
    }
    let staging = match tempfile::Builder::new()
        .prefix("supacloud-application-upload-")
        .tempdir_in(&staging_root)
    {
        Ok(directory) => directory,
        Err(_) => {
            return app_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "APPLICATION_RELEASE_UPLOAD_FAILED",
                "Application release staging is unavailable",
            )
        }
    };
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let manifest_path = staging.path().join("delivery.manifest.json");
    let mut manifest_file = match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&manifest_path)
    {
        Ok(file) => file,
        Err(_) => {
            return app_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "APPLICATION_RELEASE_UPLOAD_FAILED",
                "Application release staging is unavailable",
            )
        }
    };
    if manifest_file.write_all(&manifest_part.content).is_err() {
        return app_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_RELEASE_UPLOAD_FAILED",
            "Application release staging is unavailable",
        );
    }
    for (path, bytes) in &inventory {
        let Some(part) = parts.get(path) else {
            return app_error(
                StatusCode::BAD_REQUEST,
                "APPLICATION_RELEASE_UPLOAD_INVALID",
                "Invalid application release upload",
            );
        };
        if part.filename.is_none() || part.content.len() as u64 != *bytes {
            return app_error(
                StatusCode::BAD_REQUEST,
                "APPLICATION_RELEASE_UPLOAD_INVALID",
                "Invalid application release upload",
            );
        }
        let dest = staging.path().join(path);
        if let Some(parent) = dest.parent() {
            if fs::create_dir_all(parent).is_err() {
                return app_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "APPLICATION_RELEASE_UPLOAD_FAILED",
                    "Application release staging is unavailable",
                );
            }
        }
        let mut file = match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&dest)
        {
            Ok(file) => file,
            Err(_) => {
                return app_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "APPLICATION_RELEASE_UPLOAD_FAILED",
                    "Application release staging is unavailable",
                )
            }
        };
        if file.write_all(&part.content).is_err() {
            return app_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "APPLICATION_RELEASE_UPLOAD_FAILED",
                "Application release staging is unavailable",
            );
        }
    }
    let manifest_path_str = manifest_path.to_string_lossy().into_owned();
    let result = opsd_rpc(
        state,
        "application.import_release",
        json!({
            "projectRef": project_ref,
            "applicationId": application_id,
            "manifestPath": manifest_path_str,
            "expectedObjects": expected_objects,
        }),
    )
    .await;
    drop(staging);
    match result {
        Ok(release) => (
            StatusCode::CREATED,
            Json(json!({
                "project_ref": project_ref,
                "application_id": application_id,
                "release": release,
            })),
        )
            .into_response(),
        Err(resp) => resp,
    }
}

pub(super) async fn list_releases_handler(
    state: &ControlBffState,
    project_ref: String,
    application_id: String,
    query: ReleaseListQuery,
) -> Response {
    if let Err(resp) = validate_scope(&project_ref, &application_id) {
        return resp;
    }
    let limit = query.limit.unwrap_or(50);
    if limit == 0 || limit > 100 {
        return app_error(
            StatusCode::BAD_REQUEST,
            "APPLICATION_REQUEST_INVALID",
            "Invalid release page size",
        );
    }
    if let Some(cursor) = query.cursor.as_deref() {
        if !valid_sha256(cursor) {
            return app_error(
                StatusCode::BAD_REQUEST,
                "APPLICATION_REQUEST_INVALID",
                "Invalid release cursor",
            );
        }
    }
    let mut payload = json!({
        "projectRef": project_ref,
        "applicationId": application_id,
        "limit": limit,
    });
    if let Some(cursor) = query.cursor {
        payload["cursor"] = json!(cursor);
    }
    match opsd_rpc(state, "application.list_releases", payload).await {
        Ok(inventory) => Json(inventory).into_response(),
        Err(resp) => resp,
    }
}

pub(super) async fn read_release_handler(
    state: &ControlBffState,
    project_ref: String,
    application_id: String,
    release_id: String,
) -> Response {
    if let Err(resp) = validate_scope(&project_ref, &application_id) {
        return resp;
    }
    if !valid_sha256(&release_id) {
        return app_error(
            StatusCode::BAD_REQUEST,
            "APPLICATION_REQUEST_INVALID",
            "Invalid application release id",
        );
    }
    let release = match opsd_rpc(
        state,
        "application.read_release",
        json!({
            "projectRef": project_ref,
            "applicationId": application_id,
            "releaseId": release_id,
        }),
    )
    .await
    {
        Ok(release) => release,
        Err(resp) => return resp,
    };
    if release.get("project_ref").and_then(Value::as_str) != Some(project_ref.as_str())
        || release.get("application_id").and_then(Value::as_str) != Some(application_id.as_str())
        || release.get("release_id").and_then(Value::as_str) != Some(release_id.as_str())
    {
        return app_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_RELEASE_INVALID",
            "Application release identity mismatch",
        );
    }
    Json(json!({
        "project_ref": project_ref,
        "application_id": application_id,
        "release": release,
    }))
    .into_response()
}

pub(super) async fn export_release_tar_zst_handler(
    state: &ControlBffState,
    project_ref: String,
    application_id: String,
    release_id: String,
) -> Response {
    if let Err(resp) = validate_scope(&project_ref, &application_id) {
        return resp;
    }
    if !valid_sha256(&release_id) {
        return app_error(
            StatusCode::BAD_REQUEST,
            "APPLICATION_REQUEST_INVALID",
            "Invalid application release id",
        );
    }
    let staging_root = match resolve_staging_root() {
        Ok(dir) => dir,
        Err(resp) => return resp,
    };
    let staging = match tempfile::Builder::new()
        .prefix("supacloud-application-export-")
        .tempdir_in(&staging_root)
    {
        Ok(dir) => dir,
        Err(_) => {
            return app_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "APPLICATION_RELEASE_EXPORT_FAILED",
                "Application release export staging is unavailable",
            )
        }
    };
    let output_path = staging.path().join("bundle.tar.zst");
    let exported = match opsd_rpc(
        state,
        "application.export_tar_zst",
        json!({
            "projectRef": project_ref,
            "applicationId": application_id,
            "releaseId": release_id,
            "outputPath": output_path.to_string_lossy(),
        }),
    )
    .await
    {
        Ok(val) => val,
        Err(resp) => return resp,
    };
    let Some(release) = exported.get("release") else {
        return app_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_RELEASE_INVALID",
            "Missing release metadata in export response",
        );
    };
    let Some(manifest_sha) = release
        .get("manifest_sha256")
        .and_then(Value::as_str)
        .filter(|s| valid_sha256(s))
    else {
        return app_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_RELEASE_INVALID",
            "Invalid manifest_sha256 in export response",
        );
    };
    if release.get("project_ref").and_then(Value::as_str) != Some(project_ref.as_str())
        || release.get("application_id").and_then(Value::as_str) != Some(application_id.as_str())
        || release.get("release_id").and_then(Value::as_str) != Some(release_id.as_str())
    {
        return app_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_RELEASE_INVALID",
            "Application release identity mismatch",
        );
    }
    let bytes = if output_path.is_file() {
        match fs::read(&output_path) {
            Ok(b) => b,
            Err(_) => {
                return app_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "APPLICATION_RELEASE_EXPORT_FAILED",
                    "Failed to read exported bundle.tar.zst",
                )
            }
        }
    } else if let Some(b64) = exported.get("archiveBase64").and_then(Value::as_str) {
        match base64::engine::general_purpose::STANDARD.decode(b64) {
            Ok(b) => b,
            Err(_) => {
                return app_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "APPLICATION_RELEASE_EXPORT_FAILED",
                    "Invalid archiveBase64 in export response",
                )
            }
        }
    } else {
        return app_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_RELEASE_EXPORT_FAILED",
            "Exported bundle payload missing",
        );
    };
    let computed_sha = sha256_hex(&bytes);
    if let Some(declared_sha) = exported.get("archiveSha256").and_then(Value::as_str) {
        if declared_sha != computed_sha {
            return app_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "APPLICATION_RELEASE_EXPORT_FAILED",
                "Exported bundle digest mismatch",
            );
        }
    }
    let mut response = (StatusCode::OK, Bytes::from(bytes)).into_response();
    let headers = response.headers_mut();
    headers.insert(
        "content-type",
        APPLICATION_TAR_ZST_CONTENT_TYPE.parse().unwrap(),
    );
    if let Ok(hv) = release_id.parse() {
        headers.insert("x-supacloud-release-id", hv);
    }
    if let Ok(hv) = manifest_sha.parse() {
        headers.insert("x-supacloud-manifest-sha256", hv);
    }
    if let Ok(hv) = computed_sha.parse() {
        headers.insert("x-supacloud-bundle-sha256", hv);
    }
    headers.insert("cache-control", "private, no-transform".parse().unwrap());
    response
}
