//! Online GitHub Release discovery and verified offline-bundle preparation.

use crate::host_upgrade_env::UpgradeEnvironment;
use crate::sigstore_bundle::{
    load_offline_upgrade_bundle, ComponentVerifySpec, OfflineUpgradeBundleRequest,
    VerifiedOfflineUpgradeBundle,
};
use regex::Regex;
use serde::Deserialize;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::Duration;
use uuid::Uuid;

pub const RELEASE_REPOSITORY: &str = "vibeunion/supacloud";
pub const RELEASES_API: &str = "https://api.github.com/repos/vibeunion/supacloud/releases";
pub const RELEASE_MANIFEST_NAME: &str = "SUPACLOUD-RELEASE.json";
pub const RELEASE_ATTESTATION_NAME: &str = "SUPACLOUD-RELEASE.attestation.jsonl";
pub const RELEASE_CHECKSUMS_NAME: &str = "SHA256SUMS";
pub const RELEASE_BUNDLE_ROOT: &str = "/var/lib/supacloud/upgrade-staging";

static STABLE_VERSION_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$")
        .expect("stable version regex")
});

#[derive(Debug, Clone, Deserialize)]
struct ReleaseAsset {
    name: String,
    browser_download_url: String,
}

#[derive(Debug, Clone, Deserialize)]
struct GithubRelease {
    tag_name: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    assets: Vec<ReleaseAsset>,
}

impl GithubRelease {
    fn has_assets(&self, required: &[&str]) -> bool {
        required
            .iter()
            .all(|name| self.assets.iter().any(|asset| asset.name == *name))
    }

    fn asset_url(&self, name: &str) -> Result<&str, String> {
        self.assets
            .iter()
            .find(|asset| asset.name == name)
            .map(|asset| asset.browser_download_url.as_str())
            .ok_or_else(|| {
                format!(
                    "Release {} does not contain required asset: {name}",
                    self.tag_name
                )
            })
    }
}

pub fn host_arch_suffix() -> &'static str {
    if cfg!(target_arch = "aarch64") {
        "arm64"
    } else {
        "amd64"
    }
}

pub fn component_tag(component: &str, version: &str) -> String {
    if version.starts_with(&format!("{component}-v")) {
        version.to_owned()
    } else if let Some(rest) = version.strip_prefix('v') {
        format!("{component}-{rest}")
    } else {
        format!("{component}-v{version}")
    }
}

pub fn normalize_component_version(raw: &str, component: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "latest" {
        return Ok("latest".to_owned());
    }
    let without_component = trimmed
        .strip_prefix(&format!("{component}-v"))
        .unwrap_or(trimmed);
    let normalized = without_component
        .strip_prefix('v')
        .unwrap_or(without_component);
    if !STABLE_VERSION_RE.is_match(normalized) {
        return Err(format!(
            "{component} version must be an exact stable semantic version or latest: {raw}"
        ));
    }
    Ok(normalized.to_owned())
}

fn version_from_component_tag(tag: &str, component: &str) -> Result<String, String> {
    let prefix = format!("{component}-v");
    let version = tag
        .strip_prefix(&prefix)
        .ok_or_else(|| format!("Release tag {tag} is not a {component} release"))?;
    if !STABLE_VERSION_RE.is_match(version) {
        return Err(format!("Release tag {tag} has an invalid stable version"));
    }
    Ok(version.to_owned())
}

fn validated_github_proxy(raw: &str) -> Result<Option<String>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || ["direct", "none"].contains(&trimmed.to_ascii_lowercase().as_str()) {
        return Ok(None);
    }
    if trimmed
        .chars()
        .any(|ch| ch.is_whitespace() || ";&|`$<>{}[]()*!?\'\"".contains(ch))
    {
        return Err("Invalid github_proxy".to_owned());
    }
    let parsed = url::Url::parse(trimmed).map_err(|_| "Invalid github_proxy URL".to_owned())?;
    if parsed.scheme() != "https" {
        return Err("github_proxy must use HTTPS".to_owned());
    }
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err(
            "github_proxy must not contain credentials, query strings, or fragments".to_owned(),
        );
    }
    Ok(Some(parsed.to_string().trim_end_matches('/').to_owned()))
}

pub struct ReleaseClient {
    http: reqwest::Client,
    proxy_prefix: Option<String>,
    api_base: String,
}

impl ReleaseClient {
    pub fn from_environment(env: &UpgradeEnvironment) -> Result<Self, String> {
        let proxy_raw = env
            .get("SUPACLOUD_GITHUB_PROXY")
            .or_else(|| env.get("GH_PROXY"))
            .unwrap_or("");
        let proxy_prefix = validated_github_proxy(proxy_raw)?;
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(1800))
            .user_agent("supacloud-upgrader/1")
            .build()
            .map_err(|e| e.to_string())?;
        Ok(Self {
            http,
            proxy_prefix,
            api_base: RELEASES_API.to_owned(),
        })
    }

    #[cfg(test)]
    fn with_api_base(api_base: impl Into<String>, proxy_prefix: Option<String>) -> Self {
        Self {
            http: reqwest::Client::builder()
                .connect_timeout(Duration::from_secs(2))
                .timeout(Duration::from_secs(5))
                .user_agent("supacloud-upgrader-test/1")
                .build()
                .expect("test client"),
            proxy_prefix,
            api_base: api_base.into(),
        }
    }

    fn candidate_urls(&self, url: &str) -> Vec<String> {
        match &self.proxy_prefix {
            Some(prefix) => vec![format!("{prefix}/{url}"), url.to_owned()],
            None => vec![url.to_owned()],
        }
    }

    async fn fetch_json(&self, url: &str) -> Result<serde_json::Value, String> {
        let mut last_error = String::new();
        for candidate in self.candidate_urls(url) {
            let response = self
                .http
                .get(&candidate)
                .header("Accept", "application/vnd.github+json")
                .send()
                .await;
            match response {
                Ok(response) if response.status().is_success() => {
                    return response.json().await.map_err(|e| e.to_string());
                }
                Ok(response) => {
                    last_error = format!("HTTP {}", response.status());
                }
                Err(error) => {
                    last_error = error.to_string();
                }
            }
        }
        Err(format!(
            "Unable to retrieve GitHub release metadata: {last_error}"
        ))
    }

    async fn release_for_exact(
        &self,
        component: &str,
        version: &str,
        required_assets: &[&str],
    ) -> Result<GithubRelease, String> {
        let tag = component_tag(component, version);
        let url = format!("{}/tags/{tag}", self.api_base);
        let value = self.fetch_json(&url).await?;
        let release: GithubRelease =
            serde_json::from_value(value).map_err(|e| format!("Invalid release metadata: {e}"))?;
        validate_component_release(&release, component, required_assets)?;
        Ok(release)
    }

    async fn release_for_latest(
        &self,
        component: &str,
        required_assets: &[&str],
    ) -> Result<GithubRelease, String> {
        let prefix = format!("{component}-v");
        for page in 1..=10 {
            let separator = if self.api_base.contains('?') {
                '&'
            } else {
                '?'
            };
            let url = format!("{}{separator}per_page=100&page={page}", self.api_base);
            let value = self.fetch_json(&url).await?;
            let responses: Vec<GithubRelease> = serde_json::from_value(value)
                .map_err(|e| format!("Invalid release list metadata: {e}"))?;
            if responses.is_empty() {
                break;
            }
            if let Some(release) = responses.into_iter().find(|release| {
                !release.draft
                    && !release.prerelease
                    && release.tag_name.starts_with(&prefix)
                    && release.has_assets(required_assets)
            }) {
                validate_component_release(&release, component, required_assets)?;
                return Ok(release);
            }
        }
        Err(format!(
            "No {component} release contains all required artifacts and {RELEASE_CHECKSUMS_NAME}"
        ))
    }

    async fn resolve_release(
        &self,
        component: &str,
        requested: &str,
        required_assets: &[&str],
    ) -> Result<(GithubRelease, String), String> {
        let normalized = normalize_component_version(requested, component)?;
        if normalized == "latest" {
            let release = self.release_for_latest(component, required_assets).await?;
            let version = version_from_component_tag(&release.tag_name, component)?;
            Ok((release, version))
        } else {
            let release = self
                .release_for_exact(component, &normalized, required_assets)
                .await?;
            Ok((release, normalized))
        }
    }

    async fn download_asset(
        &self,
        release: &GithubRelease,
        asset_name: &str,
        destination: &Path,
    ) -> Result<(), String> {
        let url = release.asset_url(asset_name)?;
        let mut last_error = String::new();
        for candidate in self.candidate_urls(url) {
            match self.download_url(&candidate, destination).await {
                Ok(()) => return Ok(()),
                Err(error) => {
                    let _ = fs::remove_file(destination);
                    last_error = error;
                }
            }
        }
        Err(format!("Unable to download {asset_name}: {last_error}"))
    }

    async fn download_url(&self, url: &str, destination: &Path) -> Result<(), String> {
        let mut response = self.http.get(url).send().await.map_err(|e| e.to_string())?;
        if !response.status().is_success() {
            return Err(format!("HTTP {}", response.status()));
        }
        let mut file = tokio::fs::File::create(destination)
            .await
            .map_err(|e| e.to_string())?;
        use tokio::io::AsyncWriteExt;
        while let Some(chunk) = response.chunk().await.map_err(|e| e.to_string())? {
            file.write_all(&chunk).await.map_err(|e| e.to_string())?;
        }
        file.flush().await.map_err(|e| e.to_string())?;
        fs::set_permissions(destination, fs::Permissions::from_mode(0o600))
            .map_err(|e| e.to_string())?;
        Ok(())
    }
}

fn validate_component_release(
    release: &GithubRelease,
    component: &str,
    required_assets: &[&str],
) -> Result<(), String> {
    if release.draft || release.prerelease {
        return Err(format!(
            "Release {} must not be a draft or prerelease",
            release.tag_name
        ));
    }
    version_from_component_tag(&release.tag_name, component)?;
    if !release.has_assets(required_assets) {
        return Err(format!(
            "Release {} does not contain all required artifacts and {RELEASE_CHECKSUMS_NAME}",
            release.tag_name
        ));
    }
    Ok(())
}

pub struct PreparedUpgradeBundle {
    pub verified: VerifiedOfflineUpgradeBundle,
    pub management_version: String,
    pub edge_runtime_version: Option<String>,
    cleanup_dir: Option<PathBuf>,
}

impl PreparedUpgradeBundle {
    pub fn from_offline(
        verified: VerifiedOfflineUpgradeBundle,
        management_version: String,
        edge_runtime_version: Option<String>,
    ) -> Self {
        Self {
            verified,
            management_version,
            edge_runtime_version,
            cleanup_dir: None,
        }
    }

    pub fn management_binary_name(&self) -> String {
        format!("supacloud-linux-{}", host_arch_suffix())
    }

    pub fn edge_binary_name(&self) -> String {
        format!("supacloud-edge-runtime-linux-{}", host_arch_suffix())
    }
}

impl Drop for PreparedUpgradeBundle {
    fn drop(&mut self) {
        if let Some(dir) = &self.cleanup_dir {
            let _ = fs::remove_dir_all(dir);
        }
    }
}

fn create_secure_bundle_dir() -> Result<PathBuf, String> {
    let root = Path::new(RELEASE_BUNDLE_ROOT);
    fs::create_dir_all(root).map_err(|e| e.to_string())?;
    let meta = fs::symlink_metadata(root).map_err(|e| e.to_string())?;
    if !meta.file_type().is_dir() || meta.file_type().is_symlink() {
        return Err("Upgrade staging root must be a direct directory".to_owned());
    }
    #[cfg(unix)]
    fs::set_permissions(root, fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
    let dir = root.join(format!("online-{}", Uuid::new_v4()));
    fs::create_dir(&dir).map_err(|e| e.to_string())?;
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
    let canonical = fs::canonicalize(&dir).map_err(|e| e.to_string())?;
    Ok(canonical)
}

pub async fn prepare_online_upgrade_bundle(
    env: &UpgradeEnvironment,
    requested_management: Option<&str>,
    requested_edge: Option<&str>,
) -> Result<PreparedUpgradeBundle, String> {
    let client = ReleaseClient::from_environment(env)?;
    let arch = host_arch_suffix();
    let management_binary = format!("supacloud-linux-{arch}");
    let management_required = [
        RELEASE_MANIFEST_NAME,
        RELEASE_ATTESTATION_NAME,
        RELEASE_CHECKSUMS_NAME,
        management_binary.as_str(),
        "web-console-build.tar.gz",
    ];
    let management_request = requested_management
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .or_else(|| env.get("SUPACLOUD_UPGRADE_TAG"))
        .or_else(|| env.get("SUPACLOUD_UPGRADE_VERSION"))
        .unwrap_or("latest");
    let (management_release, management_version) = client
        .resolve_release("management-api", management_request, &management_required)
        .await?;

    let edge_request = requested_edge
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .or_else(|| env.get("SUPACLOUD_EDGE_RUNTIME_UPGRADE_TAG"))
        .map(str::to_owned);
    let edge_binary = format!("supacloud-edge-runtime-linux-{arch}");
    let edge_required = [
        RELEASE_MANIFEST_NAME,
        RELEASE_ATTESTATION_NAME,
        RELEASE_CHECKSUMS_NAME,
        edge_binary.as_str(),
    ];
    let edge_resolved = match edge_request {
        Some(request) => {
            let (release, version) = client
                .resolve_release("edge-runtime", &request, &edge_required)
                .await?;
            Some((release, version))
        }
        None => None,
    };

    let bundle_dir = create_secure_bundle_dir()?;
    let result = async {
        let management_dir = bundle_dir.join("management-api");
        fs::create_dir(&management_dir).map_err(|e| e.to_string())?;
        fs::set_permissions(&management_dir, fs::Permissions::from_mode(0o700))
            .map_err(|e| e.to_string())?;
        for asset in management_required {
            client
                .download_asset(&management_release, asset, &management_dir.join(asset))
                .await?;
        }
        if let Some((edge_release, _)) = &edge_resolved {
            let edge_dir = bundle_dir.join("edge-runtime");
            fs::create_dir(&edge_dir).map_err(|e| e.to_string())?;
            fs::set_permissions(&edge_dir, fs::Permissions::from_mode(0o700))
                .map_err(|e| e.to_string())?;
            for asset in edge_required {
                client
                    .download_asset(edge_release, asset, &edge_dir.join(asset))
                    .await?;
            }
        }
        let edge_spec = edge_resolved
            .as_ref()
            .map(|(_, version)| ComponentVerifySpec {
                version: version.clone(),
                binary_name: edge_binary.clone(),
            });
        let verified = load_offline_upgrade_bundle(&OfflineUpgradeBundleRequest {
            asset_bundle_dir: bundle_dir.to_string_lossy().into_owned(),
            management: ComponentVerifySpec {
                version: management_version.clone(),
                binary_name: management_binary.clone(),
            },
            edge_runtime: edge_spec,
            skip_gh_attestation: false,
        })?;
        Ok::<_, String>(PreparedUpgradeBundle {
            verified,
            management_version: management_version.clone(),
            edge_runtime_version: edge_resolved.as_ref().map(|(_, version)| version.clone()),
            cleanup_dir: Some(bundle_dir.clone()),
        })
    }
    .await;
    if result.is_err() {
        let _ = fs::remove_dir_all(&bundle_dir);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_component_versions_and_tags() {
        assert_eq!(
            normalize_component_version("management-api-v0.172.1", "management-api").unwrap(),
            "0.172.1"
        );
        assert_eq!(
            normalize_component_version("v0.53.0", "edge-runtime").unwrap(),
            "0.53.0"
        );
        assert_eq!(
            normalize_component_version("latest", "edge-runtime").unwrap(),
            "latest"
        );
        assert_eq!(
            component_tag("management-api", "0.172.1"),
            "management-api-v0.172.1"
        );
        assert_eq!(
            component_tag("edge-runtime", "edge-runtime-v0.53.0"),
            "edge-runtime-v0.53.0"
        );
        assert!(normalize_component_version("0.172.1-rc.1", "management-api").is_err());
        assert!(normalize_component_version("01.2.3", "management-api").is_err());
        assert_eq!(
            host_arch_suffix(),
            if cfg!(target_arch = "aarch64") {
                "arm64"
            } else {
                "amd64"
            }
        );
    }

    #[test]
    fn selects_latest_component_release_with_required_assets_only() {
        let releases = vec![
            GithubRelease {
                tag_name: "compiler-v0.100.0".to_owned(),
                draft: false,
                prerelease: false,
                assets: vec![],
            },
            GithubRelease {
                tag_name: "management-api-v0.172.0".to_owned(),
                draft: false,
                prerelease: false,
                assets: vec![],
            },
            GithubRelease {
                tag_name: "management-api-v0.172.1".to_owned(),
                draft: false,
                prerelease: false,
                assets: ["SHA256SUMS", "supacloud-linux-amd64"]
                    .iter()
                    .map(|name| ReleaseAsset {
                        name: (*name).to_owned(),
                        browser_download_url: format!("https://example.invalid/{name}"),
                    })
                    .collect(),
            },
        ];
        let required = ["SHA256SUMS", "supacloud-linux-amd64"];
        let selected = releases
            .into_iter()
            .find(|release| {
                !release.draft
                    && !release.prerelease
                    && release.tag_name.starts_with("management-api-v")
                    && release.has_assets(&required)
            })
            .unwrap();
        assert_eq!(selected.tag_name, "management-api-v0.172.1");
        validate_component_release(&selected, "management-api", &required).unwrap();
        assert!(validate_component_release(
            &GithubRelease {
                tag_name: "management-api-v0.172.1".to_owned(),
                draft: false,
                prerelease: false,
                assets: vec![],
            },
            "management-api",
            &required
        )
        .is_err());
    }

    #[test]
    fn proxy_normalization_ignores_direct_and_none() {
        assert_eq!(
            validated_github_proxy("https://proxy.example/").unwrap(),
            Some("https://proxy.example".to_owned())
        );
        assert_eq!(validated_github_proxy("direct").unwrap(), None);
        assert_eq!(validated_github_proxy("none").unwrap(), None);
        assert!(validated_github_proxy("http://proxy.example").is_err());
        assert!(validated_github_proxy("https://user:pass@proxy.example").is_err());
        assert!(validated_github_proxy("https://proxy.example/?q=1").is_err());
        assert!(validated_github_proxy("https://proxy.example/#x").is_err());
        let client = ReleaseClient::with_api_base(
            "https://api.example/releases",
            Some("https://p".to_owned()),
        );
        assert_eq!(
            client.candidate_urls("https://github.com/x"),
            vec!["https://p/https://github.com/x", "https://github.com/x"]
        );
    }
}
