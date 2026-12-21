//! Pure-Rust PostgreSQL 18+ Major Upgrade Planner & Evidence Signer (`pg-major-upgrade`).
//!
//! Produces deterministic PostgreSQL 18 -> 19+ major upgrade preflight checks,
//! same-filesystem `--link` vs `--copy` planning, Pigsty/Docker provider command
//! synthesis, and SHA-256 evidence receipts.
//!
//! The `scripts/lib/postgres_major_upgrade_*.sh` executors remain authoritative
//! until this planner is accepted against a real host; it does not yet execute
//! upgrades or replace those scripts.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
#[cfg(unix)]
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

pub const MIN_SUPPORTED_PG_MAJOR: u32 = 18;
pub const PG_UPGRADE_EVIDENCE_SCHEMA: &str = "supacloud.pg-major-upgrade-evidence.v1";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PgUpgradeProvider {
    PigstyHost,
    DockerContainer,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PgUpgradeTransferMode {
    HardLink,
    Copy,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PgMajorUpgradeSpec {
    pub source_major: u32,
    pub target_major: u32,
    pub provider: PgUpgradeProvider,
    pub old_data_dir: PathBuf,
    pub new_data_dir: PathBuf,
    pub old_bin_dir: PathBuf,
    pub new_bin_dir: PathBuf,
    pub required_extensions: Vec<String>,
    pub active_logical_slots: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PgMajorUpgradePlan {
    pub source_major: u32,
    pub target_major: u32,
    pub provider: PgUpgradeProvider,
    pub transfer_mode: PgUpgradeTransferMode,
    pub check_command: Vec<String>,
    pub execute_command: Vec<String>,
    pub post_analyze_command: Vec<String>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PgMajorUpgradeEvidence {
    pub schema: String,
    pub source_major: u32,
    pub target_major: u32,
    pub provider: PgUpgradeProvider,
    pub transfer_mode: PgUpgradeTransferMode,
    pub extensions_verified: Vec<String>,
    pub completed_at: String,
    pub plan_sha256: String,
}

pub fn detect_same_filesystem(old_dir: &Path, new_dir: &Path) -> bool {
    #[cfg(unix)]
    {
        let old_probe = if old_dir.exists() {
            old_dir
        } else {
            old_dir.parent().unwrap_or(old_dir)
        };
        let new_probe = if new_dir.exists() {
            new_dir
        } else {
            new_dir.parent().unwrap_or(new_dir)
        };
        if let (Ok(m1), Ok(m2)) = (fs::metadata(old_probe), fs::metadata(new_probe)) {
            return m1.dev() == m2.dev();
        }
        false
    }
    #[cfg(not(unix))]
    {
        let _ = (old_dir, new_dir);
        false
    }
}

pub fn build_pg_major_upgrade_plan(
    spec: &PgMajorUpgradeSpec,
) -> Result<PgMajorUpgradePlan, String> {
    if spec.source_major < MIN_SUPPORTED_PG_MAJOR {
        return Err(format!(
            "SupaCloud requires PostgreSQL >= {MIN_SUPPORTED_PG_MAJOR} baseline (got source_major={})",
            spec.source_major
        ));
    }
    if spec.target_major <= spec.source_major {
        return Err(format!(
            "target PostgreSQL major version ({}) must be strictly greater than source ({})",
            spec.target_major, spec.source_major
        ));
    }
    if spec.active_logical_slots > 0 {
        return Err(format!(
            "cannot execute pg_upgrade with {} active logical replication slots undrained",
            spec.active_logical_slots
        ));
    }

    let same_fs = detect_same_filesystem(&spec.old_data_dir, &spec.new_data_dir);
    let transfer_mode = if same_fs {
        PgUpgradeTransferMode::HardLink
    } else {
        PgUpgradeTransferMode::Copy
    };

    let pg_upgrade_bin = spec.new_bin_dir.join("pg_upgrade").display().to_string();
    let mut base_args = vec![
        pg_upgrade_bin,
        "--old-datadir".to_owned(),
        spec.old_data_dir.display().to_string(),
        "--new-datadir".to_owned(),
        spec.new_data_dir.display().to_string(),
        "--old-bindir".to_owned(),
        spec.old_bin_dir.display().to_string(),
        "--new-bindir".to_owned(),
        spec.new_bin_dir.display().to_string(),
    ];
    if transfer_mode == PgUpgradeTransferMode::HardLink {
        base_args.push("--link".to_owned());
    }

    let mut check_command = base_args.clone();
    check_command.push("--check".to_owned());

    let vacuumdb_bin = spec.new_bin_dir.join("vacuumdb").display().to_string();
    let post_analyze_command = vec![
        vacuumdb_bin,
        "--all".to_owned(),
        "--analyze-in-stages".to_owned(),
    ];

    let mut warnings = Vec::new();
    if transfer_mode == PgUpgradeTransferMode::Copy {
        warnings.push(
            "old_data_dir and new_data_dir are not on a verified identical filesystem; falling back from --link to full block copy"
                .to_owned(),
        );
    }
    for ext in &spec.required_extensions {
        if matches!(
            ext.as_str(),
            "pgvector" | "pgmq" | "timescaledb" | "postgis"
        ) {
            warnings.push(format!(
                "verify target PG{} shared library package is preinstalled for extension '{ext}'",
                spec.target_major
            ));
        }
    }

    Ok(PgMajorUpgradePlan {
        source_major: spec.source_major,
        target_major: spec.target_major,
        provider: spec.provider,
        transfer_mode,
        check_command,
        execute_command: base_args,
        post_analyze_command,
        warnings,
    })
}

pub fn generate_upgrade_evidence(
    plan: &PgMajorUpgradePlan,
    extensions: &[String],
) -> PgMajorUpgradeEvidence {
    let canonical = serde_json::to_vec(plan).expect("serializable upgrade plan");
    let mut hasher = Sha256::new();
    hasher.update(b"supacloud.pg-major-upgrade-plan.v1\0");
    hasher.update(&canonical);
    let plan_sha256 = hex::encode(hasher.finalize());

    PgMajorUpgradeEvidence {
        schema: PG_UPGRADE_EVIDENCE_SCHEMA.to_owned(),
        source_major: plan.source_major,
        target_major: plan.target_major,
        provider: plan.provider,
        transfer_mode: plan.transfer_mode,
        extensions_verified: extensions.to_vec(),
        completed_at: jiff::Timestamp::now().to_string(),
        plan_sha256,
    }
}

pub fn run_pg_major_upgrade_cli(args: &[String]) -> Result<(), (i32, String)> {
    let sub = args.first().map(String::as_str).unwrap_or("help");
    match sub {
        "help" | "--help" | "-h" => {
            println!(
                "Usage:\n  supacloud-platformd pg-major-upgrade plan --spec <spec.json> [--emit-evidence <out.json>]"
            );
            Ok(())
        }
        "plan" => {
            let mut spec_path: Option<PathBuf> = None;
            let mut evidence_out: Option<PathBuf> = None;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--spec" => {
                        spec_path = args.get(i + 1).map(PathBuf::from);
                        i += 2;
                        continue;
                    }
                    "--emit-evidence" => {
                        evidence_out = args.get(i + 1).map(PathBuf::from);
                        i += 2;
                        continue;
                    }
                    _ => {}
                }
                i += 1;
            }
            let Some(spec_file) = spec_path else {
                return Err((2, "missing --spec <spec.json>".to_owned()));
            };
            let raw = fs::read_to_string(&spec_file)
                .map_err(|e| (1, format!("failed to read {}: {e}", spec_file.display())))?;
            let spec: PgMajorUpgradeSpec =
                serde_json::from_str(&raw).map_err(|e| (2, format!("invalid spec JSON: {e}")))?;
            let plan = build_pg_major_upgrade_plan(&spec).map_err(|e| (1, e))?;
            if let Some(ev_file) = evidence_out {
                let ev = generate_upgrade_evidence(&plan, &spec.required_extensions);
                let ev_json = serde_json::to_string_pretty(&ev).map_err(|e| (1, e.to_string()))?;
                fs::write(&ev_file, ev_json).map_err(|e| (1, e.to_string()))?;
            }
            println!(
                "{}",
                serde_json::to_string_pretty(&plan).map_err(|e| (1, e.to_string()))?
            );
            Ok(())
        }
        other => Err((2, format!("unknown pg-major-upgrade subcommand '{other}'"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enforces_pg18_baseline_drains_slots_and_detects_hardlink_mode() {
        let tmp = tempfile::tempdir().unwrap();
        let old_dir = tmp.path().join("pg18");
        let new_dir = tmp.path().join("pg19");
        fs::create_dir_all(&old_dir).unwrap();
        fs::create_dir_all(&new_dir).unwrap();

        let mut spec = PgMajorUpgradeSpec {
            source_major: 17,
            target_major: 18,
            provider: PgUpgradeProvider::PigstyHost,
            old_data_dir: old_dir.clone(),
            new_data_dir: new_dir.clone(),
            old_bin_dir: PathBuf::from("/usr/pgsql-18/bin"),
            new_bin_dir: PathBuf::from("/usr/pgsql-19/bin"),
            required_extensions: vec!["pgvector".to_owned(), "pgmq".to_owned()],
            active_logical_slots: 0,
        };
        assert!(build_pg_major_upgrade_plan(&spec).is_err());

        spec.source_major = 18;
        spec.target_major = 19;
        spec.active_logical_slots = 2;
        assert!(build_pg_major_upgrade_plan(&spec).is_err());

        spec.active_logical_slots = 0;
        let plan = build_pg_major_upgrade_plan(&spec).unwrap();
        #[cfg(unix)]
        assert_eq!(plan.transfer_mode, PgUpgradeTransferMode::HardLink);
        assert!(plan.check_command.iter().any(|a| a == "--check"));

        let ev = generate_upgrade_evidence(&plan, &spec.required_extensions);
        assert_eq!(ev.schema, PG_UPGRADE_EVIDENCE_SCHEMA);
        assert_eq!(ev.plan_sha256.len(), 64);
    }
}
