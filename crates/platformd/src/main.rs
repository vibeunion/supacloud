#![forbid(unsafe_code)]

#[cfg(all(target_os = "linux", target_env = "musl"))]
#[global_allocator]
static GLOBAL_ALLOCATOR: mimalloc::MiMalloc = mimalloc::MiMalloc;

#[cfg(feature = "role-api")]
mod control_plane_ops;
mod personality;
mod support;
mod top_level;

use personality::{detect_personality, resolve_effective_argv0, DaemonPersonality};
#[cfg(feature = "role-api")]
use std::sync::Arc;
#[cfg(any(
    feature = "role-api",
    feature = "role-ops-tooling",
    feature = "role-opsd"
))]
use support::exit_on_coded_err;
#[cfg(any(
    feature = "role-api",
    feature = "role-ops-tooling",
    feature = "role-dataplane"
))]
use support::exit_on_err;
use support::{ensure_default_ssl_cert_file, unsupported_role};

#[cfg(feature = "role-ops-tooling")]
use supacloud_ops_tooling::{
    backup_acceptance, branch_clone, control_plane_safety, doctor_health, fault_drill,
    host_install_upgrade, host_maintenance_cli, infra_cli, linux_acceptance, offline_bundle,
    offline_bundle_verify, pg_major_upgrade, pigsty_hba, production_gates, realtime_slot_isolation,
    release_manifest, secret_envelope_migration, self_host_env, sigstore_bundle,
    single_node_acceptance, supacloudctl, upgrade_lock, worker_acceptance,
};

fn role_for(personality: DaemonPersonality) -> &'static str {
    match personality {
        DaemonPersonality::Api | DaemonPersonality::InitDb => "role-api",
        DaemonPersonality::Opsd | DaemonPersonality::PostrustWatchdog => "role-opsd",
        DaemonPersonality::DataGateway
        | DaemonPersonality::WorkerSupervisor
        | DaemonPersonality::JitGateway
        | DaemonPersonality::EdgeSupervisor
        | DaemonPersonality::GeoIp => "role-dataplane",
        DaemonPersonality::EdgeGateway => "role-edge",
        DaemonPersonality::Standalone => "role-standalone",
        DaemonPersonality::AdminCli
        | DaemonPersonality::AppCompiler
        | DaemonPersonality::SqlImpact
        | DaemonPersonality::DbGovernance
        | DaemonPersonality::ProjectCli
        | DaemonPersonality::HostInstaller => "role-clis",
        _ => "role-ops-tooling",
    }
}

fn role_is_compiled(role: &str) -> bool {
    let compiled = [
        ("role-api", cfg!(feature = "role-api")),
        ("role-opsd", cfg!(feature = "role-opsd")),
        ("role-dataplane", cfg!(feature = "role-dataplane")),
        ("role-edge", cfg!(feature = "role-edge")),
        ("role-standalone", cfg!(feature = "role-standalone")),
        ("role-clis", cfg!(feature = "role-clis")),
        ("role-ops-tooling", cfg!(feature = "role-ops-tooling")),
    ];
    compiled
        .iter()
        .any(|(name, enabled)| *name == role && *enabled)
}

fn main() {
    ensure_default_ssl_cert_file();
    let args: Vec<String> = std::env::args().collect();
    if let Some(action) = top_level::parse_top_level_action(&args) {
        if let Some(code) = top_level::handle_top_level_action(action) {
            if code != 0 {
                std::process::exit(code);
            }
            return;
        }
    }
    let raw_argv0 = args
        .first()
        .map(String::as_str)
        .unwrap_or("supacloud-platformd");
    let multicall_override = std::env::var("SUPACLOUD_MULTICALL_BIN").ok();
    if multicall_override.is_some() {
        // Prevent child processes spawned by platformd from inheriting a stale multicall role.
        std::env::remove_var("SUPACLOUD_MULTICALL_BIN");
    }
    let argv0 = resolve_effective_argv0(raw_argv0, multicall_override.as_deref());
    let first_arg = args.get(1).map(String::as_str);

    let (personality, consumed_subcommand) = match detect_personality(argv0, first_arg) {
        Ok(p) => p,
        Err(msg) => {
            eprintln!("{msg}");
            std::process::exit(2);
        }
    };

    let required_role = role_for(personality);
    if !role_is_compiled(required_role) {
        unsupported_role(&format!("{personality:?}"), required_role);
    }

    if personality == DaemonPersonality::EdgeGateway {
        #[cfg(feature = "role-edge")]
        {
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
        #[cfg(not(feature = "role-edge"))]
        {
            unsupported_role("EdgeGateway", "role-edge");
        }
    }

    let forwarded_args: Vec<String> = if consumed_subcommand {
        args.into_iter().skip(2).collect()
    } else {
        args.into_iter().skip(1).collect()
    };

    match personality {
        #[cfg(feature = "role-ops-tooling")]
        DaemonPersonality::SupacloudCtl => {
            let first = forwarded_args.first().map(String::as_str);
            if matches!(first, Some("cli") | Some("admin")) {
                // Handled in the Tokio runtime block below so `supacloudctl cli|admin` runs natively.
            } else if matches!(first, None | Some("help" | "--help" | "-h")) {
                println!(
                    "supacloudctl (pure Rust unified entrypoint)\n\n\
                     CLI delegation:\n  \
                       supacloudctl cli <args...>     Project developer CLI (supacloud-cli)\n  \
                       supacloudctl admin <args...>   Platform operator CLI (supacloud-admin)\n\n\
                     Host offline lifecycle:\n  \
                       supacloudctl status [--json]\n  \
                       supacloudctl switch <version>\n  \
                       supacloudctl preflight-db [--host <h>] [--port <p>]\n  \
                       supacloudctl rollback [--to <version>]\n  \
                       supacloudctl cleanup [--keep <n>] [--dry-run]\n  \
                       supacloudctl addon <list|enable|disable> [addon-id]"
                );
                return;
            } else {
                exit_on_coded_err(supacloudctl::run_supacloudctl_cli(&forwarded_args));
                return;
            }
        }
        #[cfg(feature = "role-ops-tooling")]
        DaemonPersonality::PgMajorUpgrade => {
            exit_on_coded_err(pg_major_upgrade::run_pg_major_upgrade_cli(&forwarded_args));
            return;
        }
        #[cfg(feature = "role-clis")]
        DaemonPersonality::AppCompiler => {
            let code = supacloud_app_compiler::run_app_compiler_cli(&forwarded_args);
            std::process::exit(code);
        }
        #[cfg(feature = "role-clis")]
        DaemonPersonality::SqlImpact => {
            let code = supacloud_db_governance::run_sql_impact_cli(&forwarded_args);
            std::process::exit(code);
        }
        #[cfg(feature = "role-clis")]
        DaemonPersonality::DbGovernance => {
            let code = supacloud_db_governance::run_supacloud_db_cli(&forwarded_args);
            std::process::exit(code);
        }
        #[cfg(feature = "role-clis")]
        DaemonPersonality::HostInstaller => {
            match supacloud_installer::run_installer_cli(&forwarded_args) {
                Ok(code) => std::process::exit(code),
                Err(err) => {
                    eprintln!("{err}");
                    std::process::exit(1);
                }
            }
        }
        #[cfg(feature = "role-ops-tooling")]
        DaemonPersonality::BuildOfflineBundle => {
            exit_on_err(offline_bundle::run_build_offline_bundle_cli(
                &forwarded_args,
            ));
            return;
        }
        #[cfg(feature = "role-ops-tooling")]
        DaemonPersonality::VerifyOfflineBundle => {
            exit_on_err(offline_bundle_verify::run_verify_offline_bundle_cli(
                &forwarded_args,
            ));
            return;
        }
        #[cfg(feature = "role-ops-tooling")]
        DaemonPersonality::InitEnv => {
            exit_on_coded_err(self_host_env::run_init_env_cli(&forwarded_args));
            return;
        }
        #[cfg(feature = "role-ops-tooling")]
        DaemonPersonality::RenderPodmanEnv => {
            exit_on_err(self_host_env::run_render_podman_env_cli(&forwarded_args));
            return;
        }
        #[cfg(feature = "role-ops-tooling")]
        DaemonPersonality::PodmanHelper => {
            exit_on_err(self_host_env::run_podman_helper_cli(&forwarded_args));
            return;
        }
        #[cfg(feature = "role-ops-tooling")]
        DaemonPersonality::PatchPigstyHba => {
            exit_on_coded_err(pigsty_hba::run_patch_pigsty_hba_cli(&forwarded_args));
            return;
        }
        #[cfg(feature = "role-ops-tooling")]
        DaemonPersonality::RealtimeSlotIsolation => {
            exit_on_coded_err(realtime_slot_isolation::run_realtime_slot_isolation_cli(
                &forwarded_args,
            ));
            return;
        }
        #[cfg(feature = "role-ops-tooling")]
        DaemonPersonality::GenerateReleaseManifest => {
            exit_on_err(release_manifest::run_generate_release_manifest_cli(
                &forwarded_args,
            ));
            return;
        }
        #[cfg(feature = "role-ops-tooling")]
        DaemonPersonality::VerifyPigstyBackupAcceptance => {
            exit_on_err(backup_acceptance::run_verify_pigsty_backup_acceptance_cli(
                &forwarded_args,
            ));
            return;
        }
        #[cfg(feature = "role-ops-tooling")]
        DaemonPersonality::Infra => {
            std::process::exit(infra_cli::run_cli(&forwarded_args));
        }
        #[cfg(feature = "role-ops-tooling")]
        DaemonPersonality::UpgradeLock => {
            exit_on_coded_err(upgrade_lock::run_upgrade_lock_cli(&forwarded_args));
            return;
        }
        #[cfg(feature = "role-ops-tooling")]
        DaemonPersonality::Sigstore => {
            exit_on_err(sigstore_bundle::run_sigstore_cli(&forwarded_args));
            return;
        }
        #[cfg(feature = "role-ops-tooling")]
        DaemonPersonality::Install => {
            exit_on_err(host_install_upgrade::run_install_cli(&forwarded_args));
            return;
        }
        #[cfg(feature = "role-dataplane")]
        DaemonPersonality::GeoIp => {
            exit_on_err(support::run_geoip_cli(&forwarded_args));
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
            #[cfg(feature = "role-api")]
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
                    #[cfg(feature = "role-ops-tooling")]
                    exit_on_err(
                        host_install_upgrade::run_upgrade_cli(&[
                            "--control-plane-upgrade-preflight".to_owned(),
                        ])
                        .await,
                    );
                    #[cfg(not(feature = "role-ops-tooling"))]
                    unsupported_role("Api(--control-plane-upgrade-preflight)", "role-ops-tooling");
                    return;
                }
                supacloud_runtime_core::init_tracing(
                    "info,supacloud_studio_host=debug,supacloud_control_bff=debug",
                );
                exit_on_err(
                    supacloud_studio_host::run_studio_host_with_ops(
                        &forwarded_args,
                        Arc::new(control_plane_ops::PlatformdOps::new()),
                    )
                    .await,
                );
            }
            #[cfg(feature = "role-api")]
            DaemonPersonality::InitDb => {
                supacloud_runtime_core::init_tracing("info,supacloud_meta_db=debug");
                exit_on_coded_err(supacloud_meta_db::run_init_db_cli(&forwarded_args).await);
            }
            #[cfg(feature = "role-opsd")]
            DaemonPersonality::Opsd => {
                supacloud_runtime_core::init_tracing("info,supacloud_opsd=debug");
                supacloud_opsd::entry::run_opsd_with_args(&forwarded_args).await;
            }
            #[cfg(feature = "role-dataplane")]
            DaemonPersonality::DataGateway => {
                supacloud_data_gateway::run_data_gateway_from_env().await;
            }
            #[cfg(feature = "role-standalone")]
            DaemonPersonality::Standalone => {
                let code = supacloud_standalone::run_standalone_cli(&forwarded_args).await;
                if code != 0 {
                    std::process::exit(code);
                }
            }
            #[cfg(feature = "role-dataplane")]
            DaemonPersonality::WorkerSupervisor => {
                supacloud_worker_supervisor::run_worker_supervisor_from_env().await;
            }
            #[cfg(feature = "role-dataplane")]
            DaemonPersonality::JitGateway => {
                supacloud_jit_gateway::run_jit_gateway_from_env().await;
            }
            #[cfg(feature = "role-dataplane")]
            DaemonPersonality::EdgeSupervisor => {
                supacloud_runtime_core::init_tracing("info,supacloud_edge_supervisor=debug");
                let code =
                    supacloud_edge_supervisor::run_edge_supervisor_cli(&forwarded_args).await;
                if code != 0 {
                    std::process::exit(code);
                }
            }
            #[cfg(feature = "role-opsd")]
            DaemonPersonality::PostrustWatchdog => {
                supacloud_runtime_core::init_tracing("info,supacloud_opsd=debug");
                exit_on_coded_err(
                    supacloud_opsd::postrust_watchdog::run_postrust_watchdog_cli(&forwarded_args)
                        .await,
                );
            }
            #[cfg(feature = "role-clis")]
            DaemonPersonality::AdminCli => {
                let code = supacloud_admin_cli::run_admin_cli(&forwarded_args).await;
                if code != 0 {
                    std::process::exit(code);
                }
            }
            #[cfg(feature = "role-clis")]
            DaemonPersonality::ProjectCli => {
                let code = supacloud_cli::run_project_cli(&forwarded_args).await;
                if code != 0 {
                    std::process::exit(code);
                }
            }
            #[cfg(all(feature = "role-ops-tooling", feature = "role-clis"))]
            DaemonPersonality::SupacloudCtl => {
                let code = match forwarded_args.first().map(String::as_str) {
                    Some("cli") => supacloud_cli::run_project_cli(&forwarded_args[1..]).await,
                    Some("admin") => supacloud_admin_cli::run_admin_cli(&forwarded_args[1..]).await,
                    _ => unreachable!("non-cli supacloudctl subcommands handled before Tokio"),
                };
                if code != 0 {
                    std::process::exit(code);
                }
            }
            #[cfg(all(feature = "role-ops-tooling", not(feature = "role-clis")))]
            DaemonPersonality::SupacloudCtl => {
                unsupported_role("SupacloudCtl cli|admin", "role-clis");
            }
            #[cfg(feature = "role-ops-tooling")]
            DaemonPersonality::LinuxDeliveryAcceptance => {
                exit_on_err(
                    linux_acceptance::run_linux_delivery_acceptance_cli(&forwarded_args).await,
                );
            }
            #[cfg(feature = "role-ops-tooling")]
            DaemonPersonality::SingleNodeAcceptance => {
                exit_on_err(
                    single_node_acceptance::run_single_node_acceptance_cli(&forwarded_args).await,
                );
            }
            #[cfg(feature = "role-ops-tooling")]
            DaemonPersonality::ProductionGateRunner => {
                exit_on_err(
                    production_gates::run_production_gate_runner_cli(&forwarded_args).await,
                );
            }
            #[cfg(feature = "role-ops-tooling")]
            DaemonPersonality::WorkerHorizontalAcceptance => {
                exit_on_err(
                    worker_acceptance::run_worker_horizontal_acceptance_cli(&forwarded_args).await,
                );
            }
            #[cfg(feature = "role-ops-tooling")]
            DaemonPersonality::RustOpsFaultDrill => {
                exit_on_err(fault_drill::run_rust_ops_fault_drill_cli(&forwarded_args).await);
            }
            #[cfg(feature = "role-ops-tooling")]
            DaemonPersonality::ControlPlaneSafety => {
                exit_on_err(
                    control_plane_safety::run_control_plane_safety_cli(&forwarded_args).await,
                );
            }
            #[cfg(feature = "role-ops-tooling")]
            DaemonPersonality::Health => {
                exit_on_err(
                    doctor_health::run_health_or_doctor_cli("health", &forwarded_args).await,
                );
            }
            #[cfg(feature = "role-ops-tooling")]
            DaemonPersonality::Doctor => {
                exit_on_err(
                    doctor_health::run_health_or_doctor_cli("doctor", &forwarded_args).await,
                );
            }
            #[cfg(feature = "role-ops-tooling")]
            DaemonPersonality::BranchClone => {
                exit_on_err(branch_clone::run_branch_clone_cli(&forwarded_args).await);
            }
            #[cfg(feature = "role-ops-tooling")]
            DaemonPersonality::Upgrade => {
                exit_on_err(host_install_upgrade::run_upgrade_cli(&forwarded_args).await);
            }
            #[cfg(feature = "role-ops-tooling")]
            DaemonPersonality::TaskOutputRetention => {
                let code =
                    host_maintenance_cli::run_task_output_retention_cli(&forwarded_args).await;
                if code != 0 {
                    std::process::exit(code);
                }
            }
            #[cfg(feature = "role-ops-tooling")]
            DaemonPersonality::MigrateTaskOutputJournal => {
                let code =
                    host_maintenance_cli::run_migrate_task_output_journal_cli(&forwarded_args)
                        .await;
                if code != 0 {
                    std::process::exit(code);
                }
            }
            #[cfg(feature = "role-ops-tooling")]
            DaemonPersonality::ReconcileRealtimeSchemaPrivileges => {
                exit_on_err(
                    host_maintenance_cli::run_reconcile_realtime_schema_privileges_cli().await,
                );
            }
            #[cfg(feature = "role-ops-tooling")]
            DaemonPersonality::MigrateSecretEnvelopes => {
                exit_on_err(
                    secret_envelope_migration::run_migrate_secret_envelopes_cli(&forwarded_args)
                        .await,
                );
            }
            #[cfg(feature = "role-ops-tooling")]
            DaemonPersonality::ReconcileRealtimeTenants => {
                exit_on_err(host_maintenance_cli::run_reconcile_realtime_tenants_cli().await);
            }
            _ => unreachable!("personality availability checked before dispatch"),
        }
    });
}
