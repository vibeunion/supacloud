//! Immutable static frontend release storage, content-addressed blob store, and `active-release.json`
//! CAS authority engine in Rust.

use crate::tar_zst::{
    build_deterministic_tar_zst_from_blobs, compute_frontend_tree_sha256, is_lower_hex_sha256,
    validate_frontend_manifest_entries, verify_and_extract_tar_zst, FrontendManifestFileEntry,
    FRONTEND_ARCHIVE_FILENAME, FRONTEND_ARCHIVE_FORMAT, FRONTEND_ARCHIVE_MAX_BYTES,
    FRONTEND_BLOB_MAX_BYTES,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::fs::{self, File, OpenOptions};
use std::io::{Cursor, Read, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use uuid::Uuid;

pub const FRONTEND_BASE_DIR: &str = "/var/supacloud/frontends";
pub const FRONTEND_RELEASE_SCHEMA: &str = "supacloud.frontend-release.v2";
pub const FRONTEND_ACTIVE_RELEASE_SCHEMA: &str = "supacloud.frontend-active-release.v1";
pub const FRONTEND_ACTIVATION_CHECKPOINT_SCHEMA: &str = "supacloud.frontend-release-activation.v1";
pub const FRONTEND_BLOB_PLAN_SCHEMA: &str = "supacloud.frontend-blob-plan.v1";
pub const FRONTEND_BLOB_GC_SCHEMA: &str = "supacloud.frontend-blob-gc.v1";
pub const FRONTEND_RELEASE_PRUNE_SCHEMA: &str = "supacloud.frontend-release-prune.v1";
pub const FRONTEND_RELEASE_PRUNE_MAX_KEEP: usize = 1_000;
pub const FRONTEND_RELEASE_LIST_DEFAULT_LIMIT: usize = 50;
pub const FRONTEND_RELEASE_LIST_MAX_LIMIT: usize = 100;
pub const FRONTEND_GATEWAY_DURABILITY_UNKNOWN_CODE: &str = "GATEWAY_DURABILITY_UNKNOWN";

#[derive(Debug, Clone)]
pub struct FrontendReleaseError {
    pub code: &'static str,
    pub status_code: u16,
    pub message: String,
}

impl FrontendReleaseError {
    pub fn new(code: &'static str, status_code: u16, message: impl Into<String>) -> Self {
        Self {
            code,
            status_code,
            message: message.into(),
        }
    }
}

impl std::fmt::Display for FrontendReleaseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for FrontendReleaseError {}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FrontendReleaseRecord {
    pub schema: String,
    pub project_ref: String,
    pub deployment_id: String,
    pub release_id: String,
    pub sha256: String,
    pub tree_sha256: String,
    pub size_bytes: u64,
    pub file_count: usize,
    pub created_at: String,
    pub kind: String,
    pub archive_format: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FrontendActiveReleaseRecord {
    pub schema: String,
    pub project_ref: String,
    pub deployment_id: String,
    pub release_id: String,
    pub sha256: String,
    pub tree_sha256: String,
    pub activation_id: String,
    pub activated_at: String,
    pub mutation_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FrontendReleaseInventory {
    pub project_ref: String,
    pub deployment_id: String,
    pub active_release_id: Option<String>,
    pub active_activation_id: Option<String>,
    pub releases: Vec<FrontendReleaseRecord>,
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FrontendBlobDescriptor {
    pub sha256: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FrontendBlobReleasePlan {
    pub schema: String,
    pub project_ref: String,
    pub deployment_id: String,
    pub tree_sha256: String,
    pub file_count: usize,
    pub total_bytes: u64,
    pub missing_blobs: Vec<FrontendBlobDescriptor>,
    pub existing_release_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FrontendBlobInfo {
    pub sha256: String,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FrontendBlobCommitReceipt {
    pub project_ref: String,
    pub deployment_id: String,
    pub blob: FrontendBlobInfo,
    pub created: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FrontendBlobGcReceipt {
    pub schema: String,
    pub project_ref: String,
    pub deployment_id: String,
    pub retained_blobs: usize,
    pub deleted_blobs: usize,
    pub freed_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FrontendDeploymentMetadata {
    pub id: String,
    pub project_ref: String,
    pub framework: String,
    #[serde(default)]
    pub domain: String,
    #[serde(default)]
    pub custom_domains: Vec<String>,
    #[serde(default)]
    pub https_redirect: Option<bool>,
}

pub fn assert_frontend_identity(
    project_ref: &str,
    deployment_id: &str,
) -> Result<(), FrontendReleaseError> {
    let valid_ref = !project_ref.is_empty()
        && project_ref.len() <= 20
        && project_ref
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    let valid_dep = !deployment_id.is_empty()
        && deployment_id.len() <= 128
        && deployment_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    if !valid_ref || !valid_dep {
        return Err(FrontendReleaseError::new(
            "FRONTEND_RELEASE_IDENTITY_INVALID",
            400,
            "Invalid frontend project or deployment identity",
        ));
    }
    Ok(())
}

pub fn assert_release_id(release_id: &str) -> Result<(), FrontendReleaseError> {
    if !is_lower_hex_sha256(release_id) {
        return Err(FrontendReleaseError::new(
            "FRONTEND_RELEASE_ID_INVALID",
            400,
            "Frontend release_id must be a 64-char lowercase SHA-256 hex digest",
        ));
    }
    Ok(())
}

pub fn is_uuid_v4(candidate: &str) -> bool {
    let bytes = candidate.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (idx, &b) in bytes.iter().enumerate() {
        match idx {
            8 | 13 | 18 | 23 => {
                if b != b'-' {
                    return false;
                }
            }
            14 => {
                if b != b'4' {
                    return false;
                }
            }
            19 => {
                if !matches!(b, b'8' | b'9' | b'a' | b'b') {
                    return false;
                }
            }
            _ => {
                if !(b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
                    return false;
                }
            }
        }
    }
    true
}

pub fn now_iso_millis() -> String {
    let ts = jiff::Timestamp::now();
    let ms = ts.as_millisecond();
    jiff::Timestamp::from_millisecond(ms)
        .unwrap_or(ts)
        .strftime("%Y-%m-%dT%H:%M:%S.%3fZ")
        .to_string()
}

fn is_static_framework(framework: &str) -> Option<bool> {
    match framework {
        "static" | "react" | "vue" | "svelte" | "sveltekit-static" | "astro" => Some(true),
        "nextjs" | "nuxt" | "sveltekit" | "remix" => Some(false),
        _ => None,
    }
}

fn sync_dir(path: &Path) {
    if let Ok(dir) = File::open(path) {
        let _ = dir.sync_all();
    }
}

fn read_regular_file(path: &Path, max_bytes: u64) -> Result<Vec<u8>, FrontendReleaseError> {
    let meta = fs::symlink_metadata(path).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            FrontendReleaseError::new("FRONTEND_RELEASE_NOT_FOUND", 404, "File not found")
        } else {
            FrontendReleaseError::new("FRONTEND_RELEASE_STORAGE_INVALID", 500, e.to_string())
        }
    })?;
    if !meta.file_type().is_file() || meta.len() > max_bytes {
        return Err(FrontendReleaseError::new(
            "FRONTEND_RELEASE_STORAGE_INVALID",
            500,
            "Untrusted or oversized regular file",
        ));
    }
    let mut f = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
        .map_err(|e| {
            FrontendReleaseError::new("FRONTEND_RELEASE_STORAGE_INVALID", 500, e.to_string())
        })?;
    let mut buf = Vec::with_capacity(meta.len() as usize);
    f.read_to_end(&mut buf).map_err(|e| {
        FrontendReleaseError::new("FRONTEND_RELEASE_STORAGE_INVALID", 500, e.to_string())
    })?;
    if buf.len() as u64 != meta.len() {
        return Err(FrontendReleaseError::new(
            "FRONTEND_RELEASE_STORAGE_INVALID",
            500,
            "File size changed while reading",
        ));
    }
    Ok(buf)
}

fn write_atomic_json(
    dir: &Path,
    target_name: &str,
    contents: &[u8],
    mode: u32,
) -> Result<(), FrontendReleaseError> {
    let tmp_name = format!(".frontend-release-{}.tmp", Uuid::new_v4());
    let tmp_path = dir.join(&tmp_name);
    let final_path = dir.join(target_name);
    {
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(mode)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&tmp_path)
            .map_err(|e| {
                FrontendReleaseError::new("FRONTEND_RELEASE_STORAGE_INVALID", 500, e.to_string())
            })?;
        f.write_all(contents).map_err(|e| {
            let _ = fs::remove_file(&tmp_path);
            FrontendReleaseError::new("FRONTEND_RELEASE_STORAGE_INVALID", 500, e.to_string())
        })?;
        let _ = f.set_permissions(fs::Permissions::from_mode(mode));
        f.sync_all().map_err(|e| {
            let _ = fs::remove_file(&tmp_path);
            FrontendReleaseError::new("FRONTEND_RELEASE_STORAGE_INVALID", 500, e.to_string())
        })?;
    }
    fs::rename(&tmp_path, &final_path).map_err(|e| {
        let _ = fs::remove_file(&tmp_path);
        FrontendReleaseError::new("FRONTEND_RELEASE_STORAGE_INVALID", 500, e.to_string())
    })?;
    sync_dir(dir);
    Ok(())
}

fn freeze_tree(root: &Path, freeze_self_dir: bool) -> Result<(), FrontendReleaseError> {
    let meta = fs::symlink_metadata(root).map_err(|e| {
        FrontendReleaseError::new("FRONTEND_RELEASE_STORAGE_INVALID", 500, e.to_string())
    })?;
    if meta.file_type().is_symlink() {
        return Err(FrontendReleaseError::new(
            "FRONTEND_RELEASE_STORAGE_INVALID",
            500,
            "Release tree contains symlink",
        ));
    }
    if meta.is_dir() {
        for entry in fs::read_dir(root).map_err(|e| {
            FrontendReleaseError::new("FRONTEND_RELEASE_STORAGE_INVALID", 500, e.to_string())
        })? {
            let entry = entry.map_err(|e| {
                FrontendReleaseError::new("FRONTEND_RELEASE_STORAGE_INVALID", 500, e.to_string())
            })?;
            freeze_tree(&entry.path(), true)?;
        }
        if freeze_self_dir {
            fs::set_permissions(root, fs::Permissions::from_mode(0o555)).map_err(|e| {
                FrontendReleaseError::new("FRONTEND_RELEASE_STORAGE_INVALID", 500, e.to_string())
            })?;
        }
        sync_dir(root);
    } else if meta.is_file() {
        fs::set_permissions(root, fs::Permissions::from_mode(0o444)).map_err(|e| {
            FrontendReleaseError::new("FRONTEND_RELEASE_STORAGE_INVALID", 500, e.to_string())
        })?;
    } else {
        return Err(FrontendReleaseError::new(
            "FRONTEND_RELEASE_STORAGE_INVALID",
            500,
            "Release tree contains non-regular entry",
        ));
    }
    Ok(())
}

pub fn unfreeze_and_remove_tree(root: &Path) {
    fn unfreeze(p: &Path) {
        if let Ok(meta) = fs::symlink_metadata(p) {
            if meta.is_dir() {
                let _ = fs::set_permissions(p, fs::Permissions::from_mode(0o700));
                if let Ok(entries) = fs::read_dir(p) {
                    for entry in entries.flatten() {
                        unfreeze(&entry.path());
                    }
                }
            } else if meta.is_file() {
                let _ = fs::set_permissions(p, fs::Permissions::from_mode(0o600));
            }
        }
    }
    unfreeze(root);
    let _ = fs::remove_dir_all(root);
}

pub fn walk_tree_manifest(
    root: &Path,
) -> Result<Vec<FrontendManifestFileEntry>, FrontendReleaseError> {
    fn visit(
        base: &Path,
        dir: &Path,
        out: &mut Vec<FrontendManifestFileEntry>,
    ) -> Result<(), FrontendReleaseError> {
        for entry in fs::read_dir(dir).map_err(|e| {
            FrontendReleaseError::new("FRONTEND_RELEASE_STORAGE_INVALID", 500, e.to_string())
        })? {
            let entry = entry.map_err(|e| {
                FrontendReleaseError::new("FRONTEND_RELEASE_STORAGE_INVALID", 500, e.to_string())
            })?;
            let path = entry.path();
            let meta = fs::symlink_metadata(&path).map_err(|e| {
                FrontendReleaseError::new("FRONTEND_RELEASE_STORAGE_INVALID", 500, e.to_string())
            })?;
            if meta.file_type().is_symlink() {
                return Err(FrontendReleaseError::new(
                    "FRONTEND_RELEASE_STORAGE_INVALID",
                    500,
                    "Frontend release contains a symbolic link",
                ));
            }
            if meta.is_dir() {
                visit(base, &path, out)?;
            } else if meta.is_file() {
                let bytes = read_regular_file(&path, FRONTEND_BLOB_MAX_BYTES)?;
                let rel = path
                    .strip_prefix(base)
                    .map_err(|_| {
                        FrontendReleaseError::new(
                            "FRONTEND_RELEASE_STORAGE_INVALID",
                            500,
                            "Path prefix mismatch",
                        )
                    })?
                    .to_string_lossy()
                    .replace('\\', "/");
                let mut h = Sha256::new();
                h.update(&bytes);
                out.push(FrontendManifestFileEntry {
                    path: rel,
                    sha256: hex::encode(h.finalize()),
                    size: bytes.len() as u64,
                });
            } else {
                return Err(FrontendReleaseError::new(
                    "FRONTEND_RELEASE_STORAGE_INVALID",
                    500,
                    "Frontend release contains non-regular file",
                ));
            }
        }
        Ok(())
    }
    let mut files = Vec::new();
    visit(root, root, &mut files)?;
    files.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(files)
}

fn dir_regular_bytes(root: &Path) -> Result<u64, FrontendReleaseError> {
    let meta = fs::symlink_metadata(root).map_err(|e| {
        FrontendReleaseError::new("FRONTEND_RELEASE_STORAGE_INVALID", 500, e.to_string())
    })?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(FrontendReleaseError::new(
            "FRONTEND_RELEASE_STORAGE_INVALID",
            500,
            "Untrusted release directory",
        ));
    }
    let mut total = 0u64;
    for entry in fs::read_dir(root).map_err(|e| {
        FrontendReleaseError::new("FRONTEND_RELEASE_STORAGE_INVALID", 500, e.to_string())
    })? {
        let entry = entry.map_err(|e| {
            FrontendReleaseError::new("FRONTEND_RELEASE_STORAGE_INVALID", 500, e.to_string())
        })?;
        let p = entry.path();
        let m = fs::symlink_metadata(&p).map_err(|e| {
            FrontendReleaseError::new("FRONTEND_RELEASE_STORAGE_INVALID", 500, e.to_string())
        })?;
        if m.file_type().is_symlink() {
            return Err(FrontendReleaseError::new(
                "FRONTEND_RELEASE_STORAGE_INVALID",
                500,
                "Release directory contains symlink",
            ));
        }
        if m.is_dir() {
            total += dir_regular_bytes(&p)?;
        } else if m.is_file() {
            total += m.len();
        }
    }
    Ok(total)
}

#[derive(Debug, Clone)]
pub struct FrontendReleaseStorage {
    base_dir: PathBuf,
}

impl FrontendReleaseStorage {
    pub fn new(base_dir: impl Into<PathBuf>) -> Self {
        Self {
            base_dir: base_dir.into(),
        }
    }

    pub fn base_dir(&self) -> &Path {
        &self.base_dir
    }

    pub fn deployment_dir(&self, project_ref: &str, deployment_id: &str) -> PathBuf {
        self.base_dir.join(project_ref).join(deployment_id)
    }

    pub fn releases_dir(&self, project_ref: &str, deployment_id: &str) -> PathBuf {
        self.deployment_dir(project_ref, deployment_id)
            .join("releases")
    }

    pub fn release_dir(&self, project_ref: &str, deployment_id: &str, release_id: &str) -> PathBuf {
        self.releases_dir(project_ref, deployment_id)
            .join(release_id)
    }

    pub fn release_build_dir(
        &self,
        project_ref: &str,
        deployment_id: &str,
        release_id: &str,
    ) -> PathBuf {
        self.release_dir(project_ref, deployment_id, release_id)
            .join("build")
    }

    pub fn legacy_build_dir(&self, project_ref: &str, deployment_id: &str) -> PathBuf {
        self.deployment_dir(project_ref, deployment_id)
            .join("build")
    }

    pub fn active_path(&self, project_ref: &str, deployment_id: &str) -> PathBuf {
        self.deployment_dir(project_ref, deployment_id)
            .join("active-release.json")
    }

    pub fn blobs_dir(&self, project_ref: &str, deployment_id: &str) -> PathBuf {
        self.deployment_dir(project_ref, deployment_id)
            .join("blobs")
    }

    pub fn deployment(
        &self,
        project_ref: &str,
        deployment_id: &str,
    ) -> Result<FrontendDeploymentMetadata, FrontendReleaseError> {
        assert_frontend_identity(project_ref, deployment_id)?;
        let dep_dir = self.deployment_dir(project_ref, deployment_id);
        let dep_json_path = dep_dir.join("deployment.json");
        let bytes = read_regular_file(&dep_json_path, 256 * 1024).map_err(|e| {
            if e.status_code == 404 {
                FrontendReleaseError::new(
                    "FRONTEND_RELEASE_DEPLOYMENT_NOT_FOUND",
                    404,
                    "Frontend deployment not found",
                )
            } else {
                e
            }
        })?;
        let dep: FrontendDeploymentMetadata = serde_json::from_slice(&bytes).map_err(|_| {
            FrontendReleaseError::new(
                "FRONTEND_RELEASE_DEPLOYMENT_INVALID",
                500,
                "Frontend deployment metadata is invalid",
            )
        })?;
        let Some(is_static) = is_static_framework(&dep.framework) else {
            return Err(FrontendReleaseError::new(
                "FRONTEND_RELEASE_DEPLOYMENT_INVALID",
                500,
                "Frontend deployment framework is invalid",
            ));
        };
        if dep.project_ref != project_ref || dep.id != deployment_id {
            return Err(FrontendReleaseError::new(
                "FRONTEND_RELEASE_DEPLOYMENT_INVALID",
                500,
                "Frontend deployment metadata identity mismatch",
            ));
        }
        if !is_static {
            return Err(FrontendReleaseError::new(
                "FRONTEND_RELEASE_SSR_UNSUPPORTED",
                409,
                "Immutable frontend releases support prebuilt static deployments only",
            ));
        }
        Ok(dep)
    }

    pub fn assert_mutation_supported(
        &self,
        project_ref: &str,
        deployment_id: &str,
    ) -> Result<(), FrontendReleaseError> {
        let _ = self.deployment(project_ref, deployment_id)?;
        Ok(())
    }

    fn ensure_private_dir(&self, dir: &Path) -> Result<(), FrontendReleaseError> {
        fs::create_dir_all(dir).map_err(|e| {
            FrontendReleaseError::new("FRONTEND_RELEASE_STORAGE_INVALID", 500, e.to_string())
        })?;
        let meta = fs::symlink_metadata(dir).map_err(|e| {
            FrontendReleaseError::new("FRONTEND_RELEASE_STORAGE_INVALID", 500, e.to_string())
        })?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(FrontendReleaseError::new(
                "FRONTEND_RELEASE_STORAGE_UNTRUSTED",
                500,
                "Directory is a symlink or non-directory",
            ));
        }
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).map_err(|e| {
            FrontendReleaseError::new("FRONTEND_RELEASE_STORAGE_INVALID", 500, e.to_string())
        })?;
        sync_dir(dir);
        Ok(())
    }

    pub fn create_release_from_bytes(
        &self,
        project_ref: &str,
        deployment_id: &str,
        archive_bytes: &[u8],
        expected_sha256: Option<&str>,
    ) -> Result<FrontendReleaseRecord, FrontendReleaseError> {
        self.assert_mutation_supported(project_ref, deployment_id)?;
        if archive_bytes.is_empty() {
            return Err(FrontendReleaseError::new(
                "FRONTEND_RELEASE_ARCHIVE_INVALID",
                400,
                "Frontend release archive is empty",
            ));
        }
        if archive_bytes.len() as u64 > FRONTEND_ARCHIVE_MAX_BYTES {
            return Err(FrontendReleaseError::new(
                "FRONTEND_RELEASE_ARCHIVE_TOO_LARGE",
                413,
                format!("Frontend release archive exceeds {FRONTEND_ARCHIVE_MAX_BYTES} bytes"),
            ));
        }
        let mut h = Sha256::new();
        h.update(archive_bytes);
        let release_id = hex::encode(h.finalize());
        if let Some(exp) = expected_sha256.filter(|s| !s.is_empty()) {
            if !is_lower_hex_sha256(exp) {
                return Err(FrontendReleaseError::new(
                    "FRONTEND_RELEASE_SHA_INVALID",
                    400,
                    "Invalid expected SHA-256 header",
                ));
            }
            if exp != release_id {
                return Err(FrontendReleaseError::new(
                    "FRONTEND_RELEASE_SHA_MISMATCH",
                    400,
                    "Frontend release archive digest does not match X-Supacloud-Content-Sha256",
                ));
            }
        }

        let releases_dir = self.releases_dir(project_ref, deployment_id);
        self.ensure_private_dir(&releases_dir)?;
        let staging_root = releases_dir.join(".staging");
        self.ensure_private_dir(&staging_root)?;

        let staging_dir = tempfile::Builder::new()
            .prefix("upload-")
            .tempdir_in(&staging_root)
            .map_err(|e| {
                FrontendReleaseError::new("FRONTEND_RELEASE_STORAGE_INVALID", 500, e.to_string())
            })?;
        let artifact_dir = staging_dir.path().join("artifact");
        let build_dir = artifact_dir.join("build");
        fs::create_dir_all(&build_dir).map_err(|e| {
            FrontendReleaseError::new("FRONTEND_RELEASE_STORAGE_INVALID", 500, e.to_string())
        })?;
        let _ = fs::set_permissions(&artifact_dir, fs::Permissions::from_mode(0o700));
        let _ = fs::set_permissions(&build_dir, fs::Permissions::from_mode(0o700));

        let extracted = verify_and_extract_tar_zst(Cursor::new(archive_bytes), Some(&build_dir))
            .map_err(|msg| {
                FrontendReleaseError::new("FRONTEND_RELEASE_ARCHIVE_INVALID", 400, msg)
            })?;

        write_atomic_json(
            &artifact_dir,
            FRONTEND_ARCHIVE_FILENAME,
            archive_bytes,
            0o600,
        )?;

        let tree_files = walk_tree_manifest(&build_dir)?;
        if tree_files.len() != extracted.len() {
            return Err(FrontendReleaseError::new(
                "FRONTEND_RELEASE_STORAGE_INVALID",
                500,
                "Extracted file count mismatch",
            ));
        }
        let tree_sha = compute_frontend_tree_sha256(&tree_files).map_err(|msg| {
            FrontendReleaseError::new("FRONTEND_RELEASE_STORAGE_INVALID", 500, msg)
        })?;

        let record = FrontendReleaseRecord {
            schema: FRONTEND_RELEASE_SCHEMA.to_owned(),
            project_ref: project_ref.to_owned(),
            deployment_id: deployment_id.to_owned(),
            release_id: release_id.clone(),
            sha256: release_id.clone(),
            tree_sha256: tree_sha,
            size_bytes: archive_bytes.len() as u64,
            file_count: tree_files.len(),
            created_at: now_iso_millis(),
            kind: "prebuilt_static".to_owned(),
            archive_format: FRONTEND_ARCHIVE_FORMAT.to_owned(),
        };
        let mut json_bytes = serde_json::to_vec(&record).map_err(|e| {
            FrontendReleaseError::new("FRONTEND_RELEASE_STORAGE_INVALID", 500, e.to_string())
        })?;
        json_bytes.push(b'\n');
        write_atomic_json(&artifact_dir, "release.json", &json_bytes, 0o600)?;
        freeze_tree(&artifact_dir, false)?;

        let final_dir = self.release_dir(project_ref, deployment_id, &release_id);
        match fs::rename(&artifact_dir, &final_dir) {
            Ok(()) => {
                fs::set_permissions(&final_dir, fs::Permissions::from_mode(0o555)).map_err(
                    |e| {
                        FrontendReleaseError::new(
                            "FRONTEND_RELEASE_STORAGE_INVALID",
                            500,
                            e.to_string(),
                        )
                    },
                )?;
                sync_dir(&releases_dir);
                let read_back = self.release_record(project_ref, deployment_id, &release_id)?;
                if read_back.tree_sha256 != record.tree_sha256 {
                    return Err(FrontendReleaseError::new(
                        "FRONTEND_RELEASE_STORAGE_INVALID",
                        500,
                        "Frontend release publish read-back failed",
                    ));
                }
                Ok(read_back)
            }
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::AlreadyExists | std::io::ErrorKind::DirectoryNotEmpty
                ) || final_dir.exists() =>
            {
                unfreeze_and_remove_tree(&artifact_dir);
                self.release_record(project_ref, deployment_id, &release_id)
            }
            Err(e) => {
                unfreeze_and_remove_tree(&artifact_dir);
                Err(FrontendReleaseError::new(
                    "FRONTEND_RELEASE_STORAGE_INVALID",
                    500,
                    e.to_string(),
                ))
            }
        }
    }

    pub fn release_metadata_only(
        &self,
        project_ref: &str,
        deployment_id: &str,
        release_id: &str,
    ) -> Result<FrontendReleaseRecord, FrontendReleaseError> {
        assert_frontend_identity(project_ref, deployment_id)?;
        assert_release_id(release_id)?;
        let rel_dir = self.release_dir(project_ref, deployment_id, release_id);
        let dir_meta = fs::symlink_metadata(&rel_dir).map_err(|_| {
            FrontendReleaseError::new(
                "FRONTEND_RELEASE_NOT_FOUND",
                404,
                "Frontend release not found",
            )
        })?;
        if dir_meta.file_type().is_symlink()
            || !dir_meta.is_dir()
            || (dir_meta.permissions().mode() & 0o222) != 0
        {
            return Err(FrontendReleaseError::new(
                "FRONTEND_RELEASE_NOT_FOUND",
                404,
                "Frontend release not found or writable",
            ));
        }
        let bytes = read_regular_file(&rel_dir.join("release.json"), 65_536)?;
        let record: FrontendReleaseRecord = serde_json::from_slice(&bytes).map_err(|_| {
            FrontendReleaseError::new(
                "FRONTEND_RELEASE_STORAGE_INVALID",
                500,
                "Malformed release.json",
            )
        })?;
        if record.schema != FRONTEND_RELEASE_SCHEMA
            || record.project_ref != project_ref
            || record.deployment_id != deployment_id
            || record.release_id != release_id
            || record.sha256 != release_id
            || !is_lower_hex_sha256(&record.tree_sha256)
            || record.kind != "prebuilt_static"
            || record.archive_format != FRONTEND_ARCHIVE_FORMAT
        {
            return Err(FrontendReleaseError::new(
                "FRONTEND_RELEASE_STORAGE_INVALID",
                500,
                "Frontend release metadata failed integrity validation",
            ));
        }
        Ok(record)
    }

    pub fn release_record(
        &self,
        project_ref: &str,
        deployment_id: &str,
        release_id: &str,
    ) -> Result<FrontendReleaseRecord, FrontendReleaseError> {
        let _ = self.deployment(project_ref, deployment_id)?;
        let metadata = self.release_metadata_only(project_ref, deployment_id, release_id)?;
        let rel_dir = self.release_dir(project_ref, deployment_id, release_id);
        let archive_bytes = read_regular_file(
            &rel_dir.join(FRONTEND_ARCHIVE_FILENAME),
            FRONTEND_ARCHIVE_MAX_BYTES,
        )?;
        let mut h = Sha256::new();
        h.update(&archive_bytes);
        if hex::encode(h.finalize()) != metadata.sha256
            || archive_bytes.len() as u64 != metadata.size_bytes
        {
            return Err(FrontendReleaseError::new(
                "FRONTEND_RELEASE_STORAGE_INVALID",
                500,
                "Frontend release archive digest mismatch",
            ));
        }
        let build_dir = self.release_build_dir(project_ref, deployment_id, release_id);
        let files = walk_tree_manifest(&build_dir)?;
        let tree_sha = compute_frontend_tree_sha256(&files).map_err(|msg| {
            FrontendReleaseError::new("FRONTEND_RELEASE_STORAGE_INVALID", 500, msg)
        })?;
        if files.len() != metadata.file_count
            || tree_sha != metadata.tree_sha256
            || !files.iter().any(|f| f.path == "index.html")
        {
            return Err(FrontendReleaseError::new(
                "FRONTEND_RELEASE_STORAGE_INVALID",
                500,
                "Frontend release extracted build tree digest mismatch",
            ));
        }
        Ok(metadata)
    }

    pub fn retained_release_ids(
        &self,
        project_ref: &str,
        deployment_id: &str,
    ) -> Result<Vec<String>, FrontendReleaseError> {
        let _ = self.deployment(project_ref, deployment_id)?;
        let releases_dir = self.releases_dir(project_ref, deployment_id);
        let entries = match fs::read_dir(&releases_dir) {
            Ok(rd) => rd,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => {
                return Err(FrontendReleaseError::new(
                    "FRONTEND_RELEASE_STORAGE_INVALID",
                    500,
                    e.to_string(),
                ))
            }
        };
        let mut ids = Vec::new();
        for entry in entries {
            let entry = entry.map_err(|e| {
                FrontendReleaseError::new("FRONTEND_RELEASE_STORAGE_INVALID", 500, e.to_string())
            })?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if name == ".staging" {
                continue;
            }
            let ft = entry.file_type().map_err(|e| {
                FrontendReleaseError::new("FRONTEND_RELEASE_STORAGE_INVALID", 500, e.to_string())
            })?;
            if !ft.is_dir() || ft.is_symlink() || !is_lower_hex_sha256(&name) {
                return Err(FrontendReleaseError::new(
                    "FRONTEND_RELEASE_STORAGE_INVALID",
                    500,
                    "Frontend release inventory contains an invalid entry",
                ));
            }
            ids.push(name);
        }
        ids.sort();
        Ok(ids)
    }

    pub fn release_storage_bytes(
        &self,
        project_ref: &str,
        deployment_id: &str,
        release_id: &str,
    ) -> Result<u64, FrontendReleaseError> {
        dir_regular_bytes(&self.release_dir(project_ref, deployment_id, release_id))
    }

    pub fn delete_release(
        &self,
        project_ref: &str,
        deployment_id: &str,
        release_id: &str,
    ) -> Result<u64, FrontendReleaseError> {
        assert_release_id(release_id)?;
        let releases_dir = self.releases_dir(project_ref, deployment_id);
        let staging_dir = releases_dir.join(".staging");
        self.ensure_private_dir(&staging_dir)?;
        let target = self.release_dir(project_ref, deployment_id, release_id);
        let freed = dir_regular_bytes(&target)?;
        let _ = fs::set_permissions(&target, fs::Permissions::from_mode(0o700));
        let quarantine = staging_dir.join(format!(".quarantine-{release_id}-{}", Uuid::new_v4()));
        fs::rename(&target, &quarantine).map_err(|e| {
            let _ = fs::set_permissions(&target, fs::Permissions::from_mode(0o555));
            FrontendReleaseError::new("FRONTEND_RELEASE_STORAGE_INVALID", 500, e.to_string())
        })?;
        sync_dir(&releases_dir);
        unfreeze_and_remove_tree(&quarantine);
        sync_dir(&staging_dir);
        Ok(freed)
    }

    pub fn active_release(
        &self,
        project_ref: &str,
        deployment_id: &str,
    ) -> Result<Option<FrontendActiveReleaseRecord>, FrontendReleaseError> {
        assert_frontend_identity(project_ref, deployment_id)?;
        let path = self.active_path(project_ref, deployment_id);
        let bytes = match read_regular_file(&path, 65_536) {
            Ok(b) => b,
            Err(e) if e.status_code == 404 => return Ok(None),
            Err(e) => return Err(e),
        };
        let active: FrontendActiveReleaseRecord = serde_json::from_slice(&bytes).map_err(|_| {
            FrontendReleaseError::new(
                "FRONTEND_RELEASE_AUTHORITY_INVALID",
                500,
                "Malformed active-release.json",
            )
        })?;
        if active.schema != FRONTEND_ACTIVE_RELEASE_SCHEMA
            || active.project_ref != project_ref
            || active.deployment_id != deployment_id
            || !is_uuid_v4(&active.activation_id)
            || !is_uuid_v4(&active.mutation_id)
        {
            return Err(FrontendReleaseError::new(
                "FRONTEND_RELEASE_AUTHORITY_INVALID",
                500,
                "Frontend active release identity is invalid",
            ));
        }
        let rel = self.release_record(project_ref, deployment_id, &active.release_id)?;
        if rel.sha256 != active.sha256 || rel.tree_sha256 != active.tree_sha256 {
            return Err(FrontendReleaseError::new(
                "FRONTEND_RELEASE_AUTHORITY_INVALID",
                500,
                "Active release authority digest does not match immutable release",
            ));
        }
        Ok(Some(active))
    }

    pub fn write_active_release(
        &self,
        project_ref: &str,
        deployment_id: &str,
        record: Option<&FrontendActiveReleaseRecord>,
    ) -> Result<(), FrontendReleaseError> {
        assert_frontend_identity(project_ref, deployment_id)?;
        let dep_dir = self.deployment_dir(project_ref, deployment_id);
        match record {
            Some(rec) => {
                let mut bytes = serde_json::to_vec(rec).map_err(|e| {
                    FrontendReleaseError::new(
                        "FRONTEND_RELEASE_AUTHORITY_INVALID",
                        500,
                        e.to_string(),
                    )
                })?;
                bytes.push(b'\n');
                write_atomic_json(&dep_dir, "active-release.json", &bytes, 0o600)?;
            }
            None => {
                let p = self.active_path(project_ref, deployment_id);
                if let Err(e) = fs::remove_file(&p) {
                    if e.kind() != std::io::ErrorKind::NotFound {
                        return Err(FrontendReleaseError::new(
                            "FRONTEND_RELEASE_STORAGE_INVALID",
                            500,
                            e.to_string(),
                        ));
                    }
                }
                sync_dir(&dep_dir);
            }
        }
        Ok(())
    }

    pub fn compare_and_swap_active_release(
        &self,
        project_ref: &str,
        deployment_id: &str,
        expected_release_id: &str,
        expected_activation_id: &str,
        next: &FrontendActiveReleaseRecord,
    ) -> Result<Option<FrontendActiveReleaseRecord>, FrontendReleaseError> {
        let current = self.active_release(project_ref, deployment_id)?;
        let cur_rel = current
            .as_ref()
            .map(|c| c.release_id.as_str())
            .unwrap_or("absent");
        let cur_act = current
            .as_ref()
            .map(|c| c.activation_id.as_str())
            .unwrap_or("absent");
        if cur_rel != expected_release_id || cur_act != expected_activation_id {
            return Err(FrontendReleaseError::new(
                "FRONTEND_RELEASE_CAS_CONFLICT",
                409,
                "Active frontend release changed before CAS commit",
            ));
        }
        self.write_active_release(project_ref, deployment_id, Some(next))?;
        Ok(current)
    }

    pub fn active_build_dir(
        &self,
        project_ref: &str,
        deployment_id: &str,
    ) -> Result<Option<String>, FrontendReleaseError> {
        Ok(self.active_release(project_ref, deployment_id)?.map(|a| {
            self.release_build_dir(project_ref, deployment_id, &a.release_id)
                .to_string_lossy()
                .into_owned()
        }))
    }

    pub fn has_active_release(
        &self,
        project_ref: &str,
        deployment_id: &str,
    ) -> Result<bool, FrontendReleaseError> {
        Ok(self.active_release(project_ref, deployment_id)?.is_some())
    }

    pub fn list_releases(
        &self,
        project_ref: &str,
        deployment_id: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<FrontendReleaseInventory, FrontendReleaseError> {
        let _ = self.deployment(project_ref, deployment_id)?;
        if limit == 0
            || limit > FRONTEND_RELEASE_LIST_MAX_LIMIT
            || cursor.is_some_and(|c| !is_lower_hex_sha256(c))
        {
            return Err(FrontendReleaseError::new(
                "FRONTEND_RELEASE_PAGE_INVALID",
                400,
                format!("Frontend release page limit must be 1-{FRONTEND_RELEASE_LIST_MAX_LIMIT}"),
            ));
        }
        let ids = self.retained_release_ids(project_ref, deployment_id)?;
        let filtered: Vec<&String> = match cursor {
            Some(c) => ids.iter().filter(|id| id.as_str() > c).collect(),
            None => ids.iter().collect(),
        };
        let has_more = filtered.len() > limit;
        let selected = &filtered[..filtered.len().min(limit)];
        let mut releases = Vec::with_capacity(selected.len());
        for id in selected {
            releases.push(self.release_record(project_ref, deployment_id, id)?);
        }
        let active = self.active_release(project_ref, deployment_id)?;
        Ok(FrontendReleaseInventory {
            project_ref: project_ref.to_owned(),
            deployment_id: deployment_id.to_owned(),
            active_release_id: active.as_ref().map(|a| a.release_id.clone()),
            active_activation_id: active.as_ref().map(|a| a.activation_id.clone()),
            releases,
            next_cursor: if has_more {
                selected.last().map(|s| (*s).clone())
            } else {
                None
            },
        })
    }

    pub fn has_verified_blob(
        &self,
        project_ref: &str,
        deployment_id: &str,
        sha256: &str,
        expected_size: u64,
    ) -> bool {
        let blob_path = self.blobs_dir(project_ref, deployment_id).join(sha256);
        let Ok(bytes) = read_regular_file(&blob_path, FRONTEND_BLOB_MAX_BYTES) else {
            return false;
        };
        if bytes.len() as u64 != expected_size {
            return false;
        }
        let mut h = Sha256::new();
        h.update(&bytes);
        hex::encode(h.finalize()) == sha256
    }

    pub fn plan_blob_release(
        &self,
        project_ref: &str,
        deployment_id: &str,
        entries: &[FrontendManifestFileEntry],
    ) -> Result<FrontendBlobReleasePlan, FrontendReleaseError> {
        self.assert_mutation_supported(project_ref, deployment_id)?;
        let sorted = validate_frontend_manifest_entries(entries).map_err(|msg| {
            FrontendReleaseError::new("FRONTEND_RELEASE_MANIFEST_INVALID", 400, msg)
        })?;
        let tree_sha = compute_frontend_tree_sha256(&sorted).map_err(|msg| {
            FrontendReleaseError::new("FRONTEND_RELEASE_MANIFEST_INVALID", 400, msg)
        })?;
        let total_bytes: u64 = sorted.iter().map(|e| e.size).sum();

        let mut seen = BTreeSet::new();
        let mut missing = Vec::new();
        for entry in &sorted {
            if seen.insert(entry.sha256.clone())
                && !self.has_verified_blob(project_ref, deployment_id, &entry.sha256, entry.size)
            {
                missing.push(FrontendBlobDescriptor {
                    sha256: entry.sha256.clone(),
                    size: entry.size,
                });
            }
        }

        let mut existing_release_id = None;
        for rel_id in self.retained_release_ids(project_ref, deployment_id)? {
            if let Ok(meta) = self.release_metadata_only(project_ref, deployment_id, &rel_id) {
                if meta.tree_sha256 == tree_sha
                    && self
                        .release_record(project_ref, deployment_id, &rel_id)
                        .is_ok()
                {
                    existing_release_id = Some(rel_id);
                    break;
                }
            }
        }

        Ok(FrontendBlobReleasePlan {
            schema: FRONTEND_BLOB_PLAN_SCHEMA.to_owned(),
            project_ref: project_ref.to_owned(),
            deployment_id: deployment_id.to_owned(),
            tree_sha256: tree_sha,
            file_count: sorted.len(),
            total_bytes,
            missing_blobs: missing,
            existing_release_id,
        })
    }

    pub fn commit_blob_bytes(
        &self,
        project_ref: &str,
        deployment_id: &str,
        blob_sha256: &str,
        bytes: &[u8],
        expected_sha256: Option<&str>,
    ) -> Result<FrontendBlobCommitReceipt, FrontendReleaseError> {
        self.assert_mutation_supported(project_ref, deployment_id)?;
        if !is_lower_hex_sha256(blob_sha256) {
            return Err(FrontendReleaseError::new(
                "FRONTEND_RELEASE_BLOB_INVALID",
                400,
                "Invalid blob SHA-256 parameter",
            ));
        }
        if bytes.len() as u64 > FRONTEND_BLOB_MAX_BYTES {
            return Err(FrontendReleaseError::new(
                "FRONTEND_RELEASE_BLOB_TOO_LARGE",
                413,
                format!("Frontend blob exceeds {FRONTEND_BLOB_MAX_BYTES} bytes"),
            ));
        }
        let mut h = Sha256::new();
        h.update(bytes);
        let actual_sha = hex::encode(h.finalize());
        let expected = expected_sha256
            .filter(|s| !s.is_empty())
            .unwrap_or(blob_sha256);
        if actual_sha != blob_sha256 || actual_sha != expected {
            return Err(FrontendReleaseError::new(
                "FRONTEND_RELEASE_SHA_MISMATCH",
                400,
                "Frontend blob digest mismatch",
            ));
        }
        let blobs_dir = self.blobs_dir(project_ref, deployment_id);
        self.ensure_private_dir(&blobs_dir)?;
        if self.has_verified_blob(project_ref, deployment_id, blob_sha256, bytes.len() as u64) {
            return Ok(FrontendBlobCommitReceipt {
                project_ref: project_ref.to_owned(),
                deployment_id: deployment_id.to_owned(),
                blob: FrontendBlobInfo {
                    sha256: blob_sha256.to_owned(),
                    size_bytes: bytes.len() as u64,
                },
                created: false,
            });
        }
        write_atomic_json(&blobs_dir, blob_sha256, bytes, 0o444)?;
        Ok(FrontendBlobCommitReceipt {
            project_ref: project_ref.to_owned(),
            deployment_id: deployment_id.to_owned(),
            blob: FrontendBlobInfo {
                sha256: blob_sha256.to_owned(),
                size_bytes: bytes.len() as u64,
            },
            created: true,
        })
    }

    pub fn assemble_release_from_blobs(
        &self,
        project_ref: &str,
        deployment_id: &str,
        entries: &[FrontendManifestFileEntry],
    ) -> Result<FrontendReleaseRecord, FrontendReleaseError> {
        self.assert_mutation_supported(project_ref, deployment_id)?;
        let sorted = validate_frontend_manifest_entries(entries).map_err(|msg| {
            FrontendReleaseError::new("FRONTEND_RELEASE_MANIFEST_INVALID", 400, msg)
        })?;
        let expected_tree_sha = compute_frontend_tree_sha256(&sorted).map_err(|msg| {
            FrontendReleaseError::new("FRONTEND_RELEASE_MANIFEST_INVALID", 400, msg)
        })?;
        let blobs_dir = self.blobs_dir(project_ref, deployment_id);
        let mut seen = BTreeSet::new();
        for entry in &sorted {
            if seen.insert(entry.sha256.clone())
                && !self.has_verified_blob(project_ref, deployment_id, &entry.sha256, entry.size)
            {
                return Err(FrontendReleaseError::new(
                    "FRONTEND_RELEASE_BLOBS_MISSING",
                    409,
                    format!("Missing uploaded frontend blob {}", entry.sha256),
                ));
            }
        }
        let archive_bytes =
            build_deterministic_tar_zst_from_blobs(&blobs_dir, &sorted).map_err(|msg| {
                FrontendReleaseError::new("FRONTEND_RELEASE_STORAGE_INVALID", 500, msg)
            })?;
        let release =
            self.create_release_from_bytes(project_ref, deployment_id, &archive_bytes, None)?;
        if release.tree_sha256 != expected_tree_sha || release.file_count != sorted.len() {
            return Err(FrontendReleaseError::new(
                "FRONTEND_RELEASE_STORAGE_INVALID",
                500,
                "Frontend assembled release does not match verified manifest",
            ));
        }
        Ok(release)
    }

    pub fn gc_unreferenced_blobs(
        &self,
        project_ref: &str,
        deployment_id: &str,
    ) -> Result<FrontendBlobGcReceipt, FrontendReleaseError> {
        self.assert_mutation_supported(project_ref, deployment_id)?;
        let active = self.active_release(project_ref, deployment_id)?;
        let release_ids = self.retained_release_ids(project_ref, deployment_id)?;
        if let Some(ref act) = active {
            if !release_ids.contains(&act.release_id) {
                return Err(FrontendReleaseError::new(
                    "FRONTEND_RELEASE_AUTHORITY_INVALID",
                    500,
                    "Active frontend release is absent from retained inventory",
                ));
            }
        }
        let mut referenced = BTreeSet::new();
        for rel_id in &release_ids {
            let _ = self.release_record(project_ref, deployment_id, rel_id)?;
            for file in
                walk_tree_manifest(&self.release_build_dir(project_ref, deployment_id, rel_id))?
            {
                referenced.insert(file.sha256);
            }
        }
        let blobs_dir = self.blobs_dir(project_ref, deployment_id);
        let entries = match fs::read_dir(&blobs_dir) {
            Ok(rd) => rd,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Ok(FrontendBlobGcReceipt {
                    schema: FRONTEND_BLOB_GC_SCHEMA.to_owned(),
                    project_ref: project_ref.to_owned(),
                    deployment_id: deployment_id.to_owned(),
                    retained_blobs: 0,
                    deleted_blobs: 0,
                    freed_bytes: 0,
                })
            }
            Err(e) => {
                return Err(FrontendReleaseError::new(
                    "FRONTEND_RELEASE_STORAGE_INVALID",
                    500,
                    e.to_string(),
                ))
            }
        };
        let mut retained_blobs = 0usize;
        let mut deleted_blobs = 0usize;
        let mut freed_bytes = 0u64;
        for entry in entries {
            let entry = entry.map_err(|e| {
                FrontendReleaseError::new("FRONTEND_RELEASE_STORAGE_INVALID", 500, e.to_string())
            })?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if name == ".staging" || name.starts_with(".frontend-release-") {
                continue;
            }
            let p = entry.path();
            let meta = fs::symlink_metadata(&p).map_err(|e| {
                FrontendReleaseError::new("FRONTEND_RELEASE_STORAGE_INVALID", 500, e.to_string())
            })?;
            if meta.file_type().is_symlink() || !meta.is_file() || !is_lower_hex_sha256(&name) {
                return Err(FrontendReleaseError::new(
                    "FRONTEND_RELEASE_STORAGE_INVALID",
                    500,
                    "Frontend blob directory contains invalid entry",
                ));
            }
            if referenced.contains(&name) {
                retained_blobs += 1;
            } else {
                let sz = meta.len();
                let _ = fs::set_permissions(&p, fs::Permissions::from_mode(0o600));
                fs::remove_file(&p).map_err(|e| {
                    FrontendReleaseError::new(
                        "FRONTEND_RELEASE_STORAGE_INVALID",
                        500,
                        e.to_string(),
                    )
                })?;
                deleted_blobs += 1;
                freed_bytes += sz;
            }
        }
        sync_dir(&blobs_dir);
        Ok(FrontendBlobGcReceipt {
            schema: FRONTEND_BLOB_GC_SCHEMA.to_owned(),
            project_ref: project_ref.to_owned(),
            deployment_id: deployment_id.to_owned(),
            retained_blobs,
            deleted_blobs,
            freed_bytes,
        })
    }
}

pub fn canonical_json(value: &Value) -> String {
    match value {
        Value::Null => "null".to_owned(),
        Value::Bool(b) => if *b { "true" } else { "false" }.to_owned(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => serde_json::to_string(s).unwrap_or_else(|_| "\"\"".to_owned()),
        Value::Array(arr) => {
            let items: Vec<String> = arr.iter().map(canonical_json).collect();
            format!("[{}]", items.join(","))
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let pairs: Vec<String> = keys
                .into_iter()
                .map(|k| {
                    let ks = serde_json::to_string(k).unwrap_or_else(|_| "\"\"".to_owned());
                    format!("{ks}:{}", canonical_json(&map[k]))
                })
                .collect();
            format!("{{{}}}", pairs.join(","))
        }
    }
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    hex::encode(h.finalize())
}
