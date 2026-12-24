//! Legacy Management API `/v1/storage` 管理兼容层。
//!
//! 复用 data-gateway 原生 Storage 引擎，恢复 `packages/management-api` 退役后
//! 丢失的 bucket / 文件管理、状态探针与旧对象渲染别名。

use super::physical::{checkout_tenant_conn, checkout_tenant_pool};
use super::*;
use crate::server::{map_gateway_err, storage_principal, DataGatewayState};
use axum::body::to_bytes;
use axum::extract::{Path, RawQuery, State};
use axum::http::{header, HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use std::sync::Arc;
use supacloud_contracts::ApiPrincipalRole;
use supacloud_runtime_core::security::verify_internal_auth_header;

const LEGACY_MULTIPART_MAX_BYTES: usize = 64 * 1024 * 1024 + 1024 * 1024;
const MAX_JSON_BODY_BYTES: usize = 256 * 1024;

fn json_code_error(status: StatusCode, code: &str, message: impl Into<String>) -> Response {
    (
        status,
        Json(json!({ "message": message.into(), "code": code })),
    )
        .into_response()
}

fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|value| value.to_str().ok())
}

fn internal_auth_ok(state: &DataGatewayState, headers: &HeaderMap) -> bool {
    let Some(expected) = state.internal_token.as_deref() else {
        return false;
    };
    verify_internal_auth_header(
        header_str(headers, "x-supacloud-internal-auth"),
        header_str(headers, "authorization"),
        expected,
    )
}

async fn authorize_legacy_project(
    state: &DataGatewayState,
    project_ref: &str,
    headers: &HeaderMap,
) -> Result<ApiPrincipalRole, Response> {
    if internal_auth_ok(state, headers) {
        return Ok(ApiPrincipalRole::ServiceRole);
    }
    let tenant = state
        .snapshots
        .resolve_active_tenant(project_ref)
        .map_err(map_gateway_err)?;
    let role = storage_principal(state, &tenant, headers).map_err(map_gateway_err)?;
    if role != ApiPrincipalRole::ServiceRole {
        return Err(json_code_error(
            StatusCode::FORBIDDEN,
            "403",
            "Project service role or admin privileges required",
        ));
    }
    Ok(role)
}

async fn response_json(response: Response, limit: usize) -> Result<Value, Response> {
    let status = response.status();
    if !status.is_success() {
        return Err(response);
    }
    let bytes = to_bytes(response.into_body(), limit).await.map_err(|_| {
        json_code_error(
            StatusCode::BAD_GATEWAY,
            "502",
            "Upstream storage response exceeded limit",
        )
    })?;
    serde_json::from_slice(&bytes).map_err(|_| {
        json_code_error(
            StatusCode::BAD_GATEWAY,
            "502",
            "Upstream storage response was not valid JSON",
        )
    })
}

pub async fn legacy_storage_status(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
) -> Response {
    if !internal_auth_ok(&state, &headers) {
        return json_code_error(
            StatusCode::UNAUTHORIZED,
            "401",
            "Admin authentication required",
        );
    }
    Json(crate::storage_plane::serve_storage_status(&state.storage_cfg, &state.http).await)
        .into_response()
}

pub async fn legacy_default_buckets(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
) -> Response {
    if !internal_auth_ok(&state, &headers) {
        return json_code_error(
            StatusCode::UNAUTHORIZED,
            "401",
            "Admin authentication required",
        );
    }
    Json(Vec::<Value>::new()).into_response()
}

pub async fn legacy_list_buckets(
    State(state): State<Arc<DataGatewayState>>,
    Path(project_ref): Path<String>,
    headers: HeaderMap,
) -> Response {
    let role = match authorize_legacy_project(&state, &project_ref, &headers).await {
        Ok(role) => role,
        Err(resp) => return resp,
    };
    let response = super::routes::handle_bucket_routes(
        &state,
        Method::GET,
        &headers,
        &project_ref,
        role,
        "bucket",
        Body::empty(),
    )
    .await;
    let value = match response_json(response, 4 * 1024 * 1024).await {
        Ok(value) => value,
        Err(resp) => return resp,
    };
    let items: Vec<Value> = value
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|bucket| {
            let name = bucket
                .get("id")
                .or_else(|| bucket.get("name"))
                .and_then(Value::as_str)
                .unwrap_or("");
            !name.starts_with(".supacloud_")
        })
        .map(|mut bucket| {
            let revision = bucket
                .get("updated_at")
                .or_else(|| bucket.get("created_at"))
                .and_then(Value::as_str)
                .unwrap_or("0")
                .to_owned();
            if let Some(object) = bucket.as_object_mut() {
                object.insert("revision".to_owned(), json!(revision));
            }
            bucket
        })
        .collect();
    Json(items).into_response()
}

pub async fn legacy_create_bucket(
    State(state): State<Arc<DataGatewayState>>,
    Path(project_ref): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let role = match authorize_legacy_project(&state, &project_ref, &headers).await {
        Ok(role) => role,
        Err(resp) => return resp,
    };
    let bytes = match to_bytes(body, MAX_JSON_BODY_BYTES).await {
        Ok(bytes) => bytes,
        Err(_) => {
            return json_code_error(StatusCode::PAYLOAD_TOO_LARGE, "413", "Request body too large")
        }
    };
    let payload: Value = match serde_json::from_slice(&bytes) {
        Ok(payload) => payload,
        Err(_) => return json_code_error(StatusCode::BAD_REQUEST, "400", "Invalid JSON body"),
    };
    let name = payload
        .get("name")
        .or_else(|| payload.get("id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned);
    let Some(name) = name else {
        return json_code_error(StatusCode::BAD_REQUEST, "400", "Bucket name is required");
    };
    let is_public = payload
        .get("public")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let native_payload = json!({
        "id": payload.get("id").cloned().unwrap_or_else(|| json!(name.clone())),
        "name": name.clone(),
        "public": is_public,
        "file_size_limit": payload.get("file_size_limit").cloned().unwrap_or(Value::Null),
        "allowed_mime_types": payload.get("allowed_mime_types").cloned().unwrap_or(Value::Null),
    });
    let response = super::routes::handle_bucket_routes(
        &state,
        Method::POST,
        &headers,
        &project_ref,
        role,
        "bucket",
        Body::from(native_payload.to_string()),
    )
    .await;
    if !response.status().is_success() {
        return response;
    }
    Json(json!({ "id": name.clone(), "name": name, "public": is_public })).into_response()
}

pub async fn legacy_list_files(
    State(state): State<Arc<DataGatewayState>>,
    Path((project_ref, bucket)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let role = match authorize_legacy_project(&state, &project_ref, &headers).await {
        Ok(role) => role,
        Err(resp) => return resp,
    };
    let list_body = Body::from(r#"{"prefix":"","limit":1000,"offset":0}"#);
    let response = super::routes::handle_list_objects(
        &state,
        &headers,
        &project_ref,
        role,
        &bucket,
        list_body,
    )
    .await;
    let value = match response_json(response, 8 * 1024 * 1024).await {
        Ok(value) => value,
        Err(resp) => return resp,
    };
    let items: Vec<Value> = value
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .map(|item| {
            let metadata = item.get("metadata").cloned().unwrap_or_else(|| json!({}));
            let name = item
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let size = metadata
                .get("size")
                .or_else(|| metadata.get("contentLength"))
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let mime_type = metadata
                .get("mimetype")
                .or_else(|| metadata.get("contentType"))
                .and_then(Value::as_str)
                .unwrap_or("application/octet-stream")
                .to_owned();
            json!({
                "id": item.get("id").cloned().unwrap_or(Value::Null),
                "name": name,
                "size": size,
                "type": mime_type,
                "updated": item
                    .get("updated_at")
                    .or_else(|| item.get("created_at"))
                    .cloned()
                    .unwrap_or_else(|| json!("")),
                "metadata": metadata,
            })
        })
        .collect();
    Json(items).into_response()
}

fn query_param(query: Option<&str>, key: &str) -> Option<String> {
    let query = query?;
    url::form_urlencoded::parse(query.as_bytes())
        .filter(|(candidate, _)| candidate == key)
        .map(|(_, value)| value.into_owned())
        .last()
}

pub async fn legacy_download_file(
    State(state): State<Arc<DataGatewayState>>,
    Path((project_ref, bucket)): Path<(String, String)>,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
) -> Response {
    let role = match authorize_legacy_project(&state, &project_ref, &headers).await {
        Ok(role) => role,
        Err(resp) => return resp,
    };
    let Some(raw_path) = query_param(query.as_deref(), "path") else {
        return json_code_error(StatusCode::BAD_REQUEST, "400", "Missing file path");
    };
    let clean_key = match validate_bucket_and_key(&bucket, Some(&raw_path)) {
        Ok(Some(key)) => key,
        Ok(None) => return json_code_error(StatusCode::BAD_REQUEST, "400", "Invalid object path"),
        Err(resp) => return resp,
    };
    super::serve_native_object_download(
        &state,
        &Method::GET,
        &headers,
        &project_ref,
        role,
        &bucket,
        &clean_key,
        None,
        false,
        false,
    )
    .await
}

pub async fn legacy_delete_file(
    State(state): State<Arc<DataGatewayState>>,
    Path((project_ref, bucket)): Path<(String, String)>,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
) -> Response {
    let role = match authorize_legacy_project(&state, &project_ref, &headers).await {
        Ok(role) => role,
        Err(resp) => return resp,
    };
    let Some(raw_path) = query_param(query.as_deref(), "path") else {
        return json_code_error(StatusCode::BAD_REQUEST, "400", "Missing file path");
    };
    let clean_key = match validate_bucket_and_key(&bucket, Some(&raw_path)) {
        Ok(Some(key)) => key,
        Ok(None) => return json_code_error(StatusCode::BAD_REQUEST, "400", "Invalid object path"),
        Err(resp) => return resp,
    };
    let response = super::routes::handle_single_delete(
        &state,
        &headers,
        &project_ref,
        role,
        &bucket,
        &clean_key,
    )
    .await;
    if response.status().is_success() {
        Json(json!({ "success": true })).into_response()
    } else {
        response
    }
}

pub async fn legacy_delete_filename(
    State(state): State<Arc<DataGatewayState>>,
    Path((project_ref, bucket, filename)): Path<(String, String, String)>,
    headers: HeaderMap,
) -> Response {
    let role = match authorize_legacy_project(&state, &project_ref, &headers).await {
        Ok(role) => role,
        Err(resp) => return resp,
    };
    let clean_key = match validate_bucket_and_key(&bucket, Some(&filename)) {
        Ok(Some(key)) => key,
        Ok(None) => return json_code_error(StatusCode::BAD_REQUEST, "400", "Invalid object path"),
        Err(resp) => return resp,
    };
    let response = super::routes::handle_single_delete(
        &state,
        &headers,
        &project_ref,
        role,
        &bucket,
        &clean_key,
    )
    .await;
    if response.status().is_success() {
        Json(json!({ "success": true, "message": "File deleted successfully" })).into_response()
    } else {
        response
    }
}

pub async fn legacy_public_url(
    State(state): State<Arc<DataGatewayState>>,
    Path((project_ref, bucket)): Path<(String, String)>,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_legacy_project(&state, &project_ref, &headers).await {
        return resp;
    }
    let Some(raw_path) = query_param(query.as_deref(), "path") else {
        return json_code_error(StatusCode::BAD_REQUEST, "400", "Missing file path");
    };
    let clean_key = match validate_bucket_and_key(&bucket, Some(&raw_path)) {
        Ok(Some(key)) => key,
        Ok(None) => return json_code_error(StatusCode::BAD_REQUEST, "400", "Invalid object path"),
        Err(resp) => return resp,
    };
    let pool = match checkout_tenant_pool(&state, &project_ref).await {
        Ok(Some(pool)) => pool,
        Ok(None) => {
            return json_code_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "503",
                "Tenant storage database unavailable",
            )
        }
        Err(resp) => return resp,
    };
    let conn = match checkout_tenant_conn(&pool).await {
        Ok(conn) => conn,
        Err(resp) => return resp,
    };
    let row = conn
        .query_opt("SELECT public FROM storage.buckets WHERE id = $1", &[&bucket])
        .await
        .ok()
        .flatten();
    let Some(row) = row else {
        return json_code_error(StatusCode::NOT_FOUND, "404", "Bucket not found");
    };
    let is_public: bool = row.try_get(0).unwrap_or(false);
    if !is_public {
        return json_code_error(
            StatusCode::CONFLICT,
            "409",
            "Bucket must be public before copying a public URL",
        );
    }
    let scheme = header_str(&headers, "x-forwarded-proto")
        .and_then(|raw| raw.split(',').next())
        .map(str::trim)
        .filter(|value| matches!(*value, "http" | "https"))
        .unwrap_or("https");
    let base_domain = header_str(&headers, "x-supacloud-base-domain")
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            std::env::var("SUPACLOUD_BASE_DOMAIN")
                .or_else(|_| std::env::var("BASE_DOMAIN"))
                .ok()
                .map(|value| value.trim().to_owned())
                .filter(|value| !value.is_empty())
        })
        .unwrap_or_else(|| "example.com".to_owned());
    let encoded_key = clean_key
        .split('/')
        .map(percent_encode_segment)
        .collect::<Vec<_>>()
        .join("/");
    let public_url = format!(
        "{scheme}://{project_ref}.api.{base_domain}/storage/v1/object/public/{bucket}/{encoded_key}"
    );
    Json(json!({ "public_url": public_url })).into_response()
}

fn percent_encode_segment(segment: &str) -> String {
    let mut out = String::with_capacity(segment.len());
    for byte in segment.bytes() {
        let is_unreserved =
            byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~');
        if is_unreserved {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn extract_multipart_target(raw_content_type: &str, raw: &[u8]) -> Option<String> {
    let boundary = supacloud_dataplane_core::storage_helpers::extract_multipart_boundary(
        raw_content_type,
    )?;
    let delimiter = format!("--{boundary}");
    let delimiter_bytes = delimiter.as_bytes();
    let mut positions = Vec::new();
    let mut idx = 0usize;
    while idx + delimiter_bytes.len() <= raw.len() {
        if &raw[idx..idx + delimiter_bytes.len()] == delimiter_bytes {
            positions.push(idx);
            idx += delimiter_bytes.len();
        } else {
            idx += 1;
        }
    }
    let mut filename: Option<String> = None;
    let mut explicit_path: Option<String> = None;
    for window in positions.windows(2) {
        let mut part = &raw[window[0] + delimiter_bytes.len()..window[1]];
        if part.starts_with(b"--") {
            break;
        }
        part = part.strip_prefix(b"\r\n").or_else(|| part.strip_prefix(b"\n")).unwrap_or(part);
        part = part
            .strip_suffix(b"\r\n")
            .or_else(|| part.strip_suffix(b"\n"))
            .unwrap_or(part);
        let Some(split) = part
            .windows(4)
            .position(|w| w == b"\r\n\r\n")
            .map(|pos| (pos, 4))
            .or_else(|| {
                part.windows(2)
                    .position(|w| w == b"\n\n")
                    .map(|pos| (pos, 2))
            })
        else {
            continue;
        };
        let header_text = String::from_utf8_lossy(&part[..split.0]);
        let body = &part[split.0 + split.1..];
        let mut field_name = String::new();
        let mut part_filename: Option<String> = None;
        for line in header_text.lines() {
            let Some((name, value)) = line.split_once(':') else {
                continue;
            };
            if !name.trim().eq_ignore_ascii_case("content-disposition") {
                continue;
            }
            for attr in value.split(';') {
                let attr = attr.trim();
                if let Some(raw) = attr.strip_prefix("name=") {
                    field_name = raw.trim_matches('"').to_owned();
                } else if let Some(raw) = attr.strip_prefix("filename=") {
                    let cleaned = raw.trim().trim_matches('"');
                    if !cleaned.is_empty() {
                        part_filename = Some(cleaned.to_owned());
                    }
                }
            }
        }
        if let Some(name) = part_filename {
            if filename.is_none() {
                filename = Some(name);
            }
        } else if field_name == "path" {
            let candidate = String::from_utf8_lossy(body).trim().to_owned();
            if !candidate.is_empty() {
                explicit_path = Some(candidate);
            }
        }
    }
    explicit_path.or(filename)
}

pub async fn legacy_upload_file(
    State(state): State<Arc<DataGatewayState>>,
    Path((project_ref, bucket)): Path<(String, String)>,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let role = match authorize_legacy_project(&state, &project_ref, &headers).await {
        Ok(role) => role,
        Err(resp) => return resp,
    };
    if let Some(len) = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.trim().parse::<u64>().ok())
    {
        if len as usize > LEGACY_MULTIPART_MAX_BYTES {
            return json_code_error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "413",
                "Legacy upload is limited to 64 MiB; use Storage TUS upload for larger files",
            );
        }
    }
    let bytes = match to_bytes(body, LEGACY_MULTIPART_MAX_BYTES).await {
        Ok(bytes) => bytes,
        Err(_) => {
            return json_code_error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "413",
                "Legacy upload is limited to 64 MiB; use Storage TUS upload for larger files",
            )
        }
    };
    let content_type = header_str(&headers, "content-type").unwrap_or("application/octet-stream");
    let target = if content_type
        .trim()
        .to_ascii_lowercase()
        .starts_with("multipart/form-data")
    {
        extract_multipart_target(content_type, &bytes)
    } else {
        query_param(query.as_deref(), "path").or_else(|| {
            header_str(&headers, "x-object-path").map(str::trim).map(str::to_owned)
        })
    };
    let Some(target) = target
        .map(|value| value.trim().trim_start_matches('/').to_owned())
        .filter(|value| !value.is_empty())
    else {
        return json_code_error(StatusCode::BAD_REQUEST, "400", "No file path provided");
    };
    let max_bytes = state
        .snapshots
        .resolve_active_tenant(&project_ref)
        .ok()
        .map(|tenant| tenant.storage_max_object_bytes)
        .unwrap_or(1024 * 1024 * 1024);
    match super::store_uploaded_stream(
        &state,
        &project_ref,
        role,
        &headers,
        &bucket,
        &target,
        Body::from(bytes),
        max_bytes,
        true,
    )
    .await
    {
        Ok(_) => Json(json!({ "success": true, "message": "File uploaded successfully" }))
            .into_response(),
        Err(resp) => resp,
    }
}

pub async fn legacy_render_public_image(
    State(state): State<Arc<DataGatewayState>>,
    Path((project_ref, bucket, key)): Path<(String, String, String)>,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
) -> Response {
    let render_rest = format!("image/public/{bucket}/{key}");
    super::routes::handle_render_routes(
        &state,
        &Method::GET,
        &headers,
        &project_ref,
        ApiPrincipalRole::Anon,
        &render_rest,
        query.as_deref(),
    )
    .await
}

fn query_with_defaults(query: Option<&str>, defaults: &[(&str, &str)]) -> String {
    let mut pairs: Vec<(String, String)> = query
        .map(|raw| {
            url::form_urlencoded::parse(raw.as_bytes())
                .map(|(key, value)| (key.into_owned(), value.into_owned()))
                .collect()
        })
        .unwrap_or_default();
    for (key, value) in defaults {
        if !pairs.iter().any(|(candidate, _)| candidate == key) {
            pairs.push(((*key).to_owned(), (*value).to_owned()));
        }
    }
    let mut serializer = url::form_urlencoded::Serializer::new(String::new());
    for (key, value) in pairs {
        serializer.append_pair(&key, &value);
    }
    serializer.finish()
}

pub async fn legacy_transform_object(
    State(state): State<Arc<DataGatewayState>>,
    Path((project_ref, operation, bucket, key)): Path<(String, String, String, String)>,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_legacy_project(&state, &project_ref, &headers).await {
        return resp;
    }
    match operation.as_str() {
        "info" => {
            let render_rest = format!("image/info/authenticated/{bucket}/{key}");
            super::routes::handle_render_routes(
                &state,
                &Method::GET,
                &headers,
                &project_ref,
                ApiPrincipalRole::ServiceRole,
                &render_rest,
                query.as_deref(),
            )
            .await
        }
        "thumbnail" => {
            let effective = query_with_defaults(
                query.as_deref(),
                &[("width", "150"), ("quality", "70")],
            );
            let render_rest = format!("image/authenticated/{bucket}/{key}");
            super::routes::handle_render_routes(
                &state,
                &Method::GET,
                &headers,
                &project_ref,
                ApiPrincipalRole::ServiceRole,
                &render_rest,
                Some(effective.as_str()),
            )
            .await
        }
        "smartcrop" => {
            let effective = query_with_defaults(
                query.as_deref(),
                &[("width", "300"), ("height", "300"), ("resize", "cover")],
            );
            let render_rest = format!("image/authenticated/{bucket}/{key}");
            super::routes::handle_render_routes(
                &state,
                &Method::GET,
                &headers,
                &project_ref,
                ApiPrincipalRole::ServiceRole,
                &render_rest,
                Some(effective.as_str()),
            )
            .await
        }
        _ => json_code_error(
            StatusCode::NOT_IMPLEMENTED,
            "501",
            format!("Transform operation '{operation}' is not supported by the Rust compatibility route"),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_upload_target_from_multipart_file_and_path_fields() {
        let body = concat!(
            "--bnd\r\n",
            "Content-Disposition: form-data; name=\"file\"; filename=\"photo.png\"\r\n",
            "Content-Type: image/png\r\n\r\n",
            "PNGDATA\r\n",
            "--bnd\r\n",
            "Content-Disposition: form-data; name=\"path\"\r\n\r\n",
            "folder/renamed.png\r\n",
            "--bnd--\r\n"
        )
        .as_bytes();
        assert_eq!(
            extract_multipart_target("multipart/form-data; boundary=bnd", body).as_deref(),
            Some("folder/renamed.png")
        );
    }

    #[test]
    fn falls_back_to_multipart_filename_and_encodes_public_url_segment() {
        let body = concat!(
            "--bnd\r\n",
            "Content-Disposition: form-data; name=\"file\"; filename=\"a b.png\"\r\n",
            "Content-Type: image/png\r\n\r\n",
            "DATA\r\n",
            "--bnd--\r\n"
        )
        .as_bytes();
        assert_eq!(
            extract_multipart_target("multipart/form-data; boundary=bnd", body).as_deref(),
            Some("a b.png")
        );
        assert_eq!(percent_encode_segment("a b.png"), "a%20b.png");
    }
}
