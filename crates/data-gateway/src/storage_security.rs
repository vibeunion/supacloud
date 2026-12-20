//! Pure-Rust storage security, SigV4 authentication, multipart validation, and
//! media magic-byte inspection kernels.
//!
//! Offloads CPU-bound and security-critical validation from `management-api`
//! (`routes/storage-compat.ts`, `routes/storage.ts`, and
//! `services/media-security-pipeline.service.ts`) so large uploads, multipart
//! completions, and signed requests execute without blocking the Bun event loop.

use ring::hmac;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

/// Maximum allowed length for a storage bucket identifier.
pub const MAX_BUCKET_NAME_LEN: usize = 63;
/// Maximum allowed length for a storage object key (UTF-8 bytes).
pub const MAX_OBJECT_KEY_LEN: usize = 1024;
/// Maximum allowed S3 multipart upload part count.
pub const MAX_MULTIPART_PARTS: usize = 10_000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StorageSecurityError {
    pub code: &'static str,
    pub message: String,
}

impl StorageSecurityError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

/// Validates an S3/Supabase storage bucket name against traversal and RFC rules.
pub fn validate_bucket_name(bucket: &str) -> Result<(), StorageSecurityError> {
    if bucket.len() < 3 || bucket.len() > MAX_BUCKET_NAME_LEN {
        return Err(StorageSecurityError::new(
            "invalid_bucket_length",
            format!("bucket name must be 3..={MAX_BUCKET_NAME_LEN} characters"),
        ));
    }
    if bucket.contains("..") || bucket.contains('/') || bucket.contains('\\') {
        return Err(StorageSecurityError::new(
            "invalid_bucket_chars",
            "bucket name must not contain path separators or traversal segments",
        ));
    }
    let bytes = bucket.as_bytes();
    if !bytes[0].is_ascii_lowercase() && !bytes[0].is_ascii_digit() {
        return Err(StorageSecurityError::new(
            "invalid_bucket_edge",
            "bucket name must start with a lowercase ASCII letter or digit",
        ));
    }
    let last = bytes[bytes.len() - 1];
    if !last.is_ascii_lowercase() && !last.is_ascii_digit() {
        return Err(StorageSecurityError::new(
            "invalid_bucket_edge",
            "bucket name must end with a lowercase ASCII letter or digit",
        ));
    }
    if !bytes.iter().all(|b| {
        b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-' || *b == b'.' || *b == b'_'
    }) {
        return Err(StorageSecurityError::new(
            "invalid_bucket_chars",
            "bucket name contains disallowed characters",
        ));
    }
    Ok(())
}

/// Validates an object key against path traversal, null bytes, control chars, and backslashes.
pub fn validate_object_key(key: &str) -> Result<(), StorageSecurityError> {
    if key.is_empty() || key.len() > MAX_OBJECT_KEY_LEN {
        return Err(StorageSecurityError::new(
            "invalid_object_key_length",
            format!("object key must be 1..={MAX_OBJECT_KEY_LEN} bytes"),
        ));
    }
    if key.starts_with('/') || key.contains('\\') || key.contains('\0') {
        return Err(StorageSecurityError::new(
            "invalid_object_key",
            "object key must be relative and must not contain backslashes or null bytes",
        ));
    }
    if key.chars().any(|c| c.is_control()) {
        return Err(StorageSecurityError::new(
            "invalid_object_key_control",
            "object key must not contain control characters",
        ));
    }
    for segment in key.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err(StorageSecurityError::new(
                "invalid_object_key_segment",
                "object key must not contain empty, '.', or '..' path segments",
            ));
        }
    }
    Ok(())
}

/// Parsed fields from an AWS SigV4 `Authorization` header.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SigV4Authorization {
    pub access_key_id: String,
    pub date: String,
    pub region: String,
    pub service: String,
    pub signed_headers: Vec<String>,
    pub signature: String,
}

/// Parses an `AWS4-HMAC-SHA256 Credential=..., SignedHeaders=..., Signature=...` header.
pub fn parse_sigv4_authorization(header: &str) -> Result<SigV4Authorization, StorageSecurityError> {
    let rest = header
        .trim()
        .strip_prefix("AWS4-HMAC-SHA256")
        .map(str::trim)
        .ok_or_else(|| {
            StorageSecurityError::new(
                "unsupported_sigv4_algorithm",
                "expected AWS4-HMAC-SHA256 authorization scheme",
            )
        })?;

    let mut credential = None;
    let mut signed_headers = None;
    let mut signature = None;

    for part in rest.split(',') {
        let trimmed = part.trim();
        if let Some(v) = trimmed.strip_prefix("Credential=") {
            credential = Some(v.trim());
        } else if let Some(v) = trimmed.strip_prefix("SignedHeaders=") {
            signed_headers = Some(v.trim());
        } else if let Some(v) = trimmed.strip_prefix("Signature=") {
            signature = Some(v.trim());
        }
    }

    let credential = credential.ok_or_else(|| {
        StorageSecurityError::new("missing_sigv4_credential", "missing Credential parameter")
    })?;
    let mut cred_parts = credential.split('/');
    let access_key_id = cred_parts.next().unwrap_or_default().to_owned();
    let date = cred_parts.next().unwrap_or_default().to_owned();
    let region = cred_parts.next().unwrap_or_default().to_owned();
    let service = cred_parts.next().unwrap_or_default().to_owned();
    let terminator = cred_parts.next().unwrap_or_default();

    if access_key_id.is_empty()
        || date.len() != 8
        || !date.bytes().all(|b| b.is_ascii_digit())
        || region.is_empty()
        || service.is_empty()
        || terminator != "aws4_request"
        || cred_parts.next().is_some()
    {
        return Err(StorageSecurityError::new(
            "invalid_sigv4_credential",
            "Credential must match <access_key>/<YYYYMMDD>/<region>/<service>/aws4_request",
        ));
    }

    let signed_headers: Vec<String> = signed_headers
        .ok_or_else(|| {
            StorageSecurityError::new(
                "missing_sigv4_signed_headers",
                "missing SignedHeaders parameter",
            )
        })?
        .split(';')
        .map(|h| h.trim().to_ascii_lowercase())
        .filter(|h| !h.is_empty())
        .collect();
    if signed_headers.is_empty() {
        return Err(StorageSecurityError::new(
            "empty_sigv4_signed_headers",
            "SignedHeaders must list at least one header",
        ));
    }

    let signature = signature
        .ok_or_else(|| {
            StorageSecurityError::new("missing_sigv4_signature", "missing Signature parameter")
        })?
        .to_ascii_lowercase();
    if signature.len() != 64 || !signature.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(StorageSecurityError::new(
            "invalid_sigv4_signature",
            "Signature must be a 64-character hex SHA-256 HMAC",
        ));
    }

    Ok(SigV4Authorization {
        access_key_id,
        date,
        region,
        service,
        signed_headers,
        signature,
    })
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    let signing_key = hmac::Key::new(hmac::HMAC_SHA256, key);
    let tag = hmac::sign(&signing_key, data);
    let mut out = [0u8; 32];
    out.copy_from_slice(tag.as_ref());
    out
}

/// Derives the AWS SigV4 signing key for `(secret_key, date, region, service)`.
pub fn derive_sigv4_signing_key(
    secret_key: &str,
    date: &str,
    region: &str,
    service: &str,
) -> [u8; 32] {
    let mut initial = Vec::with_capacity(4 + secret_key.len());
    initial.extend_from_slice(b"AWS4");
    initial.extend_from_slice(secret_key.as_bytes());
    let k_date = hmac_sha256(&initial, date.as_bytes());
    let k_region = hmac_sha256(&k_date, region.as_bytes());
    let k_service = hmac_sha256(&k_region, service.as_bytes());
    hmac_sha256(&k_service, b"aws4_request")
}

/// Computes the hex-encoded AWS SigV4 signature for a prebuilt `string_to_sign`.
pub fn compute_sigv4_signature(
    secret_key: &str,
    date: &str,
    region: &str,
    service: &str,
    string_to_sign: &str,
) -> String {
    let key = derive_sigv4_signing_key(secret_key, date, region, service);
    let sig = hmac_sha256(&key, string_to_sign.as_bytes());
    hex::encode(sig)
}

/// Verifies a SigV4 signature in constant time using `subtle::ConstantTimeEq`.
pub fn verify_sigv4_signature(
    secret_key: &str,
    auth: &SigV4Authorization,
    string_to_sign: &str,
) -> bool {
    let expected = compute_sigv4_signature(
        secret_key,
        &auth.date,
        &auth.region,
        &auth.service,
        string_to_sign,
    );
    expected
        .as_bytes()
        .ct_eq(auth.signature.to_ascii_lowercase().as_bytes())
        .into()
}

/// Single part descriptor submitted to S3 `CompleteMultipartUpload`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MultipartPartDescriptor {
    pub part_number: u32,
    pub etag: String,
    pub size_bytes: u64,
}

/// Validates multipart part ordering, uniqueness, ETag format, and count bounds.
pub fn validate_multipart_parts(
    parts: &[MultipartPartDescriptor],
) -> Result<(), StorageSecurityError> {
    if parts.is_empty() {
        return Err(StorageSecurityError::new(
            "empty_multipart_parts",
            "at least one multipart part is required",
        ));
    }
    if parts.len() > MAX_MULTIPART_PARTS {
        return Err(StorageSecurityError::new(
            "too_many_multipart_parts",
            format!("multipart upload exceeds {MAX_MULTIPART_PARTS} parts"),
        ));
    }
    let mut prev = 0u32;
    for part in parts {
        if part.part_number == 0 || part.part_number > MAX_MULTIPART_PARTS as u32 {
            return Err(StorageSecurityError::new(
                "invalid_part_number",
                format!(
                    "part number {} out of range 1..={MAX_MULTIPART_PARTS}",
                    part.part_number
                ),
            ));
        }
        if part.part_number <= prev {
            return Err(StorageSecurityError::new(
                "invalid_part_order",
                "multipart parts must be strictly sorted by ascending part_number",
            ));
        }
        let cleaned = part.etag.trim().trim_matches('"');
        if cleaned.is_empty() || !cleaned.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-') {
            return Err(StorageSecurityError::new(
                "invalid_part_etag",
                format!("part {} has invalid ETag", part.part_number),
            ));
        }
        prev = part.part_number;
    }
    Ok(())
}

/// Computes a deterministic SHA-256 composite ETag for a validated multipart upload.
pub fn compute_multipart_composite_etag(
    parts: &[MultipartPartDescriptor],
) -> Result<String, StorageSecurityError> {
    validate_multipart_parts(parts)?;
    let mut hasher = Sha256::new();
    for part in parts {
        let cleaned = part.etag.trim().trim_matches('"').to_ascii_lowercase();
        hasher.update(part.part_number.to_be_bytes());
        hasher.update(cleaned.as_bytes());
        hasher.update(b":");
    }
    let digest = hex::encode(&hasher.finalize()[..16]);
    Ok(format!("\"{digest}-{}\"", parts.len()))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MediaRiskLevel {
    Safe,
    Warning,
    Blocked,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MediaInspectionReport {
    pub detected_mime: Option<&'static str>,
    pub risk: MediaRiskLevel,
    pub reasons: Vec<&'static str>,
}

/// Sniffs common media, archive, document, and executable formats from magic bytes.
pub fn sniff_media_mime(header: &[u8]) -> Option<&'static str> {
    if header.len() >= 8 && header.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return Some("image/png");
    }
    if header.len() >= 3 && header.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some("image/jpeg");
    }
    if header.len() >= 6 && (header.starts_with(b"GIF87a") || header.starts_with(b"GIF89a")) {
        return Some("image/gif");
    }
    if header.len() >= 12 && header.starts_with(b"RIFF") && &header[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    if header.len() >= 12 && &header[4..8] == b"ftyp" {
        let brand = &header[8..12];
        if brand == b"avif" || brand == b"avis" {
            return Some("image/avif");
        }
        if brand == b"heic" || brand == b"heix" || brand == b"hevc" || brand == b"mif1" {
            return Some("image/heic");
        }
        if brand == b"isom" || brand == b"mp42" || brand == b"mp41" || brand == b"M4V " {
            return Some("video/mp4");
        }
    }
    if header.len() >= 2 && header.starts_with(b"BM") {
        return Some("image/bmp");
    }
    if header.len() >= 4 && (header.starts_with(b"II*\x00") || header.starts_with(b"MM\x00*")) {
        return Some("image/tiff");
    }
    if header.len() >= 5 && header.starts_with(b"%PDF-") {
        return Some("application/pdf");
    }
    if header.len() >= 4 && header.starts_with(&[b'P', b'K', 0x03, 0x04]) {
        return Some("application/zip");
    }
    if header.len() >= 4 && header.starts_with(&[0x7F, b'E', b'L', b'F']) {
        return Some("application/x-elf");
    }
    if header.len() >= 4 && header.starts_with(&[0x00, b'a', b's', b'm']) {
        return Some("application/wasm");
    }
    if header.len() >= 4
        && (header.starts_with(&[0xFE, 0xED, 0xFA, 0xCF])
            || header.starts_with(&[0xCF, 0xFA, 0xED, 0xFE])
            || header.starts_with(&[0xCA, 0xFE, 0xBA, 0xBE]))
    {
        return Some("application/x-mach-binary");
    }
    if header.len() >= 2 && header.starts_with(b"MZ") {
        return Some("application/x-dosexec");
    }
    if header.starts_with(b"#!") {
        return Some("text/x-shellscript");
    }
    let prefix = std::str::from_utf8(&header[..header.len().min(512)]).ok()?;
    let lower = prefix.trim_start().to_ascii_lowercase();
    if lower.starts_with("<svg") || (lower.starts_with("<?xml") && lower.contains("<svg")) {
        return Some("image/svg+xml");
    }
    if lower.starts_with("<!doctype html") || lower.starts_with("<html") {
        return Some("text/html");
    }
    None
}

/// Inspects an uploaded payload prefix against declared MIME and executable/XSS hazards.
pub fn inspect_upload_security(declared_mime: &str, sample: &[u8]) -> MediaInspectionReport {
    let detected = sniff_media_mime(sample);
    let mut reasons = Vec::new();
    let mut risk = MediaRiskLevel::Safe;

    if let Some(mime) = detected {
        if matches!(
            mime,
            "application/x-elf"
                | "application/x-mach-binary"
                | "application/x-dosexec"
                | "application/wasm"
                | "text/x-shellscript"
        ) {
            risk = MediaRiskLevel::Blocked;
            reasons.push("executable_binary_blocked");
        }
        if mime == "image/svg+xml" {
            if let Ok(text) = std::str::from_utf8(&sample[..sample.len().min(65_536)]) {
                let lower = text.to_ascii_lowercase();
                if lower.contains("<script")
                    || lower.contains("javascript:")
                    || lower.contains("onload=")
                    || lower.contains("onerror=")
                    || lower.contains("<foreignobject")
                {
                    risk = MediaRiskLevel::Blocked;
                    reasons.push("svg_active_content_blocked");
                } else {
                    risk = MediaRiskLevel::Warning;
                    reasons.push("svg_requires_sanitization");
                }
            }
        }
        let declared = declared_mime
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        if !declared.is_empty() && declared != "application/octet-stream" && declared != mime {
            let zip_ooxml = mime == "application/zip"
                && (declared.starts_with("application/vnd.openxmlformats-officedocument.")
                    || declared == "application/epub+zip"
                    || declared == "application/java-archive");
            if !zip_ooxml && risk != MediaRiskLevel::Blocked {
                risk = MediaRiskLevel::Warning;
                reasons.push("declared_mime_mismatch");
            }
        }
    }

    MediaInspectionReport {
        detected_mime: detected,
        risk,
        reasons,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bucket_and_object_key_validation() {
        assert!(validate_bucket_name("public-assets.v1").is_ok());
        assert!(validate_bucket_name("../evil").is_err());
        assert!(validate_bucket_name("ab").is_err());
        assert!(validate_bucket_name("UpperCase").is_err());

        assert!(validate_object_key("org/2026/report.pdf").is_ok());
        assert!(validate_object_key("/leading-slash.png").is_err());
        assert!(validate_object_key("org/../secret.env").is_err());
        assert!(validate_object_key("org\\win.txt").is_err());
        assert!(validate_object_key("a//b.txt").is_err());
    }

    #[test]
    fn sigv4_parse_sign_and_constant_time_verify() {
        let secret = "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY";
        let sts = "AWS4-HMAC-SHA256\n20261220T020000Z\n20261220/us-east-1/s3/aws4_request\nabcdef";
        let sig = compute_sigv4_signature(secret, "20261220", "us-east-1", "s3", sts);
        let header = format!(
            "AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE/20261220/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-date, Signature={sig}"
        );
        let parsed = parse_sigv4_authorization(&header).expect("parse sigv4");
        assert_eq!(parsed.access_key_id, "AKIAEXAMPLE");
        assert_eq!(parsed.signed_headers, vec!["host", "x-amz-date"]);
        assert!(verify_sigv4_signature(secret, &parsed, sts));
        assert!(!verify_sigv4_signature("wrong-secret", &parsed, sts));
    }

    #[test]
    fn multipart_validation_and_composite_etag() {
        let parts = vec![
            MultipartPartDescriptor {
                part_number: 1,
                etag: "\"abcd1234\"".to_owned(),
                size_bytes: 5 * 1024 * 1024,
            },
            MultipartPartDescriptor {
                part_number: 2,
                etag: "\"ef567890\"".to_owned(),
                size_bytes: 1024,
            },
        ];
        let etag = compute_multipart_composite_etag(&parts).expect("composite etag");
        assert!(etag.starts_with('"') && etag.ends_with("-2\""));

        let bad_order = vec![parts[1].clone(), parts[0].clone()];
        assert!(validate_multipart_parts(&bad_order).is_err());
    }

    #[test]
    fn magic_byte_sniff_and_security_blocking() {
        let png = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0];
        let ok = inspect_upload_security("image/png", &png);
        assert_eq!(ok.detected_mime, Some("image/png"));
        assert_eq!(ok.risk, MediaRiskLevel::Safe);

        let elf = [0x7F, b'E', b'L', b'F', 2, 1, 1, 0];
        let blocked = inspect_upload_security("image/png", &elf);
        assert_eq!(blocked.risk, MediaRiskLevel::Blocked);
        assert!(blocked.reasons.contains(&"executable_binary_blocked"));

        let wasm = [0x00, b'a', b's', b'm', 1, 0, 0, 0];
        let wasm_blocked = inspect_upload_security("image/png", &wasm);
        assert_eq!(wasm_blocked.risk, MediaRiskLevel::Blocked);
        assert!(wasm_blocked.reasons.contains(&"executable_binary_blocked"));

        let svg_xss = b"<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>";
        let svg_report = inspect_upload_security("image/svg+xml", svg_xss);
        assert_eq!(svg_report.risk, MediaRiskLevel::Blocked);
        assert!(svg_report.reasons.contains(&"svg_active_content_blocked"));
    }
}
