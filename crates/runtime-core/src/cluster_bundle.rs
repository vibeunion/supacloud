//! Deterministic Safe-Rust CAS Directory Bundle Archive (`SCBA` v1) for Zero-Middleware
//! Multi-Node Edge Function & Frontend Artifact Distribution.
//!
//! Packages multi-file project function releases (`.project-release.json`,
//! `<slug>.config.json`, `.activation-generations/**`, and `.versions/<slug>/<ver>/**`)
//! into a single bit-deterministic binary blob stored in `public.supacloud_cluster_artifacts`
//! (`SHA-256` content-addressed) and unpacked atomically on remote `worker-supervisor` /
//! `data-gateway` nodes without shared NFS/POSIX volumes or external `tar` binaries.

use crate::cluster_cas::{
    compute_sha256_hex, CasArtifactKind, CasError, LocalCasMaterializer, MAX_CAS_ARTIFACT_BYTES,
};
use crate::cluster_mesh::PeerMeshNode;
use bytes::{BufMut, Bytes, BytesMut};
use serde_json::json;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use uuid::Uuid;

const BUNDLE_MAGIC: &[u8; 4] = b"SCBA";
const BUNDLE_VERSION: u32 = 1;
const MAX_REL_PATH_BYTES: usize = 512;
const MAX_ARCHIVE_FILES: usize = 4_096;

pub const EDGE_FRONTEND_POINTER_PREFIX: &str = "edge/frontend/";
pub const EDGE_TLS_POINTER_PREFIX: &str = "edge/tls/";
pub const ACME_HTTP01_POINTER_PREFIX: &str = "acme/http01/";
pub const APPLICATION_RELEASE_POINTER_PREFIX: &str = "app/release/";

pub fn function_pointer_key(project_ref: &str, slug: &str) -> String {
    format!("fn:{project_ref}:{slug}")
}

pub fn project_release_pointer_key(project_ref: &str) -> String {
    format!("fn_release:{project_ref}")
}

pub fn frontend_pointer_key(project_ref: &str, deployment_id: &str) -> String {
    format!("{EDGE_FRONTEND_POINTER_PREFIX}{project_ref}/{deployment_id}")
}

pub fn parse_frontend_pointer_key(pointer_key: &str) -> Option<(&str, &str)> {
    let rest = pointer_key.strip_prefix(EDGE_FRONTEND_POINTER_PREFIX)?;
    let (project_ref, deployment_id) = rest.split_once('/')?;
    if !project_ref.is_empty() && !deployment_id.is_empty() && !deployment_id.contains('/') {
        Some((project_ref, deployment_id))
    } else {
        None
    }
}

pub fn edge_tls_pointer_key(project_ref: &str, cert_id: &str) -> String {
    format!("{EDGE_TLS_POINTER_PREFIX}{project_ref}/{cert_id}")
}

pub fn parse_edge_tls_pointer_key(pointer_key: &str) -> Option<(&str, &str)> {
    let rest = pointer_key.strip_prefix(EDGE_TLS_POINTER_PREFIX)?;
    let (project_ref, cert_id) = rest.split_once('/')?;
    if !project_ref.is_empty() && !cert_id.is_empty() && !cert_id.contains('/') {
        Some((project_ref, cert_id))
    } else {
        None
    }
}

pub fn acme_http01_pointer_key(token: &str) -> String {
    format!("{ACME_HTTP01_POINTER_PREFIX}{token}")
}

pub fn application_release_pointer_key(
    project_ref: &str,
    application_id: &str,
    environment_id: &str,
) -> String {
    format!("{APPLICATION_RELEASE_POINTER_PREFIX}{project_ref}/{application_id}/{environment_id}")
}

pub fn parse_application_release_pointer_key(pointer_key: &str) -> Option<(&str, &str, &str)> {
    let rest = pointer_key.strip_prefix(APPLICATION_RELEASE_POINTER_PREFIX)?;
    let (project_ref, tail) = rest.split_once('/')?;
    let (application_id, environment_id) = tail.split_once('/')?;
    if !project_ref.is_empty()
        && !application_id.is_empty()
        && !environment_id.is_empty()
        && !environment_id.contains('/')
    {
        Some((project_ref, application_id, environment_id))
    } else {
        None
    }
}

/// Parses `"fn:<project_ref>:<slug>"` -> `Some((project_ref, Some(slug)))`
/// or `"fn_release:<project_ref>"` -> `Some((project_ref, None))`.
pub fn parse_function_pointer_key(pointer_key: &str) -> Option<(&str, Option<&str>)> {
    if let Some(rest) = pointer_key.strip_prefix("fn:") {
        let (project_ref, slug) = rest.split_once(':')?;
        if !project_ref.is_empty() && !slug.is_empty() && !slug.contains(':') {
            return Some((project_ref, Some(slug)));
        }
        return None;
    }
    if let Some(project_ref) = pointer_key.strip_prefix("fn_release:") {
        if !project_ref.is_empty() && !project_ref.contains(':') {
            return Some((project_ref, None));
        }
    }
    None
}

pub fn validate_archive_rel_path(raw: &str) -> Result<String, CasError> {
    if raw.is_empty() || raw.len() > MAX_REL_PATH_BYTES {
        return Err(CasError::UnsafeTargetPath(format!(
            "invalid relative path length: {raw:?}"
        )));
    }
    if raw.starts_with('/') || raw.contains('\\') || raw.contains('\0') {
        return Err(CasError::UnsafeTargetPath(format!(
            "unsafe archive path: {raw:?}"
        )));
    }
    let mut parts = Vec::new();
    for seg in raw.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return Err(CasError::UnsafeTargetPath(format!(
                "traversal segment in archive path: {raw:?}"
            )));
        }
        parts.push(seg);
    }
    Ok(parts.join("/"))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArchiveEntry {
    pub rel_path: String,
    pub mode: u32,
    pub content: Bytes,
}

/// Encodes a sorted map of `(rel_path -> (mode, content))` into a deterministic `SCBA` v1 blob.
pub fn encode_cas_directory_archive(
    entries: &BTreeMap<String, (u32, Bytes)>,
) -> Result<Bytes, CasError> {
    if entries.len() > MAX_ARCHIVE_FILES {
        return Err(CasError::ArtifactTooLarge(entries.len()));
    }
    let mut total_size = 12usize;
    let mut validated = Vec::with_capacity(entries.len());
    for (raw_path, (mode, bytes)) in entries {
        let norm = validate_archive_rel_path(raw_path)?;
        let entry_wire_len = 4usize
            .saturating_add(norm.len())
            .saturating_add(4)
            .saturating_add(4)
            .saturating_add(bytes.len());
        total_size = total_size.saturating_add(entry_wire_len);
        if total_size > MAX_CAS_ARTIFACT_BYTES {
            return Err(CasError::ArtifactTooLarge(total_size));
        }
        validated.push((norm, *mode & 0o777, bytes.clone()));
    }

    let mut buf = BytesMut::with_capacity(total_size);
    buf.extend_from_slice(BUNDLE_MAGIC);
    buf.put_u32(BUNDLE_VERSION);
    buf.put_u32(validated.len() as u32);
    for (path, mode, content) in validated {
        buf.put_u32(path.len() as u32);
        buf.extend_from_slice(path.as_bytes());
        buf.put_u32(mode);
        buf.put_u32(content.len() as u32);
        buf.extend_from_slice(&content);
    }
    Ok(buf.freeze())
}

/// Decodes and validates a `SCBA` v1 binary archive without touching the filesystem.
pub fn decode_cas_directory_archive(archive: &[u8]) -> Result<Vec<ArchiveEntry>, CasError> {
    if archive.len() < 12 {
        return Err(CasError::UnsafeTargetPath(
            "SCBA archive header truncated".to_owned(),
        ));
    }
    if archive.len() > MAX_CAS_ARTIFACT_BYTES {
        return Err(CasError::ArtifactTooLarge(archive.len()));
    }
    if &archive[0..4] != BUNDLE_MAGIC {
        return Err(CasError::UnsafeTargetPath(
            "SCBA archive magic mismatch".to_owned(),
        ));
    }
    let version = u32::from_be_bytes([archive[4], archive[5], archive[6], archive[7]]);
    if version != BUNDLE_VERSION {
        return Err(CasError::UnsafeTargetPath(format!(
            "unsupported SCBA archive version {version}"
        )));
    }
    let count = u32::from_be_bytes([archive[8], archive[9], archive[10], archive[11]]) as usize;
    if count > MAX_ARCHIVE_FILES {
        return Err(CasError::ArtifactTooLarge(count));
    }

    let mut cursor = 12usize;
    let mut out = Vec::with_capacity(count);
    for _ in 0..count {
        if cursor + 4 > archive.len() {
            return Err(CasError::UnsafeTargetPath(
                "truncated SCBA path_len".to_owned(),
            ));
        }
        let path_len = u32::from_be_bytes([
            archive[cursor],
            archive[cursor + 1],
            archive[cursor + 2],
            archive[cursor + 3],
        ]) as usize;
        cursor += 4;
        if path_len == 0 || path_len > MAX_REL_PATH_BYTES || cursor + path_len + 8 > archive.len() {
            return Err(CasError::UnsafeTargetPath(
                "invalid SCBA path bounds".to_owned(),
            ));
        }
        let raw_path = std::str::from_utf8(&archive[cursor..cursor + path_len])
            .map_err(|_| CasError::UnsafeTargetPath("non-UTF8 SCBA path".to_owned()))?;
        let rel_path = validate_archive_rel_path(raw_path)?;
        cursor += path_len;

        let mode = u32::from_be_bytes([
            archive[cursor],
            archive[cursor + 1],
            archive[cursor + 2],
            archive[cursor + 3],
        ]);
        cursor += 4;

        let file_len = u32::from_be_bytes([
            archive[cursor],
            archive[cursor + 1],
            archive[cursor + 2],
            archive[cursor + 3],
        ]) as usize;
        cursor += 4;
        if cursor + file_len > archive.len() {
            return Err(CasError::UnsafeTargetPath(
                "truncated SCBA file payload".to_owned(),
            ));
        }
        let content = Bytes::copy_from_slice(&archive[cursor..cursor + file_len]);
        cursor += file_len;
        out.push(ArchiveEntry {
            rel_path,
            mode: if mode == 0 { 0o644 } else { mode & 0o777 },
            content,
        });
    }
    if cursor != archive.len() {
        return Err(CasError::UnsafeTargetPath(
            "trailing bytes in SCBA archive".to_owned(),
        ));
    }
    Ok(out)
}

async fn ensure_safe_non_symlink_dir(root: &Path, target_dir: &Path) -> Result<(), CasError> {
    tokio::fs::create_dir_all(root).await?;
    let root_meta = tokio::fs::symlink_metadata(root).await?;
    if root_meta.file_type().is_symlink() {
        return Err(CasError::UnsafeTargetPath(
            root.to_string_lossy().into_owned(),
        ));
    }
    let Ok(rel) = target_dir.strip_prefix(root) else {
        return Err(CasError::UnsafeTargetPath(
            target_dir.to_string_lossy().into_owned(),
        ));
    };
    let mut current = root.to_path_buf();
    for comp in rel.components() {
        current.push(comp);
        if let Ok(meta) = tokio::fs::symlink_metadata(&current).await {
            if meta.file_type().is_symlink() {
                return Err(CasError::UnsafeTargetPath(
                    current.to_string_lossy().into_owned(),
                ));
            }
        } else {
            tokio::fs::create_dir(&current).await?;
        }
    }
    Ok(())
}

/// Atomically unpacks a `SCBA` v1 archive into `dest_root`, rejecting any symlinked
/// ancestor or target file and skipping disk rewrites when `SHA-256` already matches.
pub async fn unpack_cas_directory_archive(
    archive: &[u8],
    dest_root: &Path,
) -> Result<usize, CasError> {
    let entries = decode_cas_directory_archive(archive)?;
    if entries.is_empty() {
        return Ok(0);
    }
    ensure_safe_non_symlink_dir(dest_root, dest_root).await?;

    let mut written_files = 0usize;
    for entry in entries {
        let target = dest_root.join(&entry.rel_path);
        let Some(parent) = target.parent() else {
            return Err(CasError::UnsafeTargetPath(entry.rel_path));
        };
        ensure_safe_non_symlink_dir(dest_root, parent).await?;

        if let Ok(meta) = tokio::fs::symlink_metadata(&target).await {
            if meta.file_type().is_symlink() {
                return Err(CasError::UnsafeTargetPath(
                    target.to_string_lossy().into_owned(),
                ));
            }
            if meta.is_file() {
                if let Ok(existing) = tokio::fs::read(&target).await {
                    if existing.as_slice() == entry.content.as_ref() {
                        continue;
                    }
                }
            }
        }

        let sha_prefix = &compute_sha256_hex(&entry.content)[..12];
        let tmp_path = parent.join(format!(
            ".scba-tmp-{sha_prefix}-{}",
            Uuid::new_v4().simple()
        ));
        let mut file = tokio::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)
            .await?;
        if let Err(err) = async {
            use tokio::io::AsyncWriteExt;
            file.write_all(&entry.content).await?;
            file.sync_data().await?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let perms = std::fs::Permissions::from_mode(entry.mode);
                tokio::fs::set_permissions(&tmp_path, perms).await?;
            }
            Ok::<(), std::io::Error>(())
        }
        .await
        {
            let _ = tokio::fs::remove_file(&tmp_path).await;
            return Err(CasError::Io(err));
        }
        drop(file);

        if let Err(err) = tokio::fs::rename(&tmp_path, &target).await {
            let _ = tokio::fs::remove_file(&tmp_path).await;
            return Err(CasError::Io(err));
        }
        written_files += 1;
    }
    Ok(written_files)
}

fn collect_regular_files_sync(
    base_root: &Path,
    dir: &Path,
    out: &mut BTreeMap<String, (u32, Bytes)>,
) -> Result<(), CasError> {
    let meta = std::fs::symlink_metadata(dir)?;
    if meta.file_type().is_symlink() {
        return Err(CasError::UnsafeTargetPath(
            dir.to_string_lossy().into_owned(),
        ));
    }
    if !meta.is_dir() {
        return Ok(());
    }
    for entry_res in std::fs::read_dir(dir)? {
        let entry = entry_res?;
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if name_str.starts_with(".pending-")
            || name_str.starts_with(".tmp-")
            || name_str.starts_with(".scba-tmp-")
            || name_str.starts_with(".cas-tmp-")
        {
            continue;
        }
        let path = entry.path();
        let ft = std::fs::symlink_metadata(&path)?;
        if ft.file_type().is_symlink() {
            return Err(CasError::UnsafeTargetPath(
                path.to_string_lossy().into_owned(),
            ));
        }
        if ft.is_dir() {
            collect_regular_files_sync(base_root, &path, out)?;
        } else if ft.is_file() {
            insert_single_regular_file_sync(base_root, &path, out)?;
        }
    }
    Ok(())
}

fn insert_single_regular_file_sync(
    base_root: &Path,
    file_path: &Path,
    out: &mut BTreeMap<String, (u32, Bytes)>,
) -> Result<(), CasError> {
    let meta = match std::fs::symlink_metadata(file_path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(CasError::Io(e)),
    };
    if meta.file_type().is_symlink() {
        return Err(CasError::UnsafeTargetPath(
            file_path.to_string_lossy().into_owned(),
        ));
    }
    if !meta.is_file() {
        return Ok(());
    }
    let rel = file_path
        .strip_prefix(base_root)
        .map_err(|_| CasError::UnsafeTargetPath(file_path.to_string_lossy().into_owned()))?;
    let mut parts = Vec::new();
    for c in rel.components() {
        let s = c
            .as_os_str()
            .to_str()
            .ok_or_else(|| CasError::UnsafeTargetPath(file_path.to_string_lossy().into_owned()))?;
        parts.push(s);
    }
    let rel_key = validate_archive_rel_path(&parts.join("/"))?;
    #[cfg(unix)]
    let mode = {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o777
    };
    #[cfg(not(unix))]
    let mode = 0o644;
    let bytes = std::fs::read(file_path)?;
    out.insert(rel_key, (mode, Bytes::from(bytes)));
    Ok(())
}

/// Packs `<project_ref>/<slug>.config.json`, `<project_ref>/.project-release.json` (if present),
/// and `<project_ref>/.versions/<slug>/<version>/**` (when `active_version` is supplied) into
/// a single deterministic `SCBA` v1 archive relative to `functions_root`.
pub fn pack_function_slug_archive(
    functions_root: &Path,
    project_ref: &str,
    slug: &str,
    active_version: Option<&str>,
) -> Result<Bytes, CasError> {
    let project_dir = functions_root.join(project_ref);
    let mut entries = BTreeMap::new();
    insert_single_regular_file_sync(
        functions_root,
        &project_dir.join(format!("{slug}.config.json")),
        &mut entries,
    )?;
    insert_single_regular_file_sync(
        functions_root,
        &project_dir.join(".project-release.json"),
        &mut entries,
    )?;
    if let Some(ver) = active_version.filter(|v| !v.is_empty() && *v != "absent" && *v != "0") {
        let ver_dir = project_dir.join(".versions").join(slug).join(ver);
        if ver_dir.exists() {
            collect_regular_files_sync(functions_root, &ver_dir, &mut entries)?;
        }
    }
    for legacy_ext in ["js", "ts", "mjs"] {
        insert_single_regular_file_sync(
            functions_root,
            &project_dir.join(format!("{slug}.{legacy_ext}")),
            &mut entries,
        )?;
    }
    let legacy_dir = project_dir.join(slug);
    if legacy_dir.is_dir() {
        collect_regular_files_sync(functions_root, &legacy_dir, &mut entries)?;
    }
    encode_cas_directory_archive(&entries)
}

/// Packs `<project_ref>/.project-release.json` together with every active `(slug, version)`
/// member referenced by the release into a single deterministic `SCBA` v1 archive relative
/// to `functions_root`.
pub fn pack_project_function_release_archive(
    functions_root: &Path,
    project_ref: &str,
    active_members: &[(String, String)],
) -> Result<Bytes, CasError> {
    let project_dir = functions_root.join(project_ref);
    let mut entries = BTreeMap::new();
    insert_single_regular_file_sync(
        functions_root,
        &project_dir.join(".project-release.json"),
        &mut entries,
    )?;
    for (slug, ver) in active_members {
        insert_single_regular_file_sync(
            functions_root,
            &project_dir.join(format!("{slug}.config.json")),
            &mut entries,
        )?;
        if !ver.is_empty() && ver != "absent" && ver != "0" {
            let ver_dir = project_dir.join(".versions").join(slug).join(ver);
            if ver_dir.exists() {
                collect_regular_files_sync(functions_root, &ver_dir, &mut entries)?;
            }
        }
    }
    encode_cas_directory_archive(&entries)
}

/// Packs `<project_ref>/<deployment_id>/deployment.json`, `active-release.json` (if present),
/// and the active immutable release (`releases/<release_id>/release.json` + `build/**`) or
/// legacy static `build/**` tree into a deterministic `SCBA` v1 archive relative to `frontends_root`.
pub fn pack_frontend_deployment_archive(
    frontends_root: &Path,
    project_ref: &str,
    deployment_id: &str,
    active_release_id: Option<&str>,
) -> Result<Bytes, CasError> {
    let dep_dir = frontends_root.join(project_ref).join(deployment_id);
    let mut entries = BTreeMap::new();
    insert_single_regular_file_sync(
        frontends_root,
        &dep_dir.join("deployment.json"),
        &mut entries,
    )?;
    insert_single_regular_file_sync(
        frontends_root,
        &dep_dir.join("active-release.json"),
        &mut entries,
    )?;
    if let Some(rel_id) = active_release_id.filter(|r| !r.is_empty() && *r != "absent") {
        let rel_dir = dep_dir.join("releases").join(rel_id);
        insert_single_regular_file_sync(
            frontends_root,
            &rel_dir.join("release.json"),
            &mut entries,
        )?;
        let build_dir = rel_dir.join("build");
        if build_dir.exists() {
            collect_regular_files_sync(frontends_root, &build_dir, &mut entries)?;
        }
    } else {
        let legacy_build = dep_dir.join("build");
        if legacy_build.exists() {
            collect_regular_files_sync(frontends_root, &legacy_build, &mut entries)?;
        }
    }
    encode_cas_directory_archive(&entries)
}

impl LocalCasMaterializer {
    /// Publishes an Edge Function slug bundle archive into PostgreSQL CAS (`fn:<project_ref>:<slug>`)
    /// and wakes remote `worker-supervisor` peers in 1-hop via [`PeerMeshNode`].
    pub async fn publish_function_slug_bundle(
        &self,
        functions_root: &Path,
        project_ref: &str,
        slug: &str,
        active_version: Option<&str>,
        generation: u64,
        mesh: Option<&PeerMeshNode>,
    ) -> Result<usize, CasError> {
        let root: PathBuf = functions_root.to_path_buf();
        let pref = project_ref.to_owned();
        let sl = slug.to_owned();
        let ver = active_version.map(str::to_owned);
        let archive = tokio::task::spawn_blocking(move || {
            pack_function_slug_archive(&root, &pref, &sl, ver.as_deref())
        })
        .await
        .map_err(|e| CasError::Database(format!("pack function archive task failed: {e}")))??;

        let pointer_key = function_pointer_key(project_ref, slug);
        let (_, notified) = self
            .publish_and_broadcast(
                CasArtifactKind::FunctionBundle,
                Some(project_ref),
                &pointer_key,
                generation.max(1),
                archive,
                json!({
                    "project_ref": project_ref,
                    "slug": slug,
                    "active_version": active_version.unwrap_or("absent"),
                }),
                mesh,
            )
            .await?;
        Ok(notified)
    }

    /// Publishes an atomic multi-function project release archive (`fn_release:<project_ref>`)
    /// into PostgreSQL CAS and wakes remote `worker-supervisor` peers.
    pub async fn publish_project_release_bundle(
        &self,
        functions_root: &Path,
        project_ref: &str,
        active_members: Vec<(String, String)>,
        generation: u64,
        mesh: Option<&PeerMeshNode>,
    ) -> Result<usize, CasError> {
        let root: PathBuf = functions_root.to_path_buf();
        let pref = project_ref.to_owned();
        let members_clone = active_members.clone();
        let archive = tokio::task::spawn_blocking(move || {
            pack_project_function_release_archive(&root, &pref, &members_clone)
        })
        .await
        .map_err(|e| CasError::Database(format!("pack project release task failed: {e}")))??;

        let pointer_key = project_release_pointer_key(project_ref);
        let (_, notified) = self
            .publish_and_broadcast(
                CasArtifactKind::FunctionBundle,
                Some(project_ref),
                &pointer_key,
                generation.max(1),
                archive,
                json!({
                    "project_ref": project_ref,
                    "member_count": active_members.len(),
                }),
                mesh,
            )
            .await?;
        Ok(notified)
    }

    /// Fetches and verifies the `SCBA` v1 archive for `pointer_key` from CAS (preferring
    /// the PostgreSQL read replica with automatic primary fallback) and unpacks it
    /// atomically into `dest_root`.
    pub async fn materialize_archive_pointer_to_dir(
        &self,
        pointer_key: &str,
        dest_root: &Path,
        min_expected_generation: Option<u64>,
    ) -> Result<Option<(u64, usize)>, CasError> {
        let Some(pointer) = self
            .store()
            .get_pointer(pointer_key, min_expected_generation)
            .await?
        else {
            return Ok(None);
        };
        let Some(archive_bytes) = self
            .store()
            .get_verified_artifact(&pointer.artifact_sha256)
            .await?
        else {
            return Ok(None);
        };
        let written = unpack_cas_directory_archive(&archive_bytes, dest_root).await?;
        Ok(Some((pointer.generation, written)))
    }

    /// Publishes an immutable static frontend deployment archive (`edge/frontend/<project_ref>/<deployment_id>`)
    /// into PostgreSQL CAS and wakes all remote `pingap-edge` nodes via `MeshChannel::EdgeReload`.
    pub async fn publish_frontend_deployment_bundle(
        &self,
        frontends_root: &Path,
        project_ref: &str,
        deployment_id: &str,
        active_release_id: Option<&str>,
        generation: u64,
        mesh: Option<&PeerMeshNode>,
    ) -> Result<usize, CasError> {
        let root = frontends_root.to_path_buf();
        let pref = project_ref.to_owned();
        let dep = deployment_id.to_owned();
        let rel = active_release_id.map(str::to_owned);
        let archive = tokio::task::spawn_blocking(move || {
            pack_frontend_deployment_archive(&root, &pref, &dep, rel.as_deref())
        })
        .await
        .map_err(|e| CasError::Database(format!("pack frontend archive task failed: {e}")))??;

        let pointer_key = frontend_pointer_key(project_ref, deployment_id);
        let (_, notified) = self
            .publish_and_broadcast(
                CasArtifactKind::FrontendBundle,
                Some(project_ref),
                &pointer_key,
                generation.max(1),
                archive,
                json!({
                    "project_ref": project_ref,
                    "deployment_id": deployment_id,
                    "active_release_id": active_release_id.unwrap_or("legacy"),
                }),
                mesh,
            )
            .await?;
        Ok(notified)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cluster_cas::InMemoryClusterCasStore;
    use std::sync::Arc;

    #[tokio::test]
    async fn scba_archive_packs_multi_file_function_release_unpacks_atomically_and_rejects_traversal(
    ) {
        assert!(validate_archive_rel_path("../etc/passwd").is_err());
        assert!(validate_archive_rel_path("/abs/path.js").is_err());
        assert!(validate_archive_rel_path("proj/./bad.js").is_err());
        assert_eq!(
            parse_function_pointer_key("fn:proj_1:orders-api"),
            Some(("proj_1", Some("orders-api")))
        );
        assert_eq!(
            parse_function_pointer_key("fn_release:proj_1"),
            Some(("proj_1", None))
        );

        let src_dir = tempfile::tempdir().unwrap();
        let proj = src_dir.path().join("proj_alpha");
        let ver_src = proj.join(".versions/orders/3/src");
        std::fs::create_dir_all(&ver_src).unwrap();
        std::fs::write(
            proj.join("orders.config.json"),
            br#"{"version":"3","verify_jwt":true,"compat_epoch":2}"#,
        )
        .unwrap();
        std::fs::write(
            proj.join(".project-release.json"),
            br#"{"schema":"supacloud.project-function-release.v1","project_ref":"proj_alpha","members":{}}"#,
        )
        .unwrap();
        std::fs::write(
            proj.join(".versions/orders/3/.supacloud-version.json"),
            br#"{"version":"3","artifact_sha256":"abcd"}"#,
        )
        .unwrap();
        std::fs::write(
            ver_src.join(".supacloud-entry.js"),
            b"export default { fetch() { return new Response('orders-v3'); } };",
        )
        .unwrap();
        std::fs::write(
            ver_src.join("helper.json"),
            br#"{"region":"ap-northeast-1"}"#,
        )
        .unwrap();

        let cas_store = Arc::new(InMemoryClusterCasStore::new());
        let mat = LocalCasMaterializer::new(cas_store);

        mat.publish_function_slug_bundle(
            src_dir.path(),
            "proj_alpha",
            "orders",
            Some("3"),
            7,
            None,
        )
        .await
        .unwrap();

        let remote_dir = tempfile::tempdir().unwrap();
        let (gen, written) = mat
            .materialize_archive_pointer_to_dir(
                &function_pointer_key("proj_alpha", "orders"),
                remote_dir.path(),
                Some(7),
            )
            .await
            .unwrap()
            .expect("pointer found");
        assert_eq!(gen, 7);
        assert_eq!(written, 5);
        assert_eq!(
            std::fs::read_to_string(
                remote_dir
                    .path()
                    .join("proj_alpha/.versions/orders/3/src/.supacloud-entry.js")
            )
            .unwrap(),
            "export default { fetch() { return new Response('orders-v3'); } };"
        );

        // Second materialization skips unchanged files cleanly (0 disk rewrites)
        let (gen2, written2) = mat
            .materialize_archive_pointer_to_dir(
                &function_pointer_key("proj_alpha", "orders"),
                remote_dir.path(),
                Some(7),
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(gen2, 7);
        assert_eq!(written2, 0);
    }
}
