#![forbid(unsafe_code)]

pub mod cli;
pub mod control_plane;
pub mod ops_workflows;
pub mod ssh_transport;
pub mod stores;
pub mod upgrade_bundle;

pub use cli::{run_admin_cli, SUPACLOUD_ADMIN_VERSION};
pub use ops_workflows::{
    build_batch_ssh_diagnostic_plan, build_pg18_logical_backup_plan,
    render_tenant_project_create_env, LogicalBackupMode, LogicalBackupPlan, TenantProjectEnvBundle,
};
pub use upgrade_bundle::{
    pack_local_upgrade_bundle, plan_resumable_bundle_transfer, verify_local_upgrade_bundle,
    BundleTransferResumePlan, LocalUpgradeBundleManifest,
};
