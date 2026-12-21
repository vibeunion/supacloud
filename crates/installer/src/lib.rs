#![forbid(unsafe_code)]

pub mod install_plan;
pub mod pg_tune_and_entrypoint;
pub mod switch_and_units;

pub use install_plan::{
    build_host_install_plan, derive_base_domain, derive_studio_domain, mint_install_secrets,
    write_atomic_env_file, HostInstallOptions, HostInstallPlan, MintedInstallSecrets,
    StorageBackendKind, DEFAULT_PIGSTY_PG_MAJOR, MIN_SUPPORTED_PG_MAJOR,
};
pub use pg_tune_and_entrypoint::{
    compute_pg18_autotune_plan, consume_legacy_secret_migration_file,
    detect_host_ram_mib_from_meminfo, Pg18AutotunePlan, PgGucSetting,
};
pub use switch_and_units::{
    apply_host_switch, plan_component_cutover, render_systemd_service_units, run_installer_cli,
    ComponentCutoverPlan, ComponentKind, EdgeRuntimeMode, HostSwitchCommand,
    SUPACLOUD_INSTALLER_VERSION,
};
