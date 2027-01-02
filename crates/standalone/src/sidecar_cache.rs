//! Default `mainline-first` Sidecar Resolver & Atomic SHA-256 Verified Download Cache.
//!
//! Resolves pinned mainline `postrust` (`v6.0.0+supacloud.2`) and `ferriskey` (`v0.10.2`)
//! binaries for bare executables that were not packed with an embedded `SCR1` payload:
//! 1. Explicit CLI flag / env var (`--postrust-bin` / `SUPACLOUD_POSTRUST_BIN`)
//! 2. Embedded `SCR1` runtime bundle
//! 3. Verified local cache (`SUPACLOUD_SIDECAR_CACHE_DIR` or `~/.supacloud/cache/sidecars/<os>-<arch>/`)
//! 4. System `$PATH`
//! 5. Auto-download of pinned release archive (pure-Rust gzip + POSIX tar extractor, SHA-256 checked)
//! 6. Graceful fallback to built-in Rust engine when offline (or hard failure under `strict-parity`)

use crate::embedded_runtime::sha256_hex;
use flate2::read::GzDecoder;
use serde::{Deserialize, Serialize};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;

pub const POSTRUST_PINNED_VERSION: &str = "v6.0.0+supacloud.2";
pub const POSTRUST_RELEASE_TAG: &str = "postrust-v6.0.0-supacloud.2";
pub const POSTRUST_LINUX_AMD64_ASSET: &str = "postrust-v6.0.0-supacloud.2-linux-amd64.tar.gz";
pub const POSTRUST_LINUX_AMD64_LAYER_SHA256: &str =
    "6d4aa82be751530d98f4b14f1f56f051d6453d8c9daf657a05d2614448b73c47";
pub const POSTRUST_LINUX_AMD64_BINARY_SHA256: &str =
    "080b4c9df39fa1f26f367d4fcb7cb528d4b534f07e3d2c56c3a6e703866a896d";
pub const POSTRUST_UNPATCHED_BINARY_SHA256: &str =
    "4bb6634fd745a83bb2138699aef70d70e79f88d65919806f3bd2f50b39e262d9";

pub const FERRISKEY_PINNED_VERSION: &str = "v0.10.2";
const MAX_SIDECAR_ARCHIVE_BYTES: u64 = 160 * 1024 * 1024;
const MAX_SIDECAR_BINARY_BYTES: u64 = 200 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum EnginePolicy {
    MainlineFirst,
    BuiltinOnly,
    StrictParity,
}

impl EnginePolicy {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::MainlineFirst => "mainline-first",
            Self::BuiltinOnly => "builtin-only",
            Self::StrictParity => "strict-parity",
        }
    }

    pub fn parse_str(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "mainline-first" | "mainline" | "auto" => Ok(Self::MainlineFirst),
            "builtin-only" | "builtin" => Ok(Self::BuiltinOnly),
            "strict-parity" | "strict" => Ok(Self::StrictParity),
            other => Err(format!(
                "invalid --engine-policy '{other}' (expected mainline-first, builtin-only, or strict-parity)"
            )),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SidecarSource {
    Explicit,
    Embedded,
    Cached,
    Path,
    AutoDownloaded,
    BuiltinFallback,
}

impl SidecarSource {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Explicit => "explicit",
            Self::Embedded => "embedded",
            Self::Cached => "cached",
            Self::Path => "path",
            Self::AutoDownloaded => "auto-downloaded",
            Self::BuiltinFallback => "builtin-fallback",
        }
    }
}

#[derive(Debug, Clone)]
pub struct ResolvedSidecar {
    pub path: Option<PathBuf>,
    pub source: SidecarSource,
    pub version: String,
    pub fallback_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CachedSidecarManifest {
    name: String,
    version: String,
    binary_sha256: String,
    source_url: String,
}

#[derive(Debug, Clone)]
pub struct SidecarSpec {
    pub name: &'static str,
    pub bin_names: &'static [&'static str],
    pub env_bin_keys: &'static [&'static str],
    pub env_url_key: &'static str,
    pub env_sha_key: &'static str,
    pub env_archive_sha_key: &'static str,
    pub pinned_version: &'static str,
    pub default_url: Option<String>,
    pub default_archive_sha256: Option<&'static str>,
    pub default_binary_sha256: Option<&'static str>,
    pub rejected_binary_sha256: &'static [&'static str],
}

pub fn host_platform_slug() -> String {
    format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH)
}

pub fn default_sidecar_cache_dir(fallback_cache_dir: &Path) -> PathBuf {
    if let Ok(explicit) = std::env::var("SUPACLOUD_SIDECAR_CACHE_DIR") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join(host_platform_slug());
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        let trimmed = home.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed)
                .join(".supacloud")
                .join("cache")
                .join("sidecars")
                .join(host_platform_slug());
        }
    }
    fallback_cache_dir
        .join("sidecars")
        .join(host_platform_slug())
}

pub fn postrust_sidecar_spec() -> SidecarSpec {
    let default_url = if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
        Some(format!(
            "https://github.com/vibeunion/supacloud/releases/download/{POSTRUST_RELEASE_TAG}/{POSTRUST_LINUX_AMD64_ASSET}"
        ))
    } else {
        None
    };
    let (default_archive_sha256, default_binary_sha256) =
        if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
            (
                Some(POSTRUST_LINUX_AMD64_LAYER_SHA256),
                Some(POSTRUST_LINUX_AMD64_BINARY_SHA256),
            )
        } else {
            (None, None)
        };
    SidecarSpec {
        name: "postrust",
        bin_names: &["postrust"],
        env_bin_keys: &["SUPACLOUD_POSTRUST_BIN"],
        env_url_key: "SUPACLOUD_POSTRUST_RELEASE_URL",
        env_sha_key: "SUPACLOUD_POSTRUST_RELEASE_SHA256",
        env_archive_sha_key: "SUPACLOUD_POSTRUST_ARCHIVE_SHA256",
        pinned_version: POSTRUST_PINNED_VERSION,
        default_url,
        default_archive_sha256,
        default_binary_sha256,
        rejected_binary_sha256: &[POSTRUST_UNPATCHED_BINARY_SHA256],
    }
}

pub fn ferriskey_sidecar_spec() -> SidecarSpec {
    let asset = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("linux", "x86_64") => Some("ferriskey-api-linux-amd64.tar.gz"),
        ("linux", "aarch64") => Some("ferriskey-api-linux-arm64.tar.gz"),
        ("macos", "aarch64") => Some("ferriskey-api-macos-arm64.tar.gz"),
        ("macos", "x86_64") => Some("ferriskey-api-macos-amd64.tar.gz"),
        _ => None,
    };
    let default_url = asset.map(|a| {
        format!(
            "https://github.com/ferriskey/ferriskey/releases/download/{FERRISKEY_PINNED_VERSION}/{a}"
        )
    });
    SidecarSpec {
        name: "ferriskey",
        bin_names: &["ferriskey-api", "ferriskey-server", "ferriskey"],
        env_bin_keys: &["SUPACLOUD_FERRISKEY_BIN", "FERRISKEY_BIN"],
        env_url_key: "SUPACLOUD_FERRISKEY_RELEASE_URL",
        env_sha_key: "SUPACLOUD_FERRISKEY_RELEASE_SHA256",
        env_archive_sha_key: "SUPACLOUD_FERRISKEY_ARCHIVE_SHA256",
        pinned_version: FERRISKEY_PINNED_VERSION,
        default_url,
        default_archive_sha256: None,
        default_binary_sha256: None,
        rejected_binary_sha256: &[],
    }
}

fn env_is_truthy(name: &str) -> bool {
    std::env::var(name).ok().is_some_and(|v| {
        matches!(
            v.trim().to_ascii_lowercase().as_str(),
            "1" | "true" | "yes" | "on"
        )
    })
}

fn resolve_fetch_timeout() -> Duration {
    let ms = std::env::var("SUPACLOUD_SIDECAR_FETCH_TIMEOUT_MS")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .filter(|&n| n >= 200)
        .unwrap_or(20_000);
    Duration::from_millis(ms)
}

fn read_cached_sidecar(cache_dir: &Path, spec: &SidecarSpec) -> Option<PathBuf> {
    let slot_dir = cache_dir.join(spec.name).join(spec.pinned_version);
    let manifest_path = slot_dir.join("manifest.json");
    let raw_manifest = fs::read_to_string(&manifest_path).ok()?;
    let manifest: CachedSidecarManifest = serde_json::from_str(&raw_manifest).ok()?;
    if manifest.name != spec.name || manifest.version != spec.pinned_version {
        return None;
    }
    let bin_name = spec.bin_names[0];
    let bin_path = slot_dir.join(if cfg!(windows) {
        format!("{bin_name}.exe")
    } else {
        bin_name.to_owned()
    });
    if !bin_path.is_file() {
        return None;
    }
    let bytes = fs::read(&bin_path).ok()?;
    let actual_sha = sha256_hex(&bytes);
    if !actual_sha.eq_ignore_ascii_case(&manifest.binary_sha256) {
        return None;
    }
    if spec
        .rejected_binary_sha256
        .iter()
        .any(|bad| actual_sha.eq_ignore_ascii_case(bad))
    {
        return None;
    }
    if let Some(exp_bin) = std::env::var(spec.env_sha_key)
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .or_else(|| spec.default_binary_sha256.map(ToOwned::to_owned))
    {
        if !actual_sha.eq_ignore_ascii_case(&exp_bin) {
            return None;
        }
    }
    Some(bin_path)
}

fn find_on_path(bin_names: &[&str]) -> Option<PathBuf> {
    let path_var = std::env::var("PATH").ok()?;
    for dir in std::env::split_paths(&path_var) {
        for name in bin_names {
            let cand = dir.join(if cfg!(windows) {
                format!("{name}.exe")
            } else {
                (*name).to_owned()
            });
            if cand.is_file() {
                return Some(cand);
            }
        }
    }
    None
}

fn parse_octal_field(raw: &[u8]) -> Option<u64> {
    let trimmed = raw
        .iter()
        .copied()
        .take_while(|&b| b != 0)
        .skip_while(|&b| b == b' ')
        .take_while(|&b| b != b' ')
        .collect::<Vec<u8>>();
    if trimmed.is_empty() {
        return Some(0);
    }
    let s = std::str::from_utf8(&trimmed).ok()?;
    u64::from_str_radix(s, 8).ok()
}

fn is_safe_tar_name(name: &str) -> bool {
    if name.is_empty() || name.starts_with('/') || name.contains('\\') {
        return false;
    }
    for comp in Path::new(name).components() {
        match comp {
            Component::Normal(_) | Component::CurDir => {}
            _ => return false,
        }
    }
    true
}

/// Pure-Rust streaming `.tar.gz` extractor selecting the matching sidecar binary entry.
/// Rejects path traversal, symlinks, and oversized payloads.
pub fn extract_binary_from_tar_gz(
    archive_bytes: &[u8],
    candidate_names: &[&str],
) -> Result<Vec<u8>, String> {
    let mut decoder = GzDecoder::new(archive_bytes);
    let mut header = [0u8; 512];
    loop {
        match decoder.read_exact(&mut header) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => break,
            Err(e) => return Err(format!("gzip decode error: {e}")),
        }
        if header.iter().all(|&b| b == 0) {
            break;
        }
        let name_end = header[0..100].iter().position(|&b| b == 0).unwrap_or(100);
        let raw_name = std::str::from_utf8(&header[0..name_end])
            .map_err(|_| "invalid UTF-8 tar entry name".to_owned())?;
        let prefix_end = header[345..500].iter().position(|&b| b == 0).unwrap_or(155);
        let prefix = std::str::from_utf8(&header[345..345 + prefix_end]).unwrap_or("");
        let full_name = if prefix.is_empty() {
            raw_name.to_owned()
        } else {
            format!("{prefix}/{raw_name}")
        };
        if !is_safe_tar_name(&full_name) {
            return Err(format!("unsafe tar entry path '{full_name}'"));
        }
        let typeflag = header[156];
        let size = parse_octal_field(&header[124..136])
            .ok_or_else(|| "invalid tar entry size".to_owned())?;
        if size > MAX_SIDECAR_BINARY_BYTES {
            return Err(format!("tar entry '{full_name}' exceeds size limit"));
        }
        let padded = size.div_ceil(512) * 512;
        let is_regular = typeflag == 0 || typeflag == b'0';
        let file_name = Path::new(&full_name)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("");
        let matches_bin = is_regular
            && candidate_names
                .iter()
                .any(|cand| file_name == *cand || file_name == format!("{cand}.exe"));
        if matches_bin {
            let mut buf = vec![0u8; size as usize];
            decoder
                .read_exact(&mut buf)
                .map_err(|e| format!("failed reading tar member '{full_name}': {e}"))?;
            let skip = padded - size;
            if skip > 0 {
                let mut pad_buf = vec![0u8; skip as usize];
                let _ = decoder.read_exact(&mut pad_buf);
            }
            return Ok(buf);
        }
        let mut remaining = padded;
        let mut sink = [0u8; 8192];
        while remaining > 0 {
            let chunk = (remaining as usize).min(sink.len());
            decoder
                .read_exact(&mut sink[..chunk])
                .map_err(|e| format!("failed skipping tar member '{full_name}': {e}"))?;
            remaining -= chunk as u64;
        }
    }
    Err(format!(
        "archive did not contain any expected binary ({})",
        candidate_names.join(", ")
    ))
}

async fn download_and_cache_sidecar(
    cache_dir: &Path,
    spec: &SidecarSpec,
) -> Result<PathBuf, String> {
    let url = std::env::var(spec.env_url_key)
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .or_else(|| spec.default_url.clone())
        .ok_or_else(|| {
            format!(
                "no pinned download URL configured for {} on {}",
                spec.name,
                host_platform_slug()
            )
        })?;
    let expected_archive_sha = std::env::var(spec.env_archive_sha_key)
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .or_else(|| spec.default_archive_sha256.map(ToOwned::to_owned));
    let expected_bin_sha = std::env::var(spec.env_sha_key)
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .or_else(|| spec.default_binary_sha256.map(ToOwned::to_owned));

    if expected_archive_sha.is_none() && expected_bin_sha.is_none() {
        return Err(format!(
            "refusing unverified download for {} (configure {} or embed via SCR1)",
            spec.name, spec.env_sha_key
        ));
    }

    let timeout = resolve_fetch_timeout();
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(3))
        .timeout(timeout)
        .build()
        .map_err(|e| e.to_string())?;
    let resp = client
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("download failed ({url}): {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("download returned HTTP {} ({url})", resp.status()));
    }
    if let Some(cl) = resp.content_length() {
        if cl > MAX_SIDECAR_ARCHIVE_BYTES {
            return Err("sidecar archive exceeds max allowed size".to_owned());
        }
    }
    let raw_bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("failed reading response body: {e}"))?;
    if (raw_bytes.len() as u64) > MAX_SIDECAR_ARCHIVE_BYTES {
        return Err("sidecar download exceeded max allowed size".to_owned());
    }

    let dl_sha = sha256_hex(&raw_bytes);
    let is_targz =
        url.ends_with(".tar.gz") || url.ends_with(".tgz") || raw_bytes.starts_with(&[0x1f, 0x8b]);

    let binary_bytes = if is_targz {
        if let Some(ref exp_arc) = expected_archive_sha {
            if !dl_sha.eq_ignore_ascii_case(exp_arc) {
                return Err(format!(
                    "{} archive SHA-256 mismatch: expected {exp_arc}, got {dl_sha}",
                    spec.name
                ));
            }
        }
        extract_binary_from_tar_gz(&raw_bytes, spec.bin_names)?
    } else {
        raw_bytes.to_vec()
    };

    let bin_sha = sha256_hex(&binary_bytes);
    if spec
        .rejected_binary_sha256
        .iter()
        .any(|bad| bin_sha.eq_ignore_ascii_case(bad))
    {
        return Err(format!(
            "{} binary matches rejected unpatched SHA-256 {bin_sha}",
            spec.name
        ));
    }
    if let Some(ref exp_bin) = expected_bin_sha {
        if !bin_sha.eq_ignore_ascii_case(exp_bin) {
            return Err(format!(
                "{} binary SHA-256 mismatch: expected {exp_bin}, got {bin_sha}",
                spec.name
            ));
        }
    }

    let slot_dir = cache_dir.join(spec.name).join(spec.pinned_version);
    fs::create_dir_all(&slot_dir).map_err(|e| format!("create cache dir failed: {e}"))?;
    let lock_path = slot_dir.join(".install.lock");
    let _lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(&lock_path)
        .map_err(|e| format!("failed opening sidecar lock: {e}"))?;

    let bin_name = spec.bin_names[0];
    let final_name = if cfg!(windows) {
        format!("{bin_name}.exe")
    } else {
        bin_name.to_owned()
    };
    let final_bin = slot_dir.join(&final_name);
    let tmp_bin = slot_dir.join(format!(".{final_name}.tmp.{}", std::process::id()));
    {
        let mut f = File::create(&tmp_bin).map_err(|e| e.to_string())?;
        f.write_all(&binary_bytes).map_err(|e| e.to_string())?;
        f.flush().map_err(|e| e.to_string())?;
    }
    #[cfg(unix)]
    {
        fs::set_permissions(&tmp_bin, fs::Permissions::from_mode(0o755))
            .map_err(|e| e.to_string())?;
    }
    fs::rename(&tmp_bin, &final_bin).map_err(|e| e.to_string())?;

    let manifest = CachedSidecarManifest {
        name: spec.name.to_owned(),
        version: spec.pinned_version.to_owned(),
        binary_sha256: bin_sha,
        source_url: url,
    };
    let manifest_bytes = serde_json::to_vec_pretty(&manifest).map_err(|e| e.to_string())?;
    let tmp_manifest = slot_dir.join(format!(".manifest.tmp.{}", std::process::id()));
    fs::write(&tmp_manifest, manifest_bytes).map_err(|e| e.to_string())?;
    fs::rename(&tmp_manifest, slot_dir.join("manifest.json")).map_err(|e| e.to_string())?;

    Ok(final_bin)
}

/// Resolves a sidecar binary according to `EnginePolicy` (default `MainlineFirst`).
/// Never fails in `MainlineFirst` mode when offline — records `fallback_reason` instead.
pub async fn resolve_sidecar(
    policy: EnginePolicy,
    spec: &SidecarSpec,
    embedded: Option<PathBuf>,
    explicit: Option<PathBuf>,
    fallback_cache_dir: &Path,
) -> ResolvedSidecar {
    if policy == EnginePolicy::BuiltinOnly {
        return ResolvedSidecar {
            path: None,
            source: SidecarSource::BuiltinFallback,
            version: spec.pinned_version.to_owned(),
            fallback_reason: Some("engine-policy=builtin-only".to_owned()),
        };
    }

    if let Some(p) = explicit.filter(|p| p.is_file()) {
        return ResolvedSidecar {
            path: Some(p),
            source: SidecarSource::Explicit,
            version: spec.pinned_version.to_owned(),
            fallback_reason: None,
        };
    }
    for key in spec.env_bin_keys {
        if let Ok(raw) = std::env::var(key) {
            let p = PathBuf::from(raw.trim());
            if p.is_file() {
                return ResolvedSidecar {
                    path: Some(p),
                    source: SidecarSource::Explicit,
                    version: spec.pinned_version.to_owned(),
                    fallback_reason: None,
                };
            }
        }
    }
    if let Some(p) = embedded.filter(|p| p.is_file()) {
        return ResolvedSidecar {
            path: Some(p),
            source: SidecarSource::Embedded,
            version: spec.pinned_version.to_owned(),
            fallback_reason: None,
        };
    }

    let cache_dir = default_sidecar_cache_dir(fallback_cache_dir);
    if let Some(p) = read_cached_sidecar(&cache_dir, spec) {
        return ResolvedSidecar {
            path: Some(p),
            source: SidecarSource::Cached,
            version: spec.pinned_version.to_owned(),
            fallback_reason: None,
        };
    }

    if let Some(p) = find_on_path(spec.bin_names) {
        return ResolvedSidecar {
            path: Some(p),
            source: SidecarSource::Path,
            version: spec.pinned_version.to_owned(),
            fallback_reason: None,
        };
    }

    if env_is_truthy("SUPACLOUD_OFFLINE") {
        return ResolvedSidecar {
            path: None,
            source: SidecarSource::BuiltinFallback,
            version: spec.pinned_version.to_owned(),
            fallback_reason: Some("SUPACLOUD_OFFLINE=1".to_owned()),
        };
    }

    match download_and_cache_sidecar(&cache_dir, spec).await {
        Ok(p) => ResolvedSidecar {
            path: Some(p),
            source: SidecarSource::AutoDownloaded,
            version: spec.pinned_version.to_owned(),
            fallback_reason: None,
        },
        Err(reason) => ResolvedSidecar {
            path: None,
            source: SidecarSource::BuiltinFallback,
            version: spec.pinned_version.to_owned(),
            fallback_reason: Some(reason),
        },
    }
}

/// Non-downloading inspection variant used by `doctor --json`.
pub fn inspect_sidecar_without_network(
    policy: EnginePolicy,
    spec: &SidecarSpec,
    embedded: Option<PathBuf>,
    explicit: Option<PathBuf>,
    fallback_cache_dir: &Path,
) -> ResolvedSidecar {
    if policy == EnginePolicy::BuiltinOnly {
        return ResolvedSidecar {
            path: None,
            source: SidecarSource::BuiltinFallback,
            version: spec.pinned_version.to_owned(),
            fallback_reason: Some("engine-policy=builtin-only".to_owned()),
        };
    }
    if let Some(p) = explicit.filter(|p| p.is_file()) {
        return ResolvedSidecar {
            path: Some(p),
            source: SidecarSource::Explicit,
            version: spec.pinned_version.to_owned(),
            fallback_reason: None,
        };
    }
    for key in spec.env_bin_keys {
        if let Ok(raw) = std::env::var(key) {
            let p = PathBuf::from(raw.trim());
            if p.is_file() {
                return ResolvedSidecar {
                    path: Some(p),
                    source: SidecarSource::Explicit,
                    version: spec.pinned_version.to_owned(),
                    fallback_reason: None,
                };
            }
        }
    }
    if let Some(p) = embedded.filter(|p| p.is_file()) {
        return ResolvedSidecar {
            path: Some(p),
            source: SidecarSource::Embedded,
            version: spec.pinned_version.to_owned(),
            fallback_reason: None,
        };
    }
    let cache_dir = default_sidecar_cache_dir(fallback_cache_dir);
    if let Some(p) = read_cached_sidecar(&cache_dir, spec) {
        return ResolvedSidecar {
            path: Some(p),
            source: SidecarSource::Cached,
            version: spec.pinned_version.to_owned(),
            fallback_reason: None,
        };
    }
    if let Some(p) = find_on_path(spec.bin_names) {
        return ResolvedSidecar {
            path: Some(p),
            source: SidecarSource::Path,
            version: spec.pinned_version.to_owned(),
            fallback_reason: None,
        };
    }
    ResolvedSidecar {
        path: None,
        source: SidecarSource::BuiltinFallback,
        version: spec.pinned_version.to_owned(),
        fallback_reason: Some(
            "not yet cached (will auto-download on start unless offline)".to_owned(),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{routing::get, Router};
    use flate2::write::GzEncoder;
    use flate2::Compression;

    fn make_tar_gz(entry_name: &str, content: &[u8]) -> Vec<u8> {
        let mut tar = Vec::new();
        let mut hdr = [0u8; 512];
        let name_bytes = entry_name.as_bytes();
        hdr[..name_bytes.len()].copy_from_slice(name_bytes);
        hdr[100..108].copy_from_slice(b"0000755\0");
        hdr[108..116].copy_from_slice(b"0000000\0");
        hdr[116..124].copy_from_slice(b"0000000\0");
        let size_oct = format!("{:011o}\0", content.len());
        hdr[124..136].copy_from_slice(size_oct.as_bytes());
        hdr[156] = b'0';
        hdr[257..263].copy_from_slice(b"ustar\0");
        hdr[263..265].copy_from_slice(b"00");
        hdr[148..156].fill(b' ');
        let sum: u32 = hdr.iter().map(|&b| u32::from(b)).sum();
        let sum_oct = format!("{sum:06o}\0 ");
        hdr[148..156].copy_from_slice(sum_oct.as_bytes());
        tar.extend_from_slice(&hdr);
        tar.extend_from_slice(content);
        let pad = (512 - (content.len() % 512)) % 512;
        tar.resize(tar.len() + pad, 0);
        tar.resize(tar.len() + 1024, 0);
        let mut enc = GzEncoder::new(Vec::new(), Compression::default());
        enc.write_all(&tar).unwrap();
        enc.finish().unwrap()
    }

    #[tokio::test]
    async fn downloads_verifies_sha256_caches_and_rejects_mismatch() {
        let payload = b"#!/bin/sh\necho fake-sidecar\n".to_vec();
        let archive = make_tar_gz("usr/local/bin/postrust", &payload);
        let arc_sha = sha256_hex(&archive);
        let bin_sha = sha256_hex(&payload);
        let arc_clone = archive.clone();

        let app = Router::new().route(
            "/sidecar.tar.gz",
            get(move || {
                let bytes = arc_clone.clone();
                async move { bytes }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let tmp = tempfile::tempdir().unwrap();
        let spec = SidecarSpec {
            name: "test-sidecar",
            bin_names: &["postrust"],
            env_bin_keys: &["SUPACLOUD_TEST_NO_BIN"],
            env_url_key: "SUPACLOUD_TEST_NO_URL",
            env_sha_key: "SUPACLOUD_TEST_NO_SHA",
            env_archive_sha_key: "SUPACLOUD_TEST_NO_ARC_SHA",
            pinned_version: "v6.0.0-test",
            default_url: Some(format!("http://{addr}/sidecar.tar.gz")),
            default_archive_sha256: None,
            default_binary_sha256: None,
            rejected_binary_sha256: &[],
        };
        std::env::set_var("SUPACLOUD_TEST_NO_ARC_SHA", &arc_sha);
        std::env::set_var("SUPACLOUD_TEST_NO_SHA", &bin_sha);

        let dl_path = download_and_cache_sidecar(tmp.path(), &spec)
            .await
            .expect("verified download must succeed");
        assert!(dl_path.is_file());
        assert_eq!(fs::read(&dl_path).unwrap(), payload);

        let cached = read_cached_sidecar(tmp.path(), &spec).expect("cache hit");
        assert_eq!(cached, dl_path);

        // Tampered hash must be rejected
        let tmp_bad = tempfile::tempdir().unwrap();
        std::env::set_var("SUPACLOUD_TEST_NO_SHA", "0".repeat(64));
        assert!(download_and_cache_sidecar(tmp_bad.path(), &spec)
            .await
            .is_err());

        std::env::remove_var("SUPACLOUD_TEST_NO_ARC_SHA");
        std::env::remove_var("SUPACLOUD_TEST_NO_SHA");
        srv.abort();
    }

    #[tokio::test]
    async fn mainline_first_falls_back_cleanly_when_offline() {
        let tmp = tempfile::tempdir().unwrap();
        let spec = SidecarSpec {
            name: "offline-sidecar",
            bin_names: &["definitely-missing-sidecar-bin"],
            env_bin_keys: &["SUPACLOUD_TEST_OFFLINE_BIN"],
            env_url_key: "SUPACLOUD_TEST_OFFLINE_URL",
            env_sha_key: "SUPACLOUD_TEST_OFFLINE_SHA",
            env_archive_sha_key: "SUPACLOUD_TEST_OFFLINE_ARC_SHA",
            pinned_version: "v0.10.2",
            default_url: Some("http://127.0.0.1:1/unreachable.tar.gz".to_owned()),
            default_archive_sha256: None,
            default_binary_sha256: None,
            rejected_binary_sha256: &[],
        };
        std::env::set_var("SUPACLOUD_OFFLINE", "1");
        let resolved =
            resolve_sidecar(EnginePolicy::MainlineFirst, &spec, None, None, tmp.path()).await;
        std::env::remove_var("SUPACLOUD_OFFLINE");
        assert!(resolved.path.is_none());
        assert_eq!(resolved.source, SidecarSource::BuiltinFallback);
        assert_eq!(
            resolved.fallback_reason.as_deref(),
            Some("SUPACLOUD_OFFLINE=1")
        );
    }
}
