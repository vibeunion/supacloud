//! Per-function `verify_jwt`, `version`, and `background_routes` policy read
//! from the authoritative on-disk function activation metadata:
//! 1. `<functions_root>/<ref>/.project-release.json` (project release layout,
//!    matching Edge Runtime's primary source of truth)
//! 2. `<functions_root>/<ref>/<slug>.config.json` (legacy single-function config)
//!
//! Also inspects tenant `.env` and Edge Runtime `.env` (with mtime caching) for
//! `SUPACLOUD_THIRD_PARTY_JWT_POLICY` / `SUPACLOUD_SERVICE_JWT_VERIFIER` so
//! multi-tenant production gateways defer third-party JWTs to Edge Runtime.

use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::RwLock;
use std::time::SystemTime;
use supacloud_dataplane_core::auth_kernel::FunctionAuthDecider;

#[derive(Debug, Clone, PartialEq, Eq)]
struct FileFingerprint {
    modified: Option<SystemTime>,
    len: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedFunctionMeta {
    pub requires_jwt: bool,
    pub version: String,
    pub background_routes: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct CachedPolicy {
    release_fp: Option<FileFingerprint>,
    single_fp: Option<FileFingerprint>,
    meta: Option<ResolvedFunctionMeta>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct CachedTenantVerifier {
    tenant_fp: Option<FileFingerprint>,
    edge_fp: Option<FileFingerprint>,
    has_extra_verifier: bool,
}

#[derive(Debug)]
pub struct FunctionAuthPolicy {
    functions_dir: PathBuf,
    cache: RwLock<HashMap<String, CachedPolicy>>,
    verifier_cache: RwLock<HashMap<String, CachedTenantVerifier>>,
}

impl FunctionAuthPolicy {
    pub fn from_env() -> Self {
        let functions_dir = std::env::var_os("SUPACLOUD_FUNCTIONS_DIR")
            .or_else(|| std::env::var_os("FUNCTIONS_ROOT"))
            .or_else(|| std::env::var_os("EDGE_FUNCTIONS_DIR"))
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("/opt/supacloud/functions"));
        Self::new(functions_dir)
    }

    pub fn new(functions_dir: impl Into<PathBuf>) -> Self {
        Self {
            functions_dir: functions_dir.into(),
            cache: RwLock::new(HashMap::new()),
            verifier_cache: RwLock::new(HashMap::new()),
        }
    }

    /// Resolves full on-disk metadata (`requires_jwt`, `version`, `background_routes`)
    /// for `(project_ref, slug)`. Returns `None` when neither `.project-release.json`
    /// nor `<slug>.config.json` exists or defines this function.
    pub fn resolve_meta(&self, project_ref: &str, slug: &str) -> Option<ResolvedFunctionMeta> {
        if !is_safe_segment(project_ref) || !is_safe_segment(slug) {
            return None;
        }
        let key = format!("{project_ref}/{slug}");
        let release_path = self.release_path(project_ref);
        let single_path = self.config_path(project_ref, slug);

        let release_fp = file_fingerprint(&release_path);
        let single_fp = file_fingerprint(&single_path);

        if release_fp.is_none() && single_fp.is_none() {
            self.cache
                .write()
                .unwrap_or_else(|err| err.into_inner())
                .remove(&key);
            return None;
        }

        if let Some(cached) = self
            .cache
            .read()
            .unwrap_or_else(|err| err.into_inner())
            .get(&key)
            .filter(|cached| cached.release_fp == release_fp && cached.single_fp == single_fp)
        {
            return cached.meta.clone();
        }

        let meta = match read_release_meta(&release_path, slug) {
            Some(v) => v,
            None => read_single_meta(&single_path),
        };

        self.cache
            .write()
            .unwrap_or_else(|err| err.into_inner())
            .insert(
                key,
                CachedPolicy {
                    release_fp,
                    single_fp,
                    meta: meta.clone(),
                },
            );
        meta
    }

    /// Returns `true` unless the active project release member or single-function
    /// config explicitly sets `"verify_jwt": false`. Missing or malformed config
    /// fails closed.
    pub fn requires_jwt(&self, project_ref: &str, slug: &str) -> bool {
        self.decider(project_ref, slug).verify_jwt()
    }

    /// Resolves the shared `verify_jwt` decision policy for a function.
    pub fn decider(&self, project_ref: &str, slug: &str) -> FunctionAuthDecider {
        let requires_jwt = self
            .resolve_meta(project_ref, slug)
            .map(|m| m.requires_jwt)
            .unwrap_or(true);
        FunctionAuthDecider::new(requires_jwt, false)
    }

    /// Checks whether `subpath` matches the authoritative on-disk `background_routes`
    /// for `(project_ref, slug)`.
    /// - Returns `Some(Some(version))` when an on-disk manifest exists and `subpath` matches.
    /// - Returns `Some(None)` when an on-disk manifest exists and `subpath` does NOT match.
    /// - Returns `None` when no on-disk manifest exists (caller should fall back to snapshot).
    pub fn match_background_route(
        &self,
        project_ref: &str,
        slug: &str,
        subpath: &str,
    ) -> Option<Option<String>> {
        let meta = self.resolve_meta(project_ref, slug)?;
        let matched = meta
            .background_routes
            .iter()
            .any(|pattern| route_pattern_matches(subpath, pattern));
        if matched {
            Some(Some(meta.version))
        } else {
            Some(None)
        }
    }

    /// Checks process environment, tenant `<project_ref>.env`, and `/etc/supabase/edge-runtime.env`
    /// (with mtime caching) for `SUPACLOUD_THIRD_PARTY_JWT_POLICY` or `SUPACLOUD_SERVICE_JWT_VERIFIER`.
    pub fn has_extra_jwt_verifier(&self, project_ref: &str, tenants_dir: &Path) -> bool {
        if std::env::var("SUPACLOUD_THIRD_PARTY_JWT_POLICY")
            .ok()
            .is_some_and(|v| !v.trim().is_empty())
            || std::env::var("SUPACLOUD_SERVICE_JWT_VERIFIER")
                .ok()
                .is_some_and(|v| !v.trim().is_empty())
        {
            return true;
        }
        if !is_safe_segment(project_ref) {
            return false;
        }
        let tenant_env_path = tenants_dir.join(format!("{project_ref}.env"));
        let edge_env_path = Path::new("/etc/supabase/edge-runtime.env");
        let tenant_fp = file_fingerprint(&tenant_env_path);
        let edge_fp = file_fingerprint(edge_env_path);

        if let Some(cached) = self
            .verifier_cache
            .read()
            .unwrap_or_else(|err| err.into_inner())
            .get(project_ref)
            .filter(|c| c.tenant_fp == tenant_fp && c.edge_fp == edge_fp)
        {
            return cached.has_extra_verifier;
        }

        let has_extra =
            env_file_has_jwt_verifier(&tenant_env_path) || env_file_has_jwt_verifier(edge_env_path);

        self.verifier_cache
            .write()
            .unwrap_or_else(|err| err.into_inner())
            .insert(
                project_ref.to_owned(),
                CachedTenantVerifier {
                    tenant_fp,
                    edge_fp,
                    has_extra_verifier: has_extra,
                },
            );
        has_extra
    }

    fn release_path(&self, project_ref: &str) -> PathBuf {
        self.functions_dir
            .join(project_ref)
            .join(".project-release.json")
    }

    fn config_path(&self, project_ref: &str, slug: &str) -> PathBuf {
        self.functions_dir
            .join(project_ref)
            .join(format!("{slug}.config.json"))
    }
}

fn env_file_has_jwt_verifier(path: &Path) -> bool {
    let Ok(content) = fs::read_to_string(path) else {
        return false;
    };
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if let Some((k, v)) = trimmed.split_once('=') {
            let key = k.trim();
            if matches!(
                key,
                "SUPACLOUD_THIRD_PARTY_JWT_POLICY" | "SUPACLOUD_SERVICE_JWT_VERIFIER"
            ) {
                let val = v.trim().trim_matches('"').trim_matches('\'');
                if !val.is_empty() {
                    return true;
                }
            }
        }
    }
    false
}

fn normalize_route_path(path: &str) -> String {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return "/".to_owned();
    }
    let with_slash = if trimmed.starts_with('/') {
        trimmed.to_owned()
    } else {
        format!("/{trimmed}")
    };
    let stripped = with_slash.trim_end_matches('/');
    if stripped.is_empty() {
        "/".to_owned()
    } else {
        stripped.to_owned()
    }
}

pub fn route_pattern_matches(subpath: &str, pattern: &str) -> bool {
    let clean_sub = normalize_route_path(subpath);
    if let Some(prefix) = pattern.trim().strip_suffix("/*") {
        let norm_prefix = normalize_route_path(prefix);
        if norm_prefix == "/" {
            return true;
        }
        return clean_sub == norm_prefix || clean_sub.starts_with(&format!("{norm_prefix}/"));
    }
    let norm_pat = normalize_route_path(pattern);
    if norm_pat == "/" {
        return clean_sub == "/";
    }
    clean_sub == norm_pat || clean_sub.starts_with(&format!("{norm_pat}/"))
}

fn file_fingerprint(path: &Path) -> Option<FileFingerprint> {
    let metadata = fs::metadata(path).ok()?;
    Some(FileFingerprint {
        modified: metadata.modified().ok(),
        len: metadata.len(),
    })
}

fn is_safe_segment(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn extract_background_routes(cfg: &Value) -> Vec<String> {
    cfg.get("background_routes")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

fn extract_version(primary: &Value, fallback: Option<&Value>) -> String {
    primary
        .get("version")
        .or_else(|| fallback.and_then(|f| f.get("version")))
        .and_then(|v| {
            v.as_str()
                .map(ToOwned::to_owned)
                .or_else(|| v.as_u64().map(|n| n.to_string()))
        })
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "1".to_owned())
}

/// Resolves function metadata from `.project-release.json` if the release file exists
/// and contains an entry for `slug`. Returns `None` when the release file is
/// absent or does not list `slug`, allowing fallback to legacy `<slug>.config.json`.
/// Returns `Some(None)` when the release explicitly marks `slug` as `absent`.
fn read_release_meta(path: &Path, slug: &str) -> Option<Option<ResolvedFunctionMeta>> {
    let bytes = fs::read(path).ok()?;
    let document = serde_json::from_slice::<Value>(&bytes).ok()?;
    let members = document
        .get("members")
        .or_else(|| document.get("functions"))
        .and_then(Value::as_object)?;
    let member = members.get(slug)?;
    let target_state = member
        .get("authority")
        .and_then(|a| a.get("target_state"))
        .and_then(Value::as_str);
    if matches!(target_state, Some("absent")) {
        return Some(Some(ResolvedFunctionMeta {
            requires_jwt: true,
            version: "1".to_owned(),
            background_routes: Vec::new(),
        }));
    }
    let cfg = member.get("config").unwrap_or(member);
    let verify_jwt = cfg.get("verify_jwt").or_else(|| member.get("verify_jwt"));
    let background_routes = {
        let from_cfg = extract_background_routes(cfg);
        if from_cfg.is_empty() {
            extract_background_routes(member)
        } else {
            from_cfg
        }
    };
    let version = extract_version(cfg, Some(member));
    Some(Some(ResolvedFunctionMeta {
        requires_jwt: !matches!(verify_jwt, Some(Value::Bool(false))),
        version,
        background_routes,
    }))
}

fn read_single_meta(path: &Path) -> Option<ResolvedFunctionMeta> {
    let bytes = fs::read(path).ok()?;
    let document = serde_json::from_slice::<Value>(&bytes).ok()?;
    Some(ResolvedFunctionMeta {
        requires_jwt: !matches!(document.get("verify_jwt"), Some(Value::Bool(false))),
        version: extract_version(&document, None),
        background_routes: extract_background_routes(&document),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_verify_jwt_false_and_defaults_closed() {
        let tmp = tempfile::TempDir::new().unwrap();
        let project_dir = tmp.path().join("dglewlzugrtygzysqrce");
        fs::create_dir_all(&project_dir).unwrap();
        let policy = FunctionAuthPolicy::new(tmp.path());

        assert!(policy.requires_jwt("dglewlzugrtygzysqrce", "data-organization"));
        assert_eq!(
            policy.match_background_route("dglewlzugrtygzysqrce", "data-organization", "/run"),
            None
        );

        let config = project_dir.join("data-organization.config.json");
        fs::write(
            &config,
            r#"{"verify_jwt":false,"version":"72","background_routes":["/jobs","/export/*"]}"#,
        )
        .unwrap();
        assert!(!policy.requires_jwt("dglewlzugrtygzysqrce", "data-organization"));
        assert_eq!(
            policy.match_background_route("dglewlzugrtygzysqrce", "data-organization", "/jobs/123"),
            Some(Some("72".to_owned()))
        );
        assert_eq!(
            policy.match_background_route("dglewlzugrtygzysqrce", "data-organization", "/sync"),
            Some(None)
        );

        fs::write(&config, r#"{"verify_jwt":true,"version":"73-longer"}"#).unwrap();
        assert!(policy.requires_jwt("dglewlzugrtygzysqrce", "data-organization"));

        fs::write(&config, r#"{"verify_jwt":"false"}"#).unwrap();
        assert!(policy.requires_jwt("dglewlzugrtygzysqrce", "data-organization"));
        fs::write(&config, "not-json").unwrap();
        assert!(policy.requires_jwt("dglewlzugrtygzysqrce", "data-organization"));

        assert!(policy.requires_jwt("../etc", "passwd"));
        assert!(policy.requires_jwt("dglewlzugrtygzysqrce", "../data-organization"));
    }

    #[test]
    fn prioritizes_project_release_manifest_and_reads_tenant_env_jwt_verifier() {
        let tmp = tempfile::TempDir::new().unwrap();
        let project_dir = tmp.path().join("projrelease1234567890");
        fs::create_dir_all(&project_dir).unwrap();
        let policy = FunctionAuthPolicy::new(tmp.path());

        fs::write(
            project_dir.join("public-hook.config.json"),
            r#"{"verify_jwt":true}"#,
        )
        .unwrap();
        let release_path = project_dir.join(".project-release.json");
        fs::write(
            &release_path,
            r#"{
                "schema": "supacloud.project-function-release.v1",
                "project_ref": "projrelease1234567890",
                "members": {
                    "public-hook": {
                        "config": { "verify_jwt": false, "version": "9", "background_routes": ["/webhook"] },
                        "authority": { "target_state": "active" }
                    },
                    "private-fn": {
                        "config": { "verify_jwt": true },
                        "authority": { "target_state": "active" }
                    }
                }
            }"#,
        )
        .unwrap();
        assert!(!policy.requires_jwt("projrelease1234567890", "public-hook"));
        assert_eq!(
            policy.match_background_route("projrelease1234567890", "public-hook", "/webhook"),
            Some(Some("9".to_owned()))
        );
        assert!(policy.requires_jwt("projrelease1234567890", "private-fn"));

        // Tenant .env third-party JWT verifier discovery
        let tenants_dir = tmp.path().join("tenants");
        fs::create_dir_all(&tenants_dir).unwrap();
        assert!(!policy.has_extra_jwt_verifier("projrelease1234567890", &tenants_dir));
        fs::write(
            tenants_dir.join("projrelease1234567890.env"),
            "SUPACLOUD_THIRD_PARTY_JWT_POLICY='{\"issuers\":[\"https://clerk.example\"]}'\n",
        )
        .unwrap();
        assert!(policy.has_extra_jwt_verifier("projrelease1234567890", &tenants_dir));
    }
}
