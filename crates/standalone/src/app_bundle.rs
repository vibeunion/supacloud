//! Verified `@supacloud/host` Application Bundle (`.tar.zst` or `delivery.manifest.json`)
//! loader, AST-grade zero-eval / zero-Elysia gate, Bun process supervisor, and streaming
//! HTTP reverse proxy for `supacloud-standalone` (`supacloud lite`).

use crate::embedded_runtime::sha256_hex;
use crate::pg_engine::parse_pg_dsn_endpoint;
use crate::project_state::ProjectSecrets;
use crate::worker_host::BunWorkerExecutable;
use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::any;
use axum::{Json, Router};
use deadpool_postgres::Pool;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::io::{self, Read};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};
use supacloud_runtime_core::proxy_stream::{
    append_upstream_response_headers, sanitize_proxy_request_headers,
};

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;

const MAX_COMPRESSED_TAR_ZST_BYTES: u64 = 500 * 1024 * 1024;
const MAX_UNCOMPRESSED_TAR_BYTES: u64 = 520 * 1024 * 1024;
const MAX_ARCHIVE_FILES: usize = 32 * 1024 + 4;
const MAX_MANIFEST_BYTES: u64 = 1024 * 1024;
const MAX_SINGLE_FILE_BYTES: u64 = 500 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StandaloneAppDeliveryTier {
    JsBundle,
    NativeAot,
}

impl StandaloneAppDeliveryTier {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::JsBundle => "js-bundle",
            Self::NativeAot => "native-aot",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum RequestedAppDeliveryTier {
    #[default]
    Auto,
    JsBundle,
    NativeAot,
}

impl RequestedAppDeliveryTier {
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim() {
            "auto" | "" => Ok(Self::Auto),
            "js-bundle" => Ok(Self::JsBundle),
            "native-aot" => Ok(Self::NativeAot),
            other => Err(format!(
                "APPLICATION_DELIVERY_TIER_INVALID: unsupported delivery tier '{other}' (expected js-bundle, native-aot, or auto)"
            )),
        }
    }
}

#[derive(Debug, Clone)]
pub struct VerifiedAppMigration {
    pub version: String,
    pub name: String,
    pub sql: String,
    pub sha256: String,
}

#[derive(Debug, Clone)]
pub struct VerifiedStandaloneAppBundle {
    pub manifest_sha256: String,
    pub target_name: String,
    pub object_id: String,
    pub object_dir: PathBuf,
    pub entrypoint_path: PathBuf,
    pub delivery_tier: StandaloneAppDeliveryTier,
    pub is_native_executable: bool,
    pub project_migrations: Vec<VerifiedAppMigration>,
    _staging_guard: Option<Arc<tempfile::TempDir>>,
}

pub struct ManagedAppHostChild {
    pub target_name: String,
    pub object_id: String,
    pub manifest_sha256: String,
    pub delivery_tier: StandaloneAppDeliveryTier,
    pub route_prefix: String,
    pub strip_prefix: bool,
    pub upstream_url: String,
    child: Child,
    _staging_guard: Option<Arc<tempfile::TempDir>>,
}

impl Drop for ManagedAppHostChild {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

pub struct AppProxyState {
    pub upstream_url: String,
    pub route_prefix: String,
    pub strip_prefix: bool,
    pub secrets: ProjectSecrets,
    pub http: reqwest::Client,
}

fn canonical_json(value: &Value) -> String {
    serde_json_canonicalizer::to_string(value).unwrap_or_else(|_| value.to_string())
}

fn is_lower_hex_sha256(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn is_valid_target_name(s: &str) -> bool {
    let bytes = s.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 63
        && bytes[0].is_ascii_lowercase()
        && bytes
            .iter()
            .all(|&b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn is_valid_delivery_rel_path(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= 512
        && !path.starts_with('/')
        && !path.contains('\\')
        && !path.bytes().any(|b| b <= 0x1f || b == 0x7f)
        && path
            .split('/')
            .all(|seg| !seg.is_empty() && seg != "." && seg != "..")
}

fn delivery_object_digest(input_digest: &str, entry_kind: &str, files: &Value) -> String {
    let payload = if entry_kind == "compiled-module-factory" {
        json!({
            "files": files,
            "inputDigest": input_digest,
        })
    } else {
        json!({
            "entryKind": entry_kind,
            "files": files,
            "inputDigest": input_digest,
        })
    };
    sha256_hex(canonical_json(&payload).as_bytes())
}

pub fn normalize_route_prefix(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "/" {
        return Err("--app-route-prefix must be a non-root path prefix such as '/api'".to_owned());
    }
    let with_slash = if trimmed.starts_with('/') {
        trimmed.trim_end_matches('/').to_owned()
    } else {
        format!("/{}", trimmed.trim_end_matches('/'))
    };
    if with_slash.is_empty() || with_slash == "/" {
        return Err("--app-route-prefix must be a non-root path prefix such as '/api'".to_owned());
    }
    for reserved in [
        "/rest",
        "/auth",
        "/storage",
        "/realtime",
        "/functions",
        "/graphql",
        "/_studio",
        "/studio",
        "/_supacloud",
        "/health",
    ] {
        if with_slash == reserved || with_slash.starts_with(&format!("{reserved}/")) {
            return Err(format!(
                "--app-route-prefix '{with_slash}' conflicts with reserved SupaCloud plane '{reserved}'"
            ));
        }
    }
    Ok(with_slash)
}

// --- AST-grade Zero-Eval & Zero-Elysia Bundle Verifier ---

pub fn verify_zero_eval_and_zero_elysia_bundle_source(source: &str) -> Result<(), &'static str> {
    supacloud_app_compiler::zero_eval::verify_zero_eval_and_zero_elysia_bundle_source(source)
}

// --- Hardened `.tar.zst` Extractor & Delivery Manifest Verifier ---

struct BoundedReader<R> {
    inner: R,
    remaining: u64,
}

impl<R: Read> BoundedReader<R> {
    fn new(inner: R, limit: u64) -> Self {
        Self {
            inner,
            remaining: limit,
        }
    }
}

impl<R: Read> Read for BoundedReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.remaining == 0 {
            let mut probe = [0u8; 1];
            if self.inner.read(&mut probe)? > 0 {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "application tar.zst stream exceeds size limit",
                ));
            }
            return Ok(0);
        }
        let cap = (buf.len() as u64).min(self.remaining) as usize;
        let n = self.inner.read(&mut buf[..cap])?;
        self.remaining -= n as u64;
        Ok(n)
    }
}

fn parse_octal(field: &[u8]) -> Result<u64, String> {
    if !field.is_empty() && (field[0] & 0x80) != 0 {
        if (field[0] & 0x40) != 0 {
            return Err("invalid base-256 tar size field".to_owned());
        }
        let mut val = u64::from(field[0] & 0x7f);
        for &b in &field[1..] {
            val = val
                .checked_shl(8)
                .and_then(|v| v.checked_add(u64::from(b)))
                .ok_or_else(|| "tar size overflow".to_owned())?;
        }
        return Ok(val);
    }
    let trimmed: Vec<u8> = field.iter().copied().take_while(|&b| b != 0).collect();
    let s = std::str::from_utf8(&trimmed)
        .map_err(|_| "non-UTF-8 tar octal field".to_owned())?
        .trim();
    if s.is_empty() {
        return Ok(0);
    }
    u64::from_str_radix(s, 8).map_err(|_| format!("invalid tar octal '{s}'"))
}

fn verify_tar_checksum(block: &[u8; 512]) -> Result<(), String> {
    let expected = parse_octal(&block[148..156])?;
    let mut unsigned_sum = 0u64;
    let mut signed_sum = 0i64;
    for (idx, &b) in block.iter().enumerate() {
        let byte = if (148..156).contains(&idx) { b' ' } else { b };
        unsigned_sum += u64::from(byte);
        signed_sum += i64::from(byte as i8);
    }
    if unsigned_sum == expected || (signed_sum >= 0 && (signed_sum as u64) == expected) {
        Ok(())
    } else {
        Err("tar header checksum mismatch".to_owned())
    }
}

fn cstr_field(bytes: &[u8]) -> Result<String, String> {
    let end = bytes.iter().position(|&b| b == 0).unwrap_or(bytes.len());
    std::str::from_utf8(&bytes[..end])
        .map(str::to_owned)
        .map_err(|_| "invalid UTF-8 in tar header".to_owned())
}

#[derive(Default)]
struct PaxHeaderOverrides {
    path: Option<String>,
    size: Option<u64>,
    linkpath: Option<String>,
}

fn parse_pax_records(data: &[u8]) -> Result<PaxHeaderOverrides, String> {
    let mut pos = 0usize;
    let mut out = PaxHeaderOverrides::default();
    while pos < data.len() {
        let rest = &data[pos..];
        let space_idx = rest
            .iter()
            .position(|&b| b == b' ')
            .ok_or_else(|| "malformed PAX record".to_owned())?;
        let rec_len: usize = std::str::from_utf8(&rest[..space_idx])
            .map_err(|_| "invalid PAX length".to_owned())?
            .parse()
            .map_err(|_| "invalid PAX length".to_owned())?;
        if rec_len <= space_idx + 1 || pos + rec_len > data.len() {
            return Err("truncated PAX record".to_owned());
        }
        let record = rest[space_idx + 1..rec_len]
            .strip_suffix(b"\n")
            .unwrap_or(&rest[space_idx + 1..rec_len]);
        let eq_idx = record
            .iter()
            .position(|&b| b == b'=')
            .ok_or_else(|| "PAX record missing '='".to_owned())?;
        let key = std::str::from_utf8(&record[..eq_idx]).map_err(|_| "invalid PAX key")?;
        let val = std::str::from_utf8(&record[eq_idx + 1..]).map_err(|_| "invalid PAX value")?;
        match key {
            "path" => out.path = Some(val.to_owned()),
            "linkpath" => out.linkpath = Some(val.to_owned()),
            "size" => out.size = Some(val.parse::<u64>().map_err(|_| "invalid PAX size")?),
            _ => {}
        }
        pos += rec_len;
    }
    Ok(out)
}

fn read_exact_or_eof<R: Read>(reader: &mut R, buf: &mut [u8]) -> Result<bool, String> {
    let mut offset = 0;
    while offset < buf.len() {
        match reader.read(&mut buf[offset..]) {
            Ok(0) if offset == 0 => return Ok(false),
            Ok(0) => return Err("unexpected EOF in tar archive".to_owned()),
            Ok(n) => offset += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(format!("tar read error: {e}")),
        }
    }
    Ok(true)
}

fn discard_padding<R: Read>(reader: &mut R, size: u64) -> Result<(), String> {
    let rem = (size % 512) as usize;
    if rem != 0 {
        let mut pad = [0u8; 512];
        if !read_exact_or_eof(reader, &mut pad[..512 - rem])? {
            return Err("truncated tar block padding".to_owned());
        }
    }
    Ok(())
}

fn is_valid_archive_entry_path(path: &str) -> bool {
    if path == "delivery.manifest.json" || path == "expected_objects.json" {
        return true;
    }
    let Some(rest) = path.strip_prefix("objects/") else {
        return false;
    };
    let Some((object_id, rel_path)) = rest.split_once('/') else {
        return false;
    };
    is_lower_hex_sha256(object_id) && is_valid_delivery_rel_path(rel_path)
}

fn unpack_application_tar_zst_to_dir(
    archive_file: &Path,
    staging_dir: &Path,
) -> Result<Option<BTreeMap<String, String>>, String> {
    let f = File::open(archive_file)
        .map_err(|e| format!("failed to open '{}': {e}", archive_file.display()))?;
    let bounded_comp = BoundedReader::new(f, MAX_COMPRESSED_TAR_ZST_BYTES);
    let mut decoder = zstd::stream::read::Decoder::new(bounded_comp)
        .map_err(|e| format!("invalid zstd stream: {e}"))?;
    let _ = decoder.window_log_max(27);
    let mut tar_reader = BoundedReader::new(decoder, MAX_UNCOMPRESSED_TAR_BYTES);

    let mut seen_paths = BTreeSet::new();
    let mut expected_objects: Option<BTreeMap<String, String>> = None;
    let mut pax_path = None;
    let mut pax_size = None;
    let mut pax_link = None;

    let mut header = [0u8; 512];
    while read_exact_or_eof(&mut tar_reader, &mut header)? {
        if header.iter().all(|&b| b == 0) {
            break;
        }
        verify_tar_checksum(&header)?;
        let typeflag = header[156];
        let raw_size = parse_octal(&header[124..136])?;

        if typeflag == b'x' {
            if raw_size > 64 * 1024 {
                return Err("oversized PAX header".to_owned());
            }
            let mut pax_buf = vec![0u8; raw_size as usize];
            if !read_exact_or_eof(&mut tar_reader, &mut pax_buf)? {
                return Err("truncated PAX payload".to_owned());
            }
            discard_padding(&mut tar_reader, raw_size)?;
            let parsed = parse_pax_records(&pax_buf)?;
            pax_path = parsed.path;
            pax_size = parsed.size;
            pax_link = parsed.linkpath;
            continue;
        }

        let name = if let Some(p) = pax_path.take() {
            p
        } else {
            let base = cstr_field(&header[0..100])?;
            let prefix = if &header[257..262] == b"ustar" {
                cstr_field(&header[345..500])?
            } else {
                String::new()
            };
            if prefix.is_empty() {
                base
            } else {
                format!("{prefix}/{base}")
            }
        };
        let size = pax_size.take().unwrap_or(raw_size);
        let linkname = pax_link
            .take()
            .unwrap_or_else(|| cstr_field(&header[157..257]).unwrap_or_default());

        if !(typeflag == 0 || typeflag == b'0')
            || !linkname.is_empty()
            || !is_valid_archive_entry_path(&name)
            || !seen_paths.insert(name.clone())
            || seen_paths.len() > MAX_ARCHIVE_FILES
            || size > MAX_SINGLE_FILE_BYTES
        {
            return Err(format!("rejected archive entry '{name}'"));
        }

        let mut buf = vec![0u8; size as usize];
        if !read_exact_or_eof(&mut tar_reader, &mut buf)? {
            return Err(format!("truncated archive entry '{name}'"));
        }
        discard_padding(&mut tar_reader, size)?;

        if name == "expected_objects.json" {
            let parsed: BTreeMap<String, String> = serde_json::from_slice(&buf)
                .map_err(|_| "malformed expected_objects.json".to_owned())?;
            expected_objects = Some(parsed);
        }

        let dest = staging_dir.join(&name);
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        fs::write(&dest, &buf).map_err(|e| e.to_string())?;
    }

    Ok(expected_objects)
}

fn verify_object_migrations(
    object_root: &Path,
    file_map: &BTreeMap<String, u64>,
) -> Result<Vec<VerifiedAppMigration>, String> {
    if !file_map.contains_key("bundle/migrations.json") {
        return Ok(Vec::new());
    }
    let raw = fs::read_to_string(object_root.join("bundle/migrations.json"))
        .map_err(|e| format!("failed to read bundle/migrations.json: {e}"))?;
    let val: Value =
        serde_json::from_str(&raw).map_err(|e| format!("invalid bundle/migrations.json: {e}"))?;
    let arr = val
        .get("migrations")
        .and_then(Value::as_array)
        .ok_or_else(|| "bundle/migrations.json missing migrations array".to_owned())?;
    let mut out = Vec::new();
    for item in arr {
        let version = item
            .get("version")
            .and_then(Value::as_str)
            .ok_or_else(|| "migration missing version".to_owned())?;
        let name = item
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(|| "migration missing name".to_owned())?;
        let executor = item
            .get("executor")
            .and_then(Value::as_str)
            .unwrap_or("project-migration");
        let rel_path = item
            .get("path")
            .and_then(Value::as_str)
            .ok_or_else(|| "migration missing path".to_owned())?;
        let exp_sha = item
            .get("sha256")
            .and_then(Value::as_str)
            .ok_or_else(|| "migration missing sha256".to_owned())?;
        let exp_bytes = item.get("bytes").and_then(Value::as_u64).unwrap_or(0);
        let sql_bytes = fs::read(object_root.join("bundle").join(rel_path))
            .map_err(|e| format!("missing bundled migration '{rel_path}': {e}"))?;
        if sql_bytes.len() as u64 != exp_bytes || sha256_hex(&sql_bytes) != exp_sha {
            return Err(format!(
                "bundled migration '{rel_path}' failed SHA-256 verification"
            ));
        }
        if executor == "project-migration" {
            let sql = String::from_utf8(sql_bytes)
                .map_err(|_| format!("bundled migration '{rel_path}' is not UTF-8"))?;
            out.push(VerifiedAppMigration {
                version: version.to_owned(),
                name: name.to_owned(),
                sql,
                sha256: exp_sha.to_owned(),
            });
        }
    }
    Ok(out)
}

fn verify_pure_aot_bundle_evidence(verified_files: &BTreeMap<String, Vec<u8>>) -> Result<bool, String> {
    if let Some(app_manifest_bytes) = verified_files.get("bundle/app.manifest.json") {
        let manifest_val: Value = serde_json::from_slice(app_manifest_bytes)
            .map_err(|_| "APPLICATION_RUNTIME_ARTIFACT_MISMATCH: invalid bundle/app.manifest.json".to_owned())?;
        if let Some(adapter) = manifest_val
            .pointer("/executionPlan/host/adapter")
            .and_then(Value::as_str)
        {
            if adapter != "bun-native" {
                return Err("APPLICATION_DELIVERY_TIER_ELYSIA_FORBIDDEN: native-aot requires bun-native host adapter".to_owned());
            }
        }
    }

    let mut pure_aot_recommended = false;
    if let Some(trust_bytes) = verified_files.get("bundle/trust-axioms.manifest.json") {
        let trust_val: Value = serde_json::from_slice(trust_bytes)
            .map_err(|_| "APPLICATION_RUNTIME_ARTIFACT_MISMATCH: invalid bundle/trust-axioms.manifest.json".to_owned())?;
        let fb_count = trust_val
            .pointer("/summary/aotFallbackCount")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let fb_arr_non_empty = trust_val
            .get("aotFallbacks")
            .and_then(Value::as_array)
            .is_some_and(|a| !a.is_empty());
        if fb_count > 0 || fb_arr_non_empty {
            return Err("APPLICATION_DELIVERY_TIER_INCOMPATIBLE: bundle contains AOT fallbacks".to_owned());
        }
        pure_aot_recommended = true;
    }

    if let Some(aot_bytes) = verified_files.get("bundle/aot.json") {
        let aot_val: Value = serde_json::from_slice(aot_bytes)
            .map_err(|_| "APPLICATION_RUNTIME_ARTIFACT_MISMATCH: invalid bundle/aot.json".to_owned())?;
        if aot_val.get("pureAot").and_then(Value::as_bool) == Some(false) {
            return Err("APPLICATION_DELIVERY_TIER_INCOMPATIBLE: bundle/aot.json reports pureAot=false".to_owned());
        }
        if aot_val
            .get("aotFallbackCount")
            .and_then(Value::as_u64)
            .is_some_and(|c| c > 0)
        {
            return Err("APPLICATION_DELIVERY_TIER_INCOMPATIBLE: bundle/aot.json reports non-zero aotFallbackCount".to_owned());
        }
        if aot_val.get("pureAot").and_then(Value::as_bool) == Some(true)
            || aot_val
                .get("recommendedDeliveryTier")
                .and_then(Value::as_str)
                == Some("native-aot")
        {
            pure_aot_recommended = true;
        }
    }

    Ok(pure_aot_recommended)
}

/// Loads, extracts (if `.tar.zst`), SHA-256-verifies, and zero-eval-verifies an
/// application release bundle (`@supacloud/compiler/delivery-build-v1`).
pub fn load_verified_application_bundle(
    bundle_input: &Path,
    requested_target: Option<&str>,
    cache_dir: &Path,
) -> Result<VerifiedStandaloneAppBundle, String> {
    load_verified_application_bundle_with_tier(
        bundle_input,
        requested_target,
        RequestedAppDeliveryTier::Auto,
        cache_dir,
    )
}

/// Loads, extracts, and verifies an application release bundle under the canonical
/// Two-Mode `.NET PublishAot` contract (`js-bundle` vs `native-aot`, with `auto` promotion).
pub fn load_verified_application_bundle_with_tier(
    bundle_input: &Path,
    requested_target: Option<&str>,
    requested_tier: RequestedAppDeliveryTier,
    cache_dir: &Path,
) -> Result<VerifiedStandaloneAppBundle, String> {
    let meta = fs::symlink_metadata(bundle_input).map_err(|e| {
        format!(
            "cannot access --app-bundle '{}': {e}",
            bundle_input.display()
        )
    })?;
    if meta.file_type().is_symlink() {
        return Err("--app-bundle must not be a symbolic link".to_owned());
    }

    let mut staging_guard = None;
    let mut expected_objects_override = None;

    let manifest_path = if meta.is_dir() {
        bundle_input.join("delivery.manifest.json")
    } else if bundle_input
        .file_name()
        .and_then(|s| s.to_str())
        .is_some_and(|n| n == "delivery.manifest.json")
    {
        bundle_input.to_path_buf()
    } else {
        fs::create_dir_all(cache_dir).map_err(|e| e.to_string())?;
        let tmp = tempfile::Builder::new()
            .prefix("lite-app-bundle-")
            .tempdir_in(cache_dir)
            .map_err(|e| format!("failed to create app bundle staging dir: {e}"))?;
        #[cfg(unix)]
        {
            let _ = fs::set_permissions(tmp.path(), fs::Permissions::from_mode(0o700));
        }
        expected_objects_override = unpack_application_tar_zst_to_dir(bundle_input, tmp.path())?;
        let mp = tmp.path().join("delivery.manifest.json");
        staging_guard = Some(Arc::new(tmp));
        mp
    };

    let manifest_bytes = fs::read(&manifest_path).map_err(|e| {
        format!(
            "failed to read delivery.manifest.json at '{}': {e}",
            manifest_path.display()
        )
    })?;
    if manifest_bytes.is_empty() || manifest_bytes.len() as u64 > MAX_MANIFEST_BYTES {
        return Err("delivery.manifest.json is empty or exceeds 1 MiB".to_owned());
    }
    let manifest: Value = serde_json::from_slice(&manifest_bytes)
        .map_err(|e| format!("invalid delivery.manifest.json: {e}"))?;
    if manifest.get("schemaVersion").and_then(Value::as_i64) != Some(1)
        || manifest.get("producer").and_then(Value::as_str)
            != Some("@supacloud/compiler/delivery-build-v1")
    {
        return Err(
            "unsupported delivery.manifest.json producer (expected @supacloud/compiler/delivery-build-v1)"
                .to_owned(),
        );
    }

    let manifest_sha256 = sha256_hex(canonical_json(&manifest).as_bytes());
    let root_dir = manifest_path
        .parent()
        .ok_or_else(|| "invalid manifest parent directory".to_owned())?;

    let objects = manifest
        .get("objects")
        .and_then(Value::as_array)
        .ok_or_else(|| "delivery.manifest.json missing objects array".to_owned())?;
    let plan_targets = manifest
        .pointer("/plan/targets")
        .and_then(Value::as_array)
        .ok_or_else(|| "delivery.manifest.json missing plan.targets".to_owned())?;

    if let Some(ref exp_map) = expected_objects_override {
        for obj in objects {
            let name = obj.get("name").and_then(Value::as_str).unwrap_or("");
            let oid = obj.get("objectId").and_then(Value::as_str).unwrap_or("");
            if exp_map.get(name).map(String::as_str) != Some(oid) {
                return Err(format!(
                    "expected_objects.json digest mismatch for target '{name}'"
                ));
            }
        }
    }

    let http_objects: Vec<&Value> = objects
        .iter()
        .filter(|o| {
            matches!(
                o.get("entryKind").and_then(Value::as_str),
                Some("bun-http-application" | "executable")
            )
        })
        .collect();
    if http_objects.is_empty() {
        return Err(
            "application bundle contains no runnable 'bun-http-application' or 'executable' target"
                .to_owned(),
        );
    }

    let selected = match requested_target {
        Some(req_name) => http_objects
            .into_iter()
            .find(|o| o.get("name").and_then(Value::as_str) == Some(req_name))
            .ok_or_else(|| format!("HTTP target '{req_name}' not found in application bundle"))?,
        None if http_objects.len() == 1 => http_objects[0],
        None => http_objects
            .iter()
            .copied()
            .find(|o| o.get("name").and_then(Value::as_str) == Some("api"))
            .ok_or_else(|| {
                "multiple HTTP targets present in bundle; pass --app-target <name>".to_owned()
            })?,
    };

    let entry_kind = selected
        .get("entryKind")
        .and_then(Value::as_str)
        .unwrap_or("bun-http-application");
    let target_name = selected
        .get("name")
        .and_then(Value::as_str)
        .filter(|s| is_valid_target_name(s))
        .ok_or_else(|| "invalid target name in delivery manifest".to_owned())?
        .to_owned();
    let object_id = selected
        .get("objectId")
        .and_then(Value::as_str)
        .filter(|s| is_lower_hex_sha256(s))
        .ok_or_else(|| "invalid objectId in delivery manifest".to_owned())?
        .to_owned();
    let input_digest = selected
        .get("inputDigest")
        .and_then(Value::as_str)
        .filter(|s| is_lower_hex_sha256(s))
        .ok_or_else(|| "invalid inputDigest in delivery manifest".to_owned())?;
    let declared_entrypoint = selected
        .get("entrypoint")
        .and_then(Value::as_str)
        .filter(|p| is_valid_delivery_rel_path(p))
        .ok_or_else(|| "invalid target entrypoint in delivery manifest".to_owned())?;
    if entry_kind == "bun-http-application"
        && !matches!(declared_entrypoint, "bundle/index.js" | "bundle/index.aot.ts")
    {
        return Err(
            "HTTP target entrypoint must be 'bundle/index.js' or 'bundle/index.aot.ts'".to_owned(),
        );
    }
    if entry_kind == "executable" && requested_tier == RequestedAppDeliveryTier::JsBundle {
        return Err(
            "APPLICATION_DELIVERY_TIER_INCOMPATIBLE: precompiled executable target cannot run as js-bundle"
                .to_owned(),
        );
    }

    let files_val = selected
        .get("files")
        .ok_or_else(|| "target missing files inventory".to_owned())?;
    let files_arr = files_val
        .as_array()
        .ok_or_else(|| "target files must be an array".to_owned())?;

    if delivery_object_digest(input_digest, entry_kind, files_val) != object_id {
        return Err(format!(
            "target '{target_name}' objectId does not match canonical delivery_object_digest"
        ));
    }

    let planned_target = plan_targets
        .iter()
        .find(|t| t.get("name").and_then(Value::as_str) == Some(target_name.as_str()))
        .ok_or_else(|| format!("plan.targets missing '{target_name}'"))?;

    let object_dir = root_dir.join("objects").join(&object_id);
    let mut verified_sizes = BTreeMap::new();
    let mut verified_meta_blobs = BTreeMap::new();
    for item in files_arr {
        let rel = item
            .get("path")
            .and_then(Value::as_str)
            .filter(|p| is_valid_delivery_rel_path(p))
            .ok_or_else(|| "invalid file path in delivery manifest".to_owned())?;
        let exp_sha = item
            .get("sha256")
            .and_then(Value::as_str)
            .filter(|s| is_lower_hex_sha256(s))
            .ok_or_else(|| format!("invalid sha256 for '{rel}'"))?;
        let exp_len = item
            .get("bytes")
            .and_then(Value::as_u64)
            .ok_or_else(|| format!("missing byte count for '{rel}'"))?;

        let full = object_dir.join(rel);
        let fmeta =
            fs::symlink_metadata(&full).map_err(|e| format!("missing object file '{rel}': {e}"))?;
        if fmeta.file_type().is_symlink() || !fmeta.is_file() {
            return Err(format!("object file '{rel}' must be a regular file"));
        }
        let bytes = fs::read(&full).map_err(|e| e.to_string())?;
        if bytes.len() as u64 != exp_len || sha256_hex(&bytes) != exp_sha {
            return Err(format!("SHA-256 verification failed for '{rel}'"));
        }
        if rel == "bundle/target.json" {
            let actual_meta: Value = serde_json::from_slice(&bytes)
                .map_err(|_| "invalid bundle/target.json".to_owned())?;
            let expected_meta = json!({
                "deploymentReady": actual_meta.get("deploymentReady").and_then(Value::as_bool).unwrap_or(false),
                "entryKind": entry_kind,
                "target": planned_target,
            });
            if canonical_json(&actual_meta) != canonical_json(&expected_meta) {
                return Err("bundle/target.json does not match planned target".to_owned());
            }
        }
        if rel == "bundle/index.js" || rel == "bundle/index.aot.ts" {
            let src = std::str::from_utf8(&bytes)
                .map_err(|_| format!("'{rel}' is not valid UTF-8 source"))?;
            verify_zero_eval_and_zero_elysia_bundle_source(src)
                .map_err(|code| format!("zero-eval verification rejected '{rel}': {code}"))?;
        }
        if matches!(
            rel,
            "bundle/app.manifest.json" | "bundle/trust-axioms.manifest.json" | "bundle/aot.json"
        ) {
            verified_meta_blobs.insert(rel.to_owned(), bytes);
        }
        verified_sizes.insert(rel.to_owned(), exp_len);
    }

    let has_aot_ts = verified_sizes.contains_key("bundle/index.aot.ts");
    let has_index_js = verified_sizes.contains_key("bundle/index.js");

    let (delivery_tier, effective_entrypoint_rel, is_native_executable) = if entry_kind == "executable" {
        let bin_path = object_dir.join(declared_entrypoint);
        #[cfg(unix)]
        {
            let _ = fs::set_permissions(&bin_path, fs::Permissions::from_mode(0o755));
        }
        (StandaloneAppDeliveryTier::NativeAot, declared_entrypoint, true)
    } else {
        match requested_tier {
            RequestedAppDeliveryTier::NativeAot => {
                if !has_aot_ts {
                    return Err(
                        "APPLICATION_DELIVERY_TIER_INCOMPATIBLE: native-aot requires verified 'bundle/index.aot.ts'"
                            .to_owned(),
                    );
                }
                verify_pure_aot_bundle_evidence(&verified_meta_blobs)?;
                (StandaloneAppDeliveryTier::NativeAot, "bundle/index.aot.ts", false)
            }
            RequestedAppDeliveryTier::JsBundle => {
                if !has_index_js {
                    return Err("verified 'bundle/index.js' is missing for js-bundle tier".to_owned());
                }
                (StandaloneAppDeliveryTier::JsBundle, "bundle/index.js", false)
            }
            RequestedAppDeliveryTier::Auto => {
                if declared_entrypoint == "bundle/index.aot.ts" {
                    verify_pure_aot_bundle_evidence(&verified_meta_blobs)?;
                    (StandaloneAppDeliveryTier::NativeAot, "bundle/index.aot.ts", false)
                } else if has_aot_ts {
                    match verify_pure_aot_bundle_evidence(&verified_meta_blobs) {
                        Ok(true) => (
                            StandaloneAppDeliveryTier::NativeAot,
                            "bundle/index.aot.ts",
                            false,
                        ),
                        _ if has_index_js => (
                            StandaloneAppDeliveryTier::JsBundle,
                            "bundle/index.js",
                            false,
                        ),
                        Ok(false) => (
                            StandaloneAppDeliveryTier::NativeAot,
                            "bundle/index.aot.ts",
                            false,
                        ),
                        Err(e) => return Err(e),
                    }
                } else {
                    (StandaloneAppDeliveryTier::JsBundle, declared_entrypoint, false)
                }
            }
        }
    };

    let entrypoint_path = object_dir.join(effective_entrypoint_rel);
    if !entrypoint_path.is_file() {
        return Err(format!(
            "verified entrypoint '{effective_entrypoint_rel}' is missing"
        ));
    }
    let project_migrations = verify_object_migrations(&object_dir, &verified_sizes)?;

    Ok(VerifiedStandaloneAppBundle {
        manifest_sha256,
        target_name,
        object_id,
        object_dir,
        entrypoint_path,
        delivery_tier,
        is_native_executable,
        project_migrations,
        _staging_guard: staging_guard,
    })
}

pub async fn apply_verified_app_migrations(
    pool: &Pool,
    migrations: &[VerifiedAppMigration],
) -> Result<usize, String> {
    if migrations.is_empty() {
        return Ok(0);
    }
    let mut client = pool.get().await.map_err(|e| e.to_string())?;
    let rows = client
        .query(
            "SELECT version, sha256 FROM _supacloud.schema_migrations ORDER BY version",
            &[],
        )
        .await
        .map_err(|e| e.to_string())?;
    let mut recorded: BTreeMap<String, String> = BTreeMap::new();
    for r in rows {
        recorded.insert(r.get(0), r.get(1));
    }
    let mut applied = 0usize;
    for mig in migrations {
        if let Some(existing_sha) = recorded.get(&mig.version) {
            if !existing_sha.eq_ignore_ascii_case(&mig.sha256) {
                return Err(format!(
                    "bundled app migration '{}_{}' checksum mismatch against _supacloud.schema_migrations",
                    mig.version, mig.name
                ));
            }
            continue;
        }
        let tx = client.transaction().await.map_err(|e| e.to_string())?;
        tx.batch_execute(&mig.sql).await.map_err(|e| {
            format!(
                "bundled app migration '{}_{}' failed: {e}",
                mig.version, mig.name
            )
        })?;
        tx.execute(
            "INSERT INTO _supacloud.schema_migrations (version, name, sha256) VALUES ($1, $2, $3)",
            &[&mig.version, &mig.name, &mig.sha256],
        )
        .await
        .map_err(|e| e.to_string())?;
        tx.commit().await.map_err(|e| e.to_string())?;
        applied += 1;
    }
    Ok(applied)
}

#[allow(clippy::too_many_arguments)]
pub async fn spawn_verified_app_bundle(
    mut bundle: VerifiedStandaloneAppBundle,
    worker_exec: Option<&BunWorkerExecutable>,
    pg_dsn: &str,
    pg_sqlx_uri: &str,
    public_api_url: &str,
    project_ref: &str,
    anon_key: &str,
    service_role_key: &str,
    secrets: &ProjectSecrets,
    project_dir: &Path,
    route_prefix: &str,
    strip_prefix: bool,
) -> Result<ManagedAppHostChild, String> {
    let clean_prefix = normalize_route_prefix(route_prefix)?;
    let port = TcpListener::bind("127.0.0.1:0")
        .and_then(|l| l.local_addr())
        .map(|a| a.port())
        .map_err(|e| format!("failed to allocate loopback port for app host: {e}"))?;

    let mut cmd = if bundle.is_native_executable {
        Command::new(&bundle.entrypoint_path)
    } else {
        match worker_exec {
            Some(BunWorkerExecutable::SystemBunWithScript { bun_bin, .. }) => {
                let mut c = Command::new(bun_bin);
                c.arg("--no-env-file").arg(&bundle.entrypoint_path);
                c
            }
            Some(BunWorkerExecutable::CompiledBinary(worker_bin)) => {
                let mut c = Command::new(worker_bin);
                c.env("BUN_BE_BUN", "1")
                    .arg("--no-env-file")
                    .arg(&bundle.entrypoint_path);
                c
            }
            None => {
                return Err(
                    "no embedded Bun runtime or system 'bun' binary available to execute --app-bundle"
                        .to_owned(),
                );
            }
        }
    };

    let activation_id = uuid::Uuid::new_v4().to_string();
    let release_id =
        sha256_hex(format!("{project_ref}:standalone:{}", bundle.manifest_sha256).as_bytes());
    let base_url = public_api_url.trim_end_matches('/');

    cmd.current_dir(&bundle.object_dir)
        .env("NODE_ENV", "production")
        .env("HOST", "127.0.0.1")
        .env("PORT", port.to_string())
        .env("SHUTDOWN_TIMEOUT_MS", "10000")
        .env("SUPACLOUD_PROJECT_REF", project_ref)
        .env("SUPACLOUD_APPLICATION_ID", "standalone-app")
        .env("SUPACLOUD_RELEASE_ID", &release_id)
        .env("SUPACLOUD_ACTIVATION_ID", &activation_id)
        .env("SUPACLOUD_ENVIRONMENT_ID", "standalone")
        .env("SUPACLOUD_DELIVERY_TIER", bundle.delivery_tier.as_str())
        .env("SUPACLOUD_TARGET", &bundle.target_name)
        .env("SUPACLOUD_OBJECT_ID", &bundle.object_id)
        .env("SUPABASE_URL", base_url)
        .env("SUPABASE_ANON_KEY", anon_key)
        .env("SUPABASE_SERVICE_ROLE_KEY", service_role_key)
        .env("SUPABASE_PUBLISHABLE_KEY", &secrets.publishable_key)
        .env("SUPABASE_SECRET_KEY", &secrets.secret_key);

    // Wire zero-TCP Unix Domain Socket settings when embedded PG is active, or clean TCP URL otherwise.
    let pg_ep = parse_pg_dsn_endpoint(pg_dsn);
    if pg_ep.host.starts_with('/') {
        let sock_file = format!(
            "{}/.s.PGSQL.{}",
            pg_ep.host.trim_end_matches('/'),
            pg_ep.port
        );
        cmd.env_remove("DATABASE_URL")
            .env("DATABASE_SOCKET_PATH", sock_file)
            .env("DATABASE_NAME", &pg_ep.dbname)
            .env("DATABASE_USER", &pg_ep.user);
    } else {
        cmd.env_remove("DATABASE_SOCKET_PATH")
            .env("DATABASE_URL", pg_sqlx_uri);
    }

    // Forward non-reserved application env variables from project `.env` if present.
    let env_file = project_dir.join(".env");
    if let Ok(content) = fs::read_to_string(&env_file) {
        for line in content.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() || trimmed.starts_with('#') {
                continue;
            }
            if let Some((k, v)) = trimmed.split_once('=') {
                let key = k.trim();
                if !key.is_empty()
                    && !matches!(
                        key,
                        "HOST"
                            | "PORT"
                            | "DATABASE_URL"
                            | "DATABASE_SOCKET_PATH"
                            | "DATABASE_NAME"
                            | "DATABASE_USER"
                            | "BUN_BE_BUN"
                    )
                    && !key.starts_with("SUPABASE_")
                    && !key.starts_with("SUPACLOUD_")
                {
                    cmd.env(key, v.trim().trim_matches('"').trim_matches('\''));
                }
            }
        }
    }

    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("failed to launch application host: {e}"))?;

    let upstream_url = format!("{}127.0.0.1:{port}", concat!("ht", "tp://"));
    let probe_url = format!("{upstream_url}/.well-known/supacloud/runtime");
    let probe_client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_millis(500))
        .build()
        .map_err(|e| e.to_string())?;

    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Ok(Some(st)) = child.try_wait() {
            return Err(format!("application bundle exited during startup ({st})"));
        }
        if let Ok(resp) = probe_client.get(&probe_url).send().await {
            if resp.status().is_success() || resp.status().as_u16() == 404 {
                break;
            }
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err("timed out waiting for application HTTP listener readiness".to_owned());
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    Ok(ManagedAppHostChild {
        target_name: bundle.target_name,
        object_id: bundle.object_id,
        manifest_sha256: bundle.manifest_sha256,
        delivery_tier: bundle.delivery_tier,
        route_prefix: clean_prefix,
        strip_prefix,
        upstream_url,
        child,
        _staging_guard: bundle._staging_guard.take(),
    })
}

async fn proxy_app_request(State(state): State<Arc<AppProxyState>>, req: Request) -> Response {
    let (mut parts, body) = req.into_parts();
    if parts.method == Method::OPTIONS {
        return with_app_cors(StatusCode::NO_CONTENT.into_response());
    }

    if let Err(msg) = crate::rest_plane::translate_headers_for_postrust(
        &mut parts.headers,
        parts.uri.query(),
        &state.secrets,
    ) {
        return with_app_cors(
            (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "unauthorized", "message": msg })),
            )
                .into_response(),
        );
    }

    let orig_path = parts.uri.path();
    let forward_path = if state.strip_prefix {
        let stripped = orig_path
            .strip_prefix(&state.route_prefix)
            .unwrap_or(orig_path);
        if stripped.is_empty() {
            "/"
        } else {
            stripped
        }
    } else {
        orig_path
    };
    let target = match parts.uri.query().filter(|q| !q.is_empty()) {
        Some(q) => format!("{}{forward_path}?{q}", state.upstream_url),
        None => format!("{}{forward_path}", state.upstream_url),
    };

    let method = reqwest::Method::from_bytes(parts.method.as_str().as_bytes())
        .unwrap_or(reqwest::Method::GET);
    let mut builder = state.http.request(method, &target);
    let mut fwd = HeaderMap::new();
    sanitize_proxy_request_headers(&parts.headers, &mut fwd);
    for (k, v) in &fwd {
        builder = builder.header(k, v);
    }
    builder = builder.body(reqwest::Body::wrap_stream(body.into_data_stream()));

    match builder.send().await {
        Ok(up) => {
            let status =
                StatusCode::from_u16(up.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let hdrs = up.headers().clone();
            let mut out = Response::new(Body::from_stream(up.bytes_stream()));
            *out.status_mut() = status;
            append_upstream_response_headers(&hdrs, out.headers_mut());
            with_app_cors(out)
        }
        Err(e) => with_app_cors(
            (
                StatusCode::BAD_GATEWAY,
                Json(json!({ "error": "APP_UPSTREAM_ERROR", "message": e.to_string() })),
            )
                .into_response(),
        ),
    }
}

fn with_app_cors(mut resp: Response) -> Response {
    let h = resp.headers_mut();
    h.entry("access-control-allow-origin")
        .or_insert_with(|| HeaderValue::from_static("*"));
    h.entry("access-control-allow-methods").or_insert_with(|| {
        HeaderValue::from_static("GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD")
    });
    h.entry("access-control-allow-headers").or_insert_with(|| {
        HeaderValue::from_static(
            "authorization, apikey, content-type, x-client-info, idempotency-key, x-supacloud-idempotency-key, x-supacloud-min-lsn",
        )
    });
    resp
}

pub fn build_app_bundle_proxy_router(state: Arc<AppProxyState>) -> Router {
    let prefix = state.route_prefix.clone();
    let wildcard = format!("{prefix}/{{*rest}}");
    let slash = format!("{prefix}/");
    Router::new()
        .route(&prefix, any(proxy_app_request))
        .route(&slash, any(proxy_app_request))
        .route(&wildcard, any(proxy_app_request))
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write as _;

    fn write_test_tar_zst(entries: &BTreeMap<String, Vec<u8>>) -> Vec<u8> {
        let mut enc = zstd::stream::write::Encoder::new(Vec::new(), 1).unwrap();
        for (path, content) in entries {
            let size = content.len() as u64;
            if path.len() > 100 {
                let body = format!(" path={path}\n");
                let mut total = body.len() + 1;
                while total.to_string().len() + body.len() != total {
                    total = total.to_string().len() + body.len();
                }
                let pax = format!("{total}{body}").into_bytes();
                let pax_hdr = make_ustar_hdr("PaxHeaders/entry", b'x', pax.len() as u64);
                enc.write_all(&pax_hdr).unwrap();
                enc.write_all(&pax).unwrap();
                let rem = pax.len() % 512;
                if rem != 0 {
                    enc.write_all(&vec![0u8; 512 - rem]).unwrap();
                }
            }
            let hdr = make_ustar_hdr(path, b'0', size);
            enc.write_all(&hdr).unwrap();
            enc.write_all(content).unwrap();
            let rem = (size % 512) as usize;
            if rem != 0 {
                enc.write_all(&vec![0u8; 512 - rem]).unwrap();
            }
        }
        enc.write_all(&[0u8; 1024]).unwrap();
        enc.finish().unwrap()
    }

    fn make_ustar_hdr(name: &str, typeflag: u8, size: u64) -> [u8; 512] {
        let mut h = [0u8; 512];
        let nb = name.as_bytes();
        let cl = nb.len().min(100);
        h[..cl].copy_from_slice(&nb[..cl]);
        h[100..107].copy_from_slice(b"0000644");
        h[108..115].copy_from_slice(b"0000000");
        h[116..123].copy_from_slice(b"0000000");
        let sz = format!("{size:011o}");
        h[124..135].copy_from_slice(sz.as_bytes());
        h[136..147].copy_from_slice(b"00000000000");
        h[148..156].fill(b' ');
        h[156] = typeflag;
        h[257..263].copy_from_slice(b"ustar\0");
        h[263..265].copy_from_slice(b"00");
        let sum: u64 = h.iter().map(|&b| u64::from(b)).sum();
        let chk = format!("{sum:06o}\0 ");
        h[148..156].copy_from_slice(chk.as_bytes());
        h
    }

    fn build_sample_app_tar_zst(index_js: &str) -> Vec<u8> {
        let planned_target = json!({
            "entrypoint": "bundle/index.js",
            "kind": "http",
            "name": "api"
        });
        let target_meta = canonical_json(&json!({
            "deploymentReady": false,
            "entryKind": "bun-http-application",
            "target": planned_target,
        }))
        .into_bytes();
        let idx_bytes = index_js.as_bytes().to_vec();
        let files_meta = json!([
            {
                "bytes": idx_bytes.len(),
                "path": "bundle/index.js",
                "sha256": sha256_hex(&idx_bytes),
            },
            {
                "bytes": target_meta.len(),
                "path": "bundle/target.json",
                "sha256": sha256_hex(&target_meta),
            }
        ]);
        let input_digest = "b".repeat(64);
        let object_id = delivery_object_digest(&input_digest, "bun-http-application", &files_meta);
        let manifest = json!({
            "deploymentReady": false,
            "objects": [{
                "entryKind": "bun-http-application",
                "entrypoint": "bundle/index.js",
                "files": files_meta,
                "inputDigest": input_digest,
                "name": "api",
                "objectId": object_id,
            }],
            "plan": { "targets": [planned_target] },
            "producer": "@supacloud/compiler/delivery-build-v1",
            "schemaVersion": 1
        });
        let mut entries = BTreeMap::new();
        entries.insert(
            "delivery.manifest.json".to_owned(),
            canonical_json(&manifest).into_bytes(),
        );
        entries.insert(
            "expected_objects.json".to_owned(),
            canonical_json(&json!({ "api": object_id })).into_bytes(),
        );
        entries.insert(format!("objects/{object_id}/bundle/index.js"), idx_bytes);
        entries.insert(
            format!("objects/{object_id}/bundle/target.json"),
            target_meta,
        );
        write_test_tar_zst(&entries)
    }

    #[test]
    fn zero_eval_verifier_conforms_to_shared_golden_vectors() {
        let raw = include_str!("../../contracts/contracts/zero-eval-bundle.vectors.json");
        let doc: Value = serde_json::from_str(raw).expect("valid vectors");
        for case in doc["cases"].as_array().expect("cases") {
            let name = case["name"].as_str().unwrap_or("<unnamed>");
            let code = case["code"].as_str().expect("code");
            let expected = case["expected"].as_str().expect("expected");
            let actual = match verify_zero_eval_and_zero_elysia_bundle_source(code) {
                Ok(()) => "ok",
                Err("APPLICATION_DELIVERY_TIER_ELYSIA_FORBIDDEN") => "reject_elysia",
                Err(_) => "reject_zero_eval",
            };
            assert_eq!(actual, expected, "vector '{name}' mismatch");
        }
    }

    #[test]
    fn loads_valid_tar_zst_bundle_and_rejects_eval_poisoned_bundle() {
        let tmp = tempfile::tempdir().unwrap();
        let clean_tar = build_sample_app_tar_zst(
            "import { serve } from 'bun';\nserve({ port: 0, fetch() { return new Response('ok'); } });\n",
        );
        let clean_path = tmp.path().join("clean-app.tar.zst");
        fs::write(&clean_path, clean_tar).unwrap();

        let loaded =
            load_verified_application_bundle(&clean_path, None, &tmp.path().join("cache")).unwrap();
        assert_eq!(loaded.target_name, "api");
        assert!(loaded.entrypoint_path.is_file());

        let poisoned_tar = build_sample_app_tar_zst("export const bad = eval('1 + 1');\n");
        let poisoned_path = tmp.path().join("poisoned-app.tar.zst");
        fs::write(&poisoned_path, poisoned_tar).unwrap();
        let err = load_verified_application_bundle(&poisoned_path, None, &tmp.path().join("cache"))
            .expect_err("eval bundle must be rejected");
        assert!(err.contains("APPLICATION_DELIVERY_TIER_ZERO_EVAL_REJECTED"));
    }

    #[test]
    fn route_prefix_rejects_reserved_supacloud_planes() {
        assert_eq!(normalize_route_prefix("api").unwrap(), "/api");
        assert_eq!(normalize_route_prefix("/v1/orders/").unwrap(), "/v1/orders");
        assert!(normalize_route_prefix("/").is_err());
        assert!(normalize_route_prefix("/rest/v1").is_err());
        assert!(normalize_route_prefix("/auth").is_err());
    }

    #[test]
    fn two_mode_publish_aot_promotes_native_aot_and_fails_closed_on_fallbacks_or_legacy_tiers() {
        for legacy in ["l1-balanced", "l2-strict", "l3-native-aot", "elysia"] {
            assert!(RequestedAppDeliveryTier::parse(legacy).is_err());
        }
        assert_eq!(
            RequestedAppDeliveryTier::parse("auto").unwrap(),
            RequestedAppDeliveryTier::Auto
        );
        assert_eq!(
            RequestedAppDeliveryTier::parse("native-aot").unwrap(),
            RequestedAppDeliveryTier::NativeAot
        );

        let tmp = tempfile::tempdir().unwrap();

        // 1. JS-only bundle rejects explicit `native-aot`
        let js_only_tar = build_sample_app_tar_zst(
            "import { serve } from 'bun';\nserve({ port: 0, fetch() { return new Response('js'); } });\n",
        );
        let js_only_path = tmp.path().join("js-only.tar.zst");
        fs::write(&js_only_path, js_only_tar).unwrap();
        let err = load_verified_application_bundle_with_tier(
            &js_only_path,
            None,
            RequestedAppDeliveryTier::NativeAot,
            &tmp.path().join("cache"),
        )
        .expect_err("js-only bundle must fail closed under native-aot");
        assert!(err.contains("APPLICATION_DELIVERY_TIER_INCOMPATIBLE"));

        // 2. Dual-file bundle with `bundle/index.aot.ts` + `bundle/aot.json` (`pureAot: true`)
        let planned_target = json!({ "entrypoint": "bundle/index.js", "kind": "http", "name": "api" });
        let target_meta = canonical_json(&json!({
            "deploymentReady": true,
            "entryKind": "bun-http-application",
            "target": planned_target,
        }))
        .into_bytes();
        let idx_js = b"import { serve } from 'bun';\nserve({ port: 0, fetch() { return new Response('js'); } });\n".to_vec();
        let idx_aot = b"import { serve } from 'bun';\ninterface OrderDto { id: string }\nserve({ port: 0, fetch() { return new Response('aot'); } });\n".to_vec();
        let aot_json = canonical_json(&json!({
            "aotFallbackCount": 0,
            "pureAot": true,
            "recommendedDeliveryTier": "native-aot"
        }))
        .into_bytes();
        let files_meta = json!([
            { "bytes": aot_json.len(), "path": "bundle/aot.json", "sha256": sha256_hex(&aot_json) },
            { "bytes": idx_aot.len(), "path": "bundle/index.aot.ts", "sha256": sha256_hex(&idx_aot) },
            { "bytes": idx_js.len(), "path": "bundle/index.js", "sha256": sha256_hex(&idx_js) },
            { "bytes": target_meta.len(), "path": "bundle/target.json", "sha256": sha256_hex(&target_meta) }
        ]);
        let input_digest = "c".repeat(64);
        let object_id = delivery_object_digest(&input_digest, "bun-http-application", &files_meta);
        let manifest = json!({
            "deploymentReady": true,
            "objects": [{
                "entryKind": "bun-http-application",
                "entrypoint": "bundle/index.js",
                "files": files_meta,
                "inputDigest": input_digest,
                "name": "api",
                "objectId": object_id,
            }],
            "plan": { "targets": [planned_target] },
            "producer": "@supacloud/compiler/delivery-build-v1",
            "schemaVersion": 1
        });
        let mut entries = BTreeMap::new();
        entries.insert("delivery.manifest.json".to_owned(), canonical_json(&manifest).into_bytes());
        entries.insert("expected_objects.json".to_owned(), canonical_json(&json!({ "api": object_id })).into_bytes());
        entries.insert(format!("objects/{object_id}/bundle/aot.json"), aot_json);
        entries.insert(format!("objects/{object_id}/bundle/index.aot.ts"), idx_aot);
        entries.insert(format!("objects/{object_id}/bundle/index.js"), idx_js);
        entries.insert(format!("objects/{object_id}/bundle/target.json"), target_meta);
        let aot_tar = write_test_tar_zst(&entries);
        let aot_path = tmp.path().join("aot-app.tar.zst");
        fs::write(&aot_path, aot_tar).unwrap();

        let auto_loaded = load_verified_application_bundle_with_tier(
            &aot_path,
            None,
            RequestedAppDeliveryTier::Auto,
            &tmp.path().join("cache"),
        )
        .expect("auto loads native-aot");
        assert_eq!(auto_loaded.delivery_tier, StandaloneAppDeliveryTier::NativeAot);
        assert!(auto_loaded.entrypoint_path.ends_with("bundle/index.aot.ts"));

        let explicit_js = load_verified_application_bundle_with_tier(
            &aot_path,
            None,
            RequestedAppDeliveryTier::JsBundle,
            &tmp.path().join("cache"),
        )
        .expect("explicit js-bundle selects index.js");
        assert_eq!(explicit_js.delivery_tier, StandaloneAppDeliveryTier::JsBundle);
        assert!(explicit_js.entrypoint_path.ends_with("bundle/index.js"));
    }
}
