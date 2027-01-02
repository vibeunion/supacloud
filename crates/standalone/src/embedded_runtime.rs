//! Self-contained Zstd runtime payload packer & atomic SHA-256 verified extractor (`SCR1`).
//!
//! Solves single-file bundling of:
//! - Compiled BunJS Edge Function + Studio Worker (`supacloud-standalone-worker`),
//! - Embedded `postrust` (`v6.0.0+supacloud.2` `/rest/v1/*` + `/graphql/v1`),
//! - Embedded `gotrue` (`v2.200.0` `/auth/v1/*` full GoTrue sidecar),
//! - Relocatable PostgreSQL 18 (`bin/postgres`, `bin/initdb`, `lib/` with SONAME symlinks,
//!   `share/` with BKI & extensions such as `pgvector`, `pgmq`, `pgcrypto`, `pg_trgm`).
//!
//! Supports two zero-unsafe embedding mechanisms:
//! 1. Compile-time `.rodata` embedding via `SUPACLOUD_EMBED_RUNTIME_BUNDLE` (`build.rs`), which
//!    preserves native Apple Silicon Mach-O `LC_CODE_SIGNATURE` and survives `strip = true`.
//! 2. Post-link binary trailer packing (`supacloud-standalone pack --base-bin ... --out ...`),
//!    which appends `[SCR1 zstd archive][u64 LE len][b"SCSINGLE"]` and re-signs on macOS.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::process::Command;

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;

const SCR1_MAGIC: &[u8; 4] = b"SCR1";
const TRAILER_MAGIC: &[u8; 8] = b"SCSINGLE";
const COMPILE_TIME_BUNDLE: &[u8] =
    include_bytes!(concat!(env!("OUT_DIR"), "/embedded_runtime.scr1"));

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EmbeddedFileEntry {
    pub relative_path: String,
    pub role: String,
    pub executable: bool,
    pub size_bytes: u64,
    pub sha256: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub symlink_target: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EmbeddedRuntimeManifest {
    pub schema: String,
    pub files: Vec<EmbeddedFileEntry>,
}

#[derive(Debug, Clone, Default)]
pub struct PackRuntimeInput {
    pub bun_worker_bin: Option<PathBuf>,
    pub postrust_bin: Option<PathBuf>,
    pub ferriskey_bin: Option<PathBuf>,
    pub gotrue_bin: Option<PathBuf>,
    pub postgres_dir: Option<PathBuf>,
    pub zstd_level: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExtractedRuntimePaths {
    pub bundle_sha256: String,
    pub extract_dir: PathBuf,
    pub bun_worker_bin: Option<PathBuf>,
    pub postrust_bin: Option<PathBuf>,
    pub ferriskey_bin: Option<PathBuf>,
    pub gotrue_bin: Option<PathBuf>,
    pub postgres_dir: Option<PathBuf>,
}

struct RawPackItem {
    relative_path: String,
    role: String,
    executable: bool,
    bytes: Vec<u8>,
    symlink_target: Option<String>,
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn validate_safe_rel_path(rel: &str) -> Result<(), String> {
    if rel.is_empty() || rel.starts_with('/') || rel.contains('\\') {
        return Err(format!("unsafe embedded relative path '{rel}'"));
    }
    for comp in Path::new(rel).components() {
        match comp {
            Component::Normal(seg) if !seg.is_empty() => {}
            _ => return Err(format!("unsafe path traversal in embedded path '{rel}'")),
        }
    }
    Ok(())
}

/// Validates that a relative symlink target does not escape `root_prefix` (`postgres`).
fn validate_confined_symlink_target(entry_rel: &str, link_target: &str) -> Result<(), String> {
    if link_target.is_empty() || link_target.starts_with('/') || link_target.contains('\\') {
        return Err(format!(
            "embedded symlink '{entry_rel}' target '{link_target}' must be relative"
        ));
    }
    let parent = Path::new(entry_rel)
        .parent()
        .unwrap_or_else(|| Path::new(""));
    let mut stack: Vec<String> = parent
        .components()
        .filter_map(|c| match c {
            Component::Normal(s) => Some(s.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect();
    let root_anchor = stack.first().cloned().unwrap_or_default();

    for comp in Path::new(link_target).components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                if stack.len() <= 1 {
                    return Err(format!(
                        "embedded symlink '{entry_rel}' -> '{link_target}' escapes runtime subtree"
                    ));
                }
                stack.pop();
            }
            Component::Normal(seg) if !seg.is_empty() => {
                stack.push(seg.to_string_lossy().into_owned());
            }
            _ => {
                return Err(format!(
                    "invalid embedded symlink target '{link_target}' for '{entry_rel}'"
                ))
            }
        }
    }
    if stack.first().map(String::as_str) != Some(root_anchor.as_str()) {
        return Err(format!(
            "embedded symlink '{entry_rel}' -> '{link_target}' crosses root boundary"
        ));
    }
    Ok(())
}

fn collect_postgres_tree(
    pg_root: &Path,
    cur: &Path,
    entries: &mut Vec<RawPackItem>,
) -> Result<(), String> {
    let canonical_pg_root = fs::canonicalize(pg_root).unwrap_or_else(|_| pg_root.to_path_buf());
    let dir_iter = fs::read_dir(cur).map_err(|e| format!("read_dir {}: {e}", cur.display()))?;
    let mut children: Vec<PathBuf> = dir_iter.flatten().map(|e| e.path()).collect();
    children.sort();
    for path in children {
        let meta = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
        let rel_under_pg = path
            .strip_prefix(pg_root)
            .map_err(|e| e.to_string())?
            .to_string_lossy()
            .replace('\\', "/");
        let rel = format!("postgres/{rel_under_pg}");
        validate_safe_rel_path(&rel)?;

        if meta.file_type().is_symlink() {
            if let Ok(target) = fs::read_link(&path) {
                let target_str = target.to_string_lossy().replace('\\', "/");
                // Preserve clean internal relative SONAME symlinks (e.g. libpq.so.5 -> libpq.so.5.18)
                if validate_confined_symlink_target(&rel, &target_str).is_ok() {
                    if let Ok(resolved) = fs::canonicalize(&path) {
                        if resolved.is_file() && resolved.starts_with(&canonical_pg_root) {
                            entries.push(RawPackItem {
                                relative_path: rel,
                                role: "postgres".to_owned(),
                                executable: false,
                                bytes: Vec::new(),
                                symlink_target: Some(target_str),
                            });
                            continue;
                        }
                    }
                }
                // External symlink pointing to a real shared library file (e.g. Homebrew Cellar dep):
                // inline the target file bytes so the unpacked bundle is 100% standalone!
                if let Ok(deref_meta) = fs::metadata(&path) {
                    if deref_meta.is_file() {
                        let is_exec = rel_under_pg.starts_with("bin/")
                            || rel_under_pg.contains(".so")
                            || rel_under_pg.ends_with(".dylib");
                        let bytes = fs::read(&path).map_err(|e| e.to_string())?;
                        entries.push(RawPackItem {
                            relative_path: rel,
                            role: "postgres".to_owned(),
                            executable: is_exec,
                            bytes,
                            symlink_target: None,
                        });
                    }
                }
            }
            continue;
        }
        if meta.is_dir() {
            collect_postgres_tree(pg_root, &path, entries)?;
        } else if meta.is_file() {
            let is_exec = rel_under_pg.starts_with("bin/")
                || rel_under_pg.contains(".so")
                || rel_under_pg.ends_with(".dylib");
            let bytes = fs::read(&path).map_err(|e| e.to_string())?;
            entries.push(RawPackItem {
                relative_path: rel,
                role: "postgres".to_owned(),
                executable: is_exec,
                bytes,
                symlink_target: None,
            });
        }
    }
    Ok(())
}

/// Lists installed PostgreSQL extension names (`*.control`) under `pg_dir/share`.
pub fn list_postgres_extensions_in_dir(pg_dir: &Path) -> Vec<String> {
    let share = pg_dir.join("share");
    if !share.is_dir() {
        return Vec::new();
    }
    let mut found = BTreeSet::new();
    collect_control_files(&share, &mut found);
    found.into_iter().collect()
}

fn collect_control_files(dir: &Path, out: &mut BTreeSet<String>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for e in entries.flatten() {
        let p = e.path();
        if p.is_dir() {
            collect_control_files(&p, out);
        } else if p.extension().and_then(|s| s.to_str()) == Some("control") {
            if let Some(stem) = p.file_stem().and_then(|s| s.to_str()) {
                out.insert(stem.to_owned());
            }
        }
    }
}

/// Encodes the runtime components into a Zstd-compressed `SCR1` archive.
pub fn build_scr1_bundle(
    input: &PackRuntimeInput,
) -> Result<(Vec<u8>, EmbeddedRuntimeManifest), String> {
    let mut raw_items: Vec<RawPackItem> = Vec::new();

    if let Some(ref worker) = input.bun_worker_bin {
        let bytes = fs::read(worker).map_err(|e| {
            format!(
                "failed to read BunJS worker binary '{}': {e}",
                worker.display()
            )
        })?;
        let bin_name = if cfg!(windows) {
            "bin/supacloud-standalone-worker.exe"
        } else {
            "bin/supacloud-standalone-worker"
        };
        raw_items.push(RawPackItem {
            relative_path: bin_name.to_owned(),
            role: "bun-worker".to_owned(),
            executable: true,
            bytes,
            symlink_target: None,
        });
    }

    if let Some(ref postrust) = input.postrust_bin {
        let bytes = fs::read(postrust).map_err(|e| {
            format!(
                "failed to read postrust binary '{}': {e}",
                postrust.display()
            )
        })?;
        let bin_name = if cfg!(windows) {
            "bin/postrust.exe"
        } else {
            "bin/postrust"
        };
        raw_items.push(RawPackItem {
            relative_path: bin_name.to_owned(),
            role: "postrust".to_owned(),
            executable: true,
            bytes,
            symlink_target: None,
        });
    }

    if let Some(ref ferriskey) = input.ferriskey_bin {
        let bytes = fs::read(ferriskey).map_err(|e| {
            format!(
                "failed to read ferriskey binary '{}': {e}",
                ferriskey.display()
            )
        })?;
        let bin_name = if cfg!(windows) {
            "bin/ferriskey-api.exe"
        } else {
            "bin/ferriskey-api"
        };
        raw_items.push(RawPackItem {
            relative_path: bin_name.to_owned(),
            role: "ferriskey".to_owned(),
            executable: true,
            bytes,
            symlink_target: None,
        });
    }

    if let Some(ref gotrue) = input.gotrue_bin {
        let bytes = fs::read(gotrue)
            .map_err(|e| format!("failed to read gotrue binary '{}': {e}", gotrue.display()))?;
        let bin_name = if cfg!(windows) {
            "bin/gotrue.exe"
        } else {
            "bin/gotrue"
        };
        raw_items.push(RawPackItem {
            relative_path: bin_name.to_owned(),
            role: "gotrue".to_owned(),
            executable: true,
            bytes,
            symlink_target: None,
        });
    }

    if let Some(ref pg_dir) = input.postgres_dir {
        for sub in ["bin", "lib", "share"] {
            let candidate = pg_dir.join(sub);
            if candidate.is_dir() {
                collect_postgres_tree(pg_dir, &candidate, &mut raw_items)?;
            }
        }
    }

    if raw_items.is_empty() {
        return Err(
            "pack requires at least one of --worker-bin, --postrust-bin, --ferriskey-bin, --gotrue-bin, or --postgres-dir"
                .to_owned(),
        );
    }

    let mut manifest_files = Vec::with_capacity(raw_items.len());
    let mut total_payload_bytes = 0usize;
    for item in &raw_items {
        validate_safe_rel_path(&item.relative_path)?;
        if let Some(ref target) = item.symlink_target {
            validate_confined_symlink_target(&item.relative_path, target)?;
        }
        total_payload_bytes += item.bytes.len();
        let sha = match item.symlink_target {
            Some(ref t) => sha256_hex(format!("symlink:{t}").as_bytes()),
            None => sha256_hex(&item.bytes),
        };
        manifest_files.push(EmbeddedFileEntry {
            relative_path: item.relative_path.clone(),
            role: item.role.clone(),
            executable: item.executable,
            size_bytes: item.bytes.len() as u64,
            sha256: sha,
            symlink_target: item.symlink_target.clone(),
        });
    }

    let manifest = EmbeddedRuntimeManifest {
        schema: "supacloud.embedded-runtime.v1".to_owned(),
        files: manifest_files,
    };
    let manifest_bytes = serde_json::to_vec(&manifest).map_err(|e| e.to_string())?;
    let manifest_len = u32::try_from(manifest_bytes.len())
        .map_err(|_| "embedded manifest exceeds u32 capacity".to_owned())?;

    let mut uncompressed = Vec::with_capacity(8 + manifest_bytes.len() + total_payload_bytes);
    uncompressed.extend_from_slice(SCR1_MAGIC);
    uncompressed.extend_from_slice(&manifest_len.to_be_bytes());
    uncompressed.extend_from_slice(&manifest_bytes);
    for item in &raw_items {
        uncompressed.extend_from_slice(&item.bytes);
    }

    let level = if input.zstd_level == 0 {
        3
    } else {
        input.zstd_level
    };
    let compressed = zstd::stream::encode_all(uncompressed.as_slice(), level)
        .map_err(|e| format!("zstd encode failed: {e}"))?;
    Ok((compressed, manifest))
}

/// Appends a `SCR1` Zstd bundle as a self-contained trailer to `base_binary` and writes `out_binary`.
pub fn append_bundle_to_binary(
    base_binary: &Path,
    scr1_bundle: &[u8],
    out_binary: &Path,
) -> Result<String, String> {
    let mut base_bytes = fs::read(base_binary).map_err(|e| {
        format!(
            "failed to read base binary '{}': {e}",
            base_binary.display()
        )
    })?;

    if let Some(clean_len) = find_trailer_payload_bounds(&base_bytes).map(|(start, _)| start) {
        base_bytes.truncate(clean_len);
    }

    if let Some(parent) = out_binary.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }

    let bundle_len = scr1_bundle.len() as u64;
    let mut out = File::create(out_binary)
        .map_err(|e| format!("failed to create '{}': {e}", out_binary.display()))?;
    out.write_all(&base_bytes).map_err(|e| e.to_string())?;
    out.write_all(scr1_bundle).map_err(|e| e.to_string())?;
    out.write_all(&bundle_len.to_le_bytes())
        .map_err(|e| e.to_string())?;
    out.write_all(TRAILER_MAGIC).map_err(|e| e.to_string())?;
    out.flush().map_err(|e| e.to_string())?;
    drop(out);

    #[cfg(unix)]
    {
        fs::set_permissions(out_binary, fs::Permissions::from_mode(0o755))
            .map_err(|e| e.to_string())?;
    }

    if cfg!(target_os = "macos") {
        let _ = Command::new("/usr/bin/codesign")
            .args(["--force", "--sign", "-"])
            .arg(out_binary)
            .output();
    }

    let final_bytes = fs::read(out_binary).map_err(|e| e.to_string())?;
    Ok(sha256_hex(&final_bytes))
}

fn find_trailer_payload_bounds(file_bytes: &[u8]) -> Option<(usize, usize)> {
    if file_bytes.len() < 16 {
        return None;
    }
    let tail_magic = &file_bytes[file_bytes.len() - 8..];
    if tail_magic != TRAILER_MAGIC {
        return None;
    }
    let mut len_buf = [0u8; 8];
    len_buf.copy_from_slice(&file_bytes[file_bytes.len() - 16..file_bytes.len() - 8]);
    let bundle_len = usize::try_from(u64::from_le_bytes(len_buf)).ok()?;
    let footer_start = file_bytes.len() - 16;
    if bundle_len == 0 || bundle_len > footer_start {
        return None;
    }
    let payload_start = footer_start - bundle_len;
    Some((payload_start, footer_start))
}

fn read_trailer_from_current_exe() -> Option<Vec<u8>> {
    let exe = std::env::current_exe().ok()?;
    let mut f = File::open(exe).ok()?;
    let total_len = f.metadata().ok()?.len();
    if total_len < 16 {
        return None;
    }
    f.seek(SeekFrom::End(-16)).ok()?;
    let mut footer = [0u8; 16];
    f.read_exact(&mut footer).ok()?;
    if &footer[8..16] != TRAILER_MAGIC {
        return None;
    }
    let mut len_buf = [0u8; 8];
    len_buf.copy_from_slice(&footer[0..8]);
    let bundle_len = u64::from_le_bytes(len_buf);
    if bundle_len == 0 || bundle_len > total_len - 16 {
        return None;
    }
    let start = total_len - 16 - bundle_len;
    f.seek(SeekFrom::Start(start)).ok()?;
    let mut buf = vec![0u8; usize::try_from(bundle_len).ok()?];
    f.read_exact(&mut buf).ok()?;
    Some(buf)
}

pub fn has_embedded_runtime() -> bool {
    !COMPILE_TIME_BUNDLE.is_empty() || read_trailer_from_current_exe().is_some()
}

/// Extracts and SHA-256-verifies an `SCR1` bundle into `cache_base_dir/<bundle_sha256>`.
pub fn extract_scr1_bundle_to_cache(
    scr1_bytes: &[u8],
    cache_base_dir: &Path,
) -> Result<ExtractedRuntimePaths, String> {
    if scr1_bytes.is_empty() {
        return Err("empty SCR1 runtime bundle".to_owned());
    }
    let bundle_sha256 = sha256_hex(scr1_bytes);
    let target_dir = cache_base_dir.join(&bundle_sha256);
    let manifest_marker = target_dir.join("manifest.json");

    if manifest_marker.is_file() {
        if let Ok(existing) = verify_existing_extraction(&target_dir, &bundle_sha256) {
            return Ok(existing);
        }
        let _ = fs::remove_dir_all(&target_dir);
    }

    fs::create_dir_all(cache_base_dir).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        let _ = fs::set_permissions(cache_base_dir, fs::Permissions::from_mode(0o700));
    }

    let decoded = zstd::stream::decode_all(scr1_bytes)
        .map_err(|e| format!("failed to decompress embedded runtime: {e}"))?;
    if decoded.len() < 8 || &decoded[0..4] != SCR1_MAGIC {
        return Err("invalid SCR1 magic in embedded runtime bundle".to_owned());
    }
    let mut len_bytes = [0u8; 4];
    len_bytes.copy_from_slice(&decoded[4..8]);
    let manifest_len = u32::from_be_bytes(len_bytes) as usize;
    if decoded.len() < 8 + manifest_len {
        return Err("truncated SCR1 manifest in embedded runtime bundle".to_owned());
    }
    let manifest: EmbeddedRuntimeManifest =
        serde_json::from_slice(&decoded[8..8 + manifest_len])
            .map_err(|e| format!("corrupt SCR1 manifest JSON: {e}"))?;

    let uniq = format!(
        ".staging-{}-{}-{}",
        &bundle_sha256[..12],
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    );
    let staging_dir = cache_base_dir.join(uniq);
    fs::create_dir_all(&staging_dir).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        fs::set_permissions(&staging_dir, fs::Permissions::from_mode(0o700))
            .map_err(|e| e.to_string())?;
    }

    let unpack_res = (|| -> Result<(), String> {
        let mut cursor = 8 + manifest_len;
        let mut deferred_symlinks: Vec<(PathBuf, String)> = Vec::new();
        for entry in &manifest.files {
            validate_safe_rel_path(&entry.relative_path)?;
            let out_path = staging_dir.join(&entry.relative_path);
            if let Some(parent) = out_path.parent() {
                fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            if let Some(ref sym_target) = entry.symlink_target {
                validate_confined_symlink_target(&entry.relative_path, sym_target)?;
                let expected_sha = sha256_hex(format!("symlink:{sym_target}").as_bytes());
                if !expected_sha.eq_ignore_ascii_case(&entry.sha256) {
                    return Err(format!(
                        "symlink SHA-256 mismatch extracting '{}'",
                        entry.relative_path
                    ));
                }
                deferred_symlinks.push((out_path, sym_target.clone()));
                continue;
            }
            let len = usize::try_from(entry.size_bytes)
                .map_err(|_| "embedded file size overflow".to_owned())?;
            if cursor + len > decoded.len() {
                return Err(format!(
                    "truncated payload for embedded file '{}'",
                    entry.relative_path
                ));
            }
            let slice = &decoded[cursor..cursor + len];
            cursor += len;
            let actual_sha = sha256_hex(slice);
            if !actual_sha.eq_ignore_ascii_case(&entry.sha256) {
                return Err(format!(
                    "SHA-256 mismatch extracting '{}': expected {}, got {}",
                    entry.relative_path, entry.sha256, actual_sha
                ));
            }
            fs::write(&out_path, slice).map_err(|e| e.to_string())?;
            #[cfg(unix)]
            {
                let mode = if entry.executable { 0o755 } else { 0o644 };
                fs::set_permissions(&out_path, fs::Permissions::from_mode(mode))
                    .map_err(|e| e.to_string())?;
            }
        }
        for (link_path, sym_target) in deferred_symlinks {
            #[cfg(unix)]
            {
                std::os::unix::fs::symlink(&sym_target, &link_path).map_err(|e| e.to_string())?;
            }
            #[cfg(not(unix))]
            {
                if let Some(parent) = link_path.parent() {
                    let resolved = parent.join(&sym_target);
                    if resolved.is_file() {
                        fs::copy(&resolved, &link_path).map_err(|e| e.to_string())?;
                    }
                }
            }
        }
        fs::write(
            staging_dir.join("manifest.json"),
            serde_json::to_vec_pretty(&manifest).map_err(|e| e.to_string())?,
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    })();

    if let Err(err) = unpack_res {
        let _ = fs::remove_dir_all(&staging_dir);
        return Err(err);
    }

    if fs::rename(&staging_dir, &target_dir).is_err() {
        let _ = fs::remove_dir_all(&staging_dir);
        if !target_dir.is_dir() {
            return Err("failed to publish extracted runtime directory".to_owned());
        }
    }

    verify_existing_extraction(&target_dir, &bundle_sha256)
}

fn verify_existing_extraction(
    target_dir: &Path,
    bundle_sha256: &str,
) -> Result<ExtractedRuntimePaths, String> {
    let raw_manifest = fs::read(target_dir.join("manifest.json")).map_err(|e| e.to_string())?;
    let manifest: EmbeddedRuntimeManifest =
        serde_json::from_slice(&raw_manifest).map_err(|e| e.to_string())?;

    let mut bun_worker_bin = None;
    let mut postrust_bin = None;
    let mut ferriskey_bin = None;
    let mut gotrue_bin = None;
    let mut has_pg = false;

    for entry in &manifest.files {
        validate_safe_rel_path(&entry.relative_path)?;
        let full = target_dir.join(&entry.relative_path);
        let meta = fs::symlink_metadata(&full).map_err(|e| e.to_string())?;

        if let Some(ref expected_target) = entry.symlink_target {
            validate_confined_symlink_target(&entry.relative_path, expected_target)?;
            #[cfg(unix)]
            {
                if !meta.file_type().is_symlink() {
                    return Err(format!(
                        "corrupt cached runtime symlink '{}'",
                        entry.relative_path
                    ));
                }
                let actual = fs::read_link(&full)
                    .map_err(|e| e.to_string())?
                    .to_string_lossy()
                    .replace('\\', "/");
                if &actual != expected_target {
                    return Err(format!(
                        "tampered runtime symlink '{}': expected '{}', got '{}'",
                        entry.relative_path, expected_target, actual
                    ));
                }
            }
            if entry.role == "postgres" {
                has_pg = true;
            }
            continue;
        }

        if meta.file_type().is_symlink() || !meta.is_file() || meta.len() != entry.size_bytes {
            return Err(format!(
                "corrupt cached runtime file '{}'",
                entry.relative_path
            ));
        }
        if entry.executable {
            let bytes = fs::read(&full).map_err(|e| e.to_string())?;
            if !sha256_hex(&bytes).eq_ignore_ascii_case(&entry.sha256) {
                return Err(format!(
                    "cached runtime executable '{}' failed SHA-256 attestation",
                    entry.relative_path
                ));
            }
        }
        match entry.role.as_str() {
            "bun-worker" => bun_worker_bin = Some(full),
            "postrust" => postrust_bin = Some(full),
            "ferriskey" => ferriskey_bin = Some(full),
            "gotrue" => gotrue_bin = Some(full),
            "postgres" => has_pg = true,
            _ => {}
        }
    }

    let postgres_dir = has_pg.then(|| target_dir.join("postgres"));

    Ok(ExtractedRuntimePaths {
        bundle_sha256: bundle_sha256.to_owned(),
        extract_dir: target_dir.to_path_buf(),
        bun_worker_bin,
        postrust_bin,
        ferriskey_bin,
        gotrue_bin,
        postgres_dir,
    })
}

pub fn ensure_embedded_runtime(
    cache_base_dir: &Path,
) -> Result<Option<ExtractedRuntimePaths>, String> {
    if !COMPILE_TIME_BUNDLE.is_empty() {
        return extract_scr1_bundle_to_cache(COMPILE_TIME_BUNDLE, cache_base_dir).map(Some);
    }
    if let Some(trailer) = read_trailer_from_current_exe() {
        return extract_scr1_bundle_to_cache(&trailer, cache_base_dir).map(Some);
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn packs_zstd_scr1_with_worker_postrust_gotrue_and_pg_symlinks() {
        let tmp = tempfile::tempdir().unwrap();
        let fake_worker = tmp.path().join("worker-bin");
        let fake_postrust = tmp.path().join("postrust-bin");
        let fake_ferriskey = tmp.path().join("ferriskey-bin");
        let fake_gotrue = tmp.path().join("gotrue-bin");
        fs::write(&fake_worker, b"#!/bin/sh\necho bun-worker\n").unwrap();
        fs::write(&fake_postrust, b"#!/bin/sh\necho postrust\n").unwrap();
        fs::write(&fake_ferriskey, b"#!/bin/sh\necho ferriskey\n").unwrap();
        fs::write(&fake_gotrue, b"#!/bin/sh\necho gotrue\n").unwrap();

        let pg_dir = tmp.path().join("pg-stage");
        fs::create_dir_all(pg_dir.join("bin")).unwrap();
        fs::create_dir_all(pg_dir.join("lib")).unwrap();
        fs::create_dir_all(pg_dir.join("share/postgresql/extension")).unwrap();
        fs::write(pg_dir.join("bin/postgres"), b"pg-bin").unwrap();
        fs::write(pg_dir.join("bin/initdb"), b"initdb-bin").unwrap();
        fs::write(pg_dir.join("lib/libpq.so.5.18"), b"shared-libpq").unwrap();
        fs::write(
            pg_dir.join("share/postgresql/extension/vector.control"),
            b"default_version = '0.8.0'\n",
        )
        .unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink("libpq.so.5.18", pg_dir.join("lib/libpq.so.5")).unwrap();

        let (bundle, manifest) = build_scr1_bundle(&PackRuntimeInput {
            bun_worker_bin: Some(fake_worker),
            postrust_bin: Some(fake_postrust),
            ferriskey_bin: Some(fake_ferriskey),
            gotrue_bin: Some(fake_gotrue),
            postgres_dir: Some(pg_dir),
            zstd_level: 1,
        })
        .unwrap();
        assert!(manifest.files.iter().any(|f| f.role == "ferriskey"));
        assert!(manifest.files.iter().any(|f| f.role == "gotrue"));
        assert!(manifest.files.iter().any(|f| f.role == "postrust"));

        let cache_dir = tmp.path().join("cache");
        let extracted = extract_scr1_bundle_to_cache(&bundle, &cache_dir).unwrap();
        let worker_path = extracted.bun_worker_bin.expect("extracted worker");
        assert!(worker_path.is_file());
        assert!(extracted.postrust_bin.expect("postrust").is_file());
        assert!(extracted.ferriskey_bin.expect("ferriskey").is_file());
        assert!(extracted.gotrue_bin.expect("gotrue").is_file());
        let extracted_pg = extracted.postgres_dir.expect("postgres dir");
        assert_eq!(
            list_postgres_extensions_in_dir(&extracted_pg),
            vec!["vector".to_owned()]
        );
        #[cfg(unix)]
        {
            let link = extracted_pg.join("lib/libpq.so.5");
            assert!(fs::symlink_metadata(&link)
                .unwrap()
                .file_type()
                .is_symlink());
            assert_eq!(fs::read(&link).unwrap(), b"shared-libpq");
        }

        // Tampering with cached executable must fail verification and force clean re-extraction.
        fs::write(&worker_path, b"corrupted!").unwrap();
        assert!(
            verify_existing_extraction(&extracted.extract_dir, &extracted.bundle_sha256).is_err()
        );

        let recovered = extract_scr1_bundle_to_cache(&bundle, &cache_dir).unwrap();
        assert_eq!(
            fs::read(recovered.bun_worker_bin.unwrap()).unwrap(),
            b"#!/bin/sh\necho bun-worker\n"
        );
    }
}
