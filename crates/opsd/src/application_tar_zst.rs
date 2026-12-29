//! Deterministic `.tar.zst` packaging, hardened streaming extraction, and cross-project
//! CAS release transfer for SupaCloud Application Releases.

use crate::application_release::{
    application_release_id, is_valid_application_id, is_valid_delivery_rel_path,
    is_valid_project_ref_any, is_valid_target_name, ApplicationReleaseError,
    ApplicationReleaseRecord, ApplicationReleaseStorage, VerifiedExecutableObject,
    DELIVERY_ARTIFACT_MAX_FILE_BYTES, DELIVERY_ARTIFACT_MAX_TOTAL_BYTES,
};
use crate::frontend_release::{canonical_json, sha256_hex};
use crate::tar_zst::is_lower_hex_sha256;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

pub const APPLICATION_TAR_ZST_CONTENT_TYPE: &str =
    "application/vnd.supacloud.application-release.tar+zstd";
pub const APPLICATION_TAR_ZST_MAX_COMPRESSED_BYTES: u64 = 500 * 1024 * 1024;
pub const APPLICATION_TAR_ZST_MAX_UNCOMPRESSED_BYTES: u64 = 520 * 1024 * 1024;
pub const APPLICATION_TAR_ZST_MAX_FILES: usize = 32 * 1024 + 4;
const MANIFEST_MAX_BYTES: u64 = 1024 * 1024;
const EXPECTED_OBJECTS_MAX_BYTES: u64 = 8192;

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
            let n = self.inner.read(&mut probe)?;
            if n > 0 {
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

fn parse_octal(field: &[u8]) -> Result<u64, ApplicationReleaseError> {
    if !field.is_empty() && (field[0] & 0x80) != 0 {
        if (field[0] & 0x40) != 0 {
            return Err(ApplicationReleaseError::invalid());
        }
        let mut val: u64 = u64::from(field[0] & 0x7f);
        for &b in &field[1..] {
            val = val
                .checked_shl(8)
                .and_then(|v| v.checked_add(u64::from(b)))
                .ok_or_else(ApplicationReleaseError::invalid)?;
        }
        return Ok(val);
    }
    let trimmed = field
        .iter()
        .copied()
        .take_while(|&b| b != 0)
        .collect::<Vec<u8>>();
    let s = std::str::from_utf8(&trimmed)
        .map_err(|_| ApplicationReleaseError::invalid())?
        .trim();
    if s.is_empty() {
        return Ok(0);
    }
    u64::from_str_radix(s, 8).map_err(|_| ApplicationReleaseError::invalid())
}

fn verify_tar_checksum(block: &[u8; 512]) -> Result<(), ApplicationReleaseError> {
    let expected = parse_octal(&block[148..156])?;
    let mut unsigned_sum: u64 = 0;
    let mut signed_sum: i64 = 0;
    for (idx, &b) in block.iter().enumerate() {
        let byte = if (148..156).contains(&idx) { b' ' } else { b };
        unsigned_sum += u64::from(byte);
        signed_sum += i64::from(byte as i8);
    }
    if unsigned_sum == expected || (signed_sum >= 0 && (signed_sum as u64) == expected) {
        Ok(())
    } else {
        Err(ApplicationReleaseError::invalid())
    }
}

fn cstr_field(bytes: &[u8]) -> Result<String, ApplicationReleaseError> {
    let end = bytes.iter().position(|&b| b == 0).unwrap_or(bytes.len());
    std::str::from_utf8(&bytes[..end])
        .map(str::to_owned)
        .map_err(|_| ApplicationReleaseError::invalid())
}

struct PaxOverrides {
    path: Option<String>,
    size: Option<u64>,
    linkpath: Option<String>,
}

fn parse_pax_records(data: &[u8]) -> Result<PaxOverrides, ApplicationReleaseError> {
    let mut pos = 0usize;
    let mut pax_path = None;
    let mut pax_size = None;
    let mut pax_linkpath = None;
    while pos < data.len() {
        let rest = &data[pos..];
        let space_idx = rest
            .iter()
            .position(|&b| b == b' ')
            .ok_or_else(ApplicationReleaseError::invalid)?;
        let len_str = std::str::from_utf8(&rest[..space_idx])
            .map_err(|_| ApplicationReleaseError::invalid())?;
        let rec_len: usize = len_str
            .parse()
            .map_err(|_| ApplicationReleaseError::invalid())?;
        if rec_len <= space_idx + 1 || pos + rec_len > data.len() {
            return Err(ApplicationReleaseError::invalid());
        }
        let record = &rest[space_idx + 1..rec_len];
        let trimmed = record.strip_suffix(b"\n").unwrap_or(record);
        let eq_idx = trimmed
            .iter()
            .position(|&b| b == b'=')
            .ok_or_else(ApplicationReleaseError::invalid)?;
        let key = std::str::from_utf8(&trimmed[..eq_idx])
            .map_err(|_| ApplicationReleaseError::invalid())?;
        let val = std::str::from_utf8(&trimmed[eq_idx + 1..])
            .map_err(|_| ApplicationReleaseError::invalid())?;
        match key {
            "path" => pax_path = Some(val.to_owned()),
            "linkpath" => pax_linkpath = Some(val.to_owned()),
            "size" => {
                pax_size = Some(
                    val.parse::<u64>()
                        .map_err(|_| ApplicationReleaseError::invalid())?,
                );
            }
            _ => {}
        }
        pos += rec_len;
    }
    Ok(PaxOverrides {
        path: pax_path,
        size: pax_size,
        linkpath: pax_linkpath,
    })
}

fn read_exact_or_eof<R: Read>(
    reader: &mut R,
    buf: &mut [u8],
) -> Result<bool, ApplicationReleaseError> {
    let mut offset = 0;
    while offset < buf.len() {
        match reader.read(&mut buf[offset..]) {
            Ok(0) => {
                if offset == 0 {
                    return Ok(false);
                }
                return Err(ApplicationReleaseError::invalid());
            }
            Ok(n) => offset += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) if e.kind() == io::ErrorKind::InvalidData => {
                return Err(ApplicationReleaseError::new(
                    "APPLICATION_RELEASE_UPLOAD_TOO_LARGE",
                    413,
                ));
            }
            Err(_) => return Err(ApplicationReleaseError::invalid()),
        }
    }
    Ok(true)
}

fn discard_padding<R: Read>(reader: &mut R, size: u64) -> Result<(), ApplicationReleaseError> {
    let rem = (size % 512) as usize;
    if rem == 0 {
        return Ok(());
    }
    let pad_len = 512 - rem;
    let mut pad = [0u8; 512];
    if !read_exact_or_eof(reader, &mut pad[..pad_len])? {
        return Err(ApplicationReleaseError::invalid());
    }
    Ok(())
}

pub fn is_valid_application_archive_entry_path(path: &str) -> bool {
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

fn write_tar_zst_entries(entries: &BTreeMap<String, Vec<u8>>) -> Result<Vec<u8>, String> {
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

pub type BuiltApplicationTarZst = (Vec<u8>, String, BTreeMap<String, String>);

/// Builds a deterministic `.tar.zst` bundle from a verified manifest and its objects.
pub fn build_application_tar_zst(
    manifest: &Value,
    objects: &[VerifiedExecutableObject],
) -> Result<BuiltApplicationTarZst, ApplicationReleaseError> {
    if objects.is_empty() || objects.len() > 32 {
        return Err(ApplicationReleaseError::invalid());
    }
    let manifest_canon = canonical_json(manifest);
    let manifest_sha256 = sha256_hex(manifest_canon.as_bytes());
    let mut expected_objects = BTreeMap::new();
    let mut entries: BTreeMap<String, Vec<u8>> = BTreeMap::new();
    entries.insert(
        "delivery.manifest.json".to_owned(),
        manifest_canon.into_bytes(),
    );

    let mut total_bytes: u64 = 0;
    for obj in objects {
        if !is_valid_target_name(&obj.name) || !is_lower_hex_sha256(&obj.object_id) {
            return Err(ApplicationReleaseError::invalid());
        }
        expected_objects.insert(obj.name.clone(), obj.object_id.clone());
        for (rel_path, bytes) in &obj.files {
            if !is_valid_delivery_rel_path(rel_path) {
                return Err(ApplicationReleaseError::invalid());
            }
            let file_len = bytes.len() as u64;
            if file_len > DELIVERY_ARTIFACT_MAX_FILE_BYTES {
                return Err(ApplicationReleaseError::invalid());
            }
            total_bytes = total_bytes.saturating_add(file_len);
            if total_bytes > DELIVERY_ARTIFACT_MAX_TOTAL_BYTES {
                return Err(ApplicationReleaseError::invalid());
            }
            entries.insert(
                format!("objects/{}/{rel_path}", obj.object_id),
                bytes.clone(),
            );
        }
    }

    let expected_val =
        serde_json::to_value(&expected_objects).map_err(|_| ApplicationReleaseError::invalid())?;
    entries.insert(
        "expected_objects.json".to_owned(),
        canonical_json(&expected_val).into_bytes(),
    );

    let tar_zst = write_tar_zst_entries(&entries).map_err(|_| {
        ApplicationReleaseError::new("APPLICATION_RELEASE_ARCHIVE_BUILD_FAILED", 500)
    })?;
    Ok((tar_zst, manifest_sha256, expected_objects))
}

/// Exports a stored CAS release as a deterministic `.tar.zst` archive.
pub fn export_application_tar_zst(
    storage: &ApplicationReleaseStorage,
    project_ref: &str,
    application_id: &str,
    release_id: &str,
) -> Result<(ApplicationReleaseRecord, Vec<u8>, String), ApplicationReleaseError> {
    let (record, archive) = storage.read_archive(project_ref, application_id, release_id)?;
    let (bytes, manifest_sha256, _) =
        build_application_tar_zst(&archive.manifest, &archive.objects)?;
    if manifest_sha256 != record.manifest_sha256 {
        return Err(ApplicationReleaseError::new("Artifact hash mismatch.", 500));
    }
    let archive_sha256 = sha256_hex(&bytes);
    Ok((record, bytes, archive_sha256))
}

fn parse_expected_objects_json(
    raw: &[u8],
) -> Result<BTreeMap<String, String>, ApplicationReleaseError> {
    if raw.len() as u64 > EXPECTED_OBJECTS_MAX_BYTES {
        return Err(ApplicationReleaseError::invalid());
    }
    let val: Value = serde_json::from_slice(raw).map_err(|_| ApplicationReleaseError::invalid())?;
    let Some(map) = val.as_object() else {
        return Err(ApplicationReleaseError::invalid());
    };
    if map.is_empty() || map.len() > 32 {
        return Err(ApplicationReleaseError::invalid());
    }
    let mut out = BTreeMap::new();
    for (k, v) in map {
        let Some(digest) = v.as_str() else {
            return Err(ApplicationReleaseError::invalid());
        };
        if !is_valid_target_name(k) || !is_lower_hex_sha256(digest) {
            return Err(ApplicationReleaseError::invalid());
        }
        out.insert(k.clone(), digest.to_owned());
    }
    Ok(out)
}

/// Verifies and imports a `.tar.zst` application release bundle into CAS storage.
pub fn import_application_tar_zst<R: Read>(
    storage: &ApplicationReleaseStorage,
    project_ref: &str,
    application_id: &str,
    source: R,
    caller_expected_objects: Option<&BTreeMap<String, String>>,
    caller_expected_manifest_sha256: Option<&str>,
) -> Result<ApplicationReleaseRecord, ApplicationReleaseError> {
    if !is_valid_project_ref_any(project_ref) || !is_valid_application_id(application_id) {
        return Err(ApplicationReleaseError::invalid());
    }
    if let Some(exp_sha) = caller_expected_manifest_sha256 {
        if !is_lower_hex_sha256(exp_sha) {
            return Err(ApplicationReleaseError::invalid());
        }
    }

    fs::create_dir_all(storage.base_dir())
        .map_err(|_| ApplicationReleaseError::new("APPLICATION_RELEASE_UPLOAD_FAILED", 503))?;
    let staging = tempfile::Builder::new()
        .prefix(".tarzst-import-")
        .tempdir_in(storage.base_dir())
        .map_err(|_| ApplicationReleaseError::new("APPLICATION_RELEASE_UPLOAD_FAILED", 503))?;
    let _ = fs::set_permissions(staging.path(), fs::Permissions::from_mode(0o700));

    let bounded_compressed = BoundedReader::new(source, APPLICATION_TAR_ZST_MAX_COMPRESSED_BYTES);
    let mut decoder = zstd::stream::read::Decoder::new(bounded_compressed)
        .map_err(|_| ApplicationReleaseError::invalid())?;
    let _ = decoder.window_log_max(27);
    let mut tar_reader = BoundedReader::new(decoder, APPLICATION_TAR_ZST_MAX_UNCOMPRESSED_BYTES);

    let mut paths = BTreeSet::new();
    let mut ancestors = BTreeSet::new();
    let mut total_object_bytes: u64 = 0;
    let mut manifest_bytes: Option<Vec<u8>> = None;
    let mut archive_expected_bytes: Option<Vec<u8>> = None;

    let mut pending_pax_path: Option<String> = None;
    let mut pending_pax_size: Option<u64> = None;
    let mut pending_pax_link: Option<String> = None;
    let mut pending_gnu_long_name: Option<String> = None;

    let mut header = [0u8; 512];
    while read_exact_or_eof(&mut tar_reader, &mut header)? {
        if header.iter().all(|&b| b == 0) {
            let mut tail = [0u8; 4096];
            loop {
                match tar_reader.read(&mut tail) {
                    Ok(0) => break,
                    Ok(n) => {
                        if tail[..n].iter().any(|&b| b != 0) {
                            return Err(ApplicationReleaseError::invalid());
                        }
                    }
                    Err(e) if e.kind() == io::ErrorKind::InvalidData => {
                        return Err(ApplicationReleaseError::new(
                            "APPLICATION_RELEASE_UPLOAD_TOO_LARGE",
                            413,
                        ));
                    }
                    Err(_) => return Err(ApplicationReleaseError::invalid()),
                }
            }
            break;
        }

        verify_tar_checksum(&header)?;
        let typeflag = header[156];
        let raw_size = parse_octal(&header[124..136])?;

        if typeflag == b'x' {
            if raw_size > 64 * 1024 {
                return Err(ApplicationReleaseError::invalid());
            }
            let mut pax_buf = vec![0u8; raw_size as usize];
            if !read_exact_or_eof(&mut tar_reader, &mut pax_buf)? {
                return Err(ApplicationReleaseError::invalid());
            }
            discard_padding(&mut tar_reader, raw_size)?;
            let pax = parse_pax_records(&pax_buf)?;
            pending_pax_path = pax.path;
            pending_pax_size = pax.size;
            pending_pax_link = pax.linkpath;
            continue;
        }
        if typeflag == b'L' {
            if raw_size == 0 || raw_size > 8192 {
                return Err(ApplicationReleaseError::invalid());
            }
            let mut name_buf = vec![0u8; raw_size as usize];
            if !read_exact_or_eof(&mut tar_reader, &mut name_buf)? {
                return Err(ApplicationReleaseError::invalid());
            }
            discard_padding(&mut tar_reader, raw_size)?;
            pending_gnu_long_name = Some(cstr_field(&name_buf)?);
            continue;
        }

        let name = if let Some(p) = pending_pax_path.take() {
            let _ = pending_gnu_long_name.take();
            p
        } else if let Some(l) = pending_gnu_long_name.take() {
            l
        } else {
            let base_name = cstr_field(&header[0..100])?;
            let magic = &header[257..262];
            let prefix = if magic == b"ustar" {
                cstr_field(&header[345..500])?
            } else {
                String::new()
            };
            if prefix.is_empty() {
                base_name
            } else {
                format!("{prefix}/{base_name}")
            }
        };

        let size = pending_pax_size.take().unwrap_or(raw_size);
        let linkname = pending_pax_link
            .take()
            .unwrap_or_else(|| cstr_field(&header[157..257]).unwrap_or_default());

        if !(typeflag == 0 || typeflag == b'0')
            || !linkname.is_empty()
            || !is_valid_application_archive_entry_path(&name)
            || paths.contains(&name)
            || paths.len() >= APPLICATION_TAR_ZST_MAX_FILES
            || ancestors.contains(&name)
        {
            return Err(ApplicationReleaseError::invalid());
        }

        let mut segs: Vec<&str> = name.split('/').collect();
        segs.pop();
        while !segs.is_empty() {
            let anc = segs.join("/");
            if paths.contains(&anc) {
                return Err(ApplicationReleaseError::invalid());
            }
            ancestors.insert(anc);
            segs.pop();
        }
        paths.insert(name.clone());

        if name == "delivery.manifest.json" {
            if size == 0 || size > MANIFEST_MAX_BYTES {
                return Err(ApplicationReleaseError::invalid());
            }
            let mut buf = vec![0u8; size as usize];
            if !read_exact_or_eof(&mut tar_reader, &mut buf)? {
                return Err(ApplicationReleaseError::invalid());
            }
            discard_padding(&mut tar_reader, size)?;
            let dest = staging.path().join("delivery.manifest.json");
            let mut f = OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .custom_flags(libc::O_NOFOLLOW)
                .open(&dest)
                .map_err(|_| ApplicationReleaseError::invalid())?;
            f.write_all(&buf)
                .map_err(|_| ApplicationReleaseError::invalid())?;
            manifest_bytes = Some(buf);
        } else if name == "expected_objects.json" {
            if size == 0 || size > EXPECTED_OBJECTS_MAX_BYTES {
                return Err(ApplicationReleaseError::invalid());
            }
            let mut buf = vec![0u8; size as usize];
            if !read_exact_or_eof(&mut tar_reader, &mut buf)? {
                return Err(ApplicationReleaseError::invalid());
            }
            discard_padding(&mut tar_reader, size)?;
            archive_expected_bytes = Some(buf);
        } else {
            if size > DELIVERY_ARTIFACT_MAX_FILE_BYTES {
                return Err(ApplicationReleaseError::invalid());
            }
            total_object_bytes = total_object_bytes.saturating_add(size);
            if total_object_bytes > DELIVERY_ARTIFACT_MAX_TOTAL_BYTES {
                return Err(ApplicationReleaseError::new(
                    "APPLICATION_RELEASE_UPLOAD_TOO_LARGE",
                    413,
                ));
            }
            let dest = staging.path().join(&name);
            if let Some(parent) = dest.parent() {
                fs::create_dir_all(parent).map_err(|_| ApplicationReleaseError::invalid())?;
                let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
            }
            let mut out = OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .custom_flags(libc::O_NOFOLLOW)
                .open(&dest)
                .map_err(|_| ApplicationReleaseError::invalid())?;
            let mut remaining = size;
            let mut chunk = [0u8; 64 * 1024];
            while remaining > 0 {
                let n = (remaining as usize).min(chunk.len());
                if !read_exact_or_eof(&mut tar_reader, &mut chunk[..n])? {
                    return Err(ApplicationReleaseError::invalid());
                }
                out.write_all(&chunk[..n])
                    .map_err(|_| ApplicationReleaseError::invalid())?;
                remaining -= n as u64;
            }
            discard_padding(&mut tar_reader, size)?;
        }
    }

    let Some(raw_manifest) = manifest_bytes else {
        return Err(ApplicationReleaseError::invalid());
    };
    let manifest_val: Value =
        serde_json::from_slice(&raw_manifest).map_err(|_| ApplicationReleaseError::invalid())?;
    if manifest_val
        .pointer("/plan/targets")
        .and_then(Value::as_array)
        .is_some_and(|targets| {
            targets
                .iter()
                .any(|t| t.get("kind").and_then(Value::as_str) == Some("function"))
        })
    {
        return Err(ApplicationReleaseError::new(
            "APPLICATION_RELEASE_FUNCTION_TARGET_UNSUPPORTED",
            409,
        ));
    }
    if manifest_val
        .get("objects")
        .and_then(Value::as_array)
        .is_some_and(|objs| {
            objs.iter().any(|o| {
                o.get("entryKind").and_then(Value::as_str) == Some("compiled-module-factory")
            })
        })
    {
        return Err(ApplicationReleaseError::invalid());
    }

    let manifest_sha256 = sha256_hex(canonical_json(&manifest_val).as_bytes());
    if let Some(exp_sha) = caller_expected_manifest_sha256 {
        if exp_sha != manifest_sha256 {
            return Err(ApplicationReleaseError::new(
                "APPLICATION_RELEASE_OBJECT_MISMATCH",
                409,
            ));
        }
    }

    let archive_expected = match archive_expected_bytes {
        Some(ref raw) => Some(parse_expected_objects_json(raw)?),
        None => None,
    };

    let resolved_expected: BTreeMap<String, String> =
        match (caller_expected_objects, archive_expected) {
            (Some(caller), Some(archived)) => {
                if *caller != archived {
                    return Err(ApplicationReleaseError::new(
                        "APPLICATION_RELEASE_OBJECT_MISMATCH",
                        409,
                    ));
                }
                archived
            }
            (Some(caller), None) => {
                if caller.is_empty() || caller.len() > 32 {
                    return Err(ApplicationReleaseError::invalid());
                }
                caller.clone()
            }
            (None, Some(archived)) => archived,
            (None, None) => {
                let Some(objs) = manifest_val.get("objects").and_then(Value::as_array) else {
                    return Err(ApplicationReleaseError::invalid());
                };
                let mut derived = BTreeMap::new();
                for obj in objs {
                    let Some(name) = obj.get("name").and_then(Value::as_str) else {
                        return Err(ApplicationReleaseError::invalid());
                    };
                    let Some(oid) = obj.get("objectId").and_then(Value::as_str) else {
                        return Err(ApplicationReleaseError::invalid());
                    };
                    if !is_valid_target_name(name) || !is_lower_hex_sha256(oid) {
                        return Err(ApplicationReleaseError::invalid());
                    }
                    derived.insert(name.to_owned(), oid.to_owned());
                }
                if derived.is_empty() || derived.len() > 32 {
                    return Err(ApplicationReleaseError::invalid());
                }
                derived
            }
        };

    storage.import_release(
        project_ref,
        application_id,
        &staging.path().join("delivery.manifest.json"),
        &resolved_expected,
    )
}

/// Transfers an immutable CAS release between two projects on the same `opsd` host.
pub fn transfer_application_release_local(
    storage: &ApplicationReleaseStorage,
    source_project_ref: &str,
    target_project_ref: &str,
    application_id: &str,
    source_release_id: &str,
) -> Result<Value, ApplicationReleaseError> {
    if !is_valid_project_ref_any(source_project_ref)
        || !is_valid_project_ref_any(target_project_ref)
        || !is_valid_application_id(application_id)
        || !is_lower_hex_sha256(source_release_id)
    {
        return Err(ApplicationReleaseError::invalid());
    }
    let (src_rec, archive) =
        storage.read_archive(source_project_ref, application_id, source_release_id)?;
    let expected_src_id =
        application_release_id(source_project_ref, application_id, &src_rec.manifest_sha256);
    if src_rec.release_id != expected_src_id {
        return Err(ApplicationReleaseError::invalid());
    }
    let candidate_release_id =
        application_release_id(target_project_ref, application_id, &src_rec.manifest_sha256);

    let target_record =
        match storage.read_release(target_project_ref, application_id, &candidate_release_id) {
            Ok(existing) => existing,
            Err(err) if err.status_code == 404 => {
                let (tar_zst, manifest_sha, expected_objs) =
                    build_application_tar_zst(&archive.manifest, &archive.objects)?;
                import_application_tar_zst(
                    storage,
                    target_project_ref,
                    application_id,
                    tar_zst.as_slice(),
                    Some(&expected_objs),
                    Some(&manifest_sha),
                )?
            }
            Err(err) => return Err(err),
        };

    if target_record.release_id != candidate_release_id
        || target_record.manifest_sha256 != src_rec.manifest_sha256
    {
        return Err(ApplicationReleaseError::new("Artifact hash mismatch.", 500));
    }

    Ok(json!({
        "schema": "supacloud.application-release-transfer-result.v1",
        "project_ref": target_project_ref,
        "application_id": application_id,
        "source": {
            "project_ref": source_project_ref,
            "release_id": src_rec.release_id,
            "manifest_sha256": src_rec.manifest_sha256,
        },
        "candidate_release_id": candidate_release_id,
        "release": target_record,
        "activation_performed": false,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::application_release::delivery_object_digest;

    fn sample_verified_bundle() -> (
        Value,
        Vec<VerifiedExecutableObject>,
        BTreeMap<String, String>,
    ) {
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
        let index_js = b"export default { fetch() { return new Response('ok'); } };\n".to_vec();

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
        let input_digest = "a".repeat(64);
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
            "plan": {
                "targets": [planned_target]
            },
            "producer": "@supacloud/compiler/delivery-build-v1",
            "schemaVersion": 1
        });

        let mut file_map = BTreeMap::new();
        file_map.insert("bundle/index.js".to_owned(), index_js);
        file_map.insert("bundle/target.json".to_owned(), target_meta);

        let objects = vec![VerifiedExecutableObject {
            name: "api".to_owned(),
            object_id: object_id.clone(),
            entry_kind: "bun-http-application".to_owned(),
            entrypoint: "bundle/index.js".to_owned(),
            files: file_map,
        }];
        let mut expected = BTreeMap::new();
        expected.insert("api".to_owned(), object_id);
        (manifest, objects, expected)
    }

    #[test]
    fn deterministic_tar_zst_round_trips_and_transfers_across_projects() {
        let dir = tempfile::tempdir().expect("tempdir");
        let storage = ApplicationReleaseStorage::new(dir.path());
        let (manifest, objects, expected) = sample_verified_bundle();

        let (tar_zst_1, manifest_sha, built_expected) =
            build_application_tar_zst(&manifest, &objects).expect("build 1");
        let (tar_zst_2, _, _) = build_application_tar_zst(&manifest, &objects).expect("build 2");
        assert_eq!(
            tar_zst_1, tar_zst_2,
            "tar.zst encoding must be deterministic"
        );
        assert_eq!(built_expected, expected);

        let staging_rec = import_application_tar_zst(
            &storage,
            "ezyhkgrygtxhchiwvpdz",
            "xigu-nocr",
            tar_zst_1.as_slice(),
            None,
            Some(&manifest_sha),
        )
        .expect("import staging");
        assert_eq!(staging_rec.manifest_sha256, manifest_sha);

        let (exported_rec, exported_bytes, exported_sha) = export_application_tar_zst(
            &storage,
            "ezyhkgrygtxhchiwvpdz",
            "xigu-nocr",
            &staging_rec.release_id,
        )
        .expect("export staging");
        assert_eq!(exported_rec.release_id, staging_rec.release_id);
        assert_eq!(exported_bytes, tar_zst_1);
        assert_eq!(exported_sha, sha256_hex(&tar_zst_1));

        // Cross-host style import into production project_ref from exported `.tar.zst`
        let prod_rec = import_application_tar_zst(
            &storage,
            "pylvwssudhwghrgmdbyn",
            "xigu-nocr",
            exported_bytes.as_slice(),
            None,
            Some(&manifest_sha),
        )
        .expect("import prod");
        assert_eq!(prod_rec.manifest_sha256, staging_rec.manifest_sha256);
        assert_ne!(prod_rec.release_id, staging_rec.release_id);
        assert_eq!(prod_rec.targets, staging_rec.targets);

        // Same-host transfer into a third project_ref
        let transferred = transfer_application_release_local(
            &storage,
            "ezyhkgrygtxhchiwvpdz",
            "dglewlzugrtygzysqrce",
            "xigu-nocr",
            &staging_rec.release_id,
        )
        .expect("local transfer");
        assert_eq!(
            transferred["schema"],
            "supacloud.application-release-transfer-result.v1"
        );
        assert_eq!(transferred["source"]["manifest_sha256"], manifest_sha);
        assert_eq!(transferred["activation_performed"], false);
    }

    #[test]
    fn import_rejects_mismatched_manifest_sha256() {
        let dir = tempfile::tempdir().expect("tempdir");
        let storage = ApplicationReleaseStorage::new(dir.path());
        let (manifest, objects, _) = sample_verified_bundle();
        let (tar_zst, _, _) = build_application_tar_zst(&manifest, &objects).expect("build");

        let wrong_sha = "f".repeat(64);
        let err = import_application_tar_zst(
            &storage,
            "demo",
            "xigu-nocr",
            tar_zst.as_slice(),
            None,
            Some(&wrong_sha),
        )
        .expect_err("must reject wrong manifest sha");
        assert_eq!(err.status_code, 409);
        assert_eq!(err.code, "APPLICATION_RELEASE_OBJECT_MISMATCH");
    }
}
