//! One-way delegation bridge from `supacloud-db-governance` to project-local `@supacloud/db`
//! (`libpg-query` PostgreSQL 18 native grammar engine).
//!
//! When `@supacloud/db` and `bun`/`node` are installed locally (and neither `--offline-rust` nor
//! `SUPACLOUD_DB_FORCE_RUST=1` is set), CLI invocations delegate directly to `@supacloud/db` so
//! `platformd sql-impact` / `supacloud-db` never split-brains against `libpg-query`. On zero-Node
//! hosts, `supacloud-db-governance` falls back cleanly to its pure-Rust `sqlparser` preflight engine.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

fn find_executable_on_path(name: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn find_js_runner(require_bun: bool) -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("SUPACLOUD_BUN_BIN") {
        let p = PathBuf::from(explicit.trim());
        if p.is_file() {
            return Some(p);
        }
    }
    if let Some(bun) = find_executable_on_path("bun") {
        return Some(bun);
    }
    if !require_bun {
        if let Some(node) = find_executable_on_path("node") {
            return Some(node);
        }
    }
    None
}

pub fn should_force_rust_db_engine(args: &[String]) -> bool {
    if args.iter().any(|a| a == "--offline-rust") {
        return true;
    }
    std::env::var("SUPACLOUD_DB_FORCE_RUST")
        .ok()
        .is_some_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
}

pub fn strip_offline_rust_flag(args: &[String]) -> Vec<String> {
    args.iter()
        .filter(|a| a.as_str() != "--offline-rust")
        .cloned()
        .collect()
}

pub fn resolve_authoritative_ts_db_entrypoint(
    search_root: &Path,
    candidates: &[&str],
) -> Option<(PathBuf, PathBuf)> {
    let start = fs::canonicalize(search_root).unwrap_or_else(|_| search_root.to_path_buf());
    let mut cur = start.as_path();
    loop {
        for rel in candidates {
            let entry = cur.join(rel);
            if entry.is_file() {
                let is_ts = entry
                    .extension()
                    .and_then(|s| s.to_str())
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("ts"));
                if is_ts
                    && !cur.join("packages/db/node_modules/libpg-query").exists()
                    && !cur.join("node_modules/libpg-query").exists()
                {
                    continue;
                }
                if let Some(runner) = find_js_runner(is_ts) {
                    return Some((runner, entry));
                }
            }
        }
        let Some(parent) = cur.parent() else {
            break;
        };
        if parent == cur {
            break;
        }
        cur = parent;
    }
    None
}

pub fn try_delegate_to_ts_db_cli(
    search_root: &Path,
    candidates: &[&str],
    args: &[String],
) -> Option<i32> {
    if should_force_rust_db_engine(args) {
        return None;
    }
    let (runner, entrypoint) = resolve_authoritative_ts_db_entrypoint(search_root, candidates)?;
    let status = Command::new(runner)
        .arg(entrypoint)
        .args(args)
        .env("SUPACLOUD_DB_FORCE_RUST", "1")
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .status()
        .ok()?;
    Some(status.code().unwrap_or(1))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn offline_rust_flag_and_env_bypass_ts_delegation_deterministically() {
        assert!(should_force_rust_db_engine(&["--offline-rust".to_owned()]));
        assert_eq!(
            strip_offline_rust_flag(&["check".to_owned(), "--offline-rust".to_owned()]),
            vec!["check".to_owned()]
        );
    }
}
