use super::physical::*;
use super::*;
use base64::Engine as _;

pub(super) fn apply_download_disposition(
    out_headers: &mut HeaderMap,
    object_key: &str,
    query: Option<&str>,
) {
    if let Some(disposition) =
        supacloud_dataplane_core::storage_helpers::build_download_disposition_header(
            object_key, query,
        )
    {
        if let Ok(hv) = HeaderValue::from_str(&disposition) {
            out_headers.insert(axum::http::header::CONTENT_DISPOSITION, hv);
        }
    }
}

const FILTER_UNRESERVED_SET: &percent_encoding::AsciiSet = &percent_encoding::NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'~');

fn encode_filter_arg(raw: &str) -> String {
    percent_encoding::utf8_percent_encode(raw, FILTER_UNRESERVED_SET).to_string()
}

fn sanitize_filter_token(raw: &str, allowed: impl Fn(u8) -> bool, fallback: &str) -> String {
    let cleaned: String = raw
        .trim()
        .bytes()
        .filter(|byte| allowed(*byte))
        .take(64)
        .map(|byte| byte as char)
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        fallback.to_owned()
    } else {
        trimmed.to_owned()
    }
}

pub(super) fn build_thumbor_transform_path(query: Option<&str>, info_only: bool) -> Option<String> {
    if info_only {
        return Some("/meta/".to_owned());
    }
    let q = query.filter(|s| !s.is_empty())?;
    let mut width: Option<u32> = None;
    let mut height: Option<u32> = None;
    let mut resize = "cover".to_owned();
    let mut quality: Option<u32> = None;
    let mut format: Option<String> = None;
    let mut blur_sigma: Option<String> = None;
    let mut watermark_text: Option<(String, String, String, String, String, u32)> = None;
    let mut text: Option<String> = None;
    let mut text_x = "center".to_owned();
    let mut text_y = "bottom".to_owned();
    let mut font = "sans bold 14".to_owned();
    let mut color = "white".to_owned();
    let mut opacity_percent: u32 = 30;
    let mut has_any = false;

    for (k, v) in url::form_urlencoded::parse(q.as_bytes()) {
        match k.as_ref() {
            "width" => {
                width = v.parse::<u32>().ok().filter(|n| *n > 0 && *n <= 10_000);
                has_any = true;
            }
            "height" => {
                height = v.parse::<u32>().ok().filter(|n| *n > 0 && *n <= 10_000);
                has_any = true;
            }
            "resize" => {
                let candidate = v.trim().to_ascii_lowercase();
                if matches!(candidate.as_str(), "cover" | "contain" | "fill") {
                    resize = candidate;
                }
                has_any = true;
            }
            "quality" => {
                quality = v.parse::<u32>().ok().filter(|n| (1..=100).contains(n));
                has_any = true;
            }
            "format" => {
                let f = v.trim().to_ascii_lowercase();
                if matches!(f.as_str(), "webp" | "avif" | "jpeg" | "jpg" | "png" | "gif") {
                    format = Some(f);
                }
                has_any = true;
            }
            "sigma" | "blur" => {
                if let Ok(sigma) = v.trim().parse::<f64>() {
                    if sigma.is_finite() && sigma > 0.0 {
                        blur_sigma = Some(
                            format!("{:.3}", sigma.clamp(0.1, 100.0))
                                .trim_end_matches('0')
                                .trim_end_matches('.')
                                .to_owned(),
                        );
                    }
                }
                has_any = true;
            }
            "text" | "watermark" | "wm" | "wm_text" => {
                if !v.is_empty() {
                    text = Some(v.to_string());
                }
                has_any = true;
            }
            "text_x" | "wm_dx" => {
                text_x = sanitize_filter_token(
                    &v,
                    |b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'),
                    "center",
                );
            }
            "text_y" | "wm_dy" => {
                text_y = sanitize_filter_token(
                    &v,
                    |b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'),
                    "bottom",
                );
            }
            "font" => {
                font = sanitize_filter_token(
                    &v,
                    |b| b.is_ascii_alphanumeric() || matches!(b, b' ' | b'_' | b'-' | b'.'),
                    "sans bold 14",
                );
            }
            "text_color" | "color" => {
                color = sanitize_filter_token(
                    &v,
                    |b| b.is_ascii_alphanumeric() || matches!(b, b'#'),
                    "white",
                );
            }
            "opacity" | "wm_opacity" => {
                if let Ok(value) = v.trim().parse::<f64>() {
                    if value.is_finite() {
                        let normalized = if value > 1.0 { value / 100.0 } else { value };
                        opacity_percent = (normalized.clamp(0.0, 1.0) * 100.0).round() as u32;
                    }
                }
            }
            _ => {}
        }
    }
    if !has_any {
        return None;
    }
    if let Some(raw_text) = text {
        let encoded = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(raw_text.as_bytes());
        watermark_text = Some((
            format!("b64:{encoded}"),
            text_x,
            text_y,
            font,
            color,
            opacity_percent,
        ));
    }

    let mut segs = Vec::new();
    let w = width.unwrap_or(0);
    let h = height.unwrap_or(0);
    if w > 0 || h > 0 {
        match resize.as_str() {
            "contain" => segs.push(format!("fit-in/{w}x{h}")),
            _ => segs.push(format!("{w}x{h}")),
        }
    }
    let mut filters = Vec::new();
    if resize == "fill" && (w > 0 || h > 0) {
        filters.push("stretch()".to_owned());
    }
    if let Some(q_val) = quality {
        filters.push(format!("quality({q_val})"));
    }
    if let Some(fmt) = format {
        filters.push(format!("format({fmt})"));
    }
    if let Some(sigma) = blur_sigma {
        filters.push(format!("blur({sigma})"));
    }
    if let Some((text_value, x, y, font, color, opacity)) = watermark_text {
        let args = [
            encode_filter_arg(&text_value),
            encode_filter_arg(&x),
            encode_filter_arg(&y),
            encode_filter_arg(&font),
            encode_filter_arg(&color),
            opacity.to_string(),
            String::new(),
            "0".to_owned(),
            "low".to_owned(),
            "false".to_owned(),
            "word".to_owned(),
        ];
        filters.push(format!("text({})", args.join(",")));
    }
    if !filters.is_empty() {
        segs.push(format!("filters:{}", filters.join(":")));
    }
    if segs.is_empty() {
        Some("/".to_owned())
    } else {
        Some(format!("/{}/", segs.join("/")))
    }
}

/// Serves an object download natively from filesystem/S3 with RLS/public/signed checks,
/// RFC 9110 `Range`, `ETag`, `?download=`, and optional image transformation via `:9010`.
#[allow(clippy::too_many_arguments)]
pub async fn serve_native_object_download(
    state: &DataGatewayState,
    method: &Method,
    headers: &HeaderMap,
    project_ref: &str,
    role: ApiPrincipalRole,
    bucket: &str,
    object_key: &str,
    query: Option<&str>,
    bypass_rls: bool,
    require_public_bucket: bool,
) -> Response {
    let clean_key = match validate_bucket_and_key(bucket, Some(object_key)) {
        Ok(Some(k)) => k,
        Ok(None) => {
            return storage_err(StatusCode::BAD_REQUEST, "InvalidKey", "Missing object key")
        }
        Err(resp) => return resp,
    };

    let mut mime = "application/octet-stream".to_owned();
    let mut cache_control = if require_public_bucket {
        "public, max-age=3600".to_owned()
    } else {
        "private, no-store".to_owned()
    };
    let mut etag = None;

    let maybe_pool = match checkout_tenant_pool(state, project_ref).await {
        Ok(p) => p,
        Err(resp) => return resp,
    };
    if let Some(pool) = maybe_pool {
        let mut conn = match checkout_tenant_conn(&pool).await {
            Ok(c) => c,
            Err(resp) => return resp,
        };
        let tx = match conn.transaction().await {
            Ok(t) => t,
            Err(e) => {
                return storage_err(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "DatabaseUnavailable",
                    e.to_string(),
                )
            }
        };
        if !bypass_rls && !require_public_bucket {
            let claims = extract_verified_caller_claims(state, project_ref, role, headers);
            if let Err(resp) = apply_tx_rls(&tx, &claims).await {
                return resp;
            }
        }
        let row_res = tx
            .query_opt(
                "SELECT b.public,
                        o.id::text,
                        COALESCE(o.metadata->>'mimetype', ''),
                        COALESCE(o.metadata->>'cacheControl', ''),
                        COALESCE((o.metadata->>'quarantined')::boolean, false)
                 FROM storage.buckets b
                 JOIN storage.objects o ON o.bucket_id = b.id AND o.name = $2
                 WHERE b.id = $1
                 LIMIT 1",
                &[&bucket, &clean_key],
            )
            .await;
        match row_res {
            Ok(Some(r)) => {
                let is_public: bool = r.try_get(0).unwrap_or(false);
                if require_public_bucket && !is_public {
                    return storage_err(
                        StatusCode::BAD_REQUEST,
                        "BucketNotPublic",
                        "Bucket not found or not public",
                    );
                }
                if r.try_get::<_, bool>(4).unwrap_or(false) {
                    return storage_err(StatusCode::LOCKED, "Locked", "Object is quarantined");
                }
                if let Ok(id) = r.try_get::<_, String>(1) {
                    etag = Some(format!("\"{id}\""));
                }
                let db_mime: String = r.try_get(2).unwrap_or_default();
                if !db_mime.is_empty() {
                    mime = db_mime;
                }
                let db_cc: String = r.try_get(3).unwrap_or_default();
                if !db_cc.is_empty() {
                    cache_control = if db_cc.bytes().all(|b| b.is_ascii_digit()) {
                        if require_public_bucket {
                            format!("public, max-age={db_cc}")
                        } else {
                            format!("private, max-age={db_cc}")
                        }
                    } else {
                        db_cc
                    };
                }
            }
            Ok(None) => {
                return storage_err(StatusCode::NOT_FOUND, "NotFound", "Object not found");
            }
            Err(_) => {
                return storage_err(StatusCode::FORBIDDEN, "Unauthorized", "Access denied");
            }
        }
    }

    // Inline image transform query (?width=...&height=...)
    if let Some(thumbor_path) = build_thumbor_transform_path(query, false) {
        return invoke_image_gateway_transform(
            state,
            method,
            headers,
            project_ref,
            bucket,
            &clean_key,
            &mime,
            &thumbor_path,
            query,
            require_public_bucket,
        )
        .await;
    }

    if state.storage_cfg.is_filesystem_backend() {
        let Some((std_file, total_len, _)) = open_confined_object_file(
            &state.storage_cfg.mount_point,
            project_ref,
            bucket,
            &clean_key,
        ) else {
            return storage_err(StatusCode::NOT_FOUND, "NotFound", "Object not found");
        };
        let etag_val = etag.unwrap_or_else(|| format!("\"{total_len}\""));
        if let Some(inm) = headers
            .get(axum::http::header::IF_NONE_MATCH)
            .and_then(|v| v.to_str().ok())
        {
            if inm
                .split(',')
                .any(|c| c.trim().trim_start_matches("W/") == etag_val)
            {
                return StatusCode::NOT_MODIFIED.into_response();
            }
        }
        let mut file = tokio::fs::File::from_std(std_file);
        if let Some(range_hdr) = headers
            .get(axum::http::header::RANGE)
            .and_then(|v| v.to_str().ok())
        {
            if let Some((start, end)) = parse_byte_range(range_hdr, total_len) {
                let slice_len = end - start + 1;
                if file.seek(std::io::SeekFrom::Start(start)).await.is_err() {
                    return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                }
                let body = if *method == Method::HEAD {
                    Body::empty()
                } else {
                    Body::from_stream(ReaderStream::with_capacity(file.take(slice_len), 64 * 1024))
                };
                let mut res = Response::new(body);
                *res.status_mut() = StatusCode::PARTIAL_CONTENT;
                populate_download_headers(
                    res.headers_mut(),
                    &mime,
                    &cache_control,
                    &etag_val,
                    slice_len,
                    Some((start, end, total_len)),
                    &clean_key,
                    query,
                );
                return res;
            }
            let mut res = StatusCode::RANGE_NOT_SATISFIABLE.into_response();
            if let Ok(hv) = HeaderValue::from_str(&format!("bytes */{total_len}")) {
                res.headers_mut()
                    .insert(axum::http::header::CONTENT_RANGE, hv);
            }
            return res;
        }
        let body = if *method == Method::HEAD {
            Body::empty()
        } else {
            Body::from_stream(ReaderStream::with_capacity(file, 64 * 1024))
        };
        let mut res = Response::new(body);
        *res.status_mut() = StatusCode::OK;
        populate_download_headers(
            res.headers_mut(),
            &mime,
            &cache_control,
            &etag_val,
            total_len,
            None,
            &clean_key,
            query,
        );
        res
    } else {
        let target = match resolve_s3_target(state, project_ref) {
            Ok(t) => t,
            Err(resp) => return resp,
        };
        let obj_path = match build_s3_object_path(&target, project_ref, bucket, &clean_key) {
            Ok(p) => p,
            Err(resp) => return resp,
        };
        let (active_store, head_meta) = match target.primary_store.head(&obj_path).await {
            Ok(m) => (&target.primary_store, m),
            Err(_) => return storage_err(StatusCode::NOT_FOUND, "NotFound", "Object not found"),
        };
        let total_len = head_meta.size;
        let etag_val = etag
            .or(head_meta.e_tag)
            .unwrap_or_else(|| format!("\"{total_len}\""));

        if let Some(range_hdr) = headers
            .get(axum::http::header::RANGE)
            .and_then(|v| v.to_str().ok())
        {
            if let Some((start, end)) = parse_byte_range(range_hdr, total_len) {
                let slice_len = end - start + 1;
                let body = if *method == Method::HEAD {
                    Body::empty()
                } else {
                    match active_store.get_range(&obj_path, start..(end + 1)).await {
                        Ok(bytes) => Body::from(bytes),
                        Err(e) => {
                            return storage_err(
                                StatusCode::BAD_GATEWAY,
                                "S3ReadError",
                                e.to_string(),
                            )
                        }
                    }
                };
                let mut res = Response::new(body);
                *res.status_mut() = StatusCode::PARTIAL_CONTENT;
                populate_download_headers(
                    res.headers_mut(),
                    &mime,
                    &cache_control,
                    &etag_val,
                    slice_len,
                    Some((start, end, total_len)),
                    &clean_key,
                    query,
                );
                return res;
            }
        }

        let body = if *method == Method::HEAD {
            Body::empty()
        } else {
            match active_store.get(&obj_path).await {
                Ok(get_res) => Body::from_stream(
                    get_res
                        .into_stream()
                        .map(|c| c.map_err(std::io::Error::other)),
                ),
                Err(_) => {
                    return storage_err(StatusCode::NOT_FOUND, "NotFound", "Object not found")
                }
            }
        };
        let mut res = Response::new(body);
        *res.status_mut() = StatusCode::OK;
        populate_download_headers(
            res.headers_mut(),
            &mime,
            &cache_control,
            &etag_val,
            total_len,
            None,
            &clean_key,
            query,
        );
        res
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn populate_download_headers(
    h: &mut HeaderMap,
    mime: &str,
    cache_control: &str,
    etag: &str,
    content_len: u64,
    range: Option<(u64, u64, u64)>,
    clean_key: &str,
    query: Option<&str>,
) {
    if let Ok(hv) = HeaderValue::from_str(mime) {
        h.insert(axum::http::header::CONTENT_TYPE, hv);
    }
    if let Ok(hv) = HeaderValue::from_str(&content_len.to_string()) {
        h.insert(axum::http::header::CONTENT_LENGTH, hv);
    }
    h.insert(
        axum::http::header::ACCEPT_RANGES,
        HeaderValue::from_static("bytes"),
    );
    if let Ok(hv) = HeaderValue::from_str(etag) {
        h.insert(axum::http::header::ETAG, hv);
    }
    if let Ok(hv) = HeaderValue::from_str(cache_control) {
        h.insert(axum::http::header::CACHE_CONTROL, hv);
    }
    if let Some((start, end, total)) = range {
        if let Ok(hv) = HeaderValue::from_str(&format!("bytes {start}-{end}/{total}")) {
            h.insert(axum::http::header::CONTENT_RANGE, hv);
        }
    }
    apply_download_disposition(h, clean_key, query);
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn invoke_image_gateway_transform(
    state: &DataGatewayState,
    method: &Method,
    headers: &HeaderMap,
    project_ref: &str,
    bucket: &str,
    clean_key: &str,
    content_type: &str,
    target_endpoint_path: &str,
    raw_query: Option<&str>,
    is_public: bool,
) -> Response {
    let bytes = match read_physical_bytes(state, project_ref, bucket, clean_key).await {
        Ok(b) => b,
        Err(resp) => return resp,
    };
    if super::read_fallback_env_var("IMAGE_TRANSFORM_URL").is_none()
        && !target_endpoint_path.starts_with("/media/")
        && target_endpoint_path != "/meta/"
    {
        if let Some(hook) = state.storage_compat.in_process_image_transform() {
            let ct_owned = content_type.to_owned();
            let q_owned = raw_query.map(str::to_owned);
            let raw_vec = bytes.to_vec();
            let joined =
                tokio::task::spawn_blocking(move || hook(&raw_vec, &ct_owned, q_owned.as_deref()))
                    .await;
            return match joined {
                Ok(Ok((out_bytes, out_mime))) => {
                    let out_len = out_bytes.len();
                    let body = if *method == Method::HEAD {
                        Body::empty()
                    } else {
                        Body::from(Bytes::from(out_bytes))
                    };
                    let mut out = Response::new(body);
                    *out.status_mut() = StatusCode::OK;
                    out.headers_mut().insert(
                        axum::http::header::CONTENT_TYPE,
                        HeaderValue::from_static(out_mime),
                    );
                    if let Ok(hv) = HeaderValue::from_str(&out_len.to_string()) {
                        out.headers_mut()
                            .insert(axum::http::header::CONTENT_LENGTH, hv);
                    }
                    out.headers_mut().insert(
                        axum::http::header::CACHE_CONTROL,
                        HeaderValue::from_static(if is_public {
                            "public, max-age=3600, stale-while-revalidate=86400"
                        } else {
                            "private, no-store"
                        }),
                    );
                    out
                }
                Ok(Err(msg)) => storage_err(StatusCode::BAD_REQUEST, "InvalidImage", msg),
                Err(_) => storage_err(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "TransformError",
                    "In-process image transform worker panicked",
                ),
            };
        }
    }
    let target = format!("{}{target_endpoint_path}", image_transform_base_url());
    let mut req = state
        .http
        .post(&target)
        .header(axum::http::header::CONTENT_TYPE, content_type)
        .body(bytes);
    if let Some(accept) = headers.get(axum::http::header::ACCEPT) {
        req = req.header(axum::http::header::ACCEPT, accept);
    }
    match req.send().await {
        Ok(resp) => {
            let status =
                StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let resp_headers = resp.headers().clone();
            let body = if *method == Method::HEAD {
                Body::empty()
            } else {
                Body::from_stream(
                    resp.bytes_stream()
                        .map(|c| c.map_err(std::io::Error::other)),
                )
            };
            let mut out = Response::new(body);
            *out.status_mut() = status;
            for (k, v) in &resp_headers {
                if let (Ok(hn), Ok(hv)) = (
                    HeaderName::from_bytes(k.as_str().as_bytes()),
                    HeaderValue::from_bytes(v.as_bytes()),
                ) {
                    out.headers_mut().append(hn, hv);
                }
            }
            if is_public {
                out.headers_mut().insert(
                    axum::http::header::CACHE_CONTROL,
                    HeaderValue::from_static("public, max-age=3600, stale-while-revalidate=86400"),
                );
            } else {
                out.headers_mut().insert(
                    axum::http::header::CACHE_CONTROL,
                    HeaderValue::from_static("private, no-store"),
                );
            }
            out
        }
        Err(e) => storage_err(
            StatusCode::BAD_GATEWAY,
            "TransformUnavailable",
            format!("Media transform service unavailable: {e}"),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_blur_and_watermark_transform_paths() {
        let blur =
            build_thumbor_transform_path(Some("sigma=10&quality=60"), false).expect("blur path");
        assert!(blur.contains("quality(60)"));
        assert!(blur.contains("blur(10)"));
        let watermark = build_thumbor_transform_path(
            Some("text=SupaCloud&font=sans%20bold%2014&opacity=0.3&quality=85"),
            false,
        )
        .expect("watermark path");
        assert!(watermark.contains("quality(85)"));
        assert!(watermark.contains("text(b64%3A"));
        assert!(watermark.contains("sans%20bold%2014"));
        assert!(watermark.contains(",30,"));
    }
}
