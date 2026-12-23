//! Self-contained Zstd runtime payload packer & atomic SHA-256 verified extractor (`SCR1`).
//!
//! Solves single-file bundling of compiled BunJS (`supacloud-standalone-worker`), optional
//! `postrust`, and optional embedded PostgreSQL (`bin/postgres`, `bin/initdb`, `lib/`, `share/`).
//!
//! Supports two zero-unsafe embedding mechanisms:
//! 1. Compile-time `.rodata` embedding via `SUPACLOUD_EMBED_RUNTIME_BUNDLE` (`build.rs`), which
//!    preserves native Apple Silicon Mach-O `LC_CODE_SIGNATURE` and survives `strip = true`.
//! 2. Post-link binary trailer packing (`supacloud-standalone pack --base-bin ... --out ...`),
//!    which appends `[SCR1 zstd archive][u64 LE len][b"SCSINGLE"]` and re-signs on macOS.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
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
    pub postgres_dir: Option<PathBuf>,
    pub zstd_level: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExtractedRuntimePaths {
    pub bundle_sha256: String,
    pub extract_dir: PathBuf,
    pub bun_worker_bin: Option<PathBuf>,
    pub postrust_bin: Option<PathBuf>,
    pub postgres_dir: Option<PathBuf>,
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

fn collect_postgres_tree(
    pg_root: &Path,
    cur: &Path,
    entries: &mut Vec<(String, String, bool, Vec<u8>)>,
) -> Result<(), String> {
    let dir_iter = fs::read_dir(cur).map_err(|e| format!("read_dir {}: {e}", cur.display()))?;
    let mut children: Vec<PathBuf> = dir_iter.flatten().map(|e| e.path()).collect();
    children.sort();
    for path in children {
        let meta = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            collect_postgres_tree(pg_root, &path, entries)?;
        } else if meta.is_file() {
            let rel_under_pg = path
                .strip_prefix(pg_root)
                .map_err(|e| e.to_string())?
                .to_string_lossy()
                .replace('\\', "/");
            let rel = format!("postgres/{rel_under_pg}");
            validate_safe_rel_path(&rel)?;
            let is_exec = rel_under_pg.starts_with("bin/")
                || rel_under_pg.ends_with(".so")
                || rel_under_pg.ends_with(".dylib");
            let bytes = fs::read(&path).map_err(|e| e.to_string())?;
            entries.push((rel, "postgres".to_owned(), is_exec, bytes));
        }
    }
    Ok(())
}

/// Encodes the runtime components into a Zstd-compressed `SCR1` archive.
pub fn build_scr1_bundle(
    input: &PackRuntimeInput,
) -> Result<(Vec<u8>, EmbeddedRuntimeManifest), String> {
    let mut raw_items: Vec<(String, String, bool, Vec<u8>)> = Vec::new();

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
        raw_items.push((bin_name.to_owned(), "bun-worker".to_owned(), true, bytes));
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
        raw_items.push((bin_name.to_owned(), "postrust".to_owned(), true, bytes));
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
            "pack requires at least one of --worker-bin, --postrust-bin, or --postgres-dir"
                .to_owned(),
        );
    }

    let mut manifest_files = Vec::with_capacity(raw_items.len());
    let mut total_payload_bytes = 0usize;
    for (rel, role, executable, bytes) in &raw_items {
        validate_safe_rel_path(rel)?;
        total_payload_bytes += bytes.len();
        manifest_files.push(EmbeddedFileEntry {
            relative_path: rel.clone(),
            role: role.clone(),
            executable: *executable,
            size_bytes: bytes.len() as u64,
            sha256: sha256_hex(bytes),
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
    for (_, _, _, bytes) in &raw_items {
        uncompressed.extend_from_slice(bytes);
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

    // Strip existing trailer if re-packing an already-packed binary.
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

    // On macOS, re-sign ad-hoc if codesign is requested for unembedded binaries; note that
    // compile-time embedding via build.rs is preferred on Apple Silicon because Mach-O
    // codesign rejects data past __LINKEDIT unless embedded in a section.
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
        for entry in &manifest.files {
            validate_safe_rel_path(&entry.relative_path)?;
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
            let out_path = staging_dir.join(&entry.relative_path);
            if let Some(parent) = out_path.parent() {
                fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            fs::write(&out_path, slice).map_err(|e| e.to_string())?;
            #[cfg(unix)]
            {
                let mode = if entry.executable { 0o755 } else { 0o644 };
                fs::set_permissions(&out_path, fs::Permissions::from_mode(mode))
                    .map_err(|e| e.to_string())?;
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
    let mut has_pg = false;

    for entry in &manifest.files {
        validate_safe_rel_path(&entry.relative_path)?;
        let full = target_dir.join(&entry.relative_path);
        let meta = fs::symlink_metadata(&full).map_err(|e| e.to_string())?;
        if meta.file_type().is_symlink() || !meta.is_file() || meta.len() != entry.size_bytes {
            return Err(format!(
                "corrupt cached runtime file '{}'",
                entry.relative_path
            ));
        }
        // Always SHA-256 attest executable binaries before trusting cache!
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
            "postgres" => has_pg = true,
            _ => {}
        }
    }

    let postgres_dir = if has_pg {
        Some(target_dir.join("postgres"))
    } else {
        None
    };

    Ok(ExtractedRuntimePaths {
        bundle_sha256: bundle_sha256.to_owned(),
        extract_dir: target_dir.to_path_buf(),
        bun_worker_bin,
        postrust_bin,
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
    fn packs_zstd_scr1_bundle_verifies_sha256_and_rejects_tampering() {
        let tmp = tempfile::tempdir().unwrap();
        let fake_worker = tmp.path().join("worker-bin");
        fs::write(&fake_worker, b"#!/bin/sh\necho bun-worker\n").unwrap();

        let (bundle, manifest) = build_scr1_bundle(&PackRuntimeInput {
            bun_worker_bin: Some(fake_worker),
            postrust_bin: None,
            postgres_dir: None,
            zstd_level: 1,
        })
        .unwrap();
        assert_eq!(manifest.files.len(), 1);
        assert_eq!(manifest.files[0].role, "bun-worker");

        let cache_dir = tmp.path().join("cache");
        let extracted = extract_scr1_bundle_to_cache(&bundle, &cache_dir).unwrap();
        let worker_path = extracted.bun_worker_bin.expect("extracted worker");
        assert!(worker_path.is_file());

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
