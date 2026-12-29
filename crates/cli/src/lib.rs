#![forbid(unsafe_code)]

pub mod app_promote;
pub mod auth_commands;
pub mod cli_mcp;
pub mod compiler_bridge;
pub mod control_plane;
pub mod frontend_deploy;
pub mod jsonc_context;
pub mod model_pull;
pub mod release_ops;
pub mod services_commands;
pub mod toolchain;

pub use cli_mcp::{run_project_cli, SUPACLOUD_CLI_VERSION};
pub use jsonc_context::{audit_public_build_env, parse_jsonc_value};
pub use model_pull::{
    remote_model_pull, resolve_review_candidate, run_model_subcommand, validate_pg_schemas_csv,
};
pub use toolchain::{
    build_frontend_release_manifest, build_graduation_plan, run_hosted_compat_preflight,
    scaffold_pgmq_job_slice, scaffold_vertical_slice, FrontendReleaseManifest, GraduationPlan,
    HostedCompatReport,
};
