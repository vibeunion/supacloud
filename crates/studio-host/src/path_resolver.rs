//! Web Console directory discovery and strict lexical/canonical asset path confinement.

use percent_encoding::percent_decode_str;
use std::fs;
use std::path::{Path, PathBuf};

pub const WEB_CONSOLE_CURRENT_DIR: &str = "/opt/supacloud/web-console/current";
pub const WEB_CONSOLE_LEGACY_DIR: &str = "/opt/supacloud/packages/web-console/build";

pub fn has_web_console_index_html(directory: &Path) -> bool {
    fs::metadata(directory.join("index.html")).is_ok_and(|m| m.is_file())
}

pub fn resolve_web_console_dir_with(
    configured_dir: Option<&str>,
    current_dir: &Path,
    legacy_dir: &Path,
) -> PathBuf {
    if let Some(configured) = configured_dir.map(str::trim).filter(|s| !s.is_empty()) {
        let candidate = Path::new(configured);
        if has_web_console_index_html(candidate) {
            return candidate.to_path_buf();
        }
    }
    if has_web_console_index_html(current_dir) {
        return current_dir.to_path_buf();
    }
    if has_web_console_index_html(legacy_dir) {
        return legacy_dir.to_path_buf();
    }
    current_dir.to_path_buf()
}

pub fn resolve_web_console_dir_from_env() -> PathBuf {
    let configured = std::env::var("WEB_CONSOLE_DIR").ok();
    resolve_web_console_dir_with(
        configured.as_deref(),
        Path::new(WEB_CONSOLE_CURRENT_DIR),
        Path::new(WEB_CONSOLE_LEGACY_DIR),
    )
}

/// Decodes and normalizes a URL path into a safe relative path (without leading `/`),
/// rejecting traversal (`..`), dot segments, backslashes, or control/NUL bytes.
pub fn sanitize_relative_url_path(url_path: &str) -> Option<String> {
    if !url_path.starts_with('/') {
        return None;
    }
    let decoded = percent_decode_str(url_path).decode_utf8().ok()?;
    if decoded
        .bytes()
        .any(|b| b <= 0x1f || b == 0x7f || b == b'\\')
    {
        return None;
    }
    let trimmed = decoded.trim_start_matches('/');
    if trimmed.is_empty() {
        return Some("index.html".to_owned());
    }
    let mut parts = Vec::new();
    for seg in trimmed.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return None;
        }
        parts.push(seg);
    }
    Some(parts.join("/"))
}

/// Confines a candidate relative path inside `root`, verifying the target is a non-empty regular file
/// whose canonical path remains inside canonical `root` (defeating symlink escape).
pub fn resolve_confined_regular_file(root: &Path, relative_path: &str) -> Option<PathBuf> {
    let canonical_root = fs::canonicalize(root).ok()?;
    let candidate = canonical_root.join(relative_path);
    let canonical_file = fs::canonicalize(&candidate).ok()?;
    if !canonical_file.starts_with(&canonical_root) {
        return None;
    }
    let meta = fs::metadata(&canonical_file).ok()?;
    if !meta.is_file() || meta.len() == 0 {
        return None;
    }
    Some(canonical_file)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_web_console_dir_priority_order() {
        let tmp = tempfile::tempdir().unwrap();
        let env_dir = tmp.path().join("env");
        let cur_dir = tmp.path().join("current");
        let leg_dir = tmp.path().join("legacy");
        fs::create_dir_all(&env_dir).unwrap();
        fs::create_dir_all(&cur_dir).unwrap();
        fs::create_dir_all(&leg_dir).unwrap();

        // Fallback to current_dir when none have index.html
        assert_eq!(
            resolve_web_console_dir_with(Some(env_dir.to_str().unwrap()), &cur_dir, &leg_dir),
            cur_dir
        );

        // Legacy picked when only legacy has index.html
        fs::write(leg_dir.join("index.html"), "<html>legacy</html>").unwrap();
        assert_eq!(
            resolve_web_console_dir_with(None, &cur_dir, &leg_dir),
            leg_dir
        );

        // Current wins over legacy
        fs::write(cur_dir.join("index.html"), "<html>current</html>").unwrap();
        assert_eq!(
            resolve_web_console_dir_with(None, &cur_dir, &leg_dir),
            cur_dir
        );

        // Configured WEB_CONSOLE_DIR wins when valid
        fs::write(env_dir.join("index.html"), "<html>env</html>").unwrap();
        assert_eq!(
            resolve_web_console_dir_with(Some(env_dir.to_str().unwrap()), &cur_dir, &leg_dir),
            env_dir
        );
    }

    #[test]
    fn rejects_traversal_backslash_and_encoded_escapes() {
        assert_eq!(
            sanitize_relative_url_path("/"),
            Some("index.html".to_owned())
        );
        assert_eq!(
            sanitize_relative_url_path("/_app/immutable/entry/app.12ab34cd.js"),
            Some("_app/immutable/entry/app.12ab34cd.js".to_owned())
        );
        assert_eq!(sanitize_relative_url_path("/../etc/passwd"), None);
        assert_eq!(sanitize_relative_url_path("/_app/%2e%2e/secret"), None);
        assert_eq!(sanitize_relative_url_path("/_app/foo\\bar"), None);
        assert_eq!(sanitize_relative_url_path("/_app/foo%00.js"), None);
    }
}
