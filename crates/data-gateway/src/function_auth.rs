//! Per-function `verify_jwt` policy read from the authoritative on-disk
//! function activation config (`<functions_root>/<ref>/<slug>.config.json`).
//!
//! Edge Runtime already resolves the same config file and skips JWT
//! verification when `verify_jwt` is `false`. The data-gateway must not
//! require a gateway credential before forwarding such public functions,
//! otherwise the request never reaches the function's own authentication
//! (for example an `X-AI-TOKEN` header check).
//!
//! The cache is invalidated by file metadata so config patches become
//! effective without restarting or republishing the data-plane snapshot.

use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::RwLock;
use std::time::SystemTime;

#[derive(Debug, Clone, PartialEq, Eq)]
struct CachedPolicy {
    modified: Option<SystemTime>,
    len: u64,
    requires_jwt: bool,
}

#[derive(Debug)]
pub struct FunctionAuthPolicy {
    functions_dir: PathBuf,
    cache: RwLock<HashMap<String, CachedPolicy>>,
}

impl FunctionAuthPolicy {
    pub fn from_env() -> Self {
        let functions_dir = std::env::var_os("SUPACLOUD_FUNCTIONS_DIR")
            .or_else(|| std::env::var_os("FUNCTIONS_ROOT"))
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("/opt/supacloud/functions"));
        Self::new(functions_dir)
    }

    pub fn new(functions_dir: impl Into<PathBuf>) -> Self {
        Self {
            functions_dir: functions_dir.into(),
            cache: RwLock::new(HashMap::new()),
        }
    }

    /// Returns `true` unless the active function config explicitly sets
    /// `"verify_jwt": false`. Missing or malformed config fails closed.
    pub fn requires_jwt(&self, project_ref: &str, slug: &str) -> bool {
        if !is_safe_segment(project_ref) || !is_safe_segment(slug) {
            return true;
        }
        let key = format!("{project_ref}/{slug}");
        let path = self.config_path(project_ref, slug);
        let Ok(metadata) = fs::metadata(&path) else {
            self.cache
                .write()
                .unwrap_or_else(|err| err.into_inner())
                .remove(&key);
            return true;
        };
        let modified = metadata.modified().ok();
        let len = metadata.len();
        if let Some(cached) = self
            .cache
            .read()
            .unwrap_or_else(|err| err.into_inner())
            .get(&key)
            .filter(|cached| cached.modified == modified && cached.len == len)
        {
            return cached.requires_jwt;
        }
        let requires_jwt = read_requires_jwt(&path);
        self.cache
            .write()
            .unwrap_or_else(|err| err.into_inner())
            .insert(
                key,
                CachedPolicy {
                    modified,
                    len,
                    requires_jwt,
                },
            );
        requires_jwt
    }

    fn config_path(&self, project_ref: &str, slug: &str) -> PathBuf {
        self.functions_dir
            .join(project_ref)
            .join(format!("{slug}.config.json"))
    }
}

fn is_safe_segment(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn read_requires_jwt(path: &Path) -> bool {
    let Ok(bytes) = fs::read(path) else {
        return true;
    };
    let Ok(document) = serde_json::from_slice::<Value>(&bytes) else {
        return true;
    };
    !matches!(document.get("verify_jwt"), Some(Value::Bool(false)))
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

        // Missing config requires authentication.
        assert!(policy.requires_jwt("dglewlzugrtygzysqrce", "data-organization"));

        let config = project_dir.join("data-organization.config.json");
        fs::write(&config, r#"{"verify_jwt":false,"version":"72"}"#).unwrap();
        assert!(!policy.requires_jwt("dglewlzugrtygzysqrce", "data-organization"));

        // Config changes are picked up through metadata invalidation.
        fs::write(&config, r#"{"verify_jwt":true,"version":"73-longer"}"#).unwrap();
        assert!(policy.requires_jwt("dglewlzugrtygzysqrce", "data-organization"));

        fs::write(&config, r#"{"verify_jwt":false}"#).unwrap();
        assert!(!policy.requires_jwt("dglewlzugrtygzysqrce", "data-organization"));

        // Non-boolean or malformed policy values fail closed.
        fs::write(&config, r#"{"verify_jwt":"false"}"#).unwrap();
        assert!(policy.requires_jwt("dglewlzugrtygzysqrce", "data-organization"));
        fs::write(&config, "not-json").unwrap();
        assert!(policy.requires_jwt("dglewlzugrtygzysqrce", "data-organization"));

        // Unsafe path segments never escape the functions root.
        assert!(policy.requires_jwt("../etc", "passwd"));
        assert!(policy.requires_jwt("dglewlzugrtygzysqrce", "../data-organization"));
    }
}
