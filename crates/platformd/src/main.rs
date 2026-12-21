#![forbid(unsafe_code)]

mod backup_acceptance;
mod branch_clone;
mod control_plane_ops;
mod control_plane_safety;
mod doctor_health;
mod fault_drill;
mod host_install_upgrade;
mod host_maintenance_cli;
mod infra_cli;
mod linux_acceptance;
mod offline_bundle;
mod offline_bundle_verify;
mod onnx_fixtures;
mod pg_major_upgrade;
mod pigsty_hba;
mod realtime_slot_isolation;
mod release_manifest;
mod self_host_env;
mod sigstore_bundle;
mod single_node_acceptance;
mod supacloudctl;
mod upgrade_lock;
mod worker_acceptance;

use std::path::Path;
use std::sync::Arc;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DaemonPersonality {
    Api,
    InitDb,
    Opsd,
    DataGateway,
    WorkerSupervisor,
    JitGateway,
    EdgeGateway,
    EdgeSupervisor,
    SupacloudCtl,
    PostrustWatchdog,
    PgMajorUpgrade,
    AdminCli,
    SqlImpact,
    DbGovernance,
    AppCompiler,
    ProjectCli,
    LiteDataplane,
    HostInstaller,
    LiteServer,
    RepoDoctor,
    BuildOfflineBundle,
    VerifyOfflineBundle,
    LinuxDeliveryAcceptance,
    InitEnv,
    RenderPodmanEnv,
    PodmanHelper,
    PatchPigstyHba,
    RealtimeSlotIsolation,
    GenerateOnnxFixtures,
    GenerateReleaseManifest,
    SingleNodeAcceptance,
    VerifyPigstyBackupAcceptance,
    WorkerHorizontalAcceptance,
    RustOpsFaultDrill,
    Infra,
    UpgradeLock,
    Sigstore,
    ControlPlaneSafety,
    Health,
    Doctor,
    BranchClone,
    Install,
    Upgrade,
    TaskOutputRetention,
    MigrateTaskOutputJournal,
    ReconcileRealtimeSchemaPrivileges,
    ReconcileRealtimeTenants,
    GeoIp,
}

fn match_cli_subcommand(sub: &str) -> Option<DaemonPersonality> {
    match sub {
        "api" | "supacloud-api" | "studio-host" => Some(DaemonPersonality::Api),
        "init-db" | "--init-db" => Some(DaemonPersonality::InitDb),
        "edge-supervisor" | "supacloud-edge-supervisor" => Some(DaemonPersonality::EdgeSupervisor),
        "supacloudctl" | "sc" => Some(DaemonPersonality::SupacloudCtl),
        "postrust-watchdog" | "supacloud-postrust-watchdog" => {
            Some(DaemonPersonality::PostrustWatchdog)
        }
        "pg-major-upgrade" => Some(DaemonPersonality::PgMajorUpgrade),
        "admin-cli" | "supacloud-admin" => Some(DaemonPersonality::AdminCli),
        "sql-impact" | "supacloud-sql-impact" => Some(DaemonPersonality::SqlImpact),
        "db-governance" | "supacloud-db" => Some(DaemonPersonality::DbGovernance),
        "app-compiler" | "supacloud-compiler" => Some(DaemonPersonality::AppCompiler),
        "project-cli" | "supacloud-cli" => Some(DaemonPersonality::ProjectCli),
        "lite-dataplane" | "supacloud-dataplane" => Some(DaemonPersonality::LiteDataplane),
        "host-installer" | "supacloud-installer" => Some(DaemonPersonality::HostInstaller),
        "lite-server" | "supacloud-lite" => Some(DaemonPersonality::LiteServer),
        "repo-doctor" | "supacloud-doctor" => Some(DaemonPersonality::RepoDoctor),
        "build-offline-bundle" => Some(DaemonPersonality::BuildOfflineBundle),
        "verify-offline-bundle" => Some(DaemonPersonality::VerifyOfflineBundle),
        "linux-delivery-acceptance" => Some(DaemonPersonality::LinuxDeliveryAcceptance),
        "init-env" => Some(DaemonPersonality::InitEnv),
        "render-podman-env" => Some(DaemonPersonality::RenderPodmanEnv),
        "podman-helper" => Some(DaemonPersonality::PodmanHelper),
        "patch-pigsty-hba" => Some(DaemonPersonality::PatchPigstyHba),
        "realtime-slot-isolation" => Some(DaemonPersonality::RealtimeSlotIsolation),
        "generate-onnx-fixtures" => Some(DaemonPersonality::GenerateOnnxFixtures),
        "generate-release-manifest" => Some(DaemonPersonality::GenerateReleaseManifest),
        "single-node-acceptance" => Some(DaemonPersonality::SingleNodeAcceptance),
        "verify-pigsty-backup-acceptance" => Some(DaemonPersonality::VerifyPigstyBackupAcceptance),
        "worker-horizontal-acceptance" => Some(DaemonPersonality::WorkerHorizontalAcceptance),
        "rust-ops-fault-drill" => Some(DaemonPersonality::RustOpsFaultDrill),
        "infra" => Some(DaemonPersonality::Infra),
        "upgrade-lock" => Some(DaemonPersonality::UpgradeLock),
        "sigstore" => Some(DaemonPersonality::Sigstore),
        "control-plane-safety" => Some(DaemonPersonality::ControlPlaneSafety),
        "health" => Some(DaemonPersonality::Health),
        "doctor" => Some(DaemonPersonality::Doctor),
        "branch-clone" => Some(DaemonPersonality::BranchClone),
        "install" => Some(DaemonPersonality::Install),
        "upgrade" => Some(DaemonPersonality::Upgrade),
        "task-output-retention" => Some(DaemonPersonality::TaskOutputRetention),
        "migrate-task-output-journal" => Some(DaemonPersonality::MigrateTaskOutputJournal),
        "reconcile-realtime-schema-privileges" => {
            Some(DaemonPersonality::ReconcileRealtimeSchemaPrivileges)
        }
        "reconcile-realtime-tenants" => Some(DaemonPersonality::ReconcileRealtimeTenants),
        "geoip" => Some(DaemonPersonality::GeoIp),
        _ => None,
    }
}

fn detect_personality(
    argv0: &str,
    first_arg: Option<&str>,
) -> Result<(DaemonPersonality, bool), String> {
    let bin_name = Path::new(argv0)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(argv0);

    // Explicit multicall binary symlinks for dedicated CLIs take precedence over subcommand parsing
    // so `supacloud-admin doctor` or `supacloudctl doctor` stays inside its own CLI rather than
    // triggering platformd's top-level `doctor` personality.
    match bin_name {
        "supacloudctl" | "sc" => return Ok((DaemonPersonality::SupacloudCtl, false)),
        "supacloud-postrust-watchdog" | "postrust-watchdog" => {
            return Ok((DaemonPersonality::PostrustWatchdog, false))
        }
        "supacloud-admin" => return Ok((DaemonPersonality::AdminCli, false)),
        "supacloud-edge-supervisor" => return Ok((DaemonPersonality::EdgeSupervisor, false)),
        "supacloud-sql-impact" => return Ok((DaemonPersonality::SqlImpact, false)),
        "supacloud-db" => return Ok((DaemonPersonality::DbGovernance, false)),
        "supacloud-compiler" => return Ok((DaemonPersonality::AppCompiler, false)),
        "supacloud-cli" => return Ok((DaemonPersonality::ProjectCli, false)),
        "supacloud-dataplane" => return Ok((DaemonPersonality::LiteDataplane, false)),
        "supacloud-installer" => return Ok((DaemonPersonality::HostInstaller, false)),
        "supacloud-lite" => return Ok((DaemonPersonality::LiteServer, false)),
        "supacloud-doctor" => return Ok((DaemonPersonality::RepoDoctor, false)),
        _ => {}
    }

    if let Some(sub) = first_arg.and_then(match_cli_subcommand) {
        return Ok((sub, true));
    }

    match bin_name {
        "supacloud" | "supacloud-api" | "studio-host" | "supacloud-studio-host" => {
            return Ok((DaemonPersonality::Api, false))
        }
        "supacloud-opsd" | "opsd" => return Ok((DaemonPersonality::Opsd, false)),
        "supacloud-data-gateway" | "data-gateway" => {
            return Ok((DaemonPersonality::DataGateway, false))
        }
        "supacloud-worker-supervisor" | "worker-supervisor" => {
            return Ok((DaemonPersonality::WorkerSupervisor, false))
        }
        "supacloud-jit-gateway" | "jit-gateway" => {
            return Ok((DaemonPersonality::JitGateway, false))
        }
        "linux-delivery-acceptance" => {
            return Ok((DaemonPersonality::LinuxDeliveryAcceptance, false))
        }
        name if name == "edge-gateway"
            || name == "supacloud-pingap"
            || name.starts_with("supacloud-edge-gateway") =>
        {
            return Ok((DaemonPersonality::EdgeGateway, false))
        }
        _ => {}
    }

    if let Some(sub) = match_cli_subcommand(bin_name) {
        return Ok((sub, false));
    }

    match first_arg.unwrap_or("") {
        "opsd" | "supacloud-opsd" => Ok((DaemonPersonality::Opsd, true)),
        "data-gateway" | "supacloud-data-gateway" => Ok((DaemonPersonality::DataGateway, true)),
        "worker-supervisor" | "supacloud-worker-supervisor" => {
            Ok((DaemonPersonality::WorkerSupervisor, true))
        }
        "jit-gateway" | "supacloud-jit-gateway" => Ok((DaemonPersonality::JitGateway, true)),
        "edge-gateway" | "supacloud-edge-gateway" | "pingap" => {
            Ok((DaemonPersonality::EdgeGateway, true))
        }
        other => Err(format!(
            "Usage: supacloud-platformd <api|init-db|opsd|data-gateway|worker-supervisor|jit-gateway|edge-gateway|edge-supervisor|supacloudctl|postrust-watchdog|pg-major-upgrade|admin-cli|sql-impact|db-governance|app-compiler|project-cli|lite-dataplane|build-offline-bundle|verify-offline-bundle|...> [args...] (got '{other}')"
        )),
    }
}

fn ensure_default_ssl_cert_file() {
    if std::env::var_os("SSL_CERT_FILE").is_some() {
        return;
    }
    for candidate in [
        "/etc/ssl/certs/ca-certificates.crt",
        "/etc/pki/tls/certs/ca-bundle.crt",
        "/etc/ssl/cert.pem",
    ] {
        if Path::new(candidate).is_file() {
            std::env::set_var("SSL_CERT_FILE", candidate);
            break;
        }
    }
}

fn exit_on_err(res: Result<(), String>) {
    if let Err(err) = res {
        eprintln!("{err}");
        std::process::exit(1);
    }
}

fn exit_on_coded_err(res: Result<(), (i32, String)>) {
    if let Err((code, err)) = res {
        eprintln!("{err}");
        std::process::exit(code);
    }
}

fn run_geoip_cli(args: &[String]) -> Result<(), String> {
    use base64::Engine;
    match args.first().map(String::as_str).unwrap_or("") {
        "lookup" => {
            let (Some(mmdb_file), Some(ip)) = (args.get(1), args.get(2)) else {
                return Err("usage: supacloud-platformd geoip lookup <mmdb_file> <ip>".to_owned());
            };
            let bytes = std::fs::read(mmdb_file).map_err(|e| e.to_string())?;
            let reader = supacloud_data_gateway::data_kernels::MmdbBinaryReader::from_bytes(bytes)?;
            let record = reader.lookup(ip)?;
            let out = serde_json::json!({
                "metadata": reader.metadata,
                "record": record,
            });
            println!("{}", serde_json::to_string(&out).unwrap());
            Ok(())
        }
        "build-synthetic" => {
            let (Some(spec_json), Some(out_mmdb)) = (args.get(1), args.get(2)) else {
                return Err(
                    "usage: supacloud-platformd geoip build-synthetic <entries.json> <out.mmdb>"
                        .to_owned(),
                );
            };
            let raw = std::fs::read_to_string(spec_json).map_err(|e| e.to_string())?;
            let entries: Vec<supacloud_data_gateway::data_kernels::SyntheticMmdbEntry> =
                serde_json::from_str(&raw).map_err(|e| e.to_string())?;
            let bytes = supacloud_data_gateway::data_kernels::build_synthetic_mmdb(&entries)?;
            if out_mmdb == "-" {
                println!(
                    "{}",
                    base64::engine::general_purpose::STANDARD.encode(&bytes)
                );
            } else {
                std::fs::write(out_mmdb, bytes).map_err(|e| e.to_string())?;
            }
            Ok(())
        }
        other => Err(format!(
            "usage: supacloud-platformd geoip <lookup|build-synthetic> (got '{other}')"
        )),
    }
}

fn strip_legacy_role_flags(args: &[String]) -> Vec<String> {
    let mut cleaned = Vec::with_capacity(args.len());
    let mut idx = 0;
    while idx < args.len() {
        let cur = args[idx].as_str();
        if cur == "--server" || cur.starts_with("--role=") {
            idx += 1;
            continue;
        }
        if cur == "--role" {
            idx += 2;
            continue;
        }
        cleaned.push(args[idx].clone());
        idx += 1;
    }
    cleaned
}

fn main() {
    ensure_default_ssl_cert_file();
    let args: Vec<String> = std::env::args().collect();
    let argv0 = args
        .first()
        .map(String::as_str)
        .unwrap_or("supacloud-platformd");
    let first_arg = args.get(1).map(String::as_str);

    let (personality, consumed_subcommand) = match detect_personality(argv0, first_arg) {
        Ok(p) => p,
        Err(msg) => {
            eprintln!("{msg}");
            std::process::exit(2);
        }
    };

    if personality == DaemonPersonality::EdgeGateway {
        let mut edge_args = Vec::with_capacity(args.len());
        edge_args.push("supacloud-edge-gateway".to_owned());
        let skip = if consumed_subcommand { 2 } else { 1 };
        edge_args.extend(args.into_iter().skip(skip));
        if let Err(err) = supacloud_pingap_edge::run_edge_gateway_from_iter(edge_args) {
            eprintln!("{err}");
            std::process::exit(1);
        }
        return;
    }

    let forwarded_args: Vec<String> = if consumed_subcommand {
        args.into_iter().skip(2).collect()
    } else {
        args.into_iter().skip(1).collect()
    };

    match personality {
        DaemonPersonality::SupacloudCtl => {
            exit_on_coded_err(supacloudctl::run_supacloudctl_cli(&forwarded_args));
            return;
        }
        DaemonPersonality::PgMajorUpgrade => {
            exit_on_coded_err(pg_major_upgrade::run_pg_major_upgrade_cli(&forwarded_args));
            return;
        }
        DaemonPersonality::SqlImpact => {
            let code = supacloud_db_governance::run_sql_impact_cli(&forwarded_args);
            std::process::exit(code);
        }
        DaemonPersonality::DbGovernance => {
            let code = supacloud_db_governance::run_supacloud_db_cli(&forwarded_args);
            std::process::exit(code);
        }
        DaemonPersonality::AppCompiler => {
            let code = supacloud_app_compiler::run_app_compiler_cli(&forwarded_args);
            std::process::exit(code);
        }
        DaemonPersonality::HostInstaller => {
            match supacloud_installer::run_installer_cli(&forwarded_args) {
                Ok(code) => std::process::exit(code),
                Err(err) => {
                    eprintln!("{err}");
                    std::process::exit(1);
                }
            }
        }
        DaemonPersonality::BuildOfflineBundle => {
            exit_on_err(offline_bundle::run_build_offline_bundle_cli(
                &forwarded_args,
            ));
            return;
        }
        DaemonPersonality::VerifyOfflineBundle => {
            exit_on_err(offline_bundle_verify::run_verify_offline_bundle_cli(
                &forwarded_args,
            ));
            return;
        }
        DaemonPersonality::InitEnv => {
            exit_on_coded_err(self_host_env::run_init_env_cli(&forwarded_args));
            return;
        }
        DaemonPersonality::RenderPodmanEnv => {
            exit_on_err(self_host_env::run_render_podman_env_cli(&forwarded_args));
            return;
        }
        DaemonPersonality::PodmanHelper => {
            exit_on_err(self_host_env::run_podman_helper_cli(&forwarded_args));
            return;
        }
        DaemonPersonality::PatchPigstyHba => {
            exit_on_coded_err(pigsty_hba::run_patch_pigsty_hba_cli(&forwarded_args));
            return;
        }
        DaemonPersonality::RealtimeSlotIsolation => {
            exit_on_coded_err(realtime_slot_isolation::run_realtime_slot_isolation_cli(
                &forwarded_args,
            ));
            return;
        }
        DaemonPersonality::GenerateOnnxFixtures => {
            exit_on_err(onnx_fixtures::run_generate_onnx_fixtures_cli(
                &forwarded_args,
            ));
            return;
        }
        DaemonPersonality::GenerateReleaseManifest => {
            exit_on_err(release_manifest::run_generate_release_manifest_cli(
                &forwarded_args,
            ));
            return;
        }
        DaemonPersonality::VerifyPigstyBackupAcceptance => {
            exit_on_err(backup_acceptance::run_verify_pigsty_backup_acceptance_cli(
                &forwarded_args,
            ));
            return;
        }
        DaemonPersonality::Infra => {
            std::process::exit(infra_cli::run_cli(&forwarded_args));
        }
        DaemonPersonality::UpgradeLock => {
            exit_on_coded_err(upgrade_lock::run_upgrade_lock_cli(&forwarded_args));
            return;
        }
        DaemonPersonality::Sigstore => {
            exit_on_err(sigstore_bundle::run_sigstore_cli(&forwarded_args));
            return;
        }
        DaemonPersonality::Install => {
            exit_on_err(host_install_upgrade::run_install_cli(&forwarded_args));
            return;
        }
        DaemonPersonality::GeoIp => {
            exit_on_err(run_geoip_cli(&forwarded_args));
            return;
        }
        _ => {}
    }

    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("failed to initialize Tokio runtime");

    rt.block_on(async move {
        match personality {
            DaemonPersonality::Api => {
                if forwarded_args.iter().any(|a| a == "--init-db") {
                    let filtered: Vec<String> = forwarded_args
                        .into_iter()
                        .filter(|a| a != "--init-db")
                        .collect();
                    supacloud_runtime_core::init_tracing("info,supacloud_meta_db=debug");
                    exit_on_coded_err(supacloud_meta_db::run_init_db_cli(&filtered).await);
                    return;
                }
                if forwarded_args
                    .iter()
                    .any(|a| a == "--control-plane-upgrade-preflight")
                {
                    exit_on_err(
                        host_install_upgrade::run_upgrade_cli(&[
                            "--control-plane-upgrade-preflight".to_owned(),
                        ])
                        .await,
                    );
                    return;
                }
                supacloud_runtime_core::init_tracing(
                    "info,supacloud_studio_host=debug,supacloud_control_bff=debug",
                );
                let api_args = strip_legacy_role_flags(&forwarded_args);
                exit_on_err(
                    supacloud_studio_host::run_studio_host_with_ops(
                        &api_args,
                        Arc::new(control_plane_ops::PlatformdOps::new()),
                    )
                    .await,
                );
            }
            DaemonPersonality::InitDb => {
                supacloud_runtime_core::init_tracing("info,supacloud_meta_db=debug");
                exit_on_coded_err(supacloud_meta_db::run_init_db_cli(&forwarded_args).await);
            }
            DaemonPersonality::Opsd => {
                supacloud_runtime_core::init_tracing("info,supacloud_opsd=debug");
                supacloud_opsd::entry::run_opsd_with_args(&forwarded_args).await;
            }
            DaemonPersonality::DataGateway => {
                supacloud_data_gateway::run_data_gateway_from_env().await;
            }
            DaemonPersonality::LiteDataplane => {
                supacloud_runtime_core::init_tracing("info,supacloud_data_gateway=debug");
                exit_on_err(
                    supacloud_data_gateway::lite_dataplane::run_lite_dataplane_from_env().await,
                );
            }
            DaemonPersonality::WorkerSupervisor => {
                supacloud_worker_supervisor::run_worker_supervisor_from_env().await;
            }
            DaemonPersonality::JitGateway => {
                supacloud_jit_gateway::run_jit_gateway_from_env().await;
            }
            DaemonPersonality::EdgeSupervisor => {
                supacloud_runtime_core::init_tracing("info,supacloud_edge_supervisor=debug");
                let code =
                    supacloud_edge_supervisor::run_edge_supervisor_cli(&forwarded_args).await;
                if code != 0 {
                    std::process::exit(code);
                }
            }
            DaemonPersonality::PostrustWatchdog => {
                supacloud_runtime_core::init_tracing("info,supacloud_opsd=debug");
                exit_on_coded_err(
                    supacloud_opsd::postrust_watchdog::run_postrust_watchdog_cli(&forwarded_args)
                        .await,
                );
            }
            DaemonPersonality::AdminCli => {
                let code = supacloud_admin_cli::run_admin_cli(&forwarded_args).await;
                if code != 0 {
                    std::process::exit(code);
                }
            }
            DaemonPersonality::ProjectCli => {
                let code = supacloud_cli::run_project_cli(&forwarded_args).await;
                if code != 0 {
                    std::process::exit(code);
                }
            }
            DaemonPersonality::LinuxDeliveryAcceptance => {
                exit_on_err(
                    linux_acceptance::run_linux_delivery_acceptance_cli(&forwarded_args).await,
                );
            }
            DaemonPersonality::SingleNodeAcceptance => {
                exit_on_err(
                    single_node_acceptance::run_single_node_acceptance_cli(&forwarded_args).await,
                );
            }
            DaemonPersonality::WorkerHorizontalAcceptance => {
                exit_on_err(
                    worker_acceptance::run_worker_horizontal_acceptance_cli(&forwarded_args).await,
                );
            }
            DaemonPersonality::RustOpsFaultDrill => {
                exit_on_err(fault_drill::run_rust_ops_fault_drill_cli(&forwarded_args).await);
            }
            DaemonPersonality::ControlPlaneSafety => {
                exit_on_err(
                    control_plane_safety::run_control_plane_safety_cli(&forwarded_args).await,
                );
            }
            DaemonPersonality::Health => {
                exit_on_err(
                    doctor_health::run_health_or_doctor_cli("health", &forwarded_args).await,
                );
            }
            DaemonPersonality::Doctor => {
                exit_on_err(
                    doctor_health::run_health_or_doctor_cli("doctor", &forwarded_args).await,
                );
            }
            DaemonPersonality::BranchClone => {
                exit_on_err(branch_clone::run_branch_clone_cli(&forwarded_args).await);
            }
            DaemonPersonality::Upgrade => {
                exit_on_err(host_install_upgrade::run_upgrade_cli(&forwarded_args).await);
            }
            DaemonPersonality::TaskOutputRetention => {
                let code =
                    host_maintenance_cli::run_task_output_retention_cli(&forwarded_args).await;
                if code != 0 {
                    std::process::exit(code);
                }
            }
            DaemonPersonality::MigrateTaskOutputJournal => {
                let code =
                    host_maintenance_cli::run_migrate_task_output_journal_cli(&forwarded_args)
                        .await;
                if code != 0 {
                    std::process::exit(code);
                }
            }
            DaemonPersonality::ReconcileRealtimeSchemaPrivileges => {
                exit_on_err(
                    host_maintenance_cli::run_reconcile_realtime_schema_privileges_cli().await,
                );
            }
            DaemonPersonality::ReconcileRealtimeTenants => {
                exit_on_err(host_maintenance_cli::run_reconcile_realtime_tenants_cli().await);
            }
            DaemonPersonality::LiteServer => {
                let code = supacloud_lite_server::run_lite_server_cli(&forwarded_args).await;
                if code != 0 {
                    std::process::exit(code);
                }
            }
            DaemonPersonality::RepoDoctor => {
                let code = supacloud_repo_doctor::run_repo_doctor_cli(&forwarded_args).await;
                if code != 0 {
                    std::process::exit(code);
                }
            }
            _ => unreachable!(),
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_personality_from_symlink_argv0_or_subcommand() {
        assert_eq!(
            detect_personality("/usr/local/bin/supacloud", None).unwrap(),
            (DaemonPersonality::Api, false)
        );
        assert_eq!(
            detect_personality("/usr/local/bin/supacloud", Some("--role=api")).unwrap(),
            (DaemonPersonality::Api, false)
        );
        assert_eq!(
            detect_personality("/usr/local/bin/supacloud", Some("--init-db")).unwrap(),
            (DaemonPersonality::InitDb, true)
        );
        assert_eq!(
            detect_personality("supacloud-platformd", Some("api")).unwrap(),
            (DaemonPersonality::Api, true)
        );
        assert_eq!(
            detect_personality("supacloud-platformd", Some("init-db")).unwrap(),
            (DaemonPersonality::InitDb, true)
        );
        assert_eq!(
            detect_personality("/usr/local/bin/supacloud-data-gateway", None).unwrap(),
            (DaemonPersonality::DataGateway, false)
        );
        assert_eq!(
            detect_personality("/usr/local/bin/supacloud-edge-gateway", Some("-t")).unwrap(),
            (DaemonPersonality::EdgeGateway, false)
        );
        assert_eq!(
            detect_personality(
                "/usr/local/bin/supacloud-edge-gateway",
                Some("linux-delivery-acceptance")
            )
            .unwrap(),
            (DaemonPersonality::LinuxDeliveryAcceptance, true)
        );
        assert_eq!(
            detect_personality("/usr/local/bin/supacloudctl", Some("doctor")).unwrap(),
            (DaemonPersonality::SupacloudCtl, false)
        );
        assert_eq!(
            detect_personality("/usr/local/bin/supacloud-admin", Some("doctor")).unwrap(),
            (DaemonPersonality::AdminCli, false)
        );
        assert_eq!(
            detect_personality(
                "/usr/local/bin/supacloud-edge-supervisor",
                Some("--version")
            )
            .unwrap(),
            (DaemonPersonality::EdgeSupervisor, false)
        );
        assert_eq!(
            detect_personality("/usr/local/bin/supacloud-sql-impact", Some("cfg.json")).unwrap(),
            (DaemonPersonality::SqlImpact, false)
        );
        assert_eq!(
            detect_personality("/usr/local/bin/supacloud-db", Some("emit-rls")).unwrap(),
            (DaemonPersonality::DbGovernance, false)
        );
        assert_eq!(
            detect_personality("/usr/local/bin/supacloud-compiler", Some("lsp")).unwrap(),
            (DaemonPersonality::AppCompiler, false)
        );
        assert_eq!(
            detect_personality("/usr/local/bin/supacloud-cli", Some("mcp")).unwrap(),
            (DaemonPersonality::ProjectCli, false)
        );
        assert_eq!(
            detect_personality("/usr/local/bin/supacloud-dataplane", None).unwrap(),
            (DaemonPersonality::LiteDataplane, false)
        );
        assert_eq!(
            detect_personality("/usr/local/bin/supacloud-installer", Some("status")).unwrap(),
            (DaemonPersonality::HostInstaller, false)
        );
        assert_eq!(
            detect_personality("/usr/local/bin/supacloud-lite", Some("serve")).unwrap(),
            (DaemonPersonality::LiteServer, false)
        );
        assert_eq!(
            detect_personality("/usr/local/bin/supacloud-doctor", Some("all")).unwrap(),
            (DaemonPersonality::RepoDoctor, false)
        );
        assert_eq!(
            detect_personality("supacloud-platformd", Some("postrust-watchdog")).unwrap(),
            (DaemonPersonality::PostrustWatchdog, true)
        );
        assert_eq!(
            detect_personality("supacloud-platformd", Some("pg-major-upgrade")).unwrap(),
            (DaemonPersonality::PgMajorUpgrade, true)
        );
        assert_eq!(
            detect_personality("supacloud-platformd", Some("build-offline-bundle")).unwrap(),
            (DaemonPersonality::BuildOfflineBundle, true)
        );
        assert_eq!(
            detect_personality("supacloud-platformd", Some("verify-offline-bundle")).unwrap(),
            (DaemonPersonality::VerifyOfflineBundle, true)
        );
        assert_eq!(
            detect_personality("/tmp/acceptance/linux-delivery-acceptance", None).unwrap(),
            (DaemonPersonality::LinuxDeliveryAcceptance, false)
        );
        assert!(detect_personality("supacloud-platformd", Some("unknown")).is_err());
    }
}
