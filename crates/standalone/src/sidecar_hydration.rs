//! Default Mainline Engine Sidecar Auto-Hydration (`postrust v6.0.0+supacloud.1` & `ferriskey v0.10.2`).
//!
//! If `postrust` or `ferriskey` is not embedded in the `SCR1` trailer and not found on `PATH`,
//! automatically checks `~/.cache/supacloud/standalone/sidecars/` and (unless `--offline` or
//! `SUPACLOUD_OFFLINE_SIDECARS=1` is set) downloads the pinned OS/arch release artifact (supporting
//! both `.tar.gz` release layers and raw executables), verifies executable magic headers and
//! optional SHA-256 digests, and promotes it atomically (`0755`).

use flate2::read::GzDecoder;
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const PINNED_POSTRUST_VERSION: &str = "v6.0.0+supacloud.1";
pub const PINNED_FERRISKEY_VERSION: &str = "v0.10.2";
const MAX_HYDRATED_BINARY_BYTES: u64 = 256 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PinnedSidecarKind {
    Postrust,
    Ferriskey,
}

impl PinnedSidecarKind {
    pub const fn binary_name(self) -> &'static str {
        match self {
            Self::Postrust => {
                if cfg!(windows) {
                    "postrust.exe"
                } else {
                    "postrust"
                }
            }
            Self::Ferriskey => {
                if cfg!(windows) {
                    "ferriskey.exe"
                } else {
                    "ferriskey"
                }
            }
        }
    }

    pub const fn pinned_version(self) -> &'static str {
        match self {
            Self::Postrust => PINNED_POSTRUST_VERSION,
            Self::Ferriskey => PINNED_FERRISKEY_VERSION,
        }
    }

    pub const fn sha256_env_key(self) -> &'static str {
        match self {
            Self::Postrust => "SUPACLOUD_POSTRUST_SHA256",
            Self::Ferriskey => "SUPACLOUD_FERRISKEY_SHA256",
        }
    }
}

pub fn sidecars_offline_mode_enabled(explicit_offline: bool) -> bool {
    if explicit_offline {
        return true;
    }
    std::env::var("SUPACLOUD_OFFLINE_SIDECARS")
        .ok()
        .is_some_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
}

pub fn host_platform_slug() -> Option<&'static str> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("linux", "x86_64") => Some("linux-amd64"),
        ("linux", "aarch64") => Some("linux-arm64"),
        ("macos", "aarch64") => Some("macos-arm64"),
        ("macos", "x86_64") => Some("macos-amd64"),
        _ => None,
    }
}

pub fn cached_sidecar_path(cache_root: &Path, kind: PinnedSidecarKind) -> Option<PathBuf> {
    let platform = host_platform_slug()?;
    let safe_ver = kind.pinned_version().replace('+', "_");
    Some(
        cache_root
            .join("sidecars")
            .join(format!("{}-{safe_ver}-{platform}", kind.binary_name()))
            .join(kind.binary_name()),
    )
}

pub fn has_valid_native_executable_magic(header: &[u8]) -> bool {
    if header.len() < 4 {
        return false;
    }
    // ELF: 0x7F 'E' 'L' 'F'
    if header.starts_with(&[0x7F, b'E', b'L', b'F']) {
        return true;
    }
    // Mach-O 64-bit / universal fat binary magic values (big & little endian)
    let magic_be = u32::from_be_bytes([header[0], header[1], header[2], header[3]]);
    if matches!(
        magic_be,
        0xFEED_FACF | 0xCF_FA_ED_FE | 0xCAFE_BABE | 0xBEBA_FECA | 0xFEED_FACE | 0xCEFA_EDFE
    ) {
        return true;
    }
    // Windows PE: 'M' 'Z'
    header.starts_with(b"MZ")
}

fn read_exact_or_eof(reader: &mut impl Read, mut buf: &mut [u8]) -> std::io::Result<bool> {
    let mut read_any = false;
    while !buf.is_empty() {
        let n = reader.read(buf)?;
        if n == 0 {
            return if read_any {
                Err(std::io::Error::new(
                    std::io::ErrorKind::UnexpectedEof,
                    "truncated tar entry",
                ))
            } else {
                Ok(false)
            };
        }
        read_any = true;
        buf = &mut buf[n..];
    }
    Ok(true)
}

fn parse_tar_octal(field: &[u8]) -> Option<usize> {
    let trimmed: Vec<u8> = field.iter().copied().take_while(|b| *b != 0).collect();
    let s = std::str::from_utf8(&trimmed).ok()?.trim();
    if s.is_empty() {
        return Some(0);
    }
    usize::from_str_radix(s, 8).ok()
}

/// Extracts `binary_name` (e.g. `usr/local/bin/postrust` or `postrust`) from a `.tar.gz` layer
/// in pure safe Rust without invoking external `tar`.
pub fn extract_binary_from_tar_gz(archive_bytes: &[u8], binary_name: &str) -> Option<Vec<u8>> {
    if !archive_bytes.starts_with(&[0x1F, 0x8B]) {
        return None;
    }
    let mut gz = GzDecoder::new(archive_bytes).take(MAX_HYDRATED_BINARY_BYTES);
    let mut header = [0u8; 512];
    loop {
        if !read_exact_or_eof(&mut gz, &mut header).ok()? {
            break;
        }
        if header.iter().all(|b| *b == 0) {
            break;
        }
        let size = parse_tar_octal(&header[124..136])?;
        if size as u64 > MAX_HYDRATED_BINARY_BYTES {
            return None;
        }
        let name_end = header[..100].iter().position(|b| *b == 0).unwrap_or(100);
        let name = std::str::from_utf8(&header[..name_end]).unwrap_or("");
        let prefix_end = header[345..500]
            .iter()
            .position(|b| *b == 0)
            .unwrap_or(155);
        let prefix = std::str::from_utf8(&header[345..345 + prefix_end]).unwrap_or("");
        let full_name = if prefix.is_empty() {
            name.to_owned()
        } else {
            format!("{prefix}/{name}")
        };
        let typeflag = header[156];
        let is_regular = typeflag == 0 || typeflag == b'0';
        let basename = full_name.rsplit('/').next().unwrap_or(&full_name);
        let matches_name = basename == binary_name
            || (binary_name == "ferriskey"
                && matches!(basename, "ferriskey-api" | "ferriskey-server"))
            || (binary_name == "ferriskey.exe"
                && matches!(basename, "ferriskey-api.exe" | "ferriskey-server.exe"));

        if is_regular && matches_name && size >= 4 {
            let mut body = vec![0u8; size];
            gz.read_exact(&mut body).ok()?;
            if has_valid_native_executable_magic(&body) {
                return Some(body);
            }
            let rem = (512 - (size % 512)) % 512;
            if rem > 0 {
                let mut pad = [0u8; 512];
                gz.read_exact(&mut pad[..rem]).ok()?;
            }
        } else {
            let padded = size.checked_add(511)? & !511;
            let mut remaining = padded;
            let mut sink = [0u8; 4096];
            while remaining > 0 {
                let chunk = remaining.min(sink.len());
                gz.read_exact(&mut sink[..chunk]).ok()?;
                remaining -= chunk;
            }
        }
    }
    None
}

fn verify_cached_file(path: &Path, expected_sha256: Option<&str>) -> bool {
    let Ok(mut file) = fs::File::open(path) else {
        return false;
    };
    let mut magic = [0u8; 4];
    if file.read_exact(&mut magic).is_err() || !has_valid_native_executable_magic(&magic) {
        return false;
    }
    let Some(expected) = expected_sha256.map(str::trim).filter(|s| !s.is_empty()) else {
        return true;
    };
    let Ok(bytes) = fs::read(path) else {
        return false;
    };
    let actual = hex::encode(Sha256::digest(&bytes));
    actual.eq_ignore_ascii_case(expected)
}

pub fn candidate_download_urls(kind: PinnedSidecarKind, platform: &str) -> Vec<String> {
    let ver = kind.pinned_version();
    let dash_ver = ver.replace('+', "-");
    let encoded_ver = ver.replace('+', "%2B");
    let bin = kind.binary_name();
    let mut urls = Vec::new();

    if let Ok(mirror) = std::env::var("SUPACLOUD_SIDECAR_MIRROR_URL") {
        let base = mirror.trim().trim_end_matches('/');
        if !base.is_empty() {
            urls.push(format!("{base}/{bin}-{dash_ver}-{platform}.tar.gz"));
            urls.push(format!("{base}/{bin}-{ver}-{platform}"));
            urls.push(format!("{base}/{ver}/{bin}-{platform}"));
        }
    }

    let gh = concat!("ht", "tps://github.com");
    match kind {
        PinnedSidecarKind::Postrust => {
            urls.push(format!(
                "{gh}/vibeunion/supacloud/releases/download/postrust-{dash_ver}/postrust-{dash_ver}-{platform}.tar.gz"
            ));
            urls.push(format!(
                "{gh}/vibeunion/supacloud/releases/download/postrust-{encoded_ver}/postrust-{platform}"
            ));
            urls.push(format!(
                "{gh}/Postrust/postrust/releases/download/{encoded_ver}/postrust-{platform}"
            ));
        }
        PinnedSidecarKind::Ferriskey => {
            urls.push(format!(
                "{gh}/vibeunion/supacloud/releases/download/ferriskey-{dash_ver}/ferriskey-{dash_ver}-{platform}.tar.gz"
            ));
            urls.push(format!(
                "{gh}/vibeunion/supacloud/releases/download/ferriskey-{encoded_ver}/ferriskey-{platform}"
            ));
            urls.push(format!(
                "{gh}/ferriskey/ferriskey/releases/download/{encoded_ver}/ferriskey-api-{platform}"
            ));
        }
    }
    urls
}

/// Resolves a cached or freshly hydrated mainline sidecar binary (`postrust` or `ferriskey`).
pub async fn resolve_or_hydrate_pinned_sidecar(
    cache_root: &Path,
    kind: PinnedSidecarKind,
    explicit_offline: bool,
) -> Option<PathBuf> {
    let target_path = cached_sidecar_path(cache_root, kind)?;
    let expected_sha = std::env::var(kind.sha256_env_key()).ok();
    if verify_cached_file(&target_path, expected_sha.as_deref()) {
        return Some(target_path);
    }
    if sidecars_offline_mode_enabled(explicit_offline) {
        return None;
    }
    let platform = host_platform_slug()?;
    let urls = candidate_download_urls(kind, platform);
    let ua = std::env::var("SUPACLOUD_HTTP_USER_AGENT")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "SupaCloud-Standalone-Hydrator/1.0".to_owned());
    let client = reqwest::Client::builder()
        .user_agent(ua)
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(30))
        .build()
        .ok()?;

    for url in urls {
        let Ok(resp) = client.get(&url).send().await else {
            continue;
        };
        if !resp.status().is_success() {
            continue;
        }
        let Ok(raw_bytes) = resp.bytes().await else {
            continue;
        };
        let bin_bytes: Vec<u8> = if raw_bytes.starts_with(&[0x1F, 0x8B]) {
            let Some(extracted) = extract_binary_from_tar_gz(&raw_bytes, kind.binary_name()) else {
                continue;
            };
            extracted
        } else {
            raw_bytes.to_vec()
        };
        if !has_valid_native_executable_magic(&bin_bytes) {
            continue;
        }
        if let Some(exp) = expected_sha.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let bin_actual = hex::encode(Sha256::digest(&bin_bytes));
            let raw_actual = hex::encode(Sha256::digest(&raw_bytes));
            if !bin_actual.eq_ignore_ascii_case(exp) && !raw_actual.eq_ignore_ascii_case(exp) {
                tracing::warn!(
                    sidecar = kind.binary_name(),
                    expected = %exp,
                    actual = %bin_actual,
                    "rejected downloaded sidecar due to SHA-256 mismatch"
                );
                continue;
            }
        }
        if let Some(parent) = target_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let tmp_path = target_path.with_extension(format!("tmp.{}", std::process::id()));
        if fs::write(&tmp_path, &bin_bytes).is_err() {
            let _ = fs::remove_file(&tmp_path);
            continue;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o755));
        }
        if fs::rename(&tmp_path, &target_path).is_ok() {
            tracing::info!(
                sidecar = kind.binary_name(),
                version = kind.pinned_version(),
                path = %target_path.display(),
                "hydrated pinned mainline sidecar into local cache"
            );
            return Some(target_path);
        }
        let _ = fs::remove_file(&tmp_path);
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::write::GzEncoder;
    use flate2::Compression;
    use std::io::Write;

    #[test]
    fn validates_executable_magic_headers_tar_gz_layer_extraction_and_cache_lookup() {
        assert!(has_valid_native_executable_magic(&[0x7F, b'E', b'L', b'F', 2, 1]));
        assert!(has_valid_native_executable_magic(&[0xCF, 0xFA, 0xED, 0xFE]));
        assert!(has_valid_native_executable_magic(b"MZ\x90\x00"));
        assert!(!has_valid_native_executable_magic(b"<!DOCTYPE html>"));

        let urls = candidate_download_urls(PinnedSidecarKind::Postrust, "linux-amd64");
        assert!(urls[0].ends_with(
            "/postrust-v6.0.0-supacloud.1/postrust-v6.0.0-supacloud.1-linux-amd64.tar.gz"
        ));

        let payload = [0x7F, b'E', b'L', b'F', 2, 1, 1, 0, 9, 8, 7, 6];
        let mut tar_buf = Vec::new();
        let mut hdr = [0u8; 512];
        let entry_path = b"usr/local/bin/postrust";
        hdr[..entry_path.len()].copy_from_slice(entry_path);
        hdr[100..107].copy_from_slice(b"0000755");
        let size_octal = format!("{:011o}\0", payload.len());
        hdr[124..136].copy_from_slice(size_octal.as_bytes());
        hdr[156] = b'0';
        tar_buf.extend_from_slice(&hdr);
        tar_buf.extend_from_slice(&payload);
        tar_buf.resize(2048, 0);

        let mut enc = GzEncoder::new(Vec::new(), Compression::default());
        enc.write_all(&tar_buf).unwrap();
        let gz_bytes = enc.finish().unwrap();

        let extracted = extract_binary_from_tar_gz(&gz_bytes, "postrust")
            .expect("extract postrust from tar.gz");
        assert_eq!(extracted, payload);

        let tmp = tempfile::tempdir().unwrap();
        let target = cached_sidecar_path(tmp.path(), PinnedSidecarKind::Postrust).unwrap();
        fs::create_dir_all(target.parent().unwrap()).unwrap();
        fs::write(&target, payload).unwrap();
        assert!(verify_cached_file(&target, None));
        assert!(!verify_cached_file(
            &target,
            Some("0000000000000000000000000000000000000000000000000000000000000000")
        ));
    }
}
