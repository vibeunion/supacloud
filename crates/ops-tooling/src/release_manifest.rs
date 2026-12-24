//! Native Rust Release Manifest Generator & Strict Allowlist Verifier (`supacloud-platformd generate-release-manifest`).
//!
//! Replaces legacy `scripts/generate_release_manifest.ts`.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::fs;
#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;

pub const RELEASE_MANIFEST_NAME: &str = "SUPACLOUD-RELEASE.json";
pub const RELEASE_CHECKSUMS_NAME: &str = "SHA256SUMS";
pub const RELEASE_REPOSITORY: &str = "vibeunion/supacloud";
pub const RELEASE_SOURCE_REF: &str = "refs/heads/main";
pub const RELEASE_SIGNER_WORKFLOW: &str =
    "vibeunion/supacloud/.github/workflows/release-please.yml";

const MEBIBYTE: u64 = 1024 * 1024;
const CHECKSUMS_LIMIT: u64 = MEBIBYTE;
const MANAGEMENT_BINARY_LIMIT: u64 = 160 * MEBIBYTE;
const EDGE_RUNTIME_BINARY_LIMIT: u64 = 160 * MEBIBYTE;
const WEB_CONSOLE_LIMIT: u64 = 64 * MEBIBYTE;
const EDGE_GATEWAY_LIMIT: u64 = 96 * MEBIBYTE;

const MANAGEMENT_API_ASSETS: &[&str] = &[
    "SHA256SUMS",
    "supacloud-data-gateway-linux-amd64",
    "supacloud-data-gateway-linux-arm64",
    "supacloud-edge-gateway-linux-amd64",
    "supacloud-edge-gateway-linux-arm64",
    "supacloud-image-candle-linux-amd64",
    "supacloud-image-candle-linux-arm64",
    "supacloud-image-linux-amd64",
    "supacloud-image-linux-arm64",
    "supacloud-jit-gateway-linux-amd64",
    "supacloud-jit-gateway-linux-arm64",
    "supacloud-linux-amd64",
    "supacloud-linux-arm64",
    "supacloud-opsd-linux-amd64",
    "supacloud-opsd-linux-arm64",
    "supacloud-platformd-linux-amd64",
    "supacloud-platformd-linux-arm64",
    "supacloud-realtime-gateway-linux-amd64",
    "supacloud-realtime-gateway-linux-arm64",
    "supacloud-worker-supervisor-linux-amd64",
    "supacloud-worker-supervisor-linux-arm64",
    "web-console-build.tar.gz",
];

const EDGE_RUNTIME_ASSETS: &[&str] = &[
    "SHA256SUMS",
    "supacloud-edge-runtime-linux-amd64",
    "supacloud-edge-runtime-linux-arm64",
    "supacloud-edge-runtime-macos-amd64",
    "supacloud-edge-runtime-macos-arm64",
];

const WEB_CONSOLE_ASSETS: &[&str] = &["SHA256SUMS", "web-console-build.tar.gz"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReleaseComponent {
    ManagementApi,
    EdgeRuntime,
    WebConsole,
}

impl ReleaseComponent {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::ManagementApi => "management-api",
            Self::EdgeRuntime => "edge-runtime",
            Self::WebConsole => "web-console",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw {
            "management-api" => Ok(Self::ManagementApi),
            "edge-runtime" => Ok(Self::EdgeRuntime),
            "web-console" => Ok(Self::WebConsole),
            _ => Err("--component must be management-api, edge-runtime, or web-console".to_owned()),
        }
    }

    pub fn asset_names(self) -> &'static [&'static str] {
        match self {
            Self::ManagementApi => MANAGEMENT_API_ASSETS,
            Self::EdgeRuntime => EDGE_RUNTIME_ASSETS,
            Self::WebConsole => WEB_CONSOLE_ASSETS,
        }
    }

    pub fn asset_size_limit(self, name: &str) -> u64 {
        if name == RELEASE_CHECKSUMS_NAME {
            return CHECKSUMS_LIMIT;
        }
        if name == "web-console-build.tar.gz" {
            return WEB_CONSOLE_LIMIT;
        }
        if name.starts_with("supacloud-edge-gateway-") {
            return EDGE_GATEWAY_LIMIT;
        }
        match self {
            Self::ManagementApi => MANAGEMENT_BINARY_LIMIT,
            Self::EdgeRuntime => EDGE_RUNTIME_BINARY_LIMIT,
            Self::WebConsole => WEB_CONSOLE_LIMIT,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ReleaseManifestSource {
    #[serde(rename = "ref")]
    pub git_ref: String,
    pub commit: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ReleaseManifestRelease {
    pub component: String,
    pub version: String,
    pub tag: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ReleaseManifestArtifact {
    pub name: String,
    pub sha256: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseManifest {
    pub schema_version: u32,
    pub repository: String,
    pub source: ReleaseManifestSource,
    pub workflow: String,
    pub release: ReleaseManifestRelease,
    pub artifacts: Vec<ReleaseManifestArtifact>,
}

#[derive(Debug, Clone)]
pub struct ReleaseManifestGeneratorOptions {
    pub component: ReleaseComponent,
    pub package_json: PathBuf,
    pub assets_dir: PathBuf,
    pub tag: String,
    pub source_commit: String,
    pub git_workdir: Option<PathBuf>,
}

fn is_exact_stable_version(ver: &str) -> bool {
    let parts: Vec<&str> = ver.split('.').collect();
    parts.len() == 3
        && parts
            .iter()
            .all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()))
}

fn read_package_version(package_json_path: &Path) -> Result<String, String> {
    let raw = fs::read_to_string(package_json_path)
        .map_err(|e| format!("failed to read {}: {e}", package_json_path.display()))?;
    let val: Value = serde_json::from_str(&raw)
        .map_err(|e| format!("invalid package.json {}: {e}", package_json_path.display()))?;
    let ver = val
        .get("version")
        .and_then(Value::as_str)
        .filter(|s| is_exact_stable_version(s))
        .ok_or_else(|| "Package version must be an exact stable version".to_owned())?;
    Ok(ver.to_owned())
}

fn assert_source_commit(source_commit: &str, git_workdir: Option<&Path>) -> Result<(), String> {
    if source_commit.len() != 40
        || !source_commit
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err("Source commit must be a lowercase Git SHA".to_owned());
    }
    let cwd = match git_workdir {
        Some(p) => p.to_path_buf(),
        None => std::env::current_dir().map_err(|e| e.to_string())?,
    };
    let out = Command::new("git")
        .args(["rev-parse", "HEAD"])
        .current_dir(&cwd)
        .output()
        .map_err(|_| "Source commit does not match the checked out release commit".to_owned())?;
    if !out.status.success() || String::from_utf8_lossy(&out.stdout).trim() != source_commit {
        return Err("Source commit does not match the checked out release commit".to_owned());
    }
    Ok(())
}

fn assert_asset_directory(component: ReleaseComponent, assets_dir: &Path) -> Result<(), String> {
    let expected = component.asset_names();
    let mut actual = Vec::new();
    let rd = fs::read_dir(assets_dir)
        .map_err(|e| format!("failed to read assets dir {}: {e}", assets_dir.display()))?;
    for entry in rd {
        let entry = entry.map_err(|e| e.to_string())?;
        actual.push(entry.file_name().to_string_lossy().into_owned());
    }
    actual.sort();
    if actual.len() != expected.len()
        || actual
            .iter()
            .zip(expected.iter())
            .any(|(a, e)| a.as_str() != *e)
    {
        return Err(format!(
            "{} release assets do not match the strict allowlist",
            component.as_str()
        ));
    }
    Ok(())
}

fn inspect_release_artifact(
    component: ReleaseComponent,
    canonical_assets_dir: &Path,
    name: &str,
) -> Result<ReleaseManifestArtifact, String> {
    let file_path = canonical_assets_dir.join(name);
    let stats = fs::symlink_metadata(&file_path)
        .map_err(|_| format!("Release asset is not a direct regular file: {name}"))?;
    let real_file = fs::canonicalize(&file_path)
        .map_err(|_| format!("Release asset is not a direct regular file: {name}"))?;
    #[cfg(unix)]
    let nlink_ok = stats.nlink() == 1;
    #[cfg(not(unix))]
    let nlink_ok = true;
    if !stats.is_file() || stats.file_type().is_symlink() || !nlink_ok || real_file != file_path {
        return Err(format!(
            "Release asset is not a direct regular file: {name}"
        ));
    }
    let size = stats.len();
    if size == 0 {
        return Err(format!("Release manifest artifact {name} is empty"));
    }
    if size > component.asset_size_limit(name) {
        return Err(format!(
            "Release manifest artifact {name} exceeds its size limit"
        ));
    }
    let bytes = fs::read(&file_path).map_err(|e| e.to_string())?;
    let sha256 = hex::encode(Sha256::digest(&bytes));
    Ok(ReleaseManifestArtifact {
        name: name.to_owned(),
        sha256,
        size,
    })
}

fn verify_checksums_file(
    checksums_text: &str,
    component: ReleaseComponent,
    manifest: &ReleaseManifest,
) -> Result<(), String> {
    let trimmed = checksums_text.strip_suffix('\n').unwrap_or(checksums_text);
    let lines: Vec<&str> = if trimmed.is_empty() {
        Vec::new()
    } else {
        trimmed.split('\n').collect()
    };
    let expected_names: Vec<&str> = component
        .asset_names()
        .iter()
        .copied()
        .filter(|&n| n != RELEASE_CHECKSUMS_NAME)
        .collect();
    if lines.len() != expected_names.len() {
        return Err("SHA256SUMS has an unexpected number of entries".to_owned());
    }
    for (idx, line) in lines.iter().enumerate() {
        let Some((digest, name)) = line.split_once("  ") else {
            return Err("SHA256SUMS is not strict or sorted".to_owned());
        };
        if digest.len() != 64
            || !digest
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            || name != expected_names[idx]
        {
            return Err("SHA256SUMS is not strict or sorted".to_owned());
        }
        let art = manifest
            .artifacts
            .iter()
            .find(|a| a.name == name)
            .ok_or_else(|| format!("Release manifest does not contain {name}"))?;
        if art.sha256 != digest {
            return Err(format!(
                "SHA256SUMS and release manifest disagree for {name}"
            ));
        }
    }
    Ok(())
}

pub fn write_release_manifest(opts: &ReleaseManifestGeneratorOptions) -> Result<PathBuf, String> {
    assert_source_commit(&opts.source_commit, opts.git_workdir.as_deref())?;
    assert_asset_directory(opts.component, &opts.assets_dir)?;
    let version = read_package_version(&opts.package_json)?;
    let expected_tag = format!("{}-v{version}", opts.component.as_str());
    if opts.tag != expected_tag {
        return Err("Release tag does not match the package version".to_owned());
    }
    let canonical_assets_dir = fs::canonicalize(&opts.assets_dir).map_err(|e| e.to_string())?;
    let mut artifacts = Vec::with_capacity(opts.component.asset_names().len());
    for &name in opts.component.asset_names() {
        artifacts.push(inspect_release_artifact(
            opts.component,
            &canonical_assets_dir,
            name,
        )?);
    }
    let manifest = ReleaseManifest {
        schema_version: 1,
        repository: RELEASE_REPOSITORY.to_owned(),
        source: ReleaseManifestSource {
            git_ref: RELEASE_SOURCE_REF.to_owned(),
            commit: opts.source_commit.clone(),
        },
        workflow: RELEASE_SIGNER_WORKFLOW.to_owned(),
        release: ReleaseManifestRelease {
            component: opts.component.as_str().to_owned(),
            version,
            tag: opts.tag.clone(),
        },
        artifacts,
    };

    let checksums_raw = fs::read_to_string(opts.assets_dir.join(RELEASE_CHECKSUMS_NAME))
        .map_err(|e| e.to_string())?;
    verify_checksums_file(&checksums_raw, opts.component, &manifest)?;

    let output_path = opts.assets_dir.join(RELEASE_MANIFEST_NAME);
    let json_text = format!(
        "{}\n",
        serde_json::to_string_pretty(&manifest).map_err(|e| e.to_string())?
    );
    fs::write(&output_path, json_text.as_bytes()).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        fs::set_permissions(&output_path, fs::Permissions::from_mode(0o600))
            .map_err(|e| e.to_string())?;
    }
    Ok(output_path)
}

fn require_arg(args: &[String], name: &str) -> Result<String, String> {
    let idx = args
        .iter()
        .position(|a| a == name)
        .ok_or_else(|| format!("Missing required argument {name}"))?;
    let val = args
        .get(idx + 1)
        .filter(|v| !v.is_empty() && !v.starts_with("--"))
        .ok_or_else(|| format!("Missing required argument {name}"))?;
    Ok(val.clone())
}

fn absolutize(raw: &str) -> PathBuf {
    let p = PathBuf::from(raw);
    if p.is_absolute() {
        p
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(p)
    }
}

pub fn run_generate_release_manifest_cli(args: &[String]) -> Result<(), String> {
    let component = ReleaseComponent::parse(&require_arg(args, "--component")?)?;
    let package_json = absolutize(&require_arg(args, "--package-json")?);
    let assets_dir = absolutize(&require_arg(args, "--assets-dir")?);
    let tag = require_arg(args, "--tag")?;
    let source_commit = require_arg(args, "--source-commit")?;
    let out = write_release_manifest(&ReleaseManifestGeneratorOptions {
        component,
        package_json,
        assets_dir,
        tag,
        source_commit,
        git_workdir: None,
    })?;
    println!("{}", out.display());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn management_asset_allowlist_is_sorted() {
        let assets = ReleaseComponent::ManagementApi.asset_names();
        let mut sorted = assets.to_vec();
        sorted.sort_unstable();
        assert_eq!(assets, sorted.as_slice());
    }

    #[test]
    fn generates_edge_runtime_release_manifest_and_rejects_mismatched_checksums() {
        let tmp = tempfile::tempdir().unwrap();
        let git_dir = tmp.path().join("repo");
        fs::create_dir_all(&git_dir).unwrap();
        Command::new("git")
            .args(["init"])
            .current_dir(&git_dir)
            .output()
            .unwrap();
        fs::write(git_dir.join("package.json"), "{\"version\":\"1.2.3\"}\n").unwrap();
        Command::new("git")
            .args(["add", "package.json"])
            .current_dir(&git_dir)
            .output()
            .unwrap();
        Command::new("git")
            .args([
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@localhost",
                "commit",
                "-m",
                "init",
            ])
            .current_dir(&git_dir)
            .output()
            .unwrap();
        let head = String::from_utf8(
            Command::new("git")
                .args(["rev-parse", "HEAD"])
                .current_dir(&git_dir)
                .output()
                .unwrap()
                .stdout,
        )
        .unwrap()
        .trim()
        .to_owned();

        let assets = tmp.path().join("assets");
        fs::create_dir_all(&assets).unwrap();
        let mut sums = Vec::new();
        for &name in EDGE_RUNTIME_ASSETS {
            if name == "SHA256SUMS" {
                continue;
            }
            let content = format!("bin-{name}");
            fs::write(assets.join(name), content.as_bytes()).unwrap();
            let sha = hex::encode(Sha256::digest(content.as_bytes()));
            sums.push(format!("{sha}  {name}"));
        }
        fs::write(assets.join("SHA256SUMS"), format!("{}\n", sums.join("\n"))).unwrap();

        let out = write_release_manifest(&ReleaseManifestGeneratorOptions {
            component: ReleaseComponent::EdgeRuntime,
            package_json: git_dir.join("package.json"),
            assets_dir: assets.clone(),
            tag: "edge-runtime-v1.2.3".to_owned(),
            source_commit: head.clone(),
            git_workdir: Some(git_dir.clone()),
        })
        .unwrap();
        assert!(out.is_file());

        // Corrupt SHA256SUMS
        fs::remove_file(&out).unwrap();
        fs::write(
            assets.join("SHA256SUMS"),
            format!(
                "{}\n",
                sums.into_iter().rev().collect::<Vec<_>>().join("\n")
            ),
        )
        .unwrap();
        let err = write_release_manifest(&ReleaseManifestGeneratorOptions {
            component: ReleaseComponent::EdgeRuntime,
            package_json: git_dir.join("package.json"),
            assets_dir: assets,
            tag: "edge-runtime-v1.2.3".to_owned(),
            source_commit: head.clone(),
            git_workdir: Some(git_dir.clone()),
        })
        .unwrap_err();
        assert!(err.contains("SHA256SUMS is not strict or sorted"));

        let wc_assets = tmp.path().join("wc-assets");
        fs::create_dir_all(&wc_assets).unwrap();
        let wc_payload = b"web-console-tarball";
        fs::write(wc_assets.join("web-console-build.tar.gz"), wc_payload).unwrap();
        let wc_sha = hex::encode(Sha256::digest(wc_payload));
        fs::write(
            wc_assets.join("SHA256SUMS"),
            format!("{wc_sha}  web-console-build.tar.gz\n"),
        )
        .unwrap();
        let wc_out = write_release_manifest(&ReleaseManifestGeneratorOptions {
            component: ReleaseComponent::parse("web-console").unwrap(),
            package_json: git_dir.join("package.json"),
            assets_dir: wc_assets,
            tag: "web-console-v1.2.3".to_owned(),
            source_commit: head,
            git_workdir: Some(git_dir),
        })
        .unwrap();
        assert!(wc_out.is_file());
    }
}
