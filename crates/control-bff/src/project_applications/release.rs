use super::routes::*;
use super::*;

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

pub(super) struct UploadPart {
    pub(super) filename: Option<String>,
    pub(super) content: Vec<u8>,
}

pub(super) fn parse_multipart_upload(
    content_type: &str,
    body: &[u8],
) -> Result<BTreeMap<String, UploadPart>, Response> {
    let lower = content_type.to_ascii_lowercase();
    if !lower.starts_with("multipart/form-data") {
        return Err(app_error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "APPLICATION_RELEASE_CONTENT_TYPE",
            "Application release upload requires multipart/form-data",
        ));
    }
    let boundary = content_type
        .split(';')
        .skip(1)
        .find_map(|part| {
            let part = part.trim();
            if part
                .get(..9)
                .is_some_and(|prefix| prefix.eq_ignore_ascii_case("boundary="))
            {
                let value = part[9..].trim().trim_matches('"');
                if !value.is_empty() && value.len() <= 200 {
                    return Some(value.to_owned());
                }
            }
            None
        })
        .ok_or_else(|| {
            app_error(
                StatusCode::BAD_REQUEST,
                "APPLICATION_RELEASE_UPLOAD_INVALID",
                "Invalid application release upload",
            )
        })?;
    let delimiter = format!("--{boundary}");
    let delimiter_bytes = delimiter.as_bytes();
    let mut cursor = find_subslice(body, delimiter_bytes).ok_or_else(|| {
        app_error(
            StatusCode::BAD_REQUEST,
            "APPLICATION_RELEASE_UPLOAD_INVALID",
            "Invalid application release upload",
        )
    })?;
    cursor += delimiter_bytes.len();
    let mut parts = BTreeMap::new();
    loop {
        if body.get(cursor..cursor + 2) == Some(b"--") {
            break;
        }
        if body.get(cursor..cursor + 2) != Some(b"\r\n") {
            return Err(app_error(
                StatusCode::BAD_REQUEST,
                "APPLICATION_RELEASE_UPLOAD_INVALID",
                "Invalid application release upload",
            ));
        }
        cursor += 2;
        let separator = format!("\r\n{delimiter}");
        let next = find_subslice(&body[cursor..], separator.as_bytes())
            .map(|offset| cursor + offset)
            .ok_or_else(|| {
                app_error(
                    StatusCode::BAD_REQUEST,
                    "APPLICATION_RELEASE_UPLOAD_INVALID",
                    "Invalid application release upload",
                )
            })?;
        let part = &body[cursor..next];
        let header_end = find_subslice(part, b"\r\n\r\n").ok_or_else(|| {
            app_error(
                StatusCode::BAD_REQUEST,
                "APPLICATION_RELEASE_UPLOAD_INVALID",
                "Invalid application release upload",
            )
        })?;
        let header_text = std::str::from_utf8(&part[..header_end]).map_err(|_| {
            app_error(
                StatusCode::BAD_REQUEST,
                "APPLICATION_RELEASE_UPLOAD_INVALID",
                "Invalid application release upload",
            )
        })?;
        let mut name: Option<String> = None;
        let mut filename: Option<String> = None;
        for line in header_text.split("\r\n") {
            let Some((header_name, header_value)) = line.split_once(':') else {
                continue;
            };
            if !header_name
                .trim()
                .eq_ignore_ascii_case("content-disposition")
            {
                continue;
            }
            for attribute in header_value.split(';').skip(1) {
                let attribute = attribute.trim();
                let Some((key, value)) = attribute.split_once('=') else {
                    continue;
                };
                let key = key.trim();
                let value = value.trim().trim_matches('"');
                if key.eq_ignore_ascii_case("name") {
                    name = Some(value.to_owned());
                } else if key.eq_ignore_ascii_case("filename") {
                    filename = Some(value.to_owned());
                }
            }
        }
        let Some(name) = name else {
            return Err(app_error(
                StatusCode::BAD_REQUEST,
                "APPLICATION_RELEASE_UPLOAD_INVALID",
                "Invalid application release upload",
            ));
        };
        if parts.contains_key(&name) {
            return Err(app_error(
                StatusCode::BAD_REQUEST,
                "APPLICATION_RELEASE_UPLOAD_INVALID",
                "Invalid application release upload",
            ));
        }
        parts.insert(
            name,
            UploadPart {
                filename,
                content: part[header_end + 4..].to_vec(),
            },
        );
        cursor = next + 2 + delimiter_bytes.len();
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
