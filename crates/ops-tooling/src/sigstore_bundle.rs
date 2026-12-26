//! Embedded Sigstore Public Good trusted root and offline release upgrade bundle verifier.
//!
//! Replaces `packages/management-api/src/{sigstore-trusted-root,offline-upgrade-bundle}.ts`
//! using 100% safe `#![forbid(unsafe_code)]` Rust.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::LazyLock;
use std::time::{Duration, Instant};
use uuid::Uuid;

pub const SIGSTORE_PUBLIC_GOOD_TRUSTED_ROOT_FILENAME: &str = "trusted_root.jsonl";
pub const SIGSTORE_PUBLIC_GOOD_TRUSTED_ROOT_TUF_TARGET_SHA256: &str =
    "6494e21ea73fa7ee769f85f57d5a3e6a08725eae1e38c755fc3517c9e6bc0b66";
pub const SIGSTORE_PUBLIC_GOOD_TRUSTED_ROOT_SHA256: &str =
    "3c2cc7f357dc064ec527fdcd78da6e9245c21a381e1abaa0f2b62b186bcac1a1";
pub const SIGSTORE_PUBLIC_GOOD_TRUSTED_ROOT_SIZE: usize = 5_748;

const EMBEDDED_TRUSTED_ROOT_RAW: &str =
    include_str!("../assets/sigstore-public-good-trusted-root.jsonl");

const RELEASE_MANIFEST_NAME: &str = crate::release_manifest::RELEASE_MANIFEST_NAME;
const RELEASE_ATTESTATION_NAME: &str = "SUPACLOUD-RELEASE.attestation.jsonl";
const RELEASE_CHECKSUMS_NAME: &str = crate::release_manifest::RELEASE_CHECKSUMS_NAME;

const LIMIT_MANIFEST_BYTES: u64 = 1024 * 1024;
const LIMIT_ATTESTATION_BYTES: u64 = 32 * 1024 * 1024;
const LIMIT_CHECKSUMS_BYTES: u64 = 1024 * 1024;
const LIMIT_WEB_CONSOLE_BYTES: u64 = 128 * 1024 * 1024;
const LIMIT_BINARY_BYTES: u64 = 512 * 1024 * 1024;
const LIMIT_TOTAL_BUNDLE_BYTES: u64 = 1536 * 1024 * 1024;

static VALIDATED_TRUSTED_ROOT_JSONL: LazyLock<&'static str> = LazyLock::new(|| {
    validate_embedded_trusted_root(EMBEDDED_TRUSTED_ROOT_RAW)
        .expect("embedded Sigstore Public Good trusted root failed integrity check")
});

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

pub fn validate_embedded_trusted_root(jsonl: &str) -> Result<&str, String> {
    if jsonl.len() != SIGSTORE_PUBLIC_GOOD_TRUSTED_ROOT_SIZE
        || sha256_hex(jsonl.as_bytes()) != SIGSTORE_PUBLIC_GOOD_TRUSTED_ROOT_SHA256
    {
        return Err(
            "Embedded Sigstore Public Good trusted root does not match its pinned digest"
                .to_owned(),
        );
    }
    let Some(without_newline) = jsonl.strip_suffix('\n') else {
        return Err("Embedded Sigstore Public Good trusted root must be compact JSONL".to_owned());
    };
    if without_newline.contains('\n') {
        return Err("Embedded Sigstore Public Good trusted root must be compact JSONL".to_owned());
    }
    let parsed: serde_json::Value = serde_json::from_str(without_newline)
        .map_err(|_| "Embedded Sigstore Public Good trusted root is not valid JSON".to_owned())?;
    if !parsed.is_object() {
        return Err(
            "Embedded Sigstore Public Good trusted root is not canonical compact JSONL".to_owned(),
        );
    }
    Ok(jsonl)
}

pub fn sigstore_trusted_root_jsonl() -> &'static str {
    *VALIDATED_TRUSTED_ROOT_JSONL
}

pub struct SigstoreVerificationDirectory {
    pub directory: PathBuf,
    pub trusted_root_path: PathBuf,
}

impl SigstoreVerificationDirectory {
    pub fn create() -> Result<Self, String> {
        let dir = std::env::temp_dir().join(format!("supacloud-sigstore-{}", Uuid::new_v4()));
        fs::create_dir(&dir).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        if let Err(e) = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)) {
            let _ = fs::remove_dir_all(&dir);
            return Err(e.to_string());
        }
        let trusted_root_path = dir.join(SIGSTORE_PUBLIC_GOOD_TRUSTED_ROOT_FILENAME);
        let write_res = (|| -> Result<(), String> {
            let mut opts = OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            opts.mode(0o600);
            let mut f = opts.open(&trusted_root_path).map_err(|e| e.to_string())?;
            f.write_all(sigstore_trusted_root_jsonl().as_bytes())
                .map_err(|e| e.to_string())?;
            #[cfg(unix)]
            fs::set_permissions(&trusted_root_path, fs::Permissions::from_mode(0o600))
                .map_err(|e| e.to_string())?;
            Ok(())
        })();
        if let Err(err) = write_res {
            let _ = fs::remove_dir_all(&dir);
            return Err(err);
        }
        Ok(Self {
            directory: dir,
            trusted_root_path,
        })
    }
}

impl Drop for SigstoreVerificationDirectory {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.directory);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReleaseArtifactEntry {
    pub name: String,
    pub sha256: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReleaseSourceMetadata {
    #[serde(rename = "ref")]
    pub git_ref: String,
    pub commit: String,
}

pub type ReleaseManifestDoc = crate::release_manifest::ReleaseManifest;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComponentVerifySpec {
    pub version: String,
    pub binary_name: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfflineUpgradeBundleRequest {
    pub asset_bundle_dir: String,
    pub management: ComponentVerifySpec,
    #[serde(default)]
    pub edge_runtime: Option<ComponentVerifySpec>,
    #[serde(default)]
    pub skip_gh_attestation: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifiedComponentRelease {
    pub directory: String,
    pub manifest: ReleaseManifestDoc,
    pub asset_paths: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifiedOfflineUpgradeBundle {
    pub management: VerifiedComponentRelease,
    pub edge_runtime: Option<VerifiedComponentRelease>,
}

#[cfg(unix)]
fn assert_exact_bundle_mode(mode: u32, expected: u32, label: &str) -> Result<(), String> {
    if (mode & 0o7777) != expected {
        return Err(format!("{label} mode must be exactly 0{expected:o}"));
    }
    Ok(())
}

#[cfg(unix)]
fn assert_secure_directory(dir_path: &Path, uid: u32, gid: u32, label: &str) -> Result<(), String> {
    if !dir_path.is_absolute() {
        return Err(format!(
            "{label} must be a canonical directory without symlinks"
        ));
    }
    let meta = fs::symlink_metadata(dir_path).map_err(|e| e.to_string())?;
    let canon = fs::canonicalize(dir_path).map_err(|e| e.to_string())?;
    if !meta.file_type().is_dir() || meta.file_type().is_symlink() || canon != dir_path {
        return Err(format!(
            "{label} must be a canonical directory without symlinks"
        ));
    }
    if meta.uid() != uid || meta.gid() != gid {
        return Err(format!("{label} must be owned by uid {uid} and gid {gid}"));
    }
    assert_exact_bundle_mode(meta.mode(), 0o700, label)
}

#[cfg(unix)]
fn assert_secure_file(file_path: &Path, uid: u32, gid: u32, label: &str) -> Result<u64, String> {
    let meta = fs::symlink_metadata(file_path).map_err(|e| e.to_string())?;
    let canon = fs::canonicalize(file_path).map_err(|e| e.to_string())?;
    if !meta.file_type().is_file()
        || meta.file_type().is_symlink()
        || meta.nlink() != 1
        || canon != file_path
    {
        return Err(format!(
            "{label} must be a direct regular file without links"
        ));
    }
    if meta.uid() != uid || meta.gid() != gid {
        return Err(format!("{label} must be owned by uid {uid} and gid {gid}"));
    }
    assert_exact_bundle_mode(meta.mode(), 0o600, label)?;
    Ok(meta.len())
}

fn assert_exact_entries(dir_path: &Path, expected: &[String], label: &str) -> Result<(), String> {
    let mut actual: Vec<String> = fs::read_dir(dir_path)
        .map_err(|e| e.to_string())?
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    actual.sort();
    let mut exp = expected.to_vec();
    exp.sort();
    if actual != exp {
        return Err(format!(
            "{label} does not match the strict bundle allowlist"
        ));
    }
    Ok(())
}

fn run_gh_with_timeout(args: &[&str], timeout: Duration) -> Result<(i32, String, String), String> {
    let mut child = Command::new("gh")
        .args(args)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|_| {
            "Offline release bundle verification requires a current gh attestation verifier"
                .to_owned()
        })?;

    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait().map_err(|e| e.to_string())? {
            Some(_) => {
                let out = child.wait_with_output().map_err(|e| e.to_string())?;
                return Ok((
                    out.status.code().unwrap_or(1),
                    String::from_utf8_lossy(&out.stdout).into_owned(),
                    String::from_utf8_lossy(&out.stderr).into_owned(),
                ));
            }
            None => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Ok((124, String::new(), "gh command timed out".to_owned()));
                }
                std::thread::sleep(Duration::from_millis(25));
            }
        }
    }
}

fn assert_strict_gh_verifier() -> Result<(), String> {
    let (code, stdout, stderr) = run_gh_with_timeout(
        &["attestation", "verify", "--help"],
        Duration::from_secs(10),
    )?;
    let combined = format!("{stdout}\n{stderr}");
    let required = [
        "--bundle",
        "--custom-trusted-root",
        "--signer-workflow",
        "--source-ref",
        "--source-digest",
        "--deny-self-hosted-runners",
    ];
    if code != 0
        || !required.iter().all(|flag| {
            combined
                .split_whitespace()
                .any(|tok| tok == *flag || tok.starts_with(&format!("{flag}=")))
        })
    {
        return Err(
            "Offline release bundle verification requires a current gh attestation verifier"
                .to_owned(),
        );
    }
    Ok(())
}

fn verify_gh_attestation(
    artifact_path: &Path,
    attestation_path: &Path,
    trusted_root_path: &Path,
    manifest: &ReleaseManifestDoc,
) -> Result<(), String> {
    let (code, _out, stderr) = run_gh_with_timeout(
        &[
            "attestation",
            "verify",
            &artifact_path.to_string_lossy(),
            "--bundle",
            &attestation_path.to_string_lossy(),
            "--custom-trusted-root",
            &trusted_root_path.to_string_lossy(),
            "--repo",
            &manifest.repository,
            "--signer-workflow",
            &manifest.workflow,
            "--source-ref",
            &manifest.source.git_ref,
            "--source-digest",
            &manifest.source.commit,
            "--deny-self-hosted-runners",
        ],
        Duration::from_secs(120),
    )?;
    if code != 0 {
        let tail: String = stderr
            .chars()
            .rev()
            .take(500)
            .collect::<String>()
            .chars()
            .rev()
            .collect();
        return Err(format!(
            "Offline GitHub artifact attestation verification failed: {tail}"
        ));
    }
    Ok(())
}

fn parse_checksums_file(text: &str) -> Result<BTreeMap<String, String>, String> {
    let mut map = BTreeMap::new();
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(sha) = parts.next() else { continue };
        let Some(raw_name) = parts.next() else {
            return Err("Malformed SHA256SUMS line".to_owned());
        };
        let clean_name = raw_name.trim_start_matches('*');
        if sha.len() != 64 || !sha.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err(format!(
                "Invalid SHA-256 digest in SHA256SUMS for {clean_name}"
            ));
        }
        if map
            .insert(clean_name.to_owned(), sha.to_ascii_lowercase())
            .is_some()
        {
            return Err(format!("Duplicate entry in SHA256SUMS for {clean_name}"));
        }
    }
    Ok(map)
}

fn verify_component_dir(
    bundle_root: &Path,
    component: &str,
    spec: &ComponentVerifySpec,
    uid: u32,
    gid: u32,
    trusted_root_path: Option<&Path>,
    total_bytes: &mut u64,
) -> Result<VerifiedComponentRelease, String> {
    let comp_dir = bundle_root.join(component);
    assert_secure_directory(
        &comp_dir,
        uid,
        gid,
        &format!("{component} bundle directory"),
    )?;

    let mut selected = vec![spec.binary_name.clone()];
    if component == "management-api" {
        selected.push("web-console-build.tar.gz".to_owned());
    }
    let mut expected_files = vec![
        RELEASE_MANIFEST_NAME.to_owned(),
        RELEASE_ATTESTATION_NAME.to_owned(),
        RELEASE_CHECKSUMS_NAME.to_owned(),
    ];
    expected_files.extend(selected.iter().cloned());
    assert_exact_entries(
        &comp_dir,
        &expected_files,
        &format!("{component} bundle directory"),
    )?;

    let mut asset_paths = BTreeMap::new();
    let mut seen = BTreeSet::new();
    for name in &expected_files {
        let p = comp_dir.join(name);
        let size = assert_secure_file(&p, uid, gid, &format!("{component} bundle file {name}"))?;
        let limit = match name.as_str() {
            RELEASE_MANIFEST_NAME => LIMIT_MANIFEST_BYTES,
            RELEASE_ATTESTATION_NAME => LIMIT_ATTESTATION_BYTES,
            RELEASE_CHECKSUMS_NAME => LIMIT_CHECKSUMS_BYTES,
            "web-console-build.tar.gz" => LIMIT_WEB_CONSOLE_BYTES,
            _ => LIMIT_BINARY_BYTES,
        };
        if size == 0 || size > limit {
            return Err(format!("{name} exceeds its size limit"));
        }
        if seen.insert(p.clone()) {
            *total_bytes = total_bytes.saturating_add(size);
        }
        asset_paths.insert(name.clone(), p.to_string_lossy().into_owned());
    }

    if *total_bytes > LIMIT_TOTAL_BUNDLE_BYTES {
        return Err("Offline upgrade bundle exceeds its total size limit".to_owned());
    }

    let manifest_path = comp_dir.join(RELEASE_MANIFEST_NAME);
    let attestation_path = comp_dir.join(RELEASE_ATTESTATION_NAME);
    let checksums_path = comp_dir.join(RELEASE_CHECKSUMS_NAME);

    let manifest_raw = fs::read_to_string(&manifest_path).map_err(|e| e.to_string())?;
    let manifest: ReleaseManifestDoc = serde_json::from_str(&manifest_raw)
        .map_err(|e| format!("Invalid {RELEASE_MANIFEST_NAME}: {e}"))?;
    if manifest.schema_version != 1 {
        return Err(format!(
            "Unsupported {RELEASE_MANIFEST_NAME} schemaVersion: expected 1, got {}",
            manifest.schema_version
        ));
    }
    let expected_tag = format!("{component}-v{}", spec.version);
    if manifest.release.component != component
        || manifest.release.version != spec.version
        || manifest.release.tag != expected_tag
    {
        return Err(format!(
            "Release manifest component/version/tag mismatch: expected {component}@{} ({expected_tag}), got {}@{} ({})",
            spec.version,
            manifest.release.component,
            manifest.release.version,
            manifest.release.tag
        ));
    }

    let check_artifact = |file_path: &Path, name: &str| -> Result<String, String> {
        let entry = manifest
            .artifacts
            .iter()
            .find(|a| a.name == name)
            .ok_or_else(|| format!("Release manifest missing artifact {name}"))?;
        let bytes = fs::read(file_path).map_err(|e| e.to_string())?;
        let sha = sha256_hex(&bytes);
        if bytes.len() as u64 != entry.size || sha != entry.sha256 {
            return Err(format!("{name} does not match the signed release manifest"));
        }
        Ok(sha)
    };

    if let Some(tr) = trusted_root_path {
        verify_gh_attestation(&manifest_path, &attestation_path, tr, &manifest)?;
    }

    let _ = check_artifact(&checksums_path, RELEASE_CHECKSUMS_NAME)?;
    if let Some(tr) = trusted_root_path {
        verify_gh_attestation(&checksums_path, &attestation_path, tr, &manifest)?;
    }
    let checksums_raw = fs::read_to_string(&checksums_path).map_err(|e| e.to_string())?;
    let checksums = parse_checksums_file(&checksums_raw)?;

    for sel in &selected {
        let p = comp_dir.join(sel);
        let actual_sha = check_artifact(&p, sel)?;
        if checksums.get(sel).map(String::as_str) != Some(actual_sha.as_str()) {
            return Err(format!("{sel} does not match SHA256SUMS"));
        }
        if let Some(tr) = trusted_root_path {
            verify_gh_attestation(&p, &attestation_path, tr, &manifest)?;
        }
    }

    Ok(VerifiedComponentRelease {
        directory: comp_dir.to_string_lossy().into_owned(),
        manifest,
        asset_paths,
    })
}

pub fn load_offline_upgrade_bundle(
    request: &OfflineUpgradeBundleRequest,
) -> Result<VerifiedOfflineUpgradeBundle, String> {
    let euid = rustix::process::geteuid().as_raw();
    let egid = rustix::process::getegid().as_raw();
    let root = Path::new(&request.asset_bundle_dir);
    assert_secure_directory(root, euid, egid, "Offline upgrade bundle directory")?;

    let mut expected_top = vec!["management-api".to_owned()];
    if request.edge_runtime.is_some() {
        expected_top.push("edge-runtime".to_owned());
    }
    assert_exact_entries(root, &expected_top, "Offline upgrade bundle directory")?;

    let sigstore_guard = if request.skip_gh_attestation {
        None
    } else {
        assert_strict_gh_verifier()?;
        Some(SigstoreVerificationDirectory::create()?)
    };
    let tr_path = sigstore_guard
        .as_ref()
        .map(|g| g.trusted_root_path.as_path());

    let mut total_bytes = 0u64;
    let management = verify_component_dir(
        root,
        "management-api",
        &request.management,
        euid,
        egid,
        tr_path,
        &mut total_bytes,
    )?;
    let edge_runtime = match &request.edge_runtime {
        Some(spec) => Some(verify_component_dir(
            root,
            "edge-runtime",
            spec,
            euid,
            egid,
            tr_path,
            &mut total_bytes,
        )?),
        None => None,
    };

    Ok(VerifiedOfflineUpgradeBundle {
        management,
        edge_runtime,
    })
}

pub fn run_sigstore_cli(args: &[String]) -> Result<(), String> {
    match args.first().map(String::as_str).unwrap_or("") {
        "print-trusted-root" => {
            print!("{}", sigstore_trusted_root_jsonl());
            Ok(())
        }
        "trusted-root-metadata" => {
            let meta = serde_json::json!({
                "filename": SIGSTORE_PUBLIC_GOOD_TRUSTED_ROOT_FILENAME,
                "tufTargetSha256": SIGSTORE_PUBLIC_GOOD_TRUSTED_ROOT_TUF_TARGET_SHA256,
                "sha256": SIGSTORE_PUBLIC_GOOD_TRUSTED_ROOT_SHA256,
                "size": SIGSTORE_PUBLIC_GOOD_TRUSTED_ROOT_SIZE,
            });
            println!("{}", serde_json::to_string(&meta).unwrap());
            Ok(())
        }
        "verify-offline-upgrade-bundle" => {
            let Some(json_path) = args.get(1) else {
                return Err(
                    "usage: supacloud-platformd sigstore verify-offline-upgrade-bundle <request.json>"
                        .to_owned(),
                );
            };
            let raw = fs::read_to_string(json_path).map_err(|e| e.to_string())?;
            let req: OfflineUpgradeBundleRequest =
                serde_json::from_str(&raw).map_err(|e| e.to_string())?;
            let verified = load_offline_upgrade_bundle(&req)?;
            println!("{}", serde_json::to_string(&verified).unwrap());
            Ok(())
        }
        other => Err(format!(
            "usage: supacloud-platformd sigstore <print-trusted-root|trusted-root-metadata|verify-offline-upgrade-bundle> (got '{other}')"
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn validates_embedded_sigstore_trusted_root_and_creates_0700_0600_tempdir() {
        let jsonl = sigstore_trusted_root_jsonl();
        assert_eq!(jsonl.len(), SIGSTORE_PUBLIC_GOOD_TRUSTED_ROOT_SIZE);
        let guard = SigstoreVerificationDirectory::create().expect("sigstore dir should create");
        let dir_meta = fs::symlink_metadata(&guard.directory).unwrap();
        let file_meta = fs::symlink_metadata(&guard.trusted_root_path).unwrap();
        assert_eq!(dir_meta.mode() & 0o7777, 0o700);
        assert_eq!(file_meta.mode() & 0o7777, 0o600);
        let path_copy = guard.directory.clone();
        drop(guard);
        assert!(!path_copy.exists());
    }

    #[test]
    fn verifies_strict_offline_upgrade_bundle_permissions_and_digests() {
        let tmp = tempdir().expect("tempdir");
        let root = fs::canonicalize(tmp.path()).unwrap().join("bundle");
        fs::create_dir(&root).unwrap();
        fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();

        let mgmt = root.join("management-api");
        fs::create_dir(&mgmt).unwrap();
        fs::set_permissions(&mgmt, fs::Permissions::from_mode(0o700)).unwrap();

        let bin_bytes = b"supacloud-binary-payload";
        let web_bytes = b"web-console-archive-payload";
        let bin_sha = sha256_hex(bin_bytes);
        let web_sha = sha256_hex(web_bytes);
        let sums =
            format!("{bin_sha}  supacloud-linux-amd64\n{web_sha}  web-console-build.tar.gz\n");
        let sums_sha = sha256_hex(sums.as_bytes());

        let write_bundle = |manifest: &serde_json::Value| {
            for (name, bytes) in [
                ("supacloud-linux-amd64", bin_bytes.as_slice()),
                ("web-console-build.tar.gz", web_bytes.as_slice()),
                ("SHA256SUMS", sums.as_bytes()),
                ("SUPACLOUD-RELEASE.attestation.jsonl", b"{}\n".as_slice()),
                (
                    "SUPACLOUD-RELEASE.json",
                    serde_json::to_vec(manifest).unwrap().as_slice(),
                ),
            ] {
                let p = mgmt.join(name);
                fs::write(&p, bytes).unwrap();
                fs::set_permissions(&p, fs::Permissions::from_mode(0o600)).unwrap();
            }
        };

        let manifest = serde_json::json!({
            "schemaVersion": 1,
            "repository": "vibeunion/supacloud",
            "workflow": "vibeunion/supacloud/.github/workflows/release-please.yml",
            "source": {
                "ref": "refs/heads/main",
                "commit": "a".repeat(40),
            },
            "release": {
                "component": "management-api",
                "version": "0.81.0",
                "tag": "management-api-v0.81.0",
            },
            "artifacts": [
                { "name": "supacloud-linux-amd64", "sha256": bin_sha, "size": bin_bytes.len() },
                { "name": "web-console-build.tar.gz", "sha256": web_sha, "size": web_bytes.len() },
                { "name": "SHA256SUMS", "sha256": sums_sha, "size": sums.len() },
            ]
        });

        let write_bundle = |manifest_doc: &serde_json::Value| {
            for (name, bytes) in [
                ("supacloud-linux-amd64", bin_bytes.as_slice()),
                ("web-console-build.tar.gz", web_bytes.as_slice()),
                ("SHA256SUMS", sums.as_bytes()),
                ("SUPACLOUD-RELEASE.attestation.jsonl", b"{}\n".as_slice()),
                (
                    "SUPACLOUD-RELEASE.json",
                    serde_json::to_vec(manifest_doc).unwrap().as_slice(),
                ),
            ] {
                let p = mgmt.join(name);
                fs::write(&p, bytes).unwrap();
                fs::set_permissions(&p, fs::Permissions::from_mode(0o600)).unwrap();
            }
        };

        let req = OfflineUpgradeBundleRequest {
            asset_bundle_dir: root.to_string_lossy().into_owned(),
            management: ComponentVerifySpec {
                version: "0.81.0".to_owned(),
                binary_name: "supacloud-linux-amd64".to_owned(),
            },
            edge_runtime: None,
            skip_gh_attestation: true,
        };

        write_bundle(&manifest);
        let verified = load_offline_upgrade_bundle(&req).expect("valid bundle should pass");
        assert_eq!(verified.management.manifest.release.version, "0.81.0");
        assert_eq!(
            verified.management.manifest.release.tag,
            "management-api-v0.81.0"
        );

        let mut bad_schema = manifest.clone();
        bad_schema["schemaVersion"] = serde_json::json!(2);
        write_bundle(&bad_schema);
        assert!(load_offline_upgrade_bundle(&req).is_err());

        let mut bad_tag = manifest;
        bad_tag["release"]["tag"] = serde_json::json!("management-api-v0.99.0");
        write_bundle(&bad_tag);
        assert!(load_offline_upgrade_bundle(&req).is_err());
    }
}
