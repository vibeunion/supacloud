//! Air-gapped local upgrade bundle builder, SHA-256 chunk verifier, and resumable SSH transfer planner.
//!
//! Ports `packages/admin/src/shared/releases/{local-upgrade-bundle,local-upgrade-transfer}.ts`.
//! The TypeScript tools remain authoritative until remote parity tests exist.

use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::fs;
use std::io::{Read, Write};
use std::path::{Component, Path};

pub const DEFAULT_TRANSFER_CHUNK_BYTES: usize = 4 * 1024 * 1024; // 4 MiB resumable chunks

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleFileEntry {
    pub relative_path: String,
    pub size_bytes: u64,
    pub sha256: String,
    pub executable: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleChunkDescriptor {
    pub index: usize,
    pub offset_bytes: u64,
    pub length_bytes: usize,
    pub sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalUpgradeBundleManifest {
    pub schema: String,
    pub release_version: String,
    pub compressed_payload_sha256: String,
    pub compressed_size_bytes: u64,
    pub chunk_size_bytes: usize,
    pub files: Vec<BundleFileEntry>,
    pub chunks: Vec<BundleChunkDescriptor>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleTransferResumePlan {
    pub release_version: String,
    pub total_chunks: usize,
    pub completed_chunks: usize,
    pub missing_chunk_indices: Vec<usize>,
    pub bytes_remaining: u64,
    pub remote_staging_dir: String,
}

pub fn validate_bundle_relative_path(rel: &str) -> Result<(), String> {
    if rel.trim().is_empty() || rel.starts_with('/') || rel.contains('\\') || rel.contains('\0') {
        return Err(format!("unsafe bundle member path '{rel}'"));
    }
    for comp in Path::new(rel).components() {
        if !matches!(comp, Component::Normal(_)) {
            return Err(format!(
                "path traversal rejected in bundle member path '{rel}'"
            ));
        }
    }
    Ok(())
}

fn collect_files_recursive(
    root: &Path,
    current: &Path,
    out: &mut Vec<(String, Vec<u8>, bool)>,
) -> Result<(), String> {
    let mut entries: Vec<_> = fs::read_dir(current)
        .map_err(|e| format!("failed to read '{}': {e}", current.display()))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("directory entry error in '{}': {e}", current.display()))?;
    entries.sort_by_key(|e| e.file_name());

    for entry in entries {
        let meta = fs::symlink_metadata(entry.path())
            .map_err(|e| format!("stat failed on '{}': {e}", entry.path().display()))?;
        if meta.file_type().is_symlink() {
            return Err(format!(
                "symlinks are forbidden in air-gapped upgrade bundles ('{}')",
                entry.path().display()
            ));
        }
        let path = entry.path();
        if meta.is_dir() {
            collect_files_recursive(root, &path, out)?;
        } else if meta.is_file() {
            let rel = path
                .strip_prefix(root)
                .map_err(|e| e.to_string())?
                .to_string_lossy()
                .replace('\\', "/");
            validate_bundle_relative_path(&rel)?;
            let bytes =
                fs::read(&path).map_err(|e| format!("read failed '{}': {e}", path.display()))?;
            #[cfg(unix)]
            let executable = {
                use std::os::unix::fs::PermissionsExt;
                (meta.permissions().mode() & 0o111) != 0
            };
            #[cfg(not(unix))]
            let executable = false;
            out.push((rel, bytes, executable));
        }
    }
    Ok(())
}

/// 线格式成员：文件内容用 base64 字符串承载。
/// 此前 `Vec<u8>` 经 serde_json 会膨胀成十进制整数数组（体积约 3–4 倍且解析缓慢）。
#[derive(Serialize, Deserialize)]
struct WireMember {
    path: String,
    #[serde(with = "base64_bytes")]
    content: Vec<u8>,
    executable: bool,
}

mod base64_bytes {
    use base64::Engine;
    use serde::{Deserialize, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(bytes: &[u8], serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&base64::engine::general_purpose::STANDARD.encode(bytes))
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Vec<u8>, D::Error> {
        let text = String::deserialize(deserializer)?;
        base64::engine::general_purpose::STANDARD
            .decode(text)
            .map_err(serde::de::Error::custom)
    }
}

#[derive(Serialize, Deserialize)]
struct WirePayloadArchive {
    version: String,
    members: Vec<WireMember>,
}

pub fn pack_local_upgrade_bundle(
    source_dir: &Path,
    release_version: &str,
    output_payload_gz: &Path,
    chunk_size_bytes: usize,
) -> Result<LocalUpgradeBundleManifest, String> {
    let chunk_sz = chunk_size_bytes.max(64 * 1024);
    let mut members = Vec::new();
    collect_files_recursive(source_dir, source_dir, &mut members)?;
    if members.is_empty() {
        return Err(format!(
            "upgrade bundle source directory '{}' contains no files",
            source_dir.display()
        ));
    }

    let mut files = Vec::with_capacity(members.len());
    for (rel, bytes, executable) in &members {
        files.push(BundleFileEntry {
            relative_path: rel.clone(),
            size_bytes: bytes.len() as u64,
            sha256: hex::encode(Sha256::digest(bytes)),
            executable: *executable,
        });
    }

    let wire = serde_json::to_vec(&WirePayloadArchive {
        version: release_version.to_owned(),
        members: members
            .into_iter()
            .map(|(path, content, executable)| WireMember {
                path,
                content,
                executable,
            })
            .collect(),
    })
    .map_err(|e| format!("archive serialize failed: {e}"))?;

    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder
        .write_all(&wire)
        .map_err(|e| format!("gzip compression failed: {e}"))?;
    let compressed = encoder
        .finish()
        .map_err(|e| format!("gzip finish failed: {e}"))?;

    if let Some(parent) = output_payload_gz.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("failed to create '{}': {e}", parent.display()))?;
    }
    fs::write(output_payload_gz, &compressed).map_err(|e| {
        format!(
            "failed to write bundle '{}': {e}",
            output_payload_gz.display()
        )
    })?;

    let compressed_sha = hex::encode(Sha256::digest(&compressed));
    let mut chunks = Vec::new();
    let mut offset: u64 = 0;
    for (index, slice) in compressed.chunks(chunk_sz).enumerate() {
        chunks.push(BundleChunkDescriptor {
            index,
            offset_bytes: offset,
            length_bytes: slice.len(),
            sha256: hex::encode(Sha256::digest(slice)),
        });
        offset += slice.len() as u64;
    }

    Ok(LocalUpgradeBundleManifest {
        schema: "supacloud.admin-upgrade-bundle.v1".to_owned(),
        release_version: release_version.to_owned(),
        compressed_payload_sha256: compressed_sha,
        compressed_size_bytes: compressed.len() as u64,
        chunk_size_bytes: chunk_sz,
        files,
        chunks,
    })
}

pub fn verify_local_upgrade_bundle(
    manifest: &LocalUpgradeBundleManifest,
    payload_gz_path: &Path,
) -> Result<(), String> {
    if manifest.schema != "supacloud.admin-upgrade-bundle.v1" {
        return Err(format!("unsupported bundle schema '{}'", manifest.schema));
    }
    let compressed = fs::read(payload_gz_path)
        .map_err(|e| format!("failed to read '{}': {e}", payload_gz_path.display()))?;
    if compressed.len() as u64 != manifest.compressed_size_bytes {
        return Err(format!(
            "bundle size mismatch: expected {}, got {}",
            manifest.compressed_size_bytes,
            compressed.len()
        ));
    }
    let actual_sha = hex::encode(Sha256::digest(&compressed));
    if actual_sha != manifest.compressed_payload_sha256 {
        return Err(format!(
            "bundle SHA-256 mismatch: expected {}, got {}",
            manifest.compressed_payload_sha256, actual_sha
        ));
    }
    for chunk in &manifest.chunks {
        let start = chunk.offset_bytes as usize;
        let end = start.saturating_add(chunk.length_bytes);
        let slice = compressed
            .get(start..end)
            .ok_or_else(|| format!("chunk {} out of bounds", chunk.index))?;
        if hex::encode(Sha256::digest(slice)) != chunk.sha256 {
            return Err(format!("chunk {} SHA-256 mismatch", chunk.index));
        }
    }

    let mut decoder = GzDecoder::new(&compressed[..]);
    let mut decompressed = Vec::new();
    decoder
        .read_to_end(&mut decompressed)
        .map_err(|e| format!("gzip decompression failed: {e}"))?;
    let archive: WirePayloadArchive = serde_json::from_slice(&decompressed)
        .map_err(|e| format!("archive payload corrupted: {e}"))?;
    if archive.members.len() != manifest.files.len() {
        return Err("archive file count mismatch".to_owned());
    }
    for (member, expected) in archive.members.iter().zip(manifest.files.iter()) {
        let (rel, bytes) = (&member.path, &member.content);
        validate_bundle_relative_path(rel)?;
        if rel != &expected.relative_path {
            return Err(format!(
                "member path mismatch: '{}' vs '{}'",
                rel, expected.relative_path
            ));
        }
        if hex::encode(Sha256::digest(bytes)) != expected.sha256 {
            return Err(format!("member SHA-256 mismatch for '{rel}'"));
        }
    }
    Ok(())
}

pub fn plan_resumable_bundle_transfer(
    manifest: &LocalUpgradeBundleManifest,
    remote_verified_chunk_shas: &[String],
    remote_staging_root: &str,
) -> BundleTransferResumePlan {
    let have: BTreeSet<&str> = remote_verified_chunk_shas
        .iter()
        .map(String::as_str)
        .collect();
    let mut missing = Vec::new();
    let mut remaining: u64 = 0;
    for chunk in &manifest.chunks {
        if !have.contains(chunk.sha256.as_str()) {
            missing.push(chunk.index);
            remaining += chunk.length_bytes as u64;
        }
    }
    let total = manifest.chunks.len();
    BundleTransferResumePlan {
        release_version: manifest.release_version.clone(),
        total_chunks: total,
        completed_chunks: total.saturating_sub(missing.len()),
        missing_chunk_indices: missing,
        bytes_remaining: remaining,
        remote_staging_dir: format!(
            "{}/{}",
            remote_staging_root.trim_end_matches('/'),
            manifest.release_version
        ),
    }
}
