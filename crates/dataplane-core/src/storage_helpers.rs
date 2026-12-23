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

/// Parses an RFC 9110 single `bytes=start-end` header against `total_len`,
/// returning inclusive `(start, end)` byte offsets.
pub fn parse_rfc9110_byte_range(header: &str, total_len: u64) -> Option<(u64, u64)> {
    if total_len == 0 {
        return None;
    }
    let spec = header.trim().strip_prefix("bytes=")?;
    if spec.contains(',') {
        return None;
    }
    let (start_s, end_s) = spec.split_once('-')?;
    let start_s = start_s.trim();
    let end_s = end_s.trim();
    if start_s.is_empty() {
        let suffix_len: u64 = end_s.parse().ok()?;
        if suffix_len == 0 {
            return None;
        }
        let start = total_len.saturating_sub(suffix_len);
        Some((start, total_len - 1))
    } else {
        let start: u64 = start_s.parse().ok()?;
        if start >= total_len {
            return None;
        }
        let end = if end_s.is_empty() {
            total_len - 1
        } else {
            end_s.parse::<u64>().ok()?.min(total_len - 1)
        };
        if start <= end {
            Some((start, end))
        } else {
            None
        }
    }
}

/// Builds a sanitized `attachment; filename="..."` `Content-Disposition` value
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
            let safe_name: String = raw_name
                .chars()
                .filter(|c| !c.is_control() && *c != '"' && *c != '\\')
                .collect();
            let final_name = if safe_name.is_empty() {
                "download"
            } else {
                safe_name.as_str()
            };
            return Some(format!("attachment; filename=\"{final_name}\""));
        }
    }
    None
}

/// Extracts `boundary=...` from a `multipart/form-data` Content-Type header.
pub fn extract_multipart_boundary(content_type: &str) -> Option<String> {
    for part in content_type.split(';').skip(1) {
        let trimmed = part.trim();
        if let Some((k, v)) = trimmed.split_once('=') {
            if k.trim().eq_ignore_ascii_case("boundary") {
                let b = v.trim().trim_matches('"').trim_matches('\'');
                if !b.is_empty() {
                    return Some(b.to_owned());
                }
            }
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
    if !raw_content_type
        .trim()
        .to_ascii_lowercase()
        .starts_with("multipart/form-data")
    {
        return None;
    }
    let boundary = extract_multipart_boundary(raw_content_type)?;
    let delimiter = format!("--{boundary}");
    let delim_bytes = delimiter.as_bytes();
    let mut positions = Vec::new();
    let mut idx = 0usize;
    while idx + delim_bytes.len() <= raw.len() {
        if &raw[idx..idx + delim_bytes.len()] == delim_bytes {
            positions.push(idx);
            idx += delim_bytes.len();
        } else {
            idx += 1;
        }
    }
    if positions.len() < 2 {
        return None;
    }

    let mut file_payload: Option<(Vec<u8>, String)> = None;
    let mut cache_control: Option<String> = None;

    for win in positions.windows(2) {
        let start = win[0] + delim_bytes.len();
        let end = win[1];
        if start >= end {
            continue;
        }
        let mut part = &raw[start..end];
        if part.starts_with(b"--") {
            break;
        }
        if part.starts_with(b"\r\n") {
            part = &part[2..];
        } else if part.starts_with(b"\n") {
            part = &part[1..];
        }
        if let Some(stripped) = part.strip_suffix(b"\r\n") {
            part = stripped;
        } else if let Some(stripped) = part.strip_suffix(b"\n") {
            part = stripped;
        }

        let Some((hdr_bytes, body_bytes)) = split_headers_and_body(part) else {
            continue;
        };
        let hdr_str = String::from_utf8_lossy(hdr_bytes);
        let mut field_name = String::new();
        let mut has_filename = false;
        let mut part_ct: Option<String> = None;

        for line in hdr_str.lines() {
            if let Some((hk, hv)) = line.split_once(':') {
                let hk_lower = hk.trim().to_ascii_lowercase();
                let hv_trim = hv.trim();
                if hk_lower == "content-disposition" {
                    for attr in hv_trim.split(';') {
                        let attr = attr.trim();
                        if let Some(n) = attr.strip_prefix("name=") {
                            field_name = n.trim_matches('"').to_owned();
                        } else if attr.starts_with("filename=") {
                            has_filename = true;
                        }
                    }
                } else if hk_lower == "content-type" && !hv_trim.is_empty() {
                    part_ct = Some(hv_trim.to_owned());
                }
            }
        }

        if field_name == "cacheControl" {
            let val = String::from_utf8_lossy(body_bytes).trim().to_owned();
            if !val.is_empty() {
                cache_control = Some(val);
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

fn split_headers_and_body(part: &[u8]) -> Option<(&[u8], &[u8])> {
    for i in 0..part.len().saturating_sub(3) {
        if &part[i..i + 4] == b"\r\n\r\n" {
            return Some((&part[..i], &part[i + 4..]));
        }
    }
    for i in 0..part.len().saturating_sub(1) {
        if &part[i..i + 2] == b"\n\n" {
            return Some((&part[..i], &part[i + 2..]));
        }
    }
    None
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
}
