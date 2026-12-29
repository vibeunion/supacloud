//! Pure-Rust `#![forbid(unsafe_code)]` streaming `.tar.zst` verifier, extractor, and deterministic builder
//! for immutable static frontend releases.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::Path;

pub const FRONTEND_ARCHIVE_FORMAT: &str = "tar.zst";
pub const FRONTEND_ARCHIVE_FILENAME: &str = "archive.tar.zst";
pub const FRONTEND_ARCHIVE_MAX_BYTES: u64 = 500 * 1024 * 1024;
pub const FRONTEND_ARCHIVE_MAX_FILES: usize = 10_000;
pub const FRONTEND_ARCHIVE_MAX_SOURCE_BYTES: u64 = 500 * 1024 * 1024;
pub const FRONTEND_ARCHIVE_MAX_TAR_BYTES: u64 =
    FRONTEND_ARCHIVE_MAX_SOURCE_BYTES + (FRONTEND_ARCHIVE_MAX_FILES as u64) * 2048 + 1024;
pub const FRONTEND_BLOB_MAX_BYTES: u64 = FRONTEND_ARCHIVE_MAX_SOURCE_BYTES;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FrontendManifestFileEntry {
    pub path: String,
    pub sha256: String,
    pub size: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedTarEntry {
    pub path: String,
    pub size: u64,
    pub sha256: String,
}

pub fn is_lower_hex_sha256(candidate: &str) -> bool {
    candidate.len() == 64
        && candidate
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub fn assert_frontend_archive_path(path: &str) -> Result<(), String> {
    if path.is_empty()
        || path.chars().count() > 1024
        || path.len() > 4096
        || path.starts_with('/')
        || path.contains('\\')
        || path.bytes().any(|b| b <= 0x1f || b == 0x7f)
        || path
            .split('/')
            .any(|seg| seg.is_empty() || seg == "." || seg == "..")
    {
        return Err("Frontend archive contains an unsafe path".to_owned());
    }
    let bytes = path.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err("Frontend archive contains an unsafe path".to_owned());
    }
    Ok(())
}

pub fn validate_frontend_manifest_entries(
    entries: &[FrontendManifestFileEntry],
) -> Result<Vec<FrontendManifestFileEntry>, String> {
    if entries.is_empty() || entries.len() > FRONTEND_ARCHIVE_MAX_FILES {
        return Err("Frontend manifest file count exceeds release limits".to_owned());
    }
    let mut by_path: BTreeMap<String, FrontendManifestFileEntry> = BTreeMap::new();
    let mut size_by_blob: BTreeMap<String, u64> = BTreeMap::new();
    let mut total_bytes: u64 = 0;

    for entry in entries {
        assert_frontend_archive_path(&entry.path)?;
        if by_path.contains_key(&entry.path) {
            return Err(format!(
                "Frontend manifest contains duplicate path: {}",
                entry.path
            ));
        }
        if !is_lower_hex_sha256(&entry.sha256) {
            return Err(format!(
                "Frontend manifest entry has invalid SHA-256: {}",
                entry.path
            ));
        }
        if entry.size > FRONTEND_BLOB_MAX_BYTES {
            return Err(format!(
                "Frontend manifest entry has invalid size: {}",
                entry.path
            ));
        }
        if let Some(prev_size) = size_by_blob.get(&entry.sha256) {
            if *prev_size != entry.size {
                return Err(format!(
                    "Frontend manifest has conflicting sizes for blob {}",
                    entry.sha256
                ));
            }
        } else {
            size_by_blob.insert(entry.sha256.clone(), entry.size);
        }
        total_bytes = total_bytes
            .checked_add(entry.size)
            .ok_or_else(|| "Frontend manifest exceeds source byte limits".to_owned())?;
        if total_bytes > FRONTEND_ARCHIVE_MAX_SOURCE_BYTES {
            return Err("Frontend manifest exceeds source byte limits".to_owned());
        }
        by_path.insert(entry.path.clone(), entry.clone());
    }

    if !by_path.contains_key("index.html") {
        return Err("Frontend release manifest must contain index.html".to_owned());
    }

    for path in by_path.keys() {
        let mut segments: Vec<&str> = path.split('/').collect();
        segments.pop();
        while !segments.is_empty() {
            let prefix = segments.join("/");
            if by_path.contains_key(&prefix) {
                return Err("Frontend manifest contains conflicting paths".to_owned());
            }
            segments.pop();
        }
    }

    Ok(by_path.into_values().collect())
}

/// ASCII primary collation weights matching JavaScript `String.prototype.localeCompare`
/// under the default ICU `en-US` collation used by the CLI when it computes a
/// frontend manifest tree digest. Punctuation sorts before digits, then letters
/// case-insensitively; case is a tertiary tie-break (`a` < `A`).
fn js_locale_primary_weight(ch: char) -> u32 {
    const PUNCTUATION: &str = " _-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$";
    if let Some(pos) = PUNCTUATION.find(ch) {
        return pos as u32;
    }
    if ch.is_ascii_digit() {
        return 100 + u32::from(ch as u8 - b'0');
    }
    if ch.is_ascii_alphabetic() {
        return 200 + u32::from(ch.to_ascii_lowercase() as u8 - b'a');
    }
    10_000 + ch as u32
}

fn js_locale_tertiary_weight(ch: char) -> u32 {
    if ch.is_ascii_uppercase() {
        1
    } else {
        0
    }
}

pub fn js_locale_compare_paths(a: &str, b: &str) -> std::cmp::Ordering {
    let a_primary: Vec<u32> = a.chars().map(js_locale_primary_weight).collect();
    let b_primary: Vec<u32> = b.chars().map(js_locale_primary_weight).collect();
    match a_primary.cmp(&b_primary) {
        std::cmp::Ordering::Equal => {}
        order => return order,
    }
    let a_tertiary: Vec<u32> = a.chars().map(js_locale_tertiary_weight).collect();
    let b_tertiary: Vec<u32> = b.chars().map(js_locale_tertiary_weight).collect();
    match a_tertiary.cmp(&b_tertiary) {
        std::cmp::Ordering::Equal => a.cmp(b),
        order => order,
    }
}

pub fn compute_frontend_tree_sha256(
    entries: &[FrontendManifestFileEntry],
) -> Result<String, String> {
    let mut sorted = entries.to_vec();
    sorted.sort_by(|a, b| js_locale_compare_paths(&a.path, &b.path));
    let mut hasher = Sha256::new();
    for file in &sorted {
        let path_bytes = file.path.as_bytes();
        let path_len = u32::try_from(path_bytes.len())
            .map_err(|_| "Frontend path exceeds u32 length".to_owned())?;
        let raw_sha = hex::decode(&file.sha256)
            .map_err(|_| format!("Invalid hex SHA-256 on {}", file.path))?;
        hasher.update(path_len.to_be_bytes());
        hasher.update(file.size.to_be_bytes());
        hasher.update(path_bytes);
        hasher.update(&raw_sha);
    }
    Ok(hex::encode(hasher.finalize()))
}

struct BoundedReader<R> {
    inner: R,
    limit: u64,
    read_so_far: u64,
}

impl<R: Read> BoundedReader<R> {
    fn new(inner: R, limit: u64) -> Self {
        Self {
            inner,
            limit,
            read_so_far: 0,
        }
    }
}

impl<R: Read> Read for BoundedReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.inner.read(buf)?;
        self.read_so_far = self.read_so_far.saturating_add(n as u64);
        if self.read_so_far > self.limit {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Frontend archive exceeds byte limits",
            ));
        }
        Ok(n)
    }
}

fn parse_octal(field: &[u8]) -> Result<u64, String> {
    if !field.is_empty() && (field[0] & 0x80) != 0 {
        // Base-256 GNU binary size encoding (positive values only)
        if (field[0] & 0x40) != 0 {
            return Err("Negative tar binary numeric field".to_owned());
        }
        let mut val: u64 = u64::from(field[0] & 0x7f);
        for &b in &field[1..] {
            val = val
                .checked_shl(8)
                .and_then(|v| v.checked_add(u64::from(b)))
                .ok_or_else(|| "Tar numeric field overflow".to_owned())?;
        }
        return Ok(val);
    }
    let trimmed = field
        .iter()
        .copied()
        .take_while(|&b| b != 0)
        .collect::<Vec<u8>>();
    let s = std::str::from_utf8(&trimmed)
        .map_err(|_| "Invalid UTF-8 in tar octal field".to_owned())?
        .trim();
    if s.is_empty() {
        return Ok(0);
    }
    u64::from_str_radix(s, 8).map_err(|_| format!("Invalid tar octal field '{s}'"))
}

fn verify_tar_checksum(block: &[u8; 512]) -> Result<(), String> {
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
        Err("Invalid tar header checksum".to_owned())
    }
}

fn cstr_field(bytes: &[u8]) -> Result<String, String> {
    let end = bytes.iter().position(|&b| b == 0).unwrap_or(bytes.len());
    std::str::from_utf8(&bytes[..end])
        .map(|s| s.to_owned())
        .map_err(|_| "Invalid UTF-8 in tar header string".to_owned())
}

struct PaxHeaderOverrides {
    path: Option<String>,
    size: Option<u64>,
    linkpath: Option<String>,
}

fn parse_pax_records(data: &[u8]) -> Result<PaxHeaderOverrides, String> {
    let mut pos = 0usize;
    let mut pax_path = None;
    let mut pax_size = None;
    let mut pax_linkpath = None;
    while pos < data.len() {
        let rest = &data[pos..];
        let space_idx = rest
            .iter()
            .position(|&b| b == b' ')
            .ok_or_else(|| "Malformed PAX header length".to_owned())?;
        let len_str = std::str::from_utf8(&rest[..space_idx])
            .map_err(|_| "Invalid PAX length UTF-8".to_owned())?;
        let rec_len: usize = len_str
            .parse()
            .map_err(|_| "Invalid PAX length integer".to_owned())?;
        if rec_len <= space_idx + 1 || pos + rec_len > data.len() {
            return Err("PAX record out of bounds".to_owned());
        }
        let record = &rest[space_idx + 1..rec_len];
        let trimmed = record.strip_suffix(b"\n").unwrap_or(record);
        let eq_idx = trimmed
            .iter()
            .position(|&b| b == b'=')
            .ok_or_else(|| "Malformed PAX key=value".to_owned())?;
        let key = std::str::from_utf8(&trimmed[..eq_idx])
            .map_err(|_| "Invalid PAX key UTF-8".to_owned())?;
        let val = std::str::from_utf8(&trimmed[eq_idx + 1..])
            .map_err(|_| "Invalid PAX value UTF-8".to_owned())?;
        match key {
            "path" => pax_path = Some(val.to_owned()),
            "linkpath" => pax_linkpath = Some(val.to_owned()),
            "size" => {
                let parsed: u64 = val
                    .parse()
                    .map_err(|_| "Invalid PAX size value".to_owned())?;
                pax_size = Some(parsed);
            }
            _ => {}
        }
        pos += rec_len;
    }
    Ok(PaxHeaderOverrides {
        path: pax_path,
        size: pax_size,
        linkpath: pax_linkpath,
    })
}

fn read_exact_or_eof<R: Read>(reader: &mut R, buf: &mut [u8]) -> Result<bool, String> {
    let mut offset = 0;
    while offset < buf.len() {
        match reader.read(&mut buf[offset..]) {
            Ok(0) => {
                if offset == 0 {
                    return Ok(false);
                }
                return Err("Frontend archive is truncated".to_owned());
            }
            Ok(n) => offset += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e.to_string()),
        }
    }
    Ok(true)
}

fn discard_padding<R: Read>(reader: &mut R, size: u64) -> Result<(), String> {
    let rem = (size % 512) as usize;
    if rem == 0 {
        return Ok(());
    }
    let pad_len = 512 - rem;
    let mut pad = [0u8; 512];
    if !read_exact_or_eof(reader, &mut pad[..pad_len])? {
        return Err("Frontend archive entry padding is truncated".to_owned());
    }
    Ok(())
}

/// Verifies a `.tar.zst` byte stream and optionally extracts verified regular files into `output_dir`.
pub fn verify_and_extract_tar_zst<R: Read>(
    source: R,
    output_dir: Option<&Path>,
) -> Result<Vec<VerifiedTarEntry>, String> {
    let bounded_compressed = BoundedReader::new(source, FRONTEND_ARCHIVE_MAX_BYTES);
    let mut zstd_decoder = zstd::stream::read::Decoder::new(bounded_compressed)
        .map_err(|e| format!("Invalid zstd stream: {e}"))?;
    let _ = zstd_decoder.window_log_max(27);
    let mut tar_reader = BoundedReader::new(zstd_decoder, FRONTEND_ARCHIVE_MAX_TAR_BYTES);

    let mut entries = Vec::new();
    let mut paths = BTreeSet::new();
    let mut ancestors = BTreeSet::new();
    let mut total_source_bytes: u64 = 0;

    let mut pending_pax_path: Option<String> = None;
    let mut pending_pax_size: Option<u64> = None;
    let mut pending_pax_link: Option<String> = None;
    let mut pending_gnu_long_name: Option<String> = None;

    let mut header = [0u8; 512];
    let mut reached_eof_blocks = false;
    while read_exact_or_eof(&mut tar_reader, &mut header)? {
        if header.iter().all(|&b| b == 0) {
            reached_eof_blocks = true;
            // Consume remaining zero blocks to detect trailing corruption or decompression bombs
            let mut buf = [0u8; 4096];
            loop {
                match tar_reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        if buf[..n].iter().any(|&b| b != 0) {
                            return Err("Trailing non-zero data after tar EOF marker".to_owned());
                        }
                    }
                    Err(e) => return Err(e.to_string()),
                }
            }
            break;
        }
        verify_tar_checksum(&header)?;
        let typeflag = header[156];
        let raw_size = parse_octal(&header[124..136])?;

        if typeflag == b'x' {
            if raw_size > 64 * 1024 {
                return Err("PAX extended header exceeds 64 KiB".to_owned());
            }
            let mut pax_buf = vec![0u8; raw_size as usize];
            if !read_exact_or_eof(&mut tar_reader, &mut pax_buf)? {
                return Err("Truncated PAX extended header".to_owned());
            }
            discard_padding(&mut tar_reader, raw_size)?;
            let pax = parse_pax_records(&pax_buf)?;
            pending_pax_path = pax.path;
            pending_pax_size = pax.size;
            pending_pax_link = pax.linkpath;
            continue;
        }

        // PAX 全局扩展头（'g'）：bsdtar / GNU tar --format=pax 会产生；内容不影响单条目，读取后丢弃。
        if typeflag == b'g' {
            if raw_size > 64 * 1024 {
                return Err("PAX global header exceeds 64 KiB".to_owned());
            }
            let mut global_buf = vec![0u8; raw_size as usize];
            if !read_exact_or_eof(&mut tar_reader, &mut global_buf)? {
                return Err("Truncated PAX global header".to_owned());
            }
            discard_padding(&mut tar_reader, raw_size)?;
            parse_pax_records(&global_buf)?;
            continue;
        }

        if typeflag == b'L' {
            if raw_size == 0 || raw_size > 8192 {
                return Err("GNU LongLink header size invalid".to_owned());
            }
            let mut name_buf = vec![0u8; raw_size as usize];
            if !read_exact_or_eof(&mut tar_reader, &mut name_buf)? {
                return Err("Truncated GNU LongLink payload".to_owned());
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

        // 目录条目（'5'）：合法 tar 工具会写出；仅校验路径与大小后跳过，不落盘也不计入文件清单。
        if typeflag == b'5' {
            if size != 0 || !linkname.is_empty() {
                return Err("Frontend archive directory entry must be empty".to_owned());
            }
            let dir_name = name.trim_end_matches('/');
            if !dir_name.is_empty() && dir_name != "." {
                assert_frontend_archive_path(dir_name.trim_start_matches("./"))?;
            }
            continue;
        }
        let name = name.strip_prefix("./").map(str::to_owned).unwrap_or(name);
        assert_frontend_archive_path(&name)?;
        if !(typeflag == 0 || typeflag == b'0') || !linkname.is_empty() {
            return Err("Frontend archive contains a non-regular file".to_owned());
        }
        if paths.contains(&name) {
            return Err("Frontend archive contains duplicate paths".to_owned());
        }
        total_source_bytes = total_source_bytes
            .checked_add(size)
            .ok_or_else(|| "Frontend archive exceeds release limits".to_owned())?;
        if paths.len() >= FRONTEND_ARCHIVE_MAX_FILES
            || total_source_bytes > FRONTEND_ARCHIVE_MAX_SOURCE_BYTES
        {
            return Err("Frontend archive exceeds release limits".to_owned());
        }
        if ancestors.contains(&name) {
            return Err("Frontend archive contains conflicting paths".to_owned());
        }
        let mut segments: Vec<&str> = name.split('/').collect();
        segments.pop();
        while !segments.is_empty() {
            let anc = segments.join("/");
            if paths.contains(&anc) {
                return Err("Frontend archive contains conflicting paths".to_owned());
            }
            ancestors.insert(anc);
            segments.pop();
        }
        paths.insert(name.clone());

        let mut out_file = if let Some(root) = output_dir {
            let full_path = root.join(&name);
            if let Some(parent) = full_path.parent() {
                fs::create_dir_all(parent).map_err(|e| format!("mkdir failed: {e}"))?;
                fs::set_permissions(parent, fs::Permissions::from_mode(0o700))
                    .map_err(|e| format!("chmod failed: {e}"))?;
            }
            Some(
                OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .mode(0o600)
                    .custom_flags(libc::O_NOFOLLOW)
                    .open(&full_path)
                    .map_err(|e| format!("open extracted file failed: {e}"))?,
            )
        } else {
            None
        };

        let mut hasher = Sha256::new();
        let mut remaining = size;
        let mut chunk = [0u8; 64 * 1024];
        while remaining > 0 {
            let to_read = (remaining as usize).min(chunk.len());
            if !read_exact_or_eof(&mut tar_reader, &mut chunk[..to_read])? {
                return Err("Frontend archive entry is truncated".to_owned());
            }
            hasher.update(&chunk[..to_read]);
            if let Some(ref mut f) = out_file {
                f.write_all(&chunk[..to_read])
                    .map_err(|e| format!("write extracted file failed: {e}"))?;
            }
            remaining -= to_read as u64;
        }
        if let Some(f) = out_file {
            f.sync_all()
                .map_err(|e| format!("fsync extracted file failed: {e}"))?;
        }
        discard_padding(&mut tar_reader, size)?;

        entries.push(VerifiedTarEntry {
            path: name,
            size,
            sha256: hex::encode(hasher.finalize()),
        });
    }

    let _ = reached_eof_blocks;
    if entries.is_empty() {
        return Err("Frontend archive is empty".to_owned());
    }
    if !paths.contains("index.html") {
        return Err("Frontend release archive must contain index.html".to_owned());
    }
    Ok(entries)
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

/// Builds a deterministic `.tar.zst` archive from verified blobs in `blobs_dir`.
pub fn build_deterministic_tar_zst_from_blobs(
    blobs_dir: &Path,
    entries: &[FrontendManifestFileEntry],
) -> Result<Vec<u8>, String> {
    let sorted = validate_frontend_manifest_entries(entries)?;
    let mut encoder = zstd::stream::write::Encoder::new(Vec::new(), 3)
        .map_err(|e| format!("zstd encoder init failed: {e}"))?;

    for entry in &sorted {
        let blob_path = blobs_dir.join(&entry.sha256);
        let meta = fs::symlink_metadata(&blob_path)
            .map_err(|_| format!("Missing uploaded frontend blob {}", entry.sha256))?;
        if !meta.file_type().is_file() || meta.len() != entry.size {
            return Err(format!("Invalid stored frontend blob {}", entry.sha256));
        }

        if entry.path.len() > 100 || entry.size > 0o77_777_777_777 {
            let mut pax_payload = format_pax_record("path", &entry.path);
            if entry.size > 0o77_777_777_777 {
                pax_payload.extend_from_slice(&format_pax_record("size", &entry.size.to_string()));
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

        let hdr = build_ustar_header(&entry.path, b'0', entry.size.min(0o77_777_777_777), 0o644);
        encoder
            .write_all(&hdr)
            .map_err(|e| format!("tar write failed: {e}"))?;

        let mut blob_file = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&blob_path)
            .map_err(|e| format!("open blob failed: {e}"))?;
        let mut hasher = Sha256::new();
        let mut copied: u64 = 0;
        let mut buf = [0u8; 64 * 1024];
        loop {
            let n = blob_file
                .read(&mut buf)
                .map_err(|e| format!("read blob failed: {e}"))?;
            if n == 0 {
                break;
            }
            copied += n as u64;
            hasher.update(&buf[..n]);
            encoder
                .write_all(&buf[..n])
                .map_err(|e| format!("tar write failed: {e}"))?;
        }
        if copied != entry.size || hex::encode(hasher.finalize()) != entry.sha256 {
            return Err("Frontend stored blob digest verification failed".to_owned());
        }
        let rem = (entry.size % 512) as usize;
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

/// Builds a deterministic `.tar.zst` archive directly from in-memory verified `(path, bytes)` entries.
pub fn build_deterministic_tar_zst_from_memory(
    files: &BTreeMap<String, Vec<u8>>,
) -> Result<Vec<u8>, String> {
    if files.is_empty() || files.len() > FRONTEND_ARCHIVE_MAX_FILES {
        return Err("Frontend archive file count exceeds release limits".to_owned());
    }
    let mut source_bytes: u64 = 0;
    for (path, content) in files {
        assert_frontend_archive_path(path)?;
        source_bytes = source_bytes
            .checked_add(content.len() as u64)
            .filter(|&tot| tot <= FRONTEND_ARCHIVE_MAX_SOURCE_BYTES)
            .ok_or_else(|| "Frontend archive exceeds source byte limits".to_owned())?;
        let mut segments: Vec<&str> = path.split('/').collect();
        segments.pop();
        while !segments.is_empty() {
            if files.contains_key(&segments.join("/")) {
                return Err("Frontend archive contains conflicting paths".to_owned());
            }
            segments.pop();
        }
    }

    let mut encoder = zstd::stream::write::Encoder::new(Vec::new(), 3)
        .map_err(|e| format!("zstd encoder init failed: {e}"))?;

    for (path, content) in files {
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
    let compressed = encoder
        .finish()
        .map_err(|e| format!("zstd finish failed: {e}"))?;
    if (compressed.len() as u64) > FRONTEND_ARCHIVE_MAX_BYTES {
        return Err("Frontend compressed archive exceeds release limits".to_owned());
    }
    Ok(compressed)
}

#[cfg(test)]
mod js_locale_collation_tests {
    use super::js_locale_compare_paths;

    #[test]
    fn matches_cli_locale_compare_ordering_for_frontend_paths() {
        let mut paths = vec![
            "assets/foo.js",
            "assets/foo_bar.js",
            "assets/foo-bar.js",
            "assets/foo.bar.js",
            "assets/Foo.js",
            "assets/ETHK-B5-H-10.bcmap",
            "assets/ETHK-B5-H-1MLb5v9x.bcmap",
            "assets/ar-EG-xBxPWalx.js",
            "assets/Adobe-CNS1-UCS2-fO900upv.bcmap",
            ".well-known/model-context.json",
            "index.html",
            "aB",
            "Ab",
            "ab",
            "AB",
        ];
        paths.sort_by(|a, b| js_locale_compare_paths(a, b));
        assert_eq!(
            paths,
            vec![
                ".well-known/model-context.json",
                "ab",
                "aB",
                "Ab",
                "AB",
                "assets/Adobe-CNS1-UCS2-fO900upv.bcmap",
                "assets/ar-EG-xBxPWalx.js",
                "assets/ETHK-B5-H-10.bcmap",
                "assets/ETHK-B5-H-1MLb5v9x.bcmap",
                "assets/foo_bar.js",
                "assets/foo-bar.js",
                "assets/foo.bar.js",
                "assets/foo.js",
                "assets/Foo.js",
                "index.html",
            ]
        );
    }
}

#[cfg(test)]
mod standard_tar_tool_compat_tests {
    use super::{build_ustar_header, format_pax_record, verify_and_extract_tar_zst};

    fn padded(data: &[u8]) -> Vec<u8> {
        let mut out = data.to_vec();
        out.resize(data.len().div_ceil(512) * 512, 0);
        out
    }

    /// 标准 tar 工具会写 PAX 全局头（'g'）与目录条目（'5'），二者都必须被接受而非判为 non-regular。
    #[test]
    fn accepts_pax_global_header_and_directory_entries() {
        let mut tar = Vec::new();
        let global = format_pax_record("comment", "made-by-bsdtar");
        tar.extend_from_slice(&build_ustar_header(
            "pax_global_header",
            b'g',
            global.len() as u64,
            0o644,
        ));
        tar.extend_from_slice(&padded(&global));
        tar.extend_from_slice(&build_ustar_header("assets/", b'5', 0, 0o755));
        let body = b"<html></html>";
        tar.extend_from_slice(&build_ustar_header(
            "index.html",
            b'0',
            body.len() as u64,
            0o644,
        ));
        tar.extend_from_slice(&padded(body));
        tar.extend_from_slice(&[0u8; 1024]);
        let compressed = zstd::stream::encode_all(&tar[..], 3).expect("zstd encode");
        let entries = verify_and_extract_tar_zst(&compressed[..], None).expect("tar accepted");
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].path, "index.html");
    }
}
