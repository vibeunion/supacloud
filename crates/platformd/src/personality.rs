//! Multicall personality detection from argv[0] symlinks and subcommands.

use std::path::Path;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DaemonPersonality {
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
    AppCompiler,
    SqlImpact,
    DbGovernance,
    ProjectCli,
    Standalone,
    HostInstaller,
    BuildOfflineBundle,
    VerifyOfflineBundle,
    LinuxDeliveryAcceptance,
    InitEnv,
    RenderPodmanEnv,
    PodmanHelper,
    PatchPigstyHba,
    RealtimeSlotIsolation,
    GenerateReleaseManifest,
    SingleNodeAcceptance,
    ProductionGateRunner,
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
    MigrateSecretEnvelopes,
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
        "app-compiler" | "supacloud-app-compiler" => Some(DaemonPersonality::AppCompiler),
        "sql-impact" | "supacloud-sql-impact" => Some(DaemonPersonality::SqlImpact),
        "db-governance" | "supacloud-db" => Some(DaemonPersonality::DbGovernance),
        "project-cli" | "supacloud-cli" => Some(DaemonPersonality::ProjectCli),
        "standalone" | "supacloud-standalone" | "supacloud-dataplane" => {
            Some(DaemonPersonality::Standalone)
        }
        "host-installer" | "supacloud-installer" => Some(DaemonPersonality::HostInstaller),
        "build-offline-bundle" => Some(DaemonPersonality::BuildOfflineBundle),
        "verify-offline-bundle" => Some(DaemonPersonality::VerifyOfflineBundle),
        "linux-delivery-acceptance" => Some(DaemonPersonality::LinuxDeliveryAcceptance),
        "init-env" => Some(DaemonPersonality::InitEnv),
        "render-podman-env" => Some(DaemonPersonality::RenderPodmanEnv),
        "podman-helper" => Some(DaemonPersonality::PodmanHelper),
        "patch-pigsty-hba" => Some(DaemonPersonality::PatchPigstyHba),
        "realtime-slot-isolation" => Some(DaemonPersonality::RealtimeSlotIsolation),
        "generate-release-manifest" => Some(DaemonPersonality::GenerateReleaseManifest),
        "single-node-acceptance" => Some(DaemonPersonality::SingleNodeAcceptance),
        "production-gate-runner" => Some(DaemonPersonality::ProductionGateRunner),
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
        "migrate-secret-envelopes" => Some(DaemonPersonality::MigrateSecretEnvelopes),
        "reconcile-realtime-schema-privileges" => {
            Some(DaemonPersonality::ReconcileRealtimeSchemaPrivileges)
        }
        "reconcile-realtime-tenants" | "supacloud-realtime-reconcile" => {
            Some(DaemonPersonality::ReconcileRealtimeTenants)
        }
        "geoip" => Some(DaemonPersonality::GeoIp),
        _ => None,
    }
}

pub fn detect_personality(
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
        "supacloud-app-compiler" => return Ok((DaemonPersonality::AppCompiler, false)),
        "supacloud-edge-supervisor" => return Ok((DaemonPersonality::EdgeSupervisor, false)),
        "supacloud-sql-impact" => return Ok((DaemonPersonality::SqlImpact, false)),
        "supacloud-db" => return Ok((DaemonPersonality::DbGovernance, false)),
        "supacloud-cli" => return Ok((DaemonPersonality::ProjectCli, false)),
        "supacloud-standalone" | "supacloud-dataplane" => {
            return Ok((DaemonPersonality::Standalone, false))
        }
        "supacloud-installer" => return Ok((DaemonPersonality::HostInstaller, false)),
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
            "Usage: supacloud-platformd <api|init-db|opsd|data-gateway|worker-supervisor|jit-gateway|edge-gateway|edge-supervisor|supacloudctl|postrust-watchdog|pg-major-upgrade|admin-cli|sql-impact|db-governance|project-cli|standalone|build-offline-bundle|verify-offline-bundle|...> [args...] (got '{other}')"
        )),
    }
}

pub fn resolve_effective_argv0<'a>(argv0: &'a str, env_override: Option<&'a str>) -> &'a str {
    match env_override.map(str::trim) {
        Some(v) if !v.is_empty() => v,
        _ => argv0,
    }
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
                resolve_effective_argv0(
                    "/opt/supacloud/current/core/libexec/supacloud-platformd",
                    Some("supacloud-opsd")
                ),
                None
            )
            .unwrap(),
            (DaemonPersonality::Opsd, false)
        );
        assert_eq!(
            resolve_effective_argv0("/usr/local/bin/supacloud", Some("   ")),
            "/usr/local/bin/supacloud"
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
            detect_personality("/usr/local/bin/supacloud-dataplane", None).unwrap(),
            (DaemonPersonality::Standalone, false)
        );
        assert_eq!(
            detect_personality("/usr/local/bin/supacloud-standalone", Some("start")).unwrap(),
            (DaemonPersonality::Standalone, false)
        );
        assert_eq!(
            detect_personality("/usr/local/bin/supacloud-installer", Some("status")).unwrap(),
            (DaemonPersonality::HostInstaller, false)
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
        assert_eq!(
            detect_personality("supacloud-platformd", Some("production-gate-runner")).unwrap(),
            (DaemonPersonality::ProductionGateRunner, true)
        );
        assert_eq!(
            detect_personality("supacloud-platformd", Some("migrate-secret-envelopes")).unwrap(),
            (DaemonPersonality::MigrateSecretEnvelopes, true)
        );
        assert!(detect_personality("supacloud-platformd", Some("unknown")).is_err());
    }
}
