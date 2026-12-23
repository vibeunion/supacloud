//! Host CoW branch clone capabilities prober (`zfs_clone` / `juicefs_clone` / `pg18_file_copy` / `pg_dump`).
//!
//! Replaces `packages/management-api/src/services/branch-clone-backend.ts`
//! using 100% safe `#![forbid(unsafe_code)]` Rust.

use regex::Regex;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::LazyLock;
use std::time::Duration;
use supacloud_opsd::tokio_postgres::{self, NoTls};

static PG_IDENT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^[A-Za-z_][A-Za-z0-9_$-]{0,62}$").expect("postgres identifier regex")
});

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BranchCloneCapabilities {
    pub pg_dump: bool,
    pub schema_only: bool,
    pub full_clone: bool,
    pub zfs_clone_supported: bool,
    pub juicefs_clone_supported: bool,
    pub pg18_file_copy_supported: bool,
    pub active_default_strategy: String,
    pub probed_at: String,
    pub note: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CowCloneArtifact {
    pub backend: String,
    pub parent_ref: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dataset: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub snapshot: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mountpoint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

pub fn build_capability_note(zfs: bool, juicefs: bool, pg18: bool) -> String {
    if zfs || juicefs || pg18 {
        let mut active = Vec::new();
        if zfs {
            active.push("zfs_clone");
        }
        if juicefs {
            active.push("juicefs_clone");
        }
        if pg18 {
            active.push("pg18_file_copy");
        }
        format!(
            "Host fast-clone backend ready ({}); portable pg_dump/psql handles fallback cloning.",
            active.join(", ")
        )
    } else {
        "CoW clones (zfs_clone / juicefs_clone) require Linux host ZFS/JuiceFS configuration; portable pg_dump/psql executes by default.".to_owned()
    }
}

pub fn resolve_effective_branch_clone_strategy(
    requested: &str,
    data_mode: &str,
    caps: &BranchCloneCapabilities,
) -> Result<String, String> {
    if data_mode == "schema_only" || requested == "pg_dump" {
        return Ok("pg_dump".to_owned());
    }
    match requested {
        "auto" => {
            if caps.zfs_clone_supported {
                Ok("zfs_clone".to_owned())
            } else if caps.juicefs_clone_supported {
                Ok("juicefs_clone".to_owned())
            } else if caps.pg18_file_copy_supported {
                Ok("pg18_file_copy".to_owned())
            } else {
                Ok("pg_dump".to_owned())
            }
        }
        "zfs_clone" => {
            if !caps.zfs_clone_supported {
                return Err(
                    "Requested branch clone strategy 'zfs_clone' is not available on this host"
                        .to_owned(),
                );
            }
            Ok("zfs_clone".to_owned())
        }
        "pg18_file_copy" => {
            if !caps.pg18_file_copy_supported {
                return Err(
                    "Requested branch clone strategy 'pg18_file_copy' is not available on this host"
                        .to_owned(),
                );
            }
            Ok("pg18_file_copy".to_owned())
        }
        "juicefs_clone" => {
            if !caps.juicefs_clone_supported {
                return Err(
                    "Requested branch clone strategy 'juicefs_clone' is not available on this host"
                        .to_owned(),
                );
            }
            Ok("juicefs_clone".to_owned())
        }
        other => Err(format!(
            "Requested branch clone strategy '{other}' is not available on this host"
        )),
    }
}

pub fn quote_pg_ident(identifier: &str) -> Result<String, String> {
    if !PG_IDENT_RE.is_match(identifier) {
        return Err(format!(
            "Invalid PostgreSQL identifier for FILE_COPY: {identifier}"
        ));
    }
    Ok(format!("\"{}\"", identifier.replace('"', "\"\"")))
}

pub fn snapshot_template_db_name(parent_db_name: &str) -> Result<String, String> {
    let suffix = "__tpl";
    let max_prefix = 63 - suffix.len();
    let mut end = parent_db_name.len().min(max_prefix);
    while end > 0 && !parent_db_name.is_char_boundary(end) {
        end -= 1;
    }
    let candidate = format!("{}{suffix}", &parent_db_name[..end]);
    let _ = quote_pg_ident(&candidate)?;
    Ok(candidate)
}

pub fn build_pg18_file_copy_sql(
    target_db: &str,
    template_db: &str,
    owner_role: &str,
) -> Result<String, String> {
    Ok(format!(
        "CREATE DATABASE {} TEMPLATE {} OWNER {} STRATEGY = FILE_COPY",
        quote_pg_ident(target_db)?,
        quote_pg_ident(template_db)?,
        quote_pg_ident(owner_role)?
    ))
}

fn resolve_cow_script_path() -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("SUPACLOUD_COW_BRANCH_SCRIPT") {
        let p = PathBuf::from(explicit);
        if p.is_file() {
            return Some(p);
        }
    }
    for candidate in [
        "/opt/supacloud/scripts/cow_branch_manager.sh",
        "scripts/cow_branch_manager.sh",
        "../../scripts/cow_branch_manager.sh",
    ] {
        let p = Path::new(candidate);
        if p.is_file() {
            return Some(p.to_path_buf());
        }
    }
    None
}

async fn probe_pg_version_num() -> Option<i32> {
    let dsn = std::env::var("DATABASE_URL").ok()?;
    let Ok(Ok((client, conn))) =
        tokio::time::timeout(Duration::from_secs(2), tokio_postgres::connect(&dsn, NoTls)).await
    else {
        return None;
    };
    tokio::spawn(async move {
        let _ = conn.await;
    });
    let row = client
        .query_one("SHOW server_version_num", &[])
        .await
        .ok()?;
    row.get::<_, String>(0).trim().parse::<i32>().ok()
}

pub async fn probe_branch_clone_capabilities() -> BranchCloneCapabilities {
    let mut zfs_supported = false;
    let mut juicefs_supported = false;
    if let Some(script) = resolve_cow_script_path() {
        if let Ok(out) = Command::new("bash").arg(script).arg("probe").output() {
            if out.status.success() {
                if let Ok(val) = serde_json::from_slice::<serde_json::Value>(&out.stdout) {
                    zfs_supported = val
                        .get("zfs_clone_supported")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                    juicefs_supported = val
                        .get("juicefs_clone_supported")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                }
            }
        }
    }
    let pg18_supported = probe_pg_version_num()
        .await
        .is_some_and(|ver| ver >= 150_000);
    let active_default = if zfs_supported {
        "zfs_clone"
    } else if juicefs_supported {
        "juicefs_clone"
    } else if pg18_supported {
        "pg18_file_copy"
    } else {
        "pg_dump"
    };

    BranchCloneCapabilities {
        pg_dump: true,
        schema_only: true,
        full_clone: true,
        zfs_clone_supported: zfs_supported,
        juicefs_clone_supported: juicefs_supported,
        pg18_file_copy_supported: pg18_supported,
        active_default_strategy: active_default.to_owned(),
        probed_at: jiff::Timestamp::now().to_string(),
        note: build_capability_note(zfs_supported, juicefs_supported, pg18_supported),
    }
}

pub fn execute_cow_storage_clone(
    strategy: &str,
    parent_ref: &str,
    branch_ref: &str,
) -> Result<CowCloneArtifact, String> {
    if !matches!(strategy, "zfs_clone" | "juicefs_clone") {
        return Err(format!(
            "Unsupported CoW storage clone strategy: {strategy}"
        ));
    }
    let Some(script) = resolve_cow_script_path() else {
        return Err(format!(
            "CoW branch clone ({strategy}) failed: cow_branch_manager.sh not found"
        ));
    };
    let out = Command::new("bash")
        .arg(script)
        .args([strategy, parent_ref, branch_ref])
        .output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_owned();
        return Err(if stderr.is_empty() {
            format!("CoW branch clone ({strategy}) failed")
        } else {
            stderr
        });
    }
    let parsed: serde_json::Value =
        serde_json::from_slice(&out.stdout).unwrap_or_else(|_| serde_json::json!({}));
    Ok(CowCloneArtifact {
        backend: strategy.to_owned(),
        parent_ref: parent_ref.to_owned(),
        dataset: parsed
            .get("dataset")
            .and_then(|v| v.as_str())
            .map(str::to_owned),
        snapshot: parsed
            .get("snapshot")
            .and_then(|v| v.as_str())
            .map(str::to_owned),
        mountpoint: parsed
            .get("mountpoint")
            .and_then(|v| v.as_str())
            .map(str::to_owned),
        path: parsed
            .get("path")
            .and_then(|v| v.as_str())
            .map(str::to_owned),
    })
}

pub fn cleanup_cow_storage_clone(
    backend: &str,
    branch_ref: &str,
    parent_ref: Option<&str>,
) -> Result<(), String> {
    let Some(script) = resolve_cow_script_path() else {
        return Ok(());
    };
    match backend {
        "zfs_clone" => {
            let mut cmd = Command::new("bash");
            cmd.arg(script).args(["zfs_destroy", branch_ref]);
            if let Some(p) = parent_ref.filter(|s| !s.is_empty()) {
                cmd.arg(p);
            }
            let _ = cmd.output();
            Ok(())
        }
        "juicefs_clone" => {
            let _ = Command::new("bash")
                .arg(script)
                .args(["juicefs_destroy", branch_ref])
                .output();
            Ok(())
        }
        _ => Ok(()),
    }
}

pub async fn run_branch_clone_cli(args: &[String]) -> Result<(), String> {
    match args.first().map(String::as_str).unwrap_or("") {
        "resolve" => {
            let (Some(req), Some(mode)) = (args.get(1), args.get(2)) else {
                return Err("usage: supacloud-platformd branch-clone resolve <strategy> <data_mode>".to_owned());
            };
            let caps = probe_branch_clone_capabilities().await;
            let eff = resolve_effective_branch_clone_strategy(req, mode, &caps)?;
            println!("{eff}");
            Ok(())
        }
        "probe" => {
            let caps = probe_branch_clone_capabilities().await;
            println!("{}", serde_json::to_string(&caps).unwrap());
            Ok(())
        }
        "template-db-name" => {
            let Some(parent) = args.get(1) else {
                return Err("usage: supacloud-platformd branch-clone template-db-name <parent_db>".to_owned());
            };
            println!("{}", snapshot_template_db_name(parent)?);
            Ok(())
        }
        "file-copy-sql" => {
            let (Some(target), Some(template), Some(owner)) =
                (args.get(1), args.get(2), args.get(3))
            else {
                return Err(
                    "usage: supacloud-platformd branch-clone file-copy-sql <target_db> <template_db> <owner_role>"
                        .to_owned(),
                );
            };
            println!("{}", build_pg18_file_copy_sql(target, template, owner)?);
            Ok(())
        }
        "execute-cow" => {
            let (Some(strategy), Some(parent), Some(branch)) =
                (args.get(1), args.get(2), args.get(3))
            else {
                return Err(
                    "usage: supacloud-platformd branch-clone execute-cow <zfs_clone|juicefs_clone> <parent_ref> <branch_ref>"
                        .to_owned(),
                );
            };
            let artifact = execute_cow_storage_clone(strategy, parent, branch)?;
            println!("{}", serde_json::to_string(&artifact).unwrap());
            Ok(())
        }
        "cleanup-cow" => {
            let (Some(backend), Some(branch)) = (args.get(1), args.get(2)) else {
                return Err(
                    "usage: supacloud-platformd branch-clone cleanup-cow <backend> <branch_ref> [parent_ref]"
                        .to_owned(),
                );
            };
            cleanup_cow_storage_clone(backend, branch, args.get(3).map(String::as_str))?;
            println!("{{\"ok\":true}}");
            Ok(())
        }
        other => Err(format!(
            "usage: supacloud-platformd branch-clone <probe|template-db-name|file-copy-sql|execute-cow|cleanup-cow> (got '{other}')"
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_strategies_bounds_template_db_name_and_quotes_file_copy_sql() {
        let caps = BranchCloneCapabilities {
            pg_dump: true,
            schema_only: true,
            full_clone: true,
            zfs_clone_supported: false,
            juicefs_clone_supported: false,
            pg18_file_copy_supported: true,
            active_default_strategy: "pg18_file_copy".to_owned(),
            probed_at: "2026-12-20T00:00:00Z".to_owned(),
            note: build_capability_note(false, false, true),
        };
        assert_eq!(
            resolve_effective_branch_clone_strategy("auto", "full_clone", &caps).unwrap(),
            "pg18_file_copy"
        );
        assert_eq!(
            resolve_effective_branch_clone_strategy("auto", "schema_only", &caps).unwrap(),
            "pg_dump"
        );
        assert!(resolve_effective_branch_clone_strategy("zfs_clone", "full_clone", &caps).is_err());

        let long_parent = format!("supa_{}", "a".repeat(80));
        let tpl = snapshot_template_db_name(&long_parent).unwrap();
        assert_eq!(tpl.len(), 63);
        assert!(tpl.ends_with("__tpl"));

        let sql = build_pg18_file_copy_sql("supa_b1", &tpl, "role_b1").unwrap();
        assert!(sql.contains("STRATEGY = FILE_COPY"));
        assert!(build_pg18_file_copy_sql("bad;drop", "supa_p1", "role_b1").is_err());
    }
}
