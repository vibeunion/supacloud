#![forbid(unsafe_code)]

pub mod install_plan;
pub mod switch_and_units;

pub use install_plan::{
    build_host_install_plan, derive_base_domain, derive_studio_domain, mint_install_secrets,
    write_atomic_env_file, HostInstallOptions, HostInstallPlan, MintedInstallSecrets,
    StorageBackendKind, DEFAULT_PIGSTY_PG_MAJOR, MIN_SUPPORTED_PG_MAJOR,
};
pub use switch_and_units::{
    apply_host_switch, plan_component_cutover, render_systemd_service_units, run_installer_cli,
    ComponentCutoverPlan, ComponentKind, EdgeRuntimeMode, HostSwitchCommand,
    SUPACLOUD_INSTALLER_VERSION,
};
