//! Shared host-agnostic Storage Data-Plane protocol helpers:
//! bucket/key validation, MIME wildcard matching, RFC 9110 `Range` byte parsing,
//! `multipart/form-data` FormData upload unpacking, TUS 1.0.0 `Upload-Metadata`
//! decoding, `Content-Disposition` filename sanitization, and image transform
//! query parsing (`width`, `height`, `resize`, `quality`, `format`).

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Component, Path};

/// Validates a Supabase Storage bucket identifier.
pub fn validate_storage_bucket_id(bucket: &str) -> Result<(), &'static str> {
    if bucket.is_empty()
        || bucket.len() > 100
        || bucket.starts_with('.')
        || !bucket
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err("Invalid bucket identifier");
    }
    Ok(())
}

/// Validates and normalizes an object path inside a bucket, rejecting control
/// characters, backslashes, empty segments, and path traversal.
pub fn validate_and_normalize_object_key(raw_key: &str) -> Result<String, &'static str> {
    let trimmed = raw_key.trim_start_matches('/');
    if trimmed.is_empty()
        || trimmed.len() > 1024
        || trimmed.contains('\\')
        || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return Err("Invalid object path");
    }
    let mut parts = Vec::new();
    for comp in Path::new(trimmed).components() {
        match comp {
            Component::Normal(seg) if !seg.is_empty() => {
                let Some(s) = seg.to_str() else {
                    return Err("Invalid UTF-8 in object key");
                };
                if s == "." || s == ".." {
                    return Err("Path traversal is not allowed");
                }
                parts.push(s);
            }
            _ => return Err("Path traversal is not allowed"),
        }
    }
    if parts.is_empty() {
        return Err("Empty object key");
    }
    Ok(parts.join("/"))
}

/// Matches a declared `Content-Type` against a bucket's `allowed_mime_types` list.
pub fn mime_matches_allowlist(declared: &str, allowed_list: &[String]) -> bool {
    if allowed_list.is_empty() {
        return true;
    }
    let base = declared
        .split(';')
        .next()
        .unwrap_or(declared)
        .trim()
        .to_ascii_lowercase();
    allowed_list.iter().any(|pat| {
        let p = pat.trim().to_ascii_lowercase();
        if p == "*/*" || p == "*" {
            return true;
        }
        if let Some(prefix) = p.strip_suffix("/*") {
            return base.starts_with(&format!("{prefix}/"));
        }
        base == p
    })
}

/// RFC 5987 §3.2.1 `attr-char` percent-encode set (`UTF-8''<value>`).
const RFC5987_ATTR_CHAR_ENCODE_SET: &percent_encoding::AsciiSet =
    &percent_encoding::NON_ALPHANUMERIC
        .remove(b'!')
        .remove(b'#')
        .remove(b'$')
        .remove(b'&')
        .remove(b'+')
        .remove(b'-')
        .remove(b'.')
        .remove(b'^')
        .remove(b'_')
        .remove(b'`')
        .remove(b'|')
        .remove(b'~');

/// Parses an RFC 9110 single `bytes=start-end` header against `total_len` using
/// [`headers::Range`], returning inclusive `(start, end)` byte offsets.
pub fn parse_rfc9110_byte_range(header: &str, total_len: u64) -> Option<(u64, u64)> {
    use headers::Header as _;
    use std::ops::Bound;

    if total_len == 0 {
        return None;
    }
    let trimmed = header.trim();
    if let Some(spec) = trimmed.strip_prefix("bytes=") {
        if spec.contains(',') {
            return None;
        }
        if let Some(suffix) = spec.trim().strip_prefix('-') {
            if suffix.trim().parse::<u64>().ok() == Some(0) {
                return None;
            }
        }
    }
    let hv = http::HeaderValue::from_str(trimmed).ok()?;
    let range = headers::Range::decode(&mut std::iter::once(&hv)).ok()?;
    let mut iter = range.satisfiable_ranges(total_len);
    let (start_bound, end_bound) = iter.next()?;
    if iter.next().is_some() {
        return None;
    }
    let start = match start_bound {
        Bound::Included(s) => s,
        Bound::Excluded(s) => s.checked_add(1)?,
        Bound::Unbounded => 0,
    };
    if start >= total_len {
        return None;
    }
    let end = match end_bound {
        Bound::Included(e) => e.min(total_len - 1),
        Bound::Excluded(0) => return None,
        Bound::Excluded(e) => (e - 1).min(total_len - 1),
        Bound::Unbounded => total_len - 1,
    };
    (start <= end).then_some((start, end))
}

/// Parses a `Cache-Control` header value via [`headers::CacheControl`], extracting
/// `max-age` seconds (e.g. `"public, max-age=3600"` -> `"3600"`) when present,
/// or preserving valid raw directives (e.g. `"no-store"`) / bare numeric seconds.
pub fn parse_cache_control_seconds_or_raw(raw: &str) -> Option<String> {
    use headers::Header as _;

    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return Some(trimmed.to_owned());
    }
    if let Ok(hv) = http::HeaderValue::from_str(trimmed) {
        if let Ok(cc) = headers::CacheControl::decode(&mut std::iter::once(&hv)) {
            if let Some(max_age) = cc.max_age() {
                return Some(max_age.as_secs().to_string());
            }
        }
    }
    Some(trimmed.to_owned())
}

/// Builds a sanitized RFC 6266 / RFC 5987 `Content-Disposition` value
/// (`attachment; filename="<ascii_fallback>"; filename*=UTF-8''<percent_encoded>`)
/// when `?download` or `?download=custom.ext` is present in `query`.
pub fn build_download_disposition_header(object_key: &str, query: Option<&str>) -> Option<String> {
    let q = query?;
    for (k, v) in url::form_urlencoded::parse(q.as_bytes()) {
        if k == "download" {
            let fallback_name = object_key.rsplit('/').next().unwrap_or("download");
            let raw_name = if v.trim().is_empty() {
                fallback_name
            } else {
                v.trim()
            };
            let clean_utf8: String = raw_name.chars().filter(|c| !c.is_control()).collect();
            let final_utf8 = if clean_utf8.is_empty() {
                "download"
            } else {
                clean_utf8.as_str()
            };
            let ascii_sanitized: String = final_utf8
                .chars()
                .filter(|c| *c != '"' && *c != '\\')
                .map(|c| if c.is_ascii() { c } else { '_' })
                .collect();
            let ascii_fallback = if ascii_sanitized.trim().is_empty() {
                "download"
            } else {
                ascii_sanitized.as_str()
            };
            let encoded_utf8 = percent_encoding::utf8_percent_encode(
                final_utf8,
                RFC5987_ATTR_CHAR_ENCODE_SET,
            );
            return Some(format!(
                "attachment; filename=\"{ascii_fallback}\"; filename*=UTF-8''{encoded_utf8}"
            ));
        }
    }
    None
}

/// Extracts `boundary=...` from a `multipart/form-data` Content-Type header via [`multer::parse_boundary`].
pub fn extract_multipart_boundary(content_type: &str) -> Option<String> {
    if !content_type
        .trim()
        .to_ascii_lowercase()
        .starts_with("multipart/form-data")
    {
        return None;
    }
    multer::parse_boundary(content_type)
        .ok()
        .filter(|b| !b.is_empty())
}

fn poll_in_memory_future<F: std::future::Future>(fut: F) -> Option<F::Output> {
    let mut pinned = Box::pin(fut);
    let waker = futures_util::task::noop_waker_ref();
    let mut cx = std::task::Context::from_waker(waker);
    for _ in 0..64 {
        if let std::task::Poll::Ready(out) = pinned.as_mut().poll(&mut cx) {
            return Some(out);
        }
    }
    None
}

/// Unpacks a `multipart/form-data` payload sent by `@supabase/storage-js` when
/// uploading a browser `File` / `FormData`, returning `(file_bytes, content_type, cache_control)`.
pub fn unpack_multipart_upload(
    raw_content_type: &str,
    raw: &[u8],
) -> Option<(Vec<u8>, String, Option<String>)> {
    let boundary = extract_multipart_boundary(raw_content_type)?;
    let stream = futures_util::stream::once(async move {
        Ok::<bytes::Bytes, std::convert::Infallible>(bytes::Bytes::copy_from_slice(raw))
    });
    let mut multipart = multer::Multipart::new(stream, boundary);

    let mut file_payload: Option<(Vec<u8>, String)> = None;
    let mut cache_control: Option<String> = None;

    while let Some(field) = poll_in_memory_future(multipart.next_field())?.ok()? {
        let field_name = field.name().unwrap_or("").to_owned();
        let has_filename = field.file_name().is_some();
        let part_ct = field.content_type().map(|m| m.to_string());
        let body_bytes = poll_in_memory_future(field.bytes())?.ok()?;

        if field_name == "cacheControl" {
            let val = String::from_utf8_lossy(&body_bytes).trim().to_owned();
            if !val.is_empty() {
                cache_control = parse_cache_control_seconds_or_raw(&val).or(Some(val));
            }
        } else if (has_filename || field_name.is_empty() || field_name == "file")
            && (file_payload.is_none() || has_filename)
        {
            file_payload = Some((
                body_bytes.to_vec(),
                part_ct.unwrap_or_else(|| "application/octet-stream".to_owned()),
            ));
        }
    }

    let (bytes, ct) = file_payload?;
    Some((bytes, ct, cache_control))
}

/// Decodes a TUS 1.0.0 `Upload-Metadata` header (`key1 base64val1, key2 base64val2`).
pub fn parse_tus_upload_metadata(raw_header: &str) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    for item in raw_header.split(',') {
        let trimmed = item.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut parts = trimmed.splitn(2, char::is_whitespace);
        let Some(key) = parts.next().map(str::trim).filter(|k| !k.is_empty()) else {
            continue;
        };
        let val = match parts.next().map(str::trim).filter(|v| !v.is_empty()) {
            Some(b64) => base64::engine::general_purpose::STANDARD
                .decode(b64)
                .or_else(|_| base64::engine::general_purpose::STANDARD_NO_PAD.decode(b64))
                .ok()
                .and_then(|bytes| String::from_utf8(bytes).ok())
                .unwrap_or_default(),
            None => String::new(),
        };
        map.insert(key.to_owned(), val);
    }
    map
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ImageResizeMode {
    Cover,
    Contain,
    Fill,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImageTransformSpec {
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub resize: ImageResizeMode,
    pub quality: Option<u8>,
    pub format: Option<String>,
}

impl ImageTransformSpec {
    /// Parses Supabase Storage image transformation query parameters
    /// (`width`, `height`, `resize`, `quality`, `format`).
    pub fn from_query(query: Option<&str>) -> Option<Self> {
        let q = query.filter(|s| !s.trim().is_empty())?;
        let mut width: Option<u32> = None;
        let mut height: Option<u32> = None;
        let mut resize = ImageResizeMode::Cover;
        let mut quality: Option<u8> = None;
        let mut format: Option<String> = None;
        let mut matched = false;

        for (k, v) in url::form_urlencoded::parse(q.as_bytes()) {
            match k.as_ref() {
                "width" => {
                    width = v.parse::<u32>().ok().filter(|n| (1..=8192).contains(n));
                    matched = true;
                }
                "height" => {
                    height = v.parse::<u32>().ok().filter(|n| (1..=8192).contains(n));
                    matched = true;
                }
                "resize" => {
                    resize = match v.trim().to_ascii_lowercase().as_str() {
                        "contain" => ImageResizeMode::Contain,
                        "fill" => ImageResizeMode::Fill,
                        _ => ImageResizeMode::Cover,
                    };
                    matched = true;
                }
                "quality" => {
                    quality = v.parse::<u8>().ok().filter(|n| (1..=100).contains(n));
                    matched = true;
                }
                "format" => {
                    let f = v.trim().to_ascii_lowercase();
                    if !f.is_empty() && f != "origin" {
                        format = Some(f);
                    }
                    matched = true;
                }
                _ => {}
            }
        }

        matched.then_some(Self {
            width,
            height,
            resize,
            quality,
            format,
        })
    }

    /// Encodes a JSON transform object (`{"width":200,"height":100,"format":"webp"}`)
    /// into canonical query parameters for signed URL embedding.
    pub fn query_from_json(transform: &serde_json::Value) -> Option<String> {
        let obj = transform.as_object()?;
        let mut pairs = Vec::new();
        for key in ["width", "height", "resize", "quality", "format"] {
            if let Some(val) = obj.get(key) {
                let s = match val {
                    serde_json::Value::Number(n) => n.to_string(),
                    serde_json::Value::String(s) if !s.trim().is_empty() => s.trim().to_owned(),
                    _ => continue,
                };
                pairs.push(format!("{key}={s}"));
            }
        }
        (!pairs.is_empty()).then(|| pairs.join("&"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_buckets_keys_ranges_tus_and_multipart() {
        assert!(validate_storage_bucket_id("avatars_01-prod").is_ok());
        assert!(validate_storage_bucket_id(".hidden").is_err());
        assert_eq!(
            validate_and_normalize_object_key("/folder/sub/report.pdf").unwrap(),
            "folder/sub/report.pdf"
        );
        assert!(validate_and_normalize_object_key("../secret").is_err());

        assert_eq!(parse_rfc9110_byte_range("bytes=0-9", 100), Some((0, 9)));
        assert_eq!(parse_rfc9110_byte_range("bytes=-10", 100), Some((90, 99)));
        assert_eq!(parse_rfc9110_byte_range("bytes=95-", 100), Some((95, 99)));

        let b64_bucket = base64::engine::general_purpose::STANDARD.encode("manuals");
        let b64_obj = base64::engine::general_purpose::STANDARD.encode("2026/spec.pdf");
        let meta = parse_tus_upload_metadata(&format!(
            "bucketName {b64_bucket}, objectName {b64_obj}, emptyFlag"
        ));
        assert_eq!(meta.get("bucketName").unwrap(), "manuals");
        assert_eq!(meta.get("objectName").unwrap(), "2026/spec.pdf");
        assert_eq!(meta.get("emptyFlag").unwrap(), "");

        let body = b"--bnd\r\nContent-Disposition: form-data; name=\"cacheControl\"\r\n\r\n7200\r\n--bnd\r\nContent-Disposition: form-data; name=\"\"; filename=\"a.txt\"\r\nContent-Type: text/plain\r\n\r\nhello-world\r\n--bnd--\r\n";
        let (bytes, ct, cc) =
            unpack_multipart_upload("multipart/form-data; boundary=bnd", body).unwrap();
        assert_eq!(bytes, b"hello-world");
        assert_eq!(ct, "text/plain");
        assert_eq!(cc.as_deref(), Some("7200"));

        let spec =
            ImageTransformSpec::from_query(Some("width=320&height=240&resize=contain&format=webp"))
                .unwrap();
        assert_eq!(spec.width, Some(320));
        assert_eq!(spec.height, Some(240));
        assert_eq!(spec.resize, ImageResizeMode::Contain);
        assert_eq!(spec.format.as_deref(), Some("webp"));
    }

    #[test]
    fn handles_quoted_multipart_boundaries_cache_control_and_rfc5987_unicode_disposition() {
        assert_eq!(
            extract_multipart_boundary("multipart/form-data; charset=utf-8; boundary=\"bnd;semi\""),
            Some("bnd;semi".to_owned())
        );
        let quoted_body = b"--bnd;semi\r\nContent-Disposition: form-data; name=\"cacheControl\"\r\n\r\npublic, max-age=3600\r\n--bnd;semi\r\nContent-Disposition: form-data; name=\"file\"; filename*=UTF-8''%E6%8A%A5%E8%A1%A8.pdf\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.7\r\n--bnd;semi--\r\n";
        let (bytes, ct, cc) = unpack_multipart_upload(
            "multipart/form-data; charset=utf-8; boundary=\"bnd;semi\"",
            quoted_body,
        )
        .unwrap();
        assert_eq!(bytes, b"%PDF-1.7");
        assert_eq!(ct, "application/pdf");
        assert_eq!(cc.as_deref(), Some("3600"));

        assert_eq!(
            parse_cache_control_seconds_or_raw("public, max-age=3600").as_deref(),
            Some("3600")
        );
        assert_eq!(
            parse_cache_control_seconds_or_raw("no-store").as_deref(),
            Some("no-store")
        );

        let disp =
            build_download_disposition_header("docs/报表 2026.pdf", Some("download")).unwrap();
        assert!(http::HeaderValue::from_str(&disp).is_ok());
        assert!(disp.contains("filename=\"__ 2026.pdf\""));
        assert!(disp.contains("filename*=UTF-8''%E6%8A%A5%E8%A1%A8%202026.pdf"));
    }
}
