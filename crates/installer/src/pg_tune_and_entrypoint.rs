//! Native PostgreSQL 18/19 memory/CPU autotune planner (`pg-tune`) and zeroizing container secret
//! migration entrypoint (`container-entrypoint`).
//!
//! `pg-tune` only renders a JSON plan. `infra/postgres/pg_tune.sh` remains the
//! authoritative script that applies settings; the entrypoint migration helper is
//! proposed parity work pending container verification.

use crate::install_plan::MIN_SUPPORTED_PG_MAJOR;
use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;

const ALLOWED_PG_GUC_PARAMS: &[&str] = &[
    "shared_buffers",
    "effective_cache_size",
    "maintenance_work_mem",
    "work_mem",
    "wal_buffers",
    "min_wal_size",
    "max_wal_size",
    "checkpoint_completion_target",
    "random_page_cost",
    "effective_io_concurrency",
    "max_worker_processes",
    "max_parallel_workers_per_gather",
    "max_parallel_workers",
    "max_parallel_maintenance_workers",
    "io_combine_limit",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PgGucSetting {
    pub name: String,
    pub value: String,
    pub hot_reloadable: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Pg18AutotunePlan {
    pub schema: String,
    pub pg_major: u8,
    pub total_ram_mib: u64,
    pub cpu_cores: usize,
    pub ssd_storage: bool,
    pub settings: Vec<PgGucSetting>,
    pub alter_system_sql: Vec<String>,
}

pub fn detect_host_ram_mib_from_meminfo(meminfo_text: &str) -> Option<u64> {
    for line in meminfo_text.lines() {
        if let Some(rest) = line.strip_prefix("MemTotal:") {
            let kib_str = rest.split_whitespace().next().unwrap_or("").trim();
            if let Ok(kib) = kib_str.parse::<u64>() {
                return Some((kib / 1024).max(256));
            }
        }
    }
    None
}

pub fn compute_pg18_autotune_plan(
    total_ram_mib: u64,
    cpu_cores: usize,
    pg_major: u8,
    ssd_storage: bool,
) -> Result<Pg18AutotunePlan, String> {
    if pg_major < MIN_SUPPORTED_PG_MAJOR {
        return Err(format!(
            "pg-tune requires PostgreSQL >= {} (got {pg_major})",
            MIN_SUPPORTED_PG_MAJOR
        ));
    }
    let ram = total_ram_mib.max(512);
    let cores = cpu_cores.clamp(1, 256);

    // 25% of RAM for shared_buffers (capped at 32 GiB for single-node predictability)
    let shared_buffers_mib = (ram / 4).clamp(128, 32_768);
    // 75% of RAM for effective_cache_size
    let effective_cache_mib = (ram * 3 / 4).max(256);
    // ~6.25% of RAM for maintenance_work_mem (capped at 2048 MiB)
    let maint_work_mem_mib = (ram / 16).clamp(64, 2_048);
    // work_mem = RAM / (64 * cores) clamped between 4 MiB and 128 MiB
    let work_mem_mib = (ram / (64 * cores as u64)).clamp(4, 128);
    // wal_buffers = 3% of shared_buffers clamped between 16 MiB and 64 MiB
    let wal_buffers_mib = (shared_buffers_mib * 3 / 100).clamp(16, 64);

    let parallel_gather = (cores / 2).clamp(1, 4);
    let parallel_maint = (cores / 2).clamp(1, 4);

    let settings = vec![
        PgGucSetting {
            name: "shared_buffers".to_owned(),
            value: format!("{shared_buffers_mib}MB"),
            hot_reloadable: false,
        },
        PgGucSetting {
            name: "effective_cache_size".to_owned(),
            value: format!("{effective_cache_mib}MB"),
            hot_reloadable: true,
        },
        PgGucSetting {
            name: "maintenance_work_mem".to_owned(),
            value: format!("{maint_work_mem_mib}MB"),
            hot_reloadable: true,
        },
        PgGucSetting {
            name: "work_mem".to_owned(),
            value: format!("{work_mem_mib}MB"),
            hot_reloadable: true,
        },
        PgGucSetting {
            name: "wal_buffers".to_owned(),
            value: format!("{wal_buffers_mib}MB"),
            hot_reloadable: false,
        },
        PgGucSetting {
            name: "min_wal_size".to_owned(),
            value: "1GB".to_owned(),
            hot_reloadable: true,
        },
        PgGucSetting {
            name: "max_wal_size".to_owned(),
            value: "4GB".to_owned(),
            hot_reloadable: true,
        },
        PgGucSetting {
            name: "checkpoint_completion_target".to_owned(),
            value: "0.9".to_owned(),
            hot_reloadable: true,
        },
        PgGucSetting {
            name: "random_page_cost".to_owned(),
            value: if ssd_storage { "1.1" } else { "4.0" }.to_owned(),
            hot_reloadable: true,
        },
        PgGucSetting {
            name: "effective_io_concurrency".to_owned(),
            value: if ssd_storage { "200" } else { "2" }.to_owned(),
            hot_reloadable: true,
        },
        PgGucSetting {
            name: "max_worker_processes".to_owned(),
            value: cores.max(8).to_string(),
            hot_reloadable: false,
        },
        PgGucSetting {
            name: "max_parallel_workers".to_owned(),
            value: cores.max(4).to_string(),
            hot_reloadable: true,
        },
        PgGucSetting {
            name: "max_parallel_workers_per_gather".to_owned(),
            value: parallel_gather.to_string(),
            hot_reloadable: true,
        },
        PgGucSetting {
            name: "max_parallel_maintenance_workers".to_owned(),
            value: parallel_maint.to_string(),
            hot_reloadable: true,
        },
        PgGucSetting {
            name: "io_combine_limit".to_owned(),
            value: "128kB".to_owned(),
            hot_reloadable: true,
        },
    ];

    let mut alter_system_sql = Vec::with_capacity(settings.len() + 1);
    for s in &settings {
        if !ALLOWED_PG_GUC_PARAMS.contains(&s.name.as_str()) {
            return Err(format!("disallowed PostgreSQL GUC identifier '{}'", s.name));
        }
        if !s
            .value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.')
        {
            return Err(format!("unsafe GUC literal '{}' for '{}'", s.value, s.name));
        }
        alter_system_sql.push(format!("ALTER SYSTEM SET {} = '{}';", s.name, s.value));
    }
    alter_system_sql.push("SELECT pg_reload_conf();".to_owned());

    Ok(Pg18AutotunePlan {
        schema: "supacloud.pg18-autotune.v1".to_owned(),
        pg_major,
        total_ram_mib: ram,
        cpu_cores: cores,
        ssd_storage,
        settings,
        alter_system_sql,
    })
}

/// Safely reads, validates, and zero-wipes a one-time legacy secrets migration file
/// (replacing `{docker,podman}/self-host/management-api-entrypoint.sh`).
pub fn consume_legacy_secret_migration_file(path: &Path) -> Result<Option<String>, String> {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => {
            return Err(format!(
                "failed to stat legacy encryption migration file '{}': {e}",
                path.display()
            ))
        }
    };

    if meta.file_type().is_symlink() || !meta.file_type().is_file() {
        return Err("legacy encryption migration input must be a regular file".to_owned());
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if (meta.permissions().mode() & 0o077) != 0 {
            return Err(
                "legacy encryption migration input must not be group/world accessible".to_owned(),
            );
        }
    }

    let raw = fs::read_to_string(path).map_err(|e| e.to_string())?;
    let key: String = raw.chars().filter(|&c| c != '\n' && c != '\r').collect();

    if !key.is_empty() && key.len() < 32 {
        return Err(
            "legacy encryption migration file must contain one 32+ character key".to_owned(),
        );
    }

    // Overwrite file contents with zeros before truncating to 0 bytes so secret bytes don't linger
    let byte_len = raw.len();
    if byte_len > 0 {
        let mut f = OpenOptions::new()
            .write(true)
            .open(path)
            .map_err(|e| format!("failed to open migration file for wiping: {e}"))?;
        let zeros = vec![0u8; byte_len];
        f.write_all(&zeros)
            .and_then(|_| f.sync_all())
            .map_err(|e| format!("failed to zeroize migration file: {e}"))?;
        f.set_len(0)
            .and_then(|_| f.sync_all())
            .map_err(|e| format!("failed to truncate migration file: {e}"))?;
    }

    let verify_len = fs::metadata(path).map(|m| m.len()).unwrap_or(1);
    if verify_len != 0 {
        return Err("failed to consume legacy encryption migration file".to_owned());
    }

    if key.is_empty() {
        Ok(None)
    } else {
        Ok(Some(key))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn computes_pg19_autotune_and_zero_wipes_legacy_secret_file() {
        let mem = "MemTotal:       16384000 kB\nMemFree:         2048000 kB\n";
        let ram_mib = detect_host_ram_mib_from_meminfo(mem).unwrap();
        assert_eq!(ram_mib, 16_000);

        let plan = compute_pg18_autotune_plan(ram_mib, 8, 19, true).unwrap();
        assert!(plan
            .alter_system_sql
            .contains(&"ALTER SYSTEM SET shared_buffers = '4000MB';".to_owned()));
        assert!(plan
            .alter_system_sql
            .contains(&"ALTER SYSTEM SET io_combine_limit = '128kB';".to_owned()));
        assert!(compute_pg18_autotune_plan(ram_mib, 8, 17, true).is_err());

        let tmp = tempfile::tempdir().unwrap();
        let secret_path = tmp.path().join("legacy-key");
        fs::write(&secret_path, "0123456789abcdef0123456789abcdef\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&secret_path, fs::Permissions::from_mode(0o600)).unwrap();
        }
        let consumed = consume_legacy_secret_migration_file(&secret_path)
            .unwrap()
            .unwrap();
        assert_eq!(consumed.len(), 32);
        assert_eq!(fs::metadata(&secret_path).unwrap().len(), 0);
    }
}
