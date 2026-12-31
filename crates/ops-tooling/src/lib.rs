#![forbid(unsafe_code)]

//! `supacloud-ops-tooling`: host operations, offline bundle packaging and
//! verification, Pigsty HBA/backup acceptance, PG major upgrade, Sigstore,
//! fault drills, and single-node/worker acceptance CLIs extracted from
//! `supacloud-platformd`.

pub mod backup_acceptance;
pub mod branch_clone;
pub mod cluster_doctor;
pub mod cluster_fault_drill;
pub mod control_plane_safety;
pub mod doctor_health;
pub mod fault_drill;
pub mod host_install_upgrade;
pub mod host_maintenance_cli;
pub mod host_upgrade_env;
pub mod host_upgrade_exec;
pub mod host_upgrade_release;
pub mod host_upgrade_web_console;
pub mod infra_cli;
pub mod linux_acceptance;
pub mod offline_bundle;
pub mod offline_bundle_verify;
pub mod pg_major_upgrade;
pub mod pigsty_hba;
pub mod production_gates;
pub mod realtime_slot_isolation;
pub mod release_manifest;
pub mod secret_envelope_migration;
pub mod self_host_env;
pub mod sigstore_bundle;
pub mod single_node_acceptance;
pub mod supacloudctl;
pub mod upgrade_lock;
pub mod worker_acceptance;
