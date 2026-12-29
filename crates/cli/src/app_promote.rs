//! Deterministic `.tar.zst` application release bundler, cryptographic bundle verifier,
//! `supacloud app pack` / `upload` / `export-bundle`, and same-host + cross-host `app promote`.

use crate::control_plane::{outcome_to_result, ControlPlaneHttp};
use crate::jsonc_context::{
    encode_path_segment, enforce_project_write_policy, find_flag_value, has_flag,
    parse_json_payload_arg, GlobalCliFlags, LinkedProjectContext,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use uuid::Uuid;

pub const APPLICATION_TAR_ZST_CONTENT_TYPE: &str =
    "application/vnd.supacloud.application-release.tar+zstd";
const MAX_COMPRESSED_BYTES: u64 = 500 * 1024 * 1024;
const MAX_UNCOMPRESSED_BYTES: u64 = 520 * 1024 * 1024;
const MAX_ARCHIVE_FILES: usize = 32 * 1024 + 4;
const MAX_MANIFEST_BYTES: u64 = 1024 * 1024;
const MAX_FILE_BYTES: u64 = 500 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct PackedApplicationBundle {
    pub tar_zst_bytes: Vec<u8>,
    pub manifest_sha256: String,
    pub archive_sha256: String,
    pub expected_objects: BTreeMap<String, String>,
}

#[derive(Debug, Clone)]
pub struct VerifiedApplicationBundle {
    pub manifest: Value,
    pub manifest_sha256: String,
    pub archive_sha256: String,
    pub expected_objects: BTreeMap<String, String>,
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

pub fn canonical_json(value: &Value) -> String {
    match value {
        Value::Null => "null".to_owned(),
        Value::Bool(b) => if *b { "true" } else { "false" }.to_owned(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => serde_json::to_string(s).unwrap_or_else(|_| "\"\"".to_owned()),
        Value::Array(items) => {
            let parts: Vec<String> = items.iter().map(canonical_json).collect();
            format!("[{}]", parts.join(","))
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let parts: Vec<String> = keys
                .into_iter()
                .map(|key| {
                    let encoded = serde_json::to_string(key).unwrap_or_else(|_| "\"\"".to_owned());
                    format!("{encoded}:{}", canonical_json(&map[key]))
                })
                .collect();
            format!("{{{}}}", parts.join(","))
        }
    }
}

pub fn compute_application_release_id(
    project_ref: &str,
    application_id: &str,
    manifest_sha256: &str,
) -> String {
    let payload = json!({
        "application_id": application_id,
        "manifest_sha256": manifest_sha256,
        "project_ref": project_ref,
        "schema": "supacloud.application-release.v1",
    });
    sha256_hex(canonical_json(&payload).as_bytes())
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

fn is_valid_rel_path(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= 512
        && !path.starts_with('/')
        && !path.contains('\\')
        && !path.bytes().any(|b| b <= 0x1f || b == 0x7f)
        && path
            .split('/')
            .all(|seg| !seg.is_empty() && seg != "." && seg != "..")
}

fn ensure_no_symlinks_between(anchor: &Path, target: &Path) -> Result<(), String> {
    let rel = target
        .strip_prefix(anchor)
        .map_err(|_| "Delivery artifact path escapes manifest directory".to_owned())?;
    let mut cur = anchor.to_path_buf();
    for comp in rel.components() {
        cur.push(comp);
        let meta = fs::symlink_metadata(&cur)
            .map_err(|e| format!("failed to stat '{}': {e}", cur.display()))?;
        if meta.file_type().is_symlink() {
            return Err(format!(
                "Delivery artifact path '{}' cannot contain symbolic links",
                cur.display()
            ));
        }
    }
    Ok(())
}

fn write_octal(field: &mut [u8], value: u64) {
    let width = field.len() - 1;
    let formatted = format!("{value:0width$o}");
    let bytes = formatted.as_bytes();
    let copy_len = bytes.len().min(width);
    field[..copy_len].copy_from_slice(&bytes[bytes.len() - copy_len..]);
    field[copy_len] = 0;
}

fn build_ustar_header(name: &str, typeflag: u8, size: u64, mode: u64) -> [u8; 512] {
    let mut header = [0u8; 512];
    let name_bytes = name.as_bytes();
    let copy_name = name_bytes.len().min(100);
    header[..copy_name].copy_from_slice(&name_bytes[..copy_name]);
    write_octal(&mut header[100..108], mode);
    write_octal(&mut header[108..116], 0);
    write_octal(&mut header[116..124], 0);
    write_octal(&mut header[124..136], size);
    write_octal(&mut header[136..148], 0);
    header[148..156].fill(b' ');
    header[156] = typeflag;
    header[257..263].copy_from_slice(b"ustar\0");
    header[263..265].copy_from_slice(b"00");
    let checksum: u64 = header.iter().map(|&b| u64::from(b)).sum();
    let chk_str = format!("{checksum:06o}\0 ");
    header[148..156].copy_from_slice(chk_str.as_bytes());
    header
}

fn format_pax_record(key: &str, value: &str) -> Vec<u8> {
    let body = format!(" {key}={value}\n");
    let mut total_len = body.len() + 1;
    loop {
        let digits = total_len.to_string().len();
        let candidate = digits + body.len();
        if candidate == total_len {
            break;
        }
        total_len = candidate;
    }
    format!("{total_len}{body}").into_bytes()
}

fn encode_tar_zst(entries: &BTreeMap<String, Vec<u8>>) -> Result<Vec<u8>, String> {
    let mut encoder = zstd::stream::write::Encoder::new(Vec::new(), 3)
        .map_err(|e| format!("zstd encoder init failed: {e}"))?;
    for (path, content) in entries {
        let size = content.len() as u64;
        if path.len() > 100 || size > 0o77_777_777_777 {
            let mut pax_payload = format_pax_record("path", path);
            if size > 0o77_777_777_777 {
                pax_payload.extend_from_slice(&format_pax_record("size", &size.to_string()));
            }
            let pax_hdr =
                build_ustar_header("PaxHeaders/entry", b'x', pax_payload.len() as u64, 0o644);
            encoder
                .write_all(&pax_hdr)
                .map_err(|e| format!("tar write failed: {e}"))?;
            encoder
                .write_all(&pax_payload)
                .map_err(|e| format!("tar write failed: {e}"))?;
            let rem = pax_payload.len() % 512;
            if rem != 0 {
                let pad = [0u8; 512];
                encoder
                    .write_all(&pad[..512 - rem])
                    .map_err(|e| format!("tar pad failed: {e}"))?;
            }
        }
        let hdr = build_ustar_header(path, b'0', size.min(0o77_777_777_777), 0o644);
        encoder
            .write_all(&hdr)
            .map_err(|e| format!("tar write failed: {e}"))?;
        encoder
            .write_all(content)
            .map_err(|e| format!("tar write failed: {e}"))?;
        let rem = (size % 512) as usize;
        if rem != 0 {
            let pad = [0u8; 512];
            encoder
                .write_all(&pad[..512 - rem])
                .map_err(|e| format!("tar pad failed: {e}"))?;
        }
    }
    let eof = [0u8; 1024];
    encoder
        .write_all(&eof)
        .map_err(|e| format!("tar eof failed: {e}"))?;
    encoder
        .finish()
        .map_err(|e| format!("zstd finish failed: {e}"))
}

struct BoundedReader<R> {
    inner: R,
    remaining: u64,
}

impl<R: Read> Read for BoundedReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.remaining == 0 {
            let mut probe = [0u8; 1];
            if self.inner.read(&mut probe)? > 0 {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "bundle exceeds size limit",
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
    let trimmed: Vec<u8> = field.iter().copied().take_while(|&b| b != 0).collect();
    let s = std::str::from_utf8(&trimmed)
        .map_err(|_| "invalid tar octal UTF-8".to_owned())?
        .trim();
    if s.is_empty() {
        return Ok(0);
    }
    u64::from_str_radix(s, 8).map_err(|_| format!("invalid tar octal '{s}'"))
}

fn verify_tar_checksum(block: &[u8; 512]) -> Result<(), String> {
    let expected = parse_octal(&block[148..156])?;
    let sum: u64 = block
        .iter()
        .enumerate()
        .map(|(idx, &b)| u64::from(if (148..156).contains(&idx) { b' ' } else { b }))
        .sum();
    if sum == expected {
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

fn read_exact_or_eof<R: Read>(reader: &mut R, buf: &mut [u8]) -> Result<bool, String> {
    let mut off = 0;
    while off < buf.len() {
        match reader.read(&mut buf[off..]) {
            Ok(0) if off == 0 => return Ok(false),
            Ok(0) => return Err("truncated tar.zst stream".to_owned()),
            Ok(n) => off += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(format!("tar.zst read failed: {e}")),
        }
    }
    Ok(true)
}

type PaxRecordHeaders = (Option<String>, Option<u64>, Option<String>);

fn parse_pax_path_and_size(data: &[u8]) -> Result<PaxRecordHeaders, String> {
    let mut pos = 0;
    let mut path = None;
    let mut size = None;
    let mut link = None;
    while pos < data.len() {
        let rest = &data[pos..];
        let sp = rest
            .iter()
            .position(|&b| b == b' ')
            .ok_or_else(|| "malformed PAX record".to_owned())?;
        let len: usize = std::str::from_utf8(&rest[..sp])
            .map_err(|_| "invalid PAX length".to_owned())?
            .parse()
            .map_err(|_| "invalid PAX length".to_owned())?;
        if len <= sp + 1 || pos + len > data.len() {
            return Err("PAX record out of bounds".to_owned());
        }
        let rec = rest[sp + 1..len]
            .strip_suffix(b"\n")
            .unwrap_or(&rest[sp + 1..len]);
        let eq = rec
            .iter()
            .position(|&b| b == b'=')
            .ok_or_else(|| "malformed PAX key=value".to_owned())?;
        let k = std::str::from_utf8(&rec[..eq]).map_err(|_| "invalid PAX key".to_owned())?;
        let v = std::str::from_utf8(&rec[eq + 1..]).map_err(|_| "invalid PAX val".to_owned())?;
        match k {
            "path" => path = Some(v.to_owned()),
            "linkpath" => link = Some(v.to_owned()),
            "size" => {
                size = Some(
                    v.parse::<u64>()
                        .map_err(|_| "invalid PAX size".to_owned())?,
                )
            }
            _ => {}
        }
        pos += len;
    }
    Ok((path, size, link))
}

type ValidatedBundleEntries = (BTreeMap<String, String>, BTreeMap<String, Vec<u8>>);

fn validate_manifest_and_files(
    manifest: &Value,
    lookup_file: impl Fn(&str, &str) -> Result<Vec<u8>, String>,
) -> Result<ValidatedBundleEntries, String> {
    if manifest.get("schemaVersion").and_then(Value::as_i64) != Some(1)
        || manifest.get("producer").and_then(Value::as_str)
            != Some("@supacloud/compiler/delivery-build-v1")
        || manifest.get("deploymentReady").and_then(Value::as_bool) != Some(false)
    {
        return Err("invalid delivery.manifest.json schema header".to_owned());
    }
    let plan_targets = manifest
        .pointer("/plan/targets")
        .and_then(Value::as_array)
        .ok_or_else(|| "delivery.manifest.json missing plan.targets".to_owned())?;
    let objects = manifest
        .get("objects")
        .and_then(Value::as_array)
        .ok_or_else(|| "delivery.manifest.json missing objects".to_owned())?;
    if plan_targets.is_empty() || plan_targets.len() != objects.len() || objects.len() > 32 {
        return Err("delivery.manifest.json target/object count invalid".to_owned());
    }
    let mut planned_by_name = BTreeMap::new();
    for t in plan_targets {
        let name = t
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(|| "target missing name".to_owned())?;
        if t.get("kind").and_then(Value::as_str) == Some("function") {
            return Err("function targets are not supported in application releases".to_owned());
        }
        if !is_valid_target_name(name) || planned_by_name.insert(name.to_owned(), t).is_some() {
            return Err(format!("invalid or duplicate target '{name}'"));
        }
    }

    let mut expected_objects = BTreeMap::new();
    let mut all_entries = BTreeMap::new();
    let mut total_bytes = 0u64;

    for obj in objects {
        let name = obj
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(|| "object missing name".to_owned())?;
        let object_id = obj
            .get("objectId")
            .and_then(Value::as_str)
            .ok_or_else(|| "object missing objectId".to_owned())?;
        let input_digest = obj
            .get("inputDigest")
            .and_then(Value::as_str)
            .ok_or_else(|| "object missing inputDigest".to_owned())?;
        let entry_kind = obj
            .get("entryKind")
            .and_then(Value::as_str)
            .ok_or_else(|| "object missing entryKind".to_owned())?;
        let entrypoint = obj
            .get("entrypoint")
            .and_then(Value::as_str)
            .ok_or_else(|| "object missing entrypoint".to_owned())?;
        let files_val = obj
            .get("files")
            .ok_or_else(|| "object missing files".to_owned())?;
        let files_arr = files_val
            .as_array()
            .ok_or_else(|| "object files must be array".to_owned())?;

        if entry_kind == "compiled-module-factory"
            || entrypoint != "bundle/index.js"
            || !is_lower_hex_sha256(object_id)
            || !is_lower_hex_sha256(input_digest)
            || files_arr.is_empty()
            || files_arr.len() > 1024
        {
            return Err(format!("invalid delivery object '{name}'"));
        }
        let Some(&planned_target) = planned_by_name.get(name) else {
            return Err(format!("undeclared object target '{name}'"));
        };
        if delivery_object_digest(input_digest, entry_kind, files_val) != object_id {
            return Err(format!("objectId digest mismatch for target '{name}'"));
        }
        if expected_objects
            .insert(name.to_owned(), object_id.to_owned())
            .is_some()
        {
            return Err(format!("duplicate object target '{name}'"));
        }

        let mut seen_paths = BTreeSet::new();
        let mut target_meta: Option<Value> = None;
        for f in files_arr {
            let rel_path = f
                .get("path")
                .and_then(Value::as_str)
                .ok_or_else(|| "file entry missing path".to_owned())?;
            let f_sha = f
                .get("sha256")
                .and_then(Value::as_str)
                .ok_or_else(|| "file entry missing sha256".to_owned())?;
            let f_bytes = f
                .get("bytes")
                .and_then(Value::as_u64)
                .ok_or_else(|| "file entry missing bytes".to_owned())?;
            if !is_valid_rel_path(rel_path)
                || !is_lower_hex_sha256(f_sha)
                || f_bytes > MAX_FILE_BYTES
                || !seen_paths.insert(rel_path.to_owned())
            {
                return Err(format!("invalid file entry '{rel_path}'"));
            }
            total_bytes = total_bytes.saturating_add(f_bytes);
            if total_bytes > MAX_FILE_BYTES {
                return Err("application bundle exceeds 500 MiB payload limit".to_owned());
            }
            let content = lookup_file(object_id, rel_path)?;
            if content.len() as u64 != f_bytes || sha256_hex(&content) != f_sha {
                return Err(format!(
                    "artifact file hash/size mismatch for 'objects/{object_id}/{rel_path}'"
                ));
            }
            if rel_path == "bundle/target.json" {
                target_meta = Some(
                    serde_json::from_slice(&content)
                        .map_err(|e| format!("invalid bundle/target.json: {e}"))?,
                );
            }
            all_entries.insert(format!("objects/{object_id}/{rel_path}"), content);
        }
        if !seen_paths.contains(entrypoint) {
            return Err(format!("object '{name}' missing entrypoint '{entrypoint}'"));
        }
        let expected_meta = json!({
            "deploymentReady": false,
            "entryKind": entry_kind,
            "target": planned_target,
        });
        let Some(actual_meta) = target_meta else {
            return Err(format!("object '{name}' missing bundle/target.json"));
        };
        if canonical_json(&actual_meta) != canonical_json(&expected_meta) {
            return Err(format!("bundle/target.json mismatch for object '{name}'"));
        }
    }

    let manifest_canon = canonical_json(manifest);
    all_entries.insert(
        "delivery.manifest.json".to_owned(),
        manifest_canon.into_bytes(),
    );
    let exp_val =
        serde_json::to_value(&expected_objects).map_err(|e| format!("serialize error: {e}"))?;
    all_entries.insert(
        "expected_objects.json".to_owned(),
        canonical_json(&exp_val).into_bytes(),
    );
    Ok((expected_objects, all_entries))
}

/// Packs a local `delivery.manifest.json` and its `objects/` directory into a deterministic `.tar.zst`.
pub fn pack_delivery_manifest_to_tar_zst(
    manifest_path: &Path,
) -> Result<PackedApplicationBundle, String> {
    let parent = manifest_path
        .parent()
        .ok_or_else(|| "invalid manifest path".to_owned())?;
    let root = fs::canonicalize(parent)
        .map_err(|e| format!("failed to canonicalize '{}': {e}", parent.display()))?;
    let file_name = manifest_path
        .file_name()
        .ok_or_else(|| "invalid manifest file name".to_owned())?;
    let canon_manifest_path = root.join(file_name);
    ensure_no_symlinks_between(&root, &canon_manifest_path)?;
    let raw = fs::read(&canon_manifest_path)
        .map_err(|e| format!("failed to read '{}': {e}", manifest_path.display()))?;
    if raw.len() as u64 > MAX_MANIFEST_BYTES {
        return Err("delivery.manifest.json exceeds 1 MiB limit".to_owned());
    }
    let manifest: Value =
        serde_json::from_slice(&raw).map_err(|e| format!("invalid manifest JSON: {e}"))?;

    let (expected_objects, entries) = validate_manifest_and_files(&manifest, |object_id, rel| {
        let target = root.join("objects").join(object_id).join(rel);
        ensure_no_symlinks_between(&root, &target)?;
        fs::read(&target).map_err(|e| format!("failed to read '{}': {e}", target.display()))
    })?;

    let manifest_sha256 = sha256_hex(canonical_json(&manifest).as_bytes());
    let tar_zst_bytes = encode_tar_zst(&entries)?;
    let archive_sha256 = sha256_hex(&tar_zst_bytes);
    Ok(PackedApplicationBundle {
        tar_zst_bytes,
        manifest_sha256,
        archive_sha256,
        expected_objects,
    })
}

/// Cryptographically verifies an in-memory `.tar.zst` application release bundle.
pub fn verify_application_tar_zst_bytes(
    bundle_bytes: &[u8],
) -> Result<VerifiedApplicationBundle, String> {
    if bundle_bytes.is_empty() || bundle_bytes.len() as u64 > MAX_COMPRESSED_BYTES {
        return Err("application tar.zst size is out of bounds".to_owned());
    }
    let archive_sha256 = sha256_hex(bundle_bytes);
    let bounded = BoundedReader {
        inner: bundle_bytes,
        remaining: MAX_COMPRESSED_BYTES,
    };
    let mut decoder =
        zstd::stream::read::Decoder::new(bounded).map_err(|e| format!("invalid zstd: {e}"))?;
    let _ = decoder.window_log_max(27);
    let mut tar_reader = BoundedReader {
        inner: decoder,
        remaining: MAX_UNCOMPRESSED_BYTES,
    };

    let mut extracted: BTreeMap<String, Vec<u8>> = BTreeMap::new();
    let mut pending_pax: Option<(Option<String>, Option<u64>, Option<String>)> = None;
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
                return Err("PAX header exceeds 64 KiB".to_owned());
            }
            let mut pax_buf = vec![0u8; raw_size as usize];
            if !read_exact_or_eof(&mut tar_reader, &mut pax_buf)? {
                return Err("truncated PAX header".to_owned());
            }
            let rem = (raw_size % 512) as usize;
            if rem != 0 {
                let mut pad = [0u8; 512];
                let _ = read_exact_or_eof(&mut tar_reader, &mut pad[..512 - rem])?;
            }
            pending_pax = Some(parse_pax_path_and_size(&pax_buf)?);
            continue;
        }
        let (pax_path, pax_size, pax_link) = pending_pax.take().unwrap_or((None, None, None));
        let name = if let Some(p) = pax_path {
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
        let size = pax_size.unwrap_or(raw_size);
        let link = pax_link.unwrap_or_else(|| cstr_field(&header[157..257]).unwrap_or_default());
        if !(typeflag == 0 || typeflag == b'0') || !link.is_empty() {
            return Err(format!("non-regular tar entry '{name}'"));
        }
        if extracted.len() >= MAX_ARCHIVE_FILES || size > MAX_FILE_BYTES {
            return Err("bundle entry exceeds limits".to_owned());
        }
        let mut content = vec![0u8; size as usize];
        if !read_exact_or_eof(&mut tar_reader, &mut content)? {
            return Err(format!("truncated tar entry '{name}'"));
        }
        let rem = (size % 512) as usize;
        if rem != 0 {
            let mut pad = [0u8; 512];
            if !read_exact_or_eof(&mut tar_reader, &mut pad[..512 - rem])? {
                return Err("truncated tar padding".to_owned());
            }
        }
        if extracted.insert(name.clone(), content).is_some() {
            return Err(format!("duplicate tar entry '{name}'"));
        }
    }

    let manifest_raw = extracted
        .get("delivery.manifest.json")
        .ok_or_else(|| "bundle missing delivery.manifest.json".to_owned())?;
    let manifest: Value = serde_json::from_slice(manifest_raw)
        .map_err(|e| format!("invalid bundled manifest JSON: {e}"))?;
    let (expected_objects, canonical_entries) =
        validate_manifest_and_files(&manifest, |object_id, rel| {
            let key = format!("objects/{object_id}/{rel}");
            extracted
                .get(&key)
                .cloned()
                .ok_or_else(|| format!("bundle missing required file '{key}'"))
        })?;

    if let Some(raw_exp) = extracted.get("expected_objects.json") {
        let archived_exp: BTreeMap<String, String> = serde_json::from_slice(raw_exp)
            .map_err(|e| format!("invalid expected_objects.json: {e}"))?;
        if archived_exp != expected_objects {
            return Err("bundled expected_objects.json does not match manifest objects".to_owned());
        }
    }
    for key in extracted.keys() {
        if key != "delivery.manifest.json"
            && key != "expected_objects.json"
            && !canonical_entries.contains_key(key)
        {
            return Err(format!("bundle contains unexpected file '{key}'"));
        }
    }

    let manifest_sha256 = sha256_hex(canonical_json(&manifest).as_bytes());
    Ok(VerifiedApplicationBundle {
        manifest,
        manifest_sha256,
        archive_sha256,
        expected_objects,
    })
}

fn write_private_file(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("failed to create '{}': {e}", parent.display()))?;
        }
    }
    let mut opts = OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        opts.mode(0o600);
    }
    let mut f = opts
        .open(path)
        .map_err(|e| format!("failed to open '{}': {e}", path.display()))?;
    f.write_all(bytes)
        .map_err(|e| format!("failed to write '{}': {e}", path.display()))
}

pub fn run_app_pack_local(sub_args: &[String], cwd: &Path) -> Result<Value, (i32, String)> {
    let manifest_arg = find_flag_value(
        sub_args,
        &["--manifest_path", "--manifest-path", "--manifest"],
    )
    .unwrap_or_else(|| "delivery/delivery.manifest.json".to_owned());
    let out_arg = find_flag_value(sub_args, &["--out", "--output", "-o"])
        .ok_or_else(|| (2, "missing --out <release.tar.zst>".to_owned()))?;
    let manifest_path = if Path::new(&manifest_arg).is_absolute() {
        PathBuf::from(&manifest_arg)
    } else {
        cwd.join(&manifest_arg)
    };
    let out_path = if Path::new(&out_arg).is_absolute() {
        PathBuf::from(&out_arg)
    } else {
        cwd.join(&out_arg)
    };
    let packed = pack_delivery_manifest_to_tar_zst(&manifest_path).map_err(|e| (1, e))?;
    write_private_file(&out_path, &packed.tar_zst_bytes).map_err(|e| (1, e))?;
    Ok(json!({
        "schema": "supacloud.application-bundle-pack.v1",
        "ok": true,
        "bundle_path": out_path.to_string_lossy(),
        "bundle_bytes": packed.tar_zst_bytes.len(),
        "bundle_sha256": packed.archive_sha256,
        "manifest_sha256": packed.manifest_sha256,
        "expected_objects": packed.expected_objects,
    }))
}

pub async fn run_app_upload(
    sub_args: &[String],
    ctx: &LinkedProjectContext,
    flags: &GlobalCliFlags,
    http: &ControlPlaneHttp,
    project_ref: &str,
    app_id: &str,
) -> Result<Value, (i32, String)> {
    enforce_project_write_policy(ctx, true, false, Some(project_ref), flags).map_err(|e| (1, e))?;
    let (bytes, manifest_sha256) = if let Some(bundle_path) =
        find_flag_value(sub_args, &["--bundle_path", "--bundle-path", "--bundle"])
    {
        let raw = fs::read(&bundle_path)
            .map_err(|e| (1, format!("failed to read bundle '{bundle_path}': {e}")))?;
        let verified = verify_application_tar_zst_bytes(&raw).map_err(|e| (2, e))?;
        (raw, verified.manifest_sha256)
    } else {
        let manifest_path = find_flag_value(sub_args, &["--manifest_path", "--manifest-path"])
            .ok_or_else(|| {
                (
                    2,
                    "missing --manifest_path <delivery.manifest.json> or --bundle_path <release.tar.zst>"
                        .to_owned(),
                )
            })?;
        let packed =
            pack_delivery_manifest_to_tar_zst(Path::new(&manifest_path)).map_err(|e| (2, e))?;
        if let Some(save_to) = find_flag_value(sub_args, &["--save_bundle", "--save-bundle"]) {
            write_private_file(Path::new(&save_to), &packed.tar_zst_bytes).map_err(|e| (1, e))?;
        }
        (packed.tar_zst_bytes, packed.manifest_sha256)
    };

    let enc_r = encode_path_segment(project_ref);
    let enc_app = encode_path_segment(app_id);
    outcome_to_result(
        http.post_bytes(
            &format!("/v1/projects/{enc_r}/applications/{enc_app}/releases"),
            bytes,
            APPLICATION_TAR_ZST_CONTENT_TYPE,
            &[("x-supacloud-expected-manifest-sha256", &manifest_sha256)],
            ControlPlaneHttp::deploy_timeout(),
        )
        .await,
    )
}

pub async fn run_app_export_bundle(
    sub_args: &[String],
    http: &ControlPlaneHttp,
    project_ref: &str,
    app_id: &str,
) -> Result<Value, (i32, String)> {
    let release_id = find_flag_value(sub_args, &["--release_id", "--release-id"])
        .ok_or_else(|| (2, "missing --release_id <sha256>".to_owned()))?;
    let out_path = find_flag_value(sub_args, &["--out", "--output", "-o"])
        .ok_or_else(|| (2, "missing --out <release.tar.zst>".to_owned()))?;
    let enc_r = encode_path_segment(project_ref);
    let enc_app = encode_path_segment(app_id);
    let enc_rel = encode_path_segment(&release_id);
    let path =
        format!("/v1/projects/{enc_r}/applications/{enc_app}/releases/{enc_rel}/bundle.tar.zst");
    let (status, _, bytes) = http
        .get_bytes(&path, ControlPlaneHttp::deploy_timeout())
        .await?;
    if !(200..300).contains(&status) {
        let msg = String::from_utf8_lossy(&bytes);
        return Err((1, format!("HTTP {status}: {msg}")));
    }
    let verified = verify_application_tar_zst_bytes(&bytes).map_err(|e| (1, e))?;
    let expected_rel =
        compute_application_release_id(project_ref, app_id, &verified.manifest_sha256);
    if expected_rel != release_id {
        return Err((
            1,
            "exported bundle manifest_sha256 does not match requested release_id".to_owned(),
        ));
    }
    write_private_file(Path::new(&out_path), &bytes).map_err(|e| (1, e))?;
    Ok(json!({
        "schema": "supacloud.application-bundle-export.v1",
        "ok": true,
        "project_ref": project_ref,
        "application_id": app_id,
        "release_id": release_id,
        "manifest_sha256": verified.manifest_sha256,
        "bundle_sha256": verified.archive_sha256,
        "bundle_bytes": bytes.len(),
        "bundle_path": out_path,
    }))
}

fn resolve_source_http(
    sub_args: &[String],
    ctx: &LinkedProjectContext,
    target_http: &ControlPlaneHttp,
) -> Result<(ControlPlaneHttp, bool), (i32, String)> {
    let from_url = find_flag_value(
        sub_args,
        &["--from_url", "--from-url", "--source_url", "--source-url"],
    )
    .or_else(|| std::env::var("SUPACLOUD_SOURCE_API_URL").ok())
    .map(|u| u.trim().trim_end_matches('/').to_owned())
    .filter(|u| !u.is_empty());

    let from_token = find_flag_value(
        sub_args,
        &[
            "--from_token",
            "--from-token",
            "--source_token",
            "--source-token",
        ],
    )
    .or_else(|| std::env::var("SUPACLOUD_SOURCE_API_TOKEN").ok())
    .filter(|t| !t.trim().is_empty())
    .or_else(|| ctx.api_token.clone());

    let is_cross_host = has_flag(sub_args, &["--cross-host", "--cross_host"])
        || from_url
            .as_deref()
            .is_some_and(|u| u != target_http.base_url);

    let url = from_url.unwrap_or_else(|| target_http.base_url.clone());
    let token = from_token.unwrap_or_default();
    let tls_verify_raw = std::env::var("SUPACLOUD_TLS_VERIFY")
        .ok()
        .or_else(|| ctx.resolved_env_vars.get("SUPACLOUD_TLS_VERIFY").cloned());
    let insecure = tls_verify_raw
        .as_deref()
        .map(|v| {
            matches!(
                v.trim().to_ascii_lowercase().as_str(),
                "0" | "false" | "no" | "off"
            )
        })
        .unwrap_or(false);

    let client = ControlPlaneHttp::from_explicit(&url, &token, insecure)?;
    Ok((client, is_cross_host))
}

pub struct AppPromoteTarget<'a> {
    pub http: &'a ControlPlaneHttp,
    pub project_ref: &'a str,
    pub app_id: &'a str,
    pub env_id: &'a str,
}

pub async fn run_app_promote(
    action: &str,
    sub_args: &[String],
    ctx: &LinkedProjectContext,
    flags: &GlobalCliFlags,
    target: AppPromoteTarget<'_>,
) -> Result<Value, (i32, String)> {
    let AppPromoteTarget {
        http: target_http,
        project_ref: target_project_ref,
        app_id,
        env_id: target_env_id,
    } = target;
    let enc_dst_r = encode_path_segment(target_project_ref);
    let enc_app = encode_path_segment(app_id);
    let enc_dst_env = encode_path_segment(target_env_id);
    let env_base =
        format!("/v1/projects/{enc_dst_r}/applications/{enc_app}/environments/{enc_dst_env}");

    let (source_http, is_cross_host) = resolve_source_http(sub_args, ctx, target_http)?;
    let source_project_ref = find_flag_value(
        sub_args,
        &[
            "--from_project_ref",
            "--from-project-ref",
            "--from_ref",
            "--from-ref",
            "--source_project_ref",
            "--source-project-ref",
            "--source_ref",
            "--source-ref",
        ],
    )
    .unwrap_or_else(|| target_project_ref.to_owned());
    let source_env_id = find_flag_value(
        sub_args,
        &[
            "--from_env",
            "--from-env",
            "--source_environment_id",
            "--source-environment-id",
        ],
    )
    .unwrap_or_else(|| "staging".to_owned());

    if !is_cross_host {
        if action == "promote-plan" {
            let mut params = Vec::new();
            params.push(format!(
                "source_ref={}",
                encode_path_segment(&source_project_ref)
            ));
            params.push(format!(
                "source_environment_id={}",
                encode_path_segment(&source_env_id)
            ));
            if let Some(cfg) =
                find_flag_value(sub_args, &["--configuration_id", "--configuration-id"])
            {
                params.push(format!("configuration_id={}", encode_path_segment(&cfg)));
            }
            let qs = format!("?{}", params.join("&"));
            return outcome_to_result(
                target_http
                    .get(&format!("{env_base}/promotion-plan{qs}"))
                    .await,
            );
        }

        enforce_project_write_policy(ctx, true, true, Some(target_project_ref), flags)
            .map_err(|e| (1, e))?;
        let mut body = parse_json_payload_arg(sub_args).map_err(|e| (2, e))?;
        if let Some(obj) = body.as_object_mut() {
            obj.entry("source_project_ref".to_owned())
                .or_insert_with(|| json!(source_project_ref));
            obj.entry("source_environment_id".to_owned())
                .or_insert_with(|| json!(source_env_id));
            for (flags_list, key) in [
                (&["--release_id", "--release-id"][..], "release_id"),
                (
                    &["--configuration_id", "--configuration-id"][..],
                    "configuration_id",
                ),
                (&["--mutation_id", "--mutation-id"][..], "mutation_id"),
                (
                    &["--expected_plan_sha256", "--expected-plan-sha256"][..],
                    "expected_plan_sha256",
                ),
                (
                    &["--approved_migration_digest", "--approved-migration-digest"][..],
                    "approved_migration_digest",
                ),
            ] {
                if let Some(v) = find_flag_value(sub_args, flags_list) {
                    obj.insert(key.to_owned(), Value::String(v));
                }
            }
            if has_flag(
                sub_args,
                &["--allow-unready-source", "--allow_unready_source"],
            ) {
                obj.insert("allow_unready_source".to_owned(), json!(true));
            }
        }
        return outcome_to_result(
            target_http
                .post_with_timeout(
                    &format!("{env_base}/promotions"),
                    Some(&body),
                    ControlPlaneHttp::deploy_timeout(),
                )
                .await,
        );
    }

    // === Cross-Host Promotion Flow (Staging Host -> Production TrueNAS VM Host) ===
    if action == "promote" {
        enforce_project_write_policy(ctx, true, true, Some(target_project_ref), flags)
            .map_err(|e| (1, e))?;
    }

    let enc_src_r = encode_path_segment(&source_project_ref);
    let enc_src_env = encode_path_segment(&source_env_id);
    let allow_unready = has_flag(
        sub_args,
        &["--allow-unready-source", "--allow_unready_source"],
    );

    let (source_release_id, source_activation_id) = if let Some(explicit_rel) = find_flag_value(
        sub_args,
        &["--release_id", "--release-id", "--source-release-id"],
    ) {
        (explicit_rel, None)
    } else {
        let rt_val = outcome_to_result(
            source_http
                .get(&format!(
                    "/v1/projects/{enc_src_r}/applications/{enc_app}/environments/{enc_src_env}/runtime"
                ))
                .await,
        )?;
        let readiness = rt_val
            .get("readiness")
            .filter(|v| !v.is_null())
            .ok_or_else(|| {
                (
                    1,
                    format!(
                        "source environment '{source_project_ref}/{source_env_id}' has no active runtime"
                    ),
                )
            })?;
        let ready = readiness
            .get("ready")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if !allow_unready && !ready {
            return Err((
                1,
                format!(
                    "source environment '{source_project_ref}/{source_env_id}' active runtime is not ready"
                ),
            ));
        }
        let rel_id = readiness
            .get("release_id")
            .and_then(Value::as_str)
            .ok_or_else(|| (1, "source runtime response missing release_id".to_owned()))?
            .to_owned();
        let act_id = readiness
            .get("activation_id")
            .and_then(Value::as_str)
            .map(str::to_owned);
        (rel_id, act_id)
    };

    let enc_src_rel = encode_path_segment(&source_release_id);
    let bundle_path = format!(
        "/v1/projects/{enc_src_r}/applications/{enc_app}/releases/{enc_src_rel}/bundle.tar.zst"
    );
    let (dl_status, _, bundle_bytes) = source_http
        .get_bytes(&bundle_path, ControlPlaneHttp::deploy_timeout())
        .await?;
    if !(200..300).contains(&dl_status) {
        let err_text = String::from_utf8_lossy(&bundle_bytes);
        return Err((
            1,
            format!("failed downloading source bundle.tar.zst (HTTP {dl_status}): {err_text}"),
        ));
    }

    let verified = verify_application_tar_zst_bytes(&bundle_bytes)
        .map_err(|e| (1, format!("source bundle verification failed: {e}")))?;
    let expected_src_rel =
        compute_application_release_id(&source_project_ref, app_id, &verified.manifest_sha256);
    if expected_src_rel != source_release_id {
        return Err((
            1,
            "source bundle manifest_sha256 does not match source release_id".to_owned(),
        ));
    }

    let candidate_release_id =
        compute_application_release_id(target_project_ref, app_id, &verified.manifest_sha256);
    let enc_cand_rel = encode_path_segment(&candidate_release_id);
    let probe = target_http
        .get(&format!(
            "/v1/projects/{enc_dst_r}/applications/{enc_app}/releases/{enc_cand_rel}"
        ))
        .await;
    let release_exists_on_target = probe.status == 200;
    if !release_exists_on_target && probe.status != 404 {
        return outcome_to_result(probe);
    }

    let requested_cfg = find_flag_value(sub_args, &["--configuration_id", "--configuration-id"]);
    let resolved_cfg_id = match requested_cfg.as_deref() {
        Some(cid) if cid != "current" && !cid.is_empty() => Some(cid.to_owned()),
        _ => {
            let cfg_out =
                outcome_to_result(target_http.get(&format!("{env_base}/configuration")).await)?;
            cfg_out
                .pointer("/configuration/configuration_id")
                .and_then(Value::as_str)
                .map(str::to_owned)
        }
    };

    if action == "promote-plan" {
        return Ok(json!({
            "schema": "supacloud.application-cross-host-promotion-plan.v1",
            "mode": "cross-host",
            "project_ref": target_project_ref,
            "application_id": app_id,
            "environment_id": target_env_id,
            "manifest_sha256": verified.manifest_sha256,
            "bundle_sha256": verified.archive_sha256,
            "bundle_bytes": bundle_bytes.len(),
            "bundle_verified": true,
            "source": {
                "api_url": source_http.base_url,
                "project_ref": source_project_ref,
                "environment_id": source_env_id,
                "release_id": source_release_id,
                "activation_id": source_activation_id,
            },
            "target": {
                "api_url": target_http.base_url,
                "candidate_release_id": candidate_release_id,
                "artifact_action": if release_exists_on_target { "reuse" } else { "materialize" },
                "configuration_id": resolved_cfg_id,
            },
            "execution_performed": false,
        }));
    }

    let Some(configuration_id) = resolved_cfg_id else {
        return Err((
            1,
            format!(
                "target environment '{target_project_ref}/{target_env_id}' has no saved configuration; run `supacloud app configure` first"
            ),
        ));
    };

    if !release_exists_on_target {
        let upload_res = outcome_to_result(
            target_http
                .post_bytes(
                    &format!("/v1/projects/{enc_dst_r}/applications/{enc_app}/releases"),
                    bundle_bytes,
                    APPLICATION_TAR_ZST_CONTENT_TYPE,
                    &[(
                        "x-supacloud-expected-manifest-sha256",
                        &verified.manifest_sha256,
                    )],
                    ControlPlaneHttp::deploy_timeout(),
                )
                .await,
        )?;
        let imported_id = upload_res
            .pointer("/release/release_id")
            .and_then(Value::as_str)
            .unwrap_or("");
        if imported_id != candidate_release_id {
            return Err((
                1,
                format!(
                    "target release_id mismatch after upload: expected {candidate_release_id}, got {imported_id}"
                ),
            ));
        }
    }

    let mig_report = outcome_to_result(
        target_http
            .get(&format!(
                "/v1/projects/{enc_dst_r}/applications/{enc_app}/releases/{enc_cand_rel}/migrations"
            ))
            .await,
    )?;
    if mig_report.get("ledger_compatible").and_then(Value::as_bool) != Some(true) {
        return Err((
            1,
            "target tenant migration ledger conflicts with promoted release".to_owned(),
        ));
    }
    if mig_report
        .get("project_migrations_applied")
        .and_then(Value::as_bool)
        != Some(true)
    {
        return Err((
            1,
            "target project has unapplied SQL migrations for this release; apply migrations before promoting".to_owned(),
        ));
    }

    let mutation_id = find_flag_value(sub_args, &["--mutation_id", "--mutation-id"])
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let mut deploy_body = parse_json_payload_arg(sub_args).map_err(|e| (2, e))?;
    if let Some(obj) = deploy_body.as_object_mut() {
        obj.insert("mutation_id".to_owned(), json!(mutation_id));
        obj.insert("release_id".to_owned(), json!(candidate_release_id));
        obj.insert("configuration_id".to_owned(), json!(configuration_id));
    }

    let mut deploy_res = outcome_to_result(
        target_http
            .post_with_timeout(
                &format!("{env_base}/deploy"),
                Some(&deploy_body),
                ControlPlaneHttp::deploy_timeout(),
            )
            .await,
    )?;
    if let Some(obj) = deploy_res.as_object_mut() {
        obj.insert(
            "promoted_from".to_owned(),
            json!({
                "mode": "cross-host",
                "api_url": source_http.base_url,
                "project_ref": source_project_ref,
                "environment_id": source_env_id,
                "release_id": source_release_id,
                "activation_id": source_activation_id,
            }),
        );
    }
    Ok(deploy_res)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_sample_delivery_dir(dir: &Path) -> PathBuf {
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
        let index_js = b"export default { fetch() { return new Response('hello'); } };\n".to_vec();
        let files_meta = json!([
            {
                "bytes": index_js.len(),
                "path": "bundle/index.js",
                "sha256": sha256_hex(&index_js),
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
        let obj_dir = dir.join("objects").join(&object_id).join("bundle");
        fs::create_dir_all(&obj_dir).unwrap();
        fs::write(obj_dir.join("index.js"), &index_js).unwrap();
        fs::write(obj_dir.join("target.json"), &target_meta).unwrap();
        let manifest_path = dir.join("delivery.manifest.json");
        fs::write(
            &manifest_path,
            serde_json::to_vec_pretty(&manifest).unwrap(),
        )
        .unwrap();
        manifest_path
    }

    #[test]
    fn pack_and_verify_tar_zst_round_trip_and_detect_tampering() {
        let dir = tempfile::tempdir().unwrap();
        let manifest_path = write_sample_delivery_dir(dir.path());
        let packed = pack_delivery_manifest_to_tar_zst(&manifest_path).expect("pack");
        let verified = verify_application_tar_zst_bytes(&packed.tar_zst_bytes).expect("verify");
        assert_eq!(verified.manifest_sha256, packed.manifest_sha256);
        assert_eq!(verified.archive_sha256, packed.archive_sha256);
        assert_eq!(verified.expected_objects, packed.expected_objects);

        // Corrupting any byte inside the compressed stream or payload must fail verification
        let mut corrupted = packed.tar_zst_bytes.clone();
        let last = corrupted.len() - 5;
        corrupted[last] ^= 0xff;
        assert!(verify_application_tar_zst_bytes(&corrupted).is_err());
    }

    #[tokio::test]
    async fn cross_host_promote_verifies_bundle_and_deploys_to_target() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let dir = tempfile::tempdir().unwrap();
        let manifest_path = write_sample_delivery_dir(dir.path());
        let packed = pack_delivery_manifest_to_tar_zst(&manifest_path).expect("pack");
        let manifest_sha = packed.manifest_sha256.clone();
        let bundle_bytes = packed.tar_zst_bytes.clone();

        let src_ref = "ezyhkgrygtxhchiwvpdz";
        let dst_ref = "pylvwssudhwghrgmdbyn";
        let app_id = "xigu-nocr";
        let src_rel_id = compute_application_release_id(src_ref, app_id, &manifest_sha);
        let dst_rel_id = compute_application_release_id(dst_ref, app_id, &manifest_sha);
        let prod_cfg_id = "46c3cd46-f3e7-49a9-9918-1588c551328e";

        // Spawn lightweight raw HTTP mock servers for Staging Host & TrueNAS Prod Host
        let src_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let src_addr = src_listener.local_addr().unwrap();
        let src_rel_clone = src_rel_id.clone();
        let src_bundle_clone = bundle_bytes.clone();
        let src_srv = tokio::spawn(async move {
            for _ in 0..2 {
                let (mut sock, _) = src_listener.accept().await.unwrap();
                let mut buf = vec![0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap();
                let req_str = String::from_utf8_lossy(&buf[..n]);
                if req_str.contains("/environments/staging/runtime") {
                    let body = json!({
                        "project_ref": src_ref,
                        "application_id": app_id,
                        "environment_id": "staging",
                        "readiness": {
                            "ready": true,
                            "release_id": src_rel_clone,
                            "activation_id": "11111111-1111-4111-8111-111111111111"
                        }
                    })
                    .to_string();
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    sock.write_all(resp.as_bytes()).await.unwrap();
                } else if req_str.contains("/bundle.tar.zst") {
                    let hdr = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: {APPLICATION_TAR_ZST_CONTENT_TYPE}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        src_bundle_clone.len()
                    );
                    sock.write_all(hdr.as_bytes()).await.unwrap();
                    sock.write_all(&src_bundle_clone).await.unwrap();
                }
            }
        });

        let dst_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let dst_addr = dst_listener.local_addr().unwrap();
        let dst_rel_clone = dst_rel_id.clone();
        let manifest_sha_clone = manifest_sha.clone();
        let dst_srv = tokio::spawn(async move {
            for _ in 0..5 {
                let (mut sock, _) = dst_listener.accept().await.unwrap();
                let mut buf = Vec::new();
                let mut tmp = [0u8; 8192];
                let mut header_end = None;
                let mut content_len = 0usize;
                loop {
                    let n = sock.read(&mut tmp).await.unwrap();
                    if n == 0 {
                        break;
                    }
                    buf.extend_from_slice(&tmp[..n]);
                    if header_end.is_none() {
                        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            header_end = Some(pos + 4);
                            let hdr_str = String::from_utf8_lossy(&buf[..pos]);
                            for line in hdr_str.lines() {
                                if let Some((k, v)) = line.split_once(':') {
                                    if k.trim().eq_ignore_ascii_case("content-length") {
                                        content_len = v.trim().parse().unwrap_or(0);
                                    }
                                }
                            }
                        }
                    }
                    if let Some(he) = header_end {
                        if buf.len() >= he + content_len {
                            break;
                        }
                    }
                }
                let first_line = String::from_utf8_lossy(&buf)
                    .lines()
                    .next()
                    .unwrap_or("")
                    .to_owned();
                let (status, body) = if first_line.starts_with("GET ")
                    && first_line.contains(&format!("/releases/{dst_rel_clone} "))
                {
                    (
                        "404 Not Found",
                        json!({"code": "APPLICATION_RELEASE_NOT_FOUND"}).to_string(),
                    )
                } else if first_line.starts_with("GET ") && first_line.contains("/configuration ") {
                    (
                        "200 OK",
                        json!({
                            "configuration": { "configuration_id": prod_cfg_id }
                        })
                        .to_string(),
                    )
                } else if first_line.starts_with("POST ") && first_line.contains("/releases ") {
                    let he = header_end.unwrap();
                    let uploaded = &buf[he..he + content_len];
                    let ver = verify_application_tar_zst_bytes(uploaded).expect("target verify");
                    assert_eq!(ver.manifest_sha256, manifest_sha_clone);
                    (
                        "201 Created",
                        json!({
                            "release": {
                                "release_id": dst_rel_clone,
                                "manifest_sha256": manifest_sha_clone
                            }
                        })
                        .to_string(),
                    )
                } else if first_line.starts_with("GET ") && first_line.contains("/migrations ") {
                    (
                        "200 OK",
                        json!({
                            "ledger_compatible": true,
                            "project_migrations_applied": true
                        })
                        .to_string(),
                    )
                } else if first_line.starts_with("POST ") && first_line.contains("/deploy ") {
                    (
                        "200 OK",
                        json!({
                            "schema": "supacloud.application-deploy.v1",
                            "project_ref": dst_ref,
                            "application_id": app_id,
                            "environment_id": "production",
                            "release_id": dst_rel_clone,
                            "configuration_id": prod_cfg_id,
                            "action": "activate"
                        })
                        .to_string(),
                    )
                } else {
                    ("500 Internal Server Error", "{}".to_owned())
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                sock.write_all(resp.as_bytes()).await.unwrap();
            }
        });

        let target_url = format!("http://{dst_addr}");
        let source_url = format!("http://{src_addr}");
        let ctx = LinkedProjectContext {
            project_root: dir.path().to_path_buf(),
            project_ref: Some(dst_ref.to_owned()),
            api_url: target_url.clone(),
            environment: Some("production".to_owned()),
            read_only: false,
            api_token: Some("prod-token".to_owned()),
            supabase_url: None,
            supabase_service_role_key: None,
            resolved_env_vars: BTreeMap::new(),
        };
        let flags = GlobalCliFlags {
            yes: true,
            confirm_production: Some(dst_ref.to_owned()),
            ..Default::default()
        };
        let target_http = ControlPlaneHttp::from_context(&ctx).unwrap();
        let args = vec![
            "promote".to_owned(),
            "--id".to_owned(),
            app_id.to_owned(),
            "--from-url".to_owned(),
            source_url,
            "--from-token".to_owned(),
            "staging-token".to_owned(),
            "--from-project-ref".to_owned(),
            src_ref.to_owned(),
            "--from-env".to_owned(),
            "staging".to_owned(),
            "--environment-id".to_owned(),
            "production".to_owned(),
        ];
        let res = run_app_promote(
            "promote",
            &args,
            &ctx,
            &flags,
            AppPromoteTarget {
                http: &target_http,
                project_ref: dst_ref,
                app_id,
                env_id: "production",
            },
        )
        .await
        .expect("cross-host promote succeeds");

        assert_eq!(res["release_id"], dst_rel_id);
        assert_eq!(res["configuration_id"], prod_cfg_id);
        assert_eq!(res["promoted_from"]["mode"], "cross-host");
        assert_eq!(res["promoted_from"]["project_ref"], src_ref);
        assert_eq!(res["promoted_from"]["release_id"], src_rel_id);

        src_srv.await.unwrap();
        dst_srv.await.unwrap();
    }
}
